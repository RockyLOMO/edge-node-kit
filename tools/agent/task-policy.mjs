// 46 号 §2.1 / §4.1：任务分类、命名、北京时间、权限、生命周期和单条记录的迁移。
// 这里只有纯函数，不做 I/O：日期一律按 Asia/Shanghai 算，不看机器时区；git 由调用方传进来。
import { statSync } from 'node:fs';
import { relative, resolve } from 'node:path';

export const TASK_SCHEMA_VERSION = 2;
export const CHINA_TZ = 'Asia/Shanghai';
export const FEAT_BRANCH_RE = /^feat\/[0-9]{6}-[1-9][0-9]*$/;
export const PROTECT_REF_PREFIX = 'refs/xiaowang/tasks/';

export const LIFECYCLE = [
  'registered', 'running', 'verifying', 'ready',
  'preview-integrated', 'preview-deployed', 'accepted', 'main-integrated', 'main-deployed', 'cleaned',
];

const REOPENABLE = new Set(['verifying', 'ready', 'preview-integrated', 'preview-deployed', 'accepted']);
const RECOVERABLE = new Set(['blocked', 'conflict', 'failed']);
const CLAIMABLE = new Set(['registered', 'running', 'verifying', 'ready']);
const KNOWN = new Set([...LIFECYCLE, ...RECOVERABLE, 'cancelled']);

let formatter;
function chinaParts(date) {
  formatter ??= new Intl.DateTimeFormat('en-CA-u-ca-gregory-nu-latn', {
    timeZone: CHINA_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const parts = Object.fromEntries(formatter.formatToParts(date).map(({ type, value }) => [type, value]));
  return { year: parts.year, month: parts.month, day: parts.day };
}

function checkedDate(date) {
  if (Number.isNaN(date.getTime())) throw new Error('Invalid date');
  return date;
}

/** 北京时间的日期 'yyyyMMdd'，与机器时区无关 */
export function chinaDateKey(date = new Date()) {
  const { year, month, day } = chinaParts(checkedDate(date));
  return year + month + day;
}

/** 北京时间的月份 'yyyyMM' */
export function chinaMonthKey(date = new Date()) {
  const { year, month } = chinaParts(checkedDate(date));
  return year + month;
}

/** 真实日历（含闰年），月份 01–12；接受数字或数字串 */
export function isValidChinaDate(yyyy, mm, dd) {
  if (![yyyy, mm, dd].every(part => /^\d+$/.test(String(part)))) return false;
  const [year, month, day] = [yyyy, mm, dd].map(Number);
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return day <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

function positiveInt(value, label) {
  const planNo = Number(value);
  if (!Number.isInteger(planNo) || planNo < 1 || String(value) !== String(planNo)) throw new Error(`${label} must be a positive integer without leading zeros: ${value}`);
  return planNo;
}

export function validateRefName(name) {
  const feat = typeof name === 'string' && /^feat\/([0-9]{4})([0-9]{2})-([1-9][0-9]*)$/.exec(name);
  if (feat) {
    if (!isValidChinaDate(feat[1], feat[2], 1)) throw new Error(`Invalid month in Feat branch name: ${name}`);
    return { kind: 'feat', planNo: Number(feat[3]) };
  }
  throw new Error(`Not a plan Feat branch (feat/yyyyMM-<planNo>): ${name}`);
}

export function featBranchFor(planNo, date = new Date()) {
  return `feat/${chinaMonthKey(date)}-${positiveInt(planNo, 'Plan number')}`;
}

export function featTaskIdFor(planNo, date = new Date()) {
  return `feat-${chinaMonthKey(date)}-${positiveInt(planNo, 'Plan number')}`;
}

// 轻量 --name 短名：不带编号的 Feat，分支固定为 feat/yyyyMM-<slug>（非纯数字 slug，永不占用 docs/ 计划号命名空间）
const TASK_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,40}$/;
const NAMED_FEAT_BRANCH_RE = /^feat\/([0-9]{6})-([a-z0-9][a-z0-9-]{1,40})$/;

export function validateTaskSlug(value) {
  if (typeof value !== 'string' || !TASK_SLUG_RE.test(value) || /^\d+$/.test(value)) {
    throw new Error(`Task name slug must match [a-z0-9][a-z0-9-]{1,40} and not be purely numeric (plan numbers are reserved): ${String(value)}`);
  }
  return value;
}

/** feat/yyyyMM-<slug> 里的 <slug>；计划分支（纯数字后缀）或非轻量分支返回 null（绝不抛错） */
export function namedBranchSlug(branch) {
  const match = typeof branch === 'string' && NAMED_FEAT_BRANCH_RE.exec(branch);
  if (!match) return null;
  const [, month, slug] = match;
  if (!isValidChinaDate(month.slice(0, 4), month.slice(4, 6), 1)) return null;
  if (!TASK_SLUG_RE.test(slug) || /^\d+$/.test(slug)) return null;
  return slug;
}

export function namedFeatBranchFor(slug, date = new Date()) {
  return `feat/${chinaMonthKey(date)}-${validateTaskSlug(slug)}`;
}

export function namedFeatTaskIdFor(slug, date = new Date()) {
  return namedFeatBranchFor(slug, date).replace('/', '-');
}

/** hex 是调用方给的 8–12 位小写十六进制随机串；撞上已有任务时由调用方重新生成 */
export function newBugTaskId(date = new Date(), hex) {
  if (typeof hex !== 'string' || !/^[0-9a-f]{8,12}$/.test(hex)) throw new Error(`Bug task id needs 8–12 lower-case hex characters: ${hex}`);
  return `bug-${chinaDateKey(date)}-${hex}`;
}

export function protectRefFor(taskId) {
  return PROTECT_REF_PREFIX + taskId;
}

const isFile = path => {
  try {
    return statSync(path).isFile();
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
};

/** 计划号来自真实文件：docs/ 下、文件名以数字编号开头的 Markdown；返回仓库相对的 posix 路径 */
export function planIdentity(planArg, { repoRoot, exists = isFile } = {}) {
  if (typeof planArg !== 'string' || !planArg.trim()) throw new Error('A numbered plan document under docs/ is required');
  if (!repoRoot) throw new Error('planIdentity needs the repository root');
  const absolute = resolve(repoRoot, planArg);
  const planPath = relative(repoRoot, absolute).replaceAll('\\', '/');
  const segments = planPath.split('/');
  if (segments[0]?.toLowerCase() !== 'docs' || segments.includes('..')) throw new Error(`The plan document must live under docs/: ${planArg}`);
  const numbered = /^([1-9][0-9]*)-.+\.md$/.exec(segments.at(-1));
  if (!numbered) throw new Error(`Not a numbered plan document (docs/NN-….md): ${planPath}`);
  if (!exists(absolute)) throw new Error(`Plan document not found: ${planPath}`);
  return { planNo: Number(numbered[1]), planPath };
}

/**
 * 领取开关：执行编号计划（--plan）或轻量短名（--name）是 Feat，其它要改代码的是 Bug（46 号 §0）。
 * 互斥参数同给、给了 --bug 却没有标题、或 slug 非法，直接拒绝；都没给返回 none——讨论、Review、纯文档不需要任务。
 */
export function classifyTask({ plan, bug, name, title } = {}) {
  if ((plan && bug) || (name && (plan || bug))) {
    throw new Error('--plan, --bug and --name are mutually exclusive: executing a numbered plan or a named task is a Feat, any other code change is a Bug');
  }
  if (bug) {
    if (typeof title !== 'string' || !title.trim()) throw new Error('A Bug task needs a non-empty --title');
    return { kind: 'bug', title: title.trim() };
  }
  if (plan) return { kind: 'feat', planPath: plan };
  if (name) return { kind: 'feat', name: validateTaskSlug(name) };
  return { kind: 'none' };
}

export function grantedPermissions(allow = {}) {
  return { main: allow.main === true };
}

const releaseState = () => ({ sourceSha: null, candidateSha: null, mergedSha: null, status: 'pending' });

/** v1 记录 → v2：只补默认字段，分支、目标、状态原样保留；已是 v2 的原对象返回；不认识的版本拒绝 */
export function migrateTaskRecord(record) {
  const version = record?.schemaVersion ?? 1;
  if (version === TASK_SCHEMA_VERSION) return record;
  if (version !== 1) throw new Error(`Unknown task record schema version ${version}: ${record?.taskId ?? '(no task id)'}`);
  if (!record?.taskId) throw new Error('Cannot migrate a task record without a taskId');
  return {
    ...record,
    schemaVersion: TASK_SCHEMA_VERSION,
    kind: 'legacy',
    planNo: null,
    planPath: null,
    protectRef: protectRefFor(record.taskId),
    permissions: grantedPermissions(),
    sourceHead: null,
    preview: releaseState(),
    main: releaseState(),
  };
}

/**
 * 生命周期里允许的状态迁移（46 号 §4.1）。同状态重试不算变化；blocked / conflict / failed 可退回 running；
 * 进入 main 之后不能再退回开发（改动另开任务或 revert）；cleaned 是终态。
 */
export function lifecycleAllows(from, to) {
  if (from === to) return KNOWN.has(from);
  if (!KNOWN.has(from) || from === 'cleaned' || from === 'cancelled') return false;
  if (RECOVERABLE.has(from)) return to === 'running';
  if (to === 'running') return from === 'registered' || REOPENABLE.has(from);
  if (RECOVERABLE.has(to)) return CLAIMABLE.has(from);
  if (to === 'cancelled') return from === 'registered';
  if (from === 'registered') return false;
  if (from === 'running') return ['verifying', 'ready'].includes(to);
  if (from === 'verifying') return to === 'ready';
  if (from === 'ready') return ['preview-integrated', 'accepted'].includes(to);
  if (from === 'preview-integrated') return ['preview-deployed', 'accepted'].includes(to);
  if (from === 'preview-deployed') return to === 'accepted';
  if (from === 'accepted') return to === 'main-integrated';
  if (from === 'main-integrated') return to === 'main-deployed';
  return from === 'main-deployed' && to === 'cleaned';
}
