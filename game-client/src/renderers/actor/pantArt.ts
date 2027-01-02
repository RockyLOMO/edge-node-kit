/**
 * 连续裤筒 SVG 片段生成（纯函数、零 DOM）：
 * character.ts 用它输出静止态 .rig-pants 子节点；ActorGaitRig 每帧调用同一组函数按当前髋（.rig-shin 局部坐标）重写 d / transform。
 * 所有裤筒样式共享同一条 hip→knee→hem 折线，膝盖是折线顶点 + round join，彻底消除两节裤筒在膝盖处的拼接痕。
 */
import {
  computePantPoints,
  offsetPantSpine,
  pantDirAngleDeg,
  pantSliceD,
  pantSpineD,
  pantTranslateRotate,
  pointAlongPant,
  type LegLocalRest,
  type PantGeomSpec,
  type PantPt,
} from '../../core/scene/actor/pantGeometry';
import { mixGarmentHex, starPath } from './clothingArt';
import { svgUid } from '../uid';
import type { LegTubeSpec } from './clothing';

export interface PantRuntimeParams extends PantGeomSpec {
  readonly outer: -1 | 1;
  readonly cuffHeight: number;
  /** 正背面踝点抬过膝盖时，裤口直接跟随踝点，隐藏折回腿后的布片。 */
  readonly raisedAnkle?: PantPt;
  readonly minHemY?: number;
  readonly blend?: number;
}

export interface PantArtStyle {
  /** 普通椅坐复用同一套轮廓和饰片，侧面横向大腿另收圆臀端。 */
  readonly seated?: 'side' | 'front' | 'back';
  readonly garmentId: string;
  readonly limb: string;
  readonly fill: string;
  readonly stroke: string;
  readonly strokeWidth: number;
  readonly width: number;
  readonly stripe?: string;
  readonly seam?: string;
  readonly crease?: string;
  readonly check?: string;
  readonly print?: string;
  readonly cuff?: LegTubeSpec['cuff'];
  readonly colorblock?: string;
  readonly gather?: boolean;
  readonly opening?: string;
  readonly pocketFill?: string;
  /** 面料的阴影色，仅作为远侧腿细节的过渡色。 */
  readonly edge?: string;
  /** 侧面远侧裤腿的明暗主色（比主色略深），用来区分前后两条腿，避免同色拉成一片裙摆 */
  readonly farFill?: string;
}

const f = (v: number): string => String(Math.round(v * 20) / 20);

export function pantHemInset(width: number, cuffHeight: number, tucked: boolean): number {
  // 外露翻边将裤脚往上卷，最多收至内芯平头之前；塞靴的裤脚不外翻。
  return Math.min(width * .47, width * .22 + (tucked ? 0 : cuffHeight * .6));
}

/** 外轮廓片可见平口中心：长裤收在脚踝鞋领上方（不探到鞋底地面线以下），短裤就在 cover 对应裤脚点 */
function pantHemBottom(c: ReturnType<typeof computePantPoints>, p: PantRuntimeParams): PantPt {
  if (p.raisedAnkle) return p.raisedAnkle;
  const inset = p.kind === 'shorts' ? 0 : pantHemInset(p.width, p.cuffHeight, (p.hemWidth ?? p.width) < p.width);
  const tip = { x: c.hemTip.x - c.hemDir.x * inset, y: c.hemTip.y - c.hemDir.y * inset };
  if (p.minHemY !== undefined && p.minHemY > tip.y) {
    const extra = (p.minHemY - tip.y) * (p.blend ?? 1);
    tip.x += c.hemDir.x / c.hemDir.y * extra;
    tip.y += extra;
  }
  return tip;
}

/** 纯函数读取当前参数下的裤脚平口中心（局部坐标），供公共裤型参数求解器复用同一平口公式 */
export function pantHemBottomPoint(hip: PantPt, rest: LegLocalRest, p: PantRuntimeParams): PantPt {
  return pantHemBottom(computePantPoints(hip, rest, p), p);
}

const between = (a: PantPt, b: PantPt, t: number): PantPt => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });

/** 直立保留原斜接，屈膝约 23° 到 43° 时由交点连续展开圆角。 */
function kneeEdge(start: PantPt, end: PantPt, k: PantPt, tn: PantPt, hn: PantPt, radius: number, side: number, cosHalf: number, reach: number): PantPt[] {
  const d = side * radius / (2 * cosHalf * cosHalf);
  const joint = { x: k.x + (tn.x + hn.x) * d, y: k.y + (tn.y + hn.y) * d };
  if (cosHalf >= .98) return [start, joint, end];
  const round = Math.min(1, (.98 - cosHalf) / .05);
  const sinHalf = Math.sqrt(1 - cosHalf * cosHalf);
  if (side * (tn.x * hn.y - tn.y * hn.x) < 0) {
    const a = between(joint, { x: k.x + side * tn.x * radius, y: k.y + side * tn.y * radius }, round);
    const b = between(joint, { x: k.x + side * hn.x * radius, y: k.y + side * hn.y * radius }, round);
    // 圆弧的三次贝塞尔近似，控制柄沿大腿和小腿方向，长度为 4r/3 × tan(转角/4)。
    const h = round * 4 / 3 * radius * sinHalf / (1 + cosHalf);
    return [start, a, { x: a.x + tn.y * h, y: a.y - tn.x * h },
      { x: b.x - hn.y * h, y: b.y + hn.x * h }, b, end];
  }
  // 两条内缝延长线的交点一旦越过裤口，直接相连，避免缝线在鞋帮前回折成刺。
  const run = radius * sinHalf / cosHalf;
  const flat = round * Math.max(0, Math.min(1, 1 - (reach - run) / radius));
  const corner = between(joint, between(start, end, .5), flat);
  const top = between(start, corner, flat * .65);
  return [top, between(top, corner, 1 - .28 * round), corner, corner, between(end, corner, 1 - .28 * round), end];
}

/** 短裤 4 点，长裤直立 6 点、弯膝 12 点。两侧点列对称，正中两点始终是裤口。 */
function silhouettePoints(c: ReturnType<typeof computePantPoints>, p: PantRuntimeParams): PantPt[] {
  const s = c.spine[0]!;
  const tip = pantHemBottom(c, p);
  const wTop = Math.max(p.width, p.topWidth ?? p.width) / 2;
  const wHem = (p.hemWidth ?? p.width) / 2;
  if (p.kind === 'shorts') {
    const u = c.hemDir;
    const nx = -u.y;
    const ny = u.x;
    return [
      { x: s.x + nx * wTop, y: s.y + ny * wTop },
      { x: tip.x + nx * wHem, y: tip.y + ny * wHem },
      { x: tip.x - nx * wHem, y: tip.y - ny * wHem },
      { x: s.x - nx * wTop, y: s.y - ny * wTop },
    ];
  }
  const k = c.spine[1]!;
  if (p.raisedAnkle) {
    // 踝高过膝时，小腿投影倒置。裤腰仍由真实髋点决定，折在背后的膝点不能截断正面裤片。
    // 塞靴腿抬高时，髋下大腿段保持 wTop 完整裤宽，至中段再向靴口收窄，避免腰臀片下缘出现捏细台阶。
    const dx = tip.x - k.x, dy = tip.y - k.y;
    const span = Math.hypot(dx, dy) || 1;
    const offset = (pt: PantPt, width: number) => ({ x: pt.x - dy * width / span, y: pt.y + dx * width / span });
    const waist = offset(s, wTop), hem = offset(tip, wHem);
    const opposite = offset(s, -wTop), otherHem = offset(tip, -wHem);
    const midPt = between(s, tip, .5);
    return [waist, offset(midPt, wTop), hem, otherHem, offset(midPt, -wTop), opposite];
  }
  const tdx = k.x - s.x;
  const tdy = k.y - s.y;
  const tl = Math.hypot(tdx, tdy) || 1;
  const hn = { x: -c.hemDir.y, y: c.hemDir.x };
  // 塞靴时从膝下才明显收口，避免裤管从大腿根就开始过度收窄。
  const wK = wTop * .8 + wHem * .2;
  // 抬膝经过镜头视线时，大腿投影会反向且整段藏进小腿宽度。此时以膝顶接腰，
  // 沿用小腿左右侧，避免同一条裤管的两条侧缝交叉。髋膝踝脊柱不变。
  const folded = tdx * c.hemDir.x + tdy * c.hemDir.y < 0 && Math.abs(tdx * hn.x + tdy * hn.y) < wK;
  const tn = folded ? hn : { x: -tdy / tl, y: tdx / tl };
  const top = folded ? { x: k.x - c.hemDir.x * p.topExtend, y: k.y - c.hemDir.y * p.topExtend } : s;
  const cosHalf = Math.hypot(tn.x + hn.x, tn.y + hn.y) * .5;
  const reach = Math.min(tl, Math.hypot(tip.x - k.x, tip.y - k.y));
  const edge = (side: number) => {
    const start = { x: top.x + side * tn.x * wTop, y: top.y + side * tn.y * wTop };
    const end = { x: tip.x + side * c.hemEdge.x * wHem, y: tip.y + side * c.hemEdge.y * wHem };
    return kneeEdge(start, end, k, tn, hn, wK, side, cosHalf, reach);
  };
  return edge(1).concat(edge(-1).reverse());
}

/** 纯函数读取当前参数下的裤筒可见外轮廓点列（局部坐标），供公共腰臀-大腿衔接层复用同一轮廓 */
export function pantSilhouettePoints(hip: PantPt, rest: LegLocalRest, p: PantRuntimeParams): readonly PantPt[] {
  return silhouettePoints(computePantPoints(hip, rest, p), p);
}

export type FrontHipPocketsKind = 'five_pocket' | 'slant' | 'patch' | 'none';

export interface FrontHipLayout {
  readonly top: number;
  readonly bottom: number;
  readonly r: number;
  readonly topLeft: number;
  readonly topRight: number;
  readonly bottomLeft: number;
  readonly bottomRight: number;
  /** 塞靴等上段微收窄时，左侧/右侧从垂直转斜的衔接高度（默认 top + r） */
  readonly leftKneeY?: number;
  readonly rightKneeY?: number;
  readonly innerLeft: number;
  readonly innerRight: number;
  readonly pockets?: FrontHipPocketsKind;
  readonly view?: 'front' | 'back';
}

export interface FrontHipPaths {
  readonly fillD: string;
  readonly strokeD: string;
  readonly foldsD: string;
  readonly bandD: string;
  readonly pocketsD: string;
  readonly pelvisMid: number;
}

const h1 = (v: number): string => String(Math.round(v * 10) / 10);

/** 正/背面骨盆腰臀片公共几何（character.ts 静止态与 ActorGaitRig 步态帧共用同一套路径公式）。
 * 静止态 topLeft===bottomLeft、topRight===bottomRight 且 innerLeft/innerRight 对称时，与既有 SVG 逐字一致。 */
export function frontHipGeometry(l: FrontHipLayout): FrontHipPaths {
  const top = l.top;
  const bottom = l.bottom;
  const topLeft = l.topLeft;
  const topRight = l.topRight;
  const bottomLeft = l.bottomLeft;
  const bottomRight = l.bottomRight;
  const r = Math.min(l.r, Math.max(2, (topRight - topLeft) / 2 - 1));
  const pelvisMid = (topLeft + topRight) / 2;
  const innerMid = (l.innerLeft + l.innerRight) / 2;
  const inL = Math.min(l.innerLeft, innerMid);
  const inR = Math.max(l.innerRight, innerMid);
  const gapL = Math.max(0, innerMid - inL);
  const gapR = Math.max(0, inR - innerMid);
  const bendL = gapL * .62;
  const bendR = gapR * .62;
  const seam = `Q${h1(innerMid + bendR)} ${h1(bottom - 7)} ${h1(innerMid)} ${h1(bottom - 9)} Q${h1(innerMid - bendL)} ${h1(bottom - 7)} ${h1(inL)} ${h1(bottom)}`;
  const foldsD = `M${h1(innerMid - 1.5)} ${h1(bottom - 10)} q-6 -4 -14 -3 q8 -3 14 3 M${h1(innerMid + 1.5)} ${h1(bottom - 10)} q6 -4 14 -3 q-8 -3 -14 3`;
  const waist = `Q${h1(topLeft)} ${top} ${h1(topLeft + r)} ${top} H${h1(topRight - r)} Q${h1(topRight)} ${top} ${h1(topRight)} ${top + r}`;
  const clampY = (y: number | undefined): number => Math.max(top + r, Math.min(bottom - 1, y ?? top + r));
  const leftTurn = clampY(l.leftKneeY);
  const rightTurn = clampY(l.rightKneeY);
  const leftSeg = Math.abs(topLeft - bottomLeft) < 0.05
    ? `V${h1(top + r)}`
    : leftTurn > top + r + 0.5
      ? `L${h1(topLeft)} ${h1(leftTurn)} V${h1(top + r)}`
      : `L${h1(topLeft)} ${h1(top + r)}`;
  const rightSeg = Math.abs(topRight - bottomRight) < 0.05
    ? `V${h1(bottom)}`
    : rightTurn > top + r + 0.5
      ? `V${h1(rightTurn)} L${h1(bottomRight)} ${h1(bottom)}`
      : `L${h1(bottomRight)} ${h1(bottom)}`;
  const shell = `M${h1(bottomLeft)} ${h1(bottom)} ${leftSeg} ${waist} ${rightSeg}`;
  const bandTop = top + 3;
  const bandBottom = top + 12;
  const bandD = `M${h1(topLeft + r)} ${bandTop} H${h1(topRight - r)} Q${h1(topRight - 1)} ${bandTop} ${h1(topRight - 1)} ${bandTop + r - 3} L${h1(topRight - 1)} ${bandBottom} H${h1(topLeft + 1)} L${h1(topLeft + 1)} ${bandTop + r - 3} Q${h1(topLeft + 1)} ${bandTop} ${h1(topLeft + r)} ${bandTop} Z`;
  let pocketsD = '';
  if (l.pockets === 'five_pocket' && l.view !== 'back') {
    const reach = Math.min(27, Math.max(16, (topRight - topLeft) / 2 - 2));
    const ctrl = Math.min(17, reach * (17 / 27));
    pocketsD = `M${h1(topLeft + 9)} ${bandBottom} Q${h1(topLeft + ctrl)} ${bandBottom + 9} ${h1(topLeft + reach)} ${bandBottom} M${h1(topRight - 9)} ${bandBottom} Q${h1(topRight - ctrl)} ${bandBottom + 9} ${h1(topRight - reach)} ${bandBottom}`;
  } else if (l.pockets === 'slant' && l.view !== 'back') {
    pocketsD = `M${h1(pelvisMid - 14)} ${bandBottom} L${h1(pelvisMid - 23)} ${bandBottom + 10} M${h1(pelvisMid + 14)} ${bandBottom} L${h1(pelvisMid + 23)} ${bandBottom + 10}`;
  } else if (l.pockets === 'patch' && l.view !== 'front') {
    pocketsD = `M${h1(pelvisMid - 21)} ${bandBottom + 5} H${h1(pelvisMid - 7)} V${bandBottom + 15} H${h1(pelvisMid - 21)} Z M${h1(pelvisMid + 7)} ${bandBottom + 5} H${h1(pelvisMid + 21)} V${bandBottom + 15} H${h1(pelvisMid + 7)} Z`;
  }
  return {
    fillD: `${shell} H${h1(inR)} ${seam}`,
    strokeD: `${shell} M${h1(inR)} ${h1(bottom)} ${seam}`,
    foldsD,
    bandD,
    pocketsD,
    pelvisMid,
  };
}

/** 保持一笔连续，顶端藏进腰臀片，只有填充闭合。 */
function contourD(points: readonly PantPt[]): string {
  if (points.length !== 12) return pantSpineD(points);
  // 两侧各为直线、三次曲线、直线，正中一条直线连接裤口。
  const commands = 'MLC  LLLC  L';
  return points.map(({ x, y }, i) => `${commands[i]}${f(x)} ${f(y)}`).join('');
}

/** 按每一截的内外侧端点内插布褶，跟随膝折和收窄的靴口，不改变裤轴、裤长或顶宽。 */
function pantFoldD(c: ReturnType<typeof computePantPoints>, p: PantRuntimeParams): string {
  const points = silhouettePoints(c, p);
  if (p.outer === 1) points.reverse();
  const edge = points.slice(0, points.length / 2);
  const inner = edge.map((point, i) => {
    const opposite = points[points.length - 1 - i]!;
    const t = i === 0 ? .07 : i === edge.length - 1 ? .2 : .15;
    return between(point, opposite, t);
  });
  return `${contourD(edge.concat(inner.reverse()))}Z`;
}

/** 判断长裤大腿段是否在正/背面透视下反向折进小腿宽度内（与 silhouettePoints 共用同一判据）。 */
function isThighFolded(c: ReturnType<typeof computePantPoints>, p: PantRuntimeParams): boolean {
  if (p.kind !== 'pants' || c.spine.length < 3) return false;
  if (p.raisedAnkle) return true;
  const s = c.spine[0]!, k = c.spine[1]!;
  const tdx = k.x - s.x, tdy = k.y - s.y;
  const hnX = -c.hemDir.y, hnY = c.hemDir.x;
  const wTop = Math.max(p.width, p.topWidth ?? p.width) / 2;
  const wHem = (p.hemWidth ?? p.width) / 2;
  const wK = wTop * .8 + wHem * .2;
  return tdx * c.hemDir.x + tdy * c.hemDir.y < 0 && Math.abs(tdx * hnX + tdy * hnY) < wK;
}

/** 沿末段裤轴单位法向偏移的 3 点折线（start/knee/hem 共用同一个法向）。
 * 大腿折返与小腿反向时，逐段法向会互相颠倒，把缝线首点偏到一侧、末点偏到另一侧，横跨裤腿形成斜线；
 * 统一用末段法向后三点始终在脊柱同侧，末点与逐段偏移的末点完全一致。 */
function pantSidePolylineD(c: ReturnType<typeof computePantPoints>, offVal: number): string {
  const nx = -c.hemDir.y * offVal, ny = c.hemDir.x * offVal;
  const start = c.spine[0]!, knee = c.spine[1]!, hem = c.spine[c.spine.length - 1]!;
  return pantSpineD([
    { x: start.x + nx, y: start.y + ny },
    { x: knee.x + nx, y: knee.y + ny },
    { x: hem.x + nx, y: hem.y + ny },
  ]);
}

/** 输出某一 data-pant-layer 的 d（全部基于同一条连续折线 spine 计算） */
export function pantLayerD(layer: string, hip: PantPt, rest: LegLocalRest, p: PantRuntimeParams): string {
  const c = computePantPoints(hip, rest, p);
  switch (layer) {
    case 'outline':
    case 'fill':
      return pantSpineD(c.spine);
    case 'silhouette':
      return `${contourD(silhouettePoints(c, p))}Z`;
    case 'fold':
      return pantFoldD(c, p);
    case 'silhouette-edge': {
      // 只描两侧裤缝与裤脚平口，不描顶端横线：顶端收在腰臀片底下，不会斜跨到另一条腿上形成交叉线或折角方块感
      return contourD(silhouettePoints(c, p));
    }
    case 'stripe':
      return isThighFolded(c, p)
        ? pantSidePolylineD(c, -p.outer * (p.width * 0.5 - 2.8))
        : pantSpineD(offsetPantSpine(c.spine, -p.outer * (p.width * 0.5 - 2.8)));
    case 'seam':
      return isThighFolded(c, p)
        ? pantSidePolylineD(c, -p.outer * (p.width * 0.5 - 3.8))
        : pantSpineD(offsetPantSpine(c.spine, -p.outer * (p.width * 0.5 - 3.8)));
    case 'crease': {
      if (p.kind === 'shorts') return pantSliceD(c.spine, 0.3, 0.82);
      const knee = c.spine[1]!;
      const hem = c.spine[2]!;
      return pantSliceD([knee, hem], 0.16, 0.84);
    }
    case 'check': {
      const parts = isThighFolded(c, p)
        ? [pantSidePolylineD(c, -p.width * 0.26), pantSidePolylineD(c, p.width * 0.26)]
        : [pantSpineD(offsetPantSpine(c.spine, -p.width * 0.26)), pantSpineD(offsetPantSpine(c.spine, p.width * 0.26))];
      for (const t of [0.18, 0.3, 0.42, 0.54, 0.66, 0.78, 0.9]) {
        const { point, dir } = pointAlongPant(c.spine, t);
        const nx = -dir.y * (p.width * 0.36);
        const ny = dir.x * (p.width * 0.36);
        parts.push(`M${f(point.x - nx)} ${f(point.y - ny)}L${f(point.x + nx)} ${f(point.y + ny)}`);
      }
      return parts.join('');
    }
    case 'cuff': {
      // 翻边画成与裤脚平口同宽的四边形带，自带细描边：不再有比裤腿宽一圈的横向胶囊描边
      const tip = pantHemBottom(c, p);
      const wCuff = (p.hemWidth ?? p.width) / 2;
      const { x: nx, y: ny } = c.hemEdge;
      const topC = { x: tip.x - c.hemDir.x * p.cuffHeight, y: tip.y - c.hemDir.y * p.cuffHeight };
      const pts: PantPt[] = [
        { x: topC.x + nx * wCuff, y: topC.y + ny * wCuff },
        { x: tip.x + nx * wCuff, y: tip.y + ny * wCuff },
        { x: tip.x - nx * wCuff, y: tip.y - ny * wCuff },
        { x: topC.x - nx * wCuff, y: topC.y - ny * wCuff },
      ];
      return `${pantSpineD(pts)}Z`;
    }
    case 'colorblock': {
      const start = pointAlongPant(c.spine, 0.48).point;
      const tip = c.hemTip;
      const end = { x: tip.x - c.hemDir.x * 0.3, y: tip.y - c.hemDir.y * 0.3 };
      return `M${f(start.x)} ${f(start.y)}L${f(end.x)} ${f(end.y)}`;
    }
    case 'gather': {
      const n = { x: -c.hemDir.y, y: c.hemDir.x };
      const tip = pantHemBottom(c, p);
      const inset = p.cuffHeight > 0 ? p.cuffHeight / 2 : p.width * .34;
      const half = p.cuffHeight > 0 ? Math.max(.5, inset - 1.5) : 2.4;
      const base = { x: tip.x - c.hemDir.x * inset, y: tip.y - c.hemDir.y * inset };
      const parts: string[] = [];
      for (const off of [-0.32, -0.11, 0.11, 0.32]) {
        const cx = base.x + n.x * p.width * off;
        const cy = base.y + n.y * p.width * off;
        parts.push(`M${f(cx - c.hemDir.x * half)} ${f(cy - c.hemDir.y * half)}L${f(cx + c.hemDir.x * half)} ${f(cy + c.hemDir.y * half)}`);
      }
      return parts.join('');
    }
    default:
      return pantSpineD(c.spine);
  }
}

/** 输出 data-pant-tf 装饰组的 transform（口袋、裤脚内边、星星印花） */
export function pantDecorTransform(kind: string, hip: PantPt, rest: LegLocalRest, p: PantRuntimeParams): string {
  const c = computePantPoints(hip, rest, p);
  if (kind === 'opening') {
    const tip = pantHemBottom(c, p);
    return pantTranslateRotate(tip, pantDirAngleDeg(c.hemDir));
  }
  if (kind === 'pocket') {
    const tdx = c.thighB.x - c.thighA.x;
    const tdy = c.thighB.y - c.thighA.y;
    const tl = Math.hypot(tdx, tdy) || 1;
    const tu = p.kind === 'shorts' ? c.hemDir : { x: tdx / tl, y: tdy / tl };
    const inset = Math.max(0, p.width * .5 - 8);
    // 短裤用真实裤口作参照，袋底与翻边留一针宽，避免放量后袋盖被胯片吞掉。
    const mid = p.kind === 'shorts'
      ? { x: c.hemTip.x - tu.x * (p.cuffHeight + 8), y: c.hemTip.y - tu.y * (p.cuffHeight + 8) }
      : { x: c.thighA.x + tdx * .66, y: c.thighA.y + tdy * .66 };
    const pos = { x: mid.x + (-tu.y) * (-p.outer) * inset, y: mid.y + tu.x * (-p.outer) * inset };
    return pantTranslateRotate(pos, pantDirAngleDeg(tu));
  }
  if (kind === 'star0' || kind === 'star1') {
    const isPants = p.kind === 'pants';
    const seg = kind === 'star0'
      ? [c.thighA, c.thighB] as const
      : isPants
        ? [c.spine[c.spine.length - 2]!, c.spine[c.spine.length - 1]!] as const
        : [c.thighA, c.thighB] as const;
    const k = kind === 'star0' || isPants ? 0.44 : 0.74;
    const a = seg[0]!;
    const b = seg[1]!;
    return pantTranslateRotate({ x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k }, 0);
  }
  return '';
}

/** 口袋中心由裤筒提供，翻盖、扣眼和袋身共用该锚点。 */
export function cargoPocket(fill: string, ink: string): string {
  return `<path d="M-5 -6H5V4Q5 7 2 7H-2Q-5 7 -5 4Z" fill="${fill}" fill-opacity=".4" stroke="${ink}" stroke-width="1.2"/>
    <path d="M-5.5 -7H5.5V-3L0 -1L-5.5 -3Z" fill="${mixGarmentHex(fill, '#FFF4DA', .36)}" stroke="${ink}" stroke-width="1.1" stroke-linejoin="round"/>
    <circle cy="-3.7" r="1.35" fill="#FFE6AD" stroke="${ink}" stroke-width="1"/>`;
}

/** 构造一条腿的完整 .rig-pants 静止标记（rest 髋坐标必须与 rig-shin data-hip 一致） */
export function renderContinuousPantGroup(
  hipRest: PantPt,
  rest: LegLocalRest,
  params: PantRuntimeParams,
  style: PantArtStyle,
  legOpening: (cx: number, y: number, width: number, fill: string) => string,
  starD: (r: number) => string = starPath,
): string {
  const hip = hipRest;
  // 归一化到 data-* 序列化精度，保证静止 SVG 的 d / transform 与 ActorGaitRig 用 dataset 算出的字符串逐字一致（idle 零写入）
  const canon: PantRuntimeParams = {
    kind: params.kind,
    topExtend: Number(params.topExtend.toFixed(4)),
    thighCoverT: Number(params.thighCoverT.toFixed(4)),
    hemPathT: Number(params.hemPathT.toFixed(4)),
    width: Number(params.width.toFixed(4)),
    topWidth: Number((params.topWidth ?? params.width).toFixed(4)),
    hemWidth: Number((params.hemWidth ?? params.width).toFixed(4)),
    outer: params.outer,
    cuffHeight: Number(params.cuffHeight.toFixed(4)),
  };
  const common = ' fill="none" stroke-linecap="round" stroke-linejoin="round"';
  // outline / fill 用平头（butt）：圆头端帽会从外轮廓片上方伸出小圆饼，平头后被 silhouette 完整盖住（d / stroke-width 契约不变）
  // 塞靴的裤脚比等宽脊柱窄。内芯和侧缝引用同一条活动外形，屈膝时也不会在靴口外留下矩形尖角。
  const needsClip = !style.seated || style.stripe || style.seam || style.check;
  const taper = canon.hemWidth! < canon.width && needsClip ? `pant_${svgUid()}` : '';
  const clip = taper ? ` clip-path="url(#${taper})"` : '';
  const coreCap = ' fill="none" stroke-linecap="butt" stroke-linejoin="round"' + clip;
  let out = style.seated ? `<g data-seated-pants="${style.limb}">`
    : `<g class="rig-pants" data-limb="${style.limb}" data-garment="${style.garmentId}" data-kind="${canon.kind}" data-outer="${canon.outer}" data-w="${f(canon.width)}" data-top-w="${f(canon.topWidth!)}" data-hem-w="${f(canon.hemWidth!)}" data-top-extend="${f(canon.topExtend)}" data-cover-t="${params.thighCoverT.toFixed(4)}" data-hem-t="${params.hemPathT.toFixed(4)}" data-cuff-h="${f(canon.cuffHeight)}" pointer-events="none">`;

  const silFill = style.farFill ?? style.fill;
  const ink = style.farFill ? mixGarmentHex(style.stroke, style.edge ?? silFill, .22) : style.stroke;
  if (taper) out += `<clipPath id="${taper}"><use href="#${taper}_shape"/></clipPath>`;
  if (!style.seated) {
    out += `<path data-pant-layer="outline" d="${pantLayerD('outline', hip, rest, canon)}" stroke="${style.stroke}" stroke-width="${f(canon.width)}"${coreCap}/>`;
    out += `<path data-pant-layer="fill" d="${pantLayerD('fill', hip, rest, canon)}" stroke="${style.fill}" stroke-width="${f(canon.width)}"${coreCap}/>`;
  }
  const radius = canon.width / 2;
  const seat = style.seated === 'side' ? `A${f(radius)} ${f(radius)} 0 0 0 ${f(hip.x)} ${f(hip.y + radius)}` : '';
  const edge = pantLayerD('silhouette-edge', hip, rest, canon) + seat;
  const marker = style.seated ? ` class="rig-tube" data-garment="${style.garmentId}" data-part="sit"` : '';
  out += `<path data-pant-layer="silhouette" d="${edge}Z" fill="${silFill}" stroke="none"${taper ? ` id="${taper}_shape"` : ''}/>`;
  out += `<path data-pant-layer="fold" d="${pantLayerD('fold', hip, rest, canon)}" fill="${ink}" opacity=".16"/>`;
  out += `<path data-pant-layer="silhouette-edge" d="${edge}" fill="none" stroke="${ink}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"${marker}/>`;
  if (style.colorblock) out += `<path data-pant-layer="colorblock" d="${pantLayerD('colorblock', hip, rest, canon)}" stroke="${style.colorblock}" stroke-width="${f(canon.width)}" fill="none" stroke-linecap="butt"/>`;

  if (style.stripe) out += `<path data-pant-layer="stripe" d="${pantLayerD('stripe', hip, rest, canon)}" stroke="${style.farFill ? mixGarmentHex(style.stripe, silFill, 0.35) : style.stripe}" stroke-width="2.2"${coreCap}/>`;
  if (style.seam) out += `<path data-pant-layer="seam" d="${pantLayerD('seam', hip, rest, canon)}" stroke="${style.seam}" stroke-width="1.1" stroke-dasharray="2.6 2.4" opacity=".9"${common}${clip}/>`;
  if (style.crease) out += `<path data-pant-layer="crease" d="${pantLayerD('crease', hip, rest, canon)}" stroke="${style.crease}" stroke-width="1" opacity=".55"${common}/>`;
  if (style.check) out += `<path data-pant-layer="check" d="${pantLayerD('check', hip, rest, canon)}" stroke="${style.check}" stroke-width="1.1" opacity=".5"${common}${clip}/>`;
  if (style.cuff) {
    out += `<path data-pant-layer="cuff" d="${pantLayerD('cuff', hip, rest, canon)}" fill="${style.farFill ? mixGarmentHex(style.cuff.fill, silFill, 0.35) : style.cuff.fill}" stroke="${ink}" stroke-width="1.25" stroke-linejoin="round"/>`;
  }

  if (style.pocketFill) {
    out += `<g data-pant-tf="pocket" transform="${pantDecorTransform('pocket', hip, rest, canon)}">${cargoPocket(style.pocketFill, style.stroke)}</g>`;
  }
  if (style.print) {
    const r = Math.min(3.4, canon.width * 0.2);
    const d = starD(r);
    out += `<g data-pant-tf="star0" transform="${pantDecorTransform('star0', hip, rest, canon)}"><path d="${d}" fill="${style.print}"/></g>`;
    out += `<g data-pant-tf="star1" transform="${pantDecorTransform('star1', hip, rest, canon)}"><path d="${d}" fill="${style.print}"/></g>`;
  }
  if (style.opening) {
    out += `<g data-pant-tf="opening" transform="${pantDecorTransform('opening', hip, rest, canon)}">${legOpening(0, 0, canon.width, style.opening)}</g>`;
  }
  if (style.gather || style.cuff?.ribbed) {
    out += `<path data-pant-layer="gather" d="${pantLayerD('gather', hip, rest, canon)}" stroke="${style.stroke}" stroke-width="1.1" opacity=".64"${common}/>`;
  }
  return `${out}</g>`;
}
