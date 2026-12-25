import { sharedPerformanceRecorder } from './platform/performanceRecorder';
/**
 * 统一场景运行时协调器（SceneRuntime，Doc 37 §9.2 升级至统一二维世界）。
 *
 * 严格遵循模块化边界：
 * - 不包含任何 home / supermarket / bank / town 业务分支；
 * - 统一聚合 SceneScope、EntityStateStore、OccupancyManager、ActionTransactionController、
 *   InFlightItemGuard、ActorPoseController 与统一一维/二维动态镜头坐标投影；
 * - 每个运行时持有一张实体几何注册表（57 号 R1：runtime.geometry，登记 / 更新 / 反注册按提交顺序落地，
 *   dispose 清空，不留幽灵碰撞体和锚点）；
 * - 负责 mount / enter / pause / resume / exit / dispose 单一生命周期与资源释放，
 *   确保反复进出零多 RAF、零监听器/预约泄漏。
 */
import type { SceneScope, ManagedRaf } from '../scope';
import { ActionTransactionController } from '../../core/scene/interaction/actionTransaction';
import { EntityStateStore, SceneGeometry } from '../../core/scene/interaction/entityState';
import { OccupancyManager } from '../../core/scene/navigation/spatialAnchors';
import { InFlightItemGuard } from '../../core/scene/interaction/containerTransfer';
import type { SceneEventListener } from '../../core/scene/contracts';
import { ORIENTATION_PAUSE_EVENT } from '../platform/orientationGuard';
import { moveSession } from '../../core/scene/movement/movementIntent';
import { tickMovementFeedback } from './movement/movementFeedback';
import { ActorPoseController } from './actor/actorPoseController';
import {
  SceneRenderStatsCollector,
  isRenderDiagnosticsEnabled,
  registerSceneDiagnostics,
  trackWorldRafDelta,
} from './rendering/renderDiagnostics';
import { performanceOverlay } from './platform/performanceOverlay';
import type { FrameTimingInfo } from '../scope';
import type { CameraViewRect, WorldRenderPort } from './rendering/sceneRenderer';
import type { LogicalRect, SafeInsets } from '../../core/scene/interaction/panelLayout';

export interface PanelProjectionInput {
  readonly worldX: number;
  readonly worldY: number;
  /** 目标矩形（世界单位，相对目标点；默认 96×110、脚点在 worldY） */
  readonly targetW?: number;
  readonly targetH?: number;
  /** 主角脚点；省略 = 不画主角避让矩形 */
  readonly actor?: { x: number; y: number } | null;
  readonly compact?: boolean;
  readonly rotationDeg?: 0 | 90;
  readonly safeInsets?: SafeInsets;
  readonly avoid?: readonly LogicalRect[];
}

export interface PanelProjection {
  readonly logicalX: number;
  readonly logicalY: number;
  readonly stageW: number;
  readonly stageH: number;
  readonly compact: boolean;
  readonly rotationDeg: 0 | 90;
  readonly safeInsets?: SafeInsets;
  readonly targetRect: LogicalRect;
  readonly actorRect?: LogicalRect;
  readonly hudBottom: number;
  readonly avoidRects?: readonly LogicalRect[];
}

let observedHud: HTMLElement | null = null;
let hudObserver: ResizeObserver | undefined;
let hudBottom: number | undefined;

export function topHudBottom(): number {
  if (!observedHud?.isConnected) {
    hudObserver?.disconnect();
    observedHud = document.querySelector<HTMLElement>('.top-hud');
    if (!observedHud) return 56;
    hudBottom = undefined;
    if (typeof ResizeObserver !== 'undefined') {
      hudObserver ??= new ResizeObserver(() => { hudBottom = undefined; });
      hudObserver.observe(observedHud);
    }
  }
  return hudBottom ??= Math.ceil(observedHud.offsetTop + observedHud.offsetHeight);
}

export function panelProjectionOf(m: CameraMetrics, camX: number, camY: number, input: PanelProjectionInput): PanelProjection {
  const pt = worldToStagePercent(input.worldX, input.worldY, camX, m, camY);
  const px = (pt.xPct / 100) * m.stageW;
  const py = (pt.yPct / 100) * m.stageH;
  const rw = Math.max(44, (input.targetW ?? 96) * m.scale);
  const rh = Math.max(44, (input.targetH ?? 110) * m.scale);
  let actorRect: LogicalRect | undefined;
  if (input.actor) {
    const ap = worldToStagePercent(input.actor.x, input.actor.y, camX, m, camY);
    const ax = (ap.xPct / 100) * m.stageW;
    const ay = (ap.yPct / 100) * m.stageH;
    actorRect = { x: ax - 28 * m.scale * 0.5, y: ay - 106 * m.scale, width: 56 * m.scale, height: 116 * m.scale };
  }
  return {
    logicalX: px,
    logicalY: py,
    stageW: m.stageW,
    stageH: m.stageH,
    compact: input.compact ?? false,
    rotationDeg: input.rotationDeg ?? 0,
    safeInsets: input.safeInsets,
    targetRect: { x: px - rw / 2, y: py - rh + 6, width: rw, height: rh },
    actorRect,
    hudBottom: topHudBottom(),
    avoidRects: input.avoid,
  };
}
import {
  clampCameraX,
  clampCameraY,
  computeCameraMetrics,
  focusPointCameraX,
  focusPointCameraY,
  stageClientToLogical,
  stagePercentToWorld,
  worldToStagePercent,
  type CameraMetrics,
  type CameraWorldBounds,
} from '../interaction/sceneCamera';

export type SceneLifecyclePhase = 'created' | 'active' | 'paused' | 'disposed';

/** 调试单步推进模拟时使用的固定帧长（毫秒）：不受暂停期间真实流逝时间影响 */
export const SIMULATION_STEP_DT_MS = 1000 / 60;

export interface SceneRuntimeOptions {
  readonly sceneId: string;
  readonly sessionId: string;
  readonly scope: SceneScope;
  readonly cameraBounds: CameraWorldBounds;
  readonly initialCamX?: number;
  readonly initialCamY?: number;
}

export class SceneRuntime {
  readonly sceneId: string;
  readonly sessionId: string;
  readonly scope: SceneScope;
  readonly entityState = new EntityStateStore();
  readonly occupancy = new OccupancyManager();
  readonly inFlight = new InFlightItemGuard();
  readonly pose = new ActorPoseController();
  readonly actions: ActionTransactionController;
  readonly diagnostics: SceneRenderStatsCollector;
  /**
   * 57 号 R1：这个运行时的实体几何（每张地图一个碰撞索引；registerEntity / updateEntity / unregisterEntity）。
   * 帧内的操作在下面循环的提交阶段最开始一次落地，所以 onCommit 回调和渲染器 flush 读到的是同一份世界、同一个 revision。
   */
  readonly geometry: SceneGeometry;

  private phase: SceneLifecyclePhase = 'created';
  /** 此刻在帧循环的 tick 阶段里：实体几何的改动先暂存到提交阶段 */
  private inFrame = false;
  private camBounds: CameraWorldBounds;
  private camMetrics: CameraMetrics;
  private camX: number;
  private camTargetX: number;
  private camY: number;
  private camTargetY: number;
  private raf: ManagedRaf | null = null;
  private rafCounted = false;
  private externalPaused = false;
  /** 模拟暂停（调试单步）：只冻结 onTick 模拟与相机推进，不改场景生命周期；每帧仍可由 requestSimulationStep 放行一帧固定步长 */
  private simulationPaused = false;
  private simulationStepPending = false;
  private inputCallbacks = new Set<(now: number) => void>();
  private tickCallbacks = new Set<(dtMs: number) => void>();
  private commitCallbacks = new Set<(dtMs: number) => void>();
  private renderPorts = new Set<WorldRenderPort>();
  private unregisterDiagnostics: () => void;

  constructor(opts: SceneRuntimeOptions) {
    this.sceneId = opts.sceneId;
    this.sessionId = opts.sessionId;
    this.scope = opts.scope;
    this.camBounds = opts.cameraBounds;
    this.camMetrics = computeCameraMetrics(
      opts.cameraBounds.defaultViewW ?? 580,
      opts.cameraBounds.viewH ?? 360,
      opts.cameraBounds,
    );
    this.camX = clampCameraX(opts.initialCamX ?? this.camMetrics.minCamX, this.camMetrics);
    this.camTargetX = this.camX;
    this.camY = clampCameraY(opts.initialCamY ?? this.camMetrics.minCamY, this.camMetrics);
    this.camTargetY = this.camY;
    this.actions = new ActionTransactionController(this.sceneId, this.sessionId, this.occupancy);
    this.diagnostics = new SceneRenderStatsCollector(this.sceneId, this.sessionId);
    this.geometry = new SceneGeometry({ inFrame: () => this.inFrame });
    this.unregisterDiagnostics = registerSceneDiagnostics(this.diagnostics);

    if (typeof window !== 'undefined') {
      this.scope.listen(window, ORIENTATION_PAUSE_EVENT, (ev: Event) => {
        const detail = (ev as CustomEvent<{ paused?: boolean }>).detail;
        this.externalPaused = Boolean(detail?.paused);
        if (this.externalPaused) {
          this.raf?.pause();
        } else if (this.phase === 'active') {
          this.raf?.resume();
        }
      });
    }

    this.scope.own(() => this.dispose());
  }

  get lifecycle(): SceneLifecyclePhase {
    return this.phase;
  }

  get camera(): Readonly<{ x: number; y: number; targetX: number; targetY: number; metrics: CameraMetrics }> {
    return {
      x: this.camX,
      y: this.camY,
      targetX: this.camTargetX,
      targetY: this.camTargetY,
      metrics: this.camMetrics,
    };
  }

  enter(): void {
    if (this.phase === 'disposed') return;
    this.phase = 'active';
    this.actions.emit('scene.entered', 0, undefined, undefined, { sceneId: this.sceneId });
    this.diagnostics.recordEvent('scene.enter', { tag: this.sceneId });
    performanceOverlay.onSceneChanged(this.sceneId);
    this.ensureLoop();
  }

  pause(): void {
    if (this.phase !== 'active') return;
    this.phase = 'paused';
    this.diagnostics.recordEvent('pause', { tag: this.sceneId });
    this.raf?.pause();
    if (this.rafCounted) {
      this.rafCounted = false;
      trackWorldRafDelta(-1);
    }
  }

  resume(): void {
    if (this.phase !== 'paused') return;
    this.phase = 'active';
    this.diagnostics.recordEvent('resume', { tag: this.sceneId });
    if (!this.externalPaused && this.raf) {
      this.raf.resume();
      if (!this.rafCounted) {
        this.rafCounted = true;
        trackWorldRafDelta(1);
      }
    }
  }

  /** 暂停场景模拟（调试用）：冻结 tick 回调与相机推进，渲染循环保持挂起等单步或恢复 */
  pauseSimulation(): void {
    this.simulationPaused = true;
    this.simulationStepPending = false;
  }

  /** 恢复被调试暂停的场景模拟 */
  resumeSimulation(): void {
    this.simulationPaused = false;
    this.simulationStepPending = false;
  }

  /** 模拟暂停时请求推进恰好一帧真实模拟（固定 SIMULATION_STEP_DT_MS，由下一次 RAF 执行） */
  requestSimulationStep(): void {
    if (this.simulationPaused) this.simulationStepPending = true;
  }

  isSimulationPaused(): boolean {
    return this.simulationPaused;
  }

  /** Drain current pointer intents before camera and collision stepping, on the same visible frame. */
  onInput(fn: (now: number) => void): () => void {
    this.inputCallbacks.add(fn);
    if (this.phase === 'active') this.ensureLoop();
    return () => this.inputCallbacks.delete(fn);
  }

  onTick(fn: (dtMs: number) => void): () => void {
    this.tickCallbacks.add(fn);
    if (this.phase === 'active') this.ensureLoop();
    return () => this.tickCallbacks.delete(fn);
  }

  /** 注册帧提交阶段回调（在所有 onTick 模拟与相机更新完成后集中执行） */
  onCommit(fn: (dtMs: number) => void): () => void {
    this.commitCallbacks.add(fn);
    if (this.phase === 'active') this.ensureLoop();
    return () => this.commitCallbacks.delete(fn);
  }

  /** 绑定公共世界渲染协调器（WorldRenderPort），每帧自动在 commit 阶段统一 flush */
  attachRenderer(port: WorldRenderPort): () => void {
    this.renderPorts.add(port);
    if (this.phase === 'active') this.ensureLoop();
    return () => this.renderPorts.delete(port);
  }

  /**
   * 主动同步提交所有已挂接的渲染器（用于首次挂载、同步局部更新或无 RAF 的单测）。
   * 57 号 R1：帧外调用时先把暂存的实体几何落下去——渲染器这一下 flush 读到的碰撞 / 锚点和注册表一致。
   */
  requestFlush(): void {
    if (this.phase === 'disposed') return;
    this.geometry.commit();
    const t0 = isRenderDiagnosticsEnabled() ? performance.now() : 0;
    for (const port of this.renderPorts) {
      port.flush();
    }
    if (isRenderDiagnosticsEnabled()) {
      this.diagnostics.flushDurations.push(performance.now() - t0);
    }
  }

  getCameraViewRect(): CameraViewRect {
    return {
      x: this.camX,
      y: this.camY,
      width: this.camMetrics.viewW,
      height: this.camMetrics.viewH,
    };
  }

  onEvent(listener: SceneEventListener): () => void {
    return this.actions.onEvent(listener);
  }

  /** Switching a cutaway changes only camera bounds. Resizes retain them until the caller restores the public bounds. */
  setViewport(stageW: number, stageH: number, bounds: CameraWorldBounds = this.camBounds): CameraMetrics {
    this.camBounds = bounds;
    const prevCenterX = this.camX + this.camMetrics.viewW * 0.5;
    const prevTargetCenterX = this.camTargetX + this.camMetrics.viewW * 0.5;
    const prevCenterY = this.camY + this.camMetrics.viewH * 0.5;
    const prevTargetCenterY = this.camTargetY + this.camMetrics.viewH * 0.5;
    this.camMetrics = computeCameraMetrics(stageW, stageH, this.camBounds);
    this.camX = clampCameraX(prevCenterX - this.camMetrics.viewW * 0.5, this.camMetrics);
    this.camTargetX = clampCameraX(prevTargetCenterX - this.camMetrics.viewW * 0.5, this.camMetrics);
    this.camY = clampCameraY(prevCenterY - this.camMetrics.viewH * 0.5, this.camMetrics);
    this.camTargetY = clampCameraY(prevTargetCenterY - this.camMetrics.viewH * 0.5, this.camMetrics);
    return this.camMetrics;
  }

  setCameraTarget(worldCamX: number, instant = false): void {
    this.camTargetX = clampCameraX(worldCamX, this.camMetrics);
    if (instant) this.camX = this.camTargetX;
  }

  setCameraTarget2D(worldCamX: number, worldCamY: number, instant = false): void {
    this.camTargetX = clampCameraX(worldCamX, this.camMetrics);
    this.camTargetY = clampCameraY(worldCamY, this.camMetrics);
    if (instant) {
      this.camX = this.camTargetX;
      this.camY = this.camTargetY;
    }
  }

  focusCameraOn(worldX: number, instant = false): void {
    this.setCameraTarget(focusPointCameraX(worldX, this.camMetrics), instant);
  }

  focusCameraOn2D(worldX: number, worldY: number, instant = false): void {
    this.setCameraTarget2D(
      focusPointCameraX(worldX, this.camMetrics),
      focusPointCameraY(worldY, this.camMetrics),
      instant,
    );
  }

  /**
   * 按逻辑像素平移镜头（拖动手势用）：手指移动多少像素，画面就跟着移动多少像素。
   * 手指向右 / 向下（delta 为正）时镜头向左 / 向上走。可约束手势的最小 Y，门户仍可移动镜头到独立区域。
   */
  panCameraByLogical(deltaLogicalX: number, deltaLogicalY = 0, minCameraY?: number): number {
    const scale = this.camMetrics.scale || 1;
    return this.panCameraBy(-deltaLogicalX / scale, -deltaLogicalY / scale, minCameraY);
  }

  /** Limit the uncommitted drag before adding another sample, so reversing at a wall responds immediately. */
  boundedLogicalPan(dx: number, dy: number, minCameraY?: number): { x: number; y: number } {
    const m = this.camMetrics;
    const scale = m.scale || 1;
    const x = clampCameraX(this.camX - dx / scale, m);
    const y = clampCameraY(Math.max(minCameraY ?? -Infinity, this.camY - dy / scale), m);
    return { x: (this.camX - x) * scale, y: (this.camY - y) * scale };
  }

  panCameraBy(deltaWorldX: number, deltaWorldY = 0, minCameraY?: number): number {
    this.camX = clampCameraX(this.camX + deltaWorldX, this.camMetrics);
    this.camTargetX = this.camX;
    if (deltaWorldY !== 0 || minCameraY !== undefined) {
      const proposedY = this.camY + deltaWorldY;
      this.camY = clampCameraY(Math.max(minCameraY ?? -Infinity, proposedY), this.camMetrics);
      this.camTargetY = this.camY;
    }
    return this.camX;
  }

  stepCamera(dtMs: number): boolean {
    let moved = false;
    const alpha = Math.min(1, dtMs * 0.011);

    const diffX = this.camTargetX - this.camX;
    if (Math.abs(diffX) > 0.35) {
      this.camX += diffX * alpha;
      moved = true;
    } else if (Math.abs(diffX) > 0.01) {
      this.camX = this.camTargetX;
      moved = true;
    }

    const diffY = this.camTargetY - this.camY;
    if (Math.abs(diffY) > 0.35) {
      this.camY += diffY * alpha;
      moved = true;
    } else if (Math.abs(diffY) > 0.01) {
      this.camY = this.camTargetY;
      moved = true;
    }

    return moved;
  }

  /** Each overlay tracks its own world anchors, safe area and flags in addition to the camera revision. */
  projectionChanged(): (...inputs: readonly unknown[]) => boolean {
    let metrics: CameraMetrics | undefined;
    let x = NaN, y = NaN;
    let previous: readonly unknown[] = [];
    return (...inputs) => {
      if (metrics === this.camMetrics && x === this.camX && y === this.camY &&
          previous.length === inputs.length && inputs.every((value, i) => value === previous[i])) return false;
      metrics = this.camMetrics;
      x = this.camX;
      y = this.camY;
      previous = inputs;
      return true;
    };
  }

  /** 将世界坐标投影到舞台容器百分比（菜单 / 气泡 / 价格签 / 屏外指示器共用） */
  worldToStagePct(worldX: number, worldY: number): { xPct: number; yPct: number } {
    return worldToStagePercent(worldX, worldY, this.camX, this.camMetrics, this.camY);
  }

  /** 将世界坐标投影到逻辑舞台像素坐标 */
  worldToLogicalPx(worldX: number, worldY: number): { x: number; y: number } {
    const pct = this.worldToStagePct(worldX, worldY);
    return {
      x: (pct.xPct / 100) * this.camMetrics.stageW,
      y: (pct.yPct / 100) * this.camMetrics.stageH,
    };
  }

  /** One rectangle read per consumed absolute sample. No stale inverse survives a resize, scroll or rotation. */
  clientToWorld(stage: SVGSVGElement, point: Pick<MouseEvent, 'clientX' | 'clientY'>, rotation: 0 | 90): { x: number; y: number } | null {
    if (!stage.isConnected) return null;
    const logical = stageClientToLogical(point, stage.getBoundingClientRect(), this.camMetrics, rotation);
    return logical ? this.logicalPxToWorld(logical.x, logical.y) : null;
  }

  /** 逻辑舞台像素坐标 → 世界坐标逆变换（与渲染 viewBox 严格一致） */
  logicalPxToWorld(logicalX: number, logicalY: number): { x: number; y: number } {
    const xPct = (logicalX / Math.max(1, this.camMetrics.stageW)) * 100;
    const yPct = (logicalY / Math.max(1, this.camMetrics.stageH)) * 100;
    return stagePercentToWorld(xPct, yPct, this.camX, this.camMetrics, this.camY);
  }

  /** 实体就近菜单的统一投影：世界点 → 逻辑像素、目标 / 主角矩形、HUD 下沿（小镇 / 超市 / 银行共用） */
  panelProjection(input: PanelProjectionInput): PanelProjection {
    return panelProjectionOf(this.camMetrics, this.camX, this.camY, input);
  }

  /** 检查世界坐标当前是否在镜头可视区间内（支持一维与二维） */
  isWorldPointOnScreen(worldX: number, marginWorld = 24, worldY?: number): boolean {
    const inX = worldX >= this.camX - marginWorld && worldX <= this.camX + this.camMetrics.viewW + marginWorld;
    if (!inX) return false;
    if (worldY === undefined || this.camMetrics.cameraAxes === 'x') return true;
    return worldY >= this.camY - marginWorld && worldY <= this.camY + this.camMetrics.viewH + marginWorld;
  }

  /** 检查世界包围盒是否与当前相机视口相交（避免高大建筑/实体仅用脚点误裁） */
  isWorldBoxOnScreen(
    box: { minX: number; minY: number; maxX: number; maxY: number },
    marginWorld = 24,
  ): boolean {
    const inX =
      box.maxX >= this.camX - marginWorld && box.minX <= this.camX + this.camMetrics.viewW + marginWorld;
    if (!inX) return false;
    if (this.camMetrics.cameraAxes === 'x') return true;
    return box.maxY >= this.camY - marginWorld && box.minY <= this.camY + this.camMetrics.viewH + marginWorld;
  }

  dispose(): void {
    if (this.phase === 'disposed') return;
    this.actions.emit('scene.exited', 0, undefined, undefined, { sceneId: this.sceneId });
    this.diagnostics.recordEvent('scene.exit', { tag: this.sceneId });
    this.phase = 'disposed';
    this.raf?.stop();
    this.raf = null;
    if (this.rafCounted) {
      this.rafCounted = false;
      trackWorldRafDelta(-1);
    }
    this.inputCallbacks.clear();
    this.tickCallbacks.clear();
    this.commitCallbacks.clear();
    for (const port of [...this.renderPorts]) {
      port.dispose();
    }
    this.renderPorts.clear();
    this.actions.dispose();
    this.occupancy.clearAll();
    this.inFlight.clear();
    this.pose.release();
    this.entityState.clearAll();
    // 57 号 R1：经手的每张地图从注册表里整个清空——碰撞体、锚点、索引一个不留，之后的登记一律拒绝
    this.geometry.dispose();
    sharedPerformanceRecorder.onSessionDisposed(this.diagnostics.sessionId);
    this.unregisterDiagnostics();
  }

  private ensureLoop(): void {
    if (
      this.raf ||
      this.phase !== 'active' ||
      (this.inputCallbacks.size === 0 && this.tickCallbacks.size === 0 && this.commitCallbacks.size === 0 && this.renderPorts.size === 0)
    ) {
      return;
    }
    this.raf = this.scope.raf((dtMs, now, timing) => {
      if (this.phase !== 'active' || this.externalPaused) return;
      let frameDt = dtMs;
      if (this.simulationPaused) {
        // 真实模拟暂停：不跑 tick / 相机 / 提交；单步请求只放行这一帧，且用固定步长，不把暂停时长灌进物理
        if (!this.simulationStepPending) return;
        this.simulationStepPending = false;
        frameDt = SIMULATION_STEP_DT_MS;
      }
      const trackDiag = isRenderDiagnosticsEnabled();
      const scriptStart = trackDiag ? performance.now() : 0;
      let commitStart = scriptStart;
      let flushElapsed = 0;
      this.inFrame = true;
      try {
        for (const fn of this.inputCallbacks) fn(now);
        // Phase 1: 相机与世界模拟更新
        if (trackDiag) {
          this.diagnostics.measureSpan('camera', () => this.stepCamera(frameDt));
          this.diagnostics.beginSpan('simulation');
          try {
            for (const fn of [...this.tickCallbacks]) {
              fn(frameDt);
            }
            tickMovementFeedback(moveSession.now());
          } finally {
            this.diagnostics.endSpan('simulation');
          }
        } else {
          this.stepCamera(frameDt);
          for (const fn of [...this.tickCallbacks]) {
            fn(frameDt);
          }
          // 49 号 §4：体力小条跟着这唯一的主循环走（只在整数显示值或状态变化时写 DOM，没有自己的 RAF）
          tickMovementFeedback(moveSession.now());
        }
        // 57 号 R1：帧内暂存的实体几何在提交阶段最开始一次落地（没有暂存 = 立即返回）：
        // 同一帧里所有角色读到的世界一致，后面的 commit 回调拿到的 revision 已经是提交后的
        this.geometry.commit();
        // Phase 2: 统一提交阶段（集中写入 DOM 与增量排序）
        commitStart = trackDiag ? performance.now() : 0;
        if (trackDiag) {
          this.diagnostics.beginSpan('commit');
          try {
            for (const fn of [...this.commitCallbacks]) {
              fn(frameDt);
            }
            const f0 = performance.now();
            this.diagnostics.measureSpan('render.flush', () => {
              for (const port of this.renderPorts) {
                port.flush();
              }
            });
            flushElapsed = performance.now() - f0;
          } finally {
            this.diagnostics.endSpan('commit');
          }
        } else {
          for (const fn of [...this.commitCallbacks]) {
            fn(frameDt);
          }
          for (const port of this.renderPorts) {
            port.flush();
          }
        }
        if (trackDiag) {
          const endNow = performance.now();
          const frameTiming: FrameTimingInfo = timing ?? {
            rawIntervalMs: frameDt,
            simulationDtMs: frameDt,
            frameTimestamp: now,
            boundary: null,
          };
          this.diagnostics.recordFrameTimed(
            frameTiming,
            endNow - scriptStart,
            endNow - commitStart,
            flushElapsed,
          );
        }
      } finally {
        // 回调抛错时循环本来就会停；这里只是不让「在帧内」的状态卡住，否则之后的登记永远只暂存不落地
        this.inFrame = false;
      }
    });
    if (this.raf.running && !this.externalPaused && !this.rafCounted) {
      this.rafCounted = true;
      trackWorldRafDelta(1);
    }
  }
}
