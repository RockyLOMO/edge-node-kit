/**
 * 48 号 §5 / §11.3：乘客流程的纯状态机（无 DOM / 网络 / 存档）。
 * 覆盖：idle → walking → choosing → waiting → paying → aboard → alighting 的全部转换；
 * 不重复扣款、未付款取消不扣钱、已付未上车原路退一次、目的站停留结束自动安全下车、之后任意站免费下车；
 * 离线不付款、收班不上车、满员不上车；迟到的旧回执一律丢弃。
 */
import { describe, expect, it } from 'vitest';
import type { BusStopId } from '../../../src/core/scene/bus_company/busContracts';
import {
  BusRideFlow,
  busDestinationsFrom,
  busDriverRefusalKey,
  busLinesAt,
  busPayBlock,
  busPayBlockSayKey,
  type BusLeftoverRide,
  type BusPayBlock,
  type BusPayFacts,
  type BusRideEffect,
} from '../../../src/core/scene/bus_company/busRideFlow';

const READY: BusPayFacts = { offline: false, serviceOpen: true, seatsLeft: 8, cardRides: 4, walletCoins: 20 };
const types = (effects: readonly BusRideEffect[]): string[] => effects.map((e) => e.type);
const says = (effects: readonly BusRideEffect[]): string[] => effects.filter((e) => e.type === 'say').map((e) => (e as { key: string }).key);

/** 走到站牌并选定目的站（默认是单线的魔法街 → 公园；双线站先选 1 路） */
function waitingAt(flow: BusRideFlow, stop: BusStopId = 'bus_magic', toStop: BusStopId = 'bus_park'): void {
  flow.tapStop(stop);
  flow.walkArrived();
  if (flow.state.routeId === null) flow.chooseLine('bus_1');
  flow.chooseDestination(toStop);
  expect(flow.state, '应当已在等车').toMatchObject({ phase: 'waiting', stopId: stop, toStop });
}

describe('48 号 §5 — 选站：单线站直接选目的站，双线站先选线路，目的站永远是上车站之后的站', () => {
  it('经过某一站的线路与站序种子同源：超市 / 中央广场双线，其余单线', () => {
    expect(busLinesAt('bus_market').map((r) => r.id)).toEqual(['bus_1', 'bus_2']);
    expect(busLinesAt('bus_plaza').map((r) => r.id)).toEqual(['bus_1', 'bus_2']);
    for (const stop of ['bus_magic', 'bus_company', 'bus_home_s', 'bus_home_e', 'bus_bank', 'bus_park'] as const) {
      expect(busLinesAt(stop), stop).toHaveLength(1);
    }
  });

  it('目的站 = 这条线上车站之后按行驶顺序的各站，不含当前站', () => {
    expect(busDestinationsFrom('bus_1', 'bus_magic')).toEqual(['bus_market', 'bus_park', 'bus_bank', 'bus_plaza']);
    expect(busDestinationsFrom('bus_2', 'bus_plaza')).toEqual(['bus_market', 'bus_home_s', 'bus_company', 'bus_home_e']);
    expect(busDestinationsFrom('bus_1', 'bus_plaza')).not.toContain('bus_plaza');
    // 不在这条线上的站没有结果
    expect(busDestinationsFrom('bus_1', 'bus_company')).toEqual([]);
  });

  it('点站牌 → 走到等候点 → 单线站直接选目的站 → 去排队位等车', () => {
    const flow = new BusRideFlow();
    expect(flow.state.phase).toBe('idle');
    // 先收起旧面板再迈步：人已经站在等候点旁时，走路会立刻「到达」并打开下一页，不能被旧页盖掉
    expect(types(flow.tapStop('bus_magic'))).toEqual(['panel', 'walk']);
    expect(flow.state).toMatchObject({ phase: 'walking', stopId: 'bus_magic' });
    const arrived = flow.walkArrived();
    expect(flow.state).toMatchObject({ phase: 'choosing', routeId: 'bus_1' });
    expect(arrived).toEqual([{ type: 'panel', view: 'destinations' }, { type: 'say', key: 'where-to' }]);
    const chosen = flow.chooseDestination('bus_park');
    expect(flow.state).toMatchObject({ phase: 'waiting', routeId: 'bus_1', toStop: 'bus_park' });
    expect(types(chosen)).toEqual(['panel', 'walk', 'say']);
    expect(chosen[0]).toEqual({ type: 'panel', view: 'waiting' });
    expect(chosen[1]).toEqual({ type: 'walk', stopId: 'bus_magic', to: 'queue' });
  });

  it('双线站先选线路再选目的站；当前站和别的线路的站选不了', () => {
    const flow = new BusRideFlow();
    flow.tapStop('bus_plaza');
    expect(types(flow.walkArrived())).toEqual(['panel', 'say']);
    expect(flow.state).toMatchObject({ phase: 'choosing', routeId: null });
    // 还没选线路：选目的站无效
    expect(flow.chooseDestination('bus_market')).toEqual([]);
    expect(flow.state.phase).toBe('choosing');
    expect(types(flow.chooseLine('bus_2'))).toEqual(['panel']);
    expect(flow.state.routeId).toBe('bus_2');
    expect(flow.chooseDestination('bus_plaza')).toEqual([]); // 当前站
    expect(flow.chooseDestination('bus_park')).toEqual([]); // 2 路不到公园
    expect(flow.state.phase).toBe('choosing');
    flow.chooseDestination('bus_company');
    expect(flow.state).toMatchObject({ phase: 'waiting', routeId: 'bus_2', toStop: 'bus_company' });
  });

  it('走不到 / 半路点了别处：放弃这次意图，不留任何状态', () => {
    const flow = new BusRideFlow();
    flow.tapStop('bus_bank');
    flow.walkArrived();
    expect(flow.walkCancelled()).toEqual([]);
    flow.tapStop('bus_bank');
    expect(types(flow.walkCancelled())).toEqual(['panel']);
    expect(flow.state.phase).toBe('idle');
  });
});

describe('48 号 §5 — 车来了：停稳开门才递出付款面板，收班 / 满员不上车', () => {
  it('所选线路的车停稳开门 → boarding（bus-here）；同一趟不重复递', () => {
    const flow = new BusRideFlow();
    waitingAt(flow);
    const here = flow.busHere('bus_101', { serviceOpen: true, seatsLeft: 8 });
    expect(flow.state).toMatchObject({ phase: 'boarding', busId: 'bus_101', doorsOpenAtStop: true });
    expect(here).toEqual([{ type: 'panel', view: 'boarding' }, { type: 'say', key: 'bus-here' }]);
    expect(flow.busHere('bus_101', { serviceOpen: true, seatsLeft: 8 })).toEqual([]);
  });

  it('还没选目的站时车到了：不递面板（没有可去的站）', () => {
    const flow = new BusRideFlow();
    flow.tapStop('bus_magic');
    flow.walkArrived();
    expect(flow.busHere('bus_101', { serviceOpen: true, seatsLeft: 8 })).toEqual([]);
    expect(flow.state.phase).toBe('choosing');
  });

  it('收班后不上车：回到 idle 并说 service-closed', () => {
    const flow = new BusRideFlow();
    waitingAt(flow);
    const effects = flow.busHere('bus_101', { serviceOpen: false, seatsLeft: 8 });
    expect(flow.state.phase).toBe('idle');
    expect(types(effects)).toEqual(['panel', 'say']);
    expect(says(effects)).toEqual(['service-closed']);
  });

  it('满员：说一次 bus-full，继续等下一班；下一辆空车来了照常上', () => {
    const flow = new BusRideFlow();
    waitingAt(flow);
    expect(flow.busHere('bus_101', { serviceOpen: true, seatsLeft: 0 })).toEqual([{ type: 'say', key: 'bus-full' }]);
    expect(flow.state.phase).toBe('waiting');
    expect(flow.busHere('bus_101', { serviceOpen: true, seatsLeft: 0 })).toEqual([]);
    flow.busGone();
    expect(types(flow.busHere('bus_102', { serviceOpen: true, seatsLeft: 3 }))).toEqual(['panel', 'say']);
    expect(flow.state).toMatchObject({ phase: 'boarding', busId: 'bus_102' });
  });

  it('付款前车开走了：回到 waiting，面板切回等车页', () => {
    const flow = new BusRideFlow();
    waitingAt(flow);
    flow.busHere('bus_101', { serviceOpen: true, seatsLeft: 8 });
    const gone = flow.busGone();
    expect(flow.state).toMatchObject({ phase: 'waiting', busId: null, doorsOpenAtStop: false });
    expect(gone).toEqual([{ type: 'panel', view: 'waiting' }]);
    // 付款面板开着时车走了：同样回 waiting，且不再收付款
    expect(flow.pay('cash', READY, 'r1').effects).toEqual([]);
    expect(flow.state.phase).toBe('waiting');
  });

  it('用户关掉付款面板 = 这趟先不上：回 waiting，同一趟不再自动弹，再点车身才重新递', () => {
    const flow = new BusRideFlow();
    waitingAt(flow);
    flow.busHere('bus_101', { serviceOpen: true, seatsLeft: 8 });
    expect(flow.panelClosed()).toEqual([{ type: 'panel', view: 'none' }]);
    expect(flow.state.phase).toBe('waiting');
    expect(flow.busHere('bus_101', { serviceOpen: true, seatsLeft: 8 })).toEqual([]);
    flow.tapBus('bus_101', 'bus_magic');
    flow.walkArrived();
    flow.chooseDestination('bus_park');
    expect(types(flow.busHere('bus_101', { serviceOpen: true, seatsLeft: 8 }))).toEqual(['panel', 'say']);
  });
});

describe('48 号 §5 — 付款门槛（付不了就什么都不发生）', () => {
  const facts = (patch: Partial<BusPayFacts>): BusPayFacts => ({ ...READY, ...patch });

  it('离线、收班、满员、没卡、卡空、钱不够：各自的原因与提示语', () => {
    expect(busPayBlock('cash', facts({ offline: true }))).toBe('offline');
    expect(busPayBlock('card', facts({ serviceOpen: false }))).toBe('closed');
    expect(busPayBlock('cash', facts({ seatsLeft: 0 }))).toBe('full');
    expect(busPayBlock('card', facts({ cardRides: null }))).toBe('card-none');
    expect(busPayBlock('card', facts({ cardRides: 0 }))).toBe('card-empty');
    expect(busPayBlock('cash', facts({ walletCoins: 2 }))).toBe('no-money');
    expect(busPayBlock('cash', facts({ walletCoins: 3 }))).toBeNull();
    expect(busPayBlock('card', facts({ walletCoins: 0 }))).toBeNull();
    const blocks: BusPayBlock[] = ['closed', 'offline', 'full', 'card-none', 'card-empty', 'no-money'];
    expect(blocks.map(busPayBlockSayKey)).toEqual(['service-closed', 'offline', 'bus-full', 'card-none', 'card-empty', 'no-money']);
  });

  it('离线：不发起预约、不付款，停在 boarding 并说 offline', () => {
    const flow = new BusRideFlow();
    waitingAt(flow);
    flow.busHere('bus_101', { serviceOpen: true, seatsLeft: 8 });
    const res = flow.pay('card', facts({ offline: true }), 'r1');
    expect(res.ok).toBe(false);
    expect(res.block).toBe('offline');
    expect(types(res.effects)).toEqual(['say']);
    expect(flow.state).toMatchObject({ phase: 'boarding', rideId: null, paid: false });
    expect(flow.reserved(1, true)).toEqual([]);
  });

  it('满员时付款：回 waiting 并说 bus-full', () => {
    const flow = new BusRideFlow();
    waitingAt(flow);
    flow.busHere('bus_101', { serviceOpen: true, seatsLeft: 8 });
    const res = flow.pay('cash', facts({ seatsLeft: 0 }), 'r1');
    expect(res.block).toBe('full');
    expect(flow.state.phase).toBe('waiting');
    expect(says(res.effects)).toEqual(['bus-full']);
  });

  it('不在 boarding（没有停稳开门的车）时不能付款', () => {
    const flow = new BusRideFlow();
    expect(flow.pay('cash', READY, 'r1').ok).toBe(false);
    waitingAt(flow);
    expect(flow.pay('cash', READY, 'r1').ok).toBe(false);
    expect(flow.state.phase).toBe('waiting');
  });
});

describe('48 号 §5 — 预约 → 付款 → 上车：一笔只扣一次，迟到的回执一律丢弃', () => {
  it('完整走通：预约 → 付款 → 模拟占座 → 服务端确认上车 → aboard', () => {
    const flow = new BusRideFlow();
    waitingAt(flow, 'bus_market', 'bus_plaza');
    flow.busHere('bus_102', { serviceOpen: true, seatsLeft: 8 });
    const res = flow.pay('card', READY, 'ride-1');
    expect(res.ok).toBe(true);
    expect(res.attempt).toBe(1);
    expect(res.effects).toEqual([{ type: 'reserve', attempt: 1, rideId: 'ride-1' }]);
    expect(flow.state).toMatchObject({ phase: 'paying', payment: 'card', rideId: 'ride-1', paid: false, busId: 'bus_102' });
    expect(flow.reserved(1, true)).toEqual([{ type: 'pay', attempt: 1, rideId: 'ride-1', mode: 'card' }]);
    expect(types(flow.paid(1, true))).toEqual(['say', 'simBoard']);
    expect(flow.state.paid).toBe(true);
    expect(types(flow.simBoarded(true))).toEqual(['board']);
    const boarded = flow.boarded(1, true);
    expect(flow.state).toMatchObject({ phase: 'aboard', seated: true, rideId: 'ride-1' });
    expect(types(boarded)).toEqual(['panel', 'ground', 'say']);
    expect(boarded[1]).toEqual({ type: 'ground', aboard: true, stopId: null });
    expect(says(boarded)).toEqual(['find-a-seat']);
    expect(flow.aboard).toBe(true);
  });

  it('在途时再点付款无效：不会发出第二笔预约', () => {
    const flow = new BusRideFlow();
    waitingAt(flow);
    flow.busHere('bus_101', { serviceOpen: true, seatsLeft: 8 });
    expect(flow.pay('cash', READY, 'ride-1').ok).toBe(true);
    const again = flow.pay('card', READY, 'ride-2');
    expect(again.ok).toBe(false);
    expect(again.effects).toEqual([]);
    expect(flow.state).toMatchObject({ phase: 'paying', payment: 'cash', rideId: 'ride-1' });
    // 已付款之后同样不能再付
    flow.reserved(1, true);
    flow.paid(1, true);
    expect(flow.pay('cash', READY, 'ride-3').ok).toBe(false);
    expect(flow.pay('cash', READY, 'ride-3').effects).toEqual([]);
  });

  it('序号不符的旧回执全部丢弃：不会占座、不会进车', () => {
    const flow = new BusRideFlow();
    waitingAt(flow);
    flow.busHere('bus_101', { serviceOpen: true, seatsLeft: 8 });
    flow.pay('cash', READY, 'ride-1');
    expect(flow.reserved(99, true)).toEqual([]);
    expect(flow.paid(99, true)).toEqual([]);
    expect(flow.boarded(99, true)).toEqual([]);
    expect(flow.state).toMatchObject({ phase: 'paying', paid: false, seated: false });
  });

  it('预约失败：取消这次预约（不退钱，因为没付过），门还开着就留在 boarding', () => {
    const flow = new BusRideFlow();
    waitingAt(flow);
    flow.busHere('bus_101', { serviceOpen: true, seatsLeft: 8 });
    flow.pay('cash', READY, 'ride-1');
    const effects = flow.reserved(1, false);
    expect(effects).toEqual([
      { type: 'cancel', rideId: 'ride-1', refund: false },
      { type: 'say', key: 'offline' },
      { type: 'panel', view: 'boarding' },
    ]);
    expect(flow.state).toMatchObject({ phase: 'boarding', rideId: null, paid: false });
  });

  it('付款被拒：没扣到钱，不占座；之后可以重新发起（新的一笔、新的序号）', () => {
    const flow = new BusRideFlow();
    waitingAt(flow);
    flow.busHere('bus_101', { serviceOpen: true, seatsLeft: 8 });
    flow.pay('cash', READY, 'ride-1');
    flow.reserved(1, true);
    expect(types(flow.paid(1, false, 'no-money'))).toEqual(['cancel', 'say', 'panel']);
    expect(flow.state).toMatchObject({ phase: 'boarding', paid: false, rideId: null });
    const next = flow.pay('cash', READY, 'ride-1');
    expect(next.ok).toBe(true);
    expect(next.attempt).toBe(2);
  });

  it('模拟占座失败（门刚好关上）：已付 → 原路退一次，回到 waiting', () => {
    const flow = new BusRideFlow();
    waitingAt(flow);
    flow.busHere('bus_101', { serviceOpen: true, seatsLeft: 8 });
    flow.pay('cash', READY, 'ride-1');
    flow.reserved(1, true);
    flow.paid(1, true);
    const effects = flow.simBoarded(false);
    expect(effects).toContainEqual({ type: 'cancel', rideId: 'ride-1', refund: true });
    expect(effects).toContainEqual({ type: 'panel', view: 'waiting' });
    expect(flow.state).toMatchObject({ phase: 'waiting', paid: false, seated: false, rideId: null });
    // 退款确认前不接新的意图
    expect(flow.tapStop('bus_bank')).toEqual([]);
    expect(flow.state.phase).toBe('waiting');
    // 服务端确认退款：彻底了结
    expect(flow.cancelSettled(true)).toEqual([]);
    expect(flow.tapStop('bus_bank').length).toBeGreaterThan(0);
  });

  it('服务端没确认上车：释放座位并原路退一次', () => {
    const flow = new BusRideFlow();
    waitingAt(flow);
    flow.busHere('bus_101', { serviceOpen: true, seatsLeft: 8 });
    flow.pay('card', READY, 'ride-1');
    flow.reserved(1, true);
    flow.paid(1, true);
    flow.simBoarded(true);
    const effects = flow.boarded(1, false);
    expect(types(effects)).toEqual(['simAlight', 'say', 'cancel', 'panel']);
    expect(effects[2]).toEqual({ type: 'cancel', rideId: 'ride-1', refund: true });
    expect(flow.state).toMatchObject({ phase: 'waiting', paid: false, seated: false });
    expect(flow.aboard).toBe(false);
  });
});

describe('48 号 §5 / §11.3 — 门在确认前关了、到站下车、坐过站', () => {
  function aboard(flow: BusRideFlow, toStop: BusStopId = 'bus_park'): void {
    waitingAt(flow, 'bus_magic', toStop);
    flow.busHere('bus_101', { serviceOpen: true, seatsLeft: 8 });
    flow.pay('cash', READY, 'ride-1');
    flow.reserved(1, true);
    flow.paid(1, true);
    flow.simBoarded(true);
    flow.boarded(1, true);
  }

  it('还没付钱门就关了：只取消预约（不退钱），回 waiting', () => {
    const flow = new BusRideFlow();
    waitingAt(flow);
    flow.busHere('bus_101', { serviceOpen: true, seatsLeft: 8 });
    flow.pay('cash', READY, 'ride-1');
    flow.reserved(1, true);
    const effects = flow.doorsClosed();
    expect(effects[0]).toEqual({ type: 'cancel', rideId: 'ride-1', refund: false });
    expect(flow.state).toMatchObject({ phase: 'waiting', paid: false, rideId: null });
    // 这一笔已经作废：迟到的付款成功回执不再生效
    expect(flow.paid(1, true)).toEqual([]);
    expect(flow.state.paid).toBe(false);
  });

  it('已付但还没上车门就关了：释放座位并原路退一次', () => {
    const flow = new BusRideFlow();
    waitingAt(flow);
    flow.busHere('bus_101', { serviceOpen: true, seatsLeft: 8 });
    flow.pay('cash', READY, 'ride-1');
    flow.reserved(1, true);
    flow.paid(1, true);
    flow.simBoarded(true);
    const effects = flow.doorsClosed();
    expect(effects[0]).toEqual({ type: 'simAlight' });
    expect(effects[1]).toEqual({ type: 'cancel', rideId: 'ride-1', refund: true });
    expect(flow.state).toMatchObject({ phase: 'waiting', paid: false, seated: false });
    expect(flow.boarded(1, true)).toEqual([]);
    expect(flow.aboard).toBe(false);
  });

  it('退款没被服务端确认（离线）：留一个「退钱」入口，不让这笔钱悄悄没了', () => {
    const flow = new BusRideFlow();
    waitingAt(flow);
    flow.busHere('bus_101', { serviceOpen: true, seatsLeft: 8 });
    flow.pay('cash', READY, 'ride-1');
    flow.reserved(1, true);
    flow.paid(1, true);
    flow.doorsClosed();
    expect(flow.cancelSettled(false)).toEqual([]);
    expect(flow.state).toMatchObject({ phase: 'leftover', leftover: { rideId: 'ride-1', status: 'paid' } });
    // 再点一次：重新发起同一笔退款
    expect(flow.resolveLeftover()).toEqual([{ type: 'cancel', rideId: 'ride-1', refund: true }]);
    expect(flow.state.phase).toBe('alighting');
    flow.cancelSettled(true);
    expect(flow.state.phase).toBe('idle');
  });

  it('到站开门前不能下车；开门后「下车」= 释放座位 + 结算 + 落地，不再扣费', () => {
    const flow = new BusRideFlow();
    aboard(flow);
    expect(flow.getOff()).toEqual([]);
    flow.doorsOpen('bus_101', 'bus_market');
    expect(flow.state.doorsAt).toBe('bus_market');
    expect(flow.getOff().length).toBeGreaterThan(0);
    expect(flow.state.phase).toBe('alighting');
  });

  it('目的站到了：dest-reached；停留结束没点下车 → 自动词（missed-auto），不二次扣费', () => {
    const flow = new BusRideFlow();
    aboard(flow);
    flow.doorsClosed();
    expect(flow.doorsOpen('bus_101', 'bus_park')).toEqual([{ type: 'say', key: 'dest-reached' }]);
    expect(flow.state.doorsAt).toBe('bus_park');
    const effects = flow.autoAlighted('bus_101', 'bus_park');
    // 座位是车辆模拟释放的：这里不再发 simAlight；只结算 + 落地 + 提示，没有任何付款 / 取消
    expect(types(effects)).toEqual(['finish', 'ground', 'say']);
    expect(effects[0]).toEqual({ type: 'finish', rideId: 'ride-1', stopId: 'bus_park' });
    expect(effects[1]).toEqual({ type: 'ground', aboard: false, stopId: 'bus_park' });
    expect(says(effects)).toEqual(['missed-auto']);
    expect(flow.aboard).toBe(false);
    expect(flow.finishSettled(true)).toEqual([]);
    expect(flow.state.phase).toBe('idle');
    expect(flow.state.rideId).toBeNull();
  });

  it('自己点下车：座位还在车上，所以先释放座位；提示 ride-done', () => {
    const flow = new BusRideFlow();
    aboard(flow);
    flow.doorsOpen('bus_101', 'bus_park');
    const effects = flow.getOff();
    expect(types(effects)).toEqual(['simAlight', 'finish', 'ground', 'say']);
    expect(says(effects)).toEqual(['ride-done']);
  });

  it('坐过站：车带着人离开目的站 → stay-on；之后任意一站开门都能免费下车', () => {
    const flow = new BusRideFlow();
    aboard(flow);
    flow.doorsOpen('bus_101', 'bus_park');
    const left = flow.departed('bus_101', 'bus_park');
    expect(says(left)).toEqual(['doors-close', 'stay-on']);
    expect(flow.state).toMatchObject({ phase: 'aboard', doorsAt: null });
    expect(flow.getOff()).toEqual([]);
    flow.doorsOpen('bus_101', 'bus_bank');
    expect(flow.state.doorsAt).toBe('bus_bank');
    const effects = flow.getOff();
    expect(effects).toContainEqual({ type: 'finish', rideId: 'ride-1', stopId: 'bus_bank' });
    expect(effects.some((e) => e.type === 'cancel' || e.type === 'pay' || e.type === 'reserve')).toBe(false);
  });

  it('中途任何一站开门也可以下（提前下车，不退已完成的车费）', () => {
    const flow = new BusRideFlow();
    aboard(flow);
    flow.doorsOpen('bus_101', 'bus_market');
    const effects = flow.getOff();
    expect(effects).toContainEqual({ type: 'finish', rideId: 'ride-1', stopId: 'bus_market' });
    expect(effects.some((e) => e.type === 'cancel')).toBe(false);
  });

  it('不是自己这辆车的事件不影响自己', () => {
    const flow = new BusRideFlow();
    aboard(flow);
    expect(flow.doorsOpen('bus_201', 'bus_park')).toEqual([]);
    expect(flow.autoAlighted('bus_201', 'bus_park')).toEqual([]);
    expect(flow.departed('bus_201', 'bus_park')).toEqual([]);
    expect(flow.state).toMatchObject({ phase: 'aboard', doorsAt: null });
  });

  it('下车结算离线没确认：留一个可点了结的入口（服务端仍是「在车上」），确认后清空', () => {
    const flow = new BusRideFlow();
    aboard(flow);
    flow.doorsOpen('bus_101', 'bus_park');
    flow.getOff();
    expect(flow.state.phase).toBe('alighting');
    flow.finishSettled(false);
    expect(flow.state).toMatchObject({ phase: 'leftover', leftover: { rideId: 'ride-1', status: 'aboard' } });
    expect(flow.resolveLeftover()).toEqual([{ type: 'finish', rideId: 'ride-1', stopId: 'bus_park' }]);
    flow.finishSettled(true);
    expect(flow.state).toMatchObject({ phase: 'idle', leftover: null });
  });

  it('下车后人物已落地：结算期间再点下车无效', () => {
    const flow = new BusRideFlow();
    aboard(flow);
    flow.doorsOpen('bus_101', 'bus_park');
    flow.getOff();
    expect(flow.getOff()).toEqual([]);
    expect(flow.aboard).toBe(false);
  });
});

describe('48 号 §5 — 上次会话留下的乘车', () => {
  const leftover = (status: BusLeftoverRide['status']): BusLeftoverRide => ({
    rideId: 'old-1', status, busId: 'bus_101', routeId: 'bus_1', fromStop: 'bus_magic', toStop: 'bus_plaza',
  });

  it('进场景读到 reserved / paid：不在这里上车，先了结；取消后回 idle', () => {
    for (const status of ['reserved', 'paid'] as const) {
      const flow = new BusRideFlow();
      flow.setLeftover(leftover(status));
      expect(flow.state).toMatchObject({ phase: 'leftover', leftover: { rideId: 'old-1', status } });
      // 没了结之前不能开始新的乘车
      expect(flow.tapStop('bus_magic')).toEqual([]);
      expect(flow.resolveLeftover()).toEqual([{ type: 'cancel', rideId: 'old-1', refund: status === 'paid' }]);
      expect(flow.state.phase).toBe('alighting');
      flow.cancelSettled(true);
      expect(flow.state).toMatchObject({ phase: 'idle', leftover: null });
    }
  });

  it('读到 aboard（上次在车上掉的线）：按目的站下车了结，不扣费', () => {
    const flow = new BusRideFlow();
    flow.setLeftover(leftover('aboard'));
    expect(flow.resolveLeftover()).toEqual([{ type: 'finish', rideId: 'old-1', stopId: 'bus_plaza' }]);
    expect(flow.resolveLeftover()).toEqual([]);
    flow.finishSettled(true);
    expect(flow.state.phase).toBe('idle');
  });

  it('没有进行中的乘车，或流程已在进行：不被打断', () => {
    const flow = new BusRideFlow();
    expect(flow.setLeftover(null)).toEqual([]);
    waitingAt(flow);
    expect(flow.setLeftover(leftover('paid'))).toEqual([]);
    expect(flow.state.phase).toBe('waiting');
  });
});

describe('48 号 §7 / §11.4 — 司机命令被拒绝时的提示语', () => {
  it('门没关 → driver-door-block；车没停稳 → driver-moving；前方不通 → driver-way-blocked', () => {
    expect(busDriverRefusalKey('depart', 'doors are open')).toBe('driver-door-block');
    expect(busDriverRefusalKey('close_door', 'BUS_MOVING')).toBe('driver-moving');
    expect(busDriverRefusalKey('open_door', 'pedestrian in the way')).toBe('driver-way-blocked');
    expect(busDriverRefusalKey('stop_at_station', 'vehicle ahead blocked')).toBe('driver-way-blocked');
  });

  it('车辆模拟的真实代号：门没关 / 前方不通 / 车库口占用 / 错过进站 / 收班 / 没停稳', () => {
    expect(busDriverRefusalKey('depart', 'doors_open')).toBe('driver-door-block');
    expect(busDriverRefusalKey('depart', 'blocked')).toBe('driver-way-blocked');
    expect(busDriverRefusalKey('start', 'gate_busy')).toBe('driver-way-blocked');
    expect(busDriverRefusalKey('depart', 'boarding')).toBe('driver-way-blocked');
    expect(busDriverRefusalKey('stop_at_station', 'too_late')).toBe('driver-late');
    expect(busDriverRefusalKey('start', 'service_closed')).toBe('service-closed');
    expect(busDriverRefusalKey('open_door', 'not_at_stop')).toBe('driver-moving');
    expect(busDriverRefusalKey('start', 'moving')).toBe('driver-moving');
    expect(busDriverRefusalKey('stop_at_station', 'not_driving')).toBe('driver-moving');
    expect(busDriverRefusalKey('close_door', 'doors_closed')).toBe('driver-moving');
    // 代号大小写不敏感
    expect(busDriverRefusalKey('depart', 'DOORS_OPEN')).toBe('driver-door-block');
  });

  it('认不出原因时按命令取默认句：出发 / 启动默认等路空，其余默认「车停稳了才能操作」', () => {
    expect(busDriverRefusalKey('depart')).toBe('driver-way-blocked');
    expect(busDriverRefusalKey('start', '')).toBe('driver-way-blocked');
    expect(busDriverRefusalKey('open_door')).toBe('driver-moving');
    expect(busDriverRefusalKey('close_door', '???')).toBe('driver-moving');
  });
});
