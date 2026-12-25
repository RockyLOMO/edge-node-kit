/**
 * 小镇道路网络派生（纯逻辑）：由 townLayout 的中心线与横断面一次性生成
 * 渲染路径、路面栅格、路口圆角、车道线与过街标线，并提供「某点在不在人行道 / 车行道」的查询。
 *
 * 渲染（renderers/townGround.ts）、玩家碰撞与 NPC 人行策略（townSceneDef.ts）、
 * 车辆包络审计（tests + 场景加载自检）都只读这一份派生结果，不各自维护第二套坐标。
 */
import {
  circlePoints,
  clearBandSegment,
  createSurfaceRaster,
  filletPolyline,
  lineCircleFillet,
  polylineLength,
  polylinePath,
  stampChain,
  stampDisc,
  stampBandDisc,
  stampBandSegment,
  stampRect,
  stampThickPolyline,
  wedgeFillet,
  type RoadPoint,
  type SurfaceRaster,
} from '../navigation/roadGeometry';
import {
  PLAZA_LAYERS,
  PLAZA_RADIUS,
  PLAZA_RING_RADIUS,
  ROAD_CROSS_SECTION,
  TOWN_BUILDINGS,
  TOWN_CENTER,
  TOWN_CROSSWALKS,
  TOWN_JUNCTIONS,
  TOWN_PEDESTRIAN_PATHS,
  TOWN_ROADS,
  TOWN_WALK_PATCHES,
  TOWN_WORLD_H,
  TOWN_WORLD_W,
  buildingBaseY,
  type ArmDir,
  type JunctionDef,
  type RoadChainDef,
  type RoadKind,
} from './townLayout';

/** 路面栅格位标记：车行面 / 人行铺装（人行道、广场、小径、门前步道）/ 斑马线 */
export const SURFACE = { VEHICLE: 1, WALK: 2, CROSSWALK: 4 } as const;
export const SURFACE_CELL = 4;
/** 斑马线：行人走向上的净宽 56（一半 28），横跨车行面含两侧路缘 */
export const CROSSWALK_HALF_WIDTH = 28;
export const CROSSWALK_SPAN = 92;
/** 路口内车道线的退让距离，以及斑马线前车道线的终止距离 */
const JUNCTION_DASH_CLEARANCE = 176;
const CROSSWALK_DASH_CLEARANCE = 86;
const DASH_PATTERN = { dash: 20, gap: 18 } as const;

export interface ChainGeometry {
  readonly id: string;
  readonly kind: RoadKind;
  readonly samples: readonly RoadPoint[];
  readonly closed: boolean;
  readonly vehicleHalf: number;
  readonly curb: number;
  /** 人行道外缘到中心线的距离 */
  readonly outer: number;
  /** 终点回车区（43 号 §4.4）：车行圆面半径与圆心；中心线已卷成半径 radius − vehicleHalf 的圆 */
  readonly terminal?: { readonly x: number; readonly y: number; readonly radius: number };
}

export interface CrosswalkGeometry {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  /** 局部坐标系旋转角（度）：局部 x 轴 = 横穿方向 */
  readonly rotation: number;
  /** 从道路中心线向两侧横跨的半长 */
  readonly span: number;
}

export interface ForecourtDef {
  readonly buildingId: string;
  /** 这条门前步道对应的外门（TownDoorDef.id） */
  readonly doorId: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** 门前步道的净空通道宽（43 号 §11.4）：门牌 / 信箱 / 花箱都不得侵入 */
export const FORECOURT_CLEAR_WIDTH = 64;

export interface TownRoadNetwork {
  readonly chains: readonly ChainGeometry[];
  readonly ring: ChainGeometry;
  readonly surfaces: SurfaceRaster;
  readonly crosswalks: readonly CrosswalkGeometry[];
  readonly forecourts: readonly ForecourtDef[];
  readonly pedestrianPaths: ReadonlyArray<{ id: string; width: number; d: string }>;
  /** 全部车行道路中心线（描边即得到人行道 / 路缘 / 车行面三层的并集） */
  readonly roadCenterPath: string;
  readonly plazaPath: string;
  /** 路口凹角圆角补片：人行道层 / 路缘层 / 车行面层 */
  readonly fillets: { sidewalk: string; curb: string; asphalt: string };
  /** 车道中心虚线（路口与斑马线前终止） */
  readonly dashPath: string;
  /** 路口清单（含外圈四个 90° 弯道的信息由 chains 的圆角采样体现） */
  readonly junctions: readonly JunctionDef[];
  isOnVehicle(x: number, y: number): boolean;
  /** 人行铺装（人行道、广场、小径、门前步道），不含车行面 */
  isOnWalk(x: number, y: number): boolean;
  /** 斑马线 */
  isOnCrosswalk(x: number, y: number): boolean;
  /** NPC 可踏面 = 人行铺装 ∪ 斑马线 */
  isPedestrianSurface(x: number, y: number): boolean;
  /**
   * 一个 20 单位导航格是否整格落在人行铺装上（格心与四角内缩 6 单位共 5 点都在铺装上）。
   * 人行策略掩码（townSceneDef）与景物位置审计（townProps）共用这一条判定。
   */
  isPedCell(cx: number, cy: number): boolean;
}

/** 从圆心沿角度 rad 方向、距离 r 的点 */
function radial(center: RoadPoint, rad: number, r: number): RoadPoint {
  return { x: center.x + Math.cos(rad) * r, y: center.y + Math.sin(rad) * r };
}

const ARM_VEC: Readonly<Record<ArmDir, RoadPoint>> = {
  n: { x: 0, y: -1 },
  e: { x: 1, y: 0 },
  s: { x: 0, y: 1 },
  w: { x: -1, y: 0 },
};
const ARM_ORDER: readonly ArmDir[] = ['n', 'e', 's', 'w'];

function geometryOf(def: RoadChainDef): ChainGeometry {
  const section = ROAD_CROSS_SECTION[def.kind];
  let samples: RoadPoint[];
  let closed = Boolean(def.closed);
  let terminal: ChainGeometry['terminal'];
  if (def.circle) {
    samples = circlePoints(def.circle, def.circle.radius, 10);
    closed = true;
  } else if (def.terminal) {
    // 终点回车区：中心线在终点卷成一个圆，车行圆面 = 圆 + 车行半宽，路缘环 / 人行环由同一横断面给出
    const end = def.points[def.points.length - 1];
    terminal = { x: end.x, y: end.y, radius: def.terminal.radius };
    samples = circlePoints(end, def.terminal.radius - section.vehicleHalf, 6);
    closed = true;
  } else {
    samples = filletPolyline(def.points, def.radii, Boolean(def.closed));
  }
  return {
    id: def.id,
    kind: def.kind,
    samples,
    closed,
    vehicleHalf: section.vehicleHalf,
    curb: section.curb,
    outer: section.vehicleHalf + section.curb + section.sidewalk,
    ...(terminal ? { terminal } : {}),
  };
}

function crosswalkGeometries(): CrosswalkGeometry[] {
  return TOWN_CROSSWALKS.map((c) =>
    c.angle !== undefined
      ? {
          id: c.id,
          // 环路斑马线：中心点在环路中心线上，从广场内缘铺到外侧人行道
          x: TOWN_CENTER.x + Math.cos((c.angle * Math.PI) / 180) * PLAZA_RING_RADIUS,
          y: TOWN_CENTER.y + Math.sin((c.angle * Math.PI) / 180) * PLAZA_RING_RADIUS,
          rotation: c.angle,
          span: (PLAZA_RING_RADIUS + ROAD_CROSS_SECTION.main.vehicleHalf + 10 - (PLAZA_RADIUS - 6)) / 2,
        }
      : { id: c.id, x: c.x, y: c.y, rotation: c.walk === 'ns' ? 90 : 0, span: CROSSWALK_SPAN },
  );
}

/**
 * 门前正南方那条街的人行道中心线 y（43 号 §11.4：从墙基一直铺到人行道中心，目标 y = 道路中心线 − 117）。
 * 只认「门前」的路：最近点必须在门正下方（横向偏差 ≤ 80），南北向的路不算；找不到返回 null。
 */
function sidewalkTarget(chains: readonly ChainGeometry[], doorX: number, base: number): number | null {
  let best = Infinity;
  let target: number | null = null;
  for (const c of chains) {
    if (c.terminal) continue;
    const pts = c.samples;
    const count = c.closed ? pts.length : pts.length - 1;
    for (let i = 0; i < count; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len2 = dx * dx + dy * dy;
      if (len2 < 1e-9) continue;
      const t = Math.max(0, Math.min(1, ((doorX - a.x) * dx + (base - a.y) * dy) / len2));
      const qx = a.x + dx * t;
      const qy = a.y + dy * t;
      // 只认门正下方那段路（横向偏差 ≤ 80）：南北向的路、回车圆面的弧线都不算
      if (qy < base + 40 || Math.abs(qx - doorX) > 80) continue;
      const score = qy - base;
      if (score < best) {
        best = score;
        target = qy - (c.vehicleHalf + c.curb + (c.outer - c.vehicleHalf - c.curb) / 2);
      }
    }
  }
  return best < 400 ? target : null;
}

/**
 * 每扇外门连接人行道的门前步道（43 号 §4.4 / §11.4）：从墙基连续铺到门前街道人行道的中心线。
 * - 12 扇住宅门：步道宽 64（§4.4 res_forecourts），也就是门前的净空通道；
 * - 原有 15 栋：沿用基线 door.width + 60（超市 / 银行宽门更宽），下限 64（§11.4 的 max(64, 门宽 + 60)）。
 * 双户的两扇门各有一条；公寓公共门一条。
 */
export function buildingForecourts(chains: readonly ChainGeometry[] = TOWN_ROADS.map(geometryOf)): ForecourtDef[] {
  const out: ForecourtDef[] = [];
  for (const b of TOWN_BUILDINGS) {
    const base = buildingBaseY(b);
    for (const d of b.doors) {
      const width = b.homes?.length ? FORECOURT_CLEAR_WIDTH : Math.max(FORECOURT_CLEAR_WIDTH, d.spec.width + 60);
      const target = sidewalkTarget(chains, d.spec.x, base);
      // 门前没有街道时退回旧值（高 80）：正常数据不会走到这里，单测逐门核对
      const height = target !== null ? Math.max(60, target - base) : 80;
      out.push({ buildingId: b.id, doorId: d.id, x: d.spec.x - width / 2, y: base, width, height });
    }
  }
  return out;
}

const FILLET_LEVELS = [
  { key: 'sidewalk', level: 'outer', r: 30 },
  { key: 'curb', level: 'curb', r: 24 },
  { key: 'asphalt', level: 'asphalt', r: 18 },
] as const;

/** 路口凹角圆角：十字 / 丁字用两条边的楔形补片，环路路口用「直线 × 圆」补片 */
function buildFillets(main: ChainGeometry): TownRoadNetwork['fillets'] {
  const offsetOf = (level: (typeof FILLET_LEVELS)[number]['level']): number =>
    level === 'outer' ? main.outer : level === 'curb' ? main.vehicleHalf + main.curb : main.vehicleHalf;
  const out = { sidewalk: '', curb: '', asphalt: '' };
  for (const spec of FILLET_LEVELS) {
    let d = '';
    const off = offsetOf(spec.level);
    for (const j of TOWN_JUNCTIONS) {
      if (j.type === 'ring') {
        const towardCenter = { x: -ARM_VEC[j.arms[0]].x, y: -ARM_VEC[j.arms[0]].y };
        for (const side of [1, -1] as const) {
          d += lineCircleFillet(TOWN_CENTER, towardCenter, side, off, PLAZA_RING_RADIUS + off, spec.r);
        }
      } else {
        for (let i = 0; i < ARM_ORDER.length; i++) {
          const a = ARM_ORDER[i];
          const b = ARM_ORDER[(i + 1) % ARM_ORDER.length];
          if (!j.arms.includes(a) || !j.arms.includes(b)) continue;
          const apex = { x: j.x + (ARM_VEC[a].x + ARM_VEC[b].x) * off, y: j.y + (ARM_VEC[a].y + ARM_VEC[b].y) * off };
          d += wedgeFillet(apex, ARM_VEC[a], ARM_VEC[b], spec.r);
        }
      }
    }
    out[spec.key] = d;
  }
  return out;
}

/** 折线各采样点的累计弧长（首项 0）；closed 链末项之后再补「回到起点」那一段 */
export function cumulativeLengths(samples: readonly RoadPoint[], closed: boolean): number[] {
  const cum: number[] = [0];
  const segCount = closed ? samples.length : samples.length - 1;
  for (let i = 0; i < segCount; i++) {
    const a = samples[i];
    const b = samples[(i + 1) % samples.length];
    cum.push(cum[i] + Math.hypot(b.x - a.x, b.y - a.y));
  }
  return cum;
}

/** 折线上弧长 s 处的点（采样点近似等距，按累计长度插值）；路灯等沿路设施与这条函数同源取样 */
export function pointAt(samples: readonly RoadPoint[], cum: readonly number[], closed: boolean, s: number): RoadPoint {
  const total = cum[cum.length - 1];
  let target = Math.max(0, Math.min(total, s));
  if (closed && target >= total) target = 0;
  let lo = 0;
  let hi = cum.length - 1;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if (cum[mid] <= target) lo = mid;
    else hi = mid;
  }
  const a = samples[lo];
  const b = samples[Math.min(samples.length - 1, lo + 1)] ?? a;
  const segLen = cum[lo + 1] - cum[lo];
  const t = segLen > 0 ? (target - cum[lo]) / segLen : 0;
  const end = closed && lo + 1 >= samples.length ? samples[0] : b;
  return { x: a.x + (end.x - a.x) * t, y: a.y + (end.y - a.y) * t };
}

function buildDashPath(chains: readonly ChainGeometry[], crosswalks: readonly CrosswalkGeometry[]): string {
  const clearance: Array<{ p: RoadPoint; r: number }> = [
    ...TOWN_JUNCTIONS.map((j) => ({ p: { x: j.x, y: j.y }, r: JUNCTION_DASH_CLEARANCE })),
    ...crosswalks.map((c) => ({ p: { x: c.x, y: c.y }, r: CROSSWALK_DASH_CLEARANCE })),
  ];
  const period = DASH_PATTERN.dash + DASH_PATTERN.gap;
  const fx = (v: number): string => (Math.round(v * 10) / 10).toString();
  let d = '';
  for (const chain of chains) {
    // 回车圆面里不画车道中心线
    if (chain.terminal) continue;
    const cum = cumulativeLengths(chain.samples, chain.closed);
    const pts = chain.samples;
    const total = cum[cum.length - 1];
    const allowed = (s: number): boolean => {
      const p = pointAt(pts, cum, chain.closed, s);
      return clearance.every((c) => Math.hypot(p.x - c.p.x, p.y - c.p.y) >= c.r);
    };
    let s = 0;
    let phase = 0;
    let open = false;
    let startS = 0;
    while (s < total) {
      const next = Math.min(total, s + 2);
      const inDash = phase < DASH_PATTERN.dash;
      if (inDash && allowed((s + next) / 2)) {
        if (!open) {
          open = true;
          startS = s;
        }
      } else if (open) {
        const p0 = pointAt(pts, cum, chain.closed, startS);
        const p1 = pointAt(pts, cum, chain.closed, s);
        d += `M${fx(p0.x)} ${fx(p0.y)}L${fx(p1.x)} ${fx(p1.y)}`;
        open = false;
      }
      phase = (phase + (next - s)) % period;
      s = next;
    }
    if (open) {
      const p0 = pointAt(pts, cum, chain.closed, startS);
      const p1 = pointAt(pts, cum, chain.closed, total);
      d += `M${fx(p0.x)} ${fx(p0.y)}L${fx(p1.x)} ${fx(p1.y)}`;
    }
  }
  return d;
}

let cached: TownRoadNetwork | null = null;

/** 全镇道路网络（进程内只派生一次） */
export function buildTownRoadNetwork(): TownRoadNetwork {
  if (cached) return cached;
  const chains = TOWN_ROADS.map(geometryOf);
  const main = chains[0];
  const ring = chains.find((c) => c.id === 'ring')!;
  const crosswalks = crosswalkGeometries();
  const forecourts = buildingForecourts(chains);
  const surfaces = createSurfaceRaster(TOWN_WORLD_W, TOWN_WORLD_H, SURFACE_CELL);
  // 人行道只写「车行面 + 路缘」之外的环带；车行面写满中心线两侧
  for (const c of chains) stampChain(surfaces, c.samples, c.closed, c.vehicleHalf + c.curb, c.outer, SURFACE.WALK);
  for (const c of chains) stampChain(surfaces, c.samples, c.closed, 0, c.vehicleHalf, SURFACE.VEHICLE);
  const pedestrianPaths = TOWN_PEDESTRIAN_PATHS.map((p) => {
    const samples = filletPolyline(p.points, p.radii);
    stampThickPolyline(surfaces, samples, p.width / 2, SURFACE.WALK);
    return { id: p.id, width: p.width, d: polylinePath(samples) };
  });
  // 中央步行广场：喷泉台 + 四条主轴步道 + 环形步道 + 四条斜向连接道（通向环路斑马线）
  stampDisc(surfaces, TOWN_CENTER, PLAZA_LAYERS.apron, SURFACE.WALK);
  for (let deg = 0; deg < 360; deg += 90) {
    const rad = (deg * Math.PI) / 180;
    stampBandSegment(surfaces, radial(TOWN_CENTER, rad, 70), radial(TOWN_CENTER, rad, PLAZA_LAYERS.walkInner + 6), 0, PLAZA_LAYERS.spokeHalf, SURFACE.WALK, true, false);
  }
  for (let deg = 45; deg < 360; deg += 90) {
    const rad = (deg * Math.PI) / 180;
    stampBandSegment(surfaces, radial(TOWN_CENTER, rad, PLAZA_LAYERS.walkOuter - 14), radial(TOWN_CENTER, rad, PLAZA_RADIUS + 6), 0, PLAZA_LAYERS.connectorHalf, SURFACE.WALK, false, false);
  }
  stampChain(surfaces, circlePoints(TOWN_CENTER, (PLAZA_LAYERS.walkInner + PLAZA_LAYERS.walkOuter) / 2, 4), true, 0, (PLAZA_LAYERS.walkOuter - PLAZA_LAYERS.walkInner) / 2, SURFACE.WALK);
  // 环路内侧的「人行道带」与广场外侧绿化带重合：把绿化带（步道外缘到环路内缘）重新挖成非铺装
  const verge = circlePoints(TOWN_CENTER, (PLAZA_LAYERS.walkOuter + PLAZA_RADIUS) / 2, 4);
  for (let i = 0; i < verge.length; i++) {
    const vergeHalf = (PLAZA_RADIUS - PLAZA_LAYERS.walkOuter) / 2 + 3;
    clearBandSegment(surfaces, verge[i], verge[(i + 1) % verge.length], 0, vergeHalf, SURFACE.WALK);
    stampBandDisc(surfaces, verge[i], 0, vergeHalf, SURFACE.WALK, true);
  }
  for (let deg = 45; deg < 360; deg += 90) {
    const rad = (deg * Math.PI) / 180;
    stampBandSegment(surfaces, radial(TOWN_CENTER, rad, PLAZA_LAYERS.walkOuter - 14), radial(TOWN_CENTER, rad, PLAZA_RADIUS + 6), 0, PLAZA_LAYERS.connectorHalf, SURFACE.WALK, false, false);
  }
  for (const f of forecourts) stampRect(surfaces, f.x, f.y, f.width, f.height, SURFACE.WALK);
  for (const patch of TOWN_WALK_PATCHES) stampRect(surfaces, patch.x, patch.y, patch.w, patch.h, SURFACE.WALK);
  for (const c of crosswalks) {
    // 斑马线中心都在道路中心线上：沿横穿方向从 -span 铺到 +span
    const rad = (c.rotation * Math.PI) / 180;
    const a = { x: c.x - Math.cos(rad) * c.span, y: c.y - Math.sin(rad) * c.span };
    const b = { x: c.x + Math.cos(rad) * c.span, y: c.y + Math.sin(rad) * c.span };
    stampBandSegment(surfaces, a, b, 0, CROSSWALK_HALF_WIDTH, SURFACE.CROSSWALK, true, true);
  }
  const has = (x: number, y: number, bit: number): boolean => {
    const c = Math.floor(x / SURFACE_CELL);
    const r = Math.floor(y / SURFACE_CELL);
    if (c < 0 || r < 0 || c >= surfaces.cols || r >= surfaces.rows) return false;
    return (surfaces.data[r * surfaces.cols + c] & bit) !== 0;
  };
  const isPedestrianSurface = (x: number, y: number): boolean => (has(x, y, SURFACE.WALK) && !has(x, y, SURFACE.VEHICLE)) || has(x, y, SURFACE.CROSSWALK);
  cached = {
    chains,
    ring,
    surfaces,
    crosswalks,
    forecourts,
    pedestrianPaths,
    roadCenterPath: chains.map((c) => polylinePath(c.samples, c.closed)).join(''),
    plazaPath:
      `M${TOWN_CENTER.x - PLAZA_RADIUS} ${TOWN_CENTER.y}` +
      `A${PLAZA_RADIUS} ${PLAZA_RADIUS} 0 1 1 ${TOWN_CENTER.x + PLAZA_RADIUS} ${TOWN_CENTER.y}` +
      `A${PLAZA_RADIUS} ${PLAZA_RADIUS} 0 1 1 ${TOWN_CENTER.x - PLAZA_RADIUS} ${TOWN_CENTER.y}Z`,
    fillets: buildFillets(main),
    dashPath: buildDashPath(chains, crosswalks),
    junctions: TOWN_JUNCTIONS,
    isOnVehicle: (x, y) => has(x, y, SURFACE.VEHICLE),
    isOnWalk: (x, y) => has(x, y, SURFACE.WALK) && !has(x, y, SURFACE.VEHICLE),
    isOnCrosswalk: (x, y) => has(x, y, SURFACE.CROSSWALK),
    isPedestrianSurface,
    isPedCell: (cx, cy) => isPedestrianSurface(cx, cy) && isPedestrianSurface(cx - 6, cy - 6) && isPedestrianSurface(cx + 6, cy - 6) && isPedestrianSurface(cx - 6, cy + 6) && isPedestrianSurface(cx + 6, cy + 6),
  };
  return cached;
}

/** 道路总长（审计报告用） */
export function roadNetworkLength(network: TownRoadNetwork): number {
  return network.chains.reduce((sum, c) => sum + polylineLength(c.samples, c.closed), 0);
}
