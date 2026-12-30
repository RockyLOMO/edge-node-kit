/**
 * 星光超市 60fps 实景模拟驱动器（Doc 38 M6 + 41 号公共底层接入）。
 *
 * - 主角移动交给公共 PlayerWalker（与小屋同一套速度 / 步态 / 到达与取消），这里只提供超市的
 *   有向门禁规则、目的地圈与不可达提示，不再手写逐帧位移；
 * - 宠物交给公共 PetFollower（真实寻路，仓库 / 卫生间门外等待）；
 * - 职员与顾客通过会话级居民时间线投影：按班表工作、巡场和休息，服务时只占用当前参与者；
 * - 自动门在人物移动前按同一帧的脚点、预约和净空更新；
 * - 营业时间跟随统一营业表（08:00–21:00）：打烊后不再进新客，室内灯转暗，已在店里的人照常结账离场。
 */
import type { Content } from '../../core/content';
import type { HumanPresetLook } from '../../core/actor/humanLooks';
import type { MarketStationDef } from '../../core/scene/supermarket/marketCatalog';
import type { FacingDir } from '../../core/types';
import type { Vec2 } from '../../core/home/roomNav';
import { chosenGateMask, clampFloorPoint, isPixelWalkable, type NavGrid, type NavMask } from '../../core/home/roomNav';
import { ACTOR_WALK_SPEED, ACTOR_JOG_SPEED, buildApproachCandidates } from '../../core/scene/navigation/spatialAnchors';
import { PetFollower, PlayerWalker, type MotionCollisionContext, type WalkDispatchStatus } from '../../core/scene/movement/actorMovement';
import { PET_FOOTPRINT, PLAYER_FOOTPRINT, PUSHING_PLAYER_FOOTPRINT, pushedBodyPoint } from '../../core/scene/movement/actorFootprints';
import { canOccupy, isSegmentClear, type ActorFootprint } from '../../core/scene/navigation/collision';
import type { MoveAction } from '../../core/scene/movement/gaitCompat';
import type { GaitKind } from '../../core/scene/movement/gait';
import { GroundTapRecognizer, moveSession, type GroundTap } from '../../core/scene/movement/movementIntent';
import {
  MARKET_ANCHORS,
  MARKET_DIRECTED_GATES,
  MARKET_MAP_ID,
  MARKET_WORLD_H,
  MARKET_WORLD_W,
  buildMarketEntityNav,
  buildMarketNavGrid,
  marketEntityBuild,
} from '../../core/scene/supermarket/marketCatalog';
import { evaluateDirectedGate, gateCrossDirection, judgeDirectedGate, type GateCheckResult } from '../../core/scene/mapRegistry';
import { createAutoDoorDef, doorLineX, doorLocalFrame, isInsideDoorway } from '../../core/scene/interaction/autoDoor';
import { doorDefForActor } from '../../core/scene/interaction/dynamicDoors';
import { MARKET_STAFF, MARKET_STAFF_IDS } from '../../core/scene/actor/npcSchedules';
import { MARKET_CUSTOMER_STOPS } from '../../core/service/venues/supermarket';
import { localDaySeconds, worldClock } from '../../core/scene/clock/worldClock';
import { isShopOpenAt } from '../../../../shared/clock/worldSchedule';
import type { SceneRuntime } from '../../ui/scene/sceneRuntime';
import { SceneRenderer } from '../../ui/scene/rendering/sceneRenderer';
import type { CollisionDebugLayer } from '../../ui/scene/navigation/collisionDebug';
import { FootprintLayer } from '../../ui/scene/movement/footprintLayer';
import { groundTap } from '../../ui/scene/interaction/groundTap';
import { speakGait } from '../../ui/scene/movement/movementFeedback';
import { createDestRing, spawnTapRipple } from '../../ui/scene/interaction/tapFeedback';
import { humanFootprintKindOf } from '../../core/scene/movement/footsteps';
import { SceneNpcLayer, type NpcView } from '../../ui/scene/actor/npcProjection';
import {
  actorSubparts, updateHumanArt,
  createHumanActorNode,
  createPetActorNode,
  humanActorArtKey,
  type HumanActorArt,
  type PetActorArt,
  type WorldActorNode,
} from '../../ui/scene/actor/worldActorNode';
import { worldNpcs, registerVenueNpcCollision, unregisterVenueNpcCollision, type LeaseHandle, type LeaseResult, type ParticipantResult } from '../../ui/scene/actor/worldNpcs';
import type { GeometryDef, ResolvedCollider } from '../../core/scene/navigation/entityGeometry';
import type { EntityGeometryRegistry } from '../../core/scene/entityRegistry';
import type { EntityNavGrid } from '../../core/scene/navigation/entityNav';
import { HOME_INDOOR_PROFILE } from '../../core/scene/actor/indoorActorProfile';
import { indoorStallFallback, stepIndoorHandHold } from '../../core/scene/movement/indoorMotion';
import { bindPetCompanionView } from '../../ui/scene/actor/petCompanionView';
import { motionOn } from '../../ui/feedback';
import { MARKET_EXTENTS, MARKET_CART_FORWARD_REACH, MARKET_CART_PARKED_RECT, MARKET_GATE_OPENINGS, MARKET_NPC_STANDS, MARKET_PLAYER_CART_TAIL, MARKET_TROLLEY_PARKED_RECT, marketRoomsAt, MARKET_RESTROOMS, restroomForGate, restroomGenderAt } from '../../core/scene/supermarket/marketLayout';
import { MarketDoors, type MarketAutoDoorId, type MarketDoorActor } from '../../core/scene/supermarket/marketDoors';
import { rackSlotWorldGround, type CartDockId } from '../../core/scene/supermarket/marketCartSlots';
import { renderCartProductsSVG, type CartProductArt } from '../../renderers/objects/shoppingCart';
import { cartCargoOffsets } from '../../renderers/actor/character';
import { PARKED_CART_CARGO } from '../../renderers/fixtures/marketFixtures';

const PARKED_VEHICLES = [
  { station: 'warehouse_trolley', id: 'market:parked:trolley', assetId: 'market.fixture.warehouse_trolley', rect: MARKET_TROLLEY_PARKED_RECT },
  { station: 'cart_parking', id: 'market:parked:cart', assetId: 'market.fixture.cart_parking', rect: MARKET_CART_PARKED_RECT },
] as const;

function parkedVehicleDef({ id, assetId, rect }: (typeof PARKED_VEHICLES)[number]): GeometryDef {
  const shape = { kind: 'rect', cx: 0, cy: -rect.height / 2, w: rect.width, h: rect.height } as const;
  return {
    defId: id, assetId, origin: 'ground-anchor', depthOffset: 0,
    colliders: [{ id: 'body', mode: 'solid', shape, group: 'fixture', blocks: ['player', 'pet', 'npc'] }],
    placement: [shape], anchors: [],
  };
}

/**
 * 沿用历史的场景钩子，端到端用例与点击分发继续用这些 data-* 找到职员。
 * 只是渲染属性：人员资格（谁能当职员）由 worldNpcs 里超市登记的 owner 数据判（59 号 §4.1），不再以这张表为准。
 */
const STAFF_ATTR: Readonly<Record<string, Readonly<Record<string, string>>>> = Object.fromEntries(
  Object.values(MARKET_STAFF).map(({ id, tag }) => [id, { 'data-market-npc': tag }]),
);
/** 营业 / 光照状态的检查频率 */
const LIGHT_CHECK_MS = 1000;
/** 留岗的职员被路人挤开后，等多久再送她回岗位（让路的那一下不算被挤开） */
const STAFF_RETURN_DELAY_MS = 600;

export type ArrivalFacingMode = 'keep_last' | 'look_at' | 'fixed';

export interface MarketGatePolicyProvider {
  role: () => 'customer' | 'employee';
  /** 这位顾客借了车（出口放行规则 gateContext 看它）：车停在餐饮停车位时也算借了车 */
  hasCart: () => boolean;
  /**
   * 此刻是不是推着车走（决定主角的动作 cart 与组合身位）：59 号超市场景的车可以停在餐饮停车位——停着的时候人空手走。
   * 省略（旧调用方）= 推没推车就看 hasCart。
   */
  pushingCart?: () => boolean;
  /** 57 号：员工推着补货车（和购物车一样固定双手、组合身位）；没给的调用方按没推车算 */
  hasRestockTrolley?: () => boolean;
  hasValidExitPermit: () => boolean;
  hasUnpaidItems: () => boolean;
}

export interface MarketSimCallbacks {
  onFrame?: () => void;
  onUnreachable?: (pt: Vec2) => void;
  onGateBlocked?: (res: GateCheckResult) => void;
  onPetWaitingAtDoor?: (where: 'warehouse' | 'restroom' | 'staff') => void;
  onWorkCustomerArrived?: () => void;
  onWorkCustomerExited?: () => void;
  onWorkCustomerLost?: (npcId: string) => void;
  /** 被叫回岗位的职员真的走到了岗位（之后才开始服务） */
  onStaffAtPost?: (npcId: string, postAnchor: string) => void;
  onStaffComing?: (npcId: string) => void;
  onStaffUnavailable?: (npcId: string) => void;
  /** 借调被拒绝（锚点不存在 / 无权 / 走不到）：状态没有变化 */
  onLeaseRejected?: (npcId: string, result: LeaseResult | ParticipantResult) => void;
  /** 营业状态变化（开门 / 打烊） */
  onOpenStateChanged?: (open: boolean) => void;
}

export interface MarketActorPose {
  readonly x: number;
  readonly y: number;
  readonly facing: 1 | -1;
  readonly facingDir: FacingDir;
}

export interface MarketSimulationOptions {
  readonly runtime: SceneRuntime;
  readonly content: Content;
  readonly cb?: MarketSimCallbacks;
  readonly gateProvider?: MarketGatePolicyProvider;
  readonly arrival?: { point: Vec2; petPoint: Vec2; facing?: FacingDir };
  /** 主角初始外观（之后由场景按制服 / 道具 / 装备调用 setPlayerLook） */
  readonly playerArt: HumanActorArt;
  readonly pet: PetActorArt | null;
  readonly resolveResidentLook?: (npcId: string, nowMs: number) => HumanPresetLook | null;
  readonly onNpcTap?: (id: string, view: NpcView) => void;
  readonly keepStaffAtPost?: (id: string) => boolean;
  /** 宠物伙伴行为随机源（默认 Math.random；测试注入固定种子 PRNG 消除 observe 随机抖动导致的偶发失败） */
  readonly random?: () => number;
}

type TrackedNode = WorldActorNode & { appearanceKey: string };

export class MarketSimulation {
  /** 布局粗格（40 单位）：地板外框；主角 / 宠物寻路用的是按注册表派生的细格 playerNav（57 号 M2-1） */
  readonly nav: NavGrid = buildMarketNavGrid();
  readonly renderer: SceneRenderer;
  private readonly geometry: SceneRuntime['geometry'];
  private readonly parkedVehicles = new Set<string>();
  private readonly marketGeometry: EntityGeometryRegistry;
  private routeColliders: readonly ResolvedCollider[];
  private playerNav: EntityNavGrid;
  /** 主角 / 宠物当前的寻路网格（playerNav.inflated：按身位膨胀的那一级） */
  private navGrid: NavGrid;
  private readonly walker: PlayerWalker;
  private playerCollision: MotionCollisionContext;
  private petNav: EntityNavGrid;
  private handTarget: Vec2 | null = null;
  readonly doors = new MarketDoors();
  private readonly playerCrossedGates = new Set<string>();
  private readonly pet: PetFollower;
  private readonly npcLayer: SceneNpcLayer;
  private readonly playerNode: TrackedNode;
  private readonly petNode: TrackedNode | null;
  private readonly updatePetView?: () => void;
  private handMoving = false;
  private waitingForDoor = false;
  private lastGestureGate: string | undefined;
  private playerLook: HumanActorArt;
  private cargoOffsets?: ReturnType<typeof cartCargoOffsets>;
  private playerArtKey: string;
  private seatVisual: { x: number; y: number; sortY: number; facing: FacingDir } | null = null;
  private externalWalkStandUp: (() => void) | null = null;
  private svgEl: SVGSVGElement | null = null;
  private destRingEl: SVGGElement | null = null;
  /** 47 号 §6：公共脚印层（挂在场景 SVG 的 ground-fx 子层上，人物之下） */
  private footprints: FootprintLayer | null = null;
  private debugLayer: CollisionDebugLayer | null = null;
  /** 57 号 §7 细格缓存记的几何版本：onCommit 时版本变了才重建（没变零开销） */
  private navRevision: number;
  private unsubCommit: (() => void) | null = null;
  private paused = false;
  private unsubRenderer: (() => void) | null = null;
  private unsubTick: (() => void) | null = null;
  private workCustomer: { npcId: string; labelEn: string; labelZh: string; arrived: boolean; leaving: boolean; handle: LeaseHandle } | null = null;
  /**
   * 正走在离场路上的工单顾客的租约（npcId → 那一笔的 serial）。她走出画面后 workCustomer 记录就清了，可租约要到走出出口才结束：
   * 紧接着的新一张单又是她时，申请幂等拿回的还是这一笔——得认出来让她折回排队位（50–60 集成验收 2026-12-16 修）。
   * 租约结束（或被续成别的）才清。
   */
  private readonly leavingLeases = new Map<string, number>();
  private petWaiting: 'warehouse' | 'restroom' | 'staff' | null = null;
  private openState: boolean | null = null;
  /** 玩家叫回岗位的职员 → 岗位锚点、句柄与「到岗已通知」 */
  private readonly summons = new Map<string, { post: string; ageMs: number; postMs?: number; comingHint: boolean; handle: LeaseHandle }>();
  private lightAt = 0;
  /** 49 号 §3：点地面的双击识别（拖镜头、多指、分区导航时由场景 clearGroundTaps） */
  private readonly groundTaps = new GroundTapRecognizer();
  /** 57 号 C13：主角此刻的动作（free / cart / trolley），决定步态约束和身位；只在变化时写 walker */
  private cartAction: MoveAction = 'free';
  private cartProducts: readonly CartProductArt[] = [];

  constructor(private readonly opts: MarketSimulationOptions) {
    const { arrival, content, gateProvider } = opts;
    // 57 号 M3 / R1 / M2-1：清单（北墙 + 24 个站台 + 28 个在架商品）整批登记进 SceneRuntime.geometry（卸载随运行时清空），
    // 寻路用按身位膨胀、从注册表派生的细格
    this.geometry = opts.runtime.geometry;
    const manifest = marketEntityBuild();
    for (const def of manifest.defs) this.geometry.registerDefinition(def);
    for (const vehicle of PARKED_VEHICLES) this.geometry.registerDefinition(parkedVehicleDef(vehicle));
    this.geometry.registerEntities(manifest.instances);
    this.marketGeometry = this.geometry.registry;
    this.doors.bindRegistry(this.marketGeometry);
    this.routeColliders = this.marketGeometry.queryMapColliders(MARKET_MAP_ID, undefined, { includeDynamicObstacles: false });
    this.playerNav = buildMarketEntityNav(this.marketGeometry);
    this.navGrid = this.playerNav.inflated;
    this.petNav = buildMarketEntityNav(this.marketGeometry, PET_FOOTPRINT);
    this.navRevision = this.playerNav.geometryRevision;
    // 57-B / 59 号 Lane F2（57 号 R2 / §4.5 的 NPC 侧）：居民的实体碰撞上下文（在 worldNpcs.prewarm 之前登记）——
    // 经 worldNpcs 的场所入口登记，这张地图上按时间线走的居民也会进注册表的动态层（玩家 / 宠物 / 走实际位置的人把他们当硬碰撞体）
    registerVenueNpcCollision(MARKET_MAP_ID, this.marketGeometry, this.navGrid);
    this.walker = new PlayerWalker(this.nearestWalkable(arrival?.point ?? MARKET_ANCHORS.playerSpawn), {
      grid: this.navGrid,
      gateCheck: (from, path) => this.checkPathGates(from, path, true),
      segmentAllowed: (from, to) => !this.checkPathGates(from, [to]) &&
        (this.cartAction === 'free' || isSegmentClear(from, to, this.playerFootprint, this.routeColliders)),
      session: moveSession,
      // 固定站位让路只接线：把玩家的让路请求转给公共 PetFollower（它只接手自己确实占住目标的情况），具体判定与移动全在共享移动层
      actorYield: (req) => {
        if (!req) {
          this.pet.releaseYield();
          worldNpcs.releaseMarketActorYield();
          return false;
        }
        const petYielded = this.pet.requestYield(req);
        const npcYielded = worldNpcs.requestMarketActorYield(req);
        return petYielded || npcYielded;
      },
      hooks: {
        onUnreachable: (pt) => opts.cb?.onUnreachable?.(pt),
        onBlocked: (gate) => opts.cb?.onGateBlocked?.(gate),
        onWalkStart: () => this.syncDestRing(),
        // 49 号 §3：双击升级为跑，目的地荡开双波纹
        onRunStart: (dest) => spawnTapRipple(this.renderer, dest, (ms, fn) => void opts.runtime.scope.after(ms, fn), true),
        onWalkEnd: () => this.clearDestRing(),
      },
    });
    if (arrival?.facing) this.walker.setFacingDir(arrival.facing);
    // 57 号 M1 §3.3：玩家和小屋是同一个身位（PLAYER_FOOTPRINT，半径 11）；推车 / 补货车时换成组合身位（见 syncCartConstraint）
    this.playerCollision = this.collisionContext(PLAYER_FOOTPRINT);
    this.walker.setCollisionContext(this.playerCollision);
    this.walker.setStallGridSource(candidates => this.stallGrid(candidates));
    this.pet = new PetFollower(this.nearestWalkable(arrival?.petPoint ?? MARKET_ANCHORS.petSpawn), {
      grid: this.petNav.inflated,
      species: opts.pet?.kind,
      gateCheck: (from, path) => this.petGate(from, path),
      segmentAllowed: (from, to) => !this.petGate(from, [to]),
      roamAllowed: (from, to) => !this.petGate(from, [to]) && !this.crossesShoppingGate(from, to),
      waitTarget: (pet, player) => this.petDoorWaitTarget(pet, player),
      random: opts.random,
    });
    if (opts.pet) {
      this.pet.setCollisionContext({ registry: this.marketGeometry, mapId: MARKET_MAP_ID, footprint: PET_FOOTPRINT,
        actorId: 'pet:follower', segmentAllowed: (from, to) => !this.petGate(from, [to]) &&
          !this.doors.blocks('pet:follower', from, to, PET_FOOTPRINT.radius) });
    }
    opts.runtime.scope.own(worldNpcs.bindMarketDoorMotion(this.doors, opts.runtime.occupancy));
    this.syncCartConstraint();
    void gateProvider;
    this.renderer = new SceneRenderer({ diagnostics: opts.runtime.diagnostics });
    this.playerLook = opts.playerArt;
    this.playerNode = createHumanActorNode(content, this.playerLook, {
      content,
      cls: 'room-character market-player',
      profile: HOME_INDOOR_PROFILE,
      attrs: { 'data-entity': 'player' },
      assetKey: 'market.player',
    });
    this.playerArtKey = this.playerNode.appearanceKey;
    this.petNode = opts.pet
      ? createPetActorNode(content, opts.pet, { content, cls: 'room-pet', attrs: { 'data-entity': 'pet' }, assetKey: 'market.pet', profile: HOME_INDOOR_PROFILE })
      : null;
    if (this.petNode) this.updatePetView = bindPetCompanionView(this.petNode, this.pet, motionOn);
    this.npcLayer = new SceneNpcLayer({
      renderer: this.renderer,
      mapId: 'supermarket',
      content,
      diagnostics: opts.runtime.diagnostics,
      visibleInScene: (point) => marketRoomsAt(point) === marketRoomsAt(this.walker.pos),
      playerPos: () => this.walker.pos,
      playerRoute: () => this.walker.motion.path,
      footsteps: { layer: () => this.footprints ?? null, visible: (x, y) => this.opts.runtime.isWorldPointOnScreen(x, 64, y) },
      resolveResidentLook: opts.resolveResidentLook,
      actorProfile: HOME_INDOOR_PROFILE,
      attrsFor: (id): Readonly<Record<string, string>> => {
        if (STAFF_ATTR[id]) return STAFF_ATTR[id];
        if (worldNpcs.hasLease(id)) return { 'data-market-npc': 'work_customer', 'data-market-work-customer': id };
        const route = worldNpcs.marketRouteOf(id);
        return route ? { 'data-market-npc': 'shopper', 'data-market-route': route } : {};
      },
      onTap: (id) => opts.onNpcTap?.(id, this.npcLayer.viewOf(id)!),
    });
    if (typeof MutationObserver !== 'undefined') {
      const artObserver = new MutationObserver(() => this.updateCartCargo());
      artObserver.observe(this.playerNode.artEl, { childList: true });
      opts.runtime.scope.own(() => artObserver.disconnect());
    }
    this.unsubRenderer = opts.runtime.attachRenderer(this.renderer);
    this.unsubTick = opts.runtime.onTick((dtMs) => this.tick(dtMs));
    this.unsubCommit = opts.runtime.onCommit(() => {
      this.footprints?.commit(performance.now());
      // 57 号 R1 / M2-1：几何版本动了才重建导航细格，主角 / 宠物按新网格复核剩下的路
      if (this.geometry.geometryRevision(MARKET_MAP_ID) === this.navRevision) return;
      this.navRevision = this.geometry.geometryRevision(MARKET_MAP_ID);
      this.routeColliders = this.marketGeometry.queryMapColliders(MARKET_MAP_ID, undefined, { includeDynamicObstacles: false });
      this.playerNav = buildMarketEntityNav(this.marketGeometry, this.playerFootprint);
      this.navGrid = this.playerNav.gridFor(this.walker.pos);
      this.walker.setGrid(this.navGrid);
      this.petNav = buildMarketEntityNav(this.marketGeometry, PET_FOOTPRINT);
      this.pet.setGrid(this.petNav.inflated);
      registerVenueNpcCollision(MARKET_MAP_ID, this.marketGeometry, buildMarketEntityNav(this.marketGeometry).inflated);
    });
    opts.runtime.scope.own(() => this.dispose());
    // 显式预热本店职员（进店就要见到人），其余居民交给空闲队列
    worldNpcs.prewarm(MARKET_STAFF_IDS);
  }

  private nearestWalkable(pt: Vec2): Vec2 {
    const c = clampFloorPoint(pt, this.navGrid);
    if (isPixelWalkable(this.navGrid, c.x, c.y)) return c;
    return buildApproachCandidates(c, this.navGrid)[0] ?? c;
  }

  private playerGender(): 'men' | 'women' {
    return this.playerLook.look?.appearance?.bodyType === 'boy' ? 'men' : 'women';
  }

  private gateContext() {
    const g = this.opts.gateProvider;
    return {
      actorKind: 'player' as const,
      actorRadius: this.playerFootprint.radius,
      cartParked: this.cartAction === 'free',
      warehouseEvacuating: marketRoomsAt(this.walker.pos) === 'warehouse',
      hasRestockTrolley: this.cartAction === 'trolley',
      role: g?.role() ?? 'customer',
      hasCart: g?.hasCart() ?? false,
      hasValidExitPermit: g?.hasValidExitPermit() ?? false,
      hasUnpaidItems: g?.hasUnpaidItems() ?? false,
      playerGender: this.playerGender(),
    };
  }

  private checkPathGates(from: Vec2, path: readonly Vec2[], explainRoute = false): GateCheckResult | null {
    const ctx = this.gateContext();
    let prev = from;
    for (const next of path) {
      for (const gate of MARKET_DIRECTED_GATES) {
        const res = evaluateDirectedGate(gate, prev, next, ctx);
        if (res.allowed) continue;
        // A* already avoids the staff door. Its diagnostic fallback can cross that
        // shorter opening when the authorized exit is locked. Explain the public gate.
        if (explainRoute && res.code === 'STAFF_ONLY' && gate.id === 'gate_staff_link'
          && from.x < gate.linePos && (path.at(-1)?.x ?? from.x) > gate.linePos) {
          const checkout = MARKET_DIRECTED_GATES.find(item => item.id === 'gate_checkout_exit')!;
          const checkoutResult = judgeDirectedGate(checkout, 1, ctx);
          if (!checkoutResult.allowed) return checkoutResult;
        }
        if (explainRoute && res.code === 'STAFF_ONLY' && gate.id === 'gate_staff_entry'
          && from.x < gate.linePos && (path.at(-1)?.x ?? from.x) > gate.linePos) {
          const entry = MARKET_DIRECTED_GATES.find(item => item.id === 'gate_one_way_entry')!;
          const entryResult = judgeDirectedGate(entry, 1, ctx);
          if (!entryResult.allowed) return entryResult;
        }
        return res;
      }
      prev = next;
    }
    return null;
  }

  private collisionContext(footprint: ActorFootprint): MotionCollisionContext {
    return {
      registry: this.marketGeometry, mapId: MARKET_MAP_ID, footprint, actorId: 'player',
      segmentAllowed: (from, to) => {
        const gate = this.checkPathGates(from, [to]);
        if (gate && !gate.allowed) {
          if (this.handTarget && this.lastGestureGate !== gate.code) {
            this.lastGestureGate = gate.code;
            this.cb.onGateBlocked?.(gate);
          }
          return false;
        }
        return !this.doors.blocks('player', from, to, footprint.radius);
      },
    };
  }

  private stallGrid(candidates: readonly Vec2[]) {
    if (this.navGrid !== this.playerNav.exact) return null;
    this.navGrid = this.playerNav.inflated;
    const footprint = this.playerFootprint;
    return indoorStallFallback(this.playerNav, candidates, ({ x, y }) =>
      canOccupy({ x, y }, footprint, this.marketGeometry.queryMapColliders(MARKET_MAP_ID, {
        minX: x - footprint.radius, minY: y - footprint.radius,
        maxX: x + footprint.radius, maxY: y + footprint.radius,
      })));
  }

  private crossesShoppingGate(from: Vec2, to: Vec2): boolean {
    return MARKET_DIRECTED_GATES.some(gate => (gate.kind === 'one_way_entry' || gate.kind === 'checkout_exit')
      && Boolean(gateCrossDirection(gate, from, to, PET_FOOTPRINT.radius)));
  }

  /**
   * 宠物门外等待点（按当前位置实时判定，不做跨门次数 latch）：
   * - 主人进了宠物禁入的房间（仓库 / 卫生间）：去对应门的 petWait（卫生间去本性别那扇门的 petWait）；
   * - 主人在员工连廊西侧、宠物在东侧（主人刚从员工门逆行回卖场而宠物没能跟过 G2）：去东侧内侧等待点；
   * - 主人在入口大厅侧（x < staffEntry.linePos）而宠物在卖场侧（x >= linePos）：宠物过不了反向 G1 也过不了员工闸，去卖场侧内侧等待点；
   * - 其余情况（包括主人经员工门 / 顾客闸进卖场、主人经 G2 去出口走廊）返回 null：让宠物自己经 G1 / G2 寻路跟过来。
   */
  private petDoorWaitTarget(pet: Vec2, player: Vec2): Vec2 | null {
    const openings = MARKET_GATE_OPENINGS;
    const room = marketRoomsAt(player);
    if (room === 'warehouse') return openings.gate_warehouse.petWait;
    if (room) return MARKET_RESTROOMS[room].gate.petWait;
    const staff = openings.gate_staff_link;
    if (player.x < staff.linePos - 6 && pet.x >= staff.linePos + 6) return staff.petWaitInside;
    const staffEntry = openings.gate_staff_entry;
    const petEntryX = pet.x - (pet.y - 322) * (staffEntry.slant ?? 0.1);
    const playerEntryX = player.x - (player.y - 322) * (staffEntry.slant ?? 0.1);
    if (playerEntryX < staffEntry.linePos - 6 && petEntryX >= staffEntry.linePos + 6) return staffEntry.petWaitInside;
    return null;
  }

  private petGateContext(id: string) {
    const g1 = MARKET_GATE_OPENINGS.gate_one_way_entry;
    const g2 = MARKET_GATE_OPENINGS.gate_checkout_exit;
    // 顾客闸 G1 / 收银出口闸 G2 对宠物只在主人已经过了那道分界线（无论在卖场还是出口侧）时放行跟随；
    // G1 / G2 自身的 NO_REVERSE 规则保证宠物绝不会倒着走回大厅。
    const allowedByPosition = id === 'gate_one_way_entry'
      ? this.playerCrossedGates.has(id) || this.walker.pos.x > g1.linePos
      : id === 'gate_checkout_exit'
        ? this.playerCrossedGates.has(id) || this.walker.pos.x > g2.linePos
        : this.playerCrossedGates.has(id);
    return {
      actorKind: 'pet' as const,
      actorRadius: PET_FOOTPRINT.radius,
      companionGatePermit: allowedByPosition ? id : '',
    };
  }

  private petGate(from: Vec2, path: readonly Vec2[]): GateCheckResult | null {
    let prev = from;
    for (const next of path) {
      for (const gate of MARKET_DIRECTED_GATES) {
        const res = evaluateDirectedGate(gate, prev, next, this.petGateContext(gate.id));
        if (!res.allowed) {
          // 非房间门（员工连廊 / 员工入口闸等）拦宠物时只把这道门当不通，不要附赠 petWaitAnchor 让寻路把宠物拽去门口干等：
          // 那样宠物明明可以绕行 G1 / G2，却会被 wait_door 钉在门边。
          if (res.petWaitAnchor && !gate.restrictedBounds && gate.kind !== 'restroom') {
            const { petWaitAnchor: _ignored, ...rest } = res;
            return rest;
          }
          return res;
        }
      }
      prev = next;
    }
    return null;
  }

  getRenderer(): SceneRenderer {
    return this.renderer;
  }

  /** 绑定最新渲染出的场景 SVG，并把主角 / 宠物登记到公共 SceneRenderer */
  attachSvg(svg: SVGSVGElement): void {
    this.svgEl = svg;
    this.destRingEl = null;
    // 脚印层随 SVG 重挂载重建（旧印不会复活）
    this.footprints?.clear();
    const ground = svg.querySelector<SVGGElement>('[data-layer="ground-fx"]');
    this.footprints = new FootprintLayer(ground, HOME_INDOOR_PROFILE.human.scale);

    this.renderer.attachSvg(svg);
    this.renderer.add(
      { id: 'player', assetId: 'market.player', layer: 'y-sorted', x: this.walker.pos.x, y: this.walker.pos.y, sortY: this.walker.pos.y, visible: true, facing: this.walker.facingDir, neverCull: true },
      actorSubparts(this.playerNode),
    );
    if (this.petNode) {
      this.renderer.add(
        { id: 'pet', assetId: 'market.pet', layer: 'y-sorted', x: this.pet.motion.x, y: this.pet.motion.y, sortY: this.pet.motion.y, visible: true, facing: 'down', neverCull: true },
        actorSubparts(this.petNode),
      );
    }
    this.applyCameraViewBox();
    this.applyDomTransforms();
    this.renderer.flush();
    this.mountCollisionDebug();
  }

  /**
   * 57 号 §7：开发构建且网址带 ?collisionDebug=1 时把碰撞调试图层挂到场景 SVG 上（import.meta.env.DEV 写在这一行，
   * 生产构建整段是死代码）。场景 SVG 每次重挂载都会调 attachSvg，旧图层先摘掉。
   */
  private mountCollisionDebug(): void {
    if (!import.meta.env.DEV) return;
    const svg = this.svgEl;
    const sim = this;
    const runtime = this.opts.runtime;
    void import('../../ui/scene/navigation/collisionDebug').then((m) => {
      if (sim.svgEl !== svg || !svg) return;
      sim.debugLayer?.dispose();
      sim.debugLayer = m.loadCollisionDebugLayer(svg, {
        get registry() {
          return sim.marketGeometry;
        },
        mapId: MARKET_MAP_ID,
        get footprint() {
          return sim.playerFootprint;
        },
        get nav() {
          return sim.playerNav;
        },
        actorPos: () => sim.walker.pos,
        path: () => sim.walker.motion.path,
        trace: () => sim.walker.motion.trace ?? [],
        simulation: {
          pause: () => runtime.pauseSimulation(),
          resume: () => runtime.resumeSimulation(),
          step: () => runtime.requestSimulationStep(),
          isPaused: () => runtime.isSimulationPaused(),
        },
      });
    });
  }

  /** 主角外观（制服 / 道具 / 真实装备）变化时重画内层，位置与朝向节点保持不变 */
  setPlayerLook(art: HumanActorArt): void {
    if (art.look?.appearance?.bodyType !== this.playerLook.look?.appearance?.bodyType) this.cargoOffsets = undefined;
    this.playerLook = art;
    this.refreshPlayerArt();
  }

  private refreshPlayerArt(): void {
    const eff: HumanActorArt = this.seatVisual
      ? { ...this.playerLook, seated: true, seatedFacing: this.seatVisual.facing, prop: undefined, gesture: undefined, directionalGesture: undefined }
      : this.playerLook;
    const key = humanActorArtKey(eff, HOME_INDOOR_PROFILE);
    if (key === this.playerArtKey) return;
    this.playerArtKey = key;
    updateHumanArt(this.renderer, 'player', this.opts.content, eff, key);
  }

  /** 座椅公共控制器接入：坐下锁定 walker 脚点与视觉 sortY、切换坐姿画面（朝向交给 seatedFacing 内建镜像） */
  applyPlayerSeated(state: { x: number; y: number; sortY: number; facing: FacingDir }): void {
    this.seatVisual = { ...state };
    this.walker.setPose(state.x, state.y, state.facing, { lock: true });
    this.refreshPlayerArt();
    this.applyDomTransforms();
    this.renderer.flush();
  }

  /** 座椅公共控制器接入：释放姿态锁，把人放回可走的脱离站位并恢复站立外观 */
  releasePlayerSeat(exit: Vec2, facing: FacingDir): void {
    if (!this.seatVisual) return;
    this.seatVisual = null;
    this.walker.setPose(exit.x, exit.y, facing, { lock: false });
    this.refreshPlayerArt();
    this.applyDomTransforms();
    this.renderer.flush();
  }

  isPlayerSeated(): boolean {
    return this.seatVisual !== null;
  }

  /** 外部发起的走位（点地面 / 走向设施 / 门洞）自动先起身，保证锁坐姿不会吞掉后续寻路 */
  setExternalWalkStandUpHandler(fn: (() => void) | null): void {
    this.externalWalkStandUp = fn;
  }

  private updateCartCargo(): void {
    for (const cargo of this.playerNode.artEl.querySelectorAll<SVGGElement>('[data-cart-cargo]')) {
      cargo.innerHTML = renderCartProductsSVG(this.cartProducts);
      const badge = cargo.closest('[data-shopping-cart]')?.querySelector('[data-cart-badge]');
      if (this.cartProducts.length) badge?.setAttribute('visibility', 'hidden');
      else badge?.removeAttribute('visibility');
    }
  }

  setCartProducts(products: readonly CartProductArt[]): void {
    if (products === this.cartProducts) return;
    this.cartProducts = products;
    this.updateCartCargo();
  }

  /** Resolve the live grip after arrival facing has settled, before borrowing or depositing. */
  cartDockMotion(dock: CartDockId, returning: boolean): { from: Vec2; to: Vec2; artworkSvg: string } | undefined {
    // The last walking gait can still face down in the arrival tick. Resolve
    // the stopped actor's grip, not the pose carried over from that last step.
    const source = rackSlotWorldGround(dock, 0);
    this.walker.setFacingDir(this.walker.pos.x < source.x ? 'right' : 'left');
    this.applyDomTransforms();
    this.renderer.flush();
    const svg = this.svgEl;
    const stage = svg?.getScreenCTM();
    const hand = [...this.playerNode.artEl.querySelectorAll<SVGGElement>('[data-shopping-cart]')]
      .find(cart => {
        const view = cart.closest('.dir-view');
        return view && getComputedStyle(view).display !== 'none';
      });
    if (!stage || !hand) return;
    const screenToWorld = stage.inverse();
    const targetNode = hand;
    const targetScreen = targetNode.getScreenCTM();
    if (!targetScreen) return;
    const targetTransform = screenToWorld.multiply(targetScreen);
    const targetGroundY = Number(targetNode.dataset.cartGroundY);
    if (!Number.isFinite(targetGroundY)) return;
    const target = {
      transform: targetTransform,
      groundY: targetGroundY,
      origin: new DOMPoint(0, targetGroundY).matrixTransform(targetTransform),
    };
    const { a, b, c, d } = target.transform;
    return {
      from: returning ? target.origin : source, to: returning ? source : target.origin,
      artworkSvg: `<g transform="matrix(${a} ${b} ${c} ${d} ${-c * target.groundY} ${-d * target.groundY})">${hand.outerHTML}</g>`,
    };
  }

  /** Use the same unflushed pose as SceneRenderer, including a gait's final facing. */
  cartCargoPoint(parked: boolean): Vec2 | undefined {
    if (parked) return PARKED_CART_CARGO;
    if (this.seatVisual || this.playerLook.prop !== 'cart') return;
    const player = this.renderer.getSnapshot('player');
    if (!player?.facing) return;
    this.cargoOffsets ??= cartCargoOffsets(this.playerLook.look?.appearance?.bodyType ?? 'girl', HOME_INDOOR_PROFILE.human);
    const offset = this.cargoOffsets[player.facing];
    return { x: player.x + offset.x, y: player.y + offset.y };
  }

  setPaused(paused: boolean): void {
    if (paused && !this.paused) {
      this.endHandHold();
      this.clearGroundTaps();
    } else if (!paused && this.paused) {
      worldNpcs.touchActive(worldClock.now());
    }
    this.paused = paused;
  }

  /**
   * 57 号 C13 / M1-3.3.10：推购物车 / 补货车时的动作兼容——步态按 gaitCompat 的公共表约束（walker.setMoveAction：cart / trolley
   * 固定双手 → 禁蹦跳，开着 Skip 偏好时这一程有效步态降到 walk，偏好不动；还车 'free' 就恢复），身位换成车的组合身位。
   * 只由 syncCartConstraint 按 gateProvider 的轮询结果写（场景拿车 / 还车 / 推补货车只翻自己的状态，不再从外面喊）。
   */
  private setCartGaitConstraint(action: MoveAction): void {
    if (action === this.cartAction) return;
    this.cartAction = action;
    this.walker.setMoveAction(action);
    this.playerCollision = this.collisionContext(this.playerFootprint);
    this.walker.setCollisionContext(this.playerCollision);
    this.playerNav = buildMarketEntityNav(this.marketGeometry, this.playerFootprint);
    this.navGrid = this.playerNav.gridFor(this.walker.pos);
    this.walker.setGrid(this.navGrid);
  }

  stationGeometryIds(station: MarketStationDef): readonly string[] {
    const parked = PARKED_VEHICLES.find(vehicle => vehicle.station === station.id);
    if (parked) return [parked.id];
    return station.solid?.map(rect => `${MARKET_MAP_ID}:${rect.id}`) ?? [];
  }

  setParkedVehicles(trolleyParked: boolean, cartParked: boolean): void {
    const states = [trolleyParked, cartParked];
    if (PARKED_VEHICLES.every(({ id }, index) => this.parkedVehicles.has(id) === states[index])) return;
    this.geometry.batch(() => {
      PARKED_VEHICLES.forEach(({ id, rect }, index) => {
        if (this.parkedVehicles.has(id) === states[index]) return;
        if (states[index]) {
          this.geometry.registerEntity({
            instanceId: id, defId: id, mapId: MARKET_MAP_ID,
            transform: { x: rect.x + rect.width / 2, y: rect.y + rect.height, rotation: 0, scaleX: 1, scaleY: 1 },
          });
          this.parkedVehicles.add(id);
        } else {
          this.geometry.unregisterEntity(id);
          this.parkedVehicles.delete(id);
        }
      });
    });
  }

  /** 主角此刻的动作（free / cart / trolley）；测试和调试图层读 */
  get moveAction(): MoveAction {
    return this.cartAction;
  }

  /** 主角此刻的碰撞身位（空手 = PLAYER_FOOTPRINT，推车 = PUSHING_PLAYER_FOOTPRINT） */
  get playerFootprint(): ActorFootprint {
    return this.cartAction === 'free' ? PLAYER_FOOTPRINT : PUSHING_PLAYER_FOOTPRINT;
  }

  /** 主角这一程的实际步态 / 是否在蹦跳（有效步态：推车时即使开着 Skip 偏好也不是 skip）；测试和调试图层读 */
  get playerGait(): GaitKind {
    return this.walker.gait;
  }

  get playerSkipping(): boolean {
    return this.walker.skipping;
  }

  /** 实体几何注册表（SceneRuntime.geometry 的那一张）；测试 / 调试读 */
  get entityGeometry(): EntityGeometryRegistry {
    return this.marketGeometry;
  }

  /** 主角寻路用的实体导航细格（一级膨胀 / 二级精确） */
  get entityNavGrid(): EntityNavGrid {
    return this.playerNav;
  }

  /**
   * 每帧（以及构造时）按 gateProvider 对齐主角的动作：推补货车 > 推购物车 > 空手。推没推购物车看 pushingCart（59 号：车可以停在
   * 餐饮停车位，停着时人空手走），没给 pushingCart 的调用方沿旧样看 hasCart；hasCart 的含义不变（出口放行规则仍看它）。
   */
  private syncCartConstraint(): void {
    const g = this.opts.gateProvider;
    const pushing = g?.pushingCart ? g.pushingCart() : g?.hasCart();
    this.setCartGaitConstraint(g?.hasRestockTrolley?.() ? 'trolley' : pushing ? 'cart' : 'free');
  }

  getPlayerPose(): MarketActorPose {
    return { x: this.walker.pos.x, y: this.walker.pos.y, facing: this.walker.facing, facingDir: this.walker.facingDir };
  }

  getPetPose(): MarketActorPose {
    return { x: this.pet.motion.x, y: this.pet.motion.y, facing: this.pet.motion.facing, facingDir: this.pet.motion.facingDir };
  }

  hasEnteredSalesFloor(): boolean {
    return this.playerCrossedGates.has('gate_one_way_entry');
  }

  isPlayerMoving(): boolean {
    return this.walker.walking || (this.handTarget != null && (this.walker.motion.frameTravel?.screen ?? 0) > 0.01);
  }

  setPlayerPose(x: number, y: number, facingDir?: FacingDir): void {
    this.externalWalkStandUp?.();
    const safe = this.nearestWalkable({ x, y });
    this.walker.setPose(safe.x, safe.y, facingDir);
    this.applyDomTransforms();
    this.renderer.flush();
  }

  cancelWalk(): void {
    this.endHandHold();
    this.walker.cancel('user');
    this.clearDestRing();
    this.applyDomTransforms();
    this.renderer.flush();
  }

  /** 点地面或接近任意二维目标（含严格有向门禁校验与到达朝向契约） */
  walkPlayerTo(
    target: Vec2,
    opts?: {
      arrivalFacing?: ArrivalFacingMode;
      faceX?: number;
      fixedFacing?: FacingDir;
      reachTolerance?: number;
      fixedStand?: boolean;
      routeMask?: (grid: NavGrid) => NavMask | undefined;
      onArrive?: () => void;
      onCancel?: () => void;
      onUnreachable?: () => void;
      /** 49 号 §3：双击地面——这一程要求跑起来（体力允许时） */
      forceRun?: boolean;
    },
  ): WalkDispatchStatus {
    this.externalWalkStandUp?.();
    const clamped = {
      x: Math.max(40, Math.min(MARKET_WORLD_W - 40, target.x)),
      y: Math.max(MARKET_EXTENTS.floor.y0 + 16, Math.min(MARKET_WORLD_H - 24, target.y)),
    };
    this.endHandHold();
    this.navGrid = this.playerNav.gridFor(this.walker.pos, clamped);
    this.walker.setGrid(this.navGrid, opts?.routeMask?.(this.navGrid));
    if (opts?.fixedStand) {
      const status = this.walker.walkToSpot(clamped, { ...opts, strictArrival: true, reachTolerance: 6, maxDrift: 6 });
      if (status === 'walking') worldNpcs.requestMarketYieldAt(clamped);
      return status;
    }
    return this.walker.walkToPoint(clamped, opts?.faceX ?? clamped.x, opts?.onArrive ?? (() => undefined), {
      reachTolerance: opts?.reachTolerance,
      arrivalFacing: opts?.arrivalFacing ?? (opts?.onArrive ? 'look_at' : 'keep_last'),
      fixedFacing: opts?.fixedFacing,
      forceRun: opts?.forceRun,
      onCancel: opts?.onCancel,
      onUnreachable: opts?.onUnreachable,
      maxDrift: 34,
    });
  }

  /** 49 号 §3：玩家点地面（超市的 click 入口）：单击照常走，双击把这一程升级为跑，并读这一程的步态英语 */
  groundTapTo(target: Vec2, tap: GroundTap): 'single' | 'double' {
    return groundTap(
      this.walker,
      this.groundTaps,
      tap,
      (req) => {
        this.externalWalkStandUp?.();
        this.endHandHold();
        this.navGrid = this.playerNav.gridFor(this.walker.pos, target);
        this.walker.setGrid(this.navGrid);
        return this.walker.moveTo(target, { ...req, arrivalFacing: 'keep_last' });
      },
      speakGait,
    );
  }

  /** 拖镜头、多指、pointercancel、分区导航、点到商品 / 设施 / 人物：之前点过的那一下不能再算双击 */
  clearGroundTaps(): void {
    this.groundTaps.clear();
  }

  walkPlayerThroughDoor(id: MarketAutoDoorId, direction: -1 | 1): void {
    const gate = MARKET_DIRECTED_GATES.find(gate => gate.id === id);
    if (!gate) return;
    const result = judgeDirectedGate(gate, direction, this.gateContext());
    if (!result.allowed) {
      this.cb.onGateBlocked?.(result);
      return;
    }
    const opening = MARKET_GATE_OPENINGS[id];
    const portal = restroomForGate(id);
    const room = marketRoomsAt(this.walker.pos);
    if (room && room !== 'warehouse') {
      if (!portal || portal.room !== room || direction !== 1) return;
      // Reach the return threshold before crossing back through the paired door.
      this.walkPlayerTo(portal.inside, {
        fixedStand: true, arrivalFacing: 'fixed', fixedFacing: 'down',
        onArrive: () => {
          const check = judgeDirectedGate(gate, direction, this.gateContext());
          if (!check.allowed) { this.cb.onGateBlocked?.(check); return; }
          this.walker.setPose(opening.before.x, opening.before.y, 'down');
          this.walkPlayerThroughDoor(id, direction);
        },
      });
      return;
    }
    const approach = direction === 1 ? opening.before : opening.after;
    const exit = direction === 1 ? opening.after : opening.before;
    const routeMask = (grid: NavGrid) => chosenGateMask(grid, gate, MARKET_DIRECTED_GATES);
    const stand = { arrivalFacing: 'keep_last', fixedStand: true, routeMask } as const;
    // Reaching the far anchor is insufficient when the divider has another opening.
    this.walkPlayerTo(approach, { ...stand, onArrive: () => this.walkPlayerTo(exit, stand) });
  }

  startHandHold(point: Vec2): void {
    this.cancelWalk();
    this.updateHandHold(point);
  }

  updateHandHold(point: Vec2): void {
    this.handTarget = point;
  }

  endHandHold(): void {
    this.handTarget = null;
    this.handMoving = false;
    this.lastGestureGate = undefined;
  }

  /** 超市此刻是否营业（统一营业表：08:00–21:00，小镇当地时间） */
  isOpen(): boolean {
    return isShopOpenAt('supermarket', localDaySeconds(worldClock.now()).seconds / 60, worldClock.settings.hours);
  }

  /** 某位居民此刻是否真的在这家店里（被借调走回岗位的路上也算在店里） */
  npcInMarket(id: string): boolean {
    return Boolean(this.npcLayer.viewOf(id));
  }

  /** 这位职员此刻是否真的站在岗位上（正在走回去的路上不算） */
  staffAtPost(id: string, postAnchor: string): boolean {
    const view = this.npcLayer.viewOf(id);
    if (!view || view.walking || view.placement.kind !== 'act') return false;
    const stand = MARKET_NPC_STANDS[postAnchor as keyof typeof MARKET_NPC_STANDS];
    if (stand) return Math.hypot(view.x - stand.x, view.y - stand.y) <= 6;
    const leg = view.placement.leg;
    return leg.kind === 'act' && leg.at.anchorId === postAnchor;
  }

  npcView(id: string): NpcView | undefined {
    return this.npcLayer.viewOf(id);
  }

  /** 走近店里的某位居民并执行回调（招手停步、让路、朝向都在公共投影层里） */
  approachNpc(id: string, hooks: Parameters<SceneNpcLayer['approach']>[1]): void {
    this.npcLayer.approach(id, hooks);
  }

  /**
   * 玩家需要职员而对方正巧在休息 / 巡场：立刻把手上的事放下去岗位（从当前位置走回去），
   * 到岗后一直待到班表的下一段工作开始，再接回自己的日程。
   * 59 号 §4.1 / F03：点名召回也走统一入口 requestParticipant（kind 'staff'、超市登记的资格策略 'supermarket'——四域目录里
   * participantPolicyId 就是场所 ID、指定候选人就是她）——一个分配入口，资格由超市登记的 owner 数据判（在这上班的居民才是
   * 职员）。
   */
  summonStaffToPost(id: string, postAnchor: string): void {
    if (worldNpcs.hasLease(id)) return;
    const result = worldNpcs.requestParticipant({
      venueId: 'supermarket',
      taskId: `market-summon:${id}:${postAnchor}`,
      kind: 'staff',
      roleId: 'staff',
      eligiblePolicyId: 'supermarket',
      candidates: [id],
      stops: [{ mapId: 'supermarket', anchorId: postAnchor, activity: 'work', facing: 'down' }],
      final: 'stay',
    });
    if (!result.ok) {
      this.cb.onLeaseRejected?.(id, result);
      return;
    }
    this.summons.set(id, { post: postAnchor, ageMs: 0, comingHint: false, handle: result.handle });
  }

  cancelStaffSummon(id: string): void {
    const summon = this.summons.get(id);
    if (!summon) return;
    worldNpcs.endLease(id, summon.handle);
    this.summons.delete(id);
  }

  private releaseSummons(dtMs: number): void {
    for (const [id, summon] of this.summons) {
      if (worldNpcs.leaseHandle(id)?.serial !== summon.handle.serial) {
        this.summons.delete(id);
        this.cb.onStaffUnavailable?.(id);
        continue;
      }
      if (summon.postMs === undefined && this.staffAtPost(id, summon.post)) {
        summon.postMs = 0;
        summon.ageMs = 0;
        this.cb.onStaffAtPost?.(id, summon.post);
      }
      if (summon.postMs === undefined) {
        summon.ageMs += dtMs;
        if (!summon.comingHint && summon.ageMs >= 8000) {
          summon.comingHint = true;
          this.cb.onStaffComing?.(id);
        }
        if (summon.ageMs > 45000) {
          this.cancelStaffSummon(id);
          this.cb.onStaffUnavailable?.(id);
        }
      } else {
        summon.postMs = this.opts.keepStaffAtPost?.(id) ? 0 : summon.postMs + dtMs;
        if (summon.postMs > 1500) this.cancelStaffSummon(id);
        else this.holdStaffAtPost(id, summon, dtMs);
      }
    }
  }

  /**
   * 留岗期间被路人挤开（玩家走近收银台正好经过老板的岗位）：租约到位以后不会再自己走回那一站，得由召回送她回去。
   * 挤开后先等一小会儿（让路的那一下不算），再从当前位置续一段同一条租约回岗位，并按「还没到岗」重新计——
   * 回到岗位时和第一次到岗一样发 onStaffAtPost，等她回岗位才开菜单的调用方靠这一次补开；回不去就按到岗超时收尾。
   * 不要求留岗的召回不走这里：到岗 1.5 秒照常结束。
   */
  private holdStaffAtPost(id: string, summon: { post: string; ageMs: number; postMs?: number; comingHint: boolean; handle: LeaseHandle }, dtMs: number): void {
    const view = this.npcLayer.viewOf(id);
    if (!view || view.walking || this.staffAtPost(id, summon.post)) {
      summon.ageMs = 0;
      return;
    }
    summon.ageMs += dtMs;
    if (summon.ageMs < STAFF_RETURN_DELAY_MS) return;
    summon.ageMs = 0;
    const result = worldNpcs.extendLease(id, {
      owner: 'supermarket',
      handle: summon.handle,
      final: 'stay',
      stops: [{ mapId: 'supermarket', anchorId: summon.post, activity: 'work', facing: 'down' }],
    });
    if (!result.ok) return;
    summon.handle = result.handle;
    summon.postMs = undefined;
    summon.comingHint = false;
  }

  /**
   * 玩家的采购 / 收银工单顾客进场（59 号 §4.1）：场景已经经 requestParticipant 借到了她（种类 / 岗位 / 资格策略 / 过期都记在
   * 租约上），这里只接那个参与者句柄接管走位——一个分配入口，不再开第二笔租约。租约的两站（入口 → 排队位）就是申请里的
   * MARKET_CUSTOMER_STOPS；同一位顾客上一单刚走到一半出门、这一单又是她：续一段回排队位（同一笔租约续站，
   * 参与者信息跟租约走）。
   */
  spawnWorkCustomer(handle: LeaseHandle, labelEn: string, labelZh: string): void {
    const npcId = handle.npcId;
    const prev = this.workCustomer;
    // 记录还在且在离场，或者记录已经清了但借回来的正是离场那一笔（serial 对得上）：都续一段让她折回排队位
    if ((prev?.npcId === npcId && prev.leaving) || this.leavingLeases.get(npcId) === handle.serial) {
      this.leavingLeases.delete(npcId);
      const result = worldNpcs.extendLease(npcId, {
        owner: 'supermarket',
        handle,
        final: 'stay',
        stops: MARKET_CUSTOMER_STOPS,
      });
      if (!result.ok) {
        this.cb.onLeaseRejected?.(npcId, result);
        return;
      }
      this.workCustomer = { npcId, labelEn, labelZh, arrived: false, leaving: false, handle: result.handle };
      return;
    }
    // 换了一位顾客：旧的那笔租约还在走向出口（final leave 到位自己释放），不拦她；这里只接管新顾客的走位
    this.workCustomer = { npcId, labelEn, labelZh, arrived: prev?.npcId === npcId ? prev.arrived : false, leaving: false, handle };
  }

  /** 工单结束：顾客从当前位置经出口离店（走完在出口淡出，之后回到自己的日程） */
  dismissWorkCustomer(): void {
    const wc = this.workCustomer;
    if (!wc || wc.leaving) return;
    const result = worldNpcs.extendLease(wc.npcId, {
      owner: 'supermarket',
      handle: wc.handle,
      final: 'leave',
      stops: [
        { mapId: 'supermarket', anchorId: 'm_cart_return', activity: 'leave', dwell: 3, facing: 'up' },
        { mapId: 'supermarket', anchorId: 'm_exit_out', activity: 'leave', facing: 'right' },
      ],
    });
    if (!result.ok) {
      this.cb.onLeaseRejected?.(wc.npcId, result);
      return;
    }
    wc.handle = result.handle;
    wc.leaving = true;
    this.leavingLeases.set(wc.npcId, result.handle.serial);
  }

  clearWorkCustomer(): void {
    const wc = this.workCustomer;
    if (wc) worldNpcs.endLease(wc.npcId, wc.handle);
    this.workCustomer = null;
    if (wc) this.leavingLeases.delete(wc.npcId);
  }

  getWorkCustomer(): { npcId: string; labelEn: string; labelZh: string; x: number; y: number; phase: 'entering' | 'waiting' | 'exiting' } | null {
    const wc = this.workCustomer;
    if (!wc) return null;
    const view = this.npcLayer.viewOf(wc.npcId);
    if (!view) return null;
    return {
      npcId: wc.npcId,
      labelEn: wc.labelEn,
      labelZh: wc.labelZh,
      x: view.x,
      y: view.y,
      phase: wc.leaving ? 'exiting' : wc.arrived ? 'waiting' : 'entering',
    };
  }

  dispose(): void {
    this.unsubTick?.();
    this.unsubTick = null;
    this.unsubCommit?.();
    this.unsubCommit = null;
    this.debugLayer?.dispose();
    this.debugLayer = null;
    this.doors.dispose();
    this.pet.setCollisionContext(undefined);
    unregisterVenueNpcCollision(MARKET_MAP_ID);
    this.footprints?.clear();
    this.footprints = null;
    this.unsubRenderer?.();
    this.unsubRenderer = null;
    this.clearWorkCustomer();
    for (const [id, summon] of this.summons.entries()) worldNpcs.endLease(id, summon.handle);
    this.summons.clear();
    for (const id of MARKET_STAFF_IDS) worldNpcs.resume(id, 'hold');
    this.npcLayer.dispose();
    this.renderer.dispose();
  }

  // ───────────────────── 内部：帧循环 ─────────────────────

  private applyCameraViewBox(): void {
    if (!this.svgEl) return;
    this.renderer.setCameraRect(this.opts.runtime.getCameraViewRect(), true);
  }

  private advancePlayer(nowMs: number, dtMs: number): void {
    const before = this.walker.pos;
    const motion = this.walker.motion;
    const path = this.handTarget ? [this.handTarget] : motion.path;
    const radius = this.playerFootprint.radius;
    const direction = motion.facingDir;
    const tail = this.cartAction === 'free' ? undefined : pushedBodyPoint(before, direction, MARKET_PLAYER_CART_TAIL);
    const actors: MarketDoorActor[] = [...worldNpcs.marketDoorActors(nowMs), {
      id: 'player', position: before, path, radius, tail,
      canUseStalls: !this.seatVisual && restroomGenderAt(before) === this.playerGender(),
      forwardReach: this.cartAction === 'free' ? undefined : MARKET_CART_FORWARD_REACH,
      speed: this.walker.jogging ? ACTOR_JOG_SPEED : ACTOR_WALK_SPEED,
      allowed: (id, direction) => {
        const gate = MARKET_DIRECTED_GATES.find(gate => gate.id === id);
        return Boolean(gate && judgeDirectedGate(gate, direction, this.gateContext()).allowed);
      },
    }];
    if (this.petNode) {
      const pet = this.pet.motion;
      const travel = pet.frameTravel;
      actors.push({
        id: 'pet:follower', position: pet, path: pet.path, radius: PET_FOOTPRINT.radius,
        speed: travel && travel.moveTimeMs > 0 ? travel.ground * 1000 / travel.moveTimeMs : 0,
        allowed: (id, direction) => {
          const gate = MARKET_DIRECTED_GATES.find(gate => gate.id === id);
          return Boolean(gate && judgeDirectedGate(gate, direction, this.petGateContext(gate.id)).allowed);
        },
      });
    }
    this.doors.tick(dtMs, actors);
    const evictedPlayer = this.doors.evictOverlappingActor(before, this.playerFootprint);
    if (evictedPlayer) {
      motion.x = evictedPlayer.x;
      motion.y = evictedPlayer.y;
      this.marketGeometry.moveActor('player', evictedPlayer);
    }
    const wait = this.doors.waits('player', before, path, radius);
    if (wait !== this.waitingForDoor) {
      this.waitingForDoor = wait;
      this.playerNode.root.classList.toggle('is-waiting-door', wait);
    }
    if (wait && this.walker.walking) {
      const blocked = this.checkPathGates(before, path);
      if (blocked) {
        this.walker.cancel('user');
        this.cb.onGateBlocked?.(blocked);
        return;
      }
    }
    if (this.handTarget) {
      this.handMoving = stepIndoorHandHold(motion, this.handTarget, wait ? 0 : dtMs, this.nav, this.playerCollision) > 0.01;
    } else {
      this.walker.tick(wait ? 0 : dtMs);
    }
    const after = this.walker.pos;
    if (before.x === after.x && before.y === after.y) return;
    // Portal arrivals do not represent travel through intervening sales gates.
    const fromRoom = marketRoomsAt(before);
    if (fromRoom && fromRoom !== 'warehouse') return;
    for (const gate of MARKET_DIRECTED_GATES) {
      const crossing = gateCrossDirection(gate, before, after, radius);
      if (!crossing) continue;
      if (gate.kind === 'restroom' && crossing === -1) {
        // Only an actual, authorized crossing can enter a detached room. This
        // covers both routed walks and hand-held motion through the same gate.
        const portal = restroomForGate(gate.id);
        if (portal && judgeDirectedGate(gate, crossing, this.gateContext()).allowed) {
          this.endHandHold();
          this.clearDestRing();
          this.walker.setPose(portal.inside.x, portal.inside.y, 'up');
          return;
        }
      }
      if (gate.kind === 'one_way_entry' || gate.kind === 'checkout_exit') {
        this.playerCrossedGates.add(gate.id);
      }
    }
  }

  private advancePet(dtMs: number): boolean {
    if (!this.petNode) return false;
    const evictedPet = this.doors.evictOverlappingActor(this.pet.motion, PET_FOOTPRINT);
    if (evictedPet) {
      this.pet.motion.x = evictedPet.x;
      this.pet.motion.y = evictedPet.y;
      this.marketGeometry.moveActor('pet:follower', evictedPet);
    }
    const petWait = this.doors.waits('pet:follower', this.pet.motion, this.pet.motion.path, PET_FOOTPRINT.radius);
    const p = this.walker.pos;
    const petPos = this.pet.motion;
    // 按实时相对位置判断要不要追主人（而不是「主人过门次数 > 宠物过门次数」这种永远消不掉的 latch）：
    // 主人已通过 G1 / G2 时，宠物仍在门线来侧或处于同一防夹净空内就继续追赶。
    // 不能在门线前 8 就撤力，否则 pause 会让宠物继续占门；反向通行仍由原门禁拒绝。
    const forceFollow =
      petForceFollowAcrossGate(p, petPos, 'gate_one_way_entry') ||
      petForceFollowAcrossGate(p, petPos, 'gate_checkout_exit') ||
      Math.hypot(p.x - petPos.x, p.y - petPos.y) > 190;
    // 必须传真实 dtMs：传 0 会把 stepCompanion 的 remainingMs、nextWaitProbe、stallRetryIn 全部冻住，
    // 一旦宠物进入 pause / action / wait_door 就再也醒不过来。
    return this.pet.tick(dtMs, this.walker.pos, this.walker.facing, { forceFollow }) || petWait;
  }

  private tick(dtMs: number): void {
    this.applyCameraViewBox();
    // 57 号 C13：先按场景状态对齐动作（拿车 / 还车可能发生在任何时刻，弹窗开着时也一样），再推进
    this.syncCartConstraint();
    if (this.paused) {
      this.cb?.onFrame?.();
      return;
    }
    const nowMs = worldClock.now();
    this.advancePlayer(nowMs, dtMs);
    this.debugLayer?.sync();
    this.releaseSummons(dtMs);
    const waiting = this.advancePet(dtMs);
    this.updatePetView?.();
    const where = waiting ? nearerWaitSpot(this.pet.waitingAnchor ?? this.pet.motion) : null;
    if (where !== this.petWaiting) {
      this.petWaiting = where;
      if (where) this.cb?.onPetWaitingAtDoor?.(where);
    }
    this.npcLayer.sync(nowMs, dtMs);
    // 47 号 §6：真实落脚采样（主角 / 宠物 / 在场居民与职员），店内统一按室内瓷砖；屏外不生成、不补
    if (this.footprints) {
      const fpNow = performance.now();
      const onScreen = (x: number, y: number): boolean => this.opts.runtime.isWorldPointOnScreen(x, 64, y);
      const p = this.walker.pos;
      this.footprints.track(
        // 49 号 §5.1：步态决定步距（走 24 / 跑 34），沿这一帧真实经过的路径点落印
        { key: 'player', kind: humanFootprintKindOf(this.playerLook.look?.outfit, this.opts.content), x: p.x, y: p.y, moving: (this.walker.walking || this.handMoving) && !this.waitingForDoor, surface: 'indoor_tile', visible: onScreen(p.x, p.y), gait: this.walker.gait, trace: this.walker.motion.trace },
        fpNow,
      );
      if (this.opts.pet) {
        this.footprints.track(
          { key: 'pet', kind: this.opts.pet.kind, x: this.pet.motion.x, y: this.pet.motion.y, moving: this.petWalking,
            gait: this.pet.motion.jogging ? 'run' : 'walk', actionAnim: this.pet.animation, surface: 'indoor_tile',
            visible: this.petInPlayerRoom() && onScreen(this.pet.motion.x, this.pet.motion.y), trace: this.pet.motion.trace },
          fpNow,
        );
      }
    }
    this.syncWorkCustomer();
    this.applyDomTransforms();
    if (nowMs - this.lightAt > LIGHT_CHECK_MS) {
      this.lightAt = nowMs;
      this.applyLighting();
    }
    this.cb?.onFrame?.();
  }

  private get cb(): MarketSimCallbacks {
    return this.opts.cb ?? {};
  }

  /** 工单顾客到位 / 离店的真实时刻（以投影层的实际位置为准，不靠计时器猜） */
  private syncWorkCustomer(): void {
    // 离场那一笔结束了（她走出出口），或者已经被续成别的：不再当成离场路上
    for (const [id, serial] of this.leavingLeases) {
      if (worldNpcs.leaseHandle(id)?.serial !== serial) this.leavingLeases.delete(id);
    }
    const wc = this.workCustomer;
    if (!wc) return;
    const view = this.npcLayer.viewOf(wc.npcId);
    if (!view) {
      if (wc.arrived) {
        this.workCustomer = null;
        this.cb.onWorkCustomerExited?.();
      } else if (!worldNpcs.hasLease(wc.npcId)) {
        // 租约在进场途中意外结束：通知场景重新申请，避免工单永久卡在「等待接待」
        const lostId = wc.npcId;
        this.workCustomer = null;
        this.cb.onWorkCustomerLost?.(lostId);
      }
      return;
    }
    if (!wc.arrived && !wc.leaving && view.placement.kind === 'act' && view.placement.leg.kind === 'act' && view.placement.leg.at.anchorId === 'm_queue_2') {
      wc.arrived = true;
      this.cb.onWorkCustomerArrived?.();
    }
  }

  /** 营业状态：打烊后室内转暗（入口保留安全照明），开门时恢复 */
  private applyLighting(): void {
    const open = this.isOpen();
    if (open === this.openState) return;
    this.openState = open;
    this.svgEl?.style.setProperty('--tw-dark', open ? '0' : '0.3');
    this.cb.onOpenStateChanged?.(open);
  }

  private get petWalking(): boolean {
    return (this.pet.motion.frameTravel?.screen ?? 0) > 0.01;
  }

  private petInPlayerRoom(): boolean {
    return marketRoomsAt(this.pet.motion) === marketRoomsAt(this.walker.pos);
  }

  private applyDomTransforms(): void {
    if (!this.svgEl) return;
    const walking = (this.walker.walking || this.handMoving) && !this.waitingForDoor && !this.seatVisual;
    // 49 号 §5：走和跑不再整身起伏，腿脚 / 手臂由步态（与脚印同一个相位）局部更新
    const seat = this.seatVisual;
    const gait = this.footprints?.gaitOf('player');
    this.renderer.update('player', {
      x: seat ? seat.x : this.walker.pos.x,
      y: seat ? seat.y : this.walker.pos.y,
      sortY: seat ? seat.sortY : this.walker.pos.y,
      facing: seat ? seat.facing : this.walker.facingDir,
      flipX: seat ? 1 : (this.walker.facingDir === 'left' ? -1 : 1),
      walking,
      jogging: !seat && this.walker.jogging,
      skipping: !seat && walking && this.walker.skipping,
      gait: walking || gait?.facing === this.walker.facingDir ? gait ?? null : null,
    });
    this.renderer.update('pet', {
      visible: this.petInPlayerRoom(),
      x: this.pet.motion.x,
      y: this.pet.motion.y,
      gait: this.footprints?.gaitOf('pet'),
      sortY: this.pet.motion.y,
      facing: this.pet.motion.facingDir,
      flipX: this.pet.motion.facingDir === 'left' ? -1 : 1,
      walking: this.petWalking,
    });
  }

  private syncDestRing(): void {
    if (!this.renderer.getLayer('ground-fx')) return;
    this.destRingEl ??= createDestRing(this.renderer);
    const dest = this.walker.dest ?? this.walker.pos;
    this.destRingEl.setAttribute('transform', `translate(${dest.x.toFixed(1)} ${dest.y.toFixed(1)})`);
  }

  private clearDestRing(): void {
    this.destRingEl?.remove();
    this.destRingEl = null;
  }
}

type PetFollowGate = 'gate_one_way_entry' | 'gate_checkout_exit';

function petFollowGateDef(gate: PetFollowGate) {
  const opening = MARKET_GATE_OPENINGS[gate];
  const def = doorDefForActor(createAutoDoorDef({
    id: gate,
    x: opening.linePos,
    y1: opening.spanMin,
    y2: opening.spanMax,
    ...('slant' in opening ? { slant: opening.slant } : {}),
  }), 'queued', PET_FOOTPRINT.radius);
  return { def, frame: doorLocalFrame(opening.axis) };
}

const petFollowGates = {
  gate_one_way_entry: petFollowGateDef('gate_one_way_entry'),
  gate_checkout_exit: petFollowGateDef('gate_checkout_exit'),
};

/** 主人已过购物闸时，宠物在门线来侧或仍占防夹净空都需要继续真实跟随。 */
export function petForceFollowAcrossGate(owner: Vec2, pet: Vec2, gate: PetFollowGate): boolean {
  const { def, frame } = petFollowGates[gate];
  const ownerLocal = frame.toLocal(owner);
  const petLocal = frame.toLocal(pet);
  const occupiesClearance = isInsideDoorway(def, { ...petLocal, heading: 0, speed: 0 });
  return ownerLocal.x > doorLineX(def, ownerLocal.y) + 8 &&
    (petLocal.x < doorLineX(def, petLocal.y) || occupiesClearance);
}

function nearerWaitSpot(pt: Vec2): 'warehouse' | 'restroom' | 'staff' {
  const openings = MARKET_GATE_OPENINGS;
  const positions = [
    ['warehouse', openings.gate_warehouse.petWait],
    ['restroom', openings.gate_restroom_men.petWait],
    ['restroom', openings.gate_restroom_women.petWait],
    ['staff', openings.gate_staff_link.petWait],
    ['staff', openings.gate_staff_link.petWaitInside],
    ['staff', openings.gate_staff_entry.petWait],
    ['staff', openings.gate_staff_entry.petWaitInside],
  ] as const;
  return [...positions].sort((a, b) => Math.hypot(pt.x - a[1].x, pt.y - a[1].y) - Math.hypot(pt.x - b[1].x, pt.y - b[1].y))[0][0];
}
