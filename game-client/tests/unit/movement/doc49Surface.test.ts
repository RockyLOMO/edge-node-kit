/**
 * 49 号 §6：公共表面附着——小屋里真实存在的表面由家具几何推导，上 / 下的点都是边缘外的合法地面，
 * 占用和玩家 / NPC 的座位是同一份 slot 真相，下来时被堵会换出口。
 */
import { describe, expect, it } from 'vitest';
import { build2DNavGrid, buildNavGrid, isPixelWalkable } from '../../../src/core/home/roomNav';
import { BUILT_IN_HOME_FOOTPRINTS, CELL, GARDEN_MIN_COL, HOME_MIN_COL, WALL_ROWS } from '../../../src/core/home/room';
import { OccupancyManager } from '../../../src/core/scene/navigation/spatialAnchors';
import { SurfaceBoard, buildHomeSurfaces, edgeAnchors, resolveExit, surfaceAvailable, type SurfaceDef } from '../../../src/core/scene/actor/surfaceAttachment';
import { loadContent } from '../../helpers';
import type { PlacedFurniture } from '../../../src/core/types';

const content = loadContent();
const defs = content.furniture;
const placed = (furnitureId: string, x: number, y: number, instanceId = `${furnitureId}-1`): PlacedFurniture =>
  ({ instanceId, furnitureId, x, y, rotation: 0, z: 0 }) as PlacedFurniture;
/** 五区大宅的整屋导航 */
/** 只铺室内五区：49 号的用例不管 50 号的院子，院子里的面另见 doc50Garden（62 号 V3 室内到 GARDEN_MIN_COL=31） */
const INDOOR_COLS = GARDEN_MIN_COL - HOME_MIN_COL;
const homeNav = (items: readonly PlacedFurniture[] = []) => buildNavGrid(defs, items, { minCol: HOME_MIN_COL, cols: INDOOR_COLS });
const rectOf = (id: string) => {
  const fp = BUILT_IN_HOME_FOOTPRINTS.find((f) => f.id === id)!;
  return { minX: fp.minX * CELL, minY: (fp.minY + WALL_ROWS) * CELL, maxX: fp.maxX * CELL, maxY: (fp.maxY + WALL_ROWS) * CELL };
};

/** 边缘外的点：可走，在家具外，离矩形边缘 16 或 24 单位（在 12–28 之间） */
function expectEdgePoints(points: readonly { x: number; y: number }[], rect: { minX: number; minY: number; maxX: number; maxY: number }, nav = homeNav()): void {
  expect(points.length).toBeGreaterThan(0);
  for (const pt of points) {
    expect(isPixelWalkable(nav, pt.x, pt.y), `(${pt.x}, ${pt.y}) 应该可走`).toBe(true);
    expect(pt.x < rect.minX || pt.x > rect.maxX || pt.y < rect.minY || pt.y > rect.maxY, `(${pt.x}, ${pt.y}) 应该在家具外`).toBe(true);
    const gap = Math.min(...[rect.minX, rect.maxX].map((x) => Math.abs(x - pt.x)), ...[rect.minY, rect.maxY].map((y) => Math.abs(y - pt.y)));
    expect(gap).toBeGreaterThanOrEqual(12);
    expect(gap).toBeLessThanOrEqual(28);
  }
}

describe('49 号 §6.1：小屋里的表面由真实家具几何推导', () => {
  it('空房间也有内置的表面：卧室床、餐桌、浴缸水面、客厅窗台、门旁和床边的地面点，各自能上能下', () => {
    const nav = homeNav();
    const all = buildHomeSurfaces({ nav, defs, placed: [] });
    expect(all.map((s) => s.id)).toEqual([
      'builtin:bedroom_bed#top',
      'builtin:dining#top',
      'builtin:bath_tub#water',
      'builtin:window#sill',
      'builtin:front-door-threshold#beside',
      'builtin:bedroom_bed#beside',
    ]);

    const [bed, table, tub, sill] = all as [SurfaceDef, SurfaceDef, SurfaceDef, SurfaceDef];
    expect(bed).toMatchObject({ kind: 'rest', species: ['cat'], label: 'bed', mountMs: 500, dismountMs: 500 });
    expect(bed.surfaceAnchor).toEqual({ x: -240, y: 230 });
    expect(bed.ownerRef).toEqual({ sceneId: 'home', kind: 'builtin', id: 'bedroom_bed' });
    expect(table).toMatchObject({ kind: 'perch', species: ['cat'] });
    expect(table.surfaceAnchor.x).toBe(1040);
    expect(table.surfaceAnchor.y).toBeGreaterThan(240);
    expect(table.surfaceAnchor.y).toBeLessThan(248);
    expect(tub).toMatchObject({ kind: 'water', species: ['duck'], mountMs: 600 });
    expect(tub.surfaceAnchor.x).toBe(-400);
    expect(sill).toMatchObject({ kind: 'perch', species: ['cat'], label: 'window' });
    expect(sill.surfaceAnchor).toEqual({ x: 180, y: 115.2 });

    for (const s of [bed, table, tub]) {
      const rect = rectOf(s.owner.split(':')[1]!);
      expectEdgePoints(s.approachAnchors, rect, nav);
      expectEdgePoints(s.exitAnchors, rect, nav);
      // 排在表面自己的下沿之后：附着时才画在家具上面
      expect(s.sortY).toBeGreaterThan(rect.maxY);
    }
    expectEdgePoints(sill.approachAnchors, { minX: 140, minY: 88, maxX: 220, maxY: 120 }, nav);
  });

  it('门旁、床边是家具旁边的一块合法地面（高度 0），自己就是入口和出口，狗专用', () => {
    const nav = homeNav();
    const all = buildHomeSurfaces({ nav, defs, placed: [] });
    const door = all.find((s) => s.id === 'builtin:front-door-threshold#beside')!;
    const bedside = all.find((s) => s.id === 'builtin:bedroom_bed#beside')!;
    for (const s of [door, bedside]) {
      expect(s).toMatchObject({ kind: 'ground', height: 0, mountMs: 0, dismountMs: 0, species: ['dog'] });
      expect(s.approachAnchors).toEqual([s.surfaceAnchor]);
      expect(s.exitAnchors).toEqual([s.surfaceAnchor]);
      expect(isPixelWalkable(nav, s.surfaceAnchor.x, s.surfaceAnchor.y)).toBe(true);
    }
    const bed = rectOf('bedroom_bed');
    // 床边那块地在床下沿外面，靠左三分之一，不挡床正前方上下的路线
    expect(bedside.surfaceAnchor.y).toBe(bed.maxY + 24);
    expect(bedside.surfaceAnchor.x).toBeLessThan(bed.minX + (bed.maxX - bed.minX) / 2);
    const threshold = rectOf('front-door-threshold');
    expect(door.surfaceAnchor.y).toBe(threshold.maxY + 24);
  });

  it('调用方说这个内置设施现在不能用（浴缸没水、窗户被挡）：就不登记', () => {
    const all = buildHomeSurfaces({ nav: homeNav(), defs, placed: [], builtins: { bath_tub: false, window: false } });
    expect(all.map((s) => s.owner)).not.toContain('builtin:bath_tub');
    expect(all.map((s) => s.owner)).not.toContain('builtin:window');
    expect(all).toHaveLength(4);
  });

  it('摆放的家具：猫爬架三层平台、宠物窝四种都能趴、沙发只有猫能上；表面点按画面（artW × artH）算', () => {
    const items = [placed('cat_tree', 2, 1), placed('petbed', 6, 4), placed('sofa', 7, 1), placed('toy_tunnel', 1, 4)];
    const nav = homeNav(items);
    const all = buildHomeSurfaces({ nav, defs, placed: items });
    expect(all.filter((s) => !s.owner.startsWith('builtin:')).map((s) => s.id)).toEqual([
      'cat_tree-1#low',
      'cat_tree-1#mid',
      'cat_tree-1#top',
      'petbed-1#top',
      'sofa-1#seat',
      'toy_tunnel-1#inside',
    ]);
    // 猫爬架 2 格宽 × 1 格高放在 (2, 1)：格位 x 80..160、下沿 y 200；画面 80 × 108，顶在 y 92
    const tree = all.filter((s) => s.owner === 'cat_tree-1');
    expect(tree.map((s) => s.surfaceAnchor.x)).toEqual([120, 120, 120]);
    expect(tree.map((s) => s.surfaceAnchor.y)).toEqual([169.8, 140.6, 113.6]);
    for (const s of tree) expect(s).toMatchObject({ kind: 'perch', species: ['cat'], mountMs: 500 });
    // 宠物窝（6, 4）：格位下沿 y 320，画面高 42
    const nest = all.find((s) => s.owner === 'petbed-1')!;
    expect(nest).toMatchObject({ kind: 'rest', height: 0, surfaceAnchor: { x: 280, y: 304 } });
    expect(nest.species).toEqual(['cat', 'dog', 'rabbit', 'duck']);
    // 沙发（7, 1）：格位 x 280..400、下沿 y 200，画面 120 × 68
    const sofa = all.find((s) => s.owner === 'sofa-1')!;
    expect(sofa).toMatchObject({ kind: 'rest', species: ['cat'], surfaceAnchor: { x: 340, y: 171.4 } });
    const tunnel = all.find((s) => s.owner === 'toy_tunnel-1')!;
    expect(tunnel).toMatchObject({ kind: 'shelter', species: ['rabbit'], height: 0, mountMs: 400 });
    const treeDef = defs.get('cat_tree')!;
    expect(treeDef.w).toBe(2);
    expect(all.find((s) => s.owner.startsWith('builtin:'))).toBeDefined();
  });

  it('地毯、墙面家具和没有附着规则的家具不产生表面；左右和上面被挤着时只从还通的两侧取点；四周被围住的面不登记', () => {
    // 宠物窝 (2, 3)：左边书柜 (0, 3)、右边斗柜 (4, 3)、上面小熊 (2, 2) —— 只有正前方和右上角还通
    const items = [placed('rug', 3, 3), placed('painting', 1, -2), placed('lamp', 4, 2), placed('petbed', 2, 3), placed('bookshelf', 0, 3), placed('dresser', 4, 3), placed('teddy', 2, 2)];
    const nav = homeNav(items);
    const all = buildHomeSurfaces({ nav, defs, placed: items });
    expect(all.filter((s) => !s.owner.startsWith('builtin:')).map((s) => s.id)).toEqual(['petbed-1#top']);
    const nest = all.find((s) => s.owner === 'petbed-1')!;
    const rect = { minX: 80, minY: 240, maxX: 160, maxY: 280 };
    expectEdgePoints(nest.approachAnchors, rect, nav);
    // 正前方排最前；左右两侧都被挡住，一个点都取不到
    expect(nest.approachAnchors[0]!.y).toBe(296);
    for (const pt of nest.approachAnchors) expect(pt.x).toBeGreaterThanOrEqual(rect.minX);
    for (const pt of nest.approachAnchors) expect(pt.x).toBeLessThanOrEqual(rect.maxX);

    const blocked = [
      { x: 0, y: 0, width: 200, height: 200 },
      { x: 100, y: 200, width: 100, height: 100 },
      { x: 0, y: 300, width: 200, height: 100 },
      { x: 0, y: 200, width: 60, height: 100 },
    ];
    const cage = build2DNavGrid({ originX: 0, originY: 0, cols: 10, rows: 20, cellSize: 20, defaultWalkable: true, blockedRects: blocked });
    // (60..100, 200..300) 这一块四周全是墙：边缘外 16 / 24 单位都落在墙里
    expect(edgeAnchors({ minX: 60, minY: 200, maxX: 100, maxY: 300 }, cage)).toEqual([]);

    const open = build2DNavGrid({ originX: 0, originY: 0, cols: 20, rows: 20, cellSize: 20, defaultWalkable: true, blockedRects: [] });
    const points = edgeAnchors({ minX: 100, minY: 100, maxX: 180, maxY: 160 }, open, 6);
    // 正前方（下沿外面）的横线排最前：y = 160 + 16，x 从 112 到 160
    expect(points.slice(0, 4).map((p) => p.y)).toEqual([176, 176, 176, 176]);
    expect(points.slice(0, 4).map((p) => p.x)).toEqual([112, 128, 144, 160]);
  });
});

describe('49 号 §6：可用条件与占用', () => {
  const nav = homeNav();
  const all = buildHomeSurfaces({ nav, defs, placed: [] });
  const tub = all.find((s) => s.owner === 'builtin:bath_tub')!;
  const bed = all.find((s) => s.id === 'builtin:bedroom_bed#top')!;

  it('主人正在用的、被挡住的、要水却没水的面不能用', () => {
    expect(surfaceAvailable(bed)).toBe(true);
    expect(surfaceAvailable(bed, { playerUsing: ['builtin:bedroom_bed'] })).toBe(false);
    expect(surfaceAvailable(bed, { blocked: ['builtin:bedroom_bed'] })).toBe(false);
    expect(surfaceAvailable(tub), 'no water reported: a duck does not get in').toBe(false);
    expect(surfaceAvailable(tub, { waterOn: ['builtin:bath_tub'] })).toBe(true);
    expect(surfaceAvailable(tub, { waterOn: ['builtin:bath_tub'], playerUsing: ['builtin:bath_tub'] })).toBe(false);
  });

  it('预约 → 占用 → 释放：同一个面同时只有一个主人；查得到是谁的、谁占着哪些', () => {
    const board = new SurfaceBoard(new OccupancyManager());
    expect(board.rebuild(all)).toEqual([]);
    expect(board.status(bed.id)).toBe('free');
    expect(board.reserve(bed.id, 'pet', 1)).toBe(true);
    expect(board.status(bed.id)).toBe('reserved');
    expect(board.reserve(bed.id, 'pet', 1), 'the same reservation again is fine').toBe(true);
    expect(board.reserve(bed.id, 'npc:2', 7)).toBe(false);
    expect(board.occupy(bed.id, 'pet', 1)).toBe(true);
    expect(board.status(bed.id)).toBe('occupied');
    expect(board.holder(bed.id)).toBe('pet');
    expect(board.heldBy('pet').map((s) => s.id)).toEqual([bed.id]);
    expect(board.heldBy('npc:2')).toEqual([]);
    // 不是自己的预约不能变成占用
    expect(board.occupy(bed.id, 'npc:2', 7)).toBe(false);
    expect(board.holder(bed.id)).toBe('pet');
    board.release(bed.id, 999);
    expect(board.holder(bed.id), 'a wrong token does not release it').toBe('pet');
    board.release(bed.id, 1);
    expect(board.status(bed.id)).toBe('free');
    expect(board.heldBy('pet')).toEqual([]);
    expect(board.reserve('no-such-surface', 'pet', 2)).toBe(false);
  });

  it('主人要用这张床：能问到床上还有谁（排除主人自己）；主人自己的占用同样记在这里', () => {
    const board = new SurfaceBoard(new OccupancyManager());
    board.rebuild(all);
    expect(board.reserve(bed.id, 'pet', 1, 1)).toBe(true);
    expect(board.reserve('builtin:bedroom_bed#beside', 'pet', 1, 1)).toBe(true);
    expect(board.othersOn('builtin:bedroom_bed', 'player')).toEqual(['pet']);
    expect(board.othersOn('builtin:bedroom_bed', 'pet')).toEqual([]);
    // 动物只是在走过去、还没到面上：主人要用（优先级 3）就能顶掉它的预约
    expect(board.reserve(bed.id, 'player', 9, 3)).toBe(true);
    expect(board.holder(bed.id)).toBe('player');
    board.releaseActor('player');
    expect(board.reserve(bed.id, 'pet', 4, 1)).toBe(true);
    expect(board.occupy(bed.id, 'pet', 4, 1)).toBe(true);
    // 已经趴在面上了：预约不了，得让它先下来
    expect(board.reserve(bed.id, 'player', 9, 3)).toBe(false);
    expect(board.othersOn('builtin:bedroom_bed', 'player')).toEqual(['pet']);
    board.releaseActor('pet');
    expect(board.reserve(bed.id, 'player', 9, 3)).toBe(true);
    expect(board.occupy(bed.id, 'player', 9, 3)).toBe(true);
    expect(board.usableBy('cat', { playerUsing: ['builtin:bedroom_bed'] }).map((s) => s.owner)).not.toContain('builtin:bedroom_bed');
    expect(board.usableBy('dog').map((s) => s.kind)).toContain('ground');
    expect(board.usableBy('duck'), 'a duck needs water that is reported as on').toEqual([]);
    expect(board.usableBy('duck', { waterOn: ['builtin:bath_tub'] }).map((s) => s.owner)).toEqual(['builtin:bath_tub']);
    expect(board.usableBy('rabbit')).toEqual([]);
    board.releaseActor('player');
    expect(board.status(bed.id)).toBe('free');
  });

  it('家具被拖走 / 删除 / 放了水：这个拥有者上的占用释放，返回被赶下来的 actor；整套重算时拥有者没了的也一样', () => {
    const occupancy = new OccupancyManager();
    const items = [placed('petbed', 6, 4)];
    const surfaces = new SurfaceBoard(occupancy);
    expect(surfaces.rebuild(buildHomeSurfaces({ nav: homeNav(items), defs, placed: items }))).toEqual([]);
    const nest = surfaces.get('petbed-1#top')!;
    surfaces.reserve(nest.id, 'pet', 1);
    surfaces.occupy(nest.id, 'pet', 1);
    expect(surfaces.releaseOwner('petbed-1')).toEqual(['pet']);
    expect(surfaces.holder(nest.id)).toBeNull();
    expect(occupancy.count(), 'no claim is left behind in the shared occupancy manager').toBe(0);

    surfaces.reserve('builtin:dining#top', 'pet', 2);
    surfaces.reserve('builtin:bedroom_bed#top', 'npc:3', 3);
    // 卧室床这次没有通过几何审计：整套换掉，床上的 npc:3 被赶下来，餐桌上的 pet 不受影响
    const next = all.filter((s) => s.owner !== 'builtin:bedroom_bed');
    expect(surfaces.rebuild(next)).toEqual(['npc:3']);
    expect(surfaces.all()).toHaveLength(next.length);
    expect(surfaces.holder('builtin:dining#top')).toBe('pet');
    expect(surfaces.get('builtin:bedroom_bed#top')).toBeUndefined();
  });
});

describe('49 号 §6：下表面的落点', () => {
  const nav = homeNav();
  const all = buildHomeSurfaces({ nav, defs, placed: [] });
  const table = all.find((s) => s.id === 'builtin:dining#top')!;

  it('先用第一个出口；出口被占了就换下一个，都占了就在周围找最近的合法地面', () => {
    expect(resolveExit(table, nav)).toEqual(table.exitAnchors[0]);
    const first = table.exitAnchors[0]!;
    const second = table.exitAnchors.find((pt) => Math.hypot(pt.x - first.x, pt.y - first.y) >= 18)!;
    expect(resolveExit(table, nav, [first])).toEqual(second);
    const taken = [...table.exitAnchors, ...table.approachAnchors];
    const far = resolveExit(table, nav, taken);
    expect(far).not.toBeNull();
    expect(isPixelWalkable(nav, far!.x, far!.y)).toBe(true);
    expect(taken.some((pt) => Math.hypot(pt.x - far!.x, pt.y - far!.y) < 18)).toBe(false);
  });

  it('出口一个都没有时在周围 24..96 单位里找；整张地图没有一块能站的地面：宁可返回 null 留在面上，也不把宠物丢进家具里', () => {
    // 餐桌在厨房最右边：出口全被占了以后，在桌子周围 24..96 单位里找最近的空地（不在桌子里面、离被占的点至少 18）
    const taken = [...table.exitAnchors, ...table.approachAnchors];
    const far = resolveExit(table, nav, taken, 18);
    expect(far).not.toBeNull();
    const tableRect = rectOf('dining');
    const insideTable = far!.x > tableRect.minX && far!.x < tableRect.maxX && far!.y > tableRect.minY && far!.y < tableRect.maxY;
    expect(insideTable).toBe(false);
    expect(taken.some((pt) => Math.hypot(pt.x - far!.x, pt.y - far!.y) < 18)).toBe(false);
    const nowhere = build2DNavGrid({ originX: 0, originY: 0, cols: 40, rows: 20, cellSize: 20, defaultWalkable: false, blockedRects: [] });
    expect(resolveExit(table, nowhere, [], 18)).toBeNull();
  });
});

describe('49 号：SurfaceDef 只是一份纯数据', () => {
  it('字段固定，不带任何 DOM / 存档字段；调用方不给任何条件时也能建出表面', () => {
    const all = buildHomeSurfaces({ nav: homeNav(), defs, placed: [], builtins: {} });
    expect(all.length).toBeGreaterThan(0);
    const keys = ['approachAnchors', 'capacity', 'dismountMs', 'exitAnchors', 'height', 'id', 'kind', 'label', 'mountMs', 'owner', 'ownerRef', 'sortY', 'species', 'surfaceAnchor'];
    for (const s of all) expect(Object.keys(s).sort()).toEqual(keys);
  });
});
