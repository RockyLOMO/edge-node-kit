/**
 * 48 号 §4.2 / §5 / §11：4 辆公交车的运动 / 避让状态机（纯规则；零 DOM / 存储 / 网络）。
 *
 * 设计要点（调用方需要知道的都在这里，细节见各函数注释）：
 * - 时间：setNow() 是绝对时钟（只决定是否在营运时段），step() 推进内部单调的模拟时间；
 *   reset(nowMs) 才按绝对时间重算时刻表基线。除 reset 之外任何时刻都不瞬移。
 * - 时刻表：发车间隔 = max(180 秒, 圈时一半)，是同线相邻两班「从首站发车」的间隔；
 *   每辆车的周期 = 车数 × 间隔，所以默认参数下每辆车会在首站等几分钟（真实路网一圈约 3 分钟、间隔 180 秒）。
 *   时刻表不考虑排队：reset 后两辆车叠在同一个位置时，按时刻表先发车的留在原位、后发车的排到它后面。
 * - 运动：所有纵向目标（进站、行人、前车、路口、车库）统一折算成「车头还能走多远」，
 *   再用同一个离散制动曲线 v·dt + v²/(2b) ≤ d 求允许车速，所以有限步长下也不会越过停车点。
 *   只记里程、直接通过的站（回库途中没人下车）不是停车点，不限制车速。
 * - 安全：防碰撞守卫对 NPC 和玩家司机完全相同，命令不能绕过它。前车只有在「车头前方」才约束行驶；
 *   并排 / 紧跟在后面的车只有真的压到自己车身才把自己冻住。
 * - 路口 / 车库：统一成「冲突区预约」。已经在冲突区里的车不再被它拦（只能往前走完），还在外面的车停在冲突区之前；
 *   预约只管眼前那一段——车尾越过它预约的那一段就放锁（一条环线会两次经过同一个路口）。
 *   路口被同一辆车连续「压在里面」超过 8 秒，按 busId 字典序放行等在停车线上的车；车库是严格互斥，不超时放行。
 * - 司机命令：command() 判断「前方是否净空」用的是最近一帧 step() 传入的行人，所以要先 step 再 command。
 * - 事件：step() 返回这一帧的事件；command() 触发的事件（开门、自动下车、交接就绪）排在下一帧 step() 里返回。
 */
import { localDateTime } from '../../../../../shared/clock/worldSchedule';
import { circleVsShape, overlaps } from '../navigation/collision';
import { nextTransitRetry } from '../transit/transitDoor';
import { compileBusNetwork } from './busRoutes';
import { BUS_FLEET_SEEDS, BUS_MIN_HEADWAY_MS, BUS_SERVICE, BUS_VEHICLE, busBodyAt } from './busContracts';
import type {
  BusCommandResult,
  BusConflictZone,
  BusDriverCommand,
  BusFleetSeed,
  BusId,
  BusLandingGuard,
  BusNetwork,
  BusPath,
  BusRouteId,
  BusSim,
  BusSimActor,
  BusSimEvent,
  BusStopId,
  BusVehicleState,
  CompiledBusRoute,
} from './busContracts';

// ───────────────────── 常量（都由 BUS_VEHICLE 派生） ─────────────────────

/** 车身半长 */
const HALF_LEN = BUS_VEHICLE.length / 2;
/** 前瞻走廊的半宽：半车宽 + 安全余量 */
const CORRIDOR = BUS_VEHICLE.width / 2 + BUS_VEHICLE.margin;
/** 车身带：离车道中心线这么近就算贴着车身 */
const BODY_BAND = BUS_VEHICLE.width / 2 + 4;
/** 停住时车头离障碍物的沿路距离（比 margin 多 4，留出采样和浮点误差） */
const HOLD = BUS_VEHICLE.margin + 4;
/** 离前车车身的目标距离：再多留一个子步（50 毫秒 × vMax）的余量，抵消扫描用到的是上一步的车位 */
const HOLD_BUS = HOLD + 14;
const ACCEL = BUS_VEHICLE.accel;
const BRAKE = BUS_VEHICLE.serviceBrake;
const V_MAX = BUS_VEHICLE.vMax;
const V_DEPOT = BUS_VEHICLE.vDepot;
/** 进站前这么多距离以内车速 ≤ vDepot */
const APPROACH_ZONE = 60;
/** 出库 / 回库路径两端这么多距离以内按车库限速 */
const DEPOT_LEAD = 120;
/** 玩家没有按「到站停车」时系统自动柔和减速用的减速度 */
const SOFT_BRAKE = 120;
/** 路口被连续占用超过这么久，按 busId 字典序放行等待的车 */
const ZONE_TIMEOUT_MS = 8000;
const COMMIT_LEAD = 40;
const STOP_EPS = 1;
const DT_MAX_S = BUS_VEHICLE.dtMaxMs / 1000;
const DT_CAP_MS = 250;
const LOOK_MIN = 70;
/** 一子步内能进入车身安全带的最远距离。 */
const SWING_REACH2 = (Math.hypot(HALF_LEN, BUS_VEHICLE.width / 2) + BUS_VEHICLE.margin + V_MAX * DT_MAX_S) ** 2;

// ───────────────────── 内部类型 ─────────────────────

type PathKind = 'none' | 'loop' | 'out' | 'in' | 'slotOut' | 'slotIn';
type BlockKind = 'pedestrian' | 'pet' | 'npc' | 'vehicle' | 'junction' | 'gate';

interface Rider {
  id: string;
  dest: BusStopId | null;
  exit?: 'open' | 'dwell';
  /** Missing a landing survives a successful probe at the next stop until actual alighting. */
  missed?: boolean;
  blocked?: { stop: BusStopId; retryAt: number; delay: number };
}

/** 某条路径落在一个冲突区圆内的弧长区间（闭合环线上可能被接缝切成两段） */
interface ZoneSpan {
  readonly zin: number;
  readonly zout: number;
}

interface ZoneState {
  readonly def: BusConflictZone;
  readonly gate: boolean;
  /** 持有预约的车在 buses 里的序号；-1 = 没人 */
  owner: number;
  /** 持有者的车身开始持续压在冲突区里的模拟时间；-1 = 它还没进来 */
  insideSince: number;
  /** 持有者预约时所在的车道，和「车尾越过它预约的那一段冲突区」时的里程：到了就放锁 */
  path: BusPath | null;
  passArc: number;
}

interface RouteTimes {
  /** inter[k] = 从 k 站起步到 k+1 站停稳的无阻碍用时（毫秒） */
  readonly inter: number[];
  /** 跑一圈的无阻碍用时（站间行驶 + 每站 dwellMinMs） */
  readonly runMs: number;
  /** 同一条线路相邻两班从首站发车的最小间隔 */
  readonly headwayMs: number;
  /** 每辆车的时刻表周期：线上的车数 × 发车间隔（跑一圈不够时在首站等） */
  readonly cycleMs: number;
}

interface Bus {
  readonly index: number;
  readonly seed: BusFleetSeed;
  readonly route: CompiledBusRoute;
  readonly st: BusVehicleState;
  readonly slotOut: BusPath;
  readonly slotIn: BusPath;
  /** 车位 → 出库道口的无阻碍用时（毫秒） */
  readonly slotOutMs: number;
  /** 出库道口 → 首站的无阻碍用时（毫秒） */
  readonly depotOutMs: number;
  /** 从自己的发车时刻到第一次「首站发车」的用时（毫秒），已按同线发车间隔错开 */
  firstDepMs: number;
  riders: Rider[];
  path: BusPath | null;
  kind: PathKind;
  /** 当前路径在每个冲突区里的弧长区间 */
  spans: ReadonlyArray<readonly ZoneSpan[]> | null;
  /** 沿当前路径的里程；环线上不回绕（单调递增） */
  sa: number;
  v: number;
  /** 环线上下一站的序号 */
  nextIdx: number;
  /** 正在停靠的站序号；-1 = 不在站上 */
  stopIdx: number;
  /** 必须停住的里程；Infinity = 本段路径上没有停车点 */
  target: number;
  /** 到 target 是停车（false = 只记里程，直接通过） */
  stopThere: boolean;
  /** 到这个里程就换到下一段路径；Infinity = 不换 */
  cut: number;
  servedMask: number;
  stopReq: boolean;
  stopMissed: boolean;
  departReq: boolean;
  held: boolean;
  dwellT: number;
  autoAlighted: boolean;
  /** 前瞻走廊里连续没有行人的时间（毫秒） */
  clearT: number;
  conflict: BlockKind | null;
  resumePending: boolean;
  blockKind: BlockKind | null;
  blockZone: number;
  dSafe: number;
  actorGap: number;
  /** 最近的行人是否可能进入本次扫掠。只有危险子步被挡停时，才缓存这一对子步车体。 */
  actorNear: boolean;
  blockedSwing?: { before: ReturnType<typeof busBodyAt>; after: ReturnType<typeof busBodyAt> };
  /** 离最近的前车车身（的 HOLD_BUS 包络）还有多远；负数 = 贴着 / 压着 */
  busGap: number;
  /** 打烊或交接后要回库 */
  exitPending: boolean;
  /** 交接就绪后等了多久（毫秒） */
  handoverT: number;
}

/** createBusSim 的返回类型：在 BusSim 之上多一个 holdDoor（上下车事务期间延长停站） */
export interface BusSimHandle extends BusSim {
  /** 停站开门期间按住车门（有上下车事务）：松开后按最短停留发车；按住时最长不超过 dwellHoldMaxMs */
  holdDoor(busId: BusId, on: boolean): BusCommandResult;
}

export interface BusSimOptions {
  network?: BusNetwork;
  nowMs?: number;
  /** 同线最小发车间隔；默认取 BUS_MIN_HEADWAY_MS 与圈时一半的较大值 */
  headwayMs?: number;
  /** 回库交接没人接手时，多久之后自动恢复 NPC 营运；默认 120 秒 */
  handoverTimeoutMs?: number;
}

// ───────────────────── 几何小工具 ─────────────────────
function mod(s: number, length: number): number {
  return ((s % length) + length) % length;
}

/** 弧长 s 所在线段的序号（pts[i] → pts[i+1]）；调用前 s 要已回绕（闭合）或夹到 [0, length]（开放） */
function locate(path: BusPath, s: number): number {
  const cum = path.cum;
  const last = cum.length - 1;
  let lo = 0;
  let hi = last;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (cum[mid] <= s) lo = mid;
    else hi = mid - 1;
  }
  return lo < last ? lo : last - 1;
}

/** 扫描结果（避免热路径上分配对象）：命中处的沿路里程与距离 */
const hit = { along: 0, dist: 0 };

/**
 * 沿路径从 from 到 to 找行人所在的位置：只看「行人的投影落在这一段路径上」的线段，
 * 否则把线段端点离行人的沿路距离当成了横向距离，会把车道正前方的行人提前半个走廊宽度。
 * 车头（bodyArc）之前用车身带，之后用前瞻走廊半宽。
 * 命中返回 true，结果写在 hit 里（along = 行人投影的沿路里程）；from / to 是沿路里程（闭合路径内部回绕）。
 */
function scanActor(path: BusPath, from: number, to: number, px: number, py: number, bodyArc: number): boolean {
  const cum = path.cum;
  const pts = path.pts;
  const n = cum.length - 1;
  const closed = path.closed;
  let i = locate(path, closed ? mod(from, path.length) : from);
  let base = closed ? from - mod(from, path.length) : 0;
  let first = true;
  for (;;) {
    const a = pts[i];
    const b = pts[i + 1];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    const last = cum[i + 1] + base >= to;
    let t = len2 > 0 ? ((px - a.x) * dx + (py - a.y) * dy) / len2 : 0;
    let use = true;
    if (t < 0) {
      // 行人在车尾之后：只有范围的第一段按车尾点算（贴着车尾算压到车身）
      if (first) t = 0;
      else use = false;
    } else if (t > 1) {
      // 投影在这一段之后：交给后面包含它的线段；已经是范围末端时按末端点算
      if (last) t = 1;
      else use = false;
    }
    if (use) {
      const qx = px - (a.x + dx * t);
      const qy = py - (a.y + dy * t);
      const d2 = qx * qx + qy * qy;
      const along = cum[i] + base + t * Math.sqrt(len2);
      if (d2 <= (along <= bodyArc ? BODY_BAND * BODY_BAND : CORRIDOR * CORRIDOR)) {
        hit.along = along;
        hit.dist = Math.sqrt(d2);
        return true;
      }
    }
    if (last) return false;
    if (++i >= n) {
      if (!closed) return false;
      i = 0;
      base += path.length;
    }
    first = false;
  }
}

/**
 * 沿路径从 from 到 to 找第一个离另一辆车车身不超过 band 的采样点，返回沿路里程，没有则返回 -1。
 * 中轴线只做快速筛选。弯道的前车车侧比中轴近半个车宽，临界区按真实矩形和圆形净距检查。
 */
function scanBody(path: BusPath, from: number, to: number, other: BusVehicleState, band: number): number {
  const ux = Math.cos(other.heading);
  const uy = Math.sin(other.heading);
  const cum = path.cum;
  const pts = path.pts;
  const n = cum.length - 1;
  const closed = path.closed;
  let i = locate(path, closed ? mod(from, path.length) : from);
  let base = closed ? from - mod(from, path.length) : 0;
  const rx = other.x - ux * HALF_LEN;
  const ry = other.y - uy * HALF_LEN;
  const bx = ux * 2 * HALF_LEN;
  const by = uy * 2 * HALF_LEN;
  const len2 = 4 * HALF_LEN * HALF_LEN;
  const band2 = band * band;
  const reach2 = (band + BUS_VEHICLE.width / 2) ** 2;
  let body: ReturnType<typeof busBodyAt> | undefined;
  for (;;) {
    const p = pts[i];
    let t = ((p.x - rx) * bx + (p.y - ry) * by) / len2;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const qx = p.x - (rx + bx * t);
    const qy = p.y - (ry + by * t);
    const dist2 = qx * qx + qy * qy;
    if (dist2 <= band2 || (dist2 <= reach2 && circleVsShape(p, band, body ??= busBodyAt(other)).overlapping)) {
      return cum[i] + base;
    }
    if (cum[i] + base >= to) return -1;
    if (++i >= n) {
      if (!closed) return -1;
      i = 0;
      base += path.length;
    }
  }
}

// 先以两车外接圆排除远处车，再用公共分离轴检测整车。沿中轴取点会漏掉转弯时外摆的四角。
const CLOSE_RADIUS2 = (BUS_VEHICLE.length + 2) ** 2 + (BUS_VEHICLE.width + 2) ** 2;
function bodyTouches(a: BusVehicleState, other: BusVehicleState): boolean {
  const dx = a.x - other.x;
  const dy = a.y - other.y;
  return dx * dx + dy * dy <= CLOSE_RADIUS2 && overlaps(busBodyAt(a, 1), busBodyAt(other, 1));
}

/** 车身（中心 s、车头车尾各 HALF_LEN）是否压到冲突区区间 [zin, zout]；闭合路径按回绕处理 */
function spanOverlap(s: number, zin: number, zout: number, closed: boolean, length: number): boolean {
  const lo = s - HALF_LEN;
  const hi = s + HALF_LEN;
  if (closed && lo < 0) return zin <= hi || zout >= lo + length;
  if (closed && hi > length) return zout >= lo || zin <= hi - length;
  return zin <= hi && zout >= lo;
}

/** 一条路径落在每个冲突区圆内的弧长区间（按采样点判定，边界精确到采样间距） */
function zoneSpans(path: BusPath, zones: readonly { readonly def: BusConflictZone }[]): ZoneSpan[][] {
  const pts = path.pts;
  const cum = path.cum;
  return zones.map(({ def }) => {
    const out: ZoneSpan[] = [];
    const r2 = def.r * def.r;
    let start = -1;
    for (let i = 0; i < pts.length; i++) {
      const dx = pts[i].x - def.x;
      const dy = pts[i].y - def.y;
      const inside = dx * dx + dy * dy <= r2;
      if (inside && start < 0) start = i;
      if (!inside && start >= 0) {
        out.push({ zin: cum[start], zout: cum[i - 1] });
        start = -1;
      }
    }
    if (start >= 0) out.push({ zin: cum[start], zout: cum[cum.length - 1] });
    return out;
  });
}

/** 路径在弧长 s 处的前进方向（由采样点算出；倒车入库的朝向 = 前进方向 + π） */
function moveHeading(path: BusPath, s: number): number {
  const i = locate(path, s);
  const a = path.pts[i];
  const b = path.pts[i + 1];
  return Math.atan2(b.y - a.y, b.x - a.x);
}

/** 留出距离 d 时允许的最高车速：再走一步然后全力制动也不会越过停车点（v·dt + v²/(2·brake) ≤ d） */
function vAllow(d: number, brake: number, dt: number): number {
  if (d <= 0) return 0;
  return Math.sqrt(brake * brake * dt * dt + 2 * brake * d) - brake * dt;
}

/** 以速度 v 再走一步、然后全力制动到停的总距离 */
function dReq(v: number, brake: number, dt: number): number {
  return v * dt + (v * v) / (2 * brake);
}

/** 48 §4.2：检测前瞻 = max(70, v²/(2·240) + v·0.25 + 24) */
function lookAhead(v: number): number {
  return Math.max(LOOK_MIN, (v * v) / (2 * BRAKE) + v * 0.25 + BUS_VEHICLE.margin);
}

/**
 * 路径在弧长 arc 处的限速：直道 vMax / 弯道 vCurve / 车库 vDepot 由路径自己给出，
 * 这里再叠加状态机的车库限速（yard：0 = 环线，1 = 出库 / 回库路，2 = 车位通道）和进站限速（s1 是停车点）。
 */
function capOf(path: BusPath, arc: number, yard: number, s1: number): number {
  const w = path.closed ? mod(arc, path.length) : Math.min(Math.max(arc, 0), path.length);
  let c = Math.min(V_MAX, path.limitAt(w));
  if (yard === 2 || (yard === 1 && (w < DEPOT_LEAD || w > path.length - DEPOT_LEAD))) c = Math.min(c, V_DEPOT);
  if (s1 - arc <= APPROACH_ZONE) c = Math.min(c, V_DEPOT);
  return c;
}

// 积分用的临时缓冲（单线程、不可重入，模块级复用）
let profS = new Float64Array(0);
let profV = new Float64Array(0);

/** 无阻碍从 s0 走到 s1 的用时（毫秒）：逐采样点按限速、加速度、制动积分（起速 v0，末端限速 vEnd） */
function travelMs(path: BusPath, s0: number, v0: number, s1: number, vEnd: number, yard: number, approach: boolean): number {
  if (s1 <= s0) return 0;
  const cum = path.cum;
  const n = cum.length - 1;
  const closed = path.closed;
  if (profS.length < n + 2) {
    profS = new Float64Array(n + 2);
    profV = new Float64Array(n + 2);
  }
  const end = approach ? s1 : Infinity;
  let i = locate(path, closed ? mod(s0, path.length) : s0);
  let base = closed ? s0 - mod(s0, path.length) : 0;
  let m = 0;
  let arc = s0;
  profS[0] = s0;
  profV[0] = Math.min(v0, capOf(path, s0, yard, end));
  for (;;) {
    const next = cum[i + 1] + base;
    const at = next >= s1 ? s1 : next;
    profS[m + 1] = at;
    profV[m + 1] = Math.min(capOf(path, at, yard, end), Math.sqrt(profV[m] * profV[m] + 2 * ACCEL * (at - arc)));
    m++;
    arc = at;
    if (next >= s1) break;
    if (++i >= n) {
      if (!closed) break;
      i = 0;
      base += path.length;
    }
  }
  profV[m] = Math.min(profV[m], vEnd);
  for (let k = m - 1; k >= 0; k--) {
    const c = Math.sqrt(profV[k + 1] * profV[k + 1] + 2 * BRAKE * (profS[k + 1] - profS[k]));
    if (c < profV[k]) profV[k] = c;
  }
  let t = 0;
  for (let k = 0; k < m; k++) {
    const ds = profS[k + 1] - profS[k];
    if (ds > 0) t += (2 * ds) / (profV[k] + profV[k + 1]);
  }
  return t * 1000;
}

class Sim implements BusSimHandle {
  readonly vehicles: readonly BusVehicleState[];
  private landingGuard: BusLandingGuard | null = null;

  setLandingGuard(guard: BusLandingGuard | null): void {
    this.landingGuard = guard;
  }

  private readonly net: BusNetwork;
  private readonly buses: Bus[] = [];
  private readonly zones: ZoneState[];
  private readonly spansByPath = new WeakMap<BusPath, ZoneSpan[][]>();
  private readonly times: Partial<Record<BusRouteId, RouteTimes>> = {};
  /** 每条线上有几辆车 */
  private readonly fleetCount: Partial<Record<BusRouteId, number>> = {};
  /** 同一条线路最近一次从首站发车的模拟时间（reset 时由时刻表基线折算成负数） */
  private readonly lastDep: Record<BusRouteId, number> = { bus_1: -Infinity, bus_2: -Infinity };
  private readonly headwayOverride: number | undefined;
  private readonly handoverTimeoutMs: number;
  private nowMs = 0;
  private subSecondMs = 0;
  /** 内部单调的模拟时间（毫秒），reset 时归零 */
  private simT = 0;
  private minute = 0;
  private nextMinuteCheck = 0;
  private serviceOpen = false;
  private actors: readonly BusSimActor[] = [];
  private out: BusSimEvent[] = [];
  /** step() 进行中：事件直接进本帧的返回数组，否则先进 queued */
  private inStep = false;
  /** command() 里产生的事件，下一帧 step() 一并返回 */
  private readonly queued: BusSimEvent[] = [];

  constructor(opts: BusSimOptions) {
    const net = opts.network ?? compileBusNetwork();
    this.net = net;
    this.handoverTimeoutMs = opts.handoverTimeoutMs ?? 120_000;
    this.headwayOverride = opts.headwayMs;
    this.zones = [
      ...net.zones.map((def) => ({ def, gate: false, owner: -1, insideSince: -1, path: null, passArc: 0 })),
      { def: net.gateZone, gate: true, owner: -1, insideSince: -1, path: null, passArc: 0 },
    ];
    const states: BusVehicleState[] = [];
    for (const seed of BUS_FLEET_SEEDS) {
      const route = net.routes[seed.route];
      if (!route) continue;
      const index = this.buses.length;
      const slotOut = net.depot.slotOut(seed.depotSlot);
      const slotIn = net.depot.slotIn(seed.depotSlot);
      const st: BusVehicleState = {
        id: seed.id,
        routeId: seed.route,
        color: seed.color,
        phase: 'parked',
        s: 0,
        speed: 0,
        x: 0,
        y: 0,
        heading: 0,
        doorOpen: false,
        braking: false,
        atStop: null,
        nextStop: null,
        dwellLeftMs: 0,
        riders: [],
        driver: 'npc',
        handover: false,
      };
      this.buses.push({
        index,
        seed,
        route,
        st,
        slotOut,
        slotIn,
        slotOutMs: travelMs(slotOut, 0, 0, slotOut.length, 0, 2, true),
        depotOutMs: travelMs(route.depotOut, 0, 0, route.depotOut.length, 0, 1, true),
        firstDepMs: 0,
        riders: [],
        path: null,
        kind: 'none',
        spans: null,
        sa: 0,
        v: 0,
        nextIdx: 0,
        stopIdx: -1,
        target: Infinity,
        stopThere: false,
        cut: Infinity,
        servedMask: 0,
        stopReq: false,
        stopMissed: false,
        departReq: false,
        held: false,
        dwellT: 0,
        autoAlighted: false,
        clearT: Infinity,
        conflict: null,
        resumePending: false,
        blockKind: null,
        blockZone: -1,
        dSafe: Infinity,
        actorGap: Infinity,
        actorNear: false,
        busGap: Infinity,
        exitPending: false,
        handoverT: 0,
      });
      states.push(st);
      this.fleetCount[seed.route] = (this.fleetCount[seed.route] ?? 0) + 1;
    }
    this.vehicles = states;
    // 同线各车的头班「首站发车」按发车时刻排队，彼此至少隔一个发车间隔（两辆车不会一起从首站发车）
    for (const id of Object.keys(net.routes) as BusRouteId[]) {
      const route = net.routes[id];
      if (!route) continue;
      const list = this.buses.filter((b) => b.route === route).sort((p, q) => p.seed.departMinute - q.seed.departMinute);
      const cadence = this.timesOf(route).headwayMs;
      let prev = -Infinity;
      for (const b of list) {
        const start = b.seed.departMinute * 60000;
        const dep = Math.max(start + b.slotOutMs + b.depotOutMs + BUS_VEHICLE.dwellMinMs, prev + cadence);
        b.firstDepMs = dep - start;
        prev = dep;
      }
    }
    this.reset(opts.nowMs ?? Date.now());
  }

  /** 一条线路的时刻表：站间无阻碍用时、圈时、发车间隔、每辆车的周期 */
  private timesOf(route: CompiledBusRoute): RouteTimes {
    let t = this.times[route.id];
    if (!t) {
      const stops = route.stops;
      const n = stops.length;
      const length = route.loop.length;
      const inter: number[] = [];
      let run = 0;
      for (let k = 0; k < n; k++) {
        const a = stops[k].s;
        const b = stops[(k + 1) % n].s;
        const ms = travelMs(route.loop, a, 0, a + ((b - a + length) % length || length), 0, 0, true);
        inter.push(ms);
        run += ms;
      }
      run += n * BUS_VEHICLE.dwellMinMs;
      // 发车间隔 = max(最小间隔, 实测圈时的一半)：线上的车轮流从首站发车，每辆车一圈至少回来一次
      const headwayMs = this.headwayOverride ?? Math.max(BUS_MIN_HEADWAY_MS, Math.max(run, route.loopTravelMs) / 2);
      t = { inter, runMs: run, headwayMs, cycleMs: Math.max(headwayMs * Math.max(1, this.fleetCount[route.id] ?? 1), run) };
      this.times[route.id] = t;
    }
    return t;
  }

  private emit(e: BusSimEvent): void {
    (this.inStep ? this.out : this.queued).push(e);
  }

  private find(busId: BusId): Bus | undefined {
    return this.buses.find((b) => b.st.id === busId);
  }

  private elapsedSinceDeparture(b: Bus): number {
    return (this.minute - b.seed.departMinute) * 60000 + this.subSecondMs;
  }

  /** 重算当地分钟数与营运时段；每分钟最多查一次 Intl */
  private refreshClock(): void {
    const ld = localDateTime(this.nowMs);
    this.minute = ld.minuteOfDay;
    this.subSecondMs = ((this.nowMs % 1000) + 1000) % 1000;
    this.nextMinuteCheck = this.nowMs - this.subSecondMs + (60 - ld.second) * 1000 + 50;
    const open = this.minute >= BUS_SERVICE.openMinute && this.minute < BUS_SERVICE.closeMinute;
    if (open !== this.serviceOpen) {
      this.serviceOpen = open;
      if (!open) this.onServiceClose();
    }
  }

  private onServiceClose(): void {
    for (const b of this.buses) {
      if (b.kind === 'loop' || b.kind === 'out') b.exitPending = true;
    }
  }

  /** 按绝对时间重算时刻表基线：发车前 / 打烊后在车位上，否则在环线（或出库路上）的无阻碍时刻表位置 */
  reset(nowMs: number): void {
    this.nowMs = nowMs;
    this.simT = 0;
    this.out = [];
    this.queued.length = 0;
    this.actors = [];
    this.refreshClock();
    for (const z of this.zones) {
      z.owner = -1;
      z.insideSince = -1;
    }
    this.lastDep.bus_1 = -Infinity;
    this.lastDep.bus_2 = -Infinity;
    for (const b of this.buses) this.resetBus(b);
    this.separateOverlaps();
    // 头班记录：每条线最近一次「首站发车」距今多久（同线两辆车按时刻表错开，live 时据此守住发车间隔）
    for (const b of this.buses) {
      if (b.st.phase === 'parked') continue;
      const times = this.timesOf(b.route);
      const e = this.elapsedSinceDeparture(b);
      if (e < b.firstDepMs) continue;
      const ago = e - (b.firstDepMs + Math.floor((e - b.firstDepMs) / times.cycleMs) * times.cycleMs);
      if (-ago > this.lastDep[b.st.routeId]) this.lastDep[b.st.routeId] = -ago;
    }
  }

  /**
   * 时刻表不考虑排队：两辆车可能被算到同一个位置（同线两辆都在首站等发车、两条线同时停在共用站）。
   * 车身叠在一起时，按时刻表先发车的留在原位，后发车的沿自己的路径退到前车车身后面，之后再照常进站。
   */
  private separateOverlaps(): void {
    for (let pass = 0; pass < 6; pass++) {
      let moved = false;
      for (let i = 0; i < this.buses.length; i++) {
        for (let j = i + 1; j < this.buses.length; j++) {
          let p = this.buses[i];
          let q = this.buses[j];
          if (!bodyTouches(p.st, q.st)) continue;
          if (this.departLead(p) < this.departLead(q)) {
            p = q;
            q = this.buses[i];
          }
          const pq = this.envelopeAhead(p, q);
          const qp = this.envelopeAhead(q, p);
          if (pq >= 0) this.placeBehind(p, pq);
          else if (qp >= 0) this.placeBehind(q, qp);
          else this.placeBehind(p, p.sa + HALF_LEN - BUS_VEHICLE.length - HOLD);
          moved = true;
        }
      }
      if (!moved) return;
    }
  }

  /** 时刻表上离它下一次「首站发车」还有多久：叠在一起时数字小的（先发车）留在原位 */
  private departLead(b: Bus): number {
    const times = this.timesOf(b.route);
    const r = Math.max(0, this.elapsedSinceDeparture(b) - b.firstDepMs);
    return times.cycleMs - (r - Math.floor(r / times.cycleMs) * times.cycleMs);
  }

  /** q 的车身在 p 的路径上开始挡路的位置（p 的车头最多到这里）；不在 p 前方的路径上则返回 -1 */
  private envelopeAhead(p: Bus, q: Bus): number {
    const path = p.path;
    if (!path || !q.path) return -1;
    const front = p.sa + HALF_LEN;
    return scanBody(path, front - 540, front + 2 * BUS_VEHICLE.length, q.st, HOLD_BUS);
  }

  /** 把 b 退到 along 处（前车车身后面）；原本停在站上的车改成排队等着进站 */
  private placeBehind(b: Bus, along: number): void {
    const st = b.st;
    if (b.stopIdx >= 0) {
      b.nextIdx = b.stopIdx;
      b.stopIdx = -1;
      st.atStop = null;
      st.doorOpen = false;
      st.dwellLeftMs = 0;
      st.phase = 'cruise';
      b.v = 0;
    }
    const path = b.path!;
    b.sa = along - HALF_LEN - 1;
    if (path.closed) while (b.sa < 0) b.sa += path.length;
    else b.sa = Math.max(0, b.sa);
    if (b.target !== Infinity && b.target < b.sa) b.target += path.closed ? path.length : 0;
    this.updatePose(b);
  }

  private resetBus(b: Bus): void {
    const st = b.st;
    st.riders.length = 0;
    st.driver = 'npc';
    st.handover = false;
    b.riders.length = 0;
    b.path = null;
    b.kind = 'none';
    b.spans = null;
    b.sa = 0;
    b.v = 0;
    b.nextIdx = 0;
    b.stopIdx = -1;
    b.target = Infinity;
    b.stopThere = false;
    b.cut = Infinity;
    b.servedMask = 0;
    b.stopReq = false;
    b.stopMissed = false;
    b.departReq = false;
    b.held = false;
    b.dwellT = 0;
    b.autoAlighted = false;
    b.clearT = Infinity;
    b.conflict = null;
    b.resumePending = false;
    b.blockKind = null;
    b.blockZone = -1;
    b.dSafe = Infinity;
    b.actorGap = Infinity;
    b.actorNear = false;
    b.blockedSwing = undefined;
    b.busGap = Infinity;
    b.exitPending = false;
    b.handoverT = 0;
    this.slotPose(b);
    if (this.minute < b.seed.departMinute || this.minute >= BUS_SERVICE.closeMinute) {
      st.phase = 'parked';
      return;
    }
    const route = b.route;
    const e = this.elapsedSinceDeparture(b);
    st.nextStop = route.stops[0].stopId;
    if (e < b.slotOutMs + b.depotOutMs) {
      // 还在从车库去首站的路上
      const onSlot = e < b.slotOutMs;
      const path = onSlot ? b.slotOut : route.depotOut;
      const at = onSlot ? (path.length * e) / b.slotOutMs : (path.length * (e - b.slotOutMs)) / b.depotOutMs;
      this.setPath(b, path, onSlot ? 'slotOut' : 'out', at);
      b.target = onSlot ? Infinity : path.length;
      b.cut = onSlot ? path.length : Infinity;
      b.v = V_DEPOT * 0.8;
      st.phase = 'cruise';
      this.updatePose(b);
      return;
    }
    this.baselineLoop(b, Math.max(0, e - b.firstDepMs));
  }

  /** 时刻表位置：r = 第一次从首站发车后经过的毫秒数（无阻碍：每站停 dwellMinMs，首站再等到这辆车的下一个班次） */
  private baselineLoop(b: Bus, r: number): void {
    const st = b.st;
    const route = b.route;
    const times = this.timesOf(route);
    const stops = route.stops;
    const n = stops.length;
    const length = route.loop.length;
    const dwell = BUS_VEHICLE.dwellMinMs;
    const lap = Math.floor(r / times.cycleMs);
    const rp = r - lap * times.cycleMs;
    const wait = times.cycleMs - times.runMs;
    const origin = lap * length;
    this.setPath(b, route.loop, 'loop', origin);
    b.cut = Infinity;
    b.stopThere = true;
    if (rp < dwell + wait) {
      // 首站：先开门停留 dwell，再关门等发车间隔
      b.nextIdx = 0;
      b.stopIdx = 0;
      b.target = origin;
      b.servedMask = 0;
      b.dwellT = Math.min(rp, dwell);
      st.atStop = stops[0].stopId;
      if (rp < dwell) {
        st.phase = 'boarding';
        st.doorOpen = true;
        st.dwellLeftMs = dwell - rp;
      } else st.phase = 'depart';
      this.updatePose(b);
      return;
    }
    // rho = 从首站发车起算的时间；prev = 最近发车的站，next = 下一个站
    const rho = rp - dwell - wait;
    let dep = 0;
    let prev = 0;
    for (let j = 0; j < n; j++) {
      prev = j;
      if (j === n - 1 || rho < dep + times.inter[j] + dwell) break;
      dep += times.inter[j] + dwell;
    }
    const next = (prev + 1) % n;
    const dist = (stops[next].s - stops[prev].s + length) % length || length;
    b.servedMask = prev === n - 1 ? 0 : (1 << (prev + 1)) - 1;
    b.nextIdx = next;
    b.stopIdx = -1;
    if (rho >= dep + times.inter[prev]) {
      // 正在 next 站停站
      b.sa = origin + stops[next].s;
      b.target = b.sa;
      b.stopIdx = next;
      b.dwellT = rho - dep - times.inter[prev];
      st.atStop = stops[next].stopId;
      st.nextStop = stops[next].stopId;
      st.phase = 'boarding';
      st.doorOpen = true;
      st.dwellLeftMs = dwell - b.dwellT;
    } else {
      const since = (dist * (rho - dep)) / times.inter[prev];
      const left = dist - since;
      b.sa = origin + stops[prev].s + since;
      b.target = b.sa + left;
      b.v = Math.min(V_MAX, Math.sqrt(2 * ACCEL * since), Math.sqrt(2 * BRAKE * left), left < APPROACH_ZONE ? V_DEPOT : V_MAX);
      st.phase = left <= dReq(b.v, BRAKE, DT_MAX_S) + APPROACH_ZONE ? 'approach' : 'cruise';
    }
    this.updatePose(b);
  }

  /** 车停在车位上的姿态：位置取回库路径的终点（倒进车位后实际停的地方），朝向取车位朝向 */
  private slotPose(b: Bus): void {
    const slot = this.net.depot.slots[b.seed.depotSlot];
    const end = this.net.depot.slotIn(b.seed.depotSlot);
    const p = end.pointAt(end.length);
    const st = b.st;
    st.x = p.x;
    st.y = p.y;
    st.heading = slot.heading;
    st.s = 0;
    st.speed = 0;
    st.doorOpen = false;
    st.braking = false;
    st.atStop = null;
    st.nextStop = null;
    st.dwellLeftMs = 0;
  }

  private setPath(b: Bus, path: BusPath, kind: PathKind, sa: number): void {
    let spans = this.spansByPath.get(path);
    if (!spans) {
      spans = zoneSpans(path, this.zones);
      this.spansByPath.set(path, spans);
    }
    b.path = path;
    b.kind = kind;
    b.sa = sa;
    b.spans = spans;
    this.updatePose(b);
  }

  private updatePose(b: Bus): void {
    const path = b.path;
    if (!path) return;
    const st = b.st;
    const s = path.closed ? mod(b.sa, path.length) : Math.min(Math.max(b.sa, 0), path.length);
    const p = path.pointAt(s);
    st.x = p.x;
    st.y = p.y;
    // 倒车入库：朝向与前进方向相反
    st.heading = b.kind === 'slotIn' ? moveHeading(path, s) + Math.PI : p.heading;
    st.s = s;
    st.speed = b.v;
  }

  setNow(nowMs: number): void {
    // 每帧的小步推进只记时间（每分钟查一次表）；时钟跳变（切后台回来、改系统时间）立刻重算
    if (Math.abs(nowMs - this.nowMs) > 1500 || nowMs >= this.nextMinuteCheck) {
      this.nowMs = nowMs;
      this.refreshClock();
    } else this.nowMs = nowMs;
  }

  step(dtMs: number, actors: readonly BusSimActor[]): BusSimEvent[] {
    this.actors = actors;
    this.inStep = true;
    if (this.out.length) this.out = [];
    for (const e of this.queued) this.out.push(e);
    this.queued.length = 0;
    if (dtMs > 0) {
      // 单次超过 250 毫秒只按 250 毫秒走；子步 ≤ 50 毫秒
      const dt = Math.min(dtMs, DT_CAP_MS);
      const n = Math.ceil(dt / BUS_VEHICLE.dtMaxMs);
      const h = dt / n;
      for (let k = 0; k < n; k++) this.subStep(h, actors);
    }
    this.inStep = false;
    return this.out;
  }

  private subStep(hMs: number, actors: readonly BusSimActor[]): void {
    this.nowMs += hMs;
    this.simT += hMs;
    if (this.nowMs >= this.nextMinuteCheck) this.refreshClock();
    for (const b of this.buses) this.tick(b, hMs, actors);
    this.updateZones();
  }

  private tick(b: Bus, hMs: number, actors: readonly BusSimActor[]): void {
    switch (b.st.phase) {
      case 'parked':
        if (this.serviceOpen && this.minute >= b.seed.departMinute) b.st.phase = 'ready';
        return;
      case 'ready':
        this.tickReady(b, hMs);
        return;
      case 'boarding':
        this.tickBoarding(b, hMs);
        return;
      case 'depart':
        this.tickDepart(b, hMs, actors);
        return;
      default:
        this.drive(b, hMs, actors);
    }
  }

  /** 车位里待发：NPC 到点就出库；交接中的车等玩家接手，超时恢复 NPC；玩家司机等 start */
  private tickReady(b: Bus, hMs: number): void {
    const st = b.st;
    b.clearT += hMs;
    if (st.driver === 'player') return;
    if (st.handover) {
      b.handoverT += hMs;
      if (b.handoverT < this.handoverTimeoutMs) return;
      // 没人接手：恢复 NPC 营运（不再回库）
      st.handover = false;
      b.exitPending = false;
    }
    if (!this.serviceOpen) {
      st.phase = 'parked';
      return;
    }
    if (this.claimGate(b)) this.startOut(b);
  }

  /** 出库前先拿到车库锁：车位通道 + 出入库道同一时间只允许一辆车在走 */
  private claimGate(b: Bus): boolean {
    const g = this.zones[this.zones.length - 1];
    if (g.owner >= 0 && g.owner !== b.index) return false;
    g.owner = b.index;
    g.insideSince = -1;
    // 预约到车位通道尽头（车道口）：整段通道 + 出入库道归它
    g.path = b.slotOut;
    g.passArc = b.slotOut.length;
    return true;
  }

  private startOut(b: Bus): void {
    const st = b.st;
    this.setPath(b, b.slotOut, 'slotOut', 0);
    b.v = 0;
    b.target = Infinity;
    b.stopThere = false;
    b.cut = b.slotOut.length;
    b.nextIdx = 0;
    b.stopIdx = -1;
    b.servedMask = 0;
    st.atStop = null;
    st.doorOpen = false;
    st.nextStop = b.route.stops[0].stopId;
    st.phase = 'cruise';
  }

  /** 停站开门：NPC 停 8 秒（有上下车事务时延长到最多 15 秒）后自动关门；玩家司机关门靠命令 */
  private tickBoarding(b: Bus, hMs: number): void {
    const st = b.st;
    b.dwellT += hMs;
    // 车门被按住（有人在付款 / 选目的站）：最多等到 dwellHoldMaxMs；没人上下车：停满最短停留就关门
    const limit = b.held ? BUS_VEHICLE.dwellHoldMaxMs : BUS_VEHICLE.dwellMinMs;
    st.dwellLeftMs = Math.max(0, limit - b.dwellT);
    if (b.riders.some(r => r.blocked?.stop === st.atStop && r.blocked.retryAt <= this.simT)) {
      this.autoAlight(b, 'retry');
    }
    if (st.driver === 'npc') {
      if (b.dwellT >= limit) this.closeDoors(b);
    } else if (!b.autoAlighted && b.dwellT >= BUS_VEHICLE.dwellMaxMs) {
      // 玩家一直不关门：到最长停留时让到站乘客自动安全下车，不卡死
      b.autoAlighted = true;
      this.autoAlight(b);
    }
  }

  /** 停站关门后：首站要守住同线发车间隔，前方净空才离站（玩家司机还要等它的离站命令） */
  private tickDepart(b: Bus, hMs: number, actors: readonly BusSimActor[]): void {
    const st = b.st;
    // 不管走不走，「前瞻走廊连续净空」的计时都要往前走，否则行人站过一次之后就永远不能起步
    this.scan(b, hMs, actors, false);
    if (st.driver !== 'npc' && !b.departReq) return;
    if (this.headwayWait(b) > 0) return;
    if (!(b.actorGap > LOOK_MIN && b.clearT >= BUS_VEHICLE.clearMs && (b.blockKind === null || b.dSafe > 0))) return;
    this.departStop(b);
  }

  private headwayOf(route: CompiledBusRoute): number {
    return this.headwayOverride ?? this.timesOf(route).headwayMs;
  }

  /**
   * 首站离站前还要等班次多久。车上已经有乘客就不等：不能让人坐在停在站上的车里，眼睁睁等下一班的车隔
   * （48 号浏览器实测：在首站上车后车在站上停了三分钟）。
   */
  private headwayWait(b: Bus): number {
    if (b.stopIdx !== 0 || b.riders.length > 0) return 0;
    return Math.max(0, this.headwayOf(b.route) - (this.simT - this.lastDep[b.st.routeId]));
  }

  /** 前方净空：前瞻走廊里没有行人 / 宠物 / 居民（且已连续净空 clearMs），前车和别人的冲突区也不挡着 */
  private wayClear(b: Bus, hMs: number, actors: readonly BusSimActor[]): boolean {
    this.scan(b, hMs, actors, false);
    return b.actorGap > LOOK_MIN && b.clearT >= BUS_VEHICLE.clearMs && (b.blockKind === null || b.dSafe > 0);
  }

  private departStop(b: Bus): void {
    const st = b.st;
    const route = b.route;
    const idx = b.stopIdx;
    const stopId = route.stops[idx].stopId;
    this.emit({ type: 'depart', busId: st.id, stopId });
    if (idx === 0) this.lastDep[st.routeId] = this.simT;
    b.servedMask |= 1 << idx;
    if (b.servedMask === (1 << route.stops.length) - 1) {
      this.emit({ type: 'loop_complete', busId: st.id, driver: st.driver });
      b.servedMask = 0;
    }
    st.atStop = null;
    b.departReq = false;
    b.held = false;
    b.dwellT = 0;
    st.dwellLeftMs = 0;
    b.nextIdx = (idx + 1) % route.stops.length;
    if (b.kind === 'loop' && b.exitPending && b.riders.length === 0 && mod(route.depotInFromS - mod(b.sa, route.loop.length), route.loop.length) < 1e-6) {
      // 回库点就在这一站：直接进库
      this.enterReturn(b, 0);
      return;
    }
    this.setNextTarget(b);
    st.phase = 'cruise';
  }

  /** 设定去下一站的目标：正常要停；回库途中没人下车的站只记里程、直接通过 */
  private setNextTarget(b: Bus): void {
    const route = b.route;
    const i = b.nextIdx;
    const stopId = route.stops[i].stopId;
    b.target = b.sa + mod(route.stops[i].s - mod(b.sa, route.loop.length), route.loop.length);
    b.stopThere = b.st.driver === 'player' || !b.exitPending || this.anyAlight(b, i);
    b.st.nextStop = stopId;
  }

  private openDoors(b: Bus): void {
    const st = b.st;
    st.doorOpen = true;
    st.phase = 'boarding';
    b.dwellT = 0;
    b.autoAlighted = false;
    st.dwellLeftMs = BUS_VEHICLE.dwellMinMs;
    // 先腾出已约定开门即下车的座位，再让站台响应开门；其余乘客仍保留完整停站时间。
    this.autoAlight(b, 'open');
    this.emit({ type: 'doors_open', busId: st.id, stopId: st.atStop! });
  }

  private closeDoors(b: Bus): void {
    const st = b.st;
    this.autoAlight(b);
    st.doorOpen = false;
    st.phase = 'depart';
    st.dwellLeftMs = 0;
    b.held = false;
    this.emit({ type: 'doors_close', busId: st.id, stopId: st.atStop! });
  }

  /** 目的站到了（或回库途中的安全末站）还没下车的乘客自动下车 */
  private autoAlight(b: Bus, when: 'open' | 'retry' | 'close' = 'close', only?: Rider): void {
    const at = b.st.atStop;
    if (!at) return;
    for (let i = b.riders.length - 1; i >= 0; i--) {
      const r = b.riders[i];
      if (only && only !== r) continue;
      if (r.dest !== at && !(b.exitPending && (r.dest === null || r.missed))) continue;
      const blocked = r.blocked?.stop === at ? r.blocked : undefined;
      if (when === 'retry' && (!blocked || blocked.retryAt > this.simT)) continue;
      const commit = when === 'close' || r.exit === 'open' || b.autoAlighted;
      // No extension of dwell. The last check also admits the bounded pavement ring.
      if (this.landingGuard && !this.landingGuard(b.st, r.id, commit, !!blocked || when === 'close')) {
        if (when === 'close') r.missed = true;
        const delay = nextTransitRetry(blocked?.delay);
        r.blocked = { stop: at, delay, retryAt: this.simT + delay };
        continue;
      }
      r.blocked = undefined;
      if (!commit) continue;
      b.riders.splice(i, 1);
      b.st.riders.splice(i, 1);
      this.emit({ type: 'auto_alight', busId: b.st.id, stopId: at, riderId: r.id });
    }
  }

  /** 本路径在弧长 s 的限速（路径限速 + 车库 / 进站限速） */
  private capAt(b: Bus, s: number): number {
    const yard = b.kind === 'slotOut' || b.kind === 'slotIn' ? 2 : b.kind === 'out' || b.kind === 'in' ? 1 : 0;
    return capOf(b.path!, s, yard, b.stopThere ? b.target : Infinity);
  }

  /**
   * 沿路的前瞻走廊负责提前制动；急弯上长车外摆，前后角并不沿着路中线走。
   * 用本子步的真实落点做最后一次整车净距核对。只在近旁有人时构造车身，多人共用，
   * 已经贴到车边的行人允许车辆远离，不能把双方一起锁住。
   */
  private swingBlocker(b: Bus, move: number, actors: readonly BusSimActor[]): BusSimActor | undefined {
    const st = b.st;
    let before = b.blockedSwing?.before;
    let after = b.blockedSwing?.after;
    for (const actor of actors) {
      const dx = actor.x - st.x, dy = actor.y - st.y;
      if (dx * dx + dy * dy > SWING_REACH2) continue;
      after ??= busBodyAt(b.path!.pointAt(b.sa + move));
      const next = circleVsShape(actor, BUS_VEHICLE.margin, after);
      if (!next.overlapping) continue;
      before ??= busBodyAt(st);
      if (next.depth > circleVsShape(actor, BUS_VEHICLE.margin, before).depth + 1e-7) {
        // 车停住后仍用同一次外摆检查净空；否则会每隔 clearMs 反复试探、产生虚假的恢复事件。
        b.blockedSwing ??= { before, after };
        return actor;
      }
    }
  }

  /** 行驶中的一步：限速 → 停车点 → 安全扫描 → 速度 / 位移 → 换段 / 回库切出 → 相位和事件 */
  private drive(b: Bus, hMs: number, actors: readonly BusSimActor[]): void {
    const st = b.st;
    const path = b.path!;
    const dt = hMs / 1000;
    const v0 = b.v;
    // 1. 限速：本点，以及制动距离内更低的限速（弯道 / 车库口）
    let vT = this.capAt(b, b.sa);
    const ahead = (v0 * v0) / (2 * BRAKE) + 30;
    for (let d = 30; d <= ahead; d += 30) {
      const lim = this.capAt(b, b.sa + d);
      if (lim < vT) {
        const c = Math.sqrt(lim * lim + 2 * BRAKE * d);
        if (c < vT) vT = c;
      }
    }
    // 2. 停车点
    let dStop = Infinity;
    if (b.target !== Infinity) {
      // 回库途中没人下车的站只记里程、直接通过：到点就跳到下一站。
      // 它不是停车点，不能拿它的里程去限制车速——否则车会在它前面一次次「制动距离不足」停住，永远过不去。
      while (!b.stopThere && b.target - b.sa <= 0) {
        b.nextIdx = (b.nextIdx + 1) % b.route.stops.length;
        this.setNextTarget(b);
      }
      if (b.stopThere) {
        dStop = b.target - b.sa;
        // 玩家没按「到站停车」：进了制动区就由系统柔和减速对准站位，只发提示、不算失败
        if (st.driver === 'player' && !b.stopReq && !b.stopMissed && dStop <= dReq(v0, SOFT_BRAKE, dt) + BUS_VEHICLE.margin) {
          b.stopMissed = true;
          this.emit({ type: 'stop_missed', busId: st.id, stopId: st.nextStop! });
        }
        const c = vAllow(dStop, b.stopMissed ? SOFT_BRAKE : BRAKE, dt);
        if (c < vT) vT = c;
        const near = Math.sqrt(V_DEPOT * V_DEPOT + 2 * BRAKE * Math.max(0, dStop - APPROACH_ZONE));
        if (near < vT) vT = near;
      }
    }
    // 回库切出点：离开环线时的车速要接得上回库路起点的限速（车库口 vDepot），不能满速拐进回库路
    if (b.kind === 'loop' && b.exitPending && b.riders.length === 0) {
      const dExit = mod(b.route.depotInFromS - mod(b.sa, path.length), path.length);
      const entry = capOf(b.route.depotIn, 0, 1, Infinity);
      const c = Math.sqrt(entry * entry + 2 * BRAKE * Math.max(0, dExit - APPROACH_ZONE));
      if (c < vT) vT = c;
    }
    // 3. 安全：行人 / 前车 / 冲突区，取最近的一个停车点
    this.scan(b, hMs, actors, true);
    let dMin = dStop;
    if (b.dSafe < dMin) dMin = b.dSafe;
    const safe = vAllow(b.dSafe, BRAKE, dt);
    if (safe < vT) vT = safe;
    // 4. 被行人挡停过：走廊连续净空 clearMs 之后才起步
    if (v0 === 0 && b.clearT < BUS_VEHICLE.clearMs) vT = 0;
    let nv = vT >= v0 ? Math.min(vT, v0 + ACCEL * dt) : Math.max(vT, v0 - BRAKE * dt);
    if (nv < Math.min(0.5, ACCEL * dt * 0.5)) nv = 0;
    // 连全速制动都停不到停车点（行人突然进了制动距离以内）：立即停住、冻结在安全位置。
    // 平时沿制动曲线走时 v²/(2b) 比 d 严格小 v·dt，不会被浮点误差误判。
    if (nv > 0 && (nv * nv) / (2 * BRAKE) > dMin) nv = 0;
    const move = nv * dt;
    const advance = nv === 0 && b.stopThere && dStop <= STOP_EPS ? dStop : move;
    const blocked = b.actorNear && (advance > 0 || b.blockedSwing) ? this.swingBlocker(b, advance, actors) : undefined;
    if (blocked) {
      b.v = 0;
      b.dSafe = 0;
      b.actorGap = 0;
      b.clearT = 0;
      b.blockKind = blocked.kind === 'player' ? 'pedestrian' : blocked.kind;
      this.afterMove(b, v0);
      return;
    }
    b.blockedSwing = undefined;
    if (nv === 0 && b.stopThere && dStop <= STOP_EPS) {
      b.sa = b.target;
      b.v = 0;
      this.arrive(b);
      return;
    }
    // 5. 回库：乘客都送到了，在回库点切出环线
    if (b.kind === 'loop' && b.exitPending && b.riders.length === 0 && move > 0) {
      const fwd = mod(b.route.depotInFromS - mod(b.sa, path.length), path.length);
      if (fwd <= move) {
        b.v = nv;
        this.enterReturn(b, move - fwd);
        this.afterMove(b, v0);
        return;
      }
    }
    b.sa += move;
    b.v = nv;
    if (b.sa >= b.cut) this.rollOver(b, b.sa - b.cut);
    this.afterMove(b, v0);
  }

  /** 走完一段路径接下一段：车位通道 → 出库路，回库路 → 车位通道；速度保持连续 */
  private rollOver(b: Bus, over: number): void {
    if (b.kind === 'slotOut') {
      this.setPath(b, b.route.depotOut, 'out', over);
      b.target = b.route.depotOut.length;
      b.stopThere = true;
      b.cut = Infinity;
    } else if (b.kind === 'in') {
      this.setPath(b, b.slotIn, 'slotIn', over);
      b.target = b.slotIn.length;
      b.stopThere = true;
      b.cut = Infinity;
    }
  }

  /** 位移之后的姿态、相位，以及 yield / resume 事件 */
  private afterMove(b: Bus, v0: number): void {
    const st = b.st;
    this.updatePose(b);
    st.braking = b.v < v0 || (b.v === 0 && b.blockKind !== null);
    const yielding = b.blockKind !== null && b.dSafe <= b.target - b.sa;
    if (b.kind === 'in' || b.kind === 'slotIn') st.phase = 'returning';
    else if (yielding) st.phase = b.v > 0 ? 'slow' : 'stopped';
    else if (b.stopThere && b.target - b.sa <= dReq(b.v, BRAKE, DT_MAX_S) + APPROACH_ZONE) st.phase = 'approach';
    else st.phase = 'cruise';
    const kind: BlockKind | null = yielding ? b.blockKind : null;
    // 连续让行只发一次 yield（原因取开始让行时的那个），结束才发 resume
    if (kind !== null && b.conflict === null) {
      this.emit({ type: 'yield', busId: st.id, reason: kind });
      b.resumePending = false;
    } else if (kind === null && b.conflict !== null) {
      if (b.clearT >= BUS_VEHICLE.clearMs || b.v > 0) this.emit({ type: 'resume', busId: st.id });
      else b.resumePending = true;
    } else if (b.resumePending && b.clearT >= BUS_VEHICLE.clearMs) {
      b.resumePending = false;
      this.emit({ type: 'resume', busId: st.id });
    }
    b.conflict = kind;
  }

  /**
   * 安全扫描：行人 / 宠物 / 居民、别的车身、冲突区 → 车头还能走多远（b.dSafe）及最近行人的距离。
   * claim=false 时只判断、不预约空闲冲突区（停站离站前的净空检查用）。
   */
  private scan(b: Bus, hMs: number, actors: readonly BusSimActor[], claim: boolean): void {
    const path = b.path!;
    const st = b.st;
    const closed = path.closed;
    const length = path.length;
    const look = lookAhead(b.v);
    const front = b.sa + HALF_LEN;
    const from = closed ? front - 2 * HALF_LEN : Math.max(front - 2 * HALF_LEN, 0);
    const to = front + look;
    let dSafe = Infinity;
    let kind: BlockKind | null = null;
    let zone = -1;
    let actorGap = Infinity;
    let busGap = Infinity;
    const reach = HALF_LEN + look + CORRIDOR;
    const reach2 = reach * reach;
    b.actorNear = false;
    for (const a of actors) {
      const dx = a.x - st.x;
      const dy = a.y - st.y;
      const dist2 = dx * dx + dy * dy;
      if (dist2 > reach2) continue;
      if (dist2 <= SWING_REACH2) b.actorNear = true;
      if (!scanActor(path, from, to, a.x, a.y, front)) continue;
      const gap = hit.along - front;
      if (gap < actorGap) actorGap = gap;
      const d = gap - HOLD;
      if (d < dSafe) {
        dSafe = d;
        kind = a.kind === 'player' ? 'pedestrian' : a.kind;
      }
    }
    const reachBus = reach + HALF_LEN;
    const reachBus2 = reachBus * reachBus;
    for (const o of this.buses) {
      if (o === b) continue;
      const os = o.st;
      const dx = os.x - st.x;
      const dy = os.y - st.y;
      if (dx * dx + dy * dy > reachBus2) continue;
      // 只有「车头前方」的前车才约束行驶；并排 / 紧跟在后面的车只有真的贴到自己的车身才冻结，
      // 否则紧跟的后车会让前车永远开不走。贴没贴用真实车身矩形比——弯道上车身后面的路径弧
      // 并不在车身底下，拿它当车身会把拐过弯的前车冻住。
      let gap: number;
      if (bodyTouches(st, os)) gap = -HALF_LEN - 1;
      else {
        const ahead = scanBody(path, front, to, os, HOLD_BUS);
        if (ahead < 0) continue;
        // along 已经是「路径离前车车身 HOLD_BUS 处」：车头到这里就停，不再另减 HOLD
        gap = ahead - front;
      }
      if (gap < busGap) busGap = gap;
      if (gap < dSafe) {
        dSafe = gap;
        kind = 'vehicle';
      }
    }
    const spans = b.spans;
    if (spans) {
      const sMod = closed ? mod(b.sa, length) : b.sa;
      const commit = Math.max(80, dReq(b.v, BRAKE, hMs / 1000) + COMMIT_LEAD);
      for (let z = 0; z < this.zones.length; z++) {
        const zs = spans[z];
        const state = this.zones[z];
        if (!zs || zs.length === 0 || state.owner === b.index) continue;
        let gap = Infinity;
        for (const sp of zs) {
          if (spanOverlap(sMod, sp.zin, sp.zout, closed, length)) {
            gap = -1;
            break;
          }
          const g = closed ? mod(sp.zin - sMod, length) - HALF_LEN : sp.zin - front;
          if (g >= 0 && g < gap) gap = g;
        }
        // 已经压在冲突区里的车不再被它拦（只能往前走完）；这段路径上没有它也不管
        if (gap < 0 || gap === Infinity) continue;
        if (state.owner >= 0) {
          const d = gap - HOLD;
          if (d < dSafe) {
            dSafe = d;
            kind = state.gate ? 'gate' : 'junction';
            zone = z;
          }
        } else if (claim && gap <= commit) {
          state.owner = b.index;
          state.insideSince = -1;
          this.armZone(state, b, z);
        }
      }
    }
    b.dSafe = dSafe;
    b.blockKind = kind;
    b.blockZone = zone;
    b.actorGap = actorGap;
    b.busGap = busGap;
    if (actorGap <= look) b.clearT = 0;
    else b.clearT += hMs;
  }

  /** 路口放锁 / 超时放行：每子步末尾结算 */
  private updateZones(): void {
    for (let z = 0; z < this.zones.length; z++) {
      const state = this.zones[z];
      if (state.owner < 0) continue;
      const owner = this.buses[state.owner];
      // 持有者换了车道（车位通道接上出库路、环线接上回库路）：按新车道重新算它还要走多远才放锁
      if (owner.path && state.path !== owner.path && !this.armZone(state, owner, z) && !this.zoneInside(owner, z)) {
        state.owner = -1;
        state.insideSince = -1;
        continue;
      }
      if (this.zoneDone(owner, z)) {
        state.owner = -1;
        state.insideSince = -1;
      } else if (!state.gate) {
        if (this.zoneInside(owner, z)) {
          if (state.insideSince < 0) state.insideSince = this.simT;
        } else state.insideSince = -1;
        // 路口被同一辆车连续占了超过 8 秒：按 busId 字典序放行等在停车线上的车。
        // 从「车身真的压在路口里」开始计时——持有着路口、却还停在停车线上的车不算占用。
        // 只有真的停在冲突区前、被这个冲突区拦着的车才算在等；排在别人后面或还在往前开的不算，
        // 否则放行一辆被前车挡住的车，它拿着路口却走不动，前车也走不了。
        if (state.insideSince >= 0 && this.simT - state.insideSince > ZONE_TIMEOUT_MS) {
          let best: Bus | null = null;
          for (const w of this.buses) {
            if (w.v !== 0 || w.blockKind !== 'junction' || w.blockZone !== z || w.dSafe > 1) continue;
            if (!best || w.st.id < best.st.id) best = w;
          }
          if (best) {
            state.owner = best.index;
            state.insideSince = -1;
            this.armZone(state, best, z);
          }
        }
      }
    }
  }

  /**
   * 记下持有者从现在起的这段预约：走到 passArc（车尾越过它要经过的那一段冲突区）才放锁。
   * 一条环线可能两次经过同一个路口，只管眼前这一段，不能把整圈都攥在手里。
   * 返回 false = 这条车道上前面已经没有这个冲突区了。
   */
  private armZone(state: ZoneState, o: Bus, z: number): boolean {
    const spans = o.spans?.[z];
    const path = o.path;
    if (!spans || !path) return false;
    const s = path.closed ? mod(o.sa, path.length) : o.sa;
    let best = Infinity;
    let end = 0;
    for (const sp of spans) {
      const dOut = path.closed ? mod(sp.zout - s, path.length) : sp.zout - s;
      // 车尾还没越过这一段的终点
      if (path.closed ? dOut >= path.length - HALF_LEN : dOut <= -HALF_LEN) continue;
      if (dOut + HALF_LEN < best) {
        best = dOut + HALF_LEN;
        end = sp.zout;
      }
    }
    if (best === Infinity) return false;
    state.path = path;
    state.passArc = o.sa + best;
    // 接缝处被切成两段的同一个冲突区：两段都过去了才算走完
    for (let e = end; ; e = end) {
      const next = spans.find((sp) => sp.zout !== e && Math.abs(path.closed ? mod(sp.zin - e, path.length) : sp.zin - e) < 1e-6);
      if (!next) break;
      state.passArc += next.zout - next.zin;
      end = next.zout;
    }
    return true;
  }

  /** 持有者是否已经走完它预约的那一段（可以放锁）；回库车要倒进车位才放开车库 */
  private zoneDone(o: Bus, z: number): boolean {
    const state = this.zones[z];
    if (o.kind === 'none') return true;
    if (state.gate && o.kind === 'slotIn') return false;
    if (state.path !== o.path) return !this.zoneInside(o, z);
    return o.sa >= state.passArc;
  }

  /** 这辆车的车身是否压在冲突区里 */
  private zoneInside(o: Bus, z: number): boolean {
    const spans = o.spans?.[z];
    const path = o.path;
    if (!spans || !path) return false;
    const s = path.closed ? mod(o.sa, path.length) : o.sa;
    for (const sp of spans) if (spanOverlap(s, sp.zin, sp.zout, path.closed, path.length)) return true;
    return false;
  }

  /** 到达停车点：出库路终点 → 环线首站；车位通道终点 → 归位；环线上 → 停站 */
  private arrive(b: Bus): void {
    if (b.conflict !== null) this.emit({ type: 'resume', busId: b.st.id });
    b.conflict = null;
    b.resumePending = false;
    b.blockKind = null;
    b.dSafe = Infinity;
    b.st.braking = false;
    this.updatePose(b);
    if (b.kind === 'out') {
      this.setPath(b, b.route.loop, 'loop', 0);
      b.cut = Infinity;
      this.arriveStop(b, 0);
      return;
    }
    if (b.kind === 'slotIn') {
      this.finishReturn(b);
      return;
    }
    this.arriveStop(b, b.nextIdx);
  }

  private arriveStop(b: Bus, idx: number): void {
    const st = b.st;
    const stopId = b.route.stops[idx].stopId;
    b.target = b.sa;
    b.stopIdx = idx;
    b.nextIdx = idx;
    b.dwellT = 0;
    b.stopReq = false;
    b.stopMissed = false;
    st.atStop = stopId;
    st.nextStop = stopId;
    this.emit({ type: 'arrive', busId: st.id, stopId });
    if (st.driver === 'player') {
      // 半自动：对准站位是自动的，开门由司机决定
      st.doorOpen = false;
      st.dwellLeftMs = 0;
      st.phase = 'depart';
      return;
    }
    this.openDoors(b);
  }

  /** 离开环线回库：沿回库路（returning）开到车库，再倒进自己的车位 */
  private enterReturn(b: Bus, over: number): void {
    const st = b.st;
    st.driver = 'npc';
    st.doorOpen = false;
    st.atStop = null;
    st.nextStop = null;
    st.dwellLeftMs = 0;
    st.phase = 'returning';
    b.exitPending = true;
    b.departReq = false;
    b.held = false;
    this.setPath(b, b.route.depotIn, 'in', over);
    b.target = Infinity;
    b.stopThere = false;
    b.cut = b.route.depotIn.length;
  }

  /** 倒进车位：归位（parked + park）；交接中的车在车位上以 ready 等玩家接手 */
  private finishReturn(b: Bus): void {
    const st = b.st;
    const slot = b.seed.depotSlot;
    this.releaseZones(b);
    b.path = null;
    b.kind = 'none';
    b.spans = null;
    b.sa = 0;
    b.v = 0;
    b.target = Infinity;
    b.cut = Infinity;
    this.slotPose(b);
    st.braking = false;
    if (st.handover) {
      st.phase = 'ready';
      b.handoverT = 0;
      this.emit({ type: 'handover_ready', busId: st.id, slot });
    } else {
      st.phase = 'parked';
      this.emit({ type: 'park', busId: st.id, slot });
    }
  }

  private releaseZones(b: Bus): void {
    for (const z of this.zones) if (z.owner === b.index) z.owner = -1;
  }

  /** 玩家司机的意图；所有命令都只表达意图，防碰撞守卫照常生效 */
  command(busId: BusId, cmd: BusDriverCommand): BusCommandResult {
    const b = this.find(busId);
    if (!b) return NO('unknown_bus');
    const st = b.st;
    if (st.driver !== 'player') return NO('not_driver');
    switch (cmd) {
      case 'start':
        if (st.phase === 'ready') {
          if (!this.serviceOpen) return NO('service_closed');
          if (!this.claimGate(b)) return NO('gate_busy');
          st.handover = false;
          b.exitPending = false;
          this.startOut(b);
          return OK;
        }
        if (st.phase !== 'depart' || st.atStop === null) return NO('not_ready');
        return this.tryDepart(b);
      case 'stop_at_station':
        if (b.kind !== 'loop' || st.atStop !== null) return NO('not_driving');
        if (b.stopMissed) return NO('too_late');
        b.stopReq = true;
        return OK;
      case 'open_door':
        if (st.doorOpen) return NO('doors_open');
        if (st.atStop === null || b.v !== 0) return NO('not_at_stop');
        this.openDoors(b);
        return OK;
      case 'close_door':
        if (!st.doorOpen) return NO('doors_closed');
        // 乘客还在上 / 下车：不能关门（NPC 到最长停留才强制关门）
        if (b.held) return NO('boarding');
        this.closeDoors(b);
        return OK;
      case 'depart':
        if (st.doorOpen) return NO('doors_open');
        if (st.phase !== 'depart' || st.atStop === null) return NO('not_at_stop');
        return this.tryDepart(b);
      default:
        return NO('unknown_command');
    }
  }

  /** 离站：门关着、没有上下车事务、前方净空；发车间隔没到先记下，到了自动离站 */
  private tryDepart(b: Bus): BusCommandResult {
    if (b.held) return NO('boarding');
    if (!this.wayClear(b, 0, this.actors)) return NO('blocked');
    b.departReq = true;
    return OK;
  }

  /** 玩家接管 / 交还给自动驾驶：只在车停稳（停站中、车库里 ready 或 parked）时生效 */
  setDriver(busId: BusId, driver: 'npc' | 'player'): BusCommandResult {
    const b = this.find(busId);
    if (!b) return NO('unknown_bus');
    const st = b.st;
    const atStop = st.phase === 'boarding' || (st.phase === 'depart' && st.atStop !== null);
    if (b.v !== 0 || !(atStop || st.phase === 'ready' || st.phase === 'parked')) return NO('moving');
    if (st.driver === driver) return OK;
    st.driver = driver;
    b.servedMask = 0;
    b.stopReq = false;
    b.stopMissed = false;
    b.departReq = false;
    if (driver === 'npc') st.handover = false;
    return OK;
  }

  board(busId: BusId, riderId: string): BusCommandResult {
    const b = this.find(busId);
    if (!b) return NO('unknown_bus');
    const st = b.st;
    if (!this.serviceOpen) return NO('service_closed');
    if (st.handover) return NO('handover');
    if (st.phase !== 'boarding' || !st.doorOpen || b.v !== 0) return NO('doors_closed');
    if (b.riders.some(r => r.blocked?.stop === st.atStop)) return NO('alighting');
    if (this.riderBus(riderId) !== null) return NO('already_aboard');
    if (b.riders.length >= BUS_VEHICLE.seats) return NO('full');
    b.riders.push({ id: riderId, dest: null });
    st.riders.push(riderId);
    return OK;
  }

  alight(busId: BusId, riderId: string): BusCommandResult {
    const b = this.find(busId);
    if (!b) return NO('unknown_bus');
    if (!b.st.doorOpen || b.v !== 0) return NO('doors_closed');
    const i = b.riders.findIndex((r) => r.id === riderId);
    if (i < 0) return NO('not_aboard');
    b.riders.splice(i, 1);
    b.st.riders.splice(i, 1);
    return OK;
  }

  canBoard(busId: BusId, stopId: BusStopId): BusCommandResult {
    const b = this.find(busId);
    if (!b) return NO('unknown_bus');
    const st = b.st;
    if (!this.serviceOpen) return NO('service_closed');
    if (st.handover) return NO('handover');
    if (st.phase !== 'boarding' || !st.doorOpen || b.v !== 0) return NO('doors_closed');
    if (st.atStop !== stopId) return NO('wrong_stop');
    if (b.riders.some(r => r.blocked?.stop === stopId)) return NO('alighting');
    if (b.riders.length >= BUS_VEHICLE.seats) return NO('full');
    return OK;
  }

  /** 设置目的站；这一站正开着门就直接下车 */
  setRiderDestination(busId: BusId, riderId: string, stopId: BusStopId, exit: 'open' | 'dwell' = 'dwell'): BusCommandResult {
    const b = this.find(busId);
    if (!b) return NO('unknown_bus');
    const i = b.riders.findIndex((r) => r.id === riderId);
    if (i < 0) return NO('not_aboard');
    if (!b.route.stopOrder.includes(stopId)) return NO('not_on_route');
    b.riders[i].dest = stopId;
    b.riders[i].exit = exit;
    b.riders[i].missed = false;
    b.riders[i].blocked = undefined;
    if (b.st.doorOpen && b.v === 0 && b.st.atStop === stopId) {
      this.autoAlight(b, 'close', b.riders[i]);
    }
    return OK;
  }

  holdDoor(busId: BusId, on: boolean): BusCommandResult {
    const b = this.find(busId);
    if (!b) return NO('unknown_bus');
    if (on && b.st.phase !== 'boarding' && b.st.phase !== 'approach') return NO('doors_closed');
    b.held = on;
    return OK;
  }

  /** 要求回库交接：不再接新乘客，送到目的地后回库，在车位上以 ready 等玩家 */
  requestDepotHandover(busId: BusId): BusCommandResult {
    const b = this.find(busId);
    if (!b) return NO('unknown_bus');
    const st = b.st;
    if (st.handover && st.phase !== 'parked') return OK;
    st.handover = true;
    if (st.phase === 'parked' || st.phase === 'ready') {
      st.phase = 'ready';
      b.handoverT = 0;
      this.emit({ type: 'handover_ready', busId: st.id, slot: b.seed.depotSlot });
    } else if (b.kind === 'loop' || b.kind === 'out') {
      b.exitPending = true;
    }
    return OK;
  }

  vehicle(busId: BusId): BusVehicleState | undefined {
    return this.find(busId)?.st;
  }

  isServiceOpen(): boolean {
    return this.serviceOpen;
  }

  riderBus(riderId: string): BusId | null {
    for (const b of this.buses) if (b.riders.some((r) => r.id === riderId)) return b.st.id;
    return null;
  }

  /** 这辆车在这一站会不会有人下车（回库途中：没设目的地的乘客在下一个实际停靠站下） */
  private anyAlight(b: Bus, i: number): boolean {
    const stopId = b.route.stops[i].stopId;
    return b.riders.some((r) => r.dest === stopId || r.dest === null || (b.exitPending && !!r.missed));
  }

  /** 下一站在环线上的里程（从 pos 向前找；不回绕坐标） */
  private arcAhead(b: Bus, pos: number, s: number): number {
    return pos + mod(s - mod(pos, b.route.loop.length), b.route.loop.length);
  }

  /** 按当前状态估算到某站的用时：无阻碍行驶 + 中间各站的停留；这辆车到不了则为 null */
  etaMs(busId: BusId, stopId: BusStopId): number | null {
    const b = this.find(busId);
    if (!b) return null;
    const idx = b.route.stopOrder.indexOf(stopId);
    if (idx < 0) return null;
    const st = b.st;
    if (st.phase === 'parked' || b.kind === 'in' || b.kind === 'slotIn') return null;
    const route = b.route;
    const times = this.timesOf(route);
    const dwell = BUS_VEHICLE.dwellMinMs;
    if (st.atStop === stopId) {
      // 正停在这一站：开着门（boarding）就是现在能上；门已关、在等班次（depart）的这辆车不会再开门，
      // 要等它发车、跑完一整圈回来——等车的人看到的到站时间必须是那一班，不能是「马上到」
      if (st.phase === 'boarding') return 0;
      const layover = st.phase === 'depart' && b.stopIdx === 0 ? this.headwayWait(b) : 0;
      return layover + times.runMs;
    }
    let t = 0;
    let pos = b.sa;
    let v = b.v;
    if (b.kind === 'none') t = b.slotOutMs + b.depotOutMs;
    else if (b.kind === 'slotOut') t = travelMs(b.slotOut, pos, v, b.slotOut.length, 0, 2, true) + b.depotOutMs;
    else if (b.kind === 'out') t = travelMs(route.depotOut, pos, v, route.depotOut.length, 0, 1, true);
    if (b.kind !== 'loop') {
      // 车库里 / 出库路上：先到首站，再一站一站往下数
      let sum = idx * dwell;
      for (let k = 0; k < idx; k++) sum += times.inter[k];
      return t + sum;
    }
    if (st.phase === 'depart' && b.stopIdx === 0) t += this.headwayWait(b);
    if (st.phase === 'boarding') t += Math.max(0, dwell - b.dwellT);
    let j = b.nextIdx;
    for (let count = 0; count <= route.stops.length; count++) {
      const arc = this.arcAhead(b, pos, route.stops[j].s);
      if (b.exitPending && this.arcAhead(b, pos, route.depotInFromS) < arc) return null;
      t += travelMs(route.loop, pos, v, arc, 0, 0, true);
      if (j === idx) return t;
      if (!(b.exitPending && !this.anyAlight(b, j))) t += dwell;
      pos = arc;
      v = 0;
      j = (j + 1) % route.stops.length;
    }
    return null;
  }

  nextArrivals(stopId: BusStopId): Array<{ readonly busId: BusId; readonly routeId: BusRouteId; readonly etaMs: number }> {
    const list: { busId: BusId; routeId: BusRouteId; etaMs: number }[] = [];
    for (const b of this.buses) {
      const eta = this.etaMs(b.st.id, stopId);
      if (eta !== null) list.push({ busId: b.st.id, routeId: b.st.routeId, etaMs: eta });
    }
    return list.sort((p, q) => p.etaMs - q.etaMs || (p.busId < q.busId ? -1 : p.busId > q.busId ? 1 : 0));
  }

  /** 回库交接还要多久：先把车上的人送到站，再从回库点开回车位 */
  busHandoverEtaMs(busId: BusId): number | null {
    const b = this.find(busId);
    if (!b) return null;
    const st = b.st;
    if (st.phase === 'parked' || st.phase === 'ready') return 0;
    const route = b.route;
    const dwell = BUS_VEHICLE.dwellMinMs;
    const toSlot = travelMs(route.depotIn, 0, 0, route.depotIn.length, 0, 1, true) + travelMs(b.slotIn, 0, 0, b.slotIn.length, 0, 2, true);
    const inSlot = travelMs(b.slotIn, b.sa, b.v, b.slotIn.length, 0, 2, true);
    let t = 0;
    let pos = b.sa;
    let v = b.v;
    if (b.kind === 'slotIn') return inSlot;
    if (b.kind === 'in') return travelMs(route.depotIn, pos, v, route.depotIn.length, 0, 1, true) + travelMs(b.slotIn, 0, 0, b.slotIn.length, 0, 2, true);
    if (b.kind === 'slotOut') {
      t = travelMs(b.slotOut, pos, v, b.slotOut.length, 0, 2, true) + b.depotOutMs;
      pos = 0;
      v = 0;
    } else if (b.kind === 'out') {
      t = travelMs(route.depotOut, pos, v, route.depotOut.length, 0, 1, true);
      pos = 0;
      v = 0;
    }
    if (st.phase === 'boarding') t += Math.max(0, dwell - b.dwellT);
    let left = b.riders.length;
    const n = route.stops.length;
    for (let count = 0; count < n && left > 0; count++) {
      const j = (b.nextIdx + count) % n;
      const stopId = route.stops[j].stopId;
      const alight = b.riders.filter((r) => r.dest === stopId || r.dest === null).length;
      if (alight === 0) continue;
      const arc = this.arcAhead(b, pos, route.stops[j].s);
      t += travelMs(route.loop, pos, v, arc, 0, 0, true) + dwell;
      pos = arc;
      v = 0;
      left -= alight;
    }
    return t + travelMs(route.loop, pos, v, this.arcAhead(b, pos, route.depotInFromS), 0, 0, false) + toSlot;
  }
}

// ───────────────────── 对外入口 ─────────────────────

const OK: BusCommandResult = { ok: true };
function NO(reason: string): BusCommandResult {
  return { ok: false, reason };
}

/**
 * 建 4 辆车的状态机。默认路网来自 compileBusNetwork()；nowMs 是进场景时的绝对时间（默认取当前时间），
 * 构造时已经按它 reset 过一次，所以一拿到就是合理的时刻表位置。
 */
export function createBusSim(opts: BusSimOptions = {}): BusSimHandle {
  return new Sim(opts);
}
