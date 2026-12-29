/**
 * 76 号 §三 / §3.1：统一 Pixi 世界渲染内核（PixiWorldRenderer）。
 *
 * 架构契约：
 * - 全局唯一 `PIXI.Application`（WebGL、`autoStart:false`、`sharedTicker:false`、`preserveDrawingBuffer:false`），
 *   关闭 Pixi 自带 ticker；DOM→Pixi 状态同步、光栅化队列 drain 与 GL 上屏统一由 `SceneScope.raf` 可见时钟驱动
 *   （`syncFromRenderer` 只做来源与活跃状态登记），保证 preserveDrawingBuffer:false 下合成截图完整且无队列饥饿；
 * - 8 层渲染管线（单画布、GPU 矩阵镜头平移/缩放）：
 *   sky-backdrop / environment（512×512 瓦片裁剪）/ ground-fx / y-sorted（按 sortY Y-Sort）/
 *   foreground（含 Occlusion Fade）/ lighting（multiply 色温 + add 暖灯/追光）/ weather-fx（PixiFxLayer）/ drag-preview；
 * - `src/renderers/` 纯函数可读 SVG 为唯一美术源：经 `SvgTextureBank`（2× DPR、≤96MB 字节 LRU、引用计数）栅格化成 GPU 纹理；
 * - 原 `<svg>` 世界 DOM 退为 `opacity:0` 极薄命中/语义代理层（保留指针事件、`data-*`、E2E 定位、测试查询与 `getBBox`），
 *   其内部 CSS 动画全部暂停；只有 Pixi canvas 上屏（无 WebGL 环境自动回退原 SVG 显示，保证纯 Node / jsdom 单测安全）；
 * - 人物接 `gait3d + ActorPixiRig`（静态姿态切同源 `renderCharacterSVG` 纹理），宠物接 `animalPose` 部件精灵；
 * - WebGL `webglcontextlost` / `webglcontextrestored` 自动恢复（纹理源保留 canvas，Pixi 自动重传 + 快照重绘），并提供自检接口。
 */
import { Container, Graphics, Sprite, Texture, type Application } from 'pixi.js';
import { SceneScope } from '../../scope';
import { motionOn } from '../../feedback';
import { getSharedPixiApplication } from '../actor/actorPixiStage';
import { humanRigMetaOf, actorArtKindOf, type HumanRigMeta } from '../actor/worldActorNode';
import { getSharedActorTextureCache } from '../actor/actorPixiTextureCache';
import { SpatialHitResolver } from '../interaction/spatialHitResolver';
import { createMotionRunner, OCCLUSION_FADE_ALPHA } from '../../motion/motionTimeline';
import { PixiFxLayer, acquireFxTextures } from './pixiFxLayer';
import { PixiMirrorPool } from './pixiMirrorPool';
import { notifyWorldCanvasOwnership, sharedScreenFx } from './pixiScreenFx';
import {
  NodeSpriteView,
  FrameTaskQueue,
  StaticTileGrid,
  type WorldBox,
} from './pixiWorldSprites';
import {
  DEFAULT_SVG_CACHE_MAX_BYTES,
  SvgTextureBank,
} from './svgTextureBank';
import { sceneDepthZIndex } from './sceneDepth';
import {
  IDENTITY_MAT,
  applyPlainMatrix,
  collectSharedDefs,
  invertPlainMatrix,
  matrixRelativeTo,
  mulMatrix,
  safeBBox,
  serializeElementLocalMarkup,
  subtreeDisplayFactor,
  toPixiMatrix,
  worldBoxInAncestor,
  type PlainMatrix,
} from './svgRasterSerializer';
import { metaBundleKey, WorldHumanPixiView, WorldPetPixiView } from './pixiWorldActorView';
import type { RenderEntitySnapshot, WorldLayerId } from './sceneRenderer';
import type { ActorGaitState } from '../../../core/scene/movement/actorMotion';
import type { PetKind } from '../../../core/types';

export const PIXI_WORLD_LAYER_NAMES = [
  'sky-backdrop', 'environment', 'ground-fx', 'y-sorted', 'foreground', 'lighting', 'weather-fx', 'drag-preview',
] as const;
export type PixiWorldLayerName = (typeof PIXI_WORLD_LAYER_NAMES)[number];

export interface PixiEntitySubpartsLike {
  readonly root: SVGElement;
  readonly artEl?: SVGElement | null;
  readonly animEl?: SVGElement | null;
  readonly flipEl?: SVGElement | null;
}

export interface PixiEntityRecordLike {
  readonly snapshot: RenderEntitySnapshot;
  readonly subparts: PixiEntitySubpartsLike;
  readonly mountOrder: number;
  readonly onScreen: boolean;
  readonly adopted: boolean;
}

export interface PixiWorldSyncSource {
  readonly svg: SVGSVGElement;
  readonly presentationActive: boolean;
  readonly entities: ReadonlyMap<string, PixiEntityRecordLike>;
  readonly cameraRect?: { x: number; y: number; width: number; height: number } | null;
}

function isGpuSubpartNode(el: Element): boolean {
  return el.hasAttribute('data-gpu-subpart') || el.hasAttribute('data-door-leaf');
}

/** target 所属最外层子部件根（须在 artSource 内且非 artSource 本身）；不在子部件内返回 null */
function topGpuSubpartOf(target: Element, artSource: Element | null): Element | null {
  if (!artSource || target === artSource || !artSource.contains(target)) return null;
  let cur: Element | null = target;
  let found: Element | null = null;
  while (cur && cur !== artSource) {
    if (isGpuSubpartNode(cur)) found = cur;
    cur = cur.parentElement;
  }
  return found;
}

function readAttrDepthPriority(el: Element): number {
  const n = Number(el.getAttribute('data-depth-priority') ?? 0);
  return Number.isFinite(n) ? n : 0;
}

interface EntityPixiEntry {
  readonly id: string;
  container: Container;
  holder: Container;
  spriteView: NodeSpriteView;
  canopyHolder: Container | null;
  canopyView: NodeSpriteView | null;
  canopyEl: Element | null;
  canopyWb: WorldBox | null;
  canopyWbTick: number;
  isWindowLightGroup: boolean;
  canopyAlpha: number;
  canopyLastMs?: number;
  humanView: WorldHumanPixiView | null;
  petView: WorldPetPixiView | null;
  lastMeta: HumanRigMeta | undefined;
  lastMetaKey?: string;
  artSource: Element | null;
  rootEl: Element;
  lastSnap: RenderEntitySnapshot | null;
  lastArtKey: string;
  lastStateKey: string;
  lastLayer: string;
  contentDirty: boolean;
  matrixDirty: boolean;
  displayFactor: { displayed: boolean; opacity: number };
  displayFactorTick: number;
  mountOrder: number;
  depthPriority: number;
  subparts: Map<Element, { holder: Container; inner: Container; view: NodeSpriteView; clipHost: Element | null; maskSig: string }>;
  subpartsListDirty: boolean;
  subpartsMatrixDirty: boolean;
  subpartsAlphaDirty: boolean;
  humanOffscreenTicks: number;
  subpartsTick: number;
  kind: 'human' | 'pet' | 'prop';
  species?: PetKind;
}

interface LayerNodeEntry {
  view: NodeSpriteView;
  lastTransformAttr: string;
  box: WorldBox | null;
}

interface SourceLayerEntry {
  layerEl: Element;
  name: string;
  order: number;
  tileable: boolean;
  childSig: string;
  tiles: StaticTileGrid | null;
  nodeViews: Map<Element, LayerNodeEntry>;
  childrenDirty: boolean;
  contentDirty: boolean;
  /** 公交 window-view 层的 Pixi 裁剪容器（车窗玻璃裁剪 + 地面高度裁剪双重求交） */
  windowClip?: { root: Container; glassMask: Graphics; groundMask: Graphics } | null;
}

interface OccluderEntry {
  readonly id: string;
  view: NodeSpriteView | null;
  customNode: Container | null;
  readonly bounds: WorldBox;
  readonly fadeSortY: number;
  occluded: boolean;
}

const TRANSFORM_ONLY_ATTRS = new Set(['transform', 'data-offscreen', 'data-sort-y', 'data-bus-x', 'data-bus-y']);

const LIVE_WORLD_RENDERERS = new Set<PixiWorldRenderer>();
let ACTIVE_WORLD_OWNER: PixiWorldRenderer | null = null;

/** 当前真正持有共享画布并在渲染的世界渲染器（供 QA / 调试读取，绝不返回已 dispose 或离屏隐藏的旧实例） */
export function getActivePixiWorldRenderer(): PixiWorldRenderer | null {
  if (ACTIVE_WORLD_OWNER && !ACTIVE_WORLD_OWNER.disposed) return ACTIVE_WORLD_OWNER;
  for (const r of LIVE_WORLD_RENDERERS) {
    if (!r.disposed && r.worldRoot.visible) return r;
  }
  return null;
}
let sharedWorldBank: SvgTextureBank | null = null;
export function getSharedWorldTextureBank(): SvgTextureBank {
  if (!sharedWorldBank) sharedWorldBank = new SvgTextureBank(DEFAULT_SVG_CACHE_MAX_BYTES);
  return sharedWorldBank;
}

export function shouldUsePixiForSvg(svg: SVGSVGElement | null | undefined): boolean {
  if (!svg) return false;
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;
  if (typeof SVGSVGElement === 'undefined' || !(svg instanceof SVGSVGElement)) return false;
  if (typeof svg.getScreenCTM !== 'function' || typeof svg.querySelector !== 'function') return false;
  if (typeof document.createElement !== 'function') return false;
  return true;
}

function idxOfElement(list: readonly Element[], el: Element): number {
  const i = list.indexOf(el);
  return i >= 0 ? i + 1 : 0;
}

function artSourceOf(sub: PixiEntitySubpartsLike): Element {
  return sub.artEl ?? sub.animEl ?? sub.flipEl ?? sub.root;
}

function detectSpecies(snap: RenderEntitySnapshot, root: Element, gait: ActorGaitState | null | undefined): PetKind | undefined {
  if (gait?.species) return gait.species;
  const attr = root.getAttribute('data-pet-species');
  if (attr === 'cat' || attr === 'dog' || attr === 'rabbit' || attr === 'duck') return attr;
  const asset = snap.assetId ?? '';
  for (const k of ['cat', 'dog', 'rabbit', 'duck'] as const) if (asset.includes(k)) return k;
  return undefined;
}

export interface PixiWorldRendererStats {
  readonly active: boolean;
  readonly contextCount: number;
  readonly contextLost: boolean;
  readonly contextRestoreCount: number;
  readonly renderCount: number;
  readonly layerNames: readonly PixiWorldLayerName[];
  readonly entityViewCount: number;
  readonly humanCount: number;
  readonly petCount: number;
  readonly tileResident: number;
  readonly tileLoaded: number;
  readonly fx: ReturnType<PixiFxLayer['stats']>;
  readonly textureBank: ReturnType<SvgTextureBank['stats']>;
  readonly rigTextureCache: ReturnType<ReturnType<typeof getSharedActorTextureCache>['stats']>;
  readonly lastTimings: { readonly solveMs: number; readonly graphicsMs: number; readonly renderMs: number; readonly totalMs: number };
  readonly mirrorCount: number;
  readonly screenFxActive: number;
  readonly humanRigDebug: Array<{ id: string; ready: boolean; rigBuilt: boolean; rigCapable: boolean; bankError: string | null; usingRig: boolean; poseLocked: boolean | undefined }>;
  readonly layerBreakdown: Array<{ name: string; tileable: boolean; tilesResident: number; tilesLoaded: number; nodeViews: number; visibleNodeSprites: number }>;
}

export class PixiWorldRenderer {
  readonly worldRoot = new Container({ label: 'pixi-world-root', sortableChildren: true });
  readonly layers = {} as Record<PixiWorldLayerName, Container>;
  /** static-objects（地毯/T 台/地面固定设施）独立层：位于 ground-fx 之上、y-sorted 之下，与 DOM WORLD_LAYER_ORDER 完全一致 */
  readonly staticObjectsLayer = new Container({ label: 'pixi-static-objects', sortableChildren: true, eventMode: 'none' });
  readonly worldFx: PixiFxLayer;
  readonly hitResolver = new SpatialHitResolver();
  readonly bank: SvgTextureBank;
  readonly queue = new FrameTaskQueue(5);
  private readonly tileQueue = new FrameTaskQueue(1);
  readonly sharedDefsText = { current: '' };

  private svg: SVGSVGElement | null = null;
  private canvasHost: HTMLDivElement | null = null;
  private app: Application | null = null;
  private appInitPromise: Promise<boolean> | null = null;
  private ready = false;
  private ownsCanvasShare = false;
  private enabled = true;
  private contextLost = false;
  private contextRestoreCount = 0;
  private renderCount = 0;
  private presentationActive = true;
  private readonly scope = new SceneScope();
  private readonly motionRunner: ReturnType<typeof createMotionRunner>;
  private readonly entityViews = new Map<string, EntityPixiEntry>();
  private readonly layerEntries = new Map<Element, SourceLayerEntry>();
  private lastSvgVarSig = '';
  private sharedDefsDirty = true;
  private gpuSubpartListClock = 1;
  private canvasBoxCache: { left: number; top: number; width: number; height: number } | null = null;
  private canvasBoxCacheMs = 0;
  private canvasHostCssBox = '';
  private readonly canopyTriggers: Array<{ x: number; y: number }> = [];
  private readonly extraDefsMap = new Map<Element, string>();
  private observer: MutationObserver | null = null;
  private readonly extraObservers = new Set<MutationObserver>();
  private readonly rootToEntity = new Map<Element, EntityPixiEntry>();
  private readonly pendingBackdropSvgs = new Set<SVGSVGElement>();
  private readonly pendingOverlaySvgs = new Set<SVGSVGElement>();
  private mirrorPool: PixiMirrorPool | null = null;
  private mirrorScanCountdown = 0;

  private lightingTint: Sprite;
  private spotlights = new Map<string, Sprite>();

  private dragSprite: NodeSpriteView;
  private dragRawMarkup = '';
  private dragRawBox: WorldBox = { x: -30, y: -30, width: 60, height: 60 };
  private dragRoot: Container;
  private snapGraphics: import('pixi.js').Graphics | null = null;

  private occluders = new Map<string, OccluderEntry>();
  private lastTimings = { solveMs: 0, graphicsMs: 0, renderMs: 0, totalMs: 0 };
  private _disposed = false;
  get disposed(): boolean { return this._disposed; }
  private playerEntityId = 'player';

  constructor(opts: { readonly bank?: SvgTextureBank } = {}) {
    for (let i = 0; i < PIXI_WORLD_LAYER_NAMES.length; i += 1) {
      const name = PIXI_WORLD_LAYER_NAMES[i]!;
      const c = new Container({
        label: `pixi-layer-${name}`,
        sortableChildren: name === 'y-sorted' || name === 'foreground' || name === 'weather-fx' || name === 'drag-preview' || name === 'environment',
        eventMode: 'none',
      });
      c.zIndex = i;
      this.layers[name] = c;
      this.worldRoot.addChild(c);
    }
    // ground-fx 在 8 层数组下标 2（zIndex=2），y-sorted 下标 3（zIndex=3）→ static-objects 取 2.5 精确插入二者之间
    this.staticObjectsLayer.zIndex = this.layers['ground-fx'].zIndex + 0.5;
    this.worldRoot.addChild(this.staticObjectsLayer);
    this.bank = opts.bank ?? getSharedWorldTextureBank();
    this.worldFx = new PixiFxLayer({ maxParticles: 640, label: 'world-pixi-fx' });
    this.worldFx.container.zIndex = 10_000_000;
    this.layers['weather-fx'].addChild(this.worldFx.container);

    this.lightingTint = new Sprite({ texture: Texture.WHITE, eventMode: 'none', label: 'lighting-color-temp' });
    this.lightingTint.blendMode = 'multiply';
    this.lightingTint.visible = false;
    this.lightingTint.zIndex = -1;
    this.layers.lighting.addChild(this.lightingTint);

    this.dragRoot = new Container({ label: 'world-drag-preview', sortableChildren: false, eventMode: 'none' });
    this.dragRoot.visible = false;
    this.dragRoot.zIndex = 1_000_000;
    this.layers['drag-preview'].addChild(this.dragRoot);
    this.dragSprite = new NodeSpriteView({
      bank: this.bank, queue: this.queue, sharedDefs: () => this.sharedDefsText.current, label: 'drag-preview-sprite',
      serialize: () => ({ markup: this.dragRawMarkup, box: this.dragRawBox }),
    });
    this.dragRoot.addChild(this.dragSprite.root);

    LIVE_WORLD_RENDERERS.add(this);
    this.motionRunner = createMotionRunner(this.scope);
  }

  attach(svg: SVGSVGElement, opts: { readonly playerEntityId?: string } = {}): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    this.playerEntityId = opts.playerEntityId ?? 'player';
    if (this.svg === svg && this.appInitPromise) return this.appInitPromise;

    if (this.svg && this.svg !== svg) this.teardownDomBindings();
    this.svg = svg;
    this.enabled = shouldUsePixiForSvg(svg);
    this.syncRequested = true;
    if (!this.enabled) return Promise.resolve(false);

    this.ensureCanvasHost(svg);
    if (this.app) {
      const canvas = this.app.canvas as HTMLCanvasElement;
      const host = this.canvasHost;
      if (host) {
        if (canvas.parentElement !== host) host.appendChild(canvas);
        host.style.display = 'block';
      }
      this.worldRoot.visible = true;
      if (!this.presentationActive) this.presentationActive = true;
      ACTIVE_WORLD_OWNER = this;
    }
    this.appInitPromise ??= this.initSharedApp();
    return this.appInitPromise;
  }

  /** 额外背景 SVG（如银行 `.bank-bg-host svg`）：渲染到本世界 environment 底层，自身 DOM 转透明命中层 */
  attachBackdropSvg(bgSvg: SVGSVGElement): void {
    if (this.disposed) return;
    this.pendingBackdropSvgs.add(bgSvg);
    if (!this.enabled || !shouldUsePixiForSvg(bgSvg)) return;
    // 同一个父宿主里旧的 extra backdrop 替换掉（例如 bgHost.innerHTML 重画换了 <svg>）
    for (const [el, entry] of [...this.layerEntries]) {
      if (el !== bgSvg && el.getAttribute('data-pixi-extra-backdrop') && el.parentElement === bgSvg.parentElement) {
        this.destroySourceLayerEntry(entry);
        this.pendingBackdropSvgs.delete(el as SVGSVGElement);
      }
    }
    if (!this.layerEntries.has(bgSvg)) {
      const tiles = new StaticTileGrid({
        bank: this.bank, queue: this.tileQueue, sharedDefs: () => this.sharedDefsForEl(bgSvg), layerG: bgSvg,
        label: 'backdrop-bg-tiles', zIndex: -200_000,
      });
      tiles.container.zIndex = -200_000;
      this.layers.environment.addChild(tiles.container);
      const entry: SourceLayerEntry = {
        layerEl: bgSvg, name: 'backdrop', order: -100, tileable: true,
        tiles, childSig: '', nodeViews: new Map(), childrenDirty: true, contentDirty: true,
      };
      bgSvg.dataset.pixiExtraBackdrop = '1';
      bgSvg.style.opacity = '0';
      bgSvg.classList.add('pixi-hit-proxy');
      this.layerEntries.set(bgSvg, entry);
      this.observeExtraSvg(bgSvg, () => {
        entry.contentDirty = true;
        entry.tiles?.markDirty();
      });
    }
  }

  /** 小屋 .room-overlay 放置幽灵预览：映射到 drag-preview 层 */
  attachOverlaySvg(overlaySvg: SVGSVGElement): void {
    if (this.disposed) return;
    this.pendingOverlaySvgs.add(overlaySvg);
    if (!this.enabled) return;
    if (this.layerEntries.has(overlaySvg)) return;
    const entry: SourceLayerEntry = {
      layerEl: overlaySvg, name: 'overlay', order: 1000, tileable: false,
      childSig: '', tiles: null, nodeViews: new Map(), childrenDirty: true, contentDirty: true,
    };
    this.layerEntries.set(overlaySvg, entry);
    overlaySvg.dataset.pixiExtraOverlay = '1';
    overlaySvg.style.opacity = '0';
    overlaySvg.classList.add('pixi-hit-proxy');
    this.observeExtraSvg(overlaySvg, () => {
      entry.contentDirty = true;
      entry.childrenDirty = true;
      for (const [, ne] of entry.nodeViews) ne.view.markContentDirty();
    });
  }

  private observeExtraSvg(target: Element, onChange: () => void): void {
    if (typeof MutationObserver === 'undefined') return;
    const obs = new MutationObserver(() => onChange());
    obs.observe(target, { childList: true, subtree: true, attributes: true, characterData: true });
    this.extraObservers.add(obs);
    this.scope.own(() => { obs.disconnect(); this.extraObservers.delete(obs); });
  }

  /** 只查每 tick 预算好的共享 defs 字符串，绝不在精灵回调内临时序列化 <defs>（防止停靠仓库被整库烘焙） */
  private sharedDefsForEl(el: Element): string {
    const s = ((el as SVGElement).ownerSVGElement as SVGSVGElement | null) ?? (el.tagName.toLowerCase() === 'svg' ? (el as SVGSVGElement) : this.svg);
    if (!s || s === this.svg || s.hasAttribute('data-scene-art-store')) return this.sharedDefsText.current;
    return this.extraDefsMap.get(s) ?? '';
  }

  private ensureCanvasHost(svg: SVGSVGElement): void {
    const parent = svg.parentElement;
    if (!parent) return;
    if (!this.canvasHost) {
      this.canvasHost = document.createElement('div');
      this.canvasHost.className = 'pixi-world-canvas-host';
      this.canvasHost.setAttribute('aria-hidden', 'true');
      Object.assign(this.canvasHost.style, {
        position: 'absolute', left: '0', top: '0', width: '100%', height: '100%',
        pointerEvents: 'none', overflow: 'hidden', zIndex: '0',
      });
    }
    const host = this.canvasHost;
    if (host.parentElement !== parent) {
      // 插到 svg 前面：canvas 在下层显示，opacity:0 的 svg 在上层接指针事件
      if (svg.nextSibling) parent.insertBefore(host, svg.nextSibling);
      else parent.appendChild(host);
      parent.insertBefore(host, svg);
    }
    const cs = typeof getComputedStyle === 'function' ? getComputedStyle(parent).position : '';
    if (cs === 'static' || !cs) parent.style.position = 'relative';
  }

  private async initSharedApp(): Promise<boolean> {
    try {
      const { app } = await getSharedPixiApplication();
      if (this.disposed || !this.svg || !this.canvasHost) return false;
      this.app = app;
      app.ticker.stop();
      app.stage.sortableChildren = true;
      if (!this.worldRoot.parent) {
        this.worldRoot.zIndex = 0;
        app.stage.addChild(this.worldRoot);
      }
      // 共享屏幕 FX 根挂到 stage 顶层
      void sharedScreenFx.preload();

      const canvas = app.canvas as HTMLCanvasElement;
      canvas.className = 'pixi-world-canvas';
      canvas.style.width = '100%';
      canvas.style.height = '100%';
      canvas.style.display = 'block';
      canvas.style.pointerEvents = 'none';
      if (canvas.parentElement !== this.canvasHost) this.canvasHost.appendChild(canvas);

      app.renderer.resize(Math.max(1, Math.round(this.canvasHost.clientWidth || 1180)), Math.max(1, Math.round(this.canvasHost.clientHeight || 820)), Math.min(window.devicePixelRatio || 1, 2));
      canvas.addEventListener('webglcontextlost', this.handleContextLost, false);
      canvas.addEventListener('webglcontextrestored', this.handleContextRestored, false);

      notifyWorldCanvasOwnership(1, () => this.renderFrame());
      this.ownsCanvasShare = true;
      this.ready = true;
      // Pixi ticker 保持关闭；GL 上屏与 DOM→Pixi 状态同步统一在 SceneScope 托管可见 rAF 中执行：
      // 1) preserveDrawingBuffer:false 下 Chromium 只在 rAF 内保留当帧 WebGL 图像供合成截图；
      // 2) 队列 drain 由 rAF 每帧驱动，绝不因 SceneRenderer 静止不 flush 而饥饿。
      this.renderRaf = this.scope.raf(() => {
        this.runWorldTick();
        const t0 = performance.now();
        this.renderFrame();
        const ms = performance.now() - t0;
        this.lastTimings = { ...this.lastTimings, renderMs: ms };
      }, { pauseWhenHidden: true, pauseWhenOverlay: false });
      this.scope.own(() => this.renderRaf?.stop());
      return true;
    } catch (err) {
      // 无 WebGL 环境：保持原 SVG 可见，不阻塞任何场景逻辑；保留诊断日志供排查
      console.warn('[PixiWorldRenderer] initSharedApp failed', err);
      this.ready = false;
      return false;
    }
  }

  private lastFxTickMs = 0;
  private renderRaf: { stop(): void } | null = null;

  private handleContextLost = (ev: Event): void => {
    ev.preventDefault();
    this.contextLost = true;
  };

  private handleContextRestored = (): void => {
    this.contextLost = false;
    this.contextRestoreCount += 1;
    // 标记所有动态精灵重新同步，Pixi GlTextureSystem 会自动从保留 canvas 重传纹理
    for (const e of this.entityViews.values()) {
      e.matrixDirty = true;
      e.spriteView.markContentDirty();
    }
    this.renderFrame();
  };

  private lastSyncSource: PixiWorldSyncSource | null = null;
  private syncRequested = false;
  private lastFullSyncMs = 0;
  private entitySyncClock = 0;
  private domOrderClock = 0;
  private readonly domOrderCache = { clock: -1, byParent: new Map<Element, Map<Element, number>>() };

  syncFromRenderer(source: PixiWorldSyncSource): void {
    if (this.disposed || !this.enabled) return;
    // 世界 <svg> 可能因整屋重绘被替换为新节点：先比对并重新 attach 到新节点，绝不因旧节点断连而自毁（dispose 归 SceneRenderer 所有）
    if (this.svg !== source.svg) {
      void this.attach(source.svg, { playerEntityId: this.playerEntityId }).then(() => {
        if (!this.disposed) {
          this.lastSyncSource = source;
          this.presentationActive = source.presentationActive;
          this.syncRequested = true;
        }
      });
      this.lastSyncSource = source;
      this.presentationActive = source.presentationActive;
      return;
    }
    if (!source.svg.isConnected) return;
    ACTIVE_WORLD_OWNER = this;
    for (const other of LIVE_WORLD_RENDERERS) {
      const vis = other === this;
      if (other.worldRoot.visible !== vis) other.worldRoot.visible = vis;
    }
    this.presentationActive = source.presentationActive;
    this.lastSyncSource = source;
    this.syncRequested = true;
  }

  /** 可见时钟（scope.raf）驱动的世界状态同步：状态同步按需求即时/空闲 30fps，光栅化队列 drain 每帧必跑 */
  private runWorldTick(): void {
    if (this.disposed || !this.enabled || !this.svg) return;
    if (!this.svg.isConnected) {
      if (this.worldRoot.visible) this.worldRoot.visible = false;
      return;
    }
    if (ACTIVE_WORLD_OWNER && ACTIVE_WORLD_OWNER !== this) { if (this.worldRoot.visible) this.worldRoot.visible = false; return; }
    if (!this.app || !this.ready || this.contextLost || !this.presentationActive || !this.lastSyncSource) return;

    const nowMs = performance.now();
    const dtMs = this.lastFxTickMs > 0 ? Math.min(100, Math.max(0, nowMs - this.lastFxTickMs)) : 16.67;
    this.lastFxTickMs = nowMs;
    this.worldFx.update(dtMs, this.currentViewWorldRect());

    const shouldFullSync = this.syncRequested || nowMs - this.lastFullSyncMs >= 32;
    if (shouldFullSync) {
      this.syncRequested = false;
      this.lastFullSyncMs = nowMs;
      const tStart = performance.now();
      if (this.sharedDefsDirty) {
        this.sharedDefsDirty = false;
        this.collectSharedDefs();
      }
      if (this.pendingBackdropSvgs.size > 0) { const list = [...this.pendingBackdropSvgs]; this.pendingBackdropSvgs.clear(); for (const b of list) this.attachBackdropSvg(b); }
      if (this.pendingOverlaySvgs.size > 0) { const list = [...this.pendingOverlaySvgs]; this.pendingOverlaySvgs.clear(); for (const o of list) this.attachOverlaySvg(o); }
      const canvasReady = this.syncCameraAndCanvas();
      if (canvasReady) {
        this.observeDomMutations(this.svg);
        this.syncSourceLayers(this.lastSyncSource);
        const timings = this.syncEntities(this.lastSyncSource, dtMs);
        this.syncLighting();
        this.syncYSortedClipMask();
        this.syncOcclusionAlpha();
        this.mirrorScanCountdown -= 1;
        if (this.mirrorScanCountdown <= 0) {
          this.mirrorScanCountdown = 30;
          if (!this.mirrorPool) {
            this.mirrorPool = new PixiMirrorPool({
              svg: this.svg, layerRoot: this.layers['y-sorted'], bank: this.bank, queue: this.queue,
              sharedDefs: () => this.sharedDefsText.current, app: this.app,
            });
          }
        }
        this.mirrorPool?.sync();
        this.lastTimings = {
          solveMs: timings.solveMs, graphicsMs: timings.graphicsMs,
          renderMs: this.lastTimings.renderMs,
          totalMs: performance.now() - tStart,
        };
      }
    }
    // 光栅化队列 drain 每帧执行（空队列零开销），彻底消除场景静止时后半批瓦片/精灵饥饿
    this.queue.drain();
    this.tileQueue.drain();
  }

  private viewWorldBox = { minX: 0, minY: 0, maxX: 1000, maxY: 800 };
  private currentViewWorldRect(): { x: number; y: number; width: number; height: number } {
    const b = this.viewWorldBox;
    return { x: b.minX, y: b.minY, width: b.maxX - b.minX, height: b.maxY - b.minY };
  }


  /** 外部 <svg>（或外部 <svg> 内节点）映射到主 <svg> 世界用户坐标系的矩阵（含双方 viewBox、CSS transform 差异） */
  private matrixInWorld(el: Element): PlainMatrix {
    if (!this.svg) return IDENTITY_MAT;
    if (el === this.svg || this.svg.contains(el)) return matrixRelativeTo(el, this.svg);
    const gEl = el as SVGGraphicsElement;
    const outerCtm = typeof gEl.getScreenCTM === 'function' ? gEl.getScreenCTM() : null;
    const mainCtm = typeof this.svg.getScreenCTM === 'function' ? this.svg.getScreenCTM() : null;
    if (!outerCtm || !mainCtm) return IDENTITY_MAT;
    const mOuter: PlainMatrix = { a: outerCtm.a, b: outerCtm.b, c: outerCtm.c, d: outerCtm.d, e: outerCtm.e, f: outerCtm.f };
    const mMain: PlainMatrix = { a: mainCtm.a, b: mainCtm.b, c: mainCtm.c, d: mainCtm.d, e: mainCtm.e, f: mainCtm.f };
    return mulMatrix(invertPlainMatrix(mMain), mOuter);
  }

  /** 找 <svg> 所在的可视舞台裁剪盒（overflow hidden 且宽小于世界盒的祖先，或退化为视口） */
  private stageClientRect(svg: SVGSVGElement, nowMs: number): { left: number; top: number; width: number; height: number } | null {
    if (this.canvasHostStageRect && nowMs - this.canvasHostStageMs < 250) return this.canvasHostStageRect;
    let el: Element | null = svg.parentElement;
    let found: DOMRect | null = null;
    while (el && el !== document.body && el !== document.documentElement) {
      const cs = getComputedStyle(el);
      if ((cs.overflowX === 'hidden' || cs.overflow === 'hidden' || cs.overflowY === 'hidden') && el.clientWidth > 50) {
        const r = el.getBoundingClientRect();
        if (r.width > 50 && r.height > 50) { found = r; break; }
      }
      el = el.parentElement;
    }
    if (!found) {
      const w = typeof window !== 'undefined' ? window.innerWidth : 1180;
      const h = typeof window !== 'undefined' ? window.innerHeight : 820;
      this.canvasHostStageRect = { left: 0, top: 0, width: w, height: h };
    } else {
      this.canvasHostStageRect = { left: found.left, top: found.top, width: found.width, height: found.height };
    }
    this.canvasHostStageMs = nowMs;
    return this.canvasHostStageRect;
  }

  private canvasHostStageRect: { left: number; top: number; width: number; height: number } | null = null;
  private canvasHostStageMs = 0;

  private syncCameraAndCanvas(): boolean {
    const app = this.app!;
    const svg = this.svg!;
    const canvas = app.canvas as HTMLCanvasElement;
    if (!this.canvasHost?.isConnected) this.ensureCanvasHost(svg);
    if (!this.canvasHost?.isConnected) return false;

    // 区分两类场景相机模型：
    // A) viewBox 驱动（小镇/小屋/超市/时尚馆：syncViewBox=true，<svg> 铺满视口）——沿用原 canvasHost 与 cameraRect 映射；
    // B) 外层 CSS transform 驱动（银行/美容院/公交大堂/车厢：<svg> 是固定世界尺寸大盒，外层 translate3d+scale 平移镜头）——
    //    canvasHost 固定对齐到屏幕上的可视裁剪盒，worldRoot 直接用真实 getScreenCTM 投影，画面与原 <svg> 像素级重合。
    const cr = this.lastSyncSource?.cameraRect;
    const vbParts = (svg.getAttribute('viewBox') ?? '').split(/\s+/).map(Number);
    const vbMatchesCamera = Boolean(cr && cr.width > 1 && cr.height > 1 && vbParts.length === 4
      && Math.abs(vbParts[2]! - cr.width) < 2 && Math.abs(vbParts[3]! - cr.height) < 2);

    const nowMsBox = performance.now();
    if (!vbMatchesCamera && this.canvasHost) {
      const target = this.stageClientRect(svg, nowMsBox);
      if (target) {
        const op = (this.canvasHost.offsetParent as HTMLElement | null) ?? this.canvasHost.parentElement;
        if (op) {
          const opRect = op.getBoundingClientRect();
          const sx = op.clientWidth > 0 ? opRect.width / op.clientWidth : 1;
          const sy = op.clientHeight > 0 ? opRect.height / op.clientHeight : 1;
          if (Math.abs(sx) > 1e-6 && Math.abs(sy) > 1e-6) {
            const left = ((target.left - opRect.left) / sx - op.clientLeft).toFixed(1);
            const top = ((target.top - opRect.top) / sy - op.clientTop).toFixed(1);
            const w = (target.width / sx).toFixed(1);
            const h = (target.height / sy).toFixed(1);
            const cssBox = `${left}|${top}|${w}|${h}`;
            if (cssBox !== this.canvasHostCssBox) {
              this.canvasHostCssBox = cssBox;
              this.canvasHost.style.left = `${left}px`;
              this.canvasHost.style.top = `${top}px`;
              this.canvasHost.style.width = `${w}px`;
              this.canvasHost.style.height = `${h}px`;
            }
          }
        }
      }
    } else if (this.canvasHostCssBox) {
      this.canvasHostCssBox = '';
      this.canvasHost.style.left = '';
      this.canvasHost.style.top = '';
      this.canvasHost.style.width = '';
      this.canvasHost.style.height = '';
    }

    if (canvas.parentElement !== this.canvasHost) {
      this.canvasHost.appendChild(canvas);
      this.canvasBoxCache = null;
    }
    if (!this.canvasBoxCache || nowMsBox - this.canvasBoxCacheMs > 250) {
      const r = canvas.getBoundingClientRect();
      this.canvasBoxCache = { left: r.left, top: r.top, width: r.width, height: r.height };
      this.canvasBoxCacheMs = nowMsBox;
    }
    const canvasRect = this.canvasBoxCache;
    if (!(canvasRect.width > 2 && canvasRect.height > 2)) return false;
    if (Math.abs(canvasRect.width - app.renderer.width) > 1 || Math.abs(canvasRect.height - app.renderer.height) > 1) {
      app.renderer.resize(Math.max(1, Math.round(canvasRect.width)), Math.max(1, Math.round(canvasRect.height)), app.renderer.resolution || 1);
      canvas.style.width = '100%';
      canvas.style.height = '100%';
      canvas.style.display = 'block';
    }

    let svgToClient: PlainMatrix | null = null;
    if (vbMatchesCamera && cr) {
      const cw = canvasRect.width, ch = canvasRect.height;
      const par = svg.getAttribute('preserveAspectRatio') || '';
      if (par.includes('none')) {
        const sx = cw / cr.width, sy = ch / cr.height;
        svgToClient = { a: sx, b: 0, c: 0, d: sy, e: canvasRect.left - cr.x * sx, f: canvasRect.top - cr.y * sy };
      } else {
        const s = Math.min(cw / cr.width, ch / cr.height);
        const ox = canvasRect.left + (cw - cr.width * s) * 0.5;
        const oy = canvasRect.top + (ch - cr.height * s) * 0.5;
        svgToClient = { a: s, b: 0, c: 0, d: s, e: ox - cr.x * s, f: oy - cr.y * s };
      }
    }
    if (!svgToClient) {
      const rootCtm = typeof svg.getScreenCTM === 'function' ? svg.getScreenCTM() : null;
      if (rootCtm) {
        svgToClient = { a: rootCtm.a, b: rootCtm.b, c: rootCtm.c, d: rootCtm.d, e: rootCtm.e, f: rootCtm.f };
      } else {
        const refG = svg.querySelector('[data-layer="y-sorted"]') ?? svg.querySelector('[data-layer]') ?? svg;
        const ctm = (refG as SVGGraphicsElement).getScreenCTM?.() ?? svg.getScreenCTM();
        if (!ctm) return false;
        const ctmPlain: PlainMatrix = { a: ctm.a, b: ctm.b, c: ctm.c, d: ctm.d, e: ctm.e, f: ctm.f };
        const refToSvg = refG === svg ? IDENTITY_MAT : matrixRelativeTo(refG, svg);
        svgToClient = refG === svg ? ctmPlain : mulMatrix(ctmPlain, invertPlainMatrix(refToSvg));
      }
    }

    const sx = app.renderer.width / canvasRect.width;
    const sy = app.renderer.height / canvasRect.height;
    const m: PlainMatrix = {
      a: svgToClient.a * sx, b: svgToClient.b * sy, c: svgToClient.c * sx, d: svgToClient.d * sy,
      e: (svgToClient.e - canvasRect.left) * sx, f: (svgToClient.f - canvasRect.top) * sy,
    };
    if (!Number.isFinite(m.a + m.d) || Math.abs(m.a) < 1e-6) return false;
    this.worldRoot.setFromMatrix(toPixiMatrix(m));

    const inv = invertPlainMatrix(m);
    const corners = [
      applyPlainMatrix(inv, 0, 0),
      applyPlainMatrix(inv, app.renderer.width, 0),
      applyPlainMatrix(inv, 0, app.renderer.height),
      applyPlainMatrix(inv, app.renderer.width, app.renderer.height),
    ];
    this.viewWorldBox = {
      minX: Math.min(...corners.map((p) => p.x)),
      maxX: Math.max(...corners.map((p) => p.x)),
      minY: Math.min(...corners.map((p) => p.y)),
      maxY: Math.max(...corners.map((p) => p.y)),
    };
    return true;
  }

  private collectSharedDefs(): void {
    if (!this.svg) return;
    this.sharedDefsText.current = collectSharedDefs(this.svg);
    for (const [layerEl] of this.layerEntries) {
      if (layerEl instanceof SVGSVGElement && layerEl !== this.svg) {
        this.extraDefsMap.set(layerEl, collectSharedDefs(layerEl));
      }
    }
  }

  private observeDomMutations(svg: SVGSVGElement): void {
    if (this.observer) return;
    if (typeof MutationObserver === 'undefined') return;
    this.observer = new MutationObserver((mutations) => this.handleMutations(mutations));
    this.observer.observe(svg, { childList: true, subtree: true, attributes: true, characterData: true });
    this.scope.own(() => this.observer?.disconnect());
  }

  private handleMutations(mutations: readonly MutationRecord[]): void {
    if (this.disposed) return;
    for (const m of mutations) {
      if (m.type === 'childList' || m.attributeName === 'data-sort-y') { this.domOrderClock += 1; break; }
    }
    const dirtyLayerNodeViews = new Set<NodeSpriteView>();
    const dirtyTileLayers = new Set<SourceLayerEntry>();
    const rebuildLayerChildren = new Set<SourceLayerEntry>();
    const affectedEntities = new Set<EntityPixiEntry>();
    const subpartMatrixEnts = new Set<EntityPixiEntry>();
    const subpartViewsDirty = new Set<NodeSpriteView>();
    const childListEnts = new Set<EntityPixiEntry>();
    let mirrorDirty = false;

    let subpartListBump = false;
    let defsBump = false;
    for (const m of mutations) {
      if (m.type === 'childList') {
        subpartListBump = true;
        if (m.target === this.svg?.querySelector('defs') || (m.target.parentElement && m.target.parentElement.tagName === 'defs')) defsBump = true;
      } else if (m.attributeName === 'data-gpu-subpart' || m.attributeName === 'data-door-leaf') {
        subpartListBump = true;
      }
      const target = (m.type === 'characterData' ? m.target.parentElement : m.target) as Element | null;
      if (!target || !(target instanceof Element)) continue;

      if (m.type === 'attributes' && m.attributeName && TRANSFORM_ONLY_ATTRS.has(m.attributeName)) {
        const ent = this.findEntityByDescendant(target);
        let insideSubpart = false;
        if (ent) {
          const sp = topGpuSubpartOf(target, ent.artSource);
          if (sp) {
            insideSubpart = true;
            subpartMatrixEnts.add(ent);
            if (target !== sp) {
              const rec = ent.subparts.get(sp);
              if (rec) subpartViewsDirty.add(rec.view);
            }
          } else {
            ent.matrixDirty = true;
            // 只有实体最外层 root/artSource 的 transform 属于纯容器矩阵（序列化已剥离根 transform）；
            // 普通内部子 <g> 的 transform 改变像素本身，必须重序列化纹理；已剥离为子部件的由子部件矩阵承担
            if (target !== ent.rootEl && target !== ent.artSource && ent.artSource?.contains(target)) {
              ent.spriteView.markContentDirty();
              ent.petView?.markArtDirty();
            }
          }
        }
        const layerEnt = insideSubpart ? null : this.findSourceLayerEntry(target);
        if (layerEnt && !layerEnt.tileable) {
          const found = this.nearestNodeViewFor(layerEnt, target);
          if (found) {
            if (found.el !== target) found.ne.view.markContentDirty();
            found.ne.lastTransformAttr = '__dirty__';
          }
        }
        continue;
      }

      // 组透明度（opacity）由 Pixi alpha 承载（根节点/子部件根纹理已 skipRootOpacity 剥离），根/子部件根 opacity 变化零重烘
      if (m.type === 'attributes' && m.attributeName === 'opacity') {
        const ent = this.findEntityByDescendant(target);
        if (ent) {
          ent.displayFactorTick = 0;
          if (target === ent.rootEl || target === ent.artSource) continue;
          const sp = topGpuSubpartOf(target, ent.artSource);
          if (sp) {
            ent.subpartsAlphaDirty = true;
            if (target !== sp) {
              const rec = ent.subparts.get(sp);
              if (rec) subpartViewsDirty.add(rec.view);
            }
          } else {
            ent.spriteView.markContentDirty();
          }
          continue;
        }
        const layerEnt = this.findSourceLayerEntry(target);
        if (layerEnt && !layerEnt.tileable) {
          const found = this.nearestNodeViewFor(layerEnt, target);
          if (found && found.el !== target) found.ne.view.markContentDirty();
        }
        continue;
      }

      if (target === this.svg && m.type === 'attributes' && m.attributeName === 'viewBox') continue;
      if (m.type === 'attributes' && m.attributeName && (m.attributeName.startsWith('aria-') || m.attributeName === 'tabindex')) continue;
      // 纯视口剔除标记 data-offscreen（仅切 DOM display:none）：纹理像素不变，显隐已由 rec.onScreen / displayFactor 每帧处理，绝不重烘精灵
      if (m.type === 'attributes' && m.attributeName === 'data-offscreen') continue;
      // 实体根节点仅切 display 的 style 变更（剔除显隐）同样只改 Pixi visible 不改纹理
      if (m.type === 'attributes' && m.attributeName === 'style') {
        const directEnt = this.rootToEntity.get(target);
        if (directEnt) {
          const cleanedStyle = ((target as SVGElement).getAttribute('style') ?? '').replace(/\s*display\s*:[^;]+;?/gi, '').trim();
          if (!cleanedStyle) continue;
        }
      }
      // 根 <svg> 的 class/style 变化：只有 class 或昼夜/天气 CSS 变量签名真的变了才刷新（拖镜改 transform/opacity/clip-path 不触发整图重烘）
      if (target === this.svg && m.type === 'attributes' && (m.attributeName === 'class' || m.attributeName === 'style')) {
        const cs = typeof getComputedStyle === 'function' ? getComputedStyle(this.svg) : null;
        const vars = ['--tw-dark', '--tw-lamp', '--tw-interior', '--tw-home', '--tw-snow-grass', '--tw-snow-roof', '--tw-snow-tree', '--tw-snow-road', '--tw-snow-paving', '--tw-wet-road', '--tw-wet-ground', '--tw-puddle-1', '--tw-puddle-2', '--ov-sky-top', '--ov-ground-top', '--ov-path', '--ov-lamp', '--ov-window'];
        const sig = `${this.svg.getAttribute('class') ?? ''}|${cs ? vars.map((v) => cs.getPropertyValue(v)).join(',') : ''}`;
        if (sig === this.lastSvgVarSig) continue;
        this.lastSvgVarSig = sig;
        this.collectSharedDefs();
        for (const le of this.layerEntries.values()) {
          le.tiles?.markDirty();
          for (const ne of le.nodeViews.values()) ne.view.markContentDirty();
        }
        for (const e of this.entityViews.values()) { e.spriteView.markContentDirty(); e.displayFactorTick = 0; }
        continue;
      }

      const ent = this.findEntityByDescendant(target);
      if (ent) {
        const sp = topGpuSubpartOf(target, ent.artSource);
        if (sp && !(m.type === 'childList' && m.target === ent.artSource)) {
          if (m.type === 'childList') ent.subpartsListDirty = true;
          else if (m.attributeName !== 'data-offscreen') {
            ent.subpartsMatrixDirty = true;
            const rec = ent.subparts.get(sp);
            if (rec) subpartViewsDirty.add(rec.view);
          }
          continue;
        }
        if (m.type === 'childList') childListEnts.add(ent);
        affectedEntities.add(ent);
        mirrorDirty = mirrorDirty || Boolean(ent.contentDirty === false);
        continue;
      }

      const layerEnt = this.findSourceLayerEntry(target);
      if (!layerEnt) continue;
      if (m.type === 'childList') {
        // 判断是否有直接子节点增减
        const directChange = m.target === layerEnt.layerEl || Array.from(m.addedNodes).some((n) => (n as Element).parentElement === layerEnt.layerEl) || Array.from(m.removedNodes).some((n) => (n as Node).parentNode === layerEnt.layerEl || (n as Element).parentElement === layerEnt.layerEl);
        if (directChange) {
          rebuildLayerChildren.add(layerEnt);
        } else {
          const found = this.nearestNodeViewFor(layerEnt, target);
          if (found) dirtyLayerNodeViews.add(found.ne.view);
          else if (layerEnt.tileable) dirtyTileLayers.add(layerEnt);
        }
      } else {
        const found = this.nearestNodeViewFor(layerEnt, target);
        if (found) dirtyLayerNodeViews.add(found.ne.view);
        else if (layerEnt.tileable) dirtyTileLayers.add(layerEnt);
      }
      if (target.hasAttribute('data-mirror-glass') || target.closest('[data-mirror-glass]')) mirrorDirty = true;
    }

    for (const e of affectedEntities) {
      e.contentDirty = true;
      e.matrixDirty = true;
      e.displayFactorTick = 0;
      e.spriteView.markContentDirty();
      e.humanView?.markArtDirty();
      e.petView?.markArtDirty();
    }
    for (const e of childListEnts) { e.subpartsListDirty = true; e.subpartsMatrixDirty = true; }
    for (const e of subpartMatrixEnts) e.subpartsMatrixDirty = true;
    for (const v of subpartViewsDirty) v.markContentDirty();
    for (const v of dirtyLayerNodeViews) v.markContentDirty();
    for (const l of dirtyTileLayers) l.tiles?.markDirty();
    for (const l of rebuildLayerChildren) {
      l.childrenDirty = true;
      l.tiles?.markDirty();
    }
    if (mirrorDirty) this.mirrorScanCountdown = Math.min(this.mirrorScanCountdown, 1);
    if (subpartListBump) this.gpuSubpartListClock += 1;
    if (defsBump) this.sharedDefsDirty = true;
  }

  private findEntityByDescendant(target: Element): EntityPixiEntry | null {
    let cur: Element | null = target;
    while (cur && cur !== this.svg) {
      const hit = this.rootToEntity.get(cur);
      if (hit) return hit;
      cur = cur.parentElement;
    }
    return null;
  }

  private findSourceLayerEntry(target: Element): SourceLayerEntry | null {
    let cur: Element | null = target;
    while (cur && cur !== this.svg) {
      const hit = this.layerEntries.get(cur);
      if (hit) return hit;
      cur = cur.parentElement;
    }
    return null;
  }


  private nearestNodeViewFor(layerEnt: SourceLayerEntry, target: Element): { el: Element; ne: LayerNodeEntry } | null {
    let cur: Element | null = target;
    while (cur && cur !== layerEnt.layerEl) {
      const ne = layerEnt.nodeViews.get(cur);
      if (ne) return { el: cur, ne };
      cur = cur.parentElement;
    }
    return null;
  }

  private routeSourceLayer(name: string, order: number): { layer: PixiWorldLayerName; zBase: number; tileable: boolean } {
    switch (name) {
      case 'backdrop': return { layer: 'environment', zBase: order * 100_000, tileable: true };
      case 'environment': return { layer: 'environment', zBase: order * 100_000, tileable: true };
      case 'window-view': return { layer: 'environment', zBase: order * 100_000, tileable: false };
      case 'wall-furn': return { layer: 'environment', zBase: order * 100_000, tileable: false };
      case 'ground-fx': return { layer: 'ground-fx', zBase: order * 1000, tileable: false };
      case 'static-objects':
      case 'y-sorted': return { layer: 'y-sorted', zBase: order * 10, tileable: false };
      case 'foreground': return { layer: 'foreground', zBase: order * 1000, tileable: false };
      case 'fx': return { layer: 'weather-fx', zBase: order * 100, tileable: false };
      case 'interaction':
      case 'highlight': return { layer: 'drag-preview', zBase: order * 100, tileable: false };
      case 'night': return { layer: 'lighting', zBase: order * 100, tileable: false };
      case 'overlay': return { layer: 'drag-preview', zBase: 5_000_000, tileable: false };
      default: return { layer: 'environment', zBase: order * 100_000, tileable: false };
    }
  }

  private syncSourceLayers(source: PixiWorldSyncSource): void {
    const svg = source.svg;
    const entityRoots = new Set<Element>();
    for (const rec of source.entities.values()) entityRoots.add(rec.subparts.root);

    // 发现根级 data-layer 组与 .tw-light 组与额外注册的 backdrop/overlay SVG
    const wanted = new Map<Element, { name: string; order: number }>();
    let order = 0;
    for (const child of Array.from(svg.children)) {
      const tag = child.tagName.toLowerCase();
      if (tag === 'defs' || tag === 'style') continue;
      const layerAttr = child.getAttribute('data-layer');
      if (layerAttr) wanted.set(child, { name: layerAttr, order: order++ });
      else if (child.classList.contains('tw-light')) wanted.set(child, { name: '__lights__', order: order++ });
      else if (child.classList.contains('tw-night')) continue; // 夜色遮罩改由 lighting 层接管
      else if (tag === 'g' || tag === 'rect') wanted.set(child, { name: 'environment', order: order++ });
    }
    for (const [el, entry] of this.layerEntries) {
      if (el !== svg && entry.layerEl === el && (el.getAttribute('data-pixi-extra-backdrop') || el.getAttribute('data-pixi-extra-overlay'))) {
        wanted.set(el, { name: entry.name, order: entry.order });
      }
    }

    // 新增或配置变化的源层
    for (const [layerEl, info] of wanted) {
      let entry = this.layerEntries.get(layerEl);
      if (!entry) {
        const route = this.routeSourceLayer(info.name, info.order);
        entry = {
          layerEl, name: info.name, order: info.order, tileable: route.tileable,
          childSig: '', tiles: null, nodeViews: new Map(), childrenDirty: true, contentDirty: true,
        };
        this.layerEntries.set(layerEl, entry);
      }
      if (entry.order !== info.order || entry.name !== info.name) {
        entry.order = info.order;
        entry.name = info.name;
        entry.childrenDirty = true;
      }
      this.syncOneSourceLayer(entry, entityRoots);
    }

    // 清理已不在 DOM 的源层
    for (const [layerEl, entry] of [...this.layerEntries]) {
      if (!wanted.has(layerEl)) {
        this.destroySourceLayerEntry(entry);
        this.layerEntries.delete(layerEl);
      }
    }
  }

  private syncOneSourceLayer(entry: SourceLayerEntry, entityRoots: Set<Element>): void {
    const route = this.routeSourceLayer(entry.name, entry.order);
    const targetContainer = this.layers[route.layer];

    if (entry.name === '__lights__' || entry.name === 'interaction') {
      // __lights__：town .tw-light 子块已逐个 adoptStatic 为实体路由到 lighting 层 add 混合；
      // interaction：纯 DOM 极薄命中层（命中矩形保留在透明 DOM 代理里响应点击，绝不作为像素镜像上屏）。
      for (const [, ne] of entry.nodeViews) ne.view.dispose();
      entry.nodeViews.clear();
      entry.tiles?.dispose();
      entry.tiles = null;
      entry.childrenDirty = false;
      entry.contentDirty = false;
      return;
    }

    const isEntityRootOrDescendant = (child: Element): boolean => {
      if (entityRoots.has(child)) return true;
      let cur = child.parentElement;
      while (cur && cur !== entry.layerEl) {
        if (entityRoots.has(cur)) return true;
        cur = cur.parentElement;
      }
      return false;
    };

    const nonEntityChildren = Array.from(entry.layerEl.children).filter((c) => {
      const tag = c.tagName.toLowerCase();
      if (tag === 'defs' || tag === 'style') return false;
      if (c.classList.contains('tw-night')) return false;
      return !isEntityRootOrDescendant(c);
    });

    if (entry.tileable) {
      if (!entry.tiles) {
        entry.tiles = new StaticTileGrid({
          bank: this.bank, queue: this.tileQueue, sharedDefs: () => this.sharedDefsForEl(entry.layerEl), layerG: entry.layerEl,
          label: `tiles-${entry.name}`, zIndex: entry.name === 'backdrop' ? -100_000 : route.zBase,
        });
        // 放在对应 canonical 层底部；environment 多个源层时用 zBase
        entry.tiles.container.zIndex = entry.name === 'backdrop' ? -50_000 : route.zBase;
        targetContainer.addChild(entry.tiles.container);
      }
      const sig = nonEntityChildren.map((c) => (c as Element).tagName + '.' + (c.getAttribute('class') ?? '') + '#' + (c.getAttribute('id') ?? '')).join('|') + ':' + nonEntityChildren.length;
      if (entry.childrenDirty && entry.childSig !== sig) {
        entry.tiles.setNodes(nonEntityChildren);
        entry.childSig = sig;
      }
      entry.childSig = sig;
      // tiles.container 与 n.box / bleedBox 同在 layerG 本地空间；其矩阵映射到 svg 世界空间
      const layerM = this.matrixInWorld(entry.layerEl);
      entry.tiles.container.setFromMatrix(toPixiMatrix(layerM));
      const invLayer = invertPlainMatrix(layerM);
      const vb = this.viewWorldBox;
      const vCorners = [
        applyPlainMatrix(invLayer, vb.minX, vb.minY),
        applyPlainMatrix(invLayer, vb.maxX, vb.minY),
        applyPlainMatrix(invLayer, vb.minX, vb.maxY),
        applyPlainMatrix(invLayer, vb.maxX, vb.maxY),
      ];
      entry.tiles.sync({
        minX: Math.min(...vCorners.map((p) => p.x)), maxX: Math.max(...vCorners.map((p) => p.x)),
        minY: Math.min(...vCorners.map((p) => p.y)), maxY: Math.max(...vCorners.map((p) => p.y)),
      });
      entry.childrenDirty = false;
      entry.contentDirty = false;

      // 清理可能残留的非瓦片 nodeViews
      for (const [, ne] of entry.nodeViews) ne.view.dispose();
      entry.nodeViews.clear();
      return;
    }

    // 展开最外层 [data-gpu-subpart] 为独立 nodeView（父底座纹理 exclude 它们）；列表与时钟缓存避免每 32ms 656 次子树查询与字符串拼接
    const entryExt = entry as SourceLayerEntry & { renderSig?: string; appliedRenderSig?: string; renderNodesClock?: number; renderNodesList?: Element[] };
    if (!entryExt.renderNodesList || entryExt.renderNodesClock !== this.gpuSubpartListClock || entry.childrenDirty) {
      const list: Element[] = [];
      for (const top of nonEntityChildren) {
        list.push(top);
        if (!top.querySelector('[data-gpu-subpart]')) continue;
        for (const s of Array.from(top.querySelectorAll('[data-gpu-subpart]'))) {
          let p = s.parentElement, nested = false;
          while (p && p !== top) {
            if (p.hasAttribute('data-gpu-subpart')) { nested = true; break; }
            p = p.parentElement;
          }
          if (!nested) list.push(s);
        }
      }
      entryExt.renderNodesList = list;
      entryExt.renderNodesClock = this.gpuSubpartListClock;
      entryExt.renderSig = list.map((n) => n.tagName + '.' + (n.getAttribute('class') ?? '') + '#' + (n.getAttribute('id') ?? '')).join('|') + ':' + list.length;
    }
    const renderNodes = entryExt.renderNodesList;
    const renderSig = entryExt.renderSig!;
    const nodeSetMismatch = renderNodes.length !== entry.nodeViews.size || renderNodes.some((n) => !entry.nodeViews.has(n));
    if (entry.childrenDirty || renderSig !== entryExt.appliedRenderSig || nodeSetMismatch) {
      entryExt.appliedRenderSig = renderSig;
      const alive = new Set(renderNodes);
      for (const [el, ne] of [...entry.nodeViews]) {
        if (!alive.has(el)) {
          ne.view.dispose();
          entry.nodeViews.delete(el);
        }
      }
      for (const el of renderNodes) {
        if (entry.nodeViews.has(el)) continue;
        const isNightVeil = entry.name === 'night' && el.classList.contains('night-veil');
        const hostContainer = entry.name === 'night'
          ? (isNightVeil ? this.layers.lighting : this.layers['drag-preview'])
          : targetContainer;
        const wc = entry.name === 'window-view' ? this.ensureWindowViewClip(entry, targetContainer, route.zBase) : null;
        const view = new NodeSpriteView({
          bank: this.bank, queue: this.queue, sharedDefs: () => this.sharedDefsForEl(el), label: `layer-node-${entry.name}`,
          isValid: () => Boolean(el.isConnected && (!this.svg || this.svg.contains(el))),
          serialize: () => {
            if (!el.isConnected) return null;
            const markup = serializeElementLocalMarkup(el, {
              skipMirrorGlass: true,
              skipRootOpacity: true,
              exclude: (n) => n !== el && isGpuSubpartNode(n),
              stripNightWash: entry.name !== 'night' || isNightVeil,
            });
            if (!markup || !/<(?:path|rect|circle|ellipse|polygon|polyline|line|text|image|use)\b/i.test(markup)) {
              return { markup: '', box: { x: 0, y: 0, width: 0, height: 0 }, empty: true };
            }
            return { markup, box: safeBBox(el) };
          },
        });
        if (entry.name === 'night' && isNightVeil) view.sprite.blendMode = 'screen';
        if (wc) {
          wc.root.addChild(view.root);
          view.root.mask = el.hasAttribute('data-window-ground') ? wc.groundMask : null;
          view.root.zIndex = route.zBase + idxOfElement(renderNodes, el);
        } else {
          hostContainer.addChild(view.root);
        }
        entry.nodeViews.set(el, { view, lastTransformAttr: '__init__', box: null });
      }
      entry.childrenDirty = false;
    }

    if (entry.name === 'window-view' && entry.windowClip) {
      entry.windowClip.root.zIndex = route.zBase;
      // windowClip.root keeps identity local matrix: it shares targetContainer's svg user-space coordinates
    }
    let idx = 0;
    for (const el of renderNodes) {
      const ne = entry.nodeViews.get(el);
      idx += 1;
      if (!ne) continue;
      // 与 entity 一致的局部坐标模型：纹理按 local bbox 摆放，view.root 承载 el→svg 完整矩阵（根 transform 变化零重烘）
      ne.view.root.setFromMatrix(toPixiMatrix(this.matrixInWorld(el)));
      const ancFactor = subtreeDisplayFactor(el, this.svg);
      ne.view.setDisplayVisible(ancFactor.displayed);
      ne.view.setDisplayAlpha(ancFactor.opacity);
      if (route.layer === 'y-sorted') {
        const sortY = Number(el.getAttribute('data-sort-y'));
        ne.view.root.zIndex = Number.isFinite(sortY)
          ? sceneDepthZIndex(sortY, readAttrDepthPriority(el), this.domOrderInParent(el))
          : route.zBase;
      } else {
        ne.view.root.zIndex = route.zBase + idx;
      }
      ne.view.sync();
    }
    entry.contentDirty = false;
  }

  private ensureWindowViewClip(entry: SourceLayerEntry, targetContainer: Container, zBase: number): { root: Container; glassMask: Graphics; groundMask: Graphics } {
    if (entry.windowClip && !entry.windowClip.root.destroyed) return entry.windowClip;
    const root = new Container({ label: `window-clip-${entry.order}`, sortableChildren: true, eventMode: 'none' });
    root.zIndex = zBase;
    const glassMask = new Graphics({ label: 'window-glass-mask' });
    const groundMask = new Graphics({ label: 'window-ground-mask' });
    const drawRectsFrom = (sel: string, g: Graphics) => {
      const cp = this.svg?.querySelector(sel);
      if (!cp) return false;
      let drew = false;
      for (const r of Array.from(cp.querySelectorAll('rect'))) {
        const x = Number(r.getAttribute('x') ?? 0) || 0;
        const y = Number(r.getAttribute('y') ?? 0) || 0;
        const w = Number(r.getAttribute('width') ?? 0) || 0;
        const h = Number(r.getAttribute('height') ?? 0) || 0;
        const rx = Number(r.getAttribute('rx') ?? 0) || 0;
        if (w <= 0 || h <= 0) continue;
        if (rx > 0.5) g.roundRect(x, y, w, h, rx).fill(0xffffff);
        else g.rect(x, y, w, h).fill(0xffffff);
        drew = true;
      }
      return drew;
    };
    if (!drawRectsFrom('[data-window-glass-clip]', glassMask)) {
      glassMask.rect(0, 0, 560, 122).fill(0xffffff);
    }
    // groundMask = groundDepth rect ∩ glass rects (axis-aligned rectangle intersection, exact for window panes)
    const glassRects: Array<{ x: number; y: number; w: number; h: number }> = [];
    const glassCp = this.svg?.querySelector('[data-window-glass-clip]');
    for (const r of Array.from(glassCp?.querySelectorAll('rect') ?? [])) {
      glassRects.push({
        x: Number(r.getAttribute('x') ?? 0) || 0, y: Number(r.getAttribute('y') ?? 0) || 0,
        w: Number(r.getAttribute('width') ?? 0) || 0, h: Number(r.getAttribute('height') ?? 0) || 0,
      });
    }
    const groundCp = this.svg?.querySelector('[data-window-ground-clip]');
    const gr = groundCp?.querySelector('rect');
    const gx = gr ? Number(gr.getAttribute('x') ?? 0) || 0 : 0;
    const gy = gr ? Number(gr.getAttribute('y') ?? 0) || 0 : 0;
    const gw = gr ? Number(gr.getAttribute('width') ?? 0) || 0 : 560;
    const gh = gr ? Number(gr.getAttribute('height') ?? 0) || 0 : 125;
    let drewGround = false;
    for (const g of glassRects) {
      const x1 = Math.max(g.x, gx), y1 = Math.max(g.y, gy);
      const x2 = Math.min(g.x + g.w, gx + gw), y2 = Math.min(g.y + g.h, gy + gh);
      if (x2 > x1 && y2 > y1) { groundMask.rect(x1, y1, x2 - x1, y2 - y1).fill(0xffffff); drewGround = true; }
    }
    if (!drewGround) groundMask.rect(gx, gy, gw, gh).fill(0xffffff);

    root.addChild(glassMask, groundMask);
    root.mask = glassMask;
    targetContainer.addChild(root);
    entry.windowClip = { root, glassMask, groundMask };
    return entry.windowClip;
  }

  private destroyWindowViewClip(entry: SourceLayerEntry): void {
    const wc = entry.windowClip;
    if (!wc) return;
    wc.root.mask = null;
    wc.root.removeFromParent();
    wc.glassMask.destroy();
    wc.groundMask.destroy();
    wc.root.destroy({ children: true });
    entry.windowClip = null;
  }

  private destroySourceLayerEntry(entry: SourceLayerEntry): void {
    entry.tiles?.dispose();
    for (const [, ne] of entry.nodeViews) ne.view.dispose();
    entry.nodeViews.clear();
    this.destroyWindowViewClip(entry);
    this.layerEntries.delete(entry.layerEl);
  }

  /** 每 tick 只扫一次主角/跟随宠物位置供全部树冠共享（不在每棵树里重扫 700 实体） */
  private collectCanopyTriggers(): void {
    this.canopyTriggers.length = 0;
    for (const [id, e] of this.entityViews) {
      if (!e.lastSnap || !e.container.visible) continue;
      const isHero = id === this.playerEntityId || id === 'player' || Boolean((e.lastSnap as { isPlayer?: boolean }).isPlayer);
      const isFollowPet = id === 'pet' || (e.kind === 'pet' && Boolean(e.lastSnap.gait));
      if (!isHero && !isFollowPet) continue;
      this.canopyTriggers.push({ x: e.lastSnap.x, y: e.lastSnap.sortY ?? e.lastSnap.y });
    }
    (this as { canopyTriggersReady?: boolean }).canopyTriggersReady = true;
  }

  /** 星露谷式树冠遮挡淡出目标 alpha（0.38 或 1；仅主角与跟随宠物触发，NPC 不触发） */
  private computeCanopyTargetAlpha(canopyEl: Element | null, knownWb?: WorldBox | null): number {
    if (!canopyEl || !this.svg || !canopyEl.isConnected) return 1;
    const wb = knownWb ?? worldBoxInAncestor(canopyEl, this.svg);
    if (!this.canopyTriggers.length && !(this as { canopyTriggersReady?: boolean }).canopyTriggersReady) {
      this.collectCanopyTriggers();
    }
    for (const p of this.canopyTriggers) {
      // 中心椭圆核判定：只有主角/宠物真正站在树冠主体下方才触发，擦到树冠外缘余量不误触发
      const cx = wb.x + wb.width * 0.5;
      const cy = wb.y + wb.height * 0.54;
      const rx = Math.max(16, wb.width * 0.44);
      const ry = Math.max(18, wb.height * 0.62 + 16);
      const nx = (p.x - cx) / rx;
      const ny = (p.y - cy) / ry;
      if (nx * nx + ny * ny <= 1) return OCCLUSION_FADE_ALPHA;
    }
    return 1;
  }

  /** 与 SceneRenderer 增量 Y-Sort 后的 SVG 文档序完全一致（同 sortY/priority 时靠后的兄弟画在上层） */
  private domOrderInParent(el: Element): number {
    const parent = el.parentElement;
    if (!parent) return 0;
    if (this.domOrderCache.clock !== this.domOrderClock) {
      this.domOrderCache.clock = this.domOrderClock;
      this.domOrderCache.byParent.clear();
    }
    let m = this.domOrderCache.byParent.get(parent);
    if (!m) {
      m = new Map();
      const kids = parent.children;
      for (let i = 0; i < kids.length; i += 1) m.set(kids[i]!, i);
      this.domOrderCache.byParent.set(parent, m);
    }
    return m.get(el) ?? 0;
  }

  private ySortedClipMask: Graphics | null = null;
  private lastYSortedClipSig = '';
  private transitionVeil: Sprite | null = null;

  /** D1/D2 内室与大厅切图平滑奶油色薄幕淡入淡出（不改变任何业务状态；降动效立即切终态） */
  playTransitionVeil(durationMs = 300): void {
    this.playFlash(0xfff3e6, 0.64, durationMs);
  }

  /** 通用柔和闪光（定格拍照金白闪、变身高光），只在 lighting 层做 alpha 衰减 */
  playFlash(tint = 0xfff3e6, peakAlpha = 0.64, durationMs = 260): void {
    const ensure = (): Sprite => {
      if (!this.transitionVeil || this.transitionVeil.destroyed) {
        const sp = new Sprite({ texture: Texture.WHITE, eventMode: 'none', label: 'room-transition-veil' });
        sp.zIndex = 90;
        this.layers.lighting.addChild(sp);
        this.transitionVeil = sp;
      }
      const b = this.viewWorldBox;
      const sp = this.transitionVeil;
      sp.position.set(b.minX - 16, b.minY - 16);
      sp.scale.set((b.maxX - b.minX + 32) / (sp.texture.width || 16), (b.maxY - b.minY + 32) / (sp.texture.height || 16));
      return sp;
    };
    const veil = ensure();
    veil.tint = tint;
    veil.blendMode = 'normal';
    veil.visible = true;
    veil.alpha = peakAlpha;
    this.motionRunner.tweenProps(veil, { alpha: peakAlpha }, { alpha: 0 }, durationMs, () => {
      const v = ensure();
      v.visible = v.alpha > 0.01;
    });
  }

  /** y-sorted 源层上的房间 clip-path（超市内室裁切框）映射为 Pixi y-sorted 层 Graphics mask，杜绝裁切外大厅元素在 Pixi 透出 */
  private syncYSortedClipMask(): void {
    if (!this.svg) return;
    const yEl = this.svg.querySelector('[data-layer="y-sorted"]');
    if (!yEl) return;
    const cp = yEl.getAttribute('clip-path') ?? '';
    let sig = `${cp}|`;
    const m = cp.match(/url\(#([^)]+)\)/);
    const cpEl = m ? Array.from(this.svg.querySelectorAll('clipPath')).find((c) => c.id === m[1]) : null;
    const rectEl = cpEl?.querySelector('rect');
    if (rectEl) sig += `${rectEl.getAttribute('x')},${rectEl.getAttribute('y')},${rectEl.getAttribute('width')},${rectEl.getAttribute('height')}`;
    if (sig === this.lastYSortedClipSig) return;
    this.lastYSortedClipSig = sig;
    const layer = this.layers['y-sorted'];
    if (!rectEl || !m) {
      layer.mask = null;
      return;
    }
    if (!this.ySortedClipMask) this.ySortedClipMask = new Graphics({ label: 'y-sorted-room-clip', eventMode: 'none' });
    const x = Number(rectEl.getAttribute('x') ?? 0), y = Number(rectEl.getAttribute('y') ?? 0);
    const w = Number(rectEl.getAttribute('width') ?? 0), h = Number(rectEl.getAttribute('height') ?? 0);
    if (w <= 0 || h <= 0) { layer.mask = null; return; }
    const g = this.ySortedClipMask;
    g.clear();
    g.rect(x, y, w, h).fill({ color: 0xffffff });
    g.setFromMatrix(toPixiMatrix(matrixRelativeTo(yEl, this.svg)));
    if (g.parent !== layer) layer.addChild(g);
    layer.mask = g;
  }

  private canonicalContainerForSnap(layer: WorldLayerId | undefined): Container {
    switch (layer) {
      case 'environment': return this.layers.environment;
      case 'ground-fx': return this.layers['ground-fx'];
      case 'static-objects': return this.staticObjectsLayer;
      case 'y-sorted': return this.layers['y-sorted'];
      case 'foreground': return this.layers.foreground;
      case 'fx': return this.layers['weather-fx'];
      case 'interaction': return this.layers['drag-preview'];
      default: return this.layers['y-sorted'];
    }
  }

  private syncEntities(source: PixiWorldSyncSource, dtMs: number): { solveMs: number; graphicsMs: number } {
    void dtMs;
    const seen = new Set<string>();
    const timings = { solveMs: 0, graphicsMs: 0, rigCount: 0, rigActiveCount: 0 };
    const rigWorldScaleCache = new Map<Element, number>();
    this.entitySyncClock += 1;
    this.collectCanopyTriggers();
    let ordinal = 0;

    for (const [id, rec] of source.entities) {
      seen.add(id);
      let entry = this.entityViews.get(id);
      if (entry && entry.rootEl !== rec.subparts.root) {
        this.destroyEntityEntry(entry);
        entry = undefined;
      }
      if (!entry) {
        entry = this.createEntityEntry(id, rec);
        this.entityViews.set(id, entry);
      }
      this.syncEntityEntry(entry, rec, timings, rigWorldScaleCache, ordinal++);
    }

    for (const [id, entry] of [...this.entityViews]) {
      if (!seen.has(id)) {
        this.destroyEntityEntry(entry);
        this.entityViews.delete(id);
      }
    }
    return timings;
  }

  private createEntityEntry(id: string, rec: PixiEntityRecordLike): EntityPixiEntry {
    const artSource = artSourceOf(rec.subparts);
    const container = new Container({ label: `entity-${id}`, sortableChildren: false, eventMode: 'none' });
    const holder = new Container({ label: `entity-holder-${id}`, sortableChildren: false, eventMode: 'none' });
    container.addChild(holder);

    const kind: EntityPixiEntry['kind'] = this.classifyEntity(rec, artSource);
    const entry: EntityPixiEntry = {
      id, container, holder, spriteView: null as unknown as NodeSpriteView, canopyHolder: null, canopyView: null,
      canopyEl: artSource.querySelector('.tw-canopy'), canopyWb: null, canopyWbTick: 0,
      isWindowLightGroup: Boolean(artSource.querySelector('.tw-win-lit')),
      canopyAlpha: 1, humanView: null, petView: null,
      lastMeta: undefined, artSource, rootEl: rec.subparts.root,
      lastSnap: null, lastArtKey: '__init__', lastStateKey: '__init__', lastLayer: '',
      contentDirty: true, matrixDirty: true, mountOrder: rec.mountOrder, depthPriority: readAttrDepthPriority(rec.subparts.root), subparts: new Map(), subpartsListDirty: true, subpartsMatrixDirty: true, subpartsAlphaDirty: false, humanOffscreenTicks: 0, subpartsTick: 0, kind,
      displayFactor: { displayed: true, opacity: 1 }, displayFactorTick: 0,
      species: detectSpecies(rec.snapshot, rec.subparts.root, rec.snapshot.gait),
    };
    entry.spriteView = new NodeSpriteView({
      bank: this.bank, queue: this.queue, sharedDefs: () => this.sharedDefsText.current, label: `entity-sprite-${id}`,
      isValid: () => Boolean(entry.artSource?.isConnected && this.svg?.contains(entry.artSource)),
      serialize: () => {
        const src = entry.artSource;
        if (!src || !src.isConnected) return null;
        return { markup: serializeElementLocalMarkup(src, { skipMirrorGlass: true, skipRootOpacity: true, exclude: (el) => el !== src && (el.classList.contains('tw-canopy') || isGpuSubpartNode(el)) }), box: safeBBox(src) };
      },
    });
    holder.addChild(entry.spriteView.root);
    if (artSource.querySelector('.tw-canopy')) {
      const canopyHolder = new Container({ label: `entity-canopy-holder-${id}`, sortableChildren: false });
      const canopyView = new NodeSpriteView({
        bank: this.bank, queue: this.queue, sharedDefs: () => this.sharedDefsText.current,
        label: `entity-canopy-sprite-${id}`,
        isValid: () => Boolean(entry.artSource?.isConnected && this.svg?.contains(entry.artSource)),
        serialize: () => {
          const src = entry.artSource;
          const canopyEl = src?.querySelector('.tw-canopy');
          if (!src || !canopyEl || !src.isConnected) return null;
          const markup = serializeElementLocalMarkup(canopyEl, { skipMirrorGlass: true, skipCssOpacity: true });
          return { markup, box: safeBBox(canopyEl) };
        },
      });
      canopyHolder.addChild(canopyView.root);
      holder.addChild(canopyHolder);
      entry.canopyHolder = canopyHolder;
      entry.canopyView = canopyView;
    }
    this.rootToEntity.set(entry.rootEl, entry);
    return entry;
  }

  private classifyEntity(rec: PixiEntityRecordLike, artSource: Element): EntityPixiEntry['kind'] {
    const asset = rec.snapshot.assetId ?? '';
    if (asset === 'pet.ball' || asset === 'pet.laser') return 'prop';
    const k = actorArtKindOf(rec.subparts.root);
    if (k === 'human') return 'human';
    if (k === 'pet') return 'pet';
    if (asset === 'pet.active' || asset === 'town.pet' || asset.startsWith('town.animal') || rec.subparts.root.classList.contains('room-pet') || artSource.querySelector('.pet-view-front')) return 'pet';
    if (asset.startsWith('actor.') || asset.startsWith('npc') || asset === 'town.player' || rec.subparts.root.classList.contains('room-character') || artSource.querySelector('.dir-view')) return 'human';
    return 'prop';
  }

  private attachActorViews(entry: EntityPixiEntry, rec: PixiEntityRecordLike): void {
    const artSource = artSourceOf(rec.subparts);
    entry.artSource = artSource;
    if (entry.humanView) { entry.humanView.dispose(); entry.humanView = null; }
    if (entry.petView) { entry.petView.dispose(); entry.petView = null; }
    const meta = humanRigMetaOf(rec.subparts.root);
    entry.lastMetaKey = meta ? metaBundleKey(meta) : '';
    if (entry.kind === 'human' && meta) {
      entry.lastMeta = meta;
      entry.humanView = new WorldHumanPixiView({
        artSource, rootEl: rec.subparts.root, flipEl: rec.subparts.flipEl ?? null,
        meta, bank: this.bank, queue: this.queue,
        sharedDefs: () => this.sharedDefsForEl(artSource),
      });
      entry.holder.addChild(entry.humanView.root);
      entry.spriteView.setDisplayVisible(false);
    } else if (entry.kind === 'pet') {
      entry.petView = new WorldPetPixiView({
        artSource, rootEl: rec.subparts.root, bank: this.bank, queue: this.queue,
        sharedDefs: () => this.sharedDefsForEl(artSource),
      });
      entry.holder.addChild(entry.petView.root);
      entry.spriteView.setDisplayVisible(false);
    } else {
      entry.spriteView.setDisplayVisible(true);
    }
    entry.contentDirty = false;
    entry.matrixDirty = true;
  }

  private syncEntityEntry(
    entry: EntityPixiEntry,
    rec: PixiEntityRecordLike,
    timings: { solveMs: number; graphicsMs: number; rigCount: number; rigActiveCount: number },
    _scaleCache: Map<Element, number>,
    ordinal: number,
  ): void {
    const nowTickMs = performance.now();
    const snap = rec.snapshot;
    const sub = rec.subparts;
    const snapChanged = entry.lastSnap !== snap;
    const artChanged = entry.lastArtKey !== (snap.appearanceKey ?? '') || entry.lastLayer !== (snap.layer ?? '');
    const stateChanged = entry.lastStateKey !== (snap.visualStateKey ?? '') || entry.lastArtKey === '__init__';

    const isLightEntity = entry.id.startsWith('town:light:');
    const winGroupLight = isLightEntity && entry.isWindowLightGroup;
    const targetLayer = isLightEntity ? this.layers.lighting : this.canonicalContainerForSnap(snap.layer);
    if (isLightEntity) {
      // 统一 screen 混合：光晕只提亮不顶穿 1.0 饱和（避免 add 在亮色地面上形成硬边饱和平台），配暖蜜糖 tint
      if (entry.spriteView.sprite.blendMode !== 'screen') {
        entry.spriteView.sprite.blendMode = 'screen';
        entry.spriteView.root.zIndex = 10;
      }
      const wantTint = winGroupLight ? 0xffc46b : 0xffcf82;
      if (entry.spriteView.sprite.tint !== wantTint) entry.spriteView.sprite.tint = wantTint;
    }
    if (entry.container.parent !== targetLayer) {
      targetLayer.addChild(entry.container);
      entry.matrixDirty = true;
    }
    entry.lastLayer = snap.layer ?? '';
    entry.lastSnap = snap;

    const tick = this.entitySyncClock;
    // displayFactor 走 8 tick 节流 + DOM 属性变更时由 handleMutations 置 displayFactorTick=0 即时刷新（position snapChanged 不再触发 getComputedStyle）
    // 按实体 ordinal 均匀错峰到每 8 tick 周期内的不同帧（避免全实体同一帧集中爆发数千次 getComputedStyle 造成周期性 33ms 尖峰）
    if (entry.displayFactorTick === 0 || stateChanged || artChanged || (ordinal + tick) % 8 === 0) {
      entry.displayFactor = this.svg ? subtreeDisplayFactor(sub.root, this.svg) : { displayed: true, opacity: 1 };
      entry.displayFactorTick = tick;
    }
    // 灯光精灵纹理已逐元素烘焙精确的 CSS opacity（.tw-lamp-glow / .tw-win-lit 各自变量独立），灯池再乘 0.58 柔化强度
    const lightStrength = isLightEntity ? (winGroupLight ? 0.9 : 0.58) : 1;
    const visible = snap.visible && rec.onScreen && entry.displayFactor.displayed && lightStrength > 0.01;
    if (entry.container.visible !== visible) entry.container.visible = visible;
    const entAlpha = Math.max(0, Math.min(1, entry.displayFactor.opacity * lightStrength));
    if (Math.abs(entry.container.alpha - entAlpha) > 0.004) entry.container.alpha = entAlpha;

    // 76 单轨：ActorPixiRig 按「视口内活跃外观」挂载（每位不同外观角色整套三视图部件约 27 张 2x 纹理，全镇同时常驻会超 LRU 并挤爆显存）：
    // - 屏内可见 human 必须有 humanView（bank ready 前由 poseView 兜底，不闪白）；
    // - 离屏短暂宽限后 dispose humanView 释放 bank 引用交还 LRU，离屏实体不持有 rig 部件纹理。
    if (visible) {
      entry.humanOffscreenTicks = 0;
      const nextKind = this.classifyEntity(rec, artSourceOf(sub));
      const metaNow = nextKind === 'human' ? humanRigMetaOf(sub.root) : undefined;
      const wantHuman = nextKind === 'human' && Boolean(metaNow);
      const metaNowKey = metaNow ? metaBundleKey(metaNow) : '';
      const needAttach = nextKind !== entry.kind
        || (wantHuman && (!entry.humanView || metaNowKey !== entry.lastMetaKey))
        || (!wantHuman && Boolean(entry.humanView));
      if (needAttach) {
        entry.kind = nextKind;
        this.attachActorViews(entry, rec);
        entry.matrixDirty = true;
      }
    } else {
      entry.humanOffscreenTicks += 1;
      if (entry.humanView && entry.humanOffscreenTicks > 40) {
        entry.humanView.dispose();
        entry.humanView = null;
        entry.lastMeta = undefined;
        entry.lastMetaKey = '';
        entry.spriteView.setDisplayVisible(false);
        entry.matrixDirty = true;
      }
      return;
    }

    if (artChanged || stateChanged || snap.depthPriority !== undefined) {
      entry.depthPriority = rec.adopted
        ? (snap.depthPriority ?? readAttrDepthPriority(entry.rootEl))
        : (snap.depthPriority ?? entry.depthPriority);
    }
    const z = isLightEntity
      ? 20 + rec.mountOrder * 0.001
      : (snap.layer === 'y-sorted' || snap.layer === 'static-objects')
        ? sceneDepthZIndex(snap.sortY, entry.depthPriority, this.domOrderInParent(entry.rootEl))
        : rec.mountOrder;
    if (entry.container.zIndex !== z) entry.container.zIndex = z;
    entry.lastArtKey = snap.appearanceKey ?? '';

    if (stateChanged || artChanged || entry.contentDirty) {
      entry.contentDirty = true;
      entry.spriteView.markContentDirty();
      entry.humanView?.markArtDirty();
      entry.petView?.markArtDirty();
      entry.contentDirty = false;
    }
    entry.lastStateKey = snap.visualStateKey ?? '';

    // transform 属性与 style 变更已由 MutationObserver 置 matrixDirty；人类/宠物走动 snapChanged 即时刷新；静态景物低频兜底即可
    const matrixPeriod = snap.gait || entry.kind !== 'prop' ? 4 : 24;
    if (entry.matrixDirty || snapChanged || (ordinal + tick) % matrixPeriod === 0) {
      entry.matrixDirty = false;
      const artSource = artSourceOf(sub);
      if (this.svg) {
        if (artSource !== entry.artSource) {
          for (const [, r] of entry.subparts) r.view.dispose();
          entry.subparts.clear();
          entry.subpartsListDirty = true;
          entry.artSource = artSource;
          entry.canopyEl = artSource.querySelector('.tw-canopy');
          entry.isWindowLightGroup = Boolean(artSource.querySelector('.tw-win-lit'));
          entry.canopyWb = null;
        }
        // container 映射 root→svg 世界坐标、holder 映射 artSource→root：乘积恒等于 artSource→svg（adopted 与非 adopted 统一精确式）
        entry.container.setFromMatrix(toPixiMatrix(matrixRelativeTo(sub.root, this.svg)));
        entry.holder.setFromMatrix(toPixiMatrix(matrixRelativeTo(artSource, sub.root)));
        if (entry.canopyHolder && entry.canopyEl) entry.canopyHolder.setFromMatrix(toPixiMatrix(matrixRelativeTo(entry.canopyEl, artSource)));
      }
    }

    if (entry.canopyView) {
      const canopyEl = entry.canopyEl;
      if (!canopyEl || !canopyEl.isConnected || !this.svg?.contains(canopyEl)) {
        entry.canopyView.setDisplayVisible(false);
      } else {
      entry.canopyView.setDisplayVisible(true);
      entry.canopyView.sync();
      if (!entry.canopyWb || (tick - entry.canopyWbTick) >= 24) {
        entry.canopyWb = worldBoxInAncestor(canopyEl, this.svg!);
        entry.canopyWbTick = tick;
      }
      const targetAlpha = this.computeCanopyTargetAlpha(canopyEl, entry.canopyWb);
      const dt = Math.max(0, Math.min(120, nowTickMs - (entry.canopyLastMs ?? nowTickMs)));
      entry.canopyLastMs = nowTickMs;
      const dur = targetAlpha < entry.canopyAlpha ? 160 : 240;
      const k = dur > 0 && motionOn() ? Math.min(1, dt / dur) : 1;
      entry.canopyAlpha += (targetAlpha - entry.canopyAlpha) * k;
      if (Math.abs(targetAlpha - entry.canopyAlpha) < 0.005) entry.canopyAlpha = targetAlpha;
      entry.canopyView.setDisplayAlpha(entry.canopyAlpha);
      }
    }

    this.syncEntitySubparts(entry, tick);

    if (entry.kind === 'human') {
      if (entry.humanView) {
        entry.humanView.sync({
          facing: snap.facing ?? 'down',
          gait: snap.gait ?? null,
          poseLocked: Boolean(snap.poseLocked),
          staticArt: Boolean(snap.staticPoseArt),
          visible: true,
          motionScale: motionOn() ? 1 : 0.35,
        }, timings);
      } else {
        entry.spriteView.setDisplayVisible(true);
        entry.spriteView.sync();
      }
    } else if (entry.kind === 'pet' && entry.petView) {
      entry.petView.sync({
        visible: true,
        gait: snap.gait ?? null,
        species: entry.species,
        motionScale: motionOn() ? 1 : 0.35,
      });
    } else {
      entry.spriteView.setDisplayVisible(true);
      entry.spriteView.sync();
    }
  }

  /** 同步 [data-gpu-subpart] / [data-door-leaf] 独立子部件精灵：运动只做矩阵更新，绝不触发底座纹理重烘；父级 clip-path 以 Pixi mask 保留 */
  private syncEntitySubparts(entry: EntityPixiEntry, tick: number): void {
    const artSource = entry.artSource;
    if (!artSource) return;
    const disposeRec = (el: Element, r: EntityPixiEntry['subparts'] extends Map<Element, infer R> ? R : never) => {
      r.view.dispose();
      r.holder.removeFromParent();
      entry.subparts.delete(el);
    };
    for (const [el, r] of [...entry.subparts]) {
      if (!el.isConnected || !artSource.contains(el)) {
        disposeRec(el, r);
        entry.subpartsListDirty = true;
      }
    }
    if (entry.subpartsListDirty || tick - entry.subpartsTick >= 10) {
      const found = Array.from(artSource.querySelectorAll('[data-gpu-subpart], [data-door-leaf]')).filter((el) => topGpuSubpartOf(el, artSource) === el);
      const keep = new Set(found);
      for (const [el, r] of [...entry.subparts]) {
        if (!keep.has(el)) disposeRec(el, r);
      }
      found.forEach((el, i) => {
        const clipHost = el.parentElement?.hasAttribute('clip-path') && el.parentElement !== artSource ? el.parentElement : null;
        let rec = entry.subparts.get(el);
        if (!rec) {
          const holder = new Container({ label: `entity-subpart-${i}`, sortableChildren: false, eventMode: 'none' });
          const inner = new Container({ label: `entity-subpart-inner-${i}`, sortableChildren: false, eventMode: 'none' });
          holder.addChild(inner);
          const view = new NodeSpriteView({
            bank: this.bank, queue: this.queue, sharedDefs: () => this.sharedDefsText.current, label: `entity-subpart-sprite`,
            isValid: () => Boolean(el.isConnected && entry.artSource?.contains(el)),
            serialize: () => {
              if (!el.isConnected) return null;
              return { markup: serializeElementLocalMarkup(el, { skipMirrorGlass: true, skipRootOpacity: true, exclude: (n) => n !== el && isGpuSubpartNode(n) }), box: safeBBox(el) };
            },
          });
          inner.addChild(view.root);
          entry.holder.addChild(holder);
          rec = { holder, inner, view, clipHost, maskSig: '' };
          entry.subparts.set(el, rec);
        }
        rec.holder.zIndex = 10 + i;
      });
      entry.holder.sortableChildren = entry.subparts.size > 0;
      entry.subpartsListDirty = false;
      entry.subpartsTick = tick;
    }
    if (entry.subparts.size === 0) { entry.subpartsAlphaDirty = false; return; }
    const refreshM = entry.subpartsMatrixDirty || entry.matrixDirty || tick % 3 === 0;
    entry.subpartsMatrixDirty = false;
    for (const [el, r] of entry.subparts) {
      if (refreshM) {
        r.holder.setFromMatrix(toPixiMatrix(matrixRelativeTo(r.clipHost ?? artSource, artSource)));
        r.inner.setFromMatrix(toPixiMatrix(matrixRelativeTo(el, r.clipHost ?? artSource)));
      }
      if (r.clipHost) {
        const cpAttr = r.clipHost.getAttribute('clip-path') ?? '';
        const maskSig = `${cpAttr}`;
        if (maskSig !== r.maskSig || !this.svg) {
          r.maskSig = maskSig;
          const m = this.buildLocalClipMask(r.clipHost, r.holder);
          r.holder.mask = m;
        }
      }
      if (entry.subpartsAlphaDirty || tick % 6 === 0 || !r.view.sprite.visible) {
        const df = subtreeDisplayFactor(el, artSource);
        r.view.setDisplayVisible(df.displayed);
        r.view.setDisplayAlpha(df.opacity);
      }
      r.view.sync();
    }
    entry.subpartsAlphaDirty = false;
  }

  /** 把元素引用的 userSpaceOnUse <clipPath> rect/ellipse 转成指定容器本地坐标的 Graphics 蒙版 */
  private buildLocalClipMask(refEl: Element, targetHolder: Container): Graphics | null {
    const cp = refEl.getAttribute('clip-path') ?? '';
    const m = cp.match(/url\(#([^)]+)\)/);
    if (!m || !this.svg) return null;
    const cpEl = Array.from(this.svg.querySelectorAll('clipPath')).find((c) => c.id === m[1]);
    if (!cpEl) return null;
    const rectEl = cpEl.querySelector('rect');
    const ellEl = cpEl.querySelector('ellipse');
    // clipPath 默认 userSpaceOnUse 位于引用它的 <g clip-path>（= holder 所在本地空间）坐标系，直接绘制即可
    const toLocal = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
    const mkG = (): Graphics => new Graphics({ eventMode: 'none' });
    if (rectEl) {
      const x = Number(rectEl.getAttribute('x') ?? 0), y = Number(rectEl.getAttribute('y') ?? 0);
      const w = Number(rectEl.getAttribute('width') ?? 0), h = Number(rectEl.getAttribute('height') ?? 0);
      const pts = [
        applyPlainMatrix(toLocal, x, y), applyPlainMatrix(toLocal, x + w, y),
        applyPlainMatrix(toLocal, x, y + h), applyPlainMatrix(toLocal, x + w, y + h),
      ];
      const minX = Math.min(...pts.map((p) => p.x)), minY = Math.min(...pts.map((p) => p.y));
      const maxX = Math.max(...pts.map((p) => p.x)), maxY = Math.max(...pts.map((p) => p.y));
      const g = mkG();
      g.rect(minX, minY, maxX - minX, maxY - minY).fill({ color: 0xffffff });
      targetHolder.addChild(g);
      return g;
    }
    if (ellEl) {
      const cx = Number(ellEl.getAttribute('cx') ?? 0), cy = Number(ellEl.getAttribute('cy') ?? 0);
      const rx = Number(ellEl.getAttribute('rx') ?? 1), ry = Number(ellEl.getAttribute('ry') ?? 1);
      const c = applyPlainMatrix(toLocal, cx, cy);
      const g = mkG();
      g.ellipse(c.x, c.y, Math.abs(rx * toLocal.a), Math.abs(ry * toLocal.d)).fill({ color: 0xffffff });
      targetHolder.addChild(g);
      return g;
    }
    return null;
  }

  private destroyEntityEntry(entry: EntityPixiEntry): void {
    if (this.rootToEntity.get(entry.rootEl) === entry) this.rootToEntity.delete(entry.rootEl);
    entry.humanView?.dispose();
    entry.petView?.dispose();
    entry.spriteView.dispose();
    for (const [, r] of entry.subparts) r.view.dispose();
    entry.subparts.clear();
    entry.canopyView?.dispose();
    entry.canopyView = null;
    entry.canopyHolder = null;
    entry.container.removeFromParent();
    entry.container.destroy({ children: true, texture: false, textureSource: false });
  }

  // ───────────────────── 光影（昼夜色温 multiply + 暖灯 add + T 台追光） ─────────────────────

  private syncLighting(): void {
    const svg = this.svg!;
    let dark = 0;
    if (typeof getComputedStyle === 'function') {
      const raw = svg.style.getPropertyValue('--tw-dark') || getComputedStyle(svg).getPropertyValue('--tw-dark');
      const parsed = Number.parseFloat(raw);
      if (Number.isFinite(parsed)) dark = Math.max(0, Math.min(1, parsed));
    }
    const phase = svg.dataset.townPhase ?? '';
    // 室内世界（小屋、银行、美容院、公交大堂、超市室内）不乘户外蓝灰月光遮罩，保持马卡龙绘本本色通透，暖光由室内灯光承担
    const indoorWorld = svg.classList.contains('room-svg')
      || svg.classList.contains('bank-entities-svg')
      || svg.classList.contains('beauty-world-svg')
      || svg.classList.contains('bus-company-entities-svg')
      || Boolean(svg.querySelector('.tw-night-indoor'));
    if (indoorWorld) {
      this.lightingTint.visible = false;
      return;
    }
    if (svg.classList.contains('is-night') || phase === 'night' || phase === 'late_night') dark = Math.max(dark, 0.42);
    const evening = svg.classList.contains('is-evening') || phase === 'dusk' || phase === 'dawn';
    const b = this.viewWorldBox;
    this.lightingTint.position.set(b.minX - 8, b.minY - 8);
    this.lightingTint.scale.set((b.maxX - b.minX + 16) / (this.lightingTint.texture.width || 16), (b.maxY - b.minY + 16) / (this.lightingTint.texture.height || 16));

    // 通透色温：浅蓝紫高明度月光 / 蜜桃暮色轻 multiply（严禁深灰洗灰），暖黄窗灯/路灯由 lighting 层辉光接管
    if (dark > 0.02) {
      this.lightingTint.visible = true;
      this.lightingTint.tint = 0xc8d6ff;
      this.lightingTint.alpha = Math.min(0.38, 0.12 + dark * 0.55);
      this.lightingTint.blendMode = 'multiply';
    } else if (evening) {
      this.lightingTint.visible = true;
      this.lightingTint.tint = 0xffc8a6;
      this.lightingTint.alpha = 0.24;
      this.lightingTint.blendMode = 'multiply';
    } else {
      this.lightingTint.visible = false;
    }
  }

  /** 舞台 / 时尚馆 T 台追光光斑（共享 glow 径向柔光纹理 + screen 混合，柔边暖光绝不出现方形光块） */
  setRunwaySpotlights(active: boolean, points: ReadonlyArray<{ x: number; y: number; color?: number; alpha?: number; scaleX?: number; scaleY?: number }> = []): void {
    if (!active || !motionOn()) {
      for (const [, sp] of this.spotlights) sp.visible = false;
      return;
    }
    const glowTex = acquireFxTextures().get('glow') ?? Texture.WHITE;
    const list = points.length > 0 ? points : [{ x: 300, y: 300, color: 0xfff3c4, alpha: 0.5 }, { x: 500, y: 300, color: 0xffe4f3, alpha: 0.45 }];
    while (this.spotlights.size < list.length) {
      const key = `spot-${this.spotlights.size}`;
      const s = new Sprite({ texture: glowTex, eventMode: 'none', label: key });
      s.anchor.set(0.5, 0.5);
      s.blendMode = 'screen';
      s.zIndex = 100 + this.spotlights.size;
      this.layers.lighting.addChild(s);
      this.spotlights.set(key, s);
    }
    let i = 0;
    for (const [, sp] of this.spotlights) {
      const p = list[i];
      if (!p) { sp.visible = false; continue; }
      sp.visible = true;
      sp.texture = glowTex;
      sp.position.set(p.x, p.y);
      sp.tint = p.color ?? 0xfff0c2;
      sp.alpha = p.alpha ?? 0.5;
      const tw = glowTex.width || 64;
      sp.scale.set((p.scaleX ?? 300) / tw, (p.scaleY ?? 300) / tw);
      i += 1;
    }
  }

  // ───────────────────── Occlusion Fade（仅主角 / 跟随宠物触发） ─────────────────────

  /** 注册或更新一个遮挡区域（屋顶 / 树冠），传 markup 时切片成独立前景精灵，否则只控制已传节点 */
  registerOccluder(opts: { readonly id: string; readonly bounds: WorldBox; readonly fadeSortY: number; readonly markup?: string }): void {
    const existing = this.occluders.get(opts.id);
    if (existing && !opts.markup) {
      existing.occluded = false;
      return;
    }
    if (existing) {
      existing.view?.dispose();
      this.occluders.delete(opts.id);
    }
    let view: NodeSpriteView | null = null;
    if (opts.markup !== undefined) {
      const markup = opts.markup;
      view = new NodeSpriteView({
        bank: this.bank, queue: this.queue, sharedDefs: () => this.sharedDefsText.current, label: `occluder-${opts.id}`,
        serialize: () => ({ markup, box: opts.bounds }),
      });
      view.root.zIndex = opts.fadeSortY + 100_000;
      this.layers.foreground.addChild(view.root);
      view.sync();
    }
    this.occluders.set(opts.id, {
      id: opts.id, view, customNode: null, bounds: opts.bounds, fadeSortY: opts.fadeSortY, occluded: false,
    });
  }

  removeOccluder(id: string): void {
    const o = this.occluders.get(id);
    if (!o) return;
    o.view?.dispose();
    this.occluders.delete(id);
  }

  /** 提交主角（与跟随宠物）世界脚点：只有它们会触发屋顶/树冠 alpha:0.38 淡化，NPC 不传入防频闪 */
  updateOcclusion(hero: { x: number; y: number } | null, pet?: { x: number; y: number } | null): void {
    for (const o of this.occluders.values()) {
      const node = o.view?.root ?? o.customNode;
      if (!node) continue;
      const hitOne = (p: { x: number; y: number }): boolean =>
        p.x >= o.bounds.x && p.x <= o.bounds.x + o.bounds.width &&
        p.y >= o.bounds.y && p.y <= o.fadeSortY;
      const shouldFade = (hero !== null && hitOne(hero)) || (pet != null && hitOne(pet));
      if (shouldFade !== o.occluded) {
        o.occluded = shouldFade;
        this.motionRunner.fadeOcclusion(node, shouldFade);
      }
    }
  }

  private syncOcclusionAlpha(): void {
    // motionRunner 由 SceneScope rAF 自驱；此处只兜底非 motionOn 立即到位
    if (!motionOn()) {
      for (const o of this.occluders.values()) {
        const n = o.view?.root ?? o.customNode;
        if (n) n.alpha = o.occluded ? 0.38 : 1;
      }
    }
  }

  // ───────────────────── GPU 拖拽预览层（0 DOM 修改 / 0 重栅格化跟手） ─────────────────────

  setDragPreview(innerSvg: string | null, viewBox?: WorldBox, pos?: { x: number; y: number; scale?: number; alpha?: number }): void {
    if (!innerSvg) {
      this.dragRoot.visible = false;
      return;
    }
    const box = viewBox ?? this.dragRawBox;
    const prevBox = this.dragRawBox;
    const boxChanged = !prevBox || box.x !== prevBox.x || box.y !== prevBox.y || box.width !== prevBox.width || box.height !== prevBox.height;
    if (innerSvg !== this.dragRawMarkup || boxChanged) {
      this.dragRawMarkup = innerSvg;
      this.dragRawBox = { x: box.x, y: box.y, width: box.width, height: box.height };
      this.dragSprite.markContentDirty();
      this.dragSprite.sync();
    }
    this.dragRoot.visible = true;
    if (pos) {
      // viewBox 的左上角对齐到指针目标点偏移：默认把 box 中心对齐 pos
      this.dragRoot.position.set(pos.x - (box.x + box.width / 2), pos.y - (box.y + box.height / 2));
      const sc = pos.scale ?? 1;
      this.dragRoot.scale.set(sc, sc);
      this.dragRoot.alpha = pos.alpha ?? 0.92;
    }
  }

  setSnapHighlight(rect: WorldBox | null, valid = true, contactRing?: { x: number; y: number; rx: number }): void {
    if (!rect && !contactRing) {
      if (this.snapGraphics) this.snapGraphics.visible = false;
      return;
    }
    if (!this.snapGraphics) {
      void import('pixi.js').then(({ Graphics }) => {
        if (this.disposed) return;
        const g = new Graphics({ label: 'magnetic-grid-highlight', eventMode: 'none' });
        g.zIndex = 999_999;
        this.layers['drag-preview'].addChild(g);
        this.snapGraphics = g;
      });
      return;
    }
    const g = this.snapGraphics;
    g.clear();
    g.visible = true;
    if (rect) {
      g.roundRect(rect.x, rect.y, rect.width, rect.height, 6).fill({ color: valid ? 0x34d399 : 0xfb7185, alpha: 0.2 })
        .stroke({ width: 2, color: valid ? 0x10b981 : 0xe11d48, alpha: 0.9 });
    }
    if (contactRing) {
      g.ellipse(contactRing.x, contactRing.y, contactRing.rx, contactRing.rx * 0.35).stroke({ width: 2, color: 0xfde047, alpha: 0.9 });
    }
  }

  /** 共享可见时钟驱动的 GSAP 时间线执行器（场景家具果冻回弹 / 门柜弹性 / 拖拽手感统一入口，无需各自建 rAF） */
  get motion(): ReturnType<typeof createMotionRunner> {
    return this.motionRunner;
  }

  /** 按实体 id 取 Pixi 容器（不存在或已销毁返回 null），供 GSAP 直接做矩阵级微反馈 */
  getEntityContainer(entityId: string): Container | null {
    const e = this.entityViews.get(entityId);
    return e && !e.container.destroyed ? e.container : null;
  }

  /** 当前视口世界包围盒（只读快照副本） */
  get currentViewWorldBox(): { minX: number; minY: number; maxX: number; maxY: number } {
    const b = this.viewWorldBox;
    return { minX: b.minX, minY: b.minY, maxX: b.maxX, maxY: b.maxY };
  }

  /** 当前绑定的世界 <svg>（只读，供纯数学坐标换算） */
  get worldSvg(): SVGSVGElement | null {
    return this.svg;
  }

  /** 供 GSAP 果冻/过冲微反馈使用的精灵包装节点（不承载 setFromMatrix 世界矩阵，绝不被帧同步覆写 scale/skew） */
  getEntityJuiceNodeByDomRoot(root: Element | null | undefined): Container | null {
    const c = this.getEntityContainerByDomRoot(root);
    if (!c) return null;
    for (const [, e] of this.entityViews) {
      if (e.container === c) {
          if (e.humanView && !e.humanView.root.destroyed) return e.humanView.root;
          return e.spriteView?.root && !e.spriteView.root.destroyed ? e.spriteView.root : e.container;
        }
    }
    return c;
  }

  /** 按 DOM 美术根节点反查 Pixi 实体容器（兼容 adoptStatic 与动态实体） */
  getEntityContainerByDomRoot(root: Element | null | undefined): Container | null {
    if (!root) return null;
    const direct = this.rootToEntity.get(root);
    if (direct && !direct.container.destroyed) return direct.container;
    for (const [, e] of this.entityViews) {
      if (e.rootEl === root || (e.rootEl && root.contains(e.rootEl))) return e.container.destroyed ? null : e.container;
    }
    return null;
  }

  /** 供 SceneRenderer 显式移除实体时即时清理 */
  removeEntity(id: string): void {
    const entry = this.entityViews.get(id);
    if (!entry) return;
    this.destroyEntityEntry(entry);
    this.entityViews.delete(id);
  }

  /** 绑定世界几何注册表用于纯数学拾取 */
  bindGeometry(registry: import('../../../core/scene/entityRegistry').EntityGeometryRegistry, mapId: string): void {
    this.hitResolver.bindGeometry(registry, mapId);
  }

  renderFrame(): void {
    if (this.disposed || !this.app || this.contextLost) return;
    if (ACTIVE_WORLD_OWNER && ACTIVE_WORLD_OWNER !== this) return;
    if (!this.worldRoot.visible) this.worldRoot.visible = true;
    try {
      this.app.renderer.render(this.app.stage);
      this.renderCount += 1;
      // 首帧成功上屏后才把原 SVG 世界切为 opacity:0 极薄命中代理（零白屏切换）
      if (this.svg && this.svg.style.opacity !== '0' && this.svg.isConnected) {
        this.activateSvgHitProxy(this.svg);
      }
    } catch {
      // context 丢失瞬间忽略单次 render 异常，webglcontextrestored 后自动恢复
    }
  }

  private activateSvgHitProxy(svg: SVGSVGElement): void {
    if (svg.style.opacity !== '0') svg.style.opacity = '0';
    if (!svg.classList.contains('pixi-hit-proxy')) svg.classList.add('pixi-hit-proxy');
    svg.dataset.pixiSingleTrack = '1';
  }

  private teardownDomBindings(): void {
    this.observer?.disconnect();
    this.observer = null;
    for (const obs of this.extraObservers) obs.disconnect();
    this.extraObservers.clear();
    this.rootToEntity.clear();
    for (const [, e] of this.entityViews) this.destroyEntityEntry(e);
    this.entityViews.clear();
    for (const [, le] of this.layerEntries) {
      le.tiles?.dispose();
      for (const [, ne] of le.nodeViews) ne.view.dispose();
      this.destroyWindowViewClip(le);
    }
    this.layerEntries.clear();
    this.mirrorPool?.dispose();
    this.mirrorPool = null;
    this.ySortedClipMask?.destroy();
    this.ySortedClipMask = null;
    this.transitionVeil?.destroy();
    this.transitionVeil = null;
    if (this.svg) {
      this.svg.style.opacity = '';
      this.svg.classList.remove('pixi-hit-proxy');
      delete this.svg.dataset.pixiSingleTrack;
    }
  }

  stats(): PixiWorldRendererStats {
    let humanCount = 0;
    let petCount = 0;
    for (const e of this.entityViews.values()) {
      if (e.kind === 'human') humanCount += 1;
      else if (e.kind === 'pet') petCount += 1;
    }
    let tileResident = 0;
    let tileLoaded = 0;
    for (const le of this.layerEntries.values()) {
      if (le.tiles) {
        tileResident += le.tiles.residentTileCount;
        tileLoaded += le.tiles.loadedTileCount;
      }
    }
    const humanRigDebug: PixiWorldRendererStats['humanRigDebug'] = [];
    for (const e of this.entityViews.values()) {
      if (e.humanView) humanRigDebug.push({ id: e.id, ...e.humanView.debugState(), poseLocked: e.lastSnap?.poseLocked });
    }
    const layerBreakdown = [...this.layerEntries.values()].map((le) => {
      let vis = 0;
      for (const ne of le.nodeViews.values()) if (ne.view.sprite.visible) vis += 1;
      return { name: le.name, tileable: le.tileable, tilesResident: le.tiles?.residentTileCount ?? 0, tilesLoaded: le.tiles?.loadedTileCount ?? 0, nodeViews: le.nodeViews.size, visibleNodeSprites: vis };
    });
    return {
      active: this.ready && !this.disposed,
      contextCount: this.app ? 1 : 0,
      contextLost: this.contextLost,
      contextRestoreCount: this.contextRestoreCount,
      renderCount: this.renderCount,
      layerNames: PIXI_WORLD_LAYER_NAMES,
      entityViewCount: this.entityViews.size,
      humanCount,
      petCount,
      tileResident,
      tileLoaded,
      fx: this.worldFx.stats(),
      textureBank: this.bank.stats(),
      rigTextureCache: getSharedActorTextureCache().stats(),
      lastTimings: this.lastTimings,
      mirrorCount: this.mirrorPool?.activeCount ?? 0,
      screenFxActive: sharedScreenFx.layer.activeCount,
      humanRigDebug: humanRigDebug.slice(0, 4),
      layerBreakdown,
    };
  }

  /** 自检门禁：N 轮 WebGL context lost / restored 恢复与纹理显存不增长检查 */
  async selfCheckContextRecovery(rounds = 20): Promise<{ passed: boolean; roundsCompleted: number; failures: string[]; contextRestoreCount: number; bankBytesBefore: number; bankBytesAfter: number }> {
    const failures: string[] = [];
    if (!this.app) return { passed: false, roundsCompleted: 0, failures: ['Pixi Application 未初始化'], contextRestoreCount: 0, bankBytesBefore: 0, bankBytesAfter: 0 };
    const ctxSys = (this.app.renderer as unknown as { context: { extensions: { loseContext?: { loseContext(): void; restoreContext(): void } }; forceContextLoss?(): void; isContextLost?: boolean } }).context;
    const gl = (this.app.renderer as unknown as { gl: WebGLRenderingContext }).gl;
    const loseExt = ctxSys?.extensions?.loseContext ?? gl.getExtension('WEBGL_lose_context');
    if (!loseExt) return { passed: false, roundsCompleted: 0, failures: ['WEBGL_lose_context 扩展不可用'], contextRestoreCount: this.contextRestoreCount, bankBytesBefore: this.bank.stats().bytes, bankBytesAfter: this.bank.stats().bytes };

    const bankBytesBefore = this.bank.stats().bytes;
    let completed = 0;
    for (let i = 0; i < rounds; i += 1) {
      try {
        if (ctxSys.forceContextLoss) ctxSys.forceContextLoss();
        else loseExt.loseContext();
        await waitMs(45);
        loseExt.restoreContext();
        // 等待 contextrestored 事件标志清零
        const t0 = performance.now();
        while (this.contextLost && performance.now() - t0 < 3000) await waitMs(30);
        await waitMs(60);
        this.renderFrame();
        if (this.contextLost || (gl && typeof gl.isContextLost === 'function' && gl.isContextLost())) {
          failures.push(`第 ${i + 1} 轮上下文未恢复`);
          break;
        }
        completed += 1;
      } catch (err) {
        failures.push(`第 ${i + 1} 轮异常：${String(err)}`);
        break;
      }
    }
    const bankBytesAfter = this.bank.stats().bytes;
    if (this.bank.stats().bytes > this.bank.maxBytes + 1024) failures.push('纹理缓存超预算');
    return {
      passed: failures.length === 0 && completed === rounds,
      roundsCompleted: completed,
      failures,
      contextRestoreCount: this.contextRestoreCount,
      bankBytesBefore,
      bankBytesAfter,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this._disposed = true;
    if (ACTIVE_WORLD_OWNER === this) ACTIVE_WORLD_OWNER = null;
    this.mirrorPool?.dispose();
    this.mirrorPool = null;
    for (const [, e] of this.entityViews) this.destroyEntityEntry(e);
    this.entityViews.clear();
    for (const le of this.layerEntries.values()) {
      le.tiles?.dispose();
      for (const [, ne] of le.nodeViews) ne.view.dispose();
    }
    this.layerEntries.clear();
    for (const [, o] of this.occluders) o.view?.dispose();
    this.occluders.clear();
    this.dragSprite.dispose();
    this.worldFx.dispose();
    LIVE_WORLD_RENDERERS.delete(this);
    this.scope.dispose();
    this.observer?.disconnect();
    this.observer = null;
    for (const obs of this.extraObservers) obs.disconnect();
    this.extraObservers.clear();
    this.rootToEntity.clear();
    if (this.app) {
      const canvas = this.app.canvas as HTMLCanvasElement;
      canvas.removeEventListener('webglcontextlost', this.handleContextLost, false);
      canvas.removeEventListener('webglcontextrestored', this.handleContextRestored, false);
      this.worldRoot.removeFromParent();
      if (this.canvasHost && canvas.parentElement === this.canvasHost) {
        // 把共享 canvas 交回全屏 FX 宿主或从 DOM 卸下（保留给后续世界场景复用，绝不 destroy 共享 Application）
        canvas.remove();
        this.canvasHost.remove();
      }
    }
    if (this.ownsCanvasShare) {
      this.ownsCanvasShare = false;
      notifyWorldCanvasOwnership(-1);
    }
    if (this.svg) {
      this.svg.style.opacity = '';
      this.svg.classList.remove('pixi-hit-proxy');
      delete this.svg.dataset.pixiSingleTrack;
    }
    this.svg = null;
    this.canvasHost = null;
  }
}


function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
