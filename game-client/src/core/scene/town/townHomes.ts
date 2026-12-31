/**
 * 居民住宅单元表（43 号 §4.3 / §11.4）：25 户、12 扇外门。
 *
 * - 唯一的原始数据在 townLayout.ts 的 TOWN_BUILDINGS（建筑、外门、各户外观）；这里只把它整理成按住户查的表，
 *   不另存一份坐标：门的站位永远 = 该门的 spec.x、墙基 + 26；
 * - unitId = home_<npcId>，是「在家」的逻辑室内位置，不是地图 ID。homeMapId 只是预留字段，没有登记任何可进入地图；
 * - 信箱 / 窗灯都是每户一个逻辑 ID；公寓 14 户共用一扇门和一组14 格信箱，各户有自己的单元窗；
 * - 双户同楼只是相邻的两户，不暗示家庭关系；住户关系保持原名录。
 * 这里是纯数据 + 查表，不做寻路。
 */
import { TOWN_BUILDINGS, buildingBaseY, type HomeUnitDef, type TownBuildingDef } from './townLayout';

export interface HomeUnit {
  readonly npcId: string;
  readonly buildingId: string;
  /** home_<npcId>：逻辑室内位置，不是可进入的地图 */
  readonly unitId: string;
  /** 公寓单元号（101–503）；独栋 / 双户没有 */
  readonly unitNo?: string;
  /** 该户进出的外门，同时也是小镇上门前站位锚点的 ID（res_<npcId>_door，公寓为 res_apartment_door） */
  readonly doorAnchorId: string;
  readonly doorLabelEn: string;
  readonly doorLabelZh: string;
  /** 逻辑信箱（每户一个）；公寓 14 户指向同一组14 格信箱实体 */
  readonly mailboxId: string;
  /** 该户窗灯的逻辑分组：灯亮不等于有人在家 */
  readonly windowGroupId: string;
  /** 预留：住宅室内地图 ID。本轮不注册，恒为 undefined */
  readonly homeMapId?: string;
}

export interface HomeDoor {
  readonly id: string;
  readonly buildingId: string;
  /** 门前站位（与成对门户的 approach 同一规则：门中心、墙基 + 26） */
  readonly x: number;
  readonly y: number;
  /** 共用这扇门的住户单元（独栋 / 双户 1 户，公寓 14 户） */
  readonly unitIds: readonly string[];
  readonly labelEn: string;
  readonly labelZh: string;
}

/** 住宅建筑（TOWN_BUILDINGS 里带 homes 的那 10 栋），保持 townLayout 的顺序 */
export function residenceBuildings(): readonly TownBuildingDef[] {
  return TOWN_BUILDINGS.filter((b) => b.homes && b.homes.length > 0);
}

function unitOf(b: TownBuildingDef, home: HomeUnitDef): HomeUnit {
  // 公寓：14 户共用一扇门；独栋 / 双户：每户自己的门
  const shared = (b.homes?.length ?? 0) > b.doors.length;
  return {
    npcId: home.npcId,
    buildingId: b.id,
    unitId: home.unitId,
    ...(home.unitNo ? { unitNo: home.unitNo } : {}),
    doorAnchorId: home.doorId,
    doorLabelEn: shared ? 'Apartment Entrance' : `${home.residentEn}'s Home`,
    doorLabelZh: shared ? '公寓入口' : `${home.residentZh}的家`,
    mailboxId: shared ? `mailbox_${b.id}` : `mailbox_${home.npcId}`,
    windowGroupId: `win_${home.npcId}`,
  };
}

/** 25 户：按建筑在 townLayout 里的顺序，再按各户在该建筑里的顺序 */
export const HOME_UNITS: readonly HomeUnit[] = residenceBuildings().flatMap((b) => (b.homes ?? []).map((h) => unitOf(b, h)));

// 单元顺序来自住宅注册，出门错峰、等候位和入住名册使用同一个顺序。
export const SHARED_DOOR_UNITS = HOME_UNITS.filter(u => !!u.unitNo);
/** 一扇门仅有三个真实等候点，与住户数无关。 */
export const SHARED_DOOR_WAIT_DX = [-50, 50, -150] as const;
export function sharedDoorWaitId(doorId: string, index: number): string {
  return `${doorId}_wait_${(index % SHARED_DOOR_WAIT_DX.length) + 1}`;
}
export function doorUnitIndex(unit: HomeUnit): number {
  return SHARED_DOOR_UNITS.filter(u => u.doorAnchorId === unit.doorAnchorId).indexOf(unit);
}

/** 12 扇实体外门：每扇门的站位与共用它的住户 */
export const HOME_DOORS: readonly HomeDoor[] = residenceBuildings().flatMap((b) => {
  const base = buildingBaseY(b);
  return b.doors.map((d) => {
    const units = HOME_UNITS.filter((u) => u.doorAnchorId === d.id);
    return {
      id: d.id,
      buildingId: b.id,
      x: d.spec.x,
      y: base + 26,
      unitIds: units.map((u) => u.unitId),
      labelEn: units.length === 1 ? units[0].doorLabelEn : 'Apartment Entrance',
      labelZh: units.length === 1 ? units[0].doorLabelZh : '公寓入口',
    };
  });
});

/** 某位居民的住宅单元；不是实名居民或还没有住宅时返回 undefined */
export function homeUnitOf(npcId: string): HomeUnit | undefined {
  return HOME_UNITS.find((u) => u.npcId === npcId);
}

/** 某位居民进出的外门锚点 ID（res_<npcId>_door，公寓 14 户都是 res_apartment_door） */
export function homeDoorAnchorIdOf(npcId: string): string | undefined {
  return homeUnitOf(npcId)?.doorAnchorId;
}

/** 某栋住宅里的全部住户单元 */
export function homeUnitsOfBuilding(buildingId: string): readonly HomeUnit[] {
  return HOME_UNITS.filter((u) => u.buildingId === buildingId);
}
