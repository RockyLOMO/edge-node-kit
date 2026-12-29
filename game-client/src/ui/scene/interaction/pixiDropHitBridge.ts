/**
 * 76 号 §3.1.3：跨场景共享的「GPU drag-preview 预览 + 纯数学投放命中」桥（超市购物车篮、小屋小物品等通用）。
 *
 * - 拖拽预览进入 Pixi `drag-preview` 层：只在 start 时序列化一次美术字符串与 viewBox，指针移动只改 `Container` 矩阵
 *   （DOM 仅保留一个 `display:none` 的 `[data-item-preview]` 代理节点承载 `data-*` 属性，零逐帧 SVG 重栅格化）；
 * - 投放命中不再每帧 `document.elementsFromPoint` 扫整棵 SVG DOM 树：拖拽开始时把 owner 内 `[data-item-drop]` 注册进
 *   `SpatialHitResolver` 空间网格（一次 `getBBox`），命中时走 `queryRegionPoint` 纯数学点选 + 弹窗可见性遮挡检查 + 48px 热区检查。
 */
import type { Vec2 } from '../../../core/home/roomNav';
import type { ItemMotionController } from './itemMotionController';
import type { PixiWorldRenderer } from '../rendering/pixiWorldRenderer';
import { matrixRelativeTo, applyPlainMatrix, safeBBox } from '../rendering/svgRasterSerializer';
import type { WorldBox } from '../rendering/pixiWorldSprites';

interface DropRegionRecord {
  readonly id: string;
  readonly el: Element;
  readonly bounds: WorldBox;
}

let bridgeSeq = 0;

export class PixiDropHitBridge {
  private readonly idPrefix = `pdh-${++bridgeSeq}`;
  private readonly records = new Map<string, DropRegionRecord>();
  private regionOwner: Element | null = null;
  private regionsDirty = true;
  private previewMarkup = '';
  private previewBox: WorldBox = { x: -20, y: -22, width: 40, height: 42 };

  constructor(private readonly getWorld: () => PixiWorldRenderer | null) {}

  /** 绑定 ItemMotionController：预览与投放命中即刻切换到 GPU 预览 + 空间网格数学查询 */
  bindItemMotion(controller: ItemMotionController): void {
    controller.setPixiIntegration({
      preview: (artworkSvg, point) => this.renderPreview(artworkSvg, point),
      hitsDrop: (owner, point) => this.hitsDrop(owner, point),
    });
  }

  renderPreview(artworkSvg: string | null, point: Vec2 | null): void {
    const pw = this.getWorld();
    if (!pw) return;
    if (artworkSvg !== null) {
      this.previewMarkup = artworkSvg;
      this.regionsDirty = true;
      if (point) {
        pw.setDragPreview(artworkSvg, this.previewBox, { x: point.x, y: point.y, scale: 1, alpha: 0.92 });
      }
      return;
    }
    if (!point) {
      this.previewMarkup = '';
      pw.setDragPreview(null);
      this.clearRegions();
      return;
    }
    if (this.previewMarkup) {
      pw.setDragPreview(this.previewMarkup, this.previewBox, { x: point.x, y: point.y, scale: 1, alpha: 0.92 });
    }
  }

  private clearRegions(): void {
    const pw = this.getWorld();
    if (pw) for (const id of this.records.keys()) pw.hitResolver.removeRegion(id);
    this.records.clear();
    this.regionOwner = null;
    this.regionsDirty = true;
  }

  private syncRegions(owner: Element, svg: SVGSVGElement): void {
    this.clearRegions();
    const targets = Array.from(owner.querySelectorAll('[data-item-drop]'));
    for (let i = 0; i < targets.length; i += 1) {
      const el = targets[i]!;
      const b = safeBBox(el);
      const m = matrixRelativeTo(el, svg);
      const corners = [
        applyPlainMatrix(m, b.x, b.y),
        applyPlainMatrix(m, b.x + b.width, b.y),
        applyPlainMatrix(m, b.x, b.y + b.height),
        applyPlainMatrix(m, b.x + b.width, b.y + b.height),
      ];
      const minX = Math.min(...corners.map((c) => c.x));
      const maxX = Math.max(...corners.map((c) => c.x));
      const minY = Math.min(...corners.map((c) => c.y));
      const maxY = Math.max(...corners.map((c) => c.y));
      if (maxX - minX <= 0 || maxY - minY <= 0) continue;
      const id = `${this.idPrefix}-${i}`;
      const bounds = { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
      pwResolverRegister(this.getWorld(), id, bounds, i);
      this.records.set(id, { id, el, bounds });
    }
    this.regionOwner = owner;
    this.regionsDirty = false;
  }

  /** 纯数学投放命中：弹窗遮挡检查 + SpatialHitResolver 空间网格点选 + ≥48px 屏幕热区检查 */
  hitsDrop(owner: Element, point: { clientX: number; clientY: number }): boolean {
    const pw = this.getWorld();
    if (!pw || !owner.isConnected) return false;
    const svg = pw.worldSvg;
    if (!svg) return false;

    // 弹窗遮挡：只扫极少的模态遮罩层节点（通常 0–1 个），不扫 SVG 子树
    const backdrops = document.querySelectorAll('.modal-backdrop');
    for (const b of Array.from(backdrops)) {
      const cs = getComputedStyle(b);
      if (cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) > 0.02) {
        if (!b.contains(owner)) return false;
      }
    }

    if (this.regionsDirty || this.regionOwner !== owner) {
      this.syncRegions(owner, svg);
    }
    const ctm = svg.getScreenCTM();
    if (!ctm) return false;
    const local = new DOMPoint(point.clientX, point.clientY).matrixTransform(ctm.inverse());
    const hit = pw.hitResolver.queryRegionPoint({ x: local.x, y: local.y }, { tag: 'item-drop', maxRadius: 0 });
    if (!hit) return false;
    const rec = this.records.get(hit.id);
    if (!rec || !owner.contains(rec.el)) return false;
    const sw = rec.bounds.width * Math.abs(ctm.a);
    const sh = rec.bounds.height * Math.abs(ctm.d);
    return sw >= 48 && sh >= 48;
  }

  dispose(): void {
    this.renderPreview(null, null);
  }
}

function pwResolverRegister(pw: PixiWorldRenderer | null, id: string, bounds: WorldBox, priority: number): void {
  pw?.hitResolver.registerRegion({ id, bounds, priority, tag: 'item-drop' });
}
