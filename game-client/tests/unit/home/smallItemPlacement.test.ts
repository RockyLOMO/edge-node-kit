import { describe, expect, it } from 'vitest';
import {
  collectRoomAnchors,
  HOME_BUILT_IN_ANCHORS,
  isFreelyPlaceableSmallItem,
  SCENE_ITEM_DEFS,
} from '../../../src/core/interaction/object';
import { applyItemDrop } from '../../../src/core/interaction/interactionRules';
import { defaultBedroomItems, validateAndRepairSceneItems } from '../../../src/core/interaction/location';
import { isSmallPlaceableVolume } from '../../../src/core/scene/navigation/placementVolume';
import { HOME_PROP_ORIGINS } from '../../../src/core/scene/home/homeLayout';
import { loadContent } from '../../helpers';

const content = loadContent();

describe('Unified small-item free placement & white_bunny', () => {
  it('gates free placement via placementVolume.isSmallPlaceableVolume', () => {
    for (const def of SCENE_ITEM_DEFS) {
      expect(isFreelyPlaceableSmallItem(def), def.id).toBe(true);
    }
    expect(isSmallPlaceableVolume({ width: 48, depth: 30 })).toBe(false);
    expect(isFreelyPlaceableSmallItem({
      ...SCENE_ITEM_DEFS[0],
      footprint: { width: 48, depth: 30 },
    })).toBe(false);
  });

  it('derives built-in anchors from HOME_PROP_ORIGINS and GARDEN with sortY strictly above host', () => {
    const bed = HOME_BUILT_IN_ANCHORS.find((a) => a.owner.id === 'bedroom_bed')!;
    const dining = HOME_BUILT_IN_ANCHORS.find((a) => a.owner.id === 'dining')!;
    const shoe = HOME_BUILT_IN_ANCHORS.find((a) => a.owner.id === 'entryway_shoe_cabinet')!;
    const bench = HOME_BUILT_IN_ANCHORS.find((a) => a.owner.id === 'garden_bench')!;

    expect(bed.x).toBe(HOME_PROP_ORIGINS.bedroom_bed.x);
    expect(bed.x).toBe(-232);
    expect(bed.sortY!).toBeGreaterThan(HOME_PROP_ORIGINS.bedroom_bed.y);
    expect(dining.x).toBe(HOME_PROP_ORIGINS.dining.x);
    expect(dining.sortY!).toBeGreaterThan(HOME_PROP_ORIGINS.dining.y);
    expect(shoe.sortY!).toBeGreaterThan(HOME_PROP_ORIGINS.entryway_shoe_cabinet.y);
    expect(bench.sortY!).toBeGreaterThan(316);
  });

  it('allows placing teddy_bear, white_bunny, blocks, and ball on bed, dining, bench, and placed tables', () => {
    const placedTable = {
      instanceId: 'f_table_1',
      furnitureId: 'table',
      x: 1,
      y: 2,
      rotation: 0,
      z: 0,
      state: {},
      placedAt: 1,
    };
    const anchors = collectRoomAnchors(content.furniture, [placedTable]);
    expect(anchors.some((a) => a.owner.kind === 'furniture' && a.owner.id === 'f_table_1')).toBe(true);

    let items = defaultBedroomItems();
    const moves: Array<[string, Parameters<typeof applyItemDrop>[2]]> = [
      ['bi_bunny_1', { kind: 'surface', owner: { kind: 'builtin', id: 'dining' }, anchorId: 'top', capacity: 4 }],
      ['bi_teddy_1', { kind: 'surface', owner: { kind: 'builtin', id: 'garden_bench' }, anchorId: 'top', capacity: 2 }],
      ['bi_ball_1', { kind: 'surface', owner: { kind: 'furniture', id: 'f_table_1' }, anchorId: 'top', capacity: 3 }],
      ['bi_block_1', { kind: 'surface', owner: { kind: 'builtin', id: 'dining' }, anchorId: 'top', capacity: 4 }],
    ];
    for (const [id, target] of moves) {
      const res = applyItemDrop(items, id, target);
      expect(res.ok, id).toBe(true);
      items = res.items;
    }

    const repaired = validateAndRepairSceneItems(items, new Set(['f_table_1']));
    expect(repaired.find((i) => i.instanceId === 'bi_bunny_1')?.location).toEqual({
      kind: 'anchor',
      owner: { kind: 'builtin', id: 'dining' },
      anchorId: 'top',
    });
    expect(repaired.find((i) => i.instanceId === 'bi_teddy_1')?.location).toEqual({
      kind: 'anchor',
      owner: { kind: 'builtin', id: 'garden_bench' },
      anchorId: 'top',
    });
  });

  it('auto-backfills bi_bunny_1 on older saves without dropping existing items', () => {
    const oldItems = defaultBedroomItems().filter((it) => it.instanceId !== 'bi_bunny_1');
    const repaired = validateAndRepairSceneItems(oldItems, new Set());
    expect(repaired.some((it) => it.instanceId === 'bi_bunny_1' && it.defId === 'white_bunny')).toBe(true);
    expect(repaired).toHaveLength(defaultBedroomItems().length);
  });
});
