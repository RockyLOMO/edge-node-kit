import { describe, expect, it } from 'vitest';
import { GARDEN } from '../../../src/core/scene/home/homeLayout';
import { BUILT_IN_HOME_OBJECT_MAP, chairSeatSpec } from '../../../src/core/home/homeObjects';
import { canonicalChairFacing, resolveChairSeatPose, SEAT_HIP_RISE, seatNodeFootY } from '../../../src/core/interaction/seats';
import { renderRoomSVG } from '../../../src/renderers/home/roomScene';
import { ActorPoseController } from '../../../src/ui/scene/actor/actorPoseController';
import { makeRoom } from '../../../src/core/save/default';
import { freshSave, loadContent } from '../../helpers';
import type { Look, PlacedFurniture } from '../../../src/core/types';

describe('seatOrientation: unified chair facing & sitting posture layer order', () => {
  it('normalizes chair facing and aligns garden_bench seats with seatNodeFootY', () => {
    expect(canonicalChairFacing(undefined)).toBe('down');
    expect(canonicalChairFacing('up')).toBe('up');
    expect(canonicalChairFacing('left')).toBe('left');
    expect(canonicalChairFacing('right')).toBe('right');
    expect(canonicalChairFacing('down')).toBe('down');

    const expectedFootY = seatNodeFootY(GARDEN.bench.surfaceY, SEAT_HIP_RISE);
    for (const s of GARDEN.bench.seats) {
      expect(s.y).toBeCloseTo(expectedFootY, 2);
    }
    expect(BUILT_IN_HOME_OBJECT_MAP.get('garden_bench')?.seatFacing).toBe('down');
  });

  it('orders south-facing seated actors strictly in front of backrest and north-facing strictly behind', () => {
    const south = resolveChairSeatPose({
      chairFacing: 'down',
      seatX: 1504,
      surfaceY: GARDEN.bench.surfaceY,
      hipRise: SEAT_HIP_RISE,
      chairSortY: GARDEN.bench.sortY,
    });
    expect(south.facing).toBe('down');
    expect(south.sortY).toBeGreaterThan(GARDEN.bench.sortY);

    const north = resolveChairSeatPose({
      chairFacing: 'up',
      seatX: 100,
      seatY: 280,
      chairSortY: 290,
    });
    expect(north.facing).toBe('up');
    expect(north.sortY).toBeLessThan(290);

    const pose = new ActorPoseController();
    pose.enterSeat({
      targetRef: { sceneId: 'home', kind: 'builtin', id: 'garden_bench' },
      seatKind: 'chair',
      anchor: { x: south.x, y: south.y },
      exitAnchor: GARDEN.bench.approach,
      facing: south.facing,
      sortY: south.sortY,
    });
    expect(pose.current.visualSortY).toBe(south.sortY);
  });

  it('renders garden_bench facing south with seated character drawn after (in front of) the bench', () => {
    const content = loadContent();
    const save = freshSave(content, 'c_seat');
    const look: Look = { appearance: { skin: 'peach', eyes: 'blue', bodyType: 'girl' }, outfit: save.profile.outfit };
    const room = makeRoom('c_seat', 'home', 'pink_dream', []);
    const bench = BUILT_IN_HOME_OBJECT_MAP.get('garden_bench')!;
    const pose = resolveChairSeatPose({
      chairFacing: bench.seatFacing,
      seatX: bench.seatX!,
      seatY: bench.seatY!,
      chairSortY: bench.sortY,
    });
    const svg = renderRoomSVG(content, room, {
      liveSim: true,
      character: look,
      seat: { id: 'garden_bench', x: pose.x, y: pose.y, facing: pose.facing, kind: 'chair', sortY: pose.sortY },
    });
    expect(svg).toContain('data-home-prop="garden_bench" data-facing="down"');
    expect(svg).toContain('data-surface-anchor="garden_bench:top"');
    const benchIdx = svg.indexOf('data-home-prop="garden_bench"');
    const charIdx = svg.indexOf('char-seat-chair');
    expect(benchIdx).toBeGreaterThan(-1);
    expect(charIdx).toBeGreaterThan(benchIdx);

    // Placed chair rotation maps cleanly through canonicalChairFacing
    const stoolDef = content.furniture.get('vanity_stool')!;
    const stool: PlacedFurniture = { instanceId: 's1', furnitureId: 'vanity_stool', x: 1, y: 1, rotation: 3, z: 0, state: {}, placedAt: 1 };
    expect(chairSeatSpec(stoolDef, stool).facing).toBe('up');
    expect(chairSeatSpec(stoolDef, { ...stool, rotation: 2 }).facing).toBe('left');
    expect(chairSeatSpec(stoolDef, { ...stool, rotation: 1 }).facing).toBe('right');
    expect(chairSeatSpec(stoolDef, { ...stool, rotation: 0 }).facing).toBe('down');
  });
});
