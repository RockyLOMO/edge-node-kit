#!/usr/bin/env node
/**
 * TestHub 纯 HTTP 轻量 CLI：默认入口 `run` 一键提交并等到最终结果；分支与测试逻辑全部归 TestHub 服务端。
 *
 * 用法：
 *   node cli.mjs submit --repo xiaowang --branch main [--branch ...] (--test path [--test ...] | --suite full) [--id uuid] [--full]
 *   node cli.mjs nodes [--full]
 *   node cli.mjs list [--full]
 *   node cli.mjs status <id> [--full]
 *   node cli.mjs result <id> [--full]
 *   node cli.mjs wait <id> [--after cursor] [--timeout 600] [--full]
 *
 * 配置：process.env.TESTHUB_CONFIG 或默认 ~/.testhub/cli.json，JSON {url, adminToken}。
 *   url 仅允许回环 http（127.0.0.0/8、localhost、::1）或 https；不跟随重定向；永不打印 adminToken。
 *
 * 退出码：
 *   0   submit/nodes/list 成功；status/result 返回摘要且未处于未通过终态；wait 等到 passed 或游标变化事件（reason=event）
 *   1   作业未通过（failed/blocked/cancelled）或首次订阅时补发已出现的失败
 *   2   CLI 自身错误（参数/用法、配置、网络、HTTP 非 2xx 或重定向、响应格式错误），错误 JSON 写 stderr
 *   124 wait 到达 --timeout 仍未终态且无告警（作业仍在健康排队/运行，可用 --after <cursor> 续等，未取消作业）
 */
import { readFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isMainModuleEntry } from './entry-point.mjs';
import { withLoopbackNoProxy } from '../tools/playwright/no-proxy.mjs';
import { validateDomains, validateVisualCases, validateVisualShards } from './scope.mjs';
import { currentTraceId, newTraceId, runWithTrace } from './trace-context.mjs';

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_CLI_ERROR = 2;
export const EXIT_WAIT_TIMEOUT = 124;

export const TERMINAL_STATUSES = Object.freeze(['passed', 'failed', 'blocked', 'cancelled']);
const TERMINAL_SET = new Set(TERMINAL_STATUSES);
const FAILED_UNIT_STATES = new Set(['failed', 'fail', 'error', 'failed-alone']);
const PASSED_UNIT_STATES = new Set(['passed', 'pass', 'ok', 'passed-alone']);
const RUNNING_UNIT_STATES = new Set(['running', 'started', 'committing']);

const MAX_WAIT_SECONDS = 600;
const DEFAULT_WAIT_SECONDS = 600;
const HTTP_TIMEOUT_MS = 30_000;
const SUBMIT_TIMEOUT_MS = 120_000;
export const EXIT_NEED_CONFIRMATION = 3;
const RUN_DEFAULT_TIMEOUT_SECONDS = 1800;
const MAX_RUN_AUTO_INFRA_RETRIES = 2;
const RESULT_TIMEOUT_MS = 180_000;
const LONG_POLL_GRACE_MS = 15_000;
// 单次 /wait 服务端持有上限（秒）：远低于 Cloudflare 约 100s 代理超时，正常长轮询主动分段返回而不被代理切成 524
const LONG_POLL_MAX_SECONDS = 30;
const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_TESTS = 512;
const MAX_TEST_LENGTH = 512;
const FIXED_TEST_TOKENS = new Set(['@docs', '@browser-check', '@server-typecheck', '@voice', '@game-build']);
const MAX_FAILURES_SHOWN = 20;
const MAX_ALERTS_SHOWN = 10;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const JOB_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const TOKEN_RE = /^[\x21-\x7e]+$/;
const CURSOR_RE = /^[\x21-\x7e]+$/;

const COMMAND_SPECS = new Map([
  ['submit', { positionals: 0, flags: { repo: 'one', branch: 'many', test: 'many', 'tests-file': 'one', suite: 'one', id: 'one', 'after-job':'one', prefer: 'one', domains: 'many', 'visual-shard': 'many', 'visual-cases': 'many', 'retry-failed-from': 'one', 'no-balance': 'bool', 'warm-server': 'bool', 'no-warm-server': 'bool', 'retain-visual-evidence': 'bool', full: 'bool' } }],
  ['run', { positionals: 0, flags: { repo: 'one', branch: 'many', test: 'many', 'tests-file': 'one', suite: 'one', id: 'one', prefer: 'one', domains: 'many', resume: 'one', yes: 'bool', timeout: 'one', full: 'bool', 'retain-visual-evidence': 'bool' } }],
  ['estimate', { positionals: 0, flags: { repo: 'one', branch: 'many', test: 'many', 'tests-file': 'one', suite: 'one', prefer: 'one' } }],
  ['nodes', { positionals: 0, flags: { full: 'bool' } }],
  ['list', { positionals: 0, flags: { full: 'bool' } }],
  ['status', { positionals: 1, flags: { full: 'bool' } }],
  ['result', { positionals: 1, flags: { full: 'bool', 'dry-run': 'bool', domains: 'many' } }],
  ['report',{positionals:1,flags:{}}],
  ['watch', { positionals: 1, flags: { after:'one', full:'bool' } }],
  ['wait', { positionals: 1, flags: { after: 'one', timeout: 'one', full: 'bool' } }],
  ['logs', { positionals: 1, flags: { unit: 'many', out: 'one', all: 'bool', full: 'bool' } }],
  ['evidence', { positionals: 1, flags: { unit: 'many', out: 'one', all: 'bool' } }],
  ['details', { positionals: 1, flags: { state: 'one', after: 'one', limit: 'one', tail: 'bool', out: 'one', evidence: 'bool', full: 'bool' } }],
  ['cpu-budget', { positionals: 0, flags: { enabled: 'one', 'target-percent': 'one', 'hard-cap-percent': 'one', 'max-instances': 'one', 'deadband-percent': 'one', 'min-expand-interval-ms': 'one', 'min-free-mem-mb': 'one' } }],
  ['labels', { positionals: 1, flags: { add: 'many', remove: 'many', set: 'many' } }],
  ['cancel', { positionals: 1, flags: {} }],
  ['ga-config', { positionals: 0, flags: { weight: 'one', 'max-parallel': 'one', owner: 'one', repo: 'one', 'workflow-id': 'one', ref: 'one' } }],
  ['seeds', { positionals: 0, flags: { enabled: 'one', auto: 'one', branch: 'one', watch: 'bool', timeout: 'one' } }],
  ['seed-refresh', { positionals: 0, flags: { branch: 'one', machines: 'one', reinstall: 'bool', watch: 'bool', timeout: 'one' } }],
  ['cli-config', { positionals: 0, flags: { machine: 'one', enable: 'one', watch: 'bool', timeout: 'one' } }],
]);

const USAGE = `TestHub CLI（纯轻量 HTTP 客户端：所有测试在 TestHub 执行，调度/分片/估时/分支拉取全部归 Hub 服务端）
  run --branch <已推送分支> [--branch ...] ([--test <path|@token> ...] [--tests-file <列表文件>] | --suite full) [--prefer ga|physical] [--yes] [--timeout <秒，默认1800>] [--resume <批次id>] [--full]
         （推荐 Agent 默认入口：一条命令完成 预估（>30分钟未加 --yes 时返回退出码3提示确认）→ 幂等提交 → 服务端长轮询等到终态 → 基础设施未执行自动补跑 → 只输出一份合并全部批次的最终结果 JSON）
         默认 compact 摘要的 failures 最多展示 20 条（带真实失败文件 file、组内 files 与失败 outputTail 尾部）；加 --full 输出 Hub 完整原始摘要（不截断失败列表，不含 outputTail）
         --suite full：由 Hub 服务端枚举该分支全部测试文件（game-unit/server-unit/game-e2e/tooling，不受 512 上限约束），不能与 --test/--tests-file/--retry-failed-from 同用；与 --full（输出不截断）含义不同
         退出码：0 全部通过；1 真实测试失败/阻塞/取消；3 需用户确认（>30分钟，确认后加 --yes 重跑）；124 等待超时（可用 --resume <id> 续等，不重新提交）；2 参数或接口错误
  estimate (--repo <repo=xiaowang> --test <path|@docs> ... [--tests-file <列表文件>] | --suite full [--branch <b> ...]) [--prefer ga|physical]（只读预估；Agent 不需要按 estimatedLocalSeconds 选择执行位置，所有测试都走 TestHub）
  submit --repo <repo> --branch <b> [--branch ...] ([--test <path|@token> ...最多512个] [--tests-file <列表文件>] | --suite full) [--id <uuid>] [--after-job <uuid>]
  --tests-file 支持每行一个选择器的文本文件（空行与 # 注释行忽略）或 JSON 字符串数组文件，与 --test 合并去重；分支只需先 git push 到远端（由 Hub 服务端拉取），submit 自动带幂等 id 并在瞬时网络/超时错误时自动重试
         [--prefer ga|physical]（physical：物理池可用时全部排物理池，物理池全离线才回退 GA；ga：GA 权重倾向，最终由服务端决定） [--domains home,supermarket,...] [--visual-shard <spec.ts>=0,3,...] [--visual-cases <spec.ts>=<64位hash>,...]
         [--retry-failed-from <原批uuid>]（只重跑原批 failed/blocked/cancelled 单元，不填 --test 也可）
  nodes | list | status <id> [--full] | result <id> [--full] [--dry-run] | report <id>
  watch <id> [--after <cursor>] [--full] | wait <id> [--after <cursor>] [--timeout 1..600]（手工分步调试接口；日常 Agent 优先用 run 一条命令）
  logs <批号> [--unit <前缀或文件名子串> ...] [--all] [--out <目录>] [--full]
  evidence <批号> [--unit <前缀或文件名子串> ...] [--all] --out <目录>
  details <批号> [--state <状态,逗号分隔|all>] [--after <游标>] [--limit <1..200>] [--tail] [--full]（只读 GET 分页拉取成功与失败单元的用例计数/明细地址，不触发增量提交）
         加 --out <目录> 时自动翻页拉取全部匹配单元的逐用例明细与 outputTail 落盘并写 sha256 索引 index.json；加 --evidence 同时下载各单元证据文件并核对 visual-evidence.json
  submit/run 可选 --retain-visual-evidence：让动态视觉分片在 done 前上传 60 号采集产物到 Hub（供发布门禁/审阅拉回核对），日常批次默认关闭
  cpu-budget [...] | labels <machineId> [...] | cancel <批号> | ga-config [...]（管理端命令，参数见 API.md）
  seeds [--watch] [--timeout 1..1200] [--enabled true|false] [--auto true|false] [--branch <b>] | seed-refresh [--branch <b>] [--machines m1,m2] [--reinstall] [--watch] [--timeout 1..1200]（专用种子自动刷新：查询/设置/手动下发）
  cli-config [--machine <id>] [--enable true|false] [--watch] [--timeout 1..1200]（分发/查看物理机 ~/.testhub/cli.json 配置状态）`;

const sha256HexOf = (data) => createHash('sha256').update(data).digest('hex');

export class CliError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'CliError';
    this.exitCode = EXIT_CLI_ERROR;
    this.transient = details.transient === true;
    if (Number.isInteger(details.status)) this.status = details.status;
    if (typeof details.code === 'string' || typeof details.code === 'number') this.code = String(details.code).slice(0, 80);
    if (typeof details.traceId === 'string' && details.traceId) this.traceId = details.traceId;
  }
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function short(text, max = 240) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? clean.slice(0, Math.max(1, max - 1)) + '…' : clean;
}

function safeStringify(value) {
  try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
}

function redactText(text, token) {
  return token ? String(text).split(token).join('[redacted]') : String(text);
}

function redactError(text, token) {
  return redactText(text, token).replace(/Bearer\s+[^\s"']+/gi, 'Bearer [redacted]');
}

function isLoopbackHostname(hostname) {
  if (hostname === 'localhost' || hostname === '::1' || hostname === '[::1]') return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  return Boolean(m) && m.slice(1).every((part) => Number(part) >= 0 && Number(part) <= 255) && Number(m[1]) === 127;
}

export function defaultConfigPath(env = process.env, homedir = os.homedir) {
  const fromEnv = typeof env.TESTHUB_CONFIG === 'string' ? env.TESTHUB_CONFIG.trim() : '';
  return fromEnv || path.join(homedir(), '.testhub', 'cli.json');
}

export async function loadConfig({ env = process.env, homedir = os.homedir } = {}) {
  const file = defaultConfigPath(env, homedir);
  let raw;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    throw new CliError(`无法读取 TestHub 配置 ${file}（${error?.code ?? 'read error'}）`);
  }
  if (Buffer.byteLength(raw, 'utf8') > MAX_CONFIG_BYTES) throw new CliError('TestHub 配置文件过大');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // 不带出 JSON.parse 原文片段，防止把配置文件里邻近的 token 片段写进错误信息
    throw new CliError(`TestHub 配置不是合法 JSON：${file}`);
  }
  if (!isPlainObject(parsed) || typeof parsed.url !== 'string' || typeof parsed.adminToken !== 'string') {
    throw new CliError('TestHub 配置必须包含字符串 url 与 adminToken');
  }
  const token = parsed.adminToken;
  if (!TOKEN_RE.test(token) || token.length > 4096) throw new CliError('TestHub adminToken 格式非法');

  let url;
  try { url = new URL(parsed.url); } catch { throw new CliError('TestHub 配置 url 不是合法 URL'); }
  if (url.username || url.password) throw new CliError('TestHub url 不得包含内嵌用户名或密码');
  if (url.search || url.hash) throw new CliError('TestHub url 不得包含 query 或 hash');
  if (url.protocol === 'http:') {
    if (!isLoopbackHostname(url.hostname)) throw new CliError('TestHub url 使用 http 时只允许回环地址（127.0.0.1/localhost/[::1]）');
  } else if (url.protocol !== 'https:') {
    throw new CliError('TestHub url 仅支持 http 或 https');
  }
  const prefix = url.pathname.replace(/\/+$/, '');
  const config = { base: url.origin + prefix, origin: url.origin, token };
  return config;
}

function parseCommand(argv) {
  if (argv.length === 0) throw new CliError('缺少子命令（submit/nodes/list/status/result/wait）');
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help')) return { help: true };
  const command = argv[0];
  if (!COMMAND_SPECS.has(command)) throw new CliError(`未知子命令：${short(command, 40)}`);
  const spec = COMMAND_SPECS.get(command);
  const opts = Object.create(null);
  const positionals = [];

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (typeof arg !== 'string' || arg.includes('\0')) throw new CliError('参数包含非法字符');
    if (!arg.startsWith('-') || arg === '-') {
      positionals.push(arg);
      continue;
    }
    if (!arg.startsWith('--')) throw new CliError(`不支持短选项：${short(arg, 40)}`);
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    const inlineValue = eq === -1 ? undefined : arg.slice(eq + 1);
    if (!name || !Object.hasOwn(spec.flags, name)) throw new CliError(`命令 ${command} 不支持参数 --${short(name, 40)}`);
    const kind = spec.flags[name];
    if (kind === 'bool') {
      if (inlineValue !== undefined) throw new CliError(`--${name} 是开关，不接受值`);
      if (opts[name] !== undefined) throw new CliError(`--${name} 重复`);
      opts[name] = true;
      continue;
    }
    const value = inlineValue !== undefined ? inlineValue : argv[++i];
    if (value === undefined || value === '' || (inlineValue === undefined && value.startsWith('--'))) {
      throw new CliError(`--${name} 缺少有效参数值`);
    }
    if (value.includes('\0')) throw new CliError(`--${name} 包含非法字符`);
    if (kind === 'one') {
      if (opts[name] !== undefined) throw new CliError(`--${name} 重复`);
      opts[name] = value;
    } else {
      (opts[name] ??= []).push(value);
    }
  }
  if (positionals.length !== spec.positionals) {
    throw new CliError(`命令 ${command} 需要 ${spec.positionals} 个位置参数，实收 ${positionals.length} 个`);
  }
  return { command, opts, positionals };
}

function validRepo(repo) {
  return typeof repo === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(repo) && !repo.includes('..');
}

function validBranch(branch) {
  if (typeof branch !== 'string' || branch.length < 1 || branch.length > 200) return false;
  if (!/^[A-Za-z0-9][A-Za-z0-9/._-]*$/.test(branch)) return false;
  if (branch.includes('..') || branch.includes('@{') || branch.endsWith('/') || branch.endsWith('.')) return false;
  const parts = branch.split('/');
  return parts.every((part) => part && !part.startsWith('.') && !part.toLowerCase().endsWith('.lock'));
}

function readTestsFileList(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) throw new CliError('--tests-file 路径不能为空');
  let text;
  try {
    text = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    throw new CliError(`--tests-file 文件无法读取：${short(filePath, 120)}`);
  }
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    let parsed;
    try { parsed = JSON.parse(trimmed); } catch { throw new CliError('--tests-file JSON 数组格式非法'); }
    if (!Array.isArray(parsed) || parsed.some((x) => typeof x !== 'string')) {
      throw new CliError('--tests-file JSON 文件必须是字符串数组');
    }
    return parsed.map((s) => s.trim()).filter(Boolean);
  }
  return text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
}

function normalizeTestPath(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > MAX_TEST_LENGTH) throw new CliError(`--test 非法：${short(value, 80)}`);
  if (/[\x00-\x1f\x7f]/.test(value)) throw new CliError('--test 不得包含控制字符');
  if (FIXED_TEST_TOKENS.has(value)) return value;
  if (value.startsWith('@')) throw new CliError(`--test 不支持的 @ 目标：${short(value, 80)}`);
  const normalized = value.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  if (!normalized || normalized.startsWith('/') || normalized.startsWith('-') || /^[A-Za-z]:/.test(normalized)) {
    throw new CliError(`--test 必须是仓库相对路径：${short(value, 80)}`);
  }
  const segments = normalized.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..') || normalized.length > MAX_TEST_LENGTH) {
    throw new CliError(`--test 路径包含非法片段：${short(value, 80)}`);
  }
  return normalized;
}

function validJobId(id) {
  return typeof id === 'string' && JOB_ID_RE.test(id) && id !== '.' && id !== '..';
}

function scopeChecked(fn) {
  try { return fn(); } catch (error) { throw new CliError(error.message); }
}

function csvValues(values) {
  if (!values) return [];
  const out = [];
  for (const value of values) for (const part of value.split(',')) {
    const trimmed = part.trim();
    if (trimmed) out.push(trimmed);
  }
  return [...new Set(out)];
}

function specMapping(values, label) {
  if (!values) return undefined;
  const out = Object.create(null);
  for (const raw of values) {
    const eq = raw.indexOf('=');
    if (eq < 1) throw new CliError(`${label} 需要 <spec.ts>=<值,值> 格式`);
    const file = normalizeTestPath(raw.slice(0, eq));
    if (!file.endsWith('.spec.ts')) throw new CliError(`${label} 左侧必须是 .spec.ts 文件`);
    const items = raw.slice(eq + 1).split(',').map((s) => s.trim()).filter(Boolean);
    if (!items.length) throw new CliError(`${label} 右侧不能为空`);
    (out[file] ??= []).push(...items);
  }
  return out;
}

export function buildRequest(parsed) {
  const { command, opts, positionals } = parsed;
  const full = opts.full === true;
  if (command === 'nodes') return { method: 'GET', route: '/v1/nodes', kind: 'nodes', full };
  if (command === 'list') return { method: 'GET', route: '/v1/jobs', kind: 'list', full };
  if (command === 'submit') {
    if (!validRepo(opts.repo)) throw new CliError(`--repo 非法：${short(opts.repo ?? '', 40)}`);
    if (!Array.isArray(opts.branch) || opts.branch.length < 1 || opts.branch.length > 8) {
      throw new CliError('--branch 至少 1 个、最多 8 个（单次提交上限，更多分支请分批或用 --after-job 串接）');
    }
    for (const branch of opts.branch) {
      if (!validBranch(branch)) throw new CliError(`--branch 非法：${short(branch, 80)}`);
    }
    const suiteFull = opts.suite !== undefined;
    if (suiteFull && opts.suite !== 'full') throw new CliError('--suite 目前只支持 full');
    if (suiteFull && opts['retry-failed-from'] !== undefined) throw new CliError('--suite full 不能与 --retry-failed-from 同用');
    if (suiteFull && (opts.test !== undefined || opts['tests-file'] !== undefined)) throw new CliError('--suite full 由服务端枚举全部测试文件，不能与 --test / --tests-file 同用');
    const fileTests = !suiteFull && opts['tests-file'] !== undefined ? readTestsFileList(opts['tests-file']) : [];
    if (opts.test !== undefined && (!Array.isArray(opts.test) || opts.test.length > MAX_TESTS)) {
      throw new CliError(`--test 最多 ${MAX_TESTS} 个`);
    }
    if (!suiteFull && opts.test === undefined && !fileTests.length && opts['retry-failed-from'] === undefined) {
      throw new CliError('submit 至少给一个 --test 或 --tests-file、--suite full，或用 --retry-failed-from 指定失败批');
    }
    const mergedTests = suiteFull ? [] : [...(opts.test ?? []), ...fileTests];
    if (mergedTests.length > 10_000) throw new CliError('输入测试选择器数量异常（原始超过 10000 项）');
    const tests = [...new Set(mergedTests.map(normalizeTestPath))];
    if (tests.length > MAX_TESTS) throw new CliError(`测试选择器去重后超过 ${MAX_TESTS} 个`);
    if (opts.id !== undefined && !UUID_RE.test(opts.id)) throw new CliError('--id 必须是合法 UUID');
    const body = { repo: opts.repo, branches: [...opts.branch], tests, ...(suiteFull ? { suite: 'full' } : {}) };
    body.id = opts.id !== undefined ? opts.id : randomUUID();
    if(opts['after-job']!==undefined){
      if(!UUID_RE.test(opts['after-job']))throw new CliError('前序批号必须为 UUID');
      body.afterJob=opts['after-job'];
    }
    if (opts.domains !== undefined) body.domains = scopeChecked(() => validateDomains(csvValues(opts.domains)));
    const shardMap = specMapping(opts['visual-shard'], '--visual-shard');
    if (shardMap) {
      const converted = {};
      for (const [file, list] of Object.entries(shardMap)) {
        converted[file] = list.map((v) => {
          if (!/^\d{1,2}$/.test(v)) throw new CliError(`--visual-shard index 非法：${v}`);
          return Number(v);
        });
      }
      body.visualShards = scopeChecked(() => validateVisualShards(converted));
    }
    const caseMap = specMapping(opts['visual-cases'], '--visual-cases');
    if (caseMap) {
      const converted = {};
      for (const [file, list] of Object.entries(caseMap)) {
        converted[file] = list.map((v) => v.toLowerCase());
      }
      body.visualCases = scopeChecked(() => validateVisualCases(converted));
    }
    if (opts['retry-failed-from'] !== undefined) {
      if (!UUID_RE.test(opts['retry-failed-from'])) throw new CliError('--retry-failed-from 必须是 UUID');
      body.retryFailedFrom = opts['retry-failed-from'];
    }
    if (opts.prefer !== undefined) {
      if (opts.prefer !== 'ga' && opts.prefer !== 'physical') throw new CliError('--prefer 只能是 ga 或 physical');
      body.prefer = opts.prefer;
    }
    if (opts['no-balance'] === true) body.balanceVisual = false;
    if (opts['no-warm-server'] === true && opts['warm-server'] === true) throw new CliError('--warm-server 与 --no-warm-server 不能同时指定');
    if (opts['no-warm-server'] === true) body.warmServer = false;
    else if (opts['warm-server'] === true) body.warmServer = true;
    if (opts['retain-visual-evidence'] === true) body.retainVisualEvidence = true;
    return { method: 'POST', route: '/v1/jobs', body, kind: 'submit', full, timeoutMs: SUBMIT_TIMEOUT_MS };
  }
  if (command === 'run') {
    const maxWaitSeconds = opts.timeout !== undefined ? Number(opts.timeout) : RUN_DEFAULT_TIMEOUT_SECONDS;
    if (!Number.isFinite(maxWaitSeconds) || maxWaitSeconds < 10 || maxWaitSeconds > 24 * 3600) {
      throw new CliError('--timeout 必须是 10..86400 秒');
    }
    if (opts.resume !== undefined) {
      if (!JOB_ID_RE.test(opts.resume)) throw new CliError('--resume 批次号格式非法');
      if (opts.test !== undefined || opts['tests-file'] !== undefined || opts.branch !== undefined || opts.suite !== undefined) {
        throw new CliError('--resume 只续等已有批次，不接受 --test / --tests-file / --branch / --suite');
      }
      return { kind: 'run', maxWaitSeconds: Math.floor(maxWaitSeconds), resume: opts.resume, full: opts.full === true };
    }
    const sub = buildRequest({
      command: 'submit',
      positionals: [],
      opts: { ...opts, repo: opts.repo ?? 'xiaowang' },
    });
    return {
      kind: 'run', body: sub.body, repo: sub.body.repo, branches: sub.body.branches, prefer: sub.body.prefer,
      confirmYes: opts.yes === true, maxWaitSeconds: Math.floor(maxWaitSeconds), timeoutMs: SUBMIT_TIMEOUT_MS,
      full: opts.full === true,
    };
  }
  if (command === 'estimate') {
    if (opts.repo !== undefined && !validRepo(opts.repo)) throw new CliError(`--repo 非法：${short(opts.repo, 40)}`);
    const suiteFull = opts.suite !== undefined;
    if (suiteFull && opts.suite !== 'full') throw new CliError('--suite 目前只支持 full');
    if (suiteFull && (opts.test !== undefined || opts['tests-file'] !== undefined)) throw new CliError('estimate --suite full 不能与 --test / --tests-file 同用');
    const body = { repo: opts.repo !== undefined ? String(opts.repo) : 'xiaowang' };
    if (suiteFull) {
      body.suite = 'full';
      if (opts.branch !== undefined) {
        if (!Array.isArray(opts.branch) || !opts.branch.length || opts.branch.length > 8 || opts.branch.some((b) => !validBranch(b))) {
          throw new CliError('--branch 非法（1..8 个分支名）');
        }
        body.branches = [...new Set(opts.branch)];
      }
    } else {
      if (opts.branch !== undefined) throw new CliError('estimate --branch 只在 --suite full 时可用');
      if (opts.test !== undefined && !Array.isArray(opts.test)) throw new CliError('--test 参数格式错误');
      const fileTests = opts['tests-file'] !== undefined ? readTestsFileList(opts['tests-file']) : [];
      const tests = [...new Set([...(opts.test ?? []), ...fileTests].map(normalizeTestPath))];
      if (!tests.length) throw new CliError('estimate 至少给一个 --test 或 --tests-file，或用 --suite full');
      if (tests.length > MAX_TESTS) throw new CliError(`estimate --test 最多 ${MAX_TESTS} 个`);
      body.tests = tests;
    }
    if (opts.prefer !== undefined) {
      if (opts.prefer !== 'ga' && opts.prefer !== 'physical') throw new CliError('--prefer 只能是 ga 或 physical');
      body.prefer = opts.prefer;
    }
    return { kind: 'estimate', method: 'POST', route: '/v1/estimates', body };
  }
  if (command === 'ga-config') {
    const body = {};
    if (opts.weight !== undefined) {
      if (!/^\d+$/.test(String(opts.weight)) || Number(opts.weight) > 100000) throw new CliError('--weight 必须是 0..100000 的整数');
      body.weight = Number(opts.weight);
    }
    if (opts['max-parallel'] !== undefined) {
      if (!/^(?:[1-9]|1\d|20)$/.test(String(opts['max-parallel']))) throw new CliError('--max-parallel 必须是 1..20 的整数');
      body.maxParallel = Number(opts['max-parallel']);
    }
    if (opts.owner !== undefined) {
      if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(opts.owner)) throw new CliError('--owner 非法');
      body.owner = opts.owner;
    }
    if (opts.repo !== undefined) {
      if (!/^[A-Za-z0-9._-]{1,100}$/.test(opts.repo) || opts.repo.includes('..')) throw new CliError('--repo 非法');
      body.repo = opts.repo;
    }
    if (opts['workflow-id'] !== undefined) {
      if (!/^(?:[A-Za-z0-9._-]+\.ya?ml|\d+)$/.test(opts['workflow-id'])) throw new CliError('--workflow-id 非法');
      body.workflowId = opts['workflow-id'];
    }
    if (opts.ref !== undefined) {
      if (!/^[A-Za-z0-9][A-Za-z0-9/._-]{0,199}$/.test(opts.ref) || opts.ref.includes('..')) throw new CliError('--ref 非法');
      body.ref = opts.ref;
    }
    const hasBody = Object.keys(body).length > 0;
    return { kind: 'ga-config', method: hasBody ? 'POST' : 'GET', route: '/v1/ga-config', ...(hasBody ? { body } : {}) };
  }
  if (command === 'details') {
    const batchId = positionals[0];
    if (!validJobId(batchId)) throw new CliError(`批号非法：${short(String(batchId ?? ''), 40)}`);
    const query = {};
    if (opts.state !== undefined) {
      if (opts.state !== 'all') {
        const list = opts.state.split(',').map((x) => x.trim()).filter(Boolean);
        const allowed = new Set(['pending', 'reserved', 'running', 'committing', 'passed', 'failed', 'blocked', 'cancelled']);
        if (!list.length || list.some((x) => !allowed.has(x))) throw new CliError('--state 必须是合法单元状态（逗号分隔）或 all');
      }
      query.state = opts.state;
    }
    if (opts.after !== undefined) {
      if (!/^[\x21-\x7e]{1,128}$/.test(opts.after)) throw new CliError('--after 游标非法');
      query.after = opts.after;
    }
    let limit = null;
    if (opts.limit !== undefined) {
      if (!/^\d+$/.test(String(opts.limit))) throw new CliError('--limit 必须是 1..200 的整数');
      limit = Number(opts.limit);
      if (limit < 1 || limit > 200) throw new CliError('--limit 必须是 1..200 的整数');
      query.limit = limit;
    }
    if (opts.tail === true) query.tail = '1';
    return {
      kind: 'details', method: 'GET', route: `/v1/jobs/${encodeURIComponent(batchId)}/results`, batchId,
      query, limitExplicit: limit !== null, out: opts.out ? path.resolve(opts.out) : null,
      evidence: opts.evidence === true, full,
    };
  }
  if (command === 'cpu-budget') {    const body = {};
    if (opts.enabled !== undefined) {
      if (opts.enabled !== 'true' && opts.enabled !== 'false') throw new CliError('--enabled 只能是 true 或 false');
      body.enabled = opts.enabled === 'true';
    }
    const numericMap = { 'target-percent': 'targetPercent', 'hard-cap-percent': 'hardCapPercent', 'max-instances': 'maxInstances', 'deadband-percent': 'deadbandPercent', 'min-expand-interval-ms': 'minExpandIntervalMs', 'min-free-mem-mb': 'minFreeMemMbPerInstance' };
    for (const [flag, key] of Object.entries(numericMap)) {
      if (opts[flag] === undefined) continue;
      if (!/^\d+(\.\d+)?$/.test(opts[flag])) throw new CliError(`--${flag} 必须是非负数字`);
      body[key] = Number(opts[flag]);
    }
    const hasBody = Object.keys(body).length > 0;
    return { kind: 'cpu-budget', method: hasBody ? 'POST' : 'GET', route: '/v1/cpu-budget', ...(hasBody ? { body } : {}) };
  }
  if (command === 'seeds') {
    const cfgBody = {};
    for (const k of ['enabled', 'auto']) {
      if (opts[k] !== undefined) {
        if (opts[k] !== 'true' && opts[k] !== 'false') throw new CliError(`--${k} 只能是 true 或 false`);
        cfgBody[k] = opts[k] === 'true';
      }
    }
    if (opts.branch !== undefined) {
      if (!/^[A-Za-z0-9][A-Za-z0-9/_-]{0,119}$/.test(opts.branch) || opts.branch.includes('..')) throw new CliError('--branch 非法');
      cfgBody.branch = opts.branch;
    }
    const isCfg = Object.keys(cfgBody).length > 0;
    const timeoutSeconds = opts.timeout !== undefined ? Number(opts.timeout) : 600;
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 1200) throw new CliError('--timeout 必须是 1..1200 的整数秒');
    return {
      kind: 'seeds', method: isCfg ? 'POST' : 'GET', route: isCfg ? '/v1/seeds/config' : '/v1/seeds',
      ...(isCfg ? { body: cfgBody } : {}), watch: opts.watch === true, timeoutSeconds,
    };
  }
  if (command === 'seed-refresh') {
    const body = {};
    if (opts.branch !== undefined) {
      if (!/^[A-Za-z0-9][A-Za-z0-9/_-]{0,119}$/.test(opts.branch) || opts.branch.includes('..')) throw new CliError('--branch 非法');
      body.branch = opts.branch;
    }
    if (opts.machines !== undefined) {
      const ids = csvValues([opts.machines]);
      if (!ids.length || ids.some((id) => !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id))) throw new CliError('--machines 机器名格式非法');
      body.machineIds = [...new Set(ids)];
    }
    if (opts.reinstall === true) body.npmCi = 'always';
    const timeoutSeconds = opts.timeout !== undefined ? Number(opts.timeout) : 600;
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 1200) throw new CliError('--timeout 必须是 1..1200 的整数秒');
    return { kind: 'seed-refresh', method: 'POST', route: '/v1/seeds/refresh', body, watch: opts.watch === true, timeoutSeconds };
  }
  if (command === 'cli-config') {
    const timeoutSeconds = opts.timeout !== undefined ? Number(opts.timeout) : 300;
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 1200) throw new CliError('--timeout 必须是 1..1200 的整数秒');
    let enable = true;
    if (opts.enable !== undefined) {
      if (opts.enable !== 'true' && opts.enable !== 'false') throw new CliError('--enable 只能是 true 或 false');
      enable = opts.enable === 'true';
    }
    if (opts.machine !== undefined) {
      const id = String(opts.machine).trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id)) throw new CliError('--machine 机器名格式非法');
      return { kind: 'cli-config', method: 'POST', route: `/v1/nodes/${id}/cli-config`, machineId: id, body: { enabled: enable }, watch: opts.watch === true, timeoutSeconds };
    }
    if (opts.enable !== undefined) throw new CliError('--enable 需与 --machine 一起使用');
    return { kind: 'cli-config', method: 'GET', route: '/v1/nodes', machineId: null, watch: opts.watch === true, timeoutSeconds };
  }
  if (command === 'labels') {
    const machineId = positionals[0];
    if (typeof machineId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(machineId)) throw new CliError('--machineId 非法');
    if (opts.set !== undefined && (opts.add !== undefined || opts.remove !== undefined)) throw new CliError('--set 不能与 --add/--remove 同时使用');
    const labelCheck = (arr) => {
      for (const l of arr) if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,39}$/.test(l)) throw new CliError(`非法标签：${short(l, 40)}`);
      return arr;
    };
    if (opts.set !== undefined) {
      return { kind: 'labels', method: 'POST', route: `/v1/nodes/${encodeURIComponent(machineId)}/labels`, body: { labels: labelCheck(csvValues(opts.set)) }, machineId };
    }
    const add = labelCheck(csvValues(opts.add)), remove = labelCheck(csvValues(opts.remove));
    if (add.length || remove.length) {
      const body = {};
      if (add.length) body.add = add;
      if (remove.length) body.remove = remove;
      return { kind: 'labels', method: 'POST', route: `/v1/nodes/${encodeURIComponent(machineId)}/labels`, body, machineId };
    }
    return { kind: 'labels', method: 'GET', route: '/v1/nodes', machineId };
  }
  if (command === 'logs' || command === 'evidence') {
    const batchId = positionals[0];
    if (!validJobId(batchId)) throw new CliError(`非法作业 id：${short(batchId ?? '', 40)}`);
    if (command === 'evidence' && !opts.out) throw new CliError('evidence 需要 --out <目录>');
    return {
      kind: command, batchId, unitFilters: opts.unit ?? [], all: opts.all === true, full: opts.full === true,
      out: opts.out ?? null,
    };
  }
  if (!['status', 'result', 'report', 'watch', 'wait', 'cancel'].includes(command)) {
    throw new CliError(`未知子命令：${short(command, 40)}`);
  }
  const id = positionals[0];
  if (!validJobId(id)) throw new CliError(`非法作业 id：${short(id ?? '', 40)}`);
  const jobRoute = `/v1/jobs/${encodeURIComponent(id)}`;
  if (command === 'report') return {method:'GET',route:jobRoute+'/report',kind:'report',full:true};
  if (command === 'status') return { method: 'GET', route: jobRoute, kind: 'status', full };
  if (command === 'cancel') return { method: 'POST', route: `${jobRoute}/cancel`, body: {}, kind: 'cancel' };
  if (command === 'result') {
    const body = {};
    if (opts['dry-run'] === true) body.dryRun = true;
    if (opts.domains !== undefined) body.domains = scopeChecked(() => validateDomains(csvValues(opts.domains)));
    return { method: 'POST', route: `${jobRoute}/result`, body, kind: 'result', full, timeoutMs: RESULT_TIMEOUT_MS };
  }
  const after = opts.after;
  if (after !== undefined && (after.length < 1 || after.length > 256 || !CURSOR_RE.test(after))) {
    throw new CliError('--after cursor 格式非法');
  }
  let timeoutSeconds = DEFAULT_WAIT_SECONDS;
  if (opts.timeout !== undefined) {
    if (!/^\d{1,3}$/.test(opts.timeout)) throw new CliError('--timeout 必须是 1..600 的整数秒');
    timeoutSeconds = Number(opts.timeout);
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > MAX_WAIT_SECONDS) {
      throw new CliError('--timeout 必须在 1..600 秒之间');
    }
  }
  return { kind: command, id, jobRoute, after, timeoutSeconds, full };
}

export async function apiRequest(config, { method = 'GET', route, body, timeoutMs = HTTP_TIMEOUT_MS }, fetchImpl) {
  const url = config.base + route;
  if (new URL(url).origin !== config.origin) throw new CliError('请求地址越出配置的 TestHub origin');
  const headers = { accept: 'application/json', authorization: `Bearer ${config.token}`, 'x-b3-traceid': currentTraceId() || newTraceId() };
  if (body !== undefined) headers['content-type'] = 'application/json';
  let response;
  try {
    response = await fetchImpl(url, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const code = error?.cause?.code ?? error?.code ?? error?.name ?? 'NETWORK_ERROR';
    throw new CliError(`TestHub 请求失败（${method} ${route.split('?')[0]}）：${redactError(error?.message ?? String(error), config.token)}`, { code, transient:true });
  }
  if (response.status >= 300 && response.status < 400) {
    await response.arrayBuffer().catch(() => {});
    throw new CliError(`拒绝跟随服务端重定向（HTTP ${response.status}）`, { status: response.status });
  }
  if (response.url && new URL(response.url).origin !== config.origin) {
    throw new CliError('响应 origin 与配置不一致（已拒绝）');
  }
  let text;
  try {
    text = await response.text();
  } catch (error) {
    throw new CliError(`读取 TestHub 响应失败：${redactError(error?.message ?? String(error), config.token)}`,{transient:true});
  }
  if (!response.ok) {
    let detail = '';
    let code;
    try {
      const bodyJson = JSON.parse(text);
      if (isPlainObject(bodyJson)) {
        const rawDetail = typeof bodyJson.error === 'string' ? bodyJson.error : (bodyJson.error?.message ?? bodyJson.message);
        if (rawDetail !== undefined && rawDetail !== null) detail = short(rawDetail, 240);
        if (typeof bodyJson.code === 'string' || typeof bodyJson.code === 'number') code = String(bodyJson.code).slice(0, 80);
      }
    } catch { /* 非 JSON 错误体走下方纯文本摘要 */ }
    if (!detail && text) detail = short(text, 200);
    detail = redactError(detail, config.token);
    const respTrace = response.headers?.get?.('x-b3-traceid') || undefined;
    throw new CliError(`TestHub HTTP ${response.status}${detail ? '：' + detail : ''}`, { status: response.status, ...(code ? { code } : {}), ...(respTrace ? { traceId: respTrace } : {}) });
  }
  let data;
  try {
    data = text.trim() ? JSON.parse(text) : null;
  } catch {
    throw new CliError(`TestHub 响应不是合法 JSON（HTTP ${response.status}）`, { status: response.status });
  }
  return data;
}

const isTerminalStatus = (status) => TERMINAL_SET.has(String(status ?? '').toLowerCase());
const hasAlerts = (summary) => Array.isArray(summary?.alerts) && summary.alerts.length > 0;
const NON_PASSING_UNIT_STATES = new Set(['failed', 'fail', 'error', 'failed-alone', 'blocked', 'cancelled', 'canceled']);
const isFailedUnit = (unit) => isPlainObject(unit) && FAILED_UNIT_STATES.has(String(unit.state ?? '').toLowerCase());
const isNonPassingUnit = (unit) => isPlainObject(unit) && NON_PASSING_UNIT_STATES.has(String(unit.state ?? '').toLowerCase());

function stopReason(summary) {
  const status = String(summary?.status ?? '').toLowerCase();
  if (TERMINAL_SET.has(status)) return status;
  return null;
}

function formatErrorDetail(error) {
  if (error === undefined || error === null || error === '') return null;
  if (typeof error === 'string') return short(error, 240);
  if (isPlainObject(error) && typeof error.message === 'string') return short(error.message, 240);
  return short(safeStringify(error), 240);
}

function compactAlert(alert) {
  if (typeof alert === 'string') return short(alert, 240);
  if (isPlainObject(alert)) {
    const msg = alert.message ?? alert.text ?? alert.error ?? alert.reason;
    if (typeof msg === 'string') {
      const prefix = [alert.code, alert.machineId ?? alert.machine]
        .filter((v) => (typeof v === 'string' || typeof v === 'number') && String(v))
        .join(' ');
      return short(prefix ? `${prefix}: ${msg}` : msg, 240);
    }
  }
  return short(safeStringify(alert), 240);
}

function summarizeMachines(units) {
  if (!Array.isArray(units)) return [];
  const byMachine = new Map();
  for (const unit of units) {
    if (!isPlainObject(unit) || typeof unit.machineId !== 'string' || !unit.machineId) continue;
    let entry = byMachine.get(unit.machineId);
    if (!entry) {
      entry = { machineId: unit.machineId, total: 0, passed: 0, running: 0, failed: 0, pending: 0, current: [] };
      byMachine.set(unit.machineId, entry);
    }
    entry.total++;
    const state = String(unit.state ?? '').toLowerCase();
    if (FAILED_UNIT_STATES.has(state)) entry.failed++;
    else if (PASSED_UNIT_STATES.has(state)) entry.passed++;
    else if (RUNNING_UNIT_STATES.has(state)) {
      entry.running++;
      if (entry.current.length < 3 && typeof unit.file === 'string' && unit.file) entry.current.push(short(unit.file, 80));
    } else entry.pending++;
  }
  return [...byMachine.values()].map((entry) => {
    if (entry.current.length === 0) delete entry.current;
    return entry;
  });
}

function compactCounts(summary) {
  if (isPlainObject(summary.counts)) {
    const out = {};
    for (const [key, value] of Object.entries(summary.counts).slice(0, 16)) {
      if (typeof value === 'number' || typeof value === 'string') out[key] = value;
    }
    if (Object.keys(out).length) return out;
  }
  if (!Array.isArray(summary.units)) return null;
  const counts = {};
  for (const unit of summary.units) {
    const state = String(isPlainObject(unit) ? (unit.state ?? 'unknown') : 'unknown');
    counts[state] = (counts[state] ?? 0) + 1;
  }
  return counts;
}

/** 组内多文件时从 outputTail/error 文本中挑出真正失败的文件，匹配不到回退组首 unit.file */
export function pickFailureFile(unit, outputTail = '') {
  if (!isPlainObject(unit)) return null;
  const candidates = Array.isArray(unit.files) && unit.files.length
    ? unit.files.filter((f) => typeof f === 'string' && f)
    : (typeof unit.file === 'string' && unit.file ? [unit.file] : []);
  if (!candidates.length) return unit.unitId ?? null;
  if (candidates.length === 1) return candidates[0];
  const hay = `${typeof outputTail === 'string' ? outputTail : ''}\n${typeof unit.error === 'string' ? unit.error : ''}`;
  for (const file of candidates) {
    const base = file.split('/').pop();
    if (hay.includes(file) || (base && (hay.includes(base) || hay.includes(base.replace(/\./g, '\\.'))))) return file;
  }
  return (typeof unit.file === 'string' && unit.file) ? unit.file : candidates[0];
}

export function compactSummary(summary, opts = {}) {
  const fullResults = opts && opts.fullResults && typeof opts.fullResults === 'object' ? opts.fullResults : null;
  if (!isPlainObject(summary)) throw new CliError('服务端作业摘要不是 JSON 对象');
  const out = {};
  if (summary.id !== undefined) out.id = summary.id;
  if (summary.repo !== undefined) out.repo = summary.repo;
  if (typeof summary.traceId === 'string' && summary.traceId) out.traceId = summary.traceId;
  if(summary.afterJob)Object.assign(out,{afterJob:summary.afterJob,waitingFor:summary.waitingFor});
  if (summary.paused === true) out.paused = true;
  out.status = summary.status ?? null;
  out.done = isTerminalStatus(summary.status);
  out.safeToWait = typeof summary.safeToWait === 'boolean' ? summary.safeToWait : !hasAlerts(summary);
  if (summary.cursor !== undefined && summary.cursor !== null) out.cursor = summary.cursor;
  if (typeof summary.total === 'number') out.total = summary.total;
  else if (Array.isArray(summary.units)) out.total = summary.units.length;
  const counts = compactCounts(summary);
  if (counts) out.counts = counts;
  if (summary.etaSeconds !== undefined && summary.etaSeconds !== null) out.etaSeconds = summary.etaSeconds;

  const machines = summarizeMachines(summary.units);
  if (machines.length) out.machines = machines;

  if (Array.isArray(summary.units)) {
    const failed = summary.units.filter(isNonPassingUnit);
    if (failed.length) {
      out.failures = failed.slice(0, MAX_FAILURES_SHOWN).map((unit) => {
        const full = fullResults && typeof unit.unitId === 'string'
          ? (fullResults instanceof Map ? fullResults.get(unit.unitId) : fullResults[unit.unitId])
          : null;
        const tailRaw = typeof unit.outputTail === 'string' && unit.outputTail ? unit.outputTail : (typeof full?.outputTail === 'string' ? full.outputTail : '');
        const tail = tailRaw ? tailRaw.slice(-2000) : '';
        const errDetail = unit.error ?? full?.error ?? null;
        const item = {
          file: pickFailureFile({ ...unit, error: typeof errDetail === 'string' ? errDetail : formatErrorDetail(errDetail) }, tail),
          state: String(unit.state ?? 'failed'),
          error: formatErrorDetail(errDetail),
        };
        if (Array.isArray(unit.files) && unit.files.length > 1) item.files = unit.files.slice(0, 16);
        if (tail) item.outputTail = tail;
        if (typeof unit.branch === 'string' && unit.branch) item.branch = unit.branch;
        if (typeof unit.machineKind === 'string' && unit.machineKind) item.machineKind = unit.machineKind;
        return item;
      });
      if (failed.length > MAX_FAILURES_SHOWN) out.failuresTotal = failed.length;
    }
  }
  if (hasAlerts(summary)) {
    out.alerts = summary.alerts.slice(0, MAX_ALERTS_SHOWN).map(compactAlert);
    if (summary.alerts.length > MAX_ALERTS_SHOWN) out.alertsTotal = summary.alerts.length;
  }
  return out;
}

function shapeSummary(summary, full, extra = {}) {
  if (!isPlainObject(summary)) throw new CliError('服务端作业摘要不是 JSON 对象');
  return full ? { ...summary, ...extra } : { ...compactSummary(summary), ...extra };
}

function cursorParam(cursor) {
  if (typeof cursor === 'string' && cursor.length > 0 && cursor.length <= 512) return cursor;
  if (typeof cursor === 'number' && Number.isFinite(cursor)) return String(cursor);
  return null;
}

function statusExitCode(summary) {
  const status = String(summary?.status ?? '').toLowerCase();
  return status === 'failed' || status === 'blocked' || status === 'cancelled' ? EXIT_FAILED : EXIT_OK;
}

async function runWait(request, config, deps) {
  const { jobRoute, full, timeoutSeconds } = request;
  const fetchImpl = deps.fetchImpl;
  const sleep = deps.sleep;
  const startedAt = Date.now();
  const deadline = startedAt + timeoutSeconds * 1000;
  const explicitAfter = request.after !== undefined;
  let cursor = explicitAfter ? request.after : null;
  let baselineCursor = cursor;

  let last = null;
  if (!explicitAfter) {
    // 首次订阅补发当前已知的失败，之后只关注新失败和终态
    last = await apiRequestWithRetry(config, { method: 'GET', route: jobRoute }, fetchImpl, sleep);
    const initialStop = stopReason(last) ?? (last.units?.some(isNonPassingUnit) ? 'failure' : null);
    if (initialStop) {
      return {
        code: initialStop === 'passed' ? EXIT_OK : EXIT_FAILED,
        payload: shapeSummary(last, full, { reason: initialStop, timedOut: false }),
      };
    }
    cursor = last?.cursor ?? null;
    baselineCursor = cursor;
  }

  let consecutiveTransientErrors = 0;
  for (;;) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      const summary = last ?? { id: request.id, status: null, safeToWait: true, alerts: [] };
      return {
        code: EXIT_WAIT_TIMEOUT,
        payload: shapeSummary(summary, full, { reason: 'timeout', timedOut: true }),
      };
    }
    // 单次持有不超过 LONG_POLL_MAX_SECONDS（避开 Cloudflare ~100s 代理超时），也不超本轮剩余预算
    const pollSeconds = Math.max(1, Math.min(LONG_POLL_MAX_SECONDS, Math.floor(remainingMs / 1000)));
    const afterValue = cursorParam(cursor);
    const query = new URLSearchParams();
    if (afterValue !== null) query.set('after', afterValue);
    query.set('timeout', String(pollSeconds));
    const requestStart = Date.now();
    try {
      last = await apiRequest(
        config,
        { method: 'GET', route: `${jobRoute}/wait?${query.toString()}`, timeoutMs: pollSeconds * 1000 + LONG_POLL_GRACE_MS },
        fetchImpl,
      );
    } catch (error) {
      // 524（代理切断长轮询）与其它瞬时网关/网络错误自动退避重试；游标未推进，续等不丢事件也不重提批次
      if (!isTransientHttpError(error)) throw error;
      consecutiveTransientErrors += 1;
      if (deadline - Date.now() <= 0) continue;
      const backoffMs = Math.min(8000, 800 * (2 ** Math.min(3, consecutiveTransientErrors - 1)));
      const pauseMs = Math.min(backoffMs, Math.max(0, deadline - Date.now()));
      if (pauseMs > 0) await sleep(pauseMs);
      continue;
    }
    consecutiveTransientErrors = 0;
    const reason = stopReason(last);
    if (reason) {
      return {
        code: reason === 'passed' ? EXIT_OK : EXIT_FAILED,
        payload: shapeSummary(last, full, { reason, timedOut: false }),
      };
    }
    const nextCursor = last?.cursor ?? null;
    if (nextCursor !== null && baselineCursor !== null && String(nextCursor) !== String(baselineCursor)) {
      // 游标相对基线变化（新增失败项或终态）：立即回主模型，不继续长等吞掉事件
      return {
        code: EXIT_OK,
        payload: shapeSummary(last, full, { reason: 'event', timedOut: false }),
      };
    }
    if (nextCursor !== null) {
      cursor = nextCursor;
      baselineCursor = nextCursor;
    }
    // 服务端未持有长轮询（立即空返回）时做短暂退避，避免空转打满 CPU/服务端；正常长轮询不 sleep
    const elapsed = Date.now() - requestStart;
    if (elapsed < 200) {
      const pauseMs = Math.min(500, Math.max(0, deadline - Date.now()));
      if (pauseMs > 0) await sleep(pauseMs);
    }
  }
}

export async function binaryRequest(config, route, fetchImpl) {
  const url = config.base + route;
  if (new URL(url).origin !== config.origin) throw new CliError('请求地址越出配置的 TestHub origin');
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: { accept: '*/*', authorization: `Bearer ${config.token}`, 'x-b3-traceid': currentTraceId() || newTraceId() },
    redirect: 'manual',
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  if (response.status >= 300 && response.status < 400) throw new CliError(`拒绝跟随服务端重定向（HTTP ${response.status}）`);
  if (!response.ok) throw new CliError(`下载证据失败（HTTP ${response.status}）`, { status: response.status });
  return Buffer.from(await response.arrayBuffer());
}

function selectToolUnits(summary, unitFilters, all) {
  const list = Array.isArray(summary?.units) ? summary.units : [];
  let picked;
  if (unitFilters.length) {
    picked = list.filter((u) => unitFilters.some((f) => String(u.unitId ?? '').startsWith(f) || String(u.file ?? '').includes(f)));
  } else if (all) {
    picked = list;
  } else {
    picked = list.filter((u) => ['failed', 'blocked', 'cancelled'].includes(String(u.state)));
  }
  return picked.slice(0, 64);
}

async function runDetailsQuery(request, config, fetchImpl) {
  const qs = (obj) => {
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== null) sp.set(k, String(v));
    const s = sp.toString();
    return s ? '?' + s : '';
  };
  if (!request.out) {
    const data = await apiRequest(config, { method: 'GET', route: request.route + qs(request.query) }, fetchImpl);
    return { code: EXIT_OK, payload: data };
  }

  const outRoot = path.resolve(request.out);
  const unitsDir = path.join(outRoot, 'units');
  mkdirSync(unitsDir, { recursive: true });
  const limit = request.limitExplicit ? request.query.limit : 200;
  const baseQuery = { ...request.query };
  delete baseQuery.limit;
  delete baseQuery.after;
  const indexUnits = [];
  const seen = new Set();
  let after = null;
  let meta = null;

  for (;;) {
    const pageQuery = { ...baseQuery, limit, ...(after ? { after } : {}) };
    const page = await apiRequest(config, { method: 'GET', route: request.route + qs(pageQuery), timeoutMs: 60_000 }, fetchImpl);
    meta ??= { status: page.status ?? null, done: page.done ?? null, counts: page.counts ?? null, inputs: page.inputs ?? null };
    for (const u of page.units ?? []) {
      if (!u?.unitId || seen.has(u.unitId)) continue;
      seen.add(u.unitId);
      const info = await apiRequest(config, { method: 'GET', route: u.detailUrl, timeoutMs: 60_000 }, fetchImpl).catch(() => null);
      let cases = [];
      const isGaSummary = info?.detail?.kind === 'ga-unit-summary';
      if (info?.detail?.available === true && !isGaSummary) {
        let caseAfter = 0;
        for (;;) {
          const sep = u.detailUrl.includes('?') ? '&' : '?';
          const cp = await apiRequest(config, {
            method: 'GET',
            route: `${u.detailUrl}${sep}cases=all&limit=1000&after=${caseAfter}`,
            timeoutMs: 60_000,
          }, fetchImpl).catch(() => null);
          if (!cp?.detail?.cases) break;
          cases = cases.concat(cp.detail.cases.items ?? []);
          const next = cp.detail.cases.nextAfter;
          if (next === null || next === undefined || cases.length > 50_000) break;
          caseAfter = next;
        }
      }
      const unitRecord = {
        unit: u,
        detail: info?.detail ? (({ cases: _omit, ...rest }) => rest)(info.detail) : { available: false, reason: info ? 'no-detail' : 'unit-detail-fetch-failed' },
        outputTail: info?.detail?.outputTail ?? info?.full?.outputTail ?? null,
        cases,
      };
      const text = JSON.stringify(unitRecord) + '\n';
      const detailFile = `units/${u.unitId}.json`;
      writeFileSync(path.join(outRoot, detailFile), text, 'utf8');
      const entry = {
        unitId: u.unitId, file: u.file ?? null, files: u.files ?? null, kind: u.kind ?? null,
        sha: u.sha ?? null, branch: u.branch ?? null, state: u.state, machineId: u.machineId ?? null,
        machineKind: u.machineKind ?? null, durationMs: u.durationMs ?? null, error: u.error ?? null,
        caseSummary: u.caseSummary ?? null, casesCount: cases.length,
        detailAvailable: unitRecord.detail.available === true,
        detailFile, detailSha256: sha256HexOf(Buffer.from(text, 'utf8')),
      };
      if (request.evidence) entry.visualEvidence = await pullUnitEvidenceToDisk(config, fetchImpl, outRoot, u.unitId);
      indexUnits.push(entry);
    }
    if (!page.nextAfter) break;
    after = page.nextAfter;
  }

  const index = {
    batchId: request.batchId, ...meta, pulledAt: new Date().toISOString(),
    unitCount: indexUnits.length, units: indexUnits,
  };
  const indexPath = path.join(outRoot, 'index.json');
  writeFileSync(indexPath, JSON.stringify(index, null, 2) + '\n', 'utf8');
  return { code: EXIT_OK, payload: { batchId: request.batchId, ...meta, unitCount: indexUnits.length, savedTo: outRoot, indexPath } };
}

async function pullUnitEvidenceToDisk(config, fetchImpl, outRoot, unitId) {
  const ev = await apiRequest(config, { method: 'GET', route: `/v1/units/${encodeURIComponent(unitId)}/evidence` }, fetchImpl).catch(() => null);
  const files = Array.isArray(ev?.files) ? ev.files.slice(0, 10_000) : [];
  const unitRoot = path.resolve(outRoot, 'evidence', unitId);
  for (const f of files) {
    if (!f || typeof f.name !== 'string') continue;
    const dest = path.resolve(unitRoot, ...f.name.split('/'));
    if (!dest.startsWith(unitRoot + path.sep)) continue;
    const route = `/v1/units/${encodeURIComponent(unitId)}/evidence/${f.name.split('/').map(encodeURIComponent).join('/')}`;
    const buf = await binaryRequest(config, route, fetchImpl);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, buf);
  }
  const indexPath = path.join(unitRoot, 'visual-evidence.json');
  if (!existsSync(indexPath)) return { present: false, files: files.length };
  try {
    const meta = JSON.parse(readFileSync(indexPath, 'utf8'));
    const problems = [];
    if (meta.complete !== true) problems.push(`visual-evidence complete=${meta.complete} missing=${Array.isArray(meta.missing) ? meta.missing.length : '?'}`);
    for (const item of (meta.files ?? []).slice(0, 10_000)) {
      if (!item?.uploaded || typeof item.name !== 'string') continue;
      const candidates = [path.resolve(unitRoot, 'visual', ...item.name.split('/')), path.resolve(unitRoot, ...item.name.split('/'))];
      const hit = candidates.find((p) => p.startsWith(unitRoot + path.sep) && existsSync(p));
      if (!hit) { problems.push(`missing file ${item.name}`); continue; }
      const buf = readFileSync(hit);
      if (buf.length !== item.size || sha256HexOf(buf) !== item.sha256) problems.push(`sha256/size mismatch ${item.name}`);
    }
    const specDir = existsSync(path.join(unitRoot, 'visual', 'manifest.json')) ? path.join(unitRoot, 'visual') : unitRoot;
    return { present: true, complete: meta.complete === true, verified: problems.length === 0, specDir, manifestSha256: meta.manifestSha256 ?? null, problems: problems.slice(0, 20), fileCount: meta.uploadedCount ?? null };
  } catch (error) {
    return { present: true, complete: false, verified: false, problems: [String(error?.message ?? error).slice(0, 160)] };
  }
}

async function runAdminTool(request, config, fetchImpl) {
  if (request.kind === 'details') return runDetailsQuery(request, config, fetchImpl);
  if (request.kind === 'cpu-budget') {
    const data = await apiRequest(config, { method: request.method, route: request.route, ...(request.body ? { body: request.body } : {}) }, fetchImpl);
    return { code: EXIT_OK, payload: data?.budget ?? data };
  }
  if (request.kind === 'labels') {
    if (request.method === 'POST') {
      const data = await apiRequest(config, { method: 'POST', route: request.route, body: request.body }, fetchImpl);
      return { code: EXIT_OK, payload: data };
    }
    const nodes = await apiRequest(config, { method: 'GET', route: '/v1/nodes' }, fetchImpl);
    const node = (Array.isArray(nodes) ? nodes : []).find((n) => n?.machineId === request.machineId);
    if (!node) throw new CliError(`未找到节点 ${request.machineId}`);
    return { code: EXIT_OK, payload: { machineId: node.machineId, labels: node.labels ?? [], online: node.online, freeSlots: node.freeSlots, targetSlots: node.targetSlots ?? null, multiInstance: node.multiInstance === true } };
  }
  const summary = await apiRequest(config, { method: 'GET', route: `/v1/jobs/${encodeURIComponent(request.batchId)}` }, fetchImpl);
  const units = selectToolUnits(summary, request.unitFilters, request.all);
  if (request.kind === 'logs') {
    const items = [];
    for (const u of units) {
      const base = `/v1/units/${encodeURIComponent(u.unitId)}`;
      const info = await apiRequest(config, { method: 'GET', route: `${base}/result` }, fetchImpl).catch(() => null);
      const ev = await apiRequest(config, { method: 'GET', route: `${base}/evidence` }, fetchImpl).catch(() => ({ files: [] }));
      items.push({
        unitId: u.unitId,
        file: u.file ?? null,
        visual: u.visual ?? null,
        state: u.state,
        machineId: u.machineId ?? null,
        durationMs: u.durationMs ?? null,
        error: info?.full?.error ?? info?.result?.error ?? u.error ?? null,
        outputTail: info?.full?.outputTail ?? null,
        progress: u.progress ?? info?.full?.progress ?? null,
        evidenceFiles: (ev?.files ?? []).map((f) => ({ name: f.name, size: f.size })),
        ...(request.full && info?.result ? { result: info.result } : {}),
      });
    }
    let savedTo = null;
    if (request.out) {
      savedTo = path.resolve(request.out);
      mkdirSync(savedTo, { recursive: true });
      for (const item of items) {
        const text = [`state=${item.state} machine=${item.machineId ?? '-'} unit=${item.unitId}`, `error: ${item.error ?? ''}`, '', '--- outputTail ---', item.outputTail ?? ''].join('\n');
        writeFileSync(path.join(savedTo, `${item.unitId}.log`), text, 'utf8');
      }
      writeFileSync(path.join(savedTo, 'summary.json'), JSON.stringify(items, null, 2) + '\n', 'utf8');
    }
    return { code: EXIT_OK, payload: { batchId: request.batchId, status: summary.status ?? null, count: items.length, ...(savedTo ? { savedTo } : {}), units: items } };
  }
  // evidence download
  const outRoot = path.resolve(request.out);
  mkdirSync(outRoot, { recursive: true });
  let unitCount = 0, fileCount = 0, totalBytes = 0;
  for (const u of units) {
    const base = `/v1/units/${encodeURIComponent(u.unitId)}`;
    const ev = await apiRequest(config, { method: 'GET', route: `${base}/evidence` }, fetchImpl).catch(() => ({ files: [] }));
    const files = ev?.files ?? [];
    if (!files.length) continue;
    const unitRoot = path.resolve(outRoot, String(u.unitId));
    if (!unitRoot.startsWith(outRoot + path.sep)) continue;
    let unitWritten = 0;
    for (const f of files) {
      const dest = path.resolve(unitRoot, ...String(f.name).split('/'));
      if (!dest.startsWith(unitRoot + path.sep)) continue;
      const route = `${base}/evidence/${String(f.name).split('/').map(encodeURIComponent).join('/')}`;
      const buf = await binaryRequest(config, route, fetchImpl);
      mkdirSync(path.dirname(dest), { recursive: true });
      writeFileSync(dest, buf);
      unitWritten++;
      fileCount++;
      totalBytes += buf.length;
    }
    if (unitWritten) unitCount++;
  }
  return { code: EXIT_OK, payload: { batchId: request.batchId, out: outRoot, units: unitCount, files: fileCount, bytes: totalBytes } };
}

export function isTransientHttpError(error) {
  if (!error) return false;
  if (error.transient === true) return true;
  // 524：Cloudflare 源站响应超时（代理约 100s 切断长轮询），与 502/503/504 同属瞬时网关错误，游标未变可安全重试
  return [408, 429, 500, 502, 503, 504, 524].includes(Number(error.status));
}

/** 带幂等重试的 HTTP 请求：仅用于幂等 GET/POST，瞬时网络/超时/5xx/524 自动退避重试（isTransientHttpError），绝不重试 4xx 参数/冲突错误。 */
export async function apiRequestWithRetry(config, spec, fetchImpl, sleep, maxAttempts = 4) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await apiRequest(config, spec, fetchImpl);
    } catch (error) {
      lastError = error;
      if (!isTransientHttpError(error) || attempt === maxAttempts) throw error;
      await sleep(Math.min(8000, 800 * (2 ** (attempt - 1))));
    }
  }
  throw lastError;
}

/** 仅当所有 blocked 单元都是“未开跑（started:false）”的纯基础设施空结果时才允许 run 内部自动补跑。 */
export function isInfraOnlyBlockedSummary(summary) {
  if (!isPlainObject(summary) || !isPlainObject(summary.counts)) return false;
  const blocked = Number(summary.counts.blocked) || 0;
  if (blocked <= 0 || (Number(summary.counts.failed) || 0) !== 0 || (Number(summary.counts.cancelled) || 0) !== 0) return false;
  if (!Array.isArray(summary.units)) return false;
  const blockedUnits = summary.units.filter((u) => u && u.state === 'blocked');
  if (blockedUnits.length !== blocked) return false;
  return blockedUnits.every((u) => u.started === false);
}

const UNIT_TERMINAL_STATES = new Set(['passed', 'pass', 'ok', 'passed-alone', 'failed', 'fail', 'error', 'failed-alone', 'blocked', 'cancelled', 'canceled']);

function unitCoverageKeys(unit) {
  if (unit.visual && Number.isSafeInteger(unit.visual.index)) return [`v:${unit.file}#${unit.visual.index}`];
  const fs = Array.isArray(unit.files) && unit.files.length ? unit.files.filter((f) => typeof f === 'string' && f) : (unit.file ? [unit.file] : []);
  if (fs.length) return fs.map((f) => `f:${f}`);
  return [`u:${unit.unitId ?? ''}`];
}

/**
 * 合并原批与 infra-only 自动补跑批的单元视图（纯函数）：补跑批覆盖的同一文件/视觉分片覆盖原批未执行 blocked 单元，
 * 原批已 passed 但补跑批不含的单元保留，重算 counts/total/status。返回最后一棒的顶层元数据（id 保持最后一棒批次号）。
 */
export function mergeRetrySummaries(summaries) {
  const list = (Array.isArray(summaries) ? summaries : []).filter((s) => isPlainObject(s));
  if (!list.length) return { id: null, status: 'failed', done: true, total: 0, counts: {}, units: [] };
  const covered = new Set();
  const keptRev = [];
  for (let i = list.length - 1; i >= 0; i--) {
    const units = Array.isArray(list[i].units) ? list[i].units : [];
    for (let j = units.length - 1; j >= 0; j--) {
      const u = units[j];
      if (!isPlainObject(u)) continue;
      const keys = unitCoverageKeys(u);
      const remaining = keys.filter((k) => !covered.has(k));
      if (!remaining.length) continue;
      for (const k of remaining) covered.add(k);
      if (remaining.length === keys.length) {
        keptRev.push(u);
      } else {
        const remFiles = remaining.filter((k) => k.startsWith('f:')).map((k) => k.slice(2));
        keptRev.push(remFiles.length ? { ...u, files: remFiles, file: remFiles[0] } : u);
      }
    }
  }
  const mergedUnits = keptRev.reverse();
  const counts = {};
  for (const u of mergedUnits) {
    const state = String(u.state ?? 'unknown');
    counts[state] = (counts[state] ?? 0) + 1;
  }
  const failed = (counts.failed ?? 0) + (counts.fail ?? 0) + (counts.error ?? 0);
  const blocked = counts.blocked ?? 0;
  const cancelled = (counts.cancelled ?? 0) + (counts.canceled ?? 0);
  const nonTerminal = mergedUnits.some((u) => !UNIT_TERMINAL_STATES.has(String(u.state ?? '').toLowerCase()));
  const status = blocked ? 'blocked' : failed ? 'failed' : cancelled ? 'cancelled' : nonTerminal ? 'running' : 'passed';
  return {
    ...list[list.length - 1],
    status,
    done: UNIT_TERMINAL_STATES.has(status) || isTerminalStatus(status),
    total: mergedUnits.length,
    counts,
    units: mergedUnits,
  };
}

async function fetchFailureFullResults(summary, config, fetchImpl, limit = MAX_FAILURES_SHOWN) {
  const map = new Map();
  const failed = (Array.isArray(summary?.units) ? summary.units : [])
    .filter((u) => isNonPassingUnit(u) && typeof u.unitId === 'string' && u.unitId)
    .slice(0, limit);
  await Promise.all(failed.map(async (u) => {
    try {
      const info = await apiRequest(config, { method: 'GET', route: `/v1/units/${encodeURIComponent(u.unitId)}/result`, timeoutMs: HTTP_TIMEOUT_MS }, fetchImpl);
      if (info && isPlainObject(info.full)) map.set(u.unitId, info.full);
    } catch { /* 拉取 outputTail 失败不影响主结果 */ }
  }));
  return map;
}

function finalRunPayload(summary, reason, autoInfraRetries, startedMs, nowFn, fullResults = null, extra = {}) {
  const base = compactSummary(summary, { fullResults });
  delete base.cursor;
  return {
    ...base,
    id: summary.id,
    status: summary.status,
    done: true,
    reason,
    autoInfraRetries,
    elapsedSeconds: Math.max(0, Math.round((nowFn() - startedMs) / 1000)),
    ...extra,
  };
}

/**
 * 一键跑到终态（封装 estimate 确认门禁 → 幂等 submit → /wait 服务端长轮询（内部自管 cursor 与瞬时断线重连）→
 * infra-only blocked 自动补跑）：调用方只拿一份最终结果 JSON，不需理解游标、分片或跳片。
 */
export async function executeRunToTerminal(request, config, fetchImpl, sleep, nowFn = () => Date.now()) {
  const startedMs = nowFn();
  const deadline = startedMs + request.maxWaitSeconds * 1000;
  let currentId = null;
  let cursor = null;
  let autoInfraRetries = 0;
  let submitRepo = request.repo ?? 'xiaowang';
  let submitBranches = Array.isArray(request.branches) ? [...request.branches] : null;
  let lastSummary = null;

  if (request.resume) {
    currentId = request.resume;
    lastSummary = await apiRequestWithRetry(config, { method: 'GET', route: `/v1/jobs/${encodeURIComponent(currentId)}` }, fetchImpl, sleep);
    cursor = lastSummary?.cursor ?? null;
    submitRepo = lastSummary?.repo ?? submitRepo;
    if (Array.isArray(lastSummary?.units)) {
      submitBranches = [...new Set(lastSummary.units.map((u) => u?.branch).filter((b) => typeof b === 'string' && b))];
    }
  } else {
    if ((Array.isArray(request.body.tests) && request.body.tests.length > 0 && !request.body.retryFailedFrom) || request.body.suite === 'full') {
      const estBody = request.body.suite === 'full'
        ? { repo: request.repo, suite: 'full', branches: request.body.branches, ...(request.prefer ? { prefer: request.prefer } : {}) }
        : { repo: request.repo, tests: request.body.tests, ...(request.prefer ? { prefer: request.prefer } : {}) };
      const estimate = await apiRequest(config, { method: 'POST', route: '/v1/estimates', body: estBody, timeoutMs: HTTP_TIMEOUT_MS }, fetchImpl);
      if (estimate?.requiresUserConfirmation === true && !request.confirmYes) {
        return {
          code: EXIT_NEED_CONFIRMATION,
          payload: {
            ok: false,
            code: 'NEED_USER_CONFIRMATION',
            estimatedHubSeconds: estimate.estimatedHubSeconds ?? null,
            thresholds: estimate.thresholds ?? null,
            message: 'TestHub 预估执行超过 30 分钟：请先询问用户；确认后加 --yes 重跑同一命令（可指定同一 --id 幂等）',
          },
        };
      }
    }
    lastSummary = await apiRequestWithRetry(
      config,
      { method: 'POST', route: '/v1/jobs', body: request.body, timeoutMs: request.timeoutMs ?? SUBMIT_TIMEOUT_MS },
      fetchImpl, sleep,
    );
    currentId = lastSummary.id ?? request.body.id;
    cursor = lastSummary.cursor ?? null;
    if (!cursor) {
      lastSummary = await apiRequest(config, { method: 'GET', route: `/v1/jobs/${encodeURIComponent(currentId)}` }, fetchImpl);
      cursor = lastSummary.cursor;
    }
  }

  const chainIds = currentId ? [currentId] : [];
  const chainSummaries = [];
  const summaryView = () => (chainSummaries.length > 1 ? mergeRetrySummaries(chainSummaries) : lastSummary);
  const chainExtra = () => (chainIds.length > 1 ? { originalJobId: chainIds[0], batchChain: [...chainIds] } : {});
  let consecutiveNetErrors = 0;
  for (;;) {
    if (!lastSummary) {
      lastSummary = await apiRequest(config, { method: 'GET', route: `/v1/jobs/${encodeURIComponent(currentId)}` }, fetchImpl);
      if (lastSummary?.cursor !== undefined && lastSummary.cursor !== null) cursor = lastSummary.cursor;
    }
    const isDone = lastSummary.done === true || TERMINAL_SET.has(lastSummary.status);
    if (isDone) {
      const existingIdx = chainSummaries.findIndex((x) => x && x.id === lastSummary.id);
      if (existingIdx >= 0) chainSummaries[existingIdx] = lastSummary; else chainSummaries.push(lastSummary);
      if (lastSummary.status === 'passed') {
        const view = summaryView();
        const fullResults = await fetchFailureFullResults(view, config, fetchImpl);
        return { code: EXIT_OK, payload: finalRunPayload(view, 'passed', autoInfraRetries, startedMs, nowFn, fullResults, chainExtra()) };
      }
      const branches = (submitBranches && submitBranches.length)
        ? submitBranches
        : [...new Set((lastSummary.units ?? []).map((u) => u?.branch).filter((b) => typeof b === 'string' && b))];
      if (autoInfraRetries < MAX_RUN_AUTO_INFRA_RETRIES && isInfraOnlyBlockedSummary(lastSummary) && branches.length > 0) {
        const retryBody = {
          repo: lastSummary.repo || submitRepo,
          branches,
          retryFailedFrom: currentId,
          prefer: 'physical',
          id: randomUUID(),
        };
        const submitted = await apiRequestWithRetry(
          config,
          { method: 'POST', route: '/v1/jobs', body: retryBody, timeoutMs: SUBMIT_TIMEOUT_MS },
          fetchImpl, sleep,
        );
        lastSummary = submitted;
        currentId = lastSummary.id ?? retryBody.id;
        chainIds.push(currentId);
        cursor = lastSummary.cursor ?? null;
        autoInfraRetries += 1;
        consecutiveNetErrors = 0;
        continue;
      }
      const view = summaryView();
      const fullResults = await fetchFailureFullResults(view, config, fetchImpl);
      const reason = view.status;
      return { code: EXIT_FAILED, payload: finalRunPayload(view, reason, autoInfraRetries, startedMs, nowFn, fullResults, chainExtra()) };
    }

    const remainMs = deadline - nowFn();
    if (remainMs <= 0) {
      const view = summaryView();
      const base = compactSummary(view);
      delete base.cursor;
      return {
        code: EXIT_WAIT_TIMEOUT,
        payload: {
          ...base,
          id: currentId,
          reason: 'timeout',
          autoInfraRetries,
          resumeHint: `node test-hub/cli.mjs run --resume ${currentId}`,
        },
      };
    }
    if (!cursor) {
      lastSummary = null;
      continue;
    }

    const waitSec = Math.min(LONG_POLL_MAX_SECONDS, Math.max(5, Math.floor(remainMs / 1000)));
    const waitRoute = `/v1/jobs/${encodeURIComponent(currentId)}/wait?after=${encodeURIComponent(cursor)}&timeout=${waitSec}`;
    try {
      const next = await apiRequest(config, { method: 'GET', route: waitRoute, timeoutMs: waitSec * 1000 + LONG_POLL_GRACE_MS }, fetchImpl);
      consecutiveNetErrors = 0;
      const advanced = next?.cursor !== undefined && next.cursor !== cursor;
      if (next?.cursor !== undefined && next.cursor !== null) cursor = next.cursor;
      lastSummary = next;
      if (next && next.done !== true && !TERMINAL_SET.has(next.status) && !advanced) {
        await sleep(200);
      }
    } catch (error) {
      if (!isTransientHttpError(error)) throw error;
      consecutiveNetErrors += 1;
      if (consecutiveNetErrors >= 12) throw error;
      await sleep(1500);
    }
  }
}

export function runCli(argv = process.argv.slice(2), io = {}) {
  return runWithTrace(newTraceId(), () => runCliInScope(argv, io));
}

async function runCliInScope(argv, io) {
  const env = io.env ?? process.env;
  const fetchImpl = io.fetch ?? globalThis.fetch;
  const writeOut = io.stdout ?? ((text) => process.stdout.write(text));
  const writeErr = io.stderr ?? ((text) => process.stderr.write(text));
  const homedir = io.homedir ?? os.homedir;
  const sleep = io.sleep ?? ((ms) => delay(ms));

  let token = '';
  try {
    const parsed = parseCommand(argv);
    if (parsed.help) {
      writeOut(USAGE + '\n');
      return EXIT_OK;
    }
    const request = buildRequest(parsed);
    withLoopbackNoProxy(env);
    const config = await loadConfig({ env, homedir });
    token = config.token;

    let result;
    if (request.kind === 'seeds' || request.kind === 'seed-refresh') {
      const data = await apiRequest(
        config,
        { method: request.method, route: request.route, ...(request.body ? { body: request.body } : {}), timeoutMs: 120_000 },
        fetchImpl,
      );
      let payload = data;
      if (request.watch) {
        const started = Date.now();
        for (;;) {
          const view = await apiRequest(config, { method: 'GET', route: '/v1/seeds' }, fetchImpl);
          const mrows = Array.isArray(view?.machines) ? view.machines : [];
          const anyPending = mrows.some((m) => m && (m.pending || m.seedState?.inFlight));
          payload = view;
          if (!anyPending && Date.now() - started > 2000) break;
          if (Date.now() - started > request.timeoutSeconds * 1000) break;
          await sleep(5000);
        }
      }
      writeOut(redactText(JSON.stringify(payload), token) + '\n');
      return EXIT_OK;
    }
    if (request.kind === 'cli-config') {
      const summarize = (arr) => (Array.isArray(arr) ? arr : []).filter((n) => n && n.machineKind !== 'ga' && n.machineId !== 'ga-ci')
        .map((n) => ({ machineId: n.machineId, online: n.online === true, agentVersion: n.agentVersion || null, cliConfig: n.cliConfig || null }));
      let payload;
      if (request.method === 'POST') {
        payload = await apiRequest(config, { method: 'POST', route: request.route, body: request.body, timeoutMs: 30_000 }, fetchImpl);
      }
      if (request.watch || request.method === 'GET') {
        const started = Date.now();
        for (;;) {
          const nodes = await apiRequest(config, { method: 'GET', route: '/v1/nodes' }, fetchImpl);
          payload = summarize(nodes);
          if (!request.watch) break;
          const targets = request.machineId
            ? payload.filter((m) => m.machineId === request.machineId)
            : payload.filter((m) => m.cliConfig && m.cliConfig.targeted);
          const settled = targets.every((m) => m.cliConfig && (m.cliConfig.synced || m.cliConfig.state === 'error'));
          if (Date.now() - started > 2000 && (settled || request.machineId === null)) break;
          if (Date.now() - started > request.timeoutSeconds * 1000) break;
          await sleep(5000);
        }
      }
      writeOut(redactText(JSON.stringify(payload), token) + '\n');
      return EXIT_OK;
    }
    if (request.kind === 'cpu-budget' || request.kind === 'labels' || request.kind === 'logs' || request.kind === 'evidence' || request.kind === 'details') {
      const toolResult = await runAdminTool(request, config, fetchImpl);
      writeOut(redactText(JSON.stringify(toolResult.payload), token) + '\n');
      return toolResult.code;
    }
    if (request.kind === 'watch') {
      // One held request per subscription. Empty long-poll responses are never model notifications.
      let retry=500;
      for(;;){
        try{
          result=await runWait({...request, timeoutSeconds:480},config,{fetchImpl,sleep});
          if(result.code!==EXIT_WAIT_TIMEOUT)break;
          request.after=result.payload.cursor??request.after;
          retry=500;
        }catch(error){
          if(!isTransientHttpError(error))throw error;
          await sleep(retry);
          retry=Math.min(30000,retry*2);
        }
      }
    } else if (request.kind === 'wait') {
      result = await runWait(request, config, { fetchImpl, sleep });
    } else if (request.kind === 'run') {
      result = await executeRunToTerminal(request, config, fetchImpl, sleep);
    } else {
      const data = request.kind === 'submit'
        ? await apiRequestWithRetry(
          config,
          { method: request.method, route: request.route, body: request.body, timeoutMs: request.timeoutMs ?? SUBMIT_TIMEOUT_MS },
          fetchImpl, sleep,
        )
        : await apiRequest(
          config,
          { method: request.method, route: request.route, body: request.body, timeoutMs: request.timeoutMs ?? HTTP_TIMEOUT_MS },
          fetchImpl,
        );
      if (request.kind === 'estimate' || request.kind === 'ga-config') {
        result = { code: EXIT_OK, payload: request.kind === 'ga-config' ? (data?.config ?? data) : data };
      } else if (request.kind === 'nodes' || request.kind === 'list') {
        if (!Array.isArray(data)) throw new CliError(`GET ${request.route} 响应应为 JSON 数组`);
        result = {
          code: EXIT_OK,
          payload: request.kind === 'list' && !request.full ? data.map(compactSummary) : data,
        };
      } else if (request.kind === 'cancel') {
        result = { code: EXIT_OK, payload: data };
      } else if (request.kind === 'submit') {
        result = { code: EXIT_OK, payload: shapeSummary(data, request.full, request.full ? {} : { submitted: true }) };
      } else {
        const extra = request.kind === 'result' && !request.full && data.increments !== undefined
          ? { increments: data.increments }
          : {};
        result = { code: statusExitCode(data), payload: shapeSummary(data, request.full, extra) };
      }
    }
    writeOut(redactText(JSON.stringify(result.payload), token) + '\n');
    return result.code;
  } catch (error) {
    const message = redactError(short(error?.message ?? String(error), 400), token);
    const body = { ok: false, error: message };
    if (Number.isInteger(error?.status)) body.status = error.status;
    if (typeof error?.code === 'string' || typeof error?.code === 'number') body.code = redactError(String(error.code).slice(0, 80), token);
    if (typeof error?.traceId === 'string' && error.traceId) body.traceId = error.traceId;
    writeErr(redactText(JSON.stringify(body), token) + '\n');
    return EXIT_CLI_ERROR;
  }
}

const invokedDirectly = isMainModuleEntry(import.meta.url);
if (invokedDirectly) {
  runCli(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error) => {
      process.stderr.write(JSON.stringify({ ok: false, error: short(error?.message ?? String(error), 300) }) + '\n');
      process.exitCode = EXIT_CLI_ERROR;
    },
  );
}
