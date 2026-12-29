/**
 * 76 号阶段 3：Motion Lab 宠物 Pixi 呈现器（单轨收口）。
 *
 * - 与实景 Pixi 宠物完全同一个 `WorldPetPixiView`（`animalPose` 驱动摆尾/俯仰/缩放/离地），
 *   共享全局唯一 `PIXI.Application`、共享 `SvgTextureBank` 纹理缓存；
 * - 不搬动共享 `app.canvas`：渲染进自有 `RenderTexture` 后合成到覆盖层内本地 2D canvas，
 *   位置与 `pixiHost`（已按 `scene.viewBox` 精确映射）共用 1120×460 场景坐标；
 * - 不运行旧 DOM 步态补丁：artSource 仅提供当前朝向的静态外观 SVG 供光栅化。
 */
import { Container, RenderTexture, type Application } from 'pixi.js';
import type { ActorGaitState } from '../../../core/scene/movement/actorMotion';
import type { PetKind, FacingDir } from '../../../core/types';
import type { Content } from '../../../core/content';
import { renderPet4DirInner } from '../../../renderers/actor/pets';
import { WorldPetPixiView } from '../rendering/pixiWorldActorView';
import { FrameTaskQueue } from '../rendering/pixiWorldSprites';
import { getSharedWorldTextureBank } from '../rendering/pixiWorldRenderer';
import { getSharedPixiApplication } from '../actor/actorPixiStage';

export interface LabPetSlotRenderSpec {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
  readonly facing: FacingDir;
  readonly species: PetKind;
  readonly artKey: string;
  readonly gait: ActorGaitState;
}

interface PetSlotEntry {
  readonly wrapper: Container;
  readonly artSource: SVGGElement;
  readonly offsetG: SVGGElement;
  readonly petG: SVGGElement;
  readonly view: WorldPetPixiView;
  artSig: string;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const SCENE_W = 1120;
const SCENE_H = 460;

export class MotionLabPetPixiRenderer {
  readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D | null;
  private app: Application | null = null;
  private rt: RenderTexture | null = null;
  private readonly stageRoot = new Container({ label: 'motion-lab-pet-pixi-root', sortableChildren: true, eventMode: 'none' });
  private readonly entries: PetSlotEntry[] = [];
  private readonly artHost: SVGSVGElement;
  private readonly queue = new FrameTaskQueue(32);
  private disposed = false;
  private serialChain: Promise<void> = Promise.resolve();

  constructor(private readonly content: Content) {
    this.canvas = document.createElement('canvas');
    this.canvas.width = SCENE_W;
    this.canvas.height = SCENE_H;
    this.canvas.setAttribute('aria-hidden', 'true');
    this.canvas.setAttribute('data-lab-pet-pixi-canvas', '1');
    this.canvas.style.cssText = `position:absolute;left:0;top:0;width:${SCENE_W}px;height:${SCENE_H}px;pointer-events:none;display:none;`;
    this.ctx = this.canvas.getContext('2d');

    this.artHost = document.createElementNS(SVG_NS, 'svg');
    this.artHost.setAttribute('width', '100');
    this.artHost.setAttribute('height', '100');
    this.artHost.setAttribute('aria-hidden', 'true');
    this.artHost.style.cssText = 'position:fixed;left:-10000px;top:0;width:100px;height:100px;opacity:0;pointer-events:none;overflow:hidden;';
    if (typeof document !== 'undefined' && document.body) document.body.appendChild(this.artHost);
  }

  static async create(content: Content): Promise<MotionLabPetPixiRenderer> {
    const r = new MotionLabPetPixiRenderer(content);
    const [{ app }, bank] = await Promise.all([getSharedPixiApplication(), Promise.resolve(getSharedWorldTextureBank())]);
    void bank;
    app.ticker.stop();
    r.app = app;
    r.rt = RenderTexture.create({ width: SCENE_W, height: SCENE_H, resolution: 1 });
    return r;
  }

  attachTo(host: HTMLElement): void {
    if (this.disposed || this.canvas.parentElement === host) return;
    host.appendChild(this.canvas);
  }

  setVisible(visible: boolean): void {
    if (this.disposed) return;
    this.canvas.style.display = visible ? 'block' : 'none';
  }

  /** 连续播放：非阻塞排入同步与光栅化任务后立即用当前已就绪纹理提交一帧 */
  drawContinuous(slots: readonly LabPetSlotRenderSpec[], motionScale: number): void {
    if (this.disposed || !this.app || !this.rt) return;
    this.syncSlots(slots, motionScale);
    this.queue.drain(24);
    this.renderToCanvas();
  }

  /** 定点 seek / 外部桥：等待队列内纹理异步解码完成后保证首帧像素已上屏 */
  drawSettled(slots: readonly LabPetSlotRenderSpec[], motionScale: number): Promise<void> {
    this.serialChain = this.serialChain.then(async () => {
      if (this.disposed || !this.app || !this.rt) return;
      this.syncSlots(slots, motionScale);
      for (let i = 0; i < 10; i += 1) {
        this.queue.drain(64);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      this.renderToCanvas();
    }).catch(() => undefined);
    return this.serialChain;
  }

  private syncSlots(slots: readonly LabPetSlotRenderSpec[], motionScale: number): void {
    const bank = getSharedWorldTextureBank();
    while (this.entries.length > slots.length) {
      const e = this.entries.pop()!;
      e.view.dispose();
      e.artSource.remove();
      e.wrapper.removeFromParent();
      e.wrapper.destroy({ children: true });
    }
    while (this.entries.length < slots.length) {
      const wrapper = new Container({ label: `lab-pet-slot-${this.entries.length}`, sortableChildren: false, eventMode: 'none' });
      const artSource = document.createElementNS(SVG_NS, 'g') as SVGGElement;
      const offsetG = document.createElementNS(SVG_NS, 'g') as SVGGElement;
      const petG = document.createElementNS(SVG_NS, 'g') as SVGGElement;
      petG.setAttribute('class', 'room-pet is-walking');
      offsetG.appendChild(petG);
      artSource.appendChild(offsetG);
      this.artHost.appendChild(artSource);
      const view = new WorldPetPixiView({
        artSource,
        rootEl: artSource,
        bank,
        queue: this.queue,
        sharedDefs: () => '',
      });
      wrapper.addChild(view.root);
      this.stageRoot.addChild(wrapper);
      this.entries.push({ wrapper, artSource, offsetG, petG, view, artSig: '' });
    }

    for (let i = 0; i < slots.length; i += 1) {
      const s = slots[i]!;
      const e = this.entries[i]!;
      e.wrapper.position.set(s.x, s.y);
      e.wrapper.scale.set(s.scale, s.scale);
      const sig = `${s.artKey}#${s.facing}`;
      if (e.artSig !== sig) {
        const def = this.content.petDef(s.species);
        if (!def) continue;
        e.offsetG.setAttribute('transform', s.facing === 'left' ? 'scale(-1 1) translate(-50 -95)' : 'translate(-50 -95)');
        e.petG.setAttribute('data-facing', s.facing);
        e.petG.innerHTML = renderPet4DirInner(s.species, def, { color: undefined });
        e.artSig = sig;
        e.view.markArtDirty();
      }
      e.view.sync({
        visible: true,
        gait: s.gait,
        species: s.species,
        motionScale,
      });
    }
  }

  private renderToCanvas(): void {
    if (!this.app || !this.rt || !this.ctx) return;
    this.app.renderer.render({ container: this.stageRoot, target: this.rt, clear: true });
    const out = this.app.renderer.extract.canvas(this.rt);
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.ctx.drawImage(out as unknown as CanvasImageSource, 0, 0);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const e of this.entries) {
      e.view.dispose();
      e.artSource.remove();
      e.wrapper.removeFromParent();
      e.wrapper.destroy({ children: true });
    }
    this.entries.length = 0;
    this.stageRoot.destroy({ children: true });
    this.rt?.destroy(true);
    this.rt = null;
    this.artHost.remove();
    this.canvas.remove();
  }
}
