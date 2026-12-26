/** Street activities consume the same road, prop, timetable and weather facts as the simulation. */
import { hashSeed, Rng } from '../../rng';
import type { FacingDir } from '../../types';
import { findPathDetailed, isPathClear, type NavGrid, type Vec2 } from '../../home/roomNav';
import { STREET_DIALOGUE, type StreetCue, type StreetPair } from '../../voice/streetDialogue.mjs';
import type { SpeechVariantRotator } from '../voice/speechGroups.mjs';
import type { WeatherKind } from '../weather/weatherWords';
import type { GeometryDef, GeometryInstance, ResolvedCollider } from '../navigation/entityGeometry';
import { circleVsShape } from '../navigation/collision';
import type { BusRouteId, BusStopId, BusVehicleState } from '../bus_company/busContracts';
import { TOWN_BUILDINGS, TOWN_BUS_STOPS, TOWN_WORLD_H, TOWN_WORLD_W, TOWN_ZONES, buildingBaseY } from './townLayout';
import type { TownRoadNetwork } from './townRoadNetwork';

export const KITE_FIELD = TOWN_ZONES.find(zone => zone.id === 'east_future')!.focusAnchor!;
export const streetDistance = (a: Vec2, b: Vec2): number => Math.hypot(a.x - b.x, a.y - b.y);

export function facingToward(person: Vec2 & { facing: FacingDir }, other: Vec2): boolean {
  const dx = other.x - person.x, dy = other.y - person.y;
  return person.facing === (Math.abs(dx) > Math.abs(dy) ? dx > 0 ? 'right' : 'left' : dy > 0 ? 'down' : 'up');
}

type BusArrival = 'approach' | 'boarding';
export interface StreetBusQuestion {
  readonly stopId: BusStopId;
  readonly routeId: BusRouteId;
  readonly reachesPark: boolean;
  readonly inService: () => boolean;
}

/** E09 and E10 use the same physical approach, including the chosen line at a shared stop. */
export function arrivingBus(stop: typeof TOWN_BUS_STOPS[number], vehicles: readonly BusVehicleState[], routeId?: BusRouteId) {
  return vehicles.find(v => (!routeId || v.routeId === routeId) && v.phase === 'boarding' && v.doorOpen && v.atStop === stop.id)
    ?? vehicles.find(v => (!routeId || v.routeId === routeId) && v.phase === 'approach'
      && v.nextStop === stop.id && streetDistance(v, stop.wait) < 280);
}

export function nearbyBus(person: Vec2, vehicles: readonly BusVehicleState[]): BusArrival | undefined {
  const stop = TOWN_BUS_STOPS.find(s => streetDistance(person, s.wait) <= 110);
  if (!stop) return;
  const vehicle = arrivingBus(stop, vehicles);
  if (vehicle) return vehicle.phase === 'boarding' ? 'boarding' : 'approach';
}

/** A sign or resident can point only along the first legal segment of a complete walking route. */
export function walkingDirection(grid: NavGrid, from: Vec2, to: Vec2): Vec2 | 'here' | 'blocked' {
  const mask = grid.masks?.pedestrian;
  const route = findPathDetailed(grid, from, to, { mask });
  if (route.status !== 'path' && route.status !== 'reached' || streetDistance(route.dest, to) >= 3) return 'blocked';
  if (route.status === 'reached') return 'here';
  const first = route.path[0];
  return first && isPathClear(grid, from, [first], mask) ? first : 'blocked';
}

/** A real object must be visible before we even consider a speaker's preference. */
export interface StreetEncounter {
  readonly seconds: number;
  readonly weather: WeatherKind;
  readonly bus?: BusArrival;
  readonly farewell?: boolean;
  readonly pet?: boolean;
  readonly duck?: boolean;
  readonly flowers?: boolean;
  readonly bread?: boolean;
}
export interface StreetChoice {
  readonly cue: StreetCue;
  readonly variant?: 0 | 1;
  readonly relevant: boolean;
}

/** A worker can be asked about a real display, but will never interrupt work to call out. */
export function localSubject(id: string, bread: boolean, flowers: boolean): 'bakery' | 'flowers' | undefined {
  if (bread && id === 'ethan') return 'bakery';
  if (flowers && (id === 'lily' || id === 'grace')) return 'flowers';
}

export function streetChoice(id: string, event: StreetEncounter): StreetChoice | null {
  const hour = event.seconds / 3600;
  if (hour < 6 || hour >= 22) return null;
  if (event.farewell) return { cue: 'farewell', relevant: true };
  if (event.bus) return { cue: 'bus', variant: event.bus === 'boarding' ? 1 : 0, relevant: true };
  if (event.duck && (id === 'lin' || id === 'lucas')) return { cue: 'duck', relevant: true };
  const subject = localSubject(id, !!event.bread, !!event.flowers);
  if (subject) return { cue: subject, relevant: true };
  if (event.pet && (id === 'timmy' || id === 'brown' || id === 'lucas')) return { cue: 'pet', relevant: true };
  if (hour < 12) return { cue: 'morning', relevant: false };
  if (hour < 18) return { cue: 'afternoon', relevant: false };
  return { cue: 'evening', relevant: false, variant: event.weather === 'sunny' ? undefined : 0 };
}

export function streetPair(rotator: SpeechVariantRotator, cue: StreetCue, variant?: 0 | 1): StreetPair {
  const { variants, id } = STREET_DIALOGUE[cue];
  if (variant !== undefined) return variants[variant];
  const first = rotator.nextVariant('street:' + id, variants.map(pair => pair.first));
  return variants.find(pair => pair.first.id === first?.id)!;
}

export interface StreetSpot extends Vec2 {
  readonly id: string;
  readonly rx: number;
  readonly ry: number;
  readonly tier: 1 | 2;
}

/** One footprint for dry leaves, rainwater, the touch target and the player's step. */
export function streetSpots(net: TownRoadNetwork): StreetSpot[] {
  const rng = new Rng('town-puddles-50');
  const spots: StreetSpot[] = [];
  for (let tries = 0; tries < 420 && spots.length < 38; tries++) {
    const x = 140 + rng.next() * (TOWN_WORLD_W - 280), y = 140 + rng.next() * (TOWN_WORLD_H - 280);
    if (TOWN_BUILDINGS.some(b => x >= b.x - 24 && x <= b.x + b.width + 24 && y >= b.top - 10 && y <= buildingBaseY(b) + 74)) continue;
    if (net.isOnCrosswalk(x, y) || net.isOnVehicle(x, y)) continue;
    spots.push({ id: 'puddle_' + spots.length, x, y, rx: 18 + rng.next() * 18, ry: 7 + rng.next() * 6, tier: spots.length < 16 ? 1 : 2 });
  }
  return spots;
}

export function streetSurface(spot: StreetSpot, puddle: number, snow: number): 'snow' | 'puddle' | 'leaves' {
  if (snow > 5) return 'snow';
  return (spot.tier === 1 ? puddle > 5 : puddle >= 35) ? 'puddle' : 'leaves';
}

/** The same world trigger hosts the dry leaves and wet surface. Nothing obstructs navigation. */
export const STREET_TRIGGER: GeometryDef = {
  defId: 'town_street_trigger', assetId: 'town.street', origin: 'ground-anchor',
  colliders: [{ id: 'contact', mode: 'trigger', shape: { kind: 'circle', cx: 0, cy: 0, r: 1 }, group: 'ground', blocks: [] }],
  placement: [], depthOffset: 0, anchors: [{ id: 'approach', kind: 'approach', point: { x: 0, y: 0 } }],
  nonSolidReason: 'A surface mark or kite reel supports touch and foot contact without blocking a path.',
};

export function streetTrigger(id: string, p: Vec2, rx: number, ry: number): GeometryInstance {
  return {
    instanceId: 'town:' + id, defId: STREET_TRIGGER.defId, mapId: 'town',
    transform: { x: p.x, y: p.y, rotation: 0, scaleX: rx, scaleY: ry },
  };
}

export function steppedOn(contact: ResolvedCollider, feet: Vec2): boolean {
  const { minX, maxX, minY, maxY } = contact.aabb;
  return feet.x >= minX && feet.x <= maxX && feet.y >= minY && feet.y <= maxY
    && circleVsShape(feet, 0, contact.shape).overlapping;
}

export function streetSeed(point: Vec2, day: string, id: string, seconds: number): number {
  const zone = TOWN_ZONES.find(z => point.x >= z.minX && point.x <= z.maxX && point.y >= z.minY! && point.y <= z.maxY!);
  return hashSeed([day, zone?.id ?? '', id, Math.floor(seconds / 600)].join(':'));
}

/** All units share sunset but each household switches on once, at its own world second. */
export function windowLit(day: string, seconds: number, id: string): boolean {
  return seconds < 6 * 3600 || seconds >= 18 * 3600 + hashSeed(day + ':' + id) % 91;
}
