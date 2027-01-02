import { newPetAccessory } from './wardrobe';
import { bowMark, fabricPaint } from './clothingArt';
import { svgUid } from '../uid';
/**
 * 宠物渲染器（100×100，脚底对齐底边）。三类宠物共用一套动作框架：
 * 喂食、摸摸、玩球、梳毛、洗澡、睡觉，区别在耳朵、尾巴、花色和叫声。
 */
import type { FacingDir, PetDef, PetKind } from '../../core/types';
import { petColorOption } from '../../core/save/default';

export interface PetRenderOptions {
  rig?: boolean;
  action?: string;
  accessory?: string;
  color?: string;
  sleeping?: boolean;
  /** 在由外层统一渲染浮动 Zzz（如房间 liveSim 的 .pet-prop-zzz）时隐藏内部静态 z z，避免双重 Zzz */
  hideZzz?: boolean;
  /** 在由外层统一渲染交互道具（如房间 liveSim 的 .pet-prop-bowl）时隐藏内置静态动作道具，避免双重食盆 */
  hideActionFx?: boolean;
  size?: number;
  /** 刚被照顾后的开心表情 */
  happy?: boolean;
  /** 轻四向朝向：down/默认正脸，right/left/up 为 3/4 奔跑侧面（left 镜像） */
  facing?: FacingDir;
}

const EAR: Record<PetKind, (c: string, s: string) => string> = {
  duck: (c, s) => `
    <path d="M44 23 Q46 11 51 19 Q55 10 58 23 Z" fill="${c}" stroke="${s}" stroke-width="2" stroke-linejoin="round"/>`,
  rabbit: (c, s) => `
    <ellipse cx="36" cy="22" rx="8" ry="19" transform="rotate(-10 36 22)" fill="${c}" stroke="${s}" stroke-width="2.2"/>
    <ellipse cx="36" cy="24" rx="4" ry="12" transform="rotate(-10 36 24)" fill="#FFC2DF"/>
    <ellipse cx="64" cy="22" rx="8" ry="19" transform="rotate(10 64 22)" fill="${c}" stroke="${s}" stroke-width="2.2"/>
    <ellipse cx="64" cy="24" rx="4" ry="12" transform="rotate(10 64 24)" fill="#FFC2DF"/>`,
  cat: (c, s) => `
    <path d="M30 36 L24 10 L46 26 Z" fill="${c}" stroke="${s}" stroke-width="2.2" stroke-linejoin="round"/>
    <path d="M70 36 L76 10 L54 26 Z" fill="${c}" stroke="${s}" stroke-width="2.2" stroke-linejoin="round"/>
    <path d="M33 31 L30 18 L41 26 Z" fill="#F9A8D4"/><path d="M67 31 L70 18 L59 26 Z" fill="#F9A8D4"/>`,
  dog: (_c, s) => `
    <ellipse cx="25" cy="46" rx="9" ry="16" transform="rotate(16 25 46)" fill="#C98852" stroke="${s}" stroke-width="2.2"/>
    <ellipse cx="75" cy="46" rx="9" ry="16" transform="rotate(-16 75 46)" fill="#C98852" stroke="${s}" stroke-width="2.2"/>`,
};

const TAIL: Record<PetKind, (c: string, s: string) => string> = {
  duck: (c, s) => `<path d="M61 74 Q79 71 80 62 Q85 74 68 83 Z" fill="${c}" stroke="${s}" stroke-width="2" stroke-linejoin="round"/>`,
  rabbit: (c, s) => `<circle cx="67" cy="81" r="7.4" fill="${c}" stroke="${s}" stroke-width="2"/>`,
  cat: (c, s) => `<path d="M60 80 C84 78, 84 62, 76 60" fill="none" stroke="${s}" stroke-width="7" stroke-linecap="round"/><path d="M60 80 C84 78, 84 62, 76 60" fill="none" stroke="${c}" stroke-width="4" stroke-linecap="round"/>`,
  dog: (c, s) => `<path d="M60 80 C82 78, 84 66, 79 62" fill="none" stroke="${s}" stroke-width="7" stroke-linecap="round"/><path d="M60 80 C82 78, 84 66, 79 62" fill="none" stroke="${c}" stroke-width="4" stroke-linecap="round"/>`,
};

function matchingAccessory(kind: PetKind, def: PetDef, id?: string): string {
  const item = id && def.fashionAccessories?.get(id);
  if (!item || item.fashionPet !== kind || !item.fashionDesign || !item.color) return '';
  const { defs, fill } = fabricPaint(item.fashionDesign, item.color, svgUid());
  const accessory = {
    cat: () => bowMark(50,69,25,fill,'#914860','#fde099'),
    rabbit: () => bowMark(36,19,18,fill,'#914860','#fde099'),
    duck: () => `<path d="M34 25Q33 10 50 10T66 25Z" fill="${fill}" stroke="#91554d" stroke-width="1.5"/><path d="M31 24Q54 22 71 26Q70 32 32 29Z" fill="${item.color}" stroke="#91554d" stroke-width="1.5"/>`,
    dog: () => `<path d="M32 61Q50 73 68 61L65 71L56 73L60 84L52 81L48 74L35 71Z" fill="${fill}" stroke="#914860" stroke-width="1.5"/>`,
  };
  return `<g data-fashion-pet="${kind}"><defs>${defs}</defs>${accessory[kind]()}</g>`;
}

function accessorySVG(accessory: string | undefined): string {
  const extra = newPetAccessory(accessory ?? '');
  if (extra) return `<g transform="translate(50 66) scale(.83)">${extra}</g>`;
  switch (accessory) {
    case 'petacc_bow':
      return `<path d="M33 24 C24 18, 20 28, 27 32 Z M33 24 C42 18, 46 28, 39 32 Z" fill="#FF6FA8" stroke="#BE185D" stroke-width="1.4"/><circle cx="33" cy="26" r="2.4" fill="#FDE047"/>`;
    case 'petacc_hat':
      return `<path d="M32 26 C32 12, 68 12, 68 26 Z" fill="#FDE68A" stroke="#D97706" stroke-width="1.8"/><ellipse cx="50" cy="26" rx="26" ry="5" fill="#FDE68A" stroke="#D97706" stroke-width="1.8"/><path d="M34 22 L66 22" stroke="#FF6FA8" stroke-width="3"/>`;
    case 'petacc_flower':
      return `<g transform="translate(68 26)">${[0, 72, 144, 216, 288].map((deg) => `<circle cx="${6 * Math.cos((deg * Math.PI) / 180)}" cy="${6 * Math.sin((deg * Math.PI) / 180)}" r="4.6" fill="#F9A8D4"/>`).join('')}<circle r="3.2" fill="#FDE047"/></g>`;
    default:
      return '';
  }
}

// ───────── 47 号 §5：真实物种足部（与脚印同一套特征；尺寸与原来的椭圆足同量级） ─────────
const DUCK_FOOT = '#FB923C';
const DUCK_FOOT_STROKE = '#C2410C';
const PAD_PINK = '#F9A8D4';

/** 鸭：三前趾连蹼（后趾不明显），不画猫掌 */
function webbedFoot(cx: number, cy: number, flip: 1 | -1, scale = 1): string {
  return `<path transform="translate(${cx} ${cy}) scale(${flip * scale} ${scale})" d="M-7.4 2.6L-6 -2.6L-2.4 0.2L0 -3.6L2.4 0.2L6 -2.6L7.4 2.6Q0 5 -7.4 2.6Z" fill="${DUCK_FOOT}" stroke="${DUCK_FOOT_STROKE}" stroke-width="1.4" stroke-linejoin="round"/>`;
}

/** 猫 / 狗：圆爪 + 三道趾缝（收爪，不画五指）；趴卧露出肉垫时画 3 枚趾垫 + 掌垫 */
function paw(cx: number, cy: number, c: string, s: string, opts: { rx?: number; ry?: number; rot?: number; pads?: boolean } = {}): string {
  const rx = opts.rx ?? 6.6;
  const ry = opts.ry ?? 3.8;
  const tf = `translate(${cx} ${cy})${opts.rot ? ` rotate(${opts.rot})` : ''}`;
  const toes = `<path d="M${(-rx * 0.48).toFixed(1)} ${(ry * 0.2).toFixed(1)}Q${(-rx * 0.5).toFixed(1)} ${(ry * 0.9).toFixed(1)} ${(-rx * 0.34).toFixed(1)} ${(ry * 0.96).toFixed(1)}M0 ${(ry * 0.3).toFixed(1)}V${(ry * 0.98).toFixed(1)}M${(rx * 0.48).toFixed(1)} ${(ry * 0.2).toFixed(1)}Q${(rx * 0.5).toFixed(1)} ${(ry * 0.9).toFixed(1)} ${(rx * 0.34).toFixed(1)} ${(ry * 0.96).toFixed(1)}" fill="none" stroke="${s}" stroke-width="1.1" stroke-linecap="round"/>`;
  const pads = opts.pads
    ? `<ellipse cx="0" cy="${(ry * 0.28).toFixed(1)}" rx="${(rx * 0.42).toFixed(1)}" ry="${(ry * 0.36).toFixed(1)}" fill="${PAD_PINK}"/><circle cx="${(-rx * 0.5).toFixed(1)}" cy="${(-ry * 0.22).toFixed(1)}" r="${(ry * 0.24).toFixed(1)}" fill="${PAD_PINK}"/><circle cx="0" cy="${(-ry * 0.42).toFixed(1)}" r="${(ry * 0.26).toFixed(1)}" fill="${PAD_PINK}"/><circle cx="${(rx * 0.5).toFixed(1)}" cy="${(-ry * 0.22).toFixed(1)}" r="${(ry * 0.24).toFixed(1)}" fill="${PAD_PINK}"/>`
    : '';
  return `<g class="pet-paw" transform="${tf}"><ellipse rx="${rx}" ry="${ry}" fill="${c}" stroke="${s}" stroke-width="1.6"/>${toes}${pads}</g>`;
}

/** 兔：毛茸茸的小圆前足 + 身体两侧露出来的长后足（不画猫狗肉垫） */
function rabbitFrontFeet(c: string, s: string): string {
  const hind = (cx: number, rot: number): string =>
    `<ellipse cx="${cx}" cy="92.4" rx="9.6" ry="3.3" transform="rotate(${rot} ${cx} 92.4)" fill="${c}" stroke="${s}" stroke-width="1.6"/>`;
  return `${hind(28.5, -8)}${hind(71.5, 8)}<ellipse cx="41" cy="91.6" rx="5.2" ry="3.3" fill="${c}" stroke="${s}" stroke-width="1.6"/><ellipse cx="59" cy="91.6" rx="5.2" ry="3.3" fill="${c}" stroke="${s}" stroke-width="1.6"/>`;
}

/** 正面站立时的两只脚（脚点基准不变） */
function frontFeet(kind: PetKind, c: string, s: string): string {
  if (kind === 'duck') return `${webbedFoot(40, 91, -1)}${webbedFoot(60, 91, 1)}`;
  if (kind === 'rabbit') return rabbitFrontFeet(c, s);
  const rx = kind === 'dog' ? 7.2 : 6.6;
  return `${paw(40, 91, c, s, { rx })}${paw(60, 91, c, s, { rx })}`;
}

/** 趴卧 / 睡觉时朝前伸出的两只前爪：猫狗露出肉垫，兔子是毛绒圆爪，鸭子的蹼足收在身侧 */
function lyingPaws(kind: PetKind, c: string, s: string, cx1: number, cx2: number, cy1: number, cy2: number): string {
  if (kind === 'duck') return `${webbedFoot(cx1, cy1, -1, 0.9)}${webbedFoot(cx2, cy2, 1, 0.9)}`;
  if (kind === 'rabbit') {
    return `<ellipse cx="${cx1}" cy="${cy1}" rx="7.6" ry="3.9" fill="${c}" stroke="${s}" stroke-width="1.8"/><ellipse cx="${cx2}" cy="${cy2}" rx="7.6" ry="3.9" fill="${c}" stroke="${s}" stroke-width="1.8"/>`;
  }
  return `${paw(cx1, cy1, c, s, { rx: 9, ry: 4.2, pads: true })}${paw(cx2, cy2, c, s, { rx: 9, ry: 4.2, pads: true })}`;
}

/**
 * 3/4 侧面奔跑时的四足：猫狗四爪；兔子前足小、后足长；鸭子两只蹼足。
 * 49 号 §7：每只脚单独包一层（pet-foot-1…4，从后往前编号：1 远侧后脚、2 近侧后脚、3 近侧前脚、4 远侧前脚），
 * 再分成「后面」和「前面」两组；CSS 按物种给每只脚不同的相位——猫四脚依次落地，狗对角的两只一起（小跑）。
 */
interface JointedFootSpec {
  readonly index: number;
  readonly x: number;
  readonly y: number;
  readonly sx: number;
  readonly sy: number;
  readonly bone: number;
  readonly ankleOff: number;
  readonly bendSign: 1 | -1;
  readonly maxBend: number;
  readonly legFill: string;
  readonly legStroke: string;
  readonly legWidth: number;
  readonly ankleBridgeDy: number;
  readonly ankleBridgeR: number;
  readonly foot: string;
}

/**
 * 一只关节脚：腿（深色外描边 + 毛色内芯，从躯干内的挂点 data-socket 画到踝）、脚掌，以及盖住脚掌上缘描边的踝部毛色圆，
 * 让腿和脚掌连成一个轮廓。挂点、骨长等参数写进 data-*，由 ui/scene/animalRig.ts 逐帧改写腿的路径和脚掌的位置。
 */
function jointedFoot(spec: JointedFootSpec): string {
  const ay = +(spec.y - spec.ankleOff).toFixed(2);
  const midX = +((spec.sx + spec.x) / 2).toFixed(2);
  const midY = +((spec.sy + ay) / 2).toFixed(2);
  const d = `M${spec.sx} ${spec.sy} Q${midX} ${midY} ${spec.x} ${ay}`;
  return `<g data-paw="${spec.index}" data-origin="${spec.x},${spec.y}" data-socket="${spec.sx},${spec.sy}" data-bone="${spec.bone}" data-ankle-off="${spec.ankleOff}" data-bend="${spec.bendSign},${spec.maxBend}" data-bridge-dy="${spec.ankleBridgeDy}">
    <g class="pet-leg"><path class="pet-leg-outline" d="${d}" fill="none" stroke="${spec.legStroke}" stroke-width="${(spec.legWidth + 3).toFixed(1)}" stroke-linecap="round"/><path class="pet-leg-fill" d="${d}" fill="none" stroke="${spec.legFill}" stroke-width="${spec.legWidth}" stroke-linecap="round"/></g>
    <g class="pet-paw-wrap">${spec.foot}</g><circle class="pet-ankle-join" cx="${spec.x}" cy="${+(spec.y - spec.ankleBridgeDy).toFixed(2)}" r="${spec.ankleBridgeR}" fill="${spec.legFill}"/></g>`;
}

function sideFeet(kind: PetKind, c: string, s: string): { hind: string; front: string } {
  const duck = kind === 'duck';
  const rabbit = kind === 'rabbit';
  const foot = (n: number, inner: string): string => {
    const xs = duck ? [40, 57] : rabbit ? [32, 43, 60, 69] : [33, 43, 60, 70];
    const ys = duck ? [89.5, 90.8] : rabbit ? [88.8, 90.8, 90.4, 88.6] : [88, 90, 90, 88];
    const sxs = duck ? [42, 55] : rabbit ? [35, 43, 58, 64] : [36, 43, 58, 64];
    const sys = duck ? [75, 75] : [73.5, 75, 75, 73.5];
    const isHind = duck ? n === 1 : n <= 2;
    return jointedFoot({
      index: duck ? n - 1 : [2, 3, 1, 0][n - 1],
      x: xs[n - 1],
      y: ys[n - 1],
      sx: sxs[n - 1],
      sy: sys[n - 1],
      bone: duck ? 10 : rabbit && isHind ? 12 : 11.5,
      ankleOff: duck ? 1.6 : rabbit ? 2.2 : 2.4,
      bendSign: isHind ? -1 : 1,
      maxBend: duck ? 1.4 : rabbit && isHind ? 2.6 : isHind ? 2.2 : 1.7,
      legFill: c,
      legStroke: s,
      legWidth: duck ? 2.8 : rabbit ? 4.6 : 4.8,
      ankleBridgeDy: duck ? 1.8 : rabbit ? 2.6 : 3.0,
      ankleBridgeR: duck ? 1.4 : rabbit ? 2.1 : 2.2,
      foot: part(`pet-foot pet-foot-${n}`, inner),
    });
  };
  if (duck) return { hind: foot(1, webbedFoot(40, 89.5, -1)), front: foot(2, webbedFoot(57, 90.8, 1)) };
  if (rabbit) {
    return {
      hind:
        foot(1, `<ellipse cx="32" cy="88.8" rx="9.6" ry="3.5" transform="rotate(-5 32 88.8)" fill="${c}" stroke="${s}" stroke-width="1.8"/>`) +
        foot(2, `<ellipse cx="43" cy="90.8" rx="9.2" ry="3.4" transform="rotate(3 43 90.8)" fill="${c}" stroke="${s}" stroke-width="1.8"/>`),
      front:
        foot(3, `<ellipse cx="60" cy="90.4" rx="5.2" ry="3.3" fill="${c}" stroke="${s}" stroke-width="1.8"/>`) +
        foot(4, `<ellipse cx="69" cy="88.6" rx="5.2" ry="3.3" transform="rotate(6 69 88.6)" fill="${c}" stroke="${s}" stroke-width="1.8"/>`),
    };
  }
  const rx = kind === 'dog' ? 7.2 : 6.8;
  return {
    hind: foot(1, paw(33, 88, c, s, { rx, ry: 4.3, rot: -6 })) + foot(2, paw(43, 90, c, s, { rx, ry: 4.3, rot: 4 })),
    front: foot(3, paw(60, 90, c, s, { rx, ry: 4.3, rot: -4 })) + foot(4, paw(70, 88, c, s, { rx, ry: 4.3, rot: 6 })),
  };
}

/** 49 号 §7：醒着站姿里能动的部位各包一层（class="pet-part …"），CSS 按 data-anim 只动这一处；图形本身一个点都没改 */
const part = (name: string, inner: string): string => (inner ? `<g class="pet-part ${name}">${inner}</g>` : '');

export function renderPetSVG(kind: PetKind, def: PetDef, opts: PetRenderOptions = {}): string {
  const palette = opts.color ? petColorOption(kind, opts.color) : { color: def.color, stroke: def.stroke };
  const matching = matchingAccessory(kind, def, opts.accessory);
  const c = palette.color;
  const s = palette.stroke;
  const sleeping = !!opts.sleeping || opts.action === 'sleep';
  const happy = !!opts.happy && !sleeping;
  const dark = kind === 'dog' ? '#5B2C0F' : kind === 'cat' ? '#7C2D12' : '#4A1D42';
  const eye = (x: number) =>
    sleeping
      ? `<path d="M${x - 5} 48 Q${x} 44 ${x + 5} 48" fill="none" stroke="${dark}" stroke-width="2.4" stroke-linecap="round"/>`
      : happy
        ? `<path d="M${x - 5} 50 Q${x} 43 ${x + 5} 50" fill="none" stroke="${dark}" stroke-width="2.4" stroke-linecap="round"/>`
        : `<circle cx="${x}" cy="48" r="3.1" fill="${dark}"/><circle cx="${x - 1}" cy="47" r="1.1" fill="#fff"/>`;
  const beak = '<path d="M40 54 Q50 49 60 54 Q58 64 50 64 Q42 64 40 54Z" fill="#FB923C" stroke="#C2410C" stroke-width="1.6"/><path d="M42 56 Q50 60 58 56" fill="none" stroke="#C2410C" stroke-width="1.3"/>';
  const nose = kind === 'rabbit'  ? `<path d="M47 54 L53 54 L50 58 Z" fill="#FB7185"/>` : `<ellipse cx="50" cy="55" rx="3.2" ry="2.4" fill="${kind === 'dog' ? '#4A2511' : '#FB7185'}"/>`;
  const mouth = happy
    ? `<path d="M44 59 Q50 66 56 59 Z" fill="#FB7185" stroke="#BE185D" stroke-width="1.2"/>`
    : `<path d="M50 58 Q46 62 43 59 M50 58 Q54 62 57 59" fill="none" stroke="${dark}" stroke-width="1.6" stroke-linecap="round"/>`;
  const whiskers = kind === 'rabbit' || kind === 'duck' ? '' : `<path d="M22 52 L33 53 M22 58 L33 57 M78 52 L67 53 M78 58 L67 57" stroke="${s}" stroke-width="1.2" stroke-linecap="round" opacity="0.7"/>`;
  const duckWings =
    kind === 'duck'
      ? part('pet-wing pet-wing-l', `<ellipse cx="27" cy="74" rx="7" ry="10" transform="rotate(24 27 74)" fill="${c}" stroke="${s}" stroke-width="2"/>`) +
        part('pet-wing pet-wing-r', `<ellipse cx="73" cy="74" rx="7" ry="10" transform="rotate(-24 73 74)" fill="${c}" stroke="${s}" stroke-width="2"/>`)
      : '';
  const facing = opts.facing ?? 'down';
  const rigFeet = Boolean(opts.rig) && !sleeping;
  // 正 / 背面的四只关节脚：肩髋挂点收在躯干内部，整条腿画在躯干后面，只露出躯干下缘以下的部分
  // （腿的上端不会以深色圆头压在肚皮上，也不会被半透明的肚皮盖成虚影）。
  const feet = rigFeet
    ? (kind === 'duck' ? [1, 0] : [3, 2, 1, 0])
        .map((i) => {
          const x = 50 + (i % 2 ? -1 : 1) * (i >= 2 ? 16 : 9.5);
          const duck = kind === 'duck';
          const rabbit = kind === 'rabbit';
          const back = facing === 'up';
          const sx = back ? +(x * 0.86 + 7).toFixed(1) : x;
          const sy = back ? (duck ? 79 : 78) : duck ? 84 : i >= 2 ? 80 : 83;
          const footArt = duck
            ? webbedFoot(x, 91, i ? -1 : 1)
            : rabbit
              ? `<ellipse cx="${x}" cy="91" rx="${i >= 2 ? 8.6 : 5.2}" ry="3.5" fill="${c}" stroke="${s}" stroke-width="1.7"/>`
              : paw(x, 91, c, s, { rx: kind === 'dog' ? 6.6 : 6.2, ry: 3.9 });
          return jointedFoot({
            index: i,
            x,
            y: 91,
            sx,
            sy,
            bone: duck ? 9 : 10.5,
            ankleOff: duck ? 1.6 : rabbit ? 2.1 : 2.3,
            bendSign: i % 2 ? -1 : 1,
            maxBend: 0.5,
            legFill: duck ? DUCK_FOOT : c,
            legStroke: duck ? DUCK_FOOT_STROKE : s,
            legWidth: duck ? 2.8 : rabbit ? 4.6 : 4.8,
            ankleBridgeDy: duck ? 1.8 : rabbit ? 2.5 : 2.8,
            ankleBridgeR: duck ? 1.4 : rabbit ? 2.0 : 2.1,
            foot: footArt,
          });
        })
        .join('')
    : frontFeet(kind, c, s);
  const spots = kind === 'cat' ? `<path d="M38 28 C42 22, 50 24, 50 30 C46 34, 40 33, 38 28 Z" fill="#FDE68A"/>` : kind === 'dog' ? `<ellipse cx="50" cy="38" rx="9" ry="6" fill="#FDE68A" opacity="0.8"/>` : '';

  let fx = '';
  if (!opts.hideActionFx) switch (opts.action) {
    case 'feed':
      fx = `<g data-pet-inline-bowl="${kind}"><path d="M28 92 L72 92 L66 80 L34 80 Z" fill="#FF8AC2" stroke="#DB2777" stroke-width="2"/>${
        kind === 'cat'
          ? `<path d="M42 80 C46 74, 54 74, 58 80 Z" fill="#FDBA74"/>`
          : kind === 'rabbit'
            ? `<path d="M46 80 L50 70 L54 80 Z" fill="#FB7185"/><path d="M48 70 L52 66 M50 70 L50 65" stroke="#34D399" stroke-width="2"/>`
            : kind === 'duck'
              ? `<g data-pet-food-corn="true"><ellipse cx="50" cy="77" rx="8" ry="4.4" fill="#FDE047" stroke="#CA8A04" stroke-width="1.3"/><path d="M46 73.2V80.8M50 72.8V81.2M54 73.2V80.8M42.5 77H57.5" stroke="#EAB308" stroke-width="1"/><path d="M42 77Q38 82 44 82M43 74.5Q39 72 44 72.5" stroke="#22C55E" stroke-width="1.6" fill="none" stroke-linecap="round"/></g>`
              : `<path d="M44 78 L56 78 M42 76 a3 3 0 1 0 0.1 0 Z M58 76 a3 3 0 1 0 0.1 0 Z" stroke="#fff" stroke-width="3" stroke-linecap="round"/>`
      }</g>`;
      break;
    case 'play':
      fx = `<circle cx="80" cy="86" r="8" fill="#FDE047" stroke="#F59E0B" stroke-width="1.8"/><path d="M73 83 Q80 88 87 83" fill="none" stroke="#FB7185" stroke-width="2"/>`;
      break;
    case 'brush':
      fx = `<g transform="translate(78 44) rotate(24)"><rect x="-5" y="-14" width="10" height="18" rx="3" fill="#C084FC" stroke="#7E22CE" stroke-width="1.4"/><path d="M-4 4 L4 4 L3 10 L-3 10 Z" fill="#FDE68A"/>${[
        [3, 3],
        [12, -2],
        [9, 8],
      ]
        .map(([x, y]) => `<path d="M${x - 2} ${y - 2} L${x} ${y - 6} L${x + 2} ${y - 2} L${x + 6} ${y} L${x + 2} ${y + 2} L${x} ${y + 6} L${x - 2} ${y + 2} L${x - 6} ${y} Z" fill="#FEF08A"/>`)
        .join('')}</g>`;
      break;
    case 'wash':
      fx = `<g fill="none" stroke="#38BDF8" stroke-width="1.6">${[
        [22, 30, 5],
        [76, 34, 4],
        [80, 60, 6],
        [18, 64, 4],
        [60, 14, 3.5],
      ]
        .map(([x, y, r]) => `<circle cx="${x}" cy="${y}" r="${r}" fill="rgba(224,242,254,0.9)"/>`)
        .join('')}</g><path d="M30 30 C34 20, 44 24, 44 30 C48 22, 58 24, 56 31 C62 28, 66 34, 62 38 L32 38 C26 36, 26 31, 30 30 Z" fill="#FFFFFF" stroke="#BAE6FD" stroke-width="1.6"/>`;
      break;
    case 'pet':
      fx = `<path d="M30 24 C24 18, 20 26, 30 31 C40 26, 36 18, 30 24 Z" fill="#FB7185"/><path d="M72 14 C67 9, 64 16, 72 20 C80 16, 77 9, 72 14 Z" fill="#F9A8D4"/><path d="M84 34 C80 30, 78 35, 84 38 C90 35, 88 30, 84 34 Z" fill="#FB7185"/>`;
      break;
    case 'sleep':
      fx = '';
      break;
  }
  const zzz =
    sleeping && !opts.hideZzz
      ? `<g fill="#A78BFA" font-family="'Comic Sans MS','Microsoft YaHei',sans-serif" font-weight="700"><text x="72" y="26" font-size="13">z</text><text x="82" y="14" font-size="10">z</text></g>`
      : '';
  // 头和五官单独成组：醒着时直接放在身体上方，睡觉时整体放低并歪一点，枕在趴卧的身体上。
  // withParts（醒着的站姿）：耳朵和口鼻各包一层，供局部动画用；睡姿保持原来的写法不变。
  const headInner = (withParts = false): string => {
    const ears = EAR[kind](c, s);
    const muzzle = kind === 'duck' ? beak : nose + mouth + whiskers;
    return `
    ${withParts ? part('pet-ears', ears) : ears}
    <circle cx="50" cy="46" r="25" fill="${c}" stroke="${s}" stroke-width="2.2"/>
    ${spots}
    ${eye(40)}${eye(60)}
    <ellipse cx="33" cy="55" rx="4.5" ry="2.8" fill="#FDA4AF" opacity="0.7"/>
    <ellipse cx="67" cy="55" rx="4.5" ry="2.8" fill="#FDA4AF" opacity="0.7"/>
    ${withParts ? part('pet-muzzle', muzzle) : muzzle}
    ${matching || accessorySVG(opts.accessory)}`;
  };
  const pawFill = kind === 'duck' ? '#FB923C' : c;
  const pawStroke = kind === 'duck' ? '#C2410C' : s;

  const frontInner = sleeping
    ? `
    <ellipse class="pet-ground-shadow" cx="50" cy="94" rx="36" ry="4.5" fill="rgba(219,39,119,0.12)"/>
    <ellipse cx="50" cy="80" rx="31" ry="14" fill="${c}" stroke="${s}" stroke-width="2.2"/>
    <ellipse cx="50" cy="84" rx="16" ry="6" fill="#FFF" opacity="0.55"/>
    ${TAIL[kind](c, s)}
    ${lyingPaws(kind, pawFill, pawStroke, 35, 65, 91.5, 91.5)}
    <g transform="translate(0 15) rotate(-5 50 46)">${headInner()}</g>
    ${zzz}`
    : `
    <ellipse class="pet-ground-shadow" cx="50" cy="94" rx="25" ry="4.5" fill="rgba(219,39,119,0.12)"/>
    ${part('pet-tail', TAIL[kind](c, s))}
    ${rigFeet ? part('pet-feet', feet) : ''}
    <g class="pet-chest"><ellipse cx="50" cy="76" rx="21" ry="17" fill="${c}" stroke="${s}" stroke-width="2.2"/></g>
    ${duckWings}
    ${rigFeet ? '' : part('pet-feet', feet)}
    <g class="pet-belly"><ellipse cx="50" cy="80" rx="11" ry="8" fill="#FFF" opacity="0.55"/></g>
    ${part('pet-head', headInner(true))}
    ${zzz}${fx}`;

  const sideInner = renderPetSideInner(kind, c, s, dark, sleeping, happy, opts.accessory, opts.hideZzz, matching);
  const body =
    facing === 'up' && !sleeping ? `
      <ellipse class="pet-ground-shadow" cx="50" cy="94" rx="25" ry="4.5" fill="rgba(219,39,119,0.12)"/>
      ${part('pet-head',part('pet-ears',EAR[kind](c,s))+`<circle cx="50" cy="46" r="24" fill="${c}" stroke="${s}" stroke-width="2.2"/>${spots}${matching}`)}
      ${part('pet-feet',feet)}
      <g class="pet-chest"><ellipse cx="50" cy="74" rx="23" ry="18" fill="${c}" stroke="${s}" stroke-width="2.2"/></g>
      ${duckWings}${part('pet-tail',TAIL[kind](c,s))}` :
    facing === 'right' || facing === 'up'
      ? sideInner
      : facing === 'left'
        ? `<g transform="translate(100 0) scale(-1 1)">${sideInner}</g>`
        : frontInner;

  return `<svg width="${opts.size ?? 96}" height="${opts.size ?? 96}" viewBox="0 0 100 100" class="pet-svg" data-facing="${facing}" data-expression="${sleeping ? 'sleeping' : happy ? 'happy' : 'awake'}" data-pose="${sleeping ? 'lying' : 'upright'}" role="img" aria-label="${def.name}">
    ${body}
  </svg>`;
}

function renderPetSideInner(
  kind: PetKind,
  c: string,
  s: string,
  dark: string,
  sleeping: boolean,
  happy: boolean,
  accessory?: string,
  hideZzz?: boolean,
  matching = '',
): string {
  const sideTail =
    kind === 'rabbit'
      ? `<circle cx="21" cy="70" r="8" fill="${c}" stroke="${s}" stroke-width="2.1"/>`
      : kind === 'duck'
        ? `<path d="M13 64 L31 68 L26 77 Z" fill="${c}" stroke="${s}" stroke-width="2" stroke-linejoin="round"/>`
        : `<path d="M33 70 C10 66, 9 47, 18 44" fill="none" stroke="${s}" stroke-width="7" stroke-linecap="round"/><path d="M33 70 C10 66, 9 47, 18 44" fill="none" stroke="${c}" stroke-width="4.2" stroke-linecap="round"/>`;
  const sideEar =
    kind === 'rabbit'
      ? `<ellipse cx="56" cy="22" rx="7" ry="18" transform="rotate(-16 56 22)" fill="${c}" stroke="${s}" stroke-width="2.2"/><ellipse cx="56" cy="24" rx="3.4" ry="11" transform="rotate(-16 56 24)" fill="#FFC2DF"/>`
      : kind === 'cat'
        ? `<path d="M48 34 L50 12 L68 28 Z" fill="${c}" stroke="${s}" stroke-width="2.2" stroke-linejoin="round"/><path d="M52 30 L53 19 L63 28 Z" fill="#F9A8D4"/>`
        : kind === 'dog'
          ? `<ellipse cx="53" cy="48" rx="9" ry="15" transform="rotate(14 53 48)" fill="#C98852" stroke="${s}" stroke-width="2.2"/>`
          : `<path d="M54 24 Q60 12 65 24 Z" fill="${c}" stroke="${s}" stroke-width="2"/>`;
  const sideEye = sleeping
    ? `<path d="M68 46 Q73 42 78 46" fill="none" stroke="${dark}" stroke-width="2.4" stroke-linecap="round"/>`
    : happy
      ? `<path d="M68 48 Q73 41 78 48" fill="none" stroke="${dark}" stroke-width="2.4" stroke-linecap="round"/>`
      : `<circle cx="72" cy="46" r="3.2" fill="${dark}"/><circle cx="71" cy="45" r="1.1" fill="#fff"/>`;
  const pawFill = kind === 'duck' ? '#FB923C' : c;
  const pawStroke = kind === 'duck' ? '#C2410C' : s;
  const sideMuzzle =
    kind === 'duck'
      ? `<path d="M80 48 Q93 48 92 55 Q86 60 78 56 Z" fill="#FB923C" stroke="#C2410C" stroke-width="1.6"/>`
      : `<ellipse cx="83" cy="52" rx="3.2" ry="2.4" fill="${kind === 'dog' ? '#4A2511' : '#FB7185'}"/><path d="M81 56 Q77 60 73 57" fill="none" stroke="${dark}" stroke-width="1.6" stroke-linecap="round"/>`;
  if (sleeping) {
    // 趴卧：身体摊平贴地，四条跑动的腿收成两只前爪，头放低枕在前爪后面。
    return `
    <ellipse class="pet-ground-shadow" cx="50" cy="94" rx="38" ry="4.5" fill="rgba(219,39,119,0.12)"/>
    ${sideTail}
    <ellipse cx="44" cy="82" rx="33" ry="12.5" fill="${c}" stroke="${s}" stroke-width="2.2"/>
    <ellipse cx="46" cy="86" rx="18" ry="5.5" fill="#FFFFFF" opacity="0.45"/>
    ${lyingPaws(kind, pawFill, pawStroke, 90, 76, 91, 92.5)}
    <g transform="translate(3 18) rotate(6 65 46)">
      <circle cx="65" cy="46" r="22" fill="${c}" stroke="${s}" stroke-width="2.2"/>
      ${sideEar}
      ${sideEye}
      <ellipse cx="67" cy="54" rx="4.2" ry="2.6" fill="#FDA4AF" opacity="0.72"/>
      ${sideMuzzle}
      ${accessory ? `<g transform="translate(15 0)">${matching || accessorySVG(accessory)}</g>` : ''}
    </g>
    ${hideZzz ? '' : `<g fill="#A78BFA" font-family="'Comic Sans MS','Microsoft YaHei',sans-serif" font-weight="700"><text x="82" y="34" font-size="13">z</text><text x="91" y="22" font-size="10">z</text></g>`}
  `;
  }
  const feet = sideFeet(kind, pawFill, pawStroke);
  return `
    <ellipse class="pet-ground-shadow" cx="50" cy="94" rx="28" ry="4.5" fill="rgba(219,39,119,0.12)"/>
    ${part('pet-tail', sideTail)}
    <!-- 奔跑四足（真实物种足形） -->
    ${part('pet-feet pet-feet-hind', feet.hind)}${part('pet-feet pet-feet-front', feet.front)}
    <!-- 3/4 横向身体 -->
    ${part(
      'pet-torso',
      `<ellipse cx="48" cy="72" rx="26" ry="16" fill="${c}" stroke="${s}" stroke-width="2.2"/>
    <ellipse cx="50" cy="78" rx="14" ry="7" fill="#FFFFFF" opacity="0.45"/>`,
    )}
    <!-- 3/4 头部 -->
    ${part(
      'pet-head',
      `<circle cx="65" cy="46" r="22" fill="${c}" stroke="${s}" stroke-width="2.2"/>
    ${part('pet-ears', sideEar)}
    ${sideEye}
    <ellipse cx="67" cy="54" rx="4.2" ry="2.6" fill="#FDA4AF" opacity="0.72"/>
    ${part('pet-muzzle', sideMuzzle)}
    ${accessory ? `<g transform="translate(15 0)">${matching || accessorySVG(accessory)}</g>` : ''}`,
    )}
  `;
}

/** 一次输出正面 + 侧面两层内部片段，供房间 60fps 零重建切换轻四向 */
export function renderPet4DirInner(kind: PetKind, def: PetDef, opts: Omit<PetRenderOptions, 'facing'> = {}): string {
  const stripSvg = (svg: string) => svg.replace(/^<svg[^>]*>/, '').replace(/<\/svg>$/, '');
  const sleeping = Boolean(opts.sleeping || opts.action === 'sleep');
  const pose = sleeping ? 'lying' : 'upright';
  const front = stripSvg(renderPetSVG(kind, def, { ...opts, rig:true, facing: 'down', size: 100 }));
  const side = stripSvg(renderPetSVG(kind, def, { ...opts, facing: 'right', size: 100 }));
  const back = sleeping ? '' : stripSvg(renderPetSVG(kind,def,{...opts,rig:true,facing:'up',size:100}));
  return `<g class="pet-view-back" data-pose="${pose}">${back}</g><g class="pet-view-front" data-pose="${pose}">${front}</g><g class="pet-view-side" data-pose="${pose}">${side}</g>`;
}
