/**
 * 居民日程运行时（纯逻辑，零 DOM）：把「时刻表 + 锚点 + 路线图」编译成一天的行动时间线，
 * 再按任意时刻查出每位居民在哪张地图的哪个位置、在做什么。
 *
 * 设计要点（41 号 §5.2 / §5.4 / §14.3，43 号 §11.3 / R04–R06 / R09）：
 * - 时间线是现实时间的确定函数：切图、刷新、离线跨小时都不重演历史事件，
 *   屏外地图按绝对时间与路线位置惰性推导，不需要每张地图各开一个帧循环；
 * - 日程的 start 是「到达第一站的时刻」，系统按路程 / 步速提前出发；路线不可达时如实报告，不瞬移；
 * - 跨地图经成对门户：先真实走到门口，淡出，再在目标地图的到达锚点淡入；
 * - 入座走长椅前的站位，再用一个很短的「落座」段滑到座位；座位被占时由运行服务改站到 fallback；
 * - 路线规划按通行身份（顾客 / 超市员工 / 银行员工）判定有向门禁与员工区：规划、平滑、吸附、到达同一份规则；
 * - 路线缓存按「地图 / 身份 / 网格版本 / 门禁版本 / 规划器 / 两端锚点」组成键，有界（LRU），
 *   不可达也会缓存，但网格或门禁一变就整体失效。
 * - 57 号 §4.3：每张地图可以登记实体碰撞上下文（registerNpcCollision）：时间线的路线过一遍实体几何——有一段从实体里
 *   穿过去（树干、荷花池的椭圆边、精确校准过的桌椅）就在「实体细格 ∧ 粗格可走 ∧ 身份掩码」上重新寻路绕过去，
 *   不通的如实报无路；没被实体挡的路线原样不动（日程时刻不变）。居民的实际位置推进（npcActual）按同一份上下文扫掠。
 * 被玩家叫住 / 聊天 / 让路 / 借调都不在这里：它们只冻结或改写「实际位置」（见 npcActual.ts / worldNpcs.ts），
 * 时间线本身永远按真实时间推进。
 */
import { doorUnitIndex, sharedDoorWaitId, homeUnitOf } from '../town/townHomes';
import type { FacingDir } from '../../types';
import { findPathDetailed, isPixelPassable, type NavGrid, type NavMask, type PathFindOptions, type Vec2 } from '../../home/roomNav';
import { NPC_FOOTPRINT } from '../movement/actorFootprints';
import type { MotionCollisionContext } from '../movement/actorMovement';
import { BANK_DIRECTED_GATES, buildBankNavGrid } from '../bank/bankSceneDef';
import { BUS_COMPANY_DIRECTED_GATES, buildBusCompanyNavGrid } from '../bus_company/busCompanySceneDef';
import { buildBoutiqueEntityNav, buildBoutiqueEntityRegistry } from '../boutique/boutiqueMap';
import { buildBeautySalonNavGrid } from '../hair_salon/beautyMap';
import { MARKET_DIRECTED_GATES, buildMarketNpcNavGrid } from '../supermarket/marketCatalog';
import { isSegmentClear, type ActorFootprint } from '../navigation/collision';
import { buildEntityNavGrid } from '../navigation/entityNav';
import type { EntityGeometryRegistry } from '../entityRegistry';
import {
  checkGates,
  currentGateRevision,
  npcGateContext,
  profileMayEnterStaffArea,
  staffRegionOf,
  type ActorPassProfile,
  type DirectedGateDef,
} from '../mapRegistry';
import { RouteGraph, pointOnRoute, routeLength, type PlannedRoute } from '../navigation/routeGraph';
import { RESIDENT_SCHEDULES, npcProfileFor, type NpcSchedule, type NpcActivityId, type ScheduleStop, type VisitorTemplate } from './npcSchedules';
import { TOWN_PROFILE_PEDESTRIAN, buildTownNavGrid } from '../town/townSceneDef';
import { HOME_MAP_ID, homeBuiltInRegistry } from '../home/homeEntities';
import { buildHomeNavGrid } from '../../home/homeStarterLayout';
import { HOME_MIN_COL, HOME_TOTAL_COLS } from '../../../../../shared/home/home-geometry';
import { NPC_PORTALS, NPC_REENTRY_ROUTES, anchorPoint, type NpcPortalDef } from '../navigation/worldAnchors';

export const TOWN_MAP = 'town';
/** 过门：门口淡出、到达锚点淡入各占的时间（秒） */
export const PORTAL_FADE_SEC = 0.3;
/** 落座：从长椅前的站位滑到座位的时间（秒） */
export const SIT_SEC = 0.35;
export const DAY_SECONDS = 86400;
/** 当天 00:00 那一段「在家休息」的保留条目 ID（不会出现在任何日程数据里） */
export const DAY_START_REST_ENTRY = '__day_start__';
/** 路线缓存上限（条）；超过后淘汰最久没用的 */
export const ROUTE_CACHE_MAX = 2048;
let routeCacheLimit = ROUTE_CACHE_MAX;

/** 调整路线缓存上限（默认 2048；单测用小值验证淘汰） */
export function setRouteCacheLimit(limit: number): void {
  routeCacheLimit = Math.max(1, Math.floor(limit));
  while (routeCache.size > routeCacheLimit) {
    const oldest = routeCache.keys().next().value;
    if (oldest === undefined) break;
    routeCache.delete(oldest);
  }
}

/** Only simultaneous departures are staggered. A new household cannot shift unrelated work hours. */
function staggerByDoor(schedules: readonly NpcSchedule[]): Readonly<Record<string, number>> {
  const groups = new Map<string, string[]>();
  for (const s of schedules) {
    if (!s.homeUnitNo || !s.entries.length) continue;
    const key = `${s.homeExit}:${s.entries[0].start}`;
    const group = groups.get(key) ?? [];
    group.push(s.homeUnitNo);
    groups.set(key, group);
  }
  const result: Record<string, number> = {};
  for (const units of groups.values()) {
    units.sort();
    units.forEach((unit, i) => { result[unit] = (i - Math.floor(units.length / 2)) * 60; });
  }
  return result;
}
export const APARTMENT_STAGGER_SEC = staggerByDoor(RESIDENT_SCHEDULES);
/** 共用一扇门的各户进屋：每进一人后门冷却的秒数（43 号 §14.2，按到达先后排队） */
export const APARTMENT_ENTER_COOLDOWN_SEC = 2;
/** 出入住宅：在自家门口淡入 / 淡出各占的时间（秒）；进屋后「在家」是逻辑位置 home_<npcId> */
export const HOME_FADE_SEC = PORTAL_FADE_SEC;
/** 某位居民在共用门外等候位的锚点 ID（townProps 的 sharedDoorWaitAnchors 按同一规则生成） */
export function doorWaitAnchorIdOf(schedule: Pick<NpcSchedule, 'homeExit' | 'homeUnitNo' | 'npcId'>): string {
  const unit = homeUnitOf(schedule.npcId);
  return sharedDoorWaitId(schedule.homeExit, unit ? Math.max(0, doorUnitIndex(unit)) : 0);
}

export interface AnchorRef {
  readonly mapId: string;
  readonly anchorId: string;
  readonly x: number;
  readonly y: number;
  readonly facing?: FacingDir;
}

export interface RoutePlanner {
  /** 规划器标识（进入缓存键：换了规划器就不复用旧路线） */
  readonly id?: string;
  /**
   * 同一张地图里两点之间的行走路线；不可达返回 null。
   * footprint 覆盖角色身位（例如 NPC 推车时的 PUSHING_NPC_FOOTPRINT）：路线碰撞、门禁和绕行网格都按它判定；省略 = 地图登记的居民身位。
   */
  plan(mapId: string, from: Vec2, to: Vec2, profile?: ActorPassProfile, footprint?: ActorFootprint): PlannedRoute | null;
}

// ───────────────────── 路线图与有界缓存 ─────────────────────

const graphCache = new Map<string, RouteGraph>();
const routeCache = new Map<string, PlannedRoute | null>();
let navRevision = 1;
/**
 * 66 号 T11：小屋（home）的路线图跟着实体注册表走（家具 / 门叶随存档变化），
 * 记着当前路线图是从哪份注册表、哪个几何版本建的；换了就重建并递增来源版本号，旧路线缓存随之作废。
 */
let homeGraphMeta: { readonly registry: EntityGeometryRegistry; readonly revision: number } | null = null;
let homeGraphSourceRev = 0;

interface IndoorRouteSource {
  grid: () => NavGrid;
  gates?: readonly DirectedGateDef[];
}

// 同一份来源决定可通行网格、策略掩码及逐段门禁。
const indoorRoutes = new Map<string, IndoorRouteSource>([
  ['supermarket', { grid: buildMarketNpcNavGrid, gates: MARKET_DIRECTED_GATES }],
  ['bank', { grid: buildBankNavGrid, gates: BANK_DIRECTED_GATES }],
  ['bus_company', { grid: buildBusCompanyNavGrid, gates: BUS_COMPANY_DIRECTED_GATES }],
  ['hair_salon', { grid: buildBeautySalonNavGrid }],
  ['boutique', { grid: () => buildBoutiqueEntityNav(buildBoutiqueEntityRegistry(), NPC_FOOTPRINT).inflated }],
]);

function gatesOf(mapId: string): readonly DirectedGateDef[] {
  return indoorRoutes.get(mapId)?.gates ?? [];
}

/** 顾客身份下，员工区里的格子不可站（仓库、柜员后台通道） */
function staffMask(grid: NavGrid, gates: readonly DirectedGateDef[]): NavMask | undefined {
  const cell = grid.cellSize ?? 40;
  const ox = grid.originX ?? 0;
  const oy = grid.originY ?? 0;
  const bounds = { minX: ox, minY: oy, maxX: ox + grid.cols * cell, maxY: oy + grid.rows * cell };
  const regions = gates.map((g) => staffRegionOf(g, bounds)).filter((r): r is NonNullable<typeof r> => r !== null);
  if (!regions.length) return undefined;
  const mask: boolean[][] = grid.walkable.map((row) => row.slice());
  for (let r = 0; r < grid.rows; r++) {
    for (let c = 0; c < grid.cols; c++) {
      const x = ox + (c + 0.5) * cell;
      const y = oy + (r + 0.5) * cell;
      if (regions.some((reg) => x >= reg.x0 && x <= reg.x1 && y >= reg.y0 && y <= reg.y1)) mask[r][c] = false;
    }
  }
  return mask;
}

/**
 * 「地标表分片建」的调度器（43 号 §7「冷图 / 地标编译分片，单个编译任务也不能长阻塞」）。
 * 这个模块是纯逻辑，不知道 window：浏览器里由界面层用空闲时段登记一个调度器，新建的路线图就不在构造时一次建完地标表，
 * 而是交给调度器分片建（没建完也能规划）。没有登记（单测、脚本）就一次建完，行为和以前一样。
 */
let landmarkScheduler: ((graph: RouteGraph) => void) | null = null;

/** 登记 / 取消地标表的分片调度器 */
export function setLandmarkScheduler(schedule: ((graph: RouteGraph) => void) | null): void {
  landmarkScheduler = schedule;
}

/** 某张地图、某个通行身份下的策略掩码（顾客不进员工区；小镇只有一份行人掩码，和身份无关） */
function maskOf(mapId: string, grid: NavGrid, profile: ActorPassProfile): NavMask | undefined {
  if (mapId === TOWN_MAP) return grid.masks?.[TOWN_PROFILE_PEDESTRIAN];
  const gates = gatesOf(mapId);
  return gates.length && !profileMayEnterStaffArea(profile) ? staffMask(grid, gates) : undefined;
}

/** 某张地图、某个通行身份下的路线图（网格 + 策略掩码 + 逐段门禁判定） */
export function graphOf(mapId: string, profile: ActorPassProfile = 'npc_pedestrian'): RouteGraph | null {
  const deferLandmarks = landmarkScheduler !== null;
  // 66 号 T11：小屋访客路线（town → home 玄关 → 餐位）在同一张实体细格上规划，通行身份与门禁无关
  if (mapId === HOME_MAP_ID) return homeRouteGraph(deferLandmarks);
  // 小镇的路线图和通行身份无关（只有一份行人掩码）：所有身份共用同一张图，不按身份复制整张图的不可变数组（43 号 §7）
  const key = mapId === TOWN_MAP ? mapId : `${mapId}|${profile}`;
  const cached = graphCache.get(key);
  if (cached) return cached;
  let graph: RouteGraph | null = null;
  if (mapId === TOWN_MAP) {
    const grid = buildTownNavGrid();
    graph = new RouteGraph({ grid, mask: maskOf(mapId, grid, profile), deferLandmarks });
  } else {
    const source = indoorRoutes.get(mapId);
    if (!source) return null;
    const grid = source.grid();
    const gates = gatesOf(mapId);
    const ctx = npcGateContext(profile);
    graph = new RouteGraph({
      grid,
      centerBias: 0.3,
      mask: maskOf(mapId, grid, profile),
      edgeCheck: gates.length ? (from, to) => checkGates(gates, from, [to], ctx) === null : undefined,
      deferLandmarks,
    });
  }
  if (graph) {
    graphCache.set(key, graph);
    landmarkScheduler?.(graph);
  }
  return graph;
}

/** 当前缓存上限（诊断用） */
export function routeCacheLimitOf(): number {
  return routeCacheLimit;
}

// ───────────────────── 57 号 §4.3：居民的实体碰撞上下文（按地图登记）─────────────────────

/**
 * 每张地图上居民走路要对照的实体几何（registry / mapId / footprint）。场景建好实体注册表（scenes/*.ts 或 runtime.geometry）
 * 以后登记一次；npcActual 的实际位置推进和这里的路线规划都按地图取它，不经过 ui/scene/worldNpcs.ts。
 * 没登记的地图 = 只按导航格走（57 号之前的行为）。要在 NPC 时间线编译之前登记：路线按地图的几何版本缓存。
 */
interface NpcCollisionEntry {
  readonly ctx: MotionCollisionContext;
  /** 场景自己的导航格（有实体细格的那张）；省略 = 用 graphOf 按地图建的那张 */
  readonly grid: NavGrid | undefined;
}
const npcCollisions = new Map<string, NpcCollisionEntry>();

/**
 * 小屋路线图（66 号 T11）：从当前实体注册表派生 40 格布局（homeStarterLayout.buildHomeNavGrid）→ 实体细格（buildEntityNavGrid，
 * 固定人形身位 NPC_FOOTPRINT），用细格一级（已按身位膨胀）建 RouteGraph；门叶 / 餐桌 / 餐椅 / 内置设施都在同一份注册表里。
 * 场景登记过小屋碰撞（registerNpcCollision('home', registry)）就用现场注册表（含已摆放家具）；没登记就用内置 extendedHome 布局。
 * 同一份注册表、同一个几何版本复用同一张图；换了注册表或家具挪动（geometryRevision 变了）就重建并作废旧路线缓存。
 */
function homeRouteGraph(deferLandmarks: boolean): RouteGraph {
  const ctx = npcCollisions.get(HOME_MAP_ID)?.ctx;
  const registry = ctx?.registry ?? homeBuiltInRegistry();
  const revision = registry.geometryRevision(HOME_MAP_ID);
  const cached = graphCache.get(HOME_MAP_ID);
  if (cached && homeGraphMeta && homeGraphMeta.registry === registry && homeGraphMeta.revision === revision) return cached;
  const coarse = buildHomeNavGrid(registry, { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
  const fine = buildEntityNavGrid({ registry, mapId: HOME_MAP_ID, bounds: coarse, footprint: ctx?.footprint ?? NPC_FOOTPRINT });
  const graph = new RouteGraph({ grid: fine.inflated, centerBias: 0.3, deferLandmarks });
  graphCache.set(HOME_MAP_ID, graph);
  homeGraphMeta = { registry, revision };
  homeGraphSourceRev += 1;
  landmarkScheduler?.(graph);
  return graph;
}

/** 小屋的碰撞登记 / 清空或路线缓存重置后，让下一次 graphOf('home') 按新注册表重建（并让 home 的路线缓存键换一代） */
function invalidateHomeGraphSource(): void {
  homeGraphMeta = null;
  graphCache.delete(HOME_MAP_ID);
  homeGraphSourceRev += 1;
}

/**
 * 登记一张地图上居民要对照的实体几何：身体固定是共用的人形身位 NPC_FOOTPRINT（actorFootprints.ts），场景只给注册表。
 * grid 是场景自己的导航格（推进时按它夹坐标；省略 = graphOf 的那张）。返回登记的上下文，
 * 场景给时间线上的人登记动态层（registry.upsertActor({ id: npcActorId(id), ... })）时用它。
 */
export function registerNpcCollision(mapId: string, registry: EntityGeometryRegistry, grid?: NavGrid): MotionCollisionContext {
  const ctx: MotionCollisionContext = { registry, mapId, footprint: NPC_FOOTPRINT };
  npcCollisions.set(mapId, { ctx, grid });
  if (mapId === HOME_MAP_ID) invalidateHomeGraphSource();
  return ctx;
}

export function clearNpcCollision(mapId: string): void {
  npcCollisions.delete(mapId);
  if (mapId === HOME_MAP_ID) invalidateHomeGraphSource();
}

/** 这张地图登记过的居民实体碰撞上下文（没有 = undefined） */
export function npcCollisionOf(mapId: string): MotionCollisionContext | undefined {
  return npcCollisions.get(mapId)?.ctx;
}

/** 居民在这张地图上推进用的导航格：场景登记的那张，没有就按 graphOf 建 */
export function npcGridOf(mapId: string, profile: ActorPassProfile = 'npc_pedestrian'): NavGrid | undefined {
  return npcCollisions.get(mapId)?.grid ?? graphOf(mapId, profile)?.grid;
}

/** 居民在注册表动态层里的 id（场景 / npcActual 用 registry.upsertActor / moveActor / removeActor 按它同步时间线上的人） */
export const npcActorId = (npcId: string): string => `npc:${npcId}`;

/** 「实体细格 ∧ 粗格可走 ∧ 身份掩码」的合并细格：按地图、几何版本、网格版本缓存（每张地图最多留几份） */
const combinedFineGrids = new Map<string, NavGrid>();
const COMBINED_FINE_MAX = 8;

function combinedFineGrid(mapId: string, coarse: NavGrid, mask: NavMask | undefined, ctx: MotionCollisionContext, profile: ActorPassProfile, footprint: ActorFootprint): NavGrid {
  const fine = buildEntityNavGrid({
    registry: ctx.registry,
    mapId,
    bounds: coarse,
    domain: mapId === TOWN_MAP ? 'outdoor_large' : 'indoor',
    footprint,
  });
  const key = `${mapId}|${fine.geometryRevision}|${navRevision}|${currentGateRevision()}|${profile}|${footprint.layer}|${footprint.radius}|${fine.cellSize}`;
  const hit = combinedFineGrids.get(key);
  if (hit) return hit;
  const grid = fine.inflated;
  const cs = grid.cellSize!;
  const ox = grid.originX!;
  const oy = grid.originY!;
  // 实体细格只栅格化实体：粗格自己的地形（道路 / 草地 / 墙）和身份掩码在这里并回去，绕行的路不会抄到马路上
  const walkable = grid.walkable.map((row, r) => row.map((ok, c) => ok && isPixelPassable(coarse, ox + (c + 0.5) * cs, oy + (r + 0.5) * cs, mask)));
  const combined: NavGrid = { ...grid, walkable, masks: coarse.masks };
  if (combinedFineGrids.size >= COMBINED_FINE_MAX) combinedFineGrids.delete(combinedFineGrids.keys().next().value as string);
  combinedFineGrids.set(key, combined);
  return combined;
}

/** 细格上重新寻路时的选项（默认不限时，和路线图的 A* 一样是确定性的；单测可以收紧逼出 budgeted） */
let fineRouteOptions: PathFindOptions = {};
export function setNpcFineRouteOptions(opts: PathFindOptions): void {
  fineRouteOptions = opts;
}

/**
 * 57 号 §4.3：规划结果过一遍实体几何。每一段按居民的 footprint 都不碰实体（isSegmentClear）→ 原样返回；
 * 有一段从实体里穿过去 → 在合并细格上重新寻路绕过去。只有真正寻到的路（reached / path）才算数：
 * 走不到、或者预算用完只给了半截（budgeted），都如实报无路——半截路不是路，绝不拿它当找到的路线。
 */
function clearOfEntities(mapId: string, from: Vec2, to: Vec2, route: PlannedRoute | null, profile: ActorPassProfile, footprint?: ActorFootprint): PlannedRoute | null {
  const ctx = npcCollisionOf(mapId);
  if (!ctx || (route && route.pts.length < 2)) return route;
  const effective = footprint ?? ctx.footprint;
  const gates = gatesOf(mapId);
  const gateContext = { ...npcGateContext(profile), actorRadius: effective.radius };
  const allowed = gates.length > 0 ? (a: Vec2, b: Vec2) => !checkGates(gates, a, [b], gateContext) : undefined;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of route?.pts ?? [from, to]) {
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x);
    maxY = Math.max(maxY, p.y);
  }
  const reach = effective.radius + 2;
  const colliders = ctx.registry.queryMapColliders(mapId, { minX: minX - reach, minY: minY - reach, maxX: maxX + reach, maxY: maxY + reach });
  if (route) {
    const points = route.pts;
    const clear = points.every((p, i) => i === 0 ||
      ((!allowed || allowed(points[i - 1], p)) && (!colliders.length || isSegmentClear(points[i - 1], p, effective, colliders, ctx.ignoreInstanceIds))));
    if (clear) return route;
  }
  const graph = graphOf(mapId, profile);
  if (!graph) return route;
  const mask = maskOf(mapId, graph.grid, profile);
  // 覆盖身位不能直接套用场景登记的那张网格（通常按人形 11u 膨胀）：在 combinedFineGrid 上按它重新栅格化并寻路
  const registered = footprint === undefined ? npcCollisions.get(mapId)?.grid : undefined;
  const grid = registered ?? combinedFineGrid(mapId, graph.grid, mask, ctx, profile, effective);
  const res = findPathDetailed(grid, from, to, { ...fineRouteOptions, footprintRadius: effective.radius, segmentAllowed: allowed });
  if (res.status !== 'reached' && res.status !== 'path') return null;
  return { pts: [{ x: from.x, y: from.y }, ...res.path], length: routeLength([{ x: from.x, y: from.y }, ...res.path]) };
}

export function npcSegmentAllowed(mapId: string, profile: ActorPassProfile, from: Vec2, to: Vec2, visitPermit?: boolean, actorRadius?: number): boolean {
  const context = { ...npcGateContext(profile), actorRadius };
  return !checkGates(gatesOf(mapId), from, [to], visitPermit === undefined
    ? context
    : { ...context, visitCheckoutRequired: true, permit: visitPermit });
}

export const worldRoutePlanner: RoutePlanner = {
  id: 'world',
  plan: (mapId, from, to, profile = 'npc_pedestrian', footprint) =>
    clearOfEntities(mapId, from, to, fromStart(from, graphOf(mapId, profile)?.plan(from, to) ?? null), profile, footprint),
};

// ───────────────────── 路线规划的诊断（43 号 §7：冷 / 热 p95、缓存、路线图） ─────────────────────

const SAMPLE_MAX = 240;
class MsRing {
  private readonly buf: number[] = [];
  push(ms: number): void {
    if (!(ms >= 0)) return;
    if (this.buf.length >= SAMPLE_MAX) this.buf.shift();
    this.buf.push(ms);
  }
  stats(): { count: number; p50: number; p95: number; max: number } {
    if (!this.buf.length) return { count: 0, p50: 0, p95: 0, max: 0 };
    const sorted = [...this.buf].sort((a, b) => a - b);
    const pick = (q: number): number => Number(sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))].toFixed(2));
    return { count: sorted.length, p50: pick(0.5), p95: pick(0.95), max: Number(sorted[sorted.length - 1].toFixed(2)) };
  }
  clear(): void {
    this.buf.length = 0;
  }
}
const planStats = { plans: 0, hits: 0, cold: new MsRing(), hot: new MsRing() };
const nowMs = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

export interface RoutePlanStats {
  /** 真正做了规划的次数（缓存未命中） */
  readonly plans: number;
  /** 缓存命中的次数 */
  readonly hits: number;
  readonly cacheSize: number;
  readonly cacheLimit: number;
  /** 已建好的路线图张数 */
  readonly graphs: number;
  /** 每张路线图构造 + 建地标的累计毫秒（分片建时累计到建完） */
  readonly graphBuildMs: number;
  /** 地标表是否都建完了 */
  readonly landmarksReady: boolean;
  readonly coldMs: { readonly count: number; readonly p50: number; readonly p95: number; readonly max: number };
  readonly hotMs: { readonly count: number; readonly p50: number; readonly p95: number; readonly max: number };
}

/** 路线规划的诊断数据（最近 240 次冷规划和最近 240 次缓存命中的耗时） */
export function routePlanStats(): RoutePlanStats {
  let buildMs = 0;
  let ready = true;
  for (const graph of graphCache.values()) {
    buildMs += graph.buildTimeMs;
    ready = ready && graph.prepared;
  }
  return { plans: planStats.plans, hits: planStats.hits, cacheSize: routeCache.size, cacheLimit: routeCacheLimitOf(), graphs: graphCache.size, graphBuildMs: Number(buildMs.toFixed(1)), landmarksReady: ready, coldMs: planStats.cold.stats(), hotMs: planStats.hot.stats() };
}

/** 清空诊断计数（单测用；不动路线缓存） */
export function resetRoutePlanStats(): void {
  planStats.plans = 0;
  planStats.hits = 0;
  planStats.cold.clear();
  planStats.hot.clear();
}

/** 网格数据版本（路线缓存键的一部分；小镇扩建、布局调整后调用 resetRouteCaches 递增） */
export function navGridRevision(): number {
  return navRevision;
}

/** 当前缓存的路线条数（诊断与单测用） */
export function routeCacheSize(): number {
  return routeCache.size;
}

/** 清空路线图与路线缓存（测试或网格数据变化时用；时间线缓存由上层负责） */
export function resetRouteCaches(): void {
  graphCache.clear();
  routeCache.clear();
  combinedFineGrids.clear();
  homeGraphMeta = null;
  homeGraphSourceRev += 1;
  navRevision++;
}

/**
 * 规划结果一律从「出发点本身」起算。RouteGraph.plan 平滑后只留拐点，第一个拐点不一定还是起点：
 * 时间线按「沿线距离 0 = 出发点」取位置，实际位置状态把第一个点当作脚下、其余才是路点——
 * 少了起点，人会在每一段步行的开头跳一下，或者抄近路穿过草坪后困在不可站的格子里。
 * 第一个拐点是从起点直线可见的（平滑的锚点就是起点），所以补上的这一小段照样合法。
 */
function fromStart(from: Vec2, route: PlannedRoute | null): PlannedRoute | null {
  if (!route) return null;
  const first = route.pts[0];
  if (!first || (Math.abs(first.x - from.x) < 0.5 && Math.abs(first.y - from.y) < 0.5)) return route;
  return { pts: [{ x: from.x, y: from.y }, ...route.pts], length: route.length + Math.hypot(first.x - from.x, first.y - from.y) };
}

function anchor(ref: { mapId: string; anchorId: string }): AnchorRef | null {
  const p = anchorPoint(ref.mapId, ref.anchorId);
  return p ? { mapId: p.mapId, anchorId: p.id, x: p.x, y: p.y, facing: p.facing } : null;
}

// ───────────────────── 时间线的段 ─────────────────────

export interface BaseLeg {
  /** 当日秒数（从 00:00 起），[start, end) */
  start: number;
  end: number;
  entryId: string;
}

export interface OffstageLeg extends BaseLeg {
  kind: 'offstage';
  /** 休息点（住宅门 = 在家的逻辑位置；匿名来客是最后一站） */
  at: AnchorRef;
  /** 在家：住宅单元 ID（home_<npcId>）。在家是逻辑位置而不是地图；匿名来客离场后没有 */
  unitId?: string;
}

export interface WalkLeg extends BaseLeg {
  kind: 'walk';
  mapId: string;
  pts: readonly Vec2[];
  speed: number;
  from: AnchorRef;
  to: AnchorRef;
}

export interface SeatInfo {
  benchId: string;
  seat: 1 | 2;
  fallback: string;
}

export interface ActLeg extends BaseLeg {
  kind: 'act';
  mapId: string;
  at: AnchorRef;
  activity: NpcActivityId;
  facing: FacingDir;
  /** 入座信息：经长椅前的站位坐到第 seat 座；被占时站到 fallback */
  seat?: SeatInfo;
}

/** 落座：从长椅前的站位滑到座位（不是行走，不做寻路） */
export interface SitLeg extends BaseLeg {
  kind: 'sit';
  mapId: string;
  from: AnchorRef;
  at: AnchorRef;
  activity: NpcActivityId;
  facing: FacingDir;
  seat: SeatInfo;
}

export interface FadeLeg extends BaseLeg {
  kind: 'fade';
  mapId: string;
  at: AnchorRef;
  /** out：在门口淡出；in：在到达锚点淡入 */
  dir: 'out' | 'in';
}

export type TimelineLeg = OffstageLeg | WalkLeg | ActLeg | SitLeg | FadeLeg;

export type CompileIssueCode = 'UNKNOWN_HOME' | 'UNRESOLVED_STOP' | 'UNKNOWN_ORIGIN' | 'NO_ROUTE' | 'LATE' | 'NO_TIME' | 'NO_WAIT_SPOT';

export interface CompileIssue {
  readonly code: CompileIssueCode;
  readonly npcId: string;
  readonly entryId?: string;
  readonly detail: string;
}

export interface NpcTimeline {
  readonly npcId: string;
  readonly homeExit: string;
  /** 住宅单元 ID（公寓 101–302 等）；暂未分配住宅时为空 */
  readonly homeUnitId: string;
  readonly speed: number;
  readonly legs: readonly TimelineLeg[];
  /** 编译时发现的数据问题（迟到、不可达、重叠），单测与审计据此失败 */
  readonly warnings: readonly string[];
  /** 与 warnings 对应的结构化问题 */
  readonly issues: readonly CompileIssue[];
  readonly schedule: NpcSchedule;
  readonly idleCircuit?: { timeline: NpcTimeline; from: number; period: number };
}

type Segment =
  | { kind: 'walk'; mapId: string; from: AnchorRef; to: AnchorRef; pts: readonly Vec2[]; length: number }
  | { kind: 'portal'; out: AnchorRef; in: AnchorRef };

function cacheGet(key: string): PlannedRoute | null | undefined {
  const hit = routeCache.get(key);
  if (hit === undefined) return undefined;
  // 命中即刷新为最近使用
  routeCache.delete(key);
  routeCache.set(key, hit);
  return hit;
}

function cacheSet(key: string, route: PlannedRoute | null): void {
  routeCache.set(key, route);
  while (routeCache.size > routeCacheLimit) {
    const oldest = routeCache.keys().next().value;
    if (oldest === undefined) break;
    routeCache.delete(oldest);
  }
}

/**
 * 锚点到锚点的步行路线（经有界缓存）：同一对锚点按通行身份、网格版本、门禁版本分别缓存。
 * 诊断与单测直接用它观察缓存行为。
 */
export function planAnchorWalk(
  mapId: string,
  fromAnchorId: string,
  toAnchorId: string,
  profile: ActorPassProfile = 'npc_pedestrian',
  planner: RoutePlanner = worldRoutePlanner,
): PlannedRoute | null {
  const from = anchor({ mapId, anchorId: fromAnchorId });
  const to = anchor({ mapId, anchorId: toAnchorId });
  if (!from || !to) return null;
  const walk = planWalk(mapId, from, to, profile, planner);
  return walk?.kind === 'walk' ? { pts: walk.pts.map((p) => ({ x: p.x, y: p.y })), length: walk.length } : null;
}

/** 锚点到锚点的步行段：结果按身份 / 版本 / 两端缓存，不可达（null）也缓存 */
function planWalk(mapId: string, from: AnchorRef, to: AnchorRef, profile: ActorPassProfile, planner: RoutePlanner): Segment | null {
  if (from.anchorId === to.anchorId && from.mapId === to.mapId) {
    return { kind: 'walk', mapId, from, to, pts: [{ x: from.x, y: from.y }], length: 0 };
  }
  // 57 号 §4.3：几何版本也进键——登记 / 重建实体注册表以后绕行的路线重新算
  // 66 号 T11：小屋路线图按需从注册表派生，先建好图再取来源版本号进键（注册表 / 登记变了旧路线不复用）
  if (mapId === HOME_MAP_ID) graphOf(mapId, profile);
  const homeSourceKey = mapId === HOME_MAP_ID ? `|home:${homeGraphSourceRev}` : '';
  const key = `${mapId}|${profile}|${navRevision}|${currentGateRevision()}${homeSourceKey}|${npcCollisionOf(mapId)?.registry.geometryRevision(mapId) ?? 0}|${planner.id ?? 'custom'}|${from.anchorId}|${to.anchorId}`;
  const started = nowMs();
  let route = cacheGet(key);
  if (route === undefined) {
    route = planner.plan(mapId, { x: from.x, y: from.y }, { x: to.x, y: to.y }, profile);
    cacheSet(key, route);
    planStats.plans += 1;
    planStats.cold.push(nowMs() - started);
  } else {
    planStats.hits += 1;
    planStats.hot.push(nowMs() - started);
  }
  if (!route) return null;
  return { kind: 'walk', mapId, from, to, pts: route.pts, length: route.length };
}

export function npcReentryRoute(from: Vec2 & { mapId: string }, to: Vec2 & { mapId: string }, profile?: string) {
  if (from.mapId !== to.mapId) return undefined;
  // 超市员工可经入口侧员工通道（gate_staff_entry）直接往返卖场与入口区，无需绕出小镇重进
  if (profile === 'market_staff') return undefined;
  return NPC_REENTRY_ROUTES.find(({ divider, exit, entrance }) =>
    from.mapId === exit.from.mapId && to.mapId === entrance.to.mapId
    && from[divider.axis] >= divider.linePos && to[divider.axis] < divider.linePos);
}

export function npcPortalItinerary(from: Vec2 & { mapId: string }, to: Vec2 & { mapId: string }, profile?: string): NpcPortalDef[] | null {
  const reentry = npcReentryRoute(from, to, profile);
  return reentry ? [reentry.exit, reentry.entrance] : portalRoute(from.mapId, to.mapId);
}

/** 两个地图之间要经过的成对门户序列（按地图广度优先；同图返回空数组，不连通返回 null） */
export function portalRoute(fromMapId: string, toMapId: string): NpcPortalDef[] | null {
  if (fromMapId === toMapId) return [];
  const seen = new Set<string>([fromMapId]);
  let queue: Array<{ mapId: string; path: NpcPortalDef[] }> = [{ mapId: fromMapId, path: [] }];
  for (let depth = 0; depth < 4 && queue.length; depth++) {
    const next: typeof queue = [];
    for (const state of queue) {
      for (const portal of NPC_PORTALS) {
        if (portal.from.mapId !== state.mapId) continue;
        const inside = anchor(portal.to);
        if (!inside || seen.has(inside.mapId)) continue;
        const path = [...state.path, portal];
        if (inside.mapId === toMapId) return path;
        seen.add(inside.mapId);
        next.push({ mapId: inside.mapId, path });
      }
    }
    queue = next;
  }
  return null;
}

/**
 * 跨地图路线：在门户图上做广度优先，找到要经过的门，再拼成「走 → 过门 → 走 …」。
 * 起点与终点同图时只有一段步行。每一段都按该居民在这张地图上的通行身份规划。
 */
export function planSegments(from: AnchorRef, to: AnchorRef, planner: RoutePlanner, npcId = ''): Segment[] | null {
  if (from.mapId === to.mapId) {
    const walk = planWalk(from.mapId, from, to, npcProfileFor(npcId, from.mapId), planner);
    return walk ? [walk] : null;
  }
  interface State {
    at: AnchorRef;
    path: Segment[];
  }
  const seen = new Set<string>();
  let queue: State[] = [{ at: from, path: [] }];
  for (let depth = 0; depth < 4 && queue.length; depth++) {
    const next: State[] = [];
    for (const state of queue) {
      for (const portal of NPC_PORTALS) {
        if (portal.from.mapId !== state.at.mapId) continue;
        const out = anchor(portal.from);
        const inside = anchor(portal.to);
        if (!out || !inside) continue;
        const key = `${portal.id}@${state.at.anchorId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const walk = planWalk(state.at.mapId, state.at, out, npcProfileFor(npcId, state.at.mapId), planner);
        if (!walk) continue;
        const path = [...state.path, walk, { kind: 'portal', out, in: inside } satisfies Segment];
        if (inside.mapId === to.mapId) {
          const last = planWalk(to.mapId, inside, to, npcProfileFor(npcId, to.mapId), planner);
          if (last) return [...path, last];
          continue;
        }
        next.push({ at: inside, path });
      }
    }
    queue = next;
  }
  return null;
}

// ───────────────────── 编译 ─────────────────────

interface StopRef {
  at: AnchorRef;
  activity: NpcActivityId;
  dwell: number;
  seat?: SeatInfo;
  facing: FacingDir;
}

function stopRef(stop: ScheduleStop, mapId: string): StopRef | null {
  let anchorId = stop.at;
  let seat: SeatInfo | undefined;
  if (stop.bench) {
    anchorId = `${stop.bench}_approach`;
    if (!stop.fallback || !anchor({ mapId, anchorId: stop.fallback })) return null;
    seat = { benchId: stop.bench, seat: stop.seat ?? 1, fallback: stop.fallback };
  }
  const p = anchor({ mapId, anchorId });
  if (!p) return null;
  return { at: p, activity: stop.activity, dwell: stop.dwell ?? 0, seat, facing: stop.facing ?? p.facing ?? 'down' };
}

/** 解析一条日程的全部站点（地图沿站点顺序继承；跨图时显式写 map） */
function stopRefsOf(stops: readonly ScheduleStop[], firstMap: string): Array<StopRef | null> {
  let mapId = firstMap;
  return stops.map((s) => {
    mapId = s.map ?? mapId;
    return stopRef(s, mapId);
  });
}

function travelOf(segments: readonly Segment[], speed: number): number {
  return segments.reduce((sum, s) => sum + (s.kind === 'walk' ? s.length / speed : PORTAL_FADE_SEC * 2), 0);
}

/** 两遍编译（compileResidentTimelines）给某一段回家的指令：先走到门旁等候位，等门空出来再走到门口进屋 */
export interface DoorWait {
  /** 回家那一段的条目 ID（home / nap / lunch / close） */
  readonly entryId: string;
  /** 门旁等候位锚点（真实可站位，townProps 的 sharedDoorWaitAnchors） */
  readonly waitAnchorId: string;
  /** 最早进门时刻（当日秒数）：上一个人进屋 + 冷却 */
  readonly notBefore: number;
}

export interface CompileOptions {
  readonly planner?: RoutePlanner;
  /** 回家时在门旁等一下再进屋（共用一扇门的各户按到达先后排队，43 号 §14.2） */
  readonly doorWaits?: readonly DoorWait[];
  readonly staggerByUnit?: Readonly<Record<string, number>>;
}

/**
 * 把一位居民（或一位匿名来客）的时刻表编译成当日时间线。
 * homeExit 为空表示匿名来客：在进店时刻于第一站淡入出现，走完固定站点后在最后一站淡出。
 * 实名居民：当天 00:00 在家（逻辑位置 homeUnitId），出门时在自家门口淡入（公寓按单元号错峰），
 * 回家条目（departAt：start 是动身时刻）走到自家门口淡出进屋，下一段再从同一扇门淡入出门。
 */
export function compileSchedule(schedule: NpcSchedule, opts: CompileOptions = {}): NpcTimeline {
  const planner = opts.planner ?? worldRoutePlanner;
  const issues: CompileIssue[] = [];
  const warn = (code: CompileIssueCode, detail: string, entryId?: string): void => {
    issues.push({ code, npcId: schedule.npcId, entryId, detail });
  };
  const legs: TimelineLeg[] = [];
  const speed = schedule.walkSpeed;
  const visitor = !schedule.homeExit;
  const homeUnitId = schedule.homeUnitId ?? '';
  const home = visitor ? null : anchor({ mapId: TOWN_MAP, anchorId: schedule.homeExit });
  if (!visitor && !home) warn('UNKNOWN_HOME', `unknown home exit ${schedule.homeExit}`);
  let pos: AnchorRef = home ?? { mapId: TOWN_MAP, anchorId: schedule.homeExit, x: 0, y: 0 };
  let now = 0;
  // 当前「停留 / 休息」段在 legs 里的下标：下一段的出发时刻确定后才收口
  let openIndex = -1;
  const closeOpen = (until: number) => {
    if (openIndex >= 0) legs[openIndex].end = Math.max(legs[openIndex].start, until);
  };
  if (!visitor) {
    // 当天开头：在家（逻辑位置 homeUnitId），到第一段出门前都在屋里
    legs.push({ kind: 'offstage', at: pos, start: 0, end: 0, entryId: DAY_START_REST_ENTRY, ...(homeUnitId ? { unitId: homeUnitId } : {}) });
    openIndex = 0;
  }
  const walkLegs = (segments: readonly Segment[], entryId: string, from: number): number => {
    let t = from;
    for (const seg of segments) {
      if (seg.kind === 'walk') {
        if (seg.length > 0.01) {
          legs.push({ kind: 'walk', mapId: seg.mapId, pts: seg.pts, speed, from: seg.from, to: seg.to, start: t, end: t + seg.length / speed, entryId });
          t += seg.length / speed;
        }
      } else {
        legs.push({ kind: 'fade', mapId: seg.out.mapId, at: seg.out, dir: 'out', start: t, end: t + PORTAL_FADE_SEC, entryId });
        t += PORTAL_FADE_SEC;
        legs.push({ kind: 'fade', mapId: seg.in.mapId, at: seg.in, dir: 'in', start: t, end: t + PORTAL_FADE_SEC, entryId });
        t += PORTAL_FADE_SEC;
      }
    }
    return t;
  };
  /**
   * 走到这一站。这一站是自家门口、且同门刚有人进去（doorWaits）时，不直接走到门口：
   * 先绕到门旁的等候位（真实站位）停一会儿，门冷却完再走到门口——是真实的走路和站立，不是瞬移。
   */
  const reachStop = (fromT: number, from: AnchorRef, to: StopRef, direct: readonly Segment[], directTravel: number, entryId: string): number => {
    const isHome = !visitor && home !== null && to.activity === 'leave' && to.at.mapId === TOWN_MAP && to.at.anchorId === schedule.homeExit;
    const wait = isHome ? opts.doorWaits?.find((w) => w.entryId === entryId) : undefined;
    if (!wait) return walkLegs(direct, entryId, fromT);
    const spot = anchor({ mapId: TOWN_MAP, anchorId: wait.waitAnchorId });
    const out = spot ? planSegments(from, spot, planner, schedule.npcId) : null;
    const hopIn = spot ? planSegments(spot, to.at, planner, schedule.npcId) : null;
    // 等候位或绕行走不通：如实报告，照原路直接走到门口（不悄悄瞬移）
    if (!spot) warn('NO_WAIT_SPOT', `unknown waiting spot ${wait.waitAnchorId}`, entryId);
    else if (!out || !hopIn) warn('NO_ROUTE', `no route via the waiting spot ${wait.waitAnchorId}`, entryId);
    else {
      // 绕到等候位多走的那一点路也算进去：进门不早于 notBefore，也不早于原计划的到门时刻
      const inTravel = travelOf(hopIn, speed);
      const enterAt = Math.max(fromT + travelOf(out, speed) + inTravel - directTravel, wait.notBefore);
      let t = walkLegs(out, entryId, fromT);
      // Reaching a side anchor is an actual stop, even if the detour already used the cooldown.
      const waitUntil = Math.max(t + APARTMENT_ENTER_COOLDOWN_SEC / 2, enterAt - inTravel);
      if (waitUntil > t + 1e-6) {
        legs.push({ kind: 'act', mapId: TOWN_MAP, at: spot, activity: 'wait', facing: 'up', start: t, end: waitUntil, entryId });
        t = waitUntil;
      }
      return walkLegs(hopIn, entryId, t);
    }
    return walkLegs(direct, entryId, fromT);
  };
  const entries = [...schedule.entries].sort((a, b) => a.start - b.start);

  entries.forEach((entry, entryIndex) => {
    const next = entries[entryIndex + 1];
    const refs = stopRefsOf(entry.stops, pos.mapId);
    const first = refs[0];
    if (!first) {
      warn('UNRESOLVED_STOP', `unresolved first stop ${entry.stops[0]?.at}`, entry.id);
      return;
    }
    if (entry.from) {
      const origin = anchor(entry.from);
      if (origin) pos = origin;
      else warn('UNKNOWN_ORIGIN', `unknown origin ${entry.from.mapId}:${entry.from.anchorId}`, entry.id);
    }
    const appearsHere = visitor && entryIndex === 0 && !entry.from;
    const segments = appearsHere ? [] : planSegments(pos, first.at, planner, schedule.npcId);
    if (!segments) {
      warn('NO_ROUTE', `no route ${pos.mapId}:${pos.anchorId} -> ${first.at.mapId}:${first.at.anchorId}`, entry.id);
      return;
    }
    const target = entry.start * 60;
    // 从家里出门：先在门口淡入；公寓各户按单元号错峰（43 号 §14.2）。写了 from 的条目从指定起点出发，不算出门
    const openLeg = openIndex >= 0 ? legs[openIndex] : null;
    const leavingHome = !visitor && home !== null && !entry.from && openLeg?.kind === 'offstage' && openLeg.at.anchorId === schedule.homeExit;
    const stagger = leavingHome ? ((opts.staggerByUnit ?? APARTMENT_STAGGER_SEC)[schedule.homeUnitNo ?? ''] ?? 0) : 0;
    const walkIn = leavingHome ? HOME_FADE_SEC : 0;
    // departAt 的条目（回家 / 午休）：start 是动身时刻；其余条目 start 是到达第一站的时刻，按路程提前出发
    const depart = appearsHere ? target - PORTAL_FADE_SEC : entry.departAt ? target : target - travelOf(segments, speed) - walkIn;
    if (depart < now - 0.5) warn('LATE', `cannot arrive on time (short by ${Math.round(now - depart)}s)`, entry.id);
    const leaveAt = Math.max(now, depart + stagger);
    closeOpen(leaveAt);
    let t = leaveAt;
    if (leavingHome) {
      // 出门：在自家门口淡入，再沿路去第一站
      legs.push({ kind: 'fade', mapId: TOWN_MAP, at: home, dir: 'in', start: t, end: t + HOME_FADE_SEC, entryId: entry.id });
      t += HOME_FADE_SEC;
    }
    if (appearsHere) {
      legs.push({ kind: 'fade', mapId: first.at.mapId, at: first.at, dir: 'in', start: t, end: t + PORTAL_FADE_SEC, entryId: entry.id });
      t += PORTAL_FADE_SEC;
    }
    // 出发时的位置；走到第一站（回家要排队时先绕到门旁等候位）在下面的循环里统一处理
    const entryPos = pos;
    pos = first.at;
    // 本时段最晚的动身时刻：下一时段的出发时刻（按计划中的最后一站估算；回家条目的 start 本身就是动身时刻）
    let departLimit = Number.POSITIVE_INFINITY;
    if (next) {
      const nextFirst = stopRef(next.stops[0], next.stops[0].map ?? refs[refs.length - 1]?.at?.mapId ?? pos.mapId);
      if (nextFirst) {
        if (next.departAt) departLimit = next.start * 60;
        else {
          const plannedLast = refs[refs.length - 1]?.at ?? first.at;
          const toNext = planSegments(plannedLast, nextFirst.at, planner, schedule.npcId);
          departLimit = next.start * 60 - (toNext ? travelOf(toNext, speed) : 0);
        }
      }
    }
    // 走到各站：每一段的路程耗时（回家排队时要据此改走门旁等候位）
    let hopTravel = travelOf(segments, speed);
    let cur = first;
    for (let i = 0; i < entry.stops.length; i++) {
      if (i > 0) {
        const ref = refs[i];
        if (!ref) {
          warn('UNRESOLVED_STOP', `unresolved stop ${entry.stops[i].at}`, entry.id);
          break;
        }
        const hop = planSegments(cur.at, ref.at, planner, schedule.npcId);
        if (!hop) {
          warn('NO_ROUTE', `no route to ${ref.at.anchorId}`, entry.id);
          break;
        }
        hopTravel = travelOf(hop, speed);
        t = reachStop(t, cur.at, ref, hop, hopTravel, entry.id);
        cur = ref;
      } else if (!appearsHere) {
        t = reachStop(t, entryPos, first, segments, hopTravel, entry.id);
      }
      const homeExit = !visitor && home !== null && cur.activity === 'leave' && cur.at.mapId === TOWN_MAP && cur.at.anchorId === schedule.homeExit;
      const seatAnchor = cur.seat ? anchor({ mapId: cur.at.mapId, anchorId: `${cur.seat.benchId}_seat_${cur.seat.seat}` }) : null;
      const sitSec = cur.seat && seatAnchor ? SIT_SEC : 0;
      // 没写停留时：leave 站点过而不停；其它活动一直停到被打断
      const until = Math.min(cur.dwell > 0 ? t + sitSec + cur.dwell : cur.activity === 'leave' ? t : Number.POSITIVE_INFINITY, departLimit);
      if (homeExit) {
        // 回家（T11）：真实走到自家门口、淡出进屋；之后「在家」是逻辑位置 homeUnitId，不是在地图边缘消失
        if (until < t + HOME_FADE_SEC - 0.5) warn('NO_TIME', `gets home after the next entry leaves (short by ${Math.round(t + HOME_FADE_SEC - until)}s)`, entry.id);
        const homeFrom = t + HOME_FADE_SEC;
        legs.push({ kind: 'fade', mapId: TOWN_MAP, at: cur.at, dir: 'out', start: t, end: homeFrom, entryId: entry.id });
        legs.push({ kind: 'offstage', at: cur.at, start: homeFrom, end: Math.max(until, homeFrom), entryId: entry.id, ...(homeUnitId ? { unitId: homeUnitId } : {}) });
        openIndex = legs.length - 1;
        pos = cur.at;
        now = Math.max(until, homeFrom);
        return;
      }
      if (until <= t + sitSec + 1e-6 && cur.dwell === 0 && cur.activity !== 'leave') {
        // 本该一直停留到下一段出发的站点，一分钟都没停上：下一段的出发时刻早于（或紧贴）到达时刻
        warn('NO_TIME', `no time at ${cur.at.anchorId} (the next entry leaves before or right at arrival)`, entry.id);
      }
      if (until > t + sitSec + 1e-6) {
        if (cur.seat && seatAnchor) {
          legs.push({ kind: 'sit', mapId: cur.at.mapId, from: cur.at, at: seatAnchor, activity: cur.activity, facing: cur.facing, seat: cur.seat, start: t, end: t + SIT_SEC, entryId: entry.id });
          t += SIT_SEC;
        }
        legs.push({
          kind: 'act', mapId: cur.at.mapId, at: seatAnchor ?? cur.at, activity: cur.activity, facing: cur.facing,
          ...(cur.seat ? { seat: cur.seat } : {}),
          start: t, end: until, entryId: entry.id,
        });
        t = until;
      }
      if (t >= departLimit - 1e-6) break;
    }
    pos = cur.at;
    now = t;
    const last = legs[legs.length - 1];
    if (!last || last.kind === 'walk' || last.kind === 'fade' || last.end < now - 1e-6) {
      legs.push({ kind: 'act', mapId: cur.at.mapId, at: cur.at, activity: cur.activity, facing: cur.facing, start: now, end: now, entryId: entry.id });
    }
    openIndex = legs.length - 1;
    if (visitor && !next) {
      // 匿名来客走完固定站点：在最后一站淡出，之后不再出现
      legs.push({ kind: 'fade', mapId: cur.at.mapId, at: cur.at, dir: 'out', start: now, end: now + PORTAL_FADE_SEC, entryId: entry.id });
      legs.push({ kind: 'offstage', at: cur.at, start: now + PORTAL_FADE_SEC, end: DAY_SECONDS, entryId: entry.id });
      openIndex = -1;
    }
  });
  closeOpen(Number.POSITIVE_INFINITY);
  for (const leg of legs) if (leg.end > DAY_SECONDS) leg.end = DAY_SECONDS;
  const warnings = issues.map((i) => `${i.npcId}${i.entryId ? `.${i.entryId}` : ''}: ${i.detail}`);
  const idle = schedule.idleCircuit;
  let idleCircuit: NpcTimeline['idleCircuit'];
  if (idle) {
    const stops = idle.stops.map((stop, i) => ({ ...stop, map: idle.mapId, ...(i === idle.stops.length - 1 && !stop.dwell ? { activity: 'leave' as const } : {}) }));
    const timeline = compileSchedule({
      npcId: schedule.npcId,
      homeExit: '',
      walkSpeed: speed,
      entries: [{ id: 'idle-circuit', start: 1, stops, noteEn: '', noteZh: '' }],
    }, { planner });
    const end = timeline.legs.find((leg) => leg.kind === 'fade' && leg.dir === 'out')?.start;
    if (end !== undefined && end > 60 && !timeline.issues.length) idleCircuit = { timeline, from: 60, period: end - 60 };
    else warnings.push(...timeline.warnings);
  }
  return { npcId: schedule.npcId, homeExit: schedule.homeExit, homeUnitId, speed, legs, warnings, issues, schedule, idleCircuit };
}

/** 某条时间线上每一次「到家进门」的时刻：自家门口淡出段的起点（当天开头那段在家不算） */
export function homeEntriesOf(timeline: NpcTimeline): Array<{ entryId: string; enterAt: number }> {
  return timeline.legs
    .filter((leg, i): leg is FadeLeg => leg.kind === 'fade' && leg.dir === 'out' && leg.at.mapId === TOWN_MAP && leg.at.anchorId === timeline.homeExit && isAtHomeLeg(timeline.legs[i + 1]))
    .map((leg) => ({ entryId: leg.entryId, enterAt: leg.start }));
}

/** 这一段是不是「在家」（逻辑位置 homeUnitId），而不是匿名来客离场后的 offstage */
export function isAtHomeLeg(leg: TimelineLeg | undefined): leg is OffstageLeg {
  return leg?.kind === 'offstage' && Boolean(leg.unitId);
}

/**
 * 17 位居民的两遍编译（43 号 §14.2：共用一扇门的各户进屋按到达先后排队，每进一人后门冷却 2 秒）：
 * 1. 第一遍把每位居民各自编译一次（互相独立），得到每户每一段回家的「进门时刻」（门口淡出的起点）；
 * 2. 共用一扇门且住户不止一户的（公寓 6 户）按进门时刻排序，同时到的按单元号排；
 *    谁进门时离上一个人不足 2 秒，就给他那一段回家加一条「先到门旁等候位等一下再走到门口」的指令重编；
 * 3. 排在后面的人依次按前一个人重编后的真实进门时刻重新算，所以结果只取决于日程数据，重复编译完全一致。
 * 结果是时间的确定函数：等候是一段站在真实等候位上的 act，不是瞬移，也不改任何出发时刻。
 */
export function compileResidentTimelines(schedules: readonly NpcSchedule[], opts: CompileOptions = {}): Map<string, NpcTimeline> {
  const out = new Map<string, NpcTimeline>();
  const adjusted = { ...opts, staggerByUnit: staggerByDoor(schedules) };
  for (const s of schedules) out.set(s.npcId, compileSchedule(s, adjusted));
  const byDoor = new Map<string, NpcSchedule[]>();
  for (const s of schedules) {
    if (!s.homeExit || !s.homeUnitId) continue;
    byDoor.set(s.homeExit, [...(byDoor.get(s.homeExit) ?? []), s]);
  }
  for (const group of byDoor.values()) {
    if (new Set(group.map((s) => s.homeUnitId)).size < 2) continue;
    const order = (npcId: string): string => {
      const s = group.find((it) => it.npcId === npcId);
      return `${s?.homeUnitNo ?? ''}|${npcId}`;
    };
    const events = group
      .flatMap((s) => homeEntriesOf(out.get(s.npcId)!).map((e) => ({ npcId: s.npcId, entryId: e.entryId, enterAt: e.enterAt })))
      .sort((a, b) => a.enterAt - b.enterAt || (order(a.npcId) < order(b.npcId) ? -1 : 1));
    const waits = new Map<string, DoorWait[]>();
    let lastEnterAt = Number.NEGATIVE_INFINITY;
    for (const ev of events) {
      const notBefore = lastEnterAt + APARTMENT_ENTER_COOLDOWN_SEC;
      if (ev.enterAt >= notBefore - 1e-6) {
        lastEnterAt = ev.enterAt;
        continue;
      }
      const s = group.find((it) => it.npcId === ev.npcId)!;
      const mine = [...(waits.get(ev.npcId) ?? []), { entryId: ev.entryId, waitAnchorId: doorWaitAnchorIdOf(s), notBefore }];
      waits.set(ev.npcId, mine);
      const timeline = compileSchedule(s, { ...adjusted, doorWaits: mine });
      out.set(ev.npcId, timeline);
      const done = homeEntriesOf(timeline).find((e) => e.entryId === ev.entryId);
      lastEnterAt = done ? done.enterAt : notBefore;
    }
  }
  return out;
}

/** 匿名来客的时间线：在 startMinute 到达第一站，走完固定站点后消失 */
export function compileVisitor(template: VisitorTemplate, startMinute: number, instanceId: string): NpcTimeline {
  return compileSchedule({
    npcId: instanceId,
    homeExit: '',
    walkSpeed: 96,
    entries: [{ id: 'visit', start: startMinute, stops: template.stops, noteEn: 'Visiting', noteZh: '来访中' }],
  });
}

// ───────────────────── 查询 ─────────────────────

export interface NpcPlacement {
  kind: 'offstage' | 'walk' | 'act' | 'fade';
  mapId: string | null;
  x: number;
  y: number;
  facing: FacingDir;
  activity?: NpcActivityId;
  seat?: SeatInfo;
  /** 淡入淡出的不透明度 */
  alpha: number;
  /** 行走段：已经沿路线走过的距离（世界单位） */
  walkDistance?: number;
  leg: TimelineLeg;
  legIndex: number;
  entryId: string;
  circuitKey?: string;
}

function legIndexAt(timeline: NpcTimeline, tSec: number): number {
  const legs = timeline.legs;
  let lo = 0;
  let hi = legs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (legs[mid].start <= tSec) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function routeFacing(pts: readonly Vec2[], d: number, fallback: FacingDir): FacingDir {
  if (pts.length < 2) return fallback;
  let prev = pts[0];
  let acc = 0;
  for (let i = 1; i < pts.length; i++) {
    const seg = Math.hypot(pts[i].x - prev.x, pts[i].y - prev.y);
    if (acc + seg >= d && seg > 0.001) {
      const dx = pts[i].x - prev.x;
      const dy = pts[i].y - prev.y;
      return Math.abs(dx) >= Math.abs(dy) * 0.85 ? (dx >= 0 ? 'right' : 'left') : dy < 0 ? 'up' : 'down';
    }
    acc += seg;
    prev = pts[i];
  }
  return fallback;
}

/** 某一时刻（当日秒数，可超出一天以处理跨夜）居民在哪里、在做什么 */
export function placementAt(timeline: NpcTimeline, tSecRaw: number): NpcPlacement {
  const day = Math.floor(tSecRaw / DAY_SECONDS);
  const tSec = tSecRaw - day * DAY_SECONDS;
  // 时间线之前（例如借调刚淡入的 0.6 秒）：按第一段的开头处理
  const index = tSecRaw < 0 ? 0 : legIndexAt(timeline, tSec);
  const none: OffstageLeg = { kind: 'offstage', at: { mapId: TOWN_MAP, anchorId: timeline.homeExit, x: 0, y: 0 }, start: 0, end: DAY_SECONDS, entryId: 'none' };
  const leg: TimelineLeg = timeline.legs[index] ?? none;
  const idle = timeline.schedule.idleCircuit;
  const circuit = timeline.idleCircuit;
  if (idle && circuit && leg.kind === 'act' && leg.mapId === idle.mapId &&
      leg.activity === idle.activity && leg.at.anchorId === idle.stops[0]?.at) {
    const start = leg.start + idle.after;
    const cycle = Math.floor((tSec - start) / circuit.period);
    if (cycle >= 0 && start + (cycle + 1) * circuit.period + 5 <= leg.end) {
      const position = placementAt(circuit.timeline, circuit.from + tSec - start - cycle * circuit.period);
      return { ...position, entryId: leg.entryId, circuitKey: `${index}.${cycle}.${position.legIndex}` };
    }
  }
  switch (leg.kind) {
    case 'offstage':
      return { kind: 'offstage', mapId: null, x: leg.at.x, y: leg.at.y, facing: 'down', alpha: 1, leg, legIndex: index, entryId: leg.entryId };
    case 'walk': {
      const d = leg.speed * (tSec - leg.start);
      const pos = pointOnRoute(leg.pts, Math.min(d, Number.MAX_SAFE_INTEGER));
      return { kind: 'walk', mapId: leg.mapId, x: pos.x, y: pos.y, facing: routeFacing(leg.pts, d, 'down'), alpha: 1, walkDistance: Math.max(0, d), leg, legIndex: index, entryId: leg.entryId };
    }
    case 'fade': {
      const k = Math.max(0, Math.min(1, (tSec - leg.start) / Math.max(0.001, leg.end - leg.start)));
      return { kind: 'fade', mapId: leg.mapId, x: leg.at.x, y: leg.at.y, facing: leg.dir === 'out' ? 'up' : 'down', alpha: leg.dir === 'out' ? 1 - k : k, leg, legIndex: index, entryId: leg.entryId };
    }
    case 'sit': {
      const k = Math.max(0, Math.min(1, (tSec - leg.start) / Math.max(0.001, leg.end - leg.start)));
      return {
        kind: 'act', mapId: leg.mapId, x: leg.from.x + (leg.at.x - leg.from.x) * k, y: leg.from.y + (leg.at.y - leg.from.y) * k,
        facing: leg.facing, activity: leg.activity, seat: leg.seat, alpha: 1, leg, legIndex: index, entryId: leg.entryId,
      };
    }
    default:
      return { kind: 'act', mapId: leg.mapId, x: leg.at.x, y: leg.at.y, facing: leg.facing, activity: leg.activity, seat: leg.seat, alpha: 1, leg, legIndex: index, entryId: leg.entryId };
  }
}

/** 下一时段的出发 / 到达信息（居民手册与联系人用） */
export function nextEntryOf(timeline: NpcTimeline, tSec: number): { startSec: number; noteEn: string; noteZh: string } | null {
  for (const entry of timeline.schedule.entries) {
    if (entry.start * 60 > tSec) return { startSec: entry.start * 60, noteEn: entry.noteEn, noteZh: entry.noteZh };
  }
  return null;
}

/** 当前时段的说明 */
export function entryNoteOf(timeline: NpcTimeline, tSec: number): { noteEn: string; noteZh: string } {
  const t = ((tSec % DAY_SECONDS) + DAY_SECONDS) % DAY_SECONDS;
  const entry = timeline.schedule.entries.find((e) => e.id === placementAt(timeline, t).entryId);
  return entry ? { noteEn: entry.noteEn, noteZh: entry.noteZh } : { noteEn: 'Resting', noteZh: '休息中' };
}

/** 某位居民在 [fromSec, toSec) 里是否会出现在这张地图上（场景进入时决定要为谁建时间线） */
export function touchesMap(timeline: NpcTimeline, mapId: string, fromSec: number, toSec: number): boolean {
  for (const leg of timeline.legs) {
    if (leg.start >= toSec) break;
    if (leg.end > fromSec && leg.kind !== 'offstage' && leg.mapId === mapId) return true;
  }
  return false;
}
