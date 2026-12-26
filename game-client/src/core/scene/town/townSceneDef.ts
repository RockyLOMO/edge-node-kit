/**
 * 梦幻小镇场景定义（41 号 V3）：空间、导航网格与人行策略的唯一装配入口。
 *
 * - 原始数据在 townLayout.ts（道路 / 路口 / 建筑 / 街区）与 townProps.ts（景物实例 / 活动锚点 / 动物）；
 * - 这里把它们装配成四张物理地图共用的 NavGrid：walkable 是所有 actor 的硬边界
 *   （建筑、水域、树干、花坛、灌木、围栏、长椅、花箱），masks.pedestrian 再叠一层
 *   「只走人行道 / 广场 / 小径 / 门前步道 / 斑马线」的普通人类 NPC 策略；
 * - 玩家不受掩码限制（道路、广场、草坪、庭院都可自由走），NPC 与宠物各自读取对应的策略。
 */
import { build2DNavGrid, type NavGrid, type NavMask, type NavRect2D, type Vec2 } from '../../home/roomNav';
import { BUS_DEPOT_SEED } from '../bus_company/busContracts';
import { TOWN_BUILDINGS, TOWN_NAV_CELL, TOWN_WALK_PATCHES, TOWN_WORLD_H, TOWN_WORLD_W, buildingBaseY } from './townLayout';
import { townAnchors, townBuildingNavRect, townPropNavRect, townProps, type TownAnchorDef, type TownPropDef, type TownPropKind } from './townProps';
import { buildTownRoadNetwork } from './townRoadNetwork';
import { inspectionAnchors } from './townObservations';
import { PLAYER_FOOTPRINT } from '../movement/actorFootprints';
import { canOccupy } from '../navigation/collision';
import { resolveEntityGeometry, toWorldPoint } from '../navigation/entityGeometry';
import type { EntityAuditInstance, EntityBuildManifest } from '../entityAudit';
import { registryFromManifest } from '../entityAudit';
import type { EntityGeometryRegistry } from '../entityRegistry';
import type { ColliderPart, GeometryDef, GeometryShape, LocalAnchor, LocalAnchorKind } from '../navigation/entityGeometry';
import type { ResolvedWorldShape } from '../navigation/entityGeometry';

export {
  EAST_RING,
  EAST_SOUTH_Y,
  MAIN_ROAD_OUTER,
  PLAZA_RADIUS,
  PLAZA_RING_RADIUS,
  ROAD_CROSS_SECTION,
  SOUTH_RESIDENTIAL_Y,
  SOUTH_TURN,
  TOWN_BUILDINGS,
  TOWN_CAMERA_VIEW_H,
  TOWN_CENTER,
  TOWN_CROSSWALKS,
  TOWN_DEFAULT_SPAWN,
  TOWN_JUNCTIONS,
  TOWN_LEGACY_WORLD,
  TOWN_LOT_BASE,
  TOWN_PEDESTRIAN_PATHS,
  TOWN_RESERVED_LOTS,
  TOWN_BUS_STOPS,
  TOWN_ROADS,
  TOWN_WALK_PATCHES,
  TOWN_WORLD_H,
  TOWN_WORLD_W,
  TOWN_ZONES,
  buildingBaseY,
  townBuildingById,
  type BusStopDef,
  type CrosswalkDef,
  type FacadeTheme,
  type HomeUnitDef,
  type HouseLook,
  type JunctionDef,
  type ReservedLotDef,
  type RoadChainDef,
  type RoadKind,
  type TownBuildingDef,
  type TownDistrictId,
  type TownDoorDef,
  type TownDoorKind,
} from './townLayout';
export { FORECOURT_CLEAR_WIDTH, buildTownRoadNetwork, type ForecourtDef, type TownRoadNetwork } from './townRoadNetwork';
export {
  HOME_DOORS,
  HOME_UNITS,
  homeDoorAnchorIdOf,
  homeUnitOf,
  homeUnitsOfBuilding,
  type HomeDoor,
  type HomeUnit,
} from './townHomes';
export {
  TOWN_ACTIVITY_ANCHORS,
  TOWN_PARK_ANIMALS,
  benchSeatAnchors,
  townAnchors,
  townDoorAnchors,
  townProps,
  type SolidRect,
  type TownAnchorDef,
  type TownAnchorKind,
  type TownParkAnimalDef,
  type TownPropDef,
  type TownPropKind,
  type TownPropTable,
} from './townProps';

/** 小镇导航格尺寸：20 世界单位（人行道净宽 46–52，需要 2 格以上才能稳定通行） */
export { TOWN_NAV_CELL } from './townLayout';
/** 普通人类 NPC 的行路策略：只踏人行铺装与斑马线 */
export const TOWN_PROFILE_PEDESTRIAN = 'pedestrian';
/** 小镇在实体几何注册表里的地图 id */
export const TOWN_MAP_ID = 'town';
const TOWN_BLOCKS: readonly string[] = ['player', 'npc', 'pet'];
/** 门店门口的门槛离墙基线往上多少：和 mapRegistry townPortal 的 threshold（base − 8）同一点，成对门户绑实体时两边对得上 */
export const TOWN_PORTAL_THRESHOLD_LIFT = 8;

/** 建筑碰撞：整栋可见体量（屋顶最上沿除外），侧面进深含在包围盒内 */
export function townBuildingSolidRects(): NavRect2D[] {
  return TOWN_BUILDINGS.map((b) => {
    const r = townBuildingNavRect(b);
    return { id: `bld_${b.id}`, x: r.x, y: r.y, width: r.w, height: r.h };
  });
}

function buildingRects(): NavRect2D[] {
  return townBuildingSolidRects();
}

/** 景物碰撞：矩形直接用，喷泉 / 荷花池用椭圆外接矩形（公式在 townProps 的 townPropNavRect） */
export function propSolidRects(props: readonly TownPropDef[] = townProps().all): NavRect2D[] {
  const out: NavRect2D[] = [];
  for (const p of props) {
    const r = townPropNavRect(p);
    if (r) out.push({ id: `prop_${p.id}`, x: r.x, y: r.y, width: r.w, height: r.h });
  }
  return out;
}

function pedestrianMask(grid: NavGrid): NavMask {
  const network = buildTownRoadNetwork();
  const { cols, rows } = grid;
  const cs = TOWN_NAV_CELL;
  const mask: boolean[][] = Array.from({ length: rows }, () => Array<boolean>(cols).fill(false));
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      if (!grid.walkable[r][c]) continue;
      // 整格都在人行铺装上才放行（5 点判定与景物位置审计共用）：NPC 的脚点与视线检查都不会压到路缘或草坪
      if (network.isPedCell((c + 0.5) * cs, (r + 0.5) * cs)) mask[r][c] = true;
    }
  }
  // 庭院铺装补丁（数据里声明的连接位）
  for (const patch of TOWN_WALK_PATCHES) {
    const c0 = Math.max(0, Math.floor(patch.x / cs));
    const c1 = Math.min(cols - 1, Math.floor((patch.x + patch.w) / cs));
    const r0 = Math.max(0, Math.floor(patch.y / cs));
    const r1 = Math.min(rows - 1, Math.floor((patch.y + patch.h) / cs));
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        if (grid.walkable[r][c] && network.isPedestrianSurface((c + 0.5) * cs, (r + 0.5) * cs)) mask[r][c] = true;
      }
    }
  }
  return mask;
}

/** 点到世界形状的有符号距离：形状里为负（和 entityNav 同一口径；栅格化判定格心是否落进实体占地） */
function signedDistance(px: number, py: number, shape: ResolvedWorldShape): number {
  if (shape.kind === 'circle') return Math.hypot(px - shape.cx, py - shape.cy) - shape.r;
  const pts = shape.points;
  if (pts.length < 3) return Number.POSITIVE_INFINITY;
  let inside = true;
  let nearest = Number.POSITIVE_INFINITY;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    const ex = b.x - a.x;
    const ey = b.y - a.y;
    if (ex * (py - a.y) - ey * (px - a.x) < 0) inside = false;
    const lenSq = ex * ex + ey * ey;
    const t = lenSq < 1e-12 ? 0 : Math.max(0, Math.min(1, ((px - a.x) * ex + (py - a.y) * ey) / lenSq));
    nearest = Math.min(nearest, (px - (a.x + ex * t)) ** 2 + (py - (a.y + ey * t)) ** 2);
  }
  const dist = Math.sqrt(nearest);
  return inside ? -dist : dist;
}

/** 把注册表里的 solid 占地栅格化进一张已经建好的网格（只挡不放：地形 / 道路 / 掩码仍由表派生）；水域沿用 0.86 矩形，跳过 */
function overlayRegistryColliders(grid: NavGrid, registry: EntityGeometryRegistry): void {
  const cs = grid.cellSize ?? TOWN_NAV_CELL;
  const ox = grid.originX ?? grid.originCol * cs;
  const oy = grid.originY ?? 0;
  const walkable = grid.walkable as boolean[][];
  const occupant = grid.occupant as (string | null)[][];
  for (const c of registry.queryMapColliders(TOWN_MAP_ID)) {
    if (c.mode !== 'solid' || c.group === 'water') continue;
    const c0 = Math.max(0, Math.floor((c.aabb.minX - ox) / cs));
    const c1 = Math.min(grid.cols - 1, Math.floor((c.aabb.maxX - ox) / cs));
    const r0 = Math.max(0, Math.floor((c.aabb.minY - oy) / cs));
    const r1 = Math.min(grid.rows - 1, Math.floor((c.aabb.maxY - oy) / cs));
    for (let r = r0; r <= r1; r++) {
      for (let col = c0; col <= c1; col++) {
        if (!walkable[r][col]) continue;
        if (signedDistance(ox + col * cs + cs * 0.5, oy + r * cs + cs * 0.5, c.shape) < -1e-6) {
          walkable[r][col] = false;
          occupant[r][col] = c.instanceId;
        }
      }
    }
  }
}

/** 表派生的小镇世界（地形 + 道路 + 建筑体量 + 景物 solid / 水域矩形 + 行人掩码）：进程内只建一次 */
let cachedGrid: NavGrid | null = null;

/**
 * 57 号 M2-1 / C07：这份注册表是不是「小镇表派生世界的全量登记」——版本号正好等于清单实例数、实例也正好是清单那些。
 * 是的话表派生的那张网格就是它的导航（表是静态数据，和注册表逐实例同源），不用按注册表再栅格化一遍；
 * 运行时挪了 / 加了 / 删了实体（版本号偏离）才按注册表重建。npcRuntime.graphOf 不传注册表，永远拿表派生的那一张。
 */
function isPristineTownRegistry(registry: EntityGeometryRegistry): boolean {
  const manifest = townEntityBuild();
  return registry.geometryRevision(TOWN_MAP_ID) === manifest.instances.length && registry.listInstances(TOWN_MAP_ID).length === manifest.instances.length;
}

/** 按注册表重建的那一份：按注册表身份 + 几何版本缓存（场景 onCommit 时版本变了才重建） */
let registryGrid: { registry: EntityGeometryRegistry; revision: number; grid: NavGrid } | null = null;

/** 构建小镇可行走网格（玩家硬边界 + 普通人类 NPC 的人行策略掩码）。给了注册表且它不是表派生世界的全量登记时，叠加注册表里的实体占地并按几何版本缓存 */
export function buildTownNavGrid(registry?: EntityGeometryRegistry): NavGrid {
  if (!cachedGrid) cachedGrid = buildTownNavGridUncached();
  if (!registry || isPristineTownRegistry(registry)) return cachedGrid;
  const revision = registry.geometryRevision(TOWN_MAP_ID);
  if (registryGrid && registryGrid.registry === registry && registryGrid.revision === revision) return registryGrid.grid;
  // 注册表偏离表派生世界（运行时登记了表里没有的实体、挪了实体）：在表网格的副本上叠加注册表的精确占地，再算掩码
  const grid = cloneTownGrid(cachedGrid);
  overlayRegistryColliders(grid, registry);
  const withMask = { ...grid, masks: { [TOWN_PROFILE_PEDESTRIAN]: pedestrianMask(grid) } };
  registryGrid = { registry, revision, grid: withMask };
  return withMask;
}

function cloneTownGrid(grid: NavGrid): NavGrid {
  return { ...grid, walkable: grid.walkable.map((row) => [...row]), occupant: grid.occupant.map((row) => [...row]) };
}

function buildTownNavGridUncached(): NavGrid {
  const base = build2DNavGrid({
    originX: 0,
    originY: 0,
    cols: Math.ceil(TOWN_WORLD_W / TOWN_NAV_CELL),
    rows: Math.ceil(TOWN_WORLD_H / TOWN_NAV_CELL),
    cellSize: TOWN_NAV_CELL,
    defaultWalkable: true,
    blockedRects: [
      { id: 'border_top', x: 0, y: 0, width: TOWN_WORLD_W, height: 20 },
      ...buildingRects(),
      ...propSolidRects([...townProps().all, ...townProps().shelters]),
    ],
  });
  return { ...base, masks: { [TOWN_PROFILE_PEDESTRIAN]: pedestrianMask(base) } };
}

/** NPC 行人策略掩码（不建网格时可直接取） */
export function townPedestrianMask(): NavMask {
  return buildTownNavGrid().masks![TOWN_PROFILE_PEDESTRIAN];
}

/** 建筑门前的合法站位（与成对门户 approach 同一点） */
export function buildingDoorPoint(id: string): { x: number; y: number } | null {
  const b = TOWN_BUILDINGS.find((it) => it.id === id);
  return b ? { x: b.door.x, y: b.doorY } : null;
}

// ───────────────────── 57 号 M3：小镇实体几何注册表 ─────────────────────

/** 树干：和迁移前 scenes/town.ts 注册的一样，脚点上方 1、半径 7 的圆（导航格里是 14×10 的盒子外扩 5，圆在盒子里面） */
export const TOWN_TREE_TRUNK_DEF_ID = 'town_tree_trunk';
export const TOWN_TREE_TRUNK_SHAPE: GeometryShape = { kind: 'circle', cx: 0, cy: -1, r: 7 };

/**
 * 48 号 §3.1 车库门在小镇一侧的站位 / 门槛：车库出入口（BUS_DEPOT_SEED.gate，场地南边）往场里 60 是站位（车库门西侧、
 * 场地里面），再往里 12 是门槛。和 mapRegistry 成对门户 town_to_bus_depot 的 approach / threshold 是同一组数（单测核对两者相等）；
 * 车库是室外场地不是建筑，门洞登记成一个 none 实体，成对门户的 approach / threshold 才绑得到实体。
 */
export const TOWN_DEPOT_GATE_STAND: Readonly<Vec2> = Object.freeze({ x: BUS_DEPOT_SEED.gate.x, y: BUS_DEPOT_SEED.gate.y - 60 });
export const TOWN_DEPOT_GATE_THRESHOLD: Readonly<Vec2> = Object.freeze({ x: TOWN_DEPOT_GATE_STAND.x, y: TOWN_DEPOT_GATE_STAND.y - 12 });
export const TOWN_DEPOT_GATE_INSTANCE_ID = 'town:depot_gate';
export const TOWN_DEPOT_GATE_DEF_ID = 'town_depot_gate';

/** 没有 solid 也没有水域半径的景物为什么不阻挡（按种类；和 43 号起「细杆不占格」是同一条规则） */
const TOWN_PROP_NON_SOLID: Readonly<Partial<Record<TownPropKind, string>>> = {
  'town.street_lamp': 'thin-pole: 路灯细杆不占导航格（43 号 §4.5 细杆规则），只参与遮挡',
  'town.wayfinding_sign': 'thin-pole: 指示牌细杆不占导航格',
  'town.store_sign': 'thin-pole: 门店营业牌细杆不占导航格',
  'town.bus_stop': 'thin-pole: 公交站牌细杆不占导航格',
  'town.bus_route_board': 'thin-pole: 线路牌细杆不占导航格',
  'town.doorplate': 'wall-mounted: 门牌挂在门 / 墙上（建筑体量内），不设碰撞',
  'town.grass_cluster': 'ground-decal: 草花丛是平面层地面装饰，不阻挡',
  'park.tree_string': 'tree-crown: 树上串灯挂在锚定树的树冠里，不占行走面',
  'park.fountain_light': 'water-visual: 喷泉灯只有水面视觉，喷泉本体已经是 solid 椭圆',
  'park.lotus_light': 'water-visual: 荷花灯只有水面视觉，荷花池本体已经是 solid 椭圆',
};

function kindShort(kind: TownPropKind): string {
  return kind.replace(/^town\./, '').replace(/^park\./, 'park_').replaceAll('.', '_');
}

/** 景物锚点 id → 定义里通用的锚点 id：去掉所属景物的前缀，保留座位 / 排队 / 接近编号；认不出的返回 null */
function anchorIdOf(a: TownAnchorDef, owner: string): string | null {
  if (a.id.startsWith(`${owner}_`)) return a.id.slice(owner.length + 1);
  if (a.kind === 'door') {
    // 门店的主门 → door；出口门 / 员工门（door_<建筑>_exit）→ door_exit，和墙基线上的 portal 门槛、成对门户的编号对得上
    return a.id.endsWith('_exit') ? 'door_exit' : 'door';
  }
  const seat = /_seat_(\d+)$/.exec(a.id);
  if (seat) return `seat_${seat[1]}`;
  const queue = /_queue_(\d+)$/.exec(a.id);
  if (queue) return `queue_${queue[1]}`;
  if (a.id.endsWith('_wait') || a.id.endsWith('_approach')) return 'approach';
  return null;
}

const ANCHOR_KIND: Readonly<Record<TownAnchorDef['kind'], LocalAnchorKind | null>> = {
  plaza: 'approach',
  activity: 'approach',
  door: 'approach',
  exit: null,
  seat: 'seat',
  view: 'approach',
};

function localAnchors(owner: string, origin: { x: number; y: number }, byOwner: ReadonlyMap<string, readonly TownAnchorDef[]>): LocalAnchor[] {
  const list = (byOwner.get(owner) ?? []).filter((a) => ANCHOR_KIND[a.kind]);
  // 先放 id 认得出来的（景物自己的座位 / 排队 / 接近点），再给挂在它上面的活动点 / 观赏点按已有 approach 数编号
  const named = list.map((a) => ({ a, id: anchorIdOf(a, owner) }));
  const ordered = [...named.filter((x) => x.id), ...named.filter((x) => !x.id)];
  const out: LocalAnchor[] = [];
  for (const { a, id } of ordered) {
    const kind = ANCHOR_KIND[a.kind]!;
    let anchorId = id;
    if (!anchorId) {
      const approaches = out.filter((x) => x.kind === 'approach').length;
      anchorId = approaches === 0 ? 'approach' : `approach_${approaches + 1}`;
    }
    // 同一件景物上重名（双户两扇门都叫 door）往后加序号，定义里的锚点 id 必须唯一
    const taken = out.filter((x) => x.id === anchorId).length;
    if (taken > 0) anchorId = `${anchorId}_${taken + 1}`;
    out.push({ id: anchorId, kind, point: { x: a.x - origin.x, y: a.y - origin.y }, ...(a.facing ? { facing: a.facing } : {}) });
  }
  return out;
}

/** 同一种类、同一组局部碰撞体和锚点共用一个定义；形状 / 锚点不同的（候车椅 rot 180、带活动点的那张椅子）算变体 */
class DefTable {
  private readonly bySignature = new Map<string, string>();
  readonly defs: GeometryDef[] = [];

  add(baseId: string, assetId: string, colliders: readonly ColliderPart[], anchors: readonly LocalAnchor[], nonSolidReason?: string): string {
    const signature = JSON.stringify([colliders, anchors, nonSolidReason ?? null]);
    const existing = this.bySignature.get(signature);
    if (existing) return existing;
    let defId = baseId;
    for (let n = 2; this.defs.some((d) => d.defId === defId); n++) defId = `${baseId}_${n}`;
    this.defs.push({
      defId,
      assetId,
      origin: 'ground-anchor',
      colliders,
      placement: colliders.filter((c) => c.mode === 'solid' && c.shape).map((c) => c.shape as GeometryShape),
      anchors,
      depthOffset: 0,
      ...(nonSolidReason ? { nonSolidReason } : {}),
    });
    this.bySignature.set(signature, defId);
    return defId;
  }
}

/**
 * 小镇的实体装配清单：TOWN_BUILDINGS 全部 26 栋 + townProps() 的全部景物（含 4 座动物小屋）逐实例登记，
 * 和 buildTownNavGrid 用的是同一组数据（townBuildingNavRect / 景物的 solid / rx·ry）：
 * - 建筑：整栋可见体量的矩形，门口有 portal 门槛（墙基线上）和 townAnchors() 里各扇门的门前站位；
 * - 树：树干圆（树冠只遮挡），花坛 / 长椅 / 围栏 / 信箱 …：景物自己的 solid 矩形（已经是相对脚点的局部坐标）；
 * - 喷泉 / 荷花池：精确椭圆 solid——这是迁移前 scenes/town.ts 就在用的扫掠形状；43 号导航网格用的是 0.86 外接矩形
 *   （townPropNavRect），是椭圆的子集，所以导航栅格不变（审计里记为 beyond-nav 已知近似）；
 * - 细杆 / 门牌 / 草花丛 / 水面灯：none，理由见 TOWN_PROP_NON_SOLID；
 * - 长椅座位 / 接近点、活动点、公交站等候与排队位都按 townAnchors() 的 owner 挂到对应实例上，不发明坐标；
 * - 48 号车库门：室外场地上的门洞，一个 none 实体（TOWN_DEPOT_GATE_*），带门槛和门内站位。
 * 清单是静态数据的派生，进程内只算一次（小镇 754 个实例 + 64 个定义，挂载时不再每次重算）；每次挂载把它整批登记进
 * SceneRuntime.geometry 的注册表（scenes/town.ts），卸载时随运行时清空。
 */
let manifestCache: EntityBuildManifest | null = null;

export function townEntityBuild(): EntityBuildManifest {
  if (!manifestCache) manifestCache = buildTownManifest();
  return manifestCache;
}

function buildTownManifest(): EntityBuildManifest {
  const defs = new DefTable();
  const instances: EntityAuditInstance[] = [];
  const byOwner = new Map<string, TownAnchorDef[]>();
  for (const a of townAnchors()) {
    if (!a.owner) continue;
    const list = byOwner.get(a.owner);
    if (list) list.push(a);
    else byOwner.set(a.owner, [a]);
  }

  for (const b of TOWN_BUILDINGS) {
    const r = townBuildingNavRect(b);
    const origin = { x: r.x + r.w / 2, y: r.y + r.h / 2 };
    const base = buildingBaseY(b);
    const anchors: LocalAnchor[] = localAnchors(b.id, origin, byOwner);
    // 每扇外门的门槛：墙基线上 8（和 mapRegistry townPortal 的 threshold 同一点，成对门户按它绑实体；x 取门的真实位置，id 用门定义自己的 id）
    for (const door of b.doors) {
      anchors.push({ id: door.id, kind: 'portal', point: { x: door.spec.x - origin.x, y: base - TOWN_PORTAL_THRESHOLD_LIFT - origin.y }, facing: door.kind === 'exit' ? 'down' : 'up' });
    }
    const defId = defs.add(`town_building_${b.id}`, `town.facade.${b.id}`, [{ id: 'body', mode: 'solid', shape: { kind: 'rect', cx: 0, cy: 0, w: r.w, h: r.h }, group: 'building', blocks: TOWN_BLOCKS }], anchors);
    instances.push({
      instanceId: `${TOWN_MAP_ID}:bld_${b.id}`,
      defId,
      mapId: TOWN_MAP_ID,
      transform: { x: origin.x, y: origin.y, rotation: 0, scaleX: 1, scaleY: 1 },
      source: `TOWN_BUILDINGS.${b.id}（townBuildingNavRect）+ townAnchors()`,
    });
  }

  const trunkId = defs.add(TOWN_TREE_TRUNK_DEF_ID, 'prop_town_tree', [{ id: 'trunk', mode: 'solid', shape: TOWN_TREE_TRUNK_SHAPE, group: 'prop', blocks: TOWN_BLOCKS }], []);

  const props = townProps();
  const grid = buildTownNavGrid();
  const inspections = new Map<number, LocalAnchor[]>();
  for (const p of [...props.all, ...props.shelters]) {
    const origin = { x: p.x, y: p.y };
    const anchors = localAnchors(p.id, origin, byOwner);
    const candidates = inspectionAnchors(p, grid);
    if (candidates.length) {
      inspections.set(instances.length, candidates);
      anchors.push(candidates[0]);
    }
    let defId: string;
    let note: string | undefined;
    if (p.rx && p.ry) {
      // 水域：精确椭圆（扫掠）；导航栅格是 0.86 外接矩形，在椭圆里面，不变
      defId = defs.add(`town_water_${kindShort(p.kind)}`, p.kind, [{ id: 'basin', mode: 'solid', shape: { kind: 'ellipse', cx: 0, cy: 0, rx: p.rx, ry: p.ry }, group: 'water', blocks: TOWN_BLOCKS }], anchors);
      const nav = townPropNavRect(p);
      note = `nav-raster-subset: 精确椭圆是扫掠形状（迁移前即是），43 号导航用 0.86 外接矩形 (${nav?.x},${nav?.y} ${nav?.w}×${nav?.h})，是椭圆的子集，导航不变`;
    } else if (p.kind === 'town.tree.shade' || p.kind === 'town.tree.blossom') {
      defId = trunkId;
    } else if (p.solid) {
      const s = p.solid;
      defId = defs.add(`town_prop_${kindShort(p.kind)}`, p.kind, [{ id: 'body', mode: 'solid', shape: { kind: 'rect', cx: s.x + s.w / 2, cy: s.y + s.h / 2, w: s.w, h: s.h }, group: 'prop', blocks: TOWN_BLOCKS }], anchors);
    } else {
      const reason = TOWN_PROP_NON_SOLID[p.kind];
      if (!reason) throw new Error(`小镇景物 ${p.id}（${p.kind}）没有 solid / 水域半径，也没有 nonSolidReason`);
      defId = defs.add(`town_prop_${kindShort(p.kind)}`, p.kind, [{ id: 'body', mode: 'none', group: 'prop', blocks: [] }], anchors, reason);
      note = reason;
    }
    instances.push({
      instanceId: `${TOWN_MAP_ID}:prop_${p.id}`,
      defId,
      mapId: TOWN_MAP_ID,
      transform: { x: p.x, y: p.y, rotation: 0, scaleX: 1, scaleY: 1 },
      source: `townProps().${p.solid ? 'solid' : p.rx && p.ry ? 'rx·ry' : 'kind'}`,
      ...(note ? { note } : {}),
    });
  }

  // 48 号车库门：车库是室外场地（BUS_DEPOT_SEED），门洞在场地南边；实例原点取门槛，站位和门槛都从 gate 派生
  const gateOrigin = TOWN_DEPOT_GATE_THRESHOLD;
  const gateNote = 'door-opening: 车库门是室外车场的门洞（BUS_DEPOT_SEED.gate），进出由成对门户 town_to_bus_depot 处理，无几何阻挡';
  defs.add(
    TOWN_DEPOT_GATE_DEF_ID,
    'town.bus_depot.gate',
    [{ id: 'opening', mode: 'none', group: 'door', blocks: [] }],
    [
      { id: 'portal', kind: 'portal', point: { x: 0, y: 0 }, facing: 'up' },
      { id: 'approach', kind: 'approach', point: { x: TOWN_DEPOT_GATE_STAND.x - gateOrigin.x, y: TOWN_DEPOT_GATE_STAND.y - gateOrigin.y }, facing: 'up' },
    ],
    gateNote,
  );
  instances.push({
    instanceId: TOWN_DEPOT_GATE_INSTANCE_ID,
    defId: TOWN_DEPOT_GATE_DEF_ID,
    mapId: TOWN_MAP_ID,
    transform: { x: gateOrigin.x, y: gateOrigin.y, rotation: 0, scaleX: 1, scaleY: 1 },
    source: 'BUS_DEPOT_SEED.gate（mapRegistry 成对门户 town_to_bus_depot 的 approach / threshold 同源）',
    note: gateNote,
  });
  // 同一款景物的门前净空各不相同。全部实体落位后，按真实碰撞与玩家身位选站位。
  // 清单只生成一次。需要换站位时生成定义变体，保留同款其它实例的锚点。
  const byDef = new Map(defs.defs.map(def => [def.defId, def]));
  const solids = instances.flatMap(instance => {
    const def = byDef.get(instance.defId)!;
    return def.colliders.some(c => c.mode === 'solid') ? resolveEntityGeometry(def, instance).colliders : [];
  });
  for (const [index, candidates] of inspections) {
    const original = instances[index];
    const chosen = candidates.find(a => canOccupy(toWorldPoint(a.point, original.transform), PLAYER_FOOTPRINT, solids));
    if (chosen === candidates[0]) continue;
    const def = byDef.get(original.defId)!;
    const anchors = def.anchors.filter(a => a.id !== candidates[0].id);
    if (chosen) anchors.push(chosen);
    const defId = defs.add(def.defId, def.assetId, def.colliders, anchors, def.nonSolidReason);
    instances[index] = { ...original, defId };
  }
  return { defs: defs.defs, instances };
}

/** 小镇的实体几何注册表：scenes/town.ts 的碰撞上下文用这一份 */
export function buildTownEntityRegistry(): EntityGeometryRegistry {
  return registryFromManifest(townEntityBuild());
}
