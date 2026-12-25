/**
 * 60 号 §3 的 Lab / scene adapter 合同：把 ScenarioAdapter 的样板代码收进基类，业务 adapter（pet / worldTrace / human /
 * garment / door / bus）只写 setup / step / observe 本身。
 *
 * 基类替业务 adapter 做的事：
 * - 能力声明、ctx / signal / testCase 的保存与释放；
 * - 帧号自动递增、时间只来自 ctx.clock（runner 在连续模式每步先 advance，并要求 sample.tMs === clock.tMs）；
 *   没有 ctx（脱离 runner 单独调用）时用实例自己的累计时间，不读 Date.now；
 * - emit(event) 先攒着，observe() 时一次性写进 FrameSample.events；
 * - note() 转给 ctx.note（没有 ctx 时留在实例里，notes 可读）；
 * - captureFrame / beginClip / endClip 经 ctx.capture 落盘（没有画面通道返回 null，不伪造产物）；
 * - rng 只能来自 ctx（由 seed 播种）：没有 ctx 时报错，绝不退回 Math.random。
 *
 * 钩子必须写成类方法（method），不要写成箭头函数属性：基类在构造时按原型上有没有 seekPhase / stepFrame 决定
 * 是否向 runner 声明 seek / step（场景 adapter 没写 seekPhase 就不会被当成固定相位可用）。
 * 可选钩子（Lab 的 stepFrame、Scene 的 seekPhase、resetCase / disposeCase）在基类里有可选声明，业务 adapter 覆盖时要写 override。
 */
import { frameArtifactId } from '../capture/frames.js';
import type {
  AdapterCapabilities,
  AdapterMode,
  ArtifactEntry,
  CaseDef,
  ClipData,
  FixedClock,
  FrameCaptureRequest,
  FrameSample,
  RunContext,
  ScenarioAdapter,
} from '../core/types.js';

export type FrameBody = Omit<FrameSample, 'frame' | 'tMs' | 'events' | 'artifactId'> & {
  /** 不填 = 当前时钟（连续模式必须是它） */
  tMs?: number;
  /** 也可以在这里给事件，和 emit() 的一样进 events */
  events?: readonly string[];
};

export interface AdapterBaseOptions {
  id: string;
  version: string;
  capabilities: AdapterCapabilities;
  mode?: AdapterMode;
}

/** 原型链上（基类以下）有没有某个钩子方法 */
function hasHookBelow(instance: object, name: string): boolean {
  let proto = Object.getPrototypeOf(instance) as object | null;
  while (proto && proto !== ScenarioAdapterBase.prototype) {
    if (Object.prototype.hasOwnProperty.call(proto, name)) return true;
    proto = Object.getPrototypeOf(proto) as object | null;
  }
  return false;
}

function hookNameError(id: string, what: string): Error {
  return new Error(`Adapter "${id}" runs without a RunContext: ${what} is unavailable (use runDynamicVisualCase or pass ctx to setup)`);
}

export abstract class ScenarioAdapterBase implements ScenarioAdapter {
  readonly id: string;
  readonly version: string;
  readonly capabilities: AdapterCapabilities;
  readonly mode?: AdapterMode;
  seek?: (phase: number) => Promise<void>;
  step?: (dtMs: number) => Promise<void>;

  protected testCase: CaseDef | null = null;
  protected actionId = '';
  protected signal: AbortSignal | null = null;
  protected runCtx: RunContext | null = null;
  private readonly ownNotes: string[] = [];
  private readonly pendingEvents: string[] = [];
  private readonly ownArtifacts: ArtifactEntry[] = [];
  private lastArtifact: ArtifactEntry | null = null;
  private observedFrames = 0;
  private ownMs = 0;

  constructor(opts: AdapterBaseOptions) {
    if (!opts.id || !opts.version) throw new Error('Adapter needs a non-empty id and version');
    if (!opts.capabilities) throw new Error(`Adapter "${opts.id}" needs capabilities`);
    this.id = opts.id;
    this.version = opts.version;
    this.capabilities = opts.capabilities;
    this.mode = opts.mode;
    // 只在业务 adapter 真的写了钩子时才向 runner 声明 seek / step
    if (hasHookBelow(this, 'seekPhase')) this.seek = (phase: number) => Promise.resolve(this.seekPhase!(phase));
    if (hasHookBelow(this, 'stepFrame')) this.step = (dtMs: number) => this.stepWithTime(dtMs);
  }

  /**
   * 连续模式的一步：有 ctx 时时间是 runner 的固定时钟（runner 在 step 之前 advance），这里不重复推进；
   * 没有 ctx（脱离 runner）时推进实例自己的时间，让 nowMs / tMs 仍然是「按 step 累计」的真实值。
   */
  private stepWithTime(dtMs: number): Promise<void> {
    if (!this.runCtx) this.advanceTime(dtMs);
    return Promise.resolve(this.stepFrame!(dtMs));
  }

  // ---- 运行期上下文 ----

  /** runner 交给 setup 的上下文；脱离 runner 时没有 */
  get ctx(): RunContext | undefined {
    return this.runCtx ?? undefined;
  }

  /** case 的 parameters（场景契约：connections / bounds / expectedEvents……） */
  get params(): Record<string, unknown> {
    return this.testCase?.parameters ?? {};
  }

  /** 固定时钟：只来自 ctx；没有 ctx 时 undefined（nowMs 用实例时间） */
  get clock(): FixedClock | undefined {
    return this.runCtx?.clock;
  }

  /** 当前时刻（毫秒）：有 ctx 就是 ctx.clock.tMs，否则是本实例按 step 累计的时间 */
  get nowMs(): number {
    return this.runCtx ? this.runCtx.clock.tMs : this.ownMs;
  }

  /** 下一次 observe() 会得到的帧号 */
  get nextFrame(): number {
    return this.observedFrames;
  }

  get hasCapture(): boolean {
    return this.runCtx?.capture !== undefined;
  }

  /** 到目前为止经本 adapter 落盘的产物（runner 的包装层也会记一份） */
  get artifacts(): readonly ArtifactEntry[] {
    return this.ownArtifacts;
  }

  /** 没有画面的帧在报告里的 artifactId：明确写出「没有图」，不冒充 frame:<n> */
  artifactIdForFrame(frame: number): string {
    return this.lastArtifact?.frame === frame ? this.lastArtifact.id : `none:${frameArtifactId(frame)}`;
  }

  /** 由 seed 播种的随机数（0 ≤ r < 1）：只能来自 ctx，没有就报错——不退回 Math.random */
  random(): number {
    if (!this.runCtx) throw hookNameError(this.id, 'ctx.rng');
    return this.runCtx.rng();
  }

  /** 记进 manifest 的人话备注，不参与判定 */
  note(message: string): void {
    if (this.runCtx) this.runCtx.note(message);
    else this.ownNotes.push(message);
  }

  get notes(): readonly string[] {
    return this.runCtx ? [] : this.ownNotes;
  }

  /** 记一个这一帧的事件（start / stop / turn:<dir> / footstep……），observe() 时写进 FrameSample.events */
  emit(...events: string[]): void {
    for (const e of events) {
      if (typeof e !== 'string' || e.length === 0) throw new Error(`Adapter "${this.id}" emitted an empty event name`);
      this.pendingEvents.push(e);
    }
  }

  /** 推进时间：有 ctx 就推进 runner 的固定时钟，否则推进实例时间。连续模式的 step() 由基类自动调用它 */
  protected advanceTime(ms: number): void {
    if (this.runCtx) this.runCtx.clock.advance(ms);
    else {
      if (!Number.isFinite(ms) || ms < 0) throw new Error(`Cannot advance adapter time by ${String(ms)}ms`);
      this.ownMs += ms;
    }
  }

  // ---- 画面通道 ----

  /**
   * 把这一帧的截图经 ctx.capture 落盘（整帧永远保存，detail 为可选的局部放大）。
   * 帧号 / 时刻用即将 observe 的那一帧，runner 据此核对 artifactId 和几何来自同一次渲染。
   * 没有画面通道返回 null：D12 会 BLOCKED，这是设计。
   */
  captureFrame(
    png: Uint8Array,
    width: number,
    height: number,
    opts: Omit<FrameCaptureRequest, 'frame' | 'tMs' | 'png' | 'width' | 'height'> = {},
  ): ArtifactEntry | null {
    const capture = this.runCtx?.capture;
    if (!capture) return null;
    const entry = capture.saveFrame({ ...opts, frame: this.nextFrame, tMs: this.nowMs, png, width, height });
    this.lastArtifact = entry;
    this.ownArtifacts.push(entry);
    return entry;
  }

  beginClip(clipId: string, meta?: Record<string, unknown>): void {
    this.runCtx?.capture?.beginClip(clipId, meta);
  }

  endClip(clipId: string, clip: ClipData): ArtifactEntry | null {
    const capture = this.runCtx?.capture;
    if (!capture) return null;
    const entry = capture.endClip(clipId, clip);
    this.ownArtifacts.push(entry);
    return entry;
  }

  // ---- ScenarioAdapter 协议：样板在这里，业务逻辑在下面的钩子里 ----

  async setup(testCase: CaseDef, signal: AbortSignal, ctx?: RunContext): Promise<void> {
    this.testCase = testCase;
    this.signal = signal;
    this.runCtx = ctx ?? null;
    this.pendingEvents.length = 0;
    this.ownArtifacts.length = 0;
    this.lastArtifact = null;
    this.observedFrames = 0;
    this.ownMs = 0;
    this.actionId = '';
    // 钩子如果写成了实例属性（构造时还看不到），这里补声明；runner 在 setup 前已经按 seek / step 决定了采样模式，
    // 所以想被当成固定相位可用，钩子仍必须是方法
    if (!this.seek && typeof this.seekPhase === 'function') this.seek = (phase: number) => Promise.resolve(this.seekPhase!(phase));
    if (!this.step && typeof this.stepFrame === 'function') this.step = (dtMs: number) => this.stepWithTime(dtMs);
    await this.setupCase();
  }

  async start(actionId: string): Promise<void> {
    this.actionId = actionId;
    this.pendingEvents.length = 0;
    await this.startAction(actionId);
  }

  async observe(): Promise<FrameSample> {
    const frame = this.observedFrames;
    const body = await this.observeFrame();
    const events = [...(body.events ?? []), ...this.pendingEvents];
    this.pendingEvents.length = 0;
    this.observedFrames = frame + 1;
    const sample: FrameSample = {
      ...body,
      frame,
      tMs: body.tMs ?? this.nowMs,
      events,
      artifactId: this.artifactIdForFrame(frame),
    };
    return sample;
  }

  async reset(): Promise<void> {
    if (this.testCase === null) return;
    await this.resetCase?.();
  }

  async dispose(): Promise<void> {
    try {
      await this.disposeCase?.();
    } finally {
      this.runCtx = null;
      this.signal = null;
      this.testCase = null;
      this.pendingEvents.length = 0;
    }
  }

  // ---- 业务 adapter 只写这些 ----

  protected abstract setupCase(): Promise<void> | void;
  protected abstract startAction(actionId: string): Promise<void> | void;
  /** 这一帧的观察：anchors / root / trace / state……；frame / tMs / events / artifactId 由基类填 */
  protected abstract observeFrame(): Promise<FrameBody> | FrameBody;
  protected seekPhase?(phase: number): Promise<void> | void;
  protected stepFrame?(dtMs: number): Promise<void> | void;
  protected resetCase?(): Promise<void> | void;
  protected disposeCase?(): Promise<void> | void;
}

/**
 * Lab 模式（动作实验室：按固定相位大量采样）。必须有 seekPhase；stepFrame 可选（也支持连续）。
 * 声明了 capabilities.modes 的 adapter 必须把 'lab' 列进去。
 */
export abstract class LabAdapterBase extends ScenarioAdapterBase {
  constructor(opts: Omit<AdapterBaseOptions, 'mode'>) {
    super({ ...opts, mode: 'lab' });
    if (opts.capabilities.modes && !opts.capabilities.modes.includes('lab')) {
      throw new Error(`Lab adapter "${opts.id}" declares capabilities.modes without 'lab'`);
    }
  }

  protected abstract override seekPhase(phase: number): Promise<void> | void;
}

/**
 * Scene 模式（真实 UI 走路径、碰物件、过时间）。必须有 stepFrame；seekPhase 可选。
 * 声明了 capabilities.modes 的 adapter 必须把 'scene' 列进去。
 */
export abstract class SceneAdapterBase extends ScenarioAdapterBase {
  constructor(opts: Omit<AdapterBaseOptions, 'mode'>) {
    super({ ...opts, mode: 'scene' });
    if (opts.capabilities.modes && !opts.capabilities.modes.includes('scene')) {
      throw new Error(`Scene adapter "${opts.id}" declares capabilities.modes without 'scene'`);
    }
  }

  protected abstract override stepFrame(dtMs: number): Promise<void> | void;
}
