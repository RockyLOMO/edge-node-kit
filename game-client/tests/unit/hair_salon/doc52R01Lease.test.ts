/**
 * 52 号 R01 / T15：公共 NPC 借调租约（句柄隔离、冲突拒绝 BUSY、无效请求不取消旧租约、同任务幂等、跨 owner 释放拒绝）。
 */
import { describe, expect, it } from 'vitest';
import { WorldNpcService, type LeaseRequest } from '../../../src/ui/scene/actor/worldNpcs';

const at = (minute: number): number => Date.UTC(2026, 11, 9, 0, 0, 0) + (minute - 8 * 60) * 60_000;

describe('52 号 R01 / T15: NPC 借调租约句柄与冲突保护', () => {
  it('不同业务竞争同一实名 NPC 返回 BUSY 且不破坏原租约；无效 start 不取消旧租约；错句柄 extend/end 被拒', () => {
    const svc = new WorldNpcService();
    const t0 = at(10 * 60);
    svc.prewarm(['claire']);

    const marketReq: LeaseRequest = {
      owner: 'supermarket',
      taskId: 'market-task-1',
      final: 'stay',
      stops: [{ mapId: 'supermarket', anchorId: 'm_queue_2', activity: 'queue', facing: 'right' }],
    };
    const r1 = svc.startLease('claire', marketReq, t0);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(r1.handle).toMatchObject({ npcId: 'claire', owner: 'supermarket', taskId: 'market-task-1' });

    // 同任务重复 start 幂等，保持同一租约
    const rDup = svc.startLease('claire', marketReq, t0);
    expect(rDup.ok).toBe(true);
    if (rDup.ok) expect(rDup.handle.serial).toBe(r1.handle.serial);

    // 无效 start 请求（错误锚点）绝不能破坏原有租约
    const invalid = svc.startLease('claire', {
      owner: 'supermarket',
      taskId: 'market-task-2',
      final: 'stay',
      stops: [{ mapId: 'supermarket', anchorId: 'no_such_anchor', activity: 'queue' }],
    }, t0);
    expect(invalid.ok).toBe(false);
    expect(svc.hasLease('claire', t0)).toBe(true);

    // 另一业务方尝试借调同一 NPC 应被拒 BUSY，原租约完好
    const conflict = svc.startLease('claire', {
      owner: 'bank',
      taskId: 'bank-task-1',
      final: 'stay',
      stops: [{ mapId: 'bank', anchorId: 'b_teller_work_1', activity: 'work' }],
    }, t0);
    expect(conflict.ok).toBe(false);
    expect(svc.hasLease('claire', t0)).toBe(true);

    // 另一 owner 或错 taskId 尝试 extend / end 必须被拒绝，不能跨 owner 释放
    const wrongExtend = svc.extendLease('claire', {
      owner: 'bank',
      taskId: 'bank-task-1',
      final: 'leave',
      stops: [{ mapId: 'supermarket', anchorId: 'm_exit_door', activity: 'leave' }],
    }, t0);
    expect(wrongExtend.ok).toBe(false);

    const wrongEnd = svc.endLease('claire', { ...r1.handle, owner: 'bank' });
    expect(wrongEnd).toBe(false);
    expect(svc.hasLease('claire', t0)).toBe(true);

    const staleEnd = svc.endLease('claire', { ...r1.handle, serial: r1.handle.serial + 99 });
    expect(staleEnd).toBe(false);
    expect(svc.hasLease('claire', t0)).toBe(true);

    // 正确句柄释放后，租约清除
    expect(svc.endLease('claire', r1.handle)).toBe(true);
    expect(svc.hasLease('claire', t0)).toBe(false);
  });
});
