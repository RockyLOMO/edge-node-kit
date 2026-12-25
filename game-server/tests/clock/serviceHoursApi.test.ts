import { describe, expect, it } from 'vitest';
import { BUS_CLERK_TASKS, BUS_CLERK_TASK_TTL_MS } from '../../../shared/bus_company/bus.ts';
import type { ActiveTaskProjection } from '../../../shared/service/service-contracts.ts';
import { BUS_DRIVER_SHIFT_CUTOFF, canStartCommand, isShopOpenAtInstant, isVenueOpen } from '../../../shared/clock/worldSchedule.ts';
import { activeServiceWorkProjection } from '../../src/hair_salon/beauty.ts';
import { activeBusRideProjection, busWorkTaskRule, openBusWorkProjection } from '../../src/bus_company/bus.ts';
import { canAcceptNewVenueTask, isTaskExpiredByWallClock, projectActiveTask, shopVisitTimesOf } from '../../src/service/serviceLifecycle.ts';
import {
  setup,
  detailOf,
  expectOk,
  column,
  exchange,
  deposit,
  buyPass,
  issueWork,
  issueClerk,
  issueDriver,
  completeClerkNo,
  releaseTask,
  reserve,
  payCash,
  rideIdOf,
  taskIdOf,
  beautyTaskOf,
  issueBeauty,
  advanceBeauty,
  type VisitMapId,
  type World,
} from '../service/serviceLifecycleFixture.ts';
import { local, legacyVisitStillValid, legacyAllows } from './serviceClockFixture.ts';

describe('59 生命周期：服务端时钟过期', () => {
  it('59 生命周期: 到点即过期（边界前后 1ms）；各表在真实接口上的放行 / 拒绝与之对得上', async () => {
    // ── 纯函数 ──
    expect(isTaskExpiredByWallClock(1000, 999)).toBe(false);
    expect(isTaskExpiredByWallClock(1000, 1000)).toBe(true);
    expect(isTaskExpiredByWallClock(1000, 1001)).toBe(true);
    expect(isTaskExpiredByWallClock(new Date(1000).toISOString(), 999)).toBe(false);
    expect(isTaskExpiredByWallClock(new Date(1000).toISOString(), 1000)).toBe(true);
    expect(isTaskExpiredByWallClock(null, 5000)).toBe(false);
    expect(isTaskExpiredByWallClock(undefined, 5000)).toBe(false);
    expect(isTaskExpiredByWallClock('not a date', 5000)).toBe(false);
    expect(isTaskExpiredByWallClock(1000, Number.NaN)).toBe(false);
    const input = { taskId: 't', venueId: 'bus_company', serviceId: 'clerk', rawStatus: 'issued', issuedAtMs: 0, expiresAtMs: 1000 } as const;
    expect(projectActiveTask('bus_work_tasks', input, 999)?.stage).toBe('issued');
    expect(projectActiveTask('bus_work_tasks', input, 1000)).toBeNull();
    // 没有截止时刻的记录只看状态；ISO 字符串截止时刻换算成毫秒
    expect(projectActiveTask('shop_operations', { ...input, venueId: 'bank', rawStatus: 'started', expiresAtMs: undefined }, 10 ** 12)).toMatchObject({ stage: 'active', issuedAtMs: 0 });
    expect(projectActiveTask('shop_operations', { ...input, venueId: 'bank', rawStatus: 'started', expiresAtMs: undefined }, 10 ** 12)).not.toHaveProperty('expiresAtMs');
    expect(projectActiveTask('bus_work_tasks', { ...input, expiresAtMs: new Date(5000).toISOString() }, 4999)?.expiresAtMs).toBe(5000);
    expect(projectActiveTask('bus_work_tasks', { ...input, expiresAtMs: new Date(5000).toISOString() }, 5000)).toBeNull();
    expect(projectActiveTask('bus_work_tasks', { ...input, completedStepIds: ['a'], stationId: 'cash_register', serverRevision: 3 }, 999)).toMatchObject({
      completedStepIds: ['a'],
      stationId: 'cash_register',
      serverRevision: 3,
    });

    // ── 公交售票任务（15 分钟）：差 1ms 还能交回领工资，到点就不能 ──
    const w = await setup(); // 10:00
    const userId = w.userId();
    expect(BUS_CLERK_TASK_TTL_MS).toBe(15 * 60_000);
    const first = taskIdOf(await w.command(issueClerk()));
    w.setClock(local(10, 14, 59, 999));
    expect(openBusWorkProjection(w.db, userId, 'c1', w.now())?.stage).toBe('issued');
    const paid = await w.command(completeClerkNo(0, first));
    expectOk(paid, '过期前 1ms 交回售票任务');
    expect(detailOf(paid).creditedAmount).toBe(BUS_CLERK_TASKS[0].wage);

    w.setClock(local(10, 20));
    const second = taskIdOf(await w.command(issueClerk()));
    w.setClock(local(10, 35)); // 正好是 second 的截止时刻
    expect(openBusWorkProjection(w.db, userId, 'c1', w.now())).toBeNull();
    // 表里的状态还没被改（到下一次接单才顺手作废），投影按服务端时钟判过期
    expect(column(w.db, 'SELECT status FROM bus_work_tasks WHERE task_id = ?', second)).toBe('issued');
    const late = await w.command(completeClerkNo(1, second));
    expect(late.status).toBe(409);
    expect(late.details).toMatchObject({ reason: 'TASK_EXPIRED' });

    // ── 美容院工单（默认 20 分钟）：到点就超时，读的时候顺手标成 expired ──
    w.setClock(local(11, 0));
    const beauty = beautyTaskOf(await w.command(issueBeauty('hair_stylist', ['svc:hair_curly', 'svc:hairc_pink'])));
    w.setClock(local(11, 19, 59, 999));
    expect(activeServiceWorkProjection(w.db, userId, 'c1', w.now())?.stage).toBe('issued');
    w.setClock(local(11, 20));
    expect(activeServiceWorkProjection(w.db, userId, 'c1', w.now())).toBeNull();
    expect(column(w.db, 'SELECT status FROM service_work_tasks WHERE task_id = ?', beauty.taskId)).toBe('expired');
    expect((await w.command(advanceBeauty(beauty, 0))).status).toBe(409);

    // ── 超市工单（2 小时）：表里状态一直是 active，过没过期只能看服务端时钟 ──
    w.setClock(local(12, 0));
    const market = String(detailOf(await w.command(issueWork())).taskId);
    const marketInput = (nowMs: number): ActiveTaskProjection | null => {
      const row = w.db.raw.prepare('SELECT status, created_at, expires_at, job_kind FROM market_work_tasks WHERE task_id = ?').get(market) as {
        status: string;
        created_at: string;
        expires_at: string;
        job_kind: string;
      };
      return projectActiveTask(
        'market_work_tasks',
        { taskId: market, venueId: 'supermarket', serviceId: row.job_kind, rawStatus: row.status, issuedAtMs: Date.parse(row.created_at), expiresAtMs: row.expires_at },
        nowMs,
      );
    };
    w.setClock(local(13, 59, 59, 999));
    expect(marketInput(w.now())?.stage).toBe('active');
    w.setClock(local(14, 0));
    expect(marketInput(w.now())).toBeNull();
    expect(column(w.db, 'SELECT status FROM market_work_tasks WHERE task_id = ?', market)).toBe('active');

    // ── 乘车预约（30 秒）：过了预约时限按「没有」处理，付款被拒 ──
    w.setClock(local(14, 5));
    const rideId = rideIdOf(await w.command(reserve()));
    w.setClock(local(14, 5, 29, 999));
    expect(activeBusRideProjection(w.db, userId, 'c1', w.now())?.stage).toBe('issued');
    w.setClock(local(14, 5, 30));
    expect(activeBusRideProjection(w.db, userId, 'c1', w.now())).toBeNull();
    const latePay = await w.command(payCash(rideId));
    expect(latePay.status).toBe(409);
    expect(latePay.details).toMatchObject({ reason: 'RESERVATION_EXPIRED' });
  });
});

describe('59 生命周期：营业时间与班次截止（单一来源）', () => {
  it('59 生命周期: 真实接口——四家店开门 / 打烊那一刻前后 1ms 的放行与拒绝；司机 21:45 起接不了、售票照常', async () => {
    const probes: Array<[VisitMapId, [number, number], [number, number], () => Record<string, unknown>]> = [
      ['supermarket', [8, 0], [21, 0], () => issueWork()],
      ['bank', [9, 0], [19, 0], exchange],
      ['hair_salon', [8, 0], [21, 0], () => issueBeauty('wash_assistant', ['wash_bubble'])],
      ['bus_company', [7, 0], [22, 0], buyPass],
    ];
    for (const [mapId, open, close, command] of probes) {
      const w = await setup({ hour: open[0], minute: open[1] });
      w.setClock(local(open[0], open[1], 0, -1));
      expect(isVenueOpen(mapId, w.now()), `${mapId} 开门前 1ms`).toBe(false);
      expect((await w.command(command())).code, `${mapId} 开门前 1ms`).toBe('SHOP_CLOSED');
      w.setClock(local(open[0], open[1]));
      expect(isVenueOpen(mapId, w.now()), `${mapId} 开门`).toBe(true);
      expectOk(await w.command(command()), `${mapId} 开门那一刻`);
      w.setClock(local(close[0], close[1], 0, -1));
      expect(isVenueOpen(mapId, w.now()), `${mapId} 打烊前 1ms`).toBe(true);
      expectOk(await w.command(command()), `${mapId} 打烊前 1ms`);
      w.setClock(local(close[0], close[1]));
      expect(isVenueOpen(mapId, w.now()), `${mapId} 打烊`).toBe(false);
      expect((await w.command(command())).code, `${mapId} 打烊那一刻`).toBe('SHOP_CLOSED');
    }

    // 公交司机末班接单截止：21:44:59.999 能接，21:45:00.000 起不能再新接；售票不受它限制
    const w = await setup({ hour: 21, minute: 44, sec: 59, ms: 999 });
    await w.addCharacter('c2');
    expect(canAcceptNewVenueTask('bus_company', w.now(), { roleId: 'driver' })).toEqual({ allowed: true });
    const last = await w.command(issueDriver('bus_1'));
    expectOk(last, '21:44:59.999 接司机任务');
    expect(detailOf(last).task).toMatchObject({ taskKey: 'D01', routeId: 'bus_1' });
    w.setClock(local(21, 45));
    expect(canAcceptNewVenueTask('bus_company', w.now(), { roleId: 'driver' })).toEqual({ allowed: false, reason: 'shift_cutoff' });
    const tooLate = await w.command(issueDriver('bus_2'), null, 'c2');
    expect(tooLate.status).toBe(409);
    expect(tooLate.details).toMatchObject({ reason: 'LAST_DRIVER_TASK_PASSED', lastMinute: BUS_DRIVER_SHIFT_CUTOFF });
    expect(canAcceptNewVenueTask('bus_company', w.now(), { roleId: 'clerk' })).toEqual({ allowed: true });
    expectOk(await w.command(issueClerk(), null, 'c2'), '21:45 之后售票任务照常能接');
  });
});

describe('59 生命周期：issue_service_work / issue_bus_work_task 走公共准入（打烊宽限凭真实来访记录）', () => {
  it('59 生命周期: 打烊后仍在宽限内、且打烊前已进店——美容院工单与公交售票任务照常能接；宽限过后 SHOP_CLOSED；没有来访就没有宽限', async () => {
    // 美容院 21:00 打烊：20:59 进店，21:01:59.999 在宽限内接工单
    const salon = await setup({ hour: 20, minute: 59 });
    expect((await salon.visit('hair_salon', 'enter')).body).toMatchObject({ open: true, visitValid: true, operation: null });
    expect(shopVisitTimesOf(salon.db, salon.userId(), 'c1', 'hair_salon')).toEqual({ enteredAtMs: local(20, 59), lastActiveAtMs: local(20, 59) });
    salon.setClock(local(21, 1, 59, 999));
    const inGrace = await salon.command(issueBeauty('wash_assistant', ['wash_bubble']));
    expectOk(inGrace, '打烊宽限内接美容院工单');
    expect(beautyTaskOf(inGrace).status).toBe('issued');
    // 宽限已过：新开一张被拒（此时手上那张已结清）
    expectOk(await salon.command({ kind: 'cancel_service_work', taskId: beautyTaskOf(inGrace).taskId }), '取消');
    salon.setClock(local(21, 3));
    expect((await salon.command(issueBeauty('wash_assistant', ['wash_bubble'], 'lily'))).code).toBe('SHOP_CLOSED');
    // 从没进过店（没有来访记录）的角色：打烊即拒
    await salon.addCharacter('c2');
    salon.setClock(local(21, 1));
    expect(shopVisitTimesOf(salon.db, salon.userId('c2'), 'c2', 'hair_salon')).toBeNull();
    expect((await salon.command(issueBeauty('wash_assistant', ['wash_bubble']), null, 'c2')).code).toBe('SHOP_CLOSED');

    // 公交 22:00 打烊：21:59 进店，22:01 空手接司机被 21:45 的班次截止拦（宽限不越过截止），接售票任务照常；
    // 手上拿着售票任务再接司机仍是截止优先（公共层先查班次截止，再交单店规则判互斥）；宽限过后新开被拒
    const bus = await setup({ hour: 21, minute: 59 });
    expect((await bus.visit('bus_company', 'enter')).body).toMatchObject({ open: true, visitValid: true });
    bus.setClock(local(22, 1));
    const driver = await bus.command(issueDriver('bus_1'));
    expect(driver.status).toBe(409);
    expect(driver.details).toMatchObject({ reason: 'LAST_DRIVER_TASK_PASSED', lastMinute: BUS_DRIVER_SHIFT_CUTOFF });
    expectOk(await bus.command(issueClerk()), '打烊宽限内接售票任务');
    expect((await bus.command(issueDriver('bus_1'))).details).toMatchObject({ reason: 'LAST_DRIVER_TASK_PASSED' });
    bus.setClock(local(22, 3));
    const late = await bus.command(issueClerk());
    expect(late.status).toBe(409);
    expect(late.code).toBe('SHOP_CLOSED');
    // 没有来访记录的角色（c2 从没进过公交公司）：打烊后连宽限都没有
    await bus.addCharacter('c2');
    bus.setClock(local(22, 1));
    expect((await bus.command(issueClerk(), null, 'c2')).code).toBe('SHOP_CLOSED');
  });

  it('59 生命周期: 公交单店准入规则——司机与售票员互斥、售票每班最多 3 单；真实接口上手上有另一工种的任务就是 TASK_ACTIVE', async () => {
    const shiftKey = '2026-12-09#am';
    let taken = 0;
    const clerkRule = busWorkTaskRule({ job: 'clerk', shiftKey, clerkTasksTakenThisShift: () => taken });
    const driverRule = busWorkTaskRule({ job: 'driver', shiftKey, clerkTasksTakenThisShift: () => taken });
    const ctxAt = (activeTaskCount: number) => ({ venueId: 'bus_company' as const, serverNowMs: local(10, 0), activeTaskCount });
    // 空手 + 本班没满：不额外限制
    expect(clerkRule(ctxAt(0))).toBeNull();
    expect(driverRule(ctxAt(0))).toBeNull();
    // 手上有一张（另一工种）：互斥
    expect(clerkRule(ctxAt(1))).toEqual({ allowed: false, reason: 'TASK_ACTIVE' });
    expect(driverRule(ctxAt(1))).toEqual({ allowed: false, reason: 'TASK_ACTIVE' });
    // 售票：本班 3 单满了（第 3 单还能接，第 4 单不行）；司机不看每班上限
    taken = 2;
    expect(clerkRule(ctxAt(0))).toBeNull();
    taken = 3;
    expect(clerkRule(ctxAt(0))).toEqual({ allowed: false, reason: 'SHIFT_FULL' });
    expect(driverRule(ctxAt(0))).toBeNull();
    taken = 99;
    expect(driverRule(ctxAt(0))).toBeNull();
    // 互斥优先于每班上限
    expect(clerkRule(ctxAt(1))).toEqual({ allowed: false, reason: 'TASK_ACTIVE' });

    // 真实接口：规则经 canAcceptNewVenueTask 生效——手上是司机任务时接售票 → TASK_ACTIVE（售票规则给出，带手上的任务号与工种）
    const w = await setup(); // 10:00
    const held = taskIdOf(await w.command(issueDriver('bus_1')));
    const refused = await w.command(issueClerk());
    expect(refused.status).toBe(409);
    expect(refused.details).toMatchObject({ reason: 'TASK_ACTIVE', taskId: held, job: 'driver' });
    // 手上是售票任务时接司机：同理
    expectOk(await w.command(releaseTask(held)), '放回司机任务');
    const clerk = taskIdOf(await w.command(issueClerk()));
    expect((await w.command(issueDriver('bus_1'))).details).toMatchObject({ reason: 'TASK_ACTIVE', taskId: clerk, job: 'clerk' });
  });
});

describe('59 生命周期：canStartCommand 与打烊校验', () => {
  it('59 生命周期: 真实接口上逐个边界一致——宽限截止于打烊后 120000 ms，120001 ms 起 SHOP_CLOSED、来访失效同样拒绝、已开始的业务打烊后仍能办完', async () => {
    // 把服务端自己记下的来访时刻原样喂给纯函数，和真实接口的结论逐个比对
    const probe = async (w: World, mapId: VisitMapId, kind: string, command: Record<string, unknown>, startedInProgress = false, operationId: string | null = null) => {
      const decision = canStartCommand({ kind, nowMs: w.now(), visit: w.visitRow(mapId), startedInProgress });
      const out = await w.command(command, operationId);
      expect(decision.allowed, `${kind} @ ${new Date(w.now()).toISOString()}`).toBe(out.status === 200);
      return { decision, out };
    };

    // 超市 21:00 打烊：打烊前 10 分钟进店。纯新业务用不花钱的「接超市工单」来探
    const w = await setup({ hour: 20, minute: 50 });
    const probeNew = () => probe(w, 'supermarket', 'issue_market_work_task', issueWork());
    expect((await w.visit('supermarket', 'enter')).body).toMatchObject({ open: true, visitValid: true, operation: null });
    expect(w.visitRow('supermarket')).toEqual({ enteredAtMs: local(20, 50), lastActiveAtMs: local(20, 50) });

    w.setClock(local(21, 1, 59, 999));
    expect((await probeNew()).decision.reason).toBe('close_grace');
    // 办成功一次会刷新来访的活动时刻
    expect(w.visitRow('supermarket')).toEqual({ enteredAtMs: local(20, 50), lastActiveAtMs: local(21, 1, 59, 999) });

    w.setClock(local(21, 2));
    expect((await probeNew()).decision.reason).toBe('close_grace');
    // 刚超出 120000 ms 即拒绝，不再向下取整到分钟。
    w.setClock(local(21, 2, 0, 1));
    const over = await probeNew();
    expect(over.decision.reason).toBe('shop_closed');
    expect(over.out.code).toBe('SHOP_CLOSED');
    w.setClock(local(21, 10)); // 来访还有效，但宽限早过了
    const late = await probeNew();
    expect(late.decision.reason).toBe('shop_closed');
    expect(late.out.code).toBe('SHOP_CLOSED');
    // 被拒的命令不刷新来访时刻
    expect(w.visitRow('supermarket')?.lastActiveAtMs).toBe(local(21, 2));

    // 已开始的业务：营业时间里取了存款号，打烊后两个半小时凭它仍能办完；不带号的新业务照样被拒
    const started = await setup({ hour: 18, minute: 50 });
    await started.visit('bank', 'enter');
    started.setClock(local(18, 59));
    expect((await started.visit('bank', 'start', { operationId: 'op_d1', kind: 'bank_business', business: 'deposit' })).body).toMatchObject({
      open: true,
      visitValid: true,
      operation: { operationId: 'op_d1', business: 'deposit', status: 'started' },
    });
    started.setClock(local(21, 30));
    const done = await probe(started, 'bank', 'bank_deposit', deposit(), true, 'op_d1');
    expect(done.decision.reason).toBe('started');
    expectOk(done.out, '打烊后凭存款号办完存款');
    expect(canStartCommand({ kind: 'bank_exchange', nowMs: started.now(), visit: started.visitRow('bank'), startedInProgress: false }).allowed).toBe(false);
    expect((await started.command(exchange())).code).toBe('SHOP_CLOSED');
    // 不是店铺业务的命令：深夜照常
    started.setClock(local(23, 30));
    expectOk(await started.command({ kind: 'piggy_deposit', cash: { coin_1: 3 } }), '存钱罐不受营业表限制');
  });
});

describe('59 生命周期：economy.ts 的 visitStillValid / assertShopVisit 改用 shared 纯函数后与旧实现逐边界一致', () => {
  it('59 生命周期: 真实接口——打烊那一刻与宽限结束那一刻前后 1ms，来访有效性（visit.query 的 visitValid）与命令闸门（放行 / SHOP_CLOSED）都与旧实现的结论相同', async () => {
    const stamp = (ms: number): string => new Date(ms).toISOString();
    /** 不花钱的银行探针：领利息（没有利息 → 自己的业务结果一定是 400 COMMAND_REJECTED，但一定先过 assertShopVisit）。看的是闸门，不是业务结果 */
    const claimInterest = { kind: 'bank_claim_interest' };

    // ── 银行 19:00 打烊：18:50 进店 ──
    const w = await setup({ hour: 18, minute: 50 });
    expect((await w.visit('bank', 'enter')).body).toMatchObject({ open: true, visitValid: true, operation: null });
    /** 每次都先用服务端此刻记下的来访时刻按旧实现算出结论，再打真实接口比对（放行的调用会刷新来访时刻，所以要先算后打） */
    const probeVisitValid = async (): Promise<void> => {
      const row = w.visitRow('bank');
      if (!row) throw new Error('没有来访记录');
      const expected = legacyVisitStillValid('bank', row.enteredAtMs, row.lastActiveAtMs, w.now());
      const body = (await w.visit('bank', 'query')).body;
      expect(body?.visitValid, `visitValid @ ${stamp(w.now())}（旧实现 ${expected}）`).toBe(expected);
      expect(body?.open).toBe(isShopOpenAtInstant('bank', w.now()));
    };
    const probeGate = async (command: Record<string, unknown>, afterClose: 'started' | 'open', startedInProgress = false, operationId: string | null = null): Promise<void> => {
      const row = w.visitRow('bank');
      const expected = legacyAllows('bank', row, w.now(), afterClose, startedInProgress);
      const out = await w.command(command, operationId);
      const allowed = out.code !== 'SHOP_CLOSED';
      expect(allowed, `${command.kind} @ ${stamp(w.now())}（旧实现 ${expected ? '放行' : 'SHOP_CLOSED'}；实际 ${out.status} ${out.code ?? ''}）`).toBe(expected);
      if (expected) expect(out.code, '放行之后看到的是命令自己的业务结果，不是 SHOP_CLOSED').not.toBe('SHOP_CLOSED');
      else expect(out).toMatchObject({ status: 409, code: 'SHOP_CLOSED', details: { shopId: 'bank' } });
    };
    w.setClock(local(18, 59, 59, 999)); // 打烊前 1ms：来访有效、营业中放行
    await probeVisitValid();
    await probeGate(claimInterest, 'started');
    w.setClock(local(19, 0)); // 打烊那一刻：来访仍有效（有效期与宽限是两回事）；宽限 0 分钟 → 放行
    await probeVisitValid();
    await probeGate(claimInterest, 'started');
    w.setClock(local(19, 0, 0, 1));
    await probeVisitValid();
    w.setClock(local(19, 2, 59, 999)); // 宽限最后一毫秒（msSinceLastClose 按整分钟算）：放行
    await probeGate(claimInterest, 'started');
    w.setClock(local(19, 3)); // 3 分钟整：宽限结束 → SHOP_CLOSED；来访本身还有效
    await probeGate(claimInterest, 'started');
    // 被拒的命令不刷新来访时刻：此刻记下的仍是 19:00:00.001 那次来访查询（放行的领利息探针以 400 收场，事务连同它刷的活动时刻一起回滚）
    expect(w.visitRow('bank')).toEqual({ enteredAtMs: local(18, 50), lastActiveAtMs: local(19, 0, 0, 1) });
    await probeVisitValid();
    w.setClock(local(19, 3, 0, 1));
    await probeGate(claimInterest, 'started');

    // ── 已开始的业务：打烊前取了存款号，宽限结束后凭号仍能办完（已开始分支优先于宽限）──
    // 存款不结束这笔银行业务（一笔业务连办几条同类命令，由取号收尾）：号还开着，随后领利息同样凭它放行；
    // 兑换不在存款业务的范围内，没有「已开始」可凭，宽限又已过 → SHOP_CLOSED
    const started = await setup({ hour: 18, minute: 50 });
    await started.visit('bank', 'enter');
    started.setClock(local(18, 59));
    expect((await started.visit('bank', 'start', { operationId: 'op_lg', kind: 'bank_business', business: 'deposit' })).body?.operation).toMatchObject({ operationId: 'op_lg', status: 'started' });
    started.setClock(local(19, 3));
    const row = started.visitRow('bank');
    if (!row) throw new Error('没有来访记录');
    expect(legacyAllows('bank', row, started.now(), 'started', true)).toBe(true);
    expect(legacyAllows('bank', row, started.now(), 'started', false)).toBe(false);
    expectOk(await started.command(deposit(), 'op_lg'), '宽限结束后凭存款号办完存款（已开始的事不受时限阻断）');
    expect(column(started.db, 'SELECT status FROM shop_operations WHERE operation_id = ?', 'op_lg')).toBe('started');
    expect((await started.command(claimInterest)).code, '存款号允许领利息：凭号放行').not.toBe('SHOP_CLOSED');
    expect((await started.command(exchange())).code, '兑换不在存款业务范围内：没有已开始可凭').toBe('SHOP_CLOSED');

    // ── 在店里 60 分钟没有任何活动：正好 60 分钟还有效，多 1ms 失效（17:50 进店）──
    const idle = await setup({ hour: 17, minute: 50 });
    expect((await idle.visit('bank', 'enter')).body?.visitValid).toBe(true);
    idle.setClock(local(18, 50, 0, 1)); // 先探失效的那一侧：它不刷新来访时刻，再探 60 分钟整时才干净
    expect((await idle.visit('bank', 'query')).body?.visitValid).toBe(false);
    idle.setClock(local(18, 50));
    expect((await idle.visit('bank', 'query')).body?.visitValid).toBe(true);

    // ── 规则没有「已开始」分支的命令（接超市工单）同样只认宽限：21:00 打烊前后 1ms 与宽限结束前后 1ms ──
    const market = await setup({ hour: 20, minute: 50 });
    expect((await market.visit('supermarket', 'enter')).body?.visitValid).toBe(true);
    const probeMarket = async (): Promise<void> => {
      const mrow = market.visitRow('supermarket');
      const expected = legacyAllows('supermarket', mrow, market.now(), 'open', false);
      const out = await market.command(issueWork());
      expect(out.status === 200, `issue_market_work_task @ ${stamp(market.now())}（旧实现 ${expected ? '放行' : 'SHOP_CLOSED'}；实际 ${out.status} ${out.code ?? ''}）`).toBe(expected);
      if (!expected) expect(out.code).toBe('SHOP_CLOSED');
    };
    market.setClock(local(20, 59, 59, 999));
    await probeMarket();
    market.setClock(local(21, 0, 0, 0));
    await probeMarket();
    market.setClock(local(21, 2, 59, 999));
    await probeMarket();
    market.setClock(local(21, 3, 0, 0));
    await probeMarket();
    market.setClock(local(21, 3, 0, 1));
    await probeMarket();
  });
});
