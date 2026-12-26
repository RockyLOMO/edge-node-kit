/**
 * 48 号车辆状态机单测用的手搭路网（不依赖 busRoutes.ts 的真实小镇）。
 *
 * 两条环线共用三条单向车道（顶边东行、西边北行、底边西行），首站各放在只有自己走的路段上：
 * - bus_1（西环，800×900）：首站 bus_magic 在 x=1000 的南北向路段上（南行）→ 底边西行 → 西边北行 → 顶边东行；
 * - bus_2（大环，1600×900）：首站 bus_home_s 在 x=1800 的东边上（南行）→ 底边西行 → 西边北行 → 顶边东行 → 回首站；
 * - bus_1 从北侧汇入底边的地方是双入口路口 J（冲突区）；bus_2 在顶边 x=1000 直行、bus_1 右转南下（同向分岔，不设冲突区）；
 * - bus_market（底边）和 bus_bank（西边）两站两条线都停，都是各自线上最后两站；之后在顶边 x=350 离开环线回库。
 * 车库在顶边北侧 x=500：4 个车位、一条场内通道、一条单车道的出入道；出入道和它在顶边上的开口是车库冲突区。
 * 采样点间距 ≤ 5，limitAt 一律返回 vMax（进库 / 进站限速由状态机自己保证）。
 */
import type {
  BusConflictZone,
  BusNetwork,
  BusPath,
  BusPathPoint,
  BusRouteId,
  BusStopId,
  CompiledBusDepot,
  CompiledBusRoute,
  CompiledBusStop,
} from '../../../src/core/scene/bus_company/busContracts';
import { BUS_ROUTE_SEEDS, BUS_STOP_SEEDS, BUS_VEHICLE, busDoorAt } from '../../../src/core/scene/bus_company/busContracts';

type Xy = { x: number; y: number };

/** 把折线按 ≤ 5 单位采样成 BusPath（closed 时首尾相接，s 自动回绕） */
export function makePath(id: string, verts: readonly Xy[], closed: boolean): BusPath {
  const pts: Xy[] = [];
  const cum: number[] = [];
  let total = 0;
  pts.push({ x: verts[0].x, y: verts[0].y });
  cum.push(0);
  const n = verts.length;
  const legs = closed ? n : n - 1;
  for (let i = 0; i < legs; i++) {
    const a = verts[i];
    const b = verts[(i + 1) % n];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len < 1e-9) continue;
    const k = Math.ceil(len / 5);
    for (let j = 1; j <= k; j++) {
      const f = j / k;
      total += len / k;
      pts.push({ x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f });
      cum.push(total);
    }
  }
  const length = total;
  const count = pts.length;
  const dir: number[] = [];
  for (let i = 0; i < count - 1; i++) dir.push(Math.atan2(pts[i + 1].y - pts[i].y, pts[i + 1].x - pts[i].x));
  function segAt(s: number): number {
    let lo = 0;
    let hi = count - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (cum[mid] <= s) lo = mid;
      else hi = mid - 1;
    }
    return Math.min(lo, count - 2);
  }
  return {
    id,
    pts,
    cum,
    length,
    closed,
    pointAt(s: number): BusPathPoint {
      const m = closed ? ((s % length) + length) % length : Math.min(Math.max(s, 0), length);
      const i = segAt(m);
      const span = cum[i + 1] - cum[i];
      const t = span > 0 ? (m - cum[i]) / span : 0;
      return {
        x: pts[i].x + (pts[i + 1].x - pts[i].x) * t,
        y: pts[i].y + (pts[i + 1].y - pts[i].y) * t,
        heading: dir[i],
      };
    },
    limitAt(): number {
      return BUS_VEHICLE.vMax;
    },
  };
}

// ───────────────────── 几何常量 ─────────────────────

/** 矩形的四个角（顶边 y=1500 东行，东边 x=1800 南行，底边 y=2400 西行，西边 x=200 北行） */
export const CORNERS = {
  tl: { x: 200, y: 1500 },
  tr: { x: 1800, y: 1500 },
  br: { x: 1800, y: 2400 },
  bl: { x: 200, y: 2400 },
} as const;
/** bus_1 右转南下、bus_2 直行东去的分岔点（顶边 x=1000） */
export const FORK = { x: 1000, y: 1500 } as const;
/** 双入口路口 J（底边 x=1000）：bus_1 从北面汇入，bus_2 从东面驶来 */
export const JUNCTION = { x: 1000, y: 2400 } as const;
/** bus_1 / bus_2 环线一圈的长度 */
// 魔法街与路口之间容纳两辆长车及其间距，保证排队的第二辆车已经完成首站停靠。
const MAGIC_TO_JUNCTION = BUS_VEHICLE.length * 2 + 120;
export const LOOP1_LENGTH = 3400;
export const LOOP2_LENGTH = 5000;
/** 两条线在顶边上的回库点（x=350）：在各自的最后一站 bus_bank 之后、出入道口（x=500）之前 */
const EXIT_X = 350;
/** 出入库道与顶边相接的点（顶边 x=500；车库在北侧） */
export const ROAD_POINT = { x: 500, y: 1500 } as const;
const AISLE_Y = 1310;
// 车头、横穿车道的车身半宽及安全余量都要留在车位和通道之间。
const SLOT_Y = AISLE_Y - BUS_VEHICLE.length / 2 - BUS_VEHICLE.width / 2 - 48;
/** 车位：出入道两侧各两个（避开出入道本身的直线） */
const SLOT_X = [280, 360, 640, 720] as const;
/** 折线 J 处整辆车在同一点转向，等待线须避开转向后伸进横向车道的半个车身。 */
export const FIXTURE_JUNCTION_ZONE: BusConflictZone = { id: 'fixture_junction', ...JUNCTION, r: BUS_VEHICLE.length / 2 };
/** 以车道口为基准向车库一侧延长，盖住整条出入道和横向车身，停在各自车位上的车不进入该区。 */
const GATE_REACH = 80;
export const FIXTURE_GATE_ZONE: BusConflictZone = {
  id: 'fixture_gate', x: ROAD_POINT.x, y: ROAD_POINT.y - GATE_REACH, r: FIXTURE_JUNCTION_ZONE.r + GATE_REACH,
};

/** 顶边上某点（x ∈ 200..1000）在 bus_1 环线上的里程 */
export function topS1(x: number): number {
  return MAGIC_TO_JUNCTION + 1700 + (x - 200);
}
/** 顶边上某点（x ∈ 200..1800）在 bus_2 环线上的里程 */
export function topS2(x: number): number {
  return 3000 + (x - 200);
}
/** 两条线的回库点在各自环线上的里程 */
export const EXIT_S1 = topS1(EXIT_X);
export const EXIT_S2 = topS2(EXIT_X);

/** 站在世界坐标里的位置；bus_park / bus_plaza / bus_home_e 这两条线不停，放在车道以外 */
export const FIXTURE_STOP_XY: Readonly<Record<string, Xy>> = {
  bus_magic: { x: JUNCTION.x, y: JUNCTION.y - MAGIC_TO_JUNCTION },
  bus_market: { x: 600, y: 2400 },
  bus_park: { x: 1600, y: 2200 },
  bus_bank: { x: 200, y: 1950 },
  bus_home_s: { x: 1800, y: 1900 },
  bus_company: { x: 1400, y: 2400 },
  bus_plaza: { x: 1600, y: 2250 },
  bus_home_e: { x: 1600, y: 2300 },
};

function stopOf(id: BusStopId, at: Xy): CompiledBusStop {
  const seed = BUS_STOP_SEEDS.find((s) => s.id === id)!;
  return {
    id,
    en: seed.en,
    zh: seed.zh,
    wait: { x: at.x, y: at.y - 60 },
    queue: [
      { x: at.x, y: at.y - 60 },
      { x: at.x - 30, y: at.y - 60 },
      { x: at.x - 60, y: at.y - 60 },
    ],
    boarding: { x: at.x, y: at.y - 40 },
    alight: { x: at.x, y: at.y - 40 },
    stopS: { x: at.x, y: at.y },
    door: busDoorAt({ ...at, heading: 0 }),
  };
}

function routeOf(
  id: BusRouteId,
  loop: BusPath,
  stops: ReadonlyArray<{ stopId: BusStopId; s: number }>,
  depotOut: BusPath,
  depotIn: BusPath,
  depotInFromS: number,
): CompiledBusRoute {
  const seed = BUS_ROUTE_SEEDS.find((r) => r.id === id)!;
  return {
    id,
    en: seed.en,
    zh: seed.zh,
    color: seed.color,
    stopOrder: stops.map((s) => s.stopId),
    loop,
    loopTravelMs: Math.ceil((loop.length / BUS_VEHICLE.vMax) * 1000) + stops.length * BUS_VEHICLE.dwellMinMs,
    stops,
    depotOut,
    depotIn,
    depotInFromS,
    legs: [],
    audit: { ok: true, problems: [], minRadius: 0, maxGap: 5, swept: true },
  };
}

function makeDepot(): CompiledBusDepot {
  const slotOut: BusPath[] = [];
  const slotIn: BusPath[] = [];
  const aisle: Xy = { x: ROAD_POINT.x, y: AISLE_Y };
  for (const x of SLOT_X) slotOut.push(makePath(`yard.slotOut.${x}`, [{ x, y: SLOT_Y }, { x, y: AISLE_Y }, aisle, ROAD_POINT], false));
  for (const x of SLOT_X) slotIn.push(makePath(`yard.slotIn.${x}`, [ROAD_POINT, aisle, { x, y: AISLE_Y }, { x, y: SLOT_Y }], false));
  return {
    gate: aisle,
    aisleY: AISLE_Y,
    slots: SLOT_X.map((x) => ({ x, y: SLOT_Y, heading: Math.PI / 2 })),
    slotOut: (slot: number) => slotOut[slot],
    slotIn: (slot: number) => slotIn[slot],
    driveway: { x: ROAD_POINT.x - 30, y: AISLE_Y, w: 60, h: 190 },
  };
}

/**
 * 手搭路网。默认带路口冲突区（bus_1 汇入底边的地方）和车库冲突区；
 * 传 `zones: []` 可以得到没有路口冲突区的版本。
 */
export function fixtureNetwork(opts: { zones?: readonly BusConflictZone[] } = {}): BusNetwork {
  const loop1 = makePath('bus_1.loop', [FIXTURE_STOP_XY.bus_magic, JUNCTION, CORNERS.bl, CORNERS.tl, FORK], true);
  const loop2 = makePath('bus_2.loop', [FIXTURE_STOP_XY.bus_home_s, CORNERS.br, CORNERS.bl, CORNERS.tl, CORNERS.tr], true);
  const depotIn = makePath('depotIn', [{ x: EXIT_X, y: 1500 }, ROAD_POINT], false);
  const stops: Partial<Record<BusStopId, CompiledBusStop>> = {};
  for (const [id, at] of Object.entries(FIXTURE_STOP_XY)) stops[id as BusStopId] = stopOf(id as BusStopId, at);
  return {
    laneOffset: 30,
    routes: {
      bus_1: routeOf(
        'bus_1',
        loop1,
        [
          { stopId: 'bus_magic', s: 0 },
          { stopId: 'bus_market', s: MAGIC_TO_JUNCTION + 400 },
          { stopId: 'bus_bank', s: MAGIC_TO_JUNCTION + 1250 },
        ],
        makePath('bus_1.depotOut', [ROAD_POINT, FORK, FIXTURE_STOP_XY.bus_magic], false),
        depotIn,
        EXIT_S1,
      ),
      bus_2: routeOf(
        'bus_2',
        loop2,
        [
          { stopId: 'bus_home_s', s: 0 },
          { stopId: 'bus_company', s: 900 },
          { stopId: 'bus_market', s: 1700 },
          { stopId: 'bus_bank', s: 2550 },
        ],
        makePath('bus_2.depotOut', [ROAD_POINT, FORK, CORNERS.tr, FIXTURE_STOP_XY.bus_home_s], false),
        depotIn,
        EXIT_S2,
      ),
    },
    stops: stops as Readonly<Record<BusStopId, CompiledBusStop>>,
    depot: makeDepot(),
    zones: opts.zones ?? [FIXTURE_JUNCTION_ZONE],
    gateZone: FIXTURE_GATE_ZONE,
  };
}

/** 小镇当地时间（Asia/Shanghai，UTC+8 无夏令时）对应的 Unix 毫秒；日期固定为 2026-12-11 */
export function localAt(hour: number, minute: number, second = 0): number {
  return Date.UTC(2026, 11, 11, hour - 8, minute, second);
}
