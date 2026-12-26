/**
 * 房间内宠物自主 AI 与实时演出状态机（纯 TypeScript，零 DOM 依赖）。
 *
 * 状态：
 * - idle: 发呆 / 呼吸 / 眨眼 / 摇尾巴（2–4s 后自主切换）
 * - wander: 满屋避障小碎步跑动（带脚底小尘土）
 * - visit_furn: 自主跑去喝水台、猫爬架、宠物窝、隧道、食盆、毛线篮互动并冒双语气泡
 * - follow_player: 主角走远后摇尾巴小跑跟过去
 * - react: 响应顶部动作条的 7 大原地演出（喂食 / 摸摸 / 满屋追球 / 梳毛 / 彩虹泡泡浴 / 回窝睡觉 / 戴饰品转圈）
 * - sleep: 在宠物窝或原地闭眼打盹冒 Zzz
 * - autonomy: 49 号 §6–7 的物种专属行为——走到家具旁做原地动作，或者真实地走过去、跳上床 / 桌 / 猫爬架 / 窗台、
 *   跳进有水的浴缸，待一会儿再安全下来（表面见 core/scene/surfaceAttachment.ts，行为目录见 petSpecies.ts）
 *
 * 49 号的扩展都是可选输入：PetStepInput 不给 species / surfaces 时，整台状态机和原来一模一样。
 *
 * 57 号 M2（C04）：PetStepInput.collision 是可选的实体几何上下文。给了，所有走路都经 advancePetAlongPath 按脚下占地逐段扫掠
 * （不穿家具 / 桌腿，没真走到的路径点不消耗、不进 trace），被挡住太久按「到不了」处理；不给，行为和原来逐字节一样。
 * 57 号 §4.3：扫掠数学只有一份——advancePetAlongPath 把这一帧的计划折线交给 actorMovement.sweepPlannedSegments，
 * 这里只留宠物自己的「被挡 / 授权 / 重规划 / 到达半径」策略，不再有第二套扫掠循环。
 */
import type { FacingDir, FurnitureDef, PetKind, PlacedFurniture } from '../types';
import { CELL, WALL_ROWS, sizeOf, zoneForX } from '../home/room';
import {
  FLOOR_MAX_Y,
  FLOOR_MIN_Y,
  PET_INTEREST_FURNITURE,
  advanceAlongPath,
  clampFloorPoint,
  findFurnitureApproach,
  findPath,
  isPixelWalkable,
  pathLengthFrom,
  pickRandomWalkablePoint,
  type NavGrid,
  type Vec2,
} from '../home/roomNav';
import { resolveExit, type SurfaceBoard, type SurfaceContext, type SurfaceDef } from '../scene/actor/surfaceAttachment';
import { PET_OUTDOOR_ACTIONS, PET_SPECIES_ACTIONS, PET_SPECIES_GAIT, petActionOfAll, pickDecision, pickWeighted, type PetActionDef } from '../scene/actor/petSpecies';
import type { CompanionRouteProbe, PetCompanionState } from '../scene/actor/petCompanion';
import type { MotionCollisionContext } from '../scene/movement/actorMovement';
import { canOccupy } from '../scene/navigation/collision';
import { planActorSidestep, polylineQueryBounds, sweepPlannedSegments, type TraceInfo } from '../scene/movement/actorMovement';

export type PetAiMode = 'idle' | 'wander' | 'visit_furn' | 'follow_player' | 'react' | 'sleep' | 'autonomy';

/** 小屋里的小伙伴在表面占用簿里的名字 */
export const PET_ACTOR = 'pet';

/** 主人叫它 / 要用它占着的面：先安全下来，下来以后再做这件事 */
export type PetPending =
  | { readonly kind: 'follow'; readonly playerPos: Vec2 }
  | { readonly kind: 'react'; readonly react: PetReactKind; readonly input: PetCommandInput; readonly rand: () => number }
  | { readonly kind: 'dock' }
  | { readonly kind: 'sleep' }
  /** 50 号 §6.1：下来以后走回屋里（外面下雨雪 / 天黑了）：home = 屋里的落点，board = 当前的表面占用簿（屋门走不通时临时去宠物小屋要用） */
  | { readonly kind: 'shelter'; readonly home: Vec2 | null; readonly board: SurfaceBoard | undefined };

/** 一次自主动作：walk = 走到家具旁边；其余是表面附着的各个阶段 */
export interface PetActionState {
  readonly id: string;
  /** 画面上的动作名：待在面上 / 原地做的时候由渲染层挑局部动画 */
  readonly anim: string;
  phase: 'walk' | 'free' | PetSurfacePhase;
  readonly surfaceId: string | null;
  /** 当前这一段还剩多久 */
  timerMs: number;
  /** 当前这一段的总长（过渡动画按它算进度） */
  totalMs: number;
  /** 到面上 / 到家具旁以后待多久 */
  readonly holdMs: number;
  from: Vec2 | null;
  /** 入缸半途被召回时，从正在飞行的高度接续降落。 */
  fromLift?: number;
  to: Vec2 | null;
  /** 上来时记下的出口：面被删了、没有占用簿可查的时候也还能落回地面 */
  readonly exits: readonly Vec2[];
  after: PetPending | null;
  /** 走到家具旁做动作时，到了以后面向它的哪个方向 */
  readonly faceX: number | null;
  /** 这次附着在占用簿里的凭据 */
  readonly token: number;
  /** 上去之前还要经过的中间点（猫爬架一层一层往上：底层 → 中层）；每一段走 legMs */
  via: readonly Vec2[];
  readonly legMs: number;
  /** 这一面是从底下哪几层爬上来的：下来时原路一层一层下 */
  readonly climb: readonly Vec2[];
}
/** 表面附着的阶段：走过去 → 上去 → 待着 → 下来 */
export type PetSurfacePhase = 'approach' | 'mount' | 'attached' | 'dismount';

/** drink：43 号 H09，小伙伴走到饮水台前低头喝 3 秒（只叫一声，不说话） */
export type PetReactKind = 'feed' | 'pet' | 'play' | 'chase' | 'hide' | 'give' | 'brush' | 'wash' | 'sleep' | 'dress' | 'greet' | 'drink';

export interface PetLaserState {
  active: boolean;
  x: number;
  y: number;
  hops: number;
}

export interface PetBallState {
  active: boolean;
  x: number;
  y: number;
  vx: number;
  vy: number;
  bounces: number;
  color: string;
}

export interface PetAiState {
  /** 65 号的外出随行状态只给 PetFollower 用；小屋室内与庭院不再写入这两个字段（保留类型供旧调用方只读兼容） */
  companion?: PetCompanionState;
  companionRoute?: CompanionRouteProbe;
  x: number;
  y: number;
  facing: 1 | -1;
  /** 轻四向朝向：idle/sleep/arrived 时回正为 down，跑动时按位移更新 */
  facingDir: FacingDir;
  mode: PetAiMode;
  timerMs: number;
  path: Vec2[];
  hopPhase: number;
  /** 顶部宠物动作条打开时锁定自主乱跑（追球与回窝睡觉除外） */
  dockLocked: boolean;
  /** A successful first greeting schedules one species-specific idle choice. */
  firstHomeVisit?: boolean;
  targetFurnInstanceId: string | null;
  targetFurnDefId: string | null;
  visitArrived: boolean;
  reactKind: PetReactKind | null;
  ball: PetBallState | null;
  laser?: PetLaserState | null;
  /** 上次触发自主跟随的主角坐标 */
  lastSeenPlayer: Vec2;
  /** 跟随冷却，避免主角来回微动一直抢占 */
  followCooldownMs: number;
  /** 49 号 §7：物种；不传 = 原来的通用行为 */
  species?: PetKind;
  /** 49 号 §6–7：正在进行的自主动作；mode 为 autonomy 时才有 */
  action?: PetActionState | null;
  /** 画面上再抬多少（在床 / 桌 / 猫爬架上时 > 0）：只影响渲染和排序，不改地面位置 */
  lift?: number;
  /** 附着在表面时的画面排序（画在家具上面）；在地面时为 null */
  sortY?: number | null;
  /** 每个专属动作上一次开始的时刻（单调时钟），用来做 30 / 60 秒的冷却 */
  actionLastAt?: Record<string, number>;
  /** 上次没选到能做的专属动作：这 5 秒里不再试（还是会漫步） */
  failCooldownMs?: number;
  /** 正在歇着（趴 / 蜷着）：渲染层据此挑姿势 */
  resting?: boolean;
  /** 让行走完再继续原来的行为和路线。 */
  sidestep?: Vec2;
  /** 这一帧依次走过的路径点（拐弯处）：脚印沿真实路线落，和人物的 ActorMotion.trace 同一个用法 */
  trace?: Vec2[];
  /** 57 号 §4.1：真实轨迹的补充信息（停 / 滑点、碰到的实体、重规划原因）——只在带着 collision 走的那一步才有 */
  traceInfo?: TraceInfo;
  /**
   * 57 号 M2：带着碰撞走的时候，已经连着被挡住多久、没离终点更近（毫秒）；过了 PET_STUCK_GIVEUP_MS 就当这条路走不通。
   * 只有带 collision、正在被挡的那几帧状态里才有它（不带 collision 时没有这个字段，状态和原来逐字节一样）
   */
  stuckMs?: number;
  /** 57 号 M2：这一轮被挡住期间离终点最近的剩余路程；之后每一帧和它比，真的往前了才重新计时 */
  stuckBest?: number;
  /**
   * 57 号 §4.4（宠物版）：这一轮被挡住期间已经在细格上重规划过一次时的 stuckBest——之后没有真的往前就不重复规划
   * （往前了 stuckBest 会变小，自然又可以规划）；只在带 collision、正在被挡的那几帧状态里才有它
   */
  replannedAt?: number;
  /** 50 号 §6.1：躲雨 / 天黑回屋以后，在屋里至少待到什么时候（单调时钟毫秒）；undefined = 没在等 */
  shelteredUntilMs?: number;
  /** 49↔50 联动：这一趟出门的探索窗口到什么时候（出门那一刻定的 20–40 秒）；回屋就清掉 */
  exploreUntilMs?: number;
  /** 正在往屋里走（躲雨 / 天黑）：走到了就地歇下 */
  headingInside?: boolean;
  /** 回屋以后接着睡（在外面睡着了又下起雨 / 天黑） */
  sleepAfterShelter?: boolean;
}

/**
 * 50 号 §6.1：这一刻的户外环境，由房间仿真每帧给。不给 = 不认识院子，整台状态机和 49 号一样。
 */
export interface PetEnvironment {
  /** 现在适合小伙伴自己待在户外：07:00–18:00、不下雨雪、不是浓雾、不算太冷 */
  readonly outdoorOk: boolean;
  /** 天气已经连续适宜了多久（毫秒）：躲过雨以后要连续 5 分钟才肯再出门 */
  readonly goodForMs: number;
  /** 外面不能待了（雨雪 / 浓雾 / 太冷）：在院子里就先安全下来，走回屋里 */
  readonly mustComeIn: boolean;
  /** 天黑了（18 点以后）：手里的动作做完就回屋歇着 */
  readonly night: boolean;
  /** 回屋的点：屋里离自动门最近的合法地面；取不到（门被堵住）为 null */
  readonly homePoint: Vec2 | null;
  /** 院子（户外的横向范围，世界单位） */
  readonly outdoors: { readonly minX: number; readonly maxX: number };
}

/** 空闲决策里大约多少比例去院子（按当时能去的户外目标重归一化，去不了就照旧在屋里挑） */
export const PET_OUTDOOR_SHARE = 0.35;
/** 一趟院子探索的驻留窗口：出门那一刻定一个 20–40 秒 */
export const PET_EXPLORE_MS: readonly [number, number] = [20_000, 40_000];
/** 躲雨 / 天黑回屋以后，在屋里至少待这么久 */
export const PET_SHELTER_MIN_MS = 30_000;
/** 躲过雨以后，天气要连续适宜这么久才再允许自己出门（雨停雨来来回抖动时它不动） */
export const PET_SHELTER_GOOD_WEATHER_MS = 5 * 60_000;

export type PetAiEvent =
  | { type: 'visit_arrive'; instanceId: string; defId: string; x: number; y: number; en: string; zh: string; icon: string }
  | { type: 'ball_kick'; x: number; y: number; bounces: number }
  | { type: 'laser_catch'; x: number; y: number; hops: number }
  | { type: 'hide_peek'; x: number; y: number }
  | { type: 'follow_arrive'; x: number; y: number }
  | { type: 'react_done'; kind: PetReactKind }
  /** 49 号：附着在表面上的阶段变化（跳上去 / 进水 / 下来 / 落地），场景据此补浪花、尘土 */
  | { type: 'surface_phase'; id: string; phase: 'mount' | 'attached' | 'dismount' | 'ground'; x: number; y: number; kind: 'perch' | 'rest' | 'water' | 'shelter' | 'ground' }
  | { type: 'action_done'; id: string };

/**
 * 57 号 M2：宠物走路时要对照的实体几何（和主角的 MotionCollisionContext 同一份字段）：
 * registry = 实体几何注册表，mapId = 哪张地图的碰撞体，footprint = 小伙伴脚下占地（按 pet 这一层碰），ignoreInstanceIds = 这趟不用理的实体。
 */
export type PetCollisionContext = Pick<MotionCollisionContext, 'registry' | 'mapId' | 'footprint' | 'ignoreInstanceIds' | 'actorId'> & {
  /**
   * 57 号 §4-6（授权附着）：表面的拥有者（`builtin:<内置设施 id>` / 摆放家具的实例 id）→ 它在注册表里的实体实例 id。
   * 去表面、窝、躲藏点的路上，拥有者自己的实体不算挡路：入口是按导航格取的点，可能落在它自己精确的占地里
   * （餐桌两侧的入口在桌腿矩形里），全按实体算就一个都走不到。不给 = 不授权，照旧按「被挡」处理。
   */
  readonly ownerInstanceIds?: (owner: string) => readonly string[];
  /**
   * 57 号 §4.4（宠物版）：连着被挡一小会儿还绕不过去时，请调用方在实体细格上从 from 重新寻一条到 to 的路
   * （40 单位的布局格不知道精确定义的占地：餐桌左边那一列在它眼里是通的）。寻不到返回 null。
   * 不给 = 不重规划，被挡太久照旧按「到不了」处理。
   */
  readonly replan?: (from: Vec2, to: Vec2) => readonly Vec2[] | null;
};

export interface PetStepInput {
  nav: NavGrid;
  defs: Map<string, FurnitureDef>;
  placed: readonly PlacedFurniture[];
  playerPos: Vec2;
  sleeping: boolean;
  /** 追光点允许出现的横向范围（镜头当前看得到的那段地板）：没传就不限 */
  chaseBounds?: { minX: number; maxX: number };
  /** 49 号 §7：物种；不传 = 原来的通用行为（决策、速度都不分物种） */
  species?: PetKind;
  /** 49 号 §6：小屋里能附着的表面和它们的占用 */
  surfaces?: SurfaceBoard;
  surfaceCtx?: SurfaceContext;
  /** 主人是不是站着没动（狗在旁边等着） */
  playerStill?: boolean;
  /** 主人是不是睡着了（狗到床边趴着） */
  playerSleeping?: boolean;
  /** 单调时钟（毫秒）：专属动作的冷却按它算；不传 = 没有冷却记录可查，每个动作都算冷却过了 */
  nowMs?: number;
  /** 50 号 §6.1：户外环境（天气、时段、回屋的点）；不传 = 不认识院子 */
  environment?: PetEnvironment;
  /**
   * 57 号 M2（C04）：实体几何碰撞。给了，走路就按 footprint 逐段扫掠（不穿家具 / 桌腿，被挡住太久按到不了处理）；
   * 不给 = 原来的行为（只按导航格走）
   */
  collision?: PetCollisionContext;
}

type PetCommandInput = Pick<PetStepInput, 'nav' | 'defs' | 'placed'> & Partial<Pick<PetStepInput, 'playerPos' | 'chaseBounds'>>;

/**
 * 下一个追光点：优先在 chaseBounds 里、离宠物至少 minDist 的可行走位置里随机挑；
 * 范围里一个合适的位置都没有时，退到主角身边（让追逐始终发生在画面里）。
 */
function pickChaseDot(
  input: Pick<PetStepInput, 'nav'> & Partial<Pick<PetStepInput, 'playerPos' | 'chaseBounds'>>,
  from: Vec2,
  minDist: number,
  rand: () => number,
): Vec2 {
  const center = input.playerPos ?? from;
  return (
    pickRandomWalkablePoint(input.nav, rand, { point: from, minDist }, input.chaseBounds) ??
    clampFloorPoint({ x: center.x + (from.x <= center.x ? 70 : -70), y: center.y }, input.nav)
  );
}

const WANDER_SPEED = 74;
const CHASE_SPEED = 118;
const FOLLOW_SPEED = 94;
const FOLLOW_TRIGGER_DIST = 92;
/** 站着的人和空闲宠物分开摆放，给身体轮廓留出比脚点碰撞更大的空间。 */
const IDLE_PLAYER_SPACING = 36;
/** 57 号 §4-6：跟着主人时被挡在离目标这么近的地方就算跟到了（目标在主人身旁 34，所以离主人最多约 62） */
const FOLLOW_ARRIVE_RADIUS = 28;
const BALL_COLORS = ['#F472B6', '#38BDF8', '#FBBF24', '#A855F7', '#34D399'];

export function facingDirFromDelta(dx: number, dy: number, fallback: FacingDir = 'down'): FacingDir {
  if (Math.abs(dx) < 0.15 && Math.abs(dy) < 0.15) return fallback;
  if (Math.abs(dx) >= Math.abs(dy) * 0.85) return dx >= 0 ? 'right' : 'left';
  return dy < 0 ? 'up' : 'down';
}

export function createPetAiState(startPos: Vec2, sleeping = false, playerPos: Vec2 = { x: 185, y: 296 }, nav?: NavGrid): PetAiState {
  // 57 号：站在哪张地图的地板范围内就按哪一张夹（带院子的五区大宅传它自己的导航格）；不传 = 原来的旧客厅范围
  const p = clampFloorPoint(startPos, nav);
  return {
    x: p.x,
    y: p.y,
    facing: 1,
    facingDir: 'down',
    mode: sleeping ? 'sleep' : 'idle',
    timerMs: sleeping ? 0 : 1800,
    path: [],
    hopPhase: 0,
    dockLocked: false,
    targetFurnInstanceId: null,
    targetFurnDefId: null,
    visitArrived: false,
    reactKind: null,
    ball: null,
    laser: null,
    lastSeenPlayer: { ...playerPos },
    followCooldownMs: 0,
    action: null,
    lift: 0,
    sortY: null,
    failCooldownMs: 0,
    resting: false,
  };
}

/** 顶部宠物动作条开关：打开时停步转向镜头；关闭时恢复自由活动 */
export function setPetDockFocus(state: PetAiState, focused: boolean): PetAiState {
  if (state.dockLocked === focused) return state;
  if (focused) {
    // 49 号 §6：正趴在床 / 桌上的时候被打开动作条：先安全下来，落地以后再站好
    const leaving = petLeaveSurface(state, undefined, { kind: 'dock' });
    if (leaving.leaving) return leaving.state;
    const keepActive = state.mode === 'react' || state.mode === 'sleep';
    return {
      ...state,
      dockLocked: true,
      sidestep: undefined,
      mode: keepActive ? state.mode : 'idle',
      path: keepActive ? state.path : [],
      timerMs: keepActive ? state.timerMs : 2600,
    };
  }
  return {
    ...state,
    dockLocked: false,
    timerMs: state.mode === 'idle' ? 1400 : state.timerMs,
  };
}

/** 跟随走完这条路最多给多久：近处照旧 6 秒，长了按这个物种的实际步速再加，最多 45 秒（鸭子走 62、兔子 70，按 110 算会让长路半途超时） */
function followTimeoutMs(path: readonly Vec2[], speed = 110): number {
  let len = 0;
  for (let i = 1; i < path.length; i++) len += Math.hypot(path[i]!.x - path[i - 1]!.x, path[i]!.y - path[i - 1]!.y);
  const pace = Math.max(40, Number.isFinite(speed) ? speed : 110);
  return Math.min(45_000, Math.max(6000, Math.round(2500 + (len / pace) * 1000)));
}

/** 这个物种自己走路的速度（没有物种信息时按原来的 110） */
function petWalkSpeed(s: PetAiState): number {
  return s.species ? PET_SPECIES_GAIT[s.species].walk : 110;
}

/** 这个物种跟随 / 回屋时的小跑速度（跟随远处还会再快一些，这里取保守的下限） */
function petFollowSpeed(s: PetAiState): number {
  return s.species ? PET_SPECIES_GAIT[s.species].run : 110;
}

/** 指令：让宠物小跑跟到主角身边 */
export function commandPetFollow(state: PetAiState, playerPos: Vec2, nav: NavGrid): PetAiState {
  // 49 号 §6：在床 / 桌 / 水面上时先下来，落地后再跟过去
  const leaving = petLeaveSurface(state, nav, { kind: 'follow', playerPos });
  if (leaving.leaving) return leaving.state;
  // 目标落在主角身旁 34px 处，避免完全重叠
  const offset = state.x <= playerPos.x ? -34 : 34;
  const target = clampFloorPoint({ x: playerPos.x + offset, y: playerPos.y + 4 }, nav);
  const path = findPath(nav, { x: state.x, y: state.y }, target);
  return {
    ...state,
    mode: path.length ? 'follow_player' : 'idle',
    path,
    sidestep: undefined,
    // 49↔50 联动：跨区（院子 → 屋里）的路有一千多单位，超时按路的长度给，别走到一半就放弃
    timerMs: path.length ? followTimeoutMs(path, petFollowSpeed(state)) : 1800,
    targetFurnInstanceId: null,
    targetFurnDefId: null,
    visitArrived: false,
    reactKind: null,
    ball: null,
    laser: null,
    lastSeenPlayer: { ...playerPos },
    followCooldownMs: 5000,
    resting: false,
    exploreUntilMs: undefined,
    headingInside: false,
  };
}

/** 计算宠物窝/软垫内部趴卧休息中心点（让宠物睡在窝垫正中，而不是停在垫外） */
export function petNestSleepPoint(defs: Map<string, FurnitureDef>, nest: PlacedFurniture): Vec2 {
  const def = defs.get(nest.furnitureId);
  const { w, h } = def ? sizeOf(def, nest.rotation) : { w: 2, h: 1 };
  const cx = nest.x * CELL + (w * CELL) / 2;
  const bottom = (nest.y + WALL_ROWS + h) * CELL;
  return { x: cx, y: bottom - 6 };
}

/** 指令：触发宠物原地演出（顶部动作条 7 大互动 + 打招呼） */
export function commandPetReact(
  state: PetAiState,
  kind: PetReactKind,
  input: Pick<PetStepInput, 'nav' | 'defs' | 'placed'> & Partial<Pick<PetStepInput, 'playerPos' | 'chaseBounds' | 'nowMs'>>,
  rand: () => number,
): PetAiState {
  // 49 号 §6：在床 / 桌 / 水面上时先下来，落地后再做这个动作
  const leaving = petLeaveSurface(state, input.nav, { kind: 'react', react: kind, input, rand });
  if (leaving.leaving) return leaving.state;
  const base: PetAiState = {
    ...state,
    sidestep: undefined,
    targetFurnInstanceId: null,
    targetFurnDefId: null,
    visitArrived: false,
    ball: null,
    laser: null,
    path: [],
    resting: false,
  };

  if (kind === 'sleep') {
    // 若房间摆了宠物窝/软垫，先小跑回窝再闭眼趴卧在垫子正中
    const nest = input.placed.find((p) => p.furnitureId === 'petbed' || p.furnitureId === 'dog_cushion' || p.furnitureId === 'duck_nest');
    if (nest) {
      const approach = findFurnitureApproach(input.nav, input.defs, nest, { x: state.x, y: state.y });
      if (approach) {
        const path = findPath(input.nav, { x: state.x, y: state.y }, approach.point);
        if (path.length > 0) {
          return {
            ...base,
            mode: 'react',
            reactKind: 'sleep',
            path,
            timerMs: 5000,
            targetFurnInstanceId: nest.instanceId,
            targetFurnDefId: nest.furnitureId,
          };
        }
      }
      // 已经在窝边上时，直接安顿到垫子正中入睡
      const nestPt = petNestSleepPoint(input.defs, nest);
      return {
        ...base,
        x: nestPt.x,
        y: nestPt.y,
        facingDir: 'down',
        mode: 'sleep',
        reactKind: null,
        timerMs: 0,
        targetFurnInstanceId: nest.instanceId,
        targetFurnDefId: nest.furnitureId,
      };
    }
    return {
      ...base,
      mode: 'sleep',
      reactKind: null,
      timerMs: 0,
    };
  }

  if (kind === 'play') {
    // 地板丢出彩色弹跳球，宠物满屋追球顶球
    const goal =
      pickRandomWalkablePoint(input.nav, rand, { point: { x: state.x, y: state.y }, minDist: 90 }) ??
      clampFloorPoint({ x: state.x < 200 ? 310 : 90, y: 270 });
    const dx = goal.x - state.x;
    const dy = goal.y - state.y;
    const dist = Math.max(1, Math.hypot(dx, dy));
    const speed = 175;
    const ball: PetBallState = {
      active: true,
      x: clampFloorPoint({ x: state.x + (dx / dist) * 22, y: state.y + (dy / dist) * 14 }).x,
      y: clampFloorPoint({ x: state.x + (dx / dist) * 22, y: state.y + (dy / dist) * 14 }).y,
      vx: (dx / dist) * speed,
      vy: (dy / dist) * speed,
      bounces: 0,
      color: BALL_COLORS[Math.floor(rand() * BALL_COLORS.length) % BALL_COLORS.length],
    };
    return {
      ...base,
      mode: 'react',
      reactKind: 'play',
      ball,
      path: findPath(input.nav, { x: state.x, y: state.y }, goal),
      timerMs: 4200,
      actionLastAt: state.species === 'dog' ? { ...base.actionLastAt, dog_fetch: input.nowMs ?? 0 } : base.actionLastAt,
    };
  }

  if (kind === 'chase') {
    const dot = pickChaseDot(input, { x: state.x, y: state.y }, 80, rand);
    return {
      ...base,
      mode: 'react',
      reactKind: 'chase',
      laser: { active: true, x: dot.x, y: dot.y, hops: 0 },
      path: findPath(input.nav, { x: state.x, y: state.y }, dot),
      timerMs: 5600,
    };
  }

  if (kind === 'hide') {
    const hideFurn = input.placed.filter((p) => !input.defs.get(p.furnitureId)?.wall && input.defs.get(p.furnitureId)?.layer !== 'rug');
    const chosen = hideFurn.length ? hideFurn[Math.floor(rand() * hideFurn.length) % hideFurn.length] : undefined;
    const approach = chosen ? findFurnitureApproach(input.nav, input.defs, chosen, { x: state.x, y: state.y }) : null;
    const spot = approach?.point ?? pickRandomWalkablePoint(input.nav, rand, { point: { x: state.x, y: state.y }, minDist: 70 }) ?? { x: state.x, y: state.y };
    return {
      ...base,
      mode: 'react',
      reactKind: 'hide',
      targetFurnInstanceId: chosen?.instanceId ?? null,
      targetFurnDefId: chosen?.furnitureId ?? null,
      visitArrived: false,
      path: findPath(input.nav, { x: state.x, y: state.y }, spot),
      timerMs: 4200,
    };
  }

  const durations: Record<Exclude<PetReactKind, 'play' | 'sleep' | 'chase' | 'hide'>, number> = {
    feed: 2300,
    pet: 1800,
    give: 2000,
    brush: 2000,
    wash: 3600,
    dress: 1800,
    greet: 1400,
    drink: 3000,
  };
  return {
    ...base,
    mode: 'react',
    reactKind: kind,
    timerMs: durations[kind],
  };
}

/** 自主挑选一件宠物感兴趣的家具并寻路过去 */
function pickFurnitureVisit(
  state: PetAiState,
  input: PetStepInput,
  rand: () => number,
): PetAiState | null {
  const interesting = input.placed.filter((p) => Boolean(PET_INTEREST_FURNITURE[p.furnitureId]));
  if (!interesting.length) return null;
  const pick = interesting[Math.floor(rand() * interesting.length) % interesting.length];
  const approach = findFurnitureApproach(input.nav, input.defs, pick, { x: state.x, y: state.y });
  if (!approach) return null;
  const path = findPath(input.nav, { x: state.x, y: state.y }, approach.point);
  if (!path.length) return null;
  return {
    ...state,
    mode: 'visit_furn',
    path,
    timerMs: 6500,
    targetFurnInstanceId: pick.instanceId,
    targetFurnDefId: pick.furnitureId,
    visitArrived: false,
    reactKind: null,
  };
}

/** 步进一帧宠物状态机（纯函数） */
export function stepPetAi(
  prev: PetAiState,
  input: PetStepInput,
  dtMs: number,
  rand: () => number,
): { state: PetAiState; events: PetAiEvent[] } {
  const events: PetAiEvent[] = [];
  let s: PetAiState = { ...prev, followCooldownMs: Math.max(0, prev.followCooldownMs - dtMs) };
  // 49 号 §5.1：trace 只装「这一帧」走过的路径点；不在地面走的帧（原地动作、上 / 下表面、被挪回地面）不能带着上一帧的旧路线
  if (s.trace?.length) s.trace.length = 0;
  // 小屋室内与庭院完全恢复物种自主：不保留 / 不产出 65 号随行状态（非小屋的 PetFollower 照旧）
  if (s.companion !== undefined) delete s.companion;
  if (s.companionRoute !== undefined) delete s.companionRoute;
  if (s.failCooldownMs) s = { ...s, failCooldownMs: Math.max(0, s.failCooldownMs - dtMs) };
  // 50 号 §6.1：这一刻外面不能待了（雨雪 / 浓雾 / 太冷），而小伙伴在院子里，或者正准备走到院子里的面去
  const targetOutdoor = Boolean(
    input.environment?.mustComeIn &&
      ((s.mode === 'autonomy' && s.action?.surfaceId && input.surfaces?.get(s.action.surfaceId)?.outdoor) ||
        (s.path.length > 0 && s.path[s.path.length - 1]!.x >= input.environment.outdoors.minX)),
  );
  const comeIn = Boolean(input.environment?.mustComeIn && petOutdoors(s, input.environment));

  // 49 号 §6–7：物种专属行为（含表面附着）走自己的状态机；手上的动作被打断时它会先把宠物送回地面
  if (s.mode === 'autonomy' && s.action) {
    // 外部存档让宠物睡觉：在面上就先下来、落地后睡；还没上 / 在做原地动作就直接睡（petLeaveSurface 两样都办了）。
    // 已经在为了睡觉往下走（或者在下不来、等着出口）的，照常往下走（别每帧都把这段过渡重新开始）
    const leavingToSleep = s.action.after?.kind === 'sleep' && s.action.phase !== 'approach' && s.action.phase !== 'mount';
    // 50 号 §6.1：外面下起雨雪 / 浓雾 / 太冷：先从水面 / 高处安全下来，再走回屋里（这一趟比「去睡觉」优先，回屋以后接着睡；
    // 已经在为了躲雨往下走、或临时躲进宠物小屋的那一段让它自己做完，别每帧打断）
    const leavingToShelter = s.action.after?.kind === 'shelter' && s.action.phase !== 'approach' && s.action.phase !== 'mount';
    const sheltering = (comeIn || (targetOutdoor && s.action.phase === 'approach')) && s.action.id !== 'pet_shelter_house';
    if (input.sleeping && !leavingToSleep && !sheltering) return { state: petLeaveSurface(s, input.nav, { kind: 'sleep' }).state, events };
    if (sheltering && !leavingToShelter) {
      if (!comeIn && s.action.phase === 'approach') {
        // 还在屋里、正准备往院子里走：就地停下，别走出门再折返
        input.surfaces?.releaseActor(PET_ACTOR);
        return { state: toIdle({ ...s, resting: true }, 1800), events };
      }
      return {
        state: petLeaveSurface(input.sleeping ? { ...s, sleepAfterShelter: true } : s, input.nav, { kind: 'shelter', home: input.environment!.homePoint, board: input.surfaces }).state,
        events,
      };
    }
    return stepAutonomy(s, input, dtMs, rand, events);
  }

  // 外部存档进入睡觉态，且宠物没在走向窝的途中（50 号：正在躲雨回屋的走到了再睡，别在院子里睡着）
  if (input.sleeping && s.mode !== 'sleep' && !s.headingInside && !(s.mode === 'react' && s.reactKind === 'sleep')) {
    return {
      state: { ...s, mode: 'sleep', facingDir: 'down', path: [], sidestep: undefined, reactKind: null, ball: null, timerMs: 0 },
      events,
    };
  }
  // 外部唤醒了宠物
  if (!input.sleeping && s.mode === 'sleep') {
    s = { ...s, mode: 'idle', facingDir: 'down', timerMs: 1600 };
  }

  if (!s.dockLocked && (s.mode === 'idle' || s.mode === 'wander' || s.mode === 'follow_player' || s.mode === 'visit_furn')) {
    const comfortSpace = s.mode === 'idle' && input.playerStill && !s.dockLocked
      && dist(s, input.playerPos) < IDLE_PLAYER_SPACING ? IDLE_PLAYER_SPACING : 0;
    const sidestep = s.sidestep ?? planActorSidestep(s, input.nav, input.collision, comfortSpace);
    if (sidestep) {
      const step = advancePetAlongPath(s, s.facing, [sidestep], gaitOf(s).walk, dtMs, input.nav, input.collision);
      s.facingDir = facingDirFromDelta(step.pos.x - s.x, step.pos.y - s.y, s.facingDir);
      s.x = step.pos.x;
      s.y = step.pos.y;
      s.facing = step.facing;
      s.resting = false;
      s.sidestep = step.arrived || step.blocked ? undefined : sidestep;
      return { state: s, events };
    }
  } else if (s.sidestep) {
    delete s.sidestep;
  }

  if (s.mode === 'sleep') {
    // 50 号 §6.1：在外面睡着了又下起雨 / 天黑了：走回屋里再接着睡（不瞬移）
    if (comeIn || (input.environment?.night && petOutdoors(s, input.environment))) {
      return { state: goInside({ ...s, sleepAfterShelter: true }, input), events };
    }
    return { state: { ...s, facingDir: 'down' }, events };
  }

  // 50 号 §6.1：外面不能待了——在院子里就回屋（正在往屋里走的让它继续走，正在陪孩子做演出的等演出做完再走）
  if (comeIn && s.mode !== 'react' && !(s.mode === 'wander' && s.headingInside)) return { state: goInside(s, input), events };

  // 1) 实时演出态（追球 / 回窝 / 喂食 / 梳毛 / 泡泡浴 / 摸摸 / 戴饰品）
  if (s.mode === 'react') {
    if (s.reactKind === 'sleep' && s.path.length > 0) {
      const ox = s.x;
      const oy = s.y;
      // 57 号 §4-6：回窝的路上，窝自己的实体不算挡路（窝的接近点会压在窝的精确占地里）
      const step = advancePetAlongPath(s, s.facing, s.path, WANDER_SPEED, dtMs, input.nav, input.collision, licensedOf(input, s.targetFurnInstanceId));
      s.x = step.pos.x;
      s.y = step.pos.y;
      s.facing = step.facing;
      s.facingDir = facingDirFromDelta(s.x - ox, s.y - oy, s.facing === 1 ? 'right' : 'left');
      s.path = step.path;
      s.hopPhase += dtMs * 0.014;
      // 57 号 M2：去窝的路上被家具挡住了：不瞬移进窝，就地睡下，这一下演出照常结束
      if (notePetStuck(s, step, input.collision)) {
        events.push({ type: 'react_done', kind: 'sleep' });
        return {
          state: endPetWalk({ ...s, facingDir: 'down', mode: 'sleep', reactKind: null, path: [], timerMs: 0, targetFurnInstanceId: null, targetFurnDefId: null }),
          events,
        };
      }
      if (step.arrived) {
        const nest = s.targetFurnInstanceId
          ? input.placed.find((p) => p.instanceId === s.targetFurnInstanceId)
          : undefined;
        const sleepPos = nest ? petNestSleepPoint(input.defs, nest) : { x: s.x, y: s.y };
        events.push({ type: 'react_done', kind: 'sleep' });
        return {
          state: {
            ...s,
            x: sleepPos.x,
            y: sleepPos.y,
            facingDir: 'down',
            mode: 'sleep',
            reactKind: null,
            path: [],
            timerMs: 0,
          },
          events,
        };
      }
      return { state: s, events };
    }

    if (s.reactKind === 'play' && s.ball?.active) {
      const b = { ...s.ball };
      const dtSec = dtMs / 1000;
      const nx = b.x + b.vx * dtSec;
      const ny = b.y + b.vy * dtSec;
      // 墙壁反弹与家具阻挡反弹
      const minX = input.nav.originCol * 40 + 24;
      const maxX = (input.nav.originCol + input.nav.cols) * 40 - 24;
      if (nx < minX || nx > maxX || !isPixelWalkable(input.nav, nx, b.y)) {
        b.vx = -b.vx * 0.78;
      } else {
        b.x = nx;
      }
      if (ny < FLOOR_MIN_Y || ny > FLOOR_MAX_Y || !isPixelWalkable(input.nav, b.x, ny)) {
        b.vy = -b.vy * 0.78;
      } else {
        b.y = ny;
      }
      // 轻微摩擦减速
      const drag = Math.pow(0.45, dtSec);
      b.vx *= drag;
      b.vy *= drag;
      s.ball = b;

      // 宠物高速追球
      const distToBall = Math.hypot(b.x - s.x, b.y - s.y);
      if (distToBall <= 18) {
        // 顶球弹出新方向！
        b.bounces += 1;
        const nextSpot =
          pickRandomWalkablePoint(input.nav, rand, { point: { x: s.x, y: s.y }, minDist: 80 }) ??
          clampFloorPoint({ x: ROOM_CENTER_FALLBACK_X(s.x), y: 265 });
        const dx = nextSpot.x - b.x;
        const dy = nextSpot.y - b.y;
        const d = Math.max(1, Math.hypot(dx, dy));
        b.vx = (dx / d) * 185;
        b.vy = (dy / d) * 185;
        s.ball = b;
        s.path = findPath(input.nav, { x: s.x, y: s.y }, nextSpot);
        events.push({ type: 'ball_kick', x: b.x, y: b.y, bounces: b.bounces });
      } else {
        // 持续朝球当前位置追去
        const ox = s.x;
        const oy = s.y;
        const chasePath = s.path.length ? s.path : findPath(input.nav, { x: s.x, y: s.y }, { x: b.x, y: b.y });
        const step = advancePetAlongPath(s, s.facing, chasePath, gaitOf(s).run, dtMs, input.nav, input.collision);
        s.x = step.pos.x;
        s.y = step.pos.y;
        s.facing = step.facing;
        s.facingDir = facingDirFromDelta(s.x - ox, s.y - oy, s.facing === 1 ? 'right' : 'left');
        // 57 号 M2：被家具挡住太久：和追到了一样，朝着球现在的位置重新找路（球本来就在滚，找不到路时也是每帧重找）
        const giveUp = notePetStuck(s, step, input.collision);
        if (giveUp) endPetWalk(s);
        s.path = step.arrived || giveUp ? findPath(input.nav, { x: s.x, y: s.y }, { x: b.x, y: b.y }) : step.path;
        s.hopPhase += dtMs * 0.02;
      }

      s.timerMs -= dtMs;
      if (s.timerMs <= 0 || b.bounces >= 4) {
        events.push({ type: 'react_done', kind: 'play' });
        return {
          state: { ...s, mode: 'idle', facingDir: 'down', reactKind: null, ball: null, laser: null, path: [], timerMs: 1800 },
          events,
        };
      }
      return { state: s, events };
    }

    if (s.reactKind === 'chase' && s.laser?.active) {
      const l = { ...s.laser };
      const distToDot = Math.hypot(l.x - s.x, l.y - s.y);
      if (distToDot <= 20) {
        l.hops += 1;
        events.push({ type: 'laser_catch', x: l.x, y: l.y, hops: l.hops });
        const nextDot = pickChaseDot(input, { x: s.x, y: s.y }, 85, rand);
        l.x = nextDot.x;
        l.y = nextDot.y;
        s.laser = l;
        s.path = findPath(input.nav, { x: s.x, y: s.y }, nextDot);
      } else {
        const ox = s.x;
        const oy = s.y;
        const chasePath = s.path.length ? s.path : findPath(input.nav, { x: s.x, y: s.y }, { x: l.x, y: l.y });
        const step = advancePetAlongPath(s, s.facing, chasePath, gaitOf(s).run * 1.05, dtMs, input.nav, input.collision);
        s.x = step.pos.x;
        s.y = step.pos.y;
        s.facing = step.facing;
        s.facingDir = facingDirFromDelta(s.x - ox, s.y - oy, s.facing === 1 ? 'right' : 'left');
        // 57 号 M2：被家具挡住太久：丢掉这条路，下一帧朝着光点现在的位置重新找路（和追到了一样）
        const giveUp = notePetStuck(s, step, input.collision);
        if (giveUp) endPetWalk(s);
        s.path = giveUp ? [] : step.path;
        s.hopPhase += dtMs * 0.022;
      }
      s.timerMs -= dtMs;
      if (s.timerMs <= 0 || l.hops >= 4) {
        events.push({ type: 'react_done', kind: 'chase' });
        return {
          state: { ...s, mode: 'idle', facingDir: 'down', reactKind: null, laser: null, path: [], timerMs: 1800 },
          events,
        };
      }
      return { state: s, events };
    }

    if (s.reactKind === 'hide') {
      if (!s.visitArrived && s.path.length > 0) {
        const ox = s.x;
        const oy = s.y;
        // 57 号 §4-6：躲到某件家具跟前，那件家具自己不算挡路
        const step = advancePetAlongPath(s, s.facing, s.path, CHASE_SPEED, dtMs, input.nav, input.collision, licensedOf(input, s.targetFurnInstanceId));
        s.x = step.pos.x;
        s.y = step.pos.y;
        s.facing = step.facing;
        s.facingDir = facingDirFromDelta(s.x - ox, s.y - oy, s.facing === 1 ? 'right' : 'left');
        s.path = step.path;
        s.hopPhase += dtMs * 0.018;
        // 57 号 M2：躲藏点被家具挡住走不到：和找不到路一样，下一帧就地探头
        if (notePetStuck(s, step, input.collision)) {
          endPetWalk(s);
          s.path = [];
          return { state: s, events };
        }
        if (step.arrived) {
          s.visitArrived = true;
          s.facingDir = 'down';
          s.timerMs = 2400;
          events.push({ type: 'hide_peek', x: s.x, y: s.y });
        }
        return { state: s, events };
      }
      if (!s.visitArrived) {
        s.visitArrived = true;
        s.facingDir = 'down';
        events.push({ type: 'hide_peek', x: s.x, y: s.y });
      }
      s.timerMs -= dtMs;
      if (s.timerMs <= 0) {
        events.push({ type: 'react_done', kind: 'hide' });
        return {
          state: { ...s, mode: 'idle', facingDir: 'down', reactKind: null, visitArrived: false, path: [], timerMs: 1800 },
          events,
        };
      }
      return { state: s, events };
    }

    // 其余原地演出（喝水时保持朝着饮水台的方向，头要低向水盆）
    if (s.reactKind !== 'drink') s.facingDir = 'down';
    s.timerMs -= dtMs;
    if (s.timerMs <= 0) {
      const done = s.reactKind!;
      events.push({ type: 'react_done', kind: done });
      return {
        state: { ...s, mode: 'idle', facingDir: 'down', reactKind: null, ball: null, timerMs: 2200 },
        events,
      };
    }
    return { state: s, events };
  }

  // 2) 顶部动作条展开且非演出时，宠物安静停在原地等待孩子
  if (s.dockLocked) {
    return { state: { ...s, mode: 'idle', facingDir: 'down', path: [] }, events };
  }

  // 3) 小屋室内与庭院不再按主角距离自动跟随或叫回屋（显式 commandPetFollow / Call Pet 仍走这里，见第 4 步的路线重规划）
  const playerDelta = Math.hypot(input.playerPos.x - s.lastSeenPlayer.x, input.playerPos.y - s.lastSeenPlayer.y);
  const distToPlayer = Math.hypot(input.playerPos.x - s.x, input.playerPos.y - s.y);
  // 49↔50 联动：去院子是它自己的活动——现在完全由物种自主决策（decideAsSpecies）与天气安全驱动，不再因距离抢占

  // 4) 移动态：wander / visit_furn / follow_player
  if (s.mode === 'wander' || s.mode === 'follow_player' || (s.mode === 'visit_furn' && !s.visitArrived)) {
    // 显式召回与庭院跟随保留原有 5 秒重规划节奏。室内自由追赶由公共陪伴状态控制。
    if (s.species && s.mode === 'follow_player' && s.followCooldownMs <= 0 && distToPlayer > FOLLOW_TRIGGER_DIST && playerDelta > 80) {
      return { state: commandPetFollow(s, input.playerPos, input.nav), events };
    }
    const ox = s.x;
    const oy = s.y;
    const gait = gaitOf(s);
    // 50 号 §6.1：躲雨 / 天黑回屋是小跑回去的
    const speed = s.mode === 'follow_player' ? followSpeedOf(s, distToPlayer) : s.headingInside ? gait.run : gait.walk;
    // 跟随的目标在主人身旁 34：主人贴着家具站时它会压进小伙伴的身位里，被挡在离目标这么近的地方就算跟到了
    const step = advancePetAlongPath(s, s.facing, s.path, speed, dtMs, input.nav, input.collision, NO_LICENSE, s.mode === 'follow_player' ? FOLLOW_ARRIVE_RADIUS : 0);
    s.x = step.pos.x;
    s.y = step.pos.y;
    s.facing = step.facing;
    s.facingDir = facingDirFromDelta(s.x - ox, s.y - oy, s.facingDir);
    s.path = step.path;
    if (step.moved > 0.1) {
      s.hopPhase += dtMs * 0.015;
    }
    s.timerMs -= dtMs;
    // 57 号 M2：被家具挡住太久（这条路走不通）和超时一样处理：回到空闲，不算到了
    const giveUp = notePetStuck(s, step, input.collision);
    if (step.arrived || s.timerMs <= 0 || giveUp) {
      // 50 号 §6.1：回到屋里了——歇下，至少待 30 秒（天气还要连续适宜 5 分钟才再出门）；是睡着了的就接着睡
      if (s.mode === 'wander' && s.headingInside) {
        if (s.sleepAfterShelter) return { state: { ...toIdle(s, 0), headingInside: false, sleepAfterShelter: false, mode: 'sleep', timerMs: 0 }, events };
        return { state: { ...toIdle(s, 8000 + Math.round(rand() * 6000)), resting: true, headingInside: false, shelteredUntilMs: (input.nowMs ?? 0) + PET_SHELTER_MIN_MS }, events };
      }
      if (s.mode === 'visit_furn' && step.arrived && s.targetFurnDefId && s.targetFurnInstanceId) {
        const meta = PET_INTEREST_FURNITURE[s.targetFurnDefId];
        if (meta) {
          events.push({
            type: 'visit_arrive',
            instanceId: s.targetFurnInstanceId,
            defId: s.targetFurnDefId,
            x: s.x,
            y: s.y,
            en: meta.en,
            zh: meta.zh,
            icon: meta.icon,
          });
        }
        return {
          state: { ...s, facingDir: 'down', path: [], visitArrived: true, timerMs: 2800 },
          events,
        };
      }
      if (s.mode === 'follow_player' && step.arrived) {
        events.push({ type: 'follow_arrive', x: s.x, y: s.y });
      }
      return {
        state: endPetWalk({
          ...s,
          mode: 'idle',
          facingDir: 'down',
          path: [],
          targetFurnInstanceId: null,
          targetFurnDefId: null,
          visitArrived: false,
          timerMs: 2000 + Math.round(rand() * 2000),
          lastSeenPlayer: { ...input.playerPos },
          // 50 号 §6.1：往屋里走的路没走完（超时被别的路线打断）：这次不算在躲，下一次需要时重新走
          headingInside: false,
        }),
        events,
      };
    }
    return { state: s, events };
  }

  // 5) 家具旁停留互动结束
  if (s.mode === 'visit_furn' && s.visitArrived) {
    s.timerMs -= dtMs;
    if (s.timerMs <= 0) {
      return {
        state: {
          ...s,
          mode: 'idle',
          targetFurnInstanceId: null,
          targetFurnDefId: null,
          visitArrived: false,
          timerMs: 1800 + Math.round(rand() * 1800),
        },
        events,
      };
    }
    return { state: s, events };
  }

  // 6) idle 倒计时结束 → 分了物种的按物种权重决策；没分的照旧：36% 逛家具，其余满屋漫步
  s.timerMs -= dtMs;
  if (s.timerMs <= 0) {
    if (s.species) return { state: decideAsSpecies(s, input, rand), events };
    const roll = rand();
    if (roll < 0.36) {
      const visit = pickFurnitureVisit(s, input, rand);
      if (visit) return { state: visit, events };
    }
    const indoorBounds = input.environment && !outdoorAllowed(s, input) ? { minX: input.nav.originCol * CELL + 16, maxX: input.environment.outdoors.minX - 24 } : undefined;
    const dest = pickRandomWalkablePoint(input.nav, rand, { point: { x: s.x, y: s.y }, minDist: 75 }, indoorBounds);
    if (dest) {
      const path = findPath(input.nav, { x: s.x, y: s.y }, dest);
      if (path.length) {
        return {
          state: { ...s, mode: 'wander', path, timerMs: 6500, resting: false },
          events,
        };
      }
    }
    s.timerMs = 2000 + Math.round(rand() * 1500);
  }

  return { state: s, events };
}

function ROOM_CENTER_FALLBACK_X(x: number): number {
  return x < 200 ? 310 : 90;
}

// ───────────────── 49 号 §6–7：物种专属行为与表面附着 ─────────────────

type PetStep = { state: PetAiState; events: PetAiEvent[] };
type SurfaceKindLike = 'perch' | 'rest' | 'water' | 'shelter' | 'ground';

const dist = (a: Vec2, b: Vec2): number => Math.hypot(a.x - b.x, a.y - b.y);
/** 主角跑起来是 184：宠物追主人时的上限 */
const FOLLOW_MAX_SPEED = 184;
/** 主人离这么远（可能在跑）时按追的上限跑，近了按物种自己的跑速 */
const FOLLOW_FAR_DIST = 220;
const IDLE_MIN_MS = 2000;
/** 没选到能做的专属动作：这 5 秒里不再试 */
const SPECIES_FAIL_COOLDOWN_MS = 5000;
/** 一次决策最多试几个专属候选 */
const SPECIES_TRIES = 3;
/** 「主人附近」的半径 */
const PLAYER_NEAR_DIST = 150;
/** 原地动作要求脚下这么大一圈是空地 */
const FREE_FLOOR_RADIUS = 18;
const APPROACH_TIMEOUT_MS = 9000;
const WALK_TIMEOUT_MS = 8000;
/** 每次附着一个新凭据：上一回的预约不会被下一回当成自己的 */
let leaseSeq = 0;
/**
 * 57 号 M2：带着碰撞走时，连着被挡住这么久还没离终点更近，就当这条路走不通——按「到不了」处理
 * （回空闲 / 换目标 / 放弃这个面），不会一直顶着家具推
 */
export const PET_STUCK_GIVEUP_MS = 600;
/** 一帧里剩余路程至少短了这么多才算真的往前了（扫掠推出时有 0.01 的余量，浮点也有抖动） */
const PET_STUCK_PROGRESS_EPS = 0.05;
/** 没有要授权放行的实体时用这一个（不每帧新建空数组） */
const NO_LICENSE: readonly string[] = [];

/**
 * 57 号 §4-6：这一趟要去的那件家具（表面 / 窝 / 躲藏点的拥有者）在注册表里的实体——走近它时授权放行。
 * 没有目标、或调用方没接 ownerInstanceIds 时返回 undefined（和「不授权」同义）。
 */
function licensedOf(input: PetStepInput, owner: string | null | undefined): readonly string[] | undefined {
  if (!owner || !input.collision?.ownerInstanceIds) return undefined;
  const ids = input.collision.ownerInstanceIds(owner);
  return ids.length ? ids : undefined;
}

/**
 * 这几个点里哪些「脚下占地放得下」：全都放得下、或一个都放不下时返回 null（顺序不用调）。
 * 这些点是按导航格取的（离格位边缘 16 / 24），有的会压在家具精确的占地里——餐桌两侧的入口在桌腿矩形里。
 */
function fittingTest(anchors: readonly Vec2[], collision: PetCollisionContext | undefined): ((pt: Vec2) => boolean) | null {
  if (!collision || anchors.length < 2) return null;
  const reach = collision.footprint.radius + 1;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const a of anchors) {
    minX = Math.min(minX, a.x);
    minY = Math.min(minY, a.y);
    maxX = Math.max(maxX, a.x);
    maxY = Math.max(maxY, a.y);
  }
  const colliders = collision.registry.queryMapColliders(collision.mapId, {
    minX: minX - reach,
    minY: minY - reach,
    maxX: maxX + reach,
    maxY: maxY + reach,
  });
  if (!colliders.length) return null;
  const fits = (pt: Vec2): boolean => canOccupy(pt, collision.footprint, colliders);
  return anchors.every(fits) || !anchors.some(fits) ? null : fits;
}

/**
 * 57 号 §4-6：带着碰撞时，入口 / 出口里「脚下占地放得下」的排在前面（两组各自保持原有先后）：
 * 先挑放得下的，小伙伴就从桌子正前方上下，不会站在桌腿里。
 */
function fitFirst(anchors: readonly Vec2[], collision: PetCollisionContext | undefined): readonly Vec2[] {
  const fits = fittingTest(anchors, collision);
  if (!fits) return anchors;
  return [...anchors.filter(fits), ...anchors.filter((pt) => !fits(pt))];
}

/** 57 号 §4-6：去表面跟前站哪一个入口——脚下放得下的先挑，再按远近 */
function approachAnchor(surface: SurfaceDef, from: Vec2, collision: PetCollisionContext | undefined): Vec2 {
  const fits = fittingTest(surface.approachAnchors, collision);
  /** 0 = 放得下（优先），1 = 压着实体 */
  const rank = (pt: Vec2): number => (fits && !fits(pt) ? 1 : 0);
  return [...surface.approachAnchors].sort((p, q) => rank(p) - rank(q) || dist(p, from) - dist(q, from))[0]!;
}

/** 下表面时用的一份：入口、出口都换成「放得下的在前」的顺序（没带碰撞、或本来就都放得下时就是它自己） */
function withFittingAnchors(surface: SurfaceDef, collision: PetCollisionContext | undefined): SurfaceDef {
  if (!collision) return surface;
  const exits = fitFirst(surface.exitAnchors, collision);
  const approach = fitFirst(surface.approachAnchors, collision);
  return exits === surface.exitAnchors && approach === surface.approachAnchors ? surface : { ...surface, exitAnchors: exits, approachAnchors: approach };
}

/** 这一帧走过的路径点记在状态自己的 trace 里（第一次用到时才建；之后的帧沿用同一个数组，不每帧分配） */
function traceOf(s: PetAiState): Vec2[] {
  return s.trace ?? (s.trace = []);
}

/** 宠物走一步的结果：前五个字段和 advanceAlongPath 的同名字段同义（moved、path、arrived 都按实际位移算），后面是 57 号 M2 的碰撞信息 */
export interface PetWalkStep {
  readonly pos: Vec2;
  readonly facing: 1 | -1;
  readonly path: Vec2[];
  readonly moved: number;
  readonly arrived: boolean;
  /** 这一步碰到了实体（可能贴着边滑过去了，也可能被挡停；下面紧接着重规划了也算）；不带碰撞恒为 false */
  readonly blocked: boolean;
  /** 连着被挡住、没离终点更近多久了（毫秒）；不带碰撞恒为 0 */
  readonly stuckMs: number;
  /** 这一轮被挡住期间离终点最近的剩余路程；这一步没被挡就是 undefined */
  readonly stuckBest: number | undefined;
  /**
   * 57 号 §4.4：这一步重规划出了一条新路线（path 已经换成它，被挡计时从头算，blocked 仍是 true——这一步确实没走完）。
   * 没重规划、或者试过了还是老路时为 false
   */
  readonly replanned: boolean;
  /** 57 号 §4.4：这一步试过重规划、没得到新路线（同一个位置再试也是同一条路，不再重复试） */
  readonly replanFailed: boolean;
}

/** 连着被挡这么久还绕不过去，就请调用方在细格上重规划一次（主角那边是顶住 100 毫秒去抖重规划，这里是同一个意思） */
export const PET_REPLAN_AFTER_MS = 150;

/** 要记回小伙伴状态的被挡计时（57 号 M2，stepPetFastRun 用）：没有的键 = 把状态里原来的清掉 */
export interface PetStuckNote {
  readonly stuckMs?: number;
  readonly stuckBest?: number;
  readonly replannedAt?: number;
}

/** 两条路线是不是同一串点 */
function sameRoute(a: readonly Vec2[], b: readonly Vec2[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.x !== b[i]!.x || a[i]!.y !== b[i]!.y) return false;
  }
  return true;
}

/**
 * 57 号 M2（C04）：宠物走一步的唯一入口。
 * - 不给 collision：原样转给 advanceAlongPath，调用方的行为逐字节不变；
 * - 给了 collision：先由 advanceAlongPath 算出这一帧计划走的折线（起点 → 经过的路径点 → 这一帧的落点），再交给
 *   actorMovement.sweepPlannedSegments 按脚下占地逐段扫掠（和主角 stepActorMotion 同一份扫掠数学）：
 *   碰到实体就停在接触处（能滑就沿边滑过去），没真走到的路径点不消耗、也不进 trace（脚印只落在真走过的拐点上），
 *   被挡住时不算到达。stuckMs / stuckBest 是给「被挡太久就放弃」用的计时，由 notePetStuck 记回状态。
 * - licensed（57 号 §4-6）：这一趟授权放行的实体（要去附着的表面 / 窝的拥有者），它们不算挡路；其余实体照旧。
 * - arriveWithin（57 号 §4-6）：离终点这么近、只是最后那一点被实体占着时算「到了」。终点是按导航格取的，不知道小伙伴的脚下半径——
 *   主人贴着桌子站着时跟随的目标就压在身位里；不这么算就会顶着桌沿推满一个窗口再放弃。
 */
function advancePetAlongPath(
  state: PetAiState,
  facing: 1 | -1,
  path: readonly Vec2[],
  speed: number,
  dtMs: number,
  nav: NavGrid,
  collision: PetCollisionContext | undefined,
  licensed: readonly string[] = NO_LICENSE,
  arriveWithin = 0,
): PetWalkStep {
  const trace = traceOf(state);
  if (!collision) {
    const plain = advanceAlongPath({ x: state.x, y: state.y }, facing, path, speed, dtMs, nav, trace);
    return { pos: plain.pos, facing: plain.facing, path: plain.path, moved: plain.moved, arrived: plain.arrived, blocked: false, stuckMs: 0, stuckBest: undefined, replanned: false, replanFailed: false };
  }
  // 计划走的折线先不记进 trace：其中没真走到的点不能算走过
  const plan = advanceAlongPath({ x: state.x, y: state.y }, facing, path, speed, dtMs, nav);
  trace.length = 0;
  /** advanceAlongPath 这一帧计划经过的路径点个数 */
  const passed = path.length - plan.path.length;
  let pos = plan.pos;
  let rest = plan.path;
  let moved = plan.moved;
  let blocked = false;
  /** 真走到的路径点个数（只有被挡住时才会比 passed 小） */
  let reached = passed;
  let hitInstanceIds: readonly string[] = NO_LICENSE;
  /** 这一帧计划走的折线（到了：到末尾路径点为止；没到：再加一段到这一帧的落点） */
  const segments: readonly Vec2[] = plan.arrived ? path.slice(0, passed) : [...path.slice(0, passed), plan.pos];
  if (plan.moved > 1e-4) {
    // 只查这一帧要走的折线附近的实体（每一段都容下切向滑移的范围，见 actorMovement.polylineQueryBounds），不把整张地图的碰撞体都取出来
    const colliders = collision.registry.queryMapColliders(
      collision.mapId,
      polylineQueryBounds({ x: state.x, y: state.y }, segments, collision.footprint),
      { includeDynamic: Boolean(collision.actorId) },
    );
    if (colliders.length) {
      // 小伙伴永远按 pet 这一层碰（调用方传了别的层也不把它当成主角 / NPC）
      const fp = collision.footprint.layer === 'pet' ? collision.footprint : { ...collision.footprint, layer: 'pet' as const };
      /** 不算挡路的实体：调用方本来就排除的，加上这一趟授权放行的（拥有者自己的）；两样都没有时不新建集合 */
      const ignore = licensed.length || collision.actorId
        ? new Set([...(collision.ignoreInstanceIds ?? []), ...licensed, ...(collision.actorId ? [collision.actorId] : [])])
        : collision.ignoreInstanceIds;
      // 57 号 §4.3：扫掠数学只有一份（actorMovement.sweepPlannedSegments）：逐段 sweepMove，碰到就停在接触处
      const swept = sweepPlannedSegments({ x: state.x, y: state.y }, segments, fp, colliders, ignore);
      if (swept.blocked) {
        // 停在接触处（推出了穿透、留了余量）；没走到的路径点原样留在剩余路径里
        blocked = true;
        pos = swept.pos;
        rest = path.slice(swept.reached);
        moved = swept.moved;
        reached = swept.reached;
        hitInstanceIds = swept.hitInstanceIds;
      }
    }
  }
  // 真走到的路径点才进 trace：被挡住时只有接触点之前的那些；没被挡住（或这一帧根本没动）就和 advanceAlongPath 记的一样
  const traced = blocked ? reached : passed;
  for (let i = 0; i < traced; i++) trace.push({ x: path[i]!.x, y: path[i]!.y });
  // 57 号 §4.1：真实轨迹的补充信息（停 / 滑点、碰到的实体、重规划原因）
  const info = (state.traceInfo ??= { points: [], hitInstanceIds: [], replanReason: null, yieldTo: null, blockedMs: 0, inNarrowPassage: false });
  info.points.length = 0;
  info.hitInstanceIds.length = 0;
  info.replanReason = null;
  info.yieldTo = null;
  info.blockedMs = 0;
  info.inNarrowPassage = false;
  if (hitInstanceIds !== NO_LICENSE) for (const id of hitInstanceIds) info.hitInstanceIds.push(id);
  if (blocked) {
    // 停点 / 滑点：最后那一段一点没走出来是停住（顶在实体上），走出来一段是擦着滑开
    const prev = reached > 0 ? segments[reached - 1]! : { x: state.x, y: state.y };
    info.points.push({ x: pos.x, y: pos.y, kind: Math.hypot(pos.x - prev.x, pos.y - prev.y) > 1e-4 ? 'slide' : 'stop' });
    info.replanReason = hitInstanceIds.some((id) => collision.registry.getActor(id)) ? 'actor' : 'entity';
  }
  let stuckMs = 0;
  let stuckBest: number | undefined;
  if (blocked) {
    const remain = pathLengthFrom(pos, rest);
    const best = state.stuckBest;
    if (best === undefined || remain < best - PET_STUCK_PROGRESS_EPS) {
      // 刚开始被挡，或者虽然碰到了但真的往前了（沿边滑）：从这一帧重新计时
      stuckMs = dtMs;
      stuckBest = remain;
    } else {
      stuckMs = (state.stuckMs ?? 0) + dtMs;
      stuckBest = Math.min(best, remain);
    }
  }
  // 已经在到达半径里、只是最后那一点被实体占着：算到了，不推、不重规划、不放弃
  if (blocked && arriveWithin > 0 && dist(pos, path[path.length - 1]!) <= arriveWithin) {
    return { pos, facing: plan.facing, path: [], moved, arrived: true, blocked: false, stuckMs: 0, stuckBest: undefined, replanned: false, replanFailed: false };
  }
  // 57 号 §4.4（宠物版）：连着被挡一小会儿还绕不过去 → 在细格上重新寻一条到终点的路（这期间真的往前过了才再寻一次）
  let replanned = false;
  let replanFailed = false;
  if (blocked && stuckMs >= PET_REPLAN_AFTER_MS && stuckBest! < (state.replannedAt ?? Infinity) - PET_STUCK_PROGRESS_EPS && collision.replan) {
    const goal = path[path.length - 1];
    const alt = goal ? collision.replan(pos, goal) : null;
    if (alt?.length && !sameRoute(alt, rest)) {
      // 换新路线：这一步确实被挡了（blocked），但被挡计时从头算，没走完的路程换成新路线
      return { pos, facing: plan.facing, path: [...alt], moved, arrived: false, blocked: true, stuckMs: 0, stuckBest: undefined, replanned: true, replanFailed: false };
    }
    replanFailed = true;
  }
  return { pos, facing: plan.facing, path: rest, moved, arrived: plan.arrived && !blocked, blocked, stuckMs, stuckBest, replanned, replanFailed };
}

/** 57 号 M2：这一趟走完了（到了 / 超时 / 放弃 / 换了新路线）：被挡计时清掉，下一趟重新数；没有这些字段时原样返回 */
function endPetWalk(s: PetAiState): PetAiState {
  if (s.stuckMs !== undefined) delete s.stuckMs;
  if (s.stuckBest !== undefined) delete s.stuckBest;
  if (s.replannedAt !== undefined) delete s.replannedAt;
  return s;
}

/**
 * 57 号 M2：把这一步的被挡计时记回状态，并回答「是不是该放弃这一趟了」（连着被挡住满 PET_STUCK_GIVEUP_MS 没离终点更近）。
 * 调用方在放弃时按各自「到不了」的路径收场。不带 collision 时什么都不写；这一步没被挡（或刚换了新路线）时把计时清掉——
 * 状态里只在「正在被挡」的那几帧带着它。
 */
function notePetStuck(s: PetAiState, step: PetWalkStep, collision: PetCollisionContext | undefined): boolean {
  if (!collision) return false;
  if (step.replanned) {
    // 刚换了新路线：这一步的计时不算，从头数
    endPetWalk(s);
    return false;
  }
  if (step.stuckMs >= PET_STUCK_GIVEUP_MS) return true;
  if (step.blocked) {
    s.stuckMs = step.stuckMs;
    s.stuckBest = step.stuckBest!;
    if (step.replanFailed) s.replannedAt = step.stuckBest;
  } else {
    endPetWalk(s);
  }
  return false;
}

/**
 * 57 号 M2：房间层自己推进的那几段路（加速跑回主人身边、走到家具跟前）用的步进——和小伙伴自主行走同一个入口、同一套扫掠：
 * 不穿家具 / 桌腿，被挡太久在细格上重规划（collision.replan），连着被挡满放弃窗口返回 giveUp = true（这一段到不了，调用方别瞬移）。
 * 返回值里 note 是要记回状态的被挡计时（stuckMs / stuckBest / replannedAt，没有的键 = 把状态里原来的清掉），下一帧靠它们接着计时；
 * giveUp = 连着被挡满放弃窗口：这一段到不了，调用方按「走不到」收场，不要瞬移。
 * reach：和规划这一段时用的 reachTolerance 是同一个数——被挡在离终点这么近的地方就算到了。
 */
export function stepPetFastRun(
  state: PetAiState,
  path: readonly Vec2[],
  speed: number,
  dtMs: number,
  nav: NavGrid,
  collision?: PetCollisionContext,
  reach = 0,
): PetWalkStep & { readonly giveUp: boolean; readonly note: PetStuckNote } {
  const step = advancePetAlongPath(state, state.facing, path, speed, dtMs, nav, collision, NO_LICENSE, reach);
  // 只借 notePetStuck 往一个空壳上记计时（它要一个状态对象），不动传进来的状态
  const scratch = {} as PetAiState;
  const giveUp = notePetStuck(scratch, step, collision);
  return { ...step, note: scratch, giveUp };
}

/** 地面速度：给了物种就按物种走 / 跑（猫 74/120、狗 80/132、鸭 62/90、兔 70/115），否则是原来的 74 / 118 */
function gaitOf(s: PetAiState): { walk: number; run: number } {
  return s.species ? PET_SPECIES_GAIT[s.species] : { walk: WANDER_SPEED, run: CHASE_SPEED };
}

function followSpeedOf(s: PetAiState, playerDist: number): number {
  if (!s.species) return FOLLOW_SPEED;
  const run = PET_SPECIES_GAIT[s.species].run;
  if (playerDist <= FOLLOW_FAR_DIST) return run;
  return Math.min(FOLLOW_MAX_SPEED, Math.max(150, run * 1.25));
}

/** 49 号 §7：小伙伴这一刻是不是在跑（追上走远的主人、追球、追光）——渲染层据此把脚步换到跑的节奏 */
export function petIsRunning(s: PetAiState, playerDist: number): boolean {
  if (s.mode === 'follow_player') return !s.species || followSpeedOf(s, playerDist) > gaitOf(s).walk;
  // 50 号 §6.1：躲雨 / 天黑回屋是小跑
  if (s.mode === 'wander' && s.headingInside) return true;
  return s.mode === 'react' && (s.reactKind === 'play' || s.reactKind === 'chase');
}

function toIdle(s: PetAiState, timerMs: number): PetAiState {
  // 57 号 M2：走完了 / 放弃了：被挡计时不带进空闲里
  return endPetWalk({ ...s, mode: 'idle', action: null, lift: 0, sortY: null, path: [], facingDir: 'down', timerMs });
}

/** 落地以后做那件挂着的事（collision：这一帧的实体碰撞，躲进宠物小屋那一段要按它挑入口） */
function applyPending(s: PetAiState, nav: NavGrid | undefined, pending: PetPending | null, collision?: PetCollisionContext): PetAiState {
  if (!pending) return s;
  switch (pending.kind) {
    case 'follow':
      return nav ? commandPetFollow(s, pending.playerPos, nav) : s;
    case 'react':
      return commandPetReact(s, pending.react, pending.input, pending.rand);
    case 'dock':
      return setPetDockFocus({ ...s, mode: 'idle' }, true);
    case 'sleep':
      return { ...s, mode: 'sleep', facingDir: 'down', reactKind: null, ball: null, timerMs: 0 };
    case 'shelter':
      return commandPetGoInside(s, nav, pending, collision);
    default:
      return s;
  }
}

/** 小伙伴此刻在不在院子里（附在户外的面上时，状态里的位置就是那个面的点） */
function petOutdoors(s: PetAiState, env: PetEnvironment | undefined): boolean {
  return Boolean(env && s.x >= env.outdoors.minX);
}

/** 49↔50 联动：这一趟出门还在探索窗口里、天气也适宜——主人没动就不因为离得远把它叫回来 */
function exploringOutdoors(s: PetAiState, input: PetStepInput): boolean {
  const env = input.environment;
  return Boolean(env?.outdoorOk && s.exploreUntilMs !== undefined && (input.nowMs ?? 0) < s.exploreUntilMs!);
}

/**
 * 现在能不能自己待在户外：天气适宜、在户外时段；躲过雨的要先在屋里待满 30 秒、天气再连续适宜 5 分钟。
 * 两样都满足了就把「在屋里等着」这件事翻篇。
 */
function outdoorAllowed(s: PetAiState, input: PetStepInput): boolean {
  const env = input.environment;
  if (!env?.outdoorOk) return false;
  if (s.shelteredUntilMs !== undefined) {
    const now = input.nowMs ?? 0;
    if (now < s.shelteredUntilMs || env.goodForMs < PET_SHELTER_GOOD_WEATHER_MS) return false;
    s.shelteredUntilMs = undefined;
  }
  return true;
}

/** 宠物小屋那一个面的 id（surfaceAttachment 的 gardenSurfaces 登记） */
const SHELTER_HOUSE_SURFACE = 'builtin:garden_pet_house#inside';

/** 落地以后走回屋里；屋门走不通（被家具堵住）就临时去宠物小屋；两样都不行原地等一下，下一帧再试（不会消失） */
function commandPetGoInside(
  s: PetAiState,
  nav: NavGrid | undefined,
  pending: { home: Vec2 | null; board: SurfaceBoard | undefined },
  collision?: PetCollisionContext,
): PetAiState {
  const base: PetAiState = {
    ...s,
    mode: 'idle',
    action: null,
    lift: 0,
    sortY: null,
    path: [],
    facingDir: 'down',
    reactKind: null,
    ball: null,
    laser: null,
    targetFurnInstanceId: null,
    targetFurnDefId: null,
    visitArrived: false,
    exploreUntilMs: undefined,
  };
  const inside = nav ? walkInside(base, nav, pending.home) : null;
  if (inside) return inside;
  return (nav && pending.board && approachSurface(base, nav, pending.board, SHELTER_HOUSE_SURFACE, collision)) || { ...base, timerMs: 1500 };
}

/** 从自动门走回屋里的落点；走不到返回 null */
function walkInside(s: PetAiState, nav: NavGrid, home: Vec2 | null): PetAiState | null {
  if (!home) return null;
  const path = findPath(nav, { x: s.x, y: s.y }, home);
  if (!path.length) return null;
  return { ...s, mode: 'wander', path, timerMs: followTimeoutMs(path, petWalkSpeed(s)) + 4000, headingInside: true, resting: false };
}

/**
 * 50 号 §6.1：外面不能待了（雨雪 / 浓雾 / 太冷 / 天黑）——先安全离开水面 / 高处（不瞬移），
 * 落地后从自动门走回屋里最近的合法地面，到了就歇下。屋门走不通就临时去院子里的宠物小屋。
 * 正在往屋里走、已经躲进宠物小屋的不打扰（小屋那一段做完会再试屋门）。
 */
function goInside(s: PetAiState, input: PetStepInput): PetAiState {
  if (s.mode === 'wander' && s.headingInside) return s;
  if (s.action?.id === 'pet_shelter_house' && s.action.phase !== 'walk') return s;
  const pending: PetPending = { kind: 'shelter', home: input.environment!.homePoint, board: input.surfaces };
  if (s.action) return petLeaveSurface(s, input.nav, pending).state;
  return commandPetGoInside(s, input.nav, pending, input.collision);
}

/** 走到一个面跟前（躲进宠物小屋用）：面没了、有人占着、走不过去都返回 null */
function approachSurface(s: PetAiState, nav: NavGrid, board: SurfaceBoard, id: string, collision?: PetCollisionContext): PetAiState | null {
  const surface = board.get(id);
  if (!surface || board.holder(id) !== null) return null;
  const from = { x: s.x, y: s.y };
  // 57 号 §4-6：脚下占地放得下的入口先挑，再按远近
  const approach = approachAnchor(surface, from, collision);
  const path = findPath(nav, from, approach);
  if (!path.length) return null;
  const token = ++leaseSeq;
  if (!board.reserve(id, PET_ACTOR, token)) return null;
  return {
    ...s,
    mode: 'autonomy',
    path,
    resting: false,
    lift: 0,
    sortY: null,
    action: { id: 'pet_shelter_house', anim: 'hide', phase: 'approach', surfaceId: id, timerMs: followTimeoutMs(path, petWalkSpeed(s)), totalMs: followTimeoutMs(path, petWalkSpeed(s)), holdMs: 10_000, from: null, to: null, exits: fitFirst(surface.exitAnchors, collision), after: null, faceX: null, token, via: [], legMs: 0, climb: [] },
  };
}

/** 记下的出口里第一个还空着的（主人没站在上面） */
function freeExit(exits: readonly Vec2[], nav: NavGrid | undefined, taken: readonly Vec2[]): Vec2 | null {
  return (
    exits.find((pt) => (!nav || isPixelWalkable(nav, pt.x, pt.y)) && !taken.some((t) => dist(t, pt) < FREE_FLOOR_RADIUS)) ?? null
  );
}

/**
 * 开始下来：从现在这个位置过渡到出口（从猫爬架上下来是原路一层一层下：先到下面几层，再落地）；
 * 一个出口都没有就先留在面上，半秒后再试
 */
function startDismount(s: PetAiState, exit: Vec2 | null, ms: number, after: PetPending | null): PetAiState {
  const a = s.action!;
  if (!exit) return { ...s, action: { ...a, phase: 'attached', timerMs: 500, after: after ?? a.after } };
  // 要经过的点：下面几层（从高到低），最后是出口；没有中间层时就只有出口这一段
  const targets = [...[...a.climb].reverse(), exit];
  const legMs = a.legMs || ms / targets.length;
  return {
    ...s,
    path: [],
    sortY: s.species === 'duck' ? s.sortY : null,
    action: {
      ...a,
      phase: 'dismount',
      fromLift: s.lift ?? 0,
      timerMs: legMs,
      totalMs: legMs,
      from: { x: s.x, y: s.y },
      to: targets[0]!,
      via: targets.slice(1),
      after: after ?? a.after,
    },
  };
}

/**
 * 主人叫它、要它做动作、要用它占着的面：让宠物先安全下到出口，落地后再做挂着的那件事（after）。
 * 还在走过去的路上或在做原地动作：直接停掉。返回 leaving = 现在正在下来（调用方别再分派新的移动）。
 */
export function petLeaveSurface(state: PetAiState, nav?: NavGrid, after?: PetPending): { state: PetAiState; leaving: boolean } {
  const a = state.action;
  if (state.mode !== 'autonomy' || !a) return { state, leaving: false };
  if (!a.surfaceId || a.phase === 'walk' || a.phase === 'free' || a.phase === 'approach') {
    const idle = toIdle({ ...state, resting: false }, 1400);
    return { state: applyPending(idle, nav, after ?? null), leaving: false };
  }
  if (a.phase === 'dismount') return { state: { ...state, action: { ...a, after: after ?? a.after } }, leaving: true };
  const ms = a.phase === 'mount' ? Math.max(200, a.totalMs) : 350;
  return { state: startDismount(state, freeExit(a.exits, nav, []), ms, after ?? null), leaving: true };
}

/** 家具被拖走 / 删除 / 放了水：宠物已经没有面可趴，当场落回记下的出口，不悬空 */
export function dropPetFromGoneSurface(state: PetAiState, nav?: NavGrid): PetAiState {
  const a = state.action;
  if (state.mode !== 'autonomy' || !a || !a.surfaceId) return state;
  if (a.phase === 'walk' || a.phase === 'free' || a.phase === 'approach') return toIdle({ ...state, resting: false }, 1800);
  const exit = freeExit(a.exits, nav, []) ?? a.exits[0] ?? { x: state.x, y: state.y };
  return applyPending({ ...toIdle({ ...state, resting: false }, 1800), x: exit.x, y: exit.y }, nav, a.after);
}

/**
 * 家具只是被拖到别处（面还在、位置变了）：趴在上面的跟着家具走——待着的换到新的面上点，
 * 正在跳上去的改奔新的落点；还在走过去 / 正在下来的不受影响（它们的路线本来就是地面上的）
 */
export function carryPetWithSurface(state: PetAiState, surface: SurfaceDef): PetAiState {
  const a = state.action;
  if (state.mode !== 'autonomy' || !a || a.surfaceId !== surface.id || a.phase === 'approach' || a.phase === 'dismount') return state;
  const at = { x: surface.surfaceAnchor.x, y: surface.surfaceAnchor.y };
  if (a.phase === 'attached') {
    if (state.x === at.x && state.y === at.y) return state;
    return { ...state, x: at.x, y: at.y, lift: surface.height, sortY: surface.sortY, action: { ...a, exits: surface.exitAnchors } };
  }
  if (a.to?.x === at.x && a.to.y === at.y) return state;
  return { ...state, action: { ...a, to: at, exits: surface.exitAnchors } };
}

function whenOk(def: PetActionDef, s: PetAiState, input: PetStepInput): boolean {
  switch (def.when ?? 'always') {
    case 'player_near':
      return dist(s, input.playerPos) <= PLAYER_NEAR_DIST;
    case 'player_still':
      return Boolean(input.playerStill);
    case 'player_in_bedroom':
      return Boolean(input.playerSleeping) || zoneForX(input.playerPos.x) === 'bedroom';
    case 'player_near_door':
      return zoneForX(input.playerPos.x) === 'entryway';
    case 'live_ball':
      return s.ball?.active === true;
    default:
      return true;
  }
}

/** 可以凑过去嗅一嗅的：落地家具（地毯、挂在墙上的不算） */
const sniffable = (def: FurnitureDef | undefined): boolean => Boolean(def && !def.wall && def.layer !== 'rug');

/** 脚下这一圈是安全的空地：没压着家具，主人也没站在身上 */
function clearAround(pt: Vec2, nav: NavGrid, player: Vec2): boolean {
  if (dist(pt, player) < FREE_FLOOR_RADIUS) return false;
  for (let i = 0; i < 8; i++) {
    const angle = (i * Math.PI) / 4;
    if (!isPixelWalkable(nav, pt.x + Math.cos(angle) * FREE_FLOOR_RADIUS, pt.y + Math.sin(angle) * FREE_FLOOR_RADIUS)) return false;
  }
  return true;
}

/**
 * 上到一个面之前要先经过的中间点：猫爬架的各层平台从下往上（目标那层下面还有几层就经过几层）；
 * 其它表面直接一步上去，返回空。
 */
function climbRoute(board: SurfaceBoard, target: { id: string; owner: string; surfaceAnchor: Vec2 }): Vec2[] {
  if (!target.owner.startsWith('cat_tree')) return [];
  return board
    .all()
    .filter((d) => d.owner === target.owner && d.id !== target.id && d.surfaceAnchor.y > target.surfaceAnchor.y)
    .sort((x, y) => y.surfaceAnchor.y - x.surfaceAnchor.y)
    .map((d) => d.surfaceAnchor);
}

/** 到了家具旁边以后朝向它：站在它右边就朝左，站在左边就朝右，正前方 / 正后方就朝镜头 */
function faceToward(s: PetAiState, x: number): FacingDir {
  if (x < s.x - 6) return 'left';
  if (x > s.x + 6) return 'right';
  return 'down';
}

function tryStartAction(def: PetActionDef, s: PetAiState, input: PetStepInput, rand: () => number, now: number): PetAiState | null {
  const from = { x: s.x, y: s.y };
  const holdMs = Math.round(def.hold[0] + (def.hold[1] - def.hold[0]) * rand());
  const token = ++leaseSeq;
  const action = (over: Partial<PetActionState>): PetActionState => ({
    id: def.id,
    anim: def.anim,
    phase: 'free',
    surfaceId: null,
    timerMs: holdMs,
    totalMs: holdMs,
    holdMs,
    from: null,
    to: null,
    exits: [],
    after: null,
    faceX: null,
    token,
    via: [],
    legMs: 0,
    climb: [],
    ...over,
  });
  const base: PetAiState = {
    ...s,
    mode: 'autonomy',
    resting: false,
    lift: 0,
    sortY: null,
    targetFurnInstanceId: null,
    targetFurnDefId: null,
    visitArrived: false,
    reactKind: null,
    ball: def.when === 'live_ball' ? s.ball : null,
    laser: null,
    actionLastAt: { ...s.actionLastAt, [def.id]: now },
  };

  // 1) 走到某件家具旁边做；50 号 §6.1：'garden' = 院子里随便找一块空地（巡逻、蹦跳、站望）
  if (def.walkTo === 'garden') {
    const range = input.environment?.outdoors;
    const dest = range ? pickRandomWalkablePoint(input.nav, rand, { point: from, minDist: 60 }, { minX: range.minX + 16, maxX: range.maxX - 16 }) : null;
    const path = dest ? findPath(input.nav, from, dest) : [];
    if (!path.length) return null;
    // 从屋里走到院子那头有一千多单位：超时按路的长度给
    const timeout = followTimeoutMs(path, petWalkSpeed(s));
    return { ...base, path, action: action({ phase: 'walk', timerMs: timeout, totalMs: timeout }) };
  }
  if (def.walkTo) {
    const items = input.placed.filter((p) => (def.walkTo === 'any' ? sniffable(input.defs.get(p.furnitureId)) : (def.walkTo as readonly string[]).includes(p.furnitureId)));
    const item = items.length ? items[Math.floor(rand() * items.length) % items.length] : undefined;
    const approach = item ? findFurnitureApproach(input.nav, input.defs, item, from) : null;
    const path = approach ? findPath(input.nav, from, approach.point) : [];
    if (!path.length) return null;
    return { ...base, path, action: action({ phase: 'walk', timerMs: WALK_TIMEOUT_MS, totalMs: WALK_TIMEOUT_MS, faceX: approach!.faceX }) };
  }

  // 2) 附着到一个表面：只挑这一刻能用、没人占、走得过去的，最多试三个
  if (def.surface && input.surfaces) {
    const board = input.surfaces;
    const kinds = def.surface;
    // 目录里的 owners 写的是家具 id（cat_tree、bed、sofa…）；摆放家具的表面拥有者是实例 id，所以也认它的 furnitureId
    const furnitureOf = (owner: string): string | undefined => input.placed.find((p) => p.instanceId === owner)?.furnitureId;
    const candidates = board
      .usableBy(s.species!, input.surfaceCtx)
      .filter(
        (d) =>
          kinds.includes(d.kind) &&
          (!def.owners || def.owners.includes(d.owner) || def.owners.includes(furnitureOf(d.owner) ?? '')) &&
          board.holder(d.id) === null &&
          // 50 号 §6.1：院子里的面（泳池、垫子、树、宠物小屋）只有天气适宜、在屋里待够了才去；下雨、天黑都不去
          (!d.outdoor || outdoorAllowed(s, input)),
      )
      .sort((x, y) => dist(x.surfaceAnchor, from) - dist(y.surfaceAnchor, from));
    for (const surface of candidates.slice(0, SPECIES_TRIES)) {
      // 57 号 §4-6：脚下占地放得下的入口先挑，再按远近——桌子正前方进得去就不从桌腿里上
      const approach = approachAnchor(surface, from, input.collision);
      const path = findPath(input.nav, from, approach);
      if (!path.length) continue;
      if (!board.reserve(surface.id, PET_ACTOR, token)) continue;
      // 猫爬架：要一层一层爬——先站到它下面几层的平台上，再上到目标那层
      const climb = climbRoute(board, surface);
      const legMs = climb.length ? Math.round(surface.mountMs / (climb.length + 1)) : 0;
      // 户外的目标可能要从屋里走到院子那头：超时按路的长度给（屋里照旧 9 秒）
      const timeout = surface.outdoor ? Math.max(APPROACH_TIMEOUT_MS, followTimeoutMs(path, petWalkSpeed(s))) : APPROACH_TIMEOUT_MS;
      return {
        ...base,
        path,
        action: action({
          phase: 'approach',
          surfaceId: surface.id,
          timerMs: timeout,
          totalMs: timeout,
          exits: fitFirst(surface.exitAnchors, input.collision),
          climb,
          legMs,
        }),
      };
    }
    return null;
  }

  // 3) 原地动作
  if (!clearAround(from, input.nav, input.playerPos)) return null;
  return { ...base, path: [], facingDir: 'down', action: action({}) };
}

/** 一次决策：在能做的专属动作里按权重抽，最多试三个；一个都开始不了返回 null（catalog 默认是 49 号的物种目录，院子那套由 50 号传入） */
function startSpeciesAction(s: PetAiState, input: PetStepInput, rand: () => number, catalog: readonly PetActionDef[] = PET_SPECIES_ACTIONS[s.species!]): PetAiState | null {
  const now = input.nowMs ?? 0;
  const last = s.actionLastAt ?? {};
  let pool = catalog.filter((def) => now - (last[def.id] ?? Number.NEGATIVE_INFINITY) >= def.cooldownMs && whenOk(def, s, input));
  for (let tries = 0; tries < SPECIES_TRIES && pool.length; tries++) {
    const def = pickWeighted(pool, rand)!;
    pool = pool.filter((d) => d !== def);
    const started = tryStartAction(def, s, input, rand, now);
    if (started) return started;
  }
  return null;
}

/**
 * 空闲结束：按物种权重在 跟随 / 漫步 / 休息 / 逛家具 / 专属行为 里选；选不中（或做不了）就漫步。
 * 50 号 §6.1：天气适宜、在户外时段时，大约 35% 的空闲决策去院子（或就在院子里玩），其余照旧按 49 号的权重；
 * 天黑了还在外面就回屋歇着。
 */
function decideAsSpecies(s: PetAiState, input: PetStepInput, rand: () => number): PetAiState {
  const me = { x: s.x, y: s.y };
  const env = input.environment;
  if (env?.night && petOutdoors(s, env)) return goInside(s, input);
  if (s.firstHomeVisit) {
    s = { ...s, firstHomeVisit: false };
    if (s.species === 'dog') {
      const visit = pickFurnitureVisit(s, { ...input, placed: input.placed.filter(p => p.furnitureId === 'dog_cushion') }, rand);
      if (visit) return visit;
    } else if ((s.failCooldownMs ?? 0) <= 0) {
      const id = s.species === 'cat' ? 'cat_climb' : s.species === 'rabbit' ? 'rabbit_hide' : 'duck_enter_swim';
      const started = startSpeciesAction(s, input, rand, PET_SPECIES_ACTIONS[s.species!].filter(a => a.id === id));
      if (started) return started;
    }
  }
  if (outdoorAllowed(s, input) && rand() < PET_OUTDOOR_SHARE) {
    const started = startSpeciesAction(s, input, rand, PET_OUTDOOR_ACTIONS[s.species!]);
    if (started) {
      // 49↔50 联动：出门是它自己的活动——从现在这一刻的主人为准记位置（主人在屋里不动就不把它叫回来），窗口 20–40 秒
      const now = input.nowMs ?? 0;
      return {
        ...started,
        lastSeenPlayer: { ...input.playerPos },
        exploreUntilMs: exploringOutdoors(s, input) ? s.exploreUntilMs : now + PET_EXPLORE_MS[0] + rand() * (PET_EXPLORE_MS[1] - PET_EXPLORE_MS[0]),
      };
    }
  }
  switch (pickDecision(s.species!, rand)) {
    case 'follow':
      // 65 号起小屋不再随机跟随 / 按距离抢占：权重仍在目录里，选中时按普通自主漫步处理，显式召唤走 commandPetFollow
      break;
    case 'rest':
      return { ...s, mode: 'idle', resting: true, path: [], timerMs: 4000 + Math.round(rand() * 4000) };
    case 'furniture': {
      const visit = pickFurnitureVisit(s, input, rand);
      if (visit) return { ...visit, resting: false };
      break;
    }
    case 'species': {
      const started = (s.failCooldownMs ?? 0) <= 0 ? startSpeciesAction(s, input, rand) : null;
      if (started) return started;
      s = { ...s, failCooldownMs: SPECIES_FAIL_COOLDOWN_MS };
      break;
    }
    default:
      break;
  }
  // 49↔50 联动：探索窗口里在院子里溜达；外面不适合（雨雪 / 天黑 / 躲雨冷却）时只留在室内，别自己晃出去
  const yard = exploringOutdoors(s, input) ? env!.outdoors : undefined;
  const bounds = yard
    ? { minX: yard.minX + 16, maxX: yard.maxX - 16 }
    : env && !outdoorAllowed(s, input)
      ? { minX: input.nav.originCol * CELL + 16, maxX: env.outdoors.minX - 24 }
      : undefined;
  const dest = pickRandomWalkablePoint(input.nav, rand, { point: me, minDist: 75 }, bounds);
  const path = dest ? findPath(input.nav, me, dest) : [];
  if (path.length) return { ...s, mode: 'wander', resting: false, path, timerMs: 6500 };
  return { ...s, mode: 'idle', resting: false, path: [], timerMs: IDLE_MIN_MS + Math.round(rand() * 1500) };
}

const lerp = (from: Vec2, to: Vec2, p: number): Vec2 => ({ x: from.x + (to.x - from.x) * p, y: from.y + (to.y - from.y) * p });
const progress = (a: PetActionState): number => (a.totalMs > 0 ? Math.min(1, Math.max(0, 1 - a.timerMs / a.totalMs)) : 1);
/** 地面泳池平缓入水；浴缸要在弧顶越过前沿，彼时才切换前后景。 */
const hopOf = (kind: SurfaceKindLike, tub: boolean): number => (tub ? 52 : kind === 'water' || kind === 'ground' ? 0 : kind === 'perch' ? 10 : 6);

/** 54 号 T16：触发指定 ID 的宠物专属行为（共用 tryStartAction 与占用规则，不另起第二套状态机） */
export function startPetBehavior(s: PetAiState, actionId: string, input: PetStepInput, rand: () => number = () => 0.5): PetAiState | null {
  const def = petActionOfAll(actionId);
  if (!def || def.species !== s.species) return null;
  if (!whenOk(def, s, input)) return null;
  return tryStartAction(def, s, input, rand, input.nowMs ?? 0);
}

/** 当前正在执行的宠物专属行为 ID（dog_fetch 通过实时追球 reactKind=play 表达） */
export function petActiveActionId(s: PetAiState): string | null {
  if (s.action) return s.action.id;
  if (s.species === 'dog' && s.mode === 'react' && s.reactKind === 'play' && s.ball?.active) return 'dog_fetch';
  return null;
}

/**
 * 自主状态机的一帧。走过去（walk / approach）→ 上去（mount）→ 待着（attached）→ 下来（dismount）→ 回到地面；
 * 原地动作（free）不用走。在面上期间不做地面寻路；下来只落到合法出口。
 */
function stepAutonomy(prev: PetAiState, input: PetStepInput, dtMs: number, rand: () => number, events: PetAiEvent[]): PetStep {
  let s = prev;
  let a = s.action!;
  const surface = a.surfaceId ? (input.surfaces?.get(a.surfaceId) ?? null) : null;
  const kind: SurfaceKindLike = surface?.kind ?? 'ground';
  const tub = surface?.kind === 'water' && !surface.alwaysWet;
  /** 这一帧的动作计时往下走 */
  const tick = (): PetActionState => ({ ...a, timerMs: a.timerMs - dtMs });
  /** 半途停掉：预约 / 占用放开，回到空闲 */
  const abort = (timerMs: number): PetAiState => {
    input.surfaces?.releaseActor(PET_ACTOR);
    return applyPending(toIdle({ ...s, resting: false }, timerMs), input.nav, a.after, input.collision);
  };
  /** 落地：放开占用，做那件挂着的事 */
  const land = (timerMs: number): PetAiState => {
    input.surfaces?.releaseActor(PET_ACTOR);
    events.push({ type: 'surface_phase', id: a.id, phase: 'ground', x: s.x, y: s.y, kind });
    return applyPending(toIdle({ ...s, resting: false }, timerMs), input.nav, a.after, input.collision);
  };

  switch (a.phase) {
    case 'walk':
    case 'approach': {
      const ox = s.x;
      const oy = s.y;
      // 57 号 §4-6：去表面跟前，表面所在的家具（餐桌、床、猫爬架）自己不算挡路——入口可能在它精确的占地里
      const step = advancePetAlongPath(s, s.facing, s.path, gaitOf(s).walk, dtMs, input.nav, input.collision, licensedOf(input, surface?.owner));
      const moved = step.moved > 0.1;
      s = {
        ...s,
        x: step.pos.x,
        y: step.pos.y,
        facing: step.facing,
        path: step.path,
        facingDir: facingDirFromDelta(s.x - ox, s.y - oy, s.facingDir),
        hopPhase: s.hopPhase + (moved ? dtMs * 0.015 : 0),
      };
      // 57 号 M2：被家具挡住太久（这个面 / 这件家具走不到）：下面和超时一样放弃（s 是这一帧新拷的，可以就地记）
      const giveUp = notePetStuck(s, step, input.collision);
      a = tick();
      if (a.phase === 'approach' && (!surface || input.surfaces?.holder(surface.id) !== PET_ACTOR)) {
        // 预约没了（主人要用这个面 / 家具被挪走）：不上了
        return { state: abort(1600), events };
      }
      if (step.arrived) {
        if (a.phase === 'approach' && surface && input.surfaces?.occupy(surface.id, PET_ACTOR, a.token)) {
          const at = { x: s.x, y: s.y };
          const climbing = surface.mountMs > 0;
          a = {
            ...a,
            phase: climbing ? 'mount' : 'attached',
            timerMs: climbing ? a.legMs || surface.mountMs : a.holdMs,
            totalMs: climbing ? a.legMs || surface.mountMs : surface.mountMs,
            from: at,
            to: climbing && a.climb.length ? a.climb[0]! : surface.surfaceAnchor,
            via: climbing ? a.climb.slice(1) : [],
          };
          events.push({ type: 'surface_phase', id: a.id, phase: climbing ? 'mount' : 'attached', x: at.x, y: at.y, kind });
          s = { ...s, facingDir: 'down', sortY: tub && climbing ? at.y : surface.sortY, action: a };
          if (!climbing) s = { ...s, x: surface.surfaceAnchor.x, y: surface.surfaceAnchor.y, lift: surface.height };
          return { state: s, events };
        }
        // 到了家具旁边（或表面已经不在了）：有家具就原地做，没有就回空闲
        if (a.phase === 'approach') return { state: abort(1800), events };
        s = { ...s, facingDir: a.faceX === null ? 'down' : faceToward(s, a.faceX), action: { ...a, phase: 'free', timerMs: a.holdMs, totalMs: a.holdMs } };
        return { state: s, events };
      }
      if (a.timerMs <= 0 || giveUp) return { state: abort(1800), events };
      return { state: { ...s, action: a }, events };
    }
    case 'mount': {
      a = tick();
      const p = progress(a);
      const leg = a.totalMs > 0 ? a.totalMs : surface?.mountMs ?? 500;
      if (a.timerMs > 0 && a.from && a.to) {
        return {
          state: {
            ...s, ...lerp(a.from, a.to, p),
            lift: (surface?.height ?? 0) * p + Math.sin(p * Math.PI) * hopOf(kind, tub),
            sortY: tub && p >= 0.5 ? surface.sortY : s.sortY,
            facingDir: 'down', action: a,
          },
          events,
        };
      }
      if (a.via.length && a.to) {
        // 还没到目标那层：从刚踩上的一层再往上跳一段
        const [next, ...rest] = a.via;
        const reached: Vec2 = a.to;
        a = { ...a, via: rest, from: reached, to: next!, timerMs: leg, totalMs: leg };
        return { state: { ...s, x: reached.x, y: reached.y, action: a }, events };
      }
      // 到了目标那层：位置记成表面自己的点（中间经过的几层不算）
      const rest = surface?.surfaceAnchor ?? a.to;
      a = { ...a, phase: 'attached', timerMs: a.holdMs, totalMs: a.holdMs, to: rest };
      events.push({ type: 'surface_phase', id: a.id, phase: 'attached', x: rest?.x ?? s.x, y: rest?.y ?? s.y, kind });
      return { state: { ...s, ...(rest ?? {}), lift: surface?.height ?? 0, sortY: surface?.sortY ?? null, facingDir: 'down', action: a }, events };
    }
    case 'attached': {
      a = tick();
      if (a.timerMs > 0) return { state: { ...s, action: a }, events };
      // 出口先挑主人没站着的那个（57 号 §4-6：脚下放得下的先挑，不落回桌腿占地里）；从猫爬架上下来的话原路一层一层下
      const taken = [input.playerPos];
      const exit = surface ? resolveExit(withFittingAnchors(surface, input.collision), input.nav, taken) : freeExit(a.exits, input.nav, taken);
      const next = startDismount({ ...s, action: a }, exit, surface?.dismountMs ?? 350, null);
      if (next.action?.phase === 'dismount') events.push({ type: 'surface_phase', id: a.id, phase: 'dismount', x: s.x, y: s.y, kind });
      return { state: next, events };
    }
    case 'dismount': {
      a = tick();
      const p = progress(a);
      const leg = a.totalMs > 0 ? a.totalMs : surface?.dismountMs ?? 350;
      if (a.timerMs > 0 && a.from && a.to) {
        const start = tub ? (a.fromLift ?? 0) : (surface?.height ?? 0);
        const hop = hopOf(kind, tub);
        const lift = start * (1 - p) + Math.sin(p * Math.PI) * (tub ? Math.max(0, hop - start * 0.5) : hop);
        return { state: { ...s, ...lerp(a.from, a.to, p), lift, sortY: tub && p >= 0.5 ? a.to.y : s.sortY, action: a }, events };
      }
      if (a.via.length && a.to) {
        // 还在半路的某一层上：接着往下走一段
        const [next, ...rest] = a.via;
        const reached: Vec2 = a.to;
        a = { ...a, via: rest, from: reached, to: next!, timerMs: leg, totalMs: leg };
        return { state: { ...s, x: reached.x, y: reached.y, action: a }, events };
      }
      if (a.to) s = { ...s, x: a.to.x, y: a.to.y, lift: 0, sortY: null };
      return { state: land(IDLE_MIN_MS + Math.round(rand() * IDLE_MIN_MS)), events };
    }
    default: {
      // 57 号 §4.5：地面原地动作（free 相，如看呆 / 啃食 / 守候）期间高优先级角色（玩家）挤到身边，
      // 先顺着无阻挡的侧向点让开再继续剩余动作，避免窄道里宠物贴着家具把玩家卡死（归 57 号低优先级让路同一规则）。
      if (kind === 'ground' && (s.lift ?? 0) <= 0 && !s.dockLocked) {
        const comfortSpace = input.playerStill && dist(s, input.playerPos) < IDLE_PLAYER_SPACING ? IDLE_PLAYER_SPACING : 0;
        const sidestep = s.sidestep ?? planActorSidestep(s, input.nav, input.collision, comfortSpace);
        if (sidestep) {
          const ox = s.x;
          const oy = s.y;
          const step = advancePetAlongPath(s, s.facing, [sidestep], gaitOf(s).walk, dtMs, input.nav, input.collision);
          s = {
            ...s,
            x: step.pos.x,
            y: step.pos.y,
            facing: step.facing,
            facingDir: facingDirFromDelta(step.pos.x - ox, step.pos.y - oy, s.facingDir),
            sidestep: step.arrived || step.blocked ? undefined : sidestep,
          };
          return { state: s, events };
        }
        if (s.sidestep) s = { ...s, sidestep: undefined };
      }
      a = tick();
      if (a.timerMs > 0) return { state: { ...s, facingDir: 'down', action: a }, events };
      events.push({ type: 'action_done', id: a.id });
      return { state: toIdle({ ...s, resting: false }, IDLE_MIN_MS + Math.round(rand() * IDLE_MIN_MS)), events };
    }
  }
}
