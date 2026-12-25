import { afterEach, describe, expect, it, vi } from 'vitest';
import { EntityGeometryRegistry } from '../../../src/core/scene/entityRegistry';
import { buildEntityNavGrid } from '../../../src/core/scene/navigation/entityNav';
import { build2DNavGrid, isPixelWalkable } from '../../../src/core/home/roomNav';
import { canOccupy } from '../../../src/core/scene/navigation/collision';
import { PET_FOOTPRINT, PLAYER_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import {
  DynamicDoorController,
  computeDoorLeafColliders,
  type DynamicDoorConfig,
} from '../../../src/core/scene/interaction/dynamicDoors';
import { MarketDoors } from '../../../src/core/scene/supermarket/marketDoors';
import {
  buildMarketEntityRegistry,
  MARKET_ANCHORS,
  MARKET_MAP_ID,
  MARKET_WORLD_H,
  MARKET_WORLD_W,
} from '../../../src/core/scene/supermarket/marketCatalog';
import { MARKET_GATE_OPENINGS } from '../../../src/core/scene/supermarket/marketLayout';
import { MarketSimulation, type MarketGatePolicyProvider } from '../../../src/activities/supermarket/marketSimulation';
import { SceneRuntime } from '../../../src/ui/scene/sceneRuntime';
import { SceneScope } from '../../../src/ui/scope';
import { freshSave, loadContent } from '../../helpers';
import { FakeSvgEl, parseFakeSvg } from '../../fakeSvg';

class FakeDocEl extends FakeSvgEl {
  append(...nodes: FakeSvgEl[]): void {
    for (const n of nodes) this.appendChild(n);
  }
  set innerHTML(markup: string) {
    this.children.length = 0;
    const parsed = parseFakeSvg(markup, 'g');
    for (const child of parsed.children) this.appendChild(child);
  }
  get innerHTML(): string {
    return '';
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const STRAIGHT_DOOR: DynamicDoorConfig = {
  id: 'test_straight',
  mapId: 'test_map',
  axis: 'x',
  linePos: 200,
  spanMin: 100,
  spanMax: 220,
  thickness: 10,
  mode: 'shared',
  blocks: ['player', 'npc', 'pet'],
};

const SLANTED_DOOR: DynamicDoorConfig = {
  id: 'test_slanted',
  mapId: 'test_map',
  axis: 'x',
  linePos: MARKET_GATE_OPENINGS.gate_one_way_entry.linePos,
  spanMin: MARKET_GATE_OPENINGS.gate_one_way_entry.spanMin,
  spanMax: MARKET_GATE_OPENINGS.gate_one_way_entry.spanMax,
  slant: MARKET_GATE_OPENINGS.gate_one_way_entry.slant,
  thickness: 12,
  mode: 'queued',
  blocks: ['player', 'npc', 'pet'],
};

describe('统一动态门 / 护栏门碰撞层', () => {
  it('直门与斜门（slant = 0.1 / 0.08）随开合度动态生成封闭整扇、对移双扇或清空', () => {
    for (const cfg of [STRAIGHT_DOOR, SLANTED_DOOR, { ...STRAIGHT_DOOR, id: 'home_slant', slant: 0.08 }]) {
      const closed = computeDoorLeafColliders(cfg, 0);
      expect(closed, cfg.id).toHaveLength(1);
      expect(closed[0].shape.kind).toBe('polygon');

      const half = computeDoorLeafColliders(cfg, 0.5);
      expect(half, cfg.id).toHaveLength(2);
      const midY = (cfg.spanMin + cfg.spanMax) / 2;
      const midX = cfg.linePos;
      // 半开中间露出真实开口，玩家和宠物都能穿过
      expect(canOccupy({ x: midX, y: midY }, PLAYER_FOOTPRINT, half), `${cfg.id} mid open`).toBe(true);
      expect(canOccupy({ x: midX, y: midY }, PET_FOOTPRINT, half), `${cfg.id} pet mid open`).toBe(true);
      // 门扇缩回两端仍为实心
      expect(canOccupy({ x: midX + (cfg.spanMin + 8 - midY) * (cfg.slant ?? 0), y: cfg.spanMin + 8 }, PLAYER_FOOTPRINT, half), `${cfg.id} leaf edge`).toBe(false);

      const open = computeDoorLeafColliders(cfg, 1);
      expect(open, cfg.id).toHaveLength(0);
    }
  });

  it('动态门同步到注册表不递增 geometryRevision，导航细格始终保持门洞可走', () => {
    const reg = new EntityGeometryRegistry();
    const revBefore = reg.geometryRevision;
    const ctrl = new DynamicDoorController([STRAIGHT_DOOR], reg);
    expect(reg.geometryRevision).toBe(revBefore);

    const closedCols = reg.queryMapColliders('test_map');
    expect(closedCols).toHaveLength(1);
    expect(canOccupy({ x: 200, y: 160 }, PET_FOOTPRINT, closedCols)).toBe(false);

    const bounds = build2DNavGrid({ originX: 0, originY: 0, cols: 20, rows: 16, cellSize: 20, defaultWalkable: true });
    const nav = buildEntityNavGrid({ registry: reg, mapId: 'test_map', bounds, footprint: PLAYER_FOOTPRINT });
    expect(isPixelWalkable(nav.inflated, 200, 160)).toBe(true);

    ctrl.setOpenness('test_straight', 1);
    expect(reg.geometryRevision).toBe(revBefore);
    expect(reg.queryMapColliders('test_map')).toHaveLength(0);

    ctrl.setOpenness('test_straight', 0);
    expect(reg.geometryRevision).toBe(revBefore);
    expect(reg.queryMapColliders('test_map')).toHaveLength(1);

    ctrl.dispose();
    expect(reg.queryMapColliders('test_map')).toHaveLength(0);
  });

  it('防夹保护：角色停在门洞内时门保持开启，关门重叠时将宠物/角色安全推出', () => {
    const reg = new EntityGeometryRegistry();
    const ctrl = new DynamicDoorController([STRAIGHT_DOOR], reg);
    // 先把门打开（每次 tick 单步上限 100ms，需连续推进）
    for (let i = 0; i < 6; i++) {
      ctrl.tick(100, [{ id: 'p', position: { x: 170, y: 160 }, path: [{ x: 230, y: 160 }], speed: 96, radius: 11 }]);
    }
    expect(ctrl.openness('test_straight')).toBeGreaterThanOrEqual(0.6);

    // 停在门洞中心：防夹保持开门
    for (let i = 0; i < 30; i++) {
      ctrl.tick(100, [{ id: 'p', position: { x: 200, y: 160 }, path: [], speed: 0, radius: 11 }]);
    }
    expect(ctrl.openness('test_straight')).toBeGreaterThanOrEqual(0.99);

    // 强制关门后若宠物脚点压在门线上，evictOverlappingActor 必须将其推出到不压门的安全位置
    ctrl.setOpenness('test_straight', 0);
    const evicted = ctrl.evictOverlappingActor({ x: 200, y: 160 }, PET_FOOTPRINT);
    expect(evicted).not.toBeNull();
    expect(canOccupy(evicted!, PET_FOOTPRINT, reg.queryMapColliders('test_map'))).toBe(true);
    ctrl.dispose();
  });

  it('超市 MarketDoors 与动态门控制器阻止宠物穿过关闭的单向闸 / 员工通道护栏并安全推出重叠宠物', () => {
    const reg = buildMarketEntityRegistry();
    const doors = new MarketDoors(reg);
    const colsClosed = reg.queryMapColliders(MARKET_MAP_ID);
    for (const id of ['gate_one_way_entry', 'gate_staff_entry'] as const) {
      const g = MARKET_GATE_OPENINGS[id];
      const midY = (g.spanMin + g.spanMax) / 2;
      expect(canOccupy({ x: g.linePos, y: midY }, PET_FOOTPRINT, colsClosed), id).toBe(false);
      const evicted = doors.evictOverlappingActor({ x: g.linePos, y: midY }, PET_FOOTPRINT);
      expect(evicted, `${id} evicted`).not.toBeNull();
      expect(canOccupy(evicted!, PET_FOOTPRINT, colsClosed), `${id} evicted clear`).toBe(true);
    }
    expect(doors.blocks('pet:follower', MARKET_GATE_OPENINGS.gate_one_way_entry.before, MARKET_GATE_OPENINGS.gate_one_way_entry.after, PET_FOOTPRINT.radius)).toBe(true);
    expect(doors.blocks('pet:follower', MARKET_GATE_OPENINGS.gate_staff_entry.before, MARKET_GATE_OPENINGS.gate_staff_entry.after, PET_FOOTPRINT.radius)).toBe(true);

    // Confirm MarketSimulation constructor binds MarketDoors onto SceneRuntime.geometry cleanly
    vi.stubGlobal('document', { createElementNS: (_ns: string, tag: string) => new FakeDocEl(tag) });
    const content = loadContent();
    const save = freshSave(content);
    const scope = new SceneScope();
    const runtime = new SceneRuntime({
      sceneId: 'supermarket',
      sessionId: 'sess-dyn-doors',
      scope,
      cameraBounds: { worldMinX: 0, worldMaxX: MARKET_WORLD_W, worldMinY: 0, worldMaxY: MARKET_WORLD_H, cameraAxes: 'xy', viewH: 360, defaultViewW: 518 },
    });
    const gateProvider = {
      role: () => 'customer',
      hasCart: () => false,
      hasValidExitPermit: () => false,
      hasUnpaidItems: () => false,
    } as unknown as MarketGatePolicyProvider;
    const sim = new MarketSimulation({
      runtime,
      content,
      gateProvider,
      arrival: { point: { ...MARKET_ANCHORS.playerSpawn }, petPoint: { ...MARKET_ANCHORS.petSpawn }, facing: 'right' },
      playerArt: { look: { appearance: save.profile.appearance, outfit: save.profile.outfit } },
      pet: null,
      cb: {},
    });
    expect(runtime.geometry.registry.getDynamicObstacle('door:gate_one_way_entry').length).toBeGreaterThan(0);
    expect(runtime.geometry.registry.getDynamicObstacle('door:gate_staff_entry').length).toBeGreaterThan(0);
    const gate = MARKET_GATE_OPENINGS.gate_one_way_entry;
    expect(canOccupy({ x: gate.linePos, y: 284 }, PET_FOOTPRINT, runtime.geometry.registry.queryMapColliders(MARKET_MAP_ID))).toBe(false);
    sim.dispose();
    scope.dispose();
    doors.dispose();
  });
});
