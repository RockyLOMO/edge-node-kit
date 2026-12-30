import { scheduleOf } from '../../../src/core/scene/actor/npcSchedules';
import { localDaySeconds } from '../../../src/core/scene/clock/worldClock';
import { MarketCartPool } from '../../../src/core/scene/supermarket/marketCartPool';
import type { MarketDoors } from '../../../src/core/scene/supermarket/marketDoors';
import { planMarketVisit } from '../../../src/core/scene/supermarket/marketVisitorPlan';
import { WorldNpcService } from '../../../src/ui/scene/actor/worldNpcs';
import { loadContent } from '../../helpers';

export const MARKET_MORNING = Date.parse('2026-12-21T02:07:00Z');

/** Only limit the roster. Location, the portal crossing, the itinerary and cart loans are real. */
export function startShoppers({
  ids = ['rue'], now = MARKET_MORNING, route = 'V1', world = new WorldNpcService(ids.map((id) => scheduleOf(id)!)),
}: { ids?: string[]; now?: number; route?: string; world?: WorldNpcService } = {}) {
  const roster = new Map(ids.map((id) => [id, loadContent().npcs.get(id)!] as const));
  const time = localDaySeconds(now);
  const input = { dayKey: time.dayKey, seconds: time.seconds, visitSeq: 1, capacity: ids.length };
  const salt = Array.from({ length: 256 }, (_, i) => i).find((value) => {
    const plan = planMarketVisit({ ...input, salt: value });
    return plan.visitors[0]?.routeId === route && plan.visitors.length === Math.min(ids.length, 3);
  });
  if (salt === undefined) throw new Error(`No ${route} route at ${time.seconds}`);
  for (const id of ids) world.ensureResident(id);
  const pool = new MarketCartPool();
  const unbind = world.bindMarketCarts({ pool, onChanged() {} });
  const leave = world.beginMarketVisit(1, roster, now, salt);
  return {
    world, roster, pool, plan: planMarketVisit({ ...input, salt }),
    end() { leave(); unbind(); },
  };
}

/** Drive the same doors and NPC clock until the real shopper has reached the requested step. */
export function walkShopperUntil(
  world: WorldNpcService, doors: MarketDoors, start: number,
  view: NonNullable<Parameters<WorldNpcService['tick']>[2]>, reached: (now: number) => boolean,
): number {
  for (let at = start; at < start + 90_000; at += 32) {
    doors.tick(32, world.marketDoorActors(at));
    world.tick(at, 32, view);
    if (reached(at)) return at;
  }
  const final = world.visitorsNow(view.mapId, start + 90_000).map((id) => {
    const p = world.placement(id, start + 90_000);
    return [id, p?.mapId, p?.kind, p?.x, p?.y, world.marketRouteOf(id)];
  });
  throw new Error(`Shopper did not arrive: ${JSON.stringify(final)}`);
}
