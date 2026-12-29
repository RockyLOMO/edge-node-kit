/**
 * 统一 SVG 世界渲染协调器（SceneRenderer / WorldRenderPort，Doc 39 §3.1–§3.3 & §4.1）。
 *
 * 核心职责：
 * - 统一 6 层世界语义（environment / static-objects / y-sorted / foreground / fx / interaction）；
 * - 稳定实体 key → 根节点与子部件索引（零热循环 querySelector）；
 * - Dirty 位掩码合并更新（Transform / FacingPose / Appearance / Attachment / State / Content / Depth / Visibility）；
 * - 同值跳过写入（setAttrIfChanged / setDatasetIfChanged / setClassIfChanged），零无效 DOM 写入；
 * - 严格尊重姿态锁定（poseLocked 期间忽略普通移动 transform/facing 覆盖）；
 * - 增量 Y-Sort + 稳定 tie-break（按 sortY → depthPriority → mountOrder，顺序未变零 DOM 移动，变化仅 insertBefore）；
 * - 基于实体世界包围盒与相机矩形的迟滞可见性裁剪（enterMargin / exitMargin，不停止屏外模拟与逻辑，回屏即同步）；
 *   43 号 §7：裁剪按均匀格空间索引查候选（静态 / 动态分开，格长 640），镜头移动时只重算候选里的实体，
 *   和「已经可见」的集合做差分；实体卸载、裁剪都不影响它的状态；
 * - 与 SceneRuntime 的 commit 阶段及 RenderDebugStats 无缝集成；
 * - 57 号 R2：角色（玩家 / 居民 / 宠物 / 动物）经 ActorPoseSnapshot 提交（addActor / updateActor），
 *   脚点、排序、朝向、比例、包围盒和这一帧真实走过的路由 npcProjection.actorPoseSnapshot 一处算好，场景不再手拼。
 */
import type { FacingDir } from '../../../core/types';
import type { Vec2 } from '../../../core/home/roomNav';
import type { ActorGaitState } from '../movement/footprintLayer';
import {
  isRenderDiagnosticsEnabled,
  trackResourceLifecycle,
  type SceneRenderStatsCollector,
} from './renderDiagnostics';
import { SpatialGrid, type SpatialBox } from '../navigation/spatialGrid';
import { compareSceneDepth, type SceneDepthOrder } from './sceneDepth';
import { SvgArtStore } from './svgArtStore';

/** 空间索引的格子边长（世界单位）：43 号 §7 的初始值，6600×5000 的小镇是 11×8 格 */
export const SPATIAL_CHUNK = 640;

export const WORLD_LAYER_ORDER = [
  'environment',
  'ground-fx',
  'static-objects',
  'y-sorted',
  'foreground',
  'fx',
  'interaction',
] as const;

export type WorldLayerId = (typeof WORLD_LAYER_ORDER)[number];

export const enum DirtyFlag {
  None = 0,
  Transform = 1 << 0,
  FacingPose = 1 << 1,
  Appearance = 1 << 2,
  Attachment = 1 << 3,
  State = 1 << 4,
  Content = 1 << 5,
  Depth = 1 << 6,
  Visibility = 1 << 7,
  /** 49 号 §5：步态快照（与脚印同一个相位），提交时更新腿脚 / 手臂的局部 transform */
  Gait = 1 << 8,
  All = (1 << 9) - 1,
}

export interface WorldBoundingBox {
  /** 相对实体锚点 (x, y) 的局部包围盒偏移 */
  readonly offsetX: number;
  readonly offsetY: number;
  readonly width: number;
  readonly height: number;
}

export interface RenderEntitySnapshot {
  readonly id: string;
  readonly assetId: string;
  readonly layer?: WorldLayerId;
  readonly x: number;
  readonly y: number;
  readonly sortY: number;
  /** 同 sortY 时的确定性深度优先级（默认 0；数值越大越靠前） */
  readonly depthPriority?: number;
  readonly visible: boolean;
  readonly facing?: FacingDir;
  readonly flipX?: 1 | -1;
  readonly walking?: boolean;
  readonly jogging?: boolean;
  /** 49 号 §3.1：这一程在蹦跳（人物动作菜单的 Skip 开关） */
  readonly skipping?: boolean;
  readonly bobY?: number;
  readonly scaleX?: number;
  readonly scaleY?: number;
  readonly rotationDeg?: number;
  /** 姿态锁定（坐/卧/浴/离场期间禁止普通移动覆盖位置和朝向） */
  readonly poseLocked?: boolean;
  /** 76 号：静态姿态美术纹理展示开关（与位置锁定解耦：true 时 Pixi 用姿态纹理而非步态 rig，但不锁坐标） */
  readonly staticPoseArt?: boolean;
  /**
   * 49 号 §5：步态快照（来自 FootprintLayer.gaitOf，对象稳定）。动作和收势期间每帧更新，静止后等下一次变化；
   * 省略或 null = 这个人物不做步态（宠物、坐姿、乘车等）。
   */
  readonly gait?: ActorGaitState | null;
  /** 外观缓存键（变更才触发局部外观子树更新） */
  readonly appearanceKey?: string;
  /** 局部视觉状态（开关门、被子、数量等） */
  readonly visualStateKey?: string;
  /** 可选世界包围盒（用于相机可见性裁剪；不提供时默认不裁剪） */
  readonly bounds?: WorldBoundingBox;
  /** 禁用屏外裁剪（例如主角或固定全局地标） */
  readonly neverCull?: boolean;
  /**
   * 57 号 R2：这一帧真实经过的路径点（角色姿态快照带入，引用 motion.trace 不复制）。
   * 渲染器不写 DOM，只原样带着：脚印采样 / 调试层从 getSnapshot 读到的就是提交上来的那一份。
   */
  readonly trace?: readonly Vec2[];
}

/**
 * 57 号 R2：角色（玩家 / 居民 / 宠物 / 动物）每帧的姿态快照——由 npcProjection.actorPoseSnapshot 一处构建，
 * 六个场景不再各自手拼同一套投影。脚点是真实落地的那一点（世界坐标），sortY 默认就是它；
 * scale 是画面比例（世界单位 / 美术单位），包围盒按它从美术画布算出来；trace 是这一帧真实经过的路径点。
 * 姿态锁（坐 / 卧 / 浴）时正面朝下、不翻转、不做步态。
 */
export interface ActorPoseSnapshot {
  readonly id: string;
  /** 画面脚点（世界；宠物被抬到床 / 桌面上时 y 已减去抬高量） */
  readonly x: number;
  readonly y: number;
  readonly sortY: number;
  readonly facing: FacingDir;
  readonly flipX: 1 | -1;
  readonly walking: boolean;
  readonly jogging?: boolean;
  readonly skipping?: boolean;
  readonly poseLocked: boolean;
  readonly gait: ActorGaitState | null;
  readonly trace: readonly Vec2[];
  readonly scale: number;
  readonly bounds: WorldBoundingBox;
}

export type RenderEntityPatch = Partial<Omit<RenderEntitySnapshot, 'id'>> & {
  /** 强制覆盖 poseLocked（仅在进入/离开锁定姿态本身时使用） */
  readonly force?: boolean;
};

export type MountedEntitySubparts = {
  readonly root: SVGElement;
  readonly flipEl?: SVGElement | null;
  readonly animEl?: SVGElement | null;
  readonly appearanceKey?: string;
} & (
  | { readonly artEl?: SVGElement | null; readonly parkOffscreen?: false }
  /** Only a separate, non-interactive visual part of a bounded static entity may leave the viewport. */
  | { readonly artEl: SVGElement; readonly parkOffscreen: true }
);

export interface EntityHooks {
  /** 外观 key 变更时的局部子树更新钩子（不重建根节点身份） */
  readonly onUpdateAppearance?: (entry: MountedEntitySubparts, snap: RenderEntitySnapshot) => void;
  /** 局部状态 key 变更时的增量更新钩子 */
  readonly onUpdateState?: (entry: MountedEntitySubparts, snap: RenderEntitySnapshot) => void;
  /** 可见性（进出视口）变更时的装饰动画暂停/恢复钩子 */
  readonly onVisibilityChange?: (entry: MountedEntitySubparts, onScreen: boolean, snap: RenderEntitySnapshot) => void;
}

export interface CameraViewRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface WorldRenderPort {
  add(entity: RenderEntitySnapshot, subparts: MountedEntitySubparts, hooks?: EntityHooks): void;
  update(id: string, patch: RenderEntityPatch): void;
  remove(id: string): void;
  has(id: string): boolean;
  getNode(id: string): SVGElement | null;
  setCameraRect(rect: CameraViewRect | null): void;
  flush(): void;
  dispose(): void;
}

export interface StaticNodeOptions {
  /** Full visual extent in world units. When absent, measure the mounted SVG once, including its children. */
  readonly bounds?: CameraViewRect;
  readonly padding?: number;
  readonly artEl?: SVGElement | null;
  readonly appearanceKey?: string;
  readonly onVisibilityChange?: EntityHooks['onVisibilityChange'];
}

interface InternalEntityRecord {
  readonly adopted: boolean;
  snapshot: RenderEntitySnapshot;
  readonly subparts: MountedEntitySubparts;
  readonly hooks?: EntityHooks;
  readonly mountOrder: number;
  dirty: number;
  onScreen: boolean;
  /** 在空间索引里（有包围盒、允许裁剪）；不在索引里的实体永远算在屏上 */
  indexed: boolean;
  // 缓存上次实际写入 DOM 的属性值，实现严格同值跳过
  lastTransform: string;
  lastFlipTransform: string;
  lastAnimTransform: string;
  lastDisplay: string;
  lastFacing: string;
  lastSortYStr: string;
  lastWalking: boolean | null;
  lastJogging: boolean | null;
  lastSkipping: boolean | null;
  lastOffscreen: boolean | null;
  lastAppliedAppearanceKey: string;
  pendingArt?: () => string;
  lastAppliedStateKey: string;
}

export interface SceneRendererOptions {
  readonly svg?: SVGSVGElement | null;
  readonly diagnostics?: SceneRenderStatsCollector;
  /** 进入视口缓冲（世界单位，默认 96） */
  readonly cullEnterMargin?: number;
  /** 离开视口缓冲（必须大于 enterMargin 避免边缘抖动，默认 144） */
  readonly cullExitMargin?: number;
}

/** 同值跳过属性写入 */
export function setAttrIfChanged(
  el: Element,
  attr: string,
  value: string | null,
  diagnostics?: SceneRenderStatsCollector,
): boolean {
  const cur = el.getAttribute(attr);
  if (value === null) {
    if (cur === null) {
      diagnostics?.recordAttrWrite(false);
      return false;
    }
    el.removeAttribute(attr);
    diagnostics?.recordAttrWrite(true);
    return true;
  }
  if (cur === value) {
    diagnostics?.recordAttrWrite(false);
    return false;
  }
  el.setAttribute(attr, value);
  diagnostics?.recordAttrWrite(true);
  return true;
}

/** 仅当相机 viewBox 实际变化时写入 SVG viewBox 属性 */
export function setViewBoxIfChanged(
  svg: SVGSVGElement | null,
  x: number,
  y: number,
  w: number,
  h: number,
  diagnostics?: SceneRenderStatsCollector,
): boolean {
  if (!svg) return false;
  const next = `${x.toFixed(1)} ${y.toFixed(1)} ${w.toFixed(1)} ${h.toFixed(1)}`;
  return setAttrIfChanged(svg, 'viewBox', next, diagnostics);
}

/**
 * 公共增量 Y-Sort 算法：
 * - 按 `(sortY, depthPriority, mountOrder)` 做稳定世界脚点排序；
 * - 先校验是否已严格有序，有序则零 DOM 移动；
 * - 乱序时仅对偏离位置的动态节点调用 `insertBefore`，不触碰静止设施节点身份。
 */
export function incrementalSortLayerChildren(
  layer: Element,
  getOrder: (el: Element) => SceneDepthOrder,
  candidates?: readonly Element[],
): number {
  if (layer.children.length < 2) return 0;
  const changed = candidates?.filter(node => node.parentNode === layer);
  if (changed) {
    // Any new inversion touches a changed node. Check the original neighbors before moving any of them.
    const outOfOrder = changed.some(node => {
      const prev = node.previousElementSibling;
      const next = node.nextElementSibling;
      const order = getOrder(node);
      return (prev && compareSceneDepth(getOrder(prev), order) > 0)
        || (next && compareSceneDepth(order, getOrder(next)) > 0);
    });
    if (!outOfOrder) return 0;
  }

  const entries = Array.from(layer.children, node => ({ node, order: getOrder(node) }));
  let allowedToMove = changed ? new Set(changed) : undefined;
  if (allowedToMove) {
    const fixed = entries.filter(({ node }) => !allowedToMove!.has(node));
    if (fixed.some(({ order }, index) => index > 0 && compareSceneDepth(fixed[index - 1]!.order, order) > 0)) {
      allowedToMove = undefined;
    }
  }
  entries.sort((a, b) => compareSceneDepth(a.order, b.order));

  // Insert against the final order, so two movers crossing the same fixed node in one frame cannot leave a stale inversion.
  let moved = 0;
  let next: Element | null = null;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const { node } = entries[index]!;
    if ((!allowedToMove || allowedToMove.has(node)) && node.nextElementSibling !== next) {
      layer.insertBefore(node, next);
      moved += 1;
    }
    next = node;
  }
  return moved;
}

export class SceneRenderer implements WorldRenderPort {
  private svg: SVGSVGElement | null = null;
  private artStore?: SvgArtStore;
  private readonly layers = new Map<WorldLayerId, SVGGElement>();
  private readonly entities = new Map<string, InternalEntityRecord>();
  private readonly nodeToMountOrder = new WeakMap<Element, number>();
  private readonly nodeToSortY = new WeakMap<Element, number>();
  private readonly nodeToPriority = new WeakMap<Element, number>();
  private readonly dirtyIds = new Set<string>();
  private readonly dirtyDepthParts = new Set<Element>();
  private depthDirty = false;
  private initialDepthSort = false;
  private cameraRect: CameraViewRect | null = null;
  private cameraDirty = false;
  private presentationActive = true;
  private lastPixiProxyViewBoxMs = 0;
  private pixiProxySyncViewBox = false;
  private countsDirty = true;
  private mountSeq = 0;
  private disposed = false;
  private readonly diagnostics?: SceneRenderStatsCollector;
  private readonly cullEnterMargin: number;
  private readonly cullExitMargin: number;
  private lastCameraBox = '';
  /** 76 号：统一 Pixi 世界渲染内核（懒加载分包；无 WebGL / 非真实 SVG DOM 环境不加载） */
  private pixiWorld: import('./pixiWorldRenderer').PixiWorldRenderer | null = null;
  private pixiLoadPromise: Promise<import('./pixiWorldRenderer').PixiWorldRenderer | null> | null = null;
  private pixiRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly pendingPixiBackdrops = new Set<SVGSVGElement>();
  private readonly pendingPixiOverlays = new Set<SVGSVGElement>();
  private lastAmbientWeather: { rain?: number; snow?: number; leaves?: number; fireflies?: number } = {};
  /** 静态索引：挂载后没动过的实体（建筑、树、路灯……），只在挂载 / 卸载时变 */
  private readonly staticIndex = new SpatialGrid(SPATIAL_CHUNK);
  /** 动态索引：挂载后位移过的实体（居民、动物、主角），每次位移更新它占用的格子 */
  private readonly dynamicIndex = new SpatialGrid(SPATIAL_CHUNK);
  /** 正在被裁剪的实体里此刻在屏上的 id（镜头移动时和索引查到的候选做差分） */
  private readonly indexedOnScreen = new Set<string>();
  /** 此刻被裁掉的 id（没有相机矩形时要把它们全部放回屏上） */
  private readonly indexedOffScreen = new Set<string>();
  /** 最近一次镜头移动时索引查到的候选个数（诊断用） */
  private lastCullCandidates = 0;

  constructor(opts: SceneRendererOptions = {}) {
    this.diagnostics = opts.diagnostics;
    this.cullEnterMargin = Math.max(16, opts.cullEnterMargin ?? 96);
    this.cullExitMargin = Math.max(this.cullEnterMargin + 24, opts.cullExitMargin ?? 144);
    if (opts.svg) {
      this.attachSvg(opts.svg);
    }
  }

  attachSvg(svg: SVGSVGElement): void {
    if (this.svg && this.svg !== svg) {
      for (const [id, rec] of this.entities) if (rec.adopted || rec.subparts.parkOffscreen) this.remove(id);
      this.artStore?.clear();
    }
    this.svg = svg;
    this.dirtyDepthParts.clear();
    this.lastCameraBox = svg.getAttribute('viewBox') ?? '';
    this.layers.clear();
    for (const id of WORLD_LAYER_ORDER) {
      const layer = svg.querySelector<SVGGElement>(`[data-layer="${id}"]`);
      if (layer) this.layers.set(id, layer);
    }
    // 为 y-sorted 中已存在的静止节点记录稳定挂载序号（保证 tie-break 确定）
    const yLayer = this.layers.get('y-sorted');
    if (yLayer) {
      for (let el = yLayer.firstElementChild; el; el = el.nextElementSibling) {
        if (!this.nodeToMountOrder.has(el)) {
          this.nodeToMountOrder.set(el, ++this.mountSeq);
        }
      }
      this.depthDirty = true;
      this.initialDepthSort = true;
    }
    this.diagnostics?.setRootProvider(() => this.svg);
    if (this.pixiWorld) void this.pixiWorld.attach(svg);
    this.ensurePixiWorld();
  }

  /** A separately mounted moving part (e.g. a sliding pane) shares the entity depth pass. */
  updatePartDepth(part: Element, sortY: number): void {
    if (this.disposed || !Number.isFinite(sortY) || part.parentNode !== this.layers.get('y-sorted')) return;
    if (this.nodeToSortY.get(part) === sortY) return;
    this.nodeToSortY.set(part, sortY);
    this.dirtyDepthParts.add(part);
    this.depthDirty = true;
  }

  getLayer(id: WorldLayerId): SVGGElement | null {
    return this.layers.get(id) ?? null;
  }

  /** 76 号：获取当前 Pixi 世界渲染器（未就绪 / 非 WebGL 环境返回 null） */
  getPixiWorld(): import('./pixiWorldRenderer').PixiWorldRenderer | null {
    return this.pixiWorld;
  }

  /** 76 号：设置世界环境粒子（雨雪 / 落叶 / 萤火），Pixi 懒加载未就绪时先记账，就绪后立即下发 */
  setAmbientWeather(ambient: { rain?: number; snow?: number; leaves?: number; fireflies?: number }): void {
    this.lastAmbientWeather = { ...ambient };
    this.pixiWorld?.worldFx.setAmbient(this.lastAmbientWeather);
  }

  /** 绑定额外静态背景 SVG（如银行 `.bank-bg-host` 背景层）一起进 Pixi 单轨 */
  attachBackdropSvg(svg: SVGSVGElement | null | undefined): void {
    if (!svg) return;
    this.pendingPixiBackdrops.add(svg);
    if (this.pixiWorld) {
      for (const b of this.pendingPixiBackdrops) this.pixiWorld.attachBackdropSvg(b);
      this.pendingPixiBackdrops.clear();
    } else {
      this.ensurePixiWorld();
    }
  }

  /** 绑定小屋 .room-overlay 等透明交互叠层 SVG 到 Pixi drag-preview 层 */
  attachOverlaySvg(svg: SVGSVGElement | null | undefined): void {
    if (!svg) return;
    this.pendingPixiOverlays.add(svg);
    if (this.pixiWorld) {
      for (const o of this.pendingPixiOverlays) this.pixiWorld.attachOverlaySvg(o);
      this.pendingPixiOverlays.clear();
    } else {
      this.ensurePixiWorld();
    }
  }

  private schedulePixiRetry(): void {
    if (this.disposed || this.pixiWorld || this.pixiRetryTimer !== null) return;
    if (this.pixiRetryCount >= 6) return; // 真正无 WebGL 的环境有限重试后保留安全兜底，不无限自旋
    const delay = 200 + this.pixiRetryCount * 200;
    this.pixiRetryCount += 1;
    this.pixiRetryTimer = setTimeout(() => {
      this.pixiRetryTimer = null;
      if (!this.disposed && !this.pixiWorld) this.ensurePixiWorld();
    }, delay);
  }

  private pixiRetryCount = 0;

  private ensurePixiWorld(): void {
    if (this.disposed || this.pixiLoadPromise || this.pixiWorld || !this.svg) return;
    const svg = this.svg;
    if (typeof window === 'undefined' || typeof SVGSVGElement === 'undefined' || !(svg instanceof SVGSVGElement)) return;
    if (typeof svg.getScreenCTM !== 'function' || typeof document === 'undefined' || !document.documentElement) return;

    this.pixiLoadPromise = import('./pixiWorldRenderer').then(async ({ PixiWorldRenderer, getActivePixiWorldRenderer }) => {
      if (this.disposed) return null;
      try {
        Object.defineProperty(globalThis, '__xwPixiWorld', { configurable: true, get: () => getActivePixiWorldRenderer() });
      } catch {
        // 非浏览器只读全局忽略
      }
      // 重试一轮：动态 import / app.init 期间若世界 <svg> 被整屋重绘替换，始终读取最新 this.svg，绝不因此永久放弃 Pixi 单轨
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const currentSvg = this.svg;
        if (this.disposed || !currentSvg || !currentSvg.isConnected) return null;
        const pw = new PixiWorldRenderer();
        this.pixiWorld = pw;
        pw.worldFx.setAmbient(this.lastAmbientWeather);
        for (const b of this.pendingPixiBackdrops) pw.attachBackdropSvg(b);
        this.pendingPixiBackdrops.clear();
        for (const o of this.pendingPixiOverlays) pw.attachOverlaySvg(o);
        this.pendingPixiOverlays.clear();
        let ok = false;
        try {
          ok = await pw.attach(this.svg ?? currentSvg);
        } catch (err) {
          console.warn('[SceneRenderer] Pixi attach threw', err);
        }
        if (this.disposed || this.pixiWorld !== pw) {
          pw.dispose();
          return this.pixiWorld;
        }
        if (ok && pw.stats().active) {
          this.pixiRetryCount = 0;
          for (const b of this.pendingPixiBackdrops) pw.attachBackdropSvg(b);
          this.pendingPixiBackdrops.clear();
          for (const o of this.pendingPixiOverlays) pw.attachOverlaySvg(o);
          this.pendingPixiOverlays.clear();
          return pw;
        }
        pw.dispose();
        this.pixiWorld = null;
      }
      this.schedulePixiRetry();
      return null;
    }).catch((err) => {
      console.warn('[SceneRenderer] Pixi world module/init failed', err);
      this.schedulePixiRetry();
      return null;
    }).finally(() => {
      // 成功后保留引用防重入（此时 this.pixiWorld 非空），失败/放弃必须清空以便后续 attachSvg / 重试重新进入
      if (!this.pixiWorld || this.disposed) this.pixiLoadPromise = null;
    });
  }

  get entityCount(): number {
    return this.entities.size;
  }

  /** A covered world keeps live snapshots and its spatial index. Resume on the host's
   * existing commit so a camera change, positions, appearances and depth become visible together. */
  setPresentationActive(active: boolean): void {
    this.presentationActive = active;
  }

  has(id: string): boolean {
    return this.entities.has(id);
  }

  getNode(id: string): SVGElement | null {
    return this.entities.get(id)?.subparts.root ?? null;
  }

  /** The same live visual source whether visible here or projected into another viewport. */
  getArtNode(id: string): SVGElement | null {
    return this.entities.get(id)?.subparts.artEl ?? null;
  }

  getSnapshot(id: string): RenderEntitySnapshot | null {
    return this.entities.get(id)?.snapshot ?? null;
  }

  /**
   * 登记一个实体（可为新创建节点或已存在于 SVG 内的收养节点）。
   * 若节点尚未挂载且目标层存在，自动挂载到对应层。
   */
  add(entity: RenderEntitySnapshot, subparts: MountedEntitySubparts, hooks?: EntityHooks): void {
    this.mount(entity, subparts, hooks, false);
  }

  /** Index an existing node in place. Parent, transform, static depth, visibility and event handlers stay owned by its author. */
  adoptStatic(id: string, root: SVGGraphicsElement, options: StaticNodeOptions = {}): boolean {
    if (this.disposed || !this.svg) return false;
    const old = this.entities.get(id);
    if (old?.subparts.root === root) return old.adopted;
    if (old && !old.adopted) return false;
    const box = options.bounds ?? staticVisualRect(this.svg, root);
    if (!box || !(box.width > 0 && box.height > 0)) return false;
    const pad = Math.max(0, options.padding ?? 8);
    const bounds = { offsetX: -pad, offsetY: -pad, width: box.width + 2 * pad, height: box.height + 2 * pad };
    this.mount({
      id, assetId: id, layer: 'static-objects', x: box.x, y: box.y, bounds,
      sortY: Number(root.getAttribute('data-sort-y') ?? 0), visible: true, appearanceKey: options.appearanceKey,
    }, { root, artEl: options.artEl }, { onVisibilityChange: options.onVisibilityChange }, true);
    return true;
  }

  private mount(entity: RenderEntitySnapshot, subparts: MountedEntitySubparts, hooks: EntityHooks | undefined, adopted: boolean): void {
    if (this.disposed) return;
    if (subparts.parkOffscreen && (!isIndexable(entity) || subparts.root === subparts.artEl)) {
      throw new Error('Offscreen artwork needs culling bounds and a separate interaction root.');
    }
    if (this.entities.has(entity.id)) {
      this.remove(entity.id);
    }
    // Secondary views can resolve the real entity even while its art lives in defs.
    if (subparts.parkOffscreen) setAttrIfChanged(subparts.artEl, 'data-art-owner', entity.id, this.diagnostics);
    const layerId: WorldLayerId = entity.layer ?? 'y-sorted';
    const layerEl = this.layers.get(layerId);
    if (!adopted && layerEl && subparts.root.parentNode !== layerEl) {
      layerEl.appendChild(subparts.root);
    }

    const mountOrder = this.nodeToMountOrder.get(subparts.root) ?? ++this.mountSeq;
    this.nodeToMountOrder.set(subparts.root, mountOrder);
    if (!adopted) this.nodeToPriority.set(subparts.root, entity.depthPriority ?? 0);

    const onScreen = this.computeOnScreen(entity, !adopted);
    const indexed = isIndexable(entity);
    const id = entity.id;
    if (indexed) {
      this.staticIndex.insert(id, boxOf(entity));
      (onScreen ? this.indexedOnScreen : this.indexedOffScreen).add(id);
    }
    const appearanceKey = entity.appearanceKey ?? subparts.appearanceKey;
    const rec: InternalEntityRecord = {
      snapshot: { ...entity, layer: layerId, appearanceKey },
      subparts,
      hooks,
      mountOrder,
      adopted,
      dirty: adopted ? DirtyFlag.Visibility : DirtyFlag.All,
      onScreen,
      indexed,
      lastTransform: subparts.root.getAttribute('transform') ?? '',
      lastFlipTransform: subparts.flipEl?.getAttribute('transform') ?? '',
      lastAnimTransform: subparts.animEl?.getAttribute('transform') ?? '',
      lastDisplay: (subparts.root as SVGElement & ElementCSSInlineStyle).style?.display ?? '',
      lastFacing: subparts.root.getAttribute('data-facing') ?? '',
      lastSortYStr: subparts.root.getAttribute('data-sort-y') ?? '',
      lastWalking: null,
      lastJogging: null,
      lastSkipping: null,
      lastOffscreen: null,
      lastAppliedAppearanceKey: appearanceKey ?? '',
      lastAppliedStateKey: entity.visualStateKey ?? '',
    };
    this.entities.set(id, rec);
    this.countsDirty = true;
    this.dirtyIds.add(id);
    if (layerId === 'y-sorted') this.depthDirty = true;
    trackResourceLifecycle('created', this.diagnostics);
  }

  /**
   * 57 号 R2：挂一个角色节点（玩家 / 居民 / 宠物 / 动物的统一入口）：位置、朝向、翻转、步态、包围盒都取自姿态快照，
   * 场景只补 assetId 和节点部件。主角和宠物这类永远在屏上的传 neverCull。
   */
  addActor(
    pose: ActorPoseSnapshot,
    mount: {
      readonly assetId: string;
      readonly subparts: MountedEntitySubparts;
      readonly hooks?: EntityHooks;
      readonly neverCull?: boolean;
      readonly visible?: boolean;
    },
  ): void {
    // 没有步态的角色（宠物、坐姿）挂载时不带 gait：和以前场景的 add 一样，不为它建步态绑定
    this.add(
      {
        id: pose.id,
        assetId: mount.assetId,
        layer: 'y-sorted',
        x: pose.x,
        y: pose.y,
        sortY: pose.sortY,
        visible: mount.visible ?? true,
        facing: pose.facing,
        flipX: pose.flipX,
        walking: pose.walking,
        poseLocked: pose.poseLocked,
        ...(pose.gait ? { gait: pose.gait } : {}),
        trace: pose.trace,
        bounds: pose.bounds,
        ...(pose.jogging !== undefined ? { jogging: pose.jogging } : {}),
        ...(pose.skipping !== undefined ? { skipping: pose.skipping } : {}),
        ...(mount.neverCull ? { neverCull: true } : {}),
      },
      mount.subparts,
      mount.hooks,
    );
  }

  /** 57 号 R2：提交一个角色这一帧的姿态快照（update 的角色入口；scale 只用来算包围盒，不进渲染记录） */
  updateActor(pose: ActorPoseSnapshot, visible?: boolean): void {
    this.update(pose.id, {
      ...(visible === undefined ? {} : { visible }),
      x: pose.x,
      y: pose.y,
      sortY: pose.sortY,
      facing: pose.facing,
      flipX: pose.flipX,
      walking: pose.walking,
      poseLocked: pose.poseLocked,
      gait: pose.gait,
      trace: pose.trace,
      bounds: pose.bounds,
      ...(pose.jogging !== undefined ? { jogging: pose.jogging } : {}),
      ...(pose.skipping !== undefined ? { skipping: pose.skipping } : {}),
    });
  }

  /** Only the last requested appearance is materialized, after visibility is known. */
  updateAppearance(id: string, appearanceKey: string, render: () => string): void {
    const rec = this.entities.get(id);
    if (!rec || !rec.subparts.artEl || rec.snapshot.appearanceKey === appearanceKey) return;
    rec.pendingArt = appearanceKey === rec.lastAppliedAppearanceKey ? undefined : render;
    this.update(id, { appearanceKey });
  }

  update(id: string, patch: RenderEntityPatch): void {
    const rec = this.entities.get(id);
    if (!rec) return;
    const prev = rec.snapshot;
    const locked = prev.poseLocked && !patch.force && patch.poseLocked !== false;

    const nextX = locked && patch.x !== undefined ? prev.x : (patch.x ?? prev.x);
    const nextY = locked && patch.y !== undefined ? prev.y : (patch.y ?? prev.y);
    const nextSortY = locked ? prev.sortY : (patch.sortY ?? prev.sortY + (nextY - prev.y));
    const nextFacing = locked && patch.facing !== undefined ? prev.facing : (patch.gait?.facing ?? patch.facing ?? prev.facing);
    const nextFlipX = locked && patch.flipX !== undefined ? prev.flipX : (patch.gait?.facing && patch.flipX !== undefined ? (nextFacing === 'left' ? -1 : 1) : patch.flipX ?? prev.flipX);

    let flags = DirtyFlag.None;
    if (
      nextX !== prev.x ||
      nextY !== prev.y ||
      (patch.bobY !== undefined && patch.bobY !== prev.bobY) ||
      (patch.scaleX !== undefined && patch.scaleX !== prev.scaleX) ||
      (patch.scaleY !== undefined && patch.scaleY !== prev.scaleY) ||
      (patch.rotationDeg !== undefined && patch.rotationDeg !== prev.rotationDeg)
    ) {
      flags |= DirtyFlag.Transform;
    }
    if (
      nextFacing !== prev.facing ||
      nextFlipX !== prev.flipX ||
      (patch.walking !== undefined && patch.walking !== prev.walking) ||
      (patch.jogging !== undefined && patch.jogging !== prev.jogging) ||
      (patch.skipping !== undefined && patch.skipping !== prev.skipping)
    ) {
      flags |= DirtyFlag.FacingPose;
    }
    if (patch.appearanceKey !== undefined && patch.appearanceKey !== prev.appearanceKey) {
      flags |= DirtyFlag.Appearance;
    }
    // 76 号：人物四肢步态不再做 SVG DOM 补丁（统一在 PixiWorldRenderer 的 ActorPixiRig 中消费 snapshot.gait）
    if (patch.gait !== prev.gait || (patch.gait != null && nextFacing !== prev.facing)) flags |= DirtyFlag.Gait;
    if (patch.visualStateKey !== undefined && patch.visualStateKey !== prev.visualStateKey) {
      flags |= DirtyFlag.State;
    }
    if (
      nextSortY !== prev.sortY ||
      (patch.depthPriority !== undefined && patch.depthPriority !== prev.depthPriority)
    ) {
      flags |= DirtyFlag.Depth;
    }
    if (patch.visible !== undefined && patch.visible !== prev.visible) {
      flags |= DirtyFlag.Visibility;
      this.countsDirty = true;
      // 隐藏期间不写位置 / 朝向 / 外观（见下面「隐藏实体跳过」）：重新显示时把最新快照一次同步过去。
      // 否则「加进来时是隐藏的、原地再显示」的节点一直没有 transform（48 号公交公司的人物就画在了世界原点）
      if (patch.visible) flags |= DirtyFlag.Transform | DirtyFlag.FacingPose | DirtyFlag.Appearance | DirtyFlag.State | DirtyFlag.Gait;
    }

    // A rotated vehicle can cross the viewport edge without moving its centre.
    const boundsChanged = patch.bounds !== undefined && !sameBounds(patch.bounds, prev.bounds);
    if (boundsChanged) flags |= DirtyFlag.Transform;
    if (flags === DirtyFlag.None &&
        (patch.poseLocked === undefined || patch.poseLocked === prev.poseLocked) &&
        (patch.trace === undefined || patch.trace === prev.trace) &&
        (patch.gait === undefined || patch.gait === prev.gait) &&
        (patch.assetId === undefined || patch.assetId === prev.assetId) &&
        (patch.layer === undefined || patch.layer === prev.layer) &&
        (patch.staticPoseArt === undefined || patch.staticPoseArt === prev.staticPoseArt) &&
        (patch.neverCull === undefined || patch.neverCull === prev.neverCull)) return;
    const nextSnap: RenderEntitySnapshot = {
      ...prev,
      ...patch,
      x: nextX,
      y: nextY,
      sortY: nextSortY,
      facing: nextFacing,
      flipX: nextFlipX,
    };
    rec.snapshot = nextSnap;

    // 位移或包围盒变了：挪进动态索引，只改它前后占用的那几格（静态索引的其余部分不动）。
    // 57 号 R2：角色快照每帧都带同一个 bounds，包围盒没变就不动索引（站着不动的居民留在静态索引里）
    const spatialChange = rec.indexed && (nextX !== prev.x || nextY !== prev.y || boundsChanged);
    if (spatialChange) {
      this.staticIndex.remove(id);
      this.dynamicIndex.insert(id, boxOf(nextSnap));
    }
    if (flags !== DirtyFlag.None) {
      rec.dirty |= flags;
      // A hidden record keeps its last pending state, even while crossing depth boundaries.
      // Camera queries and moving bounds can both bring it back on the very next commit.
      if ((!rec.onScreen || !nextSnap.visible) && !(flags & DirtyFlag.Visibility) &&
          (!spatialChange || this.computeOnScreen(nextSnap, rec.onScreen) === rec.onScreen)) return;
      this.dirtyIds.add(id);
    }
  }

  private releaseArt({ subparts }: InternalEntityRecord): void {
    if (!subparts.parkOffscreen) return;
    this.artStore?.restore(subparts.artEl);
    subparts.artEl.removeAttribute('data-art-owner');
    subparts.root.removeAttribute('data-offscreen');
  }

  remove(id: string, detachDom = false): void {
    const rec = this.entities.get(id);
    this.pixiWorld?.removeEntity(id);
    if (!rec) return;
    this.releaseArt(rec);
    this.entities.delete(id);
    this.countsDirty = true;
    this.dirtyIds.delete(id);
    if (rec.indexed) this.unindex(rec, id);
    if (detachDom) {
      rec.subparts.root.remove();
    }
    trackResourceLifecycle('disposed', this.diagnostics);
  }

  /** 更新相机世界可见矩形（同时可用于增量更新 SVG viewBox） */
  setCameraRect(rect: CameraViewRect | null, syncViewBox = false): void {
    if (syncViewBox) this.pixiProxySyncViewBox = true;
    const unchanged = Boolean(
      rect && this.cameraRect &&
      Math.abs(rect.x - this.cameraRect.x) < 0.05 &&
      Math.abs(rect.y - this.cameraRect.y) < 0.05 &&
      Math.abs(rect.width - this.cameraRect.width) < 0.05 &&
      Math.abs(rect.height - this.cameraRect.height) < 0.05,
    );
    if (!unchanged) {
      this.cameraRect = rect ? { ...rect } : null;
      this.cameraDirty = true;
    }
    if (syncViewBox && this.svg) this.syncSvgProxyViewBox(false);
  }

  /** 写 <svg> viewBox：Pixi 单轨下画面由实时 cameraRect 驱动，viewBox 只作命中代理按 80ms 节流+静止尾随同步，避免拖镜每帧全树 SVG Layout */
  private syncSvgProxyViewBox(force: boolean): void {
    if (!this.svg) return;
    const pixiActive = Boolean(this.pixiWorld && !this.pixiWorld.disposed);
    if (!this.cameraRect || !this.pixiProxySyncViewBox) {
      // syncViewBox 未开启（如银行/美容院/公交大堂靠外层 CSS transform 驱动相机）：
      // 绝不改写根 <svg> 的 viewBox，否则与外层 CSS transform 叠加成相机双重位移；DOM 实体保持原坐标系命中
      if (force && this.svg) {
        const vb = this.svg.getAttribute('viewBox');
        if (vb) this.lastCameraBox = vb;
      }
      return;
    }
    const r = this.cameraRect;
    const next = `${r.x.toFixed(1)} ${r.y.toFixed(1)} ${r.width.toFixed(1)} ${r.height.toFixed(1)}`;
    if (!pixiActive) {
      this.lastPixiProxyViewBoxMs = 0;
      if (next !== this.lastCameraBox || this.svg.getAttribute('viewBox') !== next) {
        this.lastCameraBox = next;
        setAttrIfChanged(this.svg, 'viewBox', next, this.diagnostics);
      }
      return;
    }
    // Pixi 单轨命中代理：仅在到达 80ms 节流间隔且 viewBox 与最新 cameraRect 不一致时写入（相机静止后自动尾随收敛到精确值）
    const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const curVb = this.svg.getAttribute('viewBox') ?? '';
    const parts = curVb.split(/\s+/).map(Number);
    const closeEnough = parts.length === 4 && parts.every((v) => Number.isFinite(v)) &&
      Math.abs(parts[0]! - r.x) < 0.2 && Math.abs(parts[1]! - r.y) < 0.2 && Math.abs(parts[2]! - r.width) < 0.2 && Math.abs(parts[3]! - r.height) < 0.2;
    if (closeEnough) return;
    if (!force && this.lastPixiProxyViewBoxMs && nowMs - this.lastPixiProxyViewBoxMs < 80) return;
    this.lastPixiProxyViewBoxMs = nowMs;
    this.lastCameraBox = next;
    setAttrIfChanged(this.svg, 'viewBox', next, this.diagnostics);
  }

  /** 强制触发一次完整可见性与脏状态提交 */
  flush(): void {
    if (this.disposed || !this.presentationActive) return;
    if (this.pixiWorld && this.svg) {
      this.pixiWorld.syncFromRenderer({
        svg: this.svg,
        presentationActive: this.presentationActive,
        entities: this.entities,
        cameraRect: this.cameraRect,
      });
      this.syncSvgProxyViewBox(false);
    } else if (!this.pixiLoadPromise && this.svg) {
      this.ensurePixiWorld();
    }
    const diagnostics = this.diagnostics && isRenderDiagnosticsEnabled() ? this.diagnostics : undefined;
    if (!this.cameraDirty && !this.depthDirty && !this.dirtyIds.size && !diagnostics) return;

    // 1) 若相机移动，重算带包围盒实体的迟滞可见性（仅针对配置了 bounds 且未禁用裁剪的实体）。
    //    43 号 §7：不扫全部实体——按「相机矩形 + 离开缓冲」查两个索引拿到候选，再和「已经可见」的集合做差分：
    //    在屏上却不在候选里的，一定出了离开缓冲；候选里的按进入 / 离开缓冲逐个判定。
    if (this.cameraDirty) {
      const doCull = () => {
        this.cameraDirty = false;
        const cam = this.cameraRect;
        const candidates = new Set<string>();
        if (cam) {
          this.staticIndex.query(
            { minX: cam.x - this.cullExitMargin, minY: cam.y - this.cullExitMargin, maxX: cam.x + cam.width + this.cullExitMargin, maxY: cam.y + cam.height + this.cullExitMargin },
            candidates,
          );
          this.dynamicIndex.query(
            { minX: cam.x - this.cullExitMargin, minY: cam.y - this.cullExitMargin, maxX: cam.x + cam.width + this.cullExitMargin, maxY: cam.y + cam.height + this.cullExitMargin },
            candidates,
          );
        }
        this.lastCullCandidates = candidates.size;
        if (cam) {
          for (const id of this.indexedOnScreen) {
            if (candidates.has(id)) continue;
            const rec = this.entities.get(id);
            if (rec) this.setOnScreen(rec, false);
          }
        }
        const probe = cam ? candidates : this.indexedOffScreen;
        for (const id of probe) {
          const rec = this.entities.get(id);
          if (!rec) continue;
          const nextOn = this.computeOnScreen(rec.snapshot, rec.onScreen);
          if (nextOn !== rec.onScreen) this.setOnScreen(rec, nextOn);
        }
      };
      if (diagnostics) diagnostics.measureSpan('render.cull', doCull);
      else doCull();
    }

    // 2) 批量提交脏实体（同值跳过写入；屏外仅同步 visibility 标记，跳过高频动画/位置写入）
    let flushedCount = 0;
    const ySortCandidates: Element[] = [];
    for (const part of this.dirtyDepthParts) {
      if (part.parentNode !== this.layers.get('y-sorted')) continue;
      part.setAttribute('data-sort-y', String(this.nodeToSortY.get(part)));
      ySortCandidates.push(part);
      this.diagnostics?.recordAttrWrite(true);
    }
    this.dirtyDepthParts.clear();

    for (const id of this.dirtyIds) {
      const rec = this.entities.get(id);
      if (!rec || rec.dirty === DirtyFlag.None) continue;
      flushedCount += 1;
      let flags = rec.dirty;
      rec.dirty = DirtyFlag.None;
      const snap = rec.snapshot;
      const root = rec.subparts.root as SVGElement & ElementCSSInlineStyle & { dataset: DOMStringMap };

      // 若实体自身位移且启用包围盒裁剪，即时重算迟滞可见性（即使相机静止也能裁剪走离视口的 NPC）
      if ((flags & DirtyFlag.Transform) && snap.bounds && !snap.neverCull) {
        const nextOn = this.computeOnScreen(snap, rec.onScreen);
        if (nextOn !== rec.onScreen) {
          this.setOnScreen(rec, nextOn);
          flags |= rec.dirty;
          rec.dirty = DirtyFlag.None;
        }
      }

      if (flags & DirtyFlag.Visibility) {
        const nextDisplay = snap.visible ? '' : 'none';
        if (!rec.adopted && nextDisplay !== rec.lastDisplay) {
          rec.lastDisplay = nextDisplay;
          root.style.display = nextDisplay;
          this.diagnostics?.recordAttrWrite(true);
        } else {
          this.diagnostics?.recordAttrWrite(false);
        }
        const off = !rec.onScreen || (rec.adopted && !snap.visible);
        if (rec.lastOffscreen !== off) {
          rec.lastOffscreen = off;
          if (off && typeof document !== 'undefined') {
            const focused = document.activeElement;
            if (focused && root.contains(focused)) (focused as SVGElement).blur?.();
          }
          setAttrIfChanged(root, 'data-offscreen', off ? 'true' : null, this.diagnostics);
          if (rec.subparts.parkOffscreen) {
            const { artEl } = rec.subparts;
            if (off && this.svg) (this.artStore ??= new SvgArtStore()).park(this.svg, artEl);
            else this.artStore?.restore(artEl);
          }
          rec.hooks?.onVisibilityChange?.(rec.subparts, !off, snap);
        }
      }

      // 挂载时先排好一次。屏外移动保留原 DOM 顺序和排序键，回屏同一帧再按最新脚点一起归位。
      if (flags & DirtyFlag.Depth) {
        if ((!snap.visible || !rec.onScreen) && this.nodeToSortY.has(root)) {
          rec.dirty |= DirtyFlag.Depth;
          continue;
        }
        this.nodeToSortY.set(root, snap.sortY);
        if (!rec.adopted || snap.depthPriority !== undefined) this.nodeToPriority.set(root, snap.depthPriority ?? 0);
        const sortYStr = snap.sortY.toFixed(1);
        if (sortYStr !== rec.lastSortYStr) {
          rec.lastSortYStr = sortYStr;
          root.setAttribute('data-sort-y', sortYStr);
          this.diagnostics?.recordAttrWrite(true);
        } else {
          this.diagnostics?.recordAttrWrite(false);
        }
        if (snap.layer === 'y-sorted') {
          this.depthDirty = true;
          ySortCandidates.push(root);
        }
      }

      // 屏外或隐藏实体跳过位置与装饰动画写入（待重新可见/入屏时统一同步最新快照）
      if (!snap.visible || !rec.onScreen) continue;

      if (!rec.adopted && flags & DirtyFlag.Transform) {
        const rot = snap.rotationDeg ? ` rotate(${snap.rotationDeg.toFixed(1)})` : '';
        const tf = `translate(${snap.x.toFixed(1)} ${snap.y.toFixed(1)})${rot}`;
        if (tf !== rec.lastTransform) {
          rec.lastTransform = tf;
          root.setAttribute('transform', tf);
          this.diagnostics?.recordAttrWrite(true);
        } else {
          this.diagnostics?.recordAttrWrite(false);
        }

        if (rec.subparts.animEl) {
          const bob = snap.bobY ?? 0;
          const sx = snap.scaleX ?? 1;
          const sy = snap.scaleY ?? 1;
          const animTf =
            sx !== 1 || sy !== 1
              ? `translate(0 ${bob.toFixed(1)}) scale(${sx.toFixed(3)} ${sy.toFixed(3)})`
              : `translate(0 ${bob.toFixed(1)})`;
          if (animTf !== rec.lastAnimTransform) {
            rec.lastAnimTransform = animTf;
            rec.subparts.animEl.setAttribute('transform', animTf);
            this.diagnostics?.recordAttrWrite(true);
          } else {
            this.diagnostics?.recordAttrWrite(false);
          }
        }
      }

      // 49 号 §5：步态只改人物美术里腿脚 / 手臂自己的 transform，不动根节点、不重建子树
      if (flags & DirtyFlag.Appearance) {
        const key = snap.appearanceKey ?? '';
        if (key !== rec.lastAppliedAppearanceKey) {
          rec.lastAppliedAppearanceKey = key;
          if (rec.pendingArt && rec.subparts.artEl) {
            rec.subparts.artEl.innerHTML = rec.pendingArt();
            rec.pendingArt = undefined;
          } else rec.hooks?.onUpdateAppearance?.(rec.subparts, snap);
          flags |= DirtyFlag.Gait;
          this.diagnostics?.recordSubtreeRebuild();
        }
      }

      if (flags & DirtyFlag.FacingPose) {
        if (snap.facing && snap.facing !== rec.lastFacing) {
          rec.lastFacing = snap.facing;
          root.setAttribute('data-facing', snap.facing);
          this.diagnostics?.recordAttrWrite(true);
        } else if (snap.facing) {
          this.diagnostics?.recordAttrWrite(false);
        }

        if (rec.subparts.flipEl && (snap.flipX !== undefined || snap.facing !== undefined)) {
          const flip = snap.flipX ?? (snap.facing === 'left' ? -1 : 1);
          const flipTf = `scale(${flip} 1)`;
          if (flipTf !== rec.lastFlipTransform) {
            rec.lastFlipTransform = flipTf;
            rec.subparts.flipEl.setAttribute('transform', flipTf);
            this.diagnostics?.recordAttrWrite(true);
          } else {
            this.diagnostics?.recordAttrWrite(false);
          }
        }

        if (snap.walking !== undefined && snap.walking !== rec.lastWalking) {
          rec.lastWalking = snap.walking;
          root.classList.toggle('is-walking', snap.walking);
          this.diagnostics?.recordAttrWrite(true);
        }
        if (snap.skipping !== undefined && snap.skipping !== rec.lastSkipping) {
          rec.lastSkipping = snap.skipping;
          root.classList.toggle('is-skipping', snap.skipping);
          this.diagnostics?.recordAttrWrite(true);
        }
        if (snap.jogging !== undefined && snap.jogging !== rec.lastJogging) {
          rec.lastJogging = snap.jogging;
          root.classList.toggle('is-jogging', snap.jogging);
          this.diagnostics?.recordAttrWrite(true);
        }
      }

      if (flags & DirtyFlag.State) {
        const key = snap.visualStateKey ?? '';
        if (key !== rec.lastAppliedStateKey) {
          rec.lastAppliedStateKey = key;
          rec.hooks?.onUpdateState?.(rec.subparts, snap);
          this.diagnostics?.recordSubtreeRebuild();
        }
      }
    }

    this.dirtyIds.clear();
    if (flushedCount > 0) {
      this.diagnostics?.recordDirtyFlush(flushedCount);
    }

    // 3) 增量 Y-Sort（仅当有深度变化时运行，且只移动真正跨层的动态节点）
    if (this.depthDirty) {
      this.depthDirty = false;
      const candidates = this.initialDepthSort ? undefined : ySortCandidates;
      this.initialDepthSort = false;
      const yLayer = this.layers.get('y-sorted');
      if (yLayer) {
        const doSort = () => {
          const moved = incrementalSortLayerChildren(
            yLayer,
            (el) => ({
              sortY: this.nodeToSortY.get(el) ?? Number(el.getAttribute('data-sort-y') ?? 0),
              priority: this.nodeToPriority.get(el) ?? Number(el.getAttribute('data-depth-priority') ?? 0),
              order: this.nodeToMountOrder.get(el) ?? 0,
            }),
            candidates,
          );
          this.diagnostics?.recordSort(moved);
        };
        if (diagnostics) diagnostics.measureSpan('render.sort', doSort);
        else doSort();
      }
    }

    // 4) 更新诊断实体计数（只在开了诊断时数一遍；平时不为统计多扫一遍实体）
    if (diagnostics && this.countsDirty) {
      let visible = 0;
      let culled = 0;
      for (const rec of this.entities.values()) {
        if (!rec.snapshot.visible) continue;
        if (rec.onScreen) visible += 1;
        else culled += 1;
      }
      diagnostics.setEntityCounts(this.entities.size, visible, culled);
      this.countsDirty = false;
    }
    if (diagnostics) {
      diagnostics.setCullStats(
        this.lastCullCandidates,
        this.indexedOnScreen.size,
        this.staticIndex.size,
        this.dynamicIndex.size,
        this.staticIndex.cellCount + this.dynamicIndex.cellCount,
      );
    }
  }

  /**
   * 切换一个被裁剪实体的屏上 / 屏外状态：维护「已经可见」的集合，回到屏上时立刻补齐可能跳过的所有变换与状态写入。
   * 只动渲染记录，不碰实体的状态、导航、动作。
   */
  private setOnScreen(rec: InternalEntityRecord, on: boolean): void {
    if (on === rec.onScreen) return;
    rec.onScreen = on;
    this.countsDirty = true;
    if (rec.indexed) {
      this.indexedOnScreen.delete(rec.snapshot.id);
      this.indexedOffScreen.delete(rec.snapshot.id);
      (on ? this.indexedOnScreen : this.indexedOffScreen).add(rec.snapshot.id);
    }
    rec.dirty |= DirtyFlag.Visibility;
    if (on) rec.dirty |= DirtyFlag.Transform | DirtyFlag.FacingPose | DirtyFlag.Appearance | DirtyFlag.State | DirtyFlag.Gait;
    this.dirtyIds.add(rec.snapshot.id);
  }

  private unindex(rec: InternalEntityRecord, id: string): void {
    this.staticIndex.remove(id);
    this.dynamicIndex.remove(id);
    this.indexedOnScreen.delete(id);
    this.indexedOffScreen.delete(id);
    rec.indexed = false;
  }

  /** 空间索引里的实体个数（静态 + 动态）和占用的格子数（43 号 §7 的诊断） */
  get indexStats(): { readonly indexed: number; readonly staticCount: number; readonly dynamicCount: number; readonly cells: number; readonly lastCandidates: number } {
    return {
      indexed: this.staticIndex.size + this.dynamicIndex.size,
      staticCount: this.staticIndex.size,
      dynamicCount: this.dynamicIndex.size,
      cells: this.staticIndex.cellCount + this.dynamicIndex.cellCount,
      lastCandidates: this.lastCullCandidates,
    };
  }

  private computeOnScreen(snap: RenderEntitySnapshot, wasOnScreen: boolean): boolean {
    if (!this.cameraRect || !snap.bounds || snap.neverCull) return true;
    const margin = wasOnScreen ? this.cullExitMargin : this.cullEnterMargin;
    const minX = snap.x + snap.bounds.offsetX;
    const minY = snap.y + snap.bounds.offsetY;
    const maxX = minX + snap.bounds.width;
    const maxY = minY + snap.bounds.height;
    const camMinX = this.cameraRect.x - margin;
    const camMinY = this.cameraRect.y - margin;
    const camMaxX = this.cameraRect.x + this.cameraRect.width + margin;
    const camMaxY = this.cameraRect.y + this.cameraRect.height + margin;
    return maxX >= camMinX && minX <= camMaxX && maxY >= camMinY && minY <= camMaxY;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.pixiRetryTimer !== null) { clearTimeout(this.pixiRetryTimer); this.pixiRetryTimer = null; }
    this.pixiWorld?.dispose();
    this.pixiWorld = null;
    this.pixiLoadPromise = null;
    this.lastAmbientWeather = {};
    this.pendingPixiBackdrops.clear();
    this.pendingPixiOverlays.clear();
    this.dirtyDepthParts.clear();
    for (const rec of this.entities.values()) {
      this.releaseArt(rec);
      trackResourceLifecycle('disposed', this.diagnostics);
    }
    this.artStore?.clear();
    this.artStore = undefined;
    this.entities.clear();
    this.dirtyIds.clear();
    this.staticIndex.clear();
    this.dynamicIndex.clear();
    this.indexedOnScreen.clear();
    this.indexedOffScreen.clear();
    this.layers.clear();
    this.svg = null;
    this.diagnostics?.setRootProvider(null);
  }
}

/** The four corners include rotations, reflected instances, scales and nested transforms. */
function staticVisualRect(svg: SVGSVGElement, node: SVGGraphicsElement): CameraViewRect | undefined {
  if (!node.isConnected || !svg.contains(node) || !node.getBBox || !node.getScreenCTM) return;
  const stage = svg.getScreenCTM?.();
  const local = node.getScreenCTM();
  if (!stage || !local) return;
  const transform = stage.inverse().multiply(local);
  const { x, y, width, height } = node.getBBox();
  const corners = [
    new DOMPoint(x, y), new DOMPoint(x + width, y),
    new DOMPoint(x, y + height), new DOMPoint(x + width, y + height),
  ].map(point => point.matrixTransform(transform));
  const xs = corners.map(p => p.x);
  const ys = corners.map(p => p.y);
  const left = Math.min(...xs);
  const top = Math.min(...ys);
  return { x: left, y: top, width: Math.max(...xs) - left, height: Math.max(...ys) - top };
}

/** 有包围盒、且没有声明禁用裁剪的实体才进空间索引 */
function isIndexable(snap: RenderEntitySnapshot): boolean {
  return Boolean(snap.bounds) && !snap.neverCull;
}

/** 两个包围盒是否完全一样（角色快照每帧带同一个 bounds 时据此跳过索引搬动） */
function sameBounds(a: WorldBoundingBox | undefined, b: WorldBoundingBox | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.offsetX === b.offsetX && a.offsetY === b.offsetY && a.width === b.width && a.height === b.height;
}

/** 实体此刻的世界包围盒 */
function boxOf(snap: RenderEntitySnapshot): SpatialBox {
  const bounds = snap.bounds!;
  const minX = snap.x + bounds.offsetX;
  const minY = snap.y + bounds.offsetY;
  return { minX, minY, maxX: minX + bounds.width, maxY: minY + bounds.height };
}
