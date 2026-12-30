/**
 * Pixi 2.5D 阶段一：Motion Lab `/lab/` 专用 Pixi 舞台（单共享 Application / WebGL 上下文 + 共享纹理集 + 分段计时）。
 *
 * 硬契约：
 * - 全局共享单一 `PIXI.Application` / 单一 WebGL 上下文（模块级单例 Promise 保证并发初始化也只建一个），
 *   `autoStart: false`、`sharedTicker: false`，严禁 Pixi 自带 ticker 驱动步态；帧渲染由 Lab 现有 draw 流程显式触发；
 * - 只消费 Lab 现有 `ActorMotionController` 的 `ActorGaitState`（经 `gait3dInputFromState` 转给纯 `gait3d`），不新建运动控制器；
 * - 同一外观（`bundleKey`）的 `renderCharacterRigPartSources` 结果与光栅化纹理在所有槽位间共享一份（60 人压测只栅格化一套切片），
 *   纹理由有界 LRU + 引用计数管理（`ActorPixiTextureCache`），rig 销毁绝不销毁共享纹理；
 * - 按锁定细节 #3 把每帧耗时拆为三段计时：`gait3d` 解算耗时、`Pixi.Graphics` 肢体重绘耗时、Pixi `render()` 提交耗时。
 */
import { Application, Container, Ticker, type Texture } from 'pixi.js';
import type { ActorGaitState } from '../../../core/scene/movement/actorMotion';
import {
  applyGait3DWorldLock,
  createGait3DWorldLockState,
  gait3DInputFromState,
  solveGait3D,
  type Gait3DFrame,
  type Gait3DWorldLockState,
} from '../../../core/scene/movement/gait3d';
import type { BodyType } from '../../../core/types';
import type { CharacterRigPartSources } from '../../../renderers/actor/character';
import {
  ActorPixiRig,
  rigTextureKeyForHandItem,
  rigTextureKeyForPalm,
  rigTextureKeyForPart,
  rigTextureKeyForShoe,
  rigTextureKeyForShoeSole,
  sliceViewForFacing,
  type FacingKey,
  type RigSliceKey,
} from './actorPixiRig';
import { ActorPixiTextureCache, textureLogicalSize, type PixiTextureCacheStats } from './actorPixiTextureCache';

export const PIXI_LAB_SCENE_W = 1120;
export const PIXI_LAB_SCENE_H = 460;

export type PixiRenderMode = 'svg' | 'pixi' | 'sideBySide';

interface SharedPixiAppRecord {
  readonly app: Application;
  readonly contextCount: number;
}

let sharedAppPromise: Promise<SharedPixiAppRecord> | null = null;
let createdContextCount = 0;

/** 获取全局共享的唯一 Pixi Application（单 WebGL 上下文；关闭 ticker，由 Lab 循环显式 render） */
export function getSharedPixiApplication(): Promise<SharedPixiAppRecord> {
  if (!sharedAppPromise) {
    sharedAppPromise = (async () => {
      const app = new Application();
      await app.init({
        preference: 'webgl',
        autoStart: false,
        sharedTicker: false,
        antialias: true,
        backgroundAlpha: 0,
        width: PIXI_LAB_SCENE_W,
        height: PIXI_LAB_SCENE_H,
        resolution: Math.min(typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1, 2),
        preserveDrawingBuffer: true,
      });
      createdContextCount += 1;
      app.ticker.stop();
      return { app, contextCount: createdContextCount };
    })().catch((err: unknown) => {
      sharedAppPromise = null;
      throw err;
    });
  }
  return sharedAppPromise;
}

let sharedTextureCache: ActorPixiTextureCache | null = null;
export function getSharedPixiTextureCache(): ActorPixiTextureCache {
  if (!sharedTextureCache) sharedTextureCache = new ActorPixiTextureCache(320);
  return sharedTextureCache;
}

export interface PixiRigBank {
  readonly key: string;
  readonly bundle: CharacterRigPartSources;
  readonly textures: Map<string, Texture>;
  readonly cacheKeys: string[];
}

/** 全局共享的纹理 bank 池（引用计数）：Lab 与实景 Pixi 角色渲染器共用同一批 2× 光栅化纹理，最后一个引用释放时才归还 cache */
const sharedRigBanks = new Map<string, { bank: PixiRigBank; refs: number }>();
const inflightRigBanks = new Map<string, Promise<PixiRigBank>>();

async function buildPixiRigBankRecord(key: string, bundle: CharacterRigPartSources, cache: ActorPixiTextureCache): Promise<PixiRigBank> {
  const textures = new Map<string, Texture>();
  const cacheKeys: string[] = [];
  const load = async (mapKey: string, cacheKey: string, svg: string): Promise<void> => {
    const entry = await cache.acquire(cacheKey, svg);
    cacheKeys.push(cacheKey);
    textures.set(mapKey, entry.texture);
  };
  const releaseKeys = (): void => { for (const ck of cacheKeys) cache.release(ck); };
  try {
    for (const view of ['down', 'up', 'right'] as const) {
      const sl = bundle.slices[view];
      for (const pk of Object.keys(sl.parts) as Array<keyof typeof sl.parts>) {
        if (sl.hasContent[pk]) {
          await load(rigTextureKeyForPart(view, pk), `${key}|${view}|part|${pk}`, sl.parts[pk]);
        }
      }
      for (const side of ['left', 'right'] as const) {
        await load(rigTextureKeyForPalm(view, side), `${key}|${view}|palm|${side}`, sl.palms[side].svg);
        await load(rigTextureKeyForShoe(view, side), `${key}|${view}|shoe|${side}`, sl.legs[side].shoeSvg);
        if (sl.legs[side].shoeSoleSvg) {
          await load(rigTextureKeyForShoeSole(view, side), `${key}|${view}|shoe-sole|${side}`, sl.legs[side].shoeSoleSvg!);
        }
        const hi = sl.handItems[side];
        if (hi) await load(rigTextureKeyForHandItem(view, side), `${key}|${view}|hand|${side}`, hi.svg);
      }
    }
    return { key, bundle, textures, cacheKeys };
  } catch (err) {
    releaseKeys();
    throw err;
  }
}

export async function acquirePixiRigBank(key: string, bundle: CharacterRigPartSources): Promise<PixiRigBank> {
  const existing = sharedRigBanks.get(key);
  if (existing) {
    existing.refs += 1;
    return existing.bank;
  }
  let pending = inflightRigBanks.get(key);
  if (!pending) {
    const cache = getSharedPixiTextureCache();
    pending = buildPixiRigBankRecord(key, bundle, cache).then(
      (bank) => { inflightRigBanks.delete(key); return bank; },
      (err: unknown) => { inflightRigBanks.delete(key); throw err; },
    );
    inflightRigBanks.set(key, pending);
  }
  const bank = await pending;
  const current = sharedRigBanks.get(key);
  if (current) {
    current.refs += 1;
    return current.bank;
  }
  sharedRigBanks.set(key, { bank, refs: 1 });
  return bank;
}

export function releasePixiRigBank(bank: PixiRigBank): void {
  const entry = sharedRigBanks.get(bank.key);
  if (!entry || entry.bank !== bank) return;
  entry.refs -= 1;
  if (entry.refs > 0) return;
  sharedRigBanks.delete(bank.key);
  const cache = getSharedPixiTextureCache();
  for (const ck of bank.cacheKeys) cache.release(ck);
}

/** 一个要显示的 Pixi 角色槽位（位置/缩放与 Lab SVG `<g transform>` 同构，脚底锚点 (160,378) 对齐 slotX/slotY） */
export interface PixiSlotSpec {
  readonly bundleKey: string;
  readonly bundle: CharacterRigPartSources;
  readonly bodyType: BodyType;
  readonly slotX: number;
  readonly slotY: number;
  readonly slotScale: number;
}

export interface PixiSlotFrameInput {
  readonly state: ActorGaitState;
  /** `motionOn() ? 1 : REDUCED_MOTION_GAIT_SCALE`，由调用方传入 */
  readonly motionScale: number;
  /** 连续朝向角（度）：0=down、90=right、180=up、-90=left；缺省取 state.facing */
  readonly headingDeg?: number;
  /** 2D 壳片四向选择（Lab 按现有朝向/迟滞给出 down/up/left/right；left 复用 right 切片 + scale.x=-1） */
  readonly sliceFacing: FacingKey;
  readonly armSwingScale?: Readonly<{ left?: number; right?: number }>;
  /** 是否启用世界脚锁（连续播放 true；seek 定点采样 false 用纯函数确定性解算） */
  readonly useWorldLock: boolean;
  readonly visible?: boolean;
  /** 并排对照时覆盖槽位屏幕变换（不重建 rig） */
  readonly slotX?: number;
  readonly slotY?: number;
  readonly slotScale?: number;
}

export interface PixiFrameTimings {
  /** gait3d 解算耗时（ms，含 solveGait3D 与世界脚锁更新） */
  readonly solveMs: number;
  /** Pixi.Graphics 肢体重绘耗时（ms，所有角色累加） */
  readonly graphicsMs: number;
  /** Pixi render() 提交耗时（ms，CPU 侧调用 renderer.render 耗时） */
  readonly renderMs: number;
  /** 三段合计 CPU 耗时（ms） */
  readonly totalMs: number;
}

export interface PixiStageStats {
  readonly slotCount: number;
  readonly rigCount: number;
  readonly banksInStage: number;
  readonly contextCount: number;
  readonly textureCache: PixiTextureCacheStats;
  readonly pixiTickerStarted: boolean;
  readonly sharedTickerStarted: boolean;
  readonly resolution: number;
  readonly rendererLogicalWidth: number;
  readonly rendererLogicalHeight: number;
  readonly sampleTextureLogical: { width: number; height: number; pixelWidth: number; pixelHeight: number; resolution: number } | null;
  readonly lastTimings: PixiFrameTimings;
  readonly lastAirborneCount: number;
  readonly lastGroundedBySlot: ReadonlyArray<{ readonly right: boolean; readonly left: boolean }>;
  /** 自上次 resetWorldLocks 以来，Pixi 实际渲染帧的支撑足端相对触地锚点的最大三维世界漂移（世界单位 u） */
  readonly maxStanceDriftU: number;
}

/**
 * 斜向 2D 壳片朝向迟滞：headingDeg（度，0=down、90=right、±180=up、-90=left）仅在越过四向扇区边界 + 迟滞带后切换，
 * 避免斜向行走临界抖动；四向整值（0/90/180/270）恒等于自身。
 */
export function hystereticSliceFacing(headingDeg: number, prev: FacingKey, hysteresisDeg = 8): FacingKey {
  const h = ((headingDeg % 360) + 360) % 360; // 0..360
  const centers: Record<FacingKey, number> = { down: 0, right: 90, up: 180, left: 270 };
  const circDist = (a: number, b: number): number => Math.abs((((a - b) % 360) + 540) % 360 - 180);
  const prevD = circDist(h, centers[prev]);
  let best: FacingKey = prev;
  let bestD = prevD;
  for (const k of ['down', 'right', 'up', 'left'] as const) {
    const d = circDist(h, centers[k]);
    if (d < bestD - hysteresisDeg) {
      bestD = d;
      best = k;
    }
  }
  return best;
}

export class ActorPixiStage {
  private readonly app: Application;
  private readonly contextCount: number;
  private readonly stageRoot = new Container({ label: 'motion-lab-pixi-root', sortableChildren: false });
  private readonly slotNodes: Container[] = [];
  private readonly rigs: ActorPixiRig[] = [];
  private readonly specs: PixiSlotSpec[] = [];
  private readonly lockStates: Gait3DWorldLockState[] = [];
  private readonly banks = new Map<string, PixiRigBank>();
  private lastUsedWorldLock = false;
  private lastTimings: PixiFrameTimings = { solveMs: 0, graphicsMs: 0, renderMs: 0, totalMs: 0 };
  private lastAirborneCount = 0;
  private lastGroundedBySlot: Array<{ right: boolean; left: boolean }> = [];
  private maxStanceDriftU = 0;
  private stanceTrack: Map<string, { x: number; yUp: number; z: number }> = new Map();
  private mountedCanvasParent: HTMLElement | null = null;
  private canvasVisibleState = true;
  private syncSeq = 0;

  private constructor(app: Application, contextCount: number) {
    this.app = app;
    this.contextCount = contextCount;
  }

  static async create(): Promise<ActorPixiStage> {
    const shared = await getSharedPixiApplication();
    return new ActorPixiStage(shared.app, shared.contextCount);
  }

  /** 将共享 WebGL canvas 挂到指定 DOM 容器（CSS 100%×100%，由外层定位容器对齐 scene viewBox） */
  attachCanvas(parent: HTMLElement): void {
    if (!this.stageRoot.parent) this.app.stage.addChild(this.stageRoot);
    const canvas = this.app.canvas;
    if (canvas.parentElement !== parent) parent.appendChild(canvas);
    this.mountedCanvasParent = parent;
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.display = 'block';
  }

  setCanvasVisible(visible: boolean): void {
    if (this.canvasVisibleState === visible) return;
    this.canvasVisibleState = visible;
    this.app.canvas.style.display = visible ? 'block' : 'none';
    this.stageRoot.visible = visible;
    if (!visible) this.app.renderer.render(this.app.stage); // 清一次残留帧缓冲（透明）
  }

  /** 当前银行内若干纹理的逻辑/像素尺寸自检样本 */
  textureSamples(max = 8): Array<{ key: string; width: number; height: number; pixelWidth: number; pixelHeight: number; resolution: number }> {
    const out: Array<{ key: string; width: number; height: number; pixelWidth: number; pixelHeight: number; resolution: number }> = [];
    for (const bank of this.banks.values()) {
      for (const [mapKey, tex] of bank.textures) {
        if (out.length >= max) return out;
        out.push({ key: mapKey, ...textureLogicalSize(tex) });
      }
    }
    return out;
  }

  /** 对齐槽位数量与共享纹理集（同 bundleKey 共享一份部件源与纹理；换槽重建节点不重建纹理） */
  async syncSpecs(specs: readonly PixiSlotSpec[]): Promise<void> {
    const seq = ++this.syncSeq;
    const neededKeys = new Set(specs.map((s) => s.bundleKey));

    // 先为缺失的 bundleKey 栅格化并建 bank（若期间又有更新 sync，释放本次多余引用）
    const uniqueBundles = new Map<string, CharacterRigPartSources>();
    for (const s of specs) if (!uniqueBundles.has(s.bundleKey)) uniqueBundles.set(s.bundleKey, s.bundle);
    for (const [key, bundle] of uniqueBundles) {
      if (this.banks.has(key)) continue;
      const bank = await acquirePixiRigBank(key, bundle);
      if (seq !== this.syncSeq) {
        releasePixiRigBank(bank);
        continue;
      }
      this.banks.set(key, bank);
    }
    if (seq !== this.syncSeq) return;

    // 清理不再使用的 bank（释放 cache 引用，LRU 保留未引用纹理供切回复用）
    for (const [key, bank] of [...this.banks]) {
      if (!neededKeys.has(key)) {
        releasePixiRigBank(bank);
        this.banks.delete(key);
      }
    }

    for (const r of this.rigs) r.destroy();
    for (const n of this.slotNodes) this.stageRoot.removeChild(n);
    this.rigs.length = 0;
    this.slotNodes.length = 0;
    this.specs.length = 0;
    this.lockStates.length = 0;

    for (const s of specs) {
      const bank = this.banks.get(s.bundleKey);
      if (!bank) throw new Error(`Pixi texture bank missing for ${s.bundleKey}`);
      const rig = new ActorPixiRig(bank.bundle, bank.textures);
      const slotNode = new Container({ label: 'pixi-slot', sortableChildren: false });
      slotNode.position.set(s.slotX, s.slotY);
      slotNode.scale.set(s.slotScale, s.slotScale);

      // inner 把画布点 (x,y) 映射为 Lab root 局部点 ((x-160)*w, 4+(y-382)*h)，
      // 与 renderCharacterSVG 的 translate(-160,-378) + translate(160,382) scale(w,h) translate(-160,-382) 完全等价
      const inner = new Container({ label: 'pixi-char-inner', sortableChildren: false });
      const w = s.bundle.bodyProfileScale?.widthScale ?? 1;
      const h = s.bundle.bodyProfileScale?.heightScale ?? 1;
      inner.position.set(-160 * w, -378);
      inner.scale.set(w, h);
      inner.addChild(rig.root);
      slotNode.addChild(inner);
      this.stageRoot.addChild(slotNode);
      this.slotNodes.push(slotNode);
      this.rigs.push(rig);
      this.specs.push(s);
      this.lockStates.push(createGait3DWorldLockState());
    }
    this.lastUsedWorldLock = false;
  }

  resetWorldLocks(): void {
    for (let i = 0; i < this.lockStates.length; i += 1) this.lockStates[i] = createGait3DWorldLockState();
    this.lastUsedWorldLock = false;
    this.maxStanceDriftU = 0;
    this.stanceTrack.clear();
  }

  /** 由 Lab 现有 draw 流程同步驱动：共用 Lab 的同一个 ActorGaitState，不另开 rAF / ticker */
  renderFrame(inputs: readonly PixiSlotFrameInput[], opts: { renderNow?: boolean } = {}): PixiFrameTimings {
    const tStart = performance.now();
    const anyLock = inputs.some((inp) => inp.useWorldLock);
    if (anyLock && !this.lastUsedWorldLock) this.resetWorldLocks();
    this.lastUsedWorldLock = anyLock;

    const frames: Array<Gait3DFrame | null> = [];
    // ── 段 1：gait3d 解算 + 世界脚锁 ──
    const tSolve0 = performance.now();
    for (let i = 0; i < this.rigs.length; i += 1) {
      const inp = inputs[i];
      const spec = this.specs[i];
      if (!inp || !spec) {
        frames.push(null);
        continue;
      }
      const gInput = gait3DInputFromState(inp.state, {
        motionScale: inp.motionScale,
        headingDeg: inp.headingDeg,
        bodyType: spec.bodyType,
        armSwingScale: inp.armSwingScale,
      });
      let f = solveGait3D(gInput);
      if (inp.useWorldLock) {
        const out = applyGait3DWorldLock(this.lockStates[i]!, f, spec.bodyType);
        this.lockStates[i] = out.state;
        f = out.frame;
      }
      frames.push(f);
    }
    const solveMs = performance.now() - tSolve0;

    // ── 段 2：Sprite 位姿写入 + Pixi.Graphics 肢体重绘（rig 内部计时 Graphics 指令段） ──
    let graphicsMs = 0;
    let airborneCount = 0;
    this.lastGroundedBySlot = [];
    for (let i = 0; i < this.rigs.length; i += 1) {
      const f = frames[i];
      const inp = inputs[i];
      const spec = this.specs[i];
      if (!f || !inp || !spec) {
        this.rigs[i]!.root.visible = false;
        continue;
      }
      this.lastGroundedBySlot.push({ right: f.legs.right.grounded, left: f.legs.left.grounded });
      if (f.airborne) airborneCount += 1;
      // 统计真实送给渲染的支撑腿鞋底世界坐标漂移（世界单位 u）
      for (const side of ['right', 'left'] as const) {
        const leg = f.legs[side];
        const k = `${i}:${side}`;
        const prevPt = this.stanceTrack.get(k);
        if (leg.grounded && inp.useWorldLock && prevPt && Math.hypot(leg.worldSole.x - prevPt.x, leg.worldSole.z - prevPt.z) < 0.25) {
          const d = Math.hypot(leg.worldSole.x - prevPt.x, leg.worldSole.yUp - prevPt.yUp, leg.worldSole.z - prevPt.z);
          if (d > this.maxStanceDriftU) this.maxStanceDriftU = d;
        } else if (leg.grounded) {
          this.stanceTrack.set(k, { x: leg.worldSole.x, yUp: leg.worldSole.yUp, z: leg.worldSole.z });
        } else {
          this.stanceTrack.delete(k);
        }
      }
      const slotNode = this.slotNodes[i]!;
      slotNode.position.set(inp.slotX ?? spec.slotX, inp.slotY ?? spec.slotY);
      const sc = inp.slotScale ?? spec.slotScale;
      slotNode.scale.set(sc, sc);

      const { view, mirror } = sliceViewForFacing(inp.sliceFacing);
      const res = this.rigs[i]!.applyFrame(f, { sliceView: view as RigSliceKey, mirror, visible: inp.visible ?? true });
      graphicsMs += res.graphicsMs;
    }
    this.lastAirborneCount = airborneCount;

    // ── 段 3：Pixi render() 提交 ──
    const tRender0 = performance.now();
    if (opts.renderNow !== false && this.stageRoot.visible) {
      this.app.renderer.render(this.app.stage);
    }
    const renderMs = performance.now() - tRender0;
    const totalMs = performance.now() - tStart;
    this.lastTimings = { solveMs, graphicsMs, renderMs, totalMs };
    return this.lastTimings;
  }

  stats(): PixiStageStats {
    let sampleTex: PixiStageStats['sampleTextureLogical'] = null;
    const firstBank = this.banks.values().next().value as PixiRigBank | undefined;
    const firstTex = firstBank?.textures.values().next().value as Texture | undefined;
    if (firstTex) sampleTex = textureLogicalSize(firstTex);
    return {
      slotCount: this.specs.length,
      rigCount: this.rigs.length,
      banksInStage: this.banks.size,
      contextCount: this.contextCount,
      textureCache: getSharedPixiTextureCache().stats(),
      pixiTickerStarted: this.app.ticker.started,
      sharedTickerStarted: Boolean(Ticker.shared?.started),
      resolution: this.app.renderer.resolution,
      rendererLogicalWidth: this.app.renderer.width,
      rendererLogicalHeight: this.app.renderer.height,
      sampleTextureLogical: sampleTex,
      lastTimings: this.lastTimings,
      lastAirborneCount: this.lastAirborneCount,
      lastGroundedBySlot: this.lastGroundedBySlot,
      maxStanceDriftU: this.maxStanceDriftU,
    };
  }

  /** 从 DOM 卸下 canvas、释放全部纹理引用（不销毁共享 WebGL Application，切回 Pixi 模式可复用） */
  dispose(): void {
    this.syncSeq += 1;
    for (const r of this.rigs) r.destroy();
    for (const n of this.slotNodes) this.stageRoot.removeChild(n);
    this.rigs.length = 0;
    this.slotNodes.length = 0;
    this.specs.length = 0;
    this.lockStates.length = 0;
    for (const bank of this.banks.values()) releasePixiRigBank(bank);
    this.banks.clear();
    this.stageRoot.removeFromParent();
    if (this.mountedCanvasParent && this.app.canvas.parentElement === this.mountedCanvasParent) {
      this.app.canvas.remove();
    }
    this.mountedCanvasParent = null;
  }
}
