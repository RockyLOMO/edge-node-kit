/**
 * 50 号 §4–5（M2）：连续院子——六区 50 列、旧坐标不动、自动门门洞和走廊、泳池 / 宠物小屋 / 长椅 / 许愿池真实可达、
 * 摆放禁区（49↔50 联动）、室内外家具、院子里的表面、整屋渲染里有院子的全部设施。
 */
import { describe, expect, it } from 'vitest';
import { resolveChairSeatPose } from '../../../src/core/interaction/seats';
import { loadContent, freshSave } from '../../helpers';
import { parseFakeSvg } from '../../fakeSvg';
import { roomOf } from '../../../src/core/rules';
import {
  BUILT_IN_HOME_FOOTPRINTS,
  CELL,
  GARDEN,
  HOME_KEEP_CLEAR,
  HOME_MAX_COL,
  HOME_MIN_COL,
  HOME_TOTAL_COLS,
  HOME_VIEW_W,
  HOME_WORLD_MAX_X,
  HOME_WORLD_MIN_X,
  HOME_WORLD_W,
  HOME_ZONES,
  OUTDOOR_FURNITURE,
  isPoolWaterPoint,
  canPlace,
  cellsOf,
  inBounds,
  isGardenX,
  repairIllegalPlacements,
  zoneBounds,
  zoneForX,
} from '../../../src/core/home/room';
import { BUILT_IN_HOME_OBJECT_MAP, BUILT_IN_HOME_OBJECTS } from '../../../src/core/home/homeObjects';
import { buildNavGrid, findPath, isPixelWalkable } from '../../../src/core/home/roomNav';
import { computeCameraMetrics, zoneCameraX, zoneForCamera } from '../../../src/ui/interaction/sceneCamera';
import { buildHomeSurfaces, gardenSurfaces, surfaceAvailable } from '../../../src/core/scene/actor/surfaceAttachment';
import { renderRoomSVG } from '../../../src/renderers/home/roomScene';
import { renderGardenAutoDoor } from '../../../src/renderers/home/gardenScene';
import { renderSlidingDoorPanels } from '../../../src/renderers/objects/door';
import { bindSlidingDoorLeaves } from '../../../src/ui/scene/interaction/slidingDoorView';
import { ActorPoseController } from '../../../src/ui/scene/actor/actorPoseController';
import type { PlacedFurniture } from '../../../src/core/types';
import { HOME_MAP_ID, HOME_SHAPED_BUILT_IN_IDS, buildHomeEntityRegistry, homeBuiltInPlacementShapes, homeOwnerInstanceIds } from '../../../src/core/scene/home/homeEntities';
import { buildHomeNavGrid } from '../../../src/core/home/homeStarterLayout';
import { canOccupy, circleFootprint, sweepMove } from '../../../src/core/scene/navigation/collision';
import { AUTO_DOOR_DEFAULTS, doorLineX } from '../../../src/core/scene/interaction/autoDoor';
import { PET_FOOTPRINT, PLAYER_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';

const content = loadContent();
const defs = content.furniture;
const homeNav = (items: readonly PlacedFurniture[] = []) => buildNavGrid(defs, items, { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
const count = (svg: string, needle: string): number => svg.split(needle).length - 1;
const cellCenter = (col: number, row: number): { x: number; y: number } => ({ x: col * CELL + CELL / 2, y: (row + 3) * CELL + CELL / 2 });

describe('50 号 §4 / 62 号 V3：六区 2560 宽，扩建后六区坐标', () => {
  it('世界 -600..1960 共 64 列；院子是第 31..48 列；按新区域分界', () => {
    expect([HOME_MIN_COL, HOME_MAX_COL, HOME_TOTAL_COLS]).toEqual([-15, 49, 64]);
    expect([HOME_WORLD_MIN_X, HOME_WORLD_MAX_X, HOME_WORLD_W]).toEqual([-600, 1960, 2560]);
    expect(HOME_VIEW_W).toBe(580);
    expect(HOME_ZONES.map((z) => z.id)).toEqual(['bathroom', 'bedroom', 'living', 'entryway', 'kitchen', 'garden']);
    expect(HOME_ZONES.find((z) => z.id === 'garden')).toMatchObject({ en: 'Garden', zh: '院子', minCol: 31, maxCol: 49 });
    const old: Array<[number, string]> = [
      [-600, 'bathroom'],
      [-361, 'bathroom'],
      [-360, 'bedroom'],
      [-1, 'bedroom'],
      [0, 'living'],
      [559, 'living'],
      [560, 'entryway'],
      [879, 'entryway'],
      [880, 'kitchen'],
      [1239, 'kitchen'],
      [1240, 'garden'],
      [1959, 'garden'],
    ];
    for (const [x, zone] of old) expect(zoneForX(x), String(x)).toBe(zone);
    expect(zoneBounds('garden')).toEqual({ minCol: 31, maxCol: 49 });
    expect(zoneBounds('kitchen')).toEqual({ minCol: 22, maxCol: 31 });
    expect([isGardenX(1239), isGardenX(1240), isGardenX(1640)]).toEqual([false, true, true]);
  });

  it('院子的几何和格位同源：泳池、宠物小屋、长椅、许愿池都落在自己的格位上', () => {
    const fp = (id: string) => BUILT_IN_HOME_FOOTPRINTS.find((f) => f.id === id)!;
    expect(GARDEN.door).toEqual({ x: 1244, y1: 140, y2: 260, slant: 0.2, openMs: 520, closeMs: 590, passableAt: 0.6, indoorWaitX: 1228, outdoorWaitX: 1260 });
    expect(GARDEN.pool).toMatchObject({ minX: 1400, maxX: 1640, waterMinX: 1414, waterMaxX: 1626 });
    expect([fp('garden_pool').minX, fp('garden_pool').maxX, fp('garden_pool').minY, fp('garden_pool').maxY]).toEqual([35, 41, 1, 3]);
    // 泳池入水点在池子正下方那一行（能走），不在池子里
    const nav = homeNav();
    expect(isPixelWalkable(nav, GARDEN.poolEntry.outside.x, GARDEN.poolEntry.outside.y)).toBe(true);
    expect(isPixelWalkable(nav, GARDEN.poolEntry.inside.x, GARDEN.poolEntry.inside.y)).toBe(false);
    expect(isPixelWalkable(nav, GARDEN.poolEntry.sideExit.x, GARDEN.poolEntry.sideExit.y)).toBe(true);
    // 每个设施都有一个登记过的可点对象，走过去站的点都是能走的地面
    for (const id of ['garden_auto_door', 'garden_pool', 'garden_pet_house', 'garden_bench', 'garden_wish_fountain']) {
      const obj = BUILT_IN_HOME_OBJECT_MAP.get(id);
      expect(obj, id).toBeDefined();
      expect(obj!.zone, id).toBe('garden');
      expect(isPixelWalkable(nav, obj!.standX, obj!.standY), `${id} 的停靠点`).toBe(true);
    }
    for (const t of GARDEN.trees) expect(BUILT_IN_HOME_OBJECT_MAP.get(t.id)?.fn, t.id).toBe('garden_deco');
    for (const l of GARDEN.lamps) expect(BUILT_IN_HOME_OBJECT_MAP.get(l.id)?.fn, l.id).toBe('garden_deco');
    expect(GARDEN.trees).toHaveLength(5);
    expect(GARDEN.lamps).toHaveLength(4);
    expect(GARDEN.flowers).toHaveLength(7);
    expect(GARDEN.mats).toHaveLength(2);
    // 树干只挡自己那一格
    for (const t of GARDEN.trees) {
      const col = Math.floor(t.x / CELL);
      const row = Math.floor((t.y - 120) / CELL);
      expect(fp(t.id), t.id).toMatchObject({ minX: col, maxX: col + 1, minY: row, maxY: row + 1, blocksNav: true });
    }
  });
});

describe('50 号 §4–5：从厨房真的能走到院子的每个地方', () => {
  it('自动门路口在 y=200，路径穿过斜门洞且门下布置仍留空', () => {
    const nav = homeNav();
    const door = GARDEN.door;
    for (const row of [1, 2]) {
      const path = findPath(nav, cellCenter(30, row), cellCenter(31, row));
      expect(path.length, `第 ${row} 行穿门`).toBeGreaterThan(0);
    }
    // 门下面那三格（花园侧的墙脚）不能走
    for (const row of [3, 4, 5]) expect(isPixelWalkable(nav, ...Object.values(cellCenter(31, row)) as [number, number]), `花园侧墙脚 第 ${row} 行`).toBe(false);
    // 从厨房（餐桌下面那一行）走到院子最远处，穿门线的地方都在门洞里
    const far = findPath(nav, cellCenter(26, 5), cellCenter(48, 4));
    expect(far.length).toBeGreaterThan(0);
    let prev = cellCenter(26, 5);
    for (const pt of far) {
      const fromSide = prev.x - doorLineX(door, prev.y);
      const toSide = pt.x - doorLineX(door, pt.y);
      if (fromSide * toSide < 0) {
        const t = fromSide / (fromSide - toSide);
        const y = prev.y + (pt.y - prev.y) * t;
        expect(y).toBeGreaterThanOrEqual(GARDEN.door.y1);
        expect(y).toBeLessThanOrEqual(GARDEN.door.y2);
      }
      prev = pt;
    }
    expect(door.y2 - door.y1).toBe(120);
    // 门口的通行走廊（第 30..32 列、第 1..2 行）都是空地
    for (const col of [30, 31, 32]) for (const row of [1, 2]) expect(isPixelWalkable(nav, ...Object.values(cellCenter(col, row)) as [number, number]), `${col},${row}`).toBe(true);
  });

  it('厨房餐桌 x1000..1080、y240..280 不挡门；从厨房、客厅、玄关都能走到泳池、长椅、许愿池和宠物小屋门口', () => {
    const nav = homeNav();
    const dining = BUILT_IN_HOME_FOOTPRINTS.find((f) => f.id === 'dining')!;
    expect([dining.minX * CELL, dining.maxX * CELL, (dining.minY + 3) * CELL, (dining.maxY + 3) * CELL]).toEqual([1000, 1080, 240, 280]);
    const starts = { kitchen: cellCenter(23, 5), living: { x: 200, y: 300 }, entry: cellCenter(18, 4) };
    const goals: Record<string, { x: number; y: number }> = {
      pool: GARDEN.poolEntry.outside,
      bench: { x: GARDEN.bench.seats[0].x, y: 340 },
      fountain: GARDEN.fountain.approach,
      petHouse: GARDEN.petHouse.door,
      mat1: GARDEN.mats[0],
      mat2: GARDEN.mats[1],
      farCorner: cellCenter(47, 4),
    };
    for (const [fromName, from] of Object.entries(starts)) {
      for (const [goalName, to] of Object.entries(goals)) {
        const path = findPath(nav, from, to);
        expect(path.length, `${fromName} → ${goalName}`).toBeGreaterThan(0);
      }
    }
    // 院子的外围一圈（右边、下面）出不去：界外的点不可走，最远只能走到第 48 列 / 第 5 行的格心
    expect(isPixelWalkable(nav, 1961, 200)).toBe(false);
    expect(isPixelWalkable(nav, 1000, 361)).toBe(false);
    expect(isPixelWalkable(nav, 1940, 180)).toBe(true);
    const far = findPath(nav, { x: 200, y: 300 }, cellCenter(47, 4));
    for (const pt of far) {
      expect(pt.x).toBeGreaterThanOrEqual(HOME_WORLD_MIN_X);
      expect(pt.x).toBeLessThanOrEqual(HOME_WORLD_MAX_X);
      expect(pt.y).toBeLessThanOrEqual(360);
    }
  });

  it('走过去的路一定经过门洞的那三行（不会从别的地方穿出去）', () => {
    const nav = homeNav();
    const path = findPath(nav, { x: 200, y: 300 }, GARDEN.petHouse.door);
    let prev = { x: 200, y: 300 };
    let crossings = 0;
    for (const pt of path) {
      if ((prev.x - GARDEN.door.x) * (pt.x - GARDEN.door.x) < 0) {
        crossings += 1;
        const t = (GARDEN.door.x - prev.x) / (pt.x - prev.x);
        const y = prev.y + (pt.y - prev.y) * t;
        expect(y).toBeGreaterThanOrEqual(GARDEN.door.y1);
        expect(y).toBeLessThanOrEqual(GARDEN.door.y2);
      }
      prev = pt;
    }
    expect(crossings).toBe(1);
  });
});

describe('50 号 §4 / 49↔50 联动：摆放禁区', () => {
  const bounds = { minCol: HOME_MIN_COL, maxCol: HOME_MAX_COL };
  const sofa = defs.get('sofa')!;
  const petbed = defs.get('petbed')!;
  const painting = defs.get('painting')!;
  const lamp = defs.get('lamp')!;

  it('室内家具不能搬进院子；明确能户外的（宠物垫、食盆、花盆、帐篷……）可以；墙上的东西院子里没有墙可挂', () => {
    expect([...OUTDOOR_FURNITURE]).toEqual(expect.arrayContaining(['petbed', 'dog_cushion', 'paw_bowl', 'pet_fountain', 'plant', 'flower', 'star_tent', 'bunny_slide', 'toy_tunnel']));
    for (const id of OUTDOOR_FURNITURE) expect(defs.has(id), id).toBe(true);
    expect(canPlace(defs, [], sofa, 35, 5, 0, undefined, bounds), '沙发在院子里').toBe(false);
    expect(canPlace(defs, [], petbed, 34, 4, 0, undefined, bounds), '宠物垫在院子里').toBe(true);
    expect(canPlace(defs, [], petbed, 2, 4, 0, undefined, bounds), '宠物垫在客厅').toBe(true);
    expect(canPlace(defs, [], sofa, 1, 4, 0, undefined, bounds), '沙发在客厅').toBe(true);
    expect(canPlace(defs, [], painting, 35, -2, 0, undefined, bounds), '挂画在院子里').toBe(false);
    expect(canPlace(defs, [], painting, 2, -2, 0, undefined, bounds), '挂画在客厅').toBe(true);
    expect(inBounds(sofa, 46, 5, 0, bounds), '三格宽的沙发正好放满 46..48 三列：是界内').toBe(true);
    expect(inBounds(sofa, 47, 5, 0, bounds), '47..49 越出最右一列：越界').toBe(false);
    expect(inBounds(lamp, 48, 5, 0, bounds)).toBe(true);
    expect(inBounds(lamp, 49, 5, 0, bounds)).toBe(false);
  });

  it('自动门两侧的通行走廊、泳池入 / 出水的落点、宠物小屋门口、长椅和许愿池前面不能摆东西（49↔50 联动）', () => {
    const forbidden: Array<[string, number, number]> = [
      ['门内走廊', 30, 1],
      ['门外走廊', 31, 2],
      ['门外右侧', 32, 1],
      ['泳池入水点', 37, 3],
      ['泳池右边的备用出水点', 41, 2],
      ['宠物小屋门口', 45, 2],
      ['宠物小屋门洞', 45, 1],
      ['许愿池前', 42, 5],
      ['长椅前', 38, 5],
    ];
    for (const [name, col, row] of forbidden) {
      expect(canPlace(defs, [], petbed, col, row, 0, undefined, bounds), name).toBe(false);
    }
    // 固定设施自己占的格子也不能摆
    for (const [name, col, row] of [
      ['泳池', 36, 2],
      ['门下面的墙脚', 31, 4],
      ['宠物小屋屋身', 44, 0],
      ['花坛', 35, 5],
      ['树干', 33, 0],
      ['长椅', 37, 3],
      ['许愿池', 42, 4],
    ] as const) {
      expect(canPlace(defs, [], petbed, col, row, 0, undefined, bounds), name).toBe(false);
    }
    // 院子里别的地方可以摆户外适用的东西
    for (const [col, row] of [
      [39, 4],
      [34, 4],
      [34, 0],
      [40, 0],
      [47, 3],
    ] as const) {
      expect(canPlace(defs, [], petbed, col, row, 0, undefined, bounds), `${col},${row}`).toBe(true);
    }
    // 旧客厅（0..9）没有院子，也没有这些限制
    expect(canPlace(defs, [], lamp, 19, 1, 0)).toBe(false);
    expect(HOME_KEEP_CLEAR.every((rc) => rc.blocksNav === false), '禁区只拦摆放，不拦走路').toBe(true);
    expect(HOME_KEEP_CLEAR.map((rc) => rc.id)).toEqual([
      'keep:door-corridor',
      'keep:pool-entry',
      'keep:pool-side-exit',
      'keep:pet-house-door',
      'keep:fountain',
      'keep:bench',
      'keep:swing',
    ]);
  });

  it('旧档里摆在禁区里的家具会被最小迁移：先在同一个区域找空位，不删除', () => {
    const stray: PlacedFurniture = { instanceId: 's1', furnitureId: 'lamp', x: 30, y: 1, rotation: 0, z: 0, state: {}, placedAt: 1 } as PlacedFurniture;
    const inGarden: PlacedFurniture = { ...stray, instanceId: 's2', furnitureId: 'sofa', x: 37, y: 4 } as PlacedFurniture;
    const keep: PlacedFurniture = { ...stray, instanceId: 's3', x: 2, y: 4 } as PlacedFurniture;
    const { furniture, repairs } = repairIllegalPlacements(defs, [stray, inGarden, keep], bounds);
    expect(furniture).toHaveLength(2);
    expect(furniture.find((p) => p.instanceId === 's3'), '合法的不动').toEqual(keep);
    expect(repairs.map((r) => [r.instanceId, r.action])).toEqual([
      ['s1', 'relocated'],
      ['s2', 'returned_to_inventory'],
    ]);
    for (const p of furniture) expect(canPlace(defs, furniture.filter((o) => o !== p), defs.get(p.furnitureId)!, p.x, p.y, p.rotation, p.instanceId, bounds), p.instanceId).toBe(true);
    // 再跑一遍：幂等
    expect(repairIllegalPlacements(defs, furniture, bounds).repairs).toEqual([]);
  });
});

describe('50 号 §4：镜头的分区', () => {
  it('厨房的镜头回到厨房自己（1060 居中），院子的镜头居中；两个分区各自认得出来', () => {
    const m = computeCameraMetrics(1180, 820);
    expect(zoneCameraX('kitchen', m)).toBeCloseTo(1060 - m.viewW / 2, 3);
    expect(zoneCameraX('garden', m)).toBeCloseTo(1600 - m.viewW / 2, 3);
    for (const zone of HOME_ZONES) {
      const cam = zoneCameraX(zone.id, m);
      expect(cam).toBeGreaterThanOrEqual(m.minCamX);
      expect(cam).toBeLessThanOrEqual(m.maxCamX);
      expect(zoneForCamera(cam, m, zone.id), zone.id).toBe(zone.id);
    }
  });
});

describe('50 号 §4 / §6：院子里的面（和 49 号同一份契约）', () => {
  it('泳池水面随时能下（人工泳池常常是满的）、只给鸭子；垫子四种伙伴都能趴；宠物小屋是遮蔽；树只有猫能上', () => {
    const all = buildHomeSurfaces({ nav: homeNav(), defs, placed: [] });
    const pool = all.find((d) => d.id === 'builtin:garden_pool#water')!;
    expect(pool).toMatchObject({ kind: 'water', alwaysWet: true, species: ['duck'], mountMs: 600, dismountMs: 600 });
    expect(surfaceAvailable(pool, {}), '不用等放水').toBe(true);
    expect(surfaceAvailable(pool, { waterOn: [] })).toBe(true);
    expect(surfaceAvailable(pool, { playerUsing: ['builtin:garden_pool'] }), '主人在游泳时小伙伴不下').toBe(false);
    expect(pool.approachAnchors).toContainEqual(GARDEN.poolEntry.outside);
    expect(pool.exitAnchors).toContainEqual(GARDEN.poolEntry.sideExit);
    expect(pool.surfaceAnchor.y).toBeLessThan(GARDEN.pool.waterMaxY);
    const mats = all.filter((d) => d.kind === 'rest' && d.owner.startsWith('builtin:garden_mat_'));
    expect(mats.map((d) => d.id)).toEqual(['builtin:garden_mat_1#top', 'builtin:garden_mat_2#top']);
    for (const m of mats) expect(m.species, m.id).toEqual(['cat', 'dog', 'rabbit', 'duck']);
    const house = all.find((d) => d.id === 'builtin:garden_pet_house#inside')!;
    expect(house).toMatchObject({ kind: 'shelter', surfaceAnchor: GARDEN.petHouse.inside });
    expect(house.approachAnchors[0]).toEqual(GARDEN.petHouse.door);
    const trees = all.filter((d) => d.kind === 'perch' && d.owner.startsWith('builtin:garden_tree'));
    expect(trees).toHaveLength(5);
    for (const t of trees) expect(t.species).toEqual(['cat']);
    for (const t of trees) expect(isPixelWalkable(homeNav(), t.approachAnchors[0].x, t.approachAnchors[0].y)).toBe(true);
  });

  it('导航没铺到院子的旧客厅不登记院子的面；也可以明确关掉', () => {
    const oldNav = buildNavGrid(defs, [], { minCol: HOME_MIN_COL, cols: 32 });
    expect(buildHomeSurfaces({ nav: oldNav, defs, placed: [] }).some((d) => d.owner.startsWith('builtin:garden_'))).toBe(false);
    expect(buildHomeSurfaces({ nav: homeNav(), defs, placed: [], garden: false }).some((d) => d.owner.startsWith('builtin:garden_'))).toBe(false);
    expect(gardenSurfaces(homeNav())).toHaveLength(9);
  });
});

describe('50 号 §4–5：整屋渲染', () => {
  const render = (over: Record<string, unknown> = {}): string => {
    const save = freshSave(content);
    const room = roomOf(save, 'home');
    return renderRoomSVG(content, room, { liveSim: true, character: { appearance: save.profile.appearance, outfit: save.profile.outfit }, ...over });
  };

  it('大宅里有院子：天空草地、五棵树、四盏灯、四块花坛、泳池、宠物小屋、长椅、许愿池、两块垫子和自动门；旧客厅没有', () => {
    const svg = render();
    expect(count(svg, 'class="garden-backdrop"')).toBe(1);
    expect(count(svg, 'class="garden-tree')).toBe(5);
    expect(count(svg, 'class="garden-tree is-blossom"')).toBe(2);
    expect(count(svg, 'class="garden-lamp"')).toBe(4);
    expect(count(svg, 'class="garden-flower-bed"')).toBe(7);
    expect(count(svg, 'class="garden-pool"')).toBe(1);
    expect(count(svg, 'class="garden-pool-front"')).toBe(1);
    expect(count(svg, 'data-home-prop="garden_pet_house"')).toBe(1);
    expect(count(svg, 'data-home-prop="garden_bench"')).toBe(1);
    expect(count(svg, 'data-home-prop="garden_wish_fountain"')).toBe(1);
    expect(count(svg, 'class="garden-mat"')).toBe(2);
    expect(count(svg, 'data-home-prop="garden_auto_door"')).toBe(1);
    expect(svg).toContain('viewBox="-90.0 0 580 360"');
    // 旧客厅（不是大宅）没有院子
    const save = freshSave(content);
    const legacy = renderRoomSVG(content, { ...roomOf(save, 'home'), roomId: `${save.profile.characterId}:cottage` }, {});
    expect(legacy).not.toContain('garden');
    // 不再在厨房右边铺一块「柔和延伸」的厨房色
    expect(render()).not.toContain('<rect x="800" y="0" width="300" height="120"');
  });

  const gardenMarkup = (openness: number) => renderGardenAutoDoor(openness).map(part => part.markup).join('');

  it('共享滑轨原位更新小屋和超市的双扇，实例裁切不串门', () => {
    const assembly = parseFakeSvg(gardenMarkup(0));
    const home = assembly.querySelector('[data-sliding-door]');
    const near = assembly.querySelector('[data-home-part-of]');
    const market = parseFakeSvg(renderSlidingDoorPanels({ id: 'gate_restroom', width: 48, height: 32, openness: 0, variant: 'restroom' })).querySelector('[data-sliding-door]');
    expect(home?.querySelector('clipPath')?.getAttribute('id')).not.toBe(market?.querySelector('clipPath')?.getAttribute('id'));

    for (const door of [home, market]) {
      expect(door).toBeTruthy();
      const update = bindSlidingDoorLeaves(door as unknown as SVGGElement, undefined, door === home ? { end: near as unknown as SVGGElement } : undefined);
      const start = door!.querySelector('[data-sliding-leaf="start"]');
      const end = (door === home ? near : door)!.querySelector('[data-sliding-leaf="end"]');
      expect(start).toBeTruthy();
      expect(end).toBeTruthy();
      const offsets = () => [start?.getAttribute('transform'), end?.getAttribute('transform')];
      update(0.5);
      expect(door!.getAttribute('data-door-open')).toBe('50');
      expect(offsets()).toEqual(door === home
        ? ['translate(-18.33 -91.67)', 'translate(18.33 91.67)']
        : ['translate(-12 0)', 'translate(12 0)']);
      update(1.25);
      expect(door!.getAttribute('data-door-open')).toBe('100');
      update(0);
      expect(offsets()).toEqual(['translate(0 0)', 'translate(0 0)']);
      expect(door!.querySelector('[data-sliding-leaf="start"]')).toBe(start);
      expect((door === home ? near : door)!.querySelector('[data-sliding-leaf="end"]')).toBe(end);
    }
  });

  it('院门居中对准石路，垂直门柱接厨房墙，两片薄玻璃沿斜轨让开', () => {
    const closed = parseFakeSvg(render({ gardenDoorOpen: 0 }));
    const door = closed.querySelector('[data-home-prop="garden_auto_door"]');
    const rear = closed.querySelector('[data-garden-door-rear-jamb]');
    const walls = closed.querySelectorAll('[data-home-wall="garden_door_wall"]');
    const [wall, tail] = walls;
    const leaf = door?.querySelector('[data-sliding-leaf="start"]');
    const nearLeaf = closed.querySelector('[data-sliding-leaf="end"]');
    const pane = leaf?.querySelector('[data-garden-door-pane]');
    expect(closed.querySelectorAll('[data-sliding-leaf]')).toHaveLength(2);
    expect((GARDEN.door.y1 + GARDEN.door.y2) / 2).toBe(GARDEN.path[0].y);
    expect(GARDEN.door.x).toBe(GARDEN.path[0].x);
    expect(leaf?.parentNode?.getAttribute('clip-path')).toMatch(/^url\(#sliding-door-/);
    expect(leaf?.getAttribute('transform')).toBe('translate(0 0)');
    expect(nearLeaf?.getAttribute('transform')).toBe('translate(0 0)');
    expect(walls).toHaveLength(2);
    for (const section of [rear, ...walls]) expect(section?.parentNode).toBe(door?.parentNode);
    expect(rear?.getAttribute('data-sort-y')).toBe(String(GARDEN.door.y1));
    expect(door?.getAttribute('data-sort-y')).toBe('170');
    expect(closed.querySelector('[data-home-part-of="garden_auto_door"]')?.getAttribute('data-sort-y')).toBe('230');
    expect(walls.map(section => section.getAttribute('data-sort-y'))).toEqual(['285', '335']);

    const shell = closed.querySelectorAll('clipPath').find(clip => clip.getAttribute('id')?.startsWith('kitchenShell_'));
    expect(shell?.querySelector('polygon')?.getAttribute('points')).toBe('880,0 1232,0 1232,140 1276,360 880,360');
    const column = rear?.querySelector('rect[data-garden-wall-face]');
    expect(['x', 'y', 'width', 'height'].map(attr => column?.getAttribute(attr))).toEqual(['1227', '0', '10', '140']);
    expect(pane?.getAttribute('points')).toBe('1227,30 1239,90 1239,200 1227,140');
    expect(nearLeaf?.querySelector('[data-garden-door-pane]')?.getAttribute('points')).toBe('1239,90 1251,150 1251,260 1239,200');
    expect(leaf?.querySelector('[data-garden-door-top]')?.getAttribute('points')).toBe('1227,30 1237,30 1249,90 1239,90');
    expect(leaf?.querySelector('[data-garden-glass-edge]')?.getAttribute('stroke-width')).toBe('1');
    expect(wall?.querySelector('[data-garden-wall-end]')?.getAttribute('points')).toBe('1251,150 1261,150 1261,260 1251,260');
    expect(walls.map(section => section.querySelectorAll('[data-garden-wall-end]').length)).toEqual([1, 1]);
    expect(wall?.querySelector('[data-garden-wall-cap]')?.getAttribute('points')).toBe('1251,150 1261,150 1271,200 1261,200');
    expect(wall?.querySelector('[data-garden-wall-base]')?.getAttribute('points')).toBe('1251,260 1261,310');
    expect(tail?.querySelector('[data-garden-wall-base]')?.getAttribute('points')).toBe('1261,310 1271,360');
    expect(closed.querySelector('[data-garden-wall-contact]')).toBeTruthy();

    const passable = parseFakeSvg(gardenMarkup(AUTO_DOOR_DEFAULTS.passableAt));
    expect(passable.querySelector('[data-sliding-leaf="start"]')?.getAttribute('transform')).toBe('translate(-22 -110)');
    expect(passable.querySelector('[data-sliding-leaf="end"]')?.getAttribute('transform')).toBe('translate(22 110)');
    expect(render({ gardenDoorOpen: 0.37 })).toContain('data-door-open="37"');
    expect(gardenMarkup(4)).toContain('data-door-open="100"');
    expect(gardenMarkup(-1)).toContain('data-door-open="0"');
  });

  it('树冠及树的点按范围从外墙外缘开始，室内和移门保留各自绘制范围', () => {
    const svg = parseFakeSvg(render({ surface: { snow: 3, wet: 0, puddle: 0 } }));
    const clip = svg.querySelectorAll('clipPath').find(node => node.getAttribute('id')?.startsWith('gardenExterior_'));
    expect(clip?.querySelector('polygon')?.getAttribute('points')?.trim().split(/\s+/)).toEqual([
      '1237,0', '2260,0', '2260,360', '1281,360', '1237,140',
    ]);
    const tree = svg.querySelector('[data-home-prop="garden_tree_shade_01"]');
    const canopy = tree?.querySelector('[data-garden-tree-canopy]');
    const url = `url(#${clip?.getAttribute('id')})`;
    expect(canopy?.getAttribute('clip-path')).toBe(url);
    expect(canopy?.querySelectorAll('.garden-snow-cap')).toHaveLength(3);
    expect(tree?.querySelector('[data-garden-tree-hit]')?.getAttribute('clip-path')).toBe(url);
    const door = svg.querySelector('[data-home-prop="garden_auto_door"]');
    expect(door?.querySelector('[data-sliding-leaf]')?.parentNode?.getAttribute('clip-path')).toMatch(/^url\(#sliding-door-/);
  });

  it('泳池里的人：泳装、只露上半身、排在池水前片后面；标记成 pool 座位', () => {
    const seat = { id: 'garden_pool', x: GARDEN.poolEntry.inside.x, y: GARDEN.pool.waterMaxY - 4, facing: 'up' as const, kind: 'pool' as const, fx: 'swim' as const };
    const svg = render({ seat });
    expect(svg).toContain('char-seat-pool');
    expect(svg).toContain('data-bath-mode="true"');
    const swimmer = svg.indexOf('char-seat-pool');
    const front = svg.indexOf('class="garden-pool-front"');
    expect(swimmer).toBeGreaterThan(-1);
    expect(swimmer).toBeLessThan(front);
    expect(svg).toContain('data-seat-kind="pool"');
    expect(svg).toContain('data-bath-swimwear="true"');
    expect(svg).toContain('clip-path="url(#bathBodyClip_');
    // 在池子前面（更靠下）站着的人画在池水前片后面之后
    const standing = render({ charPose: { x: 1512, y: 270, facing: 1, facingDir: 'up' as const, selected: false } });
    expect(standing.indexOf('data-entity="player"')).toBeGreaterThan(standing.indexOf('class="garden-pool-front"'));
  });

  it('下水以后只能在水面里游：入水点、点过的水面在范围里，池沿和外面不算', () => {
    expect(isPoolWaterPoint(GARDEN.poolEntry.inside), '入水点').toBe(true);
    expect(isPoolWaterPoint(GARDEN.poolEntry.sideExit), '侧向出口在池子右边的池沿上，是人站的地方').toBe(false);
    expect(isPoolWaterPoint({ x: 1570, y: 200 })).toBe(true);
    expect(isPoolWaterPoint({ x: 1428, y: 232 })).toBe(true);
    expect(isPoolWaterPoint({ x: 1427, y: 200 }), '左边池沿').toBe(false);
    expect(isPoolWaterPoint({ x: 1613, y: 200 }), '右边池沿').toBe(false);
    expect(isPoolWaterPoint({ x: 1540, y: 191 }), '上面池沿').toBe(false);
    expect(isPoolWaterPoint({ x: 1540, y: 233 }), '下面池沿').toBe(false);
    expect(isPoolWaterPoint(GARDEN.poolEntry.outside), '岸上的落点').toBe(false);
  });

  it('游到另一处水面：座位的锚点跟着走、上岸的落点不变；没锁定的姿态不能挪', () => {
    const pose = new ActorPoseController();
    const inside = GARDEN.poolEntry.inside;
    const outside = GARDEN.poolEntry.outside;
    pose.enterSeat({ targetRef: { sceneId: 'home', kind: 'builtin', id: 'garden_pool' }, seatKind: 'pool', anchor: inside, exitAnchor: outside, facing: 'up', fx: 'swim' });
    expect(pose.current.visualSortY).toBe(inside.y);
    pose.moveAnchor({ x: 1570, y: 200 });
    expect(pose.current.anchor).toEqual({ x: 1570, y: 200 });
    expect(pose.current.visualSortY, '泳池里的排序高度就是锚点的 y').toBe(200);
    expect(pose.current.exitAnchor).toEqual(outside);
    expect(pose.isTransformLocked()).toBe(true);
    expect(pose.current.bathSwimwearOverride).toBe(true);
    expect(pose.release()).toEqual(outside);
    pose.moveAnchor({ x: 1340, y: 200 });
    expect(pose.current.anchor, '已经解锁：不挪').toBeNull();
  });

  it('坐在长椅上：正朝南，人物画在长椅靠背之前（sortY 大于长椅）', () => {
    const pose = resolveChairSeatPose({
      chairFacing: GARDEN.bench.facing,
      seatX: GARDEN.bench.seats[0].x,
      seatY: GARDEN.bench.seats[0].y,
      chairSortY: GARDEN.bench.sortY,
      seatKind: 'chair',
    });
    const seat = { id: 'garden_bench', x: pose.x, y: pose.y, facing: pose.facing, kind: 'chair' as const, sortY: pose.sortY };
    const svg = render({ seat });
    expect(svg).toContain('char-seat-chair');
    expect(svg).toContain('data-facing="down"');
    expect(svg).not.toContain('data-bath-mode="true"');
    expect(pose.sortY).toBeGreaterThan(GARDEN.bench.sortY);
    expect(svg.indexOf('char-seat-chair')).toBeGreaterThan(svg.indexOf('class="garden-bench'));
  });

  it('所有院子里的可点对象都有中英单词，而且都登记在语音目录里', () => {
    const gardenObjects = BUILT_IN_HOME_OBJECTS.filter((o) => o.zone === 'garden');
    expect(gardenObjects.length).toBeGreaterThanOrEqual(14);
    for (const o of gardenObjects) {
      expect(o.wordEn, o.id).toMatch(/^[A-Z][A-Za-z ]+$/);
      expect(o.wordZh, o.id).not.toBe('');
    }
    expect(cellsOf(defs.get('petbed')!, 24, 5, 0)).toEqual(['24,5', '25,5']);
  });
});

/**
 * 57 号 M1-3.3.6 / 3.3.7 / M3-home（Lane C）：院子里的实体按真实落地形状——树干是圆、泳池是池沿的八边形、许愿池是池盘的椭圆、
 * 长椅是座面占地；摆放占地仍是格位；布局格从注册表派生；鸭子入水是授权附着；两扇门的门户锚点都登记了。
 */
describe('57 号 T04：院子里的真实形状（树干圆 / 泳池八边形 / 许愿池椭圆 / 长椅座面）', () => {
  const registry = buildHomeEntityRegistry({ defs, placed: [], extendedHome: true });
  const colliders = registry.queryMapColliders(HOME_MAP_ID);
  const grid = buildHomeNavGrid(registry, { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
  const byOwner = (owner: string) => homeOwnerInstanceIds(registry, `builtin:${owner}`).map((id) => registry.getResolved(id)!);

  it('树干是脚点半径 9 的圆：脚点本身站不了人，树冠底下 / 格子的其余地方能走；点树的站位放得下一个身位', () => {
    for (const t of GARDEN.trees) {
      const tree = byOwner(t.id)[0]!;
      const trunk = tree.colliders[0]!;
      expect(trunk.shape.kind, t.id).toBe('circle');
      expect(trunk.shape).toMatchObject({ cx: t.x, cy: t.y, r: 9 });
      expect(canOccupy({ x: t.x, y: t.y }, PLAYER_FOOTPRINT, colliders), t.id).toBe(false);
      // 树冠（画面上 60 宽的圆）不挡路：脚点两侧 20 单位的地方主角站得下
      expect(canOccupy({ x: t.x - 20, y: t.y + 20 }, PLAYER_FOOTPRINT, colliders), `${t.id} 树冠下`).toBe(true);
      expect(canOccupy({ x: tree.anchors[0]!.point.x, y: tree.anchors[0]!.point.y }, PLAYER_FOOTPRINT, colliders), `${t.id} 站位`).toBe(true);
      expect(tree.anchors[0]).toMatchObject({ id: 'approach', point: { x: t.stand.x, y: t.stand.y } });
      expect(BUILT_IN_HOME_OBJECT_MAP.get(t.id)).toMatchObject({ standX: t.stand.x, standY: t.stand.y });
    }
    // 树干在格子边上的那几棵：旧布局格整格挡，新格只挡树干圆盖得住的站立点
    expect(grid.walkable[0][42 - HOME_MIN_COL], '大树 02 的格子：树干在左沿，站立点离树干 20.5 → 能走').toBe(true);
    expect(grid.walkable[0][32 - HOME_MIN_COL], '大树 01 的格子：站立点离树干 13.5 → 挡').toBe(false);
  });

  it('泳池是石池沿的八边形（1400..1640 × 150..245，四角切平）：池沿里站不了人，池前 / 池后 / 两侧的地面能站；入水点是授权的表面锚点', () => {
    const pool = byOwner('garden_pool')[0]!;
    const basin = pool.colliders[0]!;
    expect(basin.shape.kind).toBe('polygon');
    if (basin.shape.kind !== 'polygon') throw new Error('pool basin must be a polygon');
    expect(basin.shape.points).toHaveLength(8);
    expect(basin.aabb).toEqual({ minX: 1400, minY: 150, maxX: 1640, maxY: 245 });
    expect(canOccupy({ x: 1520, y: 200 }, PLAYER_FOOTPRINT, colliders), '池心').toBe(false);
    expect(canOccupy({ x: 1401, y: 151 }, circleFootprint(0), [basin]), '切平的角落那一点在池沿外').toBe(true);
    expect(canOccupy({ x: 1401, y: 151 }, PLAYER_FOOTPRINT, [basin]), '切平的角落放不下一个身位').toBe(false);
    expect(canOccupy({ x: 1520, y: 150 - 11 - 0.5 }, PLAYER_FOOTPRINT, [basin]), '池沿上方一个身位').toBe(true);
    expect(canOccupy({ x: 1512, y: 253 }, PLAYER_FOOTPRINT, [basin]), '入水前的站位离池沿 8：主角身位压着池沿').toBe(false);
    expect(canOccupy({ x: 1512, y: 253 }, PET_FOOTPRINT, [basin]), '小伙伴（8）正好贴着池沿站得住').toBe(true);
    // 摆放占地仍是格位（泳池那一排格 160..240）：池沿上方那一条按格位还能放东西（和 50 号一样）
    const poolPlacement = homeBuiltInPlacementShapes().find((p) => p.id === 'garden_pool')!;
    const ys = poolPlacement.shapes[0]!.kind === 'polygon' ? poolPlacement.shapes[0]!.points.map((q) => q.y) : [];
    expect([Math.min(...ys), Math.max(...ys)]).toEqual([160, 240]);
    // 鸭子入水：approach（池边）+ water_entry（水面）；授权后池沿不算挡路（homeOwnerInstanceIds）
    expect(pool.anchors.map((a) => [a.id, a.kind, a.point.x, a.point.y])).toEqual([
      ['approach', 'approach', GARDEN.poolEntry.outside.x, GARDEN.poolEntry.outside.y],
      ['water_entry', 'surface', GARDEN.poolEntry.inside.x, GARDEN.poolEntry.inside.y],
    ]);
    expect(homeOwnerInstanceIds(registry, 'builtin:garden_pool')).toEqual(['home:garden_pool:0']);
    expect(isPoolWaterPoint(pool.anchors[1]!.point), '入水点在水面范围里').toBe(true);
    // 鸭子从池边走进水里：对着的碰撞体是泳池自己的实体——授权放行后扫掠能走进去；不授权就停在池沿
    const duckIn = sweepMove(GARDEN.poolEntry.outside, { x: 0, y: -22 }, PET_FOOTPRINT, colliders, new Set(homeOwnerInstanceIds(registry, 'builtin:garden_pool')));
    expect(duckIn.blocked).toBe(false);
    expect(duckIn.pos.y).toBeCloseTo(GARDEN.poolEntry.inside.y, 6);
    const duckBlocked = sweepMove(GARDEN.poolEntry.outside, { x: 0, y: -22 }, PET_FOOTPRINT, colliders);
    expect(duckBlocked.blocked).toBe(true);
    expect(duckBlocked.pos.y).toBeGreaterThanOrEqual(245 + PET_FOOTPRINT.radius - 0.05);
  });

  it('许愿池是池盘的椭圆（中心 (1695,310)、49×17）：格位比池盘大的那两条能走，许愿的站位放得下', () => {
    const fountain = byOwner('garden_wish_fountain')[0]!;
    const basin = fountain.colliders[0]!;
    expect(basin.shape.kind).toBe('polygon');
    expect(basin.aabb.minX).toBeCloseTo(1646, 6);
    expect(basin.aabb.maxX).toBeCloseTo(1744, 6);
    expect(basin.aabb.minY).toBeCloseTo(293, 6);
    expect(basin.aabb.maxY).toBeCloseTo(327, 6);
    expect(canOccupy({ x: 1695, y: 310 }, PLAYER_FOOTPRINT, colliders), '池盘里').toBe(false);
    expect(canOccupy({ x: 1695, y: 340 }, PLAYER_FOOTPRINT, colliders), '许愿的站位').toBe(true);
    expect(canOccupy({ x: 1650, y: 285 }, PLAYER_FOOTPRINT, [basin]), '格位左上角（池盘外的空地）').toBe(true);
    expect(fountain.anchors[0]).toMatchObject({ id: 'approach', point: { x: GARDEN.fountain.approach.x, y: GARDEN.fountain.approach.y } });
    expect(grid.walkable[5][43 - HOME_MIN_COL], '许愿池前面那一排能走').toBe(true);
    expect(grid.walkable[4][43 - HOME_MIN_COL], '池盘压着的那一格挡').toBe(false);
  });

  it('长椅是座面占地（1480..1560 × 290..318）：靠背后面那条能走，座面上站不了；两个座位 + 一个接近点', () => {
    const bench = byOwner('garden_bench')[0]!;
    const body = bench.colliders[0]!;
    expect(body.aabb).toEqual({ minX: 1480, minY: 290, maxX: 1560, maxY: 318 });
    expect(canOccupy({ x: 1504, y: 295 }, PLAYER_FOOTPRINT, colliders), '座面上').toBe(false);
    expect(canOccupy({ x: 1504, y: 290 - 11 - 0.5 }, PLAYER_FOOTPRINT, [body]), '靠背后一个身位').toBe(true);
    expect(canOccupy({ x: 1520, y: 336 }, PLAYER_FOOTPRINT, colliders), '椅子前面接近点').toBe(true);
    expect(bench.anchors.map((a) => [a.id, a.kind, a.point.x, a.point.y])).toEqual([
      ['seat_1', 'seat', 1504, 313.8],
      ['seat_2', 'seat', 1538, 313.8],
      ['approach', 'approach', 1520, 336],
    ]);
    expect(BUILT_IN_HOME_OBJECT_MAP.get('garden_bench')).toMatchObject({ standX: 1520, standY: 336 });
  });

  it('布局格从注册表派生：院子里的路照常能走——从厨房穿门到泳池 / 长椅 / 许愿池 / 宠物小屋门口', () => {
    const starts = { kitchen: cellCenter(23, 5), door: cellCenter(30, 1) };
    const goals: Record<string, { x: number; y: number }> = {
      pool: GARDEN.poolEntry.outside,
      bench: GARDEN.bench.approach,
      fountain: GARDEN.fountain.approach,
      petHouse: GARDEN.petHouse.door,
      farCorner: cellCenter(47, 4),
      mat1: GARDEN.mats[0],
      mat2: GARDEN.mats[1],
    };
    for (const [fromName, from] of Object.entries(starts)) {
      for (const [goalName, to] of Object.entries(goals)) expect(findPath(grid, from, to).length, `${fromName} → ${goalName}`).toBeGreaterThan(0);
    }
    expect(isPixelWalkable(grid, 1700, 147.2)).toBe(true);
    expect(isPixelWalkable(grid, 1940, 347.2)).toBe(true);
    expect(isPixelWalkable(grid, 1580, 147.2)).toBe(false);
    expect(isPixelWalkable(grid, 1940, 180), '院子上排照常能走').toBe(true);
    // 花坛和两侧屋墙按画面底座挡路，放置仍保留完整布局格。
    for (const { id, ...base } of GARDEN.flowers) {
      expect(HOME_SHAPED_BUILT_IN_IDS.has(id), id).toBe(true);
      expect(byOwner(id)[0]!.colliders[0]!.aabb, id).toEqual(base);
      expect(homeBuiltInPlacementShapes().find(p => p.id === id)?.shapes).toHaveLength(1);
    }
    const { minX, maxX, doorRadius, inside, frontY } = GARDEN.petHouse;
    const walls = byOwner('garden_pet_house').flatMap(res => res.colliders);
    expect(walls.map(c => c.aabb)).toEqual([
      { minX, maxX: inside.x - doorRadius, minY: GARDEN.floorTop, maxY: frontY },
      { minX: inside.x + doorRadius, maxX, minY: GARDEN.floorTop, maxY: frontY },
    ]);
    expect(canOccupy(inside, PLAYER_FOOTPRINT, colliders)).toBe(true);
    expect(canOccupy({ x: minX + 12, y: inside.y }, PLAYER_FOOTPRINT, colliders)).toBe(false);
    expect(sweepMove(GARDEN.petHouse.door, { x: 0, y: inside.y - GARDEN.petHouse.door.y }, PET_FOOTPRINT, colliders).blocked).toBe(false);
  });

  it('院门下段的实墙沿门线同宽延伸，原格位继续限制摆放', () => {
    const [wall] = byOwner('garden_door_wall');
    expect(wall?.colliders[0]?.aabb).toEqual({ minX: 1251, minY: 260, maxX: 1281, maxY: 360 });
    expect(HOME_SHAPED_BUILT_IN_IDS.has('garden_door_wall')).toBe(true);
    expect(BUILT_IN_HOME_FOOTPRINTS.find((fp) => fp.id === 'garden_door_wall')).toMatchObject({
      minX: 31, maxX: 32, minY: 3, maxY: 6,
    });
    expect(canOccupy({ x: 1262.4, y: 292 }, PLAYER_FOOTPRINT, wall!.colliders)).toBe(false);
    expect(canOccupy({ x: 1240, y: 292 }, PLAYER_FOOTPRINT, wall!.colliders)).toBe(true);
  });

  it('灯杆和宠物垫是 none（不挡路、写明理由）；两扇门的门户锚点（前门、院子自动门）都在注册表里', () => {
    for (const lamp of GARDEN.lamps) {
      const ids = homeOwnerInstanceIds(registry, `builtin:${lamp.id}`);
      expect(ids, lamp.id).toHaveLength(1);
      const resolved = registry.getResolved(ids[0]!)!;
      expect(resolved.colliders).toHaveLength(0);
      expect(registry.resolveDefinition(resolved.defId)?.nonSolidReason).toMatch(/^thin-pole:/);
      // 灯杆自己没有碰撞体：它脚下能不能站只取决于旁边的实体（大树 01 旁边那盏灯紧挨着长椅，是长椅在挡，不是灯）
      expect(colliders.some((c) => c.instanceId === ids[0]), `${lamp.id} 没有碰撞体`).toBe(false);
      expect(canOccupy({ x: GARDEN.lamps[2].x, y: GARDEN.lamps[2].y }, PLAYER_FOOTPRINT, colliders), '空地上的灯杆脚下能站').toBe(true);
    }
    for (const m of GARDEN.mats) {
      const ids = homeOwnerInstanceIds(registry, `builtin:garden_mat_${GARDEN.mats.indexOf(m) + 1}`);
      expect(registry.getResolved(ids[0]!)!.colliders).toHaveLength(0);
      expect(registry.resolveDefinition(registry.getResolved(ids[0]!)!.defId)?.nonSolidReason).toMatch(/^rug:/);
    }
    const autoDoor = registry.getResolved('home:garden_auto_door')!;
    expect(autoDoor.anchors.map((a) => [a.id, a.kind, a.point.x, a.point.y])).toEqual([
      ['approach', 'approach', GARDEN.door.indoorWaitX, 200],
      ['approach_outdoor', 'approach', GARDEN.door.outdoorWaitX, 200],
      ['portal', 'portal', GARDEN.door.x, (GARDEN.door.y1 + GARDEN.door.y2) / 2],
    ]);
    const front = registry.getResolved('home:front-door-threshold:0')!;
    expect(front.anchors.map((a) => [a.id, a.kind, a.point.x, a.point.y])).toEqual([
      ['approach', 'approach', 720, 186],
      ['portal', 'portal', 720, 146],
    ]);
    expect(BUILT_IN_HOME_OBJECT_MAP.get('front-door')).toMatchObject({ standX: 720, standY: 186 });
  });
});
