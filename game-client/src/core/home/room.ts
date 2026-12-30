/**
 * 小屋的房间网格逻辑：固定逻辑坐标，屏幕大小变化不影响已保存的家具位置。
 * 墙面占用上方 WALL_ROWS 行（y 为负数），地板占下方 FLOOR_ROWS 行（y 从 0 开始）。
 *
 * 57 号 M3：格子尺寸、大宅的列范围、院子 GARDEN、内置设施格位表 BUILT_IN_HOME_FOOTPRINTS 和占地换算在叶子模块
 * core/scene/homeLayout.ts 里（这里原样再导出，别处的 `from '../core/room'` 不用改）；room.ts 和 core/scene/homeEntities.ts
 * 都只依赖那个叶子，模块图无环。canPlace 的内置设施校验读注册表解析出来的摆放占地（homeBuiltInPlacementShapes），
 * 40 单位布局格由注册表派生（homeStarterLayout.buildHomeNavGrid）——只有一个方向，不再两处各记一份。
 */
import type { FurnitureDef, PlacedFurniture } from '../types';
import { homeBuiltInPlacementShapes, homeFurnitureGeometryDef, homeFurnitureInstance, homeFurnitureTransform } from '../scene/home/homeEntities';
import { resolveEntityGeometry, type GeometryDef, type ResolvedWorldShape } from '../scene/navigation/entityGeometry';
import { entityPlacementShapes, shapesIntersect } from '../scene/navigation/placementVolume';
import { CELL, COLS, FLOOR_ROWS, GARDEN, GARDEN_MIN_COL, ROOM_H, ROOM_W, WALL_ROWS, normalizeRotation, sizeOf, type BuiltInFootprint } from '../scene/home/homeLayout';

// 叶子模块里的布局常量 / 格位表 / 院子几何：对外仍然是 `core/room` 的导出
export {
  CELL,
  COLS,
  WALL_ROWS,
  FLOOR_ROWS,
  ROOM_W,
  ROOM_H,
  HOME_MIN_COL,
  HOME_MAX_COL,
  HOME_TOTAL_COLS,
  HOME_WORLD_MIN_X,
  HOME_WORLD_MAX_X,
  HOME_WORLD_W,
  GARDEN_MIN_COL,
  GARDEN_MAX_COL,
  INDOOR_MAX_COL,
  GARDEN,
  GARDEN_DOOR_X,
  BUILT_IN_HOME_FOOTPRINTS,
  normalizeRotation,
  sizeOf,
} from '../scene/home/homeLayout';
export type { BuiltInFootprint, Size } from '../scene/home/homeLayout';

export const HOME_VIEW_W = 580; // ~14.5 列同屏（完美契合 1180×820 横屏比例）

export type HomeZoneId = 'bathroom' | 'bedroom' | 'living' | 'entryway' | 'kitchen' | 'garden';
export interface HomeZoneSpec {
  id: HomeZoneId;
  icon: string;
  en: string;
  zh: string;
  minCol: number;
  maxCol: number;
  centerX: number;
  camX: number;
}
export const HOME_ZONES: ReadonlyArray<HomeZoneSpec> = [
  { id: 'bathroom', icon: '💧', en: 'Bathroom', zh: '卫生间', minCol: -15, maxCol: -9, centerX: -480, camX: -600 },
  { id: 'bedroom', icon: '🌙', en: 'Bedroom', zh: '卧室', minCol: -9, maxCol: 0, centerX: -180, camX: -470 },
  { id: 'living', icon: '🛋️', en: 'Living', zh: '客厅', minCol: 0, maxCol: 14, centerX: 280, camX: -10 },
  { id: 'entryway', icon: '🚪', en: 'Door', zh: '玄关', minCol: 14, maxCol: 22, centerX: 720, camX: 430 },
  { id: 'kitchen', icon: '🍳', en: 'Kitchen', zh: '厨房', minCol: 22, maxCol: 31, centerX: 1060, camX: 770 },
  { id: 'garden', icon: '🌳', en: 'Garden', zh: '院子', minCol: 31, maxCol: 49, centerX: 1600, camX: 1310 },
];

export function zoneForX(worldX: number): HomeZoneId {
  return HOME_ZONES.find(zone => worldX < zone.maxCol * CELL)?.id ?? 'garden';
}

/** 这个世界坐标在不在院子里（自动门门线 x = 1240 的右边） */
export function isGardenX(worldX: number): boolean {
  return worldX >= GARDEN_MIN_COL * CELL;
}

export function zoneBounds(zone: HomeZoneId): { minCol: number; maxCol: number } {
  const z = HOME_ZONES.find((it) => it.id === zone) ?? HOME_ZONES[2];
  return { minCol: z.minCol, maxCol: z.maxCol };
}

export interface RoomColBounds {
  minCol: number;
  maxCol: number;
}

/** 固定的窗户位置（客厅大窗逻辑格），挂画等墙面物品不能盖住它 */
export const WINDOW_X = 4;
export const WINDOW_W = 2;
export const WINDOW_Y = -WALL_ROWS + 1;
export const WINDOW_H = 2;
/** The frame and its curtain handles fit between the painting and the tall bookcase. */
export const LIVING_WINDOW = { x: 140, y: 16, w: 2 * CELL, h: 72 } as const;
export const LIVING_WINDOW_CENTER = LIVING_WINDOW.x + LIVING_WINDOW.w / 2;
/** 卧室小窗窗框（墙上像素矩形）：渲染窗框/窗帘、点击接近与气泡锚点共用这一份，不再各写一套坐标。 */
export const BEDROOM_WINDOW = { x: -278, y: 26, w: 74, h: 56 } as const;
export const BEDROOM_WINDOW_CENTER = BEDROOM_WINDOW.x + BEDROOM_WINDOW.w / 2;

export interface HomeWindowFrame {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** 分区对应的墙面窗框（全景大宅）：卧室小窗 / 客厅大窗。 */
export function homeWindowFrame(zone: HomeZoneId): HomeWindowFrame {
  return zone === 'bedroom' ? BEDROOM_WINDOW : LIVING_WINDOW;
}

/** 窗下气泡锚点（窗帘开关与窗外天气气泡共用）：与窗框中心同源，落在窗框下方不遮窗玻璃。 */
export function windowBubbleAnchor(zone: HomeZoneId): { x: number; y: number } {
  const win = homeWindowFrame(zone);
  return { x: win.x + win.w / 2, y: win.y + win.h + 10 };
}

/**
 * 窗前地板候选站位锚点（世界坐标，纯几何）：墙挂物件按小屋惯例站在地板第 0 行站立线（cellToPixel 的 0.68 格高度）
 * 抬头看窗，再按窗宽向左右两侧与地板第 1 行扩展。床上方有床占地时第 0 行是床碰撞体上方、窗正下方的近邻站位；
 * 具体哪一点可站、可达由实体导航细格与精确碰撞校验决定，这里不写死最终角色坐标。
 */
export function windowApproachAnchors(zone: HomeZoneId): { x: number; y: number }[] {
  const win = homeWindowFrame(zone);
  const cx = win.x + win.w / 2;
  const row0Y = WALL_ROWS * CELL + CELL * 0.68;
  const row1Y = WALL_ROWS * CELL + CELL * 1.68;
  const halfW = win.w / 2;
  return [
    { x: cx, y: row0Y },
    { x: cx - halfW, y: row0Y },
    { x: cx + halfW, y: row0Y },
    { x: cx - halfW * 0.5, y: row0Y },
    { x: cx + halfW * 0.5, y: row0Y },
    { x: cx, y: row1Y },
    { x: cx - halfW, y: row1Y },
    { x: cx + halfW, y: row1Y },
  ];
}

/** 内建设施注册表接近锚点周围的候选站位锚点（按 CELL 偏移，交给导航细格与碰撞层筛出可站近邻） */
export function neighborStandAnchors(anchor: { x: number; y: number }): { x: number; y: number }[] {
  const dx = CELL * 0.3;
  const dy = CELL * 0.45;
  return [
    { x: anchor.x, y: anchor.y },
    { x: anchor.x + dx, y: anchor.y },
    { x: anchor.x - dx, y: anchor.y },
    { x: anchor.x, y: anchor.y + dy },
    { x: anchor.x + dx, y: anchor.y + dy },
    { x: anchor.x - dx, y: anchor.y + dy },
    { x: anchor.x + dx * 2, y: anchor.y },
    { x: anchor.x - dx * 2, y: anchor.y },
  ];
}

export function cellsOf(def: FurnitureDef, x: number, y: number, rotation: number): string[] {
  const { w, h } = sizeOf(def, rotation);
  const out: string[] = [];
  for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) out.push(`${x + c},${y + r}`);
  return out;
}

export function inBounds(def: FurnitureDef, x: number, y: number, rotation: number, bounds?: RoomColBounds): boolean {
  const { w, h } = sizeOf(def, rotation);
  const minCol = bounds?.minCol ?? 0;
  const maxCol = bounds?.maxCol ?? COLS;
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < minCol || x + w > maxCol) return false;
  return def.wall ? y >= -WALL_ROWS && y + h <= 0 : y >= 0 && y + h <= FLOOR_ROWS;
}

export type HomeZoneFloorPattern = 'wood-staggered' | 'tile-grid' | 'legacy-lines' | 'grass';

/** 新档默认地板材质（§6.1：卧室/客厅/玄关错缝木板，厨房/卫生间瓷砖网格；院子是草地，不走室内地板的画法） */
export const DEFAULT_ZONE_FLOOR_PATTERNS: Readonly<Record<HomeZoneId, HomeZoneFloorPattern>> = {
  bathroom: 'tile-grid',
  bedroom: 'wood-staggered',
  living: 'wood-staggered',
  entryway: 'wood-staggered',
  kitchen: 'tile-grid',
  garden: 'grass',
};

/**
 * 泳池水面里能待的一块（比整片水面略小：四边离池沿都留一点）。人下水以后只能在这一块里游，
 * 入水点和备用的侧向出口都在里面；渲染、点击和宠物（49 号的水面）共用这一份。
 */
export function isPoolWaterPoint(pt: { x: number; y: number }): boolean {
  const w = GARDEN.pool;
  return pt.x >= w.waterMinX + 14 && pt.x <= w.waterMaxX - 14 && pt.y >= w.waterMinY + 26 && pt.y <= w.waterMaxY + 2;
}

/**
 * 不能摆东西的格子（除了固定设施自己占的以外）：自动门两侧的通行走廊、泳池入 / 出水的落点、
 * 宠物小屋门口、长椅和许愿池前面走近的那几格。49↔50 联动：摆放时直接拦下。
 */
export const HOME_KEEP_CLEAR: readonly BuiltInFootprint[] = [
  { id: 'keep:door-corridor', blocksNav: false, minX: 30, maxX: 33, minY: 0, maxY: 3 },
  { id: 'keep:pool-entry', blocksNav: false, minX: 36, maxX: 39, minY: 3, maxY: 4 },
  { id: 'keep:pool-side-exit', blocksNav: false, minX: 41, maxX: 42, minY: 1, maxY: 4 },
  { id: 'keep:pet-house-door', blocksNav: false, minX: 45, maxX: 46, minY: 0, maxY: 4 },
  { id: 'keep:fountain', blocksNav: false, minX: 41, maxX: 44, minY: 5, maxY: 6 },
  { id: 'keep:bench', blocksNav: false, minX: 37, maxX: 39, minY: 3, maxY: 6 },
  { id: 'keep:swing', blocksNav: false, minX: 45, maxX: 47, minY: 3, maxY: 5 },
];

/** 明确能摆在院子里的东西（宠物垫、食盆、花盆、帐篷、滑梯、隧道这类不怕雨淋或本来就是户外的）；其余家具只能留在室内 */
export const OUTDOOR_FURNITURE: ReadonlySet<string> = new Set([
  'petbed',
  'dog_cushion',
  'cushion',
  'paw_bowl',
  'pet_fountain',
  'pet_tub',
  'plant',
  'flower',
  'flower_stand',
  'star_tent',
  'bunny_slide',
  'toy_tunnel',
  'balloon_stand',
  'bouquet_rack',
]);

/** 这件家具能不能放在这一片格子里：院子只收户外适用的东西；墙面物品只能挂在室内的墙上（院子没有墙） */
export function furnitureAllowedIn(def: FurnitureDef, cells: readonly string[]): boolean {
  const garden = cells.some((cell) => Number(cell.split(',')[0]) >= GARDEN_MIN_COL);
  if (def.wall) return !garden;
  return !garden || OUTDOOR_FURNITURE.has(def.id);
}

function hitsKeepClear(cell: string): boolean {
  const [cx, cy] = cell.split(',').map(Number);
  return HOME_KEEP_CLEAR.some((rc) => cx >= rc.minX && cx < rc.maxX && cy >= rc.minY && cy < rc.maxY);
}

/** 一格的逻辑坐标 → 世界坐标的矩形形状（右下开区间，逆时针；给 overlaps 做摆放校验） */
function cellWorldShape(cell: string): ResolvedWorldShape {
  const [cx, cy] = cell.split(',').map(Number);
  const minX = cx * CELL;
  const minY = (cy + WALL_ROWS) * CELL;
  return { kind: 'polygon', points: [{ x: minX, y: minY }, { x: minX + CELL, y: minY }, { x: minX + CELL, y: minY + CELL }, { x: minX, y: minY + CELL }] };
}

/**
 * 这一刻站在地板上的角色（玩家 / 小伙伴）：摆放校验用。家具不能压在谁脚下（57 号 §4-4「优先拒绝摆放」）。
 * radius 是角色的地面身位（PLAYER_FOOTPRINT.radius / PET_FOOTPRINT.radius）。
 */
export interface PlacementActor {
  readonly x: number;
  readonly y: number;
  readonly radius: number;
}

/** 一件家具摆在这几格会不会压到某个角色的脚下（圆）：地毯不算（本来就能踩上去） */
export function placementHitsActor(def: FurnitureDef, x: number, y: number, rotation: number, actors: readonly PlacementActor[]): PlacementActor | null {
  if (def.layer === 'rug') return null;
  const { w, h } = sizeOf(def, rotation);
  const minX = x * CELL;
  const minY = (y + WALL_ROWS) * CELL;
  const maxX = minX + w * CELL;
  const maxY = minY + h * CELL;
  for (const actor of actors) {
    if (!Number.isFinite(actor.x) || !Number.isFinite(actor.y)) continue;
    const nx = Math.max(minX, Math.min(actor.x, maxX));
    const ny = Math.max(minY, Math.min(actor.y, maxY));
    if ((nx - actor.x) ** 2 + (ny - actor.y) ** 2 < actor.radius * actor.radius - 1e-9) return actor;
  }
  return null;
}

/**
 * 这几格有没有压到内置设施的摆放占地：占地来自实体注册表（homeBuiltInPlacementShapes），格位矩形设施和以前逐格查表的结果一样，
 * 校准过的餐桌 / 餐椅按真实占地算（桌腿在脚点上方 12、占地再大一圈）。
 * 地毯允许贴近门槛但不盖住实心固定洁具 / 大床 / 厨具；墙面物品只和墙面设施比。
 */
function hitsBuiltInPlacement(cell: string, isWall: boolean, isRug: boolean): boolean {
  const shape = cellWorldShape(cell);
  for (const builtIn of homeBuiltInPlacementShapes()) {
    if (builtIn.wall !== isWall) continue;
    if (isRug && !builtIn.solid) continue;
    if (shapesIntersect([shape], builtIn.shapes)) return true;
  }
  return false;
}

/** 候选家具的解析摆放形状是否与任何内置设施或其他已摆家具的实际体积重叠（根源防重叠） */
/** 家具摆放体积是纯函数几何：只由 (furnitureId, x, y, rotation) 决定，与实例 id 无关。findFreeSpot / canPlace 会在同一次扫描里反复求值同一批坐标，这里做有界纯缓存避免重复做多边形变换。 */
const furnitureGeomDefCache = new WeakMap<FurnitureDef, GeometryDef>();
const placementShapesCache = new Map<string, readonly ResolvedWorldShape[]>();
const MAX_PLACEMENT_SHAPES_CACHE = 16384;

function resolvedFurniturePlacementShapes(def: FurnitureDef, x: number, y: number, rotation: number): readonly ResolvedWorldShape[] {
  const key = `${def.id}|${x}|${y}|${rotation}`;
  const cached = placementShapesCache.get(key);
  if (cached) return cached;
  let geomDef = furnitureGeomDefCache.get(def);
  if (!geomDef) {
    geomDef = homeFurnitureGeometryDef(def);
    furnitureGeomDefCache.set(def, geomDef);
  }
  const inst = homeFurnitureInstance(def, { instanceId: '__placement__', furnitureId: def.id, x, y, rotation, z: 0, state: {}, placedAt: 0 });
  const shapes = entityPlacementShapes(resolveEntityGeometry(geomDef, inst));
  if (placementShapesCache.size >= MAX_PLACEMENT_SHAPES_CACHE) placementShapesCache.clear();
  placementShapesCache.set(key, shapes);
  return shapes;
}

function isWindowCell(cell: string): boolean {
  const [cx, cy] = cell.split(',').map(Number);
  if (cy >= 0 || cy < WINDOW_Y || cy >= WINDOW_Y + WINDOW_H) return false;
  // 客厅窗 + 卧室小窗（卧室窗列范围由窗框像素矩形派生，与渲染窗框同源）
  const livingWin = cx >= WINDOW_X && cx < WINDOW_X + WINDOW_W;
  const bedroomWin = cx >= Math.floor(BEDROOM_WINDOW.x / CELL) && cx < Math.ceil((BEDROOM_WINDOW.x + BEDROOM_WINDOW.w) / CELL);
  return livingWin || bedroomWin;
}

/**
 * 能否把 def 放在 (x, y)：不出界、不压窗户/固定设施/门槛、不与其它家具占用的格子重叠（地毯与普通家具可以叠放）；
 * 给了 actors（玩家 / 小伙伴）时还不压在任何一个人脚下。
 */
export function canPlace(
  defs: Map<string, FurnitureDef>,
  placed: readonly PlacedFurniture[],
  def: FurnitureDef,
  x: number,
  y: number,
  rotation: number,
  ignoreId?: string,
  bounds?: RoomColBounds,
  actors?: readonly PlacementActor[],
): boolean {
  const rot = normalizeRotation(def, rotation);
  if (!inBounds(def, x, y, rot, bounds)) return false;
  const mine = new Set(cellsOf(def, x, y, rot));
  const checkBuiltIns = Boolean(bounds && (bounds.minCol < 0 || bounds.maxCol > COLS)) || x < 0 || x >= COLS;
  // 50 号：大宅里才分院子和走廊；旧客厅（0..9）没有这些限制
  if (checkBuiltIns) {
    if (!furnitureAllowedIn(def, [...mine])) return false;
    if (!def.wall && [...mine].some(hitsKeepClear)) return false;
  }
  if (def.wall) {
    for (const c of mine) {
      if (isWindowCell(c)) return false;
      if (checkBuiltIns && hitsBuiltInPlacement(c, true, false)) return false;
    }
  } else if (checkBuiltIns) {
    for (const c of mine) {
      if (hitsBuiltInPlacement(c, false, def.layer === 'rug')) return false;
    }
  }
  // 57 号 §4-4：家具不能压在站在地板上的角色脚下（被拒绝的摆放走原来的「这里放不下」反馈，不挪人）
  if (actors && actors.length && !def.wall && placementHitsActor(def, x, y, rot, actors)) return false;
  const candShapes = !def.wall && def.layer !== 'rug' ? resolvedFurniturePlacementShapes(def, x, y, rot) : null;
  if (checkBuiltIns && candShapes) {
    for (const builtIn of homeBuiltInPlacementShapes()) {
      if (builtIn.wall) continue;
      if (shapesIntersect(candShapes, builtIn.shapes)) return false;
    }
  }
  for (const p of placed) {
    if (p.instanceId === ignoreId) continue;
    const other = defs.get(p.furnitureId);
    if (!other) continue;
    if (!!other.wall !== !!def.wall) continue;
    if ((other.layer === 'rug') !== (def.layer === 'rug')) continue;
    for (const c of cellsOf(other, p.x, p.y, p.rotation)) if (mine.has(c)) return false;
    if (candShapes && shapesIntersect(candShapes, resolvedFurniturePlacementShapes(other, p.x, p.y, p.rotation))) return false;
  }
  return true;
}

export interface PlacementRepairEntry {
  readonly instanceId: string;
  readonly furnitureId: string;
  readonly action: 'relocated' | 'returned_to_inventory';
  readonly reason: string;
  readonly from: { x: number; y: number };
  readonly to?: { x: number; y: number };
}

/**
 * 旧档非法摆放最小迁移（§6.2 / §10.3）：
 * - 绝不重排合法已摆家具；
 * - 仅对真正压住固定设施/越界/重叠的家具先尝试同区合法空位，实在放不下则退回背包（不删除、不重复收费）；
 * - 重复执行严格幂等，返回可审计迁移日志。
 */
export function repairIllegalPlacements(
  defs: Map<string, FurnitureDef>,
  placed: readonly PlacedFurniture[],
  bounds?: RoomColBounds,
): { furniture: PlacedFurniture[]; repairs: PlacementRepairEntry[] } {
  const accepted: PlacedFurniture[] = [];
  const repairs: PlacementRepairEntry[] = [];

  for (const item of placed) {
    const def = defs.get(item.furnitureId);
    if (!def) continue;
    const rot = normalizeRotation(def, item.rotation);
    if (canPlace(defs, accepted, def, item.x, item.y, rot, undefined, bounds)) {
      accepted.push(rot === item.rotation ? item : { ...item, rotation: rot });
      continue;
    }
    const yValid = def.wall ? item.y >= -WALL_ROWS && item.y < 0 : item.y >= 0 && item.y < FLOOR_ROWS;
    const xInBounds = bounds ? item.x >= bounds.minCol && item.x < bounds.maxCol : item.x >= 0 && item.x < COLS;
    const zone = zoneForX(item.x * CELL + CELL * 0.5);
    const zBounds = bounds && yValid && xInBounds ? zoneBounds(zone) : { minCol: 0, maxCol: COLS };
    let spot: {x:number;y:number}|null=null;
    let best=Infinity;
    for (let y=def.wall?-WALL_ROWS:0;y<(def.wall?0:FLOOR_ROWS);y++) {
      for(let x=zBounds.minCol;x<zBounds.maxCol;x++){
        const distance=Math.abs(item.x-x)+Math.abs(item.y-y);
        if (distance<best && canPlace(defs,accepted,def,x,y,rot,undefined,zBounds)) {
          spot={x,y};
          best=distance;
        }
      }
    }
    if (spot) {
      accepted.push({ ...item, x: spot.x, y: spot.y, rotation: rot });
      repairs.push({
        instanceId: item.instanceId,
        furnitureId: item.furnitureId,
        action: 'relocated',
        reason: 'overlapped_fixed_facility_or_bounds',
        from: { x: item.x, y: item.y },
        to: spot,
      });
    } else {
      repairs.push({
        instanceId: item.instanceId,
        furnitureId: item.furnitureId,
        action: 'returned_to_inventory',
        reason: 'no_valid_spot',
        from: { x: item.x, y: item.y },
      });
    }
  }

  return { furniture: accepted, repairs };
}

/** 从指定区间找一个能放下的位置（新买入或切换房间摆放家具时用） */
export function findFreeSpot(
  defs: Map<string, FurnitureDef>,
  placed: readonly PlacedFurniture[],
  def: FurnitureDef,
  rotation = 0,
  bounds?: RoomColBounds,
): { x: number; y: number } | null {
  const { w, h } = sizeOf(def, rotation);
  const minCol = bounds?.minCol ?? 0;
  const maxCol = bounds?.maxCol ?? COLS;
  const y0 = def.wall ? -WALL_ROWS : 0;
  const yMax = def.wall ? 0 : FLOOR_ROWS;
  for (let y = yMax - h; y >= y0; y--) {
    for (let x = minCol; x + w <= maxCol; x++) {
      if (canPlace(defs, placed, def, x, y, rotation, undefined, bounds)) return { x, y };
    }
  }
  return null;
}

/** 绘制顺序：墙面 → 地毯 → 按脚底行号（越靠下越靠前）→ 手动层级 → 摆放先后 */
export function sortForRender(defs: Map<string, FurnitureDef>, placed: readonly PlacedFurniture[]): PlacedFurniture[] {
  const rank = (p: PlacedFurniture): number[] => {
    const d = defs.get(p.furnitureId);
    if (!d) return [9, 9, 999, 0, 0];
    return [
      d.wall ? 0 : 1,
      d.layer === 'rug' ? 0 : 1,
      p.y + sizeOf(d, p.rotation).h,
      p.z,
      p.placedAt,
    ];
  };
  return placed
    .map((p) => ({ p, k: rank(p) }))
    .sort((a, b) => {
      for (let i = 0; i < a.k.length; i++) if (a.k[i] !== b.k[i]) return a.k[i] - b.k[i];
      return 0;
    })
    .map((x) => x.p);
}

/** 家具在房间 SVG 坐标里的绘制位置：底边中心对齐占地底边中心 */
export function artTransform(def: FurnitureDef, p: PlacedFurniture): { x: number; y: number; flip: boolean } {
  const pose = homeFurnitureTransform(def, p);
  const side = pose.rotation % 180 !== 0;
  return { x: pose.x - (side ? def.artH : def.artW) / 2, y: pose.y + (side ? def.w : def.h) * CELL / 2 - (side ? def.artW : def.artH), flip: pose.scaleX < 0 };
}

/** 宠物待在家具上 / 下时的落点（房间 SVG 坐标） */
export function petAnchor(defs: Map<string, FurnitureDef>, p: PlacedFurniture): { x: number; y: number } {
  const def = defs.get(p.furnitureId);
  if (!def) return { x: ROOM_W / 2, y: ROOM_H - 30 };
  const { w, h } = sizeOf(def, p.rotation);
  const cx = p.x * CELL + (w * CELL) / 2;
  const bottom = (p.y + WALL_ROWS + h) * CELL;
  const cellH = h * CELL;
  const lift = def.layer === 'rug' ? cellH * 0.5 : def.id === 'bed' ? cellH * 0.68 : Math.min(cellH * 0.6, 30);
  return { x: cx, y: bottom - lift };
}

export function roomKey(characterId: string, room: string): string {
  return `${characterId}:${room}`;
}
