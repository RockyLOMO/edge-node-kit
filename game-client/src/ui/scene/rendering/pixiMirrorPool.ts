/**
 * 76 号 §3.1.4：Pixi `RenderTexture` 镜面池（小屋、时尚馆、美容院镜子），彻底脱离 SVG `<use>`。
 *
 * - 家具纹理序列化时把 `[data-mirror-glass]` 留空（只保留镜框与玻璃底色、斜向高光），倒影本体由本池独立渲染；
 * - 每个镜面用一张 `RenderTexture`（resolution: 2）捕获倒影容器：倒影纹理只在朝向 / 换装 / 姿态变化时经 `SvgTextureBank`
 *   光栅化；角色前后移动只改倒影 `Sprite` 矩阵后局部重绘 `RenderTexture`，绝不每帧重画整棵 DOM / 家具纹理；
 * - 对外层只挂一个 `Sprite(renderTexture)` 在 `y-sorted` 层，镜面框高光仍来自美术源 SVG，视觉与纸娃娃绘本风一致。
 */
import { Container, RenderTexture, Sprite, type Application } from 'pixi.js';
import { NodeSpriteView, type FrameTaskQueue, type WorldBox } from './pixiWorldSprites';
import type { SvgTextureBank } from './svgTextureBank';
import { invertPlainMatrix, matrixRelativeTo, safeBBox, serializeElementLocalMarkup, toPixiMatrix, type PlainMatrix } from './svgRasterSerializer';
import { isElementDisplayed } from './svgRasterSerializer';
import { sceneDepthZIndex } from './sceneDepth';

interface MirrorChildSlot {
  readonly el: Element;
  readonly view: NodeSpriteView;
  readonly holder: Container;
  lastFacing: string;
  lastChildCount: number;
}

interface MirrorSurface {
  readonly glass: Element;
  readonly holder: Container;
  readonly rt: RenderTexture;
  readonly rtSprite: Sprite;
  readonly scene: Container;
  readonly rtRoot: Container;
  children: MirrorChildSlot[];
  clip: WorldBox & { rx: number };
  childListSig: string;
  lastTextureKeys: string;
  sortY: number;
}

function numAttr(el: Element, name: string, fallback = 0): number {
  const v = Number(el.getAttribute(name));
  return Number.isFinite(v) ? v : fallback;
}

/** 解析镜面孔洞的圆角矩形（glass 本地坐标）：来自最近的 clip-path 祖先 */
function resolveMirrorClip(glass: Element): { clip: WorldBox & { rx: number }; clipHost: Element | null } {
  let cur: Element | null = glass.parentElement;
  let depth = 0;
  while (cur && depth < 6) {
    const cpAttr = cur.getAttribute('clip-path');
    if (cpAttr) {
      const m = cpAttr.match(/url\(#([^)]+)\)/);
      const id = m?.[1];
      const svg = (glass as SVGElement).ownerSVGElement;
      if (id && svg) {
        for (const cp of Array.from(svg.querySelectorAll<SVGClipPathElement>('clipPath'))) {
          if (cp.id !== id) continue;
          const rectEl = cp.querySelector('rect');
          const ellEl = cp.querySelector('ellipse');
          const toGlass = invertPlainMatrix(matrixRelativeTo(glass, cur));
          if (rectEl) {
            const x = numAttr(rectEl, 'x');
            const y = numAttr(rectEl, 'y');
            const w = numAttr(rectEl, 'width');
            const h = numAttr(rectEl, 'height');
            const p1 = { x: toGlass.a * x + toGlass.c * y + toGlass.e, y: toGlass.b * x + toGlass.d * y + toGlass.f };
            const p2 = { x: toGlass.a * (x + w) + toGlass.c * (y + h) + toGlass.e, y: toGlass.b * (x + w) + toGlass.d * (y + h) + toGlass.f };
            const minX = Math.min(p1.x, p2.x);
            const minY = Math.min(p1.y, p2.y);
            const width = Math.abs(p2.x - p1.x);
            const height = Math.abs(p2.y - p1.y);
            if (width > 2 && height > 2) {
              return { clip: { x: minX, y: minY, width, height, rx: numAttr(rectEl, 'rx', 8) * Math.abs(toGlass.a) }, clipHost: cur };
            }
          } else if (ellEl) {
            const cx = numAttr(ellEl, 'cx');
            const cy = numAttr(ellEl, 'cy');
            const rx = numAttr(ellEl, 'rx');
            const ry = numAttr(ellEl, 'ry');
            const c = { x: toGlass.a * cx + toGlass.c * cy + toGlass.e, y: toGlass.b * cx + toGlass.d * cy + toGlass.f };
            return { clip: { x: c.x - Math.abs(rx * toGlass.a), y: c.y - Math.abs(ry * toGlass.d), width: 2 * Math.abs(rx * toGlass.a), height: 2 * Math.abs(ry * toGlass.d), rx: 17 }, clipHost: cur };
          }
        }
      }
    }
    cur = cur.parentElement;
    depth += 1;
  }
  return { clip: { x: -17, y: -93, width: 34, height: 86, rx: 17 }, clipHost: null };
}

export class PixiMirrorPool {
  private readonly surfaces = new Map<Element, MirrorSurface>();
  private readonly svg: SVGSVGElement;
  private readonly layerRoot: Container;
  private readonly bank: SvgTextureBank;
  private readonly queue: FrameTaskQueue;
  private readonly sharedDefs: () => string;
  private readonly app: Application;
  private lastRenderCount = 0;
  lastError: string | null = null;

  constructor(opts: { readonly svg: SVGSVGElement; readonly layerRoot: Container; readonly bank: SvgTextureBank; readonly queue: FrameTaskQueue; readonly sharedDefs: () => string; readonly app: Application }) {
    this.svg = opts.svg;
    this.layerRoot = opts.layerRoot;
    this.bank = opts.bank;
    this.queue = opts.queue;
    this.sharedDefs = opts.sharedDefs;
    this.app = opts.app;
  }

  get activeCount(): number {
    return this.surfaces.size;
  }

  get lastRenderTextureCount(): number {
    return this.lastRenderCount;
  }

  private cachedGlasses: Element[] | null = null;
  private scanCounter = 0;

  sync(): void {
    const seen = new Set<Element>();
    this.scanCounter += 1;
    if (!this.cachedGlasses || this.scanCounter % 30 === 1) {
      this.cachedGlasses = Array.from(this.svg.querySelectorAll('[data-mirror-glass]'));
    }
    this.lastRenderCount = 0;

    for (const glass of this.cachedGlasses) {
      if (!glass.isConnected || !isElementDisplayed(glass)) continue;
      seen.add(glass);
      let surface = this.surfaces.get(glass);
      if (!surface) {
        surface = this.createSurface(glass);
        this.surfaces.set(glass, surface);
      }
      this.syncSurface(surface);
    }

    for (const [glass, s] of [...this.surfaces]) {
      if (!seen.has(glass) || !glass.isConnected) {
        this.destroySurface(glass, s);
        if (!glass.isConnected) this.cachedGlasses = null;
      }
    }
  }

  private createSurface(glass: Element): MirrorSurface {
    const { clip } = resolveMirrorClip(glass);
    const w = Math.max(4, Math.round(clip.width));
    const h = Math.max(4, Math.round(clip.height));
    const rt = RenderTexture.create({ width: w, height: h, resolution: 2 });
    rt.source.scaleMode = 'linear';
    rt.source.autoGarbageCollect = false;

    const rtSprite = new Sprite({ texture: rt, eventMode: 'none' });
    rtSprite.position.set(clip.x, clip.y);
    rtSprite.scale.set(clip.width / rt.width, clip.height / rt.height);
    rtSprite.alpha = 0.86;

    const holder = new Container({ label: 'pixi-mirror-holder', sortableChildren: false, eventMode: 'none' });
    holder.addChild(rtSprite);

    const scene = new Container({ label: 'pixi-mirror-rt-scene', sortableChildren: false });
    const rtRoot = new Container({ label: 'pixi-mirror-rt-root', sortableChildren: false });
    rtRoot.position.set(-clip.x, -clip.y);
    scene.addChild(rtRoot);

    this.layerRoot.addChild(holder);
    return { glass, holder, rt, rtSprite, scene, rtRoot, children: [], clip, childListSig: '', lastTextureKeys: '', sortY: 0 };
  }

  private syncSurface(s: MirrorSurface): void {
    const glass = s.glass;
    const mInSvg = matrixRelativeTo(glass, this.svg);
    // y-sorted 层容器与 svg 用户坐标系一致（其自身无额外 transform）
    s.holder.setFromMatrix(toPixiMatrix(mInSvg));

    const owner = glass.closest<SVGElement>('[data-sort-y]');
    const sortY = owner ? numAttr(owner, 'data-sort-y', 168) : 168;
    let domOrder = 0;
    if (owner?.parentElement) domOrder = Array.prototype.indexOf.call(owner.parentElement.children, owner) + 1;
    s.holder.zIndex = sceneDepthZIndex(sortY, 0, domOrder + 1);
    s.holder.visible = true;

    // 子元素列表指纹（不序列化 innerHTML，零大字符串分配）
    const kids = Array.from(glass.children).filter((el) => el.tagName.toLowerCase() !== 'defs' && isElementDisplayed(el, glass));
    const listSig = kids.map((k) => `${k.getAttribute('class')}|${k.getAttribute('data-facing') ?? ''}|${k.childNodes.length}`).join(';');
    let needRtRender = false;

    if (listSig !== s.childListSig) {
      s.childListSig = listSig;
      for (const c of s.children) c.view.dispose();
      s.children = [];
      for (const k of kids) {
        const holder = new Container({ sortableChildren: false });
        const view = new NodeSpriteView({
          bank: this.bank,
          queue: this.queue,
          sharedDefs: this.sharedDefs,
          label: 'mirror-reflection-sprite',
          serialize: () => {
            if (!k.isConnected) return null;
            const box = safeBBox(k);
            return { markup: serializeElementLocalMarkup(k), box };
          },
        });
        holder.addChild(view.root);
        s.rtRoot.addChild(holder);
        s.children.push({ el: k, view, holder, lastFacing: '', lastChildCount: k.childNodes.length });
      }
      needRtRender = true;
    }

    const keysBefore = s.children.map((c) => c.view.textureKey ?? '').join('|');
    let childSigChanged = false;
    for (const slot of s.children) {
      const facing = slot.el.getAttribute('data-facing') ?? '';
      const cnt = slot.el.childNodes.length;
      if (facing !== slot.lastFacing || cnt !== slot.lastChildCount) {
        slot.lastFacing = facing;
        slot.lastChildCount = cnt;
        slot.view.markContentDirty();
        childSigChanged = true;
      }
      slot.view.sync();
      const localM: PlainMatrix = matrixRelativeTo(slot.el, glass);
      slot.holder.setFromMatrix(toPixiMatrix(localM));
    }

    const keysAfter = s.children.map((c) => c.view.textureKey ?? '').join('|');
    const hasVisible = kids.length > 0 && s.children.some((c) => c.view.sprite.visible);
    if (!hasVisible) {
      s.holder.visible = false;
      return;
    }
    if (childSigChanged || keysAfter !== s.lastTextureKeys || keysBefore !== keysAfter) needRtRender = true;
    if (needRtRender) {
      s.lastTextureKeys = keysAfter;
      try {
        this.app.renderer.render({ container: s.scene, target: s.rt, clear: true, clearColor: [0, 0, 0, 0] });
        this.lastRenderCount += 1;
      } catch (err) {
        // 上下文丢失期间渲染失败安全跳过，恢复后下一帧自动重试
        this.lastError = String((err as Error)?.stack || err);
        s.lastTextureKeys = '';
      }
    }
  }

  private destroySurface(glass: Element, s: MirrorSurface): void {
    for (const c of s.children) c.view.dispose();
    s.children = [];
    s.holder.removeFromParent();
    s.holder.destroy({ children: true, texture: false, textureSource: false });
    s.scene.destroy({ children: true, texture: false, textureSource: false });
    s.rt.destroy(true);
    this.surfaces.delete(glass);
  }

  dispose(): void {
    for (const [glass, s] of [...this.surfaces]) this.destroySurface(glass, s);
    this.surfaces.clear();
  }
}
