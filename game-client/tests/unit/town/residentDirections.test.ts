import { afterEach, describe, expect, it, vi } from 'vitest';
import { facingDirFromDelta } from '../../../src/core/actor/petAi';
import { findPathDetailed, isPathClear } from '../../../src/core/home/roomNav';
import { scheduleOf } from '../../../src/core/scene/actor/npcSchedules';
import { busDestinationsFrom } from '../../../src/core/scene/bus_company/busRideFlow';
import type { BusVehicleState } from '../../../src/core/scene/bus_company/busContracts';
import { TOWN_BUS_STOPS } from '../../../src/core/scene/town/townLayout';
import { arrivingBus, walkingDirection } from '../../../src/core/scene/town/townLife';
import { TOWN_ACTIVITY_ANCHORS, townAnimalShelters } from '../../../src/core/scene/town/townProps';
import { worldEnvironment, type EnvironmentSnapshot } from '../../../src/core/scene/weather/worldEnvironment';
import { buildTownNavGrid, townProps } from '../../../src/core/scene/town/townSceneDef';
import { buildTownRoadNetwork } from '../../../src/core/scene/town/townRoadNetwork';
import { STREET_DIALOGUE } from '../../../src/core/voice/streetDialogue.mjs';
import type { Game } from '../../../src/game';
import { SceneScope } from '../../../src/ui/scope';
import type { NpcView } from '../../../src/ui/scene/actor/npcProjection';
import { WorldNpcService, worldNpcs } from '../../../src/ui/scene/actor/worldNpcs';
import { TownLifeController, type TownLifeOptions } from '../../../src/ui/scene/town/townLifeController';
import { SceneVoiceQueue } from '../../../src/ui/scene/voice/voiceQueue';
import { freshSave, loadContent } from '../../helpers';

const displays = vi.hoisted(() => ({
  aside: vi.fn(), position: vi.fn(() => true), hide: vi.fn(), point: vi.fn(),
  water: vi.fn((_p: unknown, _id: string, _canContinue: () => boolean, _explicit?: boolean) => true), inspectProp: vi.fn(() => true),
}));
// Keep the simulation, route solver, clock and audio queue real. DOM placement and SVG are checked in the iPad case.
vi.mock('../../../src/ui/interaction/dialogueBar', () => ({ DialogueBar: class {
  el = Object.assign(new EventTarget(), { dataset: {}, contains: () => false, remove: () => {} });
  showAside = displays.aside;
  positionAside = displays.position;
  hide = displays.hide;
} }));
vi.mock('../../../src/ui/scene/town/streetEffects', () => ({ StreetEffects: class {
  tick() {}
  watering() { return false; }
  pointAlong = displays.point;
  water = displays.water;
  inspect = displays.inspectProp;
} }));

const scopes: SceneScope[] = [];
afterEach(() => {
  scopes.splice(0).forEach(scope => scope.dispose());
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function encounter(id: 'claire' | 'hugo' = 'claire') {
  const now = Date.UTC(2026, 11, 9, 2, 30);
  const live = new WorldNpcService([scheduleOf(id)!]);
  live.ensureResident(id);
  const presence = live.presence(id, now)!;
  const placement = presence.placement!;
  expect(placement.kind).toBe('act');
  const view: NpcView = {
    id, nameEn: id, nameZh: id, kind: 'resident', presetId: id, titleEn: '', titleZh: '',
    x: placement.x, y: placement.y, placement, activity: placement.activity!, timeline: null,
    walking: false, seated: false, facing: placement.facing,
  };
  const player = { x: view.x - (id === 'claire' ? 55 : 26), y: view.y };
  const state = { available: true, occupied: false, speaking: true, inService: true };
  vi.spyOn(worldNpcs, 'presence').mockReturnValue(presence);
  vi.useFakeTimers();
  const doc = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal('document', doc);
  const audio: { line: string; started(): void; ended(): void; stop: ReturnType<typeof vi.fn> }[] = [];
  const game = { sessionGeneration: 1, s: freshSave(loadContent()), resolveVoiceSettings: () => ({ voice: state.speaking, actionVoice: true }),
    voice: { speakOwned(line: string, options: { playback: { started(): void; ended(): void } }) {
      const stop = vi.fn();
      audio.push({ line, ...options.playback, stop });
      return stop;
    } } } as unknown as Game;
  const scope = new SceneScope();
  scopes.push(scope);
  const voice = new SceneVoiceQueue(game, scope, () => 0);
  const subtitle = vi.fn(), grid = buildTownNavGrid();
  const controller = new TownLifeController({
    game, scope, voice, grid, subtitle, props: townProps(), roads: buildTownRoadNetwork(),
    shelters: townAnimalShelters(townProps()),
    runtime: { isWorldPointOnScreen: () => true },
    player: () => player, grounded: () => true, blocked: () => false, walking: () => false,
    vehicles: () => [], pet: () => undefined, duck: () => undefined, breadDisplays: [],
    viewOf: () => state.available ? view : undefined,
    stage: { append: vi.fn() }, actorNode: () => ({ querySelector: () => state.occupied ? {} : null }),
    projection: () => ({}),
  } as unknown as TownLifeOptions);
  controller.tick(16, now, [view], true);
  return { controller, doc, view, player, grid, subtitle, state, audio, scope };
}

describe('74 · active resident guidance', () => {
  it('points at the first safe segment, replays the very same answer and closes on a tap outside', () => {
    const { controller, doc, player, grid, view, audio } = encounter();
    const goal = TOWN_ACTIVITY_ANCHORS.find(a => a.id === 't_park_bench')!;
    const mask = grid.masks?.pedestrian;
    const route = findPathDetailed(grid, player, goal, { mask });
    if (route.status !== 'path') throw new Error('No pedestrian route from the welcome spot');
    const turn = route.path[0];
    expect(isPathClear(grid, player, [turn], mask)).toBe(true);
    expect(walkingDirection(grid, player, goal)).toEqual(turn);
    expect(walkingDirection(grid, goal, goal)).toBe('here');
    const blocked = { ...grid, walkable: grid.walkable.map(row => row.map(() => false)) };
    expect(walkingDirection(blocked, player, goal)).toBe('blocked');
    controller.contextActions(view).find(a => a.id === 'ask_park')!.onClick();
    expect(audio).toHaveLength(1);
    expect(controller.gestureFor(view.id)).toBeUndefined();
    expect(displays.point).not.toHaveBeenCalled();
    audio[0].ended();
    vi.advanceTimersByTime(120);
    const pair = STREET_DIALOGUE.directions.variants.find(v => v.first.en === audio[0].line)!;
    expect(audio[1].line).toBe(pair.reply.en);
    expect(displays.point).toHaveBeenCalledWith(player, turn);
    expect(controller.gestureFor(view.id)).toBe('point');
    expect(controller.gestureFacingFor(view.id)).toBe(facingDirFromDelta(turn.x - view.x, turn.y - view.y));
    displays.aside.mock.calls.at(-1)![0].replay();
    expect(audio[1].stop).toHaveBeenCalledOnce();
    expect(audio[2].line).toBe(audio[1].line);
    doc.dispatchEvent(new Event('pointerdown'));
    expect(audio[2].stop).toHaveBeenCalledOnce();
    expect(controller.gestureFor(view.id)).toBeUndefined();
  });

  it('never speaks for a busy worker, a missing resident, a covered aside or a guide who has just left', () => {
    const { controller, view, state, audio, subtitle } = encounter();
    expect(controller.contextActions({ ...view, activity: 'work' })).toEqual([]);
    controller.pointToPark('absent');
    expect(subtitle).toHaveBeenCalledWith('Park', '去公园的方向');
    expect(audio).toHaveLength(0);
    displays.position.mockReturnValueOnce(false);
    controller.pointToPark(view.id);
    expect(audio).toHaveLength(0);
    controller.pointToPark(view.id);
    expect(audio).toHaveLength(1);
    state.available = false;
    audio[0].ended();
    vi.advanceTimersByTime(120);
    expect(audio).toHaveLength(1);
    expect(controller.gestureFor(view.id)).toBeUndefined();
  });

  it('asks a real passenger at a single-line stop, checks service again and gives no phantom answer', () => {
    const { controller, state, audio, view } = encounter('hugo');
    const stopId = 'bus_home_e', routeId = 'bus_2';
    const bus = { stopId, routeId, reachesPark: busDestinationsFrom(routeId, stopId).includes('bus_park'),
      inService: () => state.inService } as const;
    controller.askAboutPark(bus);
    audio[0].ended();
    state.inService = false;
    vi.advanceTimersByTime(120);
    expect(audio).toHaveLength(1);
    state.inService = true;
    controller.askAboutPark(bus);
    audio[1].ended();
    vi.advanceTimersByTime(120);
    const pair = STREET_DIALOGUE.route.variants.find(v => v.first.en === audio[1].line)!;
    expect(audio[2].line).toBe(pair.negative!.en);
    expect(controller.gestureFacingFor(view.id)).toBe('right');
  });

  it('玩家点花坛浇水在到达残余微动下不被首帧取消，走开离花坛或入夜才取消', () => {
    const { controller, player } = encounter();
    controller.setWeather(worldEnvironment.snapshot, 14 * 60 + 10);
    const bed = townProps().byId('home_bed_e')!;
    expect(bed.kind.startsWith('town.flowerbed.')).toBe(true);
    player.x = bed.x;
    player.y = bed.y + 40; // 已接近站在花坛旁的真实落点
    const callCount = displays.water.mock.calls.length;
    controller.inspect(bed);
    expect(displays.water.mock.calls.length).toBe(callCount + 1);
    const [passedBed, who, canContinue, explicit] = displays.water.mock.calls.at(-1)!;
    expect(passedBed).toBe(bed);
    expect(who).toBe('player');
    expect(explicit).toBe(true);
    // 到达 perform 后残余微动（2.5 世界单位，旧实现 <1 容差会立即判死）不应取消浇水
    player.x += 2.5;
    expect(canContinue()).toBe(true);
    // 走出花坛交互范围才取消
    player.x = bed.x + 120;
    player.y = bed.y + 120;
    expect(canContinue()).toBe(false);
    // 回到花坛旁，入夜（daylight=false）取消
    player.x = bed.x;
    player.y = bed.y + 40;
    expect(canContinue()).toBe(true);
    controller.setWeather(worldEnvironment.snapshot, 20 * 60);
    expect(canContinue()).toBe(false);
  });

  it('keeps both lines readable without audio and leaves occupied hands alone', () => {
    const { controller, view, state, audio } = encounter();
    state.speaking = false;
    state.occupied = true;
    controller.pointToPark(view.id);
    const question = displays.aside.mock.calls.at(-1)![0];
    question.reply.run();
    expect(displays.aside.mock.calls.at(-1)![0].en).toBe(
      STREET_DIALOGUE.directions.variants.find(v => v.first.en === question.en)!.reply.en);
    expect(controller.gestureFor(view.id)).toBeUndefined();
    expect(displays.point).toHaveBeenCalledOnce();
    expect(audio).toHaveLength(0);
  });

  it('distinguishes lines and the actual arrival at a shared stop', () => {
    const stop = TOWN_BUS_STOPS.find(s => s.id === 'bus_market')!;
    const first = { ...stop.wait, routeId: 'bus_1', phase: 'approach', nextStop: stop.id } as BusVehicleState;
    const second = { ...stop.wait, routeId: 'bus_2', phase: 'boarding', doorOpen: true, atStop: stop.id } as BusVehicleState;
    expect(arrivingBus(stop, [first, second], 'bus_1')).toBe(first);
    expect(arrivingBus(stop, [first, second], 'bus_2')).toBe(second);
    expect(arrivingBus(stop, [{ ...first, phase: 'depart' }, second], 'bus_1')).toBeUndefined();
    expect(busDestinationsFrom('bus_1', 'bus_market')).toContain('bus_park');
    expect(busDestinationsFrom('bus_2', 'bus_market')).not.toContain('bus_park');
  });

  it('keeps active player-initiated guidance alive in intensity-3 heavy rain/snow', () => {
    const { controller, view, audio } = encounter();
    const storm = {
      effective: { phenomenon: 'rain', intensity: 3 },
      effectiveTemperatureC: 18,
    } as EnvironmentSnapshot;
    vi.spyOn(worldEnvironment, 'snapshot', 'get').mockReturnValue(storm);
    controller.setWeather(storm, 10 * 60 + 30);
    controller.contextActions(view).find(a => a.id === 'ask_park')!.onClick();
    expect(audio).toHaveLength(1);
    controller.tick(250, Date.UTC(2026, 11, 9, 2, 30), [view], true);
    expect(audio[0].stop).not.toHaveBeenCalled();
    expect(displays.hide).not.toHaveBeenCalled();
    audio[0].ended();
    vi.advanceTimersByTime(120);
    expect(audio).toHaveLength(2);
    const pair = STREET_DIALOGUE.directions.variants.find(v => v.first.en === audio[0].line)!;
    expect(audio[1].line).toBe(pair.reply.en);
    controller.tick(250, Date.UTC(2026, 11, 9, 2, 31), [view], true);
    expect(audio[1].stop).not.toHaveBeenCalled();
  });

  it('offers watch_rain when player and resident stand at the two spots of the same building eave', () => {
    const { controller, view, player, grid } = encounter();
    const eave = townAnimalShelters(townProps()).find(s =>
      s.kind === 'building_eave'
      && s.spots.length >= 2
      && isPathClear(grid, { x: s.spots[1].x, y: s.entry.y }, [{ x: s.spots[0].x, y: s.entry.y }], undefined, 0),
    )!;
    expect(eave).toBeDefined();
    const rain = {
      effective: { phenomenon: 'rain', intensity: 2 },
      effectiveTemperatureC: 18,
    } as EnvironmentSnapshot;
    vi.spyOn(worldEnvironment, 'snapshot', 'get').mockReturnValue(rain);
    controller.setWeather(rain, 10 * 60 + 30);
    const shelteredView: NpcView = {
      ...view,
      x: eave.spots[0].x,
      y: eave.entry.y,
      placement: { ...view.placement, x: eave.spots[0].x, y: eave.entry.y },
    };
    player.x = eave.spots[1].x;
    player.y = eave.entry.y;
    const actions = controller.contextActions(shelteredView);
    expect(actions.some(a => a.id === 'watch_rain' && a.en === 'Watch the Rain')).toBe(true);
  });
});
