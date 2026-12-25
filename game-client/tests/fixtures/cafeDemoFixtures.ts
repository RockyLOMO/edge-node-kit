/**
 * 59 号方案（补充 5）：测试专用示例场所——示例咖啡馆 cafe_demo。
 *
 * 强制隔离在 `game-client/tests/fixtures/`，绝不放进 `game-client/src/`。按方案 §8 的形状：
 * 2 个工作台（咖啡师台、浓缩机台）、1 个临时访客、2 个排队位、1 个座椅、1 种单品需求 + 1 种组合需求、各 1 个服务步骤、
 * 模拟结算适配器（只在测试里用；isAuthoritative 可设 false 以证明生产模式拒绝非权威适配器）。
 * 这里出现的营业时间、工资、价格都是夹具数字，只为跑通生命周期，不是真实业务数据。
 */
import { VISIBLE_TIMING_PRESETS } from '../../src/core/service/serviceClocks';
import type { DemoVenueBundle } from './serviceDemoFixtures';
import type { ResourceRef, ServiceDefinition, ServiceSettlementAdapter, VenueDefinition } from '../../src/core/service/contracts';

export const CAFE_DEMO_VENUE_ID = 'cafe_demo';
/** 唯一的临时访客：独立 instanceId，不是任何常住居民 */
export const CAFE_DEMO_VISITOR = { actorRef: 'cafe_demo_visitor_1', kind: 'visitor', presetIndex: 0 } as const;
/** 店里只有这一把客人椅 */
export const CAFE_DEMO_SEAT_ID = 'cafe_window_seat';
export const CAFE_DEMO_QUEUE_SPOT_IDS = ['cafe_queue_1', 'cafe_queue_2'] as const;
export const CAFE_DEMO_WORKSTATION_IDS = ['cafe_barista_station', 'cafe_espresso_station'] as const;

function station(entityId: string, anchorId?: string): ResourceRef {
  return { mapId: CAFE_DEMO_VENUE_ID, entityId: entityId, ...(anchorId !== undefined ? { anchorId } : {}) };
}

function makeAdapter(isAuthoritative: boolean, log: { settled: string[]; cancelled: string[] }): ServiceSettlementAdapter {
  return {
    adapterId: `demo-adapter:${CAFE_DEMO_VENUE_ID}`,
    venueId: CAFE_DEMO_VENUE_ID,
    isAuthoritative,
    async issue(input) {
      return { taskId: input.taskId, stage: 'issued' };
    },
    async settle(input) {
      log.settled.push(input.taskId);
      // 夹具工资：单品 5、组合 8——只在测试里
      const rewardCoins = input.serviceId === 'cafe_breakfast_combo' ? 8 : 5;
      return {
        taskId: input.taskId,
        authoritative: true,
        stage: 'settled',
        settledAtMs: 1,
        rewardCoins,
        serverRevision: 2,
        commandId: input.command.commandId,
        metadata: { venueId: input.venueId, serviceId: input.serviceId },
      };
    },
    async cancel(input) {
      log.cancelled.push(`${input.taskId}:${input.reason}`);
      return { taskId: input.taskId, stage: input.reason === 'expired' ? 'expired' : 'cancelled', cancelledAtMs: 1, reason: input.reason };
    },
  };
}

/**
 * cafe_demo 夹具。log 用来核对模拟适配器收到过哪些结算 / 取消。
 */
export function createCafeDemoBundle(isAuthoritative = true, log: { settled: string[]; cancelled: string[] } = { settled: [], cancelled: [] }): DemoVenueBundle {
  const venue: VenueDefinition = {
    venueId: CAFE_DEMO_VENUE_ID,
    mapId: CAFE_DEMO_VENUE_ID,
    nameZh: '示例咖啡馆',
    nameEn: 'Demo Cafe',
    queuePolicy: 'physical_fifo',
    participantPolicyId: CAFE_DEMO_VENUE_ID,
    operatingHours: { openMinute: 8 * 60, closeMinute: 20 * 60 },
    roleIds: [],
    serviceIds: ['cafe_latte_order', 'cafe_breakfast_combo'],
    stationRefs: [station(CAFE_DEMO_WORKSTATION_IDS[0]), station(CAFE_DEMO_WORKSTATION_IDS[1]), station(CAFE_DEMO_SEAT_ID), station(CAFE_DEMO_QUEUE_SPOT_IDS[0]), station(CAFE_DEMO_QUEUE_SPOT_IDS[1]), station('cafe_exit_door')],
    queueSpotIds: CAFE_DEMO_QUEUE_SPOT_IDS,
    serviceStationIds: [CAFE_DEMO_WORKSTATION_IDS[0]],
    waitingAnchorId: CAFE_DEMO_QUEUE_SPOT_IDS[0],
    serviceAnchorId: CAFE_DEMO_WORKSTATION_IDS[0],
    exitAnchorId: 'cafe_exit_door',
    metadata: { departureBufferMs: VISIBLE_TIMING_PRESETS.BUS_DEPARTURE_BUFFER_MS, visitor: CAFE_DEMO_VISITOR.actorRef, seatId: CAFE_DEMO_SEAT_ID },
  };
  const services: readonly ServiceDefinition[] = [
    {
      serviceId: 'cafe_latte_order',
      venueId: CAFE_DEMO_VENUE_ID,
      kind: 'service',
      nameZh: '制作拿铁',
      nameEn: 'Make a Latte',
      // 单品需求：一杯拿铁，一个步骤
      steps: [{ stepId: 'brew_latte', kind: 'operate', labelZh: '制作拿铁', labelEn: 'Brew the latte', stationKind: CAFE_DEMO_WORKSTATION_IDS[0], verificationId: 'brew_latte', required: true }],
      actorRequirements: [],
      queuePolicyId: 'physical_fifo',
      workflowId: 'venue_task',
      settlementAdapterId: CAFE_DEMO_VENUE_ID,
      requiresSettlementAuthority: true,
      metadata: { demand: ['latte'] },
    },
    {
      serviceId: 'cafe_breakfast_combo',
      venueId: CAFE_DEMO_VENUE_ID,
      kind: 'service',
      nameZh: '早餐套餐',
      nameEn: 'Breakfast Combo',
      // 组合需求：拿铁 + 可颂，仍是一个交付步骤
      steps: [{ stepId: 'serve_combo', kind: 'deliver', labelZh: '送上套餐', labelEn: 'Serve the combo', stationKind: CAFE_DEMO_WORKSTATION_IDS[0], verificationId: 'serve_combo', required: true }],
      actorRequirements: [],
      queuePolicyId: 'physical_fifo',
      workflowId: 'venue_task',
      settlementAdapterId: CAFE_DEMO_VENUE_ID,
      requiresSettlementAuthority: true,
      metadata: { demand: ['latte', 'croissant'] },
    },
  ];
  return {
    venue,
    services,
    adapter: makeAdapter(isAuthoritative, log),
    queueConfig: { venueId: CAFE_DEMO_VENUE_ID, policy: 'physical_fifo', timing: { nextCallDelayMs: VISIBLE_TIMING_PRESETS.BUS_DEPARTURE_BUFFER_MS }, queueSpotIds: CAFE_DEMO_QUEUE_SPOT_IDS, serviceStationIds: [CAFE_DEMO_WORKSTATION_IDS[0]] },
  };
}
