/**
 * 48 号：公交路线编译器（纯规则，无 DOM / 浏览器）。
 * 把有向车道行程种子编译成沿真实车道的环线、出库 / 回库路径、车位通道和路口冲突区，并做整车扫掠审计。
 * 这里核对编译结果本身：全程右侧通行、站序与停靠位、路径之间首尾相接、车身不出车行面、冲突区来自真实的交叉。
 * 车辆状态机在 doc48BusSim.test.ts，场景编排在 doc48TownBusController.test.ts。
 * 打印最终里程、用时、分段和冲突区：DOC48_REPORT=1 npx vitest run tests/unit/doc48BusRoutes.test.ts --silent=false
 */
import { describe, expect, it } from 'vitest';
import { BUS_DRIVER_MIN_LOOP_MS, BUS_ROUTES } from '../../../../shared/bus_company/bus';
import {
  BUS_DEPOT_SEED,
  BUS_LOOP_LEG_SEEDS,
  BUS_ROUTE_SEEDS,
  BUS_STOP_SEEDS,
  BUS_VEHICLE,
  busDoorAt,
  type BusPath,
  type BusPathPoint,
  type BusRouteId,
} from '../../../src/core/scene/bus_company/busContracts';
import { HUMANOID_RADIUS } from '../../../src/core/scene/movement/actorFootprints';
import { HUMAN_ART, WORLD_ACTOR_SCALE } from '../../../src/ui/scene/actor/worldActorNode';
import { BUS_LANE_OFFSET, BUS_LEFT_INSET, BUS_RING_INSET, busNetworkAuditReport, busNetworkDebugSvg, compileBusNetwork } from '../../../src/core/scene/bus_company/busRoutes';
import {
  PLAZA_RING_RADIUS,
  ROAD_CROSS_SECTION,
  SOUTH_RESIDENTIAL_Y,
  SOUTH_TURN,
  TOWN_CENTER,
  TOWN_JUNCTIONS,
} from '../../../src/core/scene/town/townLayout';
import { buildTownRoadNetwork } from '../../../src/core/scene/town/townRoadNetwork';
import { BUS_DEPOT_DRIVEWAY } from '../../../src/core/scene/town/townProps';

const ROUTES: readonly BusRouteId[] = ['bus_1', 'bus_2'];
/** 公交车彼此会相撞、需要冲突区的路口（从编译出的路径上推导出来，这里核对推导结果） */
const EXPECTED_ZONES = ['zone_j_bottom_center', 'zone_j_middle_east', 'zone_j_res_center', 'zone_j_south_center', 'zone_j_south_east'];

const roads = buildTownRoadNetwork();
const net = compileBusNetwork();

const close = (actual: number, expected: number, tolerance = 0.5): void => {
  expect(Math.abs(actual - expected), `${actual} 应约等于 ${expected}`).toBeLessThanOrEqual(tolerance);
};
const samePlace = (a: BusPathPoint, b: BusPathPoint, what: string): void => {
  expect(Math.hypot(a.x - b.x, a.y - b.y), `${what}：位置 (${a.x.toFixed(1)},${a.y.toFixed(1)}) 对不上 (${b.x.toFixed(1)},${b.y.toFixed(1)})`).toBeLessThan(1);
  let turn = Math.abs(a.heading - b.heading) % (Math.PI * 2);
  if (turn > Math.PI) turn = Math.PI * 2 - turn;
  expect((turn * 180) / Math.PI, `${what}：方向差`).toBeLessThan(1);
};

/** 车身四角和两侧中点的世界坐标（车身中心在 pose） */
const bodyMarks = (pose: BusPathPoint): Array<readonly [number, number]> => {
  const cos = Math.cos(pose.heading);
  const sin = Math.sin(pose.heading);
  const halfLength = BUS_VEHICLE.length / 2;
  const halfWidth = BUS_VEHICLE.width / 2;
  return [
    [halfLength, halfWidth],
    [halfLength, -halfWidth],
    [-halfLength, halfWidth],
    [-halfLength, -halfWidth],
    [0, halfWidth],
    [0, -halfWidth],
  ].map(([along, across]) => [pose.x + along * cos - across * sin, pose.y + along * sin + across * cos] as const);
};

/**
 * 道路中心线上离 p 最近的点：距离、所在的道路、中心线方向与车头方向的平行度，
 * 以及中心线在车的哪一侧（lateral：按车的右侧法向量出来的带符号距离，负数 = 左侧）。
 */
function nearestCentreline(p: BusPathPoint): { readonly dist: number; readonly road: string; readonly parallel: number; readonly lateral: number } {
  let best = { dist: Infinity, road: '', parallel: 0, lateral: 0 };
  const forwardX = Math.cos(p.heading);
  const forwardY = Math.sin(p.heading);
  for (const chain of roads.chains) {
    const pts = chain.closed ? [...chain.samples, chain.samples[0]] : chain.samples;
    for (let i = 0; i < pts.length - 1; i += 1) {
      const a = pts[i]!;
      const b = pts[i + 1]!;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const length2 = dx * dx + dy * dy;
      if (length2 === 0) continue;
      const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / length2));
      const footX = a.x + dx * t;
      const footY = a.y + dy * t;
      const dist = Math.hypot(p.x - footX, p.y - footY);
      if (dist >= best.dist) continue;
      const length = Math.sqrt(length2);
      // 右侧法向（屏幕坐标 y 向下）：(−sin, cos)
      best = { dist, road: chain.id, parallel: Math.abs((dx * forwardX + dy * forwardY) / length), lateral: (footX - p.x) * -forwardY + (footY - p.y) * forwardX };
    }
  }
  return best;
}

describe('48 号：公交路线编译', () => {
  it('整张路网的审计全部通过；默认路网进程内只编译一次，显式传路网时重新编译', () => {
    const report = busNetworkAuditReport();
    expect(report.problems).toEqual([]);
    expect(report.crossings.length).toBeGreaterThan(0);
    expect(compileBusNetwork()).toBe(net);
    const again = compileBusNetwork(buildTownRoadNetwork());
    expect(again).not.toBe(net);
    expect(again.routes.bus_1.loop.length).toBe(net.routes.bus_1.loop.length);
    expect(again.zones).toEqual(net.zones);
    for (const id of ROUTES) expect(net.routes[id].audit, id).toMatchObject({ ok: true, problems: [], swept: true });
    expect(net.laneOffset).toBe(BUS_LANE_OFFSET);
    expect(net.laneOffset).toBe(ROAD_CROSS_SECTION.main.vehicleHalf / 2);
  });

  it('两条环线是闭合的：里程与 shared/bus_company/bus.ts 的线路里程一致，最小转弯半径 40，采样间距不超过 6', () => {
    for (const id of ROUTES) {
      const route = net.routes[id];
      const loop = route.loop;
      expect(loop.closed, id).toBe(true);
      expect(loop.id).toBe(`${id}.loop`);
      samePlace(loop.pointAt(0), loop.pointAt(loop.length), `${id} 环线首尾`);
      samePlace(loop.pointAt(37), loop.pointAt(loop.length + 37), `${id} 环线回绕`);
      expect(Math.round(loop.length), `${id} 的线路里程种子`).toBe(BUS_ROUTES.find((r) => r.id === id)!.loopLength);
      expect(route.audit.minRadius, `${id} 最小转弯半径`).toBeGreaterThanOrEqual(39.9);
      expect(route.audit.minRadius, `${id} 最急的弯就是路口右转`).toBeLessThan(41);
      expect(route.audit.maxGap).toBeLessThanOrEqual(6);
      expect(loop.cum[0]).toBe(0);
      expect(loop.cum).toHaveLength(loop.pts.length);
      for (let s = 0; s < loop.length; s += 100) {
        const p = loop.pointAt(s);
        expect([p.x, p.y, p.heading].every(Number.isFinite), `${id} 在 s=${s}`).toBe(true);
        expect(loop.limitAt(s)).toBeGreaterThan(0);
        expect(loop.limitAt(s)).toBeLessThanOrEqual(BUS_VEHICLE.vMax);
      }
    }
  });

  it('四车八站共用真实右前门，门洞容纳原比例站姿，候车位让出上下客通道', () => {
    const { length, width, height, door } = BUS_VEHICLE;
    const avatarHeight = HUMAN_ART.height * WORLD_ACTOR_SCALE;
    expect(door.height).toBeGreaterThanOrEqual(avatarHeight + 6);
    expect(height).toBeGreaterThan(door.height);
    expect(length).toBeGreaterThan(2 * avatarHeight);
    expect(door.x - door.width / 2).toBeGreaterThan(0);
    expect(door.x + door.width / 2).toBeLessThan(length / 2);
    for (const stop of Object.values(net.stops)) {
      expect(stop.door).toEqual(busDoorAt({ ...stop.stopS, heading: 0 }));
      expect(stop.door.y - stop.stopS.y).toBe(width / 2);
      for (const point of [stop.boarding, stop.alight]) {
        expect(Math.abs(point.x - stop.door.x) + HUMANOID_RADIUS).toBeLessThanOrEqual(door.width / 2);
      }
      const anchors = [stop.boarding, stop.alight, stop.wait, ...stop.queue];
      for (const [i, a] of anchors.entries()) for (const b of anchors.slice(i + 1)) {
        expect(Math.hypot(a.x - b.x, a.y - b.y), stop.id).toBeGreaterThan(2 * HUMANOID_RADIUS);
      }
    }
    for (const slot of net.depot.slots) {
      const landing = busDoorAt(slot, HUMANOID_RADIUS);
      close(landing.x, slot.x - width / 2 - HUMANOID_RADIUS);
      close(landing.y, slot.y + door.x);
    }
    expect(net.depot.slots.length).toBe(4);
    expect(BUS_DEPOT_SEED.slotLength).toBeGreaterThanOrEqual(length + 12);
    expect(BUS_DEPOT_SEED.slotWidth).toBeGreaterThan(width);
  });

  it('站序不变：每站都在东行车道上，车身中心停在（等候点 x，道路中心线 + 车道偏移），环线依次经过，上车点在人行道上', () => {
    expect(Object.keys(net.stops).sort()).toEqual([...BUS_STOP_SEEDS.map((s) => s.id)].sort());
    for (const seed of BUS_STOP_SEEDS) {
      const stop = net.stops[seed.id];
      expect(stop.stopS.y - seed.roadCenterY, `${seed.id} 的车道偏移`).toBeCloseTo(BUS_LANE_OFFSET, 6);
      expect(stop.stopS.x).toBe(seed.wait.x);
      expect(stop.wait).toEqual({ x: seed.wait.x, y: seed.wait.y });
      expect(stop.queue).toHaveLength(3);
      expect(roads.isOnWalk(stop.boarding.x, stop.boarding.y), `${seed.id} 上车点在人行道`).toBe(true);
      expect(roads.isOnVehicle(stop.boarding.x, stop.boarding.y), `${seed.id} 上车点不在车行道`).toBe(false);
      expect(roads.isOnWalk(stop.alight.x, stop.alight.y), `${seed.id} 下车点在人行道`).toBe(true);
      // 车门开在车身右侧（南侧），门到人行道之间只隔着一条路缘
      expect(roads.isOnVehicle(stop.door.x, stop.door.y), `${seed.id} 车门在车行道上`).toBe(true);
      expect(stop.boarding.y - stop.door.y, `${seed.id} 门到上车点的距离`).toBeGreaterThan(0);
      expect(stop.boarding.y - stop.door.y).toBeLessThan(BUS_VEHICLE.width);
    }
    for (const id of ROUTES) {
      const route = net.routes[id];
      expect(route.stops.map((s) => s.stopId)).toEqual([...BUS_ROUTE_SEEDS.find((r) => r.id === id)!.stopOrder]);
      expect(route.stopOrder).toEqual(route.stops.map((s) => s.stopId));
      expect(route.stops[0].s).toBe(0);
      for (let k = 0; k < route.stops.length; k += 1) {
        const { stopId, s } = route.stops[k];
        const p = route.loop.pointAt(s);
        close(p.x, net.stops[stopId].stopS.x, 0.5);
        close(p.y, net.stops[stopId].stopS.y, 0.5);
        // 东行：朝向 0
        expect(Math.abs(p.heading), `${id} 在 ${stopId} 的朝向`).toBeLessThan(0.02);
        if (k > 0) expect(s, `${id} 第 ${k + 1} 站 ${stopId}`).toBeGreaterThan(route.stops[k - 1].s);
        for (const [x, y] of bodyMarks(p)) expect(roads.isOnVehicle(x, y), `${id} 停在 ${stopId} 时车身 (${x.toFixed(0)},${y.toFixed(0)}) 压出车行面`).toBe(true);
      }
    }
  });

  it('全程右侧通行、不逆行：路径上与道路中心线平行的地方，中心线都在车的左侧约一个车道偏移', () => {
    let checked = 0;
    for (const id of ROUTES) {
      const route = net.routes[id];
      for (const path of [route.loop, route.depotOut, route.depotIn]) {
        for (let s = 0; s < path.length; s += 40) {
          const p = path.pointAt(s);
          const near = nearestCentreline(p);
          // 只检验「离中心线一个车道、而且和中心线平行」的点（转角圆弧、出入口通道上离中心线很近或不平行）
          if (near.dist < 20 || near.dist > 70 || near.parallel < 0.999) continue;
          checked += 1;
          const where = `${path.id} 在 s=${s} (${p.x.toFixed(0)},${p.y.toFixed(0)}) 离 ${near.road} 中心线`;
          // 中心线在车的左侧：带符号距离是负的，大小就是到中心线的距离
          expect(near.lateral, where).toBeLessThan(-30);
          expect(near.lateral, where).toBeGreaterThan(-56);
          expect(Math.abs(near.lateral + near.dist), where).toBeLessThan(1.5);
        }
      }
    }
    // 确实检验到了足够多的点（环线大部分里程都在直车道上）
    expect(checked).toBeGreaterThan(600);
  });

  it('出库、回库和环线首尾相接：出库从出入口南下汇入车流、终点是环线起点；回库从环线上的回收点岔开、终点是出入口', () => {
    const gate = { x: BUS_DEPOT_SEED.gate.x, y: BUS_DEPOT_SEED.gate.y };
    for (const id of ROUTES) {
      const route = net.routes[id];
      const { depotOut, depotIn, loop } = route;
      expect(depotOut.closed, `${id} 出库是开放路径`).toBe(false);
      expect(depotIn.closed, `${id} 回库是开放路径`).toBe(false);
      samePlace(depotOut.pointAt(0), { ...gate, heading: Math.PI / 2 }, `${id} 出库起点`);
      samePlace(depotOut.pointAt(depotOut.length), loop.pointAt(0), `${id} 出库终点`);
      // 回库路径的第一点就在环线的回收点上（车辆在那里从环线换到回库路径，位置和方向都连续）
      samePlace(depotIn.pointAt(0), loop.pointAt(route.depotInFromS), `${id} 回库起点`);
      expect(route.depotInFromS).toBeGreaterThan(0);
      expect(route.depotInFromS).toBeLessThan(loop.length);
      samePlace(depotIn.pointAt(depotIn.length), { ...gate, heading: -Math.PI / 2 }, `${id} 回库终点`);
      // 出入口通道上限速是车库限速
      expect(depotOut.limitAt(0)).toBe(BUS_VEHICLE.vDepot);
      expect(depotIn.limitAt(depotIn.length)).toBe(BUS_VEHICLE.vDepot);
      expect(depotOut.length).toBeGreaterThan(500);
      expect(depotIn.length).toBeGreaterThan(500);
      expect(depotOut.id).toBe(`${id}.depotOut`);
      expect(depotIn.id).toBe(`${id}.depotIn`);
    }
    // 生活环线在南街中央路口（plaza 之后、magic 之前）离开环线回库；居民通勤在公司站之后直接回库
    expect(net.routes.bus_1.depotInFromS).toBeGreaterThan(net.routes.bus_1.stops[net.routes.bus_1.stops.length - 1].s);
    close(net.routes.bus_2.depotInFromS, net.routes.bus_2.stops[1].s, 0.01);
  });

  it('中央环路逆时针绕行、车道在环外侧；居民通勤出库时在南住宅街西端的回车区调头', () => {
    for (const id of ROUTES) {
      let onRing = 0;
      let closest = Infinity;
      for (let s = 0; s < net.routes[id].loop.length; s += 4) {
        const p = net.routes[id].loop.pointAt(s);
        const d = Math.hypot(p.x - TOWN_CENTER.x, p.y - TOWN_CENTER.y);
        closest = Math.min(closest, d);
        if (Math.abs(d - (PLAZA_RING_RADIUS + BUS_LANE_OFFSET - BUS_RING_INSET)) < 1) onRing += 1;
        else if (d < PLAZA_RING_RADIUS + BUS_LANE_OFFSET - BUS_RING_INSET - 1) continue;
      }
      // 环路上差不多绕了一整圈（约 2800，每 4 取一点）
      expect(onRing, `${id} 在环路上的点数`).toBeGreaterThan(600);
      // 从不驶入环路的对向（内）车道，更不上广场
      expect(closest, `${id} 离广场中心的最近距离`).toBeGreaterThan(PLAZA_RING_RADIUS);
    }
    // 逆时针：环路上最北的点车朝西，最南的点车朝东（屏幕坐标 y 向下）
    const loop = net.routes.bus_1.loop;
    let north = { s: 0, y: Infinity };
    let south = { s: 0, y: -Infinity };
    for (let s = 0; s < loop.length; s += 2) {
      const p = loop.pointAt(s);
      if (Math.abs(Math.hypot(p.x - TOWN_CENTER.x, p.y - TOWN_CENTER.y) - (PLAZA_RING_RADIUS + BUS_LANE_OFFSET - BUS_RING_INSET)) > 1) continue;
      if (p.y < north.y) north = { s, y: p.y };
      if (p.y > south.y) south = { s, y: p.y };
    }
    expect(Math.abs(Math.cos(loop.pointAt(north.s).heading) + 1), '环路最北处朝西').toBeLessThan(0.05);
    expect(Math.abs(Math.cos(loop.pointAt(south.s).heading) - 1), '环路最南处朝东').toBeLessThan(0.05);

    // 回车区：bus_2 出库路径最西的一点在回车圆面西侧、车头朝南，整条路径不离开南住宅街
    const out = net.routes.bus_2.depotOut;
    let west = { s: 0, x: Infinity };
    for (let s = 0; s <= out.length; s += 2) {
      const p = out.pointAt(Math.min(s, out.length));
      // 全程不离开南住宅街这一带：最北到出入口，最南到车行道南缘
      expect(p.y, `bus_2 出库 (${p.x.toFixed(0)},${p.y.toFixed(0)})`).toBeGreaterThanOrEqual(BUS_DEPOT_SEED.gate.y - 0.5);
      expect(p.y).toBeLessThan(SOUTH_TURN.y + SOUTH_TURN.radius);
      if (p.x < west.x) west = { s, x: p.x };
    }
    // 回车区车道半径：车头 / 车尾的外侧角离圆心 hypot(r + 半宽, 半长) 不超过车行圆面半径（160），还要留 6 的余量
    const turnLane = Math.sqrt((SOUTH_TURN.radius - 6) ** 2 - (BUS_VEHICLE.length / 2) ** 2) - BUS_VEHICLE.width / 2;
    expect(turnLane).toBeLessThan(SOUTH_TURN.radius - BUS_LANE_OFFSET);
    close(west.x, SOUTH_TURN.x - turnLane, 1.5);
    close(out.pointAt(west.s).heading, Math.PI / 2, 0.05);
    // bus_1 出库开到北街的首站（魔法街）
    close(net.routes.bus_1.depotOut.pointAt(net.routes.bus_1.depotOut.length).y, 620 + BUS_LANE_OFFSET, 0.5);
  });

  it('分段清单盖住整条环线，转弯方向和数量与种子声明的一致', () => {
    for (const id of ROUTES) {
      const route = net.routes[id];
      close(route.legs.reduce((total, leg) => total + leg.length, 0), route.loop.length, 2);
      expect(route.legs.some((leg) => leg.kind === 'lane'), `${id} 有车道`).toBe(true);
      expect(route.legs.some((leg) => leg.kind === 'ring'), `${id} 绕中央环路`).toBe(true);
      for (const leg of route.legs) expect(leg.length, `${id} ${leg.kind}`).toBeGreaterThan(0);
      const seeds = BUS_LOOP_LEG_SEEDS[id];
      for (const turn of ['left', 'right'] as const) {
        const declared = seeds.filter((leg) => leg.turn === turn).length;
        const compiled = route.legs.filter((leg) => leg.kind === 'turn' && leg.turn === turn).length;
        expect(compiled, `${id} 的${turn === 'left' ? '左' : '右'}转`).toBe(declared);
      }
      // 左转走经过路口中心的大弧（半径 314），右转贴着路口角（半径 40）
      for (const leg of route.legs) {
        if (leg.kind !== 'turn') continue;
        if (leg.turn === 'left') expect(leg.length, `${id} 左转弧长`).toBeGreaterThan(200);
        else if (leg.turn === 'right') expect(leg.length, `${id} 右转弧长`).toBeGreaterThan(40);
      }
    }
  });

  it('整车扫掠：环线全程车身落在车行面里；车位通道不出场地、不压别的车位里停着的车', () => {
    const inYard = (x: number, y: number): boolean =>
      (x >= BUS_DEPOT_SEED.x0 && x <= BUS_DEPOT_SEED.x1 && y >= BUS_DEPOT_SEED.y0 && y <= BUS_DEPOT_SEED.y1) ||
      (x >= BUS_DEPOT_DRIVEWAY.x && x <= BUS_DEPOT_DRIVEWAY.x + BUS_DEPOT_DRIVEWAY.w && y >= BUS_DEPOT_DRIVEWAY.y && y <= BUS_DEPOT_DRIVEWAY.y + BUS_DEPOT_DRIVEWAY.h);
    for (const id of ROUTES) {
      for (let s = 0; s < net.routes[id].loop.length; s += 10) {
        for (const [x, y] of bodyMarks(net.routes[id].loop.pointAt(s))) {
          expect(roads.isOnVehicle(x, y), `${id} 环线 s=${s} 车身 (${x.toFixed(0)},${y.toFixed(0)}) 压出车行面`).toBe(true);
        }
      }
    }
    for (let i = 0; i < net.depot.slots.length; i += 1) {
      const parked = net.depot.slots
        .filter((_, j) => j !== i)
        .map((other) => ({ x: other.x - BUS_VEHICLE.width / 2, y: other.y - BUS_VEHICLE.length / 2, x2: other.x + BUS_VEHICLE.width / 2, y2: other.y + BUS_VEHICLE.length / 2 }));
      for (const path of [net.depot.slotOut(i), net.depot.slotIn(i)]) {
        for (let s = 0; s <= path.length; s += 6) {
          for (const [x, y] of bodyMarks(path.pointAt(Math.min(s, path.length)))) {
            expect(inYard(x, y), `车位 ${i + 1} 的通道 s=${s} 车身 (${x.toFixed(0)},${y.toFixed(0)}) 出了车库场地`).toBe(true);
            for (const bus of parked) {
              expect(x > bus.x && x < bus.x2 && y > bus.y && y < bus.y2, `车位 ${i + 1} 的通道 s=${s} 车身 (${x.toFixed(0)},${y.toFixed(0)}) 压到邻位停着的车`).toBe(false);
            }
          }
        }
      }
    }
  });

  it('车库：4 个车位各自的通道从车位中心出发、正好停在出入口；倒进车位走的是同一条路', () => {
    expect(net.depot.slots).toHaveLength(4);
    expect(net.depot.gate).toEqual({ x: BUS_DEPOT_SEED.gate.x, y: BUS_DEPOT_SEED.gate.y });
    expect(net.depot.aisleY).toBe(BUS_DEPOT_SEED.aisleY);
    expect(net.depot.driveway).toEqual({ x: BUS_DEPOT_DRIVEWAY.x, y: BUS_DEPOT_DRIVEWAY.y, w: BUS_DEPOT_DRIVEWAY.w, h: BUS_DEPOT_DRIVEWAY.h });
    for (let i = 0; i < 4; i += 1) {
      const slot = net.depot.slots[i];
      const out = net.depot.slotOut(i);
      const inn: BusPath = net.depot.slotIn(i);
      expect(slot.x).toBe(BUS_DEPOT_SEED.slots[i]!.x);
      expect(slot.heading).toBeCloseTo(Math.PI / 2, 6);
      samePlace(out.pointAt(0), { ...slot, heading: Math.PI / 2 }, `车位 ${i + 1} 出发`);
      samePlace(out.pointAt(out.length), { ...net.depot.gate, heading: Math.PI / 2 }, `车位 ${i + 1} 开到出入口`);
      samePlace(inn.pointAt(0), { ...net.depot.gate, heading: -Math.PI / 2 }, `车位 ${i + 1} 从出入口倒入`);
      samePlace(inn.pointAt(inn.length), { ...slot, heading: -Math.PI / 2 }, `车位 ${i + 1} 倒到位`);
      close(inn.length, out.length, 0.01);
      expect(out.closed).toBe(false);
      // 全程车库限速
      expect(out.limitAt(out.length / 2)).toBe(BUS_VEHICLE.vDepot);
      expect(inn.limitAt(inn.length / 2)).toBe(BUS_VEHICLE.vDepot);
      expect(out.id).toBe(`yard.slotOut.${i}`);
      expect(inn.id).toBe(`yard.slotIn.${i}`);
      // 车位并排、互不重叠，都在场地里
      const bay = { x: slot.x - BUS_DEPOT_SEED.slotWidth / 2, y: slot.y - BUS_DEPOT_SEED.slotLength / 2 };
      expect(bay.x).toBeGreaterThanOrEqual(BUS_DEPOT_SEED.x0);
      expect(bay.x + BUS_DEPOT_SEED.slotWidth).toBeLessThanOrEqual(BUS_DEPOT_SEED.x1);
      if (i > 0) expect(slot.x - net.depot.slots[i - 1]!.x, `车位 ${i + 1} 与前一个的间距`).toBeGreaterThanOrEqual(BUS_DEPOT_SEED.slotWidth + 28);
    }
  });

  it('冲突区来自真实的交叉：每个会相撞的路口一个，站点都不在冲突区里', () => {
    expect(net.zones.map((z) => z.id).sort()).toEqual(EXPECTED_ZONES);
    for (const zone of net.zones) {
      expect(zone.r).toBe(150);
      const junction = TOWN_JUNCTIONS.find((j) => `zone_${j.id}` === zone.id);
      expect(junction, zone.id).toBeDefined();
      expect([zone.x, zone.y]).toEqual([junction!.x, junction!.y]);
    }
    const { crossings } = busNetworkAuditReport();
    for (const crossing of crossings) {
      expect(net.zones.some((z) => z.id === `zone_${crossing.slice(crossing.lastIndexOf('→ ') + 2)}`), crossing).toBe(true);
    }
    const pairs = new Set(crossings.map((c) => c.replace(/ @ \([^)]*\)/, '')));
    // 1 路左转横穿 2 路直行（东南、中东两个路口）；出库与回库在底街中央路口交叉
    expect([...pairs].some((p) => p.startsWith('bus_1.loop × bus_2.loop') && p.endsWith('j_middle_east'))).toBe(true);
    expect([...pairs].some((p) => p.startsWith('bus_1.loop × bus_2.loop') && p.endsWith('j_south_east'))).toBe(true);
    expect([...pairs].some((p) => p.startsWith('bus_1.depotOut × bus_1.depotIn') && p.endsWith('j_bottom_center'))).toBe(true);
    const center = TOWN_JUNCTIONS.find((j) => j.id === 'j_bottom_center')!;
    expect(net.routes.bus_1.depotIn.pts.some((p) =>
      Math.abs(p.x - (center.x - BUS_LANE_OFFSET)) < 1 && Math.abs(p.y - center.y) < 5)).toBe(true);
    // 停站的车（车身前后各半车长）不会伸进任何冲突区，停站的 8 秒不会占着路口
    for (const id of ROUTES) {
      for (const { stopId, s } of net.routes[id].stops) {
        const p = net.routes[id].loop.pointAt(s);
        for (const zone of [...net.zones, net.gateZone]) {
          expect(Math.hypot(p.x - zone.x, p.y - zone.y) - zone.r, `${id} 在 ${stopId} 停站时压进 ${zone.id}`).toBeGreaterThan(BUS_VEHICLE.length / 2);
        }
      }
    }
  });

  it('车库冲突区盖住连接道和两头转弯扫过的车道（同一时间只允许一辆车进出车库）', () => {
    const zone = net.gateZone;
    expect(zone.id).toBe('gate');
    expect(zone.x).toBe(BUS_DEPOT_SEED.gate.x);
    expect(zone.y).toBe(BUS_DEPOT_DRIVEWAY.y + BUS_DEPOT_DRIVEWAY.h);
    expect(net.zones.some((z) => z.id === zone.id)).toBe(false);
    for (const id of ROUTES) {
      const route = net.routes[id];
      const inDriveway = (x: number, y: number): boolean =>
        x >= BUS_DEPOT_DRIVEWAY.x && x <= BUS_DEPOT_DRIVEWAY.x + BUS_DEPOT_DRIVEWAY.w && y <= BUS_DEPOT_DRIVEWAY.y + BUS_DEPOT_DRIVEWAY.h;
      // 出库：从出入口走完连接道、再走完汇入车流的转弯弧，这一段全程在冲突区里
      const out = route.depotOut;
      let ahead = 0;
      while (ahead < out.length && inDriveway(out.pointAt(ahead).x, out.pointAt(ahead).y)) ahead += 4;
      expect(ahead, `${id} 出库穿过连接道`).toBeGreaterThan(100);
      while (ahead < out.length && Math.abs(Math.cos(out.pointAt(ahead).heading)) < 0.99999) ahead += 2;
      const merged = out.pointAt(ahead);
      // 右转汇入西行车道（北侧行车道），不横穿对向的东行车道
      expect(Math.abs(merged.y - (SOUTH_RESIDENTIAL_Y - BUS_LANE_OFFSET)), `${id} 出库汇入西行车道`).toBeLessThan(1);
      expect(Math.abs(Math.abs(merged.heading) - Math.PI), `${id} 出库汇入后朝西`).toBeLessThan(0.02);
      for (let s = 0; s <= ahead; s += 10) {
        const p = out.pointAt(Math.min(s, ahead));
        expect(Math.hypot(p.x - zone.x, p.y - zone.y), `${id} 出库 (${p.x.toFixed(0)},${p.y.toFixed(0)}) 不在车库冲突区里`).toBeLessThan(zone.r);
      }
      // 回库：从终点往回走过出入口通道（朝北的直线）、再走过左转圆弧，就是刚离开东行车道的那一点：它也在冲突区里，
      // 出库的车开到这里之前就得能停下来等
      const back = route.depotIn;
      let behind = back.length;
      while (behind > 0 && inDriveway(back.pointAt(behind).x, back.pointAt(behind).y)) behind -= 2;
      expect(back.length - behind, `${id} 回库穿过连接道`).toBeGreaterThan(100);
      while (behind > 0 && Math.abs(Math.cos(back.pointAt(behind).heading)) < 0.99999) behind -= 2;
      const start = back.pointAt(behind);
      close(start.y, SOUTH_RESIDENTIAL_Y + BUS_LANE_OFFSET - BUS_LEFT_INSET, 1);
      expect(start.y - SOUTH_RESIDENTIAL_Y - BUS_VEHICLE.width / 2).toBeGreaterThan(0);
      expect(start.x, `${id} 回库转弯前还在东行车道上`).toBeLessThan(BUS_DEPOT_SEED.gate.x - BUS_VEHICLE.width);
      expect(Math.hypot(start.x - zone.x, start.y - zone.y), `${id} 回库转弯前`).toBeLessThan(zone.r);
    }
  });

  it('无阻碍跑一圈的用时：比「里程 ÷ 最高车速 + 最短停站」长（真实圈只会更久），比全程按弯道车速跑短', () => {
    for (const id of ROUTES) {
      const route = net.routes[id];
      expect(route.loopTravelMs, id).toBeGreaterThan(BUS_DRIVER_MIN_LOOP_MS[id]);
      const upper = (route.loop.length / BUS_VEHICLE.vCurve) * 1000 + route.stops.length * BUS_VEHICLE.dwellMinMs;
      expect(route.loopTravelMs, id).toBeLessThan(upper);
      expect(route.loopTravelMs).toBeGreaterThan(150_000);
      expect(route.loopTravelMs).toBeLessThan(240_000);
    }
  });

  it('审计不过的路线不开通：种子里的转向写错，编译就抛错并指出是哪一段', () => {
    const seeds = BUS_LOOP_LEG_SEEDS.bus_1 as unknown as Array<{ turn?: string }>;
    const original = seeds[0]!.turn;
    try {
      seeds[0]!.turn = 'left';
      expect(() => compileBusNetwork(buildTownRoadNetwork())).toThrowError(/bus_1 环线 第 1 段接到第 2 段（outer → south）: 种子写的是左转/);
      expect(busNetworkAuditReport().problems.some((p) => p.includes('bus_1 环线 第 1 段接到第 2 段'))).toBe(true);
    } finally {
      seeds[0]!.turn = original;
    }
    expect(compileBusNetwork(buildTownRoadNetwork()).routes.bus_1.audit.ok).toBe(true);
  });

  it('调试图：两条线路、8 个站、冲突区都画在图上，审计通过时图上没有问题', () => {
    const svg = busNetworkDebugSvg();
    expect(svg.startsWith('<svg')).toBe(true);
    expect(svg.indexOf('<svg', 1), '只有一层 svg').toBe(-1);
    expect(svg.endsWith('</svg>')).toBe(true);
    for (const seed of BUS_ROUTE_SEEDS) expect(svg).toContain(`stroke="${seed.color}"`);
    for (const seed of BUS_STOP_SEEDS) expect(svg).toContain(`>${seed.en}</text>`);
    for (const zone of [...net.zones, net.gateZone]) expect(svg).toContain(`>${zone.id}</text>`);
    expect(svg).not.toContain('压出可行驶面');
    expect(svg).not.toContain('接不上');
  });

  it('DOC48_REPORT：打印里程、用时、分段和冲突区（排错用）', () => {
    if (!process.env.DOC48_REPORT) return;
    const lines: string[] = [];
    for (const id of ROUTES) {
      const route = net.routes[id];
      lines.push(
        `${id} ${route.en}：环线 ${route.loop.length.toFixed(0)}，无阻碍一圈 ${(route.loopTravelMs / 1000).toFixed(1)}s，` +
          `出库 ${route.depotOut.length.toFixed(0)}，回库 ${route.depotIn.length.toFixed(0)}（从环线 s=${route.depotInFromS.toFixed(0)} 离开），` +
          `最小转弯半径 ${route.audit.minRadius.toFixed(1)}`,
      );
      lines.push(`  站：${route.stops.map((s) => `${s.stopId}@${s.s.toFixed(0)}`).join('  ')}`);
      lines.push(`  分段：${route.legs.map((l) => `${l.kind}:${l.roadId}${l.turn ? `(${l.turn})` : ''}=${l.length.toFixed(0)}`).join('  ')}`);
    }
    lines.push(`冲突区：${net.zones.map((z) => `${z.id} r=${z.r}`).join('  ')}；车库：${net.gateZone.id} r=${net.gateZone.r}`);
    const tally = new Map<string, number>();
    for (const crossing of busNetworkAuditReport().crossings) {
      const key = crossing.replace(/ @ \([^)]*\)/, '');
      tally.set(key, (tally.get(key) ?? 0) + 1);
    }
    for (const [key, count] of tally) lines.push(`  相撞：${key} × ${count}`);
    for (let i = 0; i < 4; i += 1) lines.push(`车位 ${i + 1}：${net.depot.slotOut(i).length.toFixed(1)}`);
    console.log(lines.join('\n'));
  });
});
