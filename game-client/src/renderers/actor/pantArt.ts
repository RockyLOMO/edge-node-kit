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
import { starPath } from './clothingArt';

export interface PantRuntimeParams extends PantGeomSpec {
  readonly outer: -1 | 1;
  readonly cuffHeight: number;
}

export interface PantArtStyle {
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
  readonly cuff?: { readonly fill: string; readonly height: number };
  readonly colorblock?: string;
  readonly gather?: boolean;
  readonly opening?: string;
  readonly pocketFill?: string;
}

const f = (v: number): string => String(Math.round(v * 20) / 20);

/** 输出某一 data-pant-layer 的 d（全部基于同一条连续折线 spine 计算） */
export function pantLayerD(layer: string, hip: PantPt, rest: LegLocalRest, p: PantRuntimeParams): string {
  const c = computePantPoints(hip, rest, p);
  switch (layer) {
    case 'outline':
    case 'fill':
      return pantSpineD(c.spine);
    case 'stripe':
      return pantSpineD(offsetPantSpine(c.spine, -p.outer * (p.width * 0.5 - 2.8)));
    case 'seam':
      return pantSpineD(offsetPantSpine(c.spine, -p.outer * (p.width * 0.5 - 3.8)));
    case 'crease': {
      if (p.kind === 'shorts') return pantSliceD(c.spine, 0.3, 0.82);
      const knee = c.spine[1]!;
      const hem = c.spine[2]!;
      return pantSliceD([knee, hem], 0.16, 0.84);
    }
    case 'check': {
      const parts = [
        pantSpineD(offsetPantSpine(c.spine, -p.width * 0.26)),
        pantSpineD(offsetPantSpine(c.spine, p.width * 0.26)),
      ];
      for (const t of [0.18, 0.3, 0.42, 0.54, 0.66, 0.78, 0.9]) {
        const { point, dir } = pointAlongPant(c.spine, t);
        const nx = -dir.y * (p.width * 0.36);
        const ny = dir.x * (p.width * 0.36);
        parts.push(`M${f(point.x - nx)} ${f(point.y - ny)}L${f(point.x + nx)} ${f(point.y + ny)}`);
      }
      return parts.join('');
    }
    case 'cuff-outline':
    case 'cuff': {
      const end = c.spine[c.spine.length - 1]!;
      const tip = { x: end.x + c.hemDir.x * p.width * 0.5, y: end.y + c.hemDir.y * p.width * 0.5 };
      const back = layer === 'cuff' ? 0.8 : 0.25;
      const top = { x: tip.x - c.hemDir.x * p.cuffHeight, y: tip.y - c.hemDir.y * p.cuffHeight };
      const bottom = { x: tip.x - c.hemDir.x * back, y: tip.y - c.hemDir.y * back };
      return `M${f(top.x)} ${f(top.y)}L${f(bottom.x)} ${f(bottom.y)}`;
    }
    case 'colorblock': {
      const start = pointAlongPant(c.spine, 0.48).point;
      const tip = c.hemTip;
      const end = { x: tip.x - c.hemDir.x * 0.3, y: tip.y - c.hemDir.y * 0.3 };
      return `M${f(start.x)} ${f(start.y)}L${f(end.x)} ${f(end.y)}`;
    }
    case 'gather': {
      const n = { x: -c.hemDir.y, y: c.hemDir.x };
      const base = { x: c.hemTip.x - c.hemDir.x * p.width * 0.34, y: c.hemTip.y - c.hemDir.y * p.width * 0.34 };
      const parts: string[] = [];
      for (const off of [-0.32, -0.11, 0.11, 0.32]) {
        const cx = base.x + n.x * p.width * off;
        const cy = base.y + n.y * p.width * off;
        parts.push(`M${f(cx - c.hemDir.x * 2.4)} ${f(cy - c.hemDir.y * 2.4)}L${f(cx + c.hemDir.x * 2.4)} ${f(cy + c.hemDir.y * 2.4)}`);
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
    const tip = { x: c.hemTip.x - c.hemDir.x * 1.6, y: c.hemTip.y - c.hemDir.y * 1.6 };
    return pantTranslateRotate(tip, pantDirAngleDeg(c.hemDir));
  }
  if (kind === 'pocket') {
    const tdx = c.thighB.x - c.thighA.x;
    const tdy = c.thighB.y - c.thighA.y;
    const tl = Math.hypot(tdx, tdy) || 1;
    const tu = { x: tdx / tl, y: tdy / tl };
    const inset = p.width * 0.5 - 6.1;
    const mid = { x: c.thighA.x + tdx * 0.42, y: c.thighA.y + tdy * 0.42 };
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
    outer: params.outer,
    cuffHeight: Number(params.cuffHeight.toFixed(4)),
  };
  const common = ' fill="none" stroke-linecap="round" stroke-linejoin="round"';
  let out = `<g class="rig-pants" data-limb="${style.limb}" data-garment="${style.garmentId}" data-kind="${canon.kind}" data-outer="${canon.outer}" data-w="${f(canon.width)}" data-top-extend="${f(canon.topExtend)}" data-cover-t="${params.thighCoverT.toFixed(4)}" data-hem-t="${params.hemPathT.toFixed(4)}" data-cuff-h="${f(canon.cuffHeight)}" pointer-events="none">`;

  out += `<path data-pant-layer="outline" d="${pantLayerD('outline', hip, rest, canon)}" stroke="${style.stroke}" stroke-width="${f(canon.width + style.strokeWidth * 2)}"${common}/>`;
  out += `<path data-pant-layer="fill" d="${pantLayerD('fill', hip, rest, canon)}" stroke="${style.fill}" stroke-width="${f(canon.width)}"${common}/>`;
  if (style.colorblock) out += `<path data-pant-layer="colorblock" d="${pantLayerD('colorblock', hip, rest, canon)}" stroke="${style.colorblock}" stroke-width="${f(canon.width)}" fill="none" stroke-linecap="butt"/>`;

  if (style.cuff) {
    out += `<path data-pant-layer="cuff-outline" d="${pantLayerD('cuff-outline', hip, rest, canon)}" stroke="${style.stroke}" stroke-width="${f(canon.width + style.strokeWidth * 2)}" fill="none" stroke-linecap="butt"/>`;
    out += `<path data-pant-layer="cuff" d="${pantLayerD('cuff', hip, rest, canon)}" stroke="${style.cuff.fill}" stroke-width="${f(canon.width)}" fill="none" stroke-linecap="butt"/>`;
  }
  if (style.stripe) out += `<path data-pant-layer="stripe" d="${pantLayerD('stripe', hip, rest, canon)}" stroke="${style.stripe}" stroke-width="2.2"${common}/>`;
  if (style.seam) out += `<path data-pant-layer="seam" d="${pantLayerD('seam', hip, rest, canon)}" stroke="${style.seam}" stroke-width="1.3" stroke-dasharray="2.6 2.4" opacity=".9"${common}/>`;
  if (style.crease) out += `<path data-pant-layer="crease" d="${pantLayerD('crease', hip, rest, canon)}" stroke="${style.crease}" stroke-width="1" opacity=".55"${common}/>`;
  if (style.check) out += `<path data-pant-layer="check" d="${pantLayerD('check', hip, rest, canon)}" stroke="${style.check}" stroke-width="1.35" opacity=".5"${common}/>`;

  if (style.pocketFill) {
    out += `<g data-pant-tf="pocket" transform="${pantDecorTransform('pocket', hip, rest, canon)}"><rect x="-4.5" y="-5.5" width="9" height="11" rx="2.5" fill="${style.pocketFill}" stroke="${style.stroke}" stroke-width="1.2"/></g>`;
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
  if (style.gather) {
    out += `<path data-pant-layer="gather" d="${pantLayerD('gather', hip, rest, canon)}" stroke="${style.stroke}" stroke-width="1.1" opacity=".8"${common}/>`;
  }
  return `${out}</g>`;
}
