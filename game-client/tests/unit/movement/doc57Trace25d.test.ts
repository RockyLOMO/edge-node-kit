/**
 * 57 号 §4 / §4.1（T03 / T11）：逐段时间预算、真实 trace、碰撞下的相位 / 体力、去抖重规划、有界碰撞体查询。
 *
 * 全部用真实实体几何（entityGeometry 的局部定义 + EntityGeometryRegistry 的实例变换）和 build2DNavGrid 的导航格：
 * - 16 / 33 / 100 / 250 毫秒的帧切分走直线、斜线、90° 拐弯：终点、步态相位（≤ 1e-3）、trace 里的拐点完全一致；
 * - 一帧跨两个拐点：终点落在路径折线上（不切角），trace 只列真的走到的路径点；
 * - 斜着走进长墙：沿墙滑移，残留穿透 ≤ 0.1；顶住实体：不算到达、相位和体力不扣；
 * - 撞上实体 100 毫秒去抖重规划，重规划后仍 200 毫秒挤不动就如实报去不了，不会永远顶着推；
 * - 同一帧里跑 → 走按实际分段；拐弯的纵段步行按 0.78 折算、小跑不折算；
 * - 碰撞体按这一步的扫掠范围有界查询：远处实体加到 2000 个，候选数、结果、耗时都不变。
 */
import { describe, expect, it, vi } from 'vitest';
import { advanceAlongPath, build2DNavGrid, pathLengthFrom, type NavGrid, type NavRect2D, type Vec2 } from '../../../src/core/home/roomNav';
import type { GeometryDef, ResolvedCollider } from '../../../src/core/scene/navigation/entityGeometry';
import { EntityGeometryRegistry } from '../../../src/core/scene/entityRegistry';
import { circleVsShape, COLLISION_EPS, createActorFootprint, type ActorFootprint } from '../../../src/core/scene/navigation/collision';
import { PERSPECTIVE_Y_SCALE, perspectiveGroundDistance, perspectiveSpeedScale } from '../../../src/core/scene/movement/biomechanics';
import { ACTOR_JOG_SPEED, ACTOR_WALK_SPEED } from '../../../src/core/scene/navigation/spatialAnchors';
import {
  JOG_PHASE_RATE,
  PetFollower,
  PlayerWalker,
  REPLAN_DEBOUNCE_MS,
  STALL_GIVE_UP_MS,
  WALK_PHASE_RATE,
  createActorMotion,
  stepActorMotion,
  type ActorMotion,
  type MotionCollisionContext,
  type MotionStepResult,
} from '../../../src/core/scene/movement/actorMovement';
import { MoveSession, RAMP_DOWN_MS, RUN_END_AT, STAMINA_DRAIN_PER_S } from '../../../src/core/scene/movement/movementIntent';

const MAP = 't57_lab';
const DT = 16;
/** 主角脚印：半径 8（rx 8 / ry 6） */
const FOOT = createActorFootprint(8, 6, 'player');
const PET_FOOT = createActorFootprint(6, 4, 'pet');
const PARTITIONS = [16, 33, 100, 250];

function lab(blocked: readonly NavRect2D[] = [], cols = 60, rows = 40): NavGrid {
  return build2DNavGrid({ originX: 0, originY: 0, cols, rows, cellSize: 20, defaultWalkable: true, blockedRects: blocked });
}

/** 1×1 的实心盒子：实例用 scale 表示宽高（局部几何不动，世界形状随实例变换——和真实家具定义走同一条解析链） */
const BOX_DEF: GeometryDef = {
  defId: 't57_box',
  assetId: 't57_box',
  origin: 'ground-anchor',
  colliders: [{ id: 'body', mode: 'solid', shape: { kind: 'rect', cx: 0, cy: 0, w: 1, h: 1 }, group: 'test', blocks: ['player', 'npc', 'pet'] }],
  placement: [{ kind: 'rect', cx: 0, cy: 0, w: 1, h: 1 }],
  anchors: [],
  depthOffset: 0,
};

function world(): { registry: EntityGeometryRegistry; ctx: MotionCollisionContext; colliders: () => readonly ResolvedCollider[] } {
  const registry = new EntityGeometryRegistry();
  registry.registerDefinition(BOX_DEF);
  return { registry, ctx: { registry, mapId: MAP, footprint: FOOT }, colliders: () => registry.queryMapColliders(MAP) };
}

function box(registry: EntityGeometryRegistry, instanceId: string, cx: number, cy: number, w: number, h: number): readonly ResolvedCollider[] {
  return registry.registerInstance({
    instanceId,
    defId: BOX_DEF.defId,
    mapId: MAP,
    transform: { x: cx, y: cy, rotation: 0, scaleX: w, scaleY: h },
  }).colliders;
}

/** 脚印圆和所有 solid 碰撞体的最大重叠深度（≤ 0.1 世界单位算无穿透） */
function penetration(pos: Vec2, footprint: ActorFootprint, colliders: readonly ResolvedCollider[]): number {
  let worst = 0;
  for (const c of colliders) {
    if (c.mode !== 'solid' || !(c.blocks.includes(footprint.layer) || c.blocks.includes('*'))) continue;
    const hit = circleVsShape(pos, footprint.radius, c.shape);
    if (hit.overlapping && hit.depth > worst) worst = hit.depth;
  }
  return worst;
}

/** 带假时钟的主角：每走一帧时钟先前进 ms（这一帧里读到的是帧首的时间，和真实场景一样） */
function hero(registry: EntityGeometryRegistry, nav: NavGrid, start: Vec2) {
  let now = 1000;
  const session = new MoveSession(() => now);
  const log = { arrive: 0, requestUnreachable: [] as Vec2[], hookUnreachable: [] as Vec2[], cancel: 0, walkStarts: 0, walkEnds: 0 };
  const walker = new PlayerWalker(start, {
    grid: nav,
    session,
    hooks: {
      onUnreachable: (pt) => void log.hookUnreachable.push({ ...pt }),
      onWalkStart: () => void (log.walkStarts += 1),
      onWalkEnd: () => void (log.walkEnds += 1),
    },
  });
  walker.setCollisionContext({ registry, mapId: MAP, footprint: FOOT });
  const go = (target: Vec2): void => {
    walker.moveTo(target, {
      onArrive: () => void (log.arrive += 1),
      onCancel: () => void (log.cancel += 1),
      onUnreachable: (pt) => void log.requestUnreachable.push({ ...pt }),
    });
  };
  const tick = (ms = DT): boolean => {
    now += ms;
    return walker.tick(ms);
  };
  const unreachable = (): number => log.requestUnreachable.length + log.hookUnreachable.length;
  return { walker, session, log, go, tick, now: () => now, unreachable };
}

/** 走一段屏幕位移 (dx, dy) 要多久：步行按 2.5D 透视折算，小跑不折算 */
function legMs(dx: number, dy: number, speed: number, jogging: boolean): number {
  return (Math.hypot(dx, dy) / (jogging ? speed : speed * perspectiveSpeedScale(dx, dy))) * 1000;
}

/** 按固定帧长推进（最多 steps 帧，默认走到到达），返回终点、步态相位、地面路程、实际移动时间和 trace 里出现过的路径点 */
function walkOff(
  path: readonly Vec2[],
  dt: number,
  nav: NavGrid,
  opts: { jogging?: boolean; start?: Vec2; collision?: MotionCollisionContext; steps?: number } = {},
) {
  const m = createActorMotion(opts.start ?? { x: 100, y: 100 });
  m.path = path.map((p) => ({ ...p }));
  m.jogging = opts.jogging === true;
  let res: MotionStepResult = { moved: 0, arrived: false };
  let ground = 0;
  let moveTimeMs = 0;
  let ticks = 0;
  const corners: Vec2[] = [];
  const limit = opts.steps ?? 200_000;
  while (!res.arrived && ticks < limit) {
    res = stepActorMotion(m, dt, { grid: nav, groundSpeed: m.jogging ? ACTOR_JOG_SPEED : ACTOR_WALK_SPEED, collision: opts.collision });
    ground += m.frameTravel!.ground;
    moveTimeMs += m.frameTravel!.moveTimeMs;
    for (const pt of m.trace ?? []) corners.push({ ...pt });
    ticks++;
  }
  return { m, res, ground, moveTimeMs, ticks, corners };
}

describe('57 T11: 逐段时间预算与 2.5D 透视', () => {
  it('57 T11: 16 / 33 / 100 / 250 毫秒的帧走直线、斜线、90° 拐弯：终点、步态相位（≤ 1e-3）和 trace 拐点完全一致', () => {
    const nav = lab();
    const start = { x: 100, y: 100 };
    const routes: Array<{ name: string; path: Vec2[]; corners: Vec2[]; legs: Vec2[] }> = [
      { name: '直线', path: [{ x: 401, y: 100 }], corners: [], legs: [{ x: 301, y: 0 }] },
      { name: '斜线', path: [{ x: 300, y: 220 }], corners: [], legs: [{ x: 200, y: 120 }] },
      { name: '90° 拐弯', path: [{ x: 220, y: 100 }, { x: 220, y: 260 }], corners: [{ x: 220, y: 100 }], legs: [{ x: 120, y: 0 }, { x: 0, y: 160 }] },
      {
        name: '两个拐点',
        path: [{ x: 140, y: 100 }, { x: 140, y: 150 }, { x: 250, y: 150 }],
        corners: [{ x: 140, y: 100 }, { x: 140, y: 150 }],
        legs: [{ x: 40, y: 0 }, { x: 0, y: 50 }, { x: 110, y: 0 }],
      },
    ];
    for (const jogging of [false, true]) {
      for (const route of routes) {
        const speed = jogging ? ACTOR_JOG_SPEED : ACTOR_WALK_SPEED;
        const runs = PARTITIONS.map((dt) => walkOff(route.path, dt, nav, { jogging, start }));
        const label = `${jogging ? '小跑' : '步行'}·${route.name}`;
        // 解析值：相位 = 各段实际用时 × 相位速率，地面路程 = 各段透视还原
        const expectMs = route.legs.reduce((sum, leg) => sum + legMs(leg.x, leg.y, speed, jogging), 0);
        const expectGround = route.legs.reduce(
          (sum, leg) => sum + (jogging ? Math.hypot(leg.x, leg.y) : perspectiveGroundDistance(leg.x, leg.y)),
          0,
        );
        const expectPhase = expectMs * (jogging ? JOG_PHASE_RATE : WALK_PHASE_RATE);
        const end = route.path[route.path.length - 1];
        // trace 记的是这一帧走到的路径点（49 号 §5.1 原语义）：拐点按走到的先后排列，到达那一帧还带终点本身
        const expectTrace = [...route.corners, end];
        for (let i = 0; i < PARTITIONS.length; i++) {
          const run = runs[i];
          const frame = `${label} ${PARTITIONS[i]}ms`;
          expect(run.res.arrived, `${frame} 到达`).toBe(true);
          expect(run.m.x, `${frame} 终点 x`).toBeCloseTo(end.x, 9);
          expect(run.m.y, `${frame} 终点 y`).toBeCloseTo(end.y, 9);
          expect(run.m.walkPhase, `${frame} 相位 = 解析值`).toBeCloseTo(expectPhase, 3);
          expect(run.m.walkPhase, `${frame} 相位 = 16ms 的相位`).toBeCloseTo(runs[0].m.walkPhase, 3);
          expect(run.ground, `${frame} 地面路程`).toBeCloseTo(expectGround, 6);
          expect(run.moveTimeMs, `${frame} 实际移动时间`).toBeCloseTo(expectMs, 5);
          expect(run.corners, `${frame} trace 路径点`).toEqual(expectTrace);
          expect(run.m.frameTravel!.blocked, `${frame} 没有实体：不曾被挡`).toBe(false);
          expect(run.m.frameTravel!.replanNeeded, `${frame}`).toBe(false);
        }
      }
    }
    // 接入 MoveSession 的主角走同一条 200 单位的直路（不触发小跑）：相位、终点和直接推进一致（observable 步速不变）
    const { registry } = world();
    const h = hero(registry, nav, start);
    h.go({ x: 300, y: 100 });
    let ticks = 0;
    while (h.walker.walking && ticks++ < 10_000) h.tick(33);
    expect(h.log.arrive).toBe(1);
    expect(h.walker.pos.x).toBeCloseTo(300, 9);
    expect(h.walker.pos.y).toBe(100);
    expect(h.walker.motion.walkPhase).toBeCloseTo(walkOff([{ x: 300, y: 100 }], 250, nav, { start }).m.walkPhase, 3);
    // 不接入会话的小跑主角（41 号的旧用法）同理：水平跑速 110%，纵向 100%，每段按真实耗时推进
    const jogWalker = new PlayerWalker({ x: 100, y: 100 }, { grid: nav });
    jogWalker.motion.jogging = true;
    jogWalker.motion.path = [{ x: 220, y: 100 }, { x: 220, y: 260 }];
    let jogTicks = 0;
    while (jogWalker.walking && jogTicks++ < 10_000) jogWalker.tick(100);
    expect(jogWalker.pos).toEqual({ x: 220, y: 260 });
    expect(jogWalker.motion.walkPhase).toBeCloseTo(
      (120 / 1.1 + 160) / ACTOR_JOG_SPEED * 1000 * JOG_PHASE_RATE,
      3,
    );
  });

  it('57 T11: 一帧跨两个拐点：终点落在路径折线上不切角，trace 只列真的走到的路径点（带不带实体碰撞都一样）', () => {
    const nav = lab();
    const { ctx, registry } = world();
    // 切角会撞上的实体：拐角斜前方 (160..184, 116..140)，离两条真实路段（x = 140、y = 160）都有 20 单位（脚印半径 8）
    box(registry, 'cut_corner', 172, 128, 24, 24);
    const path = [{ x: 140, y: 100 }, { x: 140, y: 160 }, { x: 220, y: 160 }];
    // 走到 (140,100) 要 666.67ms，再走到 (140,160) 要 1282.05ms
    const t1 = legMs(40, 0, ACTOR_WALK_SPEED, false);
    const t2 = t1 + legMs(0, 60, ACTOR_WALK_SPEED, false);
    for (const collision of [undefined, ctx]) {
      const tag = collision ? '带碰撞' : '无碰撞';
      // 1000ms 的帧：过了第一个拐点，停在第二段中间
      const early = walkOff(path, 1000, nav, { collision, steps: 1 });
      expect(early.ticks, tag).toBe(1);
      expect(early.res.arrived, tag).toBe(false);
      expect(early.m.x, `${tag} 1000ms 还在竖段上`).toBe(140);
      expect(early.m.y, `${tag} 1000ms`).toBeCloseTo(100 + ((1000 - t1) / 1000) * ACTOR_WALK_SPEED * PERSPECTIVE_Y_SCALE, 9);
      expect([...early.m.trace!], `${tag} 1000ms trace`).toEqual([{ x: 140, y: 100 }]);
      expect(early.m.path, `${tag} 1000ms 剩下第二个拐点和终点`).toEqual([{ x: 140, y: 160 }, { x: 220, y: 160 }]);
      // 2000ms 的帧：过了两个拐点，停在第三段开头
      const mid = walkOff(path, 2000, nav, { collision, steps: 1 });
      expect(mid.res.arrived, tag).toBe(false);
      expect(mid.m.y, `${tag} 2000ms 在横段上`).toBe(160);
      expect(mid.m.x, `${tag} 2000ms`).toBeCloseTo(140 + ((2000 - t2) / 1000) * ACTOR_WALK_SPEED, 9);
      expect([...mid.m.trace!], `${tag} 2000ms trace`).toEqual([{ x: 140, y: 100 }, { x: 140, y: 160 }]);
      expect(mid.m.path, `${tag} 2000ms`).toEqual([{ x: 220, y: 160 }]);
      expect(mid.m.frameTravel!.blocked, `${tag} 没碰到切角的实体`).toBe(false);
      // 走到 (200,160) 的那一帧：帧首尾连线正好穿过那个实体，真实路线不穿
      const cutDt = t2 + legMs(60, 0, ACTOR_WALK_SPEED, false);
      const cut = walkOff(path, cutDt, nav, { collision, steps: 1 });
      expect(cut.m.y, tag).toBe(160);
      expect(cut.m.x, `${tag} 终点在第三段上`).toBeCloseTo(200, 9);
      expect([...cut.m.trace!], tag).toEqual([{ x: 140, y: 100 }, { x: 140, y: 160 }]);
      expect(cut.m.frameTravel!.blocked, tag).toBe(false);
      const lineAt = (t: number): Vec2 => ({ x: 100 + 100 * t, y: 100 + 60 * t });
      expect(penetration(lineAt(0.7), FOOT, registry.queryMapColliders(MAP)), `${tag} 帧首尾的直线切角确实穿过实体`).toBeGreaterThan(1);
      expect(penetration(lineAt(0.7), FOOT, registry.queryMapColliders(MAP))).toBeLessThan(2 * FOOT.radius);
      for (const onPath of [{ x: 140, y: 128 }, { x: 172, y: 160 }]) {
        expect(penetration(onPath, FOOT, registry.queryMapColliders(MAP)), `${tag} 真实路线离实体足够远`).toBe(0);
      }
      // 3500ms 的帧：一帧走完，trace 是那两个拐点加终点本身（49 号 §5.1 的原语义），到达以后剩下的时间不算
      const done = walkOff(path, 3500, nav, { collision, steps: 1 });
      expect(done.res.arrived, tag).toBe(true);
      expect([done.m.x, done.m.y], tag).toEqual([220, 160]);
      expect(done.m.path, tag).toEqual([]);
      expect([...done.m.trace!], `${tag} 3500ms trace`).toEqual([{ x: 140, y: 100 }, { x: 140, y: 160 }, { x: 220, y: 160 }]);
      expect(done.m.frameTravel!.moveTimeMs, `${tag} 到达以后剩下的时间不算`).toBeCloseTo(t2 + legMs(80, 0, ACTOR_WALK_SPEED, false), 6);
    }
  });

  it('57 T11: 拐弯先横后竖：步行时竖段的屏幕速度是横段的 0.78 倍，小跑时两段一样快；地面路程和步频各向一致', () => {
    const nav = lab();
    for (const jogging of [false, true]) {
      const v = jogging ? ACTOR_JOG_SPEED : ACTOR_WALK_SPEED;
      const gait = jogging ? '小跑' : '步行';
      const m = createActorMotion({ x: 100, y: 100 });
      m.path = [{ x: 300, y: 100 }, { x: 300, y: 400 }];
      m.jogging = jogging;
      // 先走完横段（200 单位，多给 1 微秒避开浮点尾差），再用 100ms 量竖段
      const first = stepActorMotion(m, legMs(200, 0, v, jogging) + 0.001, { grid: nav, groundSpeed: v });
      expect(first.arrived, gait).toBe(false);
      expect(m.x, `${gait} 横段终点`).toBeCloseTo(300, 9);
      expect(m.y, `${gait} 横段终点`).toBeCloseTo(100, 9);
      expect([...m.trace!], `${gait} 横段走过的拐点`).toEqual([{ x: 300, y: 100 }]);
      const yBefore = m.y;
      const second = stepActorMotion(m, 100, { grid: nav, groundSpeed: v });
      const per100 = (v * 100) / 1000;
      expect(m.x, `${gait} 竖段不横移`).toBe(300);
      expect(second.moved / per100, `${gait} 竖段 100ms 的位移 ÷ 同时间的横段位移`).toBeCloseTo(jogging ? 1 : PERSPECTIVE_Y_SCALE, 9);
      // 地面路程按步态同一个函数还原：步行竖段 = 屏幕位移 ÷ 0.78；小跑按屏幕距离
      const dy = m.y - yBefore;
      expect(dy).toBeCloseTo(second.moved, 9);
      expect(m.frameTravel!.ground).toBeCloseTo(jogging ? dy : perspectiveGroundDistance(0, dy), 9);
      expect(m.frameTravel!.screen).toBeCloseTo(dy, 9);
      expect(m.frameTravel!.moveTimeMs, `${gait} 整 100ms 都在走`).toBe(100);
    }
    // 横着走 120 + 160 ÷ 0.78 和「横 120 + 竖 160」的地面路程一样长：走完的步态相位相同
    const flat = walkOff([{ x: 100 + 120 + 160 / PERSPECTIVE_Y_SCALE, y: 100 }], DT, nav);
    const bent = walkOff([{ x: 220, y: 100 }, { x: 220, y: 260 }], DT, nav);
    expect(flat.res.arrived && bent.res.arrived).toBe(true);
    expect(flat.ground).toBeCloseTo(bent.ground, 6);
    expect(bent.m.walkPhase).toBeCloseTo(flat.m.walkPhase, 3);
  });

  it('57 T11: 同一帧里剩余路径降到 RUN_END_AT：先按小跑跑到阈值，剩下的时间按走（带渐变）走完，不把帧末步态套到前一段', () => {
    const nav = lab();
    const { registry } = world();
    const h = hero(registry, nav, { x: 100, y: 200 });
    // 350 单位：前 5 帧水平跑 264，第 6 帧开始时还剩 86，其中 6 是跑、剩下 80 之后改走
    h.go({ x: 450, y: 200 });
    expect(h.walker.gait).toBe('run');
    for (let i = 0; i < 5; i++) h.tick(250);
    expect(h.walker.pos.x).toBeCloseTo(364, 6);
    expect(h.walker.gait).toBe('run');
    const staminaBefore = h.session.stamina(h.now());
    const walkedBefore = h.walker.motion.distanceWalked;
    h.tick(250);
    const runMs = (6 / (ACTOR_JOG_SPEED * 1.1)) * 1000;
    const walkMs = 250 - runMs;
    const walkSpeed = ACTOR_JOG_SPEED - ((ACTOR_JOG_SPEED - ACTOR_WALK_SPEED) * Math.min(walkMs, RAMP_DOWN_MS)) / RAMP_DOWN_MS;
    expect(h.walker.pos.x, '跑的 6 + 走的那一段').toBeCloseTo(100 + 264 + 6 + (walkSpeed * walkMs) / 1000, 6);
    expect(h.walker.pos.x, '不是整帧都在跑').toBeLessThan(364 + .25 * ACTOR_JOG_SPEED * 1.1);
    expect(450 - h.walker.pos.x, '减速阈值以后的剩余路').toBeCloseTo(RUN_END_AT - (walkSpeed * walkMs) / 1000, 6);
    expect(h.walker.gait).toBe('walk');
    expect(h.session.isRunning).toBe(false);
    const travel = h.walker.motion.frameTravel!;
    expect(travel.moveTimeMs, '整帧都在移动（两段合起来）').toBeCloseTo(250, 6);
    expect(travel.screen, '两段的屏幕路程合起来').toBeCloseTo(h.walker.pos.x - 364, 6);
    expect(h.walker.motion.distanceWalked - walkedBefore).toBeCloseTo(h.walker.pos.x - 364, 6);
    expect(staminaBefore - h.session.stamina(h.now()), '体力只扣真的跑的那段时间').toBeCloseTo((STAMINA_DRAIN_PER_S * runMs) / 1000, 6);
    // 之后每帧都是走，一直到终点；回调只一次
    let ticks = 0;
    while (h.walker.walking && ticks++ < 100) h.tick(250);
    expect(h.walker.pos.x).toBeCloseTo(450, 6);
    expect(h.log.arrive).toBe(1);
  });

  it('57 T11: 旧的 speed 调用（NPC 的旧签名）不变：一帧跨拐点的位置、朝向、trace 和整条路径一次推进的结果一致', () => {
    const nav = lab();
    const path = [{ x: 140, y: 100 }, { x: 140, y: 150 }, { x: 250, y: 150 }];
    const totalMs = (pathLengthFrom({ x: 100, y: 100 }, path) / 120) * 1000;
    for (const dt of [...PARTITIONS, 1700]) {
      const whole = advanceAlongPath({ x: 100, y: 100 }, 1, path, 120, dt, nav);
      const state: ActorMotion = {
        x: 100,
        y: 100,
        facing: 1 as const,
        facingDir: 'down' as const,
        path: path.map((p) => ({ ...p })),
        jogging: false,
        walkPhase: 0,
        distanceWalked: 0,
      };
      const res = stepActorMotion(state, dt, { grid: nav, speed: 120 });
      expect(state.x, `${dt}ms 终点 x`).toBeCloseTo(whole.pos.x, 9);
      expect(state.y, `${dt}ms 终点 y`).toBeCloseTo(whole.pos.y, 9);
      expect(state.facing, `${dt}ms 朝向`).toBe(whole.facing);
      expect(res.moved, `${dt}ms moved`).toBeCloseTo(whole.moved, 9);
      expect(res.arrived, `${dt}ms arrived`).toBe(whole.arrived);
      expect([...state.trace!], `${dt}ms trace`).toEqual(path.slice(0, path.length - whole.path.length));
      expect(state.walkPhase, `${dt}ms 相位 = 真正在走的时间 × 速率`).toBeCloseTo(Math.min(dt, totalMs) * WALK_PHASE_RATE, 6);
      expect(state.distanceWalked).toBeCloseTo(whole.moved, 9);
      // 地面路程 = 真实走过的折线（起点 → 走到的路径点 → 终点）逐段透视还原
      const polyline = [{ x: 100, y: 100 }, ...[...state.trace!], ...(whole.arrived ? [] : [{ x: state.x, y: state.y }])];
      let ground = 0;
      for (let i = 1; i < polyline.length; i++) {
        ground += perspectiveGroundDistance(polyline[i].x - polyline[i - 1].x, polyline[i].y - polyline[i - 1].y);
      }
      expect(state.frameTravel!.ground).toBeCloseTo(ground, 9);
    }
  });

  it('57 T11: 没有时间的帧 / 原地不动的帧：frameTravel 归零、trace 清空、不算到达（等门的 tick(0) 和到了以后也一样）', () => {
    const nav = lab();
    const m = createActorMotion({ x: 100, y: 100 });
    m.path = [{ x: 200, y: 100 }];
    stepActorMotion(m, 100, { grid: nav, groundSpeed: ACTOR_WALK_SPEED });
    expect(m.frameTravel!.moveTimeMs).toBe(100);
    expect(stepActorMotion(m, 0, {})).toEqual({ moved: 0, arrived: false });
    expect(m.frameTravel).toEqual({ screen: 0, ground: 0, moveTimeMs: 0, blocked: false, replanNeeded: false });
    const { registry } = world();
    const h = hero(registry, nav, { x: 100, y: 100 });
    h.go({ x: 130, y: 100 });
    h.tick();
    expect(h.walker.motion.frameTravel!.moveTimeMs).toBe(DT);
    expect(h.walker.tick(0)).toBe(false);
    expect(h.walker.motion.frameTravel!.moveTimeMs).toBe(0);
    let ticks = 0;
    while (h.walker.walking && ticks++ < 1000) h.tick();
    h.tick();
    expect(h.walker.walking).toBe(false);
    expect(h.walker.motion.frameTravel!.moveTimeMs).toBe(0);
  });
});

describe('57 T11: 碰撞停止、滑移与重规划', () => {
  it('57 T11: 斜着走进长墙：沿墙切向滑移，全程残留穿透 ≤ 0.1，最后合法停在墙边', () => {
    const nav = lab();
    // 长墙：x 100..500、y 140..180；目标在墙里 (420, 160)，主角从 (100,100) 斜着走过去
    const { ctx, registry, colliders } = world();
    box(registry, 'long_wall', 300, 160, 400, 40);
    const h = hero(registry, nav, { x: 100, y: 100 });
    h.go({ x: 420, y: 160 });
    let maxX = 100;
    let worst = 0;
    let ticks = 0;
    while (h.walker.walking && ticks++ < 3000) {
      h.tick();
      maxX = Math.max(maxX, h.walker.pos.x);
      worst = Math.max(worst, penetration(h.walker.pos, FOOT, colliders()));
    }
    expect(worst, '最大穿透深度').toBeLessThanOrEqual(COLLISION_EPS);
    // 10.6° 的浅角度撞上墙顶（y = 140 - 8）以后一路贴着滑到目标正上方才挤不动
    expect(h.walker.pos.y).toBeCloseTo(132, 1);
    expect(maxX, '沿墙滑出去的距离').toBeGreaterThan(380);
    expect(h.walker.pos.x).toBeLessThan(420 + COLLISION_EPS);
    expect(penetration(h.walker.pos, FOOT, colliders())).toBeLessThanOrEqual(COLLISION_EPS);
    expect(h.walker.walking, '不会一直顶着推').toBe(false);
    expect(h.log.arrive, '目标在墙里：不算到达').toBe(0);
    expect(h.unreachable(), '如实报去不了').toBeGreaterThan(0);

    // 一个长帧：计划里这一帧本该走到墙里的路径点 (200, 150)——被挡下滑开以后从新位置重新瞄准有次数上限，
    // 一帧内必然返回；没走到的路径点留着，不进 trace，终点合法
    const long = createActorMotion({ x: 100, y: 100 });
    long.path = [{ x: 200, y: 150 }];
    const res = stepActorMotion(long, 2500, { grid: nav, groundSpeed: ACTOR_WALK_SPEED, collision: ctx });
    expect(res.arrived).toBe(false);
    expect(res.blocked).toBe(true);
    expect(res.moved, '确实贴着墙滑了很远').toBeGreaterThan(80);
    expect(res.moved, '滑移按剩余时间预算走，不超过整帧的屏幕预算').toBeLessThanOrEqual((ACTOR_WALK_SPEED * 2.5) / PERSPECTIVE_Y_SCALE + 1e-6);
    expect(long.frameTravel!.moveTimeMs).toBeLessThanOrEqual(2500 + 1e-6);
    expect(long.y).toBeLessThanOrEqual(140 - FOOT.radius + COLLISION_EPS);
    expect(penetration(long, FOOT, colliders())).toBeLessThanOrEqual(COLLISION_EPS);
    expect(long.path, '没走到的路径点留着').toEqual([{ x: 200, y: 150 }]);
    expect([...long.trace!]).toEqual([]);
  });

  it('57 T11: 顶着实体的那一帧：不算到达、相位不推进、moveTimeMs < dt；主角的体力只扣真跑出来的时间', () => {
    const nav = lab();
    const { ctx, registry } = world();
    // 竖墙：x 270..330、y 50..350，终点 (300, 200) 在墙里
    box(registry, 'wall', 300, 200, 60, 300);
    const face = 270 - FOOT.radius;
    /** 被扫掠推出来以后的实际停点：离墙面足迹半径再加 0.01 的推出余量 */
    const rest = face - 0.01;
    const stalled = createActorMotion({ x: rest, y: 200 });
    stalled.path = [{ x: 300, y: 200 }];
    const res = stepActorMotion(stalled, 100, { grid: nav, groundSpeed: ACTOR_WALK_SPEED, collision: ctx });
    expect(res.arrived, '计划终点在碰撞体里：不能算到达').toBe(false);
    expect(res.blocked).toBe(true);
    expect(res.replanNeeded).toBe(true);
    expect(res.moved).toBeLessThan(0.05);
    expect(stalled.frameTravel!.moveTimeMs).toBeLessThan(1);
    expect(stalled.frameTravel!.moveTimeMs).toBeLessThan(100);
    expect(stalled.walkPhase, '挤不动的时间不推进相位').toBe(0);
    expect(stalled.distanceWalked).toBe(0);
    expect([...stalled.trace!], '没走到的路径点不进 trace').toEqual([]);
    expect(stalled.x).toBeLessThanOrEqual(face + COLLISION_EPS);
    expect(penetration({ x: stalled.x, y: stalled.y }, FOOT, registry.queryMapColliders(MAP))).toBeLessThanOrEqual(COLLISION_EPS);

    // 终点在停点的合法接触半径（足迹半径 + 8 = 16）以内：贴着停下算正常到达；再远一点都不行
    const atDoor = createActorMotion({ x: rest, y: 200 });
    atDoor.path = [{ x: 276, y: 200 }];
    expect(stepActorMotion(atDoor, 100, { grid: nav, groundSpeed: ACTOR_WALK_SPEED, collision: ctx }).arrived, '贴着障碍停在终点接触半径内').toBe(true);
    const tooFar = createActorMotion({ x: rest, y: 200 });
    tooFar.path = [{ x: 280, y: 200 }];
    const farRes = stepActorMotion(tooFar, 100, { grid: nav, groundSpeed: ACTOR_WALK_SPEED, collision: ctx });
    expect(farRes.arrived, '停点离终点 18 > 16：不算到达').toBe(false);
    expect(farRes.replanNeeded).toBe(true);

    // 接入 MoveSession 的主角跑着撞墙：接触那一帧只扣真跑的时间，之后挤不动的帧一点不扣，最后如实报去不了
    const h = hero(registry, nav, { x: 100, y: 200 });
    h.go({ x: 700, y: 200 });
    expect(h.walker.gait).toBe('run');
    let stalledFrames = 0;
    let contactFrame: { dropped: number; moveTimeMs: number } | null = null;
    let worst = 0;
    for (let i = 0; i < 80 && h.walker.walking; i++) {
      const before = h.session.stamina(h.now());
      h.tick(50);
      const travel = h.walker.motion.frameTravel!;
      worst = Math.max(worst, penetration(h.walker.pos, FOOT, registry.queryMapColliders(MAP)));
      const dropped = before - h.session.stamina(h.now());
      if (!travel.blocked) {
        expect(dropped, '没撞墙的帧：跑满 50ms 扣 0.5').toBeCloseTo((STAMINA_DRAIN_PER_S * 50) / 1000, 6);
      } else if (contactFrame === null) {
        contactFrame = { dropped, moveTimeMs: travel.moveTimeMs };
        expect(travel.moveTimeMs).toBeLessThan(50);
      } else {
        stalledFrames++;
        expect(travel.moveTimeMs, `挤不动的第 ${stalledFrames} 帧`).toBeLessThan(1);
        expect(dropped, `挤不动的第 ${stalledFrames} 帧：不扣体力`).toBeCloseTo(0, 6);
      }
    }
    expect(contactFrame, '确实撞上了墙').not.toBeNull();
    expect(contactFrame!.dropped).toBeLessThan((STAMINA_DRAIN_PER_S * 50) / 1000);
    expect(contactFrame!.dropped).toBeCloseTo((STAMINA_DRAIN_PER_S * contactFrame!.moveTimeMs) / 1000, 6);
    expect(stalledFrames, '去抖 + 放弃之前挤了几帧').toBeGreaterThanOrEqual(2);
    expect(worst).toBeLessThanOrEqual(COLLISION_EPS);
    expect(h.walker.walking).toBe(false);
    expect(h.walker.pos.x).toBeCloseTo(face, 1);
    expect(h.log.arrive, '没有假到达').toBe(0);
    expect(h.unreachable(), '如实报去不了').toBeGreaterThan(0);
  });

  it('57 T11: 路上被摆了家具：setGrid 复核出剩余路线不通，下一帧按新网格重规划绕过去，回调不变、只到达一次', () => {
    const nav = lab();
    const { registry, colliders } = world();
    const h = hero(registry, nav, { x: 100, y: 300 });
    h.go({ x: 900, y: 300 });
    // 分派本身会先 cancel 一次（场景收起旧的目的地圈，原有行为）：这里只数这一程结束时的那一次
    const endsAtStart = h.log.walkEnds;
    let ticks = 0;
    while (h.walker.pos.x < 240 && ticks++ < 2000) h.tick();
    expect(h.walker.replans).toBe(0);
    // 同一张网格再 setGrid 一次：路线还通，不重规划、路径数组不换
    const pathBefore = h.walker.motion.path;
    h.walker.setGrid(nav);
    h.tick();
    expect(h.walker.replans).toBe(0);
    expect(h.walker.motion.path).toBe(pathBefore);

    // 家具摆到了剩下的路上：实体碰撞体 + 导航格障碍（按主角足迹外扩）
    box(registry, 'moved_sofa', 600, 300, 80, 80);
    h.walker.setGrid(lab([{ x: 540, y: 240, width: 120, height: 120 }]));
    let worst = 0;
    let minY = 300;
    let maxY = 300;
    ticks = 0;
    while (h.walker.walking && ticks++ < 4000) {
      h.tick();
      worst = Math.max(worst, penetration(h.walker.pos, FOOT, colliders()));
      minY = Math.min(minY, h.walker.pos.y);
      maxY = Math.max(maxY, h.walker.pos.y);
    }
    expect(h.walker.walking).toBe(false);
    expect(h.walker.replans, '重规划了一次').toBe(1);
    expect(h.walker.pos.x).toBeCloseTo(900, 5);
    expect(h.walker.pos.y).toBeCloseTo(300, 5);
    expect(minY < 260 || maxY > 340, '路线确实从家具（y 260..340）旁边绕了过去').toBe(true);
    expect(worst, '绕行全程不穿家具').toBeLessThanOrEqual(COLLISION_EPS);
    expect(h.log.arrive).toBe(1);
    expect(h.unreachable()).toBe(0);
    expect(h.log.cancel, '重规划不是取消').toBe(0);
    expect(h.log.walkStarts, '不重新分派：目的地圈不重画').toBe(1);
    expect(h.log.walkEnds - endsAtStart, '到达时只收起一次目的地圈').toBe(1);
    expect(ticks, '有限步内走完').toBeLessThan(4000);
  });

  it('57 T11: 目的地被围死（只有实体碰撞体、导航格不知道）：100ms 去抖重规划，再挤不动 200ms 就停，如实报一次去不了', () => {
    const nav = lab();
    const { registry, colliders } = world();
    // 四面实体墙把 (600, 300) 围成 120×120 的封闭区，导航格里全是可走格
    box(registry, 'seal_w', 540, 300, 16, 136);
    box(registry, 'seal_e', 660, 300, 16, 136);
    box(registry, 'seal_n', 600, 232, 144, 16);
    box(registry, 'seal_s', 600, 368, 144, 16);
    const face = 532 - FOOT.radius;
    const h = hero(registry, nav, { x: 100, y: 300 });
    h.go({ x: 600, y: 300 });
    expect(h.walker.gait, '500 单位：先跑过去').toBe('run');
    const endsAtStart = h.log.walkEnds;
    let worst = 0;
    let firstStall = -1;
    let ticks = 0;
    const framesIn = Math.ceil((((face - 100) / ACTOR_WALK_SPEED) * 1000) / DT) + 2;
    while (h.walker.walking && ticks < framesIn + 200) {
      h.tick();
      ticks++;
      worst = Math.max(worst, penetration(h.walker.pos, FOOT, colliders()));
      if (firstStall < 0 && h.walker.motion.frameTravel!.replanNeeded) firstStall = ticks;
    }
    expect(firstStall, '走到西墙面上挤不动了').toBeGreaterThan(0);
    expect(h.walker.walking, '不会永远顶着推').toBe(false);
    // 去抖 100ms + 重规划后 200ms：按 16ms 的帧向上取整，再多给一帧余量
    const stallFrames = ticks - firstStall + 1;
    const expected = Math.ceil(REPLAN_DEBOUNCE_MS / DT) + Math.ceil(STALL_GIVE_UP_MS / DT);
    expect(stallFrames).toBeGreaterThanOrEqual(expected - 1);
    expect(stallFrames).toBeLessThanOrEqual(expected + 1);
    expect(h.walker.replans).toBe(1);
    expect(h.walker.pos.x).toBeCloseTo(face, 1);
    expect(h.walker.pos.y).toBeCloseTo(300, 6);
    expect(worst).toBeLessThanOrEqual(COLLISION_EPS);
    expect(h.log.arrive, '没有假到达').toBe(0);
    expect(h.log.requestUnreachable.length, '请求的 onUnreachable 只一次').toBe(1);
    expect(h.log.hookUnreachable.length, '场景的 onUnreachable 只一次').toBe(1);
    expect(h.log.requestUnreachable[0]).toEqual({ x: 600, y: 300 });
    expect(h.log.cancel, '挤不动不算取消').toBe(0);
    expect(h.log.walkEnds - endsAtStart, '结束时只收起一次目的地圈').toBe(1);
    // 已经停了：再给多少帧都不动、不再报
    const stopped = { ...h.walker.pos };
    for (let i = 0; i < 100; i++) h.tick();
    expect(h.walker.pos).toEqual(stopped);
    expect(h.unreachable()).toBe(2);
    expect(h.walker.replans).toBe(1);
  });

  it('57 T11: 目的地在导航格里被围死：setGrid 复核后重规划发现无路，下一帧就如实报去不了，不迈一步', () => {
    const { registry } = world();
    const h = hero(registry, lab(), { x: 100, y: 300 });
    h.go({ x: 600, y: 300 });
    const endsAtStart = h.log.walkEnds;
    h.tick();
    expect(h.walker.pos.x).toBeGreaterThan(100);
    h.walker.setGrid(lab([
      { x: 540, y: 240, width: 20, height: 120 },
      { x: 640, y: 240, width: 20, height: 120 },
      { x: 540, y: 240, width: 120, height: 20 },
      { x: 540, y: 340, width: 120, height: 20 },
    ]));
    const before = { ...h.walker.pos };
    h.tick();
    expect(h.walker.walking).toBe(false);
    expect(h.walker.pos.x, '没有沿着旧路线再走').toBe(before.x);
    expect(h.walker.replans).toBe(1);
    expect(h.log.arrive).toBe(0);
    expect(h.log.requestUnreachable.length).toBe(1);
    expect(h.log.hookUnreachable.length).toBe(1);
    expect(h.log.cancel).toBe(0);
    expect(h.log.walkEnds - endsAtStart).toBe(1);
  });
});

describe('57 T11: 碰撞体有界查询', () => {
  it('57 T11: 碰撞体按这一步的扫掠范围查询：远处实体从 1 个加到 2000 个，候选数、结果和耗时都不变；宠物跟随同样走有界查询', () => {
    const registry = new EntityGeometryRegistry();
    registry.registerDefinition(BOX_DEF);
    box(registry, 'wall', 300, 200, 60, 200);
    const nav = lab();
    /** 走 ticks 帧：记下每次碰撞体查询的候选数、是否都带扫掠范围，以及主角 / 宠物每帧的终点 */
    const probe = (ticks: number): { candidates: number[]; queries: number; bounded: boolean; pos: string[]; petPos: string[] } => {
      const query = vi.spyOn(registry, 'queryMapColliders');
      const h = hero(registry, nav, { x: 150, y: 200 });
      h.go({ x: 600, y: 200 });
      const pet = new PetFollower({ x: 120, y: 230 }, { grid: nav, distance: 30, speed: 120 });
      pet.setCollisionContext({ registry, mapId: MAP, footprint: PET_FOOT });
      const pos: string[] = [];
      const petPos: string[] = [];
      for (let i = 0; i < ticks; i++) {
        h.tick();
        pet.tick(DT, h.walker.pos, 1);
        pos.push(`${h.walker.pos.x.toPrecision(15)},${h.walker.pos.y.toPrecision(15)}`);
        petPos.push(`${pet.motion.x.toPrecision(15)},${pet.motion.y.toPrecision(15)}`);
      }
      const out = {
        candidates: query.mock.results.map((r) => (r.value as ResolvedCollider[]).length),
        queries: query.mock.calls.length,
        bounded: query.mock.calls.length > 0 && query.mock.calls.every((call) => call[1] !== undefined),
        pos,
        petPos,
      };
      query.mockRestore();
      return out;
    };
    /** 每步耗时（毫秒）：5 批 × 300 帧，取最快的一批（避开偶发的调度 / GC 抖动）；不挂 spy，量的是真实开销 */
    const perStepMs = (): number => {
      let best = Number.POSITIVE_INFINITY;
      for (let batch = 0; batch < 5; batch++) {
        const h = hero(registry, nav, { x: 150, y: 500 });
        h.go({ x: 1100, y: 700 });
        const t0 = performance.now();
        for (let i = 0; i < 300; i++) h.tick();
        best = Math.min(best, (performance.now() - t0) / 300);
      }
      return best;
    };

    // 近处只有一堵墙：主角朝它走 160 帧（撞上以后去抖、放弃），宠物跟在后面
    const few = probe(160);
    expect(few.queries, '主角每一帧都查了一次碰撞体').toBeGreaterThanOrEqual(100);
    expect(few.bounded, '每次查询都带这一步的扫掠范围').toBe(true);
    expect(Math.max(...few.candidates), '近处只有一堵墙：候选最多 1 个').toBe(1);
    expect(few.candidates.some((n) => n === 1), '贴近墙的那几步查到了它').toBe(true);
    const before = perStepMs();

    // 远处再摆 2000 个实体（离这一步的扫掠范围几千个单位）
    for (let i = 0; i < 2000; i++) {
      box(registry, `far_${i}`, 9000 + (i % 50) * 40, 9000 + Math.floor(i / 50) * 40, 24, 24);
    }
    expect(registry.queryMapColliders(MAP).length).toBe(2001);

    const many = probe(160);
    expect(many.queries).toBe(few.queries);
    expect(many.bounded).toBe(true);
    expect(many.candidates, '每一步的候选数和只有一堵墙时逐一相同').toEqual(few.candidates);
    expect(many.pos, '主角每帧终点不变').toEqual(few.pos);
    expect(many.petPos, '宠物每帧终点不变').toEqual(few.petPos);
    const after = perStepMs();
    expect(
      after,
      `远处 2000 个实体以后每步 ${after.toFixed(5)}ms，之前 ${before.toFixed(5)}ms（整图线性扫描会涨一个数量级以上）`,
    ).toBeLessThanOrEqual(before * 5 + 0.005);
  });
});

describe('57 Lane B：真实轨迹的停 / 滑点、重规划原因、无假到达', () => {
  it('57 Lane B: 斜着走进长墙：滑开的帧只记滑点、顶住挤不动的帧记停点，replanReason 是 entity、hitInstanceIds 点名实体；frameTravel 还是那五个字段', () => {
    const nav = lab();
    const { ctx, registry } = world();
    box(registry, 'long_wall', 300, 160, 400, 40);
    box(registry, 'far_away', 2000, 2000, 20, 20);
    const m = createActorMotion({ x: 100, y: 100 });
    m.path = [{ x: 420, y: 160 }];
    let slides = 0;
    let stops = 0;
    const reasons = new Set<string>();
    const hits = new Set<string>();
    let stallFrames = 0;
    for (let i = 0; i < 600; i++) {
      const res = stepActorMotion(m, DT, { grid: nav, groundSpeed: ACTOR_WALK_SPEED, collision: ctx });
      const info = m.traceInfo!;
      // trace 的原语义不变：只有真的走到的路径点（这条路线一个都没走到）
      expect([...m.trace!]).toEqual([]);
      expect(Object.keys(m.frameTravel!).sort(), 'frameTravel 还是那五个字段').toEqual(['blocked', 'ground', 'moveTimeMs', 'replanNeeded', 'screen']);
      slides += info.points.filter((p) => p.kind === 'slide').length;
      stops += info.points.filter((p) => p.kind === 'stop').length;
      if (info.replanReason) reasons.add(info.replanReason);
      for (const id of info.hitInstanceIds) hits.add(id);
      if (res.replanNeeded) {
        stallFrames++;
        // 停点就是这一帧的终点
        expect(info.points[info.points.length - 1]).toEqual({ x: m.x, y: m.y, kind: 'stop' });
      } else if (info.points.length) {
        expect(info.points.every((p) => p.kind === 'slide'), '在往前滑的帧没有停点').toBe(true);
      }
      if (stallFrames > 5) break;
    }
    expect(slides, '贴着墙滑过的帧记了滑点').toBeGreaterThan(0);
    expect(stops, '最后顶住不动的帧记了停点').toBeGreaterThan(0);
    expect([...reasons]).toEqual(['entity']);
    expect([...hits]).toEqual(['long_wall']);
    expect(m.traceInfo!.replanReason).toBe('entity');
    expect(m.traceInfo!.yieldTo).toBeNull();
  });

  it('57 Lane B: 无假到达：薄玻璃对面的目标不算到了（推进不报到达、主角报去不了不触发 onArrive）；目标自己压在实体里的照旧算到了', () => {
    const nav = lab();
    const { registry } = world();
    // 薄玻璃：x 0..200、y 118..122；停点离它一个半径：y = 118 − 8 − 0.01
    box(registry, 'thin_glass', 100, 120, 200, 4);
    const ctx: MotionCollisionContext = { registry, mapId: MAP, footprint: FOOT };
    const rest = 118 - FOOT.radius - 0.01;
    const behind = createActorMotion({ x: 100, y: rest });
    behind.path = [{ x: 100, y: 124 }];
    const res = stepActorMotion(behind, 100, { grid: nav, groundSpeed: ACTOR_WALK_SPEED, collision: ctx });
    expect(res.arrived, '玻璃对面的目标：不算到了').toBe(false);
    expect(res.replanNeeded).toBe(true);
    expect(behind.traceInfo!.points.some((p) => p.kind === 'stop')).toBe(true);
    const inside = createActorMotion({ x: 100, y: rest });
    inside.path = [{ x: 100, y: 120 }];
    expect(stepActorMotion(inside, 100, { grid: nav, groundSpeed: ACTOR_WALK_SPEED, collision: ctx }).arrived, '目标在玻璃里：它是目的地，贴着停下算到了').toBe(true);
    // 主角：dispatch 把容差抬到 ≥ 20 也不能替它「到达」——如实报去不了，一帧都不穿玻璃
    const h = hero(registry, nav, { x: 100, y: 40 });
    h.go({ x: 100, y: 124 });
    let worst = 0;
    let ticks = 0;
    while (h.walker.walking && ticks++ < 1000) {
      h.tick();
      worst = Math.max(worst, penetration(h.walker.pos, FOOT, registry.queryMapColliders(MAP)));
    }
    expect(h.walker.walking).toBe(false);
    expect(h.log.arrive, '没有假到达').toBe(0);
    expect(h.log.requestUnreachable.length, '如实报去不了：请求的回调只一次').toBe(1);
    expect(h.log.hookUnreachable.length, '场景的回调只一次').toBe(1);
    expect(h.walker.pos.y).toBeLessThan(118 - FOOT.radius + COLLISION_EPS);
    expect(worst).toBeLessThanOrEqual(COLLISION_EPS);
    expect(h.walker.lastReplanReason).toBe('entity');
  });
});
