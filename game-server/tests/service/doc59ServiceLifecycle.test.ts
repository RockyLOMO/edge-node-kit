import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BUS_RIDE_RESERVE_TTL_MS } from '../../../shared/bus_company/bus.ts';
import { FASHION_JOB_TTL_MS } from '../../../shared/service/fashionWork.ts';
import {
  AUTHORITATIVE_TASK_STAGES,
  FASHION_ROLE_IDS,
  TASK_SOURCES,
  TASK_STATUS_TO_STAGE,
  VENUE_ROLE_IDS,
  isOpenTaskStage,
  projectOpenTaskStage,
  type ActiveTaskProjection,
  type AuthoritativeTaskSource,
  type AuthoritativeTaskStage,
} from '../../../shared/service/service-contracts.ts';
import { activeServiceWorkProjection } from '../../src/hair_salon/beauty.ts';
import { activeBusRideProjection, openBusWorkProjection } from '../../src/bus_company/bus.ts';
import {
  canAcceptNewVenueTask,
  projectActiveTask,
  projectAuthoritativeTaskStage,
} from '../../src/service/serviceLifecycle.ts';
import {
  setup,
  detailOf,
  expectOk,
  column,
  issueWork,
  completeWork,
  issueClerk,
  issueDriver,
  completeClerkNo,
  releaseTask,
  reserve,
  payCash,
  board,
  finish,
  cancelRide,
  rideIdOf,
  taskIdOf,
  beautyTaskOf,
  issueBeauty,
  advanceBeauty,
} from './serviceLifecycleFixture.ts';
import { local } from '../clock/serviceClockFixture.ts';

describe('59 生命周期：旧表状态 → 公共权威生命周期', () => {
  it('59 生命周期: 六张表的真实状态逐个投影；旧版编造的映射（open / in_progress / canceled）不再被当成真状态', () => {
    const expected: Readonly<Record<AuthoritativeTaskSource, Readonly<Record<string, AuthoritativeTaskStage>>>> = {
      // shop_operations：economy.ts 开始写 started，办完写 completed，离店 / 顶替 / 取消写 cancelled
      shop_operations: { started: 'active', completed: 'settled', cancelled: 'cancelled' },
      // market_work_tasks：economy.ts 签发写 active，交回写 done（过期不改状态，看 expires_at）
      market_work_tasks: { active: 'active', done: 'settled' },
      // service_work_tasks：beauty.ts，与协议 ServiceWorkStatusDto 同一组值
      service_work_tasks: { issued: 'issued', servicing: 'active', ready_checkout: 'ready', settled: 'settled', cancelled: 'cancelled', expired: 'expired' },
      // bus_work_tasks：bus.ts，DB CHECK 约束；放回 / 过期都是 expired
      bus_work_tasks: { issued: 'issued', completed: 'settled', expired: 'expired' },
      // bus_rides：bus.ts 乘车
      bus_rides: { reserved: 'issued', paid: 'active', aboard: 'active', alighted: 'settled', cancelled: 'cancelled' },
      // fashion_jobs：70 号时尚馆七岗位工单，阶段值本身即 59 公共生命周期（settling 不是进店恢复的未结阶段）
      fashion_jobs: { issued: 'issued', active: 'active', ready: 'ready', settling: 'settling', settled: 'settled', cancelled: 'cancelled', expired: 'expired' },
    };
    expect(TASK_SOURCES).toEqual(Object.keys(expected));
    expect(Object.keys(TASK_STATUS_TO_STAGE).sort()).toEqual([...TASK_SOURCES].sort());
    for (const [source, table] of Object.entries(expected) as [AuthoritativeTaskSource, Readonly<Record<string, AuthoritativeTaskStage>>][]) {
      expect(TASK_STATUS_TO_STAGE[source], source).toEqual(table);
      for (const [rawStatus, stage] of Object.entries(table)) {
        expect(projectAuthoritativeTaskStage(rawStatus), `${source}:${rawStatus}`).toBe(stage);
        expect(projectOpenTaskStage(source, rawStatus), `${source}:${rawStatus}`).toBe(isOpenTaskStage(stage) ? stage : null);
      }
    }
    // 59 标准阶段名本身也能投影；首尾空白 / 大小写不影响
    for (const stage of AUTHORITATIVE_TASK_STAGES) expect(projectAuthoritativeTaskStage(stage)).toBe(stage);
    expect(projectAuthoritativeTaskStage(' Servicing ')).toBe('active');
    // 不认识的状态直接抛错，不猜：旧版映射里编造的 open / in_progress / canceled 在任何一张表里都不存在
    for (const bogus of ['open', 'in_progress', 'canceled', 'redeemed', 'pending', '']) {
      expect(() => projectAuthoritativeTaskStage(bogus), JSON.stringify(bogus)).toThrow(/Unknown legacy service task status/);
    }
    // 状态不属于这张表：抛错（乘车状态不能当工作任务状态用；时尚馆 settling 是公共阶段但不是未结阶段）
    expect(() => projectOpenTaskStage('bus_work_tasks', 'aboard')).toThrow(/does not belong to table bus_work_tasks/);
    expect(() => projectOpenTaskStage('fashion_jobs', 'started')).toThrow(/does not belong to table fashion_jobs/);
    expect(() => projectOpenTaskStage('fashion_jobs', 'servicing')).toThrow(/does not belong to table fashion_jobs/);
    expect(projectOpenTaskStage('fashion_jobs', 'settling')).toBeNull();
    expect(projectOpenTaskStage('bus_rides', 'aboard')).toBe('active');
    expect(projectOpenTaskStage('service_work_tasks', 'ready_checkout')).toBe('ready');
    expect(projectOpenTaskStage('service_work_tasks', 'settled')).toBeNull();
    expect([...AUTHORITATIVE_TASK_STAGES]).toEqual(['issued', 'active', 'ready', 'settling', 'settled', 'cancelled', 'expired']);
  });

  it('59 生命周期: 真实流程里各表的原始状态与进店恢复投影（超市工单 / 美容院工单 / 公交任务 / 公交乘车）', async () => {
    const w = await setup(); // 10:00，四家都在营业
    const userId = w.userId();

    // ── 超市打工：market_work_tasks（过期不改状态）+ shop_operations（工单编号即业务编号）──
    const marketTaskId = String(detailOf(await w.command(issueWork('stock_clerk'))).taskId);
    const marketProjection = (nowMs = w.now()): ActiveTaskProjection | null => {
      const row = w.db.raw.prepare('SELECT status, created_at, expires_at, job_kind FROM market_work_tasks WHERE task_id = ?').get(marketTaskId) as {
        status: string;
        created_at: string;
        expires_at: string;
        job_kind: string;
      };
      return projectActiveTask(
        'market_work_tasks',
        { taskId: marketTaskId, venueId: 'supermarket', serviceId: row.job_kind, rawStatus: row.status, roleId: 'stock_clerk', issuedAtMs: Date.parse(row.created_at), expiresAtMs: row.expires_at },
        nowMs,
      );
    };
    expect(column(w.db, 'SELECT status FROM market_work_tasks WHERE task_id = ?', marketTaskId)).toBe('active');
    expect(marketProjection()).toMatchObject({
      taskId: marketTaskId,
      venueId: 'supermarket',
      serviceId: 'stock_clerk',
      stage: 'active',
      source: 'market_work_tasks',
      rawStatus: 'active',
      roleId: 'stock_clerk',
      issuedAtMs: local(10, 0),
      expiresAtMs: local(12, 0),
    });
    expect(marketProjection()).not.toHaveProperty('customerId');
    expect(w.db.raw.prepare('SELECT status, kind, business FROM shop_operations WHERE operation_id = ?').get(marketTaskId)).toEqual({
      status: 'started',
      kind: 'work_order',
      business: 'stock_clerk',
    });
    expectOk(await w.command(completeWork(marketTaskId), marketTaskId), '交回超市工单');
    expect(column(w.db, 'SELECT status FROM market_work_tasks WHERE task_id = ?', marketTaskId)).toBe('done');
    expect(marketProjection()).toBeNull();
    expect(column(w.db, 'SELECT status FROM shop_operations WHERE operation_id = ?', marketTaskId)).toBe('completed');

    // ── 美容院：service_work_tasks（发型师两步工单）──
    const beauty = beautyTaskOf(await w.command(issueBeauty('hair_stylist', ['svc:hair_curly', 'svc:hairc_pink'])));
    expect(beauty.status).toBe('issued');
    expect(activeServiceWorkProjection(w.db, userId, 'c1', w.now())).toMatchObject({
      taskId: beauty.taskId,
      venueId: 'hair_salon',
      serviceId: 'hair_stylist',
      stage: 'issued',
      source: 'service_work_tasks',
      rawStatus: 'issued',
      roleId: 'hair_stylist',
      customerId: 'claire',
      completedStepIds: [],
      issuedAtMs: local(10, 0),
      expiresAtMs: local(10, 20),
    });
    expectOk(await w.command(advanceBeauty(beauty, 0)), '推进第 1 步');
    expect(activeServiceWorkProjection(w.db, userId, 'c1', w.now())).toMatchObject({ stage: 'active', rawStatus: 'servicing', completedStepIds: ['svc:hair_curly'] });
    expectOk(await w.command(advanceBeauty(beauty, 1)), '推进第 2 步');
    expect(activeServiceWorkProjection(w.db, userId, 'c1', w.now())).toMatchObject({
      stage: 'ready',
      rawStatus: 'ready_checkout',
      completedStepIds: ['svc:hair_curly', 'svc:hairc_pink'],
    });
    expectOk(await w.command({ kind: 'complete_service_work', taskId: beauty.taskId, changeGiven: beauty.expectedChange }), '美容院结算');
    expect(column(w.db, 'SELECT status FROM service_work_tasks WHERE task_id = ?', beauty.taskId)).toBe('settled');
    expect(activeServiceWorkProjection(w.db, userId, 'c1', w.now())).toBeNull();
    // 取消的工单同样不再恢复
    const cancelled = beautyTaskOf(await w.command(issueBeauty('wash_assistant', ['wash_bubble'], 'lily')));
    expectOk(await w.command({ kind: 'cancel_service_work', taskId: cancelled.taskId }), '取消美容院工单');
    expect(column(w.db, 'SELECT status FROM service_work_tasks WHERE task_id = ?', cancelled.taskId)).toBe('cancelled');
    expect(activeServiceWorkProjection(w.db, userId, 'c1', w.now())).toBeNull();

    // ── 公交工作任务：bus_work_tasks ──
    const released = taskIdOf(await w.command(issueClerk()));
    expect(openBusWorkProjection(w.db, userId, 'c1', w.now())).toMatchObject({
      taskId: released,
      venueId: 'bus_company',
      serviceId: 'clerk',
      stage: 'issued',
      source: 'bus_work_tasks',
      rawStatus: 'issued',
      roleId: 'clerk',
      issuedAtMs: local(10, 0),
      expiresAtMs: local(10, 15),
    });
    expectOk(await w.command(releaseTask(released)), '放回售票任务');
    expect(column(w.db, 'SELECT status FROM bus_work_tasks WHERE task_id = ?', released)).toBe('expired');
    expect(openBusWorkProjection(w.db, userId, 'c1', w.now())).toBeNull();
    const completed = taskIdOf(await w.command(issueClerk()));
    expectOk(await w.command(completeClerkNo(1, completed)), '交回售票任务');
    expect(column(w.db, 'SELECT status FROM bus_work_tasks WHERE task_id = ?', completed)).toBe('completed');
    expect(openBusWorkProjection(w.db, userId, 'c1', w.now())).toBeNull();

    // ── 公交乘车：bus_rides ──
    const rideId = rideIdOf(await w.command(reserve()));
    expect(activeBusRideProjection(w.db, userId, 'c1', w.now())).toMatchObject({
      taskId: rideId,
      venueId: 'bus_company',
      serviceId: 'bus_1',
      stage: 'issued',
      source: 'bus_rides',
      rawStatus: 'reserved',
      issuedAtMs: local(10, 0),
      expiresAtMs: local(10, 0) + BUS_RIDE_RESERVE_TTL_MS,
    });
    expect(activeBusRideProjection(w.db, userId, 'c1', w.now())).not.toHaveProperty('roleId');
    expectOk(await w.command(payCash(rideId)), '付车费');
    // 只有 reserved 状态带预约截止时刻；付了款就没有截止时刻了（字段不带，而不是带一个 null）
    expect(activeBusRideProjection(w.db, userId, 'c1', w.now())).toMatchObject({ stage: 'active', rawStatus: 'paid' });
    expect(activeBusRideProjection(w.db, userId, 'c1', w.now())).not.toHaveProperty('expiresAtMs');
    expectOk(await w.command(board(rideId)), '上车');
    expect(activeBusRideProjection(w.db, userId, 'c1', w.now())).toMatchObject({ stage: 'active', rawStatus: 'aboard' });
    expectOk(await w.command(finish(rideId)), '到站下车');
    expect(column(w.db, 'SELECT status FROM bus_rides WHERE ride_id = ?', rideId)).toBe('alighted');
    expect(activeBusRideProjection(w.db, userId, 'c1', w.now())).toBeNull();
    const cancelledRide = rideIdOf(await w.command(reserve()));
    expectOk(await w.command(cancelRide(cancelledRide)), '取消乘车');
    expect(column(w.db, 'SELECT status FROM bus_rides WHERE ride_id = ?', cancelledRide)).toBe('cancelled');
    expect(activeBusRideProjection(w.db, userId, 'c1', w.now())).toBeNull();
  });
});

describe('59 生命周期：没有跨店互斥', () => {
  it('59 生命周期: 公共准入不看别家店的未结工单数；单店规则由各域自己传入；同一角色可以同时拿着三家店的未结工单', async () => {
    const at = local(10, 0);
    const closed = (reason: string) => ({ allowed: false, reason });
    // 手上有 5 张没结的工单：公共层照样放行（没有新增跨店的全局上限）
    expect(canAcceptNewVenueTask('supermarket', at, { roleId: 'cashier', activeTaskCount: 5 })).toEqual({ allowed: true });
    expect(canAcceptNewVenueTask('supermarket', at, { activeTaskCount: 0 })).toEqual({ allowed: true });
    // 单店规则：比如「同店同岗位同时只允许一张」，由领域自己写、自己给原因
    const oneOpenTaskRule = (ctx: { readonly venueId: string; readonly roleId?: string; readonly activeTaskCount: number; readonly serverNowMs: number }) =>
      ctx.activeTaskCount > 0 ? { allowed: false, reason: 'TASK_ACTIVE' } : null;
    expect(canAcceptNewVenueTask('supermarket', at, { roleId: 'cashier', activeTaskCount: 1, venueRule: oneOpenTaskRule })).toEqual({ allowed: false, reason: 'TASK_ACTIVE' });
    // 单店规则拿到的就是调用方给的场所 / 岗位 / 工单数 / 服务端时钟；返回 null = 不额外限制
    let seen: unknown;
    expect(
      canAcceptNewVenueTask('supermarket', at, {
        roleId: 'cashier',
        activeTaskCount: 1,
        venueRule: (ctx) => {
          seen = { ...ctx };
          return null;
        },
      }),
    ).toEqual({ allowed: true });
    expect(seen).toEqual({ venueId: 'supermarket', serverNowMs: at, roleId: 'cashier', activeTaskCount: 1 });
    // 单店规则不能越过营业时间：打烊后 / 过了班次截止，规则说行也不行
    expect(canAcceptNewVenueTask('bank', local(20, 0), { venueRule: () => ({ allowed: true }) })).toEqual({ allowed: false, reason: 'venue_closed' });
    expect(canAcceptNewVenueTask('bus_company', local(21, 45), { roleId: 'driver', venueRule: () => ({ allowed: true }) })).toEqual({ allowed: false, reason: 'shift_cutoff' });
    // 打烊宽限：传了来访时刻就认——与 economy.ts 新开业务的宽限是同一条规则（有效来访 + 距打烊最多 120000 ms）
    const bankVisitBeforeClose = { enteredAtMs: local(18, 50), lastActiveAtMs: local(18, 50) };
    expect(canAcceptNewVenueTask('bank', local(19, 2), { visit: bankVisitBeforeClose })).toEqual({ allowed: true });
    expect(canAcceptNewVenueTask('bank', local(19, 2, 0, 1), { visit: bankVisitBeforeClose })).toEqual(closed('venue_closed'));
    // 没传来访、来访已注销（null）、打烊后才进店的来访：打烊即拒，没有宽限
    expect(canAcceptNewVenueTask('bank', local(19, 1))).toEqual(closed('venue_closed'));
    expect(canAcceptNewVenueTask('bank', local(19, 1), { visit: null })).toEqual(closed('venue_closed'));
    expect(canAcceptNewVenueTask('bank', local(19, 1), { visit: { enteredAtMs: local(19, 0, 30), lastActiveAtMs: local(19, 0, 30) } })).toEqual(closed('venue_closed'));
    // 宽限不越过班次截止：22:01 仍在打烊宽限内，司机 21:45 的班次截止照拦，售票照常
    const busVisitBeforeClose = { enteredAtMs: local(21, 50), lastActiveAtMs: local(21, 50) };
    expect(canAcceptNewVenueTask('bus_company', local(22, 1), { roleId: 'driver', visit: busVisitBeforeClose })).toEqual(closed('shift_cutoff'));
    expect(canAcceptNewVenueTask('bus_company', local(22, 1), { roleId: 'clerk', visit: busVisitBeforeClose })).toEqual({ allowed: true });
    // 单店规则拿到来访放行之后仍然要过：宽限内售票本班满了照样拒
    expect(canAcceptNewVenueTask('bus_company', local(22, 1), { roleId: 'clerk', visit: busVisitBeforeClose, venueRule: () => ({ allowed: false, reason: 'SHIFT_FULL' }) })).toEqual(closed('SHIFT_FULL'));

    // 真实服务端：同一个角色同时领着美容院工单、公交售票任务、超市工单和一笔乘车预约，互不排斥
    const w = await setup(); // 10:00
    const userId = w.userId();
    const beauty = beautyTaskOf(await w.command(issueBeauty('hair_stylist', ['svc:hair_curly'])));
    const clerk = taskIdOf(await w.command(issueClerk()));
    const market = String(detailOf(await w.command(issueWork('cashier'))).taskId);
    const ride = rideIdOf(await w.command(reserve()));
    expect(activeServiceWorkProjection(w.db, userId, 'c1', w.now())).toMatchObject({ taskId: beauty.taskId, stage: 'issued' });
    expect(openBusWorkProjection(w.db, userId, 'c1', w.now())).toMatchObject({ taskId: clerk, stage: 'issued' });
    expect(activeBusRideProjection(w.db, userId, 'c1', w.now())).toMatchObject({ taskId: ride, stage: 'issued' });
    expect(column(w.db, 'SELECT status FROM market_work_tasks WHERE task_id = ?', market)).toBe('active');
    // 各店自己的「同时只有一张」照旧：美容院、公交对同一岗位重复接单都是原样返回手上那张；公交换一个工种则明确拒绝
    expect(detailOf(await w.command(issueBeauty('wash_assistant', ['wash_bubble'], 'lily')))).toMatchObject({ reused: true, task: { taskId: beauty.taskId } });
    expect(detailOf(await w.command(issueClerk()))).toMatchObject({ reused: true, task: { taskId: clerk } });
    const switchJob = await w.command(issueDriver('bus_1'));
    expect(switchJob.status).toBe(409);
    expect(switchJob.details).toMatchObject({ reason: 'TASK_ACTIVE', job: 'clerk' });
  });
});

describe('59 生命周期：共享模块与目录在服务端的可用性', () => {
  it('59 生命周期: 新增的 shared 模块能被 Node 直接加载（除类型以外不 import 别的 shared 文件）', () => {
    const serverRoot = fileURLToPath(new URL('../..', import.meta.url));
    // 正式入口是 `node src/main.ts`（Node 自己去掉类型），和 vitest 的解析不一样：shared/*.ts 里如果有运行时 import 就会 ERR_MODULE_NOT_FOUND
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        "const l = await import('./src/service/serviceLifecycle.ts'); const c = await import('../shared/service/service-contracts.ts'); const s = await import('../shared/clock/worldSchedule.ts'); if (typeof l.projectActiveTask !== 'function' || typeof l.projectActiveTasksFor !== 'function' || typeof l.canAcceptNewVenueTask !== 'function' || typeof l.SUPERMARKET_BANK_ACTIVE_TASK_SOURCES.shop_operations !== 'function' || typeof c.projectAuthoritativeTaskStage !== 'function' || typeof s.canStartCommand !== 'function') process.exit(3); console.log('loaded')",
      ],
      { cwd: serverRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    expect(out.trim()).toBe('loaded');

    const contractsSrc = readFileSync(fileURLToPath(new URL('../../../shared/service/service-contracts.ts', import.meta.url)), 'utf8');
    const importLines = contractsSrc.split('\n').filter((line) => /^import\b/.test(line));
    expect(importLines.length).toBeGreaterThan(0);
    for (const line of importLines) expect(line).toMatch(/^import type \{/);
  });

  it('59 生命周期: 目录里的岗位 ID 服务端都认、编造的岗位都被拒；各店岗位与其服务对服务端一致', async () => {
    const w = await setup(); // 10:00，五家店都在营业
    // 超市三岗位 = issue_market_work_task 的 jobKind（岗位 ID 即工作任务服务 ID）
    expect(VENUE_ROLE_IDS.supermarket).toEqual(['shopping_assistant', 'stock_clerk', 'cashier']);
    for (const jobKind of ['shopping_assistant', 'stock_clerk', 'cashier']) {
      expectOk(await w.command(issueWork(jobKind)), `超市岗位 ${jobKind}`);
    }
    for (const bogus of ['stocker', 'teller', 'manager']) {
      expect((await w.command(issueWork(bogus))).status, `编造的超市岗位 ${bogus}`).toBe(400);
    }
    // 美容院三岗位 = issue_service_work 的 role；能做哪些服务由服务端按服务区判（与客户端目录 salonServicesForRole 同一条规则）
    expect(VENUE_ROLE_IDS.hair_salon).toEqual(['wash_assistant', 'hair_stylist', 'makeup_artist']);
    const salonCases: Array<[string, string[], number]> = [
      ['wash_assistant', ['wash_bubble'], 200],
      ['wash_assistant', ['svc:hair_long'], 400],
      ['hair_stylist', ['svc:hair_curly'], 200],
      ['hair_stylist', ['svc:hairc_pink'], 200],
      ['hair_stylist', ['wash_bubble'], 200],
      ['hair_stylist', ['clip_bow'], 200],
      ['hair_stylist', ['svc:lips_red'], 400],
      ['makeup_artist', ['svc:lips_red'], 200],
      ['makeup_artist', ['svc:lips_natural'], 400], // 卸妆不在岗位范围内
      ['makeup_artist', ['svc:hair_long'], 400],
    ];
    for (const [role, serviceIds, expected] of salonCases) {
      const out = await w.command(issueBeauty(role, serviceIds));
      expect(out.status, `${role}: ${serviceIds.join(', ')}`).toBe(expected);
      if (expected === 200) {
        expectOk(await w.command({ kind: 'cancel_service_work', taskId: beautyTaskOf(out).taskId }), '取消以便领下一张');
      }
    }
    for (const bogus of ['stylist', 'shampoo_assistant', 'receptionist']) {
      expect((await w.command(issueBeauty(bogus, ['wash_bubble']))).status, `编造的美容院岗位 ${bogus}`).toBe(400);
    }
    // 公交两岗位 = issue_bus_work_task 的 job
    expect(VENUE_ROLE_IDS.bus_company).toEqual(['clerk', 'driver']);
    const firstClerk = await w.command(issueClerk());
    expectOk(firstClerk, '售票员');
    const clerkTask = taskIdOf(firstClerk);
    expect(detailOf(await w.command(issueClerk()))).toMatchObject({ reused: true, task: { taskId: clerkTask } }); // 手上那张没交回：原样返回，不新开
    expectOk(await w.command(releaseTask(clerkTask)), '放回');
    expectOk(await w.command(issueDriver('bus_1')), '司机');
    expect((await w.command({ kind: 'issue_bus_work_task', job: 'conductor' })).status).toBe(400);
    // 时尚馆七岗位 = issue_fashion_work 的 role（岗位 ID 即工作任务服务 ID）
    const boutiqueRoles = [
      'boutique_guide',
      'boutique_stylist',
      'boutique_cashier',
      'boutique_stock',
      'boutique_pack',
      'boutique_photographer',
      'boutique_designer',
    ] as const;
    expect(FASHION_ROLE_IDS).toEqual(boutiqueRoles);
    expect(VENUE_ROLE_IDS.boutique).toEqual(boutiqueRoles);
    for (const role of boutiqueRoles) {
      const issued = await w.command({ kind: 'issue_fashion_work', role, requestId: `req59_${role}` });
      expectOk(issued, `时尚馆岗位 ${role}`);
      const job = detailOf(issued).job as { jobId: string; role: string; stage: string };
      expect(job, `时尚馆岗位 ${role}`).toMatchObject({ role, stage: 'issued' });
      const row = w.db.raw.prepare('SELECT role, stage, customer_id, issued_at_ms, expires_at_ms FROM fashion_jobs WHERE job_id = ?').get(job.jobId) as {
        role: string;
        stage: string;
        customer_id: string;
        issued_at_ms: number;
        expires_at_ms: number;
      };
      expect(row.role).toBe(role);
      expect(projectActiveTask(
        'fashion_jobs',
        { taskId: job.jobId, venueId: 'boutique', serviceId: role, rawStatus: row.stage, roleId: role, customerId: row.customer_id, issuedAtMs: row.issued_at_ms, expiresAtMs: row.expires_at_ms },
        w.now(),
      )).toMatchObject({
        taskId: job.jobId,
        venueId: 'boutique',
        serviceId: role,
        roleId: role,
        stage: 'issued',
        source: 'fashion_jobs',
        rawStatus: 'issued',
        customerId: row.customer_id,
        expiresAtMs: local(10, 0) + FASHION_JOB_TTL_MS,
      });
      expectOk(await w.command({ kind: 'cancel_fashion_work', jobId: job.jobId }), `取消时尚馆工单 ${role}`);
      expect(column(w.db, 'SELECT stage FROM fashion_jobs WHERE job_id = ?', job.jobId)).toBe('cancelled');
    }
    for (const bogus of ['guide', 'stylist', 'boutique_handler', 'boutique_try_on']) {
      expect((await w.command({ kind: 'issue_fashion_work', role: bogus, requestId: `req59_bad_${bogus}` })).status, `编造的时尚馆岗位 ${bogus}`).toBe(400);
    }
    // 四个有玩家岗位的场所共 15 个岗位（3 + 3 + 2 + 7），彼此不重名；银行没有玩家岗位
    expect(VENUE_ROLE_IDS.bank).toEqual([]);
    const allRoles = [
      ...VENUE_ROLE_IDS.supermarket,
      ...VENUE_ROLE_IDS.hair_salon,
      ...VENUE_ROLE_IDS.bus_company,
      ...VENUE_ROLE_IDS.boutique,
    ];
    expect(allRoles).toHaveLength(15);
    expect(new Set(allRoles).size).toBe(15);
  });
});
