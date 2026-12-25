/**
 * 59 号方案（补充 5）：测试专用示例场所——示例小诊所 clinic_demo。
 *
 * 按方案 §8 的形状：1 个取号机、1 个站位、2 种服务类型（常规体检、接种疫苗）、仅测试用的预约时间窗；
 * 验证「无需工资 / 消费也能跑同一条生命周期」——两项服务都不要求权威结算（requiresSettlementAuthority: false），
 * 没有结算适配器，工单到 ready 后由 finishTask 直接办结。
 * 营业时间是夹具数字，只为跑通生命周期。
 */
import type { QueueVenueConfig } from '../../src/core/service/serviceRuntime';
import type { DemoVenueBundle } from './serviceDemoFixtures';
import type { ResourceRef, ServiceDefinition, VenueDefinition } from '../../src/core/service/contracts';

export const CLINIC_DEMO_VENUE_ID = 'clinic_demo';
export const CLINIC_DEMO_TICKET_KIOSK_ID = 'clinic_ticket_kiosk';
export const CLINIC_DEMO_STATION_ID = 'clinic_exam_chair';

/** 仅测试用的预约时间窗（可见时钟毫秒）：进店后 1 秒开窗、60 秒关窗 */
export const CLINIC_DEMO_APPOINTMENT_WINDOW_MS = { openAfterMs: 1000, closeAfterMs: 60_000 } as const;

function station(entityId: string): ResourceRef {
  return { mapId: CLINIC_DEMO_VENUE_ID, entityId: entityId };
}

function service(serviceId: string, nameZh: string, nameEn: string, stepId: string, stepZh: string, stepEn: string): ServiceDefinition {
  return {
    serviceId,
    venueId: CLINIC_DEMO_VENUE_ID,
    kind: 'service',
    nameZh,
    nameEn,
    steps: [{ stepId, kind: 'operate', labelZh: stepZh, labelEn: stepEn, stationKind: CLINIC_DEMO_STATION_ID, verificationId: stepId, required: true }],
    actorRequirements: [],
    queuePolicyId: 'appointment',
    workflowId: 'venue_task',
    requiresSettlementAuthority: false,
  };
}

export function createClinicDemoBundle(): DemoVenueBundle {
  const venue: VenueDefinition = {
    venueId: CLINIC_DEMO_VENUE_ID,
    mapId: CLINIC_DEMO_VENUE_ID,
    nameZh: '示例小诊所',
    nameEn: 'Demo Clinic',
    queuePolicy: 'appointment',
    participantPolicyId: CLINIC_DEMO_VENUE_ID,
    operatingHours: { openMinute: 8 * 60, closeMinute: 18 * 60 },
    roleIds: [],
    serviceIds: ['clinic_checkup', 'clinic_vaccination'],
    stationRefs: [station(CLINIC_DEMO_TICKET_KIOSK_ID), station(CLINIC_DEMO_STATION_ID), station('clinic_exit_door')],
    serviceStationIds: [CLINIC_DEMO_STATION_ID],
    waitingAnchorId: CLINIC_DEMO_TICKET_KIOSK_ID,
    serviceAnchorId: CLINIC_DEMO_STATION_ID,
    exitAnchorId: 'clinic_exit_door',
  };
  const services: readonly ServiceDefinition[] = [
    service('clinic_checkup', '常规体检', 'General Checkup', 'take_temperature', '测量体温', 'Take temperature'),
    service('clinic_vaccination', '接种疫苗', 'Vaccination', 'give_shot', '打针', 'Give the shot'),
  ];
  const queueConfig: QueueVenueConfig = { venueId: CLINIC_DEMO_VENUE_ID, policy: 'appointment', serviceStationIds: [CLINIC_DEMO_STATION_ID] };
  return { venue, services, queueConfig };
}
