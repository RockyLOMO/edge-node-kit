import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { runManaged, withHeavyLease } from '../agent/resources.mjs';
import { readTaskForWorkspace } from '../agent/tasks.mjs';
import { runBuildStepsWithCache } from './build-cache.mjs';
import { git } from './git.mjs';
import { gameE2eCommands, jobCommands, jobEnvironment } from './commands.mjs';
import { normalizeTempEnv } from './tempEnv.mjs';
import { SCHEDULER_ERRORS, SchedulerPolicyError, taskCategoryOf } from './scheduler-policy.mjs';

const [name, ...args] = process.argv.slice(2);
const run = async ({ env, signal }, commands, { root, cacheBuild = false } = {}) => {
  const childEnv = jobEnvironment(name, env);
  const category = taskCategoryOf({ phaseId: name, files: args });
  let stepIndex = 0;
  const runCommand = (command) => {
    const index = stepIndex++;
    return runManaged(process.execPath, command.args, {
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

try {
  const root = git(process.cwd(), ['rev-parse', '--show-toplevel']).trim();
  // 系统临时目录不可写时把 TEMP / TMP / TMPDIR（以及安全删除守卫的状态目录）指到 <root>/.tmp：
  // 必须在派生任何子进程之前做——守卫在子进程启动时就把 OS 临时目录快照下来了。策略本身不动。
  const tempDir = normalizeTempEnv(root);
  if (tempDir) console.error(`[temp] system temp dir is not writable; using ${tempDir} for this run`);
  if (name === 'old-device') {
    console.error('Legacy desktop browser testing is frozen; use the iPad E2E entry.');
    process.exitCode = 2;
  } else {
    const e2eOverride = args.find((arg) => /^(?:--config|-c|--project|--grep-invert|--workers|-j)(?:=|$)/.test(arg));
    if (name === 'game-e2e' && e2eOverride) throw new Error('The game E2E entry uses the frozen iPad-only configuration');
    const testOnly = name === 'game-e2e' && (args.includes('--list') || args.includes('--help'));
    const toolingFiles = name === 'tooling' && args.length > 0
      ? args.map((file) => {
        const path = relative(root, resolve(root, file)).split(sep).join('/');
        if (!/^(?:(?:tools\/(?:testing|agent)|test-hub)\/tests)\/(?:[^/]+\/)*[^/]+\.test\.mjs$/.test(path) || !existsSync(resolve(root, path))) {
          throw new Error(`Unknown tooling test file: ${file}`);
        }
        return path;
      })
      : undefined;
    const jobs = name === 'game-e2e' ? gameE2eCommands(root, args)
      : jobCommands(root, name, toolingFiles ? [] : args, { testFiles: toolingFiles });
    if (name === 'install') for (const job of jobs) job.cwd = process.cwd();
    if (testOnly || (name === 'voice-generate' && args.includes('--dry-run'))) {
      // 只读直通不占执行槽，也不需要机器租约。
      for (const job of jobs) {
        const result = spawnSync(process.execPath, job.args, { cwd: job.cwd, stdio: 'inherit' });
        if (result.error) throw result.error;
        if (result.status !== 0) {
          process.exitCode = result.status ?? 2;
          break;
        }
      }
    } else {
      // 普通请求禁止用环境变量覆盖受管 CPU 组或策略指纹（runManaged 内部不依赖这两个环境变量）。
      const overrides = ['XIAOWANG_CPU_GROUP', 'XW_SCHEDULER_POLICY_HASH']
        .filter(key => process.env[key] !== undefined && process.env[key] !== '');
      if (overrides.length) {
        throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, `Attempt to override scheduler-controlled settings: ${overrides.join(', ')}`);
      }
      const task = await readTaskForWorkspace(root);
      // 只有非 public、非 --list/--help 的直接 game-e2e 才包含 game-build 步骤，可复用构建缓存；
      // 其它命令和 public-build 走原来的逐条执行路径
      // TestHub 已在分发侧完成构建时，XW_TESTHUB_SKIP_BUILD=1 显式跳过 game-build 四步，只保留最后的 Playwright 命令
      const skipBuild = name === 'game-e2e' && !args.includes('--public-build') && !testOnly && process.env.XW_TESTHUB_SKIP_BUILD === '1';
      const cacheBuild = !skipBuild && name === 'game-e2e' && !args.includes('--public-build') && !testOnly;
      const effectiveJobs = skipBuild ? jobs.slice(-1) : jobs;
      process.exitCode = await withHeavyLease((lease) => run(lease, effectiveJobs, { root, cacheBuild }), { taskId: task?.taskId, priority: task?.priority, onQueued: () => console.error('Queued for the machine test slot') });
    }
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
