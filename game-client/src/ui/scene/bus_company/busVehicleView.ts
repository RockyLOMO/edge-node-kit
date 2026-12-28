import type { Game } from '../../../game';
import { humanPresetLook, resolveEffectiveNpcLook } from '../../../core/actor/humanLooks';
import type { CharacterEquippedBagsView } from '../../../renderers/inventory/bagArt';
import { worldClock } from '../../../core/scene/clock/worldClock';
import type { BusVehicleState } from '../../../core/scene/bus_company/busContracts';
import { BUS_CABIN_MAP } from '../../../core/scene/bus_company/busCabinMap';
import type { BusLightMode } from '../../../core/scene/bus_company/busLighting';
import { BUS_BODY, resolveBusViewPose, type BusViewPose } from '../../../core/scene/bus_company/busViewPose';
import type { TransitSeatProjection } from '../../../core/scene/transit/transitCabin';
import { BUS_ART, renderBusInner, steeringColumn } from '../../../renderers/bus_company/busArt';
import { renderPetSVG } from '../../../renderers/actor/pets';
import { motionOn } from '../../feedback';
import { createKeyframeSampler } from '../../motion/workbenchMotion';
import { HUMAN_ART, WORLD_ACTOR_SCALE, humanActorArtKey, humanActorInnerMarkup, type HumanActorArt } from '../actor/worldActorNode';
import { sharedSvgTemplateCache } from '../rendering/svgCache';

export function driverLook(game: Game): HumanActorArt | null {
  const driver = humanPresetLook(game.content, 'citizen_adult_man_2');
  return driver ? { look: driver.look, bodyProfile: driver.bodyProfile, seated: true, uniform: 'bus_driver', gesture: 'steer' } : null;
}

export function riderLook(game: Game, id: string): HumanActorArt | null {
  const rider = resolveEffectiveNpcLook(game.content, id, game.s, worldClock.now());
  return rider ? { ...rider, seated: true } : null;
}

const TURN_MS = 100;
const DOOR_MS = 180;
const WIPE_MS = 1100;

/** Local moving parts share the scene clock. A door or manifest change never replaces the body. */
export class BusVehicleView {
  private pose?: BusViewPose;
  private lights?: BusLightMode;
  private brake?: boolean;
  private open?: boolean;
  private driver?: string;
  private aboard = false;
  private lastHeading = NaN;
  private lastSpokes = NaN;
  private readonly turn = createKeyframeSampler(TURN_MS);
  private readonly slide = createKeyframeSampler(DOOR_MS);
  private readonly wipe = createKeyframeSampler(WIPE_MS, [{ phase: 0, value: 0 }, { phase: .5, value: 78 }, { phase: 1, value: 0 }]);
  private time = 0;
  private turnAge = TURN_MS;
  private doorAge = DOOR_MS;
  private oldGround = 0;
  private turnSignal = 0;
  private lastSignal = 0;
  private parts = new Map<string, SVGGElement>();
  private leaves: SVGGElement[] = [];
  private steps: SVGGElement[] = [];
  private spokes: SVGPathElement[] = [];
  private windows: SVGSVGElement[] = [];
  private indicators: SVGCircleElement[] = [];
  private wiper: SVGGElement | null = null;
  private lastWipe = 0;
  private dirty = true;

  constructor(private readonly game: Game, private readonly art: SVGGElement, private readonly hit: SVGPolygonElement,
    private readonly scopeRefs: (svg: string) => string, private readonly player: string,
    private readonly readEquippedBags: () => CharacterEquippedBagsView, private readonly rebuild: () => void) {}

  invalidate(): void { this.dirty = true; }

  private mount(v: BusVehicleState, p: BusViewPose, lights: BusLightMode, animated: boolean): void {
    const old = this.pose;
    this.pose = p;
    this.art.innerHTML = this.scopeRefs(renderBusInner({
      busId: v.id, color: v.color, routeId: v.routeId, pose: p, doorOpen: v.doorOpen, braking: v.braking, lights,
    }));
    this.hit.setAttribute('points', p.polygon);
    this.art.removeAttribute('transform');
    this.rebuild();
    this.parts.clear();
    this.art.querySelectorAll<SVGGElement>('[data-bus-part]').forEach(el => this.parts.set(el.dataset.busPart!, el));
    this.leaves = [...this.art.querySelectorAll<SVGGElement>('[data-bus-leaf]')];
    this.steps = [...this.art.querySelectorAll<SVGGElement>('[data-bus-part="steps"]')];
    this.spokes = [...this.art.querySelectorAll<SVGPathElement>('[data-spoke]')];
    this.windows = [...this.art.querySelectorAll<SVGSVGElement>('[data-window]')];
    // A window is a crop in the town actor frame. Do not fit a shrunken whole person inside the pane.
    this.windows.forEach(slot => {
      slot.dataset.facing = p.facing;
      const width = Number(slot.getAttribute('width')) / WORLD_ACTOR_SCALE;
      const height = Number(slot.getAttribute('height')) / WORLD_ACTOR_SCALE;
      const centerY = slot.dataset.window === 'driver' ? 120 : 145;
      slot.setAttribute('viewBox', [HUMAN_ART.footX - width / 2, centerY - height / 2, width, height].join(' '));
    });
    this.indicators = [...this.art.querySelectorAll<SVGCircleElement>('[data-indicator]')];
    this.wiper = this.art.querySelector<SVGGElement>('[data-wiper]');
    this.lastSpokes = NaN;
    this.lastSignal = this.lastWipe = 0;
    this.open = v.doorOpen;
    this.lights = lights;
    this.brake = v.braking;
    this.doorAge = DOOR_MS;
    this.turnAge = TURN_MS;
    if (animated && old && Math.abs(((p.degrees - old.degrees + 540) % 360) - 180) === 45 && v.speed > 0) {
      this.turnAge = 0;
      this.oldGround = old.ground;
    }
    this.dirty = true;
  }

  private occupants(v: BusVehicleState, seats: TransitSeatProjection): void {
    const { game, player } = this;
    const parked = v.phase === 'parked' || v.phase === 'ready';
    const standing = this.aboard && !seats.places.includes(player);
    const used = new Set<string>();
    this.windows.forEach(slot => {
      const wheel = slot.dataset.window === 'driver';
      const i = Number(slot.dataset.window);
      const rider = wheel ? parked ? null : v.driver === 'player' ? player : 'crew'
        : seats.places[i + BUS_CABIN_MAP.seats.length / 2] ?? seats.places[i] ?? null;
      const id = !wheel && !rider && standing && !used.has(player) ? player : rider;
      if (!id) {
        slot.replaceChildren();
        delete slot.dataset.occupant;
        return;
      }
      used.add(id);
      const art: HumanActorArt | null = id === player ? {
        look: game.s.profile, seated: true, equippedBags: this.readEquippedBags(),
        uniform: wheel ? 'bus_driver' : undefined, gesture: wheel ? 'steer' : undefined,
      } : wheel ? driverLook(game) : riderLook(game, id);
      if (!art) {
        slot.replaceChildren();
        delete slot.dataset.occupant;
        return;
      }
      slot.dataset.occupant = id;
      const seat: HumanActorArt = { ...art, seatedFacing: this.pose!.facing };
      const body = sharedSvgTemplateCache.getOrCreate('actor:' + humanActorArtKey(seat), () => humanActorInnerMarkup(game.content, seat));
      const pet = game.s.pet;
      const def = id === player ? game.content.petDef(pet.kind) : null;
      const petArt = def ? sharedSvgTemplateCache.getOrCreate('transit:pet:' + [pet.kind, pet.accessory, pet.color].join('|'),
        () => renderPetSVG(pet.kind, def, { accessory: pet.accessory, color: pet.color })) : '';
      let lap = '';
      if (petArt) {
        // The visible portion of a seat narrows on turns. Keep both ears and paws within the pane.
        const crop = slot.viewBox.baseVal;
        const size = Math.min(84, crop.width - 8, crop.height * .4);
        const x = crop.x + (crop.width - size) * (this.pose?.side === 'left' ? .25 : .75);
        const y = crop.y + crop.height - size - 2;
        lap = `<svg data-window-pet="" x="${x}" y="${y}" width="${size}" height="${size}" viewBox="0 0 96 96">${petArt}</svg>`;
      }
      slot.innerHTML = body + lap;
      if (wheel) {
        // Use the existing hand rig's actual hub. No layout read or second wheel.
        const hub = slot.querySelector('[data-gesture-prop="steering_wheel"] > ellipse');
        if (hub) hub.insertAdjacentHTML('beforebegin', steeringColumn(Number(hub.getAttribute('cx')),
          Number(hub.getAttribute('cy')), !!this.pose?.side));
      }
    });
    this.dirty = false;
  }

  update(v: BusVehicleState, seats: TransitSeatProjection, lights: BusLightMode, dtMs: number,
    onScreen: boolean, rain: boolean, aboard: boolean): BusViewPose {
    const pose = resolveBusViewPose(v.heading, this.pose, v.speed > 0);
    const animated = onScreen && motionOn();
    const advance = Math.min(dtMs, 250);
    this.time += advance;
    if (this.pose !== pose) this.mount(v, pose, lights, animated);
    const driver = v.phase === 'parked' || v.phase === 'ready' ? '' : v.driver;
    if (driver !== this.driver || aboard !== this.aboard) {
      this.driver = driver;
      this.aboard = aboard;
      this.dirty = true;
    }
    if (this.dirty) this.occupants(v, seats);
    if (this.lights !== lights) {
      this.lights = lights;
      this.parts.get('headlights')?.setAttribute('opacity', String(BUS_ART.headOpacity[lights]));
      this.parts.get('taillights')?.setAttribute('opacity', String(BUS_ART.tailOpacity[lights]));
    }
    if (this.brake !== v.braking) {
      this.brake = v.braking;
      this.parts.get('brakelights')?.setAttribute('opacity', v.braking ? '1' : '0');
    }
    if (this.open !== v.doorOpen) {
      this.open = v.doorOpen;
      this.doorAge = 0;
      this.parts.get('doorlight')?.setAttribute('opacity', v.doorOpen && !pose.door.far ? '1' : '0');
    }
    if (this.doorAge < DOOR_MS) {
      this.doorAge = animated ? this.doorAge + advance : DOOR_MS;
      const phase = this.slide.sample(this.doorAge, animated);
      const fraction = v.doorOpen ? phase : 1 - phase;
      this.leaves.forEach(leaf => leaf.setAttribute('transform', 'translate(' + Number(leaf.dataset.busLeaf) * fraction + ' 0)'));
      this.steps.forEach(step => step.setAttribute('opacity', String(fraction)));
    }
    if (this.turnAge < TURN_MS) {
      this.turnAge = animated && v.speed > 0 ? this.turnAge + advance : TURN_MS;
      const phase = this.turn.sample(this.turnAge, animated);
      this.art.setAttribute('transform', 'translate(0 ' + ((this.oldGround - pose.ground) * (1 - phase)) + ')');
    }
    if (animated && v.speed > 0 && pose.side) {
      const angle = Math.round(v.s / BUS_BODY.tire * 180 / Math.PI / 8) * (pose.side === 'left' ? -8 : 8) % 360;
      if (angle !== this.lastSpokes) {
        this.lastSpokes = angle;
        this.spokes.forEach(part => part.setAttribute('transform', 'rotate(' + angle + ')'));
      }
    }
    if (this.wiper && animated && rain) {
      const angle = Math.round(this.wipe.sample(this.time % WIPE_MS, true));
      if (angle !== this.lastWipe) {
        this.wiper.firstElementChild?.setAttribute('transform', 'rotate(' + -angle + ')');
        this.lastWipe = angle;
      }
    } else if (this.wiper && this.lastWipe !== 0) {
      this.wiper.firstElementChild?.removeAttribute('transform');
      this.lastWipe = 0;
    }
    if (this.lastHeading !== v.heading || v.speed === 0) {
      const delta = v.heading - this.lastHeading;
      this.turnSignal = v.speed > 0 && Number.isFinite(delta) ? Math.sign(Math.sin(delta)) : 0;
      this.lastHeading = v.heading;
    } else this.turnSignal = 0;
    const signal = animated && this.time % 800 < 400 ? this.turnSignal : 0;
    if (signal !== this.lastSignal) {
      this.indicators.forEach(el => el.setAttribute('opacity', Number(el.dataset.indicator) === signal ? '1' : '0'));
      this.lastSignal = signal;
    }
    return pose;
  }

  dispose(): void {
    this.turn.dispose();
    this.slide.dispose();
    this.wipe.dispose();
  }
}
