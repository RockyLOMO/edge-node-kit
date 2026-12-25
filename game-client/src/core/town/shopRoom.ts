/**
 * 活房间店铺的房间几何与行走（纯 TypeScript，零 DOM 依赖）。
 * 统一驱动仍走这块舞台的店铺（魔法面包房、魔法服饰店；星光超市 38 号起已迁到 SceneRuntime）：
 * 左进右出动线（入口门 → 中段货架 / 工位 → 店长 → 右侧收银台与出门），支持四向行走与推车 / 提篮 / 托盘联动。
 *
 * 57 号 §5「其他可达世界」（M3-other）：面包房 / 服饰店是小镇建筑里真实走进去的店，不再是固定速度 178 的直线插值——
 * 店铺是一个有导航格和实体几何注册表的房间（buildShopRoomWorld），主角、随行宠物、打工顾客都经 actorMovement 的
 * 扫掠推进：货架 / 店长 / 收银台挡得住，路线绕着走，trace / 停滑点 / 相位都是真的；到达朝向只在交互需要的地方给
 * （货架前、收银台前正对镜头，和原来的「到了朝下」一致；店长那儿看向店长）。
 */
import type { FacingDir } from '../types';
import { build2DNavGrid, findPathDetailed, type NavGrid, type Vec2 } from '../home/roomNav';
import {
  REPLAN_DEBOUNCE_MS,
  createActorMotion,
  stepActorMotion,
  type ActorMotion,
  type MotionCollisionContext,
} from '../scene/movement/actorMovement';
import { PET_STUCK_GIVEUP_MS, facingDirFromDelta } from '../actor/petAi';
import { NPC_FOOTPRINT, PET_FOOTPRINT, PLAYER_FOOTPRINT } from '../scene/movement/actorFootprints';
import { buildApproachCandidates, planApproachPath } from '../scene/navigation/spatialAnchors';
import { buildEntityNavGrid } from '../scene/navigation/entityNav';
import { EntityGeometryRegistry } from '../scene/entityRegistry';
import type { GeometryDef } from '../scene/navigation/entityGeometry';

export const SHOP_W = 860;
export const SHOP_H = 380;
export const SHOP_FLOOR_MIN_X = 56;
export const SHOP_FLOOR_MAX_X = 804;
export const SHOP_FLOOR_MIN_Y = 204;
export const SHOP_FLOOR_MAX_Y = 346;
/** 店里的步速（透视前的地面速度）：店铺是个小舞台，比小屋的日常步速快，横穿全店约 4 秒 */
export const SHOP_WALK_SPEED = 178;
/** 店长站立处的脚点半径（人物 0.32 倍绘制，比小屋主角略大） */
const SHOP_BOSS_RADIUS = 18;
/** 货架 / 工位落地占地的半宽半深（图形是 112 宽、立在 y = 190 的地板线上） */
const SHOP_STATION_HALF_W = 56;
const SHOP_STATION_HALF_D = 10;
/** 收银台落地占地（图形 104 宽、底在 y = 222） */
const SHOP_COUNTER = { x: 756, y: 222, w: 104, h: 24 } as const;

export type ShopRoleMode = 'customer' | 'work';

export interface ShopWalkState {
  x: number;
  y: number;
  targetX: number;
  targetY: number;
  facingDir: FacingDir;
  moving: boolean;
  walkPhase: number;
  mode: ShopRoleMode;
  /** 57 号：走到这一站停下时的朝向（默认 'down'：店铺里站着正对镜头）；店长那儿看向店长 */
  arrivalFacing?: FacingDir;
  /** 57 号：真实走路的状态（ActorMotion，第一次走路时建）；位置以它为准，x / y / facingDir / walkPhase 是它的投影 */
  motion?: ActorMotion;
  /** 57 号 §4.4：顶着实体不动的累计时间（毫秒）：满 REPLAN_DEBOUNCE_MS 重规划，满 PET_STUCK_GIVEUP_MS 放弃 */
  stallMs?: number;
}

/** 店里的一个货架 / 工位（图形画在 (x, y) 上方；57 号起它的落地占地是房间里的实体） */
export interface ShopStationSpec {
  id: string;
  x: number;
  y: number;
  en: string;
  zh: string;
  icon: string;
  accent: string;
  /** 可选自定义 SVG 内部图元（相对 station 中心坐标 0,0 绘制） */
  artSvg?: string;
}

export function clampShopPoint(x: number, y: number): { x: number; y: number } {
  return {
    x: Math.max(SHOP_FLOOR_MIN_X, Math.min(SHOP_FLOOR_MAX_X, x)),
    y: Math.max(SHOP_FLOOR_MIN_Y, Math.min(SHOP_FLOOR_MAX_Y, y)),
  };
}

export function createShopWalkState(startX = 112, startY = 296): ShopWalkState {
  const p = clampShopPoint(startX, startY);
  return {
    x: p.x,
    y: p.y,
    targetX: p.x,
    targetY: p.y,
    facingDir: 'right',
    moving: false,
    walkPhase: 0,
    mode: 'customer',
  };
}

export function setShopWalkTarget(state: ShopWalkState, x: number, y: number, arrivalFacing: FacingDir = 'down'): ShopWalkState {
  const p = clampShopPoint(x, y);
  const dx = p.x - state.x;
  const dy = p.y - state.y;
  if (Math.hypot(dx, dy) < 4) {
    return { ...state, targetX: p.x, targetY: p.y, arrivalFacing, moving: false, facingDir: arrivalFacing };
  }
  return {
    ...state,
    targetX: p.x,
    targetY: p.y,
    arrivalFacing,
    facingDir: facingDirFromDelta(dx, dy, state.facingDir),
    moving: true,
    stallMs: 0,
  };
}

// ───────────────────── 57 号：店铺房间的实体几何 + 导航格 ─────────────────────

const SHOP_BLOCKS: readonly string[] = ['player', 'npc', 'pet'];

const STATION_DEF: GeometryDef = {
  defId: 'shop_station',
  assetId: 'shop_station',
  origin: 'ground-anchor',
  colliders: [{ id: 'base', mode: 'solid', shape: { kind: 'rect', cx: 0, cy: 0, w: SHOP_STATION_HALF_W * 2, h: SHOP_STATION_HALF_D * 2 }, group: 'fixture', blocks: SHOP_BLOCKS }],
  placement: [{ kind: 'rect', cx: 0, cy: 0, w: SHOP_STATION_HALF_W * 2, h: SHOP_STATION_HALF_D * 2 }],
  anchors: [],
  depthOffset: 0,
};

const BOSS_DEF: GeometryDef = {
  defId: 'shop_boss',
  assetId: 'shop_boss',
  origin: 'ground-anchor',
  colliders: [{ id: 'body', mode: 'solid', shape: { kind: 'circle', cx: 0, cy: 0, r: SHOP_BOSS_RADIUS }, group: 'actor', blocks: SHOP_BLOCKS }],
  placement: [{ kind: 'circle', cx: 0, cy: 0, r: SHOP_BOSS_RADIUS }],
  anchors: [],
  depthOffset: 0,
};

const COUNTER_DEF: GeometryDef = {
  defId: 'shop_counter',
  assetId: 'shop_counter',
  origin: 'ground-anchor',
  colliders: [{ id: 'body', mode: 'solid', shape: { kind: 'rect', cx: 0, cy: 0, w: SHOP_COUNTER.w, h: SHOP_COUNTER.h }, group: 'fixture', blocks: SHOP_BLOCKS }],
  placement: [{ kind: 'rect', cx: 0, cy: 0, w: SHOP_COUNTER.w, h: SHOP_COUNTER.h }],
  anchors: [],
  depthOffset: 0,
};

export interface ShopRoomLayout {
  readonly shopId: string;
  readonly stations: readonly ShopStationSpec[];
  readonly bossX: number;
  readonly bossY: number;
}

/** 一间店铺房间的碰撞世界：地图 id、导航格、实体注册表，和三种角色各自的碰撞上下文（共用型号，不在场景里写身位） */
export interface ShopRoomWorld {
  readonly mapId: string;
  readonly grid: NavGrid;
  readonly registry: EntityGeometryRegistry;
  readonly player: MotionCollisionContext;
  readonly pet: MotionCollisionContext;
  readonly npc: MotionCollisionContext;
}

/** 店长的脚点（图形的脚底在 bossY，身体略往上） */
export const shopBossPoint = (layout: Pick<ShopRoomLayout, 'bossX' | 'bossY'>): Vec2 => ({ x: layout.bossX, y: layout.bossY - 4 });

/**
 * 建一间店铺的房间：货架 / 店长 / 收银台登记成实体（几何随图形走，不在场景里再写一份障碍表），
 * 导航格把它们按人形身位挡住；地板范围就是 SHOP_FLOOR_*（20 单位细格）。
 */
export function buildShopRoomWorld(layout: ShopRoomLayout): ShopRoomWorld {
  const mapId = `shop_${layout.shopId}`;
  const registry = new EntityGeometryRegistry();
  registry.registerDefinition(STATION_DEF);
  registry.registerDefinition(BOSS_DEF);
  registry.registerDefinition(COUNTER_DEF);
  for (const st of layout.stations) {
    registry.registerInstance({ instanceId: `${mapId}:station:${st.id}`, defId: STATION_DEF.defId, mapId, transform: { x: st.x, y: st.y + SHOP_STATION_HALF_D, rotation: 0, scaleX: 1, scaleY: 1 } });
  }
  const boss = shopBossPoint(layout);
  registry.registerInstance({ instanceId: `${mapId}:boss`, defId: BOSS_DEF.defId, mapId, transform: { x: boss.x, y: boss.y, rotation: 0, scaleX: 1, scaleY: 1 } });
  registry.registerInstance({ instanceId: `${mapId}:counter`, defId: COUNTER_DEF.defId, mapId, transform: { x: SHOP_COUNTER.x, y: SHOP_COUNTER.y, rotation: 0, scaleX: 1, scaleY: 1 } });
  // 导航格：从同一份实体按人形身位栅格化（entityNav 的膨胀细格：格心离实体不足一个身位的格子才挡，
  // 不是把矩形外扩一个身位再整格挡掉——店长脚边、货架之间的站位都还得是可走的）；地板范围就是 SHOP_FLOOR_*
  const coarse = build2DNavGrid({ originX: 0, originY: 0, cols: Math.ceil(SHOP_W / 20), rows: Math.ceil(SHOP_H / 20), cellSize: 20, defaultWalkable: true });
  const frame: NavGrid = { ...coarse, floorMinX: SHOP_FLOOR_MIN_X, floorMaxX: SHOP_FLOOR_MAX_X, floorMinY: SHOP_FLOOR_MIN_Y, floorMaxY: SHOP_FLOOR_MAX_Y };
  const inflated = buildEntityNavGrid({ registry, mapId, bounds: frame, cellSize: 20, footprint: PLAYER_FOOTPRINT }).inflated;
  const grid: NavGrid = { ...inflated, floorMinX: SHOP_FLOOR_MIN_X, floorMaxX: SHOP_FLOOR_MAX_X, floorMinY: SHOP_FLOOR_MIN_Y, floorMaxY: SHOP_FLOOR_MAX_Y };
  return {
    mapId,
    grid,
    registry,
    player: { registry, mapId, footprint: PLAYER_FOOTPRINT, actorId: `${mapId}:player` },
    pet: { registry, mapId, footprint: PET_FOOTPRINT, actorId: `${mapId}:pet` },
    npc: { registry, mapId, footprint: NPC_FOOTPRINT, actorId: `${mapId}:visitor` },
  };
}

/** 不带 room 的旧调用（单测、还没建房间的调用方）用的一间空店：只有店长和收银台，和 57 号之前的舞台一样 */
let defaultRoom: ShopRoomWorld | null = null;
const roomOf = (room?: ShopRoomWorld): ShopRoomWorld => room ?? (defaultRoom ??= buildShopRoomWorld({ shopId: 'default', stations: [], bossX: 144, bossY: 222 }));

/**
 * 店里从 from 走到 target 的路线：精确寻路（视线按身位偏移）；目标点自己站不下（点到了货架 / 店长 / 收银台上）时
 * 走到它周围的合法站位里最近的那个。寻不到（围死了）返回 null；已经站在目标上返回空数组。半截的 budgeted 路径不算路。
 */
export function planShopPath(grid: NavGrid, from: Vec2, target: Vec2, footprintRadius: number): Vec2[] | null {
  const res = findPathDetailed(grid, from, target, { footprintRadius });
  if (res.status === 'reached' || res.status === 'path') return res.path;
  const around = planApproachPath(grid, from, buildApproachCandidates(target, grid), {
    reachTolerance: 4,
    maxEndpointDrift: 30,
    jogThreshold: Number.POSITIVE_INFINITY,
  });
  if (around.status === 'path_found') return around.path;
  return around.status === 'already_in_range' ? [] : null;
}

/**
 * 店里走一步：57 号起经 stepActorMotion 扫掠推进（真实路线、真实 trace、真实到达），不再是 178 的直线。
 * 旧签名（state, dtMs, speed）照旧可用——内部用一间默认的空店，refactorPhase5 那种单测不用改。
 * 目标站不下（点到了实体里面）就走到它旁边的合法站位；顶住不动 100ms 重规划、满 600ms 放弃（和小屋小伙伴同一窗口）。
 */
export function stepShopWalk(
  state: ShopWalkState,
  dtMs: number,
  speedPxPerSec = SHOP_WALK_SPEED,
  room?: ShopRoomWorld,
): { state: ShopWalkState; arrived: boolean } {
  if (!state.moving || dtMs <= 0) {
    return { state, arrived: false };
  }
  const shop = roomOf(room);
  const grid = shop.grid;
  const collision = shop.player;
  const m = state.motion ?? (state.motion = createActorMotion({ x: state.x, y: state.y }, state.facingDir));
  if (Math.abs(m.x - state.x) > 1e-9 || Math.abs(m.y - state.y) > 1e-9) {
    // 外面改过坐标（换店、被传送）：走路状态跟着归位
    m.x = state.x;
    m.y = state.y;
    m.path = [];
  }
  const target = { x: state.targetX, y: state.targetY };
  let stallMs = state.stallMs ?? 0;
  if (m.path.length === 0) {
    const path = planShopPath(grid, { x: m.x, y: m.y }, target, collision.footprint.radius);
    if (!path) {
      // 站不下也绕不到：如实停下（目的地圈由调用方收起）
      return { state: { ...state, moving: false, motion: m, stallMs: 0 }, arrived: false };
    }
    m.path = path;
    if (path.length === 0) {
      const facingDir = state.arrivalFacing ?? 'down';
      m.facingDir = facingDir;
      return { state: { ...state, x: m.x, y: m.y, facingDir, moving: false, motion: m, stallMs: 0 }, arrived: true };
    }
  }
  const res = stepActorMotion(m, dtMs, { grid, groundSpeed: speedPxPerSec, collision });
  let moving = !res.arrived;
  if (res.replanNeeded) {
    stallMs += dtMs;
    if (stallMs >= PET_STUCK_GIVEUP_MS) {
      m.path = [];
      moving = false;
      stallMs = 0;
    } else if (stallMs >= REPLAN_DEBOUNCE_MS) {
      m.path = []; // 下一帧从当前位置重新规划（绕开挡路的东西）
    }
  } else {
    stallMs = 0;
  }
  const facingDir = res.arrived ? (state.arrivalFacing ?? 'down') : m.facingDir;
  if (res.arrived) m.facingDir = facingDir;
  return {
    state: { ...state, x: m.x, y: m.y, facingDir, walkPhase: m.walkPhase, moving, motion: m, stallMs },
    arrived: res.arrived,
  };
}

// ───────────────────── 打工模式进店点单的顾客 ─────────────────────

export interface ShopVisitorState {
  npcId: string;
  x: number;
  y: number;
  targetX: number;
  leaving: boolean;
  walkPhase: number;
  /** 57 号：真实走路的状态（第一次走路时建） */
  motion?: ActorMotion;
}

export function createShopVisitor(npcId: string, x = 66, y = 266, targetX = 642): ShopVisitorState {
  return { npcId, x, y, targetX, leaving: false, walkPhase: 0 };
}

/** 顾客走一步（57 号起经扫掠推进，按 npc 身位，路线绕开货架 / 店长 / 收银台）；走到目标点返回 arrived */
export function stepShopVisitor(v: ShopVisitorState, dtMs: number, room: ShopRoomWorld, speed = 190): { state: ShopVisitorState; arrived: boolean } {
  const m = v.motion ?? (v.motion = createActorMotion({ x: v.x, y: v.y }, 'right'));
  if (Math.abs(m.x - v.x) > 1e-9 || Math.abs(m.y - v.y) > 1e-9) {
    m.x = v.x;
    m.y = v.y;
    m.path = [];
  }
  if (m.path.length === 0) {
    const path = planShopPath(room.grid, { x: m.x, y: m.y }, { x: v.targetX, y: v.y }, NPC_FOOTPRINT.radius);
    if (!path || path.length === 0) return { state: { ...v, motion: m }, arrived: true };
    m.path = path;
  }
  const res = stepActorMotion(m, dtMs, { grid: room.grid, groundSpeed: speed, collision: room.npc });
  return { state: { ...v, x: m.x, y: m.y, walkPhase: m.walkPhase, motion: m }, arrived: res.arrived };
}
