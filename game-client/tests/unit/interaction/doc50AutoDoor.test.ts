/**
 * 50 号 §5：公共自动门——感应、提前开门、保持、关门、防夹、两侧交错、权限锁定，以及路线和等待点。
 */
import { describe, expect, it, afterEach, vi } from 'vitest';
import {
  AUTO_DOOR_DEFAULTS,
  clampToOpening,
  createAutoDoorDef,
  createAutoDoorState,
  doorPassable,
  doorVisualKey,
  doorLineX,
  doorWaitPoint,
  doorWanted,
  isApproachingDoor,
  isInsideDoorway,
  pathCrossesDoor,
  routeThroughDoor,
  stepAutoDoor,
  waitsForDoor,
  DOOR_WAIT_GAP,
  type AutoDoorState,
  type DoorActor,
} from '../../../src/core/scene/interaction/autoDoor';
import { PlayerWalker, stepActorMotion } from '../../../src/core/scene/movement/actorMovement';
import { MoveSession, STAMINA_MAX } from '../../../src/core/scene/movement/movementIntent';
import { GARDEN, HOME_MIN_COL, HOME_TOTAL_COLS } from '../../../src/core/home/room';
import { buildNavGrid } from '../../../src/core/home/roomNav';
import { ACTOR_WALK_SPEED } from '../../../src/core/scene/navigation/spatialAnchors';
import { RoomSimulation } from '../../../src/activities/home/roomSimulation';
import { SceneScope } from '../../../src/ui/scope';
import { SceneRuntime } from '../../../src/ui/scene/sceneRuntime';
import {
  buildHomeEntityRegistry,
  HOME_DOOR_BACK_WALL_ID,
  HOME_DOOR_LEAF_ID,
  HOME_DOOR_OPEN_STATE_KEY,
  HOME_MAP_ID,
  homeDoorLeafDef,
  homeDoorLeafInstance,
} from '../../../src/core/scene/home/homeEntities';
import { canOccupy, sweepMove } from '../../../src/core/scene/navigation/collision';
import { PET_SPECIES_FOOTPRINTS, PLAYER_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import { loadContent } from '../../helpers';

/** 公共默认值测试的独立门：门线 x=800，开口 y 120..240 */
const door = createAutoDoorDef({ id: 'garden_auto_door', x: 800, y1: 120, y2: 240 });
const gardenDoor = createAutoDoorDef({ id: 'garden_auto_door', ...GARDEN.door });
const walk = 108;
const run = 184;
/** 从屋里（左边）朝门走的人 */
const fromInside = (x: number, speed = walk, y = 200): DoorActor => ({ x, y, heading: 1, speed });
const fromGarden = (x: number, speed = walk, y = 200): DoorActor => ({ x, y, heading: -1, speed });
/** 一帧一帧推到条件成立，最多 ms 毫秒；返回用了多少毫秒，没等到返回 -1 */
function until(actors: () => DoorActor[], ok: (s: AutoDoorState) => boolean, ms: number, locked = false, step = 16): { state: AutoDoorState; ms: number } {
  let s = createAutoDoorState();
  for (let t = 0; t <= ms; t += step) {
    if (ok(s)) return { state: s, ms: t };
    s = stepAutoDoor(s, door, actors(), step, locked);
  }
  return { state: s, ms: -1 };
}

describe('50 号 §5：感应', () => {
  it('两侧站定可提前开门，离开时有独立释放距离，门禁优先', () => {
    for (const side of [-1, 1]) {
      const idle = (d: number): DoorActor[] => [{ x: door.x + side * d, y: 200, speed: 0, heading: 0 }];
      expect(doorWanted(door, idle(28))).toBe(true);
      expect(doorWanted(door, idle(32))).toBe(false);
      expect(doorWanted(door, idle(32), true)).toBe(true);
      expect(doorWanted(door, idle(37), true)).toBe(false);
      expect(until(() => idle(28), s => s.phase === 'open', 800).ms).toBeGreaterThan(0);
      expect(until(() => idle(28), s => s.phase === 'open', 800, true).ms).toBe(-1);
    }
  });

  it('默认值：门洞 120、两侧感应 60、开 0.35 秒、关 0.4 秒、无人 2 秒后关；没人时一直关着', () => {
    expect(AUTO_DOOR_DEFAULTS).toEqual({ sensor: 60, nearDistance: 28, releaseDistance: 36, openMs: 350, closeMs: 400, holdMs: 2000, passableAt: 0.6, lead: 12, clearanceHalfWidth: 16 });
    expect(door).toMatchObject({ id: 'garden_auto_door', x: 800, y1: 120, y2: 240 });
    const idle = until(() => [], () => false, 5000);
    expect(idle.state).toEqual({ phase: 'closed', openness: 0, holdLeftMs: 0 });
    expect(doorPassable(idle.state, door)).toBe(false);
  });

  it('走进感应范围才开；朝反方向走、走过了、不在门洞的高度范围里都不开', () => {
    // 不在走的人（速度 0）只有 60 的感应范围；走着的人另有按速度加的提前量（见下一个用例）
    expect(doorWanted(door, [fromInside(800 - 61, 0)])).toBe(false);
    expect(doorWanted(door, [fromInside(800 - 60, 0)])).toBe(true);
    expect(doorWanted(door, [fromGarden(800 + 60, 0)])).toBe(true);
    expect(doorWanted(door, [fromGarden(800 - 40)]), '在院子一侧却朝右走（背对门）').toBe(false);
    expect(doorWanted(door, [{ x: 760, y: 200, heading: 0, speed: 0 }]), '站在感应范围里没在走').toBe(false);
    expect(doorWanted(door, [fromInside(760, walk, 110)]), '在门洞上方').toBe(false);
    expect(doorWanted(door, [fromInside(760, walk, 250)]), '在门洞下方').toBe(false);
    expect(doorWanted(door, [fromInside(760, walk, 120), fromGarden(840, walk, 240)]), '开口两端').toBe(true);
  });

  it('跑步的人提前开门：184 u/s 走 60 u 只要 0.326 秒，短于开门的 0.35 秒，所以按速度加提前量', () => {
    const runnerLead = AUTO_DOOR_DEFAULTS.sensor + (AUTO_DOOR_DEFAULTS.lead * run) / 100;
    expect(runnerLead).toBeCloseTo(82.08, 2);
    expect(isApproachingDoor(door, fromInside(800 - 82, run))).toBe(true);
    expect(isApproachingDoor(door, fromInside(800 - 83, run))).toBe(false);
    expect(isApproachingDoor(door, fromInside(800 - 72, walk))).toBe(true);
    expect(isApproachingDoor(door, fromInside(800 - 74, walk))).toBe(false);
    // 跑到等待点（门前 12u）时门已经全开：从 82u 外起跑要 (82−12)/184 = 0.380 秒，开门只要 0.35 秒
    let s = createAutoDoorState();
    let atWait: AutoDoorState | null = null;
    for (let t = 16; t <= 400; t += 16) {
      const x = 800 - 82 + (run * t) / 1000;
      s = stepAutoDoor(s, door, [fromInside(x, run)], 16);
      if (x >= 788 && !atWait) atWait = s;
    }
    expect(atWait).toMatchObject({ phase: 'open', openness: 1 });
    expect(doorPassable(atWait!, door)).toBe(true);
  });
});

describe('50 号 §5：开、保持、关', () => {
  it('开门 0.35 秒，开到 60% 就能过；人走了以后再开 2 秒，然后用 0.4 秒关上', () => {
    let s = createAutoDoorState();
    let t = 0;
    let passableAt = -1;
    for (; t < 360; t += 16) {
      s = stepAutoDoor(s, door, [fromInside(740)], 16);
      if (passableAt < 0 && doorPassable(s, door)) passableAt = t;
    }
    expect(s).toEqual({ phase: 'open', openness: 1, holdLeftMs: 2000 });
    expect(passableAt).toBeGreaterThanOrEqual(208);
    expect(passableAt).toBeLessThanOrEqual(224);
    // 人走开（不在感应范围里了）
    let closedAt = -1;
    for (t = 0; t < 2600 && closedAt < 0; t += 16) {
      s = stepAutoDoor(s, door, [], 16);
      if (s.phase === 'closed') closedAt = t;
    }
    expect(closedAt).toBeGreaterThanOrEqual(2000 + 400 - 16);
    expect(closedAt).toBeLessThanOrEqual(2000 + 400 + 32);
    expect(s).toEqual({ phase: 'closed', openness: 0, holdLeftMs: 0 });
  });

  it('一直在感应范围里就一直是全开；防夹：关门途中有人进门洞立刻反向打开', () => {
    const held = until(() => [fromInside(740)], (s) => s.openness >= 1, 500);
    let s = held.state;
    for (let t = 0; t < 10_000; t += 16) s = stepAutoDoor(s, door, [fromInside(740)], 16);
    expect(s).toMatchObject({ phase: 'open', openness: 1 });
    // 人走了：先保持 2 秒，再开始关；关到一半（2.3 秒时）有人走到门里
    for (let t = 0; t < 2300; t += 16) s = stepAutoDoor(s, door, [], 16);
    expect(s.phase).toBe('closing');
    expect(s.openness).toBeGreaterThan(0);
    const half = s;
    s = stepAutoDoor(s, door, [{ x: 802, y: 200, heading: 1, speed: walk }], 16);
    expect(s.phase, '立刻反向').toBe('opening');
    expect(s.openness).toBeGreaterThanOrEqual(half.openness);
    const back = until(() => [{ x: 802, y: 200, heading: 1, speed: walk }], (x) => x.openness >= 1, 500);
    expect(back.ms).toBeLessThanOrEqual(400 + 16);
    // 站在门洞里不动（heading 0）也算有人在门里，不会关
    expect(isInsideDoorway(door, { x: 805, y: 180, heading: 0, speed: 0 })).toBe(true);
    expect(doorWanted(door, [{ x: 805, y: 180, heading: 0, speed: 0 }])).toBe(true);
  });

  it('两侧同时有人、交错通过：只要有一个人还需要，门就不关', () => {
    const script: Array<[number, DoorActor[]]> = [
      [0, [fromInside(760)]],
      [300, [fromInside(760), fromGarden(850)]],
      [700, [{ x: 800, y: 190, heading: 1, speed: walk }, fromGarden(830)]],
      [1200, [{ x: 812, y: 190, heading: 1, speed: walk }, { x: 790, y: 210, heading: -1, speed: walk }]],
      [1700, [{ x: 790, y: 210, heading: -1, speed: walk }]],
      [2200, []],
    ];
    let s = createAutoDoorState();
    let closedAt = -1;
    for (let t = 0; t < 6000; t += 16) {
      let actors: DoorActor[] = [];
      for (const [at, list] of script) if (t >= at) actors = list;
      s = stepAutoDoor(s, door, actors, 16);
      // 有人要用的那段时间里门一直开着（0.35 秒开完）；最后一个人走开后 2 秒 + 0.4 秒才关上
      if (t >= 400 && t < 2200 + 2000) expect(s.openness, `t=${t}`).toBe(1);
      if (t >= 2200 + 2000 + 400 + 32) expect(s.phase, `t=${t}`).toBe('closed');
      if (closedAt < 0 && t >= 2200 && s.phase === 'closed') closedAt = t;
    }
    expect(closedAt).toBeGreaterThan(2200 + 2000);
    expect(closedAt).toBeLessThanOrEqual(2200 + 2000 + 400 + 16);
  });

  it('被权限锁住：不感应、开着也关；但门洞里还有人时不关，等他出去', () => {
    const opened = until(() => [fromInside(740)], (s) => s.openness >= 1, 500).state;
    let s = opened;
    for (let t = 0; t < 1000; t += 16) s = stepAutoDoor(s, door, [{ x: 804, y: 200, heading: 1, speed: walk }], 16, true);
    expect(s, '门里有人：不动').toEqual(opened);
    for (let t = 0; t < 600; t += 16) s = stepAutoDoor(s, door, [fromInside(760)], 16, true);
    expect(s).toEqual({ phase: 'closed', openness: 0, holdLeftMs: 0 });
    expect(stepAutoDoor(createAutoDoorState(), door, [fromInside(760)], 1000, true).phase).toBe('closed');
  });

  it('推法不影响结果：16 毫秒一帧和 100 毫秒一帧，开门用的时间一样；画面 key 按 5% 一格', () => {
    const a = until(() => [fromInside(740)], (s) => s.openness >= 1, 1000, false, 16).ms;
    let s = createAutoDoorState();
    let t = 0;
    for (; t < 1000 && s.openness < 1; t += 100) s = stepAutoDoor(s, door, [fromInside(740)], 100);
    expect(t).toBe(400);
    expect(a).toBeLessThanOrEqual(368);
    expect(doorVisualKey({ phase: 'opening', openness: 0.23, holdLeftMs: 0 })).toBe('opening:5');
    expect(doorVisualKey({ phase: 'opening', openness: 0.26, holdLeftMs: 0 })).toBe('opening:5');
    expect(doorVisualKey({ phase: 'opening', openness: 0.28, holdLeftMs: 0 })).toBe('opening:6');
  });
});

describe('50 号 §5：等门（小屋那一帧的真实顺序：先定走不走，再推门）', () => {
  function walkerAt(x: number): { walker: PlayerWalker; session: MoveSession; now: () => void } {
    let now = 0;
    const nav = buildNavGrid(new Map(), [], { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
    const session = new MoveSession(() => now);
    return { walker: new PlayerWalker({ x, y: 200 }, { grid: nav, session, autoJog: false }), session, now: () => (now += 16) };
  }
  const actorOf = (w: PlayerWalker): DoorActor => ({ x: w.pos.x, y: w.pos.y, heading: w.motion.path.length ? 1 : 0, speed: ACTOR_WALK_SPEED });

  it('规则：剩下的路要穿门、门没开够、人已到门前，三个都成立才等', () => {
    const closed = createAutoDoorState();
    const half = { phase: 'opening', openness: 0.3, holdLeftMs: 0 } as AutoDoorState;
    expect(waitsForDoor(door, closed, { x: 776, y: 200 }, [{ x: 900, y: 200 }])).toBe(true);
    expect(waitsForDoor(door, closed, { x: 777, y: 200 }, [{ x: 900, y: 200 }]), '还在门外 23').toBe(true);
    expect(waitsForDoor(door, closed, { x: 775, y: 200 }, [{ x: 900, y: 200 }]), `离门线超过 ${DOOR_WAIT_GAP}`).toBe(false);
    expect(waitsForDoor(door, half, { x: 776, y: 200 }, [{ x: 900, y: 200 }])).toBe(true);
    expect(waitsForDoor(door, { ...half, openness: AUTO_DOOR_DEFAULTS.passableAt }, { x: 776, y: 200 }, [{ x: 900, y: 200 }]), '开到能过了').toBe(false);
    expect(waitsForDoor(door, closed, { x: 776, y: 200 }, []), '没有路').toBe(false);
    expect(waitsForDoor(door, closed, { x: 776, y: 200 }, [{ x: 760, y: 300 }]), '这条路不穿门').toBe(false);
    expect(waitsForDoor(door, closed, { x: 824, y: 200 }, [{ x: 900, y: 200 }]), '已经过来了、还要往前走').toBe(false);
  });

  it('从厨房走到院子：门没开够时在门前等（不前进、不扣体力、不算到达），开够了才过门线，然后走到位', () => {
    const { walker, session: stamina, now } = walkerAt(768);
    let arrived = 0;
    expect(walker.moveTo({ x: 900, y: 200 }, { onArrive: () => (arrived += 1) })).toBe('walking');
    let state = createAutoDoorState();
    let held = 0;
    let crossedAt = -1;
    let crossedOpen = -1;
    let lastWantedAt = 0;
    let clock = 0;
    const frame = (): number => {
      const t = clock;
      clock += 16;
      now();
      return t;
    };
    while (walker.walking && clock < 4000) {
      const t = frame();
      const before = walker.pos.x;
      const hold = waitsForDoor(door, state, walker.pos, walker.motion.path);
      const moved = walker.tick(hold ? 0 : 16);
      if (hold) {
        held += 1;
        expect(moved).toBe(false);
        expect(walker.pos.x).toBe(before);
        expect(arrived).toBe(0);
      }
      if (before < door.x && walker.pos.x >= door.x) {
        crossedAt = t;
        crossedOpen = state.openness;
      }
      state = stepAutoDoor(state, door, [actorOf(walker)], 16);
      if (doorWanted(door, [actorOf(walker)], state.phase === 'open' || state.phase === 'opening')) lastWantedAt = t;
    }
    expect(clock, '140 的路加上等门，不到 3 秒走到').toBeLessThan(3000);
    expect(held, '门从关到能过要 0.21 秒，人从 760 走到 776 只要 0.15 秒，中间要等').toBeGreaterThan(0);
    expect(crossedAt).toBeGreaterThan(0);
    expect(crossedOpen).toBeGreaterThanOrEqual(AUTO_DOOR_DEFAULTS.passableAt);
    expect(arrived).toBe(1);
    expect(walker.pos.x).toBeCloseTo(900, 0);
    expect(stamina.stamina(0)).toBe(STAMINA_MAX);
    // 人走出门洞（离门线 16）以后门不再为他开：从那一刻起保持 2 秒、再花 0.4 秒关上
    let closedAt = -1;
    while (clock < 8000 && closedAt < 0) {
      const t = frame();
      if (state.phase === 'closed') closedAt = t;
      else state = stepAutoDoor(state, door, [actorOf(walker)], 16);
    }
    expect(closedAt - lastWantedAt).toBeGreaterThanOrEqual(AUTO_DOOR_DEFAULTS.holdMs);
    expect(closedAt - lastWantedAt).toBeLessThanOrEqual(AUTO_DOOR_DEFAULTS.holdMs + AUTO_DOOR_DEFAULTS.closeMs + 32);
    const releaseMs = door.releaseDistance * 1000 / actorOf(walker).speed;
    expect(Math.abs(lastWantedAt - crossedAt - releaseMs), '离开释放范围后无人感应，误差不超过两个 tick').toBeLessThanOrEqual(32);
  });

  it('步进本身：这一帧没有时间就不前进，也不算到达（有路的时候 arrived 必须是 false）', () => {
    const { walker } = walkerAt(760);
    walker.moveTo({ x: 900, y: 200 });
    const m = walker.motion;
    const before = { x: m.x, y: m.y, path: m.path.length };
    expect(stepActorMotion(m, 0, {})).toEqual({ moved: 0, arrived: false });
    expect(stepActorMotion(m, -5, {})).toEqual({ moved: 0, arrived: false });
    expect(walker.tick(0)).toBe(false);
    expect(m.path.length).toBe(before.path);
    expect([m.x, m.y]).toEqual([before.x, before.y]);
    expect(walker.walking).toBe(true);
  });
});

describe('50 号 §5：路线、等待点和开口', () => {
  it('一段路穿不穿门：只有跨过门线并且落在开口 y 范围里才算', () => {
    expect(pathCrossesDoor(door, { x: 760, y: 200 }, { x: 840, y: 210 })).toBe(true);
    expect(pathCrossesDoor(door, { x: 840, y: 200 }, { x: 760, y: 200 })).toBe(true);
    expect(pathCrossesDoor(door, { x: 760, y: 100 }, { x: 840, y: 100 }), '墙的位置（开口上方）').toBe(false);
    expect(pathCrossesDoor(door, { x: 760, y: 300 }, { x: 840, y: 330 }), '开口下方').toBe(false);
    expect(pathCrossesDoor(door, { x: 700, y: 200 }, { x: 760, y: 240 })).toBe(false);
    expect(pathCrossesDoor(door, { x: 760, y: 120 }, { x: 840, y: 120 })).toBe(true);
    expect(pathCrossesDoor(door, { x: 760, y: 240 }, { x: 840, y: 240 })).toBe(true);
  });

  it('整条路：起点加各个路径点，任何一段穿门都算', () => {
    expect(routeThroughDoor(door, { x: 600, y: 300 }, [{ x: 760, y: 300 }, { x: 760, y: 200 }, { x: 900, y: 200 }])).toBe(true);
    expect(routeThroughDoor(door, { x: 600, y: 300 }, [{ x: 760, y: 300 }, { x: 760, y: 340 }])).toBe(false);
    expect(routeThroughDoor(door, { x: 600, y: 300 }, [])).toBe(false);
  });

  it('门线数学：院门沿斜门线对准 y=200 的步道和等待点；doorLineX 兼容竖直与斜线', () => {
    expect(GARDEN.door).toEqual({ x: 1244, y1: 140, y2: 260, slant: 0.2, openMs: 520, closeMs: 590, passableAt: 0.6, indoorWaitX: 1228, outdoorWaitX: 1260 });
    expect(GARDEN.partitionWidth).toBe(10);
    expect(doorLineX(GARDEN.door, 140)).toBeCloseTo(1232, 6);
    expect(doorLineX(GARDEN.door, 200)).toBeCloseTo(1244, 6);
    expect(doorLineX(GARDEN.door, 260)).toBeCloseTo(1256, 6);
    expect(GARDEN.path[0]).toEqual({ x: 1244, y: 200 });
    // 等待点从同一条斜门线在 y=200 派生：各离门线 16u
    expect(GARDEN.door.indoorWaitX).toBeCloseTo(doorLineX(GARDEN.door, 200) - 16, 6);
    expect(GARDEN.door.outdoorWaitX).toBeCloseTo(doorLineX(GARDEN.door, 200) + 16, 6);
    expect(doorLineX(door, 120)).toBe(800);
    expect(doorLineX(door, 200)).toBe(800);
    expect(doorLineX(door, 240)).toBe(800);
    expect(doorLineX({ ...door, slant: undefined }, 210)).toBe(800);
    const slanted = { ...door, slant: 0.2 };
    expect(doorLineX(slanted, 180)).toBeCloseTo(800, 6);
    expect(doorLineX(slanted, 120)).toBeCloseTo(788, 6);
    expect(doorLineX(slanted, 240)).toBeCloseTo(812, 6);
    // 斜门同样走同一套 doorLineX 数学：等待点在斜门线一侧，穿门判定按斜线求交
    expect(doorWaitPoint(slanted, { x: 740, y: 200 })).toEqual({ x: doorLineX(slanted, 200) - 12, y: 200 });
    expect(doorWaitPoint(slanted, { x: 900, y: 200 })).toEqual({ x: doorLineX(slanted, 200) + 12, y: 200 });
    expect(doorWaitPoint(slanted, { x: 790, y: 100 })).toEqual({ x: doorLineX(slanted, 130) + 12, y: 130 });
    expect(pathCrossesDoor(slanted, { x: 760, y: 180 }, { x: 840, y: 180 })).toBe(true);
    expect(pathCrossesDoor(slanted, { x: 760, y: 100 }, { x: 840, y: 100 })).toBe(false);
    expect(pathCrossesDoor(slanted, { x: 760, y: 130 }, { x: 840, y: 230 })).toBe(true);
  });

  it('小屋院门按 520 ms 打开、590 ms 关闭，过门开度依旧是 60%', () => {
    const approach = [fromInside(1180)];
    const beforePass = stepAutoDoor(createAutoDoorState(), gardenDoor, approach, 311);
    expect(beforePass.phase).toBe('opening');
    expect(doorPassable(beforePass, gardenDoor)).toBe(false);
    const afterPass = stepAutoDoor(beforePass, gardenDoor, approach, 2);
    expect(doorPassable(afterPass, gardenDoor)).toBe(true);
    const almostOpen = stepAutoDoor(afterPass, gardenDoor, approach, 206);
    expect(almostOpen.phase).toBe('opening');
    const open = stepAutoDoor(almostOpen, gardenDoor, approach, 2);
    expect(open.phase).toBe('open');
    const closing = stepAutoDoor(open, gardenDoor, [], gardenDoor.holdMs);
    expect(closing.phase).toBe('closing');
    const almostClosed = stepAutoDoor(closing, gardenDoor, [], 589);
    expect(almostClosed.phase).toBe('closing');
    expect(stepAutoDoor(almostClosed, gardenDoor, [], 2).phase).toBe('closed');
  });

  it('等待点在门线的前一侧、开口范围里；开口把路线的高度夹在 130..230', () => {
    expect(doorWaitPoint(door, { x: 740, y: 200 })).toEqual({ x: 788, y: 200 });
    expect(doorWaitPoint(door, { x: 900, y: 205 })).toEqual({ x: 812, y: 205 });
    expect(doorWaitPoint(door, { x: 740, y: 100 })).toEqual({ x: 788, y: 130 });
    expect(doorWaitPoint(door, { x: 740, y: 300 })).toEqual({ x: 788, y: 230 });
    expect(clampToOpening(door, 125)).toBe(130);
    expect(clampToOpening(door, 180)).toBe(180);
    expect(clampToOpening(door, 239)).toBe(230);
  });
});

/**
 * 57 号 M2-4（Lane C）：小屋那扇自动门的门叶是一个 collider（disabledWhenStateKey = 'open'）：关着挡人、开够就不挡。
 * 它和门的开合状态绑在一起，动画和碰撞在同一个 commit 里落地。
 */
describe('57 号：门叶 collider 跟着门的开合（小屋院门）', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  const stubDomGlobals = (): void => {
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('document', { documentElement: { dataset: {} } });
  };
  const NOOP = { onBubble: () => undefined, onBubblePop: () => undefined, onBallKick: () => undefined };
  const leafActive = (sim: RoomSimulation): boolean =>
    sim.entityGeometry.getResolved(HOME_DOOR_LEAF_ID)!.colliders.length > 0;
  const leafState = (sim: RoomSimulation): boolean | undefined =>
    sim.entityGeometry.listInstances(HOME_MAP_ID).find((i) => i.instanceId === HOME_DOOR_LEAF_ID)?.state?.[HOME_DOOR_OPEN_STATE_KEY] as boolean | undefined;

  it('双扇关闭时沿共同门线封住 2u 厚的开口；两侧都有可站的门户等待锚点', () => {
    stubDomGlobals();
    const content = loadContent();
    const scope = new SceneScope();
    const sim = new RoomSimulation(scope, content.furniture, [], true, NOOP, true, { point: { x: 1180, y: 200 }, petPoint: { x: 1140, y: 300 }, facing: 'down', zoneId: 'kitchen' });
    try {
      const registry = sim.entityGeometry;
      expect(leafState(sim), '门关着：state.open = false').toBe(false);
      expect(homeDoorLeafDef().colliders[0]!.shape, '两扇关闭时的碰撞原点为门洞中心 (1244,200)，横向厚 2u').toEqual({
        kind: 'polygon',
        points: [
          { x: -13, y: -60 },
          { x: -11, y: -60 },
          { x: 13, y: 60 },
          { x: 11, y: 60 },
        ],
      });
      const leaf = registry.getResolved(HOME_DOOR_LEAF_ID)!.colliders[0]!;
      expect(leaf.aabb).toEqual({ minX: 1231, minY: 140, maxX: 1257, maxY: 260 });
      expect(leaf.shape, '世界形状：上沿 y=140 x1231..1233，下沿 y=260 x1255..1257，每个高度横向厚 2u').toEqual({
        kind: 'polygon',
        points: [
          { x: 1231, y: 140 },
          { x: 1233, y: 140 },
          { x: 1257, y: 260 },
          { x: 1255, y: 260 },
        ],
      });
      expect([...leaf.blocks].sort()).toEqual(['npc', 'pet', 'player']);
      const colliders = registry.queryMapColliders(HOME_MAP_ID);
      const through = sweepMove({ x: 1220, y: 200 }, { x: 60, y: 0 }, PLAYER_FOOTPRINT, colliders);
      expect(through.blocked).toBe(true);
      expect(through.hitInstanceIds).toContain(HOME_DOOR_LEAF_ID);
      // 撞到斜门叶后沿斜边滑了一点（y 增大），但身体中心始终留在门线的屋里一侧
      expect(through.pos.x).toBeLessThan(doorLineX(GARDEN.door, through.pos.y));
      expect(canOccupy(through.pos, PLAYER_FOOTPRINT, colliders), '滑移后的落点合法，不压门叶').toBe(true);
      // 门线两侧的等待站位放得下一个身位。
      expect(sweepMove({ x: 1220, y: 200 }, { x: -10, y: 0 }, PLAYER_FOOTPRINT, colliders).blocked).toBe(false);
      const anchors = registry.getResolved(HOME_DOOR_LEAF_ID)!.anchors;
      const approach = anchors.find((a) => a.id === 'approach')!.point;
      const approachOutdoor = anchors.find((a) => a.id === 'approach_outdoor')!.point;
      expect(approach).toEqual({ x: 1228, y: 200 });
      expect(approachOutdoor).toEqual({ x: 1260, y: 200 });
      expect(canOccupy(approach, PLAYER_FOOTPRINT, colliders), '室内等待锚点可站').toBe(true);
      expect(canOccupy(approachOutdoor, PLAYER_FOOTPRINT, colliders), '室外等待锚点可站').toBe(true);
      expect(anchors.find((a) => a.id === 'portal')).toMatchObject({ kind: 'portal', point: { x: 1244, y: 200 } });
      // 59 号 R6：前门的门户锚点也登记了（门槛 + 门外站位 = CORE_MAP_REGISTRY 的 home_front_door）
      const front = registry.getResolved('home:front-door-threshold:0')!;
      expect(front.anchors.find((a) => a.id === 'portal')!.point).toEqual({ x: 720, y: 146 });
      expect(front.anchors.find((a) => a.id === 'approach')!.point).toEqual({ x: 720, y: 186 });
    } finally {
      sim.dispose();
      scope.dispose();
    }
  });

  it('斜门叶挡住不同高度的玩家和鸭子，紧贴门叶侧边合法，门叶两端与墙体相接', () => {
    const registry = buildHomeEntityRegistry({ defs: new Map(), placed: [], extendedHome: true });
    const leafColliders = registry.updateInstance(homeDoorLeafInstance(false)).colliders;
    const allColliders = registry.queryMapColliders(HOME_MAP_ID);
    const wall = registry.getResolved('home:garden_door_wall:0')!;
    const wallCollider = wall.colliders[0]!;
    const backWall = registry.getResolved(HOME_DOOR_BACK_WALL_ID)!.colliders[0]!;

    // 玻璃门叶和门下隔墙共用斜轨。垂直后墙在门洞北端与玻璃相接。
    expect(leafColliders[0]!.aabb).toEqual({ minX: 1231, minY: 140, maxX: 1257, maxY: 260 });
    expect(wallCollider.aabb).toEqual({ minX: 1251, minY: 260, maxX: 1281, maxY: 360 });
    expect(backWall.aabb).toEqual({ minX: 1227, minY: 120, maxX: 1237, maxY: 140 });
    const leafShape = leafColliders[0]!.shape;
    const wallShape = wallCollider.shape;
    expect(leafShape.kind).toBe('polygon');
    expect(wallShape.kind).toBe('polygon');
    const sliceAt = (shape: typeof leafShape, y: number): [number, number] => {
      if (shape.kind !== 'polygon') return [NaN, NaN];
      const xs = shape.points.filter((p) => Math.abs(p.y - y) < 1e-6).map((p) => p.x);
      return [Math.min(...xs), Math.max(...xs)];
    };
    expect(sliceAt(leafShape, 140)).toEqual([1231, 1233]);
    expect(sliceAt(leafShape, 260)).toEqual([1255, 1257]);
    expect(sliceAt(wallShape, 260)).toEqual([1251, 1261]);
    const backSeam = { x: 1232, y: 140 };
    expect(canOccupy(backSeam, PLAYER_FOOTPRINT, leafColliders), '玻璃上沿接缝挡人').toBe(false);
    expect(canOccupy(backSeam, PLAYER_FOOTPRINT, [backWall]), '垂直后墙接缝挡人').toBe(false);
    const seam = { x: 1256, y: 260 };
    expect(canOccupy(seam, PLAYER_FOOTPRINT, leafColliders), '门叶下沿接缝处挡人').toBe(false);
    expect(canOccupy(seam, PLAYER_FOOTPRINT, [wallCollider]), '隔墙上沿接缝处挡人').toBe(false);
    // 摆放占地仍是旧 40 格位（x1240..1280, y240..360），只用于禁摆
    const placement = wall.placement[0]!;
    if (placement.kind !== 'polygon') throw new Error('隔墙 placement 应为多边形');
    const px = placement.points.map((p) => p.x);
    const py = placement.points.map((p) => p.y);
    expect([Math.min(...px), Math.max(...px), Math.min(...py), Math.max(...py)]).toEqual([1240, 1280, 240, 360]);

    const normal = Math.hypot(1, GARDEN.door.slant);
    for (const [actor, footprint] of [
      ['玩家', PLAYER_FOOTPRINT],
      ['鸭子', PET_SPECIES_FOOTPRINTS.duck],
    ] as const) {
      for (const y of [160, 200, 240]) {
        const lineX = doorLineX(GARDEN.door, y);
        // 该高度斜门线正中一定被门叶盖住
        expect(canOccupy({ x: lineX, y }, footprint, leafColliders), `${actor} y=${y} 站在斜门线上`).toBe(false);
        // 两个方向横穿斜门线都被挡住，身体中心留在原来那一侧（不会从斜边滑出去穿过去）
        const east = sweepMove({ x: lineX - 36, y }, { x: 72, y: 0 }, footprint, leafColliders);
        expect(east.blocked, `${actor} y=${y} 屋里往院子被挡`).toBe(true);
        expect(east.hitInstanceIds).toContain(HOME_DOOR_LEAF_ID);
        expect(east.pos.x, `${actor} y=${y} 停在斜线屋里侧`).toBeLessThan(doorLineX(GARDEN.door, east.pos.y));
        expect(canOccupy(east.pos, footprint, leafColliders), `${actor} y=${y} 挡住后的落点不压门叶`).toBe(true);
        const west = sweepMove({ x: lineX + 36, y }, { x: -72, y: 0 }, footprint, leafColliders);
        expect(west.blocked, `${actor} y=${y} 院子往屋里被挡`).toBe(true);
        expect(west.hitInstanceIds).toContain(HOME_DOOR_LEAF_ID);
        expect(west.pos.x, `${actor} y=${y} 停在斜线院子侧`).toBeGreaterThan(doorLineX(GARDEN.door, west.pos.y));
        // 紧贴门叶侧边：圆心到门线的横向距离 = 半厚 1u + 身位半径换算到横向的法线投影（正好相切）
        const tangent = 1 + footprint.radius * normal;
        const tightWest = { x: lineX - tangent, y };
        const tightEast = { x: lineX + tangent, y };
        expect(canOccupy(tightWest, footprint, leafColliders), `${actor} y=${y} 紧贴门叶西侧合法`).toBe(true);
        expect(canOccupy(tightEast, footprint, leafColliders), `${actor} y=${y} 紧贴门叶东侧合法`).toBe(true);
        expect(canOccupy({ x: tightWest.x + 0.5, y }, footprint, leafColliders), `${actor} y=${y} 再往门叶里 0.5u 就非法`).toBe(false);
        expect(canOccupy({ x: tightEast.x - 0.5, y }, footprint, leafColliders), `${actor} y=${y} 再往门叶里 0.5u 就非法`).toBe(false);
        expect(canOccupy(tightWest, footprint, allColliders), `${actor} y=${y} 全注册表紧贴西侧合法`).toBe(true);
        expect(canOccupy(tightEast, footprint, allColliders), `${actor} y=${y} 全注册表紧贴东侧合法`).toBe(true);
      }
    }
  });

  it('主角走向院子：门开够的那一帧门叶 collider 停用，过了门线、走远以后门关上，门叶又回来；门叶状态永远和 doorPassable 一致', () => {
    stubDomGlobals();
    const content = loadContent();
    const scope = new SceneScope();
    const sim = new RoomSimulation(scope, content.furniture, [], true, NOOP, true, { point: { x: 1180, y: 200 }, petPoint: { x: 1140, y: 300 }, facing: 'down', zoneId: 'kitchen' });
    const step = (dtMs: number): void => (sim as unknown as { tick(dtMs: number): void }).tick(dtMs);
    try {
      expect(leafActive(sim)).toBe(true);
      expect(sim.walkPlayerTo({ x: 1340, y: 200 }), '这一程要真的分派出去').toBe(true);
      let crossAt = -1;
      let leafOffAt = -1;
      let leafOnAgainAt = -1;
      let passable = false;
      for (let f = 0; f < 8000 / 16 && leafOnAgainAt < 0; f++) {
        step(16);
        passable = sim.doorOpenness >= gardenDoor.passableAt;
        // 门叶 collider 和「能过了吗」永远是同一个答案
        expect(leafActive(sim), `第 ${f + 1} 帧 openness ${sim.doorOpenness.toFixed(2)}`).toBe(!passable);
        if (leafOffAt < 0 && !leafActive(sim)) leafOffAt = f + 1;
        const pose = sim.getPlayerPose();
        const lineX = doorLineX(GARDEN.door, pose.y);
        if (crossAt < 0 && pose.x >= lineX) crossAt = f + 1;
        if (crossAt > 0 && leafOnAgainAt < 0 && leafActive(sim)) leafOnAgainAt = f + 1;
        // 门叶停用之前主角一直在斜门线的屋里这一侧（关着的门叶是实打实的障碍）
        if (leafOffAt < 0) expect(pose.x, `第 ${f + 1} 帧门还关着，主角在门线屋里这一侧`).toBeLessThan(lineX);
      }
      expect(leafOffAt).toBeGreaterThan(0);
      expect(crossAt).toBeGreaterThan(leafOffAt);
      expect(sim.getPlayerPose().x).toBeGreaterThan(1280);
      expect(leafOnAgainAt, '走远以后门关上，门叶 collider 回来').toBeGreaterThan(crossAt);
      expect(leafState(sim)).toBe(false);
    } finally {
      sim.dispose();
      scope.dispose();
    }
  });

  it('带 SceneRuntime：门叶的状态在 tick 里暂存、提交阶段最先落地——onCommit 回调读到的碰撞体和这一帧的开合度是同一个 commit', () => {
    stubDomGlobals();
    let clock = 1000;
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback): number => {
      frames.push(cb);
      return frames.length;
    });
    vi.stubGlobal('cancelAnimationFrame', (): void => undefined);
    vi.stubGlobal('performance', { now: () => clock });
    const content = loadContent();
    const scope = new SceneScope();
    const runtime = new SceneRuntime({ sceneId: 'home', sessionId: 'door-leaf', scope, cameraBounds: { worldMinX: -600, worldMaxX: 1960, defaultViewW: 580, viewH: 360 }, initialCamX: 830 });
    const sim = new RoomSimulation(scope, content.furniture, [], true, NOOP, true, { point: { x: 1200, y: 200 }, petPoint: { x: 1140, y: 300 }, facing: 'down', zoneId: 'kitchen' }, runtime);
    const seen: Array<{ pending: number; leaf: boolean; passable: boolean }> = [];
    const off = runtime.onCommit(() => {
      seen.push({ pending: runtime.geometry.pendingCount, leaf: sim.entityGeometry.getResolved(HOME_DOOR_LEAF_ID)!.colliders.length > 0, passable: sim.doorOpenness >= gardenDoor.passableAt });
    });
    runtime.enter();
    const runFrame = (dtMs: number): void => {
      clock += dtMs;
      const due = frames.splice(0, frames.length);
      for (const cb of due) cb(clock);
    };
    try {
      expect(runtime.geometry.hasEntity(HOME_DOOR_LEAF_ID), '门叶经 runtime.geometry 登记过').toBe(true);
      expect(runtime.geometry.registry).toBe(sim.entityGeometry);
      expect(sim.entityGeometry.getResolved(HOME_DOOR_LEAF_ID)!.colliders, '关着：有碰撞体').toHaveLength(1);
      expect(sim.walkPlayerTo({ x: 1340, y: 200 })).toBe(true);
      let toggled = false;
      for (let f = 0; f < 4000 / 16 && !toggled; f++) {
        runFrame(16);
        // onCommit 读到的世界里门叶和开合度一致、没有暂存的操作留下
        const last = seen.at(-1)!;
        expect(last.pending).toBe(0);
        expect(last.leaf).toBe(!last.passable);
        if (!last.leaf) toggled = true;
      }
      expect(toggled, '门开够以后门叶 collider 停用').toBe(true);
      expect(runtime.geometry.entityOf(HOME_DOOR_LEAF_ID)?.state?.[HOME_DOOR_OPEN_STATE_KEY]).toBe(true);
    } finally {
      off();
      sim.dispose();
      runtime.dispose();
      scope.dispose();
    }
  });
});
