/**
 * TestHub 的星语小镇项目专用 adapter：只负责把已选中的测试单元分组，并把一个分组翻译成受管入口命令。
 * 不执行测试、不调度、不读写文件、不信任客户端传入的任意参数。
 */
import { join, resolve } from 'node:path';
import { selectorArgs } from '../tools/testing/commands.mjs';

const GROUP_CAPS = Object.freeze({
  tooling: 3,
  'game-unit': 12,
  'server-unit': 12,
  'game-e2e': 3,
});

export const FIXED_TOKENS = Object.freeze({
  docs: '@docs',
  'browser-check': '@browser-check',
  voice: '@voice',
  'server-typecheck': '@server-typecheck',
  'game-build': '@game-build',
});

const ALL_KINDS = new Set([...Object.keys(GROUP_CAPS), ...Object.keys(FIXED_TOKENS)]);

// 只允许仓库内的 ASCII 安全路径段：排除 . / ..、反斜杠、绝对路径、驱动器、控制字符与正则元字符。
const SEGMENT = '[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*';
export const PATH_PATTERNS = Object.freeze({
  tooling: new RegExp(`^(?:tools/(?:agent|testing)|test-hub)/tests/(?:${SEGMENT}/)*${SEGMENT}\\.test\\.mjs$`),
  'game-unit': new RegExp(`^game-client/tests/unit/(?:${SEGMENT}/)*${SEGMENT}\\.test\\.ts$`),
  'server-unit': new RegExp(`^game-server/tests/(?:${SEGMENT}/)*${SEGMENT}\\.test\\.ts$`),
  'game-e2e': new RegExp(`^game-client/tests/e2e/(?:${SEGMENT}/)*${SEGMENT}\\.spec\\.ts$`),
});

const MAX_PATH_CHARS = 512;

/** 从 commit 文件列表中筛出全部测试文件选择器（按 PATH_PATTERNS 单源规则，去重排序；供 --suite full 使用） */
export function fullSuiteSelectorsFromFiles(files) {
  if (!Array.isArray(files)) return [];
  const patterns = Object.values(PATH_PATTERNS);
  const out = new Set();
  for (const f of files) {
    if (typeof f !== 'string' || !f.length || f.length > MAX_PATH_CHARS) continue;
    if (patterns.some((re) => re.test(f))) out.add(f);
  }
  return [...out].sort();
}
const MAX_CWD_CHARS = 4096;

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const brief = (value) => String(value).slice(0, 120);
const hasOwn = (object, key) => Object.hasOwn(object, key);

function validSeconds(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/**
 * 按 sha+branch+kind 聚合后均衡拆成小批：单批不超过类型上限，批大小相差至多 1。
 * 固定检查与浏览器文件各自独立成单元，缩短失败反馈与断点重跑范围；秒数求和，file 保持该批首个文件名。
 */
export function groupPlan(items) {
  if (!Array.isArray(items)) throw new TypeError('groupPlan expects an array of plan items');
  const groups = [];
  const byKey = new Map();
  for (const [index, item] of items.entries()) {
    if (!isPlainObject(item)) throw new Error(`groupPlan item ${index} must be an object`);
    const { branch, sha, file, kind, seconds } = item;
    if (typeof branch !== 'string' || !branch) throw new Error(`groupPlan item ${index} has invalid branch`);
    if (typeof sha !== 'string' || !sha) throw new Error(`groupPlan item ${index} has invalid sha`);
    if (typeof file !== 'string' || !file) throw new Error(`groupPlan item ${index} has invalid file`);
    if (!ALL_KINDS.has(kind)) throw new Error(`groupPlan item ${index} has unsupported kind: ${brief(kind)}`);
    if (!validSeconds(seconds)) throw new Error(`groupPlan item ${index} has invalid seconds`);
    // New E2E work is file-granular. domainCommand still accepts grants already in the ledger.
    if (kind === 'game-e2e' || hasOwn(FIXED_TOKENS, kind)) {
      groups.push({ branch, sha, file, kind, seconds, files: [file] });
      continue;
    }
    const key = `${sha}\u0000${branch}\u0000${kind}`;
    let group = byKey.get(key);
    if (!group) {
      group = { branch, sha, kind, entries: [] };
      byKey.set(key, group);
      groups.push(group);
    }
    group.entries.push({ file, seconds });
  }

  const plan = [];
  for (const group of groups) {
    if (!group.entries) {
      plan.push(group);
      continue;
    }
    const { branch, sha, kind, entries } = group;
    const total = entries.length;
    const batchCount = Math.ceil(total / GROUP_CAPS[kind]);
    const base = Math.floor(total / batchCount);
    const extra = total % batchCount;
    let offset = 0;
    for (let batch = 0; batch < batchCount; batch += 1) {
      const size = base + (batch < extra ? 1 : 0);
      const slice = entries.slice(offset, offset + size);
      offset += size;
      plan.push({
        branch,
        sha,
        file: slice[0].file,
        kind,
        seconds: slice.reduce((sum, entry) => sum + entry.seconds, 0),
        files: slice.map((entry) => entry.file),
      });
    }
  }
  return plan;
}

/**
 * 将服务端 offer 的 files 校验后翻译为 `node tools/testing/command.mjs <kind> ...selectors`。
 * 只接受白名单 kind 与精确路径；任何额外参数都不会透传。
 */
export function domainCommand({ cwd, offer } = {}) {
  if (typeof cwd !== 'string' || !cwd || cwd.length > MAX_CWD_CHARS || cwd.includes('\0')) {
    throw new Error('domainCommand requires a valid cwd');
  }
  if (!isPlainObject(offer)) throw new Error('domainCommand requires an offer');
  const { kind, files } = offer;
  if (!ALL_KINDS.has(kind)) throw new Error(`Unsupported test kind: ${brief(kind)}`);
  if (!Array.isArray(files) || files.length === 0) throw new Error('offer.files must be a non-empty array');
  const entry = join(resolve(cwd), 'tools', 'testing', 'command.mjs');

  if (hasOwn(FIXED_TOKENS, kind)) {
    const token = FIXED_TOKENS[kind];
    if (files.length !== 1 || files[0] !== token) throw new Error(`${kind} requires files to be exactly [${token}]`);
    return { exe: process.execPath, args: [entry, kind] };
  }

  const cap = GROUP_CAPS[kind];
  if (files.length > cap) throw new Error(`${kind} accepts at most ${cap} files per unit`);
  const pattern = PATH_PATTERNS[kind];
  const seen = new Set();
  for (const file of files) {
    if (typeof file !== 'string' || file.length > MAX_PATH_CHARS || !pattern.test(file)) {
      throw new Error(`Invalid ${kind} file: ${brief(file)}`);
    }
    if (seen.has(file)) throw new Error(`Duplicate ${kind} file: ${brief(file)}`);
    seen.add(file);
  }

  // tooling 由 command.mjs 按仓库相对路径校验；单测与 E2E 复用公共 selectorArgs 生成精确选择器。
  const selectors = kind === 'tooling'
    ? [...files]
    : selectorArgs({ kind: kind === 'game-e2e' ? 'e2e' : 'unit', files });
  if (selectors.length !== files.length || selectors.some((selector) => typeof selector !== 'string' || !selector || selector.startsWith('-'))) {
    throw new Error(`Could not build safe selectors for ${kind}`);
  }
  return { exe: process.execPath, args: [entry, kind, ...selectors] };
}
