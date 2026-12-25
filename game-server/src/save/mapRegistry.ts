/**
 * 69 号 §7：地图/持久域注册表（服务端权威，不读客户端路径）。
 *
 * 每个独立进入并承担进度的空间只对应一个持久域键；新增场景必须在这里声明
 * 持久域、必需数据、可选分页与合法门户，缺登记时由测试失败。
 * 服务端按这里的声明解析地图键和门户，绝不接受客户端自由 JSON 路径。
 */
import {
  PLAY_DOMAIN_KEYS,
  PLAY_MAP_IDS,
  RETIRED_PLAY_MAP_IDS,
  type PlayDomainKey,
  type PlayMapId,
} from '../../../shared/save/playProtocol.ts';
import {
  PLAIN_TOWN_MAP_IDS,
  isPlainTownMapId,
  plainMapPortal,
  type PlainTownMapId,
} from '../../../shared/save/portals.ts';

export const MAP_REGISTRY_VERSION = 1 as const;

export interface PlayPortalDef {
  readonly id: string;
  readonly toMapId: PlayMapId;
  readonly targetPortalId: string;
}

export interface PlayMapRegistration {
  readonly mapId: PlayMapId;
  readonly domainKey: PlayDomainKey;
  /** 该地图的进场必需数据切片（域内字段名，固定白名单）。 */
  readonly requiredData: readonly string[];
  /** 需要独立分页的数据；只有 album 有稳定游标分页。 */
  readonly optionalPages: readonly ('album' | 'learning')[];
  /** 当前角色合法可用的门户（双向由两端各自登记，互相核对）。 */
  readonly portals: readonly PlayPortalDef[];
  /** 合法落脚点标识（由客户端地图注册表同源解释，服务端只校验已知锚点存在）。 */
  readonly arrivals: readonly string[];
  /** 是否为物理地图（可通过门户切图）；album 是手机里的只读域，不参与切图。 */
  readonly traversable: boolean;
}

/**
 * 4 个现有开放可达的 plainMap 地点（bakery / garden / shop / english）
 * 与小镇的成对门户；编号与合法性只取自 shared/save/portals.ts 的同源声明。
 */
function plainTownPortals(): readonly PlayPortalDef[] {
  const portals: PlayPortalDef[] = [];
  for (const mapId of PLAIN_TOWN_MAP_IDS) {
    const id = plainMapPortal('town', mapId);
    const targetPortalId = plainMapPortal(mapId, 'town');
    if (id && targetPortalId) portals.push({ id, toMapId: mapId, targetPortalId });
  }
  return portals;
}

function plainMapPortals(mapId: PlainTownMapId): readonly PlayPortalDef[] {
  const id = plainMapPortal(mapId, 'town');
  const targetPortalId = plainMapPortal('town', mapId);
  if (!id || !targetPortalId) return [];
  return [{ id, toMapId: 'town', targetPortalId }];
}

const HOME: PlayMapRegistration = {
  mapId: 'home',
  domainKey: 'home',
  requiredData: ['rooms'],
  optionalPages: [],
  portals: [{ id: 'home_front_door', toMapId: 'town', targetPortalId: 'town_to_home' }],
  arrivals: ['home_entry', 'home_front_door'],
  traversable: true,
};

const TOWN: PlayMapRegistration = {
  mapId: 'town',
  domainKey: 'town',
  requiredData: [],
  optionalPages: [],
  portals: [
    { id: 'town_to_home', toMapId: 'home', targetPortalId: 'home_front_door' },
    { id: 'town_to_supermarket_entry', toMapId: 'supermarket', targetPortalId: 'market_entry_door' },
    { id: 'town_to_supermarket_exit', toMapId: 'supermarket', targetPortalId: 'market_exit_door' },
    { id: 'town_to_bank', toMapId: 'bank', targetPortalId: 'bank_entry_door' },
    { id: 'town_to_bus_company', toMapId: 'bus_company', targetPortalId: 'bus_company_entry' },
    { id: 'town_to_bus_depot', toMapId: 'bus_company', targetPortalId: 'bus_company_depot_door' },
    { id: 'town_to_hair_salon', toMapId: 'hair_salon', targetPortalId: 'hair_salon_entry' },
    { id: 'town_to_boutique', toMapId: 'boutique', targetPortalId: 'boutique_exit_door' },
    ...plainTownPortals(),
  ],
  arrivals: ['town_center', 'town_to_home'],
  traversable: true,
};

const SUPERMARKET: PlayMapRegistration = {
  mapId: 'supermarket',
  domainKey: 'supermarket',
  requiredData: [],
  optionalPages: [],
  portals: [
    { id: 'market_entry_door', toMapId: 'town', targetPortalId: 'town_to_supermarket_entry' },
    { id: 'market_exit_door', toMapId: 'town', targetPortalId: 'town_to_supermarket_exit' },
  ],
  arrivals: ['market_entrance', 'supermarket_entry'],
  traversable: true,
};

const BANK: PlayMapRegistration = {
  mapId: 'bank',
  domainKey: 'bank',
  requiredData: [],
  optionalPages: [],
  portals: [
    { id: 'bank_entry_door', toMapId: 'town', targetPortalId: 'town_to_bank' },
    { id: 'bank_exit_door', toMapId: 'town', targetPortalId: 'town_to_bank' },
  ],
  arrivals: ['bank_entrance', 'bank_entry'],
  traversable: true,
};

const BUS_COMPANY: PlayMapRegistration = {
  mapId: 'bus_company',
  domainKey: 'bus_company',
  requiredData: [],
  optionalPages: [],
  portals: [
    { id: 'bus_company_entry', toMapId: 'town', targetPortalId: 'town_to_bus_company' },
    { id: 'bus_company_exit_door', toMapId: 'town', targetPortalId: 'town_to_bus_company' },
    { id: 'bus_company_depot_door', toMapId: 'town', targetPortalId: 'town_to_bus_depot' },
  ],
  arrivals: ['bus_company_entry', 'bus_company_depot'],
  traversable: true,
};

const HAIR_SALON: PlayMapRegistration = {
  mapId: 'hair_salon',
  domainKey: 'hair_salon',
  requiredData: [],
  optionalPages: [],
  portals: [
    { id: 'hair_salon_entry', toMapId: 'town', targetPortalId: 'town_to_hair_salon' },
    { id: 'hair_salon_exit', toMapId: 'town', targetPortalId: 'town_to_hair_salon' },
  ],
  arrivals: ['hair_salon_entry'],
  traversable: true,
};

/** 70 号 T1：星光时尚馆升级为沉浸式地图；与小镇成对门户，入口落地 boutique_entry。 */
const BOUTIQUE: PlayMapRegistration = {
  mapId: 'boutique',
  domainKey: 'boutique',
  requiredData: [],
  optionalPages: [],
  portals: [
    { id: 'boutique_exit_door', toMapId: 'town', targetPortalId: 'town_to_boutique' },
  ],
  arrivals: ['boutique_entry'],
  traversable: true,
};

/**
 * 这些开放地点没有独立的沉浸式 MapSpec 门户表（前端经 portalForDeparture 的 plainMap 分支进出），
 * 门户编号与小镇侧成对登记统一由 shared/save/portals.ts 的同源声明派生。
 */
function plainMap(
  mapId: PlainTownMapId,
  domainKey: PlayDomainKey,
  arrivals: readonly string[],
  requiredData: readonly string[] = [],
  optionalPages: readonly ('album' | 'learning')[] = [],
): PlayMapRegistration {
  return {
    mapId,
    domainKey,
    requiredData,
    optionalPages,
    portals: plainMapPortals(mapId),
    arrivals,
    traversable: true,
  };
}

const REGISTRATIONS: readonly PlayMapRegistration[] = [
  HOME,
  TOWN,
  SUPERMARKET,
  BANK,
  BUS_COMPANY,
  HAIR_SALON,
  BOUTIQUE,
  plainMap('bakery', 'bakery', ['bakery_entry'], ['rooms']),
  plainMap('garden', 'garden', ['garden_entry'], ['garden']),
  plainMap('shop', 'shop', ['shop_entry']),
  plainMap('english', 'english', ['english_entry'], ['learning']),
  {
    mapId: 'album',
    domainKey: 'album',
    requiredData: ['items'],
    optionalPages: ['album'],
    portals: [],
    arrivals: [],
    traversable: false,
  },
];

const BY_MAP = new Map<PlayMapId, PlayMapRegistration>(REGISTRATIONS.map((r) => [r.mapId, r]));

export function isPlayMapId(value: unknown): value is PlayMapId {
  return typeof value === 'string' && (PLAY_MAP_IDS as readonly string[]).includes(value);
}

export function isPlayDomainKey(value: unknown): value is PlayDomainKey {
  return typeof value === 'string' && (PLAY_DOMAIN_KEYS as readonly string[]).includes(value);
}

export function mapRegistration(mapId: string): PlayMapRegistration | undefined {
  return isPlayMapId(mapId) ? BY_MAP.get(mapId) : undefined;
}

export function listMapRegistrations(): readonly PlayMapRegistration[] {
  return REGISTRATIONS;
}

/** 查找一条合法门户：从 fromMap 的 portalId 出发必须精确到 toMap。 */
export function findLegalPortal(fromMapId: string, portalId: string): PlayPortalDef | undefined {
  if (typeof portalId !== 'string') return undefined;
  return mapRegistration(fromMapId)?.portals.find((p) => p.id === portalId);
}

/** 成对门户必须双向可解析：目标图登记的 targetPortalId 要存在且指回出发图。 */
export function isPortalPair(fromMapId: string, portalId: string, toMapId: string): boolean {
  if (!isPlayMapId(fromMapId) || !isPlayMapId(toMapId) || fromMapId === toMapId) return false;
  const source = mapRegistration(fromMapId);
  const target = mapRegistration(toMapId);
  if (!source || !target || !source.traversable || !target.traversable) return false;
  const portal = source.portals.find((p) => p.id === portalId);
  if (!portal || portal.toMapId !== toMapId) return false;
  const back = target.portals.find((p) => p.id === portal.targetPortalId);
  return Boolean(back && back.toMapId === fromMapId);
}

/** 地图注册表自检：12 个 SceneId 全覆盖、域键合法且唯一、门户成对且可达、已退役键不登记。 */
export function auditMapRegistry(): string[] {
  const errors: string[] = [];
  if (REGISTRATIONS.length !== PLAY_MAP_IDS.length) {
    errors.push(`地图注册数量不一致：${REGISTRATIONS.length} / ${PLAY_MAP_IDS.length}`);
  }
  for (const retired of RETIRED_PLAY_MAP_IDS) {
    if ((PLAY_MAP_IDS as readonly string[]).includes(retired)) errors.push(`已退役地图不应再出现在 PLAY_MAP_IDS：${retired}`);
    if ((PLAY_DOMAIN_KEYS as readonly string[]).includes(retired)) errors.push(`已退役地图不应再出现在 PLAY_DOMAIN_KEYS：${retired}`);
    if (BY_MAP.has(retired as PlayMapId)) errors.push(`已退役地图不应再登记：${retired}`);
  }
  for (const id of PLAY_MAP_IDS) {
    const reg = BY_MAP.get(id);
    if (!reg) errors.push(`缺少地图注册：${id}`);
    else if (reg.mapId !== id) errors.push(`地图键不一致：${id}`);
    else if (!isPlayDomainKey(reg.domainKey)) errors.push(`地图 ${id} 的持久域不合法`);
  }
  const seenDomains = new Set<string>();
  const seenPortals = new Set<string>();
  for (const reg of REGISTRATIONS) {
    if (!isPlayMapId(reg.mapId)) errors.push(`地图键不合法：${String(reg.mapId)}`);
    if (!isPlayDomainKey(reg.domainKey)) errors.push(`地图 ${reg.mapId} 的持久域不合法`);
    if (seenDomains.has(reg.domainKey)) errors.push(`持久域被重复登记：${reg.domainKey}`);
    seenDomains.add(reg.domainKey);
    if (!Array.isArray(reg.requiredData) || reg.requiredData.some((field) => typeof field !== 'string' || !field)) {
      errors.push(`地图 ${reg.mapId} 的必需数据声明不合法`);
    }
    if (reg.traversable && reg.arrivals.length === 0) errors.push(`地图 ${reg.mapId} 缺少合法落脚点`);
    if (!reg.traversable && reg.portals.length > 0) errors.push(`不可通行地图 ${reg.mapId} 不应登记门户`);
    if (reg.mapId === 'album' && reg.traversable) errors.push('手机相册 album 不能作为可通行物理地图');
    for (const portal of reg.portals) {
      const portalKey = `${reg.mapId}:${portal.id}`;
      if (!portal.id || seenPortals.has(portalKey)) errors.push(`门户编号重复或不合法：${portalKey}`);
      seenPortals.add(portalKey);
      if (!isPlayMapId(portal.toMapId)) errors.push(`门户 ${portalKey} 目标地图不合法`);
      else if (portal.toMapId === reg.mapId) errors.push(`门户 ${portalKey} 指向自身`);
      else if (portal.toMapId === 'album') errors.push(`门户 ${portalKey} 不能指向相册`);
      if (isPlainTownMapId(reg.mapId) || isPlainTownMapId(portal.toMapId)) {
        const expectedId = plainMapPortal(reg.mapId, portal.toMapId);
        const expectedTarget = plainMapPortal(portal.toMapId, reg.mapId);
        if (!expectedId || portal.id !== expectedId) {
          errors.push(`门户 ${portalKey} 不符合同源声明：应为 ${expectedId ?? '小镇与开放地点成对门户'}`);
        }
        if (!expectedTarget || portal.targetPortalId !== expectedTarget) {
          errors.push(`门户 ${portalKey} 回程目标不符合同源声明：应为 ${expectedTarget ?? '小镇与开放地点成对门户'}`);
        }
      }
      const target = mapRegistration(portal.toMapId);
      if (!target) errors.push(`门户 ${portalKey} 目标地图未登记`);
      else if (!target.traversable) errors.push(`门户 ${portalKey} 目标地图不可通行`);
      const back = target?.portals.find((p) => p.id === portal.targetPortalId);
      if (!back) errors.push(`门户不成对：${portalKey} -> ${portal.toMapId}:${portal.targetPortalId}`);
      else if (back.toMapId !== reg.mapId) errors.push(`门户不成对：${portalKey} <-> ${back.id}`);
      else if (!isPortalPair(reg.mapId, portal.id, portal.toMapId)) errors.push(`门户不是合法双向对：${portalKey}`);
    }
  }
  const townReg = BY_MAP.get('town');
  for (const mapId of PLAIN_TOWN_MAP_IDS) {
    const entryId = plainMapPortal('town', mapId);
    const exitId = plainMapPortal(mapId, 'town');
    if (!entryId || !exitId) {
      errors.push(`门户同源声明缺失：town <-> ${mapId}`);
      continue;
    }
    if (townReg) {
      const entry = townReg.portals.find((p) => p.id === entryId);
      if (!entry || entry.toMapId !== mapId || entry.targetPortalId !== exitId) {
        errors.push(`小镇缺少同源入口门户 ${entryId} -> ${mapId}:${exitId}`);
      }
    }
    const reg = BY_MAP.get(mapId);
    if (!reg) continue;
    if (!reg.traversable) errors.push(`开放地点 ${mapId} 必须可通行`);
    const exit = reg.portals.find((p) => p.id === exitId);
    if (!exit || exit.toMapId !== 'town' || exit.targetPortalId !== entryId) {
      errors.push(`开放地点 ${mapId} 缺少同源回程门户 ${exitId} -> town:${entryId}`);
    }
    for (const portal of reg.portals) {
      if (portal.id !== exitId) errors.push(`开放地点 ${mapId} 不应登记额外门户：${portal.id}`);
    }
  }
  return errors;
}
