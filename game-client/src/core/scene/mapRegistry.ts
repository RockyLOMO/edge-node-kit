import { plainMapPortal } from '../../../../shared/save/portals';
import { FIRST_HOME_POINTS } from '../home/homeStarterLayout';
/**
 * 统一地图注册表、双向成对门户转换服务（PortalTransition）与有向门禁（DirectedGate）。
 * 零 DOM 依赖（Doc 38 §3.1 / §3.4 / §15.3 / §16.5 + 采纳建议 #4 + 59 号 §3.1「门禁」行）。
 *
 * 保证：
 * - 进入小屋永远落在玄关门内安全站点（非客厅），初始镜头对准玄关；
 * - 进入超市永远落在入口门内，离开超市永远经出口门回到小镇超市出口门前（绝不直接回小屋）；
 * - 进入银行永远落在银行入口门内，离开回小镇银行门口；
 * - 进入公交公司永远落在入口大门内，离开回小镇公交公司门口；室内的车库门与小镇车库成对（48 号 §3.1）；
 * - 来源上下文绑定 characterId，切换角色自动清理防串号；
 * - 门户的门前站位 / 门槛从各地图的实体几何注册表读（57 号 R6：手工表只做登记来源，核心不留第二份坐标），
 *   注册表还没登记的端点（只剩小屋前门的站位 / 门槛——小屋的注册表随布局重建）暂时手写并由 auditPortalAnchors 列出；
 * - 门禁核心只做通用判定：线段与门禁线的几何、关门、宠物门外等待、员工门的员工权限；
 *   领域条件（通行者要满足什么）和各家店自己的文案由地点的通行策略登记（gatePolicy/*.ts，59 号 F01），
 *   核心不认识任何一家店的业务，也没有内置的店名文案。门禁运行态（关着的门、版本）按地图分开；
 *   员工权限只认这道门所在地图自己的策略——超市职员过不了银行的员工门（59 号 §3.1）。
 */
import type { FacingDir } from '../types';
import type { Vec2 } from '../home/roomNav';
import { GARDEN, HOME_WORLD_MAX_X, ROOM_H } from '../home/room';
import type { SceneExposure, SceneExposureDef } from './contracts';
import { buildBankEntityRegistry } from './bank/bankSceneDef';
import { BUS_DEPOT_SEED } from './bus_company/busContracts';
import { BUS_COMPANY_ARRIVALS, BUS_COMPANY_FLOOR, BUS_COMPANY_PORTALS, BUS_COMPANY_SCENE_DEF, buildBusCompanyEntityRegistry } from './bus_company/busCompanySceneDef';
import { MARKET_PORTAL_POINTS } from './supermarket/marketLayout';
import { MARKET_SCENE_DEF, buildMarketEntityRegistry } from './supermarket/marketCatalog';
import { BOUTIQUE_ARRIVAL, BOUTIQUE_FLOOR, BOUTIQUE_PORTAL, BOUTIQUE_SCENE_DEF, buildBoutiqueEntityRegistry } from './boutique/boutiqueMap';
import { BEAUTY_ARRIVALS, BEAUTY_FLOOR, BEAUTY_PORTALS, BEAUTY_SALON_SCENE_DEF, buildBeautyEntityRegistry } from './hair_salon/beautyMap';
import { TOWN_BUILDINGS, TOWN_WORLD_H, TOWN_WORLD_W, buildingBaseY } from './town/townLayout';
import { TOWN_MAP_ID, buildTownEntityRegistry } from './town/townSceneDef';
import type { EntityGeometryRegistry } from './entityRegistry';
import type { PortalReturnTarget } from './navigation/portalReturn';
import { BANK_GATE_POLICY } from './gatePolicy/bank';
import { BUS_COMPANY_GATE_POLICY } from './gatePolicy/busCompany';
import { MARKET_GATE_POLICY } from './gatePolicy/market';

export type MapAxis = 'x' | 'xy';
export type NavCornerLayout = 'bottomCorners' | 'fourCorners';
/**
 * 角色通行身份（43 号 §11.3）：规划、平滑、到达、门禁都按同一身份判定。
 * 玩家 / 宠物走各自的 walker；NPC 分普通行人（顾客、访客、镇上居民）和各家的员工。
 * 哪些身份是员工由地点的通行策略登记（GatePolicy.staffProfiles），核心不写死名单（59 号 F01）。
 */
export type ActorPassProfile = 'player' | 'npc_pedestrian' | 'pet' | (string & Record<never, never>);

/**
 * 57 号 R6：成对门户的门前站位 / 门槛不再在核心里手写第二份坐标，而是绑定到实体几何注册表里那张地图的实例锚点
 * （各地图的 build<Scene>EntityRegistry() 从同一份手工表登记的 portal / approach 锚点，经 queryMapAnchors 读出来）。
 * 手工表（MARKET_SCENE_DEF.portals、BANK_ANCHORS、BUS_COMPANY_PORTALS、BEAUTY_PORTALS、TOWN_BUILDINGS 的门）只做登记来源。
 */
export interface PortalAnchorRef {
  readonly registry: true;
  readonly instanceId: string;
  readonly anchorId: string;
}

/**
 * 门户端点的写法：绑到注册表锚点（从注册表读），或者核心自己的手写坐标——
 * 只用于注册表还没登记这个锚点的门户（小屋前门的站位 / 门槛），auditPortalAnchors 把它们列为 unbound。
 */
export type PortalEndpoint = PortalAnchorRef | Vec2;

/** 把一个端点绑到这张地图实体注册表里的某个实例锚点 */
export const fromRegistry = (instanceId: string, anchorId: string): PortalAnchorRef => ({ registry: true, instanceId, anchorId });

const isRegistryRef = (endpoint: PortalEndpoint): endpoint is PortalAnchorRef => 'registry' in endpoint;

export interface PairedPortalDef {
  readonly id: string;
  readonly mapId: string;
  readonly direction: 'enter' | 'exit' | 'both';
  readonly targetMapId: string;
  readonly targetPortalId: string;
  /** 门前站位（走到门口的那一点）：绑定了注册表锚点的门户从注册表读（见 PortalEndpoint） */
  readonly approach: Vec2;
  /** 门槛（过门的那一点）：同上 */
  readonly threshold: Vec2;
  readonly arrival: {
    readonly point: Vec2;
    readonly facing: FacingDir;
    readonly zoneId: string;
    readonly petPoint: Vec2;
  };
  readonly policyId?: string;
  readonly en: string;
  readonly zh: string;
}

/** 核心的手工登记条目：门户的 approach / threshold 还是「注册表引用或手写坐标」的写法，bindPortal 才解析成 PairedPortalDef */
export interface PairedPortalSpec extends Omit<PairedPortalDef, 'approach' | 'threshold'> {
  readonly approach: PortalEndpoint;
  readonly threshold: PortalEndpoint;
}

export interface MapSpec extends Omit<MapDescriptor, 'portals'> {
  readonly portals: readonly PairedPortalSpec[];
}

export interface MapDescriptor {
  readonly id: string;
  readonly en: string;
  readonly zh: string;
  readonly axes: MapAxis;
  readonly navLayout: NavCornerLayout;
  /** 室内有效楼面面积（世界平方单位，用于 §16.5 BuildingScaleResolver 计算小镇外部建筑体量） */
  readonly usableFloorArea: number;
  /** 50 号 §9：这张地图看不看得到天（indoor / outdoor / mixed）；每张地图都必须登记，见 auditWeatherExposure */
  readonly sky: SceneExposureDef;
  readonly defaultEntrancePortalId: string;
  readonly portals: readonly PairedPortalDef[];
}

/** 门禁的种类。staff_only / restroom 的规则是通用的（核心判）；one_way_entry / checkout_exit 要满足什么由地图的通行策略决定 */
export type DirectedGateKind = 'one_way_entry' | 'checkout_exit' | 'staff_only' | 'restroom';

/**
 * 这一类门禁光靠核心的通用规则判不了（要不要推车、要不要放行许可都是地点的事）：
 * 这张地图的通行策略没有为这类门登记规则（没登记策略，或策略的 rules 里没有这一类）时，这类门谁都不放行——不默默放行（59 号）。
 * 要「谁都能过」也得显式写一条空规则组 rules: { one_way_entry: [] }。
 */
const POLICY_REQUIRED_KINDS: ReadonlySet<DirectedGateKind> = new Set<DirectedGateKind>(['one_way_entry', 'checkout_exit']);

export interface DirectedGateDef {
  readonly id: string;
  readonly mapId: string;
  readonly kind: DirectedGateKind;
  /** 门禁分界线的轴与阈值，用于判断穿越方向 */
  readonly axis: 'x' | 'y';
  readonly linePos: number;
  /** 可选斜率（dx/dy 或 dy/dx）：沿门线中点 (spanMin+spanMax)/2 线性偏移 */
  readonly slant?: number;
  readonly spanMin: number;
  readonly spanMax: number;
  /** 允许通行的方向：+1 表示坐标增大方向，-1 表示坐标减小方向，0 表示双向（受权限限制） */
  readonly allowedDir: 1 | -1 | 0;
  /** 宠物是否禁止通行（员工仓库门、卫生间门对宠物不可通行，宠物自动停在门外合法等待锚点） */
  readonly blockPet?: boolean;
  readonly petWaitAnchor?: Vec2;
  /** 被拦下时的提示（员工门）：省略时用这张地图通行策略登记的员工区说法，再没有就用核心的通用说法 */
  readonly messageEn?: string;
  readonly messageZh?: string;
  /** 玩家是否被拦：员工区默认拦顾客；职员后台通道等只拦玩家的门禁照此配置 */
  readonly blockPlayer?: boolean;
  /**
   * 员工区在门禁线的哪一侧（沿 axis）：+1 = 坐标更大的一侧，-1 = 更小的一侧。
   * 省略时按「仓库在东侧、后台通道在上侧」取默认：axis='x' → +1，axis='y' → -1。
   */
  readonly inside?: 1 | -1;
  /** A dedicated room may differ from the width of its doorway. Null marks a door with no restricted room. */
  readonly restrictedBounds?: WorldRect | null;
  /** Extra side clearance required in this door opening after the moving body's radius. */
  readonly openingClearance?: number;
  /** 男女分卫专属性别限制（仅约束玩家进门方向）：男卫 'men'、女卫 'women'；策略在 domain state.playerGender 读取 */
  readonly restroomGender?: 'men' | 'women';
}

/**
 * 门禁判定用的通行者上下文（场景 / 仿真器 / 单测传进来的那一份；43 号起的签名，保持不变）。
 * 核心只认识 actorKind / profile / role / permit 四个字段；其余字段是领域通行状态——核心不解释，
 * 原样放进 GateActorContext.state 转交这张地图的通行策略（由策略模块自己读，例如 gatePolicy/market.ts）。
 * role 是调用方（场景）替玩家声明的身份；NPC 不在这里声明员工——NPC 是不是员工只看它的通行身份在这道门
 * 所在地图的策略里有没有登记（npcGateContext 只带 profile，59 号 §3.1「不能挪用另一店在岗员工」）。
 */
export interface GateCheckContext {
  readonly actorKind: 'player' | 'pet' | 'npc';
  /** NPC 的通行身份：顾客进不了员工区，员工可以走员工通道；省略时按 actorKind 取默认 */
  readonly profile?: ActorPassProfile;
  readonly role?: 'customer' | 'employee';
  /** 地点发放的通行许可（59 号）：没有领域状态的调用方直接给这一个字段；策略按需读取 */
  readonly permit?: boolean;
  readonly actorRadius?: number;
  readonly [domainState: string]: unknown;
}

/**
 * 通行策略看到的通行者（59 号 §3.1 门禁行要求的参数：actor、map、实体、角色 / 权限、许可、门状态、方向）。
 * 由核心从 GateCheckContext 整理出来，策略只读。
 */
export interface GateActorContext {
  readonly actorKind: 'player' | 'pet' | 'npc';
  /** NPC 的通行身份（玩家、宠物没有） */
  readonly profile?: ActorPassProfile;
  /** 这道门所在的地图 */
  readonly map: string;
  /** 门禁实体：57 号实体体系里的这道门（id 就是门禁 ID，kind 是门禁种类） */
  readonly entity: { readonly id: string; readonly kind: DirectedGateKind };
  /**
   * 这道门下的有效角色：调用方声明为员工，或者通行身份是这道门所在地图的通行策略登记的员工身份 → employee，其余 customer。
   * 与 permission 同值（策略规则按哪一个判都一样）；别家店的员工身份在这家店的门下是 customer。
   */
  readonly role: 'customer' | 'employee';
  /** 核心判定的有效权限（只看这张图自己的策略登记的员工身份，不看别家店的）：声明为员工，或通行身份是本店登记的员工 */
  readonly permission: 'customer' | 'employee';
  /** 地点发放的通行许可（调用方直接给的通用字段；旧调用方把许可平铺在 state 里，由策略自己读） */
  readonly permit?: boolean;
  /** 领域通行状态：调用方放在上下文里的其余字段，核心不解释 */
  readonly state: Readonly<Record<string, unknown>>;
  /** 门状态：这道门此刻开不开（setGateOpen） */
  readonly gateOpen: boolean;
  /** 穿越方向：+1 沿轴坐标增大，-1 减小 */
  readonly direction: 1 | -1;
  /** 是不是逆行：与门禁允许的方向相反（allowedDir 为 0 的双向门永远不算逆行） */
  readonly reverse: boolean;
}

/**
 * 核心自己的通用拒绝原因。地点的通行策略可以给自己的业务原因（任意字符串，由策略模块定义），核心不列举、也不解释它们。
 */
export type GateDenyCode = 'NO_REVERSE' | 'STAFF_ONLY' | 'PET_WAIT_OUTSIDE' | 'GATE_CLOSED' | 'NO_POLICY';

export interface GateResult {
  readonly allowed: boolean;
  readonly code?: GateDenyCode | (string & Record<never, never>);
  readonly messageEn?: string;
  readonly messageZh?: string;
  readonly petWaitAnchor?: Vec2;
}
/** 43 号起的导出名：门禁判定的结果 */
export type GateCheckResult = GateResult;

/** 一条领域规则：看这道门和这位通行者，给出拒绝结果；不适用返回 null（交给下一条规则） */
export type GateRule = (gate: DirectedGateDef, ctx: GateActorContext) => GateResult | null;

/**
 * 一张地图的通行策略（59 号 F01）：纯数据 + 谓词函数，由地点自己的模块提供并登记（registerGatePolicy）。
 * 核心按它判「谁能过哪类门」，自己不知道任何一家店的业务。
 */
export interface GatePolicy {
  /** 这条策略管哪张地图 */
  readonly mapId: string;
  /**
   * 这家店的员工通行身份（npcProfileFor 给出的 profile）：这些身份能过这家店的员工门、进这家店的员工区。
   * 只对这张地图自己的门生效——超市的职员身份过不了银行的员工门（59 号 §3.1）。
   */
  readonly staffProfiles?: readonly ActorPassProfile[];
  /** 员工门拦人时这家店自己的说法（门禁定义上没写文案时用） */
  readonly staffOnlyMessage?: { readonly messageEn: string; readonly messageZh: string };
  /** Optional map-issued evacuation permission. Evaluated only outward, after door and pet safety checks. */
  readonly staffEvacuation?: (gate: DirectedGateDef, actor: GateActorContext) => boolean;
  /**
   * 各类门禁的领域规则，按顺序判，第一条命中的拒绝就是结果；都不命中放行。核心的通用规则（关门 / 宠物 / 员工权限）先判。
   * one_way_entry / checkout_exit 必须在这里登记规则组（空组 = 这家店声明谁都能过），否则这类门谁都不放行。
   */
  readonly rules?: Readonly<Partial<Record<DirectedGateKind, readonly GateRule[]>>>;
}

// ───────────────────── 核心的通用说法（不含任何一家店的业务） ─────────────────────

const TEXT_GATE_CLOSED = {
  messageEn: 'This gate is closed right now.',
  messageZh: '这道门现在关着，等一下再过吧。',
};
const TEXT_PET_WAIT = {
  messageEn: 'Your pet will wait right outside the door.',
  messageZh: '小宠物会乖乖在门外等你出来哦！',
};
/** 员工门拦人、门上没写文案、这张地图也没登记说法时的通用提示 */
const TEXT_STAFF_ONLY = {
  messageEn: 'This area is for staff only.',
  messageZh: '这里是员工区，只有员工可以进哦。',
};

// ───────────────────── 门禁运行态（每张地图一份；默认全开） ─────────────────────

interface GateRuntimeState {
  /** 关着的门禁 ID */
  readonly closed: Set<string>;
  /** 这张地图的门禁版本：门禁开关、通行策略变化都 +1（按图缓存的路线用它） */
  revision: number;
}

/** 不带地图的开关（43 号的调用方式）记在这一格，按门禁 ID 对所有地图生效 */
const ALL_MAPS = '';

const gateStates = new Map<string, GateRuntimeState>();
/** 全局门禁版本：任何一张地图的门禁状态或策略变了都 +1（路线缓存键与在途路线重规划用它） */
let gateRevision = 0;

function gateStateOf(mapId: string): GateRuntimeState {
  let state = gateStates.get(mapId);
  if (!state) gateStates.set(mapId, (state = { closed: new Set(), revision: 0 }));
  return state;
}

const isClosedIn = (mapId: string, gateId: string): boolean => gateStates.get(mapId)?.closed.has(gateId) ?? false;

/** 通行规则变了（策略登记 / 撤销）：这张地图的版本 +1，按图缓存的路线作废、在途路线重新规划 */
function invalidateGates(mapId: string): void {
  gateStateOf(mapId).revision++;
  gateRevision++;
}

/**
 * 开关一道门禁：关闭后对所有角色生效；版本号变化让路线缓存失效、在途路线重新规划。
 * 带地图：只关这张图的这道门（只改这张图的版本）；不带地图（43 号的调用方式）：按门禁 ID 对所有地图生效。
 */
export function setGateOpen(gateId: string, open: boolean, mapId?: string): void {
  const state = gateStateOf(mapId ?? ALL_MAPS);
  // 已经在想要的状态就不动（43 号 R04：把「本来就没关」误判成「已经是关的」会导致永远关不上）
  const wasClosed = state.closed.has(gateId);
  if (wasClosed === !open) return;
  if (open) state.closed.delete(gateId);
  else state.closed.add(gateId);
  state.revision++;
  gateRevision++;
}

/** 这道门此刻开不开：不带地图只看全局开关；带地图再看这张图自己的开关 */
export function isGateOpen(gateId: string, mapId?: string): boolean {
  if (isClosedIn(ALL_MAPS, gateId)) return false;
  return mapId === undefined || !isClosedIn(mapId, gateId);
}

/**
 * 门禁状态版本（路线缓存键的一部分）：
 * - 不带地图：全局版本，任何一张图变了都变（43 号起路线缓存与在途路线用的就是它）；
 * - 带地图：这张图自己的有效版本 = 这张图的开关 / 策略变化次数 + 不带地图的开关次数（那种开关对所有地图生效）。
 *   别的图自己的变化不会算进来：关超市的门不会让银行的缓存作废。
 */
export function currentGateRevision(mapId?: string): number {
  if (mapId === undefined) return gateRevision;
  return (gateStates.get(ALL_MAPS)?.revision ?? 0) + (gateStates.get(mapId)?.revision ?? 0);
}

/** 某张地图此刻的门禁运行态（诊断与单测用）：这张图自己关着的门禁和它的有效版本；不带地图看全局那一格 */
export function gateStateSnapshot(mapId?: string): { readonly closed: readonly string[]; readonly revision: number } {
  const state = gateStates.get(mapId ?? ALL_MAPS);
  return { closed: state ? [...state.closed] : [], revision: currentGateRevision(mapId) };
}

/** 恢复默认（全部打开；测试与切换角色时用）。带地图只恢复这一张图自己的开关，不动别的图和全局开关 */
export function resetGateState(mapId?: string): void {
  if (mapId !== undefined) {
    const own = gateStates.get(mapId);
    if (!own?.closed.size) return;
    own.closed.clear();
    own.revision++;
    gateRevision++;
    return;
  }
  let changed = false;
  for (const state of gateStates.values()) {
    if (!state.closed.size) continue;
    state.closed.clear();
    state.revision++;
    changed = true;
  }
  if (changed) gateRevision++;
}

// ───────────────────── 通行策略登记（59 号 §3.1 门禁行） ─────────────────────

const gatePolicies = new Map<string, GatePolicy>();
/**
 * 各家店通行策略登记的员工通行身份的并集。只给通用的员工区掩码用（profileMayEnterStaffArea：某家店的员工身份能进「员工区」这类格子），
 * 门禁放不放人不看它——那要看这道门所在地图自己的策略（isVenueStaffProfile）。
 */
const staffPassProfiles = new Set<ActorPassProfile>();

function collectStaffProfiles(): void {
  staffPassProfiles.clear();
  for (const policy of gatePolicies.values()) for (const profile of policy.staffProfiles ?? []) staffPassProfiles.add(profile);
}

/** 这个通行身份是不是某家店登记过的员工身份（任何一家店的都算）：只用于通用的员工区掩码，不用于某一道门的放行 */
export function isStaffPassProfile(profile: ActorPassProfile): boolean {
  return staffPassProfiles.has(profile);
}

/**
 * 这个通行身份在这张地图上算不算员工（59 号 §3.1「员工权限按工作地……不能挪用另一店在岗员工」）：
 * 只看这张地图自己的通行策略登记的员工身份；没登记策略的地图谁都不算，能过员工门的只有调用方明确声明为员工的人。
 */
export function isVenueStaffProfile(mapId: string, profile: ActorPassProfile | undefined): boolean {
  return profile !== undefined && (gatePolicyOf(mapId)?.staffProfiles?.includes(profile) ?? false);
}

/** 登记一张地图的通行策略（重复登记同一条是空操作；换一条会让这张图的门禁版本 +1） */
export function registerGatePolicy(policy: GatePolicy): void {
  if (gatePolicies.get(policy.mapId) === policy) return;
  gatePolicies.set(policy.mapId, policy);
  collectStaffProfiles();
  invalidateGates(policy.mapId);
}

/** 撤销一张地图的通行策略（地点卸载、单测清理）：之后这张图的受管控门禁谁都不放行 */
export function unregisterGatePolicy(mapId: string): boolean {
  if (!gatePolicies.delete(mapId)) return false;
  collectStaffProfiles();
  invalidateGates(mapId);
  return true;
}

export function gatePolicyOf(mapId: string): GatePolicy | undefined {
  return gatePolicies.get(mapId);
}

/** 此刻登记着的全部通行策略（诊断与单测用） */
export function registeredGatePolicies(): readonly GatePolicy[] {
  return [...gatePolicies.values()];
}

/*
 * 三家现有店铺的通行策略由它们自己的模块提供（gatePolicy/market.ts、gatePolicy/bank.ts、gatePolicy/busCompany.ts），
 * 在这里登记：每个判门禁的调用方都先加载 mapRegistry，所以策略一定先于第一次判定登记好。
 * 核心只知道「这张图有一条策略」；策略里的条件、文案、员工身份都在策略模块里。
 */
registerGatePolicy(MARKET_GATE_POLICY);
registerGatePolicy(BANK_GATE_POLICY);
registerGatePolicy(BUS_COMPANY_GATE_POLICY);

/** The half-open convention preserves one crossing when a route ends exactly on the seam. */
function gateIntersection(gate: DirectedGateDef, from: Vec2, to: Vec2): { direction: 1 | -1; cross: number } | null {
  const slant = gate.slant ?? 0;
  const mid = (gate.spanMin + gate.spanMax) / 2;
  const c0 = gate.axis === 'x' ? from.y : from.x;
  const c1 = gate.axis === 'x' ? to.y : to.x;
  const a0 = gate.axis === 'x' ? from.x : from.y;
  const a1 = gate.axis === 'x' ? to.x : to.y;
  const s0 = a0 - (gate.linePos + (c0 - mid) * slant);
  const s1 = a1 - (gate.linePos + (c1 - mid) * slant);
  const before = s0 < 0;
  if (before === (s1 < 0)) return null;
  const t = -s0 / (s1 - s0);
  const cross = c0 + (c1 - c0) * t;
  if (cross < gate.spanMin || cross > gate.spanMax) return null;
  return { direction: before ? 1 : -1, cross };
}

function passesOpening(gate: DirectedGateDef, cross: number, radius: number): boolean {
  if (gate.openingClearance == null) return true;
  const margin = Math.max(0, radius) + gate.openingClearance;
  return cross >= gate.spanMin + margin && cross <= gate.spanMax - margin;
}

export function gateCrossDirection(gate: DirectedGateDef, from: Vec2, to: Vec2, radius = 11): 1 | -1 | 0 {
  const hit = gateIntersection(gate, from, to);
  return hit && passesOpening(gate, hit.cross, radius) ? hit.direction : 0;
}

/** 共享有向门禁判定：A* 寻路、连续移动、点击门与 Portal 共用同一份规则 */
export function evaluateDirectedGate(
  gate: DirectedGateDef,
  from: Vec2,
  to: Vec2,
  ctx: GateCheckContext,
): GateCheckResult {
  const hit = gateIntersection(gate, from, to);
  if (!hit) return { allowed: true };
  const radius = ctx.actorRadius ?? (ctx.actorKind === 'pet' ? 8 : 11);
  if (!passesOpening(gate, hit.cross, radius)) return { allowed: false, code: 'GATE_CLEARANCE' };
  return judgeDirectedGate(gate, hit.direction, ctx);
}

/**
 * 已经确认线段从门宽内穿过了门禁线之后的判定（策略模块的单测可以直接调它，不用摆坐标）。
 * 顺序：关门 → 宠物门外等待（通用）→ 员工门的员工权限（通用）→ 没有策略的受管控门禁不放行 → 这张图的领域规则。
 */
export function judgeDirectedGate(gate: DirectedGateDef, direction: 1 | -1, ctx: GateCheckContext): GateCheckResult {
  const gateOpen = isGateOpen(gate.id, gate.mapId);
  if (!gateOpen) return { allowed: false, code: 'GATE_CLOSED', ...TEXT_GATE_CLOSED };

  // 宠物门禁边界（采纳建议 #4）：拦宠物的门对宠物不可通行，引导宠物在门外等待锚点坐等
  if (ctx.actorKind === 'pet' && gate.blockPet) {
    return { allowed: false, code: 'PET_WAIT_OUTSIDE', ...TEXT_PET_WAIT, petWaitAnchor: gate.petWaitAnchor };
  }

  const policy = gatePolicyOf(gate.mapId);
  const rules = policy?.rules?.[gate.kind];
  const { actorKind, profile, role, permit, ...state } = ctx;
  // 员工权限只认这道门所在地图自己的策略：声明为员工，或通行身份是这家店登记的员工；别家店的员工身份在这里是顾客
  const permission: GateActorContext['permission'] = role === 'employee' || isVenueStaffProfile(gate.mapId, profile) ? 'employee' : 'customer';
  const actor: GateActorContext = {
    actorKind,
    profile,
    map: gate.mapId,
    entity: { id: gate.id, kind: gate.kind },
    role: permission,
    permission,
    permit,
    state,
    gateOpen,
    direction,
    reverse: gate.allowedDir !== 0 && direction !== gate.allowedDir,
  };

  if (gate.kind === 'staff_only') {
    // 员工门：玩家和 NPC 要有员工身份；文案逐个语言回退：门上写的 → 这家店的策略登记的 → 核心的通用说法
    const staffSide = gate.inside ?? (gate.axis === 'x' ? 1 : -1);
    const leaving = direction === -staffSide && policy?.staffEvacuation?.(gate, actor) === true;
    if (actorKind !== 'pet' && actor.permission !== 'employee' && !leaving) {
      return {
        allowed: false,
        code: 'STAFF_ONLY',
        messageEn: gate.messageEn ?? policy?.staffOnlyMessage?.messageEn ?? TEXT_STAFF_ONLY.messageEn,
        messageZh: gate.messageZh ?? policy?.staffOnlyMessage?.messageZh ?? TEXT_STAFF_ONLY.messageZh,
      };
    }
  } else if (POLICY_REQUIRED_KINDS.has(gate.kind) && rules === undefined) {
    // 要靠地点的领域规则才能放行的门（单向闸、出口小门），这张地图的策略没有为这类门登记规则：谁都不放行
    return { allowed: false, code: 'NO_POLICY', ...TEXT_GATE_CLOSED };
  }

  for (const rule of rules ?? []) {
    const denied = rule(gate, actor);
    if (denied) return denied;
  }
  return { allowed: true };
}

/**
 * NPC 通行身份对应的门禁上下文：只带通行身份，不预先声明角色——这位 NPC 在某道门下是不是员工，
 * 由那道门所在地图的通行策略判（超市职员在超市是员工，走到银行的员工门就是顾客）。
 */
export function npcGateContext(profile: ActorPassProfile): GateCheckContext {
  return { actorKind: 'npc', profile };
}

/** 一组门禁对一条折线的判定：返回第一道拦下的门，全部放行返回 null */
export function checkGates(
  gates: readonly DirectedGateDef[],
  from: Vec2,
  path: readonly Vec2[],
  ctx: GateCheckContext,
): GateCheckResult | null {
  let prev = from;
  for (const next of path) {
    for (const gate of gates) {
      const res = evaluateDirectedGate(gate, prev, next, ctx);
      if (!res.allowed) return res;
    }
    prev = next;
  }
  return null;
}

// ───────────────────── 员工区（规划、吸附、到达都用这一份） ─────────────────────

export interface MapBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
}

export interface WorldRect {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

/** 员工区矩形：门禁线往里（inside 一侧）直到地图边界，横向范围就是门宽 */
export function staffRegionOf(gate: DirectedGateDef, bounds: MapBounds): WorldRect | null {
  if (gate.kind !== 'staff_only') return null;
  if (gate.restrictedBounds !== undefined) return gate.restrictedBounds;
  const inside = gate.inside ?? (gate.axis === 'x' ? 1 : -1);
  if (gate.axis === 'x') {
    return inside > 0
      ? { x0: gate.linePos, x1: bounds.maxX, y0: gate.spanMin, y1: gate.spanMax }
      : { x0: bounds.minX, x1: gate.linePos, y0: gate.spanMin, y1: gate.spanMax };
  }
  return inside > 0
    ? { x0: gate.spanMin, x1: gate.spanMax, y0: gate.linePos, y1: bounds.maxY }
    : { x0: gate.spanMin, x1: gate.spanMax, y0: bounds.minY, y1: gate.linePos };
}

/**
 * 这个身份能不能进员工区：某家店的通行策略登记过的员工身份才能（59 号：不写死是哪几家店的谁）。
 * 这是通用的员工区掩码用的并集（npcProfileFor 本来就只在店主自己的地图上给出员工身份，所以并集在这里够用）；
 * 具体某一道门放不放人另由那道门所在地图的策略判（isVenueStaffProfile）。
 */
export function profileMayEnterStaffArea(profile: ActorPassProfile): boolean {
  return isStaffPassProfile(profile);
}

/** 这一点是否落在该身份进不去的员工区里（到达判定：顾客不能「到达」员工区里的锚点） */
export function pointInForbiddenStaffRegion(gates: readonly DirectedGateDef[], pt: Vec2, bounds: MapBounds, profile: ActorPassProfile): boolean {
  if (profileMayEnterStaffArea(profile)) return false;
  for (const gate of gates) {
    const r = staffRegionOf(gate, bounds);
    if (r && pt.x >= r.x0 && pt.x <= r.x1 && pt.y >= r.y0 && pt.y <= r.y1) return true;
  }
  return false;
}

// ───────────────────── 四大沉浸物理地图成对门户契约 ─────────────────────

/**
 * 各地图的实体几何注册表构造器（57 号 M3：每张地图的 build<Scene>EntityRegistry() 从同一份手工表登记全部实例和锚点）。
 * 小屋的注册表随家具布局重建、由 roomSimulation 持有，这里没有它的构造器——小屋门户的端点仍是手写的。
 */
const REGISTRY_BUILDERS: Readonly<Record<string, () => EntityGeometryRegistry>> = {
  'supermarket': buildMarketEntityRegistry,
  'bank': buildBankEntityRegistry,
  'bus_company': buildBusCompanyEntityRegistry,
  'hair_salon': buildBeautyEntityRegistry,
  boutique: buildBoutiqueEntityRegistry,
  'town': buildTownEntityRegistry,
};

const mapRegistries = new Map<string, EntityGeometryRegistry>();

/** 这张地图的实体几何注册表（只读用途：读锚点）：第一次用到才建、建一次留着；没有构造器的地图（小屋）返回 undefined */
export function mapEntityRegistryOf(mapId: string): EntityGeometryRegistry | undefined {
  const cached = mapRegistries.get(mapId);
  if (cached) return cached;
  const build = REGISTRY_BUILDERS[mapId];
  if (!build) return undefined;
  const registry = build();
  mapRegistries.set(mapId, registry);
  return registry;
}

/** 从注册表读一个实例锚点的世界坐标（queryMapAnchors）：这张图没有注册表、或没有这个实例 / 锚点，返回 undefined */
export function registryAnchorPoint(mapId: string, ref: PortalAnchorRef): Vec2 | undefined {
  const hit = mapEntityRegistryOf(mapId)
    ?.queryMapAnchors(mapId)
    .find((entry) => entry.instanceId === ref.instanceId && entry.anchor.id === ref.anchorId);
  return hit ? { x: hit.anchor.point.x, y: hit.anchor.point.y } : undefined;
}

/**
 * 把登记条目绑成门户定义：端点是注册表引用的，第一次读到才解析并缓存（模块加载时不多花钱，走路过门只读 arrival、不碰注册表）。
 * 绑定了却在注册表里找不到的锚点是登记错误：直接抛出，auditPortalAnchors / 单测会把它拦下来。
 */
function bindPortal(spec: PairedPortalSpec): PairedPortalDef {
  const resolved = new Map<PortalAnchorRef, Vec2>();
  const pointOf = (endpoint: PortalEndpoint): Vec2 => {
    if (!isRegistryRef(endpoint)) return endpoint;
    let point = resolved.get(endpoint);
    if (!point) {
      point = registryAnchorPoint(spec.mapId, endpoint);
      if (!point) throw new Error(`门户 ${spec.mapId}:${spec.id} 绑定的注册表锚点不存在：${endpoint.instanceId}#${endpoint.anchorId}`);
      resolved.set(endpoint, point);
    }
    return point;
  };
  return {
    ...spec,
    get approach(): Vec2 {
      return pointOf(spec.approach);
    },
    get threshold(): Vec2 {
      return pointOf(spec.threshold);
    },
  };
}

export const HOME_FIRST_ARRIVAL = {
  ...FIRST_HOME_POINTS,
  facing: 'down' as FacingDir,
  zoneId: 'living',
};

export const HOME_ENTRY_ARRIVAL = {
  point: { x: 720, y: 204 },
  facing: 'down' as FacingDir,
  zoneId: 'entryway',
  petPoint: { x: 676, y: 244 },
};

export const SUPERMARKET_ENTRY_ARRIVAL = {
  point: MARKET_PORTAL_POINTS.entrance.approach,
  facing: 'right' as FacingDir,
  zoneId: 'entrance',
  petPoint: MARKET_PORTAL_POINTS.entrance.pet,
};

/**
 * 小镇各建筑门前的成对门户落点：门前站位和门槛绑到小镇实体注册表里这栋建筑的门锚点（townSceneDef 从 TOWN_BUILDINGS 的门
 * 和 townDoorAnchors 登记），到站落点由建筑门派生（41 号 §9.1「门户与场景同源」）。
 * 主门：站位 = 门前站立锚点（townAnchors 的 door_<id>，就是 doorY），门槛 = 门洞（door_<id> 的 portal 锚点：墙基线上 8，
 *        TOWN_PORTAL_THRESHOLD_LIFT）；
 * 出口门：站位 / 门槛同样绑注册表（57 号 R6：townDoorAnchors 也登记出口门的站位 door_<id>_exit → 实体的 door_exit 锚点，人在门外背对门）。
 */
function townPortal(buildingId: string, exit = false): Pick<PairedPortalSpec, 'approach' | 'threshold' | 'arrival'> {
  const b = TOWN_BUILDINGS.find((it) => it.id === buildingId)!;
  const door = exit ? b.exitDoor! : b.door;
  const base = buildingBaseY(b);
  return {
    approach: fromRegistry(`${TOWN_MAP_ID}:bld_${buildingId}`, exit ? 'door_exit' : 'door'),
    threshold: fromRegistry(`${TOWN_MAP_ID}:bld_${buildingId}`, `door_${buildingId}${exit ? '_exit' : ''}`),
    arrival: { point: { x: door.x, y: base + 62 }, facing: 'down' as FacingDir, zoneId: b.district, petPoint: { x: door.x - 44, y: base + 70 } },
  };
}

export const BANK_ENTRY_ARRIVAL = {
  point: { x: 180, y: 274 },
  facing: 'right' as FacingDir,
  zoneId: 'entrance',
  petPoint: { x: 140, y: 284 },
};

/**
 * 公交公司车库门在小镇一侧的到站落点：车库车辆出入口往里 60（人站在场地里、车库门的西侧）。与 BUS_DEPOT_SEED 同源，
 * 和小镇注册表 town:depot_gate 的 approach 锚点是同一个点（单测核对；站位 / 门槛本身从注册表读）。
 */
const TOWN_DEPOT_DOOR = { x: BUS_DEPOT_SEED.gate.x, y: BUS_DEPOT_SEED.gate.y - 60 };

/** 静态权威地图与双向门户登记（小镇坐标与 M5 大尺度二维小镇同源）；门户端点经 bindPortal 解析后才是 CORE_MAP_REGISTRY */
const MAP_SPECS: readonly MapSpec[] = [
  {
    id: 'home',
    en: 'My Secret House',
    zh: '秘密小屋',
    axes: 'x',
    navLayout: 'bottomCorners',
    usableFloorArea: 1280 * 180, // ~230,400 世界平方单位（住宅基准面积）
    // 50 号：厨房右边的院子（自动门门线 x = 800 往右）在户外，其余五区在室内
    sky: { exposure: 'mixed', outdoorRects: [{ minX: GARDEN.minX, minY: 0, maxX: HOME_WORLD_MAX_X, maxY: ROOM_H }] },
    defaultEntrancePortalId: 'home_front_door',
    portals: [
      {
        id: 'home_front_door',
        mapId: 'home',
        direction: 'both',
        targetMapId: 'town',
        targetPortalId: 'town_to_home',
        approach: { x: 720, y: 186 },
        threshold: { x: 720, y: 146 },
        arrival: HOME_ENTRY_ARRIVAL,
        en: 'Starry Town',
        zh: '去星语小镇',
      },
    ],
  },
  {
    id: 'supermarket',
    en: 'Star Supermarket',
    zh: '星光超市',
    axes: 'xy',
    navLayout: 'bottomCorners',
    usableFloorArea: 1680 * 960, // 大型二维超市，驱动小镇超市外观显著大于住宅（§16.5）
    sky: { exposure: 'indoor' },
    defaultEntrancePortalId: 'market_entry_door',
    portals: [
      {
        id: 'market_entry_door',
        mapId: 'supermarket',
        direction: 'both',
        targetMapId: 'town',
        targetPortalId: 'town_to_supermarket_entry',
        // 站位 / 门槛：超市注册表从 MARKET_SCENE_DEF.portals 的 approachAnchor / thresholdAnchor 登记的两扇门锚点。
        // 入口站位 = 门户的 approachAnchor（MARKET_ANCHORS.entranceSpawn），和进店落点（下面的 arrival）、NPC 门内锚点 m_entry_in 同一个点
        //（57 号起；以前手写成 entranceSpawn 再往门里 16）
        approach: fromRegistry('supermarket:entrance_door', 'approach'),
        threshold: fromRegistry('supermarket:entrance_door', 'portal'),
        arrival: SUPERMARKET_ENTRY_ARRIVAL,
        policyId: 'market_entrance_only',
        en: 'Entrance',
        zh: '超市入口',
      },
      {
        id: 'market_exit_door',
        mapId: 'supermarket',
        direction: 'exit',
        targetMapId: 'town',
        targetPortalId: 'town_to_supermarket_exit',
        approach: fromRegistry('supermarket:exit_door', 'approach'),
        threshold: fromRegistry('supermarket:exit_door', 'portal'),
        arrival: { point: MARKET_PORTAL_POINTS.exit.approach, facing: 'down', zoneId: 'checkout', petPoint: MARKET_PORTAL_POINTS.exit.pet },
        policyId: 'market_checkout_exit',
        en: 'Exit to Town',
        zh: '出口回小镇',
      },
    ],
  },
  {
    id: 'bank',
    en: 'Starlight Bank',
    zh: '星光银行',
    axes: 'x',
    navLayout: 'bottomCorners',
    usableFloorArea: 1620 * 240, // 中大型线性银行大厅（约 1.69× 住宅面积）
    sky: { exposure: 'indoor' },
    defaultEntrancePortalId: 'bank_entry_door',
    portals: [
      {
        id: 'bank_entry_door',
        mapId: 'bank',
        direction: 'both',
        targetMapId: 'town',
        targetPortalId: 'town_to_bank',
        // 站位 / 门槛：银行注册表给 entrance_door 登记的门前站位（BANK_ANCHORS 的 approachX/Y）和门洞（门在墙基线上的位置）
        approach: fromRegistry('bank:entrance_door', 'approach'),
        threshold: fromRegistry('bank:entrance_door', 'portal'),
        arrival: BANK_ENTRY_ARRIVAL,
        en: 'Bank Entrance',
        zh: '银行大门',
      },
      {
        id: 'bank_exit_door',
        mapId: 'bank',
        direction: 'exit',
        targetMapId: 'town',
        targetPortalId: 'town_to_bank',
        approach: fromRegistry('bank:exit_door', 'approach'),
        threshold: fromRegistry('bank:exit_door', 'portal'),
        arrival: { point: { x: 1490, y: 274 }, facing: 'left', zoneId: 'exit', petPoint: { x: 1456, y: 282 } },
        en: 'Exit to Town',
        zh: '离开银行',
      },
    ],
  },
  {
    // 48 号 §3.1：星光公交公司室内（1200×720 二维大厅）。大门 ↔ 小镇公交公司主门；车库门 ↔ 小镇车库
    id: 'bus_company',
    en: 'Starlight Bus Company',
    zh: '星光公交公司',
    axes: 'xy',
    navLayout: 'fourCorners',
    usableFloorArea: BUS_COMPANY_FLOOR.w * BUS_COMPANY_FLOOR.h,
    sky: { exposure: 'indoor' },
    defaultEntrancePortalId: BUS_COMPANY_PORTALS.entry.id,
    portals: [
      {
        id: BUS_COMPANY_PORTALS.entry.id,
        mapId: 'bus_company',
        direction: 'both',
        targetMapId: 'town',
        targetPortalId: BUS_COMPANY_PORTALS.entry.townPortalId,
        // 站位：公交公司注册表给入口大门（bus_entry）登记的 stands[0]，就是 §3.1 的门内站位；门槛 = 同一实体的 portal 锚点
        //（57 号 R6：BUS_COMPANY_PORTALS.entry.threshold 登记在门上；大门朝外那半边的编号共用这组端点）
        approach: fromRegistry('bus_company:bus_entry', 'approach'),
        threshold: fromRegistry('bus_company:bus_entry', 'portal'),
        arrival: { ...BUS_COMPANY_ARRIVALS.entry },
        en: BUS_COMPANY_PORTALS.entry.en,
        zh: BUS_COMPANY_PORTALS.entry.zh,
      },
      {
        // 同一扇大门的出口编号（与银行的出口门同理：离开时用它）
        id: BUS_COMPANY_PORTALS.entry.exitId,
        mapId: 'bus_company',
        direction: 'exit',
        targetMapId: 'town',
        targetPortalId: BUS_COMPANY_PORTALS.entry.townPortalId,
        approach: fromRegistry('bus_company:bus_entry', 'approach'),
        threshold: fromRegistry('bus_company:bus_entry', 'portal'),
        arrival: { ...BUS_COMPANY_ARRIVALS.entry },
        en: 'Exit to Town',
        zh: '出口回小镇',
      },
      {
        id: BUS_COMPANY_PORTALS.depot.id,
        mapId: 'bus_company',
        direction: 'both',
        targetMapId: 'town',
        targetPortalId: BUS_COMPANY_PORTALS.depot.townPortalId,
        approach: fromRegistry('bus_company:exit_to_depot', 'approach'),
        threshold: fromRegistry('bus_company:exit_to_depot', 'portal'),
        arrival: { ...BUS_COMPANY_ARRIVALS.depot },
        en: BUS_COMPANY_PORTALS.depot.en,
        zh: BUS_COMPANY_PORTALS.depot.zh,
      },
    ],
  },
  {
    id: 'town',
    en: 'Starry Town',
    zh: '星语小镇',
    axes: 'xy',
    navLayout: 'fourCorners',
    // 与 townLayout 的世界尺寸同源（43 号扩建后 6600×5000）
    usableFloorArea: TOWN_WORLD_W * TOWN_WORLD_H,
    // 50 号 §9：整座小镇都在户外（建筑立面、屋顶、树、道路、公交站）；屋里是各自的室内地图
    sky: { exposure: 'outdoor' },
    defaultEntrancePortalId: 'town_to_home',
    portals: [
      {
        id: 'town_to_home',
        mapId: 'town',
        direction: 'both',
        targetMapId: 'home',
        targetPortalId: 'home_front_door',
        ...townPortal('home'),
        en: 'My Secret House',
        zh: '我的小屋',
      },
      {
        id: 'town_to_supermarket_entry',
        mapId: 'town',
        direction: 'both',
        targetMapId: 'supermarket',
        targetPortalId: 'market_entry_door',
        ...townPortal('supermarket'),
        en: 'Star Supermarket Entrance',
        zh: '星光超市入口',
      },
      {
        id: 'town_to_supermarket_exit',
        mapId: 'town',
        direction: 'both',
        targetMapId: 'supermarket',
        targetPortalId: 'market_exit_door',
        ...townPortal('supermarket', true),
        en: 'Star Supermarket Exit',
        zh: '星光超市出口',
      },
      {
        id: 'town_to_bank',
        mapId: 'town',
        direction: 'both',
        targetMapId: 'bank',
        targetPortalId: 'bank_entry_door',
        ...townPortal('bank'),
        en: 'Starlight Bank',
        zh: '星光银行',
      },
      {
        // 48 号：小镇公交公司主门 ↔ 室内大门（进门落在门内站位）
        id: BUS_COMPANY_PORTALS.entry.townPortalId,
        mapId: 'town',
        direction: 'both',
        targetMapId: 'bus_company',
        targetPortalId: BUS_COMPANY_PORTALS.entry.id,
        ...townPortal('bus_company'),
        en: 'Starlight Bus Company',
        zh: '星光公交公司',
      },
      {
        // 48 号：小镇车库 ↔ 室内通往车库的门（人在车库场地里、车库门西侧；到站落点由车库门决定）。
        // 站位 / 门槛：小镇注册表的车库门洞实体 town:depot_gate（57 号 R6：室外场地上的 none 实体，带门内站位和门槛）
        id: BUS_COMPANY_PORTALS.depot.townPortalId,
        mapId: 'town',
        direction: 'both',
        targetMapId: 'bus_company',
        targetPortalId: BUS_COMPANY_PORTALS.depot.id,
        approach: fromRegistry('town:depot_gate', 'approach'),
        threshold: fromRegistry('town:depot_gate', 'portal'),
        arrival: {
          point: { ...TOWN_DEPOT_DOOR },
          facing: 'up' as FacingDir,
          zoneId: 'south_home',
          petPoint: { x: TOWN_DEPOT_DOOR.x - 34, y: TOWN_DEPOT_DOOR.y },
        },
        en: 'Bus Depot',
        zh: '公交车库',
      },
      {
        id: BOUTIQUE_PORTAL.targetPortalId,
        mapId: 'town',
        direction: 'both',
        targetMapId: BOUTIQUE_SCENE_DEF.id,
        targetPortalId: BOUTIQUE_PORTAL.id,
        ...townPortal(BOUTIQUE_SCENE_DEF.id),
        en: 'Starry Fashion House',
        zh: '星光时尚馆',
      },
      {
        // 52 号：小镇星光美容院主门 ↔ 室内入口大门
        id: BEAUTY_PORTALS.entry.townPortalId,
        mapId: 'town',
        direction: 'both',
        targetMapId: 'hair_salon',
        targetPortalId: BEAUTY_PORTALS.entry.id,
        ...townPortal('hair_salon'),
        en: 'Starlight Beauty Salon',
        zh: '星光美容院',
      },
    ],
  },
  {
    id: BOUTIQUE_SCENE_DEF.id,
    en: 'Starry Fashion House',
    zh: '星光时尚馆',
    axes: 'xy',
    navLayout: 'fourCorners',
    usableFloorArea: BOUTIQUE_FLOOR.w * BOUTIQUE_FLOOR.h,
    sky: { exposure: 'indoor' },
    defaultEntrancePortalId: BOUTIQUE_PORTAL.id,
    portals: [{
      id: BOUTIQUE_PORTAL.id,
      mapId: BOUTIQUE_SCENE_DEF.id,
      direction: 'both',
      targetMapId: 'town',
      targetPortalId: BOUTIQUE_PORTAL.targetPortalId,
      approach: fromRegistry('boutique:door', 'approach'),
      threshold: fromRegistry('boutique:door', 'portal'),
      arrival: BOUTIQUE_ARRIVAL,
      en: BOUTIQUE_PORTAL.en, zh: BOUTIQUE_PORTAL.zh,
    }],
  },
  {
    id: 'hair_salon',
    en: 'Starlight Beauty Salon',
    zh: '星光美容院',
    axes: 'xy',
    navLayout: 'fourCorners',
    usableFloorArea: BEAUTY_FLOOR.w * BEAUTY_FLOOR.h,
    sky: { exposure: 'indoor' },
    defaultEntrancePortalId: BEAUTY_PORTALS.entry.id,
    portals: [
      {
        id: BEAUTY_PORTALS.entry.id,
        mapId: 'hair_salon',
        direction: 'both',
        targetMapId: 'town',
        targetPortalId: BEAUTY_PORTALS.entry.townPortalId,
        // 站位 / 门槛：美容院注册表给 entry_door 登记的 customerStand 和 BEAUTY_PORTALS 的门槛
        approach: fromRegistry('hair_salon:entry_door', 'approach'),
        threshold: fromRegistry('hair_salon:entry_door', 'portal'),
        arrival: {
          point: { ...BEAUTY_ARRIVALS.entry.point },
          facing: BEAUTY_ARRIVALS.entry.facing,
          zoneId: BEAUTY_ARRIVALS.entry.zoneId,
          petPoint: { ...BEAUTY_ARRIVALS.entry.petPoint },
        },
        en: BEAUTY_PORTALS.entry.en,
        zh: BEAUTY_PORTALS.entry.zh,
      },
      {
        id: BEAUTY_PORTALS.exit.id,
        mapId: 'hair_salon',
        direction: 'exit',
        targetMapId: 'town',
        targetPortalId: BEAUTY_PORTALS.exit.townPortalId,
        approach: fromRegistry('hair_salon:exit_door', 'approach'),
        threshold: fromRegistry('hair_salon:exit_door', 'portal'),
        arrival: {
          point: { ...BEAUTY_PORTALS.exit.approach },
          facing: 'left' as FacingDir,
          zoneId: 'waiting_exit',
          petPoint: { x: BEAUTY_PORTALS.exit.approach.x - 36, y: BEAUTY_PORTALS.exit.approach.y + 18 },
        },
        en: BEAUTY_PORTALS.exit.en,
        zh: BEAUTY_PORTALS.exit.zh,
      },
    ],
  },
];

/**
 * 静态权威地图注册表：门户的 approach / threshold 已绑到各地图的实体几何注册表（57 号 R6，第一次读到才解析）。
 * 门的位置改了（手工表改了）这里自动跟着变，不再手写第二套门前坐标。
 */
export const CORE_MAP_REGISTRY: readonly MapDescriptor[] = MAP_SPECS.map((map) => ({ ...map, portals: map.portals.map(bindPortal) }));

export const MAP_REGISTRY_MAP: ReadonlyMap<string, MapDescriptor> = new Map(
  CORE_MAP_REGISTRY.map((m) => [m.id, m]),
);

export function findPairedPortal(mapId: string, portalId: string): PairedPortalDef | undefined {
  return MAP_REGISTRY_MAP.get(mapId)?.portals.find((p) => p.id === portalId);
}

/** 门户端点审计（57 号 R6）：绑定了注册表的端点都读得到；还剩哪些端点是手写的 */
export interface PortalAnchorAudit {
  /** 每个绑定了注册表锚点的端点都读得到 */
  readonly ok: boolean;
  readonly errors: readonly string[];
  /** 还是手写坐标的端点（注册表没有登记这个锚点的门户），形如 `${map}:${portal}.${approach|threshold}`；各地图装配清单补登记后在这里绑上 */
  readonly unbound: readonly string[];
  /** 从注册表读到的端点个数 */
  readonly resolved: number;
}

export function auditPortalAnchors(): PortalAnchorAudit {
  const errors: string[] = [];
  const unbound: string[] = [];
  let resolved = 0;
  for (const map of MAP_SPECS) {
    for (const portal of map.portals) {
      for (const field of ['approach', 'threshold'] as const) {
        const endpoint = portal[field];
        if (!isRegistryRef(endpoint)) {
          unbound.push(`${map.id}:${portal.id}.${field}`);
          continue;
        }
        if (registryAnchorPoint(map.id, endpoint)) resolved++;
        else errors.push(`Portal ${map.id}:${portal.id}.${field} is bound to a missing registry anchor ${endpoint.instanceId}#${endpoint.anchorId}`);
      }
    }
  }
  return { ok: errors.length === 0, errors, unbound, resolved };
}

/**
 * 从室内某扇门离开后、回到对面地图的成对返回目标（Doc 37 §9.3 portalReturn 的那份记录）：对面的成对门户在哪落点，就回到哪。
 * 场景不要再手写坐标（hairSalon 曾把立面左下角写成门口）：`setPortalReturnTarget(portalReturnTargetOf('hair_salon', portalId)!)`。
 * buildingId 是出发的室内地图；没有这扇门 / 对面没有成对门户返回 null。
 */
export function portalReturnTargetOf(fromMapId: string, fromPortalId: string): PortalReturnTarget | null {
  const src = findPairedPortal(fromMapId, fromPortalId);
  if (!src) return null;
  const dst = findPairedPortal(src.targetMapId, src.targetPortalId);
  if (!dst) return null;
  return { returnScene: dst.mapId, buildingId: src.mapId, x: dst.arrival.point.x, y: dst.arrival.point.y, zoneId: dst.arrival.zoneId };
}

/**
 * 50 号 §9：这张地图看不看得到天。没登记的地图按室内算（不会淋到雨）；
 * mixed 的地图再用 isOutdoorPoint 按点问「这里是不是在户外」。
 */
export function mapExposure(mapId: string): SceneExposure {
  return MAP_REGISTRY_MAP.get(mapId)?.sky.exposure ?? 'indoor';
}

/** 这个世界坐标在不在户外（室内地图永远 false，户外地图永远 true，mixed 按登记的范围） */
export function isOutdoorPoint(mapId: string, x: number, y = 0): boolean {
  const sky = MAP_REGISTRY_MAP.get(mapId)?.sky;
  if (!sky || sky.exposure === 'indoor') return false;
  if (sky.exposure === 'outdoor') return true;
  return Boolean(sky.outdoorRects?.some((r) => x >= r.minX && x <= r.maxX && y >= r.minY && y <= r.maxY));
}

/**
 * 天气暴露登记的自检：每张地图都登记了合法的 exposure；mixed 必须给户外范围、其它两种不能给；
 * 有 SceneDef 的地图（超市、公交公司）里 environment.exposure 必须和注册表一致。
 */
export function auditWeatherExposure(): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  for (const map of CORE_MAP_REGISTRY) {
    const sky = map.sky;
    if (!sky || (sky.exposure !== 'indoor' && sky.exposure !== 'outdoor' && sky.exposure !== 'mixed')) {
      errors.push(`Map ${map.id} has no valid weather exposure (indoor / outdoor / mixed)`);
      continue;
    }
    const rects = sky.outdoorRects ?? [];
    if (sky.exposure === 'mixed' && rects.length === 0) errors.push(`Map ${map.id} is mixed but lists no outdoorRects`);
    if (sky.exposure !== 'mixed' && rects.length !== 0) errors.push(`Map ${map.id} is ${sky.exposure} but lists outdoorRects`);
    for (const r of rects) {
      if (!(r.minX < r.maxX && r.minY < r.maxY)) errors.push(`Map ${map.id} outdoorRect ${r.minX},${r.minY}..${r.maxX},${r.maxY} is empty`);
    }
  }
  for (const def of [MARKET_SCENE_DEF, BUS_COMPANY_SCENE_DEF, BEAUTY_SALON_SCENE_DEF, BOUTIQUE_SCENE_DEF]) {
    if (!MAP_REGISTRY_MAP.has(def.id)) errors.push(`SceneDef ${def.id} is not registered in CORE_MAP_REGISTRY`);
    if (def.environment.exposure !== mapExposure(def.id)) errors.push(`SceneDef ${def.id} exposure ${def.environment.exposure} differs from the map registry (${mapExposure(def.id)})`);
    if ((def.environment.outdoorRects?.length ?? 0) > 0) errors.push(`SceneDef ${def.id} must not list outdoorRects (the map registry owns them)`);
  }
  return { ok: errors.length === 0, errors };
}

/** 建筑外部体量缩放计算器（§16.5 BuildingScaleResolver：以小屋室内面积为基准驱动外部立面宽深，保持统一人物门高） */
export interface BuildingScaleInput {
  readonly interiorMapId?: string;
  readonly plannedFloorArea?: number;
  readonly frontageFactor?: number;
  readonly aspectRatio?: number; // depth / width
  readonly minWidth?: number;
  readonly maxWidth?: number;
}

export function resolveBuildingFootprint(input: BuildingScaleInput): { width: number; depth: number; areaRatio: number } {
  const refArea = MAP_REGISTRY_MAP.get('home')?.usableFloorArea ?? 230_400;
  const interiorArea =
    (input.interiorMapId ? MAP_REGISTRY_MAP.get(input.interiorMapId)?.usableFloorArea : undefined) ??
    input.plannedFloorArea ??
    refArea;
  const areaRatio = Math.max(0.45, interiorArea / refArea);
  const homeFrontage = 240;
  const relative = Math.sqrt(areaRatio);
  const factor = input.frontageFactor ?? 1;
  const rawW = homeFrontage * relative * factor;
  const width = Math.round(Math.max(input.minWidth ?? 176, Math.min(input.maxWidth ?? 520, rawW)));
  const depth = Math.round(Math.max(142, Math.min(260, width * (input.aspectRatio ?? 0.62))));
  return { width, depth, areaRatio };
}

// ───────────────────── 会话/角色绑定门户过渡上下文 ─────────────────────

export interface PortalArrivalContext {
  readonly characterId: string;
  readonly targetMapId: string;
  readonly targetPortalId: string;
  readonly fromMapId: string;
  readonly point: Vec2;
  readonly petPoint: Vec2;
  readonly facing: FacingDir;
  readonly zoneId: string;
}

let pendingArrival: PortalArrivalContext | null = null;
let departureId: string | undefined;

/** 只读检查：到达上下文直到服务端确认后才由目标场景消费。 */
export function portalForDeparture(characterId: string, from: string, to: string): string | undefined {
  if (pendingArrival?.characterId === characterId && pendingArrival.fromMapId === from && pendingArrival.targetMapId === to) return departureId;
  return plainMapPortal(from, to);
}

/** 发起一次合法成对门户转换，记录目标地图到达点与角色归属 */
export function preparePortalTransition(
  characterId: string,
  fromMapId: string,
  fromPortalId: string,
): PortalArrivalContext | null {
  const src = findPairedPortal(fromMapId, fromPortalId);
  if (!src) return null;
  const dst = findPairedPortal(src.targetMapId, src.targetPortalId);
  if (!dst) return null;
  departureId = src.id;
  pendingArrival = {
    characterId,
    targetMapId: dst.mapId,
    targetPortalId: dst.id,
    fromMapId,
    point: { ...dst.arrival.point },
    petPoint: { ...dst.arrival.petPoint },
    facing: dst.arrival.facing,
    zoneId: dst.arrival.zoneId,
  };
  return pendingArrival;
}

/** 目标地图初始化时消费属于当前角色的到达上下文；若无则返回该地图的默认入口到达点 */
export function consumePortalArrival(characterId: string, mapId: string): PortalArrivalContext | null {
  if (pendingArrival && pendingArrival.characterId === characterId && pendingArrival.targetMapId === mapId) {
    const out = pendingArrival;
    pendingArrival = null;
    return out;
  }
  return null;
}

/** 切换角色或退出登录时必须清理门户上下文，防止跨角色串门 */
export function clearPortalTransition(): void {
  pendingArrival = null;
  departureId = undefined;
}

/** 构建期/单测门户图完整自检（§3.4 CI）：双向匹配、无断链、无已删 album 残留、绑定的注册表锚点都读得到 */
export function auditPortalGraph(): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  for (const map of CORE_MAP_REGISTRY) {
    if (map.id === 'album') errors.push('Deleted album map must not exist in CORE_MAP_REGISTRY');
    const defPortal = map.portals.find((p) => p.id === map.defaultEntrancePortalId);
    if (!defPortal) errors.push(`Map ${map.id} missing defaultEntrancePortalId ${map.defaultEntrancePortalId}`);
    for (const p of map.portals) {
      if (p.targetMapId === 'album') errors.push(`Portal ${map.id}:${p.id} still points to deleted album`);
      const target = findPairedPortal(p.targetMapId, p.targetPortalId);
      if (!target) {
        errors.push(`Broken portal ${map.id}:${p.id} -> ${p.targetMapId}:${p.targetPortalId}`);
      } else if (p.direction === 'both' && target.targetMapId !== map.id) {
        errors.push(`Unpaired bidirectional portal ${map.id}:${p.id} <-> ${target.mapId}:${target.id}`);
      }
    }
  }
  // 57 号 R6：绑定了注册表锚点却读不到的端点是登记错误（手写的端点不算错，auditPortalAnchors 另行列出）
  errors.push(...auditPortalAnchors().errors);
  return { ok: errors.length === 0, errors };
}
