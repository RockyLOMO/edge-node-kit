import { isPixelPassable, type NavGrid, type Vec2 } from '../../../core/home/roomNav';
import { localDaySeconds } from '../../../core/scene/clock/worldClock';
import { KITE_FIELD, STREET_TRIGGER, steppedOn, streetDistance, streetSeed, streetSpots, streetSurface, streetTrigger, windowLit, type StreetSpot } from '../../../core/scene/town/townLife';
import type { ResolvedCollider } from '../../../core/scene/navigation/entityGeometry';
import { occupancySlotKey } from '../../../core/scene/navigation/spatialAnchors';
import { TOWN_BUILDINGS, TOWN_CENTER } from '../../../core/scene/town/townLayout';
import type { TownRoadNetwork } from '../../../core/scene/town/townRoadNetwork';
import type { TownPropDef, TownPropTable } from '../../../core/scene/town/townProps';
import { worldEnvironment } from '../../../core/scene/weather/worldEnvironment';
import { weatherKindOf } from '../../../core/scene/weather/weatherWords';
import type { FlowerTarget } from '../../../core/scene/ambient/pollinatorSim';
import type { StreetObject } from '../../../core/voice/streetDialogue.mjs';
import { POLLINATOR_LINES, pollinatorSpeechId } from '../../../core/voice/pollinator.mjs';
import type { Game } from '../../../game';
import { renderButterflyInnerSVG } from '../../../renderers/ambient/pollinatorArt';
import { streetArt } from '../../../renderers/town/townLifeArt';
import { townArtGroups } from '../../../renderers/town/townProps';
import { createKeyframeSampler } from '../../motion/workbenchMotion';
import type { SceneScope } from '../../scope';
import type { NpcView } from '../actor/npcProjection';
import { PollinatorLayer, type PollinatorSelection } from '../ambient/pollinatorLayer';
import { observeObject } from '../interaction/observeObject';
import type { SceneRenderer } from '../rendering/sceneRenderer';
import type { SceneRuntime } from '../sceneRuntime';
import type { SceneVoiceQueue } from '../voice/voiceQueue';

export interface StreetEffectsOptions {
  readonly game: Game;
  readonly scope: SceneScope;
  readonly runtime: SceneRuntime;
  readonly voice: SceneVoiceQueue;
  readonly props: TownPropTable;
  readonly roads: TownRoadNetwork;
  readonly grid: NavGrid;
  readonly player: () => Vec2;
  readonly actorNode: (id:string) => SVGElement|null;
  readonly grounded: () => boolean;
  readonly ground: SVGGElement;
  /** 顶部特效层（data-layer="fx"）：传入后蝴蝶/蜜蜂挂在这一层，避免被花坛/长椅等 y-sorted 美术盖住而看不见、点不着 */
  readonly fx?: SVGGElement;
  readonly lights: SVGGElement;
  readonly renderer: Pick<SceneRenderer, 'adoptStatic'>;
  readonly propNodes: ReadonlyMap<string, SVGGElement>;
  readonly buildings: ReadonlyMap<string, SVGGElement>;
  readonly subtitle: (en: string, zh: string, ms?: number) => void;
  readonly activate: (object: 'puddle' | 'kite', id: string, point: Vec2, canUse: () => boolean, perform: () => void) => void;
}

type Motion = {
  id: string; point: Vec2; elapsed: number; duration: number;
  sampler: ReturnType<typeof createKeyframeSampler>;
  draw: (phase: number) => void; clear: () => void;
  valid?: () => boolean;
};
const still = { x: 0, y: 0 };
const nowWeather = () => weatherKindOf(worldEnvironment.snapshot.effective);
const isDry = () => ['sunny', 'cloudy'].includes(nowWeather());
const isPollinatorDry = () => ['sunny', 'cloudy', 'unknown'].includes(nowWeather());
const canFly = () => {
  const { effective } = worldEnvironment.snapshot;
  return effective.intensity < 3 || !['rainy', 'snowy', 'sleet'].includes(weatherKindOf(effective));
};

function group(parent: SVGGElement, point: Vec2, markup: string, kind: string): SVGGElement {
  const node = document.createElementNS('http://www.w3.org/2000/svg', 'g');
  node.dataset.street = kind;
  node.setAttribute('transform', `translate(${point.x} ${point.y})`);
  node.setAttribute('pointer-events', 'none');
  node.innerHTML = markup;
  parent.append(node);
  return node;
}

/** The shared scene clock is the sole animation driver. No hidden queues, offscreen replay or new RAF. */
export class StreetEffects {
  private readonly motions = new Map<string, Motion>();
  private readonly cooldown = new Map<string, number>();
  private readonly gardeners = new Set<string>();
  private wateringToken = 0;
  private readonly spots: { point: StreetSpot; contact: ResolvedCollider; node: SVGGElement; surface: string; inside: boolean }[] = [];
  private readonly flock: SVGGElement;
  private readonly birds = { x: TOWN_CENTER.x + 20, y: TOWN_CENTER.y + 99 };
  private flockReady = true;
  private readonly kite: SVGGElement;
  private readonly windows: SVGGElement[];
  private readonly lawns: readonly TownPropDef[];
  private readonly laundry: { point: Vec2; node: SVGGElement }[] = [];
  private readonly pollinators: PollinatorLayer;
  private clock = 0;
  private nextSample = 0;
  private lightKey = '';
  private weatherKey = '';

  constructor(private readonly o: StreetEffectsOptions) {
    this.windows = Array.from(o.lights.querySelectorAll<SVGGElement>('.tw-win-unit[data-unit]'));
    this.lawns = o.props.byKind('town.grass_cluster');
    for (const b of TOWN_BUILDINGS) {
      const node = o.buildings.get(b.id)?.querySelector<SVGGElement>('[data-laundry]');
      if (node) this.laundry.push({ point: { x: b.doorX, y: b.doorY }, node });
    }
    this.flock = group(o.ground, this.birds, [-21, 0, 22].map((x, i) =>
      `<g transform="translate(${x} ${i === 1 ? 6 : -3})">${streetArt.pigeon}</g>`).join(''), 'pigeons');
    this.kite = group(o.ground, KITE_FIELD, streetArt.kite, 'kite');
    // Cover the full flight and the reel's touch area without changing local transforms.
    o.renderer.adoptStatic('town:fx:pigeons', this.flock, {
      bounds: { x: this.birds.x - 188, y: this.birds.y - 145, width: 772, height: 156 },
    });
    o.renderer.adoptStatic('town:fx:kite', this.kite, {
      bounds: { x: KITE_FIELD.x - 18, y: KITE_FIELD.y - 148, width: 98, height: 164 },
    });
    const usable = (p: Vec2) => isPixelPassable(o.grid, p.x, p.y) && !o.roads.isOnVehicle(p.x, p.y);
    const spots = streetSpots(o.roads).filter(usable);
    const targets = spots.map(p => streetTrigger(p.id, p, p.rx, p.ry));
    if (usable(KITE_FIELD)) targets.push(streetTrigger('kite', KITE_FIELD, 17, 15));
    const geometry = o.runtime.geometry;
    geometry.registerDefinition(STREET_TRIGGER);
    geometry.registerEntities(targets);
    if (geometry.registry.getResolved('town:kite')) this.target(this.kite, 'kite', 'kite', KITE_FIELD, canFly, () => {
      this.windKite();
      this.observe('kite');
    });
    const areas = townArtGroups(spots, p => ({ x: p.x - 19, y: p.y - 14, width: 38, height: 30 }));
    areas.forEach(({ bounds, items }, i) => {
      const area = group(o.ground, still, '', 'step-area');
      for (const point of items) {
        const contact = geometry.registry.getResolved('town:' + point.id)!.colliders[0];
        const node = group(area, point, `<g>${streetArt.leaves}</g>`, 'step');
        this.target(node, 'puddle', point.id, point, () => this.surface(point) === 'puddle', () => {
          if (!steppedOn(contact, o.player())) return;
          this.splash(point, 'puddle');
          this.observe('puddle');
        });
        this.spots.push({ point, contact, node, surface: '', inside: false });
      }
      o.renderer.adoptStatic('town:fx:steps:' + i, area, { bounds });
    });
    const townFlowers: FlowerTarget[] = [
      ...o.props.byKind('town.flowerbed.round').map((p) => ({ id: p.id, x: p.x, y: p.y - 4, rx: 24, ry: 9 })),
      ...o.props.byKind('town.flowerbed.long').map((p) => ({ id: p.id, x: p.x, y: p.y - 4, rx: 32, ry: 8 })),
      ...o.props.byKind('town.planter').map((p) => ({ id: p.id, x: p.x, y: p.y - 6, rx: 12, ry: 5 })),
    ];
    this.pollinators = new PollinatorLayer({
      parent: o.fx ?? o.ground,
      flowers: townFlowers,
      butterflies: 5,
      bees: 4,
      maxHopDistance: 460,
      seed: 43027,
      isVisible: (x, y) => this.visible({ x, y }),
      onSelect: (selection) => this.onPollinatorSelect(selection),
    });
    o.scope.own(() => {
      this.clear();
      this.pollinators.dispose();
    });
  }

  private target(node: SVGGElement, kind: 'kite' | 'puddle', id: string, point: Vec2, canUse: () => boolean, perform: () => void): void {
    const hit = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    hit.setAttribute('x', '-17'); hit.setAttribute('y', kind === 'kite' ? '-26' : '-14');
    hit.setAttribute('width', '34'); hit.setAttribute('height', '30');
    hit.setAttribute('fill', 'transparent'); hit.setAttribute('pointer-events', 'all');
    hit.setAttribute('role', 'button'); hit.setAttribute('tabindex', '0');
    hit.setAttribute('aria-label', kind === 'kite' ? 'Kite 风筝' : 'Puddle 水洼');
    hit.classList.add('is-interactive');
    const use = (e: Event) => {
      e.stopPropagation();
      if (this.o.grounded() && canUse()) this.o.activate(kind, id, point, canUse, perform);
    };
    hit.addEventListener('click', use);
    hit.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); use(e); } });
    node.append(hit);
  }

  private surface(point: StreetSpot) {
    const { puddle, snow } = worldEnvironment.snapshot.memory;
    return streetSurface(point, puddle, snow);
  }

  private observe(object: StreetObject): void {
    const { game, voice, subtitle } = this.o;
    observeObject(game, voice, object, subtitle, 'town');
  }

  /** 点选小镇蜜蜂 / 蝴蝶：播对应整句录音并显示双语字幕（点昆虫不走路，镜头拖拽仍正常） */
  private onPollinatorSelect(selection: PollinatorSelection): void {
    if (!this.o.grounded()) return;
    const { game, voice, subtitle } = this.o;
    const lines = POLLINATOR_LINES[selection.species];
    const line = voice.rotator.nextVariant(`pollinator:${selection.species}`, lines) ?? lines[0];
    if (!line) return;
    voice.clearPending();
    game.audio.click();
    game.speakActionSpeech(pollinatorSpeechId(line.id), { interrupt: true, replay: true });
    subtitle(line.en, line.zh, 3600);
  }

  private visible(p: Vec2): boolean {
    return this.o.runtime.isWorldPointOnScreen(p.x, 0, p.y);
  }

  private stop(id: string): void {
    const motion = this.motions.get(id);
    if (!motion) return;
    motion.clear();
    motion.sampler.dispose();
    this.motions.delete(id);
  }

  private clear(): void {
    for (const id of this.motions.keys()) this.stop(id);
  }

  private start(id: string, point: Vec2, duration: number, cooldown: number,
      draw: Motion['draw'], clear: Motion['clear'], explicit = false, valid?: () => boolean): boolean {
    if (!this.visible(point) || this.motions.has(id) || (this.cooldown.get(id) ?? 0) > this.clock) return false;
    if (this.motions.size >= 2) {
      if (!explicit) return false;
      this.stop(this.motions.keys().next().value!);
    }
    this.cooldown.set(id, this.clock + cooldown);
    const sampler = createKeyframeSampler(duration);
    this.motions.set(id, { id, point, elapsed: 0, duration, sampler, draw, clear, valid });
    draw(0);
    return true;
  }

  tick(dt: number, nowMs: number, motion: boolean, views: readonly NpcView[]): void {
    this.clock += dt;
    if (this.clock >= this.nextSample) {
      this.nextSample = this.clock + 200;
      this.sample(nowMs, views);
    }
    for (const item of this.motions.values()) {
      item.elapsed += dt;
      if (item.elapsed >= item.duration || !this.visible(item.point) || item.valid && !item.valid()) { this.stop(item.id); continue; }
      item.draw(motion ? item.sampler.sample(item.elapsed, true) : .45);
    }
    const { seconds } = localDaySeconds(nowMs);
    const day = seconds >= 6 * 3600 && seconds < 18 * 3600;
    const people: Vec2[] = [];
    if (this.o.grounded()) people.push({ x: this.o.player().x, y: this.o.player().y });
    for (const view of views) people.push({ x: view.x, y: view.y });
    this.pollinators.tick(dt, { active: day && isPollinatorDry(), motion, people });
    if (!this.o.grounded()) return;
    const feet = this.o.player();
    for (const spot of this.spots) {
      const inside = steppedOn(spot.contact, feet);
      if (inside && !spot.inside && spot.surface !== 'snow' && this.visible(spot.point)) {
        this.splash(spot.point, spot.surface === 'puddle' ? 'puddle' : 'leaves');
      }
      spot.inside = inside;
    }
  }

  private sample(nowMs: number, views: readonly NpcView[]): void {
    const { seconds, dayKey } = localDaySeconds(nowMs);
    const day = seconds >= 6 * 3600 && seconds < 18 * 3600;
    const light = dayKey + (day ? 'day' : seconds >= 64800 && seconds < 64891 ? Math.floor(seconds) : 'night');
    if (light !== this.lightKey) {
      this.lightKey = light;
      for (const window of this.windows) window.style.opacity = windowLit(dayKey, seconds, window.dataset.unit!) ? '1' : '0';
    }
    const weatherKey = [nowWeather(), canFly(), day].join('/');
    if (weatherKey !== this.weatherKey) {
      this.weatherKey = weatherKey;
      this.clear();
      this.kite.style.display = canFly() ? '' : 'none';
    }
    for (const spot of this.spots) {
      const current = this.surface(spot.point);
      if (spot.surface === current) continue;
      this.stop(spot.point.id);
      spot.surface = current;
      spot.node.setAttribute('data-surface', current);
      (spot.node.firstElementChild as SVGGElement).style.display = current === 'leaves' ? '' : 'none';
      (spot.node.lastElementChild as SVGRectElement).style.display = current === 'puddle' ? '' : 'none';
    }
    const player = this.o.player();
    const distance = streetDistance(player, this.birds);
    if (distance > 100 && this.clock >= (this.cooldown.get('pigeons') ?? 0)) this.flockReady = true;
    const birdsOut = day && isDry() && this.visible(this.birds) && (this.flockReady || this.motions.has('pigeons'));
    this.flock.style.display = birdsOut ? '' : 'none';
    if (!this.o.grounded()) return;
    if (birdsOut && this.flockReady && distance < 56) this.fly(views);
    if (!canFly()) return;
    for (const { point, node } of this.laundry) {
      if (streetDistance(point, player) > 142) continue;
      this.start('laundry', point, 1500, 10000, t => node.setAttribute('transform', `skewX(${Math.sin(t * Math.PI * 2) * 8})`),
        () => node.removeAttribute('transform'));
    }
    if (day || !isDry() || seconds >= 22 * 3600 || seconds < 18 * 3600 || this.motions.size >= 2) return;
    const lawn = this.lawns.filter(p => this.visible(p) && streetSeed(p, dayKey, p.id, seconds) % 3 !== 0
      && !views.some(v => streetDistance(p, v) < 45))
      .sort((a, b) => streetDistance(a, player) - streetDistance(b, player) || a.id.localeCompare(b.id))[0];
    if (lawn) this.temporary('fireflies', lawn, 'fireflies', 3200, 6000, false);
  }

  private fly(views: readonly NpcView[]): void {
    const parts = Array.from(this.flock.querySelectorAll<SVGGElement>('[data-flight]'), body =>
      ({ body, wing: body.querySelector<SVGPathElement>('[data-wing]')! }));
    const landing = [105, -105, 145, -145].find(dx => {
      const x = this.birds.x + dx, y = this.birds.y - 32;
      return !this.o.roads.isOnVehicle(x, y) && [-24, 0, 24].every(offset => isPixelPassable(this.o.grid, x + offset, y))
        && !views.some(view => streetDistance(view, { x, y }) < 52);
    });
    this.flockReady = !this.start('pigeons', this.birds, 1400, 20000, t => {
      parts.forEach(({ body, wing }, i) => {
        const q = Math.max(0, Math.min(1, (t - i * .09) / .82));
        const height = Math.sin(Math.PI * q) * (63 + i * 7);
        body.setAttribute('transform', `translate(${q * (landing ?? 540)} ${-32 * q - height}) scale(${(landing ?? 1) < 0 ? -1 : 1} 1)`);
        wing.setAttribute('transform', `rotate(${Math.sin(q * Math.PI * 8) * 43})`);
      });
    }, () => {
      this.flock.style.display = 'none';
      for (const { body, wing } of parts) { body.removeAttribute('transform'); wing.removeAttribute('transform'); }
    });
  }

  private windKite(): void {
    const sail = this.kite.querySelector<SVGGElement>('[data-sail]')!;
    const thread = this.kite.querySelector<SVGPathElement>('[data-thread]')!;
    const wind = (t: number) => {
      const dy = Math.sin(Math.PI * t) * 36;
      sail.setAttribute('transform', `translate(${36 + dy * .4} ${-82 - dy}) rotate(${dy * .38})`);
      thread.setAttribute('d', `M0-5Q22-33 ${36 + dy * .4} ${-82 - dy}`);
    };
    this.start('kite', KITE_FIELD, 1500, 1500, wind, () => wind(0), true);
  }

  private splash(spot: StreetSpot, kind: 'puddle' | 'leaves'): void {
    this.temporary(spot.id, spot, kind, 600, 1200, false);
  }

  private temporary(id: string, p: Vec2, art: keyof typeof streetArt, duration: number, cooldown: number, explicit: boolean): boolean {
    let node: SVGGElement;
    const parent = this.o.propNodes.get(id);
    const rest = art === 'fish' ? parent?.querySelector<SVGGElement>('[data-pond-fish]') : null;
    const local = parent ? still : p;
    return this.start(id, p, duration, cooldown, t => {
      if (!node) {
        node = group(parent ?? this.o.ground, local, streetArt[art], art);
        if (rest) rest.style.display = 'none';
      }
      const arc = Math.sin(t * Math.PI);
      const dy = art === 'fish' ? -12 * arc : art === 'puddle' ? 0 : art === 'fountain' ? -43 * t : -10 * arc;
      const dx = art === 'fish' ? t * 62 : art === 'butterfly' ? t * 25 : art === 'leaves' ? 15 * t : 0;
      const scale = art === 'puddle' ? .2 + t : 1;
      const angle = art === 'leaves' ? t * 130 : art === 'butterfly' ? 12 * Math.sin(t * Math.PI * 5) : 0;
      node.setAttribute('transform', `translate(${local.x + dx} ${local.y + dy}) rotate(${angle}) scale(${scale})`);
      node.style.opacity = String(Math.min(1, (1 - t) * 4));
    }, () => { node?.remove(); if (rest) rest.style.removeProperty('display'); }, explicit);
  }

  watering(id:string):boolean { return this.gardeners.has(id); }

  /** Physical contact and the room's ordinary motion budget jointly own this two-second action. */
  water(p:TownPropDef, id:string, canContinue:()=>boolean, explicit=false):boolean {
    const parent=this.o.propNodes.get(p.id);
    const stems=parent?.querySelector<SVGGElement>('[data-flower-stems]');
    const actor=this.o.actorNode(id);
    if (!stems || !actor || !parent || !isDry() || this.gardeners.has(id) || !canContinue()) return false;
    const {occupancy,sceneId}=this.o.runtime;
    const slot=occupancySlotKey({sceneId,kind:'station',id:sceneId+':prop_'+p.id},'garden_care');
    const token=--this.wateringToken;
    if (occupancy.statusOf(slot)!=='free' || !occupancy.occupy(slot,id,token,explicit?3:1)) return false;
    const duration=2000;
    const tilt=createKeyframeSampler(duration,[{phase:0,value:-9},{phase:.23,value:19},{phase:.72,value:19},{phase:1,value:-9}]);
    const bend=createKeyframeSampler(duration,[{phase:0,value:0},{phase:.28,value:0},{phase:.48,value:9},
      {phase:.71,value:5},{phase:.84,value:-6},{phase:.94,value:3},{phase:1,value:0}]);
    let stream:ReturnType<typeof bindWateringCan>|undefined, butterfly:SVGGElement|undefined;
    let boundCan:SVGGElement|undefined;
    const soil=Number(stems.dataset.soilY);
    const clear=()=>{
      stream?.clear();
      tilt.dispose();
      bend.dispose();
      butterfly?.remove();
      stems.removeAttribute('transform');
      occupancy.release(slot,token);
      this.gardeners.delete(id);
    };
    const started=this.start(p.id,p,duration,duration,t=>{
      // The actor layer commits the new pose at the end of this frame. No droplets before the can exists.
      // 到站转身在 perform 后才落定时（如 right → up），旧朝向 .dir-side-* 层会被 CSS 隐藏；水滴若仍画在旧层的
      // can 下会整段不可见，因此朝向层切换时清理旧水滴并重绑当前显示的 can。
      const liveCan=wateringCanOf(actor);
      if (boundCan!==liveCan) {
        stream?.clear();
        stream=undefined;
        boundCan=liveCan;
      }
      stream??=bindWateringCan(actor,stems);
      if (!stream) return;
      stream.draw(t,tilt.sample(t*duration,true));
      stems.setAttribute('transform',`rotate(${bend.sample(t*duration,true)} 0 ${soil})`);
      if (t>.31 && nowWeather()==='sunny') {
        butterfly??=group(parent,still,`<g transform="translate(0 -26)">${renderButterflyInnerSVG(4)}</g>`,'butterfly');
        const u=(t-.31)/.69;
        butterfly.setAttribute('transform',`translate(${(u*2-1)*Number(stems.dataset.flowerStems)} ${soil-13*Math.sin(Math.PI*u)})`);
      }
    },clear,explicit,()=>isDry() && canContinue() && occupancy.holderOf(slot)?.token===token);
    if (!started) { clear();return false; }
    this.gardeners.add(id);
    return true;
  }

  inspect(p: TownPropDef): boolean {
    switch (p.kind) {
      case 'town.fountain':
        this.temporary(p.id, p, 'fountain', 1000, 3000, true);
        this.observe('fountain');
        return true;
      case 'town.pond':
        if (this.temporary(p.id, p, 'fish', 1000, 3000, true)) this.observe('pond');
        return true;
      case 'town.planter':
      case 'town.flowerbed.long':
      case 'town.flowerbed.round': {
        if (nowWeather() === 'rainy' || nowWeather() === 'sleet') this.temporary(p.id, p, 'drops', 2000, 2000, true);
        this.observe('flowers');
        return true;
      }
      case 'town.mailbox':
      case 'town.mailbox_bank':
        this.temporary(p.id, p, 'mailbox', 900, 900, true);
        this.observe('mailbox');
        return true;
      default: return false;
    }
  }

  pointAlong(from: Vec2, to: Vec2): void {
    const angle = Math.atan2(to.y - from.y, to.x - from.x) * 180 / Math.PI;
    const marker = group(this.o.ground, from, streetArt.direction, 'direction');
    const length = Math.min(1, streetDistance(from, to) / 54);
    marker.setAttribute('transform', `translate(${from.x} ${from.y}) rotate(${angle}) scale(${length} 1)`);
    if (!this.start('direction', from, 2000, 2000, t => { marker.style.opacity = String(Math.min(1, (1 - t) * 4)); },
      () => marker.remove(), true)) marker.remove();
  }
}

/** Resolve both ends in the real palm's local space once, including body profile, facing and scale.
 * Camera motion is common to both matrices. Only the rigid spout rotates during the pour. */
function wateringCanOf(actor:SVGElement):SVGGElement|undefined {
  const facing=actor.dataset.facing;
  const dir=facing==='left'||facing==='right'?'side-'+facing:facing;
  return actor.querySelector<SVGGElement>(`.dir-${dir} [data-gesture-prop="watering_can"]`) ?? undefined;
}

function bindWateringCan(actor:SVGElement, stems:SVGGElement) {
  const can=wateringCanOf(actor);
  const pot=can?.querySelector<SVGGElement>('[data-can-tilt]');
  const outlet=pot?.querySelector<SVGEllipseElement>('[data-spout]');
  if (!can || !pot || !outlet) return;
  const grip=can.getCTM(), bed=stems.getCTM();
  if (!grip || !bed) return;
  const x=Number(outlet.getAttribute('cx')), y=Number(outlet.getAttribute('cy'));
  const local=new DOMPoint(x,y).matrixTransform(bed.inverse().multiply(grip));
  const extent=Number(stems.dataset.flowerStems);
  const target=new DOMPoint(Math.max(-extent,Math.min(extent,local.x)),Number(stems.dataset.soilY))
    .matrixTransform(grip.inverse().multiply(bed));
  const drops=group(can,still,'<path fill="none" stroke="#258FB9" stroke-width="6" stroke-dasharray="5 12" stroke-linecap="round"/><path fill="none" stroke="#C7FAFF" stroke-width="3" stroke-dasharray="5 12" stroke-linecap="round"/>','watering');
  return {
    draw(t:number,angle:number) {
      pot.setAttribute('transform',`rotate(${angle})`);
      drops.style.display=t>=.2 && t<.78?'':'none';
      if (t<.2 || t>=.78) return;
      const rad=angle*Math.PI/180;
      const sx=x*Math.cos(rad)-y*Math.sin(rad), sy=x*Math.sin(rad)+y*Math.cos(rad);
      const path=`M${sx} ${sy} Q${(sx+target.x)/2+14} ${Math.min(sy,target.y)-18} ${target.x} ${target.y}`;
      for (const drop of drops.children) drop.setAttribute('d',path);
      drops.setAttribute('stroke-dashoffset',String(-t*280));
    },
    clear(){drops.remove();pot.removeAttribute('transform');},
  };
}
