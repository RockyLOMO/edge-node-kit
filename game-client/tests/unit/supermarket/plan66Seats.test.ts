/**
 * 图3 回归：凳子可坐下 + 全场景座椅公共底层抽象。
 * - 公共 SeatSessionController：统一站位选择、座位预约占用、语音、坐/起状态、起身释放 token 并回到可走脱离点；
 * - 任意新凳子（包括未写进任何场景分支的全新小凳子定义）只要在几何注册表登记 seat 锚点并给出 SeatSpec 即可继承坐下；
 * - 超市所有座位配置（入口长椅、餐桌椅、仓库休息座、各卫生间马桶隔间）都挂到真实几何实例的 seat 锚点上，且落座臀高对齐座面；
 * - HumanActorArt.seatedFacing 支持左右朝向的坐姿画面。
 */
import { describe, expect, it } from 'vitest';
import { ActionTransactionController } from '../../../src/core/scene/interaction/actionTransaction';
import { OccupancyManager, occupancySlotKey } from '../../../src/core/scene/navigation/spatialAnchors';
import { InteractionLifecycle, type InteractionWalkRequest } from '../../../src/core/interaction/lifecycle';
import { build2DNavGrid } from '../../../src/core/home/roomNav';
import { EntityGeometryRegistry } from '../../../src/core/scene/entityRegistry';
import { canOccupy } from '../../../src/core/scene/navigation/collision';
import { PLAYER_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import type { FacingDir } from '../../../src/core/types';
import type { Vec2 } from '../../../src/core/home/roomNav';
import type { SceneEntityRef } from '../../../src/core/scene/contracts';
import { buildMarketEntityRegistry, MARKET_MAP_ID, MARKET_STATION_MAP } from '../../../src/core/scene/supermarket/marketCatalog';
import { loadContent, freshSave } from '../../helpers';
import { humanActorArtKey, humanActorInnerMarkup, type HumanActorArt } from '../../../src/ui/scene/actor/worldActorNode';

interface CapturedPose { x: number; y: number; sortY: number; facing: FacingDir }

async function seatModule() {
  return import('../../../src/core/interaction/seats') as unknown as Promise<{
    SEAT_HIP_RISE: number;
    SeatSessionController: new (opts: Record<string, unknown>) => {
      active: { anchorId: string; token: number; seatPoint: Vec2; exitPoint: Vec2 } | null;
      sit(spec: unknown): boolean;
      standUp(): boolean;
      dispose(): void;
    };
  }>;
}

function makeController(opts: {
  mod: Awaited<ReturnType<typeof seatModule>>;
  registry: EntityGeometryRegistry;
  mapId: string;
  grid: ReturnType<typeof build2DNavGrid>;
  occupancy: OccupancyManager;
  actorId?: string;
  seatedLog?: CapturedPose[];
  standLog?: Vec2[];
}) {
  const actions = new ActionTransactionController(opts.mapId, `sess-${opts.actorId ?? 'player'}`, opts.occupancy);
  let lastWalk: InteractionWalkRequest | null = null;
  const lifecycle = new InteractionLifecycle({
    actions,
    occupancy: opts.occupancy,
    walk: (req) => {
      lastWalk = req;
      // 模拟到达：把角色位置推进到接近站位，然后回调 onArrive
      (opts as unknown as { posRef?: Vec2 }).posRef && Object.assign((opts as unknown as { posRef: Vec2 }).posRef, req.stand);
      req.onArrive();
      return 'already_in_range';
    },
  });
  const ctrl = new opts.mod.SeatSessionController({
    actorId: opts.actorId ?? 'player',
    interaction: lifecycle,
    occupancy: opts.occupancy,
    geometry: opts.registry,
    mapId: opts.mapId,
    grid: () => opts.grid,
    actor: {
      get pos() { return (opts as { posRef?: Vec2 }).posRef ?? { x: 100, y: 200 }; },
      applySeated: (s: CapturedPose) => opts.seatedLog?.push({ x: s.x, y: s.y, sortY: s.sortY, facing: s.facing }),
      applyStanding: (exit: Vec2) => opts.standLog?.push({ ...exit }),
    },
  });
  return { ctrl, getLastWalk: () => lastWalk };
}

describe('公共 SeatSessionController（跨场景座椅抽象）', () => {
  it('超市入口长椅真实可坐、占用座位 token、他人不可重复坐、起身回可走点并释放 token', async () => {
    const mod = await seatModule();
    const catalog = (await import('../../../src/core/scene/supermarket/marketSeats')) as unknown as {
      marketSeatSpecForStation(id: string): unknown;
    };
    const spec = catalog.marketSeatSpecForStation('entrance_bench');
    expect(spec, 'entrance_bench must have a SeatSpec').toBeTruthy();

    const registry = buildMarketEntityRegistry();
    const { buildMarketEntityNav } = await import('../../../src/core/scene/supermarket/marketCatalog');
    const realGrid = buildMarketEntityNav(registry, PLAYER_FOOTPRINT).inflated;

    const occupancy = new OccupancyManager();
    const seatedLog: CapturedPose[] = [], standLog: Vec2[] = [];
    const { ctrl, getLastWalk } = makeController({ mod, registry, mapId: MARKET_MAP_ID, grid: realGrid, occupancy, seatedLog, standLog });
    expect(ctrl.sit(spec)).toBe(true);
    expect(ctrl.active).not.toBeNull();
    expect(seatedLog).toHaveLength(1);
    const pose = seatedLog[0]!;
    expect(pose.sortY).toBeGreaterThan(MARKET_STATION_MAP.get('entrance_bench')!.y); // 画在长椅座面 / 靠背之前还是之后：须在人座面之上（排在长椅之后绘制 → sortY 大于长椅）
    const seatKey = occupancySlotKey((spec as { owner: SceneEntityRef }).owner, ctrl.active!.anchorId);
    expect(occupancy.statusOf(seatKey)).toBe('occupied');

    // 另一名角色尝试坐同一个 anchor：已占用 → 该座位从候选里排除；若只剩一个座位则拒绝
    const spec1 = { ...(spec as Record<string, unknown>), anchorIds: [ctrl.active!.anchorId] };
    const otherSeated: CapturedPose[] = [];
    const other = makeController({ mod, registry, mapId: MARKET_MAP_ID, grid: realGrid, occupancy, actorId: 'npc2', seatedLog: otherSeated });
    expect(other.ctrl.sit(spec1)).toBe(false);
    expect(otherSeated).toHaveLength(0);

    // 起身：释放 token，落点回到 walk 站位（不在长椅 solid 里）
    expect(ctrl.standUp()).toBe(true);
    expect(ctrl.active).toBeNull();
    expect(occupancy.statusOf(seatKey)).toBe('free');
    expect(standLog).toHaveLength(1);
    const exit = standLog[0]!;
    expect(canOccupy(exit, PLAYER_FOOTPRINT, registry.queryMapColliders(MARKET_MAP_ID))).toBe(true);
    const walked = getLastWalk();
    expect(walked?.stand && Math.hypot(walked.stand.x - exit.x, walked.stand.y - exit.y)).toBeLessThan(1);
  });

  it('全新未特判的小凳子：只加几何 seat 锚点 + SeatSpec 就继承坐下与起身，不需要改任何场景 switch', async () => {
    const mod = await seatModule();
    const registry = new EntityGeometryRegistry();
    const mapId = 'test_stool_world';
    // 一个全新的小圆凳：solid 12x10，座位锚点 seat_1 在座面上方（角色臀落座，脚底在 node.y），approach 在南侧
    const def = {
      defId: 'test_stool_def', assetId: 'test.stool', origin: 'ground-anchor' as const, depthOffset: 0,
      colliders: [{ id: 'body', mode: 'solid' as const, shape: { kind: 'rect' as const, cx: 0, cy: -5, w: 14, h: 10 }, group: 'fixture', blocks: ['player'] }],
      placement: [{ kind: 'rect' as const, cx: 0, cy: -5, w: 14, h: 10 }],
      anchors: [
        { id: 'seat_1', kind: 'seat' as const, point: { x: 0, y: -5 + mod.SEAT_HIP_RISE }, facing: 'down' as const },
        { id: 'approach', kind: 'approach' as const, point: { x: 0, y: 28 }, facing: 'up' as const },
      ],
    };
    registry.registerDefinition(def);
    registry.registerInstance({ instanceId: 'test:stool_42', defId: 'test_stool_def', mapId, transform: { x: 300, y: 200, rotation: 0, scaleX: 1, scaleY: 1 } });
    const colliders = registry.queryMapColliders(mapId);
    const grid = build2DNavGrid({
      originX: 240, originY: 140, cols: 24, rows: 24, cellSize: 5, defaultWalkable: true,
      blockedRects: [{ id: 's', x: 293, y: 190, width: 14, height: 10 }],
    });

    const occupancy = new OccupancyManager();
    const seatedLog: CapturedPose[] = [], standLog: Vec2[] = [];
    const { ctrl } = makeController({ mod, registry, mapId, grid, occupancy, seatedLog, standLog });
    const stoolSpec = {
      id: 'stool-42', instanceId: 'test:stool_42', owner: { sceneId: 'test', kind: 'station', id: 'test:stool_42' } satisfies SceneEntityRef,
      noun: { en: 'Stool', zh: '小圆凳' }, anchorIds: ['seat_1'],
    };
    expect(ctrl.sit(stoolSpec)).toBe(true);
    expect(seatedLog).toHaveLength(1);
    expect(seatedLog[0]!.x).toBeCloseTo(300, 4);
    // 臀底世界高度 = node.y - SEAT_HIP_RISE 正好落在座面（y=195）附近
    const seatSurface = 200 - 5;
    expect(Math.abs((seatedLog[0]!.y - mod.SEAT_HIP_RISE) - seatSurface)).toBeLessThan(2.5);
    ctrl.standUp();
    expect(standLog[0]).toEqual({ x: expect.any(Number), y: expect.any(Number) });
    expect(canOccupy(standLog[0]!, PLAYER_FOOTPRINT, colliders)).toBe(true);
  });

  it('超市全部座椅站点都有 SeatSpec 且在真实实体注册表上挂好 seat 锚点', async () => {
    const mod = await seatModule();
    const catalog = (await import('../../../src/core/scene/supermarket/marketSeats')) as unknown as {
      MARKET_SEAT_SPECS: ReadonlyArray<{ id: string; instanceId: string; owner: SceneEntityRef; stationId: string; surfaceY?: number }>;
      marketSeatSpecForStation(id: string): unknown;
    };
    const specs = catalog.MARKET_SEAT_SPECS;
    expect(specs.length).toBe(7);
    expect(catalog.marketSeatSpecForStation('entrance_bench')).toBeTruthy();
    expect(catalog.marketSeatSpecForStation('dining_table')).toBeTruthy();
    expect(catalog.marketSeatSpecForStation('warehouse_break_nook')).toBeTruthy();
    expect(catalog.marketSeatSpecForStation('promo_board')).toBeNull();

    const registry = buildMarketEntityRegistry();
    const colliders = registry.queryMapColliders(MARKET_MAP_ID);
    const anchors = registry.queryMapAnchors(MARKET_MAP_ID);
    for (const spec of specs) {
      const seatAnchors = anchors.filter(a => a.instanceId === spec.instanceId && a.anchor.kind === 'seat');
      expect(seatAnchors.length, `${spec.id} seat anchors on ${spec.instanceId}`).toBeGreaterThanOrEqual(1);
      expect(spec.owner.sceneId).toBe('supermarket');
      for (const a of seatAnchors) {
        // 臀底对齐座面（surfaceY 若提供）
        if (spec.surfaceY !== undefined) {
          expect(Math.abs((a.anchor.point.y - mod.SEAT_HIP_RISE) - spec.surfaceY), `${spec.id} hip alignment`).toBeLessThan(4);
        }
      }
    }
    void colliders;
  });
});

describe('坐姿美术朝向支持', () => {
  it('HumanActorArt.seatedFacing 影响外观 key 和渲染画面（left 内建镜像）', () => {
    const content = loadContent();
    const save = freshSave(content);
    const base: HumanActorArt = { look: { appearance: save.profile.appearance, outfit: save.profile.outfit }, seated: true };
    const left: HumanActorArt = { ...base, seatedFacing: 'left' };
    const right: HumanActorArt = { ...base, seatedFacing: 'right' };
    expect(humanActorArtKey(left)).not.toBe(humanActorArtKey(right));
    expect(humanActorArtKey(base)).not.toBe(humanActorArtKey(left));
    const leftSvg = humanActorInnerMarkup(content, left);
    const rightSvg = humanActorInnerMarkup(content, right);
    expect(leftSvg).toContain('scale(-1 1)');
    expect(rightSvg).not.toContain('scale(-1 1)');
    expect(leftSvg).not.toBe(humanActorInnerMarkup(content, { ...base, seatedFacing: 'down' }));
  });
});

describe('图3 坐姿交互闭环：坐在马桶/餐桌上原地打开菜单，不先被 externalWalkStandUp 拉起', () => {
  it('seatedStationMenuKind 只拦截「当前正坐着的那一个」马桶或餐桌，点别处仍走正常起身寻路', async () => {
    const mod = await import('../../../src/core/scene/supermarket/marketSeats') as unknown as {
      seatedStationMenuKind?: (stationId: string, seatedStationId: string | null) => 'toilet' | 'dining' | null;
    };
    expect(typeof mod.seatedStationMenuKind, 'marketSeats 导出 seatedStationMenuKind').toBe('function');
    const fn = mod.seatedStationMenuKind!;
    expect(fn('restroom_toilet_w1', 'restroom_toilet_w1')).toBe('toilet');
    expect(fn('restroom_toilet_m1', 'restroom_toilet_m1')).toBe('toilet');
    expect(fn('restroom_toilet_m1', 'restroom_toilet_w1')).toBeNull();
    expect(fn('dining_table', 'dining_table')).toBe('dining');
    expect(fn('promo_board', 'dining_table')).toBeNull();
    expect(fn('entrance_bench', 'dining_table')).toBeNull();
    expect(fn('cart_parking', 'restroom_toilet_w1')).toBeNull();
    expect(fn('dining_table', null)).toBeNull();
    expect(fn('restroom_toilet_w1', null)).toBeNull();
  });

  it('supermarket.handleStationClick 在 marketInteraction.run 之前拦截原地坐姿菜单，且坐姿动作按钮仍在菜单里', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../../../src/scenes/supermarket/supermarket.ts', import.meta.url), 'utf8');
    const hIdx = src.indexOf('const handleStationClick = ');
    expect(hIdx).toBeGreaterThan(0);
    const runIdx = src.indexOf('marketInteraction.run({', hIdx);
    expect(runIdx).toBeGreaterThan(hIdx);
    const pre = src.slice(hIdx, runIdx);
    expect(pre, 'handleStationClick 在 marketInteraction.run 前调用 seatedStationMenuKind').toContain('seatedStationMenuKind(');
    expect(pre, '传入当前坐姿座位 stationId').toContain('seatSession?.active?.spec.stationId');
    expect(pre).toContain("=== 'toilet'");
    expect(pre).toContain('openToiletMenu(stationId, seatSpec)');
    expect(pre).toContain('restroomHalfAllowed(stationId)');
    expect(pre).toContain("=== 'dining'");
    expect(pre).toContain('openDiningMenu()');
    expect(src).toContain('diningSeatMenuActionIds(Boolean(seatSession?.isSeated))');
    expect(src).toContain('stand: () => { seatSession?.standUp(); }');
    expect(src).toContain("id: 'dining_stand'");
  });
});

describe('图3 餐桌与马桶菜单契约（66 号实拍回归：空手点餐桌直通坐下不嵌套寻路、坐姿不显示重复“坐下”）', () => {
  it('diningTableTapMode：无即食商品站着点餐桌直接坐下（单次寻路），有即食商品才开菜单选吃或坐', async () => {
    const mod = await import('../../../src/core/scene/supermarket/marketSeats') as unknown as {
      diningTableTapMode?: (hasEdibleFood: boolean) => 'sit-directly' | 'open-menu';
    };
    expect(typeof mod.diningTableTapMode, 'marketSeats 导出 diningTableTapMode').toBe('function');
    expect(mod.diningTableTapMode!(false)).toBe('sit-directly');
    expect(mod.diningTableTapMode!(true)).toBe('open-menu');
  });

  it('同一马桶菜单复用语音动作，落座成功后发声，冲水与起立原位执行', async () => {
    const { buildToiletMenu } = await import('../../../src/ui/scene/interaction/toiletMenu');
    const events: string[] = [];
    let arrive: () => void = () => { throw new Error('no seat requested'); };
    const menu = (seated: boolean) => buildToiletMenu({
      targetId: 'test', x: 1, y: 2, languageMode: 'en-zh', seated, activity: 'pee',
      audio: { pop: () => events.push('pop'), toiletFlush: () => events.push('water'), click: () => events.push('click') },
      listen: () => undefined, speak: group => events.push(group),
      sit: (activity, done) => { events.push(`seat:${activity}`); arrive = done; },
      flush: ms => events.push(`flush:${ms}`), stand: () => events.push('rise'),
    }).actions;
    expect(menu(false).map(item => item.id)).toEqual(['pee', 'poop', 'flush']);
    menu(false)[1]!.onClick();
    expect(events).toEqual(['seat:pupu']);
    arrive();
    expect(events.splice(0)).toEqual(['seat:pupu', 'pop', 'poop']);
    const actions = menu(true);
    expect(actions.map(item => item.id)).toEqual(['pee', 'poop', 'flush', 'stand']);
    expect(actions[0]!.active).toBe(true);
    actions[2]!.onClick();
    actions[3]!.onClick();
    expect(events).toEqual(['flush:1500', 'water', 'flush', 'rise', 'click', 'stand']);
  });

  it('diningSeatMenuActionIds：未坐只给 dining_sit，已坐只给 dining_stand（不会出现坐下与起身并列或重复坐下）', async () => {
    const mod = await import('../../../src/core/scene/supermarket/marketSeats') as unknown as {
      diningSeatMenuActionIds?: (isSeated: boolean) => string[];
    };
    expect(typeof mod.diningSeatMenuActionIds, 'marketSeats 导出 diningSeatMenuActionIds').toBe('function');
    expect(mod.diningSeatMenuActionIds!(false)).toEqual(['dining_sit']);
    expect(mod.diningSeatMenuActionIds!(true)).toEqual(['dining_stand']);
  });

  it('supermarket 接线：菜单按纯函数动作 id 渲染，空手点餐桌在 marketInteraction.run 前直接走 trySitInMarketSeat', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../../../src/scenes/supermarket/supermarket.ts', import.meta.url), 'utf8');
    expect(src).toContain('buildToiletMenu(');
    expect(src).toContain('diningSeatMenuActionIds(');
    const hIdx = src.indexOf('const handleStationClick = ');
    const runIdx = src.indexOf('marketInteraction.run({', hIdx);
    const pre = src.slice(hIdx, runIdx);
    expect(pre).toContain('diningTableTapMode(');
    expect(pre).toContain("stationId === 'dining_table'");
    expect(pre).toContain('trySitInMarketSeat(');
  });
});
