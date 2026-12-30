import { describe, expect, it } from 'vitest';
import { seatNodeFootY } from '../../../src/core/interaction/seats';
import { WORLD_HUMAN_FRAME } from '../../../src/core/scene/actor/indoorActorProfile';
import { seatedVisualSortY } from '../../../src/core/scene/contracts';
import { SEAT_HIP_CANVAS_Y, seatHipRise } from '../../../src/core/scene/interaction/seatTypes';
import { OccupancyManager, occupancySlotKey } from '../../../src/core/scene/navigation/spatialAnchors';
import { benchSeatAnchors, townBenchLayout, townProps } from '../../../src/core/scene/town/townProps';
import { benchSeatOffsets } from '../../../src/core/scene/worldEntityDefs';
import { DEFAULT_OUTFIT } from '../../../src/core/save/default';
import type { HumanBodyProfileId } from '../../../src/core/types';
import { HUMAN_BODY_PROFILES, renderCharacterSVG } from '../../../src/renderers/actor/character';
import { resolveLimbPose } from '../../../src/renderers/actor/limbs';
import { renderTownPropInner, townPropBounds, townPropSymbols } from '../../../src/renderers/town/townProps';
import { humanActorArtKey, humanActorInnerMarkup } from '../../../src/ui/scene/actor/worldActorNode';
import { loadContent } from '../../helpers';

const content = loadContent();
const frame = WORLD_HUMAN_FRAME;
const profiles = Object.keys(HUMAN_BODY_PROFILES) as HumanBodyProfileId[];

describe('Public bench contact and occupancy', () => {
  it('projects the two physical slots into all 22 props and keeps the nearer backrest in front', () => {
    const benches = townProps().byKind('town.bench');
    expect(benches).toHaveLength(22);
    const anchors = benchSeatAnchors();
    const symbols = townPropSymbols();
    expect(benchSeatOffsets(104, 3, 4)).toEqual([-32, 0, 32]);
    for (const b of benches) {
      const north = b.rot === 180;
      const plan = townBenchLayout(north);
      const seats = anchors.filter(a => a.owner === b.id && a.kind === 'seat');
      expect(seats, b.id).toHaveLength(2);
      expect(seats.map(a => a.x - b.x)).toEqual(plan.seats);
      expect(seats[1].x - seats[0].x).toBeGreaterThanOrEqual(32);
      expect(new Set(seats.map(a => a.id)).size).toBe(2);
      expect(renderTownPropInner(b)).toContain(north ? '#twp_bench_north' : '#twp_bench');
      expect(symbols).toContain('translate(0 ' + plan.surfaceY + ')');
      const bounds = townPropBounds(b)!;
      expect(bounds.offsetY).toBeLessThan(plan.surfaceY);
      expect(bounds.offsetY + bounds.height).toBeGreaterThan(plan.footY);
      for (const seat of seats) {
        expect(seat.facing).toBe(north ? 'up' : 'down');
        expect(Math.abs(seat.x - b.x) + 16).toBeLessThanOrEqual(b.solid!.w / 2);
        expect(seat.y).toBeCloseTo(seatNodeFootY(b.y + plan.surfaceY, seatHipRise(frame)), 4);
        const depth = seatedVisualSortY(plan.contact.kind, seat.y, plan.facing);
        expect(depth).toBeGreaterThan(b.y + b.solid!.y);
        if (north) expect(depth).toBeLessThan(b.y + b.solid!.y + b.solid!.h);
      }
    }
  });

  it.each([false, true])('supports the player and every body size without displacing their pelvis (north=%s)', north => {
    const plan = townBenchLayout(north);
    for (const bodyProfile of [undefined, ...profiles]) {
      const profile = bodyProfile ? HUMAN_BODY_PROFILES[bodyProfile] : undefined;
      const bodyType = profile?.defaultBodyType ?? 'girl';
      const look = { appearance: { skin: 'peach' as const, eyes: 'violet' as const, bodyType }, outfit: DEFAULT_OUTFIT };
      const art = { look, bodyProfile, seated: true, seatedFacing: plan.facing, seatContact: true };
      const seated = humanActorInnerMarkup(content, art);
      expect(humanActorArtKey(art)).not.toBe(humanActorArtKey({ ...art, seatContact: false }));
      expect(seated).toContain(north ? 'is-seated-back' : 'is-seated-front');
      expect(seated).not.toContain('cy="384" rx="76"');
      if (profile) {
        const pivot = 'translate(160 ' + SEAT_HIP_CANVAS_Y + ') scale(';
        expect(seated).toContain(pivot);
        // Standing, floor sitting and other seated uses have no furniture contact override.
        expect(renderCharacterSVG(look, content, { bodyProfile, pose: 'stand', seatContact: true })).not.toContain(pivot);
        expect(renderCharacterSVG(look, content, { bodyProfile, pose: 'sit', floorSit: true, seatContact: true })).not.toContain(pivot);
        expect(humanActorInnerMarkup(content, { ...art, seatContact: false })).not.toContain(pivot);
      }
      const pose = resolveLimbPose({ bodyProfile, bodyType, facing: plan.facing, pose: 'sit' });
      const hip = plan.footY + (SEAT_HIP_CANVAS_Y - frame.footY) * frame.scale;
      expect(hip).toBeCloseTo(plan.surfaceY, 5);
      for (const { sole } of Object.values(pose.feet)) {
        const shoe = hip + (sole.y - SEAT_HIP_CANVAS_Y) * (profile?.heightScale ?? 1) * frame.scale;
        expect(shoe).toBeGreaterThan(plan.surfaceY + 9);
        expect(Math.abs(shoe - plan.footY)).toBeLessThan(4);
      }
    }
  });

  it('reserves each numbered place independently and releases only the departing actor', () => {
    const slots = new OccupancyManager();
    const [a, b] = townProps().byKind('town.bench');
    const slot = (id: string, n: number) => occupancySlotKey({ sceneId: 'town', kind: 'station', id: 'town:prop_' + id }, 'seat_' + n);
    expect(slots.occupy(slot(a.id, 1), 'resident', 1)).toBe(true);
    expect(slots.reserve(slot(a.id, 1), 'player', 2).ok).toBe(false);
    expect(slots.reserve(slot(a.id, 2), 'player', 2).ok).toBe(true);
    expect(slots.occupy(slot(a.id, 2), 'player', 2)).toBe(true);
    expect(slots.statusOf(slot(b.id, 1))).toBe('free');
    slots.releaseToken(2);
    expect(slots.statusOf(slot(a.id, 1))).toBe('occupied');
    expect(slots.statusOf(slot(a.id, 2))).toBe('free');
  });
});
