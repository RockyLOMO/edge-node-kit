/**
 * 均匀格空间索引（43 号 §7「空间索引」）。
 *
 * 渲染器里带世界包围盒的实体按格子登记；相机查询只拿和查询矩形相交的那几格里的实体，
 * 不必每次镜头移动都把整张地图的实体扫一遍（小镇从 4200×3500 扩到 6600×5000 以后景物多了一倍多）。
 *
 * - 格子边长默认 640 世界单位：6600×5000 的小镇是 11×8 格，景物稀疏的格子不建条目；
 * - 包围盒跨几格就登记几格，查询按稳定 id 去重，同一个实体只返回一次；
 * - 静态和动态分开两个实例：静态的（建筑、树、路灯……）只在挂载 / 卸载时变，
 *   动态的（居民、动物、主角）每次位移就更新；动态的跨格只改它前后占用的那几格；
 * - 不碰 DOM、不存实体本身，只存 id 和包围盒；卸载、查询都不影响实体的状态。
 */
export interface SpatialBox {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

/** 格子坐标的合法范围：|格| < 4096（640 一格时可表示约 ±260 万世界单位），超出按边界夹住 */
const CELL_LIMIT = 4096;
const STRIDE = CELL_LIMIT * 2;

interface IndexedBox extends SpatialBox {
  readonly cx0: number;
  readonly cy0: number;
  readonly cx1: number;
  readonly cy1: number;
}

export class SpatialGrid {
  private readonly chunk: number;
  /** 格子号 → 落在这一格里的实体 id */
  private readonly cells = new Map<number, Set<string>>();
  /** 实体 id → 包围盒和它占用的格子范围 */
  private readonly boxes = new Map<string, IndexedBox>();

  constructor(chunk = 640) {
    if (!(chunk > 0) || !Number.isFinite(chunk)) throw new RangeError(`SpatialGrid: 格子边长必须是正数（${chunk}）`);
    this.chunk = chunk;
  }

  /** 索引里的实体个数 */
  get size(): number {
    return this.boxes.size;
  }

  /** 至少有一个实体的格子个数 */
  get cellCount(): number {
    return this.cells.size;
  }

  /** 登记一个实体（已经在索引里就先移掉再登记，等于更新位置） */
  insert(id: string, box: SpatialBox): void {
    this.remove(id);
    const cx0 = this.cellOf(box.minX);
    const cy0 = this.cellOf(box.minY);
    const cx1 = this.cellOf(box.maxX);
    const cy1 = this.cellOf(box.maxY);
    this.boxes.set(id, { ...box, cx0, cy0, cx1, cy1 });
    for (let cy = cy0; cy <= cy1; cy++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        const key = this.key(cx, cy);
        const bucket = this.cells.get(key);
        if (bucket) bucket.add(id);
        else this.cells.set(key, new Set([id]));
      }
    }
  }

  remove(id: string): void {
    const indexed = this.boxes.get(id);
    if (!indexed) return;
    this.boxes.delete(id);
    for (let cy = indexed.cy0; cy <= indexed.cy1; cy++) {
      for (let cx = indexed.cx0; cx <= indexed.cx1; cx++) {
        const key = this.key(cx, cy);
        const bucket = this.cells.get(key);
        if (!bucket) continue;
        bucket.delete(id);
        if (bucket.size === 0) this.cells.delete(key);
      }
    }
  }

  has(id: string): boolean {
    return this.boxes.has(id);
  }

  boxOf(id: string): SpatialBox | null {
    const indexed = this.boxes.get(id);
    return indexed ? { minX: indexed.minX, minY: indexed.minY, maxX: indexed.maxX, maxY: indexed.maxY } : null;
  }

  /**
   * 包围盒和查询矩形可能相交的实体 id（只按格子筛，精确相交由调用方按迟滞判定）。
   * 结果并进 out（同一个实体跨多格只出现一次），返回 out。
   */
  query(area: SpatialBox, out: Set<string> = new Set()): Set<string> {
    const cx0 = this.cellOf(area.minX);
    const cy0 = this.cellOf(area.minY);
    const cx1 = this.cellOf(area.maxX);
    const cy1 = this.cellOf(area.maxY);
    for (let cy = cy0; cy <= cy1; cy++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        const bucket = this.cells.get(this.key(cx, cy));
        if (bucket) for (const id of bucket) out.add(id);
      }
    }
    return out;
  }

  clear(): void {
    this.cells.clear();
    this.boxes.clear();
  }

  private cellOf(world: number): number {
    const cell = Math.floor(world / this.chunk);
    return cell < -CELL_LIMIT ? -CELL_LIMIT : cell > CELL_LIMIT - 1 ? CELL_LIMIT - 1 : cell;
  }

  private key(cx: number, cy: number): number {
    return (cy + CELL_LIMIT) * STRIDE + (cx + CELL_LIMIT);
  }
}
