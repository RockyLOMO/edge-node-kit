/**
 * 60 号 §7 的证据合同：manifest.json / metrics.json / summary.json 的写出与读回（JSON 才是证据，HTML 是派生视图，这里不产 HTML）。
 *
 * 目录（和 runner 的 resolveOutDir 一致：case 目录用完整 caseHash）：
 *   <rootDir>/manifest.json            ReviewManifest，产物路径相对 rootDir：<caseHash>/frames/000.png
 *   <rootDir>/metrics.json             每个 case 的断言结果、帧统计、事件、失败归类
 *   <rootDir>/summary.json             计数、审阅状态、覆盖面
 *   <rootDir>/<caseHash>/manifest.json 单个 CaseRunReport，产物路径相对 case 目录（sink 的原样输出）
 *   <rootDir>/<caseHash>/metrics.json
 *
 * 读回时的策略：
 * - 白名单结构校验：每个对象的键必须在表里，类型必须对，数字必须有限。未知键默认拒绝（证据合同里多出来的键意味着
 *   写入方 / 协议不同，或者被改过）；需要向前读新版本时显式传 allowUnknownKeys，未知键会报在 unknownKeys 里；
 * - protocolVersion 必须等于当前协议（或显式接受的其他版本）；每个 case 的 caseHash 必须是 caseKey 的 SHA-256；
 * - 每个产物的路径必须是 root 内的相对路径（拒绝绝对路径、..、反斜杠、盘符），文件必须存在，size 和 SHA-256 重算后必须一致；
 * - 自动 PASS 不能冒充最终 PASS：finalVerdict 为 PASS 的 case 必须有 PASS 的审阅记录和 PASS 的 D12；
 *   审阅记录的 inputFingerprint 必须和这一趟的一致；observedFrames / observedClips 必须是这一趟真实存在的帧 / 录像。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import {
  VALID_SPACES,
  VISUAL_REVIEW_ASSERTION_ID,
  PROTOCOL_VERSION,
  type CaseRunReport,
  type ReviewManifest,
  type Verdict,
} from '../core/types.js';

export type ManifestClassification = 'pass' | 'product-fail' | 'tool-blocked' | 'review-pending' | 'na' | 'not-run';

const CLASSIFICATIONS: readonly string[] = ['pass', 'product-fail', 'tool-blocked', 'review-pending', 'na', 'not-run'];

/**
 * 4.3 的分阶段验收口径（60 号 §7）：验收结论必须分开说清五件事，不能用「测试工具跑成功」冒充「产品通过」：
 * - capture：采集本身成功（确实采到了帧且断言有机会运行），采样失败 = BLOCKED；
 * - geometry：几何 / 运动检测器（D01、D03–D08、D10、D11、D13–D15 及 runner 事件覆盖）的结论；
 * - pixelLayers：像素 / 分层检测器（当前是 D09 遮挡：DOM 绘制顺序 + 重叠区像素 alpha），没有声明 = NA；
 * - visualReview：真实视觉审阅 D12（必须有 PASS 的审阅记录才算 PASS；没人看过 = BLOCKED）；
 * - final：最终结论（FAIL > 未签收 / 阻塞 > PASS）。最终 PASS 必须同时满足：采集 PASS、几何无 FAIL/BLOCKED、
 *   像素分层无 FAIL/BLOCKED、视觉审阅 PASS；任何一个阶段是 FAIL 或 BLOCKED，最终结论都不能是 PASS。
 */
export const STAGE_NAMES = ['capture', 'geometry', 'pixelLayers', 'visualReview', 'final'] as const;
export type StageName = (typeof STAGE_NAMES)[number];
export interface StageResult {
  readonly verdict: Verdict;
  readonly reason?: string;
}
export type CaseStages = Readonly<Record<StageName, StageResult>>;
/** 走像素 / 分层证据的检测器 id（当前只有 D09；以后新增像素类检测器加到这里） */
export const PIXEL_LAYER_ASSERTION_IDS: readonly string[] = ['D09_OcclusionCheck'];

export class ManifestError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`Invalid visual-test manifest: ${problems.join('; ')}`);
    this.name = 'ManifestError';
    this.problems = problems;
  }
}

// ---------------------------------------------------------------------------
// 白名单结构校验
// ---------------------------------------------------------------------------

type Check = (value: unknown, path: string, ctx: ValidateContext) => void;

interface FieldSpec {
  readonly check: Check;
  readonly optional: boolean;
}

type Fields = Record<string, FieldSpec>;

interface ValidateContext {
  readonly errors: string[];
  readonly unknownKeys: string[];
  readonly allowUnknown: boolean;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const str: Check = (v, p, c) => {
  if (typeof v !== 'string') c.errors.push(`${p}: expected string, got ${typeof v}`);
};
const nonEmptyStr: Check = (v, p, c) => {
  str(v, p, c);
  if (typeof v === 'string' && v.length === 0) c.errors.push(`${p}: must not be empty`);
};
const finiteNum: Check = (v, p, c) => {
  if (typeof v !== 'number' || !Number.isFinite(v)) c.errors.push(`${p}: expected a finite number, got ${String(v)}`);
};
const nonNegNum: Check = (v, p, c) => {
  finiteNum(v, p, c);
  if (typeof v === 'number' && v < 0) c.errors.push(`${p}: must be >= 0`);
};
const int: Check = (v, p, c) => {
  if (typeof v !== 'number' || !Number.isInteger(v)) c.errors.push(`${p}: expected an integer, got ${String(v)}`);
};
const bool: Check = (v, p, c) => {
  if (typeof v !== 'boolean') c.errors.push(`${p}: expected boolean, got ${typeof v}`);
};
const enumOf =
  (...values: readonly string[]): Check =>
  (v, p, c) => {
    if (typeof v !== 'string' || !values.includes(v)) c.errors.push(`${p}: expected one of ${values.join(' | ')}, got ${String(v)}`);
  };
const arrOf =
  (item: Check): Check =>
  (v, p, c) => {
    if (!Array.isArray(v)) {
      c.errors.push(`${p}: expected an array, got ${typeof v}`);
      return;
    }
    v.forEach((entry, i) => item(entry, `${p}[${i}]`, c));
  };
const objOf =
  (fields: Fields): Check =>
  (v, p, c) => {
    if (!isPlainObject(v)) {
      c.errors.push(`${p}: expected an object, got ${typeof v}`);
      return;
    }
    validateObject(v, fields, p, c);
  };
/** 自由对象（parameters / state / meta）：键不限，值必须是合法 JSON（不允许 NaN / Infinity） */
const freeObj: Check = (v, p, c) => {
  if (!isPlainObject(v)) {
    c.errors.push(`${p}: expected an object, got ${typeof v}`);
    return;
  }
  checkJsonValues(v, p, c);
};

function checkJsonValues(value: unknown, path: string, c: ValidateContext): void {
  if (typeof value === 'number' && !Number.isFinite(value)) {
    c.errors.push(`${path}: non-finite number`);
    return;
  }
  if (Array.isArray(value)) value.forEach((entry, i) => checkJsonValues(entry, `${path}[${i}]`, c));
  else if (isPlainObject(value)) {
    for (const [k, entry] of Object.entries(value)) checkJsonValues(entry, `${path}.${k}`, c);
  } else if (value !== null && !['string', 'boolean', 'number'].includes(typeof value)) {
    c.errors.push(`${path}: unsupported JSON value type ${typeof value}`);
  }
}

function validateObject(v: Record<string, unknown>, fields: Fields, p: string, c: ValidateContext): void {
  for (const key of Object.keys(v)) {
    const spec = fields[key];
    if (!spec) {
      if (c.allowUnknown) c.unknownKeys.push(`${p}.${key}`);
      else c.errors.push(`${p}: unknown key "${key}"`);
      continue;
    }
    if (v[key] === undefined) continue;
    spec.check(v[key], `${p}.${key}`, c);
  }
  for (const [key, spec] of Object.entries(fields)) {
    if (!spec.optional && v[key] === undefined) c.errors.push(`${p}.${key}: missing`);
  }
}

const optional =
  (check: Check): FieldSpec =>
  ({ check, optional: true });
const required =
  (check: Check): FieldSpec =>
  ({ check, optional: false });

const VERDICTS: readonly string[] = ['PASS', 'FAIL', 'BLOCKED', 'NA'];
const F_STAGE: Fields = {
  verdict: required(enumOf(...VERDICTS)),
  reason: optional(str),
};
const F_STAGES: Fields = {
  capture: required(objOf(F_STAGE)),
  geometry: required(objOf(F_STAGE)),
  pixelLayers: required(objOf(F_STAGE)),
  visualReview: required(objOf(F_STAGE)),
  final: required(objOf(F_STAGE)),
};
const F_STAGE_COUNTS: Fields = {
  PASS: required(nonNegNum),
  FAIL: required(nonNegNum),
  BLOCKED: required(nonNegNum),
  NA: required(nonNegNum),
};
const F_BY_STAGE: Fields = {
  capture: required(objOf(F_STAGE_COUNTS)),
  geometry: required(objOf(F_STAGE_COUNTS)),
  pixelLayers: required(objOf(F_STAGE_COUNTS)),
  visualReview: required(objOf(F_STAGE_COUNTS)),
  final: required(objOf(F_STAGE_COUNTS)),
};
const SPACES: readonly string[] = [...VALID_SPACES];
const ARTIFACT_KINDS: readonly string[] = ['frame', 'frame-detail', 'video', 'contact-sheet', 'trajectory', 'metrics', 'frame-timing'];
const FACINGS: readonly string[] = ['up', 'down', 'left', 'right'];
const TIMELINE_KINDS: readonly string[] = ['cycle', 'transition', 'path', 'timed'];
const SAMPLE_MODES: readonly string[] = ['fixed-phase', 'continuous'];
const REVIEW_STATUSES: readonly string[] = ['reviewPending', 'partial', 'complete', 'failed'];
const REVIEW_VERDICTS: readonly string[] = ['PASS', 'FAIL', 'BLOCKED'];

const F_CLIP_RECT: Fields = {
  x: required(finiteNum),
  y: required(finiteNum),
  width: required(finiteNum),
  height: required(finiteNum),
  space: required(enumOf(...SPACES)),
};
const F_POINT: Fields = { x: required(finiteNum), y: required(finiteNum), space: required(enumOf(...SPACES)) };
/** capture/frames.ts 随产物附带的截图变换字段（ArtifactEntry 之外的扩展） */
const F_ARTIFACT: Fields = {
  id: required(nonEmptyStr),
  kind: required(enumOf(...ARTIFACT_KINDS)),
  path: required(nonEmptyStr),
  sizeBytes: required(nonNegNum),
  sha256: required(str),
  frame: optional(int),
  clipId: optional(nonEmptyStr),
  tMs: optional(nonNegNum),
  mime: optional(str),
  width: optional(finiteNum),
  height: optional(finiteNum),
  fps: optional(finiteNum),
  speed: optional(finiteNum),
  dpr: optional(finiteNum),
  renderSeq: optional(int),
  viewport: optional(objOf(F_CLIP_RECT)),
  detailRect: optional(objOf(F_CLIP_RECT)),
  scale: optional(finiteNum),
  label: optional(str),
};
const F_ANCHOR: Fields = {
  id: required(nonEmptyStr),
  p: required(objOf(F_POINT)),
  ownerId: required(nonEmptyStr),
  visible: required(bool),
  zIndex: optional(finiteNum),
  meta: optional(freeObj),
};
/** core/runner.ts 连续采样时写在每一帧上的时序 */
const F_FRAME_TIMING: Fields = {
  scheduledMs: required(finiteNum),
  actualMs: required(finiteNum),
  droppedBefore: required(nonNegNum),
  duplicate: optional(bool),
};
const F_FRAME_SAMPLE: Fields = {
  frame: required(nonNegNum),
  tMs: required(nonNegNum),
  phase: optional(finiteNum),
  cycle: optional(finiteNum),
  renderSeq: optional(int),
  events: required(arrOf(nonEmptyStr)),
  anchors: required(arrOf(objOf(F_ANCHOR))),
  root: optional(objOf(F_POINT)),
  trace: optional(arrOf(objOf(F_POINT))),
  plannedTrace: optional(arrOf(objOf(F_POINT))),
  state: required(freeObj),
  artifactId: required(nonEmptyStr),
  timing: optional(objOf(F_FRAME_TIMING)),
};
const F_ASSERTION: Fields = {
  id: required(nonEmptyStr),
  verdict: required(enumOf(...VERDICTS)),
  metric: optional(str),
  actual: optional(finiteNum),
  limit: optional(finiteNum),
  unit: optional(str),
  frameIds: required(arrOf(nonNegNum)),
  reason: optional(str),
  naReason: optional(str),
};
const F_SUBJECT: Fields = {
  kind: required(nonEmptyStr),
  id: required(nonEmptyStr),
  profile: optional(str),
  geometryKey: required(nonEmptyStr),
  tags: optional(arrOf(str)),
};
const F_VIEW: Fields = {
  id: required(nonEmptyStr),
  facing: optional(enumOf(...FACINGS)),
  rotationDeg: optional(finiteNum),
  zoom: required(finiteNum),
  sceneId: optional(str),
  crop: optional(objOf(F_CLIP_RECT)),
  dpr: optional(finiteNum),
};
const F_TIMELINE: Fields = {
  kind: required(enumOf(...TIMELINE_KINDS)),
  phases: optional(nonNegNum),
  cycles: optional(nonNegNum),
  durationMs: optional(nonNegNum),
  events: optional(arrOf(nonEmptyStr)),
  minFrames: required(nonNegNum),
  seamCheck: optional(bool),
  sampleMode: optional(enumOf(...SAMPLE_MODES)),
  frameRate: optional(finiteNum),
  speeds: optional(arrOf(finiteNum)),
};
const F_CASE_DEF: Fields = {
  id: required(nonEmptyStr),
  subject: required(objOf(F_SUBJECT)),
  actionId: required(nonEmptyStr),
  view: required(objOf(F_VIEW)),
  timeline: required(objOf(F_TIMELINE)),
  seed: required(finiteNum),
  adapterId: required(nonEmptyStr),
  dependencies: required(arrOf(str)),
  assertionIds: required(arrOf(nonEmptyStr)),
  parameters: required(freeObj),
};
const F_REVIEW: Fields = {
  reviewer: required(nonEmptyStr),
  reviewedAt: required(str),
  verdict: required(enumOf(...REVIEW_VERDICTS)),
  observedFrames: required(arrOf(nonNegNum)),
  observedClips: required(arrOf(str)),
  defectFrames: optional(arrOf(nonNegNum)),
  notes: optional(str),
  inputFingerprint: optional(str),
  observedSpeeds: optional(arrOf(finiteNum)),
  reviewerKind: optional(enumOf('human', 'vision-agent')),
};
/** core/runner.ts 的连续采样帧时序汇总（如实落盘） */
const F_FRAME_TIMING_SUMMARY: Fields = {
  nominalFrameRate: required(finiteNum),
  frameIntervalMs: required(finiteNum),
  scheduledFrames: required(nonNegNum),
  recordedFrames: required(nonNegNum),
  droppedFrameCount: required(nonNegNum),
  droppedFrames: required(arrOf(nonNegNum)),
  duplicateFrames: required(arrOf(nonNegNum)),
  effectiveFrameRate: optional(finiteNum),
};
const F_CASE_REPORT: Fields = {
  caseKey: required(nonEmptyStr),
  caseHash: required(str),
  caseDef: required(objOf(F_CASE_DEF)),
  adapterId: required(nonEmptyStr),
  adapterVersion: required(nonEmptyStr),
  frames: required(arrOf(objOf(F_FRAME_SAMPLE))),
  assertions: required(arrOf(objOf(F_ASSERTION))),
  artifacts: required(arrOf(objOf(F_ARTIFACT))),
  review: optional(objOf(F_REVIEW)),
  autoVerdict: required(enumOf(...VERDICTS)),
  finalVerdict: required(enumOf(...VERDICTS)),
  blockedReason: optional(str),
  durationMs: required(nonNegNum),
  sampleMode: optional(enumOf(...SAMPLE_MODES)),
  notes: optional(arrOf(str)),
  frameTiming: optional(objOf(F_FRAME_TIMING_SUMMARY)),
};
const F_MANIFEST: Fields = {
  protocolVersion: required(nonEmptyStr),
  policyVersion: required(nonEmptyStr),
  runId: required(nonEmptyStr),
  owner: optional(str),
  machine: optional(str),
  baseline: optional(str),
  head: optional(str),
  workspaceFingerprint: optional(str),
  inputFingerprint: optional(str),
  environmentClass: optional(str),
  generatedAt: required(str),
  cases: required(arrOf(objOf(F_CASE_REPORT))),
  reviewStatus: optional(enumOf(...REVIEW_STATUSES)),
};

// ---------------------------------------------------------------------------
// metrics.json / summary.json 的结构
// ---------------------------------------------------------------------------

export interface StepDistanceStats {
  readonly min: number;
  readonly p50: number;
  readonly p95: number;
  readonly max: number;
  readonly unit: string;
  readonly samples: number;
}

export interface CaseMetrics {
  readonly caseKey: string;
  readonly caseHash: string;
  readonly caseId: string;
  readonly adapterId: string;
  readonly adapterVersion: string;
  readonly subject: { kind: string; id: string; geometryKey: string; profile?: string };
  readonly actionId: string;
  readonly view: { id: string; facing?: string; zoom: number; dpr?: number };
  readonly timeline: { kind: string; phases?: number; cycles?: number; minFrames: number; frameRate?: number; speeds?: readonly number[] };
  readonly sampleMode?: string;
  readonly frameCount: number;
  readonly tMsFirst?: number;
  readonly tMsLast?: number;
  readonly durationMs: number;
  readonly verdicts: { auto: Verdict; final: Verdict };
  readonly classification: ManifestClassification;
  /** 4.3 五段验收拆解：采集 / 几何 / 像素分层 / 视觉审阅 / 最终；任何一段 FAIL 或 BLOCKED 都不允许最终 PASS */
  readonly stages: CaseStages;
  readonly blockedReason?: string;
  readonly assertions: ReadonlyArray<{
    id: string;
    verdict: Verdict;
    metric?: string;
    actual?: number;
    limit?: number;
    unit?: string;
    frameIds: readonly number[];
    reason?: string;
    naReason?: string;
  }>;
  /** 每帧 root 位移的 min / p50 / p95 / max（观察值汇总，不是检测器）；没有 root = 没有 */
  readonly stepDistance?: StepDistanceStats;
  /** core/runner.ts 的帧时序汇总（原样） */
  readonly frameTiming?: unknown;
  /** 每帧事件（关键事件及归属帧） */
  readonly events: ReadonlyArray<{ frame: number; tMs: number; events: readonly string[] }>;
  readonly artifactCount: number;
  readonly artifactBytes: number;
  readonly notes?: readonly string[];
  readonly review?: { reviewer: string; verdict: string; observedFrames: number; observedClips: number; observedSpeeds?: readonly number[] };
}

export interface RunMetrics {
  readonly runId: string;
  readonly generatedAt: string;
  readonly protocolVersion: string;
  readonly policyVersion: string;
  readonly cases: readonly CaseMetrics[];
}

export interface RunSummary {
  readonly runId: string;
  readonly protocolVersion: string;
  readonly policyVersion: string;
  readonly generatedAt: string;
  readonly reviewStatus: NonNullable<ReviewManifest['reviewStatus']>;
  readonly totals: {
    cases: number;
    frames: number;
    artifacts: number;
    artifactBytes: number;
    byVerdict: Record<Verdict, number>;
    byClassification: Record<ManifestClassification, number>;
    byStage: Record<StageName, Record<Verdict, number>>;
  };
  readonly coverage: {
    kinds: readonly string[];
    subjects: readonly string[];
    actions: readonly string[];
    facings: readonly string[];
    adapters: readonly string[];
    modes: readonly string[];
  };
  readonly cases: ReadonlyArray<{
    caseKey: string;
    caseHash: string;
    dir: string;
    finalVerdict: Verdict;
    autoVerdict: Verdict;
    classification: ManifestClassification;
    stages: CaseStages;
    frameCount: number;
  }>;
}

const F_METRICS_CASE: Fields = {
  caseKey: required(nonEmptyStr),
  caseHash: required(str),
  caseId: required(nonEmptyStr),
  adapterId: required(nonEmptyStr),
  adapterVersion: required(nonEmptyStr),
  subject: required(objOf({ kind: required(nonEmptyStr), id: required(nonEmptyStr), geometryKey: required(nonEmptyStr), profile: optional(str) })),
  actionId: required(nonEmptyStr),
  view: required(objOf({ id: required(nonEmptyStr), facing: optional(str), zoom: required(finiteNum), dpr: optional(finiteNum) })),
  timeline: required(
    objOf({ kind: required(nonEmptyStr), phases: optional(finiteNum), cycles: optional(finiteNum), minFrames: required(nonNegNum), frameRate: optional(finiteNum), speeds: optional(arrOf(finiteNum)) }),
  ),
  sampleMode: optional(enumOf(...SAMPLE_MODES)),
  frameCount: required(nonNegNum),
  tMsFirst: optional(nonNegNum),
  tMsLast: optional(nonNegNum),
  durationMs: required(nonNegNum),
  verdicts: required(objOf({ auto: required(enumOf(...VERDICTS)), final: required(enumOf(...VERDICTS)) })),
  classification: required(enumOf(...CLASSIFICATIONS)),
  stages: optional(objOf(F_STAGES)),
  blockedReason: optional(str),
  assertions: required(arrOf(objOf(F_ASSERTION))),
  stepDistance: optional(
    objOf({ min: required(finiteNum), p50: required(finiteNum), p95: required(finiteNum), max: required(finiteNum), unit: required(str), samples: required(nonNegNum) }),
  ),
  frameTiming: optional(objOf(F_FRAME_TIMING_SUMMARY)),
  events: required(arrOf(objOf({ frame: required(nonNegNum), tMs: required(nonNegNum), events: required(arrOf(nonEmptyStr)) }))),
  artifactCount: required(nonNegNum),
  artifactBytes: required(nonNegNum),
  notes: optional(arrOf(str)),
  review: optional(
    objOf({
      reviewer: required(nonEmptyStr),
      verdict: required(enumOf(...REVIEW_VERDICTS)),
      observedFrames: required(nonNegNum),
      observedClips: required(nonNegNum),
      observedSpeeds: optional(arrOf(finiteNum)),
    }),
  ),
};
const F_METRICS: Fields = {
  runId: required(nonEmptyStr),
  generatedAt: required(str),
  protocolVersion: required(nonEmptyStr),
  policyVersion: required(nonEmptyStr),
  cases: required(arrOf(objOf(F_METRICS_CASE))),
};
const F_SUMMARY: Fields = {
  runId: required(nonEmptyStr),
  protocolVersion: required(nonEmptyStr),
  policyVersion: required(nonEmptyStr),
  generatedAt: required(str),
  reviewStatus: required(enumOf(...REVIEW_STATUSES)),
  totals: required(
    objOf({
      cases: required(nonNegNum),
      frames: required(nonNegNum),
      artifacts: required(nonNegNum),
      artifactBytes: required(nonNegNum),
      byVerdict: required(objOf({ PASS: required(nonNegNum), FAIL: required(nonNegNum), BLOCKED: required(nonNegNum), NA: required(nonNegNum) })),
      byClassification: required(
        objOf({
          pass: required(nonNegNum),
          'product-fail': required(nonNegNum),
          'tool-blocked': required(nonNegNum),
          'review-pending': required(nonNegNum),
          na: required(nonNegNum),
          'not-run': required(nonNegNum),
        }),
      ),
      byStage: optional(objOf(F_BY_STAGE)),
    }),
  ),
  coverage: required(
    objOf({
      kinds: required(arrOf(str)),
      subjects: required(arrOf(str)),
      actions: required(arrOf(str)),
      facings: required(arrOf(str)),
      adapters: required(arrOf(str)),
      modes: required(arrOf(str)),
    }),
  ),
  cases: required(
    arrOf(
      objOf({
        caseKey: required(nonEmptyStr),
        caseHash: required(str),
        dir: required(nonEmptyStr),
        finalVerdict: required(enumOf(...VERDICTS)),
        autoVerdict: required(enumOf(...VERDICTS)),
        classification: required(enumOf(...CLASSIFICATIONS)),
        stages: optional(objOf(F_STAGES)),
        frameCount: required(nonNegNum),
      }),
    ),
  ),
};

function makeContext(allowUnknown: boolean): ValidateContext {
  return { errors: [], unknownKeys: [], allowUnknown };
}

function validateShape<T>(value: unknown, fields: Fields, path: string, ctx: ValidateContext): T {
  validateObject(value as Record<string, unknown>, fields, path, ctx);
  return value as T;
}

// ---------------------------------------------------------------------------
// 路径与哈希
// ---------------------------------------------------------------------------

/** 相对路径、正斜杠、无空段 / . / ..、无结尾点或空格（Windows 会吞掉）、无盘符冒号 */
export function isSafeRelativePath(rel: unknown): rel is string {
  if (typeof rel !== 'string' || rel.length === 0) return false;
  if (rel.includes('\\') || rel.includes('\0') || rel.includes(':')) return false;
  if (rel.startsWith('/')) return false;
  return rel.split('/').every((s) => s.length > 0 && s !== '.' && s !== '..' && !/[. ]$/.test(s));
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function checkJsonSafe(value: unknown, path: string): void {
  if (typeof value === 'number' && !Number.isFinite(value)) throw new ManifestError([`${path || 'value'}: non-finite number cannot be written`]);
  if (Array.isArray(value)) value.forEach((v, i) => checkJsonSafe(v, `${path}[${i}]`));
  else if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) checkJsonSafe(v, path ? `${path}.${k}` : k);
  }
}

function writeJson(path: string, value: unknown): void {
  checkJsonSafe(value, '');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function readJson(path: string, what: string): unknown {
  if (!existsSync(path)) throw new ManifestError([`${what} is missing: ${path}`]);
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new ManifestError([`${what} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`]);
  }
}

// ---------------------------------------------------------------------------
// 审阅状态与失败归类
// ---------------------------------------------------------------------------

/** reviewPending（都还没人看）/ partial（看了部分）/ complete（全部签收）/ failed（有失败）；空趟 = reviewPending */
export function computeReviewStatus(manifest: Pick<ReviewManifest, 'cases'>): NonNullable<ReviewManifest['reviewStatus']> {
  if (manifest.cases.some((c) => c.finalVerdict === 'FAIL')) return 'failed';
  if (manifest.cases.length > 0 && manifest.cases.every((c) => c.finalVerdict === 'PASS' && c.review?.verdict === 'PASS')) return 'complete';
  if (manifest.cases.some((c) => c.review)) return 'partial';
  return 'reviewPending';
}

function combineStageVerdicts(results: readonly { readonly id: string; readonly verdict: Verdict; readonly reason?: string; readonly naReason?: string }[]): Verdict {
  if (results.some((r) => r.verdict === 'FAIL')) return 'FAIL';
  if (results.some((r) => r.verdict === 'BLOCKED')) return 'BLOCKED';
  if (results.every((r) => r.verdict === 'NA')) return 'NA';
  return 'PASS';
}

function stageFromAssertions(
  results: ReadonlyArray<{ readonly id: string; readonly verdict: Verdict; readonly reason?: string; readonly naReason?: string }>,
  absentReason: string,
): StageResult {
  if (results.length === 0) return { verdict: 'NA', reason: absentReason };
  const verdict = combineStageVerdicts(results);
  if (verdict !== 'PASS') {
    const bad = results.filter((r) => r.verdict !== 'PASS');
    const text = bad
      .map((r) => `${r.id}: ${r.verdict}${r.reason ? ` (${r.reason})` : r.naReason ? ` (${r.naReason})` : ''}`)
      .join('; ');
    return { verdict, reason: text };
  }
  const passed = results.map((r) => (r.reason ? `${r.id} (${r.reason})` : r.id)).join(', ');
  const skipped = results.filter((r) => r.verdict === 'NA');
  const tail = skipped.length > 0 ? `; NA: ${skipped.map((r) => `${r.id}${r.naReason ? ` (${r.naReason})` : ''}`).join(', ')}` : '';
  return { verdict, reason: `PASS: ${passed}${tail}` };
}

/** 从一份 case 报告派生五段验收结论（纯函数；不信任 report.finalVerdict 的表面值来掩盖阶段失败） */
export function computeCaseStages(report: Pick<CaseRunReport, 'frames' | 'assertions' | 'finalVerdict' | 'blockedReason' | 'review' | 'sampleMode'>): CaseStages {
  const frames = report.frames.length;
  const assertions = report.assertions;
  const automatic = assertions.filter((a) => a.id !== VISUAL_REVIEW_ASSERTION_ID);
  const geometryAssertions = automatic.filter((a) => !PIXEL_LAYER_ASSERTION_IDS.includes(a.id));
  const pixelAssertions = automatic.filter((a) => PIXEL_LAYER_ASSERTION_IDS.includes(a.id));
  const visual = assertions.find((a) => a.id === VISUAL_REVIEW_ASSERTION_ID);
  const notRun: StageResult = { verdict: 'NA', reason: 'not run: no frames captured' };
  const captureBlocked: StageResult = { verdict: 'BLOCKED', reason: `sampling incomplete: ${report.blockedReason ?? 'no assertions ran'}` };

  let capture: StageResult;
  let geometry: StageResult;
  let pixelLayers: StageResult;
  let visualReview: StageResult;
  if (frames === 0) {
    capture = notRun;
    geometry = notRun;
    pixelLayers = notRun;
    visualReview = notRun;
  } else if (assertions.length === 0) {
    capture = captureBlocked;
    geometry = captureBlocked;
    pixelLayers = captureBlocked;
    visualReview = captureBlocked;
  } else {
    capture = { verdict: 'PASS', reason: `${frames} frames captured${report.sampleMode ? ` (${report.sampleMode})` : ''}` };
    geometry = stageFromAssertions(geometryAssertions, 'case declares no geometry / motion assertion');
    pixelLayers = stageFromAssertions(pixelAssertions, 'case declares no pixel / layer detector (D09)');
    if (!visual) {
      visualReview = { verdict: 'BLOCKED', reason: 'case does not declare D12 visual review: automatic PASS is not visual PASS' };
    } else if (visual.verdict === 'PASS' && report.review?.verdict !== 'PASS') {
      visualReview = { verdict: 'BLOCKED', reason: 'D12 reports PASS without a PASS review record' };
    } else {
      visualReview = {
        verdict: visual.verdict,
        ...(visual.verdict === 'PASS'
          ? { reason: `signed PASS by ${report.review?.reviewer ?? 'reviewer'}${visual.reason ? ` (${visual.reason})` : ''}` }
          : { reason: visual.reason ?? visual.naReason ?? visual.verdict }),
      };
    }
  }

  // 最终结论：阶段里出现 FAIL => FAIL；阶段未 PASS（采集 / 视觉审阅 / 几何 / 像素分层阻塞）时即使报告表面写 PASS 也不能给 PASS。
  let final: StageResult;
  const stageFail = [capture, geometry, pixelLayers, visualReview].some((s) => s.verdict === 'FAIL');
  const stageBlocked = [capture, geometry, pixelLayers, visualReview].some((s) => s.verdict === 'BLOCKED');
  const anyAssertionFail = assertions.some((a) => a.verdict === 'FAIL');
  if (frames === 0) {
    final = { verdict: 'NA', reason: 'not run: no frames captured' };
  } else if (stageFail || anyAssertionFail) {
    final = { verdict: 'FAIL', ...(report.blockedReason ? { reason: report.blockedReason } : {}) };
  } else if (report.finalVerdict === 'FAIL') {
    final = { verdict: 'FAIL', ...(report.blockedReason ? { reason: report.blockedReason } : {}) };
  } else if (report.finalVerdict === 'PASS' && !stageBlocked && capture.verdict === 'PASS' && visualReview.verdict === 'PASS') {
    final = { verdict: 'PASS' };
  } else if (report.finalVerdict === 'NA') {
    final = { verdict: 'NA', ...(report.blockedReason ? { reason: report.blockedReason } : {}) };
  } else if (report.finalVerdict === 'PASS') {
    // 报告写 PASS 但某个阶段没有 PASS（审阅未签 / 阶段阻塞）：不给 PASS
    const why = [capture, geometry, pixelLayers, visualReview]
      .filter((s) => s.verdict !== 'PASS' && s.verdict !== 'NA')
      .map((s) => s.reason ?? s.verdict)
      .join('; ');
    final = { verdict: 'BLOCKED', reason: `final PASS is not allowed: ${why || report.blockedReason || 'a stage is not PASS'}` };
  } else {
    final = {
      verdict: report.finalVerdict,
      ...(report.blockedReason ? { reason: report.blockedReason } : stageBlocked ? { reason: [capture, geometry, pixelLayers, visualReview].find((s) => s.verdict === 'BLOCKED')?.reason ?? 'blocked' } : {}),
    };
  }
  return { capture, geometry, pixelLayers, visualReview, final };
}

/** 区分产品失败、测试工具 / 环境阻塞、等待审阅、真实 N/A、未运行（60 号 §7） */
export function classifyCase(report: Pick<CaseRunReport, 'frames' | 'assertions' | 'finalVerdict' | 'review'>): ManifestClassification {
  if (report.frames.length === 0) return 'not-run';
  if (report.finalVerdict === 'FAIL') return 'product-fail';
  if (report.finalVerdict === 'NA') return 'na';
  if (report.finalVerdict === 'PASS') return 'pass';
  const automatic = report.assertions.filter((a) => a.id !== VISUAL_REVIEW_ASSERTION_ID);
  const visual = report.assertions.find((a) => a.id === VISUAL_REVIEW_ASSERTION_ID);
  const autoOk = automatic.length > 0 && automatic.every((a) => a.verdict === 'PASS' || a.verdict === 'NA');
  const onlyVisualPending = !report.review && (visual === undefined || visual.verdict === 'BLOCKED');
  return autoOk && onlyVisualPending ? 'review-pending' : 'tool-blocked';
}

function percentile(sorted: readonly number[], q: number): number {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return lo === hi ? sorted[lo]! : sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

/** 每帧 root 位移的 min / p50 / p95 / max：相邻两帧的 root 必须同空间，否则不计入（不混单位） */
export function stepDistanceStats(frames: ReadonlyArray<{ root?: { x: number; y: number; space: string } }>): StepDistanceStats | undefined {
  const dists: number[] = [];
  let unit: string | undefined;
  for (let i = 1; i < frames.length; i++) {
    const a = frames[i - 1]!.root;
    const b = frames[i]!.root;
    if (!a || !b || a.space !== b.space) continue;
    unit = a.space;
    dists.push(Math.hypot(b.x - a.x, b.y - a.y));
  }
  if (!unit) return undefined;
  const sorted = [...dists].sort((x, y) => x - y);
  return { min: sorted[0]!, p50: percentile(sorted, 0.5), p95: percentile(sorted, 0.95), max: sorted[sorted.length - 1]!, unit, samples: sorted.length };
}

export function buildCaseMetrics(report: CaseRunReport & { frameTiming?: unknown }): CaseMetrics {
  const d = report.caseDef;
  const stepDistance = stepDistanceStats(report.frames);
  const review = report.review;
  return {
    caseKey: report.caseKey,
    caseHash: report.caseHash,
    caseId: d.id,
    adapterId: report.adapterId,
    adapterVersion: report.adapterVersion,
    subject: { kind: d.subject.kind, id: d.subject.id, geometryKey: d.subject.geometryKey, ...(d.subject.profile ? { profile: d.subject.profile } : {}) },
    actionId: d.actionId,
    view: { id: d.view.id, ...(d.view.facing ? { facing: d.view.facing } : {}), zoom: d.view.zoom, ...(d.view.dpr !== undefined ? { dpr: d.view.dpr } : {}) },
    timeline: {
      kind: d.timeline.kind,
      ...(d.timeline.phases !== undefined ? { phases: d.timeline.phases } : {}),
      ...(d.timeline.cycles !== undefined ? { cycles: d.timeline.cycles } : {}),
      minFrames: d.timeline.minFrames,
      ...(d.timeline.frameRate !== undefined ? { frameRate: d.timeline.frameRate } : {}),
      ...(d.timeline.speeds ? { speeds: [...d.timeline.speeds] } : {}),
    },
    ...(report.sampleMode ? { sampleMode: report.sampleMode } : {}),
    frameCount: report.frames.length,
    ...(report.frames.length > 0 ? { tMsFirst: report.frames[0]!.tMs, tMsLast: report.frames[report.frames.length - 1]!.tMs } : {}),
    durationMs: report.durationMs,
    verdicts: { auto: report.autoVerdict, final: report.finalVerdict },
    classification: classifyCase(report),
    stages: computeCaseStages(report),
    ...(report.blockedReason ? { blockedReason: report.blockedReason } : {}),
    assertions: report.assertions.map((a) => ({
      id: a.id,
      verdict: a.verdict,
      ...(a.metric !== undefined ? { metric: a.metric } : {}),
      ...(a.actual !== undefined ? { actual: a.actual } : {}),
      ...(a.limit !== undefined ? { limit: a.limit } : {}),
      ...(a.unit !== undefined ? { unit: a.unit } : {}),
      frameIds: [...a.frameIds],
      ...(a.reason ? { reason: a.reason } : {}),
      ...(a.naReason ? { naReason: a.naReason } : {}),
    })),
    ...(stepDistance ? { stepDistance } : {}),
    ...(report.frameTiming !== undefined ? { frameTiming: report.frameTiming } : {}),
    events: report.frames.filter((f) => f.events.length > 0).map((f) => ({ frame: f.frame, tMs: f.tMs, events: [...f.events] })),
    artifactCount: report.artifacts.length,
    artifactBytes: report.artifacts.reduce((sum, a) => sum + a.sizeBytes, 0),
    ...(report.notes && report.notes.length > 0 ? { notes: [...report.notes] } : {}),
    ...(review
      ? {
          review: {
            reviewer: review.reviewer,
            verdict: review.verdict,
            observedFrames: review.observedFrames.length,
            observedClips: review.observedClips.length,
            ...(review.observedSpeeds ? { observedSpeeds: [...review.observedSpeeds] } : {}),
          },
        }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// 写出
// ---------------------------------------------------------------------------

export interface WriteManifestOptions {
  /** case 目录名：默认完整 caseHash（与 runner 的 resolveOutDir 相同）；要缩短也必须保证唯一、是安全的路径段 */
  caseDirName?: (caseHash: string) => string;
  /** 写之前核对每个产物文件存在且 size / sha256 一致（默认开） */
  verifyArtifacts?: boolean;
  generatedAt?: string;
}

export interface WrittenManifest {
  readonly rootDir: string;
  readonly manifestPath: string;
  readonly metricsPath: string;
  readonly summaryPath: string;
  /** caseHash → case 目录的绝对路径 */
  readonly caseDirs: ReadonlyMap<string, string>;
  readonly metrics: RunMetrics;
  readonly summary: RunSummary;
}

function uniq(values: unknown[]): string[] {
  return Array.from(new Set(values.filter((v): v is string => typeof v === 'string'))).sort();
}

/**
 * 写一整趟的证据：run 级 manifest / metrics / summary，外加每个 case 自己的 manifest / metrics。
 * 输入 manifest 里产物的路径按「相对 case 目录」解释（sink 的原样输出）；run 级 manifest 里改写成 <caseHash>/<path>。
 * 产物文件不存在或哈希不符直接抛 ManifestError：证据不完整就不发布。
 */
export function writeRunManifest(rootDir: string, manifest: ReviewManifest, opts: WriteManifestOptions = {}): WrittenManifest {
  const root = resolve(rootDir);
  const writeCtx = makeContext(false);
  validateObject(manifest as unknown as Record<string, unknown>, F_MANIFEST, 'manifest', writeCtx);
  if (writeCtx.errors.length > 0) throw new ManifestError(writeCtx.errors);

  const nameOf = opts.caseDirName ?? ((hash: string) => hash);
  const caseDirs = new Map<string, string>();
  /** 目录名 → caseHash（查重名）；hashToName 反过来（写路径和 summary 用） */
  const dirNames = new Map<string, string>();
  const hashToName = new Map<string, string>();
  const seenHashes = new Set<string>();
  const problems: string[] = [];
  const runCases: Array<CaseRunReport & { frameTiming?: unknown }> = [];

  for (const c of manifest.cases) {
    // 同一趟里同一个 case 出现两次 = 注册 / 分片出了问题，不发布
    if (seenHashes.has(c.caseHash)) {
      problems.push(`duplicate caseHash ${c.caseHash}`);
      continue;
    }
    seenHashes.add(c.caseHash);
    const name = nameOf(c.caseHash);
    if (!isSafeRelativePath(name) || name.includes('/') || name.length > 64) {
      problems.push(`case ${c.caseHash}: directory name "${name}" is not a safe path segment`);
      continue;
    }
    if (dirNames.has(name) && dirNames.get(name) !== c.caseHash) {
      problems.push(`case directory "${name}" is used by two cases (${dirNames.get(name)}, ${c.caseHash})`);
      continue;
    }
    dirNames.set(name, c.caseHash);
    hashToName.set(c.caseHash, name);
    const caseDir = join(root, name);
    caseDirs.set(c.caseHash, caseDir);
    for (const a of c.artifacts) {
      if (!isSafeRelativePath(a.path)) {
        problems.push(`case ${c.caseHash}: artifact "${a.id}" path "${String(a.path)}" is not a safe relative path`);
        continue;
      }
      if (opts.verifyArtifacts === false) continue;
      const abs = join(caseDir, a.path);
      if (!existsSync(abs)) {
        problems.push(`case ${c.caseHash}: artifact "${a.id}" file is missing: ${a.path}`);
        continue;
      }
      const size = statSync(abs).size;
      if (size !== a.sizeBytes) {
        problems.push(`case ${c.caseHash}: artifact "${a.id}" size ${size} != manifest ${a.sizeBytes}`);
        continue;
      }
      const sha = sha256File(abs);
      if (sha !== a.sha256) problems.push(`case ${c.caseHash}: artifact "${a.id}" sha256 ${sha} != manifest ${a.sha256}`);
    }
    runCases.push(c as CaseRunReport & { frameTiming?: unknown });
  }
  if (problems.length > 0) throw new ManifestError(problems);

  const generatedAt = opts.generatedAt ?? new Date().toISOString();
  const reviewStatus = computeReviewStatus(manifest);
  const runManifest: ReviewManifest = {
    ...manifest,
    generatedAt,
    reviewStatus,
    cases: runCases.map((c) => ({ ...c, artifacts: c.artifacts.map((a) => ({ ...a, path: `${hashToName.get(c.caseHash)}/${a.path}` })) })),
  };
  const caseMetrics = runCases.map((c) => buildCaseMetrics(c));
  const byVerdict: Record<Verdict, number> = { PASS: 0, FAIL: 0, BLOCKED: 0, NA: 0 };
  const byClassification: Record<ManifestClassification, number> = { pass: 0, 'product-fail': 0, 'tool-blocked': 0, 'review-pending': 0, na: 0, 'not-run': 0 };
  const byStage = Object.fromEntries(
    STAGE_NAMES.map((stage) => [stage, { PASS: 0, FAIL: 0, BLOCKED: 0, NA: 0 } as Record<Verdict, number>]),
  ) as Record<StageName, Record<Verdict, number>>;
  const summaryCases: RunSummary['cases'][number][] = [];
  let frames = 0;
  let artifactCount = 0;
  let artifactBytes = 0;
  runCases.forEach((c, i) => {
    const m = caseMetrics[i]!;
    byVerdict[c.finalVerdict] += 1;
    byClassification[m.classification] += 1;
    for (const stage of STAGE_NAMES) byStage[stage][m.stages[stage].verdict] += 1;
    frames += m.frameCount;
    artifactCount += m.artifactCount;
    artifactBytes += m.artifactBytes;
    summaryCases.push({
      caseKey: c.caseKey,
      caseHash: c.caseHash,
      dir: hashToName.get(c.caseHash)!,
      finalVerdict: c.finalVerdict,
      autoVerdict: c.autoVerdict,
      classification: m.classification,
      stages: m.stages,
      frameCount: m.frameCount,
    });
  });
  const metrics: RunMetrics = { runId: manifest.runId, generatedAt, protocolVersion: manifest.protocolVersion, policyVersion: manifest.policyVersion, cases: caseMetrics };
  const summary: RunSummary = {
    runId: manifest.runId,
    protocolVersion: manifest.protocolVersion,
    policyVersion: manifest.policyVersion,
    generatedAt,
    reviewStatus,
    totals: { cases: runCases.length, frames, artifacts: artifactCount, artifactBytes, byVerdict, byClassification, byStage },
    coverage: {
      kinds: uniq(runCases.map((c) => c.caseDef.subject.kind)),
      subjects: uniq(runCases.map((c) => c.caseDef.subject.id)),
      actions: uniq(runCases.map((c) => c.caseDef.actionId)),
      facings: uniq(runCases.map((c) => c.caseDef.view.facing ?? 'none')),
      adapters: uniq(runCases.map((c) => c.adapterId)),
      modes: uniq(runCases.map((c) => c.sampleMode ?? 'unspecified')),
    },
    cases: summaryCases,
  };

  runCases.forEach((c, i) => {
    const caseDir = caseDirs.get(c.caseHash)!;
    writeJson(join(caseDir, 'manifest.json'), c);
    writeJson(join(caseDir, 'metrics.json'), caseMetrics[i]);
  });
  writeJson(join(root, 'manifest.json'), runManifest);
  writeJson(join(root, 'metrics.json'), metrics);
  writeJson(join(root, 'summary.json'), summary);
  return {
    rootDir: root,
    manifestPath: join(root, 'manifest.json'),
    metricsPath: join(root, 'metrics.json'),
    summaryPath: join(root, 'summary.json'),
    caseDirs,
    metrics,
    summary,
  };
}

// ---------------------------------------------------------------------------
// 读回
// ---------------------------------------------------------------------------

export interface ReadOptions {
  /** 允许的协议版本；默认只有当前 PROTOCOL_VERSION */
  acceptProtocolVersions?: readonly string[];
  /** 重算每个产物的 size / sha256（默认开；关掉只做结构校验） */
  verifyArtifacts?: boolean;
  /** 未知键：默认拒绝；true = 保留并报在 unknownKeys */
  allowUnknownKeys?: boolean;
}

export interface ArtifactVerification {
  readonly verified: number;
  readonly problems: readonly string[];
}

/** 重算 manifest 里每个产物的 size / sha256（路径相对 root）；缺文件、越界、哈希不符都是问题 */
export function verifyRunArtifacts(rootDir: string, manifest: Pick<ReviewManifest, 'cases'>): ArtifactVerification {
  const root = resolve(rootDir);
  const problems: string[] = [];
  let verified = 0;
  for (const c of manifest.cases) {
    for (const a of c.artifacts) {
      if (!isSafeRelativePath(a.path)) {
        problems.push(`case ${c.caseHash}: artifact "${a.id}" path "${String(a.path)}" is not a safe relative path`);
        continue;
      }
      const abs = resolve(root, a.path);
      if (abs !== root && !abs.startsWith(root.endsWith(sep) ? root : root + sep)) {
        problems.push(`case ${c.caseHash}: artifact "${a.id}" path "${a.path}" escapes the run directory`);
        continue;
      }
      if (!existsSync(abs)) {
        problems.push(`case ${c.caseHash}: artifact "${a.id}" file is missing: ${a.path}`);
        continue;
      }
      const size = statSync(abs).size;
      if (size !== a.sizeBytes) problems.push(`case ${c.caseHash}: artifact "${a.id}" size ${size} != manifest ${a.sizeBytes}`);
      const sha = sha256File(abs);
      if (sha !== a.sha256) problems.push(`case ${c.caseHash}: artifact "${a.id}" sha256 ${sha} != manifest ${a.sha256}`);
      verified += 1;
    }
  }
  return { verified, problems };
}

function checkProtocolVersion(version: string, opts: ReadOptions, problems: string[]): void {
  const accepted = opts.acceptProtocolVersions ?? [PROTOCOL_VERSION];
  if (!accepted.includes(version)) problems.push(`protocolVersion "${version}" is not accepted (expected ${accepted.join(' | ')})`);
}

/** case 级 / run 级共用的语义核对：caseHash 是 caseKey 的 SHA-256；最终 PASS 必须有 PASS 的审阅与 D12；审阅看到的帧 / 录像必须存在 */
function checkCaseSemantics(c: CaseRunReport, problems: string[]): void {
  const sha = createHash('sha256').update(c.caseKey).digest('hex');
  if (sha !== c.caseHash) problems.push(`case ${c.caseDef.id}: caseHash is not the SHA-256 of caseKey`);
  const visual = c.assertions.find((a) => a.id === VISUAL_REVIEW_ASSERTION_ID);
  if (c.finalVerdict === 'PASS') {
    if (!c.review || c.review.verdict !== 'PASS') problems.push(`case ${c.caseDef.id}: finalVerdict PASS without a PASS visual review (automatic PASS is not visual PASS)`);
    if (!visual || visual.verdict !== 'PASS') problems.push(`case ${c.caseDef.id}: finalVerdict PASS without a PASS ${VISUAL_REVIEW_ASSERTION_ID}`);
  }
  if (c.review) {
    const frames = new Set(c.frames.map((f) => f.frame));
    const unknownFrames = c.review.observedFrames.filter((f) => !frames.has(f));
    if (unknownFrames.length > 0) problems.push(`case ${c.caseDef.id}: review observed frames that do not exist: ${unknownFrames.join(', ')}`);
    const clips = new Set(c.artifacts.filter((a) => a.kind === 'video').map((a) => a.clipId ?? ''));
    const unknownClips = c.review.observedClips.filter((id) => !clips.has(id));
    if (unknownClips.length > 0) problems.push(`case ${c.caseDef.id}: review observed clips that do not exist: ${unknownClips.join(', ')}`);
  }
  // 4.3 阶段口径：产品缺陷（断言 FAIL）/ 采集阻塞 / 审阅未签都不能被最终 PASS 掩盖
  const stages = computeCaseStages(c);
  if (c.assertions.some((a) => a.verdict === 'FAIL') && c.finalVerdict !== 'FAIL') {
    problems.push(`case ${c.caseDef.id}: an assertion is FAIL but finalVerdict is ${c.finalVerdict}`);
  }
  if (c.finalVerdict === 'PASS') {
    if (c.frames.length === 0) problems.push(`case ${c.caseDef.id}: finalVerdict PASS without captured frames`);
    if (stages.capture.verdict !== 'PASS') problems.push(`case ${c.caseDef.id}: finalVerdict PASS but capture stage is ${stages.capture.verdict}`);
    for (const name of ['geometry', 'pixelLayers'] as const) {
      if (stages[name].verdict === 'FAIL' || stages[name].verdict === 'BLOCKED') {
        problems.push(`case ${c.caseDef.id}: finalVerdict PASS but ${name} stage is ${stages[name].verdict} (${stages[name].reason ?? ''})`);
      }
    }
    if (stages.visualReview.verdict !== 'PASS') {
      problems.push(`case ${c.caseDef.id}: finalVerdict PASS but visualReview stage is ${stages.visualReview.verdict} (${stages.visualReview.reason ?? ''})`);
    }
  }
}

/** 两份分阶段结论是否相同（按字段归一，不依赖对象键顺序） */
function sameStages(a: CaseStages | undefined, b: CaseStages): boolean {
  if (!a) return true;
  return STAGE_NAMES.every((name) => a[name].verdict === b[name].verdict && (a[name].reason ?? '') === (b[name].reason ?? ''));
}

export interface ReadRunManifestResult {
  readonly manifest: ReviewManifest;
  readonly metrics: RunMetrics;
  readonly summary: RunSummary;
  readonly unknownKeys: readonly string[];
  readonly verifiedArtifacts: number;
}

/** 读回一整趟：三份文件白名单校验、协议版本、caseHash 绑定、审阅绑定、每个产物 size / sha256 重算。任何问题抛 ManifestError */
export function readRunManifest(rootDir: string, opts: ReadOptions = {}): ReadRunManifestResult {
  const root = resolve(rootDir);
  const ctx = makeContext(opts.allowUnknownKeys ?? false);
  const manifest = validateShape<ReviewManifest>(readJson(join(root, 'manifest.json'), 'manifest.json'), F_MANIFEST, 'manifest', ctx);
  const metrics = validateShape<RunMetrics>(readJson(join(root, 'metrics.json'), 'metrics.json'), F_METRICS, 'metrics', ctx);
  const summary = validateShape<RunSummary>(readJson(join(root, 'summary.json'), 'summary.json'), F_SUMMARY, 'summary', ctx);
  if (ctx.errors.length > 0) throw new ManifestError(ctx.errors);
  const problems: string[] = [];

  checkProtocolVersion(manifest.protocolVersion, opts, problems);
  if (metrics.protocolVersion !== manifest.protocolVersion) problems.push('metrics.json protocolVersion differs from manifest.json');
  if (summary.protocolVersion !== manifest.protocolVersion) problems.push('summary.json protocolVersion differs from manifest.json');
  if (metrics.runId !== manifest.runId || summary.runId !== manifest.runId) problems.push('metrics.json / summary.json runId differs from manifest.json');
  if (summary.cases.length !== manifest.cases.length || metrics.cases.length !== manifest.cases.length) {
    problems.push('metrics.json / summary.json case count differs from manifest.json');
  }

  const seenHashes = new Set<string>();
  manifest.cases.forEach((c, i) => {
    if (seenHashes.has(c.caseHash)) problems.push(`duplicate caseHash ${c.caseHash}`);
    seenHashes.add(c.caseHash);
    checkCaseSemantics(c, problems);
    if (manifest.inputFingerprint !== undefined && c.finalVerdict === 'PASS' && c.review?.inputFingerprint !== manifest.inputFingerprint) {
      problems.push(`case ${c.caseDef.id}: review is not bound to this run's inputFingerprint`);
    }
    const m = metrics.cases[i];
    const s = summary.cases[i];
    const computedStages = computeCaseStages(c);
    if (m && (m.caseHash !== c.caseHash || m.verdicts.final !== c.finalVerdict)) problems.push(`metrics.json case ${i} does not match manifest.json`);
    if (m && !sameStages(m.stages, computedStages)) problems.push(`metrics.json case ${i} stages disagree with the manifest case (${c.caseDef.id})`);
    const dir = c.artifacts.length > 0 ? c.artifacts[0]!.path.split('/')[0] : undefined;
    if (s && (s.caseHash !== c.caseHash || (dir !== undefined && s.dir !== dir))) problems.push(`summary.json case ${i} does not match manifest.json`);
    if (s && !sameStages(s.stages, computedStages)) problems.push(`summary.json case ${i} stages disagree with the manifest case (${c.caseDef.id})`);
  });
  const status = computeReviewStatus(manifest);
  if (manifest.reviewStatus !== undefined && manifest.reviewStatus !== status) {
    problems.push(`reviewStatus "${manifest.reviewStatus}" disagrees with the cases (${status})`);
  }
  if (summary.reviewStatus !== status) problems.push(`summary.json reviewStatus "${summary.reviewStatus}" disagrees with the cases (${status})`);

  const verification = opts.verifyArtifacts === false ? { verified: 0, problems: [] as string[] } : verifyRunArtifacts(root, manifest);
  problems.push(...verification.problems);
  if (problems.length > 0) throw new ManifestError(problems);
  return { manifest, metrics, summary, unknownKeys: ctx.unknownKeys, verifiedArtifacts: verification.verified };
}

/** 读单个 case 的 manifest（产物路径相对 case 目录）；同样做结构、绑定和产物哈希核对 */
export function readCaseManifest(caseDir: string, opts: ReadOptions = {}): CaseRunReport {
  const dir = resolve(caseDir);
  const ctx = makeContext(opts.allowUnknownKeys ?? false);
  const report = validateShape<CaseRunReport>(readJson(join(dir, 'manifest.json'), 'case manifest.json'), F_CASE_REPORT, 'case', ctx);
  if (ctx.errors.length > 0) throw new ManifestError(ctx.errors);
  const problems: string[] = [];
  checkCaseSemantics(report, problems);
  if (opts.verifyArtifacts !== false) {
    for (const a of report.artifacts) {
      if (!isSafeRelativePath(a.path)) {
        problems.push(`artifact "${a.id}" path "${String(a.path)}" is not a safe relative path`);
        continue;
      }
      const abs = resolve(dir, a.path);
      if (!existsSync(abs)) problems.push(`artifact "${a.id}" file is missing: ${a.path}`);
      else if (sha256File(abs) !== a.sha256 || statSync(abs).size !== a.sizeBytes) problems.push(`artifact "${a.id}" size / sha256 does not match`);
    }
  }
  if (problems.length > 0) throw new ManifestError(problems);
  return report;
}
