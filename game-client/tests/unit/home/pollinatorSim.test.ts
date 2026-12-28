import { describe, expect, it } from 'vitest';
import { createPollinatorSim } from '../../../src/core/scene/ambient/pollinatorSim';
import { GARDEN, gardenFlowerTargets } from '../../../src/core/scene/home/homeLayout';
import { renderBeeInnerSVG, renderButterflyInnerSVG } from '../../../src/renderers/ambient/pollinatorArt';
import { HOME_MAP_ID, buildHomeEntityRegistry } from '../../../src/core/scene/home/homeEntities';
import { canOccupy } from '../../../src/core/scene/navigation/collision';
import { PLAYER_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import { loadContent } from '../../helpers';

describe('pollinatorSim: shared flower-landing butterflies & bees + upper yard flower beds', () => {
  it('garden exposes 7 flower beds including 3 upper-yard beds without blocking pool-north passage at x=1520', () => {
    expect(GARDEN.flowers).toHaveLength(7);
    const targets = gardenFlowerTargets();
    expect(targets.map((t) => t.id)).toEqual([
      'garden_flower_01',
      'garden_flower_02',
      'garden_flower_03',
      'garden_flower_04',
      'garden_flower_05',
      'garden_flower_06',
      'garden_flower_07',
    ]);
    const content = loadContent();
    const registry = buildHomeEntityRegistry({ defs: content.furniture, placed: [], extendedHome: true });
    const colliders = registry.queryMapColliders(HOME_MAP_ID);
    expect(canOccupy({ x: 1520, y: 150 - 11 - 0.5 }, PLAYER_FOOTPRINT, colliders)).toBe(true);
  });

  it('agents deterministically fly between different flowers, land, rest, and depart again', () => {
    const flowers = gardenFlowerTargets();
    const sim = createPollinatorSim({ flowers, butterflies: 2, bees: 2, seed: 99, maxHopDistance: 460 });
    expect(sim.agents).toHaveLength(4);
    expect(sim.agents.filter((a) => a.species === 'butterfly')).toHaveLength(2);
    expect(sim.agents.filter((a) => a.species === 'bee')).toHaveLength(2);

    const visitedByAgent = new Map<string, Set<string>>();
    const sawStates = new Map<string, Set<string>>();
    for (const a of sim.agents) {
      visitedByAgent.set(a.id, new Set([a.targetFlowerId]));
      sawStates.set(a.id, new Set([a.state]));
    }

    for (let step = 0; step < 600; step++) {
      sim.step(100); // 60s total
      for (const a of sim.agents) {
        visitedByAgent.get(a.id)!.add(a.targetFlowerId);
        sawStates.get(a.id)!.add(a.state);
        expect(Number.isFinite(a.x) && Number.isFinite(a.y)).toBe(true);
        if (a.state === 'flying' && a.lastFlowerId) {
          expect(a.targetFlowerId).not.toBe(a.lastFlowerId);
        }
      }
    }

    for (const a of sim.agents) {
      expect(visitedByAgent.get(a.id)!.size, `${a.id} visits multiple flowers`).toBeGreaterThanOrEqual(2);
      expect(sawStates.get(a.id)!.has('flying'), `${a.id} flies`).toBe(true);
      expect(sawStates.get(a.id)!.has('resting'), `${a.id} pauses on flowers`).toBe(true);
    }

    expect(renderButterflyInnerSVG(0)).toContain('data-pollinator-wing="true"');
    expect(renderBeeInnerSVG()).toContain('data-pollinator-wing="true"');
  });

  it('handles empty flower lists and zero/negative dt safely', () => {
    const empty = createPollinatorSim({ flowers: [], butterflies: 2, bees: 2 });
    expect(empty.agents).toEqual([]);
    expect(() => empty.step(100)).not.toThrow();

    const sim = createPollinatorSim({ flowers: [{ id: 'f1', x: 100, y: 100, rx: 20, ry: 10 }], butterflies: 1, bees: 0 });
    const start = { x: sim.agents[0]!.x, y: sim.agents[0]!.y };
    sim.step(0);
    sim.step(-50);
    expect({ x: sim.agents[0]!.x, y: sim.agents[0]!.y }).toEqual(start);
  });
});
