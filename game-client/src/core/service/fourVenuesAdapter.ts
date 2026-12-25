import { worldClock } from '../scene/clock/worldClock';
/**
 * 59 号方案（V1，审计修正）：公共场所业务目录与注册。
 *
 * 把 supermarket、bank、hair_salon、bus_company 和 boutique登记到 ServiceRegistry。
 * 这里只写真实存在的数据，逐项对照过源码（59 号 §7.1 业务矩阵）：
 * - 场所：真实的场景 mapId、营业时间（读 shared/clock/worldSchedule.ts 的营业表，不手抄）、双语名（取自各场景自己的标题）；
 * - 岗位：注册的工作岗位——超市 shopping_assistant / stock_clerk / cashier、美容院 wash_assistant / hair_stylist /
 *   makeup_artist、公交 clerk / driver、时尚馆七岗（shared/service/service-contracts.ts 的 VENUE_ROLE_IDS）；银行没有玩家岗位；
 * - 业务 ID 都是真实标识：顾客业务用开始它的权威命令（checkout_purchase / beauty_service_purchase / purchase_bus_pass），
 *   工作任务用工种（jobKind / role / job），银行业务用取号时选的业务（exchange / deposit / withdraw / inquiry）；
 *   每一步的 stepId 就是那一步的权威命令种类；
 * - 站位 / 设施 ID 全部取自场景定义（MARKET_STATIONS、BANK_ANCHORS、BEAUTY_PROPS / BEAUTY_SEATS、
 *   BUS_COMPANY_PROPS / QUEUE_SPOTS / PORTALS），加载时查表，表里没有就直接抛错；
 *   NPC 顾客 / 员工可停驻的世界锚点取自 worldAnchors；
 * - 不写任何金额：工资 / 奖励只来自服务端权威结算回执（领域适配器 / economy），场所数据里没有 defaultRewardCoins；
 * - 队列策略按 59 号 §4.2：银行 ticketed，超市采购 / 收银、美容院打工 single_customer，公交售票 physical_fifo，
 *   补货、公交驾驶 none；
 * - 59 号 §3.3 的字段都在：每项业务带种类（kind）、能承接的岗位（actorRequirements）、转换表（workflowId = venue_task）、
 *   结算适配器（settlementAdapterId = 场所 ID）；每一步带步骤种类、核验器（verificationId = 那一步的权威命令）与
 *   学习证据规格（evidenceSpecId = 这一步真实记录的难度维度，见 scenes/supermarket.ts:886、scenes/hairSalon.ts:1287/1313；
 *   银行与公交不记学习证据，不带）。
 *
 * 不改任何领域规则（班次上限、每班任务数、补货上限、服务目录与定价都在各自的领域模块里）。
 * 公交接送（乘车）发生在小镇地图的公交站（ui/scene/townBusController.ts），站位不在公交公司大厅，所以不登记在这里；
 * 它的生命周期投影在 shared/service/service-contracts.ts 的 BUS_RIDE_STATUS_TO_STAGE。
 * 时尚馆与其他场所共用目录、站位校验和权威结算门禁。
 */
import {
  BEAUTY_ROLE_IDS,
  BEAUTY_ROLES,
  BEAUTY_SERVICE_CATALOG,
  type BeautyRoleId,
  type BeautyServiceEntry,
  type BeautyZone,
} from '../../../../shared/actor/appearance';
import { BUS_CLERK_TASKS, BUS_CLERK_TASKS_PER_SHIFT, BUS_DRIVER_TASKS, BUS_PRODUCTS, BUS_ROUTES } from '../../../../shared/bus_company/bus';
import { BANK_BUSINESS_COMMANDS, commandVenue } from '../../../../shared/clock/worldSchedule';
import {
  VENUE_ROLE_IDS,
  FASHION_ROLE_IDS,
  fashionLearningDimension,
  isRoleId,
  type MarketRoleId,
  type ResourceRef,
  type RoleId,
  type ServiceId,
  type ServiceStepKind,
} from '../../../../shared/service/service-contracts';
import {
  BANK_ANCHORS,
  BANK_DIRECTED_GATES,
  BANK_SERVICES,
  initialBankQueueState,
  issueBankTicket,
  type BankServiceType,
} from '../scene/bank/bankSceneDef';
import {
  BEAUTY_PROPS,
  BEAUTY_PROP_MAP,
  BEAUTY_SALON_SCENE_DEF,
  BEAUTY_SEATS,
  type BeautyPropId,
} from '../scene/hair_salon/beautyMap';
import {
  BUS_COMPANY_PORTALS,
  BUS_COMPANY_PROPS,
  BUS_COMPANY_PROP_MAP,
  BUS_COMPANY_QUEUE_SPOTS,
  BUS_COMPANY_SCENE_DEF,
  type BusCompanyPropId,
} from '../scene/bus_company/busCompanySceneDef';
import { MARKET_SCENE_DEF, MARKET_STATIONS, MARKET_STATION_MAP, type MarketStationId } from '../scene/supermarket/marketCatalog';
import type { SupermarketJobType } from '../scene/supermarket/marketCommerce';
import { DIFFICULTY_DIMENSIONS, type DifficultyDimension } from '../education/difficulty';
import { anchorIdsOf } from '../scene/navigation/worldAnchors';
import {
  CORE_VENUES,
  QUEUE_POLICY_IDS,
  SERVICE_STEP_KINDS,
  SERVICE_WORKFLOW_IDS,
  type CoreVenueId,
  type QueuePolicyId,
  type ServiceDefinition,
  type ServiceKind,
  type ServiceSettlementAdapter,
  type ServiceStepSpec,
  type ServiceWorkflowId,
  type VenueDefinition,
} from './contracts';
import { venueOperatingHours, VISIBLE_TIMING_PRESETS } from './serviceClocks';
import type { ServiceRegistry } from './serviceRuntime';

import { BOUTIQUE_BY_ID, BOUTIQUE_SCENE_DEF } from '../scene/boutique/boutiqueMap';
import { FASHION_POSTS } from './fashionPosts';

export type FourCoreVenueAdapters = Readonly<Record<CoreVenueId, ServiceSettlementAdapter>>;

// ───────────────────── 与领域源码的编译期比对 ─────────────────────

type AssertEqual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/** 超市三岗位 = 场景的 SupermarketJobType（服务端 issue_market_work_task 认的 jobKind） */
export type MarketRolesMatchSceneJobTypes = AssertEqual<MarketRoleId, SupermarketJobType>;
/** 美容院三岗位 = shared/actor/appearance.ts 的 BeautyRoleId（服务端 issue_service_work 认的 role） */
export type SalonRolesMatchAppearanceCatalog = AssertEqual<Extract<RoleId, BeautyRoleId>, BeautyRoleId>;
// 下面两个常量让上面的比对真正参与编译：任何一边改了而另一边没改，这里就编不过
export const MARKET_ROLES_MATCH_SCENE_JOB_TYPES: MarketRolesMatchSceneJobTypes = true;
export const SALON_ROLES_MATCH_APPEARANCE_CATALOG: SalonRolesMatchAppearanceCatalog = true;

// ───────────────────── 真实站位（全部查场景定义，查不到就抛错） ─────────────────────

/**
 * 场所里的一个真实设施 / 站位：§3.3 ResourceRef（场景 mapId + 场景定义里的设施实例 ID + 设施上的锚点 ID）
 * 加上场景自己的双语名。锚点 ID 只在场景定义真有命名锚点时才填（美容院服务椅的 approachAnchorId、公交排队位）；
 * 超市 / 银行的站位只有坐标，没有锚点 ID，就不编一个。
 */
export interface StationSpec extends ResourceRef {
  readonly labelEn: string;
  readonly labelZh: string;
}

function stationOf(
  mapId: string,
  def: { readonly id: string; readonly en: string; readonly zh: string } | undefined,
  what: string,
  anchorId?: string,
): StationSpec {
  if (!def) throw new Error(`${mapId} 的场景定义里没有设施「${what}」`);
  return { mapId, entityId: def.id, ...(anchorId !== undefined ? { anchorId } : {}), labelEn: def.en, labelZh: def.zh };
}

const marketStation = (id: MarketStationId): StationSpec => stationOf('supermarket', MARKET_STATION_MAP.get(id), id);
const bankAnchor = (key: keyof typeof BANK_ANCHORS): StationSpec => stationOf('bank', BANK_ANCHORS[key], key);
const salonProp = (id: BeautyPropId): StationSpec => stationOf('hair_salon', BEAUTY_PROP_MAP.get(id), id);
const busProp = (id: BusCompanyPropId): StationSpec => stationOf('bus_company', BUS_COMPANY_PROP_MAP.get(id), id);

/** 各个场所场景定义里全部真实的设施 / 站位 / 排队位 / 门户 ID（审计与单测用它核对目录里的每个 ID） */
export const REAL_STATION_IDS: Readonly<Record<CoreVenueId, ReadonlySet<string>>> = {
  boutique: new Set(BOUTIQUE_BY_ID.keys()),
  supermarket: new Set(MARKET_STATIONS.map((s) => s.id)),
  bank: new Set(Object.values(BANK_ANCHORS).map((a) => a.id)),
  hair_salon: new Set([...BEAUTY_PROPS.map((p) => p.id), ...Object.values(BEAUTY_SEATS).map((seat) => seat.approachAnchorId)]),
  bus_company: new Set([
    ...BUS_COMPANY_PROPS.map((p) => p.id),
    ...BUS_COMPANY_QUEUE_SPOTS.map((q) => q.id),
    BUS_COMPANY_PORTALS.entry.id,
    BUS_COMPANY_PORTALS.entry.exitId,
    BUS_COMPANY_PORTALS.depot.id,
  ]),
};

/** 各场所真实的场景 mapId（取自各场景定义自己登记的 id） */
export const VENUE_MAP_IDS: Readonly<Record<CoreVenueId, string>> = {
  supermarket: MARKET_SCENE_DEF.id,
  boutique: BOUTIQUE_SCENE_DEF.id,
  bank: BANK_DIRECTED_GATES[0].mapId,
  hair_salon: BEAUTY_SALON_SCENE_DEF.id,
  bus_company: BUS_COMPANY_SCENE_DEF.id,
};

// ───────────────────── 目录的类型 ─────────────────────

/** 真实业务定义：在通用 ServiceDefinition 之上带上可核对的来源字段 */
export interface RealServiceDefinition extends ServiceDefinition {
  readonly venueId: CoreVenueId;
  readonly serviceId: ServiceId;
  /** 登记场所里没有运输类业务（乘车不在大厅办理，见文件头） */
  readonly kind: Exclude<ServiceKind, 'transport'>;
  /** 这项业务会用到的全部权威命令种类（步骤的 stepId 都在其中） */
  readonly commands: readonly string[];
  /** 做这项业务要用到的真实设施 / 站位 */
  readonly stationIds: readonly string[];
  /** 能承接这项业务的岗位（= §3.3 actorRequirements；顾客业务为空） */
  readonly actorRequirements: readonly RoleId[];
  /** 这项业务的队列策略（覆盖或沿用场所默认） */
  readonly queuePolicyId: QueuePolicyId;
}

/** 真实场所定义：在通用 VenueDefinition 之上带上站位与 NPC 世界锚点 */
export interface RealVenueDefinition extends VenueDefinition {
  readonly venueId: CoreVenueId;
  readonly mapId: string;
  /** 用途 → 真实设施 / 站位 */
  readonly stations: Readonly<Record<string, StationSpec>>;
  /** NPC 顾客 / 员工可被租约停驻的世界锚点（worldAnchors 的真实 ID）。公交公司的顾客是虚拟访客，没有 */
  readonly participantAnchorIds: readonly string[];
  /** 物理排队位（公交柜台前 3 个，每处 1 人） */
  readonly queueSpotIds: readonly string[];
  readonly serviceIds: readonly ServiceId[];
}

// ───────────────────── 步骤与命令标签 ─────────────────────

/** 每一步的 stepId 就是那一步的权威命令种类；标签是给界面看的说明文字 */
const COMMAND_LABELS: Readonly<Record<string, { readonly zh: string; readonly en: string }>> = {
  issue_fashion_work: { zh: '接单', en: 'Take an order' },
  advance_fashion_work: { zh: '完成工序', en: 'Finish this step' },
  complete_fashion_work: { zh: '交付', en: 'Deliver' },
  checkout_purchase: { zh: '结账付款', en: 'Checkout and pay' },
  issue_market_work_task: { zh: '接工作任务', en: 'Take the work task' },
  complete_market_work: { zh: '交回工作任务', en: 'Hand in the work' },
  bank_exchange: { zh: '兑换零钱', en: 'Exchange money' },
  bank_deposit: { zh: '存钱', en: 'Save money' },
  bank_withdraw_deposit: { zh: '凭存单取款', en: 'Withdraw deposit' },
  bank_claim_interest: { zh: '领取利息', en: 'Claim interest' },
  beauty_service_purchase: { zh: '选服务并付款', en: 'Choose services and pay' },
  issue_service_work: { zh: '领服务工单', en: 'Take the work order' },
  advance_service_work: { zh: '完成一步服务', en: 'Do one service step' },
  complete_service_work: { zh: '收银结算', en: 'Checkout and settle' },
  purchase_bus_pass: { zh: '买卡 / 充值', en: 'Buy or top up a pass' },
  issue_bus_work_task: { zh: '接工作任务', en: 'Take the work task' },
  complete_bus_work_task: { zh: '交回工作任务', en: 'Hand in the work' },
};

/**
 * 每条权威命令作为步骤时的种类（§3.3 ServiceStepSpec.kind）：
 * - 接单（issue_*）是走位：走到岗位把任务接下，到位由运行层的「进行中」转换把关，不另算一步（required: false）；
 * - 付款 / 交回领薪 / 顾客下单都是结算命令（pay）：在 ready 之后由 settleTask 办，不是到 ready 之前的前提；
 * - 推进美容院工单是核验（verify）：服务端按步骤逐步验收，做完所有步骤才到 ready_checkout。
 */
const COMMAND_STEP_KINDS: Readonly<Record<string, ServiceStepKind>> = {
  issue_market_work_task: 'move',
  issue_service_work: 'move',
  issue_bus_work_task: 'move',
  issue_fashion_work: 'move',
  advance_fashion_work: 'verify',
  complete_fashion_work: 'pay',
  advance_service_work: 'verify',
  checkout_purchase: 'pay',
  complete_market_work: 'pay',
  bank_exchange: 'pay',
  bank_deposit: 'pay',
  bank_withdraw_deposit: 'pay',
  bank_claim_interest: 'pay',
  beauty_service_purchase: 'pay',
  complete_service_work: 'pay',
  purchase_bus_pass: 'pay',
  complete_bus_work_task: 'pay',
};

/**
 * 这一步真实记录的学习证据规格（§3.3 evidenceSpecId = core/difficulty.ts 的难度维度 ID）：
 * 超市收银 / 采购帮手交回工单记 math_checkout、补货记 math_restock（scenes/supermarket.ts:886）；美容院工单推进记
 * english_listen、结算记 math_checkout（scenes/hairSalon.ts:1313 / 1287）；顾客自助结账记 math_checkout
 * （activities/checkoutCounter.ts:426）。银行与公交不记学习证据。
 */
const COMMAND_EVIDENCE_BY_SERVICE: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  shopping_assistant: { complete_market_work: 'math_checkout' },
  cashier: { complete_market_work: 'math_checkout' },
  stock_clerk: { complete_market_work: 'math_restock' },
  checkout_purchase: { checkout_purchase: 'math_checkout' },
  'hair_salon:work': { advance_service_work: 'english_listen', complete_service_work: 'math_checkout' },
};

function commandStep(command: string, station: StationSpec, required = true, evidenceKey = command): ServiceStepSpec {
  const label = COMMAND_LABELS[command];
  const kind = COMMAND_STEP_KINDS[command];
  if (!label || !kind) throw new Error(`目录里引用了没有登记种类 / 标签的命令「${command}」`);
  const evidenceSpecId = COMMAND_EVIDENCE_BY_SERVICE[evidenceKey]?.[command];
  return {
    stepId: command,
    kind,
    labelZh: label.zh,
    labelEn: label.en,
    stationKind: station.entityId,
    ...(station.anchorId !== undefined ? { anchor: { mapId: station.mapId, entityId: station.entityId, anchorId: station.anchorId } } : {}),
    verificationId: command,
    ...(evidenceSpecId !== undefined ? { evidenceSpecId } : {}),
    required,
  };
}

// ───────────────────── 超市 ─────────────────────

const MARKET_ROLES: Readonly<Record<MarketRoleId, { readonly zh: string; readonly en: string }>> = {
  shopping_assistant: { zh: '采购帮手', en: 'Shopping Assistant' },
  stock_clerk: { zh: '补货理货员', en: 'Stock Clerk' },
  cashier: { zh: '收银员', en: 'Cashier' },
};

const MARKET_VENUE_STATIONS = {
  entrance: marketStation('entrance_door'),
  waiting: marketStation('cart_rack'),
  service: marketStation('checkout_counter'),
  pickup: marketStation('pickup_counter'),
  cartReturn: marketStation('cart_return'),
  exit: marketStation('exit_door'),
  warehouseRack: marketStation('warehouse_rack'),
  warehouseTrolley: marketStation('warehouse_trolley'),
} as const;

/** 各岗位在哪做事：采购帮手向阿阳（收银台）交付核验、在打包台交付；补货理货员在员工仓库；收银员守收银台 */
const MARKET_ROLE_STATIONS: Readonly<Record<MarketRoleId, readonly StationSpec[]>> = {
  shopping_assistant: [MARKET_VENUE_STATIONS.service, MARKET_VENUE_STATIONS.pickup],
  stock_clerk: [MARKET_VENUE_STATIONS.warehouseRack, MARKET_VENUE_STATIONS.warehouseTrolley],
  cashier: [MARKET_VENUE_STATIONS.service],
};

/** 各岗位的队列策略（59 号 §4.2：采购 / 收银一次一位顾客，补货没有顾客） */
const MARKET_ROLE_QUEUE: Readonly<Record<MarketRoleId, QueuePolicyId>> = {
  shopping_assistant: 'single_customer',
  stock_clerk: 'none',
  cashier: 'single_customer',
};

// ───────────────────── 银行 ─────────────────────

const BANK_VENUE_STATIONS = {
  entrance: bankAnchor('entranceDoor'),
  ticketKiosk: bankAnchor('ticketKiosk'),
  waiting: bankAnchor('bench1'),
  callScreen: bankAnchor('callScreen'),
  counter1: bankAnchor('counter1'),
  counter2: bankAnchor('counter2'),
  exit: bankAnchor('exitDoor'),
} as const;

/** 取号机的双柜台规则（与 bankSceneDef.ts 的 issueBankTicket 同一条：存取款去 2 号柜台，兑换 / 查询去 1 号；加载时自检一致） */
const bankCounterNoOf = (service: BankServiceType): 1 | 2 => (service === 'deposit' || service === 'withdraw' ? 2 : 1);

// ───────────────────── 美容院 ─────────────────────

const SALON_VENUE_STATIONS = {
  entrance: salonProp('entry_door'),
  reception: salonProp('reception_desk'),
  waiting: salonProp('waiting_bench'),
  checkout: salonProp('checkout_counter'),
  petMat: salonProp('pet_waiting_mat'),
  exit: salonProp('exit_door'),
} as const;

/** 四个服务区各自的服务椅（BEAUTY_SEATS）：场景定义为每张椅子登记了命名锚点 approachAnchorId */
export const SALON_SEAT_BY_ZONE: Readonly<Record<BeautyZone, StationSpec>> = {
  wash: salonSeat('wash'),
  style: salonSeat('style'),
  color: salonSeat('color'),
  makeup: salonSeat('makeup'),
};

function salonSeat(zone: BeautyZone): StationSpec {
  const seat = BEAUTY_SEATS[zone];
  return stationOf('hair_salon', BEAUTY_PROP_MAP.get(seat.id), seat.id, seat.approachAnchorId);
}

/**
 * 一个岗位能做服务目录（shared/actor/appearance.ts 的 BEAUTY_SERVICE_CATALOG）里的哪些服务——
 * 与 game-server/src/hair_salon/beauty.ts 的 roleAllowsService 同一条规则（服务端才是权威，这里只是给客户端列出可选范围；
 * 由 game-server/tests/service/doc59ServiceLifecycle.test.ts 用真实接口逐条核对）。
 */
export function salonServicesForRole(role: BeautyRoleId): readonly BeautyServiceEntry[] {
  return BEAUTY_SERVICE_CATALOG.filter((svc) => {
    if (role === 'wash_assistant') return svc.zone === 'wash';
    if (role === 'hair_stylist') return svc.zone === 'style' || svc.zone === 'color' || svc.id === 'wash_bubble' || svc.actionKind === 'clip';
    return svc.zone === 'makeup' && !svc.isRemover;
  });
}

/** 各岗位做服务时主要站的服务椅（它负责的其它服务区见业务的 stationIds） */
const SALON_ROLE_SEAT: Readonly<Record<BeautyRoleId, StationSpec>> = {
  wash_assistant: SALON_SEAT_BY_ZONE.wash,
  hair_stylist: SALON_SEAT_BY_ZONE.style,
  makeup_artist: SALON_SEAT_BY_ZONE.makeup,
};

// ───────────────────── 公交公司 ─────────────────────

const BUS_VENUE_STATIONS = {
  entrance: busProp('bus_entry'),
  service: busProp('ticket_counter'),
  cardDisplay: busProp('card_display'),
  cashRegister: busProp('cash_register'),
  routeBoard: busProp('route_board'),
  waiting1: busProp('waiting_bench_1'),
  waiting2: busProp('waiting_bench_2'),
  staffLocker: busProp('staff_locker'),
  dispatchBoard: busProp('dispatch_board'),
  depotDoor: busProp('exit_to_depot'),
} as const;

/** 公交柜台前的排队位：场景定义为每个排队位登记了同名锚点（anchorLocal(q.id, 'approach', …)） */
const BUS_QUEUE_SPOT = (id: 'queue_1' | 'queue_2' | 'queue_3'): StationSpec => {
  const spot = BUS_COMPANY_QUEUE_SPOTS.find((q) => q.id === id);
  if (!spot) throw new Error(`bus_company 的场景定义里没有排队位「${id}」`);
  return { mapId: 'bus_company', entityId: spot.id, anchorId: spot.id, labelEn: 'Queue Spot', labelZh: '排队位' };
};

const BUS_ROLE_LABELS: Readonly<Record<'clerk' | 'driver', { readonly zh: string; readonly en: string }>> = {
  clerk: { zh: '售票员', en: 'Ticket Clerk' },
  driver: { zh: '司机', en: 'Driver' },
};

const idsOf = (stations: readonly StationSpec[]): readonly string[] => stations.map((station) => station.entityId);

// ───────────────────── 四大核心业务定义（真实 ID） ─────────────────────

/** 四域的业务都走同一张合法转换表 */
const WORKFLOW: ServiceWorkflowId = 'venue_task';
/** 学习模板 ID = core/difficulty.ts 的难度维度（场景今天真实记录的那一个） */
const LEARNING = { mathCheckout: 'math_checkout', mathRestock: 'math_restock', englishListen: 'english_listen' } as const;

const fashionStations: Record<string, StationSpec> = Object.fromEntries(
  [...BOUTIQUE_BY_ID].map(([id, station]) => [id, stationOf('boutique', station, id, 'bt_' + id)]),
);

export const FOUR_CORE_SERVICE_DEFINITIONS: Readonly<Record<CoreVenueId, readonly RealServiceDefinition[]>> = {
  boutique: FASHION_ROLE_IDS.map((role): RealServiceDefinition => {
    const post = FASHION_POSTS[role];
    return {
      serviceId: role, venueId: 'boutique', kind: 'work', nameZh: post.zh, nameEn: post.en,
      steps: [
        commandStep('issue_fashion_work', fashionStations.checkout, false),
        commandStep('advance_fashion_work', fashionStations[post.stations[0]]),
        commandStep('complete_fashion_work', fashionStations.checkout),
      ],
      workflowId: WORKFLOW, settlementAdapterId: 'boutique', requiresSettlementAuthority: true,
      learningProfileId: fashionLearningDimension(role),
      actorRequirements: [role], stationIds: [...new Set(['checkout', ...post.stations])],
      commands: ['issue_fashion_work', 'advance_fashion_work', 'complete_fashion_work', 'cancel_fashion_work'],
      queuePolicyId: 'single_customer',
    };
  }),
  supermarket: [
    {
      serviceId: 'checkout_purchase',
      venueId: 'supermarket',
      kind: 'purchase',
      nameZh: '购物结账',
      nameEn: 'Shopping and Checkout',
      // 顾客自助结账记 math_checkout（activities/checkoutCounter.ts）
      steps: [commandStep('checkout_purchase', MARKET_VENUE_STATIONS.service)],
      workflowId: WORKFLOW,
      settlementAdapterId: 'supermarket',
      learningProfileId: LEARNING.mathCheckout,
      requiresSettlementAuthority: true,
      actorRequirements: [],
      commands: ['checkout_purchase'],
      stationIds: idsOf([
        MARKET_VENUE_STATIONS.waiting,
        MARKET_VENUE_STATIONS.service,
        MARKET_VENUE_STATIONS.pickup,
        MARKET_VENUE_STATIONS.cartReturn,
        MARKET_VENUE_STATIONS.exit,
      ]),
      queuePolicyId: 'single_customer',
    },
    ...(VENUE_ROLE_IDS.supermarket as readonly MarketRoleId[]).map((role): RealServiceDefinition => ({
      serviceId: role,
      venueId: 'supermarket',
      kind: 'work',
      nameZh: MARKET_ROLES[role].zh,
      nameEn: MARKET_ROLES[role].en,
      // 接单是走位、交回是结算；交回时记的学习维度按岗位（补货 math_restock，其余 math_checkout）
      steps: [
        commandStep('issue_market_work_task', MARKET_VENUE_STATIONS.service, false),
        commandStep('complete_market_work', MARKET_ROLE_STATIONS[role][0], true, role),
      ],
      workflowId: WORKFLOW,
      settlementAdapterId: 'supermarket',
      learningProfileId: role === 'stock_clerk' ? LEARNING.mathRestock : LEARNING.mathCheckout,
      requiresSettlementAuthority: true,
      actorRequirements: [role],
      commands: ['issue_market_work_task', 'complete_market_work'],
      stationIds: idsOf(MARKET_ROLE_STATIONS[role]),
      queuePolicyId: MARKET_ROLE_QUEUE[role],
      metadata: { jobKind: role },
    })),
  ],
  bank: BANK_SERVICES.map((meta): RealServiceDefinition => {
    const counterNo = bankCounterNoOf(meta.id);
    const counter = counterNo === 1 ? BANK_VENUE_STATIONS.counter1 : BANK_VENUE_STATIONS.counter2;
    const commands = BANK_BUSINESS_COMMANDS[meta.id];
    return {
      serviceId: meta.id,
      venueId: 'bank',
      kind: 'bank',
      nameZh: meta.zh,
      nameEn: meta.en,
      // 领利息是顺路办的那一条（银行一笔业务可以连办几条同类命令），不是必做步骤
      steps: commands.map((command) => commandStep(command, counter, command !== 'bank_claim_interest')),
      workflowId: WORKFLOW,
      settlementAdapterId: 'bank',
      requiresSettlementAuthority: true,
      actorRequirements: [],
      commands,
      stationIds: idsOf([BANK_VENUE_STATIONS.ticketKiosk, BANK_VENUE_STATIONS.waiting, counter]),
      queuePolicyId: 'ticketed',
      metadata: { ticketPrefix: meta.prefix, counterNo },
    };
  }),
  hair_salon: [
    {
      serviceId: 'beauty_service_purchase',
      venueId: 'hair_salon',
      kind: 'purchase',
      nameZh: '美容服务',
      nameEn: 'Beauty Services',
      steps: [commandStep('beauty_service_purchase', SALON_VENUE_STATIONS.reception)],
      workflowId: WORKFLOW,
      settlementAdapterId: 'hair_salon',
      requiresSettlementAuthority: true,
      actorRequirements: [],
      commands: ['beauty_service_purchase'],
      stationIds: idsOf([SALON_VENUE_STATIONS.reception, ...Object.values(SALON_SEAT_BY_ZONE), SALON_VENUE_STATIONS.checkout]),
      queuePolicyId: 'single_customer',
      // 真实目录全集：价格与外观目标以 shared/actor/appearance.ts 的服务目录为准，这里只列 ID
      metadata: { serviceIds: BEAUTY_SERVICE_CATALOG.map((svc) => svc.id) },
    },
    ...BEAUTY_ROLE_IDS.map((role): RealServiceDefinition => {
      const services = salonServicesForRole(role);
      return {
        serviceId: role,
        venueId: 'hair_salon',
        kind: 'work',
        nameZh: BEAUTY_ROLES[role].zh,
        nameEn: BEAUTY_ROLES[role].en,
        // 接单是走位；推进一步是核验（记 english_listen）；收银结算是 pay（记 math_checkout）
        steps: [
          commandStep('issue_service_work', SALON_VENUE_STATIONS.reception, false),
          commandStep('advance_service_work', SALON_ROLE_SEAT[role], true, 'hair_salon:work'),
          commandStep('complete_service_work', SALON_VENUE_STATIONS.checkout, true, 'hair_salon:work'),
        ],
        workflowId: WORKFLOW,
        settlementAdapterId: 'hair_salon',
        learningProfileId: LEARNING.englishListen,
        requiresSettlementAuthority: true,
        actorRequirements: [role],
        commands: ['issue_service_work', 'advance_service_work', 'complete_service_work', 'cancel_service_work'],
        stationIds: idsOf([
          SALON_VENUE_STATIONS.reception,
          ...new Set(services.map((svc) => SALON_SEAT_BY_ZONE[svc.zone])),
          SALON_VENUE_STATIONS.checkout,
        ]),
        queuePolicyId: 'single_customer',
        metadata: { serviceIds: services.map((svc) => svc.id) },
      };
    }),
  ],
  bus_company: [
    {
      serviceId: 'purchase_bus_pass',
      venueId: 'bus_company',
      kind: 'purchase',
      nameZh: '公交卡套餐',
      nameEn: 'Bus Passes',
      steps: [commandStep('purchase_bus_pass', BUS_VENUE_STATIONS.service)],
      workflowId: WORKFLOW,
      settlementAdapterId: 'bus_company',
      requiresSettlementAuthority: true,
      actorRequirements: [],
      commands: ['purchase_bus_pass'],
      stationIds: idsOf([BUS_VENUE_STATIONS.service, BUS_VENUE_STATIONS.cardDisplay, BUS_VENUE_STATIONS.cashRegister]),
      queuePolicyId: 'physical_fifo',
      // 套餐、次数、价格以 shared/bus_company/bus.ts 的 BUS_PRODUCTS 为准，这里只列 ID
      metadata: { productIds: BUS_PRODUCTS.map((product) => product.id) },
    },
    {
      serviceId: 'clerk',
      venueId: 'bus_company',
      kind: 'work',
      nameZh: BUS_ROLE_LABELS.clerk.zh,
      nameEn: BUS_ROLE_LABELS.clerk.en,
      // 售票员在储物柜入职接单，在收银机接待顾客交回
      steps: [
        commandStep('issue_bus_work_task', BUS_VENUE_STATIONS.staffLocker, false),
        commandStep('complete_bus_work_task', BUS_VENUE_STATIONS.cashRegister),
      ],
      workflowId: WORKFLOW,
      settlementAdapterId: 'bus_company',
      requiresSettlementAuthority: true,
      actorRequirements: ['clerk'],
      commands: ['issue_bus_work_task', 'complete_bus_work_task', 'release_bus_work_task'],
      stationIds: idsOf([
        BUS_VENUE_STATIONS.staffLocker,
        BUS_VENUE_STATIONS.service,
        BUS_VENUE_STATIONS.cashRegister,
        BUS_VENUE_STATIONS.waiting1,
        BUS_VENUE_STATIONS.waiting2,
      ]),
      queuePolicyId: 'physical_fifo',
      // 任务 C01–C05、每班最多几单、找零与工资都在 shared/bus_company/bus.ts；这里只列任务 ID 和上限
      metadata: { taskKeys: BUS_CLERK_TASKS.map((task) => task.id), tasksPerShift: BUS_CLERK_TASKS_PER_SHIFT },
    },
    {
      serviceId: 'driver',
      venueId: 'bus_company',
      kind: 'work',
      nameZh: BUS_ROLE_LABELS.driver.zh,
      nameEn: BUS_ROLE_LABELS.driver.en,
      // 司机在调度板接单，从车库门走去上车
      steps: [
        commandStep('issue_bus_work_task', BUS_VENUE_STATIONS.dispatchBoard, false),
        commandStep('complete_bus_work_task', BUS_VENUE_STATIONS.depotDoor),
      ],
      workflowId: WORKFLOW,
      settlementAdapterId: 'bus_company',
      requiresSettlementAuthority: true,
      actorRequirements: ['driver'],
      commands: ['issue_bus_work_task', 'complete_bus_work_task', 'release_bus_work_task'],
      stationIds: idsOf([BUS_VENUE_STATIONS.dispatchBoard, BUS_VENUE_STATIONS.depotDoor]),
      queuePolicyId: 'none',
      // 两条真实线路的司机任务 D01 / D02；末班接单截止 21:45 来自 shared/clock/worldSchedule.ts
      metadata: {
        tasks: BUS_DRIVER_TASKS.map((task) => ({ taskKey: task.id, routeId: task.routeId })),
        routes: BUS_ROUTES.map((route) => ({ id: route.id, zh: route.zh, en: route.en })),
        get shiftCutoffMinute() { return worldClock.settings.driver.cutoff },
      },
    },
  ],
};

// ───────────────────── 四大核心场所定义 ─────────────────────

interface VenueExtras {
  readonly participantAnchorIds?: readonly string[];
  readonly queueSpotIds?: readonly string[];
  /** 叫号后去的工位（按柜台号 1..n）；省略 = 只有 serviceAnchorId 一个 */
  readonly serviceStationIds?: readonly string[];
  readonly supportsPreviewAppearance?: boolean;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** 营业时间读 shared/clock/worldSchedule.ts 的营业表（经 CORE_VENUE_HOURS），站位全部是场景定义里的真实设施 */
function buildVenue(
  venueId: CoreVenueId,
  names: { readonly zh: string; readonly en: string },
  queuePolicy: QueuePolicyId,
  anchors: { readonly waiting: StationSpec; readonly service: StationSpec; readonly exit: StationSpec },
  stations: Readonly<Record<string, StationSpec>>,
  extras: VenueExtras,
): RealVenueDefinition {
  const mapId = VENUE_MAP_IDS[venueId];
  const participantAnchorIds = extras.participantAnchorIds ?? [];
  const queueSpotIds = extras.queueSpotIds ?? [];
  // §3.3 stationRefs：这家店全部真实设施（按用途表去重），三个常用站位与每个排队位必须都在其中
  const stationList: StationSpec[] = Object.values(stations);
  for (const anchor of [anchors.waiting, anchors.service, anchors.exit]) {
    if (!stationList.some((station) => station.entityId === anchor.entityId)) stationList.push(anchor);
  }
  // 排队位也是真实设施：场景定义为每个排队位登记了同名锚点（anchorLocal(q.id, 'approach', …)）
  for (const spotId of queueSpotIds) {
    if (!stationList.some((station) => station.entityId === spotId)) {
      const spot = venueId === 'bus_company' ? BUS_QUEUE_SPOT(spotId as 'queue_1' | 'queue_2' | 'queue_3') : undefined;
      stationList.push(spot ?? { mapId, entityId: spotId, labelEn: 'Queue Spot', labelZh: '排队位' });
    }
  }
  const stationRefs: readonly ResourceRef[] = stationList.map(({ mapId: m, entityId, anchorId }) => ({ mapId: m, entityId, ...(anchorId !== undefined ? { anchorId } : {}) }));
  return {
    venueId,
    mapId,
    nameZh: names.zh,
    nameEn: names.en,
    queuePolicy,
    // 登记场所的人员资格策略就是场所自己（worldNpcs 按场所登记租约 owner）
    participantPolicyId: venueId,
    get operatingHours() { return venueOperatingHours(venueId); },
    roleIds: VENUE_ROLE_IDS[venueId],
    serviceIds: FOUR_CORE_SERVICE_DEFINITIONS[venueId].map((service) => service.serviceId),
    stationRefs,
    ...(extras.serviceStationIds ? { serviceStationIds: extras.serviceStationIds } : {}),
    waitingAnchorId: anchors.waiting.entityId,
    serviceAnchorId: anchors.service.entityId,
    exitAnchorId: anchors.exit.entityId,
    supportsPreviewAppearance: extras.supportsPreviewAppearance ?? false,
    stations,
    participantAnchorIds,
    queueSpotIds,
    metadata: {
      mapId,
      roleIds: [...VENUE_ROLE_IDS[venueId]],
      participantAnchorIds: [...participantAnchorIds],
      queueSpotIds: [...queueSpotIds],
      stations: Object.fromEntries(Object.entries(stations).map(([key, spec]) => [key, spec.entityId])),
      ...extras.metadata,
    },
  };
}

export const FOUR_CORE_VENUE_DEFINITIONS: Readonly<Record<CoreVenueId, RealVenueDefinition>> = {
  boutique: buildVenue(
    'boutique', { zh: '星光时尚馆', en: 'Starry Fashion House' }, 'single_customer',
    { waiting: fashionStations.window, service: fashionStations.checkout, exit: fashionStations.door },
    fashionStations, { participantAnchorIds: ['bt_door', 'bt_guest', 'bt_queue1', 'bt_queue2', 'bt_staff'], supportsPreviewAppearance: true },
  ),
  supermarket: buildVenue(
    'supermarket',
    { zh: '星光超市', en: 'Star Supermarket' },
    'single_customer',
    {
      waiting: MARKET_VENUE_STATIONS.waiting,
      service: MARKET_VENUE_STATIONS.service,
      exit: MARKET_VENUE_STATIONS.exit,
    },
    MARKET_VENUE_STATIONS,
    {
      // worldAnchors：入口 / 出口、访客队列、打包领取、还车、补货员工的仓库站位
      participantAnchorIds: ['m_entry_in', 'm_exit_out', 'm_queue_1', 'm_queue_2', 'm_queue_3', 'm_pickup', 'm_cart_return', 'm_stock_work', 'm_rack', 'm_trolley'],
      metadata: {
        workZones: {
          shopping_assistant: ['shop_floor', 'staff_area', 'checkout'],
          stock_clerk: ['staff_area', 'stock_room'],
          cashier: ['shop_floor', 'staff_area', 'checkout'],
        },
      },
    },
  ),
  bank: buildVenue(
    'bank',
    { zh: '星光银行', en: 'Starlight Bank' },
    'ticketed',
    {
      waiting: BANK_VENUE_STATIONS.waiting,
      service: BANK_VENUE_STATIONS.counter1,
      exit: BANK_VENUE_STATIONS.exit,
    },
    BANK_VENUE_STATIONS,
    {
      participantAnchorIds: [
        'b_entry_in',
        'b_exit_out',
        'b_kiosk',
        'b_visitor_queue_1',
        'b_visitor_queue_2',
        'b_visitor_queue_3',
        'b_visitor_counter_1',
        'b_visitor_counter_2',
      ],
      metadata: {
        callDelayMs: VISIBLE_TIMING_PRESETS.BANK_CALL_DELAY_MS,
        missTimeoutMs: VISIBLE_TIMING_PRESETS.BANK_MISS_TIMEOUT_MS,
        ticketKiosk: BANK_VENUE_STATIONS.ticketKiosk.entityId,
      },
      // 取号机的双柜台：1 号柜台（兑换 / 查询）、2 号柜台（存取款）
      serviceStationIds: [BANK_VENUE_STATIONS.counter1.entityId, BANK_VENUE_STATIONS.counter2.entityId],
    },
  ),
  hair_salon: buildVenue(
    'hair_salon',
    { zh: '星光美容院', en: 'Starlight Beauty Salon' },
    'single_customer',
    {
      waiting: SALON_VENUE_STATIONS.waiting,
      service: SALON_SEAT_BY_ZONE.style,
      exit: SALON_VENUE_STATIONS.exit,
    },
    { ...SALON_VENUE_STATIONS, ...SALON_SEAT_BY_ZONE },
    {
      participantAnchorIds: [
        'hs_entry_in',
        'hs_exit_out',
        'hs_reception_customer',
        'hs_reception_staff',
        'hs_seat_wash_approach',
        'hs_seat_style_approach',
        'hs_seat_color_approach',
        'hs_seat_makeup_approach',
        'hs_checkout_customer',
        'hs_checkout_staff',
        'hs_waiting_customer',
        'hs_pet_mat',
      ],
      supportsPreviewAppearance: true,
      metadata: {
        seatByZone: Object.fromEntries(Object.entries(SALON_SEAT_BY_ZONE).map(([zone, seat]) => [zone, seat.entityId])),
        workZones: {
          wash_assistant: ['reception', 'wash', 'seat_wash', 'checkout'],
          hair_stylist: ['reception', 'wash', 'style', 'color', 'seat_style', 'seat_color', 'checkout'],
          makeup_artist: ['reception', 'makeup', 'seat_makeup', 'checkout'],
        },
      },
    },
  ),
  bus_company: buildVenue(
    'bus_company',
    { zh: '星光公交公司', en: 'Starlight Bus Company' },
    'physical_fifo',
    {
      waiting: BUS_QUEUE_SPOT('queue_1'),
      service: BUS_VENUE_STATIONS.service,
      exit: BUS_VENUE_STATIONS.entrance,
    },
    BUS_VENUE_STATIONS,
    {
      queueSpotIds: ['queue_1', 'queue_2', 'queue_3'],
      metadata: {
        departureBufferMs: VISIBLE_TIMING_PRESETS.BUS_DEPARTURE_BUFFER_MS,
        workZones: {
          clerk: ['counter', 'staff_area'],
          driver: ['staff_area', 'depot'],
        },
      },
    },
  ),
};

// 取号机分柜台的自检：目录里每个银行业务的柜台号，必须和 bankSceneDef.ts 的 issueBankTicket 实际分到的一致
for (const service of FOUR_CORE_SERVICE_DEFINITIONS.bank) {
  const counterNo = issueBankTicket(initialBankQueueState(), service.serviceId as BankServiceType, 0).counterNo;
  if (service.metadata?.counterNo !== counterNo) {
    throw new Error(`银行业务 ${service.serviceId} 的柜台号与 bankSceneDef 的取号规则不一致`);
  }
}

// ───────────────────── 目录审计 ─────────────────────

/**
 * 审计一份四域目录（默认审真实的这一份），把所有问题列出来；没有问题返回空数组。注册前必须为空。
 * 查的是「只写真实数据」这条纪律：场所与场景 mapId 真实存在；岗位在 shared 的岗位清单里；每个站位 / 设施 /
 * 排队位 ID 都在场景定义里；NPC 世界锚点都在 worldAnchors 里；每一步都是这家店自己的权威命令；ID 不重复；不写金额；
 * §3.3 的字段自洽：转换表是已知的那张，需要权威结算的业务都指向本场所的结算适配器，步骤种类合法、核验器是它自己的命令，
 * 学习模板与证据规格都是 core/difficulty.ts 真实存在的难度维度，岗位要求不超出场所的岗位。
 */
export function auditVenueCatalogue(
  venues: readonly RealVenueDefinition[] = CORE_VENUES.map((venueId) => FOUR_CORE_VENUE_DEFINITIONS[venueId]),
  services: readonly RealServiceDefinition[] = CORE_VENUES.flatMap((venueId) => FOUR_CORE_SERVICE_DEFINITIONS[venueId]),
): readonly string[] {
  const problems: string[] = [];
  const venueIds = new Set<string>();
  const serviceIds = new Set<string>();
  const anchorsOf = (venue: RealVenueDefinition): Array<[string, string | undefined]> => [
    ['waitingAnchorId', venue.waitingAnchorId],
    ['serviceAnchorId', venue.serviceAnchorId],
    ['exitAnchorId', venue.exitAnchorId],
  ];

  for (const venue of venues) {
    if (!(CORE_VENUES as readonly string[]).includes(venue.venueId)) {
      problems.push(`场所 "${venue.venueId}" 不在营业场所目录里`);
      continue;
    }
    if (venueIds.has(venue.venueId)) problems.push(`场所 "${venue.venueId}" 重复`);
    venueIds.add(venue.venueId);
    if (venue.mapId !== VENUE_MAP_IDS[venue.venueId]) {
      problems.push(`场所 "${venue.venueId}" 的 mapId "${venue.mapId}" 不是它的真实场景`);
    }
    if (typeof venue.participantPolicyId !== 'string' || venue.participantPolicyId.length === 0) {
      problems.push(`场所 "${venue.venueId}" 没有人员资格策略 participantPolicyId`);
    }
    const realStations = REAL_STATION_IDS[venue.venueId];
    const stationRefIds = new Set(venue.stationRefs.map((ref) => ref.entityId));
    for (const ref of venue.stationRefs) {
      if (ref.mapId !== venue.mapId || !realStations.has(ref.entityId)) {
        problems.push(`场所 "${venue.venueId}" 的 stationRef "${ref.entityId}" 不是它的场景定义里的设施`);
      }
    }
    for (const [purpose, anchorId] of anchorsOf(venue)) {
      if (anchorId !== undefined && !realStations.has(anchorId)) {
        problems.push(`场所 "${venue.venueId}" 的 ${purpose} "${anchorId}" 不是它的场景定义里的设施`);
      }
      if (anchorId !== undefined && !stationRefIds.has(anchorId)) {
        problems.push(`场所 "${venue.venueId}" 的 ${purpose} "${anchorId}" 没有列在 stationRefs 里`);
      }
    }
    for (const [purpose, station] of Object.entries(venue.stations)) {
      if (station.mapId !== venue.mapId || !realStations.has(station.entityId)) {
        problems.push(`场所 "${venue.venueId}" 的站位 ${purpose} "${station.entityId}" 不是它的场景定义里的设施`);
      }
      if (!stationRefIds.has(station.entityId)) {
        problems.push(`场所 "${venue.venueId}" 的站位 ${purpose} "${station.entityId}" 没有列在 stationRefs 里`);
      }
    }
    for (const spotId of venue.queueSpotIds) {
      if (!realStations.has(spotId)) problems.push(`场所 "${venue.venueId}" 的排队位 "${spotId}" 不在它的场景定义里`);
      if (!stationRefIds.has(spotId)) problems.push(`场所 "${venue.venueId}" 的排队位 "${spotId}" 没有列在 stationRefs 里`);
    }
    const worldAnchors = new Set(anchorIdsOf(venue.mapId));
    for (const anchorId of venue.participantAnchorIds) {
      if (!worldAnchors.has(anchorId)) problems.push(`场所 "${venue.venueId}" 的世界锚点 "${anchorId}" 不在 worldAnchors 里`);
    }
    for (const role of venue.roleIds) {
      if (!isRoleId(role) || !VENUE_ROLE_IDS[venue.venueId].includes(role)) {
        problems.push(`场所 "${venue.venueId}" 的岗位 "${String(role)}" 不是它的既有工作岗位`);
      }
    }
  }

  for (const service of services) {
    if (!(CORE_VENUES as readonly string[]).includes(service.venueId)) {
      problems.push(`业务 "${service.serviceId}" 的场所 "${service.venueId}" 不在营业场所目录里`);
      continue;
    }
    const venue = venues.find((v) => v.venueId === service.venueId);
    if (!venue) {
      problems.push(`业务 "${service.serviceId}" 的场所 "${service.venueId}" 没有登记`);
      continue;
    }
    if (serviceIds.has(service.serviceId)) problems.push(`业务 "${service.serviceId}" 重复`);
    serviceIds.add(service.serviceId);
    if (!venue.serviceIds.includes(service.serviceId)) {
      problems.push(`业务 "${service.serviceId}" 没有列在场所 "${venue.venueId}" 的 serviceIds 里`);
    }
    if ((service as { defaultRewardCoins?: unknown }).defaultRewardCoins !== undefined) {
      problems.push(`业务 "${service.serviceId}" 写了金额 defaultRewardCoins：工资只来自服务端权威结算回执`);
    }
    if (!service.requiresSettlementAuthority) {
      problems.push(`业务 "${service.serviceId}" 没有要求权威结算适配器`);
    }
    if (!SERVICE_WORKFLOW_IDS.includes(service.workflowId)) {
      problems.push(`业务 "${service.serviceId}" 的转换表 "${service.workflowId}" 不存在`);
    }
    if (service.requiresSettlementAuthority && service.settlementAdapterId !== service.venueId) {
      problems.push(`业务 "${service.serviceId}" 的结算适配器 "${String(service.settlementAdapterId)}" 不是它所在场所 "${service.venueId}" 的`);
    }
    if (!service.requiresSettlementAuthority && service.settlementAdapterId !== undefined) {
      problems.push(`业务 "${service.serviceId}" 不需要权威结算却指定了结算适配器`);
    }
    if (service.learningProfileId !== undefined && !DIFFICULTY_DIMENSIONS.includes(service.learningProfileId as DifficultyDimension)) {
      problems.push(`业务 "${service.serviceId}" 的学习模板 "${service.learningProfileId}" 不是既有的难度维度`);
    }
    for (const role of service.actorRequirements) {
      if (!isRoleId(role) || !VENUE_ROLE_IDS[service.venueId].includes(role)) {
        problems.push(`业务 "${service.serviceId}" 的岗位要求 "${String(role)}" 不是 ${service.venueId} 的既有工作岗位`);
      }
    }
    if (service.kind === 'work' && service.actorRequirements.length !== 1) {
      problems.push(`工作业务 "${service.serviceId}" 必须恰好有一个岗位`);
    }
    if (service.kind !== 'work' && service.actorRequirements.length !== 0) {
      problems.push(`顾客业务 "${service.serviceId}" 不应带岗位要求`);
    }
    if (service.queuePolicyId !== undefined && !QUEUE_POLICY_IDS.includes(service.queuePolicyId)) {
      problems.push(`业务 "${service.serviceId}" 的队列策略 "${String(service.queuePolicyId)}" 不存在`);
    }
    const realStations = REAL_STATION_IDS[service.venueId];
    for (const stationId of service.stationIds) {
      if (!realStations.has(stationId)) problems.push(`业务 "${service.serviceId}" 的站位 "${stationId}" 不是 ${service.venueId} 的设施`);
    }
    if (service.steps.length === 0) problems.push(`业务 "${service.serviceId}" 没有步骤`);
    // 每一步的 stepId 是权威命令种类，而且必须是这家店自己的命令（结账按超市场景算）
    const ownerOf = (command: string): string | null => commandVenue(command, service.venueId);
    for (const step of service.steps) {
      if (ownerOf(step.stepId) !== service.venueId) {
        problems.push(`业务 "${service.serviceId}" 的步骤 "${step.stepId}" 不是 ${service.venueId} 的权威命令`);
      }
      if (!service.commands.includes(step.stepId)) {
        problems.push(`业务 "${service.serviceId}" 的步骤 "${step.stepId}" 没有列在它的 commands 里`);
      }
      if (!realStations.has(step.stationKind)) {
        problems.push(`业务 "${service.serviceId}" 的步骤 "${step.stepId}" 的工位 "${step.stationKind}" 不是 ${service.venueId} 的设施`);
      }
      if (!SERVICE_STEP_KINDS.includes(step.kind)) {
        problems.push(`业务 "${service.serviceId}" 的步骤 "${step.stepId}" 的种类 "${String(step.kind)}" 不是 §3.3 的七种之一`);
      }
      if (step.verificationId !== step.stepId) {
        problems.push(`业务 "${service.serviceId}" 的步骤 "${step.stepId}" 的核验器 "${step.verificationId}" 不是它自己的权威命令`);
      }
      if (step.evidenceSpecId !== undefined && !DIFFICULTY_DIMENSIONS.includes(step.evidenceSpecId as DifficultyDimension)) {
        problems.push(`业务 "${service.serviceId}" 的步骤 "${step.stepId}" 的证据规格 "${step.evidenceSpecId}" 不是既有的难度维度`);
      }
      if (step.anchor !== undefined && (step.anchor.mapId !== venue.mapId || step.anchor.entityId !== step.stationKind)) {
        problems.push(`业务 "${service.serviceId}" 的步骤 "${step.stepId}" 的锚点不是它的工位 "${step.stationKind}" 上的`);
      }
    }
    for (const command of service.commands) {
      if (ownerOf(command) !== service.venueId) {
        problems.push(`业务 "${service.serviceId}" 的命令 "${command}" 不归 ${service.venueId}`);
      }
    }
  }

  for (const venue of venues) {
    for (const serviceId of venue.serviceIds) {
      if (!serviceIds.has(serviceId)) problems.push(`场所 "${venue.venueId}" 的 serviceIds 里的 "${serviceId}" 没有对应的业务定义`);
    }
  }
  return problems;
}

export interface RegisterFourCoreVenuesResult {
  readonly registeredVenues: readonly CoreVenueId[];
  readonly registeredServiceIds: readonly string[];
}

/**
 * 把 已配置的场所全量注册到 ServiceRegistry。
 * 先审计目录、查重、查适配器，全部通过才开始写注册表：任何一处不对都不会留下注册了一半的状态。
 * 重复的场所 / 业务 / 结算适配器一律拒绝，不覆盖。
 */
export function registerFourCoreVenues(
  registry: ServiceRegistry,
  adapters: FourCoreVenueAdapters,
): RegisterFourCoreVenuesResult {
  return registerCatalogue(registry, CORE_VENUES, adapters);
}

/** 同一目录支持全量审计和单店装配。筛选只限制当前宿主，目录审计仍覆盖整店。 */
export function registerSceneVenue(
  registry: ServiceRegistry, venueId: CoreVenueId, adapter: ServiceSettlementAdapter,
  enabled?: readonly string[],
): void {
  registerCatalogue(registry, [venueId], { [venueId]: adapter }, enabled);
}

function registerCatalogue(
  registry: ServiceRegistry, venues: readonly CoreVenueId[], adapters: Partial<FourCoreVenueAdapters>,
  enabled?: readonly string[],
): RegisterFourCoreVenuesResult {
  const definitions = venues.map(id => FOUR_CORE_VENUE_DEFINITIONS[id]);
  const services = venues.flatMap(id => FOUR_CORE_SERVICE_DEFINITIONS[id]);
  const problems = auditVenueCatalogue(definitions, services);
  if (enabled?.some(id => !services.some(service => service.serviceId === id))) {
    throw new Error('Unknown service in venue selection');
  }
  if (problems.length > 0) {
    throw new Error(`59 号四大核心场所目录审计未通过：\n- ${problems.join('\n- ')}`);
  }

  for (const venueId of venues) {
    if (registry.getVenue(venueId)) throw new Error(`Venue "${venueId}" is already registered`);
    if (registry.getSettlementAdapter(venueId)) throw new Error(`Settlement adapter for venue "${venueId}" is already registered`);
    const adapter = adapters[venueId];
    if (!adapter) {
      throw new Error(`Missing settlement adapter for core venue "${venueId}"`);
    }
    if (adapter.venueId !== venueId) {
      throw new Error(
        `Settlement adapter "${adapter.adapterId}" venueId "${adapter.venueId}" does not match "${venueId}"`,
      );
    }
    if (registry.getMode() === 'production' && !adapter.isAuthoritative) {
      throw new Error(
        `Production mode rejects non-authoritative settlement adapter "${adapter.adapterId}" for venue "${venueId}"`,
      );
    }
    for (const service of FOUR_CORE_SERVICE_DEFINITIONS[venueId]) {
      if (enabled && !enabled.includes(service.serviceId)) continue;
      if (registry.getService(service.serviceId)) throw new Error(`Service "${service.serviceId}" is already registered`);
    }
  }

  const registeredServiceIds: string[] = [];
  for (const venueId of venues) {
    registry.registerVenue(FOUR_CORE_VENUE_DEFINITIONS[venueId]);
    for (const service of FOUR_CORE_SERVICE_DEFINITIONS[venueId]) {
      if (enabled && !enabled.includes(service.serviceId)) continue;
      registry.registerService(service);
      registeredServiceIds.push(service.serviceId);
    }
    registry.registerSettlementAdapter(adapters[venueId]!);
  }

  return {
    registeredVenues: venues,
    registeredServiceIds,
  };
}
