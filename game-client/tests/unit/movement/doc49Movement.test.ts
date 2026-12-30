/**
 * 49 号 §3–4：地面移动意图——双击识别、走跑迟滞、双击强跑、Skip 风格、体力与恢复。
 *
 * 全部用假时钟和空地导航网格量真实位移：
 * - GroundTapRecognizer：间隔 340 毫秒、视口逻辑像素 24 以内才算双击，换图 / 换指针 / 清候选都断开；
 * - runWanted / forceRunBrakeAt：auto 起跑 220、降走 80；forceRun 按初始路径的 25%（12–80）减速；
 * - MoveSession：跑 10 秒见底，停跑 3 秒后每秒回 12.5，回到 40 解锁，不跑 11 秒满值；
 * - PlayerWalker 接入 MoveSession：按剩余路径切换、双击只升级同一移动、跨临界帧按实际时间分段、Skip 不耗体力；
 * - 不接入会话的主角保持 41 号的原行为。
 */
import { describe, expect, it } from 'vitest';
import { build2DNavGrid, type NavGrid, type NavRect2D } from '../../../src/core/home/roomNav';
import { PlayerWalker, stepActorMotion, type WalkRequest } from '../../../src/core/scene/movement/actorMovement';
import { GAIT_COMPAT, effectiveGait, gaitConstraintOf } from '../../../src/core/scene/movement/gaitCompat';
import { ACTOR_JOG_SPEED, ACTOR_WALK_SPEED } from '../../../src/core/scene/navigation/spatialAnchors';
import {
  DOUBLE_TAP_MS,
  DOUBLE_TAP_PX,
  RUN_END_AT,
  STAMINA_COOLDOWN_MS,
  GroundTapRecognizer,
  MoveSession,
  forceRunBrakeAt,
  runWanted,
} from '../../../src/core/scene/movement/movementIntent';

const DT = 10;
// 用户验收的水平跑速独立合同。起跑后按基础速度渐变，跑步段再乘方向倍率。
const RUN_X = ACTOR_JOG_SPEED * 1.1;

function grid(blocked: readonly NavRect2D[] = [], w = 800): NavGrid {
  return build2DNavGrid({ originX: 0, originY: 0, cols: w / 20, rows: 20, cellSize: 20, defaultWalkable: true, blockedRects: blocked });
}

/** 带假时钟的主角：每走一帧时钟先前进 DT 毫秒（这一帧里读到的是帧首的时间，和真实场景一样） */
function hero(w = 800) {
  let now = 1000;
  const session = new MoveSession(() => now);
  const hooks = { starts: 0, runs: [] as boolean[], cancel: 0 };
  const walker = new PlayerWalker({ x: 100, y: 200 }, {
    grid: grid([], w),
    session,
    hooks: {
      onWalkStart: () => void (hooks.starts += 1),
      onRunStart: (_dest, _ring, refused) => void hooks.runs.push(refused),
    },
  });
  /** 和场景一样分派移动，顺便数这次意图有没有被打断 */
  const moveTo = (target: { x: number; y: number }, req: WalkRequest = {}): 'already_in_range' | 'walking' | 'blocked' | 'unreachable' =>
    walker.moveTo(target, { ...req, onCancel: () => void (hooks.cancel += 1) });
  const tick = (ms = DT): void => {
    now += ms;
    walker.tick(ms);
  };
  const run = (seconds: number, each?: (walker: PlayerWalker) => void): void => {
    const ticks = Math.round((seconds * 1000) / DT);
    for (let i = 0; i < ticks; i++) {
      tick();
      each?.(walker);
    }
  };
  /** 一直走到停下，返回用了多少秒 */
  const finish = (each?: (walker: PlayerWalker) => void): number => {
    let t = 0;
    for (let i = 0; i < 200_000 && walker.walking; i++) {
      tick();
      t += DT / 1000;
      each?.(walker);
    }
    return t;
  };
  return { now: () => now, advance: (ms: number) => void (now += ms), session, hooks, walker, moveTo, tick, run, finish };
}

const tap = (x: number, y: number, at: number, map = 'town', pointer = 'touch') => ({ x, y, at, map, pointer });
const perFrame = (speed: number): number => (speed * DT) / 1000;

describe('49 号 §3：双击识别（五张地图的地面入口共用）', () => {
  it('间隔 ≤ 340 毫秒、视口逻辑像素距离 ≤ 24 才是双击；第三下重新从单击算起', () => {
    const r = new GroundTapRecognizer();
    expect(r.tap(tap(100, 100, 0))).toBe('single');
    expect(r.tap(tap(112, 116, 100))).toBe('double');
    expect(r.tap(tap(112, 116, 140))).toBe('single');
    expect(r.tap(tap(112, 116, 160))).toBe('double');
  });

  it('间隔正好 340 毫秒、距离正好 24 像素都算；再宽一点都不算', () => {
    const r = new GroundTapRecognizer();
    expect(r.tap(tap(0, 0, 500)), 'first').toBe('single');
    expect(r.tap(tap(0, DOUBLE_TAP_PX, 500 + DOUBLE_TAP_MS)), 'on both limits').toBe('double');
    expect(r.tap(tap(0, 0, 2000)), 'first').toBe('single');
    expect(r.tap(tap(0, 0, 2000 + DOUBLE_TAP_MS + 1)), '341 ms').toBe('single');
    expect(r.tap(tap(0, 0, 4000)), 'first').toBe('single');
    expect(r.tap(tap(0, DOUBLE_TAP_PX + 0.1, 4100)), '24.1 px').toBe('single');
  });

  it('换地图、换指针类别、时间倒退或没有时间：不算双击；clear() 之后下一击是单击', () => {
    const r = new GroundTapRecognizer();
    r.tap(tap(10, 10, 0, 'town', 'touch'));
    expect(r.tap(tap(12, 10, 100, 'bank', 'touch')), 'other map').toBe('single');
    r.tap(tap(10, 10, 1000, 'town', 'touch'));
    expect(r.tap(tap(12, 10, 1100, 'town', 'mouse')), 'other pointer').toBe('single');
    r.tap(tap(10, 10, 2000));
    expect(r.tap(tap(12, 10, 1990)), 'clock went back').toBe('single');
    r.tap(tap(10, 10, 3000));
    expect(r.tap(tap(12, 10, Number.NaN)), 'no time').toBe('single');
    // 拖了一下镜头 / 点到了人物：候选作废
    r.tap(tap(10, 10, 4000));
    r.clear();
    expect(r.tap(tap(12, 10, 4100)), 'after clear').toBe('single');
    // 鼠标和触摸各自成对，不混着算
    r.clear();
    r.tap(tap(10, 10, 5000, 'town', 'mouse'));
    expect(r.tap(tap(12, 10, 5100, 'town', 'touch'))).toBe('single');
  });
});

describe('49 号 §3.2：走跑迟滞规则', () => {
  it('auto：剩余超过 220 才起跑，已经在跑时降到 80 以下改走', () => {
    expect(runWanted('auto', 220, false, 80)).toBe(false);
    expect(runWanted('auto', 220.5, false, 80)).toBe(true);
    expect(runWanted('auto', 100, true, 80)).toBe(true);
    expect(runWanted('auto', RUN_END_AT, true, 80)).toBe(false);
    // 降到 80 以下改走以后：100 不够重新起跑，要等剩余回到 220 以上
    expect(runWanted('auto', 100, false, 80)).toBe(false);
  });

  it('forceRun：减速阈值 = min(80, max(12, 初始路径 × 0.25))，只看自己的阈值；walkOnly 永远不跑', () => {
    expect(forceRunBrakeAt(400)).toBe(80);
    expect(forceRunBrakeAt(320)).toBe(80);
    expect(forceRunBrakeAt(100)).toBe(25);
    expect(forceRunBrakeAt(20)).toBe(12);
    expect(forceRunBrakeAt(8)).toBe(12);
    expect(runWanted('forceRun', 25.5, false, 25)).toBe(true);
    expect(runWanted('forceRun', 25, false, 25)).toBe(false);
    expect(runWanted('forceRun', 500, false, 25)).toBe(true);
    expect(runWanted('walkOnly', 500, true, 25)).toBe(false);
  });
});

describe('49 号 §4：体力（会话级，假时钟）', () => {
  it('满值 100；只有真的跑动才按每秒 10 扣，扣到 0 上耗尽锁', () => {
    let now = 0;
    const s = new MoveSession(() => now);
    expect(s.stamina(now)).toBe(100);
    expect(s.canRun(now)).toBe(true);
    expect(s.beginRun(now)).toBe(true);
    // 跑着不动（撞墙、等门）：时间过了也不扣
    now += 5000;
    expect(s.stamina(now), 'no displacement, no drain').toBe(100);
    s.drain(4, now);
    expect(s.stamina(now)).toBe(60);
    now += 1000;
    s.drain(6, now);
    expect(s.stamina(now)).toBe(0);
    expect(s.exhausted).toBe(true);
    expect(s.canRun(now)).toBe(false);
    expect(s.beginRun(now), 'locked: a new run does not start').toBe(false);
    expect(s.isRunning).toBe(false);
    expect(s.drain(3, now), 'no negative values').toBe(false);
    expect(s.stamina(now)).toBe(0);
  });

  it('停跑 3 秒后每秒回 12.5：见底后 6.2 秒回到 40 解锁，不跑 11 秒满值，之后不再涨', () => {
    let now = 0;
    const s = new MoveSession(() => now);
    s.beginRun(now);
    s.drain(10, now);
    s.endRun(now);
    now += STAMINA_COOLDOWN_MS - 1;
    expect(s.stamina(now), 'cooldown').toBe(0);
    now += 1 + 1000;
    expect(s.stamina(now)).toBeCloseTo(12.5, 6);
    expect(s.exhausted, 'still locked at 12.5').toBe(true);
    now = 6200;
    expect(s.stamina(now), '3 + 3.2 s').toBeCloseTo(40, 6);
    expect(s.exhausted).toBe(false);
    expect(s.canRun(now)).toBe(true);
    now = 11_000;
    expect(s.stamina(now)).toBe(100);
    now += 60_000;
    expect(s.stamina(now), 'capped').toBe(100);
  });

  it('冷却从最后一次跑动结束算：中途又跑了一下，冷却重新开始；重复读不重复加', () => {
    let now = 0;
    const s = new MoveSession(() => now);
    s.beginRun(now);
    s.drain(4, now);
    s.endRun(now);
    now += 2000;
    s.beginRun(now);
    s.drain(1, now);
    s.endRun(now);
    now += 2500;
    expect(s.stamina(now), '4.5 s after the first stop, 2.5 s after the last one').toBe(50);
    now += 500;
    expect(s.stamina(now)).toBe(50);
    let read = 0;
    for (let i = 0; i < 50; i++) read = s.stamina(now);
    expect(read, 'reading fifty times at the same instant adds nothing').toBe(50);
    now += 2000;
    expect(s.stamina(now)).toBeCloseTo(75, 6);
  });

  it('页面藏了很久：恢复按这段时间算（最多到 100），没走路的时间不会补扣成跑步；时钟往回走不会多给体力', () => {
    let now = 0;
    const s = new MoveSession(() => now);
    s.beginRun(now);
    s.drain(6, now);
    s.endRun(now);
    now += 10 * 60_000;
    expect(s.stamina(now), 'came back after ten minutes').toBe(100);
    s.beginRun(now);
    s.drain(8, now);
    s.endRun(now);
    now += 1000;
    expect(s.stamina(now)).toBe(20);
    now -= 5000;
    expect(s.stamina(now), 'clock went back').toBe(20);
    now += 1999;
    expect(s.stamina(now), 'still inside the cooldown that began one second before the clock jumped').toBe(20);
    now += 2;
    expect(s.stamina(now)).toBeGreaterThan(20);
    expect(s.stamina(now)).toBeLessThan(20.1);
  });

  it('小条的显示状态：跑步或没满才显示；跑步 run、≤ 20 暖色 low、见底 empty；显示值是整数', () => {
    let now = 0;
    const s = new MoveSession(() => now);
    expect(s.view(now)).toEqual({ value: 100, shown: false, tone: 'ok', exhausted: false });
    s.beginRun(now);
    expect(s.view(now).shown, 'running at full stamina').toBe(true);
    expect(s.view(now).tone).toBe('run');
    s.drain(7.96, now);
    expect(s.view(now).value).toBe(20);
    expect(s.view(now).tone).toBe('low');
    s.drain(2.04, now);
    expect(s.view(now)).toMatchObject({ value: 0, shown: true, tone: 'empty', exhausted: true });
    s.endRun(now);
    now += STAMINA_COOLDOWN_MS + 2400;
    // 见底后回到 40 之前一直在「恢复中」：还是 empty 的样子，不是暖色的「有点累」
    expect(s.view(now)).toMatchObject({ value: 30, shown: true, tone: 'empty', exhausted: true });
    now += 800;
    expect(s.view(now)).toMatchObject({ value: 40, shown: true, tone: 'ok', exhausted: false });
  });

  it('风格开关与 reset：默认 normal，切到 skip 后一直在，reset 回到 normal 和满体力', () => {
    const s = new MoveSession(() => 0);
    expect(s.style).toBe('normal');
    s.style = 'skip';
    s.beginRun(0);
    s.drain(10, 0);
    s.reset();
    expect(s.style).toBe('normal');
    expect(s.stamina(0)).toBe(100);
    expect(s.exhausted).toBe(false);
    expect(s.isRunning).toBe(false);
  });
});

describe('49 号 §3：接入 MoveSession 的主角移动', () => {
  it('远跑近走：超过 220 一开始就跑（起步不渐变），剩余降到 80 以下改走，到达后停下计时、回调只一次', () => {
    const h = hero();
    let arrived = 0;
    h.moveTo({ x: 500, y: 200 }, { onArrive: () => void (arrived += 1) });
    expect(h.walker.gait).toBe('run');
    expect(h.session.isRunning).toBe(true);
    h.tick();
    expect(h.walker.pos.x - 100, 'first frame at full run speed').toBeCloseTo(perFrame(RUN_X), 6);
    let switchAt = -1;
    h.finish((w) => {
      if (switchAt < 0 && w.gait === 'walk') switchAt = w.pos.x;
    });
    expect(switchAt).toBeGreaterThan(500 - RUN_END_AT - 6);
    expect(switchAt).toBeLessThan(500 - RUN_END_AT + 6);
    expect(h.walker.walking).toBe(false);
    expect(arrived).toBe(1);
    expect(h.session.isRunning).toBe(false);
    expect(h.walker.pos.x).toBeCloseTo(500, 5);
    // 体力按实际跑步耗时扣除，进入减速区之后不再消耗。
    expect(h.session.stamina(h.now())).toBeCloseTo(100 - (400 - RUN_END_AT) / RUN_X * 10, 5);
  });

  it('220 以内单击只走；正好 220 也不跑', () => {
    const short = hero();
    short.moveTo({ x: 320, y: 200 });
    expect(short.walker.gait).toBe('walk');
    expect(short.session.isRunning).toBe(false);
    short.tick();
    expect(short.walker.pos.x - 100).toBeCloseTo(perFrame(ACTOR_WALK_SPEED), 6);
    const edge = hero();
    edge.moveTo({ x: 320.5, y: 200 });
    expect(edge.walker.gait).toBe('run');
  });

  it('双击升级：第一击的移动还在走，只把意图换成跑——路径和回调不动，不重新分派，不触发取消', () => {
    const h = hero();
    const dispatch = (): 'walking' => {
      throw new Error('must not re-dispatch while the first walk is still going');
    };
    let arrived = 0;
    h.moveTo({ x: 200, y: 200 }, { onArrive: () => void (arrived += 1) });
    expect(h.walker.gait).toBe('walk');
    h.run(0.2);
    expect(h.walker.runNow(dispatch)).toBe('upgraded');
    expect(h.walker.gait).toBe('run');
    expect(h.hooks.runs).toEqual([false]);
    expect(h.hooks.starts, 'no second walk start').toBe(1);
    h.finish();
    expect(arrived).toBe(1);
    expect(h.hooks.cancel).toBe(0);
    expect(h.walker.pos.x).toBeCloseTo(200, 5);
    expect(h.session.stamina(h.now())).toBeLessThan(100);
  });

  it('双击太近：第一击已经走完、人就在目标旁边，什么都不做，不原地跑', () => {
    const h = hero();
    let arrivals = 0;
    h.moveTo({ x: 114, y: 200 }, { onArrive: () => void (arrivals += 1) });
    h.finish();
    expect(arrivals).toBe(1);
    const status = h.walker.runNow((req) => h.moveTo({ x: 114, y: 200 }, req));
    expect(status).toBe('already_in_range');
    expect(h.walker.walking).toBe(false);
    expect(h.walker.jogging).toBe(false);
    expect(h.hooks.runs, 'nothing started').toEqual([]);
    expect(arrivals, 'arrival callback not fired a second time').toBe(1);
  });

  it('第一击已经走完但还有路：第二击按实际剩余路径重新分派成强跑；被墙拦下时如实返回', () => {
    const h = hero();
    h.moveTo({ x: 114, y: 200 });
    h.finish();
    expect(h.walker.runNow((req) => h.moveTo({ x: 480, y: 200 }, req))).toBe('walking');
    expect(h.walker.gait).toBe('run');
    expect(h.hooks.runs).toEqual([false]);
    h.finish();
    // 目标在墙的另一边：不可达就是不可达，不会因为双击就跑起来
    const nav = grid([{ x: 300, y: 0, width: 40, height: 400 }]);
    const runs: boolean[] = [];
    const walker = new PlayerWalker({ x: 100, y: 200 }, {
      grid: nav,
      session: new MoveSession(() => 0),
      hooks: { onRunStart: (_d, _r, refused) => void runs.push(refused) },
    });
    expect(walker.runNow((req) => walker.moveTo({ x: 700, y: 200 }, req))).toBe('unreachable');
    expect(walker.jogging).toBe(false);
    expect(runs).toEqual([]);
  });

  it('双击强跑的减速：按初始路径的 25% 减速到走；只剩十来个单位时干脆不跑', () => {
    const h = hero();
    h.moveTo({ x: 500, y: 200 }, { forceRun: true });
    expect(h.walker.gait).toBe('run');
    let switchAt = -1;
    h.finish((w) => {
      if (switchAt < 0 && w.gait === 'walk') switchAt = w.pos.x;
    });
    expect(switchAt).toBeGreaterThan(500 - forceRunBrakeAt(400) - 6);
    expect(switchAt).toBeLessThan(500 - forceRunBrakeAt(400) + 6);
    // 已经站在 11 个单位外再双击：阈值 12 比路还长，这一程就是走
    h.moveTo({ x: 511, y: 200 }, { forceRun: true });
    expect(h.walker.gait).toBe('walk');
    expect(h.walker.jogging).toBe(false);
    h.finish();
    expect(h.walker.pos.x).toBeCloseTo(511, 5);
  });

  it('体力 10 秒见底：降走、继续走到原目标，回调只一次；恢复到 40 且剩余还超过 220 才重新起跑', () => {
    const h = hero(6000);
    let arrived = 0;
    const segs: string[] = [];
    // 保留 14 秒的两段跑程，避免到达终点提前截断最后的步行恢复窗口。
    const targetX = 3537 + (RUN_X - ACTOR_JOG_SPEED) * 14;
    h.moveTo({ x: targetX, y: 200 }, { onArrive: () => void (arrived += 1) });
    let t = 0;
    let exhaustedAt = -1;
    h.finish((w) => {
      t += DT / 1000;
      if (segs[segs.length - 1] !== w.gait) segs.push(w.gait);
      if (exhaustedAt < 0 && h.session.exhausted) exhaustedAt = t;
    });
    expect(h.walker.walking).toBe(false);
    expect(arrived).toBe(1);
    expect(h.walker.pos.x).toBeCloseTo(targetX, 4);
    expect(exhaustedAt).toBeGreaterThan(9.9);
    expect(exhaustedAt).toBeLessThan(10.1);
    // 跑 → 走 →（冷却 3 秒 + 恢复到 40 的 3.2 秒，剩余还很多）又跑 → 又见底 → 走到
    expect(segs.slice(0, 3)).toEqual(['run', 'walk', 'run']);
    // 两段小跑共约 14 秒，保留最后一段步行恢复窗口，不会第三次起跑
    expect(segs).toEqual(['run', 'walk', 'run', 'walk']);
    expect(h.session.stamina(h.now())).toBeGreaterThan(38);
    expect(h.session.stamina(h.now())).toBeLessThan(55);
  });

  it('见底之后那段路再长也不起跑，直到恢复到 40：恢复的 3 + 3.2 秒里一直在走', () => {
    const h = hero(6000);
    h.moveTo({ x: 3700, y: 200 });
    h.run(10.05);
    expect(h.session.exhausted).toBe(true);
    expect(h.walker.gait).toBe('walk');
    h.run(6.1);
    expect(h.walker.gait, 'still locked').toBe('walk');
    h.run(0.3);
    expect(h.walker.gait, 'unlocked at 40 with a long way to go').toBe('run');
  });

  it('跨临界帧按实际时间分段：只剩 0.05 秒体力时，100 毫秒的一帧 = 跑 0.05 秒 + 走 0.05 秒', () => {
    const h = hero(1200);
    h.session.beginRun(h.now());
    h.session.drain(9.95, h.now());
    h.session.endRun(h.now());
    h.moveTo({ x: 1100, y: 200 });
    expect(h.walker.gait).toBe('run');
    h.tick(100);
    const moved = h.walker.pos.x - 100;
    expect(moved).toBeGreaterThan(ACTOR_WALK_SPEED * 0.1);
    expect(moved).toBeLessThan(RUN_X * 0.1);
    // 跑的 50 毫秒全速 10.56；走的 50 毫秒还在从 192 减速（120 毫秒到 60）
    const slowing = ACTOR_JOG_SPEED - ((ACTOR_JOG_SPEED - ACTOR_WALK_SPEED) * 50) / 120;
    expect(moved).toBeCloseTo(RUN_X * 0.05 + slowing * 0.05, 6);
    expect(h.session.stamina(h.now())).toBe(0);
    expect(h.session.exhausted).toBe(true);
    expect(h.walker.gait).toBe('walk');
    expect(h.walker.walking, 'still walking the rest of the way').toBe(true);
  });

  it('体力不够时双击：这一程只走（恢复以后也不半路起跑），并告诉场景被拒绝了', () => {
    const h = hero(1200);
    h.session.beginRun(h.now());
    h.session.drain(10, h.now());
    h.session.endRun(h.now());
    expect(h.walker.runNow((req) => h.moveTo({ x: 1100, y: 200 }, req))).toBe('walking');
    expect(h.walker.runRefused).toBe(true);
    expect(h.hooks.runs).toEqual([true]);
    expect(h.walker.gait).toBe('walk');
    // 走了 7 秒：早已解锁（≥ 40），剩余也远超 220，但这一程是说好只走的
    h.run(7);
    expect(h.session.exhausted).toBe(false);
    expect(h.walker.gait).toBe('walk');
    expect(h.session.stamina(h.now())).toBeGreaterThan(40);
  });

  it('走途中升级为跑：0.18 秒内从 60 升到水平 211.2；跑途中降走：0.12 秒内回到 60，不会冲过终点', () => {
    const h = hero();
    h.moveTo({ x: 300, y: 200 });
    h.run(0.3);
    expect(h.walker.gait).toBe('walk');
    const before = h.walker.pos.x;
    expect(h.walker.runNow(() => 'walking')).toBe('upgraded');
    h.tick();
    const first = h.walker.pos.x - before;
    expect(first).toBeGreaterThan(perFrame(ACTOR_WALK_SPEED));
    expect(first).toBeLessThan(perFrame(RUN_X));
    expect(first).toBeCloseTo(perFrame((ACTOR_WALK_SPEED + ((ACTOR_JOG_SPEED - ACTOR_WALK_SPEED) * DT) / 180) * 1.1), 6);
    const frames: number[] = [];
    let prev = h.walker.pos.x;
    h.run(0.4, (w) => {
      frames.push(w.pos.x - prev);
      prev = w.pos.x;
    });
    expect(h.walker.gait, 'still running: 25 % of 200 units is far away').toBe('run');
    expect(frames[frames.length - 1], 'after 0.18 s every frame is a full-speed run').toBeCloseTo(perFrame(RUN_X), 6);

    const k = hero();
    k.moveTo({ x: 500, y: 200 });
    const steps: number[] = [];
    let last = k.walker.pos.x;
    k.finish((w) => {
      steps.push(w.pos.x - last);
      last = w.pos.x;
    });
    // 最后一帧是走到终点的那半步，不算；它前面几帧都是满速的走
    for (const step of steps.slice(-5, -1)) expect(step).toBeCloseTo(perFrame(ACTOR_WALK_SPEED), 6);
    expect(k.walker.pos.x).toBeCloseTo(500, 5);
    expect(k.session.isRunning).toBe(false);
  });

  it('取消、姿态锁、传送都给跑步计时收尾：冷却从那一刻开始', () => {
    const a = hero();
    a.moveTo({ x: 600, y: 200 }, { onArrive: () => undefined });
    a.run(1);
    expect(a.session.isRunning).toBe(true);
    a.walker.cancel();
    expect(a.hooks.cancel, 'the interrupted intent reports its cancel once').toBe(1);
    expect(a.session.isRunning).toBe(false);
    expect(a.session.stamina(a.now())).toBeCloseTo(90, 5);
    a.advance(STAMINA_COOLDOWN_MS + 800);
    expect(a.session.stamina(a.now())).toBeCloseTo(100, 5);

    const b = hero();
    b.moveTo({ x: 600, y: 200 });
    b.run(0.5);
    b.walker.setLocked(true);
    expect(b.session.isRunning).toBe(false);
    expect(b.walker.gait).toBe('walk');

    const c = hero();
    c.moveTo({ x: 600, y: 200 });
    c.run(0.5);
    c.walker.setPose(300, 200, 'down');
    expect(c.session.isRunning).toBe(false);
    expect(c.walker.jogging).toBe(false);
    expect(c.walker.pos).toEqual({ x: 300, y: 200 });
  });
});

describe('49 号 §3.1：Skip 风格（人物动作菜单的持续蹦跳开关）', () => {
  it('开着 Skip：近路和远路都是蹦跳步态、步行速度，不耗体力；关掉后下一次移动恢复远跑近走', () => {
    const h = hero(1200);
    h.session.style = 'skip';
    h.moveTo({ x: 1100, y: 200 });
    expect(h.walker.gait).toBe('skip');
    expect(h.walker.skipping).toBe(true);
    expect(h.walker.jogging).toBe(false);
    h.tick();
    expect(h.walker.pos.x - 100, 'skip moves at walking speed').toBeCloseTo(perFrame(ACTOR_WALK_SPEED), 6);
    h.finish();
    expect(h.walker.pos.x).toBeCloseTo(1100, 4);
    expect(h.walker.gait, 'move is over: no skipping flag left behind').toBe('walk');
    expect(h.session.stamina(h.now())).toBe(100);
    expect(h.session.isRunning).toBe(false);
    h.session.style = 'normal';
    h.moveTo({ x: 200, y: 200 });
    expect(h.walker.gait).toBe('run');
  });

  it('开着 Skip 双击：这一程临时改成跑，到达后下一次单击又回到蹦跳', () => {
    const h = hero();
    h.session.style = 'skip';
    h.moveTo({ x: 400, y: 200 });
    h.run(0.2);
    expect(h.walker.runNow(() => 'walking')).toBe('upgraded');
    expect(h.walker.gait).toBe('run');
    expect(h.hooks.runs).toEqual([false]);
    h.finish();
    expect(h.session.stamina(h.now())).toBeLessThan(100);
    h.moveTo({ x: 100, y: 200 });
    expect(h.walker.gait, 'style itself is unchanged').toBe('skip');
  });

  it('开着 Skip 且体力见底时双击：继续蹦跳（不耗体力、照常恢复），只提示这一下跑不了', () => {
    const h = hero(1200);
    h.session.style = 'skip';
    h.session.beginRun(h.now());
    h.session.drain(10, h.now());
    h.session.endRun(h.now());
    h.moveTo({ x: 1100, y: 200 });
    h.run(0.1);
    expect(h.walker.runNow(() => 'walking')).toBe('upgraded');
    expect(h.walker.gait).toBe('skip');
    expect(h.walker.runRefused).toBe(true);
    expect(h.hooks.runs).toEqual([true]);
    // 走了 0.1 + 4 秒：冷却 3 秒，之后 1.1 秒 × 12.5
    h.run(4);
    expect(h.session.stamina(h.now())).toBeCloseTo(13.75, 5);
    expect(h.walker.gait).toBe('skip');
  });

  it('关掉自动小跑的主角：接入会话也不会跑，双击只是提示', () => {
    let now = 0;
    const runs: boolean[] = [];
    const walker = new PlayerWalker({ x: 100, y: 200 }, {
      grid: grid(),
      autoJog: false,
      session: new MoveSession(() => now),
      hooks: { onRunStart: (_d, _r, refused) => void runs.push(refused) },
    });
    expect(walker.moveTo({ x: 700, y: 200 })).toBe('walking');
    expect(walker.gait).toBe('walk');
    for (let i = 0; i < 20; i++) {
      now += DT;
      walker.tick(DT);
    }
    expect(walker.runNow((req) => walker.moveTo({ x: 700, y: 200 }, req))).toBe('walking');
    expect(walker.gait).toBe('walk');
    expect(runs).toEqual([true]);
  });
});

describe('49 号：不接入会话时保持原来的行为', () => {
  it('超过 220 单位分派时就是小跑，一路跑到终点：没有减速阈值，也没有体力', () => {
    const long = new PlayerWalker({ x: 100, y: 200 }, { grid: grid([], 6000) });
    let sawWalk = false;
    long.moveTo({ x: 5100, y: 200 });
    expect(long.gait).toBe('run');
    while (long.walking) {
      long.tick(DT);
      sawWalk ||= long.walking && long.gait === 'walk';
    }
    expect(sawWalk, 'legacy walkers run the whole 5000 units (24 s, longer than the stamina bar)').toBe(false);
    expect(long.gait).toBe('walk');
    expect(long.pos.x).toBeCloseTo(5100, 4);
  });

  it('stepActorMotion 的 speed 覆盖：渐变里的这一步按给定速度走；不给就是固定速度', () => {
    const state = { x: 100, y: 100, facing: 1 as const, facingDir: 'down' as const, path: [{ x: 100, y: 300 }], jogging: true, walkPhase: 0, distanceWalked: 0 };
    stepActorMotion(state, 100, { grid: grid(), walkSpeed: 108, jogSpeed: 184, speed: 120 });
    expect(state.y).toBeCloseTo(112, 6);
    stepActorMotion(state, 100, { grid: grid(), walkSpeed: 108, jogSpeed: 184 });
    expect(state.y).toBeCloseTo(130.4, 6);
    // 不给覆盖值、也不在跑：就是步行速度
    state.jogging = false;
    stepActorMotion(state, 100, { grid: grid(), walkSpeed: 108, jogSpeed: 184 });
    expect(state.y).toBeCloseTo(141.2, 6);
  });
});

describe('57 号 C13：推车 / 补货车禁蹦跳（gaitCompat 兼容表，PlayerWalker 消费）', () => {
  it('57 Lane B: 开着 Skip 偏好拿车：这一程按表降到 walk（想跑照跑 run）、不蹦跳；偏好不动、还车恢复；坐 / 卧 / 乘车锁自由移动', () => {
    const nav = grid();
    let now = 1000;
    const session = new MoveSession(() => now);
    session.style = 'skip';
    for (const action of ['cart', 'trolley'] as const) {
      const walker = new PlayerWalker({ x: 100, y: 200 }, { grid: nav, session });
      walker.setMoveAction(action);
      expect(walker.moveAction).toBe(action);
      walker.moveTo({ x: 250, y: 200 });
      expect(walker.skipping, `${action}: 不蹦跳`).toBe(false);
      expect(walker.gait, `${action}: 有效步态`).toBe('walk');
      expect(walker.gaitLimit).toBe(action);
      expect(walker.motion.gaitLimitedBy).toBe(action);
      expect(session.style, '全局偏好没动').toBe('skip');
      expect(gaitConstraintOf(action)).toBe('no_skip');
      expect(effectiveGait(action, 'skip')).toBe('walk');
      for (let i = 0; i < 10; i++) {
        now += DT;
        walker.tick(DT);
        expect(walker.gait === 'walk' || walker.gait === 'run', `${action}: 任何一帧都不蹦跳`).toBe(true);
      }
      walker.setMoveAction('free');
      expect(walker.skipping, `${action}: 还车恢复蹦跳`).toBe(true);
      expect(walker.gait).toBe('skip');
      expect(walker.gaitLimit).toBeNull();
      expect(walker.motion.gaitLimitedBy).toBeUndefined();
    }
    // 长路（> 220）拿车：自动小跑照旧是 run（跑不是蹦跳，表允许）
    const far = new PlayerWalker({ x: 100, y: 200 }, { grid: nav, session });
    far.setMoveAction('cart');
    far.moveTo({ x: 500, y: 200 });
    expect(far.jogging).toBe(true);
    expect(far.gait).toBe('run');
    for (const locked of ['ride', 'seat', 'lie'] as const) {
      expect(GAIT_COMPAT[locked].locksLocomotion).toBe(true);
      expect(GAIT_COMPAT[locked].allowed).toEqual([]);
    }
  });
});
