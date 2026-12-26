import { describe, expect, it } from 'vitest';
import { MARKET_TOTAL_CARTS, MarketCartPool } from '../../../src/core/scene/supermarket/marketCartPool';
import { MARKET_NPC_STANDS } from '../../../src/core/scene/supermarket/marketLayout';
import { MARKET_MAP_ID } from '../../../src/core/scene/supermarket/marketCatalog';
import { npcPortalItinerary, npcReentryRoute } from '../../../src/core/scene/actor/npcRuntime';
import { RESIDENT_SCHEDULES } from '../../../src/core/scene/actor/npcSchedules';
import { marketCustomerParticipantRequest } from '../../../src/core/service/venues/supermarket';
import { MarketDoors } from '../../../src/core/scene/supermarket/marketDoors';
import { OccupancyManager } from '../../../src/core/scene/navigation/spatialAnchors';
import { WorldNpcService } from '../../../src/ui/scene/actor/worldNpcs';
import { startShoppers } from './marketShopperFixture';

function checkConservation(pool: MarketCartPool, actorIds: readonly string[], label: string): void {
  const snap = pool.snapshot();
  const sum = snap.rackCount + snap.returnCount + snap.inUseCount + snap.staffCarryingCount;
  expect(sum, `${label} snapshot sum`).toBe(MARKET_TOTAL_CARTS);
  const carried = actorIds.reduce((acc, id) => acc + pool.carryingCount(id), 0);
  expect(carried, `${label} staff carrying`).toBe(snap.staffCarryingCount);
}

describe('超市采购帮手防卡死与购物车守恒池', () => {
  it('MarketCartPool 严格守恒总量，涵盖借车/还车/空架防护/员工回收与补回/异常释放', () => {
    const pool = new MarketCartPool(MARKET_TOTAL_CARTS);
    const actors = ['player', 'sam', 'v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7'];
    expect(pool.rackCount).toBe(MARKET_TOTAL_CARTS);
    checkConservation(pool, actors, 'initial');

    // 借光全部 7 辆后再借必须返回 false，不制造幽灵购物车
    for (const id of ['v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7']) {
      expect(pool.borrowFromRack(id), id).toBe(true);
    }
    expect(pool.rackCount).toBe(0);
    expect(pool.borrowFromRack('player')).toBe(false);
    checkConservation(pool, actors, 'all borrowed');

    // 3 人还到回收区 → 触发补车提醒 → 员工每次只取 1 辆、每次只推 1 辆回车架（一辆一辆补齐）
    expect(pool.depositToReturn('v1')).toBe(true);
    expect(pool.depositToReturn('v2')).toBe(true);
    expect(pool.depositToReturn('v3')).toBe(true);
    expect(pool.needsReplenish()).toBe(true);
    expect(pool.staffPickFromReturn('sam')).toBe(true);
    expect(pool.carryingCount('sam')).toBe(1);
    expect(pool.staffPickFromReturn('sam')).toBe(false); // 手里还推着车，不能再拿第二辆
    expect(pool.staffDepositOneToRack('sam')).toBe(true);
    expect(pool.carryingCount('sam')).toBe(0);
    checkConservation(pool, actors, 'sam delivered one cart');
    expect(pool.staffPickFromReturn('sam')).toBe(true);
    expect(pool.staffDepositOneToRack('sam')).toBe(true);
    checkConservation(pool, actors, 'sam delivered second cart');

    // 离场/异常释放把持有和搬运中的车全部归还到回收区
    expect(pool.staffPickFromReturn('player')).toBe(true);
    pool.releaseActorToReturn('player');
    pool.releaseActorToReturn('v4');
    checkConservation(pool, actors, 'released');
    expect(pool.returnCount).toBe(2);
    expect(pool.hasHeld('v4')).toBe(false);
    expect(pool.carryingCount('player')).toBe(0);
  });

  it('暂停超过 ACTUAL_TTL_MS (3s) 后经 touchActive 恢复，借调顾客与实名来客不会被销毁', () => {
    const startMs = Date.UTC(2026, 11, 21, 2, 7, 0);
    const world = new WorldNpcService(RESIDENT_SCHEDULES);
    const unbind = world.bindMarketDoorMotion(new MarketDoors(), new OccupancyManager());
    const { end: endVisit } = startShoppers({ world, now: startMs });
    const view = { mapId: MARKET_MAP_ID, player: { x: 100, y: 180 } };
    try {
      world.tick(startMs, 16, view);
      const visitorsBefore = world.visitorsNow(MARKET_MAP_ID, startMs);
      expect(visitorsBefore.length).toBeGreaterThan(0);

      const req = marketCustomerParticipantRequest(
        {
          taskId: 'order_pause_test',
          job: 'shopping_assistant',
          difficulty: 1,
          targets: [],
          order: { npcId: 'claire', customerEn: 'Claire', customerZh: '克莱尔', items: [], spokenLines: [], total: 0, orderId: 'order_pause_test' },
          restock: null,
          contentLost: false,
          serverTaskId: 'mwt_pause',
          picked: new Map(),
          carried: new Map(),
          delivered: new Map(),
          usingTrolley: false,
        } as never,
        { participantPolicyId: 'supermarket' } as never,
        startMs,
      );
      const res = world.requestParticipant(req, startMs);
      expect(res.ok).toBe(true);
      if (!res.ok) return;

      // 模拟打开弹窗暂停 6 秒，期间不 tick，恢复时先调 touchActive
      const resumeMs = startMs + 6000;
      world.touchActive(resumeMs);
      world.tick(resumeMs, 16, view);

      expect(world.visitorsNow(MARKET_MAP_ID, resumeMs)).toEqual(visitorsBefore);
      expect(world.activeParticipants(MARKET_MAP_ID, resumeMs).some(h => h.npcId === 'claire')).toBe(true);

      world.endLease('claire', res.handle);
    } finally {
      endVisit();
      unbind();
    }
  });

  it('npcReentryRoute 与 npcPortalItinerary 允许 market_staff 直接经内部通道返回卖场，不再绕道小镇', () => {
    const from = { mapId: MARKET_MAP_ID, x: MARKET_NPC_STANDS.m_cart_return.x, y: MARKET_NPC_STANDS.m_cart_return.y };
    const to = { mapId: MARKET_MAP_ID, x: MARKET_NPC_STANDS.m_cart_rack.x, y: MARKET_NPC_STANDS.m_cart_rack.y };
    expect(npcReentryRoute(from, to, 'market_staff')).toBeUndefined();
    expect(npcPortalItinerary(from, to, 'market_staff')).toEqual([]);
  });
});
