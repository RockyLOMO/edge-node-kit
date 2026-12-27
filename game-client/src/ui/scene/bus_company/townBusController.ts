/**
 * 48 号：小镇公交运行时（车辆节点、模拟生命周期、站点交互、乘车、司机班、灯光）。
 *
 * 分两层，都在这个文件里：
 * - TownBusCore：零 DOM 的业务编排——推进车辆模拟、消化事件、驱动 core/scene/busRideFlow 状态机、
 *   向服务端预约 / 付款 / 上车 / 下车 / 取消 / 交回司机任务、司机交接与跟车视角。钱和次数只听服务端的。
 *   它只通过 TownBusUiPort 把「该做什么」告诉界面层，所以可以用假的车辆模拟和假的网关在 Node 里单测。
 * - TownBusController：DOM / SVG 落地——每辆车一个 y 排序实体节点（屏外由 SceneRenderer 裁剪）、
 *   走 47 号公共面板的站牌 / 付款 / 驾驶座面板、乘车与司机 HUD、车内小视图、语音与字幕、跟车镜头。
 *
 * 没有每辆车的定时器或 rAF：全部挂在场景主循环的一个 tick 上。车辆模拟（core/scene/busSim.ts）由场景创建后传进来；
 * 停靠几何来自 core/scene/townProps 的同一份数据，这里不维护第二套坐标。
 */
import type { Game } from '../../../game';
import type { FacingDir, NpcUniform } from '../../../core/types';
import type { Vec2 } from '../../../core/home/roomNav';
import type { StreetBusQuestion } from '../../../core/scene/town/townLife';
import type { BusCommandDetailMap, BusPaymentModeDto, BusRideDto, BusRouteIdDto } from '../../../../../shared/protocol';
import {
  BUS_DEPOT_SEED,
  BUS_ROUTE_SEEDS,
  BUS_STOP_SEEDS,
  BUS_VEHICLE,
  busDoorAt,
  boardingDoor,
  type BusDriverCommand,
  type BusId,
  type BusNetwork,
  type BusRouteId,
  type BusSim,
  type BusSimActor,
  type BusSimEvent,
  type BusStopId,
  type BusVehicleState,
  type TransitParticipantPort,
} from '../../../core/scene/bus_company/busContracts';
import type { InteractionVoicePort } from '../../../core/interaction/lifecycle';
import { busLightingAt, busLightingKey, busLightsForPhase, type BusLightMode } from '../../../core/scene/bus_company/busLighting';
import type { WeatherCondition } from '../../../../../shared/weather/weather';
import {
  BusRideFlow,
  busDestinationsFrom,
  busDriverRefusalKey,
  type BusPayFacts,
  type BusRideEffect,
  type BusRideFlowState,
  type BusRidePanelView,
  type BusRideWalkTarget,
} from '../../../core/scene/bus_company/busRideFlow';
import { busArrivingSpeech, busNextStopSpeech, busStopSpeech, busSpeechId, busSpeechZh } from '../../../core/scene/bus_company/busSpeech';
import { BusVehicleView, driverLook, riderLook } from './busVehicleView';
import { BUS_VIEW_POSES, resolveBusViewPose, type BusViewPose } from '../../../core/scene/bus_company/busViewPose';
import { seatNodeFootY } from '../../../core/interaction/seats';
import { BUS_CABIN_MAP, BUS_DRIVER_SEAT, followingStop } from '../../../core/scene/bus_company/busCabinMap';
import { TransitSeatProjection } from '../../../core/scene/transit/transitCabin';
import { TransitDoorPassage, nextTransitRetry, transitLanding, type TransitLanding } from '../../../core/scene/transit/transitDoor';
import { busCabinScene } from '../../../renderers/bus_company/busCabinArt';
import { TransitCabinView } from '../transit/transitCabinView';
import { townWindowScene } from './townWindowScene';
import { busUniformFor, busWork, type BusDriverTaskState, type BusWorkState } from '../../../core/scene/bus_company/busWork';
import { findPairedPortal, preparePortalTransition } from '../../../core/scene/mapRegistry';
import { setPortalReturnTarget } from '../../../core/scene/navigation/portalReturn';
import { busStopAnchors48, type BusStopAnchors48 } from '../../../core/scene/town/townProps';
import { ROAD_CROSS_SECTION } from '../../../core/scene/town/townLayout';
import { HUMANOID_RADIUS } from '../../../core/scene/movement/actorFootprints';
import { npcCollisionOf, npcGridOf, TOWN_MAP } from '../../../core/scene/actor/npcRuntime';
import { ACTOR_WALK_SPEED } from '../../../core/scene/navigation/spatialAnchors';
import { TOWN_PROFILE_PEDESTRIAN } from '../../../core/scene/town/townSceneDef';
import { createBusSim, type BusSimHandle } from '../../../core/scene/bus_company/busSim';
import { compileBusNetwork } from '../../../core/scene/bus_company/busRoutes';
import { renderCharacterSVG, type ActorGesture } from '../../../renderers/actor/character';
import { renderPetSVG } from '../../../renderers/actor/pets';
import { makeId } from '../../../core/rng';
import { sumCash } from '../../../core/economy/currency';
import type { CharacterEquippedBagsView } from '../../../renderers/inventory/bagArt';
import { focusPointCamera2D } from '../../interaction/sceneCamera';
import { toast } from '../../feedback';
import { boardBusRide, cancelBusRide, completeBusDriverTask, finishBusRide, payBusRide, readActiveBusRide, readBusCard, reserveBusRide } from '../../../storage/busGateway';
import { isEconomyOnline } from '../../../storage/economyGateway';
import type { EntityInteractionPanel, LanguageMode, MenuProjection } from '../interaction/objectActionMenu';
import type { MotionCollisionContext, PetFollower, PlayerWalker, WalkDispatchStatus } from '../../../core/scene/movement/actorMovement';
import type { SceneRenderer } from '../rendering/sceneRenderer';
import type { SceneRuntime } from '../sceneRuntime';
import type { SceneScope } from '../../scope';
import type { NpcView } from '../actor/npcProjection';
import { sharedSvgTemplateCache } from '../rendering/svgCache';
import { BUS_ETA_SOON_MS, busDriverSeatPanel, busDriverWaitPanel, busEtaText, busStopPanel, type BusPanelTarget, type BusStopPanelFacts } from './busPanels';
import { BusDriverHud, busDriverStatusText, type BusDriverArt } from './busDriverHud';
import { BusRideHud } from './busRideHud';

/** 主角在车辆模拟里的乘车记录 id（一个角色同时只有一条乘车） */
export const PLAYER_RIDER_ID = 'player';
/** 车辆只关心这个半径以内的行人 / 宠物（前瞻最远约 230，再留余量） */
export const BUS_ACTOR_RADIUS = 340;
/** 巡检频率：等车 / 面板 ETA / 可点性 / 司机交接（毫秒） */
export const BUS_SWEEP_MS = 250;
const BUS_VIEW_MARGIN = Math.max(...BUS_VIEW_POSES.map(({ bounds: b }) =>
  Math.max(-b.offsetX, -b.offsetY, b.width + b.offsetX, b.height + b.offsetY)));

function vehiclePanelTarget(v: BusVehicleState): BusPanelTarget {
  const { bounds: box } = resolveBusViewPose(v.heading);
  return {
    targetId: 'bus_' + v.id, worldX: v.x + box.offsetX + box.width / 2, worldY: v.y + box.offsetY + box.height,
    worldWidth: box.width, worldHeight: box.height,
  };
}

function stoppedWithDoorOpen(v: BusVehicleState): boolean {
  return v.phase === 'boarding' && v.speed === 0 && v.doorOpen && v.atStop !== null;
}

/** A parked driver steps just outside the same right-hand door used at stops. */
function depotDoorStand(v: BusVehicleState): Vec2 {
  return busDoorAt(v, HUMANOID_RADIUS + BUS_VEHICLE.stopTolerance);
}
/** Wait beside the curb, never wander onto the vehicle lane while the player chooses a line. */
export function nearbyPlatform(anchors: Iterable<BusStopAnchors48>, player: Vec2): BusStopAnchors48 | null {
  for (const stop of anchors) {
    if (Math.abs(stop.wait.x - player.x) <= BUS_VEHICLE.length / 2 + BUS_VEHICLE.margin &&
        player.y >= stop.roadCenterY + ROAD_CROSS_SECTION.main.vehicleHalf &&
        player.y <= stop.wait.y + BUS_VEHICLE.width) return stop;
  }
  return null;
}

/** Only a ground tap on the platform lip means “stand on the pavement”. Keep road crossings intact. */
export function platformLanding(anchors: Iterable<BusStopAnchors48>, point: Vec2): Vec2 {
  const stop = nearbyPlatform(anchors, point);
  if (!stop || point.y < stop.roadCenterY + ROAD_CROSS_SECTION.main.vehicleHalf ||
      point.y > stop.laneY + BUS_VEHICLE.width / 2 + BUS_VEHICLE.margin + BUS_VEHICLE.stopTolerance) return point;
  const sign = BUS_STOP_SEEDS.find(seed => seed.id === stop.id)?.sign;
  return sign && point.x >= sign.x && point.x <= sign.x + sign.w ? { x: point.x, y: stop.wait.y } : point;
}
/** 车库交接没人接手、车恢复营运后，隔这么久再约一次（毫秒） */
const HANDOVER_REASK_MS = 5000;
/** 小镇一侧的车库门户 id（与 mapRegistry / busCompanySceneDef 的成对门户同名） */
const TOWN_DEPOT_PORTAL_ID = 'town_to_bus_depot';
/** 车库门口指示牌的脚点：连接道东侧的设施带上（车行扫掠面之外、人行道之外），牌面朝上 */
const DEPOT_SIGN = { x: 4292, y: 3974 } as const;
const SVG_NS = 'http://www.w3.org/2000/svg';

/** 这一点是否在任意一辆车的关心半径内（先比平方距离，不开方；车辆只有 4 辆） */
export function nearAnyBus(vehicles: readonly { readonly x: number; readonly y: number }[], x: number, y: number, radius = BUS_ACTOR_RADIUS): boolean {
  const r2 = radius * radius;
  for (let i = 0; i < vehicles.length; i++) {
    const dx = vehicles[i].x - x;
    const dy = vehicles[i].y - y;
    if (dx * dx + dy * dy <= r2) return true;
  }
  return false;
}

let townBusNetwork: BusNetwork | null = null;

/**
 * 小镇每次进场景新建一份车辆模拟并按绝对时间摆好初始位置。路网（车道 / 环线 / 车库路径）是静态的，
 * 连同它的整车扫掠审计只编译一次；编译不出合法路线时返回 null——小镇照常可玩，只是暂时没有公交。
 */
export function createTownBusSim(nowMs: number): TownBusSim | null {
  try {
    const network = (townBusNetwork ??= compileBusNetwork());
    return createBusSim({ network, nowMs });
  } catch (error) {
    console.error('[town-bus] 车辆模拟没有建起来，这一趟小镇里暂时没有公交', error);
    return null;
  }
}

/** 哪一类景物是公交站的设施（站牌 / 线路牌 / 候车亭）：小镇挂载景物时据此决定哪些可以点 */
export function isBusStopPropKind(kind: string): boolean {
  return kind === 'town.bus_stop' || kind === 'town.bus_route_board' || kind === 'town.bus_shelter';
}

const stopOf = (stopId: BusStopId) => BUS_STOP_SEEDS.find((s) => s.id === stopId) ?? BUS_STOP_SEEDS[0];
const routeOf = (routeId: BusRouteId) => BUS_ROUTE_SEEDS.find((r) => r.id === routeId) ?? BUS_ROUTE_SEEDS[0];
const lineNo = (routeId: BusRouteId): string => routeId.replace(/^bus_/, '');
const DRIVER_COMMAND_KEY: Readonly<Record<BusDriverCommand, string>> = {
  start: 'driver-start',
  stop_at_station: 'driver-stop',
  open_door: 'driver-open',
  close_door: 'driver-close',
  depart: 'driver-go',
};

// ───────────────────── 服务端网关端口 ─────────────────────

type GatewayCommand = 'reserve_bus_ride' | 'pay_bus_ride' | 'board_bus_ride' | 'finish_bus_ride' | 'cancel_bus_ride' | 'complete_bus_work_task';
export type BusGatewayOutcome<K extends GatewayCommand> =
  | { readonly ok: true; readonly detail: BusCommandDetailMap[K] }
  | { readonly ok: false; readonly offline: boolean; readonly code: string; readonly messageEn: string; readonly messageZh: string };

/** 公交的权威命令（服务端执行；失败原样返回，本地不垫付、不退款、不发工资） */
export interface BusGatewayPort {
  reserve(leg: { readonly rideId: string; readonly busId: string; readonly routeId: BusRouteIdDto; readonly fromStop: string; readonly toStop: string }): Promise<BusGatewayOutcome<'reserve_bus_ride'>>;
  pay(rideId: string, mode: BusPaymentModeDto): Promise<BusGatewayOutcome<'pay_bus_ride'>>;
  board(rideId: string): Promise<BusGatewayOutcome<'board_bus_ride'>>;
  finish(rideId: string, stopId: string): Promise<BusGatewayOutcome<'finish_bus_ride'>>;
  cancel(rideId: string): Promise<BusGatewayOutcome<'cancel_bus_ride'>>;
  completeDriverTask(taskId: string, stopsServed: readonly string[], busId: string): Promise<BusGatewayOutcome<'complete_bus_work_task'>>;
  readCard(): Promise<{ readonly ok: true; readonly rides: number | null } | { readonly ok: false; readonly offline: boolean }>;
  readActiveRide(): Promise<{ readonly ok: true; readonly ride: BusRideDto | null } | { readonly ok: false; readonly offline: boolean }>;
}

// ───────────────────── 界面端口 ─────────────────────

/** 点一辆停稳开门的车会做什么 */
export type BusTapAction = 'ride' | 'seat' | 'wait';

/** 核心层只发意图，界面层去落地 */
export interface TownBusUiPort {
  walk(stopId: BusStopId, to: BusRideWalkTarget): void;
  atBoardingPoint(stopId: BusStopId): boolean;
  walkToBus(busId: BusId, onArrive: () => void, onCancel?: () => void): void;
  crossThreshold(bus: BusVehicleState, done: (reached: boolean) => void): void;
  stopWalk(): void;
  panel(view: BusRidePanelView): void;
  /**
   * 等车面板开着时只改「下一班」那一行的文字，不重画整个面板。返回 true = 改成了；
   * false = 面板已经关了或没有这一行，核心层会改走 panel('waiting')
   */
  setEta?(en: string, zh: string): boolean;
  /** 点了车身：上车流程 / 坐上驾驶座 / 等自己的车 */
  busTap(busId: BusId, action: Exclude<BusTapAction, 'ride'>): void;
  /** 人物离地进车（aboard），或在某站下车点 / 车库通道落地 */
  ground(aboard: boolean, at: { readonly stopId: BusStopId } | { readonly depotBusId: BusId } | null, landing?: TransitLanding): void;
  riderLanding(stopId: BusStopId, riderId: string, nearby: boolean, reserved: readonly TransitLanding[]): TransitLanding | null;
  residentAboard(npcId: string): void;
  /** 播报一句公交语音（逻辑语音 id + 中文字幕） */
  say(speechId: string, zh: string): void;
  /** 地面上的主角做一个真实手势（付现金 = 递钱，刷卡 = 捏着公交卡）；undefined = 收回 */
  gesture(g: Exclude<ActorGesture, 'none'> | undefined): void;
  /** 跟车视角开关变了 */
  follow(on: boolean): void;
  /** 跟车中：把镜头目标放到这辆车上 */
  followCamera(busId: BusId): void;
  toast(en: string, zh: string, kind: 'info' | 'success'): void;
  /** 状态变了：重画 HUD / 状态条 / 车辆可点性 */
  refresh(): void;
  /** 巡检：收尾不再属于公交的面板标记 */
  sweep(): void;
}

interface DriverSession {
  readonly taskId: string;
  readonly routeId: BusRouteId;
  readonly wage: number;
  readonly busId: BusId;
  /** awaiting = 去指定地点等交接；ready = 车已停稳开门等着；seated = 主角在驾驶座 */
  phase: 'awaiting' | 'ready' | 'seated';
  /** 交接地点：车库（车回库待命）或公交公司站（2 路车到站时直接交接） */
  readonly where: 'depot' | 'stop';
  /** 主角驾驶期间实际开门停靠过的站（按顺序） */
  readonly stopsServed: BusStopId[];
  yielding: boolean;
  completing: boolean;
  /** 上一次约车回库交接的时刻（毫秒）：没人接手、车恢复营运后隔几秒再约一次 */
  lastHandoverAt: number;
  /** 这辆车最近一次驶离的站：跑完一圈后主角从这里下车 */
  lastStop: BusStopId | null;
}

/** 车辆模拟：公共契约的 BusSim；带 holdDoor 的实现在上 / 下车事务期间可以按住车门（没有就不按） */
export type TownBusSim = BusSim & Partial<Pick<BusSimHandle, 'holdDoor'>>;

export interface TownBusCoreOptions {
  readonly participants?: TransitParticipantPort;
  readonly sim: TownBusSim;
  readonly gateway: BusGatewayPort;
  readonly ui: TownBusUiPort;
  /** 岗位会话（默认是全局的 busWork） */
  readonly work?: { get(): BusWorkState; bindDriverBus(busId: string): void; endDriver(): void };
  /** 随身钱包里的星星币 */
  readonly walletCoins: () => number;
  /** 客户端此刻能不能联网提交 */
  readonly online: () => boolean;
}

export class TownBusCore {
  private readonly participants?: TransitParticipantPort;
  private readonly boardedAt = new Map<BusId, BusStopId>();
  private readonly approachingResidents = new Map<BusId, string>();
  private approachingBus: BusId | null = null;
  private readonly riderDestinations = new Map<string, BusStopId>();
  /** Retained only between the simulation's check and delivery of its same-frame event. */
  private readonly landings = new Map<string, TransitLanding>();
  private manualExit?: { stop: BusStopId; wait: number; delay: number };
  private crowded: BusStopId | null = null;
  private readonly sim: TownBusSim;
  private readonly gateway: BusGatewayPort;
  private readonly ui: TownBusUiPort;
  private readonly work: NonNullable<TownBusCoreOptions['work']>;
  private readonly walletCoins: () => number;
  private readonly onlineProbe: () => boolean;
  private readonly flow = new BusRideFlow();
  private cardRides: number | null = null;
  private onlineNow = true;
  private followOn = false;
  private driver: DriverSession | null = null;
  private sweepElapsedMs = 0;
  private lastEta: number | null = null;
  private comingSaid = '';
  /** 等车面板此刻是不是开着（用户关掉后只留状态条，ETA 变化不再把它弹回来） */
  private waitingPanel = false;
  private nowMs = 0;
  /** 此刻被我们按住车门的车（正在付款 / 刚递出付款面板）：车等人，不在用户点付款时关门 */
  private heldBus: BusId | null = null;
  /** 还没能交还给 NPC 的车：车辆模拟只允许车停稳后换司机，车还在走就每帧再试一次 */
  private releasePending: BusId | null = null;
  private disposed = false;

  constructor(opts: TownBusCoreOptions) {
    this.participants = opts.participants;
    this.sim = opts.sim;
    this.gateway = opts.gateway;
    this.ui = opts.ui;
    this.work = opts.work ?? busWork;
    this.walletCoins = opts.walletCoins;
    this.onlineProbe = opts.online;
    this.sim.setLandingGuard((bus, rider, commit, nearby) => this.reserveLanding(bus, rider, commit, nearby));
  }

  // ───────────────────── 只读状态 ─────────────────────

  get flowState(): BusRideFlowState {
    return this.flow.state;
  }

  /** 主角在车上当乘客（离地、不走路、不产脚印） */
  get riding(): boolean {
    return this.flow.aboard;
  }

  get crowdedStop(): BusStopId | null {
    return this.crowded;
  }

  get driving(): boolean {
    return this.driver?.phase === 'seated';
  }

  /** 主角此刻所在的车（乘车或驾驶）；不在车上为 null */
  get busId(): BusId | null {
    if (this.driving) return this.driver!.busId;
    return this.flow.aboard ? this.flow.state.busId : null;
  }

  get follow(): boolean {
    return this.followOn;
  }

  get card(): number | null {
    return this.cardRides;
  }

  /** 客户端此刻能不能联网付款（离线只看不付）：既看最近一次请求的结果，也看当下的联网状态 */
  get online(): boolean {
    return this.onlineNow && this.onlineProbe();
  }

  get driverSession(): Readonly<DriverSession> | null {
    return this.driver;
  }

  /** 给面板 / 状态条：所选线路下一班多久到这一站；今天不再有车为 null */
  nextEta(stopId: BusStopId, routeId: BusRouteId): number | null {
    const list = this.sim.nextArrivals(stopId);
    let best: number | null = null;
    for (let i = 0; i < list.length; i++) {
      if (list[i].routeId !== routeId) continue;
      if (best === null || list[i].etaMs < best) best = list[i].etaMs;
    }
    return best;
  }

  /** 点了这辆停稳开门的车会怎样（null = 这辆车现在不可点） */
  busTapAction(busId: BusId): BusTapAction | null {
    if (this.riding || this.driving) return null;
    const v = this.sim.vehicle(busId);
    if (!v || v.speed !== 0) return null;
    const d = this.driver;
    if (d && d.phase !== 'seated') {
      // 车库车位上待命的车不要求开着门（它在等人接手）；公司站交接要停稳开门
      if (d.busId === busId && d.phase === 'ready' && (v.phase === 'ready' || (stoppedWithDoorOpen(v) && v.atStop === 'bus_company'))) return 'seat';
      return stoppedWithDoorOpen(v) ? 'wait' : null;
    }
    if (!stoppedWithDoorOpen(v)) return null;
    const phase = this.flow.state.phase;
    if (phase === 'leftover' || phase === 'alighting' || phase === 'paying') return null;
    return v.atStop ? 'ride' : null;
  }

  /** 司机任务还没交接时，界面上该让主角去哪等 */
  driverWaitHint(): { readonly en: string; readonly zh: string } {
    const d = this.driver;
    if (!d) return { en: '', zh: '' };
    const n = lineNo(d.routeId);
    if (d.phase === 'ready') {
      return d.where === 'depot'
        ? { en: `Your Line ${n} bus is waiting in the depot. Tap it to take the driver seat.`, zh: `你的 ${n} 路车在车库里等着了，点它坐上驾驶座。` }
        : { en: `Your Line ${n} bus is at the Bus Company stop. Tap it to take the driver seat.`, zh: `你的 ${n} 路车停在公交公司站了，点它坐上驾驶座。` };
    }
    return d.where === 'depot'
      ? { en: `Wait at the depot gate. Your Line ${n} bus is coming back for you.`, zh: `请到车库门口等：你的 ${n} 路车正开回来交接。` }
      : { en: `Wait at the Bus Company stop. Your Line ${n} bus is on its way.`, zh: `请到公交公司站等：你的 ${n} 路车很快就到。` };
  }

  // ───────────────────── 生命周期 ─────────────────────

  /** 进场景：按绝对时间重算车辆初始位置，读一次公交卡与进行中的乘车，同步司机任务 */
  start(nowMs: number): void {
    this.onlineNow = this.onlineProbe();
    this.sim.setNow(nowMs);
    this.sim.reset(nowMs);
    this.syncDriverTask();
    void this.loadProjection();
  }

  /** 离开场景：司机立刻交还给 NPC；手上的任务留在 busWork 里，回调度板可以接着跑 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.sim.setLandingGuard(null);
    this.landings.clear();
    this.manualExit = undefined;
    if (this.participants) {
      const transfers = [];
      for (const [npcId, stopId] of this.riderDestinations) {
        const id = this.sim.riderBus(npcId);
        const remainingMs = id ? this.sim.etaMs(id, stopId) : null;
        if (remainingMs !== null) transfers.push({ npcId, stopId, remainingMs });
      }
      this.participants.ridersDetached(transfers);
      this.riderDestinations.clear();
    }
    this.approachingResidents.clear();
    this.approachingBus = null;
    this.boardedAt.clear();
    this.holdDoor(null);
    if (this.driving) this.sim.setDriver(this.driver!.busId, 'npc');
  }

  /** 场景主循环每帧调用一次（没有别的心跳） */
  tick(dtMs: number, nowMs: number, actors: readonly BusSimActor[]): void {
    if (this.disposed) return;
    // The world clock may be pinned for the day schedule, while the real bus and walker keep moving.
    // Throttle inspection on that same frame. A clock jump triggers one inspection, never catch-up ticks.
    this.sweepElapsedMs += Math.max(0, dtMs, nowMs - this.nowMs);
    this.nowMs = nowMs;
    this.sim.setNow(nowMs);
    const events = this.sim.step(dtMs, actors);
    for (let i = 0; i < events.length; i++) this.onEvent(events[i]);
    if (this.manualExit && (this.manualExit.wait -= dtMs) <= 0) this.tryGetOff();
    this.retryDriverRelease();
    if (this.sweepElapsedMs >= BUS_SWEEP_MS) {
      this.sweepElapsedMs = 0;
      this.sweep();
    }
    const bus = this.busId;
    if (this.followOn && bus) this.ui.followCamera(bus);
  }

  // ───────────────────── 用户意图 ─────────────────────

  /** 点站牌 / 线路牌 / 候车亭 */
  tapStop(stopId: BusStopId): void {
    if (this.riding || this.driving) return;
    this.run(this.flow.tapStop(stopId));
  }

  tapBus(busId: BusId): void {
    const action = this.busTapAction(busId);
    if (!action) return;
    if (action === 'ride') {
      const v = this.sim.vehicle(busId);
      this.releaseApproach(busId);
      if (v?.atStop) this.run(this.flow.tapBus(busId, v.atStop));
      return;
    }
    this.ui.busTap(busId, action);
  }

  walkArrived(): void {
    this.run(this.flow.walkArrived());
  }

  walkCancelled(): void {
    this.run(this.flow.walkCancelled());
  }

  chooseLine(routeId: BusRouteId): void {
    this.run(this.flow.chooseLine(routeId));
  }

  chooseDestination(toStop: BusStopId): void {
    this.run(this.flow.chooseDestination(toStop));
  }

  /** 用户把面板关了 */
  panelClosed(): void {
    this.waitingPanel = false;
    this.run(this.flow.panelClosed());
  }

  /** 状态条上的「不等了」 */
  stopWaiting(): void {
    this.run(this.flow.stopWaiting());
  }

  /** 付款面板上的两个按钮（现金 / 刷卡）：付款永远由用户这一下点击发起 */
  pay(mode: 'cash' | 'card'): void {
    const s = this.flow.state;
    if (this.approachingBus || (s.stopId && !this.ui.atBoardingPoint(s.stopId))) return;
    const res = this.flow.pay(mode, this.payFacts(), makeId('ride'));
    if (res.ok) {
      // 47 号的真实手势：付现金时递钱、刷卡时手里捏着公交卡，付完（或上车离地）收回
      this.ui.gesture(mode === 'cash' ? 'offer_cash' : 'tap_card');
      this.say(mode === 'cash' ? 'pay-cash' : 'pay-card');
    }
    this.run(res.effects);
  }

  getOff(): void {
    if (!this.manualExit) this.tryGetOff();
  }

  private tryGetOff(): void {
    const s = this.flow.state;
    const bus = s.busId && this.sim.vehicle(s.busId);
    if (!bus || !this.riding || !s.doorsAt || s.doorsAt !== bus.atStop || !stoppedWithDoorOpen(bus) ||
        this.sim.riderBus(PLAYER_RIDER_ID) !== bus.id || (this.manualExit && this.manualExit.stop !== s.doorsAt)) {
      this.manualExit = undefined;
      return;
    }
    // An intermediate stop may already have an incoming walker. Let them turn back before
    // checking the passenger's exit path, then keep this door clear through every retry.
    this.releaseApproach(bus.id);
    if (!this.reserveLanding(bus, PLAYER_RIDER_ID, true, !!this.manualExit)) {
      const delay = nextTransitRetry(this.manualExit?.delay);
      this.manualExit = { stop: s.doorsAt, delay, wait: delay };
      this.ui.refresh();
      return;
    }
    this.run(this.flow.getOff());
  }

  private reserveLanding(bus: BusVehicleState, rider: string, commit: boolean, nearby: boolean): boolean {
    if (!bus.atStop || !stoppedWithDoorOpen(bus)) return false;
    const landing = this.ui.riderLanding(bus.atStop, rider, nearby, [...this.landings.values()]);
    if (rider === PLAYER_RIDER_ID) this.crowded = landing ? null : bus.atStop;
    if (!landing) return false;
    if (commit) this.landings.set(rider, landing);
    return true;
  }

  toggleFollow(): void {
    if (!this.busId) return;
    this.followOn = !this.followOn;
    this.ui.follow(this.followOn);
    this.say(this.followOn ? 'follow-on' : 'follow-off');
  }

  /** 用户拖动了镜头：跟车视角立刻松开（可再点回来） */
  releaseFollow(): void {
    if (!this.followOn) return;
    this.followOn = false;
    this.ui.follow(false);
    this.say('follow-off');
  }

  /** 状态条上了结上次留下的乘车（取消并退钱 / 已在车上的按目的站下车） */
  resolveLeftover(): void {
    this.run(this.flow.resolveLeftover());
  }

  // ───────────────────── 司机班 ─────────────────────

  /** 任务在、还没有交接会话：绑定一辆实际的车并告诉主角去哪等（巡检时也会调） */
  syncDriverTask(): void {
    const task = this.work.get().driverTask;
    const d = this.driver;
    if (d) {
      // 任务被交回 / 作废（busWork 变了）：司机立刻交还给 NPC，不留一个没有任务的司机
      if (!task || task.taskId !== d.taskId) {
        if (d.phase === 'seated') this.standDown(d.busId);
        else {
          this.driver = null;
          this.ui.refresh();
        }
      } else if (d.where === 'depot' && d.phase === 'ready' && this.sim.vehicle(d.busId)?.phase !== 'ready') {
        // 约好的车在车位上等人，超时没人接手就恢复营运开走了（模拟自带超时）：回到「去车库门口等」
        d.phase = 'awaiting';
        this.ui.refresh();
      } else if (d.phase === 'awaiting' && d.where === 'depot' && this.nowMs - d.lastHandoverAt > HANDOVER_REASK_MS && !this.sim.vehicle(d.busId)?.handover) {
        // 隔几秒再约一次，主角还在等
        d.lastHandoverAt = this.nowMs;
        this.sim.requestDepotHandover(d.busId);
      }
      return;
    }
    if (task?.routeId) this.beginDriverTask(task);
  }

  /** 面板上的「坐上驾驶座」：先走到车门，到了才坐下 */
  takeDriverSeat(busId: BusId): void {
    const d = this.driver;
    if (!d || d.phase !== 'ready' || d.busId !== busId) return;
    if (this.busTapAction(busId) !== 'seat') return;
    this.releaseApproach(busId);
    this.ui.walkToBus(busId, () => this.seat(busId));
  }

  /** 驾驶卡上的五个按钮：只是下达意图，公共安全控制器照常生效；被拒绝只说提示语 */
  driverCommand(cmd: BusDriverCommand): void {
    const d = this.driver;
    if (!d || d.phase !== 'seated') return;
    const res = this.sim.command(d.busId, cmd);
    if (res.ok) this.say(DRIVER_COMMAND_KEY[cmd]);
    else this.say(busDriverRefusalKey(cmd, res.reason));
  }

  // ───────────────────── 内部：事件 ─────────────────────

  private onEvent(ev: BusSimEvent): void {
    switch (ev.type) {
      case 'arrive': {
        const s = this.flow.state;
        const here = (s.phase === 'waiting' || s.phase === 'boarding') && s.stopId === ev.stopId && s.routeId === this.sim.vehicle(ev.busId)?.routeId;
        if (here || (this.riding && s.busId === ev.busId)) this.saySpeech(busArrivingSpeech(ev.stopId));
        break;
      }
      case 'doors_open': {
        const s = this.flow.state;
        if (this.riding && s.busId === ev.busId && this.crowded !== ev.stopId) this.crowded = null;
        if (s.busId === ev.busId) this.run(this.flow.doorsOpen(ev.busId, ev.stopId));
        if (s.phase === 'waiting' && s.stopId === ev.stopId && s.routeId === this.sim.vehicle(ev.busId)?.routeId) this.offerBus(ev.busId);
        const d = this.driver;
        if (d) {
          if (d.phase === 'awaiting' && d.where === 'stop' && d.busId === ev.busId && ev.stopId === 'bus_company') d.phase = 'ready';
          else if (d.phase === 'seated' && d.busId === ev.busId && d.stopsServed[d.stopsServed.length - 1] !== ev.stopId) d.stopsServed.push(ev.stopId);
        }
        this.dropStaleRider();
        this.ui.refresh();
        break;
      }
      case 'doors_close':
        this.releaseApproach(ev.busId);
        this.boardedAt.delete(ev.busId);
        this.doorsClosedAt(ev.busId, ev.stopId);
        this.handoverBusGone(ev.busId);
        break;
      case 'depart': {
        this.releaseApproach(ev.busId);
        const s = this.flow.state;
        const driving = this.driver;
        if (driving && driving.phase === 'seated' && driving.busId === ev.busId) driving.lastStop = ev.stopId;
        if (this.riding && s.busId === ev.busId) {
          this.run(this.flow.departed(ev.busId, ev.stopId));
          const next = this.sim.vehicle(ev.busId)?.nextStop;
          if (next) this.saySpeech(busNextStopSpeech(next));
        } else {
          this.doorsClosedAt(ev.busId, ev.stopId);
        }
        this.handoverBusGone(ev.busId);
        break;
      }
      case 'auto_alight':
        if (ev.riderId === PLAYER_RIDER_ID) this.run(this.flow.autoAlighted(ev.busId, ev.stopId));
        else {
          this.riderDestinations.delete(ev.riderId);
          this.participants?.riderAlighted(ev.riderId, ev.stopId, this.landings.get(ev.riderId)?.point);
          this.landings.delete(ev.riderId);
        }
        break;
      case 'stop_missed':
        // 错过进站时机：系统自己柔和减速对准，只提示、不判失败
        if (this.driving && this.driver!.busId === ev.busId) this.say('driver-late');
        break;
      case 'yield':
        if (this.driving && this.driver!.busId === ev.busId && !this.driver!.yielding) {
          this.driver!.yielding = true;
          this.say('driver-yield');
        }
        break;
      case 'resume':
        if (this.driver?.busId === ev.busId) this.driver.yielding = false;
        break;
      case 'loop_complete':
        if (ev.driver === 'player' && this.driving && this.driver!.busId === ev.busId) void this.completeLoop(ev.busId);
        break;
      case 'handover_ready':
        if (this.driver?.phase === 'awaiting' && this.driver.busId === ev.busId) {
          this.driver.phase = 'ready';
          this.ui.refresh();
        }
        break;
      case 'park':
        break;
    }
  }

  /** 公司站交接的车开走了、主角没来得及上车：回到「去站上等」，下一趟到站再交接 */
  private handoverBusGone(busId: BusId): void {
    const d = this.driver;
    if (d && d.phase === 'ready' && d.where === 'stop' && d.busId === busId) d.phase = 'awaiting';
  }

  private doorsClosedAt(busId: BusId, stopId: BusStopId): void {
    const s = this.flow.state;
    if (busId === s.busId) this.manualExit = undefined;
    if (s.busId === busId || (s.stopId === stopId && (s.phase === 'waiting' || s.phase === 'boarding' || s.phase === 'paying'))) {
      this.run(this.flow.doorsClosed());
    }
  }

  /** 所选线路的车在这一站停稳开门：递出付款面板（状态机保证一次停靠只递一次） */
  private offerBus(busId: BusId): void {
    const bus = this.sim.vehicle(busId);
    if (!bus?.atStop || !stoppedWithDoorOpen(bus) || this.sim.canBoard(busId, bus.atStop).reason === 'alighting') return;
    const effects = this.flow.busHere(busId, { serviceOpen: this.sim.isServiceOpen(), seatsLeft: this.seatsLeft(busId) });
    const s = this.flow.state;
    if (!effects.length || s.phase !== 'boarding' || !s.stopId) return this.run(effects);
    this.releaseApproach(busId);
    if (this.ui.atBoardingPoint(s.stopId)) return this.run(effects);
    // A route chosen at the sign still needs a real walk from the queue to the same doorway.
    const stopId = s.stopId;
    this.approachingBus = busId;
    this.holdDoor(busId);
    const finish = (arrived: boolean) => {
      if (this.disposed || this.approachingBus !== busId) return;
      this.approachingBus = null;
      const v = this.sim.vehicle(busId);
      if (!v || !stoppedWithDoorOpen(v) || v.atStop !== stopId) return this.run(this.flow.doorsClosed());
      this.run(arrived && this.ui.atBoardingPoint(stopId) ? effects : this.flow.panelClosed());
    };
    this.ui.walkToBus(busId, () => finish(true), () => finish(false));
  }

  private seatsLeft(busId: BusId): number {
    const v = this.sim.vehicle(busId);
    return v ? BUS_VEHICLE.seats - v.riders.length : 0;
  }

  private releaseApproach(busId: BusId): void {
    if (this.approachingResidents.delete(busId)) this.participants?.cancelBusApproach(busId);
  }

  /** 下客事件先完成。每车只引导一人到门前，真实到达后再占座和交接，居民绝不延长停站。 */
  private boardWaitingResidents(): void {
    const people = this.participants;
    if (!people) return;
    const s = this.flow.state;
    for (const bus of this.sim.vehicles) {
      const stop = bus.atStop;
      if (!stop || !stoppedWithDoorOpen(bus) || this.boardedAt.get(bus.id) === stop ||
          !this.sim.isServiceOpen() || bus.riders.length >= BUS_VEHICLE.seats - 1 || !this.sim.canBoard(bus.id, stop).ok ||
          (s.busId === bus.id && (this.manualExit || s.phase === 'paying' || s.phase === 'boarding' || s.phase === 'walking' || s.phase === 'choosing'))) {
        this.releaseApproach(bus.id);
        continue;
      }
      const approaching = this.approachingResidents.get(bus.id);
      let walking = false;
      for (const { npcId, from, to, routeId } of people.waitingRiders()) {
        if (approaching && approaching !== npcId) continue;
        if (routeId !== bus.routeId || from !== stop || !busDestinationsFrom(routeId, stop).includes(to)) continue;
        if (npcId === PLAYER_RIDER_ID || this.sim.riderBus(npcId)) continue;
        const outcome = people.approachBusDoor(npcId, bus);
        if (outcome === 'blocked') continue;
        this.approachingResidents.set(bus.id, npcId);
        if (outcome === 'walking') { walking = true; break; }
        if (!this.sim.board(bus.id, npcId).ok) break;
        if (!this.sim.setRiderDestination(bus.id, npcId, to, 'open').ok || !people.riderBoarded(npcId, bus.id)) {
          this.sim.alight(bus.id, npcId);
          break;
        }
        this.approachingResidents.delete(bus.id);
        this.ui.residentAboard(npcId);
        this.boardedAt.set(bus.id, stop);
        this.riderDestinations.set(npcId, to);
        break;
      }
      if (!walking) this.releaseApproach(bus.id);
    }
  }

  // ───────────────────── 内部：巡检 ─────────────────────

  private sweep(): void {
    const s = this.flow.state;
    if (s.phase === 'waiting' && s.stopId && s.routeId) {
      // 车已经在站上（点车身进来的、刚选完目的地的）就立刻递面板；开走了就清掉这一趟的记录
      const open = this.busOpenAt(s.stopId, s.routeId);
      if (open) this.offerBus(open.id);
      else this.run(this.flow.busGone());
      const eta = this.nextEta(s.stopId, s.routeId);
      const comingKey = `${s.stopId}|${s.routeId}`;
      if (eta !== null && eta < BUS_ETA_SOON_MS && this.comingSaid !== comingKey) {
        this.comingSaid = comingKey;
        this.say('bus-coming');
      }
      if (eta !== this.lastEta) {
        this.lastEta = eta;
        // 用户关掉了等车面板就只留状态条（状态条在 refresh 里重画），不把面板弹回来。
        // 面板开着：到站预计逐秒在变，只改「下一班」那一行的文字，不整块重画——
        // 整块重画会换掉按钮节点，正按着「不等了」的那根手指会点空
        if (this.waitingPanel) {
          const text = busEtaText(eta);
          if (this.ui.setEta?.(text.en, text.zh) !== true) this.ui.panel('waiting');
        }
      }
    } else if ((s.phase === 'boarding' || s.phase === 'paying') && s.busId) {
      const v = this.sim.vehicle(s.busId);
      if (!v || !stoppedWithDoorOpen(v) || v.atStop !== s.stopId) this.run(this.flow.doorsClosed());
    }
    this.syncDriverTask();
    this.dropStaleRider();
    this.boardWaitingResidents();
    this.holdDoor(this.heldBusId());
    this.ui.sweep();
    this.ui.refresh();
  }

  /**
   * 要按住车门的那辆车：主角点了这辆车，正在走过来、在车门口选目的站、选完了在车门边等它递付款面板，
   * 或者付款面板开着、付款在途。这段时间车不关门窗（模拟里最长等 dwellHoldMaxMs），不会孩子还没选完车就开走；
   * 事情了结（上车、被拒、关面板、车开走）就松开。从站牌进来的等车（没有锁定哪一辆）不按任何车的门。
   */
  private heldBusId(): BusId | null {
    const s = this.flow.state;
    return s.busId && (s.phase === 'walking' || s.phase === 'choosing' || s.phase === 'waiting' || s.phase === 'boarding' || s.phase === 'paying') ? s.busId : null;
  }

  /** 按住这辆车的车门；同一辆车不重复下命令 */
  private holdDoor(busId: BusId | null): void {
    if (busId === this.heldBus) return;
    if (this.heldBus) this.sim.holdDoor?.(this.heldBus, false);
    this.heldBus = busId;
    if (busId) this.sim.holdDoor?.(busId, true);
  }

  private busOpenAt(stopId: BusStopId, routeId: BusRouteId): BusVehicleState | null {
    const list = this.sim.vehicles;
    for (let i = 0; i < list.length; i++) {
      const v = list[i];
      if (v.routeId === routeId && v.atStop === stopId && stoppedWithDoorOpen(v)) return v;
    }
    return null;
  }

  // ───────────────────── 内部：状态机效果 ─────────────────────

  private run(effects: readonly BusRideEffect[]): void {
    if (!effects.length) return;
    if (this.approachingBus && this.flow.state.phase !== 'boarding') {
      this.approachingBus = null;
      this.ui.stopWalk();
    }
    for (let i = 0; i < effects.length; i++) {
      const e = effects[i];
      switch (e.type) {
        case 'walk': this.ui.walk(e.stopId, e.to); break;
        case 'stopWalk': this.ui.stopWalk(); break;
        case 'panel':
          this.waitingPanel = e.view === 'waiting';
          this.ui.panel(e.view);
          break;
        case 'say': this.say(e.key); break;
        case 'reserve': void this.reserve(e.attempt, e.rideId); break;
        case 'pay': void this.payRide(e.attempt, e.rideId, e.mode); break;
        case 'simBoard': this.crossThreshold(); break;
        case 'board': void this.board(e.attempt, e.rideId); break;
        case 'simAlight': this.simAlight(); break;
        case 'cancel': void this.cancel(e.rideId, e.refund); break;
        case 'finish': void this.finish(e.rideId, e.stopId); break;
        case 'ground':
          // 上车：跟车视角默认开（48 号 §11.7）；下车：镜头交还给用户
          this.ui.gesture(undefined);
          this.followOn = e.aboard;
          this.manualExit = undefined;
          this.crowded = null;
          this.ui.ground(e.aboard, e.aboard || !e.stopId ? null : { stopId: e.stopId }, this.landings.get(PLAYER_RIDER_ID));
          this.landings.delete(PLAYER_RIDER_ID);
          this.ui.follow(e.aboard);
          break;
      }
    }
    // 有人在车门这儿（走过来、选目的站、付款面板开着、付款在途）：按住这辆车的车门
    this.holdDoor(this.heldBusId());
    this.ui.refresh();
  }

  private payFacts(): BusPayFacts {
    const busId = this.flow.state.busId;
    return {
      offline: !this.online,
      serviceOpen: this.sim.isServiceOpen(),
      seatsLeft: busId ? this.seatsLeft(busId) : 0,
      cardRides: this.cardRides,
      walletCoins: this.walletCoins(),
    };
  }

  private failKey(res: { readonly offline: boolean; readonly code: string; readonly messageEn: string }): string {
    if (res.offline) return 'offline';
    // 服务端明确拒绝：原因由界面原样轻提示（没有对应的固定对白就不说）
    return /insufficient|coin|money/i.test(`${res.code} ${res.messageEn}`) ? 'no-money' : '';
  }

  /** 网关结果回来之后的共同收尾：记住在线状态；被明确拒绝的把服务端原话轻提示出来 */
  private settled<K extends GatewayCommand>(res: BusGatewayOutcome<K>): void {
    this.onlineNow = res.ok || !res.offline;
    if (!res.ok && !res.offline) this.ui.toast(res.messageEn, res.messageZh, 'info');
  }

  private async loadProjection(): Promise<void> {
    const [card, ride] = await Promise.all([this.gateway.readCard(), this.gateway.readActiveRide()]);
    if (this.disposed) return;
    this.onlineNow = card.ok || ride.ok || !card.offline;
    if (card.ok) this.cardRides = card.rides;
    if (ride.ok) {
      const r = ride.ride;
      // 只认还没了结的乘车（预约 / 已付 / 在车上）；已下车、已取消的不算
      if (r && (r.status === 'reserved' || r.status === 'paid' || r.status === 'aboard')) {
        this.run(this.flow.setLeftover({ rideId: r.rideId, status: r.status, busId: r.busId, routeId: r.routeId, fromStop: r.fromStop, toStop: r.toStop }));
      }
    }
    this.ui.refresh();
  }

  private async reserve(attempt: number, rideId: string): Promise<void> {
    const s = this.flow.state;
    if (!s.busId || !s.routeId || !s.stopId || !s.toStop) return;
    const res = await this.gateway.reserve({ rideId, busId: s.busId, routeId: s.routeId, fromStop: s.stopId, toStop: s.toStop });
    if (this.disposed) return;
    this.settled(res);
    this.run(this.flow.reserved(attempt, res.ok, res.ok ? '' : this.failKey(res)));
  }

  private async payRide(attempt: number, rideId: string, mode: BusPaymentModeDto): Promise<void> {
    const res = await this.gateway.pay(rideId, mode);
    if (this.disposed) return;
    this.settled(res);
    if (res.ok && res.detail.cardRides !== null) this.cardRides = res.detail.cardRides;
    this.run(this.flow.paid(attempt, res.ok, res.ok ? '' : this.failKey(res)));
  }

  /** 在车辆模拟里占座并设目的地；门刚好关上 / 满员 / 座位还没放掉会失败（已付的钱随即原路退） */
  private crossThreshold(): void {
    const s = this.flow.state;
    const bus = s.busId && this.sim.vehicle(s.busId);
    const { stopId, toStop, rideId } = s;
    if (!bus || !stopId || !toStop || !stoppedWithDoorOpen(bus) || bus.atStop !== stopId || !this.ui.atBoardingPoint(stopId)) {
      return this.run(this.flow.simBoarded(false, 'doors-close'));
    }
    this.ui.panel('none');
    this.ui.crossThreshold(bus, reached => {
      const current = this.flow.state;
      if (this.disposed || current.phase !== 'paying' || current.rideId !== rideId || current.seated) return;
      if (!reached || !stoppedWithDoorOpen(bus) || bus.atStop !== stopId) return this.run(this.flow.simBoarded(false, 'doors-close'));
      this.dropStaleRider();
      const seated = this.sim.board(bus.id, PLAYER_RIDER_ID);
      const aimed = seated.ok && this.sim.setRiderDestination(bus.id, PLAYER_RIDER_ID, toStop).ok;
      if (seated.ok && !aimed) this.sim.alight(bus.id, PLAYER_RIDER_ID);
      this.run(this.flow.simBoarded(aimed, seated.ok ? 'doors-close' : 'bus-full'));
    });
  }

  /** 人已经不在车上（退款 / 中断），车辆模拟里却还留着这个座位：趁那辆车停站开门时放掉，免得挡住下一次上车 */
  private dropStaleRider(): void {
    // 已上车、或已经占座只等服务器确认（付款在途）：这个座位是应该在那儿的，不能动
    if (this.flow.state.seated) return;
    const stale = this.sim.riderBus(PLAYER_RIDER_ID);
    if (stale) this.sim.alight(stale, PLAYER_RIDER_ID);
  }

  private simAlight(): void {
    const busId = this.sim.riderBus(PLAYER_RIDER_ID) ?? this.flow.state.busId;
    if (busId) this.sim.alight(busId, PLAYER_RIDER_ID);
  }

  private async board(attempt: number, rideId: string): Promise<void> {
    const res = await this.gateway.board(rideId);
    if (this.disposed) return;
    this.settled(res);
    this.run(this.flow.boarded(attempt, res.ok, res.ok ? '' : this.failKey(res)));
  }

  private async cancel(rideId: string, refund: boolean): Promise<void> {
    const res = await this.gateway.cancel(rideId);
    if (this.disposed) return;
    this.settled(res);
    if (res.ok && res.detail.cardRides !== null) this.cardRides = res.detail.cardRides;
    // 没付过钱的取消不用确认；退钱要等服务端确认，没确认就留一个可点了结的入口
    if (refund) this.run(this.flow.cancelSettled(res.ok));
  }

  private async finish(rideId: string, stopId: BusStopId): Promise<void> {
    const res = await this.gateway.finish(rideId, stopId);
    if (this.disposed) return;
    this.settled(res);
    this.run(this.flow.finishSettled(res.ok));
  }

  // ───────────────────── 内部：司机 ─────────────────────

  private beginDriverTask(task: BusDriverTaskState): void {
    const routeId = task.routeId as BusRouteId;
    const cands = this.sim.vehicles.filter((v) => v.routeId === routeId);
    if (!cands.length) return;
    const inDepot = cands.filter((v) => v.phase === 'parked' || v.phase === 'ready');
    let bus = task.busId ? cands.find((v) => v.id === task.busId) : undefined;
    if (!bus) {
      // 已在车库的优先；否则 2 路绑定下一班到公交公司站的车（在公司站交接），1 路让回库交接用时最短的车回库
      if (inDepot.length) bus = inDepot[0];
      else if (routeId === 'bus_2') bus = minBy(cands, (v) => this.sim.etaMs(v.id, 'bus_company') ?? Number.POSITIVE_INFINITY);
      else bus = minBy(cands, (v) => this.sim.busHandoverEtaMs(v.id) ?? Number.POSITIVE_INFINITY);
    }
    if (!bus) return;
    // 2 路在环上跑的车开到公交公司站时直接交接，不让它先回库；其余一律回库在车位上交接
    const where: DriverSession['where'] = bus.phase === 'parked' || bus.phase === 'ready' || routeId !== 'bus_2' ? 'depot' : 'stop';
    if (where === 'depot') this.sim.requestDepotHandover(bus.id);
    this.driver = {
      taskId: task.taskId,
      routeId,
      wage: task.wage,
      busId: bus.id,
      phase: bus.phase === 'ready' ? 'ready' : 'awaiting',
      where,
      stopsServed: [],
      yielding: false,
      completing: false,
      lastHandoverAt: this.nowMs,
      lastStop: null,
    };
    this.ui.refresh();
  }

  private seat(busId: BusId): void {
    const d = this.driver;
    const v = this.sim.vehicle(busId);
    // 走到之前车开走了（公司站交接）：下次停靠再点
    if (!d || d.phase !== 'ready' || d.busId !== busId || !v || this.busTapAction(busId) !== 'seat') return;
    const res = this.sim.setDriver(busId, 'player');
    if (!res.ok) {
      this.say(busDriverRefusalKey('start', res.reason));
      return;
    }
    d.phase = 'seated';
    d.stopsServed.length = 0;
    d.yielding = false;
    this.work.bindDriverBus(busId);
    this.followOn = true;
    this.ui.ground(true, null);
    this.ui.follow(true);
    this.waitingPanel = false;
    this.ui.panel('none');
    this.say('driver-hands-over');
    this.ui.refresh();
  }

  /** 跑完一整圈：交回任务（服务端按实际停靠顺序和用时判定并发工资），然后 NPC 接班 */
  private async completeLoop(busId: BusId): Promise<void> {
    const d = this.driver;
    if (!d || d.phase !== 'seated' || d.completing) return;
    d.completing = true;
    const res = await this.gateway.completeDriverTask(d.taskId, [...d.stopsServed], busId);
    if (this.disposed) return;
    this.settled(res);
    if (res.ok) {
      const paid = res.detail.creditedAmount;
      this.ui.toast(`+${paid} coin${paid === 1 ? '' : 's'} for driving!`, `开车工资 +${paid} 币到账啦！`, 'success');
      this.say('driver-loop-done');
      // endDriver 会通知订阅者 → syncDriverTask 看到任务没了 → 立刻 standDown（NPC 接班）
      this.work.endDriver();
    } else if (res.offline) {
      this.say('offline');
    }
    // 没交回成功（离线 / 被拒）：任务仍然开着，主角先下车，回调度板或再点车可以接着跑
    if (this.driver === d) this.standDown(busId);
  }

  private standDown(busId: BusId): void {
    const d = this.driver;
    const v = this.sim.vehicle(busId);
    const inDepot = !v || v.phase === 'parked' || v.phase === 'ready' || (v.x >= BUS_DEPOT_SEED.x0 && v.x <= BUS_DEPOT_SEED.x1 && v.y >= BUS_DEPOT_SEED.y0 && v.y <= BUS_DEPOT_SEED.y1);
    // 主角从车最近停靠的那一站下车（跑完一圈 = 刚驶离的那一站）；车在车库里就站到车位南侧的通道
    const stop = d?.lastStop ?? v?.atStop ?? null;
    const landing = !inDepot && stop ? this.ui.riderLanding(stop, PLAYER_RIDER_ID, true, [...this.landings.values()]) : undefined;
    if (landing === null) return; // keep the driver attached until syncDriverTask finds free pavement
    this.handOverToNpc(busId);
    this.driver = null;
    this.followOn = false;
    this.ui.ground(false, inDepot ? { depotBusId: busId } : stop ? { stopId: stop } : null, landing);
    this.ui.follow(false);
    this.say('driver-back');
    this.ui.refresh();
  }

  /** 把车交还给 NPC：车辆模拟只在车停稳（停站 / 待命 / 车位）时换司机；车还在走就记下，之后每帧再试一次 */
  private handOverToNpc(busId: BusId): void {
    this.releasePending = this.sim.setDriver(busId, 'npc').ok ? null : busId;
  }

  private retryDriverRelease(): void {
    const busId = this.releasePending;
    if (!busId) return;
    // 模拟自己已经换回 NPC（比如回库时）
    if (this.sim.vehicle(busId)?.driver !== 'player') this.releasePending = null;
    else this.handOverToNpc(busId);
  }

  // ───────────────────── 内部：语音 ─────────────────────

  private say(key: string): void {
    const zh = busSpeechZh(key);
    if (zh) this.ui.say(busSpeechId(key), zh);
  }

  private saySpeech(line: { readonly speechId: string; readonly zh: string }): void {
    this.ui.say(line.speechId, line.zh);
  }
}

function minBy<T>(list: readonly T[], cost: (item: T) => number): T {
  let best = list[0];
  let bestCost = cost(best);
  for (let i = 1; i < list.length; i++) {
    const c = cost(list[i]);
    if (c < bestCost) {
      best = list[i];
      bestCost = c;
    }
  }
  return best;
}

// ───────────────────── DOM / SVG 落地 ─────────────────────

interface BusNode {
  readonly seats: TransitSeatProjection;
  readonly manifest: string[];
  reservation: number | null;
  readonly id: BusId;
  readonly root: SVGGElement;
  readonly view: BusVehicleView;
  readonly patch: { x: number; y: number; sortY: number; bounds: BusViewPose['bounds'] };
  tappable: boolean;
  phase: string;
  stop: string;
  door: string;
  /** 上一次写进 data-bus-x / data-bus-y 的取整坐标 */
  cx: number;
  cy: number;
}

interface MutableActor {
  x: number;
  y: number;
  kind: 'player' | 'pet' | 'npc';
}

export interface TownBusControllerOptions {
  readonly participants?: TransitParticipantPort;
  readonly voice?: InteractionVoicePort;
  readonly onAskAboutPark?: (question: StreetBusQuestion) => void;
  readonly game: Game;
  readonly scope: SceneScope;
  /** 舞台容器（HUD 挂在它上面，与面板 / 分区导航同一逻辑坐标） */
  readonly stageEl: HTMLElement;
  readonly svg: SVGSVGElement;
  readonly weather: SVGSVGElement;
  readonly syncExteriorCamera: () => void;
  readonly readEquippedBags: () => CharacterEquippedBagsView;
  readonly runtime: SceneRuntime;
  readonly renderer: SceneRenderer;
  readonly panel: EntityInteractionPanel;
  readonly walker: PlayerWalker;
  readonly pet: PetFollower;
  readonly playerCollision: MotionCollisionContext;
  readonly petCollision?: MotionCollisionContext;
  readonly sim: TownBusSim;
  /** 把标记里对场景 <defs> 的引用加上实例后缀（与景物 / 灯光层同一个 uid） */
  readonly scopeRefs: (markup: string) => string;
  readonly projectionFor: (worldX: number, worldY: number, targetW?: number, targetH?: number) => MenuProjection;
  /** 走过去再做事：到不了会温柔提示 */
  readonly walkThen: (
    target: Vec2,
    opts: {
      readonly faceX: number;
      readonly alternates?: readonly Vec2[];
      readonly fixedFacing?: FacingDir;
      readonly ringAt?: Vec2;
      readonly strictArrival?: boolean;
      readonly reachTolerance?: number;
      readonly onCancel?: () => void;
      readonly onUnreachable?: () => void;
    },
    onArrive: () => void,
  ) => WalkDispatchStatus;
  readonly subtitle: (en: string, zh: string, ms?: number) => void;
  readonly lang: () => LanguageMode;
  /** 停车几何（候车 / 排队 / 上车 / 下车点），默认取 townProps 的八站锚点 */
  readonly anchors?: readonly BusStopAnchors48[];
}

/** 公交播报：按真实播放完成串联（不靠定时器猜时长），同一句不重复排；队列有界 */
class BusAnnouncer {
  private readonly queue: { readonly id: string; readonly en: string; readonly zh: string; readonly clips: readonly string[] }[] = [];
  private current: string | null = null;

  constructor(
    private readonly game: Game,
    private readonly scope: SceneScope,
    private readonly subtitle: (en: string, zh: string, ms?: number) => void,
  ) {
    scope.own(() => {
      this.queue.length = 0;
      this.current = null;
    });
  }

  say(speechId: string, zh: string): void {
    const speech = this.game.content.speech(speechId);
    if (!speech || this.current === speechId || this.queue.some((q) => q.id === speechId)) return;
    if (this.queue.length >= 4) this.queue.shift();
    this.queue.push({ id: speechId, en: speech.text, zh, clips: speech.clips });
    this.pump();
  }

  /** User-directed inspection takes precedence over the automated stop sequence. */
  interrupt(): void {
    this.queue.length = 0;
    if (this.current) this.game.voice.stop();
    this.current = null;
  }

  private pump(): void {
    if (this.current) return;
    const next = this.queue.shift();
    if (!next) return;
    this.current = next.id;
    this.subtitle(next.en, next.zh, 2600);
    const done = (): void => {
      if (this.current !== next.id) return;
      this.current = null;
      this.scope.after(160, () => this.pump());
    };
    this.game.speakClips(next.en, [...next.clips], { started: () => undefined, failed: done, ended: done });
  }
}

export class TownBusController {
  private readonly o: TownBusControllerOptions;
  private readonly core: TownBusCore;
  private readonly sim: TownBusSim;
  private readonly nodes = new Map<BusId, BusNode>();
  private readonly anchors = new Map<BusStopId, BusStopAnchors48>();
  private readonly rideHud: BusRideHud;
  private cabin?: TransitCabinView<BusStopId>;
  private passage?: { bus: BusVehicleState; stop: BusStopAnchors48; walk: TransitDoorPassage; done?: (reached: boolean) => void };
  private inside = false;
  private readonly driverHud: BusDriverHud;
  private readonly announcer: BusAnnouncer;
  /** 面板挂靠的真实目标（站牌 / 被点的那辆车） */
  private anchor: BusPanelTarget = { targetId: '', worldX: 0, worldY: 0, worldWidth: 96, worldHeight: 110 };
  private anchorNoun = 'noun-stop';
  /** 公交运行时此刻展开着的那一面板的目标（站牌 / 车身）；没展开或已被别的面板顶掉时为 null */
  private panelTarget: string | null = null;
  private lights: BusLightMode = 'off';
  private lightKey = '';
  private rain = false;
  // 车辆模拟的附近行人：主角、宠物和居民都写进可复用的对象里，不在帧循环里造新对象
  private readonly actors: MutableActor[] = [];
  private readonly groundActors: MutableActor[] = [{ x: 0, y: 0, kind: 'player' }, { x: 0, y: 0, kind: 'pet' }];
  private readonly npcActors: MutableActor[] = [];
  private npcCount = 0;
  // HUD 的输入：只有变了才写 DOM
  private hudKey = '';
  private hudArtDirty = true;
  private cabinPlayer = '';
  private cabinPet: string | null = null;
  private cabinArtKey = '';
  private cabinPetKey = '';
  private cabinSig = '';
  /** 地面上的主角此刻在做的一个真实手势（付钱 / 刷卡），片刻后收回 */
  private playerGestureNow: Exclude<ActorGesture, 'none'> | undefined;
  private gestureOff: (() => void) | null = null;

  constructor(opts: TownBusControllerOptions) {
    this.o = opts;
    this.sim = opts.sim;
    for (const a of opts.anchors ?? busStopAnchors48()) this.anchors.set(a.id as BusStopId, a);
    this.announcer = new BusAnnouncer(opts.game, opts.scope, opts.subtitle);
    this.rideHud = new BusRideHud({
      scope: opts.scope,
      lang: opts.lang,
      onGetOff: () => this.cabin?.getOff(),
      onInterior: inside => {
        const returning = this.inside && !inside;
        this.inside = inside;
        // Only the exterior scene's batched entity writes wait. The shared ground, façade
        // references, lighting, weather and the cabin window projection remain live.
        opts.renderer.setPresentationActive(!inside);
        this.cabin?.windows.setVisible(inside);
        const vehicle = inside && this.core.busId ? this.sim.vehicle(this.core.busId) : null;
        if (vehicle) this.cabin?.windows.project(vehicle);
        if (returning) {
          opts.syncExteriorCamera();
          // A view toggle happens between frames. On alighting the host's normal commit
          // also places the player at the door; never split that transaction.
          if (this.cabin) opts.runtime.requestFlush();
        }
        opts.svg.toggleAttribute('inert', inside);
        opts.stageEl.classList.toggle('in-transit', inside);
      },
      onListen: id => {
        this.announcer.interrupt();
        const line = busStopSpeech(id);
        this.announcer.say(line.speechId, line.zh);
      },
      onToggleFollow: () => this.core.toggleFollow(),
    });
    this.driverHud = new BusDriverHud({
      scope: opts.scope,
      lang: opts.lang,
      onCommand: (cmd) => this.core.driverCommand(cmd),
      onToggleFollow: () => this.core.toggleFollow(),
    });
    opts.stageEl.append(this.rideHud.el, this.driverHud.el);
    for (const v of this.sim.vehicles) this.mountVehicle(v);
    this.mountDepotDoor();
    this.core = new TownBusCore({
      sim: this.sim,
      participants: opts.participants,
      gateway: busGatewayPort(opts.game),
      ui: this.uiPort(),
      walletCoins: () => walletCoinsOf(opts.game),
      online: () => isEconomyOnline(opts.game),
    });
    opts.scope.sub((fn) => busWork.subscribe(fn), () => this.core.syncDriverTask());
    opts.scope.sub((fn) => opts.game.subscribe(fn), () => {
      // 换装 / 换宠物：车内小视图里的人物要跟着换
      this.hudArtDirty = true;
      this.cabin?.refreshArt();
      for (const node of this.nodes.values()) node.view.invalidate();
    });
    opts.scope.own(() => {
      this.passage = undefined;
      this.unmountCabin();
      for (const node of this.nodes.values()) node.view.dispose();
      this.core.dispose();
    });
  }

  // ───────────────────── 对外接口 ─────────────────────

  /** 主角在车上（乘车或驾驶）：离地、不走路、不产脚印、不参与屏外指示和居民招呼 */
  get onBus(): boolean {
    return this.core.riding || this.core.driving;
  }

  get busy(): boolean {
    return this.onBus || this.core.flowState.phase !== 'idle';
  }

  get vehicles(): readonly BusVehicleState[] {
    return this.sim.vehicles;
  }

  petWaitTarget(player: Vec2): Vec2 | null {
    const stop = nearbyPlatform(this.anchors.values(), player);
    if (!stop) return null;
    // Keep the two doorway landings and the front of the queue free, even as the player walks.
    for (let i = stop.queue.length - 1; i >= 0; i--) {
      const p = stop.queue[i];
      if (Math.abs(p.x - player.x) < 2 * HUMANOID_RADIUS) continue;
      let occupied = false;
      for (const actor of this.actors) {
        if (actor.kind === 'npc' && Math.hypot(p.x - actor.x, p.y - actor.y) < 2 * HUMANOID_RADIUS) {
          occupied = true;
          break;
        }
      }
      if (!occupied) return p;
    }
    return null;
  }

  platformLanding(point: Vec2): Vec2 {
    return platformLanding(this.anchors.values(), point);
  }

  get riding(): boolean {
    return this.core.riding;
  }

  get insideCabin(): boolean {
    return this.inside;
  }

  get driving(): boolean {
    return this.core.driving;
  }

  /** 启动：按绝对时间摆好四辆车，读一次公交卡 / 进行中的乘车，接上司机任务 */
  start(nowMs: number): void {
    this.core.start(nowMs);
    this.syncVehicles();
    this.refresh();
  }

  /** 场景主循环每帧调用一次：推进车辆模拟、消化事件、同步四辆车（没有别的心跳） */
  tick(dtMs: number, nowMs: number, npcViews: readonly NpcView[]): void {
    this.core.tick(dtMs, nowMs, this.collectActors(npcViews));
    if (this.passage) this.stepPassage(dtMs);
    this.syncVehicles(dtMs);
    const bus = this.cabin && this.core.busId ? this.sim.vehicle(this.core.busId) : null;
    if (bus) this.cabin?.tick(dtMs, this.inside ? bus : null);
  }

  /** 点了车身。坐车的那一种：面板挂在这辆车上（和司机面板同一个目标）；不挂的话面板会按世界原点排，飞到画面角落 */
  private tapBus(busId: BusId): void {
    if (this.core.busTapAction(busId) === 'ride') {
      const v = this.sim.vehicle(busId);
      if (v?.atStop) {
        if (nearbyPlatform(this.anchors.values(), this.o.walker.pos)?.id !== v.atStop) return;
        this.anchor = vehiclePanelTarget(v);
        this.anchorNoun = 'noun-stop';
      }
    }
    this.core.tapBus(busId);
  }

  /** 点了站牌 / 线路牌 / 候车亭：走到等候点，再选线路和目的站 */
  tapStopProp(prop: { readonly id: string; readonly kind: string; readonly busStopId?: string; readonly x: number; readonly y: number; readonly width: number; readonly height: number }): void {
    const stopId = prop.busStopId as BusStopId | undefined;
    if (!stopId || this.onBus || !this.anchors.has(stopId)) return;
    this.anchor = { targetId: `prop_${prop.id}`, worldX: prop.x, worldY: prop.y, worldWidth: prop.width, worldHeight: prop.height };
    this.anchorNoun = prop.kind === 'town.bus_route_board' ? 'noun-route-board' : prop.kind === 'town.bus_shelter' ? 'noun-shelter' : 'noun-stop';
    this.core.tapStop(stopId);
  }

  /** 用户拖动了镜头：跟车视角立刻松开 */
  releaseFollow(): void {
    this.core.releaseFollow();
  }

  /** 顶部 HUD 下沿变了：HUD 跟着换基线 */
  setHudBottom(px: number): void {
    this.rideHud.setHudBottom(px);
    this.driverHud.setHudBottom(px);
  }

  /** 主角此刻该穿的岗位制服（在司机岗上 = 司机制服；不是玩家拥有的衣服，不进存档） */
  playerUniform(): NpcUniform | undefined {
    return busUniformFor(busWork.get());
  }

  /** 地面上的主角此刻在做的真实手势（付钱 / 刷卡）；没有为 undefined */
  playerGesture(): Exclude<ActorGesture, 'none'> | undefined {
    return this.playerGestureNow;
  }

  /**
   * 时间边界才写 DOM：公园景观灯（--tw-park / --tw-park-late）与公交公司营业窗灯（--tw-shop-bus_company），
   * 并记下这一刻的车灯档位供四辆车取用。
   */
  applyLighting(minuteOfDay: number, busCompanyOpen: boolean, weather?: WeatherCondition | null): void {
    this.rain = !!weather && (weather.phenomenon === 'rain' || weather.phenomenon === 'sleet') && weather.intensity > 0;
    const key = `${busLightingKey(minuteOfDay, weather)}|${busCompanyOpen ? 1 : 0}`;
    if (key === this.lightKey) return;
    this.lightKey = key;
    const state = busLightingAt(minuteOfDay, weather);
    this.lights = state.lights;
    const style = this.o.svg.style;
    style.setProperty('--tw-park', state.park.toFixed(2));
    style.setProperty('--tw-park-late', state.parkLate ? '1' : '0');
    style.setProperty('--tw-shop-bus_company', busCompanyOpen ? '1' : '0');
  }

  // ───────────────────── 车辆节点 ─────────────────────

  private mountVehicle(v: BusVehicleState): void {
    const root = document.createElementNS(SVG_NS, 'g');
    root.setAttribute('class', 'town-bus');
    root.setAttribute('data-bus-id', v.id);
    root.setAttribute('data-bus-route', v.routeId);
    root.setAttribute('data-entity', 'bus');
    root.setAttribute('role', 'button');
    root.setAttribute('tabindex', '-1');
    root.setAttribute('aria-label', `Bus ${lineNo(v.routeId)} ${lineNo(v.routeId)} 路公交`);
    root.setAttribute('data-tappable', 'false');
    const halo = document.createElementNS(SVG_NS, 'ellipse');
    halo.setAttribute('class', 'town-bus-halo');
    halo.setAttribute('cx', '0');
    halo.setAttribute('cy', '0');
    halo.setAttribute('rx', String(BUS_VEHICLE.length / 2 + BUS_VEHICLE.margin));
    halo.setAttribute('ry', String(BUS_VEHICLE.width / 2 + BUS_VEHICLE.margin));
    halo.setAttribute('fill', this.o.scopeRefs('url(#twp_bus_glow_warm)'));
    const art = document.createElementNS(SVG_NS, 'g');
    art.setAttribute('class', 'town-bus-art');
    const hit = document.createElementNS(SVG_NS, 'polygon');
    hit.setAttribute('class', 'town-bus-hit');
    root.append(halo, art, hit);
    const pose = resolveBusViewPose(v.heading);
    const view = new BusVehicleView(this.o.game, art, hit, this.o.scopeRefs, PLAYER_RIDER_ID, this.o.readEquippedBags,
      () => this.o.runtime.diagnostics.recordSubtreeRebuild());
    const busId = v.id;
    const tap = (): void => {
      this.o.game.audio.click();
      this.tapBus(busId);
    };
    root.addEventListener('click', (e: Event) => {
      e.stopPropagation();
      tap();
    });
    root.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      tap();
    });
    const node: BusNode = {
      seats: new TransitSeatProjection(BUS_CABIN_MAP.seats.length), manifest: [], reservation: null,
      id: v.id, root, view, patch: { x: v.x, y: v.y, sortY: v.y + pose.ground, bounds: pose.bounds },
      tappable: false, phase: '', stop: '', door: '', cx: NaN, cy: NaN,
    };
    this.nodes.set(v.id, node);
    this.paintVehicle(node, v, 0);
    this.o.renderer.add(
      { id: `bus_${v.id}`, assetId: 'town.bus', layer: 'y-sorted', ...node.patch, visible: true },
      { root },
    );
  }

  /** The simulation owns coordinates. The renderer sorts the projected wheel contact and culls the body. */
  private paintVehicle(node: BusNode, v: BusVehicleState, dtMs: number): void {
    const lights = busLightsForPhase(v.phase, this.lights);
    const visible = !this.inside && this.o.runtime.isWorldPointOnScreen(v.x, BUS_VIEW_MARGIN, v.y);
    const confirmed = !!this.cabin && this.core.busId === v.id && v.riders.includes(PLAYER_RIDER_ID);
    const pose = node.view.update(v, node.seats, lights, dtMs, visible, this.rain, confirmed);
    if (node.patch.bounds !== pose.bounds || !node.root.dataset.busView) {
      node.patch.bounds = pose.bounds;
      node.root.dataset.busView = pose.direction;
    }
    node.patch.x = v.x;
    node.patch.y = v.y;
    node.patch.sortY = v.y + pose.ground;
    if (v.phase !== node.phase) {
      node.phase = v.phase;
      node.root.dataset.busPhase = v.phase;
    }
    const stop = v.atStop ?? '';
    if (stop !== node.stop) {
      node.stop = stop;
      node.root.dataset.busStop = stop;
    }
    const door = v.doorOpen ? 'true' : 'false';
    if (door !== node.door) {
      node.door = door;
      node.root.dataset.doorOpen = door;
    }
  }

  private syncVehicles(dtMs = 0): void {
    const list = this.sim.vehicles;
    for (let i = 0; i < list.length; i++) {
      const v = list[i];
      const node = this.nodes.get(v.id);
      if (!node) continue;
      const cabin = this.cabin && this.core.busId === v.id ? this.cabin : null;
      const reservation = cabin?.session.reservedSeat ?? null;
      if (reservation !== node.reservation || node.manifest.length !== v.riders.length ||
          node.manifest.some((id, index) => id !== v.riders[index])) {
        node.reservation = reservation;
        node.manifest.splice(0, node.manifest.length, ...v.riders);
        node.seats.reconcile(v.riders, PLAYER_RIDER_ID, reservation);
        cabin?.refreshManifest();
        node.view.invalidate();
      }
      this.paintVehicle(node, v, dtMs);
      this.o.renderer.update(`bus_${v.id}`, node.patch);
      // 车身中心的世界坐标（端到端核对车在不在车道上）：取整后变了才写，不增加无谓的属性写入
      const cx = Math.round(v.x);
      const cy = Math.round(v.y);
      if (cx !== node.cx) {
        node.cx = cx;
        node.root.dataset.busX = String(cx);
      }
      if (cy !== node.cy) {
        node.cy = cy;
        node.root.dataset.busY = String(cy);
      }
    }
  }

  /** 传给车辆模拟的附近行人：主角和宠物（在车上时不传）、居民投影里靠近任意一辆车的 */
  private collectActors(npcViews: readonly NpcView[]): readonly BusSimActor[] {
    const vehicles = this.sim.vehicles;
    const out = this.actors;
    out.length = 0;
    this.npcCount = 0;
    if (!this.onBus) {
      const [player, pet] = this.groundActors;
      player.x = this.o.walker.pos.x;
      player.y = this.o.walker.pos.y;
      pet.x = this.o.pet.motion.x;
      pet.y = this.o.pet.motion.y;
      out.push(player, pet);
    }
    for (let i = 0; i < npcViews.length; i++) {
      const view = npcViews[i];
      if (!nearAnyBus(vehicles, view.x, view.y)) continue;
      const actor = this.npcActors[this.npcCount] ?? (this.npcActors[this.npcCount] = { x: 0, y: 0, kind: 'npc' });
      this.npcCount += 1;
      actor.x = view.x;
      actor.y = view.y;
      out.push(actor);
    }
    return out as readonly BusSimActor[];
  }

  // ───────────────────── 界面端口 ─────────────────────

  private uiPort(): TownBusUiPort {
    return {
      riderLanding: (stopId, rider, nearby, reserved) => this.riderLanding(stopId, rider, nearby, reserved),
      residentAboard: id => { this.o.renderer.update(id, { visible: false }); },
      crossThreshold: (bus, done) => this.crossThreshold(bus, done),
      walk: (stopId, to) => this.walk(stopId, to),
      atBoardingPoint: stopId => this.atBoardingPoint(stopId),
      walkToBus: (busId, onArrive, onCancel) => this.walkToBus(busId, onArrive, onCancel),
      stopWalk: () => {
        this.o.walker.cancel('user');
      },
      panel: (view) => this.openPanel(view),
      setEta: (en, zh) => this.o.panel.setActionLabel('next_bus', en, zh),
      busTap: (busId, action) => this.busTapPanel(busId, action),
      ground: (aboard, at, landing) => this.ground(aboard, at, landing),
      say: (speechId, zh) => this.announcer.say(speechId, zh),
      gesture: (g) => this.setGesture(g),
      follow: (on) => {
        this.rideHud.follow.set(on);
        this.driverHud.follow.set(on);
      },
      followCamera: (busId) => {
        const v = this.sim.vehicle(busId);
        if (!v) return;
        const focus = focusPointCamera2D(v.x, v.y, this.o.runtime.camera.metrics);
        this.o.runtime.setCameraTarget2D(focus.x, focus.y);
      },
      toast: (en, zh, kind) => toast(`${en} ${zh}`, kind),
      refresh: () => this.refresh(),
      sweep: () => {
        const el = this.o.panel.el;
        if (el.dataset.busStopPanel && !this.isBusTarget(this.o.panel.targetId)) {
          delete el.dataset.busStopPanel;
          delete el.dataset.busStop;
        }
        if (this.panelTarget !== null && !this.isBusTarget(this.o.panel.targetId)) this.panelTarget = null;
      },
    };
  }

  /** 这个目标上开着的面板是不是公交运行时的（被别的面板顶掉、或者已经关了，就不算） */
  private isBusTarget(targetId: string | null): boolean {
    return targetId !== null && targetId === this.panelTarget;
  }

  private riderLanding(stopId: BusStopId, rider: string, nearby: boolean, reserved: readonly TransitLanding[]): TransitLanding | null {
    const stop = this.anchors.get(stopId);
    const grid = npcGridOf(TOWN_MAP);
    if (!stop || !grid) return null;
    const player = rider === PLAYER_RIDER_ID;
    const collision = player ? this.o.playerCollision : npcCollisionOf(TOWN_MAP);
    if (!collision) return null;
    return transitLanding({
      threshold: busDoorAt({ ...stop.stopS, heading: 0 }), alight: stop.alight, waiting: [stop.wait, ...stop.queue],
      grid, mask: grid.masks?.[TOWN_PROFILE_PEDESTRIAN], collision,
      companion: player ? this.o.petCollision?.footprint : undefined,
    }, nearby, reserved);
  }

  private crossThreshold(bus: BusVehicleState, done: (reached: boolean) => void): void {
    const stop = bus.atStop && this.anchors.get(bus.atStop);
    const door = stop && boardingDoor(bus, stop);
    const walker = this.o.walker;
    if (this.passage || !stop || !door || walker.walking) return done(false);
    const walk = TransitDoorPassage.begin(walker.motion, door);
    if (!walk) return done(false);
    // Payment is complete. Return the four-direction rig to the walker before its first step.
    this.setGesture(undefined);
    walker.setLocked(true);
    this.passage = { bus, stop, walk, done };
  }

  private stepPassage(dtMs: number): void {
    const passage = this.passage!;
    const { bus, stop, walk } = passage;
    const grid = npcGridOf(TOWN_MAP)!;
    const s = this.core.flowState;
    const open = s.phase === 'paying' && s.busId === bus.id ? boardingDoor(bus, stop) : null;
    const state = walk.step(dtMs, open, grid, this.o.playerCollision, ACTOR_WALK_SPEED);
    if (state === 'entering') return;
    const done = passage.done;
    passage.done = undefined;
    if (state === 'returned') {
      this.o.walker.setLocked(false);
      this.passage = undefined;
    }
    done?.(walk.atDoor(open));
  }

  private atBoardingPoint(stopId: BusStopId): boolean {
    const point = this.anchors.get(stopId)?.boarding;
    const pos = this.o.walker.pos;
    return !!point && Math.hypot(pos.x - point.x, pos.y - point.y) <= BUS_VEHICLE.stopTolerance;
  }

  private walk(stopId: BusStopId, to: BusRideWalkTarget): void {
    const a = this.anchors.get(stopId);
    if (!a) return;
    // 点车身进来的：人已经站在车门边，选完目的地就不用再绕回排队位（车还在这儿的话马上递付款面板）
    if (to === 'queue' && this.atBoardingPoint(stopId)) return;
    // Resolve a real pavement stand before walking. The door itself never has an alternate.
    const candidates = to === 'door' ? [a.boarding] : to === 'queue' ? [...a.queue, a.wait] : [a.wait, ...a.queue];
    const target = candidates.find(p => !this.actors.some(actor => actor.kind === 'npc' &&
      Math.hypot(p.x - actor.x, p.y - actor.y) < 2 * HUMANOID_RADIUS));
    if (!target) return this.core.walkCancelled();
    const status = this.o.walkThen(
      target,
      {
        faceX: target.x,
        fixedFacing: 'up',
        ringAt: target,
        strictArrival: true,
        reachTolerance: BUS_VEHICLE.stopTolerance,
        onCancel: () => this.core.walkCancelled(),
        onUnreachable: () => this.core.walkCancelled(),
      },
      () => this.core.walkArrived(),
    );
    if (status !== 'walking' && status !== 'already_in_range') this.core.walkCancelled();
  }

  /** 走到一辆停稳开门的车旁边（车门在车身右侧：车头朝向转 90°） */
  private walkToBus(busId: BusId, onArrive: () => void, onCancel?: () => void): void {
    const v = this.sim.vehicle(busId);
    if (!v || (v.phase !== 'ready' && !stoppedWithDoorOpen(v))) return onCancel?.();
    const stop = v.atStop ? this.anchors.get(v.atStop) : undefined;
    if (!stop && v.phase !== 'ready') return onCancel?.();
    const door = stop?.boarding ?? depotDoorStand(v);
    const result = this.o.walkThen(door, {
      faceX: v.x, fixedFacing: stop ? 'up' : undefined, ringAt: door, strictArrival: true,
      reachTolerance: BUS_VEHICLE.stopTolerance, onCancel, onUnreachable: onCancel,
    }, onArrive);
    if (result === 'unreachable' || result === 'blocked') onCancel?.();
  }

  /** 站牌 / 付款面板：走公共 EntityInteractionPanel；同一目标只更新，不重建、不触发动作 */
  private openPanel(view: BusRidePanelView): void {
    const panel = this.o.panel;
    if (view === 'none') {
      // 自己收起：静默关闭（流程已经走到下一步，不需要 onClose 再回报一次）
      if (this.isBusTarget(panel.targetId)) panel.close(false);
      this.panelTarget = null;
      delete panel.el.dataset.busStopPanel;
      delete panel.el.dataset.busStop;
      return;
    }
    const s = this.core.flowState;
    if (!s.stopId) return;
    const facts: BusStopPanelFacts = { offline: !this.core.online, serviceOpen: this.sim.isServiceOpen(), walletCoins: walletCoinsOf(this.o.game), cardRides: this.core.card };
    const cfg = busStopPanel({
      view,
      stopId: s.stopId,
      routeId: s.routeId,
      toStop: s.toStop,
      etaMs: s.routeId ? this.core.nextEta(s.stopId, s.routeId) : null,
      facts,
      languageMode: this.o.lang(),
      target: this.anchor,
      onListenNoun: () => this.announcer.say(busSpeechId(this.anchorNoun), busSpeechZh(this.anchorNoun)),
      onClose: () => this.core.panelClosed(),
      handlers: {
        onChooseLine: (routeId) => this.core.chooseLine(routeId),
        onAskAboutPark: this.o.onAskAboutPark && s.routeId && this.core.nextEta(s.stopId, s.routeId) !== null ? () => {
          const { stopId, routeId } = s;
          if (!routeId || !stopId) return;
          const inService = () => this.sim.isServiceOpen() && this.core.nextEta(stopId, routeId) !== null;
          // Close the choosing step before the aside. Asking does not start a ride or reserve a place.
          this.o.panel.close();
          this.o.onAskAboutPark?.({ stopId, routeId, inService,
            reachesPark: busDestinationsFrom(routeId, stopId).includes('bus_park') });
        } : undefined,
        onChooseDestination: (toStop) => this.core.chooseDestination(toStop),
        onStopWaiting: () => this.core.stopWaiting(),
        onPay: (mode) => this.core.pay(mode),
      },
    });
    const proj = this.o.projectionFor(this.anchor.worldX, this.anchor.worldY, this.anchor.worldWidth, this.anchor.worldHeight);
    // 面板已经开在同一站上（等车 → 车到了、选线路 → 选目的站、到站预计变了）：就地换成这一页的内容。
    // 不能只改根元素上的标记：公共面板不会自己重画，等车的那一页会一直留着，车到了也看不到「付现金 / 刷卡」
    const open = panel.isOpen && panel.targetId === cfg.targetId ? (panel.update(cfg, proj), 'panel' as const) : panel.activate(cfg, proj).outcome;
    // 测试钩子：只在面板真的展开时挂标记（收班后只剩轻提示，不算展开）
    if (open === 'panel') {
      this.panelTarget = cfg.targetId;
      panel.el.dataset.busStopPanel = view;
      panel.el.dataset.busStop = s.stopId;
    } else {
      this.panelTarget = null;
      delete panel.el.dataset.busStopPanel;
      delete panel.el.dataset.busStop;
    }
  }

  /** 司机任务里点车身：自己的车到了 → 单动作「坐上驾驶座」；别的车 → 只提示去哪儿等 */
  private busTapPanel(busId: BusId, action: Exclude<BusTapAction, 'ride'>): void {
    const v = this.sim.vehicle(busId);
    if (!v) return;
    const target = vehiclePanelTarget(v);
    const n = lineNo(v.routeId);
    const listen = (): void => this.announcer.say(busSpeechId(`bus-number-${n}`), `${n} 路公交`);
    const hint = this.core.driverWaitHint();
    const cfg =
      action === 'seat'
        ? busDriverSeatPanel({ busId, routeId: v.routeId, languageMode: this.o.lang(), target, onListenNoun: listen, onTakeSeat: () => this.core.takeDriverSeat(busId) })
        : busDriverWaitPanel({ languageMode: this.o.lang(), target, hintEn: hint.en, hintZh: hint.zh, onListenNoun: listen });
    this.panelTarget = this.o.panel.activate(cfg, this.o.projectionFor(target.worldX, target.worldY, target.worldWidth, target.worldHeight)).outcome === 'panel' ? cfg.targetId : null;
  }

  private ground(aboard: boolean, at: { readonly stopId: BusStopId } | { readonly depotBusId: BusId } | null, landing?: TransitLanding): void {
    const { renderer, walker, pet } = this.o;
    if (aboard) {
      this.passage = undefined;
      // 离地：停掉脚步、锁住走位，人物和宠物从地面层隐藏（车上的样子画在车内小视图里）
      walker.cancel('scene');
      walker.setLocked(true);
      walker.setCollisionContext(undefined);
      pet.setCollisionContext(undefined);
      renderer.update('player', { visible: false });
      renderer.update('pet', { visible: false });
      return;
    }
    if (this.cabin) {
      this.announcer.interrupt();
      this.unmountCabin();
    }
    let point: Vec2 = walker.pos;
    let companion: Vec2 | null = null;
    if (at && 'stopId' in at) {
      if (!landing) throw new Error('A transit stop requires a reserved landing');
      point = landing.point;
      companion = landing.companion ?? null;
    } else if (at) {
      const vehicle = this.sim.vehicle(at.depotBusId);
      point = vehicle ? depotDoorStand(vehicle) : BUS_DEPOT_SEED.gate;
      if (vehicle) {
        const gap = 2 * HUMANOID_RADIUS + BUS_VEHICLE.stopTolerance;
        companion = { x: point.x + Math.cos(vehicle.heading) * gap, y: point.y + Math.sin(vehicle.heading) * gap };
      }
    }
    const { x, y } = point;
    companion ??= { x: x - 40, y: y + 8 };
    // 落地不算走路：直接同步站位；脚印从这一刻的落脚点重新开始采样（乘车 / 上下车对齐不产印）
    walker.setPose(x, y, 'down', { lock: false });
    pet.setPose(companion.x, companion.y, 'down');
    walker.setCollisionContext(this.o.playerCollision);
    pet.setCollisionContext(this.o.petCollision);
    renderer.update('player', { visible: true, x, y, sortY: y, facing: 'down' });
    renderer.update('pet', { visible: true, ...companion, sortY: companion.y, facing: 'down' });
  }

  /** 手势最多停一小会儿：人物外观 key 变了，小镇主循环下一帧会自己重画主角 */
  private setGesture(g: Exclude<ActorGesture, 'none'> | undefined): void {
    this.gestureOff?.();
    this.gestureOff = null;
    this.playerGestureNow = g;
    if (!g) return;
    // 手势只在正面画面里画（公共人物节点如此）：递钱 / 刷卡那一刻面向镜头，车门就在身后
    this.o.walker.setFacingDir('down');
    const mine = g;
    this.gestureOff = this.o.scope.after(1400, () => {
      this.gestureOff = null;
      if (this.playerGestureNow === mine) this.playerGestureNow = undefined;
    });
  }

  /**
   * 车库门（小镇一侧）：车库场地里画着「BUS DEPOT · 公交车库」字样的那一块。点它 = 走到门口 → 经成对门户
   * town_to_bus_depot 回到公交公司室内（人站在车库里时能走回去）。
   * 看得见的入口提示是连接道东侧的一块指示牌（车场字样上也盖着一块透明命中面，两处点了都一样）。
   * 牌子立在行车道外的设施带上（x 4283..4301、y 3914..3974），不压车行扫掠面，也不占人行净宽。
   */
  private mountDepotDoor(): void {
    const portal = findPairedPortal('town', TOWN_DEPOT_PORTAL_ID);
    if (!portal) return;
    const g = document.createElementNS(SVG_NS, 'g');
    g.setAttribute('class', 'town-bus-depot-door');
    g.setAttribute('data-bus-depot-door', 'true');
    g.setAttribute('role', 'button');
    g.setAttribute('tabindex', '0');
    g.setAttribute('aria-label', 'Door to the Bus Company 回公交公司室内');
    const hit = document.createElementNS(SVG_NS, 'rect');
    // 字样的中心：场地水平居中、通道中心线上方 22（与 renderers/busArt 的场地层同一组常量）
    const labelX = (BUS_DEPOT_SEED.x0 + BUS_DEPOT_SEED.x1) / 2 - portal.threshold.x;
    const labelY = BUS_DEPOT_SEED.aisleY - 22 - portal.threshold.y;
    hit.setAttribute('class', 'town-bus-depot-door-hit');
    hit.setAttribute('x', (labelX - 108).toFixed(1));
    hit.setAttribute('y', (labelY - 18).toFixed(1));
    hit.setAttribute('width', '216');
    hit.setAttribute('height', '38');
    g.appendChild(hit);
    const sign = document.createElementNS(SVG_NS, 'g');
    sign.setAttribute('class', 'town-bus-depot-sign');
    sign.setAttribute('transform', `translate(${(DEPOT_SIGN.x - portal.threshold.x).toFixed(1)} ${(DEPOT_SIGN.y - portal.threshold.y).toFixed(1)})`);
    sign.innerHTML =
      '<ellipse cx="0" cy="1.5" rx="12" ry="3.6" fill="rgba(60,60,70,0.24)"/>' +
      '<rect x="-1.8" y="-42" width="3.6" height="44" rx="1.8" fill="#64748B"/>' +
      '<rect x="-26" y="-64" width="52" height="26" rx="8" fill="#FFF7E0" stroke="#0F2A4A" stroke-width="1.8"/>' +
      '<rect x="-21" y="-59.5" width="15" height="9" rx="3.5" fill="#F4B781" stroke="#0F2A4A" stroke-width="1"/>' +
      '<rect x="-19" y="-57.6" width="3" height="3" rx="0.8" fill="#E0F2FE"/><rect x="-14.5" y="-57.6" width="3" height="3" rx="0.8" fill="#E0F2FE"/>' +
      '<circle cx="-17.5" cy="-50.4" r="1.5" fill="#334155"/><circle cx="-10" cy="-50.4" r="1.5" fill="#334155"/>' +
      '<text x="-3.5" y="-52.6" text-anchor="start" font-size="7.4" font-weight="900" fill="#0F2A4A" font-family="var(--font-cute)" data-artwork-text="true">BUS</text>' +
      '<text x="0" y="-42.4" text-anchor="middle" font-size="6.6" font-weight="900" fill="#9A3412" font-family="var(--font-cute)" data-artwork-text="true">公交公司</text>';
    g.appendChild(sign);
    const enter = (): void => {
      if (this.onBus || !this.o.game.hasProfile) return;
      this.o.game.audio.click();
      this.o.walkThen(
        { x: portal.approach.x, y: portal.approach.y },
        { faceX: portal.threshold.x, fixedFacing: 'up', ringAt: { x: portal.approach.x, y: portal.approach.y } },
        () => {
          const charId = this.o.game.s.profile.characterId;
          if (!preparePortalTransition(charId, 'town', TOWN_DEPOT_PORTAL_ID)) return;
          setPortalReturnTarget({ returnScene: 'town', buildingId: 'bus_company', x: portal.approach.x, y: portal.approach.y, zoneId: 'south_home' });
          this.o.game.goScene('bus_company', { preserveVoice: true });
        },
      );
    };
    g.addEventListener('click', (e: Event) => {
      e.stopPropagation();
      enter();
    });
    g.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      enter();
    });
    this.o.renderer.add(
      { id: 'bus_depot_door', assetId: 'town.bus_depot_door', layer: 'y-sorted', x: portal.threshold.x, y: portal.threshold.y, sortY: portal.threshold.y, visible: true, bounds: { offsetX: -120, offsetY: -80, width: 240, height: 170 } },
      { root: g },
    );
  }

  // ───────────────────── HUD ─────────────────────

  private mountCabin(v: BusVehicleState): void {
    const o = this.o;
    const driver = driverLook(o.game);
    const current = () => this.core.flowState.phase === 'aboard' && this.core.busId === v.id;
    const vehicle = () => this.sim.vehicle(v.id);
    const seats = this.nodes.get(v.id)!.seats;
    seats.reconcile(v.riders, PLAYER_RIDER_ID, null);
    this.cabin = new TransitCabinView<BusStopId>({
      map: BUS_CABIN_MAP, mapId: 'transit:' + v.id, actorId: PLAYER_RIDER_ID,
      game: o.game, runtime: o.runtime, panel: o.panel, lang: o.lang, voice: o.voice, readEquippedBags: o.readEquippedBags,
      rotation: () => o.projectionFor(v.x, v.y).rotationDeg,
      markup: busCabinScene(v.color), windows: townWindowScene(o), seats, isCurrent: current,
      crew: driver ? { point: { x: BUS_DRIVER_SEAT.x, y: seatNodeFootY(BUS_DRIVER_SEAT.surfaceY) },
        art: { ...driver, seatedFacing: BUS_DRIVER_SEAT.facing } } : undefined,
      riderArt: id => riderLook(o.game, id),
      onInspect: () => this.announcer.interrupt(),
      requestChanged: id => this.rideHud.showRequest(id),
      openDoor: () => {
        const bus = vehicle();
        return current() && bus?.doorOpen && bus.speed === 0 && bus.phase === 'boarding' &&
          bus.atStop === this.core.flowState.doorsAt ? bus.atStop : null;
      },
      nextStop: () => {
        const bus = vehicle();
        return bus ? followingStop(bus) : null;
      },
      leave: () => this.core.getOff(),
      announceRequest: stop => {
        this.announcer.interrupt();
        if (stop) {
          const line = busNextStopSpeech(stop);
          this.announcer.say(line.speechId, line.zh);
        } else this.announcer.say(busSpeechId('stay-on'), busSpeechZh('stay-on'));
      },
      hint: o.subtitle,
    });
    this.rideHud.mountCabin(this.cabin.svg);
  }

  private unmountCabin(): void {
    if (!this.cabin) return;
    this.cabin.dispose();
    this.cabin = undefined;
    this.rideHud.mountCabin(null);
  }

  private refresh(): void {
    const core = this.core;
    const s = core.flowState;
    if (s.phase !== 'aboard') this.unmountCabin();
    const d = core.driverSession;
    // 哪些车现在可以点（停稳开门的车、待交接的车）
    for (const node of this.nodes.values()) {
      const action = core.busTapAction(node.id);
      const on = action !== null && (action !== 'ride' ||
        nearbyPlatform(this.anchors.values(), this.o.walker.pos)?.id === this.sim.vehicle(node.id)?.atStop);
      if (on === node.tappable) continue;
      node.tappable = on;
      node.root.dataset.tappable = on ? 'true' : 'false';
      node.root.setAttribute('tabindex', on ? '0' : '-1');
    }
    if (core.driving && d) {
      const v = this.sim.vehicle(d.busId);
      this.rideHud.hide();
      if (!v) return;
      const status = busDriverStatusText(v, d.yielding);
      this.hudKey = this.showHud('drive', [v.routeId, status.en, v.doorOpen, v.riders.length], () =>
        this.driverHud.showDriving({ routeId: v.routeId, statusEn: status.en, statusZh: status.zh, cabin: this.driverPortrait() }),
      );
      return;
    }
    if (d && d.phase !== 'seated') {
      // 还没轮到上车：一条「去哪儿等」的状态条
      const hint = core.driverWaitHint();
      this.driverHud.showChip(d.phase, { icon: '🚌', en: hint.en, zh: hint.zh });
    } else {
      this.driverHud.hide();
    }
    if ((s.phase === 'aboard' || s.phase === 'alighting') && s.busId && s.toStop) {
      const v = this.sim.vehicle(s.busId);
      if (!v) return;
      const toStop = s.toStop;
      const at = s.doorsAt ? stopOf(s.doorsAt) : null;
      // 停在站上时「下一站」是这一站之后按行驶顺序的那一站：刚上车的这一站不算（这一趟门开着也不能下车，
      // 在首站还要等班次——显示「下一站：魔法街」等于告诉孩子车要回魔法街）
      const nextId = followingStop(v);
      const next = nextId ? stopOf(nextId) : null;
      if (s.phase === 'aboard' && !this.cabin) this.mountCabin(v);
      if (this.cabin && this.cabin.svg.dataset.lights !== this.lights) this.cabin.svg.dataset.lights = this.lights;
      const arrived = s.doorsAt === s.toStop;
      const crowded = core.crowdedStop;
      const nextEn = crowded ? (at ? 'Busy stop. Please wait.' : 'Busy stop. Stay aboard.') :
        at ? (arrived ? 'This is your stop!' : `At ${at.en}`) : next ? `Next: ${next.en}` : 'On the way';
      const nextZh = crowded ? (at ? '站台拥挤，等一等。' : '站台拥挤，可在下一站下车。') :
        at ? (arrived ? '到站啦，请下车！' : `已到${at.zh}`) : next ? `下一站：${next.zh}` : '行驶中';
      this.hudKey = this.showHud('ride', [s.phase, v.routeId, s.toStop, nextEn, v.atStop, s.doorsAt, v.doorOpen, v.riders.length], () => {
        this.cabin?.syncDoor();
        this.rideHud.update({
          state: s.phase === 'aboard' ? 'aboard' : 'alighting',
          routeId: v.routeId,
          // 线路名 + 目的站（线路色块里的号码在左边）
          toEn: `${routeOf(v.routeId).en} → ${stopOf(toStop).en}`,
          toZh: `${routeOf(v.routeId).zh} → ${stopOf(toStop).zh}`,
          nextEn,
          nextZh,
          canGetOff: s.doorsAt !== null && v.doorOpen && v.speed === 0 && v.atStop === s.doorsAt,
          current: v.atStop, next: nextId, destination: toStop,
        });
      });
      return;
    }
    // 状态条：等车（面板被关掉时也看得见）与上次留下的乘车
    if (s.phase === 'waiting' && s.routeId && s.toStop && s.stopId) {
      const to = stopOf(s.toStop);
      const eta = core.nextEta(s.stopId, s.routeId);
      const mins = eta === null ? 0 : Math.max(1, Math.ceil(eta / 60_000));
      const when = eta === null ? 'No more buses today' : eta < BUS_ETA_SOON_MS ? 'Bus is coming!' : mins === 1 ? 'Bus in 1 min' : `Bus in ${mins} min`;
      const whenZh = eta === null ? '今天没有车了' : eta < BUS_ETA_SOON_MS ? '车来啦！' : `${mins} 分钟后到`;
      this.rideHud.chipsOnly('waiting');
      this.rideHud.showChip('waiting', {
        icon: '🚌',
        en: `Waiting for Line ${lineNo(s.routeId)} to ${to.en} · ${when}`,
        zh: `等 ${lineNo(s.routeId)} 路去${to.zh} · ${whenZh}`,
        actionEn: 'Stop Waiting',
        actionZh: '不等了',
        onAction: () => core.stopWaiting(),
      });
    } else if (s.phase === 'leftover' && s.leftover) {
      const aboard = s.leftover.status === 'aboard';
      this.rideHud.chipsOnly('leftover');
      this.rideHud.showChip('leftover', {
        icon: '🎫',
        en: aboard ? 'You still have a bus ride to finish.' : 'You have a bus ride left over from before.',
        zh: aboard ? '你还有一次没下车的乘车。' : '你之前还有一次没上车的乘车。',
        actionEn: aboard ? 'Finish the Ride' : 'Cancel and Get My Money Back',
        actionZh: aboard ? '了结这次乘车' : '取消并退钱',
        onAction: () => core.resolveLeftover(),
      });
    } else {
      this.rideHud.hide();
    }
    this.hudKey = '';
  }

  /** HUD 的输入拼成一个键：没变就什么都不做 */
  private showHud(kind: string, parts: readonly unknown[], paint: () => void): string {
    const key = `${kind}|${parts.join('|')}`;
    if (key !== this.hudKey) paint();
    return key;
  }

  /** 车内小视图的人物：公共角色渲染器的坐姿（司机在岗时加制服和握方向盘手势）；外观没变就复用 */
  private driverPortrait(): BusDriverArt {
    const { game } = this.o;
    const uniform = this.playerUniform();
    const gesture = 'steer';
    const sig = `${uniform ?? ''}|${gesture ?? ''}`;
    if (this.hudArtDirty || sig !== this.cabinSig) {
      this.hudArtDirty = false;
      this.cabinSig = sig;
      const look = { appearance: game.s.profile.appearance, outfit: game.s.profile.outfit };
      const bags = this.o.readEquippedBags();
      const artKey = `sit#${JSON.stringify(look.appearance)}#${JSON.stringify(look.outfit)}#${JSON.stringify(bags)}#${sig}`;
      if (artKey !== this.cabinArtKey) {
        this.cabinArtKey = artKey;
        // 整个 <svg> 原样放进去（角色渲染器的输出带 viewBox）：去掉外层 <svg> 再塞进 HTML 的 div，里面的节点就不是 SVG 了，一个都画不出来
        this.cabinPlayer = sharedSvgTemplateCache.getOrCreate(`buscabin:${artKey}`, () =>
          renderCharacterSVG(look, game.content, { pose: 'sit', expression: 'smile', facing: BUS_DRIVER_SEAT.facing, uniform, gesture, equippedBags: bags }),
        );
      }
      const pet = game.s.pet;
      const def = game.content.petDef(pet.kind);
      const petKey = def ? `${pet.kind}#${pet.accessory ?? ''}#${pet.color ?? ''}` : '';
      if (petKey !== this.cabinPetKey) {
        this.cabinPetKey = petKey;
        this.cabinPet = def ? sharedSvgTemplateCache.getOrCreate(`buscabinpet:${petKey}`, () => renderPetSVG(pet.kind, def, { accessory: pet.accessory, color: pet.color, happy: true })) : null;
      }
    }
    return { key: `${this.cabinArtKey}|${this.cabinPetKey}`, playerSvg: this.cabinPlayer, petSvg: this.cabinPet };
  }
}

function walletCoinsOf(game: Game): number {
  const inv = game.s.inventory;
  return inv.cashWallet ? sumCash(inv.cashWallet) : inv.coins;
}

/** 默认网关：真实的 storage/busGateway（服务端权威；离线即失败，本地不垫付、不退款） */
function busGatewayPort(game: Game): BusGatewayPort {
  return {
    reserve: (leg) => reserveBusRide(game, leg),
    pay: (rideId, mode) => payBusRide(game, rideId, mode),
    board: (rideId) => boardBusRide(game, rideId),
    finish: (rideId, stopId) => finishBusRide(game, rideId, stopId),
    cancel: (rideId) => cancelBusRide(game, rideId),
    completeDriverTask: (taskId, stopsServed, busId) => completeBusDriverTask(game, taskId, stopsServed, { busId }),
    readCard: async () => {
      const res = await readBusCard(game);
      return res.ok ? { ok: true, rides: res.value?.rides ?? null } : { ok: false, offline: res.offline };
    },
    readActiveRide: async () => {
      const res = await readActiveBusRide(game);
      return res.ok ? { ok: true, ride: res.value } : { ok: false, offline: res.offline };
    },
  };
}
