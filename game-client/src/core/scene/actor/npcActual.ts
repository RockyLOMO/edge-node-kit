/**
 * 居民的实际位置状态机（纯逻辑，零 DOM）：43 号 R02 / R03 / R08 的落点。
 *
 * 时间线（npcRuntime.ts）是「按真实时间应该在哪」；这里记的是「此刻实际在哪」：
 * - 只有被 disturb 过的居民（被叫住、聊天、让路、被借调）才有实际状态，其余直接读时间线；
 * - 交互结束、借调结束之后，从实际位置走向「此刻时间线上的有效目标」，而不是回到交互前的旧位置，
 *   也不靠累计暂停时间把整条日程往后推；
 * - 跨地图只走成对门户：真实走到门口 → 淡出 → 在对面到达锚点淡入 → 继续走；
 * - 落座先走到长椅前的站位，再滑到座位；门口被玩家占着时改站到门旁（真实位置，不是显示偏移）。
 * - 57 号 §4.3：走路对这张地图登记过的实体几何扫掠（npcRuntime.registerNpcCollision）：树干、荷花池、精确校准的桌椅都挡得住，
 *   不穿透；顶住挤不动 100ms 重规划这一段（规划器会绕开实体），还不动满 600ms 就停下等一会儿再试，不永远顶着推；
 *   接入注册表的动态层——和玩家 / 宠物互为硬碰撞体，门洞里 / 顶满 300ms 时路人让路（玩家永远不让），站着被挤时让开一步。
 * 这里不做渲染，也不决定「该去哪」：目标由 worldNpcs.ts 按时间线或借调站点给出。
 */
import { HUMANOID_RADIUS, NPC_FOOTPRINT, PUSHING_NPC_FOOTPRINT } from '../movement/actorFootprints';
import { canOccupy, type ActorFootprint } from '../navigation/collision';
import type { FacingDir } from '../../types';
import type { Vec2 } from '../../home/roomNav';
import { PET_STUCK_GIVEUP_MS } from '../../actor/petAi';
import {
  REPLAN_DEBOUNCE_MS,
  createActorMotion,
  stepActorMotion,
  stepActorAside,
  syncActorPos,
  type ActorMotion,
  type MotionCollisionContext,
  type MotionStepResult,
} from '../movement/actorMovement';
import { currentGateRevision } from '../mapRegistry';
import { SHARED_DOOR_WAIT_DX, sharedDoorWaitId } from '../town/townHomes';
import { DAY_SECONDS, TOWN_MAP, PORTAL_FADE_SEC, SIT_SEC, npcActorId, npcCollisionOf, npcGridOf, npcSegmentAllowed, npcReentryRoute, npcPortalItinerary, worldRoutePlanner, type NpcPlacement, type NpcTimeline, type RoutePlanner, type SeatInfo } from './npcRuntime';
import { npcProfileFor, type NpcActivityId, type ScheduleStop } from './npcSchedules';
import { routeRemainder } from '../navigation/routeGraph';
import { anchorPoint } from '../navigation/worldAnchors';

const FADE_MS = PORTAL_FADE_SEC * 1000;
const SIT_MS = SIT_SEC * 1000;
/** 门口被玩家占着时，让到门旁多远 */
export const DOOR_CLEARANCE = 44;
const DOOR_SIDE_SHIFT = 64;
/** 规划失败后多久再试一次（门禁可能重新打开） */
const RETRY_MS = 2000;
/** 共用入户门每进一人后的冷却（毫秒）：43 号 §14.2 的 2 秒，与编译器的 APARTMENT_ENTER_COOLDOWN_SEC 是同一条规则 */
export const DOOR_ENTRY_COOLDOWN_MS = 2000;

type DoorDirection = 'exit' | 'enter';
type DoorRequest = { id: string; direction: DoorDirection; since: number };
type DoorLane = { freeAtMs: number; queue: DoorRequest[]; owner?: string };

/** One lane per exterior door, even if one side of the portal is not mounted. */
export class SharedDoorGate {
  private readonly doors = new Map<string, DoorLane>();

  constructor(
    private readonly doorIds: readonly string[],
    readonly cooldownMs: number = DOOR_ENTRY_COOLDOWN_MS,
  ) {}

  has(anchorId: string): boolean {
    return this.doorIds.includes(anchorId);
  }

  queueOf(anchorId: string): readonly string[] {
    return this.doors.get(anchorId)?.queue.map((r) => r.id) ?? [];
  }

  /** A blocked destination queues the source without locking the other end. */
  request(anchorId: string, npcId: string, nowMs: number, direction: DoorDirection = 'enter', ready = true, paired = false): boolean {
    if (!paired && !this.has(anchorId)) return true;
    const door: DoorLane = this.doors.get(anchorId) ?? { freeAtMs: -Infinity, queue: [] };
    this.doors.set(anchorId, door);
    if (door.owner === npcId) return true;
    if (!door.queue.some((r) => r.id === npcId)) {
      door.queue.push({ id: npcId, direction, since: nowMs });
      door.queue.sort((a, b) => Number(a.direction === 'enter') - Number(b.direction === 'enter') ||
        a.since - b.since || a.id.localeCompare(b.id));
      // Leave one tick for a simultaneous opposing exit to register.
      if (paired && direction === 'enter') return false;
    }
    if (!ready || door.owner || door.queue[0]?.id !== npcId || nowMs < door.freeAtMs) return false;
    door.queue.shift();
    if (paired) door.owner = npcId;
    door.freeAtMs = nowMs + (paired ? FADE_MS : this.cooldownMs);
    return true;
  }

  forget(npcId: string): void {
    for (const door of this.doors.values()) {
      const i = door.queue.findIndex((r) => r.id === npcId);
      if (i >= 0) door.queue.splice(i, 1);
      if (door.owner === npcId) door.owner = undefined;
    }
  }

  reset(): void { this.doors.clear(); }
}

/** All map-to-map landings (including vehicle doors) use the same live geometry. */
export function canNpcLand(npcId: string, mapId: string, point: Vec2, player?: ActualEnv['player']): boolean {
  const collision = npcCollisionOf(mapId);
  const footprint = collision?.footprint ?? NPC_FOOTPRINT;
  const r = footprint.radius;
  if (player?.mapId === mapId && Math.hypot(point.x - player.x, point.y - player.y) < r + HUMANOID_RADIUS) return false;
  if (!collision) return true;
  const bounds = { minX: point.x - r, minY: point.y - r, maxX: point.x + r, maxY: point.y + r };
  const ignore = new Set(collision.ignoreInstanceIds);
  ignore.add(npcActorId(npcId));
  return canOccupy(point, footprint, collision.registry.queryMapColliders(mapId, bounds, { includeDynamic: true }), ignore);
}

export interface NpcDestination {
  /** 目标身份：变了才重新规划 */
  readonly key: string;
  readonly mapId: string;
  readonly x: number;
  readonly y: number;
  readonly anchorId: string;
  readonly facing: FacingDir;
  readonly activity: NpcActivityId;
  /** 到位之后：stay 原地做事；hide 淡出离场 */
  readonly then: 'stay' | 'hide';
  /** 落座：走到长椅前的站位后坐到座位 */
  readonly seat?: SeatInfo;
}

interface Waypoint {
  readonly mapId: string;
  readonly x: number;
  readonly y: number;
  readonly facing: FacingDir;
  /** 走到这里之后经成对门户去下一段 */
  readonly portal?: { readonly door: string; readonly mapId: string; readonly x: number; readonly y: number; readonly facing: FacingDir };
  readonly final?: NpcDestination;
}

export interface NpcActual {
  readonly npcId: string;
  readonly home?: { doorId: string; unitId: string };
  /** 所在地图；不在场（在家 / 已离场）时为空串 */
  mapId: string;
  motion: ActorMotion;
  stage: 'hidden' | 'present' | 'fading_out' | 'fading_in';
  alpha: number;
  fadeLeftMs: number;
  /** 不在场时记着从哪儿消失的，下次从那里淡入 */
  hiddenAt: { anchorId?: string; mapId: string; x: number; y: number } | null;
  /** 淡出后经门户到达的点 */
  portalTo: { mapId: string; x: number; y: number; facing: FacingDir } | null;
  dest: NpcDestination | null;
  /** 剩余路段（每段走到一个点；门户段带 portal） */
  route: Waypoint[];
  activity: NpcActivityId;
  seat: SeatInfo | null;
  seatPos: Vec2 | null;
  /** 落座进度 0..1；1 = 已坐稳 */
  sitK: number;
  /**
   * 66 号 T11：从座位起身的受控姿态过渡（座位 → 椅前站位，落座那一小段的反向）。
   * 过渡期间不算走路（不报 walk）：位移按步速上限推进，走完再沿「从椅前站位规划」的路线起步，
   * 否则从座位（在椅子的碰撞体里）直接起步会把第一帧走路位置报进实体格里、扫掠也会从重叠开始。
   */
  rising?: { readonly to: Vec2; readonly speed: number } | null;
  walking: boolean;
  /** 规划失败的原因（诊断用；null = 正常） */
  stuck: string | null;
  retryAtMs: number;
  /** 规划时的门禁版本；变了就重新规划 */
  gateRev: number;
  /** 是否已经走到当前目标（没到之前不宣称「在岗 / 到位」） */
  arrived: boolean;
  /** 到了共用入户门口但门还没空：停在真实位置排队，冷却完才淡出进屋 */
  waitingForDoor: boolean;
  /** Bounded 250, 500, 1000, 2000 ms polling, measured by the world service's real clock. */
  doorRetry?: { at: number; delay: number };
  /** 到达最终目标的次数（上层据此推进借调站点） */
  arrivals: number;
  lastTickMs: number;
  /** 57 号 §2.3：上一次真正推进的时刻（env.nowMs）；同一毫秒不再推进第二次（同一角色不被两个层各 tick 一次） */
  steppedAtMs: number | null;
  /** 57 号 §4.3：顶住实体 / 角色不动的累计时间（毫秒）和有没有重规划过；满 100ms 重规划、满 600ms 停下等一会儿 */
  stallMs: number;
  stalledReplanned: boolean;
  /** 57 号 §4.3 / §4.5：这一刻走路用的碰撞上下文（这张地图登记的那份 + 自己的动态层 id）；地图没登记 = null */
  collision: MotionCollisionContext | null;
  collisionSource: MotionCollisionContext | undefined;
}

export interface ActualEnv {
  readonly marketDoors?: import('../supermarket/marketDoors').MarketDoors;
  readonly marketVisitPermit?: boolean;
  readonly marketNpcTrolley?: boolean;
  /** 顾客自己推着的购物车（与员工补货车 marketNpcTrolley 分开：归属不同，但碰撞/门禁同用推车半径） */
  readonly marketNpcCart?: boolean;
  readonly nowMs: number;
  readonly dtMs: number;
  /** 步速（世界单位 / 秒） */
  readonly speed: number;
  readonly planner?: RoutePlanner;
  /** 玩家此刻的位置（只在同一张地图上有意义） */
  readonly player?: { readonly mapId: string; readonly x: number; readonly y: number } | null;
  /** 共用入户门的门闸（公寓十四户一扇门）；省略 = 不限流 */
  readonly doorGate?: SharedDoorGate;
}

/** 是否持车（购物车 / 补货车）：实际移动、门闸等待和路线规划共用这一份身位判定 */
function carriedFootprintOf(env: Pick<ActualEnv, 'marketNpcCart' | 'marketNpcTrolley'>): ActorFootprint | undefined {
  return env.marketNpcTrolley || env.marketNpcCart ? PUSHING_NPC_FOOTPRINT : undefined;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** 目标带座位时：走到长椅前的站位，座位点单独记 */
function resolveSeat(a: NpcActual, dest: NpcDestination): NpcDestination {
  if (!dest.seat) {
    a.seat = null;
    a.seatPos = null;
    return dest;
  }
  const approach = anchorPoint(dest.mapId, `${dest.seat.benchId}_approach`);
  const seat = anchorPoint(dest.mapId, `${dest.seat.benchId}_seat_${dest.seat.seat}`);
  if (!approach || !seat) {
    a.seat = null;
    a.seatPos = null;
    return dest;
  }
  a.seat = dest.seat;
  a.seatPos = { x: seat.x, y: seat.y };
  return { ...dest, x: approach.x, y: approach.y, anchorId: approach.id };
}

/** 座位被占：改站到 fallback（真实锚点） */
export function withSeatFallback(dest: NpcDestination): NpcDestination {
  if (!dest.seat) return dest;
  const fallback = anchorPoint(dest.mapId, dest.seat.fallback);
  if (!fallback) return dest;
  return { ...dest, x: fallback.x, y: fallback.y, anchorId: fallback.id, facing: fallback.facing ?? dest.facing, seat: undefined };
}

/** 门口被玩家占着：站到门旁（真实位置） */
function besidePlayer(mapId: string, x: number, y: number, player: ActualEnv['player']): Vec2 {
  if (!player || player.mapId !== mapId) return { x, y };
  if (Math.hypot(player.x - x, player.y - y) >= DOOR_CLEARANCE) return { x, y };
  return { x: x + (player.x <= x ? DOOR_SIDE_SHIFT : -DOOR_SIDE_SHIFT), y };
}

function planLeg(a: NpcActual, env: ActualEnv, standFrom: Vec2 | null = null, fromOverride: Vec2 | null = null): void {
  const wp = a.route[0];
  if (!wp) return;
  const planner = env.planner ?? worldRoutePlanner;
  const profile = npcProfileFor(a.npcId, wp.mapId);
  const carried = carriedFootprintOf(env);
  const from = fromOverride ?? { x: a.motion.x, y: a.motion.y };
  const target = wp.portal || wp.final?.then === 'hide' ? besidePlayer(wp.mapId, wp.x, wp.y, env.player) : { x: wp.x, y: wp.y };
  const plan = (start: Vec2, end: Vec2) =>
    carried ? planner.plan(wp.mapId, start, end, profile, carried) : planner.plan(wp.mapId, start, end, profile);
  let route = plan(from, target);
  if (!route && target.x !== wp.x) route = plan(from, { x: wp.x, y: wp.y });
  if (!route && standFrom) {
    // 从座位上起身：先走回椅前站位（落座那一小段的反向），再按正常路线走
    const after = plan(standFrom, target);
    if (after) {
      let length = Math.hypot(standFrom.x - from.x, standFrom.y - from.y);
      for (let i = 1; i < after.pts.length; i++) length += Math.hypot(after.pts[i].x - after.pts[i - 1].x, after.pts[i].y - after.pts[i - 1].y);
      route = { pts: [from, ...after.pts], length };
    }
  }
  a.gateRev = currentGateRevision();
  if (!route) {
    a.stuck = `no route ${wp.mapId} (${from.x.toFixed(0)},${from.y.toFixed(0)}) -> (${wp.x.toFixed(0)},${wp.y.toFixed(0)}) as ${profile}`;
    a.retryAtMs = env.nowMs + RETRY_MS;
    a.motion.path = [];
    a.walking = false;
    return;
  }
  a.stuck = null;
  a.motion.path = route.pts.slice(1);
  a.walking = a.motion.path.length > 0;
}

/** 从当前位置（或消失点）到 dest 的整条路：同图一段，跨图按门户序列展开 */
function planFrom(a: NpcActual, env: ActualEnv, keepPath: readonly Vec2[] | null, standFrom: Vec2 | null = null, departureAt: Vec2 | null = null): void {
  a.route = [];
  a.stuck = null;
  a.sitK = 0;
  a.waitingForDoor = false;
  if (!a.dest) {
    a.motion.path = [];
    a.walking = false;
    return;
  }
  const dest = a.dest;
  // 出发点：已经隐去（hidden）或有跨图门户正在淡出（fading_out + portalTo）时，这一趟仍会走完、落点在对面地图，
  // 从那里再展开到 dest 的路线（同图新目标在 setDestination 中会取消可以原地继续的淡出；必须从超市入口重进时沿原门户继续）
  const hidden = a.stage === 'hidden' ? a.hiddenAt : a.stage === 'fading_out' && a.portalTo ? { mapId: a.portalTo.mapId, x: a.portalTo.x, y: a.portalTo.y } : null;
  // The same home can span multiple schedule legs (for example across midnight).
  // Retargeting another offstage leg at that door must not reintroduce the resident.
  if (a.stage === 'hidden' && hidden && dest.then === 'hide' && dest.mapId === hidden.mapId &&
      (dest.anchorId === a.hiddenAt?.anchorId || Math.hypot(dest.x - hidden.x, dest.y - hidden.y) < 1e-6)) return;
  const fromMap = hidden ? hidden.mapId : a.mapId;
  if (!fromMap) {
    a.stuck = 'no position to start from';
    a.retryAtMs = env.nowMs + RETRY_MS;
    return;
  }
  // 起身过渡中：路线从椅前站位（departureAt）开始规划；过渡结束后实际位置正好落在那里，再从那里起步
  const departure = departureAt ?? hidden ?? a.motion;
  const portals = npcPortalItinerary({ x: departure.x, y: departure.y, mapId: fromMap }, dest, npcProfileFor(a.npcId, fromMap));
  if (!portals) {
    a.stuck = `no portal ${fromMap} -> ${dest.mapId}`;
    a.retryAtMs = env.nowMs + RETRY_MS;
    return;
  }
  for (const portal of portals) {
    const out = anchorPoint(portal.from.mapId, portal.from.anchorId);
    const inside = anchorPoint(portal.to.mapId, portal.to.anchorId);
    if (!out || !inside) {
      a.stuck = `broken portal ${portal.id}`;
      a.retryAtMs = env.nowMs + RETRY_MS;
      return;
    }
    a.route.push({
      mapId: out.mapId, x: out.x, y: out.y, facing: out.facing ?? 'up',
      portal: {
        door: out.mapId === TOWN_MAP ? out.id : inside.id,
        mapId: inside.mapId, x: inside.x, y: inside.y, facing: inside.facing ?? 'down',
      },
    });
  }
  a.route.push({ mapId: dest.mapId, x: dest.x, y: dest.y, facing: dest.facing, final: dest });
  // 没被挪动过、仍在原路线上：沿剩下的拐点继续，不另规划一条路
  if (keepPath && a.route.length === 1 && !hidden) {
    a.motion.path = keepPath.map((p) => ({ x: p.x, y: p.y }));
    a.walking = a.motion.path.length > 0;
    a.gateRev = currentGateRevision();
    return;
  }
  if (hidden) {
    // 先在消失点淡入，再走（路径等出场后再规划）
    a.motion.path = [];
    a.walking = false;
    return;
  }
  planLeg(a, env, standFrom, departureAt);
}

/**
 * 正在淡出的角色（去对面地图的门户，或走到出口正要隐去）被给了同一张地图里的新目标：取消这次淡出，原地淡回来。
 * 跨图门户尤其不能放着走完——淡出结束会把实际位置送进对面地图，路线却按当前地图规划，人就再也走不到新目标
 * （59 号超市工单：上一单的顾客刚走出店、日程正要过门回小镇，新一单又是她；50–60 集成验收 2026-12-17）。
 */
function cancelFadeOut(a: NpcActual): void {
  a.portalTo = null;
  a.stage = 'fading_in';
  a.fadeLeftMs = (1 - clamp01(a.alpha)) * FADE_MS;
}

/** 设定新目标（目标身份变了、或借调 / 恢复时调用） */
export function setDestination(a: NpcActual, dest: NpcDestination, env: ActualEnv, keepPath: readonly Vec2[] | null = null): void {
  // 新目标就在当前这张地图：还在淡出就取消淡出（不跨图过门、也不隐去），淡回来直接走向它
  if (a.stage === 'fading_out' && dest.mapId === a.mapId) {
    const reentry = npcReentryRoute({ x: a.motion.x, y: a.motion.y, mapId: a.mapId }, dest, npcProfileFor(a.npcId, a.mapId));
    const landing = reentry ? anchorPoint(reentry.exit.to.mapId, reentry.exit.to.anchorId) : null;
    const alreadyLeavingByReentryExit = landing && a.portalTo?.mapId === landing.mapId
      && a.portalTo.x === landing.x && a.portalTo.y === landing.y;
    if (!alreadyLeavingByReentryExit) { cancelFadeOut(a); env.doorGate?.forget(a.npcId); }
  }
  if (a.waitingForDoor && !a.portalTo) {
    env.doorGate?.forget(a.npcId);
    a.doorRetry = undefined;
  }
  // 此刻正坐在座位上（或落座途中）：换目标时先起身走回椅前站位（落座那一小段的反向）。
  // 66 号 T11：租约 / 座位丢失后 releaseLease 会把 dest 清空，座位还在身上——仍按座位约定的 approach 锚点起身，
  // 否则从座位（家具碰撞体里）直接规划会无路可走、人卡在椅子上；也不能把座位 → 站位这段报成 walk（那几帧位置在椅子里）。
  const seatedApproach = a.seat && a.seatPos && a.sitK > 0
    ? (a.dest ? { x: a.dest.x, y: a.dest.y } : anchorPoint(a.mapId, `${a.seat.benchId}_approach`))
    : null;
  const continuingRise = a.rising ?? null;
  const riseTo = continuingRise ? continuingRise.to : (seatedApproach && a.stage === 'present' ? seatedApproach : null);
  const riseDistance = riseTo ? Math.hypot(riseTo.x - a.motion.x, riseTo.y - a.motion.y) : 0;
  if (riseTo && riseDistance > 1e-6) {
    // 起身过渡：速度不超过步速（每帧位移 ≤ speed × dt），也不快于落座那 0.35 秒的节奏；路线从现在的位置（站位）规划
    a.rising = continuingRise ?? {
      to: { x: riseTo.x, y: riseTo.y },
      speed: Math.min(Math.max(1, env.speed), riseDistance / SIT_SEC),
    };
    a.dest = resolveSeat(a, dest);
    a.arrived = false;
    planFrom(a, env, null, null, riseTo);
    if (a.stuck) a.motion.path = [];
    a.walking = false;
    return;
  }
  a.rising = null;
  const standFrom = seatedApproach;
  a.dest = resolveSeat(a, dest);
  a.arrived = false;
  planFrom(a, env, keepPath, standFrom);
}

/** 到家：门口淡出（不宣称到位；进屋后由上层按时间线处理） */
function enterHome(a: NpcActual, wp: Waypoint): void {
  const final = wp.final!;
  a.route.shift();
  a.walking = false;
  a.activity = final.activity;
  a.motion.facingDir = final.facing;
  a.motion.facing = final.facing === 'left' ? -1 : 1;
  a.portalTo = null;
  a.stage = 'fading_out';
  a.fadeLeftMs = FADE_MS;
}

function retryDoor(a: NpcActual, env: ActualEnv): void {
  const delay = Math.min(RETRY_MS, (a.doorRetry?.delay ?? 125) * 2);
  a.waitingForDoor = true;
  a.doorRetry = { delay, at: env.nowMs + delay };
  a.stuck = null;
}

/** A legal side landing breaks an opposing resident standoff without walking through the building. */
function landingFor(a: NpcActual, env: ActualEnv, to: Vec2 & { mapId: string; anchorId?: string }): Vec2 | null {
  if (canNpcLand(a.npcId, to.mapId, to, env.player)) return to;
  if (to.mapId !== TOWN_MAP || (a.doorRetry?.delay ?? 0) < 500) return null;
  const door = to.anchorId;
  const alternatives = door && env.doorGate?.has(door)
    ? SHARED_DOOR_WAIT_DX.map((_, i) => anchorPoint(to.mapId, sharedDoorWaitId(door, i)))
    : [DOOR_SIDE_SHIFT, -DOOR_SIDE_SHIFT].map(dx => ({ x: to.x + dx, y: to.y }));
  for (const point of alternatives) {
    if (!point || !canNpcLand(a.npcId, to.mapId, point, env.player)) continue;
    const path = (env.planner ?? worldRoutePlanner).plan(to.mapId, to, point, npcProfileFor(a.npcId, to.mapId));
    if (path && path.length <= DOOR_SIDE_SHIFT * 2) return point;
  }
  return null;
}

function onArrive(a: NpcActual, env: ActualEnv): void {
  const wp = a.route[0];
  a.walking = false;
  if (!wp) return;
  if (wp.final?.then === 'hide' && env.doorGate?.has(wp.final.anchorId)) {
    // 共用的入户门（公寓）：按到达先后排队，门冷却完才淡出进屋；没轮到就停在真实位置
    if (!env.doorGate.request(wp.final.anchorId, a.npcId, env.nowMs)) {
      a.waitingForDoor = true;
      return;
    }
    enterHome(a, wp);
    return;
  }
  if (wp.portal) {
    const to = wp.portal;
    const point = landingFor(a, env, to);
    const direction = to.mapId === TOWN_MAP ? 'exit' : 'enter';
    const granted = env.doorGate?.request(to.door, a.npcId, env.nowMs, direction, !!point, true);
    if (!point || granted === false) { retryDoor(a, env); return; }
    a.waitingForDoor = false;
    a.doorRetry = undefined;
    a.route.shift();
    a.portalTo = { ...to, x: point.x, y: point.y };
    a.stage = 'fading_out';
    a.fadeLeftMs = FADE_MS;
    return;
  }
  a.route.shift();
  if (wp.final) {
    a.activity = wp.final.activity;
    a.motion.facingDir = wp.final.facing;
    a.motion.facing = wp.final.facing === 'left' ? -1 : 1;
    if (wp.final.then === 'hide') {
      a.portalTo = null;
      a.stage = 'fading_out';
      a.fadeLeftMs = FADE_MS;
      return;
    }
    a.arrived = true;
    a.arrivals++;
  }
  if (a.route.length) planLeg(a, env);
}

/** 57 号 §4.3：这位居民此刻走路用的碰撞上下文：这张地图登记的那份（npcRuntime）带上自己的动态层 id；地图没登记 = null */
function collisionFor(a: NpcActual): MotionCollisionContext | null {
  const source = npcCollisionOf(a.mapId);
  if (!source) {
    a.collision = null;
    a.collisionSource = undefined;
    return null;
  }
  if (source !== a.collisionSource) {
    a.collisionSource = source;
    a.collision = { ...source, actorId: npcActorId(a.npcId) };
  }
  return a.collision;
}

function npcMotionCollision(a: NpcActual, env: ActualEnv, profile: ReturnType<typeof npcProfileFor>): MotionCollisionContext | undefined {
  const collision = collisionFor(a) ?? undefined;
  const doors = env.marketDoors;
  if (!collision || a.mapId !== 'supermarket' || !doors) return collision;
  const id = npcActorId(a.npcId);
  const footprint = carriedFootprintOf(env) ?? collision.footprint;
  return {
    ...collision, footprint,
    segmentAllowed: (from, to) => npcSegmentAllowed(a.mapId, profile, from, to, env.marketVisitPermit, footprint.radius) &&
      !doors.blocks(id, from, to, footprint.radius),
  };
}

/** 不在场了（淡出完成）：从注册表的动态层摘掉，不留一个谁也看不见的身体 */
export function releaseNpcActor(a: NpcActual): void {
  // A timeline actor may board before its first actual movement tick.
  const registry = a.collision?.registry ?? npcCollisionOf(a.mapId)?.registry;
  registry?.removeActor(npcActorId(a.npcId));
  a.collision = null;
  a.collisionSource = undefined;
}

/** Register the new footprint immediately, including when two occupants alight on one tick. */
export function landNpcActor(a: NpcActual, mapId: string, point: Vec2, facing: FacingDir): void {
  a.mapId = mapId;
  a.motion = createActorMotion(point, facing);
  syncActorPos(a.motion, collisionFor(a) ?? undefined);
}

/** 57 号 §4.3：顶住实体 / 别的角色挤不动：满 REPLAN_DEBOUNCE_MS 按当前位置重规划这一段，再满 PET_STUCK_GIVEUP_MS 停下等一会儿再试 */
function trackNpcStall(a: NpcActual, step: MotionStepResult, dt: number, env: ActualEnv): void {
  if (!step.replanNeeded) {
    // 真的往前了（哪怕贴着滑）：被挡计时从头算
    a.stallMs = 0;
    a.stalledReplanned = false;
    return;
  }
  a.stallMs += dt;
  if (a.stalledReplanned) {
    if (a.stallMs >= PET_STUCK_GIVEUP_MS) {
      a.motion.path = [];
      a.walking = false;
      a.stuck = `blocked by ${step.replanReason ?? 'entity'} at (${a.motion.x.toFixed(0)}, ${a.motion.y.toFixed(0)})`;
      a.retryAtMs = env.nowMs + RETRY_MS;
      a.stallMs = 0;
      a.stalledReplanned = false;
    }
    return;
  }
  if (a.stallMs >= REPLAN_DEBOUNCE_MS) {
    a.stalledReplanned = true;
    planLeg(a, env);
  }
}

/** 推进一帧：走路、淡入淡出、过门、落座；被暂停时上层根本不调用 */
export function stepNpcActual(a: NpcActual, env: ActualEnv): void {
  const dt = Math.max(0, env.dtMs);
  a.lastTickMs = env.nowMs;
  // 57 号 §2.3：同一毫秒同一角色只推进一次（场景和投影层各 tick 一遍就会双倍走）
  if (dt > 0 && a.steppedAtMs === env.nowMs) return;
  if (a.stage === 'fading_out') {
    a.fadeLeftMs -= dt;
    a.alpha = clamp01(a.fadeLeftMs / FADE_MS);
    if (a.fadeLeftMs <= 0) {
      if (a.portalTo) {
        const to = a.portalTo;
        // The player or a pet can enter the landing during the fade. Cancel the reservation,
        // restore the source and retry there rather than committing two bodies to one point.
        env.doorGate?.forget(a.npcId);
        if (!canNpcLand(a.npcId, to.mapId, to, env.player)) {
          a.stage = 'present';
          a.portalTo = null;
          a.alpha = 1;
          planFrom(a, env, null);
          if (a.route[0]?.portal) retryDoor(a, env);
          return;
        }
        releaseNpcActor(a);
        landNpcActor(a, to.mapId, to, to.facing);
        a.portalTo = null;
        a.stage = 'fading_in';
        a.fadeLeftMs = FADE_MS;
        a.alpha = 0;
      } else {
        releaseNpcActor(a);
        a.hiddenAt = { anchorId: a.dest?.anchorId, mapId: a.mapId, x: a.motion.x, y: a.motion.y };
        a.stage = 'hidden';
        a.mapId = '';
        a.alpha = 0;
        a.motion.path = [];
        a.walking = false;
        a.sitK = 0;
      }
    }
    if (dt > 0) a.steppedAtMs = env.nowMs;
    return;
  }
  if (a.stage === 'fading_in') {
    a.fadeLeftMs -= dt;
    a.alpha = 1 - clamp01(a.fadeLeftMs / FADE_MS);
    if (a.fadeLeftMs <= 0) {
      a.stage = 'present';
      a.alpha = 1;
    }
    if (dt > 0) a.steppedAtMs = env.nowMs;
    return;
  }
  if (a.stage === 'hidden') {
    if (a.route.length && a.hiddenAt) {
      if (a.doorRetry && env.nowMs < a.doorRetry.at) return;
      const origin = a.hiddenAt;
      const point = landingFor(a, env, origin);
      if ((origin.anchorId && env.doorGate?.request(origin.anchorId, a.npcId, env.nowMs, 'exit', !!point) === false) || !point) {
        retryDoor(a, env);
        return;
      }
      a.waitingForDoor = false;
      a.doorRetry = undefined;
      landNpcActor(a, origin.mapId, point, 'down');
      a.stage = 'fading_in';
      a.fadeLeftMs = FADE_MS;
      a.alpha = 0;
    }
    if (dt > 0) a.steppedAtMs = env.nowMs;
    return;
  }
  if (dt > 0) a.steppedAtMs = env.nowMs;
  if (a.rising) {
    // 66 号 T11：从座位起身的受控姿态过渡（落座的反向）：沿直线走到椅前站位，位移不超过 speed × dt；
    // 到位后下一帧再从站位沿已规划好的路线起步。期间不算走路（不报 walk），脚下位置合法地移出家具碰撞格。
    const rise = a.rising;
    const dx = rise.to.x - a.motion.x;
    const dy = rise.to.y - a.motion.y;
    const dist = Math.hypot(dx, dy);
    const step = dt > 0 ? (rise.speed * dt) / 1000 : 0;
    if (dist <= step + 1e-9) {
      a.motion.x = rise.to.x;
      a.motion.y = rise.to.y;
      a.rising = null;
    } else if (dist > 0) {
      a.motion.x += (dx / dist) * step;
      a.motion.y += (dy / dist) * step;
    }
    a.walking = false;
    syncActorPos(a.motion, collisionFor(a) ?? undefined);
    return;
  }
  if (a.gateRev !== currentGateRevision() && a.dest) {
    // 门禁状态变了：按新规则重新规划，不带着旧路线硬闯
    planFrom(a, env, null);
  }
  if (a.waitingForDoor) {
    if (a.doorRetry && env.nowMs < a.doorRetry.at) return;
    if (a.route[0]?.portal) { onArrive(a, env); return; }
    // 住宅同向排队按到达先后分配。
    const wp = a.route[0];
    if (wp?.final && env.doorGate?.has(wp.final.anchorId) && !env.doorGate.request(wp.final.anchorId, a.npcId, env.nowMs)) return;
    a.waitingForDoor = false;
    if (wp?.final) {
      enterHome(a, wp);
      return;
    }
    planFrom(a, env, null);
    return;
  }
  if (a.motion.path.length) {
    // 带上这张地图的导航格：不带网格时 stepActorMotion 会按「我的小屋」的地板范围夹坐标，
    // 镇上 / 店里的人第一步就被夹到小屋地板的角上（整段瞬移）。
    // 57 号 §4.3：再带上这张地图登记的实体几何——树干、荷花池、桌椅都挡得住，不穿透
    const doors = a.mapId === 'supermarket' ? env.marketDoors : undefined;
    const actorId = npcActorId(a.npcId);
    const radius = carriedFootprintOf(env)?.radius ?? HUMANOID_RADIUS;
    if (doors?.waits(actorId, a.motion, a.motion.path, radius)) {
      a.walking = false;
      return;
    }
    const profile = npcProfileFor(a.npcId, a.mapId);
    const step = stepActorMotion(a.motion, dt, {
      walkSpeed: env.speed, grid: npcGridOf(a.mapId, profile),
      collision: npcMotionCollision(a, env, profile),
    });
    if (!step.arrived) {
      a.walking = true;
      trackNpcStall(a, step, dt, env);
      return;
    }
    onArrive(a, env);
    return;
  }
  a.walking = false;
  if (a.route.length) {
    // 这段路还没有路径（刚从消失点淡入，或上次没规划成功）：规划一次，失败就隔一会儿再试
    if (!a.stuck || env.nowMs >= a.retryAtMs) {
      planLeg(a, env);
      // 规划出来是空的：人已经站在这一站上（目的地正好是格心）。直接算到了——
      // 否则会一直原地空转，门口的人永远不去敲门禁、借调的人永远不算到位
      if (!a.stuck && !a.motion.path.length) onArrive(a, env);
    }
    return;
  }
  if (a.stuck) {
    if (env.nowMs >= a.retryAtMs) planFrom(a, env, null);
    return;
  }
  if (a.seat && a.seatPos && a.sitK < 1 && a.arrived) {
    a.sitK = Math.min(1, a.sitK + dt / SIT_MS);
    const from = { x: a.dest?.x ?? a.motion.x, y: a.dest?.y ?? a.motion.y };
    a.motion.x = from.x + (a.seatPos.x - from.x) * a.sitK;
    a.motion.y = from.y + (a.seatPos.y - from.y) * a.sitK;
    // 落座是受控的姿态过渡（合法的直接写坐标）：动态层里的身体跟着滑到座位上
    syncActorPos(a.motion, a.collision ?? undefined);
    if (a.sitK >= 1) {
      a.arrived = true;
      a.arrivals++;
    }
    return;
  }
  const profile = npcProfileFor(a.npcId, a.mapId);
  const collision = npcMotionCollision(a, env, profile);
  if (!(a.seat && a.sitK >= 1) && collision) {
    // 57 号 §4.5：站着做事的人被玩家挤到、或在门洞里该让路：顺着接触法线让开一步（下一步照常扫掠）
    if (stepActorAside(a.motion, dt, collision)) {
      stepActorMotion(a.motion, dt, { walkSpeed: env.speed, grid: npcGridOf(a.mapId, profile), collision });
    }
  }
}

/** 按时间线此刻的段给出「应该去的那个点」：被叫住之后就走这里 */
export function scheduledDestination(timeline: NpcTimeline, p: NpcPlacement): NpcDestination {
  const legs = timeline.legs;
  let i = p.legIndex;
  let leg = p.circuitKey === undefined ? legs[i] : p.leg;
  // 淡出段的真正目标是下一段（对面地图的到达锚点）；落座段的目标是紧接着的座位停留段
  if (p.circuitKey === undefined && ((leg?.kind === 'fade' && leg.dir === 'out' && legs[i + 1]) || (leg?.kind === 'sit' && legs[i + 1]))) {
    i += 1;
    leg = legs[i];
  }
  if (!leg) return { key: 'none', mapId: timeline.legs[0]?.kind === 'offstage' ? timeline.legs[0].at.mapId : 'town', x: 0, y: 0, anchorId: '', facing: 'down', activity: 'rest', then: 'hide' };
  const key = p.circuitKey === undefined ? `s${i}` : `c${p.circuitKey}`;
  switch (leg.kind) {
    case 'walk':
      return { key, mapId: leg.mapId, x: leg.to.x, y: leg.to.y, anchorId: leg.to.anchorId, facing: leg.to.facing ?? 'down', activity: 'leave', then: 'stay' };
    case 'act':
      return { key, mapId: leg.mapId, x: leg.at.x, y: leg.at.y, anchorId: leg.at.anchorId, facing: leg.facing, activity: leg.activity, then: 'stay', ...(leg.seat ? { seat: leg.seat } : {}) };
    case 'sit':
      return { key, mapId: leg.mapId, x: leg.from.x, y: leg.from.y, anchorId: leg.from.anchorId, facing: leg.facing, activity: leg.activity, then: 'stay', seat: leg.seat };
    case 'fade':
      return { key, mapId: leg.mapId, x: leg.at.x, y: leg.at.y, anchorId: leg.at.anchorId, facing: leg.at.facing ?? 'down', activity: 'leave', then: 'stay' };
    default:
      return { key, mapId: leg.at.mapId, x: leg.at.x, y: leg.at.y, anchorId: leg.at.anchorId, facing: 'up', activity: 'leave', then: 'hide' };
  }
}

/**
 * 从时间线上的一个位置建立实际状态：此刻没被挪动过，所以位置、朝向、不透明度都取时间线，
 * 正在走的沿原路线继续。之后每一步的真实位移都由 stepNpcActual 推进。
 */
export function createNpcActual(npcId: string, timeline: NpcTimeline, p: NpcPlacement, env: ActualEnv): NpcActual {
  const leg = p.leg;
  const offstage = p.kind === 'offstage';
  const a: NpcActual = {
    npcId,
    ...(timeline.homeUnitId ? { home: { doorId: timeline.homeExit, unitId: timeline.homeUnitId } } : {}),
    mapId: offstage ? '' : (p.mapId ?? (leg.kind === 'offstage' ? leg.at.mapId : 'town')),
    motion: createActorMotion({ x: p.x, y: p.y }, p.facing),
    stage: offstage ? 'hidden' : 'present',
    alpha: offstage ? 0 : p.alpha,
    fadeLeftMs: 0,
    hiddenAt: offstage ? { anchorId: leg.kind === 'offstage' ? leg.at.anchorId : undefined, mapId: p.mapId ?? (leg.kind === 'offstage' ? leg.at.mapId : 'town'), x: p.x, y: p.y } : null,
    portalTo: null,
    dest: null,
    route: [],
    activity: p.activity ?? 'leave',
    seat: null,
    seatPos: null,
    sitK: p.kind === 'act' && p.seat ? 1 : 0,
    rising: null,
    walking: false,
    stuck: null,
    retryAtMs: 0,
    gateRev: currentGateRevision(),
    arrived: false,
    waitingForDoor: false,
    arrivals: 0,
    lastTickMs: env.nowMs,
    steppedAtMs: null,
    stallMs: 0,
    stalledReplanned: false,
    collision: null,
    collisionSource: undefined,
  };
  const dest = scheduledDestination(timeline, p);
  let keep: Vec2[] | null = null;
  if (p.kind === 'walk' && leg.kind === 'walk' && leg.mapId === dest.mapId) {
    keep = routeRemainder(leg.pts, p.walkDistance ?? 0, { x: p.x, y: p.y });
  }
  setDestination(a, dest, env, keep);
  if (p.kind === 'act' && p.seat && a.seatPos) {
    // 已经在座位上：保持坐姿，不再规划回站位（座位在长椅的碰撞范围里，规划出来的只会是「走不到」）
    a.route = [];
    a.stuck = null;
    a.motion.x = a.seatPos.x;
    a.motion.y = a.seatPos.y;
    a.sitK = 1;
    a.arrived = true;
    a.motion.path = [];
    a.walking = false;
  }
  return a;
}

/** 实际状态此刻的投影（与时间线投影同一形状，场景层不用区分来源）；leased = 被业务借走后离场（不在家） */
export function actualPlacement(a: NpcActual, scheduled: NpcPlacement | null, entryId: string, leased = false): NpcPlacement {
  const legIndex = scheduled?.legIndex ?? 0;
  const at = { mapId: a.mapId || (a.hiddenAt?.mapId ?? 'town'), anchorId: a.dest?.anchorId ?? '', x: a.motion.x, y: a.motion.y, facing: a.motion.facingDir };
  if (a.stage === 'hidden') {
    const hideAt = a.hiddenAt ?? at;
    // The actual doorway owns this resident until departure succeeds, even after the planned start.
    const unitId = !leased && a.home && hideAt.anchorId === a.home.doorId ? a.home.unitId : undefined;
    return {
      kind: 'offstage', mapId: null, x: hideAt.x, y: hideAt.y, facing: 'down', alpha: 1,
      leg: { kind: 'offstage', at: { mapId: hideAt.mapId, anchorId: hideAt.anchorId ?? '', x: hideAt.x, y: hideAt.y }, start: 0, end: DAY_SECONDS, entryId, ...(unitId ? { unitId } : {}) },
      legIndex, entryId,
    };
  }
  if (a.stage === 'fading_out' || a.stage === 'fading_in') {
    return {
      kind: 'fade', mapId: a.mapId, x: a.motion.x, y: a.motion.y, facing: a.stage === 'fading_out' ? 'up' : a.motion.facingDir, alpha: a.alpha,
      leg: { kind: 'fade', mapId: a.mapId, at, dir: a.stage === 'fading_out' ? 'out' : 'in', start: 0, end: PORTAL_FADE_SEC, entryId },
      legIndex, entryId,
    };
  }
  if (a.walking) {
    return {
      kind: 'walk', mapId: a.mapId, x: a.motion.x, y: a.motion.y, facing: a.motion.facingDir, alpha: 1,
      leg: { kind: 'walk', mapId: a.mapId, pts: [{ x: a.motion.x, y: a.motion.y }, ...a.motion.path], speed: 0, from: at, to: at, start: 0, end: DAY_SECONDS, entryId },
      legIndex, entryId,
    };
  }
  if (a.arrived && a.seat && a.seatPos && a.sitK < 1) {
    // 落座途中（已经走到椅前站位，正从站位滑向座位）：位置是两者之间的真实插值，标成 sit 段（还没坐稳）。
    // 目标带座位不等于在落座：还没走到站位的人不能报成 sit / 带座位（借调结束从别处回来时尤其如此）
    return {
      kind: 'act', mapId: a.mapId, x: a.motion.x, y: a.motion.y, facing: a.motion.facingDir, activity: a.activity, alpha: 1, seat: a.seat,
      leg: {
        kind: 'sit', mapId: a.mapId,
        from: { mapId: a.mapId, anchorId: a.dest?.anchorId ?? '', x: a.dest?.x ?? a.motion.x, y: a.dest?.y ?? a.motion.y, facing: a.motion.facingDir },
        at: { mapId: a.mapId, anchorId: `${a.seat.benchId}_seat_${a.seat.seat}`, x: a.seatPos.x, y: a.seatPos.y, facing: a.motion.facingDir },
        activity: a.activity, facing: a.motion.facingDir, seat: a.seat, start: 0, end: SIT_SEC, entryId,
      },
      legIndex, entryId,
    };
  }
  const seated = Boolean(a.seat && a.sitK >= 1);
  const dest = a.dest;
  return {
    kind: 'act', mapId: a.mapId, x: a.motion.x, y: a.motion.y, facing: a.motion.facingDir, activity: a.activity, alpha: 1,
    ...(seated && a.seat ? { seat: a.seat } : {}),
    // 没到位之前不挂目标的锚点 ID：调用方「到岗了吗」的问询因此不会提前为真
    leg: {
      kind: 'act', mapId: a.mapId,
      at: { mapId: a.mapId, anchorId: a.arrived && dest ? dest.anchorId : '', x: a.motion.x, y: a.motion.y, facing: a.motion.facingDir },
      activity: a.activity, facing: a.motion.facingDir, ...(a.seat ? { seat: a.seat } : {}), start: 0, end: DAY_SECONDS, entryId,
    },
    legIndex, entryId,
  };
}

// ───────────────────── 66 号：通用 NPC 停站执行与接触相位（底层能力） ─────────────────────

export type NpcStopContactPhase = 'reach' | 'contact' | 'release';

/** 停站动作的接触状态（供各场景共用） */
export interface NpcStopContact {
  readonly key: string;
  readonly activity: NpcActivityId;
  readonly elapsedMs: number;
  readonly durationMs: number;
  readonly phase: NpcStopContactPhase | null;
}

/** 停站时长内的三段相位：前 20% reach、20%–80% contact、后 20% release；时长 0 或已结束 = null */
export function npcStopContactPhase(elapsedMs: number, durationMs: number): NpcStopContactPhase | null {
  if (durationMs <= 0 || elapsedMs >= durationMs) return null;
  if (elapsedMs < durationMs * 0.2) return 'reach';
  return elapsedMs < durationMs * 0.8 ? 'contact' : 'release';
}

/**
 * 66 号：推进停站接触相位（纯计算）：
 * - 按动作 key 重置时钟：key 变了或没有上一帧时，首帧 elapsedMs = 0；
 * - 同一 key 才累加（非负 dt，封顶 durationMs）；状态未变时返回同一对象；
 * - 时长 0 不产生接触相位（phase 为 null）。
 */
export function advanceNpcContact(
  previous: NpcStopContact | undefined,
  key: string,
  activity: NpcActivityId,
  durationMs: number,
  dtMs: number,
): NpcStopContact {
  const elapsedMs = previous?.key === key
    ? Math.min(durationMs, previous.elapsedMs + Math.max(0, dtMs))
    : 0;
  const phase = npcStopContactPhase(elapsedMs, durationMs);
  if (previous?.key === key && previous.elapsedMs === elapsedMs && previous.phase === phase) return previous;
  return { key, activity, elapsedMs, durationMs, phase };
}

type NpcStopTarget = {
  readonly mapId: string;
  readonly anchorId: string;
  readonly x: number;
  readonly y: number;
  readonly facing: FacingDir;
  readonly seat?: SeatInfo;
};

/** 解析停站锚点：入座站沿用长椅前的站位 + 座位信息；未知锚点 / 缺退路 = 无效站 */
function resolveNpcStopTarget(stop: ScheduleStop & { map: string }): NpcStopTarget | null {
  if (stop.bench) {
    if (!stop.fallback) return null;
    const fallback = anchorPoint(stop.map, stop.fallback);
    const approach = anchorPoint(stop.map, `${stop.bench}_approach`);
    if (!fallback || !approach) return null;
    return {
      mapId: stop.map,
      anchorId: approach.id,
      x: approach.x,
      y: approach.y,
      facing: stop.facing ?? approach.facing ?? 'down',
      seat: { benchId: stop.bench, seat: stop.seat ?? 1, fallback: stop.fallback },
    };
  }
  const point = anchorPoint(stop.map, stop.at);
  if (!point) return null;
  return {
    mapId: stop.map,
    anchorId: point.id,
    x: point.x,
    y: point.y,
    facing: stop.facing ?? point.facing ?? 'down',
  };
}

/**
 * 66 号：通用停站执行器（不绑定场景 / 人名 / 班次前缀）。
 * 用 anchorPoint → setDestination → stepNpcActual 走现有路径与淡出逻辑；到站后按动作 key 推进接触相位。
 * - 不可达、未到、仍在走动、目标 key / 地图对不上：不提交（不触发 firstContact，不报完成，contact 清空）；
 * - hideAtEnd：目标带 then:'hide'，沿用现有淡出隐去逻辑，真正 hidden 后才算 complete；
 * - durationMs <= 0：到达即 complete，不触发接触（contact 为 undefined，firstContact 为 false）。
 */
export function stepNpcStop(
  actual: NpcActual,
  env: ActualEnv,
  stop: ScheduleStop & { key: string; map: string; durationMs: number; hideAtEnd?: boolean },
  previous: NpcStopContact | undefined,
): { arrived: boolean; contact: NpcStopContact | undefined; firstContact: boolean; complete: boolean } {
  const none = { arrived: false, contact: undefined, firstContact: false, complete: false } as const;
  const target = resolveNpcStopTarget(stop);
  if (!target) return { ...none };
  const current = actual.dest;
  // 同一个动作 key 却指向别的地图 / 锚点：目标冲突，不覆写也不提交
  if (current && current.key === stop.key &&
      (current.mapId !== target.mapId || current.anchorId !== target.anchorId)) {
    return { ...none };
  }
  if (!current || current.key !== stop.key || current.mapId !== target.mapId || current.anchorId !== target.anchorId) {
    setDestination(actual, {
      key: stop.key,
      mapId: target.mapId,
      x: target.x,
      y: target.y,
      anchorId: target.anchorId,
      facing: target.facing,
      activity: stop.activity,
      then: stop.hideAtEnd ? 'hide' : 'stay',
      ...(target.seat ? { seat: target.seat } : {}),
    }, env);
  }
  // 入场前记下 steppedAtMs：同实际 actor 同一 nowMs 的重复调用（场景与投影层各 tick 一遍）已在 stepNpcActual 里跳过移动，
  // 接触时间也不能再累加；下一帧 nowMs 变了自然恢复，首帧 / 0 时长 / 低帧跨窗口首触均按原规则处理。
  const steppedBefore = actual.steppedAtMs;
  stepNpcActual(actual, env);
  const dest = actual.dest;
  if (!dest || dest.key !== stop.key || dest.mapId !== target.mapId || dest.anchorId !== target.anchorId) {
    return { ...none };
  }
  if (stop.hideAtEnd) {
    // 过门途中的淡出（portalTo 非空）不算到出口；只有到站后原地淡出 / 已隐去才算
    const hiding = actual.stage === 'fading_out' && actual.portalTo === null;
    const hidden = actual.stage === 'hidden';
    if (!hiding && !hidden) return { ...none };
    return { arrived: true, contact: undefined, firstContact: false, complete: hidden };
  }
  const seated = !dest.seat || actual.sitK >= 1;
  if (actual.stage !== 'present' || actual.mapId !== target.mapId || !actual.arrived || actual.walking || !seated) {
    return { ...none };
  }
  if (stop.durationMs <= 0) {
    return { arrived: true, contact: undefined, firstContact: false, complete: true };
  }
  // 低帧跨过 20% 接触起点也算首次接触，且只报一次
  const sameKey = previous?.key === stop.key ? previous : undefined;
  const reachedContactBefore = sameKey !== undefined && sameKey.elapsedMs >= stop.durationMs * 0.2;
  const repeatedFrame = env.dtMs > 0 && steppedBefore === env.nowMs && sameKey !== undefined;
  const contact = advanceNpcContact(previous, stop.key, stop.activity, stop.durationMs, repeatedFrame ? 0 : env.dtMs);
  const firstContact = !reachedContactBefore && contact.elapsedMs >= stop.durationMs * 0.2;
  return { arrived: true, contact, firstContact, complete: contact.elapsedMs >= stop.durationMs };
}
