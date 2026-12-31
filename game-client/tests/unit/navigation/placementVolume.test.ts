import { describe, expect, it } from 'vitest';
import { HOME_MAP_ID, buildHomeEntityRegistry } from '../../../src/core/scene/home/homeEntities';
import { HOME_PROP_ORIGINS } from '../../../src/core/scene/home/homeLayout';
import { auditEntityRegistry, isCleanAudit } from '../../../src/core/scene/entityAudit';
import { EntityGeometryRegistry } from '../../../src/core/scene/entityRegistry';
import { WORLD_ENTITY_DEFS, createFixtureDef, spawnEntity } from '../../../src/core/scene/worldEntityDefs';
import {
  SMALL_PLACEABLE_LIMITS,
  canPlaceEntityGeometry,
  findEntityPlacementOverlaps,
  isSmallPlaceableVolume,
  shapesIntersect,
} from '../../../src/core/scene/navigation/placementVolume';
import { loadContent } from '../../helpers';

describe('placementVolume: unified placement non-overlap & small-item limits', () => {
  it('detects overlapping solid entities and ignores touching edges or non-solid entities', () => {
    const registry = new EntityGeometryRegistry();
    const box = createFixtureDef({ defId: 'box', width: 40, depth: 20, origin: 'center' });
    const rug = createFixtureDef({ defId: 'rug', width: 80, depth: 40, origin: 'center', mode: 'none', nonSolidReason: 'rug: flat floor cover' });

    spawnEntity(registry, box, { instanceId: 'a', mapId: 'm', x: 100, y: 100 });
    spawnEntity(registry, box, { instanceId: 'b_touch', mapId: 'm', x: 140, y: 100 });
    spawnEntity(registry, rug, { instanceId: 'rug_1', mapId: 'm', x: 100, y: 100 });
    expect(findEntityPlacementOverlaps(registry, 'm')).toEqual([]);

    spawnEntity(registry, box, { instanceId: 'c_overlap', mapId: 'm', x: 120, y: 100 });
    const overlaps = findEntityPlacementOverlaps(registry, 'm');
    expect(overlaps.map((o) => [o.a, o.b].sort())).toEqual([
      ['a', 'c_overlap'],
      ['b_touch', 'c_overlap'],
    ]);
    expect(canPlaceEntityGeometry(registry, 'm', registry.getResolved('c_overlap')!.placement)).toBe(false);
    expect(canPlaceEntityGeometry(registry, 'm', registry.getResolved('c_overlap')!.placement, { ignoreIds: new Set(['a', 'b_touch', 'c_overlap']) })).toBe(true);
    expect(shapesIntersect(registry.getResolved('a')!.placement, registry.getResolved('b_touch')!.placement)).toBe(false);
  });

  it('home built-in entities (including kitchen chairs & dining table) have zero placement volume overlaps', () => {
    const content = loadContent();
    const registry = buildHomeEntityRegistry({ defs: content.furniture, placed: [], extendedHome: true });
    expect(findEntityPlacementOverlaps(registry, HOME_MAP_ID)).toEqual([]);

    const dining = registry.getResolved('home_dining')!.bounds;
    const chairL = registry.getResolved('home_chair_l')!.bounds;
    const chairR = registry.getResolved('home_chair_r')!.bounds;
    expect(HOME_PROP_ORIGINS.dining.x).toBe(1024);
    expect(chairL.maxX).toBeLessThanOrEqual(dining.minX - 4);
    expect(chairR.minX).toBeGreaterThanOrEqual(dining.maxX + 4);
    expect(chairR.maxX).toBeLessThan(1160);

    const audit = auditEntityRegistry(registry, HOME_MAP_ID, { checkPlacementOverlaps: true });
    expect(audit.placementOverlaps).toEqual([]);
    expect(isCleanAudit(audit)).toBe(true);
  });

  it('auditEntityRegistry surfaces overlaps when checkPlacementOverlaps is enabled', () => {
    const registry = new EntityGeometryRegistry();
    for (const def of WORLD_ENTITY_DEFS) registry.registerDefinition(def);
    registry.registerInstance({ instanceId: 't', defId: 'dining_table', mapId: 'k', transform: { x: 200, y: 200, rotation: 0, scaleX: 1, scaleY: 1 } });
    registry.registerInstance({ instanceId: 'c', defId: 'kitchen_chair', mapId: 'k', transform: { x: 136, y: 198, rotation: 0, scaleX: 1, scaleY: 1 } });
    const audit = auditEntityRegistry(registry, 'k', { checkPlacementOverlaps: true });
    expect(audit.placementOverlaps).toHaveLength(1);
    expect(isCleanAudit(audit)).toBe(false);
  });

  it('evaluates small placeable volume limits consistently', () => {
    expect(SMALL_PLACEABLE_LIMITS).toEqual({ maxWidth: 36, maxDepth: 22, maxArea: 660 });
    expect(isSmallPlaceableVolume({ width: 24, depth: 14 })).toBe(true);
    expect(isSmallPlaceableVolume({ width: 30, depth: 22 })).toBe(true);
    expect(isSmallPlaceableVolume({ width: 36, depth: 22 })).toBe(false); // area 792 > 660
    expect(isSmallPlaceableVolume({ width: 38, depth: 12 })).toBe(false);
    expect(isSmallPlaceableVolume({ width: 0, depth: 10 })).toBe(false);
  });
});
