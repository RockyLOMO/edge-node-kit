/**
 * 48 号：小镇公交运行时的编排层（TownBusCore，零 DOM）——用假的车辆模拟和假的服务端网关跑通真实流程。
 * 覆盖：到站递出付款面板（绝不自动付款）→ 预约 → 付款 → 占座 → 确认上车；门在确认前关上（未付不扣、已付退款）；
 * 目的站自动下车与之后任意站免费下车；离线不付款、收班 / 满员不上车；上次留下的乘车；
 * 司机交接（车库 / 公司站）、五个命令与拒绝提示、跑完一圈交回任务拿工资、NPC 接班、离开小镇时交还。
 * 车辆节点、HUD、面板的 DOM 落地由 iPad 端到端验证，这里不碰。
 */
import { describe, expect, it } from 'vitest';
import { isPixelWalkable } from '../../../src/core/home/roomNav';
import { findPairedPortal } from '../../../src/core/scene/mapRegistry';
import { TOWN_DEPOT_GATE_STAND, TOWN_DEPOT_GATE_THRESHOLD, buildTownNavGrid } from '../../../src/core/scene/town/townSceneDef';
import { registryFromManifest } from '../../../src/core/scene/entityAudit';
import { townEntityBuild } from '../../../src/core/scene/town/townSceneDef';
import { entityAnchorPoint } from '../../../src/core/scene/navigation/worldAnchors';
import { busStopAnchors48 } from '../../../src/core/scene/town/townProps';
import type { BusCommandDetailMap, BusRideDto } from '../../../../shared/protocol';
import {
  BUS_DEPOT_SEED,
  BUS_ROUTE_SEEDS,
  type BusCommandResult,
  type BusDriverCommand,
  type BusId,
  type BusLandingGuard,
  type BusRouteId,
  type BusSim,
  type BusSimActor,
  type BusSimEvent,
  type BusStopId,
  type BusVehicleState,
  type TransitParticipantPort,
} from '../../../src/core/scene/bus_company/busContracts';
import type { BusRideFlowState, BusRidePanelView, BusRideWalkTarget } from '../../../src/core/scene/bus_company/busRideFlow';
import { busSpeechId } from '../../../src/core/scene/bus_company/busSpeech';
import type { BusDriverTaskState, BusWorkState } from '../../../src/core/scene/bus_company/busWork';
import { busEtaText } from '../../../src/ui/scene/bus_company/busPanels';
import { busDriverStatusText } from '../../../src/ui/scene/bus_company/busDriverHud';
import { BUS_SWEEP_MS, createTownBusSim, isBusStopPropKind, nearAnyBus, PLAYER_RIDER_ID, TownBusCore, type BusGatewayOutcome, type BusGatewayPort, type BusTapAction, type TownBusUiPort } from '../../../src/ui/scene/bus_company/townBusController';

// ───────────────────── 假的车辆模拟 ─────────────────────

const vehicle = (id: BusId, routeId: BusRouteId, over: Partial<BusVehicleState> = {}): BusVehicleState => ({
  id, routeId, color: routeId === 'bus_1' ? '#80C9B3' : '#F4B781', phase: 'cruise', s: 0, speed: 120, x: 1000, y: 663, heading: 0,
  doorOpen: false, braking: false, atStop: null, nextStop: null, dwellLeftMs: 0, riders: [], driver: 'npc', handover: false, ...over,
});

class FakeSim implements BusSim {
  readonly vehicles: BusVehicleState[];
  landingGuard: BusLandingGuard | null = null;

  setLandingGuard(guard: BusLandingGuard | null): void {
    this.landingGuard = guard;
  }
  readonly commands: { busId: BusId; cmd: BusDriverCommand }[] = [];
  readonly boards: [BusId, string][] = [];
  readonly destinations: [BusId, string, BusStopId][] = [];
  readonly alights: [BusId, string][] = [];
  readonly handoverRequests: BusId[] = [];
  readonly doorHolds: [BusId, boolean][] = [];
  readonly drivers = new Map<BusId, 'npc' | 'player'>();
  readonly steps: { dtMs: number; actors: readonly BusSimActor[] }[] = [];
  commandResult: BusCommandResult = { ok: true };
  handoverEta = new Map<BusId, number>();
  eta = new Map<string, number>();
  serviceOpen = true;
  private queued: BusSimEvent[] = [];

  constructor(vehicles: BusVehicleState[]) {
    this.vehicles = vehicles;
  }

  set(id: BusId, patch: Partial<BusVehicleState>): void {
    Object.assign(this.vehicle(id)!, patch);
  }

  emit(...events: BusSimEvent[]): void {
    this.queued.push(...events);
  }

  setNow(): void {}
  reset(): void {}
  step(dtMs: number, actors: readonly BusSimActor[]): BusSimEvent[] {
    this.steps.push({ dtMs, actors });
    const out = this.queued;
    this.queued = [];
    return out;
  }

  command(busId: BusId, cmd: BusDriverCommand): BusCommandResult {
    this.commands.push({ busId, cmd });
    return this.commandResult;
  }

  vehicle(busId: BusId): BusVehicleState | undefined {
    return this.vehicles.find((v) => v.id === busId);
  }

  /** 与真实模拟一致：只在车停稳（停站 / 待命 / 车位）时才能换司机 */
  setDriver(busId: BusId, driver: 'npc' | 'player'): BusCommandResult {
    const cur = this.vehicle(busId)!;
    const stopped = cur.speed === 0 && (cur.phase === 'boarding' || cur.phase === 'ready' || cur.phase === 'parked' || (cur.phase === 'depart' && cur.atStop !== null));
    if (!stopped) return { ok: false, reason: 'moving' };
    this.drivers.set(busId, driver);
    const v = this.vehicle(busId)!;
    v.driver = driver;
    // 交还给 NPC：回库交接的约定随之作废（对应模拟里「没人接手就恢复营运」）
    if (driver === 'npc') v.handover = false;
    return { ok: true };
  }

  /** 上下车事务期间按住车门（createBusSim 的 BusSimHandle 上才有） */
  holdDoor(busId: BusId, on: boolean): BusCommandResult {
    this.doorHolds.push([busId, on]);
    return { ok: true };
  }

  board(busId: BusId, riderId: string): BusCommandResult {
    const v = this.vehicle(busId)!;
    if (!v.doorOpen || !v.atStop || v.speed !== 0 || v.riders.length >= 8 || !this.serviceOpen) return { ok: false, reason: 'doors_closed' };
    v.riders.push(riderId);
    this.boards.push([busId, riderId]);
    return { ok: true };
  }

  /** 与真实模拟一致：只能在停站开门时下车 */
  alight(busId: BusId, riderId: string): BusCommandResult {
    const v = this.vehicle(busId)!;
    if (!v.doorOpen || v.speed !== 0) return { ok: false, reason: 'doors_closed' };
    const i = v.riders.indexOf(riderId);
    if (i < 0) return { ok: false, reason: 'not aboard' };
    v.riders.splice(i, 1);
    this.alights.push([busId, riderId]);
    return { ok: true };
  }

  canBoard(): BusCommandResult {
    return { ok: true };
  }

  setRiderDestination(busId: BusId, riderId: string, stopId: BusStopId): BusCommandResult {
    this.destinations.push([busId, riderId, stopId]);
    return { ok: true };
  }

  etaMs(busId: BusId, stopId: BusStopId): number | null {
    return this.eta.get(`${busId}@${stopId}`) ?? null;
  }

  nextArrivals(stopId: BusStopId): { busId: BusId; routeId: BusRouteId; etaMs: number }[] {
    return this.vehicles
      .map((v) => ({ busId: v.id, routeId: v.routeId, etaMs: this.etaMs(v.id, stopId) }))
      .filter((a): a is { busId: BusId; routeId: BusRouteId; etaMs: number } => a.etaMs !== null)
      .sort((a, b) => a.etaMs - b.etaMs);
  }

  isServiceOpen(): boolean {
    return this.serviceOpen;
  }

  riderBus(riderId: string): BusId | null {
    return this.vehicles.find((v) => v.riders.includes(riderId))?.id ?? null;
  }

  requestDepotHandover(busId: BusId): BusCommandResult {
    this.handoverRequests.push(busId);
    this.vehicle(busId)!.handover = true;
    return { ok: true };
  }

  busHandoverEtaMs(busId: BusId): number | null {
    return this.handoverEta.get(busId) ?? null;
  }
}

// ───────────────────── 假的服务端网关（可手动放行每一步） ─────────────────────

type Kind = 'reserve' | 'pay' | 'board' | 'finish' | 'cancel' | 'complete';
/** 假网关里的简称 → 协议里的真实命令名 */
type Cmd = 'reserve_bus_ride' | 'pay_bus_ride' | 'board_bus_ride' | 'finish_bus_ride' | 'cancel_bus_ride' | 'complete_bus_work_task';

function makeGateway() {
  const calls: { kind: Kind; args: readonly unknown[] }[] = [];
  const gates = new Map<Kind, (() => void)[]>();
  /** 需要手动 settle(kind) 才返回的命令 */
  const manual = new Set<Kind>();
  /** 这些命令返回离线失败 */
  const failing = new Set<Kind>();
  let card: { ok: true; rides: number | null } | { ok: false; offline: boolean } = { ok: true, rides: 4 };
  let ride: { ok: true; ride: BusRideDto | null } | { ok: false; offline: boolean } = { ok: true, ride: null };
  let wage = 8;

  const rideDto = (rideId: string, status: BusRideDto['status']) => ({ rideId, busId: 'bus_101', routeId: 'bus_1', fromStop: 'bus_magic', toStop: 'bus_park', status, paymentMode: null, createdAt: 0, expiresAt: null, paidAt: null, aboardAt: null });
  const gate = <K extends Cmd>(kind: Kind, args: readonly unknown[], detail: () => BusCommandDetailMap[K]): Promise<BusGatewayOutcome<K>> => {
    calls.push({ kind, args });
    const make = (): BusGatewayOutcome<K> => (failing.has(kind) ? { ok: false, offline: true, code: 'OFFLINE', messageEn: 'Offline.', messageZh: '离线' } : { ok: true, detail: detail() });
    if (!manual.has(kind)) return Promise.resolve(make());
    return new Promise((resolve) => {
      const list = gates.get(kind) ?? [];
      gates.set(kind, list);
      list.push(() => resolve(make()));
    });
  };

  const port: BusGatewayPort = {
    reserve: (leg) => gate<'reserve_bus_ride'>('reserve', [leg], () => ({ ride: rideDto(leg.rideId, 'reserved') as never, reused: false })),
    pay: (rideId, mode) => gate<'pay_bus_ride'>('pay', [rideId, mode], () => ({ ride: rideDto(rideId, 'paid') as never, paymentMode: mode, fare: mode === 'cash' ? 3 : 0, changeAmount: 0, changeBag: {} as never, cardRides: mode === 'card' ? 3 : null })),
    board: (rideId) => gate<'board_bus_ride'>('board', [rideId], () => ({ ride: rideDto(rideId, 'aboard') as never })),
    finish: (rideId, stopId) => gate<'finish_bus_ride'>('finish', [rideId, stopId], () => ({ ride: rideDto(rideId, 'alighted') as never })),
    cancel: (rideId) => gate<'cancel_bus_ride'>('cancel', [rideId], () => ({ ride: rideDto(rideId, 'cancelled') as never, refunded: true, refundMode: 'cash', refundAmount: 3, refundBag: {} as never, cardRides: null })),
    completeDriverTask: (taskId, stopsServed, busId) => gate<'complete_bus_work_task'>('complete', [taskId, stopsServed, busId], () => ({ taskId, job: 'driver', taskKey: 'D01', routeId: 'bus_1', wage, creditedAmount: wage, uncreditedAmount: 0, creditedBag: {} as never })),
    readCard: async () => card,
    readActiveRide: async () => ride,
  };
  return {
    port,
    calls,
    manual,
    failing,
    kinds: (): Kind[] => calls.map((c) => c.kind),
    argsOf: (kind: Kind): readonly unknown[] | undefined => calls.find((c) => c.kind === kind)?.args,
    settle(kind: Kind): void {
      const list = gates.get(kind);
      if (!list?.length) throw new Error(`没有在途的 ${kind}`);
      for (const fn of list.splice(0)) fn();
    },
    setCard(rides: number | null): void {
      card = { ok: true, rides };
    },
    setRide(r: BusRideDto | null): void {
      ride = { ok: true, ride: r };
    },
    setWage(amount: number): void {
      wage = amount;
    },
  };
}

/** 上次会话留下的一条乘车（服务端投影里的形状） */
function oldRide(status: BusRideDto['status']): BusRideDto {
  return { rideId: 'old-1', busId: 'bus_101', routeId: 'bus_1', fromStop: 'bus_magic', toStop: 'bus_plaza', status, paymentMode: status === 'reserved' ? null : 'cash', createdAt: 0, expiresAt: null, paidAt: null, aboardAt: null };
}

// ───────────────────── 界面端口记录器 ─────────────────────

function makeUi() {
  const log: string[] = [];
  const panelViews: BusRidePanelView[] = [];
  const says: string[] = [];
  const grounds: { aboard: boolean; at: unknown }[] = [];
  const follows: boolean[] = [];
  const followCameras: BusId[] = [];
  const busTaps: [BusId, string][] = [];
  const toasts: string[] = [];
  const gestures: (string | undefined)[] = [];
  /** 等车面板开着时「只改文字」的到站预计（不整块重画） */
  const etas: [string, string][] = [];
  let autoArrive = true;
  const ui: TownBusUiPort = {
    atBoardingPoint: () => true,
    crossThreshold: (_bus, done) => done(true),
    residentAboard: id => log.push('boarded:' + id),
    riderLanding: id => ({ point: busStopAnchors48().find(stop => stop.id === id)!.alight }),
    walk: (stopId: BusStopId, to: BusRideWalkTarget) => log.push(`walk:${stopId}:${to}`),
    walkToBus: (busId: BusId, onArrive: () => void) => {
      log.push(`walkToBus:${busId}`);
      if (autoArrive) onArrive();
    },
    stopWalk: () => log.push('stopWalk'),
    panel: (view) => {
      panelViews.push(view);
      log.push(`panel:${view}`);
    },
    setEta: (en, zh) => {
      etas.push([en, zh]);
      return true;
    },
    busTap: (busId: BusId, action: Exclude<BusTapAction, 'ride'>) => {
      busTaps.push([busId, action]);
      log.push(`busTap:${busId}:${action}`);
    },
    ground: (aboard, at) => {
      grounds.push({ aboard, at });
      log.push(`ground:${aboard}`);
    },
    say: (speechId) => {
      says.push(speechId);
      log.push(`say:${speechId}`);
    },
    gesture: (g) => {
      gestures.push(g);
      log.push(`gesture:${g ?? 'none'}`);
    },
    follow: (on) => {
      follows.push(on);
      log.push(`follow:${on}`);
    },
    followCamera: (busId) => followCameras.push(busId),
    toast: (en) => {
      toasts.push(en);
      log.push(`toast:${en}`);
    },
    refresh: () => undefined,
    sweep: () => undefined,
  };
  return { ui, log, panelViews, says, grounds, follows, followCameras, busTaps, toasts, gestures, etas, setAutoArrive: (v: boolean) => (autoArrive = v) };
}

const IDLE_WORK: BusWorkState = Object.freeze({ role: 'none', clerkTask: null, clerkDone: 0, driverTask: null });

function makeWork(task: BusDriverTaskState | null = null) {
  const state = { current: task ? ({ role: 'driver', clerkTask: null, clerkDone: 0, driverTask: task } as BusWorkState) : IDLE_WORK, bound: [] as string[], ended: 0 };
  return {
    state,
    work: {
      get: () => state.current,
      bindDriverBus: (busId: string) => {
        state.bound.push(busId);
        state.current = { ...state.current, driverTask: state.current.driverTask ? { ...state.current.driverTask, busId } : null };
      },
      endDriver: () => {
        state.ended += 1;
        state.current = IDLE_WORK;
      },
    },
  };
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function makeWorld(participants?: TransitParticipantPort) {
  const sim = new FakeSim([vehicle('bus_101', 'bus_1'), vehicle('bus_102', 'bus_1'), vehicle('bus_201', 'bus_2'), vehicle('bus_202', 'bus_2')]);
  const gw = makeGateway();
  const ui = makeUi();
  const work = makeWork();
  /** 客户端此刻能不能联网（断网后 isEconomyOnline 立刻为 false） */
  const net = { online: true };
  const core = new TownBusCore({ sim, participants, gateway: gw.port, ui: ui.ui, work: work.work, walletCoins: () => 20, online: () => net.online });
  return { sim, gw, ui, work, net, core };
}

/** 在魔法街等 1 路去公园，并让 bus_101 停稳开门 */
function waitingForBus(core: TownBusCore, sim: FakeSim, now = 1000): void {
  core.tapStop('bus_magic');
  core.walkArrived();
  core.chooseDestination('bus_park');
  sim.set('bus_101', { phase: 'boarding', atStop: 'bus_magic', doorOpen: true, nextStop: 'bus_market', speed: 0 });
  sim.emit({ type: 'doors_open', busId: 'bus_101', stopId: 'bus_magic' });
  core.tick(16, now, []);
}

describe('48 号 §5 — 到站递出付款面板 → 预约 → 付款 → 占座 → 上车', () => {
  it('站牌候车必须走到开门车的上车点才递出付款面板，站在队尾不能扣钱', async () => {
    const { core, sim, ui, gw } = makeWorld();
    let onDoor = false;
    let arrive!: () => void;
    ui.ui.atBoardingPoint = () => onDoor;
    ui.ui.walkToBus = (id, done) => {
      expect(id).toBe('bus_101');
      arrive = done;
    };
    waitingForBus(core, sim);
    expect(sim.doorHolds).toEqual([['bus_101', true]]);
    expect(ui.panelViews).not.toContain('boarding');
    core.pay('cash');
    expect(gw.calls).toHaveLength(0);
    onDoor = true;
    arrive();
    arrive();
    expect(ui.panelViews.filter(v => v === 'boarding')).toHaveLength(1);
    expect(gw.calls).toHaveLength(0);
    core.pay('cash');
    await flush();
    expect(gw.kinds()).toEqual(['reserve', 'pay', 'board']);
    expect(sim.boards).toEqual([['bus_101', PLAYER_RIDER_ID]]);
  });

  it.each(['cancel', 'depart'] as const)('走近时遇到 %s 释放车门，迟到的到达回调不递面板也不占座', cause => {
    const { core, sim, ui, gw } = makeWorld();
    let arrive!: () => void;
    let cancel!: () => void;
    ui.ui.atBoardingPoint = () => false;
    ui.ui.walkToBus = (_, done, aborted) => { arrive = done; cancel = aborted!; };
    waitingForBus(core, sim);
    if (cause === 'cancel') cancel();
    else {
      sim.set('bus_101', { phase: 'depart', doorOpen: false });
      sim.emit({ type: 'doors_close', busId: 'bus_101', stopId: 'bus_magic' });
      core.tick(16, 1100, []);
    }
    ui.ui.atBoardingPoint = () => true;
    arrive();
    core.pay('card');
    expect(core.flowState.phase).toBe('waiting');
    expect(ui.panelViews).not.toContain('boarding');
    expect(sim.doorHolds).toEqual([['bus_101', true], ['bus_101', false]]);
    expect(sim.boards).toEqual([]);
    expect(gw.calls).toHaveLength(0);
  });

  it('完整走通：钱只在用户点付款之后才动；上车默认开跟车视角', async () => {
    const { sim, gw, ui, core } = makeWorld();
    core.start(0);
    await flush();
    expect(core.card).toBe(4);
    waitingForBus(core, sim);
    expect(core.flowState).toMatchObject({ phase: 'boarding', busId: 'bus_101', routeId: 'bus_1', toStop: 'bus_park' });
    expect(ui.panelViews).toEqual(['none', 'destinations', 'waiting', 'boarding']);
    expect(ui.says).toContain(busSpeechId('bus-here'));
    // 付款面板开着：按住车门，车等人（最多 dwellMaxMs，由模拟封顶）
    expect(sim.doorHolds).toEqual([['bus_101', true]]);
    // 面板开着、巡检再多次：没有用户点击就没有任何请求（绝不自动付款）
    for (let t = 1000; t < 1000 + BUS_SWEEP_MS * 4; t += 100) core.tick(100, t, []);
    expect(gw.calls).toHaveLength(0);
    expect(core.flowState.phase).toBe('boarding');

    core.pay('card');
    await flush();
    expect(gw.kinds()).toEqual(['reserve', 'pay', 'board']);
    const rideId = (gw.argsOf('reserve')?.[0] as { rideId: string }).rideId;
    expect(gw.argsOf('reserve')?.[0]).toEqual({ rideId, busId: 'bus_101', routeId: 'bus_1', fromStop: 'bus_magic', toStop: 'bus_park' });
    expect(gw.argsOf('pay')).toEqual([rideId, 'card']);
    expect(gw.argsOf('board')).toEqual([rideId]);
    expect(sim.boards).toEqual([['bus_101', PLAYER_RIDER_ID]]);
    expect(sim.destinations).toEqual([['bus_101', PLAYER_RIDER_ID, 'bus_park']]);
    expect(core.riding).toBe(true);
    expect(core.card).toBe(3); // 刷卡后卡里剩 3 次（来自服务端回执）
    expect(ui.grounds).toEqual([{ aboard: true, at: null }]);
    expect(ui.follows).toEqual([true]);
    expect(core.follow).toBe(true);
    // 上车事务完成：松开车门
    expect(sim.doorHolds).toEqual([['bus_101', true], ['bus_101', false]]);
    // 跟车：每帧把镜头目标放到这辆车上
    core.tick(16, 5000, []);
    expect(ui.followCameras).toEqual(['bus_101']);
    // 47 号的真实手势：刷卡时主角手里捏着公交卡，离地上车那一刻收回
    expect(ui.gestures).toEqual(['tap_card', undefined]);
  });

  it('付现金：递钱的手势，票价与找零全由服务端决定', async () => {
    const { sim, gw, ui, core } = makeWorld();
    waitingForBus(core, sim);
    core.pay('cash');
    await flush();
    expect(ui.gestures[0]).toBe('offer_cash');
    expect(gw.argsOf('pay')).toEqual([gw.argsOf('reserve')?.[0] && (gw.argsOf('reserve')?.[0] as { rideId: string }).rideId, 'cash']);
    expect(ui.says).toContain(busSpeechId('pay-cash'));
    expect(core.riding).toBe(true);
  });

  it('同一趟停靠只递一次面板；车开走后回到等车，下一趟再递', () => {
    const { sim, ui, core } = makeWorld();
    waitingForBus(core, sim);
    core.tick(BUS_SWEEP_MS, 2000, []);
    expect(ui.panelViews.filter((v) => v === 'boarding')).toHaveLength(1);
    sim.set('bus_101', { doorOpen: false, atStop: null, phase: 'depart' });
    sim.emit({ type: 'doors_close', busId: 'bus_101', stopId: 'bus_magic' }, { type: 'depart', busId: 'bus_101', stopId: 'bus_magic' });
    core.tick(16, 2100, []);
    expect(core.flowState.phase).toBe('waiting');
    expect(sim.doorHolds.at(-1)).toEqual(['bus_101', false]);
    sim.set('bus_102', { phase: 'boarding', atStop: 'bus_magic', doorOpen: true, speed: 0 });
    sim.emit({ type: 'doors_open', busId: 'bus_102', stopId: 'bus_magic' });
    core.tick(16, 2200, []);
    expect(core.flowState).toMatchObject({ phase: 'boarding', busId: 'bus_102' });
    expect(ui.panelViews.filter((v) => v === 'boarding')).toHaveLength(2);
  });

  it('点一辆停稳开门的车 = 走到车门进同一个流程；行驶中的车点不动', () => {
    const { sim, ui, core } = makeWorld();
    sim.set('bus_201', { phase: 'boarding', atStop: 'bus_plaza', doorOpen: true, speed: 0 });
    expect(core.busTapAction('bus_101')).toBeNull();
    expect(core.busTapAction('bus_201')).toBe('ride');
    core.tapBus('bus_201');
    expect(core.flowState).toMatchObject({ phase: 'walking', stopId: 'bus_plaza', busId: 'bus_201' });
    expect(ui.log).toEqual(['panel:none', 'walk:bus_plaza:door']);
    // 点了这辆车、正走过去：车门就已经按住——孩子还没走到车门口，车不能开走
    expect(sim.doorHolds).toEqual([['bus_201', true]]);
    // 双线站：先选线路；这辆车是 2 路
    core.walkArrived();
    expect(core.flowState).toMatchObject({ phase: 'choosing', routeId: null });
    expect(sim.doorHolds).toEqual([['bus_201', true]]);
    core.chooseLine('bus_2');
    core.chooseDestination('bus_company');
    expect(core.flowState).toMatchObject({ phase: 'waiting', routeId: 'bus_2', toStop: 'bus_company', busId: 'bus_201' });
    // 选完目的站在车门边等付款面板：车门的按住不松（松开车就按 8 秒的最短停留开走了）
    expect(sim.doorHolds).toEqual([['bus_201', true]]);
    // 选到另一条线：不再锁定这辆车
    core.tapStop('bus_plaza');
    core.walkArrived();
    core.chooseLine('bus_1');
    core.chooseDestination('bus_bank');
    expect(core.flowState).toMatchObject({ phase: 'waiting', routeId: 'bus_1', busId: null });
    // 换成另一条线等车：这辆车的门松开
    expect(sim.doorHolds.at(-1)).toEqual(['bus_201', false]);
  });

  it('离线：只显示最后一次知道的余额，不发起任何请求', async () => {
    const { sim, gw, ui, net, core } = makeWorld();
    core.start(0);
    await flush();
    // 进场景后断网：面板显示的是最后一次知道的余额，付款发不出去
    net.online = false;
    waitingForBus(core, sim);
    expect(core.online).toBe(false);
    expect(core.card).toBe(4); // 最后一次知道的
    core.pay('cash');
    await flush();
    expect(gw.calls).toHaveLength(0);
    expect(ui.says.at(-1)).toBe(busSpeechId('offline'));
    expect(core.flowState.phase).toBe('boarding');
  });

  it('收班 / 满员：不上车', () => {
    const closed = makeWorld();
    closed.sim.serviceOpen = false;
    waitingForBus(closed.core, closed.sim);
    expect(closed.core.flowState.phase).toBe('idle');
    expect(closed.ui.says).toContain(busSpeechId('service-closed'));

    const full = makeWorld();
    full.sim.set('bus_101', { riders: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'] });
    waitingForBus(full.core, full.sim);
    expect(full.core.flowState.phase).toBe('waiting');
    expect(full.ui.says).toContain(busSpeechId('bus-full'));
    expect(full.ui.panelViews).not.toContain('boarding');
    full.core.pay('cash');
    expect(full.gw.calls).toHaveLength(0);
  });
});

describe('48 号 §5 — 门在确认前关上了、到站下车、坐过站', () => {
  it('付款回执只开启步行，抵达门槛后才占座，服务端确认后才离开站台', async () => {
    const { sim, gw, ui, core } = makeWorld();
    let arrived!: (ok: boolean) => void;
    ui.ui.crossThreshold = (bus, done) => {
      expect(bus).toMatchObject({ id: 'bus_101', atStop: 'bus_magic', phase: 'boarding', doorOpen: true, speed: 0 });
      arrived = done;
    };
    gw.manual.add('board');
    waitingForBus(core, sim);
    core.pay('cash');
    await flush();
    core.pay('cash');
    expect(core.flowState).toMatchObject({ paid: true, seated: false, phase: 'paying' });
    expect(gw.kinds()).toEqual(['reserve', 'pay']);
    expect(sim.boards).toEqual([]);
    expect(ui.grounds).toEqual([]);
    arrived(true);
    arrived(true);
    expect(gw.kinds()).toEqual(['reserve', 'pay', 'board']);
    expect(sim.boards).toEqual([['bus_101', PLAYER_RIDER_ID]]);
    expect(ui.grounds).toEqual([]);
    gw.settle('board');
    await flush();
    expect(ui.grounds).toEqual([{ aboard: true, at: null }]);
  });

  it.each(['blocked', 'closed', 'dispose'])('登车步行中断 %s 时不提交迟到的登车回调，不重复扣款或退款', async interruption => {
    const { sim, gw, ui, core } = makeWorld();
    let arrived!: (ok: boolean) => void;
    ui.ui.crossThreshold = (_, done) => { arrived = done; };
    waitingForBus(core, sim);
    core.pay('cash');
    await flush();
    if (interruption === 'dispose') core.dispose();
    else if (interruption === 'closed') {
      sim.set('bus_101', { doorOpen: false });
      sim.emit({ type: 'doors_close', busId: 'bus_101', stopId: 'bus_magic' });
      core.tick(16, 2000, []);
    } else arrived(false);
    arrived(true);
    await flush();
    expect(sim.boards).toEqual([]);
    expect(ui.grounds).toEqual([]);
    expect(core.riding).toBe(false);
    // Unmount leaves the authoritative paid record for the existing recovery transaction.
    expect(gw.kinds()).toEqual(interruption === 'dispose' ? ['reserve', 'pay'] : ['reserve', 'pay', 'cancel']);
    if (interruption === 'dispose') expect(sim.landingGuard).toBeNull();
    else expect(gw.argsOf('cancel')?.[0]).toBe(gw.argsOf('pay')?.[0]);
    expect(sim.doorHolds.at(-1)).toEqual(['bus_101', false]);
  });

  it('站台全满时手动下车在门开期间按可见帧退避，放出安全位置才发生一次结算', async () => {
    const door: string[] = [];
    const { sim, gw, ui, core } = makeWorld({
      waitingRiders: () => [{ npcId: 'kai', from: 'bus_market', to: 'bus_park', routeId: 'bus_1' }],
      approachBusDoor: npcId => { door.push('approach ' + npcId); return 'walking'; },
      cancelBusApproach: busId => { door.push('yield ' + busId); },
      riderBoarded: () => { throw new Error('An incoming walker cannot board through the exiting party'); },
      riderAlighted: () => {}, ridersDetached: () => {},
    });
    waitingForBus(core, sim);
    core.pay('cash');
    await flush();
    const market = busStopAnchors48().find(s => s.id === 'bus_market')!;
    const landing = { point: market.alight, companion: market.wait };
    const tries: boolean[] = [];
    let blocked = true;
    let delivered: unknown;
    ui.ui.riderLanding = (stop, rider, nearby) => {
      expect([stop, rider]).toEqual(['bus_market', PLAYER_RIDER_ID]);
      expect(door).toEqual(['approach kai', 'yield bus_101']);
      tries.push(nearby);
      return blocked ? null : landing;
    };
    ui.ui.ground = (_aboard, _at, chosen) => { delivered = chosen; };
    sim.set('bus_101', { phase: 'boarding', atStop: 'bus_market', doorOpen: true, speed: 0 });
    sim.emit({ type: 'doors_open', busId: 'bus_101', stopId: 'bus_market' });
    core.tick(16, 3000, []);
    core.getOff();
    core.getOff();
    expect(core.crowdedStop).toBe('bus_market');
    expect(core.riding).toBe(true);
    expect(sim.riderBus(PLAYER_RIDER_ID)).toBe('bus_101');
    expect(gw.kinds()).toEqual(['reserve', 'pay', 'board']);
    core.tick(249, 3000, []);
    expect(tries).toEqual([false]);
    core.tick(1, 3000, []);
    expect(tries).toEqual([false, true]);
    blocked = false;
    core.tick(499, 3000, []);
    expect(delivered).toBeUndefined();
    core.tick(1, 3000, []);
    await flush();
    expect(delivered).toBe(landing);
    expect(core.crowdedStop).toBeNull();
    expect(core.riding).toBe(false);
    expect(sim.alights).toEqual([['bus_101', PLAYER_RIDER_ID]]);
    expect(gw.kinds()).toEqual(['reserve', 'pay', 'board', 'finish']);
    expect(gw.argsOf('finish')?.[1]).toBe('bus_market');
    core.tick(BUS_SWEEP_MS, 3000, []);
    expect(door).toEqual(['approach kai', 'yield bus_101', 'approach kai']);
  });

  it('中途站没有落点直到关门，释放时不会在行驶中跳去旧站', async () => {
    const { sim, gw, ui, core } = makeWorld();
    waitingForBus(core, sim);
    core.pay('cash');
    await flush();
    const available = ui.ui.riderLanding;
    ui.ui.riderLanding = () => null;
    sim.set('bus_101', { phase: 'boarding', atStop: 'bus_market', doorOpen: true, speed: 0 });
    sim.emit({ type: 'doors_open', busId: 'bus_101', stopId: 'bus_market' });
    core.tick(16, 3000, []);
    core.getOff();
    sim.set('bus_101', { phase: 'depart', doorOpen: false });
    sim.emit({ type: 'doors_close', busId: 'bus_101', stopId: 'bus_market' });
    core.tick(16, 3200, []);
    ui.ui.riderLanding = available;
    core.tick(1000, 4200, []);
    expect(core.riding).toBe(true);
    expect(sim.riderBus(PLAYER_RIDER_ID)).toBe('bus_101');
    expect(ui.grounds).toEqual([{ aboard: true, at: null }]);
    sim.set('bus_101', { phase: 'boarding', atStop: 'bus_plaza', doorOpen: true, speed: 0 });
    sim.emit({ type: 'doors_open', busId: 'bus_101', stopId: 'bus_plaza' });
    core.tick(16, 5000, []);
    core.getOff();
    await flush();
    expect(gw.argsOf('finish')?.[1]).toBe('bus_plaza');
    expect(gw.kinds()).toEqual(['reserve', 'pay', 'board', 'finish']);
  });

  it('还没付钱门就关了：只取消预约，不付款、不占座；迟到的预约回执被丢弃', async () => {
    const { sim, gw, ui, core } = makeWorld();
    gw.manual.add('reserve');
    waitingForBus(core, sim);
    core.pay('cash');
    expect(gw.kinds()).toEqual(['reserve']);
    sim.set('bus_101', { doorOpen: false });
    sim.emit({ type: 'doors_close', busId: 'bus_101', stopId: 'bus_magic' });
    core.tick(16, 2000, []);
    expect(core.flowState.phase).toBe('waiting');
    // 预约其实成功了，但门已经关了：回执作废，只把预约取消掉
    gw.settle('reserve');
    await flush();
    expect(gw.kinds()).toEqual(['reserve', 'cancel']);
    expect(gw.argsOf('cancel')?.[1]).toBeUndefined();
    expect(sim.boards).toEqual([]);
    expect(core.riding).toBe(false);
    expect(ui.grounds).toEqual([]);
  });

  it('已付但还没上车门就关了：释放座位并原路退一次；迟到的上车回执被丢弃', async () => {
    const { sim, gw, ui, core } = makeWorld();
    gw.manual.add('board');
    waitingForBus(core, sim);
    core.pay('cash');
    await flush();
    expect(gw.kinds()).toEqual(['reserve', 'pay', 'board']);
    expect(sim.boards).toEqual([['bus_101', PLAYER_RIDER_ID]]);
    sim.set('bus_101', { doorOpen: false });
    sim.emit({ type: 'doors_close', busId: 'bus_101', stopId: 'bus_magic' });
    core.tick(16, 2000, []);
    expect(core.flowState.phase).toBe('waiting');
    gw.settle('board');
    await flush();
    expect(gw.kinds()).toEqual(['reserve', 'pay', 'board', 'cancel']);
    // 钱已原路退回；车门此刻已经关了，车辆模拟放不掉这个座位——留到它下一次停站开门再放（见「残留的座位」用例）
    expect(sim.alights).toEqual([]);
    expect(sim.vehicle('bus_101')!.riders).toEqual([PLAYER_RIDER_ID]);
    expect(core.riding).toBe(false);
    expect(ui.grounds).toEqual([]);
    expect(core.flowState).toMatchObject({ phase: 'waiting', paid: false, rideId: null });
  });

  it('付款在途、已经占座只等服务器确认：巡检不会把这个座位当成残留放掉', async () => {
    const { sim, gw, core } = makeWorld();
    gw.manual.add('board');
    waitingForBus(core, sim);
    core.pay('cash');
    await flush();
    expect(core.flowState).toMatchObject({ phase: 'paying', seated: true });
    // 过了好几次巡检（每 250 毫秒一次）：座位还在
    core.tick(16, 300, []);
    core.tick(16, 600, []);
    core.tick(16, 900, []);
    expect(sim.vehicle('bus_101')!.riders).toEqual([PLAYER_RIDER_ID]);
    gw.settle('board');
    await flush();
    expect(core.riding).toBe(true);
    expect(sim.riderBus(PLAYER_RIDER_ID)).toBe('bus_101');
  });

  it('退款没被服务端确认：不再接新意图，留一个可点了结的入口；确认后恢复', async () => {
    const { sim, gw, core } = makeWorld();
    gw.manual.add('board');
    waitingForBus(core, sim);
    core.pay('cash');
    await flush();
    expect(gw.kinds()).toEqual(['reserve', 'pay', 'board']); // 上车确认还在路上
    // 服务端没确认上车（离线）→ 释放座位、原路退一次；退款也没确认
    gw.failing.add('board');
    gw.failing.add('cancel');
    gw.settle('board');
    await flush();
    expect(gw.kinds()).toEqual(['reserve', 'pay', 'board', 'cancel']);
    expect(sim.alights).toEqual([['bus_101', PLAYER_RIDER_ID]]);
    expect(core.flowState).toMatchObject({ phase: 'leftover', leftover: { rideId: gw.argsOf('cancel')?.[0], status: 'paid' } });
    // 没确认之前不接新的意图（不能悄悄再付第二笔）
    core.tapStop('bus_bank');
    expect(core.flowState.phase).toBe('leftover');
    // 网络还没好：再点一次状态条，退款还是确认不了，入口留着
    core.resolveLeftover();
    await flush();
    expect(core.flowState.phase).toBe('leftover');
    expect(gw.kinds().filter((k) => k === 'cancel')).toHaveLength(2);
    // 网络恢复：再点一次状态条，退款确认，回到空闲
    gw.failing.delete('cancel');
    core.resolveLeftover();
    await flush();
    expect(core.flowState.phase).toBe('idle');
  });

  it('目的站到了：提示到站；停留结束自动安全下车（不二次扣费），人落在下车点', async () => {
    const { sim, gw, ui, core } = makeWorld();
    waitingForBus(core, sim);
    core.pay('cash');
    await flush();
    const rideId = gw.argsOf('board')?.[0];
    // 离站：报下一站；到目的站开门：dest-reached
    sim.set('bus_101', { atStop: null, doorOpen: false, nextStop: 'bus_park' });
    sim.emit({ type: 'depart', busId: 'bus_101', stopId: 'bus_magic' });
    core.tick(16, 3000, []);
    expect(ui.says).toContain(busSpeechId('next-stop-park'));
    sim.set('bus_101', { phase: 'boarding', atStop: 'bus_park', doorOpen: true, speed: 0 });
    sim.emit({ type: 'doors_open', busId: 'bus_101', stopId: 'bus_park' });
    core.tick(16, 3100, []);
    expect(ui.says).toContain(busSpeechId('dest-reached'));
    expect(core.flowState.doorsAt).toBe('bus_park');
    // 停留结束：车辆模拟把乘客安全送下车
    sim.set('bus_101', { riders: [], doorOpen: false, atStop: null });
    sim.emit({ type: 'auto_alight', busId: 'bus_101', stopId: 'bus_park', riderId: PLAYER_RIDER_ID });
    core.tick(16, 3200, []);
    expect(gw.argsOf('finish')).toEqual([rideId, 'bus_park']);
    expect(ui.says).toContain(busSpeechId('missed-auto'));
    expect(ui.grounds.at(-1)).toEqual({ aboard: false, at: { stopId: 'bus_park' } });
    expect(core.riding).toBe(false);
    expect(core.follow).toBe(false);
    // 结算只发一次 finish，没有任何付款 / 取消
    expect(gw.kinds()).toEqual(['reserve', 'pay', 'board', 'finish']);
    await flush();
    expect(core.flowState.phase).toBe('idle');
  });

  it('自己点「下车」：车停稳开门才成立；中间任何一站都可以下', async () => {
    const { sim, gw, ui, core } = makeWorld();
    waitingForBus(core, sim);
    core.pay('cash');
    await flush();
    sim.set('bus_101', { atStop: null, doorOpen: false, nextStop: 'bus_market' });
    core.tick(16, 3000, []);
    core.getOff();
    expect(core.flowState.phase).toBe('aboard'); // 行驶中不能下
    sim.set('bus_101', { phase: 'boarding', atStop: 'bus_market', doorOpen: true, speed: 0 });
    sim.emit({ type: 'doors_open', busId: 'bus_101', stopId: 'bus_market' });
    core.tick(16, 3100, []);
    core.getOff();
    expect(gw.argsOf('finish')?.[1]).toBe('bus_market');
    expect(sim.alights).toEqual([['bus_101', PLAYER_RIDER_ID]]);
    expect(ui.grounds.at(-1)).toEqual({ aboard: false, at: { stopId: 'bus_market' } });
  });

  it('坐过站：车带着人离开目的站 → stay-on；之后任意一站免费下车', async () => {
    const { sim, gw, ui, core } = makeWorld();
    waitingForBus(core, sim);
    core.pay('cash');
    await flush();
    sim.set('bus_101', { phase: 'boarding', atStop: 'bus_park', doorOpen: true, nextStop: 'bus_bank', speed: 0 });
    sim.emit({ type: 'doors_open', busId: 'bus_101', stopId: 'bus_park' });
    core.tick(16, 3000, []);
    sim.set('bus_101', { atStop: null, doorOpen: false });
    sim.emit({ type: 'depart', busId: 'bus_101', stopId: 'bus_park' });
    core.tick(16, 3100, []);
    expect(ui.says).toContain(busSpeechId('stay-on'));
    expect(core.riding).toBe(true);
    sim.set('bus_101', { phase: 'boarding', atStop: 'bus_bank', doorOpen: true, speed: 0 });
    sim.emit({ type: 'doors_open', busId: 'bus_101', stopId: 'bus_bank' });
    core.tick(16, 3200, []);
    core.getOff();
    expect(gw.argsOf('finish')?.[1]).toBe('bus_bank');
    expect(gw.kinds().filter((k) => k === 'pay' || k === 'cancel')).toEqual(['pay']);
  });

  it('拖镜头：跟车视角立刻松开；可再点回来', async () => {
    const { sim, ui, core } = makeWorld();
    waitingForBus(core, sim);
    core.pay('cash');
    await flush();
    core.releaseFollow();
    expect(core.follow).toBe(false);
    expect(ui.follows.at(-1)).toBe(false);
    core.tick(16, 5000, []);
    expect(ui.followCameras).toEqual([]);
    core.toggleFollow();
    expect(core.follow).toBe(true);
    core.tick(16, 5100, []);
    expect(ui.followCameras).toEqual(['bus_101']);
  });

  it('进场景读到上次留下的乘车：不在这里上车；点状态条取消（已付的原路退一次）', async () => {
    const { gw, core } = makeWorld();
    gw.setRide(oldRide('paid'));
    core.start(0);
    await flush();
    expect(core.flowState).toMatchObject({ phase: 'leftover', leftover: { rideId: 'old-1', status: 'paid' } });
    expect(core.busTapAction('bus_101')).toBeNull();
    core.resolveLeftover();
    await flush();
    expect(gw.argsOf('cancel')).toEqual(['old-1']);
    expect(core.flowState.phase).toBe('idle');
  });
});

describe('48 号 §7 / §11.4 — 司机半自动模式', () => {
  const task: BusDriverTaskState = { taskId: 'T1', routeId: 'bus_1', wage: 8, busId: null };

  /** 交接：bus_102 回库待命 → 点车身 → 坐上驾驶座 */
  function seated(world: ReturnType<typeof makeWorld>): void {
    const { sim, core } = world;
    sim.handoverEta.set('bus_101', 90_000);
    sim.handoverEta.set('bus_102', 20_000);
    core.syncDriverTask();
    sim.set('bus_102', { phase: 'ready', doorOpen: true, ...BUS_DEPOT_SEED.slots[1], heading: Math.PI / 2, speed: 0 });
    sim.emit({ type: 'handover_ready', busId: 'bus_102', slot: 1 });
    core.tick(16, 300, []);
    core.tapBus('bus_102');
    core.takeDriverSeat('bus_102');
  }

  it('1 路：让回库交接用时最短的车回库，主角去车库门口等', () => {
    const world = makeWorld();
    const { sim, core, ui } = world;
    world.work.state.current = { role: 'driver', clerkTask: null, clerkDone: 0, driverTask: task };
    sim.handoverEta.set('bus_101', 90_000);
    sim.handoverEta.set('bus_102', 20_000);
    core.syncDriverTask();
    expect(core.driverSession).toMatchObject({ busId: 'bus_102', routeId: 'bus_1', where: 'depot', phase: 'awaiting' });
    expect(sim.handoverRequests).toEqual(['bus_102']);
    expect(core.driverWaitHint().en).toContain('depot gate');
    // 别的车（停稳开门的）只提示去哪儿等
    sim.set('bus_101', { phase: 'boarding', atStop: 'bus_magic', doorOpen: true, speed: 0 });
    expect(core.busTapAction('bus_101')).toBe('wait');
    core.tapBus('bus_101');
    expect(ui.busTaps).toEqual([['bus_101', 'wait']]);
    expect(core.driverSession?.phase).toBe('awaiting');
  });

  it('2 路：绑定下一班到公交公司站的车，在公司站直接交接，不让它先回库', () => {
    const world = makeWorld();
    const { sim, core } = world;
    world.work.state.current = { role: 'driver', clerkTask: null, clerkDone: 0, driverTask: { ...task, routeId: 'bus_2', wage: 12 } };
    sim.eta.set('bus_201@bus_company', 40_000);
    sim.eta.set('bus_202@bus_company', 10_000);
    core.syncDriverTask();
    expect(core.driverSession).toMatchObject({ busId: 'bus_202', where: 'stop', phase: 'awaiting' });
    expect(sim.handoverRequests).toEqual([]);
    expect(core.driverWaitHint().en).toContain('Bus Company stop');
    sim.set('bus_202', { phase: 'boarding', atStop: 'bus_company', doorOpen: true, speed: 0 });
    sim.emit({ type: 'doors_open', busId: 'bus_202', stopId: 'bus_company' });
    core.tick(16, 300, []);
    expect(core.driverSession?.phase).toBe('ready');
    expect(core.busTapAction('bus_202')).toBe('seat');
  });

  it('已有车在车库里：直接让那辆待命，不用等；车位上待命的车没开门也可以点', () => {
    const world = makeWorld();
    const { sim, core } = world;
    world.work.state.current = { role: 'driver', clerkTask: null, clerkDone: 0, driverTask: task };
    sim.set('bus_101', { phase: 'ready', doorOpen: false, speed: 0, ...BUS_DEPOT_SEED.slots[0], heading: Math.PI / 2 });
    core.syncDriverTask();
    expect(core.driverSession).toMatchObject({ busId: 'bus_101', where: 'depot', phase: 'ready' });
    expect(sim.handoverRequests).toEqual(['bus_101']);
    expect(core.busTapAction('bus_101')).toBe('seat');
  });

  it('公司站交接的车开走了、主角没来得及上车：回到「去站上等」，下一趟到站再交接', () => {
    const world = makeWorld();
    const { sim, core } = world;
    world.work.state.current = { role: 'driver', clerkTask: null, clerkDone: 0, driverTask: { ...task, routeId: 'bus_2', wage: 12 } };
    sim.eta.set('bus_201@bus_company', 40_000);
    sim.eta.set('bus_202@bus_company', 10_000);
    core.syncDriverTask();
    sim.set('bus_202', { phase: 'boarding', atStop: 'bus_company', doorOpen: true, speed: 0 });
    sim.emit({ type: 'doors_open', busId: 'bus_202', stopId: 'bus_company' });
    core.tick(16, 300, []);
    expect(core.driverSession?.phase).toBe('ready');
    sim.set('bus_202', { phase: 'depart', atStop: null, doorOpen: false, speed: 60 });
    sim.emit({ type: 'doors_close', busId: 'bus_202', stopId: 'bus_company' }, { type: 'depart', busId: 'bus_202', stopId: 'bus_company' });
    core.tick(16, 400, []);
    expect(core.driverSession?.phase).toBe('awaiting');
    expect(core.busTapAction('bus_202')).toBeNull();
    expect(core.driverWaitHint().en).toContain('Bus Company stop');
  });

  it('车库交接超时没人接手、车恢复营运：隔几秒再约一次，不让主角白等', () => {
    const world = makeWorld();
    const { sim, core } = world;
    world.work.state.current = { role: 'driver', clerkTask: null, clerkDone: 0, driverTask: task };
    sim.handoverEta.set('bus_101', 90_000);
    sim.handoverEta.set('bus_102', 20_000);
    core.syncDriverTask();
    expect(sim.handoverRequests).toEqual(['bus_102']);
    // 模拟自带超时：没人接手的车恢复营运（handover 标记被清掉）
    sim.set('bus_102', { handover: false, phase: 'cruise' });
    core.tick(16, 1000, []);
    expect(sim.handoverRequests).toHaveLength(1);
    core.tick(16, 6000, []);
    expect(sim.handoverRequests).toEqual(['bus_102', 'bus_102']);
    expect(core.driverSession?.phase).toBe('awaiting');
  });

  it('点车 → 单动作「坐上驾驶座」→ 走到车旁坐下：绑定车辆、离地、默认跟车', () => {
    const world = makeWorld();
    const { sim, ui, core, work } = world;
    world.work.state.current = { role: 'driver', clerkTask: null, clerkDone: 0, driverTask: task };
    seated(world);
    expect(ui.log).toContain('walkToBus:bus_102');
    expect(ui.busTaps).toEqual([['bus_102', 'seat']]);
    expect(sim.drivers.get('bus_102')).toBe('player');
    expect(work.state.bound).toEqual(['bus_102']);
    expect(core.driving).toBe(true);
    expect(core.busId).toBe('bus_102');
    expect(ui.grounds).toEqual([{ aboard: true, at: null }]);
    expect(core.follow).toBe(true);
    expect(ui.says).toContain(busSpeechId('driver-hands-over'));
    // 坐在驾驶座上：车不再响应点击，乘车流程也不接
    expect(core.busTapAction('bus_101')).toBeNull();
  });

  it('五个命令下达意图；被拒绝只说提示语，不判失败', () => {
    const world = makeWorld();
    const { sim, ui, core } = world;
    world.work.state.current = { role: 'driver', clerkTask: null, clerkDone: 0, driverTask: task };
    seated(world);
    for (const cmd of ['start', 'stop_at_station', 'open_door', 'close_door', 'depart'] as const) core.driverCommand(cmd);
    expect(sim.commands.map((c) => c.cmd)).toEqual(['start', 'stop_at_station', 'open_door', 'close_door', 'depart']);
    expect(sim.commands.every((c) => c.busId === 'bus_102')).toBe(true);
    expect(ui.says).toContain(busSpeechId('driver-go'));
    sim.commandResult = { ok: false, reason: 'doors are open' };
    core.driverCommand('depart');
    expect(ui.says.at(-1)).toBe(busSpeechId('driver-door-block'));
    sim.commandResult = { ok: false, reason: 'pedestrian ahead' };
    core.driverCommand('start');
    expect(ui.says.at(-1)).toBe(busSpeechId('driver-way-blocked'));
    expect(core.driving).toBe(true);
  });

  it('错过进站时机只提示（driver-late）；礼让时说 driver-yield，恢复后继续', () => {
    const world = makeWorld();
    const { sim, ui, core } = world;
    world.work.state.current = { role: 'driver', clerkTask: null, clerkDone: 0, driverTask: task };
    seated(world);
    sim.emit({ type: 'stop_missed', busId: 'bus_102', stopId: 'bus_magic' }, { type: 'yield', busId: 'bus_102', reason: 'pedestrian' }, { type: 'yield', busId: 'bus_102', reason: 'pedestrian' });
    core.tick(16, 1000, []);
    expect(ui.says).toContain(busSpeechId('driver-late'));
    expect(ui.says.filter((s) => s === busSpeechId('driver-yield'))).toHaveLength(1);
    expect(core.driverSession?.yielding).toBe(true);
    sim.emit({ type: 'resume', busId: 'bus_102' });
    core.tick(16, 1100, []);
    expect(core.driverSession?.yielding).toBe(false);
    expect(core.driving).toBe(true);
  });

  it('跑完一整圈：按实际停靠顺序交回任务、工资到账、NPC 接班、主角下车', async () => {
    const world = makeWorld();
    const { sim, gw, ui, core, work } = world;
    world.work.state.current = { role: 'driver', clerkTask: null, clerkDone: 0, driverTask: task };
    seated(world);
    sim.set('bus_102', { phase: 'cruise', doorOpen: false, speed: 120 });
    let t = 1000;
    for (const stopId of BUS_ROUTE_SEEDS[0].stopOrder) {
      sim.set('bus_102', { atStop: stopId, doorOpen: true, speed: 0 });
      sim.emit({ type: 'doors_open', busId: 'bus_102', stopId });
      core.tick(16, (t += 1000), []);
    }
    // 回到车库、跑完一圈
    sim.set('bus_102', { atStop: null, doorOpen: false, phase: 'ready', ...BUS_DEPOT_SEED.slots[1], heading: Math.PI / 2, speed: 0 });
    sim.emit({ type: 'loop_complete', busId: 'bus_102', driver: 'player' });
    core.tick(16, (t += 1000), []);
    await flush();
    expect(gw.argsOf('complete')).toEqual(['T1', ['bus_magic', 'bus_market', 'bus_park', 'bus_bank', 'bus_plaza'], 'bus_102']);
    expect(work.state.ended).toBe(1);
    expect(ui.toasts).toEqual(['+8 coins for driving!']);
    expect(ui.says).toContain(busSpeechId('driver-loop-done'));
    expect(ui.says).toContain(busSpeechId('driver-back'));
    expect(sim.drivers.get('bus_102')).toBe('npc');
    expect(core.driving).toBe(false);
    expect(core.driverSession).toBeNull();
    expect(ui.grounds.at(-1)).toEqual({ aboard: false, at: { depotBusId: 'bus_102' } });
    expect(core.follow).toBe(false);
  });

  it('跑完一圈时车还在路上：主角先下车，NPC 等车下一站停稳后接班', async () => {
    const world = makeWorld();
    const { sim, gw, ui, core, work } = world;
    world.work.state.current = { role: 'driver', clerkTask: null, clerkDone: 0, driverTask: task };
    seated(world);
    let t = 1000;
    for (const stopId of BUS_ROUTE_SEEDS[0].stopOrder) {
      sim.set('bus_102', { phase: 'cruise', speed: 120, x: 2500, y: 2613 });
      sim.set('bus_102', { atStop: stopId, doorOpen: true, speed: 0 });
      sim.emit({ type: 'doors_open', busId: 'bus_102', stopId });
      core.tick(16, (t += 1000), []);
    }
    // 驶离最后一站 = 跑完一圈；车继续开往下一站
    sim.set('bus_102', { atStop: null, doorOpen: false, phase: 'cruise', speed: 120, nextStop: 'bus_market' });
    sim.emit({ type: 'depart', busId: 'bus_102', stopId: 'bus_plaza' }, { type: 'loop_complete', busId: 'bus_102', driver: 'player' });
    core.tick(16, (t += 1000), []);
    await flush();
    expect(gw.argsOf('complete')?.[1]).toEqual([...BUS_ROUTE_SEEDS[0].stopOrder]);
    expect(work.state.ended).toBe(1);
    expect(core.driving).toBe(false);
    // 主角从刚驶离的那一站下车
    expect(ui.grounds.at(-1)).toEqual({ aboard: false, at: { stopId: 'bus_plaza' } });
    // 车还在走：换不了司机，先记着
    expect(sim.drivers.get('bus_102')).toBe('player');
    // 下一站停稳 → NPC 接班
    sim.set('bus_102', { phase: 'depart', atStop: 'bus_market', doorOpen: false, speed: 0 });
    core.tick(16, (t += 1000), []);
    expect(sim.drivers.get('bus_102')).toBe('npc');
  });

  it('退款后车辆模拟里残留的座位：那辆车下一次开门时放掉，不挡下一次上车', async () => {
    const { sim, gw, core } = makeWorld();
    gw.manual.add('board');
    waitingForBus(core, sim);
    core.pay('cash');
    await flush();
    expect(sim.vehicle('bus_101')!.riders).toEqual([PLAYER_RIDER_ID]);
    // 已付但门关了、没上成车：退款；这一刻车门已关，模拟里的座位还放不掉
    sim.set('bus_101', { doorOpen: false, atStop: null, phase: 'cruise', speed: 100 });
    sim.emit({ type: 'doors_close', busId: 'bus_101', stopId: 'bus_magic' });
    core.tick(16, 2000, []);
    await flush();
    expect(core.riding).toBe(false);
    expect(sim.vehicle('bus_101')!.riders).toEqual([PLAYER_RIDER_ID]);
    // 那辆车到下一站开门：残留的座位被放掉（期间不会因为它占着而「已在车上」）
    sim.set('bus_101', { doorOpen: true, atStop: 'bus_market', phase: 'boarding', speed: 0 });
    sim.emit({ type: 'doors_open', busId: 'bus_101', stopId: 'bus_market' });
    core.tick(16, 3000, []);
    expect(sim.vehicle('bus_101')!.riders).toEqual([]);
  });

  it('车库交接超时没人接手：车恢复营运开走 → 回到「去等」，隔几秒再约一次', () => {
    const world = makeWorld();
    const { sim, core } = world;
    world.work.state.current = { role: 'driver', clerkTask: null, clerkDone: 0, driverTask: task };
    sim.handoverEta.set('bus_101', 90_000);
    sim.handoverEta.set('bus_102', 20_000);
    core.syncDriverTask();
    sim.set('bus_102', { phase: 'ready', doorOpen: true, speed: 0 });
    sim.emit({ type: 'handover_ready', busId: 'bus_102', slot: 1 });
    core.tick(16, 1000, []);
    expect(core.driverSession?.phase).toBe('ready');
    // 模拟自带超时：没人接手的车清掉交接标记、恢复营运
    sim.set('bus_102', { phase: 'cruise', doorOpen: false, speed: 80, handover: false });
    core.tick(16, 2000, []);
    expect(core.driverSession?.phase).toBe('awaiting');
    expect(core.driverWaitHint().en).toContain('depot gate');
    core.tick(16, 8000, []);
    expect(sim.handoverRequests).toEqual(['bus_102', 'bus_102']);
  });

  it('离开小镇时司机立刻交还给 NPC，任务留在岗位上（回调度板可以接着跑）', () => {
    const world = makeWorld();
    const { sim, core, work } = world;
    world.work.state.current = { role: 'driver', clerkTask: null, clerkDone: 0, driverTask: task };
    seated(world);
    core.dispose();
    expect(sim.drivers.get('bus_102')).toBe('npc');
    expect(work.state.ended).toBe(0);
    // 任务还开着，并且记着刚才那辆车（回调度板可以接着跑）
    expect(work.state.current.driverTask).toEqual({ ...task, busId: 'bus_102' });
  });

  it('任务被别处交回 / 作废：驾驶座上的人立刻下车，NPC 接班', () => {
    const world = makeWorld();
    const { sim, ui, core, work } = world;
    world.work.state.current = { role: 'driver', clerkTask: null, clerkDone: 0, driverTask: task };
    seated(world);
    work.state.current = IDLE_WORK;
    core.syncDriverTask();
    expect(core.driving).toBe(false);
    expect(sim.drivers.get('bus_102')).toBe('npc');
    expect(ui.grounds.at(-1)?.aboard).toBe(false);
  });
});

describe('48 号 — 界面用的纯函数', () => {
  it('只把任意一辆车附近的行人传给车辆模拟', () => {
    const vehicles = [{ x: 0, y: 0 }, { x: 2000, y: 0 }];
    expect(nearAnyBus(vehicles, 100, 0)).toBe(true);
    expect(nearAnyBus(vehicles, 0, 339)).toBe(true);
    expect(nearAnyBus(vehicles, 0, 341)).toBe(false);
    expect(nearAnyBus(vehicles, 1900, 0)).toBe(true);
    expect(nearAnyBus(vehicles, -500, 0)).toBe(false);
  });

  it('公交站的三类设施走公交运行时', () => {
    expect(isBusStopPropKind('town.bus_stop')).toBe(true);
    expect(isBusStopPropKind('town.bus_route_board')).toBe(true);
    expect(isBusStopPropKind('town.bus_shelter')).toBe(true);
    expect(isBusStopPropKind('town.bench')).toBe(false);
  });

  it('下一班到站文案：没有车 / 马上到 / 秒 / 分钟', () => {
    expect(busEtaText(null).en).toBe('No more buses today');
    expect(busEtaText(5_000)).toEqual({ en: 'Arriving now', zh: '马上到站' });
    expect(busEtaText(20_100)).toEqual({ en: 'Coming in 21 s', zh: '21 秒后到站' });
    expect(busEtaText(125_000)).toEqual({ en: 'Coming in 3 min', zh: '3 分钟后到站' });
  });

  it('司机下一步提示跟着车辆状态走', () => {
    const v = (over: Partial<Pick<BusVehicleState, 'phase' | 'doorOpen' | 'speed' | 'atStop'>>) => ({ phase: 'cruise' as const, doorOpen: false, speed: 120, atStop: null, ...over });
    expect(busDriverStatusText(v({ phase: 'ready', speed: 0 }), false).en).toContain('Press Start');
    expect(busDriverStatusText(v({ phase: 'boarding', doorOpen: true, speed: 0 }), false).en).toContain('Close the door, then depart.');
    expect(busDriverStatusText(v({ phase: 'boarding', speed: 0 }), false).en).toContain('Open the door, or depart.');
    expect(busDriverStatusText(v({ phase: 'cruise', speed: 0 }), true).en).toContain('Waiting for the road');
    expect(busDriverStatusText(v({ phase: 'slow', speed: 40 }), true).en).toContain('Slowing down');
    expect(busDriverStatusText(v({ phase: 'cruise' }), false).en).toContain('Stop at the station');
    expect(busDriverStatusText(v({ phase: 'returning' }), false).zh).toContain('回车库');
    // 司机模式下车到站停稳后不会自己开门：停在站上等司机开门或出发
    expect(busDriverStatusText(v({ phase: 'depart', atStop: 'bus_magic', speed: 0 }), false).en).toContain('At the station');
    expect(busDriverStatusText(v({ phase: 'depart', atStop: null, speed: 0 }), false).en).toBe('Leaving the station.');
  });

  it('状态机的输入：下一班 ETA 只取所选线路', () => {
    const { sim, core } = makeWorld();
    sim.eta.set('bus_101@bus_magic', 30_000);
    sim.eta.set('bus_201@bus_magic', 5_000);
    expect(core.nextEta('bus_magic', 'bus_1')).toBe(30_000);
    expect(core.nextEta('bus_magic', 'bus_2')).toBe(5_000);
    expect(core.nextEta('bus_park', 'bus_1')).toBeNull();
  });

  it('等车时到站预计变了：面板开着就只改「下一班」那一行的文字，不整块重画（重画会换掉按钮节点，「不等了」会点空）；用户关掉面板后不再碰面板', () => {
    const { sim, ui, core } = makeWorld();
    core.start(0);
    core.tapStop('bus_magic');
    core.walkArrived();
    sim.eta.set('bus_101@bus_magic', 95_000);
    core.chooseDestination('bus_park');
    expect(ui.panelViews).toEqual(['none', 'destinations', 'waiting']);
    core.tick(BUS_SWEEP_MS, BUS_SWEEP_MS, []);
    expect(ui.etas).toEqual([['Coming in 2 min', '2 分钟后到站']]);
    sim.eta.set('bus_101@bus_magic', 37_000);
    core.tick(BUS_SWEEP_MS, BUS_SWEEP_MS * 2, []);
    sim.eta.set('bus_101@bus_magic', 36_000);
    core.tick(BUS_SWEEP_MS, BUS_SWEEP_MS * 3, []);
    expect(ui.etas.slice(1)).toEqual([
      ['Coming in 37 s', '37 秒后到站'],
      ['Coming in 36 s', '36 秒后到站'],
    ]);
    // 等车那一页只开过一次：之后都是就地改文字
    expect(ui.panelViews.filter((v) => v === 'waiting')).toHaveLength(1);
    // 用户自己关掉了面板（点空白）：只留状态条，预计再变也不改面板、不弹回来
    core.panelClosed();
    sim.eta.set('bus_101@bus_magic', 12_000);
    core.tick(BUS_SWEEP_MS, BUS_SWEEP_MS * 4, []);
    expect(ui.etas).toHaveLength(3);
    expect(ui.panelViews.filter((v) => v === 'waiting')).toHaveLength(1);
    expect(core.flowState.phase).toBe('waiting');

    // 界面层没有「只改文字」这个能力时：退回整页刷新（行为和以前一样）
    const legacy = makeUi();
    delete (legacy.ui as Partial<TownBusUiPort>).setEta;
    const world = makeWorld();
    const old = new TownBusCore({ sim: world.sim, gateway: world.gw.port, ui: legacy.ui, work: world.work.work, walletCoins: () => 20, online: () => world.core.online });
    old.start(0);
    old.tapStop('bus_magic');
    old.walkArrived();
    world.sim.eta.set('bus_101@bus_magic', 95_000);
    old.chooseDestination('bus_park');
    old.tick(BUS_SWEEP_MS, BUS_SWEEP_MS, []);
    world.sim.eta.set('bus_101@bus_magic', 37_000);
    old.tick(BUS_SWEEP_MS, BUS_SWEEP_MS * 2, []);
    expect(legacy.etas).toEqual([]);
    // 预计每变一次就把等车那一页重开一次（选完目的地开一次，之后每变一次重开一次）
    expect(legacy.panelViews.filter((v) => v === 'waiting')).toHaveLength(3);
  });

  it('乘客流程的只读快照不暴露内部对象', () => {
    const { core } = makeWorld();
    const state: BusRideFlowState = core.flowState;
    expect(state).toMatchObject({ phase: 'idle', busId: null, rideId: null, paid: false, seated: false });
  });
});

// ───────────────────── 接真实的车辆模拟（createBusSim + 编译出来的路网） ─────────────────────

/** 小镇时间（东八区）当天 hh:mm 对应的时间戳：车辆模拟按绝对时间决定是否在营运时段 */
const localMs = (hour: number, minute = 0): number => Date.UTC(2026, 0, 6, hour - 8, minute);
/** 一步 100 毫秒（场景运行时给主循环的上限） */
const STEP_MS = 100;

describe('74 号 — 同车乘客占用真实座位与车门', () => {
  it('固定作息时继续巡检真实门槛，调时只检查一次，卸载后不再接客', () => {
    let inspected = 0;
    const { sim, core } = makeWorld({
      waitingRiders: () => [{ npcId: 'kai', from: 'bus_magic', to: 'bus_market', routeId: 'bus_1' }],
      approachBusDoor: () => ++inspected < 4 ? 'walking' : 'ready',
      cancelBusApproach: () => {}, riderBoarded: () => true, riderAlighted: () => {}, ridersDetached: () => {},
    });
    const fixed = localMs(8, 10);
    sim.set('bus_101', { phase: 'boarding', atStop: 'bus_magic', doorOpen: true, speed: 0 });
    core.tick(16, fixed, []);
    core.tick(BUS_SWEEP_MS - 1, fixed, []);
    expect(inspected).toBe(1);
    core.tick(1, fixed, []);
    expect(inspected).toBe(2);
    expect(sim.boards).toEqual([]);
    core.tick(16, fixed + 3_600_000, []);
    expect(inspected).toBe(3);
    expect(sim.boards).toEqual([]);
    core.tick(BUS_SWEEP_MS, fixed + 3_600_000, []);
    expect(sim.boards).toEqual([['bus_101', 'kai']]);
    expect(sim.steps.map(s => s.dtMs)).toEqual([16, BUS_SWEEP_MS - 1, 1, 16, BUS_SWEEP_MS]);
    core.dispose();
    core.tick(BUS_SWEEP_MS, fixed, []);
    expect(sim.steps).toHaveLength(5);
  });

  it('先下客再从候车位走近，门口单人通过，提前关门释放走位且不占座', () => {
    const order: string[] = [];
    const { sim, core } = makeWorld({
      waitingRiders: () => ['kai', 'finn'].map(npcId => ({ npcId, from: 'bus_magic', to: 'bus_market', routeId: 'bus_1' })),
      approachBusDoor: npcId => { order.push('approach ' + npcId); return 'walking'; },
      cancelBusApproach: busId => { order.push('cancel ' + busId); },
      riderBoarded: () => { throw new Error('Resident has not arrived at the door'); },
      riderAlighted: id => { order.push('exit ' + id); },
      ridersDetached: () => {},
    });
    sim.set('bus_101', { phase: 'boarding', atStop: 'bus_magic', doorOpen: true, speed: 1 });
    core.tick(16, 1000, []);
    expect(core.busTapAction('bus_101')).toBeNull();
    expect(order).toEqual([]);
    sim.set('bus_101', { speed: 0 });
    sim.emit({ type: 'auto_alight', busId: 'bus_101', stopId: 'bus_magic', riderId: 'mia' });
    sim.emit({ type: 'doors_open', busId: 'bus_101', stopId: 'bus_magic' });
    core.tick(16, 1000 + BUS_SWEEP_MS, []);
    expect(order).toEqual(['exit mia', 'approach kai']);
    sim.set('bus_101', { phase: 'depart', doorOpen: false });
    sim.emit({ type: 'doors_close', busId: 'bus_101', stopId: 'bus_magic' });
    core.tick(16, 1000 + 2 * BUS_SWEEP_MS, []);
    expect(order).toEqual(['exit mia', 'approach kai', 'cancel bus_101']);
    expect(sim.boards).toEqual([]);
    expect(sim.doorHolds).toEqual([]);
  });

  it.each([
    { npcId: 'kai', from: 'bus_magic', to: 'bus_market', routeId: 'bus_1' },
    { npcId: 'finn', from: 'bus_home_s', to: 'bus_company', routeId: 'bus_2' },
  ] as const)('实际班车：$npcId 从 $from 上车，在 $to 开门时下车', async trip => {
    let now = localMs(9);
    const sim = createTownBusSim(now)!;
    const gw = makeGateway();
    const events: string[] = [];
    const core = new TownBusCore({
      sim, gateway: gw.port, ui: makeUi().ui, work: makeWork().work, walletCoins: () => 20, online: () => true,
      participants: {
        waitingRiders: () => events.length ? [] : [trip],
        approachBusDoor(id, bus) {
          expect(id).toBe(trip.npcId);
          expect(bus).toMatchObject({ routeId: trip.routeId, atStop: trip.from, speed: 0, phase: 'boarding', doorOpen: true });
          return 'ready';
        },
        cancelBusApproach: () => {},
        riderBoarded(id, busId) {
          expect(sim.riderBus(id)).toBe(busId);
          expect(sim.vehicle(busId)).toMatchObject({ routeId: trip.routeId, atStop: trip.from, speed: 0, doorOpen: true });
          events.push(id);
          return true;
        },
        riderAlighted(id, stopId) {
          expect(sim.riderBus(id)).toBeNull();
          expect(sim.vehicles.some(v => v.atStop === stopId && v.routeId === trip.routeId && v.doorOpen && !v.speed)).toBe(true);
          events.push(stopId);
        },
        ridersDetached: () => {},
      },
    });
    core.start(now);
    await flush();
    for (let i = 0; i < 9000 && events.length < 2; i++) {
      now += STEP_MS;
      core.tick(STEP_MS, now, []);
    }
    expect(events).toEqual([trip.npcId, trip.to]);
    expect(gw.calls).toHaveLength(0);
    core.dispose();
  });

  it('每车每站一位、给玩家留一座，卸载时只交出已上车居民的真实剩余车程', () => {
    const transfers: unknown[] = [];
    const { sim, core } = makeWorld({
      waitingRiders: () => ['kai', 'finn'].map(npcId => ({ npcId, from: 'bus_magic', to: 'bus_market', routeId: 'bus_1' })),
      approachBusDoor: () => 'ready', cancelBusApproach: () => {},
      riderBoarded: () => true, riderAlighted: () => {}, ridersDetached: rides => { transfers.push(...(rides ?? [])); },
    });
    const riders = Array.from({ length: 7 }, (_, i) => 'occupied' + i);
    sim.set('bus_101', { phase: 'boarding', atStop: 'bus_magic', doorOpen: true, speed: 0, riders });
    core.tick(50, 1000, []);
    expect(sim.boards).toEqual([]);
    riders.splice(0, 2);
    core.tick(50, 1500, []);
    core.tick(50, 2000, []);
    expect(sim.boards).toEqual([['bus_101', 'kai']]);
    sim.eta.set('bus_101@bus_market', 8500);
    core.dispose();
    core.dispose();
    expect(transfers).toEqual([{ npcId: 'kai', stopId: 'bus_market', remainingMs: 8500 }]);
  });

  it('玩家正在办理付款时让行，目的站设置失败立即取消 NPC 占座', () => {
    let committed = false;
    const { sim, core } = makeWorld({
      waitingRiders: () => [{ npcId: 'kai', from: 'bus_magic', to: 'bus_market', routeId: 'bus_1' }],
      approachBusDoor: () => 'ready', cancelBusApproach: () => {},
      riderBoarded: () => { committed = true; return true; }, riderAlighted: () => {}, ridersDetached: () => {},
    });
    waitingForBus(core, sim);
    expect(sim.boards).toEqual([]);
    sim.setRiderDestination = () => ({ ok: false, reason: 'not_on_route' });
    core.stopWaiting();
    core.tick(50, 2000, []);
    expect(sim.alights).toEqual([['bus_101', 'kai']]);
    expect(sim.riderBus('kai')).toBeNull();
    expect(committed).toBe(false);
  });
});

describe('48 号 — 接真实的车辆模拟走一遍（乘客 / 司机）', () => {
  it('乘客：在魔法街等 1 路 → 现金上车 → 到超市自动安全下车', async () => {
    const sim = createTownBusSim(localMs(10, 0));
    expect(sim, '路网编译 + 车辆模拟应当建得起来').not.toBeNull();
    const gw = makeGateway();
    const ui = makeUi();
    const work = makeWork();
    const core = new TownBusCore({ sim: sim!, gateway: gw.port, ui: ui.ui, work: work.work, walletCoins: () => 20, online: () => true });
    let now = localMs(10, 0);
    core.start(now);
    await flush();
    core.tapStop('bus_magic');
    core.walkArrived();
    core.chooseDestination('bus_market');
    expect(core.flowState.phase).toBe('waiting');
    // 最多等 15 分钟（模拟时间）：1 路总有一班在魔法街停稳开门，付款面板自己弹出来
    let guard = 0;
    while (core.flowState.phase !== 'boarding' && guard++ < 9000) {
      now += STEP_MS;
      core.tick(STEP_MS, now, []);
    }
    expect(core.flowState, '等了 15 分钟模拟时间也没有车停稳开门').toMatchObject({ phase: 'boarding', routeId: 'bus_1', toStop: 'bus_market' });
    expect(gw.calls, '面板弹出不代表付钱').toHaveLength(0);
    // 这辆车停在了魔法街的车道上、门开着
    const busId = core.busId ?? core.flowState.busId!;
    expect(sim!.vehicle(busId)).toMatchObject({ atStop: 'bus_magic', doorOpen: true });

    core.pay('cash');
    await flush();
    expect(core.riding).toBe(true);
    expect(gw.kinds()).toEqual(['reserve', 'pay', 'board']);
    expect(sim!.riderBus(PLAYER_RIDER_ID)).toBe(busId);
    expect(ui.grounds).toEqual([{ aboard: true, at: null }]);

    // 车开到超市（魔法街的下一站）：停留结束，模拟把乘客安全送下车
    guard = 0;
    while (core.riding && guard++ < 6000) {
      now += STEP_MS;
      core.tick(STEP_MS, now, []);
    }
    expect(core.riding, '10 分钟模拟时间还没到超市').toBe(false);
    await flush();
    await flush();
    expect(gw.argsOf('finish')).toEqual([gw.argsOf('board')?.[0], 'bus_market']);
    expect(ui.grounds.at(-1)).toEqual({ aboard: false, at: { stopId: 'bus_market' } });
    expect(core.flowState.phase).toBe('idle');
    expect(sim!.riderBus(PLAYER_RIDER_ID)).toBeNull();
    expect(ui.says).toContain(busSpeechId('missed-auto'));
    // 车上已经没有这个人，也不再按住车门
    expect(sim!.vehicle(busId)!.riders).not.toContain(PLAYER_RIDER_ID);
  }, 60_000);

  it('司机：1 路回库交接 → 坐上驾驶座 → 一圈五站停靠 → 交回任务拿工资 → NPC 接班', async () => {
    const sim = createTownBusSim(localMs(9, 0))!;
    const gw = makeGateway();
    const ui = makeUi();
    const work = makeWork({ taskId: 'T1', routeId: 'bus_1', wage: 8, busId: null });
    const core = new TownBusCore({ sim, gateway: gw.port, ui: ui.ui, work: work.work, walletCoins: () => 20, online: () => true });
    let now = localMs(9, 0);
    core.start(now);
    await flush();
    expect(core.driverSession, '带着司机任务进小镇就该约车交接').not.toBeNull();
    expect(core.driverSession?.where).toBe('depot');
    const busId = core.driverSession!.busId;
    // 车把手上的人送完、回库在车位上待命（最多等 15 分钟模拟时间）
    let guard = 0;
    while (core.driverSession?.phase !== 'ready' && guard++ < 9000) {
      now += STEP_MS;
      core.tick(STEP_MS, now, []);
    }
    expect(core.driverSession?.phase, '车没有回库待命').toBe('ready');
    expect(sim.vehicle(busId)).toMatchObject({ phase: 'ready', driver: 'npc' });

    core.tapBus(busId);
    expect(ui.busTaps.at(-1)).toEqual([busId, 'seat']);
    core.takeDriverSeat(busId);
    expect(core.driving).toBe(true);
    expect(sim.vehicle(busId)!.driver).toBe('player');
    expect(work.state.bound).toEqual([busId]);
    core.driverCommand('start');

    // 一圈：行驶中按「靠站停车」；到站停稳后开门 → 关门 → 发车（模拟自动对准站位，防碰撞照常生效）
    const stopRequested = new Set<string>();
    const doorsOpened = new Set<string>();
    const order = BUS_ROUTE_SEEDS[0].stopOrder;
    guard = 0;
    while (!core.driverSession?.completing && guard++ < 40_000) {
      now += STEP_MS;
      core.tick(STEP_MS, now, []);
      const v = sim.vehicle(busId)!;
      if (v.atStop && v.speed === 0 && (v.phase === 'depart' || v.phase === 'boarding')) {
        if (v.doorOpen) core.driverCommand('close_door');
        else if (!doorsOpened.has(v.atStop)) {
          doorsOpened.add(v.atStop);
          core.driverCommand('open_door');
        } else core.driverCommand('depart');
      } else if (v.phase === 'cruise' && v.nextStop && !stopRequested.has(v.nextStop)) {
        stopRequested.add(v.nextStop);
        core.driverCommand('stop_at_station');
      }
    }
    expect(core.driverSession?.completing, '没有跑完一整圈').toBe(true);
    await flush();
    await flush();
    const served = gw.argsOf('complete')?.[1] as string[];
    expect(served).toHaveLength(order.length);
    // 每站恰好一次、顺序与线路一致（交接在环上任意一站，接受循环移位）
    const first = order.indexOf(served[0] as BusStopId);
    expect(first).toBeGreaterThanOrEqual(0);
    expect(served.every((stop, i) => stop === order[(first + i) % order.length])).toBe(true);
    expect(work.state.ended).toBe(1);
    expect(ui.toasts).toEqual(['+8 coins for driving!']);
    expect(core.driving).toBe(false);
    expect(ui.grounds.at(-1)).toEqual({ aboard: false, at: { stopId: served.at(-1) } });

    // 刚驶离车站时车还在走、换不了司机：下一站停稳后 NPC 接班
    guard = 0;
    while (sim.vehicle(busId)!.driver === 'player' && guard++ < 6000) {
      now += STEP_MS;
      core.tick(STEP_MS, now, []);
    }
    expect(sim.vehicle(busId)!.driver, 'NPC 没有接班').toBe('npc');
  }, 60_000);

  it('74 A05：2 路玩家司机一整圈回环停靠、交工资 12 币与 NPC 接班（接真实 sim）', async () => {
    const sim = createTownBusSim(localMs(9, 0))!;
    const gw = makeGateway();
    gw.setWage(12); // 2 路司机任务 D02 服务端核定工资 12 币，回执 creditedAmount 实发 12
    const ui = makeUi();
    const work = makeWork({ taskId: 'T2', routeId: 'bus_2', wage: 12, busId: null });
    const core = new TownBusCore({ sim, gateway: gw.port, ui: ui.ui, work: work.work, walletCoins: () => 20, online: () => true });
    let now = localMs(9, 0);
    core.start(now);
    await flush();
    expect(core.driverSession).not.toBeNull();
    const busId = core.driverSession!.busId;
    let guard = 0;
    while (core.driverSession?.phase !== 'ready' && guard++ < 9000) {
      now += STEP_MS;
      core.tick(STEP_MS, now, []);
    }
    expect(core.driverSession?.phase).toBe('ready');
    core.takeDriverSeat(busId);
    expect(core.driving).toBe(true);
    expect(sim.vehicle(busId)!.driver).toBe('player');
    core.driverCommand('start');

    const order = BUS_ROUTE_SEEDS.find((s) => s.id === 'bus_2')!.stopOrder;
    const stopRequested = new Set<string>();
    const doorsOpened = new Set<string>();
    guard = 0;
    while (!core.driverSession?.completing && guard++ < 40_000) {
      now += STEP_MS;
      core.tick(STEP_MS, now, []);
      const v = sim.vehicle(busId)!;
      if (v.atStop && v.speed === 0 && (v.phase === 'depart' || v.phase === 'boarding')) {
        if (v.doorOpen) core.driverCommand('close_door');
        else if (!doorsOpened.has(v.atStop)) {
          doorsOpened.add(v.atStop);
          core.driverCommand('open_door');
        } else core.driverCommand('depart');
      } else if (v.phase === 'cruise' && v.nextStop && !stopRequested.has(v.nextStop)) {
        stopRequested.add(v.nextStop);
        core.driverCommand('stop_at_station');
      }
    }
    expect(core.driverSession?.completing).toBe(true);
    await flush();
    await flush();
    const served = gw.argsOf('complete')?.[1] as string[];
    expect(served).toHaveLength(order.length);
    const first = order.indexOf(served[0] as BusStopId);
    expect(first).toBeGreaterThanOrEqual(0);
    expect(served.every((stop, i) => stop === order[(first + i) % order.length])).toBe(true);
    expect(work.state.ended).toBe(1);
    expect(ui.toasts).toEqual(['+12 coins for driving!']);
    expect(core.driving).toBe(false);

    guard = 0;
    while (sim.vehicle(busId)!.driver === 'player' && guard++ < 6000) {
      now += STEP_MS;
      sim.step(STEP_MS, []);
      core.tick(STEP_MS, now, []);
    }
    expect(sim.vehicle(busId)!.driver).toBe('npc');
  }, 60_000);

  it('74 A05：真实路网车队连续跑满两整圈（loop_complete≥2），全 8 站与 2 个双线站覆盖、站序不跳站、无瞬移与座位守恒', () => {
    const sim = createTownBusSim(localMs(8, 0))!;
    const orders = new Map<BusRouteId, readonly BusStopId[]>(BUS_ROUTE_SEEDS.map((s) => [s.id, s.stopOrder]));
    const allStopIds = new Set(busStopAnchors48().map((s) => s.id));
    expect(allStopIds.size).toBe(8);
    const expectedIdx = new Map<BusId, number | null>(sim.vehicles.map((v) => [v.id, null]));
    const visitedByBus = new Map<BusId, Set<BusStopId>>(sim.vehicles.map((v) => [v.id, new Set<BusStopId>()]));
    const loopsByBus = new Map<BusId, number>(sim.vehicles.map((v) => [v.id, 0]));
    const routesVisiting = new Map<BusStopId, Set<BusRouteId>>();
    const prevPos = new Map<BusId, { x: number; y: number }>(sim.vehicles.map((v) => [v.id, { x: v.x, y: v.y }]));
    const missed: BusStopId[] = [];

    let guard = 0;
    while ([...loopsByBus.values()].some((n) => n < 2) && guard++ < 240_000) {
      const events = sim.step(50, []);
      for (const e of events) {
        if (e.type === 'stop_missed') missed.push(e.stopId);
        if (e.type === 'loop_complete') loopsByBus.set(e.busId, (loopsByBus.get(e.busId) ?? 0) + 1);
        if (e.type === 'arrive') {
          const v = sim.vehicle(e.busId)!;
          const order = orders.get(v.routeId)!;
          visitedByBus.get(e.busId)!.add(e.stopId);
          if (!routesVisiting.has(e.stopId)) routesVisiting.set(e.stopId, new Set());
          routesVisiting.get(e.stopId)!.add(v.routeId);
          const idx = expectedIdx.get(e.busId);
          if (idx === null || idx === undefined) expectedIdx.set(e.busId, (order.indexOf(e.stopId) + 1) % order.length);
          else {
            expect(e.stopId, `${e.busId} 到站顺序应严格按本线路站序到达，不跳站不乱序`).toBe(order[idx]);
            expectedIdx.set(e.busId, (idx + 1) % order.length);
          }
        }
      }
      for (const v of sim.vehicles) {
        const p = prevPos.get(v.id)!;
        // 每 50ms 步进位移上限 40 单位（正常约 10 单位）：任何瞬移/跳变都会立刻失败
        expect(Math.hypot(v.x - p.x, v.y - p.y), `${v.id} 位置不连续`).toBeLessThan(40);
        expect(Number.isFinite(v.x) && Number.isFinite(v.y)).toBe(true);
        prevPos.set(v.id, { x: v.x, y: v.y });
        expect(v.riders.length, `${v.id} 乘客不超座位上限`).toBeLessThanOrEqual(8);
        expect(new Set(v.riders).size, `${v.id} 无重复乘客占位`).toBe(v.riders.length);
      }
    }

    expect(missed, '正常营业班表不应出现 stop_missed').toEqual([]);
    for (const v of sim.vehicles) {
      expect(loopsByBus.get(v.id)!, `${v.id} 完成至少两整圈`).toBeGreaterThanOrEqual(2);
      expect(visitedByBus.get(v.id)!.size, `${v.id} 覆盖本线路全部站`).toBe(orders.get(v.routeId)!.length);
    }
    const r1 = orders.get('bus_1')!;
    const r2 = orders.get('bus_2')!;
    const union = new Set([...r1, ...r2]);
    expect([...union].sort()).toEqual([...allStopIds].sort());
    const shared = r1.filter((s) => r2.includes(s));
    expect(shared.length).toBe(2);
    for (const s of shared) expect(routesVisiting.get(s)?.size ?? 0, `双线站 ${s} 两条线路均实停`).toBe(2);
  }, 60_000);
});

describe('57 号 Lane D：车库门在小镇一侧的站位 / 门槛是注册表锚点（公交控制器点的就是这扇门）', () => {
  it('town_to_bus_depot 的 approach / threshold = town:depot_gate 实体的 approach / portal 锚点，站位在小镇道路网格上可走', () => {
    const portal = findPairedPortal('town', 'town_to_bus_depot')!;
    const registry = registryFromManifest(townEntityBuild());
    expect(entityAnchorPoint(registry, 'town:depot_gate', 'approach')).toEqual({ x: portal.approach.x, y: portal.approach.y });
    expect(entityAnchorPoint(registry, 'town:depot_gate', 'portal')).toEqual({ x: portal.threshold.x, y: portal.threshold.y });
    expect(TOWN_DEPOT_GATE_STAND).toEqual({ x: portal.approach.x, y: portal.approach.y });
    expect(TOWN_DEPOT_GATE_THRESHOLD).toEqual({ x: portal.threshold.x, y: portal.threshold.y });
    // 门洞实体不阻挡（none），站位和门槛都在道路网格上可走——公交控制器把车库门的命中面画在门槛上，人走到站位再过门
    expect(registry.getResolved('town:depot_gate')!.colliders).toHaveLength(0);
    const grid = buildTownNavGrid();
    expect(isPixelWalkable(grid, portal.approach.x, portal.approach.y)).toBe(true);
    expect(isPixelWalkable(grid, portal.threshold.x, portal.threshold.y)).toBe(true);
  });
});
