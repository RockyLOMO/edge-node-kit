import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, NetworkError } from '../../../src/auth/api';
import { PendingActions, type ActionResult } from '../../../src/storage/save/pendingActions';
import { SyncPump, type PumpTransport } from '../../../src/storage/save/syncPump';

function fixture(overrides: Partial<PumpTransport> = {}) {
  const queue = new PendingActions();
  const sent: string[][] = [];
  const calls: string[] = [];
  const pump = new SyncPump(queue, {
    verify: async () => { calls.push('verify'); },
    query: async ids => { calls.push('query'); return ids.map(opId => ({ opId, status: 'applied' })); },
    refresh: async () => { calls.push('refresh'); },
    headerBytes: () => 220,
    settled: async () => { calls.push('settle'); },
    changed: () => undefined,
    send: async batch => {
      calls.push('send');
      sent.push(batch.map(e => e.wire.opId));
      return batch.map(e => ({ opId: e.wire.opId, status: 'applied' }));
    },
    ...overrides,
  });
  const add = (urgent = false) => {
    const entry = queue.add('home', { action: { type: 'petAction' }, keys: [], urgent })!;
    pump.added();
    return entry.wire.opId;
  };
  return { queue, sent, calls, pump, add };
}

describe('角色级调度器', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
  it('无变化不写，普通连续操作最迟五秒，快速动作半秒，32 项立即提交', async () => {
    const f = fixture();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.calls).toEqual([]);
    for (let i = 0; i < 10; i++) { f.add(); await vi.advanceTimersByTimeAsync(500); }
    expect(f.sent.map(ids => ids.length)).toEqual([10]);
    f.add(true);
    await vi.advanceTimersByTimeAsync(499);
    expect(f.sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.sent).toHaveLength(2);
    for (let i = 0; i < 32; i++) f.add();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.sent[2]).toHaveLength(32);
    expect(f.queue.size).toBe(0);
  });
  it('服务端已执行但响应丢失，先验证、查回执、拉变化，再补交后续步骤', async () => {
    let fail = true;
    const ids: string[] = [];
    const f = fixture({ send: async batch => {
      ids.push(...batch.map(e => e.wire.opId));
      if (fail) { fail = false; throw new NetworkError(); }
      return batch.map(e => ({ opId: e.wire.opId, status: 'applied' }));
    } });
    const a = f.add();
    expect(await f.pump.flush()).toBe(false);
    const b = f.add();
    expect(f.queue.size).toBe(2);
    f.pump.resume(); f.pump.resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.calls).toEqual(['verify', 'query', 'refresh', 'settle', 'settle']);
    expect(ids).toEqual([a, b]);
    expect(f.queue.size).toBe(0);
  });
  it('假在线只按退避重试，期间点击不探活，页面隐藏停止重试，未找到的意图沿用原编号', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    let online = false;
    const verify = vi.fn(async () => { if (!online) throw new NetworkError(); });
    const f = fixture({ verify, query: async ids => ids.map(opId => ({ opId, status: 'missing' })) });
    const a = f.add();
    f.queue.actions[0].uncertain = true;
    f.pump.offline();
    for (let i = 0; i < 100; i++) f.add();
    await vi.advanceTimersByTimeAsync(999);
    expect(verify).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(6001);
    expect(verify).toHaveBeenCalledTimes(3);
    f.pump.suspend();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(verify).toHaveBeenCalledTimes(3);
    online = true;
    f.pump.resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.sent.flat()).toHaveLength(101);
    expect(f.sent[0][0]).toBe(a);
    expect(f.queue.size).toBe(0);
  });
  it('相同角色仅一批在途；离场后丢弃晚到响应', async () => {
    let finish!: (results: ActionResult[]) => void;
    const send = vi.fn(() => new Promise<ActionResult[]>(resolve => { finish = resolve; }));
    const f = fixture({ send });
    const a = f.add();
    const run = f.pump.flush();
    await vi.advanceTimersByTimeAsync(0);
    f.add();
    expect(f.pump.flush()).toBe(run);
    expect(send).toHaveBeenCalledTimes(1);
    f.pump.dispose();
    finish([{ opId: a, status: 'applied' }]);
    expect(await run).toBe(false);
    expect(f.calls).toEqual([]);
  });
  it('版本竞争只重算一次，接管后不自动抢回', async () => {
    const send = vi.fn(async () => { throw new ApiError('SAVE_CONFLICT', 409, 'changed'); });
    const f = fixture({ send });
    f.add();
    await f.pump.flush();
    expect(send).toHaveBeenCalledTimes(2);
    expect(f.queue.size).toBe(0);
    const g = fixture({ send: async () => { throw new ApiError('CHARACTER_KICKED', 409, 'taken'); } });
    g.add();
    await g.pump.flush();
    g.pump.resume();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(g.pump.connection).toBe('revoked');
    expect(g.queue.size).toBe(1);
    expect(g.calls).toEqual([]);
  });
  it('专用交易与普通队列串行，先确认前置，再提交，期间到来的新操作按顺序执行', async () => {
    const f = fixture();
    f.add();
    await f.pump.exclusive(async () => { f.calls.push('purchase'); f.add(); });
    await f.pump.flush();
    expect(f.calls).toEqual(['send', 'settle', 'purchase', 'send', 'settle']);
  });
});
