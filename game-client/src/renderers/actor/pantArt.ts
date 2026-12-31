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

/** 外轮廓片可见平口中心：长裤收在脚踝鞋领上方（不探到鞋底地面线以下），短裤就在 cover 对应裤脚点 */
function pantHemBottom(c: ReturnType<typeof computePantPoints>, p: PantRuntimeParams): PantPt {
  // 外露翻边将裤脚往上卷，最多收至内芯平头之前；塞靴的裤脚不外翻。
  const rolled = (p.hemWidth ?? p.width) < p.width ? 0 : p.cuffHeight * .6;
  const inset = p.kind === 'shorts' ? 0 : Math.min(p.width * .47, p.width * .22 + rolled);
  return { x: c.hemTip.x - c.hemDir.x * inset, y: c.hemTip.y - c.hemDir.y * inset };
}

/** 外轮廓片的顶点（短裤 4 点、长裤 6 点；silhouette 填充与 silhouette-edge 侧/底描边共用同一份点列） */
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
  const tdx = k.x - s.x;
  const tdy = k.y - s.y;
  const tl = Math.hypot(tdx, tdy) || 1;
  const tnx = -tdy / tl;
  const tny = tdx / tl;
  const hnx = -c.hemDir.y;
  const hny = c.hemDir.x;
  let bnx = tnx + hnx;
  let bny = tny + hny;
  const bl = Math.hypot(bnx, bny);
  if (bl > 1e-4) { bnx /= bl; bny /= bl; } else { bnx = hnx; bny = hny; }
  // 塞靴时从膝下才明显收口，避免裤管从大腿根就开始过度收窄。
  const wK = wTop * .8 + wHem * .2;
  const cosHalf = Math.max(0.65, bnx * hnx + bny * hny);
  const kOff = Math.min(wK * 1.18, wK / cosHalf);
  // 裤口两只角点用补偿后的 hemEdge，使画布上平口垂直于裤腿轴；膝盖斜接角点沿用 hemDir 法线保持不变
  const hex = c.hemEdge.x, hey = c.hemEdge.y;
  return [
    { x: s.x + tnx * wTop, y: s.y + tny * wTop },
    { x: k.x + bnx * kOff, y: k.y + bny * kOff },
    { x: tip.x + hex * wHem, y: tip.y + hey * wHem },
    { x: tip.x - hex * wHem, y: tip.y - hey * wHem },
    { x: k.x - bnx * kOff, y: k.y - bny * kOff },
    { x: s.x - tnx * wTop, y: s.y - tny * wTop },
  ];
}

/** 按每一截的内外侧端点内插布褶，跟随膝折和收窄的靴口，不改变裤轴、裤长或顶宽。 */
function pantFoldD(c: ReturnType<typeof computePantPoints>, p: PantRuntimeParams): string {
  const points = silhouettePoints(c, p);
  if (p.outer === 1) points.reverse();
  const edge = points.slice(0, points.length / 2);
  const inner = edge.map((point, i) => {
    const opposite = points[points.length - 1 - i]!;
    const t = i === 0 ? .07 : i === edge.length - 1 ? .2 : .15;
    return { x: point.x + (opposite.x - point.x) * t, y: point.y + (opposite.y - point.y) * t };
  });
  return `${pantSpineD(edge.concat(inner.reverse()))}Z`;
}

/** 输出某一 data-pant-layer 的 d（全部基于同一条连续折线 spine 计算） */
export function pantLayerD(layer: string, hip: PantPt, rest: LegLocalRest, p: PantRuntimeParams): string {
  const c = computePantPoints(hip, rest, p);
  switch (layer) {
    case 'outline':
    case 'fill':
      return pantSpineD(c.spine);
    case 'silhouette':
      return `${pantSpineD(silhouettePoints(c, p))}Z`;
    case 'fold':
      return pantFoldD(c, p);
    case 'silhouette-edge': {
      // 只描两侧裤缝与裤脚平口，不描顶端横线：顶端收在腰臀片底下，不会斜跨到另一条腿上形成交叉线或折角方块感
      return pantSpineD(silhouettePoints(c, p));
    }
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
  const taper = canon.hemWidth! < canon.width ? `pant_${svgUid()}` : '';
  const clip = taper ? ` clip-path="url(#${taper})"` : '';
  const coreCap = ' fill="none" stroke-linecap="butt" stroke-linejoin="round"' + clip;
  let out = `<g class="rig-pants" data-limb="${style.limb}" data-garment="${style.garmentId}" data-kind="${canon.kind}" data-outer="${canon.outer}" data-w="${f(canon.width)}" data-top-w="${f(canon.topWidth!)}" data-hem-w="${f(canon.hemWidth!)}" data-top-extend="${f(canon.topExtend)}" data-cover-t="${params.thighCoverT.toFixed(4)}" data-hem-t="${params.hemPathT.toFixed(4)}" data-cuff-h="${f(canon.cuffHeight)}" pointer-events="none">`;

  const silFill = style.farFill ?? style.fill;
  const ink = style.farFill ? mixGarmentHex(style.stroke, style.edge ?? silFill, .22) : style.stroke;
  if (taper) out += `<clipPath id="${taper}"><use href="#${taper}_shape"/></clipPath>`;
  out += `<path data-pant-layer="outline" d="${pantLayerD('outline', hip, rest, canon)}" stroke="${style.stroke}" stroke-width="${f(canon.width)}"${coreCap}/>`;
  out += `<path data-pant-layer="fill" d="${pantLayerD('fill', hip, rest, canon)}" stroke="${style.fill}" stroke-width="${f(canon.width)}"${coreCap}/>`;
  out += `<path data-pant-layer="silhouette" d="${pantLayerD('silhouette', hip, rest, canon)}" fill="${silFill}" stroke="none"${taper ? ` id="${taper}_shape"` : ''}/>`;
  out += `<path data-pant-layer="fold" d="${pantLayerD('fold', hip, rest, canon)}" fill="${ink}" opacity=".16"/>`;
  out += `<path data-pant-layer="silhouette-edge" d="${pantLayerD('silhouette-edge', hip, rest, canon)}" fill="none" stroke="${ink}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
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
