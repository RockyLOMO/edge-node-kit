/**
 * 59 号 U59-02：QueueManager（game-client/src/core/service/serviceRuntime.ts）——五种队列策略的纯状态机。
 *
 * 按方案 §4.2 逐条：等待 / 叫号 / 过号 / 重叫 / 服务 / 完成 / 取消、双柜台、FIFO 排队位、单顾客等待、无队列、预约窗口；
 * 2200ms 叫号 / 35000ms 过号（VISIBLE_TIMING_PRESETS）、暂停 / 恢复 / 隐藏（可见时钟冻结）、时钟跳变不重复叫号也不当场过号；
 * 同一张票只能占一个站位、柜台 / 服务椅同时只有一个人；清场后占用与计时器都回到 0。
 * 全部在 VisibleScopeClock 上注入时间，不等真实时间。
 */
import { describe, expect, it } from 'vitest';
import type { QueueEvent, QueueVenueConfig } from '../../../src/core/service/serviceRuntime';
import { QueueFullError, QueueManager } from '../../../src/core/service/serviceRuntime';
import type { QueueTicket } from '../../../src/core/service/contracts';
import { VISIBLE_TIMING_PRESETS, VisibleScopeClock } from '../../../src/core/service/serviceClocks';

const CALL = VISIBLE_TIMING_PRESETS.BANK_CALL_DELAY_MS; // 2200
const MISS = VISIBLE_TIMING_PRESETS.BANK_MISS_TIMEOUT_MS; // 35000
const BUFFER = VISIBLE_TIMING_PRESETS.BUS_DEPARTURE_BUFFER_MS; // 500

function setup(config: QueueVenueConfig): { queue: QueueManager; clock: VisibleScopeClock; events: QueueEvent[] } {
  const clock = new VisibleScopeClock(true);
  const queue = new QueueManager(clock);
  queue.configureVenue(config);
  const events: QueueEvent[] = [];
  queue.on((event) => events.push(event));
  return { queue, clock, events };
}

const types = (events: QueueEvent[], ticketId?: string): string[] => events.filter((e) => ticketId === undefined || e.ticket.ticketId === ticketId).map((e) => e.type);

/** 银行：双柜台（1 号兑换 / 查询、2 号存取款），取号后 2200ms 叫号、35000ms 过号 */
const BANK: QueueVenueConfig = {
  venueId: 'bank',
  policy: 'ticketed',
  timing: { callDelayMs: CALL, missTimeoutMs: MISS, nextCallDelayMs: 0 },
  serviceStationIds: ['counter_1', 'counter_2'],
};

describe('59 U59-02：ticketed（银行取号：叫号 / 过号 / 重叫 / 双柜台）', () => {
  it('取号 → 2200ms 叫号（带上柜台与过号截止）→ 到柜台开始服务；没去柜台 35000ms 就过号；重叫重新计过号', () => {
    const { queue, clock, events } = setup(BANK);
    const ticket = queue.enqueue({ venueId: 'bank', actorRef: 'player', serviceId: 'deposit', policy: 'ticketed', counterNo: 2, sessionId: 'sess-1' });
    expect(ticket).toMatchObject({ ticketNumber: 1, status: 'waiting', serviceId: 'deposit', actorRef: 'player', sessionId: 'sess-1', counterNo: 2 });
    // 取号后还没叫：不占柜台
    expect(queue.occupancy('bank')).toEqual({});
    expect(types(events)).toEqual(['enqueued']);

    // 差 1ms 还没叫；到 2200ms 叫号：占 2 号柜台，过号截止 = 叫号时刻 + 35000
    clock.advanceVisible(CALL - 1);
    expect(ticket.status).toBe('waiting');
    clock.advanceVisible(1);
    expect(ticket).toMatchObject({ status: 'called', stationRef: 'counter_2', calledAtVisibleMs: CALL, callDeadlineVisibleMs: CALL + MISS });
    expect(queue.occupancy('bank')).toEqual({ counter_2: [ticket.ticketId] });
    expect(types(events)).toEqual(['enqueued', 'called']);

    // 叫号后 35000ms 差 1ms 还没到柜台：仍在叫号；到点过号，柜台空出来
    clock.advanceVisible(MISS - 1);
    expect(ticket.status).toBe('called');
    clock.advanceVisible(1);
    expect(ticket).toMatchObject({ status: 'missed', finishedAtVisibleMs: CALL + MISS });
    expect(ticket).not.toHaveProperty('callDeadlineVisibleMs');
    expect(queue.occupancy('bank')).toEqual({});
    expect(types(events)).toEqual(['enqueued', 'called', 'missed']);

    // 重叫：柜台空着 → 立刻再叫一次，过号截止从重叫时刻重新算
    queue.recall('bank', ticket.ticketId);
    expect(ticket.status).toBe('called');
    expect(ticket.calledAtVisibleMs).toBe(CALL + MISS);
    expect(ticket.callDeadlineVisibleMs).toBe(CALL + MISS + MISS);
    expect(types(events)).toEqual(['enqueued', 'called', 'missed', 'recalled', 'called']);

    // 到柜台：开始服务，过号计时撤掉；再过多久也不会过号
    queue.confirmArrival('bank', ticket.ticketId);
    expect(ticket).toMatchObject({ status: 'serving', stationRef: 'counter_2', servingAtVisibleMs: CALL + MISS });
    expect(ticket).not.toHaveProperty('callDeadlineVisibleMs');
    clock.advanceVisible(MISS * 2);
    expect(ticket.status).toBe('serving');
    expect(types(events)).toEqual(['enqueued', 'called', 'missed', 'recalled', 'called', 'served']);

    // 办完：completed；同一张票从头到尾只占过 2 号柜台这一个站位，办完就把柜台让出来
    expect(ticket.stationRef).toBe('counter_2');
    queue.finishTicket('bank', ticket.ticketId, 'completed');
    expect(ticket.status).toBe('completed');
    expect(ticket).not.toHaveProperty('stationRef');
    expect(queue.occupancy('bank')).toEqual({});
    expect(queue.pendingTimerCount()).toBe(0);
  });

  it('双柜台：存款去 2 号、兑换去 1 号，互不等待；同一柜台同时只有一位，第二张存款号等第一位办完才叫', () => {
    const { queue, clock } = setup(BANK);
    const deposit = queue.enqueue({ venueId: 'bank', actorRef: 'p1', serviceId: 'deposit', policy: 'ticketed', counterNo: 2 });
    const exchange = queue.enqueue({ venueId: 'bank', actorRef: 'p2', serviceId: 'exchange', policy: 'ticketed', counterNo: 1 });
    clock.advanceVisible(CALL);
    expect(deposit).toMatchObject({ status: 'called', stationRef: 'counter_2' });
    expect(exchange).toMatchObject({ status: 'called', stationRef: 'counter_1' });
    expect(queue.occupancy('bank')).toEqual({ counter_2: [deposit.ticketId], counter_1: [exchange.ticketId] });

    // 第二张存款号：2 号柜台有人，等
    const secondDeposit = queue.enqueue({ venueId: 'bank', actorRef: 'p3', serviceId: 'deposit', policy: 'ticketed', counterNo: 2 });
    clock.advanceVisible(CALL);
    expect(secondDeposit.status).toBe('waiting');
    expect(queue.occupancy('bank')).toEqual({ counter_2: [deposit.ticketId], counter_1: [exchange.ticketId] });
    // 没叫号就直奔柜台：柜台有人，拒绝
    expect(() => queue.confirmArrival('bank', secondDeposit.ticketId)).toThrow(/busy/);
    // 1 号柜台办完不影响 2 号柜台的等候者；2 号柜台办完，第二张存款号立刻被叫（nextCallDelayMs = 0）
    queue.confirmArrival('bank', exchange.ticketId);
    queue.finishTicket('bank', exchange.ticketId, 'completed');
    expect(secondDeposit.status).toBe('waiting');
    queue.confirmArrival('bank', deposit.ticketId);
    queue.finishTicket('bank', deposit.ticketId, 'completed');
    expect(secondDeposit).toMatchObject({ status: 'called', stationRef: 'counter_2' });
    // 叫号挑柜台：只叫 1 号柜台的票返回 undefined（没有），有则返回那张
    expect(queue.callNext('bank', { counterNo: 1 })).toBeUndefined();
    queue.confirmArrival('bank', secondDeposit.ticketId);
    queue.finishTicket('bank', secondDeposit.ticketId, 'cancelled');
    expect(queue.occupancy('bank')).toEqual({});
    expect(queue.pendingTimerCount()).toBe(0);
  });

  it('过号重叫时柜台已被下一张票占了：回到队首等候，柜台一空就优先叫它（排在其它等候者前面）', () => {
    const { queue, clock } = setup(BANK);
    const first = queue.enqueue({ venueId: 'bank', actorRef: 'p1', serviceId: 'deposit', policy: 'ticketed', counterNo: 2 });
    const second = queue.enqueue({ venueId: 'bank', actorRef: 'p2', serviceId: 'deposit', policy: 'ticketed', counterNo: 2 });
    clock.advanceVisible(CALL);
    clock.advanceVisible(MISS);
    expect(first.status).toBe('missed');
    // 第一张过号后第二张立刻被叫、到柜台办着
    expect(second).toMatchObject({ status: 'called', stationRef: 'counter_2' });
    queue.confirmArrival('bank', second.ticketId);
    const third = queue.enqueue({ venueId: 'bank', actorRef: 'p3', serviceId: 'deposit', policy: 'ticketed', counterNo: 2 });
    // 重叫第一张：柜台有人 → 回到队首等候（不是 called）
    queue.recall('bank', first.ticketId);
    expect(first.status).toBe('waiting');
    expect(queue.occupancy('bank')).toEqual({ counter_2: [second.ticketId] });
    // 第二张办完：第一张（重叫优先）先于第三张被叫
    queue.finishTicket('bank', second.ticketId, 'completed');
    expect(first).toMatchObject({ status: 'called', stationRef: 'counter_2' });
    expect(third.status).toBe('waiting');
    expect(() => queue.recall('bank', third.ticketId)).toThrow(/Only missed tickets can be recalled/);
  });
});

describe('59 U59-02：暂停 / 恢复 / 隐藏与时钟跳变（可见时钟冻结，不重复叫号）', () => {
  it('锁屏期间完全冻结：恢复后恰好叫一次；再次隐藏跨过过号截止也不过号，恢复后再计', () => {
    const { queue, clock, events } = setup(BANK);
    const ticket = queue.enqueue({ venueId: 'bank', actorRef: 'p', serviceId: 'exchange', policy: 'ticketed', counterNo: 1 });
    clock.advanceVisible(1000);
    clock.setVisible(false);
    clock.advanceVisible(60_000);
    expect(clock.elapsedMs()).toBe(1000);
    expect(ticket.status).toBe('waiting');
    clock.setVisible(true);
    clock.advanceVisible(CALL - 1000 + 10_000);
    // 一步跨过 2200：只叫一次
    expect(ticket.status).toBe('called');
    expect(types(events, ticket.ticketId)).toEqual(['enqueued', 'called']);
    clock.setVisible(false);
    clock.advanceVisible(MISS * 3);
    expect(ticket.status).toBe('called');
    clock.setVisible(true);
    clock.advanceVisible(MISS);
    expect(ticket.status).toBe('missed');
    expect(queue.pendingTimerCount()).toBe(0);
  });

  it('时钟跳变：一步跳 60 秒（既过叫号也过过号时刻）只叫号、不当场过号——过号窗口从叫号那一刻重新开始', () => {
    const { queue, clock } = setup(BANK);
    const ticket = queue.enqueue({ venueId: 'bank', actorRef: 'p', serviceId: 'exchange', policy: 'ticketed', counterNo: 1 });
    clock.advanceVisible(60_000);
    expect(ticket).toMatchObject({ status: 'called', calledAtVisibleMs: 60_000, callDeadlineVisibleMs: 60_000 + MISS });
    clock.advanceVisible(MISS - 1);
    expect(ticket.status).toBe('called');
    clock.advanceVisible(1);
    expect(ticket.status).toBe('missed');
  });
});

describe('59 U59-02：single_customer（超市采购 / 收银、美容院打工：一次一位，后来的等而不是报错）', () => {
  const SALON: QueueVenueConfig = { venueId: 'hair_salon', policy: 'single_customer', serviceStationIds: ['seat_style'] };

  it('第二位入队是 waiting（不抛错）；前一位办完后一位被叫；没叫号直奔有人的大厅座位被拒', () => {
    const { queue, events } = setup(SALON);
    const first = queue.enqueue({ venueId: 'hair_salon', actorRef: 'npc_claire', serviceId: 'hair_stylist', policy: 'single_customer' });
    // 没有叫号延迟：立刻叫号占造型椅
    expect(first).toMatchObject({ status: 'called', stationRef: 'seat_style' });
    const second = queue.enqueue({ venueId: 'hair_salon', actorRef: 'npc_lily', serviceId: 'hair_stylist', policy: 'single_customer' });
    expect(second).toMatchObject({ status: 'waiting', ticketNumber: 2 });
    expect(second).not.toHaveProperty('stationRef');
    expect(() => queue.confirmArrival('hair_salon', second.ticketId)).toThrow(/busy/);
    expect(queue.occupancy('hair_salon')).toEqual({ seat_style: [first.ticketId] });

    // 前一位完成：后一位立刻被叫（nextCallDelayMs = 0）
    queue.confirmArrival('hair_salon', first.ticketId);
    queue.finishTicket('hair_salon', first.ticketId, 'completed');
    expect(second).toMatchObject({ status: 'called', stationRef: 'seat_style' });
    expect(types(events, second.ticketId)).toEqual(['enqueued', 'called']);
    // 取消等候中的票也可以
    const third = queue.enqueue({ venueId: 'hair_salon', actorRef: 'npc_mia', serviceId: 'hair_stylist', policy: 'single_customer' });
    queue.cancelTicket('hair_salon', third.ticketId);
    expect(third.status).toBe('cancelled');
    expect(() => queue.finishTicket('hair_salon', third.ticketId, 'completed')).toThrow(/already cancelled/);
  });
});

describe('59 U59-02：physical_fifo（公交售票：按排队位走，队首到位才接待，500ms 离场缓冲）', () => {
  const BUS: QueueVenueConfig = {
    venueId: 'bus_company',
    policy: 'physical_fifo',
    timing: { callDelayMs: 0, missTimeoutMs: 0, nextCallDelayMs: BUFFER },
    queueSpotIds: ['queue_1', 'queue_2', 'queue_3'],
    serviceStationIds: ['ticket_counter'],
  };

  it('三张排队位各站一人，满了再入队抛 QueueFullError；队首走到位才被叫；后面的依次前移（moved）', () => {
    const { queue, clock, events } = setup(BUS);
    const v1 = queue.enqueue({ venueId: 'bus_company', actorRef: 'visitor_1', serviceId: 'purchase_bus_pass', policy: 'physical_fifo' });
    const v2 = queue.enqueue({ venueId: 'bus_company', actorRef: 'visitor_2', serviceId: 'purchase_bus_pass', policy: 'physical_fifo' });
    const v3 = queue.enqueue({ venueId: 'bus_company', actorRef: 'visitor_3', serviceId: 'purchase_bus_pass', policy: 'physical_fifo' });
    expect([v1, v2, v3].map((t) => [t.spotIndex, t.stationRef])).toEqual([
      [0, 'queue_1'],
      [1, 'queue_2'],
      [2, 'queue_3'],
    ]);
    expect(queue.occupancy('bus_company')).toEqual({ queue_1: [v1.ticketId], queue_2: [v2.ticketId], queue_3: [v3.ticketId] });
    expect(() => queue.enqueue({ venueId: 'bus_company', actorRef: 'visitor_4', serviceId: 'purchase_bus_pass', policy: 'physical_fifo' })).toThrow(QueueFullError);

    // 第二位先到位也不接待（不是队首）；队首到位立刻被叫到柜台
    queue.markArrived('bus_company', v2.ticketId);
    expect(v2.status).toBe('waiting');
    queue.markArrived('bus_company', v1.ticketId);
    expect(v1).toMatchObject({ status: 'called', stationRef: 'ticket_counter' });
    expect(v1.spotIndex).toBe(0);
    // 叫号时离开排队位：同一时刻只占柜台一个站位
    expect(queue.occupancy('bus_company')).toEqual({ ticket_counter: [v1.ticketId], queue_2: [v2.ticketId], queue_3: [v3.ticketId] });
    expect(types(events, v1.ticketId)).toEqual(['enqueued', 'called']);

    // 队首办完离场：后面的人各前移一位，但 500ms 离场缓冲内不叫下一位
    queue.confirmArrival('bus_company', v1.ticketId);
    queue.finishTicket('bus_company', v1.ticketId, 'completed');
    expect([v2.spotIndex, v2.stationRef, v3.spotIndex, v3.stationRef]).toEqual([0, 'queue_1', 1, 'queue_2']);
    expect(types(events, v2.ticketId)).toEqual(['enqueued', 'moved']);
    expect(types(events, v3.ticketId)).toEqual(['enqueued', 'moved']);
    clock.advanceVisible(BUFFER - 1);
    expect(v2.status).toBe('waiting');
    clock.advanceVisible(1);
    expect(v2).toMatchObject({ status: 'called', stationRef: 'ticket_counter' });
    // 第三位还没走到新位：队首（v2）办完后，v3 没到位不会被叫
    queue.confirmArrival('bus_company', v2.ticketId);
    queue.finishTicket('bus_company', v2.ticketId, 'completed');
    clock.advanceVisible(BUFFER * 2);
    expect(v3.status).toBe('waiting');
    queue.markArrived('bus_company', v3.ticketId);
    expect(v3).toMatchObject({ status: 'called', stationRef: 'ticket_counter' });
    queue.confirmArrival('bus_company', v3.ticketId);
    queue.finishTicket('bus_company', v3.ticketId, 'completed');
    expect(queue.occupancy('bus_company')).toEqual({});
    expect(queue.pendingTimerCount()).toBe(0);
    // 队列满了那次入队没有消耗序号：之后来的仍是 4 号
    expect(queue.enqueue({ venueId: 'bus_company', actorRef: 'visitor_4', serviceId: 'purchase_bus_pass', policy: 'physical_fifo' }).ticketNumber).toBe(4);
  });

  it('离场缓冲也走可见时钟：锁屏期间不叫下一位，恢复后补上；等待中的访客取消后腾出排队位', () => {
    const { queue, clock } = setup(BUS);
    const v1 = queue.enqueue({ venueId: 'bus_company', actorRef: 'visitor_1', serviceId: 'purchase_bus_pass', policy: 'physical_fifo' });
    const v2 = queue.enqueue({ venueId: 'bus_company', actorRef: 'visitor_2', serviceId: 'purchase_bus_pass', policy: 'physical_fifo' });
    queue.markArrived('bus_company', v1.ticketId);
    queue.markArrived('bus_company', v2.ticketId);
    queue.confirmArrival('bus_company', v1.ticketId);
    queue.finishTicket('bus_company', v1.ticketId, 'completed');
    clock.setVisible(false);
    clock.advanceVisible(5000);
    expect(v2.status).toBe('waiting');
    clock.setVisible(true);
    clock.advanceVisible(BUFFER);
    expect(v2.status).toBe('called');
    // 非物理队列不能 markArrived
    const { queue: bankQueue } = setup(BANK);
    const bankTicket = bankQueue.enqueue({ venueId: 'bank', actorRef: 'p', serviceId: 'exchange', policy: 'ticketed', counterNo: 1 });
    expect(() => bankQueue.markArrived('bank', bankTicket.ticketId)).toThrow(/no walking arrival/);
  });
});

describe('59 U59-02：none（补货 / 公交驾驶：不排队，直接在工位上）与 appointment（仅测试夹具的预约窗口）', () => {
  it('none：入队即在工位上 serving，不约任何计时；不需要走位', () => {
    const { queue } = setup({ venueId: 'supermarket', policy: 'none', serviceStationIds: ['warehouse_rack'] });
    const ticket = queue.enqueue({ venueId: 'supermarket', actorRef: 'player', serviceId: 'stock_clerk', policy: 'none' });
    expect(ticket).toMatchObject({ status: 'serving', stationRef: 'warehouse_rack', servingAtVisibleMs: 0 });
    expect(queue.pendingTimerCount()).toBe(0);
    expect(queue.callNext('supermarket')).toBeUndefined();
  });

  it('appointment：窗口开始才叫；窗口关了还没开始服务就过期；窗口关了才来直接过期', () => {
    const { queue, clock, events } = setup({ venueId: 'clinic_demo', policy: 'appointment', serviceStationIds: ['clinic_exam_chair'] });
    const early = queue.enqueue({ venueId: 'clinic_demo', actorRef: 'p1', serviceId: 'clinic_checkup', policy: 'appointment', window: { startVisibleMs: 1000, endVisibleMs: 5000 } });
    expect(early.status).toBe('waiting');
    clock.advanceVisible(999);
    expect(early.status).toBe('waiting');
    clock.advanceVisible(1);
    expect(early).toMatchObject({ status: 'called', stationRef: 'clinic_exam_chair' });
    // 窗口内到柜台：开始服务，窗口关了也继续
    queue.confirmArrival('clinic_demo', early.ticketId);
    clock.advanceVisible(10_000);
    expect(early.status).toBe('serving');
    queue.finishTicket('clinic_demo', early.ticketId, 'completed');

    // 叫了没到：窗口关了就过期，工位让出
    const noShow = queue.enqueue({ venueId: 'clinic_demo', actorRef: 'p2', serviceId: 'clinic_vaccination', policy: 'appointment', window: { startVisibleMs: 11_000, endVisibleMs: 12_000 } });
    expect(noShow.status).toBe('called');
    clock.advanceVisible(1000);
    expect(noShow.status).toBe('expired');
    expect(queue.occupancy('clinic_demo')).toEqual({});

    // 窗口已过才来：直接过期
    const late = queue.enqueue({ venueId: 'clinic_demo', actorRef: 'p3', serviceId: 'clinic_vaccination', policy: 'appointment', window: { startVisibleMs: 0, endVisibleMs: 5000 } });
    expect(late.status).toBe('expired');
    expect(types(events, late.ticketId)).toEqual(['enqueued', 'expired']);
    expect(queue.pendingTimerCount()).toBe(0);
    // 没有 window 的预约票是配置错误
    expect(() => queue.enqueue({ venueId: 'clinic_demo', actorRef: 'p4', serviceId: 'clinic_vaccination', policy: 'appointment' })).toThrow(/needs a time window/);
  });
});

describe('59 U59-02：站位占用与清场', () => {
  it('同一张票最多一个站位；每个柜台 / 座位同时只有一个人；清场后占用与计时器回到 0，事件不再发', () => {
    const { queue, events } = setup(BANK);
    const a = queue.enqueue({ venueId: 'bank', actorRef: 'p1', serviceId: 'deposit', policy: 'ticketed', counterNo: 2 });
    const b = queue.enqueue({ venueId: 'bank', actorRef: 'p2', serviceId: 'exchange', policy: 'ticketed', counterNo: 1 });
    const c = queue.enqueue({ venueId: 'bank', actorRef: 'p3', serviceId: 'withdraw', policy: 'ticketed', counterNo: 2 });
    queue.callNext('bank');
    queue.callNext('bank');
    // 叫到的两位各占一个柜台（各一人），等候的那位不占任何工位
    expect(queue.occupancy('bank')).toEqual({ counter_2: [a.ticketId], counter_1: [b.ticketId] });
    expect(c).not.toHaveProperty('stationRef');
    for (const tickets of Object.values(queue.occupancy('bank'))) expect(tickets).toHaveLength(1);
    const cleared = queue.clearVenue('bank');
    expect(cleared.map((t) => t.ticketId).sort()).toEqual([a, b, c].map((t) => t.ticketId).sort());
    expect([a.status, b.status, c.status]).toEqual(['cancelled', 'cancelled', 'cancelled']);
    expect(queue.occupancy('bank')).toEqual({});
    expect(queue.pendingTimerCount()).toBe(0);
    const before = events.length;
    queue.clearVenue('bank');
    expect(events.length).toBe(before);
    // 不认识的票 / 已结束的票
    expect(() => queue.confirmArrival('bank', 'bank-q-999')).toThrow(/not found/);
    expect(() => queue.confirmArrival('bank', a.ticketId)).toThrow(/already cancelled/);
    const tickets: readonly QueueTicket[] = queue.listTickets('bank');
    expect(tickets).toHaveLength(3);
  });
});
