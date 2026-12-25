/**
 * 48 号公交契约的两份数据要对得上：shared/bus_company/bus.ts（服务端权威校验用的站序、车辆、时长）和
 * game-client/src/core/scene/bus_company/busContracts.ts（客户端的种子、车辆运动参数）。两边各写一份是为了 shared 不依赖游戏代码，
 * 所以这里逐项核对，防止一边改了另一边没跟上。
 */
import { describe, expect, it } from 'vitest';
import { BUS_DRIVER_MIN_LOOP_MS, BUS_ROUTES, BUS_STOP_DWELL_MIN_MS, BUS_V_MAX, busRouteById, busRouteOfVehicle } from '../../../../shared/bus_company/bus';
import { BUS_FLEET_SEEDS, BUS_ROUTE_SEEDS, BUS_STOP_SEEDS, BUS_VEHICLE } from '../../../src/core/scene/bus_company/busContracts';

describe('48 号公交契约：shared 与客户端种子一致', () => {
  it('两条线路的 id、名称、站序、车辆完全一致', () => {
    expect(BUS_ROUTES.map((r) => r.id)).toEqual(BUS_ROUTE_SEEDS.map((r) => r.id));
    for (const route of BUS_ROUTES) {
      const client = BUS_ROUTE_SEEDS.find((r) => r.id === route.id)!;
      expect(client.en).toBe(route.en);
      expect(client.zh).toBe(route.zh);
      expect(client.stopOrder).toEqual(route.stops);
      expect(route.vehicles).toEqual(BUS_FLEET_SEEDS.filter((f) => f.route === route.id).map((f) => f.id));
    }
  });

  it('8 个站：服务端站序里出现的站都在客户端的站点种子里，反之亦然', () => {
    const serverStops = new Set(BUS_ROUTES.flatMap((r) => r.stops));
    const clientStops = new Set(BUS_STOP_SEEDS.map((s) => s.id));
    expect([...serverStops].sort()).toEqual([...clientStops].sort());
    expect(clientStops.size).toBe(8);
  });

  it('车辆运动参数同值：最高车速、每站最短停站', () => {
    expect(BUS_VEHICLE.vMax).toBe(BUS_V_MAX);
    expect(BUS_VEHICLE.dwellMinMs).toBe(BUS_STOP_DWELL_MIN_MS);
  });

  it('司机整圈最短用时按「里程 ÷ 最高车速 + 每站最短停站」派生，且是安全下限', () => {
    for (const route of BUS_ROUTES) {
      expect(BUS_DRIVER_MIN_LOOP_MS[route.id]).toBe(route.minLoopMs);
      expect(route.minLoopMs).toBe(Math.ceil(route.loopLength / BUS_V_MAX) * 1000 + route.stops.length * BUS_STOP_DWELL_MIN_MS);
      // 一圈至少要经过每一段站间路程，不可能比「直线距离 ÷ 最高车速 + 停站」还短：里程种子不得小于站间直线距离之和
      const pts = route.stops.map((stop) => BUS_STOP_SEEDS.find((s) => s.id === stop)!);
      const straight = pts.reduce((sum, p, i) => {
        const q = pts[(i + 1) % pts.length];
        return sum + Math.hypot(q.wait.x - p.wait.x, q.wait.y - p.wait.y);
      }, 0);
      expect(route.loopLength, `${route.id} 的里程种子小于站间直线距离之和`).toBeGreaterThanOrEqual(straight);
    }
    expect(busRouteById('bus_1')?.stops).toHaveLength(5);
    expect(busRouteById('nope')).toBeNull();
    expect(busRouteOfVehicle('bus_202')?.id).toBe('bus_2');
    expect(busRouteOfVehicle('car')).toBeNull();
  });
});
