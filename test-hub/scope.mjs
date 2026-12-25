/**
 * TestHub 提交/增量共用的域过滤与增量选择参数校验（纯函数，无 IO 副作用；classify 只读）。
 * 供 server.mjs、increment.mjs、cli.mjs 共用，避免三处规则漂移。
 */
import { classify } from '../tools/testing/registry.mjs';

export const KNOWN_SCOPE_DOMAINS = Object.freeze([
  'home', 'kitchen', 'supermarket', 'boutique', 'town', 'bank', 'bus_company', 'hair_salon', 'server', 'tooling',
]);
const KNOWN_SET = new Set(KNOWN_SCOPE_DOMAINS);

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,39}$/;
const SELECTOR_RE = /^[A-Za-z0-9_@./+-]{1,500}$/;
const TOOLING_TEST_RE = /^(?:tools\/(?:testing|agent)\/tests|test-hub\/tests)\/(?:[^/]+\/)*[^/]+\.test\.mjs$/;

function fail(message) {
  const err = new Error(message);
  err.code = 'INVALID_REQUEST';
  throw err;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

/** 校验域过滤参数：非空数组、合法域名、去重。undefined/null 表示不过滤返回 null。 */
export function validateDomains(value) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || !value.length || value.length > KNOWN_SCOPE_DOMAINS.length) {
    fail('domains must be a non-empty array of known domain names');
  }
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string' || !KNOWN_SET.has(item)) {
      fail(`unknown domain: ${String(item).slice(0, 40)} (supported: ${KNOWN_SCOPE_DOMAINS.join(', ')})`);
    }
    if (!seen.has(item)) { seen.add(item); out.push(item); }
  }
  return out;
}

function safeClassifyDomains(file) {
  try {
    const info = classify(file, { coverage: 'focused' });
    return Array.isArray(info?.domains) ? info.domains : [];
  } catch {
    return [];
  }
}

/**
 * 一个选择器归属的域标签：
 * - 目录优先：`unit/kitchen`、`e2e/kitchen` 属于 home + kitchen；`boutique` 目录/文件名属于 boutique（70 号时尚馆，解决 legacy 分类不含 boutique 的漏选）。
 * - 其余走项目 registry 的 classify().domains（core/integration/legacy 等原样保留）。
 * - tooling 测试文件与固定 @ token 单独处理（见 matchesSelectorDomains）。
 */
export function selectorDomainTags(value) {
  const tags = new Set(safeClassifyDomains(value));
  const file = String(value ?? '').replace(/\\/g, '/');
  if (/^game-client\/tests\/(?:unit|e2e)\/kitchen\//.test(file) || file.includes('/kitchen/')) {
    tags.add('kitchen');
    tags.add('home');
  }
  if (/boutique/i.test(file)) tags.add('boutique');
  if (TOOLING_TEST_RE.test(file)) tags.add('tooling');
  return tags;
}

/**
 * 按域过滤选择器：
 * - domains 为空/null：不过滤，原样保留；
 * - @game-build / @docs 等固定检查 token：保留（它们不属某个业务域，是构建/文档门禁）；
 * - @server-typecheck：仅当 domains 含 'server' 时保留（避免给小屋/超市/时尚馆补测时带上无关服务端门禁）；
 * - 普通测试文件：selectorDomainTags 与 domains 有交集即保留。home 命中 kitchen（厨房属小屋），boutique 靠目录匹配覆盖 70 号。
 */
export function matchesSelectorDomains(value, domains) {
  if (!domains || !domains.length) return true;
  const wanted = domains instanceof Set ? domains : new Set(domains);
  if (typeof value !== 'string') return false;
  if (value.startsWith('@')) {
    if (value === '@server-typecheck') return wanted.has('server');
    return true;
  }
  const tags = selectorDomainTags(value);
  for (const d of wanted) if (tags.has(d)) return true;
  return false;
}

export function filterSelectorsByDomains(tests, domains) {
  if (!domains || !domains.length) return [...tests];
  return tests.filter((t) => matchesSelectorDomains(t, domains));
}

function validateFileKey(key, label) {
  if (typeof key !== 'string' || key.length < 1 || key.length > 500 || !SELECTOR_RE.test(key)
    || key.startsWith('@') || key.startsWith('/') || key.startsWith('-') || !key.endsWith('.spec.ts')) {
    fail(`${label} key must be a .spec.ts test file path, got ${String(key).slice(0, 80)}`);
  }
  for (const seg of key.split('/')) {
    if (!seg || seg === '.' || seg === '..') fail(`${label} key has invalid path segments`);
  }
}

/** visualShards: { "<spec.ts>": [非负整数分片 index...] } */
export function validateVisualShards(value) {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) fail('visualShards must be an object mapping spec path to shard index array');
  const keys = Object.keys(value);
  if (keys.length < 1 || keys.length > 64) fail('visualShards must name between 1 and 64 files');
  const out = {};
  for (const key of keys) {
    validateFileKey(key, 'visualShards');
    const arr = value[key];
    if (!Array.isArray(arr) || !arr.length || arr.length > 64) fail(`visualShards[${key}] must be a non-empty index array`);
    const seen = new Set();
    const indices = [];
    for (const item of arr) {
      if (!Number.isSafeInteger(item) || item < 0 || item >= 64) fail(`visualShards[${key}] index must be an integer in 0..63`);
      if (!seen.has(item)) { seen.add(item); indices.push(item); }
    }
    indices.sort((a, b) => a - b);
    out[key] = indices;
  }
  return out;
}

/** visualCases: { "<spec.ts>": ["<64位十六进制 caseHash>"...] } */
export function validateVisualCases(value) {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) fail('visualCases must be an object mapping spec path to caseHash array');
  const keys = Object.keys(value);
  if (keys.length < 1 || keys.length > 32) fail('visualCases must name between 1 and 32 files');
  const out = {};
  for (const key of keys) {
    validateFileKey(key, 'visualCases');
    const arr = value[key];
    if (!Array.isArray(arr) || !arr.length || arr.length > 512) fail(`visualCases[${key}] must contain 1..512 hashes`);
    const seen = new Set();
    const hashes = [];
    for (const item of arr) {
      if (typeof item !== 'string' || !SHA256_HEX_RE.test(item)) fail(`visualCases[${key}] entries must be 64-char lowercase hex caseHash`);
      if (!seen.has(item)) { seen.add(item); hashes.push(item); }
    }
    out[key] = hashes;
  }
  return out;
}

/** requireLabels: ["perf-baseline", ...] */
export function validateRequireLabels(value) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || !value.length || value.length > 16) fail('requireLabels must be a non-empty array of up to 16 labels');
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string' || !LABEL_RE.test(item)) fail(`invalid label: ${String(item).slice(0, 40)}`);
    if (!seen.has(item)) { seen.add(item); out.push(item); }
  }
  return out;
}
