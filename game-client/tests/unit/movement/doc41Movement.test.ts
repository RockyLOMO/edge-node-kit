/**
 * 41 号 §2 / §7：统一人物移动核心（PlayerWalker）与宠物跟随（PetFollower）的纯规则测试。
 * 小屋是移动标杆：四张物理地图的主角都走同一个控制器、同一套 108 / 184 速度。
 */
import { describe, expect, it } from 'vitest';
import { build2DNavGrid, findPath, isPixelWalkable, type NavGrid, type NavRect2D, type Vec2 } from '../../../src/core/home/roomNav';
import { buildNavGrid } from '../../../src/core/home/roomNav';
import { buildMarketNavGrid } from '../../../src/core/scene/supermarket/marketCatalog';
import { buildBankNavGrid } from '../../../src/core/scene/bank/bankSceneDef';
import { TOWN_DEFAULT_SPAWN, buildTownNavGrid } from '../../../src/core/scene/town/townSceneDef';
import {
  PetFollower,
  PlayerWalker,
  REPLAN_DEBOUNCE_MS,
  stepActorMotion,
} from '../../../src/core/scene/movement/actorMovement';
import { PET_STUCK_GIVEUP_MS } from '../../../src/core/actor/petAi';
import { DEFAULT_HUMAN_RUN_SCALE, runScaleOf } from '../../../src/core/scene/movement/biomechanics';
import type { GeometryDef } from '../../../src/core/scene/navigation/entityGeometry';
import { EntityGeometryRegistry } from '../../../src/core/scene/entityRegistry';
import { createActorFootprint } from '../../../src/core/scene/navigation/collision';
import {
  ACTOR_JOG_SPEED,
  ACTOR_WALK_SPEED,
  JOG_DISTANCE_THRESHOLD,
} from '../../../src/core/scene/navigation/spatialAnchors';
import type { GateCheckResult } from '../../../src/core/scene/mapRegistry';

const DT = 10;

function grid(blocked: readonly NavRect2D[] = [], w = 800, h = 400): NavGrid {
  return build2DNavGrid({ originX: 0, originY: 0, cols: w / 20, rows: h / 20, cellSize: 20, defaultWalkable: true, blockedRects: blocked });
}

function run(walker: PlayerWalker, seconds: number, onTick?: (i: number) => void): void {
  const ticks = Math.round((seconds * 1000) / DT);
  for (let i = 0; i < ticks; i++) {
    walker.tick(DT);
    onTick?.(i);
  }
}

describe('41 号 P0：统一人物移动核心', () => {
  it('四张物理地图（小屋 / 小镇 / 超市 / 银行）的主角在相同距离下耗时一致：步行按地面速度等速，水平小跑按 DEFAULT_HUMAN_RUN_SCALE 倍率', () => {
    const cases: Array<{ name: string; nav: NavGrid; from: Vec2 }> = [
      { name: 'home', nav: buildNavGrid(new Map(), []), from: { x: 120, y: 300 } },
      { name: 'town', nav: buildTownNavGrid(), from: { x: TOWN_DEFAULT_SPAWN.x, y: TOWN_DEFAULT_SPAWN.y } },
      { name: 'market', nav: buildMarketNavGrid(), from: { x: 540, y: 286 } },
      { name: 'bank', nav: buildBankNavGrid(), from: { x: 700, y: 300 } },
    ];
    for (const c of cases) {
      const walkTarget = { x: c.from.x + ACTOR_WALK_SPEED, y: c.from.y };
      // 这一段必须是笔直的可行走地面，量的才是纯速度
      expect(findPath(c.nav, c.from, walkTarget), `${c.name} straight lane`).toHaveLength(1);
      const walker = new PlayerWalker(c.from, { grid: c.nav });
      expect(walker.moveTo(walkTarget), `${c.name} dispatch`).toBe('walking');
      expect(walker.jogging, `${c.name} 108u 不触发小跑`).toBe(false);
      // 走 0.5 秒（50 帧）：位移必须正好是 54，说明每帧推进与地图无关
      for (let i = 0; i < 50; i++) walker.tick(DT);
      expect(walker.walking, `${c.name} 半程还在走`).toBe(true);
      expect(walker.pos.x - c.from.x, `${c.name} 步行 0.5 秒的距离`).toBeCloseTo(ACTOR_WALK_SPEED * 0.5, 6);
      let elapsed = 0.5;
      while (walker.walking && elapsed < 5) {
        walker.tick(DT);
        elapsed += DT / 1000;
      }
      expect(walker.walking, `${c.name} arrived`).toBe(false);
      // 108u / 108u每秒 = 1 秒，末帧只能有浮点误差级别的提前
      expect(Math.abs(elapsed - ACTOR_WALK_SPEED / ACTOR_WALK_SPEED), `${c.name} walk time`).toBeLessThanOrEqual(DT / 1000 + 1e-9);
      expect(walker.pos.x).toBeCloseTo(walkTarget.x, 5);

      // 小跑：T-10 起水平小跑默认倍率 runScale.x（DEFAULT_HUMAN_RUN_SCALE 与步距同源），按屏幕距离等速推进
      const jogHorizSpeed = ACTOR_JOG_SPEED * runScaleOf(DEFAULT_HUMAN_RUN_SCALE, 1, 0);
      const jogWalker = new PlayerWalker(c.from, { grid: c.nav });
      jogWalker.motion.jogging = true;
      jogWalker.motion.path = [{ x: c.from.x + jogHorizSpeed, y: c.from.y }];
      for (let i = 0; i < 50; i++) jogWalker.tick(DT);
      expect(jogWalker.pos.x - c.from.x, `${c.name} 小跑 0.5 秒的距离`).toBeCloseTo(jogHorizSpeed * 0.5, 6);
      let jogElapsed = 0.5;
      while (jogWalker.walking && jogElapsed < 5) {
        jogWalker.tick(DT);
        jogElapsed += DT / 1000;
      }
      expect(Math.abs(jogElapsed - 1), `${c.name} jog time`).toBeLessThanOrEqual(DT / 1000 + 1e-9);
    }
  });

  it('超过 220 世界单位自动小跑，220 以内保持步行（与小屋的长路自动小跑语义一致）', () => {
    const nav = grid();
    const short = new PlayerWalker({ x: 100, y: 200 }, { grid: nav });
    short.moveTo({ x: 100 + JOG_DISTANCE_THRESHOLD, y: 200 });
    expect(short.jogging).toBe(false);
    const long = new PlayerWalker({ x: 100, y: 200 }, { grid: nav });
    long.moveTo({ x: 100 + JOG_DISTANCE_THRESHOLD + 20, y: 200 });
    expect(long.jogging).toBe(true);
    // 步态相位：小跑比走路推进得快。路要比这一步走得过的远：57 号 §4.1 起相位只按真正在走的时间推进，
    // 50 单位的小跑半路就到了，相位反而比还在走的人少——这里比的是同样走满 1 秒时的相位速率
    const walkState = { x: 0, y: 0, facing: 1 as const, facingDir: 'down' as const, path: [{ x: 0, y: 300 }], jogging: false, walkPhase: 0, distanceWalked: 0 };
    const jogState = { ...walkState, jogging: true };
    stepActorMotion(walkState, 1000, { walkSpeed: 108, jogSpeed: 184 });
    stepActorMotion(jogState, 1000, { walkSpeed: 108, jogSpeed: 184 });
    expect(jogState.walkPhase).toBeGreaterThan(walkState.walkPhase);
  });

  it('空路径不再当作直线成功：被墙完全隔开的目标如实返回 unreachable 且原地不动；点在障碍物里只走到它旁边的合法站位，全程不穿墙', () => {
    const nav = grid([{ x: 300, y: 0, width: 40, height: 300 }, { x: 480, y: 0, width: 40, height: 400 }]);
    const unreachable: Vec2[] = [];
    const walker = new PlayerWalker({ x: 100, y: 200 }, { grid: nav, hooks: { onUnreachable: (pt) => unreachable.push(pt) } });
    // 墙另一侧完全隔开的目标：去不了就是去不了，不走直线、不瞬移
    expect(walker.moveTo({ x: 700, y: 200 })).toBe('unreachable');
    expect(walker.pos).toEqual({ x: 100, y: 200 });
    expect(walker.walking).toBe(false);
    run(walker, 2);
    expect(walker.pos).toEqual({ x: 100, y: 200 });
    expect(unreachable).toEqual([{ x: 700, y: 200 }]);
    // 目标点本身在障碍物里（点到了墙）：走到它旁边最近的合法站位（墙左侧 24 单位），绝不穿进障碍
    const beside = new PlayerWalker({ x: 100, y: 200 }, { grid: nav });
    expect(beside.moveTo({ x: 320, y: 100 })).toBe('walking');
    let besideWalkable = true;
    run(beside, 6, () => {
      if (!isPixelWalkable(nav, beside.pos.x, beside.pos.y)) besideWalkable = false;
    });
    expect(besideWalkable).toBe(true);
    expect(beside.pos).toEqual({ x: 296, y: 100 });
    // 绕得过去的目标走真实的路，并且一路都在可行走格上
    const around = new PlayerWalker({ x: 100, y: 200 }, { grid: nav });
    expect(around.moveTo({ x: 400, y: 200 })).toBe('walking');
    let allWalkable = true;
    run(around, 6, () => {
      if (!isPixelWalkable(nav, around.pos.x, around.pos.y)) allWalkable = false;
    });
    expect(allWalkable).toBe(true);
    expect(around.walking).toBe(false);
    expect(Math.hypot(around.pos.x - 400, around.pos.y - 200)).toBeLessThan(1);
  });

  it('到达回调只触发一次；新意图取消旧意图；途中取消不再到达；已经在旁边时不迈步', () => {
    const nav = grid();
    let arrivals = 0;
    const cancelled: string[] = [];
    const walker = new PlayerWalker({ x: 100, y: 200 }, { grid: nav });
    walker.walkToPoint({ x: 200, y: 200 }, 200, () => {
      arrivals += 1;
    }, { onCancel: () => cancelled.push('first') });
    run(walker, 0.2);
    // 新意图：旧的被取消，回调不会再触发
    walker.walkToPoint({ x: 100, y: 320 }, 100, () => {
      arrivals += 1;
    }, { onCancel: () => cancelled.push('second') });
    expect(cancelled).toEqual(['first']);
    run(walker, 3);
    expect(arrivals).toBe(1);
    expect(walker.hasPending).toBe(false);
    // 途中取消：不触发到达
    const cancelledWalker = new PlayerWalker({ x: 100, y: 320 }, { grid: nav });
    let late = 0;
    let onCancel = 0;
    cancelledWalker.walkToPoint({ x: 500, y: 320 }, 500, () => {
      late += 1;
    }, { onCancel: () => {
      onCancel += 1;
    } });
    run(cancelledWalker, 0.3);
    cancelledWalker.cancel('user');
    const stoppedAt = { ...cancelledWalker.pos };
    run(cancelledWalker, 3);
    expect(late).toBe(0);
    expect(onCancel).toBe(1);
    expect(cancelledWalker.pos).toEqual(stoppedAt);
    // 已经在目标旁边：不迈步、不画步
    const near = new PlayerWalker({ x: 100, y: 320 }, { grid: nav, hooks: { onWalkStart: () => {
      throw new Error('不应开始走');
    } } });
    expect(near.walkToPoint({ x: 106, y: 322 }, 106, () => undefined)).toBe('already_in_range');
    expect(near.walking).toBe(false);
  });

  it('门禁：路径被拦下返回 blocked 且不移动；走到一半门禁关闭，复核后停在原地', () => {
    const nav = grid();
    let open = true;
    const deny: GateCheckResult = { allowed: false, code: 'NEED_CART' };
    const blocked: GateCheckResult[] = [];
    const gateCheck = (from: Vec2, path: readonly Vec2[]) => (open ? null : path.some((pt) => pt.x > 400 && from.x <= 400) || from.x > 400 ? deny : null);
    const walker = new PlayerWalker({ x: 100, y: 200 }, { grid: nav, gateCheck, hooks: { onBlocked: (res) => blocked.push(res) } });
    open = false;
    expect(walker.moveTo({ x: 600, y: 200 })).toBe('blocked');
    expect(walker.pos).toEqual({ x: 100, y: 200 });
    expect(blocked.map((b) => b.code)).toEqual(['NEED_CART']);
    open = true;
    expect(walker.moveTo({ x: 600, y: 200 })).toBe('walking');
    run(walker, 1);
    open = false;
    run(walker, 1);
    const held = { ...walker.pos };
    run(walker, 2);
    expect(walker.walking).toBe(false);
    expect(walker.pos.x).toBeLessThan(400);
    expect(walker.pos).toEqual(held);
    expect(blocked).toHaveLength(2);
  });

  it('姿态锁（坐 / 卧 / 洗澡 / 离场）期间不推进、也不接新目标；解锁后继续', () => {
    const nav = grid();
    const walker = new PlayerWalker({ x: 100, y: 200 }, { grid: nav });
    walker.setLocked(true);
    expect(walker.moveTo({ x: 300, y: 200 })).toBe('unreachable');
    walker.motion.path = [{ x: 300, y: 200 }];
    run(walker, 1);
    expect(walker.pos).toEqual({ x: 100, y: 200 });
    walker.setLocked(false);
    expect(walker.moveTo({ x: 300, y: 200 })).toBe('walking');
    run(walker, 4);
    expect(walker.pos.x).toBeCloseTo(300, 5);
  });
});

describe('41 号 P0：公共宠物跟随', () => {
  it('宠物跟随时真实寻路绕过围墙，全程不踏进障碍；主人停下后停在斜后方', () => {
    const nav = grid([{ x: 280, y: 0, width: 40, height: 200 }], 600, 300);
    const player = { x: 420, y: 120 };
    const pet = new PetFollower({ x: 80, y: 120 }, { grid: nav, distance: 42, speed: 150 });
    let allWalkable = true;
    for (let i = 0; i < 1200; i++) {
      pet.tick(16, player, 1);
      if (!isPixelWalkable(nav, pet.motion.x, pet.motion.y)) allWalkable = false;
    }
    expect(allWalkable).toBe(true);
    expect(Math.hypot(pet.motion.x - (player.x - 42), pet.motion.y - (player.y + 10))).toBeLessThan(14);
  });

  it('主人进了宠物完全到不了的地方：宠物原地等待，绝不直线穿墙', () => {
    const nav = grid([{ x: 300, y: 0, width: 20, height: 140 }, { x: 300, y: 180, width: 20, height: 220 }, { x: 300, y: 140, width: 200, height: 40 }, { x: 480, y: 140, width: 20, height: 40 }], 600, 400);
    const player = { x: 400, y: 120 };
    const pet = new PetFollower({ x: 100, y: 300 }, { grid: nav, distance: 42, speed: 150 });
    for (let i = 0; i < 600; i++) pet.tick(16, player, 1);
    expect(isPixelWalkable(nav, pet.motion.x, pet.motion.y)).toBe(true);
    expect(pet.motion.x).toBeLessThan(300);
  });

  it('被禁止宠物通行的门禁拦下时去门外等待位，主人回到可达范围后恢复跟随', () => {
    const nav = grid();
    let blocked = true;
    const pet = new PetFollower({ x: 100, y: 200 }, {
      grid: nav,
      distance: 42,
      gateCheck: (from) => (blocked && from.x < 300 ? { allowed: false, code: 'PET_WAIT_OUTSIDE', petWaitAnchor: { x: 260, y: 200 } } : null),
    });
    const waiting = pet.tick(16, { x: 420, y: 200 }, 1);
    expect(waiting || pet.waitingAnchor).toBeTruthy();
    for (let i = 0; i < 200; i++) pet.tick(16, { x: 420, y: 200 }, 1);
    expect(pet.waitingAnchor).toEqual({ x: 260, y: 200 });
    expect(Math.hypot(pet.motion.x - 260, pet.motion.y - 200)).toBeLessThan(14);
    blocked = false;
    for (let i = 0; i < 400; i++) pet.tick(16, { x: 420, y: 200 }, 1);
    expect(pet.waitingAnchor).toBeNull();
    expect(Math.hypot(pet.motion.x - (420 - 42), pet.motion.y - 210)).toBeLessThan(14);
  });
});

describe('57 号 §4.4：跟随宠物的复核与放弃', () => {
  const PET_MAP = 'doc41_pet';
  const PET_FOOT = createActorFootprint(8, 6, 'pet');
  const BOX: GeometryDef = {
    defId: 'doc41_box',
    assetId: 'doc41_box',
    origin: 'ground-anchor',
    colliders: [{ id: 'body', mode: 'solid', shape: { kind: 'rect', cx: 0, cy: 0, w: 1, h: 1 }, group: 'test', blocks: ['player', 'npc', 'pet'] }],
    placement: [{ kind: 'rect', cx: 0, cy: 0, w: 1, h: 1 }],
    anchors: [],
    depthOffset: 0,
  };
  const box = (registry: EntityGeometryRegistry, id: string, cx: number, cy: number, w: number, h: number): void => {
    registry.registerInstance({ instanceId: id, defId: BOX.defId, mapId: PET_MAP, transform: { x: cx, y: cy, rotation: 0, scaleX: w, scaleY: h } });
  };

  it('57 Lane B: 网格换了以后剩下的路不通：下一帧先按新网格重规划绕过去；同一张网格再 setGrid 不重规划、路径不换', () => {
    const nav = grid([], 600, 400);
    const pet = new PetFollower({ x: 100, y: 200 }, { grid: nav, distance: 42, speed: 150 });
    const player = { x: 420, y: 200 };
    for (let i = 0; i < 20; i++) pet.tick(16, player, 1);
    expect(pet.motion.path.length).toBeGreaterThan(0);
    expect(pet.replans).toBe(0);
    const before = pet.motion.path;
    pet.setGrid(nav);
    pet.tick(16, player, 1);
    expect(pet.replans).toBe(0);
    expect(pet.motion.path).toBe(before);
    // 新网格在剩下的路上立了堵墙、上面留着口
    pet.setGrid(grid([{ x: 300, y: 120, width: 40, height: 280 }], 600, 400));
    pet.tick(16, player, 1);
    expect(pet.replans, '复核出不通就重规划').toBe(1);
    let minY = 1000;
    let allWalkable = true;
    for (let i = 0; i < 800; i++) {
      pet.tick(16, player, 1);
      minY = Math.min(minY, pet.motion.y);
      if (!isPixelWalkable(pet['grid'], pet.motion.x, pet.motion.y)) allWalkable = false;
    }
    expect(Math.hypot(pet.motion.x - 378, pet.motion.y - 210)).toBeLessThan(14);
    expect(minY, '从上面的口绕过去').toBeLessThan(120);
    expect(allWalkable).toBe(true);
  });

  it('57 Lane B: 顶住只有实体、网格不知道的墙：满 100ms 重规划一次，再顶满 600ms 就放弃（路线清掉、不再顶着推）；主人挪了立刻重新规划', () => {
    const nav = grid([], 600, 400);
    const registry = new EntityGeometryRegistry();
    registry.registerDefinition(BOX);
    box(registry, 'glass', 200, 200, 12, 400);
    const player = { x: 420, y: 200 };
    const pet = new PetFollower({ x: 100, y: 200 }, { grid: nav, distance: 42, speed: 150 });
    pet.setCollisionContext({ registry, mapId: PET_MAP, footprint: PET_FOOT });
    let replannedAt = -1;
    let gaveUpAt = -1;
    for (let i = 0; i < 120; i++) {
      pet.tick(16, player, 1);
      if (replannedAt < 0 && pet.replans === 1) replannedAt = i;
      if (replannedAt >= 0 && gaveUpAt < 0 && pet.motion.path.length === 0) gaveUpAt = i;
    }
    expect(replannedAt).toBeGreaterThan(0);
    expect(gaveUpAt, '重规划后还挤不动，满放弃窗口路线清掉').toBeGreaterThan(replannedAt);
    expect(gaveUpAt - replannedAt).toBeLessThanOrEqual(Math.ceil((PET_STUCK_GIVEUP_MS - REPLAN_DEBOUNCE_MS) / 16) + 2);
    expect(pet.motion.x, '停在玻璃外面').toBeCloseTo(200 - 6 - PET_FOOT.radius, 1);
    const stuckAt = { x: pet.motion.x, y: pet.motion.y };
    for (let i = 0; i < 60; i++) pet.tick(16, player, 1);
    expect([pet.motion.x, pet.motion.y]).toEqual([stuckAt.x, stuckAt.y]);
    expect(pet.replans).toBe(1);
    pet.tick(16, { x: 900, y: 200 }, 1);
    expect(pet.motion.path.length, '主人挪了立刻重新规划').toBeGreaterThan(0);
  });
});
