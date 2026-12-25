/**
 * 小屋地板导航网格、避障寻路（A* + 视线平滑）与家具停靠点计算。
 * 纯逻辑模块（位于 src/core/），严禁引用 DOM / window / 存储 / 网络。
 */
import type { FurnitureDef, PlacedFurniture } from '../types';
import type { DirectedGateDef } from '../scene/mapRegistry';
import { BUILT_IN_HOME_FOOTPRINTS, CELL, COLS, FLOOR_ROWS, ROOM_H, ROOM_W, WALL_ROWS, cellsOf, sizeOf } from './room';
import { GARDEN, gardenWallCenterX } from '../scene/home/homeLayout';

export interface Vec2 {
  x: number;
  y: number;
}

export interface GridCell {
  c: number;
  r: number;
}

export interface NavGrid {
  readonly cols: number;
  readonly rows: number;
  /** 逻辑起始列（默认 0；5 区域连贯大宅为 -12） */
  readonly originCol: number;
  /** 可选二维起始行与像素原点/格尺寸（未填时自动兼容室内 CELL=40, originY=WALL_ROWS*CELL） */
  readonly originRow?: number;
  readonly cellSize?: number;
  readonly originX?: number;
  readonly originY?: number;
  readonly floorMinX?: number;
  readonly floorMaxX?: number;
  readonly floorMinY?: number;
  readonly floorMaxY?: number;
  /** walkable[r][c] === true 表示该地板格可行走（空地或地毯）；索引 c 为相对 originCol 的偏移 */
  readonly walkable: readonly (readonly boolean[])[];
  /** 每个地板格占据该格的实心家具 instanceId（无则为 null） */
  readonly occupant: readonly (readonly (string | null)[])[];
  /**
   * 41 号：按 actor 策略分层的附加可通行掩码（[r][c] === false 表示该策略不能踏入这一格）。
   * walkable 是所有 actor 共用的硬边界（建筑、水面、树干、封闭花坛、围栏），掩码只在其上再收窄：
   * 普通人类 NPC 走人行道 / 广场步道 / 过街点，宠物与玩家不受掩码限制。
   */
  readonly masks?: Readonly<Record<string, NavMask>>;
}

/** actor 策略掩码：与 walkable 同尺寸；未填写（undefined）的行 / 格按可通行处理 */
export type NavMask = readonly (readonly boolean[] | undefined)[];

export interface PathFindOptions {
  /** Directional permission for each graph edge and each string-pulled shortcut. */
  readonly segmentAllowed?: (from: Vec2, to: Vec2) => boolean;
  readonly mask?: NavMask;
  /**
   * 57 号 C03：视线平滑 / isPathClear 的身体偏移（世界单位）。沿路每 8 单位采一点，这点上下左右各偏移这么多也必须可走，
   * 路径才不会贴着被挡的格擦过去；不给 = LOS_OFFSET（6，五张公共地图的现状）。实体细格一级（已按身位膨胀）传身位半径。
   */
  readonly footprintRadius?: number;
  /**
   * 57 号 U-a：A* 的时间预算（毫秒），给了才强制——超了就停在离目标最近的已展开格，返回 status 'budgeted'
   * （和 unreachable 分得开：预算不够 ≠ 走不到，调用方可以退到粗一级的网格再寻）。0 = 一步都不展开。
   * 不给 = 不限时，只计量：超过 PATH_BUDGET_MS 的记进 pathfindingStats.overBudget（性能测试读它）。
   * 为什么不默认强制：小镇最远一扇门的规划在这台开发机上热态就要 ~9ms，墙钟上限一默认，慢一点的机器上整条路就变成半截——
   * 同一次点击在 iPad 上走一半、在桌面上走到，寻路结果不能随机器快慢变。
   */
  readonly budgetMs?: number;
  /**
   * A* 展开格子数的上限，到了同样返回 'budgeted'。默认 = 这张网格的格子总数：每格最多展开一次，合法的搜索永远碰不到它，
   * 碰到了就是搜索本身出了 bug（确定性的保险，不随机器浮动）。
   */
  readonly maxExpansions?: number;
  /** 时间源（默认 performance.now）；测试里给假时钟就能确定性地走到 'budgeted' */
  readonly now?: () => number;
}

export type PathFindResult =
  | { readonly status: 'reached'; readonly dest: Vec2; readonly path: Vec2[] }
  | { readonly status: 'path'; readonly dest: Vec2; readonly path: Vec2[] }
  | { readonly status: 'unreachable'; readonly reason: 'out_of_bounds' | 'blocked' }
  | {
      /** 预算用完：不等于走不到（unreachable），也不等于走到了（path） */
      readonly status: 'budgeted';
      /** path 实际通到的点（path 为空 = 起点） */
      readonly dest: Vec2;
      /** 离目标最近的那一段（每一格都可走、也做了视线平滑），可能是空的 */
      readonly path: Vec2[];
      readonly expansions: number;
      readonly limit: 'time' | 'expansions';
    };

/** A* 单次寻路的时间预算（毫秒）：合同 §2.3「最远端单次 A* ≤ 8ms」。默认只按它计量（见 pathfindingStats），强制要显式传 budgetMs */
export const PATH_BUDGET_MS = 8;
/** 视线默认偏移（世界单位） */
export const LOS_OFFSET = 6;

/** A* 计量（57 号 §7 性能测试读）：真正跑了 A* 的次数、超过 PATH_BUDGET_MS 的次数、最慢一次的毫秒数（直线可见 / 同格的短路不算） */
export const pathfindingStats = { plans: 0, overBudget: 0, worstMs: 0 };

export function resetPathfindingStats(): void {
  pathfindingStats.plans = 0;
  pathfindingStats.overBudget = 0;
  pathfindingStats.worstMs = 0;
}

const monotonicNow = (): number => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now());

/** A* 的 8 方向邻居表（平铺成三个数组，循环里不解构元组） */
const NB_DC = [1, -1, 0, 0, 1, -1, 1, -1];
const NB_DR = [0, 0, 1, -1, 1, 1, -1, -1];
const NB_COST = [1, 1, 1, 1, Math.SQRT2, Math.SQRT2, Math.SQRT2, Math.SQRT2];

function maskPassable(mask: NavMask | undefined, c: number, r: number): boolean {
  if (!mask) return true;
  const row = mask[r];
  if (!row) return true;
  return row[c] !== false;
}

function cellPassable(grid: NavGrid, c: number, r: number, mask?: NavMask): boolean {
  return isCellWalkable(grid, c, r) && maskPassable(mask, c, r);
}

export function paintNavMask(
  grid: NavGrid,
  profile: string,
  shape: { x: number; y: number; width: number; height: number },
  allow: boolean,
): NavMask {
  const cs = navCellSize(grid);
  const rows = grid.rows;
  const cols = grid.cols;
  const next: boolean[][] = Array.from({ length: rows }, (_, r) => {
    const prevRow = grid.masks?.[profile]?.[r];
    return prevRow ? [...prevRow] : (Array<boolean>(cols).fill(true));
  });
  const ox = navOriginX(grid);
  const oy = navOriginY(grid);
  const c0 = Math.max(0, Math.floor((shape.x - ox) / cs));
  const c1 = Math.min(cols - 1, Math.floor((shape.x + shape.width - 0.001 - ox) / cs));
  const r0 = Math.max(0, Math.floor((shape.y - oy) / cs));
  const r1 = Math.min(rows - 1, Math.floor((shape.y + shape.height - 0.001 - oy) / cs));
  for (let r = r0; r <= r1; r++) {
    for (let c = c0; c <= c1; c++) next[r][c] = allow;
  }
  return next;
}

export function withNavMask(grid: NavGrid, profile: string, mask: NavMask): NavGrid {
  return { ...grid, masks: { ...(grid.masks ?? {}), [profile]: mask } };
}

/**
 * 显式过门请求的临时路由掩码：把同图、同轴且同门线上的其他开口按 2u 门线遮住，只留下所选开口。
 * 没有替代开口时返回 undefined；返回的掩码是新分配的，不改动原网格或已有常驻掩码。
 */
export function chosenGateMask(
  grid: NavGrid,
  selected: DirectedGateDef,
  gates: readonly DirectedGateDef[],
): NavMask | undefined {
  const alternatives = gates.filter(gate =>
    gate.id !== selected.id
    && gate.mapId === selected.mapId
    && gate.axis === selected.axis
    && gate.linePos === selected.linePos);
  if (alternatives.length === 0) return undefined;

  const profile = 'chosen-gate';
  let masked: NavGrid = { ...grid, masks: {} };
  for (const gate of alternatives) {
    const span = gate.spanMax - gate.spanMin;
    const crossing = gate.axis === 'x'
      ? { x: gate.linePos - 1, y: gate.spanMin, width: 2, height: span }
      : { x: gate.spanMin, y: gate.linePos - 1, width: span, height: 2 };
    masked = withNavMask(masked, profile, paintNavMask(masked, profile, crossing, false));
  }
  return masked.masks?.[profile];
}

/** 某个策略下这一点是否可踏（未登记掩码时等同 isPixelWalkable） */
export function isPixelPassable(grid: NavGrid, x: number, y: number, mask?: NavMask): boolean {
  if (!isPixelWalkable(grid, x, y)) return false;
  if (!mask) return true;
  const { c, r } = pixelToCell(x, y, grid);
  return maskPassable(mask, c, r);
}

export function nearestPassablePoint(grid: NavGrid, pt: Vec2, mask?: NavMask): Vec2 | null {
  const clamped = clampFloorPoint(pt, grid);
  if (isPixelPassable(grid, clamped.x, clamped.y, mask)) return clamped;
  const cell = findNearestWalkableCell(grid, pixelToCell(clamped.x, clamped.y, grid), mask);
  if (!cell) return null;
  if (mask) {
    const center = cellToPixel(cell.c, cell.r, grid);
    return isPixelPassable(grid, center.x, center.y, mask) ? center : null;
  }
  return cellToPixel(cell.c, cell.r, grid);
}

/** 路径剩余长度（不含起点） */
export function pathLengthFrom(start: Vec2, path: readonly Vec2[]): number {
  let total = 0;
  let prev = start;
  for (const pt of path) {
    total += Math.hypot(pt.x - prev.x, pt.y - prev.y);
    prev = pt;
  }
  return total;
}

/** 沿「起点 + 路径」走 distance 之后的世界坐标与剩余路径（用于屏外 NPC 的确定性位置恢复） */
export function pointAlongPath(start: Vec2, path: readonly Vec2[], distance: number): { pos: Vec2; remaining: Vec2[] } {
  let left = Math.max(0, distance);
  let cur: Vec2 = { x: start.x, y: start.y };
  for (let i = 0; i < path.length; i++) {
    const target = path[i];
    const seg = Math.hypot(target.x - cur.x, target.y - cur.y);
    if (seg >= left && seg > 0) {
      const ratio = left / seg;
      return {
        pos: { x: cur.x + (target.x - cur.x) * ratio, y: cur.y + (target.y - cur.y) * ratio },
        remaining: path.slice(i).map((p) => ({ ...p })),
      };
    }
    left -= seg;
    cur = { x: target.x, y: target.y };
  }
  return { pos: cur, remaining: [] };
}

export interface NavRect2D {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly id?: string;
}

export interface Build2DNavGridOptions {
  readonly originX: number;
  readonly originY: number;
  readonly cols: number;
  readonly rows: number;
  readonly cellSize: number;
  /** 默认格子是否可行走（室外小镇可设 false 后用 walkableRects 铺路与广场，或设 true 后用 blockedRects 挖建筑/水池） */
  readonly defaultWalkable?: boolean;
  readonly walkableRects?: readonly NavRect2D[];
  readonly blockedRects?: readonly NavRect2D[];
}

export interface NavBounds {
  minCol: number;
  cols: number;
}

export const FLOOR_MIN_X = 24;
export const FLOOR_MAX_X = ROOM_W - 24;
export const FLOOR_MIN_Y = WALL_ROWS * CELL + 24;
export const FLOOR_MAX_Y = ROOM_H - 12;

/** 宠物会自主跑去玩耍/喝水/打盹的特色家具 ID */
export const PET_INTEREST_FURNITURE: Readonly<Record<string, { kind: 'drink' | 'climb' | 'nap' | 'tunnel' | 'eat' | 'yarn' | 'bathe'; en: string; zh: string; icon: string }>> = {
  pet_fountain: { kind: 'drink', en: 'Water!', zh: '喝水啦！', icon: '💧' },
  cat_tree: { kind: 'climb', en: 'Play!', zh: '爬猫爬架！', icon: '🐾' },
  petbed: { kind: 'nap', en: 'Time for bed.', zh: '打个小盹～', icon: '💤' },
  dog_cushion: { kind: 'nap', en: 'Time for bed.', zh: '窝在软垫上～', icon: '💤' },
  duck_nest: { kind: 'nap', en: 'Time for bed.', zh: '窝在草窝上～', icon: '💤' },
  toy_tunnel: { kind: 'tunnel', en: "Let's play!", zh: '钻隧道真好玩！', icon: '🌈' },
  paw_bowl: { kind: 'eat', en: 'Feed the pet.', zh: '吃点小零食～', icon: '🍓' },
  yarn_basket: { kind: 'yarn', en: "Let's play ball!", zh: '玩毛线球！', icon: '🧶' },
  pet_tub: { kind: 'bathe', en: 'Give it a bath.', zh: '玩泡泡啦！', icon: '🧼' },
};

function navCellSize(grid?: NavGrid): number {
  return grid?.cellSize ?? CELL;
}

function navOriginX(grid?: NavGrid): number {
  if (!grid) return 0;
  return grid.originX ?? grid.originCol * navCellSize(grid);
}

function navOriginY(grid?: NavGrid): number {
  if (!grid) return WALL_ROWS * CELL;
  return grid.originY ?? (grid.originRow !== undefined ? grid.originRow * navCellSize(grid) : WALL_ROWS * navCellSize(grid));
}

export function clampFloorPoint(pt: Vec2, grid?: NavGrid): Vec2 {
  const cs = navCellSize(grid);
  const ox = navOriginX(grid);
  const oy = navOriginY(grid);
  const padX = Math.min(24, cs * 0.5);
  const padYTop = grid?.originY !== undefined ? Math.min(16, cs * 0.35) : 24;
  const padYBottom = grid?.originY !== undefined ? Math.min(16, cs * 0.35) : 12;
  const minX = grid ? (grid.floorMinX ?? ox + padX) : FLOOR_MIN_X;
  const maxX = grid ? (grid.floorMaxX ?? ox + grid.cols * cs - padX) : FLOOR_MAX_X;
  const minY = grid ? (grid.floorMinY ?? oy + padYTop) : FLOOR_MIN_Y;
  const maxY = grid ? (grid.floorMaxY ?? oy + grid.rows * cs - padYBottom) : FLOOR_MAX_Y;
  return {
    x: Math.max(minX, Math.min(maxX, pt.x)),
    y: Math.max(minY, Math.min(maxY, pt.y)),
  };
}

/** 地板逻辑格中心（脚底锚点；室内略偏格内下方，室外通用二维网格居中） */
export function cellToPixel(c: number, r: number, grid?: NavGrid): Vec2 {
  const cs = navCellSize(grid);
  const ox = navOriginX(grid);
  const oy = navOriginY(grid);
  const yFactor = grid?.originY !== undefined ? 0.5 : 0.68;
  return clampFloorPoint(
    {
      x: ox + c * cs + cs * 0.5,
      y: oy + r * cs + cs * yFactor,
    },
    grid,
  );
}

export function pixelToCell(x: number, y: number, grid?: NavGrid): GridCell {
  const cs = navCellSize(grid);
  const ox = navOriginX(grid);
  const oy = navOriginY(grid);
  const cols = grid?.cols ?? COLS;
  const rows = grid?.rows ?? FLOOR_ROWS;
  const c = Math.max(0, Math.min(cols - 1, Math.floor((x - ox) / cs)));
  const r = Math.max(0, Math.min(rows - 1, Math.floor((y - oy) / cs)));
  return { c, r };
}

/** 通用二维场景导航网格构造器（小镇、银行、未来多排超市复用同一套 A* 寻路引擎） */
export function build2DNavGrid(opts: Build2DNavGridOptions): NavGrid {
  const cs = Math.max(8, opts.cellSize);
  const cols = Math.max(1, opts.cols);
  const rows = Math.max(1, opts.rows);
  const defaultWalkable = opts.defaultWalkable ?? true;
  const walkable: boolean[][] = Array.from({ length: rows }, () => Array<boolean>(cols).fill(defaultWalkable));
  const occupant: (string | null)[][] = Array.from({ length: rows }, () => Array<string | null>(cols).fill(null));

  const paintRect = (rect: NavRect2D, allow: boolean) => {
    const c0 = Math.max(0, Math.floor((rect.x - opts.originX) / cs));
    const c1 = Math.min(cols - 1, Math.floor((rect.x + rect.width - 0.001 - opts.originX) / cs));
    const r0 = Math.max(0, Math.floor((rect.y - opts.originY) / cs));
    const r1 = Math.min(rows - 1, Math.floor((rect.y + rect.height - 0.001 - opts.originY) / cs));
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        walkable[r][c] = allow;
        occupant[r][c] = allow ? null : (rect.id ?? 'obstacle');
      }
    }
  };

  if (opts.walkableRects) {
    for (const r of opts.walkableRects) paintRect(r, true);
  }
  if (opts.blockedRects) {
    for (const r of opts.blockedRects) paintRect(r, false);
  }

  return {
    cols,
    rows,
    originCol: Math.round(opts.originX / cs),
    originRow: Math.round(opts.originY / cs),
    cellSize: cs,
    originX: opts.originX,
    originY: opts.originY,
    floorMinX: opts.originX + cs * 0.25,
    floorMaxX: opts.originX + cols * cs - cs * 0.25,
    floorMinY: opts.originY + cs * 0.25,
    floorMaxY: opts.originY + rows * cs - cs * 0.25,
    walkable,
    occupant,
  };
}

/** 根据当前房间已摆放的家具构建地板可行走网格（地毯可行走，墙面家具不挡地板）。 */
export function buildNavGrid(
  defs: Map<string, FurnitureDef>,
  placed: readonly PlacedFurniture[],
  bounds?: NavBounds,
): NavGrid {
  const originCol = bounds?.minCol ?? 0;
  const cols = bounds?.cols ?? COLS;
  const walkable: boolean[][] = Array.from({ length: FLOOR_ROWS }, () => Array<boolean>(cols).fill(true));
  const occupant: (string | null)[][] = Array.from({ length: FLOOR_ROWS }, () => Array<string | null>(cols).fill(null));

  // 5 区域大宅：内置实心设施（浴缸、床、马桶、台盆、冰箱、灶台、餐椅、餐桌等）自动写入导航障碍，绝不穿模
  if (originCol < 0) {
    for (const fp of BUILT_IN_HOME_FOOTPRINTS) {
      if (fp.wall || !fp.blocksNav) continue;
      // 摆放占地和落地碰撞不一致的设施（长椅）只挡落地的那些行：椅背后的路和真实碰撞一样能走
      const nav = fp.nav ?? fp;
      for (let cy = nav.minY; cy < nav.maxY; cy++) {
        if (cy < 0 || cy >= FLOOR_ROWS) continue;
        for (let cx = nav.minX; cx < nav.maxX; cx++) {
          const lc = cx - originCol;
          if (lc >= 0 && lc < cols) {
            walkable[cy][lc] = false;
            occupant[cy][lc] = `builtin:${fp.id}`;
          }
        }
      }
    }

    // 66 号：院门后墙（地板顶 floorTop 到门洞上沿 y1 的垂直段，中心在 gardenWallCenterX(y1)、厚 partitionWidth）只在扩展大宅存在。
    // 旧 40 格兼容层按同一份 GARDEN 几何补上它压到的内置阻挡格；不新增实体，不改真实碰撞和树。
    const wallY1 = GARDEN.door.y1;
    const wallHalf = GARDEN.partitionWidth / 2;
    const wallCenterX = gardenWallCenterX(wallY1);
    const firstCol = Math.floor((wallCenterX - wallHalf) / CELL);
    const lastCol = Math.floor((wallCenterX + wallHalf - 0.001) / CELL);
    const firstRow = Math.floor((GARDEN.floorTop - WALL_ROWS * CELL) / CELL);
    const lastRow = Math.floor((wallY1 - 0.001 - WALL_ROWS * CELL) / CELL);
    for (let cy = Math.max(0, firstRow); cy <= Math.min(FLOOR_ROWS - 1, lastRow); cy++) {
      for (let cx = firstCol; cx <= lastCol; cx++) {
        const lc = cx - originCol;
        if (lc >= 0 && lc < cols) {
          walkable[cy][lc] = false;
          occupant[cy][lc] = 'builtin:garden_door_back_wall';
        }
      }
    }
  }

  for (const p of placed) {
    const def = defs.get(p.furnitureId);
    if (!def || def.wall || def.layer === 'rug') continue;
    for (const key of cellsOf(def, p.x, p.y, p.rotation)) {
      const [cx, cy] = key.split(',').map(Number);
      const lc = cx - originCol;
      if (lc >= 0 && lc < cols && cy >= 0 && cy < FLOOR_ROWS) {
        walkable[cy][lc] = false;
        occupant[cy][lc] = p.instanceId;
      }
    }
  }

  return { cols, rows: FLOOR_ROWS, originCol, walkable, occupant };
}

export function isCellWalkable(grid: NavGrid, c: number, r: number): boolean {
  return c >= 0 && c < grid.cols && r >= 0 && r < grid.rows && grid.walkable[r][c];
}

export function isPixelWalkable(grid: NavGrid, x: number, y: number): boolean {
  const cs = navCellSize(grid);
  const minX = navOriginX(grid);
  const maxX = minX + grid.cols * cs;
  const minY = navOriginY(grid);
  const maxY = minY + grid.rows * cs;
  if (x < minX || x > maxX || y < minY || y > maxY) return false;
  const { c, r } = pixelToCell(x, y, grid);
  return isCellWalkable(grid, c, r);
}

/** 找距离给定格子最近的可行走格子（目标格本身可行走则直接返回）。 */
export function findNearestWalkableCell(grid: NavGrid, origin: GridCell, mask?: NavMask): GridCell | null {
  if (cellPassable(grid, origin.c, origin.r, mask)) return origin;
  const visited = new Set<number>([origin.r * grid.cols + origin.c]);
  const queue: GridCell[] = [origin];
  // 优先找下方（家具正前方）再找左右和上方
  const dirs: ReadonlyArray<[number, number]> = [
    [0, 1],
    [-1, 0],
    [1, 0],
    [0, -1],
    [-1, 1],
    [1, 1],
    [-1, -1],
    [1, -1],
  ];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const [dc, dr] of dirs) {
      const nc = cur.c + dc;
      const nr = cur.r + dr;
      if (nc < 0 || nc >= grid.cols || nr < 0 || nr >= grid.rows) continue;
      const idx = nr * grid.cols + nc;
      if (visited.has(idx)) continue;
      visited.add(idx);
      if (cellPassable(grid, nc, nr, mask)) return { c: nc, r: nr };
      queue.push({ c: nc, r: nr });
    }
  }
  return null;
}

/** 找一件家具旁边最自然的停靠点（优先正前方地板格，其次左右、后方；墙面家具取其正下方地板）。 */
export function findFurnitureApproach(
  grid: NavGrid,
  defs: Map<string, FurnitureDef>,
  p: PlacedFurniture,
  fromPx?: Vec2,
): { point: Vec2; faceX: number } | null {
  const def = defs.get(p.furnitureId);
  if (!def) return null;
  const { w, h } = sizeOf(def, p.rotation);
  const faceX = p.x * CELL + (w * CELL) / 2;

  const baseC = p.x - grid.originCol;
  // 地毯本身可直接走上去
  if (!def.wall && def.layer === 'rug') {
    const midC = Math.min(grid.cols - 1, Math.max(0, Math.floor(baseC + w / 2)));
    const midR = Math.min(FLOOR_ROWS - 1, Math.max(0, Math.floor(p.y + h / 2)));
    const cell = findNearestWalkableCell(grid, { c: midC, r: midR });
    return cell ? { point: cellToPixel(cell.c, cell.r, grid), faceX } : null;
  }

  // 墙面家具：站在其正下方的地板第 0 行附近
  if (def.wall) {
    const targetC = Math.min(grid.cols - 1, Math.max(0, Math.floor(baseC + w / 2)));
    const cell = findNearestWalkableCell(grid, { c: targetC, r: 0 });
    return cell ? { point: cellToPixel(cell.c, cell.r, grid), faceX } : null;
  }

  // 地板实心家具：收集外围一圈可行走邻接格，优先正前方（y + h 行）
  const front: GridCell[] = [];
  const side: GridCell[] = [];
  const back: GridCell[] = [];

  for (let c = baseC; c < baseC + w; c++) {
    if (isCellWalkable(grid, c, p.y + h)) front.push({ c, r: p.y + h });
    if (isCellWalkable(grid, c, p.y - 1)) back.push({ c, r: p.y - 1 });
  }
  for (let r = p.y; r < p.y + h; r++) {
    if (isCellWalkable(grid, baseC - 1, r)) side.push({ c: baseC - 1, r });
    if (isCellWalkable(grid, baseC + w, r)) side.push({ c: baseC + w, r });
  }

  const pickBest = (list: GridCell[]): GridCell | null => {
    if (!list.length) return null;
    if (!fromPx) return list[Math.floor(list.length / 2)];
    return list.reduce((best, item) => {
      const bp = cellToPixel(best.c, best.r, grid);
      const ip = cellToPixel(item.c, item.r, grid);
      const bd = Math.hypot(bp.x - fromPx.x, bp.y - fromPx.y);
      const id = Math.hypot(ip.x - fromPx.x, ip.y - fromPx.y);
      return id < bd ? item : best;
    });
  };

  // 背向镜头沙发（rotation=3）座面朝上，接近优先较小 y（前侧/电视侧），次选左右
  const chosen =
    def.id === 'sofa' && p.rotation === 3
      ? pickBest(back) ?? pickBest(side) ?? pickBest(front)
      : pickBest(front) ?? pickBest(side) ?? pickBest(back);
  if (chosen) return { point: cellToPixel(chosen.c, chosen.r, grid), faceX };

  // 家具四周全被围住时退回最近可行走格
  const fallback = findNearestWalkableCell(grid, {
    c: Math.min(grid.cols - 1, Math.max(0, Math.floor(baseC + w / 2))),
    r: Math.min(FLOOR_ROWS - 1, Math.max(0, p.y + h - 1)),
  });
  return fallback ? { point: cellToPixel(fallback.c, fallback.r, grid), faceX } : null;
}

/**
 * 网格两点间直线是否完全畅通（用于路径平滑，避免穿模切角）；带掩码时连同策略边界一起检查。
 * 57 号 C03：两端也查（终点掉在被挡的格里不算通），中间每一点上下左右各偏移 footprintRadius 再查一遍——
 * 站在安全边距里的起点、贴着家具的接近点只看那一点本身，所以不会被自己的偏移判死。
 */
export function hasLineOfSight(grid: NavGrid, a: Vec2, b: Vec2, mask?: NavMask, footprintRadius = LOS_OFFSET): boolean {
  const dist = Math.hypot(b.x - a.x, b.y - a.y);
  const step = mask ? 4 : 8;
  const steps = Math.max(2, Math.ceil(dist / step));
  const cs = navCellSize(grid);
  const ox = navOriginX(grid);
  const oy = navOriginY(grid);
  const cols = grid.cols;
  const rows = grid.rows;
  const maxX = ox + cols * cs;
  const maxY = oy + rows * cs;
  const walkable = grid.walkable;
  // 和 isPixelPassable 同一套判断，把网格参数提出来算一次（这条路一帧要查几百次）
  const ok = (x: number, y: number): boolean => {
    if (x < ox || x > maxX || y < oy || y > maxY) return false;
    const c = Math.max(0, Math.min(cols - 1, Math.floor((x - ox) / cs)));
    const r = Math.max(0, Math.min(rows - 1, Math.floor((y - oy) / cs)));
    const row = walkable[r];
    if (!row || !row[c]) return false;
    if (!mask) return true;
    const maskRow = mask[r];
    return !maskRow || maskRow[c] !== false;
  };
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = a.x + (b.x - a.x) * t;
    const y = a.y + (b.y - a.y) * t;
    if (!ok(x, y)) return false;
    if (i === 0 || i === steps) continue;
    // 贴近地板上下沿时跳过越界侧，不误判合法边缘点
    if (
      !ok(x - footprintRadius, y) ||
      !ok(x + footprintRadius, y) ||
      (y - footprintRadius >= oy && !ok(x, y - footprintRadius)) ||
      (y + footprintRadius <= maxY && !ok(x, y + footprintRadius))
    ) {
      return false;
    }
  }
  return true;
}

/**
 * A* 暂存区：按网格大小复用，不每次分配 / 清零（小镇 20 单位网格 8 万多格，以前每次寻路要分配并清零三个数组）。
 * gen / closed 里存的是「代数戳」，等于这次的 stamp 才有效，所以不用清零。寻路不重入（没有回调会再进 findPathDetailed）。
 */
interface AstarBuffers {
  readonly size: number;
  readonly gen: Int32Array;
  readonly g: Float32Array;
  readonly came: Int32Array;
  readonly closed: Int32Array;
  stamp: number;
  heapNode: Int32Array;
  heapKey: Float32Array;
}

let astar: AstarBuffers | null = null;

function astarBuffers(size: number): AstarBuffers {
  if (!astar || astar.size < size) {
    const cap = Math.max(1024, size);
    astar = {
      size: cap,
      gen: new Int32Array(cap),
      g: new Float32Array(cap),
      came: new Int32Array(cap),
      closed: new Int32Array(cap),
      stamp: 0,
      heapNode: new Int32Array(cap * 2),
      heapKey: new Float32Array(cap * 2),
    };
  }
  astar.stamp += 1;
  if (astar.stamp >= 0x7fffffff) {
    astar.gen.fill(0);
    astar.closed.fill(0);
    astar.stamp = 1;
  }
  return astar;
}

/** 视线平滑（String-Pulling）：从 anchor 起尽量直连最远的路经点。预算（毫秒时间戳之差）用完就接上剩下的原始点，路照样完整可走 */
function smoothPath(
  grid: NavGrid,
  startPx: Vec2,
  rawPoints: Vec2[],
  mask: NavMask | undefined,
  footprintRadius: number,
  overBudget: () => boolean,
  segmentAllowed?: PathFindOptions['segmentAllowed'],
): Vec2[] {
  const smoothed: Vec2[] = [];
  let anchor = startPx;
  let idx = 0;
  while (idx < rawPoints.length) {
    let furthest = idx;
    let probes = 0;
    for (let probe = rawPoints.length - 1; probe > idx; probe--) {
      if ((!segmentAllowed || segmentAllowed(anchor, rawPoints[probe]))
        && hasLineOfSight(grid, anchor, rawPoints[probe], mask, footprintRadius)) {
        furthest = probe;
        break;
      }
      // 倒着探到一半都没通：再探剩下的也得逐个试，预算用完就按原始点走
      if ((++probes & 7) === 0 && overBudget()) {
        for (let k = idx; k < rawPoints.length; k++) smoothed.push(rawPoints[k]);
        return smoothed;
      }
    }
    smoothed.push(rawPoints[furthest]);
    anchor = rawPoints[furthest];
    idx = furthest + 1;
  }
  return smoothed;
}

/**
 * 8 方向 A* 避障寻路 + 视线平滑（严禁斜穿家具墙角），并明确区分四种结果：
 * - reached：已在目标处（同一格或不足 3 单位），不需要移动；
 * - path：真实可达的连续路径（不含起点，末点为合法目标点）；同一格里两点之间直接连一段（线段不出这个格）；
 * - unreachable：目标格或起点格不可达 / 越界，绝不返回空数组冒充成功；
 * - budgeted（57 号 U-a）：显式给的时间预算（budgetMs）或展开上限（maxExpansions）用完，还没证明到得了——path 是离目标最近的那一段
 *   （可能为空，dest 是它的终点），不是「到不了」：调用方可以退到粗一级网格再寻，或先走这一段。默认不设时间上限（只计量，见
 *   pathfindingStats），展开上限默认是格子总数。
 * 传入策略掩码时，选格、斜向穿角与视线平滑都只在掩码允许的格子里进行。
 */
export function findPathDetailed(
  grid: NavGrid,
  fromPx: Vec2,
  toPx: Vec2,
  opts: PathFindOptions = {},
): PathFindResult {
  const mask = opts.mask;
  const segmentAllowed = opts.segmentAllowed;
  const allowed = (from: Vec2, to: Vec2) => !segmentAllowed || segmentAllowed(from, to);
  const footprintRadius = opts.footprintRadius ?? LOS_OFFSET;
  // 时间预算给了才强制；默认不限时只计量（假时钟的测试不计量）
  const budgetMs = opts.budgetMs ?? Number.POSITIVE_INFINITY;
  const measure = opts.now === undefined;
  const now = opts.now ?? monotonicNow;
  const startPx = clampFloorPoint(fromPx, grid);
  const rawGoalPx = clampFloorPoint(toPx, grid);
  const startCell = findNearestWalkableCell(grid, pixelToCell(startPx.x, startPx.y, grid), mask);
  const goalCell = findNearestWalkableCell(grid, pixelToCell(rawGoalPx.x, rawGoalPx.y, grid), mask);
  if (!startCell || !goalCell) return { status: 'unreachable', reason: 'out_of_bounds' };

  const exactGoalWalkable = isPixelPassable(grid, rawGoalPx.x, rawGoalPx.y, mask);
  const finalPoint = exactGoalWalkable ? rawGoalPx : cellToPixel(goalCell.c, goalCell.r, grid);
  if (!isPixelPassable(grid, finalPoint.x, finalPoint.y, mask)) {
    return { status: 'unreachable', reason: 'blocked' };
  }

  if (allowed(startPx, finalPoint) && Math.hypot(finalPoint.x - startPx.x, finalPoint.y - startPx.y) < 3) {
    return { status: 'reached', dest: finalPoint, path: [] };
  }
  if (startCell.c === goalCell.c && startCell.r === goalCell.r && allowed(startPx, finalPoint)) {
    return { status: 'path', dest: finalPoint, path: [finalPoint] };
  }
  if (allowed(startPx, finalPoint) && hasLineOfSight(grid, startPx, finalPoint, mask, footprintRadius)) {
    return { status: 'path', dest: finalPoint, path: [finalPoint] };
  }

  // A*：暂存区按网格大小复用（同一进程里寻路不重入），用「代数戳」代替每次清零，堆用类型化数组——
  // 小镇 20 单位网格 8 万多格，以前每次寻路要分配并清零三个 8 万元素的数组
  const cols = grid.cols;
  const rows = grid.rows;
  const size = cols * rows;
  // 展开上限默认 = 格子总数（每格最多展开一次；合法搜索碰不到的确定性保险）
  const maxExpansions = opts.maxExpansions ?? size;
  const buf = astarBuffers(size);
  const gen = buf.gen;
  const gScore = buf.g;
  const cameFrom = buf.came;
  const closed = buf.closed;
  const stamp = buf.stamp;
  const walkable = grid.walkable;
  let heapLen = 0;
  let heapNode = buf.heapNode;
  let heapKey = buf.heapKey;
  const growHeap = (): void => {
    const node = new Int32Array(heapNode.length * 2);
    const key = new Float32Array(heapKey.length * 2);
    node.set(heapNode);
    key.set(heapKey);
    heapNode = buf.heapNode = node;
    heapKey = buf.heapKey = key;
  };
  const push = (idx: number, f: number): void => {
    if (heapLen >= heapNode.length) growHeap();
    let i = heapLen++;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (heapKey[parent] <= f) break;
      heapNode[i] = heapNode[parent];
      heapKey[i] = heapKey[parent];
      i = parent;
    }
    heapNode[i] = idx;
    heapKey[i] = f;
  };
  const pop = (): number => {
    const top = heapNode[0];
    heapLen -= 1;
    const lastIdx = heapNode[heapLen];
    const lastF = heapKey[heapLen];
    const n = heapLen;
    if (n > 0) {
      let i = 0;
      for (;;) {
        let child = i * 2 + 1;
        if (child >= n) break;
        if (child + 1 < n && heapKey[child + 1] < heapKey[child]) child += 1;
        if (heapKey[child] >= lastF) break;
        heapNode[i] = heapNode[child];
        heapKey[i] = heapKey[child];
        i = child;
      }
      heapNode[i] = lastIdx;
      heapKey[i] = lastF;
    }
    return top;
  };
  const passable = (c: number, r: number): boolean => {
    const row = walkable[r];
    if (!row || !row[c]) return false;
    if (!mask) return true;
    const maskRow = mask[r];
    return !maskRow || maskRow[c] !== false;
  };
  const heuristic = (dc: number, dr: number): number => Math.sqrt(dc * dc + dr * dr);
  const goalC = goalCell.c;
  const goalR = goalCell.r;
  const startK = startCell.r * cols + startCell.c;
  const goalK = goalR * cols + goalC;
  gen[startK] = stamp;
  gScore[startK] = 0;
  cameFrom[startK] = -1;
  push(startK, heuristic(goalC - startCell.c, goalR - startCell.r));

  const t0 = now();
  const overBudget = (): boolean => now() - t0 >= budgetMs;
  /** 真正跑了 A* 的这一次记进计量（plans / 超过 PATH_BUDGET_MS 的次数 / 最慢一次） */
  const finish = (result: PathFindResult): PathFindResult => {
    if (measure) {
      const ms = now() - t0;
      pathfindingStats.plans += 1;
      if (ms > pathfindingStats.worstMs) pathfindingStats.worstMs = ms;
      if (ms > PATH_BUDGET_MS) pathfindingStats.overBudget += 1;
    }
    return result;
  };
  /** 离目标最近的已展开格：预算用完时把到它的那段路交出去 */
  let best = startK;
  let bestH = heuristic(goalC - startCell.c, goalR - startCell.r);
  let expansions = 0;
  /** 从起点到 end 格的格子序列 → 像素点（不含起点格） */
  const rawPointsTo = (endK: number): Vec2[] => {
    const cells: GridCell[] = [];
    let cur = endK;
    while (cur >= 0) {
      cells.push({ c: cur % cols, r: Math.floor(cur / cols) });
      cur = cameFrom[cur];
    }
    cells.reverse();
    return cells.slice(1).map((cell) => cellToPixel(cell.c, cell.r, grid));
  };
  const budgeted = (limit: 'time' | 'expansions'): PathFindResult => {
    const rawPoints = rawPointsTo(best);
    const end = best === startK ? startPx : rawPoints[rawPoints.length - 1];
    // 预算是在展开时用完的，离目标最近的那一格兴许直接看得见终点：那这就是一条完整的路
    if (best !== startK && allowed(end, finalPoint) && hasLineOfSight(grid, end, finalPoint, mask, footprintRadius)) {
      rawPoints.push(finalPoint);
      const path = smoothPath(grid, startPx, rawPoints, mask, footprintRadius, overBudget, segmentAllowed);
      return finish({ status: 'path', dest: finalPoint, path });
    }
    const path = rawPoints.length ? smoothPath(grid, startPx, rawPoints, mask, footprintRadius, overBudget, segmentAllowed) : [];
    return finish({ status: 'budgeted', dest: end, path, expansions, limit });
  };
  if (overBudget()) return budgeted('time');

  while (heapLen > 0) {
    const current = pop();
    if (closed[current] === stamp) continue;
    if (current === goalK && (current !== startK || allowed(startPx, finalPoint))) {
      // 转像素点并附精确终点，再做视线路径平滑（String-Pulling）
      const rawPoints = rawPointsTo(current);
      if (rawPoints.length > 0) rawPoints[rawPoints.length - 1] = finalPoint;
      else rawPoints.push(finalPoint);
      const path = smoothPath(grid, startPx, rawPoints, mask, footprintRadius, overBudget, segmentAllowed);
      return finish({ status: 'path', dest: finalPoint, path });
    }

    closed[current] = stamp;
    const cc = current % cols;
    const cr = Math.floor(current / cols);
    const curG = gScore[current];
    expansions += 1;
    const h = heuristic(goalC - cc, goalR - cr);
    if (h < bestH) {
      bestH = h;
      best = current;
    }
    if (expansions >= maxExpansions) return budgeted('expansions');
    if ((expansions & 31) === 0 && overBudget()) return budgeted('time');

    // 8 方向邻居表（平铺，循环里不解构元组——每次展开要查 8 次）
    for (let k = 0; k < 8; k++) {
      const dc = NB_DC[k];
      const dr = NB_DR[k];
      const nc = cc + dc;
      const nr = cr + dr;
      if (nc < 0 || nr < 0 || nc >= cols || nr >= rows) continue;
      if (!passable(nc, nr)) continue;
      // 斜向移动时禁止穿角（相邻两个正交格必须都可通行）
      if (dc !== 0 && dr !== 0 && (!passable(cc + dc, cr) || !passable(cc, cr + dr))) continue;
      const nk = nr * cols + nc;
      if (closed[nk] === stamp) continue;
      if (segmentAllowed && !segmentAllowed(
        current === startK ? startPx : cellToPixel(cc, cr, grid),
        nk === goalK ? finalPoint : cellToPixel(nc, nr, grid),
      )) continue;
      const tentativeG = curG + NB_COST[k];
      if (gen[nk] !== stamp || tentativeG < gScore[nk]) {
        gen[nk] = stamp;
        cameFrom[nk] = current;
        gScore[nk] = tentativeG;
        push(nk, tentativeG + heuristic(goalC - nc, goalR - nr));
      }
    }
  }

  return finish({ status: 'unreachable', reason: 'blocked' });
}

/**
 * 兼容入口：只取路径点。空数组同时可能表示「已在目标处」和「不可达」，
 * 需要区分时（玩家点击、NPC 日程、接近锚点）必须改用 findPathDetailed，禁止把空数组当作直线成功。
 * 预算用完（budgeted）给离目标最近的那一段。
 */
export function findPath(grid: NavGrid, fromPx: Vec2, toPx: Vec2, opts: PathFindOptions = {}): Vec2[] {
  const res = findPathDetailed(grid, fromPx, toPx, opts);
  return res.status === 'unreachable' ? [] : res.path;
}

/** 校验一条已有路径的每一段在当前网格 / 策略下仍然畅通（动态门禁关闭、家具移动、路线被占用时重规划用） */
export function isPathClear(grid: NavGrid, from: Vec2, path: readonly Vec2[], mask?: NavMask, footprintRadius = LOS_OFFSET): boolean {
  let prev = from;
  for (const pt of path) {
    if (!hasLineOfSight(grid, prev, pt, mask, footprintRadius)) return false;
    prev = pt;
  }
  return true;
}

/** 随机挑选一个可行走的地板像素点（可避开距离当前位置太近的点）。 */
export function pickRandomWalkablePoint(
  grid: NavGrid,
  rand: () => number,
  avoidNear?: { point: Vec2; minDist: number },
  bounds?: { minX: number; maxX: number },
): Vec2 | null {
  const candidates: Vec2[] = [];
  const fallback: Vec2[] = [];
  for (let r = 0; r < grid.rows; r++) {
    for (let c = 0; c < grid.cols; c++) {
      if (!grid.walkable[r][c]) continue;
      const pt = cellToPixel(c, r, grid);
      if (bounds && (pt.x < bounds.minX || pt.x > bounds.maxX)) continue;
      fallback.push(pt);
      if (!avoidNear || Math.hypot(pt.x - avoidNear.point.x, pt.y - avoidNear.point.y) >= avoidNear.minDist) {
        candidates.push(pt);
      }
    }
  }
  const pool = candidates.length > 0 ? candidates : fallback;
  if (!pool.length) return null;
  const pick = pool[Math.floor(rand() * pool.length) % pool.length];
  // 格内轻微随机抖动，让走动落点更自然，且确保仍在可行走格内
  const jitter = clampFloorPoint(
    {
      x: pick.x + (rand() - 0.5) * 14,
      y: pick.y + (rand() - 0.5) * 10,
    },
    grid,
  );
  return isPixelWalkable(grid, jitter.x, jitter.y) ? jitter : pick;
}

/**
 * 沿路径点列表前进一帧，返回最新坐标、朝向、剩余路径与是否抵达。
 * trace（可选）：这一帧依次走过的路径点（拐弯处）按顺序写进这个数组——脚印沿真实路线落，不按帧首尾的直线切角。
 */
/** 时间预算恰好等于到路径点的距离时的浮点容差：57 号 C04 牵手拖拽每帧的位移预算就是按「正好走完这段位移」算的，
 *  但距离要先叠到几百 / 几千世界单位的坐标上再减回来，往返误差（约 1e-13）会让「正好走到」被判成差一根头发，
 *  走到的路径点不进 trace、arrived 误报 false。1e-9 远小于任何物理判定精度（REACH_EPS = 1e-6），只接住这种浮点头发丝。 */
const ADVANCE_BUDGET_EPS = 1e-9;

export function advanceAlongPath(
  pos: Vec2,
  facing: 1 | -1,
  path: readonly Vec2[],
  speedPxPerSec: number,
  dtMs: number,
  grid?: NavGrid,
  trace?: Vec2[],
): { pos: Vec2; facing: 1 | -1; path: Vec2[]; moved: number; arrived: boolean } {
  if (trace) trace.length = 0;
  if (!path.length || dtMs <= 0 || speedPxPerSec <= 0) {
    return { pos: { ...pos }, facing, path: [...path], moved: 0, arrived: path.length === 0 };
  }
  let remaining = (speedPxPerSec * dtMs) / 1000;
  let cur = { ...pos };
  let nextFacing: 1 | -1 = facing;
  const queue = path.map((p) => ({ ...p }));
  let moved = 0;

  while (remaining > 0.001 && queue.length > 0) {
    const target = queue[0];
    const dx = target.x - cur.x;
    const dy = target.y - cur.y;
    const dist = Math.hypot(dx, dy);
    if (Math.abs(dx) > 1.5) nextFacing = dx >= 0 ? 1 : -1;
    if (dist <= remaining + ADVANCE_BUDGET_EPS) {
      cur = { x: target.x, y: target.y };
      moved += dist;
      remaining -= dist;
      queue.shift();
      trace?.push(cur);
    } else {
      const ratio = remaining / dist;
      cur = { x: cur.x + dx * ratio, y: cur.y + dy * ratio };
      moved += remaining;
      remaining = 0;
    }
  }

  return {
    pos: clampFloorPoint(cur, grid),
    facing: nextFacing,
    path: queue,
    moved,
    arrived: queue.length === 0,
  };
}
