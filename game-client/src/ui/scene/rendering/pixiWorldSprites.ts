/**
 * 76 号 §3.1.5：Pixi 世界层节点精灵与 512×512 静态瓦片网格。
 *
 * - `FrameTaskQueue` 统一限制每帧新启动的 SVG→Texture 光栅化数量（默认 6 个/帧），避免整屋重绘/镜头跳进新街区
 *   时一次性并发几十张 SVG 解码造成 iPad 掉帧；未轮到的新帧请求按最近请求替换；
 * - `NodeSpriteView` 把单个 SVG 片段绑定成 GPU `Sprite`（内容寻址 key + `SvgTextureBank` 引用计数）：
 *   未变内容零重栅格化；位置/变换移动只改 Pixi 矩阵，不重新生成纹理；
 * - `StaticTileGrid` 将 `environment` / `backdrop` 等大型静态层按 512×512 世界单位切瓦片（4px 出血消缝）：
 *   只驻留视口 + 缓冲范围内的瓦片，节点序列化片段按元素缓存复用，镜头平移几乎零新光栅化。
 */
import { Container, Sprite, type Texture } from 'pixi.js';
import type { SvgRasterSpec, SvgTextureBank } from './svgTextureBank';
import { hashSvgKey } from './svgTextureBank';
import { serializeElementWorldFragment, worldBoxInAncestor } from './svgRasterSerializer';

export interface WorldBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface FrameTask {
  readonly owner: object;
  readonly run: () => Promise<void> | void;
  readonly isValid?: () => boolean;
}

export class FrameTaskQueue {
  private readonly items: FrameTask[] = [];
  private readonly queuedOwners = new Set<object>();
  private budgetPerFrame: number;

  constructor(budgetPerFrame = 6) {
    this.budgetPerFrame = Math.max(1, budgetPerFrame);
  }

  setBudget(b: number): void {
    this.budgetPerFrame = Math.max(1, b);
  }

  push(owner: object, run: () => Promise<void> | void, opts: { front?: boolean; isValid?: () => boolean } = {}): void {
    if (this.queuedOwners.has(owner)) return;
    this.queuedOwners.add(owner);
    const task: FrameTask = { owner, run, isValid: opts.isValid };
    if (opts.front) this.items.unshift(task);
    else this.items.push(task);
  }

  get pendingCount(): number {
    return this.items.length;
  }

  drain(budget = this.budgetPerFrame): number {
    let started = 0;
    while (started < budget && this.items.length > 0) {
      const task = this.items.shift()!;
      this.queuedOwners.delete(task.owner);
      // 失效任务（例如已离屏回收的瓦片）直接丢弃，不占每帧光栅化预算
      if (task.isValid && !task.isValid()) continue;
      started += 1;
      void task.run();
    }
    return started;
  }

  clear(): void {
    this.items.length = 0;
    this.queuedOwners.clear();
  }
}

export interface NodeSpriteSpecResult {
  readonly markup: string;
  readonly box: WorldBox;
  readonly empty?: boolean;
}

export interface NodeSpriteViewOptions {
  readonly bank: SvgTextureBank;
  readonly queue: FrameTaskQueue;
  readonly sharedDefs: () => string;
  readonly serialize: () => NodeSpriteSpecResult | null;
  readonly label?: string;
  readonly resolution?: number;
  /** 返回 false 时在出队前丢弃本次任务（例如美术节点被临时停靠到场景外），不碰已持有纹理并复位 queued */
  readonly isValid?: () => boolean;
}

export class NodeSpriteView {
  readonly root = new Container({ sortableChildren: false, eventMode: 'none' });
  readonly sprite: Sprite;
  private readonly opts: NodeSpriteViewOptions;
  private heldKey: string | null = null;
  private contentDirty = true;
  private queued = false;
  private seq = 0;
  private displayVisible = true;
  private displayAlpha = 1;
  private disposed = false;
  private appliedBox: WorldBox | null = null;
  private retryAfterMs = 0;

  constructor(opts: NodeSpriteViewOptions) {
    this.opts = opts;
    this.sprite = new Sprite({ eventMode: 'none', label: opts.label ?? 'world-node-sprite' });
    this.sprite.visible = false;
    this.sprite.roundPixels = false;
    this.root.addChild(this.sprite);
  }

  get textureKey(): string | null {
    return this.heldKey;
  }

  markContentDirty(): void {
    if (this.disposed) return;
    this.contentDirty = true;
  }

  setDisplayVisible(visible: boolean): void {
    this.displayVisible = visible;
    this.syncSpriteVisibility();
  }

  setDisplayAlpha(alpha: number): void {
    const a = Math.max(0, Math.min(1, alpha));
    if (Math.abs(a - this.displayAlpha) < 0.004) return;
    this.displayAlpha = a;
    this.syncSpriteVisibility();
  }

  private syncSpriteVisibility(): void {
    const v = this.displayVisible && this.displayAlpha > 0.004 && this.heldKey !== null;
    if (this.sprite.visible !== v) this.sprite.visible = v;
    if (this.sprite.alpha !== this.displayAlpha) this.sprite.alpha = this.displayAlpha;
  }

  /** 每帧由所属层同步（visible 变化即时生效；content 变更走队列去抖重栅格化） */
  sync(): void {
    if (this.disposed) return;
    this.syncSpriteVisibility();
    if (!this.contentDirty || this.queued) return;
    // 已持有纹理且当前隐藏的精灵（如被 Pixi 2.5D rig 接管的底座贴图、非激活静态 poseView）不后台白烘；
    // 重新显示时先用旧纹理当帧上屏（不闪空图）并照常排队刷新为新内容。
    if (!this.displayVisible && this.heldKey !== null) return;
    if (this.retryAfterMs > 0 && performance.now() < this.retryAfterMs) return;
    this.queued = true;
    this.opts.queue.push(this, () => this.rasterize(), {
      isValid: () => {
        const valid = !this.disposed && (this.opts.isValid ? this.opts.isValid() : true);
        if (!valid) this.queued = false;
        return valid;
      },
    });
  }

  private async rasterize(): Promise<void> {
    try {
      if (this.disposed) return;
      const spec = this.opts.serialize();
      if (!spec || spec.empty || !(spec.box.width > 0.2) || !(spec.box.height > 0.2) || !spec.markup) {
        this.contentDirty = false;
        if (this.heldKey !== null) {
          this.opts.bank.release(this.heldKey);
          this.heldKey = null;
        }
        this.syncSpriteVisibility();
        return;
      }
      const defs = this.opts.sharedDefs();
      const boxKey = `${spec.box.x.toFixed(2)},${spec.box.y.toFixed(2)},${spec.box.width.toFixed(2)},${spec.box.height.toFixed(2)}`;
      const key = `node:${hashSvgKey(`${spec.markup}|${boxKey}|${defs}`)}`;
      this.contentDirty = false;
      if (key === this.heldKey) return;

      const mySeq = ++this.seq;
      const rasterSpec: SvgRasterSpec = {
        innerSvg: spec.markup,
        viewBox: `${spec.box.x} ${spec.box.y} ${spec.box.width} ${spec.box.height}`,
        logicalWidth: Math.max(1, spec.box.width),
        logicalHeight: Math.max(1, spec.box.height),
        resolution: this.opts.resolution ?? 2,
        sharedDefs: defs,
      };
      const tex = await this.opts.bank.acquire(key, () => rasterSpec);
      if (this.disposed || mySeq !== this.seq || this.sprite.destroyed) {
        if (tex) this.opts.bank.release(key);
        else if (!this.disposed) this.contentDirty = true;
        return;
      }
      if (!tex) {
        this.retryAfterMs = performance.now() + 800;
        this.contentDirty = true;
        return;
      }
      this.retryAfterMs = 0;
      const oldKey = this.heldKey;
      this.heldKey = key;
      if (oldKey && oldKey !== key) this.opts.bank.release(oldKey);
      this.applyTexture(tex, spec.box);
    } finally {
      this.queued = false;
    }
  }

  private applyTexture(tex: Texture, box: WorldBox): void {
    this.appliedBox = box;
    if (this.sprite.texture !== tex) this.sprite.texture = tex;
    this.sprite.position.set(box.x, box.y);
    const tw = tex.width > 0 ? tex.width : box.width;
    const th = tex.height > 0 ? tex.height : box.height;
    this.sprite.scale.set(box.width / tw, box.height / th);
    this.syncSpriteVisibility();
  }

  /** 仅更新精灵在父容器中的位置/缩放框（transform 移动时零重栅格化） */
  setPlacementBox(box: WorldBox): void {
    this.appliedBox = box;
    this.sprite.position.set(box.x, box.y);
    const tw = this.sprite.texture.width > 0 ? this.sprite.texture.width : box.width;
    const th = this.sprite.texture.height > 0 ? this.sprite.texture.height : box.height;
    this.sprite.scale.set(box.width / tw, box.height / th);
  }

  /** 直接注入调用方已知纹理与框（例如 RenderTexture 镜面或共享图集精灵） */
  setDirectTexture(tex: Texture | null, box: WorldBox): void {
    this.heldKey = tex ? '__direct__' : null;
    if (!tex) {
      this.sprite.visible = false;
      return;
    }
    this.applyTexture(tex, box);
  }

  get currentBox(): WorldBox | null {
    return this.appliedBox;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.seq += 1;
    if (this.heldKey && this.heldKey !== '__direct__') this.opts.bank.release(this.heldKey);
    this.heldKey = null;
    this.root.removeFromParent();
    this.root.destroy({ children: true, texture: false, textureSource: false });
  }
}

export const PIXI_WORLD_TILE_SIZE = 512;
const TILE_BLEED = 4;
const TILE_MARGIN = 256;

interface TileRecord {
  readonly key: string;
  readonly ix: number;
  readonly iy: number;
  readonly sprite: Sprite;
  heldKey: string | null;
  loadedGridRev: number;
  queued: boolean;
  dead?: boolean;
  lastSeenFrame: number;
}

interface IndexedTileNode {
  readonly el: Element;
  box: WorldBox;
}

function boxIntersect(a: WorldBox, b: WorldBox): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

/** 512×512 世界瓦片网格（驻留视口附近瓦片，预算内按距镜头中心距离由近及远光栅化） */
export class StaticTileGrid {
  readonly container: Container;
  private readonly bank: SvgTextureBank;
  private readonly queue: FrameTaskQueue;
  private readonly sharedDefs: () => string;
  private readonly layerG: Element;
  private nodes: IndexedTileNode[] = [];
  private readonly tiles = new Map<string, TileRecord>();
  private readonly fragCache = new Map<Element, { rev: number; frag: string; box: WorldBox }>();
  private gridRev = 1;
  private frameId = 0;
  private needsRefresh = false;
  private lastRefreshMs = 0;
  private disposed = false;

  constructor(opts: { readonly bank: SvgTextureBank; readonly queue: FrameTaskQueue; readonly sharedDefs: () => string; readonly layerG: Element; readonly label?: string; readonly zIndex?: number }) {
    this.bank = opts.bank;
    this.queue = opts.queue;
    this.sharedDefs = opts.sharedDefs;
    this.layerG = opts.layerG;
    this.container = new Container({ label: opts.label ?? 'static-tile-grid', eventMode: 'none', sortableChildren: false });
    this.container.zIndex = opts.zIndex ?? 0;
  }

  setNodes(els: readonly Element[]): void {
    this.nodes = els.map((el) => ({ el, box: worldBoxInAncestor(el, this.layerG) }));
    const alive = new Set(els);
    for (const key of [...this.fragCache.keys()]) if (!alive.has(key)) this.fragCache.delete(key);
    this.gridRev += 1;
  }

  markDirty(): void {
    this.needsRefresh = true;
  }

  refreshBounds(): void {
    for (const n of this.nodes) n.box = worldBoxInAncestor(n.el, this.layerG);
    this.gridRev += 1;
  }

  get residentTileCount(): number {
    return this.tiles.size;
  }

  get loadedTileCount(): number {
    let n = 0;
    for (const t of this.tiles.values()) if (t.heldKey !== null) n += 1;
    return n;
  }

  private fragmentFor(n: IndexedTileNode): string {
    const hit = this.fragCache.get(n.el);
    if (hit && hit.rev === this.gridRev) return hit.frag;
    const frag = serializeElementWorldFragment(n.el);
    this.fragCache.set(n.el, { rev: this.gridRev, frag, box: n.box });
    return frag;
  }

  sync(viewWorld: { minX: number; minY: number; maxX: number; maxY: number }): void {
    if (this.disposed) return;
    const now = performance.now();
    if (this.needsRefresh && now - this.lastRefreshMs >= 180) {
      this.needsRefresh = false;
      this.lastRefreshMs = now;
      this.gridRev += 1;
    }
    this.frameId += 1;
    const frame = this.frameId;
    const ts = PIXI_WORLD_TILE_SIZE;
    const minIx = Math.floor((viewWorld.minX - TILE_MARGIN) / ts);
    const maxIx = Math.floor((viewWorld.maxX + TILE_MARGIN) / ts);
    const minIy = Math.floor((viewWorld.minY - TILE_MARGIN) / ts);
    const maxIy = Math.floor((viewWorld.maxY + TILE_MARGIN) / ts);
    const cx = (viewWorld.minX + viewWorld.maxX) * 0.5;
    const cy = (viewWorld.minY + viewWorld.maxY) * 0.5;

    const needed: Array<{ ix: number; iy: number; d2: number }> = [];
    for (let iy = minIy; iy <= maxIy; iy += 1) {
      for (let ix = minIx; ix <= maxIx; ix += 1) {
        const tx = ix * ts;
        const ty = iy * ts;
        const tileBox: WorldBox = { x: tx, y: ty, width: ts, height: ts };
        let hit = false;
        for (const n of this.nodes) {
          if (boxIntersect(n.box, tileBox)) { hit = true; break; }
        }
        if (!hit) continue;
        needed.push({ ix, iy, d2: (tx + ts / 2 - cx) ** 2 + (ty + ts / 2 - cy) ** 2 });
      }
    }

    // 清理已离开驻留范围的瓦片（按本帧实际 needed 集合判定；先更新 lastSeenFrame 再淘汰会误删全部旧瓦片）
    const neededKeys = new Set<string>();
    for (const item of needed) neededKeys.add(`${item.ix},${item.iy}`);
    for (const [key, t] of [...this.tiles]) {
      if (neededKeys.has(key)) continue;
      t.dead = true;
      t.queued = false;
      if (t.heldKey) this.bank.release(t.heldKey);
      t.sprite.removeFromParent();
      t.sprite.destroy({ texture: false, textureSource: false });
      this.tiles.delete(key);
    }

    needed.sort((a, b) => a.d2 - b.d2);
    for (const item of needed) {
      const key = `${item.ix},${item.iy}`;
      let rec = this.tiles.get(key);
      if (!rec) {
        const sprite = new Sprite({ eventMode: 'none', label: `tile-${key}` });
        sprite.visible = false;
        sprite.roundPixels = false;
        sprite.position.set(item.ix * ts - TILE_BLEED, item.iy * ts - TILE_BLEED);
        this.container.addChild(sprite);
        rec = { key, ix: item.ix, iy: item.iy, sprite, heldKey: null, loadedGridRev: 0, queued: false, lastSeenFrame: frame };
        this.tiles.set(key, rec);
      }
      rec.lastSeenFrame = frame;
      if (rec.heldKey !== null) rec.sprite.visible = true;
      const isNew = rec.heldKey === null && rec.loadedGridRev === 0;
      if ((isNew || rec.loadedGridRev !== this.gridRev) && !rec.queued) {
        rec.queued = true;
        this.queue.push(rec, () => this.rasterizeTile(rec, frame), {
          isValid: () => {
            const ok = !this.disposed && !rec.dead && this.tiles.get(rec.key) === rec;
            if (!ok) rec.queued = false;
            return ok;
          },
        });
      }
    }
  }

  private async rasterizeTile(rec: TileRecord, frameAtEnqueue: number): Promise<void> {
    try {
      if (this.disposed || this.tiles.get(rec.key) !== rec || rec.sprite.destroyed) return;
      const ts = PIXI_WORLD_TILE_SIZE;
      const tx = rec.ix * ts;
      const ty = rec.iy * ts;
      const bleedBox: WorldBox = { x: tx - TILE_BLEED, y: ty - TILE_BLEED, width: ts + TILE_BLEED * 2, height: ts + TILE_BLEED * 2 };
      const parts: string[] = [];
      for (const n of this.nodes) {
        if (!boxIntersect(n.box, bleedBox)) continue;
        const f = this.fragmentFor(n);
        if (f) parts.push(f);
      }
      const markup = parts.join('');
      const rev = this.gridRev;
      if (!markup) {
        if (rec.heldKey) this.bank.release(rec.heldKey);
        rec.heldKey = null;
        rec.sprite.visible = false;
        rec.loadedGridRev = rev;
        return;
      }
      const defs = this.sharedDefs();
      // 纯内容寻址缓存 key：绝不混入 gridRev 计数器
      const key = `tile:${hashSvgKey(`${markup}|${bleedBox.x},${bleedBox.y},${bleedBox.width},${bleedBox.height}|${defs}`)}`;
      if (key === rec.heldKey) {
        rec.loadedGridRev = rev;
        rec.sprite.visible = true;
        return;
      }
      const logicalSize = ts + TILE_BLEED * 2;
      const tex = await this.bank.acquire(key, () => ({
        innerSvg: markup,
        viewBox: `${bleedBox.x} ${bleedBox.y} ${bleedBox.width} ${bleedBox.height}`,
        logicalWidth: logicalSize,
        logicalHeight: logicalSize,
        resolution: 2,
        sharedDefs: defs,
      }));
      if (this.disposed || this.tiles.get(rec.key) !== rec || rec.sprite.destroyed) {
        if (tex) this.bank.release(key);
        return;
      }
      if (!tex) return;
      const oldKey = rec.heldKey;
      rec.heldKey = key;
      rec.loadedGridRev = rev;
      if (oldKey && oldKey !== key) this.bank.release(oldKey);
      rec.sprite.texture = tex;
      const logicalTexW = tex.width > 0 ? tex.width : logicalSize;
      const logicalTexH = tex.height > 0 ? tex.height : logicalSize;
      rec.sprite.scale.set(logicalSize / logicalTexW, logicalSize / logicalTexH);
      rec.sprite.visible = true;
      void frameAtEnqueue;
    } finally {
      rec.queued = false;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const t of this.tiles.values()) {
      t.dead = true;
      if (t.heldKey) this.bank.release(t.heldKey);
      t.sprite.destroy({ texture: false, textureSource: false });
    }
    this.tiles.clear();
    this.fragCache.clear();
    this.nodes = [];
    this.container.removeFromParent();
    this.container.destroy({ children: false });
  }
}
