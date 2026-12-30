import { afterEach, describe, expect, it, vi } from 'vitest';
import { FASHION_ROLE_IDS } from '../../../../shared/service/service-contracts';
import { readFileSync } from 'node:fs';
import { FASHION_BOUTIQUE_CATALOG, type FashionJob } from '../../../../shared/service/fashionWork';
import type { EconomyProjectionDto } from '../../../../shared/protocol';
import { createFashionSettlementAdapter, fashionSession } from '../../../src/core/service/venues/boutique';
import { registerSceneVenue } from '../../../src/core/service/fourVenuesAdapter';
import { ServiceRegistry } from '../../../src/core/service/serviceRuntime';
import { SceneScope } from '../../../src/ui/scope';
import { createSceneServiceHost } from '../../../src/ui/scene/service/serviceRuntime';
import { scheduleForHours, scheduleOf } from '../../../src/core/scene/actor/npcSchedules';
import { VENUE_HOURS } from '../../../../shared/clock/worldSchedule';

const now = Date.parse('2026-12-20T03:30:00Z');
const scopes: SceneScope[] = [];
afterEach(() => scopes.splice(0).forEach(scope => scope.dispose()));
const issued = (role: FashionJob['role'] = 'boutique_guide') => ({
  jobId: 'server-job', role, customerId: 'chloe', stage: 'issued', issuedAtMs: now,
  expiresAtMs: now + 180000, steps: ['arrival', 'display'], sequence: 0, wage: 90,
} as FashionJob);
const receipt = (fashionJob: FashionJob | null, amount?: number) => ({
  ok: true as const, commandId: 'server-command',
  projection: { fashionJob, serverRevision: 12, serverTimeMs: now + 1000 } as EconomyProjectionDto,
  detail: { creditedAmount: amount },
});
const offline = { ok: false as const, retryable: true, code: 'OFFLINE', offline: true, messageZh: '连接中断' };
function harness() {
  const submit = vi.fn<Parameters<typeof createFashionSettlementAdapter>[0]>();
  const scope = new SceneScope();
  scopes.push(scope);
  const registry = new ServiceRegistry('production');
  registerSceneVenue(registry, 'boutique', createFashionSettlementAdapter(submit));
  const host = createSceneServiceHost({ venueId: 'boutique', scope, registry, initialServerMs: now });
  return { submit, scope, host, session: fashionSession(host) };
}

describe('70 号公共服务运行时与时尚馆工单', () => {
  it('所有工单样衣都来自实际目录，价格、部位与要求一致', () => {
    const { items } = JSON.parse(readFileSync(new URL('../../../public/content/items.json', import.meta.url), 'utf8')) as {
      items: Array<{ id: string; slot: string; price: number; tags?: string[]; outfitTags?: string[] }>;
    };
    const index = new Map(items.map(item => [item.id, item]));
    expect(new Set(FASHION_BOUTIQUE_CATALOG.map(item => item.id)).size).toBe(FASHION_BOUTIQUE_CATALOG.length);
    for (const { id, slot, price, tags } of FASHION_BOUTIQUE_CATALOG) {
      const item = index.get(id);
      expect(item, id).toMatchObject({ slot, price });
      expect([...(item?.tags ?? []), ...(item?.outfitTags ?? [])], id).toEqual(expect.arrayContaining([...tags]));
    }
  });
  it.each(FASHION_ROLE_IDS)('%s 复用同一权威工单，离场保留服务器记录', role => {
    const { host, scope, session, submit } = harness();
    const job = issued(role);
    session.recover(job);
    fashionSession(host).recover(job);
    expect(host.getWorkOrder(job.jobId)?.roleId).toBe(role);
    scope.dispose();
    expect(submit).not.toHaveBeenCalled();
  });
  it('到位才推进，重复点击、断网重试、工资回执和二次结算', async () => {
    const { host, session, submit } = harness();
    const job = issued();
    submit.mockResolvedValueOnce(receipt(job)).mockResolvedValueOnce(offline)
      .mockResolvedValueOnce(receipt({ ...job, stage: 'active', sequence: 1 }))
      .mockResolvedValueOnce(receipt({ ...job, stage: 'ready', sequence: 2 }))
      .mockResolvedValueOnce(offline).mockResolvedValueOnce(receipt(null, 4));
    const first = session.issue(job.role);
    await expect(session.issue(job.role)).rejects.toThrow();
    await first;
    await expect(session.settleCurrent()).rejects.toThrow();
    await expect(session.advance(0)).rejects.toThrow('连接中断');
    expect(host.getWorkOrder(job.jobId)?.authoritativeStage).toBe('issued');
    await session.advance(0);
    expect(submit.mock.calls[1]).toEqual(submit.mock.calls[2]);
    expect(host.getWorkOrder(job.jobId)?.authoritativeStage).toBe('active');
    await session.advance(['dress']);
    await expect(session.settleCurrent()).rejects.toThrow('连接中断');
    expect(session.job?.stage).toBe('ready');
    await expect(session.settleCurrent()).resolves.toMatchObject({ rewardCoins: 4, serverRevision: 12 });
    expect(submit.mock.calls[4]).toEqual(submit.mock.calls[5]);
    expect(session.job).toBeNull();
    await expect(session.settleCurrent()).rejects.toThrow();
    expect(submit).toHaveBeenCalledTimes(6);
  });
  it('明确答错允许改答案，取消不会生成工资', async () => {
    const { session, submit } = harness();
    const job = issued();
    session.recover(job);
    submit.mockResolvedValueOnce({ ...offline, offline: false, retryable: false, code: 'COMMAND_REJECTED', messageZh: '请再试试' })
      .mockResolvedValueOnce(receipt({ ...job, stage: 'active', sequence: 1 }))
      .mockResolvedValueOnce(receipt(null));
    await expect(session.advance(3)).rejects.toThrow('请再试试');
    await session.advance(0);
    expect(submit.mock.calls[0][1]).not.toBe(submit.mock.calls[1][1]);
    await session.cancelCurrent();
    expect(session.job).toBeNull();
    expect(submit.mock.calls.map(([c]) => c.kind)).toEqual(['advance_fashion_work', 'advance_fashion_work', 'cancel_fashion_work']);
  });
  it('宿主按墙钟回收过期工单，只通知一次，不提交工资', async () => {
    const { host, session, submit } = harness();
    const events: string[] = [];
    host.on(e => { if (e.type === 'expired') events.push(e.taskId); });
    session.recover(issued());
    submit.mockResolvedValueOnce(receipt(null));
    host.tick(16, 0);
    host.tick(16, 181000);
    await vi.waitFor(() => expect(events).toEqual(['server-job']));
    host.tick(16, 185000);
    expect(session.job).toBeNull();
    expect(host.listWorkOrders()).toHaveLength(0);
    expect(submit.mock.calls.map(([command]) => command.kind)).toEqual(['cancel_fashion_work']);
  });
  it('丢失取消回执时立即释放工位，宿主用原请求重试，不能重复发薪', async () => {
    const { host, session, submit } = harness();
    session.recover(issued());
    submit.mockResolvedValueOnce(offline).mockResolvedValueOnce(receipt(null));
    await expect(session.cancelCurrent()).rejects.toThrow('连接中断');
    expect(host.listWorkOrders()).toHaveLength(0);
    expect(session.job).toBeNull();
    host.tick(5100);
    await vi.waitFor(() => expect(host.releasedTaskIds.size).toBe(0));
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit.mock.calls[0]).toEqual(submit.mock.calls[1]);
    host.tick(6000);
    expect(submit).toHaveBeenCalledTimes(2);
  });
  it('可可只在到店时已营业的情况下走进展区，店员随公布营业表换班', () => {
    const chloe = scheduleOf('chloe')!;
    const later = { ...VENUE_HOURS, boutique: { openMinute: 11 * 60, closeMinute: 19 * 60 } };
    const trip = (hours: typeof later) => scheduleForHours(chloe, hours).entries.find(entry => entry.id === 'boutique')!.stops;
    expect(trip(VENUE_HOURS).map(s => s.at)).toContain('bt_checkout');
    // 74 号闭店行程：只留户外门口站位与户外橱窗观赏点（均不在 boutique 室内地图），不进入室内展区
    expect(trip(later).map(s => s.at)).toEqual(['door_boutique', 't_fashion_view']);
    expect(trip(later).every(s => s.map !== 'boutique')).toBe(true);
    for (const id of ['iris', 'zoe']) {
      const roster = scheduleForHours(scheduleOf(id)!, later);
      expect(roster.duty).toMatchObject({ mapId: 'boutique', from: 660, to: 1140 });
      expect(roster.entries[0].start).toBe(630);
    }
  });
});
