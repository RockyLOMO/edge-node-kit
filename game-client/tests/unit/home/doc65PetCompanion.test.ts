import { describe, expect, it } from 'vitest';
import { build2DNavGrid, buildNavGrid, cellToPixel, clampFloorPoint, isPathClear } from '../../../src/core/home/roomNav';
import { PetFollower } from '../../../src/core/scene/movement/actorMovement';
import { companionRouteDistance, createCompanionRouteProbe, createPetCompanion, stepCompanion, type CompanionInput } from '../../../src/core/scene/actor/petCompanion';
import { createPetAiState, petActiveActionId, stepPetAi } from '../../../src/core/actor/petAi';
import { PET_FOOTPRINT, PLAYER_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import { EntityGeometryRegistry } from '../../../src/core/scene/entityRegistry';
import { buildTownNavGrid } from '../../../src/core/scene/town/townSceneDef';
import { buildBankNavGrid } from '../../../src/core/scene/bank/bankSceneDef';
import { buildBeautySalonNavGrid } from '../../../src/core/scene/hair_salon/beautyMap';
import { buildBusCompanyNavGrid } from '../../../src/core/scene/bus_company/busCompanySceneDef';
import { buildMarketNavGrid } from '../../../src/core/scene/supermarket/marketCatalog';
import type { PetKind } from '../../../src/core/types';

const maps = [
  ['home', buildNavGrid(new Map(), [])],
  ['town', buildTownNavGrid()],
  ['supermarket', buildMarketNavGrid()],
  ['bank', buildBankNavGrid()],
  ['beauty', buildBeautySalonNavGrid()],
  ['busCompany', buildBusCompanyNavGrid()],
] as const;

const species: readonly PetKind[] = ['cat', 'dog', 'duck', 'rabbit'];
const grid = build2DNavGrid({ originX: 0, originY: 0, cols: 45, rows: 35, cellSize: 20 });

function randomSeed(seed: number): () => number {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

function decision(over: Partial<CompanionInput> = {}): CompanionInput {
  return {
    species: 'dog', pet: { x: 100, y: 100 }, player: { x: 268, y: 100 },
    distance: 168, dtMs: 0, random: () => 0.1, candidates: points => points[0] ?? null, ...over,
  };
}

describe('65 号随行决策', () => {
  it('accumulates at 168, interrupts at 220, and brakes at 84 only in the same region', () => {
    const start = createPetCompanion();
    const below = stepCompanion(start, decision({ distance: 167, dtMs: 350 }));
    expect(below.mode).not.toBe('catch_up');
    const poised = stepCompanion(start, decision({ dtMs: 349 }));
    expect(poised.mode).not.toBe('catch_up');
    const chasing = stepCompanion(poised, decision({ dtMs: 1 }));
    expect(chasing.mode).toBe('catch_up');
    expect(stepCompanion(start, decision({ distance: 219 })).mode).not.toBe('catch_up');
    expect(stepCompanion(start, decision({ distance: 220 })).mode).toBe('catch_up');
    expect(stepCompanion(chasing, decision({ distance: 85 })).mode).toBe('catch_up');
    expect(stepCompanion(chasing, decision({ distance: 84, sameRegion: false })).mode).toBe('catch_up');
    expect(stepCompanion(chasing, decision({ distance: 84 })).mode).toBe('pause');
  });

  it('uses the routed distance around a wall and reuses it during the 250 ms probe cooldown', () => {
    const nav = build2DNavGrid({ originX: 0, originY: 0, cols: 25, rows: 25, cellSize: 20,
      blockedRects: [{ x: 180, y: 60, width: 40, height: 240 }] });
    const pet = { x: 140, y: 220 }, player = { x: 260, y: 220 };
    const first = companionRouteDistance(createCompanionRouteProbe(), { grid: nav, pet, player, dtMs: 0 });
    expect(first.sameRegion).toBe(false);
    expect(first.distance).toBeGreaterThan(168);
    expect(first.probe.retryMs).toBe(250);
    const second = companionRouteDistance(first.probe, { grid: nav, pet, player: { x: 260, y: 190 }, dtMs: 249, refresh: true });
    expect(second.probe.player).toEqual(player);
    expect(second.probe.retryMs).toBe(1);
  });

  it('honors protected actions and door waiting before distance decisions', () => {
    const state = createPetCompanion();
    expect(stepCompanion(state, decision({ distance: 620, controlled: true })).mode).toBe('controlled');
    const waitingAt = { x: 120, y: 200 };
    expect(stepCompanion(state, decision({ distance: 620, waitingAt }))).toMatchObject({ mode: 'wait_door', target: waitingAt });
  });

  it.each(species)('%s moves independently when the stationary player turns and takes a small step', kind => {
    const follower = new PetFollower({ x: 350, y: 286 }, { grid, species: kind, random: randomSeed(27) });
    let roaming = 0;
    const actions = new Set<string>();
    let lastMode: string = follower.mode;
    let lastX = follower.motion.x;
    let lastY = follower.motion.y;
    for (let frame = 0; frame < 90 * 60; frame++) {
      follower.tick(1000 / 60, { x: frame < 20 ? 414 : 438, y: 286 }, frame % 2 ? 1 : -1);
      if (follower.mode === 'roam' && lastMode !== 'roam') roaming++;
      if (follower.action) {
        actions.add(follower.action);
        expect(follower.motion.x).toBe(lastX);
        expect(follower.motion.y).toBe(lastY);
      }
      expect(follower.mode).not.toBe('catch_up');
      lastMode = follower.mode;
      lastX = follower.motion.x;
      lastY = follower.motion.y;
    }
    expect(roaming).toBeGreaterThanOrEqual(2);
    expect(actions.size).toBeGreaterThan(0);
  });

  it.each(maps.filter(([id]) => id !== 'home'))('%s runs all four species with five seeds against its own geometry', (map, nav) => {
    const candidates = (pt: { x: number; y: number }) => [
      { x: pt.x - 64, y: pt.y },
      { x: pt.x + 84, y: pt.y },
      { x: pt.x, y: pt.y + 56 },
      { x: pt.x, y: pt.y - 56 },
    ];
    let start: { x: number; y: number } | undefined;
    for (let y = 2; !start && y < nav.rows - 2; y++) {
      for (let x = 4; x < nav.cols - 4; x++) {
        const center = cellToPixel(x, y, nav);
        const clear = candidates(center).every(pt => isPathClear(nav, center, [pt])
          && Math.hypot(pt.x - clampFloorPoint(pt, nav).x, pt.y - clampFloorPoint(pt, nav).y) < 1);
        if (clear) { start = center; break; }
      }
    }
    expect(start).toBeDefined();
    if (!start) return;
    for (const kind of species) {
      const chosenActions = new Set<string>();
      for (let seed = 1; seed <= 5; seed++) {
        const random = randomSeed(seed);
        const petStart = { x: start.x - 64, y: start.y };
        const follower = new PetFollower(petStart, { grid: nav, species: kind, random });
        let roams = 0;
        const idleModes = new Set<string>();
        let lastMode: string | undefined;
        let breaks = 0;
        for (let t = 0; t < 90_000; t += 50) {
          const player = { x: start.x + (t >= 1000 ? 24 : 0), y: start.y };
          follower.tick(50, player, t % 100 ? -1 : 1);
          const mode = follower.mode;
          const action = follower.action;
          if (mode === 'roam' && lastMode !== 'roam') roams++;
          if (mode && mode !== 'roam' && mode !== 'catch_up') idleModes.add(mode);
          if (mode === 'catch_up') breaks++;
          if (action) chosenActions.add(action);
          lastMode = mode;
        }
        expect(roams, `${map}/${kind}/${seed}`).toBeGreaterThanOrEqual(2);
        expect(idleModes.size).toBeGreaterThanOrEqual(2);
        expect(breaks).toBe(0);
      }
      expect(chosenActions.size, `${map}/${kind}`).toBeGreaterThan(0);
    }
  });

  it('66 号：小屋室内与庭院不再使用随行 / 距离跟随，物种自主（含行为与漫游）照常运行', () => {
    const nav = maps.find(([id]) => id === 'home')![1];
    const candidates = (pt: { x: number; y: number }) => [
      { x: pt.x - 64, y: pt.y },
      { x: pt.x + 84, y: pt.y },
      { x: pt.x, y: pt.y + 56 },
      { x: pt.x, y: pt.y - 56 },
    ];
    let start: { x: number; y: number } | undefined;
    for (let y = 2; !start && y < nav.rows - 2; y++) {
      for (let x = 4; x < nav.cols - 4; x++) {
        const center = cellToPixel(x, y, nav);
        const clear = candidates(center).every(pt => isPathClear(nav, center, [pt])
          && Math.hypot(pt.x - clampFloorPoint(pt, nav).x, pt.y - clampFloorPoint(pt, nav).y) < 1);
        if (clear) { start = center; break; }
      }
    }
    expect(start).toBeDefined();
    if (!start) return;
    for (const kind of species) {
      const chosenActions = new Set<string>();
      for (let seed = 1; seed <= 5; seed++) {
        const random = randomSeed(seed);
        const petStart = { x: start.x - 64, y: start.y };
        let homePet = { ...createPetAiState(petStart, false, start), species: kind };
        const modes = new Set<string>();
        let breaks = 0;
        for (let t = 0; t < 90_000; t += 50) {
          const player = { x: start.x + (t >= 1000 ? 24 : 0), y: start.y };
          homePet = { ...stepPetAi(homePet, {
            nav, defs: new Map(), placed: [], sleeping: false, playerStill: true, playerPos: player,
          }, 50, random).state, species: kind };
          expect(homePet.companion, `${kind}/${seed}`).toBeUndefined();
          expect(homePet.companionRoute, `${kind}/${seed}`).toBeUndefined();
          const mode = homePet.mode;
          modes.add(mode);
          if (mode === 'follow_player') breaks++;
          const action = petActiveActionId(homePet);
          if (action) chosenActions.add(action);
        }
        expect(breaks, `${kind}/${seed} no distance-triggered follow_player`).toBe(0);
        expect(modes.size, `${kind}/${seed} autonomous modes`).toBeGreaterThanOrEqual(2);
      }
      expect(chosenActions.size, `${kind} species autonomy actions`).toBeGreaterThan(0);
    }
  });

  it('finds a stable same-side waiting slot if the authored anchor is occupied, then rejoins the owner', () => {
    const registry = new EntityGeometryRegistry();
    const mapId = 'supermarket';
    const wait = { x: 290, y: 200 };
    const pet = new PetFollower({ x: 250, y: 192 }, {
      grid, species: 'dog', waitTarget: (_pet, player) => player.x >= 340 ? wait : null,
      segmentAllowed: (from, to) => (from.x < 340) === (to.x < 340),
    });
    registry.upsertActor({ id: 'queue', mapId, footprint: PLAYER_FOOTPRINT, pos: wait });
    pet.setCollisionContext({ registry, mapId, footprint: PET_FOOTPRINT, actorId: 'pet' });
    for (let frame = 0; frame < 90; frame++) pet.tick(50, { x: 410, y: 200 }, 1);
    expect(pet.mode).toBe('wait_door');
    expect(pet.waitingAnchor).not.toEqual(wait);
    expect(pet.waitingAnchor!.x).toBeLessThan(340);
    expect(Math.hypot(pet.motion.x - wait.x, pet.motion.y - wait.y)).toBeGreaterThan(18);
    expect(pet.motion.x).toBeLessThan(340);
    pet.tick(50, { x: 286, y: 210 }, 1);
    expect(pet.mode).not.toBe('wait_door');
  });

  it.each(species)('%s catches up 300 units and stops within 84 in four seconds', kind => {
    const player = { x: 600, y: 286 };
    const follower = new PetFollower({ x: 300, y: 286 }, { grid, species: kind, random: randomSeed(21) });
    for (let frame = 0; frame < 240; frame++) {
      follower.tick(1000 / 60, player, 1);
      if (follower.mode === 'pause' && frame > 0) break;
    }
    expect(Math.hypot(follower.motion.x - player.x, follower.motion.y - player.y)).toBeLessThanOrEqual(84);
  });
});
