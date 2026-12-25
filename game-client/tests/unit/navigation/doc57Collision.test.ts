/**
 * 57 号 T02（Lane A）：精确碰撞窄相、连续扫掠、切角 / 窄道 / 边界 / 切向接触、固定随机种子 ≥ 1000 组，
 * 以及角色软碰撞层（blockedMs / inNarrowPassage / 让路）、静态 / 动态索引分离和 §7 性能计数。
 * 全部纯逻辑，不起 DOM；随机数只走固定种子的 PRNG，不用 Math.random。
 */
import { describe, expect, it } from 'vitest';
import type { Vec2 } from '../../../src/core/home/roomNav';
import {
  actorContacts,
  ACTOR_PRIORITY,
  aabbOverlaps,
  circleFootprint,
  circleVsShape,
  canOccupy,
  collisionCounters,
  COLLISION_EPS,
  DOORWAY_DEADLOCK_MS,
  isNarrowPassage,
  isSegmentClear,
  overlaps,
  queryAabb,
  resetCollisionCounters,
  shouldYieldInNarrowPassage,
  stepActorSoftCollision,
  sweepMove,
  sweepQueryBounds,
  sweepSubStep,
  type ActorFootprint,
} from '../../../src/core/scene/navigation/collision';
import { resolveEntityGeometry, type GeometryDef, type ResolvedCollider, type ResolvedWorldShape } from '../../../src/core/scene/navigation/entityGeometry';
import { EntityGeometryRegistry } from '../../../src/core/scene/entityRegistry';
import { NPC_FOOTPRINT, PET_FOOTPRINT, PLAYER_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import { createBenchDef, spawnEntity } from '../../../src/core/scene/worldEntityDefs';

const PLAYER: ActorFootprint = PLAYER_FOOTPRINT;
const PET: ActorFootprint = PET_FOOTPRINT;
const R = PLAYER.radius;
const ALL: readonly string[] = ['player', 'npc', 'pet'];

// ── 碰撞体构造（直接给世界形状；椭圆 / 复合体走真实的 resolveEntityGeometry）──────────────────────

function aabbOfPoints(points: readonly Vec2[]): { minX: number; minY: number; maxX: number; maxY: number } {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return { minX, minY, maxX, maxY };
}

function ofShape(id: string, shape: ResolvedWorldShape, mode: ResolvedCollider['mode'] = 'solid', blocks: readonly string[] = ALL): ResolvedCollider {
  return { id: 'body', instanceId: id, defId: `def_${id}`, mode, group: 't', blocks, shape, aabb: shape.kind === 'circle' ? aabbOfPoints([{ x: shape.cx - shape.r, y: shape.cy - shape.r }, { x: shape.cx + shape.r, y: shape.cy + shape.r }]) : aabbOfPoints(shape.points) };
}

/** 轴对齐矩形（cx, cy 中心；w × h） */
function rect(id: string, cx: number, cy: number, w: number, h: number): ResolvedCollider {
  return ofShape(id, { kind: 'polygon', points: [{ x: cx - w / 2, y: cy - h / 2 }, { x: cx + w / 2, y: cy - h / 2 }, { x: cx + w / 2, y: cy + h / 2 }, { x: cx - w / 2, y: cy + h / 2 }] });
}

/** 左上角 (x, y)、宽 w、高 h 的矩形（和场景里的世界矩形一样给左上角） */
function box(id: string, x: number, y: number, w: number, h: number): ResolvedCollider {
  return rect(id, x + w / 2, y + h / 2, w, h);
}

/** 旋转过的矩形（绕中心顺时针 deg 度） */
function rectRot(id: string, cx: number, cy: number, w: number, h: number, deg: number): ResolvedCollider {
  const rad = (deg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const local = [{ x: -w / 2, y: -h / 2 }, { x: w / 2, y: -h / 2 }, { x: w / 2, y: h / 2 }, { x: -w / 2, y: h / 2 }];
  const points = local.map((p) => ({ x: p.x * cos - p.y * sin + cx, y: p.x * sin + p.y * cos + cy }));
  const area2 = points.reduce((s, p, i) => {
    const q = points[(i + 1) % points.length];
    return s + p.x * q.y - q.x * p.y;
  }, 0);
  return ofShape(id, { kind: 'polygon', points: area2 < 0 ? points.reverse() : points });
}

function circle(id: string, cx: number, cy: number, r: number): ResolvedCollider {
  return ofShape(id, { kind: 'circle', cx, cy, r });
}

/** 任意点集 → 凸包（CCW）：保证是凸多边形 */
function convexHull(points: readonly Vec2[]): Vec2[] {
  const pts = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  const cross = (o: Vec2, a: Vec2, b: Vec2): number => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower: Vec2[] = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: Vec2[] = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  upper.pop();
  lower.pop();
  return lower.concat(upper);
}

function convex(id: string, pts: readonly Vec2[]): ResolvedCollider {
  const hull = convexHull(pts);
  if (hull.length < 3) throw new Error('test shape is degenerate');
  return ofShape(id, { kind: 'polygon', points: hull });
}

/** 通过真实定义解析出来的碰撞体（椭圆的 20 边形近似、复合体的多个 part 都走 entityGeometry 的转换） */
function fromDef(id: string, def: GeometryDef, x = 0, y = 0, rotation = 0, scaleX = 1, scaleY = 1): ResolvedCollider[] {
  return [...resolveEntityGeometry(def, { instanceId: id, defId: def.defId, mapId: 't02', transform: { x, y, rotation, scaleX, scaleY } }).colliders];
}

function defOf(id: string, parts: ReadonlyArray<{ id: string; shape: GeometryDef['colliders'][number]['shape']; mode?: ResolvedCollider['mode'] }>): GeometryDef {
  return {
    defId: `def_${id}`,
    assetId: `art_${id}`,
    origin: 'ground-anchor',
    colliders: parts.map((p) => ({ id: p.id, mode: p.mode ?? 'solid', shape: p.shape, group: 't', blocks: ALL })),
    placement: [],
    anchors: [],
    depthOffset: 0,
  };
}

/** 这一点上压得最深的重叠（没有重叠 = 0） */
function penetration(pos: Vec2, fp: ActorFootprint, colliders: readonly ResolvedCollider[]): number {
  let worst = 0;
  for (const c of colliders) {
    if (c.mode !== 'solid') continue;
    const hit = circleVsShape(pos, fp.radius, c.shape);
    if (hit.overlapping) worst = Math.max(worst, hit.depth);
  }
  return worst;
}

const len = (d: Vec2): number => Math.hypot(d.x, d.y);
const near = (a: number, b: number, tol: number, msg = ''): void => expect(Math.abs(a - b), `${msg} ${a} vs ${b} (±${tol})`).toBeLessThanOrEqual(tol);
const expectVecNear = (a: Vec2, b: Vec2, tol: number): void => {
  near(a.x, b.x, tol, 'x');
  near(a.y, b.y, tol, 'y');
};

/** 固定种子的 PRNG（mulberry32） */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('57 号 T02：rect / circle / ellipse / convex / compound 的精确窄相', () => {
  // 每个形状都居中 (300, 300)、下沿在 y = 340：从下方往上顶的主角停在 340 + 11 外
  const ellipse = fromDef('ellipse', defOf('ellipse', [{ id: 'top', shape: { kind: 'ellipse', cx: 300, cy: 300, rx: 50, ry: 40 } }]))[0]!;
  const shapes: ReadonlyArray<[string, readonly ResolvedCollider[]]> = [
    ['rect', [rect('rect', 300, 300, 100, 80)]],
    ['circle', [circle('circle', 300, 300, 40)]],
    ['ellipse', [ellipse]],
    ['convex', [convex('convex', [{ x: 300, y: 340 }, { x: 340, y: 300 }, { x: 300, y: 260 }, { x: 260, y: 300 }, { x: 280, y: 320 }, { x: 320, y: 280 }])]],
    // 复合体：一块 100×20 的底座（下沿 340）+ 上面一根 20×60 的柱子，两个 part 同一个实例
    ['compound', fromDef('compound', defOf('compound', [
      { id: 'base', shape: { kind: 'rect', cx: 300, cy: 330, w: 100, h: 20 } },
      { id: 'column', shape: { kind: 'rect', cx: 300, cy: 290, w: 20, h: 60 } },
    ]))],
  ];

  it.each(shapes)('%s：从下方往上顶停在离下沿一个身位（± 0.1），撞的是它，停下来能站，整段不通、从旁边通', (_name, parts) => {
    const c = parts[0];
    const res = sweepMove({ x: 300, y: 420 }, { x: 0, y: -160 }, PLAYER, parts);
    expect(res.blocked).toBe(true);
    expect(res.hitInstanceIds).toEqual([c.instanceId]);
    near(res.pos.y, 340 + R, 0.2, '停在下沿外一个身位');
    expect(res.pos.y).toBeGreaterThanOrEqual(340 + R - COLLISION_EPS);
    near(res.pos.x, 300, 1e-6, '正对着顶不偏');
    expect(res.moved).toBeLessThan(160);
    expect(canOccupy(res.pos, PLAYER, parts)).toBe(true);
    expect(penetration(res.pos, PLAYER, parts)).toBeLessThanOrEqual(COLLISION_EPS);
    expect(isSegmentClear({ x: 300, y: 420 }, { x: 300, y: 180 }, PLAYER, parts)).toBe(false);
    expect(isSegmentClear({ x: 300 + 80, y: 420 }, { x: 300 + 80, y: 180 }, PLAYER, parts)).toBe(true);
    // 反方向（从上往下）同样停在 260 − 11
    const back = sweepMove({ x: 300, y: 180 }, { x: 0, y: 160 }, PLAYER, parts);
    expect(back.blocked).toBe(true);
    near(back.pos.y, 260 - R, 0.2);
    expect(canOccupy(back.pos, PLAYER, parts)).toBe(true);
  });

  it('compound：L 形两条腿 + 横梁，从右腿正下方顶撞右腿，从横梁右侧顶撞横梁；撞的是同一个实例', () => {
    const parts = fromDef('l_shape', defOf('l_shape', [
      { id: 'leg', shape: { kind: 'rect', cx: 270, cy: 300, w: 20, h: 80 } },
      { id: 'beam', shape: { kind: 'rect', cx: 300, cy: 270, w: 80, h: 20 } },
    ]));
    const underBeam = sweepMove({ x: 325, y: 360 }, { x: 0, y: -120 }, PLAYER, parts);
    expect(underBeam.blocked).toBe(true);
    near(underBeam.pos.y, 280 + R, 0.2, '横梁下沿 280');
    near(underBeam.pos.x, 325, 1e-6);
    const underLeg = sweepMove({ x: 270, y: 360 }, { x: 0, y: -120 }, PLAYER, parts);
    near(underLeg.pos.y, 340 + R, 0.2, '腿的下沿 340');
    expect(underLeg.hitInstanceIds).toEqual(['l_shape']);
    expect(underBeam.hitInstanceIds).toEqual(['l_shape']);
  });

  it('overlaps：矩形对矩形 / 圆对多边形 / 多边形对多边形（SAT）——重叠算、分开不算、相切不算', () => {
    const a = rect('a', 100, 100, 40, 40).shape;
    const b = rect('b', 125, 100, 40, 40).shape; // 重叠 15
    const far = rect('far', 200, 100, 40, 40).shape;
    const touching = rect('touch', 140, 100, 40, 40).shape; // 正好共边 x = 120
    expect(overlaps(a, b)).toBe(true);
    expect(overlaps(a, far)).toBe(false);
    expect(overlaps(a, touching)).toBe(false);
    expect(overlaps(touching, a)).toBe(false);
    const disk = { kind: 'circle', cx: 125, cy: 125, r: 10 } as ResolvedWorldShape;
    const diskFar = { kind: 'circle', cx: 200, cy: 200, r: 10 } as ResolvedWorldShape;
    const diskTouch = { kind: 'circle', cx: 130, cy: 100, r: 10 } as ResolvedWorldShape; // 圆心在边上
    expect(overlaps(disk, a)).toBe(true);
    expect(overlaps(a, disk)).toBe(true);
    expect(overlaps(diskFar, a)).toBe(false);
    expect(overlaps(diskTouch, a)).toBe(false);
    expect(overlaps({ kind: 'circle', cx: 0, cy: 0, r: 5 }, { kind: 'circle', cx: 9, cy: 0, r: 5 })).toBe(true);
    expect(overlaps({ kind: 'circle', cx: 0, cy: 0, r: 5 }, { kind: 'circle', cx: 10, cy: 0, r: 5 })).toBe(false);
    const turned = rectRot('turned', 100, 100, 40, 20, 45).shape;
    expect(overlaps(a, turned)).toBe(true);
    expect(overlaps(rectRot('t2', 200, 100, 40, 20, 45).shape, a)).toBe(false);
  });

  it('isSegmentClear：穿过不通、重叠超过 0.1 不通、正好相切和 0.1 以内的擦边算通、trigger / 别的层 / 放行名单不挡、零长度只看那一点', () => {
    const wall = rect('wall', 0, 0, 20, 200);
    expect(isSegmentClear({ x: -60, y: 0 }, { x: 60, y: 0 }, PLAYER, [wall])).toBe(false);
    expect(isSegmentClear({ x: -60, y: 0 }, { x: 60, y: 0 }, PLAYER, [wall], new Set(['wall']))).toBe(true);
    // 墙的半高 100：圆心沿 y = 111 走正好相切（距离 11 = 身位）→ 通；重叠 0.1 在容差内 → 通；重叠 0.2 → 不通
    expect(isSegmentClear({ x: -60, y: 100 + R }, { x: 60, y: 100 + R }, PLAYER, [wall])).toBe(true);
    expect(isSegmentClear({ x: -60, y: 100 + R - COLLISION_EPS }, { x: 60, y: 100 + R - COLLISION_EPS }, PLAYER, [wall])).toBe(true);
    expect(isSegmentClear({ x: -60, y: 100 + R - 0.2 }, { x: 60, y: 100 + R - 0.2 }, PLAYER, [wall])).toBe(false);
    expect(isSegmentClear({ x: -60, y: 0 }, { x: 60, y: 0 }, PLAYER, [ofShape('zone', wall.shape, 'trigger')])).toBe(true);
    expect(isSegmentClear({ x: -60, y: 0 }, { x: 60, y: 0 }, PLAYER, [ofShape('gate', wall.shape, 'solid', ['pet'])])).toBe(true);
    expect(isSegmentClear({ x: -60, y: 0 }, { x: 60, y: 0 }, PET, [ofShape('gate', wall.shape, 'solid', ['pet'])])).toBe(false);
    expect(isSegmentClear({ x: 5, y: 0 }, { x: 5, y: 0 }, PLAYER, [wall])).toBe(false);
    expect(isSegmentClear({ x: 60, y: 0 }, { x: 60, y: 0 }, PLAYER, [wall])).toBe(true);
    // 斜着从墙角外擦过去：离角 (10, 100) 约 4 → 不通；离 40 多 → 通
    expect(isSegmentClear({ x: -40, y: 150 }, { x: 50, y: 70 }, PLAYER, [wall])).toBe(false);
    expect(isSegmentClear({ x: -40, y: 150 }, { x: 80, y: 135 }, PLAYER, [wall])).toBe(true);
  });

  it('queryAabb：平铺数组按 AABB 取候选，再按条件筛；计入 broadPhaseQueries / candidates', () => {
    resetCollisionCounters();
    const list = [rect('a', 0, 0, 10, 10), rect('b', 50, 0, 10, 10), ofShape('c', circle('c', 0, 0, 4).shape, 'trigger'), circle('d', 90, 0, 3)];
    const q = { minX: -10, minY: -10, maxX: 60, maxY: 10 };
    expect(queryAabb(list, q).map((c) => c.instanceId)).toEqual(['a', 'b', 'c']);
    expect(queryAabb(list, q, (c) => c.mode === 'solid').map((c) => c.instanceId)).toEqual(['a', 'b']);
    expect(queryAabb(list, q, (c) => c.instanceId === 'd')).toEqual([]);
    expect(collisionCounters.broadPhaseQueries).toBe(3);
    expect(collisionCounters.candidates).toBe(3 + 2 + 0);
  });
});

describe('57 号 T02：切角、窄道、边界、接触时的切向移动', () => {
  it('切角：沿对角线冲向矩形的角停在离角点一个身位；贴着凸角小步绕过去每一步都离角点 ≥ 身位；两个角之间 17 的缝挤不过去（留在起点这一侧），缝够宽就过得去', () => {
    const block = box('block', 0, 0, 100, 100);
    // 从 (-60, 160) 沿 (1, -1) 走：正好撞在角 (0, 100) 上
    const headOnCorner = { x: 0, y: 100 };
    const headOn = sweepMove({ x: -60, y: 160 }, { x: 220, y: -220 }, PLAYER, [block]);
    expect(headOn.blocked).toBe(true);
    expect(headOn.hitInstanceIds).toEqual(['block']);
    near(Math.hypot(headOn.pos.x - headOnCorner.x, headOn.pos.y - headOnCorner.y), R, 0.2, '停在离角点一个身位');
    expect(Math.hypot(headOn.pos.x - headOnCorner.x, headOn.pos.y - headOnCorner.y)).toBeGreaterThanOrEqual(R - COLLISION_EPS);
    expect(headOn.moved).toBeLessThan(Math.hypot(220, 220));
    expect(canOccupy(headOn.pos, PLAYER, [block])).toBe(true);
    // 小步小步地走（像逐帧移动）：从左下方贴着角 (100, 0) 外 6 个单位擦过去，每一步离角点都 ≥ 身位、都能站
    const corner = { x: 100, y: 0 };
    let cur = { x: -40, y: -20 };
    let touched = false;
    for (let i = 0; i < 120 && cur.x < 190; i++) {
      const step = sweepMove(cur, { x: 4, y: 0.4 }, PLAYER, [block]);
      expect(Math.hypot(step.pos.x - corner.x, step.pos.y - corner.y), `第 ${i} 步 (${step.pos.x.toFixed(1)}, ${step.pos.y.toFixed(1)})`).toBeGreaterThanOrEqual(R - COLLISION_EPS);
      expect(canOccupy(step.pos, PLAYER, [block])).toBe(true);
      touched = touched || step.blocked;
      cur = step.pos;
    }
    expect(cur.x).toBeGreaterThanOrEqual(190);
    expect(touched, '擦到了角').toBe(true);
    // 两个方块角对角留一条缝：角 (100,100) 到角 (112,112) 17 < 22 → 挤不过
    const a = box('a', 0, 0, 100, 100);
    const tight = box('b', 112, 112, 100, 100);
    const squeezed = sweepMove({ x: 56, y: 156 }, { x: 100, y: -100 }, PLAYER, [a, tight]);
    expect(squeezed.blocked).toBe(true);
    expect(squeezed.pos.x + squeezed.pos.y, '留在缝的起点这一侧').toBeGreaterThan(212);
    for (const v of [{ x: 100, y: 100 }, { x: 112, y: 112 }]) {
      expect(Math.hypot(squeezed.pos.x - v.x, squeezed.pos.y - v.y)).toBeGreaterThanOrEqual(R - COLLISION_EPS);
    }
    expect(canOccupy(squeezed.pos, PLAYER, [a, tight])).toBe(true);
    // 缝宽 30√2 ≈ 42 > 22 → 过得去
    const wide = box('b2', 130, 130, 100, 100);
    const through = sweepMove({ x: 65, y: 165 }, { x: 100, y: -100 }, PLAYER, [a, wide]);
    expect(through.blocked).toBe(false);
    expectVecNear(through.pos, { x: 165, y: 65 }, 1e-6);
    // 小伙伴（16）过 17 的缝刚刚好
    const petThrough = sweepMove({ x: 56, y: 156 }, { x: 100, y: -100 }, PET, [a, tight]);
    expect(petThrough.blocked).toBe(false);
  });

  it('窄道：20 宽的走道人形（22）进不去——停在墙头下面；小伙伴（16）和小一号的人形过得了；24 宽的人形过得去', () => {
    const walls = (gap: number, id: string): ResolvedCollider[] => [box(`${id}_l`, 80, -300, 20, 600), box(`${id}_r`, 80 + 20 + gap, -300, 20, 600)];
    const narrow = walls(20, 'n20');
    const from = { x: 110, y: 420 };
    const to = { x: 110, y: -420 };
    const res = sweepMove(from, { x: 0, y: -840 }, PLAYER, narrow);
    expect(res.blocked).toBe(true);
    expect(res.pos.y, '没进走道，停在墙头 (y = 300) 下面').toBeGreaterThanOrEqual(300);
    expect(res.pos.y).toBeLessThan(300 + R);
    expect(canOccupy(res.pos, PLAYER, narrow)).toBe(true);
    expect(isSegmentClear(from, to, PLAYER, narrow)).toBe(false);
    const pet = sweepMove(from, { x: 0, y: -840 }, PET, narrow);
    expect(pet.blocked).toBe(false);
    expectVecNear(pet.pos, to, 1e-6);
    const small = sweepMove(from, { x: 0, y: -840 }, circleFootprint(9, 'player'), narrow);
    expect(small.blocked).toBe(false);
    const wide = sweepMove({ x: 112, y: 0 }, { x: 0, y: -840 }, PLAYER, walls(24, 'n24'));
    expect(wide.blocked).toBe(false);
    expectVecNear(wide.pos, { x: 112, y: -840 }, 1e-6);
  });

  it('边界：零位移不动也不算撞；正好贴着（距离 = 身位）沿墙走算通；从贴着往墙里走被挡并推回身位 + 0.01；远处实体不参与；trigger / 别的层 / 放行的不挡；0 身位贴面停', () => {
    const wall = box('wall', -200, -200, 400, 200); // y -200..0
    const zero = sweepMove({ x: 0, y: 50 }, { x: 0, y: 0 }, PLAYER, [wall]);
    expect(zero).toEqual({ pos: { x: 0, y: 50 }, moved: 0, blocked: false, hitInstanceIds: [], normal: null });
    // 贴着墙的下沿（y = 0 + 11）左右走
    const along = sweepMove({ x: -50, y: R }, { x: 120, y: 0 }, PLAYER, [wall]);
    expect(along.blocked).toBe(false);
    expectVecNear(along.pos, { x: 70, y: R }, 1e-6);
    // 从贴着往墙里走：挡下、推回到 0 + 11 + 0.01
    const into = sweepMove({ x: -50, y: R }, { x: 0, y: -30 }, PLAYER, [wall]);
    expect(into.blocked).toBe(true);
    expect(into.pos.y).toBeGreaterThanOrEqual(R - COLLISION_EPS);
    expect(into.pos.y).toBeLessThan(R + 0.2);
    expect(into.hitInstanceIds).toEqual(['wall']);
    // 远处实体：扫掠范围外的不挡
    const farRes = sweepMove({ x: -50, y: R }, { x: 120, y: 0 }, PLAYER, [box('far', 5000, 5000, 10, 10)]);
    expect(farRes.blocked).toBe(false);
    // 不挡这一层的
    const same = wall.shape;
    expect(sweepMove({ x: 0, y: 100 }, { x: 0, y: -150 }, PLAYER, [ofShape('zone', same, 'trigger')]).blocked).toBe(false);
    expect(sweepMove({ x: 0, y: 100 }, { x: 0, y: -150 }, PLAYER, [ofShape('gate', same, 'solid', ['pet'])]).blocked).toBe(false);
    expect(sweepMove({ x: 0, y: 100 }, { x: 0, y: -150 }, PET, [ofShape('gate', same, 'solid', ['pet'])]).blocked).toBe(true);
    expect(sweepMove({ x: 0, y: 100 }, { x: 0, y: -150 }, PLAYER, [wall], new Set(['wall'])).blocked).toBe(false);
    // 0 身位（点）：扫掠按最小 1 单位的身位算（原有行为），贴着面停在 1 + 0.01
    const point = sweepMove({ x: 0, y: 100 }, { x: 0, y: -150 }, circleFootprint(0, 'player'), [wall]);
    expect(point.blocked).toBe(true);
    expect(point.pos.y).toBeGreaterThanOrEqual(1 - COLLISION_EPS);
    expect(point.pos.y).toBeLessThan(1.2);
    // 起点就在墙里（旧档 / 家具挪到脚下）：第一次子步就推出来，不会留在里面
    const stuck = sweepMove({ x: 0, y: -5 }, { x: 0, y: 0.0001 }, PLAYER, [wall]);
    expect(canOccupy(stuck.pos, PLAYER, [wall])).toBe(true);
    expect(stuck.pos.y).toBeGreaterThanOrEqual(0);
  });

  it('接触时的切向移动：贴着墙面 30° 斜着走——法线方向的分量被吃掉，切线方向的分量一分不少，停下来还贴在墙上', () => {
    const wall = box('wall', -200, -200, 400, 200);
    const from = { x: -50, y: R };
    const dx = Math.cos((30 * Math.PI) / 180) * 40;
    const res = sweepMove(from, { x: dx, y: -20 }, PLAYER, [wall]);
    expect(res.blocked).toBe(true);
    expect(res.hitInstanceIds).toEqual(['wall']);
    near(res.pos.x, from.x + dx, 1e-6, '切线方向走满');
    expect(res.pos.y).toBeGreaterThanOrEqual(R - COLLISION_EPS);
    expect(res.pos.y).toBeLessThan(R + 0.2);
    expect(res.moved).toBeLessThan(len({ x: dx, y: -20 }));
    expect(res.normal).not.toBeNull();
    near(res.normal!.y, 1, 1e-6, '法线朝下（从墙指向圆心）');
    near(res.normal!.x, 0, 1e-6);
    // 斜着 45° 顶到墙面上：法线方向的分量全被吃掉，切线（水平）分量一分不少
    const diagonal = sweepMove(from, { x: 30, y: -30 }, PLAYER, [wall]);
    expect(diagonal.blocked).toBe(true);
    near(diagonal.pos.x, from.x + 30, 1e-6, '水平分量走满');
    expect(diagonal.pos.y).toBeGreaterThanOrEqual(R - COLLISION_EPS);
    expect(diagonal.pos.y).toBeLessThan(R + 0.2);
    // 反过来沿墙的下沿往另一头走也一样
    const back = sweepMove({ x: 50, y: R }, { x: -Math.cos((30 * Math.PI) / 180) * 40, y: -20 }, PLAYER, [wall]);
    near(back.pos.x, 50 - dx, 1e-6);
    expect(back.pos.y).toBeLessThan(R + 0.2);
  });

  it('滑移能拐出直线走廊：沿 45° 斜面滑出去撞到走廊旁边的墙，也要被挡住、终点合法（候选边走边发现）', () => {
    // 随机组里撞出来的配置（种子 20261215 第 371 组）：c0 是一块斜四边形，c1 是贴在它左上方的一根竖墙。
    // 主角朝右走撞上 c0 的左边，沿边往上滑了 20 多个单位——c1 离直线走廊很远，以前不在候选里，终点就压进了 c1
    const c0 = convex('c0', [{ x: -138.489, y: -15.173 }, { x: -126.272, y: 8.353 }, { x: -154.657, y: 23.094 }, { x: -166.874, y: -0.432 }]);
    const c1 = box('c1', -162.974, 23.641, 15.229, 59.352);
    const fp = circleFootprint(9.762561818119138, 'player');
    const from = { x: -190.9619104117155, y: 6.679292861372232 };
    const delta = { x: 74.45783162376532, y: -1.4478834390747926 };
    const res = sweepMove(from, delta, fp, [c0, c1]);
    expect(res.blocked).toBe(true);
    expect(canOccupy(res.pos, fp, [c0, c1]), '滑出去撞到走廊外的墙，终点也要合法').toBe(true);
    expect(penetration(res.pos, fp, [c0, c1])).toBeLessThanOrEqual(COLLISION_EPS);
    expect(res.hitInstanceIds).toContain('c0');
    expect(res.pos.y, '确实沿斜边往上滑出去了').toBeGreaterThan(from.y + 8);
    // 合成一个更好懂的：三角块的斜边从 (20, 10) 到 (80, -50)（朝右下斜），朝右走的人撞上它会被带着往右上滑，
    // 右上立着一堵墙（离直线走廊很远）
    const wedge = convex('wedge', [{ x: 20, y: 10 }, { x: 80, y: 10 }, { x: 80, y: -50 }]);
    const sideWall = box('side', 70, -100, 12, 70);
    const target = { x: 140, y: -10 };
    const slid = sweepMove({ x: -40, y: -10 }, { x: 180, y: 0 }, PLAYER, [wedge, sideWall]);
    expect(slid.blocked).toBe(true);
    expect(slid.hitInstanceIds).toEqual(['wedge', 'side']);
    expect(canOccupy(slid.pos, PLAYER, [wedge, sideWall])).toBe(true);
    expect(penetration(slid.pos, PLAYER, [wedge, sideWall])).toBeLessThanOrEqual(COLLISION_EPS);
    expect(slid.pos.x, '被右上的墙挡在 x = 70 − 11 以内').toBeLessThanOrEqual(59 + COLLISION_EPS);
    expect(slid.pos.y, '确实往上滑出去了').toBeLessThan(-40);
    expect(Math.hypot(slid.pos.x - target.x, slid.pos.y - target.y)).toBeGreaterThan(1);
    // 调用方的有界查询要给够滑移余量：sweepQueryBounds 覆盖起点 / 终点周围 |delta| 的范围
    const bounds = sweepQueryBounds({ x: -40, y: -10 }, { x: 180, y: 0 }, PLAYER);
    expect(bounds.minX).toBeLessThanOrEqual(-40 - 180 * 1.01 - R - 2 + 1e-9);
    expect(bounds.maxY).toBeGreaterThanOrEqual(-10 + 180 * 1.01 + R + 2 - 1e-9);
    expect(aabbOverlaps(sideWall.aabb, bounds)).toBe(true);
    expect(aabbOverlaps(sideWall.aabb, { minX: -40 - R - 2, minY: -10 - R - 2, maxX: 140 + R + 2, maxY: -10 + R + 2 }), '旧的直线走廊看不到这堵墙').toBe(false);
  });
});

describe('57 号 T02：连续扫掠——16 / 33 / 100 / 250 ms 的帧、高速、薄墙，dt = 0', () => {
  const FRAMES = [16, 33, 100, 250] as const;
  /** 走 60、跑 184（人形小跑保留屏幕速度）、小伙伴跑 132（狗） */
  const SPEEDS: ReadonlyArray<[string, number]> = [['walk', 60], ['run', 184], ['petRun', 132]];

  it.each(FRAMES)('%i ms 的帧：三种速度直着撞 1 / 2 / 4 / 40 厚的薄墙都不穿过去，残留重叠 ≤ 0.1，没有假到达', (frameMs) => {
    for (const [speedName, speed] of SPEEDS) {
      const dist = (speed * frameMs) / 1000;
      for (const thickness of [1, 2, 4, 40]) {
        // 墙厚 thickness、x -thickness/2..thickness/2；主角从墙面外 12 + 身位处出发
        const wall = box('wall', -thickness / 2, -200, thickness, 400);
        const face = -thickness / 2 - R;
        const from = { x: face - 12, y: 0 };
        const target = { x: from.x + dist, y: 0 };
        const res = sweepMove(from, { x: dist, y: 0 }, PLAYER, [wall]);
        const label = `${speedName} ${frameMs}ms 厚 ${thickness}`;
        if (dist <= 12 + 1e-9) {
          expect(res.blocked, `${label}：还走不到墙`).toBe(false);
          expectVecNear(res.pos, target, 1e-6);
          continue;
        }
        expect(res.blocked, `${label}：被挡`).toBe(true);
        expect(res.pos.x, `${label}：没过墙`).toBeLessThan(-thickness / 2);
        expect(res.pos.x, `${label}：停在墙面外`).toBeLessThanOrEqual(face + COLLISION_EPS);
        expect(res.pos.x, `${label}：没有提前很多停下`).toBeGreaterThanOrEqual(face - 0.2);
        expect(res.moved, `${label}：没有假到达`).toBeLessThan(dist - 1e-6);
        expect(Math.hypot(res.pos.x - target.x, res.pos.y - target.y), `${label}：离目标还远`).toBeGreaterThan(1);
        expect(penetration(res.pos, PLAYER, [wall]), `${label}：残留重叠`).toBeLessThanOrEqual(COLLISION_EPS);
        expect(canOccupy(res.pos, PLAYER, [wall])).toBe(true);
        expect(res.hitInstanceIds).toEqual(['wall']);
      }
    }
  });

  it.each(FRAMES)('%i ms 的帧：斜着跨过一排薄墙，以及一帧 1000 单位的长步，都不穿；dt = 0（零位移）原地不动', (frameMs) => {
    const walls = [box('w1', -20.5, -300, 1, 600), box('w2', -0.5, -300, 1, 600), box('w3', 19.5, -300, 1, 600)];
    const face = -20.5 - R;
    for (const [speedName, speed] of SPEEDS) {
      const dist = (speed * frameMs) / 1000;
      const from = { x: -40, y: 40 };
      const target = { x: from.x + dist, y: from.y - dist * 0.5 };
      const res = sweepMove(from, { x: dist, y: -dist * 0.5 }, PLAYER, walls);
      const label = `${speedName} ${frameMs}ms`;
      expect(canOccupy(res.pos, PLAYER, walls), label).toBe(true);
      expect(penetration(res.pos, PLAYER, walls), `${label}：残留重叠`).toBeLessThanOrEqual(COLLISION_EPS);
      if (isSegmentClear(from, target, PLAYER, walls)) {
        expect(res.blocked, `${label}：整段通`).toBe(false);
        expectVecNear(res.pos, target, 1e-6);
      } else {
        expect(res.blocked, `${label}：被第一堵墙挡`).toBe(true);
        expect(res.hitInstanceIds[0], label).toBe('w1');
        expect(res.pos.x, `${label}：没过第一堵墙`).toBeLessThanOrEqual(face + COLLISION_EPS);
        expect(res.moved, `${label}：没有假到达`).toBeLessThan(Math.hypot(dist, dist * 0.5) - 1e-6);
      }
    }
    // 一帧 1000 单位（比任何真实帧都长）：停在第一堵墙前
    const long = sweepMove({ x: -40, y: 0 }, { x: 1000, y: 0 }, PLAYER, walls);
    expect(long.blocked).toBe(true);
    expect(long.pos.x).toBeLessThanOrEqual(face + COLLISION_EPS);
    expect(long.pos.x).toBeGreaterThan(face - 0.2);
    expect(canOccupy(long.pos, PLAYER, walls)).toBe(true);
    // dt = 0：三种速度都是零位移，不动、不撞、不到达
    for (const [_n, speed] of SPEEDS) {
      const zero = sweepMove({ x: -40, y: 0 }, { x: (speed * 0) / 1000, y: 0 }, PLAYER, walls);
      expect(zero).toEqual({ pos: { x: -40, y: 0 }, moved: 0, blocked: false, hitInstanceIds: [], normal: null });
    }
  });
});

describe('57 号 T02：固定随机种子 ≥ 1000 组', () => {
  it('1200 组随机形状 / 身位 / 起点 / 位移：终点永远合法（残留重叠 ≤ 0.1）、位移不超过计划、整段通 ⇔ 不被挡、撞到的都在够得着的范围', () => {
    const rand = mulberry32(20261215);
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(rand() * items.length) % items.length];
    let accepted = 0;
    let blockedCases = 0;
    let clearCases = 0;
    while (accepted < 1200) {
      // 1–6 个障碍，都在原点周围 400 × 400 里
      const colliders: ResolvedCollider[] = [];
      const count = 1 + Math.floor(rand() * 6);
      for (let i = 0; i < count; i++) {
        const cx = rand() * 400 - 200;
        const cy = rand() * 400 - 200;
        const kind = pick(['rect', 'rectRot', 'circle', 'ellipse', 'convex'] as const);
        const id = `c${i}`;
        if (kind === 'rect') colliders.push(rect(id, cx, cy, 10 + rand() * 60, 10 + rand() * 60));
        else if (kind === 'rectRot') colliders.push(rectRot(id, cx, cy, 10 + rand() * 60, 6 + rand() * 30, rand() * 180));
        else if (kind === 'circle') colliders.push(circle(id, cx, cy, 5 + rand() * 25));
        else if (kind === 'ellipse') colliders.push(fromDef(id, defOf(id, [{ id: 'top', shape: { kind: 'ellipse', cx, cy, rx: 8 + rand() * 30, ry: 6 + rand() * 20 } }]))[0]!);
        else {
          const pts: Vec2[] = [];
          for (let k = 0; k < 5; k++) pts.push({ x: cx + rand() * 50 - 25, y: cy + rand() * 50 - 25 });
          const hull = convexHull(pts);
          if (hull.length >= 3) colliders.push(convex(id, pts));
        }
      }
      if (!colliders.length) continue;
      const fp = circleFootprint(4 + rand() * 10, pick(['player', 'pet', 'npc'] as const));
      // 合法起点：那一点连同身位不碰任何东西（最多重抽 60 次）
      let start: Vec2 | null = null;
      for (let tries = 0; tries < 60 && !start; tries++) {
        const p = { x: rand() * 400 - 200, y: rand() * 400 - 200 };
        if (isSegmentClear(p, p, fp, colliders)) start = p;
      }
      if (!start) continue;
      accepted += 1;
      // 位移：几档真实帧长（16 / 33 / 100 / 250 ms 的走 / 跑）加任意长；八成朝着最近的障碍去、走够到它跟前的距离（保证撞得到的组够多），两成随机方向
      let dist = pick([0, 0.96, 2.94, 6, 15.33, 18.4, 46, 60 + rand() * 240]);
      let angle = rand() * Math.PI * 2;
      if (rand() < 0.8) {
        let best = Infinity;
        let nearest = colliders[0];
        for (const c of colliders) {
          const d = Math.hypot((c.aabb.minX + c.aabb.maxX) / 2 - start.x, (c.aabb.minY + c.aabb.maxY) / 2 - start.y);
          if (d < best) {
            best = d;
            nearest = c;
          }
        }
        angle = Math.atan2((nearest.aabb.minY + nearest.aabb.maxY) / 2 - start.y, (nearest.aabb.minX + nearest.aabb.maxX) / 2 - start.x) + (rand() - 0.5) * 0.3;
        dist = Math.max(dist, best + 30);
      }
      const delta = { x: Math.cos(angle) * dist, y: Math.sin(angle) * dist };
      const target = { x: start.x + delta.x, y: start.y + delta.y };
      const res = sweepMove(start, delta, fp, colliders);
      const clear = isSegmentClear(start, target, fp, colliders);
      const label = `第 ${accepted} 组 r=${fp.radius.toFixed(1)} 起点 (${start.x.toFixed(1)}, ${start.y.toFixed(1)}) 位移 ${dist.toFixed(2)}`;
      near(Math.hypot(res.pos.x - start.x, res.pos.y - start.y), res.moved, 1e-6, `${label}：moved 就是实际位移`);
      // 每次接触推出时多走 0.01 的安全余量，所以实际位移最多比计划多几接触 × 0.01（≤ 0.1）
      expect(res.moved, `${label}：位移不超过计划（加接触余量）`).toBeLessThanOrEqual(dist + COLLISION_EPS);
      expect(canOccupy(res.pos, fp, colliders), `${label}：终点合法`).toBe(true);
      expect(penetration(res.pos, fp, colliders), `${label}：残留重叠 ≤ 0.1`).toBeLessThanOrEqual(COLLISION_EPS);
      if (clear) {
        clearCases += 1;
        if (!res.blocked) {
          expect(res.hitInstanceIds, `${label}`).toEqual([]);
          near(res.pos.x, target.x, 1e-6, `${label}：走到目标`);
          near(res.pos.y, target.y, 1e-6, `${label}：走到目标`);
        } else {
          // 整段最多擦边 0.1：子步刚好采样到那一擦就会顺势滑一下，但前进的路不会少太多
          expect(dist, `${label}：零位移不会被挡`).toBeGreaterThan(0);
          expect(res.moved, `${label}：擦边滑一下也走得了大半`).toBeGreaterThan(dist * 0.5);
        }
      } else {
        blockedCases += 1;
        expect(res.blocked, `${label}：整段不通就一定被挡`).toBe(true);
        expect(res.hitInstanceIds.length, `${label}：撞到的实体有记录`).toBeGreaterThanOrEqual(1);
        // 撞到的每个实体都在这一步够得着的范围里（没有凭空的误报）
        for (const id of res.hitInstanceIds) {
          const c = colliders.find((x) => x.instanceId === id)!;
          const qx = Math.max(c.aabb.minX, Math.min(c.aabb.maxX, start.x));
          const qy = Math.max(c.aabb.minY, Math.min(c.aabb.maxY, start.y));
          expect(Math.hypot(qx - start.x, qy - start.y), `${label}：${id} 在起点附近`).toBeLessThanOrEqual(dist + fp.radius + 60);
        }
        // 被挡下时不会「越过」目标再回来：终点到目标的距离不比起点远
        expect(Math.hypot(target.x - res.pos.x, target.y - res.pos.y), `${label}`).toBeLessThanOrEqual(dist + 1e-6);
        // 重叠判定和 canOccupy 口径一致：终点合法 = 终点上的圆和任何形状都不算重叠
        for (const c of colliders) {
          expect(overlaps({ kind: 'circle', cx: res.pos.x, cy: res.pos.y, r: fp.radius }, c.shape), `${label}：${c.instanceId}`).toBe(false);
        }
      }
    }
    expect(accepted).toBeGreaterThanOrEqual(1000);
    expect(blockedCases).toBeGreaterThan(200);
    expect(clearCases).toBeGreaterThan(200);
  });
});

describe('57 号 M2 §4.5：角色软碰撞层——blockedMs / inNarrowPassage 算得出来，让路规则真的能触发', () => {
  /** 40 宽的门洞：左右两堵墙 x ≤ 180 / x ≥ 240−20，y −200..200 */
  const doorway = (): ResolvedCollider[] => [box('wall_l', -400, -200, 580, 400), box('wall_r', 220, -200, 400, 400)];

  it('开阔地：主角和小伙伴顶在一起——接触、被挡的时长累加、不在窄道；宠物顶满 300ms 才让路，主角永远不让宠物', () => {
    const player = { id: 'player', pos: { x: 100, y: 100 }, radius: 11, priority: ACTOR_PRIORITY.player };
    const pet = { id: 'pet', pos: { x: 100, y: 118 }, radius: 8, priority: ACTOR_PRIORITY.pet };
    const contacts = actorContacts(player, [pet]);
    expect(contacts).toHaveLength(1);
    expect(contacts[0].other.id).toBe('pet');
    near(contacts[0].depth, 19 - 18, 1e-9);
    near(contacts[0].normal.y, -1, 1e-9, '法线从对方指向自己');
    // 主角朝小伙伴走：被挡，16ms 累加
    const p1 = stepActorSoftCollision(player, [pet], { intended: { x: 0, y: 10 }, colliders: [], dtMs: 16, blockedMs: 0 });
    expect(p1.blocked).toBe(true);
    expect(p1.contact?.other.id).toBe('pet');
    expect(p1.blockedMs).toBe(16);
    expect(p1.inNarrowPassage).toBe(false);
    expect(p1.yieldTo, '主角优先级高，不让').toBeNull();
    expect(shouldYieldInNarrowPassage({ ...player, blockedMs: p1.blockedMs, inNarrowPassage: p1.inNarrowPassage }, pet)).toBe(false);
    // 小伙伴朝主角走：被挡；299ms 还不让，300ms 让
    let blockedMs = 0;
    for (let i = 0; i < 18; i++) blockedMs = stepActorSoftCollision(pet, [player], { intended: { x: 0, y: -10 }, colliders: [], dtMs: 16, blockedMs }).blockedMs;
    expect(blockedMs).toBe(288);
    expect(stepActorSoftCollision(pet, [player], { intended: { x: 0, y: -10 }, colliders: [], dtMs: 16, blockedMs }).yieldTo).toBe(player);
    expect(blockedMs + 16).toBeGreaterThanOrEqual(DOORWAY_DEADLOCK_MS);
    const yielding = stepActorSoftCollision(pet, [player], { intended: { x: 0, y: -10 }, colliders: [], dtMs: 16, blockedMs });
    expect(yielding.yieldTo?.id).toBe('player');
    expect(yielding.inNarrowPassage).toBe(false);
    // 背对对方走：不算被挡，计时清零
    const away = stepActorSoftCollision(pet, [player], { intended: { x: 0, y: 10 }, colliders: [], dtMs: 16, blockedMs });
    expect(away.contact?.other.id).toBe('player');
    expect(away.blocked).toBe(false);
    expect(away.blockedMs).toBe(0);
    expect(away.yieldTo).toBeNull();
    // 站着不动（想走的位移是 0）：有接触也不算被挡；dt = 0 被挡时时长不变
    const still = stepActorSoftCollision(pet, [player], { intended: { x: 0, y: 0 }, colliders: [], dtMs: 100, blockedMs: 200 });
    expect(still.blocked).toBe(false);
    expect(still.blockedMs).toBe(0);
    expect(stepActorSoftCollision(pet, [player], { intended: { x: 0, y: -10 }, colliders: [], dtMs: 0, blockedMs: 200 }).blockedMs).toBe(200);
    // 没有接触
    expect(stepActorSoftCollision(player, [{ ...pet, pos: { x: 100, y: 140 } }], { intended: { x: 0, y: 10 }, colliders: [], dtMs: 16, blockedMs: 0 })).toEqual({
      contact: null,
      blocked: false,
      blockedMs: 0,
      inNarrowPassage: false,
      yieldTo: null,
    });
    expect(actorContacts(player, [player, { ...pet, pos: { x: 100, y: 140 } }])).toEqual([]);
  });

  it('40 宽的门洞：两个人形（11 + 11）并排放不下 → 窄道，路人 NPC 一被挡就让路；主角 + 小伙伴（11 + 8 = 19 × 2 = 38 ≤ 40）放得下 → 不算窄道', () => {
    const walls = doorway();
    expect(isNarrowPassage({ x: 200, y: 100 }, 22, walls)).toBe(true);
    expect(isNarrowPassage({ x: 200, y: 100 }, 19, walls)).toBe(false);
    expect(isNarrowPassage({ x: 200, y: 100 }, 20, walls)).toBe(false);
    expect(isNarrowPassage({ x: 200, y: 100 }, 22, [])).toBe(false);
    // 只挡宠物的闸门（横在门洞里）不算人形的窄道
    const petGate = [ofShape('gate', box('g', 170, 95, 60, 10).shape, 'solid', ['pet'])];
    expect(isNarrowPassage({ x: 200, y: 100 }, 22, petGate, ['player'])).toBe(false);
    expect(isNarrowPassage({ x: 200, y: 100 }, 22, petGate, ['pet'])).toBe(true);
    expect(isNarrowPassage({ x: 200, y: 100 }, 22, petGate)).toBe(true);
    const player = { id: 'player', pos: { x: 200, y: 111 }, radius: 11, priority: ACTOR_PRIORITY.player };
    const npc = { id: 'npc_passer', pos: { x: 200, y: 89 }, radius: 11, priority: ACTOR_PRIORITY.npc };
    near(Math.hypot(player.pos.x - npc.pos.x, player.pos.y - npc.pos.y), 22, 1e-9, '正好相切 → 不算接触');
    const touching = { ...npc, pos: { x: 200, y: 90 } };
    const npcStep = stepActorSoftCollision(touching, [player], { intended: { x: 0, y: 10 }, colliders: walls, dtMs: 16, blockedMs: 0 });
    expect(npcStep.blocked).toBe(true);
    expect(npcStep.inNarrowPassage, '接触点 (200, 100.5) 上放不下 22 的圆').toBe(true);
    expect(npcStep.yieldTo?.id, '在窄道里，优先级低的一被挡就让').toBe('player');
    expect(npcStep.blockedMs).toBe(16);
    const playerStep = stepActorSoftCollision(player, [touching], { intended: { x: 0, y: -10 }, colliders: walls, dtMs: 16, blockedMs: 0 });
    expect(playerStep.blocked).toBe(true);
    expect(playerStep.inNarrowPassage).toBe(true);
    expect(playerStep.yieldTo).toBeNull();
    // 主角 + 小伙伴在这个门洞里：放得下，不算窄道；小伙伴要顶满 300ms 才让
    const pet = { id: 'pet', pos: { x: 200, y: 100 }, radius: 8, priority: ACTOR_PRIORITY.pet };
    const petStep = stepActorSoftCollision(pet, [player], { intended: { x: 0, y: 10 }, colliders: walls, dtMs: 16, blockedMs: 0 });
    expect(petStep.blocked).toBe(true);
    expect(petStep.inNarrowPassage).toBe(false);
    expect(petStep.yieldTo).toBeNull();
    expect(stepActorSoftCollision(pet, [player], { intended: { x: 0, y: 10 }, colliders: walls, dtMs: 16, blockedMs: 300 }).yieldTo?.id).toBe('player');
    // 对方已经标了自己在窄道里：自己这边哪怕不在窄道，也让
    expect(shouldYieldInNarrowPassage({ ...pet, blockedMs: 0 }, { ...player, inNarrowPassage: true })).toBe(true);
    // 多个接触：小伙伴朝下 (+y) 走——身后压得更深的 npc2 不挡路，挡路的是下方的主角；
    // 这一对在门洞里放得下（不算窄道），所以刚被挡还不让，顶满 300ms 才让，让给优先级最高的主角
    const crowd = [npc, { id: 'npc2', pos: { x: 201, y: 92 }, radius: 11, priority: ACTOR_PRIORITY.npc }, player];
    const inCrowd = stepActorSoftCollision(pet, crowd, { intended: { x: 0, y: 10 }, colliders: walls, dtMs: 16, blockedMs: 0 });
    expect(actorContacts(pet, crowd)[0].other.id, '压得最深的是 npc2').toBe('npc2');
    expect(inCrowd.contact?.other.id, 'contact 是挡住自己的那个').toBe('player');
    expect(inCrowd.yieldTo).toBeNull();
    expect(stepActorSoftCollision(pet, crowd, { intended: { x: 0, y: 10 }, colliders: walls, dtMs: 16, blockedMs: 300 }).yieldTo?.id).toBe('player');
  });

  it('注册表的动态层：登记 / 每帧 moveActor 写回位置，角色按附近查询拿得到；自己的 blockedMs / inNarrowPassage 写回后对方看得到；让路时按 id 放行扫掠', () => {
    const registry = new EntityGeometryRegistry();
    for (const c of doorway()) {
      spawnEntity(registry, { defId: `def_${c.instanceId}`, assetId: 'wall', origin: 'ground-anchor', colliders: [{ id: 'body', mode: 'solid', shape: { kind: 'rect', cx: 0, cy: 0, w: c.aabb.maxX - c.aabb.minX, h: c.aabb.maxY - c.aabb.minY }, group: 'wall', blocks: ALL }], placement: [], anchors: [], depthOffset: 0 }, { instanceId: c.instanceId, mapId: 'hall', x: (c.aabb.minX + c.aabb.maxX) / 2, y: (c.aabb.minY + c.aabb.maxY) / 2 });
    }
    const player = registry.upsertActor({ id: 'player', mapId: 'hall', footprint: PLAYER_FOOTPRINT, pos: { x: 200, y: 111 } });
    const npc = registry.upsertActor({ id: 'npc_passer', mapId: 'hall', footprint: NPC_FOOTPRINT, pos: { x: 200, y: 90 } });
    expect(player.priority).toBe(ACTOR_PRIORITY.player);
    expect(npc.priority).toBe(ACTOR_PRIORITY.npc);
    const revision = registry.geometryRevision('hall');
    // NPC 这一帧：硬扫掠（连角色一起查）被主角挡住，然后算软碰撞并写回
    const near = { minX: 150, minY: 40, maxX: 250, maxY: 160 };
    const colliders = registry.queryMapColliders('hall', near, { includeDynamic: true });
    expect(colliders.filter((c) => c.group === 'actor').map((c) => c.instanceId).sort()).toEqual(['npc_passer', 'player']);
    const others = registry.queryMapActors('hall', near, 'npc_passer');
    expect(others.map((a) => a.id)).toEqual(['player']);
    const intended = { x: 0, y: 6 };
    const swept = sweepMove({ x: 200, y: 90 }, intended, NPC_FOOTPRINT, colliders, new Set(['npc_passer']));
    expect(swept.blocked).toBe(true);
    expect(swept.hitInstanceIds).toEqual(['player']);
    const step = stepActorSoftCollision(npc, others, { intended, colliders: colliders.filter((c) => c.group !== 'actor'), dtMs: 16, blockedMs: npc.blockedMs });
    npc.blockedMs = step.blockedMs;
    npc.inNarrowPassage = step.inNarrowPassage;
    expect(registry.getActor('npc_passer')?.blockedMs).toBe(16);
    expect(registry.getActor('npc_passer')?.inNarrowPassage).toBe(true);
    expect(step.yieldTo?.id).toBe('player');
    // 让路：把主角加进放行名单，同一个扫掠就过得去
    const yielding = sweepMove({ x: 200, y: 90 }, intended, NPC_FOOTPRINT, colliders, new Set(['npc_passer', step.yieldTo!.id]));
    expect(yielding.blocked).toBe(false);
    expect(yielding.pos).toEqual({ x: 200, y: 96 });
    registry.moveActor('npc_passer', yielding.pos);
    expect(registry.getActor('npc_passer')?.pos).toEqual({ x: 200, y: 96 });
    expect(registry.geometryRevision('hall'), '角色移动不改几何版本').toBe(revision);
    // 不连角色一起查时，硬扫掠看不见主角
    const staticOnly = registry.queryMapColliders('hall', near);
    expect(staticOnly.some((c) => c.group === 'actor')).toBe(false);
    expect(sweepMove({ x: 200, y: 90 }, intended, NPC_FOOTPRINT, staticOnly, new Set(['npc_passer'])).blocked).toBe(false);
  });
});

describe('57 号 §7：性能计数', () => {
  it('粗筛查询数 / 候选数 / 窄相次数 / 扫掠子步 / 栅格重建 / 动态层更新都数得出来，resetCollisionCounters 清零', () => {
    resetCollisionCounters();
    expect(collisionCounters).toEqual({ broadPhaseQueries: 0, candidates: 0, narrowPhase: 0, sweeps: 0, sweepSteps: 0, rasterRebuilds: 0, dynamicIndexUpdates: 0 });
    const registry = new EntityGeometryRegistry();
    const bench = createBenchDef({ defId: 'perf_bench' });
    for (let i = 0; i < 200; i++) spawnEntity(registry, bench, { instanceId: `b${i}`, mapId: 'perf', x: (i % 20) * 200 + 100, y: Math.floor(i / 20) * 200 + 100 });
    expect(collisionCounters.broadPhaseQueries, '登记实体不查询').toBe(0);
    const local = registry.queryMapColliders('perf', { minX: 40, minY: 40, maxX: 160, maxY: 160 });
    expect(local).toHaveLength(1);
    expect(collisionCounters.broadPhaseQueries).toBe(1);
    expect(collisionCounters.candidates).toBe(1);
    // 长椅（front 原点）在 (100, 100)，座面 y 86..100；主角从下方 (100, 180) 往上顶 100：停在 100 + 11 外
    const res = sweepMove({ x: 100, y: 180 }, { x: 0, y: -100 }, PLAYER, local);
    expect(res.blocked).toBe(true);
    expect(collisionCounters.sweeps).toBe(1);
    expect(collisionCounters.sweepSteps).toBeGreaterThanOrEqual(1);
    // 子步数按 sweepSubStep 的上限算（穿过 100 单位最多 ⌈100 / 子步⌉ 步）
    expect(collisionCounters.sweepSteps).toBeLessThanOrEqual(Math.ceil(100 / sweepSubStep(R)) + 1);
    // 子步上限的两个约束：穿不过（≤ r/2）、擦得到（≤ 2√(2rε − ε²)）
    expect(sweepSubStep(R)).toBeLessThanOrEqual(R / 2);
    expect(sweepSubStep(R)).toBeLessThanOrEqual(2 * Math.sqrt(2 * R * COLLISION_EPS - COLLISION_EPS ** 2) + 1e-9);
    expect(sweepSubStep(4)).toBeCloseTo(2 * Math.sqrt(2 * 4 * COLLISION_EPS - COLLISION_EPS ** 2), 9);
    expect(sweepSubStep(11)).toBeCloseTo(2 * Math.sqrt(2 * 11 * COLLISION_EPS - COLLISION_EPS ** 2), 9);
    expect(sweepSubStep(1), '身位 1：穿不过的约束 r/2 更紧').toBe(0.5);
    expect(res.pos.y).toBeGreaterThanOrEqual(100 + R - COLLISION_EPS);
    expect(collisionCounters.narrowPhase).toBeGreaterThanOrEqual(1);
    canOccupy({ x: 100, y: 180 }, PLAYER, local);
    const beforeDynamic = collisionCounters.dynamicIndexUpdates;
    registry.upsertActor({ id: 'p', mapId: 'perf', footprint: PLAYER_FOOTPRINT, pos: { x: 0, y: 0 } });
    expect(collisionCounters.dynamicIndexUpdates).toBe(beforeDynamic + 1);
    registry.moveActor('p', { x: 5, y: 5 });
    expect(collisionCounters.dynamicIndexUpdates).toBe(beforeDynamic + 2);
    resetCollisionCounters();
    expect(collisionCounters).toEqual({ broadPhaseQueries: 0, candidates: 0, narrowPhase: 0, sweeps: 0, sweepSteps: 0, rasterRebuilds: 0, dynamicIndexUpdates: 0 });
  });
});
