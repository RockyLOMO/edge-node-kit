import type { Vec2 } from '../../home/roomNav';
import type { AutoDoorState } from '../interaction/autoDoor';
import type { ActorFootprint } from '../navigation/collision';
import { DynamicDoorController, type DynamicDoorActor, type DynamicDoorConfig } from '../interaction/dynamicDoors';
import type { EntityGeometryRegistry } from '../entityRegistry';
import { MARKET_CART_FORWARD_REACH, MARKET_GATE_OPENINGS, MARKET_RESTROOM_STALLS } from './marketLayout';

const MARKET_DOORS_MAP_ID = 'supermarket';

// These doors connect two walkable areas inside a single room. The paired
// entrance has already checked permission and left pets and carts outside.
const stallDoors = new Map(MARKET_RESTROOM_STALLS.map(({ opening }) => [opening.id, opening]));

export const MARKET_AUTO_DOOR_IDS = [
  'gate_warehouse',
  'gate_restroom_men',
  'gate_restroom_women',
  'gate_staff_link',
  'gate_staff_entry',
  'gate_one_way_entry',
  'gate_checkout_exit',
] as const;
export type MarketAutoDoorId = typeof MARKET_AUTO_DOOR_IDS[number];

export interface MarketDoorActor {
  readonly id: string;
  readonly position: Vec2;
  readonly path: readonly Vec2[];
  readonly speed: number;
  readonly radius: number;
  readonly tail?: Vec2;
  /** 车前缘沿行进方向的前伸距离（世界单位）；推车时由前端传入，空手省略 */
  readonly forwardReach?: number;
  /** The host grants this only inside an authorised restroom. */
  readonly canUseStalls?: boolean;
  readonly allowed: (gateId: MarketAutoDoorId, direction: -1 | 1) => boolean;
}

/** 布局与开门共用；保留从此模块转出的旧入口，消费者不用改 import */
export { MARKET_CART_FORWARD_REACH };

const LEAVING_POSITIVE_DOORS = new Set<string>(['gate_warehouse', 'gate_restroom_men', 'gate_restroom_women', 'gate_checkout_exit']);

function doorConfigOf(id: string): DynamicDoorConfig {
  const opening = MARKET_GATE_OPENINGS[id as keyof typeof MARKET_GATE_OPENINGS];
  const slant = 'slant' in opening ? (opening as { readonly slant?: number }).slant : undefined;
  const isBarrier = id === 'gate_one_way_entry' || id === 'gate_checkout_exit' || id === 'gate_staff_entry';
  return {
    id,
    mapId: MARKET_DOORS_MAP_ID,
    axis: opening.axis,
    linePos: opening.linePos,
    spanMin: opening.spanMin,
    spanMax: opening.spanMax,
    slant,
    thickness: isBarrier ? 12 : 10,
    mode: 'queued',
    leavingDirection: LEAVING_POSITIVE_DOORS.has(id) ? 1 : undefined,
    blocks: ['player', 'npc', 'pet'],
    waitGap: 32,
  };
}

/** Scene-local adapter over the shared DynamicDoorController. */
export class MarketDoors {
  private readonly controller: DynamicDoorController;

  constructor(registry?: EntityGeometryRegistry | null, extraIds: readonly string[] = []) {
    const allIds = [...MARKET_AUTO_DOOR_IDS, ...extraIds.filter((id) => !MARKET_AUTO_DOOR_IDS.includes(id as MarketAutoDoorId))];
    const stalls: DynamicDoorConfig[] = [...stallDoors.values()].map(opening => ({
      ...opening, mapId: MARKET_DOORS_MAP_ID, thickness: 10, mode: 'shared',
      autoDoor: { sensor: 44, openMs: 240, holdMs: 0, closeMs: 240 },
    }));
    this.controller = new DynamicDoorController([...allIds.map(doorConfigOf), ...stalls], registry);
  }

  bindRegistry(registry: EntityGeometryRegistry | null): void {
    this.controller.bindRegistry(registry);
  }

  dispose(): void {
    this.controller.dispose();
  }

  openness(id: string): number {
    return this.controller.openness(id);
  }

  snapshot(id: MarketAutoDoorId): AutoDoorState | undefined {
    return this.controller.snapshot(id);
  }

  tick(dtMs: number, actors: readonly MarketDoorActor[]): void {
    const adapted: DynamicDoorActor[] = actors.map((actor) => ({
      id: actor.id,
      position: actor.position,
      path: actor.path,
      speed: actor.speed,
      radius: actor.radius,
      tail: actor.tail,
      forwardReach: actor.forwardReach,
      allowed: (doorId, direction) => stallDoors.has(doorId)
        ? actor.canUseStalls === true
        : actor.allowed(doorId as MarketAutoDoorId, direction),
    }));
    this.controller.tick(dtMs, adapted);
  }

  waits(actorId: string, position: Vec2, path: readonly Vec2[], radius: number): boolean {
    return this.controller.waits(actorId, position, path, radius);
  }

  blocks(actorId: string, from: Vec2, to: Vec2, radius: number): boolean {
    return this.controller.blocks(actorId, from, to, radius);
  }

  evictOverlappingActor(pos: Vec2, footprint: ActorFootprint): Vec2 | null {
    return this.controller.evictOverlappingActor(pos, footprint);
  }
}
