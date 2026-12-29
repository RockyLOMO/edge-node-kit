/**
 * 76 号阶段 3：建角 / 美容院角色预览的 Pixi 2.5D 呈现器（复用 ActorPixiRig + ActorPixiStage 与全局唯一共享 WebGL Application）。
 *
 * 单轨与共享上下文契约：
 * - 不新建第二个 WebGL Application，也不搬动主世界独占的共享 `app.canvas`；
 * - 使用 ActorPixiStage 的离屏 RenderTexture 通道渲染本预览专属 stageRoot（不挂进共享 app.stage），
 *   再合成到本预览本地 2D `<canvas>` 上屏（叠在保留的透明外观 SVG 上，互不遮挡）；
 * - 步态输入完全来自调用方的 `ActorMotionController.state`，自身不开 ticker、不另建运动控制器；
 * - 无 WebGL / 初始化失败时 `available` 变 false，宿主回退显示静态四向 SVG，不阻断建号流程。
 */
import type { RenderTexture, Application } from 'pixi.js';
import type { ActorGaitState } from '../../core/scene/movement/actorMotion';
import type { BodyType, FacingDir } from '../../core/types';
import type { CharacterRigPartSources } from '../../renderers/actor/character';
import type { ActorPixiStage } from '../scene/actor/actorPixiStage';

export interface CharacterPreviewPixiFrameInput {
  readonly bundleKey: string;
  readonly bundle: CharacterRigPartSources;
  readonly bodyType: BodyType;
  readonly facing: FacingDir;
  readonly state: ActorGaitState;
  /** 走 / 跑连续播放启用世界脚锁；站立用纯函数确定性解算静止帧 */
  readonly continuous: boolean;
  readonly motionScale: number;
}

const HEADING_DEG: Record<FacingDir, number> = { down: 0, right: 90, up: 180, left: -90 };

export class CharacterPreviewPixi {
  readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D | null;
  private stage: ActorPixiStage | null = null;
  private app: Application | null = null;
  private rt: RenderTexture | null = null;
  private bootPromise: Promise<boolean> | null = null;
  private renderChain: Promise<void> = Promise.resolve();
  private renderQueued = false;
  private syncedKey = '';
  private latest: CharacterPreviewPixiFrameInput | null = null;
  private disposed = false;
  private visible = true;
  private _presented = false;
  private _failed = false;

  constructor(private readonly onFirstPresented?: () => void) {
    this.canvas = document.createElement('canvas');
    this.canvas.width = 640;
    this.canvas.height = 800;
    this.canvas.setAttribute('aria-hidden', 'true');
    this.canvas.setAttribute('data-preview-pixi-canvas', '1');
    this.canvas.className = 'character-preview-pixi-canvas';
    this.canvas.style.cssText = 'position:absolute;pointer-events:none;display:none;';
    this.ctx = this.canvas.getContext('2d');
  }

  get presented(): boolean {
    return this._presented;
  }

  get failed(): boolean {
    return this._failed;
  }

  /** 供外部（如静态 pose 卡片步）暂时隐藏 Pixi 画布；重新 sync 时自动恢复 */
  setCanvasVisible(visible: boolean): void {
    this.visible = visible;
    this.canvas.style.display = visible && this._presented && !this._failed ? 'block' : 'none';
  }

  /** 将本地 2D canvas 精确对齐到静态外观 <svg> 的当前 CSS 盒（只在 paint / resize 时调用，不进逐帧热路径） */
  alignToSvg(svg: SVGSVGElement, host: HTMLElement): void {
    if (this.disposed) return;
    if (this.canvas.parentElement !== host) host.appendChild(this.canvas);
    const hostRect = host.getBoundingClientRect();
    const svgRect = svg.getBoundingClientRect();
    if (hostRect.width > 0 && svgRect.width > 0) {
      this.canvas.style.left = `${svgRect.left - hostRect.left}px`;
      this.canvas.style.top = `${svgRect.top - hostRect.top}px`;
      this.canvas.style.width = `${svgRect.width}px`;
      this.canvas.style.height = `${svgRect.height}px`;
    } else {
      this.canvas.style.left = '0';
      this.canvas.style.top = '0';
      this.canvas.style.width = '100%';
      this.canvas.style.height = '100%';
    }
  }

  sync(input: CharacterPreviewPixiFrameInput): void {
    if (this.disposed || this._failed) return;
    this.latest = input;
    this.renderQueued = true;
    this.canvas.style.display = this.visible && this._presented && !this._failed ? 'block' : 'none';
    if (this.stage) {
      this.scheduleRender();
      return;
    }
    if (!this.bootPromise) {
      this.bootPromise = this.boot().then((ok) => {
        if (ok && !this.disposed) this.scheduleRender();
        return ok;
      });
    }
  }

  private async boot(): Promise<boolean> {
    try {
      const [{ ActorPixiStage, getSharedPixiApplication }, pixi] = await Promise.all([
        import('../scene/actor/actorPixiStage'),
        import('pixi.js'),
      ]);
      const stage = await ActorPixiStage.create();
      if (this.disposed) {
        stage.dispose();
        return false;
      }
      const { app } = await getSharedPixiApplication();
      app.ticker.stop();
      this.stage = stage;
      this.app = app;
      this.rt = pixi.RenderTexture.create({ width: 320, height: 400, resolution: 2 });
      return true;
    } catch (err) {
      this._failed = true;
      console.warn('[CharacterPreviewPixi] Pixi init failed, keep static SVG preview', err);
      return false;
    }
  }

  /** 合并调度：单循环串行消费，每次取最新 this.latest，多余排帧合并为一帧，绝不积压 */
  private loopActive = false;

  private scheduleRender(): void {
    if (this.loopActive) return;
    this.loopActive = true;
    this.renderChain = this.renderChain.then(async () => {
      try {
        while (this.renderQueued || !this._presented) {
          this.renderQueued = false;
          await this.renderLatest();
          if (!this.renderQueued) break;
        }
      } catch {
        // ignore transient errors
      } finally {
        this.loopActive = false;
      }
      if (this.renderQueued) this.scheduleRender();
    }).catch(() => { this.loopActive = false; this.renderQueued = false; });
  }

  private async renderLatest(): Promise<void> {
    if (this.disposed || !this.stage || !this.app || !this.rt || !this.ctx || !this.latest) return;
    const input = this.latest;
    try {
      if (this.syncedKey !== input.bundleKey) {
        await this.stage.syncSpecs([{
          bundleKey: input.bundleKey,
          bundle: input.bundle,
          bodyType: input.bodyType,
          slotX: 160,
          slotY: 378,
          slotScale: 1,
        }]);
        if (this.disposed || !this.stage || !this.rt) return;
        this.syncedKey = input.bundleKey;
        this.stage.resetWorldLocks();
      }
      this.stage.renderFrame([{
        state: input.state,
        motionScale: input.motionScale,
        headingDeg: HEADING_DEG[input.facing] ?? 0,
        sliceFacing: input.facing,
        useWorldLock: input.continuous,
        visible: true,
        slotX: 160,
        slotY: 378,
        slotScale: 1,
      }], { renderNow: true, target: this.rt });

      const pixels = this.app.renderer.extract.canvas(this.rt);
      this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
      this.ctx.drawImage(pixels as unknown as CanvasImageSource, 0, 0, this.canvas.width, this.canvas.height);
      if (this.visible) this.canvas.style.display = 'block';
      this.canvas.dataset.sliceFacing = input.facing;
      if (!this._presented) {
        this._presented = true;
        this.onFirstPresented?.();
      }
    } catch (err) {
      this._failed = true;
      this.canvas.style.display = 'none';
      console.warn('[CharacterPreviewPixi] render failed, fallback to static SVG', err);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stage?.dispose();
    this.stage = null;
    this.rt?.destroy(true);
    this.rt = null;
    this.canvas.remove();
  }
}
