/**
 * 57 号 M3：跨场景共用的实体几何定义库（纯逻辑，零 DOM 依赖）。
 *
 * - 每个定义显式声明 mode ('solid' | 'trigger' | 'none')、局部碰撞体、摆放占地与交互锚点；
 * - 场景只提供世界变换（x, y, rotation, scaleX, scaleY）与实例状态；
 * - 这里放两样东西：
 *   1. 已经校准好、小屋在用的局部定义（餐桌 dining_table、餐椅 kitchen_chair，实例见 core/scene/homeEntities.ts）；
 *   2. 跨地图复用的长椅 / 设施定义工厂（createBenchDef / createFixtureDef）+ 按定义摆实例的 spawnEntity：
 *      银行三张长椅、公交公司等待椅、小镇 / 庭院长椅都用同一个长椅模板出各自的尺寸变体；超市货架 / 冷柜 / 闸机 / 收银台、
 *      银行柜台、公交售票台、美容椅 / 洗头台都用设施模板，主题差异只换 assetId 和尺寸——同一张定义摆在哪张地图上，
 *      局部几何（geometry hash）不变，世界形状只随实例变换变。
 *   小镇 / 银行 / 超市 / 公交公司 / 美容院现在的障碍仍由各场景自己的注册表构建函数登记（buildTownEntityRegistry 等，分别在
 *   townSceneDef / bankSceneDef / marketCatalog / busCompanySceneDef / beautyMap 里），全量核对见
 *   docs/game/reports/PLAN-57-ENTITY-AUDIT.md；地图 lane 迁到模板时用这里的工厂替换那边的逐矩形定义。
 * - 小屋其余的内置设施与摆放家具由 homeEntities 以局部底座轮廓注册。
 */
import type { FacingDir } from '../types';
import { validateGeometryDef, type ColliderMode, type ColliderPart, type GeometryDef, type GeometryInstance, type GeometryPoseVariant, type GeometryShape, type LocalAnchor, type ResolvedEntityGeometry } from './navigation/entityGeometry';
import type { EntityGeometryRegistry } from './entityRegistry';

const ACTOR_BLOCKERS: readonly string[] = ['player', 'npc', 'pet'];

export const WORLD_ENTITY_DEFS: readonly GeometryDef[] = [
  // ── Home 厨房：餐桌与餐椅（实例原点 = 脚点，57 号 §3.3）──
  {
    defId: 'dining_table',
    assetId: 'furn_dining',
    origin: 'ground-anchor',
    colliders: [
      {
        id: 'table_legs',
        mode: 'solid',
        shape: { kind: 'rect', cx: 0, cy: -12, w: 72, h: 24 },
        group: 'furniture',
        blocks: ['player', 'npc', 'pet'],
      },
    ],
    placement: [{ kind: 'rect', cx: 0, cy: -19, w: 122, h: 46 }],
    anchors: [
      { id: 'front', kind: 'approach', point: { x: 0, y: 34 }, facing: 'up' },
      { id: 'left', kind: 'approach', point: { x: -56, y: 0 }, facing: 'right' },
      { id: 'right', kind: 'approach', point: { x: 56, y: 0 }, facing: 'left' },
      // 上菜时站在前沿靠右的空地，不遮住中间的餐盘和份数。访客仍可使用正面站位。
      { id: 'serve', kind: 'approach', point: { x: 78, y: 26 }, facing: 'left' },
    ],
    depthOffset: 0,
  },
  {
    defId: 'kitchen_chair',
    assetId: 'furn_kitchen_chair',
    origin: 'ground-anchor',
    colliders: [
      {
        id: 'chair_base',
        mode: 'solid',
        shape: { kind: 'rect', cx: 0, cy: -9, w: 32, h: 18 },
        group: 'furniture',
        blocks: ['player', 'npc', 'pet'],
      },
    ],
    placement: [{ kind: 'rect', cx: 0, cy: -9, w: 32, h: 18 }],
    anchors: [
      { id: 'seat', kind: 'seat', point: { x: 3, y: -6 }, facing: 'right' },
      { id: 'approach', kind: 'approach', point: { x: 0, y: 32 }, facing: 'up' },
    ],
    depthOffset: 0,
  },
];

/** 实例原点在占地里的位置：front = 占地前沿中点（占地从原点往上）、center = 占地中心、back = 占地后沿中点（占地从原点往下） */
export type FootprintOrigin = 'front' | 'center' | 'back';

/** Physical base at the projected feet. Placement cells and clickable artwork can be wider/taller. */
export interface GroundBase {
  readonly width: number;
  readonly depth: number;
  readonly shape?: 'rect' | 'ellipse' | 'bevel';
  readonly inset?: number;
  readonly offsetX?: number;
}

export function groundBaseShape(base: GroundBase, front = 0): GeometryShape {
  const { width: w, depth: h, offsetX: cx = 0, inset = 0 } = base;
  const cy = front - inset - h / 2;
  if (base.shape === 'ellipse') return { kind: 'ellipse', cx, cy, rx: w / 2, ry: h / 2 };
  if (base.shape === 'bevel') {
    const edge = Math.min(w, h) * .23;
    const l = cx - w / 2, r = cx + w / 2, t = cy - h / 2, b = cy + h / 2;
    return { kind: 'polygon', points: [
      { x: l + edge, y: t }, { x: r - edge, y: t }, { x: r, y: t + edge }, { x: r, y: b - edge },
      { x: r - edge, y: b }, { x: l + edge, y: b }, { x: l, y: b - edge }, { x: l, y: t + edge },
    ] };
  }
  return { kind: 'rect', cx, cy, w, h };
}

function footprintRect(width: number, depth: number, origin: FootprintOrigin): GeometryShape {
  return groundBaseShape({ width, depth }, origin === 'front' ? 0 : origin === 'back' ? depth : depth / 2);
}

/** 朝向的反方向：坐在座位上的人面向 seatFacing，走近座位的人从反方向来 */
const OPPOSITE: Readonly<Record<FacingDir, FacingDir>> = { up: 'down', down: 'up', left: 'right', right: 'left' };

export interface BenchDefOptions {
  readonly defId: string;
  readonly assetId?: string;
  /** 长椅全长（世界单位，局部 x 方向），默认 100 */
  readonly length?: number;
  /** 座面进深（局部 y 方向），默认 14 */
  readonly depth?: number;
  /** 座位数（每个座位一个 seat 锚点，沿长度均分），默认 3 */
  readonly seats?: number;
  /** 坐着的人面向哪里，默认 'down'（靠墙摆、面向房间） */
  readonly seatFacing?: FacingDir;
  /** 从哪一侧走近座位（默认 = seatFacing，坐着的人面向的那一侧是敞开的）；走向它的人面向反面 */
  readonly approachFrom?: FacingDir;
  readonly group?: string;
  readonly blocks?: readonly string[];
  /** 实例原点：默认 'front'（座面前沿中点，占地在原点上方） */
  readonly origin?: FootprintOrigin;
  /** 接近点离座面边沿多远，默认 32（一个身位再站得下） */
  readonly approachDistance?: number;
  readonly depthOffset?: number;
}

/** Centres on the usable plank, excluding the end posts. */
export function benchSeatOffsets(length: number, count: number, endInset = 0): number[] {
  const span = length - endInset * 2;
  return Array.from({ length: count }, (_, i) => -span / 2 + ((i + .5) * span) / count);
}

/**
 * 共用长椅模板（57 号 §3.3「长椅：共享bench模板，尺寸变体；每个实例独立，不把三张椅连成一个障碍」）：
 * 一条 solid 座面 + 每个座位一个 seat 锚点（id seat_1..n， reservation 用）+ 一个 approach 锚点（在敞开的那一侧：
 * 默认座面下方 (0, 32)、走向它的人面向 up，和小屋餐椅的 approach 同一个约定）。
 * 座位之间的真实通路由实例间距决定——三张长椅就是三个实例，不是一个定义里连成一排。
 */
export function createBenchDef(opts: BenchDefOptions): GeometryDef {
  const length = opts.length ?? 100;
  const depth = opts.depth ?? 14;
  const seats = opts.seats ?? 3;
  const origin = opts.origin ?? 'front';
  const seatFacing = opts.seatFacing ?? 'down';
  const approachFrom = opts.approachFrom ?? seatFacing;
  const approachDistance = opts.approachDistance ?? 32;
  const body = footprintRect(length, depth, origin);
  const cy = origin === 'front' ? -depth / 2 : origin === 'back' ? depth / 2 : 0;
  const topY = cy - depth / 2;
  const bottomY = cy + depth / 2;
  const anchors: LocalAnchor[] = [];
  for (const [i, x] of benchSeatOffsets(length, seats).entries()) {
    anchors.push({ id: `seat_${i + 1}`, kind: 'seat', point: { x, y: cy }, facing: seatFacing });
  }
  const approach = { x: 0, y: cy };
  if (approachFrom === 'up') approach.y = topY - approachDistance;
  else if (approachFrom === 'down') approach.y = bottomY + approachDistance;
  else if (approachFrom === 'left') approach.x = -length / 2 - approachDistance;
  else approach.x = length / 2 + approachDistance;
  // 走向座位的人背对来路、面向座面
  anchors.push({ id: 'approach', kind: 'approach', point: approach, facing: OPPOSITE[approachFrom] });
  return {
    defId: opts.defId,
    assetId: opts.assetId ?? `fixture_bench_${Math.round(length)}x${Math.round(depth)}`,
    origin: 'ground-anchor',
    colliders: [
      { id: 'seat_body', mode: 'solid', shape: body, group: opts.group ?? 'furniture', blocks: opts.blocks ?? ACTOR_BLOCKERS },
    ],
    placement: [body],
    anchors,
    depthOffset: opts.depthOffset ?? 0,
  };
}

export interface FixtureDefOptions {
  readonly defId: string;
  readonly assetId?: string;
  /** 占地宽 / 深（世界单位，局部 x / y 方向） */
  readonly width: number;
  readonly depth: number;
  /** 实例原点：默认 'center'（和各场景现在的世界矩形一致：实例点 = 矩形中心） */
  readonly origin?: FootprintOrigin;
  readonly group?: string;
  readonly blocks?: readonly string[];
  /** 主体部件的 mode，默认 'solid'；'none' / 'trigger' 必须给 nonSolidReason */
  readonly mode?: ColliderMode;
  readonly nonSolidReason?: string;
  readonly anchors?: readonly LocalAnchor[];
  /** 复合设施的额外部件（台面小件 trigger、侧板 solid、开门后停用的门叶……）；id 不能和 'body' 重 */
  readonly extraParts?: readonly ColliderPart[];
  readonly depthOffset?: number;
  readonly variants?: readonly GeometryPoseVariant[];
}

/**
 * 共用设施模板：一块矩形占地（货架 / 冷柜 / 闸机 / 收银台 / 柜台 / 售票台 / 美容椅 / 洗头台……）+ 调用方给的站位 / 服务位 /
 * 队列锚点，可选的复合部件和姿态 / 状态变体。主题差异只换 assetId；柜台上的小件按 'none' / 'trigger' 另登记，不扩大阻挡。
 */
export function createFixtureDef(opts: FixtureDefOptions): GeometryDef {
  const origin = opts.origin ?? 'center';
  const mode = opts.mode ?? 'solid';
  const body = footprintRect(opts.width, opts.depth, origin);
  return {
    defId: opts.defId,
    assetId: opts.assetId ?? `fixture_${opts.defId}`,
    origin: 'ground-anchor',
    colliders: [
      { id: 'body', mode, shape: body, group: opts.group ?? 'fixture', blocks: opts.blocks ?? ACTOR_BLOCKERS },
      ...(opts.extraParts ?? []),
    ],
    placement: mode === 'none' ? [] : [body],
    anchors: [...(opts.anchors ?? [])],
    depthOffset: opts.depthOffset ?? 0,
    nonSolidReason: opts.nonSolidReason,
    variants: opts.variants,
  };
}

export interface EntitySpawn {
  readonly instanceId: string;
  readonly mapId: string;
  readonly x: number;
  readonly y: number;
  /** 顺时针角度（四向家具用 decodeFourWayRotation 把 0..3 的索引转成角度） */
  readonly rotation?: number;
  readonly scaleX?: number;
  readonly scaleY?: number;
  readonly location?: GeometryInstance['location'];
  readonly state?: GeometryInstance['state'];
}

/**
 * 按定义摆一个实例：注册表里还没有这个定义就登记（已有同 id 的定义不覆盖——第一次登记的生效，工厂是确定性的，
 * 重复登记结果一样），然后 registerInstance（实例 id 重复会直接报错）。返回解析好的世界几何。
 */
export function spawnEntity(registry: EntityGeometryRegistry, def: GeometryDef, spawn: EntitySpawn): ResolvedEntityGeometry {
  if (!registry.resolveDefinition(def.defId)) registry.registerDefinition(def);
  return registry.registerInstance({
    instanceId: spawn.instanceId,
    defId: def.defId,
    mapId: spawn.mapId,
    transform: {
      x: spawn.x,
      y: spawn.y,
      rotation: spawn.rotation ?? 0,
      scaleX: spawn.scaleX ?? 1,
      scaleY: spawn.scaleY ?? 1,
    },
    location: spawn.location,
    state: spawn.state,
  });
}

export interface EntityAuditReport {
  readonly totalDefs: number;
  readonly errors: readonly string[];
  readonly duplicateDefIds: readonly string[];
}

export function auditWorldEntityDefs(defs: readonly GeometryDef[] = WORLD_ENTITY_DEFS): EntityAuditReport {
  const seen = new Set<string>();
  const duplicateDefIds: string[] = [];
  const errors: string[] = [];
  for (const d of defs) {
    if (seen.has(d.defId)) duplicateDefIds.push(d.defId);
    seen.add(d.defId);
    errors.push(...validateGeometryDef(d));
  }
  return { totalDefs: defs.length, errors, duplicateDefIds };
}

/**
 * 57 号 M3：将场景矩形障碍批量注册为显式局部实体实例（统一供 sweepMove 精确碰撞消费）。
 * 返回每个矩形注册出来的实例 id（和 rects 一一对应，实例 id 是 `${mapId}:${id}:${下标}`）——
 * 调用方要按「哪块设施」找到它的实体时用（小屋的表面拥有者 → 实体，见 homeOwnerInstanceIds）。
 */
export function registerWorldRectEntities(
  registry: EntityGeometryRegistry,
  mapId: string,
  rects: readonly { readonly id?: string; readonly x: number; readonly y: number; readonly width: number; readonly height: number }[],
): readonly string[] {
  const instanceIds: string[] = [];
  rects.forEach((r, idx) => {
    const id = r.id ?? `${mapId}_solid_${idx}`;
    const defId = `${mapId}_def_${id}`;
    registry.registerDefinition({
      defId,
      assetId: `fixture_${id}`,
      origin: 'ground-anchor',
      colliders: [
        {
          id: 'body',
          mode: 'solid',
          shape: { kind: 'rect', cx: 0, cy: 0, w: Math.max(1, r.width), h: Math.max(1, r.height) },
          group: 'fixture',
          blocks: ['player', 'npc', 'pet'],
        },
      ],
      placement: [{ kind: 'rect', cx: 0, cy: 0, w: Math.max(1, r.width), h: Math.max(1, r.height) }],
      anchors: [],
      depthOffset: 0,
    });
    registry.registerInstance({
      instanceId: `${mapId}:${id}:${idx}`,
      defId,
      mapId,
      transform: {
        x: r.x + r.width / 2,
        y: r.y + r.height / 2,
        rotation: 0,
        scaleX: 1,
        scaleY: 1,
      },
    });
    instanceIds.push(`${mapId}:${id}:${idx}`);
  });
  return instanceIds;
}
