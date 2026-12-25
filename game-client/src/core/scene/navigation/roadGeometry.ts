/**
 * 道路几何公共构造器（纯逻辑，零 DOM 依赖）。
 *
 * 41 号方案要求「道路渲染、地图预览、未来车路连通图、NPC 寻路和碰撞从同一几何派生」。
 * 这里提供这层几何本身：带圆角的多段线中心线、路段采样、路口圆角补片、车道线裁切与
 * 把路面「盖章」到栅格上的工具。数据只写一次（townLayout.ts），其余全部由本模块派生。
 */
export interface RoadPoint {
  readonly x: number;
  readonly y: number;
}

const dist = (a: RoadPoint, b: RoadPoint): number => Math.hypot(b.x - a.x, b.y - a.y);
const f1 = (v: number): string => (Math.round(v * 10) / 10).toString();

/**
 * 把折线的指定顶点换成相切圆弧，返回按弧长近似等距的采样点。
 * radii[n] 是第 n 个顶点的中心线转弯半径（0 或未填写 = 直通）。
 */
export function filletPolyline(
  points: readonly RoadPoint[],
  radii: Readonly<Record<number, number>> = {},
  closed = false,
  step = 6,
): RoadPoint[] {
  const n = points.length;
  if (n < 2) return points.map((p) => ({ ...p }));
  const out: RoadPoint[] = [];
  // 直线段只保留两个端点（路径字符串小、栅格按线段盖章）；只有圆弧按 step 加密采样
  // 直线段只保留起点（终点由下一段或圆弧给出），路径字符串小、栅格按线段盖章
  const pushSeg = (a: RoadPoint) => {
    out.push(a);
  };
  const corner = (prev: RoadPoint, cur: RoadPoint, next: RoadPoint, radius: number): { enter: RoadPoint; exit: RoadPoint; arc: RoadPoint[] } => {
    const d1 = dist(prev, cur);
    const d2 = dist(next, cur);
    const u1 = { x: (prev.x - cur.x) / d1, y: (prev.y - cur.y) / d1 };
    const u2 = { x: (next.x - cur.x) / d2, y: (next.y - cur.y) / d2 };
    const cos = Math.max(-1, Math.min(1, u1.x * u2.x + u1.y * u2.y));
    const phi = Math.acos(cos);
    if (!(radius > 0) || phi > Math.PI - 1e-3 || phi < 1e-3) return { enter: cur, exit: cur, arc: [] };
    let d = radius / Math.tan(phi / 2);
    d = Math.min(d, d1 * 0.5, d2 * 0.5);
    const r = d * Math.tan(phi / 2);
    const enter = { x: cur.x + u1.x * d, y: cur.y + u1.y * d };
    const exit = { x: cur.x + u2.x * d, y: cur.y + u2.y * d };
    const bis = { x: u1.x + u2.x, y: u1.y + u2.y };
    const bisLen = Math.hypot(bis.x, bis.y);
    const centerDist = r / Math.sin(phi / 2);
    const center = { x: cur.x + (bis.x / bisLen) * centerDist, y: cur.y + (bis.y / bisLen) * centerDist };
    const a0 = Math.atan2(enter.y - center.y, enter.x - center.x);
    let a1 = Math.atan2(exit.y - center.y, exit.x - center.x);
    let sweep = a1 - a0;
    while (sweep > Math.PI) sweep -= Math.PI * 2;
    while (sweep < -Math.PI) sweep += Math.PI * 2;
    const arc: RoadPoint[] = [];
    const arcLen = Math.abs(sweep) * r;
    const count = Math.max(2, Math.round(arcLen / step));
    for (let i = 0; i < count; i++) {
      const a = a0 + (sweep * i) / count;
      arc.push({ x: center.x + Math.cos(a) * r, y: center.y + Math.sin(a) * r });
    }
    return { enter, exit, arc };
  };

  const last = closed ? n : n - 1;
  for (let i = 0; i < last; i++) {
    const a = points[i];
    const b = points[(i + 1) % n];
    const segStart = i === 0 && !closed ? a : corner(points[(i - 1 + n) % n], a, b, radii[i] ?? 0).exit;
    pushSeg(segStart);
    const c = corner(a, b, points[(i + 2) % n], radii[(i + 1) % n] ?? 0);
    for (const p of c.arc) out.push(p);
  }
  if (!closed) out.push({ ...points[n - 1] });
  return dedupe(out);
}

function dedupe(points: RoadPoint[]): RoadPoint[] {
  const out: RoadPoint[] = [];
  for (const p of points) {
    const last = out[out.length - 1];
    if (!last || Math.hypot(last.x - p.x, last.y - p.y) > 1e-6) out.push(p);
  }
  return out;
}

export function circlePoints(center: RoadPoint, radius: number, step = 6): RoadPoint[] {
  const count = Math.max(24, Math.round((Math.PI * 2 * radius) / step));
  return Array.from({ length: count }, (_, i) => {
    const a = (i / count) * Math.PI * 2;
    return { x: center.x + Math.cos(a) * radius, y: center.y + Math.sin(a) * radius };
  });
}

/** Sample regular arc-length intervals, including both ends, for navigation or a closed trace. */
export function resamplePolyline(samples: readonly RoadPoint[], step: number, closed = false): RoadPoint[] {
  if (!samples.length || !(step > 0) || !Number.isFinite(step)) return [];
  const EPS = 1e-6;
  const src = closed ? [...samples, samples[0]] : samples;
  const out: RoadPoint[] = [{ x: src[0].x, y: src[0].y }];
  let carry = 0;
  for (let i = 0; i < src.length - 1; i += 1) {
    const a = src[i];
    const b = src[i + 1];
    const segLen = Math.hypot(b.x - a.x, b.y - a.y);
    if (segLen < EPS) continue;
    // d = 下一个采样点离这一段起点的距离（上一段剩下的不足一步先补上）
    let d = step - carry;
    while (d < segLen - EPS) {
      const t = d / segLen;
      out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
      d += step;
    }
    carry = segLen - (d - step);
  }
  const last = src[src.length - 1];
  out.push({ x: last.x, y: last.y });
  return out;
}

export function polylineLength(points: readonly RoadPoint[], closed = false): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) total += dist(points[i - 1], points[i]);
  if (closed && points.length > 1) total += dist(points[points.length - 1], points[0]);
  return total;
}

/** 点到折线的最近距离 */
export function distanceToPolyline(pt: RoadPoint, points: readonly RoadPoint[], closed = false): number {
  let best = Infinity;
  const last = closed ? points.length : points.length - 1;
  for (let i = 0; i < last; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    const t = len2 > 0 ? Math.max(0, Math.min(1, ((pt.x - a.x) * dx + (pt.y - a.y) * dy) / len2)) : 0;
    const d = Math.hypot(pt.x - (a.x + dx * t), pt.y - (a.y + dy * t));
    if (d < best) best = d;
  }
  return best;
}

/** 中心线 SVG 路径（采样点折线，圆角由采样保证，闭合链用 Z） */
export function polylinePath(points: readonly RoadPoint[], closed = false): string {
  if (!points.length) return '';
  let d = `M${f1(points[0].x)} ${f1(points[0].y)}`;
  for (let i = 1; i < points.length; i++) d += `L${f1(points[i].x)} ${f1(points[i].y)}`;
  return closed ? `${d}Z` : d;
}

/**
 * 路口凹角圆角补片：两条从 apex 出发的边（方向 u1 / u2）之间，以半径 r 做相切圆弧。
 * 返回的路径是「apex → 切点1 → 圆弧 → 切点2 → apex」的闭合小片，用来把路口内角补圆。
 */
export function wedgeFillet(apex: RoadPoint, u1: RoadPoint, u2: RoadPoint, r: number): string {
  const cos = Math.max(-1, Math.min(1, u1.x * u2.x + u1.y * u2.y));
  const phi = Math.acos(cos);
  if (r <= 0 || phi < 1e-3 || phi > Math.PI - 1e-3) return '';
  const d = r / Math.tan(phi / 2);
  const t1 = { x: apex.x + u1.x * d, y: apex.y + u1.y * d };
  const t2 = { x: apex.x + u2.x * d, y: apex.y + u2.y * d };
  const bis = { x: u1.x + u2.x, y: u1.y + u2.y };
  const len = Math.hypot(bis.x, bis.y);
  const s = r / Math.sin(phi / 2) / len;
  const center = { x: apex.x + bis.x * s, y: apex.y + bis.y * s };
  const sweep = cross({ x: t1.x - center.x, y: t1.y - center.y }, { x: t2.x - center.x, y: t2.y - center.y }) > 0 ? 1 : 0;
  return `M${f1(apex.x)} ${f1(apex.y)}L${f1(t1.x)} ${f1(t1.y)}A${r} ${r} 0 0 ${sweep} ${f1(t2.x)} ${f1(t2.y)}Z`;
}

function cross(a: RoadPoint, b: RoadPoint): number {
  return a.x * b.y - a.y * b.x;
}

/**
 * 直线与圆的凹角圆角补片（环岛路口）。
 * center：环路圆心；u：从支路指向圆心的单位向量；side：+1 / -1 支路两侧；
 * off：支路在该层级的半宽（圆角与支路边缘相切）；rho：环路在该层级的外缘半径；r：圆角半径。
 */
export function lineCircleFillet(
  center: RoadPoint,
  u: RoadPoint,
  side: 1 | -1,
  off: number,
  rho: number,
  r: number,
): string {
  if (r <= 0 || off >= rho) return '';
  const n = { x: -u.y * side, y: u.x * side };
  const apexAlong = Math.sqrt(rho * rho - off * off);
  const centerAlong = Math.sqrt((rho + r) * (rho + r) - (off + r) * (off + r));
  const apex = { x: center.x - u.x * apexAlong + n.x * off, y: center.y - u.y * apexAlong + n.y * off };
  const o = { x: center.x - u.x * centerAlong + n.x * (off + r), y: center.y - u.y * centerAlong + n.y * (off + r) };
  const tLine = { x: o.x - n.x * r, y: o.y - n.y * r };
  const k = rho / (rho + r);
  const tCircle = { x: center.x + (o.x - center.x) * k, y: center.y + (o.y - center.y) * k };
  const sweep = cross({ x: tLine.x - o.x, y: tLine.y - o.y }, { x: tCircle.x - o.x, y: tCircle.y - o.y }) > 0 ? 1 : 0;
  return `M${f1(apex.x)} ${f1(apex.y)}L${f1(tLine.x)} ${f1(tLine.y)}A${r} ${r} 0 0 ${sweep} ${f1(tCircle.x)} ${f1(tCircle.y)}Z`;
}

/**
 * 下面几个「盖章」函数把道路的中心线写进 4 单位一格的路面栅格（townRoadNetwork.ts）。
 * 结果和最早的逐格判定完全一样（tests/unit/roadGeometryRaster.test.ts 拿逐格判定的写法当标准答案对拍），
 * 但不是把包围盒里的每一格都算一遍距离：改成按行求出这一行里落在环带上的 x 区间，再只写区间里的格子。
 * 43 号 A5：小镇扩到 6600×5000 以后，第一次进镇时生成景物要 490 ms（逐格判定在解释器里跑），
 * 按行求区间以后第一次只要几十毫秒。
 */

/** 按格子中心算：世界 x 落在 [lo, hi] 里的格子是第几列到第几列（已经夹在栅格范围内）；空区间返回 [1, 0] */
function spanOf(lo: number, hi: number, originX: number, cell: number, cols: number): readonly [number, number] {
  if (!(lo <= hi)) return [1, 0];
  return [
    Math.max(0, Math.ceil((lo - originX) / cell - 0.5)),
    Math.min(cols - 1, Math.floor((hi - originX) / cell - 0.5)),
  ];
}

function paintRow(data: Uint8Array, rowStart: number, c0: number, c1: number, value: number, clear: boolean): void {
  if (c0 > c1) return;
  const end = rowStart + c1;
  if (clear) for (let i = rowStart + c0; i <= end; i++) data[i] &= ~value;
  else for (let i = rowStart + c0; i <= end; i++) data[i] |= value;
}

/** 以 center 为圆心、半径 radius 的圆盘（含边界）；clear = true 时清掉这一位 */
function discFill(raster: SurfaceRaster, center: RoadPoint, radius: number, value: number, clear: boolean): void {
  const { cell, cols, rows, originX, originY, data } = raster;
  const r0 = Math.max(0, Math.floor((center.y - radius - originY) / cell));
  const r1 = Math.min(rows - 1, Math.floor((center.y + radius - originY) / cell));
  const radius2 = radius * radius;
  for (let r = r0; r <= r1; r++) {
    const dy = originY + (r + 0.5) * cell - center.y;
    const dy2 = dy * dy;
    if (dy2 > radius2) continue;
    const half = Math.sqrt(radius2 - dy2);
    const [c0, c1] = spanOf(center.x - half, center.x + half, originX, cell, cols);
    paintRow(data, r * cols, c0, c1, value, clear);
  }
}

/** 轴太接近水平 / 竖直时的判定阈值（方向向量是单位向量） */
const AXIS_EPS = 1e-9;

/**
 * 把中心线的一段「盖章」到栅格：只写距线段 inner..outer 的环带。
 * capStart / capEnd 为 false 时端点用平头（路口端线不越界）。
 * 落在环带里的格子 = { 0 ≤ t ≤ len 且 inner ≤ |s| ≤ outer } ∪ { capStart 且 t < 0 且 inner ≤ 到 a 的距离 ≤ outer }
 * ∪ { capEnd 且 t > len 且 inner ≤ 到 b 的距离 ≤ outer }（t、s 是格子中心在线段坐标系里的位置）。
 */
export function stampBandSegment(
  raster: SurfaceRaster,
  a: RoadPoint,
  b: RoadPoint,
  inner: number,
  outer: number,
  value: number,
  capStart: boolean,
  capEnd: boolean,
): void {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) {
    if (inner <= 0) discFill(raster, a, outer, value, false);
    return;
  }
  bandSegment(raster, a, dx / len, dy / len, len, inner, outer, value, capStart, capEnd, false);
}

/** 把线段两侧 inner..outer 的环带从栅格里清掉（端点是圆头）：用来把绿化带从铺装里挖出来 */
export function clearBandSegment(
  raster: SurfaceRaster,
  a: RoadPoint,
  b: RoadPoint,
  inner: number,
  outer: number,
  value: number,
): void {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return;
  bandSegment(raster, a, dx / len, dy / len, len, inner, outer, value, true, true, true);
}

function bandSegment(
  raster: SurfaceRaster,
  a: RoadPoint,
  ux: number,
  uy: number,
  len: number,
  inner: number,
  outer: number,
  value: number,
  capStart: boolean,
  capEnd: boolean,
  clear: boolean,
): void {
  const { cell, cols, rows, originX, originY, data } = raster;
  const outer2 = outer * outer;
  const inner2 = inner * inner;
  const hasInner = inner > 0;
  const otherY = a.y + uy * len;
  const r0 = Math.max(0, Math.floor((Math.min(a.y, otherY) - outer - originY) / cell));
  const r1 = Math.min(rows - 1, Math.floor((Math.max(a.y, otherY) + outer - originY) / cell));
  const horizontal = Math.abs(uy) < AXIS_EPS;
  const vertical = Math.abs(ux) < AXIS_EPS;
  for (let r = r0; r <= r1; r++) {
    const py = originY + (r + 0.5) * cell;
    const rowStart = r * cols;
    const ry = py - a.y;

    // ── 两端的半圆头：以端点为圆心的环带，只取伸出线段之外的那一半 ──
    for (let cap = 0; cap < 2; cap++) {
      if (!(cap === 0 ? capStart : capEnd)) continue;
      // 端点 a：t < 0；端点 b：t > len。t = ux * (px - ex) + uy * (py - ey)，其中 ex/ey 是端点
      const ex = cap === 0 ? a.x : a.x + ux * len;
      const ey = cap === 0 ? a.y : otherY;
      const cy = py - ey;
      const cy2 = cy * cy;
      if (cy2 > outer2) continue;
      const half = Math.sqrt(outer2 - cy2);
      let lo = -Infinity;
      let hi = Infinity;
      if (vertical) {
        // 竖直的线段没有左右两半：整行要么都在线段之外，要么都在之内
        if (cap === 0 ? uy * cy >= 0 : uy * cy <= 0) continue;
      } else {
        // ux * (px - ex) + uy * cy < 0（起点）或 > 0（终点）的那一侧
        const edge = ex - (uy * cy) / ux;
        if ((cap === 0) === ux > 0) hi = edge;
        else lo = edge;
      }
      // 再和这一行上圆的外缘相交
      lo = Math.max(lo, ex - half);
      hi = Math.min(hi, ex + half);
      if (cy2 < inner2) {
        // 环带的内圈是空的：这一行分左右两段
        const core = Math.sqrt(inner2 - cy2);
        paintRow(data, rowStart, ...spanOf(lo, Math.min(hi, ex - core), originX, cell, cols), value, clear);
        paintRow(data, rowStart, ...spanOf(Math.max(lo, ex + core), hi, originX, cell, cols), value, clear);
      } else {
        paintRow(data, rowStart, ...spanOf(lo, hi, originX, cell, cols), value, clear);
      }
    }

    // ── 线段本体：0 ≤ t ≤ len，且到中心线的横向距离在 inner..outer 之间 ──
    if (horizontal) {
      // 水平的线段：这一行到中心线的距离是一个常数，整行要么全在环带里，要么全不在
      const across = Math.abs(ry * ux);
      if (across < inner || across > outer) continue;
      const x0 = a.x;
      const x1 = a.x + ux * len;
      paintRow(data, rowStart, ...spanOf(Math.min(x0, x1), Math.max(x0, x1), originX, cell, cols), value, clear);
      continue;
    }
    // s = -uy * X + ux * ry，t = ux * X + uy * ry（X = px - a.x）
    const along = uy * ry;
    if (vertical && (along < 0 || along > len)) continue;
    // t 在 0..len 之间时 X 的范围
    let xFrom = -Infinity;
    let xTo = Infinity;
    if (!vertical) {
      const xa = (0 - along) / ux;
      const xb = (len - along) / ux;
      xFrom = Math.min(xa, xb);
      xTo = Math.max(xa, xb);
    }
    const base = ux * ry;
    for (let side = 0; side < (hasInner ? 2 : 1); side++) {
      // |s| 在 inner..outer 之间：有内圈时分两侧（s ∈ [inner, outer] 或 [-outer, -inner]），没有内圈时是 [-outer, outer]
      const sLo = hasInner && side === 0 ? inner : -outer;
      const sHi = hasInner && side === 1 ? -inner : outer;
      // 内圈比外圈还大（不该出现的参数）：环带是空的
      if (sLo > sHi) continue;
      const xa = (base - sLo) / uy;
      const xb = (base - sHi) / uy;
      const lo = Math.max(xFrom, Math.min(xa, xb));
      const hi = Math.min(xTo, Math.max(xa, xb));
      if (lo > hi) continue;
      paintRow(data, rowStart, ...spanOf(a.x + lo, a.x + hi, originX, cell, cols), value, clear);
    }
  }
}

/** 整条中心线盖章（采样点折线）；closed 链首尾相接，开链两端平头 */
export function stampChain(
  raster: SurfaceRaster,
  samples: readonly RoadPoint[],
  closed: boolean,
  inner: number,
  outer: number,
  value: number,
): void {
  const segCount = closed ? samples.length : samples.length - 1;
  for (let i = 0; i < segCount; i++) {
    const a = samples[i];
    const b = samples[(i + 1) % samples.length];
    stampBandSegment(raster, a, b, inner, outer, value, closed || i > 0, closed || i < segCount - 1);
  }
  // 折线拐点处相邻两段的平头矩形在弯道外侧会留下细缝：在每个内部节点补一个环带圆，保证曲线连续
  for (let i = 0; i < samples.length; i++) {
    if (!closed && (i === 0 || i === samples.length - 1)) continue;
    stampBandDisc(raster, samples[i], inner, outer, value);
  }
}

/** 粗折线（小径）：中心线两侧 half 的连续铺装，两端平头 */
export function stampThickPolyline(
  raster: SurfaceRaster,
  samples: readonly RoadPoint[],
  half: number,
  value: number,
): void {
  // 小径的两端是步道的尽头：用圆头收尾，而不是道路那种平头的路口端线
  for (let i = 0; i < samples.length - 1; i++) {
    stampBandSegment(raster, samples[i], samples[i + 1], 0, half, value, true, true);
  }
  for (let i = 1; i < samples.length - 1; i++) stampBandDisc(raster, samples[i], 0, half, value);
}

/** 以某点为圆心的环带（内径 inner、外径 outer）；clear = true 时清除该位标记 */
export function stampBandDisc(
  raster: SurfaceRaster,
  center: RoadPoint,
  inner: number,
  outer: number,
  value: number,
  clear = false,
): void {
  const { cell, cols, rows, originX, originY, data } = raster;
  const r0 = Math.max(0, Math.floor((center.y - outer - originY) / cell));
  const r1 = Math.min(rows - 1, Math.floor((center.y + outer - originY) / cell));
  const outer2 = outer * outer;
  const inner2 = inner * inner;
  for (let r = r0; r <= r1; r++) {
    const dy = originY + (r + 0.5) * cell - center.y;
    const dy2 = dy * dy;
    if (dy2 > outer2) continue;
    const half = Math.sqrt(outer2 - dy2);
    if (inner > 0 && dy2 < inner2) {
      const core = Math.sqrt(inner2 - dy2);
      paintRow(data, r * cols, ...spanOf(center.x - half, center.x - core, originX, cell, cols), value, clear);
      paintRow(data, r * cols, ...spanOf(center.x + core, center.x + half, originX, cell, cols), value, clear);
    } else {
      paintRow(data, r * cols, ...spanOf(center.x - half, center.x + half, originX, cell, cols), value, clear);
    }
  }
}

export function stampSegment(
  raster: SurfaceRaster,
  a: RoadPoint,
  b: RoadPoint,
  half: number,
  value: number,
  capStart: boolean,
  capEnd: boolean,
): void {
  stampBandSegment(raster, a, b, 0, half, value, capStart, capEnd);
}

export function stampDisc(raster: SurfaceRaster, center: RoadPoint, radius: number, value: number): void {
  discFill(raster, center, radius, value, false);
}

export function stampRect(raster: SurfaceRaster, x: number, y: number, width: number, height: number, value: number): void {
  const c0 = Math.max(0, Math.floor((x - raster.originX) / raster.cell));
  const c1 = Math.min(raster.cols - 1, Math.floor((x + width - 0.001 - raster.originX) / raster.cell));
  const r0 = Math.max(0, Math.floor((y - raster.originY) / raster.cell));
  const r1 = Math.min(raster.rows - 1, Math.floor((y + height - 0.001 - raster.originY) / raster.cell));
  for (let r = r0; r <= r1; r++) {
    for (let c = c0; c <= c1; c++) raster.data[r * raster.cols + c] |= value;
  }
}

export interface SurfaceRaster {
  readonly cell: number;
  readonly cols: number;
  readonly rows: number;
  readonly originX: number;
  readonly originY: number;
  readonly data: Uint8Array;
}

export function createSurfaceRaster(width: number, height: number, cell: number): SurfaceRaster {
  const cols = Math.ceil(width / cell);
  const rows = Math.ceil(height / cell);
  return { cell, cols, rows, originX: 0, originY: 0, data: new Uint8Array(cols * rows) };
}

export function rasterHas(raster: SurfaceRaster, x: number, y: number, bit: number): boolean {
  const c = Math.floor((x - raster.originX) / raster.cell);
  const r = Math.floor((y - raster.originY) / raster.cell);
  if (c < 0 || r < 0 || c >= raster.cols || r >= raster.rows) return false;
  return (raster.data[r * raster.cols + c] & bit) !== 0;
}
