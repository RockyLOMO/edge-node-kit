/**
 * 59 号方案（补充 5）：测试专用示例场所——示例图书馆 library_demo。
 *
 * 按方案 §8 的形状：没有 NPC 顾客、没有支付、借阅类服务只有一步（扫码登记）。
 * 验证「可选阶段并非所有任务强制结账」：业务不要求权威结算、没有结算适配器、队列策略 none、工单可以没有顾客；
 * 工单走到 ready 后由 finishTask 办结，全程不碰钱。
 * 营业时间是夹具数字，只为跑通生命周期。
 */
import type { QueueVenueConfig } from '../../src/core/service/serviceRuntime';
import type { DemoVenueBundle } from './serviceDemoFixtures';
import type { ResourceRef, ServiceDefinition, VenueDefinition } from '../../src/core/service/contracts';

export const LIBRARY_DEMO_VENUE_ID = 'library_demo';
export const LIBRARY_DEMO_DESK_ID = 'library_borrow_desk';

function station(entityId: string): ResourceRef {
  return { mapId: LIBRARY_DEMO_VENUE_ID, entityId: entityId };
}

export function createLibraryDemoBundle(): DemoVenueBundle {
  const venue: VenueDefinition = {
    venueId: LIBRARY_DEMO_VENUE_ID,
    mapId: LIBRARY_DEMO_VENUE_ID,
    nameZh: '示例图书馆',
    nameEn: 'Demo Library',
    queuePolicy: 'none',
    participantPolicyId: LIBRARY_DEMO_VENUE_ID,
    operatingHours: { openMinute: 9 * 60, closeMinute: 21 * 60 },
    roleIds: [],
    serviceIds: ['library_book_checkout'],
    stationRefs: [station(LIBRARY_DEMO_DESK_ID), station('library_exit_door')],
    serviceStationIds: [LIBRARY_DEMO_DESK_ID],
    waitingAnchorId: LIBRARY_DEMO_DESK_ID,
    serviceAnchorId: LIBRARY_DEMO_DESK_ID,
    exitAnchorId: 'library_exit_door',
  };
  const services: readonly ServiceDefinition[] = [
    {
      serviceId: 'library_book_checkout',
      venueId: LIBRARY_DEMO_VENUE_ID,
      kind: 'service',
      nameZh: '图书借阅',
      nameEn: 'Book Checkout',
      steps: [{ stepId: 'scan_book', kind: 'verify', labelZh: '扫码登记', labelEn: 'Scan book', stationKind: LIBRARY_DEMO_DESK_ID, verificationId: 'scan_book', required: true }],
      actorRequirements: [],
      queuePolicyId: 'none',
      workflowId: 'venue_task',
      requiresSettlementAuthority: false,
    },
  ];
  const queueConfig: QueueVenueConfig = { venueId: LIBRARY_DEMO_VENUE_ID, policy: 'none', serviceStationIds: [LIBRARY_DEMO_DESK_ID] };
  return { venue, services, queueConfig };
}
