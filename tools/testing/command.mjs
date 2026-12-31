import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGuarded } from '../agent/resources.mjs';
import { runBuildStepsWithCache } from './build-cache.mjs';
import { git } from './git.mjs';
import { gameE2eCommands, jobCommands, jobEnvironment, quarantineArgs, unitWorkerArgs } from './commands.mjs';
import { quarantineForRoot } from './repo-modules.mjs';
import { resultDetails, selftestReporterArgs } from './regression-evidence.mjs';
import { normalizeTempEnv } from './tempEnv.mjs';

// 轻量只读检查与 runner.mjs 的 heavy 判定一致（id !== 'docs' && id !== 'skills'）：直接只读直通。
const LIGHTWEIGHT_CHECKS = new Set(['docs', 'skills']);

/**
 * 是否需要走受管子步骤执行链（构建/类型检查/测试/tooling）：
 * - 受管执行链经 runGuarded 管理子进程树、超时与取消，不占用本机 heavy lease 单槽队列——
 *   槽位与预算排队全部由 TestHub Hub 决定；TestAgent 多实例共享 CPU 组经 XW_TESTHUB_CPU_GROUP 传入并挂组；
 * - docs / skills 只读检查、voice --dry-run、以及任何 --list / --help 预览直接只读直通。
 */
export function needsManagedExecution(name, args = []) {
  if (LIGHTWEIGHT_CHECKS.has(name)) return false;
  if (name === 'voice-generate' && args.includes('--dry-run')) return false;
  if (args.includes('--list') || args.includes('--help')) return false;
  return true;
}

const executeJobs = async (name, args, { env, signal }, commands, { root, cacheBuild = false, runGuardedFn = runGuarded }) => {
  const childEnv = { ...jobEnvironment(name, env) };
  // TestHub TestAgent 逐用例明细采集（仅显式传入 XW_CASE_REPORT_DIR 时启用；复用 phase-exec 同源 reporter 参数）
  const caseReportDir = typeof childEnv.XW_CASE_REPORT_DIR === 'string' && childEnv.XW_CASE_REPORT_DIR.trim()
    ? childEnv.XW_CASE_REPORT_DIR : null;
  if (caseReportDir) {
    mkdirSync(caseReportDir, { recursive: true });
    if (name === 'game-e2e') childEnv.PLAYWRIGHT_JSON_OUTPUT_FILE = join(caseReportDir, 'playwright.json');
  }
  // 旧执行器可能仍下发本机租约 token，这里不再使用也不向下游传播过期令牌。
  delete childEnv.XIAOWANG_HEAVY_LEASE;
  // TestAgent 专用共享 CPU 组变量（单独命名，避免与 job-win 子启动器的 XIAOWANG_CPU_GROUP 混淆）。
  const groupName = childEnv.XW_TESTHUB_CPU_GROUP ? String(childEnv.XW_TESTHUB_CPU_GROUP) : null;
  delete childEnv.XW_TESTHUB_CPU_GROUP;
  const cancelDir = await mkdtemp(join(tmpdir(), 'xw-cmd-'));
  let runCode = 0;
  try {
    const runCommand = (command) => runGuardedFn(process.execPath, command.args, {
      cwd: command.cwd, env: childEnv, signal, cancelDir, groupName,
    });
    let steps = commands;
    if (cacheBuild && steps.length > 2) {
      const outcome = await runBuildStepsWithCache({
        root, env, steps: steps.slice(0, -1), label: 'game-build',
        runStep: runCommand,
        inform: (message) => console.error(message),
      });
      if (outcome.code) runCode = outcome.code;
      steps = steps.slice(-1);
    }
    if (!runCode && caseReportDir && steps.length) {
      if (name === 'game-unit' || name === 'server-unit') {
        steps = steps.map((command, index) => ({
          ...command,
          args: [...command.args, '--reporter=default', '--reporter=json', '--outputFile.json=' + join(caseReportDir, 'unit-' + index + '.json')],
        }));
      } else if (name === 'game-e2e') {
        const last = steps.at(-1);
        const hasReporter = last.args.some((a) => /^--reporter(?:=|$)/.test(String(a)))
          || args.some((a) => /^--reporter(?:=|$)/.test(String(a)));
        if (!hasReporter) steps = [...steps.slice(0, -1), { ...last, args: [...last.args, '--reporter=list,json'] }];
      } else if (name === 'tooling') {
        steps = steps.map((command, index) => ({
          ...command,
          args: [command.args[0], ...selftestReporterArgs(join(caseReportDir, 'selftest-' + index + '.ndjson')), ...command.args.slice(1)],
        }));
      }
    }
    for (const command of (runCode ? [] : steps)) {
      const code = await runCommand(command);
      if (code) { runCode = code; break; }
    }
    return runCode;
  } finally {
    if (caseReportDir) {
      try {
        const phaseKind = name === 'game-unit' || name === 'server-unit' ? 'unit' : name === 'game-e2e' ? 'e2e' : name === 'tooling' ? 'selftest' : null;
        const files = readdirSync(caseReportDir).sort();
        const file = phaseKind === 'unit' ? files.find((n) => n.startsWith('unit-') && n.endsWith('.json'))
          : phaseKind === 'e2e' ? (files.includes('playwright.json') ? 'playwright.json' : null)
            : phaseKind === 'selftest' ? files.find((n) => n.startsWith('selftest-') && n.endsWith('.ndjson')) : null;
        if (file) {
          const details = resultDetails({ kind: phaseKind }, join(caseReportDir, file));
          const compactTests = (details.tests ?? []).map((t) => ({
            id: String(t.id ?? ''), file: String(t.file ?? ''), status: String(t.status ?? 'unknown'),
            ...(Number.isFinite(t.durationMs) ? { durationMs: Math.max(0, Math.round(t.durationMs)) } : {}),
            ...(t.error ? { error: String(t.error).slice(0, 1000) } : {}),
            ...(t.category ? { category: String(t.category) } : {}),
            ...(t.reason ? { reason: String(t.reason) } : {}),
            ...(t.fileLevel ? { fileLevel: true } : {}),
          }));
          writeFileSync(join(caseReportDir, 'raw-cases.json'), JSON.stringify({
            version: 1, code: runCode, unexpectedSkips: details.unexpectedSkips ?? 0, tests: compactTests,
          }), 'utf8');
        }
      } catch { /* 明细读取失败不影响退出码；TestAgent 如实标 detailError */ }
    }
    await rm(cancelDir, { recursive: true, force: true }).catch(() => {});
  }
};

function resolveCommandJobs(name, args, root, { jobCommandsFn, gameE2eCommandsFn }, cwd) {
  const listOrHelp = args.includes('--list') || args.includes('--help');
  const e2eOverride = args.find((arg) => /^(?:--config|-c|--project|--grep-invert|--workers|-j)(?:=|$)/.test(arg));
  if (name === 'game-e2e' && e2eOverride) throw new Error('The game E2E entry uses the frozen iPad-only configuration');
  const toolingFiles = name === 'tooling' && args.length > 0 && !listOrHelp
    ? args.map((file) => {
      const path = relative(root, resolve(root, file)).split(sep).join('/');
      if (!/^(?:(?:tools\/(?:testing|agent)|test-hub)\/tests)\/(?:[^/]+\/)*[^/]+\.test\.mjs$/.test(path) || !existsSync(resolve(root, path))) {
        throw new Error(`Unknown tooling test file: ${file}`);
      }
      return path;
    })
    : undefined;
  // 与 phase-exec.mjs 同源门禁参数：单测默认 --maxWorkers=2（防多 slot 满核互抢）；E2E 按 checkout 的 quarantine.json 过滤隔离用例
  // （外部仍禁传 --grep-invert 覆盖内置过滤；--list/--help 只读预览保持纯净）。TestHub 与 GA 都走本入口，共享同一契约。
  let unitOrRawArgs = toolingFiles ? [] : args;
  if (name === 'game-unit' || name === 'server-unit') unitOrRawArgs = unitWorkerArgs(args);
  const jobs = name === 'game-e2e'
    ? gameE2eCommandsFn(root, listOrHelp ? args : [...args, ...quarantineArgs(null, false, quarantineForRoot(root))])
    : jobCommandsFn(root, name, unitOrRawArgs, { testFiles: toolingFiles });
  if (name === 'install') for (const job of jobs) job.cwd = cwd;
  return jobs;
}

function runDirect(name, args, jobs, { env, io, spawnSyncFn }) {
  const listOrHelp = args.includes('--list') || args.includes('--help');
  // 非 game-e2e 的 --list/--help 只列出解析出的命令预览：build-public/build-sw 等脚本不解析 --help，直接跑会变成真构建。
  if (listOrHelp && name !== 'game-e2e') {
    io.log(JSON.stringify({
      command: name, preview: true, applied: false, lease: false,
      commands: jobs.map((job) => ({ cwd: job.cwd, args: job.args })),
    }, null, 2));
    return 0;
  }
  // 只读直通（game-e2e --list/--help 只跑 Playwright 预览步，不含构建四步）。
  for (const job of jobs) {
    const result = spawnSyncFn(process.execPath, job.args, { cwd: job.cwd, stdio: 'inherit', env });
    if (result.error) throw result.error;
    if (result.status !== 0) return result.status ?? 2;
  }
  return 0;
}

/**
 * command.mjs 主流程（默认参数即真实执行实现；deps 仅供单测注入替身与隔离目录）。
 * 返回进程退出码；invokedDirectly 时负责写 process.exitCode。
 */
export async function runCommandCli(argv, deps = {}) {
  const {
    cwd = process.cwd(),
    env = process.env,
    io = { log: (line) => console.log(line), error: (line) => console.error(line) },
    gitFn = git,
    normalizeTempEnvFn = normalizeTempEnv,
    jobCommandsFn = jobCommands,
    gameE2eCommandsFn = gameE2eCommands,
    runGuardedFn = runGuarded,
    spawnSyncFn = spawnSync,
  } = deps;
  const [name, ...args] = argv;
  const root = gitFn(cwd, ['rev-parse', '--show-toplevel']).trim();
  // 系统临时目录不可写时把 TEMP / TMP / TMPDIR 指到 <root>/.tmp：必须在派生任何子进程之前做。
  const tempDir = normalizeTempEnvFn(root);
  if (tempDir) io.error(`[temp] system temp dir is not writable; using ${tempDir} for this run`);
  if (name === 'old-device') {
    io.error('Legacy desktop browser testing is frozen; use the iPad E2E entry.');
    return 2;
  }
  const resolvedDeps = { jobCommandsFn, gameE2eCommandsFn };
  const jobs = resolveCommandJobs(name, args, root, resolvedDeps, cwd);
  if (!needsManagedExecution(name, args)) return runDirect(name, args, jobs, { env, io, spawnSyncFn });

  const listOrHelp = args.includes('--list') || args.includes('--help');
  const skipBuild = name === 'game-e2e' && !args.includes('--public-build') && !listOrHelp && env.XW_TESTHUB_SKIP_BUILD === '1';
  const cacheBuild = !skipBuild && name === 'game-e2e' && !args.includes('--public-build') && !listOrHelp;
  const effectiveJobs = skipBuild ? jobs.slice(-1) : jobs;
  return executeJobs(name, args, { env, signal: deps.signal }, effectiveJobs, { root, cacheBuild, runGuardedFn });
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]).toLowerCase() === resolve(fileURLToPath(import.meta.url)).toLowerCase();

if (invokedDirectly) {
  try {
    process.exitCode = await runCommandCli(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
