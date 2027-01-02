/**
 * 57 号 M2（C04）：小屋里的小伙伴走路要对实体几何做扫掠碰撞（纯规则：假时钟 + 固定随机数）。
 *
 * 场景：餐桌按 worldEntityDefs 的 dining_table 摆在 (880,282)——桌腿占地是精确矩形 x 844..916、y 258..282；
 * 40 格导航障碍却只有 x 880..960、y 240..280。所以第 21 列（x 840..880）在导航里是通的，规划出来的路会直直穿过桌腿占地：
 * 只按导航格走的宠物穿过去，给了 collision 的宠物停在桌子外面。
 *
 * - 给了 collision：从桌子下面往上走的宠物停在占地外面（不残留重叠、每一帧脚下都合法），不会穿过去；
 * - 路上没有实体时，给不给 collision 位置、朝向、trace 和事件逐字节一样（旧调用方不受影响）；
 * - 被挡住满放弃窗口（PET_STUCK_GIVEUP_MS）：按「到不了」处理，有限帧内回到空闲，之后不再往桌子里挤；
 * - 没真走到的路径点不进 trace（脚印不会落进桌子里面），也不被骗成「到了」；
 * - 贴着桌沿滑过去算往前：不会误判成被挡死，绕过桌角照样走到；
 * - 57 号 §4-4（宠物版）：被挡住一小会儿（PET_REPLAN_AFTER_MS）请调用方在细格上重规划，绕过桌子照常走到主人身边；
 *   重规划不出新路线时不反复规划，到时间照旧放弃；
 * - 57 号 §4-6（授权附着）：去表面时脚下放得下的入口先挑（从桌子正前方上下）；入口全在表面自己的占地里时拥有者不算挡路，
 *   照旧上得去；调用方没接授权时照旧被挡、到时间放弃、放开预约；
 * - 房间自己推进的那几段路（加速跑回主人身边）走同一个入口：不穿桌子，被挡太久按「走不到」收场，不瞬移；
 * - 回窝的路上被别的家具挡住：不瞬移进窝，就地睡下，演出照常结束。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { advanceAlongPath, buildNavGrid, findPath, isPixelWalkable } from '../../../src/core/home/roomNav';
import { GARDEN_MIN_COL, HOME_MIN_COL } from '../../../src/core/home/room';
import { OccupancyManager } from '../../../src/core/scene/navigation/spatialAnchors';
import { SurfaceBoard, buildHomeSurfaces } from '../../../src/core/scene/actor/surfaceAttachment';
import { canOccupy, circleVsShape, createActorFootprint, type ActorFootprint } from '../../../src/core/scene/navigation/collision';
import { EntityGeometryRegistry } from '../../../src/core/scene/entityRegistry';
import { WORLD_ENTITY_DEFS } from '../../../src/core/scene/worldEntityDefs';
import { PET_FOOTPRINT, PLAYER_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import { buildEntityNavGrid } from '../../../src/core/scene/navigation/entityNav';
import { buildHomeEntityRegistry, homeOwnerInstanceIds } from '../../../src/core/scene/home/homeEntities';
import { buildHomeStarterLayout } from '../../../src/core/home/homeStarterLayout';
import { PET_SPECIES_ACTIONS, PET_SPECIES_GAIT } from '../../../src/core/scene/actor/petSpecies';
import {
  PET_ACTOR,
  PET_REPLAN_AFTER_MS,
  PET_STUCK_GIVEUP_MS,
  commandPetFollow,
  commandPetReact,
  createPetAiState,
  petNestSleepPoint,
  stepPetAi,
  stepPetFastRun,
  type PetActionState,
  type PetAiState,
  type PetCollisionContext,
  type PetStepInput,
} from '../../../src/core/actor/petAi';
import { RoomSimulation } from '../../../src/activities/home/roomSimulation';
import { SceneScope } from '../../../src/ui/scope';
import { loadContent } from '../../helpers';
import type { PetKind, PlacedFurniture } from '../../../src/core/types';

const content = loadContent();
const defs = content.furniture;
const placed = (furnitureId: string, x: number, y: number, instanceId = `${furnitureId}-1`): PlacedFurniture =>
  ({ instanceId, furnitureId, x, y, rotation: 0, z: 0 }) as PlacedFurniture;
/** 只铺室内五区（32 列）：和 49 号的宠物用例一样，这里不管院子 */
const homeNav = (items: readonly PlacedFurniture[] = []) => buildNavGrid(defs, items, { minCol: HOME_MIN_COL, cols: GARDEN_MIN_COL - HOME_MIN_COL });
const nav = homeNav();

const MAP = 'home';
/** 餐桌实体：世界原点 (880,282)，桌腿占地 x 844..916、y 258..282（blocks 里写着 pet） */
const registry = new EntityGeometryRegistry();
registry.registerDefinition(WORLD_ENTITY_DEFS.find((d) => d.defId === 'dining_table')!);
const table = registry.registerInstance({
  instanceId: 'home:dining',
  defId: 'dining_table',
  mapId: MAP,
  transform: { x: 880, y: 282, rotation: 0, scaleX: 1, scaleY: 1 },
});
const tableShape = table.colliders[0]!.shape;
const colliders = registry.queryMapColliders(MAP);
/** 桌腿占地的下沿：从下面过来的宠物，圆心最近到这里加一个半径 */
const TABLE_BOTTOM = 282;
/** 小伙伴的脚下占地：半径 8 的圆 */
const FOOTPRINT = createActorFootprint(8, 6, 'pet');
const collision: PetCollisionContext = { registry, mapId: MAP, footprint: FOOTPRINT };

const DT = 50;
const START = 500_000;
/** 放弃窗口合多少帧 */
const WINDOW_TICKS = Math.ceil(PET_STUCK_GIVEUP_MS / DT);

/** 按顺序吐出这些随机数，用完后一直用最后一个 */
const seq = (...values: number[]): (() => number) => {
  let i = 0;
  return () => {
    const v = values[Math.min(i, values.length - 1)]!;
    i += 1;
    return v;
  };
};
const mid = (): (() => number) => seq(0.5);
/** 这个物种里，除了 keep 其余专属动作都刚做过（冷却中）——决策只能落到 keep 上 */
const only = (species: PetKind, keep: string): Record<string, number> =>
  Object.fromEntries(PET_SPECIES_ACTIONS[species].filter((a) => a.id !== keep).map((a) => [a.id, START]));

/** 一间「实验室」：整屋导航 + 表面占用簿 + 可拨动的时钟；withCollision 决定每帧给不给实体几何，ctx 可以换成带授权 / 重规划的上下文 */
function lab(withCollision: boolean, items: readonly PlacedFurniture[] = [], ctx?: PetCollisionContext) {
  const grid = homeNav(items);
  const occupancy = new OccupancyManager();
  const surfaces = new SurfaceBoard(occupancy);
  surfaces.rebuild(buildHomeSurfaces({ nav: grid, defs, placed: items }));
  let now = START;
  const input = (over: Partial<PetStepInput> = {}): PetStepInput => ({
    nav: grid,
    defs,
    placed: items,
    playerPos: { x: 200, y: 300 },
    sleeping: false,
    surfaces,
    surfaceCtx: {},
    nowMs: now,
    ...(withCollision ? { collision: ctx ?? collision } : {}),
    ...over,
  });
  /** 每步 50 毫秒往前走，最多 maxTicks 帧，直到 until 为真；记下每一步的状态、当帧的 trace 和事件 */
  const run = (
    state: PetAiState,
    maxTicks: number,
    over: Partial<PetStepInput> = {},
    until?: (s: PetAiState) => boolean,
    rand: () => number = mid(),
  ): { state: PetAiState; states: PetAiState[]; traces: { x: number; y: number }[][]; events: string[]; ticks: number } => {
    let s = state;
    const states: PetAiState[] = [];
    /** trace 的数组是逐帧复用的（下一帧开头清空）：每一帧走完当场抄一份 */
    const traces: { x: number; y: number }[][] = [];
    const events: string[] = [];
    let ticks = 0;
    for (; ticks < maxTicks; ticks++) {
      if (until?.(s)) break;
      now += DT;
      const res = stepPetAi(s, input({ nowMs: now, ...over }), DT, rand);
      s = res.state;
      states.push(s);
      traces.push((s.trace ?? []).map((p) => ({ x: p.x, y: p.y })));
      for (const ev of res.events) events.push(ev.type === 'surface_phase' ? `${ev.type}:${ev.phase}` : ev.type);
    }
    return { state: s, states, traces, events, ticks };
  };
  return { nav: grid, surfaces, input, run, claims: () => occupancy.count() };
}
/** 一只空闲的小伙伴（位置直接给：createPetAiState 会把起点夹回旧客厅） */
const pet = (at: { x: number; y: number }, over: Partial<PetAiState> = {}): PetAiState => ({ ...createPetAiState(at), x: at.x, y: at.y, ...over });
/** 每一帧 trace 记下的路径点，按帧摊平 */
const tracePoints = (traces: readonly { x: number; y: number }[][]): { x: number; y: number }[] => traces.flat();

describe('57 号 M2（C04）：宠物走路对实体几何做扫掠碰撞', () => {
  it('57 宠物碰撞: 从餐桌下面往上走的宠物停在桌腿占地外面：不残留重叠、每一帧脚下都合法，不会穿过去', () => {
    // 前提：导航格里第 21 列是通的，这一条路直直穿过精确的桌腿占地
    expect(findPath(nav, { x: 860, y: 318 }, { x: 860, y: 234 })).toEqual([{ x: 860, y: 234 }]);
    expect(canOccupy({ x: 860, y: 270 }, FOOTPRINT, colliders)).toBe(false);

    const L = lab(true);
    const player = { x: 894, y: 230 };
    // 主人站在桌子后面：跟随的目标落在主人身旁 (860,234)
    const going = commandPetFollow(pet({ x: 860, y: 318 }), player, nav);
    expect(going).toMatchObject({ mode: 'follow_player', path: [{ x: 860, y: 234 }] });
    const done = L.run(going, WINDOW_TICKS + 20, { playerPos: player }, (s) => s.mode !== 'follow_player');
    // 走不通就放弃：没到主人身边、没有 follow_arrive，回到空闲
    expect(done.state.mode).toBe('idle');
    expect(done.state.path).toEqual([]);
    expect(done.events).not.toContain('follow_arrive');
    // 停在桌腿占地下沿的外面：圆心到下沿正好一个半径（扫掠留了 0.01 的余量）
    expect(done.state.x).toBeCloseTo(860, 9);
    expect(done.state.y).toBeGreaterThanOrEqual(TABLE_BOTTOM + FOOTPRINT.radius - 0.05);
    expect(done.state.y).toBeLessThan(TABLE_BOTTOM + FOOTPRINT.radius + 0.5);
    const residual = circleVsShape(done.state, FOOTPRINT.radius, tableShape);
    expect(residual.overlapping).toBe(false);
    expect(residual.depth).toBe(0);
    expect(canOccupy(done.state, FOOTPRINT, colliders)).toBe(true);
    // 每一帧脚下都合法：从来没有哪怕一帧插进桌子里
    for (const s of done.states) expect(canOccupy(s, FOOTPRINT, colliders), `(${s.x}, ${s.y})`).toBe(true);

    // 对照：不带 collision 的同一条路，宠物从桌腿占地里穿过去，到主人身边
    const plain = lab(false).run(commandPetFollow(pet({ x: 860, y: 318 }), player, nav), WINDOW_TICKS + 20, { playerPos: player }, (s) => s.mode !== 'follow_player');
    expect(plain.events).toContain('follow_arrive');
    expect(plain.state.y).toBeCloseTo(234, 9);
    expect(plain.states.some((s) => s.x > 844 && s.x < 916 && s.y > 258 && s.y < TABLE_BOTTOM), 'walks straight through the table legs').toBe(true);
  });

  it('57 宠物碰撞: 路上没有实体时，给不给 collision 位置、朝向、trace 和事件逐字节一样', () => {
    const player = { x: 234, y: 230 };
    const a = lab(false);
    const b = lab(true);
    let sa = commandPetFollow(pet({ x: 200, y: 318 }), player, nav);
    let sb = commandPetFollow(pet({ x: 200, y: 318 }), player, nav);
    for (let i = 0; i < 40; i++) {
      const ra = stepPetAi(sa, a.input({ playerPos: player }), DT, mid());
      const rb = stepPetAi(sb, b.input({ playerPos: player }), DT, mid());
      sa = ra.state;
      sb = rb.state;
      expect(
        [sb.x, sb.y, sb.facing, sb.facingDir, sb.hopPhase, sb.mode, sb.path, sb.trace],
        `frame ${i}`,
      ).toEqual([sa.x, sa.y, sa.facing, sa.facingDir, sa.hopPhase, sa.mode, sa.path, sa.trace]);
      expect(rb.events, `frame ${i}`).toEqual(ra.events);
    }
    // 这条路真的走到了（不是两边都没动），走完以后状态里没有留下被挡计时
    expect(sa).toMatchObject({ mode: 'idle', x: 200, y: 234 });
    expect(sb).not.toHaveProperty('stuckMs');
    expect(sb).not.toHaveProperty('stuckBest');
  });

  it('57 宠物碰撞: 被挡住满放弃窗口就不再推：有限帧内回到空闲，之后原地不动、不再往桌子里挤', () => {
    const L = lab(true);
    const player = { x: 894, y: 230 };
    const going = commandPetFollow(pet({ x: 860, y: 318 }), player, nav);
    // 走到第一下碰到桌子：被挡计时从这一帧开始数
    const contact = L.run(going, 12, { playerPos: player }, (s) => s.stuckMs !== undefined);
    expect(contact.ticks).toBeLessThan(12);
    expect(contact.state).toMatchObject({ mode: 'follow_player', stuckMs: DT });
    // 窗口之内还在跟着（顶在桌子边上），没有提前放弃
    const held = L.run(contact.state, WINDOW_TICKS - 2, { playerPos: player }, (s) => s.mode !== 'follow_player');
    expect(held.ticks).toBe(WINDOW_TICKS - 2);
    expect(held.state.mode).toBe('follow_player');
    // 再往下不出两帧就放弃了
    const quit = L.run(held.state, 4, { playerPos: player }, (s) => s.mode !== 'follow_player');
    expect(quit.ticks).toBeGreaterThanOrEqual(1);
    expect(quit.ticks).toBeLessThanOrEqual(2);
    expect(quit.state).toMatchObject({ mode: 'idle', path: [] });
    expect(quit.state).not.toHaveProperty('stuckMs');
    expect(quit.events).not.toContain('follow_arrive');
    // 从出发到放弃一共的帧数有上界
    expect(contact.ticks + held.ticks + quit.ticks).toBeLessThanOrEqual(WINDOW_TICKS + 12);
    // 放弃以后：原地空闲，不再走、不再挪（这段空闲计时 2000 + 0.5 × 2000 = 3000 毫秒）
    const after = L.run(quit.state, 55, { playerPos: player });
    expect(after.ticks).toBe(55);
    for (const s of after.states) {
      expect(s).toMatchObject({ mode: 'idle', path: [] });
      expect([s.x, s.y]).toEqual([quit.state.x, quit.state.y]);
    }
    expect(canOccupy(after.state, FOOTPRINT, colliders)).toBe(true);
  });

  it('57 宠物碰撞: 没真走到的路径点不进 trace：脚印不会落进桌子里面，也不会被骗成「到了」', () => {
    // 先往左走到桌子正下方，再往上穿桌子、到桌子后面：后两个点一个在桌腿占地里、一个在占地另一边
    const waypoints = [{ x: 860, y: 318 }, { x: 860, y: 267.2 }, { x: 860, y: 230 }];
    const start = (): PetAiState => pet({ x: 900, y: 318 }, { mode: 'wander', path: waypoints.map((p) => ({ ...p })), timerMs: 6500, followCooldownMs: 1e9 });
    const stopped = (s: PetAiState): boolean => s.path.length === 0;

    const L = lab(true);
    const walked = L.run(start(), 80, {}, stopped);
    expect(walked.ticks).toBeLessThan(80);
    expect(walked.state.mode).toBe('idle');
    expect(walked.state.y).toBeGreaterThanOrEqual(TABLE_BOTTOM + FOOTPRINT.radius - 0.05);
    const seen = tracePoints(walked.traces);
    expect(seen).toContainEqual(waypoints[0]); // 第一个点真走到了：在 trace 里
    expect(seen).not.toContainEqual(waypoints[1]); // 后两个点没走到：从来没进过 trace
    expect(seen).not.toContainEqual(waypoints[2]);
    // 被挡住的那几帧：剩下的路径原样留着那两个点
    const pushing = walked.states.filter((s) => s.stuckMs !== undefined);
    expect(pushing.length).toBeGreaterThan(0);
    for (const s of pushing) expect(s.path).toEqual(waypoints.slice(1));

    // 对照：不带 collision 时三个点都会依次经过
    const plain = lab(false).run(start(), 80, {}, stopped);
    const seenPlain = tracePoints(plain.traces);
    for (const w of waypoints) expect(seenPlain).toContainEqual(w);
  });

  it('57 宠物碰撞: 贴着桌沿滑过去算往前：不会误判成被挡死，绕过桌角照样走到', () => {
    // 从桌子右下方斜着往左上走：斜线撞在桌腿占地的下沿上，沿边往左滑一大段（比放弃窗口还久）、绕过左下角 (844,282)，再继续走到目标
    const target = { x: 830, y: 230 };
    const start = pet({ x: 920, y: 318 }, { mode: 'wander', path: [{ ...target }], timerMs: 6500, followCooldownMs: 1e9 });
    const L = lab(true);
    const done = L.run(start, 80, {}, (s) => s.path.length === 0);
    expect(done.ticks).toBeLessThan(80);
    // 真的走到了（不是放弃）：位置就是目标点
    expect(done.state.mode).toBe('idle');
    expect([done.state.x, done.state.y]).toEqual([target.x, target.y]);
    // 路上确实碰到了桌子，而且贴着桌沿的时间比放弃窗口还长；但每一帧都在往前，所以被挡计时从没累计到窗口
    const stuck = done.states.map((s) => s.stuckMs ?? 0);
    expect(stuck.filter((ms) => ms > 0).length).toBeGreaterThan(WINDOW_TICKS);
    expect(Math.max(...stuck)).toBeLessThan(PET_STUCK_GIVEUP_MS);
    for (const s of done.states) expect(canOccupy(s, FOOTPRINT, colliders), `(${s.x}, ${s.y})`).toBe(true);
  });

  it('57 宠物碰撞: 去餐桌时脚下放得下的入口先挑：绕到桌子正前方跳上去、再下到正前方，全程不插进桌腿占地', () => {
    const L = lab(true);
    const baseDining = L.surfaces.get('builtin:dining#top')!;
    L.surfaces.rebuild(L.surfaces.all().map((s) => (s.id === baseDining.id ? { ...s, surfaceAnchor: { x: 880, y: 244 }, approachAnchors: [{ x: 864, y: 268 }, { x: 892, y: 296 }], exitAnchors: [{ x: 864, y: 268 }, { x: 892, y: 296 }] } : s)));
    const dining = L.surfaces.get('builtin:dining#top')!;
    // 餐桌的入口是按导航格取的：两侧的那几个落在精确的桌腿占地里，正前方 / 后方的那几个放得下
    expect(dining.approachAnchors.filter((a) => !canOccupy(a, FOOTPRINT, colliders)).length).toBeGreaterThan(0);
    expect(dining.approachAnchors.filter((a) => canOccupy(a, FOOTPRINT, colliders)).length).toBeGreaterThan(0);

    // 猫在桌子左下方的空地上：按远近排，离它最近的入口是左侧那个 (864,268)，在桌腿占地里面
    const cat = pet({ x: 850, y: 300 }, { species: 'cat', timerMs: 1, actionLastAt: only('cat', 'cat_jump_up') });
    const nearest = [...dining.approachAnchors].sort((p, q) => Math.hypot(p.x - cat.x, p.y - cat.y) - Math.hypot(q.x - cat.x, q.y - cat.y))[0]!;
    expect(nearest).toEqual({ x: 864, y: 268 });
    expect(canOccupy(nearest, FOOTPRINT, colliders)).toBe(false);
    expect(canOccupy(cat, FOOTPRINT, colliders)).toBe(true);

    // 第一次决策落到「专属行为」、抽到唯一没在冷却的 cat_jump_up：走向放得下的入口里离它最近的那个——桌子正前方
    const first = stepPetAi(cat, L.input({ nowMs: START + DT }), DT, seq(0.95, 0, 0)).state;
    expect(first.action).toMatchObject({ id: 'cat_jump_up', phase: 'approach', surfaceId: dining.id });
    expect(first.path).toEqual([{ x: 892, y: 296 }]);
    expect(canOccupy(first.path[0]!, FOOTPRINT, colliders)).toBe(true);
    expect(L.surfaces.holder(dining.id)).toBe(PET_ACTOR);

    // 走过去 → 跳上去 → 待着 → 下来 → 落地回空闲
    const done = L.run(first, 3000, {}, (s) => s.mode !== 'autonomy', seq(0.95, 0, 0));
    expect(done.ticks).toBeLessThan(3000);
    const phases = done.events.filter((e) => e.startsWith('surface_phase:'));
    expect(phases.slice(0, 3)).toEqual(['surface_phase:mount', 'surface_phase:attached', 'surface_phase:dismount']);
    expect(phases[phases.length - 1]).toBe('surface_phase:ground');
    // 上去之前走的每一步都在合法的脚点上（没有被挡过）：从来没有插进桌腿占地
    const walking = done.states.filter((s) => s.action?.phase === 'approach');
    expect(walking.length).toBeGreaterThan(0);
    for (const s of walking) {
      expect(canOccupy(s, FOOTPRINT, colliders), `(${s.x}, ${s.y})`).toBe(true);
      expect(s.stuckMs, `never blocked at (${s.x}, ${s.y})`).toBeUndefined();
    }
    // 落地在正前方放得下的出口上；占用放开
    expect(done.state).toMatchObject({ mode: 'idle', action: null, lift: 0, sortY: null, path: [] });
    expect({ x: done.state.x, y: done.state.y }).toEqual({ x: 892, y: 296 });
    expect(canOccupy(done.state, FOOTPRINT, colliders)).toBe(true);
    expect(L.surfaces.holder(dining.id)).toBeNull();
    expect(L.claims(), 'the shared occupancy manager has nothing left').toBe(0);
  });

  /** 只剩左侧那一个入口的餐桌（在桌腿占地里面）：上和下都只能从这儿 */
  const diningWithInsideEntryOnly = (L: ReturnType<typeof lab>) => {
    const dining = L.surfaces.get('builtin:dining#top')!;
    const only = { x: 864, y: 268 };
    L.surfaces.rebuild(L.surfaces.all().map((s) => (s.id === dining.id ? { ...s, surfaceAnchor: { x: 880, y: 244 }, approachAnchors: [only], exitAnchors: [only] } : s)));
    expect(canOccupy(only, FOOTPRINT, colliders)).toBe(false);
    return L.surfaces.get(dining.id)!;
  };
  /** 猫在桌子左下方的空地上，第一次决策就落到 cat_jump_up（专属行为里只有它没在冷却） */
  const catGoingTo = (L: ReturnType<typeof lab>, surfaceId: string): PetAiState => {
    const cat = pet({ x: 850, y: 300 }, { species: 'cat', timerMs: 1, actionLastAt: only('cat', 'cat_jump_up') });
    const first = stepPetAi(cat, L.input({ nowMs: START + DT }), DT, seq(0.95, 0, 0)).state;
    expect(first.action).toMatchObject({ id: 'cat_jump_up', phase: 'approach', surfaceId });
    return first;
  };

  it('57 宠物碰撞: 表面的入口全在它自己的占地里时（授权附着）：拥有者不算挡路，照旧上得去；下一趟走出来回到合法脚点', () => {
    const licensed: PetCollisionContext = {
      ...collision,
      ownerInstanceIds: (owner) => (owner === 'builtin:dining' ? ['home:dining'] : []),
    };
    const L = lab(true, [], licensed);
    const dining = diningWithInsideEntryOnly(L);
    const first = catGoingTo(L, dining.id);
    expect(first.path).toEqual([{ x: 864, y: 268 }]);

    const seated = L.run(first, 200, {}, (s) => s.action?.phase !== 'approach' && s.action?.phase !== 'mount', seq(0.95, 0, 0));
    // 上得去：走过去、跳上去、趴在桌面上
    expect(seated.ticks).toBeLessThan(200);
    expect(seated.state.action?.phase).toBe('attached');
    expect({ x: seated.state.x, y: seated.state.y }).toEqual({ x: dining.surfaceAnchor.x, y: dining.surfaceAnchor.y });
    expect(seated.events).toEqual(['surface_phase:mount', 'surface_phase:attached']);
    // 走过去的每一步只压着餐桌自己的实体（这一趟授权放行），没有插进别的实体，也没有被当成「被挡」
    const owner = new Set(['home:dining']);
    const walking = seated.states.filter((s) => s.action?.phase === 'approach');
    expect(walking.length).toBeGreaterThan(0);
    for (const s of walking) {
      expect(canOccupy(s, FOOTPRINT, colliders, owner), `only the licensed owner may overlap (${s.x}, ${s.y})`).toBe(true);
      expect(s.stuckMs, `never blocked at (${s.x}, ${s.y})`).toBeUndefined();
    }
    expect(walking.some((s) => !canOccupy(s, FOOTPRINT, colliders)), 'the approach really overlaps the owner').toBe(true);

    // 待够了从同一个点下来，落地回空闲、占用放开
    const done = L.run(seated.state, 3000, {}, (s) => s.mode !== 'autonomy', seq(0.95, 0, 0));
    expect(done.ticks).toBeLessThan(3000);
    expect(done.events.slice(0, 2)).toEqual(['surface_phase:dismount', 'surface_phase:ground']);
    expect(done.state).toMatchObject({ mode: 'idle', action: null, lift: 0, sortY: null, path: [] });
    expect(L.surfaces.holder(dining.id)).toBeNull();
    expect(L.claims()).toBe(0);
    // 授权只管「去表面」那一趟：落地时人在餐桌的占地里（唯一的出口就在那儿），平常走路照旧按实体算，
    // 下一趟一迈步就被推回合法的脚点，不会越陷越深
    expect(canOccupy(done.state, FOOTPRINT, colliders)).toBe(false);
    const back = L.run(done.state, 600, {}, (s) => canOccupy(s, FOOTPRINT, colliders));
    expect(back.ticks).toBeLessThan(600);
    expect(canOccupy(back.state, FOOTPRINT, colliders)).toBe(true);
    for (const s of back.states) {
      // 离开前后都在入口附近（最多被推到占地边上）：没有被弹到桌子另一头
      expect(Math.abs(s.y - 268)).toBeLessThanOrEqual(20);
      expect(Math.abs(s.x - 864)).toBeLessThanOrEqual(20);
    }
  });

  it('57 宠物碰撞: 调用方没接授权、入口又在拥有者的占地里：照旧被挡，到时间放弃、放开预约，不会一直推', () => {
    const L = lab(true);
    const dining = diningWithInsideEntryOnly(L);
    const first = catGoingTo(L, dining.id);
    expect(first.path).toHaveLength(1);

    const quit = L.run(first, 80, {}, (s) => s.mode !== 'autonomy', seq(0.95, 0, 0));
    // 这一段路自己没有会到期的计时（9 秒）：全靠「被挡太久就放弃」收场。
    // 走到桌子跟前，然后被挡满一个窗口 → 放弃
    const walkTicks = Math.ceil(Math.hypot(864 - 850, 268 - 300) / ((PET_SPECIES_GAIT.cat.walk * DT) / 1000));
    expect(quit.ticks).toBeGreaterThan(WINDOW_TICKS);
    expect(quit.ticks).toBeLessThanOrEqual(2 * walkTicks + WINDOW_TICKS + 4);
    expect(quit.state).toMatchObject({ mode: 'idle', action: null, path: [], lift: 0, sortY: null });
    expect(quit.state).not.toHaveProperty('stuckMs');
    expect(quit.events, 'never mounted: no surface phase at all').toEqual([]);
    expect(L.surfaces.holder(dining.id)).toBeNull();
    expect(L.claims(), 'the shared occupancy manager has nothing left').toBe(0);
    for (const s of quit.states) expect(canOccupy(s, FOOTPRINT, colliders), `(${s.x}, ${s.y})`).toBe(true);
  });

  /** 被挡住时在细格上重新寻路的上下文：细格由同一张注册表按小伙伴的身位栅格化（和 RoomSimulation 给 stepPetAi 的同一个形状） */
  const withReplan = (replan: PetCollisionContext['replan']): PetCollisionContext => ({ ...collision, replan });
  const fineReplan = (): NonNullable<PetCollisionContext['replan']> => {
    const fine = buildEntityNavGrid({ registry, mapId: MAP, bounds: nav, footprint: FOOTPRINT });
    return (from, to) => {
      const res = fine.planPath(from, to);
      return res.status === 'unreachable' ? null : res.path;
    };
  };
  /** 脚点在不在餐桌的落地矩形里 */
  const inTable = (s: { x: number; y: number }): boolean => s.x > 844 && s.x < 916 && s.y > 258 && s.y < TABLE_BOTTOM;

  it('57 宠物碰撞: 被挡住一小会儿就在细格上重规划：绕过餐桌走到主人身边，不穿桌子', () => {
    let replans = 0;
    const fine = fineReplan();
    const L = lab(true, [], { ...collision, replan: (from, to) => (replans++, fine(from, to)) });
    // 主人站在桌子后面：布局格算出来的路是直直穿过桌腿占地的
    const player = { x: 894, y: 230 };
    const going = commandPetFollow(pet({ x: 860, y: 318 }), player, nav);
    expect(going.path).toEqual([{ x: 860, y: 234 }]);

    const done = L.run(going, 200, { playerPos: player }, (s) => s.mode !== 'follow_player');
    // 重规划了一次，换到的路绕过桌子；照常走到主人身边
    expect(replans).toBe(1);
    expect(done.events).toContain('follow_arrive');
    expect(done.state.mode).toBe('idle');
    expect(done.state.x).toBeCloseTo(860, 9);
    expect(done.state.y).toBeCloseTo(234, 9);
    expect(done.state).not.toHaveProperty('stuckMs');
    expect(done.state).not.toHaveProperty('replannedAt');
    // 走了比直线远（绕了路），而且全程没有一帧插进桌腿占地
    const travelled = done.states.reduce((sum, s, i) => sum + Math.hypot(s.x - (done.states[i - 1] ?? going).x, s.y - (done.states[i - 1] ?? going).y), 0);
    expect(travelled).toBeGreaterThan(318 - 234 + 40);
    for (const s of done.states) {
      expect(inTable(s), `foot inside the table at (${s.x}, ${s.y})`).toBe(false);
      expect(canOccupy(s, FOOTPRINT, colliders), `(${s.x}, ${s.y})`).toBe(true);
    }
  });

  it('57 宠物碰撞: 重规划不出新路线时不反复规划：被挡满放弃窗口照旧放弃，放开手回到空闲', () => {
    // 重规划永远说「寻不到路」
    let misses = 0;
    const missing = lab(true, [], withReplan(() => (misses++, null)));
    const player = { x: 894, y: 230 };
    const quit = missing.run(commandPetFollow(pet({ x: 860, y: 318 }), player, nav), WINDOW_TICKS + 20, { playerPos: player }, (s) => s.mode !== 'follow_player');
    expect(quit.state).toMatchObject({ mode: 'idle', path: [] });
    expect(quit.events).not.toContain('follow_arrive');
    expect(quit.state.y).toBeGreaterThanOrEqual(TABLE_BOTTOM + FOOTPRINT.radius - 0.05);
    // 被挡满 PET_REPLAN_AFTER_MS 才第一次去规划；之后一直没往前，不再重复试
    expect(misses).toBe(1);
    expect(quit.ticks).toBeGreaterThan(Math.ceil(PET_REPLAN_AFTER_MS / DT));

    // 重规划给回来的是同一条路：也算试过了，同样不重复
    let echoes = 0;
    const echo = lab(true, [], withReplan(() => (echoes++, [{ x: 860, y: 234 }])));
    const quit2 = echo.run(commandPetFollow(pet({ x: 860, y: 318 }), player, nav), WINDOW_TICKS + 20, { playerPos: player }, (s) => s.mode !== 'follow_player');
    expect(echoes).toBe(1);
    expect(quit2.state).toMatchObject({ mode: 'idle', path: [] });
    expect(quit2.events).not.toContain('follow_arrive');
  });

  /** 开一段「房间自己推进的路」（加速跑回主人身边那种），每帧 50 毫秒，直到到了 / 放弃 / 用完 ticks 帧 */
  const fastRun = (ctx: PetCollisionContext | undefined, ticks: number, reach = 0, goal: { x: number; y: number } = { x: 860, y: 234 }) => {
    let s: PetAiState = pet({ x: 860, y: 318 });
    let path: { x: number; y: number }[] = [{ ...goal }];
    const states: PetAiState[] = [];
    let gaveUpAt = -1;
    let arrivedAt = -1;
    for (let i = 0; i < ticks && gaveUpAt < 0 && arrivedAt < 0; i++) {
      const a = stepPetFastRun(s, path, 178, DT, nav, ctx, reach);
      const next: PetAiState = { ...s, x: a.pos.x, y: a.pos.y, facing: a.facing, path: a.path };
      if (a.note.stuckMs !== undefined) {
        next.stuckMs = a.note.stuckMs;
        next.stuckBest = a.note.stuckBest;
        if (a.note.replannedAt !== undefined) next.replannedAt = a.note.replannedAt;
      }
      s = next;
      path = a.path;
      states.push(s);
      if (a.giveUp) gaveUpAt = i;
      else if (a.arrived) arrivedAt = i;
    }
    return { state: s, states, gaveUpAt, arrivedAt };
  };

  it('57 宠物碰撞: 房间自己推进的那段路（stepPetFastRun）：不带 collision 和原来逐字节一样；带了就不穿桌子', () => {
    const waypoints = [{ x: 860, y: 234 }];
    // 不带 collision：和 advanceAlongPath 走出同一条路、同一个落点
    let plain: PetAiState = pet({ x: 860, y: 318 });
    let legacyPos = { x: 860, y: 318 };
    let legacyFacing: 1 | -1 = plain.facing;
    for (let i = 0; i < 12; i++) {
      const a = stepPetFastRun(plain, waypoints, 178, DT, nav);
      const b = advanceAlongPath(legacyPos, legacyFacing, waypoints, 178, DT, nav);
      expect([a.pos.x, a.pos.y, a.facing, a.path, a.arrived, a.giveUp], `frame ${i}`).toEqual([b.pos.x, b.pos.y, b.facing, b.path, b.arrived, false]);
      plain = { ...plain, x: a.pos.x, y: a.pos.y, facing: a.facing, path: a.path };
      legacyPos = b.pos;
      legacyFacing = b.facing;
      expect(plain).not.toHaveProperty('stuckMs');
    }
    expect(plain).toMatchObject({ x: 860, y: 234 });

    // 带了 collision、不能重规划：顶在桌腿外面，连着被挡满放弃窗口 → giveUp（这一段到不了），脚下一直合法
    const blocked = fastRun(collision, WINDOW_TICKS + 10);
    expect(blocked.arrivedAt).toBe(-1);
    expect(blocked.gaveUpAt).toBeGreaterThanOrEqual(WINDOW_TICKS);
    expect(blocked.gaveUpAt).toBeLessThanOrEqual(WINDOW_TICKS + 10);
    expect(blocked.state.y).toBeGreaterThanOrEqual(TABLE_BOTTOM + FOOTPRINT.radius - 0.05);
    expect(blocked.state).not.toHaveProperty('replannedAt');
    for (const s of blocked.states) expect(canOccupy(s, FOOTPRINT, colliders), `(${s.x}, ${s.y})`).toBe(true);

    // 带了 collision、能在细格上重规划：绕过桌子照常到了
    let replans = 0;
    const fine = fineReplan();
    const around = fastRun({ ...collision, replan: (from, to) => (replans++, fine(from, to)) }, WINDOW_TICKS + 40);
    expect(replans).toBe(1);
    expect(around.gaveUpAt).toBe(-1);
    expect(around.arrivedAt).toBeGreaterThan(0);
    expect(around.arrivedAt).toBeLessThanOrEqual(WINDOW_TICKS + 40);
    expect([around.state.x, around.state.y]).toEqual([860, 234]);
    for (const s of around.states) {
      expect(inTable(s), `foot inside the table at (${s.x}, ${s.y})`).toBe(false);
      expect(canOccupy(s, FOOTPRINT, colliders), `(${s.x}, ${s.y})`).toBe(true);
    }
  });

  it('57 宠物碰撞: 终点压在家具的身位里、只在最后一点被挡：离终点在到达半径内就算到了，不推、不放弃', () => {
    // 终点 (860,286)：餐桌占地（y ≤ 282）外不足一个脚下半径（6）——从下面过来的小伙伴最多走到 y ≈ 288，差 2 个单位
    const goal = { x: 860, y: 286 };
    expect(canOccupy(goal, FOOTPRINT, colliders)).toBe(false);
    const contact = TABLE_BOTTOM + FOOTPRINT.radius;
    // 不给到达半径：顶在桌沿、推满一个放弃窗口，按「走不到」收场
    const strict = fastRun(collision, WINDOW_TICKS + 10, 0, goal);
    expect(strict.arrivedAt).toBe(-1);
    expect(strict.gaveUpAt).toBeGreaterThanOrEqual(WINDOW_TICKS);
    expect(strict.state.y).toBeCloseTo(contact, 1);
    expect(strict.state.x).toBeCloseTo(860, 5);
    // 给了和规划时同一个 reachTolerance（30）：第一下碰到桌子就算到了，不重规划
    let replans = 0;
    const fine = fineReplan();
    const near = fastRun({ ...collision, replan: (from, to) => (replans++, fine(from, to)) }, WINDOW_TICKS + 10, 30, goal);
    expect(near.gaveUpAt).toBe(-1);
    // 走到桌沿那一帧就到了（从 y=318 到 288.01 每帧 8.9：第 4 帧），远早于放弃窗口
    expect(near.arrivedAt).toBe(3);
    expect(replans).toBe(0);
    expect(near.state.path).toEqual([]);
    expect(near.state.y).toBeCloseTo(contact, 1);
    expect(near.state).not.toHaveProperty('stuckMs');
    // 离终点还远就不算：同样的桌子、同样的半径，终点在桌子另一头照样走不到
    const far = fastRun(collision, WINDOW_TICKS + 10, 30, { x: 860, y: 200 });
    expect(far.arrivedAt).toBe(-1);
    expect(far.gaveUpAt).toBeGreaterThanOrEqual(WINDOW_TICKS);
  });

  it('57 宠物碰撞: 主人贴着家具站着时小伙伴照样跟到：被挡在离目标很近的地方算跟到了（follow_arrive）', () => {
    // 真实房间里小伙伴的脚下半径是 8：主人站在餐桌后面、紧贴桌沿（人半径 11），跟随的目标落在主人身旁 34，
    // 离桌沿只剩 7——压进了小伙伴的身位里 1 个单位
    const big = createActorFootprint(8, 8, 'pet');
    const player = { x: 894, y: 247 };
    const going = commandPetFollow(pet({ x: 860, y: 220 }), player, nav);
    expect(going).toMatchObject({ mode: 'follow_player', path: [{ x: 860, y: 251 }] });
    expect(canOccupy(going.path[0]!, big, colliders)).toBe(false);
    const L = lab(true, [], { ...collision, footprint: big });
    const done = L.run(going, WINDOW_TICKS + 20, { playerPos: player }, (s) => s.mode !== 'follow_player');
    // 被挡在桌沿（离目标 1 个单位）：马上算跟到了，不发「走不到」、不推
    expect(done.events).toEqual(['follow_arrive']);
    expect(done.state).toMatchObject({ mode: 'idle', path: [] });
    expect(done.state).not.toHaveProperty('stuckMs');
    expect(done.state.y).toBeCloseTo(258 - big.radius, 1);
    expect(done.ticks).toBeLessThan(Math.ceil(PET_REPLAN_AFTER_MS / DT) + 12);
    for (const s of done.states) expect(canOccupy(s, big, colliders), `(${s.x}, ${s.y})`).toBe(true);
    // 对照：目标离家具够远时还是走到目标点上
    const farPlayer = { x: 894, y: 230 };
    const exact = lab(true).run(commandPetFollow(pet({ x: 860, y: 200 }), farPlayer, nav), WINDOW_TICKS + 20, { playerPos: farPlayer }, (s) => s.mode !== 'follow_player');
    expect(exact.events).toEqual(['follow_arrive']);
    expect([exact.state.x, exact.state.y]).toEqual([860, 234]);
  });

  it('57 宠物碰撞: 小屋的拥有者 → 实体：餐桌、两把餐椅、两间宠物小屋、摆出来的窝都找得到；窗和旧客厅没有实体', () => {
    const nest = placed('petbed', 21, 2);
    const registry = buildHomeEntityRegistry({ defs, placed: [nest], extendedHome: true });
    expect(homeOwnerInstanceIds(registry, 'builtin:dining')).toEqual(['home_dining']);
    expect(homeOwnerInstanceIds(registry, 'builtin:kitchen_chair')).toEqual(['home_chair_l', 'home_chair_r']);
    expect(homeOwnerInstanceIds(registry, 'builtin:garden_pet_house')).toHaveLength(2);
    expect(homeOwnerInstanceIds(registry, 'builtin:window')).toEqual([]);
    expect(homeOwnerInstanceIds(registry, nest.instanceId)).toEqual([nest.instanceId]);
    // 找到的都是注册表里真有的实体
    for (const owner of ['builtin:dining', 'builtin:kitchen_chair', 'builtin:garden_pet_house', nest.instanceId]) {
      for (const id of homeOwnerInstanceIds(registry, owner)) expect(registry.getResolved(id), id).toBeDefined();
    }
    // 房间重算（窝被收走）以后跟着刷新，不留下已经不在的实体
    buildHomeEntityRegistry({ defs, placed: [], extendedHome: true, registry });
    expect(homeOwnerInstanceIds(registry, nest.instanceId)).toEqual([]);
    expect(homeOwnerInstanceIds(registry, 'builtin:dining')).toEqual(['home_dining']);
    // 旧客厅（没有院子的大宅开关关着）不注册内置设施
    expect(homeOwnerInstanceIds(buildHomeEntityRegistry({ defs, placed: [], extendedHome: false }), 'builtin:dining')).toEqual([]);
  });

  it('57 宠物碰撞: 回窝的路上被桌子挡住：不瞬移进窝，就地睡下，演出照常结束', () => {
    // 窝摆在餐桌正上方（第 21 列第 2 行）：回窝的接近点 (860,267.2) 在导航格里可走，却在精确的桌腿占地里面
    const nest = placed('petbed', 21, 2);
    const player = { x: 200, y: 300 };
    const L = lab(true, [nest]);
    const going = commandPetReact(pet({ x: 860, y: 318 }, { followCooldownMs: 1e9 }), 'sleep', L.input({ playerPos: player }), mid());
    expect(going).toMatchObject({ mode: 'react', reactKind: 'sleep', targetFurnInstanceId: nest.instanceId });
    expect(going.path).toHaveLength(1);
    expect(going.path[0]!.x).toBeCloseTo(860, 9);
    expect(going.path[0]!.y).toBeCloseTo(267.2, 9);

    const asleep = L.run(going, WINDOW_TICKS + 12, { playerPos: player }, (s) => s.mode !== 'react');
    expect(asleep.ticks).toBeLessThanOrEqual(WINDOW_TICKS + 8);
    // 这一段演出没有自己的计时：全靠「被挡太久就放弃」收场——就地睡下、不算睡在窝里、照常发 react_done
    expect(asleep.state).toMatchObject({ mode: 'sleep', reactKind: null, path: [], targetFurnInstanceId: null, targetFurnDefId: null });
    expect(asleep.state.y).toBeGreaterThanOrEqual(TABLE_BOTTOM + FOOTPRINT.radius - 0.05);
    expect(asleep.events).toEqual(['react_done']);
    expect(canOccupy(asleep.state, FOOTPRINT, colliders)).toBe(true);

    // 对照：不带 collision 时照旧走到窝边、安顿到垫子正中
    const plain = lab(false, [nest]);
    const ok = plain.run(
      commandPetReact(pet({ x: 860, y: 318 }, { followCooldownMs: 1e9 }), 'sleep', plain.input({ playerPos: player }), mid()),
      WINDOW_TICKS + 12,
      { playerPos: player },
      (s) => s.mode !== 'react',
    );
    expect(ok.state).toMatchObject({ mode: 'sleep', targetFurnInstanceId: nest.instanceId });
    expect(ok.events).toEqual(['react_done']);
    expect({ x: ok.state.x, y: ok.state.y }).toEqual(petNestSleepPoint(defs, nest));
  });

  describe('57 宠物碰撞：真实房间里（RoomSimulation）接上的是同一套', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    /**
     * RoomSimulation 只有挂上 SVG 以后才持有画面节点；这里不挂载，它构造和每帧会用到的全局只有两个：
     * window（构造时登记竖屏暂停事件）和 document.documentElement.dataset.motion（动效开关）。给它们最小的替身。
     */
    const stubDomGlobals = (): void => {
      vi.stubGlobal('window', new EventTarget());
      vi.stubGlobal('document', { documentElement: { dataset: {} } });
    };

    it('57 宠物碰撞: 被叫到主人身边的那一段加速跑也做扫掠和细格重规划：绕过餐桌，不穿桌子', () => {
      stubDomGlobals();
      // 小伙伴在餐桌下方的空地，主人在餐桌后面：布局格算出来的近路从餐桌左边那一列直直穿过桌腿占地
      const PLAYER = { x: 1030, y: 230 };
      const PET = { x: 1002, y: 336 };
      const scope = new SceneScope();
      const sim = new RoomSimulation(
        scope,
        defs,
        [],
        false,
        { onBubble: () => undefined, onBubblePop: () => undefined, onBallKick: () => undefined },
        true,
        { point: PLAYER, petPoint: PET, facing: 'down', zoneId: 'kitchen' },
      );
      try {
        const step = (dtMs: number): void => (sim as unknown as { tick(dtMs: number): void }).tick(dtMs);
        expect([sim.getPetPose().x, sim.getPetPose().y], '小伙伴站在起点上').toEqual([PET.x, PET.y]);

        // 房间给小伙伴的碰撞上下文里带着授权（餐桌 → 它的实体）和细格重规划
        const ctx = (sim as unknown as { petCollision: PetCollisionContext }).petCollision;
        expect(ctx.ownerInstanceIds!('builtin:dining')).toEqual(['home_dining']);
        expect(typeof ctx.replan).toBe('function');

        let arrivals = 0;
        let unreachable = 0;
        expect(sim.summonPetToPlayerFast(() => (arrivals += 1), () => (unreachable += 1)), '这一段要真的分派出去').toBe(true);
        const intrusions: string[] = [];
        let frames = 0;
        for (; frames < 6000 / 16 && arrivals === 0 && unreachable === 0; frames++) {
          step(16);
          const p = sim.getPetPose();
          if (p.x > 988 && p.x < 1060 && p.y > 258 && p.y < 282) intrusions.push(`frame ${frames + 1} (${p.x.toFixed(1)}, ${p.y.toFixed(1)})`);
        }
        expect(intrusions, '小伙伴的脚点不能落进餐桌的落地范围').toEqual([]);
        expect(unreachable, '绕得过去：不算走不到').toBe(0);
        expect(arrivals, '到了主人身边').toBe(1);
        const end = sim.getPetPose();
        const dist = Math.hypot(end.x - PLAYER.x, end.y - PLAYER.y);
        expect(dist, `停在主人身边：离主人 ${dist.toFixed(1)}`).toBeLessThan(60);
      } finally {
        sim.dispose();
        scope.dispose();
      }
    });

    it('57 Lane C: 房间给小伙伴 / 主角的身位就是共用型号（PET_FOOTPRINT 8 / PLAYER_FOOTPRINT 11），带 actorId；餐桌前的停止距离没变', () => {
      stubDomGlobals();
      const scope = new SceneScope();
      const sim = new RoomSimulation(
        scope,
        defs,
        [],
        true,
        { onBubble: () => undefined, onBubblePop: () => undefined, onBallKick: () => undefined },
        true,
        { point: { x: 1030, y: 230 }, petPoint: { x: 1002, y: 336 }, facing: 'down', zoneId: 'kitchen' },
      );
      try {
        const ctx = (sim as unknown as { petCollision: PetCollisionContext }).petCollision;
        expect(ctx.footprint).toBe(PET_FOOTPRINT);
        expect(ctx.footprint.radius).toBe(8);
        expect(ctx.actorId).toBe('pet:home');
        const playerCtx = (sim as unknown as { playerCollision: { footprint: ActorFootprint; actorId?: string } }).playerCollision;
        expect(playerCtx.footprint).toBe(PLAYER_FOOTPRINT);
        expect(playerCtx.footprint.radius).toBe(11);
        expect(playerCtx.actorId).toBe('player');
        // 用房间给的上下文：从桌子下面往上走，停在离桌腿下沿正好一个身位（半径 8 → 290），每一帧脚下都合法。
        // 这条只测纯接触壳停距，关掉 ctx.replan 防止 100 ms 后自动绕行走开（绕行由专门的重规划用例覆盖）；
        // 每帧合法性直接核对房间真实碰撞几何 ctx.registry（而不是本文件上方只含旧 880 单桌的合成 registry）。
        const stopCtx: PetCollisionContext = { ...ctx, replan: undefined };
        const roomColliders = ctx.registry.queryMapColliders(ctx.mapId);
        let s: PetAiState = pet({ x: 996, y: 318 });
        let path: { x: number; y: number }[] = [{ x: 996, y: 234 }];
        for (let i = 0; i < 12; i++) {
          const a = stepPetFastRun(s, path, 178, DT, (sim as unknown as { nav: ReturnType<typeof homeNav> }).nav, stopCtx, 0);
          s = { ...s, x: a.pos.x, y: a.pos.y, facing: a.facing, path: a.path };
          path = a.path;
          if (a.note.stuckMs !== undefined) {
            s.stuckMs = a.note.stuckMs;
            s.stuckBest = a.note.stuckBest!;
          }
          expect(canOccupy(s, FOOTPRINT, roomColliders), `第 ${i} 帧 (${s.x}, ${s.y})`).toBe(true);
        }
        expect(s.stuckMs).toBeDefined();
        expect(s.y).toBeGreaterThanOrEqual(TABLE_BOTTOM + PET_FOOTPRINT.radius - 0.05);
        expect(s.y).toBeLessThan(TABLE_BOTTOM + PET_FOOTPRINT.radius + 0.5);
        // 布局格从注册表派生：餐桌桌腿下的格子现在也挡小伙伴的粗规划——粗规划和细规划对餐桌的说法一致
        const nav = (sim as unknown as { nav: ReturnType<typeof homeNav> }).nav;
        expect(isPixelWalkable(nav, 996, 267.2), '餐桌左腿下的那一格').toBe(false);
        expect(isPixelWalkable(nav, 996, 316), '餐桌下面的空地').toBe(true);
      } finally {
        sim.dispose();
        scope.dispose();
      }
    });

    it('57 Lane C: 地毯、墙面家具也登记成 none；窝和地毯各自找得到自己的实体，地毯永远不挡路', () => {
      const nest = placed('petbed', 5, 2);
      const rug = placed('rug', 8, 2, 'rug-1');
      const clock = placed('clock', 4, -2, 'clock-1');
      const registry = buildHomeEntityRegistry({ defs, placed: [nest, rug, clock], extendedHome: true });
      expect(homeOwnerInstanceIds(registry, nest.instanceId)).toEqual([nest.instanceId]);
      expect(homeOwnerInstanceIds(registry, rug.instanceId)).toEqual([rug.instanceId]);
      expect(registry.getResolved('rug-1')!.colliders).toHaveLength(0);
      expect(registry.getResolved('clock-1')!.colliders).toHaveLength(0);
      expect(registry.queryMapColliders(MAP).some((c) => c.instanceId === 'rug-1' || c.instanceId === 'clock-1')).toBe(false);
      const rugDef = defs.get('rug')!;
      expect(canOccupy({ x: (8 + rugDef.w / 2) * 40, y: (5 + rugDef.h / 2) * 40 }, FOOTPRINT, registry.queryMapColliders(MAP)), '地毯正中间随便站').toBe(true);
    });

    describe('74 窄通道回归：宠物家具旁停留 / 地面原地动作给主角让路（57 号 §4.5 同一规则）', () => {
      const starterItems = buildHomeStarterLayout(content, 'rabbit', START).placed;
      const starterRegistry = buildHomeEntityRegistry({ defs, placed: starterItems, extendedHome: true });
      const starterColliders = starterRegistry.queryMapColliders(MAP);
      const PET_NARROW = { x: 552, y: 182 };
      const PLAYER_FROM = { x: 470, y: 172 };
      const PLAYER_GOAL = { x: 696, y: 186 };

      const freeAction = (timerMs: number): PetActionState => ({
        id: 'rabbit_watch',
        anim: 'stand',
        phase: 'free',
        surfaceId: null,
        timerMs,
        totalMs: timerMs,
        holdMs: timerMs,
        from: null,
        to: null,
        exits: [],
        after: null,
        faceX: null,
        token: 4242,
        via: [],
        legMs: 0,
        climb: [],
      });

      const runDoorPassage = (petState: PetAiState): { arrivals: number; unreachable: number; maxShift: number } => {
        stubDomGlobals();
        const scope = new SceneScope();
        const sim = new RoomSimulation(
          scope,
          defs,
          starterItems,
          false,
          { onBubble: () => undefined, onBubblePop: () => undefined, onBallKick: () => undefined },
          true,
          { point: PLAYER_FROM, petPoint: PET_NARROW, facing: 'down', zoneId: 'living' },
        );
        try {
          (sim as unknown as { pet: PetAiState }).pet = petState;
          let arrivals = 0;
          let unreachable = 0;
          const status = sim.walkPlayerToPoint(PLAYER_GOAL, PLAYER_GOAL.x, () => { arrivals += 1; }, { onUnreachable: () => { unreachable += 1; } });
          expect(status, '去玄关门的移动真实派出').not.toBe('unreachable');
          let maxShift = 0;
          for (let i = 0; i < 240 && arrivals === 0 && unreachable === 0; i += 1) {
            (sim as unknown as { tick(dtMs: number): void }).tick(50);
            const p = sim.getPetPose();
            maxShift = Math.max(maxShift, Math.hypot(p.x - PET_NARROW.x, p.y - PET_NARROW.y));
            expect(canOccupy({ x: p.x, y: p.y }, PET_FOOTPRINT, starterColliders), `第 ${i} 帧宠物脚点 (${p.x.toFixed(1)}, ${p.y.toFixed(1)}) 不插进静态家具`).toBe(true);
          }
          return { arrivals, unreachable, maxShift };
        } finally {
          sim.dispose();
          scope.dispose();
        }
      };

      it('74 窄通道: 兔子在饮水台旁原地 rabbit_watch（autonomy free 相）把路过玄关的玩家让过去，全程不穿家具', () => {
        expect(canOccupy(PLAYER_GOAL, PLAYER_FOOTPRINT, starterColliders)).toBe(true);
        const r = runDoorPassage(pet(PET_NARROW, { species: 'rabbit', mode: 'autonomy', action: freeAction(60_000) }));
        expect(r.unreachable, '玩家不再被宠物卡死在饮水台与走廊之间').toBe(0);
        expect(r.arrivals, '玩家真实走到玄关目标点').toBe(1);
        expect(r.maxShift, '兔子主动侧移让开窄通道').toBeGreaterThan(8);
      });

      it('74 窄通道: 宠物 visit_furn 已到家具旁停留互动（含喝水台）也给路过主角让路', () => {
        const r = runDoorPassage(pet(PET_NARROW, {
          mode: 'visit_furn',
          visitArrived: true,
          targetFurnDefId: 'pet_fountain',
          targetFurnInstanceId: 'starter_pet_fountain',
          timerMs: 60_000,
          action: null,
        }));
        expect(r.unreachable).toBe(0);
        expect(r.arrivals).toBe(1);
        expect(r.maxShift).toBeGreaterThan(8);
      });

      it('74 窄通道让路边界: 授权锁定（dockLocked）/ 起跳离地（lift>0）/ 睡觉中的宠物不被原地让路挪动，普通对照组照让', () => {
        const actorRegistry = buildHomeEntityRegistry({ defs, placed: starterItems, extendedHome: true });
        actorRegistry.upsertActor({ id: 'pet:home', mapId: MAP, footprint: PET_FOOTPRINT, pos: PET_NARROW });
        const collisionWithActor: PetCollisionContext = { registry: actorRegistry, mapId: MAP, footprint: PET_FOOTPRINT, actorId: 'pet:home' };
        const L = lab(true, starterItems, collisionWithActor);
        const PRESS_POS = { x: 562, y: 176 };
        const placePressingPlayer = () => {
          actorRegistry.upsertActor({ id: 'player', mapId: MAP, footprint: PLAYER_FOOTPRINT, pos: PRESS_POS });
        };
        const press: Partial<PetStepInput> = { playerPos: PRESS_POS, playerStill: false, sleeping: false };

        placePressingPlayer();
        const visiting = pet(PET_NARROW, { mode: 'visit_furn', visitArrived: true, targetFurnDefId: 'pet_fountain', targetFurnInstanceId: 'starter_pet_fountain', timerMs: 60_000, action: null });
        const vFree = L.run(visiting, 10, press);
        expect(Math.hypot(vFree.state.x - PET_NARROW.x, vFree.state.y - PET_NARROW.y), '未锁定的 visit_furn 对照组会侧移').toBeGreaterThan(0.5);
        placePressingPlayer();
        const vLocked = L.run({ ...visiting, dockLocked: true }, 10, press);
        expect({ x: vLocked.state.x, y: vLocked.state.y }, 'dockLocked=true 时保持原位不让路').toEqual(PET_NARROW);

        placePressingPlayer();
        const groundFree = pet(PET_NARROW, { species: 'rabbit', mode: 'autonomy', action: freeAction(60_000), lift: 0 });
        const gFree = L.run(groundFree, 10, press);
        expect(Math.hypot(gFree.state.x - PET_NARROW.x, gFree.state.y - PET_NARROW.y), '地面 free 相未离地对照组会侧移').toBeGreaterThan(0.5);
        placePressingPlayer();
        const gAir = L.run({ ...groundFree, lift: 0.4 }, 10, press);
        expect({ x: gAir.state.x, y: gAir.state.y }, 'lift>0 离地中不做地面侧移').toEqual(PET_NARROW);

        placePressingPlayer();
        const sleeping = pet(PET_NARROW, { mode: 'sleep', timerMs: 10_000 });
        const slept = L.run(sleeping, 10, { ...press, sleeping: true });
        expect({ x: slept.state.x, y: slept.state.y }, '睡觉中不被让路推醒挪位').toEqual(PET_NARROW);
      });
    });
  });
});
