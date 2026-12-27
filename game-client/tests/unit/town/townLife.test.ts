import { describe, expect, it, vi } from 'vitest';
import { findPathDetailed, isPixelPassable } from '../../../src/core/home/roomNav';
import type { BusVehicleState } from '../../../src/core/scene/bus_company/busContracts';
import { TOWN_BUILDINGS, TOWN_BUS_STOPS, TOWN_DEFAULT_SPAWN } from '../../../src/core/scene/town/townLayout';
import { KITE_FIELD, STREET_TRIGGER, facingToward, localSubject, nearbyBus, steppedOn, streetChoice, streetPair, streetSeed, streetSpots, streetSurface, streetTrigger, windowLit } from '../../../src/core/scene/town/townLife';
import { resolveEntityGeometry } from '../../../src/core/scene/navigation/entityGeometry';
import { canOccupy } from '../../../src/core/scene/navigation/collision';
import { PLAYER_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import { buildTownEntityRegistry, buildTownNavGrid, townProps } from '../../../src/core/scene/town/townSceneDef';
import { TOWN_OBSERVATIONS } from '../../../src/core/scene/town/townObservations';
import { chooseNearestEntityStand } from '../../../src/core/interaction/sceneStands';
import { rectIntersectionArea, solvePanelLayout } from '../../../src/core/scene/interaction/panelLayout';
import { buildTownRoadNetwork } from '../../../src/core/scene/town/townRoadNetwork';
import { SpeechVariantRotator } from '../../../src/core/scene/voice/speechGroups.mjs';
import { STREET_DIALOGUE, STREET_OBJECTS } from '../../../src/core/voice/streetDialogue.mjs';
import type { Game } from '../../../src/game';
import { townFacadeArt } from '../../../src/renderers/town/townFacades';
import { townGroundMarkup } from '../../../src/renderers/town/townGround';
import { renderTownPropInner, townArtGroups, townLightLayerMarkup, townParkLightLayerMarkup, townPropBounds, townWindowLights } from '../../../src/renderers/town/townProps';
import { observeObject } from '../../../src/ui/scene/interaction/observeObject';
import { occludesProjection } from '../../../src/ui/scene/rendering/sceneDepth';
import { SceneVoiceQueue } from '../../../src/ui/scene/voice/voiceQueue';
import { SpeakingGesture } from '../../../src/ui/scene/actor/speakingGesture';
import { SceneScope } from '../../../src/ui/scope';

const weather = 'sunny' as const;
const morning = { seconds: 9 * 3600, weather };
describe('街角活动取自真实世界状态', () => {
  it('groups real lights by their painted extent, preserving remote halos, homes and park fixtures', () => {
    const lamps = townProps().byKind('town.street_lamp');
    const pieces = (townLightLayerMarkup() + townParkLightLayerMarkup()).split('<g data-light-area="').slice(1);
    expect(pieces.length).toBeGreaterThan(8);
    expect(pieces.length).toBeLessThan(lamps.length / 2);
    const groups = pieces.map(markup => {
      const [x, y, width, height] = markup.slice(0, markup.indexOf('"')).split(' ').map(Number);
      expect(width > 0 && height > 0 && Number.isFinite(x + y)).toBe(true);
      return { markup, x, y, right: x + width, bottom: y + height };
    });
    for (const l of lamps) {
      const lit = groups.filter(g => g.markup.includes(`href="#twp_lamp_lit" x="${l.x}" y="${l.y}"`));
      expect(lit, l.id).toHaveLength(1);
      const [g] = lit;
      expect(g.markup).toContain(`class="tw-lamp-glow" cx="${l.x}" cy="${l.y - 4}"`);
      expect(g.x <= l.x - 132 && g.right >= l.x + 132 && g.y <= l.y - 108 && g.bottom >= l.y + 74, l.id).toBe(true);
    }
    expect(pieces.join('').match(/class="tw-win-unit"/g)).toHaveLength(25);
    expect(pieces.join('').match(/<rect /g)).toHaveLength(townWindowLights().length);
    expect(new Set([...pieces.join('').matchAll(/data-park-lamp="([^"]+)"/g)].map(m => m[1])).size).toBe(32);
    const spots = streetSpots(buildTownRoadNetwork());
    const areas = townArtGroups(spots, p => ({ x: p.x - 19, y: p.y - 14, width: 38, height: 30 }));
    expect(areas.length).toBeLessThan(spots.length);
    expect(areas.flatMap(a => a.items).map(p => p.id).sort()).toEqual(spots.map(p => p.id).sort());
    for (const { items, bounds: b } of areas) for (const p of items) {
      expect(b.x <= p.x - 17 && b.y <= p.y - 14 && b.x + b.width >= p.x + 17 && b.y + b.height >= p.y + 16 - 1e-9).toBe(true);
    }
  });

  it('protects nearby faces in speech mode while keeping the normal menu side preference', () => {
    const input = {
      stageW: 1180, stageH: 820, compact: false, preferredWidth: 264, preferredHeight: 82,
      targetRect: { x: 660, y: 290, width: 130, height: 240 },
      actorRect: { x: 510, y: 305, width: 108, height: 228 },
      avoidRects: [{ x: 940, y: 345, width: 94, height: 108 }],
    };
    expect(solvePanelLayout(input).placement).toBe('right');
    const safe = solvePanelLayout({ ...input, strictAvoidance: true });
    expect(['above', 'below']).toContain(safe.placement);
    expect(rectIntersectionArea(safe.rect, input.avoidRects[0])).toBe(0);
    expect(rectIntersectionArea(safe.rect, input.actorRect)).toBe(0);
    const blocked = [{ x: 0, y: 0, width: 1180, height: 820 }];
    expect(solvePanelLayout({ ...input, strictAvoidance: true, avoidRects: blocked }).placement).toBe('full');
  });

  it('keeps the plaza reply over its speaker while the following pet crosses the left edge', () => {
    const targetRect = { x: 539.9, y: 292.9, width: 141.2, height: 255.1 };
    const actorRect = { x: 704, y: 300.5, width: 127.6, height: 264.2 };
    const pet = { x: 449.8, y: 260.1, width: 118.4, height: 127.6 };
    const input = {
      stageW: 1180, stageH: 820, compact: false, preferredWidth: 264, preferredHeight: 82,
      minWidth: 264, minHeight: 82, strictAvoidance: true, previousPlacement: 'above' as const, targetRect, actorRect,
    };
    const centred = solvePanelLayout({ ...input, avoidRects: [{ ...pet, y: 330 }] });
    expect(centred.placement).toBe('above');
    expect(centred.rect.x).toBe(Math.round(targetRect.x + targetRect.width / 2 - input.preferredWidth / 2));
    expect(rectIntersectionArea(centred.rect, pet)).toBeGreaterThan(0);
    const reply = solvePanelLayout({ ...input, avoidRects: [pet] });
    expect(reply.placement).toBe('above');
    expect(reply.rect).toEqual({ ...centred.rect, x: Math.ceil(pet.x + pet.width) });
    expect(reply.rect.x).toBeLessThan(targetRect.x + targetRect.width / 2);
    expect(reply.occludedSides).toEqual([]);
    for (const area of [targetRect, actorRect, pet]) expect(rectIntersectionArea(reply.rect, area)).toBe(0);
    const closed = solvePanelLayout({ ...input, avoidRects: [pet, { x: 580, y: 110, width: 60, height: 600 }] });
    expect(closed.placement).toBe('full');
  });

  it('only greets by day, reserves lovely evening for fair weather and selects the person who sees the event', () => {
    expect(streetChoice('claire', { ...morning, seconds: 6 * 3600 - 1 })).toBeNull();
    expect(streetChoice('claire', morning)?.cue).toBe('morning');
    expect(streetChoice('claire', { ...morning, seconds: 12 * 3600 })?.cue).toBe('afternoon');
    expect(streetChoice('lily', { seconds: 18 * 3600, weather: 'rainy' })).toMatchObject({ cue: 'evening', variant: 0 });
    expect(streetChoice('claire', { ...morning, seconds: 22 * 3600 })).toBeNull();
    expect(streetChoice('ethan', morning)?.cue).toBe('morning');
    expect(streetChoice('ethan', { ...morning, bread: true })?.cue).toBe('bakery');
    expect(localSubject('ethan', true, false)).toBe('bakery');
    expect(localSubject('ethan', false, true)).toBeUndefined();
    expect(localSubject('lily', false, true)).toBe('flowers');
    expect(streetChoice('grace', { ...morning, flowers: true })?.cue).toBe('flowers');
    expect(streetChoice('lin', { ...morning, duck: true })?.cue).toBe('duck');
    expect(streetChoice('timmy', { ...morning, pet: true })?.cue).toBe('pet');
    expect(streetChoice('claire', { ...morning, farewell: true })?.cue).toBe('farewell');
    expect(facingToward({ x: 20, y: 20, facing: 'down' }, { x: 15, y: 53 })).toBe(true);
  });

  it('uses live bus phase and the *same* stop at every platform', () => {
    for (const s of TOWN_BUS_STOPS) {
      const v = { ...s.wait, phase: 'approach', nextStop: s.id, doorOpen: false } as BusVehicleState;
      expect(nearbyBus(s.wait, [v])).toBe('approach');
      expect(nearbyBus(s.wait, [{ ...v, phase: 'cruise' }])).toBeUndefined();
      expect(nearbyBus(s.wait, [{ ...v, phase: 'boarding', atStop: v.nextStop }])).toBeUndefined();
      const bus = nearbyBus(s.wait, [{ ...v, phase: 'boarding', doorOpen: true, atStop: v.nextStop }]);
      expect(streetChoice('owen', { ...morning, bus })).toMatchObject({ cue: 'bus', variant: 1 });
    }
  });

  it('keeps each of the twelve bilingual questions tied to its answer and appropriate speaker', () => {
    expect(Object.keys(STREET_DIALOGUE)).toHaveLength(12);
    const rotator = new SpeechVariantRotator(() => .1);
    for (const entry of Object.values(STREET_DIALOGUE)) {
      const pair = streetPair(rotator, entry.cue);
      expect(streetPair(rotator, entry.cue)).not.toBe(pair);
      for (const { first, reply } of entry.variants) {
        expect(first.speaker).not.toBe(reply.speaker);
        expect(first.id).toMatch(/^town74-e\d{2}-(npc|player)-[ab]$/);
        expect(first.zh && reply.zh).toBeTruthy();
      }
    }
    expect(STREET_DIALOGUE.route.variants.map(pair => pair.negative?.en)).toEqual(["No, it doesn't.", "No, you can't."]);
    expect(Object.values(STREET_OBJECTS).every(lines => lines.length === 2)).toBe(true);
  });

  it('shares passable ground, puddle memory and household offsets with the renderer', () => {
    const grid = buildTownNavGrid(), net = buildTownRoadNetwork();
    expect(isPixelPassable(grid, KITE_FIELD.x, KITE_FIELD.y)).toBe(true);
    expect(net.isOnVehicle(KITE_FIELD.x, KITE_FIELD.y)).toBe(false);
    expect(findPathDetailed(grid, TOWN_DEFAULT_SPAWN, KITE_FIELD).status).toBe('path');
    const fountain = townProps().byId('fountain')!;
    const spot = { x: fountain.x, y: fountain.y + 72 };
    expect(isPixelPassable(grid, spot.x, spot.y)).toBe(true);
    expect(findPathDetailed(grid, TOWN_DEFAULT_SPAWN, spot).status).toBe('path');
    const points = streetSpots(net);
    expect(points).toHaveLength(38);
    expect(points).toEqual(streetSpots(net));
    for (const p of points) {
      expect(net.isOnVehicle(p.x, p.y)).toBe(false);
      const resolved = resolveEntityGeometry(STREET_TRIGGER, streetTrigger(p.id, p, p.rx, p.ry));
      expect(resolved.anchors[0].point).toEqual({ x: p.x, y: p.y });
      expect(resolved.colliders[0].mode).toBe('trigger');
      expect(steppedOn(resolved.colliders[0], p)).toBe(true);
      expect(steppedOn(resolved.colliders[0], { x: p.x + p.rx + 1, y: p.y })).toBe(false);
      expect(streetSurface(p, 0, 0)).toBe('leaves');
      expect(streetSurface(p, 10, 0)).toBe(p.tier === 1 ? 'puddle' : 'leaves');
      expect(streetSurface(p, 80, 0)).toBe('puddle');
      expect(streetSurface(p, 80, 32)).toBe('snow');
    }
    expect(streetSeed(spot, 'day', 'p', 0)).toBe(streetSeed(spot, 'day', 'p', 599));
    expect(streetSeed(spot, 'day', 'p', 0)).not.toBe(streetSeed(spot, 'day', 'p', 600));
    const households = TOWN_BUILDINGS.flatMap(b => b.homes ?? []);
    expect(households.every(h => windowLit('day', 64890, h.unitId))).toBe(true);
    expect(households.every(h => !windowLit('day', 64799, h.unitId))).toBe(true);
    expect(new Set(households.map(h => windowLit('day', 64845, h.unitId))).size).toBe(2);
    expect(townGroundMarkup().markup).toContain('twg-drain');
  });

  it('reaches every inspectable prop from its own registered approach, separate from resident activity slots', () => {
    const registry = buildTownEntityRegistry(), grid = buildTownNavGrid(registry);
    const solids = registry.queryMapColliders('town');
    const choices = townProps().all.filter(p => TOWN_OBSERVATIONS[p.kind]);
    expect(choices.length).toBeGreaterThan(40);
    const blocked: string[] = [];
    for (const p of choices) {
      const id = 'town:prop_' + p.id;
      const inspection = TOWN_OBSERVATIONS[p.kind]!;
      const anchor = registry.getResolved(id)!.anchors.find(a => a.id === inspection.anchor);
      expect(anchor?.kind, id).toBe('approach');
      const choice = chooseNearestEntityStand(registry, 'town', {
        grid, from: TOWN_DEFAULT_SPAWN, kinds: ['approach'], instanceIds: [id],
        accept: name => name === inspection.anchor,
      });
      expect(choice?.stand, id).toMatchObject(anchor!.point);
      expect(isPixelPassable(grid, choice!.stand.x, choice!.stand.y), id).toBe(true);
      if (!canOccupy(choice!.stand, PLAYER_FOOTPRINT, solids)) {
        const { x, y } = choice!.stand;
        const obstacles = solids.filter(c => !canOccupy(choice!.stand, PLAYER_FOOTPRINT, [c]));
        blocked.push(id + ' @ ' + x + ',' + y + ' ← ' + obstacles.map(c => c.instanceId).join(', '));
      }
      const route = findPathDetailed(grid, TOWN_DEFAULT_SPAWN, choice!.stand);
      expect(route, id).toMatchObject({ status: 'path', dest: anchor!.point });
    }
    expect(blocked, '每个观察站位都能实际站下玩家').toEqual([]);
  });

  it('keeps apartment touch targets apart and uses projected depth, not a distance heuristic', () => {
    const plates = townProps().byKind('town.doorplate').filter(p => p.variant === 1).sort((a,b) => a.x-b.x);
    expect(plates).toHaveLength(7);
    for (let i = 1; i < plates.length; i++) {
      expect(plates[i].x - plates[i - 1].x).toBeGreaterThanOrEqual(townPropBounds(plates[i])!.width);
    }
    const facade = (theme: string) => townFacadeArt(TOWN_BUILDINGS.find(b => b.theme === theme)!);
    expect(facade('apartment').markup.match(/data-street-art="balcony"/g)).toHaveLength(14);
    expect(facade('bakery').markup).toContain('data-street-art="bread"');
    expect(facade('bakery').windows.some(w => w.word === 'bread')).toBe(true);
    for (const kind of ['bakery', 'market', 'greenhouse']) expect(facade(kind).markup).toContain('data-street-art="shelf"');
    expect(facade('greenhouse').markup).toContain('data-street-art="flower-pots"');
    expect(facade('greenhouse').markup).not.toContain('twf-door-header');
    expect(facade('market').markup).not.toContain('data-street-art="flower-pots"');
    expect(renderTownPropInner(townProps().byId('pond')!)).toContain('data-pond-fish');
    expect(facade('library').markup).toContain('data-street-art="book"');
    const crown = { x: 5, y: 75, sortY: 75, order: 0, bounds: { offsetX: -55, offsetY: -124, width: 110, height: 64 } };
    const actor = { ...crown, y: 38, sortY: 38, bounds: { offsetX: -15, offsetY: -98, width: 30, height: 104 } };
    expect(occludesProjection(crown, actor)).toBe(true);
    expect(occludesProjection(crown, { ...actor, sortY: 79 })).toBe(false);
    expect(occludesProjection(crown, { ...actor, x: 98 })).toBe(false);
  });
});

describe('显式动作和空闲语音隔离', () => {
  const scope = { own() {} } as unknown as SceneScope;
  it('keeps silent head gestures independent of playback and releases the speaker on interruption', () => {
    const part = () => ({ isConnected: true, style: {
      scale: '', translate: '', removeProperty(key: 'scale' | 'translate') { this[key] = ''; },
    } });
    const mouth = part(), head = part();
    const root = { isConnected: true, querySelectorAll: (selector: string) => selector === '.rig-mouth' ? [mouth] : [head] };
    const speech = new SpeakingGesture(() => root as unknown as SVGElement);
    const first = speech.begin('one', 'nod');
    speech.tick(220, true);
    expect(head.style.translate).not.toBe('');
    expect(mouth.style.scale).toBe('');
    first.started();
    speech.tick(60, true);
    expect(mouth.style.scale).not.toBe('');
    const second = speech.begin('two', 'smell');
    expect(head.style.translate + mouth.style.scale).toBe('');
    second.started();
    first.ended();
    speech.tick(60, true);
    expect(mouth.style.scale).not.toBe('');
    second.ended();
    expect(mouth.style.scale).toBe('');
    speech.tick(60, false);
    expect(head.style.translate).toBe('');
    speech.dispose();
  });

  it('starts and ends only the actual voice line and ignores a stale playback completion', () => {
    const playback: { started(): void; ended(): void; failed(): void }[] = [];
    const stop = vi.fn();
    const game = { voice: { speakOwned: (_line: string, options: { playback: typeof playback[number] }) => {
      playback.push(options.playback);
      return stop;
    } } } as unknown as Game;
    const queue = new SceneVoiceQueue(game, scope);
    const listener = { started: vi.fn(), ended: vi.fn() };
    queue.speakSequence(['Good morning!', 'Morning!'], 120, () => listener);
    expect(listener.started).not.toHaveBeenCalled();
    playback[0].started();
    expect(listener.started).toHaveBeenCalledOnce();
    queue.clearPending();
    expect(stop).toHaveBeenCalledOnce();
    playback[0].ended();
    playback[0].failed();
    expect(listener.ended).toHaveBeenCalledOnce();
    expect(playback).toHaveLength(1);
  });

  it('rechecks the respondent at the audio boundary and detaches only the active sequence on scene change', () => {
    const scene = new SceneScope();
    vi.useFakeTimers();
    try {
      const clips: { line: string; failed(): void; ended(): void; stop: ReturnType<typeof vi.fn> }[] = [];
      const game = { voice: { speakOwned: (line: string, options: { playback: { failed(): void; ended(): void } }) => {
        const stop = vi.fn();
        clips.push({ line, ...options.playback, stop });
        return stop;
      } } } as unknown as Game;
      const q = new SceneVoiceQueue(game, scene);
      const first = q.speakSequence(['Question', 'Reply'], 120, i => i === 1 ? false : undefined);
      vi.advanceTimersByTime(1000);
      expect(clips).toHaveLength(1);
      clips[0].ended();
      vi.advanceTimersByTime(120);
      expect(clips).toHaveLength(1);
      q.speakSequence(['Missing', 'Fallback']);
      first();
      expect(clips[1].stop).not.toHaveBeenCalled();
      clips[1].failed();
      vi.advanceTimersByTime(120);
      expect(clips.map(c => c.line)).toEqual(['Question', 'Missing', 'Fallback']);
      scene.dispose();
      expect(clips[2].stop).toHaveBeenCalledOnce();
      clips[2].ended();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      scene.dispose();
      vi.useRealTimers();
    }
  });

  it('cannot interrupt a prompt, does not steal replay, cancels only its own handle, and stays silent when disabled', () => {
    const stop = vi.fn(), ended = vi.fn();
    const voice = { isSpeaking: vi.fn(() => true), speakWhenIdle: vi.fn(() => stop) };
    const settings = { actionVoice: true, voice: true };
    const game = { voice, resolveVoiceSettings: () => settings, speakAction: vi.fn() } as unknown as Game;
    const queue = new SceneVoiceQueue(game, scope);
    const prompt = STREET_DIALOGUE.morning.variants[0].first;
    queue.speakNoun('Kite');
    expect(queue.speakWhenIdle(prompt, ended)).toBe(false);
    voice.isSpeaking.mockReturnValue(false);
    expect(queue.speakWhenIdle(prompt, ended)).toBe(true);
    expect(queue.last?.en).toBe('Kite');
    queue.speakNoun('Book');
    expect(stop).toHaveBeenCalledOnce();
    expect(ended).not.toHaveBeenCalled();
    settings.actionVoice = false;
    expect(queue.speakWhenIdle(prompt, ended)).toBe(true);
    expect(ended).toHaveBeenCalledOnce();
    expect(voice.speakWhenIdle).toHaveBeenCalledOnce();
  });

  it.each([['town', 'fountain'], ['supermarket', 'apple'], ['boutique', 'ribbon']] as const)(
    'emits only an exact active physical observation at %s', (map, object) => {
      const key = map + ':' + object + ':observe';
      const state = { status: 'active', stepIndex: 0, templateId: 'story' };
      const emit = vi.fn();
      const game = { content: { templates: new Map([['story', { steps: [{ type: 'interact', mapId: map, key }] }]]) },
        s: { quests: [state] }, emit, speakAction: vi.fn() } as unknown as Game;
      const queue = new SceneVoiceQueue(game, scope);
      observeObject(game, queue, object, vi.fn(), 'home');
      expect(emit).not.toHaveBeenCalled();
      observeObject(game, queue, object, vi.fn(), map);
      expect(emit).toHaveBeenCalledWith({ type: 'interact', key });
      state.stepIndex = 1;
      observeObject(game, queue, object, vi.fn(), map);
      expect(emit).toHaveBeenCalledOnce();
    });
});
