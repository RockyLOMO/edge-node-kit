import { isPathClear, type Vec2 } from '../../../core/home/roomNav';
import { facingDirFromDelta } from '../../../core/actor/petAi';
import type { FacingDir } from '../../../core/types';
import { hasBothHandsFree, physicalOfSave } from '../../../core/inventory/inventory';
import { outdoorWeather, residentOutdoors, type OutdoorWeather } from '../../../core/scene/actor/outdoorPresentation';
import type { NpcPlacement } from '../../../core/scene/actor/npcRuntime';
import { AmbientGreetings, newGreetingHistory, type GreetingCandidate } from '../../../core/scene/actor/ambientGreeting';
import type { BusVehicleState } from '../../../core/scene/bus_company/busContracts';
import { localDaySeconds, worldClock } from '../../../core/scene/clock/worldClock';
import { arrivingBus, facingToward, localSubject, nearbyBus, streetChoice, streetDistance, streetPair, walkingDirection,
  type StreetBusQuestion, type StreetChoice } from '../../../core/scene/town/townLife';
import { TOWN_BUS_STOPS } from '../../../core/scene/town/townLayout';
import { TOWN_ACTIVITY_ANCHORS, type TownPropDef, type TownShelterAnchor } from '../../../core/scene/town/townProps';
import { streetSeed } from '../../../core/scene/town/townLife';
import { weatherKindOf } from '../../../core/scene/weather/weatherWords';
import { worldEnvironment, type EnvironmentSnapshot } from '../../../core/scene/weather/worldEnvironment';
import { STREET_DIALOGUE, type StreetCue, type StreetLine, type StreetPair } from '../../../core/voice/streetDialogue.mjs';
import type { Game } from '../../../game';
import { hasOpenModal } from '../../feedback';
import { DialogueBar } from '../../interaction/dialogueBar';
import type { NpcView } from '../actor/npcProjection';
import { SpeakingGesture } from '../actor/speakingGesture';
import { worldNpcs } from '../actor/worldNpcs';
import type { ObjectMenuAction } from '../interaction/objectActionMenu';
import type { PanelProjection } from '../sceneRuntime';
import { StreetEffects, type StreetEffectsOptions } from './streetEffects';

export interface TownLifeOptions extends StreetEffectsOptions {
  readonly stage: HTMLElement;
  readonly breadDisplays: readonly Vec2[];
  readonly blocked: () => boolean;
  readonly walking: () => boolean;
  readonly pet: () => Vec2 | undefined;
  readonly duck: () => Vec2 | undefined;
  readonly vehicles: () => readonly BusVehicleState[];
  readonly viewOf: (id: string) => NpcView | undefined | null;
  readonly shelters:readonly TownShelterAnchor[];
  readonly projection: (actor: Vec2, other: Vec2) => PanelProjection;
}

type Session = { generation: number; elapsed: number; history: ReturnType<typeof newGreetingHistory> };
const sessions = new WeakMap<Game, Session>();
type Candidate = GreetingCandidate & { view: NpcView; choice: StreetChoice };
type Guidance = { turn: Vec2 } | { bus: StreetBusQuestion; board: Vec2 };
type Conversation = {
  id: string; cue: StreetCue; pair: StreetPair; start: number; until: number; replied: boolean;
  guidance?: Guidance; stop?: () => void;
};
const idleActivities = new Set(['walk', 'observe', 'rest', 'sit', 'greet', 'leave']);
const replyIcons = { wave: '👋', nod: '😊', look: '👀', smell: '😋', point: '👉' };
const park = TOWN_ACTIVITY_ANCHORS.find(a => a.id === 't_park_bench')!;

/** One optional aside per town, driven by SceneRuntime and released with the scene.
 * This path deliberately has no access to the ordinary talk command or quest provider. */
export class TownLifeController {
  private readonly session: Session;
  private readonly greetings: AmbientGreetings;
  private readonly bar: DialogueBar;
  private readonly flowers: TownPropDef[];
  private readonly shelters:readonly TownPropDef[];
  private readonly eaves:readonly TownShelterAnchor[];
  private readonly tended=new Map<string,number>();
  private weather?:OutdoorWeather;
  private daylight=false;
  private readonly farewells = new Set<string>();
  private current?: Conversation;
  private nextSample = 0;
  private gesture?: { id: string; until: number; pose: 'point' | 'wave'; facing?: FacingDir };
  private readonly effects: StreetEffects;
  private readonly speech: SpeakingGesture;
  private views: readonly NpcView[] = [];

  constructor(private readonly o: TownLifeOptions) {
    const { game, scope } = o;
    const older = sessions.get(game);
    this.session = older?.generation === game.sessionGeneration ? older
      : { generation: game.sessionGeneration, elapsed: 0, history: newGreetingHistory() };
    sessions.set(game, this.session);
    this.greetings = new AmbientGreetings(this.session.history, this.session.elapsed);
    this.flowers = [...o.props.byKind('town.flowerbed.round'), ...o.props.byKind('town.flowerbed.long')];
    this.shelters=o.props.byKind('town.bus_shelter');
    this.eaves=o.shelters.filter(s=>s.kind==='building_eave');
    this.effects = new StreetEffects(o);
    this.speech = new SpeakingGesture(o.actorNode);
    this.bar = new DialogueBar(scope);
    o.stage.append(this.bar.el);
    scope.listen(this.bar.el, 'pointerdown', e => e.stopPropagation());
    scope.listen(document, 'pointerdown', e => {
      if (!this.bar.el.contains(e.target as Node)) this.close();
    }, true);
    scope.listen(document, 'visibilitychange', () => { if (document.hidden) this.close(); });
    scope.own(() => { this.close(); this.speech.dispose(); this.bar.el.remove(); });
  }

  tick(dtMs: number, nowMs: number, views: readonly NpcView[], motion: boolean): void {
    if (document.hidden) return;
    this.views = views;
    this.speech.tick(dtMs, motion);
    const time = this.session.elapsed += Math.min(200, dtMs);
    this.effects.tick(dtMs, nowMs, motion, views);
    if (this.current) {
      const view = this.o.viewOf(this.current.id);
      if (!view || time >= this.current.until || this.o.blocked() || this.o.walking() || !this.position(view)
        || this.current.guidance && (view.walking || view.seated || !this.o.grounded() || hasOpenModal())) this.close();
    }
    if (time < this.nextSample) return;
    this.nextSample = time + 200;
    const player = this.o.player();
    const modalOrOffscreen = this.o.blocked() || hasOpenModal() || !this.visible(player) || this.inTraffic(player);
    const blocked = modalOrOffscreen || worldEnvironment.snapshot.effective.intensity >= 3;
    const eligible: Candidate[] = [];
    const { seconds,dayKey } = localDaySeconds(nowMs);
    const weather = weatherKindOf(worldEnvironment.snapshot.effective);
    for (const view of views) {
      if (view.kind !== 'resident') continue;
      if (view.activity==='garden_care' && this.daylight) this.tend(view,dayKey,seconds);
      const distance = streetDistance(view, player);
      if (distance > 112) { this.farewells.delete(view.id); continue; }
      const bus = nearbyBus(view, this.o.vehicles());
      const guidance = this.current?.id === view.id ? this.current.guidance : undefined;
      const canSpeak = guidance
        ? !modalOrOffscreen && this.canGuide(view, guidance, nowMs)
        : !blocked && this.available(view, nowMs, !!bus);
      if (this.current?.id === view.id && !canSpeak) this.close();
      const leaving = this.farewells.has(view.id) && view.walking && !facingToward(view, player);
      if (leaving && canSpeak && distance <= 76) {
        this.greetings.parting(view.id, time);
        this.farewells.delete(view.id);
      }
      const near = (p: Vec2 | undefined, range: number) => Boolean(p && streetDistance(view, p) < range && this.visible(p));
      const choice = streetChoice(view.id, {
        seconds, weather, farewell: leaving || this.current?.id === view.id && this.current.cue === 'farewell',
        bus, bread: this.o.breadDisplays.some(p => near(p, 180)),
        duck: near(this.o.duck(), 165), pet: near(this.o.pet(), 98),
        flowers: this.flowers.some(f => near(f, 125)),
      });
      if (choice) eligible.push({ view, choice, distance, relevant: choice.relevant, id: view.id,
        facingPlayer: facingToward(view, player), eligible: canSpeak, group: choice.cue });
    }
    const picked = this.greetings.choose(time, eligible, blocked || !!this.current, this.o.walking());
    if (!picked) return;
    const { cue, variant } = picked.choice;
    this.current = { id: picked.id, pair: streetPair(this.o.voice.rotator, cue, variant), cue,
      start: time, until: time + 7000, replied: false };
    if (this.display(picked.view)) this.greetings.spoken(time, picked);
    else this.close();
  }

  gestureFor(id: string): 'point' | 'wave' | undefined {
    const g = this.gesture;
    if (g?.id === id && this.session.elapsed < g.until) return g.pose;
  }

  gestureFacingFor(id: string): FacingDir | undefined {
    return this.gestureFor(id) === 'point' ? this.gesture?.facing : undefined;
  }

  conversed(id: string): void {
    this.close();
    this.farewells.add(id);
  }

  private inTraffic(p: Vec2): boolean {
    return this.o.roads.isOnVehicle(p.x, p.y) || this.o.roads.isOnCrosswalk(p.x, p.y);
  }

  private visible(p: Vec2): boolean {
    return this.o.runtime.isWorldPointOnScreen(p.x, 0, p.y);
  }

  private available(v: NpcView, nowMs: number, bus: boolean): boolean {
    if ((!idleActivities.has(v.activity) && !(bus && v.activity === 'wait')) || v.placement.kind === 'fade' || !this.visible(v)
        || worldNpcs.pauseReason(v.id) || this.inTraffic(v)) return false;
    const presence = worldNpcs.presence(v.id, nowMs);
    return !!presence?.placement && presence.placement.mapId === v.placement.mapId && !presence.lease
      && (!presence.transit || bus && presence.transit.state === 'waiting')
      && isPathClear(this.o.grid, this.o.player(), [v], undefined, 0);
  }

  private canGuide(v: NpcView, guidance?: Guidance, nowMs = worldClock.now()): boolean {
    const bus = guidance && 'bus' in guidance ? guidance.bus : undefined;
    const p = this.o.player();
    return v.kind === 'resident' && v.placement.kind === 'act' && !v.walking && !v.seated
      && this.o.grounded() && !this.o.walking() && this.visible(p) && !this.inTraffic(p)
      && streetDistance(v, p) <= 76 && this.available(v, nowMs, !!bus)
      && (!bus || bus.inService());
  }

  private position(view: NpcView): boolean {
    const p = this.o.player();
    if (streetDistance(view, p) > 112 || !this.visible(view) || !this.visible(p)) return false;
    const c = this.current;
    const speaking = c?.replied ? c.pair.reply : c?.pair.first;
    const projection = speaking?.speaker === 'player' ? this.o.projection(p, view) : this.o.projection(view, p);
    const avoidRects = [...(projection.avoidRects ?? [])];
    const pet = this.o.pet();
    if (pet && this.visible(pet)) {
      avoidRects.push(this.o.runtime.panelProjection({ worldX: pet.x, worldY: pet.y,
        targetW: 52, targetH: 56 }).targetRect);
    }
    for (const other of this.views) {
      if (other.id === view.id || other.placement.kind === 'fade' || !this.visible(other)) continue;
      avoidRects.push(this.o.runtime.panelProjection({ worldX: other.x, worldY: other.y - 55,
        targetW: 48, targetH: 50 }).targetRect);
    }
    return this.bar.positionAside({ ...projection, avoidRects });
  }

  private display(view: NpcView): boolean {
    const c = this.current!;
    const line = c.replied ? c.pair.reply : c.pair.first;
    const speak = () => {
      if (this.current !== c) return false;
      this.o.voice.cancelIdle();
      c.until = c.start + 7000;
      const motion = this.pose(c.replied ? 'player' : view.id, c.cue);
      return this.o.voice.speakWhenIdle(line, () => {
        motion.ended();
        c.until = Math.min(c.start + 7000, this.session.elapsed + 2500);
      }, motion.started);
    };
    return this.showLine(c, view, line, speak, c.replied ? undefined : () => {
      if (this.current !== c || c.replied) return;
      const live = this.o.viewOf(c.id);
      c.replied = true;
      if (!live || !this.display(live)) this.close();
    }) && speak();
  }

  private showLine(c: Conversation, view: NpcView, line: StreetLine, replay: () => void, reply?: () => void): boolean {
    this.bar.showAside({
      en: line.en, zh: line.zh, speaker: line.speaker === 'player' ? 'You · 你' : view.nameEn + ' · ' + view.nameZh,
      replay, close: () => this.close(),
      reply: reply && { icon: replyIcons[STREET_DIALOGUE[c.cue].action], run: reply,
        label: c.pair.reply.en + ' ' + c.pair.reply.zh },
    });
    this.bar.el.dataset.cue = c.cue;
    this.bar.el.dataset.speaker = line.speaker;
    this.bar.el.dataset.variant = line.id;
    this.bar.el.dataset.resident = view.id;
    return this.position(view);
  }

  private pose(id: string, cue: StreetCue, facing?: FacingDir) {
    const action = STREET_DIALOGUE[cue].action;
    this.gesture = undefined;
    if (action !== 'wave' && action !== 'point') return this.speech.begin(id, action);
    if (this.handsBusy(id)) return this.speech.begin(id, 'nod');
    this.gesture = { id, until: this.session.elapsed + 1200, pose: action, facing };
    return this.speech.begin(id);
  }

  private close(): void {
    this.gesture = undefined;
    this.speech.cancel();
    const c = this.current;
    if (!c) return;
    this.current = undefined;
    if (c.guidance) c.stop?.();
    else this.o.voice.cancelIdle();
    this.bar.hide(true);
  }

  /** Explicit exchanges can speak both lines. Never use the automatic greeting budget for them. */
  private exchange(cue: 'rain' | 'bakery' | 'flowers', speaker: string): void {
    this.close();
    const { game, voice, subtitle } = this.o;
    const pair = streetPair(voice.rotator, cue);
    const lines: StreetLine[] = [pair.first, pair.reply];
    const settings = game.resolveVoiceSettings();
    if (!settings.voice || !settings.actionVoice) {
      voice.clearPending();
      subtitle(lines.map(l => l.en).join('  '), lines.map(l => l.zh).join('  '), 4800);
      return;
    }
    voice.speakSequence(lines.map(l => l.en), 120, i => {
      const line = lines[i];
      subtitle(line.en, line.zh, 3300);
      const id = line.speaker === 'player' ? 'player' : speaker;
      return this.pose(id, cue);
    });
  }

  askAboutPark(bus: StreetBusQuestion): void {
    const board = this.o.props.byKind('town.bus_route_board').find(p => p.busStopId === bus.stopId);
    if (!board || !bus.inService()) return this.o.subtitle('No bus right now.', '现在没有这趟车。');
    this.ask({ bus, board });
  }

  private ask(guidance: Guidance, chosen?: string): void {
    this.close();
    const p = this.o.player();
    const candidates = this.views.filter(v => (!chosen || chosen === v.id) && this.canGuide(v, guidance));
    const view = candidates.sort((a, b) => Number(this.handsBusy(a.id)) - Number(this.handsBusy(b.id))
      || streetDistance(p, a) - streetDistance(p, b) || a.id.localeCompare(b.id))[0];
    if (!view) {
      // A sign gives information in its own right. No off-screen voice impersonates a resident.
      if ('turn' in guidance) {
        this.effects.pointAlong(p, guidance.turn);
        this.o.subtitle('Park', '去公园的方向');
      } else if (guidance.bus.reachesPark) this.o.subtitle('Park stop ✓', '这条线路到公园。');
      else this.o.subtitle('No park stop', '这条线路不到公园。');
      return;
    }
    const cue = 'bus' in guidance ? 'route' : 'directions';
    const pair = streetPair(this.o.voice.rotator, cue);
    const time = this.session.elapsed;
    const c: Conversation = { id: view.id, cue, guidance, start: time, replied: false, until: time + 7000,
      pair: 'bus' in guidance && !guidance.bus.reachesPark ? { ...pair, reply: pair.negative! } : pair };
    this.current = c;
    this.speakQuestion(c);
  }

  private speakQuestion(c: Conversation): void {
    const guidance = c.guidance;
    if (this.current !== c || !guidance) return;
    c.stop?.();
    const { voice, game } = this.o;
    const { voice: enabled, actionVoice } = game.resolveVoiceSettings();
    const audible = enabled && actionVoice;
    const lines = c.replied ? [c.pair.reply] : [c.pair.first, c.pair.reply];
    const show = (i: number): ReturnType<SpeakingGesture['begin']> | false => {
      if (this.current !== c) return false;
      const view = this.o.viewOf(c.id);
      const line = lines[i];
      c.replied = line.speaker === 'npc';
      c.until = this.session.elapsed + 7000;
      const hearReply = !c.replied && !audible ? () => {
        c.replied = true;
        this.speakQuestion(c);
      } : undefined;
      if (!view || !this.canGuide(view, guidance) || !this.showLine(c, view, line, () => this.speakQuestion(c), hearReply)) {
        this.close();
        return false;
      }
      if (!c.replied) return this.speech.begin('player', 'look');
      let target: Vec2;
      if ('turn' in guidance) {
        target = guidance.turn;
        this.effects.pointAlong(this.o.player(), target);
      } else {
        const stop = TOWN_BUS_STOPS.find(s => s.id === guidance.bus.stopId);
        const vehicle = stop && arrivingBus(stop, this.o.vehicles(), guidance.bus.routeId);
        target = vehicle && this.visible(vehicle) ? vehicle : guidance.board;
      }
      return this.pose(c.id, c.cue, facingDirFromDelta(target.x - view.x, target.y - view.y, view.facing));
    };
    if (audible) c.stop = voice.speakSequence(lines.map(l => l.en), 120, show);
    else {
      voice.clearPending();
      const motion = show(0);
      if (motion) motion.ended();
    }
  }

  /** Sample the shared weather once for the whole actor layer, including changes on the first frame back. */
  setWeather(snapshot:EnvironmentSnapshot,minute:number) {
    this.weather=outdoorWeather(snapshot,minute);
    this.daylight=minute>=6*60 && minute<18*60;
  }

  private cover(point:Vec2):object|undefined {
    return this.shelters.find(p=>Math.abs(p.x-point.x)<=64 && point.y>=p.y-72 && point.y<=p.y+6)
      ?? this.eaves.find(eave=>eave.spots.some(p=>Math.abs(p.x-point.x)<=18 && Math.abs(p.y-point.y)<=12));
  }

  outdoorFor(id:string,placement:NpcPlacement) {
    return residentOutdoors(id,placement,this.weather,this.weather==='rain' && !!this.cover(placement),
      this.effects.watering(id) && !worldNpcs.pauseReason(id));
  }

  watering(id:string):boolean { return this.effects.watering(id); }

  handsBusy(id:string):boolean {
    if (this.effects.watering(id)) return true;
    if (id==='player') return !hasBothHandsFree(physicalOfSave(this.o.game.s));
    return !!this.o.actorNode(id)?.querySelector('[data-handheld-id],[data-slot-item],[data-bag-id][data-hand]');
  }

  private tend(view:NpcView,day:string,seconds:number) {
    const {leg}=view.placement;
    if (view.walking || view.seated || leg.kind!=='act' || !leg.at.anchorId || !this.visible(view) ||
      worldNpcs.pauseReason(view.id) || view.placement.entryId==='lease') return;
    const anchor=TOWN_ACTIVITY_ANCHORS.find(a=>a.id===leg.at.anchorId);
    const bed=anchor?.owner && this.o.props.byId(anchor.owner);
    if (!bed || !bed.kind.startsWith('town.flowerbed.') || !this.visible(bed)) return;
    const stamp=streetSeed(bed,day,bed.id,seconds);
    if (this.tended.get(bed.id)===stamp || this.handsBusy(view.id)) return;
    if (this.effects.water(bed,view.id,()=>{
      const live=this.o.viewOf(view.id);
      return !!live && live.activity==='garden_care' && live.placement.leg.kind==='act' &&
        live.placement.leg.at.anchorId===leg.at.anchorId && this.visible(live) && !worldNpcs.pauseReason(view.id) &&
        live.placement.entryId!=='lease' && this.daylight;
    })) this.tended.set(bed.id,stamp);
  }

  private underShelter(view: NpcView): boolean {
    const player = this.o.player();
    const shelter=this.cover(view);
    return this.weather==='rain' && streetDistance(view, player)<=76 && !!shelter && this.cover(player)===shelter;
  }

  private localCue(view: NpcView): 'rain' | 'bakery' | 'flowers' | undefined {
    if (!this.o.grounded() || this.o.walking() || !this.visible(view)
      || streetDistance(view, this.o.player()) > 76 || !isPathClear(this.o.grid, this.o.player(), [view], undefined, 0)) return;
    if (this.underShelter(view)) return 'rain';
    return localSubject(view.id,
      this.o.breadDisplays.some(p => this.visible(p) && streetDistance(view, p) <= 180),
      this.flowers.some(p => this.visible(p) && streetDistance(view, p) <= 125));
  }

  contextActions(view: NpcView): ObjectMenuAction[] {
    const cue = this.localCue(view);
    const actions: ObjectMenuAction[] = [];
    if (this.canGuide(view)) actions.push({ id: 'ask_park', icon: '🗺️', en: "Where's the Park?", zh: '去公园怎么走？',
      onClick: () => this.pointToPark(view.id) });
    if (!cue) return actions;
    const [en, zh, icon] = {
      rain: ['Watch the Rain', '一起看雨', '🌦️'],
      bakery: ['Smell the Bread', '闻闻面包', '🥖'],
      flowers: ['Look at the Flowers', '一起看花', '🌷'],
    }[cue];
    actions.push({ id: 'watch_' + cue, en, zh, icon, onClick: () => {
      const live = this.o.viewOf(view.id);
      if (live && this.localCue(live) === cue) this.exchange(cue, live.id);
    } });
    return actions;
  }

  pointToPark(chosen?: string): void {
    const turn = walkingDirection(this.o.grid, this.o.player(), park);
    if (turn === 'here') return this.o.subtitle('We are here!', '我们已经到公园啦！');
    if (turn === 'blocked') return this.o.subtitle('No clear path right now.', '这里暂时走不通。');
    this.ask({ turn }, chosen);
  }

  inspect(prop: TownPropDef): boolean {
    if (prop.kind==='town.planter' || prop.kind.startsWith('town.flowerbed.')) {
      // 浇水持续 2s（水滴在 t≥0.2 即 0.4s 后才显形），存活判定绑定当前玩家与花坛的真实交互范围与可见性，
      // 不用点击瞬间脚点 ±1 容差——避免到达 perform 后 walker 残余微动在首帧取消、水滴从未显形。
      // 玩家真正走开离开花坛（>96 世界单位）、上公交离地、入夜、切出画面或双手被占时才取消。
      this.effects.water(prop,'player',()=>{
        const here={...this.o.player()};
        return this.daylight && this.o.grounded() && this.visible(here) &&
          streetDistance(here,prop)<96 && hasBothHandsFree(physicalOfSave(this.o.game.s));
      },true);
    }
    return this.effects.inspect(prop);
  }
}
