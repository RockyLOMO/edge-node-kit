/**
 * 48 号 §5 / §11.3：乘客流程的纯状态机（零 DOM、零网络、零存档）。
 *
 * 流程：idle → walking（走向站牌 / 车门）→ choosing（选线路 / 目的站）→ waiting（排队等车）→ boarding（车停稳开门）
 *       → paying（预约 + 付款在途）→ aboard → alighting（下车结算）→ idle；leftover = 上次会话留下的乘车。
 *
 * 这里只回答「现在处于哪一步、接下来该做什么」：每次转换返回一组 BusRideEffect，
 * 由场景（ui/scene/townBusController.ts）去真正走路、开面板、说语音、请求服务端、操作车辆模拟。
 * 权威规则不变：钱和次数只由服务端决定；这里不做任何本地扣款 / 退款 / 发工资。
 *
 * 守住的规则：
 * - 目的站必须是上车站之后按行驶顺序能到的站（永远不是当前站）；
 * - 绝不自动付款：付款只能由 pay() 发起，一次只发一笔（在途时再点无效，迟到的旧回执按 attempt 丢弃）；
 * - 门在服务端确认前关上了：没付就取消预约（不扣钱）；已付但没上车就原路退一次；
 * - 目的站停留结束还没下车：车辆模拟发 auto_alight 时自动安全下车，不二次扣费；
 *   若仍留在车上，之后任何一站都可以免费下车；
 * - 离线不付款；收班后不上车；满员不上车。
 */
import { BUS_CASH_FARE, busStopsAfter } from '../../../../../shared/bus_company/bus';
import { BUS_FLEET_SEEDS, BUS_ROUTE_SEEDS, type BusDriverCommand, type BusId, type BusRouteId, type BusRouteSeed, type BusStopId } from './busContracts';

export type BusRidePhase = 'idle' | 'walking' | 'choosing' | 'waiting' | 'boarding' | 'paying' | 'aboard' | 'alighting' | 'leftover';
export type BusPayMode = 'cash' | 'card';
/** 这次付款为什么发不出去 */
export type BusPayBlock = 'closed' | 'offline' | 'full' | 'card-none' | 'card-empty' | 'no-money';
export type BusRidePanelView = 'none' | 'lines' | 'destinations' | 'waiting' | 'boarding';
export type BusRideWalkTarget = 'wait' | 'queue' | 'door';

/** 付款前的事实（场景从钱包 / 公交卡投影 / 车辆模拟读出来交给状态机判定） */
export interface BusPayFacts {
  /** 现在没网：只能看最后一次知道的余额，不能付款 */
  readonly offline: boolean;
  /** 公交服务是否在营运时段（07:00–22:00） */
  readonly serviceOpen: boolean;
  /** 这辆车还剩几个座 */
  readonly seatsLeft: number;
  /** 公交卡剩余次数；没有卡为 null */
  readonly cardRides: number | null;
  /** 随身钱包里的星星币 */
  readonly walletCoins: number;
}

/** 上次会话留下、还没了结的乘车（readActiveBusRide 读出来的） */
export interface BusLeftoverRide {
  readonly rideId: string;
  readonly status: 'reserved' | 'paid' | 'aboard';
  readonly busId: string;
  readonly routeId: string;
  readonly fromStop: string;
  readonly toStop: string;
}

export interface BusRideFlowState {
  readonly phase: BusRidePhase;
  /** 正在等的站 / 上车站 */
  readonly stopId: BusStopId | null;
  /** 选定的车：点车身进来的流程先记下它，付款时必须是这一辆 */
  readonly busId: BusId | null;
  readonly routeId: BusRouteId | null;
  readonly toStop: BusStopId | null;
  /** 预约 / 付款的乘车编号（客户端先定好，取消时按它退） */
  readonly rideId: string | null;
  readonly payment: BusPayMode | null;
  /** 服务端已确认付款 */
  readonly paid: boolean;
  /** 车辆模拟里已占座 */
  readonly seated: boolean;
  /** 所选的车此刻是否停在这一站开着门 */
  readonly doorsOpenAtStop: boolean;
  /** 上车后：车此刻停稳开门的站（null = 行驶中）；等于 toStop 就是目的站到了 */
  readonly doorsAt: BusStopId | null;
  /** 付了款却没能上车时留给用户的轻提示（过关后再点）：退款没确认 */
  readonly leftover: BusLeftoverRide | null;
}

/** 状态机交给场景去做的事 */
export type BusRideEffect =
  | { readonly type: 'walk'; readonly stopId: BusStopId; readonly to: BusRideWalkTarget }
  | { readonly type: 'stopWalk' }
  | { readonly type: 'panel'; readonly view: BusRidePanelView }
  /** 说一句公交语音（key 与 core/scene/busSpeech.ts 的 key 一致） */
  | { readonly type: 'say'; readonly key: string }
  /** 向服务端预约座位（attempt 用来丢弃迟到的旧回执） */
  | { readonly type: 'reserve'; readonly attempt: number; readonly rideId: string }
  /** 向服务端付款：现金 3 币或刷卡扣 1 次 */
  | { readonly type: 'pay'; readonly attempt: number; readonly rideId: string; readonly mode: BusPayMode }
  /** 在车辆模拟里占座并设目的地（结果用 simBoarded 回报） */
  | { readonly type: 'simBoard' }
  /** 向服务端确认上车 */
  | { readonly type: 'board'; readonly attempt: number; readonly rideId: string }
  /** 释放车辆模拟里的座位 */
  | { readonly type: 'simAlight' }
  /** 取消乘车；refund = 服务端会原路退一次（已付） */
  | { readonly type: 'cancel'; readonly rideId: string; readonly refund: boolean }
  /** 到站下车结算 */
  | { readonly type: 'finish'; readonly rideId: string; readonly stopId: BusStopId }
  /** 人物离地进车 / 在某站下车点落地 */
  | { readonly type: 'ground'; readonly aboard: boolean; readonly stopId: BusStopId | null };

export interface BusPayResult {
  readonly ok: boolean;
  /** ok 时：这一笔的序号，回执必须带上它 */
  readonly attempt: number;
  readonly block: BusPayBlock | null;
  readonly effects: readonly BusRideEffect[];
}

const IDLE: BusRideFlowState = Object.freeze({
  phase: 'idle', stopId: null, busId: null, routeId: null, toStop: null, rideId: null, payment: null,
  paid: false, seated: false, doorsOpenAtStop: false, doorsAt: null, leftover: null,
});

const panel = (view: BusRidePanelView): BusRideEffect => ({ type: 'panel', view });
const say = (key: string): BusRideEffect => ({ type: 'say', key });

/** 经过某一站的线路（48 号 §4.1 的站序；与 townProps.busRoutesAt 同一份种子） */
export function busLinesAt(stopId: BusStopId): readonly BusRouteSeed[] {
  return BUS_ROUTE_SEEDS.filter((r) => r.stopOrder.includes(stopId));
}

/** 从这一站上车、按行驶顺序能到的站（永远不含当前站） */
export function busDestinationsFrom(routeId: BusRouteId, stopId: BusStopId): readonly BusStopId[] {
  return busStopsAfter(routeId, stopId);
}

/** 这次付款为什么发不出去；能发返回 null */
export function busPayBlock(mode: BusPayMode, facts: BusPayFacts): BusPayBlock | null {
  if (!facts.serviceOpen) return 'closed';
  if (facts.offline) return 'offline';
  if (facts.seatsLeft <= 0) return 'full';
  if (mode === 'card') return facts.cardRides === null ? 'card-none' : facts.cardRides <= 0 ? 'card-empty' : null;
  return facts.walletCoins >= BUS_CASH_FARE ? null : 'no-money';
}

/** 付不了款时该说哪一句（key 与 busSpeech 一致） */
export function busPayBlockSayKey(block: BusPayBlock): string {
  switch (block) {
    case 'closed': return 'service-closed';
    case 'offline': return 'offline';
    case 'full': return 'bus-full';
    case 'card-none': return 'card-none';
    case 'card-empty': return 'card-empty';
    case 'no-money': return 'no-money';
  }
}

export type BusDriverRefusalKey = 'driver-door-block' | 'driver-way-blocked' | 'driver-moving' | 'driver-late' | 'service-closed';

/**
 * 司机命令被公共状态机拒绝时该说哪一句（48 号 §11.4：拒绝只是提示，不判失败）。
 * 车辆模拟的 reason 是稳定的英文代号（doors_open / blocked / gate_busy / too_late / service_closed /
 * not_at_stop / moving / doors_closed / boarding …），这里按关键词归类；认不出来时按命令本身取默认句。
 */
export function busDriverRefusalKey(cmd: BusDriverCommand, reason?: string): BusDriverRefusalKey {
  const r = (reason ?? '').toLowerCase();
  // 收班后不能再发车
  if (/service/.test(r)) return 'service-closed';
  // 错过进站时机：系统已经替司机柔和减速对准，不算失败
  if (/late|miss/.test(r)) return 'driver-late';
  // 门还开着（doors_open）：先关门
  if (/door/.test(r) && !/closed/.test(r)) return 'driver-door-block';
  // 车没停稳 / 不在站点 / 门本来就关着：现在不能做这个动作
  if (/mov|speed|stop|ready|driving|closed/.test(r)) return 'driver-moving';
  // 前方有行人、车辆、路口或车库口没空出来
  if (/block|clear|pedestrian|pet|npc|vehicle|junction|gate|conflict|yield|occup|way|road|wait|boarding/.test(r)) return 'driver-way-blocked';
  return cmd === 'depart' || cmd === 'start' ? 'driver-way-blocked' : 'driver-moving';
}

export class BusRideFlow {
  private s: BusRideFlowState = IDLE;
  /** 当前付款这一笔的序号：进入 paying 时加一，回执与它不符的一律丢弃（门关了 / 已退款） */
  private attempt = 0;
  /** 正在等结果的那次退款（已付未上车）；没确认前不能让用户悄悄再付一笔 */
  private refund: BusLeftoverRide | null = null;
  /** 正在等结果的那次下车结算 / 遗留乘车处理 */
  private settling: BusLeftoverRide | null = null;
  /** 这次停靠已经主动递过付款面板（或喊过满员 / 收班）的那辆车：同一趟不重复弹；用户再点车身就重新递 */
  private offered: BusId | null = null;

  get state(): BusRideFlowState {
    return this.s;
  }

  /** 此刻是否在车上（人物离地：不走路、不产脚印） */
  get aboard(): boolean {
    return this.s.phase === 'aboard';
  }

  // ───────────────────── 上车前：点站牌 / 点车身 / 选目的地 ─────────────────────

  /** 点站牌 / 线路牌 / 候车亭：先走到等候点 */
  tapStop(stopId: BusStopId): BusRideEffect[] {
    if (!this.canRetarget()) return [];
    this.offered = null;
    return this.set(
      { phase: 'walking', stopId, busId: null, routeId: null, toStop: null, doorsOpenAtStop: false },
      // 先收起旧面板再迈步：人已经在等候点旁边时，走路会立刻「到达」，后面那一页才不会被旧页盖掉
      [panel('none'), { type: 'walk', stopId, to: 'wait' }],
    );
  }

  /** 点一辆停稳开门的车：先走到它的车门，进同一个流程 */
  tapBus(busId: BusId, stopId: BusStopId): BusRideEffect[] {
    if (!this.canRetarget()) return [];
    this.offered = null;
    return this.set(
      { phase: 'walking', stopId, busId, routeId: null, toStop: null, doorsOpenAtStop: false },
      [panel('none'), { type: 'walk', stopId, to: 'door' }],
    );
  }

  /** 走到了：单线站直接选目的站，双线站先选线路 */
  walkArrived(): BusRideEffect[] {
    const { phase, stopId, busId } = this.s;
    if (phase !== 'walking' || !stopId) return [];
    const lines = busLinesAt(stopId);
    const single = lines.length === 1 ? lines[0].id : null;
    return this.set(
      { phase: 'choosing', routeId: single, busId: busId && (!single || routeOfBus(busId) === single) ? busId : null },
      [panel(lines.length > 1 ? 'lines' : 'destinations'), say(lines.length > 1 ? 'choose-line' : 'where-to')],
    );
  }

  /** 走路被打断（点了别处 / 走不到）：放弃这次意图 */
  walkCancelled(): BusRideEffect[] {
    return this.s.phase === 'walking' ? this.reset([panel('none')]) : [];
  }

  /** 双线站选了线路：接着选目的站（点车身进来的那辆车不是这条线就不再锁定它） */
  chooseLine(routeId: BusRouteId): BusRideEffect[] {
    const { phase, stopId, busId } = this.s;
    if (phase !== 'choosing' || !stopId || !busLinesAt(stopId).some((r) => r.id === routeId)) return [];
    return this.set({ routeId, busId: busId && routeOfBus(busId) === routeId ? busId : null }, [panel('destinations')]);
  }

  /** 选了目的站：去排队位等车 */
  chooseDestination(toStop: BusStopId): BusRideEffect[] {
    const { phase, stopId, routeId } = this.s;
    if (phase !== 'choosing' || !stopId || !routeId) return [];
    // 目的站必须是这一站之后按行驶顺序能到的站；当前站与别的线路的站一律不接受
    if (!busDestinationsFrom(routeId, stopId).includes(toStop)) return [];
    return this.set({ phase: 'waiting', toStop }, [panel('waiting'), { type: 'walk', stopId, to: 'queue' }, say('wait-here')]);
  }

  /** 用户把面板关了：没选目的地 = 放弃；选了目的地 = 继续等（状态条上可见）；在付款面板 = 这次先不上 */
  panelClosed(): BusRideEffect[] {
    const { phase } = this.s;
    if (phase === 'choosing') return this.reset([panel('none')]);
    if (phase === 'boarding') return this.set({ phase: 'waiting', busId: null, doorsOpenAtStop: false }, [panel('none')]);
    return [];
  }

  /** 明确表示不等了（状态条上的取消） */
  stopWaiting(): BusRideEffect[] {
    const { phase } = this.s;
    if (phase === 'walking') return this.reset([{ type: 'stopWalk' }, panel('none')]);
    if (phase === 'choosing' || phase === 'waiting' || phase === 'boarding') return this.reset([panel('none')]);
    return [];
  }

  // ───────────────────── 车来了 ─────────────────────

  /** 所选线路的一辆车在这一站停稳开门（场景在 doors_open 事件 / 巡检里调用，一次停靠只调用一次） */
  busHere(busId: BusId, facts: { readonly serviceOpen: boolean; readonly seatsLeft: number }): BusRideEffect[] {
    const { phase, routeId, toStop, stopId } = this.s;
    if (phase !== 'waiting' || !stopId || !routeId || !toStop || this.refund) return [];
    if (busId === this.offered) return [];
    this.offered = busId;
    if (!facts.serviceOpen) return this.reset([panel('none'), say('service-closed')]);
    if (facts.seatsLeft <= 0) return [say('bus-full')];
    return this.set({ phase: 'boarding', busId, doorsOpenAtStop: true }, [panel('boarding'), say('bus-here')]);
  }

  /** 这辆车开走了 / 门关上了（还没付款）：回到排队等车 */
  busGone(): BusRideEffect[] {
    const { phase } = this.s;
    if (phase === 'boarding') return this.set({ phase: 'waiting', busId: null, doorsOpenAtStop: false }, [panel('waiting')]);
    if (phase === 'waiting') {
      this.offered = null;
      return this.s.busId || this.s.doorsOpenAtStop ? this.set({ busId: null, doorsOpenAtStop: false }) : [];
    }
    return [];
  }

  // ───────────────────── 付款与上车 ─────────────────────

  /**
   * 发起付款（现金 / 刷卡）。付不了时不动任何资产，只说原因。
   * 成功发起后：paying 阶段只认这一笔，同阶段再点无效（不重复扣）。
   */
  pay(mode: BusPayMode, facts: BusPayFacts, rideId: string): BusPayResult {
    const { phase, busId, stopId, routeId, toStop } = this.s;
    if (phase !== 'boarding' || !busId || !stopId || !routeId || !toStop) return { ok: false, attempt: 0, block: null, effects: [] };
    const block = busPayBlock(mode, facts);
    if (block) {
      const key = busPayBlockSayKey(block);
      if (block === 'closed') return { ok: false, attempt: 0, block, effects: this.reset([panel('none'), say(key)]) };
      if (block === 'full') {
        this.offered = busId;
        return { ok: false, attempt: 0, block, effects: this.set({ phase: 'waiting', busId: null, doorsOpenAtStop: false }, [panel('none'), say(key)]) };
      }
      return { ok: false, attempt: 0, block, effects: [say(key)] };
    }
    this.attempt += 1;
    const attempt = this.attempt;
    const effects = this.set({ phase: 'paying', payment: mode, rideId, paid: false, seated: false }, [{ type: 'reserve', attempt, rideId }]);
    return { ok: true, attempt, block: null, effects };
  }

  /** 预约结果（ok=false 时用 sayKey 说明原因，默认 offline） */
  reserved(attempt: number, ok: boolean, sayKey = 'offline'): BusRideEffect[] {
    if (!this.current(attempt)) return [];
    const { rideId, payment } = this.s;
    if (!rideId || !payment) return [];
    if (!ok) return this.backToStop([{ type: 'cancel', rideId, refund: false }, say(sayKey)]);
    return [{ type: 'pay', attempt, rideId, mode: payment }];
  }

  /** 付款结果：服务端确认已付才占座 */
  paid(attempt: number, ok: boolean, sayKey = 'offline'): BusRideEffect[] {
    if (!this.current(attempt)) return [];
    const { rideId } = this.s;
    if (!rideId) return [];
    if (!ok) return this.backToStop([{ type: 'cancel', rideId, refund: false }, say(sayKey)]);
    return this.set({ paid: true }, [say('paid'), { type: 'simBoard' }]);
  }

  /** 车辆模拟里占座成功了吗（门刚好关上 / 满员会失败）；sayKey 是失败时说的那一句 */
  simBoarded(ok: boolean, sayKey = 'doors-close'): BusRideEffect[] {
    const { phase, paid, rideId } = this.s;
    if (phase !== 'paying' || !paid || !rideId) return [];
    if (!ok) return this.refundAndWait([say(sayKey)]);
    return this.set({ seated: true }, [{ type: 'board', attempt: this.attempt, rideId }]);
  }

  /** 服务端确认上车：这一笔结束，人物离地 */
  boarded(attempt: number, ok: boolean, sayKey = 'offline'): BusRideEffect[] {
    if (!this.current(attempt)) return [];
    const { rideId } = this.s;
    if (!rideId) return [];
    if (!ok) return this.refundAndWait([{ type: 'simAlight' }, say(sayKey)]);
    // 上车站这一趟门虽然开着，但不算「可以下车」的窗口：要等车开到下一站停稳开门
    return this.set(
      { phase: 'aboard', seated: true, doorsAt: null },
      [panel('none'), { type: 'ground', aboard: true, stopId: null }, say('find-a-seat')],
    );
  }

  // ───────────────────── 在车上 ─────────────────────

  /** 所乘的车到站开门了 */
  doorsOpen(busId: BusId, stopId: BusStopId): BusRideEffect[] {
    const { phase, busId: mine } = this.s;
    if (busId !== mine) return [];
    if (phase === 'aboard') return this.set({ doorsAt: stopId }, stopId === this.s.toStop ? [say('dest-reached')] : []);
    if (phase === 'boarding' || phase === 'paying') return this.set({ doorsOpenAtStop: true });
    return [];
  }

  /** 所选的车门关上了（还没上车） */
  doorsClosed(): BusRideEffect[] {
    const { phase, rideId, paid, seated, busId, stopId, routeId, toStop } = this.s;
    if (phase === 'aboard') return this.set({ doorsAt: null }, [say('doors-close')]);
    if (phase === 'boarding' || phase === 'waiting') return this.busGone();
    if (phase !== 'paying') return this.s.doorsOpenAtStop ? this.set({ doorsOpenAtStop: false }) : [];
    // 付款 / 上车确认还在路上门就关了：这一笔作废。没付就取消预约（不扣钱）；已付没上车就原路退一次
    this.attempt += 1;
    const effects: BusRideEffect[] = [];
    if (seated) effects.push({ type: 'simAlight' });
    if (rideId) effects.push({ type: 'cancel', rideId, refund: paid });
    if (paid && rideId && busId && stopId && routeId && toStop) {
      this.refund = { rideId, status: 'paid', busId, routeId, fromStop: stopId, toStop };
    }
    effects.push(panel('waiting'), say('doors-close'));
    return this.set(
      { phase: 'waiting', busId: null, rideId: null, payment: null, paid: false, seated: false, doorsOpenAtStop: false },
      effects,
    );
  }

  /** 所乘的车驶离某站：门一定已经关了；还留在目的站车上就提示下一站也能下 */
  departed(busId: BusId, stopId: BusStopId): BusRideEffect[] {
    if (busId !== this.s.busId) return [];
    const effects = this.doorsClosed();
    if (this.s.phase === 'aboard' && stopId === this.s.toStop) effects.push(say('stay-on'));
    return effects;
  }

  /** 乘客点「下车」：必须停在站上开着门才成立（任何一站都可以，不二次扣费） */
  getOff(): BusRideEffect[] {
    const { phase, doorsAt } = this.s;
    if (phase !== 'aboard' || !doorsAt) return [];
    return this.leave(doorsAt, true, 'ride-done');
  }

  /** 车辆模拟在停留结束时把乘客安全送下车（auto_alight 事件）：座位它已经释放了 */
  autoAlighted(busId: BusId, stopId: BusStopId): BusRideEffect[] {
    if (this.s.phase !== 'aboard' || busId !== this.s.busId) return [];
    return this.leave(stopId, false, 'missed-auto');
  }

  /** 下车结算的结果 */
  finishSettled(ok: boolean): BusRideEffect[] {
    if (this.s.phase !== 'alighting' || !this.settling) return [];
    if (ok) return this.reset();
    // 没确认（离线）：乘车在服务端仍是「在车上」，留一个可点了结的入口，不让它悄悄消失
    const left = this.settling;
    this.settling = null;
    return this.set({ phase: 'leftover', leftover: left });
  }

  // ───────────────────── 退款与上次留下的乘车 ─────────────────────

  /** 已付没上车：退款要等服务端确认；没确认之前不许再付第二笔 */
  cancelSettled(ok: boolean): BusRideEffect[] {
    const left = this.refund ?? (this.s.phase === 'alighting' ? this.settling : null);
    if (!left) return [];
    this.refund = null;
    if (this.s.phase === 'alighting') this.settling = null;
    return ok ? (this.s.phase === 'alighting' ? this.reset() : []) : this.set({ phase: 'leftover', leftover: left, busId: null, rideId: null, payment: null, paid: false, seated: false, doorsOpenAtStop: false });
  }

  /** 进场景时读到的进行中乘车（reserved / paid / aboard）：bus 不在这里上车，只能先了结 */
  setLeftover(ride: BusLeftoverRide | null): BusRideEffect[] {
    if (this.s.phase !== 'idle') return [];
    return ride ? this.set({ phase: 'leftover', leftover: ride }) : [];
  }

  /** 了结留下的乘车：没上车的取消（已付的原路退一次），已在车上的按目的站下车 */
  resolveLeftover(): BusRideEffect[] {
    const left = this.s.leftover;
    if (this.s.phase !== 'leftover' || !left) return [];
    this.settling = left;
    if (left.status === 'aboard') {
      return this.set({ phase: 'alighting', leftover: null }, [{ type: 'finish', rideId: left.rideId, stopId: left.toStop as BusStopId }]);
    }
    return this.set({ phase: 'alighting', leftover: null }, [{ type: 'cancel', rideId: left.rideId, refund: left.status === 'paid' }]);
  }

  // ───────────────────── 内部 ─────────────────────

  private canRetarget(): boolean {
    // 退款还在等服务端确认时先不接新的意图：那一笔没了结之前不能再付第二笔
    if (this.refund) return false;
    const p = this.s.phase;
    return p === 'idle' || p === 'walking' || p === 'choosing' || p === 'waiting' || p === 'boarding';
  }

  /** 这一笔还在不在（进入 paying 之后 attempt 没变过） */
  private current(attempt: number): boolean {
    return this.s.phase === 'paying' && attempt === this.attempt;
  }

  private set(patch: Partial<BusRideFlowState>, effects: readonly BusRideEffect[] = []): BusRideEffect[] {
    this.s = Object.freeze({ ...this.s, ...patch });
    return [...effects];
  }

  /** 这件事了结了：回到 idle（不带任何乘车 / 站点 / 车辆） */
  private reset(effects: readonly BusRideEffect[] = []): BusRideEffect[] {
    this.s = IDLE;
    this.settling = null;
    this.refund = null;
    return [...effects];
  }

  /** 预约 / 付款没成：回到站台（门还开着就还在 boarding，否则回 waiting） */
  private backToStop(effects: readonly BusRideEffect[]): BusRideEffect[] {
    const { doorsOpenAtStop } = this.s;
    return this.set({ phase: doorsOpenAtStop ? 'boarding' : 'waiting', rideId: null, payment: null, paid: false, seated: false }, [
      ...effects,
      panel(doorsOpenAtStop ? 'boarding' : 'waiting'),
    ]);
  }

  /** 已付但没能上车：原路退一次（服务端确认前先回到排队等车） */
  private refundAndWait(effects: readonly BusRideEffect[]): BusRideEffect[] {
    const { rideId, busId, stopId, routeId, toStop } = this.s;
    this.attempt += 1;
    if (rideId && busId && stopId && routeId && toStop) this.refund = { rideId, status: 'paid', busId, routeId, fromStop: stopId, toStop };
    return this.set(
      { phase: 'waiting', busId: null, rideId: null, payment: null, paid: false, seated: false, doorsOpenAtStop: false },
      rideId ? [...effects, { type: 'cancel', rideId, refund: true }, panel('waiting')] : [...effects, panel('waiting')],
    );
  }

  private leave(stopId: BusStopId, seated: boolean, sayKey: string): BusRideEffect[] {
    const { rideId, busId, stopId: fromStop, routeId, toStop } = this.s;
    if (!rideId || !busId || !fromStop || !routeId || !toStop) return [];
    this.settling = { rideId, status: 'aboard', busId, routeId, fromStop, toStop };
    const effects: BusRideEffect[] = seated ? [{ type: 'simAlight' }] : [];
    effects.push({ type: 'finish', rideId, stopId }, { type: 'ground', aboard: false, stopId }, say(sayKey));
    return this.set({ phase: 'alighting', seated: false, doorsAt: null }, effects);
  }
}

function routeOfBus(busId: BusId): BusRouteId | null {
  return BUS_FLEET_SEEDS.find((b) => b.id === busId)?.route ?? null;
}
