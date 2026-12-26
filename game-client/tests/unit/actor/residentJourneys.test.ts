import { describe, expect, it } from 'vitest';
import { freshSave, loadContent } from '../../helpers';
import { validateContent } from '../../../src/core/content';
import { HUMAN_NPC_IDS, NEIGHBOUR_IDS, resolveHumanNpcId } from '../../../src/core/actor/humanNpcs';
import { resolveResidentProfile, residentStoryBeat, residentStoryFacts } from '../../../src/core/actor/residentProfile';
import { guideStoryIds } from '../../../src/activities/town/townGuideBook';
import { residentContacts, STAR_PHONE_CONTACTS } from '../../../src/activities/phone/starPhone';
import { MarketCartPool } from '../../../src/core/scene/supermarket/marketCartPool';
import { MarketDoors } from '../../../src/core/scene/supermarket/marketDoors';
import { EntityGeometryRegistry } from '../../../src/core/scene/entityRegistry';
import { registryFromManifest } from '../../../src/core/scene/entityAudit';
import { BANK_MAP_ID, bankBenchInstanceOf, bankEntityBuild, buildBankEntityNav } from '../../../src/core/scene/bank/bankSceneDef';
import { BANK_ENTRY_ARRIVAL } from '../../../src/core/scene/mapRegistry';
import { NPC_FOOTPRINT, PLAYER_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import { buildTownEntityRegistry, buildTownNavGrid } from '../../../src/core/scene/town/townSceneDef';
import { townBuildingById } from '../../../src/core/scene/town/townLayout';
import { canOccupy } from '../../../src/core/scene/navigation/collision';
import { entityStandPoints } from '../../../src/core/scene/navigation/spatialAnchors';
import { GREET_REACH, residentApproachPoint } from '../../../src/ui/scene/actor/npcProjection';
import { npcActorId } from '../../../src/core/scene/actor/npcRuntime';
import { residentMeetingHint } from '../../../src/ui/scene/actor/residentStatus';
import { SharedDoorGate } from '../../../src/core/scene/actor/npcActual';
import { scheduleOf, RESIDENT_SCHEDULES } from '../../../src/core/scene/actor/npcSchedules';
import { busStopAnchors48, TOWN_ACTIVITY_ANCHORS } from '../../../src/core/scene/town/townProps';
import { BUS_VEHICLE, busDoorAt, type BusId } from '../../../src/core/scene/bus_company/busContracts';
import { WorldNpcService, leaseRoleOf, registerVenueNpcCollision, unregisterVenueNpcCollision, worldNpcs } from '../../../src/ui/scene/actor/worldNpcs';
import { HOME_DINING_SEATS } from '../../../src/core/scene/navigation/worldAnchors';
import { diningStop } from '../../../src/activities/home/mealVisit';

const at = (minute: number) => Date.UTC(2026, 11, 9, 0, minute) - 8 * 3600_000;
const town = { mapId: 'town', player: { x: -100, y: -100 } };
const invitation = diningStop(HOME_DINING_SEATS[0]);

function walkToDoor(svc: WorldNpcService, npcId: string, id: BusId, now: number): number {
  const trip = svc.waitingRiders().find(rider => rider.npcId === npcId)!;
  const { boarding, stopS } = busStopAnchors48().find(stop => stop.id === trip.from)!;
  const bus = { id, routeId: trip.routeId, atStop: trip.from, phase: 'boarding', speed: 0, doorOpen: true, ...stopS, heading: 0 } as const;
  const threshold = busDoorAt(bus);
  expect(svc.approachBusDoor(npcId, { ...bus, speed: 1 })).toBe('blocked');
  expect(svc.approachBusDoor(npcId, { ...bus, doorOpen: false })).toBe('blocked');
  expect(svc.approachBusDoor(npcId, bus)).toBe('walking');
  expect(svc.riderBoarded(npcId, id)).toBe(false);
  let walking = false, onPlatform = false, onStep = false;
  for (let elapsed = 50; elapsed <= BUS_VEHICLE.dwellMinMs; elapsed += 50) {
    svc.tick(now + elapsed, 50, town);
    const p = svc.placement(npcId, now + elapsed)!;
    expect(p.mapId).toBe('town');
    walking ||= p.kind === 'walk';
    onPlatform ||= Math.hypot(p.x - boarding.x, p.y - boarding.y) <= BUS_VEHICLE.stopTolerance;
    if (p.y < boarding.y - BUS_VEHICLE.stopTolerance && p.y > threshold.y + BUS_VEHICLE.stopTolerance) {
      expect(svc.riderBoarded(npcId, id)).toBe(false);
      onStep = true;
    }
    if (svc.approachBusDoor(npcId, bus) !== 'ready') continue;
    expect(walking).toBe(true);
    expect(onPlatform && onStep).toBe(true);
    expect(Math.hypot(p.x - threshold.x, p.y - threshold.y)).toBeLessThanOrEqual(BUS_VEHICLE.stopTolerance);
    return now + elapsed;
  }
  const p = svc.placement(npcId, now + BUS_VEHICLE.dwellMinMs);
  throw new Error(npcId + ' did not reach the boarding point during the stop ' +
    JSON.stringify({ boarding, actual: [p?.x, p?.y], leg: p?.leg, stuck: svc.stats().stuck, waiting: svc.waitingRiders() }));
}

describe('74 · resident identity and participation', () => {
  it('walks up to either resident on the occupied double bench from either side without standing on the neighbour', () => {
    const ids = ['princess', 'chloe'];
    const svc = new WorldNpcService(ids.map(id => scheduleOf(id)!));
    const registry = buildTownEntityRegistry();
    const grid = buildTownNavGrid(registry);
    const access = {
      collision: { registry, mapId: 'town', actorId: 'player', footprint: PLAYER_FOOTPRINT },
      grid: () => grid,
      instanceOf: ({ benchId }: { benchId: string }) => 'town:prop_' + benchId,
    };
    const occupants = ids.map((id, index) => {
      svc.ensureResident(id);
      const placement = svc.placement(id, at(12 * 60 + 15))!;
      expect(placement.seat).toMatchObject({ benchId: 'plaza_bench_e', seat: index + 1 });
      const pos = { x: placement.x, y: placement.y };
      registry.upsertActor({ id: npcActorId(id), mapId: 'town', pos, footprint: NPC_FOOTPRINT });
      return { ...pos, placement };
    });
    const home = townBuildingById('home')!;
    const starts = [{ x: home.doorX, y: home.doorY }, TOWN_ACTIVITY_ANCHORS.find(a => a.id === 't_plaza_e')!];
    for (const guest of occupants) for (const from of starts) {
      const target = residentApproachPoint(guest, from, access)!;
      expect(target).toMatchObject({ kind: 'approach', instanceId: 'town:prop_plaza_bench_e' });
      expect(Math.hypot(target.x - guest.x, target.y - guest.y)).toBeLessThanOrEqual(GREET_REACH);
      expect(canOccupy(target, PLAYER_FOOTPRINT,
        registry.queryMapColliders('town', undefined, { includeDynamic: true }))).toBe(true);
    }
    const target = residentApproachPoint(occupants[1], starts[0], access)!;
    registry.upsertActor({ id: 'at-approach', mapId: 'town', pos: target, footprint: NPC_FOOTPRINT });
    const other = residentApproachPoint(occupants[1], starts[0], access)!;
    expect(Math.hypot(other.x - target.x, other.y - target.y)).toBeGreaterThanOrEqual(PLAYER_FOOTPRINT.radius + NPC_FOOTPRINT.radius);
    expect(residentApproachPoint(occupants[1], starts[0], { ...access, instanceOf: () => undefined })).toBeNull();
  });

  it('reaches the real waiting benches of a named bank customer and an anonymous visitor without walking into the seat', () => {
    const svc = new WorldNpcService([scheduleOf('brown')!]);
    const now = at(9 * 60 + 48);
    const [visitor] = svc.visitorsNow(BANK_MAP_ID, now);
    const registry = registryFromManifest(bankEntityBuild());
    const grid = buildBankEntityNav(registry).inflated;
    const access = {
      collision: { registry, mapId: BANK_MAP_ID, actorId: 'player', footprint: PLAYER_FOOTPRINT },
      grid: () => grid,
      instanceOf: bankBenchInstanceOf,
    };
    for (const [id, bench] of [['brown', 1], [visitor, 3]] as const) {
      svc.ensureTimeline(id);
      const placement = svc.placement(id, now)!;
      expect(placement.seat).toMatchObject({ benchId: `b_bench_${bench}`, seat: 2 });
      const guest = { x: placement.x, y: placement.y, placement };
      registry.upsertActor({ id: npcActorId(id), mapId: BANK_MAP_ID, pos: guest, footprint: NPC_FOOTPRINT });
      const target = residentApproachPoint(guest, BANK_ENTRY_ARRIVAL.point, access)!;
      expect(target).toMatchObject({ kind: 'approach', instanceId: `bank:bench_${bench}` });
      expect(Math.hypot(guest.x - target.x, guest.y - target.y)).toBeLessThanOrEqual(GREET_REACH);
      expect(canOccupy(target, PLAYER_FOOTPRINT,
        registry.queryMapColliders(BANK_MAP_ID, undefined, { includeDynamic: true }))).toBe(true);
      registry.upsertActor({ id: `queue:${id}`, mapId: BANK_MAP_ID, pos: target, footprint: NPC_FOOTPRINT });
      const alternate = residentApproachPoint(guest, BANK_ENTRY_ARRIVAL.point, access)!;
      expect(alternate).toMatchObject({ kind: 'approach', instanceId: `bank:bench_${bench}` });
      expect(Math.hypot(alternate.x - target.x, alternate.y - target.y)).toBeGreaterThanOrEqual(PLAYER_FOOTPRINT.radius + NPC_FOOTPRINT.radius);
      expect(Math.hypot(alternate.x - guest.x, alternate.y - guest.y)).toBeLessThanOrEqual(GREET_REACH);
      expect(canOccupy(alternate, PLAYER_FOOTPRINT,
        registry.queryMapColliders(BANK_MAP_ID, undefined, { includeDynamic: true }))).toBe(true);
      // One approach anchor yields several legal stands. Fill the queue without overlapping people.
      const stands = entityStandPoints(registry, BANK_MAP_ID, {
        grid, instanceIds: [bankBenchInstanceOf(placement.seat!)!], kinds: ['approach'],
      });
      for (const [index, pos] of stands.entries()) {
        if (!canOccupy(pos, NPC_FOOTPRINT, registry.queryMapColliders(BANK_MAP_ID, undefined, { includeDynamic: true }))) continue;
        registry.upsertActor({ id: `queue:${id}:${index}`, mapId: BANK_MAP_ID, pos, footprint: NPC_FOOTPRINT });
      }
      expect(residentApproachPoint(guest, BANK_ENTRY_ARRIVAL.point, access)).toBeNull();
    }
  });

  it('joins all 25 profiles and 75 individual beats without making new SMS or salon personas', () => {
    const content = loadContent();
    const ids = new Set<string>();
    const contacts = residentContacts(content);
    expect(new Set(contacts.map((c) => c.npcId))).toEqual(new Set(HUMAN_NPC_IDS));
    expect(STAR_PHONE_CONTACTS).toHaveLength(8);
    const stories = guideStoryIds(content);
    expect(stories.filter((id) => id.startsWith('story74_'))).toHaveLength(4);
    expect(new Set(stories).size).toBe(stories.length);
    for (const id of HUMAN_NPC_IDS) {
      const profile = resolveResidentProfile(content, id)!;
      expect(profile.home.unitId).toBe(profile.schedule.homeUnitId);
      expect(profile.home.npcId).toBe(id);
      const [, habit, after] = profile.definition.story!;
      const present = { activity: habit.activities![0], anchorId: habit.at?.[0] ?? profile.schedule.entries[0].stops[0].at };
      const daytime = { met: true, evening: false, completed: false };
      expect(residentStoryBeat(profile, { ...daytime, met: false, present })).toBe(profile.story.intro);
      expect(residentStoryBeat(profile, { ...daytime, present })).toBe(profile.story.habit);
      expect(residentStoryBeat(profile, daytime)).not.toBe(profile.story.habit);
      expect(residentStoryBeat(profile, { ...daytime, evening: true, completed: !!after.requiresBeatId })).toBe(profile.story.after);
      for (const beat of Object.values(profile.story)) {
        expect([beat.en, beat.zh].every((s) => s.trim())).toBe(true);
        ids.add(beat.beatId);
      }
    }
    expect(ids.size).toBe(75);
    for (const id of NEIGHBOUR_IDS) {
      expect(leaseRoleOf('hair_salon', id, RESIDENT_SCHEDULES)).toBeNull();
      expect(leaseRoleOf('supermarket', id, RESIDENT_SCHEDULES)).toBe('customer');
      expect(content.npcs.get(id)?.questPool).toBe(false);
    }
    expect(resolveHumanNpcId('mimi')).toBe('claire');
    for (const id of ['constructor', '__proto__', 'toString', 'unknown']) expect(resolveHumanNpcId(id)).toBeNull();
  });

  it('selects a habit only during real contact and never releases another quest’s ending at dusk', () => {
    const content = loadContent(), save = freshSave(content);
    const profile = resolveResidentProfile(content, 'claire')!;
    const npc = new WorldNpcService([profile.schedule]);
    npc.ensureResident(profile.id);
    const present = npc.placement(profile.id, at(10 * 60 + 30))!;
    expect(present).toMatchObject({ kind: 'act', activity: 'greet' });
    const line = (minute: number, placement: typeof present | null, confirmed = true) =>
      residentStoryBeat(profile, residentStoryFacts(profile, content,
        { npcs: save.npcs, progress: confirmed ? save.progress : undefined }, placement, minute));
    expect(line(630, present)).toBe(profile.story.intro);
    save.npcs.friendship[profile.id] = 1;
    expect(line(630, present)).toBe(profile.story.habit);
    expect(line(630, { ...present, kind: 'walk' })).not.toBe(profile.story.habit);
    expect(line(630, { ...present, activity: 'rest' })).not.toBe(profile.story.habit);
    save.progress.storyFlags['done:story74_home_light'] = true;
    expect(line(1320, null)).not.toBe(profile.story.after);
    save.progress.storyFlags['done:story74_first_walk'] = true;
    expect(line(1320, null, false)).not.toBe(profile.story.after);
    expect(line(630, present)).toBe(profile.story.after);
    const neighbour = resolveResidentProfile(content, 'june')!;
    save.npcs.friendship[neighbour.id] = 1;
    const facts = residentStoryFacts(neighbour, content, save, null, 1320);
    expect(residentStoryBeat(neighbour, facts)).toBe(neighbour.story.after);
    expect(residentStoryBeat(neighbour, { ...facts, evening: false,
      present: { activity: 'observe', anchorId: 't_duck_view' } })).not.toBe(neighbour.story.habit);
  });

  it('rejects unreachable habit anchors and a finale owned by another resident', () => {
    const raw = structuredClone(loadContent().raw);
    const story = raw.npcs.npcs.find(n => n.id === 'claire')!.story!;
    story[1].at = ['not_an_itinerary_stop'];
    story[2].requiresBeatId = 'resident.iris.ribbon_bow';
    const errors = validateContent(raw).join('\n');
    expect(errors).toContain('日常对白');
    expect(errors).toContain('收尾对白');
  });

  it.each([
    ['kai', 490, 'bus_101', 'bus_magic', 'bus_market'],
    ['finn', 700, 'bus_201', 'bus_home_s', 'bus_company'],
  ] as const)('%s is available only at the real stop, rides once and walks from the actual landing', (id, minute, bus, from, to) => {
    const svc = new WorldNpcService([scheduleOf(id)!]);
    svc.ensureResident(id);
    let now = at(minute) + 100;
    svc.tick(now, 16, town);
    expect(svc.waitingRiders()).toMatchObject([{ npcId: id, from, to }]);
    expect(svc.visitAvailability(id, invitation, 30, now)).toBe('waiting');
    now = walkToDoor(svc, id, bus, now);
    expect(svc.riderBoarded(id, bus === 'bus_101' ? 'bus_201' : 'bus_101')).toBe(false);
    expect(svc.riderBoarded(id, bus)).toBe(true);
    expect(svc.riderBoarded(id, bus)).toBe(false);
    expect(svc.visitAvailability(id, invitation, 30, now)).toBe('riding');
    expect(svc.placement(id, now)).toBeNull();
    expect(svc.startLease(id, { owner:'supermarket', final:'stay', stops:[invitation] }, now)).toMatchObject({ok:false, code:'BUSY'});
    svc.riderAlighted(id, to);
    expect(svc.placement(id, now)).toMatchObject({ mapId: 'town', ...busStopAnchors48().find(s => s.id === to)!.alight });
    svc.tick(now + 20, 20, town);
    expect(svc.waitingRiders()).toHaveLength(0);
    expect(svc.presence(id, now + 20)?.transit).toBeUndefined();
  });

  it('removes the waiting footprint, then registers the legal landing immediately after a blocked stop frees up', () => {
    const svc = new WorldNpcService([scheduleOf('kai')!]);
    svc.ensureResident('kai');
    const registry = new EntityGeometryRegistry();
    const id = npcActorId('kai');
    let now = at(490) + 50;
    const stopId = 'bus_market';
    const stop = busStopAnchors48().find(s => s.id === stopId)!;
    registerVenueNpcCollision('town', registry);
    try {
      svc.tick(now, 16, town);
      expect(registry.getActor(id)).toBeDefined();
      now = walkToDoor(svc, 'kai', 'bus_101', now);
      expect(svc.riderBoarded('kai', 'bus_101')).toBe(true);
      expect(registry.getActor(id)).toBeUndefined();
      // A pedestrian crossing the door can still overlap a vacated landing. The queue is now behind the door.
      const crossing = { x: stop.alight.x, y: stop.alight.y + NPC_FOOTPRINT.radius * 1.5 };
      for (const [i, pos] of [stop.alight, crossing, ...stop.queue, stop.wait].entries()) {
        registry.upsertActor({ id: `waiting:${i}`, mapId: 'town', pos, footprint: NPC_FOOTPRINT });
      }
      svc.riderAlighted('kai', stopId);
      expect(svc.placement('kai', now)).toBeNull();
      expect(registry.getActor(id)).toBeUndefined();
      registry.removeActor('waiting:0');
      svc.tick(now + 500, 500, town);
      expect(svc.placement('kai', now + 500)).toBeNull();
      expect(registry.getActor(id)).toBeUndefined();
      registry.removeActor('waiting:1');
      svc.tick(now + 1000, 500, town);
      const p = svc.placement('kai', now + 1000)!;
      expect(p.mapId).toBe('town');
      expect(registry.getActor(id)?.pos).toEqual({ x: p.x, y: p.y });
    } finally {
      unregisterVenueNpcCollision('town');
    }
  });

  it('uses the simulator ETA after unmount and keeps only the bus projection until then', () => {
    const svc = new WorldNpcService([scheduleOf('kai')!]);
    svc.ensureResident('kai');
    let now = at(490) + 50;
    svc.tick(now, 0, town);
    now = walkToDoor(svc, 'kai', 'bus_101', now);
    expect(svc.riderBoarded('kai', 'bus_101')).toBe(true);
    svc.ridersDetached([{ npcId:'kai', stopId:'bus_market', remainingMs: 2100 }]);
    svc.tick(now + 2000, 2000);
    expect(svc.presence('kai', now + 2000)).toMatchObject({ placement:null, transit:{ state:'riding' } });
    svc.tick(now + 2100, 100);
    expect(svc.presence('kai', now + 2100)?.transit).toBeUndefined();
    const landing = busStopAnchors48().find(s => s.id === 'bus_market')!.alight;
    const p = svc.placement('kai', now + 2100)!;
    expect(Math.hypot(p.x - landing.x, p.y - landing.y)).toBeLessThan(11);
  });

  it('keeps the rider on the pavement when blocked and walks back if the door closes mid-approach', () => {
    const svc = new WorldNpcService([scheduleOf('kai')!]);
    svc.ensureResident('kai');
    const now = at(490) + 100;
    const stop = busStopAnchors48().find(s => s.id === 'bus_magic')!;
    const bus = { id: 'bus_101', atStop: 'bus_magic', routeId: 'bus_1', phase: 'boarding', speed: 0, doorOpen: true, ...stop.stopS, heading: 0 } as const;
    svc.tick(now, 16, { ...town, player: stop.boarding });
    expect(svc.approachBusDoor('kai', bus)).toBe('blocked');
    svc.tick(now + 50, 50, town);
    expect(svc.approachBusDoor('kai', bus)).toBe('walking');
    svc.tick(now + 100, 50, town);
    const before = svc.placement('kai', now + 100)!;
    svc.cancelBusApproach(bus.id);
    expect(svc.placement('kai', now + 100)).toMatchObject({ x: before.x, y: before.y });
    expect(svc.riderBoarded('kai', bus.id)).toBe(false);
    for (let i = 3; i <= 30; i++) svc.tick(now + i * 50, 50, town);
    expect(svc.waitingRiders()).toMatchObject([{ npcId: 'kai', state: 'waiting' }]);
    const back = svc.placement('kai', now + 1500)!;
    expect(Math.hypot(back.x - stop.wait.x, back.y - stop.wait.y)).toBeLessThanOrEqual(BUS_VEHICLE.stopTolerance);
  });

  it('returns from the real threshold on foot if the doors close before the rider is accepted', () => {
    const svc = new WorldNpcService([scheduleOf('kai')!]);
    svc.ensureResident('kai');
    const now = at(490) + 100;
    svc.tick(now, 16, town);
    const close = walkToDoor(svc, 'kai', 'bus_101', now);
    const stop = busStopAnchors48().find(s => s.id === 'bus_magic')!;
    const threshold = busDoorAt({ ...stop.stopS, heading: 0 });
    svc.cancelBusApproach('bus_101');
    expect(svc.riderBoarded('kai', 'bus_101')).toBe(false);
    let reversed = false;
    for (let dt = 50; dt <= 4000; dt += 50) {
      svc.tick(close + dt, 50, town);
      const point = svc.placement('kai', close + dt)!;
      expect(point.mapId).toBe('town');
      if (point.y > threshold.y + BUS_VEHICLE.stopTolerance && point.y < stop.boarding.y - BUS_VEHICLE.stopTolerance) {
        expect(point.kind).toBe('walk');
        reversed = true;
      }
    }
    const back = svc.placement('kai', close + 4000)!;
    expect(reversed).toBe(true);
    expect(Math.hypot(back.x - stop.wait.x, back.y - stop.wait.y)).toBeLessThanOrEqual(BUS_VEHICLE.stopTolerance);
    expect(svc.waitingRiders()).toMatchObject([{ npcId: 'kai', state: 'waiting' }]);
  });

  it('starts the fallback walk at 30 visible seconds even when GM time is fixed', () => {
    let real = 0;
    const svc = new WorldNpcService([scheduleOf('kai')!], () => real);
    svc.ensureResident('kai');
    const now = at(490) + 50;
    svc.tick(now, 0, town);
    real = 29999;
    svc.tick(now, 29999, town);
    expect(svc.waitingRiders()).toHaveLength(1);
    real++;
    svc.tick(now, 1, town);
    expect(svc.waitingRiders()).toHaveLength(0);
    expect(svc.riderBoarded('kai','bus_101')).toBe(false);
    real += 100;
    svc.tick(now, 100, town);
    expect(svc.placement('kai', now)?.kind).toBe('walk');
  });

  it('reserves one lane for exits, then admits each queued entrance just once', () => {
    const lane = new SharedDoorGate([]);
    const key = 'door';
    expect(lane.request(key, 'in', 0, 'enter', true, true)).toBe(false);
    expect(lane.request(key, 'out', 0, 'exit', false, true)).toBe(false);
    expect(lane.queueOf(key)).toEqual(['out','in']);
    expect(lane.request(key, 'in', 250, 'enter', true, true)).toBe(false);
    expect(lane.request(key, 'out', 250, 'exit', true, true)).toBe(true);
    expect(lane.request(key, 'in', 500, 'enter', true, true)).toBe(false);
    lane.forget('out');
    expect(lane.request(key, 'in', 1500, 'enter', true, true)).toBe(true);
    expect(lane.queueOf(key)).toEqual([]);
  });

  it('retains the unmapped boutique source while the exterior is occupied, then transfers once', () => {
    const svc = new WorldNpcService([scheduleOf('chloe')!]);
    const timeline = svc.ensureResident('chloe')!;
    const index = timeline.legs.findIndex(l => l.kind === 'fade' && l.mapId === 'boutique' && l.dir === 'out');
    const leg = timeline.legs[index];
    const target = timeline.legs[index + 1];
    if (target.kind !== 'fade') throw Error('missing paired exit');
    const now = at(0) + Math.ceil(leg.start * 1000);
    const blocked = { mapId: 'town', player: { x: target.at.x, y: target.at.y } };
    for (let ms = 0; ms < 500; ms += 50) svc.tick(now + ms, 50, blocked);
    expect(svc.placement('chloe', now + 450)?.mapId).toBe('boutique');
    for (let ms = 500; ms < 4000; ms += 50) svc.tick(now + ms, 50, town);
    expect(svc.placement('chloe', now + 3950)?.mapId).toBe('town');
    expect(svc.stats().stuck).toEqual([]);
    expect(svc.doorQueue(target.at.anchorId)).toEqual([]);
  });

  it('keeps an apartment resident at home until there is a legal side landing past a stationary player', () => {
    const svc = new WorldNpcService([scheduleOf('june')!]);
    const timeline = svc.ensureResident('june')!;
    const leg = timeline.legs.find(l => l.kind === 'fade' && l.dir === 'in' && l.at.anchorId === timeline.homeExit);
    if (!leg || leg.kind !== 'fade') throw new Error('Missing departure');
    const now = at(0) + Math.ceil(leg.start * 1000);
    const blocked = { mapId: 'town', player: leg.at };
    svc.tick(now, 10, blocked);
    expect(svc.placement('june', now)?.leg).toMatchObject({ kind: 'offstage', unitId: 'home_june' });
    for (let ms = 50; ms <= 5000; ms += 50) svc.tick(now + ms, 50, blocked);
    expect(svc.placement('june', now + 5000)?.mapId).toBe('town');
    expect(svc.doorQueue(timeline.homeExit)).toEqual([]);
    expect(svc.stats().stuck).toEqual([]);
  });

  it('shows the next public meeting window for closed shops and for the mayor at home', () => {
    for (const [id, map, opens] of [['claire','town','07:45'],['leo','supermarket','08:00'],['iris','boutique','09:00']]) {
      worldNpcs.ensureResident(id);
      expect(residentMeetingHint(id, map, at(180))?.en).toContain(opens);
      expect(residentMeetingHint(id, map, at(22 * 60))?.en).toContain('Tomorrow');
      expect(residentMeetingHint(id, map, at(10 * 60 + 30))?.en).toContain('Now');
    }
  });

  it('keeps working residents and short pre-shift windows out of meal invitations', () => {
    const svc = new WorldNpcService();
    expect(svc.visitAvailability('leo', invitation, 30, at(9 * 60))).toBe('working');
    expect(svc.visitAvailability('leo', invitation, 30, at(7 * 60 + 58))).not.toBe('ready');
    expect(svc.visitAvailability('chloe', invitation, 30, at(9 * 60 + 10))).toBe('ready');
    svc.setSeatTakenProvider(() => true);
    expect(svc.visitAvailability('chloe', invitation, 30, at(9 * 60 + 10))).toBe('seat');
  });
});

describe('74 · scheduled activities', () => {
  const market = { ...town, mapId: 'supermarket' };
  it('uses an actual available resident in a V1–V4 slot and retains the same person on disposal', () => {
    const content = loadContent();
    const svc = new WorldNpcService();
    for (const id of svc.residentIds) svc.ensureResident(id);
    const now = at(11 * 60 + 10);
    const end = svc.beginMarketVisit(1, content.npcs, now, 42);
    svc.tick(now, 16, market);
    const ids = svc.visitorsNow(market.mapId, now);
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      expect(HUMAN_NPC_IDS).toContain(id);
      expect(svc.placement(id, now)?.mapId).toBe('town');
      expect(svc.marketRouteOf(id)).toMatch(/^V[1-4]$/);
      expect(svc.timelineOf(id)?.npcId).toBe(id);
      expect(svc.visitAvailability(id, invitation, 30, now)).toBe('busy');
    }
    end();
    expect(svc.visitorsNow(market.mapId, now)).toHaveLength(0);
    for (const id of ids) expect(svc.placement(id, now)?.mapId).toBe('town');
  });

  it('does not fabricate named shoppers when every eligible person is busy', () => {
    const svc = new WorldNpcService([scheduleOf('leo')!]);
    const now = at(10 * 60);
    svc.ensureResident('leo');
    const end = svc.beginMarketVisit(1, loadContent().npcs, now, 42);
    svc.tick(now, 16, market);
    expect(svc.visitorsNow('supermarket', now)).toHaveLength(0);
    end();
  });

  it('Tess borrows a physical cart, clears checkout and returns the same cart before leaving', () => {
    const svc = new WorldNpcService([scheduleOf('tess')!]);
    svc.ensureResident('tess');
    const carts = new MarketCartPool();
    const doors = new MarketDoors();
    const release = svc.bindMarketDoorMotion(doors);
    const unbind = svc.bindMarketCarts({ pool: carts, onChanged: () => {} });
    const start = at(590);
    let borrowed = false;
    for (let ms = 0; ms <= 210000; ms += 100) {
      const now = start + ms;
      doors.tick(100, svc.marketDoorActors(now));
      svc.tick(now, 100, market);
      borrowed ||= svc.marketVisitorHasCart('tess');
      if (borrowed && carts.returnCount === 1) break;
    }
    expect(borrowed).toBe(true);
    expect(carts.returnCount, JSON.stringify(svc.stats())).toBe(1);
    expect(carts.rackCount + carts.returnCount).toBe(carts.total);
    unbind();
    release();
  });

  it('keeps a fitting reservation through actual arrival and releases it on the next stop', () => {
    const svc = new WorldNpcService([scheduleOf('chloe')!]);
    const tl = svc.ensureResident('chloe')!;
    const leg = tl.legs.find(l => l.kind === 'act' && l.at.anchorId === 'bt_fitting1')!;
    let entered = 0;
    let released = 0;
    const off = svc.bindVisitStations('boutique', (_, anchor) => anchor !== 'bt_fitting1' ? undefined : {
      anchorId:'bt_inside1', occupy: () => { entered++; return true; }, release: () => { released++; },
    });
    for (let ms = Math.floor(leg.start * 1000) - 500; ms <= leg.end * 1000 + 500; ms += 50) {
      svc.tick(at(0) + ms, 50, { ...town, mapId: 'boutique' });
    }
    off();
    expect(entered).toBe(1);
    expect(released).toBe(1);
  });
});
