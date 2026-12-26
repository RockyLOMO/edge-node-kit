/**
 * 48 号 §4.2 / §5 / §11：公交车辆状态机（busSim.ts）。
 * 用手搭路网构造冲突、控制时钟；最后以真实小镇路网覆盖四辆车发车、到站和回库。
 */
import { describe, expect, it } from 'vitest';
import type { BusConflictZone, BusId, BusSimActor, BusSimEvent, BusStopId, BusVehicleState } from '../../../src/core/scene/bus_company/busContracts';
import { BUS_FLEET_SEEDS, BUS_MIN_HEADWAY_MS, BUS_SERVICE, BUS_VEHICLE, busBodyAt } from '../../../src/core/scene/bus_company/busContracts';
import { overlaps } from '../../../src/core/scene/navigation/collision';
import { compileBusNetwork } from '../../../src/core/scene/bus_company/busRoutes';
import { createBusSim, type BusSimHandle } from '../../../src/core/scene/bus_company/busSim';
import {
  EXIT_S1,
  EXIT_S2,
  FIXTURE_GATE_ZONE,
  FIXTURE_JUNCTION_ZONE,
  FIXTURE_STOP_XY,
  JUNCTION,
  LOOP1_LENGTH,
  LOOP2_LENGTH,
  fixtureNetwork,
  localAt,
} from '../helpers/busSimFixture';

/** 测试里车号一律写 string（含 nope 这种不存在的车）：把接口里的 BusId 参数放宽成 string，返回值不变 */
type Loose<T> = T extends (...args: infer A) => infer R
  ? (...args: { [I in keyof A]: A[I] extends BusId ? string : A[I] }) => R
  : T;
type Sim = { [K in keyof BusSimHandle]: Loose<BusSimHandle[K]> };
type ZoneList = readonly BusConflictZone[];

/** 注入的时钟：当地 10:30，营运中 */
const T0 = localAt(10, 30);
const HALF = BUS_VEHICLE.length / 2;
const WIDTH = BUS_VEHICLE.width;
/**
 * 大多数用例用短发车间隔：圈时（40–60 秒）比 180 秒的默认间隔短得多，默认值下每辆车会在首站等好几分钟，
 * 那样车几乎不动。headwayMs 传 null 才用默认值（专门的发车间隔用例）。
 */
const SHORT_HEADWAY = 20_000;

function makeSim(opts: { nowMs?: number; headwayMs?: number | null; handoverTimeoutMs?: number; zones?: ZoneList } = {}): Sim {
  return createBusSim({
    network: fixtureNetwork({ zones: opts.zones }),
    nowMs: opts.nowMs ?? T0,
    headwayMs: opts.headwayMs === undefined ? SHORT_HEADWAY : (opts.headwayMs ?? undefined),
    handoverTimeoutMs: opts.handoverTimeoutMs,
  }) as unknown as Sim;
}

/** 以固定帧长推进 ms 毫秒，返回全部事件 */
function run(sim: Sim, ms: number, actors: readonly BusSimActor[] = [], dt = 16): BusSimEvent[] {
  const out: BusSimEvent[] = [];
  for (let t = 0; t < ms; t += dt) out.push(...sim.step(dt, actors));
  return out;
}

/** 推进到谓词满足为止（最多 maxMs 毫秒）；超时返回 null */
function until(sim: Sim, pred: () => boolean, maxMs: number, actors: readonly BusSimActor[] = [], dt = 16): BusSimEvent[] | null {
  const out: BusSimEvent[] = [];
  if (pred()) return out;
  for (let t = 0; t < maxMs; t += dt) {
    out.push(...sim.step(dt, actors));
    if (pred()) return out;
  }
  return null;
}

function bus(sim: Sim, id: string): BusVehicleState {
  const v = sim.vehicle(id as never);
  if (!v) throw new Error(`no vehicle ${id}`);
  return v;
}

/** 点在车身坐标系里的（沿车身、横向）偏移 */
function local(v: BusVehicleState, x: number, y: number): { along: number; lateral: number } {
  const c = Math.cos(v.heading);
  const s = Math.sin(v.heading);
  const dx = x - v.x;
  const dy = y - v.y;
  return { along: dx * c + dy * s, lateral: -dx * s + dy * c };
}

/** 点到车身矩形（中心 v.x/v.y、朝向 v.heading）的最短距离；0 = 压在车身里 */
function bodyGap(v: BusVehicleState, x: number, y: number): number {
  const p = local(v, x, y);
  const a = Math.max(0, Math.abs(p.along) - HALF);
  const b = Math.max(0, Math.abs(p.lateral) - WIDTH / 2);
  return Math.hypot(a, b);
}

/** 从 a 沿 b 的朝向量走到 b 的车头所在车道点：用于把行人放到某辆车正前方 along 处 */
function ahead(v: BusVehicleState, along: number, lateral = 0): BusSimActor {
  const c = Math.cos(v.heading);
  const s = Math.sin(v.heading);
  return { x: v.x + c * (HALF + along) - s * lateral, y: v.y + s * (HALF + along) + c * lateral, kind: 'npc' };
}

function atStop(events: readonly BusSimEvent[], busId: string, type: BusSimEvent['type']): BusSimEvent[] {
  return events.filter((e) => 'busId' in e && e.busId === busId && e.type === type);
}

describe('48 号 busSim：手搭路网自检', () => {
  it('环线长度、采样间距、站点里程和种子对得上', () => {
    const net = fixtureNetwork();
    expect(net.routes.bus_1.loop.length).toBeCloseTo(LOOP1_LENGTH, 6);
    expect(net.routes.bus_2.loop.length).toBeCloseTo(LOOP2_LENGTH, 6);
    for (const route of Object.values(net.routes)) {
      for (const path of [route.loop, route.depotOut, route.depotIn]) {
        for (let i = 1; i < path.cum.length; i++) expect(path.cum[i] - path.cum[i - 1]).toBeLessThanOrEqual(6);
      }
      for (const [i, stop] of route.stops.entries()) {
        const p = route.loop.pointAt(stop.s);
        const xy = FIXTURE_STOP_XY[stop.stopId];
        expect(Math.hypot(p.x - xy.x, p.y - xy.y)).toBeLessThan(1e-6);
        expect(stop.s).toBeGreaterThan(i === 0 ? -1 : route.stops[i - 1].s);
      }
    }
    expect(net.routes.bus_1.depotInFromS).toBe(EXIT_S1);
    expect(net.routes.bus_2.depotInFromS).toBe(EXIT_S2);
    expect(EXIT_S1).toBeGreaterThan(1700);
    expect(EXIT_S2).toBeGreaterThan(2550);
    expect(FIXTURE_GATE_ZONE.r).toBe(FIXTURE_JUNCTION_ZONE.r + 80);
  });

  it('出库路的终点与环线 s=0 同向、同一点；回库点在最后一个站之后', () => {
    const net = fixtureNetwork();
    for (const route of Object.values(net.routes)) {
      const end = route.depotOut.pointAt(route.depotOut.length);
      const start = route.loop.pointAt(0);
      expect(Math.hypot(end.x - start.x, end.y - start.y)).toBeLessThan(1e-6);
      expect(Math.abs(end.heading - start.heading)).toBeLessThan(1e-9);
      expect(route.depotInFromS).toBeGreaterThan(route.stops[route.stops.length - 1].s);
      expect(route.depotInFromS).toBeLessThan(route.loop.length);
      // 回库路的起点落在环线的回库点上
      const fromLoop = route.loop.pointAt(route.depotInFromS);
      const fromIn = route.depotIn.pointAt(0);
      expect(Math.hypot(fromLoop.x - fromIn.x, fromLoop.y - fromIn.y)).toBeLessThan(1e-6);
    }
    expect(BUS_SERVICE.openMinute).toBe(420);
    expect(BUS_MIN_HEADWAY_MS).toBe(180_000);
  });
});

describe('48 号 busSim：按绝对时间的基线（reset）', () => {
  function slotOf(id: string) {
    const seed = BUS_FLEET_SEEDS.find((f) => f.id === id)!;
    return { seed, slot: fixtureNetwork().depot.slots[seed.depotSlot] };
  }

  function expectParked(v: BusVehicleState) {
    const { seed, slot } = slotOf(v.id);
    expect(v.phase).toBe('parked');
    expect(v.speed).toBe(0);
    expect(v.doorOpen).toBe(false);
    expect(v.atStop).toBeNull();
    expect(v.x).toBe(slot.x);
    expect(v.y).toBe(slot.y);
    expect(v.heading).toBe(slot.heading);
    expect(v.riders).toEqual([]);
    expect(v.routeId).toBe(seed.route);
  }

  it.each([
    ['06:59', 6, 59],
    ['22:00', 22, 0],
    ['23:59', 23, 59],
    ['00:00', 0, 0],
    ['05:59', 5, 59],
    ['06:00', 6, 0],
  ])('%s 发车前 / 打烊后：四辆车都 parked 在自己的车位上', (_label, h, m) => {
    const sim = makeSim({ nowMs: localAt(h, m) });
    expect(sim.vehicles).toHaveLength(4);
    for (const v of sim.vehicles) expectParked(v);
    expect(sim.isServiceOpen()).toBe(false);
  });

  it('07:00 整：只有 bus_101 刚出库，另外三辆还在车位上', () => {
    const sim = makeSim({ nowMs: localAt(7, 0) });
    const first = bus(sim, 'bus_101');
    expect(first.phase).toBe('cruise');
    expect(first.nextStop).toBe('bus_magic');
    expectParked(bus(sim, 'bus_102'));
    expectParked(bus(sim, 'bus_201'));
    expectParked(bus(sim, 'bus_202'));
    expect(sim.isServiceOpen()).toBe(true);
  });

  it.each([
    ['10:30', 10, 30],
    ['21:59', 21, 59],
  ])('%s 营运中：四辆车都在线，位置落在自己的路径上', (_label, h, m) => {
    const sim = makeSim({ nowMs: localAt(h, m) });
    const net = fixtureNetwork();
    expect(sim.isServiceOpen()).toBe(true);
    for (const v of sim.vehicles) {
      expect(['cruise', 'approach', 'boarding', 'depart']).toContain(v.phase);
      expect(v.speed).toBeLessThanOrEqual(BUS_VEHICLE.vMax);
      const route = net.routes[v.routeId];
      let best = Infinity;
      for (const p of route.loop.pts) best = Math.min(best, Math.hypot(p.x - v.x, p.y - v.y));
      // 采样点间距 ≤ 5：车身中心离最近的采样点最多半个间距
      expect(best, `${v.id} 应该在环线上`).toBeLessThan(2.6);
      if (v.phase === 'boarding') {
        const p = route.loop.pointAt(route.stops.find((s) => s.stopId === v.atStop)!.s);
        expect(Math.hypot(p.x - v.x, p.y - v.y)).toBeLessThan(BUS_VEHICLE.stopTolerance);
        expect(v.doorOpen).toBe(true);
        expect(v.speed).toBe(0);
      } else expect(v.doorOpen).toBe(false);
    }
  });

  it('07:01 / 07:03 / 07:04 各有一辆车按发车时间出库', () => {
    const sim = makeSim({ nowMs: localAt(7, 1, 30) });
    expectParked(bus(sim, 'bus_102'));
    expectParked(bus(sim, 'bus_202'));
    expect(bus(sim, 'bus_101').phase).not.toBe('parked');
    expect(bus(sim, 'bus_201').phase).not.toBe('parked');
  });
});

describe('48 号 busSim：无阻碍连跑', () => {
  it('6 分钟内按站序到站、开门、关门、离站，速度不超限，整圈事件照发', () => {
    const sim = makeSim();
    const net = fixtureNetwork();
    const arrivals = new Map<string, BusStopId[]>();
    const loops: string[] = [];
    const phases = new Set<string>();
    const maxSpeed = new Map<string, number>();
    const yields: string[] = [];
    const flow: string[] = [];
    let resumes = 0;
    for (let t = 0; t < 360_000; t += 16) {
      for (const e of sim.step(16, [])) {
        if (e.type === 'yield' || e.type === 'resume' || e.type === 'arrive') flow.push(`${Math.round(t / 1000)}s ${e.busId} ${e.type}${e.type === 'yield' ? `(${e.reason})` : e.type === 'arrive' ? `@${e.stopId}` : ''}`);
        if (e.type === 'arrive') arrivals.set(e.busId, [...(arrivals.get(e.busId) ?? []), e.stopId]);
        if (e.type === 'loop_complete') loops.push(e.busId);
        if (e.type === 'yield') yields.push(e.reason);
        if (e.type === 'resume') resumes++;
        if (e.type === 'stop_missed') throw new Error('NPC 司机不该有 stop_missed');
      }
      for (const v of sim.vehicles) {
        phases.add(v.phase);
        maxSpeed.set(v.id, Math.max(maxSpeed.get(v.id) ?? 0, v.speed));
        if (v.phase === 'boarding') expect(v.speed).toBe(0);
      }
    }
    // 没有行人：只会为前车、路口、车库让行；每次让行要么已经恢复，要么这辆车此刻还在让行
    expect(yields.every((r) => r === 'vehicle' || r === 'junction' || r === 'gate'), flow.join('\n')).toBe(true);
    expect(resumes, flow.join('\n')).toBeLessThanOrEqual(yields.length);
    expect(yields.length - resumes, flow.join('\n')).toBeLessThanOrEqual(4);
    for (const v of sim.vehicles) {
      const order = net.routes[v.routeId].stopOrder;
      const got = arrivals.get(v.id) ?? [];
      expect(got.length, `${v.id} 到站次数`).toBeGreaterThanOrEqual(12);
      for (let i = 1; i < got.length; i++) expect(order.indexOf(got[i])).toBe((order.indexOf(got[i - 1]) + 1) % order.length);
      expect(maxSpeed.get(v.id)).toBeGreaterThan(BUS_VEHICLE.vCurve);
      expect(maxSpeed.get(v.id)).toBeLessThanOrEqual(BUS_VEHICLE.vMax + 1e-6);
      expect(loops).toContain(v.id);
    }
    // 会为前车让行（前车停站时后车在同一个车道上等着），其余相位都会出现
    for (const p of ['cruise', 'approach', 'boarding', 'depart', 'slow', 'stopped']) expect(phases.has(p), p).toBe(true);
  });
});

/** 车身矩形到某个点的距离已经由 bodyGap 给出；这里是冲突区圆心到车身的距离 */
function zoneGap(v: BusVehicleState, zone: { x: number; y: number }): number {
  const p = local(v, zone.x, zone.y);
  return Math.hypot(Math.max(0, Math.abs(p.along) - HALF), Math.max(0, Math.abs(p.lateral) - WIDTH / 2));
}

/** 等 bus_101 离开 bus_market、在底边西行的直道（x ∈ 470..500）上巡航（离路口 J 和两头的站都远） */
function onBottomStreet(sim: Sim): boolean {
  const v = bus(sim, 'bus_101');
  return v.phase === 'cruise' && Math.abs(v.y - 2400) < 0.01 && v.x < 500 && v.x > 470 && Math.abs(v.heading - Math.PI) < 1e-6;
}

describe('48 号 busSim：行人 / 宠物 / 居民的安全让行', () => {
  it.each(['player', 'pet', 'npc'] as const)('%s 走进车道：减速停住、离人 ≥ 20，人走了 1 秒后才起步', (kind) => {
    const sim = makeSim();
    expect(until(sim, () => onBottomStreet(sim), 120_000)).not.toBeNull();
    const actor: BusSimActor = { ...ahead(bus(sim, 'bus_101'), 200), kind };
    let minGap = Infinity;
    const events: BusSimEvent[] = [];
    let t = 0;
    for (; t < 30_000 && bus(sim, 'bus_101').phase !== 'stopped'; t += 16) {
      events.push(...sim.step(16, [actor]));
      minGap = Math.min(minGap, bodyGap(bus(sim, 'bus_101'), actor.x, actor.y));
    }
    const stopped = bus(sim, 'bus_101');
    expect(stopped.phase).toBe('stopped');
    expect(stopped.speed).toBe(0);
    expect(stopped.braking).toBe(true);
    expect(minGap).toBeGreaterThanOrEqual(20);
    // 人正好在车道上：沿路方向上离车头 ≥ 24
    expect(bodyGap(stopped, actor.x, actor.y)).toBeGreaterThanOrEqual(BUS_VEHICLE.margin);
    expect(events.some((e) => e.type === 'yield' && e.reason === (kind === 'player' ? 'pedestrian' : kind))).toBe(true);
    expect(events.some((e) => e.type === 'resume')).toBe(false);
    // 人站着不动：一直等
    run(sim, 6000, [actor]);
    expect(bus(sim, 'bus_101').speed).toBe(0);
    expect(bus(sim, 'bus_101').phase).toBe('stopped');
    // 人离开：连续净空 1 秒后起步
    let waited = 0;
    const resumed: BusSimEvent[] = [];
    while (waited < 5000 && bus(sim, 'bus_101').speed === 0) {
      resumed.push(...sim.step(16, []));
      waited += 16;
    }
    expect(waited).toBeGreaterThanOrEqual(BUS_VEHICLE.clearMs - 16);
    expect(waited).toBeLessThan(BUS_VEHICLE.clearMs + 400);
    expect(resumed.some((e) => e.type === 'resume' && e.busId === 'bus_101')).toBe(true);
  });

  it('人已经站在制动距离以内：立即停住，一步都不往前走', () => {
    const sim = makeSim();
    expect(until(sim, () => onBottomStreet(sim), 120_000)).not.toBeNull();
    const before = bus(sim, 'bus_101');
    const brakeDist = (before.speed * before.speed) / (2 * BUS_VEHICLE.serviceBrake);
    // 在制动距离以内（全速制动也停不到 24 之外），但离车头仍有 ≥ 24
    const actor: BusSimActor = { ...ahead(before, brakeDist / 2 + 20), kind: 'player' };
    expect(brakeDist / 2 + 20).toBeLessThan(brakeDist);
    const events = sim.step(16, [actor]);
    const after = bus(sim, 'bus_101');
    expect(after.speed).toBe(0);
    expect(after.phase).toBe('stopped');
    expect(events.some((e) => e.type === 'yield' && e.reason === 'pedestrian')).toBe(true);
    expect(after.x).toBeCloseTo(before.x, 9);
    expect(after.y).toBeCloseTo(before.y, 9);
    expect(bodyGap(after, actor.x, actor.y)).toBeGreaterThanOrEqual(BUS_VEHICLE.margin);
  });

  it('随机游走的行人 + 忽大忽小的帧长（含 400 毫秒）：车身从不把 <20 的间距变得更小', () => {
    let seed = 20261211;
    const rnd = (): number => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
    let movingChecks = 0;
    for (let trial = 0; trial < 5; trial++) {
      const sim = makeSim({ nowMs: localAt(10, 30, trial * 9) });
      const target = trial % 2 ? 'bus_201' : 'bus_101';
      expect(until(sim, () => bus(sim, target).phase === 'cruise', 60_000)).not.toBeNull();
      // 会乱走的行人：位置每帧自己改，所以不用只读的 BusSimActor 类型
      const actors: { x: number; y: number; kind: 'player' | 'pet' | 'npc' }[] = [];
      for (let i = 0; i < 4; i++) {
        actors.push(ahead(bus(sim, target), 140 + i * 160, (rnd() - 0.5) * 140));
      }
      const walk = actors.map(() => ({ vx: (rnd() - 0.5) * 260, vy: (rnd() - 0.5) * 260 }));
      for (let t = 0; t < 30_000; ) {
        const dt = t % 1900 < 500 ? 400 : 8 + Math.floor(rnd() * 43);
        for (let i = 0; i < actors.length; i++) {
          if (rnd() < 0.06) {
            walk[i].vx = (rnd() - 0.5) * 320;
            walk[i].vy = (rnd() - 0.5) * 320;
          }
          actors[i].x += (walk[i].vx * dt) / 1000;
          actors[i].y += (walk[i].vy * dt) / 1000;
        }
        const before = sim.vehicles.map((v) => actors.map((a) => bodyGap(v, a.x, a.y)));
        const pose = sim.vehicles.map((v) => [v.x, v.y] as const);
        sim.step(dt, actors);
        sim.vehicles.forEach((v, k) => {
          if (Math.hypot(v.x - pose[k][0], v.y - pose[k][1]) <= 1e-9) return;
          movingChecks++;
          actors.forEach((a, i) => {
            // 车动了：离任何人的距离不能低于 20，也不能比动车之前更近（人自己撞上停着的车不算车的问题）
            expect(bodyGap(v, a.x, a.y), `${v.id} trial ${trial} t=${t}`).toBeGreaterThanOrEqual(Math.min(20, before[k][i]) - 1e-6);
          });
        });
        t += dt;
      }
    }
    expect(movingChecks).toBeGreaterThan(1000);
  });

  it('单次 step 超过 250 毫秒只按 250 毫秒走；子步相同则轨迹完全一致', () => {
    const a = makeSim();
    const b = makeSim();
    const c = makeSim();
    const d = makeSim();
    const start = a.vehicles.map((v) => ({ x: v.x, y: v.y }));
    for (let i = 0; i < 60; i++) {
      a.step(400, []);
      b.step(250, []);
      c.step(100, []);
      d.step(16, []);
    }
    for (const id of ['bus_101', 'bus_102', 'bus_201', 'bus_202']) {
      // a：60 × 400 毫秒被夹到每帧 250 毫秒；b：每帧 250 毫秒 → 轨迹完全一致
      expect(Math.hypot(bus(a, id).x - bus(b, id).x, bus(a, id).y - bus(b, id).y)).toBeLessThan(1e-9);
      expect(bus(a, id).speed).toBeCloseTo(bus(b, id).speed, 9);
      expect(bus(d, id).speed).toBeGreaterThanOrEqual(0);
    }
    expect(a.vehicles.some((v, i) => Math.hypot(v.x - start[i].x, v.y - start[i].y) > 1)).toBe(true);
    // 直接看停站计时：一帧 400 毫秒只走 250 毫秒
    const s = makeSim();
    const stillBoarding = (v: BusVehicleState) => v.phase === 'boarding' && v.dwellLeftMs > 400;
    expect(until(s, () => s.vehicles.some(stillBoarding), 60_000)).not.toBeNull();
    const dwelling = s.vehicles.find(stillBoarding)!;
    const left = dwelling.dwellLeftMs;
    s.step(400, []);
    expect(left - dwelling.dwellLeftMs).toBeCloseTo(250, 6);
    expect(dwelling.phase).toBe('boarding');
  });
});

/** 两车完整矩形的净距：相交即零，否则取双方四角到另一辆车矩形的最小距离。 */
function busGap(a: BusVehicleState, b: BusVehicleState): number {
  const first = busBodyAt(a), second = busBodyAt(b);
  if (overlaps(first, second)) return 0;
  let gap = Infinity;
  for (const p of first.points) gap = Math.min(gap, bodyGap(b, p.x, p.y));
  for (const p of second.points) gap = Math.min(gap, bodyGap(a, p.x, p.y));
  return gap;
}

/** 等到有一辆车（或指定的车）停站开门，返回它的 id */
function waitBoarding(sim: Sim, id?: string): string {
  let found = '';
  const ok = until(sim, () => {
    const v = sim.vehicles.find((x) => x.phase === 'boarding' && (id === undefined || x.id === id));
    if (!v) return false;
    found = v.id;
    return true;
  }, 120_000);
  expect(ok).not.toBeNull();
  return found;
}

/** 车身中心离某条路径的最近采样点不到 3 */
function onPath(v: BusVehicleState, path: { pts: ReadonlyArray<{ x: number; y: number }> }): boolean {
  return path.pts.some((p) => Math.hypot(p.x - v.x, p.y - v.y) < 3);
}

const westbound = (v: BusVehicleState, lo: number, hi: number): boolean =>
  Math.abs(v.y - 2400) < 0.01 && Math.abs(v.heading - Math.PI) < 1e-6 && v.x > lo && v.x < hi;

/** 冲突区圆心到车身的距离（zoneGap）不超过半径就算车身压在冲突区里 */
const inZone = (v: BusVehicleState, zone: { x: number; y: number; r: number }): boolean => zoneGap(v, zone) <= zone.r;

describe('48 号 busSim：前车、路口、车库', () => {
  const south = (v: BusVehicleState, lo: number, hi: number): boolean =>
    Math.abs(v.x - 1000) < 0.01 && Math.abs(v.heading - Math.PI / 2) < 1e-6 && v.y > lo && v.y < hi;

  it('同车道的前车：后车停在它车身后面 ≥ 24、不超车，前车走后才跟上来', () => {
    const sim = makeSim();
    // bus_101 刚离开首站 bus_magic 南下：把它留在这条只有 bus_1 走的路段上（离路口 J 还远）
    expect(until(sim, () => bus(sim, 'bus_101').phase === 'cruise' && south(bus(sim, 'bus_101'), 2010, 2060), 120_000)).not.toBeNull();
    const actor = ahead(bus(sim, 'bus_101'), 110);
    const leader = bus(sim, 'bus_101');
    const follower = (): BusVehicleState => bus(sim, 'bus_102');
    const gapBehind = (): number => leader.y - follower().y - BUS_VEHICLE.length;
    const following = (): boolean => {
      const f = follower();
      return south(f, 1700, 2000) && f.speed === 0 && f.atStop === null && Math.abs(local(leader, f.x, f.y).lateral) < 0.5 && gapBehind() >= 20 && gapBehind() <= 80;
    };
    const events = until(sim, following, 120_000, [actor]);
    expect(events).not.toBeNull();
    // 跟上来之前的让行不计；最后是为了等前车
    const yields = atStop(events!, 'bus_102', 'yield');
    expect(yields.length).toBeGreaterThanOrEqual(1);
    expect(yields[yields.length - 1]).toEqual(expect.objectContaining({ reason: 'vehicle' }));
    expect(leader.phase).toBe('stopped');
    let minGap = Infinity;
    for (let t = 0; t < 6000; t += 16) {
      sim.step(16, [actor]);
      minGap = Math.min(minGap, gapBehind());
    }
    expect(minGap).toBeGreaterThanOrEqual(BUS_VEHICLE.margin - 0.01);
    expect(minGap).toBeLessThanOrEqual(60);
    expect(follower().speed).toBe(0);
    // 前车走后：后车跟上来，两车同在这条直道上时车身间距始终 ≥ 24
    let followMin = Infinity;
    let moved = false;
    for (let t = 0; t < 12_000; t += 16) {
      sim.step(16, []);
      const f = follower();
      moved ||= f.speed > 0;
      if (south(f, 1500, 2400) && south(leader, 1500, 2400) && leader.y > f.y) followMin = Math.min(followMin, gapBehind());
    }
    expect(moved).toBe(true);
    expect(followMin).toBeGreaterThanOrEqual(BUS_VEHICLE.margin - 0.01);
  });

  it('路口 J：同时只放一辆车进去；被连续占用超过 8 秒后按 busId 字典序放行——后到的小号车先走', () => {
    const sim = makeSim();
    const J = FIXTURE_JUNCTION_ZONE;
    const inJ = (id: string): boolean => inZone(bus(sim, id), J);
    const toJ2 = (id: string): number => (1300 - bus(sim, id).s + LOOP2_LENGTH) % LOOP2_LENGTH;
    const trace: string[] = [];
    const snap = (label: string): void => {
      trace.push(`${label} ` + sim.vehicles.map((v) => `${v.id} ${v.x.toFixed(0)},${v.y.toFixed(0)} ${v.phase} v=${v.speed.toFixed(0)}`).join(' | '));
    };
    // ① 第一辆过了首站的 bus_1 线车（s1）在路口北面的停车线上停下：它驶近时已经预约了路口，但车身没进路口
    let s1 = '';
    expect(
      until(sim, () => {
        for (const id of ['bus_101', 'bus_102']) {
          if (bus(sim, id).phase === 'cruise' && south(bus(sim, id), 1960, 2010)) {
            s1 = id;
            return true;
          }
        }
        return false;
      }, 90_000),
    ).not.toBeNull();
    const b1 = s1 === 'bus_101' ? 'bus_102' : 'bus_101';
    const lineActor = { x: JUNCTION.x, y: JUNCTION.y - J.r, kind: 'npc' as const };
    const lineOffset = J.r + HALF + BUS_VEHICLE.margin + 4;
    const waitingY = JUNCTION.y - lineOffset;
    const waitingX = JUNCTION.x + lineOffset;
    expect(until(sim, () => south(bus(sim, s1), waitingY - 10, waitingY + 10) && bus(sim, s1).speed === 0, 30_000, [lineActor])).not.toBeNull();
    expect(inJ(s1)).toBe(false);
    // ② 同线另一辆（b1）排在它后面
    expect(
      until(sim, () => {
        const o = bus(sim, b1);
        return o.speed === 0 && o.atStop === null && south(o, 1600, 2160) && o.y < bus(sim, s1).y;
      }, 120_000, [lineActor]),
    ).not.toBeNull();
    // ③ bus_2 线先到的那辆（a，车号比 bus_1 线的大）来到路口东面的停车点等着（它已经停过 bus_company）
    const a = toJ2('bus_201') < toJ2('bus_202') ? 'bus_201' : 'bus_202';
    const waited = until(sim, () => westbound(bus(sim, a), waitingX - 18, waitingX + 32) && bus(sim, a).speed === 0 && bus(sim, a).atStop === null, 120_000, [lineActor]);
    expect(waited).not.toBeNull();
    expect(atStop(waited!, a, 'yield')).toEqual([expect.objectContaining({ reason: 'junction' })]);
    const xA = bus(sim, a).x;
    // ④ 没有车真的压在路口里：等多久都不放行，a 一直在停车线上
    run(sim, 20_000, [lineActor]);
    expect(inJ(a)).toBe(false);
    expect(bus(sim, a).x).toBeCloseTo(xA, 6);
    // ⑤ 挡路的人站到路口里；北面停车线上的车开进去被挡住——从它压进路口起开始计时
    const stuck = { x: JUNCTION.x - HALF - WIDTH, y: JUNCTION.y, kind: 'npc' as const };
    let tOcc = -1; // s1 的车身第一次压进路口（占用从这里开始计时）
    let tStop = -1;
    let tB = -1;
    let tBIn = -1;
    let minGap = Infinity;
    for (let u = 16; u <= 14_000; u += 16) {
      sim.step(16, [stuck]);
      if (u % 2000 < 16) snap(`u${u}`);
      const ids = [s1, b1, a];
      for (let p = 0; p < ids.length; p++) for (let q = p + 1; q < ids.length; q++) minGap = Math.min(minGap, busGap(bus(sim, ids[p]), bus(sim, ids[q])));
      if (tOcc < 0) {
        if (inJ(s1)) tOcc = u;
        continue;
      }
      if (tStop < 0) {
        if (bus(sim, s1).phase === 'stopped') tStop = u;
      } else expect(bus(sim, s1).phase).toBe('stopped');
      expect(inJ(s1)).toBe(true);
      if (tB < 0 && bus(sim, b1).speed === 0 && south(bus(sim, b1), waitingY - 10, waitingY + 10)) tB = u;
      const A = bus(sim, a);
      if (tBIn < 0) {
        if (inJ(b1)) tBIn = u;
        else if (u < tOcc + 7900) expect(inJ(b1), `b1 u=${u}`).toBe(false);
        expect(inJ(a), `a u=${u}`).toBe(false);
        expect(A.speed).toBe(0);
        expect(A.x).toBeCloseTo(xA, 6);
      } else if (u < tBIn + 2000) {
        // 小号车放进去了；先到的大号车还在原地等
        expect(inJ(a)).toBe(false);
        expect(A.speed).toBe(0);
        expect(A.x).toBeCloseTo(xA, 6);
      }
      if (tBIn >= 0 && u >= tBIn + 2000) break;
    }
    expect(tOcc, trace.join('\n')).toBeGreaterThan(0);
    expect(tStop, trace.join('\n')).toBeGreaterThan(tOcc);
    expect(tB, trace.join('\n')).toBeGreaterThan(tOcc);
    expect(tB, trace.join('\n')).toBeLessThan(tOcc + 5000);
    // 占用满 8 秒才放行：小号车在 8–10 秒之间压进路口，先到的大号车原地不动
    expect(tBIn, trace.join('\n')).toBeGreaterThanOrEqual(tOcc + 7900);
    expect(tBIn, trace.join('\n')).toBeLessThanOrEqual(tOcc + 10_000);
    expect(minGap, trace.join('\n')).toBeGreaterThanOrEqual(14);
    // ⑥ 挡路的人走了：三辆车先后通过路口，在 bus_market 前后排成一列
    let passed = false;
    for (let u = 16; u <= 60_000; u += 16) {
      sim.step(16, []);
      if (u % 3000 < 16) snap(`f${u}`);
      const pitch = BUS_VEHICLE.length + BUS_VEHICLE.margin;
      if (westbound(bus(sim, s1), 550, 650) && westbound(bus(sim, b1), 576 + pitch, 676 + pitch) &&
          westbound(bus(sim, a), 522 + 2 * pitch, 632 + 2 * pitch)) {
        passed = true;
        break;
      }
    }
    snap('end');
    expect(passed, trace.join('\n')).toBe(true);
  });


  it('车库出入口是严格互斥：前车堵在出入道里时，后车在自己的车位里等，不按超时放行', () => {
    const sim = makeSim({ nowMs: localAt(7, 0), headwayMs: null });
    const slot201 = fixtureNetwork().depot.slots[2];
    // bus_101 出库后被挡在出入道口（车身还压着车库冲突区）
    const stuck = { x: 640, y: 1500, kind: 'npc' as const };
    let inZoneCount = 0;
    let maxInZone = 0;
    const runFor = (ms: number, actors: readonly BusSimActor[]): void => {
      for (let t = 0; t < ms; t += 50) {
        sim.step(50, actors);
        inZoneCount = sim.vehicles.filter((v) => inZone(v, FIXTURE_GATE_ZONE)).length;
        maxInZone = Math.max(maxInZone, inZoneCount);
      }
    };
    runFor(100_000, [stuck]);
    expect(bus(sim, 'bus_101').phase).toBe('stopped');
    expect(inZone(bus(sim, 'bus_101'), FIXTURE_GATE_ZONE)).toBe(true);
    // 07:01:40：bus_201 到发车时间已经 40 秒（远超 8 秒），仍然停在车位里
    expect(bus(sim, 'bus_201').phase).toBe('ready');
    expect(bus(sim, 'bus_201').x).toBe(slot201.x);
    expect(bus(sim, 'bus_201').y).toBe(slot201.y);
    expect(bus(sim, 'bus_201').speed).toBe(0);
    runFor(60_000, [stuck]);
    expect(bus(sim, 'bus_201').y).toBe(slot201.y);
    expect(maxInZone).toBe(1);
    // 挡路的人走了：bus_101 驶离，车位让出后 bus_201 才出库
    runFor(4000, []);
    expect(bus(sim, 'bus_101').x).toBeGreaterThan(620);
    const started = until(sim, () => bus(sim, 'bus_201').y > slot201.y + 5, 20_000, []);
    expect(started).not.toBeNull();
    expect(maxInZone).toBe(1);
  });
});

describe('48 号 busSim：停站、车门与乘客', () => {
  it('每次到站都对准站位（≤ 4）、停稳开门；事件顺序永远是 arrive → doors_open → doors_close → depart', () => {
    const sim = makeSim();
    const net = fixtureNetwork();
    const rank: Record<string, number> = { arrive: 0, doors_open: 1, doors_close: 2, depart: 3 };
    const last = new Map<string, number>();
    // 按绝对时间重置时，正在停站的车已经发过 arrive / doors_open 了
    for (const v of sim.vehicles) if (v.phase === 'boarding') last.set(v.id, 1);
    let checked = 0;
    for (let t = 0; t < 150_000; t += 16) {
      for (const e of sim.step(16, [])) {
        if (e.type === 'arrive') {
          const v = bus(sim, e.busId);
          const route = net.routes[v.routeId];
          const p = route.loop.pointAt(route.stops.find((x) => x.stopId === e.stopId)!.s);
          expect(Math.hypot(p.x - v.x, p.y - v.y)).toBeLessThanOrEqual(BUS_VEHICLE.stopTolerance);
          expect(v.speed).toBe(0);
          expect(v.atStop).toBe(e.stopId);
          expect(v.phase).toBe('boarding');
          expect(v.doorOpen).toBe(true);
          checked++;
        } else if (e.type === 'depart') {
          expect(bus(sim, e.busId).doorOpen).toBe(false);
          expect(bus(sim, e.busId).speed).toBe(0);
        }
        if (e.type in rank) {
          expect(rank[e.type], `${e.busId} ${e.type} t=${t}`).toBe(((last.get(e.busId) ?? 3) + 1) % 4);
          last.set(e.busId, rank[e.type]);
        }
      }
    }
    expect(checked).toBeGreaterThan(20);
  });

  it('8 座：第 9 个上不去；同一个人不能上两次；只有停站开门时才能上车', () => {
    const sim = makeSim();
    const id = waitBoarding(sim);
    const v = (): BusVehicleState => bus(sim, id);
    expect(sim.board('nope', 'r1')).toEqual({ ok: false, reason: 'unknown_bus' });
    expect(sim.canBoard(id, v().atStop!).ok).toBe(true);
    expect(sim.canBoard(id, v().atStop === 'bus_market' ? 'bus_bank' : 'bus_market')).toEqual({ ok: false, reason: 'wrong_stop' });
    expect(sim.board(id, 'r1').ok).toBe(true);
    expect(sim.board(id, 'r1')).toEqual({ ok: false, reason: 'already_aboard' });
    for (let i = 2; i <= BUS_VEHICLE.seats; i++) expect(sim.board(id, `r${i}`).ok).toBe(true);
    expect(v().riders).toHaveLength(BUS_VEHICLE.seats);
    expect(sim.board(id, 'r9')).toEqual({ ok: false, reason: 'full' });
    expect(sim.canBoard(id, v().atStop!)).toEqual({ ok: false, reason: 'full' });
    expect(sim.riderBus('r5')).toBe(id);
    expect(sim.riderBus('nobody')).toBeNull();
    // 关了门就不能再上车
    expect(until(sim, () => v().phase !== 'boarding', 20_000)).not.toBeNull();
    expect(sim.board(id, 'r9')).toEqual({ ok: false, reason: 'doors_closed' });
    expect(sim.canBoard(id, v().atStop ?? 'bus_market')).toEqual({ ok: false, reason: 'doors_closed' });
  });

  it('在后面的站可以下车；到目的站没点下车也会自动下车，不会被拉走', () => {
    const sim = makeSim();
    const net = fixtureNetwork();
    const id = waitBoarding(sim);
    const order = net.routes[bus(sim, id).routeId].stopOrder;
    const at = order.indexOf(bus(sim, id).atStop as BusStopId);
    const next = order[(at + 1) % order.length];
    const later = order[(at + 2) % order.length];
    expect(sim.board(id, 'walker').ok).toBe(true);
    expect(sim.board(id, 'rider').ok).toBe(true);
    expect(sim.setRiderDestination(id, 'nobody', later)).toEqual({ ok: false, reason: 'not_aboard' });
    expect(sim.setRiderDestination(id, 'rider', 'bus_home_e')).toEqual({ ok: false, reason: 'not_on_route' });
    expect(sim.setRiderDestination(id, 'rider', later).ok).toBe(true);
    // 行驶中不能下车
    expect(until(sim, () => bus(sim, id).atStop === null, 30_000)).not.toBeNull();
    expect(sim.alight(id, 'walker')).toEqual({ ok: false, reason: 'doors_closed' });
    // 下一个站开门：walker 自己下车，rider 留在车上
    expect(until(sim, () => bus(sim, id).atStop === next && bus(sim, id).phase === 'boarding', 60_000)).not.toBeNull();
    expect(sim.alight(id, 'walker').ok).toBe(true);
    expect(bus(sim, id).riders).toEqual(['rider']);
    expect(sim.alight(id, 'walker')).toEqual({ ok: false, reason: 'not_aboard' });
    expect(sim.riderBus('walker')).toBeNull();
    // 到目的站：停留结束时还没下车 → 自动下车
    const events = until(sim, () => bus(sim, id).riders.length === 0, 90_000);
    expect(events).not.toBeNull();
    expect(events!.filter((e) => e.type === 'auto_alight')).toEqual([{ type: 'auto_alight', busId: id, stopId: later, riderId: 'rider' }]);
    expect(bus(sim, id).atStop).toBe(later);
  });

  it('满站时乘客和座位留在车内，先让下客，释放后在同一开门期重试，不延长停站', () => {
    const sim = makeSim();
    const id = waitBoarding(sim);
    const v = bus(sim, id);
    const order = fixtureNetwork().routes[v.routeId].stopOrder;
    const next = order[(order.indexOf(v.atStop!) + 1) % order.length];
    for (const name of ['npc', 'passenger']) {
      expect(sim.board(id, name).ok).toBe(true);
      expect(sim.setRiderDestination(id, name, next, name === 'npc' ? 'open' : 'dwell').ok).toBe(true);
    }
    const checks: string[] = [];
    let free = false;
    sim.setLandingGuard((vehicle, rider, commit, nearby) => {
      expect(vehicle).toMatchObject({ doorOpen: true, speed: 0, phase: 'boarding', atStop: next });
      checks.push([rider, commit, nearby].join('/'));
      return free;
    });
    expect(until(sim, () => v.atStop === next && v.doorOpen, 90_000)).not.toBeNull();
    expect(checks).toEqual(['passenger/false/false', 'npc/true/false']);
    expect(v.riders).toEqual(['npc', 'passenger']);
    expect(sim.board(id, 'other')).toEqual({ ok: false, reason: 'alighting' });
    expect(sim.canBoard(id, next).ok).toBe(false);
    run(sim, 200);
    expect(checks).toHaveLength(2);
    free = true;
    const released = run(sim, 100);
    expect(checks.slice(2)).toEqual(['passenger/false/true', 'npc/true/true']);
    expect(released.filter(e => e.type === 'auto_alight')).toEqual([
      { type: 'auto_alight', riderId: 'npc', busId: id, stopId: next },
    ]);
    expect(v.riders).toEqual(['passenger']);
    expect(sim.canBoard(id, next).ok).toBe(true);
    expect(v.dwellLeftMs).toBeLessThan(BUS_VEHICLE.dwellMinMs);
    const events = run(sim, BUS_VEHICLE.dwellMinMs - 300);
    expect(events.filter(e => e.type === 'auto_alight')).toEqual([
      { type: 'auto_alight', riderId: 'passenger', busId: id, stopId: next },
    ]);
    expect(v.doorOpen).toBe(false);
    expect(sim.riderBus('passenger')).toBeNull();
  });

  it.each([false, true])('关门前最后一刻被占不弹射，保留到下次合法停站，回库中=%s', returning => {
    const sim = makeSim();
    const id = waitBoarding(sim);
    const v = bus(sim, id);
    const order = fixtureNetwork().routes[v.routeId].stopOrder;
    const nextIndex = (order.indexOf(v.atStop!) + 1) % order.length;
    const next = order[nextIndex];
    expect(sim.board(id, 'passenger').ok).toBe(true);
    expect(sim.setRiderDestination(id, 'passenger', next).ok).toBe(true);
    let free = true;
    sim.setLandingGuard(() => free);
    expect(until(sim, () => v.atStop === next && v.doorOpen, 90_000)).not.toBeNull();
    free = false;
    if (returning) expect(sim.requestDepotHandover(id).ok).toBe(true);
    const closed = run(sim, BUS_VEHICLE.dwellMinMs);
    expect(closed.some(e => e.type === 'auto_alight')).toBe(false);
    expect(v.doorOpen).toBe(false);
    expect(v.riders).toEqual(['passenger']);
    expect(sim.riderBus('passenger')).toBe(id);
    free = true;
    const stop = returning ? order[(nextIndex + 1) % order.length] : next;
    const departed = until(sim, () => !v.atStop, 20_000);
    expect(departed?.some(e => e.type === 'depart' && e.busId === id && e.stopId === next)).toBe(true);
    expect(sim.riderBus('passenger')).toBe(id);
    const opened = until(sim, () => v.atStop === stop && v.doorOpen, 240_000);
    expect(opened?.some(e => e.type === 'doors_open' && e.busId === id && e.stopId === stop)).toBe(true);
    expect(sim.riderBus('passenger')).toBe(id);
    const recovered = until(sim, () => sim.riderBus('passenger') === null, 240_000);
    expect(recovered?.filter(e => e.type === 'auto_alight')).toEqual([
      { type: 'auto_alight', riderId: 'passenger', busId: id, stopId: stop },
    ]);
    expect(v.atStop).toBe(stop);
  });

  it('22:00 之后不能再上车；已经在车上的乘客在下一个实际停靠站安全下车', () => {
    const sim = makeSim({ nowMs: localAt(21, 59, 40) });
    const id = waitBoarding(sim);
    expect(sim.isServiceOpen()).toBe(true);
    expect(sim.board(id, 'early').ok).toBe(true);
    expect(until(sim, () => !sim.isServiceOpen(), 30_000)).not.toBeNull();
    expect(sim.board(id, 'late')).toEqual({ ok: false, reason: 'service_closed' });
    expect(until(sim, () => bus(sim, id).phase === 'boarding', 90_000, [])).not.toBeNull();
    expect(bus(sim, id).doorOpen).toBe(true);
    expect(sim.board(id, 'late')).toEqual({ ok: false, reason: 'service_closed' });
    expect(sim.canBoard(id, bus(sim, id).atStop!)).toEqual({ ok: false, reason: 'service_closed' });
    const events = until(sim, () => bus(sim, id).riders.length === 0, 20_000);
    expect(events).not.toBeNull();
    expect(events!.some((e) => e.type === 'auto_alight' && e.riderId === 'early')).toBe(true);
  });
});

describe('48 号 busSim：打烊回库与发车间隔', () => {
  it('22:00 打烊后沿回库路回到自己的车位（park + 车位号），在车位上过夜，第二天 07:00 再出库', () => {
    const sim = makeSim({ nowMs: localAt(21, 59, 30) });
    const net = fixtureNetwork();
    const parks = new Map<string, number>();
    const returning = new Set<string>();
    let bendGap = Infinity;
    for (let t = 0; t < 300_000 && parks.size < 4; t += 50) {
      for (const e of sim.step(50, [])) {
        if (e.type === 'park') {
          expect(parks.has(e.busId)).toBe(false);
          parks.set(e.busId, e.slot);
        }
        if (e.type === 'handover_ready') throw new Error('没有交接要求时不该是交接回库');
      }
      // 底街西行接北行，转弯前后的车辆不能只剩中轴估算不到的 1 单位车侧间隙。
      for (const a of sim.vehicles) for (const b of sim.vehicles) {
        if (a.heading === Math.PI && b.heading === -Math.PI / 2 && a.y === JUNCTION.y && b.y <= a.y) {
          bendGap = Math.min(bendGap, busGap(a, b));
        }
      }
      for (const v of sim.vehicles) {
        if (v.phase !== 'returning') continue;
        returning.add(v.id);
        const seed = BUS_FLEET_SEEDS.find((f) => f.id === v.id)!;
        expect(onPath(v, net.routes[v.routeId].depotIn) || onPath(v, net.depot.slotIn(seed.depotSlot)), `${v.id} 必须在回库路上`).toBe(true);
        expect(v.doorOpen).toBe(false);
        expect(v.atStop).toBeNull();
        expect(v.speed).toBeLessThanOrEqual(BUS_VEHICLE.vDepot + 1e-6);
      }
    }
    expect(bendGap).toBeLessThan(Infinity);
    expect(bendGap).toBeGreaterThanOrEqual(14);
    expect(parks.size, JSON.stringify(sim.vehicles)).toBe(4);
    expect(returning.size).toBe(4);
    for (const seed of BUS_FLEET_SEEDS) {
      const v = bus(sim, seed.id);
      const slot = net.depot.slots[seed.depotSlot];
      expect(parks.get(seed.id)).toBe(seed.depotSlot);
      expect(v.phase).toBe('parked');
      expect(v.x).toBe(slot.x);
      expect(v.y).toBe(slot.y);
      expect(v.heading).toBe(slot.heading);
      expect(v.riders).toEqual([]);
    }
    // 过一夜：时钟跳到第二天 06:59:50，07:00 到点就出库
    sim.setNow(localAt(6, 59, 50) + 24 * 3600_000);
    run(sim, 5000);
    for (const v of sim.vehicles) expect(v.phase).toBe('parked');
    const left = until(sim, () => bus(sim, 'bus_101').phase === 'cruise' && bus(sim, 'bus_101').nextStop === 'bus_magic', 10_000);
    expect(left).not.toBeNull();
    expect(bus(sim, 'bus_102').phase).toBe('parked');
    expect(bus(sim, 'bus_201').phase).toBe('parked');
  });

  it('首站发车间隔 ≥ 180 秒（默认间隔）；同线两辆车不会一起从首站发车', () => {
    const sim = makeSim({ nowMs: localAt(6, 59, 50), headwayMs: null });
    const net = fixtureNetwork();
    const firstStop: Record<string, string> = { bus_1: net.routes.bus_1.stops[0].stopId, bus_2: net.routes.bus_2.stops[0].stopId };
    const departures: Record<string, number[]> = { bus_1: [], bus_2: [] };
    for (let t = 0; t < 16 * 60_000; t += 50) {
      for (const e of sim.step(50, [])) {
        if (e.type !== 'depart') continue;
        const routeId = bus(sim, e.busId).routeId;
        if (e.stopId === firstStop[routeId]) departures[routeId].push(t);
      }
    }
    for (const [routeId, list] of Object.entries(departures)) {
      expect(list.length, routeId + JSON.stringify(sim.vehicles)).toBeGreaterThanOrEqual(4);
      for (let i = 1; i < list.length; i++) expect(list[i] - list[i - 1], routeId).toBeGreaterThanOrEqual(BUS_MIN_HEADWAY_MS - 50);
    }
    // 营运中途按绝对时间重置：同线两辆车也不会叠在同一个首站发车时刻
    const mid = makeSim({ nowMs: localAt(10, 30), headwayMs: null });
    for (const [a, b] of [
      ['bus_101', 'bus_102'],
      ['bus_201', 'bus_202'],
    ]) {
      expect(busGap(bus(mid, a), bus(mid, b))).toBeGreaterThanOrEqual(20);
    }
  });
});

describe('48 号 busSim：玩家司机（半自动）', () => {
  function playerAtStop(): { sim: Sim; id: string } {
    const sim = makeSim();
    const id = waitBoarding(sim);
    expect(sim.setDriver(id, 'player').ok).toBe(true);
    return { sim, id };
  }

  it('命令矩阵：行驶中不能接管；门开着、有上下车事务、前方有人时不能离站；玩家不开门车就不开门、不按发车就不走', () => {
    const sim = makeSim();
    expect(until(sim, () => bus(sim, 'bus_101').phase === 'cruise' && bus(sim, 'bus_101').speed > 0, 60_000)).not.toBeNull();
    expect(sim.setDriver('bus_101', 'player')).toEqual({ ok: false, reason: 'moving' });
    expect(sim.command('bus_101', 'depart')).toEqual({ ok: false, reason: 'not_driver' });
    expect(sim.command('nope', 'depart')).toEqual({ ok: false, reason: 'unknown_bus' });
    expect(sim.setDriver('nope', 'player')).toEqual({ ok: false, reason: 'unknown_bus' });
    const id = waitBoarding(sim);
    const v = (): BusVehicleState => bus(sim, id);
    expect(sim.setDriver(id, 'player').ok).toBe(true);
    expect(v().driver).toBe('player');
    expect(v().doorOpen).toBe(true);
    expect(sim.command(id, 'depart')).toEqual({ ok: false, reason: 'doors_open' });
    expect(sim.command(id, 'open_door')).toEqual({ ok: false, reason: 'doors_open' });
    expect(sim.board(id, 'r1').ok).toBe(true);
    expect(sim.holdDoor(id, true).ok).toBe(true);
    // 乘客还没上完：不能关门，更不能走
    expect(sim.command(id, 'close_door')).toEqual({ ok: false, reason: 'boarding' });
    expect(sim.command(id, 'depart')).toEqual({ ok: false, reason: 'doors_open' });
    expect(sim.holdDoor(id, false).ok).toBe(true);
    expect(sim.command(id, 'close_door').ok).toBe(true);
    expect(sim.command(id, 'close_door')).toEqual({ ok: false, reason: 'doors_closed' });
    expect(sim.command(id, 'stop_at_station')).toEqual({ ok: false, reason: 'not_driving' });
    // 关了门也不会自己走
    run(sim, 30_000);
    expect(v().phase).toBe('depart');
    expect(v().atStop).not.toBeNull();
    expect(v().speed).toBe(0);
    expect(sim.command(id, 'depart').ok).toBe(true);
    expect(until(sim, () => v().speed > 0, 5000)).not.toBeNull();
    expect(sim.command(id, 'open_door')).toEqual({ ok: false, reason: 'not_at_stop' });
    // 到下一站：没按「到站停车」也照样柔和地停准，只发 stop_missed 提示；不自己开门、不自己走
    const events = until(sim, () => v().atStop !== null && v().phase === 'depart' && v().speed === 0, 60_000);
    expect(events).not.toBeNull();
    expect(events!.filter((e) => e.type === 'stop_missed')).toEqual([{ type: 'stop_missed', busId: id, stopId: v().atStop }]);
    expect(v().doorOpen).toBe(false);
    expect(sim.command(id, 'stop_at_station')).toEqual({ ok: false, reason: 'not_driving' });
    run(sim, 20_000);
    expect(v().speed).toBe(0);
    expect(v().doorOpen).toBe(false);
    // 停稳时交还给自动驾驶：NPC 接着跑
    expect(sim.setDriver(id, 'npc').ok).toBe(true);
    expect(until(sim, () => v().speed > 0, 5000)).not.toBeNull();
    expect(v().driver).toBe('npc');
  });

  it('防碰撞守卫对玩家司机一样生效：人在车头前面，离站命令被拒、车不动；行驶中照样停', () => {
    const { sim, id } = playerAtStop();
    const v = (): BusVehicleState => bus(sim, id);
    expect(sim.command(id, 'close_door').ok).toBe(true);
    const person: BusSimActor = { ...ahead(v(), 60), kind: 'player' };
    sim.step(16, [person]); // command() 用最近一帧 step() 传入的行人判断前方
    expect(sim.command(id, 'depart')).toEqual({ ok: false, reason: 'blocked' });
    expect(sim.command(id, 'start')).toEqual({ ok: false, reason: 'blocked' });
    run(sim, 4000, [person]);
    expect(v().speed).toBe(0);
    expect(v().atStop).not.toBeNull();
    // 人走了：净空 1 秒后才接受离站；行驶途中再有宠物进车道，照样停下、离它 ≥ 24
    const gone = until(sim, () => sim.command(id, 'depart').ok, 8000, []);
    expect(gone).not.toBeNull();
    // 首站还要等发车间隔（这里的用例是 20 秒）
    expect(until(sim, () => v().speed > 60, 45_000, [])).not.toBeNull();
    const walker: BusSimActor = { ...ahead(v(), 150), kind: 'pet' };
    const events = until(sim, () => v().phase === 'stopped', 10_000, [walker]);
    expect(events).not.toBeNull();
    expect(events!.some((e) => e.type === 'yield' && e.reason === 'pet')).toBe(true);
    expect(bodyGap(v(), walker.x, walker.y)).toBeGreaterThanOrEqual(BUS_VEHICLE.margin);
  });

  it('玩家从车库出车：start 后经出库路回到环线首站（s = 0），可以照常载客；交还后恢复自动驾驶', () => {
    const sim = makeSim({ nowMs: localAt(9, 0, 0) });
    expect(sim.requestDepotHandover('bus_101').ok).toBe(true);
    const ready = until(sim, () => bus(sim, 'bus_101').phase === 'ready', 240_000);
    expect(ready).not.toBeNull();
    expect(ready!.some((e) => e.type === 'handover_ready' && e.busId === 'bus_101')).toBe(true);
    expect(sim.setDriver('bus_101', 'player').ok).toBe(true);
    // 玩家接了手就不会超时交回 NPC，也不自己出库
    run(sim, 150_000);
    expect(bus(sim, 'bus_101').phase).toBe('ready');
    expect(bus(sim, 'bus_101').handover).toBe(true);
    expect(sim.command('bus_101', 'depart')).toEqual({ ok: false, reason: 'not_at_stop' }); // 出库要用 start
    expect(sim.command('bus_101', 'start').ok).toBe(true);
    expect(bus(sim, 'bus_101').handover).toBe(false);
    expect(onPath(bus(sim, 'bus_101'), fixtureNetwork().depot.slotOut(0))).toBe(true);
    const arrived = until(sim, () => bus(sim, 'bus_101').atStop === 'bus_magic' && bus(sim, 'bus_101').speed === 0, 30_000);
    expect(arrived).not.toBeNull();
    expect(bus(sim, 'bus_101').s).toBeLessThan(1);
    expect(bus(sim, 'bus_101').driver).toBe('player');
    expect(bus(sim, 'bus_101').doorOpen).toBe(false);
    expect(sim.command('bus_101', 'open_door').ok).toBe(true);
    expect(sim.board('bus_101', 'guest').ok).toBe(true);
    expect(sim.alight('bus_101', 'guest').ok).toBe(true);
    expect(sim.setDriver('bus_101', 'npc').ok).toBe(true);
    expect(until(sim, () => bus(sim, 'bus_101').phase === 'cruise', 30_000)).not.toBeNull();
  });

  it('玩家司机按站序跑完一整圈：loop_complete 记为 player；按时按了「到站停车」就没有 stop_missed', () => {
    const { sim, id } = playerAtStop();
    const net = fixtureNetwork();
    const order = net.routes[bus(sim, id).routeId].stopOrder;
    const takenAt = order.indexOf(bus(sim, id).atStop as BusStopId);
    const v = (): BusVehicleState => bus(sim, id);
    expect(sim.command(id, 'close_door').ok).toBe(true);
    expect(sim.command(id, 'depart').ok).toBe(true);
    let requested = false;
    let done: BusSimEvent[] = [];
    const events: BusSimEvent[] = [];
    for (let t = 0; t < 240_000 && done.length === 0; t += 16) {
      if (v().atStop === null && !requested && sim.command(id, 'stop_at_station').ok) requested = true;
      const frame = sim.step(16, []);
      events.push(...frame);
      const now = v();
      if (now.atStop !== null && now.phase === 'depart' && now.speed === 0 && !now.doorOpen && sim.command(id, 'depart').ok) requested = false;
      if (frame.some((e) => e.type === 'loop_complete' && e.busId === id)) done = events;
    }
    expect(done.length).toBeGreaterThan(0);
    expect(done.filter((e) => e.type === 'loop_complete' && e.busId === id)).toEqual([{ type: 'loop_complete', busId: id, driver: 'player' }]);
    expect(done.filter((e) => e.type === 'stop_missed')).toEqual([]);
    // 接手之后按顺序到了剩下的每一站，最后从接手前的那一站发车时整圈完成
    expect(done.filter((e) => e.type === 'arrive' && e.busId === id).map((e) => (e as { stopId: string }).stopId)).toEqual([
      ...order.slice(takenAt + 1),
      ...order.slice(0, takenAt),
    ]);
    expect(v().driver).toBe('player');
  });
});

describe('48 号 busSim：回库交接', () => {
  it('先送乘客、再走回库路回到自己的车位交接（ready，不是 parked）；没人接就超时恢复 NPC', () => {
    const sim = makeSim({ handoverTimeoutMs: 30_000 });
    const net = fixtureNetwork();
    const id = waitBoarding(sim);
    const v = (): BusVehicleState => bus(sim, id);
    const order = net.routes[v().routeId].stopOrder;
    const dest = order[(order.indexOf(v().atStop as BusStopId) + 1) % order.length];
    const seed = BUS_FLEET_SEEDS.find((f) => f.id === id)!;
    const slot = net.depot.slots[seed.depotSlot];
    expect(sim.board(id, 'rider').ok).toBe(true);
    expect(sim.setRiderDestination(id, 'rider', dest).ok).toBe(true);
    expect(sim.busHandoverEtaMs('nope')).toBeNull();
    expect(sim.busHandoverEtaMs(id)).toBeGreaterThan(0);
    expect(sim.requestDepotHandover(id).ok).toBe(true);
    expect(v().handover).toBe(true);
    expect(sim.board(id, 'late')).toEqual({ ok: false, reason: 'handover' });
    expect(sim.requestDepotHandover(id).ok).toBe(true);
    let alighted = false;
    let sawReturning = false;
    let ready = false;
    for (let t = 0; t < 300_000 && !ready; t += 16) {
      for (const e of sim.step(16, [])) {
        if (e.type === 'auto_alight' && e.busId === id) {
          expect(e.stopId).toBe(dest);
          expect(e.riderId).toBe('rider');
          alighted = true;
        }
        if (e.type === 'handover_ready' && e.busId === id) {
          expect(alighted).toBe(true);
          expect(e.slot).toBe(seed.depotSlot);
          ready = true;
        }
        if (e.type === 'park' && e.busId === id) throw new Error('交接回库应该是 ready，不是 park');
      }
      if (v().phase === 'returning') {
        sawReturning = true;
        expect(onPath(v(), net.routes[v().routeId].depotIn) || onPath(v(), net.depot.slotIn(seed.depotSlot))).toBe(true);
        expect(v().speed).toBeLessThanOrEqual(BUS_VEHICLE.vDepot + 1e-6);
      } else if (!alighted) expect(v().phase).not.toBe('returning');
    }
    expect(sawReturning && ready, `sawReturning=${sawReturning} ready=${ready} alighted=${alighted} phase=${v().phase} at=${v().x},${v().y} riders=${v().riders.length} handover=${v().handover}`).toBe(true);
    expect(v().phase).toBe('ready');
    expect(v().handover).toBe(true);
    expect(v().x).toBe(slot.x);
    expect(v().y).toBe(slot.y);
    expect(v().riders).toEqual([]);
    expect(sim.busHandoverEtaMs(id)).toBe(0);
    // 没人接：30 秒后自己恢复 NPC 营运
    run(sim, 20_000);
    expect(v().phase).toBe('ready');
    const left = until(sim, () => v().phase !== 'ready', 20_000);
    expect(left, JSON.stringify({ handover: v().handover, zones: (sim as unknown as { zones: Array<{ owner: number }> }).zones.map((z) => z.owner) })).not.toBeNull();
    expect(v().handover).toBe(false);
    expect(v().driver).toBe('npc');
    expect(until(sim, () => v().atStop !== null && v().phase === 'boarding', 60_000)).not.toBeNull();
    expect(sim.board(id, 'after').ok).toBe(true);
  });

  it('已经停在车库里的车：要求交接立刻就绪；没人接就超时回到 parked', () => {
    const sim = makeSim({ nowMs: localAt(23, 0) });
    expect(sim.requestDepotHandover('bus_202').ok).toBe(true);
    expect(sim.busHandoverEtaMs('bus_202')).toBe(0);
    expect(sim.busHandoverEtaMs('bus_201')).toBe(0);
    expect(sim.step(16, [])).toEqual([{ type: 'handover_ready', busId: 'bus_202', slot: 3 }]);
    expect(bus(sim, 'bus_202').phase).toBe('ready');
    expect(bus(sim, 'bus_202').handover).toBe(true);
    expect(until(sim, () => bus(sim, 'bus_202').phase === 'parked', 150_000)).not.toBeNull();
    expect(bus(sim, 'bus_202').handover).toBe(false);
  });
});

describe('48 号 busSim：到站预计', () => {
  it('etaMs 不为负、车在前进时不会变大；不在本线上的站为 null；nextArrivals 按用时升序', () => {
    const sim = makeSim();
    const net = fixtureNetwork();
    // 自由行驶（cruise / approach，没有让行）的车：到它下一站的预计只应该变小
    const prevEta = new Map<string, number>();
    let checks = 0;
    for (let t = 0; t < 120_000; t += 250) {
      sim.step(250, []);
      for (const v of sim.vehicles) {
        if ((v.phase !== 'cruise' && v.phase !== 'approach') || v.speed < 20 || v.nextStop === null) {
          prevEta.delete(v.id);
          continue;
        }
        const e = sim.etaMs(v.id, v.nextStop);
        expect(e).toBeGreaterThanOrEqual(0);
        const prev = prevEta.get(v.id);
        // 换了下一站（刚刚到站再出发）时重新开始比
        if (prev !== undefined && prev > 0 && e! > 0) {
          expect(e, `${v.id}→${v.nextStop} t=${t}`).toBeLessThanOrEqual(prev + 2);
          checks++;
        }
        prevEta.set(v.id, e!);
      }
    }
    expect(checks).toBeGreaterThan(200);
    for (const v of sim.vehicles) for (const stop of net.routes[v.routeId].stopOrder) {
      const e = sim.etaMs(v.id, stop);
      if (e !== null) expect(e).toBeGreaterThanOrEqual(0);
    }
    expect(sim.etaMs('bus_101', 'bus_home_s')).toBeNull();
    expect(sim.etaMs('nope', 'bus_market')).toBeNull();
    for (const stop of ['bus_market', 'bus_bank', 'bus_magic', 'bus_company'] as const) {
      const list = sim.nextArrivals(stop);
      expect(list.length).toBeGreaterThanOrEqual(2);
      for (let i = 1; i < list.length; i++) expect(list[i].etaMs).toBeGreaterThanOrEqual(list[i - 1].etaMs);
      for (const entry of list) expect(net.routes[entry.routeId].stopOrder).toContain(stop);
    }
  });

  it('停在首站等班次的车（门已关）不会再开门：它在这一站的到站预计是「发车间隔剩余 + 一整圈」，不是 0；开门期间才是 0', async () => {
    const net = compileBusNetwork();
    const sim = createBusSim({ network: net, nowMs: localAt(10, 30) });
    // 10:30：两辆车正停在各自线路的首站等班次（门关着）
    const waiting = sim.vehicles.filter((v) => v.phase === 'depart' && v.atStop !== null);
    expect(waiting.map((v) => v.id)).toEqual(['bus_102', 'bus_202']);
    for (const bus of waiting) {
      expect(bus.doorOpen).toBe(false);
      const eta = sim.etaMs(bus.id, bus.atStop as BusStopId)!;
      const runMs = (net.routes[bus.routeId].loopTravelMs as number) * 1;
      expect(eta, `${bus.id} 在首站的到站预计`).toBeGreaterThanOrEqual(runMs - 1000);
      expect(eta).toBeLessThanOrEqual(BUS_MIN_HEADWAY_MS + runMs + 1000);
      // 排在最前面的是马上要进站开门的另一辆车
      expect(sim.nextArrivals(bus.atStop as BusStopId)[0]!.busId).not.toBe(bus.id);
    }
    // bus_102 在魔法街：它发车、跑完一圈回到魔法街开门的时刻，和预计相差不到 10 秒
    const eta = sim.etaMs('bus_102', 'bus_magic')!;
    let arrivedAt: number | null = null;
    let boardingEta: number | null = null;
    for (let t = 0; t < eta + 60_000; t += 50) {
      for (const e of sim.step(50, [])) {
        if (e.type === 'arrive' && e.busId === 'bus_102' && e.stopId === 'bus_magic' && arrivedAt === null) arrivedAt = t;
      }
      if (arrivedAt !== null && boardingEta === null && sim.vehicle('bus_102')!.doorOpen) boardingEta = sim.etaMs('bus_102', 'bus_magic');
    }
    expect(arrivedAt).not.toBeNull();
    expect(Math.abs((arrivedAt as number) - eta), '预计与实际到站').toBeLessThan(10_000);
    expect(boardingEta).toBe(0);
  });
});

describe('48 号 busSim：真实小镇路网', () => {
  it('急弯时车角扫到中线走廊以外的行人，整车在净距内停车，行人离开后再起步', () => {
    const network = compileBusNetwork();
    const sim = createBusSim({ network, nowMs: T0 });
    const free = createBusSim({ network, nowMs: T0 });
    const dt = BUS_VEHICLE.dtMaxMs;
    const { margin, clearMs } = BUS_VEHICLE;
    // 用同一时刻发车的空路对照车确定下一帧车角，避免写死某个路口或曲线上的浮点位置。
    for (let t = 0; t < 5 * 60_000; t += dt) {
      free.step(dt, []);
      for (const next of free.vehicles) {
        const v = sim.vehicle(next.id)!;
        if (v.phase !== 'cruise' || next.phase !== 'cruise' || Math.abs(Math.sin(next.heading - v.heading)) < 0.07) continue;
        const loop = network.routes[v.routeId].loop;
        const point = busBodyAt(next, margin / 2).points.find((p) =>
          bodyGap(v, p.x, p.y) > margin &&
          loop.pts.every((q) => Math.hypot(q.x - p.x, q.y - p.y) > WIDTH / 2 + margin + 3));
        if (!point) continue;
        expect(bodyGap(next, point.x, point.y)).toBeLessThan(20);
        const { x, y, heading } = v;
        const actor: BusSimActor = { ...point, kind: 'npc' };
        const events = sim.step(dt, [actor]);
        expect(events).toContainEqual({ type: 'yield', busId: v.id, reason: 'npc' });
        expect(v).toMatchObject({ x, y, heading, speed: 0, phase: 'stopped' });
        expect(bodyGap(v, point.x, point.y)).toBeGreaterThan(margin);
        for (let u = 0; u < 2 * clearMs; u += dt) {
          expect(sim.step(dt, [actor]).some((e) => (e.type === 'resume' || e.type === 'yield') && e.busId === v.id)).toBe(false);
        }
        expect(v).toMatchObject({ x, y, heading, speed: 0, phase: 'stopped' });
        for (let u = dt; u < clearMs; u += dt) sim.step(dt, []);
        expect(v.speed).toBe(0);
        sim.step(dt, []);
        expect(v.speed).toBeGreaterThan(0);
        return;
      }
      sim.step(dt, []);
    }
    throw new Error('未找到长车外摆超出中心线走廊的真实急弯');
  });

  it('真实路网四车按时刻表 reset、连跑、打烊回库', () => {
    const net = compileBusNetwork();
    // 默认发车间隔：真实环线一圈 3 分多钟，每辆车会在首站等到自己的班次——这正是真实运行的情形
    const sim = createBusSim({ network: net, nowMs: localAt(10, 30) }) as unknown as Sim;
    expect(sim.vehicles).toHaveLength(4);
    const arrivals = new Map<string, number>();
    const departures = new Set<string>();
    const { bus_magic: magic, bus_home_s: homes } = net.stops;
    const actors: BusSimActor[] = [
      { x: magic.wait.x - 72, y: magic.wait.y, kind: 'player' },
      { x: magic.wait.x - 42, y: magic.wait.y - 16, kind: 'pet' },
      { ...magic.wait, kind: 'npc' }, { ...homes.wait, kind: 'npc' },
    ];
    const checkBodies = () => {
      for (let i = 0; i < sim.vehicles.length; i++) for (let j = i + 1; j < sim.vehicles.length; j++) {
        const a = sim.vehicles[i], b = sim.vehicles[j];
        if (Math.hypot(a.x - b.x, a.y - b.y) > BUS_VEHICLE.length + BUS_VEHICLE.width) continue;
        if (overlaps(busBodyAt(a), busBodyAt(b))) throw new Error('车身相交 ' + JSON.stringify([a, b]));
      }
    };
    checkBodies();
    for (let t = 0; t < 8 * 60_000; t += 50) {
      for (const e of sim.step(50, actors)) {
        if (e.type === 'arrive') arrivals.set(e.busId, (arrivals.get(e.busId) ?? 0) + 1);
        if (e.type === 'depart' && t < BUS_MIN_HEADWAY_MS && (e.stopId === magic.id || e.stopId === homes.id)) {
          departures.add(e.busId);
        }
      }
      checkBodies();
      for (const v of sim.vehicles) expect(v.speed).toBeLessThanOrEqual(BUS_VEHICLE.vMax + 1e-6);
    }
    // 10:30 闭门等首站发班的两辆车，至多等到各自的发车间隔届满；站台上的人和宠物不挡车。
    expect(departures.has('bus_102')).toBe(true);
    expect(departures.has('bus_202')).toBe(true);
    for (const v of sim.vehicles) expect(arrivals.get(v.id) ?? 0, v.id).toBeGreaterThanOrEqual(2);
    sim.setNow(localAt(21, 59, 50));
    const parked = until(sim, () => {
      checkBodies();
      return sim.vehicles.every((v) => v.phase === 'parked');
    }, 10 * 60_000);
    expect(parked, JSON.stringify(sim.vehicles)).not.toBeNull();
    for (const seed of BUS_FLEET_SEEDS) {
      const end = net.depot.slotIn(seed.depotSlot);
      const p = end.pointAt(end.length);
      expect(Math.hypot(bus(sim, seed.id).x - p.x, bus(sim, seed.id).y - p.y)).toBeLessThan(1e-6);
    }
  });
});

describe('48 号 §4.2 — 停站时长：没人上下车 8 秒，车门被按住时延长到 45 秒', () => {
  /** 一步一步推进，直到这辆车发出关门事件；返回从开始到关门经过的毫秒数（最多 maxMs，没等到返回 null） */
  function untilDoorsClose(sim: Sim, id: string, maxMs: number): number | null {
    let t = 0;
    while (t < maxMs) {
      t += 16;
      if (sim.step(16, []).some((e) => e.type === 'doors_close' && e.busId === id)) return t;
    }
    return null;
  }

  it('按住：过了原来 15 秒的上限门还开着，到这一停满 45 秒才关（不能让一辆车把整条线堵死）', () => {
    const sim = makeSim();
    const id = waitBoarding(sim);
    // 这一站已经停了多久（按时刻表摆位置时可能一开始就在停站中）
    const already = BUS_VEHICLE.dwellMinMs - bus(sim, id).dwellLeftMs;
    expect(sim.holdDoor(id, true).ok).toBe(true);
    run(sim, BUS_VEHICLE.dwellMaxMs + 1000);
    expect(bus(sim, id).doorOpen).toBe(true);
    const elapsed = untilDoorsClose(sim, id, BUS_VEHICLE.dwellHoldMaxMs + 1000);
    expect(elapsed).not.toBeNull();
    // 从开始按住到关门：这一停总共 45 秒
    expect(already + BUS_VEHICLE.dwellMaxMs + 1000 + elapsed!).toBeGreaterThanOrEqual(BUS_VEHICLE.dwellHoldMaxMs - 1);
    expect(already + BUS_VEHICLE.dwellMaxMs + 1000 + elapsed!).toBeLessThanOrEqual(BUS_VEHICLE.dwellHoldMaxMs + 40);
  });

  /** 等一辆「刚开门」的车：按时刻表摆位置时有的车一开始就停在站上，这里要一次全新的停靠 */
  function waitFreshBoarding(sim: Sim): string {
    let found = '';
    const ok = until(sim, () => {
      const v = sim.vehicles.find((x) => x.phase === 'boarding' && x.dwellLeftMs >= BUS_VEHICLE.dwellMinMs - 20);
      if (!v) return false;
      found = v.id;
      return true;
    }, 180_000);
    expect(ok).not.toBeNull();
    return found;
  }

  it('开门后按住 2 秒再松开：接着停到满 8 秒才关；之后到站没人按住，照 8 秒开关门', () => {
    const sim = makeSim();
    const id = waitFreshBoarding(sim);
    const already = BUS_VEHICLE.dwellMinMs - bus(sim, id).dwellLeftMs;
    expect(sim.holdDoor(id, true).ok).toBe(true);
    run(sim, 2000);
    expect(bus(sim, id).doorOpen).toBe(true);
    expect(sim.holdDoor(id, false).ok).toBe(true);
    const elapsed = untilDoorsClose(sim, id, 20_000);
    expect(elapsed).not.toBeNull();
    // 松开不会立刻关门：这一停总共停满 8 秒
    expect(2000 + elapsed!).toBeGreaterThanOrEqual(BUS_VEHICLE.dwellMinMs - already - 1);
    expect(2000 + elapsed!).toBeLessThanOrEqual(BUS_VEHICLE.dwellMinMs - already + 40);
    // 下一站：按住不会带过去
    expect(until(sim, () => bus(sim, id).phase === 'boarding', 180_000)).not.toBeNull();
    const nextAlready = BUS_VEHICLE.dwellMinMs - bus(sim, id).dwellLeftMs;
    const nextElapsed = untilDoorsClose(sim, id, 60_000);
    expect(nextElapsed).not.toBeNull();
    expect(nextElapsed!).toBeLessThanOrEqual(BUS_VEHICLE.dwellMinMs - nextAlready + 40);
  });

  it('按住超过 8 秒再松开：已经停满最短停留，立刻关门', () => {
    const sim = makeSim();
    const id = waitFreshBoarding(sim);
    expect(sim.holdDoor(id, true).ok).toBe(true);
    run(sim, BUS_VEHICLE.dwellMinMs + 2000);
    expect(bus(sim, id).doorOpen).toBe(true);
    expect(sim.holdDoor(id, false).ok).toBe(true);
    expect(untilDoorsClose(sim, id, 1000)).toBeLessThanOrEqual(50);
  });

  it('没按住：停满 8 秒就关门', () => {
    const sim = makeSim();
    const id = waitBoarding(sim);
    const already = BUS_VEHICLE.dwellMinMs - bus(sim, id).dwellLeftMs;
    const elapsed = untilDoorsClose(sim, id, 20_000);
    expect(elapsed).not.toBeNull();
    expect(already + elapsed!).toBeGreaterThanOrEqual(BUS_VEHICLE.dwellMinMs - 1);
    expect(already + elapsed!).toBeLessThanOrEqual(BUS_VEHICLE.dwellMinMs + 40);
  });
});

describe('48 号：首站上客的车不等发车间隔', () => {
  /** 两份一模一样的模拟同步推进，直到谓词成立（最多 maxMs 毫秒）；返回是否等到 */
  function stepBoth(a: Sim, b: Sim, pred: () => boolean, maxMs: number): boolean {
    for (let t = 0; t < maxMs; t += 16) {
      if (pred()) return true;
      a.step(16, []);
      b.step(16, []);
    }
    return pred();
  }

  it('车上有人：停站时间一到就离站，不为守住车隔在站上等；同一时刻车上没人的那辆照旧在首站关门等班次', () => {
    const withRider = makeSim({ headwayMs: 120_000 });
    const empty = makeSim({ headwayMs: 120_000 });
    // 1 路的首站是魔法街：等一辆 1 路在那里停稳开门
    const boarding = (sim: Sim) => sim.vehicles.find((v) => v.routeId === 'bus_1' && v.phase === 'boarding' && v.atStop === 'bus_magic');
    expect(stepBoth(withRider, empty, () => Boolean(boarding(withRider)), 240_000), '240 秒内应有 1 路在魔法街停稳开门').toBe(true);
    const id = boarding(withRider)!.id;
    expect(boarding(empty)!.id).toBe(id);
    // 只在一辆车上上客
    expect(withRider.board(id, 'rider-1').ok).toBe(true);
    // 两边都走到「门关了、停在首站」的那一刻
    const parked = (sim: Sim) => {
      const v = sim.vehicles.find((x) => x.id === id)!;
      return v.phase === 'depart' && !v.doorOpen;
    };
    expect(stepBoth(withRider, empty, () => parked(withRider) && parked(empty), 30_000)).toBe(true);
    const etaEmpty = empty.etaMs(id, 'bus_magic')!;
    const etaWithRider = withRider.etaMs(id, 'bus_magic')!;
    // 没人的那辆：要等满车隔才发车，所以再回到这一站是「等班次 + 一整圈」
    expect(etaEmpty - etaWithRider, '没人的车在等班次（这一刻正是车隔没排到的时候）').toBeGreaterThan(1000);
    // 有人的那辆：到站预计里没有等班次这一段，最短停留一过就走
    expect(until(withRider, () => bus(withRider, id).speed > 0, 20_000), '车上有人：不等多余的车隔').not.toBeNull();
    expect(bus(withRider, id).doorOpen).toBe(false);
    expect(bus(withRider, id).riders).toEqual(['rider-1']);
    // 同一时刻没人的那辆还停在站上
    expect(parked(empty)).toBe(true);
  });
});
