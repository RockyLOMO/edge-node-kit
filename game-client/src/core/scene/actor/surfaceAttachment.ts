/**
 * 49 号 §6：公共表面附着——哪些家具的哪一面能趴 / 坐 / 站 / 游，从哪儿上、往哪儿下、谁占着。
 *
 * - SurfaceDef 只描述「表面」这一层，由真实家具几何推导，不另建地图、不改碰撞：
 *   摆放的家具按实例格位 + 画的大小（surfaceAnchor = 画面局部比例 × artW / artH），内置设施按 BUILT_IN_HOME_FOOTPRINTS；
 * - surfaceAnchor 是脚底踩在表面上的那个点，height 只是贴面的小修正（把宠物稍微抬离面）；
 *   地面寻路、碰撞、脚印都不受影响：附着期间不做地面寻路，下来时落到 exitAnchors 里的合法地面；
 * - 上去 / 下来用的点都从真实边缘外的合法地面上取（离边缘 16 / 24 单位），一个都取不到的表面不登记；
 * - 占用走现有的 OccupancyManager：玩家的床 / 浴缸 / 座位和动物的表面是同一份 slot 真相（主角优先级 3，动物自主行为 1）；
 *   主人要用一个面时动物先安全下来（othersOn 问出是谁），不是拒绝主人；
 * - 50 号的院子泳池 / 宠物屋 / 避雨点按同一份契约登记，这里只放小屋里确实存在的。
 * - 57 号 R5：小物品放在家具面 / 放进箱子 / 挂上挂架也是受控附着，记在同一本 SurfaceBoard 里（占用人 item:<instanceId>）；
 *   坐 / 躺 / 游 / 挂包都走「预约 → 占用 → 释放」这一套，不另建第二套附着。对 petAi.ts 和各场景的公开 API 不变，只增不改。
 */
import type { FurnitureDef, PetKind, PlacedFurniture } from '../../types';
import { BUILT_IN_HOME_FOOTPRINTS, CELL, GARDEN, GARDEN_MIN_COL, LIVING_WINDOW, WALL_ROWS, sizeOf } from '../../home/room';
import { isPixelWalkable, type NavGrid, type Vec2 } from '../../home/roomNav';
import { objectRefKey, toSceneEntityRef, type AnchorSpec } from '../../interaction/object';
import { OccupancyManager, occupancySlotKey, type OccupancyPriority, type OccupancyStatus } from '../navigation/spatialAnchors';
import type { SceneEntityRef } from '../contracts';

export type SurfaceKind = 'ground' | 'perch' | 'rest' | 'water' | 'shelter';

/** 表面拥有者：`builtin:<内置设施 id>` 或摆放家具的实例 id */
export type SurfaceOwner = string;

export interface SurfaceDef {
  readonly id: string;
  readonly owner: SurfaceOwner;
  readonly ownerRef: SceneEntityRef;
  /** 拥有者的英文名（提示用） */
  readonly label: string;
  readonly kind: SurfaceKind;
  /** 附着后脚底踩的点（世界单位） */
  readonly surfaceAnchor: Vec2;
  /** 画面上再抬多少（世界单位），把宠物稍微抬离面；地上的点（门旁、床边）为 0 */
  readonly height: number;
  /** 上去之前站的合法地面，按「正前方 → 两侧 → 后方」排 */
  readonly approachAnchors: readonly Vec2[];
  /** 下来时落的合法地面，同上 */
  readonly exitAnchors: readonly Vec2[];
  /** 画面排序：附着时按它排，才画在家具上面 */
  readonly sortY: number;
  readonly capacity: number;
  readonly species: readonly PetKind[];
  /** 上 / 下各用多久（毫秒）：跳跃、攀爬、入水都是一段真实的过渡，不是瞬移 */
  readonly mountMs: number;
  readonly dismountMs: number;
  /** 常常有水的面（院子的人工泳池）：不看 waterOn，随时能下水 */
  readonly alwaysWet?: boolean;
  /** 50 号 §6.1：在户外的表面（院子泳池 / 垫子 / 宠物屋 / 树）；雨雪或夜间家宠不选它 */
  readonly outdoor?: boolean;
}

/** 这一刻的可用条件：主人在用的、有水的、被挡住的（都按拥有者算） */
export interface SurfaceContext {
  readonly playerUsing?: readonly string[];
  readonly waterOn?: readonly string[];
  readonly blocked?: readonly string[];
}

/** 一次附着的阶段：走过去 → 上去 → 待着 → 下来 → 回到地面 */
export type SurfacePhase = 'approach' | 'mount' | 'attached' | 'dismount';

export interface Rect {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

const ALL: readonly PetKind[] = ['cat', 'dog', 'rabbit', 'duck'];
const CAT: readonly PetKind[] = ['cat'];
const DUCK: readonly PetKind[] = ['duck'];
const RABBIT: readonly PetKind[] = ['rabbit'];
const DOG: readonly PetKind[] = ['dog'];
/** 内置设施在 home 场景里的引用 */
const HOME: SceneEntityRef['kind'] = 'builtin';
const HOME_SCENE = 'home';

const round1 = (v: number): number => Math.round(v * 10) / 10;

/** 家具格位占的地板矩形（像素） */
export function rectOfCells(col: number, row: number, w: number, h: number): Rect {
  return { minX: col * CELL, minY: (row + WALL_ROWS) * CELL, maxX: (col + w) * CELL, maxY: (row + h + WALL_ROWS) * CELL };
}

/**
 * 一块实心家具四周边缘外的合法地面（离边缘 16 / 24 单位各一圈，每 16 单位取一个点），正前方优先。
 * 逐像素验证可走：贴着墙、被别的家具围住的一侧取不到点，就只剩其它几侧。
 */
export function edgeAnchors(rect: Rect, nav: NavGrid, max = 12): Vec2[] {
  const out: Vec2[] = [];
  const seen = new Set<string>();
  const add = (pt: Vec2): void => {
    const key = `${Math.round(pt.x)},${Math.round(pt.y)}`;
    if (seen.has(key) || !isPixelWalkable(nav, pt.x, pt.y)) return;
    seen.add(key);
    out.push({ x: round1(pt.x), y: round1(pt.y) });
  };
  /** fixed = 'y'：沿 x 方向的一条横线；fixed = 'x'：沿 y 方向的一条竖线 */
  const line = (fixed: 'x' | 'y', at: number, from: number, to: number): void => {
    const lo = from + 12;
    const hi = to - 12;
    const mid = (lo + hi) / 2;
    if (hi < lo) return add(fixed === 'y' ? { x: mid, y: at } : { x: at, y: mid });
    for (let v = lo; v <= hi + 0.01; v += 16) add(fixed === 'y' ? { x: v, y: at } : { x: at, y: v });
  };
  for (const d of [16, 24]) {
    line('y', rect.maxY + d, rect.minX, rect.maxX);
    line('x', rect.minX - d, rect.minY, rect.maxY);
    line('x', rect.maxX + d, rect.minY, rect.maxY);
    line('y', rect.minY - d, rect.minX, rect.maxX);
  }
  return out.slice(0, max);
}

/** 一块空地：不行就往两侧和下方各挪一点找最近的合法地面 */
export function nearestWalkable(pt: Vec2, nav: NavGrid): Vec2 | null {
  if (isPixelWalkable(nav, pt.x, pt.y)) return { x: round1(pt.x), y: round1(pt.y) };
  for (const [dx, dy] of [
    [16, 0],
    [-16, 0],
    [0, 16],
    [32, 0],
    [-32, 0],
    [0, 32],
  ] as const) {
    if (isPixelWalkable(nav, pt.x + dx, pt.y + dy)) return { x: round1(pt.x + dx), y: round1(pt.y + dy) };
  }
  return null;
}

interface SurfaceSeed {
  readonly slot: string;
  readonly label: string;
  readonly kind: SurfaceKind;
  /** 局部比例（x 向右、y 向下，0..1）：摆放家具按画面算，内置设施按格位矩形算 */
  readonly at: readonly [number, number];
  readonly height: number;
  readonly species: readonly PetKind[];
  readonly mountMs: number;
  readonly dismountMs: number;
}

const jump = { mountMs: 500, dismountMs: 500 } as const;

/** 摆放家具上能附着的面：键是家具 id */
const FURNITURE_SURFACES: Readonly<Record<string, readonly SurfaceSeed[]>> = {
  bed: [{ slot: 'top', label: 'bed', kind: 'rest', at: [0.5, 0.58], height: 4, species: CAT, ...jump }],
  sofa: [{ slot: 'seat', label: 'sofa', kind: 'rest', at: [0.5, 0.58], height: 2, species: CAT, mountMs: 450, dismountMs: 450 }],
  cloud_chair: [{ slot: 'seat', label: 'chair', kind: 'rest', at: [0.5, 0.55], height: 2, species: CAT, mountMs: 400, dismountMs: 400 }],
  cushion: [{ slot: 'top', label: 'cushion', kind: 'rest', at: [0.5, 0.6], height: 0, species: ALL, mountMs: 200, dismountMs: 200 }],
  petbed: [{ slot: 'top', label: 'pet bed', kind: 'rest', at: [0.5, 0.62], height: 0, species: ALL, mountMs: 200, dismountMs: 200 }],
  dog_cushion: [{ slot: 'top', label: 'cushion', kind: 'rest', at: [0.5, 0.6], height: 0, species: ALL, mountMs: 200, dismountMs: 200 }],
  duck_nest: [{ slot: 'top', label: 'cushion', kind: 'rest', at: [0.5, 0.6], height: 0, species: ALL, mountMs: 200, dismountMs: 200 }],
  // 猫爬架：底层 → 中层 → 顶层（从下往上登记）
  cat_tree: [
    { slot: 'low', label: 'cat tree', kind: 'perch', at: [0.5, 0.72], height: 2, species: CAT, ...jump },
    { slot: 'mid', label: 'cat tree', kind: 'perch', at: [0.5, 0.45], height: 2, species: CAT, ...jump },
    { slot: 'top', label: 'cat tree', kind: 'perch', at: [0.5, 0.2], height: 2, species: CAT, ...jump },
  ],
  pet_tub: [{ slot: 'water', label: 'bathtub', kind: 'water', at: [0.5, 0.5], height: 0, species: DUCK, mountMs: 600, dismountMs: 600 }],
  toy_tunnel: [{ slot: 'inside', label: 'tunnel', kind: 'shelter', at: [0.5, 0.55], height: 0, species: RABBIT, mountMs: 400, dismountMs: 400 }],
};

/** 内置设施上能附着的面（格位来自 BUILT_IN_HOME_FOOTPRINTS，这里只写格位矩形里的局部比例） */
const BUILTIN_SURFACE_SPECS: Readonly<Record<string, SurfaceSeed>> = {
  bedroom_bed: { slot: 'top', label: 'bed', kind: 'rest', at: [0.5, 0.375], height: 4, species: CAT, ...jump },
  dining: { slot: 'top', label: 'table', kind: 'perch', at: [0.5, 0.1], height: 2, species: CAT, ...jump },
  // 前壳上沿比占地下沿高 42，脚点浸入 10；嘴和眼睛连同戏水起伏都留在上沿以上。
  bath_tub: { slot: 'water', label: 'bathtub', kind: 'water', at: [0.5, 0.2], height: 0, species: DUCK, mountMs: 600, dismountMs: 600 },
};

/** 客厅大窗的窗台（墙上 WINDOW_X..+W）：贴着墙脚、下沿就是地板，所以直接给像素矩形 */
const WINDOW_SILL: { readonly owner: string; readonly rect: Rect; readonly seed: SurfaceSeed } = {
  owner: 'builtin:window',
  rect: { minX: LIVING_WINDOW.x, minY: LIVING_WINDOW.y + LIVING_WINDOW.h, maxX: LIVING_WINDOW.x + LIVING_WINDOW.w, maxY: WALL_ROWS * CELL },
  seed: { slot: 'sill', label: 'window', kind: 'perch', at: [0.5, 0.85], height: 2, species: CAT, ...jump },
};

/** 不占家具本体、只是家具旁边一块地面的点：门旁守着、床边趴着（狗） */
const BUILTIN_GROUND_SPECS: Readonly<Record<string, { readonly slot: string; readonly label: string; readonly near: string }>> = {
  'builtin:front-door-threshold': { slot: 'beside', label: 'front door', near: 'front-door-threshold' },
  'builtin:bedroom_bed': { slot: 'beside', label: 'bed', near: 'bedroom_bed' },
};

const footprint = (id: string) => BUILT_IN_HOME_FOOTPRINTS.find((fp) => fp.id === id);

function surfaceOf(
  owner: SurfaceOwner,
  ownerRef: SceneEntityRef,
  seed: SurfaceSeed,
  anchor: Vec2,
  approach: Vec2[],
  exits: Vec2[],
  sortY: number,
): SurfaceDef | null {
  // 一个入口或一个出口都没有的面不登记：上得去下不来（或反过来）的表面不要
  if (!approach.length || !exits.length) return null;
  return {
    id: `${owner}#${seed.slot}`,
    owner,
    ownerRef,
    label: seed.label,
    kind: seed.kind,
    surfaceAnchor: { x: round1(anchor.x), y: round1(anchor.y) },
    height: seed.height,
    approachAnchors: approach,
    exitAnchors: exits,
    sortY: round1(sortY),
    capacity: 1,
    species: seed.species,
    mountMs: seed.mountMs,
    dismountMs: seed.dismountMs,
  };
}

export interface SurfaceBuildInput {
  readonly nav: NavGrid;
  readonly defs: Map<string, FurnitureDef>;
  readonly placed: readonly PlacedFurniture[];
  /**
   * 内置设施这一刻能不能用，键是内置设施 id（浴缸有水、餐桌没摆餐具、窗户前面没被挡……由调用方按真实状态判断）；
   * 没给 = 都算在
   */
  readonly builtins?: Partial<Record<string, boolean>>;
  /** 登不登记院子里的面（泳池、垫子、宠物小屋、树）；导航没有铺到院子时本来就不登记 */
  readonly garden?: boolean;
}

/** 小屋里当前真实存在、几何上能上能下的全部表面 */
export function buildHomeSurfaces(input: SurfaceBuildInput): SurfaceDef[] {
  const out: SurfaceDef[] = [];
  const { nav, defs, placed } = input;
  const enabled = (id: string): boolean => input.builtins?.[id] !== false;

  for (const item of placed) {
    const def = defs.get(item.furnitureId);
    const seeds = FURNITURE_SURFACES[item.furnitureId];
    if (!def || !seeds || def.wall || def.layer === 'rug') continue;
    const { w, h } = sizeOf(def, item.rotation);
    const rect = rectOfCells(item.x, item.y, w, h);
    const anchors = edgeAnchors(rect, nav);
    // 画面：底边贴着格位下沿、左右居中
    const art = { minX: (rect.minX + rect.maxX) / 2 - def.artW / 2, minY: rect.maxY - def.artH };
    const ownerRef: SceneEntityRef = { sceneId: HOME_SCENE, kind: 'furniture', id: item.instanceId };
    for (const seed of seeds) {
      const surface = surfaceOf(
        item.instanceId,
        ownerRef,
        seed,
        { x: art.minX + def.artW * seed.at[0], y: art.minY + def.artH * seed.at[1] },
        anchors,
        anchors,
        rect.maxY + 3,
      );
      if (surface) out.push(surface);
    }
  }

  for (const [builtinId, spec] of Object.entries(BUILTIN_SURFACE_SPECS)) {
    const fp = footprint(builtinId);
    if (!fp || !enabled(builtinId)) continue;
    const rect = rectOfCells(fp.minX, fp.minY, fp.maxX - fp.minX, fp.maxY - fp.minY);
    const edges = edgeAnchors(rect, nav);
    // 从前壳外的可走地面起落，避免从后壁或水龙头一侧穿入。
    const anchors = builtinId === 'bath_tub' ? edges.filter(pt => pt.y > rect.maxY) : edges;
    const surface = surfaceOf(
      `builtin:${builtinId}`,
      { sceneId: HOME_SCENE, kind: HOME, id: builtinId },
      spec,
      { x: rect.minX + (rect.maxX - rect.minX) * spec.at[0], y: rect.minY + (rect.maxY - rect.minY) * spec.at[1] },
      anchors,
      anchors,
      builtinId === 'bath_tub' ? rect.maxY + 2 : rect.maxY + 3,
    );
    if (surface) out.push(surface);
  }

  if (enabled('window')) {
    const { rect, seed } = WINDOW_SILL;
    const anchors = edgeAnchors(rect, nav);
    const surface = surfaceOf(
      WINDOW_SILL.owner,
      { sceneId: HOME_SCENE, kind: HOME, id: 'window' },
      seed,
      { x: rect.minX + (rect.maxX - rect.minX) * seed.at[0], y: rect.minY + (rect.maxY - rect.minY) * seed.at[1] },
      anchors,
      anchors,
      rect.maxY + 3,
    );
    if (surface) out.push(surface);
  }

  // 门旁、床边：家具下沿外面靠左三分之一处的一块合法地面，自己就是入口和出口（不挡正前方上下床 / 进出的路线）
  for (const [owner, spec] of Object.entries(BUILTIN_GROUND_SPECS)) {
    const fp = footprint(spec.near);
    if (!fp || !enabled(fp.id)) continue;
    const rect = rectOfCells(fp.minX, fp.minY, fp.maxX - fp.minX, fp.maxY - fp.minY);
    const spot = nearestWalkable({ x: rect.minX + ((rect.maxX - rect.minX) * 1) / 3, y: rect.maxY + 24 }, nav);
    if (!spot) continue;
    const surface = surfaceOf(
      owner,
      { sceneId: HOME_SCENE, kind: HOME, id: spec.near },
      { slot: spec.slot, label: spec.label, kind: 'ground', at: [0, 0], height: 0, species: DOG, mountMs: 0, dismountMs: 0 },
      spot,
      [spot],
      [spot],
      spot.y,
    );
    if (surface) out.push(surface);
  }
  if (input.garden !== false && nav.originCol + nav.cols > GARDEN_MIN_COL) out.push(...gardenSurfaces(nav));
  return out;
}

/**
 * 院子里的面（50 号 §4 / §6，和 49 号同一份契约）：
 * - 泳池水面：只有鸭子会自己下水（人工泳池水常常是满的）；玩家下水走泳池自己的动作；
 * - 两块宠物垫：四种伙伴都能趴着歇；
 * - 宠物小屋：门洞里的一块遮蔽（下雨时的备用避雨处）；
 * - 五棵树：只有猫能跳上去蹲着（从树干前面那块地上跳）。
 * 入口和出口都从真实可走的地面取，取不到的面不登记。
 */
export function gardenSurfaces(nav: NavGrid): SurfaceDef[] {
  const out: SurfaceDef[] = [];
  const ref = (id: string): SceneEntityRef => ({ sceneId: HOME_SCENE, kind: HOME, id });
  const walkable = (pt: Vec2): boolean => isPixelWalkable(nav, pt.x, pt.y);
  const entry = GARDEN.poolEntry;
  const poolEdges = [entry.outside, entry.sideExit].filter(walkable);
  if (poolEdges.length) {
    const pool = surfaceOf(
      'builtin:garden_pool',
      ref('garden_pool'),
      { slot: 'water', label: 'swimming pool', kind: 'water', at: [0.5, 0.5], height: 0, species: DUCK, mountMs: 600, dismountMs: 600 },
      { x: entry.inside.x, y: entry.inside.y - 15 },
      poolEdges,
      poolEdges,
      entry.inside.y - 15,
    );
    if (pool) out.push({ ...pool, alwaysWet: true, outdoor: true });
  }
  GARDEN.mats.forEach((m, i) => {
    const around = edgeAnchors({ minX: m.x - 14, minY: m.y - 6, maxX: m.x + 14, maxY: m.y + 6 }, nav, 4);
    if (!around.length) return;
    const mat = surfaceOf(`builtin:garden_mat_${i + 1}`, ref(`garden_mat_${i + 1}`), { slot: 'top', label: 'pet mat', kind: 'rest', at: [0.5, 0.5], height: 0, species: ALL, mountMs: 200, dismountMs: 200 }, { x: m.x, y: m.y }, around, around, m.y);
    if (mat) out.push({ ...mat, outdoor: true });
  });
  const houseDoor = nearestWalkable(GARDEN.petHouse.door, nav);
  if (houseDoor) {
    const house = surfaceOf(
      'builtin:garden_pet_house',
      ref('garden_pet_house'),
      { slot: 'inside', label: 'pet house', kind: 'shelter', at: [0.5, 0.5], height: 0, species: ALL, mountMs: 400, dismountMs: 400 },
      GARDEN.petHouse.inside,
      [houseDoor],
      [houseDoor],
      GARDEN.petHouse.inside.y,
    );
    if (house) out.push({ ...house, outdoor: true });
  }
  for (const t of GARDEN.trees) {
    const foot = nearestWalkable({ x: t.x, y: t.y + 34 }, nav);
    if (!foot) continue;
    const branch = surfaceOf(`builtin:${t.id}`, ref(t.id), { slot: 'branch', label: 'tree', kind: 'perch', at: [0.5, 0.5], height: 0, species: CAT, mountMs: 500, dismountMs: 500 }, { x: t.x, y: t.y - 54 }, [foot], [foot], t.y + 1);
    if (branch) out.push({ ...branch, outdoor: true });
  }
  return out;
}

/** 这一刻这个面能不能用：主人正在用、被挡住、或者要水却没水的都不行（常常有水的面不看 waterOn） */
export function surfaceAvailable(surface: SurfaceDef, ctx: SurfaceContext = {}): boolean {
  if (ctx.blocked?.includes(surface.owner)) return false;
  if (ctx.playerUsing?.includes(surface.owner)) return false;
  if (surface.kind === 'water' && !surface.alwaysWet && !ctx.waterOn?.includes(surface.owner)) return false;
  return true;
}

/**
 * 下表面时落的合法地面：优先出口里的第一个；出口被占（站了人 / 蹲着别的伙伴）就换下一个，
 * 都不行再在周围找最近的合法地面。一个都没有就返回 null——宁可留在面上，也不穿家具、不把宠物丢到别处。
 */
export function resolveExit(surface: SurfaceDef, nav: NavGrid, taken: readonly Vec2[] = [], clear = 18): Vec2 | null {
  const free = (pt: Vec2): boolean => isPixelWalkable(nav, pt.x, pt.y) && !taken.some((t) => Math.hypot(t.x - pt.x, t.y - pt.y) < clear);
  const found = surface.exitAnchors.find(free) ?? surface.approachAnchors.find(free);
  if (found) return found;
  const origin = surface.surfaceAnchor;
  for (let r = 24; r <= 96; r += 24) {
    for (let a = 0; a < 12; a++) {
      const pt = { x: origin.x + Math.cos((a * Math.PI) / 6) * r, y: origin.y + Math.sin((a * Math.PI) / 6) * r };
      if (free(pt)) return { x: round1(pt.x), y: round1(pt.y) };
    }
  }
  return null;
}

// ───────────────────── 57 号 R5：小物品的表面 / 容器 / 挂钩附着点 ─────────────────────

/** 小物品附着点的种类：surface = 放在家具面上（床头柜、桌面、床）；container = 放进箱子；hook = 挂在挂钩上（玄关挂架上的包） */
export type ItemAttachmentKind = 'surface' | 'container' | 'hook';

/**
 * 一件家具上小物品能放 / 能装 / 能挂的一个点。来源是 core/interaction/object.ts 的 collectRoomAnchors（AnchorSpec）
 * 和背包的 home_rack 挂钩，不另建一套表面：id 是 `<拥有者键>#<锚点 id>`，和宠物表面的 `拥有者#槽位` 同一种写法。
 */
export interface ItemAttachmentDef {
  readonly id: string;
  readonly owner: SurfaceOwner;
  readonly ownerRef: SceneEntityRef;
  readonly kind: ItemAttachmentKind;
  readonly capacity: number;
}

/** 小物品在占用簿里的占用人写法：item:<instanceId>（不会和角色 id 撞：角色 id 不带 item: 前缀） */
export const ITEM_ACTOR_PREFIX = 'item:';

export function itemAttachmentActorId(instanceId: string): string {
  return `${ITEM_ACTOR_PREFIX}${instanceId}`;
}

/** 一个占用人 id 是不是小物品；是就返回它的 instanceId */
export function attachmentItemId(actorId: string | null | undefined): string | null {
  if (!actorId || !actorId.startsWith(ITEM_ACTOR_PREFIX)) return null;
  return actorId.slice(ITEM_ACTOR_PREFIX.length);
}

/** 被赶下来的列表里的小物品 instanceId（去掉宠物 / 玩家的） */
export function evictedItems(evicted: readonly string[]): string[] {
  return evicted.map(attachmentItemId).filter((id): id is string => id !== null);
}

/** 玄关挂架（内置设施 home_bag_rack）的挂钩：两只，各挂一个包（shared/inventory/inventory.ts HOME_RACK_MAX_HOOKS） */
export const HOME_BAG_RACK_ID = 'home_bag_rack';
export const HOME_RACK_HOOK_COUNT = 2;

/** 一个放东西的锚点（collectRoomAnchors）→ 小物品附着点 */
export function itemAttachmentOfAnchor(anchor: AnchorSpec, sceneId = 'home'): ItemAttachmentDef {
  return {
    id: `${objectRefKey(anchor.owner)}#${anchor.anchorId}`,
    owner: objectRefKey(anchor.owner),
    ownerRef: toSceneEntityRef(anchor.owner, sceneId),
    kind: anchor.kind,
    capacity: anchor.capacity,
  };
}

/** 一批锚点 → 全部小物品附着点（家具增删后整套换掉） */
export function itemAttachmentsOfAnchors(anchors: readonly AnchorSpec[], sceneId = 'home'): ItemAttachmentDef[] {
  return anchors.map((a) => itemAttachmentOfAnchor(a, sceneId));
}

/** 挂架挂钩 → 附着点：id `builtin:home_bag_rack#hook_<index>`，一格一个包 */
export function itemAttachmentOfHook(hookIndex: number, rackId = HOME_BAG_RACK_ID, sceneId = 'home'): ItemAttachmentDef {
  const ownerRef: SceneEntityRef = { sceneId, kind: 'builtin', id: rackId };
  return { id: `builtin:${rackId}#hook_${hookIndex}`, owner: `builtin:${rackId}`, ownerRef, kind: 'hook', capacity: 1 };
}

/** 这张图上固定存在的挂架挂钩（玄关） */
export function homeRackAttachmentPoints(sceneId = 'home'): ItemAttachmentDef[] {
  return Array.from({ length: HOME_RACK_HOOK_COUNT }, (_, i) => itemAttachmentOfHook(i, HOME_BAG_RACK_ID, sceneId));
}

/**
 * 表面占用簿：包一层现有的 OccupancyManager。同一个 slotKey 就是同一份真相——
 * 玩家坐沙发 / 睡床 / 洗澡、动物的表面附着都记在这里，谁都能查「这个面现在是谁的」。
 *
 * 57 号 R5：小物品的表面 / 容器 / 挂钩附着点（ItemAttachmentDef）也记在同一本簿里（同一个 OccupancyManager），
 * 占用人写成 `item:<instanceId>`：家具上的东西、箱子里的东西、挂架上的包和趴在上面的宠物是同一份真相，
 * 家具被收走时 releaseOwner 把它们一起赶下来（返回的列表里 item: 开头的就是小物品），不另建第二套附着系统。
 */
export class SurfaceBoard {
  private defs: SurfaceDef[] = [];
  private readonly slots = new Map<string, string[]>();
  private points: ItemAttachmentDef[] = [];
  private readonly itemSlots = new Map<string, string[]>();

  constructor(private readonly occupancy: OccupancyManager) {}

  /** 房间重算（摆了家具 / 拖走 / 删除）：整套表面换掉；拥有者已经不在的占用当场释放，返回被赶下来的 actor */
  rebuild(defs: readonly SurfaceDef[]): string[] {
    const live = new Set(defs.map((d) => d.id));
    const evicted: string[] = [];
    for (const [id, keys] of this.slots) {
      if (live.has(id)) continue;
      for (const key of keys) {
        const holder = this.occupancy.holderOf(key);
        if (holder && !evicted.includes(holder.actorId)) evicted.push(holder.actorId);
        this.occupancy.release(key);
      }
    }
    this.defs = [...defs];
    this.slots.clear();
    for (const d of this.defs) {
      this.slots.set(d.id, Array.from({ length: d.capacity }, (_, i) => occupancySlotKey(d.ownerRef, `surface-${d.id.split('#')[1]}-${i}`)));
    }
    return evicted;
  }

  // ── 57 号 R5：小物品的表面 / 容器 / 挂钩附着点 ─────────────────────────────────────────────

  /** 小物品附着点重算（家具增删 / 云端合并后）：整套换掉；点已经不在的占用当场释放，返回被赶下来的（含 item:<id>） */
  rebuildItemPoints(points: readonly ItemAttachmentDef[]): string[] {
    const live = new Set(points.map((p) => p.id));
    const evicted: string[] = [];
    for (const [id, keys] of this.itemSlots) {
      if (live.has(id)) continue;
      for (const key of keys) {
        const holder = this.occupancy.holderOf(key);
        if (holder && !evicted.includes(holder.actorId)) evicted.push(holder.actorId);
        this.occupancy.release(key);
      }
    }
    this.points = [...points];
    this.itemSlots.clear();
    for (const p of this.points) {
      this.itemSlots.set(p.id, Array.from({ length: p.capacity }, (_, i) => occupancySlotKey(p.ownerRef, `item-${p.id.split('#')[1] ?? p.id}-${i}`)));
    }
    return evicted;
  }

  itemPoints(): readonly ItemAttachmentDef[] {
    return this.points;
  }

  itemPoint(id: string): ItemAttachmentDef | undefined {
    return this.points.find((p) => p.id === id);
  }

  /** 某个拥有者（家具实例 id 或 builtin:<id>）上全部小物品附着点的 id */
  itemPointsOf(owner: SurfaceOwner): ItemAttachmentDef[] {
    return this.points.filter((p) => p.owner === owner);
  }

  /**
   * 小物品放上去（已经落位，不像宠物那样先走过去，所以直接占用）：占第 index 格，占用人是 item:<instanceId>。
   * 返回 false = 这个点不存在，或者这一格已经是别的东西的（同一个点同一件重复登记算成功）。
   * token 是这次动作事务的 token（取消时按 token 释放）；0 = 不属于任何事务。
   */
  /**
   * 走过去之前先替一件小物品预约这一格（R3：预约 → 到达 → 提交 → 占用）：占用人是 item:<instanceId>，token 是这次动作事务的。
   * 取消 / 失败时 ActionTransactionController.cancelActor / fail 按 token 释放（和床位、座位的预约同一条路）。
   * 别人预约着或占着就不行；同一件重复预约算成功。
   */
  reserveItem(pointId: string, index: number, instanceId: string, token: number): boolean {
    const key = this.itemSlotKey(pointId, index);
    if (!key) return false;
    return this.occupancy.reserve(key, itemAttachmentActorId(instanceId), token, 1).ok;
  }

  attachItem(pointId: string, index: number, instanceId: string, token = 0): boolean {
    const key = this.itemSlotKey(pointId, index);
    if (!key) return false;
    const actor = itemAttachmentActorId(instanceId);
    const holder = this.occupancy.holderOf(key);
    if (holder && holder.actorId !== actor) return false;
    return this.occupancy.occupy(key, actor, token, 1);
  }

  /** 小物品拿走：只释放这件物品自己在这一格的占用（不是它的就不动）。返回是否真的释放了 */
  detachItem(pointId: string, index: number, instanceId: string, token?: number): boolean {
    const key = this.itemSlotKey(pointId, index);
    if (!key) return false;
    const holder = this.occupancy.holderOf(key);
    if (!holder || holder.actorId !== itemAttachmentActorId(instanceId)) return false;
    this.occupancy.release(key, token);
    return true;
  }

  /** 这一格上是哪件小物品（没有 / 是别的东西 = null） */
  itemAt(pointId: string, index: number): string | null {
    const key = this.itemSlotKey(pointId, index);
    const holder = key ? this.occupancy.holderOf(key) : null;
    return holder ? attachmentItemId(holder.actorId) : null;
  }

  /** 这个点上放着 / 装着 / 挂着的小物品（按格序） */
  itemsOn(pointId: string): string[] {
    const out: string[] = [];
    for (const key of this.itemSlots.get(pointId) ?? []) {
      const id = attachmentItemId(this.occupancy.holderOf(key)?.actorId ?? null);
      if (id) out.push(id);
    }
    return out;
  }

  /** 这个拥有者上放着 / 装着 / 挂着哪些小物品（表面 + 容器 + 挂钩） */
  itemsOnOwner(owner: SurfaceOwner): string[] {
    return this.itemPointsOf(owner).flatMap((p) => this.itemsOn(p.id));
  }

  /** 这件小物品此刻附在哪个点的哪一格（没有 = null） */
  attachmentOf(instanceId: string): { readonly pointId: string; readonly index: number } | null {
    const actor = itemAttachmentActorId(instanceId);
    for (const [pointId, keys] of this.itemSlots) {
      for (let i = 0; i < keys.length; i++) {
        if (this.occupancy.holderOf(keys[i])?.actorId === actor) return { pointId, index: i };
      }
    }
    return null;
  }

  /** 卸载这张地图：表面和小物品附着点的占用全部释放（和存档无关），返回被赶下来的 */
  clear(): string[] {
    const taken = (keys: Iterable<string>): string[] => {
      const out: string[] = [];
      for (const key of keys) {
        const holder = this.occupancy.holderOf(key);
        if (holder && !out.includes(holder.actorId)) out.push(holder.actorId);
        this.occupancy.release(key);
      }
      return out;
    };
    const evicted = [...this.slots.values(), ...this.itemSlots.values()].flatMap((keys) => taken(keys));
    this.defs = [];
    this.slots.clear();
    this.points = [];
    this.itemSlots.clear();
    return evicted;
  }

  all(): readonly SurfaceDef[] {
    return this.defs;
  }

  get(id: string): SurfaceDef | undefined {
    return this.defs.find((d) => d.id === id);
  }

  /** 能被这个物种用的面（这一刻可用） */
  usableBy(species: PetKind, ctx: SurfaceContext = {}): SurfaceDef[] {
    return this.defs.filter((d) => d.species.includes(species) && surfaceAvailable(d, ctx));
  }

  holder(surfaceId: string): string | null {
    for (const key of this.slots.get(surfaceId) ?? []) {
      const claim = this.occupancy.holderOf(key);
      if (claim) return claim.actorId;
    }
    return null;
  }

  status(surfaceId: string): OccupancyStatus {
    for (const key of this.slots.get(surfaceId) ?? []) {
      const status = this.occupancy.statusOf(key);
      if (status !== 'free') return status;
    }
    return 'free';
  }

  /** 这个 actor 正占着（含预约）的面 */
  heldBy(actorId: string): SurfaceDef[] {
    return this.defs.filter((d) => this.holder(d.id) === actorId);
  }

  /** 这个拥有者上还有谁占着（排除 exclude，比如主人自己） */
  othersOn(owner: SurfaceOwner, exclude: string): string[] {
    const out: string[] = [];
    for (const d of this.defs) {
      const holder = d.owner === owner ? this.holder(d.id) : null;
      if (holder && holder !== exclude && !out.includes(holder)) out.push(holder);
    }
    return out;
  }

  /**
   * 走过去之前先预约；别人已经占着（或同样预约着）就不行。能不能替换别人的预约沿用 OccupancyManager 的规则：
   * 同一个人重新预约可以，优先级高的可以顶掉别人「还没到面上」的预约（主人要用，动物还在走过去的路上），占用中的不行。
   */
  reserve(surfaceId: string, actorId: string, token: number, priority: OccupancyPriority = 1): boolean {
    const surface = this.get(surfaceId);
    if (!surface) return false;
    for (const key of this.slots.get(surfaceId) ?? []) {
      if (this.occupancy.reserve(key, actorId, token, priority).ok) return true;
    }
    return false;
  }

  /** 到面上了：预约变成占用。只能把自己的预约变成占用，不能抢别人的 */
  occupy(surfaceId: string, actorId: string, token: number, priority: OccupancyPriority = 1): boolean {
    const surface = this.get(surfaceId);
    if (!surface) return false;
    for (const key of this.slots.get(surfaceId) ?? []) {
      const claim = this.occupancy.holderOf(key);
      if (claim && claim.actorId !== actorId) continue;
      return this.occupancy.occupy(key, actorId, token, priority);
    }
    return false;
  }

  release(surfaceId: string, token?: number): void {
    for (const key of this.slots.get(surfaceId) ?? []) this.occupancy.release(key, token);
  }

  releaseActor(actorId: string): void {
    for (const keys of this.slots.values()) {
      for (const key of keys) {
        if (this.occupancy.holderOf(key)?.actorId === actorId) this.occupancy.release(key);
      }
    }
  }

  /** 家具被拖走 / 删除 / 放了水：这个拥有者上的占用全部释放，返回被赶下来的 actor */
  /** 家具被拖走 / 删除 / 放了水：这个拥有者上的占用全部释放（趴在上面的宠物 + 放着 / 装着 / 挂着的小物品），返回被赶下来的 */
  releaseOwner(owner: SurfaceOwner): string[] {
    const evicted: string[] = [];
    for (const d of this.defs) {
      if (d.owner !== owner) continue;
      const holder = this.holder(d.id);
      if (holder && !evicted.includes(holder)) evicted.push(holder);
      this.release(d.id);
    }
    for (const point of this.itemPointsOf(owner)) {
      for (const key of this.itemSlots.get(point.id) ?? []) {
        const holder = this.occupancy.holderOf(key);
        if (holder && !evicted.includes(holder.actorId)) evicted.push(holder.actorId);
        this.occupancy.release(key);
      }
    }
    return evicted;
  }

  private itemSlotKey(pointId: string, index: number): string | null {
    const keys = this.itemSlots.get(pointId);
    if (!keys || !Number.isInteger(index) || index < 0 || index >= keys.length) return null;
    return keys[index];
  }
}
