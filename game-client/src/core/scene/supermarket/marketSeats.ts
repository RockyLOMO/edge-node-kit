import { TOILET } from '../../interaction/toilet';
/**
 * 星光超市全部座椅的单一配置来源（图3：所有凳子复用公共 SeatSessionController，新凳子只需加一行配置）。
 *
 * 坐标约定（与 marketFixtures.ts 的美术逐项对齐，全部是世界坐标）：
 * - spot.x / spot.y = 角色落座后的脚底节点锚点（也是实体注册表 `kind: 'seat'` 锚点的世界坐标）；
 * - spot.surfaceY = 坐垫 / 马桶圈顶面的世界 Y，满足 spot.y = surfaceY + SEAT_HIP_RISE（臀底正好落在座面上）；
 * - instanceId = 实体注册表里那块占地的实例 id（`supermarket:${floor.id}`），seat 锚点挂在同一块实例上。
 */
import type { FacingDir } from '../../types';
import { SEAT_HIP_RISE, type SeatSpec } from '../../interaction/seats';
import type { LocalAnchor, LocalAnchorKind } from '../navigation/entityGeometry';
import { MARKET_STATION_LAYOUT, type MarketStationId } from './marketLayout';
import type { SeatedKind } from '../interaction/seatTypes';

interface MarketSeatSpotDef {
  readonly x: number;
  /** 座面顶面世界 Y */
  readonly surfaceY: number;
  readonly facing: FacingDir;
}

interface MarketSeatGroupDef {
  readonly noun: { readonly en: string; readonly zh: string };
  readonly seatKind: SeatedKind;
  readonly spots: readonly MarketSeatSpotDef[];
  readonly bubble?: { readonly en: string; readonly zh: string; readonly icon?: string };
}

function toiletSeat({ at }: { at: { x: number; y: number } }): MarketSeatGroupDef {
  return { noun: TOILET.noun, seatKind: 'toilet', spots: [
    { x: at.x, surfaceY: at.y + TOILET.seatY - SEAT_HIP_RISE, facing: 'down' },
  ] };
}

const SEAT_GROUP_DEFS: Partial<Record<MarketStationId, MarketSeatGroupDef>> = {
  entrance_bench: {
    noun: { en: 'Waiting Bench', zh: '等候长椅' },
    seatKind: 'chair',
    // 长椅座垫顶面在 at.y - 22 = 474（renderEntranceBenchSVG 坐垫 y=-22..-10）
    spots: [
      { x: 188, surfaceY: 474, facing: 'down' },
      { x: 228, surfaceY: 474, facing: 'down' },
    ],
    bubble: { en: 'Have a seat!', zh: '坐下来歇一会儿！', icon: '☕' },
  },
  dining_table: {
    noun: { en: 'Dining Chair', zh: '餐桌椅' },
    seatKind: 'chair',
    // 两把餐椅坐垫顶面在 at.y - 23 = 309（renderDiningTableSetSVG 椅子局部 x=±45, 坐垫 y=-23）
    spots: [
      { x: 2091, surfaceY: 309, facing: 'down' },
      { x: 2181, surfaceY: 309, facing: 'down' },
    ],
    bubble: { en: 'Cozy table seat!', zh: '坐在餐桌旁休息一下！', icon: '🍽️' },
  },
  warehouse_break_nook: {
    noun: { en: 'Staff Bench', zh: '员工休息座' },
    seatKind: 'chair',
    // 休息长椅座垫顶面在 at.y - 22 = 80，长椅主体中心 x = at.x - 13
    spots: [
      { x: 1315, surfaceY: 80, facing: 'down' },
    ],
    bubble: { en: 'Break time!', zh: '员工休息时间！', icon: '☕' },
  },
  restroom_toilet_m1: toiletSeat(MARKET_STATION_LAYOUT.restroom_toilet_m1),
  restroom_toilet_m2: toiletSeat(MARKET_STATION_LAYOUT.restroom_toilet_m2),
  restroom_toilet_w1: toiletSeat(MARKET_STATION_LAYOUT.restroom_toilet_w1),
  restroom_toilet_w2: toiletSeat(MARKET_STATION_LAYOUT.restroom_toilet_w2),
};

export interface MarketSeatSpot {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly surfaceY: number;
  readonly facing: FacingDir;
}

export interface MarketSeatSpec extends SeatSpec {
  readonly stationId: MarketStationId;
  readonly spots: readonly MarketSeatSpot[];
}

function buildMarketSeatSpecs(): readonly MarketSeatSpec[] {
  const list: MarketSeatSpec[] = [];
  for (const [stationId, group] of Object.entries(SEAT_GROUP_DEFS) as Array<[MarketStationId, MarketSeatGroupDef]>) {
    const layout = MARKET_STATION_LAYOUT[stationId];
    const floorId = 'floor' in layout ? layout.floor.id : stationId;
    const instanceId = `supermarket:${floorId}`;
    const spots: MarketSeatSpot[] = group.spots.map((s, i) => ({
      id: `seat_${i + 1}`,
      x: s.x,
      y: s.surfaceY + SEAT_HIP_RISE,
      surfaceY: s.surfaceY,
      facing: s.facing,
    }));
    list.push({
      id: `market-seat:${stationId}`,
      stationId,
      instanceId,
      owner: { sceneId: 'supermarket', kind: 'station', id: `supermarket:${stationId}` },
      noun: group.noun,
      seatKind: group.seatKind,
      surfaceY: group.spots[0]?.surfaceY,
      // 餐桌椅坐姿画在餐桌主体（sortY = at.y）之后靠桌边围坐：dining 取 at.y - 2 让桌沿自然遮挡下身，其余保持 at.y + 4
      visualSortY: stationId === 'dining_table' ? layout.at.y - 2 : layout.at.y + 4,
      spots,
      ...(group.bubble ? { bubble: group.bubble } : {}),
    });
  }
  return list;
}

export const MARKET_SEAT_SPECS: readonly MarketSeatSpec[] = buildMarketSeatSpecs();

const SPEC_BY_STATION = new Map<string, MarketSeatSpec>(MARKET_SEAT_SPECS.map(s => [s.stationId, s]));

export function marketSeatSpecForStation(stationId: string): MarketSeatSpec | null {
  return SPEC_BY_STATION.get(stationId) ?? null;
}

/**
 * 坐姿状态下点击站点的菜单策略：
 * - 点「当前正坐着的那一个」马桶 / 餐桌椅 → 原地打开菜单（冲水 flush、起身 stand / dining_stand 只有坐姿下才有）；
 * - 点别的座位或设施 → 返回 null，走正常寻路，由 sim.walkPlayerTo 的 externalWalkStandUp 先起身再前往。
 * 场景侧已按 role / restroomHalfAllowed 做权限校验，这里只做「是否原地菜单」的纯判定。
 */
export function seatedStationMenuKind(
  stationId: string,
  seatedStationId: string | null,
): 'toilet' | 'dining' | null {
  if (!seatedStationId || stationId !== seatedStationId) return null;
  if (marketSeatSpecForStation(stationId)?.seatKind === 'toilet') return 'toilet';
  if (stationId === 'dining_table') return 'dining';
  return null;
}

/**
 * 空手（未坐、包内无即食商品）点餐桌的策略：
 * - 'sit-directly'：直接走公共 SeatSessionController 坐下，单次寻路到座位脱离点；
 *   避免「菜单只剩 dining_sit 一个动作 → 单动作直通 → 在 marketInteraction.perform 内再嵌套发起同生命周期寻路」
 *   把刚发起的坐下寻路取消（66 号实拍复现：空手点餐桌人到桌边却干站着）。
 * - 'open-menu'：包内有即食商品时走到餐桌开菜单，此时 eat_* + dining_sit 至少两个动作，正常弹面板供选择。
 */
export function diningTableTapMode(hasEdibleFood: boolean): 'sit-directly' | 'open-menu' {
  return hasEdibleFood ? 'open-menu' : 'sit-directly';
}

/** 餐桌座位动作 id：未坐只给坐下、已坐只给起身。 */
export function diningSeatMenuActionIds(isSeated: boolean): string[] {
  return isSeated ? ['dining_stand'] : ['dining_sit'];
}

/** 实体几何定义上的本地 seat 锚点（point 相对实例原点 origin） */
export function marketSeatLocalAnchors(
  stationId: string,
  instanceId: string,
  origin: { readonly x: number; readonly y: number },
): LocalAnchor[] {
  const spec = marketSeatSpecForStation(stationId);
  if (!spec || spec.instanceId !== instanceId) return [];
  return spec.spots.map(spot => ({
    id: spot.id,
    kind: 'seat' as LocalAnchorKind,
    point: { x: Math.round((spot.x - origin.x) * 100) / 100, y: Math.round((spot.y - origin.y) * 100) / 100 },
    facing: spot.facing,
  }));
}
