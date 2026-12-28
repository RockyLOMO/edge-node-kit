/**
 * 43 号 A3：连续小镇扩建的数据审计（§4 / §6 / §11.4 / §14.1 / §14.2）。
 * 纯规则测试（无 DOM / 浏览器）：世界尺寸、26 栋建筑、12 扇住宅门 / 25 户、路口臂与道路几何一致、
 * 新增过街、住宅门在人行路网上可达、种子落位、公交预留、分区邻接、门净空通道与回车区的车辆包络。
 * 任一项不满足直接失败；这里只核对数据与纯规则，画面与真机另做浏览器验收。
 */
import { describe, expect, it } from 'vitest';
import { findPathDetailed, isPixelPassable } from '../../../src/core/home/roomNav';
import { compileResidentTimelines, graphOf, worldRoutePlanner } from '../../../src/core/scene/actor/npcRuntime';
import { RESIDENT_SCHEDULES } from '../../../src/core/scene/actor/npcSchedules';
import { distanceToPolyline } from '../../../src/core/scene/navigation/roadGeometry';
import { HOME_DOORS, HOME_UNITS, homeUnitOf } from '../../../src/core/scene/town/townHomes';
import {
  EAST_RING,
  FORECOURT_CLEAR_WIDTH,
  MAIN_ROAD_OUTER,
  ROAD_CROSS_SECTION,
  SOUTH_TURN,
  TOWN_BUILDINGS,
  TOWN_BUS_STOPS,
  TOWN_CROSSWALKS,
  TOWN_JUNCTIONS,
  TOWN_NAV_CELL,
  TOWN_RESERVED_LOTS,
  TOWN_ROADS,
  TOWN_WORLD_H,
  TOWN_WORLD_W,
  TOWN_ZONES,
  buildTownNavGrid,
  buildingBaseY,
  townBuildingById,
  townProps,
} from '../../../src/core/scene/town/townSceneDef';
import { buildTownRoadNetwork, cumulativeLengths, pointAt } from '../../../src/core/scene/town/townRoadNetwork';
import { townAnchors, townPropNavRect, type TownPropDef } from '../../../src/core/scene/town/townProps';
import { anchorPoint } from '../../../src/core/scene/navigation/worldAnchors';
import { townFacadeArt } from '../../../src/renderers/town/townFacades';
import { TOWN_CAMERA_VIEW_H } from '../../../src/core/scene/town/townLayout';
import { renderTownPropInner, townPropBounds, townLightLayerMarkup, townWindowLights } from '../../../src/renderers/town/townProps';
import { resolveZoneNeighbors } from '../../../src/ui/interaction/sceneCamera';

/** 未来车辆的几何校验包络（只用于净空测试，不渲染车辆、不生成车辆实体） */
const VEHICLE_ENVELOPE = { width: 58, length: 140 } as const;
/** 住宅立面门前不得侵入的景物种类（43 号 §4.5 / §11.4） */
const BLOCKING_KINDS: ReadonlyArray<TownPropDef['kind']> = [
  'town.mailbox', 'town.mailbox_bank', 'town.planter', 'town.shrub', 'town.tree.blossom', 'town.tree.shade',
  'town.flowerbed.round', 'town.flowerbed.long', 'town.bench', 'town.bus_stop',
];
const NEW_CROSSWALKS = ['cw_east_n', 'cw_east_middle', 'cw_east_south', 'cw_res_s1', 'cw_res_s2', 'cw_east_w1', 'cw_east_w2', 'cw_east_w3', 'cw_east_e1', 'cw_south_link', 'cw_middle_east'];

const grid = buildTownNavGrid();
const network = buildTownRoadNetwork();
const pedMask = grid.masks!.pedestrian;
const props = townProps();
const residences = TOWN_BUILDINGS.filter((b) => b.homes?.length);
const ARM_VEC = { n: [0, -1], e: [1, 0], s: [0, 1], w: [-1, 0] } as const;

/** 路口某一方向上有没有真的伸出一条路：路口中心与它外侧 60 单位处都落在同一条道路中心线上 */
function armsFromGeometry(j: { x: number; y: number }): string[] {
  const out: string[] = [];
  const center = { x: j.x, y: j.y };
  for (const dir of ['n', 'e', 's', 'w'] as const) {
    const [dx, dy] = ARM_VEC[dir];
    const probe = { x: j.x + dx * 60, y: j.y + dy * 60 };
    if (network.chains.some((c) => distanceToPolyline(center, c.samples, c.closed) <= 2 && distanceToPolyline(probe, c.samples, c.closed) <= 2)) out.push(dir);
  }
  return out;
}

function rectsOverlap(a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

/** 矩形周界上的采样点（每隔 step 单位），用来核对一块地离道路有多远 */
function perimeterPoints(r: { x: number; y: number; w: number; h: number }, step = 40): Array<{ x: number; y: number }> {
  const out: Array<{ x: number; y: number }> = [];
  for (let x = r.x; x <= r.x + r.w; x += step) out.push({ x, y: r.y }, { x, y: r.y + r.h });
  for (let y = r.y; y <= r.y + r.h; y += step) out.push({ x: r.x, y }, { x: r.x + r.w, y });
  return [...out, { x: r.x + r.w, y: r.y + r.h }];
}

/** 这一点到最近一条道路「人行道外缘」的距离 */
function distanceToRoadOuterEdge(pt: { x: number; y: number }): number {
  let best = Infinity;
  for (const c of network.chains) best = Math.min(best, distanceToPolyline(pt, c.samples, c.closed) - c.outer);
  return best;
}

/** 58×140 的车辆包络：以车身中心 (cx, cy)、朝向 (tx, ty) 给出六个代表点（四角 + 两条长边中点） */
function envelopePoints(cx: number, cy: number, tx: number, ty: number): Array<{ x: number; y: number }> {
  const nx = -ty;
  const ny = tx;
  const halfL = VEHICLE_ENVELOPE.length / 2;
  const halfW = VEHICLE_ENVELOPE.width / 2;
  return [
    [halfL, halfW], [halfL, -halfW], [-halfL, halfW], [-halfL, -halfW], [0, halfW], [0, -halfW],
  ].map(([along, across]) => ({ x: cx + tx * along + nx * across, y: cy + ty * along + ny * across }));
}

describe('43 号 A3：世界、建筑与住宅单元', () => {
  it('世界扩到 6600×5000，原点不动；导航格 330×250；原四区仍在 [0,4200]×[0,3500]', () => {
    expect(TOWN_WORLD_W).toBe(6600);
    expect(TOWN_WORLD_H).toBe(5000);
    expect(grid.cols).toBe(6600 / TOWN_NAV_CELL);
    expect(grid.rows).toBe(5000 / TOWN_NAV_CELL);
    expect(network.surfaces.cols).toBe(1650);
    expect(network.surfaces.rows).toBe(1250);
    for (const id of ['home_lane', 'market_square', 'garden_park', 'civic_plaza']) {
      const z = TOWN_ZONES.find((it) => it.id === id)!;
      expect(z.minX, id).toBe(id === 'home_lane' || id === 'garden_park' ? 0 : 1900);
      expect(z.minY ?? 0, id).toBe(id === 'home_lane' || id === 'market_square' ? 0 : 1430);
      expect(z.maxX, id).toBe(id === 'home_lane' || id === 'garden_park' ? 1900 : 4200);
      expect(z.maxY, id).toBe(id === 'home_lane' || id === 'market_square' ? 1430 : 3500);
    }
  });

  it('26 栋建筑 = 原 15 栋 + 10 栋住宅 + 48 号公交公司；住宅没有室内地图，也不是预告建筑', () => {
    // 25 → 26：48 号 §3.1 在南住宅街北侧新增公交公司（原 25 栋一栋不删不缩）
    expect(TOWN_BUILDINGS).toHaveLength(26);
    expect(townBuildingById('bus_company')?.theme).toBe('transit');
    expect(residences.map((b) => b.id)).toEqual([
      'res_claire', 'res_princess', 'res_duplex_n', 'res_leo', 'res_ethan', 'res_lin', 'res_apartment', 'res_lily', 'res_brown', 'res_duplex_s',
    ]);
    for (const b of residences) {
      expect(b.comingSoon, `${b.id} 不是预告建筑`).toBeFalsy();
      expect(b.shop, `${b.id} 不是门店`).toBeUndefined();
      expect(b.exitDoor, `${b.id} 没有出口门`).toBeUndefined();
      expect(b.doors.every((d) => d.kind === 'residence'), `${b.id} 的门都是住宅门`).toBe(true);
      expect(b.theme === 'house' || b.theme === 'duplex' || b.theme === 'apartment', `${b.id} 住宅主题`).toBe(true);
      expect(townFacadeArt(b).light, `${b.id} 窗灯分组`).toBe('residential');
    }
    // §4.3 的坐标与体量逐栋核对（x、墙基、宽、高、墙高、进深）
    const expectRect = (id: string, x: number, baseY: number, w: number, h: number, wall: number, depth: number): void => {
      const b = townBuildingById(id)!;
      expect([b.x, buildingBaseY(b), b.width, b.height, b.wallHeight, b.depth], id).toEqual([x, baseY, w, h, wall, depth]);
    };
    expectRect('res_claire', 4800, 405, 320, 272, 190, 34);
    expectRect('res_princess', 5210, 405, 320, 272, 190, 34);
    expectRect('res_duplex_n', 5620, 405, 480, 282, 198, 40);
    expectRect('res_leo', 4800, 1215, 320, 272, 190, 34);
    expectRect('res_ethan', 5210, 1215, 320, 272, 190, 34);
    expectRect('res_lin', 5620, 1215, 340, 272, 190, 36);
    expectRect('res_apartment', 5250, 2353, 620, 360, 278, 56);
    expectRect('res_lily', 520, 3935, 320, 272, 190, 34);
    expectRect('res_brown', 1000, 3935, 320, 272, 190, 34);
    expectRect('res_duplex_s', 2300, 3935, 480, 282, 198, 40);
  });

  it('25 户、12 扇外门：每扇门的锚点都能解析，unitId = home_<npcId>，公寓十四户共用一扇门并带单元号', () => {
    expect(HOME_UNITS).toHaveLength(25);
    expect(HOME_DOORS).toHaveLength(12);
    expect(new Set(HOME_UNITS.map((u) => u.unitId)).size).toBe(25);
    expect(new Set(HOME_UNITS.map((u) => u.npcId)).size).toBe(25);
    for (const u of HOME_UNITS) {
      expect(u.unitId, u.npcId).toBe(`home_${u.npcId}`);
      expect(u.homeMapId, `${u.npcId} 住宅室内地图未注册`).toBeUndefined();
      const door = HOME_DOORS.find((d) => d.id === u.doorAnchorId);
      expect(door, `${u.npcId} 的门 ${u.doorAnchorId}`).toBeDefined();
      expect(door!.unitIds, `${u.npcId} 列在这扇门下`).toContain(u.unitId);
      const anchor = anchorPoint('town', u.doorAnchorId);
      expect(anchor, `${u.npcId} 门前锚点可解析`).not.toBeNull();
      expect([anchor!.x, anchor!.y]).toEqual([door!.x, door!.y]);
      // 门前站位 = 门中心、墙基 + 26
      const b = townBuildingById(u.buildingId)!;
      expect(door!.x).toBe(b.doors.find((d) => d.id === u.doorAnchorId)!.spec.x);
      expect(door!.y).toBe(buildingBaseY(b) + 26);
      expect(u.windowGroupId).toBe(`win_${u.npcId}`);
    }
    // 每扇住宅门恰好一个门前站位锚点
    const doorAnchors = townAnchors().filter((a) => a.kind === 'door');
    for (const d of HOME_DOORS) expect(doorAnchors.filter((a) => a.id === d.id)).toHaveLength(1);
    // 公寓：十四户单元号为 101–503
    const apartment = HOME_UNITS.filter((u) => u.buildingId === 'res_apartment');
    expect(apartment.map((u) => u.unitNo)).toEqual(['101', '102', '103', '201', '202', '203', '301', '302', '401', '402', '403', '501', '502', '503']);
    expect(apartment.map((u) => u.npcId)).toEqual(['owen', 'grace', 'david', 'sam', 'mia', 'lucas', 'iris', 'zoe', 'june', 'kai', 'rue', 'finn', 'tess', 'hugo']);
    expect(apartment.every((u) => u.doorAnchorId === 'res_apartment_door')).toBe(true);
    expect(apartment.every((u) => u.mailboxId === 'mailbox_res_apartment')).toBe(true);
    // 独栋与双户：每户自己的门与信箱；双户同楼不共用门
    for (const u of HOME_UNITS.filter((it) => it.buildingId !== 'res_apartment')) {
      expect(u.doorAnchorId).toBe(`res_${u.npcId}_door`);
      expect(u.mailboxId).toBe(`mailbox_${u.npcId}`);
      expect(u.unitNo, `${u.npcId} 没有公寓单元号`).toBeUndefined();
    }
    expect(homeUnitOf('anna')?.doorAnchorId).not.toBe(homeUnitOf('chloe')?.doorAnchorId);
    expect(homeUnitOf('timmy')?.doorAnchorId).not.toBe(homeUnitOf('nora')?.doorAnchorId);
    // 25 位实名居民每人都有一户
    for (const s of RESIDENT_SCHEDULES) expect(homeUnitOf(s.npcId), s.npcId).toBeDefined();
  });

  it('每扇住宅门有一条门前步道：步道宽 64（也就是净空通道），从墙基连续铺到门前街道的人行道中心', () => {
    for (const d of HOME_DOORS) {
      const b = townBuildingById(d.buildingId)!;
      const spec = b.doors.find((it) => it.id === d.id)!.spec;
      const fc = network.forecourts.filter((f) => f.doorId === d.id);
      expect(fc, d.id).toHaveLength(1);
      // §4.4 res_forecourts：住宅步道宽 64；原有 15 栋沿用门宽 + 60（超市 / 银行更宽）
      expect(fc[0].width, d.id).toBe(FORECOURT_CLEAR_WIDTH);
      expect(spec.x - FORECOURT_CLEAR_WIDTH / 2, d.id).toBe(fc[0].x);
      expect(fc[0].x + fc[0].width / 2, d.id).toBe(spec.x);
      expect(fc[0].y, d.id).toBe(buildingBaseY(b));
      for (const old of TOWN_BUILDINGS.filter((it) => !it.homes?.length)) {
        for (const door of old.doors) {
          const of = network.forecourts.find((f) => f.doorId === door.id)!;
          expect(of.width, door.id).toBe(Math.max(FORECOURT_CLEAR_WIDTH, door.spec.width + 60));
        }
      }
      const bottom = fc[0].y + fc[0].height;
      expect(network.isPedestrianSurface(spec.x, bottom - 1), `${d.id} 步道尽头在铺装上`).toBe(true);
      expect(network.isOnVehicle(spec.x, bottom - 1), `${d.id} 步道不伸进车道`).toBe(false);
      // 步道中线上每一点 NPC 都能站（门 → 街道连续连通）
      for (let y = buildingBaseY(b) + 26; y < bottom; y += 10) {
        expect(isPixelPassable(grid, spec.x, y, pedMask), `${d.id} 净空通道 (${spec.x}, ${y})`).toBe(true);
      }
    }
    // 四排住宅的步道尽头（§11.4：目标 y = 道路中心线 − 117）
    const bottomOf = (buildingId: string): number[] => network.forecourts.filter((f) => f.buildingId === buildingId).map((f) => f.y + f.height);
    expect(bottomOf('res_claire')).toEqual([503]);
    expect(bottomOf('res_duplex_n')).toEqual([503, 503]);
    expect(bottomOf('res_leo')).toEqual([1313]);
    expect(bottomOf('res_apartment')).toEqual([2453]);
    expect(bottomOf('res_lily')).toEqual([4033]);
    expect(bottomOf('res_duplex_s')).toEqual([4033, 4033]);
    // 双户两扇门的步道互不重叠
    for (const id of ['res_duplex_n', 'res_duplex_s']) {
      const [a, b] = network.forecourts.filter((f) => f.buildingId === id);
      const box = (f: { x: number; y: number; width: number; height: number }): { x: number; y: number; w: number; h: number } => ({ x: f.x, y: f.y, w: f.width, h: f.height });
      expect(rectsOverlap(box(a), box(b)), `${id} 两条步道重叠`).toBe(false);
    }
  });
});

describe('43 号 A3：路网、路口、过街与回车区', () => {
  it('12 条道路：原 7 条坐标不动，新增东环路 / 公寓前街 / 南连接路 / 南住宅街 / 回车区；中街东延到 6300', () => {
    expect(network.chains.map((c) => c.id)).toEqual(['outer', 'center_n', 'center_s', 'south', 'middle_w', 'middle_e', 'ring', 'east_outer', 'east_south', 'south_link', 'south_residential', 'south_turn']);
    // 原有道路的中心线坐标一个没动（§4.4：只延长中街东段）
    const road = (id: string) => TOWN_ROADS.find((r) => r.id === id)!;
    expect(road('outer').points).toEqual([{ x: 300, y: 620 }, { x: 3900, y: 620 }, { x: 3900, y: 3250 }, { x: 300, y: 3250 }]);
    expect(road('outer').closed).toBe(true);
    expect(road('center_n').points).toEqual([{ x: 1900, y: 0 }, { x: 1900, y: 1010 }]);
    expect(road('center_s').points).toEqual([{ x: 1900, y: 1850 }, { x: 1900, y: 3250 }]);
    expect(road('south').points).toEqual([{ x: 300, y: 2570 }, { x: 3900, y: 2570 }]);
    expect(road('middle_w').points).toEqual([{ x: 0, y: 1430 }, { x: 1480, y: 1430 }]);
    expect(road('middle_e').points).toEqual([{ x: 2320, y: 1430 }, { x: 6300, y: 1430 }]);
    expect(road('east_south').points).toEqual([{ x: 4600, y: 2570 }, { x: 6300, y: 2570 }]);
    expect(road('south_link').points).toEqual([{ x: 1900, y: 3250 }, { x: 1900, y: 4150 }]);
    expect(road('south_residential').points).toEqual([{ x: 400, y: 4150 }, { x: 4600, y: 4150 }]);
    expect(road('east_outer').closed).toBe(true);
    expect(road('south_turn').terminal).toEqual({ radius: 160 });
    // x∈[3900,4600] 是绿化带：原北街止于 3900，东环路北街从 4600 起（弯道圆角另算），中间没有连接路
    expect(network.isOnVehicle(4250, 620)).toBe(false);
    expect(network.isOnVehicle(4250, 2570)).toBe(false);
    expect(network.isOnVehicle(4250, 1430)).toBe(true);
  });

  it('每个路口的臂都与道路几何一致（按中心线反推）；原 j_south_west / j_south_east 是三臂，j_bottom_center 与 j_middle_east 是十字', () => {
    for (const j of TOWN_JUNCTIONS) {
      expect(armsFromGeometry(j).sort(), `${j.id} 的臂`).toEqual([...j.arms].sort());
    }
    const junction = (id: string) => TOWN_JUNCTIONS.find((j) => j.id === id)!;
    expect(junction('j_south_west').arms).toEqual(['n', 'e', 's']);
    expect(junction('j_south_east').arms).toEqual(['n', 's', 'w']);
    expect(junction('j_bottom_center').type).toBe('cross');
    expect(junction('j_bottom_center').arms).toEqual(['n', 'e', 's', 'w']);
    expect(junction('j_middle_east').type).toBe('cross');
    expect(junction('j_middle_east').arms).toEqual(['n', 's', 'w', 'e']);
    expect(junction('j_east_mid_w').arms).toEqual(['n', 'e', 's', 'w']);
    expect(junction('j_east_mid_e').arms).toEqual(['n', 's', 'w']);
    expect(junction('j_east_south_w').arms).toEqual(['n', 'e', 's']);
    expect(junction('j_east_south_e').arms).toEqual(['n', 's', 'w']);
    expect(junction('j_res_center').arms).toEqual(['n', 'e', 'w']);
    expect(junction('j_res_east').arms).toEqual(['n', 's', 'w']);
    for (const j of TOWN_JUNCTIONS) {
      if (j.type === 't') expect(j.arms, j.id).toHaveLength(3);
      if (j.type === 'cross') expect(j.arms, j.id).toHaveLength(4);
    }
  });

  it('11 条新过街齐全，都落在车行面上、两端接人行铺装，且两端整格可站', () => {
    expect(TOWN_CROSSWALKS).toHaveLength(24);
    for (const id of NEW_CROSSWALKS) {
      const c = TOWN_CROSSWALKS.find((it) => it.id === id);
      expect(c, id).toBeDefined();
      const [dx, dy] = c!.walk === 'ns' ? [0, 1] : [1, 0];
      expect(network.isOnVehicle(c!.x, c!.y), `${id} 中点在车道上`).toBe(true);
      for (const side of [1, -1]) {
        // 斑马线两端各 108 单位处：人行铺装，而且整格都能站（与人行策略掩码同一判定）
        const ex = c!.x + dx * 108 * side;
        const ey = c!.y + dy * 108 * side;
        expect(network.isOnWalk(ex, ey), `${id} 端点在人行道`).toBe(true);
        const cx = Math.floor(ex / TOWN_NAV_CELL) * TOWN_NAV_CELL + TOWN_NAV_CELL / 2;
        const cy = Math.floor(ey / TOWN_NAV_CELL) * TOWN_NAV_CELL + TOWN_NAV_CELL / 2;
        expect(network.isPedCell(cx, cy), `${id} 端点整格可站`).toBe(true);
      }
    }
  });

  it('58×140 车辆包络在全部直路的内外车道全程不压路缘（新增道路两端各留 150 单位）', () => {
    let checked = 0;
    for (const chain of network.chains) {
      if (chain.closed || chain.terminal) continue;
      const cum = cumulativeLengths(chain.samples, chain.closed);
      const total = cum[cum.length - 1];
      for (let s = 150; s <= total - 150; s += 8) {
        const p = pointAt(chain.samples, cum, chain.closed, s);
        const q = pointAt(chain.samples, cum, chain.closed, s + 4);
        const len = Math.hypot(q.x - p.x, q.y - p.y);
        if (len < 1e-6) continue;
        const tx = (q.x - p.x) / len;
        const ty = (q.y - p.y) / len;
        const laneOffset = chain.vehicleHalf / 2;
        for (const side of [1, -1]) {
          const cx = p.x - ty * laneOffset * side;
          const cy = p.y + tx * laneOffset * side;
          for (const pt of envelopePoints(cx, cy, tx, ty)) {
            expect(network.isOnVehicle(pt.x, pt.y), `${chain.id} 包络 (${Math.round(pt.x)}, ${Math.round(pt.y)})`).toBe(true);
            checked += 1;
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(5000);
  });

  it('回车区 south_turn：车行圆面半径 160，路缘环与人行环由同一横断面派生，外缘 237 不碰 res_lily', () => {
    const turn = network.chains.find((c) => c.id === 'south_turn')!;
    expect(turn.terminal).toEqual({ x: SOUTH_TURN.x, y: SOUTH_TURN.y, radius: 160 });
    expect(turn.closed).toBe(true);
    const { x, y, radius } = turn.terminal!;
    const section = ROAD_CROSS_SECTION.main;
    const outer = radius + section.curb + section.sidewalk + section.verge;
    expect(outer).toBe(237);
    // 圆面西半边（没有街道接出来的一侧）：圆心与车行面边缘在车道上；路缘环不是人行铺装；人行环是铺装；设施带之外回到草地
    expect(network.isOnVehicle(x, y)).toBe(true);
    expect(network.isOnVehicle(x - (radius - 1), y)).toBe(true);
    expect(network.isOnVehicle(x - (radius + section.curb + 2), y)).toBe(false);
    expect(network.isOnWalk(x - (radius + section.curb + section.sidewalk / 2), y)).toBe(true);
    expect(network.isOnWalk(x - (outer + 2), y)).toBe(false);
    // 南住宅街从圆面中心接出：街道自己的车行面与人行道照常存在
    expect(network.isOnVehicle(x + 400, y)).toBe(true);
    expect(network.isOnWalk(x + 400, y - section.vehicleHalf - section.curb - section.sidewalk / 2)).toBe(true);
    // §14.1：R=160 时外缘到 res_lily 左下角 (520,3935) 还有余量（246 > 237），所以半径不动、res_lily 不挪
    const lily = townBuildingById('res_lily')!;
    expect(Math.hypot(lily.x - x, buildingBaseY(lily) - y)).toBeGreaterThan(outer);
    // 58×140 包络在圆面里双向掉头（车身中心沿半径 43–100 的圆转一整圈）不出车行面
    for (const rho of [43, 60, 80, 100]) {
      for (let deg = 0; deg < 360; deg += 10) {
        const a = (deg * Math.PI) / 180;
        const cx = x + Math.cos(a) * rho;
        const cy = y + Math.sin(a) * rho;
        for (const sense of [1, -1]) {
          for (const pt of envelopePoints(cx, cy, -Math.sin(a) * sense, Math.cos(a) * sense)) {
            expect(network.isOnVehicle(pt.x, pt.y), `回车区包络 ρ=${rho} (${Math.round(pt.x)}, ${Math.round(pt.y)})`).toBe(true);
          }
        }
      }
    }
  });
});

describe('43 号 A3：住宅门可达、种子落位与门净空', () => {
  const targets = ['t_mayor', 'door_bank', 'door_supermarket', 't_duck_view', 't_market_rest'];
  const graph = graphOf('town')!;

  it('25 户的每一扇门在人行路网上都能走到原有活动点（npc_pedestrian），路线全程站在可走格里', () => {
    for (const d of HOME_DOORS) {
      const from = { x: d.x, y: d.y };
      expect(graph.isStandable(from), `${d.id} 门前站位可站`).toBe(true);
      for (const target of targets) {
        const to = anchorPoint('town', target)!;
        const route = worldRoutePlanner.plan('town', from, to, 'npc_pedestrian');
        expect(route, `${d.id} → ${target}`).not.toBeNull();
        expect(route!.length).toBeGreaterThan(0);
        for (const pt of route!.pts) expect(graph.isStandable(pt), `${d.id} → ${target} 途经 (${Math.round(pt.x)}, ${Math.round(pt.y)})`).toBe(true);
        // 反向（回家）同样可达
        expect(worldRoutePlanner.plan('town', to, from, 'npc_pedestrian'), `${target} → ${d.id}`).not.toBeNull();
      }
    }
  });

  it('城外访客入口只剩真正抵边的两个（§14.2：t_home_n / t_home_w），东 / 南旧离场点已随 A4 删除；八个公交等候点都在人行铺装上', () => {
    // 43-A4：25 位居民迁到各自的住宅门后，t_home_e / t_home_s 不再存在
    expect(anchorPoint('town', 't_home_e')).toBeNull();
    expect(anchorPoint('town', 't_home_s')).toBeNull();
    for (const id of ['t_home_n', 't_home_w']) {
      const a = anchorPoint('town', id);
      expect(a, id).not.toBeNull();
      expect(isPixelPassable(grid, a!.x, a!.y, pedMask), `${id} 可站`).toBe(true);
      const door = HOME_DOORS[0];
      expect(worldRoutePlanner.plan('town', { x: a!.x, y: a!.y }, { x: door.x, y: door.y }, 'npc_pedestrian'), `${id} → 住宅区`).not.toBeNull();
    }
    // 北入口在 center_n 的路面起端附近（§14.2：访客只从 center_n 与 middle_w 进出）
    const north = anchorPoint('town', 't_home_n')!;
    expect(Math.abs(north.x - 1900)).toBeLessThan(150);
    expect(north.y).toBeLessThan(60);
    for (const s of TOWN_BUS_STOPS) {
      const a = anchorPoint('town', `bus_${s.id.replace(/^bus_/, '')}_wait`);
      expect(a, s.id).not.toBeNull();
      expect([a!.x, a!.y]).toEqual([s.wait.x, s.wait.y]);
      expect(isPixelPassable(grid, a!.x, a!.y, pedMask), `${s.id} 等候点可站`).toBe(true);
      expect(network.isOnWalk(a!.x, a!.y), `${s.id} 等候点在人行道`).toBe(true);
    }
  });

  it('新增四张长椅各有两个座位和一个可站的接近点，接近点与人行路网连通', () => {
    const anchors = townAnchors();
    const mayor = anchorPoint('town', 't_mayor')!;
    for (const id of ['res_bench_n', 'res_bench_e', 'res_bench_apt', 'res_bench_s']) {
      const bench = props.byId(id);
      expect(bench, id).toBeDefined();
      expect(bench!.kind).toBe('town.bench');
      expect(anchors.filter((a) => a.kind === 'seat' && a.owner === id)).toHaveLength(2);
      const approach = anchors.find((a) => a.id === `${id}_approach`)!;
      expect(isPixelPassable(grid, approach.x, approach.y, pedMask), `${id} 接近点可站`).toBe(true);
      expect(findPathDetailed(grid, { x: mayor.x, y: mayor.y }, { x: approach.x, y: approach.y }, { mask: pedMask }).status, `${id} NPC 从广场可达`).not.toBe('unreachable');
      // 玩家也走得到（不受人行策略限制）
      expect(findPathDetailed(grid, { x: mayor.x, y: mayor.y }, { x: approach.x, y: approach.y }).status, `${id} 玩家可达`).not.toBe('unreachable');
    }
  });

  it('§4.5 的种子要么原位合法，要么被审计器以 ≤80 挪到最近合法位置；没有解决不了的种子', () => {
    expect(props.issues).toEqual([]);
    for (const move of props.audit) {
      expect(move.distance, `${move.id} 挪动 ${move.distance}`).toBeGreaterThan(0);
      expect(move.distance, `${move.id} 挪动 ${move.distance}`).toBeLessThanOrEqual(80);
      const p = props.byId(move.id)!;
      expect([p.x, p.y], `${move.id} 落在记录的位置`).toEqual([move.to.x, move.to.y]);
      expect(move.reason.length, move.id).toBeGreaterThan(0);
    }
    // §14.1 的硬冲突修正原位落定，不再被挪动
    const fixed: Record<string, [number, number]> = {
      ehm_blossom_1: [4785, 1120],
      ehm_bed_1: [4805, 1250],
      east_sign_mid: [4750, 1588],
      east_sign_apt: [6140, 2412],
    };
    for (const [id, [x, y]] of Object.entries(fixed)) {
      const p = props.byId(id)!;
      expect([p.x, p.y], id).toEqual([x, y]);
      expect(props.audit.some((m) => m.id === id), `${id} 原位合法`).toBe(false);
    }
    // 绿化带的八棵行道树在 §14.2 指定的位置上
    for (const [i, x] of [4060, 4160, 4260, 4360].entries()) {
      expect([props.byId(`belt_shade_n_${i + 1}`)!.x, props.byId(`belt_shade_n_${i + 1}`)!.y]).toEqual([x, 1250]);
      expect([props.byId(`belt_shade_s_${i + 1}`)!.x, props.byId(`belt_shade_s_${i + 1}`)!.y]).toEqual([x, 1610]);
    }
    // 回车区一侧：res_lily 的信箱与花箱都在回车圆面（外缘 237）之外
    const turn = network.chains.find((c) => c.id === 'south_turn')!.terminal!;
    const outer = turn.radius + ROAD_CROSS_SECTION.main.curb + ROAD_CROSS_SECTION.main.sidewalk + ROAD_CROSS_SECTION.main.verge;
    for (const id of ['mailbox_lily', 'res_lily_planter_1', 'res_lily_planter_2', 'res_lily_shrub_1', 'res_lily_shrub_2']) {
      const p = props.byId(id)!;
      expect(Math.hypot(p.x - turn.x, p.y - turn.y), `${id} 在回车圆面外`).toBeGreaterThan(outer);
    }
  });

  it('门牌 / 信箱 / 花箱 / 灌木 / 树木 / 花坛 / 长椅 / 站牌都不侵入任何住宅门的 64 宽净空通道', () => {
    for (const d of HOME_DOORS) {
      const fc = network.forecourts.find((f) => f.doorId === d.id)!;
      const corridor = { x: d.x - FORECOURT_CLEAR_WIDTH / 2, y: fc.y, w: FORECOURT_CLEAR_WIDTH, h: fc.height };
      for (const p of props.upright) {
        if (!BLOCKING_KINDS.includes(p.kind)) continue;
        // 只看这扇门附近的景物
        if (Math.abs(p.x - d.x) > 400 || Math.abs(p.y - d.y) > 400) continue;
        const rect = townPropNavRect(p) ?? { x: p.x - 6, y: p.y - 6, w: 12, h: 12 };
        expect(rectsOverlap(rect, corridor), `${p.id} (${p.kind}) 侵入 ${d.id} 的净空通道`).toBe(false);
      }
    }
  });

  it('门牌 25、信箱 25（公寓一组十四格）、花箱 ≥24、树 12、长椅 4、花坛 8、路灯 ≥24；每户门牌指向自己的门', () => {
    expect(props.byKind('town.doorplate')).toHaveLength(25);
    expect(new Set(props.byKind('town.doorplate').map((p) => p.unitId)).size).toBe(25);
    expect(props.byKind('town.mailbox')).toHaveLength(11);
    expect(props.byKind('town.mailbox_bank')).toHaveLength(1);
    for (const p of props.byKind('town.mailbox')) {
      const unit = HOME_UNITS.find((u) => u.unitId === p.unitId)!;
      expect(p.id).toBe(unit.mailboxId);
      expect(unit.buildingId).not.toBe('res_apartment');
    }
    const bank = props.byKind('town.mailbox_bank')[0];
    expect([bank.x, bank.y]).toEqual([5420, 2395]);
    const residents = HOME_UNITS.filter(u => u.mailboxId === bank.id);
    expect(bank.mailboxUnits).toEqual(residents.map(u => u.unitId));
    const mailboxes = renderTownPropInner(bank);
    for (const u of residents) expect(mailboxes).toContain(`data-mailbox-unit="${u.unitId}"`);
    const plates = residents.map(u => props.byId('plate_' + u.npcId)!);
    expect(plates.map(p => p.plateText)).toEqual(residents.map(u => u.unitNo));
    for (const variant of [1, 2]) {
      const row = plates.filter(p => p.variant === variant);
      expect(row).toHaveLength(7);
      for (let i = 1; i < row.length; i++) expect(row[i].x - row[i - 1].x).toBeGreaterThan(26);
    }
    expect(HOME_UNITS.filter((u) => u.mailboxId === bank.id).map((u) => u.npcId)).toEqual(['owen', 'grace', 'david', 'sam', 'mia', 'lucas', 'iris', 'zoe', 'june', 'kai', 'rue', 'finn', 'tess', 'hugo']);
    // 住宅门牌：独栋 / 双户钉在自家门的门中心，公寓十四块在入口东侧墙上
    for (const p of props.byKind('town.doorplate')) {
      const unit = HOME_UNITS.find((u) => u.unitId === p.unitId)!;
      expect(p.residents).toEqual([unit.npcId]);
      const door = HOME_DOORS.find((d) => d.id === unit.doorAnchorId)!;
      const base = buildingBaseY(townBuildingById(unit.buildingId)!);
      expect(p.y, `${p.id} 挂在墙基线上`).toBe(base);
      if (unit.buildingId === 'res_apartment') {
        expect(['101', '102', '103', '201', '202', '203', '301', '302', '401', '402', '403', '501', '502', '503']).toContain(p.plateText);
        const hit = townPropBounds(p)!;
        const art = renderTownPropInner(p);
        expect(art).toContain('width="26"');
        expect(Math.min(hit.width, hit.height) * 820 / TOWN_CAMERA_VIEW_H, `${p.id} touch size, iPad landscape`).toBeGreaterThanOrEqual(44);
        expect(p.x + hit.offsetX).toBeGreaterThan(door.x + 70);
        const b = townBuildingById(unit.buildingId)!;
        expect(p.x + hit.offsetX + hit.width).toBeLessThan(b.x + b.width - b.depth - 8);
      } else {
        expect(p.x, `${p.id} 在门上`).toBe(door.x);
        expect(p.plateText!.length, p.id).toBeGreaterThan(0);
        expect(p.plateText!.length, p.id).toBeLessThanOrEqual(9);
      }
    }
    // 新增数量（§4.5 / §11.4）：每扇住宅门 2 个花箱（12 扇门共 24，是下限），公寓公共门再多一对（两侧各 2 个）= 26；树 12 + 绿化带 8；花坛 8；长椅 4
    const homePlanters = props.all.filter((p) => p.kind === 'town.planter' && p.id.startsWith('res_'));
    expect(homePlanters).toHaveLength(26);
    // 每扇独栋 / 双户的门两箱（门中心两侧 100，双户外侧那对在 160），公寓公共门两侧各两箱（145 / 215）
    for (const d of HOME_DOORS) {
      const b = townBuildingById(d.buildingId)!;
      const near = props.all.filter((p) => p.kind === 'town.planter' && p.id.startsWith(`${b.id}_planter_`) && Math.abs(p.x - d.x) < 230);
      expect(near.length, d.id).toBe(b.id === 'res_apartment' ? 4 : 2);
      for (const p of near) {
        const dx = Math.abs(p.x - d.x);
        expect([100, 160, 145, 215], `${p.id} 离门中心`).toContain(dx);
        // 种子是墙基 +8；压到花坛、被位置审计器挪过的那一箱落在审计记录的位置上（§4.5：20 单位步长、最多 80）
        const moved = props.audit.find((m) => m.id === p.id);
        if (moved) expect([p.x, p.y], `${p.id} 在审计器落定的位置`).toEqual([moved.to.x, moved.to.y]);
        else expect(p.y, `${p.id} 在墙基 +8`).toBe(buildingBaseY(b) + 8);
      }
    }
    expect(['ehn_blossom_1', 'ehn_blossom_2', 'ehn_blossom_3', 'ehm_blossom_1', 'ehm_blossom_2', 'sh_blossom_1'].every((id) => props.byId(id)?.kind === 'town.tree.blossom')).toBe(true);
    expect(['ehm_shade_1', 'ehm_shade_2', 'ef_shade_1', 'ef_shade_2', 'sh_shade_1', 'sh_shade_2'].every((id) => props.byId(id)?.kind === 'town.tree.shade')).toBe(true);
    expect(['ehn_bed_1', 'ehn_bed_2', 'ehn_bed_3', 'ehm_bed_1', 'ehm_bed_2', 'ehm_bed_3', 'sh_bed_1', 'sh_bed_2'].every((id) => props.byId(id)?.kind === 'town.flowerbed.round')).toBe(true);
    // 每栋住宅两侧各 2 簇灌木、地块里 4 簇草花（ID 按建筑派生）；原镇区 48 簇 + 四个新区各 12 簇照常生成
    for (const b of residences) {
      expect(props.all.filter((p) => p.kind === 'town.shrub' && p.id.startsWith(`${b.id}_shrub_`)), b.id).toHaveLength(4);
      expect(props.all.filter((p) => p.kind === 'town.grass_cluster' && p.id.startsWith(`${b.id}_grass_`)), b.id).toHaveLength(4);
    }
    expect(props.all.filter((p) => p.kind === 'town.grass_cluster' && /^grass_\d+$/.test(p.id)).length).toBeGreaterThanOrEqual(48);
    // 路灯：新增路灯按 roadId + side + index 命名，数量 ≥24；ID 全镇唯一
    const lamps = props.byKind('town.street_lamp');
    const newLamps = lamps.filter((l) => l.id.startsWith('lamp_east_') || l.id.startsWith('lamp_middle_e_') || l.id.startsWith('lamp_south_'));
    expect(newLamps.length).toBeGreaterThanOrEqual(24);
    const ids = props.all.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('住宅窗灯按户分成 25 个独立逻辑组（灯亮不是有人在家的证明）', () => {
    const lights = townWindowLights();
    const groups = new Set(lights.filter((w) => w.light === 'residential' && w.group).map((w) => w.group));
    for (const u of HOME_UNITS) expect(groups.has(u.unitId), `${u.npcId} 有自己的窗灯组`).toBe(true);
    expect(groups.size).toBe(25);
    const markup = townLightLayerMarkup();
    for (const u of HOME_UNITS) {
      expect(markup).toContain(`class="tw-win-unit" data-unit="${u.unitId}" data-window-group="${u.windowGroupId}"`);
    }
    // 门店与未开放建筑的窗灯不带住户分组
    expect(lights.filter((w) => w.light !== 'residential').every((w) => w.group === undefined)).toBe(true);
    expect(lights.filter((w) => w.light === 'unlit')).toEqual([]);
  });

  it('住宅立面复用公共立面部件：有墙体、门与户名牌，门的数量与外门一致，窗户按户登记且都在正面墙体内', () => {
    for (const b of residences) {
      const art = townFacadeArt(b);
      expect(art.markup, b.id).toContain('twf-wall');
      expect(art.markup, b.id).toContain(`data-sign="${b.id}"`);
      expect(art.markup.split('class="twf-door"').length - 1, `${b.id} 门的数量`).toBe(b.doors.length);
      const unitIds = new Set((b.homes ?? []).map((h) => h.unitId));
      const windowGroups = new Set(art.windows.map((w) => w.group).filter((g): g is string => Boolean(g)));
      expect([...windowGroups].sort(), `${b.id} 每户都有窗`).toEqual([...unitIds].sort());
      if (b.theme === 'house') expect(art.windows.length, b.id).toBeGreaterThanOrEqual(2);
      if (b.theme === 'duplex') {
        expect(art.windows.length, b.id).toBeGreaterThanOrEqual(4);
        const half = (b.width - b.depth) / 2;
        const lights = townWindowLights();
        for (const [i, home] of b.homes!.entries()) {
          const door = b.doors.find(d => d.unitId === home.unitId)!.spec;
          const panes = art.windows.filter(w => w.group === home.unitId).sort((a, b) => a.x - b.x);
          expect(panes, home.unitId).toHaveLength(2);
          expect(panes[0].x, home.unitId).toBeGreaterThanOrEqual(b.x + i * half);
          expect(panes[0].x + panes[0].w, home.unitId).toBeLessThan(door.x - door.width / 2);
          expect(panes[1].x, home.unitId).toBeGreaterThan(door.x + door.width / 2);
          expect(panes[1].x + panes[1].w, home.unitId).toBeLessThanOrEqual(b.x + (i + 1) * half);
          const unitLights = lights.filter(w => w.group === home.unitId);
          expect(unitLights, home.unitId).toHaveLength(2);
          for (const pane of panes) {
            expect(pane.word, home.unitId).toBe('Window');
            expect(unitLights, home.unitId).toContainEqual({
              group: home.unitId, light: 'residential', x: pane.x + 5, y: pane.y + 5,
              w: pane.w - 10, h: pane.h - 10,
            });
          }
        }
      }
      if (b.theme === 'apartment') {
        const units = art.windows.filter(w => w.group);
        expect(units).toHaveLength(14);
        for (let i = 1; i < units.length; i++) expect(units[i].x).toBeGreaterThan(units[i-1].x + units[i-1].w);
        for (const h of b.homes!) expect(art.markup).toContain(`>${h.unitNo}</text>`);
      }
      // 窗户的世界坐标都在正面墙体内（右侧留出侧面进深），上下不出屋顶与墙基
      for (const w of art.windows) {
        expect(w.x, `${b.id} 窗左缘`).toBeGreaterThanOrEqual(b.x);
        expect(w.x + w.w, `${b.id} 窗右缘`).toBeLessThanOrEqual(b.x + b.width - b.depth);
        expect(w.y, `${b.id} 窗上缘`).toBeGreaterThanOrEqual(b.top);
        expect(w.y + w.h, `${b.id} 窗下缘`).toBeLessThanOrEqual(b.top + b.height);
      }
    }
    // 双户：左右两半各有一块户名牌
    const duplex = townFacadeArt(townBuildingById('res_duplex_n')!);
    expect(duplex.markup).toContain('data-sign="res_duplex_n"');
    for (const name of ['Anna', 'Chloe']) expect(duplex.markup).toContain(name);
    expect(townFacadeArt(townBuildingById('res_apartment')!).markup).toContain('STARLIGHT APARTMENTS');
  });
});

describe('43 号 A3：公交预留、预留地块与分区导航', () => {
  it('8 个公交站（43 号预留 7 个 + 48 号新增公司站）：矩形是设施带之外的土地，不占道路净宽、不穿建筑、不压别的景物；等候点在人行道上', () => {
    // 7 → 8：48 号 §3.2 在公交公司门前新增第 8 站（rect 3470,4313,180,48 / wait 3560,4267）
    expect(TOWN_BUS_STOPS.map((s) => s.id)).toEqual(['bus_magic', 'bus_market', 'bus_plaza', 'bus_bank', 'bus_park', 'bus_home_e', 'bus_home_s', 'bus_company']);
    for (const s of TOWN_BUS_STOPS) {
      for (const pt of perimeterPoints(s.rect)) expect(distanceToRoadOuterEdge(pt), `${s.id} 离道路人行道外缘`).toBeGreaterThan(19);
      const road = network.chains.find((c) => c.id === s.roadId);
      expect(road, s.id).toBeDefined();
      // 预留矩形从道路中心线 +163 起，等候点在中心线 +117（人行道中心附近）
      expect(Math.abs(s.rect.y - (s.wait.y + 46))).toBeLessThanOrEqual(1);
      expect(s.rect.x <= s.wait.x && s.wait.x <= s.rect.x + s.rect.w, `${s.id} 等候点在预留矩形正前方`).toBe(true);
      for (const b of TOWN_BUILDINGS) expect(rectsOverlap(s.rect, { x: b.x, y: b.top, w: b.width, h: b.height }), `${s.id} 不穿 ${b.id}`).toBe(false);
      // 48 号起站牌土地里有了本站自己的站务设施（候车椅 / 雨棚 / 线路牌）：只放行 busStopId 等于本站的景物，别的景物仍不得压进来
      for (const p of props.upright) {
        const rect = townPropNavRect(p);
        if (rect && p.busStopId !== s.id) expect(rectsOverlap(s.rect, rect), `${s.id} 不压 ${p.id}`).toBe(false);
      }
      const sign = props.byId(`bus_stop_${s.id.replace(/^bus_/, '')}`);
      expect(sign?.kind, s.id).toBe('town.bus_stop');
      expect(network.isPedestrianSurface(sign!.x, sign!.y), `${s.id} 站牌不占人行净宽`).toBe(false);
    }
    // §14.1：bus_bank 西移到银行正门南侧对街，避开童话探险区
    const bank = TOWN_BUS_STOPS.find((s) => s.id === 'bus_bank')!;
    expect(bank.rect).toEqual({ x: 2500, y: 2733, w: 180, h: 48 });
    expect(bank.wait).toEqual({ x: 2590, y: 2687 });
    // 公交站只有土地、站牌、站务设施与等候点：车辆实体由场景渲染，不在景物表里
    expect(props.all.some((p) => p.kind.toLowerCase().includes('vehicle') || p.kind.toLowerCase().includes('cart'))).toBe(false);
    expect(MAIN_ROAD_OUTER).toBe(143);
  });

  it('学校 / 影院两块预留地只保留土地：在东环路内，不占东环路与南住宅街，不穿建筑与景物，不是可进入建筑', () => {
    expect(TOWN_RESERVED_LOTS.map((l) => l.id)).toEqual(['lot_school', 'lot_cinema']);
    const school = TOWN_RESERVED_LOTS[0];
    const cinema = TOWN_RESERVED_LOTS[1];
    expect([school.x, school.y, school.w, school.h]).toEqual([5050, 2850, 920, 430]);
    expect([cinema.x, cinema.y, cinema.w, cinema.h]).toEqual([5050, 3750, 920, 360]);
    // 两块地都在东环路以内（环路的人行道外缘之内）。§4.4 的坐标里学校在东区中排的南段（属于 east_home_mid），影院在南段（east_future）：
    // 「在东环路内」按环路的几何核对，不拿 east_future 分区代替
    const ringInner = { x: EAST_RING.west + MAIN_ROAD_OUTER, y: EAST_RING.north + MAIN_ROAD_OUTER, maxX: EAST_RING.east - MAIN_ROAD_OUTER, maxY: EAST_RING.south - MAIN_ROAD_OUTER };
    for (const lot of TOWN_RESERVED_LOTS) {
      expect(lot.x >= ringInner.x && lot.x + lot.w <= ringInner.maxX && lot.y >= ringInner.y && lot.y + lot.h <= ringInner.maxY, `${lot.id} 在东环路内`).toBe(true);
      const within = TOWN_ZONES.filter((z) => lot.x >= z.minX && lot.x + lot.w <= z.maxX && lot.y >= (z.minY ?? 0) && lot.y + lot.h <= (z.maxY ?? TOWN_WORLD_H));
      expect(within.map((z) => z.id), `${lot.id} 整块落在同一个分区里`).toEqual([lot.id === 'lot_school' ? 'east_home_mid' : 'east_future']);
      for (const pt of perimeterPoints(lot)) expect(distanceToRoadOuterEdge(pt), `${lot.id} 离道路`).toBeGreaterThan(20);
      for (const b of TOWN_BUILDINGS) expect(rectsOverlap(lot, { x: b.x, y: b.top, w: b.width, h: b.height }), `${lot.id} 不穿 ${b.id}`).toBe(false);
      for (const p of props.upright) {
        const rect = townPropNavRect(p);
        if (rect) expect(rectsOverlap(lot, rect), `${lot.id} 不压 ${p.id}`).toBe(false);
      }
    }
    // 预留地上没有可进入的建筑 ID
    expect(TOWN_BUILDINGS.some((b) => ['school', 'cinema'].includes(b.id))).toBe(false);
  });

  it('八个分区：邻接都指向真实分区，每个角最多一个目的地，从任一分区能只靠四角按钮回到任意分区', () => {
    expect(TOWN_ZONES).toHaveLength(8);
    const byId = new Map(TOWN_ZONES.map((z) => [z.id, z]));
    for (const z of TOWN_ZONES) {
      expect(z.minX).toBeLessThan(z.maxX);
      expect(z.maxY ?? TOWN_WORLD_H).toBeGreaterThan(z.minY ?? 0);
      for (const [dir, id] of Object.entries(z.neighbors ?? {})) {
        expect(dir === 'upLeft' || dir === 'upRight' || dir === 'downLeft' || dir === 'downRight', `${z.id}.${dir} 是角方向`).toBe(true);
        expect(id, `${z.id}.${dir}`).not.toBe(z.id);
        expect(byId.has(id!), `${z.id}.${dir} → ${id}`).toBe(true);
      }
      const resolved = resolveZoneNeighbors(z.id, TOWN_ZONES, 'corners');
      const targets = Object.values(resolved).map((t) => t.id);
      expect(new Set(targets).size, `${z.id} 每角一个目的地`).toBe(targets.length);
      for (const id of targets) expect(id).not.toBe(z.id);
    }
    // 原四区之间的邻接没有删
    expect(TOWN_ZONES.find((z) => z.id === 'home_lane')!.neighbors).toEqual({ upRight: 'market_square', downLeft: 'garden_park', downRight: 'civic_plaza' });
    for (const id of ['market_square', 'garden_park', 'civic_plaza']) {
      const z = TOWN_ZONES.find((it) => it.id === id)!;
      for (const other of ['home_lane', 'market_square', 'garden_park', 'civic_plaza']) {
        if (other !== id) expect(Object.values(z.neighbors ?? {}), `${id} 仍连着 ${other}`).toContain(other);
      }
    }
    // 广度优先：全图连通
    for (const start of TOWN_ZONES) {
      const seen = new Set<string>([start.id]);
      let frontier = [start.id];
      while (frontier.length) {
        const next: string[] = [];
        for (const id of frontier) {
          for (const target of Object.values(byId.get(id)!.neighbors ?? {})) {
            if (!seen.has(target)) {
              seen.add(target);
              next.push(target);
            }
          }
        }
        frontier = next;
      }
      expect([...seen].sort(), `${start.id} 出发能到全部分区`).toEqual(TOWN_ZONES.map((z) => z.id).sort());
    }
    // 新区都有回到原四区的路：北 / 中 / 南三个新区直接与原四区相邻；east_future 在地图东南角，
    // 左上 / 右上两个角指向 south_home / east_home_mid（每角一个有效目的地，不硬塞），再按一次就回到原四区（§4.4）
    const original = ['home_lane', 'market_square', 'garden_park', 'civic_plaza'];
    for (const id of ['east_home_n', 'east_home_mid', 'south_home']) {
      const z = TOWN_ZONES.find((it) => it.id === id)!;
      expect(Object.values(z.neighbors ?? {}).some((t) => original.includes(t)), `${id} 能回原区`).toBe(true);
    }
    const reserve = TOWN_ZONES.find((it) => it.id === 'east_future')!;
    expect(Object.values(reserve.neighbors ?? {})).toEqual(['south_home', 'east_home_mid']);
    for (const next of Object.values(reserve.neighbors ?? {})) {
      expect(Object.values(byId.get(next)!.neighbors ?? {}).some((t) => original.includes(t)), `east_future → ${next} → 原区`).toBe(true);
    }
  });

  it('现有 25 位居民的日程（住在各自的住宅门）在新路网上两遍编译仍无告警（没有 NO_ROUTE）', () => {
    expect(RESIDENT_SCHEDULES).toHaveLength(25);
    const timelines = compileResidentTimelines(RESIDENT_SCHEDULES);
    expect(timelines.size).toBe(25);
    for (const schedule of RESIDENT_SCHEDULES) {
      const timeline = timelines.get(schedule.npcId)!;
      expect(timeline.warnings, `${schedule.npcId}: ${timeline.warnings.join(' | ')}`).toEqual([]);
      expect(schedule.homeExit, `${schedule.npcId} 的住宅门`).toBe(homeUnitOf(schedule.npcId)?.doorAnchorId);
    }
  });
});
