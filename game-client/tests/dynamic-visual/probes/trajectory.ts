/**
 * 60 号 §5 D03 / D04 / D05 / D10 / D11 的轨迹探针：把生产的移动状态（人物 ActorMotion、宠物 PetAiState 的结构子集）
 * 变成 FrameSample 的 root / trace / plannedTrace（world 空间）和 state 字段。
 *
 * 原则：
 * - 只记观察值。速度按真实位移 / 时间算，穿透按独立 fixture 的障碍边界算（不是生产注册表，更不是 solver 的自述）；
 *   没给独立障碍就不写 penetration——D04 会 BLOCKED，而不是拿 0 冒充「没穿透」；
 * - 生产的 trace（这一帧真走到的路径点）展开成「上一帧位置 → 路径点 → 当前位置」的折线，不按帧首尾直线切角；
 * - 事件只从观察到的变化推：start / stop / stall / blocked / replan / turn:<dir>，加上接触探针的 plant / lift / footstep。
 *   arrive / cancel / teleport 这类业务事件由 adapter 从生产回调（onArrive / onCancel / 传送）如实发出并经 input.events 并入，
 *   探针不替业务猜；
 * - 坐标空间要换就显式换（traceToSpace），换不了返回 null。
 */
import type { Point, Space } from '../core/types.js';
import { convertPoints, type PointConversion } from './anchors.js';
import {
  createContactTracker,
  type ContactFrameOutput,
  type ContactSurface,
  type FootObservation,
  type FootstepEvent,
  type Vec2Like,
} from './contact.js';

export interface FrameTravelLike {
  screen: number;
  ground: number;
  moveTimeMs: number;
  blocked: boolean;
  replanNeeded: boolean;
}

/** 生产移动状态的结构子集：ActorMotion（travel = frameTravel）或 PetAiState（blocked = stuckMs 存在的帧、lift） */
export interface MotionSnapshot extends Vec2Like {
  facingDir: string;
  /** 还没走到的路径点 */
  path: readonly Vec2Like[];
  /** 这一帧真走到的路径点（ActorMotion.trace / PetAiState.trace） */
  trace?: readonly Vec2Like[];
  travel?: FrameTravelLike;
  blocked?: boolean;
  lift?: number;
  jogging?: boolean;
  walkPhase?: number;
}

export interface ObstacleRect {
  kind: 'rect';
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface ObstacleCircle {
  kind: 'circle';
  x: number;
  y: number;
  r: number;
}

/** 独立 fixture 的障碍边界（世界坐标），用来观察残余穿透；不是生产 EntityGeometryRegistry 的输出 */
export type Obstacle = ObstacleRect | ObstacleCircle;

export interface MotionFrameInput {
  frame: number;
  tMs: number;
  dtMs: number;
  current: MotionSnapshot;
  feet?: readonly FootObservation[];
  footsteps?: readonly FootstepEvent[];
  surface: ContactSurface;
  /** 主角重规划计数（PlayerWalker.replans）：比上一帧大 = 这一帧重规划了 */
  replanCount?: number;
  /** adapter 从生产回调观察到的事件（arrive / cancel / teleport / 门开……），原样并入 */
  events?: readonly string[];
}

export interface MotionObserverOptions {
  /** 这一程分派时的计划折线（含起点，见 plannedPolyline）：每帧原样作为 plannedTrace */
  plan?: readonly Vec2Like[];
  /** 这一程的起始位置：给了，第一帧的 trace 就能从起点画起、第一帧就有位移 */
  start?: Vec2Like;
  /** 脚下占地圆半径：和 obstacles 一起给才有 penetration */
  footprintRadius?: number;
  obstacles?: readonly Obstacle[];
  /** 位移小于它算没动（默认 1e-6 世界单位） */
  stillEpsilon?: number;
}

export interface MotionState {
  moving: boolean;
  grounded: boolean;
  /** 这一帧的平均屏幕速度（世界单位 / 秒）= 真实走过的屏幕折线长 / 帧时长 */
  speedScreen: number;
  /** 这一帧的平均地面速度（世界单位 / 秒）：有人物 frameTravel 时用它的 2.5D 地面路程，没有就和屏幕速度同值 */
  speedGround: number;
  /** 真正在移动的那段时间里的地面速度（走 / 跑合同速度的观察值）；没动 = 0 */
  gaitGroundSpeed: number;
  /** 观察到的残余穿透（世界单位）；没给独立障碍时没有这个键 */
  penetration?: number;
  supportFootIds?: readonly string[];
  contactNormal?: { x: number; y: number };
  blocked: boolean;
  replanned: boolean;
  events: readonly string[];
  moveTimeMs: number;
  travelScreen: number;
  travelGround: number;
  stepDistance: number;
  facingDir: string;
  jogging: boolean;
  walkPhase?: number;
  lift: number;
  surface: string;
  /** 每只脚到目前为止的最大窗内漂移（观察值） */
  maxDrift: Record<string, number>;
  groundSource: 'frameTravel' | 'displacement';
}

export interface MotionFrameOutput {
  root: Point;
  trace: readonly Point[];
  plannedTrace?: readonly Point[];
  state: MotionState;
  events: readonly string[];
  contact: ContactFrameOutput;
}

export interface MotionObserver {
  observe(input: MotionFrameInput): MotionFrameOutput;
  reset(): void;
}

/** 圆形足迹和一个障碍的重叠深度（世界单位）：不相交 = 0 */
export function circlePenetration(x: number, y: number, r: number, obstacle: Obstacle): number {
  if (obstacle.kind === 'circle') {
    return Math.max(0, r + obstacle.r - Math.hypot(x - obstacle.x, y - obstacle.y));
  }
  const dx = Math.max(obstacle.minX - x, 0, x - obstacle.maxX);
  const dy = Math.max(obstacle.minY - y, 0, y - obstacle.maxY);
  if (dx > 0 || dy > 0) return Math.max(0, r - Math.hypot(dx, dy));
  // 圆心已经在矩形里：到最近一条边的距离 + 半径
  const inside = Math.min(x - obstacle.minX, obstacle.maxX - x, y - obstacle.minY, obstacle.maxY - y);
  return r + Math.max(0, inside);
}

export function penetrationAt(x: number, y: number, r: number, obstacles: readonly Obstacle[]): number {
  let worst = 0;
  for (const o of obstacles) worst = Math.max(worst, circlePenetration(x, y, r, o));
  return worst;
}

/** 分派时的计划折线：起点 + 计划路径点（plannedTrace 用） */
export function plannedPolyline(start: Vec2Like, path: readonly Vec2Like[]): Vec2Like[] {
  return [{ x: start.x, y: start.y }, ...path.map((p) => ({ x: p.x, y: p.y }))];
}

/** 某一帧还剩的计划：当前位置 + 剩余路径点 */
export function remainingPolyline(snapshot: MotionSnapshot): Vec2Like[] {
  return plannedPolyline(snapshot, snapshot.path);
}

/** 把生产折线（世界坐标）显式换到别的空间；换不了（缺 svg→css 矩阵）返回 null */
export function traceToSpace(points: readonly Vec2Like[], to: Space, ctx: PointConversion): Point[] | null {
  return convertPoints(
    points.map((p) => ({ x: p.x, y: p.y, space: 'world' as const })),
    to,
    ctx,
  );
}

function pushIfNew(out: Point[], p: Vec2Like): void {
  const last = out[out.length - 1];
  if (last && Math.abs(last.x - p.x) <= 1e-9 && Math.abs(last.y - p.y) <= 1e-9) return;
  out.push({ x: p.x, y: p.y, space: 'world' });
}

export function createMotionObserver(options: MotionObserverOptions = {}): MotionObserver {
  const stillEpsilon = options.stillEpsilon ?? 1e-6;
  const planned: Point[] | undefined = options.plan
    ? options.plan.map((p) => ({ x: p.x, y: p.y, space: 'world' as const }))
    : undefined;
  const contact = createContactTracker();
  type Prev = { x: number; y: number; facingDir?: string; moving: boolean; blocked: boolean; replanCount?: number };
  // 起点只知道位置（没有朝向、没在动）：第一帧不会凭空报 turn
  let prev: Prev | null = options.start ? { x: options.start.x, y: options.start.y, moving: false, blocked: false } : null;

  const observe = (input: MotionFrameInput): MotionFrameOutput => {
    const m = input.current;
    const events: string[] = [];
    const dx = prev ? m.x - prev.x : 0;
    const dy = prev ? m.y - prev.y : 0;
    const stepDistance = Math.hypot(dx, dy);
    const travel = m.travel;
    const travelScreen = travel ? travel.screen : stepDistance;
    const travelGround = travel ? travel.ground : stepDistance;
    const moveTimeMs = travel ? travel.moveTimeMs : stepDistance > stillEpsilon ? input.dtMs : 0;
    const dtSec = input.dtMs > 0 ? input.dtMs / 1000 : 0;
    const moving = Number.isFinite(travelScreen) && travelScreen > stillEpsilon;
    const blocked = travel ? travel.blocked : m.blocked === true;
    const replanned = prev !== null && input.replanCount !== undefined && prev.replanCount !== undefined && input.replanCount > prev.replanCount;

    // 事件按一帧内发生的先后：先碰撞 / 重规划，再起步 / 停下 / 顶住，再转向
    if (blocked && !prev?.blocked) events.push('blocked');
    if (replanned) events.push('replan');
    if (moving && !(prev?.moving ?? false)) events.push('start');
    if (!moving && prev?.moving) events.push(m.path.length > 0 && blocked ? 'stall' : 'stop');
    if (prev && prev.facingDir !== undefined && prev.facingDir !== m.facingDir) events.push(`turn:${m.facingDir}`);

    const contactOut = contact.observe({
      frame: input.frame,
      tMs: input.tMs,
      feet: input.feet ?? [],
      footsteps: input.footsteps,
      surface: input.surface,
    });
    events.push(...contactOut.events);

    const trace: Point[] = [];
    if (prev) pushIfNew(trace, prev);
    for (const wp of m.trace ?? []) {
      if (Number.isFinite(wp.x) && Number.isFinite(wp.y)) pushIfNew(trace, wp);
    }
    pushIfNew(trace, m);

    const lift = m.lift ?? 0;
    const feetObserved = input.feet !== undefined;
    const state: MotionState = {
      moving,
      grounded: feetObserved ? contactOut.grounded && lift <= 0 : lift <= 0,
      speedScreen: dtSec > 0 ? travelScreen / dtSec : 0,
      speedGround: dtSec > 0 ? travelGround / dtSec : 0,
      gaitGroundSpeed: moveTimeMs > 0 ? travelGround / (moveTimeMs / 1000) : 0,
      ...(feetObserved
        ? { supportFootIds: contactOut.supportFootIds, contactNormal: contactOut.contactNormal }
        : {}),
      ...(options.obstacles && options.footprintRadius !== undefined
        ? { penetration: penetrationAt(m.x, m.y, options.footprintRadius, options.obstacles) }
        : {}),
      blocked,
      replanned,
      events,
      moveTimeMs,
      travelScreen,
      travelGround,
      stepDistance,
      facingDir: m.facingDir,
      jogging: m.jogging === true,
      ...(m.walkPhase !== undefined ? { walkPhase: m.walkPhase } : {}),
      lift,
      surface: input.surface.kind,
      maxDrift: Object.fromEntries(contact.maxDrift()),
      groundSource: travel ? 'frameTravel' : 'displacement',
    };
    events.push(...(input.events ?? []));

    const out: MotionFrameOutput = {
      root: { x: m.x, y: m.y, space: 'world' },
      trace,
      ...(planned ? { plannedTrace: planned } : {}),
      state,
      events,
      contact: contactOut,
    };
    prev = { x: m.x, y: m.y, facingDir: m.facingDir, moving, blocked, replanCount: input.replanCount };
    return out;
  };

  return {
    observe,
    reset() {
      prev = options.start ? { x: options.start.x, y: options.start.y, moving: false, blocked: false } : null;
      contact.reset();
    },
  };
}

/** 人物 ActorMotion → MotionSnapshot（frameTravel 改名 travel；只读，不碰生产对象） */
export function snapshotFromActorMotion(m: {
  x: number;
  y: number;
  facingDir: string;
  path: readonly Vec2Like[];
  trace?: readonly Vec2Like[];
  frameTravel?: FrameTravelLike;
  jogging?: boolean;
  walkPhase?: number;
}): MotionSnapshot {
  const snap: MotionSnapshot = {
    x: m.x,
    y: m.y,
    facingDir: m.facingDir,
    path: m.path,
    ...(m.trace ? { trace: m.trace } : {}),
    jogging: m.jogging === true,
  };
  if (m.frameTravel) snap.travel = m.frameTravel;
  if (m.walkPhase !== undefined) snap.walkPhase = m.walkPhase;
  return snap;
}

/** 宠物 PetAiState → MotionSnapshot：被挡的帧状态里才有 stuckMs；PetAiState 没有 frameTravel，速度按位移算 */
export function snapshotFromPetState(s: {
  x: number;
  y: number;
  facingDir: string;
  path: readonly Vec2Like[];
  trace?: readonly Vec2Like[];
  stuckMs?: number;
  lift?: number;
}): MotionSnapshot {
  return {
    x: s.x,
    y: s.y,
    facingDir: s.facingDir,
    path: s.path,
    ...(s.trace ? { trace: s.trace } : {}),
    blocked: s.stuckMs !== undefined,
    ...(s.lift !== undefined ? { lift: s.lift } : {}),
  };
}
