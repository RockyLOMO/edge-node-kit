import { afterEach, describe, expect, it, vi } from 'vitest';
import { RoomSimulation } from '../../../src/activities/home/roomSimulation';
import { buildNavGrid } from '../../../src/core/home/roomNav';
import { createPetAiState, setPetDockFocus, stepPetAi, stepPetFastRun, type PetAiState } from '../../../src/core/actor/petAi';
import { PET_FOOTPRINT, PLAYER_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import { EntityGeometryRegistry } from '../../../src/core/scene/entityRegistry';
import { SceneScope } from '../../../src/ui/scope';

const player = { x: 160, y: 320 };
const clearance = PET_FOOTPRINT.radius + PLAYER_FOOTPRINT.radius;
const gap = (a: { x: number; y: number }, b: { x: number; y: number }): number => Math.hypot(a.x - b.x, a.y - b.y);

describe('小屋人宠避让', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('宠物追随的旧路线经过已停下的玩家时不会穿过脚点', () => {
    const registry = new EntityGeometryRegistry();
    const mapId = 'home';
    const start = { x: 110, y: 320 };
    registry.upsertActor({ id: 'player', mapId, footprint: PLAYER_FOOTPRINT, pos: player });
    registry.upsertActor({ id: 'pet', mapId, footprint: PET_FOOTPRINT, pos: start });
    const nav = buildNavGrid(new Map(), []);
    const path = [{ x: 210, y: 320 }];
    const result = stepPetFastRun(createPetAiState(start), path, 178, 350, nav, {
      registry, mapId, footprint: PET_FOOTPRINT, actorId: 'pet',
    });
    expect(result.pos.x).toBeLessThanOrEqual(player.x - clearance + 0.01);
    expect(result.arrived).toBe(false);
  });

  it('鸭子闲站在玩家正前方时移向侧边，打开宠物互动时留在原地', () => {
    const mapId = 'home';
    const registry = new EntityGeometryRegistry();
    const start = { x: player.x, y: player.y + 24 };
    registry.upsertActor({ id: 'player', mapId, footprint: PLAYER_FOOTPRINT, pos: player });
    registry.upsertActor({ id: 'pet', mapId, footprint: PET_FOOTPRINT, pos: start });
    const defs = new Map();
    const input = {
      nav: buildNavGrid(defs, []), defs, placed: [], playerPos: player, playerStill: true, sleeping: false,
      collision: { registry, mapId, footprint: PET_FOOTPRINT, actorId: 'pet' },
    };
    let pet: PetAiState = { ...createPetAiState(start, false, player), species: 'duck', timerMs: 10_000 };
    const focused = stepPetAi({ ...pet, dockLocked: true }, input, 16, () => 0.5).state;
    expect(gap(focused, start)).toBe(0);
    for (let i = 0; i < 60; i++) {
      const next = stepPetAi(pet, input, 16, () => 0.5).state;
      expect(gap(next, pet)).toBeLessThan(2);
      expect(gap(next, player)).toBeGreaterThanOrEqual(clearance);
      pet = next;
      registry.moveActor('pet', pet);
    }
    expect(Math.abs(pet.x - player.x)).toBeGreaterThan(24);
    expect(gap(pet, player)).toBeGreaterThanOrEqual(36);
  });

  it('侧让途中打开互动并立即退出不会恢复之前的侧让目标', () => {
    const beginning = { ...createPetAiState({ x: 80, y: 320 }), sidestep: { x: 80, y: 345 } };
    const resumed = setPetDockFocus(setPetDockFocus(beginning, true), false);
    expect(resumed.sidestep).toBeUndefined();
  });

  it.each([320, 343])('玩家在 y=%i 正面走向停着的鸭子时鸭子侧让，双方脚点不重叠且玩家走得到', (y) => {
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('document', { documentElement: { dataset: {} } });
    const scope = new SceneScope();
    const duck = { x: 211, y };
    const goal = { x: 280, y };
    const room = new RoomSimulation(scope, new Map(), [], false, {
      onBubble: () => undefined, onBubblePop: () => undefined, onBallKick: () => undefined,
    }, true, { point: { x: player.x, y }, petPoint: duck, facing: 'right', zoneId: 'living' });
    try {
      const sim = room as unknown as { tick(dtMs: number): void; pet: PetAiState };
      sim.pet = { ...sim.pet, species: 'duck', timerMs: 10_000 };
      expect(room.walkPlayerTo(goal)).toBe(true);
      let closest = Number.POSITIVE_INFINITY;
      let previousDuck = room.getPetPose();
      for (let i = 0; i < 200 && gap(room.getPlayerPose(), goal) > 1; i++) {
        sim.tick(16);
        const pet = room.getPetPose();
        closest = Math.min(closest, gap(room.getPlayerPose(), pet));
        expect(gap(previousDuck, pet)).toBeLessThan(5);
        previousDuck = pet;
      }
      expect(closest).toBeGreaterThanOrEqual(clearance - 0.05);
      expect(Math.abs(room.getPetPose().y - duck.y)).toBeGreaterThan(clearance / 2);
      expect(gap(room.getPlayerPose(), goal)).toBeLessThan(2);
    } finally {
      room.dispose();
      scope.dispose();
    }
  });
});
