#!/usr/bin/env node
/**
 * TestHub submit-plan：把多份已核对的 T0–T3 / 专项覆盖计划取并集后，批量提交到 TestHub（固定 repo xiaowang）。
 *
 * 仅限「已核对来源、且各 worktree 修改已经整合到一个受信任的 test/* 分支」的合并候选：
 * - 本工具不做 merge / git / push，不启动子进程、不接外部命令，不放宽任何计划范围。
 * - 严格拒绝：T4、blocked 非空、不支持或空测试阶段、非白名单/不合法 selector、合并后唯一 selector 超过 512 个。
 * - 按 domain.mjs 的 FIXED_TOKENS 映射固定 token，或按 PATH_PATTERNS 白名单映射精确仓库相对路径（与 checkout/domain 同源）。
 * - 正式模式进程内调用同目录 cli.mjs 的 runCli 并传数组参数（避免 Windows 命令行长度限制），只透传其输出与退出码，不改 UUID、不重试。
 * - --dry-run 只读本地计划文件，不读 TestHub 配置、不联网，报告唯一总数、重复数与各阶段数。
 *
 * 用法：
 *   node.exe testhub/submit-plan.mjs --branch test/... --id <uuid> --plan <path> [--plan <path> ...] [--after-job <UUID>] [--dry-run]
 *
 * 计划文件（UTF-8，可带或不带 BOM）：
 *   - 本机 createPlan 计划 JSON（见 tools/testing/impact.mjs） --coverage domain --json 的输出：{ "status": "planned", "plan": { "coverage", "level", "blocked": [], "tests": [...] } }
 *   - 或直接 plan 对象：{ "coverage", "level", "blocked": [], "tests": [{ "id", "files"? }] }
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXIT_CLI_ERROR, EXIT_OK, buildRequest, runCli } from './cli.mjs';
import { FIXED_TOKENS, PATH_PATTERNS } from './domain.mjs';

export const REPO = 'xiaowang';
export const MAX_UNIQUE_TESTS = 512;
export const MAX_SELECTOR_LENGTH = 500;
export const MAX_PLAN_BYTES = 16 * 1024 * 1024;

const SELECTOR_RE = new RegExp(`^[A-Za-z0-9_@./+-]{1,${MAX_SELECTOR_LENGTH}}$`);
const LEVEL_RE = /^T[0-3]$/;
const OPTION_KINDS = Object.freeze({ branch: 'one', id: 'one', 'after-job':'one', prefer: 'one', plan: 'many', 'dry-run': 'bool' });

const USAGE = `TestHub submit-plan（仅用于已核对来源并整合到 test/* 分支的合并候选；不 merge/git/push、不接外部命令、不放宽范围）
  node.exe testhub/submit-plan.mjs --branch test/... --id <uuid> --plan <path> [--plan <path> ...] [--after-job <UUID>] [--dry-run]
  输入：本机 createPlan 计划 JSON（见 tools/testing/impact.mjs） --coverage domain --json 的 {plan:{...}} 或直接 plan（UTF-8，可带 BOM）。
  门禁：拒绝 T4、blocked 非空、不支持或空测试阶段、不合法 selector、唯一 selector 超过 512 个；--branch 必须匹配 test/*；--id 必填 UUID。
  --dry-run：不读配置不联网，输出 JSON（uniqueTotal / duplicateCount / stageCounts）。
  正式：进程内 runCli 传数组，固定 repo xiaowang，原样透传 cli.mjs 输出与退出码，不改 UUID、不重试。`;

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const brief = (value) => {
  let text;
  try { text = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value); } catch { text = String(value); }
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > 120 ? clean.slice(0, 119) + '…' : clean;
};

/** 与 server.mjs validateTestSelector 对齐的路径型 selector 形状（长度 ≤500、字符白名单、无空段/./..、不以 / 或 - 开头）。 */
export function isValidPathSelector(value) {
  return typeof value === 'string'
    && SELECTOR_RE.test(value)
    && !value.startsWith('/')
    && !value.startsWith('-')
    && value.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

/** 严格解析本工具参数：只收 --branch、--id、--after-job、--plan（可多次）、--dry-run；拒绝位置参数与任何外部命令参数。 */
export function parseSubmitArgs(argv) {
  if (!Array.isArray(argv)) throw new Error('argv 必须是数组');
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) return { help: true };
  const opts = Object.create(null);

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (typeof arg !== 'string' || arg.includes('\0')) throw new Error('参数包含非法字符');
    if (!arg.startsWith('--')) throw new Error(`不支持位置参数或短选项（不接外部命令）：${brief(arg)}`);
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    const inlineValue = eq === -1 ? undefined : arg.slice(eq + 1);
    if (!name || !Object.hasOwn(OPTION_KINDS, name)) throw new Error(`不支持的参数 --${brief(name)}`);
    const kind = OPTION_KINDS[name];
    if (kind === 'bool') {
      if (inlineValue !== undefined) throw new Error(`--${name} 是开关，不接受值`);
      if (opts['dry-run'] !== undefined) throw new Error(`--${name} 重复`);
      opts['dry-run'] = true;
      continue;
    }
    const value = inlineValue !== undefined ? inlineValue : argv[++i];
    if (value === undefined || value === '' || (inlineValue === undefined && value.startsWith('--')) || value.includes('\0')) {
      throw new Error(`--${name} 缺少有效参数值`);
    }
    if (kind === 'one') {
      if (opts[name] !== undefined) throw new Error(`--${name} 重复`);
      opts[name] = value;
    } else {
      (opts[name] ??= []).push(value);
    }
  }

  if (opts.branch === undefined) throw new Error('缺少必填参数 --branch test/...');
  if (opts.id === undefined) throw new Error('缺少必填参数 --id <uuid>（不自动生成或改写 UUID）');
  if (!Array.isArray(opts.plan) || opts.plan.length === 0) throw new Error('缺少必填参数 --plan <path>（至少 1 个）');
  if (opts.prefer !== undefined && opts.prefer !== 'ga' && opts.prefer !== 'physical') throw new Error('--prefer 只能是 ga 或 physical');
  return { help: false, branch: opts.branch, id: opts.id, ...(opts['after-job']?{afterJob:opts['after-job']}:{}), ...(opts.prefer ? { prefer: opts.prefer } : {}), plans: [...opts.plan], dryRun: opts['dry-run'] === true };
}

/** 解开 distribute --dry-run --json 外层 {plan:...} 或直接返回 plan 对象。 */
export function unwrapPlanDocument(doc) {
  if (!isPlainObject(doc)) throw new Error('计划 JSON 顶层必须是对象');
  if (Object.hasOwn(doc, 'plan')) {
    if (!isPlainObject(doc.plan)) throw new Error('外层 plan 字段必须是计划对象');
    if (doc.status !== undefined && doc.status !== 'planned') {
      throw new Error(`分发预演 status 非 planned：${brief(doc.status)}`);
    }
    return doc.plan;
  }
  return doc;
}

/** 解析单份计划文件文本（UTF-8，可带 BOM），返回解开外层包装后的 plan 对象并做计划级门禁。 */
export function parsePlanJson(text, label = '') {
  if (typeof text !== 'string') throw new Error('计划内容必须是字符串');
  if (Buffer.byteLength(text, 'utf8') > MAX_PLAN_BYTES) throw new Error(`计划文件过大${label ? '：' + brief(label) : ''}`);
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error(`计划文件不是合法 JSON${label ? '：' + brief(label) : ''}`);
  }
  return validatePlan(unwrapPlanDocument(parsed));
}

/** 校验单份 plan 的范围门禁，返回原 plan 对象（纯函数，不修改输入）。 */
export function validatePlan(plan) {
  if (!isPlainObject(plan)) throw new Error('plan 必须是 JSON 对象');
  const { level, coverage, blocked, tests } = plan;
  if (level === 'T4' || level === 't4' || level === 4 || level === '4') {
    throw new Error('禁止 T4 全量计划（仅接受 T0–T3 / 专项覆盖计划）');
  }
  if (typeof level !== 'string' || !LEVEL_RE.test(level)) {
    throw new Error(`非法 level：${brief(level)}（仅支持 T0–T3）`);
  }
  if (coverage !== 'focused' && coverage !== 'domain') {
    throw new Error(`非法 coverage：${brief(coverage)}（仅支持 focused 或 domain）`);
  }
  if (!Array.isArray(blocked)) throw new Error('plan.blocked 必须是数组');
  if (blocked.length > 0) {
    throw new Error(`plan.blocked 非空，计划被阻塞：${blocked.slice(0, 3).map(brief).join('；')}`);
  }
  if (!Array.isArray(tests) || tests.length === 0) {
    throw new Error('plan.tests 必须是非空数组（禁止空测试计划）');
  }
  if (plan.historical === true) throw new Error('禁止 historical（历史版本预演）计划');
  if (coverage !== 'domain' && Array.isArray(plan.unmapped) && plan.unmapped.length > 0) {
    throw new Error(`plan.unmapped 非空（存在未映射验证输入）：${plan.unmapped.slice(0, 3).map(brief).join(', ')}`);
  }
  if (Array.isArray(plan.deferred) && plan.deferred.some((entry) => isPlainObject(entry) && entry.phase === 'tooling')) {
    throw new Error('plan.deferred 含未映射的 tooling 测试（不得丢弃或扩大为全量 tooling）');
  }
  return plan;
}

/** 把单个 plan.tests 阶段映射为固定 token 或白名单精确路径；不支持或空阶段直接抛错（不丢弃、不扩范围）。 */
export function selectorsForStage(stage) {
  if (!isPlainObject(stage) || typeof stage.id !== 'string' || !stage.id) {
    throw new Error('测试阶段必须是含非空字符串 id 的对象');
  }
  const { id, files } = stage;
  if (Object.hasOwn(FIXED_TOKENS, id)) return [FIXED_TOKENS[id]];
  if (!Object.hasOwn(PATH_PATTERNS, id)) {
    throw new Error(`不支持的测试阶段（无 TestHub xiaowang 固定 token 或白名单映射）：${brief(id)}`);
  }
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error(`空测试阶段 ${brief(id)}：files 必须是非空数组`);
  }
  const pattern = PATH_PATTERNS[id];
  for (const file of files) {
    if (!isValidPathSelector(file) || !pattern.test(file)) {
      throw new Error(`阶段 ${brief(id)} 含不合法或越界 selector：${brief(typeof file === 'string' ? file : typeof file)}`);
    }
  }
  return [...files];
}

/**
 * 纯函数：合并多份已解析计划文档（{plan:...} 包装或直接 plan 均可），稳定去重并生成 cli.mjs submit 的数组参数。
 * 返回 { repo, branch, id, tests, uniqueTotal, occurrences, duplicateCount, planCount, stageCounts, cliArgv }。
 */
export function mergeSubmitPlans({ branch, id, plans, afterJob, prefer } = {}) {
  if (prefer !== undefined && prefer !== 'ga' && prefer !== 'physical') throw new Error('prefer 只能是 ga 或 physical');
  if (!Array.isArray(plans) || plans.length === 0) throw new Error('至少需要 1 份 --plan 计划');
  if (typeof branch !== 'string' || !branch.startsWith('test/') || branch.length <= 5) {
    throw new Error(`--branch 必须是已核对合并来源的 test/* 分支：${brief(branch)}`);
  }
  if (typeof id !== 'string' || !id) throw new Error('必须提供 --id <uuid>（不自动生成或改写 UUID）');

  const seen = new Set();
  const tests = [];
  const stageCounts = {};
  let occurrences = 0;

  plans.forEach((doc, planIndex) => {
    const prefix = `第 ${planIndex + 1} 份计划`;
    let plan;
    try {
      plan = validatePlan(unwrapPlanDocument(doc));
    } catch (error) {
      throw new Error(`${prefix} 无效：${error?.message ?? error}`);
    }
    plan.tests.forEach((stage, stageIndex) => {
      let selectors;
      try {
        selectors = selectorsForStage(stage);
      } catch (error) {
        throw new Error(`${prefix} 阶段 ${stageIndex + 1} 无效：${error?.message ?? error}`);
      }
      for (const selector of selectors) {
        occurrences += 1;
        if (seen.has(selector)) continue;
        seen.add(selector);
        tests.push(selector);
        stageCounts[stage.id] = (stageCounts[stage.id] ?? 0) + 1;
      }
    });
  });

  if (tests.length > MAX_UNIQUE_TESTS) {
    throw new Error(`合并后唯一 selector 共 ${tests.length} 个，超过 ${MAX_UNIQUE_TESTS} 上限（不截断、不放宽范围）`);
  }

  // 复用 cli.mjs 自身的 submit 参数/UUID/路径规范化与上限校验（纯函数，不发请求）。
  const request = buildRequest({
    command: 'submit',
    opts: { repo: REPO, branch: [branch], test: tests, id, 'after-job':afterJob, ...(prefer ? { prefer } : {}) },
    positionals: [],
  });

  const cliArgv = ['submit', '--repo', request.body.repo];
  for (const b of request.body.branches) cliArgv.push('--branch', b);
  if (request.body.id !== undefined) cliArgv.push('--id', request.body.id);
  if(request.body.afterJob)cliArgv.push('--after-job',request.body.afterJob);
  if (prefer) cliArgv.push('--prefer', prefer);
  for (const t of request.body.tests) cliArgv.push('--test', t);

  return {
    repo: request.body.repo,
    branch: request.body.branches[0],
    id: request.body.id,
    tests: [...request.body.tests],
    uniqueTotal: request.body.tests.length,
    occurrences,
    duplicateCount: occurrences - request.body.tests.length,
    planCount: plans.length,
    stageCounts,
    cliArgv,
  };
}

/**
 * 运行入口。io 可注入：readFile、runCli、stdout、stderr，以及透传给 runCli 的 env、fetch、homedir、sleep。
 * 返回退出码；正式模式只返回 cli.mjs runCli 的退出码并让其直接写输出。
 */
export async function runSubmitPlan(argv = process.argv.slice(2), io = {}) {
  const writeOut = io.stdout ?? ((text) => process.stdout.write(text));
  const writeErr = io.stderr ?? ((text) => process.stderr.write(text));
  const readFileImpl = io.readFile ?? ((file) => readFile(file));

  let opts;
  let selection;
  try {
    opts = parseSubmitArgs(argv);
    if (opts.help) {
      writeOut(USAGE + '\n');
      return EXIT_OK;
    }
    const docs = [];
    for (const file of opts.plans) {
      if (typeof file !== 'string' || !file || file.includes('\0')) throw new Error(`--plan 路径非法：${brief(file)}`);
      let raw;
      try {
        raw = await readFileImpl(file);
      } catch (error) {
        throw new Error(`无法读取计划文件 ${brief(file)}（${error?.code ?? 'read error'}）`);
      }
      const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
      docs.push(parsePlanJson(text, file));
    }
    selection = mergeSubmitPlans({ branch: opts.branch, id: opts.id, afterJob:opts.afterJob, ...(opts.prefer ? { prefer: opts.prefer } : {}), plans: docs });
    const review = [...new Set(docs.flatMap(doc => doc.unmapped ?? []).map(brief))];
    if (review.length) writeErr(JSON.stringify({ review, warning: '仅执行 domain 计划已列出的项目，未映射输入仍待审核' })+'\n');
  } catch (error) {
    const message = String(error?.message ?? error).replace(/\s+/g, ' ').trim().slice(0, 400);
    writeErr(JSON.stringify({ ok: false, error: message || 'submit-plan failed' }) + '\n');
    return EXIT_CLI_ERROR;
  }

  if (opts.dryRun) {
    writeOut(JSON.stringify({
      dryRun: true, ...(opts.afterJob?{afterJob:opts.afterJob}:{}),
      repo: selection.repo,
      branch: selection.branch,
      id: selection.id,
      planCount: selection.planCount,
      uniqueTotal: selection.uniqueTotal,
      duplicateCount: selection.duplicateCount,
      occurrences: selection.occurrences,
      stageCounts: selection.stageCounts,
    }) + '\n');
    return EXIT_OK;
  }

  // 正式模式：只调用一次 runCli，原样透传输出流与退出码，不改 UUID、不重试、不追加额外输出。
  const runCliImpl = io.runCli ?? runCli;
  const cliIo = {};
  for (const key of ['env', 'fetch', 'stdout', 'stderr', 'homedir', 'sleep']) {
    if (io[key] !== undefined) cliIo[key] = io[key];
  }
  return runCliImpl(selection.cliArgv, cliIo);
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  runSubmitPlan(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error) => {
      const message = String(error?.message ?? error).replace(/\s+/g, ' ').slice(0, 300);
      process.stderr.write(JSON.stringify({ ok: false, error: message }) + '\n');
      process.exitCode = EXIT_CLI_ERROR;
    },
  );
}
