/**
 * 57 号 §4.4 补：主角顶住了，换一层导航细格再试一次（50–60 集成验收 2026-12-16 修）。
 *
 * 现象：从客厅点卧室衣柜，主角沿墙根走到衣柜和床头相接的死角（两件内置设施的碰撞体在 (−280, 200) 一个角相接），
 * 顶住 → 重规划 → 还是同一条路 → 如实报「去不了」。实际衣柜就在跟前，绕过床就到。
 * 原因：起点那一格在一级细格的安全边距里（或终点落进边距）时，这一程用二级（贴着家具边的路），路靠挪点和滑开才走得过去；
 * 拐进死角以后在同一层上怎么重规划都是它。
 * 修法：重规划之后仍然挤不动时，先问场景「换哪一层细格」：小屋给一级（整段离家具一个身位），在它上面按同一组
 * 候选目的地再规划一次；有路接着走，没路 / 没得换照旧如实结束，只报一次去不了。一程只换一次。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { build2DNavGrid, type NavGrid, type NavRect2D, type Vec2 } from '../../../src/core/home/roomNav';
import { canOccupy, createActorFootprint } from '../../../src/core/scene/navigation/collision';
import { PlayerWalker, type MotionCollisionContext, type StallGridSwitch } from '../../../src/core/scene/movement/actorMovement';
import { MoveSession } from '../../../src/core/scene/movement/movementIntent';
import { PLAYER_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import { EntityGeometryRegistry } from '../../../src/core/scene/entityRegistry';
import type { GeometryDef } from '../../../src/core/scene/navigation/entityGeometry';
import { HOME_MAP_ID } from '../../../src/core/scene/home/homeEntities';
import { BUILT_IN_HOME_OBJECT_MAP } from '../../../src/core/home/homeObjects';
import { buildHomeStarterLayout } from '../../../src/core/home/homeStarterLayout';
import { RoomSimulation } from '../../../src/activities/home/roomSimulation';
import { SceneScope } from '../../../src/ui/scope';
import { loadContent } from '../../helpers';

const DT = 16;
/** 主角脚印：半径 8（和 57 T11 的实验台一致） */
const FOOT = createActorFootprint(8, 6, 'player');
const MAP = 't57_stall_fallback';

function lab(blocked: readonly NavRect2D[] = []): NavGrid {
  return build2DNavGrid({ originX: 0, originY: 0, cols: 60, rows: 40, cellSize: 20, defaultWalkable: true, blockedRects: blocked });
}

const BOX_DEF: GeometryDef = {
  defId: 't57_stall_box',
  assetId: 't57_stall_box',
  origin: 'ground-anchor',
  colliders: [{ id: 'body', mode: 'solid', shape: { kind: 'rect', cx: 0, cy: 0, w: 1, h: 1 }, group: 'test', blocks: ['player', 'npc', 'pet'] }],
  placement: [{ kind: 'rect', cx: 0, cy: 0, w: 1, h: 1 }],
  anchors: [],
  depthOffset: 0,
};

function world(): { registry: EntityGeometryRegistry; ctx: MotionCollisionContext } {
  const registry = new EntityGeometryRegistry();
  registry.registerDefinition(BOX_DEF);
  return { registry, ctx: { registry, mapId: MAP, footprint: FOOT } };
}

function box(registry: EntityGeometryRegistry, instanceId: string, cx: number, cy: number, w: number, h: number): void {
  registry.registerInstance({ instanceId, defId: BOX_DEF.defId, mapId: MAP, transform: { x: cx, y: cy, rotation: 0, scaleX: w, scaleY: h } });
}

/** 带假时钟的主角，记下到达 / 去不了 / 取消的次数 */
function hero(ctx: MotionCollisionContext, nav: NavGrid, start: Vec2) {
  let now = 1000;
  const session = new MoveSession(() => now);
  const log = { arrive: 0, requestUnreachable: 0, hookUnreachable: 0, cancel: 0, walkEnds: 0, sourceCalls: 0 };
  const walker = new PlayerWalker(start, {
    grid: nav,
    session,
    hooks: {
      onUnreachable: () => void (log.hookUnreachable += 1),
      onWalkStart: () => undefined,
      onWalkEnd: () => void (log.walkEnds += 1),
    },
  });
  walker.setCollisionContext(ctx);
  const go = (target: Vec2): void => {
    walker.moveTo(target, {
      onArrive: () => void (log.arrive += 1),
      onCancel: () => void (log.cancel += 1),
      onUnreachable: () => void (log.requestUnreachable += 1),
    });
  };
  const tick = (): boolean => {
    now += DT;
    return walker.tick(DT);
  };
  /** 一帧帧走到这一程结束（最多 maxFrames 帧）；返回走了多少帧 */
  const run = (maxFrames: number): number => {
    let ticks = 0;
    while (walker.walking && ticks < maxFrames) {
      tick();
      ticks += 1;
    }
    return ticks;
  };
  const source = (pick: (candidates: readonly Vec2[]) => StallGridSwitch | null): void => {
    walker.setStallGridSource((candidates) => {
      log.sourceCalls += 1;
      return pick(candidates);
    });
  };
  return { walker, log, go, tick, run, source };
}

function stubDomGlobals(): void {
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', { documentElement: { dataset: {} } });
}

describe('57 §4.4 补：顶住了换一层细格再试一次（PlayerWalker）', () => {
  /** 四面实体墙把 (600, 300) 围死，导航格里全是可走格 */
  function sealed(): { registry: EntityGeometryRegistry; ctx: MotionCollisionContext } {
    const out = world();
    box(out.registry, 'seal_w', 540, 300, 16, 136);
    box(out.registry, 'seal_e', 660, 300, 16, 136);
    box(out.registry, 'seal_n', 600, 232, 144, 16);
    box(out.registry, 'seal_s', 600, 368, 144, 16);
    return out;
  }

  const sameAsBefore: Array<{ name: string; wire: (h: ReturnType<typeof hero>, nav: NavGrid) => void; sourceCalls: number }> = [
    { name: '没接来源', wire: () => undefined, sourceCalls: 0 },
    { name: '来源说没得换', wire: (h) => h.source(() => null), sourceCalls: 1 },
    { name: '来源给的还是这一层', wire: (h, nav) => h.source(() => ({ grid: nav })), sourceCalls: 1 },
  ];

  for (const { name, wire, sourceCalls } of sameAsBefore) {
    it(`${name}：行为和以前一样——去抖重规划之后还挤不动就如实报一次去不了，不会永远顶着推`, () => {
      const { registry, ctx } = sealed();
      const nav = lab();
      const h = hero(ctx, nav, { x: 100, y: 300 });
      wire(h, nav);
      h.go({ x: 600, y: 300 });
      const ticks = h.run(2000);
      expect(h.walker.walking, '不会永远顶着推').toBe(false);
      expect(ticks, '有限步内结束').toBeLessThan(2000);
      expect(h.walker.pos.x, '停在西墙面上').toBeCloseTo(532 - FOOT.radius, 1);
      expect(h.log.arrive, '没有假到达').toBe(0);
      expect(h.log.requestUnreachable + h.log.hookUnreachable, '去不了只报一次').toBe(2);
      expect(h.log.cancel, '挤不动不算取消').toBe(0);
      // 分派时先 cancel 过一次（场景收起旧的目的地圈，原有行为），这里只数这一程结束时的那一次
      expect(h.log.walkEnds - 1, '结束时只收起一次目的地圈').toBe(1);
      expect(h.log.sourceCalls, '一程最多问一次').toBe(sourceCalls);
      expect(registry.listInstances(MAP).length, '四面墙都还在注册表里').toBe(4);
      const stopped = { ...h.walker.pos };
      for (let i = 0; i < 60; i++) h.tick();
      expect(h.walker.pos, '已经停了：再给多少帧都不动').toEqual(stopped);
      expect(h.log.requestUnreachable + h.log.hookUnreachable, '不再报').toBe(2);
    });
  }

  it('网格不知道的实体墙把直路挡死：换到知道这堵墙的那一层以后绕过去，到了；回调、目的地圈都不重来', () => {
    const { registry, ctx } = world();
    // 一堵只有实体碰撞体的竖墙（y 200..400），直路 (100, 300) → (900, 300) 正对着它
    box(registry, 'wall', 508, 300, 16, 200);
    const blind = lab();
    // 这一层知道墙（连一个格的余量一起挡掉），能从上面绕
    const aware = lab([{ x: 480, y: 160, width: 56, height: 280 }]);
    const h = hero(ctx, blind, { x: 100, y: 300 });
    h.source(() => ({ grid: aware }));
    h.go({ x: 900, y: 300 });
    const ticks = h.run(6000);
    expect(ticks, '有限步内走完').toBeLessThan(6000);
    expect(h.walker.walking).toBe(false);
    expect(h.log.sourceCalls, '顶死了才问，一程只问一次').toBe(1);
    expect(h.walker.replans, '先在原层重规划一次，换层后再规划一次').toBeGreaterThanOrEqual(2);
    expect(h.walker.pos.x, '绕过墙到了').toBeCloseTo(900, 5);
    expect(h.walker.pos.y).toBeCloseTo(300, 5);
    expect(h.log.arrive).toBe(1);
    expect(h.log.requestUnreachable + h.log.hookUnreachable, '没有报去不了').toBe(0);
    expect(h.log.cancel, '换层不是取消').toBe(0);
    expect(h.log.walkEnds - 1, '到达时只收起一次目的地圈').toBe(1);
  });

  it('来源可以连终点一起换（原终点在新的那一层上站不了）：按新终点到了，不因为离原终点远而报去不了；来源拿到的就是这一程的候选站位', () => {
    const { registry, ctx } = world();
    // 目的地 (900, 300) 整个在一块只有实体碰撞体的实心台子里：直路走到台子西面就顶住
    box(registry, 'block', 900, 300, 40, 40);
    const blind = lab();
    // 这一层知道台子（连一个格的余量一起挡掉）
    const aware = lab([{ x: 840, y: 240, width: 120, height: 120 }]);
    const h = hero(ctx, blind, { x: 100, y: 300 });
    let seen: readonly Vec2[] = [];
    h.source((candidates) => {
      seen = candidates;
      return { grid: aware, candidates: [{ x: 860, y: 370 }] };
    });
    h.go({ x: 900, y: 300 });
    const ticks = h.run(6000);
    expect(ticks, '有限步内走完').toBeLessThan(6000);
    expect(h.walker.walking).toBe(false);
    expect(seen, '来源拿到的是这一程的候选站位').toEqual([{ x: 900, y: 300 }]);
    expect(h.log.sourceCalls).toBe(1);
    expect(h.walker.pos.x, '停到换过的终点').toBeCloseTo(860, 5);
    expect(h.walker.pos.y).toBeCloseTo(370, 5);
    expect(h.log.arrive, '离原终点 70 多单位，照样算到了').toBe(1);
    expect(h.log.requestUnreachable + h.log.hookUnreachable).toBe(0);
    expect(h.log.cancel).toBe(0);
    expect(h.log.walkEnds - 1).toBe(1);
  });

  it('换了那一层也没有路：照旧如实结束，去不了只报一次（不在换层之后又收尾一次）', () => {
    const { registry, ctx } = world();
    box(registry, 'wall', 508, 300, 16, 200);
    const blind = lab();
    // 这一层把目的地整个围死：换了也寻不到路
    const dead = lab([{ x: 860, y: 260, width: 120, height: 120 }]);
    const h = hero(ctx, blind, { x: 100, y: 300 });
    h.source(() => ({ grid: dead }));
    h.go({ x: 900, y: 300 });
    const ticks = h.run(4000);
    expect(h.walker.walking).toBe(false);
    expect(ticks).toBeLessThan(4000);
    expect(h.log.sourceCalls).toBe(1);
    expect(h.log.arrive, '没有假到达').toBe(0);
    expect(h.log.requestUnreachable, '请求的 onUnreachable 只一次').toBe(1);
    expect(h.log.hookUnreachable, '场景的 onUnreachable 只一次').toBe(1);
    expect(h.log.cancel).toBe(0);
    expect(h.log.walkEnds - 1, '结束时只收起一次目的地圈').toBe(1);
    for (let i = 0; i < 60; i++) h.tick();
    expect(h.log.requestUnreachable + h.log.hookUnreachable).toBe(2);
  });
});

describe('57 §4.4 补：小屋里点衣柜不再「去不了」（RoomSimulation，首套 home-starter 布局）', () => {
  afterEach(() => vi.unstubAllGlobals());

  function makeSim(start: Vec2) {
    const content = loadContent();
    const petKind = content.raw.scenes.pets[0].id;
    const { placed } = buildHomeStarterLayout(content, petKind, 0);
    const scope = new SceneScope();
    const unreachable: Vec2[] = [];
    const sim = new RoomSimulation(
      scope,
      content.furniture,
      placed,
      true,
      { onBubble: () => undefined, onBubblePop: () => undefined, onBallKick: () => undefined, onUnreachable: (pt) => void unreachable.push({ ...pt }) },
      true,
      { point: start, petPoint: { x: 632, y: 204 }, facing: 'down', zoneId: 'living' },
    );
    const step = (): void => (sim as unknown as { tick(dtMs: number): void }).tick(DT);
    return { sim, scope, unreachable, step };
  }

  const cases: Array<{ name: string; start: Vec2 }> = [
    { name: '客厅（起点那一格在一级的安全边距里，这一程本来走二级）', start: { x: 230, y: 245.1 } },
    { name: '穿衣镜旁（终点被挪进了一级的安全边距，这一程本来走二级）', start: { x: -92, y: 204 } },
  ];

  for (const { name, start } of cases) {
    it(`从${name}点卧室衣柜：到了衣柜跟前，没有报去不了`, () => {
      stubDomGlobals();
      const wardrobe = BUILT_IN_HOME_OBJECT_MAP.get('wardrobe')!;
      const stand = { x: wardrobe.standX, y: wardrobe.standY };
      const { sim, scope, unreachable, step } = makeSim(start);
      try {
        const colliders = sim.entityGeometry.queryMapColliders(HOME_MAP_ID);
        // 前提：起点本来就是合法脚点（不是被挪到别处站着的）
        expect(sim.getPlayerPose()).toMatchObject({ x: start.x, y: start.y });
        expect(canOccupy(sim.getPlayerPose(), PLAYER_FOOTPRINT, colliders), '起点脚下不压着家具').toBe(true);
        // 当前衣柜与床头间的窄缝仍不足以让角色穿过，检验真实布局下的绕行。
        const aabbOf = (id: string) => sim.entityGeometry.getResolved(`home:${id}:0`)!.colliders[0].aabb;
        expect(aabbOf('wardrobe')).toMatchObject({ maxX: -284, maxY: 168 });
        expect(aabbOf('bedroom_bed')).toMatchObject({ minX: -271, minY: 208 });

        let arrived = 0;
        const status = sim.walkPlayerToPoint(stand, wardrobe.x, () => void (arrived += 1), { onUnreachable: () => undefined });
        expect(status).toBe('walking');
        let frames = 0;
        const maxFrames = Math.ceil(30_000 / DT);
        while (arrived === 0 && unreachable.length === 0 && frames < maxFrames) {
          step();
          frames += 1;
        }
        expect(unreachable, '没有报去不了').toEqual([]);
        expect(arrived, '到了').toBe(1);
        const pose = sim.getPlayerPose();
        expect(Math.hypot(pose.x - stand.x, pose.y - stand.y), '停在衣柜的站位旁（和平时点衣柜停下的位置一样远）').toBeLessThanOrEqual(30);
        expect(canOccupy(pose, PLAYER_FOOTPRINT, colliders), '终点脚下不压着家具').toBe(true);
      } finally {
        sim.dispose();
        scope.dispose();
      }
    });
  }
});
