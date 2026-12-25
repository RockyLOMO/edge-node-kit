/**
 * 71 号 T-02/T-05/T-06：阶段/子单元执行原语（从 runner.mjs 抽出，供单机 runner 与拉取式宿主共用同一份实现）。
 *
 * - 每条受管命令走 runManaged（真实租约核验 + CPU ≥80% 排队 + 父组硬上限 + 宿主导入的准入预留）；
 * - 单元测试（Vitest）内部 maxWorkers ≤2，且 globalSetup 指向受控运行时里的真实租约核验 require-queue.mjs；
 * - 隔离清单按候选工作区 root 的 quarantine.json 读取，保证候选声明的范围与门禁一致；
 * - 日志目录由调用方保证「本次 attempt 独占」，首轮失败产物不被后续 attempt 覆盖。
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { runManaged, runWithAdmissionTicket } from '../agent/resources.mjs';
import { CLEANUP_DEFERRED_MARK } from '../playwright/run-resources.mjs';
import { buildCacheHit, buildKey, builtArtifact, writeBuildRecord } from './build-cache.mjs';
import { earlyExitArgs, jobCommands, jobEnvironment, quarantineArgs, selectorArgs } from './commands.mjs';
import { quarantineForRoot } from './repo-modules.mjs';
import { taskCategoryOf } from './scheduler-policy.mjs';
import { classifyFailure, phaseCategory, resultDetails, selftestReporterArgs } from './regression-evidence.mjs';

const requireQueuePath = fileURLToPath(new URL('./require-queue.mjs', import.meta.url));

export function buildFingerprint(root) {
  return builtArtifact(join(root, 'game-client', 'dist'));
}

function logTail(file, lines = 3) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const size = statSync(file).size;
    const bytes = Buffer.alloc(Math.min(size, 16 * 1024));
    readSync(fd, bytes, 0, bytes.length, size - bytes.length);
    return bytes.toString('utf8').split('\n').map((line) => line.trim()).filter(Boolean).slice(-lines).map((line) => line.slice(0, 200));
  } catch {
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function findProjectConfigFile(cwd) {
  for (const name of ['vitest.config.ts', 'vitest.config.mts', 'vitest.config.mjs', 'vitest.config.js', 'vite.config.ts', 'vite.config.mts', 'vite.config.mjs', 'vite.config.js']) {
    const candidate = join(cwd, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * 生成 Vitest 包装配置：复用候选工程原配置，但强制 globalSetup 指向可信运行时的真实租约核验、maxWorkers ≤2。
 * 由 Vite 自带 config bundler 加载，原配置里的包导入按原配置目录解析，根目录固定为原工程目录。
 */
function writeUnitVitestConfig(commandCwd, runDir, label) {
  const original = findProjectConfigFile(commandCwd);
  if (!original) return null;
  const safe = String(label ?? 'phase').replace(/[^A-Za-z0-9._-]+/g, '_');
  const file = join(runDir, `vitest-wrapper-${safe}.mjs`);
  const trustedRequire = requireQueuePath;
  const source = [
    `import baseImport from ${JSON.stringify(pathToFileURL(original).href)};`,
    'export default async function wrappedVitestConfig(env) {',
    '  const resolved = typeof baseImport === "function" ? await baseImport(env) : await baseImport;',
    '  const base = (resolved && typeof resolved === "object" && !Array.isArray(resolved)) ? resolved : {};',
    `  const projectRoot = ${JSON.stringify(resolve(commandCwd))};`,
    '  const test = { ...(base.test ?? {}), globalSetup: [' + JSON.stringify(trustedRequire) + '], maxWorkers: 2 };',
    '  return { ...base, root: projectRoot, test };',
    '}',
    '',
  ].join('\n');
  mkdirSync(runDir, { recursive: true });
  writeFileSync(file, source, { flag: 'w' });
  return file;
}

export async function runPhase({
  root, phase, runDir, env, signal, inform = console.error, managed = true,
  unitTimeouts = [], managedTimeoutMs, testConcurrency, includeQuarantined = false, keepGoing = false,
  admissionTicket = null,
}) {
  mkdirSync(runDir, { recursive: true });
  const log = join(runDir, phase.id + '.log');
  const data = join(runDir, phase.id + '.json');
  const before = performance.now();
  const startedAt = new Date().toISOString();
  const args = phase.id === 'tooling' ? [] : selectorArgs(phase);
  if (phase.kind === 'unit') args.push('--maxWorkers=2', '--reporter=default', '--reporter=json', '--outputFile.json=' + data, ...unitTimeouts);
  if (phase.kind === 'e2e') {
    args.push('--reporter=list,json', '--output', join(runDir, 'playwright'), ...earlyExitArgs({ keepGoing, includeQuarantined }), ...quarantineArgs(phase.files ?? [], includeQuarantined, quarantineForRoot(root)));
  }
  const browserMetrics = join(runDir, 'browser-timing.ndjson');
  const phaseEnv = phase.kind === 'e2e'
    ? { ...env, PLAYWRIGHT_JSON_OUTPUT_FILE: data, E2E_METRICS_FILE: browserMetrics } : jobEnvironment(phase.id, env);
  let code = 0;
  let error;
  const commands = [];
  const steps = jobCommands(root, phase.id, args, { testFiles: phase.id === 'tooling' ? phase.files : undefined, testConcurrency });
  if (phase.kind === 'selftest' && steps.length) steps[0].args = [steps[0].args[0], ...selftestReporterArgs(data), ...steps[0].args.slice(1)];
  inform('Running ' + phase.id);
  const cacheable = phase.id === 'game-build' && steps.length > 1;
  const dist = join(root, 'game-client', 'dist');
  const cacheExtra = cacheable ? { node: process.versions.node.split('.')[0], mode: env.VITE_PUBLIC_BUILD ?? '' } : null;
  let reused = null;
  const logFd = openSync(log, 'wx');
  try {
    for (const [index, command] of steps.entries()) {
      const commandStart = performance.now();
      const record = { cwd: command.cwd, args: command.args, durationMs: null, metrics: null };
      commands.push(record);
      if (phase.kind === 'unit') {
        const wrapper = writeUnitVitestConfig(command.cwd, runDir, `step-${index}`);
        if (wrapper) record.args = [...command.args, '--config', wrapper];
      }
      const effectiveCommand = phase.kind === 'unit' ? { ...command, args: record.args } : command;
      if (cacheable && index === 1) {
        reused = buildCacheHit(root, dist, cacheExtra);
        if (reused) {
          Object.assign(record, { durationMs: 0, exitCode: 0, skipped: 'build cache hit' });
          for (const rest of steps.slice(index + 1)) commands.push({ cwd: rest.cwd, args: rest.args, durationMs: 0, metrics: null, exitCode: 0, skipped: 'build cache hit' });
          inform(`${phase.id}: vite build and sw.js reused from the build at ${reused.builtAt} (the inputs have not changed)`);
          break;
        }
      }
      const category = taskCategoryOf({ phaseId: phase.id, kind: phase.kind, files: phase.files });
      const unitId = phase.unitId ?? `${phase.id}:${(phase.files ?? []).join(',')}`.slice(0, 180);
      try {
        const options = {
          cwd: effectiveCommand.cwd, env: phaseEnv, stdio: ['ignore', logFd, logFd],
          signal, unitId, attempt: phase.attemptNo ?? 1, category,
          onMetrics: (metrics) => { record.metrics = metrics; },
          ...(managedTimeoutMs ? { timeoutMs: managedTimeoutMs } : {}),
        };
        if (managed) {
          const invoke = () => runManaged(process.execPath, effectiveCommand.args, options);
          code = admissionTicket && typeof runWithAdmissionTicket === 'function' ? await runWithAdmissionTicket(admissionTicket, invoke) : await invoke();
        } else {
          const { spawnSync } = await import('node:child_process');
          const run = spawnSync(process.execPath, effectiveCommand.args, options);
          if (run.error) throw run.error;
          code = run.status ?? 2;
        }
        record.exitCode = code;
      } finally {
        record.durationMs = Math.round(performance.now() - commandStart);
      }
      if (code) break;
    }
    if (cacheable && !reused && code === 0) {
      try {
        const key = buildKey(root, cacheExtra);
        if (key) writeBuildRecord(dist, { key, artifact: builtArtifact(dist), builtAt: new Date().toISOString(), head: gitHeadShort(root) });
      } catch { /* 缓存记录失败只影响下次命中 */ }
    }
  } catch (err) {
    code = 2;
    error = err.message;
  } finally {
    closeSync(logFd);
  }

  let details = { tests: [], unexpectedSkips: 0, cleanupDeferred: [] };
  if (phase.kind === 'unit' || phase.kind === 'e2e' || phase.kind === 'selftest') {
    try {
      details = { cleanupDeferred: [], ...resultDetails(phase, data, phaseEnv) };
      if (!code && (!details.tests.length || details.unexpectedSkips)) {
        code = 1;
        error = 'No test results or an undeclared skip/flaky outcome';
      }
    } catch (err) {
      code ||= 2;
      error ??= 'Cannot read test evidence: ' + err.message;
    }
  }
  if (phase.kind === 'e2e') {
    try {
      for (const line of readFileSync(log, 'utf8').split('\n')) {
        const at = line.indexOf(CLEANUP_DEFERRED_MARK);
        if (at >= 0) details.cleanupDeferred.push(JSON.parse(line.slice(at + CLEANUP_DEFERRED_MARK.length).trim()));
      }
    } catch { /* 日志不存在时由用例清理项兜底 */ }
    details.cleanupDeferred = [...new Map(details.cleanupDeferred.map((item) => [JSON.stringify(item), item])).values()];
    if (details.cleanupDeferred.length) inform(`${phase.id}: ${details.cleanupDeferred.length} run resource(s) could not be cleaned up (see cleanupDeferred in the report)`);
  }
  const startup = phase.kind === 'e2e' && existsSync(browserMetrics)
    ? readFileSync(browserMetrics, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
  if (code && !error) {
    const failing = details.tests.some((test) => ['failed', 'unexpected', 'timedOut', 'interrupted'].includes(test.status));
    if (!failing) {
      const step = commands.filter((record) => record.exitCode && record.exitCode !== 0).pop();
      const what = step ? `step \`${step.args.map((arg) => arg.replaceAll('\\', '/').split('/').pop()).join(' ').slice(0, 200)}\`` : 'the command';
      error = `${what} exited with code ${code}${details.tests.length ? ` but the results contain no failing test (${details.tests.length} recorded)` : ''}; last output: ${logTail(log).join(' | ') || '(none)'}; full log: ${log}`;
    }
  }
  const status = code === 0 ? 'passed' : 'failed';
  const category = phaseCategory({ status, code, error, cleanupDeferred: details.cleanupDeferred });
  inform(phase.id + ' ' + status + ' (' + Math.round(performance.now() - before) + ' ms)');
  if (code) inform('Log ' + log);
  return { ...phase, status, code, log, error, category, commands, startup, durationMs: Math.round(performance.now() - before), startedAt, finishedAt: new Date().toISOString(), ...details };
}

import { execFileSync } from 'node:child_process';
function gitHeadShort(root) {
  try { return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true }).trim(); } catch { return null; }
}
