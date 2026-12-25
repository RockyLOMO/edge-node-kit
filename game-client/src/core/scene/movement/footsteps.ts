/**
 * 47 号 §6：公共脚印采样（纯逻辑，零 DOM 依赖）。
 *
 * - 脚印只来自「真实连续走过的世界位移」：每累计一个步距落一枚，沿实际走过的线段插值，
 *   左右脚交替并沿法线偏移，rotation 来自这一段的切线；不是按动画相位或帧数假造；
 * - 采样器不知道任何场景：场景只告诉它「这一帧从上一帧位置走到了哪里、脚下是什么材质、是什么物种」；
 * - 传送 / 瞬移 / 读档 / 门户 / 离线重同步（单帧位移超过 TELEPORT_DISTANCE）会重置步距基线，不补历史；
 * - 每帧每 actor 最多 2 枚：低帧率走过的长线段按真实距离补点，超出预算的旧印直接丢弃，不留到下一帧补。
 *
 * 每 actor 的上限、寿命、颜色由 ui/scene/footprintLayer.ts 按材质执行；这里只负责「在哪里落印」。
 * 49 号 §5.1：采样器同时是人物步态相位的唯一来源（gaitCyclePhase），腿脚画面与脚印共用。
 */
import type { Content } from '../../content';
import type { Outfit } from '../../types';
import type { Vec2 } from '../../home/roomNav';
import type { ResolvedCollider } from '../navigation/entityGeometry';
import { circleVsShape } from '../navigation/collision';
import { GAIT_SPECS, type GaitKind } from './gait';

export type FootprintSurface = 'home_wood' | 'indoor_tile' | 'grass' | 'paving' | 'sand' | 'water' | 'none';

export type FootprintKind = 'human_bare' | 'human_sock' | 'human_shoe' | 'cat' | 'dog' | 'rabbit' | 'duck';

export interface SurfaceRule {
  /** 每个 actor 同时保留的脚印上限 */
  readonly maxPerActor: number;
  readonly lifetimeMs: number;
  readonly opacity: number;
  readonly color: string;
}

/** 47 号 §6.1 的材质表：家里木地板 / 室内瓷砖 1 枚，草地 3 枚，硬地 1 枚；水面 / 空中 / 乘车 / 坐卧为 0 */
export const FOOTPRINT_SURFACES: Readonly<Record<FootprintSurface, SurfaceRule>> = {
  home_wood: { maxPerActor: 1, lifetimeMs: 500, opacity: 0.18, color: '#7B6C63' },
  indoor_tile: { maxPerActor: 1, lifetimeMs: 500, opacity: 0.18, color: '#7B6C63' },
  grass: { maxPerActor: 3, lifetimeMs: 1100, opacity: 0.3, color: '#507C48' },
  paving: { maxPerActor: 1, lifetimeMs: 550, opacity: 0.15, color: '#6E7069' },
  sand: { maxPerActor: 3, lifetimeMs: 1200, opacity: 0.3, color: '#A48460' },
  water: { maxPerActor: 0, lifetimeMs: 0, opacity: 0, color: '#000000' },
  none: { maxPerActor: 0, lifetimeMs: 0, opacity: 0, color: '#000000' },
};

/** 49↔50 联动：户外地表积雪 S ≥ 15 时，脚印切为浅冷灰蓝雪地压痕色（只换颜色，不改 1 / 3 枚上限与淡出） */
export const FOOTPRINT_SNOW_THRESHOLD = 15;
export const FOOTPRINT_SNOW_COLOR = '#93ADC8';

export function footprintFillColor(surface: FootprintSurface, snow = false): string {
  return snow ? FOOTPRINT_SNOW_COLOR : FOOTPRINT_SURFACES[surface].color;
}

export interface FootprintShape {
  /** 世界单位：脚印宽 × 长 */
  readonly w: number;
  readonly h: number;
  /** 步距（世界单位）：连续走过这么远落一枚 */
  readonly stride: number;
  /** 左右脚沿行走方向法线的偏移；兔子的一组并排双足印为 0 */
  readonly lateral: number;
  /** 一枚脚印实体里有几只脚（兔子前后足成对落点，仍计为 1 枚） */
  readonly pair: boolean;
}

/** 尺寸按当前世界角色尺度（人物约 106 世界单位高）给出 */
export const FOOTPRINT_SHAPES: Readonly<Record<FootprintKind, FootprintShape>> = {
  human_bare: { w: 7, h: 10, stride: GAIT_SPECS.walk.stride, lateral: 6, pair: false },
  human_sock: { w: 7, h: 10, stride: GAIT_SPECS.walk.stride, lateral: 6, pair: false },
  human_shoe: { w: 8, h: 11, stride: GAIT_SPECS.walk.stride, lateral: 6, pair: false },
  cat: { w: 5, h: 5, stride: 15, lateral: 3, pair: false },
  dog: { w: 6, h: 6, stride: 18, lateral: 4, pair: false },
  // 兔子：一次跳跃的前后足成对落点算一枚，不占草地 3 枚里的两枚
  rabbit: { w: 10, h: 11, stride: 22, lateral: 0, pair: true },
  duck: { w: 6, h: 7, stride: 13, lateral: 4, pair: false },
};

/** 人物脚印按真实鞋袜状态：穿鞋 → 鞋底印；没穿鞋只穿袜 → 袜印；两者都没有 → 裸足印 */
export function humanFootprintKind(hasShoes: boolean, hasSocks: boolean): FootprintKind {
  return hasShoes ? 'human_shoe' : hasSocks ? 'human_sock' : 'human_bare';
}

export function humanFootprintKindOf(
  outfit: Partial<Pick<Outfit, 'shoes' | 'socks'>> | null | undefined,
  content: Pick<Content, 'item'>,
): FootprintKind {
  const shoes = content.item(outfit?.shoes ?? '');
  const socks = content.item(outfit?.socks ?? '');
  return humanFootprintKind(Boolean(shoes && !shoes.none), Boolean(socks && !socks.none));
}

/** 单帧位移超过这个距离视为不连续（瞬移 / 门户 / 读档 / 离线重同步）：重置基线，不产印 */
export const TELEPORT_DISTANCE = 160;

/** 每帧每 actor 最多生成的脚印数 */
export const MAX_FOOTPRINTS_PER_FRAME = 2;

export type ContactLimbId = 'L' | 'R' | 'FL' | 'FR' | 'HL' | 'HR';
export type ContactKind = 'ground' | 'water' | 'air';

export interface MotionContactEvent {
  readonly actorKey: string;
  readonly epoch: number;
  readonly seq: number;
  readonly limbId: ContactLimbId;
  readonly kind: FootprintKind;
  readonly surface: FootprintSurface;
  readonly contactKind: ContactKind;
  readonly phase: number;
  readonly x: number;
  readonly y: number;
  readonly rotDeg: number;
  readonly side: 1 | -1;
}

export interface FootprintSample {
  readonly actorKey?: string;
  readonly epoch?: number;
  readonly seq?: number;
  readonly limbId?: ContactLimbId;
  readonly phase?: number;
  readonly kind: FootprintKind;
  readonly surface: FootprintSurface;
  readonly x: number;
  readonly y: number;
  /** 度：脚印美术的脚尖朝本地 -Y，rotate(rotDeg) 后朝行走方向 */
  readonly rotDeg: number;
  /** +1 / -1：左右脚（美术左右不对称，渲染时水平镜像） */
  readonly side: 1 | -1;
}

export interface FootstepSampler {
  /** 自上一枚脚印以来走过的距离 */
  acc: number;
  lastX: number;
  lastY: number;
  side: 1 | -1;
  has: boolean;
}

export function createFootstepSampler(): FootstepSampler {
  return { acc: 0, lastX: 0, lastY: 0, side: 1, has: false };
}

/** 把基线放到当前位置：接下来只从这一点开始累计（回到可见、刚落地、材质切换时用） */
export function resetFootstepSampler(s: FootstepSampler, x: number, y: number): void {
  s.acc = 0;
  s.lastX = x;
  s.lastY = y;
  s.has = true;
}

/**
 * 49 号 §5.1：步态决定步距——走 24、跑 34、蹦跳 26；动物用各自物种的步距。
 * 人物的腿脚画面和这里的脚印读同一个相位（gaitCyclePhase），落脚和印一一对应。
 */
export function footprintStride(kind: FootprintKind, gait?: GaitKind): number {
  if (kind === 'human_bare' || kind === 'human_sock' || kind === 'human_shoe') return gait ? GAIT_SPECS[gait].stride : FOOTPRINT_SHAPES.human_shoe.stride;
  return FOOTPRINT_SHAPES[kind].stride;
}

/**
 * 采样器当前的步态周期相位 0..1（一个周期 = 两步）：刚落地的脚在它的落地相位上，再按走过的距离推进。
 * side +1 = 画面里的 a 脚（正面画布左 / 侧面近侧），在 0.5 落地；−1 = b 脚，在 0 落地。
 */
export function gaitCyclePhase(s: FootstepSampler, stride: number): number {
  if (!s.has || stride <= 0) return 0;
  const t = s.acc / (2 * stride);
  return (s.side === 1 ? 0.5 : 0) + t - Math.floor((s.side === 1 ? 0.5 : 0) + t);
}

/**
 * 推进一段真实位移并返回这一帧应该落下的脚印（按落印先后排序）。
 * 不连续边界（瞬移、第一次调用）只更新基线；不产印的材质也只更新基线。
 * trace 是这一帧依次经过的路径点（转弯处）：脚印沿「起点 → 路径点 → 终点」插值，不按帧首尾的直线切角。
 */
export function advanceFootstepSampler(
  s: FootstepSampler,
  toX: number,
  toY: number,
  kind: FootprintKind,
  surface: FootprintSurface,
  maxPerFrame: number = MAX_FOOTPRINTS_PER_FRAME,
  stride: number = FOOTPRINT_SHAPES[kind].stride,
  trace?: readonly Vec2[],
): FootprintSample[] {
  if (!s.has) {
    resetFootstepSampler(s, toX, toY);
    return [];
  }
  const startX = s.lastX;
  const startY = s.lastY;
  let dist = Math.hypot(toX - startX, toY - startY);
  let segs: [Vec2, Vec2, number][] | null = null;
  if (trace && trace.length) {
    segs = [];
    dist = 0;
    let px = startX;
    let py = startY;
    for (let i = 0; i <= trace.length; i++) {
      const pt = i < trace.length ? trace[i] : { x: toX, y: toY };
      const len = Math.hypot(pt.x - px, pt.y - py);
      if (len > 1e-6) {
        segs.push([{ x: px, y: py }, pt, len]);
        dist += len;
      }
      px = pt.x;
      py = pt.y;
    }
  }
  if (dist < 1e-6) return [];
  if (dist > TELEPORT_DISTANCE) {
    resetFootstepSampler(s, toX, toY);
    return [];
  }
  s.lastX = toX;
  s.lastY = toY;
  if (surface === 'none' || maxPerFrame <= 0) {
    s.acc = 0;
    return [];
  }
  s.acc += dist;
  const ux = segs ? 0 : (toX - startX) / dist;
  const uy = segs ? 0 : (toY - startY) / dist;
  // 屏幕坐标（y 向下）里 n = (−uy, ux) 一侧的脚是 a（side +1）
  const out: FootprintSample[] = [];
  while (s.acc >= stride) {
    s.acc -= stride;
    s.side = s.side === 1 ? -1 : 1;
    const back = s.acc; // 这枚脚印落在终点往回 back 的位置
    let x = toX - ux * back;
    let y = toY - uy * back;
    let tx = ux;
    let ty = uy;
    if (segs) {
      let remain = dist - back;
      for (const [a, b, len] of segs) {
        if (remain <= len) {
          const k = remain / len;
          x = a.x + (b.x - a.x) * k;
          y = a.y + (b.y - a.y) * k;
          tx = (b.x - a.x) / len;
          ty = (b.y - a.y) / len;
          break;
        }
        remain -= len;
      }
    }
    const nx = -ty;
    const ny = tx;
    const rotDeg = (Math.atan2(tx, -ty) * 180) / Math.PI;
    out.push({
      kind,
      surface,
      x: x + nx * FOOTPRINT_SHAPES[kind].lateral * s.side,
      y: y + ny * FOOTPRINT_SHAPES[kind].lateral * s.side,
      rotDeg,
      side: s.side,
    });
    if (out.length > maxPerFrame) out.shift();
  }
  if (out.length >= maxPerFrame && s.acc >= stride) s.acc = 0; // 超预算：丢弃过时视觉印，不留到下一帧补
  // 防止极端低帧率下 acc 永远追不上
  if (s.acc > stride * 2) s.acc = 0;
  return out;
}

// ───────────────────── 57 号 §4.1（C11）：落脚点的合法性 ─────────────────────

/** 一枚脚印为什么被压下不画（可审计） */
export type FootprintSuppressReason = 'collider' | 'water' | 'off_floor';

/** 这一刻全场的脚印压制计数（按原因），给测试和调试图层读；和 collisionCounters 一样是只读计数的可变对象 */
export const footprintSuppression: Record<FootprintSuppressReason, number> = { collider: 0, water: 0, off_floor: 0 };

export function resetFootprintSuppression(): void {
  footprintSuppression.collider = 0;
  footprintSuppression.water = 0;
  footprintSuppression.off_floor = 0;
}

/** 一个落脚点合不合法：返回 null = 能落；否则是不能落的原因 */
export type FootprintLandingRule = (pt: Vec2, kind: FootprintKind) => FootprintSuppressReason | null;

export interface FootprintLandingOptions {
  /** 此刻会挡这一层角色的实体碰撞体（注册表 queryMapColliders 的结果；按几何版本缓存，不要每帧全量重取） */
  readonly colliders: () => readonly ResolvedCollider[];
  /** 只要会挡这些层的碰撞体（默认 player / npc / pet 全算） */
  readonly layers?: readonly string[];
  /** 水面策略：这点是不是没授权的开放水面（泳池里走的人、没下水的宠物不能把脚印印进水里） */
  readonly water?: (pt: Vec2) => boolean;
  /** 地板范围（世界坐标，含）；出了这个范围的印不画（墙里、围栏外） */
  readonly floor?: { readonly minX: number; readonly minY: number; readonly maxX: number; readonly maxY: number };
}

/**
 * 落脚点合法性规则（纯函数）：一枚脚印的中心带着它自己的一半宽（FOOTPRINT_SHAPES[kind].w / 2）当半径——
 * - 压进任何 solid 碰撞体（桌腿、墙、家具）就不落（57 号 C11「不能印入桌腿 / 墙」）：沿桌沿滑过去时脚的外沿本来就离桌腿
 *   不到一个脚宽，这种印照常落；只有真的踩进实体里的那一枚才压下；
 * - 落在未授权的水面上不落（鸭子游泳本来就不产印，这里管的是「脚点在岸上、ahead 的那一枚落进水里」）；
 * - 出了地板范围不落。
 * 只压下不合法的那一枚，不裁掉根节点前方的印迹（C11「不得单纯裁掉所有根节点前方印迹」）；每次压下都记进 footprintSuppression。
 */
export function footprintLandingRule(opts: FootprintLandingOptions): FootprintLandingRule {
  const layers = opts.layers ?? ['player', 'npc', 'pet'];
  return (pt: Vec2, kind: FootprintKind): FootprintSuppressReason | null => {
    if (opts.floor && (pt.x < opts.floor.minX || pt.x > opts.floor.maxX || pt.y < opts.floor.minY || pt.y > opts.floor.maxY)) {
      return 'off_floor';
    }
    const r = FOOTPRINT_SHAPES[kind].w / 2;
    for (const c of opts.colliders()) {
      if (c.mode !== 'solid') continue;
      if (!c.blocks.includes('*') && !c.blocks.some((layer) => layers.includes(layer))) continue;
      const b = c.aabb;
      if (pt.x + r < b.minX || pt.x - r > b.maxX || pt.y + r < b.minY || pt.y - r > b.maxY) continue;
      // 相切不算：脚的外沿正好贴着实体边沿的那一枚照样落
      if (circleVsShape(pt, r, c.shape).depth > 0.05) return 'collider';
    }
    if (opts.water?.(pt)) return 'water';
    return null;
  };
}
