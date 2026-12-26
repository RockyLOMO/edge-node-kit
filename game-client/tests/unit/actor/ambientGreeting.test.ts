import { describe, expect, it } from 'vitest';
import { AmbientGreetings, greetingAvailable, newGreetingHistory, type GreetingCandidate } from '../../../src/core/scene/actor/ambientGreeting';

const near = (id: string, overrides: Partial<GreetingCandidate> = {}): GreetingCandidate => ({
  id, distance: 61, facingPlayer: false, group: 'morning', eligible: true, relevant: false, ...overrides,
});

describe('optional resident greetings', () => {
  it('protects entry, requires sustained proximity, drops an occluded pass and rearms only beyond 112', () => {
    const gate = new AmbientGreetings(newGreetingHistory(), 0);
    expect(gate.choose(0, [near('a')], false)).toBeNull();
    expect(gate.choose(2999, [near('a')], false)).toBeNull();
    expect(gate.choose(3000, [near('a')], false)?.id).toBe('a');
    expect(gate.choose(4000, [near('a', { distance: 112 })], false)).toBeNull();
    expect(gate.choose(5000, [near('a')], false)).toBeNull();
    gate.choose(5100, [near('a', { distance: 113 })], false);
    gate.choose(5300, [near('a', { eligible: false })], false);
    expect(gate.choose(6000, [near('a')], false)).toBeNull();
    gate.choose(6300, [], false);
    gate.choose(6400, [near('a', { distance: 99 })], false);
    gate.choose(7000, [near('a')], false);
    expect(gate.choose(7399, [near('a')], false)).toBeNull();
    expect(gate.choose(7400, [near('a')], false)?.id).toBe('a');
  });

  it('prioritizes the visible event, facing and stable id, with no later backlog', () => {
    const gate = new AmbientGreetings(newGreetingHistory(), 0);
    const group = [near('c', { distance: 1 }), near('b', { relevant: true }), near('z', { relevant: true, facingPlayer: true }),
      near('a', { relevant: true, facingPlayer: true })];
    gate.choose(3200, group, false);
    expect(gate.choose(3600, group, false)?.id).toBe('a');
    expect(gate.choose(50000, group, false)).toBeNull();
    gate.choose(51000, [], false);
    gate.choose(52000, group, true);
    expect(gate.choose(53000, group, false)).toBeNull();
  });

  it('does not interrupt a walk, starts dwell on arrival and can say goodbye after a real conversation', () => {
    const gate = new AmbientGreetings(newGreetingHistory(), 0);
    gate.choose(3600, [near('a')], false, true);
    expect(gate.choose(4400, [near('a')], false, true)).toBeNull();
    expect(gate.choose(4800, [near('a')], false)).toBeNull();
    expect(gate.choose(5200, [near('a')], false)?.id).toBe('a');
    gate.parting('a', 6600);
    expect(gate.choose(6600, [near('a', { group: 'farewell' })], false)?.group).toBe('farewell');
  });

  it('retains the rolling budget across remounts and charges accepted lines only', () => {
    const history = newGreetingHistory();
    const gate = new AmbientGreetings(history, 0);
    gate.choose(3000, [near('a')], false);
    gate.choose(3400, [near('a')], false);
    expect(history.spoken).toHaveLength(0);
    gate.spoken(4000, near('a'));
    const remount = new AmbientGreetings(history, 5000);
    expect(greetingAvailable(remount.history, 48999, near('b', { group: 'bus' }))).toBe(false);
    expect(greetingAvailable(remount.history, 49000, near('b', { group: 'bus' }))).toBe(true);
    expect(greetingAvailable(history, 93999, near('b'))).toBe(false);
    expect(greetingAvailable(history, 94000, near('b'))).toBe(true);
    expect(greetingAvailable(history, 183999, near('a'))).toBe(false);
    expect(greetingAvailable(history, 184000, near('a'))).toBe(true);
    for (const t of [94000, 149000, 213000]) gate.spoken(t, near(String(t), { group: 'pet' }));
    expect(greetingAvailable(history, 303999, near('b'))).toBe(false);
    expect(greetingAvailable(history, 304000, near('b'))).toBe(true);
  });

  it('74 A07：距离 76/76.1、全局间隔 44.9/45 秒与同一居民 179/180 秒的精确边界', () => {
    const near76 = new AmbientGreetings(newGreetingHistory(), 0);
    near76.choose(3000, [near('a', { distance: 76 })], false);
    expect(near76.choose(3399, [near('a', { distance: 76 })], false)).toBeNull();
    expect(near76.choose(3400, [near('a', { distance: 76 })], false)?.id).toBe('a');

    const over76 = new AmbientGreetings(newGreetingHistory(), 0);
    over76.choose(3000, [near('a', { distance: 76.1 })], false);
    expect(over76.choose(3500, [near('a', { distance: 76.1 })], false)).toBeNull();

    // 全局间隔：history.spoken[0] = 0，改用其它未冷却的居民和组只受全局 45s 约束
    const hGlobal = { spoken: [0], residents: new Map<string, number>(), groups: new Map<string, number>() };
    expect(greetingAvailable(hGlobal, 44_900, near('z', { group: 'other' }))).toBe(false);
    expect(greetingAvailable(hGlobal, 45_000, near('z', { group: 'other' }))).toBe(true);

    // 同一居民间隔：spoken 放远避免触发全局 45s 与 5 分钟 4 次上限干扰，只留居民 180s 冷却
    const hRes = { spoken: [-200_000], residents: new Map([['a', 0]]), groups: new Map<string, number>() };
    expect(greetingAvailable(hRes, 179_000, near('a', { group: 'other' }))).toBe(false);
    expect(greetingAvailable(hRes, 180_000, near('a', { group: 'other' }))).toBe(true);
  });
});
