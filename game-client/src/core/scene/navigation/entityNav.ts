/**
 * 57 号 M2：由实体几何派生的导航细格（纯逻辑，零 DOM 依赖）。
 *
 * 40 单位的布局格只管摆放 / 表面 / 宠物 / 存档，说不出角色真实的脚下半径；这里把注册表里解析好的碰撞体
 * 栅格化成一张细格（默认 20 单位、起点挪半个格，见 ENTITY_NAV_CELL_SIZE / latticeShift）给主角寻路和接近用：
 * - 一级（inflated）：格心离碰撞体不足 footprint.radius 的格都算阻挡，路径天然离家具一个身位；
 * - 二级（exact）：不膨胀，只挡实体真实占地。起点 / 终点落在一级的安全边距里，或者一级寻不到路（比如比两个身位
 *   宽不了多少的窄道，中线两侧都不够一个身位）时退到二级，由 sweepMove 的精确扫掠保证不穿透；
 * - 地板可走范围（clampFloorPoint 的四条边）照抄 40 单位布局格，细格不让可走面积变小；
 * - 同一个注册表、同一个 geometryRevision、同一个 footprint 不重建（按注册表身份的 WeakMap 缓存）。
 */
import type { NavGrid, PathFindOptions, PathFindResult, Vec2 } from '../../home/roomNav';
import { build2DNavGrid, clampFloorPoint, findPathDetailed, isPixelWalkable } from '../../home/roomNav';
import { canOccupy, collisionCounters, resolveNavCellSize, type ActorFootprint, type NavDomainScale } from './collision';
import type { ResolvedCollider, ResolvedWorldShape } from './entityGeometry';
import type { EntityGeometryRegistry } from '../entityRegistry';

/**
 * 室内导航细格的默认边长（世界单位）= resolveNavCellSize('indoor')，布局格 40 时是 20。
 * 57 号方案建议 10–20 按实测取，实测结论（不摆家具的五区大宅，人形身位 11）：
 * - 20、起点不挪：格心离 40 的格线只有 10，压在格线上的 40 单位通道全被膨胀封死——872 个可走格里 160 格和玄关不连通；
 * - 10：3890 格全部连通，但格子数是 4 倍，主角一次接近（最多 5 个候选各寻一次路）热态要 8–35 毫秒；
 * - 20、起点挪半个格（latticeShift）：格心正好落在布局格中线上，1106 格全部连通，热态 1–4 毫秒。
 * 所以室内默认 20 并挪半个格；需要更细的调用方自己传 cellSize（10 时自动不挪）。
 */
export const ENTITY_NAV_CELL_SIZE = resolveNavCellSize('indoor');

/** 目标合法化时离目标最远找多远：一个身位之外再留 35 单位，够把点在家具中间的目标挪到家具旁边 */
const STANDABLE_EXTRA_RADIUS = 35;

/** 每个注册表最多留几份细格（地图 × footprint × 版本）；再多的按先后丢掉 */
const CACHE_PER_REGISTRY = 6;

export interface EntityNavRasterInput {
  readonly colliders: readonly ResolvedCollider[];
  readonly originX: number;
  readonly originY: number;
  readonly cols: number;
  readonly rows: number;
  readonly cellSize: number;
  /** 膨胀半径（世界单位）：格心离碰撞体不足这个距离就算阻挡；0 = 只挡实体真实占地 */
  readonly radius: number;
  /** 只看会阻挡这一层的碰撞体（默认 'player'）；blocks 里带 '*' 的对所有层生效 */
  readonly layer?: string;
}

export interface EntityNavRaster {
  /** walkable[r][c] === true 表示这一格可走 */
  readonly walkable: readonly (readonly boolean[])[];
  /** 每格挡住它的碰撞体实例 id（可走为 null） */
  readonly occupant: readonly (readonly (string | null)[])[];
  readonly blockedCells: number;
}

/** 点到世界形状的有符号距离：在形状里面为负（到最近边的距离），外面为正 */
function signedDistanceToShape(px: number, py: number, shape: ResolvedWorldShape): number {
  if (shape.kind === 'circle') {
    return Math.hypot(px - shape.cx, py - shape.cy) - shape.r;
  }
  const pts = shape.points;
  if (pts.length < 3) return Number.POSITIVE_INFINITY;
  let inside = true;
  let nearest = Number.POSITIVE_INFINITY;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    const ex = b.x - a.x;
    const ey = b.y - a.y;
    // entityGeometry 统一输出逆时针（CCW）凸多边形：点在每条边左侧（叉积 ≥ 0）才在内部
    if (ex * (py - a.y) - ey * (px - a.x) < 0) inside = false;
    const lenSq = ex * ex + ey * ey;
    const t = lenSq < 1e-12 ? 0 : Math.max(0, Math.min(1, ((px - a.x) * ex + (py - a.y) * ey) / lenSq));
    const dx = px - (a.x + ex * t);
    const dy = py - (a.y + ey * t);
    const d = dx * dx + dy * dy;
    if (d < nearest) nearest = d;
  }
  const dist = Math.sqrt(nearest);
  return inside ? -dist : dist;
}

/**
 * 把碰撞体栅格化：一格被挡，当且仅当它的格心落在某个 solid 碰撞体向外膨胀 radius 之后的范围里
 * （radius = 0 时就是格心在碰撞体里面）。纯函数，不碰注册表。
 */
export function rasterizeEntityColliders(input: EntityNavRasterInput): EntityNavRaster {
  const cs = Math.max(1, input.cellSize);
  const cols = Math.max(1, input.cols);
  const rows = Math.max(1, input.rows);
  const layer = input.layer ?? 'player';
  const radius = Math.max(0, input.radius);
  const walkable: boolean[][] = Array.from({ length: rows }, () => Array<boolean>(cols).fill(true));
  const occupant: (string | null)[][] = Array.from({ length: rows }, () => Array<string | null>(cols).fill(null));
  let blockedCells = 0;

  for (const c of input.colliders) {
    if (c.mode !== 'solid') continue;
    if (!c.blocks.includes('*') && !c.blocks.includes(layer)) continue;
    const box = c.aabb;
    const c0 = Math.max(0, Math.floor((box.minX - radius - input.originX) / cs));
    const c1 = Math.min(cols - 1, Math.floor((box.maxX + radius - input.originX) / cs));
    const r0 = Math.max(0, Math.floor((box.minY - radius - input.originY) / cs));
    const r1 = Math.min(rows - 1, Math.floor((box.maxY + radius - input.originY) / cs));
    if (c1 < c0 || r1 < r0) continue;
    for (let r = r0; r <= r1; r++) {
      const cy = input.originY + r * cs + cs * 0.5;
      for (let col = c0; col <= c1; col++) {
        if (!walkable[r][col]) continue;
        const cx = input.originX + col * cs + cs * 0.5;
        // 恰好贴在膨胀边界上（距离正好等于 radius）算可走：canOccupy 对深度 0 的接触同样不算重叠
        if (signedDistanceToShape(cx, cy, c.shape) < radius - 1e-6) {
          walkable[r][col] = false;
          occupant[r][col] = c.instanceId;
          blockedCells += 1;
        }
      }
    }
  }
  return { walkable, occupant, blockedCells };
}

export interface BuildEntityNavGridOptions {
  readonly registry: EntityGeometryRegistry;
  readonly mapId: string;
  /** 40 单位布局格：细格的地板可走范围必须和它完全一致（列数、起点、clampFloorPoint 的四条边都从这里取） */
  readonly bounds: NavGrid;
  /** 地图域：决定不传 cellSize 时的细格边长（室内 20 / 布局格更细时 10；小镇大地图 = 布局格本身）。默认 'indoor' */
  readonly domain?: NavDomainScale;
  readonly cellSize?: number;
  readonly footprint: ActorFootprint;
}

export interface EntityNavGrid {
  readonly mapId: string;
  readonly geometryRevision: number;
  readonly cellSize: number;
  readonly footprint: ActorFootprint;
  /** 一级：按 footprint.radius 膨胀过的细格 */
  readonly inflated: NavGrid;
  /** 二级：不膨胀的细格（实体真实占地） */
  readonly exact: NavGrid;
  /** 一级细格的连通分量编号（每格一个，被挡为 0）：同分量里两点之间 A* 一定寻得到路 */
  readonly reachability: Int32Array;
  /** 这一点在一级细格里是不是被挡（落在安全边距里或实体里）；地板外按被挡算 */
  isInflatedBlocked(pt: Vec2): boolean;
  /**
   * 从 from 走向 to 该用哪一层：起点或终点落在一级的阻挡格里，或者一级寻不到路 → exact；否则 inflated。
   * 只给 from 时只看起点。
   */
  gridFor(from: Vec2, to?: Vec2): NavGrid;
  /** 先按 gridFor 选层再寻路 */
  planPath(from: Vec2, to: Vec2, opts?: PathFindOptions): PathFindResult;
}
interface CoarseFrame {
  readonly originX: number;
  readonly originY: number;
  readonly width: number;
  readonly height: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
}

/** 布局格的外框（世界坐标）和它的地板可走范围（直接问 clampFloorPoint，不另抄一遍边距常数） */
function coarseFrame(bounds: NavGrid): CoarseFrame {
  const cs = bounds.cellSize ?? 40;
  const originX = bounds.originX ?? bounds.originCol * cs;
  const originY = bounds.originY ?? (bounds.originRow !== undefined ? bounds.originRow * cs : 120);
  const lo = clampFloorPoint({ x: -1e9, y: -1e9 }, bounds);
  const hi = clampFloorPoint({ x: 1e9, y: 1e9 }, bounds);
  return {
    originX,
    originY,
    width: bounds.cols * cs,
    height: bounds.rows * cs,
    minX: lo.x,
    maxX: hi.x,
    minY: lo.y,
    maxY: hi.y,
  };
}

function buildRasterGrid(
  colliders: readonly ResolvedCollider[],
  frame: NavGrid,
  floor: CoarseFrame,
  footprint: ActorFootprint,
  radius: number,
  inFrame: (cx: number, cy: number) => boolean,
): NavGrid {
  const raster = rasterizeEntityColliders({
    colliders,
    originX: frame.originX!,
    originY: frame.originY!,
    cols: frame.cols,
    rows: frame.rows,
    cellSize: frame.cellSize!,
    radius,
    layer: footprint.layer,
  });
  // 格心落在布局格外框之外的格一律挡住（细格铺不满半格时会有这样的边角格）
  const walkable = raster.walkable.map((row) => [...row]) as boolean[][];
  const occupant = raster.occupant.map((row) => [...row]) as (string | null)[][];
  const cs = frame.cellSize!;
  for (let r = 0; r < frame.rows; r++) {
    for (let c = 0; c < frame.cols; c++) {
      if (walkable[r][c] && !inFrame(frame.originX! + c * cs + cs * 0.5, frame.originY! + r * cs + cs * 0.5)) {
        walkable[r][c] = false;
        occupant[r][c] = 'out_of_frame';
      }
    }
  }
  // build2DNavGrid 自己算的地板范围是格子的 1/4 边长，这里必须照抄布局格，否则可走面积会变小
  return {
    ...frame,
    floorMinX: floor.minX,
    floorMaxX: floor.maxX,
    floorMinY: floor.minY,
    floorMaxY: floor.maxY,
    walkable,
    occupant,
  };
}

let cache: WeakMap<EntityGeometryRegistry, Map<string, EntityNavGrid>> = new WeakMap();

/** 清空细格缓存（测试用；运行时靠注册表身份和 geometryRevision 自动失效） */
export function clearEntityNavCache(): void {
  cache = new WeakMap();
}

/**
 * 细格起点相对布局格起点挪多少（0 或半个细格）。小屋的设施和家具都压在布局格的格线上，细格格心离这些线多远
 * 取决于起点：20 单位细格不挪时格心离线 10，按人形 11 的身位膨胀后压在格线上的 40 单位通道全被封死；
 * 挪半个格后格心正好落在布局格的中线上（离两边各 20）。10 单位细格不挪时格心离线 5 / 15 / 25 / 35，已经有两列够远，
 * 挪了反而只剩中线一列。所以挪不挪看哪种让更多格心离格线至少一个身位。
 */
export function latticeShift(coarseCell: number, cellSize: number, radius: number): number {
  if (!(coarseCell > 0) || coarseCell % cellSize !== 0) return 0;
  const farCentres = (shift: number): number => {
    let n = 0;
    for (let k = 0; k * cellSize < coarseCell; k++) {
      const offset = (shift + cellSize * 0.5 + k * cellSize) % coarseCell;
      if (Math.min(offset, coarseCell - offset) >= radius - 1e-6) n += 1;
    }
    return n;
  };
  return farCentres(cellSize * 0.5) > farCentres(0) ? cellSize * 0.5 : 0;
}

/** 膨胀细格的连通分量编号（每格一个；被挡的格为 0）——同一分量里的两点之间 A* 一定寻得到路 */
function componentLabels(grid: NavGrid): Int32Array {
  const { cols, rows } = grid;
  const labels = new Int32Array(cols * rows);
  let next = 0;
  const stack: number[] = [];
  for (let start = 0; start < cols * rows; start++) {
    if (labels[start] || !grid.walkable[Math.floor(start / cols)][start % cols]) continue;
    next += 1;
    labels[start] = next;
    stack.push(start);
    while (stack.length) {
      const idx = stack.pop()!;
      const c = idx % cols;
      const r = Math.floor(idx / cols);
      for (const [nc, nr] of [[c + 1, r], [c - 1, r], [c, r + 1], [c, r - 1]] as const) {
        if (nc < 0 || nr < 0 || nc >= cols || nr >= rows) continue;
        const ni = nr * cols + nc;
        if (labels[ni] || !grid.walkable[nr][nc]) continue;
        labels[ni] = next;
        stack.push(ni);
      }
    }
  }
  return labels;
}

export function buildEntityNavGrid(opts: BuildEntityNavGridOptions): EntityNavGrid {
  const { registry, mapId, bounds, footprint } = opts;
  // 不传 cellSize 就按地图域选：室内布局格 40 → 20，银行那种 18 的布局格 → 10，小镇大地图 → 布局格本身
  const cellSize = opts.cellSize ?? resolveNavCellSize(opts.domain ?? 'indoor', bounds.cellSize ?? 40);
  const revision = registry.geometryRevision(mapId);
  const coarse = coarseFrame(bounds);
  const key = `${mapId}|${revision}|${footprint.layer}|${footprint.radius}|${cellSize}|${coarse.originX},${coarse.originY},${coarse.width},${coarse.height},${coarse.minX},${coarse.minY},${coarse.maxX},${coarse.maxY}`;
  let byKey = cache.get(registry);
  const hit = byKey?.get(key);
  if (hit) return hit;

  const cs = Math.max(8, cellSize);
  const shift = latticeShift(bounds.cellSize ?? 40, cs, footprint.radius);
  const originX = coarse.originX + shift;
  const originY = coarse.originY + shift;
  // 细格只铺在布局格的外框里：挪了半个格之后右 / 下边会差小半格，用 floor 把多出来的那一列 / 行去掉，
  // 免得框外多出一条谁也走不到的「空地」给寻路绕近路（真实的地板边界只到框边，少掉的这小半格在地板边距里）
  const span = (length: number): number => Math.max(1, Math.floor((length - shift) / cs));
  const cols = span(coarse.width);
  const rows = span(coarse.height);
  // 先用通用构造器拿到列数 / 起点 / 格尺寸这些骨架，可走数组再换成实体栅格化的结果
  const frame = build2DNavGrid({ originX, originY, cols, rows, cellSize: cs, defaultWalkable: true });
  const colliders = registry.queryMapColliders(mapId, undefined, { includeDynamic: false, includeDynamicObstacles: false });
  const inFrame = (cx: number, cy: number): boolean =>
    cx >= coarse.originX && cx < coarse.originX + coarse.width && cy >= coarse.originY && cy < coarse.originY + coarse.height;
  const inflated = buildRasterGrid(colliders, frame, coarse, footprint, footprint.radius, inFrame);
  const exact = buildRasterGrid(colliders, frame, coarse, footprint, 0, inFrame);
  const reachability = componentLabels(inflated);
  const cellIndexOf = (pt: Vec2): number => {
    const c = Math.max(0, Math.min(cols - 1, Math.floor((pt.x - originX) / cs)));
    const r = Math.max(0, Math.min(rows - 1, Math.floor((pt.y - originY) / cs)));
    return r * cols + c;
  };

  const nav: EntityNavGrid = {
    mapId,
    geometryRevision: revision,
    cellSize: cs,
    footprint,
    inflated,
    exact,
    reachability,
    isInflatedBlocked(pt: Vec2): boolean {
      const p = clampFloorPoint(pt, inflated);
      return !isPixelWalkable(inflated, p.x, p.y);
    },
    gridFor(from: Vec2, to?: Vec2): NavGrid {
      const start = clampFloorPoint(from, inflated);
      const startIdx = cellIndexOf(start);
      if (!reachability[startIdx]) return exact;
      if (!to) return inflated;
      const goalIdx = cellIndexOf(clampFloorPoint(to, inflated));
      // 起点和终点不在同一个连通分量 = 一级寻不到路（窄道被膨胀封死），不必真的寻一次
      return reachability[goalIdx] === reachability[startIdx] ? inflated : exact;
    },
    planPath(from: Vec2, to: Vec2, planOpts: PathFindOptions = {}): PathFindResult {
      const grid = nav.gridFor(from, to);
      // 57 号 C03：一级已经按身位膨胀，视线也按身位偏移（路径整段离被挡的格一个身位）；
      // 二级是比身位还窄的缝，按身位偏移会处处不通，只看实体真实占地（默认偏移），由 sweepMove 的精确扫掠保证不穿透
      const radius = planOpts.footprintRadius ?? (grid === nav.inflated ? footprint.radius : undefined);
      return findPathDetailed(grid, from, to, radius === undefined ? planOpts : { ...planOpts, footprintRadius: radius });
    },
  };

  if (!byKey) {
    byKey = new Map();
    cache.set(registry, byKey);
  }
  if (byKey.size >= CACHE_PER_REGISTRY) {
    // Map 按插入顺序迭代：丢最早的那一份
    byKey.delete(byKey.keys().next().value as string);
  }
  byKey.set(key, nav);
  collisionCounters.rasterRebuilds += 1;
  return nav;
}

/** 「不用绕路」的判定：网格路程不超过直线距离的这个倍数，再加这么多单位的零头（网格路程按 8 方向折线算，本身就比直线长） */
const DETOUR_RATIO = 1.4;
const DETOUR_SLACK = 30;

/**
 * 从 from 出发到细格每一格的最短网格路程（世界单位）：8 方向、斜向不切角，和 findPathDetailed 的 A* 同一套规则；
 * 走不到的格是 Infinity。一次算完整张图，比给每个候选点各寻一次路便宜得多（寻出来的路经平滑后会略短于它，只多不少）。
 */
export function gridDistanceField(grid: NavGrid, from: Vec2): Float32Array {
  const cs = grid.cellSize ?? 40;
  const ox = grid.originX ?? grid.originCol * cs;
  const oy = grid.originY ?? (grid.originRow !== undefined ? grid.originRow * cs : 120);
  const { cols, rows, walkable } = grid;
  const dist = new Float32Array(cols * rows).fill(Number.POSITIVE_INFINITY);
  const indexOf = (x: number, y: number): number => {
    const c = Math.max(0, Math.min(cols - 1, Math.floor((x - ox) / cs)));
    const r = Math.max(0, Math.min(rows - 1, Math.floor((y - oy) / cs)));
    return r * cols + c;
  };
  // 起点落在被挡的格里：按最近的可走格算（和 findPathDetailed 的起点选格一致，不穿可走性做广度搜索）
  const startIdx = indexOf(from.x, from.y);
  const origin = { c: startIdx % cols, r: Math.floor(startIdx / cols) };
  if (!walkable[origin.r]?.[origin.c]) {
    const seen = new Set<number>([startIdx]);
    const queue = [origin];
    let found = -1;
    while (queue.length && found < 0) {
      const cur = queue.shift()!;
      for (const [dc, dr] of [[0, 1], [-1, 0], [1, 0], [0, -1], [-1, 1], [1, 1], [-1, -1], [1, -1]] as const) {
        const nc = cur.c + dc;
        const nr = cur.r + dr;
        if (nc < 0 || nr < 0 || nc >= cols || nr >= rows) continue;
        const ni = nr * cols + nc;
        if (seen.has(ni)) continue;
        seen.add(ni);
        if (walkable[nr][nc]) {
          found = ni;
          break;
        }
        queue.push({ c: nc, r: nr });
      }
    }
    if (found < 0) return dist;
    dist[found] = 0;
  } else {
    dist[startIdx] = 0;
  }
  // 二叉堆的 Dijkstra
  const heapIdx: number[] = [];
  const heapD: number[] = [];
  const push = (idx: number, d: number): void => {
    let i = heapIdx.length;
    heapIdx.push(idx);
    heapD.push(d);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (heapD[parent] <= d) break;
      heapIdx[i] = heapIdx[parent];
      heapD[i] = heapD[parent];
      i = parent;
    }
    heapIdx[i] = idx;
    heapD[i] = d;
  };
  const pop = (): number => {
    const top = heapIdx[0];
    const lastIdx = heapIdx.pop()!;
    const lastD = heapD.pop()!;
    const n = heapIdx.length;
    if (n > 0) {
      let i = 0;
      for (;;) {
        let child = i * 2 + 1;
        if (child >= n) break;
        if (child + 1 < n && heapD[child + 1] < heapD[child]) child += 1;
        if (heapD[child] >= lastD) break;
        heapIdx[i] = heapIdx[child];
        heapD[i] = heapD[child];
        i = child;
      }
      heapIdx[i] = lastIdx;
      heapD[i] = lastD;
    }
    return top;
  };
  for (let i = 0; i < dist.length; i++) if (dist[i] === 0) push(i, 0);
  const neighbours = [
    [1, 0, cs],
    [-1, 0, cs],
    [0, 1, cs],
    [0, -1, cs],
    [1, 1, cs * Math.SQRT2],
    [-1, 1, cs * Math.SQRT2],
    [1, -1, cs * Math.SQRT2],
    [-1, -1, cs * Math.SQRT2],
  ] as const;
  while (heapIdx.length) {
    const current = pop();
    const curD = dist[current];
    const cc = current % cols;
    const cr = Math.floor(current / cols);
    for (const [dc, dr, cost] of neighbours) {
      const nc = cc + dc;
      const nr = cr + dr;
      if (nc < 0 || nr < 0 || nc >= cols || nr >= rows) continue;
      if (!walkable[nr][nc]) continue;
      // 斜向不切角（和 A* 一致）
      if (dc !== 0 && dr !== 0 && (!walkable[cr][cc + dc] || !walkable[cr + dr][cc])) continue;
      const ni = nr * cols + nc;
      const next = curD + cost;
      if (next < dist[ni]) {
        dist[ni] = next;
        push(ni, next);
      }
    }
  }
  return dist;
}

/**
 * from 到「候选点旁最近的可走格」的路程：候选点自己那一格可走就是它的路程；落在安全边距里（那一格被膨胀挡住）时，
 * 取离它最近的可走格的路程再加格心到候选点的距离。只用膨胀过的那一级——不膨胀的一级在比身位窄的缝里
 * （左椅和餐桌之间 12 单位）会漏出一条格心走廊，会把桌子另一侧的点算成「不用绕」。
 */
function pathLengthBeside(grid: NavGrid, field: Float32Array, cand: Vec2): number {
  const cs = grid.cellSize ?? 40;
  const ox = grid.originX ?? grid.originCol * cs;
  const oy = grid.originY ?? (grid.originRow !== undefined ? grid.originRow * cs : 120);
  const { cols, rows, walkable } = grid;
  const start = {
    c: Math.max(0, Math.min(cols - 1, Math.floor((cand.x - ox) / cs))),
    r: Math.max(0, Math.min(rows - 1, Math.floor((cand.y - oy) / cs))),
  };
  // 和 findNearestWalkableCell 同样的顺序（先下、再左右、再上），不穿可走性做广度搜索
  const seen = new Set<number>([start.r * cols + start.c]);
  const queue = [start];
  while (queue.length) {
    const cur = queue.shift()!;
    const d = field[cur.r * cols + cur.c];
    if (walkable[cur.r][cur.c] && Number.isFinite(d)) {
      return d + Math.hypot(ox + cur.c * cs + cs * 0.5 - cand.x, oy + cur.r * cs + cs * 0.5 - cand.y);
    }
    for (const [dc, dr] of [[0, 1], [-1, 0], [1, 0], [0, -1], [-1, 1], [1, 1], [-1, -1], [1, -1]] as const) {
      const nc = cur.c + dc;
      const nr = cur.r + dr;
      if (nc < 0 || nr < 0 || nc >= cols || nr >= rows) continue;
      const ni = nr * cols + nc;
      if (seen.has(ni)) continue;
      seen.add(ni);
      queue.push({ c: nc, r: nr });
    }
  }
  return Number.POSITIVE_INFINITY;
}

/**
 * 目标压着实体（或落在它的安全边距里）时，找应该改成的那一个合法脚点：
 * - 按离目标的距离从近到远一圈圈找；每一圈从「朝着 from 的那个方向」开始左右交替往外扫，
 *   第一圈里就有「从 from 过去基本不用绕」的合法点时取它——点桌子边时人停在玩家这一侧的桌腿外，不会被挪到桌子另一侧；
 * - 「不用绕」按 from 到候选点的网格路程和直线距离比（见 gridDistanceField）：桌子另一侧要绕过整张桌子，不算；
 *   只是得从自动门门洞过去这类大家都免不了的绕，算；
 * - 一直找不到这样的点，就退回离目标最近、且最朝向 from 的合法点；地板边界由调用方再夹一次。
 * 目标本来就合法时原样返回；找不到返回 null。nav 传同一张地图的两级细格。
 */
export function nearestStandablePoint(
  target: Vec2,
  from: Vec2,
  footprint: ActorFootprint,
  colliders: readonly ResolvedCollider[],
  nav: Pick<EntityNavGrid, 'inflated' | 'exact'>,
  opts: { readonly maxRadius?: number; readonly step?: number } = {},
): Vec2 | null {
  if (canOccupy(target, footprint, colliders)) return { x: target.x, y: target.y };
  const step = Math.max(1, opts.step ?? 2);
  const maxRadius = opts.maxRadius ?? footprint.radius + STANDABLE_EXTRA_RADIUS;
  const toward = Math.atan2(from.y - target.y, from.x - target.x);
  // 路程场按需算一次（整张图一次 Dijkstra，之后每个候选点只是查表）
  let field: Float32Array | null = null;
  const reachableWithoutDetour = (cand: Vec2): boolean => {
    field ??= gridDistanceField(nav.inflated, from);
    const d = pathLengthBeside(nav.inflated, field, cand);
    if (!Number.isFinite(d)) return false;
    const straight = Math.hypot(cand.x - from.x, cand.y - from.y);
    return d <= straight * DETOUR_RATIO + DETOUR_SLACK;
  };
  let nearestAny: Vec2 | null = null;
  for (let r = step; r <= maxRadius; r += step) {
    const samples = Math.max(8, Math.round((2 * Math.PI * r) / step));
    const delta = (2 * Math.PI) / samples;
    for (let k = 0; k < samples; k++) {
      // 第 k 个采样：0, -1, +1, -2, +2 …（以朝向 from 的方向为 0，左右交替）
      const offset = k % 2 === 0 ? k / 2 : -(k + 1) / 2;
      const a = toward + offset * delta;
      const cand = { x: target.x + Math.cos(a) * r, y: target.y + Math.sin(a) * r };
      if (!canOccupy(cand, footprint, colliders)) continue;
      nearestAny ??= cand;
      if (reachableWithoutDetour(cand)) return cand;
    }
  }
  return nearestAny;
}
