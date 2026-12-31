/**
 * 41 号方案：统一人物 / 动物移动核心（纯逻辑，零 DOM 依赖）。
 *
 * 以我的小屋为标杆：步行 60（56 号从 56 提到 60）、小跑 192 世界单位 / 秒，超过 220 单位自动小跑，
 * 四向朝向、步态相位、到达朝向、取消与「到达回调只触发一次」在所有物理地图完全一致。
 *
 * - `ActorMotion` 是唯一的人物运动状态（位置、朝向、路径、小跑、步态、这一帧真实走过的路 frameTravel）；
 * - `stepActorMotion` 是唯一的逐帧推进：按「当前点 → 路径点」逐段消耗这一帧的时间预算，每段用自己的 2.5D 方向折算速度，
 *   实际走到才消耗路径点；经 sweepMove 连续扫掠，不瞬移、不穿网格边界、不穿实体（57 号 §4 / §4.1）。
 *   57 号 §4.5：给了 collision.actorId 的角色同时接入注册表的动态层——别的角色是硬碰撞体，每帧算一次软碰撞
 *   （blockedMs / inNarrowPassage 写回注册表，门洞里 / 顶满 300ms 时低优先级的让路放行）；
 * - `sweepSegment` / `sweepPlannedSegments` 是扫掠数学的唯一实现：本文件和 core/petAi.ts 的宠物行走都调它，没有第二套；
 * - `stepDraggedMotion`：牵手拖拽（小屋 roomSimulation）的扫掠推进——相位按 WALK_PHASE_RATE、真实的 frameTravel 和 trace；
 * - `PlayerWalker` 是各张地图共用的主角控制器：点地走、走近对象、门禁 / 策略拦截、取消、姿态锁；
 *   撞上实体挤不动时去抖重规划，重规划后仍挤不动如实报去不了（57 号 §4.4）；步态按 gaitCompat 的兼容表约束（推车禁蹦跳）；
 * - `PetFollower` 是小屋之外各张地图共用的宠物跟随（真实寻路，不直线穿障碍，门禁处门外等待；57 号：setGrid 复核、
 *   顶住重规划 / 放弃、窄道让路）；
 * - 寻路结果严格区分 already_in_range / walking / blocked / unreachable，禁止把空路径当作直线成功。
 *   被挡下的「贴着停下算到达」还要求终点和自己之间没有隔着实体的障碍（57 号「无假到达」）。
 * 场景只传入 NavGrid、策略掩码、门禁规则和回调，不再各自手写 dx / dy。
 *
 * 49 号 §3–4：给 PlayerWalker 传入 MoveSession 后启用移动风格（Skip）、双击强跑、按剩余路径的走跑迟滞和体力；
 * 不传时保持原来的行为（分派时按路径长度定走 / 跑，不限体力）。
 */
import type { FacingDir, PetKind } from '../../types';
import { companionDistance, companionRouteDistance, companionSpeed, createCompanionRouteProbe, createPetCompanion, stepCompanion } from '../actor/petCompanion';
import { petActionOfAll } from '../actor/petSpecies';
import {
  advanceAlongPath,
  clampFloorPoint,
  findPathDetailed,
  isPathClear,
  isPixelPassable,
  pathLengthFrom,
  type NavGrid,
  type NavMask,
  type Vec2,
} from '../../home/roomNav';
import { PET_STUCK_GIVEUP_MS, facingDirFromDelta } from '../../actor/petAi';
import {
  ACTOR_JOG_SPEED,
  ACTOR_WALK_SPEED,
  DEFAULT_APPROACH_TOLERANCE,
  JOG_DISTANCE_THRESHOLD,
  OBJECT_APPROACH_JOG_THRESHOLD,
  buildApproachCandidates,
  planApproachPath,
  type ApproachPlanOptions,
  type PathQueryResult,
} from '../navigation/spatialAnchors';
import type { GateCheckResult } from '../mapRegistry';
import { DEFAULT_HUMAN_RUN_SCALE, perspectiveGroundDistance, perspectiveSpeedScale, runScaleOf, type RunScale } from './biomechanics';
import type { WorldBounds } from '../contracts';
import type { GaitKind } from './gait';
import {
  actorContacts,
  canOccupy,
  circleVsShape,
  isSegmentClear,
  segmentPointDistance,
  stepActorSoftCollision,
  sweepMove,
  sweepQueryBounds,
  type ActorFootprint,
  type ActorSoftStep,
  type DynamicActor,
} from '../navigation/collision';
import type { ResolvedCollider, ResolvedWorldShape } from '../navigation/entityGeometry';
import type { EntityGeometryRegistry } from '../entityRegistry';
import { gaitAllowed, gaitConstraintOf, type GaitConstraint, type MoveAction } from './gaitCompat';
import {
  RAMP_DOWN_MS,
  RAMP_UP_MS,
  RUN_END_AT,
  STAMINA_DRAIN_PER_S,
  forceRunBrakeAt,
  runWanted,
  type MoveIntent,
  type MoveSession,
} from './movementIntent';

/** 步态相位推进速率（每毫秒）：小屋主角的实际值，所有地图的人物共用 */
export const WALK_PHASE_RATE = 0.016;
export const JOG_PHASE_RATE = 0.025;

export interface ActorMotion {
  x: number;
  y: number;
  /** 左右镜像（1 = 朝右 / 正面，-1 = 朝左） */
  facing: 1 | -1;
  facingDir: FacingDir;
  path: Vec2[];
  jogging: boolean;
  /** 49 号 §3：蹦跳步态（人物动作菜单的 Skip 开关）：步行速度、不耗体力 */
  skipping?: boolean;
  walkPhase: number;
  /** 自上次清零以来走过的距离（脚步尘土按距离触发） */
  distanceWalked: number;
  /**
   * 49 号 §5.1：上一步推进时依次经过的路径点（转弯处）。脚印沿「上一帧位置 → 这些点 → 当前位置」插值，
   * 不按帧首尾的直线切角；数组复用，没有经过路径点时长度为 0。57 号 §4.1：只有真的走到的路径点才会出现在这里。
   */
  trace?: Vec2[];
  /** 57 号 §4.1：上一步真实走过的路（脚印、体力、重规划都读它，不读计划路径）；数组复用，原地不动的帧全是 0 */
  frameTravel?: FrameTravel;
  /**
   * 57 号 §4.1（M2-4.1.b）：真实轨迹的补充信息——停 / 滑点、碰到的实体、重规划原因、让路（trace 仍是「真的走到的路径点」，
   * 49 号 §5.1 原语义不变）。55 号的逐帧服饰检查和 60 号的轨迹 adapter 据此分辨停 / 滑 / 重规划和自由行走。第一次用到才建。
   */
  traceInfo?: TraceInfo;
  /** 57 号 §4.5：角色之间的软碰撞状态（接入了动态层的角色才有）；第一次用到才建 */
  avoid?: ActorAvoidState;
  /** 57 号 C13：有效步态因为动作被降级时，记着是哪个动作限的（推车 / 补货车）；没被限时不在 */
  gaitLimitedBy?: MoveAction;
}

/**
 * 57 号 §4.1：一帧里真实走过的路。
 * - screen / ground 是「上一帧位置 → 实际经过的路径点 → 滑移后的位置 → 当前位置」这条折线的长度，
 *   ground 与步态采用同一个距离口径（默认步行 / 蹦跳按透视，小跑或关闭透视时按屏幕距离）；
 * - moveTimeMs 是真正在移动的时间：被实体挡住、到达以后剩下的帧时间不算（相位、体力按它推进）。
 */
export interface FrameTravel {
  /** 实际走过的屏幕折线长度（Σ hypot） */
  screen: number;
  /** 同一折线的地面路程，关闭透视时等于 screen */
  ground: number;
  /** 真正在移动的时间（毫秒） */
  moveTimeMs: number;
  /** 这一帧没能走到计划位置（被实体挡下或滑开） */
  blocked: boolean;
  /** 顶住实体挤不动（实际走过的路不足计划的 10%）：调用方应去抖重规划 */
  replanNeeded: boolean;
}

/** 57 号 §4.1：为什么要重规划——trace 消费方据此分辨停 / 滑 / 重规划和自由行走 */
export type ReplanReason = 'entity' | 'actor' | 'grid' | 'gate' | 'route';

/** 真实轨迹上的一个点：stop = 顶住实体 / 角色停下的位置；slide = 擦着实体滑开、方向改变的位置 */
export interface TracePoint extends Vec2 {
  readonly kind: 'stop' | 'slide';
}

/** 57 号 §4.1（M2-4.1.b）：真实轨迹的补充信息（见 ActorMotion.traceInfo）；数组复用，每帧开头清空 */
export interface TraceInfo {
  /** 这一帧的停点和滑点，按先后；自由行走的帧是空数组 */
  readonly points: TracePoint[];
  /** 这一帧扫掠碰到的实体 / 角色实例 id（去重，按先后） */
  readonly hitInstanceIds: string[];
  /** 这一帧为什么要重规划（null = 自由行走 / 正常到达） */
  replanReason: ReplanReason | null;
  /** 57 号 §4.5：这一帧在给谁让路（那个角色的动态层 id；null = 没让路） */
  yieldTo: string | null;
  /** 连续被别的角色挡住多久（毫秒；和注册表动态层里自己的 blockedMs 是同一个数） */
  blockedMs: number;
  /** 这一帧脚下是不是窄道 / 门洞 */
  inNarrowPassage: boolean;
}

/**
 * 57 号 §4.5：角色软碰撞的常驻状态（按角色一份，跟着 ActorMotion）：
 * 让路对象和剩余时长、放行名单（自己 + 调用方排除的 + 让路对象；每帧开头重建内容，不每子步新建集合）。
 */
export interface ActorAvoidState {
  yieldTo: string | null;
  /** 让路还剩多久（毫秒）：碰着对方就续满，不再碰着就到期 */
  yieldLeftMs: number;
  blockedMs: number;
  inNarrowPassage: boolean;
  readonly ignore: Set<string>;
}

/** 让路持续多久（毫秒）：够低优先级的角色从一个身位宽的门洞里挤过去；不再接触就到期 */
export const ACTOR_YIELD_HOLD_MS = 400;
/**
 * 角色接触传感的余量（世界单位）：硬碰撞扫掠会把角色停在正好贴着对方身体的位置（重叠 0），
 * 只按「重叠超过 0.1」找接触就永远找不到——所以软碰撞看别的角色时把它们的半径放大这么多：
 * 贴着（≤ 1 个单位）就算碰上，「是不是朝对方挤」才判得出来。只是传感器变宽，不是身体变大。
 */
export const ACTOR_CONTACT_MARGIN = 1;

function resetFrameTravel(t: FrameTravel): void {
  t.screen = 0;
  t.ground = 0;
  t.moveTimeMs = 0;
  t.blocked = false;
  t.replanNeeded = false;
}

function traceInfoOf(m: ActorMotion): TraceInfo {
  return m.traceInfo ?? (m.traceInfo = { points: [], hitInstanceIds: [], replanReason: null, yieldTo: null, blockedMs: 0, inNarrowPassage: false });
}

function resetTraceInfo(info: TraceInfo, avoid: ActorAvoidState | undefined): void {
  info.points.length = 0;
  info.hitInstanceIds.length = 0;
  info.replanReason = null;
  info.yieldTo = avoid?.yieldTo ?? null;
  info.blockedMs = avoid?.blockedMs ?? 0;
  info.inNarrowPassage = avoid?.inNarrowPassage ?? false;
}

function avoidOf(m: ActorMotion): ActorAvoidState {
  return m.avoid ?? (m.avoid = { yieldTo: null, yieldLeftMs: 0, blockedMs: 0, inNarrowPassage: false, ignore: new Set() });
}

export function createActorMotion(pos: Vec2, facingDir: FacingDir = 'down'): ActorMotion {
  return {
    x: pos.x,
    y: pos.y,
    facing: facingDir === 'left' ? -1 : 1,
    facingDir,
    path: [],
    jogging: false,
    walkPhase: 0,
    distanceWalked: 0,
    trace: [],
    frameTravel: { screen: 0, ground: 0, moveTimeMs: 0, blocked: false, replanNeeded: false },
  };
}

/** 让人物转向一个世界点（只改变朝向，不移动） */
export function faceMotionToward(m: ActorMotion, target: Vec2, threshold = 4): void {
  const dx = target.x - m.x;
  const dy = target.y - m.y;
  if (Math.abs(dx) <= threshold && Math.abs(dy) <= threshold) return;
  if (Math.abs(dx) > Math.abs(dy)) {
    m.facing = dx >= 0 ? 1 : -1;
    m.facingDir = dx >= 0 ? 'right' : 'left';
  } else {
    m.facingDir = dy >= 0 ? 'down' : 'up';
  }
}

export interface MotionCollisionContext {
  /** Dynamic access guard used at planned and collision-adjusted positions. */
  readonly segmentAllowed?: (from: Vec2, to: Vec2) => boolean;
  readonly registry: EntityGeometryRegistry;
  readonly mapId: string;
  readonly footprint: ActorFootprint;
  readonly ignoreInstanceIds?: ReadonlySet<string>;
  /**
   * 57 号 §4.5：这个角色在注册表动态层里的 id（场景用 registry.upsertActor 登记过）。给了才接入角色之间的碰撞：
   * 别的角色按硬碰撞体一起扫掠（queryMapColliders includeDynamic），每帧算一次软碰撞——blockedMs / inNarrowPassage
   * 写回动态层，门洞里 / 顶满 DOORWAY_DEADLOCK_MS 时给高优先级的让路（让路期间对方的碰撞体对自己放行），
   * 并把真实脚点写回动态层（同一帧同一角色只写一次）。不给 = 只碰实体（旧调用方、单测的行为不变）。
   */
  readonly actorId?: string;
}

/** 步态约束的类型在 gaitCompat（57 号兼容表）；这里保留原导出路径，旧调用方不用改 */
export type { GaitConstraint } from './gaitCompat';

export interface MotionStepResult {
  readonly moved: number;
  readonly arrived: boolean;
  readonly blocked?: boolean;
  /** 57 号 §4.4：顶住实体挤不动（见 FrameTravel.replanNeeded），有目的地的调用方应去抖重规划 */
  readonly replanNeeded?: boolean;
  /** 57 号 §4.1：为什么要重规划（只在 replanNeeded 时带） */
  readonly replanReason?: ReplanReason;
}

/** 判定「真的到了这个路径点」的容差：无阻挡的扫掠和计划点只差浮点尾差（远小于它），被挡下时至少差一个推出量 */
const REACH_EPS = 1e-6;
/** 受阻子步的真实位移低于它 = 顶住不动，这一帧不再重新瞄准 */
const MIN_SLIDE_PROGRESS = 1e-6;
/** 一帧内「滑开以后从新位置重新瞄准」的次数上限（正常到达路径点不计；防死循环） */
const MAX_SLIDE_REAIMS = 4;
/** 实际走过的路不足计划的这个比例 = 顶住实体挤不动 */
const STALL_RATIO = 0.1;
/** 57 号 §4.4：撞上实体不动多久重规划（去抖）、重规划之后仍挤不动多久如实结束 */
export const REPLAN_DEBOUNCE_MS = 100;
export const STALL_GIVE_UP_MS = 200;
/** 同一程内等待路上角色让开的总时间，各段共用，避免反复重规划无限延长。 */
const ROUTE_ACTOR_YIELD_MS = 1800;
/** 途中让路请求的刷新 / 重试间隔：不逐帧触发 side-spot 寻路，也不延长上面的总等待预算。 */
const ROUTE_ACTOR_YIELD_REQUEST_MS = 300;
/** 目的地让路的额外净距（在身位和接触容差之外）：让路点同时避开接近线段，strictArrival 无隔断复核照常按原口径过 */
const DEST_YIELD_CLEARANCE_MARGIN = 12;
/** 跑到减速点的浮点尾差以内按「到了减速点」算，这一段改走 */
const BRAKE_EPS = 0.01;
/** 一帧内走 / 跑分段的上限（体力见底、跑到减速点各一次足够） */
const MAX_FRAME_PASSES = 4;

/** 57 号 §4.5：动态层里的角色碰撞体（actorColliderOf 的 group 就是 'actor'） */
const isActorCollider = (c: ResolvedCollider): boolean => c.group === 'actor';

/**
 * 57 号 §4.3：一段计划位移的扫掠——扫掠数学的唯一实现（stepActorMotion 每个子步调一次，core/petAi.ts 的宠物行走经
 * sweepPlannedSegments 调它）。碰撞体由调用方按 sweepQueryBounds（含切向滑移能走到的范围）有界查询后传入；
 * 这里只做 sweepMove + 「落点在不在这个目标点上」的判定，不再有第二套。
 */
export interface SweptSegment {
  /** 扫掠后的实际落点 */
  readonly pos: Vec2;
  /** 实际走过的屏幕距离 */
  readonly moved: number;
  /** 碰到了东西（可能贴着滑过去了，也可能被挡停） */
  readonly blocked: boolean;
  /** 落点就在 to 上（不管途中有没有擦到；没碰到时恒为 true） */
  readonly atTarget: boolean;
  /** 碰到的实体 / 角色 */
  readonly hitInstanceIds: readonly string[];
  readonly normal: Vec2 | null;
}

export function sweepSegment(from: Vec2, to: Vec2, footprint: ActorFootprint, colliders: readonly ResolvedCollider[], ignore?: ReadonlySet<string>): SweptSegment {
  const swept = sweepMove(from, { x: to.x - from.x, y: to.y - from.y }, footprint, colliders, ignore);
  return { ...swept, atTarget: Math.hypot(to.x - swept.pos.x, to.y - swept.pos.y) <= REACH_EPS };
}

/** 57 号 §4.3：按计划折线扫掠的结果——宠物 advancePetAlongPath 用（stepActorMotion 自己按子步调 sweepSegment） */
export interface SweptPolyline {
  readonly pos: Vec2;
  /** 实际走过的屏幕距离（没被挡时就是整条折线的长度） */
  readonly moved: number;
  readonly blocked: boolean;
  /** 真走到的段数（碰到了就是碰到之前走完的那几段） */
  readonly reached: number;
  /** 碰到的实体 / 角色（去重，按先后） */
  readonly hitInstanceIds: readonly string[];
  /** 碰到的那一段的目标点（剩余路径从它开始） */
  readonly hitTarget: Vec2 | null;
}

/**
 * 57 号 §4.3：从 from 出发依次走向 segments 里的点，每段经 sweepSegment；碰到就停在接触处（sweepMove 已推出 + 切向滑移），
 * 后面的段不再走。这是「计划折线 → 实际走到哪」的唯一实现：宠物按整帧的计划折线调它，
 * stepActorMotion 按子步（一段）调它——两边的差别只在怎么切段时间，扫掠数学是同一份。
 * colliders 要覆盖每一段的 sweepQueryBounds（调用方并集后一次查询）。
 */
export function sweepPlannedSegments(
  from: Vec2,
  segments: readonly Vec2[],
  footprint: ActorFootprint,
  colliders: readonly ResolvedCollider[],
  ignore?: ReadonlySet<string>,
): SweptPolyline {
  let curX = from.x;
  let curY = from.y;
  let full = 0;
  const hits: string[] = [];
  for (let i = 0; i < segments.length; i++) {
    const target = segments[i]!;
    const seg = sweepSegment({ x: curX, y: curY }, target, footprint, colliders, ignore);
    if (seg.blocked) {
      for (const id of seg.hitInstanceIds) if (!hits.includes(id)) hits.push(id);
      return { pos: seg.pos, moved: full + seg.moved, blocked: true, reached: i, hitInstanceIds: hits, hitTarget: target };
    }
    // 没碰到：这一段整段走完，就站在目标点上（和 advanceAlongPath 落在同一个坐标）
    full += Math.hypot(target.x - curX, target.y - curY);
    curX = target.x;
    curY = target.y;
  }
  return { pos: { x: curX, y: curY }, moved: full, blocked: false, reached: segments.length, hitInstanceIds: hits, hitTarget: null };
}

/** 一组线段（from → 各点）的扫掠查询范围的并集：每一段都容下切向滑移（见 collision.sweepQueryBounds） */
export function polylineQueryBounds(from: Vec2, segments: readonly Vec2[], footprint: ActorFootprint): WorldBounds {
  let curX = from.x;
  let curY = from.y;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const target of segments) {
    const b = sweepQueryBounds({ x: curX, y: curY }, { x: target.x - curX, y: target.y - curY }, footprint);
    minX = Math.min(minX, b.minX);
    minY = Math.min(minY, b.minY);
    maxX = Math.max(maxX, b.maxX);
    maxY = Math.max(maxY, b.maxY);
    curX = target.x;
    curY = target.y;
  }
  return Number.isFinite(minX) ? { minX, minY, maxX, maxY } : sweepQueryBounds(from, { x: 0, y: 0 }, footprint);
}

/** 点在不在一个世界形状里面 / 边上（半径 0 的圆压上去就算） */
function pointInShape(p: Vec2, shape: ResolvedWorldShape): boolean {
  return circleVsShape(p, 0, shape).overlapping;
}

/**
 * 57 号「无假到达」：from → to 之间有没有隔着实体的障碍。角色圆心沿线走一遍（isSegmentClear 的胶囊口径），
 * 不通时只放行「终点自己就在里面」的那几件实体——它们是目的地（点到了沙发 / 柜台面上），不是路上的障碍；
 * 其余任何一件横在中间（薄玻璃、桌腿之间的缝对面的目标）都算隔开着，不能当作到了。
 */
export function solidBetween(from: Vec2, to: Vec2, footprint: ActorFootprint, colliders: readonly ResolvedCollider[], ignore?: ReadonlySet<string>): boolean {
  if (isSegmentClear(from, to, footprint, colliders, ignore)) return false;
  return !isSegmentClear(from, to, footprint, colliders.filter((c) => !pointInShape(to, c.shape)), ignore);
}

/**
 * 这次扫掠要用的放行名单：调用方排除的 + 自己 + 正在让路的对方；没接动态层时就是调用方那一份（三者都没有 = undefined）。
 * 凡是「把动态层一起查出来再判」的地方（扫掠、无假到达的隔断判定）都必须用它——不然查出来的第一个就是自己的身体。
 */
export function collisionIgnoreFor(m: ActorMotion, collision: MotionCollisionContext): ReadonlySet<string> | undefined {
  return collision.actorId ? resolveIgnore(collision, avoidOf(m)) : collision.ignoreInstanceIds;
}

/** resolveIgnore 的内部：avoid 已经由调用方建好（避免每子步新建） */
function resolveIgnore(collision: MotionCollisionContext, avoid: ActorAvoidState): ReadonlySet<string> | undefined {
  if (!collision.actorId) return collision.ignoreInstanceIds;
  const ignore = avoid.ignore;
  ignore.clear();
  if (collision.ignoreInstanceIds) for (const id of collision.ignoreInstanceIds) ignore.add(id);
  ignore.add(collision.actorId);
  if (avoid.yieldTo) ignore.add(avoid.yieldTo);
  return ignore;
}

/**
 * 57 号 §4.3：牵手拖拽的扫掠推进（小屋 roomSimulation 的手拉手）：手牵到哪人就扫到哪——按这一帧的位移 delta 经
 * stepActorMotion 走一步（唯一入口），所以相位按 WALK_PHASE_RATE、frameTravel 和 trace 都是真的，撞到家具法线停住、切向滑移。
 * delta 是这一帧允许走的位移（调用方按手的位置和步速算好）；拖拽不是寻路，走完不留路径。返回值里 arrived 没有意义。
 */
export function stepDraggedMotion(m: ActorMotion, delta: Vec2, dtMs: number, opts: { grid?: NavGrid; collision?: MotionCollisionContext } = {}): MotionStepResult {
  const travel = m.frameTravel ?? (m.frameTravel = { screen: 0, ground: 0, moveTimeMs: 0, blocked: false, replanNeeded: false });
  const dist = Math.hypot(delta.x, delta.y);
  if (dist < 1e-6 || dtMs <= 0) {
    resetFrameTravel(travel);
    if (m.trace) m.trace.length = 0;
    resetTraceInfo(traceInfoOf(m), m.avoid);
    return { moved: 0, arrived: false };
  }
  const keep = m.path;
  m.path = [{ x: m.x + delta.x, y: m.y + delta.y }];
  const res = stepActorMotion(m, dtMs, { grid: opts.grid, speed: (dist / dtMs) * 1000, collision: opts.collision });
  m.path = keep;
  return res;
}

/**
 * 57 号 §4.5：站着不动的角色也要知道有没有人往自己身上挤——被挤开的永远是被挤的低优先级角色（玩家永远不让）。
 * 原地不动的帧 stepActorMotion 不扫掠也不算软碰撞，所以让路的那个角色（宠物 / NPC）在自己的 tick 里调它：
 * 软碰撞按「想走的位移 = 0」算一遍，blockedMs / inNarrowPassage 照旧写回动态层；返回 contact（谁贴着自己）和 yieldTo。
 * 没接动态层（collision.actorId 没给 / 注册表里没有这个角色）返回 null，什么都不做。
 */
export function stepIdleActorAvoid(m: ActorMotion, dtMs: number, collision: MotionCollisionContext | undefined): ActorSoftStep | null {
  const actor = collisionActorOf(m, collision);
  if (!actor || !collision) return null;
  resetFrameTravel(m.frameTravel ?? (m.frameTravel = { screen: 0, ground: 0, moveTimeMs: 0, blocked: false, replanNeeded: false }));
  if (m.trace) m.trace.length = 0;
  const avoid = avoidOf(m);
  const info = traceInfoOf(m);
  resetTraceInfo(info, avoid);
  return runSoftStep(actor, collision, avoid, info, { intendedX: 0, intendedY: 0, dtMs, x: m.x, y: m.y, writeBack: false });
}

/**
 * 57 号 §4.5：一帧一次的软碰撞：stepActorSoftCollision 算这一帧被谁挡、挡了多久、是不是窄道、该给谁让路，
 * 结果写回动态层（actor.blockedMs / inNarrowPassage）和自己的 avoid 状态；让路期间把对方放进放行名单。
 * x / y 是这一帧的真实脚点（writeBack 时写回动态层；站着不动的帧由调用方按需同步）。
 * colliders 是这一点附近的静态碰撞体（窄道判定不看角色）；intended 是这一帧想走的位移（原地为 0）。
 */
function runSoftStep(
  actor: DynamicActor,
  collision: MotionCollisionContext,
  avoid: ActorAvoidState,
  info: TraceInfo,
  step: { intendedX: number; intendedY: number; dtMs: number; x: number; y: number; writeBack: boolean },
): ActorSoftStep {
  const registry = collision.registry;
  const bounds = sweepQueryBounds({ x: step.x, y: step.y }, { x: step.intendedX, y: step.intendedY }, collision.footprint);
  const statics = registry.queryMapColliders(collision.mapId, bounds).filter((c) => !isActorCollider(c));
  // 传感器余量：贴着对方（扫掠停在重叠 0 的位置）也算接触，见 ACTOR_CONTACT_MARGIN
  const others = registry
    .queryMapActors(collision.mapId, bounds, actor.id)
    .map((o) => (ACTOR_CONTACT_MARGIN > 0 ? { ...o, radius: o.radius + ACTOR_CONTACT_MARGIN } : o));
  const soft = stepActorSoftCollision(actor, others, {
    intended: { x: step.intendedX, y: step.intendedY },
    colliders: statics,
    dtMs: step.dtMs,
    blockedMs: avoid.blockedMs,
  });
  avoid.blockedMs = soft.blockedMs;
  avoid.inNarrowPassage = soft.inNarrowPassage;
  actor.blockedMs = soft.blockedMs;
  actor.inNarrowPassage = soft.inNarrowPassage;
  if (soft.yieldTo) {
    avoid.yieldTo = soft.yieldTo.id;
    avoid.yieldLeftMs = ACTOR_YIELD_HOLD_MS;
  } else if (avoid.yieldTo) {
    avoid.yieldLeftMs -= step.dtMs;
    if (avoid.yieldLeftMs <= 0) avoid.yieldTo = null;
  }
  info.yieldTo = avoid.yieldTo;
  info.blockedMs = avoid.blockedMs;
  info.inNarrowPassage = avoid.inNarrowPassage;
  // 真实脚点写回动态层：位置没变就不重排（停住的角色零多余物理）
  if (step.writeBack && (actor.pos.x !== step.x || actor.pos.y !== step.y)) registry.moveActor(actor.id, { x: step.x, y: step.y });
  return soft;
}

/**
 * 把这一帧的动态层脚点同步过去（setPose / 落座 / 原地不动的帧）：没变不重排；没接动态层什么也不做。
 * idle = 原地不动的帧：站着的人没在挤谁，被挡时长归零——不然旁边的小伙伴 / 路人会以为还在被挤，一直让个不停。
 */
export function syncActorPos(m: ActorMotion, collision: MotionCollisionContext | undefined, idle = false): void {
  const actor = collisionActorOf(m, collision);
  if (!actor || !collision) return;
  if (idle && actor.blockedMs !== 0) actor.blockedMs = 0;
  if (m.avoid && idle && m.avoid.blockedMs !== 0) m.avoid.blockedMs = 0;
  if (actor.pos.x !== m.x || actor.pos.y !== m.y) collision.registry.moveActor(actor.id, { x: m.x, y: m.y });
}

/**
 * 57 号 §4.5：站着的时候有人往自己身上挤（玩家朝自己走过来）：被挤的是低优先级角色（宠物 / 路人 NPC；玩家永远不让），
 * 顺着接触法线让开一步——路线只有一步，下一步照常经 stepActorMotion 扫掠（撞到家具照样停）。
 * 窄道 / 门洞里（yieldTo 非空）即使对方还没顶满也让；开阔地里对方顶着自己（它的 blockedMs > 0）才让。没被挤返回 false。
 * 跟随宠物和居民的实际位置状态机共用这一个。
 */
export function stepActorAside(m: ActorMotion, dtMs: number, collision: MotionCollisionContext | undefined, onlyIfPushed = false): boolean {
  const soft = stepIdleActorAvoid(m, dtMs, collision);
  if (!soft?.contact) return false;
  if ((soft.contact.other.blockedMs ?? 0) <= 0 && (onlyIfPushed || soft.yieldTo === null)) return false;
  const { normal, depth } = soft.contact;
  m.path = [{ x: m.x + normal.x * (depth + 6), y: m.y + normal.y * (depth + 6) }];
  return true;
}

/** 给迎面挤过来的高优先级角色让出一条路。两侧都不通时，试着沿接触法线退开。 */
export function planActorSidestep(
  from: Vec2,
  grid: NavGrid,
  collision: MotionCollisionContext | undefined,
  space = 0,
): Vec2 | null {
  const id = collision?.actorId;
  if (!id || !collision) return null;
  const { registry, mapId, footprint } = collision;
  const actor = registry.getActor(id);
  if (!actor) return null;
  const sensor = Math.max(actor.radius + ACTOR_CONTACT_MARGIN, space);
  const others = registry.queryMapActors(mapId, {
    minX: from.x - sensor, minY: from.y - sensor, maxX: from.x + sensor, maxY: from.y + sensor,
  }, id);
  const contact = actorContacts({ ...actor, pos: from, radius: sensor }, others)
    .find(({ other, depth }) => {
      if (other.priority <= actor.priority) return false;
      const distance = sensor + other.radius - depth;
      const clearance = actor.radius + other.radius;
      return distance < clearance - REACH_EPS
        || ((other.blockedMs ?? 0) > 0 && distance < clearance + ACTOR_CONTACT_MARGIN)
        || distance < space;
    });
  if (!contact) return null;

  const { normal, other } = contact;
  const clearance = actor.radius + other.radius;
  const sidestep = Math.max(clearance + 6, space);
  const ignore = new Set(collision.ignoreInstanceIds);
  ignore.add(id);
  // 已经重叠时，起点经过对方的碰撞体是不可避免的。真走的帧仍由扫掠消解接触。
  if (sensor + other.radius - contact.depth < clearance - REACH_EPS) ignore.add(other.id);
  const targets = [
    { x: from.x + normal.x * 4 - normal.y * sidestep, y: from.y + normal.y * 4 + normal.x * sidestep },
    { x: from.x + normal.x * 4 + normal.y * sidestep, y: from.y + normal.y * 4 - normal.x * sidestep },
    { x: from.x + normal.x * sidestep, y: from.y + normal.y * sidestep },
  ];
  for (const [index, raw] of targets.entries()) {
    const target = clampFloorPoint(raw, grid);
    // 靠边时被夹回来的侧向点必须真能让出通路；否则试另一侧。
    const lateral = Math.abs((target.y - from.y) * normal.x - (target.x - from.x) * normal.y);
    if (index < 2 && lateral < clearance) continue;
    if (Math.hypot(target.x - other.pos.x, target.y - other.pos.y) < Math.max(clearance + 2, space)) continue;
    if (!isPixelPassable(grid, target.x, target.y) || !isPathClear(grid, from, [target])) continue;
    const colliders = registry.queryMapColliders(mapId, polylineQueryBounds(from, [target], footprint), { includeDynamic: true });
    if (isSegmentClear(from, target, footprint, colliders, ignore)) return target;
  }
  return null;
}

export interface MotionProjection {
  /** 默认按 2.5D 折算各段速度和路程。设为 false 时各方向等速，步态跟踪也应传入相同选项。 */
  readonly perspective25d?: boolean;
  /** 只调节小跑。步态跟踪须用相同倍率折算步幅，保留原有步频。 */
  readonly runScale?: RunScale;
}

/**
 * 唯一的逐帧推进：沿路径连续前进，更新朝向与步态相位；原地不动时距离不累计。
 * dtMs ≤ 0（场景把这一帧按住，例如 50 号 §5 在自动门前等门开）：不前进、不清路线，也不算到达。
 *
 * 57 号 §4 / §4.1：
 * - 给 groundSpeed（透视前的地面速度）时逐段消耗这一帧的时间预算：每一段按自己的方向折算屏幕速度
 *   （默认步行 / 蹦跳乘 perspectiveSpeedScale，小跑只在提供 runScale 时调速），实际走到才消耗路径点、才进 trace；
 * - 给 speed（宠物 / NPC 的旧调用）时以它为屏幕基速，不加步行透视；
 * - 给 collision 时每个子步经 sweepMove 连续扫掠：禁止穿透实体、切向滑移，碰撞体只按这一子步的扫掠范围有界查询；
 * - 相位、distanceWalked、frameTravel 全部按真实走过的路算：被挡住的时间不推进相位，不切角，不假到达。
 */
export function stepActorMotion(
  m: ActorMotion,
  dtMs: number,
  opts: MotionProjection & {
    grid?: NavGrid;
    walkSpeed?: number;
    jogSpeed?: number;
    /** 屏幕基速（宠物 / NPC 的旧调用）；省略时取这一步走 / 跑的固定速度 */
    speed?: number;
    /** 57 号 §4.1：透视前的地面速度，逐段按各自的 2.5D 方向折算；给了它就不看 speed */
    groundSpeed?: number;
    allowNearArrival?: boolean;
    collision?: MotionCollisionContext;
  } = {},
): MotionStepResult {
  const travel = m.frameTravel ?? (m.frameTravel = { screen: 0, ground: 0, moveTimeMs: 0, blocked: false, replanNeeded: false });
  const waypoints = m.path;
  if (m.trace) m.trace.length = 0;
  const actor = collisionActorOf(m, opts.collision);
  const avoid = actor ? avoidOf(m) : undefined;
  const info = traceInfoOf(m);
  resetTraceInfo(info, avoid);
  if (waypoints.length === 0 || dtMs <= 0) {
    resetFrameTravel(travel);
    // 原地不动的帧不算被挡：被挡时长归零（动态层里自己的 blockedMs 也归零），下次再顶着重头数
    if (avoid && actor && avoid.blockedMs !== 0) {
      avoid.blockedMs = 0;
      actor.blockedMs = 0;
    }
    syncActorPos(m, opts.collision);
    return { moved: 0, arrived: waypoints.length === 0 };
  }
  const walk = opts.walkSpeed ?? ACTOR_WALK_SPEED;
  const jog = opts.jogSpeed ?? ACTOR_JOG_SPEED;
  if (m.jogging && jog <= walk) m.jogging = false;
  const usePerspective = !m.jogging && opts.perspective25d !== false;
  const runScale = m.jogging ? opts.runScale : undefined;
  const groundSpeed = opts.groundSpeed;
  const baseSpeed = groundSpeed ?? opts.speed ?? (m.jogging ? jog : walk);
  const collision = opts.collision;
  const trace = m.trace ?? (m.trace = []);
  const prevX = m.x;
  const prevY = m.y;
  let curX = prevX;
  let curY = prevY;
  let facing = m.facing;
  /** 第一个还没走到的路径点 */
  let idx = 0;
  let timeLeft = dtMs;
  let screen = 0;
  let ground = 0;
  let moveTimeMs = 0;
  let planned = 0;
  let contact = false;
  let planX = curX;
  let planY = curY;
  let reaims = 0;
  /** 这一帧想走的位移（硬碰撞扫掠之前的计划位移，软碰撞按它判「是不是朝对方挤」） */
  let intendedX = 0;
  let intendedY = 0;
  /** 碰到的是不是别的角色（重规划原因：actor 还是 entity） */
  let hitActor = false;
  const ignore = collision ? collisionIgnoreFor(m, collision) : undefined;

  // 逐段消耗时间预算：当前点 → 路径点[0] → 路径点[1] …；被挡下 / 滑开时从新位置重新瞄准同一个路径点
  while (timeLeft > 0 && idx < waypoints.length) {
    const target = waypoints[idx];
    if (Math.abs(target.x - curX) <= REACH_EPS && Math.abs(target.y - curY) <= REACH_EPS) {
      // 已经站在这个路径点上：直接消耗，不花时间
      trace.push(target);
      idx++;
      continue;
    }
    let speed = baseSpeed;
    if (runScale) speed *= runScaleOf(runScale, target.x - curX, target.y - curY);
    else if (groundSpeed !== undefined && usePerspective) speed *= perspectiveSpeedScale(target.x - curX, target.y - curY);
    const step = advanceAlongPath({ x: curX, y: curY }, facing, [target], speed, timeLeft, opts.grid);
    if (step.moved <= 0) break; // 这点时间预算走不出 0.001 单位，或者速度为 0
    facing = step.facing;
    const full = step.arrived; // 计划走到路径点（否则是时间预算用完的半路点）
    const endX = step.pos.x;
    const endY = step.pos.y;
    const segMs = full ? (step.moved / speed) * 1000 : timeLeft;
    planned += step.moved;
    planX = endX;
    planY = endY;
    intendedX += endX - curX;
    intendedY += endY - curY;
    const allowed = collision?.segmentAllowed;
    if (allowed && !allowed({ x: curX, y: curY }, { x: endX, y: endY })) {
      contact = true;
      break;
    }
    let nextX = endX;
    let nextY = endY;
    let usedMs = segMs;
    let slid = false;
    if (collision) {
      // 碰撞体只按这一子步的扫掠范围有界查询（含切向滑移能走到的范围，见 collision.sweepQueryBounds）；
      // 接入了动态层时连别的角色一起拿（它们是硬碰撞体；让路的对方在放行名单里）
      const colliders = collision.registry.queryMapColliders(
        collision.mapId,
        sweepQueryBounds({ x: curX, y: curY }, { x: endX - curX, y: endY - curY }, collision.footprint),
        { includeDynamic: actor !== null },
      );
      const swept = sweepSegment({ x: curX, y: curY }, { x: endX, y: endY }, collision.footprint, colliders, ignore);
      if (swept.blocked) {
        contact = true;
        for (const id of swept.hitInstanceIds) {
          if (!info.hitInstanceIds.includes(id)) info.hitInstanceIds.push(id);
          if (collision.registry.getActor(id)) hitActor = true;
        }
        nextX = swept.pos.x;
        nextY = swept.pos.y;
        if (allowed && !allowed({ x: curX, y: curY }, { x: nextX, y: nextY })) break;
        // 撞上以后只算真走出来的那段的时间
        usedMs = Math.min(segMs, speed > 0 ? (swept.moved / speed) * 1000 : segMs);
        slid = !swept.atTarget;
      }
    }
    const movedX = nextX - curX;
    const movedY = nextY - curY;
    const segScreen = Math.hypot(movedX, movedY);
    screen += segScreen;
    ground += usePerspective ? perspectiveGroundDistance(movedX, movedY) : segScreen;
    moveTimeMs += usedMs;
    curX = nextX;
    curY = nextY;
    timeLeft -= usedMs;
    if (Math.hypot(endX - curX, endY - curY) <= REACH_EPS) {
      if (full) {
        // 真的走到了这个路径点
        trace.push(target);
        idx++;
      }
      continue;
    }
    // 没走到计划位置：被实体挡下。顶住不动就停；滑开了一点就从新位置重新瞄准（剩下的时间预算继续用）
    if (segScreen <= MIN_SLIDE_PROGRESS || ++reaims > MAX_SLIDE_REAIMS) break;
    if (slid) pushTracePoint(info.points, curX, curY, 'slide');
  }

  // 被实体挡下或滑开：这一帧没能走到计划位置
  const blocked = contact && Math.hypot(planX - curX, planY - curY) > REACH_EPS;
  let arrived = idx >= waypoints.length;
  if (!arrived && opts.allowNearArrival !== false && collision && blocked && screen < 0.25) {
    const last = waypoints[waypoints.length - 1];
    // 已经贴着障碍物边界停在终点合法接触半径内且本帧挤不动：正常结束步行，由 PlayerWalker 复核 reachTolerance。
    // 57 号「无假到达」：还得终点和自己之间没有隔着实体的障碍（薄玻璃对面的目标不算到了；终点自己压在实体里的算目的地）
    if (Math.hypot(last.x - curX, last.y - curY) <= collision.footprint.radius + 8
      && (!collision.segmentAllowed || collision.segmentAllowed({ x: curX, y: curY }, last))) {
      const near = collision.registry.queryMapColliders(
        collision.mapId,
        sweepQueryBounds({ x: curX, y: curY }, { x: last.x - curX, y: last.y - curY }, collision.footprint),
        { includeDynamic: actor !== null },
      );
      if (!solidBetween({ x: curX, y: curY }, last, collision.footprint, near, ignore)) arrived = true;
    }
  }
  travel.screen = screen;
  travel.ground = ground;
  travel.moveTimeMs = moveTimeMs;
  travel.blocked = blocked;
  travel.replanNeeded = blocked && screen < STALL_RATIO * planned;
  info.replanReason = travel.replanNeeded ? (hitActor ? 'actor' : 'entity') : null;
  // 停点：只在真的停住时记（这一帧挤不动：实际走的路不足计划的 10%）——贴着滑过去的帧不算停，
  // 一帧里滑到重新瞄准次数用完只是这一帧剩下的时间没用完，下一帧接着滑，也不是停
  if (travel.replanNeeded) pushTracePoint(info.points, curX, curY, 'stop');

  // 57 号 §4.5：一帧一次软碰撞（多次 stepActorMotion 分段推进时每段各算自己那段时间，加起来正好是整帧）
  if (actor && avoid && collision) {
    runSoftStep(actor, collision, avoid, info, { intendedX, intendedY, dtMs, x: curX, y: curY, writeBack: true });
  }

  m.x = curX;
  m.y = curY;
  m.facing = facing;
  if (arrived) m.path = [];
  else if (idx > 0) m.path = waypoints.slice(idx);
  if (screen > 1e-9) {
    // 相位按真正在走的时间推进（帧切分不影响总相位）；朝向对 0.15 以内的位移自己保持原值
    m.facingDir = facingDirFromDelta(m.x - prevX, m.y - prevY, m.facingDir);
    m.walkPhase += moveTimeMs * (m.jogging ? JOG_PHASE_RATE : WALK_PHASE_RATE);
    m.distanceWalked += screen;
  }
  if (arrived) m.jogging = false;
  return travel.replanNeeded
    ? { moved: screen, arrived, blocked, replanNeeded: true, replanReason: info.replanReason! }
    : { moved: screen, arrived, blocked };
}

/** 轨迹点按先后记，连续两个同一种点在同一位置不重复 */
function pushTracePoint(points: TracePoint[], x: number, y: number, kind: TracePoint['kind']): void {
  const last = points[points.length - 1];
  if (last && last.kind === kind && last.x === x && last.y === y) return;
  points.push({ x, y, kind });
}

/** 这次推进接不接动态层：collision.actorId 没给 = 不接。给了：注册表里还没有这个角色（或它换了地图）就先登记，再接上 */
function collisionActorOf(m: ActorMotion, collision: MotionCollisionContext | undefined): DynamicActor | null {
  const id = collision?.actorId;
  if (!id || !collision) return null;
  const registered = collision.registry.getActor(id);
  if (registered && registered.mapId === collision.mapId) return registered;
  return collision.registry.upsertActor({ id, mapId: collision.mapId, footprint: collision.footprint, pos: { x: m.x, y: m.y } });
}

export type ArrivalFacingMode = 'front' | 'keep_last' | 'look_at' | 'fixed';
export type WalkDispatchStatus = 'already_in_range' | 'walking' | 'blocked' | 'unreachable';

export interface WalkRequest {
  /** 到达后的朝向：front 正对镜头（小屋默认）、keep_last 保留末段朝向、look_at 看向 faceX、fixed 固定朝向 */
  arrivalFacing?: ArrivalFacingMode;
  faceX?: number;
  fixedFacing?: FacingDir;
  reachTolerance?: number;
  /** Require arrival at an authored foot position without the legacy obstacle tolerance. */
  strictArrival?: boolean;
  alternates?: readonly Vec2[];
  /** 目的地高亮圈画在哪（默认画在真实终点） */
  ringAt?: Vec2;
  onArrive?: () => void;
  onCancel?: () => void;
  onUnreachable?: (pt: Vec2) => void;
  /** 候选站位允许偏离目标多远（默认按到达容差推算；设施密集的室内地图可以放宽） */
  maxDrift?: number;
  /** 49 号 §3：双击地面，要求这一程跑起来（体力允许时） */
  forceRun?: boolean;
  /** 57 号：自定义自动小跑阈值（点物品接近默认使用 OBJECT_APPROACH_JOG_THRESHOLD = 160） */
  jogThreshold?: number;
}

interface PendingWalk {
  /** 这一程要到达的站位（57 号 §4.4：重规划发现已停在另一处合法站位旁时更新为它） */
  dest: Vec2;
  readonly arrivalFacing: ArrivalFacingMode;
  readonly faceX?: number;
  readonly fixedFacing?: FacingDir;
  readonly reachTolerance: number;
  readonly strictArrival?: boolean;
  readonly onArrive?: () => void;
  readonly onCancel?: () => void;
  readonly onUnreachable?: (pt: Vec2) => void;
}

/** 57 号 §4.4 补：顶住了换一层细格（PlayerWalker.setStallGridSource）时来源给的那一层 */
export interface StallGridSwitch {
  readonly grid: NavGrid;
  /** 换终点时才给：在 grid 上可站的候选站位；不给 = 沿用这一程原来的候选站位 */
  readonly candidates?: readonly Vec2[];
}

/**
 * 动态角色挡住接近路线或固定站位时的让路请求（公共移动层，不含场景 / 实体 ID 特判）。
 * 场景把玩家与真实可让路者（如 PetFollower）接线：确有人接手让路才返回 true，玩家据此有界等待；
 * 取消 / 到达 / 放弃 / 换目标时以 null 调用一次释放。
 */
export interface ActorYieldRequest {
  /** 需要让开的接触点：固定站位，或途中本次阻挡首次发生处的挡路角色脚点 */
  readonly point: Vec2;
  /** 玩家当前脚点（接近线段判定的起点） */
  readonly from: Vec2;
  /** 让路落脚点离 point 与「from → point」线段的最小距离 */
  readonly clearance: number;
  /** 触发本次让路请求的动态角色 id */
  readonly blockers: readonly string[];
}

export interface PlayerWalkerOptions {
  readonly segmentAllowed?: (from: Vec2, to: Vec2) => boolean;
  /**
   * 动态角色挡住途中路线或 strictArrival 目的地时请求让路（场景只负责接线给可让路者）：返回 true 表示确有可让路者已接手，
   * 玩家在同一程有界的让路预算内等它真实走开；返回 false（如目标被别的角色占着）不延长等待、按原逻辑快速失败。
   * 传 null 释放当前让路请求。
   */
  readonly actorYield?: (req: ActorYieldRequest | null) => boolean;
  readonly grid: NavGrid;
  readonly mask?: NavMask;
  /** 逐段门禁校验；路径被拦下时返回 blocked，绝不绕过 */
  readonly gateCheck?: (from: Vec2, path: readonly Vec2[]) => GateCheckResult | null;
  /** 关闭后不再自动小跑（默认开启，沿用小屋语义） */
  readonly autoJog?: boolean;
  /** 路径中途复核间隔（动态门禁关闭时停下并提示），0 = 不复核 */
  readonly revalidateMs?: number;
  /** 49 号 §3–4：移动风格、双击强跑、走跑迟滞与体力；省略 = 原行为 */
  readonly session?: MoveSession;
  readonly hooks?: {
    /**
     * 这一程去不了（当场没路，或者走着走着挤不动 / 离目标太远）。own = 这一程自己带了 onUnreachable：场景级的统一提示据此决定要不要再说一遍。
     * 注意当场派不出去时请求自己的 onUnreachable 不会被调用（派发的返回状态就是 unreachable），只剩这个钩子出声。
     */
    onUnreachable?: (pt: Vec2, own?: boolean) => void;
    onBlocked?: (gate: GateCheckResult) => void;
    /** 新的步行开始：场景在这里画点击涟漪与目的地高亮圈 */
    onWalkStart?: (dest: Vec2, ringAt: Vec2) => void;
    /** 49 号 §3：双击把当前步行升级为跑（或体力不够、改说「走一会儿」）：场景在这里给目的地圈补双波纹 */
    onRunStart?: (dest: Vec2, ringAt: Vec2, refused: boolean) => void;
    /** 步行结束（到达、取消或被打断）：场景在这里收起目的地圈 */
    onWalkEnd?: () => void;
  };
}

/** 一次移动里的意图与剩余路径长度：remaining 按真实走过的路递减（57 号 §4.1：每帧按实际剩余折线重算），不重扫整条路线 */
interface ActiveMove {
  intent: MoveIntent;
  /** 蹦跳风格：全程 skip 步态 */
  skipping: boolean;
  /** 分派时的路径长度（双击强跑的减速阈值按它算） */
  initial: number;
  remaining: number;
  /** forceRun 的减速阈值 */
  brakeAt: number;
  /** 本程自动小跑阈值 */
  jogThreshold: number;
}

/** 还在跑的这一程的减速阈值：双击强跑按自己的阈值，其余按 RUN_END_AT */
function brakeDistanceOf(move: ActiveMove): number {
  return move.intent === 'forceRun' ? move.brakeAt : RUN_END_AT;
}

/** 减速阈值仍按路径长度判定。帧内可能转弯，按各段速度计算跑到阈值的时间。 */
function runBudgetMs(m: ActorMotion, distance: number, speed: number, budget: number, scale?: RunScale): number {
  if (!scale) return distance < speed * budget / 1000 ? Math.max(0, distance / speed * 1000) : budget;
  if (distance >= speed * budget * Math.max(1, scale.x, scale.y) / 1000) return budget;
  let from: Vec2 = m;
  let ms = 0;
  for (const target of m.path) {
    const dx = target.x - from.x, dy = target.y - from.y;
    const segment = Math.hypot(dx, dy);
    ms += Math.min(segment, distance) / (speed * runScaleOf(scale, dx, dy)) * 1000;
    if (ms >= budget) return budget;
    if (segment >= distance) return Math.max(0, ms);
    distance -= segment;
    from = target;
  }
  return budget;
}

/** 57 号 §4.4：分派时的请求语义——撞上实体 / 网格变化后按同一组候选目的地重规划，回调、目的地圈都不动 */
interface ActiveWalk {
  readonly candidates: readonly Vec2[];
  readonly reachTolerance: number;
  readonly maxEndpointDrift: number | undefined;
  readonly jogThreshold: number;
  readonly strictArrival?: boolean;
}

/**
 * 四张物理地图共用的主角移动控制器。
 * 一个实例同时只保留一个移动意图：新的意图会先取消旧的（触发旧意图的 onCancel），到达回调只触发一次。
 */
export class PlayerWalker {
  readonly motion: ActorMotion;
  /** 姿态锁（坐 / 卧 / 洗澡 / 离场期间不推进、不被新目标打断，除非显式解锁） */
  locked = false;
  private pending: PendingWalk | null = null;
  private pendingDest: Vec2 | null = null;
  private grid: NavGrid;
  private mask: NavMask | undefined;
  private readonly gateCheck?: (from: Vec2, path: readonly Vec2[]) => GateCheckResult | null;
  private readonly segmentAllowed?: (from: Vec2, to: Vec2) => boolean;
  private readonly autoJog: boolean;
  private readonly actorYield?: (req: ActorYieldRequest | null) => boolean;
  private actorYieldRequested = false;
  /** 途中同一段阻挡的接触点固定在首次碰撞处，宠物侧移后不会把请求点跟着带走。 */
  private routeYield: { point: Vec2; blockerId: string } | null = null;
  private routeYieldRequestIn = 0;
  private readonly revalidateMs: number;
  private revalidateIn = 0;
  private readonly hooks: PlayerWalkerOptions['hooks'];
  private readonly session: MoveSession | undefined;
  /** 当前这次移动的意图与剩余路径（接入了 MoveSession 才有） */
  private move: ActiveMove | null = null;
  /** 走 ⇄ 跑的速度渐变：from = 切换前的速度，t = 已经渐变了多久 */
  private ramp: { from: number; t: number } | null = null;
  /** 最近一次双击强跑被体力拒绝（场景据此说「走一会儿」） */
  runRefused = false;
  /**
   * 57 号 M2 / C13：动作兼容约束（按 gaitCompat 的表：推车 / 补货车 'no_skip' 禁蹦跳并保留全局 skip 偏好，解除后恢复）。
   * 场景用 setMoveAction 按此刻在做什么切换，不在场景里手写约束
   */
  private gaitConstraint: GaitConstraint = 'free';
  private action: MoveAction = 'free';
  /** 57 号 M2：可选实体碰撞上下文 */
  private collision: MotionCollisionContext | undefined;
  /** 57 号 §4.4：这一程的请求语义（没有在走的移动、或路径是外部直接写的时为 null） */
  private walk: ActiveWalk | null = null;
  /** 57 号 §4.4：setGrid 复核出剩余路径在新网格上已不通，下一帧先重规划 */
  private replanRequested = false;
  /** 最近一次重规划的原因（57 号 §4.1：grid = 网格变了；entity / actor = 顶住了；null = 还没重规划过） */
  lastReplanReason: ReplanReason | null = null;
  /** 顶住实体不动的累计时间（毫秒，按帧累计）：满 REPLAN_DEBOUNCE_MS 重规划一次 */
  private stallMs = 0;
  private actorYieldMs = 0;
  /** 重规划之后仍然挤不动的时间（毫秒）：满 STALL_GIVE_UP_MS 先看能不能换一层细格，不能就如实结束 */
  private stallAfterReplanMs = 0;
  private replanned = false;
  /**
   * 57 号 §4.4 补：这一层细格上重规划之后仍然挤不动时，换哪一层细格再试一次（见 setStallGridSource）；没接就如实结束
   */
  private stallGridSource?: (candidates: readonly Vec2[]) => StallGridSwitch | null;
  /** 这一程已经换过一层细格：一程只换一次 */
  private stallGridSwitched = false;
  /** 57 号 §4.4：这个主角到目前为止重规划过多少次（诊断 / 测试用） */
  replans = 0;

  constructor(start: Vec2, opts: PlayerWalkerOptions) {
    this.motion = createActorMotion(start);
    this.grid = opts.grid;
    this.mask = opts.mask;
    this.gateCheck = opts.gateCheck;
    this.segmentAllowed = opts.segmentAllowed;
    this.autoJog = opts.autoJog ?? true;
    this.actorYield = opts.actorYield;
    this.revalidateMs = opts.revalidateMs ?? 400;
    this.hooks = opts.hooks;
    this.session = opts.session;
  }

  get walking(): boolean {
    return this.motion.path.length > 0;
  }

  get jogging(): boolean {
    return this.motion.jogging;
  }

  /** 49 号 §3.1：当前这次移动的步态（脚印、肢体动画、类名共用同一份） */
  get gait(): GaitKind {
    return this.motion.skipping ? 'skip' : this.motion.jogging ? 'run' : 'walk';
  }

  /** 49 号 §3：移动风格开关（人物动作菜单的 Skip） */
  get skipping(): boolean {
    return this.motion.skipping === true;
  }

  get hasPending(): boolean {
    return this.pending !== null;
  }

  get pos(): Vec2 {
    return { x: this.motion.x, y: this.motion.y };
  }

  /** 当前这次步行的终点（目的地高亮圈画在这里）；没有在走时为 null */
  get dest(): Vec2 | null {
    return this.pendingDest;
  }

  get facing(): 1 | -1 {
    return this.motion.facing;
  }

  get facingDir(): FacingDir {
    return this.motion.facingDir;
  }

  /**
   * 57 号 M2：设置动作兼容约束（例如推车/补货车禁 skip，解除后自动恢复全局 skip 偏好）。
   * 新代码用 setMoveAction（按 gaitCompat 的表定约束）；这里保留给只认约束的调用方和单测。
   */
  setGaitConstraint(constraint: GaitConstraint): void {
    this.gaitConstraint = constraint;
    if (constraint === 'no_skip' && this.motion.skipping) {
      this.motion.skipping = false;
      if (this.move) this.move.skipping = false;
    } else if (constraint === 'free' && this.session?.style === 'skip' && this.move && this.move.intent !== 'forceRun') {
      this.motion.skipping = true;
      this.move.skipping = true;
      this.motion.jogging = false;
    }
    this.syncGaitLimit();
  }

  /** 57 号 C13：主角此刻在做什么（gaitCompat 的 MoveAction）——拿车 / 还车时由场景（地图 lane）切换 */
  get moveAction(): MoveAction {
    return this.action;
  }

  /**
   * 57 号 M2-4.1.d：按 gaitCompat 的兼容表约束步态——cart / trolley 禁 skip（偏好保留、还车恢复），
   * ride / seat / lie 由场景用 setLocked 锁自由移动（表里写明不能走，这里不替场景锁）。
   */
  setMoveAction(action: MoveAction): void {
    this.action = action;
    this.setGaitConstraint(gaitConstraintOf(action));
  }

  /** 57 号 C13：有效步态此刻被哪个动作降了级（开着 Skip 偏好、又推着车 → 'cart'）；没被限 = null */
  get gaitLimit(): MoveAction | null {
    return this.gaitConstraint === 'no_skip' ? this.action : null;
  }

  /** 被降级的事实记到 motion 上（渲染侧 / 调试图层只读它，不在渲染器里偷偷切动画）：只有 Skip 偏好真的被压住时才算 */
  private syncGaitLimit(): void {
    if (this.gaitLimit !== null && this.session?.style === 'skip') this.motion.gaitLimitedBy = this.action;
    else delete this.motion.gaitLimitedBy;
  }

  /** 57 号 M2：绑定或解除实体几何碰撞上下文（带 actorId 时同时把主角登记进注册表的动态层；解绑时摘掉） */
  setCollisionContext(ctx: MotionCollisionContext | undefined): void {
    const prev = this.collision;
    this.collision = ctx;
    if (ctx?.actorId) collisionActorOf(this.motion, ctx);
    else if (!ctx && prev?.actorId) prev.registry.removeActor(prev.actorId);
  }

  /**
   * 场景切换网格（小屋搬动家具后重建导航）时同步，人物当前位置保持不变。
   * 57 号 §4.4：还在走的那条路线在新网格 / 掩码上已经不通（家具搬到了剩下的路上）：下一帧先按新网格重规划。
   */
  setGrid(grid: NavGrid, mask?: NavMask): void {
    this.grid = grid;
    this.mask = mask;
    const path = this.motion.path;
    this.replanRequested =
      path.length > 0 && this.walk !== null && !isPathClear(grid, { x: this.motion.x, y: this.motion.y }, path, mask);
    if (this.replanRequested) this.lastReplanReason = 'grid';
  }

  /** 直接同步站位与朝向（仅用于初始化、合法入座 / 起身、门户到达），同时取消未完成的意图 */
  setPose(x: number, y: number, facingDir?: FacingDir, opts: { lock?: boolean } = {}): void {
    this.cancel('pose');
    this.motion.x = x;
    this.motion.y = y;
    this.stopRun();
    this.motion.path = [];
    // 57 号 §4.5：姿态过渡（入座 / 门户）是合法的直接写坐标——动态层里自己的脚点跟着过去
    syncActorPos(this.motion, this.collision);
    if (facingDir) {
      this.motion.facingDir = facingDir;
      if (facingDir === 'left') this.motion.facing = -1;
      else if (facingDir === 'right') this.motion.facing = 1;
    }
    if (opts.lock !== undefined) this.locked = opts.lock;
  }

  setFacingDir(dir: FacingDir): void {
    this.motion.facingDir = dir;
    if (dir === 'left') this.motion.facing = -1;
    else if (dir === 'right') this.motion.facing = 1;
  }

  setLocked(locked: boolean): void {
    this.locked = locked;
    if (locked) {
      // 姿态锁只是清掉未完成的脚步，不触发到达 / 取消回调
      this.motion.path = [];
      this.stopRun();
      this.walk = null;
      this.resetStall();
    }
  }

  /** 取消当前移动；返回是否确有一个尚未完成的意图被打断 */
  cancel(reason: 'user' | 'pose' | 'pose_lock' | 'scene' = 'user'): boolean {
    const prev = this.pending;
    this.pending = null;
    this.pendingDest = null;
    this.motion.path = [];
    this.stopRun();
    this.revalidateIn = 0;
    this.walk = null;
    this.resetStall();
    if (prev) prev.onCancel?.();
    if (reason !== 'pose' && reason !== 'pose_lock') this.hooks?.onWalkEnd?.();
    return Boolean(prev);
  }

  /** 顶住实体 / 重规划的去抖状态归零（新的移动开始、移动结束、取消、姿态锁时） */
  private resetStall(): void {
    this.releaseActorYield();
    this.stallMs = 0;
    this.actorYieldMs = 0;
    this.stallAfterReplanMs = 0;
    this.replanned = false;
    this.replanRequested = false;
    this.stallGridSwitched = false;
    this.routeYieldRequestIn = 0;
  }

  /** 结束当前让路请求（只发一次；取消、换目标、到达、放弃、让路预算耗尽共用） */
  private releaseActorYield(): void {
    this.routeYield = null;
    if (!this.actorYieldRequested) return;
    this.actorYieldRequested = false;
    this.actorYield?.(null);
  }

  /**
   * 57 号 §4.4 补：顶住了换一层细格再试一次的来源（小屋：这一程走二级细格时给一级）。
   * 重规划之后仍然挤不动时先问它一次（带上这一程的候选站位）：给了另一层，就在那一层上按候选站位（来源可以换成在那一层上
   * 可站的点）重规划，有路接着走；没给、给的还是这一层、或者换了也没有路，照旧如实结束（去不了只报一次）。
   * 一程只换一次；新的移动、取消、姿态锁、到达都清零。传 undefined 解除。
   *
   * 为什么需要：同一层上重规划只会得到同一条路。小屋的二级细格贴着家具边，两件家具相接的死角（衣柜和床头）进去就出不来；
   * 一级的路整段离家具一个身位，本来就能绕过去。
   */
  setStallGridSource(source: ((candidates: readonly Vec2[]) => StallGridSwitch | null) | undefined): void {
    this.stallGridSource = source;
  }

  /** 点地面：目标点可走就精确走到那一点，否则在它周围的合法接近点里选最近的；不可达时提示且不移动 */
  moveTo(target: Vec2, req: WalkRequest = {}): WalkDispatchStatus {
    const dest = clampFloorPoint(target, this.grid);
    const candidates = isPixelPassable(this.grid, dest.x, dest.y, this.mask)
      ? [dest]
      : buildApproachCandidates(dest, this.grid, [], this.mask);
    return this.dispatch(candidates, { ...req, reachTolerance: req.reachTolerance ?? 10 }, { maxEndpointDrift: req.maxDrift ?? 18 });
  }

  /** 走近一个对象 / 人物：到达并校验接触距离后才触发回调，绝不无路强行触发 */
  walkToPoint(target: Vec2, faceX: number, onArrive: () => void, req: Omit<WalkRequest, 'onArrive'> = {}): WalkDispatchStatus {
    const reachTolerance = req.reachTolerance ?? DEFAULT_APPROACH_TOLERANCE;
    const candidates = [target, ...(req.alternates ?? [])].flatMap((pt) => buildApproachCandidates(pt, this.grid, [], this.mask));
    return this.dispatch(
      candidates,
      {
        ...req,
        onArrive,
        reachTolerance,
        faceX: req.faceX ?? faceX,
        arrivalFacing: req.arrivalFacing ?? 'look_at',
        jogThreshold: req.jogThreshold ?? OBJECT_APPROACH_JOG_THRESHOLD,
      },
      { maxEndpointDrift: req.maxDrift ?? Math.max(reachTolerance + 6, 22) },
    );
  }

  /** 走向一个固定的合法站位（站点 standX / standY、门禁前等待位）：不生成环绕备选点 */
  walkToSpot(target: Vec2, req: WalkRequest = {}): WalkDispatchStatus {
    const reachTolerance = req.reachTolerance ?? (req.strictArrival ? 6 : DEFAULT_APPROACH_TOLERANCE);
    return this.dispatch(
      [clampFloorPoint(target, this.grid)],
      { ...req, reachTolerance },
      { maxEndpointDrift: req.strictArrival ? 0 : req.maxDrift ?? Math.max(reachTolerance + 6, 22) },
    );
  }

  /** 让主角看向某个世界点（面向刚到达的对象） */
  faceToward(target: Vec2, threshold = 6): void {
    if (Math.abs(target.x - this.motion.x) > threshold) {
      this.motion.facing = target.x >= this.motion.x ? 1 : -1;
      this.motion.facingDir = this.motion.facing === 1 ? 'right' : 'left';
    }
  }

  /** 每帧推进；返回本帧是否发生了位置变化 */
  tick(dtMs: number, projection?: MotionProjection): boolean {
    const m = this.motion;
    if (this.locked || m.path.length === 0) {
      // 原地不动的帧：这一帧没有走过的路（停住的角色零多余物理；接了动态层时只在脚点变了的情况下同步一次）
      if (m.frameTravel) resetFrameTravel(m.frameTravel);
      if (m.traceInfo) resetTraceInfo(m.traceInfo, m.avoid);
      syncActorPos(m, this.collision, true);
      return false;
    }
    if (this.gateCheck && this.revalidateMs > 0) {
      this.revalidateIn -= dtMs;
      if (this.revalidateIn <= 0) {
        this.revalidateIn = this.revalidateMs;
        const denial = this.gateCheck({ x: m.x, y: m.y }, m.path);
        if (denial && !denial.allowed) {
          this.cancel('scene');
          this.hooks?.onBlocked?.(denial);
          return false;
        }
      }
    }
    if (this.replanRequested) {
      // 57 号 §4.4：家具搬动 / 门变化后剩余路径在新网格上已不通：这一帧先重规划再走
      this.replanRequested = false;
      this.replanWalk();
      if (m.path.length === 0) return false;
    }
    // 57 号 §4.1：给透视前的地面速度，stepActorMotion 逐段按各自方向折算。
    const res = this.session
      ? this.advance(dtMs, projection)
      : stepActorMotion(m, dtMs, {
          grid: this.grid,
          perspective25d: projection?.perspective25d ?? Boolean(m.skipping),
          runScale: projection?.runScale ?? DEFAULT_HUMAN_RUN_SCALE,
          groundSpeed: m.jogging ? ACTOR_JOG_SPEED : ACTOR_WALK_SPEED,
          collision: this.collision,
          allowNearArrival: !this.pending?.strictArrival,
        });
    if (!res.arrived) {
      this.trackStall(res, dtMs);
      return res.moved > 0;
    }
    const moved = res.moved > 0;
    // 被挡下以后的「贴着停下算到达」要再复核一次终点和自己之间没隔着东西（57 号「无假到达」）
    this.finishArrival(res.blocked === true);
    return moved;
  }

  /**
   * 到达收尾：复核与目的地的实际距离（离远了如实报去不了），回调只在这里触发一次。
   * nearArrival = 不是走到路径终点，而是被挡下 / 重规划发现在容差内：再要求目标和脚下之间没有隔着实体的障碍。
   */
  private finishArrival(nearArrival = false): void {
    const m = this.motion;
    this.stopRun();
    this.walk = null;
    this.resetStall();

    const pending = this.pending;
    this.pending = null;
    this.pendingDest = null;
    if (pending) {
      // 抵达后再校验一次与目标锚点的实际距离，杜绝半途错位触发
      const dist = Math.hypot(pending.dest.x - m.x, pending.dest.y - m.y);
      // 57 号「无假到达」：贴着停下 / 滑到容差里的时候，薄玻璃、桌缝对面的目标不算到了——中间不能隔着实体或别的角色
      const separated = pending.strictArrival ? this.separatedFrom(pending.dest, true)
        : nearArrival && dist > REACH_EPS && this.separatedFrom(pending.dest);
      if (dist > pending.reachTolerance || separated) {
        pending.onUnreachable?.(pending.dest);
        this.hooks?.onUnreachable?.(pending.dest, pending.onUnreachable !== undefined);
      } else {
        this.applyArrivalFacing(pending.arrivalFacing, pending.faceX, pending.fixedFacing);
        pending.onArrive?.();
      }
    } else {
      this.applyArrivalFacing('front');
    }
    this.hooks?.onWalkEnd?.();
  }

  /** 57 号「无假到达」：脚下到 dest 之间有没有隔着实体的障碍（没接实体碰撞 = 没有障碍可隔） */
  private separatedFrom(dest: Vec2, strict = false): boolean {
    const collision = this.collision;
    if (!collision) return false;
    const m = this.motion;
    const near = collision.registry.queryMapColliders(
      collision.mapId,
      sweepQueryBounds({ x: m.x, y: m.y }, { x: dest.x - m.x, y: dest.y - m.y }, collision.footprint),
      { includeDynamic: collision.actorId !== undefined },
    );
    const from = { x: m.x, y: m.y };
    const ignore = collisionIgnoreFor(m, collision);
    if (strict) return !isSegmentClear(from, dest, collision.footprint, near, ignore)
      || collision.segmentAllowed?.(from, dest) === false;
    return solidBetween(from, dest, collision.footprint, near, ignore);
  }

  /**
   * 57 号 §4.4：顶住实体挤不动（stepActorMotion 的 replanNeeded）→ 累计 REPLAN_DEBOUNCE_MS 后按当前网格重规划一次；
   * 重规划之后仍累计 STALL_GIVE_UP_MS 挤不动 → 不再顶着推，如实结束（去不了）。时间按帧累计，和 revalidateIn 同一口径，
   * 等门这类 tick(0) 的帧不计时；一旦真的走动了就从头算。
   */
  private trackStall(res: MotionStepResult, dtMs: number): void {
    if (!res.replanNeeded || !this.walk) {
      this.stallMs = 0;
      this.stallAfterReplanMs = 0;
      this.replanned = false;
      return;
    }
    if (this.shouldAwaitActorYield(dtMs)) return;
    this.releaseActorYield();
    if (this.replanned) {
      this.stallAfterReplanMs += dtMs;
      if (this.stallAfterReplanMs >= STALL_GIVE_UP_MS) this.giveUpStalledWalk();
      return;
    }
    this.stallMs += dtMs;
    if (this.stallMs >= REPLAN_DEBOUNCE_MS) {
      this.replanned = true;
      this.lastReplanReason = res.replanReason ?? this.motion.traceInfo?.replanReason ?? 'entity';
      this.replanWalk();
    }
  }

  /** Keep the original intent alive while the shared collision system lets a moving actor clear the route. */
  private shouldAwaitActorYield(dtMs: number): boolean {
    const walk = this.walk;
    const collision = this.collision;
    const trace = this.motion.traceInfo;
    if (!walk || !collision || trace?.replanReason !== 'actor' || this.actorYieldMs >= ROUTE_ACTOR_YIELD_MS) {
      return false;
    }
    // 地面走跑没有到达回调，取实际路径终点。点击光圈可能在障碍另一侧。
    const dest = this.pending?.dest ?? this.motion.path[this.motion.path.length - 1];
    if (!dest || !trace.hitInstanceIds.length) return false;
    const tolerance = this.pending?.reachTolerance ?? walk.reachTolerance;
    const blockers: DynamicActor[] = [];
    for (const id of trace.hitInstanceIds) {
      const blocker = collision.registry.getActor(id);
      // 命中集合同时含有角色和它身旁的静态设施碰撞体：只筛动态角色，不能因为混入静态设施就否决角色让路等待。
      if (blocker && blocker.mapId === collision.mapId) blockers.push(blocker);
    }
    if (!blockers.length) return false;
    for (const blocker of blockers) {
      const clearance = blocker.footprint.radius + collision.footprint.radius + tolerance;
      if (Math.hypot(dest.x - blocker.pos.x, dest.y - blocker.pos.y) <= clearance) {
        return this.shouldAwaitDestinationYield(walk, collision, dest, tolerance, blockers.map((b) => b.id), dtMs);
      }
    }
    // 只有一个明确的阻挡者角色时才请求侧让，多人占道沿用有界等待。
    if (blockers.length === 1) this.requestRouteActorYield(blockers[0]!, collision.footprint.radius + tolerance, dtMs);
    this.actorYieldMs += dtMs;
    return true;
  }

  /**
   * 途中让位复用目的地让路的请求与 planYieldSpot。接触点固定在本次首次阻挡处，侧移期间只刷新同一请求；
   * 请求至少间隔 ROUTE_ACTOR_YIELD_REQUEST_MS，宠物已有让路路径时不重复做高成本落点规划。
   */
  private requestRouteActorYield(blocker: DynamicActor, approachRadius: number, dtMs: number): void {
    if (!this.actorYield) return;
    if (this.routeYieldRequestIn > 0) {
      this.routeYieldRequestIn -= dtMs;
      return;
    }
    this.routeYieldRequestIn = ROUTE_ACTOR_YIELD_REQUEST_MS;
    const clearance = blocker.footprint.radius + approachRadius + DEST_YIELD_CLEARANCE_MARGIN;
    const cached = this.routeYield;
    if (cached && (cached.blockerId !== blocker.id
      || Math.hypot(cached.point.x - blocker.pos.x, cached.point.y - blocker.pos.y) > clearance)) {
      // 同一程后来在别处再次被挡：旧接触点已经不代表当前阻挡，先释放再按新接触点请求。
      this.releaseActorYield();
    }
    const point = this.routeYield?.point ?? { x: blocker.pos.x, y: blocker.pos.y };
    const req: ActorYieldRequest = {
      point,
      from: { x: this.motion.x, y: this.motion.y },
      clearance,
      blockers: [blocker.id],
    };
    if (this.actorYield(req)) {
      this.actorYieldRequested = true;
      this.routeYield = { point, blockerId: blocker.id };
    } else if (this.actorYieldRequested) {
      // 原接手已到期且当前无法侧让：清掉旧请求，下一次有界重试仍按原快速失败预算结算。
      this.releaseActorYield();
    }
  }

  /**
   * 固定站位（strictArrival）被角色占在目标点旁：只有场景接了可让路者、并且确实有可让路者接手本次请求时才
   * 在同一程有界的 actorYieldMs 预算内等待。等待期间不推进撞墙放弃计时；一旦不再被角色顶住（真的走动），
   * stepActorMotion 照常推进，到达与 separatedFrom 复核仍按原容差、原碰撞判定。别的角色占着目标（请求无人接手）
   * 立即返回 false，走原来的重规划 / 快速失败流程。
   */
  private shouldAwaitDestinationYield(
    walk: ActiveWalk,
    collision: MotionCollisionContext,
    dest: Vec2,
    tolerance: number,
    hitIds: readonly string[],
    dtMs: number,
  ): boolean {
    if (!this.actorYield || !walk.strictArrival) return false;
    const near: DynamicActor[] = [];
    for (const id of hitIds) {
      const blocker = collision.registry.getActor(id);
      if (!blocker || blocker.mapId !== collision.mapId) continue;
      const clearance = blocker.footprint.radius + collision.footprint.radius + tolerance;
      if (Math.hypot(dest.x - blocker.pos.x, dest.y - blocker.pos.y) <= clearance) near.push(blocker);
    }
    if (!near.length) return false;
    const maxClearance = Math.max(...near.map(b => b.footprint.radius + collision.footprint.radius + tolerance));
    const req: ActorYieldRequest = {
      point: { x: dest.x, y: dest.y },
      from: { x: this.motion.x, y: this.motion.y },
      clearance: maxClearance + DEST_YIELD_CLEARANCE_MARGIN,
      blockers: near.map(b => b.id),
    };
    if (!this.actorYield(req)) return false;
    this.actorYieldRequested = true;
    this.actorYieldMs += dtMs;
    return true;
  }

  /**
   * 57 号 §4.4 补：重规划之后仍然挤不动。能换一层细格就换过去按候选站位再规划一次，有路接着走；
   * 换不了、或者换了也没有路，如实结束这次移动（没路时 replanWalk 已经收尾，这里不再收一次）。
   */
  private giveUpStalledWalk(): void {
    const walk = this.walk;
    const other = this.stallGridSwitched || !walk ? null : this.stallGridSource?.(walk.candidates);
    if (!other || other.grid === this.grid || !walk) {
      this.abandonWalk();
      return;
    }
    this.stallGridSwitched = true;
    this.grid = other.grid;
    if (!this.pending?.strictArrival && other.candidates?.length) this.walk = { ...walk, candidates: other.candidates };
    this.stallAfterReplanMs = 0;
    this.replanWalk();
  }

  /**
   * 57 号 §4.4：按当前网格 / 掩码 / 门禁，从当前位置重新规划到同一组候选目的地（请求语义不变）。
   * 已经停在合法接触范围内：按到达收尾；无路：如实结束；被门禁拦下：和分派时一样报 blocked。
   */
  private replanWalk(): void {
    const walk = this.walk;
    if (!walk) return;
    const m = this.motion;
    this.replans += 1;
    const plan = planApproachPath(this.grid, { x: m.x, y: m.y }, walk.candidates, {
      maxEndpointDrift: walk.maxEndpointDrift,
      reachTolerance: walk.reachTolerance,
      jogThreshold: this.autoJog ? walk.jogThreshold : Number.POSITIVE_INFINITY,
      mask: this.mask,
      gateCheck: this.gateCheck,
      segmentAllowed: this.segmentAllowed,
    });
    if (plan.status === 'unreachable') {
      this.abandonWalk();
      return;
    }
    if (plan.status === 'blocked') {
      if (plan.gate) this.hooks?.onBlocked?.(plan.gate);
      this.cancel('scene');
      return;
    }
    if (plan.status === 'already_in_range') {
      if (this.gateCheck) {
        const denial = this.gateCheck({ x: m.x, y: m.y }, [plan.dest]);
        if (denial && !denial.allowed) {
          this.hooks?.onBlocked?.(denial);
          this.cancel('scene');
          return;
        }
      }
      // 滑开 / 被挡停下的位置已经在这程的合法接触范围内：按到达收尾（中间隔着东西的按「去不了」，见 finishArrival）
      if (this.pending) this.pending.dest = plan.dest;
      m.path = [];
      this.finishArrival(true);
      return;
    }
    // 有路：步态不变（走 ⇄ 跑的迟滞下一帧按新的剩余路径判断），目的地圈和回调都不动；
    // 到达复核按这一次寻到的终点算（候选站位有几个时，重规划选中的可以是另一个；换层时来源也可以换终点）
    m.path = plan.path;
    if (this.pending) this.pending.dest = plan.dest;
    this.revalidateIn = this.revalidateMs;
    if (this.move) this.move.remaining = plan.totalLength;
  }

  /** 57 号 §4.4：重规划之后仍然挤不动，或重规划已经无路：如实结束这次移动（和「到了但离目标太远」同一套回调，不算取消） */
  private abandonWalk(): void {
    const m = this.motion;
    const pt = this.pending?.dest ?? this.pendingDest ?? this.walk?.candidates[0] ?? { x: m.x, y: m.y };
    this.pendingDest = null;
    const pending = this.pending;
    this.pending = null;
    m.path = [];
    this.stopRun();
    this.walk = null;
    this.resetStall();
    pending?.onUnreachable?.(pt);
    this.hooks?.onUnreachable?.(pt, pending?.onUnreachable !== undefined);
    this.hooks?.onWalkEnd?.();
  }

  /** 49 号 §3.1–3.2：分派时按风格和意图定第一步的走 / 跑；起步不渐变，就是这一步的速度 */
  private beginMove(length: number, force: boolean, jogThreshold = JOG_DISTANCE_THRESHOLD): void {
    const session = this.session!;
    const m = this.motion;
    // Skip 风格下双击或处于 no_skip 约束（推车/补货车，按 gaitCompat 的表）：这一程改用正常走/跑，不修改全局 session.style
    const skipping = session.style === 'skip' && !force && this.gaitConstraint !== 'no_skip' && gaitAllowed(this.action, 'skip');
    this.syncGaitLimit();
    const canRun = session.canRun(session.now());
    let intent: MoveIntent = 'auto';
    if (!this.autoJog) intent = 'walkOnly';
    else if (force && !skipping) intent = canRun ? 'forceRun' : 'walkOnly';
    this.runRefused = force && !skipping && !canRun;
    this.move = { intent, skipping, initial: length, remaining: length, brakeAt: forceRunBrakeAt(length), jogThreshold };
    m.skipping = skipping;
    m.jogging = !skipping && runWanted(intent, length, false, this.move.brakeAt, jogThreshold) && session.beginRun(session.now());
  }

  /** 这次移动结束（到达、取消、姿态锁、传送）：意图与渐变清掉，跑步计时停下 */
  private stopRun(): void {
    if (this.session) this.session.endRun(this.session.now());
    this.motion.jogging = false;
    this.motion.skipping = false;
    this.move = null;
    this.ramp = null;
  }

  /** 走 ⇄ 跑：按剩余路径的迟滞和体力定这一步的步态；切换时速度短渐变（走 → 跑 0.18 秒、跑 → 走 0.12 秒） */
  private syncGait(): void {
    const m = this.motion;
    const session = this.session!;
    const move = this.move;
    const now = session.now();
    // 每帧先问一次体力（顺手把恢复结算到这一帧）：正在跑时体力见底（或被上一帧的分段扣光）就降走
    const canRun = session.canRun(now);
    if (!move || move.skipping || !this.autoJog) return;
    const want = canRun && runWanted(move.intent, move.remaining, m.jogging, move.brakeAt, move.jogThreshold);
    if (want === m.jogging) return;
    if (want) session.beginRun(now);
    else session.endRun(now);
    this.ramp = { from: m.jogging ? ACTOR_JOG_SPEED : ACTOR_WALK_SPEED, t: 0 };
    m.jogging = want;
  }

  /** 渐变中的实际速度；没有渐变时返回 undefined（用这一步走 / 跑的固定速度） */
  private rampedSpeed(dtMs: number): number | undefined {
    const ramp = this.ramp;
    if (!ramp) return undefined;
    const target = this.motion.jogging ? ACTOR_JOG_SPEED : ACTOR_WALK_SPEED;
    const duration = target > ramp.from ? RAMP_UP_MS : RAMP_DOWN_MS;
    ramp.t = Math.min(duration, ramp.t + dtMs);
    const speed = ramp.from + ((target - ramp.from) * ramp.t) / duration;
    if (ramp.t >= duration) this.ramp = null;
    return speed;
  }

  /**
   * 接入了 MoveSession 的一帧：先定走 / 跑再推进，这一帧里按实际分段（57 号 §4.1：不把帧末的步态套到前面的路段）：
   * - 体力在这一帧里见底：「跑到见底 + 剩下的时间走路」；
   * - 剩余路径在这一帧里降到减速阈值：「跑到阈值 + 剩下的时间走路」。
   * 体力只按真的跑出来的时间扣（frameTravel.moveTimeMs）；撞着不动、原地动作不扣。
   */
  private advance(dtMs: number, projection?: MotionProjection): MotionStepResult {
    // 没有时间可走：下面「体力见底、剩下的时间改走路」的那一段要靠时间往前走才会结束，所以 0 毫秒不能进循环
    if (dtMs <= 0) {
      // 等门的帧：没有走过的路
      if (this.motion.frameTravel) resetFrameTravel(this.motion.frameTravel);
      return { moved: 0, arrived: false };
    }
    const m = this.motion;
    const session = this.session!;
    const runScale = projection?.runScale ?? DEFAULT_HUMAN_RUN_SCALE;
    let left = dtMs;
    let moved = 0;
    let ground = 0;
    let moveTimeMs = 0;
    let blocked = false;
    let replanNeeded = false;
    let head: Vec2[] | null = null;
    /** 这一帧几段合起来的 frameTravel（stepActorMotion 每段都会重写它，场景读的是整帧的） */
    const frameResult = (arrived: boolean): MotionStepResult => {
      const travel = m.frameTravel;
      if (travel) {
        travel.screen = moved;
        travel.ground = ground;
        travel.moveTimeMs = moveTimeMs;
        travel.blocked = blocked;
        travel.replanNeeded = replanNeeded;
      }
      return { moved, arrived, blocked, replanNeeded };
    };
    for (let pass = 0; ; pass++) {
      const move = this.move;
      if (move && m.jogging && move.remaining - brakeDistanceOf(move) < BRAKE_EPS) {
        // 跑到了减速点（只差浮点尾差）：按到了算，下一段改走，免得「还差一点」的子步走不动也不换步态
        move.remaining = Math.min(move.remaining, brakeDistanceOf(move));
      }
      this.syncGait();
      let stepMs = left;
      let staminaCapped = false;
      if (m.jogging) {
        const leftMs = (session.stamina(session.now()) * 1000) / STAMINA_DRAIN_PER_S;
        if (leftMs < stepMs) {
          stepMs = leftMs > 0.5 ? leftMs : 0;
          staminaCapped = true;
        }
      }
      if (stepMs > 0) {
        const wasJogging = m.jogging;
        // 57 号 §4.1：给透视前的地面速度，stepActorMotion 逐段折算。
        const groundSpeed = this.rampedSpeed(stepMs) ?? (m.jogging ? ACTOR_JOG_SPEED : ACTOR_WALK_SPEED);
        if (wasJogging && move) {
          const runLeft = move.remaining - brakeDistanceOf(move);
          const capped = runBudgetMs(m, runLeft, groundSpeed, stepMs, runScale);
          // 加速后若提前到达减速点，只扣实际跑动时间，不再触发原先预计的体力耗尽。
          if (capped < stepMs) staminaCapped = false;
          stepMs = capped;
        }
        const res = stepActorMotion(m, stepMs, {
          perspective25d: projection?.perspective25d ?? Boolean(m.skipping),
          runScale,
          grid: this.grid, groundSpeed, collision: this.collision, allowNearArrival: !this.pending?.strictArrival,
        });
        moved += res.moved;
        blocked ||= res.blocked === true;
        replanNeeded ||= res.replanNeeded === true;
        if (m.frameTravel) {
          ground += m.frameTravel.ground;
          moveTimeMs += m.frameTravel.moveTimeMs;
        }
        // 这一帧分成几段推进时，脚印要的「经过的路径点」是几段合起来的
        if (head && m.trace) m.trace.unshift(...head);
        head = m.trace ? [...m.trace] : null;
        // 剩余路径按真实位置到各路径点的折线重算：滑开、被挡住时 remaining 不会凭空变短
        if (move) move.remaining = m.path.length ? pathLengthFrom({ x: m.x, y: m.y }, m.path) : 0;
        // 体力只按这一段真的跑出来的时间扣（到目的地的最后一帧、撞着不动的那一帧都按实际时间）
        if (wasJogging && m.frameTravel) session.drain(m.frameTravel.moveTimeMs / 1000, session.now());
        left -= stepMs;
        if (res.arrived || left <= 1e-9 || res.moved <= 0 || pass >= MAX_FRAME_PASSES) return frameResult(res.arrived);
      }
      if (staminaCapped) {
        // 体力在这一帧见底：归零、上耗尽锁，剩下的时间改走路走完（下一轮 syncGait 降走）
        session.drain(session.stamina(session.now()) / STAMINA_DRAIN_PER_S, session.now());
      }
      if (pass >= MAX_FRAME_PASSES) return frameResult(false);
    }
  }

  /**
   * 49 号 §3：双击地面。第一击分派的移动还在走：只把它的意图升级为跑——路径、到达 / 取消回调、目的地圈都不动，
   * 不会第二次进门、第二次执行物件；第一击已经到了（或这次移动本来就不能跑）：按第二击的实际剩余路径重新分派，
   * 已经在容差内就什么都不做，不原地跑。dispatch 由场景给（和它单击地面用的是同一个分派入口，目标就是第二击的位置）。
   */
  runNow(dispatch: (req: WalkRequest) => WalkDispatchStatus): 'upgraded' | WalkDispatchStatus {
    const session = this.session;
    const m = this.motion;
    const move = this.move;
    if (!session || !move || !this.autoJog || m.path.length === 0) {
      const status = dispatch({ forceRun: true });
      if (status === 'walking') this.hooks?.onRunStart?.(this.pendingDest!, this.pendingDest!, this.runRefused || !m.jogging);
      return status;
    }
    const canRun = session.canRun(session.now());
    this.runRefused = !canRun;
    if (canRun) {
      move.intent = 'forceRun';
      move.skipping = false;
      m.skipping = false;
    } else {
      move.intent = 'walkOnly';
    }
    this.syncGait();
    this.hooks?.onRunStart?.(this.pendingDest!, this.pendingDest!, !m.jogging);
    return 'upgraded';
  }

  private applyArrivalFacing(mode: ArrivalFacingMode, faceX?: number, fixedFacing?: FacingDir): void {
    const m = this.motion;
    if (mode === 'fixed') {
      if (fixedFacing) this.setFacingDir(fixedFacing);
      return;
    }
    if (mode === 'look_at') {
      if (faceX !== undefined && Math.abs(faceX - m.x) > 4) {
        m.facing = faceX >= m.x ? 1 : -1;
        m.facingDir = m.facing === 1 ? 'right' : 'left';
      } else {
        m.facingDir = 'down';
      }
      return;
    }
    if (mode === 'keep_last') return;
    m.facingDir = 'down';
  }

  private dispatch(
    candidates: readonly Vec2[],
    req: WalkRequest & { reachTolerance: number },
    planOpts: Pick<ApproachPlanOptions, 'maxEndpointDrift'>,
  ): WalkDispatchStatus {
    if (this.locked) return 'unreachable';
    this.cancel('user');
    const plan = planApproachPath(this.grid, { x: this.motion.x, y: this.motion.y }, candidates, {
      ...planOpts,
      reachTolerance: req.reachTolerance,
      jogThreshold: this.autoJog ? (req.jogThreshold ?? undefined) : Number.POSITIVE_INFINITY,
      mask: this.mask,
      gateCheck: this.gateCheck,
      segmentAllowed: this.segmentAllowed,
    });
    if (plan.status === 'unreachable') {
      // 没有一个候选站位站得住时 candidates 是空的：给场景的仍是确定的点（这一程的目的地，退一步是脚下），不是 undefined
      const at = candidates[0] ?? this.pendingDest ?? { x: this.motion.x, y: this.motion.y };
      this.hooks?.onUnreachable?.(at, req.onUnreachable !== undefined);
      return 'unreachable';
    }
    if (plan.status === 'blocked') {
      if (plan.gate) this.hooks?.onBlocked?.(plan.gate);
      return 'blocked';
    }
    if (plan.status === 'already_in_range') {
      if (req.strictArrival && this.separatedFrom(plan.dest, true)) {
        this.hooks?.onUnreachable?.(plan.dest, req.onUnreachable !== undefined);
        return 'unreachable';
      }
      if (this.gateCheck) {
        const denial = this.gateCheck({ x: this.motion.x, y: this.motion.y }, [plan.dest]);
        if (denial && !denial.allowed) {
          this.hooks?.onBlocked?.(denial);
          return 'blocked';
        }
      }
      if (Math.abs(plan.dest.x - this.motion.x) > 4 || Math.abs(plan.dest.y - this.motion.y) > 4) {
        faceMotionToward(this.motion, plan.dest, 4);
      }
      // 已经在目标旁边：只按请求转向目标（小屋语义），点地面点到脚边时保持面朝点击的方向
      if (req.arrivalFacing === 'look_at' || req.arrivalFacing === 'fixed') {
        this.applyArrivalFacing(req.arrivalFacing, req.faceX, req.fixedFacing);
      }
      req.onArrive?.();
      return 'already_in_range';
    }

    this.motion.path = plan.path;
    this.motion.jogging = plan.shouldJog;
    this.pendingDest = req.ringAt ?? plan.dest;
    this.revalidateIn = this.revalidateMs;
    if (this.session) this.beginMove(plan.totalLength, Boolean(req.forceRun), req.jogThreshold ?? JOG_DISTANCE_THRESHOLD);
    this.hooks?.onWalkStart?.(plan.dest, req.ringAt ?? plan.dest);
    // 57 号 §4.4：记下这一程的请求语义，撞上实体 / 网格变化后按同一组候选目的地重规划
    this.resetStall();
    this.walk = {
      candidates: candidates.slice(),
      reachTolerance: req.reachTolerance,
      maxEndpointDrift: planOpts.maxEndpointDrift,
      jogThreshold: req.jogThreshold ?? JOG_DISTANCE_THRESHOLD,
      strictArrival: req.strictArrival,
    };
    if (req.onArrive) {
      this.pending = {
        dest: plan.dest,
        arrivalFacing: req.arrivalFacing ?? 'look_at',
        faceX: req.faceX,
        fixedFacing: req.fixedFacing,
        reachTolerance: req.strictArrival ? req.reachTolerance : Math.max(req.reachTolerance + 4, 20),
        strictArrival: req.strictArrival,
        onArrive: req.onArrive,
        onCancel: req.onCancel,
        onUnreachable: req.onUnreachable,
      };
    }
    return 'walking';
  }
}

/** 主角脚下当前位置（供宠物跟随、菜单定位、地图预览共用） */
export function walkerPos(walker: PlayerWalker): Vec2 {
  return { x: walker.motion.x, y: walker.motion.y };
}

export interface PetFollowerOptions {
  readonly species?: PetKind;
  readonly random?: () => number;
  /** Prevent freely chosen goals from crossing a restricted opening even after the owner crossed it. */
  readonly roamAllowed?: (from: Vec2, to: Vec2) => boolean;
  readonly waitTarget?: (pet: Vec2, player: Vec2) => Vec2 | null;
  readonly segmentAllowed?: (from: Vec2, to: Vec2) => boolean;
  readonly grid: NavGrid;
  readonly mask?: NavMask;
  readonly gateCheck?: (from: Vec2, path: readonly Vec2[]) => GateCheckResult | null;
  /** 跟随速度（默认 150，比主角略快，跟得上小跑之间的距离） */
  readonly speed?: number;
  /** 跟在主人斜后方的距离 */
  readonly distance?: number;
  /** 离目标点多远算就位 */
  readonly settle?: number;
}

/** 目标点去不了时，宠物可以停在离它多远的环绕备选站位上 */
const PET_RING_DRIFT = 24;
/** 玩家不再请求让路后，宠物在让路点继续停留多久再恢复自由跟随（等玩家走完最后几步，也保证有界） */
const PET_YIELD_HOLD_MS = 1500;
/** 57 号 §4.4：跟随的小伙伴顶住放弃以后，目标没挪时这么久才再试一次（挡路的 NPC / 家具可能走了；主人挪了立刻试） */
export const PET_FOLLOWER_STALL_RETRY_MS = 3000;

const exactPassable = (grid: NavGrid, pt: Vec2, mask?: NavMask): boolean => isPixelPassable(grid, pt.x, pt.y, mask);

/**
 * 小屋之外三张地图共用的宠物跟随：目标始终是主人斜后方一个合法站位，
 * 每次都真实寻路（无路就原地等待，绝不直线穿货架 / 柜台）；
 * 被禁止宠物通行的门禁拦下时改去门外的等待位，直到主人回到宠物可达的位置。
 */
export class PetFollower {
  private readonly species: PetKind | undefined;
  private readonly random: () => number;
  private readonly roamAllowed: ((from: Vec2, to: Vec2) => boolean) | undefined;
  private readonly waitTarget: ((pet: Vec2, player: Vec2) => Vec2 | null) | undefined;
  private companion = createPetCompanion();
  private routeProbe = createCompanionRouteProbe();
  private nextWaitProbe = 0;
  private waitRequest: Vec2 | null = null;
  private groundSpeed = 0;

  get action(): string | null { return this.companion.action; }
  get animation(): string | undefined {
    return this.action ? petActionOfAll(this.action)?.anim : undefined;
  }
  get mode() { return this.companion.mode; }
  readonly motion: ActorMotion;
  /** 当前被门禁拦在外面时等待的位置；不在等待时为 null */
  waitingAnchor: Vec2 | null = null;
  /** 57 号 §4.4：这只小伙伴到目前为止重规划过多少次（诊断 / 测试用） */
  replans = 0;
  private grid: NavGrid;
  private mask: NavMask | undefined;
  private readonly gateCheck?: (from: Vec2, path: readonly Vec2[]) => GateCheckResult | null;
  private readonly segmentAllowed?: (from: Vec2, to: Vec2) => boolean;
  private readonly distance: number;
  private readonly settle: number;
  private lastGoal: Vec2 | null = null;
  private replanIn = 0;
  private collision: MotionCollisionContext | undefined;
  /** 57 号 §4.4：网格换了以后剩下的路线已不通，下一帧先按新网格重规划 */
  private replanRequested = false;
  /** 57 号 §4.4：顶住实体不动的累计时间（毫秒）：满 REPLAN_DEBOUNCE_MS 重规划一次，满 PET_STUCK_GIVEUP_MS 放弃 */
  private stallMs = 0;
  private replanned = false;
  /** 57 号 §4.4：顶住放弃以后多久再试一次（挡路的可能走了）；目标挪了（主人走了）就立刻试 */
  private stallRetryIn = 0;
  /** 固定站位或途中路线的让路状态（由 PlayerWalker 经场景接线请求；null = 没在让路） */
  private yieldHold: { point: Vec2; dest: Vec2; leftMs: number } | null = null;

  constructor(start: Vec2, opts: PetFollowerOptions) {
    this.motion = createActorMotion(start);
    this.grid = opts.grid;
    this.mask = opts.mask;
    this.gateCheck = opts.gateCheck;
    this.segmentAllowed = opts.segmentAllowed;
    this.groundSpeed = opts.speed ?? 150;
    this.species = opts.species;
    this.random = opts.random ?? Math.random;
    this.roamAllowed = opts.roamAllowed;
    this.waitTarget = opts.waitTarget;
    this.distance = opts.distance ?? 42;
    this.settle = opts.settle ?? 12;
  }

  setCollisionContext(ctx: MotionCollisionContext | undefined): void {
    const prev = this.collision;
    this.collision = ctx;
    if (ctx?.actorId) collisionActorOf(this.motion, ctx);
    else {
      this.yieldHold = null;
      if (!ctx && prev?.actorId) prev.registry.removeActor(prev.actorId);
    }
  }

  /**
   * 57 号 §4.4：场景切换网格（小镇扩建、室内布局变化）时同步，小伙伴当前位置不变。
   * 还在走的那条路线在新网格上已经不通：下一帧先按新网格重规划（以前只换引用，旧路线会被硬着头皮走到撞上为止）。
   */
  setGrid(grid: NavGrid, mask?: NavMask): void {
    if (this.grid !== grid || this.mask !== mask) this.routeProbe = { extra: 0, retryMs: this.routeProbe.retryMs };
    this.grid = grid;
    this.mask = mask;
    this.replanRequested = this.motion.path.length > 0 && !isPathClear(grid, { x: this.motion.x, y: this.motion.y }, this.motion.path, mask);
  }

  setPose(x: number, y: number, facingDir?: FacingDir): void {
    this.motion.x = x;
    this.motion.y = y;
    this.motion.path = [];
    this.yieldHold = null;
    this.lastGoal = null;
    this.waitingAnchor = null;
    this.companion = createPetCompanion();
    this.routeProbe = createCompanionRouteProbe();
    this.waitRequest = null;
    this.resetStall();
    syncActorPos(this.motion, this.collision);
    if (facingDir) this.motion.facingDir = facingDir;
  }

  /** 顶住 / 重规划状态归零（新的路线、到了、被传送时） */
  private resetStall(): void {
    this.stallMs = 0;
    this.replanned = false;
  }

  /** 规划去某个点的路线；带门禁规划被拦下时返回那道门的宠物等待位 */
  private planTo(target: Vec2, withGates: boolean): { kind: 'path' } | { kind: 'wait'; anchor: Vec2 } | { kind: 'none' } {
    const from = { x: this.motion.x, y: this.motion.y };
    const exact = clampFloorPoint(target, this.grid);
    const opts = {
      reachTolerance: this.settle,
      maxEndpointDrift: PET_RING_DRIFT,
      jogThreshold: Number.POSITIVE_INFINITY,
      mask: this.mask,
      gateCheck: withGates ? this.gateCheck : undefined,
      segmentAllowed: withGates ? this.segmentAllowed : undefined,
    };
    // 先只走目标点本身：环绕备选点只在目标点去不了时才用。
    // 否则「路程最短的备选点」会赢，宠物就停在离主人脚后跟或门外等待位 18–24 单位的旁边。
    let plan: PathQueryResult = exactPassable(this.grid, exact, this.mask)
      ? planApproachPath(this.grid, from, [exact], opts)
      : { status: 'unreachable', reason: 'no_candidates' };
    if (plan.status === 'unreachable' && Math.hypot(exact.x - from.x, exact.y - from.y) > PET_RING_DRIFT) {
      // 目标点不可达且宠物离得还远：改走目标点周围的合法备选站位
      const ring = buildApproachCandidates(target, this.grid, [], this.mask).filter((pt) => Math.hypot(pt.x - exact.x, pt.y - exact.y) > 1);
      if (ring.length) plan = planApproachPath(this.grid, from, ring, opts);
    }
    if (plan.status === 'path_found') {
      this.motion.path = plan.path;
      this.motion.jogging = false;
      return { kind: 'path' };
    }
    this.motion.path = [];
    if (plan.status === 'blocked' && plan.gate?.petWaitAnchor) return { kind: 'wait', anchor: clampFloorPoint(plan.gate.petWaitAnchor, this.grid) };
    return { kind: 'none' };
  }

  /** 每帧推进；返回是否正在门禁外等待 */
  tick(dtMs: number, player: Vec2, playerFacing: 1 | -1, control?: { target?: Vec2; forceFollow?: boolean }): boolean {
    if (this.yieldHold) {
      this.yieldHold.leftMs -= dtMs;
      if (this.yieldHold.leftMs <= 0) this.releaseYield();
      else return this.tickYield(dtMs);
    }
    if (this.species && !control?.target) return this.tickCompanion(dtMs, player, this.species, control?.forceFollow);
    if (this.species) {
      this.companion = { ...this.companion, mode: 'controlled', action: null, target: null };
      this.groundSpeed = companionSpeed(this.species, 0, 0, false);
      player = control?.target ?? player;
    }
    const m = this.motion;
    if (m.frameTravel) resetFrameTravel(m.frameTravel);
    if (m.traceInfo) resetTraceInfo(m.traceInfo, m.avoid);
    const followGoal = clampFloorPoint(control?.target ?? { x: player.x - playerFacing * this.distance, y: player.y + 10 }, this.grid);
    this.replanIn -= dtMs;
    const goalMoved = !this.lastGoal || Math.hypot(followGoal.x - this.lastGoal.x, followGoal.y - this.lastGoal.y) > 40;
    if (this.stallRetryIn > 0) {
      // 放弃过的目标：主人挪了就立刻再试，否则等挡路的可能走了再说
      this.stallRetryIn -= dtMs;
      if (goalMoved) this.stallRetryIn = 0;
    }
    if (this.waitingAnchor) {
      // 在门外等待：定期看主人是否已回到宠物可达的位置（按真实带门禁的路线判断）
      const atWait = Math.hypot(this.waitingAnchor.x - m.x, this.waitingAnchor.y - m.y) <= this.settle;
      if (this.replanIn <= 0) {
        this.replanIn = 300;
        if (this.planTo(followGoal, true).kind === 'path') this.waitingAnchor = null;
        else if (!atWait) this.planTo(this.waitingAnchor, false);
      }
      if (!this.waitingAnchor) {
        this.step(dtMs);
        return false;
      }
      if (m.path.length > 0) this.step(dtMs);
      else faceMotionToward(m, player, 14);
      return true;
    }
    // 57 号 §4.5：站着的时候被玩家挤到（或门洞里该让路）：顺着接触法线让开一步
    if (m.path.length === 0 && stepActorAside(m, dtMs, this.collision)) {
      this.step(dtMs);
      return false;
    }
    if (Math.hypot(followGoal.x - m.x, followGoal.y - m.y) <= this.settle) {
      m.path = [];
      this.lastGoal = followGoal;
      this.resetStall();
      faceMotionToward(m, player, 14);
      return false;
    }
    if (this.replanRequested) {
      // 57 号 §4.4：网格换了，剩下的路线已不通：这一帧先按新网格重规划再走
      this.replanRequested = false;
      this.replans += 1;
      const res = this.planTo(followGoal, true);
      if (res.kind === 'wait') this.waitingAnchor = res.anchor;
      this.lastGoal = followGoal;
      if (m.path.length === 0) return false;
    } else if (m.path.length === 0 || goalMoved) {
      if (this.replanIn <= 0 && this.stallRetryIn <= 0) {
        this.replanIn = 200;
        this.lastGoal = followGoal;
        const res = this.planTo(followGoal, true);
        if (res.kind === 'wait') {
          // 主人在宠物进不去的区域：改去门外的合法等待位
          this.waitingAnchor = res.anchor;
          this.replanIn = 0;
        } else if (res.kind === 'none') {
          // 无路可达：原地等待，绝不直线穿障碍
          this.replanIn = 500;
        }
      }
    }
    if (m.path.length > 0) this.step(dtMs);
    else syncActorPos(m, this.collision, true);
    return false;
  }

  /**
   * 固定站位或途中路线被动态角色挡住时的让路（公共移动层，由 PlayerWalker.actorYield 接线调用）：
   * 只有当请求里的挡路角色确实包含自己（自己的 collision.actorId，不硬编码任何 ID）、且自己确实站在请求接触点附近、
   * 并且能在当前导航细格与门禁 / 门扇 / 实体碰撞规则下规划出「既离开目标点又避开玩家接近线段」的真实可达落脚点时才接手，
   * 返回 true；否则返回 false（让请求方按原逻辑快速失败）。
   * 接手后由 tick → tickYield 沿寻路路径真实扫掠移动（stepActorMotion），不穿透、不瞬移、不被放进玩家的放行名单。
   */
  requestYield(req: ActorYieldRequest): boolean {
    const selfId = this.collision?.actorId;
    if (!selfId || !req.blockers.includes(selfId)) return false;
    const m = this.motion;
    const active = this.yieldHold;
    if (active && Math.hypot(active.point.x - req.point.x, active.point.y - req.point.y) <= 2) {
      active.leftMs = PET_YIELD_HOLD_MS;
      if (m.path.length === 0 && !this.clearsYieldPoint(req, m)) {
        const next = this.planYieldSpot(req);
        if (next) {
          active.dest = next.dest;
          m.path = next.path;
          this.lastGoal = next.dest;
          this.resetStall();
        }
      }
      return true;
    }
    if (Math.hypot(m.x - req.point.x, m.y - req.point.y) > req.clearance) return false;
    const spot = this.planYieldSpot(req);
    if (!spot) return false;
    this.yieldHold = { point: { x: req.point.x, y: req.point.y }, dest: spot.dest, leftMs: PET_YIELD_HOLD_MS };
    m.path = spot.path;
    m.jogging = false;
    this.lastGoal = spot.dest;
    this.stallRetryIn = 0;
    this.resetStall();
    return true;
  }

  /** 释放让路（玩家到达 / 取消 / 换目标 / 放弃或让路窗口到期）：清掉让路路线，恢复自由跟随决策 */
  releaseYield(): void {
    if (!this.yieldHold) return;
    this.yieldHold = null;
    this.motion.path = [];
    this.motion.jogging = false;
    this.companion = { ...this.companion, remainingMs: 0, target: null, action: null };
    this.stallRetryIn = 0;
    this.resetStall();
  }

  /** 站在 p 是否已让开目标点与「from → point」接近段（同一净距同时保证玩家不占重叠、无隔断复核不被挡） */
  private clearsYieldPoint(req: ActorYieldRequest, p: Vec2): boolean {
    return segmentPointDistance(req.from, req.point, p) >= req.clearance - 1
      && Math.hypot(p.x - req.point.x, p.y - req.point.y) >= req.clearance - 1;
  }

  /** 给目标点附近挑一个真实可达、站得下、且不再挡目标与接近段的让路落脚点（只在新请求 / 旧路走完后重挑，不逐帧寻路） */
  private planYieldSpot(req: ActorYieldRequest): { dest: Vec2; path: Vec2[] } | null {
    const m = this.motion;
    const from = { x: m.x, y: m.y };
    const baseAngle = Math.atan2(req.point.y - req.from.y, req.point.x - req.from.x) + Math.PI / 2;
    const segmentAllowed = this.collision?.segmentAllowed ?? this.segmentAllowed;
    let probesLeft = 8;
    for (const radius of [req.clearance, req.clearance * 1.5]) {
      const scored: { point: Vec2; score: number; order: number }[] = [];
      for (let i = 0; i < 16; i++) {
        const angle = baseAngle + (i * Math.PI) / 8;
        const point = clampFloorPoint({ x: req.point.x + Math.cos(angle) * radius, y: req.point.y + Math.sin(angle) * radius }, this.grid);
        if (!this.clearsYieldPoint(req, point) || !exactPassable(this.grid, point, this.mask) || !this.canStandAt(point)) continue;
        // 离宠物当前位置近的让路点优先（同分按固定角度序，结果确定），少走回头路也不迎面挤玩家
        scored.push({ point, score: Math.hypot(point.x - from.x, point.y - from.y), order: i });
      }
      scored.sort((a, b) => a.score - b.score || a.order - b.order);
      for (const { point } of scored.slice(0, 8)) {
        if (probesLeft-- <= 0) return null;
        const plan = planApproachPath(this.grid, from, [point], {
          mask: this.mask,
          reachTolerance: 2,
          maxEndpointDrift: 4,
          jogThreshold: Number.POSITIVE_INFINITY,
          segmentAllowed,
          gateCheck: this.gateCheck,
        });
        if (plan.status === 'path_found' && this.clearsYieldPoint(req, plan.dest) && this.canStandAt(plan.dest)) {
          return { dest: plan.dest, path: plan.path };
        }
        if (plan.status === 'already_in_range' && this.clearsYieldPoint(req, from) && this.canStandAt(from)) {
          return { dest: from, path: [] };
        }
      }
    }
    return null;
  }

  /** 让路中的逐帧推进：只走让路路径（真实寻路 + stepActorMotion 扫掠），不让自由跟随 / 地面小动作把它拉回主人身边 */
  private tickYield(dtMs: number): boolean {
    const m = this.motion;
    if (m.frameTravel) resetFrameTravel(m.frameTravel);
    if (m.traceInfo) resetTraceInfo(m.traceInfo, m.avoid);
    m.jogging = false;
    if (m.path.length > 0 && this.yieldHold) {
      this.lastGoal = this.yieldHold.dest;
      const speed = this.species ? companionSpeed(this.species, 0, 0, false) : this.groundSpeed;
      this.step(dtMs, speed);
    } else {
      syncActorPos(m, this.collision, true);
    }
    return false;
  }

  private tickCompanion(dtMs: number, player: Vec2, species: PetKind, forceFollow = false): boolean {
    const m = this.motion;
    if (m.frameTravel) resetFrameTravel(m.frameTravel);
    if (m.traceInfo) resetTraceInfo(m.traceInfo, m.avoid);
    const from = { x: m.x, y: m.y };
    this.nextWaitProbe -= dtMs;
    this.stallRetryIn = Math.max(0, this.stallRetryIn - dtMs);
    const regionGate = this.gateCheck?.(from, [player]);
    // 宿主显式给了 waitTarget 就以它为准（返回 null = 主人就在宠物可达的一侧，不需要门外等门），
    // 不再用直线路径上碰到的 petWaitAnchor 兜底劫持——否则宠物会被拽去错误的门旁永远站桩。
    const requestedWait = this.waitTarget ? (this.waitTarget(from, player) ?? null) : (regionGate?.petWaitAnchor ?? null);
    if (!requestedWait) {
      this.waitRequest = null;
      this.waitingAnchor = null;
    }
    const { probe, distance, sameRegion } = companionRouteDistance(this.routeProbe, {
      pet: from, player, grid: this.grid, mask: this.mask, segmentAllowed: this.segmentAllowed,
      waiting: Boolean(requestedWait), refresh: this.replanRequested, dtMs,
    });
    this.routeProbe = probe;
    if (this.replanRequested) {
      this.replanRequested = false;
      m.path = [];
      this.companion = { ...this.companion, remainingMs: 0 };
    }
    let path: Vec2[] | undefined;
    const old = this.companion;
    this.companion = stepCompanion(old, {
      species, pet: from, player, distance, dtMs, random: this.random, forceFollow,
      arrived: m.path.length === 0, sameRegion,
      waitingAt: this.waitingAnchor ?? requestedWait ?? undefined,
      candidates: (points, maxPath, kind) => {
        if (this.stallRetryIn > 0 && (!old.player || companionDistance(player, old.player) < 8)) return null;
        const segmentAllowed = kind === 'roam' ? this.roamAllowed ?? this.segmentAllowed : this.segmentAllowed;
        const candidates = points.map(point => clampFloorPoint(point, this.grid))
          .filter(point => exactPassable(this.grid, point, this.mask)
            && (kind !== 'roam' || !segmentAllowed || segmentAllowed(from, point)));
        for (const point of candidates.slice(0, kind === 'catch_up' ? 6 : 2)) {
          const query = planApproachPath(this.grid, from, [point], { mask: this.mask, segmentAllowed, gateCheck: this.gateCheck });
          if (query.status !== 'path_found' || query.totalLength > maxPath) continue;
          path = query.path;
          return query.dest;
        }
        return null;
      },
    });
    if (path) {
      m.path = path;
      this.lastGoal = this.companion.target;
      this.resetStall();
    } else if (requestedWait) {
      const changed = !this.waitRequest || companionDistance(this.waitRequest, requestedWait) > 1;
      if (changed || this.nextWaitProbe <= 0) {
        this.nextWaitProbe = 500;
        if (changed || !this.waitingAnchor || !this.canStandAt(this.waitingAnchor)) {
          this.waitRequest = requestedWait;
          this.waitingAnchor = this.chooseWaitingAnchor(from, requestedWait);
          this.lastGoal = this.waitingAnchor;
        }
      }
    } else if (!this.companion.target) m.path = [];

    const targetDistance = this.companion.target ? companionDistance(m, this.companion.target) : 0;
    this.groundSpeed = companionSpeed(species, distance, targetDistance, this.mode === 'catch_up');
    m.jogging = this.mode === 'catch_up';
    // 这里只接管自由跟随中的地面小动作。即便在门洞，也要对方确实被顶住才打断。
    const idleAction = this.mode === 'action';
    if (!m.path.length && stepActorAside(m, dtMs, this.collision, idleAction) && idleAction) {
      this.companion = { ...this.companion, mode: 'pause', remainingMs: 0, action: null };
    }
    if (m.path.length > 0) this.step(dtMs, this.groundSpeed);
    else syncActorPos(m, this.collision, true);
    return Boolean(requestedWait);
  }

  private canStandAt(point: Vec2): boolean {
    const collision = this.collision;
    if (!collision) return true;
    return canOccupy(point, collision.footprint, collision.registry.queryMapColliders(
      collision.mapId, sweepQueryBounds(point, { x: 0, y: 0 }, collision.footprint), { includeDynamic: true },
    ), collisionIgnoreFor(this.motion, collision));
  }

  private chooseWaitingAnchor(from: Vec2, target: Vec2): Vec2 | null {
    const slots: Vec2[] = [];
    for (let dy = -48; dy <= 48; dy += 16) {
      for (let dx = -48; dx <= 48; dx += 16) {
        if (Math.hypot(dx, dy) > 48) continue;
        const point = { x: target.x + dx, y: target.y + dy };
        if (exactPassable(this.grid, point, this.mask) && this.canStandAt(point)
          && (!this.roamAllowed || this.roamAllowed(from, point))) slots.push(point);
      }
    }
    slots.sort((a, b) => companionDistance(a, target) - companionDistance(b, target) || a.y - b.y || a.x - b.x);
    this.motion.path = [];
    for (const candidate of slots.slice(0, 2)) {
      const planned = planApproachPath(this.grid, from, [candidate], {
        mask: this.mask, maxEndpointDrift: 6, segmentAllowed: this.roamAllowed ?? this.segmentAllowed, gateCheck: this.gateCheck,
      });
      if (planned.status === 'path_found') {
        this.motion.path = planned.path;
        return planned.dest;
      }
      if (planned.status === 'already_in_range') return planned.dest;
    }
    return null;
  }

  /**
   * 沿当前路径推进一帧：57 号 §4.1 给透视前的地面速度，每一段按自己的 2.5D 方向折算屏幕速度
   * （不再按首段一次算完成，长帧跨拐点时第二段用的是自己的系数）；碰撞体只按这一步的扫掠范围有界查询。
   * 57 号 §4.4：顶住实体挤不动（frameTravel.replanNeeded）满 REPLAN_DEBOUNCE_MS 按当前网格重规划一次；
   * 之后还挤不动、累计满 PET_STUCK_GIVEUP_MS（和小屋小伙伴同一个放弃窗口）就放弃这趟：清掉路线等主人挪窝或挡路的走开，
   * 不再永远顶着推。让路（门洞 / 顶满 300ms 放行对方）在 stepActorMotion 的软碰撞里做。
   */
  private step(dtMs: number, groundSpeed = this.groundSpeed): void {
    const res = stepActorMotion(this.motion, dtMs, { grid: this.grid, groundSpeed, collision: this.collision });
    if (!res.replanNeeded) {
      // 真的往前了（哪怕贴着滑）：被挡计时从头算
      this.resetStall();
      return;
    }
    this.stallMs += dtMs;
    if (this.replanned) {
      if (this.stallMs >= PET_STUCK_GIVEUP_MS) {
        // 放弃：路线清掉，隔一会儿再试（主人挪了立刻试）
        this.motion.path = [];
        this.stallRetryIn = PET_FOLLOWER_STALL_RETRY_MS;
        this.resetStall();
      }
      return;
    }
    if (this.stallMs >= REPLAN_DEBOUNCE_MS) {
      this.replanned = true;
      this.replans += 1;
      this.planTo(this.lastGoal ?? this.motion, true);
    }
  }
}

/** 一条路径在当前网格 / 门禁下是否仍可走（移动目标重定位、门禁变化时用） */
export function pathStillClear(
  grid: NavGrid,
  from: Vec2,
  path: readonly Vec2[],
  opts: { mask?: NavMask; gateCheck?: (from: Vec2, path: readonly Vec2[]) => GateCheckResult | null } = {},
): boolean {
  if (!isPathClear(grid, from, path, opts.mask)) return false;
  if (opts.gateCheck) {
    const denial = opts.gateCheck(from, path);
    if (denial && !denial.allowed) return false;
  }
  return true;
}

/** 唯一保留的 A* 入口：需要路径点又不关心结果类型时的便捷函数 */
export function planPathTo(grid: NavGrid, from: Vec2, to: Vec2, mask?: NavMask): Vec2[] | null {
  const res = findPathDetailed(grid, from, to, { mask });
  return res.status === 'unreachable' ? null : res.path;
}
