/**
 * 59 号 F02 / U59-03：NPC 借调的 owner 是开放的地點 ID，资格由地点登记的数据决定（工作地 / 哪些店的在岗员工不借），
 * 不再按店名 switch、也不写死居民名单。租约机制本身（LeaseHandle、serial、任务 ID 幂等、routePlanner）原样复用，没有第二套调度器。
 * 下半部分是 §4.1 的统一申请 requestParticipant：员工 / 居民顾客 / 访客三种参与者，资格策略、到期、冲突都走租约的规则。
 * 夹具与 doc43NpcRuntime.test.ts 同一套：注入时间与名册，不依赖真实时钟。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { SIX_CITIZEN_PRESET_IDS } from '../../../src/core/actor/humanLooks';
import { NEIGHBOUR_IDS } from '../../../src/core/actor/humanNpcs';
import { BANK_STAFF_IDS, BOUTIQUE_STAFF, MARKET_STAFF_IDS, RESIDENT_SCHEDULES, scheduleOf, type NpcSchedule } from '../../../src/core/scene/actor/npcSchedules';
import { anchorPoint } from '../../../src/core/scene/navigation/worldAnchors';
import {
  DEFAULT_LEASE_OWNERS,
  RESIDENT_IDS,
  WorldNpcService,
  isParticipantId,
  leaseOwnerOf,
  leaseRoleOf,
  participantInstanceId,
  parseVisitorId,
  registerLeaseOwner,
  resetLeaseOwners,
  unregisterLeaseOwner,
  type LeaseOwnerDef,
  type LeaseStop,
  type ParticipantHandle,
  type ParticipantRequest,
} from '../../../src/ui/scene/actor/worldNpcs';

/** 小镇当地 2026-12-09（周三）某一分钟的 UTC 毫秒 */
const at = (minute: number): number => Date.UTC(2026, 11, 9, 0, 0, 0) + (minute - 8 * 60) * 60_000;
const ALL_RESIDENTS = RESIDENT_SCHEDULES.map((s) => s.npcId);
const BOUTIQUE_STAFF_IDS: readonly string[] = Object.values(BOUTIQUE_STAFF).map((staff) => staff.id);

/** 59 号 §8 的假地点 cafe_demo：员工是在这里上班的居民；其余居民都能当顾客，但超市和银行的在岗职员不借 */
const CAFE: LeaseOwnerDef = {
  id: 'cafe_demo',
  labelEn: 'Demo Cafe',
  labelZh: '示例咖啡馆',
  staff: { dutyMapId: 'cafe_demo' },
  customer: { kind: 'residents', excludeStaffOf: ['bank', 'supermarket'] },
};

/** 克隆一位居民（与 doc43 R08 同一种做法）：可以顺带给她一个工作地 */
function clone(base: string, npcId: string, duty?: NpcSchedule['duty']): NpcSchedule {
  const src = scheduleOf(base)!;
  return { ...src, npcId, entries: src.entries.map((e) => ({ ...e, id: `${e.id}_${npcId}` })), ...(duty ? { duty } : {}) };
}

const queueStop = { mapId: 'supermarket', anchorId: 'm_queue_2', activity: 'queue', facing: 'right' } as const;

describe('59 人员：借调资格由地点登记的数据决定', () => {
  afterEach(() => resetLeaseOwners());

  it('59 人员: 默认登记三家店，资格从居民日程的工作地来；与 43 / 52 号按居民名单判的结果逐人一致', () => {
    expect(DEFAULT_LEASE_OWNERS.map((o) => o.id)).toEqual(['supermarket', 'bank', 'hair_salon']);
    expect(leaseOwnerOf('supermarket')).toMatchObject({ staff: { dutyMapId: 'supermarket' }, customer: { kind: 'residents', excludeStaffOf: ['bank', 'boutique'] } });
    expect(leaseOwnerOf('bank')).toMatchObject({ staff: { dutyMapId: 'bank' }, customer: { kind: 'none' } });
    expect(leaseOwnerOf('hair_salon')).toMatchObject({ staff: { dutyMapId: 'hair_salon' }, customer: { kind: 'residents' } });
    // 登记的是只读数据
    expect(Object.isFrozen(leaseOwnerOf('supermarket'))).toBe(true);
    // 逐人对照：超市职员是员工；别的居民是顾客，但银行职员与时尚馆当班员工不借；银行只借自己的职员；美容院只有安娜是员工
    for (const id of ALL_RESIDENTS) {
      expect(leaseRoleOf('supermarket', id, RESIDENT_SCHEDULES), id).toBe(
        MARKET_STAFF_IDS.includes(id) ? 'staff' : BANK_STAFF_IDS.includes(id) || BOUTIQUE_STAFF_IDS.includes(id) ? null : 'customer',
      );
      expect(leaseRoleOf('bank', id, RESIDENT_SCHEDULES), id).toBe(BANK_STAFF_IDS.includes(id) ? 'staff' : null);
      expect(leaseRoleOf('hair_salon', id, RESIDENT_SCHEDULES), id).toBe(id === 'anna' ? 'staff' : NEIGHBOUR_IDS.some((n) => n === id) ? null : 'customer');
    }
    // 没登记的地点谁也借不了
    expect(leaseRoleOf('nobody_demo', 'claire', RESIDENT_SCHEDULES)).toBeNull();
    expect(leaseOwnerOf('nobody_demo')).toBeUndefined();
  });

  it('59 人员: 登记一家新地点：在它那里上班的居民是员工，其余按登记的顾客规则判；名册里谁的工作地是哪里，资格就跟着走', () => {
    registerLeaseOwner(CAFE);
    expect(leaseOwnerOf('cafe_demo')).toMatchObject({ staff: { dutyMapId: 'cafe_demo' }, customer: { kind: 'residents', excludeStaffOf: ['bank', 'supermarket'] } });
    // 默认名册里没人在咖啡馆上班：普通居民是顾客，超市 / 银行的在岗职员走不开
    expect(leaseRoleOf('cafe_demo', 'claire', RESIDENT_SCHEDULES)).toBe('customer');
    expect(leaseRoleOf('cafe_demo', 'leo', RESIDENT_SCHEDULES)).toBeNull();
    expect(leaseRoleOf('cafe_demo', 'owen', RESIDENT_SCHEDULES)).toBeNull();
    // 注入的名册里有一位在咖啡馆上班的居民：不用改任何代码，她就是员工
    const barista = clone('claire', 'barista', { mapId: 'cafe_demo', from: 8 * 60, to: 21 * 60 });
    const roster = [...RESIDENT_SCHEDULES, barista];
    expect(leaseRoleOf('cafe_demo', 'barista', roster)).toBe('staff');
    // 她仍是在超市 / 银行眼里的普通顾客
    expect(leaseRoleOf('supermarket', 'barista', roster)).toBe('customer');
  });

  it('59 人员: 判定只看登记的工作地，不看时刻：下班后的职员仍是这家店的员工（43 号起的规则，不在这次重构里改）', () => {
    // leo 21:00 闭店回家：资格函数没有时间参数，22:00 与 10:00 的判定相同
    expect(leaseRoleOf('supermarket', 'leo', RESIDENT_SCHEDULES)).toBe('staff');
    const svc = new WorldNpcService();
    svc.prewarm(['leo']);
    // 22:00 他已经回家（不在店里），仍然能被超市借回岗位
    expect(svc.schedulePlacement('leo', at(22 * 60))!.kind).toBe('offstage');
    expect(svc.startLease('leo', { owner: 'supermarket', taskId: 'late', final: 'stay', stops: [{ mapId: 'supermarket', anchorId: 'm_leo_work', activity: 'work', facing: 'down' }] }, at(22 * 60))).toMatchObject({ ok: true });
  });

  it('59 人员: 改登记就改判定（工作地、不借哪些店的员工），恢复默认后回到原样', () => {
    const market = leaseOwnerOf('supermarket')!;
    // 超市不再排除银行职员
    registerLeaseOwner({ ...market, customer: { kind: 'residents' } });
    expect(leaseRoleOf('supermarket', 'owen', RESIDENT_SCHEDULES)).toBe('customer');
    // 超市不借调顾客了
    registerLeaseOwner({ ...market, customer: { kind: 'none' } });
    expect(leaseRoleOf('supermarket', 'claire', RESIDENT_SCHEDULES)).toBeNull();
    expect(leaseRoleOf('supermarket', 'leo', RESIDENT_SCHEDULES)).toBe('staff');
    // 银行改成没有员工、谁都当顾客
    registerLeaseOwner({ ...leaseOwnerOf('bank')!, staff: null, customer: { kind: 'residents' } });
    expect(leaseRoleOf('bank', 'owen', RESIDENT_SCHEDULES)).toBe('customer');
    resetLeaseOwners();
    expect(leaseRoleOf('supermarket', 'owen', RESIDENT_SCHEDULES)).toBeNull();
    expect(leaseRoleOf('bank', 'owen', RESIDENT_SCHEDULES)).toBe('staff');
    expect(leaseRoleOf('supermarket', 'claire', RESIDENT_SCHEDULES)).toBe('customer');
  });
});

describe('59 人员：真实借调走原来的租约机制', () => {
  afterEach(() => resetLeaseOwners());

  it('59 人员: 新登记的地点能真的借到人（句柄的 owner 就是它）；没登记的地点 FORBIDDEN，撤销登记后也借不了', () => {
    registerLeaseOwner(CAFE);
    const svc = new WorldNpcService();
    svc.prewarm(['claire', 'leo']);
    const t0 = at(10 * 60);
    const ok = svc.startLease('claire', { owner: 'cafe_demo', taskId: 'cafe-1', final: 'stay', stops: [queueStop] }, t0);
    expect(ok).toMatchObject({ ok: true, handle: { npcId: 'claire', owner: 'cafe_demo', taskId: 'cafe-1' } });
    expect(svc.hasLease('claire', t0)).toBe(true);
    // 咖啡馆借不走超市职员（登记里排除了超市的在岗员工）
    expect(svc.startLease('leo', { owner: 'cafe_demo', taskId: 'cafe-2', final: 'stay', stops: [queueStop] }, t0)).toEqual({
      ok: false,
      code: 'FORBIDDEN',
      detail: 'cafe_demo may not lease leo',
    });
    // 没登记的地点：谁都借不了
    expect(svc.startLease('leo', { owner: 'ghost_venue', taskId: 'g-1', final: 'stay', stops: [{ mapId: 'supermarket', anchorId: 'm_leo_work', activity: 'work' }] }, t0)).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    // 撤销登记：咖啡馆也借不了了（已经借出去的租约不受影响，由持有方按句柄释放）
    expect(unregisterLeaseOwner('cafe_demo')).toBe(true);
    expect(svc.startLease('leo', { owner: 'cafe_demo', taskId: 'cafe-3', final: 'stay', stops: [{ mapId: 'supermarket', anchorId: 'm_leo_work', activity: 'work' }] }, t0)).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(svc.hasLease('claire', t0)).toBe(true);
    expect(unregisterLeaseOwner('cafe_demo')).toBe(false);
  });

  it('59 人员: 注入名册里在假地点上班的居民，以员工身份被这家地点借走', () => {
    registerLeaseOwner(CAFE);
    const barista = clone('claire', 'barista', { mapId: 'cafe_demo', from: 8 * 60, to: 21 * 60 });
    const roster = [...RESIDENT_SCHEDULES, barista];
    const svc = new WorldNpcService(roster);
    svc.prewarm(['barista']);
    const res = svc.startLease('barista', { owner: 'cafe_demo', taskId: 'cafe-staff', final: 'stay', stops: [queueStop] }, at(10 * 60));
    expect(res).toMatchObject({ ok: true, handle: { npcId: 'barista', owner: 'cafe_demo', taskId: 'cafe-staff' } });
  });

  it('59 人员: 同一位居民不能同时接两份租约：第二个任务（哪怕是新登记的地点）BUSY 且原租约完好；同一任务重复申请幂等', () => {
    registerLeaseOwner(CAFE);
    const svc = new WorldNpcService();
    svc.prewarm(['claire']);
    const t0 = at(10 * 60);
    const first = svc.startLease('claire', { owner: 'supermarket', taskId: 'market-1', final: 'stay', stops: [queueStop] }, t0);
    expect(first).toMatchObject({ ok: true, handle: { owner: 'supermarket', taskId: 'market-1' } });
    // 新登记的地点来借同一个人：BUSY，不静默抢走
    expect(svc.startLease('claire', { owner: 'cafe_demo', taskId: 'cafe-1', final: 'stay', stops: [queueStop] }, t0)).toEqual({
      ok: false,
      code: 'BUSY',
      detail: 'claire is already leased by supermarket:market-1',
    });
    // 同任务重复申请：同一个句柄（serial 不变）
    const again = svc.startLease('claire', { owner: 'supermarket', taskId: 'market-1', final: 'stay', stops: [queueStop] }, t0);
    expect(again).toMatchObject({ ok: true, handle: { serial: first.ok ? first.handle.serial : -1 } });
    expect(svc.leaseHandle('claire', t0)).toEqual(first.ok ? first.handle : null);
    expect(svc.stats().leases).toBe(1);
  });

  it('59 人员: 释放后恢复可借：endLease 之后别的地点能借到；旧句柄不能再释放新租约（serial 对不上）', () => {
    registerLeaseOwner(CAFE);
    const svc = new WorldNpcService();
    svc.prewarm(['claire']);
    const t0 = at(10 * 60);
    const first = svc.startLease('claire', { owner: 'supermarket', taskId: 'market-1', final: 'stay', stops: [queueStop] }, t0);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(svc.endLease('claire', first.handle)).toBe(true);
    expect(svc.hasLease('claire', t0)).toBe(false);
    const second = svc.startLease('claire', { owner: 'cafe_demo', taskId: 'cafe-1', final: 'stay', stops: [queueStop] }, t0);
    expect(second).toMatchObject({ ok: true, handle: { owner: 'cafe_demo', taskId: 'cafe-1' } });
    if (!second.ok) return;
    expect(second.handle.serial).toBe(first.handle.serial + 1);
    // 旧句柄释放不了新租约；新租约完好
    expect(svc.endLease('claire', first.handle)).toBe(false);
    expect(svc.hasLease('claire', t0)).toBe(true);
    expect(svc.leaseHandle('claire', t0)).toEqual(second.handle);
    // 不带句柄释放（持有方自己收尾）才释放
    expect(svc.endLease('claire')).toBe(true);
    expect(svc.hasLease('claire', t0)).toBe(false);
    expect(svc.endLease('claire')).toBe(false);
  });

  it('59 人员: 借调仍然真实走路（routePlanner 规划、逐帧推进），不瞬移：每一帧的位移不超过步速 × 帧长', () => {
    registerLeaseOwner(CAFE);
    const svc = new WorldNpcService();
    svc.prewarm(['claire']);
    const t0 = at(10 * 60);
    const start = svc.placement('claire', t0)!;
    expect(start.mapId).toBe('town');
    const res = svc.startLease('claire', { owner: 'cafe_demo', taskId: 'cafe-walk', final: 'stay', stops: [queueStop] }, t0);
    expect(res.ok).toBe(true);
    let prev = start;
    let maxStep = 0;
    let sawFade = false;
    for (let t = t0 + 100; t <= t0 + 30_000; t += 100) {
      svc.tick(t, 100, { mapId: prev.mapId ?? 'town', player: { x: -9999, y: -9999 } });
      const p = svc.placement('claire', t)!;
      if (p.kind === 'fade') sawFade = true;
      if (p.mapId === prev.mapId && p.kind !== 'fade' && prev.kind !== 'fade') maxStep = Math.max(maxStep, Math.hypot(p.x - prev.x, p.y - prev.y));
      prev = p;
    }
    // 30 秒还在路上（从广场走到超市要过门户），每帧最多 9.2 单位（92 / 秒 × 0.1 秒）
    expect(maxStep).toBeGreaterThan(0);
    expect(maxStep).toBeLessThanOrEqual(92 * 0.1 + 1e-6);
    expect(svc.hasLease('claire', t0 + 30_000)).toBe(true);
    expect(sawFade || prev.mapId === 'town').toBe(true);
  });
});

// ───────────────────── §4.1 统一申请：requestParticipant ─────────────────────

const leoPost: LeaseStop = { mapId: 'supermarket', anchorId: 'm_leo_work', activity: 'work', facing: 'down' };
const tellerPost: LeaseStop = { mapId: 'bank', anchorId: 'b_teller_work_1', activity: 'work' };
const marketView = { mapId: 'supermarket', player: { x: -9999, y: -9999 } };

/** 推进到谓词为真（最多 maxMs），每步 100ms；返回谓词为真的时刻，没等到返回 null */
function tickUntil(svc: WorldNpcService, from: number, maxMs: number, done: (t: number) => boolean, view = marketView): number | null {
  for (let t = from; t <= from + maxMs; t += 100) {
    if (done(t)) return t;
    svc.tick(t, 100, view);
  }
  return null;
}

describe('59 人员：requestParticipant 借员工 / 居民顾客（资格按地点登记的数据判，冲突与幂等走租约规则）', () => {
  afterEach(() => resetLeaseOwners());

  it('59 申请: 超市以员工身份借到在岗职员：句柄带种类和角色；同任务幂等；别的任务 BUSY 不抢人；释放后旧句柄失效', () => {
    const svc = new WorldNpcService();
    svc.prewarm(['leo']);
    const t0 = at(11 * 60 + 55);
    // 超市按四域目录登记了 participantPolicyId = 'supermarket'（59 号 §4.1），申请必须带上同一条策略 ID
    const req: ParticipantRequest = { venueId: 'supermarket', taskId: 'assist-1', kind: 'staff', roleId: 'shopping_assistant', eligiblePolicyId: 'supermarket', stops: [leoPost] };
    const first = svc.requestParticipant(req, t0);
    expect(first).toEqual({
      ok: true,
      handle: { npcId: 'leo', owner: 'supermarket', taskId: 'assist-1', serial: 1, kind: 'staff', roleId: 'shopping_assistant' },
    });
    if (!first.ok) return;
    const handle: ParticipantHandle = first.handle;
    // 租约句柄就是参与者句柄：租约的查询都认它
    expect(svc.hasLease('leo', t0)).toBe(true);
    expect(svc.leaseHandle('leo', t0)).toEqual({ npcId: 'leo', owner: 'supermarket', taskId: 'assist-1', serial: handle.serial });
    expect(svc.leaseParticipant('leo', t0)).toEqual(handle);
    expect(svc.activeParticipants('supermarket', t0)).toEqual([handle]);
    expect(svc.activeParticipants('bank', t0)).toEqual([]);
    expect(svc.stats().leases).toBe(1);
    // 同任务重复申请：同一个句柄（serial 不变）
    expect(svc.requestParticipant(req, t0 + 1000)).toEqual({ ok: true, handle });
    // 别的任务来借同一个人：BUSY，原租约完好（不静默抢人）。指定了候选人就只问她，不会被扫描别的职员替代
    expect(svc.requestParticipant({ ...req, taskId: 'assist-2', roleId: 'cashier', candidates: ['leo'] }, t0 + 1000)).toEqual({
      ok: false,
      code: 'BUSY',
      detail: 'leo is already leased by supermarket:assist-1',
    });
    expect(svc.leaseParticipant('leo', t0 + 1000)).toEqual(handle);
    // 真实走回收银台（员工默认 stay：到位后原地待命），到位之前不算在岗
    expect(svc.leaseArrived('leo', t0 + 1000, handle)).toBe(false);
    const arrivedAt = tickUntil(svc, t0 + 1000, 60_000, (t) => svc.leaseArrived('leo', t, handle));
    expect(arrivedAt).not.toBeNull();
    expect(arrivedAt! - t0).toBeGreaterThan(2000);
    expect(svc.placement('leo', arrivedAt!)!.kind).toBe('act');
    // 释放：旧句柄之后一律无效
    expect(svc.endLease('leo', handle)).toBe(true);
    expect(svc.hasLease('leo', arrivedAt!)).toBe(false);
    expect(svc.leaseParticipant('leo', arrivedAt!)).toBeNull();
    expect(svc.activeParticipants(undefined, arrivedAt!)).toEqual([]);
    expect(svc.leaseArrived('leo', arrivedAt!, handle)).toBe(false);
    expect(svc.endLease('leo', handle)).toBe(false);
    expect(svc.stats().leases).toBe(0);
  });

  it('59 申请: 居民顾客按名册顺序找第一位合法且空闲的居民；在岗的别店职员不借；只指定一位候选人时原样返回她的失败原因；谁都不行 NO_CANDIDATE', () => {
    const svc = new WorldNpcService();
    svc.prewarm(['claire', 'ethan', 'owen', 'leo']);
    const t0 = at(10 * 60 + 30);
    // 超市按四域目录登记了 participantPolicyId = 'supermarket'（59 号 §4.1）：申请都带上同一条策略 ID
    const base: ParticipantRequest = { venueId: 'supermarket', taskId: 'order-1', kind: 'resident_customer', roleId: 'customer', eligiblePolicyId: 'supermarket', stops: [queueStop] };
    // 名册顺序：claire 是第一位合法且空闲的顾客（超市职员、银行职员、时尚馆当班员工都不借）
    const first = svc.requestParticipant(base, t0);
    expect(first).toMatchObject({ ok: true, handle: { npcId: 'claire', kind: 'resident_customer', roleId: 'customer', owner: 'supermarket', taskId: 'order-1' } });
    // 银行职员在岗走不开：指定她 → FORBIDDEN；超市职员是员工不是顾客 → FORBIDDEN
    expect(svc.requestParticipant({ ...base, taskId: 'order-2', candidates: ['owen'] }, t0)).toEqual({ ok: false, code: 'FORBIDDEN', detail: 'owen is not a customer of supermarket' });
    expect(svc.requestParticipant({ ...base, taskId: 'order-2', candidates: ['leo'] }, t0)).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    // 只指定 claire，而她已被别的任务借走：原样返回 BUSY
    expect(svc.requestParticipant({ ...base, taskId: 'order-2', candidates: ['claire'] }, t0)).toEqual({ ok: false, code: 'BUSY', detail: 'claire is already leased by supermarket:order-1' });
    // 不指定候选：claire 忙，跳过她找下一位合法且空闲的（ethan）
    expect(svc.requestParticipant({ ...base, taskId: 'order-2' }, t0)).toMatchObject({ ok: true, handle: { npcId: 'ethan', taskId: 'order-2' } });
    // 候选全被排除：NO_CANDIDATE，detail 列出每一位的原因（银行不借调顾客：所有人都是 FORBIDDEN）
    const bank = svc.requestParticipant({ ...base, venueId: 'bank', taskId: 'bank-customer', stops: [{ mapId: 'bank', anchorId: 'b_visitor_queue_1', activity: 'queue' }], candidates: ['claire', 'ethan'] }, t0);
    expect(bank).toEqual({ ok: false, code: 'NO_CANDIDATE', detail: 'bank has no free customer for task bank-customer (claire:FORBIDDEN, ethan:FORBIDDEN)' });
    // 没登记的地点：FORBIDDEN；没有站点：UNKNOWN_ANCHOR（整笔拒绝，不开租约）
    expect(svc.requestParticipant({ ...base, venueId: 'ghost_venue' }, t0)).toEqual({ ok: false, code: 'FORBIDDEN', detail: 'ghost_venue is not a registered lease owner' });
    expect(svc.requestParticipant({ ...base, taskId: 'no-stops', stops: [] }, t0)).toMatchObject({ ok: false, code: 'UNKNOWN_ANCHOR' });
    expect(svc.stats().leases).toBe(2);
    // 与 leaseRoleOf 的判定逐人一致：不借的（FORBIDDEN）、已被别的任务借走的（BUSY）；以员工身份借超市职员才是员工
    // （都问在 t0：没人 tick 超过 3 秒的实际状态本来就会作废，那是 43 号的规则）
    const ask = (id: string, kind: 'resident_customer' | 'staff', roleId: string, stops: readonly LeaseStop[] = [queueStop]) =>
      svc.requestParticipant({ ...base, taskId: `probe-${id}`, kind, roleId, stops, candidates: [id] }, t0);
    expect(ask('owen', 'resident_customer', 'customer'), 'owen').toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(ask('leo', 'resident_customer', 'customer'), 'leo').toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(ask('claire', 'resident_customer', 'customer'), 'claire').toMatchObject({ ok: false, code: 'BUSY' });
    expect(ask('ethan', 'resident_customer', 'customer'), 'ethan').toMatchObject({ ok: false, code: 'BUSY' });
    expect(ask('owen', 'resident_customer', 'customer'), 'owen as customer').toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(ask('leo', 'staff', 'stock_clerk', [{ mapId: 'supermarket', anchorId: 'm_stock_work', activity: 'work' }]), 'leo as staff').toMatchObject({ ok: true, handle: { npcId: 'leo', kind: 'staff', roleId: 'stock_clerk' } });
  });

  it('59 申请: 时尚馆当班员工（iris / zoe）不能被超市当顾客借走；非当班居民可选；时尚馆场景未挂载 / 未登记也按日程的当班归属排除', () => {
    // 重置后的默认登记只有超市 / 银行 / 美容院；本用例不挂载时尚馆，boutique 没有登记
    resetLeaseOwners();
    expect(leaseOwnerOf('boutique')).toBeUndefined();
    // 当班归属与在岗时段来自居民日程（时尚馆 09:00–20:00）；10:30 在岗
    const minute = 10 * 60 + 30;
    for (const id of BOUTIQUE_STAFF_IDS) {
      const duty = scheduleOf(id)!.duty!;
      expect(duty, id).toMatchObject({ mapId: 'boutique', from: 9 * 60, to: 20 * 60 });
      expect(minute >= duty.from && minute < duty.to, `${id} on duty at 10:30`).toBe(true);
      expect(leaseRoleOf('supermarket', id, RESIDENT_SCHEDULES), id).toBeNull();
    }
    // 非在岗（没有当班归属）的居民可选：名册里的 Claire / Ethan 都没有工作地
    expect(scheduleOf('claire')?.duty).toBeUndefined();
    expect(scheduleOf('ethan')?.duty).toBeUndefined();
    const svc = new WorldNpcService();
    svc.prewarm(['claire']);
    const t0 = at(minute);
    const base: ParticipantRequest = { venueId: 'supermarket', taskId: 'boutique-1', kind: 'resident_customer', roleId: 'customer', eligiblePolicyId: 'supermarket', stops: [queueStop] };
    // 指定时尚馆当班员工：原样返回 FORBIDDEN，不能借走
    for (const id of BOUTIQUE_STAFF_IDS) {
      expect(svc.requestParticipant({ ...base, taskId: `boutique-${id}`, candidates: [id] }, t0), id).toEqual({
        ok: false,
        code: 'FORBIDDEN',
        detail: `${id} is not a customer of supermarket`,
      });
      // 绕过统一申请直接开租约也一样拒（资格判定共用 leaseRoleOf）
      expect(svc.startLease(id, { owner: 'supermarket', taskId: `direct-${id}`, final: 'stay', stops: [queueStop] }, t0), id).toEqual({
        ok: false,
        code: 'FORBIDDEN',
        detail: `supermarket may not lease ${id}`,
      });
    }
    // 不指定候选按名册顺序找：跳过时尚馆当班员工，选到非在岗的 Claire
    expect(svc.requestParticipant(base, t0)).toMatchObject({
      ok: true,
      handle: { npcId: 'claire', kind: 'resident_customer', roleId: 'customer', owner: 'supermarket', taskId: 'boutique-1' },
    });
    // 明确指定非在岗居民 Ethan 也能借到
    expect(svc.requestParticipant({ ...base, taskId: 'boutique-2', candidates: ['ethan'] }, t0)).toMatchObject({
      ok: true,
      handle: { npcId: 'ethan', kind: 'resident_customer', roleId: 'customer' },
    });
  });

  it('59 申请: 银行以员工身份借到自己的职员（名册顺序第一位银行职员），以顾客身份要人 → NO_CANDIDATE', () => {
    const svc = new WorldNpcService();
    svc.prewarm(BANK_STAFF_IDS);
    const t0 = at(11 * 60);
    const staff = svc.requestParticipant({ venueId: 'bank', taskId: 'teller-1', kind: 'staff', roleId: 'teller', stops: [tellerPost] }, t0);
    expect(staff).toMatchObject({ ok: true, handle: { npcId: BANK_STAFF_IDS[0], kind: 'staff', roleId: 'teller', owner: 'bank', taskId: 'teller-1' } });
    const customer = svc.requestParticipant({ venueId: 'bank', taskId: 'teller-2', kind: 'resident_customer', roleId: 'customer', stops: [tellerPost], candidates: [BANK_STAFF_IDS[0]] }, t0);
    expect(customer).toEqual({ ok: false, code: 'FORBIDDEN', detail: `${BANK_STAFF_IDS[0]} is not a customer of bank` });
    // 要员工但候选人不是这家店的员工：FORBIDDEN
    expect(svc.requestParticipant({ venueId: 'bank', taskId: 'teller-3', kind: 'staff', roleId: 'teller', stops: [tellerPost], candidates: ['claire'] }, t0)).toEqual({
      ok: false,
      code: 'FORBIDDEN',
      detail: 'claire is not a staff of bank',
    });
  });

  // 重钉（旧 → 新）：旧 pin「默认三家没登记策略 ID，不检查」——59 号 §4.1 起超市按四域目录登记了 participantPolicyId = 'supermarket'
  // （与 worldNpcs 文件头的说明一致；银行 / 美容院等它们的场景接入时再登记），所以超市的申请必须带同一条策略 ID；
  // 银行 / 美容院仍没登记，带不带、带什么都行。
  it('59 申请: 资格策略：eligiblePolicyId 必须等于地点登记的 participantPolicyId（登记了就必须带）；超市登记了策略 ID，银行 / 美容院没登记不检查', () => {
    const CAFE_V1: LeaseOwnerDef = { ...CAFE, participantPolicyId: 'cafe-demo-participants-v1' };
    registerLeaseOwner(CAFE_V1);
    const svc = new WorldNpcService();
    svc.prewarm(['claire']);
    const t0 = at(10 * 60 + 30);
    const base: ParticipantRequest = { venueId: 'cafe_demo', taskId: 'cafe-1', kind: 'resident_customer', roleId: 'customer', stops: [queueStop] };
    expect(svc.requestParticipant({ ...base, eligiblePolicyId: 'cafe-demo-participants-v0' }, t0)).toEqual({
      ok: false,
      code: 'POLICY_MISMATCH',
      detail: 'cafe_demo participants follow policy cafe-demo-participants-v1, task cafe-1 was issued for cafe-demo-participants-v0',
    });
    // 地点登记了策略 ID，申请没带：同样对不上
    expect(svc.requestParticipant(base, t0)).toMatchObject({ ok: false, code: 'POLICY_MISMATCH' });
    expect(svc.stats().leases).toBe(0);
    expect(svc.requestParticipant({ ...base, eligiblePolicyId: 'cafe-demo-participants-v1' }, t0)).toMatchObject({ ok: true, handle: { owner: 'cafe_demo', taskId: 'cafe-1' } });
    // 超市登记了 participantPolicyId = 'supermarket'（59 号 §4.1）：带错 / 不带都 POLICY_MISMATCH，带同一条才借
    expect(leaseOwnerOf('supermarket')?.participantPolicyId).toBe('supermarket');
    expect(svc.requestParticipant({ ...base, venueId: 'supermarket', taskId: 'sm-1', eligiblePolicyId: 'anything' }, t0)).toMatchObject({ ok: false, code: 'POLICY_MISMATCH' });
    expect(svc.requestParticipant({ ...base, venueId: 'supermarket', taskId: 'sm-1' }, t0)).toMatchObject({ ok: false, code: 'POLICY_MISMATCH' });
    expect(svc.requestParticipant({ ...base, venueId: 'supermarket', taskId: 'sm-1', eligiblePolicyId: 'supermarket' }, t0)).toMatchObject({ ok: true, handle: { owner: 'supermarket', taskId: 'sm-1' } });
    // 银行 / 美容院还没登记策略 ID（它们的场景没接入）：带不带、带什么都照常借
    expect(leaseOwnerOf('bank')?.participantPolicyId).toBeUndefined();
    expect(leaseOwnerOf('hair_salon')?.participantPolicyId).toBeUndefined();
    expect(svc.requestParticipant({ ...base, venueId: 'hair_salon', taskId: 'hs-1', eligiblePolicyId: 'anything' }, t0)).toMatchObject({ ok: true, handle: { owner: 'hair_salon', taskId: 'hs-1' } });
  });

  it('59 申请: 到期：到期前不同任务 BUSY、同任务幂等；到期即刻释放、句柄失效（不靠 tick）；之后新任务能借；申请时已过期 EXPIRED', () => {
    const svc = new WorldNpcService();
    svc.prewarm(['leo']);
    const t0 = at(11 * 60 + 55);
    const expires = t0 + 20_000;
    const req: ParticipantRequest = { venueId: 'supermarket', taskId: 'shift-1', kind: 'staff', roleId: 'stock_clerk', eligiblePolicyId: 'supermarket', candidates: ['leo'], stops: [{ mapId: 'supermarket', anchorId: 'm_stock_work', activity: 'work', facing: 'left' }], expiresAtMs: expires };
    const first = svc.requestParticipant(req, t0);
    expect(first).toMatchObject({ ok: true, handle: { npcId: 'leo', kind: 'staff', roleId: 'stock_clerk', expiresAtMs: expires } });
    if (!first.ok) return;
    const handle = first.handle;
    for (let t = t0 + 100; t <= t0 + 5000; t += 100) svc.tick(t, 100, marketView);
    expect(svc.requestParticipant({ ...req, taskId: 'shift-2' }, t0 + 5000)).toMatchObject({ ok: false, code: 'BUSY' });
    expect(svc.requestParticipant(req, t0 + 5000)).toEqual({ ok: true, handle });
    for (let t = t0 + 5100; t < expires; t += 100) svc.tick(t, 100, marketView);
    expect(svc.hasLease('leo', expires - 100)).toBe(true);
    // 到期那一刻起（还没 tick）：租约已经不在
    expect(svc.hasLease('leo', expires)).toBe(false);
    expect(svc.leaseHandle('leo', expires)).toBeNull();
    expect(svc.leaseParticipant('leo', expires)).toBeNull();
    expect(svc.activeParticipants('supermarket', expires)).toEqual([]);
    expect(svc.leaseArrived('leo', expires, handle)).toBe(false);
    expect(svc.endLease('leo', handle)).toBe(false);
    // tick 过到期时刻：居民回到日程，没有残留租约
    svc.tick(expires + 100, 100, marketView);
    expect(svc.stats().leases).toBe(0);
    expect(svc.placement('leo', expires + 100)!.mapId).toBe('supermarket');
    // 之后新任务能借到（新的 serial）；同任务再申请也是新的一笔
    const next = svc.requestParticipant({ ...req, taskId: 'shift-2', expiresAtMs: expires + 60_000 }, expires + 100);
    expect(next).toMatchObject({ ok: true, handle: { taskId: 'shift-2', serial: handle.serial + 1, expiresAtMs: expires + 60_000 } });
    // 申请时就已经过期：EXPIRED，不开租约
    expect(svc.requestParticipant({ ...req, taskId: 'shift-3', expiresAtMs: expires }, expires + 200)).toEqual({ ok: false, code: 'EXPIRED', detail: `task shift-3 expired at ${expires} (now ${expires + 200})` });
    // startLease 开的租约不受参与者到期影响（没有 participant 信息就没有过期时刻）
    expect(svc.endLease('leo', next.ok ? next.handle : undefined)).toBe(true);
    expect(svc.startLease('leo', { owner: 'supermarket', taskId: 'plain', final: 'stay', stops: [leoPost] }, expires + 300)).toMatchObject({ ok: true });
    expect(svc.leaseParticipant('leo', expires + 300)).toBeNull();
    expect(svc.hasLease('leo', expires + 300)).toBe(true);
  });
});

/** 59 号 §8 的假地点 salon_demo：只接待访客（美容院散客），从美容院入口淡入；外观按现有六个市民预设轮转 */
const SALON_WALKINS: LeaseOwnerDef = {
  id: 'salon_demo',
  labelEn: 'Demo Salon Walk-ins',
  labelZh: '示例美容院散客',
  staff: null,
  customer: { kind: 'none' },
  participantPolicyId: 'salon-demo-v1',
  visitor: { spawn: { mapId: 'hair_salon', anchorId: 'hs_entry_in' }, maxConcurrent: 2, appearances: SIX_CITIZEN_PRESET_IDS },
};
const salonView = { mapId: 'hair_salon', player: { x: -9999, y: -9999 } };
const waitingStop: LeaseStop = { mapId: 'hair_salon', anchorId: 'hs_waiting_customer', activity: 'queue', facing: 'up' };
const walkin = (taskId: string, extra: Partial<ParticipantRequest> = {}): ParticipantRequest => ({
  venueId: 'salon_demo',
  taskId,
  kind: 'visitor',
  roleId: 'customer',
  eligiblePolicyId: 'salon-demo-v1',
  stops: [waitingStop],
  ...extra,
});

describe('59 人员：访客参与者（不在名册里的临时人物：独立实例 ID、从门口真实走进来、有上限、离场即撤场）', () => {
  afterEach(() => resetLeaseOwners());

  it('59 访客: 从入口淡入、真实走到等候位（每帧位移不超过步速 × 帧长）；实例 ID 独立于居民；外观按六个预设轮转；同任务幂等', () => {
    registerLeaseOwner(SALON_WALKINS);
    const svc = new WorldNpcService();
    const t0 = at(10 * 60);
    const first = svc.requestParticipant(walkin('walkin-1'), t0);
    const id = participantInstanceId('salon_demo', 'walkin-1');
    expect(id).toBe('participant:salon_demo:walkin-1');
    expect(first).toEqual({
      ok: true,
      handle: { npcId: id, owner: 'salon_demo', taskId: 'walkin-1', serial: 1, kind: 'visitor', roleId: 'customer', appearancePresetId: SIX_CITIZEN_PRESET_IDS[0] },
    });
    if (!first.ok) return;
    const handle = first.handle;
    // 不是居民、也不是按班表来的匿名来客；名册里没有她
    expect(isParticipantId(id)).toBe(true);
    expect(RESIDENT_IDS).not.toContain(id);
    expect(svc.residentIds).not.toContain(id);
    expect(parseVisitorId(id)).toBeNull();
    expect(svc.schedulePlacement(id, t0)).toBeNull();
    expect(svc.hasLease(id, t0)).toBe(true);
    expect(svc.stats()).toMatchObject({ leases: 1, actuals: 1, compiled: 0 });
    // 出场：在入口锚点淡入（与过门到达同一个表现），不是瞬移到等候位
    const entryIn = anchorPoint('hair_salon', 'hs_entry_in')!;
    const spawn = svc.placement(id, t0)!;
    expect(spawn.kind).toBe('fade');
    expect(spawn.mapId).toBe('hair_salon');
    expect(spawn.x).toBeCloseTo(entryIn.x, 6);
    expect(spawn.y).toBeCloseTo(entryIn.y, 6);
    // 同任务重复申请：同一个实例、同一个句柄
    expect(svc.requestParticipant(walkin('walkin-1'), t0 + 500)).toEqual({ ok: true, handle });
    // 真实走路：没 tick 之前不算到达；每帧最多 96 × 0.1（访客按默认步速 96）；入口 (116,450) 到等候位 (1000,755) 真的走了好几秒
    expect(svc.leaseArrived(id, t0, handle)).toBe(false);
    let prev = spawn;
    let maxStep = 0;
    let sawWalk = false;
    let arrivedAt: number | null = null;
    for (let t = t0 + 100; t <= t0 + 60_000 && arrivedAt === null; t += 100) {
      svc.tick(t, 100, salonView);
      const p = svc.placement(id, t)!;
      if (p.kind === 'walk') sawWalk = true;
      if (p.mapId === prev.mapId && p.kind !== 'fade' && prev.kind !== 'fade') maxStep = Math.max(maxStep, Math.hypot(p.x - prev.x, p.y - prev.y));
      prev = p;
      if (svc.leaseArrived(id, t, handle)) arrivedAt = t;
    }
    expect(arrivedAt).not.toBeNull();
    expect(arrivedAt! - t0).toBeGreaterThan(5000);
    expect(sawWalk).toBe(true);
    expect(maxStep).toBeGreaterThan(0);
    expect(maxStep).toBeLessThanOrEqual(96 * 0.1 + 1e-6);
    const waiting = anchorPoint('hair_salon', 'hs_waiting_customer')!;
    const atPost = svc.placement(id, arrivedAt!)!;
    expect(atPost.kind).toBe('act');
    expect(atPost.x).toBeCloseTo(waiting.x, 6);
    expect(atPost.y).toBeCloseTo(waiting.y, 6);
    // 第二位散客：外观轮转到下一个预设；同时在场最多 2 位，第三位 BUSY
    const second = svc.requestParticipant(walkin('walkin-2'), arrivedAt!);
    expect(second).toMatchObject({ ok: true, handle: { appearancePresetId: SIX_CITIZEN_PRESET_IDS[1] } });
    expect(svc.requestParticipant(walkin('walkin-3'), arrivedAt!)).toEqual({ ok: false, code: 'BUSY', detail: 'salon_demo already hosts 2 visitor(s), limit 2' });
    expect(SIX_CITIZEN_PRESET_IDS).toHaveLength(6);
    // 释放一位：撤场（没有 placement、没有租约、没有实际状态），上限腾出来，外观接着轮转（第三个预设）
    expect(svc.endLease(id, handle)).toBe(true);
    expect(svc.placement(id, arrivedAt!)).toBeNull();
    expect(svc.hasLease(id, arrivedAt!)).toBe(false);
    expect(svc.endLease(id, handle)).toBe(false);
    const third = svc.requestParticipant(walkin('walkin-3'), arrivedAt!);
    expect(third).toMatchObject({ ok: true, handle: { appearancePresetId: SIX_CITIZEN_PRESET_IDS[2] } });
    expect(svc.activeParticipants('salon_demo', arrivedAt!).map((p) => p.npcId).sort()).toEqual([participantInstanceId('salon_demo', 'walkin-2'), participantInstanceId('salon_demo', 'walkin-3')].sort());
  });

  it('59 访客: extendLease 续到出口：走到出口淡出后自动撤场（没有租约、没有实际状态）；访客不能绕过申请直接 startLease', () => {
    registerLeaseOwner(SALON_WALKINS);
    const svc = new WorldNpcService();
    const t0 = at(10 * 60);
    const first = svc.requestParticipant(walkin('walkin-leave'), t0);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const { npcId: id, serial } = first.handle;
    const arrivedAt = tickUntil(svc, t0, 60_000, (t) => svc.leaseArrived(id, t, first.handle), salonView);
    expect(arrivedAt).not.toBeNull();
    // 续一段走出口（final leave）：参与者信息跟着走，serial 变、kind 不变
    const exit = svc.extendLease(id, { owner: 'salon_demo', taskId: 'walkin-leave', final: 'leave', stops: [{ mapId: 'hair_salon', anchorId: 'hs_exit_out', activity: 'leave', facing: 'right' }] }, arrivedAt!);
    expect(exit).toMatchObject({ ok: true, handle: { serial: serial + 1 } });
    expect(svc.leaseParticipant(id, arrivedAt!)).toMatchObject({ kind: 'visitor', roleId: 'customer', serial: serial + 1 });
    let sawExitFade = false;
    let goneAt: number | null = null;
    const exitOut = anchorPoint('hair_salon', 'hs_exit_out')!;
    for (let t = arrivedAt! + 100; t <= arrivedAt! + 60_000 && goneAt === null; t += 100) {
      svc.tick(t, 100, salonView);
      const p = svc.placement(id, t);
      if (p?.kind === 'fade' && Math.hypot(p.x - exitOut.x, p.y - exitOut.y) < 40) sawExitFade = true;
      if (p === null) goneAt = t;
    }
    expect(goneAt).not.toBeNull();
    expect(sawExitFade).toBe(true);
    expect(svc.hasLease(id, goneAt!)).toBe(false);
    expect(svc.stats()).toMatchObject({ leases: 0, actuals: 0 });
    expect(svc.activeParticipants(undefined, goneAt!)).toEqual([]);
    // 访客只能经 requestParticipant 产生：直接 startLease 一个访客实例 ID 是 UNKNOWN_NPC
    expect(svc.startLease(participantInstanceId('salon_demo', 'direct'), { owner: 'salon_demo', taskId: 'direct', final: 'stay', stops: [waitingStop] }, goneAt!)).toEqual({
      ok: false,
      code: 'UNKNOWN_NPC',
      detail: 'participant:salon_demo:direct',
    });
  });

  it('59 访客: 校验不过整笔拒绝、不留幽灵；不接待访客的地点 FORBIDDEN；到期撤场、旧句柄失效', () => {
    registerLeaseOwner(SALON_WALKINS);
    const svc = new WorldNpcService();
    const t0 = at(10 * 60);
    // 走不到的站点（超市仓库在员工区，普通行人到不了）：UNREACHABLE，刚出现的访客撤掉
    const far = svc.requestParticipant(walkin('walkin-far', { stops: [{ mapId: 'supermarket', anchorId: 'm_stock_work', activity: 'work' }] }), t0);
    expect(far).toMatchObject({ ok: false, code: 'UNREACHABLE' });
    expect(svc.stats()).toMatchObject({ leases: 0, actuals: 0 });
    expect(svc.placement(participantInstanceId('salon_demo', 'walkin-far'), t0)).toBeNull();
    // 未知锚点：UNKNOWN_ANCHOR
    expect(svc.requestParticipant(walkin('walkin-nowhere', { stops: [{ mapId: 'hair_salon', anchorId: 'no_such_anchor', activity: 'queue' }] }), t0)).toEqual({
      ok: false,
      code: 'UNKNOWN_ANCHOR',
      detail: 'hair_salon:no_such_anchor',
    });
    // 进场锚点不存在：UNKNOWN_ANCHOR（地点登记错了）
    registerLeaseOwner({ ...SALON_WALKINS, visitor: { ...SALON_WALKINS.visitor!, spawn: { mapId: 'hair_salon', anchorId: 'no_door' } } });
    expect(svc.requestParticipant(walkin('walkin-nodoor'), t0)).toEqual({ ok: false, code: 'UNKNOWN_ANCHOR', detail: 'hair_salon:no_door' });
    registerLeaseOwner(SALON_WALKINS);
    // 不接待访客的地点（超市登记了策略 ID 但没登记 visitor 规则）：策略 ID 带对了才轮到访客规则判——FORBIDDEN
    expect(svc.requestParticipant({ ...walkin('walkin-sm'), venueId: 'supermarket', eligiblePolicyId: 'supermarket' }, t0)).toEqual({ ok: false, code: 'FORBIDDEN', detail: 'supermarket does not host visitors' });
    // 到期：访客撤场，旧句柄失效（到期前照常推进——没人 tick 超过 3 秒的实际状态本来就会作废，那是 43 号的规则）
    const expires = t0 + 15_000;
    const timed = svc.requestParticipant(walkin('walkin-timed', { expiresAtMs: expires }), t0);
    expect(timed).toMatchObject({ ok: true, handle: { expiresAtMs: expires } });
    if (!timed.ok) return;
    const id = timed.handle.npcId;
    for (let t = t0 + 100; t < expires; t += 100) svc.tick(t, 100, salonView);
    expect(svc.hasLease(id, expires - 100)).toBe(true);
    expect(svc.placement(id, expires - 100)).not.toBeNull();
    // 到期那一刻（还没 tick）：租约已经不在，访客撤场
    expect(svc.hasLease(id, expires)).toBe(false);
    expect(svc.placement(id, expires)).toBeNull();
    expect(svc.leaseArrived(id, expires, timed.handle)).toBe(false);
    expect(svc.endLease(id, timed.handle)).toBe(false);
    svc.tick(expires + 100, 100, salonView);
    expect(svc.stats()).toMatchObject({ leases: 0, actuals: 0 });
    // 撤销登记后：不再接待
    expect(unregisterLeaseOwner('salon_demo')).toBe(true);
    expect(svc.requestParticipant(walkin('walkin-late'), expires + 200)).toMatchObject({ ok: false, code: 'FORBIDDEN' });
  });
});

describe('59 人员：20 轮连续接待不留租约（居民顾客交替用持有方释放 / 到期释放）', () => {
  afterEach(() => resetLeaseOwners());

  it('59 接待: 20 轮：每轮借一位顾客到位、释放；20 轮后没有租约、没有参与者，所有旧句柄一律无效', () => {
    const svc = new WorldNpcService();
    svc.prewarm(['claire', 'lin']);
    let now = at(10 * 60 + 30);
    const handles: ParticipantHandle[] = [];
    for (let round = 1; round <= 20; round++) {
      const byExpiry = round % 4 === 0;
      const res = svc.requestParticipant(
        { venueId: 'supermarket', taskId: `reception-${round}`, kind: 'resident_customer', roleId: 'customer', eligiblePolicyId: 'supermarket', stops: [queueStop], final: 'stay', ...(byExpiry ? { expiresAtMs: now + 240_000 } : {}) },
        now,
      );
      expect(res, `round ${round}`).toMatchObject({ ok: true, handle: { kind: 'resident_customer', taskId: `reception-${round}` } });
      if (!res.ok) return;
      handles.push(res.handle);
      const { npcId } = res.handle;
      const arrivedAt = tickUntil(svc, now, 200_000, (t) => svc.leaseArrived(npcId, t, res.handle));
      expect(arrivedAt, `round ${round}: ${npcId} should arrive`).not.toBeNull();
      expect(svc.activeParticipants('supermarket', arrivedAt!).length, `round ${round}: exactly one participant`).toBe(1);
      if (byExpiry) {
        // 到期释放：推进到过期时刻之后（到期前她一直在队列位上待命）
        expect(res.handle.expiresAtMs, `round ${round}`).toBeDefined();
        now = res.handle.expiresAtMs! + 200;
        for (let t = arrivedAt! + 100; t <= now; t += 100) svc.tick(t, 100, marketView);
      } else {
        expect(svc.endLease(npcId, res.handle), `round ${round}: release`).toBe(true);
        now = arrivedAt! + 100;
      }
      expect(svc.hasLease(npcId, now), `round ${round}: no lease after release`).toBe(false);
      expect(svc.stats().leases, `round ${round}: leases after release`).toBe(0);
    }
    expect(handles).toHaveLength(20);
    expect(new Set(handles.map((h) => h.serial)).size).toBe(20);
    expect(svc.stats().leases).toBe(0);
    expect(svc.activeParticipants(undefined, now)).toEqual([]);
    // 所有旧句柄：释放不了任何租约、不算到位
    for (const h of handles) {
      expect(svc.endLease(h.npcId, h), h.taskId).toBe(false);
      expect(svc.leaseArrived(h.npcId, now, h), h.taskId).toBe(false);
      expect(svc.leaseSeated(h.npcId, 'supermarket', h, now), h.taskId).toBe(false);
      expect(svc.leaseParticipant(h.npcId, now), h.taskId).toBeNull();
    }
    // 再推进几秒（居民各自回到日程）：仍然没有租约、没有参与者
    for (let t = now + 100; t <= now + 5000; t += 100) svc.tick(t, 100, marketView);
    expect(svc.stats().leases).toBe(0);
    expect(svc.activeParticipants(undefined, now + 5000)).toEqual([]);
  });
});

describe('59 人员：跨图到达（申请到的顾客从小镇经真实门户走进店里，到位后才算到达）', () => {
  afterEach(() => resetLeaseOwners());

  it('59 跨图: lin 在小镇长椅上被借为超市顾客：走到超市门口淡出、入口淡入、走到队列点；不瞬移不克隆', () => {
    const svc = new WorldNpcService();
    svc.prewarm(['lin']);
    const t0 = at(10 * 60 + 30);
    const res = svc.requestParticipant(
      {
        venueId: 'supermarket',
        taskId: 'cross-1',
        kind: 'resident_customer',
        roleId: 'customer',
        eligiblePolicyId: 'supermarket',
        // 指定 lin（在小镇长椅上）：不指定就按名册顺序找第一位合法且空闲的顾客
        candidates: ['lin'],
        stops: [
          { mapId: 'supermarket', anchorId: 'm_entry_in', activity: 'leave', facing: 'right' },
          queueStop,
        ],
        final: 'stay',
      },
      t0,
    );
    expect(res).toMatchObject({ ok: true, handle: { npcId: 'lin', kind: 'resident_customer' } });
    if (!res.ok) return;
    const start = svc.placement('lin', t0)!;
    expect(start.mapId).toBe('town');
    const townDoor = anchorPoint('town', 'door_supermarket')!;
    const entryIn = anchorPoint('supermarket', 'm_entry_in')!;
    const queue = anchorPoint('supermarket', 'm_queue_2')!;
    let prev = start;
    let sawTownWalk = false;
    let fadedOutAtDoor = false;
    let fadedInAtEntry = false;
    let maxStep = 0;
    let arrivedAt: number | null = null;
    for (let t = t0 + 100; t <= t0 + 180_000 && arrivedAt === null; t += 100) {
      // 没走到之前不算到达（到位那一帧之前都问过）
      expect(svc.leaseArrived('lin', t - 100, res.handle), `arrived too early at ${t - 100}`).toBe(false);
      svc.tick(t, 100, prev.mapId === 'town' ? { mapId: 'town', player: { x: -9999, y: -9999 } } : marketView);
      const p = svc.placement('lin', t)!;
      if (p.kind === 'offstage') {
        prev = p;
        continue;
      }
      if (p.mapId === prev.mapId && p.kind !== 'fade' && prev.kind !== 'fade') maxStep = Math.max(maxStep, Math.hypot(p.x - prev.x, p.y - prev.y));
      if (p.mapId === 'town' && p.kind === 'walk') sawTownWalk = true;
      if (p.kind === 'fade' && p.leg.kind === 'fade' && p.leg.dir === 'out' && p.mapId === 'town' && Math.hypot(p.x - townDoor.x, p.y - townDoor.y) < 1e-6) fadedOutAtDoor = true;
      if (p.kind === 'fade' && p.leg.kind === 'fade' && p.leg.dir === 'in' && p.mapId === 'supermarket' && Math.hypot(p.x - entryIn.x, p.y - entryIn.y) < 1e-6) fadedInAtEntry = true;
      prev = p;
      if (svc.leaseArrived('lin', t, res.handle)) arrivedAt = t;
    }
    expect(arrivedAt).not.toBeNull();
    expect(sawTownWalk).toBe(true);
    expect(fadedOutAtDoor).toBe(true);
    expect(fadedInAtEntry).toBe(true);
    expect(maxStep).toBeGreaterThan(0);
    expect(maxStep).toBeLessThanOrEqual(88 * 0.1 + 1e-6);
    const atQueue = svc.placement('lin', arrivedAt!)!;
    expect(atQueue.mapId).toBe('supermarket');
    expect(atQueue.kind).toBe('act');
    expect(atQueue.x).toBeCloseTo(queue.x, 6);
    expect(atQueue.y).toBeCloseTo(queue.y, 6);
    // 班表上她仍在小镇（不会克隆出第二个世界实体）；参与者句柄仍有效，释放后旧句柄失效
    expect(svc.schedulePlacement('lin', arrivedAt!)!.mapId).toBe('town');
    expect(svc.leaseParticipant('lin', arrivedAt!)).toMatchObject({ kind: 'resident_customer', roleId: 'customer', taskId: 'cross-1' });
    expect(svc.endLease('lin', res.handle)).toBe(true);
    expect(svc.leaseArrived('lin', arrivedAt!, res.handle)).toBe(false);
  });
});
