/**
 * 57 号 M3（home+garden）：小屋 / 院子里所有实体 → 统一实体几何注册表（纯逻辑，零 DOM 依赖）。
 *
 * 只有一个方向：布局表（core/room.ts 的 BUILT_IN_HOME_FOOTPRINTS + GARDEN 像素几何）→ 这里的实体定义与实例 →
 * 40 单位布局格（homeStarterLayout.buildHomeNavGrid）、摆放校验（core/room.ts canPlace 读 homeBuiltInPlacementShapes）、
 * 家具接近点（homeStarterLayout.homeFurnitureApproach）、精确扫掠（RoomSimulation）全部从注册表来，不再各抄一份。
 *
 * - 内置固定设施：格位是摆放占地（placement）；碰撞体按真实落地形状——餐桌 / 左右餐椅用 worldEntityDefs 里校准过的
 *   dining_table / kitchen_chair 局部定义，实例只给世界变换，右椅为左椅的水平镜像；
 *   院子里的树干是圆、泳池是圆角池沿的八边形、许愿池是池盘的椭圆、长椅、花坛和两侧屋墙取落地轮廓；室内用品取 HOME_FIXED_BASES；
 * - 不阻挡行走的实体也登记，mode 是 none 并写明理由（墙面家具、门槛地垫、地毯、宠物垫、草坪灯）：审计分得出「说明过」和「忘了」，
 *   小屋里没有一件活跃实体是不在注册表里的；
 * - 自动门门叶是一个 collider，`disabledWhenStateKey: 'open'` 绑在门的开合状态上：关着挡人，开够就不再挡；
 *   它默认按「开」登记（门在拓扑上一直是可走的条件边，导航格从不把门叶栅格化进去），RoomSimulation 每帧把真实状态推给它；
 * - 前门和院子自动门登记 portal / approach 锚点（门口站位 + 门槛），59 号的门户审计在这里没有未绑定的端点；
 * - 已摆放家具：一件一个定义（home_furniture_<id>），碰撞体按底座轮廓，锚点按家具种类（座位 / 卧姿 / 四个方向的接近点），
 *   镜像（朝向 2 = scaleX -1）和地毯的四向旋转（facing 变体）都在定义里；实例变换只有 homeFurnitureInstance 这一份
 *   （core/scene/containerTransfer.ts 的 homeRoomGeometrySnapshot 用同一个函数，合并前后两份快照才对得上）；
 * - 57 号 §4-6：建的时候顺手记下「哪块设施 / 哪件家具 → 哪些实体」（homeOwnerInstanceIds）——
 *   小伙伴要去餐桌、床上附着时，按拥有者找到它的实体，走近它时授权放行。
 *
 * 依赖约束：core/room.ts 为了让 canPlace 读实体摆放占地会 import 这个模块，所以这里只依赖叶子模块 ./homeLayout（布局常量 / 格位表 /
 * 院子几何）、零依赖的 ./autoDoor（门线公式）和不回头读 room.ts 的模块；roomNav / entityNav / homeObjects 在模块顶层读 room.ts 的导出，不能从这里 import——
 * 需要它们的函数（40 格派生、家具接近点）放在 core/homeStarterLayout.ts。模块图无环。
 */
import type { FurnitureDef, PlacedFurniture } from '../../types';
import { TOILET } from '../../interaction/toilet';
import { BUILT_IN_HOME_FOOTPRINTS, HOME_TOILET, CELL, FURNITURE_BASES, GARDEN, HOME_FIXED_BASES, HOME_PROP_ORIGINS, WALL_ROWS, gardenWallCenterX, sizeOf, type BuiltInFootprint } from './homeLayout';
import type { Vec2 } from '../../home/roomNav';
import type {
  ColliderPart,
  EntityTransform,
  GeometryDef,
  GeometryInstance,
  GeometryShape,
  LocalAnchor,
  ResolvedAnchor,
  ResolvedWorldShape,
} from '../navigation/entityGeometry';
import { decodeFourWayRotation } from '../navigation/entityGeometry';
import { EntityGeometryRegistry } from '../entityRegistry';
import { doorLineX, type AutoDoorDef } from '../interaction/autoDoor';
import { groundBaseShape, WORLD_ENTITY_DEFS } from '../worldEntityDefs';
import { canOccupy, circleFootprint, sweepMove, type ActorFootprint } from '../navigation/collision';
import { PLAYER_FOOTPRINT } from '../movement/actorFootprints';

/** 小屋（含院子）在实体几何注册表里的地图 id */
export const HOME_MAP_ID = 'home';

/** 小屋实体阻挡的全部碰撞层：和布局格一样，玩家、NPC、宠物都不能穿过 */
export const HOME_ENTITY_BLOCKS: readonly string[] = ['player', 'npc', 'pet'];

/** 40 单位布局格里由校准定义接管的内置 id：它们的格位不再注册成矩形 */
const CALIBRATED_BUILT_IN_IDS: ReadonlySet<string> = new Set(['dining', 'kitchen_chair', 'kitchen_chair_right']);

/** 自动门门叶的实体（实例 id / 定义 id）：关着是一堵薄墙，开够以后 collider 停用 */
export const HOME_DOOR_LEAF_ID = 'home:garden_auto_door';
export const HOME_DOOR_LEAF_DEF_ID = 'home_garden_auto_door';
/** 门洞上方垂直接厨房后墙的后墙（y 120..140，x 垂直在门洞上沿的门线上）：和门叶一起封住旧门洞上半 */
export const HOME_DOOR_BACK_WALL_ID = 'home:garden_door_back_wall:0';
export const HOME_DOOR_BACK_WALL_DEF_ID = 'home_def_garden_door_back_wall';
/** 门叶实例 state 里绑 disabledWhenStateKey 的那个键：true = 门开够能过 */
export const HOME_DOOR_OPEN_STATE_KEY = 'open';
/** 门叶 collider 的 group：派生导航格时按它把门叶排除（门是条件边，拓扑上一直可走） */
export const HOME_DOOR_GROUP = 'door';

/**
 * 碰撞体不是格位矩形的内置设施 id（摆放仍按格位）：马桶瓷底座是 TOILET 底座矩形、餐桌 / 餐椅是校准定义、院子树干 / 泳池 / 许愿池 / 长椅取真实轮廓，
 * 院子自动门下面的隔墙（garden_door_wall）和玻璃门叶共用同一条斜门线的平行四边形生成函数（旧 40 格格位只留给摆放禁摆）。
 * 审计和测试按这张表区分「该等于格位矩形」和「该等于真实形状」。
 */
export const HOME_SHAPED_BUILT_IN_IDS: ReadonlySet<string> = new Set([
  ...Object.keys(HOME_FIXED_BASES),
  ...GARDEN.flowers.map(f => f.id),
  ...GARDEN.trees.map(t => t.id),
  'garden_pet_house',
  'dining',
  'kitchen_chair',
  'bath_toilet',
  'garden_door_wall',
  'garden_pool',
  'garden_wish_fountain',
  'garden_bench',
  'garden_swing',
]);

/** 一块世界坐标里的矩形占地（右下开区间） */
export interface HomeRectEntity {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** 内置格位（绝对列 / 地板行）→ 世界矩形。地板第 0 行的上沿在 WALL_ROWS * CELL，和 artTransform / cellsOf 同一个换算 */
export function homeBuiltInRect(fp: BuiltInFootprint): HomeRectEntity {
  return {
    id: fp.id,
    x: fp.minX * CELL,
    y: (fp.minY + WALL_ROWS) * CELL,
    width: (fp.maxX - fp.minX) * CELL,
    height: (fp.maxY - fp.minY) * CELL,
  };
}

/** 已摆放家具的占地格 → 世界矩形；墙面家具和地毯不阻挡行走，返回 null（和 buildNavGrid 是同一条判断） */
export function homeFurnitureRect(def: FurnitureDef, p: PlacedFurniture): HomeRectEntity | null {
  if (def.wall || def.layer === 'rug') return null;
  return homeFurnitureCellRect(def, p);
}

/** 已摆放家具（含墙面家具和地毯）的占地格 → 世界矩形：摆放占地、实体原点都从这里来 */
type FurniturePose = Pick<PlacedFurniture, 'x' | 'y' | 'rotation'> & Partial<Pick<PlacedFurniture, 'instanceId'>>;

export function homeFurnitureCellRect(def: FurnitureDef, p: FurniturePose): HomeRectEntity {
  const { w, h } = sizeOf(def, p.rotation);
  return {
    id: p.instanceId ?? def.id,
    x: p.x * CELL,
    y: (p.y + WALL_ROWS) * CELL,
    width: w * CELL,
    height: h * CELL,
  };
}

/** 要注册成矩形的内置设施：blocksNav 且不是墙面；餐桌和餐椅的格位由下面的校准实例接管 */
export function homeBlockingBuiltInRects(): HomeRectEntity[] {
  const out: HomeRectEntity[] = [];
  for (const fp of BUILT_IN_HOME_FOOTPRINTS) {
    if (fp.wall || !fp.blocksNav || CALIBRATED_BUILT_IN_IDS.has(fp.id)) continue;
    out.push(homeBuiltInRect(fp));
  }
  return out;
}

export const HOME_DINING_TABLE_ID = 'home_dining';

/**
 * 校准过的餐桌 / 餐椅实例。几何在 worldEntityDefs（dining_table 的桌腿矩形 72×24 在脚点上方 12，
 * kitchen_chair 的椅腿矩形 32×18 在脚点上方 9），这里只有世界变换；右椅水平镜像，坐姿朝向随定义解析成朝左。
 * builtinId 是它接管的那一个 40 格内置设施（表面、座位都按这个 id 找它）。
 */
const HOME_CALIBRATED: readonly { readonly builtinId: string; readonly owner?: string; readonly seatFor?: string; readonly instance: GeometryInstance }[] = [
  {
    builtinId: 'dining',
    instance: { instanceId: HOME_DINING_TABLE_ID, defId: 'dining_table', mapId: HOME_MAP_ID, transform: { ...identityAt(0, 0), ...HOME_PROP_ORIGINS.dining } },
  },
  {
    builtinId: 'kitchen_chair',
    seatFor: HOME_DINING_TABLE_ID,
    instance: { instanceId: 'home_chair_l', defId: 'kitchen_chair', mapId: HOME_MAP_ID, transform: { ...identityAt(0, 0), ...HOME_PROP_ORIGINS.kitchen_chair } },
  },
  {
    builtinId: 'kitchen_chair',
    owner: 'kitchen_chair_right',
    seatFor: HOME_DINING_TABLE_ID,
    instance: {
      instanceId: 'home_chair_r',
      defId: 'kitchen_chair',
      mapId: HOME_MAP_ID,
      transform: { ...HOME_PROP_ORIGINS.kitchen_chair_right, rotation: 0, scaleX: -1, scaleY: 1 },
    },
  },
];

export const HOME_CALIBRATED_INSTANCES: readonly GeometryInstance[] = HOME_CALIBRATED.map((c) => c.instance);

/** Only an explicitly linked chair can be used at this table. */
export function homeChairsFor(tableId: string) {
  return HOME_CALIBRATED.filter(c => c.seatFor === tableId).map(c => ({
    instanceId: c.instance.instanceId, owner: c.owner ?? c.builtinId,
  }));
}

/** 校准设施在画面上的脚点（renderers/roomScene.ts 画餐桌 / 餐椅时的 translate 从这里取，不再手抄世界坐标） */
export function homeCalibratedArtOrigin(instanceId: string) {
  const hit = HOME_CALIBRATED.find((c) => c.instance.instanceId === instanceId);
  return hit ? { ...hit.instance.transform, instanceId, owner: hit.owner ?? hit.builtinId } : null;
}

function identityAt(x: number, y: number): EntityTransform {
  return { x, y, rotation: 0, scaleX: 1, scaleY: 1 };
}

/**
 * 拥有者 → 它在注册表里的实体实例 id。挂在注册表上，buildHomeEntityRegistry 每建一次刷新一次：
 * 键是内置设施 id（dining、bedroom_bed、garden_pet_house……同一个 id 有几块就是几个实例，比如两间宠物小屋）
 * 或摆放家具的实例 id（它的实体实例 id 就是它自己）。
 */
const ownerInstances = new WeakMap<EntityGeometryRegistry, Map<string, string[]>>();
/** 这个注册表上由小屋登记过的全部实例 id（含门叶、none 的装饰）：重建成的时候只摘这些，别人经 runtime.geometry 登记的小物品不动 */
const ownedInstances = new WeakMap<EntityGeometryRegistry, string[]>();

/**
 * 57 号 §4-6：表面 / 窝 / 座位的拥有者 → 它在注册表里的实体实例 id（可以一个都没有）。
 * owner 用 SurfaceOwner 的写法：`builtin:<内置设施 id>`，或者摆放家具的实例 id；
 * 不阻挡行走的拥有者（墙上的窗、门槛）注册表里没有实体，返回空数组。
 */
export function homeOwnerInstanceIds(registry: EntityGeometryRegistry, owner: string): readonly string[] {
  const key = owner.startsWith('builtin:') ? owner.slice('builtin:'.length) : owner;
  return ownerInstances.get(registry)?.get(key) ?? [];
}

function noteOwner(map: Map<string, string[]>, owner: string, instanceId: string): void {
  const list = map.get(owner);
  if (list) list.push(instanceId);
  else map.set(owner, [instanceId]);
}

/** 已摆放家具共用的实体定义 id（同一种家具一个定义，尺寸随 FurnitureDef，实例只差世界变换） */
export function homeFurnitureDefId(furnitureId: string): string {
  return `${HOME_MAP_ID}_furniture_${furnitureId}`;
}

// ───────────────────── 已摆放家具：定义（占地 / 锚点 / 朝向变体）与唯一的实例变换 ─────────────────────

/** 家具接近点离占地边沿多远：正好落在相邻那一格的站立点上（cellToPixel 的 0.68 格），和 40 格时代的接近点同一位置 */
const APPROACH_IN_FRONT = CELL * 0.68;
const APPROACH_BEHIND = CELL - APPROACH_IN_FRONT;
const APPROACH_BESIDE = CELL * 0.5;

/**
 * 一件已摆放家具的实体定义：碰撞体按底座轮廓（地毯 / 墙面家具是 none 并写明理由），摆放保留格位尺寸，
 * 锚点按家具种类——能坐的有 seat（chairSeatSpec 的坐点：占地前沿往上 4），能睡的有 sleep（bedSleepSpec 的卧点：前沿往上 22），
 * 每件地面家具都有四个方向的接近点（正前 / 身后 / 左 / 右，走向它的人面向家具）。
 * 朝向变体：地毯四向旋转用 facing 变体给出互换宽高的摆放占地（odd 朝向宽高互换，和 sizeOf 一致）；
 * 其它家具的 2 号朝向是水平镜像（scaleX = -1，实例变换里带进去），左右接近点和 seat 的朝向随镜像翻转。
 */
export function homeFurnitureGeometryDef(def: FurnitureDef): GeometryDef {
  const w = def.w * CELL;
  const h = def.h * CELL;
  const defId = homeFurnitureDefId(def.id);
  if (def.layer === 'rug') {
    return {
      defId,
      assetId: def.assetId || `furn.${def.id}`,
      origin: 'ground-anchor',
      colliders: [{ id: 'footprint', mode: 'none', group: 'furniture', blocks: [] }],
      placement: [{ kind: 'rect', cx: 0, cy: 0, w, h }],
      // 地毯本身就能走上去：接近点就是它的中心
      anchors: [{ id: 'approach', kind: 'approach', point: { x: 0, y: 0 }, facing: 'up' }],
      depthOffset: 0,
      nonSolidReason: 'rug: 地毯平铺在地上，谁都能走上去（57 号 §3.2：地毯 / 地垫为 none）',
      variants: [
        { id: 'rotated_right', facing: 'right', placement: [{ kind: 'rect', cx: 0, cy: 0, w: h, h: w }] },
        { id: 'rotated_left', facing: 'left', placement: [{ kind: 'rect', cx: 0, cy: 0, w: h, h: w }] },
        { id: 'flat', facing: 'down', placement: [{ kind: 'rect', cx: 0, cy: 0, w, h }] },
      ],
    };
  }
  if (def.wall) {
    return {
      defId,
      assetId: def.assetId || `furn.${def.id}`,
      origin: 'ground-anchor',
      colliders: [{ id: 'footprint', mode: 'none', group: 'furniture', blocks: [] }],
      placement: [{ kind: 'rect', cx: 0, cy: 0, w, h }],
      // 挂在墙上：人站在它正下方的那一排地板上（第 0 行）抬头看它
      anchors: [{ id: 'approach', kind: 'approach', point: { x: 0, y: h / 2 + APPROACH_IN_FRONT }, facing: 'up' }],
      depthOffset: 0,
      nonSolidReason: 'wall-mounted: 挂在墙上，不占地面（57 号 §3.2：墙面相框 / 挂钟为 none）',
    };
  }
  const placement: GeometryShape = { kind: 'rect', cx: 0, cy: 0, w, h };
  const base = FURNITURE_BASES[def.id];
  const shape = base ? groundBaseShape(base, h / 2) : placement;
  const anchors: LocalAnchor[] = [
    { id: 'approach', kind: 'approach', point: { x: 0, y: h / 2 + APPROACH_IN_FRONT }, facing: 'up' },
    { id: 'approach_back', kind: 'approach', point: { x: 0, y: -h / 2 - APPROACH_BEHIND }, facing: 'down' },
    { id: 'approach_left', kind: 'approach', point: { x: -w / 2 - APPROACH_BESIDE, y: 0 }, facing: 'right' },
    { id: 'approach_right', kind: 'approach', point: { x: w / 2 + APPROACH_BESIDE, y: 0 }, facing: 'left' },
  ];
  if (def.interactive.includes('sit')) {
    anchors.push({ id: 'seat', kind: 'seat', point: { x: 0, y: h / 2 - 4 }, facing: 'down' });
  } else if (def.interactive.includes('sleep') || def.id === 'bed') {
    anchors.push({ id: 'sleep', kind: 'sleep', point: { x: 0, y: h / 2 - 22 }, facing: 'down' });
  }
  return {
    defId,
    assetId: def.assetId || `furn.${def.id}`,
    origin: 'ground-anchor',
    colliders: [{ id: 'footprint', mode: 'solid', shape, group: 'furniture', blocks: HOME_ENTITY_BLOCKS }],
    placement: [placement],
    anchors,
    depthOffset: h / 2,
  };
}

/**
 * 已摆放家具的实体实例（唯一的一份变换配方）：
 * - 原点 = 占地格的中心（和 artTransform 的「底边中心对齐占地底边」同一块地）；
 * - 普通家具的 2 号朝向是左右镜像（normalizeRotation），矩形左右对称，带进变换只是让实例变换和存档一致、锚点跟着翻；
 * - 地毯的四向旋转按 decodeFourWayRotation 折成角度，定义里的 facing 变体据此选互换宽高的摆放占地；
 * - 墙面家具、地毯也登记（mode none），所以这里对它们一样返回实例。
 * core/scene/containerTransfer.ts 的 homeRoomGeometrySnapshot 用的是这同一个函数：合并前后两份快照的差异就是注册表要做的事。
 */
export function homeFurnitureTransform(def: FurnitureDef, p: FurniturePose): EntityTransform {
  const rect = homeFurnitureCellRect(def, p);
  const rug = def.layer === 'rug';
  return {
    x: rect.x + rect.width / 2,
    y: rect.y + rect.height / 2,
    rotation: rug ? decodeFourWayRotation(p.rotation) : 0,
    scaleX: !rug && p.rotation === 2 ? -1 : 1,
    scaleY: 1,
  };
}

export function homeFurnitureInstance(def: FurnitureDef, p: PlacedFurniture): GeometryInstance {
  return {
    instanceId: p.instanceId,
    defId: homeFurnitureDefId(def.id),
    mapId: HOME_MAP_ID,
    transform: homeFurnitureTransform(def, p),
  };
}

/**
 * 布局签名：家具实例（位置、朝向、定义尺寸、是否墙面 / 地毯）或大宅开关变了才需要重建注册表。
 * syncRoom 每次整块重画都会被调用，用它可以做到「布局没变就什么都不重建」。
 */
export function homeEntityLayoutKey(
  defs: Map<string, FurnitureDef>,
  placed: readonly PlacedFurniture[],
  extendedHome: boolean,
): string {
  const parts: string[] = [extendedHome ? 'home:x' : 'home:l'];
  for (const p of placed) {
    const d = defs.get(p.furnitureId);
    parts.push(
      d
        ? `${p.instanceId}:${p.furnitureId}:${p.x}:${p.y}:${p.rotation}:${d.w}x${d.h}:${d.wall ? 1 : 0}:${d.layer === 'rug' ? 1 : 0}`
        : `${p.instanceId}:${p.furnitureId}:${p.x}:${p.y}:${p.rotation}:?`,
    );
  }
  return parts.join('|');
}

/**
 * 导航签名：注册表里这张图上会影响寻路的全部实例（id、定义、变换、物理位置）。
 * 门叶的开合状态不在里面：门在拓扑上一直是可走的条件边，它开也好关也好，导航格都不该重建。
 * 排序后再拼接：门叶 state 更新时在注册表里先删再加，登记顺序会变，签名须与登记顺序无关，避免初帧误重建。
 */
export function homeNavSignature(registry: EntityGeometryRegistry, mapId: string = HOME_MAP_ID): string {
  const parts: string[] = [];
  for (const i of registry.listInstances(mapId)) {
    const t = i.transform;
    parts.push(`${i.instanceId}:${i.defId}:${t.x},${t.y},${t.rotation},${t.scaleX},${t.scaleY}:${i.location ?? ''}`);
  }
  return parts.sort().join('|');
}

// ───────────────────── 内置设施：定义（锚点 / 真实形状） ─────────────────────

// 接近与姿态相对美术脚点定义。移动实例时，动作与碰撞一起移动，不依赖旧摆放格的中心。
const approach = (x: number, y: number, facing: LocalAnchor['facing'] = 'up'): LocalAnchor =>
  ({ id: 'approach', kind: 'approach', point: { x, y }, facing });

const BUILT_IN_LOCAL_ANCHORS: Readonly<Record<string, readonly LocalAnchor[]>> = {
  bath_sink: [approach(0, 40), { id: 'seat', kind: 'seat', point: { x: 0, y: 38 }, facing: 'up' }],
  bath_tub: [approach(0, 36), { id: 'seat', kind: 'seat', point: { x: 0, y: 0 }, facing: 'down' }],
  wardrobe: [approach(2, 38)],
  bedroom_nightstand: [approach(28, 6, 'left')],
  bedroom_bed: [approach(0, 30), { id: 'sleep', kind: 'sleep', point: { x: 0, y: -28 }, facing: 'down' }],
  mirror: [approach(-4, 38)],
  bedroom_toybox: [approach(-30, 12, 'right')],
  'front-door-threshold': [approach(0, 26), { id: 'portal', kind: 'portal', point: { x: 0, y: -14 }, facing: 'up' }],
  town_guide_book: [approach(40, 6, 'left')],
  fridge: [approach(56, 34, 'left')],
  stove: [approach(0, 38)],
};

const NON_SOLID_REASONS = {
  wall: 'wall-mounted: 壁挂或嵌墙，不占可走地面',
  threshold: 'threshold: 门槛地垫只拦摆放、不拦行走',
  lamp: 'thin-pole: 草坪灯只有一根细灯杆，不阻挡行走',
  mat: 'rug: 平铺地垫不阻挡行走',
  accessory: 'accessory: 随手小件不构成地面障碍',
} as const;

// 墙面陈设、平铺物件与小件也登记在同一注册表，点击与交互使用各自的实例。
const INDOOR_NON_SOLID = [
  { id: 'bath_towel', kind: 'wall', anchors: [approach(0, 28)] },
  { id: 'entryway_mat', kind: 'mat', anchors: [approach(0, 40)] },
  { id: 'entryway_umbrella_rack', kind: 'wall', anchors: [approach(-2, 83)] },
  { id: 'entryway_shoe_cabinet', kind: 'wall', anchors: [approach(0, 82)] },
  { id: 'entryway_bag_rack', kind: 'wall', anchors: [approach(0, 50)] },
  { id: 'piggy-bank', kind: 'accessory', anchors: [] },
  { id: 'star-phone', kind: 'accessory', anchors: [] },
] as const;

/** 圆角矩形（半径 r）的八边形：四个圆弧各用 45° 那一点切平，内接误差 r·(1 − cos22.5°) ≈ 0.076r */
export function roundedRectPolygon(
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
  r: number,
): { points: Vec2[]; cx: number; cy: number } {
  const c = r * (1 - Math.SQRT1_2);
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const world: Vec2[] = [
    { x: minX + c, y: minY },
    { x: maxX - c, y: minY },
    { x: maxX, y: minY + c },
    { x: maxX, y: maxY - c },
    { x: maxX - c, y: maxY },
    { x: minX + c, y: maxY },
    { x: minX, y: maxY - c },
    { x: minX, y: minY + c },
  ];
  return { points: world.map((p) => ({ x: p.x - cx, y: p.y - cy })), cx, cy };
}

/** 树干半径：树干画的是脚点上方 66、脚底宽 18 的梯形，落地占用按脚底半宽 */
const TREE_TRUNK_RADIUS = 9;

/** 自动门玻璃门叶的横向厚度（世界单位）：沿斜门线两侧各半 */
const DOOR_LEAF_THICKNESS = 2;

/**
 * 沿自动门斜门线的一条平行四边形（世界形状换算到实例局部坐标，原点 = origin）：
 * y ∈ [fromY, toY] 的每个高度以 doorLineX(door, y) 为中心、横向 ±halfWidth。
 * 门叶和门下的隔墙共用它：门叶下沿 (toY = door.y2) 与隔墙上沿 (fromY = door.y2) 落在同一条门线上，上下严丝合缝。
 */
function doorLineStripShape(
  door: Pick<AutoDoorDef, 'x' | 'y1' | 'y2' | 'slant'>,
  fromY: number,
  toY: number,
  halfWidth: number,
  origin: Vec2,
): GeometryShape {
  const xFrom = doorLineX(door, fromY);
  const xTo = doorLineX(door, toY);
  return {
    kind: 'polygon',
    points: [
      { x: xFrom - halfWidth - origin.x, y: fromY - origin.y },
      { x: xFrom + halfWidth - origin.x, y: fromY - origin.y },
      { x: xTo + halfWidth - origin.x, y: toY - origin.y },
      { x: xTo - halfWidth - origin.x, y: toY - origin.y },
    ],
  };
}

/**
 * 一块内置格位的实体定义（defId 固定是 home_def_<id>，实例 id home:<id>:<下标>，和格位矩形时代一致）：
 * - placement 一律是格位矩形：摆放占地和 40 格时代完全一样；
 * - colliders 按真实落地形状：格位矩形 / 校准定义（由 HOME_CALIBRATED 接管，这里不登记）/ 树干圆 / 泳池八边形 / 许愿池椭圆 / 长椅座面；
 * - 墙面、门槛、灯、垫子是 none 并写理由。
 */
function builtInDef(fp: BuiltInFootprint, index: number): { def: GeometryDef; origin: Vec2 } | null {
  const rect = homeBuiltInRect(fp);
  const defId = `${HOME_MAP_ID}_def_${fp.id}`;
  const assetId = `fixture_${fp.id}`;
  const placement: GeometryShape[] = [{ kind: 'rect', cx: 0, cy: 0, w: rect.width, h: rect.height }];
  let origin: Vec2 = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };

  if (fp.wall) {
    return {
      origin,
      def: {
        defId,
        assetId,
        origin: 'ground-anchor',
        colliders: [{ id: 'body', mode: 'none', group: 'fixture', blocks: [] }],
        placement,
        anchors: [],
        depthOffset: 0,
        nonSolidReason: NON_SOLID_REASONS.wall,
      },
    };
  }
  if (!fp.blocksNav) {
    const anchors = BUILT_IN_LOCAL_ANCHORS[fp.id] ?? [];
    return {
      origin,
      def: {
        defId,
        assetId,
        origin: 'ground-anchor',
        colliders: [{ id: 'body', mode: 'none', group: 'fixture', blocks: [] }],
        placement,
        anchors,
        depthOffset: 0,
        nonSolidReason: NON_SOLID_REASONS.threshold,
      },
    };
  }
  if (CALIBRATED_BUILT_IN_IDS.has(fp.id)) return null;

  // 原点移到美术脚点，摆放禁区仍按格位单独计算。局部底座与交互锚点一起随实例变换。
  let colliders: ColliderPart[] = [{ id: 'body', mode: 'solid', shape: { kind: 'rect', cx: 0, cy: 0, w: rect.width, h: rect.height }, group: 'fixture', blocks: HOME_ENTITY_BLOCKS }];
  let anchors: LocalAnchor[] = [...(BUILT_IN_LOCAL_ANCHORS[fp.id] ?? [])];
  const setBase = (at: Vec2, shape: GeometryShape) => {
    const dx = origin.x - at.x, dy = origin.y - at.y;
    origin = at;
    placement[0] = { kind: 'rect', cx: dx, cy: dy, w: rect.width, h: rect.height };
    colliders = [{ ...colliders[0], shape }];
  };
  if (Object.hasOwn(HOME_FIXED_BASES, fp.id)) {
    const id = fp.id as keyof typeof HOME_FIXED_BASES;
    setBase(HOME_PROP_ORIGINS[id], groundBaseShape(HOME_FIXED_BASES[id]));
  }
  switch (fp.id) {
    case 'bath_toilet': {
      const { floor, standY, seatY } = TOILET;
      setBase(HOME_TOILET, { kind: 'rect', cx: floor.x + floor.width / 2, cy: floor.y + floor.height / 2, w: floor.width, h: floor.height });
      anchors = [
        { id: 'approach', kind: 'approach', point: { x: 0, y: standY }, facing: 'up' },
        { id: 'seat', kind: 'seat', point: { x: 0, y: seatY }, facing: 'down' },
      ];
      break;
    }
    case 'garden_door_wall': {
      // 自动门下面的隔墙：沿斜门线 doorLineX(y) 居中、横向厚 GARDEN.partitionWidth（y=260 时 1251..1261，y=360 时 1271..1281），
      // 从门洞下沿 y2 紧接到底部 floorBottom；和门叶共用 doorLineStripShape，上下没有缝。
      // 旧 40 格 placement（第 31 列 y 240..360，仅用于禁摆）仍按旧格位矩形相对新原点重新居中
      const wallTop = GARDEN.door.y2;
      const wallBottom = GARDEN.floorBottom;
      origin = { x: doorLineX(GARDEN.door, (wallTop + wallBottom) / 2), y: (wallTop + wallBottom) / 2 };
      colliders = [
        {
          id: 'body',
          mode: 'solid',
          shape: doorLineStripShape(GARDEN.door, wallTop, wallBottom, GARDEN.partitionWidth / 2, origin),
          group: 'fixture',
          blocks: HOME_ENTITY_BLOCKS,
        },
      ];
      placement[0] = {
        kind: 'rect',
        cx: rect.x + rect.width / 2 - origin.x,
        cy: rect.y + rect.height / 2 - origin.y,
        w: rect.width,
        h: rect.height,
      };
      break;
    }
    case 'garden_pool': {
      // 池沿的石边（圆角 22）：人站在池子外面的草地上，走下去就进水了，所以整座池子是障碍；摆放占地仍是格位
      const pool = GARDEN.pool;
      const poly = roundedRectPolygon(pool.minX, pool.minY, pool.maxX, pool.maxY, 22);
      origin = { x: poly.cx, y: poly.cy };
      colliders = [{ id: 'basin', mode: 'solid', shape: { kind: 'polygon', points: poly.points }, group: 'fixture', blocks: HOME_ENTITY_BLOCKS }];
      const entry = GARDEN.poolEntry;
      anchors = [
        { id: 'approach', kind: 'approach', point: { x: entry.outside.x - origin.x, y: entry.outside.y - origin.y }, facing: 'up' },
        { id: 'water_entry', kind: 'surface', point: { x: entry.inside.x - origin.x, y: entry.inside.y - origin.y }, facing: 'up' },
      ];
      placement[0] = { kind: 'rect', cx: rect.x + rect.width / 2 - origin.x, cy: rect.y + rect.height / 2 - origin.y, w: rect.width, h: rect.height };
      break;
    }
    case 'garden_wish_fountain': {
      // 池盘（椭圆 rx 49 ry 17，中心在 GARDEN.fountain 中心下方 12）：柱子和顶上的水碗都立在池盘里；许愿从前面走近
      const f = GARDEN.fountain;
      origin = { x: f.center.x, y: f.center.y };
      colliders = [{ id: 'basin', mode: 'solid', shape: { kind: 'ellipse', cx: 0, cy: 12, rx: (f.maxX - f.minX) / 2 + 4, ry: 17 }, group: 'fixture', blocks: HOME_ENTITY_BLOCKS }];
      anchors = [{ id: 'approach', kind: 'approach', point: { x: f.approach.x - origin.x, y: f.approach.y - origin.y }, facing: 'up' }];
      placement[0] = { kind: 'rect', cx: rect.x + rect.width / 2 - origin.x, cy: rect.y + rect.height / 2 - origin.y, w: rect.width, h: rect.height };
      break;
    }
    case 'garden_bench': {
      // 长椅只在座面下方占地，靠背后的路可以走，正前方是花坛，从右前侧接近。
      const b = GARDEN.bench;
      origin = { x: (b.minX + b.maxX) / 2, y: 318 };
      colliders = [{ id: 'seat_body', mode: 'solid', shape: groundBaseShape({ width: b.maxX - b.minX, depth: 28 }), group: 'fixture', blocks: HOME_ENTITY_BLOCKS }];
      anchors = [
        { id: 'seat_1', kind: 'seat', point: { x: b.seats[0].x - origin.x, y: b.seats[0].y - origin.y }, facing: b.facing },
        { id: 'seat_2', kind: 'seat', point: { x: b.seats[1].x - origin.x, y: b.seats[1].y - origin.y }, facing: b.facing },
        { id: 'approach', kind: 'approach', point: { x: b.approach.x - origin.x, y: b.approach.y - origin.y }, facing: 'up' },
      ];
      placement[0] = { kind: 'rect', cx: rect.x + rect.width / 2 - origin.x, cy: rect.y + rect.height / 2 - origin.y, w: rect.width, h: rect.height };
      break;
    }
    case 'garden_swing': {
      // 秋千：木质 A 字架落地矩形 68×22，座面正朝南，前方 approach 站位留出足够摆幅空间
      const s = GARDEN.swing;
      origin = { x: s.x, y: s.y };
      colliders = [{ id: 'swing_frame', mode: 'solid', shape: groundBaseShape({ width: s.width, depth: s.depth }), group: 'fixture', blocks: HOME_ENTITY_BLOCKS }];
      anchors = [
        { id: 'seat', kind: 'seat', point: { x: s.seatX - origin.x, y: s.seatY - origin.y }, facing: s.facing },
        { id: 'approach', kind: 'approach', point: { x: s.approach.x - origin.x, y: s.approach.y - origin.y }, facing: 'up' },
      ];
      placement[0] = { kind: 'rect', cx: rect.x + rect.width / 2 - origin.x, cy: rect.y + rect.height / 2 - origin.y, w: rect.width, h: rect.height };
      break;
    }
    default: {
      const flower = GARDEN.flowers.find(f => f.id === fp.id);
      if (flower) {
        const { minX, minY, maxX, maxY } = flower;
        setBase({ x: (minX + maxX) / 2, y: maxY }, groundBaseShape({ width: maxX - minX, depth: maxY - minY, shape: 'bevel' }));
        break;
      }
      if (fp.id.startsWith('garden_tree_')) {
        // 树干是脚点上的一个圆，树冠只遮挡不挡路；格位是它所在的那一格，点它时主角站到树下的空地上
        const tree = GARDEN.trees.find((t) => t.id === fp.id);
        if (!tree) break;
        origin = { x: tree.x, y: tree.y };
        colliders = [{ id: 'trunk', mode: 'solid', shape: { kind: 'circle', cx: 0, cy: 0, r: TREE_TRUNK_RADIUS }, group: 'fixture', blocks: HOME_ENTITY_BLOCKS }];
        anchors = [{ id: 'approach', kind: 'approach', point: { x: tree.stand.x - tree.x, y: tree.stand.y - tree.y }, facing: tree.stand.y < tree.y ? 'down' : 'up' }];
        placement[0] = { kind: 'rect', cx: rect.x + rect.width / 2 - origin.x, cy: rect.y + rect.height / 2 - origin.y, w: rect.width, h: rect.height };
        break;
      }
      // 宠物小屋：门洞（两块屋身中间那一列）是走进去的入口，屋里的落点是附着面；都记在第一块屋身上
      if (fp.id === 'garden_pet_house') {
        const ph = GARDEN.petHouse;
        const width = (ph.maxX - ph.minX) / 2 - ph.doorRadius;
        const x = index === 0 ? ph.minX + width / 2 : ph.maxX - width / 2;
        setBase({ x, y: ph.frontY }, groundBaseShape({ width, depth: ph.frontY - GARDEN.floorTop }));
        if (index !== 0) break;
        anchors = [
          { id: 'approach', kind: 'approach', point: { x: ph.door.x - origin.x, y: 250 - origin.y }, facing: 'up' },
          { id: 'inside', kind: 'surface', point: { x: ph.inside.x - origin.x, y: ph.inside.y - origin.y }, facing: 'up' },
        ];
      }
    }
  }
  return {
    origin,
    def: { defId, assetId, origin: 'ground-anchor', colliders, placement, anchors, depthOffset: 0 },
  };
}

/** 院子里不占格位的装饰（草坪灯、宠物垫）：灯杆不挡路、垫子能趴，都是 none */
const GARDEN_NON_SOLID: readonly { readonly kind: 'lamp' | 'mat'; readonly ids: () => string[]; readonly at: (id: string) => Vec2 | null }[] = [
  { kind: 'lamp', ids: () => GARDEN.lamps.map((l) => l.id), at: (id) => GARDEN.lamps.find((l) => l.id === id) ?? null },
  { kind: 'mat', ids: () => GARDEN.mats.map((_, i) => `garden_mat_${i + 1}`), at: (id) => GARDEN.mats[Number(id.slice('garden_mat_'.length)) - 1] ?? null },
];

/**
 * 自动门门叶的定义：沿斜门线（GARDEN.door.slant = 0.2）的一堵 2 厚、120 高薄墙，state.open 为真时停用（disabledWhenStateKey）；
 * 门口两侧站位 + 门槛是门户锚点。局部碰撞体和门下隔墙共用 doorLineStripShape（y 140..260 以 doorLineX 为中心 ±1u），
 * 由实例的世界变换（原点 = 门洞正中 (1244,200)）放进注册表；两侧等待锚点由 GARDEN.door 的 y=200 门线派生（1228 / 1260）。
 */
export function homeDoorLeafDef(): GeometryDef {
  const door = GARDEN.door;
  const midY = (door.y1 + door.y2) / 2;
  return {
    defId: HOME_DOOR_LEAF_DEF_ID,
    assetId: 'garden_auto_door',
    origin: 'ground-anchor',
    colliders: [
      {
        id: 'leaf',
        mode: 'solid',
        shape: doorLineStripShape(door, door.y1, door.y2, DOOR_LEAF_THICKNESS / 2, { x: door.x, y: midY }),
        group: HOME_DOOR_GROUP,
        blocks: HOME_ENTITY_BLOCKS,
        disabledWhenStateKey: HOME_DOOR_OPEN_STATE_KEY,
      },
    ],
    placement: [],
    anchors: [
      { id: 'approach', kind: 'approach', point: { x: door.indoorWaitX - door.x, y: 200 - midY }, facing: 'right' },
      { id: 'approach_outdoor', kind: 'approach', point: { x: door.outdoorWaitX - door.x, y: 200 - midY }, facing: 'left' },
      { id: 'portal', kind: 'portal', point: { x: 0, y: 0 }, facing: 'right' },
    ],
    depthOffset: 0,
  };
}

/** 门叶实例：原点在门洞正中，默认按「开」登记（导航格从不把门叶算进去，见文件头） */
export function homeDoorLeafInstance(open = true): GeometryInstance {
  const door = GARDEN.door;
  return {
    instanceId: HOME_DOOR_LEAF_ID,
    defId: HOME_DOOR_LEAF_DEF_ID,
    mapId: HOME_MAP_ID,
    transform: { x: door.x, y: (door.y1 + door.y2) / 2, rotation: 0, scaleX: 1, scaleY: 1 },
    state: { [HOME_DOOR_OPEN_STATE_KEY]: open },
  };
}

/**
 * 院门后墙（门洞上沿 y1=140 到地板顶 floorTop=120 的垂直段，中心 x = gardenWallCenterX(y1) = 1232）：
 * 门洞下移后旧门洞上半 y 120..140 不能再穿行，这一段后墙按实体登记为实心碰撞（人、NPC、宠物都不能过），
 * 和厨房后墙右沿、门叶上沿 y1 在同一位置无缝接上；旧 40 格禁摆仍由花园门走廊（HOME_KEEP_CLEAR）负责。
 */
export function homeDoorBackWallDef(): GeometryDef {
  const door = GARDEN.door;
  const top = GARDEN.floorTop;
  const bottom = door.y1;
  return {
    defId: HOME_DOOR_BACK_WALL_DEF_ID,
    assetId: 'fixture_garden_door_back_wall',
    origin: 'ground-anchor',
    colliders: [
      {
        id: 'body',
        mode: 'solid',
        shape: { kind: 'rect', cx: 0, cy: 0, w: GARDEN.partitionWidth, h: bottom - top },
        group: 'fixture',
        blocks: HOME_ENTITY_BLOCKS,
      },
    ],
    placement: [],
    anchors: [],
    depthOffset: 0,
  };
}

/** 院门后墙实例：原点在这段后墙正中 (1232, 130) */
export function homeDoorBackWallInstance(): GeometryInstance {
  const door = GARDEN.door;
  return {
    instanceId: HOME_DOOR_BACK_WALL_ID,
    defId: HOME_DOOR_BACK_WALL_DEF_ID,
    mapId: HOME_MAP_ID,
    transform: identityAt(gardenWallCenterX(door.y1), (GARDEN.floorTop + door.y1) / 2),
  };
}

/**
 * 建小屋的实体几何注册表：大宅的全部内置设施（阻挡的、none 的）、门叶、全部已摆放家具（含地毯 / 墙面家具）都在里面。
 * 传入 registry 可以复用一个已有定义的注册表（SceneRuntime 的 runtime.geometry.registry）——重建成的时候只摘掉自己上一次
 * 登记的实例，别人（小物品位置同步）经 runtime.geometry 登记在同一张图上的实例不动；不传就新建一个。
 */
export function buildHomeEntityRegistry(input: {
  readonly defs: Map<string, FurnitureDef>;
  readonly placed: readonly PlacedFurniture[];
  readonly extendedHome: boolean;
  readonly registry?: EntityGeometryRegistry;
}): EntityGeometryRegistry {
  const registry = input.registry ?? new EntityGeometryRegistry();
  for (const def of WORLD_ENTITY_DEFS) registry.registerDefinition(def);
  for (const id of ownedInstances.get(registry) ?? []) registry.removeInstance(id);
  const owned: string[] = [];
  const own = (instance: GeometryInstance): string => {
    registry.registerInstance(instance);
    owned.push(instance.instanceId);
    return instance.instanceId;
  };
  const owners = new Map<string, string[]>();
  ownerInstances.set(registry, owners);
  ownedInstances.set(registry, owned);

  if (input.extendedHome) {
    // 格位矩形 / 真实形状的内置设施（餐桌 / 餐椅的格位由 HOME_CALIBRATED 接管，这里跳过）
    for (const fp of BUILT_IN_HOME_FOOTPRINTS) {
      const sameId = BUILT_IN_HOME_FOOTPRINTS.filter((it) => it.id === fp.id);
      const index = sameId.indexOf(fp);
      const built = builtInDef(fp, index);
      if (!built) continue;
      registry.registerDefinition(built.def);
      own({ instanceId: `${HOME_MAP_ID}:${fp.id}:${index}`, defId: built.def.defId, mapId: HOME_MAP_ID, transform: { ...identityAt(built.origin.x, built.origin.y) } });
      noteOwner(owners, fp.id, `${HOME_MAP_ID}:${fp.id}:${index}`);
    }
    for (const { builtinId, owner, instance } of HOME_CALIBRATED) {
      own(instance);
      noteOwner(owners, builtinId, instance.instanceId);
      if (owner) noteOwner(owners, owner, instance.instanceId);
    }
    noteOwner(owners, 'front-door', 'home:front-door-threshold:0');
    // 院子里的灯和垫子：不在格位表里，也是画面上能点的东西，照样登记成 none
    for (const group of GARDEN_NON_SOLID) {
      const defId = `${HOME_MAP_ID}_def_${group.kind === 'lamp' ? 'garden_lamp' : 'garden_mat'}`;
      registry.registerDefinition({
        defId,
        assetId: `fixture_${group.kind}`,
        origin: 'ground-anchor',
        colliders: [{ id: 'body', mode: 'none', group: 'deco', blocks: [] }],
        placement: [],
        anchors: [],
        depthOffset: 0,
        nonSolidReason: NON_SOLID_REASONS[group.kind],
      });
      for (const id of group.ids()) {
        const at = group.at(id);
        if (!at) continue;
        own({ instanceId: `${HOME_MAP_ID}:${id}:0`, defId, mapId: HOME_MAP_ID, transform: identityAt(at.x, at.y) });
        noteOwner(owners, id, `${HOME_MAP_ID}:${id}:0`);
      }
    }
    for (const { id, kind, anchors } of INDOOR_NON_SOLID) {
      const defId = `${HOME_MAP_ID}_def_${id}`;
      const at = HOME_PROP_ORIGINS[id];
      registry.registerDefinition({
        defId, assetId: `fixture_${id}`, origin: 'ground-anchor',
        colliders: [{ id: 'body', mode: 'none', group: 'deco', blocks: [] }],
        placement: [], anchors, depthOffset: 0, nonSolidReason: NON_SOLID_REASONS[kind],
      });
      const instanceId = own({ instanceId: `${HOME_MAP_ID}:${id}:0`, defId, mapId: HOME_MAP_ID, transform: identityAt(at.x, at.y) });
      noteOwner(owners, id, instanceId);
    }
    // 自动门门叶（默认开着：真正的开合状态由 RoomSimulation 每帧推进来）与门洞上方垂直接厨房后墙的后墙碰撞
    registry.registerDefinition(homeDoorLeafDef());
    own(homeDoorLeafInstance(true));
    noteOwner(owners, 'garden_auto_door', HOME_DOOR_LEAF_ID);
    registry.registerDefinition(homeDoorBackWallDef());
    own(homeDoorBackWallInstance());
    noteOwner(owners, 'garden_door_back_wall', HOME_DOOR_BACK_WALL_ID);
  }

  const registeredDefs = new Set<string>();
  const registeredInstances = new Set<string>();
  for (const p of input.placed) {
    const def = input.defs.get(p.furnitureId);
    if (!def) continue;
    const defId = homeFurnitureDefId(def.id);
    if (!registeredDefs.has(defId)) {
      registry.registerDefinition(homeFurnitureGeometryDef(def));
      registeredDefs.add(defId);
    }
    const instance = homeFurnitureInstance(def, p);
    // 存档里同一个实例 id 出现两次是数据错误（validateHomeStarterLayout 会报）：以最后一次为准，不让注册表抛错
    if (registeredInstances.has(instance.instanceId)) registry.updateInstance(instance);
    else {
      own(instance);
      registeredInstances.add(instance.instanceId);
      noteOwner(owners, p.instanceId, p.instanceId);
    }
  }
  return registry;
}

// ───────────────────── 摆放校验读注册表：内置设施的摆放占地 ─────────────────────

/** 一块内置设施在摆放校验里的样子：世界坐标的摆放占地；wall = 挂在墙上（只管墙面物品），solid = 实心（地毯也不能盖上去） */
export interface HomeBuiltInPlacement {
  readonly id: string;
  readonly wall: boolean;
  readonly solid: boolean;
  readonly shapes: readonly ResolvedWorldShape[];
}

let builtInPlacements: HomeBuiltInPlacement[] | null = null;
let builtInRegistry: EntityGeometryRegistry | null = null;

/** 只含内置设施（不含已摆放家具）的小屋注册表：摆放校验、锚点核对用的那一份，建一次缓存 */
export function homeBuiltInRegistry(): EntityGeometryRegistry {
  if (!builtInRegistry) builtInRegistry = buildHomeEntityRegistry({ defs: new Map(), placed: [], extendedHome: true });
  return builtInRegistry;
}

/**
 * 全部内置设施的摆放占地（从注册表解析好的世界形状）：core/room.ts 的 canPlace 用它代替逐格查 BUILT_IN_HOME_FOOTPRINTS——
 * 格位矩形设施的占地和以前一模一样，校准过的餐桌 / 餐椅按真实占地（122×46 / 32×18）算。
 * 门叶、灯、垫子没有摆放占地（门洞本来就能走，灯下垫上本来就能摆）。
 */
export function homeBuiltInPlacementShapes(): readonly HomeBuiltInPlacement[] {
  if (builtInPlacements) return builtInPlacements;
  const registry = homeBuiltInRegistry();
  const out: HomeBuiltInPlacement[] = [];
  for (const fp of BUILT_IN_HOME_FOOTPRINTS) {
    const index = BUILT_IN_HOME_FOOTPRINTS.filter(it => it.id === fp.id).indexOf(fp);
    const resolved = registry.getResolved(`${HOME_MAP_ID}:${fp.id}:${index}`);
    if (!resolved?.placement.length) continue;
    out.push({ id: fp.id, wall: Boolean(fp.wall), solid: fp.blocksNav, shapes: resolved.placement });
  }
  // 校准过的餐桌 / 餐椅：摆放占地是定义里的 122×46 / 32×18（比桌腿 / 椅腿大一圈），实心、在地面上
  for (const { builtinId, instance } of HOME_CALIBRATED) {
    const resolved = registry.getResolved(instance.instanceId);
    if (resolved && resolved.placement.length > 0) out.push({ id: builtinId, wall: false, solid: true, shapes: resolved.placement });
  }
  builtInPlacements = out;
  return out;
}

/** 清掉缓存（测试用） */
export function resetHomeBuiltInCache(): void {
  builtInPlacements = null;
  builtInRegistry = null;
}

/** 某个内置设施（或摆放家具实例）在注册表里解析好的锚点，按 id 取；没有这个实例 / 锚点 = null */
export function homeAnchorOf(registry: EntityGeometryRegistry, instanceId: string, anchorId: string): ResolvedAnchor | null {
  return registry.getResolved(instanceId)?.anchors.find((a) => a.id === anchorId) ?? null;
}

// ───────────────────── 落点合法化：最近且可达的合法脚点 ─────────────────────

/** 一次落点合法化的诊断（57 号 §4.4「记录诊断，不闪现穿墙」） */
export interface FootpointDiagnosis {
  readonly actorId: string;
  /** 为什么要挪：压着哪些实体 */
  readonly hitInstanceIds: readonly string[];
  readonly from: Vec2;
  readonly to: Vec2;
  /** 挪过的距离（0 = 本来就合法） */
  readonly moved: number;
  /** 挪到的点和参考点在同一片可走区域（同一连通分量、同一个区） */
  readonly reachable: boolean;
  /** 找不到既合法又可达的点，退到了最近的合法点 / 已校验的出生点 */
  readonly fallback: boolean;
  readonly reason: 'initial' | 'scene_change' | 'save_load' | 'furniture_moved' | 'pose';
}

export interface ReachableFootpointInput {
  readonly registry: EntityGeometryRegistry;
  readonly mapId: string;
  readonly pt: Vec2;
  readonly footprint: ActorFootprint;
  readonly actorId: string;
  readonly reason: FootpointDiagnosis['reason'];
  /** 一个点算不算「和原来在同一片可走区域」：由场景按导航细格的连通分量 + 分区回答；不给 = 只按几何远近 */
  readonly sameRegion?: (pt: Vec2) => boolean;
  /** 一个点在地板范围里的最终落点（clampFloorPoint）；不给 = 原样 */
  readonly clamp?: (pt: Vec2) => Vec2;
  /** 周围找不到合法点时的已校验出生点（HOME_ENTRY_ARRIVAL / 旧客厅起点） */
  readonly spawn?: Vec2;
  readonly maxRadius?: number;
  readonly step?: number;
}

/**
 * 57 号 §4.4 / M2-4：一个角色的脚点必须合法（地板里、不压实体）。不合法时按「可达优先」找最近的合法点：
 * 1. 螺旋搜索（step 一圈、最远 maxRadius）按几何远近出候选，第一个既合法又和原来同一片可走区域（sameRegion）的点胜出；
 * 2. 搜索范围内没有可达的合法点：退到最近的合法点（fallback，记录诊断）；
 * 3. 连合法点都没有：退到已校验的出生点（它也必须合法，否则原样返回并如实记录）。
 * 纯查询：不写角色坐标，由场景层落位；诊断给测试和调试图层读。
 */
export function resolveReachableFootpoint(input: ReachableFootpointInput): FootpointDiagnosis {
  const { registry, mapId, footprint } = input;
  const maxRadius = input.maxRadius ?? 120;
  const step = input.step ?? 4;
  const clamp = input.clamp ?? ((pt: Vec2) => pt);
  const at = clamp(input.pt);
  const colliders = registry.queryMapColliders(mapId);
  const hitInstanceIds = colliders.filter((c) => !canOccupy(at, footprint, [c])).map((c) => c.instanceId);
  const done = (to: Vec2, reachable: boolean, fallback: boolean): FootpointDiagnosis => ({
    actorId: input.actorId,
    hitInstanceIds,
    from: { x: input.pt.x, y: input.pt.y },
    to: { x: to.x, y: to.y },
    moved: Math.hypot(to.x - input.pt.x, to.y - input.pt.y),
    reachable,
    fallback,
    reason: input.reason,
  });
  if (hitInstanceIds.length === 0) return done(at, true, false);

  let nearest: Vec2 | null = null;
  for (let radius = step; radius <= maxRadius; radius += step) {
    const samples = Math.max(8, Math.round((2 * Math.PI * radius) / step));
    for (let i = 0; i < samples; i++) {
      const a = (i / samples) * Math.PI * 2;
      const raw = { x: at.x + Math.cos(a) * radius, y: at.y + Math.sin(a) * radius };
      const cand = clamp(raw);
      if (!canOccupy(cand, footprint, colliders)) continue;
      if (input.sameRegion?.(cand) ?? true) return done(cand, true, false);
      nearest ??= cand;
    }
  }
  if (nearest) return done(nearest, false, true);
  if (input.spawn) {
    const spawn = clamp(input.spawn);
    if (canOccupy(spawn, footprint, colliders)) return done(spawn, false, true);
  }
  return done(at, false, true);
}

// ───────────────────── 扔出去的球：对着实体碰撞体弹一下 ─────────────────────

/** 球的脚下半径（画面上的皮球约 10 宽） */
export const BALL_FOOTPRINT: ActorFootprint = circleFootprint(5, 'pet');

export interface BallFlightPlan {
  /** 依次经过的落点：起点 → 第一次接触点（有的话）→ 最终落点 */
  readonly points: Vec2[];
  /** 碰到了哪些实体 */
  readonly hitInstanceIds: readonly string[];
}

/**
 * 扔球（57 号 T04「拖拽与宠物 / 球」）：球从 from 飞向 to，对着注册表的碰撞体扫掠；碰到实体就在接触点按法线反弹一次
 * （余下的路程打六折），最终落点一定不压实体、在地板范围里。没碰到就是一条直线到 to。
 * 纯函数：画面层（roomEditor 的抛物线）按 points 一段一段画。
 */
export function planBallFlight(
  registry: EntityGeometryRegistry,
  mapId: string,
  from: Vec2,
  to: Vec2,
  clamp: (pt: Vec2) => Vec2 = (pt) => pt,
): BallFlightPlan {
  const colliders = registry.queryMapColliders(mapId);
  const start = clamp(from);
  const delta = { x: to.x - start.x, y: to.y - start.y };
  const first = sweepMove(start, delta, BALL_FOOTPRINT, colliders);
  if (!first.blocked || !first.normal) return { points: [start, clamp(to)], hitInstanceIds: [] };
  const hit = clamp(first.pos);
  const rest = { x: to.x - first.pos.x, y: to.y - first.pos.y };
  const n = first.normal;
  // 反射：v' = v − 2 (v·n) n，再打六折
  const dot = rest.x * n.x + rest.y * n.y;
  const bounced = { x: (rest.x - 2 * dot * n.x) * 0.6, y: (rest.y - 2 * dot * n.y) * 0.6 };
  const second = sweepMove(first.pos, bounced, BALL_FOOTPRINT, colliders);
  return {
    points: [start, hit, clamp(second.pos)],
    hitInstanceIds: [...first.hitInstanceIds, ...second.hitInstanceIds],
  };
}

/**
 * 40 单位布局格按它膨胀：人形身位（11）。粗格主要给小伙伴规划用，但按最大的身位膨胀，粗格说能走的格子
 * 人和小伙伴都真的能站在它的站立点上（homeStarterLayout.buildHomeNavGrid）
 */
export const HOME_COARSE_GRID_FOOTPRINT: ActorFootprint = PLAYER_FOOTPRINT;
