/**
 * 59 号 §4.1 + 50–60 集成验收（2026-12-16 修）：超市工单顾客借不到人时再借。
 *
 * 现象（真实浏览器，`supermarket.doc59.spec.ts`）：收银员那单刚结算，紧接着接采购帮手——新货单的顾客有时就是同一位居民，
 * 她还走在上一单的离场路上（还车 → 出口），租约到走出出口才结束，这时候申请参与者得到 BUSY。
 * 以前场景只借一次，借不到只提示「现在过不来」，工单一直停在「等待接待」（服务端那张要到截止时刻才过期）。
 * 规则：BUSY 每隔 1 秒再借一次、最多 15 次；其它失败（资格 / 路线 / 过期 / 策略）重借也不会成，不再借。
 * 第二段用真实的 WorldNpcService 把这个场景钉住：同一位居民被上一单借走时是 BUSY，上一单放人以后同一张申请就借得到。
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  marketCustomerLeaseRetryMs,
  marketCustomerParticipantRequest,
  MARKET_CUSTOMER_LEASE_RETRY,
  MARKET_CUSTOMER_STOPS,
} from '../../../src/core/service/venues/supermarket';
import { DEFAULT_LEASE_OWNERS, WorldNpcService, leaseRoleOf, registerLeaseOwner, resetLeaseOwners } from '../../../src/ui/scene/actor/worldNpcs';
import { RESIDENT_SCHEDULES } from '../../../src/core/scene/actor/npcSchedules';
import { SUPERMARKET_CUSTOMERS } from '../../../src/core/scene/supermarket/marketCommerce';

/** 小镇当地 2026-12-14（Asia/Shanghai）10:00 的 UTC 毫秒——营业中 */
const OPEN_AT = Date.UTC(2026, 11, 14, 2, 0, 0);

afterEach(() => resetLeaseOwners());

describe('59 超市工单顾客：借不到人时再借（BUSY）', () => {
  it('BUSY：每次隔 1 秒再借，最多 15 次；其它失败不重借', () => {
    expect(MARKET_CUSTOMER_LEASE_RETRY).toEqual({ intervalMs: 1000, maxAttempts: 15 });
    for (let attempts = 1; attempts < MARKET_CUSTOMER_LEASE_RETRY.maxAttempts; attempts += 1) {
      expect(marketCustomerLeaseRetryMs('BUSY', attempts), `第 ${attempts} 次之后`).toBe(1000);
    }
    expect(marketCustomerLeaseRetryMs('BUSY', MARKET_CUSTOMER_LEASE_RETRY.maxAttempts), '借满次数').toBeNull();
    for (const code of ['FORBIDDEN', 'UNREACHABLE', 'EXPIRED', 'POLICY_MISMATCH', 'NO_CANDIDATE', 'UNKNOWN_NPC', 'UNKNOWN_ANCHOR']) {
      expect(marketCustomerLeaseRetryMs(code, 1), code).toBeNull();
    }
  });

  it('真实租约：这位居民被别的任务借走（比如正在别的店当顾客）→ BUSY，该再借；那边的租约结束以后同一张申请就借得到', () => {
    const market = DEFAULT_LEASE_OWNERS.find((o) => o.id === 'supermarket')!;
    registerLeaseOwner(market);
    const svc = new WorldNpcService();
    const npcId = SUPERMARKET_CUSTOMERS[0]!.npcId;
    svc.prewarm([npcId]);
    expect(leaseRoleOf('supermarket', npcId, RESIDENT_SCHEDULES), '货单上的顾客必须是超市肯借的居民').toBe('customer');
    const request = (taskId: string) => ({
      ...marketCustomerParticipantRequest(
        // 夹具：只用到顾客是谁和任务号（场景发的是会话里的那张工单，字段相同）
        { taskId, job: 'shopping_assistant', difficulty: 1, targets: [], order: { npcId, customerEn: 'Ann', customerZh: '安娜', items: [], spokenLines: [], total: 0, orderId: taskId }, restock: null, contentLost: false, serverTaskId: taskId, picked: new Map(), carried: new Map(), delivered: new Map(), usingTrolley: false } as never,
        { participantPolicyId: 'supermarket' } as never,
      ),
    });
    expect(request('mwork_a').stops).toBe(MARKET_CUSTOMER_STOPS);

    // 别的任务正借着这位居民（任务号不同 → 不幂等，是 BUSY）
    const other = svc.startLease(npcId, { owner: 'supermarket', taskId: 'someone-else', final: 'stay', stops: [...MARKET_CUSTOMER_STOPS] }, OPEN_AT);
    expect(other.ok).toBe(true);
    const busy = svc.requestParticipant(request('mwork_a'), OPEN_AT + 1000);
    expect(busy).toMatchObject({ ok: false, code: 'BUSY' });
    expect(marketCustomerLeaseRetryMs(!busy.ok ? busy.code : '', 1), 'BUSY 该再借').toBe(1000);

    // 那边放人：同一张申请这次借得到（同一张申请重复发是幂等的，不换句柄）
    if (other.ok) svc.endLease(npcId, other.handle);
    const mine = svc.requestParticipant(request('mwork_a'), OPEN_AT + 2000);
    expect(mine).toMatchObject({ ok: true, handle: { npcId, taskId: 'market-customer:' + npcId } });
    if (mine.ok) {
      expect(svc.requestParticipant(request('mwork_a'), OPEN_AT + 2500)).toMatchObject({ ok: true, handle: { serial: mine.handle.serial } });
      svc.endLease(npcId, mine.handle);
    }
  });
});
