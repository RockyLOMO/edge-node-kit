/**
 * 48 号路线编译器（纯逻辑，零 DOM 依赖）。
 *
 * 把 busContracts.ts 里的有向车道行程种子编译成沿真实车道的行驶路径：
 * - 车道 = 道路中心线向行驶方向右侧偏移 BUS_LANE_OFFSET（主街车行净宽 172、双向各 86，车道中心偏 43）；
 * - 每到路口，按种子声明的转向（右转 / 左转 / 直行）用一段与两侧车道相切的圆弧连接，不用直线硬连；
 * - 中央环路、回车区按右侧通行绕行（屏幕坐标 y 向下，沿角度递减方向行驶，车道在外侧）；
 * - 车库：车位并排、车头朝南，经场内通道、出入口连接道接到南住宅街；
 * - 每条路径都做审计：采样间距、最小转弯半径、整车包络全程落在车行面（或车库 / 连接道）内、
 *   车道在中心线右侧、朝向连续（不逆行）。审计不过的路线，场景不得开通。
 *
 * 屏幕坐标 y 向下。行驶方向 d=(dx,dy) 的右侧法向是 (−dy,dx)：朝东时右侧是南（+y），
 * 所以东西向道路的东行车道在中心线下方；朝北的车走中心线东侧，朝南的走西侧。
 */
import type { Vec2 } from '../../home/roomNav';
import { resamplePolyline } from '../navigation/roadGeometry';
import { ROAD_CROSS_SECTION, TOWN_JUNCTIONS, TOWN_ROADS, TOWN_WORLD_H, TOWN_WORLD_W, type JunctionDef } from '../town/townLayout';
import { BUS_DEPOT_DRIVEWAY, busStopAnchors48 } from '../town/townProps';
import { buildTownRoadNetwork, type TownRoadNetwork } from '../town/townRoadNetwork';
import {
  BUS_DEPOT_IN_LEG_SEEDS,
  BUS_DEPOT_OUT_LEG_SEEDS,
  BUS_DEPOT_SEED,
  BUS_LOOP_LEG_SEEDS,
  BUS_ROUTE_SEEDS,
  BUS_STOP_SEEDS,
  BUS_VEHICLE,
  busDoorAt,
  busBodyAt,
  type BusConflictZone,
  type BusLegEnd,
  type BusLegKind,
  type BusLegSeed,
  type BusNetwork,
  type BusPath,
  type BusPathPoint,
  type CompiledBusDepot,
  type CompiledBusLeg,
  type CompiledBusRoute,
  type CompiledBusStop,
  type BusRouteId,
  type BusStopId,
} from './busContracts';

/** 车道中心到道路中心线的距离：车行半宽的一半 */
export const BUS_LANE_OFFSET = ROAD_CROSS_SECTION.main.vehicleHalf / 2;

/** 相邻采样点的最大间距（世界单位） */
const SAMPLE_STEP = 6;
/**
 * 刚性长车左转时外角距弯心 hypot(R + 半宽, 半长)，直道先沿本车道内收，再走大半径相切弧。
 * 右转摆向路口内部；车库出入口用自己的半径与宽度，全程由 auditPath 复核车身扫掠。
 */
const TURN_RADIUS = { right: 40, left: 314, gate: 112 } as const;
/** 出口方向受限时，先用大半径容纳长车的外摆，再以相切小弧接短车道。 */
interface TurnTransition { readonly fraction: number; readonly radius: number }
const DEPOT_ENTRY: TurnTransition = { fraction: 1 / 3, radius: 225 };
export const BUS_LEFT_INSET = 12;
const SHIFT_RUN = 160;
/** 环道留出车身外角及道路栅格的余量。 */
export const BUS_RING_INSET = 8;
const DEPOT_IN_LEAD = TURN_RADIUS.left + SHIFT_RUN + BUS_LANE_OFFSET;

type Turn = NonNullable<BusLegSeed['turn']>;
type Dir = 1 | -1;
const TAU = Math.PI * 2;

/** 一条按弧长参数化的中心线 */
interface Curve {
  readonly id: string;
  readonly pts: readonly Vec2[];
  readonly cum: readonly number[];
  readonly length: number;
  readonly closed: boolean;
  /** 线段序号的空间索引（24 见方一格），第一次做投影时建好 */
  cells?: Map<number, number[]>;
}

// ───────────────────── 基础几何 ─────────────────────

const len = (a: Vec2, b: Vec2): number => Math.hypot(b.x - a.x, b.y - a.y);
/** 审计信息里的坐标 / 向量写法 */
const pt = (p: Vec2): string => `(${p.x.toFixed(1)},${p.y.toFixed(1)})`;
const cross = (ax: number, ay: number, bx: number, by: number): number => ax * by - ay * bx;
const EPS = 1e-6;

function makeCurve(id: string, pts: readonly Vec2[], closed: boolean): Curve {
  const cum: number[] = [0];
  for (let i = 1; i < pts.length; i += 1) cum.push(cum[i - 1] + len(pts[i - 1], pts[i]));
  const length = closed ? cum[cum.length - 1] + len(pts[pts.length - 1], pts[0]) : cum[cum.length - 1];
  return { id, pts, cum, length, closed };
}

/** 闭合曲线的弧长回绕；开放曲线不做回绕 */
function wrapS(c: Curve, s: number): number {
  if (c.closed) {
    const m = ((s % c.length) + c.length) % c.length;
    return m >= c.length - EPS ? 0 : m;
  }
  return s < 0 ? 0 : s > c.length ? c.length : s;
}

function curveIndexOf(c: Curve, s: number): number {
  // 采样等距，可以直接估位再校正
  let i = Math.min(c.pts.length - 2, Math.max(0, Math.floor(s / SAMPLE_STEP) - 1));
  while (i > 0 && c.cum[i] > s) i -= 1;
  while (i < c.pts.length - 2 && c.cum[i + 1] <= s) i += 1;
  return i;
}

function curvePointAt(c: Curve, s: number): Vec2 {
  const ss = wrapS(c, s);
  if (ss >= c.length - EPS) return { ...(c.closed ? c.pts[0] : c.pts[c.pts.length - 1]) };
  const i = curveIndexOf(c, ss);
  const a = c.pts[i];
  const b = c.pts[i + 1];
  const segLen = c.cum[i + 1] - c.cum[i];
  const t = segLen < EPS ? 0 : (ss - c.cum[i]) / segLen;
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

/** 曲线在 s 处沿「采样顺序」方向的单位切向 */
function curveTangentAt(c: Curve, s: number): Vec2 {
  const e = 1.5;
  const a = curvePointAt(c, s - e);
  const b = curvePointAt(c, s + e);
  const d = len(a, b);
  if (d < EPS) {
    const i = Math.min(c.pts.length - 2, Math.max(0, curveIndexOf(c, wrapS(c, s))));
    const p = c.pts[i];
    const q = c.pts[i + 1];
    const dd = len(p, q) || 1;
    return { x: (q.x - p.x) / dd, y: (q.y - p.y) / dd };
  }
  return { x: (b.x - a.x) / d, y: (b.y - a.y) / d };
}

/** 投影索引的格宽：点离中心线 48 以内时只看周围 5×5 格就能找到真正的最近线段 */
const PROJECT_CELL = 24;

/** 格子序号：两个方向的格子都平移 2048 格再拼接，坐标在 ±49152 以内不会串格 */
const cellKey = (cx: number, cy: number): number => (cx + 2048) * 4096 + (cy + 2048);

/** 中心线线段的空间索引：每格里的线段序号（第一次用到时建） */
function curveCells(c: Curve): Map<number, number[]> {
  let cells = c.cells;
  if (!cells) {
    cells = new Map();
    for (let i = 0; i < c.pts.length - 1; i += 1) {
      const a = c.pts[i];
      const b = c.pts[i + 1];
      const x0 = Math.floor(Math.min(a.x, b.x) / PROJECT_CELL);
      const x1 = Math.floor(Math.max(a.x, b.x) / PROJECT_CELL);
      const y0 = Math.floor(Math.min(a.y, b.y) / PROJECT_CELL);
      const y1 = Math.floor(Math.max(a.y, b.y) / PROJECT_CELL);
      for (let cx = x0; cx <= x1; cx += 1) {
        for (let cy = y0; cy <= y1; cy += 1) {
          const key = cellKey(cx, cy);
          const bucket = cells.get(key);
          if (bucket) bucket.push(i);
          else cells.set(key, [i]);
        }
      }
    }
    c.cells = cells;
  }
  return cells;
}

/**
 * 点到曲线的最近弧长位置与距离。中心线按 6 单位采样（外圈一圈约两千段），
 * 先查点周围 5×5 格里的线段；最近距离不超过两格就一定是全局最近，否则整条扫一遍（路口、站点、车道点都在 48 以内）。
 */
function curveProject(c: Curve, p: Vec2): { s: number; dist: number } {
  let best = { s: 0, dist: Infinity };
  const consider = (i: number): void => {
    const a = c.pts[i];
    const b = c.pts[i + 1];
    const segLen = c.cum[i + 1] - c.cum[i];
    if (segLen < EPS) return;
    const t = Math.max(0, Math.min(1, ((p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y)) / (segLen * segLen)));
    const dist = Math.hypot(p.x - (a.x + (b.x - a.x) * t), p.y - (a.y + (b.y - a.y) * t));
    if (dist < best.dist) best = { s: c.cum[i] + segLen * t, dist };
  };
  const cells = curveCells(c);
  const cx = Math.floor(p.x / PROJECT_CELL);
  const cy = Math.floor(p.y / PROJECT_CELL);
  for (let gx = cx - 2; gx <= cx + 2; gx += 1) {
    for (let gy = cy - 2; gy <= cy + 2; gy += 1) {
      for (const i of cells.get(cellKey(gx, gy)) ?? []) consider(i);
    }
  }
  if (best.dist > PROJECT_CELL * 2) {
    for (let i = 0; i < c.pts.length - 1; i += 1) consider(i);
  }
  return best;
}

// ───────────────────── 路径片段 ─────────────────────

/** 路径片段：点序列 + 每个点的限速 + 是否「在道路车道上」（右侧偏移检查只查这些点） */
interface Frag {
  pts: Vec2[];
  limits: number[];
  onLane: boolean[];
  /** 这一段的弧长（拼 / 裁 / 延长时增量维护，不用每次重算整条） */
  length: number;
  /** 这段路径接下去要用的那一头在某个圆的车道上（中央环路、回车区）：它与直线的连接按圆弧相切来算 */
  circle?: CircleLane;
}

/** 圆形车道：圆心、半径和绕行方向（+1 = 径向角递增，右弯；−1 = 递减，左弯） */
interface CircleLane {
  readonly ox: number;
  readonly oy: number;
  readonly r: number;
  readonly sense: 1 | -1;
}

const unit = (a: Vec2, b: Vec2): Vec2 => {
  const d = len(a, b);
  return d < EPS ? { x: 1, y: 0 } : { x: (b.x - a.x) / d, y: (b.y - a.y) / d };
};

function cumOf(pts: readonly Vec2[]): number[] {
  const cum: number[] = [0];
  for (let i = 1; i < pts.length; i += 1) cum.push(cum[i - 1] + len(pts[i - 1], pts[i]));
  return cum;
}

const fragLength = (f: Frag): number => f.length;

function fragOf(pts: Vec2[], limit: number, onLane: boolean, circle?: CircleLane): Frag {
  let length = 0;
  for (let i = 1; i < pts.length; i += 1) length += len(pts[i - 1], pts[i]);
  return { pts, limits: pts.map(() => limit), onLane: pts.map(() => onLane), length, ...(circle ? { circle } : {}) };
}

/** 按弧长截取 [from, to]，两端落点精确；端点的限速与车道标记取所在线段 */
function sliceFrag(f: Frag, from: number, to: number): Frag {
  const cum = cumOf(f.pts);
  const total = cum[cum.length - 1];
  const a = Math.max(0, Math.min(total, from));
  const b = Math.max(a, Math.min(total, to));
  const segAt = (s: number): number => {
    let i = 0;
    while (i < cum.length - 2 && cum[i + 1] <= s + EPS) i += 1;
    return i;
  };
  const pointAt = (s: number): Vec2 => {
    const i = segAt(s);
    const seg = cum[i + 1] - cum[i];
    const t = seg < EPS ? 0 : (s - cum[i]) / seg;
    return { x: f.pts[i].x + (f.pts[i + 1].x - f.pts[i].x) * t, y: f.pts[i].y + (f.pts[i + 1].y - f.pts[i].y) * t };
  };
  const ia = segAt(a);
  const pts: Vec2[] = [pointAt(a)];
  const limits: number[] = [f.limits[ia]];
  const onLane: boolean[] = [f.onLane[ia]];
  for (let i = 0; i < f.pts.length; i += 1) {
    if (cum[i] > a + EPS && cum[i] < b - EPS) {
      pts.push(f.pts[i]);
      limits.push(f.limits[i]);
      onLane.push(f.onLane[i]);
    }
  }
  if (b > a + EPS) {
    const ib = segAt(b);
    pts.push(pointAt(b));
    limits.push(f.limits[ib]);
    onLane.push(f.onLane[ib]);
  }
  return { pts, limits, onLane, length: b - a, ...(f.circle ? { circle: f.circle } : {}) };
}

/** 折线末端 / 起点处的单位方向：从端点往里取够 10 单位的基线，减少折线弦误差 */
function dirAt(pts: readonly Vec2[], atEnd: boolean): Vec2 {
  const n = pts.length;
  const tip = atEnd ? n - 1 : 0;
  for (let k = 1; k < n; k += 1) {
    const j = atEnd ? n - 1 - k : k;
    // 都写成「从靠里的点指向端点」再转成前进方向：末端的前进方向指向端点，起点的前进方向从端点指出去
    if (len(pts[tip], pts[j]) >= 10 || k === n - 1) return atEnd ? unit(pts[j], pts[tip]) : unit(pts[tip], pts[j]);
  }
  return { x: 1, y: 0 };
}

/** 沿末端 / 起点的方向直线延长 dist：延长出来的点不在车道上，按弯道限速 */
function extendFrag(f: Frag, dist: number, atEnd: boolean): void {
  if (dist <= EPS) return;
  const dir = dirAt(f.pts, atEnd);
  const base = atEnd ? f.pts[f.pts.length - 1] : f.pts[0];
  const n = Math.max(1, Math.ceil(dist / SAMPLE_STEP));
  for (let k = 1; k <= n; k += 1) {
    const d = (dist * k) / n;
    if (atEnd) {
      f.pts.push({ x: base.x + dir.x * d, y: base.y + dir.y * d });
      f.limits.push(BUS_VEHICLE.vCurve);
      f.onLane.push(false);
    } else {
      f.pts.unshift({ x: base.x + dir.x * d, y: base.y + dir.y * d });
      f.limits.unshift(BUS_VEHICLE.vCurve);
      f.onLane.unshift(false);
    }
    // 每一步都是 dist 的整数分之一，长度按步长累加
    f.length += dist / n;
  }
}

/** 把 b 接到 a 的后面（首尾重合的点只留一个） */
function appendFrag(a: Frag, b: Frag): void {
  let prev = a.pts[a.pts.length - 1];
  const start = b.pts.length > 1 && len(prev, b.pts[0]) < EPS ? 1 : 0;
  for (let i = start; i < b.pts.length; i += 1) {
    const p = b.pts[i];
    a.length += len(prev, p);
    prev = p;
    a.pts.push(p);
    a.limits.push(b.limits[i]);
    a.onLane.push(b.onLane[i]);
  }
}

/** 从 start（朝向 da）转到 end 的相切圆弧：右转圆心在行进方向右侧，左转在左侧；半径由 start、da、end 三者确定 */
function arcFrag(start: Vec2, da: Vec2, end: Vec2, right: boolean, radius: number): Frag {
  const n: Vec2 = right ? { x: -da.y, y: da.x } : { x: da.y, y: -da.x };
  const c = { x: start.x + n.x * radius, y: start.y + n.y * radius };
  const a0 = Math.atan2(start.y - c.y, start.x - c.x);
  let a1 = Math.atan2(end.y - c.y, end.x - c.x);
  // 屏幕坐标 y 向下：右转时角度递增，左转时递减
  if (right) {
    while (a1 < a0 + EPS) a1 += Math.PI * 2;
  } else {
    while (a1 > a0 - EPS) a1 -= Math.PI * 2;
  }
  const arcLen = Math.abs(a1 - a0) * radius;
  // 半径不到 100 的转角（路口、车库）采样加密到 3：车身每步只转几度
  const count = Math.max(2, Math.ceil(arcLen / (radius < 100 ? 3 : SAMPLE_STEP)) + 1);
  const pts: Vec2[] = [];
  for (let k = 0; k < count; k += 1) {
    const a = a0 + ((a1 - a0) * k) / (count - 1);
    pts.push({ x: c.x + Math.cos(a) * radius, y: c.y + Math.sin(a) * radius });
  }
  return fragOf(pts, BUS_VEHICLE.vCurve, false);
}

/** d 的右侧法向（屏幕坐标 y 向下） */
const rightOf = (d: Vec2): Vec2 => ({ x: -d.y, y: d.x });
/** d 的左侧法向 */
const leftOf = (d: Vec2): Vec2 => ({ x: d.y, y: -d.x });

// ───────────────────── 路口连接 ─────────────────────

/** 最近一次连接从 a 的末端裁掉（正）或延长（负）了多少：前一段的长度要跟着改 */
let joinTrim = 0;

/** 把裁剪 / 拼接后的片段写回 a */
function adopt(a: Frag, head: Frag): void {
  if (head === a) return;
  a.pts = head.pts;
  a.limits = head.limits;
  a.onLane = head.onLane;
  a.length = head.length;
}

/**
 * 把 a（已经开到路口的车道）和 b（路口之后的车道）接起来，结果写回 a。
 * 两条都是直线车道时用相切圆弧连接：a 的末端、b 的起点都按「两条车道线的交点」重新裁 / 接——
 * 裁掉越过交点的部分，不够的沿原方向直线延长到圆弧起点；有一头是圆形车道（中央环路、回车区）时按圆弧相切求切点。
 * 接不上（方向相反、要裁的比车道本身还长、方向和种子声明的不一致）时记下问题并返回 −1。
 * anyTurn：种子没有声明转向（回库路径从环线上岔开的那个路口）时，按两条车道的实际关系决定左转还是右转。
 * 返回值：接上去的圆弧长度（直线相接为 0）。
 */
function joinFrags(
  a: Frag, b: Frag, turn: Turn | undefined, where: string, problems: string[],
  anyTurn = false, forcedRadius?: number, transition?: TurnTransition,
): number {
  if (a.circle && !b.circle) return joinCircleLine(a, b, turn !== 'left', where, problems, forcedRadius);
  if (b.circle && !a.circle) return joinLineCircle(a, b, turn !== 'left', where, problems, forcedRadius);
  const aEnd = a.pts[a.pts.length - 1];
  const bStart = b.pts[0];
  const da = dirAt(a.pts, true);
  const db = dirAt(b.pts, false);
  const crossV = cross(da.x, da.y, db.x, db.y);
  const dot = da.x * db.x + da.y * db.y;
  const phi = Math.atan2(Math.abs(crossV), dot);
  if (phi < 0.03) {
    // 同向：直接接上（同一条路接着走）
    const gap = len(aEnd, bStart);
    if (gap > 8) problems.push(`${where}: 两条同向车道相距 ${gap.toFixed(0)}，接不上（前段末端 ${pt(aEnd)} 朝 ${pt(da)}，后段起点 ${pt(bStart)} 朝 ${pt(db)}）`);
    appendFrag(a, b);
    a.circle = undefined;
    return 0;
  }
  const right = crossV > 0;
  const want = turn;
  if (want && want !== 'straight' && want !== (right ? 'right' : 'left')) {
    problems.push(`${where}: 种子写的是${turn === 'left' ? '左' : '右'}转，实际车道是${right ? '右' : '左'}转（前段末端 ${pt(aEnd)} 朝 ${pt(da)}，后段起点 ${pt(bStart)} 朝 ${pt(db)}）`);
    joinTrim = 0;
    return -1;
  }
  if ((!want || want === 'straight') && !anyTurn) {
    problems.push(`${where}: 这里没有声明转弯，两条车道却相差 ${(phi * 180) / Math.PI}°`);
    joinTrim = 0;
    return -1;
  }
  const radius = forcedRadius ?? TURN_RADIUS[right ? 'right' : 'left'];
  const rx = bStart.x - aEnd.x;
  const ry = bStart.y - aEnd.y;
  const u = cross(rx, ry, db.x, db.y) / crossV;
  const v = cross(rx, ry, da.x, da.y) / crossV;
  // 圆弧总位移沿两段车道的分量，就是交点到前后切点的长度。双弧共用中间切线。
  const firstAngle = transition ? phi * transition.fraction : phi;
  const first = turnEnd({ x: 0, y: 0 }, da, right, radius, firstAngle);
  const delta = transition ? turnEnd(first.end, first.d1, right, transition.radius, phi - firstAngle).end : first.end;
  const cutA = cross(delta.x, delta.y, db.x, db.y) / crossV - u;
  const cutB = v + cross(da.x, da.y, delta.x, delta.y) / crossV;
  const lenA = fragLength(a);
  const lenB = fragLength(b);
  if (cutA > lenA + EPS) {
    problems.push(`${where}: 转弯前要裁掉 ${cutA.toFixed(0)}，这段车道只有 ${lenA.toFixed(0)}`);
    joinTrim = 0;
    return -1;
  }
  if (cutB > lenB - EPS) {
    problems.push(`${where}: 转弯后要裁掉 ${cutB.toFixed(0)}，这段车道只有 ${lenB.toFixed(0)}`);
    joinTrim = 0;
    return -1;
  }
  if (cutA < -JUNCTION_REACH || cutB < -EPS) {
    problems.push(`${where}: 两条车道的交点离路口太远（前 ${(-cutA).toFixed(0)} / 后 ${cutB.toFixed(0)}）`);
    joinTrim = 0;
    return -1;
  }
  const head = cutA > EPS ? sliceFrag(a, 0, lenA - cutA) : a;
  if (cutA < -EPS) extendFrag(head, -cutA, true);
  joinTrim = cutA;
  const tail = cutB > EPS ? sliceFrag(b, cutB, lenB) : b;
  const start = head.pts[head.pts.length - 1];
  const end = transition ? { x: start.x + first.end.x, y: start.y + first.end.y } : tail.pts[0];
  const arc = arcFrag(start, da, end, right, radius);
  if (transition) appendFrag(arc, arcFrag(end, first.d1, tail.pts[0], right, transition.radius));
  const arcLen = fragLength(arc);
  appendFrag(head, arc);
  appendFrag(head, tail);
  adopt(a, head);
  a.circle = undefined;
  return arcLen;
}

/** 车道线交点允许离原车道端点多远（路口范围内的直线延长） */
const JUNCTION_REACH = 170;

// ───────────────────── 车道 ─────────────────────

/** 一条道路链（重采样后的中心线）及其在路网里的原始定义 */
interface Road {
  readonly def: (typeof TOWN_ROADS)[number];
  readonly curve: Curve;
  /** 每个采样点的切向量（沿采样顺序；[2i]、[2i+1]）和是否弯道，第一次用到时算好 */
  tangents?: { readonly tan: Float64Array; readonly bend: Uint8Array };
}

/** 道路中心线上每个采样点的切向量和弯道标记：几条路径共用同一条路，只算一次 */
function roadTangents(road: Road): { readonly tan: Float64Array; readonly bend: Uint8Array } {
  let out = road.tangents;
  if (!out) {
    const n = road.curve.pts.length;
    const tan = new Float64Array(n * 2);
    const bend = new Uint8Array(n);
    const def = road.def;
    // 只有起终点的直路：全线同一个方向，没有弯道
    const straight = !def.closed && !def.circle && !def.terminal && def.points.length === 2;
    const first = straight ? unit({ x: def.points[0].x, y: def.points[0].y }, { x: def.points[1].x, y: def.points[1].y }) : null;
    for (let i = 0; i < n; i += 1) {
      if (first) {
        tan[i * 2] = first.x;
        tan[i * 2 + 1] = first.y;
      } else {
        const t = curveTangentAt(road.curve, road.curve.cum[i]);
        tan[i * 2] = t.x;
        tan[i * 2 + 1] = t.y;
        bend[i] = isBend(road.curve, road.curve.cum[i]) ? 1 : 0;
      }
    }
    out = { tan, bend };
    road.tangents = out;
  }
  return out;
}

type Roads = ReadonlyMap<string, Road>;

function roadsOf(network: TownRoadNetwork): Roads {
  const out = new Map<string, Road>();
  for (const def of TOWN_ROADS) {
    const geometry = def.id === 'ring' ? network.ring : network.chains.find((c) => c.id === def.id);
    if (!geometry) continue;
    out.set(def.id, { def, curve: makeCurve(def.id, resamplePolyline(geometry.samples, SAMPLE_STEP, geometry.closed), geometry.closed) });
  }
  return out;
}

const junctionPoint = (id: string): Vec2 | null => {
  const j = TOWN_JUNCTIONS.find((x) => x.id === id);
  return j ? { x: j.x, y: j.y } : null;
};

/** 中心线上某点附近是不是弯道（前后各看 6 单位，方向转过的角度） */
function isBend(c: Curve, s: number): boolean {
  const a = curveTangentAt(c, s - SAMPLE_STEP);
  const b = curveTangentAt(c, s + SAMPLE_STEP);
  return Math.abs(Math.atan2(cross(a.x, a.y, b.x, b.y), a.x * b.x + a.y * b.y)) > 0.02;
}

/**
 * 道路链上从 s0 走到 s1 的车道（dir=+1 沿采样顺序，−1 逆着）：中心线向行进方向右侧偏移，到左弯前渐进内收。
 * 闭合曲线的弧长回绕；采样间距 4。
 */
function laneFrag(
  road: Road, s0: number, s1: number, dir: Dir, where: string, problems: string[], entry?: Turn, exit?: Turn,
): Frag {
  const c = road.curve;
  const { pts: line, cum } = c;
  const { tan, bend } = roadTangents(road);
  const span = c.closed ? ((((dir > 0 ? s1 - s0 : s0 - s1) % c.length) + c.length) % c.length) : Math.abs(s1 - s0);
  const count = Math.max(1, Math.ceil(span / 4));
  // 左转前后只在右侧车道内横移。相连的短弯之间保持内收，避免不足一车长内反复摆动。
  const step = span / count;
  const inset = new Float64Array(count + 1);
  let last = -Infinity;
  for (let k = 0; k <= count; k += 1) {
    const s = k * step;
    const i = curveIndexOf(c, wrapS(c, s0 + dir * s));
    const leftBend = bend[i] && dir * cross(tan[i * 2], tan[i * 2 + 1], tan[i * 2 + 2], tan[i * 2 + 3]) < 0;
    if (!leftBend && !(entry === 'left' && s <= TURN_RADIUS.left) && !(exit === 'left' && span - s <= TURN_RADIUS.left)) continue;
    if ((k - last) * step < 2 * SHIFT_RUN) inset.fill(BUS_LEFT_INSET, last + 1, k);
    inset[k] = BUS_LEFT_INSET;
    last = k;
  }
  if (last >= 0) {
    for (const dir of [1, -1]) {
      let distance = Infinity;
      for (let k = dir > 0 ? 0 : count; k >= 0 && k <= count; k += dir) {
        distance = inset[k] === BUS_LEFT_INSET ? 0 : distance + step;
        if (distance >= SHIFT_RUN) continue;
        const t = 1 - distance / SHIFT_RUN;
        inset[k] = Math.max(inset[k], BUS_LEFT_INSET * t * t * (3 - 2 * t));
      }
    }
  }
  const pts: Vec2[] = [];
  const limits: number[] = [];
  for (let k = 0; k <= count; k += 1) {
    const ss = wrapS(c, c.closed ? s0 + dir * ((span * k) / count) : s0 + ((s1 - s0) * k) / count);
    const i = curveIndexOf(c, ss);
    const seg = cum[i + 1] - cum[i];
    const t = seg < EPS ? 0 : (ss - cum[i]) / seg;
    const dx = dir * (tan[i * 2] + (tan[i * 2 + 2] - tan[i * 2]) * t);
    const dy = dir * (tan[i * 2 + 1] + (tan[i * 2 + 3] - tan[i * 2 + 1]) * t);
    const lane = BUS_LANE_OFFSET - inset[k];
    pts.push({ x: line[i].x + (line[i + 1].x - line[i].x) * t - dy * lane, y: line[i].y + (line[i + 1].y - line[i].y) * t + dx * lane });
    limits.push(bend[i] ? BUS_VEHICLE.vCurve : BUS_VEHICLE.vMax);
  }
  let length = 0;
  for (let i = 1; i < pts.length; i += 1) length += len(pts[i - 1], pts[i]);
  const frag = { pts, limits, onLane: pts.map(() => true), length };
  checkRightSide(road, frag, dir, inset, where, problems);
  return frag;
}

/** 圆形车道：从径向角 thetaIn 绕到 thetaOut（角度递减 = 右侧通行的逆时针绕行），全程弯道限速 */
function circleLaneFrag(center: Vec2, radius: number, thetaIn: number, thetaOut: number): Frag {
  const sense: 1 | -1 = thetaOut < thetaIn ? -1 : 1;
  const arcLen = Math.abs(thetaOut - thetaIn) * radius;
  const count = Math.max(2, Math.ceil(arcLen / SAMPLE_STEP));
  const pts: Vec2[] = [];
  for (let k = 0; k <= count; k += 1) {
    const a = thetaIn + ((thetaOut - thetaIn) * k) / count;
    pts.push({ x: center.x + Math.cos(a) * radius, y: center.y + Math.sin(a) * radius });
  }
  return fragOf(pts, BUS_VEHICLE.vCurve, false, { ox: center.x, oy: center.y, r: radius, sense });
}

/** 一段直线（从 from 到 to），按 yard 限速 */
function lineFrag(from: Vec2, to: Vec2, limit = BUS_VEHICLE.vDepot): Frag {
  const d = len(from, to);
  const count = Math.max(1, Math.ceil(d / SAMPLE_STEP));
  const pts: Vec2[] = [];
  for (let k = 0; k <= count; k += 1) pts.push({ x: from.x + ((to.x - from.x) * k) / count, y: from.y + ((to.y - from.y) * k) / count });
  return fragOf(pts, limit, false);
}

// ───────────────────── 圆形车道与直线的相切连接 ─────────────────────

/** 圆形车道上某点的行进方向（右弯 = 径向角递增时朝向径向量的右侧） */
function circleHeading(c: CircleLane, p: Vec2): Vec2 {
  const a = Math.atan2(p.y - c.oy, p.x - c.ox);
  return c.sense > 0 ? { x: -Math.sin(a), y: Math.cos(a) } : { x: Math.sin(a), y: -Math.cos(a) };
}

/** 圆形车道上从 p0 沿绕行方向到 p 的弧长（0 ≤ 结果 < 2πr） */
function circleArcLen(c: CircleLane, p0: Vec2, p: Vec2): number {
  const a0 = Math.atan2(p0.y - c.oy, p0.x - c.ox);
  const a1 = Math.atan2(p.y - c.oy, p.x - c.ox);
  return ((((c.sense > 0 ? a1 - a0 : a0 - a1) % TAU) + TAU) % TAU) * c.r;
}

interface Fillet {
  /** 直线上的切点：从 p 沿 d 量（负 = 在 p 之前） */
  readonly t: number;
  /** 圆形车道上的切点 */
  readonly point: Vec2;
  /** 圆形车道上切点处的行进方向 */
  readonly heading: Vec2;
}

/**
 * 直线（过 p、方向 d）和圆形车道 c 之间、朝 right 方向、半径 radius 的转角圆弧：
 * 圆心在直线转弯一侧、距直线 radius，与圆车道外切（两段弯向相反）或内切（同向弯）。
 * 直线上有两个候选切点：入环（直线在前）取沿行进方向先遇到的，出环（直线在后）取后遇到的。
 */
function filletLineCircle(p: Vec2, d: Vec2, right: boolean, radius: number, c: CircleLane, pick: 'first' | 'last'): Fillet | null {
  const n = right ? rightOf(d) : leftOf(d);
  const span = (right ? 1 : -1) === c.sense ? Math.abs(c.r - radius) : c.r + radius;
  const fx = p.x + n.x * radius - c.ox;
  const fy = p.y + n.y * radius - c.oy;
  // 圆心 C = p + n·R + d·t，|C − 圆心| = span → t² + 2(f·d)t + |f|² − span² = 0
  const half = fx * d.x + fy * d.y;
  const disc = half * half - (fx * fx + fy * fy - span * span);
  if (disc < 0 || span < EPS) return null;
  const root = Math.sqrt(disc);
  let found: Fillet | null = null;
  for (const t of [-half - root, -half + root]) {
    const k = c.r / span;
    const point = { x: c.ox + (fx + d.x * t) * k, y: c.oy + (fy + d.y * t) * k };
    const heading = circleHeading(c, point);
    // 真正的切点：入环是从直线方向转到圆上方向、出环是从圆上方向转到直线方向，都是朝 right 方向、不到半圈的转弯
    const forward = pick === 'first' ? cross(d.x, d.y, heading.x, heading.y) : cross(heading.x, heading.y, d.x, d.y);
    if ((right ? forward : -forward) <= 0 || d.x * heading.x + d.y * heading.y < 0) continue;
    found = { t, point, heading };
    if (pick === 'first') break;
  }
  return found;
}

/**
 * 切点来自解析圆，sliceFrag 却按折线弦长截断。把同一切点写回圆弧端点，
 * 避免把弧弦误差当作一段新的短直线，令长车在接缝处突然改变朝向。
 */
function setCircleTangent(f: Frag, start: boolean, point: Vec2): void {
  const i = start ? 0 : f.pts.length - 1;
  const neighbour = f.pts[start ? i + 1 : i - 1];
  if (neighbour) f.length += len(point, neighbour) - len(f.pts[i], neighbour);
  f.pts[i] = point;
}

/** 直线车道 → 圆形车道（驶入中央环路、驶入回车区） */
function joinLineCircle(a: Frag, b: Frag, right: boolean, where: string, problems: string[], forcedRadius?: number): number {
  const c = b.circle!;
  const da = dirAt(a.pts, true);
  const radius = forcedRadius ?? TURN_RADIUS[right ? 'right' : 'left'];
  const fil = filletLineCircle(a.pts[a.pts.length - 1], da, right, radius, c, 'first');
  const lenA = fragLength(a);
  const lenB = fragLength(b);
  const cutB = fil ? circleArcLen(c, b.pts[0], fil.point) : Infinity;
  if (!fil || fil.t < -lenA - EPS || fil.t > JUNCTION_REACH || cutB > lenB - EPS) {
    if (fil) problems.push(`${where}: 入环切点 t=${fil.t.toFixed(1)} 圆上裁 ${cutB.toFixed(1)}（圆车道长 ${lenB.toFixed(1)}，直线长 ${lenA.toFixed(1)}，圆 r=${c.r} 绕行 ${c.sense}）`);
    problems.push(`${where}: 直线车道接不上圆形车道（做不出半径 ${radius} 的${right ? '右' : '左'}转，或圆形车道不够长）`);
    joinTrim = 0;
    return -1;
  }
  const head = fil.t < -EPS ? sliceFrag(a, 0, lenA + fil.t) : a;
  const tail = cutB > EPS ? sliceFrag(b, cutB, lenB) : b;
  setCircleTangent(tail, true, fil.point);
  if (fil.t > EPS) extendFrag(head, fil.t, true);
  joinTrim = -fil.t;
  const arc = arcFrag(head.pts[head.pts.length - 1], da, fil.point, right, radius);
  const arcLen = fragLength(arc);
  appendFrag(head, arc);
  appendFrag(head, tail);
  adopt(a, head);
  a.circle = c;
  return arcLen;
}

/** 圆形车道 → 直线车道（驶出中央环路、从回车区驶出） */
function joinCircleLine(a: Frag, b: Frag, right: boolean, where: string, problems: string[], forcedRadius?: number): number {
  const c = a.circle!;
  const db = dirAt(b.pts, false);
  const radius = forcedRadius ?? TURN_RADIUS[right ? 'right' : 'left'];
  const fil = filletLineCircle(b.pts[0], db, right, radius, c, 'last');
  const lenA = fragLength(a);
  const lenB = fragLength(b);
  const cutA = fil ? circleArcLen(c, fil.point, a.pts[a.pts.length - 1]) : Infinity;
  if (!fil || fil.t > lenB - EPS || fil.t < -JUNCTION_REACH || cutA > lenA - EPS) {
    if (fil) problems.push(`${where}: 出环切点 t=${fil.t.toFixed(1)} 圆上裁 ${cutA.toFixed(1)}（圆车道长 ${lenA.toFixed(1)}，直线长 ${lenB.toFixed(1)}，圆 r=${c.r} 绕行 ${c.sense}）`);
    problems.push(`${where}: 圆形车道接不上直线车道（做不出半径 ${radius} 的${right ? '右' : '左'}转，或圆形车道不够长）`);
    joinTrim = 0;
    return -1;
  }
  const head = cutA > EPS ? sliceFrag(a, 0, lenA - cutA) : a;
  const tail = fil.t > EPS ? sliceFrag(b, fil.t, lenB) : b;
  setCircleTangent(head, false, fil.point);
  if (fil.t < -EPS) extendFrag(tail, -fil.t, false);
  joinTrim = cutA;
  const arc = arcFrag(fil.point, fil.heading, tail.pts[0], right, radius);
  const arcLen = fragLength(arc);
  appendFrag(head, arc);
  appendFrag(head, tail);
  adopt(a, head);
  a.circle = undefined;
  return arcLen;
}

/**
 * 中央环路的车道：右侧通行、逆时针绕行，车道在环外侧（常规车道偏移扣除外角净距）。
 * 从 junc 那条臂驶入、绕差不多一整圈、再从同一条臂驶出；两端落在进出车道中心线与环车道的交点上。
 */
function ringLane(road: Road, junc: Vec2): Frag {
  const circle = road.def.circle!;
  const r = circle.radius + BUS_LANE_OFFSET - BUS_RING_INSET;
  const alpha = Math.asin(BUS_LANE_OFFSET / r);
  const arm = Math.atan2(junc.y - circle.y, junc.x - circle.x);
  return circleLaneFrag({ x: circle.x, y: circle.y }, r, arm - alpha, arm + alpha - TAU);
}

/**
 * 终点回车区的车道：车行圆面里居中的圆，从西行车道进、逆时针绕大半圈、从东行车道出。
 * 半径取「车行面半径 − 车道偏移」，但车身在这条圆上车头 / 车尾的外侧角离圆心 hypot(r + 半宽, 半长)，
 * 不能超过车行圆面半径（160）：超过就把半径收到刚好留 6 的余量。
 */
function terminalLane(terminal: { readonly x: number; readonly y: number; readonly radius: number }): Frag {
  const halfLength = BUS_VEHICLE.length / 2;
  const halfWidth = BUS_VEHICLE.width / 2;
  const fitted = Math.sqrt(Math.max(0, (terminal.radius - 6) ** 2 - halfLength * halfLength)) - halfWidth;
  const r = Math.min(terminal.radius - BUS_LANE_OFFSET, fitted);
  const alpha = Math.asin(BUS_LANE_OFFSET / r);
  return circleLaneFrag({ x: terminal.x, y: terminal.y }, r, -alpha, alpha - TAU);
}

/** 把带半径的圆面当成它的圆心点（端点换算只要圆心） */
const centreOf = (c: { readonly x: number; readonly y: number }): Vec2 => ({ x: c.x, y: c.y });

/** 从 start（朝向 d0）转 angle 弧度（right = 向右）之后的落点与朝向（屏幕坐标 y 向下：角度递增 = 右转） */
function turnEnd(start: Vec2, d0: Vec2, right: boolean, radius: number, angle: number): { end: Vec2; d1: Vec2 } {
  const n = right ? rightOf(d0) : leftOf(d0);
  const cs = Math.cos(angle);
  const sn = Math.sin(angle) * (right ? 1 : -1);
  const rx = -n.x * radius;
  const ry = -n.y * radius;
  return {
    end: { x: start.x + n.x * radius + rx * cs - ry * sn, y: start.y + n.y * radius + rx * sn + ry * cs },
    d1: { x: d0.x * cs - d0.y * sn, y: d0.x * sn + d0.y * cs },
  };
}

// ───────────────────── 行程种子 → 路径片段 ─────────────────────

/** 端点离道路中心线允许的最大偏差（路口、站点、出入口都落在道路中心线上或它的延长线上） */
const END_MAX_OFFSET = 4;
const SOUTH: Vec2 = { x: 0, y: 1 };

/** 一个行程端点换算成道路中心线上的弧长（沿采样点顺序） */
function endS(road: Road, end: BusLegEnd, terminal: Vec2, where: string, problems: string[]): number {
  let p: Vec2;
  if ('junction' in end) {
    p = junctionPoint(end.junction) ?? road.curve.pts[0];
    if (!junctionPoint(end.junction)) problems.push(`${where}: 路网里没有路口 ${end.junction}`);
  } else if ('stop' in end) {
    const seed = BUS_STOP_SEEDS.find((x) => x.id === end.stop);
    if (!seed || seed.roadId !== road.def.id) problems.push(`${where}: 站点 ${end.stop} 不在道路 ${road.def.id} 上`);
    p = seed ? { x: seed.wait.x, y: seed.roadCenterY } : road.curve.pts[0];
  } else {
    // 车库出入口、回车区圆心：取它们到这条道路中心线的垂足
    p = 'depotGate' in end ? { x: BUS_DEPOT_SEED.gate.x, y: BUS_DEPOT_SEED.gate.y } : terminal;
  }
  const proj = curveProject(road.curve, p);
  const foot = curvePointAt(road.curve, proj.s);
  const along = curveTangentAt(road.curve, proj.s);
  // 偏差只允许出现在与道路垂直的方向上（出入口在南住宅街北侧 190）；沿路方向必须对准
  const skew = Math.abs((p.x - foot.x) * along.x + (p.y - foot.y) * along.y);
  if (skew > END_MAX_OFFSET) problems.push(`${where}: ${JSON.stringify(end)} 沿道路方向偏了 ${skew.toFixed(0)}`);
  return proj.s;
}

/** 编译过程中的分段草稿（连接时会被裁短或接长） */
interface LegDraft {
  roadId: string;
  dir: Dir;
  kind: BusLegKind;
  length: number;
  turn?: 'right' | 'left' | 'straight' | 'loop';
}

interface Compiled {
  readonly frag: Frag;
  readonly legs: CompiledBusLeg[];
}

interface SeedOptions {
  /** 路径开头先接上的一段（出库：出入口通道；回库：环线上岔开之前的那截车道） */
  readonly lead?: Frag;
  /** lead 在分段清单里的名字（长度按 lead 实际的长短记） */
  readonly leadLeg?: Omit<LegDraft, 'length'>;
  /** lead 与第一段车道之间的转向；省略 = 种子没有声明，按两条车道的实际关系决定 */
  readonly firstTurn?: Turn;
  /** 路径最后接上的一段（回库：出入口通道） */
  readonly tail?: Frag;
  readonly tailTurn?: Turn;
  /** 首段转入主路的半径，末段转入短车道时的相切换弧配置。 */
  readonly leadRadius?: number;
  readonly tailTransition?: TurnTransition;
}

/** 复制一段路径片段（拼接会原地修改，公用的片段每条路径各拿一份） */
function cloneFrag(f: Frag): Frag {
  return { pts: f.pts.map((p) => ({ ...p })), limits: [...f.limits], onLane: [...f.onLane], length: f.length, ...(f.circle ? { circle: f.circle } : {}) };
}

/**
 * 把一组行程种子编译成一条路径：每段取道路右侧的车道，段与段之间按声明的转向用相切圆弧接起来；
 * 回库路径从环线上岔开的那个路口种子没有声明转向，按两条车道的实际关系决定。
 * 返回路径片段和分段清单（车道 / 转弯 / 环路 / 回车区 / 出入口通道各自的长度）。
 */
function compileSeeds(roads: Roads, terminal: Vec2, label: string, seeds: readonly BusLegSeed[], opts: SeedOptions, problems: string[]): Compiled {
  let acc: Frag = opts.lead ?? { pts: [], limits: [], onLane: [], length: 0 };
  const legs: LegDraft[] = [];
  let prevEnd: BusLegEnd | undefined;
  let prevTurn = opts.firstTurn;
  let prevRoad = opts.lead ? '出入口通道' : '';
  let anyTurn = opts.lead !== undefined && opts.firstTurn === undefined;
  if (opts.lead) legs.push({ ...(opts.leadLeg ?? { roadId: 'depot', dir: 1 as const, kind: 'depot' as const }), length: fragLength(opts.lead) });
  /** 接上一段：先记下转角圆弧，再把被裁 / 被延长的长度记到前一段上，最后记这一段车道自己的长度 */
  const attach = (roadId: string, dir: Dir, kind: BusLegKind, frag: Frag, joint: string, radius?: number, transition?: TurnTransition): boolean => {
    if (acc.pts.length === 0) {
      acc = frag;
      legs.push({ roadId, dir, kind, length: fragLength(frag) });
      return true;
    }
    joinTrim = 0;
    const before = fragLength(acc);
    // 圆弧的转向：两条车道相接处的行进方向（圆形车道取它起点上的绕行方向）
    const da = dirAt(acc.pts, true);
    const db = circleOrDir(frag);
    const turn: 'right' | 'left' = cross(da.x, da.y, db.x, db.y) > 0 ? 'right' : 'left';
    const arc = joinFrags(acc, frag, prevTurn, joint, problems, anyTurn, radius, transition);
    if (arc < 0) return false;
    const last = legs[legs.length - 1];
    if (last && joinTrim !== 0) last.length -= joinTrim;
    if (arc > 0) legs.push({ roadId, dir, kind: 'turn', length: arc, turn });
    const lane = fragLength(acc) - before - arc + joinTrim;
    if (lane > 0.5) legs.push({ roadId, dir, kind, length: lane });
    return true;
  };
  for (let i = 0; i < seeds.length; i += 1) {
    const seed = seeds[i];
    const where = `${label} 第 ${i + 1} 段（${seed.road}）`;
    const joint = acc.pts.length === 0 ? where : `${label} 第 ${i} 段接到第 ${i + 1} 段（${prevRoad} → ${seed.road}）`;
    const road = roads.get(seed.road);
    const from = seed.from ?? prevEnd;
    if (!road || !from) {
      problems.push(`${where}: ${road ? '没有起点' : '路网里没有这条道路'}`);
      break;
    }
    const pieces: Array<{ frag: Frag; kind: BusLegKind }> = [];
    if (road.def.circle) {
      const arm = 'junction' in from ? from.junction : 'junction' in seed.to ? seed.to.junction : '';
      pieces.push({ frag: ringLane(road, junctionPoint(arm) ?? road.curve.pts[0]), kind: 'ring' });
      if (seed.dir !== -1) problems.push(`${where}: 中央环路是逆时针单行，dir 必须是 -1`);
    } else {
      const frag = laneFrag(road, endS(road, from, terminal, where, problems), endS(road, seed.to, terminal, `${where}终点`, problems), seed.dir, where, problems,
        prevTurn, seed.turn ?? (i === seeds.length - 1 ? opts.tailTurn : undefined));
      pieces.push({ frag, kind: 'lane' });
      if (seed.turn === 'loop') {
        pieces.push({ frag: terminalLane({ x: terminal.x, y: terminal.y, radius: terminalRadius(roads) }), kind: 'terminal' });
      }
    }
    for (let k = 0; k < pieces.length; k += 1) {
      if (!attach(seed.road, seed.dir, pieces[k].kind, pieces[k].frag, k === 0 ? joint : `${where} 进回车区`, i === 0 && k === 0 ? opts.leadRadius : undefined)) break;
    }
    prevEnd = seed.to;
    prevTurn = seed.turn;
    prevRoad = seed.road;
  }
  if (opts.tail) {
    prevTurn = opts.tailTurn;
    attach('depot', seeds[0].dir, 'depot', opts.tail, `${label} 第 ${seeds.length} 段接到出入口通道`, undefined, opts.tailTransition);
  }
  return { frag: acc, legs: legs.map((leg) => ({ ...leg })) };
}

/** 片段起点处的行进方向：直线车道取起点方向，圆形车道取它在圆上的绕行方向 */
function circleOrDir(f: Frag): Vec2 {
  return f.circle ? circleHeading(f.circle, f.pts[0]) : dirAt(f.pts, false);
}

/** 终点回车区的车行圆面半径（路网里带 terminal 的那条链） */
function terminalRadius(roads: Roads): number {
  for (const road of roads.values()) if (road.def.terminal) return road.def.terminal.radius;
  return 0;
}

/** 车道在行进方向右侧、距中心线一个车道偏移：每段抽 5 个点按道路中心线复核（不逆行） */
function checkRightSide(road: Road, frag: Frag, dir: Dir, inset: Float64Array, where: string, problems: string[]): void {
  const last = frag.pts.length - 1;
  for (const k of [0, 0.25, 0.5, 0.75, 1]) {
    const index = Math.round(k * last);
    const p = frag.pts[index];
    const expected = BUS_LANE_OFFSET - inset[index];
    const proj = curveProject(road.curve, p);
    const q = curvePointAt(road.curve, proj.s);
    const t = curveTangentAt(road.curve, proj.s);
    // dot(p − q, rightOf(dir·t)) = dir · cross(t, p − q)
    const side = dir * cross(t.x, t.y, p.x - q.x, p.y - q.y);
    if (Math.abs(side - expected) > 0.5 || side <= BUS_VEHICLE.width / 2) {
      problems.push(`${where}: 车道偏离了行进方向右侧 ${expected.toFixed(1)}（实测 ${side.toFixed(1)}）`);
      return;
    }
  }
}

// ───────────────────── 车库 ─────────────────────

/**
 * 每个车位开到出入口的走法（车位中心 → 先向南直行 lead → 两段半径 radius 的反向圆弧横移到出入口通道 → 直行到出入口）。
 * 横移量 = 出入口 x − 车位 x，必须不超过 2·radius；lead 让车尾外摆时已经驶出车位排、不扫到旁边停着的车。
 * 四个车位使用同一套参数，经整车扫掠审计复核（车身不出场地、不压别的车位里停着的车）。
 */
const YARD_PLAN = { lead: 150, radius: 160 } as const;

/** 车位 → 出入口（车头朝南开出） */
function slotOutFrag(index: number): Frag {
  const slot = BUS_DEPOT_SEED.slots[index];
  const gate = BUS_DEPOT_SEED.gate;
  const radius = YARD_PLAN.radius;
  const shift = gate.x - slot.x;
  const theta = Math.acos(Math.max(-1, Math.min(1, 1 - Math.abs(shift) / (2 * radius))));
  // 车头朝南时向东（+x）是左转
  const east = shift > 0;
  const start = { x: slot.x, y: slot.y + YARD_PLAN.lead };
  const first = turnEnd(start, SOUTH, !east, radius, theta);
  const second = turnEnd(first.end, first.d1, east, radius, theta);
  const frag = lineFrag({ x: slot.x, y: slot.y }, start);
  appendFrag(frag, arcFrag(start, SOUTH, first.end, !east, radius));
  appendFrag(frag, arcFrag(first.end, first.d1, { x: gate.x, y: second.end.y }, east, radius));
  appendFrag(frag, lineFrag({ x: gate.x, y: second.end.y }, gate));
  // 通道里从头到尾都是车库限速（arcFrag 默认给弯道限速，这里统一改回车库限速）
  return { ...frag, limits: frag.limits.map(() => BUS_VEHICLE.vDepot) };
}

/** 倒着走同一条路（出入口 → 车位：车尾朝北倒进车位） */
function reversed(f: Frag): Frag {
  return { pts: [...f.pts].reverse(), limits: [...f.limits].reverse(), onLane: [...f.onLane].reverse(), length: f.length };
}

/** 出入口通道：从车库出入口沿出入口中心线向南，穿过连接道，一直到南住宅街东行车道中心线 */
function gateLaneFrag(road: Road): Frag {
  const gate = BUS_DEPOT_SEED.gate;
  const foot = curvePointAt(road.curve, curveProject(road.curve, gate).s);
  return lineFrag({ x: foot.x, y: gate.y }, { x: foot.x, y: foot.y + BUS_LANE_OFFSET }, BUS_VEHICLE.vDepot);
}

// ───────────────────── 路径 ─────────────────────

/** cum[i] ≤ s < cum[i+1] 的 i（s 已落在 [0, length] 内） */
function segIndex(cum: readonly number[], s: number): number {
  let lo = 0;
  let hi = cum.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (cum[mid] <= s) lo = mid;
    else hi = mid;
  }
  return lo;
}

/** 把拼好的片段做成按弧长取值的路径：去掉几乎重合的相邻点（裁剪留下的碎段会让朝向抖动） */
function makePath(id: string, frag: Frag, closed: boolean): BusPath {
  const pts: Vec2[] = [];
  const limits: number[] = [];
  for (let i = 0; i < frag.pts.length; i += 1) {
    const p = frag.pts[i];
    const last = pts.length - 1;
    if (closed && i === frag.pts.length - 1) {
      pts.push({ ...pts[0] });
      limits.push(frag.limits[i]);
      break;
    }
    if (last >= 0 && len(pts[last], p) < 0.05) {
      limits[last] = Math.min(limits[last], frag.limits[i]);
      continue;
    }
    pts.push({ x: p.x, y: p.y });
    limits.push(frag.limits[i]);
  }
  const cum = cumOf(pts);
  const length = cum[cum.length - 1];
  const at = (s: number): Vec2 => {
    const ss = closed ? ((s % length) + length) % length : Math.min(Math.max(s, 0), length);
    const i = segIndex(cum, ss);
    const seg = cum[i + 1] - cum[i];
    const t = seg < EPS ? 0 : (ss - cum[i]) / seg;
    return { x: pts[i].x + (pts[i + 1].x - pts[i].x) * t, y: pts[i].y + (pts[i + 1].y - pts[i].y) * t };
  };
  return {
    id,
    pts,
    cum,
    length,
    closed,
    // 朝向取前后各 3 的两点连线：比单段方向平滑，车身不会一格一格地转
    pointAt: (s: number): BusPathPoint => {
      const p = at(s);
      const a = at(s - 3);
      const b = at(s + 3);
      return { x: p.x, y: p.y, heading: len(a, b) < EPS ? 0 : Math.atan2(b.y - a.y, b.x - a.x) };
    },
    limitAt: (s: number): number => {
      const ss = closed ? ((s % length) + length) % length : Math.min(Math.max(s, 0), length);
      return limits[segIndex(cum, ss)];
    },
  };
}

/** 点到路径的最近里程（闭合路径的结果落在 [0, length) 内） */
function projectOnPath(path: BusPath, p: Vec2): number {
  let best = { s: 0, d: Infinity };
  const { pts, cum } = path;
  for (let i = 0; i < pts.length - 1; i += 1) {
    const a = pts[i];
    const b = pts[i + 1];
    const seg = cum[i + 1] - cum[i];
    if (seg < EPS) continue;
    const t = Math.max(0, Math.min(1, ((p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y)) / (seg * seg)));
    const d = Math.hypot(p.x - (a.x + (b.x - a.x) * t), p.y - (a.y + (b.y - a.y) * t));
    if (d < best.d) best = { s: cum[i] + seg * t, d };
  }
  return best.s;
}

/** 无阻碍从 from 走到 to 的用时（毫秒）：逐采样点按限速、加速度、制动积分；from 处车速 v0、to 处 v1（单位 / 秒） */
function segmentMs(path: BusPath, from: number, to: number, v0: number, v1: number): number {
  if (to <= from) return 0;
  const cum = path.cum;
  const length = path.length;
  const ss: number[] = [from];
  let i = segIndex(cum, path.closed ? ((from % length) + length) % length : from);
  let base = path.closed ? from - ((from % length) + length) % length : 0;
  for (;;) {
    const next = cum[i + 1] + base;
    if (next >= to) break;
    ss.push(next);
    if (++i >= cum.length - 1) {
      i = 0;
      base += length;
    }
  }
  ss.push(to);
  const v = ss.map((s, k) => Math.min(path.limitAt(s), k === 0 ? v0 : Infinity));
  for (let k = 1; k < v.length; k += 1) v[k] = Math.min(v[k], Math.sqrt(v[k - 1] * v[k - 1] + 2 * BUS_VEHICLE.accel * (ss[k] - ss[k - 1])));
  v[v.length - 1] = Math.min(v[v.length - 1], v1);
  for (let k = v.length - 2; k >= 0; k -= 1) v[k] = Math.min(v[k], Math.sqrt(v[k + 1] * v[k + 1] + 2 * BUS_VEHICLE.serviceBrake * (ss[k + 1] - ss[k])));
  let ms = 0;
  for (let k = 0; k < v.length - 1; k += 1) {
    const sum = v[k] + v[k + 1];
    if (sum > EPS) ms += ((2 * (ss[k + 1] - ss[k])) / sum) * 1000;
  }
  return ms;
}

/** 闭合环线无阻碍跑完一圈的用时：每站停稳再起步，含每站最短停留 */
function loopTravelMs(path: BusPath, stops: readonly number[]): number {
  if (stops.length === 0) return segmentMs(path, 0, path.length, BUS_VEHICLE.vMax, BUS_VEHICLE.vMax);
  const sorted = [...stops].sort((a, b) => a - b);
  let ms = 0;
  for (let k = 0; k < sorted.length; k += 1) ms += segmentMs(path, sorted[k], k + 1 < sorted.length ? sorted[k + 1] : sorted[0] + path.length, 0, 0);
  return ms + stops.length * BUS_VEHICLE.dwellMinMs;
}

// ───────────────────── 审计 ─────────────────────

/** 最小转弯半径：路口右转 40 是全程最急的弯，低于 30 说明某处接歪了 */
const MIN_RADIUS = 30;
/** 相邻采样点的最大间距（车道 4、圆弧 3–6；留浮点余量） */
const MAX_GAP = 6.5;
/** 一步（一个采样间距）最多转过的角度：半径 40 的弯按 3 采样是 4.3° */
const MAX_STEP_TURN = (12 * Math.PI) / 180;
/** 直线段的判定：一步转过的角度不到 0.5° 就不算弯 */
const STRAIGHT_TURN = (0.5 * Math.PI) / 180;
/** 扫掠审计沿车身周边取点的间距 */
const BODY_MARK_STEP = 14;
const BODY_MARKS: readonly Vec2[] = (() => {
  const corners = busBodyAt({ x: 0, y: 0, heading: 0 }).points;
  const out: Vec2[] = [];
  for (let k = 0; k < 4; k += 1) {
    const { x: ax, y: ay } = corners[k];
    const { x: bx, y: by } = corners[(k + 1) % 4];
    const side = Math.hypot(bx - ax, by - ay);
    const n = Math.ceil(side / BODY_MARK_STEP);
    for (let i = 0; i < n; i += 1) out.push({ x: ax + ((bx - ax) * i) / n, y: ay + ((by - ay) * i) / n });
  }
  return out;
})();

interface PathAudit {
  readonly minRadius: number;
  readonly maxGap: number;
  readonly swept: boolean;
}

const inRect = (x: number, y: number, r: { readonly x: number; readonly y: number; readonly w: number; readonly h: number }): boolean =>
  x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;

/**
 * 一条路径的三项审计：
 * - 采样间距 ≤ 6，每一步转过的角度连续（没有接歪的折角），全程最小转弯半径 ≥ 30；
 * - 整车包络沿路径每隔 ≤ 6 取一个车位，车身周边的点全部落在车行面里；
 *   yard = 车库 / 进出库路径，允许压在车库场地与出入口连接道里；
 * - blocked：车里不能压到的矩形（别的车位里停着的车）。
 */
function auditPath(path: BusPath, network: TownRoadNetwork, yard: boolean, blocked: readonly RectLike[], problems: string[]): PathAudit {
  const { pts } = path;
  const total = pts.length - (path.closed ? 1 : 0);
  let minRadius = Infinity;
  let maxGap = 0;
  let kinked = false;
  const interior = path.closed ? total : total - 2;
  for (let i = 0; i < interior; i += 1) {
    const a = pts[i];
    const b = pts[(i + 1) % total];
    const c = pts[(i + 2) % total];
    const gap = len(a, b);
    if (gap > maxGap) maxGap = gap;
    if (gap < EPS || len(b, c) < EPS) continue;
    const ux = (b.x - a.x) / gap;
    const uy = (b.y - a.y) / gap;
    const vw = len(b, c);
    const cosTurn = Math.min(1, Math.max(-1, (ux * (c.x - b.x) + uy * (c.y - b.y)) / vw));
    const turn = Math.acos(cosTurn);
    if (turn > MAX_STEP_TURN) kinked = true;
    // 三点共圆：弦长 AC = 2·R·sin(圆周角)，圆周角等于转角
    if (turn > STRAIGHT_TURN) minRadius = Math.min(minRadius, len(a, c) / (2 * Math.sin(turn)));
  }
  const lastGap = path.closed ? len(pts[total - 1], pts[0]) : 0;
  if (lastGap > maxGap) maxGap = lastGap;
  if (maxGap > MAX_GAP) problems.push(`${path.id}: 采样点间距 ${maxGap.toFixed(1)} 超过 6`);
  if (kinked) problems.push(`${path.id}: 有一步转角超过 12°，路径在这里接歪了`);
  if (minRadius < MIN_RADIUS) problems.push(`${path.id}: 最小转弯半径 ${minRadius.toFixed(1)} 小于 ${MIN_RADIUS}`);

  const driveway = BUS_DEPOT_DRIVEWAY;
  let swept = true;
  let reported = 0;
  for (let i = 0; i < total && reported < 6; i += 1) {
    const p = pts[i];
    const q = pts[(i + 1) % pts.length];
    // 朝向取前后各一点连线（与 pointAt 的 3 单位平滑等价），不逐点做二分查找
    const before = pts[i === 0 ? (path.closed ? total - 1 : 0) : i - 1];
    const after = pts[i + 1 < pts.length ? i + 1 : path.closed ? 1 : i];
    const h = Math.atan2(after.y - before.y, after.x - before.x);
    const cosH = Math.cos(h);
    const sinH = Math.sin(h);
    for (const mark of BODY_MARKS) {
      const x = p.x + mark.x * cosH - mark.y * sinH;
      const y = p.y + mark.x * sinH + mark.y * cosH;
      const drivable = network.isOnVehicle(x, y) || (yard && (inRect(x, y, YARD_RECT) || inRect(x, y, driveway)));
      const hitsBus = blocked.some((r) => inRect(x, y, r));
      if (drivable && !hitsBus) continue;
      swept = false;
      if (reported < 6) {
        reported += 1;
        problems.push(
          hitsBus
            ? `${path.id}: 车身在 (${x.toFixed(0)},${y.toFixed(0)}) 压到别的车位里停着的车`
            : `${path.id}: 车身在 (${x.toFixed(0)},${y.toFixed(0)}) 压出可行驶面（车位中心 (${p.x.toFixed(0)},${p.y.toFixed(0)})，下一点 (${q.x.toFixed(0)},${q.y.toFixed(0)}））`,
        );
      }
      break;
    }
  }
  return { minRadius: Number.isFinite(minRadius) ? minRadius : Infinity, maxGap, swept };
}

type RectLike = { readonly x: number; readonly y: number; readonly w: number; readonly h: number };
const YARD_RECT: RectLike = { x: BUS_DEPOT_SEED.x0, y: BUS_DEPOT_SEED.y0, w: BUS_DEPOT_SEED.x1 - BUS_DEPOT_SEED.x0, h: BUS_DEPOT_SEED.y1 - BUS_DEPOT_SEED.y0 };

// ───────────────────── 路口冲突区 ─────────────────────

/** 冲突区半径：盖住整个路口的转角圆弧，再留出一辆车的长度 */
const ZONE_RADIUS = 150;
/** 两条路径上的点离得这么近、行进方向又不同，车身就会相撞 */
const ZONE_TOUCH = 70;
/** 行进方向相差不到这个角度的两条路径算是同向跟车，不设冲突区 */
const ZONE_CROSS = (30 * Math.PI) / 180;
/** 相撞点离路口中心这么近，就归到这个路口 */
const ZONE_SNAP = 220;
/** 判断某个点在不在另一条路径的同一条有向车道上时，沿那条路径前后各看这么长的弧长（盖住分岔、汇流前后的跟车距离） */
const ZONE_SAME_LANE = 150;
/** 方向差不到这个角度算同向 */
const ZONE_SAME_HEADING = (15 * Math.PI) / 180;
/** 采样点空间索引的格宽 */
const LANE_CELL = 16;

/** 路径上每个采样点的行进方向（前后各取一点的连线） */
function headingsOf(path: BusPath): Float64Array {
  const { pts } = path;
  const n = pts.length;
  const out = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    const a = pts[i === 0 ? (path.closed ? n - 2 : 0) : i - 1];
    const b = pts[i === n - 1 ? (path.closed ? 1 : n - 1) : i + 1];
    out[i] = Math.atan2(b.y - a.y, b.x - a.x);
  }
  return out;
}

/**
 * 全部路径采样点的空间索引（LANE_CELL 见方一格），外加每个采样点的行进方向。
 * 用来判断「某个点是不是就落在某条路径的同一条有向车道上」：在同一个弯道、汇流或分岔的车道上，两点是前后跟车关系，不算交叉；
 * 交叉的地方两条路径也经过同一个点，但方向不同，所以不算同一条车道。
 */
function laneIndex(paths: readonly BusPath[]): { readonly headings: readonly Float64Array[]; near(pi: number, centre: number, q: Vec2, heading: number): boolean } {
  // 每条路径一张格表（cellKey → 采样点序号），查「某个点在不在某条路径上」时只看那条路径
  const grids = paths.map((path) => {
    const cells = new Map<number, number[]>();
    const { pts } = path;
    for (let i = 0; i < pts.length; i += 1) {
      const key = cellKey(Math.floor(pts[i].x / LANE_CELL), Math.floor(pts[i].y / LANE_CELL));
      const bucket = cells.get(key);
      if (bucket) bucket.push(i);
      else cells.set(key, [i]);
    }
    return cells;
  });
  const headings = paths.map(headingsOf);
  const cell = (v: number): number => Math.floor(v / LANE_CELL);
  return {
    headings,
    /** 路径 pi 上有没有采样点落在 q 附近 5 以内、离弧长 centre 不超过 ZONE_SAME_LANE、行进方向和 heading 基本一致 */
    near(pi: number, centre: number, q: Vec2, heading: number): boolean {
      const path = paths[pi];
      const x0 = cell(q.x - 5);
      const x1 = cell(q.x + 5);
      const y0 = cell(q.y - 5);
      const y1 = cell(q.y + 5);
      for (let cx = x0; cx <= x1; cx += 1) {
        for (let cy = y0; cy <= y1; cy += 1) {
          for (const i of grids[pi].get(cellKey(cx, cy)) ?? []) {
            const p = path.pts[i];
            if (Math.hypot(p.x - q.x, p.y - q.y) >= 5) continue;
            const offset = Math.abs(path.cum[i] - centre);
            if (Math.min(offset, path.closed ? path.length - offset : offset) > ZONE_SAME_LANE + 6) continue;
            let diff = Math.abs(headings[pi][i] - heading) % (Math.PI * 2);
            if (diff > Math.PI) diff = Math.PI * 2 - diff;
            if (diff < ZONE_SAME_HEADING) return true;
          }
        }
      }
      return false;
    },
  };
}

/**
 * 从编译好的路径上找冲突区：不同路径（两条环线、出库、回库）上的点离得近到车身会重叠、行进方向又不同的地方，
 * 就是公交车彼此会相撞的地方；归并到最近的路口，一个路口一个冲突区。车库出入口那一片由 gateZone 单独管，不在这里重复。
 * 不算交叉的两类（都是前后跟车关系，由车辆安全扫描管，不用路口预约）：
 * - 两点在同一个弯道、汇流的车道上（两条环线大部分车道重合，同一个弯上前后的两点方向本来就不同）；
 * - 两条路径刚从同一条车道分岔出去（一条转、一条直行）。
 */
function conflictZones(paths: readonly BusPath[], gate: BusConflictZone): { readonly zones: readonly BusConflictZone[]; readonly stray: readonly string[]; readonly crossings: readonly string[] } {
  const CELL = 64;
  const index = laneIndex(paths);
  /** 每隔一个采样点取一个点，按 64 的格子分桶 */
  const dots: Array<{ readonly x: number; readonly y: number; readonly h: number; readonly path: number; readonly index: number }> = [];
  const cells = new Map<number, number[]>();
  const keyOf = (cx: number, cy: number): number => cx * 1024 + cy;
  paths.forEach((path, pi) => {
    const { pts } = path;
    for (let i = 0; i < pts.length; i += 2) {
      const dot = { x: pts[i].x, y: pts[i].y, h: index.headings[pi][i], path: pi, index: i };
      const key = keyOf(Math.floor(dot.x / CELL), Math.floor(dot.y / CELL));
      const bucket = cells.get(key);
      if (bucket) bucket.push(dots.length);
      else cells.set(key, [dots.length]);
      dots.push(dot);
    }
  });
  /** 两条路径在这两点前后有没有一段同方向的重合车道（它们刚从同一条车道分岔出去） */
  const shareApproach = (a: (typeof dots)[number], b: (typeof dots)[number]): boolean => {
    const path = paths[a.path];
    const last = path.pts.length - 1;
    const centreB = paths[b.path].cum[b.index];
    for (let step = -50; step <= 50; step += 6) {
      let k = a.index + step;
      if (k < 0 || k > last) {
        if (!path.closed) continue;
        k = ((k % last) + last) % last;
      }
      if (index.near(b.path, centreB, path.pts[k], index.headings[a.path][k])) return true;
    }
    return false;
  };
  const hit = new Map<string, JunctionDef>();
  const stray: string[] = [];
  /** 相撞点明细（调试图用）：哪两条路径、在哪里、归到哪个路口 */
  const crossings: string[] = [];
  for (let i = 0; i < dots.length; i += 1) {
    const a = dots[i];
    const cx = Math.floor(a.x / CELL);
    const cy = Math.floor(a.y / CELL);
    for (let gx = cx - 1; gx <= cx + 1; gx += 1) {
      for (let gy = cy - 1; gy <= cy + 1; gy += 1) {
        for (const j of cells.get(keyOf(gx, gy)) ?? []) {
          if (j <= i) continue;
          const b = dots[j];
          if (b.path === a.path) continue;
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          if (dx * dx + dy * dy > ZONE_TOUCH * ZONE_TOUCH) continue;
          // 对向行驶（两条车道并排）不算冲突：方向差按 mod π 折到 [0, 90°]
          let diff = Math.abs(a.h - b.h) % Math.PI;
          if (diff > Math.PI / 2) diff = Math.PI - diff;
          if (diff < ZONE_CROSS) continue;
          const mx = (a.x + b.x) / 2;
          const my = (a.y + b.y) / 2;
          if (Math.hypot(mx - gate.x, my - gate.y) <= gate.r) continue;
          const pathA = paths[a.path];
          const pathB = paths[b.path];
          if (index.near(a.path, pathA.cum[a.index], b, b.h) || index.near(b.path, pathB.cum[b.index], a, a.h)) continue;
          if (shareApproach(a, b)) continue;
          let near: JunctionDef | null = null;
          let best = ZONE_SNAP;
          for (const junction of TOWN_JUNCTIONS) {
            const d = Math.hypot(junction.x - mx, junction.y - my);
            if (d < best) {
              best = d;
              near = junction;
            }
          }
          if (near) hit.set(near.id, near);
          else stray.push(`(${mx.toFixed(0)},${my.toFixed(0)})`);
          crossings.push(`${pathA.id} × ${pathB.id} @ (${mx.toFixed(0)},${my.toFixed(0)})${near ? ` → ${near.id}` : ''}`);
        }
      }
    }
  }
  return {
    zones: [...hit.values()].map((j) => ({ id: `zone_${j.id}`, x: j.x, y: j.y, r: ZONE_RADIUS })),
    stray,
    crossings,
  };
}

// ───────────────────── 编译整张公交路网 ─────────────────────

interface Built {
  readonly network: BusNetwork;
  readonly problems: readonly string[];
  /** 公交路径彼此会相撞的点（哪两条路径、在哪里、归哪个路口），调试图用 */
  readonly crossings: readonly string[];
}

/** 车道在某个弧长处的行进方向（dir = +1 沿采样顺序） */
function travelDir(road: Road, dir: Dir, s: number): Vec2 {
  const t = curveTangentAt(road.curve, s);
  return { x: t.x * dir, y: t.y * dir };
}

/**
 * 回库路径从某个路口岔开时，环线是开到这个路口的哪一段：环线可能多次经过同一个路口，
 * 取「接得上回库第一段」的那一段（两段车道的行进方向不是掉头）。
 */
function arrivingLeg(roads: Roads, loop: readonly BusLegSeed[], depot: BusLegSeed, junction: string): BusLegSeed | undefined {
  const out = roads.get(depot.road);
  if (!out) return undefined;
  const onto = travelDir(out, depot.dir, curveProject(out.curve, junctionPoint(junction) ?? out.curve.pts[0]).s);
  return loop.find((l) => {
    if (!('junction' in l.to) || l.to.junction !== junction) return false;
    const road = roads.get(l.road);
    if (!road) return false;
    const d = travelDir(road, l.dir, curveProject(road.curve, junctionPoint(junction) ?? road.curve.pts[0]).s);
    // 掉头（方向差超过 150°）接不上
    return d.x * onto.x + d.y * onto.y > Math.cos((150 * Math.PI) / 180);
  });
}

/** 一条路径的终点接下一条路径的起点：位置和朝向都要对上，车辆换路径时不能跳 */
function checkHandover(what: string, from: BusPathPoint, to: BusPathPoint, problems: string[]): void {
  let turn = Math.abs(from.heading - to.heading) % (Math.PI * 2);
  if (turn > Math.PI) turn = Math.PI * 2 - turn;
  if (Math.hypot(from.x - to.x, from.y - to.y) > 1 || turn > (2 * Math.PI) / 180) {
    problems.push(`${what}: 接不上（位置差 ${Math.hypot(from.x - to.x, from.y - to.y).toFixed(1)}，方向差 ${((turn * 180) / Math.PI).toFixed(1)}°）`);
  }
}

function buildNetwork(network: TownRoadNetwork): Built {
  const roads = roadsOf(network);
  const problems: string[] = [];
  const gate = { x: BUS_DEPOT_SEED.gate.x, y: BUS_DEPOT_SEED.gate.y };
  // 车库出入口接在哪条路上：中心线离出入口最近的那条直路
  let gateRoad: Road | undefined;
  let gateDist = Infinity;
  for (const road of roads.values()) {
    if (road.def.circle || road.def.terminal) continue;
    const d = curveProject(road.curve, gate).dist;
    if (d < gateDist) {
      gateDist = d;
      gateRoad = road;
    }
  }
  const terminalRoad = [...roads.values()].find((r) => r.def.terminal);
  if (!gateRoad || !terminalRoad) throw new Error('48 号公交：路网里找不到车库出入口对应的道路或回车区');
  // 回车区圆心 = 这条链的最后一个点，车行圆面半径记在 terminal 上
  const turnPointDef = terminalRoad.def.points[terminalRoad.def.points.length - 1];
  const terminal = { x: turnPointDef.x, y: turnPointDef.y, radius: terminalRoad.def.terminal!.radius };
  const gateLane = gateLaneFrag(gateRoad);

  // 站点：等候点、排队位、上下车点、停靠位都取 townProps 的停靠几何，这里只补多语名称和车门位置
  const anchors = busStopAnchors48();
  const stops = {} as Record<BusStopId, CompiledBusStop>;
  for (const seed of BUS_STOP_SEEDS) {
    const a = anchors.find((x) => x.id === seed.id);
    if (!a) {
      problems.push(`公交站 ${seed.id} 没有停靠几何（townProps.busStopAnchors48）`);
      continue;
    }
    stops[seed.id] = {
      id: seed.id,
      en: seed.en,
      zh: seed.zh,
      wait: { ...a.wait },
      queue: [{ ...a.queue[0] }, { ...a.queue[1] }, { ...a.queue[2] }],
      boarding: { ...a.boarding },
      alight: { ...a.alight },
      stopS: { ...a.stopS },
      door: busDoorAt({ ...a.stopS, heading: 0 }),
    };
  }

  const routes = {} as Record<BusRouteId, CompiledBusRoute>;
  const lanePaths: BusPath[] = [];
  for (const seed of BUS_ROUTE_SEEDS) {
    const own: string[] = [];
    const loop = compileSeeds(roads, centreOf(terminal), `${seed.id} 环线`, BUS_LOOP_LEG_SEEDS[seed.id], {}, own);
    const path = makePath(`${seed.id}.loop`, loop.frag, true);
    const routeStops = seed.stopOrder.map((stopId) => {
      const point = stops[stopId]?.stopS;
      if (!point) return { stopId, s: 0 };
      const s = projectOnPath(path, point);
      if (len(path.pointAt(s), point) > 1) own.push(`${seed.id}: 环线没有经过 ${stopId} 的停靠位`);
      return { stopId, s: s >= path.length - 1 ? 0 : s };
    });

    // 出库：出入口通道 → 右转汇入车流（不横穿对向车道）→ 沿车道开到首站
    const out = compileSeeds(roads, centreOf(terminal), `${seed.id} 出库`, BUS_DEPOT_OUT_LEG_SEEDS[seed.id], { lead: cloneFrag(gateLane), firstTurn: 'right', leadRadius: TURN_RADIUS.gate }, own);
    const depotOut = makePath(`${seed.id}.depotOut`, out.frag, false);
    checkHandover(`${seed.id} 出库路径终点接环线起点`, depotOut.pointAt(depotOut.length), path.pointAt(0), own);

    // 回库：从环线上岔开（岔口之前带一小截与环线重合的引道，车辆在那里从环线换到回库路径）或从某一站直接回库 → 左转进出入口通道
    const inSeeds = BUS_DEPOT_IN_LEG_SEEDS[seed.id];
    const from = inSeeds[0].from;
    let lead: Frag | undefined;
    let leadLeg: SeedOptions['leadLeg'];
    let firstTurn: Turn | undefined;
    if (from && 'junction' in from) {
      const arrive = arrivingLeg(roads, BUS_LOOP_LEG_SEEDS[seed.id], inSeeds[0], from.junction);
      const road = arrive ? roads.get(arrive.road) : undefined;
      if (!arrive || !road || road.def.circle) own.push(`${seed.id}: 环线上没有开到路口 ${from.junction} 的那一段，回库路径接不上`);
      else {
        const at = endS(road, from, centreOf(terminal), `${seed.id} 回库引道`, own);
        const outRoad = roads.get(inSeeds[0].road)!;
        const before = travelDir(road, arrive.dir, at);
        const after = travelDir(outRoad, inSeeds[0].dir, endS(outRoad, from, centreOf(terminal), '回库岔路', own));
        const bend = cross(before.x, before.y, after.x, after.y);
        firstTurn = Math.abs(bend) < EPS ? 'straight' : bend < 0 ? 'left' : 'right';
        lead = laneFrag(road, at - arrive.dir * DEPOT_IN_LEAD, at, arrive.dir, '回库引道', own, undefined, firstTurn);
        leadLeg = { roadId: arrive.road, dir: arrive.dir, kind: 'lane' };
      }
    }
    const back = compileSeeds(roads, centreOf(terminal), `${seed.id} 回库`, inSeeds, { lead, leadLeg, firstTurn, tail: reversed(cloneFrag(gateLane)), tailTurn: 'left', tailTransition: DEPOT_ENTRY }, own);
    const depotIn = makePath(`${seed.id}.depotIn`, back.frag, false);
    const depotInFromS = projectOnPath(path, depotIn.pts[0]);
    checkHandover(`${seed.id} 环线在回库点接回库路径起点`, path.pointAt(depotInFromS), depotIn.pointAt(0), own);

    const audited = [auditPath(path, network, false, [], own), auditPath(depotOut, network, true, [], own), auditPath(depotIn, network, true, [], own)];

    routes[seed.id] = {
      id: seed.id,
      en: seed.en,
      zh: seed.zh,
      color: seed.color,
      stopOrder: [...seed.stopOrder],
      loop: path,
      loopTravelMs: loopTravelMs(path, routeStops.map((x) => x.s)),
      stops: routeStops,
      depotOut,
      depotIn,
      depotInFromS,
      legs: loop.legs,
      audit: {
        ok: own.length === 0,
        problems: [...own],
        minRadius: Math.min(...audited.map((a) => a.minRadius)),
        maxGap: Math.max(...audited.map((a) => a.maxGap)),
        swept: audited.every((a) => a.swept),
      },
    };
    lanePaths.push(path, depotOut, depotIn);
    problems.push(...own);
  }

  // 车库：4 个车位各自开到出入口的路径（倒进车位 = 倒着走同一条路）；开出的车不能扫到别的车位里停着的车
  const slotFrags = BUS_DEPOT_SEED.slots.map((_, i) => slotOutFrag(i));
  const slotOut = slotFrags.map((f, i) => makePath(`yard.slotOut.${i}`, f, false));
  const slotIn = slotFrags.map((f, i) => makePath(`yard.slotIn.${i}`, reversed(f), false));
  BUS_DEPOT_SEED.slots.forEach((slot, i) => {
    const plan = YARD_PLAN;
    if (Math.abs(BUS_DEPOT_SEED.gate.x - slot.x) > 2 * plan.radius) problems.push(`yard.slotOut.${i}: 车位离出入口通道太远，半径 ${plan.radius} 的 S 弯横移不过去`);
    const parked = BUS_DEPOT_SEED.slots
      .filter((_, j) => j !== i)
      .map((other) => ({ x: other.x - BUS_VEHICLE.width / 2 - 6, y: other.y - BUS_VEHICLE.length / 2 - 6, w: BUS_VEHICLE.width + 12, h: BUS_VEHICLE.length + 12 }));
    auditPath(slotOut[i], network, true, parked, problems);
    const end = slotOut[i].pointAt(slotOut[i].length);
    const start = slotIn[i].pointAt(0);
    if (Math.hypot(end.x - gate.x, end.y - gate.y) > 1 || Math.hypot(start.x - gate.x, start.y - gate.y) > 1) problems.push(`yard.slotOut.${i}: 没有正好停在出入口 (${gate.x}, ${gate.y})`);
  });
  const depot: CompiledBusDepot = {
    gate: { ...gate },
    aisleY: BUS_DEPOT_SEED.aisleY,
    slots: BUS_DEPOT_SEED.slots.map((s) => ({ x: s.x, y: s.y, heading: Math.PI / 2 })),
    slotOut: (i: number) => slotOut[i],
    slotIn: (i: number) => slotIn[i],
    driveway: { x: BUS_DEPOT_DRIVEWAY.x, y: BUS_DEPOT_DRIVEWAY.y, w: BUS_DEPOT_DRIVEWAY.w, h: BUS_DEPOT_DRIVEWAY.h },
  };

  // 车库出入口：整条连接道加上两头转弯扫过的那一截车道都在一个不超时放行的冲突区里（同一时间只允许一辆车进出）。
  // 覆盖回库左转前横移的完整区段，保证场内等候车辆不会提前占用出口。
  const gateZone: BusConflictZone = {
    id: 'gate', x: gate.x, y: BUS_DEPOT_DRIVEWAY.y + BUS_DEPOT_DRIVEWAY.h,
    r: Math.hypot(TURN_RADIUS.left + SHIFT_RUN, 3 * BUS_LANE_OFFSET) + 10,
  };
  const { zones, stray, crossings } = conflictZones(lanePaths, gateZone);
  problems.push(...stray.map((at) => `公交路径在 ${at} 交叉，但那里没有任何路口，设不了冲突区`));

  return {
    network: { laneOffset: BUS_LANE_OFFSET, routes, stops, depot, zones, gateZone },
    problems,
    crossings,
  };
}

let cachedNetwork: BusNetwork | null = null;

/**
 * 编译整张公交路网（进程内只编译一次）。任何一条路线的审计不过就抛错、不开通公交——
 * 小镇场景捕获这个错误后照常可玩，只是暂时没有公交；问题清单在单测里和错误信息里都能看到。
 * 传入路网（单测用）时不走缓存。
 */
export function compileBusNetwork(network?: TownRoadNetwork): BusNetwork {
  if (!network) return cachedNetwork ?? (cachedNetwork = verified(buildTownRoadNetwork()));
  return verified(network);
}

function verified(roads: TownRoadNetwork): BusNetwork {
  const built = buildNetwork(roads);
  if (built.problems.length > 0) throw new Error(`48 号公交路线审计没有通过，不开通公交：\n${built.problems.join('\n')}`);
  return built.network;
}

/**
 * 审计报告（排错、单测用；编译结果不影响缓存）：没有通过的原因（通过了是空数组），
 * 以及全部路径上公交车彼此会相撞的点（哪两条路径、在哪里、归哪个路口）。
 */
export function busNetworkAuditReport(): { readonly problems: readonly string[]; readonly crossings: readonly string[] } {
  const built = buildNetwork(buildTownRoadNetwork());
  return { problems: built.problems, crossings: built.crossings };
}

/**
 * 路网调试图（SVG，世界坐标 6600×5000）：车行面、两条环线、出库 / 回库路径、车库车位通道、站点、冲突区，
 * 审计问题列在左上角。只给排错和单测出图用，场景不加载它。
 */
export function busNetworkDebugSvg(): string {
  const built = buildNetwork(buildTownRoadNetwork());
  const net = built.network;
  const f = (v: number): string => (Math.round(v * 10) / 10).toString();
  const poly = (pts: readonly Vec2[], closed: boolean, step = 1): string => {
    let d = '';
    for (let i = 0; i < pts.length; i += step) d += `${i ? 'L' : 'M'}${f(pts[i].x)} ${f(pts[i].y)}`;
    return d + (closed ? 'Z' : '');
  };
  const roadNetwork = buildTownRoadNetwork();
  const roads = roadNetwork.chains.map((c) => `<path d="${poly(c.samples, c.closed, 2)}" fill="none" stroke="#DAD5CB" stroke-width="${c.vehicleHalf * 2}" stroke-linejoin="round"/>`).join('');
  const lanes = (Object.keys(net.routes) as BusRouteId[])
    .flatMap((id) => {
      const r = net.routes[id];
      return [
        `<path d="${poly(r.depotOut.pts, false, 2)}" fill="none" stroke="${r.color}" stroke-width="7" stroke-dasharray="26 16" opacity="0.9"/>`,
        `<path d="${poly(r.depotIn.pts, false, 2)}" fill="none" stroke="${r.color}" stroke-width="7" stroke-dasharray="8 12" opacity="0.9"/>`,
        `<path d="${poly(r.loop.pts, r.loop.closed, 2)}" fill="none" stroke="${r.color}" stroke-width="11" opacity="0.95"/>`,
      ];
    })
    .join('');
  const yard = net.depot.slots
    .map((_, i) => `<path d="${poly(net.depot.slotOut(i).pts, false)}" fill="none" stroke="#7C6F64" stroke-width="4"/><path d="${poly(net.depot.slotIn(i).pts, false)}" fill="none" stroke="#7C6F64" stroke-width="2" stroke-dasharray="4 8"/>`)
    .join('');
  const slots = net.depot.slots
    .map((s) => `<rect x="${f(s.x - BUS_VEHICLE.width / 2)}" y="${f(s.y - BUS_VEHICLE.length / 2)}" width="${BUS_VEHICLE.width}" height="${BUS_VEHICLE.length}" fill="#94A3B8" stroke="#475569"/>`)
    .join('');
  const stopMarks = (Object.keys(net.stops) as BusStopId[])
    .map((id) => {
      const s = net.stops[id];
      return `<circle cx="${f(s.stopS.x)}" cy="${f(s.stopS.y)}" r="26" fill="#fff" stroke="#1F2937" stroke-width="5"/><text x="${f(s.stopS.x)}" y="${f(s.stopS.y + 60)}" font-size="40" text-anchor="middle" fill="#1F2937" font-family="sans-serif">${s.en}</text>`;
    })
    .join('');
  const zoneMarks = [...net.zones, net.gateZone]
    .map((z) => `<circle cx="${f(z.x)}" cy="${f(z.y)}" r="${f(z.r)}" fill="rgba(220,38,38,0.08)" stroke="#DC2626" stroke-width="4" stroke-dasharray="22 14"/><text x="${f(z.x)}" y="${f(z.y - z.r - 12)}" font-size="34" text-anchor="middle" fill="#DC2626" font-family="sans-serif">${z.id}</text>`)
    .join('');
  const esc = (v: string): string => v.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const notes = built.problems.slice(0, 40).map((p, i) => `<text x="30" y="${60 + i * 44}" font-size="36" fill="#B91C1C" font-family="sans-serif">${esc(p)}</text>`).join('');
  // 相撞点明细：画在地图下沿之外的说明区里
  // 相撞点明细按「哪两条路径、哪个路口」归并计数
  const tally = new Map<string, number>();
  for (const c of built.crossings) {
    const at = c.lastIndexOf(' → ');
    const key = at > 0 ? c.slice(0, c.indexOf(' @ ')) + c.slice(at) : c;
    tally.set(key, (tally.get(key) ?? 0) + 1);
  }
  const unique = [...tally.entries()].sort((x, y) => y[0].localeCompare(x[0])).map(([key, count]) => `${key} × ${count}`);
  const legend = unique.map((c, i) => `<text x="30" y="${TOWN_WORLD_H + 60 + i * 44}" font-size="36" fill="#1F2937" font-family="sans-serif">${esc(c)}</text>`).join('');
  const legendHeight = 60 + unique.length * 44;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${TOWN_WORLD_W} ${TOWN_WORLD_H + legendHeight}" width="${TOWN_WORLD_W}" height="${TOWN_WORLD_H + legendHeight}">
<rect width="${TOWN_WORLD_W}" height="${TOWN_WORLD_H + legendHeight}" fill="#F4F1EA"/>${roads}<rect x="${BUS_DEPOT_SEED.x0}" y="${BUS_DEPOT_SEED.y0}" width="${BUS_DEPOT_SEED.x1 - BUS_DEPOT_SEED.x0}" height="${BUS_DEPOT_SEED.y1 - BUS_DEPOT_SEED.y0}" fill="#D2CCC3" stroke="#B5A999" stroke-width="4"/><rect x="${BUS_DEPOT_DRIVEWAY.x}" y="${BUS_DEPOT_DRIVEWAY.y}" width="${BUS_DEPOT_DRIVEWAY.w}" height="${BUS_DEPOT_DRIVEWAY.h}" fill="#D2CCC3"/>${yard}${slots}${lanes}${stopMarks}${zoneMarks}${notes}${legend}</svg>`;
}
