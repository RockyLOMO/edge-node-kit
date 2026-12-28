import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { quarantine } from './registry.mjs';

export function npmCommand(args) {
  const candidates = [
    process.env.npm_execpath,
    join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(dirname(dirname(process.execPath)), 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ].filter(Boolean);
  const cli = candidates.find((p) => existsSync(p));
  if (!cli) throw new Error('Could not find the installed npm CLI. Run this command through npm.');
  return [cli, ...args];
}

/** 一批工具测试里同时跑几个文件的默认值（machine.json 没给这台机器配 testConcurrency 时用它） */
export const DEFAULT_TEST_CONCURRENCY = 4;

/** node --test 的开头两个参数。一批工具测试同时跑几个文件：不给 testConcurrency 就是默认的 4；给了必须是 1–8 的整数 */
export function toolingNodeArgs(testConcurrency) {
  if (testConcurrency === undefined || testConcurrency === null) return ['--test', `--test-concurrency=${DEFAULT_TEST_CONCURRENCY}`];
  if (!Number.isInteger(testConcurrency) || testConcurrency < 1 || testConcurrency > 8) {
    throw new Error(`testConcurrency must be an integer from 1 to 8 (test files of one tooling batch running at once), got ${testConcurrency}`);
  }
  return ['--test', `--test-concurrency=${testConcurrency}`];
}

export const jobSpecs = {
  docs: { path: 'scripts/check-docs.mjs' },
  'browser-check': { path: 'tools/playwright/browser.mjs', args: ['check'] },
  tooling: { nodeArgs: toolingNodeArgs(), testFiles: ['tools/testing/tests/*.test.mjs', 'tools/agent/tests/*.test.mjs', 'test-hub/tests/*.test.mjs'] },
  skills: { npm: ['run', 'skills:check'] },
  voice: { project: 'game-client', path: 'scripts/check-voice.mjs' },
  'game-unit': { project: 'game-client', path: 'node_modules/vitest/vitest.mjs', args: ['run'] },
  'server-unit': { project: 'game-server', path: 'node_modules/vitest/vitest.mjs', args: ['run'] },
  'game-typecheck': { project: 'game-client', path: 'node_modules/typescript/bin/tsc', args: ['--noEmit', '-p', 'tsconfig.json'] },
  // 60 号 §6：动作实验室测试宿主（game-client/tests/e2e/lab）单独构建进 game-client/dist-lab（vite.lab.config.ts 把 import.meta.env.DEV 定成 true）。
  // 端到端服务把它挂在 /lab/ 下，动态视觉用例从那里采集；它永远不进 game-client/dist，生产包里没有实验室。
  'game-lab-build': { project: 'game-client', path: 'node_modules/vite/bin/vite.js', args: ['build', '--config', 'vite.lab.config.ts'] },
  // 顺序不能变：第 2 步（vite build）是接收额外参数的那一步，runner.mjs 的构建缓存也在这一步判断（index === 1）
  'game-build': { project: 'game-client', steps: [
    'game-typecheck',
    { project: 'game-client', path: 'node_modules/vite/bin/vite.js', args: ['build'] },
    { project: 'game-client', path: 'scripts/build-sw.mjs' },
    'game-lab-build',
  ] },
  'game-public-build': { project: 'game-client', path: 'scripts/build-public.mjs' },
  'server-typecheck': { project: 'game-server', path: 'node_modules/typescript/bin/tsc', args: ['--noEmit', '-p', 'tsconfig.json'] },
  'server-build': { project: 'game-server', path: 'scripts/build.mjs' },
  'game-e2e': { project: 'game-client', path: '../node_modules/playwright/cli.js', args: ['test', '--project=ipad'] },
  'voice-generate': { project: 'game-client', path: 'scripts/gen-voice.mjs' },
  install: { npm: ['ci'] },
};

export function jobCommands(root, job, extras = [], { testFiles, testConcurrency } = {}) {
  const spec = typeof job === 'string' ? jobSpecs[job] : job;
  if (!spec) throw new Error('Unknown command: ' + job);
  if (spec.steps) return spec.steps.flatMap((step, index) => jobCommands(root, step, index === 1 ? extras : []));
  const cwd = join(root, spec.project ?? '.');
  // 只有工具测试带 nodeArgs；testConcurrency 是这台机器一批里同时跑几个文件（runner.mjs 从 machine.json 取，没配时是默认值）
  const args = spec.nodeArgs ? toolingNodeArgs(testConcurrency) : (spec.npm ? npmCommand(spec.npm) : [join(cwd, spec.path), ...(spec.args ?? [])]);
  return [{ cwd, args: [...args, ...(testFiles ?? spec.testFiles ?? []), ...extras] }];
}

/**
 * The standalone GM specs use the deployable build and do not need the Motion Lab.
 * Pass only literal named files as anchored selectors to Playwright.
 */
export function gameE2eCommands(root, args) {
  if (!args.includes('--public-build')) {
    const listOnly = args.includes('--list') || args.includes('--help');
    return [...(listOnly ? [] : jobCommands(root, 'game-build')), ...jobCommands(root, 'game-e2e', args)];
  }
  const { values, positionals } = parseArgs({
    args,
    options: {
      'public-build': { type: 'boolean' },
      list: { type: 'boolean' },
      help: { type: 'boolean' },
      grep: { type: 'string', short: 'g' },
      reporter: { type: 'string' },
    },
    allowPositionals: true,
  });
  const files = [...new Set(positionals.map(file => file.replaceAll('\\', '/')))];
  if (!files.length || files.some(file =>
    !/^tests\/e2e\/gm\/[A-Za-z0-9][A-Za-z0-9_-]*\.spec\.ts$/.test(file) || file.includes('dynamic-visual') || !existsSync(join(root, 'game-client', file)))) {
    throw new Error('--public-build requires explicit standalone GM spec paths under tests/e2e/gm/');
  }
  const playwrightOptions = [
    ...(values.list ? ['--list'] : []),
    ...(values.help ? ['--help'] : []),
    ...(values.grep !== undefined ? ['--grep=' + values.grep] : []),
    ...(values.reporter !== undefined ? ['--reporter=' + values.reporter] : []),
  ];
  const selectors = selectorArgs({ kind: 'e2e', files: files.map(file => 'game-client/' + file) });
  return [
    ...(values.list || values.help ? [] : jobCommands(root, 'game-public-build')),
    ...jobCommands(root, 'game-e2e', [...playwrightOptions, ...selectors]),
  ];
}

/** Tooling fixtures create their own verification runs while remaining under the outer command lease. */
export function jobEnvironment(job, env) {
  if (job !== 'tooling') return env;
  // 同时剥离 NODE_TEST*：外层 tooling 自测跑在 node --test 里时，若把 NODE_TEST_CONTEXT 传给内层 node --test，
  // Node 会判定「在测试文件内递归调用 run()」而跳过所有测试文件（报 No test results）
  return Object.fromEntries(Object.entries(env).filter(([key]) => !/^XW_(?:VERIFY|JOBS)_/i.test(key) && !/^NODE_TEST/.test(key)));
}

export function selectorArgs(phase) {
  if (!phase.files) return [];
  const relative = phase.files.map((path) => path.slice(path.indexOf('/') + 1));
  if (phase.kind !== 'e2e') return relative;
  const quoteRegex = (name) => name.replace(/[.*+?^()|[\]\\]/g, '\\$&')
    .replaceAll('$' + '{', '\\$' + '\\{');
  return relative.map((path) => '(?:^|[/\\\\])' + path.split('/').map(quoteRegex).join('[/\\\\]') + '$');
}

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 端到端这一批遇到失败要不要接着跑（44 号 §6.2）。门禁模式到第一条失败就停：已经红了，再跑只是浪费 CPU。
 * 采基线（--keep-going）和诊断（--include-quarantined）要把后面的用例都跑到：停了，采样就是残缺的，也看不到全部隔离用例的现状。
 */
export function earlyExitArgs({ keepGoing = false, includeQuarantined = false } = {}) {
  return keepGoing || includeQuarantined ? [] : ['--max-failures=1'];
}

/**
 * 默认门禁不执行隔离清单里的用例（按 deferred 记录）。命令行的 --grep-invert 会覆盖项目配置里的
 * @frozen-device 过滤，所以两个表达式要写在一起。
 * files 传 null 表示包含清单里全部条目（用于 command.mjs 按文件/正则选择器跑批时不漏掉同文件内隔离用例）。
 */
export function quarantineArgs(files, include = false, quarantineData = quarantine) {
  if (include) return [];
  const source = quarantineData?.tests ? quarantineData : quarantine;
  const tags = source.tests
    .filter((entry) => !files || files.includes(entry.file))
    .map((entry) => '(?:^|\\s)' + escapeRegex(entry.tag) + '(?=\\s|$)');
  return ['--grep-invert=' + ['@frozen-device\\b', ...tags].join('|')];
}

export const DEFAULT_UNIT_MAX_WORKERS = 2;

/** 单元测试 worker 上限参数（TestHub 多 slot 与本地 verify 共用规则）：调用方未显式传 --maxWorkers/--max-workers 时注入默认值（放用户参数前，显式参数优先生效） */
export function unitWorkerArgs(args = [], defaultMaxWorkers = DEFAULT_UNIT_MAX_WORKERS) {
  const list = Array.isArray(args) ? args : [];
  const hasExplicit = list.some((a) => /^--max(?:W|w)orkers(?:=|$)/.test(String(a)));
  if (hasExplicit || defaultMaxWorkers === null || defaultMaxWorkers === undefined) return [...list];
  return [`--maxWorkers=${defaultMaxWorkers}`, ...list];
}

/**
 * T28：一个动态视觉分片独立运行的隔离环境。
 * - E2E_DYNAMIC_VISUAL_SHARD 只认分片下标，Playwright 仍然拿真实的 spec 文件；
 * - 每片独立动态证据根、Playwright 产物目录、runOwner、端口（服务端数据目录也按端口/运行归属分开）；
 * - 不把 `file#shard` 当文件名传给 Playwright（selectorArgs 永远只用 phase.files）。
 */
export function shardEnvOverrides(shard, { runDir, owner, runId }) {
  if (!Number.isInteger(shard?.shardIndex) || shard.shardIndex < 0) throw new Error('shardEnvOverrides needs a valid shardIndex');
  return {
    E2E_DYNAMIC_VISUAL_SHARD: String(shard.shardIndex),
    E2E_DYNAMIC_VISUAL_ROOT: join(runDir, 'dynamic-root'),
    ...batchEnvOverrides({ runDir, owner, runId }),
  };
}

/**
 * 普通批次（2026-12-18 快速收口 V3 的另一类工作单元：一批普通 spec）独立运行的隔离环境：和分片一样各有自己的
 * 产物目录、runOwner、端口（服务端数据目录也按端口 / 运行归属分开），只是不带动态视觉的分片变量。
 */
export function batchEnvOverrides({ runDir, owner, runId }) {
  if (!runDir || !owner) throw new Error('batchEnvOverrides needs an isolated runDir and runOwner');
  return {
    E2E_ARTIFACTS_DIR: join(runDir, 'playwright-artifacts'),
    E2E_RUN_OWNER: owner,
    ...(runId ? { E2E_RUN_ID: runId } : {}),
  };
}

/** 普通批次运行独立目录：<runDir>/batches/<phaseId>/b<index> */
export function batchRunDirFor(runDir, phaseId, index) {
  if (!runDir || !phaseId) throw new Error('batchRunDirFor needs a runDir and a phase');
  if (!Number.isInteger(index) || index < 0) throw new Error('Invalid batch index');
  return join(runDir, 'batches', phaseId.replace(/[^A-Za-z0-9._-]+/g, '_'), 'b' + index);
}

/** 分片运行独立目录：<runDir>/shards/<phase>/<specKey>/s<index> */
export function shardRunDirFor(runDir, phaseId, specKey, shardIndex) {
  const safeKey = String(specKey).split('/').map((segment) => segment.replace(/[^A-Za-z0-9._-]+/g, '_')).filter(Boolean).join('/');
  if (!safeKey || safeKey.includes('..')) throw new Error('Invalid shard spec key: ' + specKey);
  if (!Number.isInteger(shardIndex) || shardIndex < 0) throw new Error('Invalid shard index: ' + shardIndex);
  return join(runDir, 'shards', phaseId.replace(/[^A-Za-z0-9._-]+/g, '_'), safeKey, 's' + shardIndex);
}
