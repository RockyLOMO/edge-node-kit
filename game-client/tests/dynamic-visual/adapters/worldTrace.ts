/**
 * 57 号「实际路径」场景 adapter（60 号 §6「实际路径」行、57 号 §9 T14 / T15、TESTING.md §6.3.2 B.3「实际运动轨迹」）。
 *
 * 在 Node 里驱动真实的移动核心——PlayerWalker / PetFollower / stepActorMotion（core/scene/actorMovement.ts），
 * 带真实 MotionCollisionContext（实体几何注册表）、真实导航格（小屋：buildHomeEntityRegistry + buildEntityNavGrid；
 * 公共地图：buildBankEntityRegistry + buildBankNavGrid）、真实身位（actorFootprints.ts），按 case 给的固定帧长
 * （16 / 33 / 100 / 250 ms）推进。没有浏览器，也没有第二套移动实现：位置、路径、扫掠、去抖重规划、门的等待全部是生产代码。
 *
 * 每帧交出的 FrameSample（世界坐标）：
 * - root：真实脚点；trace：这一帧真实经过的折线（上一帧位置 → 真的走到的路径点 → 当前位置，probes/trajectory 展开）；
 * - plannedTrace + state.plannedTraceTMs：这一程的计划折线和它的时间轴。几何来自生产寻路（分派 / 重规划时的 path），
 *   时间轴只来自场景声明的独立合同（parameters.speedContract + parameters.perspectiveYScale：ACTOR_WALK_SPEED /
 *   ACTOR_JOG_SPEED / PERSPECTIVE_Y_SCALE 这些公布常量），不读 solver 的瞬时输出。门前的等待（生产 waitsForDoor → tick(0)）
 *   期间计划停在等待点，门开了按剩余路径从那一刻重新计时；生产重规划（replans 计数变化）后按新路径从帧首重新计时；
 * - state：moving / grounded / speedGround / blocked / replanned / penetration / events（probes/trajectory 的 MotionState），
 *   另加 groundedFeet（D05）、jogging / gait、replans、keyFrames（D12 以后用）、门的相位与开合度、planIndex；
 * - events：探针推出的 start / stop / stall / blocked / replan / turn:<dir> / plant / lift / footstep，加上 adapter 从生产回调
 *   如实记下的 arrive / unreachable / cancel / walk_start / door_wait / door_open / door_pass / furniture_placed / follow_settle，
 *   以及观察到的 turn（朝向变化）和 slide（被挡的同时仍在切向滑移）；
 * - D05 的接触输入：真实步态控制器（core/scene/actorMotion.ts 的 ActorMotionController，renderers 读的就是它的 phase）
 *   的支撑相 + 它真实落下的脚印（emit 出来的 FootprintSample 就是落地位置：支撑脚在世界里不动）。
 *   只有玩家做 D05：小伙伴四只爪的 emit 样本只带左右（side），分不出前爪后爪，按爪的接地要等浏览器采集 lane 给真实锚点。
 *   小伙伴的控制器装的是游戏里 animalRig 装的同一份可达行程（reachablePetProfile）：脚步事件（footstep）的周期和生产一致。
 *
 * 本 lane 只有 Node：没有画面通道，captureFrame 返回 null，D12 按设计 BLOCKED。
 *
 * 坐标空间：root / trace / plannedTrace / 锚点全部是 world；D10 的合同单位是 world-units/s（地面速度：D10 把每帧的折线按
 * parameters.perspectiveYScale 还原成地面路程，再除以 state.moveTimeMs）。
 */
import type { Anchor, Facing } from '../core/types.js';
import { SceneAdapterBase, type FrameBody } from './contracts.js';
import {
  createMotionObserver,
  snapshotFromActorMotion,
  snapshotFromPetState,
  type MotionFrameOutput,
  type MotionObserver,
  type Obstacle,
} from '../probes/trajectory.js';
import { contactAnchors, GROUND_SURFACE, type FootObservation, type FootstepEvent } from '../probes/contact.js';
import { createStateTracker, type StateTracker } from '../probes/state.js';

// ---- 生产代码（只读；只用公开 API）----
import { buildNavGrid, type NavGrid, type Vec2 } from '../../../src/core/home/roomNav';
import { GARDEN, HOME_MIN_COL, HOME_TOTAL_COLS } from '../../../src/core/home/room';
import type { FurnitureDef, PetKind, PlacedFurniture } from '../../../src/core/types';
import { HOME_MAP_ID, buildHomeEntityRegistry } from '../../../src/core/scene/home/homeEntities';
import { buildEntityNavGrid, type EntityNavGrid } from '../../../src/core/scene/navigation/entityNav';
import type { EntityGeometryRegistry } from '../../../src/core/scene/entityRegistry';
import { PET_FOOTPRINT, PLAYER_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import type { ActorFootprint } from '../../../src/core/scene/navigation/collision';
import {
  PetFollower,
  PlayerWalker,
  type ActorMotion,
  type MotionCollisionContext,
  type WalkDispatchStatus,
} from '../../../src/core/scene/movement/actorMovement';
import { MoveSession } from '../../../src/core/scene/movement/movementIntent';
import { ActorMotionController, human, type ContactProfile } from '../../../src/core/scene/movement/actorMotion';
import { petLegReach, type PetLegRest } from '../../../src/core/scene/movement/animalSolver';
import { readPetRigTable } from './pet.js';
import {
  createAutoDoorDef,
  createAutoDoorState,
  doorLineX,
  doorPassable,
  pathCrossesDoor,
  routeThroughDoor,
  stepAutoDoor,
  waitsForDoor,
  type AutoDoorDef,
  type AutoDoorState,
  type DoorActor,
} from '../../../src/core/scene/interaction/autoDoor';
import { BANK_DIRECTED_GATES, BANK_MAP_ID, buildBankEntityRegistry, buildBankNavGrid } from '../../../src/core/scene/bank/bankSceneDef';
import { evaluateDirectedGate } from '../../../src/core/scene/mapRegistry';
import { loadContent } from '../../helpers';

export type Xy = { readonly x: number; readonly y: number };
export type Dir = Facing;

/**
 * 场景声明的速度合同（D10 要求 value / unit / source；basis 是本 adapter 的约定，记下合同值是哪种速度，检测器不读它）：
 * ground = 合同值是 2.5D 地面速度——框架 D10 对带 state.moveTimeMs 的样本按 parameters.perspectiveYScale 逐段 hypot(dx, dy / yScale)
 * 量路程（人形小跑 state.jogging 的帧按屏幕距离）；screen = 屏幕速度
 */
export interface SpeedContractSpec {
  readonly value: number;
  readonly unit: 'world-units/s';
  readonly source: string;
  /** ground = 合同值是地面速度（步行 / 小伙伴按 hypot(dx, dy / yScale) 量，人形小跑按屏幕距离）；screen = 屏幕速度 */
  readonly basis: 'ground' | 'screen';
}

/** 一条实际路径：场景（scenarios/doc57Traces.ts）把它放进 parameters.route */
export interface WorldTraceRoute {
  readonly id: string;
  /** home = 五区大宅（真实注册表 + 实体细格）；bank = 星光银行（公共地图） */
  readonly scene: 'home' | 'bank';
  readonly actor: 'player' | 'pet';
  /**
   * 走路的网格。entity = 实体细格（主角现行的网格，按 gridFor 选一级 / 二级）；
   * layout = 40 单位布局格（小伙伴的网格、M2 之前主角的网格——不知道校准过的餐桌左半边，撞餐桌的路要用它才撞得上）；
   * bank = buildBankNavGrid。
   */
  readonly grid: 'entity' | 'layout' | 'bank';
  readonly start: Xy;
  readonly target: Xy;
  /** 起步朝向 = 第一段的方向（场景设定站位朝向，和房间 setFacingDir 一样），这样 turn 事件只记真实的转向 */
  readonly facing: Dir;
  /** 关掉自动小跑（PlayerWalker.autoJog） */
  readonly autoJog?: boolean;
  /** false = 不接 MoveSession（41 号的用法：小跑全程 184、不减速） */
  readonly session?: boolean;
  /** 院子自动门：和房间一样 waitsForDoor → tick(0) 等门，stepAutoDoor 推门 */
  readonly door?: boolean;
  /** 路上摆家具：主角走到 triggerX 时把一件家具摆到剩下的路上（57 §4.4 setGrid 复核 → 下一帧重规划绕过去） */
  readonly furniture?: {
    readonly furnitureId: string;
    readonly instanceId: string;
    /** 布局格列 / 地板行、朝向（PlacedFurniture 的写法） */
    readonly x: number;
    readonly y: number;
    readonly rotation: number;
    readonly triggerX: number;
  };
  /** 被挡到放弃之后再派一程（恢复）：unreachable 之后空 idleFrames 帧，再走向 target */
  readonly recover?: { readonly target: Xy; readonly facing: Dir; readonly idleFrames: number };
  /** 小伙伴跟随：主人真实地走，PetFollower 真实地追 */
  readonly follow?: {
    readonly ownerStart: Xy;
    readonly ownerTarget: Xy;
    readonly ownerFacing: Dir;
    readonly petStart: Xy;
    readonly petFacing: Dir;
    /** PetFollower 的参数（和 scenes/bank.ts 一样的写法） */
    readonly speed: number;
    readonly distance: number;
    readonly settle: number;
    readonly petKind: 'cat' | 'dog' | 'duck' | 'rabbit';
  };
}

/** 计划折线：几何来自生产寻路，时间来自合同 */
interface Plan {
  readonly pts: Xy[];
  readonly tMs: number[];
}

interface Plant {
  x: number;
  y: number;
  /** 落地时所在的步态周期编号（周期回卷 +1）：支撑窗必须是当前周期里落的那一脚 */
  cycle: number;
}

const STILL_EPS = 1e-6;
/** 房间给步态控制器的 moving：这一帧真走过了路（RoomSimulation 的 playerMoved 同义） */

function samePoint(a: Xy, b: Xy): boolean {
  return Math.abs(a.x - b.x) <= 1e-9 && Math.abs(a.y - b.y) <= 1e-9;
}

/** 侧视腿的静止几何，按物种缓存：可达行程只按侧视的腿算（animalRig 也是），adapters/pet.ts 的 readPetRigTable 同一个读法 */
const SIDE_LEGS = new Map<PetKind, readonly PetLegRest[]>();
/** 每个物种 × 步态腿够得着的 profile：装进控制器的是同一个对象（animalRig 的 reachCache 同理），按 (species, run) 缓存 */
const REACHABLE_PROFILES = new Map<string, ContactProfile>();

/**
 * 游戏里宠物没有自己的 profile：animalRig.useReachableProfile 在第一帧 apply 时把 petLegReach 够得着的行程装进 state.profile
 * （03b8cb54），advance 从下一步起按它推进相位、落印——够不着的档位周期缩短、步频提高、地面速度不变。这里没有 rig，
 * 不装的话控制器按 物种表的原始行程跑，小伙伴路线的脚步就和生产对不上。
 */
function reachablePetProfile(kind: PetKind, run: boolean): ContactProfile {
  const key = `${kind}:${+run}`;
  const cached = REACHABLE_PROFILES.get(key);
  if (cached) return cached;
  let legs = SIDE_LEGS.get(kind);
  if (!legs) {
    legs = readPetRigTable(kind, 'right').paws.map((p) => ({ index: p.index, x: p.ox, y: p.oy, sx: p.sx, sy: p.sy, bone: p.bone, ankleOff: p.ankleOff }));
    SIDE_LEGS.set(kind, legs);
  }
  const profile = petLegReach(kind, run, legs).profile;
  REACHABLE_PROFILES.set(key, profile);
  return profile;
}

// 57 号固定碰撞轨迹夹具的独立合同是走路 0.78 透视、跑步 192u/s。
// 位移和触地输入同时显式采用此参数。正式角色的默认倍率由四向实景门禁另测。
const TRACE_PROJECTION = { perspective25d: true, runScale: { x:1, y:1 } } as const;

/** 2.5D 透视速度系数（biomechanics.ts 公布的椭圆度量，这里按文档公式独立算，不调生产函数）：横 1、竖 yScale、斜向插值 */
export function screenFactor(dx: number, dy: number, yScale: number): number {
  if (Math.abs(dy) < 1e-9) return 1;
  const len = Math.hypot(dx, dy);
  if (len < 1e-12) return 1;
  const ux = dx / len;
  const uy = dy / len;
  return 1 / Math.sqrt(ux * ux + (uy / yScale) * (uy / yScale));
}

/**
 * 57 号实际路径 adapter。scene 模式、只有 step（连续采样）；帧长由 case 的 parameters.frameSliceMs 给，
 * runner 每步先推进固定时钟再调 stepFrame，这里不碰时间。
 */
export class WorldTraceAdapter extends SceneAdapterBase {
  constructor() {
    super({
      id: 'doc57.worldTrace',
      version: '1.0.0',
      capabilities: {
        supportedKinds: ['human', 'animal'],
        supportedActions: ['walk', 'jog', 'follow'],
        supportedFacings: ['up', 'down', 'left', 'right'],
        supportedTimelines: ['path', 'transition', 'timed'],
        probes: ['anchors', 'trajectory', 'collision', 'contact', 'state'],
        modes: ['scene'],
      },
    });
  }

  // ---- 世界 ----
  private route!: WorldTraceRoute;
  private sliceMs = 16;
  /** runner 这一步实际推进的毫秒数（必须等于 case 声明的帧长） */
  private stepMs = 16;
  private contract!: SpeedContractSpec;
  private yScale = 1;
  private registry!: EntityGeometryRegistry;
  private mapId = '';
  private furnitureDefs: Map<string, FurnitureDef> | null = null;
  private coarse: NavGrid | null = null;
  private entityNav: EntityNavGrid | null = null;
  private baseGrid!: NavGrid;
  private footprint: ActorFootprint = PLAYER_FOOTPRINT;
  private collision!: MotionCollisionContext;
  private observer!: MotionObserver;

  // ---- 移动者 ----
  private walker: PlayerWalker | null = null;
  private owner: PlayerWalker | null = null;
  private pet: PetFollower | null = null;
  private dispatchStatus = '';

  // ---- 门 ----
  private door: AutoDoorDef | null = null;
  private doorState: AutoDoorState | null = null;
  private doorTracker: StateTracker | null = null;
  private holding = false;
  private holdStartedMs = 0;
  private holdTotalMs = 0;
  private doorOpened = false;
  private doorPassed = false;

  // ---- 计划 ----
  private plan: Plan | null = null;
  private planIndex = 0;
  private planRevision = 'none';
  private lastReplans = 0;
  private petPlanEnd: Xy | null = null;

  // ---- 步态 / 接触 ----
  private gait = new ActorMotionController();
  private plants = new Map<string, Plant>();
  /** 上一帧各脚撑地时所在的支撑窗周期 */
  private footWindow = new Map<string, number>();
  private cycle = 0;
  private prevPhase: number | null = null;
  private feet: FootObservation[] = [];
  private footsteps: FootstepEvent[] = [];
  private prevFacing: string | null = null;
  private prevSliding = false;

  // ---- 帧内状态 ----
  private frameEvents: string[] = [];
  private keyFrames = new Set<number>();
  private furniturePlaced = false;
  private recoverPhase: 'leg1' | 'idle' | 'leg2' | 'none' = 'none';
  private recoverIdleLeft = 0;
  private settled = false;

  // ------------------------------------------------------------------ setup / start

  protected setupCase(): void {
    const route = this.params.route as WorldTraceRoute | undefined;
    const slice = this.params.frameSliceMs as number | undefined;
    const contract = this.params.speedContract as SpeedContractSpec | undefined;
    const yScale = this.params.perspectiveYScale as number | undefined;
    if (!route || !route.id) throw new Error('doc57.worldTrace: parameters.route (WorldTraceRoute) is required');
    if (!Number.isFinite(slice) || slice === undefined || slice <= 0) throw new Error('doc57.worldTrace: parameters.frameSliceMs must be a positive number');
    if (!contract || !Number.isFinite(contract.value)) throw new Error('doc57.worldTrace: parameters.speedContract { value, unit, source } is required');
    // 透视系数、合同速度都只来自 case（场景声明的独立合同）；adapter 里不藏生产常量
    if (!Number.isFinite(yScale) || yScale === undefined || yScale <= 0 || yScale > 1) {
      throw new Error('doc57.worldTrace: parameters.perspectiveYScale (PERSPECTIVE_Y_SCALE) is required');
    }
    this.route = route;
    this.sliceMs = slice;
    this.contract = contract;
    this.yScale = yScale;

    if (route.scene === 'home') {
      const content = loadContent();
      this.furnitureDefs = content.furniture;
      this.mapId = HOME_MAP_ID;
      this.coarse = buildNavGrid(content.furniture, [], { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
      this.registry = buildHomeEntityRegistry({ defs: content.furniture, placed: [], extendedHome: true });
      this.entityNav = buildEntityNavGrid({ registry: this.registry, mapId: this.mapId, bounds: this.coarse, footprint: PLAYER_FOOTPRINT });
      this.baseGrid = route.grid === 'layout' ? this.coarse : this.entityNav.inflated;
    } else {
      this.mapId = BANK_MAP_ID;
      this.registry = buildBankEntityRegistry();
      this.baseGrid = buildBankNavGrid();
    }
    this.footprint = route.actor === 'pet' ? PET_FOOTPRINT : PLAYER_FOOTPRINT;
    this.collision = { registry: this.registry, mapId: this.mapId, footprint: this.footprint };
    const obstacles = (this.params.obstacles as readonly Obstacle[] | undefined) ?? [];
    const start = route.actor === 'pet' ? route.follow!.petStart : route.start;
    this.observer = createMotionObserver({ start, footprintRadius: this.footprint.radius, obstacles, stillEpsilon: STILL_EPS });
    if (route.door) {
      // 和 RoomSimulation 同一扇门：门线 x、门洞上下沿取 core/room.ts 的 GARDEN.door
      this.door = createAutoDoorDef({ id: 'garden_auto_door', ...GARDEN.door });
      this.doorState = createAutoDoorState();
      this.doorTracker = createStateTracker('door:closed');
    }
    this.gait = new ActorMotionController();
    this.plants = new Map();
    this.footWindow = new Map();
    this.cycle = 0;
    this.prevPhase = null;
    this.feet = [];
    this.footsteps = [];
    this.prevFacing = null;
    this.prevSliding = false;
    this.frameEvents = [];
    this.keyFrames = new Set();
    this.plan = null;
    this.planIndex = 0;
    this.planRevision = 'none';
    this.lastReplans = 0;
    this.petPlanEnd = null;
    this.holding = false;
    this.holdTotalMs = 0;
    this.doorOpened = false;
    this.doorPassed = false;
    this.furniturePlaced = false;
    this.recoverPhase = route.recover ? 'leg1' : 'none';
    this.recoverIdleLeft = 0;
    this.settled = false;
    this.dispatchStatus = '';
    this.note(
      `${route.scene}/${route.grid} 帧 ${slice}ms 身位 r=${this.footprint.radius} 合同 ${contract.value}${contract.unit}（${contract.basis}）`,
    );
  }

  protected startAction(actionId: string): void {
    const r = this.route;
    if (r.actor === 'pet') {
      this.startFollow(actionId);
      return;
    }
    this.walker = this.makeWalker(r.start, r.facing);
    this.dispatchStatus = this.dispatchWalk(this.walker, r.target);
  }

  /**
   * PlayerWalker：和房间 / 银行一样的接法——网格、MoveSession（固定时钟）、门禁（银行）、碰撞上下文。
   * own = false 是跟随路线里的主人：他真实地走，但他的回调不记进小伙伴（主体）的事件流。
   */
  private makeWalker(start: Xy, facing: Dir, own = true): PlayerWalker {
    const r = this.route;
    const session = r.session === false ? undefined : new MoveSession(() => this.nowMs);
    const gate = r.scene === 'bank' ? BANK_DIRECTED_GATES[0] : undefined;
    const walker = new PlayerWalker(start, {
      grid: this.baseGrid,
      session,
      autoJog: r.autoJog,
      gateCheck: gate
        ? (from, path) => {
            let prev = from;
            for (const next of path) {
              const res = evaluateDirectedGate(gate, prev, next, { actorKind: 'player' });
              if (!res.allowed) return res;
              prev = next;
            }
            return null;
          }
        : undefined,
      hooks: own
        ? {
            onUnreachable: () => {
              this.frameEvents.push('unreachable');
              if (this.recoverPhase === 'leg1') {
                this.recoverPhase = 'idle';
                this.recoverIdleLeft = this.route.recover!.idleFrames;
              }
            },
            onBlocked: () => this.frameEvents.push('gate_blocked'),
            onWalkStart: () => this.frameEvents.push('walk_start'),
          }
        : {},
    });
    walker.setCollisionContext(this.collision);
    walker.setFacingDir(facing);
    return walker;
  }

  /** 分派一程（房间的 dispatchPlayerWalk：按起点 / 终点选细格层级 → setGrid → moveTo），计划 = 路径 + 合同时间轴 */
  private dispatchWalk(walker: PlayerWalker, target: Xy): WalkDispatchStatus {
    const grid = this.entityNav && this.route.grid === 'entity' ? this.entityNav.gridFor(walker.pos, target) : this.baseGrid;
    walker.setGrid(grid);
    const status = walker.moveTo(target, {
      onArrive: () => this.frameEvents.push('arrive'),
      onCancel: () => this.frameEvents.push('cancel'),
    });
    this.setPlan(walker.pos, walker.motion.path, walker.motion.jogging, this.nowMs, 'dispatch');
    this.note(`dispatch → ${status}，计划 ${this.plan!.pts.length} 点 ${this.plan!.tMs[this.plan!.tMs.length - 1].toFixed(1)}ms`);
    return status;
  }

  /** 小伙伴跟随：主人是一个真实的 PlayerWalker（走 200 单位），小伙伴是真实的 PetFollower（scenes/bank.ts 的参数） */
  private startFollow(actionId: string): void {
    const f = this.route.follow!;
    this.owner = this.makeWalker(f.ownerStart, f.ownerFacing, false);
    this.pet = new PetFollower(f.petStart, { grid: this.baseGrid, distance: f.distance, speed: f.speed, settle: f.settle });
    this.pet.setCollisionContext(this.collision);
    this.pet.setPose(f.petStart.x, f.petStart.y, f.petFacing);
    this.owner.moveTo(f.ownerTarget, { onArrive: () => this.note('主人到达') });
    this.dispatchStatus = 'walking';
    void actionId;
  }

  // ------------------------------------------------------------------ 计划

  /** 计划折线的时间轴：每段按自己的方向折算屏幕速度（合同地面速度 × 透视系数；人形小跑不折算） */
  private setPlan(from: Xy, path: readonly Vec2[], jogging: boolean, t0: number, revision: string): void {
    const pts: Xy[] = [{ x: from.x, y: from.y }];
    for (const p of path) {
      const last = pts[pts.length - 1];
      if (!samePoint(last, p)) pts.push({ x: p.x, y: p.y });
    }
    const tMs: number[] = [t0];
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1];
      const b = pts[i];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const screenSpeed = this.contract.value * (jogging ? 1 : screenFactor(dx, dy, this.yScale));
      tMs.push(tMs[i - 1] + (Math.hypot(dx, dy) / screenSpeed) * 1000);
    }
    this.plan = { pts, tMs };
    this.planIndex += 1;
    this.planRevision = revision;
    if (revision !== 'dispatch') this.note(`计划重排（${revision}）第 ${this.nextFrame} 帧：${pts.length} 点`);
  }

  /** 重规划那一帧：帧首位置 → 这一帧走到的路径点 → 剩余路径，时间从帧首算 */
  private setPlanFromTrace(prev: Xy, m: ActorMotion, jogging: boolean, t0: number, revision: string): void {
    const path: Vec2[] = [];
    for (const wp of m.trace ?? []) path.push({ x: wp.x, y: wp.y });
    for (const wp of m.path) path.push({ x: wp.x, y: wp.y });
    this.setPlan(prev, path, jogging, t0, revision);
  }

  // ------------------------------------------------------------------ step

  protected stepFrame(dtMs: number): void {
    if (Math.abs(dtMs - this.sliceMs) > 1e-9) {
      throw new Error(`doc57.worldTrace: runner stepped ${dtMs}ms but the case declares frameSliceMs ${this.sliceMs} (pass RunCaseOptions.stepDtMs = frameSliceMs)`);
    }
    this.stepMs = dtMs;
    const now = this.nowMs;
    const t0 = now - dtMs;
    if (this.pet && this.owner) {
      this.stepFollow(dtMs, t0);
      return;
    }
    const w = this.walker!;
    const m = w.motion;
    const prev = { x: m.x, y: m.y };

    // 1) 帧首决定：摆家具（57 §4.4：复核出剩余路线不通 → 下一帧先重规划再走）、恢复的第二程
    if (this.route.furniture && !this.furniturePlaced && prev.x >= this.route.furniture.triggerX) this.placeFurniture(w);
    if (this.recoverPhase === 'idle') {
      if (this.recoverIdleLeft > 0) this.recoverIdleLeft -= 1;
      else {
        this.recoverPhase = 'leg2';
        w.setFacingDir(this.route.recover!.facing);
        this.dispatchStatus = this.dispatchWalk(w, this.route.recover!.target);
      }
    }

    // 2) 门前等待：门还没开够、剩下的路要穿门、人已在门前 → 这一帧不给主角时间（房间：tick(0)）
    let hold = false;
    if (this.door && this.doorState) {
      hold = waitsForDoor(this.door, this.doorState, prev, m.path);
      if (hold && !this.holding) {
        this.holding = true;
        this.holdStartedMs = t0;
        this.frameEvents.push('door_wait');
        // 等门期间计划就是「停在等待点」
        this.plan = { pts: [prev], tMs: [t0] };
        this.planIndex += 1;
        this.planRevision = 'door_hold';
      }
    }

    // 3) 推进主角
    w.tick(hold ? 0 : dtMs, TRACE_PROJECTION);
    if (this.door && this.doorState) {
      // 房间在主角之后推门（roomSimulation.tick：player.tick → stepDoor）
      this.doorState = stepAutoDoor(this.doorState, this.door, this.doorActors(), dtMs);
      const passable = doorPassable(this.doorState, this.door);
      if (passable && !this.doorOpened) {
        this.doorOpened = true;
        this.frameEvents.push('door_open');
      }
      if (!hold && this.holding) {
        // 门开够了：按剩余路径从这一帧的帧首重新计时
        this.holding = false;
        this.holdTotalMs = t0 - this.holdStartedMs;
        this.setPlan(prev, m.path, m.jogging, t0, 'door_resume');
        this.note(`门前等了 ${this.holdTotalMs}ms`);
      }
      if (!this.doorPassed && pathCrossesDoor(this.door, prev, m)) {
        this.doorPassed = true;
        this.frameEvents.push('door_pass');
      }
      for (const e of this.doorTracker!.observe(this.nextFrame, now, `door:${this.doorState.phase}`, [])) this.frameEvents.push(e);
    }

    // 4) 生产重规划（撞上实体去抖重规划 / setGrid 复核）：按新路径从帧首重新计时
    if (w.replans !== this.lastReplans) {
      this.lastReplans = w.replans;
      this.setPlanFromTrace(prev, m, m.jogging, t0, 'replan');
    }

    // 5) 步态：真实步态控制器按这一帧真实走过的路推进相位、落印
    this.stepGait(m.x, m.y, m.trace ?? [], (m.frameTravel?.screen ?? 0) > 0.1, w.gait, 'human_shoe', this.route.scene === 'home' ? 'home_wood' : 'indoor_tile');
  }

  private placeFurniture(w: PlayerWalker): void {
    const f = this.route.furniture!;
    const defs = this.furnitureDefs!;
    if (!defs.has(f.furnitureId)) throw new Error(`doc57.worldTrace: furniture "${f.furnitureId}" is not in content`);
    const placed: PlacedFurniture = { instanceId: f.instanceId, furnitureId: f.furnitureId, x: f.x, y: f.y, rotation: f.rotation, z: 0, state: {}, placedAt: 1 };
    // 和 syncRoom 一样重建注册表（同一个 registry 对象：碰撞上下文立刻看得到）和细格，再 setGrid
    buildHomeEntityRegistry({ defs, placed: [placed], extendedHome: true, registry: this.registry });
    const nav2 = buildEntityNavGrid({ registry: this.registry, mapId: this.mapId, bounds: this.coarse!, footprint: this.footprint });
    w.setGrid(nav2.inflated);
    this.furniturePlaced = true;
    this.frameEvents.push('furniture_placed');
    this.note(`第 ${this.nextFrame} 帧摆家具 ${f.instanceId}（布局格 ${f.x},${f.y}）`);
  }

  /** 门要为谁开：和房间 doorActors 同一个写法——朝门走的主角按真实站位和剩余路线 */
  private doorActors(): DoorActor[] {
    const w = this.walker!;
    const d = this.door!;
    const m = w.motion;
    const heading: -1 | 0 | 1 = m.path.length && routeThroughDoor(d, { x: m.x, y: m.y }, m.path) ? (m.x < doorLineX(d, m.y) ? 1 : -1) : 0;
    // 门只拿速度算提前量（lead × 速度 / 100）：用 case 的合同值，不在 adapter 里写生产常量
    return [{ x: m.x, y: m.y, heading, speed: this.contract.value }];
  }

  private stepFollow(dtMs: number, t0: number): void {
    const owner = this.owner!;
    const pet = this.pet!;
    const f = this.route.follow!;
    const prev = { x: pet.motion.x, y: pet.motion.y };
    owner.tick(dtMs, TRACE_PROJECTION);
    pet.tick(dtMs, owner.pos, owner.facing);
    const goal = { x: owner.pos.x - owner.facing * f.distance, y: owner.pos.y + 10 };
    // 这一帧实际在走的路线 = 帧首位置 → 走到的路径点 → 剩余路径；它的终点就是当前计划的跟随点（走完的那一帧 path 已空，终点在 trace 里）
    const walked = [...(pet.motion.trace ?? []), ...pet.motion.path];
    const planEnd = walked.length ? walked[walked.length - 1] : null;
    if (planEnd && (!this.petPlanEnd || !samePoint(this.petPlanEnd, planEnd))) {
      // 小伙伴换了目标（每 200ms 的重规划）：按新路径从帧首重新计时
      this.petPlanEnd = { x: planEnd.x, y: planEnd.y };
      this.setPlanFromTrace(prev, pet.motion, false, t0, 'replan');
    }
    if (!this.settled && !owner.walking && pet.motion.path.length === 0 && Math.hypot(goal.x - pet.motion.x, goal.y - pet.motion.y) <= f.settle) {
      this.settled = true;
      this.frameEvents.push('follow_settle');
    }
    this.stepGait(pet.motion.x, pet.motion.y, pet.motion.trace ?? [], (pet.motion.frameTravel?.screen ?? 0) > 0.1, 'walk', f.petKind, 'indoor_tile');
  }

  /**
   * 真实步态控制器（ActorMotionController.advance）：和 FootprintLayer.track 同一个调用形态（perspective25d、只在走动时落印）。
   * 人物的两只脚：side +1 = foot_a（周期 .5 落地）、−1 = foot_b（周期 0 落地）；某只脚在支撑相（q < stance）且当前周期里
   * 真的落下过（emit 的样本就是落地位置）才算撑地——支撑脚在世界里不动，位置一直是落地点。
   * 宠物：没有 rig 替控制器装可达行程，这里在 advance 之前装游戏里同一份（reachablePetProfile），小伙伴的步态才和生产一致。
   */
  private stepGait(x: number, y: number, trace: readonly Vec2[], moving: boolean, gait: 'walk' | 'run' | 'skip', kind: 'human_shoe' | 'cat' | 'dog' | 'duck' | 'rabbit', surface: 'home_wood' | 'indoor_tile'): void {
    const now = this.nowMs;
    const prints: Array<{ x: number; y: number; side: 1 | -1; footId?: string }> = [];
    const st = this.gait.state;
    if (kind !== 'human_shoe') st.profile = reachablePetProfile(kind, gait === 'run');
    this.gait.advance(
      { key: this.route.actor, x, y, kind, moving, surface, visible: true, gait, trace, ...TRACE_PROJECTION },
      now,
      moving ? (sample) => {
        prints.push({ x: sample.x, y: sample.y, side: sample.side, ...(kind === 'human_shoe' ? { footId: sample.side === 1 ? 'foot_a' : 'foot_b' } : {}) });
      } : undefined,
    );
    if (this.prevPhase !== null && st.phase < this.prevPhase) this.cycle += 1;
    this.prevPhase = st.phase;
    for (const p of prints) {
      if (p.footId) this.plants.set(p.footId, { x: p.x, y: p.y, cycle: this.cycle });
    }
    this.footsteps = prints.map((p) => ({ x: p.x, y: p.y, side: p.side, ...(p.footId ? { footId: p.footId } : {}) }));
    if (kind !== 'human_shoe') {
      this.feet = [];
      return;
    }
    const profile = st.profile ?? human(st.kind, st.spec);
    const feet: FootObservation[] = [];
    for (const foot of profile.feet) {
      const footId = foot.side === 1 ? 'foot_a' : 'foot_b';
      const q = (st.phase - foot.at + 1) % 1;
      const windowCycle = st.phase >= foot.at ? this.cycle : this.cycle - 1;
      const plant = this.plants.get(footId);
      const lastWindow = this.footWindow.get(footId);
      // 上一帧也在撑地、但支撑窗换了一个周期 = 两帧之间整段抬脚摆动都过去了（粗帧下小跑 140ms 的支撑相比 250ms 的帧短）：
      // 这一帧按「不撑地」报，让接触窗在这里断开，下一帧从新的落地点开新窗；不然两次落地会被当成一只脚滑了一大步
      const swungBetween = lastWindow !== undefined && lastWindow !== windowCycle;
      const inContact = q < foot.stance && plant !== undefined && plant.cycle === windowCycle && !swungBetween;
      if (inContact) this.footWindow.set(footId, windowCycle);
      else this.footWindow.delete(footId);
      feet.push({ id: footId, x: plant?.x ?? x, y: plant?.y ?? y, inContact });
    }
    this.feet = feet;
  }

  // ------------------------------------------------------------------ observe

  protected observeFrame(): FrameBody {
    const now = this.nowMs;
    const frame = this.nextFrame;
    const observed: string[] = [];
    let out: MotionFrameOutput;
    if (this.pet && this.owner) {
      const pm = this.pet.motion;
      // 观察到的转向（停下后面向主人也算）；小伙伴这一程没有实体滑移
      if (this.prevFacing !== null && this.prevFacing !== pm.facingDir) observed.push('turn');
      this.prevFacing = pm.facingDir;
      out = this.observer.observe({
        frame,
        tMs: now,
        dtMs: this.stepMs,
        // PetFollower 的 ActorMotion 也带 frameTravel（stepActorMotion 写的）：带上它，moving / moveTimeMs 才是生产值，不按帧长退化
        current: { ...snapshotFromPetState({ x: pm.x, y: pm.y, facingDir: pm.facingDir, path: pm.path, trace: pm.trace ?? [], lift: 0 }), ...(pm.frameTravel ? { travel: pm.frameTravel } : {}) },
        surface: GROUND_SURFACE,
        footsteps: this.footsteps,
        events: [...observed, ...this.frameEvents],
      });
    } else {
      const m = this.walker!.motion;
      const travel = m.frameTravel;
      // 观察到的转向与滑移：被实体挡下的同时仍在切向滑移 = slide（只在开始滑移那一帧记一次）
      if (this.prevFacing !== null && this.prevFacing !== m.facingDir) observed.push('turn');
      const sliding = travel?.blocked === true && travel.screen > STILL_EPS;
      if (sliding && !this.prevSliding) observed.push('slide');
      this.prevSliding = sliding;
      this.prevFacing = m.facingDir;
      out = this.observer.observe({
        frame,
        tMs: now,
        dtMs: this.stepMs,
        current: snapshotFromActorMotion(m),
        feet: this.feet,
        footsteps: this.footsteps,
        surface: GROUND_SURFACE,
        replanCount: this.walker!.replans,
        events: [...observed, ...this.frameEvents],
      });
    }
    const subjectId = this.pet ? 'pet' : 'player';
    const anchors: Anchor[] = [...contactAnchors(out.contact, this.feet, subjectId, '')];
    const owner = this.owner;
    if (owner) {
      anchors.push({ id: 'owner', p: { x: owner.pos.x, y: owner.pos.y, space: 'world' }, ownerId: 'owner', visible: true });
    }
    for (const e of out.events) {
      if (!e.startsWith('plant:') && !e.startsWith('lift:') && !e.startsWith('lost:') && !e.startsWith('footstep')) this.keyFrames.add(frame);
    }
    if (frame === 0) this.keyFrames.add(0);
    const w = this.walker;
    const m = this.pet ? this.pet.motion : w!.motion;
    const state: Record<string, unknown> = {
      ...out.state,
      plannedTraceTMs: this.plan ? [...this.plan.tMs] : [],
      groundedFeet: [...out.contact.supportFootIds],
      jogging: m.jogging,
      gait: this.pet ? 'walk' : w!.gait,
      walkPhase: m.walkPhase,
      distanceWalked: m.distanceWalked,
      replans: w ? w.replans : 0,
      keyFrames: [...this.keyFrames].sort((a, b) => a - b),
      planIndex: this.planIndex,
      planRevision: this.planRevision,
      dispatchStatus: this.dispatchStatus,
      sliceMs: this.sliceMs,
      holding: this.holding,
      holdTotalMs: this.holdTotalMs,
      ...(this.door && this.doorState ? { door: { phase: this.doorState.phase, openness: this.doorState.openness } } : {}),
      ...(owner
        ? { owner: { x: owner.pos.x, y: owner.pos.y, facing: owner.facingDir, walking: owner.walking, jogging: owner.jogging } }
        : {}),
      ...(this.recoverPhase !== 'none' ? { recoverPhase: this.recoverPhase } : {}),
      furniturePlaced: this.furniturePlaced,
    };
    this.frameEvents = [];
    const body: FrameBody = {
      root: out.root,
      trace: out.trace,
      anchors,
      state,
      // 探针事件 + 这一帧 adapter 记下的业务事件（arrive / unreachable / 门……），一次写全，不重复
      events: [...out.events],
    };
    if (this.plan) {
      body.plannedTrace = this.plan.pts.map((p) => ({ x: p.x, y: p.y, space: 'world' as const }));
    }
    return body;
  }

  protected override resetCase(): void {
    this.walker?.cancel('scene');
    this.owner?.cancel('scene');
  }

  protected override disposeCase(): void {
    this.walker = null;
    this.owner = null;
    this.pet = null;
    this.observer = undefined!;
    this.registry = undefined!;
    this.entityNav = null;
    this.coarse = null;
    this.door = null;
    this.doorState = null;
    this.doorTracker = null;
  }
}
