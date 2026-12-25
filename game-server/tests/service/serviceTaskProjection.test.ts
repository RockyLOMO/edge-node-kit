import { describe, expect, it } from 'vitest';
import { BUS_DRIVER_TASK_TTL_MS, BUS_RIDE_RESERVE_TTL_MS } from '../../../shared/bus_company/bus.ts';
import { FASHION_JOB_TTL_MS, type FashionJob } from '../../../shared/service/fashionWork.ts';
import {
  FASHION_JOB_STATUS_TO_STAGE,
  TASK_SOURCES,
  TASK_STATUS_TO_STAGE,
  type ActiveTaskProjection,
} from '../../../shared/service/service-contracts.ts';
import type { EconomyProjectionDto, ShopVisitDto } from '../../../shared/protocol.ts';
import { BEAUTY_ACTIVE_TASK_SOURCES } from '../../src/hair_salon/beauty.ts';
import { BUS_ACTIVE_TASK_SOURCES } from '../../src/bus_company/bus.ts';
import { BOUTIQUE_ACTIVE_TASK_SOURCES, fashionJobTaskInput } from '../../src/boutique/activeTasks.ts';
import type { Db } from '../../src/db.ts';
import {
  marketWorkTaskInput,
  projectActiveTasksFor,
  projectAuthoritativeTaskStage,
  projectOpenTaskStage,
  shopOperationTaskInput,
  SUPERMARKET_BANK_ACTIVE_TASK_SOURCES,
} from '../../src/service/serviceLifecycle.ts';
import { sendWithObservedClock as send } from '../helpers.ts';
import {
  setup,
  detailOf,
  expectOk,
  column,
  issueWork,
  completeWork,
  issueClerk,
  issueDriver,
  releaseTask,
  reserve,
  cancelRide,
  rideIdOf,
  taskIdOf,
  beautyTaskOf,
  issueBeauty,
  advanceBeauty,
  type VisitAction,
  type VisitMapId,
  type World,
} from './serviceLifecycleFixture.ts';
import { local } from '../clock/serviceClockFixture.ts';

describe('59 生命周期：进店恢复的传输——projectActiveTasksFor 把五张表的未结记录一次投影成 activeTasks', () => {
  it('59 生命周期: 纯映射——shop_operations / market_work_tasks 的行装进投影输入；读取器缺哪张表结果里就没有哪个来源；顺序固定', () => {
    const operationInput = shopOperationTaskInput({ operation_id: 'mwt_a', shop_id: 'supermarket', kind: 'work_order', business: 'cashier', status: 'started', started_at: 1000, server_revision: 7 });
    expect(operationInput).toEqual({
      taskId: 'mwt_a',
      venueId: 'supermarket',
      serviceId: 'cashier',
      rawStatus: 'started',
      roleId: 'cashier',
      issuedAtMs: 1000,
      serverRevision: 7,
    });
    // 银行业务没有岗位
    expect(shopOperationTaskInput({ operation_id: 'op_b', shop_id: 'bank', kind: 'bank_business', business: 'deposit', status: 'started', started_at: 1, server_revision: 1 })).not.toHaveProperty('roleId');
    const marketInput = marketWorkTaskInput({ task_id: 'mwt_c', job_kind: 'stock_clerk', status: 'active', created_at: new Date(5000).toISOString(), expires_at: new Date(9000).toISOString(), targets_json: JSON.stringify([{ sku: 'milk', qty: 3 }]), difficulty_tier: 2 });
    // 输入原样保留表里的 ISO 字符串；换成毫秒是投影的事。工作目标与难度档（补充 1：客户端刷新页面后据此重建货单 / 补货清单）原样带上
    expect(marketInput).toEqual({
      taskId: 'mwt_c',
      venueId: 'supermarket',
      serviceId: 'stock_clerk',
      rawStatus: 'active',
      roleId: 'stock_clerk',
      issuedAtMs: 5000,
      expiresAtMs: new Date(9000).toISOString(),
      targets: [{ sku: 'milk', qty: 3 }],
      difficultyTier: 2,
    });
    // 写坏了的 targets_json 只当这张工单没有目标（不带 targets）；难度档是独立一列，合法的照样带上。非法难度档只不带难度档。都不抛错
    for (const bad of [
      { targets_json: 'not-json', difficulty_tier: 2 },
      { targets_json: JSON.stringify([{ sku: 'milk' }]), difficulty_tier: 2 },
      { targets_json: JSON.stringify([]), difficulty_tier: 2 },
      { targets_json: JSON.stringify([{ sku: 'milk', qty: 0 }]), difficulty_tier: 2 },
    ]) {
      const input = marketWorkTaskInput({ task_id: 'mwt_bad', job_kind: 'cashier', status: 'active', created_at: new Date(5000).toISOString(), expires_at: new Date(9000).toISOString(), ...bad });
      expect(input, JSON.stringify(bad)).not.toHaveProperty('targets');
      expect(input, JSON.stringify(bad)).toHaveProperty('difficultyTier', 2);
    }
    const badTier = marketWorkTaskInput({ task_id: 'mwt_bad', job_kind: 'cashier', status: 'active', created_at: new Date(5000).toISOString(), expires_at: new Date(9000).toISOString(), targets_json: JSON.stringify([{ sku: 'milk', qty: 3 }]), difficulty_tier: 9 });
    expect(badTier).toHaveProperty('targets', [{ sku: 'milk', qty: 3 }]);
    expect(badTier).not.toHaveProperty('difficultyTier');

    // 只给两张表：按 TASK_SOURCES 的固定顺序输出（shop_operations 在 market_work_tasks 前），别的来源不出现
    const db = { raw: {} } as unknown as Db;
    const sources = {
      bus_work_tasks: () => [{ taskId: 'bwt_1', venueId: 'bus_company' as const, serviceId: 'clerk', rawStatus: 'issued', issuedAtMs: 0, expiresAtMs: 10_000 }],
      shop_operations: () => [operationInput],
      market_work_tasks: () => [marketInput],
    };
    const out = projectActiveTasksFor(sources, db, 'u', 'c1', 5000);
    expect(out.map((p) => [p.source, p.taskId])).toEqual([
      ['shop_operations', 'mwt_a'],
      ['market_work_tasks', 'mwt_c'],
      ['bus_work_tasks', 'bwt_1'],
    ]);
    expect(out[1]).toMatchObject({ stage: 'active', expiresAtMs: 9000 });
    // 过期的（服务端时钟已过截止）与已结的不出现
    expect(projectActiveTasksFor(sources, db, 'u', 'c1', 9000).map((p) => p.taskId)).toEqual(['mwt_a', 'bwt_1']);
    // 读取器返回空数组 = 这张表没有记录；一张表都没传 = 空数组（旧服务端 / 没有未结工单）
    expect(projectActiveTasksFor({ shop_operations: () => [] }, db, 'u', 'c1', 0)).toEqual([]);
    expect(projectActiveTasksFor({}, db, 'u', 'c1', 0)).toEqual([]);
  });

  it('70 T8: fashion_jobs 作为第六个权威来源——阶段映射、固定顺序、行映射、部分来源仍可用', () => {
    expect(TASK_SOURCES).toEqual([
      'shop_operations',
      'market_work_tasks',
      'service_work_tasks',
      'bus_work_tasks',
      'bus_rides',
      'fashion_jobs',
    ]);
    expect(TASK_STATUS_TO_STAGE.fashion_jobs).toBe(FASHION_JOB_STATUS_TO_STAGE);
    const expected = {
      issued: 'issued',
      active: 'active',
      ready: 'ready',
      settling: 'settling',
      settled: 'settled',
      cancelled: 'cancelled',
      expired: 'expired',
    } as const;
    expect(FASHION_JOB_STATUS_TO_STAGE).toEqual(expected);
    for (const [rawStatus, stage] of Object.entries(expected)) {
      expect(projectAuthoritativeTaskStage(rawStatus), `fashion_jobs:${rawStatus}`).toBe(stage);
      expect(projectOpenTaskStage('fashion_jobs', rawStatus), `fashion_jobs:${rawStatus}`).toBe(
        rawStatus === 'issued' || rawStatus === 'active' || rawStatus === 'ready' ? rawStatus : null,
      );
    }
    // settling 是公共阶段但不是进店恢复的未结阶段；其它表的状态不能当成 fashion_jobs 的状态
    expect(projectOpenTaskStage('fashion_jobs', 'settling')).toBeNull();
    expect(() => projectOpenTaskStage('fashion_jobs', 'started')).toThrow(/does not belong to table fashion_jobs/);

    const job = {
      jobId: 'btj_demo',
      role: 'boutique_stylist',
      customerId: 'chloe',
      stage: 'issued',
      issuedAtMs: 5000,
      expiresAtMs: 9000,
    } as unknown as FashionJob;
    const input = fashionJobTaskInput(job);
    expect(input).toEqual({
      taskId: 'btj_demo',
      venueId: 'boutique',
      serviceId: 'boutique_stylist',
      rawStatus: 'issued',
      roleId: 'boutique_stylist',
      customerId: 'chloe',
      issuedAtMs: 5000,
      expiresAtMs: 9000,
    });
    const db = { raw: {} } as unknown as Db;
    const sources = { fashion_jobs: () => [input] };
    expect(projectActiveTasksFor(sources, db, 'u', 'c1', 5000)).toEqual([
      {
        taskId: 'btj_demo',
        venueId: 'boutique',
        serviceId: 'boutique_stylist',
        stage: 'issued',
        source: 'fashion_jobs',
        rawStatus: 'issued',
        roleId: 'boutique_stylist',
        customerId: 'chloe',
        issuedAtMs: 5000,
        expiresAtMs: 9000,
      },
    ]);
    // 到点（serverNowMs >= expiresAtMs）即不下发
    expect(projectActiveTasksFor(sources, db, 'u', 'c1', 9000)).toEqual([]);
    // 其它表的状态塞进 fashion_jobs 是调用方错误，不猜
    expect(() => projectActiveTasksFor({
      fashion_jobs: () => [{ taskId: 'btj_bad', venueId: 'boutique', serviceId: 'boutique_guide', rawStatus: 'started', issuedAtMs: 0 }],
    }, db, 'u', 'c1', 0)).toThrow(/does not belong to table fashion_jobs/);
    // 未传 fashion_jobs 的子集投影依然可用（ActiveTaskSources 是部分表）
    expect(projectActiveTasksFor({ shop_operations: () => [] }, db, 'u', 'c1', 0)).toEqual([]);
  });

  it('59 生命周期: 真实流程——超市 / 银行的读取器读真实表；同一角色五张表的未结工单按固定顺序一次拿到，办完 / 取消 / 过期后消失', async () => {
    const w = await setup(); // 10:00
    const userId = w.userId();
    const all = () => projectActiveTasksFor({ ...SUPERMARKET_BANK_ACTIVE_TASK_SOURCES, ...BEAUTY_ACTIVE_TASK_SOURCES, ...BUS_ACTIVE_TASK_SOURCES }, w.db, userId, 'c1', w.now());
    expect(all()).toEqual([]);
    // 业务记录记的是「开始那一刻」的云端资产版本：取号前还没发过任何命令
    const revisionBeforeAnyCommand = (w.db.raw.prepare('SELECT server_revision FROM saves WHERE character_id = ?').get('c1') as { server_revision: number }).server_revision;

    // 银行取号（shop_operations）+ 超市工单（market_work_tasks + shop_operations）+ 美容院工单 + 公交任务 + 公交乘车
    await w.visit('bank', 'enter');
    expect((await w.visit('bank', 'start', { operationId: 'op_fx', kind: 'bank_business', business: 'exchange' })).body?.operation).toMatchObject({
      operationId: 'op_fx',
      status: 'started',
    });
    w.setClock(local(10, 1));
    const market = String(detailOf(await w.command(issueWork('cashier'))).taskId);
    const beauty = beautyTaskOf(await w.command(issueBeauty('hair_stylist', ['svc:hair_curly'])));
    const clerk = taskIdOf(await w.command(issueClerk()));
    const ride = rideIdOf(await w.command(reserve()));
    const projected = all();
    expect(projected.map((p) => [p.source, p.taskId, p.stage, p.rawStatus])).toEqual([
      ['shop_operations', 'op_fx', 'active', 'started'],
      ['shop_operations', market, 'active', 'started'],
      ['market_work_tasks', market, 'active', 'active'],
      ['service_work_tasks', beauty.taskId, 'issued', 'issued'],
      ['bus_work_tasks', clerk, 'issued', 'issued'],
      ['bus_rides', ride, 'issued', 'reserved'],
    ]);
    // 每条投影的字段：银行号没有岗位、带开始时的云端资产版本；超市工单岗位 = jobKind、带截止时刻
    expect(projected[0]).toMatchObject({ venueId: 'bank', serviceId: 'exchange', issuedAtMs: local(10, 0), serverRevision: revisionBeforeAnyCommand });
    expect(projected[0]).not.toHaveProperty('roleId');
    // 超市工单的投影带工作目标与难度档（补充 1 的水合内容）：就是签发命令里的那两条，客户端刷新页面后据此重建同一张货单
    expect(projected[2]).toMatchObject({ venueId: 'supermarket', serviceId: 'cashier', roleId: 'cashier', issuedAtMs: local(10, 1), expiresAtMs: local(12, 1), targets: [{ sku: 'milk', qty: 3 }], difficultyTier: 2 });
    expect(projected[3]).toMatchObject({ customerId: 'claire', roleId: 'hair_stylist', completedStepIds: [] });
    expect(projected[5]).toMatchObject({ serviceId: 'bus_1', expiresAtMs: local(10, 1) + BUS_RIDE_RESERVE_TTL_MS });
    expect(projected[5]).not.toHaveProperty('roleId');

    // 办完的消失：交回超市工单（两张表同时结清）、取消美容院工单、放回公交任务、取消乘车；银行号离店注销
    expectOk(await w.command(completeWork(market, 'cashier'), market), '交回超市工单');
    expectOk(await w.command({ kind: 'cancel_service_work', taskId: beauty.taskId }), '取消美容院工单');
    expectOk(await w.command(releaseTask(clerk)), '放回售票任务');
    expectOk(await w.command(cancelRide(ride)), '取消乘车');
    expect((await w.visit('bank', 'exit')).status).toBe(200);
    expect(all()).toEqual([]);
    // 过期同样不出现：美容院工单到点（读的时候顺手标 expired）
    const expiring = beautyTaskOf(await w.command(issueBeauty('wash_assistant', ['wash_bubble'], 'lily')));
    w.setClock(local(10, 21));
    expect(all()).toEqual([]);
    expect(column(w.db, 'SELECT status FROM service_work_tasks WHERE task_id = ?', expiring.taskId)).toBe('expired');
  });

  it('70 T8: fashion_jobs 读取器——真实签发后的未结工单投影为 boutique / issued，跨角色 / 跨账号隔离，取消 / 过期后消失', async () => {
    const w = await setup(); // 10:00，星光时尚馆营业
    const userId = w.userId();
    const boutiqueOnly = (character = 'c1', user = userId) =>
      projectActiveTasksFor({ ...BOUTIQUE_ACTIVE_TASK_SOURCES }, w.db, user, character, w.now());
    const all = () => projectActiveTasksFor({
      ...SUPERMARKET_BANK_ACTIVE_TASK_SOURCES,
      ...BEAUTY_ACTIVE_TASK_SOURCES,
      ...BUS_ACTIVE_TASK_SOURCES,
      ...BOUTIQUE_ACTIVE_TASK_SOURCES,
    }, w.db, userId, 'c1', w.now());
    expect(all()).toEqual([]);

    const issued = await w.command({ kind: 'issue_fashion_work', role: 'boutique_guide', requestId: 'req_fashion_projection_1' });
    expectOk(issued, '签发时尚馆工单');
    const job = detailOf(issued).job as FashionJob;
    expect(job).toMatchObject({ role: 'boutique_guide', stage: 'issued', issuedAtMs: local(10, 0), expiresAtMs: local(10, 0) + FASHION_JOB_TTL_MS });
    const expected: ActiveTaskProjection = {
      taskId: job.jobId,
      venueId: 'boutique',
      serviceId: 'boutique_guide',
      stage: 'issued',
      source: 'fashion_jobs',
      rawStatus: 'issued',
      roleId: 'boutique_guide',
      customerId: job.customerId,
      issuedAtMs: local(10, 0),
      expiresAtMs: local(10, 0) + FASHION_JOB_TTL_MS,
    };
    expect(all()).toEqual([expected]);

    // 工单按账号 + 角色隔离：同账号另一角色、另一账号的同名角色都看不到
    await w.addCharacter('c2');
    expect(boutiqueOnly('c2')).toEqual([]);
    expect(boutiqueOnly('c1', 'other_account')).toEqual([]);

    // 取消后不再属于未结
    expectOk(await w.command({ kind: 'cancel_fashion_work', jobId: job.jobId }), '取消时尚馆工单');
    expect(all()).toEqual([]);

    // 再签发一张：到点由 activeFashionJob 按服务器时钟标 expired，读取器与投影都不再出现
    const second = await w.command({ kind: 'issue_fashion_work', role: 'boutique_stock', requestId: 'req_fashion_projection_2' });
    expectOk(second, '再次签发时尚馆工单');
    const secondJob = detailOf(second).job as FashionJob;
    expect(all().map((p) => p.taskId)).toEqual([secondJob.jobId]);
    expect(column(w.db, 'SELECT stage FROM fashion_jobs WHERE job_id = ?', secondJob.jobId)).toBe('issued');
    w.setClock(local(10, 0) + FASHION_JOB_TTL_MS);
    expect(all()).toEqual([]);
    expect(column(w.db, 'SELECT stage FROM fashion_jobs WHERE job_id = ?', secondJob.jobId)).toBe('expired');
  });
});

describe('59 生命周期：activeTasks 的传输——economy.ts 的 recordShopVisit / buildProjection 把五张表的未结工单一起下发（补充 1）', () => {
  /**
   * EconomyProjectionDto 在 59 号之前就有、且测试夹具存档的响应里实际出现的字段（值 undefined 的可选字段不会进 JSON：
   * 夹具没有 NPC 美容覆盖，所以 npcBeautyOverrides 不出现）。59 号只允许在这份清单之外多出 activeTasks 一个字段。
   */
  const LEGACY_PROJECTION_KEYS = [
    'serverRevision', 'serverTimeMs', 'coins', 'cashWallet', 'piggyBank', 'walletTier', 'ownedWallets', 'walletReceipts', 'piggyReceipts',
    'bankDeposits', 'fractionalInterestCents', 'claimableInterestCoins', 'ownedItems', 'ownedThemes', 'furniture', 'pantry', 'treats', 'physical',
    'busCard', 'busRide', 'busWork', 'serviceWork', 'beautyAppearance',
  ].sort();
  /** 70 号新增的 EconomyProjectionDto 字段（作品集 / 未结工单 / 草稿与 CAS 版本 / 顾客穿搭证明 / 当日工资额度） */
  const PLAN70_PROJECTION_KEYS = [
    'fashionPieces', 'fashionJob', 'fashionDraft', 'fashionDraftRevision', 'fashionNpcProofs', 'fashionDailyQuota',
  ].sort();
  /** JSON 响应里除 activeTasks 之外的 EconomyProjectionDto 全部字段（顺序无关） */
  const PROJECTION_KEYS_EXCEPT_ACTIVE_TASKS = [...LEGACY_PROJECTION_KEYS, ...PLAN70_PROJECTION_KEYS].sort();
  /** ActiveTaskProjection（shared/service/service-contracts.ts）声明的全部字段：下发的每条投影只能带这些，多一个都是 DTO 没声明的 */
  const PROJECTION_FIELDS = new Set([
    'taskId', 'venueId', 'serviceId', 'stage', 'source', 'rawStatus', 'roleId', 'customerId', 'issuedAtMs', 'expiresAtMs', 'completedStepIds', 'stationId', 'serverRevision',
    // 补充 1：超市打工工单的工作目标与难度档（shared/service/service-contracts.ts 的 ActiveTaskProjection.targets / difficultyTier）
    'targets', 'difficultyTier',
  ]);
  const expectDtoFields = (tasks: readonly ActiveTaskProjection[]): void => {
    for (const t of tasks) {
      for (const key of ['taskId', 'venueId', 'serviceId', 'stage', 'source', 'rawStatus', 'issuedAtMs']) {
        expect(t, `${t.taskId ?? '?'} 缺少必带字段 ${key}`).toHaveProperty(key);
      }
      for (const key of Object.keys(t)) expect(PROJECTION_FIELDS.has(key), `${t.taskId}: DTO 没声明的字段 ${key}`).toBe(true);
    }
  };
  /** 取出 activeTasks：只要是 59 号的服务端就一定是数组（空 = 没有未结工单），绝不能是 undefined / null */
  const tasksOf = (value: { activeTasks?: readonly ActiveTaskProjection[] } | null | undefined): ActiveTaskProjection[] => {
    expect(value, '响应体存在').not.toBeNull();
    expect(Array.isArray(value?.activeTasks), `activeTasks 应为数组，实际 ${JSON.stringify(value?.activeTasks)}`).toBe(true);
    return value!.activeTasks as ActiveTaskProjection[];
  };
  const projectionOf = async (w: World, characterId = 'c1'): Promise<EconomyProjectionDto> => {
    const res = await send(w.app, 'GET', `/api/v1/saves/${characterId}/economy`, undefined, { cookie: w.cookie });
    expect(res.statusCode, `GET ${characterId}/economy`).toBe(200);
    return res.json<EconomyProjectionDto>();
  };
  const visitOf = async (w: World, mapId: VisitMapId, action: VisitAction = 'query'): Promise<ShopVisitDto> => {
    const res = await w.visit(mapId, action);
    expect(res.status, `visit ${mapId} ${action}: ${res.code ?? ''}`).toBe(200);
    return res.body as ShopVisitDto;
  };
  const ids = (tasks: readonly ActiveTaskProjection[]): string[] => tasks.map((p) => p.taskId);
  const sources = (tasks: readonly ActiveTaskProjection[]): string[] => tasks.map((p) => `${p.source}:${p.taskId}`);

  it('59 生命周期: 进行中的美容院工单、公交司机任务、银行业务（加一张超市工单）按固定顺序出现在来访响应与经济投影的 activeTasks 里，字段与 DTO 一致；另一个角色一条也看不到', async () => {
    const w = await setup(); // 10:00，四家都在营业
    await w.visit('bank', 'enter');
    // 业务记录带的是「开始那一刻」的云端资产版本：还没发过任何命令
    const revisionBeforeAnyCommand = (w.db.raw.prepare('SELECT server_revision FROM saves WHERE character_id = ?').get('c1') as { server_revision: number }).server_revision;
    expect((await w.visit('bank', 'start', { operationId: 'op_at', kind: 'bank_business', business: 'deposit' })).body?.operation).toMatchObject({
      operationId: 'op_at',
      status: 'started',
    });
    // 错开 1 秒再签发其余工单：shop_operations 按开始时刻排序，两条业务记录的先后由此确定，不靠数据库对相同键的返回顺序
    const issuedAt = local(10, 0, 1);
    w.setClock(issuedAt);
    const market = String(detailOf(await w.command(issueWork('cashier'))).taskId);
    const beauty = beautyTaskOf(await w.command(issueBeauty('hair_stylist', ['svc:hair_curly', 'svc:hairc_pink'])));
    const driver = taskIdOf(await w.command(issueDriver('bus_1')));
    const advanced = await w.command(advanceBeauty(beauty, 0));
    expectOk(advanced, '推进第 1 步：美容院工单变为进行中（servicing）');

    // 固定顺序 = TASK_SOURCES：shop_operations → market_work_tasks → service_work_tasks → bus_work_tasks → bus_rides；超市工单在两张表里各一条
    const expected: ActiveTaskProjection[] = [
      // 银行号：没有岗位、没有截止时刻（已开始的事办完或取消为止），带开始时的云端资产版本
      { taskId: 'op_at', venueId: 'bank', serviceId: 'deposit', stage: 'active', source: 'shop_operations', rawStatus: 'started', issuedAtMs: local(10, 0), serverRevision: revisionBeforeAnyCommand },
      // 超市工单：业务编号即工单号，岗位 = jobKind；业务记录在命令里按「命令开始时的版本 + 1」记
      { taskId: market, venueId: 'supermarket', serviceId: 'cashier', stage: 'active', source: 'shop_operations', rawStatus: 'started', roleId: 'cashier', issuedAtMs: issuedAt, serverRevision: revisionBeforeAnyCommand + 1 },
      // market_work_tasks 那条带工作目标与难度档（补充 1 的水合内容；shop_operations 那张表没有这两列，不带）
      { taskId: market, venueId: 'supermarket', serviceId: 'cashier', stage: 'active', source: 'market_work_tasks', rawStatus: 'active', roleId: 'cashier', issuedAtMs: issuedAt, expiresAtMs: issuedAt + 2 * 3600_000, targets: [{ sku: 'milk', qty: 3 }], difficultyTier: 2 },
      // 美容院工单：推进过一步 → servicing / active，带顾客与已完成的步骤；默认 20 分钟截止
      { taskId: beauty.taskId, venueId: 'hair_salon', serviceId: 'hair_stylist', stage: 'active', source: 'service_work_tasks', rawStatus: 'servicing', roleId: 'hair_stylist', customerId: 'claire', issuedAtMs: issuedAt, expiresAtMs: issuedAt + 20 * 60_000, completedStepIds: ['svc:hair_curly'] },
      // 公交司机任务：刚接 → issued；2 小时截止；没有顾客、没有步骤、没有云端版本
      { taskId: driver, venueId: 'bus_company', serviceId: 'driver', stage: 'issued', source: 'bus_work_tasks', rawStatus: 'issued', roleId: 'driver', issuedAtMs: issuedAt, expiresAtMs: issuedAt + BUS_DRIVER_TASK_TTL_MS },
    ];
    // 命令结果里的投影（事务内的 buildProjection）就带着
    expect(advanced.body?.projection.activeTasks).toEqual(expected);

    // 来访响应（query）与 GET 经济投影是同一份投影
    const visit = await visitOf(w, 'bank');
    expect(visit).toMatchObject({ serverTimeMs: issuedAt, open: true, visitValid: true, operation: { operationId: 'op_at', status: 'started' } });
    expect(tasksOf(visit)).toEqual(expected);
    const proj = await projectionOf(w);
    expect(tasksOf(proj)).toEqual(tasksOf(visit));
    expectDtoFields(tasksOf(proj));
    // 可选字段只在有值时才带：银行号没有岗位 / 截止时刻；司机任务没有顾客 / 已完成步骤 / 云端版本
    expect(tasksOf(proj)[0]).not.toHaveProperty('roleId');
    expect(tasksOf(proj)[0]).not.toHaveProperty('expiresAtMs');
    expect(tasksOf(proj)[4]).not.toHaveProperty('customerId');
    expect(tasksOf(proj)[4]).not.toHaveProperty('completedStepIds');
    expect(tasksOf(proj)[4]).not.toHaveProperty('serverRevision');
    // 不只本店：换一家店来访（哪怕从没登记过来访）、离店再进，activeTasks 都是这位角色在全部场所的未结工单
    expect(tasksOf(await visitOf(w, 'supermarket'))).toEqual(expected);
    expect(tasksOf(await visitOf(w, 'hair_salon', 'enter'))).toEqual(expected);

    // 另一个角色（同一账号下的 c2）：来访响应与投影都是空数组——工单按角色隔离，c1 的不受影响
    await w.addCharacter('c2');
    const c2Visit = await send(w.app, 'POST', '/api/v1/saves/c2/visit', { mapId: 'bank', action: 'query' }, { cookie: w.cookie, headers: w.headers('c2') });
    expect(c2Visit.statusCode).toBe(200);
    expect(tasksOf(c2Visit.json<ShopVisitDto>())).toEqual([]);
    expect(tasksOf(await projectionOf(w, 'c2'))).toEqual([]);
    expect(tasksOf(await projectionOf(w))).toEqual(expected);
  });

  it('59 生命周期: 办完 / 取消 / 过期的工单不再随来访响应与经济投影下发——含表里状态还没改、只按服务端时钟过期的', async () => {
    const w = await setup(); // 10:00
    await w.visit('bank', 'enter');
    await w.visit('bank', 'start', { operationId: 'op_fin', kind: 'bank_business', business: 'exchange' });
    const market = String(detailOf(await w.command(issueWork('stock_clerk'))).taskId);
    const beauty = beautyTaskOf(await w.command(issueBeauty('wash_assistant', ['wash_bubble'])));
    const driver = taskIdOf(await w.command(issueDriver('bus_1')));
    // 同一时刻签发的两条 shop_operations 先后不靠数据库保证，这里只比集合；顺序由上一个用例按固定顺序钉死
    const allSorted = [...sources(tasksOf(await projectionOf(w)))].sort();
    expect(allSorted).toEqual([`shop_operations:op_fin`, `shop_operations:${market}`, `market_work_tasks:${market}`, `service_work_tasks:${beauty.taskId}`, `bus_work_tasks:${driver}`].sort());
    expect(sources(tasksOf(await visitOf(w, 'bank'))).sort()).toEqual(allSorted);

    // 办完：交回超市工单（shop_operations → completed、market_work_tasks → done，两张表同时消失）
    expectOk(await w.command(completeWork(market), market), '交回超市工单');
    expect(column(w.db, 'SELECT status FROM shop_operations WHERE operation_id = ?', market)).toBe('completed');
    expect(column(w.db, 'SELECT status FROM market_work_tasks WHERE task_id = ?', market)).toBe('done');
    expect(sources(tasksOf(await projectionOf(w))).sort()).toEqual([`shop_operations:op_fin`, `service_work_tasks:${beauty.taskId}`, `bus_work_tasks:${driver}`].sort());
    // 取消：美容院工单 cancelled、放回司机任务 expired、离店注销银行号 cancelled → 一条不剩
    expectOk(await w.command({ kind: 'cancel_service_work', taskId: beauty.taskId }), '取消美容院工单');
    expectOk(await w.command(releaseTask(driver)), '放回司机任务');
    expect((await w.visit('bank', 'exit')).status).toBe(200);
    expect(column(w.db, 'SELECT status FROM service_work_tasks WHERE task_id = ?', beauty.taskId)).toBe('cancelled');
    expect(column(w.db, 'SELECT status FROM bus_work_tasks WHERE task_id = ?', driver)).toBe('expired');
    expect(column(w.db, 'SELECT status FROM shop_operations WHERE operation_id = ?', 'op_fin')).toBe('cancelled');
    expect(tasksOf(await projectionOf(w))).toEqual([]);
    expect(tasksOf(await visitOf(w, 'bank'))).toEqual([]);

    // 只按服务端时钟过期（表里状态一个都还没改）：乘车预约 30 秒、售票 15 分钟、美容院 20 分钟、超市工单 2 小时，到点即不下发
    w.setClock(local(11, 0));
    const expBeauty = beautyTaskOf(await w.command(issueBeauty('wash_assistant', ['wash_bubble'], 'lily')));
    const expClerk = taskIdOf(await w.command(issueClerk()));
    const expMarket = String(detailOf(await w.command(issueWork())).taskId);
    const expRide = rideIdOf(await w.command(reserve()));
    expect(sources(tasksOf(await projectionOf(w))).sort()).toEqual(
      [`shop_operations:${expMarket}`, `market_work_tasks:${expMarket}`, `service_work_tasks:${expBeauty.taskId}`, `bus_work_tasks:${expClerk}`, `bus_rides:${expRide}`].sort(),
    );
    w.setClock(local(11, 0, 30));
    expect(ids(tasksOf(await projectionOf(w)))).not.toContain(expRide);
    expect(ids(tasksOf(await visitOf(w, 'bus_company')))).not.toContain(expRide);
    w.setClock(local(11, 15));
    expect(ids(tasksOf(await projectionOf(w)))).not.toContain(expClerk);
    expect(column(w.db, 'SELECT status FROM bus_work_tasks WHERE task_id = ?', expClerk)).toBe('issued'); // 到下一次接单才顺手作废
    w.setClock(local(11, 20));
    expect(ids(tasksOf(await projectionOf(w)))).not.toContain(expBeauty.taskId);
    expect(column(w.db, 'SELECT status FROM service_work_tasks WHERE task_id = ?', expBeauty.taskId)).toBe('expired'); // 美容院是读的时候顺手标 expired
    w.setClock(local(13, 0));
    // 超市工单到点：market_work_tasks 那条按服务端时钟不再下发（表里状态一直是 active）；shop_operations 那条还在——
    // 这张表没有截止时刻，已开始的事办完或取消为止（43 号 §11.5），传输原样下发、不替它判过期
    expect(sources(tasksOf(await projectionOf(w)))).toEqual([`shop_operations:${expMarket}`]);
    expect(sources(tasksOf(await visitOf(w, 'supermarket')))).toEqual([`shop_operations:${expMarket}`]);
    expect(column(w.db, 'SELECT status FROM market_work_tasks WHERE task_id = ?', expMarket)).toBe('active');
    expect(column(w.db, 'SELECT status FROM shop_operations WHERE operation_id = ?', expMarket)).toBe('started');
    // 取消这笔业务（只改记录，不动资产）：最后一条也消失
    expect((await w.visit('supermarket', 'cancel', { operationId: expMarket, kind: 'work_order', business: 'stock_clerk' })).status).toBe(200);
    expect(column(w.db, 'SELECT status FROM shop_operations WHERE operation_id = ?', expMarket)).toBe('cancelled');
    expect(tasksOf(await projectionOf(w))).toEqual([]);
    expect(tasksOf(await visitOf(w, 'supermarket'))).toEqual([]);
  });

  it('59 生命周期: 没有任何未结工单的角色——经济投影只多出 activeTasks 一个字段（空数组），其余字段与 59 号之前完全一样；来访响应只有 DTO 声明的五个字段', async () => {
    const w = await setup(); // 10:00
    const proj = await projectionOf(w);
    expect(tasksOf(proj)).toEqual([]);
    expect(Object.keys(proj).sort()).toEqual([...PROJECTION_KEYS_EXCEPT_ACTIVE_TASKS, 'activeTasks'].sort());
    const { activeTasks, ...rest } = proj;
    expect(activeTasks).toEqual([]);
    expect(Object.keys(rest).sort()).toEqual(PROJECTION_KEYS_EXCEPT_ACTIVE_TASKS);
    // 其余字段原样：旧投影里的公交 / 美容院字段还是 null，没有被 activeTasks 取代
    expect(rest).toMatchObject({ serverTimeMs: local(10, 0), busCard: null, busRide: null, busWork: null, serviceWork: null, bankDeposits: [] });
    // 70 号新增字段的默认投影（新角色无作品 / 无工单 / 无草稿 / 无证明，当日额度未用）
    expect(rest).toMatchObject({
      fashionPieces: [],
      fashionJob: null,
      fashionDraft: null,
      fashionDraftRevision: 0,
      fashionNpcProofs: [],
      fashionDailyQuota: { paidCount: 0, paidTotal: 0, remainingPaidJobs: 10, remainingWage: 50 },
    });

    // 来访响应：只有 serverTimeMs / open / visitValid / operation / activeTasks
    expect(await visitOf(w, 'bank', 'enter')).toEqual({ serverTimeMs: local(10, 0), open: true, visitValid: true, operation: null, activeTasks: [] });
    // 非店铺业务的命令结果里的投影同样带着空数组（事务内的 buildProjection）
    const deposit = await w.command({ kind: 'piggy_deposit', cash: { coin_1: 3 } });
    expectOk(deposit, '存钱罐不受营业表限制');
    expect(tasksOf(deposit.body?.projection)).toEqual([]);
    expect(Object.keys(deposit.body!.projection).sort()).toEqual([...PROJECTION_KEYS_EXCEPT_ACTIVE_TASKS, 'activeTasks'].sort());
  });

  it('70 T8: 时尚馆工单随命令回执 / GET 经济投影 / 来访响应一起下发，full fashionJob 保持不变；boutique_checkout 业务仍由 shop_operations 投影且排在 fashion_jobs 之前', async () => {
    const w = await setup(); // 10:00，星光时尚馆营业
    const enter = await send(w.app, 'POST', '/api/v1/saves/c1/visit', { mapId: 'boutique', action: 'enter' }, { cookie: w.cookie, headers: w.headers() });
    expect(enter.statusCode, enter.body).toBe(200);

    const issued = await w.command({ kind: 'issue_fashion_work', role: 'boutique_guide', requestId: 'req_fashion_econ_1' });
    expectOk(issued, '签发时尚馆工单');
    const job = detailOf(issued).job as FashionJob;
    const expectedFashion: ActiveTaskProjection = {
      taskId: job.jobId,
      venueId: 'boutique',
      serviceId: 'boutique_guide',
      stage: 'issued',
      source: 'fashion_jobs',
      rawStatus: 'issued',
      roleId: 'boutique_guide',
      customerId: job.customerId,
      issuedAtMs: local(10, 0),
      expiresAtMs: local(10, 0) + FASHION_JOB_TTL_MS,
    };
    // 命令结果里的 buildProjection：完整 fashionJob 与 activeTasks 里的 fashion_jobs 投影同时存在
    expect(issued.body?.projection.fashionJob).toEqual(job);
    expect(tasksOf(issued.body?.projection)).toEqual([expectedFashion]);

    const proj = await projectionOf(w);
    expect(proj.fashionJob).toEqual(job);
    expect(tasksOf(proj)).toEqual([expectedFashion]);
    expectDtoFields(tasksOf(proj));

    // 来访响应（query）走 recordShopVisit 的默认读取器，与经济投影是同一份
    const queryRes = await send(w.app, 'POST', '/api/v1/saves/c1/visit', { mapId: 'boutique', action: 'query' }, { cookie: w.cookie, headers: w.headers() });
    expect(queryRes.statusCode, queryRes.body).toBe(200);
    expect(tasksOf(queryRes.json<ShopVisitDto>())).toEqual([expectedFashion]);

    // 时尚馆收银业务记在 shop_operations（boutique_checkout）；出现在 activeTasks 里且按 TASK_SOURCES 排在 fashion_jobs 前
    const revisionBeforeStart = (w.db.raw.prepare('SELECT server_revision FROM saves WHERE character_id = ?').get('c1') as { server_revision: number }).server_revision;
    const startRes = await send(w.app, 'POST', '/api/v1/saves/c1/visit', {
      mapId: 'boutique',
      action: 'start',
      operation: { operationId: 'op_btq_checkout', kind: 'shopping', business: 'boutique_checkout' },
    }, { cookie: w.cookie, headers: w.headers() });
    expect(startRes.statusCode, startRes.body).toBe(200);
    const started = startRes.json<ShopVisitDto>();
    expect(started.operation).toMatchObject({ operationId: 'op_btq_checkout', status: 'started' });
    expect(tasksOf(started)).toEqual([
      {
        taskId: 'op_btq_checkout',
        venueId: 'boutique',
        serviceId: 'boutique_checkout',
        stage: 'active',
        source: 'shop_operations',
        rawStatus: 'started',
        issuedAtMs: local(10, 0),
        serverRevision: revisionBeforeStart,
      },
      expectedFashion,
    ]);
    expect(tasksOf(await projectionOf(w))).toEqual(tasksOf(started));
  });
});
