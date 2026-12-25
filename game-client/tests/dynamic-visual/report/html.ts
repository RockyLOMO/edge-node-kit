/**
 * 60 号 §7 的离线 HTML 报告（派生阅读视图；JSON 才是证据合同）。
 *
 * buildReportView(rootDir) 读一趟 writeRunManifest 写好的 run 目录，逐 case 生成：
 *   contact-sheet[-n].png（每页 8 / 16 帧、帧号 + 毫秒烤在图上）、trajectory.svg（planned / actual + 标记 + 标尺）、
 *   关键帧的局部无损放大 frames/NNN.detail-zoom.png，最后写 index.html，并把派生产物登记进 manifest.json / metrics.json / summary.json
 *   （产物路径相对 run 根，readRunManifest / visual:review --verify 会连它们一起重算哈希）。
 *
 * 规则：
 * - 不开网络、不引用 CDN、不用 base64：图片 / 录像全部相对路径 + loading="lazy" / preload="none"；
 * - 所有文本和属性值转义；JSON 数据岛里的 < > & 也转义；产物路径先过 isSafeRelativePath，不安全的直接拒绝构建；
 * - 原始产物（帧 / 录像 / 时序）先逐个核对 size / sha256：对不上的不渲染成证据、不登记派生产物，报告顶部点名文件和两个哈希；
 *   录像文件不是 webm / mp4 容器、或浏览器放不了（页面脚本 canPlayType / error 事件）都显示「录像不可播放」，绝不用静态图顶替；
 * - overlay（骨骼 / 握点 / 腿爪 / 附着 / 遮挡 / 全部锚点）是叠在原图上的独立 SVG 图层，可逐层开关，原图本身永不被改动或遮盖；
 *   锚点只有在 css-px / device-px 空间才能对齐截图，其它空间明说「无法对齐」而不是猜一个变换。
 *
 * buildOfflineHtmlReport(manifest) 是没有产物目录时的纯内存视图（旧的入口，保留给单测）：筛选、归类、检测器表都一样，
 * 只是没有帧 / 录像 / 联系表。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { D13_ID, D14_ID, D15_ID } from '../assertions/index.js';
import {
  VISUAL_REVIEW_ASSERTION_ID,
  type Anchor,
  type ArtifactEntry,
  type CaseRunReport,
  type ClipRect,
  type FrameSample,
  type ReviewManifest,
  type Timeline,
  type Verdict,
} from '../core/types.js';
import { hasVideoContainerMagic } from '../capture/frames.js';
import {
  STAGE_NAMES,
  classifyCase,
  computeCaseStages,
  computeReviewStatus,
  isSafeRelativePath,
  readRunManifest,
  stepDistanceStats,
  writeRunManifest,
  type CaseMetrics,
  type CaseStages,
  type ManifestClassification,
  type RunSummary,
  type StageName,
  type StepDistanceStats,
} from './manifest.js';
import { cropImage, decodePng, encodePng, upscaleNearest } from './png.js';
import { buildContactSheets, contactSheetFileName, type ContactSheetTile } from './contactSheet.js';
import { buildTrajectorySvg, trajectoryFromFrames, type TrajectoryMarkerKind } from './trajectoryPlot.js';
import { requiredSpeeds, reviewStateOf, suggestReviewCommand, type ReviewState } from './review.js';

export const REPORT_VIEW_VERSION = 1;
/**
 * 报告里固定列出的一组检测器：每一类都有一行，没跑的明确写「未运行」。
 * 60 号 §5 的十二类（D01–D12）+ §5 缺口扩展的三类（D13 服饰逐帧附着 / D14 整体运动协调 / D15 每脚每窗支撑结构）= 十五类。
 */
export const DETECTOR_IDS = [
  'D01_ConnectionCheck',
  'D02_AttachmentCheck',
  'D03_TrajectoryCheck',
  'D04_CollisionCheck',
  'D05_GroundContactCheck',
  'D06_BoneLengthCheck',
  'D07_MotionContinuityCheck',
  'D08_CycleSeamCheck',
  'D09_OcclusionCheck',
  'D10_SpeedSyncCheck',
  'D11_StateTransitionCheck',
  D13_ID,
  D14_ID,
  D15_ID,
  VISUAL_REVIEW_ASSERTION_ID,
] as const;
export const RUNNER_EVENT_COVERAGE_ID = 'Runner_EventCoverage';
/** 派生局部放大的标签：和采集时的局部放大同目录、同命名规则，路径里一眼看得出是报告派生的 */
export const DERIVED_DETAIL_LABEL = 'zoom';
/** 每个 case 最多给多少关键帧派生局部放大（控制报告体积；其余帧原图仍可逐帧查看） */
export const MAX_DERIVED_DETAILS = 24;
/** 页面脚本里放多少个「关键时刻」按钮；再多的帧仍在帧索引里逐帧可定位 */
export const MAX_KEY_MOMENT_BUTTONS = 48;

export function escapeHtml(raw: string): string {
  return raw.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** JSON 放进 <script type="application/json"> 时的转义：不能出现 </script>，U+2028 / 2029 在老引擎里会断行 */
export function escapeJsonForScript(json: string): string {
  return json.replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

const num = (n: number, digits = 2): string => (Number.isInteger(n) ? String(n) : n.toFixed(digits).replace(/\.?0+$/, ''));
const round2 = (n: number): number => Number(n.toFixed(2));
const bytesText = (n: number): string => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KiB` : `${(n / 1024 / 1024).toFixed(1)} MiB`);
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

// ---------------------------------------------------------------------------
// 筛选：这一段是独立函数，源码原样写进页面脚本，测试在 Node 里直接调用同一个函数
// ---------------------------------------------------------------------------

export type CaseFilterKey = 'subject' | 'species' | 'design' | 'action' | 'facing' | 'mode' | 'verdict' | 'class';
export const CASE_FILTERS: ReadonlyArray<{ readonly key: CaseFilterKey; readonly label: string }> = [
  { key: 'subject', label: '主体' },
  { key: 'species', label: '物种 / 类别' },
  { key: 'design', label: '款式 / 几何' },
  { key: 'action', label: '动作' },
  { key: 'facing', label: '方向' },
  { key: 'mode', label: '采样模式' },
  { key: 'verdict', label: '结论' },
  { key: 'class', label: '归类' },
];
export const CASE_FILTER_KEYS: readonly CaseFilterKey[] = CASE_FILTERS.map((f) => f.key);
export const VERDICT_FILTER_VALUES: readonly Verdict[] = ['PASS', 'FAIL', 'BLOCKED', 'NA'];
export const CLASS_FILTER_VALUES: readonly ManifestClassification[] = ['pass', 'product-fail', 'tool-blocked', 'review-pending', 'na', 'not-run'];

/** 空字符串 = 不限；所有给了值的维度都必须相等（AND）。dataset 就是 case 卡片 / 队列行的 data-* 属性 */
export function caseMatchesFilters(dataset: Readonly<Record<string, string>>, filters: Readonly<Record<string, string>>): boolean {
  for (var key in filters) {
    var want = filters[key];
    if (want && dataset[key] !== want) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// 覆盖面：不只给通过率，列出没覆盖到的组合
// ---------------------------------------------------------------------------

export interface CoverageCombo {
  readonly subject: string;
  readonly geometry: string;
  readonly action: string;
  readonly facing: string;
  readonly mode: string;
}

export interface CoverageCell {
  readonly combo: CoverageCombo;
  readonly cases: number;
  readonly byVerdict: Record<Verdict, number>;
}

export interface SubjectCoverage {
  readonly subject: string;
  readonly kind: string;
  readonly covered: number;
  readonly present: readonly CoverageCell[];
  /** 这个主体（它的款式 × 动作 × 同类别出现过的方向 × 采样模式）里没有任何 case 的组合 */
  readonly uncovered: readonly CoverageCombo[];
}

export interface CoverageSummary {
  readonly byDimension: { readonly kinds: readonly string[]; readonly designs: readonly string[]; readonly actions: readonly string[]; readonly facings: readonly string[]; readonly modes: readonly string[] };
  readonly subjects: readonly SubjectCoverage[];
  readonly uncoveredTotal: number;
  /** 调用方声明的期望矩阵里缺的 */
  readonly missingExpected: readonly CoverageCombo[];
}

const uniq = (values: readonly string[]): string[] => Array.from(new Set(values)).sort();
const comboKey = (c: CoverageCombo): string => [c.subject, c.geometry, c.action, c.facing, c.mode].join('|');
const comboOf = (c: CaseRunReport): CoverageCombo => ({
  subject: c.caseDef.subject.id,
  geometry: c.caseDef.subject.geometryKey,
  action: c.caseDef.actionId,
  facing: c.caseDef.view.facing ?? 'none',
  mode: c.sampleMode ?? 'unspecified',
});

/**
 * 覆盖汇总。维度的取值范围都来自这一趟实际出现过的值：
 * 每个主体的「应该有」= 它的款式 × 它的动作 × 同类别出现过的方向 × 同类别出现过的采样模式；没出现的组合就是未覆盖。
 * expected（可选）是调用方声明的期望组合（只填已知字段），缺的列在 missingExpected。
 */
export function computeCoverage(cases: readonly CaseRunReport[], expected: ReadonlyArray<Partial<CoverageCombo>> = []): CoverageSummary {
  const cells = new Map<string, CoverageCell>();
  for (const c of cases) {
    const combo = comboOf(c);
    const key = comboKey(combo);
    const cell = cells.get(key) ?? { combo, cases: 0, byVerdict: { PASS: 0, FAIL: 0, BLOCKED: 0, NA: 0 } };
    cells.set(key, { combo, cases: cell.cases + 1, byVerdict: { ...cell.byVerdict, [c.finalVerdict]: cell.byVerdict[c.finalVerdict] + 1 } });
  }
  const byKind = new Map<string, { facings: Set<string>; modes: Set<string> }>();
  for (const c of cases) {
    const k = c.caseDef.subject.kind;
    const entry = byKind.get(k) ?? { facings: new Set(), modes: new Set() };
    if (c.caseDef.view.facing) entry.facings.add(c.caseDef.view.facing);
    entry.modes.add(c.sampleMode ?? 'unspecified');
    byKind.set(k, entry);
  }
  const subjectsOut: SubjectCoverage[] = [];
  let uncoveredTotal = 0;
  for (const subject of uniq(cases.map((c) => c.caseDef.subject.id))) {
    const own = cases.filter((c) => c.caseDef.subject.id === subject);
    const kind = own[0]!.caseDef.subject.kind;
    const kindScope = byKind.get(kind)!;
    const present = own.map(comboOf);
    const presentKeys = new Set(present.map(comboKey));
    const uncovered: CoverageCombo[] = [];
    for (const geometry of uniq(own.map((c) => c.caseDef.subject.geometryKey))) {
      for (const action of uniq(own.map((c) => c.caseDef.actionId))) {
        for (const facing of Array.from(kindScope.facings).sort()) {
          for (const mode of Array.from(kindScope.modes).sort()) {
            if (!presentKeys.has(comboKey({ subject, geometry, action, facing, mode }))) uncovered.push({ subject, geometry, action, facing, mode });
          }
        }
      }
    }
    uncoveredTotal += uncovered.length;
    subjectsOut.push({
      subject,
      kind,
      covered: presentKeys.size,
      present: [...cells.values()].filter((cell) => cell.combo.subject === subject),
      uncovered,
    });
  }
  const allCombos = [...cells.values()].map((cell) => cell.combo);
  const missingExpected: CoverageCombo[] = [];
  for (const e of expected) {
    const hit = allCombos.some(
      (combo) =>
        (e.subject === undefined || combo.subject === e.subject) &&
        (e.geometry === undefined || combo.geometry === e.geometry) &&
        (e.action === undefined || combo.action === e.action) &&
        (e.facing === undefined || combo.facing === e.facing) &&
        (e.mode === undefined || combo.mode === e.mode),
    );
    if (!hit) missingExpected.push({ subject: e.subject ?? '*', geometry: e.geometry ?? '*', action: e.action ?? '*', facing: e.facing ?? '*', mode: e.mode ?? '*' });
  }
  return {
    byDimension: {
      kinds: uniq(cases.map((c) => c.caseDef.subject.kind)),
      designs: uniq(cases.map((c) => c.caseDef.subject.geometryKey)),
      actions: uniq(cases.map((c) => c.caseDef.actionId)),
      facings: uniq(cases.map((c) => c.caseDef.view.facing ?? 'none')),
      modes: uniq(cases.map((c) => c.sampleMode ?? 'unspecified')),
    },
    subjects: subjectsOut,
    uncoveredTotal,
    missingExpected,
  };
}

// ---------------------------------------------------------------------------
// 产物核对（两个哈希都报出来）
// ---------------------------------------------------------------------------

export type ArtifactState = 'ok' | 'missing' | 'size' | 'sha256' | 'unsafe-path';

export interface ArtifactStatus {
  readonly caseHash: string;
  readonly entry: ArtifactEntry;
  readonly state: ArtifactState;
  /** 相对 run 根：<dir>/<path> */
  readonly relPath: string;
  readonly absPath?: string;
  readonly expectedSha256: string;
  readonly actualSha256: string | null;
  readonly expectedSize: number;
  readonly actualSize: number | null;
  readonly message: string;
}

/** 逐个产物核对路径、存在、size、sha256；文案和 manifest.ts 一致，另带相对路径 */
export function inspectArtifact(rootDir: string, caseDir: string, caseHash: string, entry: ArtifactEntry): ArtifactStatus {
  const base = { caseHash, entry, expectedSha256: entry.sha256, actualSha256: null, expectedSize: entry.sizeBytes, actualSize: null };
  const relPath = `${caseDir}/${entry.path}`;
  if (!isSafeRelativePath(caseDir) || !isSafeRelativePath(entry.path)) {
    return { ...base, relPath, state: 'unsafe-path', message: `case ${caseHash}: artifact "${entry.id}" path "${entry.path}" is not a safe relative path` };
  }
  const absPath = join(rootDir, caseDir, entry.path);
  if (!statSync(absPath, { throwIfNoEntry: false })?.isFile()) {
    return { ...base, relPath, state: 'missing', message: `case ${caseHash}: artifact "${entry.id}" file is missing: ${relPath}` };
  }
  const actualSize = statSync(absPath).size;
  const actualSha256 = sha256(readFileSync(absPath));
  const result = { ...base, relPath, absPath, state: 'ok' as ArtifactState, actualSha256, actualSize };
  // 大小和哈希都报：改过的图两个都对不上，只报一个等于把证据藏起来一半
  const diffs: string[] = [];
  if (actualSize !== entry.sizeBytes) diffs.push(`size ${actualSize} != manifest ${entry.sizeBytes}`);
  if (actualSha256 !== entry.sha256) diffs.push(`sha256 ${actualSha256} != manifest ${entry.sha256}`);
  if (diffs.length > 0) return { ...result, state: actualSha256 !== entry.sha256 ? 'sha256' : 'size', message: `case ${caseHash}: artifact "${entry.id}" ${diffs.join(', ')} (${relPath})` };
  return { ...result, message: '' };
}

// ---------------------------------------------------------------------------
// 视图模型
// ---------------------------------------------------------------------------

export interface AnchorPix {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly visible: boolean;
  readonly zIndex: number | null;
  readonly ownerId: string;
}

export interface DetailView {
  readonly label: string;
  readonly path: string;
  readonly scale: number;
  readonly width: number;
  readonly height: number;
  readonly derived: boolean;
  readonly problem?: string;
}

export interface FrameView {
  readonly frame: number;
  readonly tMs: number;
  readonly phase?: number;
  readonly cycle?: number;
  readonly renderSeq?: number;
  readonly events: readonly string[];
  readonly timing?: { readonly scheduledMs: number; readonly actualMs: number; readonly droppedBefore: number; readonly duplicate?: boolean };
  /** 原图（相对 run 根）；null = 读不出 / 哈希不符 / 离线视图 */
  readonly image: { readonly path: string; readonly width: number; readonly height: number } | null;
  readonly imageProblem?: string;
  readonly details: readonly DetailView[];
  /** 已换到截图像素坐标的锚点；null = 不能对齐原图（原因在 anchorsNote） */
  readonly anchors: readonly AnchorPix[] | null;
  readonly anchorsNote?: string;
  readonly failed: boolean;
  readonly defect: boolean;
  readonly key: boolean;
  readonly timingAnomaly: boolean;
}

export interface SheetView {
  readonly page: number;
  readonly pages: number;
  /** 相对 run 根 */
  readonly file: string;
  readonly width: number;
  readonly height: number;
  readonly tiles: readonly ContactSheetTile[];
  readonly entry: ArtifactEntry;
}

export interface ClipView {
  readonly entry: ArtifactEntry;
  readonly clipId: string;
  readonly speed: number;
  /** 相对 run 根 */
  readonly path: string;
  readonly mime: string;
  readonly fps: number;
  readonly sizeBytes: number;
  readonly startMs: number;
  readonly endMs?: number;
  readonly frameCount?: number;
  readonly dropped?: number;
  /** false = 生成时就知道放不了（缺文件 / 不是视频容器 / 离线）：直接显示「录像不可播放」 */
  readonly playable: boolean;
  readonly reason?: string;
  readonly videoId: string;
}

export interface OverlayLayers {
  readonly bones: ReadonlyArray<readonly [string, string]>;
  readonly grip: readonly string[];
  readonly paws: readonly string[];
  readonly attachment: readonly string[];
  readonly declared: { readonly bones: boolean; readonly grip: boolean; readonly paws: boolean; readonly attachment: boolean };
}

export interface StateStat {
  readonly key: string;
  readonly min: number;
  readonly p50: number;
  readonly p95: number;
  readonly max: number;
  readonly samples: number;
}

export interface CaseView {
  readonly report: CaseRunReport;
  readonly metrics?: CaseMetrics;
  readonly dir: string;
  readonly classification: ManifestClassification;
  readonly reviewState: ReviewState;
  readonly dataset: Record<CaseFilterKey, string>;
  readonly statuses: readonly ArtifactStatus[];
  /** 原始产物和 manifest 对不上（证据不可信） */
  readonly problems: readonly string[];
  /** 视图层面的说明（读不出、无法对齐……），不是证据问题 */
  readonly notes: readonly string[];
  readonly frames: readonly FrameView[];
  readonly sheets: readonly SheetView[];
  readonly derivedDetails: readonly ArtifactEntry[];
  readonly trajectory: { readonly entry: ArtifactEntry; readonly width: number; readonly height: number; readonly space: string; readonly plannedPoints: number; readonly actualPoints: number; readonly markers: number; readonly markerKinds: readonly TrajectoryMarkerKind[] } | null;
  readonly clips: readonly ClipView[];
  readonly declaredSpeeds: readonly number[];
  readonly failedFrames: readonly number[];
  readonly firstFailure: FrameView | undefined;
  readonly keyMoments: readonly FrameView[];
  readonly stepDistance: StepDistanceStats | undefined;
  readonly stateStats: readonly StateStat[];
  readonly layers: OverlayLayers;
  /** 锚点能对齐截图时的坐标系（换算后都是设备像素）和整帧尺寸 */
  readonly align: { readonly width: number; readonly height: number } | null;
  readonly alignNote: string | undefined;
  readonly suggestedCommand: string;
  readonly offline: boolean;
}

export interface ReportViewOptions {
  /** 联系表每页帧数：16（默认）或 8 */
  readonly framesPerPage?: 8 | 16;
  /** 联系表缩略图宽度（像素），默认 240 */
  readonly thumbWidth?: number;
  /** 先逐个重算原始产物的 size / sha256（默认开）；关掉只信 manifest */
  readonly verifyArtifacts?: boolean;
  /** 调用方声明的期望覆盖组合（可选），缺的列进覆盖面 */
  readonly expectedCoverage?: ReadonlyArray<Partial<CoverageCombo>>;
  /** 写进 HTML 的生成时刻（默认 now） */
  readonly generatedAt?: string;
  /**
   * 采集时同一个证据根分多次 finish（一条 spec 的服饰矩阵 288 个 case 分成 8 个分片，每个分片跑完都 finish 一次）：
   * 上一分片的 case 原始产物没变、派生产物（联系表 / 轨迹图 / 局部放大）还在盘上时直接沿用进程内缓存好的视图，
   * 不再对每个旧 case 重新解码编码 PNG（旧做法每分片把全部历史 case 重派生一遍是 O(n²)，测试服1 上从 11 分钟涨到 53 分钟）。
   * 只给采集路径开：visual:review / 单测照旧默认每次从原始证据重新派生。原始与派生证据的哈希仍由随后的
   * writeRunManifest（verifyArtifacts 默认开）逐个核对，缓存命中只是跳过重复的 PNG 重算。
   */
  readonly cacheDerived?: boolean;
}

/** 进程内派生视图缓存：键 = 证据根 + 是否逐个核对 + caseHash；指纹由 case 的原始产物清单与派生选项算出 */
const derivedViewCache = new Map<string, { fingerprint: string; view: CaseView }>();

/** 缓存里的派生产物还在盘上、大小对得上（文件被删 / 被换掉就重新派生） */
function cachedDerivedIntact(root: string, dir: string, view: CaseView): boolean {
  const entries: ArtifactEntry[] = [
    ...view.sheets.map((s) => s.entry),
    ...(view.trajectory ? [view.trajectory.entry] : []),
    ...view.derivedDetails,
  ];
  for (const entry of entries) {
    try {
      const abs = join(root, dir, entry.path);
      if (!existsSync(abs) || statSync(abs).size !== entry.sizeBytes) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export interface ReportViewResult {
  readonly rootDir: string;
  readonly htmlPath: string;
  readonly manifestPath: string;
  readonly summaryPath: string;
  readonly summary: RunSummary;
  readonly coverage: CoverageSummary;
  readonly views: readonly CaseView[];
  /** 原始产物哈希 / 大小 / 缺失问题：有则不登记派生产物、不改 manifest */
  readonly problems: readonly string[];
  /** 派生产物是否已登记进 manifest.json / metrics.json / summary.json */
  readonly registered: boolean;
  readonly generatedAt: string;
}

const CLASS_LABELS: Readonly<Record<ManifestClassification, string>> = {
  pass: '通过：自动断言和视觉审阅都签收',
  'product-fail': '产品失败：自动断言 FAIL 或视觉审阅 FAIL',
  'tool-blocked': '工具 / 环境阻塞：不能当作通过',
  'review-pending': '等待实际视觉审阅：自动通过，还没人看',
  na: '真实 N/A：有业务理由，不计入分母',
  'not-run': '未运行：没有帧',
};
const CLASS_SHORT: Readonly<Record<ManifestClassification, string>> = {
  pass: '通过',
  'product-fail': '产品失败',
  'tool-blocked': '工具阻塞',
  'review-pending': '待审阅',
  na: 'N/A',
  'not-run': '未运行',
};
const REVIEW_STATE_LABELS: Readonly<Record<ReviewState, string>> = {
  'signed-pass': '视觉审阅已签 PASS',
  'signed-fail': '视觉审阅签 FAIL：缺陷是缺陷',
  'signed-blocked': '视觉审阅 BLOCKED：审阅者看不了',
  pending: '待实际视觉审阅',
  'not-reviewable': '签不了 PASS：自动结论不是 PASS，或没有帧',
};
const MARKER_LABELS: Readonly<Record<TrajectoryMarkerKind, string>> = {
  collision: '碰撞（penetration > 0）',
  slide: '滑移（blocked 且仍在移动）',
  contact: '接触（plant / lift / footstep）',
  event: '事件',
  fail: '失败帧 / 缺陷帧',
  key: '关键帧',
  dropped: '掉帧 / 重复帧',
};

function percentile(sorted: readonly number[], q: number): number {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return lo === hi ? sorted[lo]! : sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

/** state 里数值键的 min / p50 / p95 / max（至少 2 个样本才算） */
export function numericStateStats(frames: readonly FrameSample[]): StateStat[] {
  const values = new Map<string, number[]>();
  for (const f of frames) {
    for (const [k, v] of Object.entries(f.state ?? {})) {
      if (typeof v === 'number' && Number.isFinite(v)) values.set(k, [...(values.get(k) ?? []), v]);
    }
  }
  return [...values.entries()]
    .filter(([, v]) => v.length >= 2)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, v]) => {
      const sorted = [...v].sort((x, y) => x - y);
      return { key, min: sorted[0]!, p50: percentile(sorted, 0.5), p95: percentile(sorted, 0.95), max: sorted[sorted.length - 1]!, samples: sorted.length };
    });
}

/** overlay 层由 case 参数声明：骨骼 = parameters.connections（D01 用的父子锚点），握点 / 腿爪 / 附着 = parameters.overlayLayers 里的锚点 id */
export function overlayLayersOf(parameters: Record<string, unknown>): OverlayLayers {
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string' && s.length > 0) : []);
  const bones: Array<readonly [string, string]> = [];
  if (Array.isArray(parameters.connections)) {
    for (const c of parameters.connections) {
      if (c && typeof c === 'object') {
        const o = c as Record<string, unknown>;
        if (typeof o.parentAnchorId === 'string' && typeof o.childAnchorId === 'string') bones.push([o.parentAnchorId, o.childAnchorId]);
      }
    }
  }
  const declared = (parameters.overlayLayers && typeof parameters.overlayLayers === 'object' ? parameters.overlayLayers : {}) as Record<string, unknown>;
  const grip = strings(declared.grip);
  const paws = strings(declared.paws);
  const attachment = strings(declared.attachment);
  return { bones, grip, paws, attachment, declared: { bones: bones.length > 0, grip: grip.length > 0, paws: paws.length > 0, attachment: attachment.length > 0 } };
}

/**
 * 锚点 → 截图像素（设备像素）。只有 css-px（× dpr）和 device-px 能对齐；viewport 是整帧在页面上的位置（CSS px），
 * 页面坐标要先减去它。svg / world 没有相机 / viewBox 变换，明说不能对齐，不猜。
 */
export function alignAnchors(anchors: readonly Anchor[], viewport: ClipRect | undefined, dpr: number): { space: string | null; points: readonly AnchorPix[] | null; note?: string } {
  if (anchors.length === 0) return { space: null, points: [] };
  const spaces = new Set(anchors.map((a) => a.p?.space));
  if (spaces.size !== 1 || anchors.some((a) => !a.p || !Number.isFinite(a.p.x) || !Number.isFinite(a.p.y))) {
    return { space: null, points: null, note: '锚点跨多个坐标空间或坐标非法：不能对齐原图' };
  }
  const space = [...spaces][0]!;
  if (space !== 'css-px' && space !== 'device-px') {
    return { space, points: null, note: `锚点在 ${space} 空间：报告里没有相机 / viewBox 变换，不能对齐到截图（轨迹按原空间画在轨迹图里）` };
  }
  const k = space === 'css-px' ? dpr : 1;
  const vx = (viewport?.x ?? 0) * dpr;
  const vy = (viewport?.y ?? 0) * dpr;
  return {
    space,
    points: anchors.map((a) => ({ id: a.id, x: round2(a.p.x * k - vx), y: round2(a.p.y * k - vy), visible: a.visible, zIndex: Number.isFinite(a.zIndex) ? a.zIndex! : null, ownerId: a.ownerId })),
  };
}

function timelineText(t: Timeline): string {
  const parts: string[] = [t.kind];
  if (t.phases !== undefined) parts.push(`${t.phases} 相位`);
  if (t.cycles !== undefined) parts.push(`${t.cycles} 周期`);
  if (t.durationMs !== undefined) parts.push(`${t.durationMs} ms`);
  parts.push(`≥${t.minFrames} 帧`);
  if (t.frameRate !== undefined) parts.push(`${t.frameRate} fps`);
  if (t.speeds && t.speeds.length > 0) parts.push(`倍率 ${t.speeds.join(' / ')}`);
  if (t.events && t.events.length > 0) parts.push(`事件 ${t.events.join(', ')}`);
  if (t.sampleMode) parts.push(t.sampleMode);
  return parts.join(' · ');
}

const isDerived = (a: ArtifactEntry): boolean => a.kind === 'contact-sheet' || a.kind === 'trajectory' || (a.kind === 'frame-detail' && a.label === DERIVED_DETAIL_LABEL);

interface CaseViewContext {
  /** null = 离线视图：不读也不写任何文件 */
  readonly rootDir: string | null;
  readonly dir: string;
  readonly metrics?: CaseMetrics;
  readonly verify: boolean;
  readonly opts: ReportViewOptions;
}

function readClipTiming(entries: readonly ArtifactEntry[], clipId: string, statusOf: Map<string, ArtifactStatus>): { endMs?: number; frameCount?: number; dropped?: number } {
  const timing = entries.find((a) => a.kind === 'frame-timing' && a.clipId === clipId);
  const status = timing ? statusOf.get(timing.id) : undefined;
  if (!timing || !status || status.state !== 'ok' || !status.absPath) return {};
  try {
    const parsed = JSON.parse(readFileSync(status.absPath, 'utf8')) as { endedAtMs?: unknown; frameCount?: unknown; dropped?: unknown };
    return {
      ...(typeof parsed.endedAtMs === 'number' && Number.isFinite(parsed.endedAtMs) ? { endMs: parsed.endedAtMs } : {}),
      ...(typeof parsed.frameCount === 'number' && Number.isFinite(parsed.frameCount) ? { frameCount: parsed.frameCount } : {}),
      ...(typeof parsed.dropped === 'number' && Number.isFinite(parsed.dropped) ? { dropped: parsed.dropped } : {}),
    };
  } catch {
    return {};
  }
}

function buildCaseView(report: CaseRunReport, ctx: CaseViewContext): CaseView {
  const { dir, rootDir, opts } = ctx;
  const hash = report.caseHash;
  const offline = rootDir === null;
  const problems: string[] = [];
  const notes: string[] = [];
  const statuses: ArtifactStatus[] = report.artifacts.map((entry) => {
    if (offline) return { caseHash: hash, entry, state: 'ok', relPath: `${dir}/${entry.path}`, expectedSha256: entry.sha256, actualSha256: null, expectedSize: entry.sizeBytes, actualSize: null, message: '' };
    if (!ctx.verify) return { caseHash: hash, entry, state: 'ok', relPath: `${dir}/${entry.path}`, absPath: join(rootDir, dir, entry.path), expectedSha256: entry.sha256, actualSha256: null, expectedSize: entry.sizeBytes, actualSize: null, message: '' };
    return inspectArtifact(rootDir, dir, hash, entry);
  });
  if (!offline && ctx.verify) for (const s of statuses) if (s.state !== 'ok') problems.push(s.message);
  const statusOf = new Map(statuses.map((s) => [s.entry.id, s] as const));
  const params = (report.caseDef.parameters ?? {}) as Record<string, unknown>;
  const layers = overlayLayersOf(params);
  const failed = new Set<number>();
  for (const a of report.assertions) if (a.verdict === 'FAIL') for (const f of a.frameIds) failed.add(f);
  const defects = new Set<number>(report.review?.defectFrames ?? []);
  const keyFrames = new Set<number>();
  for (const f of report.frames) {
    const listed = f.state.keyFrames;
    if (Array.isArray(listed)) for (const k of listed) if (typeof k === 'number' && Number.isInteger(k)) keyFrames.add(k);
  }
  const byId = new Map(report.artifacts.map((a) => [a.id, a] as const));
  const frameEntries = report.artifacts.filter((a) => a.kind === 'frame');
  const detailEntries = report.artifacts.filter((a) => a.kind === 'frame-detail');
  const caseAbs = offline ? '' : join(rootDir, dir);
  const frames: FrameView[] = [];

  for (const sample of report.frames) {
    const entry = byId.get(sample.artifactId) ?? frameEntries.find((e) => e.frame === sample.frame);
    const status = entry ? statusOf.get(entry.id) : undefined;
    const imageOk = !!entry && !!status && status.state === 'ok' && !!status.absPath;
    const dpr = entry?.dpr ?? report.caseDef.view.dpr ?? 1;
    const anchors = entry ? alignAnchors(sample.anchors, entry.viewport, dpr) : { space: null, points: null, note: '这一帧没有图：无法对齐锚点' };
    const details: DetailView[] = detailEntries
      .filter((d) => d.frame === sample.frame && byId.has(d.id))
      .map((d) => {
        const st = statusOf.get(d.id);
        return {
          label: d.label ?? 'detail',
          path: `${dir}/${d.path}`,
          scale: d.scale ?? 1,
          width: d.width ?? 0,
          height: d.height ?? 0,
          derived: false,
          ...(st && st.state !== 'ok' ? { problem: st.message } : {}),
        };
      });
    const timing = sample.timing as FrameView['timing'];
    frames.push({
      frame: sample.frame,
      tMs: sample.tMs,
      ...(sample.phase !== undefined ? { phase: sample.phase } : {}),
      ...(sample.cycle !== undefined ? { cycle: sample.cycle } : {}),
      ...(sample.renderSeq !== undefined ? { renderSeq: sample.renderSeq } : {}),
      events: [...sample.events],
      ...(timing ? { timing } : {}),
      image: imageOk && entry ? { path: `${dir}/${entry.path}`, width: entry.width ?? 0, height: entry.height ?? 0 } : null,
      ...(imageOk || !entry ? {} : { imageProblem: offline ? '离线视图：没有产物目录' : (status?.message ?? '这一帧没有图') }),
      details,
      anchors: anchors.points,
      ...(anchors.note ? { anchorsNote: anchors.note } : {}),
      failed: failed.has(sample.frame),
      defect: defects.has(sample.frame),
      key: keyFrames.has(sample.frame) || sample.events.length > 0,
      timingAnomaly: !!timing && (timing.droppedBefore > 0 || timing.duplicate === true),
    });
  }
  const mutableFrames = frames as Array<FrameView & { details: DetailView[] }>;

  // 联系表：只放读得出、哈希对得上的帧；读不出的格子画占位并记原因
  const sheets: SheetView[] = [];
  if (!offline) {
    const built = buildContactSheets(
      frames.map((f) => ({
        frame: f.frame,
        tMs: f.tMs,
        failed: f.failed || f.defect,
        timingAnomaly: f.timingAnomaly,
        key: f.key,
        png: (): Uint8Array => {
          if (!f.image) throw new Error(f.imageProblem ?? '这一帧没有图');
          return readFileSync(join(rootDir, f.image.path));
        },
      })),
      { perPage: opts.framesPerPage ?? 16, thumbWidth: opts.thumbWidth ?? 240, title: `case ${hash.slice(0, 8)}` },
    );
    mkdirSync(caseAbs, { recursive: true });
    built.pages.forEach((page) => {
      const file = contactSheetFileName(page.page, page.pages);
      writeFileSync(join(caseAbs, file), page.png);
      sheets.push({ page: page.page, pages: page.pages, file: `${dir}/${file}`, width: page.width, height: page.height, tiles: page.tiles, entry: { id: `contact-sheet:${page.page}`, kind: 'contact-sheet', path: file, sizeBytes: page.png.byteLength, sha256: sha256(page.png), mime: 'image/png', width: page.width, height: page.height, label: `frames ${page.frameFrom}-${page.frameTo}` } });
      for (const tile of page.tiles) if (!tile.ok) notes.push(`联系表第 ${page.page} 页：${tile.error}`);
    });
  }

  // 关键帧的局部无损放大：锚点能对齐时裁主体周围（整数倍 2× / 3× 最近邻，像素原样复制）；没有锚点就不造
  const derivedDetails: ArtifactEntry[] = [];
  if (!offline) {
    let made = 0;
    for (let i = 0; i < frames.length && made < MAX_DERIVED_DETAILS; i++) {
      const f = frames[i]!;
      if (!(f.key || f.failed || f.defect) || !f.image || !f.anchors || f.anchors.length === 0 || f.details.some((d) => d.scale >= 2 && !d.problem)) continue;
      try {
        const full = decodePng(readFileSync(join(rootDir, f.image.path)));
        const xs = f.anchors.map((a) => a.x);
        const ys = f.anchors.map((a) => a.y);
        const padX = Math.max(24, (Math.max(...xs) - Math.min(...xs)) * 0.25);
        const padY = Math.max(24, (Math.max(...ys) - Math.min(...ys)) * 0.25);
        let x0 = Math.max(0, Math.floor(Math.min(...xs) - padX));
        let y0 = Math.max(0, Math.floor(Math.min(...ys) - padY));
        let x1 = Math.min(full.width, Math.ceil(Math.max(...xs) + padX));
        let y1 = Math.min(full.height, Math.ceil(Math.max(...ys) + padY));
        if (x1 - x0 < 8 || y1 - y0 < 8 || x1 <= x0 || y1 <= y0) {
          x0 = Math.max(0, Math.floor(full.width / 2) - 60);
          y0 = Math.max(0, Math.floor(full.height / 2) - 60);
          x1 = Math.min(full.width, x0 + 120);
          y1 = Math.min(full.height, y0 + 120);
        }
        const w = x1 - x0;
        const h = y1 - y0;
        const scale = w <= 540 && h <= 540 ? 3 : 2;
        const crop = upscaleNearest(cropImage(full, x0, y0, w, h), scale);
        const png = encodePng(crop, { level: 6 });
        const file = `frames/${String(f.frame).padStart(3, '0')}.detail-${DERIVED_DETAIL_LABEL}.png`;
        mkdirSync(join(caseAbs, 'frames'), { recursive: true });
        writeFileSync(join(caseAbs, file), png);
        const entry: ArtifactEntry = {
          id: `frame:${String(f.frame).padStart(6, '0')}#${DERIVED_DETAIL_LABEL}`,
          kind: 'frame-detail',
          path: file,
          sizeBytes: png.byteLength,
          sha256: sha256(png),
          frame: f.frame,
          tMs: f.tMs,
          mime: 'image/png',
          width: crop.width,
          height: crop.height,
          dpr: 1,
          detailRect: { x: x0, y: y0, width: w, height: h, space: 'device-px' },
          scale,
          label: DERIVED_DETAIL_LABEL,
        };
        derivedDetails.push(entry);
        mutableFrames[i]!.details.push({ label: DERIVED_DETAIL_LABEL, path: `${dir}/${file}`, scale, width: crop.width, height: crop.height, derived: true });
        made += 1;
      } catch (err) {
        notes.push(`帧 ${f.frame} 的局部放大没有生成：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // 轨迹图（纯函数出 SVG，再落盘）
  let trajectory: CaseView['trajectory'] = null;
  const traj = trajectoryFromFrames(report.frames, { failedFrames: [...failed], defectFrames: [...defects], bounds: params.bounds, obstacles: params.obstacles });
  notes.push(...traj.notes);
  if (offline) {
    if (traj.actual.length > 0) notes.push('离线视图不写轨迹图文件');
  } else if (traj.actual.length > 0) {
    try {
      const plot = buildTrajectorySvg({ actual: traj.actual, planned: traj.planned, markers: traj.markers, bounds: traj.bounds, obstacles: traj.obstacles, title: `case ${report.caseDef.id} · ${report.caseDef.actionId} · ${traj.actual[0]!.space}` });
      const bytes = Buffer.from(plot.svg, 'utf8');
      mkdirSync(caseAbs, { recursive: true });
      writeFileSync(join(caseAbs, 'trajectory.svg'), bytes);
      trajectory = {
        entry: { id: 'trajectory:main', kind: 'trajectory', path: 'trajectory.svg', sizeBytes: bytes.byteLength, sha256: sha256(bytes), mime: 'image/svg+xml' },
        width: plot.width,
        height: plot.height,
        space: plot.space,
        plannedPoints: plot.plannedPoints,
        actualPoints: plot.actualPoints,
        markers: plot.markers,
        markerKinds: [...new Set(traj.markers.map((m) => m.kind))],
      };
    } catch (err) {
      notes.push(`轨迹图没有生成：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 录像：缺文件 / 不是容器 / 离线 = 放不了
  const clips: ClipView[] = [];
  for (const entry of report.artifacts.filter((a) => a.kind === 'video')) {
    const status = statusOf.get(entry.id);
    const mime = entry.mime === 'video/mp4' || entry.path.endsWith('.mp4') ? 'video/mp4' : 'video/webm';
    let playable = true;
    let reason: string | undefined;
    if (offline) {
      playable = false;
      reason = '离线视图：没有产物目录';
    } else if (!status || status.state !== 'ok' || !status.absPath) {
      playable = false;
      reason = status?.message ?? '产物不在 manifest 里';
    } else if (!hasVideoContainerMagic(readFileSync(status.absPath), mime)) {
      playable = false;
      reason = `文件不是 ${mime} 容器（文件头不符）`;
    }
    const timing = offline ? {} : readClipTiming(report.artifacts, entry.clipId ?? '', statusOf);
    clips.push({
      entry,
      clipId: entry.clipId ?? entry.id,
      speed: entry.speed ?? 1,
      path: `${dir}/${entry.path}`,
      mime,
      fps: entry.fps ?? 60,
      sizeBytes: entry.sizeBytes,
      startMs: entry.tMs ?? 0,
      ...timing,
      playable,
      ...(reason ? { reason } : {}),
      videoId: `vid-${hash}-${clips.length}`,
    });
  }

  const aligned = frames.find((f) => f.image && f.anchors && f.anchors.length > 0 && !f.anchorsNote);
  const unalignable = frames.find((f) => f.anchorsNote);
  const firstFailure = frames.find((f) => f.failed || f.defect);
  const classification = classifyCase(report);
  return {
    report,
    ...(ctx.metrics ? { metrics: ctx.metrics } : {}),
    dir,
    classification,
    reviewState: reviewStateOf(report),
    dataset: {
      subject: report.caseDef.subject.id,
      species: report.caseDef.subject.kind,
      design: report.caseDef.subject.geometryKey,
      action: report.caseDef.actionId,
      facing: report.caseDef.view.facing ?? 'none',
      mode: report.sampleMode ?? 'unspecified',
      verdict: report.finalVerdict,
      class: classification,
    },
    statuses,
    problems,
    notes,
    frames,
    sheets,
    derivedDetails,
    trajectory,
    clips,
    declaredSpeeds: requiredSpeeds(report),
    failedFrames: [...failed].sort((a, b) => a - b),
    firstFailure,
    keyMoments: frames.filter((f) => f.events.length > 0 || f.failed || f.defect || f.timingAnomaly || keyFrames.has(f.frame)),
    stepDistance: stepDistanceStats(report.frames),
    stateStats: numericStateStats(report.frames),
    layers,
    align: aligned?.image ? { width: aligned.image.width, height: aligned.image.height } : null,
    alignNote: unalignable?.anchorsNote ?? (frames.some((f) => f.anchors && f.anchors.length > 0) ? undefined : '本案的帧没有锚点：没有 overlay 可画'),
    suggestedCommand: suggestReviewCommand(offline ? '<dir>' : rootDir!, report),
    offline,
  };
}

/** 构建报告视图：读 run 目录 → 逐 case 生成联系表 / 轨迹图 / 局部放大 → 写 index.html → 把派生产物登记进 manifest。
 *  原始产物核对失败时不登记（manifest / metrics / summary 原样不动），问题列在结果的 problems 里，HTML 顶部显式标出。 */
export function buildReportView(rootDir: string, opts: ReportViewOptions = {}): ReportViewResult {
  const root = rootDir.replace(/[\\/]+$/, '');
  const read = readRunManifest(root, { verifyArtifacts: false });
  const verify = opts.verifyArtifacts !== false;
  const dirByHash = summaryDirs(read.manifest, read.summary);
  // run 级 manifest 里的产物路径带 case 目录前缀（<caseHash>/frames/000.png）；这里统一回到「相对 case 目录」，
  // 和每个 case 自己的 manifest.json、writeRunManifest 的输入约定一致（它写 run 级时会再加前缀）。
  // 上一次生成的派生产物先去掉：视图永远从原始证据重新派生（同样的输入 → 同样的字节 → 同样的哈希，重建幂等）。
  const manifest: ReviewManifest = {
    ...read.manifest,
    cases: read.manifest.cases.map((c) => {
      const dir = dirByHash.get(c.caseHash) ?? c.caseHash;
      return { ...c, artifacts: c.artifacts.filter((a) => !isDerived(a)).map((a) => ({ ...a, path: stripCaseDir(dir, a.path, c.caseHash, a.id) })) };
    }),
  };
  const generatedAt = opts.generatedAt ?? new Date().toISOString();
  const views = manifest.cases.map((c) => {
    const dir = dirByHash.get(c.caseHash) ?? c.caseHash;
    const metrics = read.metrics.cases.find((m) => m.caseHash === c.caseHash);
    if (!opts.cacheDerived) return buildCaseView(c, { rootDir: root, dir, metrics, verify, opts });
    const cacheKey = `${root}|${verify ? 1 : 0}|${c.caseHash}`;
    // 指纹只看原始 case（派生产物已去掉）与影响联系表排版的选项；metrics 每次 finish 会随累计产物数变化，不进指纹，
    // 命中时把这次的 metrics 浅拷贝进视图（帧 / 联系表 / 轨迹等重数据仍共用缓存里那一份）
    const fingerprint = sha256(Buffer.from(JSON.stringify({ case: c, dir, framesPerPage: opts.framesPerPage ?? 16, thumbWidth: opts.thumbWidth ?? 240 })));
    const hit = derivedViewCache.get(cacheKey);
    if (hit && hit.fingerprint === fingerprint && cachedDerivedIntact(root, dir, hit.view)) return { ...hit.view, ...(metrics ? { metrics } : {}) };
    const view = buildCaseView(c, { rootDir: root, dir, metrics, verify, opts });
    derivedViewCache.set(cacheKey, { fingerprint, view });
    return view;
  });
  const problems = views.flatMap((v) => v.problems);
  const registered = problems.length === 0;
  let summary = read.summary;
  if (registered) {
    // 派生产物登记进证据合同：之后 readRunManifest / visual:review --verify 会连它们一起核对哈希。
    // generatedAt 沿用采集时的值：同一份证据重建视图，三份 JSON 字节不变。
    summary = writeRunManifest(root, manifestWithDerived(manifest, views), { caseDirName: (h) => dirByHash.get(h) ?? h, generatedAt: manifest.generatedAt }).summary;
  }
  const coverage = computeCoverage(manifest.cases, opts.expectedCoverage);
  const html = renderReportPage({ rootDir: root, manifest, summary, coverage, views, generatedAt, problems, registered });
  const htmlPath = join(root, 'index.html');
  writeFileSync(htmlPath, html);
  return {
    rootDir: root,
    htmlPath,
    manifestPath: join(root, 'manifest.json'),
    summaryPath: join(root, 'summary.json'),
    summary,
    coverage,
    views,
    problems,
    registered,
    generatedAt,
  };
}

/** run 级路径去掉 case 目录前缀；前缀不是这个 case 的目录 = 路径不属于它，拒绝 */
function stripCaseDir(dir: string, path: string, caseHash: string, id: string): string {
  const prefix = `${dir}/`;
  if (path.startsWith(prefix)) return path.slice(prefix.length);
  throw new Error(`case ${caseHash}: artifact "${id}" path "${path}" is not under its case directory "${dir}"`);
}

function manifestWithDerived(manifest: ReviewManifest, views: readonly CaseView[]): ReviewManifest {
  return {
    ...manifest,
    cases: manifest.cases.map((c, i) => {
      const v = views[i]!;
      return { ...c, artifacts: [...c.artifacts, ...v.sheets.map((s) => s.entry), ...(v.trajectory ? [v.trajectory.entry] : []), ...v.derivedDetails] };
    }),
  };
}

function summaryDirs(manifest: ReviewManifest, summary: RunSummary): Map<string, string> {
  const dirs = new Map<string, string>();
  for (const s of summary.cases) if (isSafeRelativePath(s.dir) && !s.dir.includes('/')) dirs.set(s.caseHash, s.dir);
  for (const c of manifest.cases) if (!dirs.has(c.caseHash)) dirs.set(c.caseHash, c.artifacts[0]?.path.split('/')[0] ?? c.caseHash);
  return dirs;
}

/** 没有产物目录的纯内存视图：筛选、归类、检测器表（十五类）、审阅队列都在，只是没有帧 / 录像 / 联系表 */
export function buildOfflineHtmlReport(manifest: ReviewManifest): string {
  const views = manifest.cases.map((c) => buildCaseView(c, { rootDir: null, dir: c.artifacts[0]?.path.split('/')[0] ?? c.caseHash, verify: false, opts: {} }));
  const byVerdict: Record<Verdict, number> = { PASS: 0, FAIL: 0, BLOCKED: 0, NA: 0 };
  const byClassification: Record<ManifestClassification, number> = { pass: 0, 'product-fail': 0, 'tool-blocked': 0, 'review-pending': 0, na: 0, 'not-run': 0 };
  const byStage = Object.fromEntries(
    STAGE_NAMES.map((stage) => [stage, { PASS: 0, FAIL: 0, BLOCKED: 0, NA: 0 } as Record<Verdict, number>]),
  ) as Record<StageName, Record<Verdict, number>>;
  const stageViews = views.map((v) => computeCaseStages(v.report));
  for (let i = 0; i < views.length; i++) {
    const v = views[i]!;
    const stages = stageViews[i]!;
    byVerdict[v.report.finalVerdict] += 1;
    byClassification[v.classification] += 1;
    for (const stage of STAGE_NAMES) byStage[stage][stages[stage].verdict] += 1;
  }
  const summary: RunSummary = {
    runId: manifest.runId,
    protocolVersion: manifest.protocolVersion,
    policyVersion: manifest.policyVersion,
    generatedAt: manifest.generatedAt,
    reviewStatus: computeReviewStatus(manifest),
    totals: { cases: views.length, frames: views.reduce((n, v) => n + v.report.frames.length, 0), artifacts: manifest.cases.reduce((n, c) => n + c.artifacts.length, 0), artifactBytes: manifest.cases.reduce((n, c) => n + c.artifacts.reduce((m, a) => m + a.sizeBytes, 0), 0), byVerdict, byClassification, byStage },
    coverage: { kinds: [], subjects: [], actions: [], facings: [], adapters: [], modes: [] },
    cases: views.map((v, i) => ({ caseKey: v.report.caseKey, caseHash: v.report.caseHash, dir: v.dir, finalVerdict: v.report.finalVerdict, autoVerdict: v.report.autoVerdict, classification: v.classification, stages: stageViews[i]!, frameCount: v.report.frames.length })),
  };
  return renderReportPage({ rootDir: '', manifest, summary, coverage: computeCoverage(manifest.cases), views, generatedAt: manifest.generatedAt, problems: [], registered: true });
}

// ---------------------------------------------------------------------------
// 渲染
// ---------------------------------------------------------------------------

interface ReportModel {
  readonly rootDir: string;
  readonly manifest: ReviewManifest;
  readonly summary: RunSummary;
  readonly coverage: CoverageSummary;
  readonly views: readonly CaseView[];
  readonly generatedAt: string;
  readonly problems: readonly string[];
  readonly registered: boolean;
}

const optionList = (values: readonly string[]): string => values.map((v) => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join('');
const badge = (verdict: Verdict, text: string = verdict): string => `<span class="badge badge-${escapeHtml(verdict)}">${escapeHtml(text)}</span>`;
const chip = (frame: number, cls: string, href: string): string => `<a class="chip ${cls}" href="${escapeHtml(href)}" data-frame="${frame}">#${frame}</a>`;
const listHtml = (items: readonly string[]): string => (items.length === 0 ? '' : `<ul>${items.map((i) => `<li>${escapeHtml(i)}</li>`).join('')}</ul>`);
const datasetAttrs = (dataset: Readonly<Record<CaseFilterKey, string>>): string => CASE_FILTER_KEYS.map((k) => ` data-${k}="${escapeHtml(dataset[k])}"`).join('');

function frameHref(v: CaseView, f: FrameView): string {
  return f.image ? f.image.path : `#case-${v.report.caseHash}`;
}

function frameTitle(f: FrameView): string {
  const tags = [...f.events, ...(f.failed || f.defect ? ['FAIL'] : []), ...(f.timingAnomaly ? ['掉帧 / 重复帧'] : []), ...(f.key && f.events.length === 0 ? ['关键帧'] : [])];
  return `#${f.frame} · ${num(f.tMs, 1)} ms${tags.length ? ` · ${tags.join(', ')}` : ''}`;
}

function momentLabel(f: FrameView): string {
  const tags: string[] = [...f.events];
  if (f.failed || f.defect) tags.push('FAIL');
  if (f.timingAnomaly) tags.push('掉帧');
  if (tags.length === 0) tags.push('关键帧');
  return tags.join(', ');
}

function renderReview(v: CaseView): string {
  const r = v.report.review;
  const state = v.reviewState;
  if (state === 'pending') {
    return `<div class="banner banner-warn"><strong>${REVIEW_STATE_LABELS[state]}</strong>：自动通过不等于视觉通过，未审阅 = BLOCKED。看完全部帧${v.declaredSpeeds.length ? `和 ${v.declaredSpeeds.map((s) => `${s}×`).join(' / ')}录像` : ''}后登记：<br><code>${escapeHtml(v.suggestedCommand)}</code></div>`;
  }
  if (state === 'not-reviewable') {
    const why = v.report.autoVerdict === 'FAIL' ? '自动断言已 FAIL' : (v.report.blockedReason ?? v.report.assertions.find((a) => a.verdict === 'BLOCKED')?.reason ?? '没有帧');
    return `<div class="banner banner-warn"><strong>${REVIEW_STATE_LABELS[state]}</strong>（自动结论 ${v.report.autoVerdict}：${escapeHtml(why)}）。修复后重跑完整动作，再实际审阅。</div>`;
  }
  if (!r) return '';
  const speeds = r.observedSpeeds && r.observedSpeeds.length > 0 ? ` · 看过倍率 ${r.observedSpeeds.map((s) => `${s}×`).join(' / ')}` : '';
  const defects = r.defectFrames && r.defectFrames.length > 0 ? `<div>缺陷帧：${r.defectFrames.map((f) => chip(f, 'chip-fail', frameHref(v, v.frames.find((x) => x.frame === f) ?? v.frames[0]!))).join(' ')}</div>` : '';
  return `<div class="banner ${state === 'signed-pass' ? 'banner-ok' : 'banner-bad'}"><strong>${REVIEW_STATE_LABELS[state]}</strong> · ${escapeHtml(r.reviewer)}（${escapeHtml(r.reviewerKind ?? '未注明')}）· ${escapeHtml(r.reviewedAt)} · 看过 ${r.observedFrames.length} 帧 / ${r.observedClips.length} 段录像${escapeHtml(speeds)}${r.notes ? `<div>${escapeHtml(r.notes)}</div>` : ''}${defects}</div>`;
}

function renderSampling(v: CaseView): string {
  const t = v.report.frameTiming as (Record<string, unknown> & { nominalFrameRate?: number; frameIntervalMs?: number; scheduledFrames?: number; recordedFrames?: number; droppedFrameCount?: number; droppedFrames?: number[]; duplicateFrames?: number[]; effectiveFrameRate?: number }) | undefined;
  const stats = v.stepDistance;
  const statsRows: string[] = [];
  if (stats) statsRows.push(`<tr><td>root 每帧位移</td><td>${num(stats.min, 3)}</td><td>${num(stats.p50, 3)}</td><td>${num(stats.p95, 3)}</td><td>${num(stats.max, 3)}</td><td>${escapeHtml(stats.unit)}</td><td>${stats.samples}</td></tr>`);
  for (const s of v.stateStats) statsRows.push(`<tr><td>state.${escapeHtml(s.key)}</td><td>${num(s.min, 3)}</td><td>${num(s.p50, 3)}</td><td>${num(s.p95, 3)}</td><td>${num(s.max, 3)}</td><td>-</td><td>${s.samples}</td></tr>`);
  return `${t ? `<p class="muted">连续采样：标称 ${t.nominalFrameRate ?? '?'} fps（间隔 ${num(t.frameIntervalMs ?? 0, 2)} ms）· 有效 ${t.effectiveFrameRate !== undefined ? `${t.effectiveFrameRate} fps` : '未知'} · 记录 ${t.recordedFrames}/${t.scheduledFrames} 帧 · 掉帧 ${t.droppedFrameCount}${t.droppedFrames && t.droppedFrames.length > 0 ? `（${t.droppedFrames.slice(0, 12).join(', ')}${t.droppedFrames.length > 12 ? ', …' : ''}）` : ''} · 重复渲染帧 ${t.duplicateFrames?.length ?? 0}${t.duplicateFrames && t.duplicateFrames.length > 0 ? `（${t.duplicateFrames.slice(0, 12).join(', ')}）` : ''}</p>` : ''}
    ${statsRows.length > 0 ? `<details class="stats" open><summary>指标分布（min / p50 / p95 / max）</summary><table><thead><tr><th>指标</th><th>min</th><th>p50</th><th>p95</th><th>max</th><th>单位</th><th>样本</th></tr></thead><tbody>${statsRows.join('')}</tbody></table></details>` : ''}`;
}

function renderSheets(v: CaseView): string {
  if (v.sheets.length === 0) return `<p class="muted">没有联系表：${v.report.frames.length === 0 ? '这个 case 没有帧' : escapeHtml(v.notes.find((n) => n.startsWith('联系表')) ?? v.frames[0]?.imageProblem ?? '没有可读的帧')}</p>`;
  return v.sheets
    .map((s) => {
      const tiles = s.tiles
        .map((t) => {
          const f = v.frames.find((x) => x.frame === t.frame);
          const left = ((t.x / s.width) * 100).toFixed(3);
          const top = ((t.y / s.height) * 100).toFixed(3);
          const width = ((t.width / s.width) * 100).toFixed(3);
          const height = ((t.height / s.height) * 100).toFixed(3);
          const flags = [t.failed ? 'is-failed' : '', t.timingAnomaly ? 'is-anomaly' : '', t.key ? 'is-key' : '', t.ok ? '' : 'is-missing'].filter(Boolean).join(' ');
          return `<a class="tile ${flags}" href="${escapeHtml(f ? frameHref(v, f) : `#case-${v.report.caseHash}`)}" data-frame="${t.frame}" data-tms="${num(t.tMs, 3)}" style="left:${left}%;top:${top}%;width:${width}%;height:${height}%" title="${escapeHtml(f ? frameTitle(f) : `#${t.frame} · ${t.error ?? '读不出'}`)}"><span class="tile-label">#${t.frame}</span></a>`;
        })
        .join('');
      return `<figure class="sheet"><div class="sheet-box" style="aspect-ratio:${s.width}/${s.height}"><img loading="lazy" decoding="async" src="${escapeHtml(s.file)}" width="${s.width}" height="${s.height}" alt="联系表第 ${s.page} 页"><div class="tiles">${tiles}</div></div><figcaption>联系表第 ${s.page} / ${s.pages} 页 · 帧 ${escapeHtml(s.entry.label ?? '')} · 原比例缩略图，点任一格看原图 · 文件 <code>${escapeHtml(s.file)}</code></figcaption></figure>`;
    })
    .join('');
}

function renderKeyMoments(v: CaseView): string {
  if (v.keyMoments.length === 0) return '';
  const shown = v.keyMoments.slice(0, MAX_KEY_MOMENT_BUTTONS);
  return `<div class="key-moments"><span class="muted">关键时刻（${v.keyMoments.length}）：</span>${shown
    .map((f) => `<a class="moment${f.failed || f.defect ? ' is-failed' : ''}" href="${escapeHtml(frameHref(v, f))}" data-frame="${f.frame}" data-tms="${num(f.tMs, 3)}">#${f.frame} · ${num(f.tMs, 1)} ms · ${escapeHtml(momentLabel(f))}</a>`)
    .join('')}${v.keyMoments.length > shown.length ? `<span class="muted">…还有 ${v.keyMoments.length - shown.length} 个，见帧索引</span>` : ''}</div>`;
}

function dataIsland(v: CaseView): string {
  const aligned = v.align;
  const data = {
    align: aligned ? 'device-px' : null,
    width: aligned?.width ?? 0,
    height: aligned?.height ?? 0,
    layers: { bones: v.layers.bones, grip: v.layers.grip, paws: v.layers.paws, attachment: v.layers.attachment },
    frames: v.frames.map((f) => ({
      f: f.frame,
      t: f.tMs,
      p: f.phase ?? null,
      c: f.cycle ?? null,
      r: f.renderSeq ?? null,
      e: f.events,
      img: f.image?.path ?? null,
      w: f.image?.width ?? 0,
      h: f.image?.height ?? 0,
      problem: f.imageProblem ?? null,
      d: f.details.map((d) => [d.label, d.path, d.scale, d.problem ?? null]),
      a: f.anchors ? f.anchors.map((a) => [a.id, a.x, a.y, a.visible ? 1 : 0, a.zIndex, a.ownerId]) : null,
    })),
  };
  return escapeJsonForScript(JSON.stringify(data));
}

function renderInspector(v: CaseView): string {
  if (v.report.frames.length === 0) return '';
  const layerToggle = (key: string, label: string, declared: boolean, note?: string): string =>
    `<label><input type="checkbox" value="${key}" checked${declared ? '' : ' disabled'}> ${escapeHtml(label)}${declared ? '' : ` <span class="muted">（未声明${note ? `：${escapeHtml(note)}` : ''}）</span>`}</label>`;
  return `<div class="inspector" data-case="${escapeHtml(v.report.caseHash)}">
    <div class="inspector-head">帧检视器 <span class="muted">点联系表或帧索引里的任意一帧：原图（不裁切）+ 局部放大 + 可开关的 overlay；原图永远是原文件，overlay 只是叠在上面的独立图层</span></div>
    <div class="inspector-body">
      <figure class="frame-figure">
        <div class="frame-stage">
          <img class="frame-img" alt="" hidden>
          <svg class="overlay" viewBox="0 0 ${v.align?.width ?? 1} ${v.align?.height ?? 1}" preserveAspectRatio="none" hidden aria-hidden="true"><g data-layer="bones"></g><g data-layer="grip"></g><g data-layer="paws"></g><g data-layer="attachment"></g><g data-layer="occlusion"></g><g data-layer="anchors"></g></svg>
        </div>
        <figcaption class="frame-caption muted">尚未选择帧</figcaption>
        <div class="frame-problem banner banner-bad" hidden></div>
        <a class="frame-open" hidden target="_blank" rel="noopener">单独打开原图</a>
      </figure>
      <div class="details"><p class="muted details-empty">局部放大（2–3×，采集时的 detail 产物 + 报告对关键帧派生的无损整数倍放大）显示在这里，挨着原图。</p></div>
    </div>
    <div class="layer-toggles">
      <label><input type="checkbox" value="all" checked> 显示 overlay</label>
      ${layerToggle('bones', '骨骼（parameters.connections）', v.layers.declared.bones)}
      ${layerToggle('grip', '握点（overlayLayers.grip）', v.layers.declared.grip)}
      ${layerToggle('paws', '腿爪（overlayLayers.paws）', v.layers.declared.paws)}
      ${layerToggle('attachment', '附着（overlayLayers.attachment）', v.layers.declared.attachment)}
      <label><input type="checkbox" value="occlusion" checked> 遮挡（visible / zIndex）</label>
      <label><input type="checkbox" value="anchors" checked> 全部锚点</label>
      ${v.alignNote ? `<span class="muted">${escapeHtml(v.alignNote)}</span>` : ''}
    </div>
    <script type="application/json" class="case-data">${dataIsland(v)}</script>
  </div>`;
}

function renderFrameIndex(v: CaseView): string {
  if (v.frames.length === 0) return '';
  const open = v.frames.length <= 32 ? ' open' : '';
  return `<details class="frame-index"${open}><summary>帧索引（${v.frames.length} 帧，每一帧都可定位）</summary><ol>${v.frames
    .map((f) => `<li><a href="${escapeHtml(frameHref(v, f))}" data-frame="${f.frame}" data-tms="${num(f.tMs, 3)}" title="${escapeHtml(frameTitle(f))}">#${f.frame} · ${num(f.tMs, 1)} ms${f.events.length ? ` · ${escapeHtml(f.events.join(', '))}` : ''}${f.failed || f.defect ? ' · FAIL' : ''}${f.timingAnomaly ? ' · 掉帧' : ''}</a></li>`)
    .join('')}</ol></details>`;
}

function renderClips(v: CaseView): string {
  if (v.clips.length === 0) {
    const continuous = v.report.sampleMode === 'continuous' || v.report.frames.some((f) => f.timing !== undefined);
    return `<p class="muted clip-none${continuous ? ' is-bad' : ''}">没有录像。${continuous ? '连续 case 必须有真实连续录像：没有 = BLOCKED，静态帧不能顶替。' : '固定相位采样不是连续状态，不录像。'}</p>`;
  }
  const groups = new Map<string, ClipView[]>();
  for (const c of v.clips) groups.set(c.clipId, [...(groups.get(c.clipId) ?? []), c]);
  const firstFail = v.firstFailure;
  return [...groups.entries()]
    .map(([clipId, clips]) => {
      const speeds = [...new Set(clips.map((c) => c.speed))].sort((a, b) => b - a);
      const one = clips.find((c) => c.speed === 1) ?? clips[0]!;
      const items = clips
        .map((c) => {
          const info = `${c.mime} · ${c.fps} fps · ${num(c.speed)}× 文件 · ${bytesText(c.sizeBytes)}${c.frameCount !== undefined ? ` · ${c.frameCount} 帧` : ''}${c.dropped !== undefined ? ` · 掉帧 ${c.dropped}` : ''} · ${num(c.startMs, 0)}–${num(c.endMs ?? c.startMs, 0)} ms`;
          if (!c.playable) return `<div class="clip is-unplayable" data-video-id="${escapeHtml(c.videoId)}"><div class="clip-info">${escapeHtml(info)}</div><div class="clip-status">录像不可播放<span class="clip-reason">：${escapeHtml(c.reason ?? '文件读不出')}</span></div></div>`;
          return `<div class="clip" data-video-id="${escapeHtml(c.videoId)}"><div class="clip-info">${escapeHtml(info)} · <code>${escapeHtml(c.path)}</code></div><video id="${escapeHtml(c.videoId)}" controls preload="none" playsinline src="${escapeHtml(c.path)}" data-mime="${escapeHtml(c.mime)}" data-fps="${c.fps}"></video><div class="clip-status" hidden>录像不可播放<span class="clip-reason"></span></div></div>`;
        })
        .join('');
      const wanted = Array.from(new Set([1, ...v.declaredSpeeds, ...speeds])).sort((a, b) => b - a);
      const playButtons = wanted
        .map((s) => {
          const derived = clips.find((c) => c.speed === s);
          const target = derived ?? one;
          return `<button type="button" data-act="play" data-video="${escapeHtml(target.videoId)}" data-rate="${derived ? 1 : s}"${target.playable ? '' : ' disabled'} title="${derived ? '同一录像的派生慢放文件' : '同一份真实录像按倍率慢放'}">${s}× 播放</button>`;
        })
        .join('');
      const jump = firstFail
        ? (() => {
            const inRange = clips.filter((c) => c.playable && firstFail.tMs >= c.startMs && (c.endMs === undefined || firstFail.tMs <= c.endMs));
            const target = (inRange[0] ?? one);
            return `<button type="button" data-act="jump-fail" data-video="${escapeHtml(target.videoId)}" data-at="${(Math.max(0, firstFail.tMs - target.startMs) / 1000).toFixed(3)}"${target.playable ? '' : ' disabled'} title="跳到首个失败时刻：#${firstFail.tMs}">跳到首个失败时刻（#${firstFail.frame}，${num(firstFail.tMs, 0)} ms）</button>`;
          })()
        : `<button type="button" disabled title="本案没有失败帧">跳到首个失败时刻</button>`;
      return `<div class="clip-group"><div class="clip-head">录像 <code>${escapeHtml(clipId)}</code> · 时间轴声明倍率 ${v.declaredSpeeds.map((s) => `${s}×`).join(' / ')} · 实际有 ${speeds.map((s) => `${s}×`).join(' / ')} 文件</div>${items}<div class="clip-tools">${playButtons}<button type="button" data-act="pause" data-video="${escapeHtml(one.videoId)}"${one.playable ? '' : ' disabled'}>暂停</button><button type="button" data-act="step" data-dir="-1" data-video="${escapeHtml(one.videoId)}"${one.playable ? '' : ' disabled'}>上一帧</button><button type="button" data-act="step" data-dir="1" data-video="${escapeHtml(one.videoId)}"${one.playable ? '' : ' disabled'}>下一帧</button>${jump}</div></div>`;
    })
    .join('');
}

function renderTrajectory(v: CaseView): string {
  const t = v.trajectory;
  if (!t) return `<p class="muted">没有轨迹图。${escapeHtml(v.notes.filter((n) => /轨迹|root|plannedTrace|bounds|obstacles/.test(n)).join(' ') || '帧里没有可画的 root / trace。')}</p>`;
  const kinds = t.markerKinds.map((k) => `${MARKER_LABELS[k]}`).join('；');
  return `<figure class="trajectory"><img loading="lazy" decoding="async" src="${escapeHtml(`${v.dir}/${t.entry.path}`)}" width="${t.width}" height="${t.height}" alt="轨迹图：计划虚线、实际实线"><figcaption>轨迹图 · planned ${t.plannedPoints} 点（虚线）· actual ${t.actualPoints} 点（实线）· ${t.markers} 个标记（${escapeHtml(kinds || '无')}）· 坐标空间 ${escapeHtml(t.space)} · 标尺按世界单位 · <a href="${escapeHtml(`${v.dir}/${t.entry.path}`)}" target="_blank" rel="noopener">单独打开 SVG</a></figcaption></figure>`;
}

const STAGE_LABELS: Readonly<Record<StageName, string>> = {
  capture: '采集',
  geometry: '几何 / 运动',
  pixelLayers: '像素 / 分层',
  visualReview: '视觉审阅',
  final: '最终结论',
};

/** 4.3 五段验收：采集成功 / 几何通过 / 像素分层通过 / 视觉审阅通过 / 最终结论分开显示 */
function renderStages(v: CaseView): string {
  const stages: CaseStages = v.metrics?.stages ?? computeCaseStages(v.report);
  const rows = STAGE_NAMES.map((name) => {
    const s = stages[name];
    return `<tr class="row-${escapeHtml(s.verdict)}"><td><strong>${escapeHtml(STAGE_LABELS[name])}</strong> <code>${escapeHtml(name)}</code></td><td>${badge(s.verdict)}</td><td>${escapeHtml(s.reason ?? '—')}</td></tr>`;
  }).join('');
  return `<details class="stages" open><summary>分阶段验收（采集 → 几何 → 像素分层 → 视觉审阅 → 最终）</summary><table><thead><tr><th>阶段</th><th>结论</th><th>说明</th></tr></thead><tbody>${rows}</tbody></table></details>`;
}

function renderAssertions(v: CaseView): string {
  const present = new Map(v.report.assertions.map((a) => [a.id, a] as const));
  const ids = [...DETECTOR_IDS, ...v.report.assertions.map((a) => a.id).filter((id) => !(DETECTOR_IDS as readonly string[]).includes(id))];
  let run = 0;
  const tally: Record<string, number> = { PASS: 0, FAIL: 0, BLOCKED: 0, NA: 0, 'not-run': 0 };
  const rows = ids
    .map((id) => {
      const a = present.get(id);
      if (!a) {
        tally['not-run'] += 1;
        return `<tr class="row-not-run"><td><code>${escapeHtml(id)}</code></td><td>${badge('NA', '未运行')}</td><td class="muted">—</td><td class="muted">—</td><td class="muted">—</td><td class="muted">—</td><td class="muted">—</td><td>CaseDef.assertionIds 没有要求这一项${id === VISUAL_REVIEW_ASSERTION_ID ? '：没有它，最终结论不可能是 PASS' : ''}</td></tr>`;
      }
      run += 1;
      tally[a.verdict] += 1;
      const owner = a.verdict === 'NA' ? `真实 N/A（${escapeHtml(a.naReason ?? '未给理由')}）` : a.verdict === 'BLOCKED' ? '工具 / 环境阻塞' : a.verdict === 'FAIL' ? '产品' : `已测（${escapeHtml(v.report.adapterId)}）`;
      const frames = a.frameIds.length === 0 ? '<span class="muted">—</span>' : `${a.frameIds.length} 帧：${a.frameIds.slice(0, 16).map((f) => chip(f, a.verdict === 'FAIL' ? 'chip-fail' : 'chip-blocked', frameHref(v, v.frames.find((x) => x.frame === f) ?? v.frames[0]!))).join(' ')}${a.frameIds.length > 16 ? ' …' : ''}`;
      const actual = a.actual !== undefined ? num(a.actual, 4) : '—';
      const limit = a.limit !== undefined ? num(a.limit, 4) : '—';
      return `<tr class="row-${escapeHtml(a.verdict)}"><td><code>${escapeHtml(a.id)}</code></td><td>${badge(a.verdict)}</td><td>${owner}</td><td>${escapeHtml(a.metric ?? '—')}</td><td>${actual}</td><td>${limit}</td><td>${escapeHtml(a.unit ?? '—')}</td><td>${frames}</td><td>${escapeHtml(a.reason ?? '')}</td></tr>`;
    })
    .join('');
  return `<details class="assertions" open><summary>十五类检查（运行了 ${run} 类：PASS ${tally.PASS} · FAIL ${tally.FAIL} · BLOCKED ${tally.BLOCKED} · NA ${tally.NA} · 未运行 ${tally['not-run']}）</summary><table><thead><tr><th>检测器</th><th>结论</th><th>归属 / 归类</th><th>指标</th><th>实际值</th><th>阈值</th><th>单位</th><th>失败 / 相关帧</th><th>说明</th></tr></thead><tbody>${rows}</tbody></table></details>`;
}

function renderEvents(v: CaseView): string {
  const required = v.report.caseDef.timeline.events ?? [];
  const rows = v.frames
    .filter((f) => f.events.length > 0)
    .map((f) => {
      const owners = [...new Set((f.anchors ?? []).map((a) => a.ownerId))];
      return `<tr><td>${chip(f.frame, 'chip-neutral', frameHref(v, f))}</td><td>${num(f.tMs, 1)}</td><td>${f.events.map((e) => `<span class="event${required.includes(e) ? ' is-required' : ''}">${escapeHtml(e)}</span>`).join(' ')}</td><td>${escapeHtml(owners.join(', ') || '—')}</td></tr>`;
    })
    .join('');
  const observed = new Set(v.frames.flatMap((f) => f.events));
  const missing = required.filter((e) => !observed.has(e));
  if (!rows && missing.length === 0) return '';
  return `<details class="events"><summary>事件顺序（${v.frames.filter((f) => f.events.length > 0).length} 帧）</summary>${missing.length ? `<p class="banner banner-bad">时间轴要求但没观察到的事件：${missing.map(escapeHtml).join(', ')}</p>` : required.length ? `<p class="muted">时间轴要求的事件全部观察到：${required.map(escapeHtml).join(', ')}</p>` : ''}${rows ? `<table><thead><tr><th>帧</th><th>t (ms)</th><th>事件</th><th>锚点归属</th></tr></thead><tbody>${rows}</tbody></table>` : ''}</details>`;
}

function renderCaseCard(v: CaseView): string {
  const r = v.report;
  const d = r.caseDef;
  const meta: Array<readonly [string, string]> = [
    ['主体', `${d.subject.kind} / ${d.subject.id}${d.subject.profile ? `（${d.subject.profile}）` : ''}${d.subject.tags?.length ? ` · ${d.subject.tags.join(', ')}` : ''}`],
    ['款式 / 几何', d.subject.geometryKey],
    ['动作', d.actionId],
    ['方向', v.dataset.facing],
    ['视角', `${d.view.id} · zoom ${num(d.view.zoom)}${d.view.rotationDeg !== undefined ? ` · ${num(d.view.rotationDeg)}°` : ''}${d.view.dpr ? ` · dpr ${d.view.dpr}` : ''}${d.view.sceneId ? ` · ${d.view.sceneId}` : ''}`],
    ['时间轴', timelineText(d.timeline)],
    ['采样模式', v.dataset.mode],
    ['seed', String(d.seed)],
    ['adapter', `${r.adapterId} ${r.adapterVersion}`],
    ['依赖', d.dependencies.join(', ') || '—'],
    ['帧 / 耗时', `${r.frames.length} 帧 · ${num(r.durationMs, 0)} ms`],
    ['自动 → 最终', `${r.autoVerdict} → ${r.finalVerdict}`],
    ['caseHash', r.caseHash],
  ];
  return `<section class="case-card" id="case-${r.caseHash}"${datasetAttrs(v.dataset)}>
    <header class="case-head"><h2>${escapeHtml(d.id)}</h2>${badge(r.finalVerdict)}<span class="badge badge-class class-${escapeHtml(v.classification)}">${escapeHtml(CLASS_SHORT[v.classification])}</span><span class="muted">${escapeHtml(CLASS_LABELS[v.classification])}</span></header>
    <dl class="meta-grid">${meta.map(([k, val]) => `<div><dt>${escapeHtml(k)}</dt><dd>${escapeHtml(val)}</dd></div>`).join('')}</dl>
    ${renderStages(v)}
    ${r.blockedReason ? `<p class="banner banner-warn">阻塞原因：${escapeHtml(r.blockedReason)}</p>` : ''}
    ${v.problems.length > 0 ? `<div class="banner banner-bad"><strong>证据不符（${v.problems.length}）：下面的帧 / 录像不能作为证据</strong>${listHtml(v.problems)}</div>` : ''}
    ${renderReview(v)}
    ${v.notes.length > 0 ? `<details class="notes"><summary>视图说明（${v.notes.length}）</summary>${listHtml(v.notes)}</details>` : ''}
    ${renderSampling(v)}
    <h3>联系表（全身原比例，每格 = 一帧）</h3>
    ${renderSheets(v)}
    ${renderKeyMoments(v)}
    ${renderInspector(v)}
    ${renderFrameIndex(v)}
    <h3>录像（真实连续渲染）</h3>
    ${renderClips(v)}
    <h3>轨迹</h3>
    ${renderTrajectory(v)}
    ${renderAssertions(v)}
    ${renderEvents(v)}
    ${r.notes && r.notes.length > 0 ? `<p class="muted">adapter 备注：${r.notes.map(escapeHtml).join('；')}</p>` : ''}
  </section>`;
}

const QUEUE_PRIORITY: Record<ReviewState, number> = { 'signed-fail': 0, 'signed-blocked': 1, pending: 2, 'not-reviewable': 3, 'signed-pass': 4 };

function renderReviewQueue(views: readonly CaseView[]): string {
  const rows = views
    .filter((v) => v.reviewState !== 'signed-pass')
    .sort((a, b) => QUEUE_PRIORITY[a.reviewState] - QUEUE_PRIORITY[b.reviewState] || a.dataset.subject.localeCompare(b.dataset.subject) || a.dataset.action.localeCompare(b.dataset.action) || a.dataset.facing.localeCompare(b.dataset.facing))
    .map((v) => {
      const r = v.report;
      return `<tr${datasetAttrs(v.dataset)}><td><a href="#case-${r.caseHash}">${escapeHtml(r.caseDef.id)}</a><br><code>${r.caseHash.slice(0, 12)}…</code></td><td>${escapeHtml(v.dataset.subject)}</td><td>${escapeHtml(v.dataset.action)}</td><td>${escapeHtml(v.dataset.facing)}</td><td>${escapeHtml(v.dataset.mode)}</td><td>${badge(r.autoVerdict, `自动 ${r.autoVerdict}`)} ${badge(r.finalVerdict)}</td><td>${escapeHtml(REVIEW_STATE_LABELS[v.reviewState])}</td><td><code>${escapeHtml(v.suggestedCommand)}</code></td></tr>`;
    })
    .join('');
  if (!rows) return '<p class="ok">没有待审阅的 case：全部已签 PASS。</p>';
  return `<table class="queue-table"><thead><tr><th>case</th><th>主体</th><th>动作</th><th>方向</th><th>模式</th><th>结论</th><th>审阅状态</th><th>建议命令（看完再执行）</th></tr></thead><tbody>${rows}</tbody></table>`;
}

const REPORT_CSS = `
  body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; margin: 16px; background: #f8fafc; color: #0f172a; line-height: 1.45; }
  h1 { margin: 0 0 6px; font-size: 20px; } h1 small { font-weight: 400; color: #475569; } h2 { font-size: 16px; margin: 18px 0 6px; } h3 { font-size: 14px; margin: 14px 0 6px; color: #334155; }
  .meta, .summary { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; margin: 6px 0; font-size: 13px; }
  .stat { padding: 4px 10px; border-radius: 6px; background: #fff; border: 1px solid #cbd5e1; font-weight: 600; }
  .muted { color: #64748b; font-size: 12px; } .ok { color: #166534; font-weight: 600; } .is-bad { color: #991b1b; }
  .banner { padding: 8px 12px; border-radius: 6px; margin: 8px 0; font-size: 13px; } .banner ul { margin: 4px 0 0; padding-left: 18px; }
  .banner-warn { background: #fef3c7; border: 1px solid #f59e0b; color: #92400e; } .banner-bad { background: #fee2e2; border: 1px solid #dc2626; color: #7f1d1d; } .banner-ok { background: #dcfce7; border: 1px solid #16a34a; color: #14532d; }
  .badge { display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: 12px; font-weight: 700; }
  .badge-PASS { background: #dcfce7; color: #166534; } .badge-FAIL { background: #fee2e2; color: #991b1b; } .badge-BLOCKED { background: #fef3c7; color: #92400e; } .badge-NA { background: #e2e8f0; color: #334155; }
  .badge-class { background: #e0e7ff; color: #3730a3; font-weight: 600; }
  .filters { display: flex; gap: 8px; flex-wrap: wrap; align-items: end; margin: 12px 0; padding: 10px; background: #fff; border: 1px solid #cbd5e1; border-radius: 8px; }
  .filters label { display: flex; flex-direction: column; font-size: 12px; color: #475569; gap: 2px; } .filters select { padding: 5px 6px; border: 1px solid #cbd5e1; border-radius: 4px; background: #fff; min-width: 120px; }
  .filters button, .clip-tools button { padding: 6px 10px; border: 1px solid #94a3b8; border-radius: 6px; background: #fff; cursor: pointer; font-size: 12px; } .filters button:hover, .clip-tools button:hover:not([disabled]) { background: #e2e8f0; } button[disabled] { opacity: .5; cursor: not-allowed; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; background: #fff; } th, td { text-align: left; padding: 4px 8px; border-bottom: 1px solid #e2e8f0; vertical-align: top; } th { background: #f1f5f9; }
  .row-not-run td { color: #94a3b8; } .row-FAIL td { background: #fff1f2; } .row-BLOCKED td { background: #fffbeb; }
  .uncovered { margin: 0; padding-left: 16px; } .queue-table tr[hidden] { display: none; }
  .case-card { background: #fff; border: 1px solid #cbd5e1; border-radius: 8px; padding: 12px 14px; margin-bottom: 14px; } .case-card[hidden] { display: none; }
  .case-head { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; } .case-head h2 { margin: 0; }
  .meta-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 4px 16px; margin: 8px 0; font-size: 12px; } .meta-grid div { display: flex; gap: 6px; } .meta-grid dt { color: #64748b; min-width: 80px; } .meta-grid dd { margin: 0; word-break: break-all; }
  details { margin: 8px 0; } summary { cursor: pointer; font-weight: 600; font-size: 13px; }
  .sheet { margin: 8px 0; } .sheet-box { position: relative; display: block; max-width: 100%; background: #20212d; border-radius: 4px; overflow: hidden; } .sheet-box img { display: block; width: 100%; height: 100%; }
  .tiles { position: absolute; inset: 0; } .tile { position: absolute; display: block; border: 2px solid transparent; border-radius: 2px; box-sizing: border-box; } .tile:hover, .tile:focus { border-color: #38bdf8; background: rgba(56, 189, 248, .18); } .tile.is-failed { border-color: #ef4444; } .tile.is-anomaly { border-color: #f59e0b; } .tile.is-key { border-color: rgba(59, 130, 246, .6); } .tile.is-missing { border-color: #64748b; border-style: dashed; }
  .tile-label { position: absolute; left: 4px; bottom: 2px; font-size: 11px; color: #fff; background: rgba(0, 0, 0, .55); padding: 0 4px; border-radius: 3px; opacity: 0; } .tile:hover .tile-label { opacity: 1; }
  figcaption { font-size: 12px; color: #475569; margin-top: 4px; }
  .key-moments { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin: 6px 0; } .moment { font-size: 12px; padding: 3px 8px; border: 1px solid #94a3b8; border-radius: 999px; background: #fff; color: #0f172a; text-decoration: none; } .moment:hover { background: #e2e8f0; } .moment.is-failed { border-color: #dc2626; color: #991b1b; }
  .inspector { border: 1px solid #cbd5e1; border-radius: 8px; padding: 10px; margin: 10px 0; background: #f8fafc; } .inspector-head { font-weight: 600; font-size: 13px; margin-bottom: 6px; }
  .inspector-body { display: flex; flex-wrap: wrap; gap: 12px; align-items: flex-start; } .frame-figure { margin: 0; flex: 1 1 420px; min-width: 280px; } .details { flex: 1 1 320px; display: flex; flex-wrap: wrap; gap: 8px; align-items: flex-start; } .details figure { margin: 0; } .details img { display: block; max-width: 100%; max-height: 520px; border: 1px solid #cbd5e1; background: #20212d; }
  .frame-stage { position: relative; display: inline-block; max-width: 100%; background: #20212d; border: 1px solid #cbd5e1; line-height: 0; } .frame-img { display: block; max-width: 100%; height: auto; } .frame-img[hidden] { display: none; }
  .overlay { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; } .overlay[hidden] { display: none; } .overlay .bone { stroke: #f472b6; stroke-width: 1.5; } .overlay .anchor { stroke: #fff; stroke-width: 1; } .overlay .grip { fill: #facc15; } .overlay .paws { fill: #fb923c; } .overlay .attachment { fill: #a78bfa; } .overlay .occ-visible { fill: none; stroke: #34d399; stroke-width: 1.5; } .overlay .occ-hidden { fill: none; stroke: #f87171; stroke-width: 1.5; stroke-dasharray: 3 2; } .overlay .anchor-cross { stroke: #38bdf8; stroke-width: 1; } .overlay .anchor-label { font-size: 10px; fill: #fff; paint-order: stroke; stroke: #000; stroke-width: 2px; font-family: system-ui, sans-serif; }
  .layer-toggles { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 8px; font-size: 12px; align-items: center; } .frame-open { font-size: 12px; }
  .frame-index ol { columns: 5 160px; column-gap: 16px; padding-left: 28px; font-size: 12px; } .frame-index li { break-inside: avoid; } .frame-index a, .chip { color: #1d4ed8; text-decoration: none; } .frame-index a:hover, .chip:hover { text-decoration: underline; }
  .chip { display: inline-block; padding: 0 5px; border-radius: 4px; background: #e0e7ff; font-size: 11px; } .chip-fail { background: #fee2e2; color: #991b1b; } .chip-blocked { background: #fef3c7; color: #92400e; } .chip-neutral { background: #e2e8f0; }
  .clip-group { border: 1px solid #cbd5e1; border-radius: 8px; padding: 8px 10px; margin: 8px 0; } .clip-head { font-size: 13px; font-weight: 600; margin-bottom: 6px; } .clip { margin: 6px 0; } .clip-info { font-size: 12px; color: #475569; margin-bottom: 4px; } video { display: block; max-width: 100%; max-height: 520px; background: #000; }
  .clip-status { display: inline-block; padding: 10px 14px; background: #fee2e2; border: 2px dashed #dc2626; border-radius: 6px; color: #991b1b; font-weight: 700; } .clip-status[hidden] { display: none; } .clip.is-unplayable video { display: none; } .clip-tools { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
  .trajectory img { display: block; max-width: 100%; border: 1px solid #cbd5e1; background: #fff; } .event { display: inline-block; padding: 0 6px; border-radius: 4px; background: #e0f2fe; margin: 1px; } .event.is-required { outline: 2px solid #16a34a; }
  code { font-family: ui-monospace, Consolas, monospace; font-size: 11px; word-break: break-all; }
`;

const REPORT_SCRIPT = `(function () {
  'use strict';
  var FILTER_KEYS = ${JSON.stringify(CASE_FILTER_KEYS)};
  var caseMatches = ${caseMatchesFilters.toString()};
  var selects = {};
  FILTER_KEYS.forEach(function (k) { selects[k] = document.getElementById('filter-' + k); });
  function currentFilters() { var f = {}; FILTER_KEYS.forEach(function (k) { f[k] = selects[k] ? selects[k].value : ''; }); return f; }
  function applyFilters() {
    var f = currentFilters(); var shown = 0;
    var cards = document.querySelectorAll('.case-card');
    for (var i = 0; i < cards.length; i++) { var ok = caseMatches(cards[i].dataset, f); cards[i].hidden = !ok; if (ok) shown++; }
    var count = document.getElementById('filter-count'); if (count) count.textContent = '显示 ' + shown + ' / ' + cards.length + ' 个 case';
    var rows = document.querySelectorAll('.queue-table tbody tr');
    for (var j = 0; j < rows.length; j++) rows[j].hidden = !caseMatches(rows[j].dataset, f);
  }
  FILTER_KEYS.forEach(function (k) { if (selects[k]) selects[k].addEventListener('change', applyFilters); });
  var resets = document.querySelectorAll('[data-filter-reset]');
  for (var r = 0; r < resets.length; r++) resets[r].addEventListener('click', function () { FILTER_KEYS.forEach(function (k) { if (selects[k]) selects[k].value = ''; }); applyFilters(); });
  var verdicts = document.querySelectorAll('[data-filter-verdict]');
  for (var v = 0; v < verdicts.length; v++) verdicts[v].addEventListener('click', function () { if (selects.verdict) { selects.verdict.value = this.getAttribute('data-filter-verdict'); applyFilters(); } });
  applyFilters();

  function dataOf(card) { var el = card.querySelector('script.case-data'); if (!el) return null; try { return JSON.parse(el.textContent); } catch (e) { return null; } }
  function el(ns, tag, attrs) { var e = document.createElementNS(ns, tag); for (var k in attrs) e.setAttribute(k, attrs[k]); return e; }
  function showFrame(card, n) {
    var data = dataOf(card); if (!data) return;
    var fr = null; for (var i = 0; i < data.frames.length; i++) if (data.frames[i].f === n) { fr = data.frames[i]; break; }
    var box = card.querySelector('.inspector'); if (!fr || !box) return;
    var img = box.querySelector('.frame-img'); var cap = box.querySelector('.frame-caption'); var det = box.querySelector('.details'); var svg = box.querySelector('svg.overlay'); var problem = box.querySelector('.frame-problem'); var open = box.querySelector('.frame-open');
    var text = '#' + n + ' · ' + fr.t + ' ms' + (fr.p !== null ? ' · phase ' + fr.p : '') + (fr.c !== null ? ' · cycle ' + fr.c : '') + (fr.r !== null ? ' · renderSeq ' + fr.r : '') + (fr.e.length ? ' · ' + fr.e.join(', ') : '');
    if (fr.img) { img.src = fr.img; img.alt = text; img.hidden = false; open.href = fr.img; open.hidden = false; } else { img.removeAttribute('src'); img.hidden = true; open.hidden = true; }
    if (problem) { if (fr.problem) { problem.textContent = '原图不可用：' + fr.problem; problem.hidden = false; } else { problem.hidden = true; } }
    cap.textContent = text;
    while (det.firstChild) det.removeChild(det.firstChild);
    fr.d.forEach(function (d) {
      var fig = document.createElement('figure');
      if (d[3]) { var p = document.createElement('p'); p.className = 'banner banner-bad'; p.textContent = '局部不可用：' + d[3]; fig.appendChild(p); }
      else { var im = document.createElement('img'); im.loading = 'lazy'; im.decoding = 'async'; im.src = d[1]; im.alt = '局部 ' + d[0] + ' ×' + d[2]; fig.appendChild(im); }
      var fc = document.createElement('figcaption'); fc.textContent = '局部 ' + d[0] + ' ×' + d[2] + (d[1].indexOf('.detail-${DERIVED_DETAIL_LABEL}.') > 0 ? '（报告派生，最近邻整数倍，像素原样）' : '（采集时裁剪）'); fig.appendChild(fc);
      det.appendChild(fig);
    });
    if (!fr.d.length) { var empty = document.createElement('p'); empty.className = 'muted'; empty.textContent = '这一帧没有局部放大：原图不裁切地完整显示，可单独打开原图按需放大。'; det.appendChild(empty); }
    if (svg) {
      var groups = svg.querySelectorAll('g[data-layer]'); for (var g = 0; g < groups.length; g++) while (groups[g].firstChild) groups[g].removeChild(groups[g].firstChild);
      if (data.align && fr.a && fr.a.length) { svg.setAttribute('viewBox', '0 0 ' + fr.w + ' ' + fr.h); drawLayers(svg, data, fr); svg.hidden = false; } else { svg.hidden = true; }
    }
    box.classList.add('has-frame');
  }
  function drawLayers(svg, data, fr) {
    var ns = svg.namespaceURI; var byId = {}; fr.a.forEach(function (a) { byId[a[0]] = a; });
    var bones = svg.querySelector('g[data-layer="bones"]'); data.layers.bones.forEach(function (pair) { var p = byId[pair[0]], c = byId[pair[1]]; if (p && c) bones.appendChild(el(ns, 'line', { x1: p[1], y1: p[2], x2: c[1], y2: c[2], 'class': 'bone' })); });
    ['grip', 'paws', 'attachment'].forEach(function (name) { var g = svg.querySelector('g[data-layer="' + name + '"]'); data.layers[name].forEach(function (id) { var a = byId[id]; if (a) g.appendChild(el(ns, 'circle', { cx: a[1], cy: a[2], r: 5, 'class': 'anchor ' + name })); }); });
    var occ = svg.querySelector('g[data-layer="occlusion"]'); var all = svg.querySelector('g[data-layer="anchors"]');
    fr.a.forEach(function (a) {
      var ring = el(ns, 'circle', { cx: a[1], cy: a[2], r: 8, 'class': a[3] ? 'occ-visible' : 'occ-hidden' }); var t = el(ns, 'title'); t.textContent = a[0] + ' · ' + a[5] + (a[4] !== null ? ' · z=' + a[4] : '') + (a[3] ? '' : ' · 不可见'); ring.appendChild(t); occ.appendChild(ring);
      all.appendChild(el(ns, 'path', { d: 'M' + (a[1] - 4) + ' ' + a[2] + 'L' + (a[1] + 4) + ' ' + a[2] + 'M' + a[1] + ' ' + (a[2] - 4) + 'L' + a[1] + ' ' + (a[2] + 4), 'class': 'anchor-cross', fill: 'none' }));
      var label = el(ns, 'text', { x: a[1] + 9, y: a[2] - 8, 'class': 'anchor-label' }); label.textContent = a[0]; all.appendChild(label);
    });
  }
  document.addEventListener('click', function (e) {
    var target = e.target && e.target.closest ? e.target.closest('[data-frame]') : null; if (!target) return;
    var card = target.closest('.case-card'); if (!card) return; e.preventDefault(); showFrame(card, Number(target.getAttribute('data-frame')));
  });
  var toggles = document.querySelectorAll('.layer-toggles input[type="checkbox"]');
  for (var t = 0; t < toggles.length; t++) toggles[t].addEventListener('change', function () {
    var svg = this.closest('.inspector').querySelector('svg.overlay'); if (!svg) return;
    if (this.value === 'all') { svg.style.display = this.checked ? '' : 'none'; return; }
    var g = svg.querySelector('g[data-layer="' + this.value + '"]'); if (g) g.style.display = this.checked ? '' : 'none';
  });
  // 打开页面就定位到首个失败帧（没有失败 = 第 0 帧）
  var cards2 = document.querySelectorAll('.case-card');
  for (var c = 0; c < cards2.length; c++) { var first = cards2[c].querySelector('.moment.is-failed') || cards2[c].querySelector('.frame-index a[data-frame]'); if (first) showFrame(cards2[c], Number(first.getAttribute('data-frame'))); }

  function markUnplayable(item, reason) {
    var status = item.querySelector('.clip-status'); var video = item.querySelector('video');
    if (status) { var why = status.querySelector('.clip-reason'); if (why) why.textContent = '：' + reason; status.hidden = false; }
    if (video) { try { video.pause(); } catch (e) {} video.hidden = true; video.removeAttribute('src'); video.load(); }
    item.classList.add('is-unplayable');
  }
  var items = document.querySelectorAll('.clip[data-video-id]');
  for (var q = 0; q < items.length; q++) {
    (function (item) {
      var video = item.querySelector('video'); if (!video) return;
      var mime = video.getAttribute('data-mime');
      if (mime && video.canPlayType && video.canPlayType(mime) === '') { markUnplayable(item, '浏览器不支持 ' + mime); return; }
      video.addEventListener('error', function () { markUnplayable(item, video.error ? '媒体错误 code ' + video.error.code : '文件读不出'); });
      var fps = Number(video.getAttribute('data-fps')) || 60;
      item.__fps = fps;
    })(items[q]);
  }
  var tools = document.querySelectorAll('.clip-tools [data-act]');
  for (var w = 0; w < tools.length; w++) tools[w].addEventListener('click', function () {
    var id = this.getAttribute('data-video'); var video = document.getElementById(id); if (!video) return;
    var act = this.getAttribute('data-act');
    if (act === 'play') { video.playbackRate = Number(this.getAttribute('data-rate')) || 1; video.play(); return; }
    video.pause();
    if (act === 'step') { var dir = Number(this.getAttribute('data-dir')) || 1; var at = (video.currentTime || 0) + dir / (Number(video.getAttribute('data-fps')) || 60); video.currentTime = Math.max(0, at); return; }
    if (act === 'jump-fail') { video.currentTime = Number(this.getAttribute('data-at')) || 0; }
  });
})();`;

function renderReportPage(model: ReportModel): string {
  const { manifest, summary, views, coverage } = model;
  const counts = summary.totals.byVerdict;
  const byClass = summary.totals.byClassification;
  const byStage = summary.totals.byStage;
  const reviewCounts = { signed: 0, pending: 0, notReviewable: 0 };
  for (const v of views) {
    if (v.reviewState === 'pending') reviewCounts.pending += 1;
    else if (v.reviewState === 'not-reviewable') reviewCounts.notReviewable += 1;
    else reviewCounts.signed += 1;
  }
  const filterValues: Readonly<Record<CaseFilterKey, readonly string[]>> = {
    subject: uniq(views.map((v) => v.dataset.subject)),
    species: coverage.byDimension.kinds,
    design: coverage.byDimension.designs,
    action: coverage.byDimension.actions,
    facing: coverage.byDimension.facings,
    mode: coverage.byDimension.modes,
    verdict: VERDICT_FILTER_VALUES.filter((x) => counts[x] > 0),
    class: CLASS_FILTER_VALUES.filter((c) => byClass[c] > 0),
  };
  const filterBar = CASE_FILTERS.map((f) => `<label>${escapeHtml(f.label)}<select id="filter-${f.key}" data-filter="${f.key}">${filterValues[f.key].length === 0 ? '' : `<option value="">全部</option>`}${optionList(filterValues[f.key])}</select></label>`).join('');
  const coverageRows = coverage.subjects
    .map((s) => {
      const totals: Record<Verdict, number> = { PASS: 0, FAIL: 0, BLOCKED: 0, NA: 0 };
      for (const cell of s.present) for (const k of Object.keys(totals) as Verdict[]) totals[k] += cell.byVerdict[k];
      return `<tr><td>${escapeHtml(s.subject)}</td><td>${escapeHtml(s.kind)}</td><td>${s.covered}</td><td>${totals.PASS} / ${totals.FAIL} / ${totals.BLOCKED} / ${totals.NA}</td><td>${s.uncovered.length === 0 ? '<span class="ok">无</span>' : `<ul class="uncovered">${s.uncovered.map((u) => `<li>${escapeHtml(u.geometry)} · ${escapeHtml(u.action)} · ${escapeHtml(u.facing)} · ${escapeHtml(u.mode)}</li>`).join('')}</ul>`}</td></tr>`;
    })
    .join('');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="referrer" content="no-referrer" />
<title>动态视觉验收报告 ${escapeHtml(manifest.runId)}</title>
<style>${REPORT_CSS}</style>
</head>
<body>
<h1>动态视觉验收报告 <small>${escapeHtml(manifest.runId)}</small></h1>
<p class="meta">协议 ${escapeHtml(manifest.protocolVersion)} · 策略 ${escapeHtml(manifest.policyVersion)} · 采集 ${escapeHtml(manifest.generatedAt)} · 视图 ${escapeHtml(model.generatedAt)}${manifest.head ? ` · head ${escapeHtml(manifest.head)}` : ''}${manifest.baseline ? ` · baseline ${escapeHtml(manifest.baseline)}` : ''}${manifest.workspaceFingerprint ? ` · workspace ${escapeHtml(manifest.workspaceFingerprint.slice(0, 12))}…` : ''}${manifest.inputFingerprint ? ` · input ${escapeHtml(manifest.inputFingerprint.slice(0, 12))}…` : ''}${manifest.owner ? ` · owner ${escapeHtml(manifest.owner)}` : ''}${manifest.machine ? ` · machine ${escapeHtml(manifest.machine)}` : ''}${manifest.environmentClass ? ` · env ${escapeHtml(manifest.environmentClass)}` : ''}</p>
<div class="summary">
  <span class="stat">case：${views.length}</span>
  <span class="stat">帧：${summary.totals.frames}</span>
  <span class="stat">产物：${summary.totals.artifacts}（${bytesText(summary.totals.artifactBytes)}）</span>
  ${badge('PASS', `PASS ${counts.PASS}`)}${badge('FAIL', `FAIL ${counts.FAIL}`)}${badge('BLOCKED', `BLOCKED ${counts.BLOCKED}`)}${badge('NA', `NA ${counts.NA}`)}
  <span class="stat">审阅状态：<strong>${escapeHtml(summary.reviewStatus)}</strong>（已签 ${reviewCounts.signed} · 待审 ${reviewCounts.pending} · 签不了 PASS ${reviewCounts.notReviewable}）</span>
</div>
${byStage ? `<p class="meta stages-summary" title="PASS / FAIL / BLOCKED / NA">分阶段：${STAGE_NAMES.map((name) => `<span class="stat">${escapeHtml(STAGE_LABELS[name])} ${byStage[name].PASS} / ${byStage[name].FAIL} / ${byStage[name].BLOCKED} / ${byStage[name].NA}</span>`).join(' ')}</p>` : ''}
${model.problems.length > 0 ? `<div class="banner banner-bad" role="alert"><strong>证据不符：${model.problems.length} 处原始产物和 manifest 对不上。这一趟不能审阅、派生产物未登记。</strong>${listHtml(model.problems)}</div>` : ''}
${views.some((v) => v.offline) ? '<div class="banner banner-warn">这是没有产物目录的内存视图：没有帧、录像和联系表。带证据的完整报告由 buildReportView(rootDir) 生成。</div>' : ''}
<div class="filters" role="group" aria-label="筛选">
  ${filterBar}
  <button type="button" data-filter-reset>全部显示</button>
  <button type="button" data-filter-verdict="FAIL">只看 FAIL</button>
  <button type="button" data-filter-verdict="BLOCKED">只看 BLOCKED</button>
  <span id="filter-count" class="muted"></span>
</div>
<section class="coverage">
  <h2>覆盖面：列出没覆盖到的组合，不只给通过率</h2>
  <p class="muted">每个主体的「应该有」= 它的款式 × 动作 × 同类别出现过的方向 × 采样模式；这一趟共 ${coverage.uncoveredTotal} 个组合没有任何 case。</p>
  <table><thead><tr><th>主体</th><th>类别</th><th>已覆盖组合</th><th>PASS / FAIL / BLOCKED / NA</th><th>未覆盖（款式 · 动作 · 方向 · 模式）</th></tr></thead><tbody>${coverageRows}</tbody></table>
  ${coverage.missingExpected.length > 0 ? `<p class="banner banner-warn">声明的期望矩阵里缺：${coverage.missingExpected.map((u) => `${escapeHtml(u.subject)} / ${escapeHtml(u.geometry)} / ${escapeHtml(u.action)} / ${escapeHtml(u.facing)} / ${escapeHtml(u.mode)}`).join('；')}</p>` : ''}
</section>
<section class="queue">
  <h2>审阅队列：失败优先，按主体 / 动作 / 方向排序</h2>
  ${renderReviewQueue(views)}
</section>
<main id="cases">
${views.map((v) => renderCaseCard(v)).join('\n')}
</main>
<script>${REPORT_SCRIPT}</script>
</body>
</html>`;
}
