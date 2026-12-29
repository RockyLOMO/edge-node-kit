/**
 * 76 号 §四 场景 1：小屋 4 类拖拽与微手感的 GPU 视图桥（拆离 `roomEditor.ts`，业务编排留在编辑器，渲染/预览放这里）。
 *
 * - 拖小物品 / 拖包 / 拖玩具 / 拖服饰（`DragGhostController` 统一接入 `DragGhostGpuAdapter`）：
 *   只在 `start` 时提取一次美术字符串与归一化 viewBox 进 Pixi `drag-preview` 层，指针移动只改 `dragRoot` 矩阵
 *   （0 DOM transform 写入、0 SVG 重序列化 / 重栅格化）；DOM `.home-drag-ghost` 保留作极薄语义代理；
 * - 布置模式拖家具 / 抱家具试摆（`showFurnitureGhost`）：静态缓存同一 `(def, rotation)` 的预览纹理（含家具自身旋转/镜像矩阵），
 *   移动只改矩阵位置，叠加 GPU 磁吸网格高亮框（绿/红）与接触光环；拿起自动 GSAP 微浮放大，落位果冻回弹 + 星点尘埃；
 * - 牵手走：角色本体走 Pixi `ActorPixiRig` 矩阵跟随，脚下叠加 GPU 金色接触环；
 * - 横滑镜头：由 `SceneRenderer` 层矩阵驱动 GPU 平移（零 SVG 重绘），本桥不额外建任何计时器/rAF；
 * - 窗帘拉合柔布弹性、衣柜开门轻过冲：GSAP 时间线只改 `spriteView.root`（不承载 `setFromMatrix` 的节点）的 skew，零纹理重烘。
 */
import { CELL, WALL_ROWS } from '../../core/home/room';
import type { FurnitureDef } from '../../core/types';
import { furnitureTransform } from '../../renderers/home/roomScene';
import type { SceneScope } from '../../ui/scope';
import type { DragGhostGpuAdapter } from '../../ui/interaction/dragController';
import type { PixiWorldRenderer } from '../../ui/scene/rendering/pixiWorldRenderer';
import type { WorldBox } from '../../ui/scene/rendering/pixiWorldSprites';
import type { MotionRunnerHandle } from '../../ui/motion/motionTimeline';

export interface HomeDragPixiBridgeOptions {
  readonly getPixiWorld: () => PixiWorldRenderer | null;
  readonly scope: SceneScope;
  readonly clientToLogical: (clientX: number, clientY: number) => { x: number; y: number };
}

function parseViewBox(root: Element): { cx: number; cy: number; w: number; h: number } | null {
  const raw = root.getAttribute('viewBox');
  if (raw) {
    const parts = raw.trim().split(/[\s,]+/).map(Number);
    if (parts.length === 4 && parts.every((n) => Number.isFinite(n)) && parts[2]! > 0 && parts[3]! > 0) {
      return { cx: parts[0]! + parts[2]! / 2, cy: parts[1]! + parts[3]! / 2, w: parts[2]!, h: parts[3]! };
    }
  }
  return null;
}

export class HomeDragPixiBridge {
  private readonly opts: HomeDragPixiBridgeOptions;
  private readonly adapter: DragGhostGpuAdapter;

  private previewInner = '';
  private previewBox: WorldBox = { x: -22, y: -22, width: 44, height: 44 };
  private previewKind: 'item' | 'furniture' | null = null;
  private previewKey = '';
  private lastPos = { x: 0, y: 0 };
  private readonly liftState = { s: 1, lift: 0 };
  private liftHandle: MotionRunnerHandle | null = null;
  private ghostHandles: MotionRunnerHandle[] = [];

  constructor(opts: HomeDragPixiBridgeOptions) {
    this.opts = opts;
    this.adapter = {
      start: (content, logicalX, logicalY) => this.startGhost(content, logicalX, logicalY),
      move: (logicalX, logicalY) => this.moveGhost(logicalX, logicalY),
      end: () => this.endGhost(),
    };
    opts.scope.own(() => this.dispose());
  }

  isActive(): boolean {
    const pw = this.opts.getPixiWorld();
    return Boolean(pw && pw.stats().active);
  }

  ghostAdapter(): DragGhostGpuAdapter {
    return this.adapter;
  }

  /** 逻辑舞台坐标 → 世界 SVG 用户坐标（三次线性采样精确反解 clientToLogical 仿射，再经 getScreenCTM 逆矩阵） */
  private logicalToWorld(logicalX: number, logicalY: number): { x: number; y: number } | null {
    const pw = this.opts.getPixiWorld();
    const svg = pw?.worldSvg;
    if (!pw || !svg) return null;
    const o = this.opts.clientToLogical(0, 0);
    const px = this.opts.clientToLogical(10, 0);
    const py = this.opts.clientToLogical(0, 10);
    const ax = (px.x - o.x) / 10, ay = (px.y - o.y) / 10;
    const bx = (py.x - o.x) / 10, by = (py.y - o.y) / 10;
    const det = ax * by - bx * ay || 1e-6;
    const dx = logicalX - o.x, dy = logicalY - o.y;
    const cx = (by * dx - bx * dy) / det;
    const cy = (-ay * dx + ax * dy) / det;
    const ctm = svg.getScreenCTM();
    if (!ctm) return null;
    const p = new globalThis.DOMPoint(cx, cy).matrixTransform(ctm.inverse());
    return { x: p.x, y: p.y };
  }

  private startGhost(content: Node, logicalX: number, logicalY: number): boolean {
    const pw = this.opts.getPixiWorld();
    if (!pw || !pw.stats().active) return false;
    const el = content instanceof Element ? content : null;
    const vb = el ? parseViewBox(el) : null;
    const innerRaw = el && el.tagName.toLowerCase() === 'svg' ? (el as unknown as { innerHTML: string }).innerHTML : (content as Element).outerHTML ?? '';
    const bw = vb ? vb.w : 44;
    const bh = vb ? vb.h : 38;
    const offset = vb ? `translate(${(-vb.cx).toFixed(2)} ${(-vb.cy).toFixed(2)})` : '';
    this.previewInner = offset ? `<g transform="${offset}">${innerRaw}</g>` : innerRaw;
    this.previewBox = { x: -bw / 2, y: -bh / 2, width: bw, height: bh };
    this.previewKind = 'item';
    this.previewKey = '';
    this.beginLift();
    const wpt = this.logicalToWorld(logicalX, logicalY);
    if (wpt) {
      this.lastPos = wpt;
      pw.setDragPreview(this.previewInner, this.previewBox, { x: wpt.x, y: wpt.y - this.liftState.lift, scale: this.liftState.s, alpha: 0.94 });
    }
    return true;
  }

  private moveGhost(logicalX: number, logicalY: number): boolean {
    const pw = this.opts.getPixiWorld();
    if (!pw || !pw.stats().active) return false;
    if (this.previewKind !== 'item') return false;
    const wpt = this.logicalToWorld(logicalX, logicalY);
    if (!wpt) return false;
    this.lastPos = wpt;
    // 纯矩阵更新：markup 与 box 数值完全不变，Pixi 不重序列化也不重光栅化
    pw.setDragPreview(this.previewInner, this.previewBox, { x: wpt.x, y: wpt.y - this.liftState.lift, scale: this.liftState.s, alpha: 0.94 });
    return true;
  }

  private endGhost(): void {
    this.liftHandle?.cancel();
    this.liftHandle = null;
    this.previewKind = null;
    this.previewKey = '';
    this.previewInner = '';
    const pw = this.opts.getPixiWorld();
    pw?.setDragPreview(null);
  }

  private beginLift(): void {
    this.liftHandle?.cancel();
    this.liftState.s = 1.18;
    this.liftState.lift = 12;
    const pw = this.opts.getPixiWorld();
    if (!pw) return;
    this.liftHandle = pw.motion.tweenProps(this.liftState, { s: 1.18, lift: 12 }, { s: 1.06, lift: 4 }, 210, () => {
      if (this.previewKind) {
        pw.setDragPreview(this.previewInner, this.previewBox, { x: this.lastPos.x, y: this.lastPos.y - this.liftState.lift, scale: this.liftState.s, alpha: 0.94 });
      }
    });
  }

  /** 家具幽灵：纹理只按 (def.id, rotation, 美术工厂串) 缓存一份；每帧仅位置矩阵 + 磁吸框 Graphics 更新 */
  showFurnitureGhost(
    def: FurnitureDef,
    rotation: number,
    x: number,
    y: number,
    w: number,
    h: number,
    valid: boolean,
    makeFullSvg: () => string,
  ): void {
    const pw = this.opts.getPixiWorld();
    if (!pw || !pw.stats().active) return;
    const key = `furn|${def.id}|${rotation}`;
    if (this.previewKind !== 'furniture' || this.previewKey !== key || this.previewInner === '') {
      const full = makeFullSvg();
      const vb = parseViewBoxString(full);
      const innerHtml = full.replace(/^\s*<svg[^>]*>/i, '').replace(/<\/svg>\s*$/i, '');
      const m00 = domMatrixOf(furnitureTransform(def, { x: 0, y: 0, rotation }));
      // art 本地包围盒经 m00 线性变换后在 M00 空间中的中心
      const bwArt = vb ? vb.w : def.artW;
      const bhArt = vb ? vb.h : def.artH;
      const cxArt = vb ? vb.cx : def.artW / 2;
      const cyArt = vb ? vb.cy : def.artH / 2;
      const corners = [
        { x: cxArt - bwArt / 2, y: cyArt - bhArt / 2 }, { x: cxArt + bwArt / 2, y: cyArt - bhArt / 2 },
        { x: cxArt - bwArt / 2, y: cyArt + bhArt / 2 }, { x: cxArt + bwArt / 2, y: cyArt + bhArt / 2 },
      ].map((p) => m00Point(m00, p.x, p.y));
      const xs = corners.map((p) => p.x), ys = corners.map((p) => p.y);
      const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
      const ccx = (minX + maxX) / 2, ccy = (minY + maxY) / 2;
      const bw = Math.max(12, maxX - minX + 8), bh = Math.max(12, maxY - minY + 8);
      this.previewInner = `<g transform="matrix(${m00.a.toFixed(4)} ${m00.b.toFixed(4)} ${m00.c.toFixed(4)} ${m00.d.toFixed(4)} ${m00.e.toFixed(3)} ${m00.f.toFixed(3)})">${innerHtml}</g>`;
      this.previewBox = { x: ccx - bw / 2, y: ccy - bh / 2, width: bw, height: bh };
      this.previewKey = key;
      this.previewKind = 'furniture';
      this.beginLift();
    }
    this.previewKind = 'furniture';
    const m00 = domMatrixOf(furnitureTransform(def, { x: 0, y: 0, rotation }));
    const mxy = domMatrixOf(furnitureTransform(def, { x, y, rotation }));
    const centerX = this.previewBox.x + this.previewBox.width / 2 + (mxy.e - m00.e);
    const centerY = this.previewBox.y + this.previewBox.height / 2 + (mxy.f - m00.f);
    this.lastPos = { x: centerX, y: centerY };
    pw.setDragPreview(this.previewInner, this.previewBox, {
      x: centerX, y: centerY - this.liftState.lift, scale: this.liftState.s, alpha: valid ? 0.88 : 0.72,
    });
    pw.setSnapHighlight(
      { x: x * CELL, y: (y + WALL_ROWS) * CELL, width: w * CELL, height: h * CELL },
      valid,
      { x: (x + w / 2) * CELL, y: (y + WALL_ROWS + h) * CELL - 2, rx: Math.max(12, w * CELL * 0.42) },
    );
  }

  hideFurnitureGhost(): void {
    if (this.previewKind === 'furniture') this.endGhost();
    this.opts.getPixiWorld()?.setSnapHighlight(null);
  }

  showHandHoldRing(x: number, y: number): void {
    const pw = this.opts.getPixiWorld();
    if (!pw || !pw.stats().active) return;
    pw.setSnapHighlight(null, true, { x, y: y + 3, rx: 24 });
  }

  hideHandHoldRing(): void {
    const pw = this.opts.getPixiWorld();
    pw?.setSnapHighlight(null);
  }

  /** 家具落位果冻回弹 + 星点尘埃（视觉回调，不触发任何扣款/库存事务） */
  playPlaceJuice(instanceId: string, worldX: number, worldY: number): void {
    const pw = this.opts.getPixiWorld();
    if (!pw || !pw.stats().active) return;
    this.endGhost();
    pw.worldFx.emitDust(worldX, worldY + 2);
    for (let i = 0; i < 4; i += 1) pw.worldFx.emitSparkle(worldX + (i - 1.5) * 12, worldY - 14 - (i % 2) * 8);
    const h = setTimeout(() => {
      const world = this.opts.getPixiWorld();
      if (!world || world !== pw) return;
      const dom = pw.worldSvg?.querySelector(`.furn[data-id="${cssEscapeSafe(instanceId)}"]`);
      const juiceNode = pw.getEntityJuiceNodeByDomRoot(dom);
      if (juiceNode) pw.motion.squish(juiceNode, 'place');
    }, 40);
    this.opts.scope.own(() => clearTimeout(h));
  }

  /** 窗帘柔布弹性：轻微 skew 布料回摆，不触发 SVG 重栅格化 */
  playCurtainElastic(zone: string): void {
    const pw = this.opts.getPixiWorld();
    if (!pw || !pw.stats().active) return;
    const dom = pw.worldSvg?.querySelector(`[data-curtain-zone="${cssEscapeSafe(zone)}"]`);
    const node = pw.getEntityJuiceNodeByDomRoot(dom);
    if (node) pw.motion.doorOvershoot(0, 1, (v) => { if (!node.destroyed) node.skew.x = (1 - v) * 0.13; }, 420);
  }

  /** 衣柜开门轻过冲 */
  playWardrobeSwing(): void {
    const pw = this.opts.getPixiWorld();
    if (!pw || !pw.stats().active) return;
    const dom = pw.worldSvg?.querySelector('.furn[data-def*="wardrobe"], [data-home-prop="wardrobe"]');
    const node = pw.getEntityJuiceNodeByDomRoot(dom);
    if (node) pw.motion.doorOvershoot(0, 1, (v) => { if (!node.destroyed) node.skew.x = (1 - v) * 0.09; }, 380);
  }

  dispose(): void {
    this.endGhost();
    for (const h of this.ghostHandles) h.cancel();
    this.ghostHandles = [];
    const pw = this.opts.getPixiWorld();
    pw?.setSnapHighlight(null);
  }
}

function cssEscapeSafe(s: string): string {
  return s.replace(/["\\]/g, '');
}

function parseViewBoxString(svg: string): { cx: number; cy: number; w: number; h: number } | null {
  const m = svg.match(/viewBox="([^"]+)"/i);
  if (!m) return null;
  const parts = m[1]!.trim().split(/[\s,]+/).map(Number);
  if (parts.length !== 4 || !parts.every((n) => Number.isFinite(n)) || parts[2]! <= 0 || parts[3]! <= 0) return null;
  return { cx: parts[0]! + parts[2]! / 2, cy: parts[1]! + parts[3]! / 2, w: parts[2]!, h: parts[3]! };
}

interface PlainM { a: number; b: number; c: number; d: number; e: number; f: number }

function domMatrixOf(transformStr: string): PlainM {
  // 解析 furnitureTransform 输出的 translate / rotate / scale 序列（纯算术，不依赖全局 DOMMatrix，保证 Node 测试环境也可加载）
  const m: PlainM = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
  const re = /(translate|rotate|scale)\(([^)]*)\)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(transformStr)) !== null) {
    const args = match[2]!.trim().split(/[\s,]+/).filter(Boolean).map(Number);
    let op: PlainM;
    if (match[1] === 'translate') {
      const tx = args[0] || 0, ty = args[1] || 0;
      op = { a: 1, b: 0, c: 0, d: 1, e: tx, f: ty };
    } else if (match[1] === 'scale') {
      const sx = args[0] || 1, sy = args.length > 1 ? args[1]! : sx;
      op = { a: sx, b: 0, c: 0, d: sy, e: 0, f: 0 };
    } else {
      const rad = ((args[0] || 0) * Math.PI) / 180;
      op = { a: Math.cos(rad), b: Math.sin(rad), c: -Math.sin(rad), d: Math.cos(rad), e: 0, f: 0 };
    }
    // 当前累乘 m ∘ op（先 op 后 m）
    const next: PlainM = {
      a: m.a * op.a + m.c * op.b,
      b: m.b * op.a + m.d * op.b,
      c: m.a * op.c + m.c * op.d,
      d: m.b * op.c + m.d * op.d,
      e: m.a * op.e + m.c * op.f + m.e,
      f: m.b * op.e + m.d * op.f + m.f,
    };
    m.a = next.a; m.b = next.b; m.c = next.c; m.d = next.d; m.e = next.e; m.f = next.f;
  }
  return m;
}

function m00Point(m: PlainM, x: number, y: number): { x: number; y: number } {
  return { x: m.a * x + m.c * y + m.e, y: m.b * x + m.d * y + m.f };
}
