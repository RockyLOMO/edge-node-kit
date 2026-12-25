import { describe, expect, it } from 'vitest';
import { ACTION_POLICY, asEquipment, draftFor, policyFor } from '../../../src/storage/save/actionPolicy';
import { encodedBytes, MAX_BATCH_BYTES, MAX_PENDING, MAX_PENDING_BYTES, MAX_PHOTO_BYTES, PendingActions } from '../../../src/storage/save/pendingActions';
import type { Action, SaveData } from '../../../src/core/types';

const draft = (type: string, keys: string[] = [], mergeKey?: string) => ({ action: { type }, keys, mergeKey });
const view = { profile: { characterId: 'c1' } } as SaveData;
describe('角色意图的协议与容量', () => {
  it('每个意图明确分类，服务器结果与任意未知字段都不会作为存档写入客户端队列', () => {
    expect(Object.keys(ACTION_POLICY).length).toBeGreaterThanOrEqual(84);
    expect(() => policyFor({ type: '__proto__' } as unknown as Action)).toThrow();
    expect(() => draftFor({ type: 'visit', scene: 'home' }, view)).toThrow();
    expect(() => draftFor({ type: 'applyEconomyProjection' } as Action, view)).toThrow();
    const intent = draftFor({ type: 'setNickname', nickname: '芽', coins: 999 } as Action, view);
    expect(intent.action).toEqual({ type: 'setNickname', nickname: '芽' });
    expect(asEquipment(draftFor({ type: 'equipBag', bagId: 'b', slot: 'back' }, view).action))
      .toEqual({ kind: 'equip_bag', bagId: 'b', slot: 'back' });
  });
  it('落地位置只合并相邻同物件的未封包操作，失败的试算不改变队列', () => {
    const q = new PendingActions();
    const move = (x: number) => draftFor({ type: 'place', room: 'home', instanceId: 'chair', x, y: 3, z: 0, rotation: 0 }, view);
    for (let i = 0; i < 1000; i++) q.add('home', move(i));
    expect(q.size).toBe(1);
    const first = q.seal(144)[0];
    expect(first.wire.action.x).toBe(999);
    expect(() => q.add('home', move(1000), () => { throw new Error('collision'); })).toThrow();
    expect(q.size).toBe(1);
    q.add('home', move(1001));
    expect(q.size).toBe(2);
    expect(q.actions[1].wire.dependsOn).toEqual([first.wire.opId]);
    expect(first.wire.action.x).toBe(999);
  });
  it('取蛋失败只撤销随后放蛋和做菜，保留椅子。已确认的前序不会被回滚', () => {
    const q = new PendingActions();
    const take = q.add('home', draft('take', ['egg', 'fridge']))!;
    const put = q.add('home', draft('put', ['egg', 'table']))!;
    const cook = q.add('home', draft('cook', ['table']))!;
    const move = q.add('home', draft('move', ['chair']))!;
    expect(put.wire.dependsOn).toEqual([take.wire.opId]);
    expect(cook.wire.dependsOn).toEqual([put.wire.opId]);
    expect(q.settle([{ opId: take.wire.opId, status: 'rejected' }])).toEqual([take, put, cook]);
    expect(q.actions).toEqual([move]);
    expect(q.settle([{ opId: take.wire.opId, status: 'applied' }])).toEqual([]);
  });
  it.each([31, 32, 33])('封包 %i 项，按完整 UTF-8 正文计费，包含批次头与分隔符', count => {
    const q = new PendingActions();
    for (let i = 0; i < count; i++) q.add('home', draft('照料宠物'));
    const meta = { batchId: crypto.randomUUID(), actions: [] };
    const n = encodedBytes(meta);
    expect(q.seal(n)).toHaveLength(Math.min(32, count));
    const exact = MAX_BATCH_BYTES - q.actions[0].bytes - q.actions[1].bytes - 1;
    expect(q.seal(exact)).toHaveLength(2);
    expect(q.seal(exact + 1)).toHaveLength(1);
  });
  it('4095/4096/4097，已满时允许等长合并，拒绝增加项直到低于 70%', () => {
    const q = new PendingActions();
    for (let i = 0; i < MAX_PENDING - 1; i++) q.add('home', draft('tick'));
    expect(q.size).toBe(4095);
    const first = q.actions[0];
    expect(q.add('home', draft('x', ['a'], 'a'))).not.toBeNull();
    let previewed = false;
    expect(q.add('home', draft('y'), () => { previewed = true; })).toBeNull();
    expect(previewed).toBe(false);
    expect(q.add('home', draft('z', ['a'], 'a'))).not.toBeNull();
    expect(q.actions[0]).toBe(first);
    q.settle(q.actions.slice(0, 1200).map(item => ({ opId: item.wire.opId, status: 'applied' })));
    expect(q.full).toBe(true);
    q.settle(q.actions.slice(0, 100).map(item => ({ opId: item.wire.opId, status: 'applied' })));
    expect(q.full).toBe(false);
    expect(q.add('home', draft('y'))).not.toBeNull();
  });
  it('4 MiB 意图空间与 8 张 / 16 MiB 二进制空间互不挤占', () => {
    const q = new PendingActions();
    const blob = new Blob([new Uint8Array(MAX_PHOTO_BYTES / 8)]);
    for (let i = 0; i < 8; i++) expect(q.add('home', { ...draft('photo'), blob })).not.toBeNull();
    expect(q.photos).toBe(8);
    expect(q.add('home', { ...draft('photo'), blob })).toBeNull();
    const large = draft('星'.repeat(20_000));
    while (q.add('home', large)) expect(q.byteLength).toBeLessThanOrEqual(MAX_PENDING_BYTES);
    expect(q.byteLength).toBeGreaterThan(MAX_PENDING_BYTES - MAX_BATCH_BYTES);
    q.settle(q.actions.map(entry => ({ opId: entry.wire.opId, status: 'applied' })));
    expect(q.byteLength).toBe(0);
    expect(q.photos).toBe(0);
    const four = new Blob([new Uint8Array(4 * 1024 * 1024)]);
    for (let i = 0; i < 4; i++) expect(q.add('home', { ...draft('photo'), blob: four })).not.toBeNull();
    expect(q.add('home', { ...draft('photo'), blob: new Blob(['x']) })).toBeNull();
  });
});
