/**
 * 41 号 §13.9 数据审计：建筑尺度、道路几何、锚点可达、景观数量、车辆包络与 NPC 行路策略。
 * 纯规则测试（无 DOM / 浏览器），任一项不满足直接失败。
 */
import { describe, expect, it } from 'vitest';
import { findPathDetailed, isPixelPassable, isPixelWalkable } from '../../../src/core/home/roomNav';
import {
  PLAZA_RADIUS,
  PLAZA_RING_RADIUS,
  ROAD_CROSS_SECTION,
  TOWN_BUILDINGS,
  TOWN_CENTER,
  TOWN_DEFAULT_SPAWN,
  TOWN_WORLD_H,
  TOWN_WORLD_W,
  TOWN_ZONES,
  buildTownNavGrid,
  townAnchors,
  townBuildingById,
  townProps,
} from '../../../src/core/scene/town/townSceneDef';
import { buildTownRoadNetwork, roadNetworkLength } from '../../../src/core/scene/town/townRoadNetwork';
import { townFacadeArt } from '../../../src/renderers/town/townFacades';
import { townLightLayerMarkup } from '../../../src/renderers/town/townProps';

/** 未来车辆的几何校验包络（只用于净空测试，不渲染车辆、不生成车辆实体） */
const VEHICLE_ENVELOPE = { width: 58, length: 140 } as const;

const grid = buildTownNavGrid();
const network = buildTownRoadNetwork();
const anchors = townAnchors();
const anchorById = new Map(anchors.map((a) => [a.id, a]));
const props = townProps();
const pedMask = grid.masks!.pedestrian;

describe('41 号 V3 小镇数据审计', () => {
  it('剧院只展示预告，时尚馆有三个同源人偶位和营业窗灯，家居店不摆服饰', () => {
    const theatre = townBuildingById('theatre_preview')!;
    expect(theatre).toMatchObject({ theme: 'theatre', comingSoon: true, x: 880 });
    expect(townFacadeArt(theatre).light).toBe('unlit');
    expect(townFacadeArt(theatre).markup).toContain('COMING SOON');
    const fashion = townFacadeArt(townBuildingById('boutique')!);
    expect(fashion.light).toBe('boutique');
    expect([...fashion.markup.matchAll(/data-fashion-window="(\d+)"/g)].map(m => m[1])).toEqual(['0', '1', '2']);
    expect(townLightLayerMarkup()).toContain('data-light="boutique"');
    const living = townFacadeArt(townBuildingById('shop')!);
    expect(living.markup).not.toContain('data-fashion-window');
    expect(living.markup).toContain('家居生活馆');
  });

  it('26 栋建筑齐全（43 号新增 10 栋住宅 + 48 号新增公交公司），超市 > 银行 > 小屋的体量由真实立面尺寸成立，且满足最小宽高表', () => {
    // 25 → 26：48 号 §3.1 在南住宅街北侧的空地上新增公交公司（原 25 栋一栋不删不缩）
    expect(TOWN_BUILDINGS).toHaveLength(26);
    expect(townBuildingById('album')).toBeUndefined();
    const minimum: Record<string, [number, number]> = {
      home: [320, 230], theatre_preview: [350, 240], hair_salon: [350, 240], english: [340, 240],
      supermarket: [720, 340], bakery: [380, 250], boutique: [380, 250], shop: [350, 240],
      garden: [380, 250], petpark: [350, 240], party: [400, 270], bank: [520, 310],
      library: [420, 270], jewel: [360, 250], adventure: [380, 250],
      // 43 号 §4.3：独栋 320×272、双户 480×282、公寓 620×360
      res_claire: [320, 230], res_princess: [320, 230], res_duplex_n: [480, 240], res_leo: [320, 230], res_ethan: [320, 230],
      res_lin: [320, 230], res_apartment: [620, 340], res_lily: [320, 230], res_brown: [320, 230], res_duplex_s: [480, 240],
      // 48 号 §3.1：公交公司 720×340（与超市同宽同高，不超过超市）
      bus_company: [720, 340],
    };
    for (const b of TOWN_BUILDINGS) {
      const [minW, minH] = minimum[b.id];
      expect(b.width, `${b.id} 宽`).toBeGreaterThanOrEqual(minW);
      expect(b.height, `${b.id} 高`).toBeGreaterThanOrEqual(minH);
      expect(b.top).toBeGreaterThanOrEqual(0);
      expect(b.top + b.height).toBeLessThanOrEqual(TOWN_WORLD_H);
      expect(b.x).toBeGreaterThanOrEqual(0);
      expect(b.x + b.width).toBeLessThanOrEqual(TOWN_WORLD_W);
      // 单门净高 125–150、净宽 65–85；双门净宽 120–160、高 135–165
      if (b.theme === 'gate') {
        // 牌坊门洞：直墙净高 96，上方再加 60 的半圆拱，整体通行高度 156
        expect(b.door.height + b.door.width / 2).toBeGreaterThanOrEqual(150);
      } else if (b.door.double) {
        expect(b.door.width).toBeGreaterThanOrEqual(120);
        expect(b.door.width).toBeLessThanOrEqual(160);
        expect(b.door.height).toBeGreaterThanOrEqual(135);
        expect(b.door.height).toBeLessThanOrEqual(165);
      } else {
        expect(b.door.width).toBeGreaterThanOrEqual(65);
        expect(b.door.width).toBeLessThanOrEqual(85);
        expect(b.door.height).toBeGreaterThanOrEqual(125);
        expect(b.door.height).toBeLessThanOrEqual(150);
      }
    }
    const market = townBuildingById('supermarket')!;
    const bank = townBuildingById('bank')!;
    const home = townBuildingById('home')!;
    expect(market.width).toBeGreaterThanOrEqual(home.width * 2);
    expect(bank.width).toBeGreaterThanOrEqual(home.width * 1.5);
    expect(market.width * market.height).toBeGreaterThan(bank.width * bank.height);
    expect(bank.width * bank.height).toBeGreaterThan(home.width * home.height * 1.5);
    // 门在正面墙体内（右侧留出侧面进深）：默认门、出口门、住宅门逐扇核对
    for (const b of TOWN_BUILDINGS) {
      for (const door of b.doors) {
        expect(door.spec.x - door.spec.width / 2, `${b.id} ${door.id} 门左缘`).toBeGreaterThanOrEqual(b.x + 8);
        expect(door.spec.x + door.spec.width / 2, `${b.id} ${door.id} 门右缘`).toBeLessThanOrEqual(b.x + b.width - b.depth - 8);
      }
    }
  });

  it('八个分区全部带双语、图标、焦点与四角邻接（原四区 + 43 号四个新区）', () => {
    expect(TOWN_ZONES).toHaveLength(8);
    for (const z of TOWN_ZONES) {
      expect(z.en.length).toBeGreaterThan(0);
      expect(z.zh.length).toBeGreaterThan(0);
      expect(z.focusAnchor).toBeTruthy();
      expect(Object.keys(z.neighbors ?? {}).length).toBeGreaterThanOrEqual(2);
    }
    // 原四区仍各自落在扩建前的 [0,4200]×[0,3500] 里
    for (const id of ['home_lane', 'market_square', 'garden_park', 'civic_plaza']) {
      const z = TOWN_ZONES.find((it) => it.id === id)!;
      expect(z.maxX, id).toBeLessThanOrEqual(4200);
      expect(z.maxY ?? TOWN_WORLD_H, id).toBeLessThanOrEqual(3500);
    }
  });

  it('玩家网格：出生点到全部 26 栋建筑的每一扇外门（含超市出口、公交公司员工门）与全部活动锚点均可真实寻路到达', () => {
    for (const b of TOWN_BUILDINGS) {
      for (const door of b.doors) {
        const pt = { x: door.spec.x, y: b.doorY };
        const res = findPathDetailed(grid, TOWN_DEFAULT_SPAWN, pt);
        expect(res.status, `${b.id} ${door.id} 门前可达`).not.toBe('unreachable');
        if (res.status !== 'unreachable') {
          expect(Math.hypot(res.dest.x - pt.x, res.dest.y - pt.y), `${b.id} ${door.id} 到达门前`).toBeLessThan(20);
        }
      }
    }
    // 座位本身在长椅碰撞体内（走近后入座），只检查站位锚点
    for (const a of anchors.filter((it) => it.kind !== 'seat')) {
      const res = findPathDetailed(grid, TOWN_DEFAULT_SPAWN, { x: a.x, y: a.y });
      expect(res.status, `锚点 ${a.id} 可达`).not.toBe('unreachable');
    }
    // 建筑、水域与实心景物不可踏入
    for (const b of TOWN_BUILDINGS) expect(isPixelWalkable(grid, b.x + b.width / 2, b.top + b.height - 10), b.id).toBe(false);
    expect(isPixelWalkable(grid, TOWN_CENTER.x, TOWN_CENTER.y)).toBe(false);
    expect(isPixelWalkable(grid, 1320, 2950)).toBe(false);
  });

  it('NPC 人行策略：所有非座位锚点都在人行铺装上且彼此连通，路线全程不离开铺装', () => {
    const standable = anchors.filter((a) => a.kind !== 'seat');
    for (const a of standable) {
      expect(isPixelPassable(grid, a.x, a.y, pedMask), `${a.id} 在人行铺装上`).toBe(true);
    }
    const mayor = anchorById.get('t_mayor')!;
    for (const a of standable) {
      const res = findPathDetailed(grid, { x: mayor.x, y: mayor.y }, { x: a.x, y: a.y }, { mask: pedMask });
      expect(res.status, `t_mayor → ${a.id}`).not.toBe('unreachable');
      if (res.status === 'unreachable') continue;
      // 逐段采样：任何一点都不能落到车行道或草坪
      let prev = { x: mayor.x, y: mayor.y };
      for (const pt of res.path) {
        const steps = Math.max(2, Math.ceil(Math.hypot(pt.x - prev.x, pt.y - prev.y) / 10));
        for (let i = 1; i <= steps; i++) {
          const x = prev.x + ((pt.x - prev.x) * i) / steps;
          const y = prev.y + ((pt.y - prev.y) * i) / steps;
          expect(network.isPedestrianSurface(x, y), `${a.id} 路线 (${Math.round(x)}, ${Math.round(y)})`).toBe(true);
        }
        prev = pt;
      }
    }
    // 座位经由同一张长椅的接近点入座
    for (const seat of anchors.filter((a) => a.kind === 'seat')) {
      const approach = anchorById.get(`${seat.owner}_approach`)!;
      expect(isPixelPassable(grid, approach.x, approach.y, pedMask), `${seat.id} 接近点`).toBe(true);
    }
  });

  it('玩家不受人行策略限制（可自由走草坪与车行道），NPC 则不能', () => {
    expect(isPixelWalkable(grid, 1200, 760)).toBe(true);
    expect(isPixelPassable(grid, 1200, 760, pedMask)).toBe(false);
    expect(network.isOnVehicle(1900, 620)).toBe(true);
    expect(network.isOnVehicle(1200, 760)).toBe(false);
    expect(network.isOnWalk(1200, 500)).toBe(true);
  });

  it('道路：连续车行面 + 人行道，十字 / 丁字 / 环岛路口齐全，斑马线两端连通人行铺装', () => {
    // 原 7 条 + 43 号新增 5 条（东环路、公寓前街、南连接路、南住宅街、回车区）
    expect(network.chains.length).toBe(12);
    expect(roadNetworkLength(network)).toBeGreaterThan(12000);
    expect(network.fillets.asphalt.length).toBeGreaterThan(200);
    expect(network.fillets.curb.length).toBeGreaterThan(200);
    expect(network.fillets.sidewalk.length).toBeGreaterThan(200);
    expect(network.dashPath.length).toBeGreaterThan(1000);
    expect(network.plazaPath).toContain('A');
    for (const c of network.crosswalks) {
      const rad = (c.rotation * Math.PI) / 180;
      const dx = Math.cos(rad);
      const dy = Math.sin(rad);
      // 斑马线中点在车行面上，两端落在人行铺装上
      expect(network.isOnVehicle(c.x, c.y), `${c.id} 中点`).toBe(true);
      expect(network.isOnWalk(c.x - dx * (c.span + 16), c.y - dy * (c.span + 16)), `${c.id} 一端`).toBe(true);
      expect(network.isOnWalk(c.x + dx * (c.span + 16), c.y + dy * (c.span + 16)), `${c.id} 另一端`).toBe(true);
    }
    // 中央广场是纯步行面：环路中心线在车行面上，广场内部不在
    expect(network.isOnVehicle(TOWN_CENTER.x + PLAZA_RING_RADIUS, TOWN_CENTER.y)).toBe(true);
    expect(network.isOnVehicle(TOWN_CENTER.x + PLAZA_RADIUS - 20, TOWN_CENTER.y)).toBe(false);
    expect(network.isOnWalk(TOWN_CENTER.x, TOWN_CENTER.y - 224)).toBe(true);
    // 环路内侧绿化带不是铺装（长椅、路灯、指示牌放在这里，经连接道进出）
    expect(network.isOnWalk(TOWN_CENTER.x + 300, TOWN_CENTER.y)).toBe(false);
    // 车道净宽：主街 172（双向各 86），人行净宽 52
    const main = ROAD_CROSS_SECTION.main;
    expect(main.vehicleHalf * 2).toBeGreaterThanOrEqual(160);
    expect(main.vehicleHalf * 2).toBeLessThanOrEqual(180);
    expect(main.sidewalk).toBeGreaterThanOrEqual(48);
    expect(main.sidewalk).toBeLessThanOrEqual(60);
  });

  it('未来车辆包络（58×140，不渲染）在两方向、内外车道、弯道与路口全程不压路缘', () => {
    const halfL = VEHICLE_ENVELOPE.length / 2;
    const halfW = VEHICLE_ENVELOPE.width / 2;
    const laneOffset = ROAD_CROSS_SECTION.main.vehicleHalf / 2;
    let checked = 0;
    for (const chain of network.chains) {
      // 回车圆面不是车道：按圆面本身另行扫掠校验（43 号测试），不套用「沿中心线两侧车道」的包络
      if (chain.terminal) continue;
      const pts = chain.samples;
      const count = chain.closed ? pts.length : pts.length - 1;
      for (let i = 0; i < count; i++) {
        const a = pts[i];
        const b = pts[(i + 1) % pts.length];
        const len = Math.hypot(b.x - a.x, b.y - a.y);
        if (len < 1e-6) continue;
        // 开链两端是驶出地图的路口：车身伸出地图外的部分不作数
        if (!chain.closed && (i < 16 || i >= count - 16)) continue;
        const tx = (b.x - a.x) / len;
        const ty = (b.y - a.y) / len;
        const nx = -ty;
        const ny = tx;
        const pieces = Math.max(1, Math.ceil(len / 8));
        for (let piece = 0; piece < pieces; piece++) {
        const sx = a.x + tx * ((piece + 0.5) * len) / pieces;
        const sy = a.y + ty * ((piece + 0.5) * len) / pieces;
        for (const side of [1, -1]) {
          const cx = sx + nx * laneOffset * side;
          const cy = sy + ny * laneOffset * side;
          // 车身四个角 + 两条长边中点（弯道内侧长边中点是压路缘风险最大的位置）
          for (const [along, across] of [[halfL, halfW], [halfL, -halfW], [-halfL, halfW], [-halfL, -halfW], [0, halfW], [0, -halfW]]) {
            const px = cx + tx * along + nx * across;
            const py = cy + ty * along + ny * across;
            expect(network.isOnVehicle(px, py), `${chain.id} 包络 (${Math.round(px)}, ${Math.round(py)})`).toBe(true);
            checked += 1;
          }
        }
        }
      }
    }
    expect(checked).toBeGreaterThan(20000);
  });

  it('景观实例数量满足首批最低量，且每个实例有稳定唯一 ID', () => {
    const count = (kind: string): number => props.byKind(kind as never).length;
    expect(count('town.fountain')).toBe(1);
    expect(count('town.pond')).toBe(1);
    expect(count('town.tree.blossom')).toBeGreaterThanOrEqual(12);
    expect(count('town.tree.shade')).toBeGreaterThanOrEqual(28);
    expect(count('town.flowerbed.round') + count('town.flowerbed.long')).toBeGreaterThanOrEqual(16);
    expect(count('town.shrub')).toBeGreaterThanOrEqual(24);
    expect(count('town.grass_cluster')).toBeGreaterThanOrEqual(48);
    expect(count('town.bench')).toBeGreaterThanOrEqual(10);
    expect(count('town.street_lamp')).toBeGreaterThanOrEqual(18);
    expect(count('town.wayfinding_sign')).toBeGreaterThanOrEqual(8);
    expect(count('town.planter')).toBeGreaterThanOrEqual(18);
    expect(count('town.fence')).toBeGreaterThanOrEqual(16);
    // 2 → 3：48 号 §3.1 给公交公司主门加了一块营业牌（与超市 / 银行同一种景物）
    expect(count('town.store_sign')).toBe(3);
    expect(count('town.bin')).toBeGreaterThanOrEqual(6);
    const ids = props.all.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    // 草花丛全部在合法空地上，不压路面、铺装或建筑
    for (const g of props.byKind('town.grass_cluster')) {
      const cell = network.surfaces.data[Math.floor(g.y / 4) * network.surfaces.cols + Math.floor(g.x / 4)];
      expect(cell, `${g.id} 落在路面上`).toBe(0);
    }
    // 每张长椅 2 个座位 + 1 个接近点
    for (const b of props.byKind('town.bench')) {
      expect(anchors.filter((a) => a.kind === 'seat' && a.owner === b.id)).toHaveLength(2);
    }
    // 指示牌：每块牌面指向一栋真实存在的建筑，箭头方向与那栋建筑正门所在的一侧一致
    for (const s of props.byKind('town.wayfinding_sign')) {
      expect(s.signs?.length, `${s.id} 牌面数`).toBe(2);
      for (const board of s.signs ?? []) {
        const target = townBuildingById(board.to);
        expect(target, `${s.id} → ${board.to}`).toBeDefined();
        expect(board.dir, `${s.id} → ${board.to} 箭头方向`).toBe(target!.door.x >= s.x ? 'right' : 'left');
        expect(board.label.length, `${s.id} → ${board.to} 牌面文字`).toBeLessThanOrEqual(10);
      }
    }
    // 广场四向指示牌分居广场四角；四街区入口各一块
    const quadrant = (s: { x: number; y: number }): string => `${s.x < TOWN_CENTER.x ? 'w' : 'e'}${s.y < TOWN_CENTER.y ? 'n' : 's'}`;
    expect(props.byKind('town.wayfinding_sign').filter((s) => s.id.startsWith('plaza_sign_')).map(quadrant).sort()).toEqual(['en', 'es', 'wn', 'ws']);
    expect(props.byKind('town.wayfinding_sign').filter((s) => s.id.startsWith('lane_sign_'))).toHaveLength(4);
  });

  it('路灯全部在设施带 / 广场内，不占车道、不挡门前步道与斑马线', () => {
    for (const l of props.byKind('town.street_lamp')) {
      expect(network.isOnVehicle(l.x, l.y), `${l.id} 压在车道上`).toBe(false);
      expect(network.isOnCrosswalk(l.x, l.y), `${l.id} 挡住斑马线`).toBe(false);
      expect(network.isPedestrianSurface(l.x, l.y), `${l.id} 挡在人行铺装上`).toBe(false);
      expect(isPixelWalkable(grid, l.x, l.y), `${l.id} 不可达`).toBe(true);
    }
  });
});
