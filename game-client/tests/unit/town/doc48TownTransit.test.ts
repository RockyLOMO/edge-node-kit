/**
 * 48 号 M2 / M5：小镇公交数据与美术的纯规则审计（无 DOM / 浏览器）。
 * 公交公司建筑与第 8 站、站务设施、停靠几何、车库场地、32 组公园景观灯、公交车美术，以及既有景物的守恒。
 * 打印最终坐标与数量：DOC48_REPORT=1 npx vitest run tests/unit/doc48TownTransit.test.ts --silent=false
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { beforeExtraApartments } from './residenceFixtures';
import { hashSeed } from '../../../src/core/rng';
import { findPathDetailed, isPixelPassable } from '../../../src/core/home/roomNav';
import { BUS_DEPOT_SEED, BUS_ROUTE_SEEDS, BUS_STOP_SEEDS, BUS_VEHICLE, busDoorAt } from '../../../src/core/scene/bus_company/busContracts';
import { BUS_VIEW_POSES } from '../../../src/core/scene/bus_company/busViewPose';
import { worldRoutePlanner } from '../../../src/core/scene/actor/npcRuntime';
import {
  ROAD_CROSS_SECTION,
  SOUTH_RESIDENTIAL_Y,
  TOWN_BUILDINGS,
  TOWN_BUS_STOPS,
  TOWN_CROSSWALKS,
  TOWN_DEFAULT_SPAWN,
  TOWN_RESERVED_LOTS,
  TOWN_WORLD_H,
  TOWN_WORLD_W,
  buildingBaseY,
  townBuildingById,
} from '../../../src/core/scene/town/townLayout';
import { buildTownRoadNetwork } from '../../../src/core/scene/town/townRoadNetwork';
import { buildTownNavGrid, townAnchors, townProps } from '../../../src/core/scene/town/townSceneDef';
import {
  BUS_COMPANY_SOFT_RESERVE,
  BUS_DEPOT_DRIVEWAY,
  BUS_STOP_GEOMETRY_48,
  LAMP_HALO_RADIUS,
  STOP_FURNITURE_DY_48,
  TREE_LAMP_MIN_CLEARANCE,
  TOWN_BUS_STOP_AREAS_48,
  TOWN_PARK_LAMP_SEEDS,
  TOWN_STRING_LIGHT_TREE_IDS,
  PropAuditor,
  auditTreeLampClearance,
  busQueueAnchors,
  busRoutesAt,
  busStopAnchors48,
  busStopFurniture48,
  isParkLamp,
  isTownTree,
  parkLampLightPos,
  townParkLampLights,
  townPropNavRect,
  treeCrownCircle,
  type TownPropDef,
} from '../../../src/core/scene/town/townProps';
import { anchorPoint } from '../../../src/core/scene/navigation/worldAnchors';
import { buildingLightKind, townFacadeArt } from '../../../src/renderers/town/townFacades';
import { renderTownPropInner, townLightLayerMarkup, townParkLightLayerMarkup, townPropBounds, townPropSymbols, townWindowLights } from '../../../src/renderers/town/townProps';
import { BUS_ART, busArtSymbols, busCompanyLightMarkup, busDepotGroundMarkup, busStopPadMarkup, renderBusInner, type BusLights } from '../../../src/renderers/bus_company/busArt';
import { TREE_STRING_BULBS } from '../../../src/renderers/town/townProps';

type Rect = { readonly x: number; readonly y: number; readonly w: number; readonly h: number };
type Pt = { readonly x: number; readonly y: number };
const rectOf = (p: Pt, w: number, h: number): Rect => ({ x: p.x, y: p.y, w, h });
const rectsOverlap = (a: Rect, b: Rect, pad = 0): boolean => a.x < b.x + b.w + pad && a.x + a.w > b.x - pad && a.y < b.y + b.h + pad && a.y + a.h > b.y - pad;
const inside = (a: Rect, b: Rect): boolean => a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h;
const noFilter = /<filter\b|feGaussian|filter="/;

const network = buildTownRoadNetwork();
const grid = buildTownNavGrid();
const pedMask = grid.masks!.pedestrian;
const props = townProps();
const auditor = new PropAuditor(network);
const company = townBuildingById('bus_company')!;
const anchors = townAnchors();
const anchorById = new Map(anchors.map((a) => [a.id, a]));
const allTrees = props.all.filter(isTownTree);
const parkLamps = props.all.filter(isParkLamp);
const stopFurniture = props.all.filter((p) => Boolean(p.busStopId) && p.kind !== 'town.bus_stop');
const marker = (x: number, y: number): Rect => ({ x: x - 6, y: y - 6, w: 12, h: 12 });

describe('48 号 §3.1：公交公司建筑', () => {
  it('26 栋建筑；公交公司落位在南住宅街北侧空地上：720×340、墙高 236、进深 64，不大于超市', () => {
    expect(TOWN_BUILDINGS).toHaveLength(26);
    expect(TOWN_BUILDINGS.filter((b) => b.homes?.length)).toHaveLength(10);
    expect([company.x, company.top, company.width, company.height, company.wallHeight, company.depth]).toEqual([3200, 3595, 720, 340, 236, 64]);
    expect(buildingBaseY(company)).toBe(3935);
    expect([company.en, company.zh, company.icon, company.theme, company.district]).toEqual(['Starlight Bus Company', '星光公交公司', '🚌', 'transit', 'south_home']);
    // 营业表接上了：shared/worldSchedule 的 ShopId 现在有 'bus_company'（07:00–22:00），建筑直接声明它是营业门店
    expect(company.shop).toBe('bus_company');
    // 门外营业牌：与超市同一套摆法（主门中心 −85、墙基 +41），站在主门西侧的门前步道里
    const sign = props.byId('sign_bus_company')!;
    expect([sign.kind, sign.x, sign.y, sign.en, sign.zh]).toEqual(['town.store_sign', company.door.x - 85, buildingBaseY(company) + 41, 'Opening Hours', '营业时间']);
    expect(auditor.reason(marker(sign.x, sign.y), sign.id)).toBeNull();
    expect(sign.x + 52, '营业牌牌面不遮主门').toBeLessThan(company.door.x - company.door.width / 2 + 44);
    const market = townBuildingById('supermarket')!;
    expect(company.width).toBeLessThanOrEqual(market.width);
    expect(company.height).toBeLessThanOrEqual(market.height);
    expect(company.wallHeight).toBeLessThanOrEqual(market.wallHeight);
    expect(company.depth).toBeLessThanOrEqual(market.depth);
    // 整栋落在 47 号留出的软保留地块里，不压任何别的建筑、预留地、道路与站牌土地
    const body = { x: company.x, y: company.top, w: company.width, h: company.height };
    expect(inside(body, BUS_COMPANY_SOFT_RESERVE.building)).toBe(true);
    for (const b of TOWN_BUILDINGS) {
      if (b.id === company.id) continue;
      expect(rectsOverlap(body, { x: b.x, y: b.top, w: b.width, h: b.height }), `不压 ${b.id}`).toBe(false);
    }
    for (const lot of TOWN_RESERVED_LOTS) expect(rectsOverlap(body, lot)).toBe(false);
    for (let x = company.x; x <= company.x + company.width; x += 40) expect(network.isOnVehicle(x, company.top + company.height), `墙基 (${x},3935) 不在车道上`).toBe(false);
  });

  it('主门：双门 150×150、中心 x=3528、门前站位 (3528,3961)；员工 / 服务门是正面墙东端的第二扇真实外门', () => {
    expect(company.door).toEqual({ x: 3528, width: 150, height: 150, double: true, glass: true });
    expect([company.doorX, company.doorY]).toEqual([3528, 3961]);
    expect(company.doors.map((d) => d.id)).toEqual(['door_bus_company', 'door_bus_company_exit']);
    expect(company.doors[0].kind).toBe('main');
    const staff = company.doors[1];
    expect(staff.kind).toBe('exit');
    expect(staff.spec).toEqual({ x: 3770, width: 72, height: 138 });
    expect([company.exitDoorX, company.exitDoorY]).toEqual([3770, 3961]);
    // 两扇门都开在正面墙体内（右侧留出侧面进深），彼此不挨着
    for (const d of company.doors) {
      expect(d.spec.x - d.spec.width / 2, `${d.id} 门左缘`).toBeGreaterThanOrEqual(company.x + 8);
      expect(d.spec.x + d.spec.width / 2, `${d.id} 门右缘`).toBeLessThanOrEqual(company.x + company.width - company.depth - 8);
    }
    expect(staff.spec.x - staff.spec.width / 2).toBeGreaterThan(company.door.x + company.door.width / 2);
    // 门前站位锚点：主门在 townAnchors() 里；员工门（第二扇外门）由 worldAnchors 按建筑数据自动登记为 door_<建筑>_exit
    expect(anchorById.get('door_bus_company')).toMatchObject({ x: 3528, y: 3961, kind: 'door' });
    expect(anchorPoint('town', 'door_bus_company_exit')).toEqual({ mapId: 'town', id: 'door_bus_company_exit', x: 3770, y: 3961, facing: 'down' });
    // 两扇门各有一条门前步道（主门 150 + 60 = 210 宽，员工门 72 + 60 = 132 宽），从墙基铺到人行道中心
    for (const d of company.doors) {
      const fc = network.forecourts.filter((f) => f.doorId === d.id);
      expect(fc, d.id).toHaveLength(1);
      expect(fc[0].width, d.id).toBe(Math.max(64, d.spec.width + 60));
      expect(fc[0].y).toBe(3935);
      expect(network.isOnWalk(d.spec.x, fc[0].y + fc[0].height - 1), `${d.id} 步道尽头在铺装上`).toBe(true);
      const res = findPathDetailed(grid, TOWN_DEFAULT_SPAWN, { x: d.spec.x, y: company.doorY });
      expect(res.status, `${d.id} 门前可达`).not.toBe('unreachable');
      if (res.status !== 'unreachable') expect(Math.hypot(res.dest.x - d.spec.x, res.dest.y - company.doorY), `${d.id} 到达门前`).toBeLessThan(20);
      expect(isPixelPassable(grid, d.spec.x, company.doorY, pedMask), `${d.id} 门前站位 NPC 可站`).toBe(true);
    }
  });

  it('立面：天蓝 / 奶油 / 黄色门窗的公共建筑——楼名招牌、公交图形招牌、公交橱窗、售票橱窗、两扇门与入口壁灯', () => {
    const art = townFacadeArt(company);
    for (const part of ['twf-wall', 'data-sign="bus_company"', 'data-bus-pictogram="true"', 'STARLIGHT BUS COMPANY', '星光公交公司', 'TICKETS', 'ENTRANCE', 'STAFF']) expect(art.markup, part).toContain(part);
    expect(art.markup.split('class="twf-door"').length - 1, '两扇门').toBe(2);
    expect(art.markup.split('class="twf-entrance-lamp"').length - 1, '两盏入口壁灯').toBe(2);
    expect(art.markup).toContain('fill="#FFF9EA"');
    expect(art.markup).toContain('fill="#60A5FA"');
    expect(art.markup).toContain('fill="#FDE047"');
    expect(noFilter.test(art.markup), '立面没有滤镜').toBe(false);
    // 商场橱窗里摆着公交车模型
    expect(art.markup).toContain('class="twf-display"');
    expect(art.markup).toContain('fill="#80C9B3"');
    // 窗灯是营业窗灯 bus_company，不是 unlit：全部窗户都登记，且都在正面墙体内
    expect(buildingLightKind(company)).toBe('bus_company');
    expect(art.light).toBe('bus_company');
    expect(art.windows.length).toBeGreaterThanOrEqual(2);
    for (const w of art.windows) {
      expect(w.x).toBeGreaterThanOrEqual(company.x);
      expect(w.x + w.w).toBeLessThanOrEqual(company.x + company.width - company.depth);
      expect(w.y).toBeGreaterThanOrEqual(company.top);
      expect(w.y + w.h).toBeLessThanOrEqual(buildingBaseY(company));
    }
    const lit = townWindowLights().filter((w) => w.light === 'bus_company');
    expect(lit).toHaveLength(art.windows.length);
    expect(townWindowLights().filter((w) => w.light === 'unlit')).toEqual([]);
    // 住宅窗灯按 25 户分组，公交公司单独成组
    const groups = new Set(townWindowLights().filter((w) => w.light === 'residential' && w.group).map((w) => w.group));
    expect(groups.size).toBe(25);
    expect(townLightLayerMarkup().split('data-light="bus_company"').length - 1).toBe(1);
    // 主门的门口灯在通用灯光层里（每一栋非预告建筑的门都有一盏）
    expect(townLightLayerMarkup()).toContain(`class="tw-door-glow" cx="3528" cy="${buildingBaseY(company) - company.door.height - 12}"`);
  });

  it('公交公司窗口：样式表把营业窗灯接到 --tw-shop-bus_company，场景只需写这一个变量', () => {
    const css = readFileSync(new URL('../../../src/styles/bus_company/bus.css', import.meta.url), 'utf8');
    expect(css).toMatch(/\.tw-win-lit\[data-light="bus_company"\]\s*\{\s*opacity:\s*calc\(var\(--tw-interior, 0\) \* var\(--tw-shop-bus_company, 1\)\);/);
  });
});

describe('48 号 §3.2：八站数据与停靠几何', () => {
  it('8 个站与 BUS_STOP_SEEDS 一一对应（id、道路、等候点、站牌土地）；第 8 站在公交公司门前', () => {
    expect(TOWN_BUS_STOPS.map((s) => s.id)).toEqual(['bus_magic', 'bus_market', 'bus_plaza', 'bus_bank', 'bus_park', 'bus_home_e', 'bus_home_s', 'bus_company']);
    for (const s of TOWN_BUS_STOPS) {
      const seed = BUS_STOP_SEEDS.find((it) => it.id === s.id)!;
      expect([s.roadId, s.wait.x, s.wait.y], s.id).toEqual([seed.roadId, seed.wait.x, seed.wait.y]);
      expect([s.rect.x, s.rect.y, s.rect.w, s.rect.h], s.id).toEqual([seed.sign.x, seed.sign.y, seed.sign.w, seed.sign.h]);
      expect(network.isOnWalk(s.wait.x, s.wait.y), `${s.id} 等候点在人行道上`).toBe(true);
      expect(network.isOnVehicle(s.wait.x, s.wait.y), `${s.id} 等候点不在车道上`).toBe(false);
    }
    const companyStop = TOWN_BUS_STOPS.find((s) => s.id === 'bus_company')!;
    expect([companyStop.rect.x, companyStop.rect.y, companyStop.rect.w, companyStop.rect.h]).toEqual([3470, 4313, 180, 48]);
    expect([companyStop.wait.x, companyStop.wait.y]).toEqual([3560, 4267]);
    // 站牌土地在公司主门正前方（主门 x=3528 的东南侧），不压建筑、不占车道
    expect(companyStop.rect.x).toBeLessThan(company.door.x + 60);
    expect(companyStop.rect.x + companyStop.rect.w).toBeGreaterThan(company.door.x);
    for (let x = companyStop.rect.x; x <= companyStop.rect.x + companyStop.rect.w; x += 30) expect(network.isOnVehicle(x, companyStop.rect.y + 24)).toBe(false);
    // 站牌区域表与 TOWN_BUS_STOPS 是同一份矩形（8 个，不再重复登记公司站）
    expect(TOWN_BUS_STOP_AREAS_48).toHaveLength(8);
    expect(TOWN_BUS_STOP_AREAS_48.map((a) => a.id)).toEqual(TOWN_BUS_STOPS.map((s) => s.id));
    for (const a of TOWN_BUS_STOP_AREAS_48) expect(a.rect).toEqual(TOWN_BUS_STOPS.find((s) => s.id === a.id)!.rect);
    // 24 条过街一个没动：公司过街点仍只是 47 号软保留里的一个点（见文末「留给集成」）
    expect(TOWN_CROSSWALKS).toHaveLength(24);
  });

  it('停靠几何：东行车道中心 = 道路中心 + 43，上下车点分列同一门槛两边，3 个排队位在人行道上', () => {
    expect(BUS_STOP_GEOMETRY_48.laneDy).toBe(ROAD_CROSS_SECTION.main.vehicleHalf / 2);
    expect(BUS_STOP_GEOMETRY_48.laneDy).toBe(43);
    const all = busStopAnchors48();
    expect(all.map((s) => s.id)).toEqual(TOWN_BUS_STOPS.map((s) => s.id));
    for (const s of all) {
      const seed = BUS_STOP_SEEDS.find((it) => it.id === s.id)!;
      expect(s.roadCenterY, s.id).toBe(seed.roadCenterY);
      expect(s.laneY, s.id).toBe(seed.roadCenterY + 43);
      expect(s.stopS, s.id).toEqual({ x: seed.wait.x, y: seed.roadCenterY + 43 });
      expect(s.wait, s.id).toEqual({ x: seed.wait.x, y: seed.wait.y });
      const door = busDoorAt({ ...s.stopS, heading: 0 });
      expect(s.boarding, s.id).toEqual({ x: door.x - 13, y: seed.wait.y });
      expect(s.alight, s.id).toEqual({ x: door.x + 13, y: seed.wait.y });
      // 用离屏行人路线图验证整条走廊，单个可站格不能保证能从旁边走过去。
      for (const [from, to] of [[s.wait, s.boarding], [s.alight, s.wait]]) {
        const route = worldRoutePlanner.plan('town', from, to, 'npc_pedestrian');
        expect(route?.pts.at(-1), s.id).toEqual(to);
      }
      expect(s.queue.map((q) => [q.x, q.y]), s.id).toEqual([26, 52, 78].map((dx) => [seed.wait.x - dx, seed.wait.y]));
      // 停靠位在东行车道的车行面上；上 / 下车点在人行道靠路缘一侧，不在车道上；排队位 NPC 能站
      expect(network.isOnVehicle(s.stopS.x, s.stopS.y), `${s.id} 停靠位在车道上`).toBe(true);
      expect(s.stopS.y, `${s.id} 停靠位在中心线南侧（东行）`).toBeGreaterThan(s.roadCenterY);
      expect(network.isOnVehicle(s.stopS.x, s.stopS.y - 10), `${s.id} 车道上缘仍留出对向车道`).toBe(true);
      for (const pt of [s.boarding, s.alight]) {
        expect(network.isOnWalk(pt.x, pt.y), `${s.id} 上下车点在人行道上`).toBe(true);
        expect(network.isOnVehicle(pt.x, pt.y), `${s.id} 上下车点不在车道上`).toBe(false);
      }
      expect(s.boarding.x, s.id).toBeGreaterThan(door.x - BUS_VEHICLE.door.width / 2);
      expect(s.alight.x, s.id).toBeLessThan(door.x + BUS_VEHICLE.door.width / 2);
      for (const q of s.queue) {
        expect(network.isOnWalk(q.x, q.y), `${s.id} 排队位在人行道上`).toBe(true);
        expect(isPixelPassable(grid, q.x, q.y, pedMask), `${s.id} 排队位 NPC 可站`).toBe(true);
      }
      // 人行道净宽没被吃掉：等候点、排队位、上下车点各自所在的导航格都还能走
      expect(isPixelWalkableAt(s.wait.x, s.wait.y), `${s.id} 等候点玩家可走`).toBe(true);
    }
    // 车道偏移正好落在右侧车道的中心：车身（宽 58）停在停靠位时整辆车都在车行面里
    for (const s of all) {
      for (const dy of [-BUS_VEHICLE.width / 2, BUS_VEHICLE.width / 2]) {
        for (const dx of [-BUS_VEHICLE.length / 2, 0, BUS_VEHICLE.length / 2]) expect(network.isOnVehicle(s.stopS.x + dx, s.stopS.y + dy), `${s.id} 车身包络 (${s.stopS.x + dx},${s.stopS.y + dy})`).toBe(true);
      }
    }
    // 排队位是真实锚点：24 个，ID = bus_<站名>_queue_1..3，归属该站的站牌
    const queue = busQueueAnchors();
    expect(queue).toHaveLength(24);
    expect(new Set(queue.map((a) => a.id)).size).toBe(24);
    for (const a of queue) {
      expect(a.id).toMatch(/^bus_[a-z_]+_queue_[123]$/);
      expect(a.kind).toBe('activity');
      expect(props.byId(a.owner!)?.kind, a.id).toBe('town.bus_stop');
      expect(anchorById.get(a.id), `${a.id} 已在 townAnchors() 里`).toBeDefined();
    }
  });
});

function isPixelWalkableAt(x: number, y: number): boolean {
  const c = Math.floor(x / 20);
  const r = Math.floor(y / 20);
  return grid.walkable[r][c];
}

describe('48 号 §3.2：站务设施', () => {
  it('每站 1 站牌 + 1 双语线路牌 + 1 候车椅（2 座）+ 1 低矮雨棚；单线站线路牌一行、双线站（bus_market / bus_plaza）两行', () => {
    const count = (kind: string): number => props.byKind(kind as never).length;
    expect(count('town.bus_stop')).toBe(8);
    expect(count('town.bus_route_board')).toBe(8);
    expect(count('town.bus_shelter')).toBe(8);
    expect(props.byKind('town.bench').filter((b) => Boolean(b.busStopId))).toHaveLength(8);
    expect(stopFurniture).toHaveLength(24);
    expect(busStopFurniture48().map((p) => p.id)).toEqual(stopFurniture.map((p) => p.id));
    for (const s of TOWN_BUS_STOPS) {
      const short = s.id.replace(/^bus_/, '');
      const own = props.all.filter((p) => p.busStopId === s.id);
      expect(own.map((p) => p.kind).sort(), s.id).toEqual(['town.bench', 'town.bus_route_board', 'town.bus_shelter', 'town.bus_stop']);
      expect(own.map((p) => p.id).sort(), s.id).toEqual([`bus_stop_${short}`, `bus_stop_${short}_bench`, `bus_stop_${short}_board`, `bus_stop_${short}_shelter`]);
      expect(own.find((p) => p.kind === 'town.bus_stop')!.x, `${s.id} 黄牌在车头以外`).toBeGreaterThan(s.wait.x + BUS_VEHICLE.length / 2);
      // 线路牌写的是真正经过这一站的线路
      const routes = busRoutesAt(s.id);
      const board = own.find((p) => p.kind === 'town.bus_route_board')!;
      expect(routes.length, s.id).toBe(['bus_market', 'bus_plaza'].includes(s.id) ? 2 : 1);
      expect(board.variant, s.id).toBe(routes.length > 1 ? 1 : 0);
      const markup = renderTownPropInner(board);
      for (const r of routes) {
        expect(markup, `${s.id} 线路 ${r.id}`).toContain(`>${r.id.replace(/^bus_/, '')}</text>`);
        expect(markup, `${s.id} 线路名 ${r.en}`).toContain(r.en);
        expect(markup, `${s.id} 线路名 ${r.zh}`).toContain(r.zh);
        expect(markup, `${s.id} 线路色 ${r.id}`).toContain(`fill="${r.color}"`);
      }
      expect(markup).toContain('BUS ROUTES');
      expect(markup).toContain(`data-route-board="${s.id}"`);
      for (const other of BUS_ROUTE_SEEDS) if (!routes.includes(other)) expect(markup, `${s.id} 不写不经过的线路 ${other.en}`).not.toContain(other.en);
      expect(TOWN_BUS_STOPS.map((st) => busRoutesAt(st.id).length)).toEqual([1, 2, 2, 1, 1, 1, 1, 1]);
    }
    expect(new Set(props.all.map((p) => p.id)).size).toBe(props.all.length);
  });

  it('全部站务设施原位合法、没有被挪动：不占车道、不占人行净宽、不压别的景物，都在自己站的候车区里', () => {
    expect(props.transitAudit.filter((m) => m.id.startsWith('bus_stop_'))).toEqual([]);
    expect(props.issues).toEqual([]);
    for (const p of stopFurniture) {
      // 碰撞盒（有底座的取碰撞盒，细杆取脚点周围 12×12）；townPropNavRect 对细杆返回 null，所以这里兜一层
      const rect = townPropNavRect(p) ?? marker(p.x, p.y);
      const stop = TOWN_BUS_STOPS.find((it) => it.id === p.busStopId)!;
      expect(auditor.reason(rect, p.id, p.busStopId), `${p.id} 公共审计`).toBeNull();
      // 站在站牌土地里的设施必须声明所属站点才能放进去；在土地外侧设施带上的照常放
      if (rectsOverlap(rect, stop.rect, 4)) expect(String(auditor.reason(rect, p.id)), `${p.id} 不声明所属站点时不能站进站牌土地`).toContain(`inside bus reserve ${p.busStopId}`);
      else expect(auditor.reason(rect, p.id), `${p.id} 在站牌土地之外`).toBeNull();
      // 每件设施都贴着自己站的候车区：与站牌土地（外扩 8）相交
      expect(rectsOverlap(rect, { x: stop.rect.x - 8, y: stop.rect.y - 8, w: stop.rect.w + 16, h: stop.rect.h + 16 }), `${p.id} 贴着自己站的候车区`).toBe(true);
      // 碰撞盒（有底座的取碰撞盒，细杆取脚点周围 12×12）的四个角与中心都不在车道、斑马线和人行铺装上
      const box = p.solid ? { x: p.x + p.solid.x, y: p.y + p.solid.y, w: p.solid.w, h: p.solid.h } : marker(p.x, p.y);
      for (const [px, py] of [[box.x, box.y], [box.x + box.w, box.y], [box.x, box.y + box.h], [box.x + box.w, box.y + box.h], [box.x + box.w / 2, box.y + box.h / 2]]) {
        expect(network.isOnVehicle(px, py), `${p.id} (${px},${py}) 不在车道上`).toBe(false);
        expect(network.isOnCrosswalk(px, py), `${p.id} 不挡斑马线`).toBe(false);
        expect(network.isPedestrianSurface(px, py), `${p.id} (${px},${py}) 不占人行铺装`).toBe(false);
      }
      // 带 5 单位留白的导航盒也没有一点落在人行铺装上：人行道的可走宽度没有被吃掉
      for (const [px, py] of [[rect.x, rect.y], [rect.x + rect.w, rect.y + rect.h]]) expect(network.isPedestrianSurface(px, py), `${p.id} 导航盒 (${px},${py}) 不占人行铺装`).toBe(false);
      // 碰撞盒覆盖的导航格没有一格是人行铺装格：人行道的可走格没有被吃掉
      const s = TOWN_BUS_STOPS.find((it) => it.id === p.busStopId)!;
      expect(p.x, `${p.id} 在自己站的候车区里`).toBeGreaterThanOrEqual(s.rect.x - 70);
      expect(p.x, `${p.id} 在自己站的候车区里`).toBeLessThanOrEqual(s.rect.x + s.rect.w + 70);
      expect(p.y).toBeGreaterThan(s.rect.y - 20);
      for (let r = Math.floor(rect.y / 20); r <= Math.floor((rect.y + rect.h - 0.001) / 20); r++) {
        for (let c = Math.floor(rect.x / 20); c <= Math.floor((rect.x + rect.w - 0.001) / 20); c++) {
          expect(network.isPedCell((c + 0.5) * 20, (r + 0.5) * 20), `${p.id} 压到人行铺装格 (${c},${r})`).toBe(false);
        }
      }
      // 与别的景物不重叠（细杆之间、细杆与景物之间留 26，与审计器同一条规则）
      for (const o of props.upright) {
        if (o.id === p.id) continue;
        const other = townPropNavRect(o) ?? { x: o.x - 6, y: o.y - 6, w: 12, h: 12 };
        const thin = (rect.w <= 14 && rect.h <= 14) || (other.w <= 14 && other.h <= 14);
        expect(rectsOverlap(rect, other, thin ? 26 : 0), `${p.id} 与 ${o.id} 重叠`).toBe(false);
      }
      // 离路口与斑马线留出净空
      for (const c of network.crosswalks) expect(Math.hypot(c.x - p.x, c.y - p.y), `${p.id} 离过街点 ${c.id}`).toBeGreaterThan(60);
    }
  });

  it('候车椅：椅背朝南面向车道（rot 180），2 个座位在椅子里，接近点在人行道上且与人行路网连通；雨棚不挡住站着的人', () => {
    const benches = props.byKind('town.bench').filter((b) => Boolean(b.busStopId));
    expect(props.byKind('town.bench')).toHaveLength(22);
    for (const b of benches) {
      const s = TOWN_BUS_STOPS.find((it) => it.id === b.busStopId)!;
      expect(b.rot, b.id).toBe(180);
      expect(b.solid, b.id).toEqual({ x: -34, y: -6, w: 68, h: 18 });
      expect(b.y, b.id).toBe(s.rect.y + STOP_FURNITURE_DY_48.bench);
      expect(b.en, b.id).toBe('Bench');
      const approach = anchorById.get(`${b.id}_approach`)!;
      expect([approach.x, approach.y, approach.facing], b.id).toEqual([b.x, b.y - 34, 'down']);
      expect(approach.y, `${b.id} 接近点在候车椅北侧（人行道方向）`).toBeLessThan(b.y);
      expect(network.isOnWalk(approach.x, approach.y), `${b.id} 接近点在人行道上`).toBe(true);
      expect(isPixelPassable(grid, approach.x, approach.y, pedMask), `${b.id} 接近点 NPC 可站`).toBe(true);
      expect(findPathDetailed(grid, { x: anchorById.get('t_mayor')!.x, y: anchorById.get('t_mayor')!.y }, { x: approach.x, y: approach.y }, { mask: pedMask }).status, `${b.id} NPC 从广场可达`).not.toBe('unreachable');
      expect(findPathDetailed(grid, TOWN_DEFAULT_SPAWN, { x: approach.x, y: approach.y }).status, `${b.id} 玩家可达`).not.toBe('unreachable');
      for (const n of [1, 2]) {
        const seat = anchorById.get(`${b.id}_seat_${n}`)!;
        expect(seat, `${b.id} 座位 ${n}`).toBeDefined();
        expect([seat.x, seat.y, seat.facing, seat.kind], `${b.id} 座位 ${n}`).toEqual([b.x + (n === 1 ? -16 : 16), b.y + 4, 'up', 'seat']);
        expect(seat.y, `${b.id} 座位在椅面里`).toBeGreaterThan(b.y);
      }
      expect(renderTownPropInner(b), b.id).toContain('#twp_bench_north');
      expect(renderTownPropInner(b), b.id).not.toContain('rotate(180)');
      expect(townPropBounds(b)?.offsetY, b.id).toBeLessThan(-20);
      // 雨棚在候车椅正后方：只有后排立柱设碰撞，可见范围不盖到接近点
      const shelter = props.byId(b.id.replace('_bench', '_shelter'))!;
      expect([shelter.x, shelter.y], b.id).toEqual([b.x, s.rect.y + STOP_FURNITURE_DY_48.shelter]);
      expect(shelter.solid!.h, `${shelter.id} 只有一条矮立柱条设碰撞`).toBeLessThanOrEqual(8);
      const bounds = townPropBounds(shelter)!;
      expect(shelter.y + bounds.offsetY, `${shelter.id} 顶棚北缘在接近点南侧`).toBeGreaterThan(approach.y);
    }
    // 普通长椅（面朝南）的座位与接近点没有变
    const plain = props.byId('plaza_bench_w')!;
    expect(anchorById.get('plaza_bench_w_approach')).toMatchObject({ x: plain.x, y: plain.y + 34, facing: 'up' });
    expect(anchorById.get('plaza_bench_w_seat_1')).toMatchObject({ x: plain.x - 16, y: plain.y - 4, facing: 'down' });
  });

  it('八站把黄牌、线路图、雨棚和路灯留在车门与车身中心触区以外，候车点仍可点到', () => {
    for (const s of busStopAnchors48()) {
      const stop = TOWN_BUS_STOPS.find(item => item.id === s.id)!;
      const sign = props.byId(`bus_stop_${s.id.replace(/^bus_/, '')}`)!;
      expect([sign.x, sign.y], s.id).toEqual([s.wait.x + 168, stop.rect.y - 10]);
      expect(network.isPedestrianSurface(sign.x, sign.y), `${s.id} 站牌不占人行净宽`).toBe(false);
      expect(auditor.reason(marker(sign.x, sign.y), sign.id, sign.busStopId), s.id).toBeNull();
      const board = props.byId(`${sign.id}_board`)!;
      const shelter = props.byId(`${sign.id}_shelter`)!;
      const bench = props.byId(`${sign.id}_bench`)!;
      const face = (p: TownPropDef, pad = 0): Rect => {
        const b = townPropBounds(p)!;
        return { x: p.x + b.offsetX - pad, y: p.y + b.offsetY - pad, w: b.width + 2 * pad, h: b.height + 2 * pad };
      };
      const door = BUS_VEHICLE.door;
      const doorLeft = s.stopS.x + door.x - door.width / 2;
      expect(board.x, s.id).toBe(s.wait.x + 102);
      expect(face(board).x + face(board).w / 2, s.id).toBe(s.wait.x + 114);
      expect(renderTownPropInner(board), s.id).toContain(`data-route-board="${s.id}" transform="translate(12 0)"`);
      const doorBottom = s.stopS.y + BUS_VEHICLE.width / 2;
      const opening = { x: doorLeft, y: doorBottom - door.height, w: door.width, h: door.height };
      const centre = { x: s.stopS.x - 22, y: opening.y, w: 44, h: opening.h };
      const fixtures = [sign, board, shelter, bench];
      for (const p of fixtures) {
        const hit = face(p, 8);
        expect(rectsOverlap(hit, opening), `${p.id} 触区挡门`).toBe(false);
        expect(rectsOverlap(hit, centre), `${p.id} 触区挡车身中心`).toBe(false);
        for (const pt of [s.wait, s.boarding, s.alight, ...s.queue]) expect(inside(rectOf(pt, 0, 0), hit), `${p.id} 遮挡行人脚点`).toBe(false);
      }
      for (const p of [sign, board]) {
        const b = face(p);
        expect(b.x, p.id).toBeGreaterThanOrEqual(doorLeft + door.width + 11);
        const centreTap = { x: b.x + b.w / 2 - 11, y: b.y + 11, w: 22, h: 22 };
        expect(inside(centreTap, face(p, 8)), p.id).toBe(true);
        for (const other of fixtures) if (other !== p) expect(rectsOverlap(centreTap, face(other, 8)), `${p.id} 可点牌面`).toBe(false);
      }
      for (const light of props.byKind('town.street_lamp').filter(l => Math.abs(l.y - sign.y) < 20)) {
        for (const target of [opening, centre, face(sign), face(board), face(shelter)]) expect(rectsOverlap(face(light), target), `${s.id} 避开 ${light.id}`).toBe(false);
      }
    }
    expect(props.byId('lamp_south_residential_s_13')).toMatchObject({ x: 3782, y: 4303 });
  });
});

describe('48 号 §3.1：车库与行车道', () => {
  const yard: Rect = { x: BUS_DEPOT_SEED.x0, y: BUS_DEPOT_SEED.y0, w: BUS_DEPOT_SEED.x1 - BUS_DEPOT_SEED.x0, h: BUS_DEPOT_SEED.y1 - BUS_DEPOT_SEED.y0 };

  it('车库几何：4 个并排车位（82×266）、南侧 316 宽的通道、出入口在场地南边；场地在软保留内，不压建筑 / 树 / 站牌土地 / 预留地', () => {
    expect([yard.x, yard.y, yard.w, yard.h]).toEqual([3950, 3345, 480, 590]);
    expect([yard.x, yard.y, yard.w, yard.h]).toEqual([BUS_COMPANY_SOFT_RESERVE.depot.x, BUS_COMPANY_SOFT_RESERVE.depot.y, BUS_COMPANY_SOFT_RESERVE.depot.w, BUS_COMPANY_SOFT_RESERVE.depot.h]);
    expect(BUS_DEPOT_SEED.slots).toHaveLength(4);
    BUS_DEPOT_SEED.slots.forEach((slot, i) => {
      const bay: Rect = { x: slot.x - BUS_DEPOT_SEED.slotWidth / 2, y: slot.y - BUS_DEPOT_SEED.slotLength / 2, w: BUS_DEPOT_SEED.slotWidth, h: BUS_DEPOT_SEED.slotLength };
      expect(inside(bay, yard), `车位 ${i + 1} 在场地里`).toBe(true);
      expect([bay.w, bay.h], `车位 ${i + 1}`).toEqual([82, 266]);
      expect(bay.w - BUS_VEHICLE.width).toBeGreaterThanOrEqual(24);
      expect(bay.h - BUS_VEHICLE.length).toBeGreaterThanOrEqual(12);
      if (i > 0) expect(bay.x - (BUS_DEPOT_SEED.slots[i - 1].x + BUS_DEPOT_SEED.slotWidth / 2), `车位 ${i + 1} 与前一个之间有隔线`).toBeGreaterThanOrEqual(28);
      // 车头朝南停进车位：车身包络（长边沿 y）整辆在车位里
      for (const dx of [-BUS_VEHICLE.width / 2, BUS_VEHICLE.width / 2]) for (const dy of [-BUS_VEHICLE.length / 2, BUS_VEHICLE.length / 2]) {
        expect(inside(rectOf({ x: slot.x + dx, y: slot.y + dy }, 0, 0), bay), `车位 ${i + 1} 包住车身 (${slot.x + dx},${slot.y + dy})`).toBe(true);
      }
    });
    // 通道：车位南缘到场地南边，保留长车调头空间
    const aisleTop = BUS_DEPOT_SEED.slots[0].y + BUS_DEPOT_SEED.slotLength / 2;
    expect(aisleTop).toBe(3619);
    expect(yard.y + yard.h - aisleTop).toBe(316);
    expect(BUS_DEPOT_SEED.aisleY).toBeGreaterThan(aisleTop + BUS_VEHICLE.width / 2);
    expect(BUS_DEPOT_SEED.aisleY).toBeLessThan(yard.y + yard.h - BUS_VEHICLE.width / 2);
    // 出入口：场地南边正中偏东，正对车位的中间
    expect([BUS_DEPOT_SEED.gate.x, BUS_DEPOT_SEED.gate.y]).toEqual([4210, 3935]);
    expect(BUS_DEPOT_SEED.gate.y + BUS_VEHICLE.length / 2).toBeLessThan(BUS_DEPOT_DRIVEWAY.y + BUS_DEPOT_DRIVEWAY.h);
    expect(BUS_DEPOT_SEED.gate.x).toBeGreaterThan(BUS_DEPOT_SEED.slots[1].x);
    expect(BUS_DEPOT_SEED.gate.x).toBeLessThan(BUS_DEPOT_SEED.slots[2].x);
    expect(BUS_DEPOT_SEED.gate.x).toBeGreaterThan(BUS_COMPANY_SOFT_RESERVE.entrance.x);
    expect(BUS_DEPOT_SEED.gate.x).toBeLessThan(BUS_COMPANY_SOFT_RESERVE.entrance.x + BUS_COMPANY_SOFT_RESERVE.entrance.w);
    // 不压任何东西
    for (const b of TOWN_BUILDINGS) expect(rectsOverlap(yard, { x: b.x, y: b.top, w: b.width, h: b.height }), `车库不压 ${b.id}`).toBe(false);
    for (const t of allTrees) expect(rectsOverlap(yard, { x: t.x - 7, y: t.y - 6, w: 14, h: 10 }), `车库不压树 ${t.id}`).toBe(false);
    for (const a of TOWN_BUS_STOP_AREAS_48) expect(rectsOverlap(yard, a.rect), `车库不压 ${a.id}`).toBe(false);
    for (const lot of TOWN_RESERVED_LOTS) expect(rectsOverlap(yard, lot)).toBe(false);
    for (const y of [yard.y, yard.y + yard.h / 2, yard.y + yard.h]) for (let x = yard.x; x <= yard.x + yard.w; x += 20) {
      expect(network.isOnVehicle(x, y), `场地 (${x}, ${y}) 不在车道上`).toBe(false);
      expect(network.isPedestrianSurface(x, y), `场地 (${x}, ${y}) 不占人行铺装`).toBe(false);
    }
  });

  it('行车道：从场地南边铺到车行面（宽 160，中心对准出入口），穿过人行道；不在站牌土地里', () => {
    expect([BUS_DEPOT_DRIVEWAY.x, BUS_DEPOT_DRIVEWAY.y, BUS_DEPOT_DRIVEWAY.w]).toEqual([4130, 3935, 160]);
    expect(BUS_DEPOT_DRIVEWAY.x + BUS_DEPOT_DRIVEWAY.w / 2).toBe(BUS_DEPOT_SEED.gate.x);
    expect(BUS_DEPOT_DRIVEWAY.y + BUS_DEPOT_DRIVEWAY.h).toBe(SOUTH_RESIDENTIAL_Y - ROAD_CROSS_SECTION.main.vehicleHalf);
    expect(BUS_DEPOT_DRIVEWAY.h).toBe(129);
    expect(network.isOnVehicle(BUS_DEPOT_SEED.gate.x, BUS_DEPOT_DRIVEWAY.y + BUS_DEPOT_DRIVEWAY.h + 2)).toBe(true);
    expect(network.isOnWalk(BUS_DEPOT_SEED.gate.x, BUS_DEPOT_DRIVEWAY.y + BUS_DEPOT_DRIVEWAY.h - 20), '行车道穿过人行道那一段仍是人行铺装').toBe(true);
    expect(inside(BUS_DEPOT_DRIVEWAY, BUS_COMPANY_SOFT_RESERVE.entrance)).toBe(true);
    for (const a of TOWN_BUS_STOP_AREAS_48) expect(rectsOverlap(BUS_DEPOT_DRIVEWAY, a.rect), `行车道不压 ${a.id}`).toBe(false);
  });

  it('PropAuditor 拒绝车库、公司地块、出入口走廊、行车道与全部 8 个站牌土地（站务设施除外）；其它位置照常能放', () => {
    const why = (x: number, y: number, own?: string): string | null => auditor.reason(marker(x, y), `probe_${x}_${y}`, own);
    expect(why(4185, 3750)).toMatch(/bus depot/);
    expect(why(3960, 3355)).toMatch(/bus depot/);
    expect(why(3960, 3590)).toMatch(/bus depot/);
    expect(why(4410, 3925)).toMatch(/bus depot/);
    expect(why(BUS_DEPOT_SEED.gate.x, BUS_DEPOT_SEED.gate.y)).toMatch(/bus depot/);
    expect(why(BUS_DEPOT_SEED.gate.x, BUS_DEPOT_SEED.gate.y + 8)).toMatch(/depot vehicle entrance/);
    expect(why(4210, 4040)).toMatch(/depot vehicle entrance|depot driveway/);
    expect(why(3500, 3700)).toMatch(/bus company lot/);
    expect(why(3210, 3920)).toMatch(/bus company lot/);
    expect(why(3910, 3600)).toMatch(/bus company lot/);
    for (const s of TOWN_BUS_STOPS) {
      const cx = s.rect.x + s.rect.w / 2;
      const cy = s.rect.y + s.rect.h / 2;
      expect(why(cx, cy), s.id).toBe(`inside bus reserve ${s.id}`);
      expect(why(cx, cy, s.id), `${s.id} 自己的站务设施可以站进来`).toBeNull();
      expect(why(cx, cy, s.id === 'bus_magic' ? 'bus_market' : 'bus_magic'), `${s.id} 别的站的设施不能站进来`).toBe(`inside bus reserve ${s.id}`);
    }
    // 对照：这些区域之外、不在路面上的位置照常能放
    expect(why(4440, 3940)).toBeNull();
    expect(why(3300, 3975)).toBeNull();
    // 原来立在行车道里的那盏路灯已被审计器挪到走廊西侧；它的老位置现在放不下
    const lamp = props.byId('lamp_south_residential_n_13')!;
    expect([lamp.x, lamp.y]).toEqual([4090, 3997]);
    expect(why(4170, 3997)).toMatch(/depot vehicle entrance|depot driveway/);
    expect(why(4130, 3997)).toMatch(/depot vehicle entrance|depot driveway/);
    expect(why(4090, 3997)).toBeNull();
  });

  it('车库里没有景物：全部立体景物（树、路灯、长椅……）都不在公司地块、车库、出入口走廊与行车道里', () => {
    const zones: ReadonlyArray<readonly [string, Rect]> = [
      ['公司地块', BUS_COMPANY_SOFT_RESERVE.building],
      ['车库', BUS_COMPANY_SOFT_RESERVE.depot],
      ['出入口走廊', BUS_COMPANY_SOFT_RESERVE.entrance],
      ['行车道', BUS_DEPOT_DRIVEWAY],
    ];
    for (const p of props.all) {
      if (p.kind === 'town.doorplate' || p.kind === 'town.grass_cluster') continue;
      const rect = townPropNavRect(p) ?? marker(p.x, p.y);
      for (const [name, zone] of zones) expect(rectsOverlap(rect, zone), `${p.id} (${p.kind}) 不在${name}里`).toBe(false);
    }
    // 固定草花丛是平面装饰，落在车库里的这一簇由室外车场沥青层完全盖住。
    const tufts = props.byKind('town.grass_cluster').filter((g) => zones.some(([, zone]) => rectsOverlap(marker(g.x, g.y), zone)));
    expect(tufts.map((g) => `${g.id}@(${g.x},${g.y})`)).toEqual(['grass_94@(4267,3583)']);
  });

  it('车库地面美术：4 个车位与车位号、通道虚线、出入口标线、行车道与安全灯灯杆；全部取自车库种子', () => {
    const markup = busDepotGroundMarkup();
    expect(markup).toContain('data-bus-depot="true"');
    for (let i = 0; i < 4; i++) {
      expect(markup).toContain(`data-depot-slot="${i}"`);
      const slot = BUS_DEPOT_SEED.slots[i];
      const left = slot.x - BUS_DEPOT_SEED.slotWidth / 2;
      const top = slot.y - BUS_DEPOT_SEED.slotLength / 2;
      expect(markup, `车位 ${i + 1} 的三条边线`).toContain(`M${left} ${top + BUS_DEPOT_SEED.slotLength}V${top}H${left + BUS_DEPOT_SEED.slotWidth}V${top + BUS_DEPOT_SEED.slotLength}`);
      expect(markup, `车位 ${i + 1} 的停车虚线等同实际车身投影`).toContain(`x="${slot.x - BUS_VEHICLE.width / 2}" y="${slot.y - BUS_VEHICLE.length / 2}" width="${BUS_VEHICLE.width}" height="${BUS_VEHICLE.length}"`);
      expect(markup).toContain(`data-artwork-text="true">${i + 1}</text>`);
    }
    expect(markup).toContain('BUS DEPOT · 公交车库');
    expect(markup).toContain(` ${BUS_DEPOT_SEED.aisleY}h13`);
    expect(markup).toContain('data-depot-lamp="true"');
    expect(markup).toContain(`width="${BUS_DEPOT_DRIVEWAY.w}" height="${BUS_DEPOT_DRIVEWAY.h + 4}"`);
    expect(markup).toContain(`x="${BUS_DEPOT_DRIVEWAY.x}"`);
    // 行车道穿过人行道那两条黄线落在路缘带上（由横断面算出来，不是写死的坐标）
    const section = ROAD_CROSS_SECTION.main;
    expect(markup).toContain(`M${BUS_DEPOT_DRIVEWAY.x} ${SOUTH_RESIDENTIAL_Y - section.vehicleHalf - section.curb - section.sidewalk}h${BUS_DEPOT_DRIVEWAY.w}M${BUS_DEPOT_DRIVEWAY.x} ${SOUTH_RESIDENTIAL_Y - section.vehicleHalf - section.curb}h${BUS_DEPOT_DRIVEWAY.w}`);
    expect(noFilter.test(markup), '车库地面没有滤镜').toBe(false);
    expect(busDepotGroundMarkup()).toBe(markup);
    // 公交公司 / 车库的夜间灯光：员工门门口灯、两盏入口壁灯、车库安全灯的光池与亮灯面
    const lights = busCompanyLightMarkup();
    expect(lights.match(/class="tw-door-glow"/g)).toHaveLength(3);
    expect(lights).toContain(`class="tw-door-glow" cx="3770" cy="${3935 - 138 - 12}"`);
    expect(lights).toContain(`class="tw-door-glow" cx="3528" cy="${3935 - 150 - 43}"`);
    expect(lights).toContain(`class="tw-door-glow" cx="3770" cy="${3935 - 138 - 43}"`);
    expect(lights.match(/class="tw-depot-glow"/g)).toHaveLength(2);
    expect(lights).toContain('url(#twp_glow)');
    expect(noFilter.test(lights), '灯光没有滤镜').toBe(false);
  });

  it('候车地面：8 块，跟在落位后的雨棚与线路牌脚下；不压人行道', () => {
    const markup = busStopPadMarkup();
    expect(markup.match(/class="twg-bus-pad"/g)).toHaveLength(8);
    for (const s of props.byKind('town.bus_shelter')) {
      expect(markup).toContain(`data-bus-pad="${s.busStopId}"`);
      expect(markup).toContain(`<rect x="${s.x - 66}" y="${s.y - 52}" width="132" height="58"`);
      expect(s.y - 52, `${s.id} 候车地面不压人行道`).toBeGreaterThanOrEqual(TOWN_BUS_STOPS.find((it) => it.id === s.busStopId)!.rect.y - 20);
    }
    expect(noFilter.test(markup)).toBe(false);
  });
});

describe('48 号 §8：32 组公园景观灯', () => {
  const byKind = (kind: string): TownPropDef[] => parkLamps.filter((p) => p.kind === kind);

  it('数量 8 / 6 / 4 / 8 / 6 = 32，ID 与种子一一对应；蘑菇灯 / 星星灯有底座，树上串灯绑在四棵锚定树，喷泉 / 荷花灯只有水面视觉', () => {
    expect(parkLamps).toHaveLength(32);
    expect(byKind('park.mushroom_lamp')).toHaveLength(8);
    expect(byKind('park.star_lamp')).toHaveLength(6);
    expect(byKind('park.tree_string')).toHaveLength(4);
    expect(byKind('park.fountain_light')).toHaveLength(8);
    expect(byKind('park.lotus_light')).toHaveLength(6);
    expect(TOWN_PARK_LAMP_SEEDS).toHaveLength(32);
    expect(parkLamps.map((p) => p.id)).toEqual(TOWN_PARK_LAMP_SEEDS.map((l) => l.id));
    expect(new Set(parkLamps.map((p) => p.id)).size).toBe(32);
    for (const p of parkLamps) {
      expect(p.kind, p.id).toBe(TOWN_PARK_LAMP_SEEDS.find((l) => l.id === p.id)!.assetId);
      expect(p.en, p.id).toBeTruthy();
      expect(p.zh, p.id).toBeTruthy();
    }
    // 蘑菇灯 / 星星灯：参与深度排序、有底座碰撞；树上串灯：无碰撞、脚点在树干南侧 2；水面灯：归入平面层
    for (const p of [...byKind('park.mushroom_lamp'), ...byKind('park.star_lamp')]) {
      expect(props.upright, p.id).toContain(p);
      expect(p.solid, p.id).toEqual({ x: -8, y: -5, w: 16, h: 9 });
      expect(props.flat, p.id).not.toContain(p);
    }
    expect(byKind('park.mushroom_lamp').map((p) => p.variant)).toEqual([0, 1, 2, 0, 1, 2, 0, 1]);
    expect(byKind('park.star_lamp').map((p) => p.variant)).toEqual([0, 1, 0, 1, 0, 1]);
    expect(byKind('park.tree_string').map((p) => p.treeId)).toEqual([...TOWN_STRING_LIGHT_TREE_IDS]);
    for (const p of byKind('park.tree_string')) {
      const tree = props.byId(p.treeId!)!;
      expect([p.x, p.y], p.id).toEqual([tree.x, tree.y + 2]);
      expect(p.solid, p.id).toBeUndefined();
      expect(props.upright, p.id).toContain(p);
      expect(tree.anchorLocked, `${p.id} 绑定的是锚定树 ${tree.id}`).toBe(true);
      // 发光位置 = 树冠中心，灯珠都在树冠里
      const at = parkLampLightPos(p);
      const crown = treeCrownCircle(tree);
      expect([at.x, at.y], p.id).toEqual([tree.x + crown.cx, tree.y + crown.cy]);
      for (const [bx, by] of TREE_STRING_BULBS) expect(Math.hypot(bx, by), `${p.id} 灯珠在树冠里`).toBeLessThan(crown.r);
    }
    for (const p of [...byKind('park.fountain_light'), ...byKind('park.lotus_light')]) {
      expect(props.flat, p.id).toContain(p);
      expect(props.upright, p.id).not.toContain(p);
      expect(p.solid, p.id).toBeUndefined();
      expect(TOWN_PARK_LAMP_SEEDS.find((l) => l.id === p.id)!.waterOnly, p.id).toBe(true);
      expect([p.x, p.y], p.id).toEqual([TOWN_PARK_LAMP_SEEDS.find((l) => l.id === p.id)!.x, TOWN_PARK_LAMP_SEEDS.find((l) => l.id === p.id)!.y]);
    }
    expect(parkLamps.every((p) => !p.kind.includes('vehicle') && !p.kind.includes('cart'))).toBe(true);
  });

  it('落位后的净空复核 0 违规：树干离灯座 ≥ 36、光晕不被树冠完全盖住；锚定树一格没动', () => {
    expect(TREE_LAMP_MIN_CLEARANCE).toBe(36);
    expect(LAMP_HALO_RADIUS).toBe(60);
    const lights = townParkLampLights(parkLamps);
    expect(lights).toHaveLength(32);
    expect(auditTreeLampClearance(allTrees, lights)).toEqual([]);
    expect(props.issues).toEqual([]);
    // 每一盏灯的发光位置确实取自落位后的实例（被挪过的灯，种子坐标已经不作数）
    for (const l of lights) {
      const p = props.byId(l.id)!;
      const at = parkLampLightPos(p);
      expect([l.x, l.y], l.id).toEqual([at.x, at.y]);
      expect(l.treeId, l.id).toBe(p.treeId);
    }
    const moved = props.transitAudit.filter((m) => m.id.startsWith('lamp48_'));
    for (const m of moved) {
      const seed = TOWN_PARK_LAMP_SEEDS.find((l) => l.id === m.id)!;
      expect(m.from, m.id).toEqual({ x: seed.x, y: seed.y });
      expect([props.byId(m.id)!.x, props.byId(m.id)!.y], m.id).toEqual([m.to.x, m.to.y]);
      expect(m.distance, m.id).toBeGreaterThan(0);
      expect(m.distance, m.id).toBeLessThanOrEqual(80);
      expect(m.reason, m.id).toBe('blocks the pedestrian pavement');
    }
    // 挪的只是压到公园小径 / 广场连接道的灯：种子本来就在铺装上的 6 盏；原位合法的 8 盏没动
    expect(moved.map((m) => m.id).sort()).toEqual(['lamp48_mushroom_03', 'lamp48_mushroom_04', 'lamp48_star_01', 'lamp48_star_02', 'lamp48_star_03', 'lamp48_star_04']);
    for (const p of [...byKind('park.mushroom_lamp'), ...byKind('park.star_lamp')]) {
      expect(auditor.reason(auditor.rectOf(p), p.id), `${p.id} 公共审计`).toBeNull();
      expect(network.isPedestrianSurface(p.x, p.y), `${p.id} 不占人行铺装`).toBe(false);
      expect(network.isOnVehicle(p.x, p.y), `${p.id} 不在车道上`).toBe(false);
      expect(Math.hypot(p.x - TOWN_PARK_LAMP_SEEDS.find((l) => l.id === p.id)!.x, p.y - TOWN_PARK_LAMP_SEEDS.find((l) => l.id === p.id)!.y), `${p.id} 离种子不超过 80`).toBeLessThanOrEqual(80);
    }
    for (const [id, x, y] of [['plaza_shade_ne', 2015, 1153], ['plaza_shade_se', 2177, 1545], ['garden_shade_2', 706, 1810], ['garden_shade_6', 1604, 1904]] as const) {
      expect([props.byId(id)!.x, props.byId(id)!.y], id).toEqual([x, y]);
    }
    expect(props.audit.some((m) => TOWN_STRING_LIGHT_TREE_IDS.some((id) => m.id === id))).toBe(false);
    expect(props.treeAudit.some((m) => TOWN_STRING_LIGHT_TREE_IDS.some((id) => m.id === id))).toBe(false);
  });

  it('美术：每盏灯都有标记；灯光层是复用的渐变 + 低透明度光晕，没有滤镜；亮度只走 --tw-park / --tw-park-late', () => {
    for (const p of parkLamps) {
      const inner = renderTownPropInner(p);
      expect(typeof inner, p.id).toBe('string');
      if (p.kind === 'park.mushroom_lamp') expect(inner, p.id).toBe(`<use href="#twp_mushroom_${p.variant}"/>`);
      else if (p.kind === 'park.star_lamp') expect(inner, p.id).toBe(`<use href="#twp_star_${p.variant}"/>`);
      else if (p.kind === 'park.tree_string') {
        expect(inner, p.id).toContain('class="tw-canopy twp-tree-string"');
        expect(inner.split('<circle').length - 1, `${p.id} 4 颗灯珠 + 4 个高光`).toBe(8);
      } else expect(inner, `${p.id} 水面灯在 y 排序层不画`).toBe('');
      expect(noFilter.test(inner), `${p.id} 没有滤镜`).toBe(false);
      // 有美术的灯有屏外裁剪用的可见范围；水面灯不在 y 排序层，没有
      if (p.kind === 'park.fountain_light' || p.kind === 'park.lotus_light') expect(townPropBounds(p), p.id).toBeNull();
      else expect(townPropBounds(p), p.id).not.toBeNull();
    }
    const symbols = townPropSymbols();
    for (const id of ['twp_mushroom_0', 'twp_mushroom_1', 'twp_mushroom_2', 'twp_star_0', 'twp_star_1', 'twp_route_board', 'twp_bus_shelter']) expect(symbols, id).toContain(`<g id="${id}">`);
    expect(symbols).toContain(busArtSymbols());
    for (const id of ['twp_park_cream', 'twp_park_pink', 'twp_park_cyan', 'twp_park_gold', 'twp_park_warm', 'twp_bus_beam', 'twp_bus_glow_red', 'twp_bus_glow_warm']) {
      expect(symbols, id).toContain(`<radialGradient id="${id}"`);
    }
    const markup = townParkLightLayerMarkup();
    expect(noFilter.test(markup), '公园灯光层没有滤镜').toBe(false);
    expect(townParkLightLayerMarkup()).toBe(markup);
    expect(markup).toContain('class="tw-park-lights"');
    // 32 组灯各带 data-park-lamp，按类型的个数：蘑菇 8×2、星 6×2、串灯 4×5、喷泉 8、荷花 6
    expect(new Set([...markup.matchAll(/data-park-lamp="([^"]+)"/g)].map((m) => m[1])).size).toBe(32);
    expect(markup.match(/data-park-kind="mushroom"/g)).toHaveLength(16);
    expect(markup.match(/data-park-kind="star"/g)).toHaveLength(12);
    expect(markup.match(/data-park-kind="tree_string"/g)).toHaveLength(20);
    expect(markup.match(/data-park-kind="fountain"/g)).toHaveLength(8);
    expect(markup.match(/data-park-kind="lotus"/g)).toHaveLength(6);
    expect(markup.match(/class="tw-park-glow"/g)).toHaveLength(62);
    // 水面灯的灯体（喷泉灯珠 8 + 荷花 6）白天也画
    expect(markup.match(/class="tw-park-lamp-body"/g)).toHaveLength(14);
    // 光晕的坐标就是落位后的发光位置
    for (const p of [...byKind('park.mushroom_lamp'), ...byKind('park.star_lamp')]) {
      const at = parkLampLightPos(p);
      expect(markup, p.id).toContain(`data-park-lamp="${p.id}" cx="${at.x}" cy="${at.y - 4}"`);
    }
    for (const p of byKind('park.tree_string')) {
      const at = parkLampLightPos(p);
      for (const [bx, by] of TREE_STRING_BULBS) expect(markup, `${p.id} 灯珠光晕 (${bx},${by})`).toContain(`data-park-lamp="${p.id}" cx="${Math.round((at.x + bx) * 10) / 10}" cy="${Math.round((at.y + by) * 10) / 10}" r="13"`);
    }
    // 每个填充都是渐变，渐变都在 busArtSymbols() 里定义
    const fills = [...markup.matchAll(/fill="url\(#([^)]+)\)"/g)].map((m) => m[1]);
    expect(fills.length).toBeGreaterThan(60);
    expect(fills.every((id) => busArtSymbols().includes(`<radialGradient id="${id}"`))).toBe(true);
    // 每个光晕都是渐变填充（光晕数 = 渐变引用数），没有用纯色低透明度冒充光晕的
    expect(fills).toHaveLength(markup.match(/class="tw-park-glow"/g)!.length);
    const css = readFileSync(new URL('../../../src/styles/bus_company/bus.css', import.meta.url), 'utf8');
    expect(css).toMatch(/\.tw-park-glow\s*\{\s*opacity:\s*var\(--tw-park, 0\);/);
    for (const kind of ['mushroom', 'star', 'tree_string', 'fountain', 'lotus']) expect(css, kind).toContain(`[data-park-kind="${kind}"]`);
    expect(css).toContain('var(--tw-park-late, 0) * 0.65');
    expect(css).toContain('var(--tw-park-late, 0) * 0.7');
    expect(css).not.toMatch(/animation|transition|filter/);
  });
});

describe('48 号 §4.2：公交车美术', () => {
  const base = { color: '#80C9B3', routeId: 'bus_1' as const, doorOpen: false, braking: false, lights: 'off' as BusLights };
  const part = (svg: string, name: string): string => {
    const m = new RegExp(`<g[^>]*data-bus-part="${name}"[^>]*>`).exec(svg);
    expect(m, `车灯组 ${name}`).not.toBeNull();
    return m![0];
  };
  const attr = (tag: string, name: string): string => new RegExp(` ${name}="([^"]*)"`).exec(tag)![1];

  const east = BUS_VIEW_POSES[0];
  it('东行车身与物理车体、轮轴和车灯共用投影，右侧单门双扇对齐站台', () => {
    const svg = renderBusInner(base);
    expect(svg).toContain('data-view="E"');
    expect([BUS_VEHICLE.length, BUS_VEHICLE.width, BUS_VEHICLE.height]).toEqual([254, 58, 150]);
    expect(east.bounds.width).toBeGreaterThanOrEqual(BUS_VEHICLE.length);
    expect(east.bounds.height).toBeGreaterThan(BUS_VEHICLE.height);
    expect(east.bounds.offsetY + east.bounds.height).toBe(east.ground);
    for (const name of ['roof', 'underbody', 'wheel-arches', 'street-shadow', 'windshield']) expect(part(svg, name)).toBeTruthy();
    expect(svg).toContain(`data-bus-route="bus_1"`);
    expect(BUS_ART.halfLength).toBe(BUS_VEHICLE.length / 2);
    expect(BUS_ART.halfWidth).toBe(BUS_VEHICLE.width / 2);
    expect(Number(attr(part(svg, 'headlights'), 'data-x'))).toBe(east.head[0].x);
    for (const name of ['taillights', 'brakelights']) expect(Number(attr(part(svg, name), 'data-x'))).toBe(east.tail[0].x);
    expect(svg.match(/data-bus-part="door"/g)).toHaveLength(1);
    expect(svg.match(/data-bus-leaf=/g)).toHaveLength(2);
    expect(east.door).toEqual({ ...BUS_VEHICLE.door, y: BUS_VEHICLE.width / 2 - 6, far: false });
    for (const field of ['x', 'y', 'width', 'height'] as const)
      expect(Number(attr(part(svg, 'door'), 'data-' + field))).toBe(east.door[field]);
    // 车灯和门都在车身包络里或紧贴车头 / 车尾；没有任何一盏灯越到另一头
    expect(Number(attr(part(svg, 'headlights'), 'data-x'))).toBeGreaterThan(0);
    expect(Number(attr(part(svg, 'taillights'), 'data-x'))).toBeLessThan(0);
    for (const name of ['headlights', 'taillights', 'brakelights']) for (const y of attr(part(svg, name), 'data-y').split(' ').map(Number)) expect(Math.abs(y), `${name} data-y`).toBeLessThanOrEqual(BUS_VEHICLE.width / 2);
    // 车轮、车窗、挡风玻璃、线路号
    expect(part(svg, 'wheels')).toBeTruthy();
    expect(svg.match(/data-window="\d"/g)).toHaveLength(4);
    expect(svg).toContain('data-window="driver"');
    expect(svg).toContain('data-artwork-text="true" dominant-baseline="central">1</text>');
    expect(renderBusInner({ ...base, routeId: 'bus_2' })).toContain('data-artwork-text="true" dominant-baseline="central">2</text>');
    expect(renderBusInner({ ...base, color: '#F4B781' })).toContain('fill="#F4B781" stroke=');
    expect(svg).toContain('url(#twp_bus_beam)');
    expect(busArtSymbols()).toContain('<radialGradient id="twp_bus_beam"');
  });

  it('前灯 / 尾灯跟着 lights（off 0 → dusk 0.65 / 0.6 → night 1）；刹车灯只跟 braking、门灯只跟 doorOpen，三者互不相干', () => {
    for (const lights of ['off', 'dusk', 'night'] as const) {
      for (const braking of [false, true]) {
        for (const doorOpen of [false, true]) {
          const svg = renderBusInner({ ...base, lights, braking, doorOpen });
          const label = `${lights} braking=${braking} door=${doorOpen}`;
          const opacity = (name: string): number => Number(attr(part(svg, name), 'opacity'));
          expect(opacity('headlights'), `前灯 ${label}`).toBe(BUS_ART.headOpacity[lights]);
          expect(opacity('taillights'), `尾灯 ${label}`).toBe(BUS_ART.tailOpacity[lights]);
          expect(opacity('brakelights'), `刹车灯 ${label}`).toBe(braking ? 1 : 0);
          expect(opacity('doorlight'), `门灯 ${label}`).toBe(doorOpen ? 1 : 0);
          // 车灯始终绑在局部坐标上：不管什么状态，前灯都在车头、尾灯在车尾、门在右侧，从不镜像
          expect(Number(attr(part(svg, 'headlights'), 'data-x')), label).toBe(east.head[0].x);
          expect(Number(attr(part(svg, 'taillights'), 'data-x')), label).toBe(east.tail[0].x);
          expect([...svg.matchAll(/data-bus-part="door" data-x="(-?[\d.]+)" data-y="([\d.]+)"/g)].map((m) => [Number(m[1]), Number(m[2])]), label).toEqual([[east.door.x, east.door.y]]);
          expect(noFilter.test(svg), `${label} 没有滤镜`).toBe(false);
        }
      }
    }
    expect(BUS_ART.headOpacity.dusk).toBeGreaterThanOrEqual(0.65);
    // 白天踩刹车：刹车灯照样亮，前 / 尾灯不亮
    const dayBrake = renderBusInner({ ...base, braking: true });
    expect(attr(part(dayBrake, 'brakelights'), 'opacity')).toBe('1');
    expect(attr(part(dayBrake, 'headlights'), 'opacity')).toBe('0');
    // 开门：门洞露出来、门灯亮
    const open = renderBusInner({ ...base, doorOpen: true });
    expect(open).toContain('data-bus-part="steps" opacity="1"');
    expect(baseSvgClosed()).toContain('data-bus-part="steps" opacity="0"');
    function baseSvgClosed(): string {
      return renderBusInner(base);
    }
  });
});

describe('既有景物守恒：48 号只动了什么', () => {
  const signature = (list: readonly TownPropDef[]): number => hashSeed(list.map((p) => `${p.id}:${p.kind}:${p.x}:${p.y}:${p.variant ?? ''}`).join(';'));
  const is47 = (p: TownPropDef): boolean => p.id.startsWith('tree47_');
  const is48 = (p: TownPropDef): boolean => isParkLamp(p) || p.kind === 'town.bus_route_board' || p.kind === 'town.bus_shelter' || (p.kind === 'town.bench' && Boolean(p.busStopId)) || p.id === 'bus_stop_company' || p.id === 'sign_bus_company';
  /** 47 号 48 棵新树的签名：48 号的设施与灯都排在它们之后落位，逐棵不动（值在 HEAD 13fb1caf 的代码上算出，并逐棵对拍过坐标） */
  const TREE47_SIGNATURE = 2241955488;
  /** 48 号让位的两盏 43 号路灯：[id, 原 x, 原 y, 现 x, 现 y, 原因]（原坐标抄自改动前的 git HEAD 13fb1caf） */
  const MOVED_LAMPS: ReadonlyArray<readonly [string, number, number, number, number, string]> = [
    ['lamp_south_residential_n_13', 4170, 3997, 4090, 3997, '让出加宽后的车库行车道'],
    ['lamp_south_residential_s_13', 3650, 4303, 3782, 4303, '让出公司站的黄牌和线路牌'],
  ];
  /** 改动前 south_home 分区 12 簇草花丛的坐标（git HEAD 13fb1caf）；第一簇 (3630,3709) 落在现在的公交公司楼里 */  const HEAD_SOUTH_HOME_GRASS: ReadonlyArray<readonly [number, number]> = [[4006, 4472], [1897, 4369], [1948, 4689], [3630, 3709], [3019, 3910], [2526, 4900], [3009, 4827], [3242, 4811], [2060, 3850], [1066, 4513], [1892, 4893], [3072, 4714]];

  it('按逐件核准的位置对照 HEAD 13fb1caf，保留所有未调整景物的 ID / 种类 / 坐标 / 变体', () => {
    // 立体景物：原 480 件（不含 47 号新树与那两盏路灯）签名不变；在 HEAD 的代码上算出的同一个签名是 188916035
    const moved = new Set(MOVED_LAMPS.map(([id]) => id));
    const pre48 = beforeExtraApartments(props.upright.filter((p) => !is47(p) && !is48(p) && !moved.has(p.id)));
    expect(pre48).toHaveLength(480);
    expect(signature(pre48)).toBe(188916035);
    // 47 号的 48 棵新树逐棵没动（它们的落位发生在 48 号之前，48 号的设施与灯都让开它们）
    expect(props.upright.filter(is47)).toHaveLength(48);
    expect(signature(props.upright.filter(is47))).toBe(TREE47_SIGNATURE);
    // 草花丛：south_home 分区（grass_73..84）以外的 124 簇签名不变
    const numbered = (p: TownPropDef): boolean => /^grass_\d+$/.test(p.id);
    const zone = (p: TownPropDef): boolean => numbered(p) && Number(p.id.slice(6)) >= 73 && Number(p.id.slice(6)) <= 84;
    const grass = props.byKind('town.grass_cluster');
    expect(grass).toHaveLength(136);
    expect(signature(grass.filter((p) => !zone(p)))).toBe(344267520);
    // south_home 的 12 簇：原来落在公司楼里的那一簇没有了（取样时避开建筑），其余 11 簇位置照旧，末尾补采 1 簇
    const now = grass.filter(zone).map((p) => [p.x, p.y] as const);
    expect(now).toHaveLength(12);
    const ptKey = ([x, y]: readonly [number, number]): string => `${x},${y}`;
    expect(now.map(ptKey).sort()).toEqual([...HEAD_SOUTH_HOME_GRASS.filter(([x, y]) => !(x === 3630 && y === 3709)), [3186, 4627] as const].map(ptKey).sort());
    expect(inside(rectOf({ x: 3630, y: 3709 }, 0, 0), { x: company.x, y: company.top, w: company.width, h: company.height })).toBe(true);
    for (const g of grass) {
      expect(network.surfaces.data[Math.floor(g.y / 4) * network.surfaces.cols + Math.floor(g.x / 4)], `${g.id} 落在路面上`).toBe(0);
      for (const b of TOWN_BUILDINGS) expect(rectsOverlap({ x: g.x, y: g.y, w: 0, h: 0 }, { x: b.x - 30, y: b.top - 30, w: b.width + 60, h: b.height + 36 }), `${g.id} 不在 ${b.id} 楼里`).toBe(false);
    }
  });

  it('路灯仍是 198 盏，全部避开车道、斑马线与人行铺装，公司门前让开长车转向口和站牌', () => {
    const lamps = props.byKind('town.street_lamp');
    expect(lamps).toHaveLength(198);
    for (const l of lamps) {
      expect(network.isOnVehicle(l.x, l.y), `${l.id} 压在车道上`).toBe(false);
      expect(network.isOnCrosswalk(l.x, l.y), `${l.id} 挡住斑马线`).toBe(false);
      expect(network.isPedestrianSurface(l.x, l.y), `${l.id} 挡在人行铺装上`).toBe(false);
      expect(props.byId(l.id)!.en, l.id).toBe('Street Lamp');
    }
    expect(lamps.every((l) => l.kind === 'town.street_lamp' && !isParkLamp(l))).toBe(true);
    for (const [id, fx, fy, tx, ty, why] of MOVED_LAMPS) {
      const l = props.byId(id)!;
      expect([l.x, l.y], `${id}：${why}`).toEqual([tx, ty]);
      expect(Math.hypot(l.x - fx, l.y - fy), id).toBe(Math.abs(tx - fx));
      // 它们原来的位置现在放不下：一个在车库行车道里，一个和新线路牌重叠（登记全部景物后复核）
      const full = new PropAuditor(network);
      full.register(props.upright.filter((p) => p.kind !== 'town.doorplate'));
      expect(full.reason(marker(fx, fy), `${id}_old`), `${id} 原位置现在放不下`).not.toBeNull();
      expect(full.reason(marker(l.x, l.y), id), `${id} 现位置合法`).toBeNull();
    }
    expect(new Set(lamps.map((l) => l.id)).size).toBe(198);
  });

  it('43 号与 47 号的落位记录没有混进 48 号；没有解决不了的种子；没有含 vehicle / cart 的景物种类（公交不是景物）', () => {
    expect(props.audit.map((m) => m.id)).toEqual(['res_duplex_n_planter_4', 'mailbox_leo', 'res_duplex_n_shrub_3', 'res_duplex_n_shrub_4']);
    expect(props.treeAudit.map((m) => m.id).every((id) => id.startsWith('tree47_'))).toBe(true);
    expect(props.transitAudit.every((m) => m.id.startsWith('lamp48_'))).toBe(true);
    expect(props.issues).toEqual([]);
    expect(props.all.some((p) => p.kind.toLowerCase().includes('vehicle') || p.kind.toLowerCase().includes('cart'))).toBe(false);
    expect([...new Set(props.all.map((p) => p.kind))].filter((k) => k.startsWith('park.')).sort()).toEqual(['park.fountain_light', 'park.lotus_light', 'park.mushroom_lamp', 'park.star_lamp', 'park.tree_string']);
    // 景物总数：原 666 + 48 号新增（24 件站务 + 1 块站牌 + 1 块营业牌 + 32 组灯）+ 70 号新门牌 2 块 + 74 号新增 6 块 = 732
    expect(props.all).toHaveLength(732);
  });

  it('小镇锚点：新增的只有 1 个公司门、8 个候车椅接近点、16 个座位与 24 个排队位；全部非座位锚点仍在人行铺装上并彼此连通', () => {
    const mayor = anchorById.get('t_mayor')!;
    for (const a of anchors.filter((it) => it.kind !== 'seat')) {
      expect(isPixelPassable(grid, a.x, a.y, pedMask), `${a.id} 在人行铺装上`).toBe(true);
      expect(findPathDetailed(grid, { x: mayor.x, y: mayor.y }, { x: a.x, y: a.y }, { mask: pedMask }).status, `t_mayor → ${a.id}`).not.toBe('unreachable');
      expect(findPathDetailed(grid, TOWN_DEFAULT_SPAWN, { x: a.x, y: a.y }).status, `${a.id} 玩家可达`).not.toBe('unreachable');
    }
    expect(new Set(anchors.map((a) => a.id)).size).toBe(anchors.length);
    // 57 号 R6：出口门 / 员工门的门前站位（door_<建筑>_exit）也进了 townAnchors()，成对门户的 approach 才绑得到实体；坐标和朝向同 worldAnchors 索引里的那一条
    expect(anchors.filter((a) => a.kind === 'door' && a.id.startsWith('door_bus')).map((a) => a.id)).toEqual(['door_bus_company', 'door_bus_company_exit']);
    expect(anchorById.get('door_bus_company_exit')).toMatchObject({ x: 3770, y: 3961, facing: 'down', owner: 'bus_company' });
    expect(anchors.filter((a) => a.kind === 'activity' && /queue_[123]$/.test(a.id))).toHaveLength(24);
    expect(anchors.filter((a) => a.kind === 'activity' && a.id.endsWith('_approach')).length).toBe(22);
    expect(anchors.filter((a) => a.kind === 'seat')).toHaveLength(44);
  });
});

/** 设 DOC48_REPORT=1：打印最终坐标与数量（给集成和人工核对用；不设时这条用例什么都不做） */
it('DOC48_REPORT：打印最终坐标与数量', () => {
  if (!process.env.DOC48_REPORT) return;
  const row = (p: TownPropDef): string => `${p.id}\t${p.kind}\t(${p.x},${p.y})${p.rot ? `\trot${p.rot}` : ''}${p.busStopId ? `\tstop=${p.busStopId}` : ''}`;
  console.log(`DOC48 BUILDING ${company.id}\t(${company.x},${company.top},${company.width},${company.height})\tdoors=${company.doors.map((d) => `${d.spec.x}x${d.spec.width}`).join(' ')}`);
  console.log('DOC48 STOPS\n' + busStopAnchors48().map((s) => `${s.id}\tstop=(${s.stopS.x},${s.stopS.y})\twait=(${s.wait.x},${s.wait.y})\tboard=(${s.boarding.x},${s.boarding.y})\talight=(${s.alight.x},${s.alight.y})\tqueue=${s.queue.map((q) => `(${q.x},${q.y})`).join('')}`).join('\n'));
  console.log(`DOC48 FURNITURE (${stopFurniture.length + 8})\n${[...props.byKind('town.bus_stop'), ...stopFurniture].map(row).join('\n')}`);
  console.log(`DOC48 PARK LAMPS (${parkLamps.length})\n${parkLamps.map((p) => `${row(p)}\tlight=(${parkLampLightPos(p).x},${parkLampLightPos(p).y})`).join('\n')}`);
  console.log(`DOC48 MOVES\n${props.transitAudit.map((m) => `${m.id}\t(${m.from.x},${m.from.y})->(${m.to.x},${m.to.y})\t${m.distance.toFixed(1)}\t${m.reason}`).join('\n')}`);
  console.log('DOC48 COUNTS\n' + [...new Set(props.all.map((p) => p.kind))].sort().map((k) => `${k}\t${props.byKind(k).length}`).join('\n'));
  console.log(`DOC48 WORLD ${TOWN_WORLD_W}x${TOWN_WORLD_H}\tprops=${props.all.length}\tanchors=${anchors.length}\tissues=${props.issues.length}`);
});
