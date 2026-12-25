/**
 * 60 号 §3 的稳定协议（60.2.0）。60.1.0 → 60.2.0 的变化（都向后兼容：老 adapter 不改也能编译）：
 * - `setup` 多了第 3 个参数 RunContext（case 标识、产物目录、固定时钟、种子随机数、画面通道）；
 * - CaptureSink：帧和连续录像的落盘口，核心只认这个接口；
 * - Timeline 多了采样模式 / 帧率 / 慢放倍率，FrameSample 多了帧时序，ReviewRecord 多了看过的倍率。
 * 语义和校验不得省略：缺必要能力 = BLOCKED，不允许 undefined → 0 或默认 PASS。
 */
export const PROTOCOL_VERSION = '60.2.0';
export const POLICY_VERSION = '60.2.0';

/** 实际视觉审阅那一项断言的 id：没有它的 PASS，case 的最终结论不可能是 PASS */
export const VISUAL_REVIEW_ASSERTION_ID = 'D12_VisualReviewCheck';

/** 执行模式：lab = 在动作实验室里按固定相位大量采样；scene = 用真实 UI 走路径、碰物件、过时间 */
export type AdapterMode = 'lab' | 'scene';

export type Space = 'svg' | 'world' | 'css-px' | 'device-px';

export const VALID_SPACES: readonly Space[] = ['svg', 'world', 'css-px', 'device-px'];

export type SubjectKind = 'human' | 'animal' | 'entity' | 'environment' | string;

export type Facing = 'up' | 'down' | 'left' | 'right';

export type Verdict = 'PASS' | 'FAIL' | 'BLOCKED' | 'NA';

export type TimelineKind = 'cycle' | 'transition' | 'path' | 'timed';

export interface Point {
  x: number;
  y: number;
  space: Space;
}

export interface Subject {
  kind: SubjectKind;
  id: string;
  profile?: string;
  geometryKey: string;
  tags?: readonly string[];
}

export interface ViewCrop {
  x: number;
  y: number;
  width: number;
  height: number;
  space: Space;
}

export interface View {
  id: string;
  facing?: Facing;
  rotationDeg?: number;
  zoom: number;
  sceneId?: string;
  crop?: ViewCrop;
  dpr?: number;
}

export interface Timeline {
  kind: TimelineKind;
  phases?: number;
  cycles?: number;
  durationMs?: number;
  /** 必须观察到的事件（开始、接触、提交、取消、完成、恢复……按适用）：缺任何一个 = FAIL */
  events?: readonly string[];
  minFrames: number;
  seamCheck?: boolean;
  /** 采样模式：fixed-phase = 按固定相位逐个 seek（不是连续状态）；continuous = 真实连续采集。不传时由 runner 按 kind 推断 */
  sampleMode?: 'fixed-phase' | 'continuous';
  /** 连续采集的标称帧率（默认 60；能力不足可用 30，但必须如实记录在 manifest 里） */
  frameRate?: number;
  /** 连续循环必须交出的真实录像倍率（默认 [1]；60 号 §4 要求 1× 与 0.25× 实际观看） */
  speeds?: readonly number[];
}

export interface CaseDef {
  id: string;
  subject: Subject;
  actionId: string;
  view: View;
  timeline: Timeline;
  seed: number;
  adapterId: string;
  dependencies: readonly string[];
  assertionIds: readonly string[];
  parameters: Record<string, unknown>;
}

export interface Anchor {
  id: string;
  p: Point;
  ownerId: string;
  visible: boolean;
  zIndex?: number;
  meta?: Record<string, unknown>;
}

export interface FrameSample {
  frame: number;
  tMs: number;
  phase?: number;
  cycle?: number;
  renderSeq?: number;
  events: readonly string[];
  anchors: readonly Anchor[];
  root?: Point;
  trace?: readonly Point[];
  plannedTrace?: readonly Point[];
  state: Record<string, unknown>;
  artifactId: string;
  /** 连续采集的帧时序：计划时间、实际到达时间、这一帧之前丢掉的帧数、是否和上一帧同一次渲染提交（固定相位模式不填） */
  timing?: { scheduledMs: number; actualMs: number; droppedBefore: number; duplicate?: boolean };
}

/** 通用测量输入的结果（probes/* 的输出；断言从这里取数，不自己解析 DOM） */
export interface ProbeResult {
  id: string;
  verdict: Verdict;
  metric?: string;
  actual?: number;
  limit?: number;
  unit?: string;
  reason?: string;
  /** 这一项结论落在哪几帧（没有具体帧的测量输入不填） */
  frameIds?: readonly number[];
}

export interface AssertionResult {
  id: string;
  verdict: Verdict;
  metric?: string;
  actual?: number;
  limit?: number;
  unit?: string;
  frameIds: readonly number[];
  reason?: string;
  naReason?: string;
}

export interface AdapterCapabilities {
  supportedKinds: readonly SubjectKind[];
  supportedActions: readonly string[];
  /** 支持的真实朝向：case 要了没声明的朝向 = BLOCKED（不能用镜像图冒充另一面） */
  supportedFacings?: readonly Facing[];
  supportedTimelines: readonly TimelineKind[];
  /** 这个 adapter 真能提供的测量输入；case 的断言需要而这里没声明的 = BLOCKED */
  probes: readonly string[];
  /** 支持的执行模式（不传 = 两种都行） */
  modes?: readonly AdapterMode[];
}

export interface ScenarioAdapter {
  readonly id: string;
  readonly version: string;
  readonly capabilities: AdapterCapabilities;
  /** 这个 adapter 跑在哪一种模式（不传 = 由宿主决定） */
  readonly mode?: AdapterMode;
  /**
   * 准备稳定状态。ctx 是 60.2.0 加的第三个参数：固定时钟、种子随机数、产物目录、画面通道都在里面——
   * adapter 一律用 ctx.clock / ctx.rng，不读 Date.now / Math.random；画面经 ctx.capture 落盘。
   */
  setup(testCase: CaseDef, signal: AbortSignal, ctx?: RunContext): Promise<void>;
  start(actionId: string): Promise<void>;
  seek?(phase: number): Promise<void>;
  step?(dtMs: number): Promise<void>;
  observe(): Promise<FrameSample>;
  reset(): Promise<void>;
  dispose(): Promise<void>;
}

export interface ArtifactEntry {
  id: string;
  kind: 'frame' | 'frame-detail' | 'video' | 'contact-sheet' | 'trajectory' | 'metrics' | 'frame-timing';
  path: string;
  sizeBytes: number;
  sha256: string;
  /** 这一件属于哪一帧 / 哪一段录像（按种类填） */
  frame?: number;
  clipId?: string;
  tMs?: number;
  mime?: string;
  width?: number;
  height?: number;
  /** 录像的实际帧率和播放倍率（1 = 原速；0.25 = 四分之一速） */
  fps?: number;
  speed?: number;
  /** 画面类产物带的截图变换（帧和局部裁剪填）：设备像素比、渲染序号、整帧截的是页面哪一块 */
  dpr?: number;
  renderSeq?: number;
  viewport?: ClipRect;
  /** 局部裁剪的框、倍率和用途标签（只有 frame-detail 填） */
  detailRect?: ClipRect;
  scale?: number;
  label?: string;
}

/** 裁剪框：坐标单位由 space 决定。裁剪和 overlay 都是证据的派生物，整帧原图永远保留 */
export interface ClipRect {
  x: number;
  y: number;
  width: number;
  height: number;
  space: Space;
}

/** 采集一帧：整帧原图（浏览器真实渲染的截图）+ 可选的局部无损放大（从同一张图上裁，不另截、不靠放大窗口） */
export interface FrameCaptureRequest {
  frame: number;
  tMs: number;
  phase?: number;
  cycle?: number;
  renderSeq?: number;
  png: Uint8Array;
  /** 整帧在截图坐标系里的 CSS px 尺寸 */
  width: number;
  height: number;
  /** 整帧截的是页面的哪一块（CSS px；不传 = 整个视口） */
  viewport?: ClipRect;
  /** 同一张原图上的局部放大（2× / 3×），标明倍率和用途 */
  detail?: { rect: ClipRect; png: Uint8Array; scale: number; label?: string };
}

export interface ClipFrameTiming {
  /** 这一帧实际到达的时刻（录制时钟，毫秒） */
  tMs: number;
  /** 按标称帧率它本该到达的时刻 */
  scheduledMs: number;
  seq?: number;
}

/** 结束一段连续录像时交给 CaptureSink 的真实录像（浏览器实际渲染的编码视频，不是静态帧拼的） */
export interface ClipData {
  bytes: Uint8Array;
  mime: 'video/webm' | 'video/mp4';
  frames: readonly ClipFrameTiming[];
  /** 实际帧率（标称 60，能力不足 30，如实记录） */
  nominalFps: number;
  /** 播放倍率：1 = 原速；0.25 = 同一份真实录像的四分之一速 */
  speed: number;
  startedAtMs: number;
  endedAtMs: number;
}

/** 画面落盘口：Node 内存实现（单测）、Node 文件实现、Playwright 实现都走这一个接口 */
export interface CaptureSink {
  readonly dpr: number;
  saveFrame(req: FrameCaptureRequest): ArtifactEntry;
  beginClip(clipId: string, meta?: Record<string, unknown>): void;
  endClip(clipId: string, clip: ClipData): ArtifactEntry;
}

/** 固定步长的确定性时钟：adapter 取「现在」只用它 */
export interface FixedClock {
  readonly tMs: number;
  readonly tick: number;
  advance(ms: number): void;
}

/** runner 交给 adapter 的这一趟上下文 */
export interface RunContext {
  readonly caseKey: string;
  readonly caseHash: string;
  /** 这一个 case 的产物目录（绝对路径，调用方建好；只往里写相对路径） */
  readonly outDir: string;
  readonly clock: FixedClock;
  /** 由 CaseDef.seed 播种的确定性随机数（0 ≤ r < 1） */
  readonly rng: () => number;
  /** 没有画面通道（纯 Node 的单测）时没有它：不存帧，视觉审阅一律 BLOCKED */
  readonly capture?: CaptureSink;
  /** 记进 manifest 的人话备注，不参与判定 */
  note(message: string): void;
  readonly signal: AbortSignal;
}

export interface ReviewRecord {
  reviewer: string;
  reviewedAt: string;
  verdict: Exclude<Verdict, 'NA'>;
  observedFrames: readonly number[];
  observedClips: readonly string[];
  defectFrames?: readonly number[];
  notes?: string;
  inputFingerprint?: string;
  /** 实际看过的录像倍率（连续循环的 case 必须 1 和 Timeline.speeds 里的每一个都看过） */
  observedSpeeds?: readonly number[];
  /** 审阅者是谁：人，或有视觉能力的 Agent（程序只核记录完整和绑定，证明不了主观判断） */
  reviewerKind?: 'human' | 'vision-agent';
  /** 这份审阅绑定的是哪一次运行：换了提交 / 工作区 / 输入指纹 / 协议，旧审阅不能当新代码的签收 */
  binding?: { head?: string; workspaceFingerprint?: string; inputFingerprint?: string; protocolVersion: string; policyVersion: string };
}

export interface CaseRunReport {
  caseKey: string;
  caseHash: string;
  caseDef: CaseDef;
  adapterId: string;
  adapterVersion: string;
  frames: readonly FrameSample[];
  assertions: readonly AssertionResult[];
  artifacts: readonly ArtifactEntry[];
  review?: ReviewRecord;
  autoVerdict: Verdict;
  finalVerdict: Verdict;
  blockedReason?: string;
  durationMs: number;
  /** 实际用的采样模式（固定相位不是连续状态，报告里要分清） */
  sampleMode?: 'fixed-phase' | 'continuous';
  /** 连续采样的帧时序汇总：掉帧 / 重复帧如实记录，不删帧、不补帧 */
  frameTiming?: FrameTimingSummary;
  /** adapter 经 ctx.note 记下的备注（随报告保存，不参与判定） */
  notes?: readonly string[];
}

/** 连续采样的帧时序汇总（runner 填；录像能力不足时有效帧率低于标称，manifest 必须如实记录） */
export interface FrameTimingSummary {
  nominalFrameRate: 60 | 30;
  frameIntervalMs: number;
  scheduledFrames: number;
  recordedFrames: number;
  /** 所有帧的 droppedBefore 之和 */
  droppedFrameCount: number;
  /** droppedBefore > 0 的帧号 */
  droppedFrames: readonly number[];
  /** 与上一帧 renderSeq 相同的帧号 */
  duplicateFrames: readonly number[];
  /** 有效帧率 = 不同渲染提交数 / 实际时长（秒） */
  effectiveFrameRate?: number;
}

export interface ReviewManifest {
  protocolVersion: string;
  policyVersion: string;
  runId: string;
  owner?: string;
  machine?: string;
  baseline?: string;
  head?: string;
  workspaceFingerprint?: string;
  inputFingerprint?: string;
  environmentClass?: string;
  generatedAt: string;
  cases: readonly CaseRunReport[];
  /** 自动采集与判定全过、只是还没人实际看：reviewPending；全部签收：complete；有失败：failed */
  reviewStatus?: 'reviewPending' | 'partial' | 'complete' | 'failed';
}

export interface AssertionContext {
  testCase: CaseDef;
  samples: readonly FrameSample[];
  review?: ReviewRecord;
  artifacts?: readonly ArtifactEntry[];
  /** 这一趟的输入指纹；审阅记录的 inputFingerprint 必须与之一致（runner 给） */
  inputFingerprint?: string;
}

export type AssertionFn = (ctx: AssertionContext) => AssertionResult;
