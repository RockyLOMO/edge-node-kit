/**
 * 59 号 U59-01：四大核心场所的真实目录（game-client/src/core/service/fourVenuesAdapter.ts）。
 *
 * 逐条核对「只写真实数据」：
 * - 4 个真实场所（mapId = 各自的场景 id，营业时间读 shared/clock/worldSchedule.ts）；
 * - 恰好 8 个既有工作岗位（超市 3、美容院 3、公交 2），ID 与 59 号 §7.1 一致；
 * - 4 个银行服务映射到真实柜台，并与取号机实际分台一致；
 * - 目录里每个站位 / 设施 / 排队位 ID 都在场景定义里，NPC 世界锚点都在 worldAnchors 里；
 * - 业务 ID 都是真实标识，每一步都是这家店自己的权威命令；
 * - 未知服务 / 命令 / 站位 / 岗位、重复注册一律被拒；场所数据里没有任何金额；
 * - 旧版编造的 ID 一个都不剩；3 个测试夹具场所不改核心即可注册。
 */
import { describe, expect, it } from 'vitest';
import { BEAUTY_ROLE_IDS, BEAUTY_SERVICE_CATALOG, WASH_SERVICES } from '../../../../shared/actor/appearance';
import { BUS_CLERK_TASKS, BUS_CLERK_TASKS_PER_SHIFT, BUS_DRIVER_TASKS, BUS_PRODUCTS } from '../../../../shared/bus_company/bus';
import { ROLE_IDS, VENUE_ROLE_IDS, isRoleId } from '../../../../shared/service/service-contracts';
import {
  BANK_BUSINESSES,
  BANK_BUSINESS_COMMANDS,
  BUS_DRIVER_SHIFT_CUTOFF,
  SHOP_HOURS,
  VENUE_HOURS,
  commandVenue,
} from '../../../../shared/clock/worldSchedule';
import {
  BANK_ANCHORS,
  BANK_DIRECTED_GATES,
  BANK_SERVICES,
  initialBankQueueState,
  issueBankTicket,
  type BankServiceType,
} from '../../../src/core/scene/bank/bankSceneDef';
import { BEAUTY_PROPS, BEAUTY_SALON_SCENE_DEF } from '../../../src/core/scene/hair_salon/beautyMap';
import { BUS_COMPANY_PROPS, BUS_COMPANY_QUEUE_SPOTS, BUS_COMPANY_SCENE_DEF } from '../../../src/core/scene/bus_company/busCompanySceneDef';
import { MARKET_SCENE_DEF, MARKET_STATIONS } from '../../../src/core/scene/supermarket/marketCatalog';
import { anchorPoint, anchorIdsOf } from '../../../src/core/scene/navigation/worldAnchors';
import { DIFFICULTY_DIMENSIONS } from '../../../src/core/education/difficulty';
import { CORE_VENUES, type CoreVenueId, type ServiceSettlementAdapter } from '../../../src/core/service/contracts';
import {
  FOUR_CORE_SERVICE_DEFINITIONS,
  FOUR_CORE_VENUE_DEFINITIONS,
  MARKET_ROLES_MATCH_SCENE_JOB_TYPES,
  REAL_STATION_IDS,
  SALON_ROLES_MATCH_APPEARANCE_CATALOG,
  SALON_SEAT_BY_ZONE,
  VENUE_MAP_IDS,
  auditVenueCatalogue,
  registerFourCoreVenues,
  salonServicesForRole,
  type RealServiceDefinition,
  type RealVenueDefinition,
} from '../../../src/core/service/fourVenuesAdapter';
import { venueOperatingHours, ServerWallClock, VisibleScopeClock } from '../../../src/core/service/serviceClocks';
import { ServiceRegistry, ServiceTaskRuntime, queueConfigOfVenue } from '../../../src/core/service/serviceRuntime';
import { registerAllDemoVenues } from '../../fixtures/serviceDemoFixtures';

const VENUES = CORE_VENUES.map((venueId) => FOUR_CORE_VENUE_DEFINITIONS[venueId]);
const SERVICES = CORE_VENUES.flatMap((venueId) => FOUR_CORE_SERVICE_DEFINITIONS[venueId]);

function makeAdapter(venueId: CoreVenueId): ServiceSettlementAdapter {
  return {
    adapterId: `auth:${venueId}`,
    venueId,
    isAuthoritative: true,
    async issue(input) {
      return { taskId: input.taskId, stage: 'issued' };
    },
    async settle(input) {
      return { taskId: input.taskId, authoritative: true, stage: 'settled', settledAtMs: 1, rewardCoins: 1 };
    },
    async cancel(input) {
      return { taskId: input.taskId, stage: input.reason === 'expired' ? 'expired' : 'cancelled', cancelledAtMs: 1, reason: input.reason };
    },
  };
}

const adapters = {
  supermarket: makeAdapter('supermarket'),
  bank: makeAdapter('bank'),
  hair_salon: makeAdapter('hair_salon'),
  bus_company: makeAdapter('bus_company'),
  boutique: makeAdapter('boutique'),
};

/** 旧版 fourVenuesAdapter.ts 里编造出来的 ID（审计发现的那一批） */
const FABRICATED_SERVICE_IDS = ['supermarket_checkout', 'bank_counter_service', 'hair_salon_style_cut', 'bus_company_route_boarding'];
const FABRICATED_ANCHOR_IDS = [
  'supermarket_waiting_line',
  'supermarket_checkout_counter',
  'supermarket_restock_shelf',
  'supermarket_exit_door',
  'bank_waiting_bench',
  'bank_teller_counter_1',
  'bank_ticket_kiosk',
  'bank_exit_door',
  'salon_waiting_sofa',
  'salon_wash_basin_1',
  'salon_styling_chair_1',
  'salon_pet_waiting_mat',
  'salon_exit_door',
  'bus_stop_platform_queue',
  'bus_boarding_door',
  'bus_driver_seat',
  'bus_exit_curb',
];
const FABRICATED_ROLE_IDS = ['stocker', 'teller', 'lobby manager', 'stylist', 'shampoo_assistant', 'receptionist', 'conductor'];

function allAnchorIdsInCatalogue(): string[] {
  const ids: string[] = [];
  for (const venue of VENUES) {
    ids.push(venue.waitingAnchorId, venue.serviceAnchorId);
    if (venue.exitAnchorId !== undefined) ids.push(venue.exitAnchorId);
    ids.push(...venue.queueSpotIds);
    for (const station of Object.values(venue.stations)) ids.push(station.entityId);
  }
  for (const service of SERVICES) {
    ids.push(...service.stationIds);
    for (const step of service.steps) ids.push(step.stationKind);
  }
  return ids;
}

describe('59 U59-01: 四大核心场所真实目录', () => {
  it('59 U59-01: 4 个真实场所——mapId 就是各自的场景 id，营业时间读 shared 营业表，名字取自场景自己的标题', () => {
    expect([...CORE_VENUES]).toEqual(['supermarket', 'bank', 'bus_company', 'hair_salon', 'boutique']);
    expect(VENUE_MAP_IDS).toEqual({
      supermarket: MARKET_SCENE_DEF.id,
      bank: BANK_DIRECTED_GATES[0].mapId,
      hair_salon: BEAUTY_SALON_SCENE_DEF.id,
      bus_company: BUS_COMPANY_SCENE_DEF.id,
      boutique: 'boutique',
    });
    for (const venue of VENUES) expect(venue.mapId).toBe(venue.venueId);

    expect(VENUES.map((v) => [v.venueId, v.nameZh, v.nameEn])).toEqual([
      ['supermarket', '星光超市', 'Star Supermarket'],
      ['bank', '星光银行', 'Starlight Bank'],
      ['bus_company', '星光公交公司', 'Starlight Bus Company'],
      ['hair_salon', '星光美容院', 'Starlight Beauty Salon'],
      ['boutique', '星光时尚馆', 'Starry Fashion House'],
    ]);

    // 营业表只有 shared 这一份；客户端的 venueOperatingHours 是它的视图，不是另抄的一张表
    expect(VENUE_HOURS).toEqual({
      supermarket: { openMinute: 8 * 60, closeMinute: 21 * 60 },
      bank: { openMinute: 9 * 60, closeMinute: 19 * 60 },
      bus_company: { openMinute: 7 * 60, closeMinute: 22 * 60 },
      hair_salon: { openMinute: 8 * 60, closeMinute: 21 * 60 },
      boutique: { openMinute: 540, closeMinute: 1200 },
    });
    expect(SHOP_HOURS).toBe(VENUE_HOURS);
    expect(venueOperatingHours('supermarket')).toBe(VENUE_HOURS.supermarket);
    expect(venueOperatingHours('bank')).toBe(VENUE_HOURS.bank);
    expect(venueOperatingHours('hair_salon')).toBe(VENUE_HOURS.hair_salon);
    expect(venueOperatingHours('bus_company')).toEqual({ ...VENUE_HOURS.bus_company, shiftCutoffMinute: BUS_DRIVER_SHIFT_CUTOFF, shiftCutoffRoleIds: ['driver'] });
    expect(BUS_DRIVER_SHIFT_CUTOFF).toBe(21 * 60 + 45);
    for (const venue of VENUES) {
      // 场所的营业时间 = shared 营业表的同一条（开门 / 打烊分钟逐项相同）；有班次截止的场所额外带 cutoff
      expect({ openMinute: venue.operatingHours.openMinute, closeMinute: venue.operatingHours.closeMinute }).toEqual(VENUE_HOURS[venue.venueId]);
    }
  });

  it('59 U59-01: 恰好 8 个既有工作岗位（超市 3 + 美容院 3 + 公交 2），ID 与方案 §7.1 一致；银行没有玩家岗位', () => {
    expect([...ROLE_IDS]).toEqual([
      'shopping_assistant',
      'stock_clerk',
      'cashier',
      'wash_assistant',
      'hair_stylist',
      'makeup_artist',
      'clerk',
      'driver',
      ...VENUE_ROLE_IDS.boutique,
    ]);
    expect(ROLE_IDS).toHaveLength(15);
    expect(VENUE_ROLE_IDS).toEqual({
      supermarket: ['shopping_assistant', 'stock_clerk', 'cashier'],
      bank: [],
      hair_salon: ['wash_assistant', 'hair_stylist', 'makeup_artist'],
      bus_company: ['clerk', 'driver'],
      boutique: ['boutique_guide','boutique_stylist','boutique_cashier','boutique_stock','boutique_pack','boutique_photographer','boutique_designer'],
    });
    // 与领域源码同值：美容院岗位就是 shared/actor/appearance.ts 的岗位目录；超市岗位就是场景的 SupermarketJobType（编译期比对）
    expect(VENUE_ROLE_IDS.hair_salon).toEqual([...BEAUTY_ROLE_IDS]);
    expect(MARKET_ROLES_MATCH_SCENE_JOB_TYPES).toBe(true);
    expect(SALON_ROLES_MATCH_APPEARANCE_CATALOG).toBe(true);
    for (const role of FABRICATED_ROLE_IDS) expect(isRoleId(role)).toBe(false);

    for (const venue of VENUES) {
      expect([...venue.roleIds]).toEqual([...VENUE_ROLE_IDS[venue.venueId]]);
      // 工作任务业务 = 这家店的岗位（服务端签发任务时认的 jobKind / role / job），顾客业务不带岗位
      const workServices = FOUR_CORE_SERVICE_DEFINITIONS[venue.venueId].filter((service) => service.kind === 'work');
      expect(workServices.map((service) => service.serviceId)).toEqual([...VENUE_ROLE_IDS[venue.venueId]]);
      for (const service of FOUR_CORE_SERVICE_DEFINITIONS[venue.venueId]) {
        const expected = service.kind === 'work' ? [service.serviceId] : [];
        expect([...service.actorRequirements], service.serviceId).toEqual(expected);
        expect(service).not.toHaveProperty('roleIds');
      }
    }
  });

  it('59 U59-01: §3.3 的字段都在——业务种类、岗位要求、转换表、结算适配器、学习模板；步骤种类 / 核验器 / 证据规格都取真实值', () => {
    expect([...DIFFICULTY_DIMENSIONS]).toEqual(['math_checkout', 'math_shop', 'english_listen', 'mini_games', 'math_restock']);
    for (const service of SERVICES) {
      // 种类：超市结账 / 美容服务 / 公交卡是购物，岗位是打工，取号业务是银行；四域大厅里没有运输（乘车在小镇公交站）
      expect(['purchase', 'work', 'bank'], service.serviceId).toContain(service.kind);
      expect(service.workflowId, service.serviceId).toBe('venue_task');
      expect(service.settlementAdapterId, service.serviceId).toBe(service.venueId);
      expect(service.requiresSettlementAuthority, service.serviceId).toBe(true);
      // 学习模板与证据规格都只是既有的五个难度维度之一（场景今天真实记录的那一个），银行与公交不带
      if (service.learningProfileId !== undefined) expect(DIFFICULTY_DIMENSIONS, service.serviceId).toContain(service.learningProfileId);
      for (const step of service.steps) {
        expect(step.verificationId, `${service.serviceId}:${step.stepId}`).toBe(step.stepId);
        expect(['listen', 'pick', 'operate', 'move', 'verify', 'pay', 'deliver'], `${service.serviceId}:${step.stepId}`).toContain(step.kind);
        if (step.evidenceSpecId !== undefined) expect(DIFFICULTY_DIMENSIONS, `${service.serviceId}:${step.stepId}`).toContain(step.evidenceSpecId);
        // 锚点（有真实锚点 ID 的工位才填）必须指向这一步自己的工位
        if (step.anchor !== undefined) {
          expect(step.anchor.entityId, `${service.serviceId}:${step.stepId}`).toBe(step.stationKind);
          expect(anchorIdsOf(service.venueId), `${service.serviceId}:${step.stepId}`).toContain(step.anchor.anchorId);
        }
      }
    }
    // 各类命令作为步骤的种类：接单是走位、推进美容院工单是核验、付款 / 交回领薪 / 顾客下单 / 银行业务都是结算（pay）
    const kindOf = (serviceId: string, stepId: string): string | undefined =>
      SERVICES.find((service) => service.serviceId === serviceId)?.steps.find((step) => step.stepId === stepId)?.kind;
    expect(kindOf('cashier', 'issue_market_work_task')).toBe('move');
    expect(kindOf('hair_stylist', 'advance_service_work')).toBe('verify');
    expect(kindOf('hair_stylist', 'complete_service_work')).toBe('pay');
    expect(kindOf('checkout_purchase', 'checkout_purchase')).toBe('pay');
    expect(kindOf('deposit', 'bank_deposit')).toBe('pay');
    expect(kindOf('driver', 'complete_bus_work_task')).toBe('pay');
    // 学习模板 = 场景今天真实记录的维度：超市收银 / 采购帮手 math_checkout、补货 math_restock（supermarket.ts:886），美容院工单 english_listen（hairSalon.ts:1313）
    const profileOf = (serviceId: string): string | undefined => SERVICES.find((service) => service.serviceId === serviceId)?.learningProfileId;
    expect(profileOf('cashier')).toBe('math_checkout');
    expect(profileOf('shopping_assistant')).toBe('math_checkout');
    expect(profileOf('stock_clerk')).toBe('math_restock');
    expect(profileOf('checkout_purchase')).toBe('math_checkout');
    expect(profileOf('wash_assistant')).toBe('english_listen');
    expect(profileOf('hair_stylist')).toBe('english_listen');
    expect(profileOf('makeup_artist')).toBe('english_listen');
    for (const none of ['clerk', 'driver', 'purchase_bus_pass', 'exchange', 'deposit', 'withdraw', 'inquiry', 'beauty_service_purchase']) expect(profileOf(none), none).toBeUndefined();
    // 证据规格按步骤：美容院推进记 english_listen、结算记 math_checkout（hairSalon.ts:1313 / 1287）
    const salonSteps = SERVICES.find((service) => service.serviceId === 'hair_stylist')!.steps;
    expect(salonSteps.find((step) => step.stepId === 'advance_service_work')?.evidenceSpecId).toBe('english_listen');
    expect(salonSteps.find((step) => step.stepId === 'complete_service_work')?.evidenceSpecId).toBe('math_checkout');
    expect(salonSteps.find((step) => step.stepId === 'issue_service_work')?.evidenceSpecId).toBeUndefined();
  });

  it('59 U59-01: 4 个银行服务映射到真实柜台（兑换 / 查询 → 1 号柜台，存款 / 取款 → 2 号柜台），与取号机实际分台一致', () => {
    const bank = FOUR_CORE_SERVICE_DEFINITIONS.bank;
    expect(bank.map((service) => service.serviceId)).toEqual(['exchange', 'deposit', 'withdraw', 'inquiry']);
    expect([...BANK_BUSINESSES]).toEqual(['exchange', 'deposit', 'withdraw', 'inquiry']);
    // 名字就是 bankSceneDef.ts 里 BANK_SERVICES 的双语名，票号前缀也来自它
    expect(bank.map((service) => [service.nameZh, service.nameEn])).toEqual(BANK_SERVICES.map((meta) => [meta.zh, meta.en]));

    const expectedCounter: Record<string, 1 | 2> = { exchange: 1, deposit: 2, withdraw: 2, inquiry: 1 };
    for (const service of bank) {
      const counterNo = expectedCounter[service.serviceId];
      expect(service.metadata?.counterNo).toBe(counterNo);
      expect(service.metadata?.ticketPrefix).toBe(BANK_SERVICES.find((meta) => meta.id === service.serviceId)?.prefix);
      // 与取号机同一条双柜台规则（issueBankTicket 是真实实现，不是测试里另写的一份）
      expect(issueBankTicket(initialBankQueueState(), service.serviceId as BankServiceType, 0).counterNo).toBe(counterNo);
      const counterId = counterNo === 1 ? BANK_ANCHORS.counter1.id : BANK_ANCHORS.counter2.id;
      expect(counterId).toBe(counterNo === 1 ? 'counter_1' : 'counter_2');
      expect(service.stationIds).toContain(counterId);
      // 每一步都是这种银行业务允许办的权威命令，并且都在它的柜台上办
      const commands = BANK_BUSINESS_COMMANDS[service.serviceId];
      expect([...service.commands]).toEqual([...commands]);
      expect(service.steps.map((step) => step.stepId)).toEqual([...commands]);
      for (const step of service.steps) expect(step.stationKind).toBe(counterId);
      expect(service.queuePolicyId).toBe('ticketed');
    }
  });

  it('59 U59-01: 目录里的每个站位 / 设施 / 排队位 ID 都在场景定义里，NPC 世界锚点都在 worldAnchors 里', () => {
    // 「真实 ID 集合」本身就是各场景定义的设施表
    expect([...REAL_STATION_IDS.supermarket].sort()).toEqual(MARKET_STATIONS.map((s) => s.id).sort());
    expect([...REAL_STATION_IDS.bank].sort()).toEqual(Object.values(BANK_ANCHORS).map((a) => a.id).sort());
    expect([...REAL_STATION_IDS.hair_salon].sort()).toEqual(
      [...BEAUTY_PROPS.map((p) => p.id), 'hs_seat_wash_approach', 'hs_seat_style_approach', 'hs_seat_color_approach', 'hs_seat_makeup_approach'].sort(),
    );
    expect([...REAL_STATION_IDS.bus_company].sort()).toEqual(
      [...BUS_COMPANY_PROPS.map((p) => p.id), ...BUS_COMPANY_QUEUE_SPOTS.map((q) => q.id), 'bus_company_entry', 'bus_company_exit_door', 'bus_company_depot_door'].sort(),
    );

    for (const venue of VENUES) {
      const real = REAL_STATION_IDS[venue.venueId];
      expect(real.has(venue.waitingAnchorId)).toBe(true);
      expect(real.has(venue.serviceAnchorId)).toBe(true);
      expect(real.has(venue.exitAnchorId ?? '')).toBe(true);
      for (const [purpose, station] of Object.entries(venue.stations)) {
        expect(station.mapId, `${venue.venueId}.${purpose}`).toBe(venue.mapId);
        expect(real.has(station.entityId), `${venue.venueId}.${purpose}`).toBe(true);
      }
      // NPC 顾客 / 员工停驻的世界锚点：用 worldAnchors 真实的查表函数逐个查得到
      for (const anchorId of venue.participantAnchorIds) {
        expect(anchorPoint(venue.mapId, anchorId), `${venue.venueId}:${anchorId}`).not.toBeNull();
        expect(anchorIdsOf(venue.mapId)).toContain(anchorId);
      }
    }
    for (const service of SERVICES) {
      const real = REAL_STATION_IDS[service.venueId];
      for (const stationId of service.stationIds) expect(real.has(stationId), `${service.serviceId}:${stationId}`).toBe(true);
      for (const step of service.steps) expect(real.has(step.stationKind), `${service.serviceId}:${step.stepId}`).toBe(true);
    }

    // 公交柜台前的 3 个物理排队位就是场景定义里的那 3 个（每处 1 人）
    expect([...FOUR_CORE_VENUE_DEFINITIONS.bus_company.queueSpotIds]).toEqual(BUS_COMPANY_QUEUE_SPOTS.map((q) => q.id));
    expect(BUS_COMPANY_QUEUE_SPOTS.every((q) => q.capacity === 1)).toBe(true);
    expect(FOUR_CORE_VENUE_DEFINITIONS.bus_company.waitingAnchorId).toBe('queue_1');

    // 美容院四个服务区各有真实服务椅
    expect(Object.fromEntries(Object.entries(SALON_SEAT_BY_ZONE).map(([zone, seat]) => [zone, seat.entityId]))).toEqual({
      wash: 'seat_wash',
      style: 'seat_style',
      color: 'seat_color',
      makeup: 'seat_makeup',
    });

    // 整份目录自审：零问题
    expect(auditVenueCatalogue()).toEqual([]);
  });

  it('59 U59-01: 业务 ID 都是真实标识，每一步都是这家店自己的权威命令', () => {
    expect(SERVICES.map((service) => service.serviceId)).toEqual([
      'checkout_purchase',
      'shopping_assistant',
      'stock_clerk',
      'cashier',
      'exchange',
      'deposit',
      'withdraw',
      'inquiry',
      'purchase_bus_pass',
      'clerk',
      'driver',
      'beauty_service_purchase',
      'wash_assistant',
      'hair_stylist',
      'makeup_artist',
      ...VENUE_ROLE_IDS.boutique,
    ]);
    for (const service of SERVICES) {
      // 顾客业务 = 开始它的权威命令；工作任务 = 工种；银行业务 = 取号业务
      if (service.kind === 'purchase') expect(commandVenue(service.serviceId, service.venueId)).toBe(service.venueId);
      if (service.kind === 'work') expect(isRoleId(service.serviceId)).toBe(true);
      if (service.kind === 'bank') expect(BANK_BUSINESSES).toContain(service.serviceId);
      expect(service.venueId).toBe(FOUR_CORE_VENUE_DEFINITIONS[service.venueId].venueId);
      expect(service.requiresSettlementAuthority).toBe(true);
      expect(service.steps.length).toBeGreaterThan(0);
      // 步骤 ID 就是那一步的权威命令，归这家店，并且列在 commands 里
      for (const step of service.steps) {
        expect(commandVenue(step.stepId, service.venueId), `${service.serviceId}:${step.stepId}`).toBe(service.venueId);
        expect(service.commands).toContain(step.stepId);
      }
      for (const command of service.commands) expect(commandVenue(command, service.venueId)).toBe(service.venueId);
    }

    // 美容院：顾客业务挂着真实服务目录全集；每个岗位能做的服务 = 服务端 roleAllowsService 的同一条规则
    const salon = FOUR_CORE_SERVICE_DEFINITIONS.hair_salon;
    expect(salon[0]?.metadata?.serviceIds).toEqual(BEAUTY_SERVICE_CATALOG.map((svc) => svc.id));
    const byRole = Object.fromEntries(salon.slice(1).map((service) => [service.serviceId, service.metadata?.serviceIds]));
    expect(byRole).toEqual({
      wash_assistant: salonServicesForRole('wash_assistant').map((svc) => svc.id),
      hair_stylist: salonServicesForRole('hair_stylist').map((svc) => svc.id),
      makeup_artist: salonServicesForRole('makeup_artist').map((svc) => svc.id),
    });
    expect(salonServicesForRole('wash_assistant').map((svc) => svc.id)).toEqual(WASH_SERVICES.map((svc) => svc.id));
    const allowed = new Set(Object.values(byRole).flat());
    for (const svc of BEAUTY_SERVICE_CATALOG) {
      if (!svc.isRemover) expect(allowed, svc.id).toContain(svc.id); // 每一项非卸妆服务至少有一个岗位能做
    }

    // 公交：售票任务 C01–C05 与每班上限、司机任务 D01 / D02、公交卡套餐，都取自 shared/bus_company/bus.ts
    const bus = FOUR_CORE_SERVICE_DEFINITIONS.bus_company;
    expect(bus.find((service) => service.serviceId === 'clerk')?.metadata).toMatchObject({
      taskKeys: BUS_CLERK_TASKS.map((task) => task.id),
      tasksPerShift: BUS_CLERK_TASKS_PER_SHIFT,
    });
    expect(bus.find((service) => service.serviceId === 'driver')?.metadata).toMatchObject({
      tasks: BUS_DRIVER_TASKS.map((task) => ({ taskKey: task.id, routeId: task.routeId })),
      shiftCutoffMinute: BUS_DRIVER_SHIFT_CUTOFF,
    });
    expect(bus.find((service) => service.serviceId === 'purchase_bus_pass')?.metadata).toEqual({
      productIds: BUS_PRODUCTS.map((product) => product.id),
    });
  });

  it('59 U59-01: 队列策略按方案 §4.2（银行 ticketed、超市 / 美容院 single_customer、公交 physical_fifo、补货 / 驾驶 none）', () => {
    expect(VENUES.map((venue) => [venue.venueId, venue.queuePolicy])).toEqual([
      ['supermarket', 'single_customer'],
      ['bank', 'ticketed'],
      ['bus_company', 'physical_fifo'],
      ['hair_salon', 'single_customer'],
      ['boutique', 'single_customer'],
    ]);
    const policyOf = (venueId: CoreVenueId, serviceId: string): string | undefined =>
      FOUR_CORE_SERVICE_DEFINITIONS[venueId].find((service) => service.serviceId === serviceId)?.queuePolicyId;
    expect(policyOf('bank', 'exchange')).toBe('ticketed');
    expect(policyOf('bank', 'inquiry')).toBe('ticketed');
    expect(policyOf('supermarket', 'checkout_purchase')).toBe('single_customer');
    expect(policyOf('supermarket', 'shopping_assistant')).toBe('single_customer');
    expect(policyOf('supermarket', 'cashier')).toBe('single_customer');
    expect(policyOf('supermarket', 'stock_clerk')).toBe('none');
    expect(policyOf('hair_salon', 'beauty_service_purchase')).toBe('single_customer');
    expect(policyOf('hair_salon', 'wash_assistant')).toBe('single_customer');
    expect(policyOf('bus_company', 'purchase_bus_pass')).toBe('physical_fifo');
    expect(policyOf('bus_company', 'clerk')).toBe('physical_fifo');
    expect(policyOf('bus_company', 'driver')).toBe('none');
  });

  it('59 U59-01: 场所数据里没有任何金额——全部四域都没有 defaultRewardCoins 这个字段', () => {
    for (const service of SERVICES) {
      expect(service, service.serviceId).not.toHaveProperty('defaultRewardCoins');
      expect(JSON.stringify(service), service.serviceId).not.toMatch(/rewardCoins|defaultRewardCoins/);
    }
    for (const venue of VENUES) {
      expect(JSON.stringify(venue)).not.toMatch(/reward|coins|wage|salary/i);
    }
    for (const venueId of ['bank', 'bus_company'] as const) {
      expect(JSON.stringify(FOUR_CORE_SERVICE_DEFINITIONS[venueId])).not.toMatch(/reward|defaultRewardCoins/i);
    }
  });

  it('59 U59-01: 旧版编造的 ID 一个都不剩（服务、站位、岗位）', () => {
    const serviceIds = new Set(SERVICES.map((service) => service.serviceId));
    for (const id of FABRICATED_SERVICE_IDS) expect(serviceIds.has(id), id).toBe(false);
    const anchorIds = new Set(allAnchorIdsInCatalogue());
    for (const id of FABRICATED_ANCHOR_IDS) expect(anchorIds.has(id), id).toBe(false);
    // 编造的站位也不在任何场景定义里（证明上面那份清单确实是「编造的」，不是漏登记）
    const everyRealId = new Set(CORE_VENUES.flatMap((venueId) => [...REAL_STATION_IDS[venueId]]));
    for (const id of FABRICATED_ANCHOR_IDS) expect(everyRealId.has(id), id).toBe(false);
    for (const id of FABRICATED_ROLE_IDS) {
      expect((ROLE_IDS as readonly string[]).includes(id), id).toBe(false);
      for (const venue of VENUES) expect((venue.roleIds as readonly string[]).includes(id), `${id}@${venue.venueId}`).toBe(false);
    }
  });

  it('59 U59-01: ID 唯一；重复注册被拒绝，且不留注册了一半的状态', () => {
    expect(new Set(VENUES.map((venue) => venue.venueId)).size).toBe(5);
    const serviceIds = SERVICES.map((service) => service.serviceId);
    expect(new Set(serviceIds).size).toBe(serviceIds.length);
    for (const venue of VENUES) {
      expect(new Set(venue.serviceIds).size).toBe(venue.serviceIds.length);
    }

    const registry = new ServiceRegistry('production');
    registerFourCoreVenues(registry, adapters);
    const bankVenue = registry.getVenue('bank');
    expect(() => registerFourCoreVenues(registry, adapters)).toThrow(/Venue "supermarket" is already registered/);
    // 第二次注册一个字都没写进去：原来登记的还是同一批对象
    expect(registry.getVenue('bank')).toBe(bankVenue);
    expect(registry.getVenue('bank')).toBe(FOUR_CORE_VENUE_DEFINITIONS.bank);

    // 事先被人登记了同名的场所或结算适配器：整批拒绝，四域一个都不登记（检查全部在前，写注册表在后）
    const blockedByVenue = new ServiceRegistry('production');
    blockedByVenue.registerVenue(FOUR_CORE_VENUE_DEFINITIONS.bank);
    expect(() => registerFourCoreVenues(blockedByVenue, adapters)).toThrow(/Venue "bank" is already registered/);
    expect(blockedByVenue.getVenue('supermarket')).toBeUndefined();
    expect(blockedByVenue.getService('checkout_purchase')).toBeUndefined();

    const blockedByAdapter = new ServiceRegistry('test');
    blockedByAdapter.registerSettlementAdapter(adapters.bank);
    expect(() => registerFourCoreVenues(blockedByAdapter, adapters)).toThrow(/Settlement adapter for venue "bank" is already registered/);
    expect(blockedByAdapter.getVenue('supermarket')).toBeUndefined();
    expect(blockedByAdapter.getSettlementAdapter('supermarket')).toBeUndefined();
    expect(blockedByAdapter.getService('deposit')).toBeUndefined();

    // 测试模式下也一样拒绝重复（不悄悄覆盖）
    const testRegistry = new ServiceRegistry('test');
    registerFourCoreVenues(testRegistry, adapters);
    expect(() => registerFourCoreVenues(testRegistry, adapters)).toThrow(/already registered/);
  });

  it('59 U59-01: 未知服务、编造的服务 / 站位 / 岗位 / 命令、不真实的 mapId 一律被拒绝', () => {
    const registry = new ServiceRegistry('production');
    registerFourCoreVenues(registry, adapters);
    expect(() => registry.resolveExecutable('bank', 'unknown_service')).toThrow(/Unregistered service "unknown_service"/);
    expect(() => registry.resolveExecutable('unknown_venue', 'deposit')).toThrow(/Unregistered venue/);
    for (const fabricated of FABRICATED_SERVICE_IDS) {
      expect(() => registry.resolveExecutable('bank', fabricated)).toThrow(/Unregistered service/);
      expect(() => registry.resolveExecutable('bus_company', fabricated)).toThrow(/Unregistered service/);
    }

    const bank = FOUR_CORE_VENUE_DEFINITIONS.bank;
    const deposit = FOUR_CORE_SERVICE_DEFINITIONS.bank[1];
    const auditText = (venues: readonly RealVenueDefinition[], services: readonly RealServiceDefinition[]): string =>
      auditVenueCatalogue(venues, services).join('\n');
    // 故意把目录改坏：改坏的副本类型上不再是合法目录，所以经 unknown 转一手
    const badVenue = (patch: Record<string, unknown>): RealVenueDefinition => ({ ...bank, ...patch }) as unknown as RealVenueDefinition;
    const badService = (patch: Record<string, unknown>): RealServiceDefinition => ({ ...deposit, ...patch }) as unknown as RealServiceDefinition;

    // 编造的站位
    expect(auditText([badVenue({ serviceAnchorId: 'bank_teller_counter_1' })], SERVICES)).toMatch(/serviceAnchorId "bank_teller_counter_1" 不是它的场景定义里的设施/);
    expect(auditText([badVenue({ participantAnchorIds: ['b_waiting_bench'] })], SERVICES)).toMatch(/世界锚点 "b_waiting_bench" 不在 worldAnchors 里/);
    // 不真实的 mapId
    expect(auditText([badVenue({ mapId: 'star_bank' })], SERVICES)).toMatch(/mapId "star_bank" 不是它的真实场景/);
    // 编造的岗位
    expect(auditText([badVenue({ roleIds: ['teller'] })], SERVICES)).toMatch(/岗位 "teller" 不是它的既有工作岗位/);
    // 编造的服务 ID（不在四域里 / 没有列在场所里）
    expect(auditText([bank], [badService({ serviceId: 'bank_counter_service' })])).toMatch(/"bank_counter_service" 没有列在场所 "bank" 的 serviceIds 里/);
    expect(auditText([bank], [badService({ venueId: 'unknown' })])).toMatch(/场所 "unknown" 不在营业场所目录里/);
    // 别家的命令 / 没列进 commands 的步骤 / 不存在的工位
    expect(auditText([bank], [badService({ steps: [{ ...deposit.steps[0], stepId: 'issue_bus_work_task' }] })])).toMatch(/步骤 "issue_bus_work_task" 不是 bank 的权威命令/);
    expect(auditText([bank], [badService({ commands: ['bank_deposit'] })])).toMatch(/步骤 "bank_claim_interest" 没有列在它的 commands 里/);
    expect(auditText([bank], [badService({ steps: [{ ...deposit.steps[0], stationKind: 'bank_teller_counter_1' }] })])).toMatch(/工位 "bank_teller_counter_1" 不是 bank 的设施/);
    // §3.3 字段不自洽：转换表不存在、结算适配器指向别家、步骤种类 / 核验器 / 证据规格不是真实值、岗位要求超出场所岗位
    expect(auditText([bank], [badService({ workflowId: 'magic' })])).toMatch(/转换表 "magic" 不存在/);
    expect(auditText([bank], [badService({ settlementAdapterId: 'supermarket' })])).toMatch(/结算适配器 "supermarket" 不是它所在场所 "bank" 的/);
    expect(auditText([bank], [badService({ steps: [{ ...deposit.steps[0], kind: 'teleport' }] })])).toMatch(/种类 "teleport" 不是 §3.3 的七种之一/);
    expect(auditText([bank], [badService({ steps: [{ ...deposit.steps[0], verificationId: 'bank_claim_interest' }] })])).toMatch(/核验器 "bank_claim_interest" 不是它自己的权威命令/);
    expect(auditText([bank], [badService({ steps: [{ ...deposit.steps[0], evidenceSpecId: 'telepathy' }] })])).toMatch(/证据规格 "telepathy" 不是既有的难度维度/);
    expect(auditText([bank], [badService({ learningProfileId: 'telepathy' })])).toMatch(/学习模板 "telepathy" 不是既有的难度维度/);
    expect(auditText([bank], [badService({ actorRequirements: ['teller'] })])).toMatch(/岗位要求 "teller" 不是 bank 的既有工作岗位/);
    // 场所的 §3.3 字段：常用站位 / 排队位必须在 stationRefs 里，人员资格策略不能为空
    expect(auditText([badVenue({ stationRefs: [] })], SERVICES)).toMatch(/serviceAnchorId "counter_1" 没有列在 stationRefs 里/);
    expect(auditText([badVenue({ queueSpotIds: ['queue_9'] })], SERVICES)).toMatch(/排队位 "queue_9" 不在它的场景定义里/);
    expect(auditText([badVenue({ participantPolicyId: '' })], SERVICES)).toMatch(/没有人员资格策略 participantPolicyId/);
    // 场所数据里写金额（即使从 JSON 带进来也查得出）
    expect(auditText([bank], [badService({ defaultRewardCoins: 25 })])).toMatch(/写了金额 defaultRewardCoins/);
    // 生产模式拒绝非权威适配器
    expect(() =>
      registerFourCoreVenues(new ServiceRegistry('production'), { ...adapters, bank: { ...adapters.bank, isAuthoritative: false } }),
    ).toThrow(/Production mode rejects non-authoritative settlement adapter/);
    // 适配器的场所对不上
    expect(() => registerFourCoreVenues(new ServiceRegistry('test'), { ...adapters, bank: adapters.supermarket })).toThrow(/does not match "bank"/);
  });

  it('59 U59-01: 3 个测试夹具场所不改核心即可注册，并与四个真实场所并存、各跑通一条完整工单；错误权限（错岗位 / 顾客业务带岗位）被拒', async () => {
    // 真实四域用生产模式注册（权威适配器）；夹具的模拟适配器是非权威的，只能进测试模式的注册表——这正是生产拒绝无权威适配器
    const registry = new ServiceRegistry('production');
    registerFourCoreVenues(registry, adapters);
    const testRegistry = new ServiceRegistry('test');
    const bundles = registerAllDemoVenues(testRegistry);
    for (const venueId of CORE_VENUES) {
      testRegistry.registerVenue(FOUR_CORE_VENUE_DEFINITIONS[venueId]);
      for (const service of FOUR_CORE_SERVICE_DEFINITIONS[venueId]) testRegistry.registerService(service);
      testRegistry.registerSettlementAdapter(adapters[venueId]);
    }
    expect(bundles.map((bundle) => bundle.venue.venueId)).toEqual(['cafe_demo', 'clinic_demo', 'library_demo']);
    // 夹具用自己的场所 / 业务 / 适配器对象登记；核心注册表不认识任何场所名，所以不需要为夹具改核心
    for (const bundle of bundles) {
      const resolved = testRegistry.resolveExecutable(bundle.venue.venueId, bundle.services[0].serviceId);
      expect(resolved.venue).toBe(bundle.venue);
      expect(resolved.service).toBe(bundle.services[0]);
      expect(resolved.adapter).toBe(bundle.adapter ?? null);
    }
    // 四个真实场所原样还在（同一批对象），真实目录的自审与夹具无关
    for (const venueId of CORE_VENUES) expect(registry.getVenue(venueId)).toBe(FOUR_CORE_VENUE_DEFINITIONS[venueId]);
    expect(auditVenueCatalogue()).toEqual([]);

    // 2026-12-14 10:30 小镇时间：真实四域与三个夹具都在营业
    const runtime = new ServiceTaskRuntime({
      registry: testRegistry,
      visibleClock: new VisibleScopeClock(true),
      serverClock: new ServerWallClock(Date.UTC(2026, 11, 14, 2, 30, 0)),
      actorId: 'c1',
    });
    // 错误权限 = 0：岗位不对、顾客业务带岗位、别家店的岗位，签发一律被拒，适配器一次都没被调用
    await expect(runtime.issueTask({ taskId: 't-perm-1', venueId: 'bus_company', serviceId: 'driver', roleId: 'clerk', commandId: 'c' })).rejects.toThrow(/requires one of roles \[driver\]/);
    await expect(runtime.issueTask({ taskId: 't-perm-2', venueId: 'bus_company', serviceId: 'driver', roleId: 'cashier', commandId: 'c' })).rejects.toThrow(/requires one of roles \[driver\]/);
    await expect(runtime.issueTask({ taskId: 't-perm-3', venueId: 'bank', serviceId: 'deposit', customerId: 'c1', roleId: 'teller', commandId: 'c' })).rejects.toThrow(/customer business and takes no role/);
    await expect(runtime.issueTask({ taskId: 't-perm-4', venueId: 'cafe_demo', serviceId: 'cafe_latte_order', customerId: 'v', roleId: 'hair_stylist', commandId: 'c' })).rejects.toThrow(/customer business and takes no role/);
    expect(runtime.listActiveTasks()).toEqual([]);

    // 一条完整工单：咖啡馆访客走物理队列被叫到咖啡师台 → 制作 → 模拟结算；银行取号 → 叫号 → 到柜台 → 结算；司机不排队直接接单交回
    // 夹具的队列配置（排队位、工位）来自夹具自己的场所定义，不改核心
    for (const bundle of bundles) runtime.configureQueueFromVenue(bundle.venue);
    for (const venueId of CORE_VENUES) runtime.configureQueueFromVenue(FOUR_CORE_VENUE_DEFINITIONS[venueId]);
    const ticket = runtime.queueManager.enqueue({ venueId: 'cafe_demo', actorRef: 'cafe_demo_visitor_1', serviceId: 'cafe_latte_order', policy: 'physical_fifo', taskId: 't-cafe_demo' });
    runtime.queueManager.markArrived('cafe_demo', ticket.ticketId);
    await runtime.issueTask({ taskId: 't-cafe_demo', venueId: 'cafe_demo', serviceId: 'cafe_latte_order', customerId: 'cafe_demo_visitor_1', queueTicketId: ticket.ticketId, commandId: 'c' });
    runtime.queueManager.confirmArrival('cafe_demo', ticket.ticketId);
    runtime.advanceStage('t-cafe_demo', 'active');
    runtime.completeStep('t-cafe_demo', 'brew_latte');
    runtime.advanceStage('t-cafe_demo', 'ready');
    expect((await runtime.settleTask('t-cafe_demo')).authoritative).toBe(true);
    const bankTask = await runtime.issueTask({ taskId: 't-bank', venueId: 'bank', serviceId: 'deposit', customerId: 'c1', commandId: 'c' });
    expect(runtime.queueManager.getTicket('bank', bankTask.queueTicketId!)).toMatchObject({ status: 'waiting', counterNo: 2 });
    expect(runtime.queueManager.callNext('bank', { counterNo: 2 })?.ticketId).toBe(bankTask.queueTicketId);
    runtime.queueManager.confirmArrival('bank', bankTask.queueTicketId!);
    runtime.advanceStage('t-bank', 'active');
    runtime.advanceStage('t-bank', 'ready');
    expect((await runtime.settleTask('t-bank')).stage).toBe('settled');
    await runtime.issueTask({ taskId: 't-bus_company', venueId: 'bus_company', serviceId: 'driver', commandId: 'c' });
    runtime.advanceStage('t-bus_company', 'active');
    runtime.advanceStage('t-bus_company', 'ready');
    expect((await runtime.settleTask('t-bus_company')).stage).toBe('settled');
    for (const taskId of ['t-cafe_demo', 't-bank', 't-bus_company']) expect(runtime.getActiveTask(taskId)).toBeUndefined();
    expect(runtime.resources.listOpenBundles()).toEqual([]);
    // 四域的队列配置由目录自动喂给队列管理器：银行 2200 / 35000、公交 3 个排队位 + 500ms 离场缓冲、银行双柜台
    expect(queueConfigOfVenue(FOUR_CORE_VENUE_DEFINITIONS.bank)).toEqual({
      venueId: 'bank',
      policy: 'ticketed',
      timing: { callDelayMs: 2200, missTimeoutMs: 35000 },
      serviceStationIds: ['counter_1', 'counter_2'],
    });
    expect(queueConfigOfVenue(FOUR_CORE_VENUE_DEFINITIONS.bus_company)).toMatchObject({ policy: 'physical_fifo', timing: { nextCallDelayMs: 500 }, queueSpotIds: ['queue_1', 'queue_2', 'queue_3'] });
  });
});
