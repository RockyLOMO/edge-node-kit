/**
 * 49 号 §7：四种小伙伴的专属行为、地速和表面附着的完整来回（纯规则：假时钟 + 固定随机数）。
 *
 * - 目录：26 项（猫 7、狗 7、鸭 5、兔 7），id 唯一，权重和持续时间对得上方案 §7.1；
 * - 决策：按物种权重在 跟随 / 漫步 / 休息 / 逛家具 / 专属行为 里选；专属动作有 30 / 60 秒冷却，选不中 5 秒内不再试；
 * - 附着：走过去 → 上去 → 待着 → 下来 → 落地，全程只占同一个 slot；在面上不做地面寻路、不悬空；
 * - 主人优先：主人要用这个面 / 叫它 / 让它睡觉，它先安全下来再照办；预约被主人顶掉就不上了；家具没了当场落地；
 * - 没有出口时留在面上等，不瞬移；鸭子的水面要真的有水；猫爬架一层一层上、原路下；
 * - 不给 species 时一切都和原来一样。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { advanceAlongPath, build2DNavGrid, buildNavGrid, isPixelWalkable } from '../../../src/core/home/roomNav';
import { GARDEN_MIN_COL, HOME_MIN_COL, HOME_TOTAL_COLS } from '../../../src/core/home/room';
import { OccupancyManager } from '../../../src/core/scene/navigation/spatialAnchors';
import { SurfaceBoard, buildHomeSurfaces, type SurfaceContext } from '../../../src/core/scene/actor/surfaceAttachment';
import { PET_ACTIONS, PET_SPECIES_ACTIONS, PET_SPECIES_GAIT, PET_SPECIES_WEIGHTS, petActionOf, pickDecision, pickWeighted } from '../../../src/core/scene/actor/petSpecies';
import {
  PET_ACTOR,
  carryPetWithSurface,
  commandPetFollow,
  commandPetReact,
  createPetAiState,
  dropPetFromGoneSurface,
  petIsRunning,
  petLeaveSurface,
  setPetDockFocus,
  stepPetAi,
  type PetAiState,
  type PetStepInput,
} from '../../../src/core/actor/petAi';
import { loadContent } from '../../helpers';
import { renderPet4DirInner, renderPetSVG } from '../../../src/renderers/actor/pets';
import type { PetKind, PlacedFurniture } from '../../../src/core/types';

const content = loadContent();
const defs = content.furniture;
const placed = (furnitureId: string, x: number, y: number, instanceId = `${furnitureId}-1`): PlacedFurniture =>
  ({ instanceId, furnitureId, x, y, rotation: 0, z: 0 }) as PlacedFurniture;
/** 只铺室内五区：49 号的用例不管 50 号的院子，院子里的面另见 doc50Garden（62 号 V3 室内到 GARDEN_MIN_COL=31） */
const INDOOR_COLS = GARDEN_MIN_COL - HOME_MIN_COL;
const homeNav = (items: readonly PlacedFurniture[] = []) => buildNavGrid(defs, items, { minCol: HOME_MIN_COL, cols: INDOOR_COLS });
const SEC = 1000;
const START = 500_000;

/** 按顺序吐出这些随机数，用完后一直用最后一个 */
const seq = (...values: number[]): (() => number) => {
  let i = 0;
  return () => {
    const v = values[Math.min(i, values.length - 1)]!;
    i += 1;
    return v;
  };
};
/** 第一次决策落到「专属行为」、抽到候选里的第一项、持续取最短 */
const speciesRand = (): (() => number) => seq(0.95, 0, 0);
const mid = (): (() => number) => seq(0.5);

/** 一间「实验室」：整屋导航 + 表面占用簿 + 可拨动的时钟 */
function lab(items: readonly PlacedFurniture[] = [], ctx: SurfaceContext = {}) {
  const nav = homeNav(items);
  const occupancy = new OccupancyManager();
  const surfaces = new SurfaceBoard(occupancy);
  surfaces.rebuild(buildHomeSurfaces({ nav, defs, placed: items }));
  let now = START;
  const input = (over: Partial<PetStepInput> = {}): PetStepInput => ({
    nav,
    defs,
    placed: items,
    playerPos: { x: 200, y: 300 },
    sleeping: false,
    surfaces,
    surfaceCtx: ctx,
    nowMs: now,
    ...over,
  });
  /** 每步 50 毫秒往前走，最多 ms 毫秒，直到 until 为真；记下路上发生的事件 */
  const run = (
    state: PetAiState,
    ms: number,
    over: Partial<PetStepInput> = {},
    until?: (s: PetAiState) => boolean,
    rand: () => number = mid(),
  ): { state: PetAiState; events: string[] } => {
    let s = state;
    const events: string[] = [];
    for (let t = 0; t < ms; t += 50) {
      if (until?.(s)) break;
      now += 50;
      const res = stepPetAi(s, input({ nowMs: now, ...over }), 50, rand);
      s = res.state;
      for (const ev of res.events) events.push(ev.type === 'surface_phase' ? `${ev.type}:${ev.phase}` : ev.type);
    }
    return { state: s, events };
  };
  return { nav, surfaces, input, run, claims: (): number => occupancy.count() };
}

/** 一只刚要做完决定的空闲小伙伴（倒计时只剩 1 毫秒）；位置直接给（createPetAiState 会把起点夹回旧客厅，这里要五区任意位置） */
const pet = (species: PetKind, at: { x: number; y: number }, over: Partial<PetAiState> = {}): PetAiState => ({
  ...createPetAiState(at),
  x: at.x,
  y: at.y,
  species,
  timerMs: 1,
  ...over,
});
/** 这个物种里，除了 keep 其余专属动作都刚做过（冷却中）——决策只能落到 keep 上 */
const only = (species: PetKind, keep: string): Record<string, number> =>
  Object.fromEntries(PET_SPECIES_ACTIONS[species].filter((a) => a.id !== keep).map((a) => [a.id, START]));
const phase = (s: PetAiState): string => (s.mode === 'autonomy' && s.action ? s.action.phase : s.mode);

/** 让猫从「蜷到床上」走到待在床上那一步（每次一间新的实验室，免得冷却和占用互相串） */
function catOnBed(): { L: ReturnType<typeof lab>; state: PetAiState; events: string[] } {
  const L = lab();
  const up = L.run(pet('cat', { x: -240, y: 330 }, { actionLastAt: only('cat', 'cat_curl') }), 6000, {}, (s) => s.action?.phase === 'attached', speciesRand());
  return { L, state: up.state, events: up.events };
}

describe('49 号 §7.1：专属行为目录', () => {
  it('一共 26 项：猫 7、狗 7、鸭 5、兔 7，id 唯一，每一项都有权重、持续时间和画面动作名', () => {
    expect(PET_ACTIONS).toHaveLength(26);
    for (const [species, count] of [
      ['cat', 7],
      ['dog', 7],
      ['duck', 5],
      ['rabbit', 7],
    ] as const) {
      expect(PET_SPECIES_ACTIONS[species].filter((a) => a.species === species), species).toHaveLength(count);
    }
    expect(new Set(PET_ACTIONS.map((a) => a.id)).size).toBe(26);
    for (const a of PET_ACTIONS) {
      expect(a.weight, a.id).toBeGreaterThan(0);
      expect(a.hold[0], a.id).toBeGreaterThanOrEqual(0);
      expect(a.hold[1], a.id).toBeGreaterThanOrEqual(a.hold[0]);
      expect(a.anim, a.id).toBeTruthy();
      expect(a.cooldownMs, a.id).toBeGreaterThanOrEqual(30 * SEC);
      // 不凭空造目标：要么是原地动作，要么写清楚了要哪种表面 / 走到哪件家具旁；写了 owners 的必须同时写了 surface
      expect(a.surface !== undefined || a.walkTo !== undefined || a.owners === undefined, a.id).toBe(true);
    }
  });

  it('权重和持续对得上方案表；长休息（蜷缩、床边趴、缩成一团）冷却 60 秒', () => {
    const at = (id: string) => petActionOf(id)!;
    expect(at('cat_jump_up')).toMatchObject({ weight: 20, hold: [8 * SEC, 15 * SEC], surface: ['rest', 'perch'] });
    expect(at('cat_climb')).toMatchObject({ weight: 18, surface: ['perch'], owners: ['cat_tree'] });
    expect(at('cat_watch_window')).toMatchObject({ weight: 12, owners: ['builtin:window'] });
    expect(at('cat_curl')).toMatchObject({ weight: 20, hold: [15 * SEC, 30 * SEC], cooldownMs: 60 * SEC });
    expect(at('cat_stretch')).toMatchObject({ weight: 10, hold: [2 * SEC, 2 * SEC] });
    expect(at('cat_groom')).toMatchObject({ weight: 12, hold: [3 * SEC, 5 * SEC] });
    expect(at('cat_scratch')).toMatchObject({ weight: 8, walkTo: ['cat_tree'] });
    expect(at('dog_guard')).toMatchObject({ weight: 25, hold: [15 * SEC, 30 * SEC], owners: ['builtin:front-door-threshold'], when: 'player_near_door' });
    expect(at('dog_bedside')).toMatchObject({ weight: 25, hold: [20 * SEC, 40 * SEC], cooldownMs: 60 * SEC, when: 'player_in_bedroom' });
    expect(at('dog_wait')).toMatchObject({ weight: 15, hold: [10 * SEC, 20 * SEC], when: 'player_still' });
    expect(at('dog_wag')).toMatchObject({ weight: 10, hold: [3 * SEC, 3 * SEC], when: 'player_near' });
    expect(at('dog_sniff')).toMatchObject({ weight: 10, hold: [2 * SEC, 4 * SEC], walkTo: 'any' });
    expect(at('dog_roll')).toMatchObject({ weight: 5, hold: [2 * SEC, 2 * SEC] });
    expect(at('dog_fetch')).toMatchObject({ weight: 10, when: 'live_ball' });
    expect(at('duck_enter_swim')).toMatchObject({ weight: 40, hold: [10 * SEC, 25 * SEC], surface: ['water'] });
    expect(at('duck_splash')).toMatchObject({ weight: 20, hold: [3 * SEC, 5 * SEC], surface: ['water'] });
    expect(at('duck_shake')).toMatchObject({ weight: 10, hold: [2 * SEC, 2 * SEC] });
    expect(at('duck_flap')).toMatchObject({ weight: 15, hold: [2 * SEC, 2 * SEC] });
    expect(at('duck_peck')).toMatchObject({ weight: 15, hold: [2 * SEC, 2 * SEC] });
    expect(at('rabbit_watch')).toMatchObject({ weight: 25, hold: [3 * SEC, 6 * SEC] });
    expect(at('rabbit_nose')).toMatchObject({ weight: 10, hold: [2 * SEC, 2 * SEC] });
    expect(at('rabbit_ears')).toMatchObject({ weight: 10, hold: [2 * SEC, 3 * SEC] });
    expect(at('rabbit_binky')).toMatchObject({ weight: 15, hold: [1 * SEC, 2 * SEC] });
    expect(at('rabbit_nibble')).toMatchObject({ weight: 15, hold: [3 * SEC, 5 * SEC], walkTo: ['paw_bowl'] });
    expect(at('rabbit_loaf')).toMatchObject({ weight: 15, hold: [10 * SEC, 20 * SEC], cooldownMs: 60 * SEC });
    expect(at('rabbit_hide')).toMatchObject({ weight: 10, hold: [5 * SEC, 10 * SEC], surface: ['shelter'], owners: ['toy_tunnel'] });
    // 每个物种的权重和：猫 / 鸭 / 兔各 100，狗 100
    for (const species of ['cat', 'dog', 'duck', 'rabbit'] as const) {
      expect(PET_SPECIES_ACTIONS[species].reduce((sum, a) => sum + a.weight, 0), species).toBe(100);
    }
  });

  it('物种权重、地速和按权重抽选', () => {
    expect(PET_SPECIES_WEIGHTS.cat).toEqual({ follow: 15, wander: 15, rest: 20, furniture: 10, species: 40 });
    expect(PET_SPECIES_WEIGHTS.dog).toEqual({ follow: 35, wander: 15, rest: 20, furniture: 10, species: 20 });
    expect(PET_SPECIES_WEIGHTS.duck).toEqual({ follow: 20, wander: 20, rest: 10, furniture: 10, species: 40 });
    expect(PET_SPECIES_WEIGHTS.rabbit).toEqual({ follow: 15, wander: 15, rest: 10, furniture: 10, species: 40 });
    expect(PET_SPECIES_GAIT).toEqual({
      cat: { walk: 74, run: 120, stride: 15 },
      dog: { walk: 80, run: 132, stride: 18 },
      duck: { walk: 62, run: 90, stride: 13 },
      rabbit: { walk: 70, run: 115, stride: 22 },
    });
    expect(pickWeighted([], mid())).toBeNull();
    expect(pickWeighted([{ weight: 0 }], mid())).toBeNull();
    expect(pickWeighted([{ id: 'a', weight: 1 }, { id: 'b', weight: 3 }], seq(0.2))!.id).toBe('a');
    expect(pickWeighted([{ id: 'a', weight: 1 }, { id: 'b', weight: 3 }], seq(0.9))!.id).toBe('b');
    expect(pickDecision('cat', seq(0))).toBe('follow');
    expect(pickDecision('cat', seq(0.3))).toBe('rest');
    expect(pickDecision('cat', seq(0.7))).toBe('species');
    expect(pickDecision('dog', seq(0.5))).toBe('rest');
    expect(pickDecision('dog', seq(0.95))).toBe('species');
  });
});

describe('49 号 §6–7：表面附着的完整来回', () => {
  it('猫蜷到床上：走过去 → 跳上去 → 待着 → 下来 → 落地，全程只占床这一个面', () => {
    const { L, state: onBed, events } = catOnBed();
    const bed = L.surfaces.get('builtin:bedroom_bed#top')!;
    expect(onBed.action).toMatchObject({ id: 'cat_curl', phase: 'attached', anim: 'curl', surfaceId: bed.id });
    // 待在床上：脚底在床面的点上，画面抬起来、排在家具上面，面是它的、状态是 occupied
    expect({ x: onBed.x, y: onBed.y }).toEqual(bed.surfaceAnchor);
    expect(onBed).toMatchObject({ mode: 'autonomy', lift: bed.height, sortY: bed.sortY, path: [] });
    expect(events).toEqual(['surface_phase:mount', 'surface_phase:attached']);
    expect(L.surfaces.holder(bed.id)).toBe(PET_ACTOR);
    expect(L.surfaces.status(bed.id)).toBe('occupied');
    // 落地：站在出口上（可走），不再抬着，面也放开了；做过的动作记下了时间
    const landed = L.run(onBed, 40 * SEC, {}, (s) => s.mode === 'idle');
    expect(landed.state).toMatchObject({ mode: 'idle', lift: 0, sortY: null, action: null });
    expect(isPixelWalkable(L.nav, landed.state.x, landed.state.y)).toBe(true);
    expect(bed.exitAnchors).toContainEqual({ x: landed.state.x, y: landed.state.y });
    expect(landed.events.slice(-2)).toEqual(['surface_phase:dismount', 'surface_phase:ground']);
    expect(L.surfaces.status(bed.id)).toBe('free');
    expect(landed.state.actionLastAt?.cat_curl).toBe(START + 50);
    expect(L.claims(), 'the shared occupancy manager has nothing left').toBe(0);
  });

  it('路上每一段都看得到：approach → mount → attached → dismount → idle，待着的那段最久', () => {
    const L = lab();
    const cat = pet('cat', { x: -240, y: 330 }, { actionLastAt: only('cat', 'cat_curl') });
    const seen: string[] = [];
    const frames: Record<string, number> = {};
    let s = cat;
    const rand = speciesRand();
    for (let i = 0; i < 700 && !(i > 2 && s.mode === 'idle'); i++) {
      s = stepPetAi(s, L.input({ nowMs: START + (i + 1) * 50 }), 50, rand).state;
      const phaseName = phase(s);
      if (seen[seen.length - 1] !== phaseName) seen.push(phaseName);
      frames[phaseName] = (frames[phaseName] ?? 0) + 1;
    }
    expect(seen).toEqual(['approach', 'mount', 'attached', 'dismount', 'idle']);
    expect(frames.mount, '500 ms of jumping up at 50 ms a frame').toBe(10);
    expect(frames.dismount).toBe(10);
    expect(frames.attached).toBe(300);
  });

  it('猫爬架一层一层上、原路一层一层下；三层平台都在同一个实例上', () => {
    const L = lab([placed('cat_tree', 2, 1)]);
    const tree = ['low', 'mid', 'top'].map((slot) => L.surfaces.get(`cat_tree-1#${slot}`)!);
    // 三个平台里离猫最近的是底层：这次要看它爬到顶，所以把底层、中层先让别的动物占着，候选只剩顶层
    const cat = pet('cat', { x: 120, y: 250 }, { actionLastAt: only('cat', 'cat_climb') });
    for (const d of [tree[0]!, tree[1]!]) L.surfaces.reserve(d.id, 'npc:x', 77, 1);
    const first = stepPetAi(cat, L.input({ nowMs: START + 50 }), 50, speciesRand()).state;
    expect(first.action).toMatchObject({ id: 'cat_climb', phase: 'approach', surfaceId: tree[2]!.id });
    expect(first.action!.climb).toEqual([tree[0]!.surfaceAnchor, tree[1]!.surfaceAnchor]);
    const top = L.run(first, 8000, {}, (s) => s.action?.phase === 'attached' && s.action.timerMs < 8000);
    expect({ x: top.state.x, y: top.state.y }).toEqual(tree[2]!.surfaceAnchor);
    expect(top.events).toEqual(['surface_phase:mount', 'surface_phase:attached']);
    // 上去一共 500 毫秒（三段各 167）；待 8 秒后原路三层下到地面
    expect(top.state.action).toMatchObject({ via: [], climb: [tree[0]!.surfaceAnchor, tree[1]!.surfaceAnchor], legMs: 167 });
    const down = L.run(top.state, 20 * SEC, {}, (s) => s.mode === 'idle');
    expect(down.events.slice(-2)).toEqual(['surface_phase:dismount', 'surface_phase:ground']);
    expect(isPixelWalkable(L.nav, down.state.x, down.state.y)).toBe(true);
    for (const d of tree) expect(L.surfaces.status(d.id), d.id).toBe(d === tree[2] ? 'free' : 'reserved');
  });

  it('主人的预约顶掉还在路上的小伙伴：它不上了，回到空闲（面记在主人名下）', () => {
    const L = lab();
    const bed = L.surfaces.get('builtin:bedroom_bed#top')!;
    const going = stepPetAi(pet('cat', { x: -60, y: 330 }, { actionLastAt: only('cat', 'cat_curl') }), L.input({ nowMs: START + 50 }), 50, speciesRand()).state;
    expect(going.action?.phase).toBe('approach');
    expect(L.surfaces.holder(bed.id)).toBe(PET_ACTOR);
    expect(L.surfaces.reserve(bed.id, 'player', 9, 3), 'the player takes the bed the cat has not reached yet').toBe(true);
    const after = L.run(going, 2000, {}, (s) => s.mode !== 'autonomy');
    expect(after.state).toMatchObject({ mode: 'idle', action: null, lift: 0 });
    expect(after.state.y, 'it never set foot on the bed (still on the floor below it)').toBeGreaterThan(280);
    expect(L.surfaces.holder(bed.id)).toBe('player');
  });
  it('主人要用这张床：不用等它让位；小伙伴平滑落到出口，落地后该干嘛干嘛', () => {
    const { L, state: onBed } = catOnBed();
    const bed = L.surfaces.get('builtin:bedroom_bed#top')!;
    const leaving = petLeaveSurface(onBed, L.nav, { kind: 'follow', playerPos: { x: 300, y: 330 } });
    expect(leaving.leaving).toBe(true);
    expect(leaving.state.action).toMatchObject({ phase: 'dismount', after: { kind: 'follow' } });
    expect({ x: leaving.state.x, y: leaving.state.y }, 'the move starts from where it is: no teleport').toEqual(bed.surfaceAnchor);
    const mid = L.run(leaving.state, 200);
    expect(mid.state.action?.phase).toBe('dismount');
    expect(mid.state.x).not.toBe(bed.surfaceAnchor.x);
    expect(mid.state.y).toBeGreaterThan(bed.surfaceAnchor.y);
    const landed = L.run(mid.state, 3000, {}, (s) => s.mode !== 'autonomy');
    expect(landed.state.mode).toBe('follow_player');
    expect(landed.state).toMatchObject({ lift: 0, sortY: null, action: null });
    expect(landed.state.path.length).toBeGreaterThan(0);
    expect(isPixelWalkable(L.nav, landed.state.x, landed.state.y)).toBe(true);
    expect(L.surfaces.status(bed.id), 'the bed is free again').toBe('free');
    expect(L.surfaces.reserve(bed.id, 'player', 9, 3)).toBe(true);
  });
  it('在面上被打开动作条 / 被叫去做动作 / 被叫去睡觉：都是先下来再做', () => {
    const dockedOn = catOnBed();
    const docked = dockedOn.L.run(setPetDockFocus(dockedOn.state, true), 3000, {}, (s) => s.dockLocked && s.mode === 'idle');
    expect(docked.state).toMatchObject({ dockLocked: true, mode: 'idle', lift: 0, action: null });
    expect(dockedOn.L.surfaces.status('builtin:bedroom_bed#top')).toBe('free');

    const washedOn = catOnBed();
    const washed = washedOn.L.run(commandPetReact(washedOn.state, 'wash', washedOn.L.input(), seq(0.5)), 3000, {}, (s) => s.mode === 'react');
    expect(washed.state).toMatchObject({ mode: 'react', reactKind: 'wash', lift: 0 });

    const sleptOn = catOnBed();
    const asleep = sleptOn.L.run(sleptOn.state, 3000, { sleeping: true }, (s) => s.mode === 'sleep');
    expect(asleep.state).toMatchObject({ mode: 'sleep', lift: 0, action: null });
    expect(isPixelWalkable(sleptOn.L.nav, asleep.state.x, asleep.state.y)).toBe(true);
  });
  it('家具被拖走 / 删除：趴在上面的伙伴当场落回它上来时记下的出口，不悬空', () => {
    const L = lab([placed('petbed', 6, 4)]);
    const nest = L.surfaces.get('petbed-1#top')!;
    const rabbit = pet('rabbit', { x: 280, y: 360 }, { actionLastAt: only('rabbit', 'rabbit_loaf') });
    const up = L.run(rabbit, 6000, {}, (s) => s.action?.phase === 'attached', speciesRand());
    expect(up.state.action).toMatchObject({ id: 'rabbit_loaf', surfaceId: nest.id, anim: 'loaf' });
    expect(L.surfaces.rebuild([]), 'the one that was on it is reported').toEqual([PET_ACTOR]);
    const landed = dropPetFromGoneSurface(up.state, L.nav);
    expect(landed).toMatchObject({ mode: 'idle', lift: 0, sortY: null, action: null });
    expect(isPixelWalkable(L.nav, landed.x, landed.y)).toBe(true);
    expect(nest.exitAnchors).toContainEqual({ x: landed.x, y: landed.y });
    const neverOn = { ...createPetAiState({ x: 100, y: 300 }), mode: 'idle' as const };
    expect(dropPetFromGoneSurface(neverOn, L.nav), 'a pet that was never on a surface is left alone').toBe(neverOn);
  });

  it('家具只是被拖到别处（面还在）：趴在上面的跟着家具走，不落地、不悬空；正在跳上去的改奔新的落点', () => {
    const L = lab([placed('petbed', 6, 4)]);
    const nest = L.surfaces.get('petbed-1#top')!;
    const rabbit = pet('rabbit', { x: 280, y: 360 }, { actionLastAt: only('rabbit', 'rabbit_loaf') });
    const up = L.run(rabbit, 6000, {}, (s) => s.action?.phase === 'attached', speciesRand());
    expect(up.state).toMatchObject({ x: nest.surfaceAnchor.x, y: nest.surfaceAnchor.y, lift: nest.height, sortY: nest.sortY });
    // 挪一格：同一张窝、同一个面 id，面上的点变了
    L.surfaces.rebuild(buildHomeSurfaces({ nav: buildNavGrid(defs, [placed('petbed', 5, 4)], { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS }), defs, placed: [placed('petbed', 5, 4)] }));
    const moved = L.surfaces.get('petbed-1#top')!;
    expect(moved.surfaceAnchor).not.toEqual(nest.surfaceAnchor);
    const carried = carryPetWithSurface(up.state, moved);
    expect(carried).toMatchObject({ mode: 'autonomy', lift: moved.height, sortY: moved.sortY, action: { id: 'rabbit_loaf', phase: 'attached', surfaceId: moved.id } });
    expect({ x: carried.x, y: carried.y }).toEqual(moved.surfaceAnchor);
    expect(carried.action!.exits).toBe(moved.exitAnchors);
    expect(L.surfaces.holder(moved.id), 'the surface is still its own').toBe(PET_ACTOR);
    // 待够了照常从新位置下来，落在新的出口上
    const landed = L.run(carried, 40 * SEC, {}, (s) => s.mode === 'idle');
    expect(landed.state).toMatchObject({ mode: 'idle', lift: 0, action: null });
    expect(moved.exitAnchors).toContainEqual({ x: landed.state.x, y: landed.state.y });
    // 正在跳上去的：落点改成新的面上点；还在走过去的、正在下来的不变
    const mounting = { ...up.state, action: { ...up.state.action!, phase: 'mount' as const, to: { x: 1, y: 2 } } };
    expect(carryPetWithSurface(mounting, moved).action).toMatchObject({ phase: 'mount', to: moved.surfaceAnchor });
    for (const phase of ['approach', 'dismount'] as const) {
      const other = { ...up.state, action: { ...up.state.action!, phase } };
      expect(carryPetWithSurface(other, moved)).toBe(other);
    }
  });

  it('一个出口都没有：留在面上过半秒再试，不瞬移、不穿家具；挂着的事也不丢', () => {
    const { L, state: onBed } = catOnBed();
    const bed = L.surfaces.get('builtin:bedroom_bed#top')!;
    const nowhere = build2DNavGrid({ originX: 0, originY: 0, cols: 40, rows: 20, cellSize: 20, defaultWalkable: false, blockedRects: [] });
    const waiting = petLeaveSurface({ ...onBed, action: { ...onBed.action!, timerMs: 100 } }, nowhere, { kind: 'dock' });
    expect(waiting.leaving).toBe(true);
    expect(waiting.state.action).toMatchObject({ phase: 'attached', timerMs: 500, after: { kind: 'dock' } });
    const still = L.run(waiting.state, 3000, { nav: nowhere }, undefined, mid());
    expect(still.state.action).toMatchObject({ phase: 'attached', after: { kind: 'dock' } });
    expect({ x: still.state.x, y: still.state.y }).toEqual(bed.surfaceAnchor);
    expect(L.surfaces.holder(bed.id), 'still its own bed while it waits').toBe(PET_ACTOR);
    // 路一旦通了就下来，然后把挂着的事办了
    const later = L.run(still.state, 3000, {}, (s) => s.dockLocked && s.mode === 'idle');
    expect(later.state).toMatchObject({ dockLocked: true, mode: 'idle', lift: 0 });
    expect(isPixelWalkable(L.nav, later.state.x, later.state.y)).toBe(true);
  });

  it('待够了但出口全被主人站着：换下一个出口；主人让开后从最近的出口下', () => {
    const { L, state: onBed } = catOnBed();
    const bed = L.surfaces.get('builtin:bedroom_bed#top')!;
    const first = bed.exitAnchors[0]!;
    const down = L.run({ ...onBed, action: { ...onBed.action!, timerMs: 100 } }, 2000, { playerPos: first }, (s) => s.mode === 'idle');
    expect(down.state.mode).toBe('idle');
    expect({ x: down.state.x, y: down.state.y }).not.toEqual(first);
    expect(bed.exitAnchors).toContainEqual({ x: down.state.x, y: down.state.y });
  });
});

describe('49 号 §7：每种伙伴做自己会做的事', () => {
  it('pet tub hops clear the rim and leave the duck face visible', () => {
    const withWater = lab([], { waterOn: ['builtin:bath_tub'] });
    const tub = withWater.surfaces.get('builtin:bath_tub#water')!;
    const duck = () => pet('duck', { x: -280, y: 330 }, { actionLastAt: only('duck', 'duck_enter_swim') });
    // 大浴缸前壳 y=280-42，遮挡层 284，后壁层 278。鸭嘴下沿在脚点上方 (100-64)×0.54。
    const rimY = 238;
    const mount = withWater.run(duck(), 6000, {}, (s) => s.action?.phase === 'mount', speciesRand());
    expect(mount.state.action?.phase).toBe('mount');
    expect(mount.state.sortY ?? mount.state.y).toBeGreaterThan(284);
    const peak = withWater.run(mount.state, tub.mountMs / 2).state;
    expect(peak.action?.phase).toBe('mount');
    expect(peak.y - peak.lift!).toBeLessThan(rimY - 4);
    const up = withWater.run(peak, tub.mountMs / 2);
    expect(up.state.action).toMatchObject({ id: 'duck_enter_swim', phase: 'attached', anim: 'swim', surfaceId: tub.id });
    expect({ x: up.state.x, y: up.state.y }).toEqual(tub.surfaceAnchor);
    expect(up.state.lift).toBe(0);
    expect(up.state.sortY).toBeGreaterThan(278);
    expect(up.state.sortY).toBeLessThan(284);
    expect(up.state.y).toBeGreaterThan(rimY);
    expect(up.state.y - 36 * 0.54).toBeLessThan(rimY - 4);
    expect([...mount.events, ...up.events]).toEqual(['surface_phase:mount', 'surface_phase:attached']);
    const leaving = withWater.run(up.state, 30 * SEC, {}, (s) => s.action?.phase === 'dismount');
    const outPeak = withWater.run(leaving.state, tub.dismountMs / 2).state;
    expect(outPeak.y - outPeak.lift!).toBeLessThan(rimY - 4);
    const out = withWater.run(outPeak, tub.dismountMs / 2);
    expect([...leaving.events, ...out.events]).toEqual(['surface_phase:dismount', 'surface_phase:ground']);
    expect(out.state).toMatchObject({ lift: 0, sortY: null, mode: 'idle' });
    expect(isPixelWalkable(withWater.nav, out.state.x, out.state.y)).toBe(true);

    // 主人中途召回时，先从当前高度飞完降落段，再释放占用。
    const interrupted = lab([], { waterOn: [tub.owner] });
    const start = interrupted.run(duck(), 6000, {}, (s) => s.action?.phase === 'mount', speciesRand());
    const airborne = interrupted.run(start.state, tub.mountMs / 2).state;
    const cancel = petLeaveSurface(airborne, interrupted.nav).state;
    const next = interrupted.run(cancel, 50).state;
    expect(Math.abs((next.y - next.lift!) - (airborne.y - airborne.lift!))).toBeLessThan(10);
    const landed = interrupted.run(next, tub.dismountMs, {}, (s) => s.mode === 'idle').state;
    expect(landed).toMatchObject({ lift: 0, sortY: null, action: null });
    expect(interrupted.surfaces.status(tub.id)).toBe('free');

    const dry = lab();
    const nowhere = dry.run(duck(), 200, {}, (s) => (s.failCooldownMs ?? 0) > 0, speciesRand());
    expect(nowhere.state.mode).not.toBe('autonomy');
    expect(nowhere.state.failCooldownMs, 'nothing it can do right now: no more species tries for 5 s').toBe(5000);
    expect(dry.surfaces.status('builtin:bath_tub#water')).toBe('free');
  });
  it('主人睡着时狗到床边趴着：床边那块地是它专用的；主人不在卧室就不去', () => {
    const L = lab();
    const bedside = L.surfaces.get('builtin:bedroom_bed#beside')!;
    const dog = () => pet('dog', { x: 20, y: 330 }, { actionLastAt: only('dog', 'dog_bedside') });
    const start = stepPetAi(dog(), L.input({ playerSleeping: true }), 50, speciesRand()).state;
    expect(start.action).toMatchObject({ id: 'dog_bedside', phase: 'approach', surfaceId: bedside.id, anim: 'lie' });
    // 床边就是地面上的一块点，不用「上」：走到就趴下
    const lying = L.run(start, 10 * SEC, { playerSleeping: true }, (s) => s.action?.phase === 'attached');
    expect(lying.state).toMatchObject({ x: bedside.surfaceAnchor.x, y: bedside.surfaceAnchor.y, lift: 0 });
    expect(lying.state.action).toMatchObject({ id: 'dog_bedside', phase: 'attached', anim: 'lie', holdMs: 20 * SEC });
    expect(lying.events).toEqual(['surface_phase:attached']);
    expect(L.surfaces.holder(bedside.id)).toBe(PET_ACTOR);

    const other = lab();
    const notTonight = stepPetAi(dog(), other.input(), 50, speciesRand()).state;
    expect(notTonight.mode).not.toBe('autonomy');
    expect(other.surfaces.status(bedside.id)).toBe('free');
  });
  it('兔子到食盆边轻啃：屋里没有食盆就不做这件事（不凭空造目标），有就走去食盆旁面向它', () => {
    const noBowl = lab();
    const skipped = stepPetAi(pet('rabbit', { x: 200, y: 330 }, { actionLastAt: only('rabbit', 'rabbit_nibble') }), noBowl.input(), 50, speciesRand()).state;
    expect(skipped.mode).not.toBe('autonomy');
    expect(skipped.failCooldownMs).toBe(5000);

    const L = lab([placed('paw_bowl', 5, 4)]);
    const walking = stepPetAi(pet('rabbit', { x: 140, y: 340 }, { actionLastAt: only('rabbit', 'rabbit_nibble') }), L.input(), 50, speciesRand()).state;
    expect(walking.action).toMatchObject({ id: 'rabbit_nibble', phase: 'walk', surfaceId: null });
    expect(L.claims(), 'walking up to a bowl claims no surface').toBe(0);
    const nibbling = L.run(walking, 10 * SEC, {}, (s) => s.action?.phase === 'free');
    expect(nibbling.state.action).toMatchObject({ id: 'rabbit_nibble', phase: 'free', anim: 'nibble' });
    // 站在食盆正前方：和喝水一样朝着镜头（头低向盆）
    expect(nibbling.state.facingDir).toBe('down');
    expect(L.claims(), 'a bowl is not a surface: nothing to claim').toBe(0);
    const done = L.run(nibbling.state, 10 * SEC, {}, (s) => s.mode === 'idle');
    expect(done.events.at(-1)).toBe('action_done');
    expect(done.state.action).toBeNull();
  });

  it('原地动作（伸懒腰、抖水、站着张望）不用走：脚下要有一圈空地；做 2–5 秒后回到空闲', () => {
    const L = lab();
    const stretch = stepPetAi(pet('cat', { x: 200, y: 340 }, { actionLastAt: only('cat', 'cat_stretch') }), L.input(), 50, speciesRand()).state;
    expect(stretch).toMatchObject({ mode: 'autonomy', path: [] });
    expect(stretch.action).toMatchObject({ id: 'cat_stretch', phase: 'free', anim: 'stretch', timerMs: 2 * SEC, surfaceId: null });
    expect(stretch.x).toBe(200);
    const done = L.run(stretch, 5 * SEC, {}, (s) => s.mode === 'idle');
    expect(done.events).toEqual(['action_done']);
    expect(done.state).toMatchObject({ mode: 'idle', resting: false, lift: 0 });
    // 主人就站在它身上：这一下先不做
    const crowded = stepPetAi(pet('cat', { x: 200, y: 300 }, { actionLastAt: only('cat', 'cat_stretch') }), L.input(), 50, speciesRand()).state;
    expect(crowded.mode).not.toBe('autonomy');
  });

  it('做过的事 30 秒内不再做；都做过了就歇 5 秒不再试，这期间照常漫步', () => {
    const L = lab();
    const cat = pet('cat', { x: -240, y: 330 }, { actionLastAt: only('cat', 'cat_curl') });
    const up = L.run(cat, 6000, {}, (s) => s.action?.phase === 'attached', speciesRand());
    const landed = L.run(up.state, 40 * SEC, {}, (s) => s.mode === 'idle');
    expect(landed.state.actionLastAt?.cat_curl).toBe(START + 50);
    // 20 秒后：蜷缩要 60 秒才再做，别的（测试里标成刚做过）30 秒也还没到——都做不了
    const again = stepPetAi({ ...landed.state, timerMs: 1 }, L.input({ nowMs: START + 20 * SEC }), 50, speciesRand()).state;
    expect(again.mode).not.toBe('autonomy');
    expect(again.failCooldownMs).toBe(5000);
    // 35 秒后别的能做了（30 秒冷却到了），蜷缩还不行
    const othersBack = stepPetAi({ ...landed.state, timerMs: 1 }, L.input({ nowMs: START + 35 * SEC }), 50, speciesRand()).state;
    expect(othersBack.mode).toBe('autonomy');
    expect(othersBack.action?.id).not.toBe('cat_curl');
    // Advance to a fresh idle decision after both the retry and species cooldowns.
    const later = stepPetAi({
      ...again, failCooldownMs: 0, mode: 'idle', timerMs: 1, path: [], companion: undefined, companionRoute: undefined,
    }, L.input({ nowMs: START + 120 * SEC }), 50, speciesRand()).state;
    expect(later.mode).toBe('autonomy');
  });

  it('按物种权重决策：休息就是原地歇着（渲染据此趴下），漫步按物种的地速走', () => {
    const L = lab();
    const resting = stepPetAi(pet('dog', { x: 200, y: 330 }), L.input(), 50, seq(0.5)).state;
    expect(resting).toMatchObject({ mode: 'idle', resting: true });
    expect(resting.timerMs).toBeGreaterThanOrEqual(4000);
    expect(resting.timerMs).toBeLessThanOrEqual(8000);
    for (const [species, walk] of [
      ['cat', 74],
      ['dog', 80],
      ['duck', 62],
      ['rabbit', 70],
    ] as const) {
      const start: PetAiState = { ...createPetAiState({ x: 60, y: 300 }), species, mode: 'wander', path: [{ x: 340, y: 300 }], timerMs: 4000, followCooldownMs: 9000 };
      const walked = L.run(start, 1000);
      expect(walked.state.x - 60, `${species} walks at ${walk} u/s`).toBeCloseTo(walk, 1);
    }
    const legacy: PetAiState = { ...createPetAiState({ x: 60, y: 300 }), mode: 'wander', path: [{ x: 340, y: 300 }], timerMs: 4000, followCooldownMs: 9000 };
    expect(L.run(legacy, 1000).state.x - 60, 'a pet without a species still walks at the old 74 u/s').toBeCloseTo(74, 1);
  });
});

describe('49 号 §7：跟着主人', () => {
  const follower = (species: PetKind | undefined): PetAiState => ({ ...createPetAiState({ x: 60, y: 300 }), species, followCooldownMs: 9000 });

  it('主人在近处按物种自己的跑速追，在远处（可能在跑）按追的上限追，不超过主角的 184；没分物种还是 94', () => {
    const L = lab();
    const near = (species: PetKind | undefined) =>
      L.run(commandPetFollow(follower(species), { x: 250, y: 300 }, L.nav), 1000, { playerPos: { x: 250, y: 300 } }).state.x - 60;
    expect(near('duck')).toBeCloseTo(90, 1);
    expect(near('dog')).toBeCloseTo(132, 1);
    expect(near(undefined)).toBeCloseTo(94, 1);
    // 主人在厨房那头（540 单位外，一路是直的）
    const far = (species: PetKind | undefined) =>
      L.run(commandPetFollow(follower(species), { x: 600, y: 300 }, L.nav), 1000, { playerPos: { x: 600, y: 300 } }).state;
    expect(Math.abs(far('duck').x - 60)).toBeCloseTo(150, 1);
    expect(Math.abs(far('rabbit').x - 60)).toBeCloseTo(150, 1);
    expect(Math.abs(far(undefined).x - 60)).toBeCloseTo(94, 1);
    // 猫的跑速 120 × 1.25 = 150、狗 132 × 1.25 = 165：都在 150..184 之间
    expect(Math.abs(far('cat').x - 60)).toBeCloseTo(150, 1);
    expect(Math.abs(far('dog').x - 60)).toBeCloseTo(165, 1);
  });

  it('跟着的路上主人走远了：过了跟随冷却就重新规划路线（最多 5 秒一次）；没分物种的照旧一条路走到底', () => {
    const L = lab();
    // 原本朝右边的主人走，走了半路主人跑到了左边很远的地方；跟随冷却已经过了
    const duck: PetAiState = { ...commandPetFollow(follower('duck'), { x: 250, y: 300 }, L.nav), followCooldownMs: 0 };
    const moved = L.run(duck, 1200, { playerPos: { x: -300, y: 300 } });
    expect(moved.state.mode).toBe('follow_player');
    expect(moved.state.lastSeenPlayer, 're-planned toward where the player is now').toEqual({ x: -300, y: 300 });
    expect(moved.state.x, 'now heading left').toBeLessThan(0);
    // 冷却没过：路线不变，照原来那条走
    const cooling = L.run(commandPetFollow(follower('duck'), { x: 250, y: 300 }, L.nav), 600, { playerPos: { x: -300, y: 300 } });
    expect(cooling.state.lastSeenPlayer).toEqual({ x: 250, y: 300 });
    expect(cooling.state.x).toBeGreaterThan(60);
    const plain = L.run(commandPetFollow(follower(undefined), { x: 250, y: 300 }, L.nav), 600, { playerPos: { x: -300, y: 300 } });
    expect(plain.state.lastSeenPlayer, 'a pet without a species keeps its one route').toEqual({ x: 250, y: 300 });
  });
});

describe('49 号：没给 species 时一切都和原来一样', () => {
  it('空闲结束还是 36% 去逛家具、其余漫步；在面上的事一件也不会开始', () => {
    const L = lab([placed('petbed', 6, 4)]);
    const s = createPetAiState({ x: 280, y: 360 });
    s.timerMs = 1;
    const visit = stepPetAi(s, L.input(), 16, seq(0.2));
    expect(visit.state.mode).toBe('visit_furn');
    expect(visit.state.targetFurnDefId).toBe('petbed');
    const wander = stepPetAi({ ...s }, L.input(), 16, seq(0.9));
    expect(wander.state.mode).toBe('wander');
    expect(wander.state.species).toBeUndefined();
    expect(wander.state.action).toBeNull();
    expect(L.surfaces.heldBy(PET_ACTOR)).toEqual([]);
  });
});

describe('49 号 §7：局部动画的节点和样式', () => {
  const kinds: PetKind[] = ['cat', 'dog', 'duck', 'rabbit'];
  const count = (svg: string, needle: string): number => svg.split(needle).length - 1;
  const styles = readFileSync(new URL('../../../src/styles/scenes.css', import.meta.url), 'utf8');

  it('醒着的站姿把能动的部位各包一层 .pet-part（尾巴 / 头 / 耳朵 / 口鼻 / 脚），侧面还把脚分成前后两组；睡姿一个都没有', () => {
    for (const kind of kinds) {
      const def = content.petDef(kind)!;
      const awake = renderPetSVG(kind, def, { facing: 'down' });
      const side = renderPetSVG(kind, def, { facing: 'right' });
      const left = renderPetSVG(kind, def, { facing: 'left' });
      const asleep = renderPet4DirInner(kind, def, { sleeping: true });
      for (const name of ['pet-tail', 'pet-head', 'pet-ears', 'pet-muzzle', 'pet-feet']) {
        expect(awake, `${kind} 正面 ${name}`).toContain(`<g class="pet-part ${name}">`);
        expect(side, `${kind} 侧面 ${name}`).toContain(`class="pet-part ${name}`);
        expect(left, `${kind} 朝左 ${name}`).toContain(`class="pet-part ${name}`);
      }
      expect(side, kind).toContain('<g class="pet-part pet-feet pet-feet-hind">');
      expect(side, kind).toContain('<g class="pet-part pet-feet pet-feet-front">');
      expect(awake, kind).not.toContain('pet-feet-hind');
      // 侧面每只脚单独一层（从后往前编号：鸭子两只，其余四只），身体也单独一层（鸭子的摇摆、跑动时前倾）
      for (let n = 1; n <= (kind === 'duck' ? 2 : 4); n++) expect(count(side, `class="pet-part pet-foot pet-foot-${n}"`), `${kind} 第 ${n} 只脚`).toBe(1);
      expect(side, kind).toContain('<g class="pet-part pet-torso">');
      expect(awake, kind).not.toContain('pet-torso');
      // 鸭子的两只翅膀左右各一层，别的物种没有
      expect(count(awake, 'class="pet-part pet-wing pet-wing-l"'), kind).toBe(kind === 'duck' ? 1 : 0);
      expect(count(awake, 'class="pet-part pet-wing pet-wing-r"'), kind).toBe(kind === 'duck' ? 1 : 0);
      expect(asleep, kind).not.toContain('pet-part');
      // 四向两层的结构、朝左镜像都不变
      expect(left, kind).toContain('scale(-1 1)');
      expect(asleep, kind).toContain('pet-view-front');
      expect(asleep, kind).toContain('pet-view-side');
    }
  });

  it('包一层不改画面：脚掌数量、鸭子的配色、卧姿的图形都和原来一样', () => {
    for (const kind of kinds) {
      const def = content.petDef(kind)!;
      const paws = (svg: string): number => count(svg, '<g class="pet-paw"');
      expect(paws(renderPetSVG(kind, def, { facing: 'down' })), kind).toBe(kind === 'cat' || kind === 'dog' ? 2 : 0);
      expect(paws(renderPetSVG(kind, def, { facing: 'right' })), kind).toBe(kind === 'cat' || kind === 'dog' ? 4 : 0);
      expect(paws(renderPetSVG(kind, def, { sleeping: true })), kind).toBe(kind === 'cat' || kind === 'dog' ? 2 : 0);
      const sleepFront = renderPetSVG(kind, def, { facing: 'down', sleeping: true });
      expect(sleepFront, kind).toContain('<ellipse cx="50" cy="80" rx="31" ry="14"');
      expect(sleepFront, kind).toContain('translate(0 15) rotate(-5 50 46)');
      expect(sleepFront, kind).toContain('Q40 44 45 48');
      if (kind === 'duck') {
        expect(renderPetSVG(kind, def, { facing: 'down' }), kind).not.toContain('#F9A8D4"');
      }
      // 包层都闭合（每多开一个 <g 就多一个 </g>），不会把后面的图形吞进去；包层自己不带 transform
      const four = renderPet4DirInner(kind, def, {});
      expect(count(four, '<g'), kind).toBe(count(four, '</g>'));
      expect(four, kind).not.toMatch(/<g class="pet-part [^"]*"[^>]*transform=/);
    }
  });

  it('每个动作的动画名在样式表里都有对应规则（躲起来、追球是故意不动的）；四种物种走路各有脚步规则', () => {
    const still = new Set(['hide', 'run']);
    const anims = [...new Set(PET_ACTIONS.map((action) => action.anim))].filter((anim) => !still.has(anim));
    expect(anims.length).toBeGreaterThan(15);
    for (const anim of anims) expect(styles, anim).toContain(`[data-anim="${anim}"]`);
    expect(styles).toContain('[data-anim="rest"]');
    expect(styles).not.toMatch(/petStep|petHopFeet|petWaddle|petHeadBob/);
    for (const kind of kinds) {
      const art = renderPet4DirInner(kind,content.petDef(kind)!);
      expect(art).toContain('pet-view-back');
      expect(count(art,'data-paw=')).toBe(kind==='duck'?6:12);
    }
  });
});

describe('66 号：小屋室内与庭院取消距离触发跟随，恢复物种自主', () => {
  it('室内：主角走远 / 走动时不再自动切 follow_player，也不写随行状态；显式 commandPetFollow 仍照常跟随', () => {
    const L = lab();
    const farPlayer = { x: 900, y: 300 };
    const walking: PetAiState = {
      ...createPetAiState({ x: 60, y: 300 }),
      species: 'dog',
      mode: 'wander',
      path: [{ x: 340, y: 300 }],
      timerMs: 4000,
      followCooldownMs: 0,
    };
    const res = L.run(walking, 1200, { playerPos: farPlayer });
    expect(res.state.mode).toBe('wander');
    expect(res.state.companion).toBeUndefined();
    expect(res.state.companionRoute).toBeUndefined();
    expect(res.state.x).toBeGreaterThan(60);
    expect(res.state.x).toBeLessThan(340);
    // 冷却到点后的空闲决策（随机落到 follow 权重也不会抢占成跟随）
    const idle = pet('dog', { x: 60, y: 300 });
    const decided = stepPetAi({ ...idle, lastSeenPlayer: { x: 900, y: 300 } }, L.input({ playerPos: farPlayer }), 50, seq(0.01, 0.5)).state;
    expect(decided.mode).not.toBe('follow_player');
    expect(decided.companion).toBeUndefined();
    // 显式召唤（顶部动作条 / Call Pet）保留
    const called = commandPetFollow(walking, farPlayer, L.nav);
    expect(called.mode).toBe('follow_player');
    expect(called.path.length).toBeGreaterThan(0);
    const moved = L.run(called, 600, { playerPos: farPlayer });
    expect(moved.state.mode).toBe('follow_player');
    expect(moved.state.x).toBeGreaterThan(60);
  });

  it('鸭泡澡（浴缸水面）由物种自主直接发起，不需要任何随行状态，且洗澡途中不会被主角距离叫走', () => {
    const L = lab([], { waterOn: ['builtin:bath_tub'] });
    const tub = L.surfaces.get('builtin:bath_tub#water')!;
    const duck = pet('duck', { x: -280, y: 330 }, { actionLastAt: only('duck', 'duck_enter_swim'), lastSeenPlayer: { x: -280, y: 330 } });
    const started = stepPetAi(duck, L.input({ playerPos: { x: 900, y: 300 } }), 50, speciesRand()).state;
    expect(started.action).toMatchObject({ id: 'duck_enter_swim', phase: 'approach', surfaceId: tub.id });
    expect(started.mode).toBe('autonomy');
    expect(started.companion).toBeUndefined();
    const up = L.run(started, 8000, { playerPos: { x: 900, y: 300 } }, (s) => s.action?.phase === 'attached');
    expect(up.state.action).toMatchObject({ id: 'duck_enter_swim', phase: 'attached', anim: 'swim' });
    expect({ x: up.state.x, y: up.state.y }).toEqual(tub.surfaceAnchor);
    expect(up.state.companion).toBeUndefined();
    expect(up.state.mode).toBe('autonomy');
    expect(L.surfaces.holder(tub.id)).toBe(PET_ACTOR);
    // 主人关掉浴缸水或离开：洗到自然下完再回空闲，不因距离被打断
    const down = L.run(up.state, 40 * SEC, { playerPos: { x: 900, y: 300 } }, (s) => s.mode === 'idle');
    expect(down.state.mode).toBe('idle');
    expect(down.state.companion).toBeUndefined();
    expect(L.surfaces.status(tub.id)).toBe('free');
  });
});

describe('49 号 §7：走还是跑（渲染层据此换脚步节奏）', () => {
  it('漫步、原地动作、贴着面都不是跑；跟着主人、追球、追光才是', () => {
    const L = lab();
    const idle = stepPetAi(pet('cat', { x: 0, y: 300 }), L.input(), 16, mid()).state;
    expect(petIsRunning(idle, 0)).toBe(false);
    const wander = stepPetAi(pet('cat', { x: 0, y: 300 }, { mode: 'wander', path: [{ x: 60, y: 300 }] }), L.input(), 16, mid()).state;
    expect(petIsRunning(wander, 10)).toBe(false);
    const following = stepPetAi(pet('dog', { x: 0, y: 300 }, { mode: 'follow_player', path: [{ x: 60, y: 300 }] }), L.input({ playerPos: { x: 400, y: 300 } }), 16, mid()).state;
    expect(following.mode).toBe('follow_player');
    expect(petIsRunning(following, 400)).toBe(true);
    expect(petIsRunning(following, 20)).toBe(true);
    for (const reactKind of ['play', 'chase'] as const) expect(petIsRunning({ ...idle, mode: 'react', reactKind }, 0)).toBe(true);
    expect(petIsRunning({ ...idle, mode: 'react', reactKind: 'pet' }, 0)).toBe(false);
  });
});

describe('49 号 §5.1 / M5：脚印沿真实走过的路线', () => {
  it('沿路径前进时把这一帧依次经过的路径点记进 trace（拐弯处）；没走的帧是空的', () => {
    const trace: { x: number; y: number }[] = [];
    const step = advanceAlongPath({ x: 100, y: 200 }, 1, [{ x: 110, y: 200 }, { x: 110, y: 210 }, { x: 120, y: 210 }], 100, 250, undefined, trace);
    expect(step.pos).toEqual({ x: 115, y: 210 });
    expect(trace, 'the two corners walked past this frame, in order').toEqual([{ x: 110, y: 200 }, { x: 110, y: 210 }]);
    const still = advanceAlongPath({ x: 115, y: 210 }, 1, [{ x: 120, y: 210 }], 100, 0, undefined, trace);
    expect(still.moved).toBe(0);
    expect(trace, 'a frame without movement must not keep the previous route').toEqual([]);
  });

  it('小伙伴走路的每一帧都带自己的 trace；原地动作、贴着面的帧不带上一帧的旧路线', () => {
    const L = lab();
    const walking = stepPetAi(pet('cat', { x: 60, y: 300 }, { mode: 'wander', path: [{ x: 100, y: 300 }, { x: 100, y: 340 }] }), L.input(), 1000, mid()).state;
    expect(walking.trace).toEqual([{ x: 100, y: 300 }]);
    expect(walking).toMatchObject({ x: 100, y: 334 });
    // 到了以后原地待着：trace 清空，不能把刚才拐过的弯再拿来落印
    const arrived = stepPetAi(walking, L.input(), 1000, mid()).state;
    expect(arrived.trace).toEqual([]);
    const trace = arrived.trace!;
    expect(stepPetAi({ ...arrived, trace }, L.input(), 500, mid()).state.trace, 'the same array is reused, not reallocated').toBe(trace);
  });
});
