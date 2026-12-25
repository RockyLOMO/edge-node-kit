/**
 * 66 号：NPC 动态路线配置（routineId）与通用停站底层能力（stepNpcStop / advanceNpcContact）。
 * - 日程配置：Sam 三段补货班次都带 routineId 'restock'，编排时刻与动作不变，其它班次 / 居民不带；
 * - 接触相位纯计算：按动作 key 重置时钟、reach → contact → release、时长 0 无接触、同 key 重调首帧为 0；
 * - 通用停站：anchorPoint / setDestination / stepNpcActual 现有路径，跨帧接触只触发一次、低帧不漏、
 *   无效站 / 不可达 / 未到 / 走动 / 错误 key / 错误地图不提交、隐藏出口沿用淡出隐去、时长 0 到达即完成。
 */
import { describe, expect, it } from 'vitest';
import { createActorMotion } from '../../../src/core/scene/movement/actorMovement';
import { currentGateRevision } from '../../../src/core/scene/mapRegistry';
import {
  advanceNpcContact,
  npcStopContactPhase,
  stepNpcStop,
  type ActualEnv,
  type NpcActual,
  type NpcStopContact,
  type NpcStopContactPhase,
} from '../../../src/core/scene/actor/npcActual';
import { PORTAL_FADE_SEC, type RoutePlanner } from '../../../src/core/scene/actor/npcRuntime';
import { RESIDENT_SCHEDULES, scheduleOf } from '../../../src/core/scene/actor/npcSchedules';
import { anchorPoint } from '../../../src/core/scene/navigation/worldAnchors';

const DT = 16;
const FADE_MS = PORTAL_FADE_SEC * 1000;

const env = (nowMs: number, dtMs = DT, extra: Partial<ActualEnv> = {}): ActualEnv => ({
  nowMs, dtMs, speed: 140, player: null, ...extra,
});

type Stop = Parameters<typeof stepNpcStop>[2];

function stopConfig(
  map: string,
  at: string,
  activity: Stop['activity'],
  key: string,
  durationMs: number,
  extra: Partial<Stop> = {},
): Stop {
  return { at, activity, map, key, durationMs, ...extra } as Stop;
}

/** 一位站在指定锚点上的在场 NPC（纯手工实际状态，不依赖场景层） */
function actualAt(npcId: string, mapId: string, anchorId: string): NpcActual {
  const p = anchorPoint(mapId, anchorId);
  expect(p, `${mapId}:${anchorId} 锚点存在`).toBeTruthy();
  return {
    npcId,
    mapId,
    motion: createActorMotion({ x: p!.x, y: p!.y }, 'down'),
    stage: 'present',
    alpha: 1,
    fadeLeftMs: 0,
    hiddenAt: null,
    portalTo: null,
    dest: null,
    route: [],
    activity: 'rest',
    seat: null,
    seatPos: null,
    sitK: 0,
    walking: false,
    stuck: null,
    retryAtMs: 0,
    gateRev: currentGateRevision(),
    arrived: false,
    waitingForDoor: false,
    arrivals: 0,
    lastTickMs: 0,
    steppedAtMs: null,
    stallMs: 0,
    stalledReplanned: false,
    collision: null,
    collisionSource: undefined,
  };
}

const NONE = { arrived: false, contact: undefined, firstContact: false, complete: false };

// ───────────────────── 日程配置 ─────────────────────

describe('66 号：日程 routineId 配置', () => {
  it('Sam 三段补货班次都带 routineId "restock"，编排时刻与动作保持不变', () => {
    const sam = scheduleOf('sam');
    expect(sam).toBeTruthy();
    const expectedIds = [
      ...Array.from({ length: 8 }, (_, i) => `restock_${i + 1}`),
      ...Array.from({ length: 12 }, (_, i) => `restock_b_${i + 1}`),
      ...Array.from({ length: 6 }, (_, i) => `restock_c_${i + 1}`),
    ];
    const withRoutine = sam!.entries.filter((e) => e.routineId !== undefined);
    expect(withRoutine.map((e) => e.id)).toEqual(expectedIds);
    expect(withRoutine.every((e) => e.routineId === 'restock')).toBe(true);

    const expectedStarts = [
      ...Array.from({ length: 8 }, (_, i) => 8 * 60 + i * 30),
      ...Array.from({ length: 12 }, (_, i) => 12 * 60 + i * 30),
      ...Array.from({ length: 6 }, (_, i) => 18 * 60 + i * 30),
    ];
    expect(withRoutine.map((e) => e.start)).toEqual(expectedStarts);

    // 原 M06 补货路线（仓库 → 补货车 → 五个货架员工位 → 工作位）原样保留
    const expectedStops = [
      { at: 'm_rack', activity: 'stock', dwell: 16 },
      { at: 'm_trolley', activity: 'stock', dwell: 12 },
      { at: 'm_produce_staff', activity: 'stock', dwell: 14 },
      { at: 'm_grocery_staff', activity: 'stock', dwell: 14 },
      { at: 'm_meat_staff', activity: 'stock', dwell: 14 },
      { at: 'm_seafood_staff', activity: 'stock', dwell: 14 },
      { at: 'm_dairy_staff', activity: 'stock', dwell: 14 },
      { at: 'm_stock_work', activity: 'work' },
    ];
    for (const entry of withRoutine) {
      expect(entry.stops.map((s) => ({ at: s.at, activity: s.activity, ...(s.dwell !== undefined ? { dwell: s.dwell } : {}) }))).toEqual(expectedStops);
    }

    // 同一段日程里其余班次（到岗 / 休息 / 闭店）不带 routineId
    for (const entry of sam!.entries) {
      if (expectedIds.includes(entry.id)) continue;
      expect(entry.routineId, `sam.${entry.id}`).toBeUndefined();
      expect('routineId' in entry).toBe(false);
    }
    expect(sam!.entries.find((e) => e.id === 'arrive')?.start).toBe(7 * 60 + 45);
    expect(sam!.entries.find((e) => e.id === 'break1')?.start).toBe(11 * 60 + 40);
    expect(sam!.entries.find((e) => e.id === 'break2')?.start).toBe(17 * 60 + 40);
    expect(sam!.entries.find((e) => e.id === 'close')?.start).toBe(21 * 60);
  });

  it('只有 Sam 的补货班次带 routineId，其他居民与超市餐饮 / 银行巡场均不带', () => {
    for (const schedule of RESIDENT_SCHEDULES) {
      for (const entry of schedule.entries) {
        if (schedule.npcId === 'sam' && /^restock/.test(entry.id)) {
          expect(entry.routineId).toBe('restock');
        } else {
          expect(entry.routineId, `${schedule.npcId}.${entry.id}`).toBeUndefined();
        }
      }
    }
    // Mia 的餐饮巡场、Owen 的大厅巡查都不带 routineId（不按班次前缀推断）
    expect(scheduleOf('mia')!.entries.some((e) => e.id.startsWith('food_'))).toBe(true);
    expect(scheduleOf('mia')!.entries.some((e) => e.routineId !== undefined)).toBe(false);
    expect(scheduleOf('owen')!.entries.some((e) => e.id.startsWith('round_'))).toBe(true);
    expect(scheduleOf('owen')!.entries.some((e) => e.routineId !== undefined)).toBe(false);
  });
});

// ───────────────────── 接触相位纯计算 ─────────────────────

describe('66 号：advanceNpcContact 接触相位', () => {
  it('0–20% reach、20%–80% contact、80%–100% release，结束为 null；时长 0 始终 null', () => {
    expect(npcStopContactPhase(0, 1000)).toBe('reach');
    expect(npcStopContactPhase(199, 1000)).toBe('reach');
    expect(npcStopContactPhase(200, 1000)).toBe('contact');
    expect(npcStopContactPhase(799, 1000)).toBe('contact');
    expect(npcStopContactPhase(800, 1000)).toBe('release');
    expect(npcStopContactPhase(999, 1000)).toBe('release');
    expect(npcStopContactPhase(1000, 1000)).toBeNull();
    expect(npcStopContactPhase(1200, 1000)).toBeNull();
    expect(npcStopContactPhase(0, 0)).toBeNull();
    expect(npcStopContactPhase(100, 0)).toBeNull();
    expect(npcStopContactPhase(5, -10)).toBeNull();
  });

  it('跨帧累加：同 key 推进相位，封顶后幂等；负 dt 不回退', () => {
    let c = advanceNpcContact(undefined, 'wipe:1', 'clean', 1000, 500);
    expect(c).toEqual({ key: 'wipe:1', activity: 'clean', elapsedMs: 0, durationMs: 1000, phase: 'reach' });
    c = advanceNpcContact(c, 'wipe:1', 'clean', 1000, 199);
    expect(c).toMatchObject({ elapsedMs: 199, phase: 'reach' });
    c = advanceNpcContact(c, 'wipe:1', 'clean', 1000, 1);
    expect(c).toMatchObject({ elapsedMs: 200, phase: 'contact' });
    c = advanceNpcContact(c, 'wipe:1', 'clean', 1000, 599);
    expect(c).toMatchObject({ elapsedMs: 799, phase: 'contact' });
    c = advanceNpcContact(c, 'wipe:1', 'clean', 1000, 1);
    expect(c).toMatchObject({ elapsedMs: 800, phase: 'release' });
    c = advanceNpcContact(c, 'wipe:1', 'clean', 1000, 200);
    expect(c).toMatchObject({ elapsedMs: 1000, phase: null });
    expect(advanceNpcContact(c, 'wipe:1', 'clean', 1000, 500)).toBe(c);
    expect(advanceNpcContact(c, 'wipe:1', 'clean', 1000, -50)).toBe(c);

    const mid = advanceNpcContact(undefined, 'm', 'stock', 1000, 300);
    const held = advanceNpcContact(mid, 'm', 'stock', 1000, 300);
    expect(held.elapsedMs).toBe(300);
    expect(advanceNpcContact(held, 'm', 'stock', 1000, -100)).toBe(held);
  });

  it('换 key / 没有上一帧时重置时钟：首帧 elapsed=0；时长 0 无接触相位', () => {
    const first = advanceNpcContact(undefined, 'a', 'stock', 1000, 700);
    expect(first).toMatchObject({ key: 'a', elapsedMs: 0, phase: 'reach' });
    const progressed = advanceNpcContact(first, 'a', 'stock', 1000, 300);
    expect(progressed).toMatchObject({ elapsedMs: 300, phase: 'contact' });
    const switched = advanceNpcContact(progressed, 'b', 'work', 1000, 500);
    expect(switched).toEqual({ key: 'b', activity: 'work', elapsedMs: 0, durationMs: 1000, phase: 'reach' });
    // 同一个 key 但作为新调用（没有上一帧）重新开始：首帧仍为 0
    expect(advanceNpcContact(undefined, 'a', 'stock', 1000, 500)).toMatchObject({ key: 'a', elapsedMs: 0, phase: 'reach' });

    const zero = advanceNpcContact(undefined, 'zero', 'stock', 0, 500);
    expect(zero).toEqual({ key: 'zero', activity: 'stock', elapsedMs: 0, durationMs: 0, phase: null });
    expect(advanceNpcContact(zero, 'zero', 'stock', 0, 500)).toBe(zero);
    // 换 key 切到时长 0 也不产生接触
    expect(advanceNpcContact(progressed, 'zero', 'stock', 0, 200)).toMatchObject({ key: 'zero', elapsedMs: 0, phase: null });
  });
});

// ───────────────────── 通用停站 stepNpcStop ─────────────────────

describe('66 号：stepNpcStop 通用停站执行', () => {
  it('走动 / 未到不提交；到站首帧 elapsed=0，跨帧经过 reach → contact → release 并结束，firstContact 只触发一次', () => {
    const target = anchorPoint('supermarket', 'm_rack')!;
    const stop = stopConfig('supermarket', 'm_rack', 'stock', 'restock:m_rack:1', 1000);
    const actual = actualAt('sam', 'supermarket', 'm_stock_work');
    let now = 0;
    let previous: NpcStopContact | undefined;
    let arrival: ReturnType<typeof stepNpcStop> | undefined;
    for (let i = 0; i < 200; i++) {
      const result = stepNpcStop(actual, env((now += DT), DT), stop, previous);
      previous = result.contact;
      if (!result.arrived) {
        expect(result).toEqual(NONE);
        continue;
      }
      arrival = result;
      break;
    }
    expect(arrival, '走得到了 m_rack').toBeDefined();
    expect(actual.walking).toBe(false);
    expect(Math.hypot(actual.motion.x - target.x, actual.motion.y - target.y)).toBeLessThanOrEqual(2);
    expect(arrival!.contact).toEqual({ key: stop.key, activity: 'stock', elapsedMs: 0, durationMs: 1000, phase: 'reach' });
    expect(arrival!.firstContact).toBe(false);
    expect(arrival!.complete).toBe(false);

    const phases: Array<NpcStopContactPhase | null> = [];
    let firstContacts = 0;
    let firstContactElapsed = -1;
    let firstContactPhase: NpcStopContactPhase | null | undefined;
    for (let i = 0; i < 120; i++) {
      const result = stepNpcStop(actual, env((now += DT), DT), stop, previous);
      expect(result.arrived).toBe(true);
      previous = result.contact;
      expect(previous).toBeDefined();
      phases.push(previous!.phase);
      if (result.firstContact) {
        firstContacts++;
        firstContactElapsed = previous!.elapsedMs;
        firstContactPhase = previous!.phase;
      }
    }
    expect(firstContacts).toBe(1);
    expect(firstContactElapsed).toBeGreaterThanOrEqual(200);
    expect(firstContactElapsed).toBeLessThan(800);
    expect(firstContactPhase).toBe('contact');
    const firstContactIdx = phases.findIndex((p) => p === 'contact');
    expect(phases.slice(0, firstContactIdx).every((p) => p === 'reach')).toBe(true);
    expect(phases.lastIndexOf('reach')).toBeLessThan(phases.indexOf('contact'));
    expect(phases.lastIndexOf('contact')).toBeLessThan(phases.indexOf('release'));
    expect(phases.lastIndexOf('release')).toBeLessThan(phases.indexOf(null));
    expect(previous).toMatchObject({ key: stop.key, elapsedMs: 1000, phase: null });

    // 完成后重复调用：保持完成、相位仍为 null、不再次触发 firstContact
    const done = previous!;
    const repeated = stepNpcStop(actual, env((now += DT), DT), stop, done);
    expect(repeated).toEqual({ arrived: true, contact: done, firstContact: false, complete: true });
  });

  it('低帧跳过 20%–80% 窗口也不漏 firstContact（仅一次）；时长 0 到达即完成、无接触', () => {
    const stop = stopConfig('supermarket', 'm_rack', 'stock', 'low-frame', 1000);
    const actual = actualAt('sam', 'supermarket', 'm_rack');
    let result = stepNpcStop(actual, env(0, DT), stop, undefined);
    expect(result.arrived).toBe(true);
    expect(result.contact).toMatchObject({ elapsedMs: 0, phase: 'reach' });
    expect(result.firstContact).toBe(false);
    // 一帧从 0 跨到 85%：相位直接到 release，但首次接触必须报出
    result = stepNpcStop(actual, env(1000, 850), stop, result.contact);
    expect(result.contact).toMatchObject({ elapsedMs: 850, phase: 'release' });
    expect(result.firstContact).toBe(true);
    expect(result.complete).toBe(false);
    result = stepNpcStop(actual, env(2000, 200), stop, result.contact);
    expect(result.contact).toMatchObject({ elapsedMs: 1000, phase: null });
    expect(result.firstContact).toBe(false);
    expect(result.complete).toBe(true);

    // 一帧直接跨完整个时长（>20%）：仍只报一次 firstContact
    const actual2 = actualAt('sam', 'supermarket', 'm_rack');
    let jump = stepNpcStop(actual2, env(0, DT), stop, undefined);
    jump = stepNpcStop(actual2, env(1000, 5000), stop, jump.contact);
    expect(jump.contact).toMatchObject({ elapsedMs: 1000, phase: null });
    expect(jump.firstContact).toBe(true);
    expect(jump.complete).toBe(true);
    const after = stepNpcStop(actual2, env(2000, 100), stop, jump.contact);
    expect(after.firstContact).toBe(false);
    expect(after.complete).toBe(true);

    // 时长 0：未到站前不提交；到达即 complete，不产生接触
    const walking = actualAt('sam', 'supermarket', 'm_stock_work');
    const zeroStop = stopConfig('supermarket', 'm_rack', 'stock', 'zero', 0);
    let now = 0;
    let zero = stepNpcStop(walking, env((now += DT), DT), zeroStop, undefined);
    expect(zero).toEqual(NONE);
    expect(walking.walking).toBe(true);
    let sawPartial = false;
    for (let i = 0; i < 200 && !zero.arrived; i++) {
      zero = stepNpcStop(walking, env((now += DT), DT), zeroStop, zero.contact);
      if (!zero.arrived) {
        expect(zero).toEqual(NONE);
      } else if (zero.contact !== undefined || zero.firstContact || !zero.complete) {
        sawPartial = true;
      }
    }
    expect(sawPartial).toBe(false);
    expect(zero).toEqual({ arrived: true, contact: undefined, firstContact: false, complete: true });
    // 重复到达 / 带着旧接触状态：仍清空接触，不触发 firstContact
    expect(stepNpcStop(walking, env((now += DT), DT), zeroStop, undefined)).toEqual({ arrived: true, contact: undefined, firstContact: false, complete: true });
    const stale: NpcStopContact = { key: 'zero', activity: 'stock', elapsedMs: 400, durationMs: 1000, phase: 'contact' };
    expect(stepNpcStop(walking, env((now += DT), DT), zeroStop, stale)).toEqual({ arrived: true, contact: undefined, firstContact: false, complete: true });
  });

  it('切换动作 key 重置接触时钟，首帧 elapsed=0；同 key 新调用首帧也为 0', () => {
    const actual = actualAt('sam', 'supermarket', 'm_rack');
    let now = 0;
    const stopA = stopConfig('supermarket', 'm_rack', 'stock', 'a', 1000);
    let result = stepNpcStop(actual, env((now += DT), DT), stopA, undefined);
    expect(result.arrived).toBe(true);
    expect(result.contact).toMatchObject({ key: 'a', elapsedMs: 0, phase: 'reach' });
    result = stepNpcStop(actual, env((now += DT), 300), stopA, result.contact);
    expect(result.contact).toMatchObject({ key: 'a', elapsedMs: 300, phase: 'contact' });
    expect(result.firstContact).toBe(true);

    // 同一站换成新 key：不继承 a 的 300ms，也不重复计首次接触
    const stopB = stopConfig('supermarket', 'm_rack', 'work', 'b', 1000);
    result = stepNpcStop(actual, env((now += DT), DT), stopB, result.contact);
    expect(result.arrived).toBe(true);
    expect(result.contact).toEqual({ key: 'b', activity: 'work', elapsedMs: 0, durationMs: 1000, phase: 'reach' });
    expect(result.firstContact).toBe(false);
    expect(result.complete).toBe(false);
    result = stepNpcStop(actual, env((now += DT), 250), stopB, result.contact);
    expect(result.contact).toMatchObject({ key: 'b', elapsedMs: 250, phase: 'contact' });
    expect(result.firstContact).toBe(true);
    expect(result.complete).toBe(false);

    // 同一个 key 但重新开始（不传上一帧）：首帧回到 0
    const fresh = stepNpcStop(actual, env((now += DT), 200), stopB, undefined);
    expect(fresh.arrived).toBe(true);
    expect(fresh.contact).toMatchObject({ key: 'b', elapsedMs: 0, phase: 'reach' });
    expect(fresh.firstContact).toBe(false);
    expect(fresh.complete).toBe(false);
  });

  it('无效站、不可达、未到、错误 key / 错误地图都不提交', () => {
    const rack = anchorPoint('supermarket', 'm_rack')!;
    const actual = actualAt('sam', 'supermarket', 'm_rack');
    const base = stopConfig('supermarket', 'm_rack', 'stock', 'k', 1000);
    const arrived = stepNpcStop(actual, env(DT, DT), base, undefined);
    expect(arrived.arrived).toBe(true);
    const destBefore = actual.dest;
    const posBefore = { x: actual.motion.x, y: actual.motion.y };
    const previous = arrived.contact;
    let now = DT;
    const invalid: Stop[] = [
      stopConfig('supermarket', 'm_no_such_anchor', 'stock', 'bad-anchor', 1000),
      stopConfig('nowhere', 'm_rack', 'stock', 'bad-map', 1000),
      // 入座站缺退路 / 退路锚点不存在
      { at: 'b_bench_1_approach', activity: 'sit', map: 'bank', key: 'bad-bench', durationMs: 1000, bench: 'b_bench_1', seat: 1 },
      { at: 'x', activity: 'sit', map: 'bank', key: 'bad-fallback', durationMs: 1000, bench: 'b_bench_1', seat: 1, fallback: 'no_such_fallback' },
    ];
    for (const stop of invalid) {
      const r = stepNpcStop(actual, env((now += DT), DT), stop, previous);
      expect(r, `无效站 ${stop.key}`).toEqual(NONE);
    }
    // 目标与位置都没被无效站改写
    expect(actual.dest).toBe(destBefore);
    expect({ x: actual.motion.x, y: actual.motion.y }).toEqual(posBefore);

    // 同一个 key 指向别的锚点 / 别的地图：拒绝且不覆写已有目标
    const conflictAnchor = stepNpcStop(actual, env((now += DT), DT), stopConfig('supermarket', 'm_trolley', 'stock', 'k', 1000), previous);
    expect(conflictAnchor).toEqual(NONE);
    const conflictMap = stepNpcStop(actual, env((now += DT), DT), stopConfig('town', 't_mayor', 'stock', 'k', 1000), previous);
    expect(conflictMap).toEqual(NONE);
    expect(actual.dest).toBe(destBefore);

    // 规划器返回不可达：一直停着也不提交
    const unreachable = actualAt('sam', 'supermarket', 'm_stock_work');
    const planner: RoutePlanner = { id: 'doc66-unreachable', plan: () => null };
    const blocked = stopConfig('supermarket', 'm_rack', 'stock', 'blocked', 1000);
    for (let i = 0; i < 10; i++) {
      const r = stepNpcStop(unreachable, env((i + 1) * DT, DT, { planner }), blocked, undefined);
      expect(r).toEqual(NONE);
    }
    expect(unreachable.stuck).toBeTruthy();
    expect(unreachable.arrived).toBe(false);

    // actual 身上是别的 key 的到站状态：新 key 重新规划，不继承旧接触 / 首次接触
    const other = actualAt('sam', 'supermarket', 'm_rack');
    other.dest = { key: 'other', mapId: 'supermarket', x: rack.x, y: rack.y, anchorId: 'm_rack', facing: 'up', activity: 'stock', then: 'stay' };
    other.arrived = true;
    const staleContact: NpcStopContact = { key: 'other', activity: 'stock', elapsedMs: 500, durationMs: 1000, phase: 'contact' };
    const switched = stepNpcStop(other, env(DT, DT), stopConfig('supermarket', 'm_rack', 'stock', 'mine', 1000), staleContact);
    expect(switched.contact).toMatchObject({ key: 'mine', elapsedMs: 0, phase: 'reach' });
    expect(switched.firstContact).toBe(false);
    expect(switched.complete).toBe(false);
    expect(other.dest?.key).toBe('mine');

    // 实际所在地图与停站地图不符（即使 dest 对上、arrived 残留为 true）：不提交
    const wrongMap = actualAt('sam', 'town', 't_mayor');
    wrongMap.dest = { key: 'k', mapId: 'supermarket', x: rack.x, y: rack.y, anchorId: 'm_rack', facing: 'up', activity: 'stock', then: 'stay' };
    wrongMap.arrived = true;
    const mismatch = stepNpcStop(wrongMap, env(DT, DT), stopConfig('supermarket', 'm_rack', 'stock', 'k', 1000), undefined);
    expect(mismatch).toEqual(NONE);
  });

  it('隐藏出口沿用现有淡出隐去：到站先 fading_out，真正 hidden 后才 complete，不触发接触', () => {
    const anchor = anchorPoint('supermarket', 'm_exit_out')!;
    const actual = actualAt('sam', 'supermarket', 'm_exit_out');
    const stop = stopConfig('supermarket', 'm_exit_out', 'leave', 'leave-1', 0, { hideAtEnd: true });
    let now = 0;
    let result = stepNpcStop(actual, env((now += DT), DT), stop, undefined);
    expect(result).toEqual({ arrived: true, contact: undefined, firstContact: false, complete: false });
    expect(actual.stage).toBe('fading_out');
    expect(actual.portalTo).toBeNull();
    let completeEarly = false;
    let frames = 0;
    const isHidden = () => actual.stage === 'hidden';
    while (!isHidden() && frames < 100) {
      result = stepNpcStop(actual, env((now += DT), DT), stop, result.contact);
      frames++;
      expect(result.arrived).toBe(true);
      expect(result.contact).toBeUndefined();
      expect(result.firstContact).toBe(false);
      if (!isHidden() && result.complete) completeEarly = true;
    }
    expect(completeEarly).toBe(false);
    expect(actual.stage).toBe('hidden');
    expect(result.complete).toBe(true);
    expect(frames * DT).toBeGreaterThanOrEqual(FADE_MS - DT);
    expect(actual.hiddenAt?.mapId).toBe('supermarket');
    expect(Math.hypot(actual.hiddenAt!.x - anchor.x, actual.hiddenAt!.y - anchor.y)).toBeLessThanOrEqual(1);

    // 隐去完成后重复调用保持 complete，不清空、不重触发接触
    const again = stepNpcStop(actual, env((now += DT), DT), stop, result.contact);
    expect(again).toEqual({ arrived: true, contact: undefined, firstContact: false, complete: true });
  });

  it('入座站复用长椅前站位与 SeatInfo：坐稳后才算到站，时长 0 到位即完成', () => {
    const approach = anchorPoint('bank', 'b_bench_1_approach')!;
    const seat = anchorPoint('bank', 'b_bench_1_seat_1')!;
    const actual = actualAt('grace', 'bank', 'b_bench_1_approach');
    const stop: Stop = {
      at: 'b_bench_1_approach', activity: 'sit', map: 'bank', key: 'sit-bench', durationMs: 0,
      bench: 'b_bench_1', seat: 1, fallback: 'b_visitor_stand',
    };
    let now = 0;
    let result = stepNpcStop(actual, env((now += DT), DT), stop, undefined);
    expect(actual.dest).toMatchObject({
      key: 'sit-bench', mapId: 'bank', anchorId: approach.id,
      seat: { benchId: 'b_bench_1', seat: 1, fallback: 'b_visitor_stand' },
    });
    expect(result.arrived).toBe(false);
    let frames = 0;
    while (!result.arrived && frames < 120) {
      expect(result.complete).toBe(false);
      result = stepNpcStop(actual, env((now += DT), DT), stop, result.contact);
      frames++;
    }
    expect(result.arrived).toBe(true);
    expect(result).toEqual({ arrived: true, contact: undefined, firstContact: false, complete: true });
    expect(actual.sitK).toBe(1);
    expect(Math.hypot(actual.motion.x - seat.x, actual.motion.y - seat.y)).toBeLessThanOrEqual(1e-6);
  });
});
