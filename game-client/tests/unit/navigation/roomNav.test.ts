import { describe, expect, it } from 'vitest';
import type { FurnitureDef, PlacedFurniture } from '../../../src/core/types';
import {
  advanceAlongPath,
  buildNavGrid,
  build2DNavGrid,
  cellToPixel,
  findFurnitureApproach,
  findPath,
  findPathDetailed,
  hasLineOfSight,
  isCellWalkable,
  isPathClear,
  isPixelWalkable,
  LOS_OFFSET,
  PATH_BUDGET_MS,
  pathLengthFrom,
  pathfindingStats,
  resetPathfindingStats,
  type NavGrid,
  type NavRect2D,
  type PathFindResult,
  type Vec2,
} from '../../../src/core/home/roomNav';
import {
  commandPetFollow,
  commandPetReact,
  createPetAiState,
  setPetDockFocus,
  stepPetAi,
} from '../../../src/core/actor/petAi';

function makeDef(partial: Partial<FurnitureDef> & Pick<FurnitureDef, 'id' | 'w' | 'h'>): FurnitureDef {
  return {
    name: partial.id,
    en: partial.id,
    zh: partial.id,
    words: [],
    price: 0,
    assetId: `furn.${partial.id}`,
    rooms: ['home'],
    artW: partial.w * 40,
    artH: partial.h * 40,
    interactive: [],
    ...partial,
  };
}

function makePlaced(instanceId: string, furnitureId: string, x: number, y: number, rotation = 0): PlacedFurniture {
  return { instanceId, furnitureId, x, y, rotation, z: 0, state: {}, placedAt: 1 };
}

describe('M1 · roomNav 地板导航与避障寻路', () => {
  const defs = new Map<string, FurnitureDef>([
    ['bed', makeDef({ id: 'bed', w: 2, h: 3, interactive: ['sleep'] })],
    ['rug', makeDef({ id: 'rug', w: 3, h: 2, layer: 'rug' })],
    ['clock', makeDef({ id: 'clock', w: 1, h: 1, wall: true })],
    ['sofa', makeDef({ id: 'sofa', w: 3, h: 1, interactive: ['sit'] })],
    ['petbed', makeDef({ id: 'petbed', w: 2, h: 1 })],
    ['pet_fountain', makeDef({ id: 'pet_fountain', w: 1, h: 1 })],
  ]);

  it('实心地板家具阻挡行走，地毯与墙面家具不阻挡行走', () => {
    const placed = [
      makePlaced('f_bed', 'bed', 0, 1),
      makePlaced('f_rug', 'rug', 3, 2),
      makePlaced('f_clock', 'clock', 2, -2),
    ];
    const grid = buildNavGrid(defs, placed);

    expect(isCellWalkable(grid, 0, 1)).toBe(false);
    expect(isCellWalkable(grid, 1, 3)).toBe(false);
    expect(isCellWalkable(grid, 3, 2)).toBe(true); // 地毯可行走
    expect(isCellWalkable(grid, 2, 0)).toBe(true); // 墙面挂钟不挡地板
  });

  it('寻路会自然绕开障碍墙且全程不穿模', () => {
    // 竖排三张床/沙发在中间 x=4, y=0..4 形成一道障壁，仅留 y=5 通道
    const wallDef = makeDef({ id: 'wall_block', w: 1, h: 5 });
    const localDefs = new Map(defs);
    localDefs.set('wall_block', wallDef);
    const placed = [makePlaced('f_wall', 'wall_block', 4, 0)];
    const grid = buildNavGrid(localDefs, placed);

    const start = cellToPixel(1, 1);
    const goal = cellToPixel(8, 1);
    const path = findPath(grid, start, goal);
    expect(path.length).toBeGreaterThan(0);

    // 沿路径细步采样，每一步都必须落在可行走区域内且到达终点
    let pos = start;
    let facing: 1 | -1 = 1;
    let remaining = path;
    for (let i = 0; i < 120 && remaining.length > 0; i++) {
      const next = advanceAlongPath(pos, facing, remaining, 100, 50);
      pos = next.pos;
      facing = next.facing;
      remaining = next.path;
      expect(isPixelWalkable(grid, pos.x, pos.y)).toBe(true);
    }
    expect(remaining.length).toBe(0);
    expect(Math.hypot(pos.x - goal.x, pos.y - goal.y)).toBeLessThan(6);
  });

  it('findFurnitureApproach 为地板与墙面家具计算最近的合法停靠点', () => {
    const placed = [
      makePlaced('f_sofa', 'sofa', 4, 2),
      makePlaced('f_clock', 'clock', 2, -2),
    ];
    const grid = buildNavGrid(defs, placed);
    const sofaSpot = findFurnitureApproach(grid, defs, placed[0]);
    expect(sofaSpot).not.toBeNull();
    expect(isPixelWalkable(grid, sofaSpot!.point.x, sofaSpot!.point.y)).toBe(true);
    // 优先停在沙发正前方（r = 3）
    expect(sofaSpot!.point.y).toBeGreaterThan(3 * 40 + 120);

    const clockSpot = findFurnitureApproach(grid, defs, placed[1]);
    expect(clockSpot).not.toBeNull();
    expect(isPixelWalkable(grid, clockSpot!.point.x, clockSpot!.point.y)).toBe(true);
  });
});

describe('M1 · petAi 宠物自主状态机', () => {
  const defs = new Map<string, FurnitureDef>([
    ['petbed', makeDef({ id: 'petbed', w: 2, h: 1 })],
    ['pet_fountain', makeDef({ id: 'pet_fountain', w: 1, h: 1 })],
  ]);

  it('idle 结束后自主漫步或造访饮水台并触发双语气泡事件', () => {
    const placed = [makePlaced('f_fountain', 'pet_fountain', 7, 1)];
    const nav = buildNavGrid(defs, placed);
    let ai = createPetAiState(cellToPixel(1, 4), false, cellToPixel(2, 4));

    // rand() 返回 0.1 (< 0.36) -> 必定触发 visit_furn 跑去饮水台
    const fixedRand = () => 0.1;
    let arrivedEvent = null;
    for (let i = 0; i < 160; i++) {
      const res = stepPetAi(ai, { nav, defs, placed, playerPos: cellToPixel(2, 4), sleeping: false }, 60, fixedRand);
      ai = res.state;
      const found = res.events.find((e) => e.type === 'visit_arrive');
      if (found) {
        arrivedEvent = found;
        break;
      }
    }
    expect(arrivedEvent).not.toBeNull();
    expect(arrivedEvent?.type === 'visit_arrive' && arrivedEvent.defId).toBe('pet_fountain');
  });

  it('主角走远不再自动跟随（66 号起小屋只认显式召唤）；手动呼唤照常跟随，顶部动作条打开时立刻停步', () => {
    const nav = buildNavGrid(defs, []);
    const ai = createPetAiState(cellToPixel(1, 3), false, cellToPixel(2, 3));
    const farPlayer = cellToPixel(8, 3);
    const res = stepPetAi(ai, { nav, defs, placed: [], playerPos: farPlayer, sleeping: false }, 16, () => .5);
    // 66 号：小屋室内与庭院不再按主角距离自动跟随（物种自主；没写物种的旧存档小伙伴也一样），
    // 与 doc49Species「室内：主角走远 / 走动时不再自动切 follow_player」、doc50Outdoor、doc65PetCompanion 是同一条约定
    expect(res.state.mode).not.toBe('follow_player');
    expect(res.state.path).toHaveLength(0);
    expect(res.state.companion).toBeUndefined();

    // 手动呼唤跟随（顶部动作条 / Call Pet）：显式召唤照常给出跟随路线
    const called = commandPetFollow(res.state, farPlayer, nav);
    expect(called.mode).toBe('follow_player');
    expect(called.path.length).toBeGreaterThan(0);

    // 打开顶部动作条：正在跟随也立刻停步
    const locked = setPetDockFocus(called, true);
    expect(locked.mode).toBe('idle');
    expect(locked.path.length).toBe(0);
  });

  it('点击玩球时在房间里丢出弹跳球并追球顶球，点击睡觉时先跑去宠物窝再入睡', () => {
    const placed = [makePlaced('f_petbed', 'petbed', 7, 4)];
    const nav = buildNavGrid(defs, placed);
    let ai = createPetAiState(cellToPixel(2, 2), false);

    ai = commandPetReact(ai, 'play', { nav, defs, placed }, () => 0.4);
    expect(ai.mode).toBe('react');
    expect(ai.ball?.active).toBe(true);

    let kicked = false;
    for (let i = 0; i < 80; i++) {
      const res = stepPetAi(ai, { nav, defs, placed, playerPos: cellToPixel(5, 3), sleeping: false }, 50, () => 0.4);
      ai = res.state;
      if (res.events.some((e) => e.type === 'ball_kick')) kicked = true;
    }
    expect(kicked).toBe(true);

    // 睡觉：先走去 petbed，抵达后切 sleep
    ai = commandPetReact(createPetAiState(cellToPixel(1, 1), false), 'sleep', { nav, defs, placed }, () => 0.5);
    expect(ai.mode).toBe('react');
    expect(ai.reactKind).toBe('sleep');
    expect(ai.path.length).toBeGreaterThan(0);

    for (let i = 0; i < 120 && ai.mode !== 'sleep'; i++) {
      const res = stepPetAi(ai, { nav, defs, placed, playerPos: cellToPixel(1, 1), sleeping: true }, 50, () => 0.5);
      ai = res.state;
    }
    expect(ai.mode).toBe('sleep');
  });
});

describe('57 号 T03（Lane A）：寻路契约——起终点 / 同格 / 身位偏移 / 掩码 / A* 预算 / 旧路径失效 / trace', () => {
  /** 20 单位格、原点 (0, 0) 的空网格，大小 cols × rows；中心点 = 格心 */
  const grid = (cols: number, rows: number, blockedRects: readonly NavRect2D[] = [], walkableRects?: readonly NavRect2D[]): NavGrid =>
    build2DNavGrid({ originX: 0, originY: 0, cols, rows, cellSize: 20, defaultWalkable: walkableRects ? false : true, walkableRects, blockedRects });
  const centre = (c: number, r: number): Vec2 => ({ x: c * 20 + 10, y: r * 20 + 10 });
  type WithPoints = { readonly status: 'reached' | 'path' | 'budgeted'; readonly dest: Vec2; readonly path: Vec2[] };
  /** 不是 unreachable 的结果才有 dest / path（类型上收窄一下；已经收窄过的结果再传进来也认——budgeted 带 expansions / limit，收窄后的形状不是 PathFindResult 的子类型） */
  const withPoints = (res: PathFindResult | WithPoints): WithPoints => {
    if (res.status === 'unreachable') throw new Error(`expected a path, got unreachable (${res.reason})`);
    return res;
  };
  const allWalkable = (g: NavGrid, res: PathFindResult | WithPoints): void => {
    for (const p of withPoints(res).path) expect(isPixelWalkable(g, p.x, p.y), `路经点 (${p.x}, ${p.y}) 可走`).toBe(true);
  };

  it('起点 == 终点、不足 3 单位 → reached；同一格 → 一段直路 [终点]；越界的终点先夹回地板；终点在被挡的格里 → 最近的可走格心', () => {
    const g = grid(20, 12);
    const start = centre(3, 4);
    expect(findPathDetailed(g, start, { ...start })).toEqual({ status: 'reached', dest: start, path: [] });
    expect(findPathDetailed(g, start, { x: start.x + 2, y: start.y + 1 }).status).toBe('reached');
    const sameCell = withPoints(findPathDetailed(g, start, { x: start.x + 7, y: start.y + 6 }));
    expect(sameCell.status).toBe('path');
    expect(sameCell.dest).toEqual({ x: start.x + 7, y: start.y + 6 });
    expect(sameCell.path).toEqual([{ x: start.x + 7, y: start.y + 6 }]);
    // 越界：x 夹到 floorMaxX（cols·20 − 5），y 夹到 floorMaxY
    const clamped = withPoints(findPathDetailed(g, start, { x: 5000, y: -5000 }));
    expect(clamped.status).toBe('path');
    expect(clamped.dest).toEqual({ x: 20 * 20 - 5, y: 5 });
    // 终点压在被挡的格 (8, 4) 上（第 8 列 y 0..120 一整堵墙）：dest 是离它最近的可走格心（先下不通、再左：(7, 4)）
    const withWall = grid(20, 12, [{ x: 160, y: 0, width: 20, height: 120 }]);
    expect(isPixelWalkable(withWall, centre(8, 4).x, centre(8, 4).y)).toBe(false);
    const beside = withPoints(findPathDetailed(withWall, start, centre(8, 4)));
    expect(beside.status).toBe('path');
    expect(beside.dest).toEqual(centre(7, 4));
    expect(isPixelWalkable(withWall, beside.dest.x, beside.dest.y)).toBe(true);
    // findPath 兼容入口：reached / unreachable / budgeted 都不给假路（墙另一头的终点直看不通，预算 0 一步都没展开）
    expect(findPath(g, start, { ...start })).toEqual([]);
    expect(findPath(withWall, centre(1, 1), centre(15, 1), { budgetMs: 0 })).toEqual([]);
    expect(findPathDetailed(withWall, centre(1, 1), centre(15, 1), { budgetMs: 0 }).status).toBe('budgeted');
    expect(findPath(withWall, centre(1, 1), centre(15, 1))).not.toEqual([]);
  });

  it('起点自己站在被挡的格里 → 从最近的可走格出发；被围死的终点 / 全挡的网格 → unreachable（和预算用完分得开）', () => {
    // (12, 3) 四周的正交格全被挡（斜向不许切角）→ 它自己可走，但从外面走不进去
    const g = grid(16, 8, [
      { x: 220, y: 40, width: 60, height: 20 },
      { x: 220, y: 60, width: 20, height: 20 },
      { x: 260, y: 60, width: 20, height: 20 },
      { x: 220, y: 80, width: 60, height: 20 },
      { x: 40, y: 40, width: 20, height: 20 },
    ]);
    expect(isPixelWalkable(g, 250, 70)).toBe(true);
    const enclosed = findPathDetailed(g, centre(1, 1), centre(12, 3));
    expect(enclosed).toEqual({ status: 'unreachable', reason: 'blocked' });
    // 起点在单独那块被挡的格 (2, 2) 里：最近的可走格是 (2, 3)（先找下方），路从它的下一格 (2, 4) 开始——
    // 人从被挡的位置直线穿过 (2, 3) 往下走
    const fromBlocked = withPoints(findPathDetailed(g, centre(2, 2), centre(2, 6)));
    expect(fromBlocked.status).toBe('path');
    expect(fromBlocked.path[0]).toEqual(centre(2, 4));
    allWalkable(g, fromBlocked);
    expect(isPathClear(g, centre(2, 3), fromBlocked.path)).toBe(true);
    // 被挡的起点 + 预算 0 → 还是 budgeted（一步没展开），不是 unreachable
    expect(findPathDetailed(g, centre(2, 2), centre(2, 6), { budgetMs: 0 }).status).toBe('budgeted');
    // 没有一格可走
    const none = build2DNavGrid({ originX: 0, originY: 0, cols: 4, rows: 4, cellSize: 20, defaultWalkable: false });
    expect(findPathDetailed(none, centre(1, 1), centre(2, 2))).toEqual({ status: 'unreachable', reason: 'out_of_bounds' });
  });

  it('视线：两端也查（终点或起点掉在被挡的格里不通）；身体偏移按 footprintRadius 走——一条 20 宽的走道 6 的身位看得见、11 的看不见但仍寻得出贴着走的路', () => {
    // 第 5 列是走道，两边第 4 / 6 列被挡
    const g = grid(10, 12, [
      { x: 80, y: 0, width: 20, height: 240 },
      { x: 120, y: 0, width: 20, height: 240 },
    ]);
    expect(LOS_OFFSET).toBe(6);
    expect(hasLineOfSight(g, centre(5, 1), centre(5, 10))).toBe(true);
    expect(hasLineOfSight(g, centre(5, 1), centre(5, 10), undefined, 11)).toBe(false);
    expect(hasLineOfSight(g, centre(5, 1), centre(4, 1))).toBe(false);
    expect(hasLineOfSight(g, centre(4, 1), centre(5, 1))).toBe(false);
    expect(hasLineOfSight(g, centre(5, 1), centre(5, 1))).toBe(true);
    const narrow = withPoints(findPathDetailed(g, centre(5, 1), centre(5, 10), { footprintRadius: 11 }));
    expect(narrow.status).toBe('path');
    allWalkable(g, narrow);
    expect(narrow.path.length).toBeGreaterThan(1);
    for (const p of narrow.path) expect(p.x).toBe(centre(5, 0).x);
    expect(narrow.dest).toEqual(centre(5, 10));
    // 按身位校验这条路反而不通（走道 20 宽 < 22）——比身位窄的缝只能交给精确扫掠，这正是二级细格不按身位偏移的原因
    expect(isPathClear(g, centre(5, 1), narrow.path, undefined, 11)).toBe(false);
    expect(isPathClear(g, centre(5, 1), narrow.path)).toBe(true);
    // 默认偏移下一条直路就够
    const wide = findPathDetailed(g, centre(5, 1), centre(5, 10));
    expect(wide).toEqual({ status: 'path', dest: centre(5, 10), path: [centre(5, 10)] });
    expect(isPathClear(g, centre(5, 1), [centre(5, 10)])).toBe(true);
    expect(isPathClear(g, centre(5, 1), [centre(4, 1)])).toBe(false);
  });

  it('掩码 + A*：普通人类 NPC 的掩码把近路封了就绕人行道；掩码把所有路封死就 unreachable', () => {
    // 一条横路 (r 5) 和一条竖路 (c 5)，其余是广场；NPC 的掩码只许走这两条
    const g = grid(12, 12);
    const road: boolean[][] = Array.from({ length: 12 }, (_, r) => Array.from({ length: 12 }, (_, c) => r === 5 || c === 5));
    const npc = { ...g, masks: { npc: road } };
    const from = centre(2, 5);
    const to = centre(5, 10);
    expect(withPoints(findPathDetailed(g, from, to)).path).toEqual([to]);
    const detour = withPoints(findPathDetailed(npc, from, to, { mask: road }));
    expect(detour.status).toBe('path');
    allWalkable(g, detour);
    for (const p of detour.path) expect(p.x === centre(5, 0).x || p.y === centre(0, 5).y, `路经点 (${p.x}, ${p.y}) 在路上`).toBe(true);
    expect(isPathClear(npc, from, detour.path, road)).toBe(true);
    // 斜穿拐角的近路（(4,5) → (5,6)）掩码不放行：走法只能是直角拐
    const sealed = { ...g, masks: { npc: road.map((row) => row.map(() => false)) } };
    expect(findPathDetailed(sealed, from, to, { mask: sealed.masks!.npc })).toEqual({ status: 'unreachable', reason: 'out_of_bounds' });
  });

  it('A* 预算：budgetMs 0 → 一步都不展开的 budgeted（和 unreachable 分得开）；展开上限到了也是 budgeted，给离目标最近的那一段；默认不限时只计量', () => {
    const g = grid(40, 20, [
      { x: 300, y: 0, width: 20, height: 300 },
      { x: 340, y: 100, width: 20, height: 300 },
    ]);
    const from = centre(2, 2);
    const to = centre(38, 17);
    expect(PATH_BUDGET_MS).toBe(8);
    // 默认：不设时间上限，整条路寻到；计量里记一次 A*（直线可见 / 同格的短路不记）
    resetPathfindingStats();
    const normal = withPoints(findPathDetailed(g, from, to));
    expect(normal.status).toBe('path');
    allWalkable(g, normal);
    expect(normal.dest).toEqual(to);
    expect(pathfindingStats.plans).toBe(1);
    expect(pathfindingStats.worstMs).toBeGreaterThanOrEqual(0);
    expect(withPoints(findPathDetailed(g, from, from)).status).toBe('reached');
    expect(pathfindingStats.plans, '同格 / 直线可见的短路不算 A*').toBe(1);
    // 大网格（比小镇 8 万格还大）默认也不会被时间预算截成半截路：寻路结果不随机器快慢变
    const big = grid(400, 250, [{ x: 2000, y: 0, width: 20, height: 4800 }, { x: 3000, y: 2500, width: 20, height: 2500 }]);
    const bigRes = withPoints(findPathDetailed(big, centre(2, 2), centre(398, 247)));
    expect(bigRes.status).toBe('path');
    expect(bigRes.dest).toEqual(centre(398, 247));
    expect(pathfindingStats.plans).toBe(2);
    const zero = findPathDetailed(g, from, to, { budgetMs: 0 });
    expect(zero.status).toBe('budgeted');
    expect(zero).not.toMatchObject({ status: 'unreachable' });
    if (zero.status !== 'budgeted') throw new Error('unreachable');
    expect(zero.limit).toBe('time');
    expect(zero.expansions).toBe(0);
    expect(zero.path).toEqual([]);
    expect(zero.dest).toEqual(from);
    const capped = findPathDetailed(g, from, to, { maxExpansions: 6 });
    if (capped.status !== 'budgeted') throw new Error('unreachable');
    expect(capped.limit).toBe('expansions');
    expect(capped.expansions).toBe(6);
    expect(capped.path.length).toBeGreaterThan(0);
    allWalkable(g, capped);
    expect(capped.dest).toEqual(capped.path[capped.path.length - 1]);
    // 离目标更近了，但还没到
    expect(Math.hypot(capped.dest.x - to.x, capped.dest.y - to.y)).toBeLessThan(Math.hypot(from.x - to.x, from.y - to.y));
    expect(Math.hypot(capped.dest.x - to.x, capped.dest.y - to.y)).toBeGreaterThan(20);
    // 假时钟：第一次读 0，之后每次 +100ms → 预算 5ms 在第一次检查时用完
    let clock = 0;
    const fake = findPathDetailed(g, from, to, { budgetMs: 5, now: () => (clock++ === 0 ? 0 : 100) });
    expect(fake.status).toBe('budgeted');
    if (fake.status !== 'budgeted') throw new Error('unreachable');
    expect(fake.limit).toBe('time');
    // 预算充裕（Infinity）照样寻到；展开上限默认 = 格子总数（每格最多展开一次），合法搜索碰不到它
    expect(findPathDetailed(g, from, to, { budgetMs: Number.POSITIVE_INFINITY }).status).toBe('path');
    expect(findPathDetailed(g, from, to, { maxExpansions: 40 * 20 }).status).toBe('path');
    expect(findPathDetailed(big, centre(2, 2), centre(398, 247), { maxExpansions: 400 * 250 }).status).toBe('path');
    // 兼容入口 findPath：budgeted 给那一段（可能是空的），绝不当成直线
    expect(findPath(g, from, to, { budgetMs: 0 })).toEqual([]);
    expect(findPath(g, from, to, { maxExpansions: 6 })).toEqual(capped.path);
  });

  it('预算在展开时用完、但离目标最近的那一格直接看得见终点 → 这就是一条完整的路（status path），不是 budgeted', () => {
    // 起点自己站在被挡的格 (2, 1) 里：从起点看终点不通，从最近可走格 (2, 2) 的右邻 (3, 2) 看终点通
    const g = grid(10, 6, [{ x: 40, y: 20, width: 20, height: 20 }]);
    const from = centre(2, 1);
    const to = centre(6, 1);
    expect(isPixelWalkable(g, from.x, from.y)).toBe(false);
    const one = findPathDetailed(g, from, to, { maxExpansions: 1 });
    if (one.status !== 'budgeted') throw new Error('unreachable');
    expect(one.path).toEqual([]);
    expect(one.dest).toEqual(from);
    const two = withPoints(findPathDetailed(g, from, to, { maxExpansions: 2 }));
    expect(two.status).toBe('path');
    expect(two.dest).toEqual(to);
    allWalkable(g, two);
    expect(two.path[0]).toEqual(centre(3, 2));
    expect(two.path[two.path.length - 1]).toEqual(to);
    // 不限展开数时也是这条路（终点看见就是看见了）
    expect(findPathDetailed(g, from, to)).toEqual(two);
  });

  it('动态障碍让旧路径失效：路上多了一堵墙 → isPathClear false，重新寻路绕开它；新路每一段都通、没有一点落进墙里', () => {
    const before = grid(16, 10);
    const from = centre(1, 5);
    const to = centre(14, 5);
    const path = withPoints(findPathDetailed(before, from, to));
    expect(path.status).toBe('path');
    expect(path.path).toEqual([to]);
    expect(isPathClear(before, from, path.path)).toBe(true);
    // 墙立在 (12, 3..6)，正好压在直线上；终点 (14, 5) 还在墙的另一头
    const wall = { x: 240, y: 60, width: 20, height: 80 };
    const after = grid(16, 10, [wall]);
    expect(isPixelWalkable(after, to.x, to.y)).toBe(true);
    expect(isPathClear(after, from, path.path), '旧路穿墙了').toBe(false);
    expect(isPathClear(after, from, path.path, undefined, 11)).toBe(false);
    const replanned = withPoints(findPathDetailed(after, from, to));
    expect(replanned.status).toBe('path');
    expect(replanned.dest).toEqual(to);
    allWalkable(after, replanned);
    expect(isPathClear(after, from, replanned.path)).toBe(true);
    expect(replanned.path.some((p) => p.x >= wall.x && p.x <= wall.x + wall.width && p.y >= wall.y && p.y <= wall.y + wall.height), '绕开了墙').toBe(false);
    expect(replanned.path.length).toBeGreaterThan(1);
  });

  it('advanceAlongPath 的 trace 就是真实位移：一帧跨过两个路经点、停在第三个的半路——trace 只记走过的路经点，累计路长 = moved', () => {
    const g = grid(20, 20);
    const start = centre(2, 2);
    const waypoints = [centre(6, 2), centre(6, 8), centre(14, 8)];
    const trace: Vec2[] = [];
    // 3000 u/s × 100 ms = 300 单位：80 + 120 走完前两段，第三段（160）走到 100
    const res = advanceAlongPath(start, 1, waypoints, 3000, 100, g, trace);
    const planned = 80 + 120 + 160;
    expect(planned).toBe(360);
    expect(Math.hypot(res.pos.x - waypoints[2].x, res.pos.y - waypoints[2].y)).toBeCloseTo(360 - 300, 9);
    expect(trace).toEqual([waypoints[0], waypoints[1]]);
    expect(res.path).toEqual([waypoints[2]]);
    expect(res.arrived).toBe(false);
    expect(res.moved).toBeCloseTo(300, 9);
    expect(pathLengthFrom(start, [...trace, res.pos])).toBeCloseTo(res.moved, 9);
    expect(res.facing).toBe(1);
    // 下一帧走完：trace 记最后一个路经点，arrived
    const trace2: Vec2[] = [];
    const done = advanceAlongPath(res.pos, 1, res.path, 3000, 100, g, trace2);
    expect(trace2).toEqual([waypoints[2]]);
    expect(done.arrived).toBe(true);
    expect(done.path).toEqual([]);
    expect(done.moved).toBeCloseTo(60, 9);
    // dt 0 / 没路：不动、不算到达；dt 0 不清路线
    const idle = advanceAlongPath(start, 1, waypoints, 3000, 0, g, trace);
    expect(trace).toEqual([]);
    expect(idle.moved).toBe(0);
    expect(idle.path).toHaveLength(3);
    expect(idle.arrived).toBe(false);
    expect(advanceAlongPath(start, 1, [], 3000, 100, g, trace)).toMatchObject({ moved: 0, arrived: true, path: [] });
  });
});
