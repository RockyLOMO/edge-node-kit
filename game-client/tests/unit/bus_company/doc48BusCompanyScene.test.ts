/**
 * 48 号 M2：星光公交公司室内——布局、导航、门禁、成对门户与场景注册。
 *
 * - 48 号 §3.1 的 15 件设施都在，坐标和站位就是方案里的布局种子，一个都没挪；
 * - 墙、门、碰撞体、站位、导航空格出自同一份定义：门在墙里，站位不在设施里且可走，顾客 / 员工 / 宠物各有合法路线；
 * - 员工门真的拦住顾客和宠物（不是绕得过去），宠物在门外的等待位可以到；
 * - 大门和车库门与小镇成对门户双向对得上，auditPortalGraph() 保持干净，小镇一侧的落点与建筑门同源；
 * - 场景 id 进了 SCENE_IDS、scenes.json（默认开放）和按需加载表；分区名和设施名词的英文在语音目录里都有音频；
 * - 渲染出来的房间、设施和点击热区都带着同一批 id，热区盖住整件设施且不小于 48 世界单位。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createCatalog } from '../../../src/core/voice/voice-catalog.mjs';
import {
  BUS_COMPANY_ANCHORS,
  BUS_COMPANY_ARRIVALS,
  BUS_COMPANY_CAMERA_BOUNDS,
  BUS_COMPANY_DIRECTED_GATES,
  BUS_COMPANY_MAP_ID,
  BUS_COMPANY_PORTALS,
  BUS_COMPANY_PROPS,
  BUS_COMPANY_PROP_MAP,
  BUS_COMPANY_QUEUE_SPOTS,
  BUS_COMPANY_SCENE_DEF,
  BUS_COMPANY_STAFF_AREA,
  BUS_COMPANY_WALLS,
  BUS_COMPANY_WORLD_H,
  BUS_COMPANY_WORLD_W,
  BUS_COMPANY_ZONES,
  auditBusCompanyLayout,
  type BusCompanyPropId,
  buildBusCompanyEntityNav,
  buildBusCompanyNavGrid,
  busCompanyEntityBuild,
  inBusCompanyStaffArea,
  wallCollisionRects,
} from '../../../src/core/scene/bus_company/busCompanySceneDef';
import {
  auditPortalGraph,
  checkGates,
  clearPortalTransition,
  consumePortalArrival,
  findPairedPortal,
  MAP_REGISTRY_MAP,
  preparePortalTransition,
} from '../../../src/core/scene/mapRegistry';
import { busFleetDisplay } from '../../../src/core/scene/bus_company/busWork';
import { BUS_DEPOT_SEED } from '../../../src/core/scene/bus_company/busContracts';
import { BUS_LINE_KEYS, busSpeechId, busSpeechZh } from '../../../src/core/scene/bus_company/busSpeech';
import { townBuildingById, buildingBaseY } from '../../../src/core/scene/town/townLayout';
import { isPixelWalkable } from '../../../src/core/home/roomNav';
import { canOccupy } from '../../../src/core/scene/navigation/collision';
import { NPC_FOOTPRINT, PLAYER_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import { registryFromManifest } from '../../../src/core/scene/entityAudit';
import { planApproachPath } from '../../../src/core/scene/navigation/spatialAnchors';
import { entityAnchorPoint } from '../../../src/core/scene/navigation/worldAnchors';
import { SCENE_IDS } from '../../../src/core/types';
import {
  renderBusCompanyHotspotsSVG,
  renderBusCompanyRoomSVG,
  renderBusCompanyStaticPropsSVG,
  renderBusPassCardSVG,
  renderDispatchBoardSVG,
  renderTicketCounterSVG,
} from '../../../src/renderers/bus_company/busCompanyScene';
import { CompanyWalker, busCompanyScene } from '../../../src/scenes/bus_company/busCompany';
import { loadContent, readJson } from '../../helpers';

const content = loadContent();

/** 48 号 §3.1 表里的布局种子（id, x, y, w, h）——期望值抄自方案，不从源码读 */
const PLAN_48_LAYOUT: ReadonlyArray<readonly [string, number, number, number, number]> = [
  ['bus_entry', 85, 590, 110, 45],
  ['ticket_counter', 220, 170, 280, 90],
  ['card_display', 245, 178, 80, 48],
  ['cash_register', 410, 188, 68, 48],
  ['route_board', 615, 95, 360, 100],
  ['timetable_board', 980, 100, 140, 95],
  ['waiting_bench_1', 610, 330, 180, 50],
  ['waiting_bench_2', 860, 330, 180, 50],
  ['staff_door', 550, 260, 72, 45],
  // 57 号 M3：储物柜从 y=85 挪到 97——北墙下沿 64 到柜顶 21 比玩家身位（半径 11，直径 22）还窄，按身位膨胀的导航细格会把储物柜前封死；
  // 97 让顶上留 33，顾客拿着放行标记走去入离职、员工去休息都走得到（站位 165,205 不变）
  ['staff_locker', 110, 97, 110, 90],
  ['staff_rest', 280, 65, 150, 42],
  ['water_dispenser', 530, 72, 50, 72],
  ['dispatch_board', 850, 505, 220, 85],
  ['cleaning_tools', 1040, 450, 90, 45],
  ['exit_to_depot', 1100, 585, 80, 70],
];

/** §3.1 表里写明的交互站位：顾客 / 售票员和每件设施的站位。57 号 M3：入口站位 570 → 565（离 south_west 墙 580 一个身位 15，半径 11 站得下） */
const PLAN_48_STANDS: Readonly<Record<string, readonly [number, number]>> = {
  'bus_entry': [140, 565],
  'route_board': [795, 220],
  'timetable_board': [1050, 225],
  'staff_locker': [165, 205],
  'staff_rest': [355, 125],
  'water_dispenser': [555, 165],
  'dispatch_board': [960, 615],
  'exit_to_depot': [1070, 620],
};

type Pt = { x: number; y: number };
const gateCheckFor =
  (ctx: Parameters<typeof checkGates>[3]) =>
  (from: Pt, path: readonly Pt[]): ReturnType<typeof checkGates> =>
    checkGates(BUS_COMPANY_DIRECTED_GATES, from, path, ctx);

describe('48 号 M2：公交公司室内布局（48 号 §3.1）', () => {
  it('1200×720 的二维大厅，镜头与小屋 / 超市 / 银行同一人物尺度，两个方向都能走', () => {
    expect(BUS_COMPANY_WORLD_W).toBe(1200);
    expect(BUS_COMPANY_WORLD_H).toBe(720);
    expect(BUS_COMPANY_CAMERA_BOUNDS.cameraAxes).toBe('xy');
    expect(BUS_COMPANY_CAMERA_BOUNDS.viewH).toBe(360);
    expect(BUS_COMPANY_SCENE_DEF.id).toBe('bus_company');
    expect(BUS_COMPANY_SCENE_DEF.environment.cameraAxes).toBe('xy');
    expect(BUS_COMPANY_SCENE_DEF.zones).toBe(BUS_COMPANY_ZONES);
  });

  it('§3.1 的 15 件设施都在，坐标和站位就是方案里的布局种子', () => {
    expect(BUS_COMPANY_PROPS.map((p) => p.id).sort()).toEqual(PLAN_48_LAYOUT.map(([id]) => id).sort());
    for (const [id, x, y, w, h] of PLAN_48_LAYOUT) {
      expect(BUS_COMPANY_PROP_MAP.get(id as BusCompanyPropId), id).toMatchObject({ x, y, w, h });
    }
    for (const [id, [x, y]] of Object.entries(PLAN_48_STANDS)) {
      expect(BUS_COMPANY_PROP_MAP.get(id as BusCompanyPropId)!.stands[0], id).toEqual({ x, y });
    }
    // 柜台：顾客站外面（柜台下方），售票员站后面（柜台上方的后台），谁也不在柜台矩形里
    expect(BUS_COMPANY_ANCHORS.counterCustomer).toEqual({ x: 360, y: 295 });
    expect(BUS_COMPANY_ANCHORS.counterStaff).toEqual({ x: 360, y: 140 });
    expect(BUS_COMPANY_PROP_MAP.get('ticket_counter')!.stands[0]).toEqual(BUS_COMPANY_ANCHORS.counterCustomer);
    // 每张等候长椅 2 个座位，各有独立的站位
    for (const id of ['waiting_bench_1', 'waiting_bench_2'] as const) {
      expect(BUS_COMPANY_PROP_MAP.get(id)!.seats, id).toHaveLength(2);
      expect(BUS_COMPANY_PROP_MAP.get(id)!.stands, id).toHaveLength(2);
    }
  });

  it('三个排队位在 x 320 / 380 / 440、y 360，每处容量 1；它们和门户落点都导航空格上可走', () => {
    expect(BUS_COMPANY_QUEUE_SPOTS.map((q) => [q.id, q.x, q.y, q.capacity])).toEqual([
      ['queue_1', 320, 360, 1],
      ['queue_2', 380, 360, 1],
      ['queue_3', 440, 360, 1],
    ]);
    const grid = buildBusCompanyNavGrid();
    for (const q of BUS_COMPANY_QUEUE_SPOTS) expect(isPixelWalkable(grid, q.x, q.y), q.id).toBe(true);
    expect(isPixelWalkable(grid, BUS_COMPANY_ARRIVALS.entry.point.x, BUS_COMPANY_ARRIVALS.entry.point.y)).toBe(true);
    expect(isPixelWalkable(grid, BUS_COMPANY_ARRIVALS.entry.petPoint.x, BUS_COMPANY_ARRIVALS.entry.petPoint.y)).toBe(true);
    expect(isPixelWalkable(grid, BUS_COMPANY_ARRIVALS.depot.point.x, BUS_COMPANY_ARRIVALS.depot.point.y)).toBe(true);
    expect(isPixelWalkable(grid, BUS_COMPANY_ARRIVALS.depot.petPoint.x, BUS_COMPANY_ARRIVALS.depot.petPoint.y)).toBe(true);
  });

  it('门在墙里：大门、员工门、车库门各自整段落在一面墙里，员工门留着真的能走过去的门洞', () => {
    const inside = (wall: { x: number; y: number; w: number; h: number }, r: { x: number; y: number; w: number; h: number }): boolean =>
      r.x >= wall.x && r.y >= wall.y && r.x + r.w <= wall.x + wall.w && r.y + r.h <= wall.y + wall.h;
    const wallsOf = (door: string) => BUS_COMPANY_WALLS.filter((w) => w.door === door);
    for (const door of ['bus_entry', 'staff_door', 'exit_to_depot']) {
      const prop = BUS_COMPANY_PROP_MAP.get(door as BusCompanyPropId)!;
      const walls = wallsOf(door);
      expect(walls, door).toHaveLength(1);
      expect(inside(walls[0], prop), door).toBe(true);
    }
    const staffWall = BUS_COMPANY_WALLS.find((w) => w.door === 'staff_door')!;
    expect(staffWall.opening).toBeDefined();
    expect(inside(staffWall, staffWall.opening!)).toBe(true);
    const grid = buildBusCompanyNavGrid();
    // 门洞里从大厅一侧（y > 墙）到后台一侧（y < 墙）一路可走；门洞两旁的墙不可走
    const o = staffWall.opening!;
    expect(isPixelWalkable(grid, o.x + o.w / 2, o.y + o.h / 2)).toBe(true);
    expect(isPixelWalkable(grid, o.x + o.w / 2, staffWall.y + staffWall.h + 20)).toBe(true);
    expect(isPixelWalkable(grid, o.x + o.w / 2, staffWall.y - 20)).toBe(true);
    expect(isPixelWalkable(grid, staffWall.x + 20, staffWall.y + staffWall.h / 2)).toBe(false);
    expect(isPixelWalkable(grid, staffWall.x + staffWall.w - 6, staffWall.y + staffWall.h / 2)).toBe(false);
  });

  it('布局审计干净：设施互不重叠、站位不在设施里、顾客 / 员工 / 宠物各有合法路线、员工门拦得住', () => {
    const audit = auditBusCompanyLayout(gateCheckFor);
    expect(audit.errors).toEqual([]);
    expect(audit.ok).toBe(true);
  });

  it('四角分区导航：四个分区两两邻接，分区名都有语音', () => {
    expect(BUS_COMPANY_ZONES.map((z) => z.id)).toEqual(['counter', 'lobby', 'routes', 'depot']);
    for (const zone of BUS_COMPANY_ZONES) {
      const targets = Object.values(zone.neighbors ?? {});
      expect(targets.length, zone.id).toBe(3);
      for (const id of targets) {
        expect(BUS_COMPANY_ZONES.find((z) => z.id === id), `${zone.id} → ${id}`).toBeDefined();
        // 邻接是双向的：能过去就能按原方向回来
        expect(Object.values(BUS_COMPANY_ZONES.find((z) => z.id === id)!.neighbors ?? {}), `${id} → ${zone.id}`).toContain(zone.id);
      }
      expect(zone.en.length, zone.id).toBeGreaterThan(0);
      expect(zone.zh.length, zone.id).toBeGreaterThan(0);
    }
  });
});

describe('48 号 M2：场景模块', () => {
  it('场景工厂能加载（门户注册表、室内定义、渲染器、公交网关之间没有加载顺序问题），返回可挂载 / 卸载的场景', () => {
    const scene = busCompanyScene({} as never);
    expect(typeof scene.mount).toBe('function');
    expect(typeof scene.unmount).toBe('function');
    // 门户落点没被上一步的检查弄乱：每次到达都属于当前角色
    clearPortalTransition();
    expect(consumePortalArrival('char_nobody', 'bus_company')).toBeNull();
  });
});

describe('48 号 M2：成对门户——大门回小镇、车库门通车库', () => {
  it('门户编号固定；双向成对，落点就是 §3.1 的门内站位', () => {
    expect(BUS_COMPANY_PORTALS.entry.id).toBe('bus_company_entry');
    expect(BUS_COMPANY_PORTALS.entry.exitId).toBe('bus_company_exit_door');
    expect(BUS_COMPANY_PORTALS.depot.id).toBe('bus_company_depot_door');
    expect(MAP_REGISTRY_MAP.get('bus_company')?.axes).toBe('xy');
    expect(MAP_REGISTRY_MAP.get('bus_company')?.navLayout).toBe('fourCorners');
    expect(MAP_REGISTRY_MAP.get('bus_company')?.defaultEntrancePortalId).toBe('bus_company_entry');

    clearPortalTransition();
    // 小镇 → 公交公司：落在入口门内，面朝大厅
    const enter = preparePortalTransition('char_bus_1', 'town', BUS_COMPANY_PORTALS.entry.townPortalId);
    expect(enter?.targetMapId).toBe('bus_company');
    expect(enter?.targetPortalId).toBe('bus_company_entry');
    expect(enter?.point).toEqual(BUS_COMPANY_ARRIVALS.entry.point);
    expect(enter?.petPoint).toEqual(BUS_COMPANY_ARRIVALS.entry.petPoint);
    expect(enter?.facing).toBe('up');
    expect(enter?.zoneId).toBe('lobby');
    expect(consumePortalArrival('char_bus_1', 'bus_company')?.point).toEqual(BUS_COMPANY_ARRIVALS.entry.point);
    expect(consumePortalArrival('char_bus_1', 'bus_company')).toBeNull();

    // 公交公司 → 小镇：大门和它的出口编号都回到公司大门口（和超市 / 银行同一条规则：门前站位再往外 36，不站在门洞里），车库门回到车库
    const building = townBuildingById('bus_company')!;
    const townDoor = { x: building.door.x, y: buildingBaseY(building) + 62 };
    for (const portalId of [BUS_COMPANY_PORTALS.entry.id, BUS_COMPANY_PORTALS.entry.exitId]) {
      const exit = preparePortalTransition('char_bus_1', 'bus_company', portalId);
      expect(exit?.targetMapId, portalId).toBe('town');
      expect(exit?.targetPortalId, portalId).toBe(BUS_COMPANY_PORTALS.entry.townPortalId);
      expect(exit?.point, portalId).toEqual(townDoor);
      expect(exit?.facing, portalId).toBe('down');
      expect(exit?.zoneId, portalId).toBe('south_home');
    }
    const depot = preparePortalTransition('char_bus_1', 'bus_company', BUS_COMPANY_PORTALS.depot.id);
    expect(depot?.targetMapId).toBe('town');
    expect(depot?.targetPortalId).toBe(BUS_COMPANY_PORTALS.depot.townPortalId);
    // 车库门落点 / 站位与 mapRegistry 的 TOWN_DEPOT_DOOR、实体 town:depot_gate 同源：均由 BUS_DEPOT_SEED.gate 派生（gate.y - 60）
    const depotStand = { x: BUS_DEPOT_SEED.gate.x, y: BUS_DEPOT_SEED.gate.y - 60 };
    expect(depot?.point).toEqual(depotStand);
    expect(depot?.facing).toBe('up');
    expect(depot?.zoneId).toBe('south_home');
    // 小镇车库 → 公交公司：从车库门进来，站在门内
    const back = preparePortalTransition('char_bus_1', 'town', BUS_COMPANY_PORTALS.depot.townPortalId);
    expect(back?.targetMapId).toBe('bus_company');
    expect(back?.targetPortalId).toBe(BUS_COMPANY_PORTALS.depot.id);
    expect(back?.point).toEqual(BUS_COMPANY_ARRIVALS.depot.point);
    expect(back?.zoneId).toBe('depot');
    clearPortalTransition();
  });

  it('小镇一侧的门前落点与建筑门同源；室内的 approach / threshold 就是 §3.1 的门内站位；门户图审计干净', () => {
    const building = townBuildingById('bus_company')!;
    expect(findPairedPortal('town', BUS_COMPANY_PORTALS.entry.townPortalId)?.approach).toEqual({ x: building.door.x, y: building.doorY });
    expect(findPairedPortal('town', BUS_COMPANY_PORTALS.depot.townPortalId)?.approach).toEqual({ x: BUS_DEPOT_SEED.gate.x, y: BUS_DEPOT_SEED.gate.y - 60 });
    const entry = findPairedPortal('bus_company', BUS_COMPANY_PORTALS.entry.id)!;
    expect(entry.approach).toEqual(BUS_COMPANY_PORTALS.entry.approach);
    expect(entry.approach).toEqual({ x: 140, y: 565 });
    expect(entry.threshold).toEqual(BUS_COMPANY_PORTALS.entry.threshold);
    expect(entry.threshold).toEqual({ x: 140, y: 612 });
    const depot = findPairedPortal('bus_company', BUS_COMPANY_PORTALS.depot.id)!;
    expect(depot.approach).toEqual({ x: 1070, y: 620 });
    const audit = auditPortalGraph();
    expect(audit.errors).toEqual([]);
    expect(audit.ok).toBe(true);
  });
});

describe('48 号 M2：场景注册与语音', () => {
  it('bus_company 进了 SceneId / SCENE_IDS 和 scenes.json（默认开放），并按需加载', () => {
    expect(SCENE_IDS).toContain('bus_company');
    expect(content.scene('bus_company')).toMatchObject({ id: 'bus_company', unlock: 'always' });
    expect(content.sceneUnlocked('bus_company', []).ok).toBe(true);
    const main = readFileSync(new URL('../../../src/main.ts', import.meta.url), 'utf8');
    expect(main).toContain("bus_company: async () => (await import('./scenes/bus_company/busCompany')).busCompanyScene");
    expect(main).toContain("import './styles/bus_company/bus.css'");
  });

  it('分区名和设施名词的英文在语音目录里都有音频（点分区、点设施读的就是这些）', () => {
    const catalog = createCatalog({
      items: readJson('content/items.json'),
      skills: readJson('content/skills.json'),
      recipes: readJson('content/recipes.json'),
      npcs: readJson('content/npcs.json'),
      economy: readJson('content/economy.json'),
      scenes: readJson('content/scenes.json'),
      quests: readJson('content/quests.json'),
    });
    for (const zone of BUS_COMPANY_ZONES) expect(catalog.plan(zone.en), zone.id).not.toBeNull();
    for (const prop of BUS_COMPANY_PROPS) {
      if (prop.nounEn) expect(catalog.plan(prop.nounEn), prop.id).not.toBeNull();
    }
  });

  it('场景里朗读的每一句固定对白都是登记过的 town-bus 语音（key 没打错，台词不会哑掉）', () => {
    const source = readFileSync(new URL('../../../src/scenes/bus_company/busCompany.ts', import.meta.url), 'utf8');
    const keys = [...new Set([...source.matchAll(/\b(?:ctx\.)?say\('([a-z-]+)'/g)].map((m) => m[1]!))];
    expect(keys.length).toBeGreaterThan(5);
    for (const key of keys) {
      expect(BUS_LINE_KEYS, key).toContain(key);
      expect(busSpeechZh(key), key).not.toBe('');
      const speech = content.speech(busSpeechId(key));
      expect(speech, key).toBeDefined();
      expect(speech?.text, key).toBeTruthy();
      expect(speech?.clips.length, key).toBeGreaterThan(0);
    }
  });
});

describe('48 号 M2：室内美术与点击热区', () => {
  it('房间、设施、热区都带着同一批 id；每件设施都有美术和热区', () => {
    const room = renderBusCompanyRoomSVG();
    for (const wall of BUS_COMPANY_WALLS) expect(room, wall.id).toContain(`data-bus-wall="${wall.id}"`);
    for (const q of BUS_COMPANY_QUEUE_SPOTS) expect(room).toContain(`data-bus-queue="${q.id}"`);
    expect(room).toContain('07:00–22:00');
    expect(room).toContain('data-artwork-text="true"');

    const fleet = busFleetDisplay(12 * 60);
    const art = renderBusCompanyRoomSVG() + renderBusCompanyStaticPropsSVG(fleet) + renderTicketCounterSVG();
    for (const prop of BUS_COMPANY_PROPS) expect(art, prop.id).toContain(`data-bus-prop-art="${prop.id}"`);
    expect(art).toContain('STARLIGHT BUS COMPANY');
    expect(art).toContain('Town Loop');
    expect(art).toContain('Home Loop');
    // 营业中 4 辆车都在路上，打烊后都在车库
    expect(renderDispatchBoardSVG(busFleetDisplay(12 * 60)).match(/data-on-road="true"/g)).toHaveLength(4);
    expect(renderDispatchBoardSVG(busFleetDisplay(23 * 60)).match(/data-on-road="false"/g)).toHaveLength(4);
    expect(renderDispatchBoardSVG(busFleetDisplay(12 * 60))).toContain('data-bus-lamp="bus_101"');
  });

  it('热区盖住整件设施，任何一边都不小于 48 世界单位；票卡只写整数次数', () => {
    const hits = renderBusCompanyHotspotsSVG();
    expect(hits.match(/data-bus-prop="/g)).toHaveLength(BUS_COMPANY_PROPS.length);
    for (const prop of BUS_COMPANY_PROPS) {
      const m = new RegExp(`data-bus-prop="${prop.id}" x="([\\d.]+)" y="([\\d.]+)" width="([\\d.]+)" height="([\\d.]+)"`).exec(hits);
      expect(m, prop.id).not.toBeNull();
      const [x, y, w, h] = m!.slice(1).map(Number) as [number, number, number, number];
      expect(w, prop.id).toBeGreaterThanOrEqual(48);
      expect(h, prop.id).toBeGreaterThanOrEqual(48);
      expect(x, prop.id).toBeLessThanOrEqual(prop.x);
      expect(y, prop.id).toBeLessThanOrEqual(prop.y);
      expect(x + w, prop.id).toBeGreaterThanOrEqual(prop.x + prop.w);
      expect(y + h, prop.id).toBeGreaterThanOrEqual(prop.y + prop.h);
    }
    const card = renderBusPassCardSVG('bus_pass_10');
    expect(card).toContain('10 rides');
    expect(card).toContain('data-bus-pass="bus_pass_10"');
    expect(renderBusPassCardSVG('bus_cash_single')).toContain('1 ride');
    // 卡面上的文字（48 号 §11.2）：只有整数次数，没有 2.5、2.2 这类均价小数
    const texts = (svg: string): string[] => [...svg.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((m) => m[1]!);
    for (const id of ['bus_cash_single', 'bus_pass_4', 'bus_pass_10', 'bus_pass_20'] as const) {
      for (const text of texts(renderBusPassCardSVG(id))) expect(text, `${id}: ${text}`).not.toMatch(/\d\.\d/);
    }
    for (const minute of [12 * 60, 23 * 60]) {
      for (const text of texts(renderDispatchBoardSVG(busFleetDisplay(minute)))) expect(text).not.toMatch(/\d\.\d/);
    }
    for (const text of texts(renderBusCompanyRoomSVG())) expect(text, text).not.toMatch(/\d\.\d/);
  });

  it('售票柜台按「相对锚点」画：根节点不带 translate，场景把 Y 排序节点登记在柜台矩形左下角（带了会被挪到两倍远的地方）', () => {
    // 2026-12-11 浏览器实测：美术自带 translate(220 260)、渲染器又按登记坐标写了一次，柜台跑到了 (440, 520)、画面里看不到
    const counter = renderTicketCounterSVG();
    const rootTag = counter.slice(0, counter.indexOf('>'));
    expect(rootTag).toContain('data-bus-prop-art="ticket_counter"');
    expect(rootTag).not.toContain('transform=');
    const b = BUS_COMPANY_PROP_MAP.get('ticket_counter')!;
    expect([b.x, b.y + b.h]).toEqual([220, 260]);
  });

  it('员工区：后台隔墙以北、西墙到东隔墙之间；柜台后面、储物柜前、门洞北半在里面，大厅、排队位和线路区不在', () => {
    expect(BUS_COMPANY_STAFF_AREA).toEqual({ x: 40, y: 64, w: 582, h: 218 });
    const byId = (id: BusCompanyPropId) => BUS_COMPANY_PROP_MAP.get(id)!;
    for (const [label, pt] of [
      ['counterStaff', BUS_COMPANY_ANCHORS.counterStaff],
      ['registerStaff', BUS_COMPANY_ANCHORS.registerStaff],
      ['staffDoorInside', BUS_COMPANY_ANCHORS.staffDoorInside],
      ['locker', byId('staff_locker').stands[0]],
      ['rest', byId('staff_rest').stands[0]],
      ['water', byId('water_dispenser').stands[0]],
      ['门洞北半', { x: 575, y: 270 }],
    ] as const) {
      expect(inBusCompanyStaffArea(pt), label).toBe(true);
    }
    for (const [label, pt] of [
      ['staffDoorOutside', BUS_COMPANY_ANCHORS.staffDoorOutside],
      ['门洞南半', { x: 575, y: 290 }],
      ['counterCustomer', BUS_COMPANY_ANCHORS.counterCustomer],
      ['线路区（隔墙以东）', { x: 700, y: 150 }],
      ['入口', BUS_COMPANY_ARRIVALS.entry.point],
      ['车库门', BUS_COMPANY_ARRIVALS.depot.point],
      ['宠物等待位', BUS_COMPANY_DIRECTED_GATES[0]!.petWaitAnchor!],
    ] as const) {
      expect(inBusCompanyStaffArea(pt), label).toBe(false);
    }
  });

  it('卡面顶栏的英文名按长度缩小字号：最长的 TOWN ADVENTURER 也整段落在 64 宽的卡面里', () => {
    const titleSize = (svg: string): number => Number(/<text[^>]*font-size="([\d.]+)"[^>]*data-artwork-text="true">[A-Z ]+<\/text>/.exec(svg)?.[1]);
    // 四个名字都有 13–15 个字母：都不超过原来的 6.2，越长越小
    for (const id of ['bus_cash_single', 'bus_pass_4', 'bus_pass_10', 'bus_pass_20'] as const) {
      expect(titleSize(renderBusPassCardSVG(id)), id).toBeLessThanOrEqual(6.2);
    }
    // 15 个字母：54 / (15 × 0.72) = 5；13 个字母：54 / (13 × 0.72) ≈ 5.77
    expect(titleSize(renderBusPassCardSVG('bus_pass_20'))).toBeCloseTo(5, 2);
    expect(titleSize(renderBusPassCardSVG('bus_pass_4'))).toBeCloseTo(5, 2);
    expect(titleSize(renderBusPassCardSVG('bus_cash_single'))).toBeCloseTo(5.77, 2);
    expect(titleSize(renderBusPassCardSVG('bus_pass_10'))).toBeLessThan(6.2);
  });
});

describe('57 号 Lane D：公交公司在实体上（半径 11 站得下 / 门洞 / CompanyWalker 不穿墙）', () => {
  const registry = () => registryFromManifest(busCompanyEntityBuild());

  it('玩家身位 11：入口站位离厚墙一个身位站得下；储物柜前的站位从入口在膨胀细格上走得过去（顶上那一条不再被封死）', () => {
    const reg = registry();
    const colliders = reg.queryMapColliders(BUS_COMPANY_MAP_ID);
    expect(PLAYER_FOOTPRINT.radius).toBe(11);
    // 入口站位 565：大门门洞从 580 起，站位在门洞上方一个身位外；门洞旁的墙段上方 10 单位（60,570）半径 11 站不下
    expect(canOccupy(BUS_COMPANY_ARRIVALS.entry.point, PLAYER_FOOTPRINT, colliders)).toBe(true);
    expect(canOccupy({ x: 60, y: 570 }, PLAYER_FOOTPRINT, colliders)).toBe(false);
    // 储物柜顶上那一条：北墙下沿 64 到柜顶 97 有 33，比直径 22 宽
    const locker = BUS_COMPANY_PROP_MAP.get('staff_locker')!;
    expect(locker.y - BUS_COMPANY_WALLS[0]!.h).toBeGreaterThanOrEqual(22 + 10);
    const nav = buildBusCompanyEntityNav(reg);
    expect(nav.cellSize).toBe(10);
    for (const { instanceId, anchor } of reg.queryMapAnchors(BUS_COMPANY_MAP_ID, 'approach')) {
      expect(canOccupy(anchor.point, PLAYER_FOOTPRINT, colliders), `${instanceId}#${anchor.id} 可站`).toBe(true);
      expect(isPixelWalkable(nav.inflated, anchor.point.x, anchor.point.y), `${instanceId}#${anchor.id} 在膨胀细格上`).toBe(true);
      // 员工区的站位（储物柜 / 休息椅 / 饮水机 / 售票员位）从入口在网格上有路（门禁另算）；入口自己的站位本来就在脚下
      expect(['path_found', 'already_in_range'], `${instanceId}#${anchor.id}`).toContain(planApproachPath(nav.inflated, BUS_COMPANY_ARRIVALS.entry.point, [anchor.point]).status);
    }
  });

  it('两扇大门在厚墙里留着真的能站进去的门洞：墙拆成门洞两侧 + 门脚以下三段，成对门户的门槛在门洞里、不在墙的碰撞体里', () => {
    for (const [wallId, propId, portalKey] of [['south_west', 'bus_entry', 'entry'], ['south_east', 'exit_to_depot', 'depot']] as const) {
      const wall = BUS_COMPANY_WALLS.find((w) => w.id === wallId)!;
      const prop = BUS_COMPANY_PROP_MAP.get(propId as BusCompanyPropId)!;
      expect(wall.opening).toBeDefined();
      expect(wall.opening!.x).toBe(prop.x);
      expect(wall.opening!.w).toBe(prop.w);
      const segments = wallCollisionRects(wall);
      // 大门的门洞从墙的西端开始（south_east：1100 = 墙的 x），没有西侧那一段
      const expectedIds = wallId === 'south_west' ? ['west_of_opening', 'east_of_opening', 'below_opening'] : ['east_of_opening', 'below_opening'];
      expect(segments.map((s) => s.id)).toEqual(expectedIds);
      // 三段互不重叠、都不压门洞；门脚以下是墙
      const below = segments.find((s) => s.id === 'below_opening')!;
      expect(below.y).toBe(wall.opening!.y + wall.opening!.h);
      expect(below.y + below.height).toBe(wall.y + wall.h);
      const row = registryFromManifest(busCompanyEntityBuild()).getResolved(`${BUS_COMPANY_MAP_ID}:wall_${wallId}`)!;
      expect(row.colliders.map((c) => c.id)).toEqual(expectedIds);
      // 门槛（成对门户的 threshold）在门洞里：半径 11 的人站得下；门旁的墙里站不下
      const threshold = BUS_COMPANY_PORTALS[portalKey].threshold;
      expect(canOccupy(threshold, PLAYER_FOOTPRINT, registry().queryMapColliders(BUS_COMPANY_MAP_ID))).toBe(true);
      // 门洞旁的墙里站不下：大门的门洞西侧是墙（south_west），车库门的门洞东侧是墙（south_east 的门洞从墙的西端开始）
      const beside = portalKey === 'entry' ? { x: threshold.x - 60, y: threshold.y } : { x: threshold.x + 60, y: threshold.y };
      expect(canOccupy(beside, PLAYER_FOOTPRINT, registry().queryMapColliders(BUS_COMPANY_MAP_ID)), JSON.stringify(beside)).toBe(false);
      // 注册表里这扇门：approach = 门户的 approach，portal = 门户的 threshold
      expect(entityAnchorPoint(registry(), `${BUS_COMPANY_MAP_ID}:${propId}`, 'portal')).toEqual({ x: threshold.x, y: threshold.y });
      expect(entityAnchorPoint(registry(), `${BUS_COMPANY_MAP_ID}:${propId}`, 'approach')).toEqual({ x: BUS_COMPANY_PORTALS[portalKey].approach.x, y: BUS_COMPANY_PORTALS[portalKey].approach.y });
    }
    // 员工门那面墙还是两段（门洞到墙脚）
    const staffSouth = BUS_COMPANY_WALLS.find((w) => w.id === 'staff_south')!;
    expect(wallCollisionRects(staffSouth).map((s) => s.id)).toEqual(['west_of_opening', 'east_of_opening']);
    // 布局粗格：门洞里从大厅一侧（y < 580）往里走到门槛、再往里到门脚都是可走的，门旁的墙不可走
    const grid = buildBusCompanyNavGrid();
    expect(isPixelWalkable(grid, 140, 612)).toBe(true);
    expect(isPixelWalkable(grid, 140, 625)).toBe(true); // 门脚 636 以上的格子（10 单位格 620..630 整格在门洞里）
    expect(isPixelWalkable(grid, 60, 612)).toBe(false);
    expect(isPixelWalkable(grid, 1140, 620)).toBe(true);
    expect(isPixelWalkable(grid, 1190, 620)).toBe(false);
    expect(isPixelWalkable(grid, 140, 700)).toBe(false);
  });

  it('CompanyWalker 带实体碰撞：直直往墙里走会停在墙外一个身位处，不画进墙里；目标在墙另一边时寻路绕行或如实报被拦', () => {
    const reg = registry();
    const grid = buildBusCompanyEntityNav(reg).inflated;
    const noGate = () => null;
    // 1) 临时人物站在储物柜下方 (300, 230)，被直接写了一条往西穿 staff_west 隔墙（x 40..220, y 260..305）的路径：扫掠在 x = 231 停住
    const walker = new CompanyWalker({ x: 300, y: 282 }, grid, noGate);
    walker.setCollisionContext({ registry: reg, mapId: BUS_COMPANY_MAP_ID, footprint: NPC_FOOTPRINT });
    expect(NPC_FOOTPRINT.radius).toBe(11);
    walker.motion.path = [{ x: 215, y: 282 }];
    // 60 单位 / 秒 × 16 毫秒 ≈ 0.96 单位 / 帧：200 帧足够走完 85 单位
    for (let i = 0; i < 200; i++) walker.tick(16);
    expect(walker.motion.x).toBeGreaterThanOrEqual(220 + 11 - 0.05);
    expect(walker.motion.x).toBeLessThan(300);
    expect(walker.motion.x).toBeLessThan(231.5);
    expect(canOccupy(walker.motion, NPC_FOOTPRINT, reg.queryMapColliders(BUS_COMPANY_MAP_ID))).toBe(true);
    // 没有碰撞上下文（迁移前的写法）就会走进墙里
    const bare = new CompanyWalker({ x: 300, y: 282 }, grid, noGate);
    bare.motion.path = [{ x: 215, y: 282 }];
    for (let i = 0; i < 200; i++) bare.tick(16);
    expect(bare.motion.x).toBeLessThan(220);
    // 2) 目标在隔墙另一边（储物柜前的 165,205）：寻路按门洞绕过去，走完停在那一点，全程不压任何 solid
    const customer = new CompanyWalker({ x: 300, y: 282 }, grid, noGate);
    customer.setCollisionContext({ registry: reg, mapId: BUS_COMPANY_MAP_ID, footprint: NPC_FOOTPRINT });
    let arrived = 0;
    let blocked = 0;
    customer.goTo([{ x: 165, y: 205 }], { onArrive: () => { arrived += 1; }, onBlocked: () => { blocked += 1; } });
    const colliders = reg.queryMapColliders(BUS_COMPANY_MAP_ID);
    for (let i = 0; i < 4000 && customer.busy; i++) {
      customer.tick(16);
      expect(canOccupy(customer.motion, NPC_FOOTPRINT, colliders), `第 ${i} 帧 (${customer.motion.x.toFixed(1)},${customer.motion.y.toFixed(1)}) 不在墙里`).toBe(true);
    }
    expect(blocked).toBe(0);
    expect(arrived).toBe(1);
    expect(Math.hypot(customer.motion.x - 165, customer.motion.y - 205)).toBeLessThan(1);
    // 3) 目标本身在墙里：寻不到路，如实报被拦，人不动
    const intoWall = new CompanyWalker({ x: 300, y: 282 }, grid, noGate);
    intoWall.setCollisionContext({ registry: reg, mapId: BUS_COMPANY_MAP_ID, footprint: NPC_FOOTPRINT });
    let wallBlocked = 0;
    intoWall.goTo([{ x: 130, y: 282 }], { onBlocked: () => { wallBlocked += 1; } });
    for (let i = 0; i < 60; i++) intoWall.tick(16);
    expect(wallBlocked).toBe(1);
    expect(intoWall.motion).toMatchObject({ x: 300, y: 282 });
  });
});
