/**
 * 57 号 T04 / M2-4：脚印（角色脚下身位）永远不落进碰撞体——每一条出生 / 读档 / 换场景 / 家具挪到脚下的路径都解析到最近且可达的合法点，
 * 挪过人有诊断；摆放不压角色；扔出去的球对着实体碰撞体弹；40 单位布局格从注册表派生，和旧格只差校准 / 塑形过的那几格；
 * 落脚点压进桌腿 / 水面 / 地板外的印不画（C11）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RoomSimulation } from '../../../src/activities/home/roomSimulation';
import { SceneScope } from '../../../src/ui/scope';
import { CELL, HOME_MAX_COL, HOME_MIN_COL, HOME_TOTAL_COLS, canPlace, isPoolWaterPoint, placementHitsActor } from '../../../src/core/home/room';
import { buildNavGrid, cellToPixel, type NavGrid } from '../../../src/core/home/roomNav';
import {
  BALL_FOOTPRINT,
  HOME_DOOR_BACK_WALL_ID,
  HOME_MAP_ID,
  HOME_SHAPED_BUILT_IN_IDS,
  buildHomeEntityRegistry,
  homeBuiltInPlacementShapes,
  homeFurnitureInstance,
  planBallFlight,
  resolveReachableFootpoint,
} from '../../../src/core/scene/home/homeEntities';
import { buildHomeNavGrid, homeSameRegion } from '../../../src/core/home/homeStarterLayout';
import { buildEntityNavGrid } from '../../../src/core/scene/navigation/entityNav';
import { canOccupy, sweepMove } from '../../../src/core/scene/navigation/collision';
import { PET_FOOTPRINT, PLAYER_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import { footprintLandingRule, footprintSuppression, resetFootprintSuppression } from '../../../src/core/scene/movement/footsteps';
import { FootprintLayer } from '../../../src/ui/scene/movement/footprintLayer';
import { loadContent } from '../../helpers';
import type { FurnitureDef, PlacedFurniture } from '../../../src/core/types';

const content = loadContent();
const defs = content.furniture;
const HOME_BOUNDS = { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS };
/** 餐桌桌腿的落地范围（worldEntityDefs：72 × 24，脚点 (880, 282) 上方 12） */
const TABLE = { minX: 844, maxX: 916, minY: 258, maxY: 282 } as const;
type Pt = { x: number; y: number };
const placed = (furnitureId: string, x: number, y: number, instanceId = `${furnitureId}-1`, rotation = 0): PlacedFurniture =>
  ({ instanceId, furnitureId, x, y, rotation, z: 0, state: {}, placedAt: 1 }) as PlacedFurniture;

function stubDomGlobals(): void {
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', { documentElement: { dataset: {} } });
}

const NOOP = { onBubble: () => undefined, onBubblePop: () => undefined, onBallKick: () => undefined };
/** 一间和真实房间一样的五区大宅（不挂 SVG：只推进规则）；返回推进一帧的函数 */
function makeSim(arrival: Pt, petPoint: Pt, items: readonly PlacedFurniture[] = []) {
  const scope = new SceneScope();
  const sim = new RoomSimulation(scope, defs, items, false, NOOP, true, { point: arrival, petPoint, facing: 'down', zoneId: 'kitchen' });
  const step = (dtMs: number): void => (sim as unknown as { tick(dtMs: number): void }).tick(dtMs);
  const dispose = (): void => {
    sim.dispose();
    scope.dispose();
  };
  return { sim, step, dispose };
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetFootprintSuppression();
});

describe('57 号：模块图无环（core/room.ts ↔ core/scene/homeEntities.ts 曾经互相 import，整张 e2e 都加载不了）', () => {
  it('在全新的模块图里先单独加载 core/room.ts，再加载 homeEntities.ts：导出都已定义，没有「Cannot access before initialization」', async () => {
    vi.resetModules();
    const room = await import('../../../src/core/home/room');
    expect(room.CELL).toBe(40);
    expect(room.GARDEN.door).toMatchObject({ x: 1244, y1: 140, y2: 260 });
    expect(room.BUILT_IN_HOME_FOOTPRINTS.length).toBeGreaterThan(12);
    expect(typeof room.canPlace).toBe('function');
    expect(typeof room.sizeOf).toBe('function');
    const entities = await import('../../../src/core/scene/home/homeEntities');
    expect(entities.HOME_MAP_ID).toBe('home');
    expect(entities.homeBuiltInPlacementShapes().length).toBeGreaterThan(10);
    expect(typeof entities.homeFurnitureInstance).toBe('function');
  });

  it('反过来：全新的模块图里先单独加载 homeEntities.ts，再加载 core/room.ts', async () => {
    vi.resetModules();
    const entities = await import('../../../src/core/scene/home/homeEntities');
    expect(entities.HOME_MAP_ID).toBe('home');
    const registry = entities.buildHomeEntityRegistry({ defs: new Map(), placed: [], extendedHome: true });
    expect(registry.queryMapColliders(entities.HOME_MAP_ID).length).toBeGreaterThan(10);
    expect(entities.homeDoorLeafDef().colliders[0]!.disabledWhenStateKey).toBe('open');
    const room = await import('../../../src/core/home/room');
    expect(room.CELL).toBe(40);
    expect(typeof room.canPlace).toBe('function');
    expect(room.GARDEN.trees).toHaveLength(5);
  });
});

describe('57 号 M3-home：40 单位布局格从注册表派生', () => {
  const legacy = (items: readonly PlacedFurniture[] = []): NavGrid => buildNavGrid(defs, items, HOME_BOUNDS);
  const derived = (items: readonly PlacedFurniture[] = []): NavGrid => buildHomeNavGrid(buildHomeEntityRegistry({ defs, placed: items, extendedHome: true }), HOME_BOUNDS);

  it('格位矩形的设施和家具逐格等于旧格；只有校准 / 塑形过的那几格按真实形状挡', () => {
    const old = legacy();
    const grid = derived();
    expect([grid.cols, grid.rows, grid.originCol]).toEqual([old.cols, old.rows, old.originCol]);
    const registry = buildHomeEntityRegistry({ defs, placed: [], extendedHome: true });
    const colliders = registry.queryMapColliders(HOME_MAP_ID);
    const shapedOwner = (occupant: string): boolean => {
      if (occupant === 'home_chair_l' || occupant === 'home_chair_r') return true;
      if (occupant === HOME_DOOR_BACK_WALL_ID) return true;
      return occupant.startsWith('builtin:')
        ? HOME_SHAPED_BUILT_IN_IDS.has(occupant.slice('builtin:'.length))
        : HOME_SHAPED_BUILT_IN_IDS.has(occupant.replace(/^home:([^:]+):.*$|^home_(.+)$/, '$1$2'));
    };
    const differs: string[] = [];
    for (let r = 0; r < grid.rows; r++) {
      for (let c = 0; c < grid.cols; c++) {
        const same = grid.walkable[r][c] === old.walkable[r][c];
        if (same) continue;
        differs.push(`${c},${r}`);
        // 不一样的格子一定属于校准 / 塑形过的设施（餐桌 / 餐椅 / 树干 / 泳池 / 许愿池 / 长椅 / 自动门隔墙），别处一格不变
        expect(shapedOwner(old.occupant[r][c] ?? '') || shapedOwner(grid.occupant[r][c] ?? ''), `布局格 (${c}, ${r}) 旧 ${old.occupant[r][c]} 新 ${grid.occupant[r][c]}`).toBe(true);
      }
    }
    // 旧禁摆格与实际通行的差异逐项保留：台盆/衣柜等仅挡脚下、校准后的餐桌/池沿延伸到相邻格、秋千塑形格（60,4 / 61,4）等；
    // 餐椅外移拉开与餐桌间距后，39,3 归入餐桌塑形格，旧 38,3 / 42,3 餐椅格不再与旧格分歧。
    expect(differs.sort()).toEqual([
      '10,3', '11,3', '11,4', '2,1', '29,3', '3,1', '37,1', '38,1',
      '39,3', '41,1', '42,1', '48,0', '48,5', '50,0', '55,0', '57,0',
      '6,1', '60,4', '61,4', '63,5', '7,1',
    ].sort());
    // 长椅（现移至草坪中央 x 1480..1560，对应布局数组第 52..53 列）：兼容图寻路只挡座面第 4 行，椅背后第 3 行能走；摆放占地仍是两排（y 240..320）
    expect([[52, 3], [53, 3], [52, 4], [53, 4]].map(([c, r]) => [old.walkable[r]![c], grid.walkable[r]![c]])).toEqual([
      [true, true], [true, true], [false, false], [false, false],
    ]);
    expect(old.occupant[4]![52]).toBe('builtin:garden_bench');
    const bench = homeBuiltInPlacementShapes().find((p) => p.id === 'garden_bench')!.shapes[0]!;
    const benchYs = bench.kind === 'polygon' ? bench.points.map((q) => q.y) : [];
    expect([Math.min(...benchYs), Math.max(...benchYs)]).toEqual([240, 320]);
    expect(old.walkable[0][45]).toBe(false);
    expect(old.occupant[0][45]).toBe('builtin:garden_door_back_wall');
    expect(grid.walkable[0][45]).toBe(false);
    expect(grid.occupant[0][45]).toBe(HOME_DOOR_BACK_WALL_ID);
    // 塑形过的格子里，新格「能走」当且仅当主角真能站在那一格的站立点上
    for (let r = 0; r < grid.rows; r++) {
      for (let c = 0; c < grid.cols; c++) {
        const occupant = grid.occupant[r][c] ?? old.occupant[r][c] ?? '';
        if (!shapedOwner(occupant)) continue;
        const stand = cellToPixel(c, r, grid);
        expect(!grid.walkable[r][c], `(${c}, ${r}) 站立点 (${stand.x}, ${stand.y})`).toBe(!canOccupy(stand, PLAYER_FOOTPRINT, colliders));
      }
    }
  });

  it('摆放家具跟着注册表走：沙发挡自己那几格；地毯是 none，盖在通道上也不吞通路', () => {
    const rug = placed('rug', 21, 4, 'f_rug', 0);
    const sofa = placed('sofa', 2, 4, 'f_sofa', 0);
    const grid = derived([rug, sofa]);
    const old = legacy([rug, sofa]);
    // 摆了家具之后，不摆家具时两边一样的格子现在还是一样（沙发两边都挡、地毯两边都放行）
    const emptyNew = derived();
    const emptyOld = legacy();
    for (let r = 0; r < grid.rows; r++) {
      for (let c = 0; c < grid.cols; c++) {
        if (emptyNew.walkable[r][c] !== emptyOld.walkable[r][c]) continue;
        expect(grid.walkable[r][c], `(${c}, ${r})`).toBe(old.walkable[r][c]);
      }
    }
    for (let c = 21; c <= 23; c++) expect(grid.walkable[4][c - HOME_MIN_COL], `地毯盖住的厨房第 ${c} 列`).toBe(true);
    for (let c = 2; c <= 4; c++) expect(grid.walkable[4][c - HOME_MIN_COL], `沙发第 ${c} 列`).toBe(false);
    // 地毯在注册表里是 none：有实体、没有碰撞体、写了理由
    const registry = buildHomeEntityRegistry({ defs, placed: [rug], extendedHome: true });
    expect(registry.getResolved('f_rug')?.colliders).toHaveLength(0);
    expect(registry.resolveDefinition(homeFurnitureInstance(defs.get('rug')!, rug).defId)?.nonSolidReason).toMatch(/^rug:/);
    // 旧客厅（没有院子）同样从注册表派生：10 列、只有摆放的家具
    const cottage = buildHomeNavGrid(buildHomeEntityRegistry({ defs, placed: [sofa], extendedHome: false }));
    expect([cottage.cols, cottage.originCol]).toEqual([10, 0]);
    expect(cottage.walkable[4][2]).toBe(false);
    expect(cottage.walkable[4][5]).toBe(true);
  });
});

describe('57 号 M2-4：出生 / 读档 / 换场景 / 家具挪到脚下——脚点永远合法、可达优先、有诊断', () => {
  it('到达点压在大床里：主角出生在最近且同一区的合法点上，诊断记下压着哪块设施', () => {
    stubDomGlobals();
    const registry = buildHomeEntityRegistry({ defs, placed: [], extendedHome: true });
    const colliders = registry.queryMapColliders(HOME_MAP_ID);
    // 卧室大床 x -271..-193、y 208..284：到达点在床正中
    const { sim, dispose } = makeSim({ x: -232, y: 240 }, { x: 300, y: 300 });
    try {
      const pose = sim.getPlayerPose();
      expect(canOccupy(pose, PLAYER_FOOTPRINT, colliders), `出生点 (${pose.x}, ${pose.y}) 不压任何实体`).toBe(true);
      expect(Math.hypot(pose.x + 232, pose.y - 240)).toBeLessThan(80);
      const diag = sim.getFootpointDiagnostics();
      expect(diag).toHaveLength(1);
      expect(diag[0]).toMatchObject({ actorId: 'player', reason: 'initial', reachable: true, fallback: false, hitInstanceIds: ['home:bedroom_bed:0'] });
      expect(diag[0]!.moved).toBeGreaterThan(0);
      // 小伙伴的出生点本来合法：不记诊断
      expect(sim.getPetPose()).toMatchObject({ x: 300, y: 300 });
    } finally {
      dispose();
    }
  });

  it('小伙伴的到达点在餐桌桌腿里：落到桌腿外最近的、同一片可走区域的合法点（桌腿上下都是通的，就近的那一侧）', () => {
    stubDomGlobals();
    const registry = buildHomeEntityRegistry({ defs, placed: [], extendedHome: true });
    const colliders = registry.queryMapColliders(HOME_MAP_ID);
    const { sim, dispose } = makeSim({ x: 996, y: 316 }, { x: 996, y: 262 });
    try {
      const pet = sim.getPetPose();
      expect(canOccupy(pet, PET_FOOTPRINT, colliders), `小伙伴出生点 (${pet.x}, ${pet.y})`).toBe(true);
      expect(Math.hypot(pet.x - 996, pet.y - 262)).toBeLessThan(40);
      // 就近的那一侧：桌腿上沿 258 往上一个身位（圆心到桌腿正好一个半径）
      const gap = Math.max(TABLE.minY - pet.y, pet.y - TABLE.maxY);
      expect(gap, `小伙伴落在 (${pet.x}, ${pet.y})，诊断 ${JSON.stringify(sim.getFootpointDiagnostics()[0])}`).toBeGreaterThanOrEqual(PET_FOOTPRINT.radius - 0.05);
      expect(gap).toBeLessThan(PET_FOOTPRINT.radius + 0.5);
      expect(sim.getFootpointDiagnostics()).toEqual([expect.objectContaining({ actorId: 'pet', reason: 'initial', reachable: true, fallback: false })]);
      expect(sim.getFootpointDiagnostics()[0]!.hitInstanceIds).toContain('home_dining');
    } finally {
      dispose();
    }
  });

  it('家具挪到主角和小伙伴脚下（syncRoom）：两人都回到最近且可达的合法点，不带着重叠继续走', () => {
    stubDomGlobals();
    const { sim, dispose } = makeSim({ x: 720, y: 204 }, { x: 676, y: 244 });
    try {
      expect(sim.getFootpointDiagnostics()).toHaveLength(0);
      // 沙发 3×1 摆在玄关第 16..18 列第 2 行：正好压在两人脚下（x 645..755, y 207..238）
      const sofa = placed('sofa', 16, 2, 'f_sofa_moved_in', 0);
      sim.syncRoom(defs, [sofa], false);
      const colliders = sim.entityGeometry.queryMapColliders(HOME_MAP_ID);
      const pose = sim.getPlayerPose();
      const pet = sim.getPetPose();
      expect(canOccupy(pose, PLAYER_FOOTPRINT, colliders), '主角不压着沙发').toBe(true);
      expect(canOccupy(pet, PET_FOOTPRINT, colliders), '小伙伴不压着沙发').toBe(true);
      expect(Math.hypot(pose.x - 720, pose.y - 204)).toBeLessThan(60);
      expect(Math.hypot(pet.x - 676, pet.y - 244)).toBeLessThan(60);
      const reasons = sim.getFootpointDiagnostics().map((d) => [d.actorId, d.reason, d.reachable, d.fallback]);
      expect(reasons).toEqual([
        ['player', 'furniture_moved', true, false],
        ['pet', 'furniture_moved', true, false],
      ]);
      // 布局没变的 syncRoom 不再记诊断
      sim.syncRoom(defs, [sofa], false);
      expect(sim.getFootpointDiagnostics()).toHaveLength(2);
    } finally {
      dispose();
    }
  });

  it('起身 / 上岸（setPlayerPose 不带 exact）：落点压着实体时解析到合法点', () => {
    stubDomGlobals();
    const { sim, dispose } = makeSim({ x: 996, y: 316 }, { x: 700, y: 300 });
    try {
      // 往餐桌桌腿里「起身」：落在桌腿外最近的、可达的合法点上（哪一侧由螺旋搜索的先后决定），不压实体
      sim.setPlayerPose(996, 262, 'down', { lock: false });
      const pose = sim.getPlayerPose();
      expect(canOccupy(pose, PLAYER_FOOTPRINT, sim.entityGeometry.queryMapColliders(HOME_MAP_ID))).toBe(true);
      expect(Math.hypot(pose.x - 996, pose.y - 262)).toBeLessThan(40);
      expect(sim.getFootpointDiagnostics().at(-1)).toMatchObject({ actorId: 'player', reason: 'pose', reachable: true, fallback: false });
    } finally {
      dispose();
    }
  });

  it('可达优先：最近的合法点在围栏另一侧时，宁可走远一点也落在原来那一侧；找不到可达的才退到最近的并记 fallback', () => {
    // 一圈 1×1 的柜子把第 3 列第 3 行围成一个小口袋；主角压在口袋北边那块柜子里
    const block: FurnitureDef = { ...defs.get('bed')!, id: 'block', w: 1, h: 1, interactive: [], name: 'block', en: 'block', zh: 'block' };
    const localDefs = new Map([['block', block]]);
    const ring: PlacedFurniture[] = [
      placed('block', 2, 2, 'b1'), placed('block', 3, 2, 'b2'), placed('block', 4, 2, 'b3'),
      placed('block', 2, 3, 'b4'), placed('block', 4, 3, 'b5'),
      placed('block', 2, 4, 'b6'), placed('block', 3, 4, 'b7'), placed('block', 4, 4, 'b8'),
    ];
    const registry = buildHomeEntityRegistry({ defs: localDefs, placed: ring, extendedHome: false });
    const coarse = buildHomeNavGrid(registry);
    const nav = buildEntityNavGrid({ registry, mapId: HOME_MAP_ID, bounds: coarse, footprint: PLAYER_FOOTPRINT });
    const inside = (pt: Pt): boolean => pt.x > 120 + PLAYER_FOOTPRINT.radius && pt.x < 160 - PLAYER_FOOTPRINT.radius && pt.y > 240 + PLAYER_FOOTPRINT.radius && pt.y < 280 - PLAYER_FOOTPRINT.radius;
    // 压在北墙 (120..160 × 200..240) 的上沿附近：几何最近的合法点在口袋外面（y ≤ 189），口袋里面那个更远（y ≥ 251）
    const pt = { x: 140, y: 212 };
    expect(canOccupy(pt, PLAYER_FOOTPRINT, registry.queryMapColliders(HOME_MAP_ID))).toBe(false);
    const nearest = resolveReachableFootpoint({ registry, mapId: HOME_MAP_ID, pt, footprint: PLAYER_FOOTPRINT, actorId: 'player', reason: 'save_load' });
    expect(nearest.moved).toBeLessThan(30);
    expect(inside(nearest.to), '几何最近的那一个在口袋外面').toBe(false);
    // 给了同区域判定：参考点最近的可走格是口袋里面那一格，所以落进口袋
    const same = homeSameRegion(nav, pt);
    const reachable = resolveReachableFootpoint({ registry, mapId: HOME_MAP_ID, pt, footprint: PLAYER_FOOTPRINT, actorId: 'player', reason: 'save_load', sameRegion: same });
    expect(inside(reachable.to), `落进口袋：(${reachable.to.x}, ${reachable.to.y})`).toBe(true);
    expect(reachable).toMatchObject({ reachable: true, fallback: false, hitInstanceIds: ['b2'] });
    expect(reachable.moved).toBeGreaterThan(nearest.moved);
    expect(canOccupy(reachable.to, PLAYER_FOOTPRINT, registry.queryMapColliders(HOME_MAP_ID))).toBe(true);
    // 怎么都不可达：退到最近的合法点，如实记 fallback
    const giveUp = resolveReachableFootpoint({ registry, mapId: HOME_MAP_ID, pt, footprint: PLAYER_FOOTPRINT, actorId: 'player', reason: 'save_load', sameRegion: () => false });
    expect(giveUp).toMatchObject({ reachable: false, fallback: true });
    expect(giveUp.moved).toBeCloseTo(nearest.moved, 6);
    // 周围根本没有合法点：退到已校验的出生点；出生点也不合法就原样返回
    const spawn = { x: 300, y: 300 };
    const none = resolveReachableFootpoint({ registry, mapId: HOME_MAP_ID, pt, footprint: PLAYER_FOOTPRINT, actorId: 'player', reason: 'initial', maxRadius: 2, step: 1, spawn });
    expect(none).toMatchObject({ to: spawn, fallback: true, reachable: false });
    const stuck = resolveReachableFootpoint({ registry, mapId: HOME_MAP_ID, pt, footprint: PLAYER_FOOTPRINT, actorId: 'player', reason: 'initial', maxRadius: 2, step: 1, spawn: { x: 140, y: 212 } });
    expect(stuck.to).toEqual(pt);
    // 本来就合法的点：不记 hit、moved = 0
    const fine = resolveReachableFootpoint({ registry, mapId: HOME_MAP_ID, pt: { x: 300, y: 300 }, footprint: PLAYER_FOOTPRINT, actorId: 'player', reason: 'initial' });
    expect(fine).toMatchObject({ moved: 0, reachable: true, fallback: false, hitInstanceIds: [] });
  });
});

describe('57 号 §4-4：家具不能压在角色脚下', () => {
  const petbed = defs.get('petbed')!;
  const rug = defs.get('rug')!;
  const bounds = { minCol: HOME_MIN_COL, maxCol: HOME_MAX_COL };

  it('canPlace 带 actors：宠物垫压着主角就放不下；地毯能垫在脚下；不在那儿的角色不影响', () => {
    // 旧 (37,5) 现为长椅 keep:bench 禁摆缓冲区（不可摆放）；改用长椅右侧真实空地 (39,4)
    expect(canPlace(defs, [], petbed, 37, 5, 0, undefined, bounds), '长椅前禁摆缓冲区不可摆').toBe(false);
    expect(canPlace(defs, [], petbed, 39, 4, 0, undefined, bounds), '院子里空地').toBe(true);
    // 宠物垫 2×1 在格 (39,4)：x 1560..1640、y 280..320；主角站在垫子中心 (1600, 300)
    const player = { x: 1600, y: 300, radius: PLAYER_FOOTPRINT.radius };
    expect(canPlace(defs, [], petbed, 39, 4, 0, undefined, bounds, [player]), '压着主角').toBe(false);
    expect(placementHitsActor(petbed, 39, 4, 0, [player])).toBe(player);
    // 地毯（客厅第 3 列起，宽 w、高 h）能垫在站在它格子里的主角脚下：canPlace 放行、placementHitsActor 为 null
    expect(canPlace(defs, [], rug, 3, 2, 0, undefined, bounds)).toBe(true);
    const rugRect = { x: 3 * CELL, y: (2 + 3) * CELL, w: rug.w * CELL, h: rug.h * CELL };
    const onRug = { x: rugRect.x + rugRect.w / 2, y: rugRect.y + rugRect.h / 2, radius: PLAYER_FOOTPRINT.radius };
    expect(canPlace(defs, [], rug, 3, 2, 0, undefined, bounds, [onRug]), '地毯可以垫在脚下').toBe(true);
    expect(placementHitsActor(rug, 3, 2, 0, [onRug])).toBeNull();
    expect(canPlace(defs, [], defs.get('sofa')!, 3, 2, 0, undefined, bounds, [onRug]), '沙发压着主角').toBe(false);
    // 身位之外就不算压：主角站在宠物垫下方 12 单位（半径 11）
    expect(canPlace(defs, [], petbed, 39, 4, 0, undefined, bounds, [{ x: 1600, y: 332, radius: 11 }])).toBe(true);
    expect(canPlace(defs, [], petbed, 39, 4, 0, undefined, bounds, [{ x: 1600, y: 330, radius: 11 }]), '离垫子 10 单位：圆压到').toBe(false);
  });

  it('RoomSimulation.placementActors：主角（11）+ 站在地上的小伙伴（8）', () => {
    stubDomGlobals();
    const { sim, dispose } = makeSim({ x: 720, y: 204 }, { x: 676, y: 244 });
    try {
      const actors = sim.placementActors();
      expect(actors).toHaveLength(2);
      expect(actors[0]).toMatchObject({ x: 720, y: 204, radius: PLAYER_FOOTPRINT.radius });
      expect(actors[1]).toMatchObject({ x: 676, y: 244, radius: PET_FOOTPRINT.radius });
      // 宠物垫 2×1 摆在玄关第 16..17 列第 2 行（x 640..720、y 200..240）压着两个人：放不下；第 10..11 列第 3 行离两人都远：放得下
      expect(canPlace(defs, [], petbed, 16, 2, 0, undefined, bounds, actors)).toBe(false);
      expect(canPlace(defs, [], petbed, 10, 3, 0, undefined, bounds, actors)).toBe(true);
    } finally {
      dispose();
    }
  });
});

describe('57 号 T04：扔出去的球对着实体碰撞体弹', () => {
  it('没碰到东西就是一条直线；碰到餐桌桌腿就在接触点按法线弹开一次，落点不压实体', () => {
    const registry = buildHomeEntityRegistry({ defs, placed: [], extendedHome: true });
    const colliders = registry.queryMapColliders(HOME_MAP_ID);
    const straight = planBallFlight(registry, HOME_MAP_ID, { x: 600, y: 300 }, { x: 700, y: 300 });
    expect(straight).toEqual({ points: [{ x: 600, y: 300 }, { x: 700, y: 300 }], hitInstanceIds: [] });

    // 从餐桌下方的空地往桌腿里扔：球（半径 5）撞在桌腿下沿 (996, 282)，弹回下方
    const bounced = planBallFlight(registry, HOME_MAP_ID, { x: 996, y: 316 }, { x: 996, y: 240 });
    expect(bounced.points).toHaveLength(3);
    expect(bounced.hitInstanceIds).toContain('home_dining');
    const [, hit, rest] = bounced.points;
    expect(hit!.x).toBeCloseTo(996, 6);
    expect(hit!.y).toBeCloseTo(TABLE.maxY + 5 + 0.01, 1);
    expect(rest!.y).toBeGreaterThan(hit!.y);
    expect(canOccupy(rest!, BALL_FOOTPRINT, colliders), `落点 (${rest!.x}, ${rest!.y}) 不压实体`).toBe(true);
    expect(rest!.y).toBeCloseTo(hit!.y + (hit!.y - 240) * 0.6, 1);
  });

  it('RoomSimulation.planThrownBall 把落点夹在地板范围里', () => {
    stubDomGlobals();
    const { sim, dispose } = makeSim({ x: 996, y: 316 }, { x: 700, y: 300 });
    try {
      const plan = sim.planThrownBall({ x: 996, y: 316 }, { x: 996, y: 240 });
      expect(plan.points).toHaveLength(3);
      expect(plan.hitInstanceIds).toContain('home_dining');
      const far = sim.planThrownBall({ x: 1480, y: 300 }, { x: 1980, y: 400 });
      expect(far.points.at(-1)!.x).toBeLessThanOrEqual(1960 - 24);
      expect(far.points.at(-1)!.y).toBeLessThanOrEqual(360 - 12);
    } finally {
      dispose();
    }
  });
});

describe('57 号 C11：落脚点压进实体 / 水面 / 地板外的印不画，并记进 footprintSuppression', () => {
  class StubNode {
    readonly attrs = new Map<string, string>();
    readonly dataset: Record<string, string> = {};
    readonly style: Record<string, string> = {};
    readonly children: StubNode[] = [];
    markup = '';
    setAttribute(name: string, value: string): void {
      this.attrs.set(name, String(value));
    }
    getAttribute(name: string): string | undefined {
      return this.attrs.get(name);
    }
    set innerHTML(value: string) {
      this.markup = value;
    }
    get innerHTML(): string {
      return this.markup;
    }
    appendChild(child: StubNode): StubNode {
      this.children.push(child);
      return child;
    }
  }

  it('规则本身：桌腿里 = collider；贴着桌沿外侧 = 能落；泳池水面 = water；墙里 = off_floor', () => {
    const registry = buildHomeEntityRegistry({ defs, placed: [], extendedHome: true });
    const rule = footprintLandingRule({
      colliders: () => registry.queryMapColliders(HOME_MAP_ID),
      water: (pt) => isPoolWaterPoint(pt),
      floor: { minX: -600, minY: 120, maxX: 1960, maxY: 360 },
    });
    expect(rule({ x: 1004, y: 270 }, 'human_shoe')).toBe('collider');
    expect(rule({ x: 1004, y: 262 }, 'cat')).toBe('collider');
    // 人形鞋印半宽 4：离桌腿下沿 5 的那一枚不压进去
    expect(rule({ x: 1004, y: 287 }, 'human_shoe')).toBeNull();
    expect(rule({ x: 1004, y: 285 }, 'human_shoe'), '离下沿 3：鞋的外沿压进桌腿').toBe('collider');
    // 小屋的泳池整座是实体：水面上的印按 collider 压下；water 留给只有水域策略、没有碰撞体的开放水面
    expect(rule({ x: 1570, y: 200 }, 'duck')).toBe('collider');
    expect(footprintLandingRule({ colliders: () => [], water: (pt) => isPoolWaterPoint(pt) })({ x: 1570, y: 200 }, 'duck')).toBe('water');
    expect(rule({ x: 300, y: 100 }, 'human_shoe')).toBe('off_floor');
    expect(rule({ x: 300, y: 300 }, 'human_shoe')).toBeNull();
  });

  it('FootprintLayer.track 带规则：贴着桌腿走过去的那一枚不画、不发足音，计数进 footprintSuppression', () => {
    vi.stubGlobal('document', { createElementNS: () => new StubNode() });
    const registry = buildHomeEntityRegistry({ defs, placed: [], extendedHome: true });
    const rule = footprintLandingRule({ colliders: () => registry.queryMapColliders(HOME_MAP_ID) });
    const layer = new FootprintLayer(new StubNode() as unknown as Element);
    const WALK = { key: 'player', kind: 'human_shoe' as const, moving: true, visible: true, surface: 'home_wood' as const };
    // 沿着 y = 285 从东往西走（脚点离桌腿下沿 3：左右脚交替落在 y 279 / 291，压进桌腿的那一侧被压下）
    let footfalls = 0;
    let x = 1024;
    layer.track({ ...WALK, x, y: 285 }, 0, () => void (footfalls += 1), rule);
    for (let i = 1; i <= 12; i++) {
      x -= 12;
      layer.track({ ...WALK, x, y: 285 }, i * 100, () => void (footfalls += 1), rule);
    }
    expect(footprintSuppression.collider, '压进桌腿的那几枚').toBeGreaterThan(0);
    expect(footfalls, '落下来的那几枚都发了足音').toBeGreaterThan(0);
    expect(footfalls, '每一枚落下来的印都发了足音').toBeLessThanOrEqual(12);
    expect(layer.activeCount).toBeGreaterThanOrEqual(1);
    // 不带规则：同样的走法每一枚都画，一枚也不压
    resetFootprintSuppression();
    const plain = new FootprintLayer(new StubNode() as unknown as Element);
    plain.track({ ...WALK, key: 'plain', x: 1024, y: 285 }, 0);
    for (let i = 1; i <= 12; i++) plain.track({ ...WALK, key: 'plain', x: 1024 - i * 12, y: 285 }, i * 100);
    expect(plain.activeCount).toBe(1);
    expect(footprintSuppression.collider).toBe(0);
  });
});

describe('57 号 M2：门叶 collider 跟着门的开合（纯注册表部分；RoomSimulation 的推进见 doc50AutoDoor）', () => {
  it('默认按「开」登记：门洞里没有碰撞体；写成关着就是斜门线上一堵 2 厚的薄墙，扫掠过不去', async () => {
    const entities = await import('../../../src/core/scene/home/homeEntities');
    const registry = entities.buildHomeEntityRegistry({ defs: new Map(), placed: [], extendedHome: true });
    const playerId = entities.HOME_DOOR_LEAF_ID;
    expect(registry.getResolved(playerId)?.colliders, '默认开着：门叶 collider 停用').toHaveLength(0);
    const closed = entities.homeDoorLeafInstance(false);
    registry.updateInstance(closed);
    const leaf = registry.getResolved(playerId)!.colliders[0]!;
    // 双扇关严时封住原轨上靠下的新门洞。厚 2、y 140..260。
    expect(leaf.aabb).toEqual({ minX: 1231, minY: 140, maxX: 1257, maxY: 260 });
    const colliders = registry.queryMapColliders(HOME_MAP_ID);
    const doorLineAt = (y: number): number => 1244 + 0.2 * (y - 200);
    const through = sweepMove({ x: 1220, y: 200 }, { x: 60, y: 0 }, PLAYER_FOOTPRINT, colliders);
    expect(through.blocked).toBe(true);
    expect(through.hitInstanceIds).toContain(playerId);
    expect((doorLineAt(through.pos.y) - 1 - through.pos.x) / Math.hypot(1, 0.2), '停下时脚点圆心离斜门线室内侧面至少一个半径，没穿斜面').toBeGreaterThanOrEqual(PLAYER_FOOTPRINT.radius - 1e-6);
    expect(canOccupy(through.pos, PLAYER_FOOTPRINT, colliders), '停下时不压着门叶').toBe(true);
    // 开够以后：同一条路直接走过去
    registry.updateInstance(entities.homeDoorLeafInstance(true));
    const open = sweepMove({ x: 1220, y: 200 }, { x: 60, y: 0 }, PLAYER_FOOTPRINT, registry.queryMapColliders(HOME_MAP_ID));
    expect(open.blocked).toBe(false);
    expect(open.pos.x).toBeCloseTo(1280, 6);
    expect(open.pos.y).toBeCloseTo(200, 6);
  });
});
