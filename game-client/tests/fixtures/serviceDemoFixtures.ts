/**
 * 59 号方案（补充 5）：测试专用示例场所的总入口（cafe_demo / clinic_demo / library_demo）。
 *
 * 强制隔离在 `game-client/tests/fixtures/`，绝不放进 `game-client/src/`，
 * 用于证明 59 号注册表与运行层的配置化扩展能力：三个夹具只靠「定义注册 + 业务校验适配器」接入，不改任何内核。
 * 每个夹具的定义各自在一个文件里（cafeDemoFixtures / clinicDemoFixtures / libraryDemoFixtures），形状按方案 §8。
 */
import type { QueueVenueConfig, ServiceRegistry } from '../../src/core/service/serviceRuntime';
import type { ServiceDefinition, ServiceSettlementAdapter, VenueDefinition } from '../../src/core/service/contracts';
import { CAFE_DEMO_VISITOR, createCafeDemoBundle } from './cafeDemoFixtures';
import { createClinicDemoBundle } from './clinicDemoFixtures';
import { createLibraryDemoBundle } from './libraryDemoFixtures';

export interface DemoVenueBundle {
  readonly venue: VenueDefinition;
  readonly services: readonly ServiceDefinition[];
  /** 模拟结算适配器；不需要结算的夹具（诊所、图书馆）没有 */
  readonly adapter?: ServiceSettlementAdapter;
  readonly queueConfig: QueueVenueConfig;
}

export {
  CAFE_DEMO_QUEUE_SPOT_IDS,
  CAFE_DEMO_SEAT_ID,
  CAFE_DEMO_VISITOR,
  CAFE_DEMO_VENUE_ID,
  CAFE_DEMO_WORKSTATION_IDS,
  createCafeDemoBundle,
} from './cafeDemoFixtures';
export { CLINIC_DEMO_APPOINTMENT_WINDOW_MS, CLINIC_DEMO_STATION_ID, CLINIC_DEMO_TICKET_KIOSK_ID, CLINIC_DEMO_VENUE_ID, createClinicDemoBundle } from './clinicDemoFixtures';
export { LIBRARY_DEMO_DESK_ID, LIBRARY_DEMO_VENUE_ID, createLibraryDemoBundle } from './libraryDemoFixtures';

/** 三个夹具各自的登记函数：场所 → 业务 →（有就）结算适配器 */
export function registerDemoBundle(registry: ServiceRegistry, bundle: DemoVenueBundle): void {
  registry.registerVenue(bundle.venue);
  for (const service of bundle.services) registry.registerService(service);
  if (bundle.adapter) registry.registerSettlementAdapter(bundle.adapter);
}

/**
 * 三个夹具全部登记。模拟适配器按「模拟」的本义登记为非权威（isAuthoritative: false），
 * 所以要用测试模式的注册表；生产模式的注册表会拒绝它们——这正是生产拒绝无权威适配器的证明。
 */
export function registerAllDemoVenues(registry: ServiceRegistry): readonly DemoVenueBundle[] {
  const bundles = [createCafeDemoBundle(false), createClinicDemoBundle(), createLibraryDemoBundle()];
  for (const bundle of bundles) registerDemoBundle(registry, bundle);
  return bundles;
}

/** 咖啡馆那一位临时访客（独立 instanceId，不是常住居民） */
export const DEMO_VISITOR = CAFE_DEMO_VISITOR;
