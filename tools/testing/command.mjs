import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runManaged, withHeavyLease } from '../agent/resources.mjs';
import { readTaskForWorkspace } from '../agent/tasks.mjs';
import { runBuildStepsWithCache } from './build-cache.mjs';
import { git } from './git.mjs';
import { gameE2eCommands, jobCommands, jobEnvironment } from './commands.mjs';
import { normalizeTempEnv } from './tempEnv.mjs';
import { SCHEDULER_ERRORS, SchedulerPolicyError, taskCategoryOf } from './scheduler-policy.mjs';

// 轻量只读检查与 runner.mjs 的 heavy 判定一致（id !== 'docs' && id !== 'skills'）：不占机器 heavy lease。
const LIGHTWEIGHT_CHECKS = new Set(['docs', 'skills']);

/**
 * 真正执行时是否需要机器 heavy lease（tools/agent/resources.mjs 的 withHeavyLease，和 game-unit 等测试同一把机器租约）：
 * - 重型构建/类型检查（game-build、game-public-build、game-lab-build、game-typecheck、server-build、server-typecheck）
 *   与测试/E2E/tooling 在执行时一律占租约，子步骤全部经 runManaged 挂进同一 CPU 父组；
 * - docs / skills 只读检查、voice --dry-run、以及任何 --list / --help 预览不占租约；
 * - 不按 CI=true 跳过租约：GA（test-hub/runner/test.yml）靠 command.mjs 创建的本机租约通过 Vitest/Playwright 的
 *   require-queue.mjs 核验；TestAgent 共享租约与外层受管进程靠 XIAOWANG_HEAVY_LEASE 继承由 withHeavyLease 防重入复用（waitMs=0，不自锁）。
 */
export function needsHeavyLease(name, args = []) {
  if (LIGHTWEIGHT_CHECKS.has(name)) return false;
  if (name === 'voice-generate' && args.includes('--dry-run')) return false;
  if (args.includes('--list') || args.includes('--help')) return false;
  return true;
}

const executeJobs = async (name, args, { env, signal }, commands, { root, cacheBuild = false, runManagedFn = runManaged }) => {
  const childEnv = jobEnvironment(name, env);
  const category = taskCategoryOf({ phaseId: name, files: args });
  let stepIndex = 0;
  const runCommand = (command) => {
    const index = stepIndex++;
    return runManagedFn(process.execPath, command.args, {
      cwd: command.cwd, env: childEnv, signal, unitId: `command:${name}:${index}`, attempt: 1, category,
    });
  };
  // 直接跑 game-e2e 时 gameE2eCommands 把 game-build 的四步排在最前、最后一条才是 Playwright：
  // 只有这里的构建四步走和 runner 相同的缓存，命中仍会先跑 tsc，再原样执行精确选择器的 e2e。
  if (cacheBuild && commands.length > 2) {
    const outcome = await runBuildStepsWithCache({
      root, env, steps: commands.slice(0, -1), label: 'game-build',
      runStep: runCommand,
      inform: (message) => console.error(message),
    });
    if (outcome.code) return outcome.code;
    commands = commands.slice(-1);
  }
  for (const command of commands) {
    const code = await runCommand(command);
    if (code) return code;
  }
  return 0;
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
  const jobs = name === 'game-e2e' ? gameE2eCommandsFn(root, args)
    : jobCommandsFn(root, name, toolingFiles ? [] : args, { testFiles: toolingFiles });
  if (name === 'install') for (const job of jobs) job.cwd = cwd;
  return jobs;
}

async function runWithoutLease(name, args, jobs, { env, io, spawnSyncFn }) {
  const listOrHelp = args.includes('--list') || args.includes('--help');
  // 非 game-e2e 的 --list/--help 只列出解析出的命令预览：build-public/build-sw 等脚本不解析 --help，直接跑会变成真构建。
  if (listOrHelp && name !== 'game-e2e') {
    io.log(JSON.stringify({
      command: name, preview: true, applied: false, lease: false,
      commands: jobs.map((job) => ({ cwd: job.cwd, args: job.args })),
    }, null, 2));
    return 0;
  }
  // 只读直通不占执行槽，也不需要机器租约（game-e2e --list/--help 只跑 Playwright 预览步，不含构建四步）。
  for (const job of jobs) {
    const result = spawnSyncFn(process.execPath, job.args, { cwd: job.cwd, stdio: 'inherit', env });
    if (result.error) throw result.error;
    if (result.status !== 0) return result.status ?? 2;
  }
  return 0;
}

/**
 * command.mjs 主流程（默认参数即真实受管实现；deps 仅供单测注入替身与隔离目录）。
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
    withHeavyLeaseFn = withHeavyLease,
    runManagedFn = runManaged,
    spawnSyncFn = spawnSync,
    readTaskForWorkspaceFn = readTaskForWorkspace,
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
  if (!needsHeavyLease(name, args)) return runWithoutLease(name, args, jobs, { env, io, spawnSyncFn });

  // 普通请求禁止用环境变量覆盖受管 CPU 组或策略指纹（runManaged 内部不依赖这两个环境变量）。
  const overrides = ['XIAOWANG_CPU_GROUP', 'XW_SCHEDULER_POLICY_HASH']
    .filter(key => env[key] !== undefined && env[key] !== '');
  if (overrides.length) {
    throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, `Attempt to override scheduler-controlled settings: ${overrides.join(', ')}`);
  }
  const listOrHelp = args.includes('--list') || args.includes('--help');
  const skipBuild = name === 'game-e2e' && !args.includes('--public-build') && !listOrHelp && env.XW_TESTHUB_SKIP_BUILD === '1';
  const cacheBuild = !skipBuild && name === 'game-e2e' && !args.includes('--public-build') && !listOrHelp;
  const effectiveJobs = skipBuild ? jobs.slice(-1) : jobs;
  const task = await readTaskForWorkspaceFn(root);
  return withHeavyLeaseFn(
    (lease) => executeJobs(name, args, lease, effectiveJobs, { root, cacheBuild, runManagedFn }),
    { taskId: task?.taskId, priority: task?.priority, onQueued: () => io.error('Queued for the machine test slot') },
  );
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
