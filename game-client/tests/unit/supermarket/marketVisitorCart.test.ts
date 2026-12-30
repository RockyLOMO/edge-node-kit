import { afterEach, expect, it, vi } from 'vitest';
import { NPC_FOOTPRINT, PUSHING_NPC_FOOTPRINT, PUSHING_RADIUS, pushedBodyPoint } from '../../../src/core/scene/movement/actorFootprints';
import { buildMarketEntityNav, buildMarketEntityRegistry } from '../../../src/core/scene/supermarket/marketCatalog';
import { AUTO_DOOR_DEFAULTS } from '../../../src/core/scene/interaction/autoDoor';
import { isSegmentClear } from '../../../src/core/scene/navigation/collision';
import { MarketDoors } from '../../../src/core/scene/supermarket/marketDoors';
import { MARKET_DIVIDER_WALLS, MARKET_GATE_OPENINGS, MARKET_NPC_STANDS, MARKET_STAFF_TROLLEY_PROBE } from '../../../src/core/scene/supermarket/marketLayout';
import { npcActorId, type NpcPlacement } from '../../../src/core/scene/actor/npcRuntime';
import { OccupancyManager } from '../../../src/core/scene/navigation/spatialAnchors';
import { startShoppers, walkShopperUntil } from './marketShopperFixture';
import { SceneNpcLayer, actorPoseSnapshot } from '../../../src/ui/scene/actor/npcProjection';
import { SceneRenderer } from '../../../src/ui/scene/rendering/sceneRenderer';
import { registerVenueNpcCollision, unregisterVenueNpcCollision, worldNpcs } from '../../../src/ui/scene/actor/worldNpcs';
import { FakeSvgEl, makeEntityNode, makeWorldSvg, parseFakeSvg } from '../../fakeSvg';
import { loadContent } from '../../helpers';

const date = '2026-12-21';
const now = Date.parse(date + 'T02:07:00Z');
const mapId = 'supermarket';
const visitor = 'lin';
const neighbour = 'rue';
const shelf = { mapId, anchorId: 'm_produce', x: 600, y: 321, facing: 'right' } as const;
const rack = { mapId, anchorId: 'm_cart_rack', x: 244, y: 372, facing: 'right' } as const;

function placing(id: string, at: typeof rack | typeof shelf): NpcPlacement {
  return {
    ...at, kind: 'act', activity: 'browse', alpha: 1, legIndex: 0, entryId: id,
    leg: { kind: 'act', activity: 'browse', mapId, at, facing: at.facing, start: 0, end: 40, entryId: id },
  };
}

class ActorSvg extends FakeSvgEl {
  append(...nodes: FakeSvgEl[]) {
    for (const node of nodes) this.appendChild(node);
  }

  set innerHTML(markup: string) {
    for (const child of [...this.children]) child.remove();
    for (const child of [...parseFakeSvg(markup, 'g').children]) this.appendChild(child);
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('访客自己的购物车在行走和浏览时随同一节点绘制，还车或退场后不留车', () => {
  const holding = new Set<string>();
  let hailing = false;
  const positions = new Map<string, NpcPlacement>([
    [visitor, placing(visitor, rack)],
    [neighbour, placing(neighbour, rack)],
    ['sam', placing('sam', shelf)],
  ]);
  vi.stubGlobal('document', { createElementNS: (_ns: string, tag: string) => new ActorSvg(tag) });
  vi.spyOn(worldNpcs, 'tick').mockImplementation(() => {});
  vi.spyOn(worldNpcs, 'setSeatTakenProvider').mockImplementation(() => {});
  vi.spyOn(worldNpcs, 'placement').mockImplementation(id => positions.get(id) ?? null);
  vi.spyOn(worldNpcs, 'marketVisitorHasCart').mockImplementation(id => holding.has(id));
  vi.spyOn(worldNpcs, 'marketTrolleyHeldBy').mockImplementation(id => id === 'sam');
  vi.spyOn(worldNpcs, 'pauseReason').mockImplementation(id => id === visitor && hailing ? 'hail' : null);

  const renderer = new SceneRenderer({ svg: makeWorldSvg() as unknown as SVGSVGElement });
  const player = makeEntityNode('player');
  renderer.addActor(actorPoseSnapshot({ id: 'player', x: 85, y: 385, facing: 'right', walking: false }), {
    assetId: 'player', subparts: player,
  });
  const layer = new SceneNpcLayer({ renderer, mapId, content: loadContent(), playerPos: () => ({ x: 85, y: 385 }), onTap: () => {} });
  let time = now;
  const paint = () => {
    layer.sync(time, 16);
    time += 16;
    renderer.flush();
  };
  const node = (id: string) => renderer.getNode(id) as unknown as FakeSvgEl | null;
  try {
    paint();
    const shopper = node(visitor)!;
    const waiting = node(neighbour)!;
    expect(shopper.querySelector('[data-shopping-cart]')).toBeNull();
    expect(waiting.querySelector('[data-shopping-cart]')).toBeNull();
    expect(node('sam')?.querySelector('.prop-trolley')).toBeTruthy();

    holding.add(visitor);
    positions.set(visitor, {
      ...placing(visitor, rack), kind: 'walk', x: 334, activity: undefined,
      leg: { kind: 'walk', mapId, from: rack, to: shelf, pts: [rack, shelf], speed: 92, start: 0, end: 10, entryId: visitor },
    });
    paint();
    expect(node(visitor)).toBe(shopper);
    expect(shopper.classList.contains('is-walking')).toBe(true);
    const front = shopper.querySelector('.dir-down')!;
    expect(front.querySelector('[data-shopping-cart]')).toBeTruthy();
    expect(front.querySelectorAll('.rig-arm[data-action="cart"]')).toHaveLength(2);
    expect(waiting.querySelector('[data-shopping-cart]')).toBeNull();
    expect(node('player')?.querySelector('[data-shopping-cart]')).toBeNull();

    hailing = true;
    positions.set(visitor, placing(visitor, shelf));
    paint();
    expect(shopper.querySelector('[data-shopping-cart]')).toBeTruthy();
    expect(shopper.querySelector('.prop-basket')).toBeNull();
    expect(shopper.querySelector('.rig-arm[data-action="wave"]')).toBeNull();

    hailing = false;
    holding.delete(visitor);
    holding.add(neighbour);
    paint();
    expect(node(visitor)).toBe(shopper);
    expect(shopper.querySelector('[data-shopping-cart]')).toBeNull();
    expect(node(neighbour)).toBe(waiting);
    expect(waiting.querySelector('[data-shopping-cart]')).toBeTruthy();

    positions.delete(neighbour);
    paint();
    expect(node(neighbour)).toBeNull();
    expect(node(visitor)).toBe(shopper);
    expect(node('sam')?.querySelector('.prop-trolley')).toBeTruthy();
    expect(node('player')?.querySelector('[data-shopping-cart]')).toBeNull();
    layer.dispose();
    expect(node(visitor)).toBeNull();
    expect(node('sam')).toBeNull();
    expect(node('player')).toBeTruthy();
  } finally {
    layer.dispose();
    renderer.dispose();
  }
});

it('真实来访路线只在同一访客完成借车与还车站位时改变购物车归属', () => {
  const registry = buildMarketEntityRegistry();
  const doors = new MarketDoors();
  const opening = now;
  const view = { mapId, player: { x: 100, y: 482 } };
  const dividers = new Set(MARKET_DIVIDER_WALLS.map(wall => `${mapId}:wall:${wall.id}`));
  const barriers = registry.queryMapColliders(mapId).filter(collider =>
    dividers.has(collider.instanceId) || collider.instanceId === `${mapId}:cart_rack`);
  expect(barriers).toHaveLength(dividers.size + 1);
  const cartFootprint = PUSHING_NPC_FOOTPRINT;
  expect(cartFootprint).toMatchObject({ radius: PUSHING_RADIUS, layer: 'npc' });
  expect(cartFootprint.radius).toBe(18);
  // 员工推补货车时车身探针在朝前方向 36u（四向共用 pushedBodyPoint）
  for (const [facing, dx, dy] of [['right', 1, 0], ['left', -1, 0], ['down', 0, 1], ['up', 0, -1]] as const) {
    expect(pushedBodyPoint({ x: 100, y: 200 }, facing, MARKET_STAFF_TROLLEY_PROBE))
      .toEqual({ x: 100 + 36 * dx, y: 200 + 36 * dy });
  }
  const { gate_one_way_entry: gate, gate_checkout_exit: checkout } = MARKET_GATE_OPENINGS;
  registerVenueNpcCollision(mapId, registry, buildMarketEntityNav(registry).inflated);
  const { world, end, pool } = startShoppers({ ids: [visitor, neighbour], now: opening });
  const unbind = world.bindMarketDoorMotion(doors, new OccupancyManager());
  try {
    const dt = 32;
    world.tick(opening, dt, view);
    for (const resident of [visitor, neighbour]) {
      expect(world.placement(resident, opening)?.mapId).toBe('town');
      expect(world.marketVisitorHasCart(resident)).toBe(false);
    }
    // The nearest person may reach the portal first even when offered the second slot.
    const firstArrival = (at: number) => world.visitorsNow(mapId, at).find(candidate =>
      world.placement(candidate, at)?.mapId === mapId);
    const arrivedAt = walkShopperUntil(world, doors, opening + dt, view, at => !!firstArrival(at));
    const id = firstArrival(arrivedAt);
    if (!id) throw new Error('第一位访客没有从超市入口入场');
    expect(world.marketVisitorHasCart(id)).toBe(false);

    let pickedUp = false;
    let entered = false;
    let passedCheckout = false;
    let returned = false;
    let sawAnotherEmptyVisitor = false;
    const arrivals = new Map<string, number>([[id, arrivedAt - opening]]);
    const loans = new Map<string, number>();
    let last: unknown;
    let previous = world.placement(id, arrivedAt)!;
    expect(previous).toMatchObject(MARKET_NPC_STANDS.m_entry_in);
    for (let offset = arrivedAt - opening + dt; offset <= 120_000; offset += dt) {
      const at = opening + offset;
      const actors = world.marketDoorActors(at);
      doors.tick(dt, actors);
      const oldOwnership = world.marketVisitorHasCart(id);
      world.tick(at, dt, view);
      for (const other of world.visitorsNow(mapId, at)) {
        if (!arrivals.has(other) && world.placement(other, at)?.mapId === mapId) arrivals.set(other, offset);
        if (!loans.has(other) && pool.hasHeld(other)) loans.set(other, offset);
      }
      const position = world.placement(id, at);
      if (!position || position.mapId !== mapId) continue;
      const owns = world.marketVisitorHasCart(id);
      expect(owns).toBe(pool.hasHeld(id));
      if (oldOwnership) {
        expect(isSegmentClear(previous, position, cartFootprint, barriers),
          `推车从 (${previous.x}, ${previous.y}) 到 (${position.x}, ${position.y})`).toBe(true);
      }
      const actor = actors.find(candidate => candidate.id === npcActorId(id));
      const entryOpen = doors.openness('gate_one_way_entry');
      last = { position: { x: position.x, y: position.y }, path: actor?.path.slice(0, 3), entryOpen,
        canEnter: actor?.allowed('gate_one_way_entry', 1), canCheckout: actor?.allowed('gate_checkout_exit', 1) };
      if (!oldOwnership && owns) {
        const rackPoint = MARKET_NPC_STANDS.m_cart_rack;
        expect(Math.hypot(position.x - rackPoint.x, position.y - rackPoint.y)).toBeLessThanOrEqual(NPC_FOOTPRINT.radius);
        pickedUp = true;
      }
      if (pickedUp && !entered && position.x > gate.linePos) {
        expect(owns).toBe(true);
        entered = true;
      }
      if (entered && !passedCheckout && position.x > checkout.linePos) {
        expect(owns).toBe(true);
        expect(actor?.allowed('gate_checkout_exit', 1)).toBe(true);
        expect(doors.openness('gate_checkout_exit')).toBeGreaterThanOrEqual(AUTO_DOOR_DEFAULTS.passableAt);
        const fraction = (checkout.linePos - previous.x) / (position.x - previous.x);
        const crossingY = previous.y + fraction * (position.y - previous.y);
        expect(crossingY).toBeGreaterThanOrEqual(checkout.spanMin + cartFootprint.radius);
        expect(crossingY).toBeLessThanOrEqual(checkout.spanMax - cartFootprint.radius);
        passedCheckout = true;
      }
      if (pickedUp && oldOwnership && !owns) {
        const returnPoint = MARKET_NPC_STANDS.m_cart_return;
        expect(Math.hypot(position.x - returnPoint.x, position.y - returnPoint.y)).toBeLessThanOrEqual(NPC_FOOTPRINT.radius);
        returned = true;
        break;
      }
      if (owns && !sawAnotherEmptyVisitor) {
        const another = world.visitorsNow(mapId, at).find(candidate => candidate !== id &&
          (actors.find(actor => actor.id === npcActorId(candidate))?.position.x ?? Infinity) < gate.before.x);
        if (another && !world.marketVisitorHasCart(another)) {
          expect(world.marketVisitorHasCart(id)).toBe(true);
          sawAnotherEmptyVisitor = true;
        }
      }
      previous = position;
    }
    const other = id === visitor ? neighbour : visitor;
    expect(arrivals.size, JSON.stringify({ arrivals: [...arrivals], stuck: world.stats().stuck })).toBe(2);
    expect(loans.get(id)).toBeLessThan(arrivals.get(other)!);
    expect(arrivals.get(other)).toBeLessThan(loans.get(other)!);
    expect({ pickedUp, entered, passedCheckout, returned, sawAnotherEmptyVisitor }, JSON.stringify({ last, arrivals: [...arrivals], loans: [...loans] })).toEqual({
      pickedUp: true, entered: true, passedCheckout: true, returned: true, sawAnotherEmptyVisitor: true,
    });
    expect(world.marketVisitorHasCart(id)).toBe(false);
    expect(world.marketVisitorHasCart('player')).toBe(false);
  } finally {
    end();
    unbind();
    unregisterVenueNpcCollision(mapId);
  }
});
