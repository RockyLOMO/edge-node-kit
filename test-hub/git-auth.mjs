/**
 * TestHub 服务端内部 git 子进程执行助手（只在 Hub 侧使用，绝不暴露给 GA 或调用方）。
 *
 * 安全与稳定性约束：
 * - token 只通过子进程环境变量 TESTHUB_GIT_TOKEN + 临时 GIT_ASKPASS 脚本传给 git；
 *   绝不写进命令行参数、remote URL、.git/config 或错误消息；
 * - 显式 `-c credential.helper=` 清空外部凭据助手，保证非交互运行不会调用桌面凭据弹窗或误用他人凭据；
 * - 子进程 'exit' 事件即结算（50ms 刷盘窗口，'close' 作快速通道），不等待外部孙进程句柄释放管道 EOF；
 * - 超时或异常时用 taskkill /T /F（Windows）杀整棵进程树，不留孤儿 git/index-pack。
 */
import { spawn, execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gitBinary, toolchainEnv } from './toolchain.mjs';

const ASKPASS_SCRIPT = [
  '#!/bin/sh',
  'case "$1" in',
  '  *Username*|*username*) printf \'%s\\n\' \'x-access-token\' ;;',
  '  *) printf \'%s\\n\' "$TESTHUB_GIT_TOKEN" ;;',
  'esac',
  '',
].join('\n');

const ASKPASS_DIRS = new Map();

/** 在指定目录创建/复用读取 env token 的 askpass 脚本，返回绝对路径（脚本本身不含任何 token）。 */
export function ensureAskpassScript(dir) {
  const absDir = resolve(dir);
  const cached = ASKPASS_DIRS.get(absDir);
  if (cached && existsSync(cached)) return cached;
  mkdirSync(absDir, { recursive: true });
  const scriptPath = join(absDir, 'git-askpass.sh');
  if (!existsSync(scriptPath) || readFileSync(scriptPath, 'utf8') !== ASKPASS_SCRIPT) {
    writeFileSync(scriptPath, ASKPASS_SCRIPT, { encoding: 'utf8', mode: 0o700 });
  }
  try { chmodSync(scriptPath, 0o700); } catch { /* Windows 忽略 chmod 失败 */ }
  ASKPASS_DIRS.set(absDir, scriptPath);
  return scriptPath;
}

export function redactGitText(text, token = '') {
  let out = String(text ?? '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
  if (token) out = out.split(token).join('***');
  out = out.replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '***');
  return out;
}

function gitBaseEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|NAMESPACE|PREFIX|SUPER_PREFIX|CEILING_DIRECTORIES|CONFIG_COUNT|CONFIG_PARAMETERS)$/i.test(k)) continue;
    env[k] = v;
  }
  env.GIT_TERMINAL_PROMPT = '0';
  env.GCM_INTERACTIVE = 'never';
  env.GIT_PAGER = 'cat';
  env.PAGER = 'cat';
  env.LC_ALL = 'C';
  env.LANG = 'C';
  return env;
}

function subLabelOf(args) {
  for (let i = 0; i < args.length; i += 1) {
    const a = String(args[i]);
    if (a === '-c' || a === '-C' || a === '--git-dir' || a === '--work-tree') { i += 1; continue; }
    if (a.startsWith('-')) continue;
    return a;
  }
  return 'git';
}

/**
 * 通用子进程执行：'exit' 结算 + 50ms 刷盘，超时杀整棵进程树，输出按 maxBuffer 限界，错误消息脱敏。
 */
export function runCommand(file, args, { cwd, env = {}, timeoutMs = 120_000, maxBuffer = 32 * 1024 * 1024, redactTokens = [] } = {}) {
  const execFileName = file === 'git' ? gitBinary() : file;
  const label = file === 'git' ? `git ${subLabelOf(args)}` : String(file);
  const scrub = (text) => redactTokens.reduce((acc, t) => (t ? redactGitText(acc, t) : acc), redactGitText(text));
  return new Promise((resolvePromise, rejectPromise) => {
    let child;
    try {
      const mergedEnv = { ...gitBaseEnv(), ...env };
      if (Object.keys(env).some((k) => k.toLowerCase() === 'path')) {
        for (const k of Object.keys(mergedEnv)) {
          if (k.toLowerCase() === 'path' && !Object.hasOwn(env, k)) delete mergedEnv[k];
        }
      }
      child = spawn(execFileName, args, { cwd, windowsHide: true, env: toolchainEnv(mergedEnv), stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      rejectPromise(Object.assign(new Error(`${label} spawn failed: ${scrub(err?.message).slice(0, 200)}`), { permanent: true }));
      return;
    }
    const out = [];
    const errOut = [];
    let outBytes = 0, errBytes = 0;
    let settled = false, timedOut = false;
    let timer = null, flushTimer = null, hardTimer = null;

    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      if (hardTimer) { clearTimeout(hardTimer); hardTimer = null; }
    };

    const killTree = () => {
      const pid = child.pid;
      if (process.platform === 'win32' && Number.isInteger(pid) && pid > 0) {
        try { execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => {}); } catch { /* ignore */ }
      }
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    };

    const finish = (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { child.stdout?.destroy(); } catch { /* ignore */ }
      try { child.stderr?.destroy(); } catch { /* ignore */ }
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = scrub(Buffer.concat(errOut).toString('utf8'));
      if (code === 0 && !timedOut) {
        resolvePromise({ stdout, stderr, code: 0 });
        return;
      }
      const tail = stderr.trim().split(/\r?\n/).slice(-6).join(' | ').slice(0, 400);
      const reason = timedOut ? `timeout after ${timeoutMs}ms` : `exit ${code}`;
      const err = new Error(`${label} ${reason}${tail ? `: ${tail}` : ''}`);
      err.code = timedOut ? 'ETIMEDOUT' : 'GIT_FAILED';
      err.exitCode = code;
      err.permanent = /authentication failed|repository not found|invalid username or password|does not match any|branch not found|no space left on device/i.test(stderr)
        || (/could not resolve ref|needed a single revision/i.test(stderr) && !timedOut);
      rejectPromise(err);
    };

    child.stdout.on('data', (buf) => {
      if (outBytes >= maxBuffer) return;
      const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
      outBytes += b.length;
      out.push(b.subarray(0, Math.max(0, b.length - Math.max(0, outBytes - maxBuffer))));
    });
    child.stderr.on('data', (buf) => {
      if (errBytes >= maxBuffer) return;
      const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
      errBytes += b.length;
      errOut.push(b);
    });
    child.on('error', (err) => {
      if (settled) return;
      const e = new Error(`${label} spawn error: ${scrub(err?.message).slice(0, 200)}`);
      e.permanent = true;
      settled = true;
      cleanup();
      rejectPromise(e);
    });
    child.on('exit', (code) => {
      if (settled) return;
      flushTimer = setTimeout(() => finish(typeof code === 'number' ? code : 1), 50);
    });
    child.on('close', (code) => finish(typeof code === 'number' ? code : (timedOut ? 1 : 0)));

    timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killTree();
      hardTimer = setTimeout(() => finish(1), 3000);
      hardTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();
  });
}

/**
 * 执行一次 git 命令并返回 { stdout, stderr, code }；非零退出或超时抛 Error（message 已脱敏，附带 code/permanent）。
 * @param {string[]} args 不含 git 可执行文件与 -C 参数（由 opts.cwd 指定工作目录）
 */
export function runGitAuth(args, { cwd, token = '', askpassDir, timeoutMs = 120_000, maxBuffer = 32 * 1024 * 1024, extraEnv = {} } = {}) {
  const cleanToken = typeof token === 'string' ? token : '';
  const fullArgs = [
    '-c', 'credential.helper=',
    '-c', 'http.schannelCheckRevoke=false',
    ...(process.platform === 'win32' ? ['-c', 'http.sslBackend=openssl'] : []),
    '-c', 'http.extraHeader=',
    ...(cwd ? ['-C', cwd] : []),
    ...args,
  ];
  const env = { ...extraEnv };
  if (cleanToken) {
    const scriptPath = ensureAskpassScript(askpassDir);
    env.GIT_ASKPASS = scriptPath;
    env.SSH_ASKPASS = scriptPath;
    env.TESTHUB_GIT_TOKEN = cleanToken;
  }
  return runCommand('git', fullArgs, { env, timeoutMs, maxBuffer, redactTokens: [cleanToken] });
}
