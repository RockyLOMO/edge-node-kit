import { teddyArtwork } from '../home/furniture';
/**
 * 分层角色渲染器。沿用原型的 320×400 坐标系：
 * 脚底 y≈382、眼睛 y≈148、头顶 y≈70、手 (96,268) / (224,268)。
 * 层叠顺序固定：背部装饰 → 后发 → 身体与服装 → 面部妆容 → 前发 → 头饰 → 手持物。
 * 每次渲染的 defs id 都带实例前缀，多个角色同页不会冲突。
 */
import type { Content } from '../../core/content';
import { residentHair, residentHead, residentNeck } from './residentDetails';
import type { PetRecord } from '../../core/types';
import { renderPetSVG } from './pets';
import { SEAT_HIP_CANVAS_Y } from '../../core/scene/interaction/seatTypes';
import type { ActorArtFrame } from '../../core/scene/actor/indoorActorProfile';
import type { BodyType, Expression, FacingDir, HumanBodyProfileId, ItemDef, Look, NpcUniform, Outfit, Pose, Species } from '../../core/types';
import { normalizeOutfit } from '../../core/save/default';
import { resolveVisibleOutfit } from '../../../../shared/actor/clothing';
import {
  handheldDesignOf,
  heldInHand,
  renderBagArtworkInner,
  renderEquippedBagsLayers,
  renderHandheldArtworkInner,
  type CharacterEquippedBagsView,
} from '../inventory/bagArt';
import { WEARABLE_BAG_SKIN_MAP } from '../../core/inventory/inventory';
import {
  type ArmSegment,
  type Carry,
  type LimbPoseInput,
  renderFootArt,
  renderHandArt,
  resolveLimbPose,
  shirtLegsFor,
  shoeCutOf,
  sockHeightOf,
  sockColorsOf,
  renderSockTube,
  sockShinTopOf,
  type AnatomicalSide,
  type FootAnchor,
  type FootArt,
  type FootwearState,
  type GripId,
  type HandColors,
  type LegRect,
  type LimbPose,
  type LimbView,
} from './limbs';
import { scopeIds, svgUid } from '../uid';
import { renderShoppingCartSVG, shoppingCartGeometry } from '../objects/shoppingCart';
import { renderHandBagMarkup, renderHandheldMarkup } from '../inventory/bagArt';
import { renderSkuCargoCrate } from '../fixtures/marketFixtures';
import { NEW_BANGS, SHIRT_COLLAR, SHIRT_SHORTS, newCrownSVG, newDressSVG, newHairBack, newWandHead, newWingsSVG } from './wardrobe';
import {
  BASE_GARMENT_SPECS,
  CLOTHING_PALETTES,
  getGarmentSpec,
  renderGarmentLayers,
  usesModernClothingPipeline,
  type LegTubeSpec,
  type LegwearSpec,
  type RenderedGarmentLayers,
  type SleeveLayerSpec,
  type SleeveStrokeSpec,
} from './clothing';
import { resolveUniformPlan, type UniformRenderPlan } from './uniformGarments';
import { mixGarmentHex, sockDesignOf, starPath } from './clothingArt';
import { renderContinuousPantGroup, type PantArtStyle, type PantRuntimeParams } from './pantArt';
import { splitPaletteSuffix } from './clothingPalettes';
import { crownSeatY, gradientHairColorOf, hairBackArt, hairDesignOf, hairFrontArt, hairSideBackArt, hairSideTopArt } from './hairArt';
import { headwearArt, headwearDesignOf, isHairClip, type HeadwearView } from './headwearArt';

export type CharacterProp = 'none' | 'microphone' | 'cart' | 'basket' | 'tray' | 'trolley' | 'box';
export type ActorGesture =
  | 'none'
  | 'cover_eyes'
  | 'pat'
  | 'brush'
  | 'bath_scrub'
  | 'hug_teddy'
  | 'give_toy'
  | 'hold_box'
  | 'scan'
  | 'offer_cash'
  | 'laser_point'
  | 'point'
  /** Upper-body actions can also be used on a seated rig. */
  | 'wave'
  | 'scoop'
  | 'taste'
  | 'water'
  /** 48 号：司机双手握方向盘（配合坐姿使用） */
  | 'steer'
  /** 48 号：右手捏着公交卡刷卡 */
  | 'tap_card';

/**
 * 「举激光笔」时笔尖相对人物脚底的位置（房间世界坐标，人物朝右时的偏移；朝左时 x 取反）。
 * 和 gestureOverlaySVG 里 laser_point 的画法保持一致，房间用它当激光光束的起点。
 */
const LASER_ANGLE=-24;
const LASER_REACH=20;
export function laserTipOffset(bodyType:BodyType='girl'){
  const {palm}=resolveLimbPose({facing:'down',pose:'stand',bodyType,gesture:'laser_point'}).hands.left;
  const a=LASER_ANGLE*Math.PI/180;
  return {x:(palm.x+LASER_REACH*Math.cos(a)-160)*.33,y:(palm.y+LASER_REACH*Math.sin(a)-360)*.33};
}

export interface BodyProfileScale {
  readonly heightScale: number;
  readonly widthScale: number;
  readonly shoulderBoost: number;
  readonly defaultBodyType: BodyType;
}

/** Doc 38 §8.2 六种共享人类体型预设（相对玩家标准身高的比例与肩宽） */
export const HUMAN_BODY_PROFILES: Readonly<Record<HumanBodyProfileId, BodyProfileScale>> = {
  adult_man: { heightScale: 1.13, widthScale: 1.09, shoulderBoost: 8, defaultBodyType: 'boy' },
  adult_woman: { heightScale: 1.11, widthScale: 1.03, shoulderBoost: 2, defaultBodyType: 'girl' },
  young_man: { heightScale: 1.06, widthScale: 1.04, shoulderBoost: 4, defaultBodyType: 'boy' },
  young_woman: { heightScale: 1.05, widthScale: 1.01, shoulderBoost: 0, defaultBodyType: 'girl' },
  young_boy: { heightScale: 0.85, widthScale: 0.94, shoulderBoost: 0, defaultBodyType: 'boy' },
  young_girl: { heightScale: 0.85, widthScale: 0.94, shoulderBoost: 0, defaultBodyType: 'girl' },
};

export interface CharacterRenderOptions {
  /** A portrait can place the actual pet between the palms of the two-arm hug pose. */
  heldPet?: PetRecord;
  handItems?:Partial<Record<AnatomicalSide,string>>;
  handPreview?: {inspect?:(pose:LimbPose,facing:FacingDir)=>void;grip?:GripId;width?:number;angles?:LimbPoseInput['preview'];grips?:Partial<Record<AnatomicalSide,GripId>>};
  expression?: Expression;
  pose?: Pose;
  /** 区分真实席地盘坐/屈膝坐地与椅子坐姿（修复图 4 悬浮红粉圆环） */
  floorSit?: boolean;
  /** A real bench supplies its support plane. Keep it fixed while scaling a seated body. */
  seatContact?: boolean;
  species?: Species;
  /** 四向朝向（默认正面 down；up 背面；right 3/4 侧面；left 为 right 水平镜像） */
  facing?: FacingDir;
  /** 职业装覆盖（镇长/超市/面包/理发/服饰/银行保安/男女柜员/餐饮员） */
  uniform?: NpcUniform;
  /** 共享 6 体型预设（不改变玩家原有默认比例） */
  bodyProfile?: HumanBodyProfileId;
  /** 人与宠物/工作互动手势覆盖 */
  gesture?: ActorGesture;
  /** 物理随身背包与左右手提包（传入时自动抑制旧装饰 outfit.bag 双画） */
  equippedBags?: CharacterEquippedBagsView;
  /** 手持/推行道具：购物车/购物篮/甜品托盘/补货车/纸箱 */
  prop?: CharacterProp;
  /** 道具中装入的彩色小物件颜色或标识（最多绘制 5 个） */
  propItems?: string[];
  /** 补货 / 载货时展示的具体 SKU id 列表：画真实商品原画而不是通用纸箱 */
  cargoSkus?: readonly string[];
  /** 关闭眨眼动画（照片、缩略图） */
  still?: boolean;
  /** 仅渲染期的儿童友好泳衣/洗澡装扮覆盖，绝不改动存档中的真实装扮（B08 修复） */
  bathMode?: boolean;
  /** 47 号 §4.2：上床睡觉时视觉上脱掉鞋子（不写存档），避免与被子图层冲突；袜子照常显示 */
  sleeping?: boolean;
  className?: string;
  label?: string;
  shadow?: boolean;
}

const SKINS: Record<string, { base: string; leg: string; light: string; dark: string; stroke: string }> = {
  peach: { base: '#FFE2CE', leg: '#FFE6D5', light: '#FFF2E6', dark: '#FFE0CC', stroke: '#F5C2A8' },
  cream: { base: '#FFF0E2', leg: '#FFF3E8', light: '#FFF9F2', dark: '#FFE9D6', stroke: '#F8D6C0' },
  honey: { base: '#F5CFAE', leg: '#F6D6B8', light: '#FBE3CB', dark: '#EDBF99', stroke: '#D9A077' },
  cocoa: { base: '#B97B56', leg: '#BE835E', light: '#D19A74', dark: '#A96A46', stroke: '#8A5234' },
};

/** 第一人称手部和人物使用相同的肤色。 */
export function skinPaletteOf(skin: string | null | undefined): Readonly<(typeof SKINS)[string]> {
  return skin && Object.hasOwn(SKINS, skin) ? SKINS[skin] : SKINS.peach;
}

const IRIS: Record<string, [string, string, string]> = {
  violet: ['#4C1D95', '#9333EA', '#F472B6'],
  brown: ['#3B2110', '#8B5A2B', '#D9A066'],
  blue: ['#1E3A8A', '#2563EB', '#7DD3FC'],
  green: ['#064E3B', '#059669', '#6EE7B7'],
};

// 统一复用 renderers/uid.ts 的全局实例作用域，不再维护独立 uidCounter

function star(cx: number, cy: number, r: number, fill: string, opacity = 1): string {
  const s = r * 0.42;
  return `<path d="M${cx} ${cy - r} L${cx + s} ${cy - s} L${cx + r} ${cy} L${cx + s} ${cy + s} L${cx} ${cy + r} L${cx - s} ${cy + s} L${cx - r} ${cy} L${cx - s} ${cy - s} Z" fill="${fill}" opacity="${opacity}"/>`;
}

function heart(cx: number, cy: number, r: number, fill: string, opacity = 1): string {
  return `<path d="M${cx} ${cy + r} C${cx - r * 0.9} ${cy + r * 0.2}, ${cx - r} ${cy - r * 0.7}, ${cx - r * 0.45} ${cy - r * 0.75} C${cx - r * 0.1} ${cy - r * 0.8}, ${cx} ${cy - r * 0.4}, ${cx} ${cy - r * 0.35} C${cx} ${cy - r * 0.4}, ${cx + r * 0.1} ${cy - r * 0.8}, ${cx + r * 0.45} ${cy - r * 0.75} C${cx + r} ${cy - r * 0.7}, ${cx + r * 0.9} ${cy + r * 0.2}, ${cx} ${cy + r} Z" fill="${fill}" opacity="${opacity}"/>`;
}

/** 头发上的柔光：顶部一圈白色高光往下淡出，发梢带一点阴影，像水彩晕染出来的层次。盖在头发形状的上面 */
function hairSheen(d: string, uid: string): string {
  return `<path d="${d}" fill="url(#hairSheen_${uid})"/>`;
}

function backHair(style: string, color: string, shade: string): string {
  // 55 号新增的 24 款发型：按款式表出图（后发 + 头顶造型）
  const design = hairDesignOf(style);
  if (design) return `<g class="layer-back-hair">${hairBackArt(design, color, shade)}</g>`;
  const extra = newHairBack(style, color, shade);
  if (extra) return `<g class="layer-back-hair">${extra}</g>`;
  switch (style) {
    case 'twin':
      return `<g class="layer-back-hair">
        <path d="M104 128 C68 135, 52 195, 66 252 C74 282, 100 288, 108 265 C102 238, 108 188, 114 152 Z" fill="${color}" stroke="${shade}" stroke-width="2.6"/>
        <path d="M216 128 C252 135, 268 195, 254 252 C246 282, 220 288, 212 265 C218 238, 212 188, 206 152 Z" fill="${color}" stroke="${shade}" stroke-width="2.6"/>
        <circle cx="102" cy="134" r="10" fill="#FF85B8" stroke="#fff" stroke-width="2"/>
        <circle cx="218" cy="134" r="10" fill="#FF85B8" stroke="#fff" stroke-width="2"/>
        <ellipse cx="160" cy="132" rx="64" ry="60" fill="${color}" stroke="${shade}" stroke-width="2.5"/>
      </g>`;
    case 'bob':
      return `<g class="layer-back-hair">
        <path d="M98 124 C88 160, 90 190, 104 206 C120 216, 200 216, 216 206 C230 190, 232 160, 222 124 C212 78, 108 78, 98 124 Z" fill="${color}" stroke="${shade}" stroke-width="2.6"/>
      </g>`;
    case 'buns':
      return `<g class="layer-back-hair">
        <circle cx="104" cy="82" r="21" fill="${color}" stroke="${shade}" stroke-width="2.5"/>
        <circle cx="216" cy="82" r="21" fill="${color}" stroke="${shade}" stroke-width="2.5"/>
        <path d="M92 90 Q104 76 116 90" fill="none" stroke="rgba(255,255,255,0.6)" stroke-width="3.5" stroke-linecap="round"/>
        <path d="M204 90 Q216 76 228 90" fill="none" stroke="rgba(255,255,255,0.6)" stroke-width="3.5" stroke-linecap="round"/>
        <ellipse cx="160" cy="132" rx="64" ry="60" fill="${color}" stroke="${shade}" stroke-width="2.5"/>
      </g>`;
    case 'curly':
      return `<g class="layer-back-hair">
        <path d="M96 126 C84 180, 86 226, 98 258 C120 274, 200 274, 222 258 C234 226, 236 180, 224 126 C214 78, 106 78, 96 126 Z" fill="${color}" stroke="${shade}" stroke-width="2.6"/>
        ${[
          [100, 268],
          [124, 284],
          [150, 290],
          [176, 288],
          [202, 278],
          [222, 258],
          [86, 236],
          [234, 232],
        ]
          .map(([x, y], i) => `<circle cx="${x}" cy="${y}" r="${15 - (i % 2)}" fill="${color}" stroke="${shade}" stroke-width="2.4"/>`)
          .join('')}
      </g>`;
    case 'pony':
      return `<g class="layer-back-hair">
        <path d="M212 108 C252 92, 276 128, 266 182 C260 214, 244 240, 230 240 C242 198, 240 150, 208 128 Z" fill="${color}" stroke="${shade}" stroke-width="2.6"/>
        <circle cx="222" cy="112" r="7" fill="#FF85B8" stroke="#fff" stroke-width="2"/>
        <ellipse cx="160" cy="132" rx="64" ry="60" fill="${color}" stroke="${shade}" stroke-width="2.5"/>
      </g>`;
    default:
      return `<g class="layer-back-hair">
        <path d="M96 126 C84 185, 86 246, 100 284 C122 298, 198 298, 220 284 C234 246, 236 185, 224 126 C214 78, 106 78, 96 126 Z" fill="${color}" stroke="${shade}" stroke-width="2.6"/>
      </g>`;
  }
}

function frontHair(style: string, color: string, shade: string, uid: string): string {
  // 55 号新增的 24 款发型：按款式表出图（刘海 + 鬓发）
  const design = hairDesignOf(style);
  if (design) return hairFrontArt(design, color, shade, (d) => hairSheen(d, uid));
  const base = (d: string) => `<g class="layer-front-hair">
        <path d="${d}" fill="${color}" stroke="${shade}" stroke-width="2.4" stroke-linejoin="round"/>
        ${hairSheen(d, uid)}
        <path d="M126 92 Q146 84 166 90" fill="none" stroke="rgba(255,255,255,0.62)" stroke-width="4.5" stroke-linecap="round"/>
        <path d="M178 93 Q188 95 194 101" fill="none" stroke="rgba(255,255,255,0.55)" stroke-width="3.5" stroke-linecap="round"/>
      </g>`;
  if (NEW_BANGS[style]) return base(NEW_BANGS[style]);
  switch (style) {
    case 'bob':
      return base(
        'M102 136 C100 84, 134 68, 160 70 C186 68, 220 84, 218 136 C210 128, 196 124, 186 128 C178 122, 168 124, 160 128 C152 124, 142 122, 134 128 C124 124, 110 128, 102 136 Z',
      );
    case 'buns':
      return base(
        'M102 136 C100 84, 134 68, 160 70 C186 68, 220 84, 218 136 C208 116, 196 104, 166 104 C163 108, 162 112, 160 118 C158 112, 157 108, 154 104 C124 104, 112 116, 102 136 Z',
      );
    case 'pony':
      return base('M102 136 C100 84, 134 68, 160 70 C186 68, 220 84, 218 136 C204 112, 180 104, 150 112 C132 118, 118 124, 102 136 Z');
    default:
      return base(
        'M102 136 C100 84, 134 68, 160 70 C186 68, 220 84, 218 136 C210 116, 198 110, 190 124 C185 108, 172 104, 164 123 C156 105, 140 106, 134 124 C126 110, 112 116, 102 136 Z',
      );
  }
}

function ears(species: Species): string {
  switch (species) {
    case 'rabbit':
      return `<g class="layer-ears">
        <ellipse cx="126" cy="42" rx="12" ry="30" transform="rotate(-9 126 42)" fill="#FFFFFF" stroke="#F472B6" stroke-width="2.5"/>
        <ellipse cx="126" cy="46" rx="6" ry="19" transform="rotate(-9 126 46)" fill="#FFC2DF"/>
        <ellipse cx="194" cy="42" rx="12" ry="30" transform="rotate(9 194 42)" fill="#FFFFFF" stroke="#F472B6" stroke-width="2.5"/>
        <ellipse cx="194" cy="46" rx="6" ry="19" transform="rotate(9 194 46)" fill="#FFC2DF"/>
      </g>`;
    case 'kitty':
      return `<g class="layer-ears">
        <path d="M110 78 L100 32 L148 60 Z" fill="#FEF3C7" stroke="#D97706" stroke-width="2.6" stroke-linejoin="round"/>
        <path d="M116 70 L110 44 L138 60 Z" fill="#F9A8D4"/>
        <path d="M210 78 L220 32 L172 60 Z" fill="#FEF3C7" stroke="#D97706" stroke-width="2.6" stroke-linejoin="round"/>
        <path d="M204 70 L210 44 L182 60 Z" fill="#F9A8D4"/>
      </g>`;
    case 'bear':
      return `<g class="layer-ears">
        <circle cx="104" cy="80" r="21" fill="#E5AE78" stroke="#92400E" stroke-width="2.6"/>
        <circle cx="104" cy="80" r="10" fill="#FDE68A"/>
        <circle cx="216" cy="80" r="21" fill="#E5AE78" stroke="#92400E" stroke-width="2.6"/>
        <circle cx="216" cy="80" r="10" fill="#FDE68A"/>
      </g>`;
    case 'fox':
      return `<g class="layer-ears">
        <path d="M106 82 L92 18 L154 58 Z" fill="#FDBA74" stroke="#C2410C" stroke-width="2.6" stroke-linejoin="round"/>
        <path d="M114 70 L106 34 L144 58 Z" fill="#FFFFFF"/>
        <path d="M214 82 L228 18 L166 58 Z" fill="#FDBA74" stroke="#C2410C" stroke-width="2.6" stroke-linejoin="round"/>
        <path d="M206 70 L214 34 L176 58 Z" fill="#FFFFFF"/>
      </g>`;
    case 'sheep':
      return `<g class="layer-ears">
        <ellipse cx="98" cy="140" rx="12" ry="18" transform="rotate(18 98 140)" fill="#FFF7D6" stroke="#D97706" stroke-width="2.4"/>
        <ellipse cx="222" cy="140" rx="12" ry="18" transform="rotate(-18 222 140)" fill="#FFF7D6" stroke="#D97706" stroke-width="2.4"/>
        <circle cx="128" cy="74" r="13" fill="#FFFDF5" stroke="#E9D5FF" stroke-width="2"/>
        <circle cx="152" cy="66" r="14" fill="#FFFDF5" stroke="#E9D5FF" stroke-width="2"/>
        <circle cx="178" cy="70" r="13" fill="#FFFDF5" stroke="#E9D5FF" stroke-width="2"/>
      </g>`;
    default:
      return '';
  }
}

function wingsSVG(item: ItemDef | undefined, uid: string): string {
  if (!item || item.none) return '';
  const extra = newWingsSVG(item);
  if (extra) return `<g class="layer-wings" transform="translate(10 115) scale(5 4.6)">${extra}</g>`;
  const variant = item.variant ?? 'plain';
  const butterfly = variant === 'butterfly';
  // 梦幻蝶翼：一圈彩虹色；樱花水晶翅：黄 → 粉 → 紫；其余是从浅色到主题色的渐变
  const grad = variant === 'sakura' ? `url(#wingSakura_${uid})` : butterfly ? `url(#wingRainbow_${uid})` : `url(#wing_${uid})`;
  const light = variant === 'sakura' ? '#FEF08A' : butterfly ? '#FFF7BA' : variant === 'plain' && item.color === '#93C5FD' ? '#E0F2FE' : '#FFE4F2';
  const glow =
    variant === 'sakura'
      ? star(92, 285, 7, '#FEF08A') + star(228, 285, 7, '#FEF08A') + star(160, 232, 5, '#FFFFFF')
      : butterfly
        ? star(92, 285, 7, '#FFFFFF') + star(228, 285, 7, '#FFFFFF') + star(160, 232, 5, '#FDE047')
        : '';
  // 蝶翼下方的两对翅膀上各有一枚圆斑
  const spots = butterfly
    ? `<circle cx="98" cy="292" r="8" fill="#FDE047" opacity="0.92"/><circle cx="222" cy="292" r="8" fill="#FDE047" opacity="0.92"/><circle cx="72" cy="198" r="4" fill="#A78BFA" opacity="0.8"/><circle cx="248" cy="198" r="4" fill="#A78BFA" opacity="0.8"/>`
    : '';
  return `<defs>
      <linearGradient id="wing_${uid}" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="${light}"/>
        <stop offset="100%" stop-color="${item.color}"/>
      </linearGradient>
      <linearGradient id="wingSakura_${uid}" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#FEF08A"/>
        <stop offset="50%" stop-color="#F9A8D4"/>
        <stop offset="100%" stop-color="#C084FC"/>
      </linearGradient>
      <linearGradient id="wingRainbow_${uid}" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#FFF7BA"/>
        <stop offset="40%" stop-color="#F9A8D4"/>
        <stop offset="75%" stop-color="#C4B5FD"/>
        <stop offset="100%" stop-color="#93C5FD"/>
      </linearGradient>
    </defs>
    <g class="layer-wings">
      <path d="M155 215 C95 145, 22 145, 36 210 C46 250, 98 252, 138 242 C85 260, 56 305, 86 322 C112 336, 146 292, 155 262 Z" fill="${grad}" stroke="#FFFFFF" stroke-width="2.5" opacity="0.92"/>
      <path d="M165 215 C225 145, 298 145, 284 210 C274 250, 222 252, 182 242 C235 260, 264 305, 234 322 C208 336, 174 292, 165 262 Z" fill="${grad}" stroke="#FFFFFF" stroke-width="2.5" opacity="0.92"/>
      ${spots}
      <circle cx="72" cy="198" r="7" fill="#FFFFFF" opacity="0.65"/>
      <circle cx="248" cy="198" r="7" fill="#FFFFFF" opacity="0.65"/>
      ${glow}
    </g>`;
}

// ───────────────────── 衬衫（43 号 H12：蓝衬衫）─────────────────────
/**
 * 衬衫类衣物（variant = shirt）是「短袖上衣 + 短裤」，不是裙子。
 * 正面站着时和商品图标共用 newDressSVG 的小画件；其余姿势、朝向和坐姿按下面几个轮廓另画，颜色和图标一致。
 */
const isShirt = (dress: ItemDef | undefined): boolean => dress?.variant === 'shirt';
/** 领子和扣子：领口中心放在 (x, y)，默认按正面小画件的 3.2 倍 */
const shirtCollar = (x: number, y: number, sx = 3.2, sy = sx): string => `<g transform="translate(${x} ${y}) scale(${sx} ${sy})">${SHIRT_COLLAR}</g>`;
/** 短袖上衣的轮廓（角色坐标，由小画件按 3.2 倍换算）：正面、背面，站姿和坐姿都通用 */
const SHIRT_TOP = 'M134.4 194.2H185.6L193.6 202.2L209.6 229.4L193.6 242.2L192 235.8V271Q160 280.6 128 271V235.8L126.4 242.2L110.4 229.4L126.4 202.2Z';
/** 站着的短裤（正面 / 背面）：和小画件里的那条是同一个轮廓 */
const SHIRT_SHORTS_STAND = 'M128 269.4H192L197.1 288.6L199 313.6H168.3L160 292.4L151.7 313.6H121L122.9 288.6Z';
/** 坐着的短裤（正面）：裤腿到膝盖，中间露出一点大腿 */
const SHIRT_SHORTS_SIT = 'M126 268H194L202 316H168L160 296L152 316H118Z';
/** 坐着的短裤（背面）：从背后看是一整片，盖住座面 */
const SHIRT_SHORTS_SEAT = 'M126 268H194L202 318H118Z';

function dressSVG(dress: ItemDef, ctx: LimbContext, uid: string, armsMarkupOverride?: string): string {
  const { skin } = ctx;
  const pose = ctx.charPose;
  const aurora = dress.gradient === 'aurora';
  const skirt = aurora ? `url(#auroraDress_${uid})` : `url(#dressGrad_${uid})`;
  const safeColor = dress.none || dress.color === 'none' ? undefined : dress.color;
  const safeAccent = dress.none || dress.accent === 'none' ? undefined : dress.accent;
  const bodice = aurora ? '#F472B6' : safeColor ?? '#FF8AC2';
  const accent = safeAccent ?? '#FFD1E8';
  const trim = dress.trim ?? 'none';
  // 手臂、腿、脚都来自同一次肢体解析；手势替换掉的手臂不在身体层里画（armsMarkupOverride 仅供 Pixi 部件切片，默认 undefined 输出不变）
  const arms = armsMarkupOverride ?? bodyArms(ctx);
  const feet = feetArt(ctx);
  const legs = legsArt(ctx);

  if (ctx.floorSit && isShirt(dress)) {
    return `<g class="layer-dress is-floor-sit-front" data-pose="floor-sit">
      ${feet.under}${legs}${feet.over}
      ${kneelingShorts(SHIRT_SHORTS)}
      <path d="M130 210H190L204 244L186 250V296H134V250L116 244Z" fill="${bodice}" stroke="#FFFFFF" stroke-width="2.2" stroke-linejoin="round"/>
      ${shirtCollar(160, 210)}
      ${arms}
    </g>`;
  }

  if (ctx.floorSit) {
    return `<g class="layer-dress is-floor-sit-front" data-pose="floor-sit">
      ${feet.under}${legs}${feet.over}
      <path d="M134 252H186C204 275 207 302 201 312Q185 320 160 317Q135 320 119 312C113 302 116 275 134 252Z" fill="${skirt}" stroke="#FFFFFF" stroke-width="2.2"/>
      <path d="M140 264Q130 293 130 310M180 264Q190 293 190 310" stroke="#FFF" opacity=".45" stroke-width="3.2" fill="none" stroke-linecap="round"/>
      ${star(160, 300, 7, '#FEF08A')}
      <!-- 上身衣与泡芙袖 -->
      ${armsMarkupOverride === undefined ? `<ellipse cx="122" cy="222" rx="15" ry="13" fill="${accent}" stroke="#FFFFFF" stroke-width="2"/>
      <ellipse cx="198" cy="222" rx="15" ry="13" fill="${accent}" stroke="#FFFFFF" stroke-width="2"/>` : ''}
      <path d="M134 210 C144 220, 176 220, 186 210 L190 254 C176 260, 144 260, 130 254 Z" fill="${bodice}" stroke="#FFFFFF" stroke-width="2.2"/>
      <!-- 双手自然搭在腿侧 -->
      ${arms}
    </g>`;
  }

  // 43 号 H12：衬衫坐着——大腿从短裤里伸出来搭在座面上，小腿垂下
  if (pose === 'sit' && isShirt(dress)) {
    return `<g class="layer-dress is-seated-front" data-pose="sit">
      ${feet.under}
      ${legs}
      ${feet.over}
      <path d="M130 268H190L200 318H120Z" fill="${skin.base}"/>
      <ellipse cx="140" cy="316" rx="14" ry="9" fill="${skin.base}"/>
      <ellipse cx="180" cy="316" rx="14" ry="9" fill="${skin.base}"/>
      <path d="${SHIRT_SHORTS_SIT}" fill="${SHIRT_SHORTS}" stroke="#FFFFFF" stroke-width="2.2" stroke-linejoin="round"/>
      <path d="${SHIRT_TOP}" fill="${bodice}" stroke="#FFFFFF" stroke-width="2.2" stroke-linejoin="round"/>
      ${shirtCollar(160, 194.2)}
      ${arms}
    </g>`;
  }

  // 正面真实椅坐姿（屈膝、裙摆搭在腿面、小腿自然垂下、双臂收拢在膝上，不再拉长直腿）
  if (pose === 'sit') {
    return `<g class="layer-dress is-seated-front" data-pose="sit">
      <!-- 屈膝垂下的小腿与鞋子 -->
      ${feet.under}
      ${legs}
      ${feet.over}
      <!-- 坐姿膝盖弯折弧度 -->
      <ellipse cx="140" cy="316" rx="14" ry="9" fill="${skin.base}"/>
      <ellipse cx="180" cy="316" rx="14" ry="9" fill="${skin.base}"/>
      <!-- 搭在膝上的坐姿裙摆（横向展开、贴合座面高度） -->
      <path d="M134 236 L186 236 C214 256, 226 286, 218 312 C192 324, 128 324, 102 312 C94 286, 106 256, 134 236 Z" fill="${skirt}" stroke="#FFFFFF" stroke-width="2.5"/>
      <path d="M108 304 Q134 316 160 308 Q186 316 212 304" fill="none" stroke="#FFFFFF" stroke-width="2.4" stroke-dasharray="4 3"/>
      ${star(160, 278, 7, '#FEF08A')}
      <!-- 上身衣与泡芙袖 -->
      ${armsMarkupOverride === undefined ? `<ellipse cx="122" cy="208" rx="16" ry="14" fill="${accent}" stroke="#FFFFFF" stroke-width="2"/>
      <ellipse cx="198" cy="208" rx="16" ry="14" fill="${accent}" stroke="#FFFFFF" stroke-width="2"/>` : ''}
      <path d="M134 196 C144 206, 176 206, 186 196 L190 238 C176 245, 144 245, 130 238 Z" fill="${bodice}" stroke="#FFFFFF" stroke-width="2.2"/>
      <!-- 坐姿自然搭在膝上的双臂 -->
      ${arms}
    </g>`;
  }

  const trims: Record<string, string> = {
    none: '',
    starry:
      star(150, 298, 7, '#FEF08A') + star(178, 318, 5.5, '#FFFFFF') + star(132, 328, 5, '#FEF08A') + star(196, 296, 5, '#FEF08A') + star(166, 268, 4, '#FFFFFF'),
    ruffle: `<path d="M90 344 C104 334, 112 358, 128 344 C144 358, 152 336, 168 350 C184 336, 192 358, 208 344 C216 352, 224 350, 230 344 L229 350 C208 362, 112 362, 91 350 Z" fill="${accent}" stroke="#FFFFFF" stroke-width="2"/>`,
    lace: [100, 116, 132, 148, 164, 180, 196, 212, 224]
      .map((x, i) => `<circle cx="${x}" cy="${344 + [0, 3, 5, 6, 6, 6, 5, 3, 0][i]}" r="3.2" fill="#FFFFFF" opacity="0.95"/>`)
      .join(''),
    polka: [
      [146, 280],
      [176, 270],
      [160, 312],
      [132, 318],
      [190, 322],
      [206, 292],
      [118, 292],
    ]
      .map(([x, y]) => `<circle cx="${x}" cy="${y}" r="4.5" fill="#FFFFFF" opacity="0.85"/>`)
      .join(''),
    bows:
      `<path d="M136 296 L126 290 C122 294, 122 299, 126 302 Z M136 296 L146 290 C150 294, 150 299, 146 302 Z" fill="#FFFFFF" stroke="${accent}" stroke-width="1.4"/><circle cx="136" cy="296" r="2.6" fill="#FBBF24"/>` +
      `<path d="M186 326 L176 320 C172 324, 172 329, 176 332 Z M186 326 L196 320 C200 324, 200 329, 196 332 Z" fill="#FFFFFF" stroke="${accent}" stroke-width="1.4"/><circle cx="186" cy="326" r="2.6" fill="#FBBF24"/>`,
    hearts: heart(150, 300, 7, '#FFFFFF', 0.92) + heart(178, 322, 6, '#FECDD3') + heart(132, 330, 5.5, '#FFFFFF', 0.9) + heart(196, 298, 5.5, '#FFFFFF', 0.9),
  };

  const newDress = newDressSVG(dress, skirt);
  return `<g class="layer-dress">
          <!-- 足部（裸足 / 袜 / 鞋）与小腿；站立时由 rig-legs 在身体之前单独输出 -->
          ${ctx.rig ? '' : `${feet.under}${legs}${feet.over}`}
          ${newDress ? `${arms}<g transform="translate(64 183) scale(3.2)">${newDress}</g>` : `
          <!-- 蓬蓬裙底衬白纱与华丽主裙摆（随步态微幅自然摆动） -->
          <g class="rig-skirt" data-pivot="160,236">
          <path d="M104 344 Q122 364 140 348 Q160 366 180 348 Q198 364 216 344 L208 326 L112 326 Z" fill="#FFFFFF" stroke="#FBCFE8" stroke-width="2"/>

          <path d="M134 236 L186 236 C216 266, 236 312, 232 346 C208 358, 182 356, 160 352 C138 356, 112 358, 88 346 C84 312, 104 266, 134 236 Z" fill="${skirt}" stroke="#FFFFFF" stroke-width="2.5"/>
          ${trims[trim] ?? ''}

          <!-- 裙摆装饰高光与花边 -->
          <path d="M138 242 C125 278, 118 318, 118 348" stroke="rgba(255,255,255,0.45)" stroke-width="4" fill="none" stroke-linecap="round"/>
          <path d="M182 242 C195 278, 202 318, 202 348" stroke="rgba(255,255,255,0.45)" stroke-width="4" fill="none" stroke-linecap="round"/>
          <path d="M96 334 Q112 346 128 334 Q144 346 160 334 Q176 346 192 334 Q208 346 224 334" fill="none" stroke="#FFFFFF" stroke-width="2.4" stroke-dasharray="4 3"/>

          <!-- 裙面星光亮片 -->
          <circle cx="132" cy="296" r="3" fill="#FEF08A"/>
          <circle cx="188" cy="292" r="3" fill="#FEF08A"/>
          <circle cx="160" cy="318" r="3.5" fill="#FFFFFF"/>
          ${star(160, 284, 8, '#FEF08A')}
          </g>

          <!-- 双臂 -->
          ${arms}

          <!-- 公主泡芙袖 -->
          ${armsMarkupOverride === undefined ? `<ellipse cx="122" cy="208" rx="17" ry="15" fill="${accent}" stroke="#FFFFFF" stroke-width="2"/>
          <ellipse cx="198" cy="208" rx="17" ry="15" fill="${accent}" stroke="#FFFFFF" stroke-width="2"/>` : ''}

          <!-- 精致上身衣 -->
          <path d="M134 196 C144 206, 176 206, 186 196 L190 238 C176 245, 144 245, 130 238 Z" fill="${bodice}" stroke="#FFFFFF" stroke-width="2.2"/>
          <path d="M148 206 L160 228 L172 206" fill="none" stroke="rgba(255,255,255,0.85)" stroke-width="2.2" stroke-linecap="round"/>

          <!-- 腰间丝带与大蝴蝶结 -->
          <rect x="131" y="232" width="58" height="10" rx="5" fill="#FFFFFF" opacity="0.95"/>
          <path d="M160 237 L144 228 C139 233, 139 243, 144 246 Z" fill="#FFE4F0" stroke="#EC4899" stroke-width="1.5"/>
          <path d="M160 237 L176 228 C181 233, 181 243, 176 246 Z" fill="#FFE4F0" stroke="#EC4899" stroke-width="1.5"/>
          <circle cx="160" cy="237" r="4.5" fill="#FBBF24" stroke="#fff" stroke-width="1.4"/>`}
        </g>`;
}

function faceSVG(
  skin: { base: string; light: string; dark: string; stroke: string },
  lipsColor: string,
  blushColor: string | undefined,
  eyeshadowColor: string | undefined,
  expression: Expression,
  still: boolean,
  uid: string,
  showLegacyJewelry = true,
): string {
  const eyeshadow = eyeshadowColor
    ? `<path d="M119 141 Q134 128 148 140 Q134 136 119 141 Z" fill="${eyeshadowColor}" opacity="0.72"/>
        <path d="M172 140 Q186 128 201 141 Q186 136 172 140 Z" fill="${eyeshadowColor}" opacity="0.72"/>
        <circle cx="127" cy="136" r="1.6" fill="#FFFFFF"/>
        <circle cx="193" cy="136" r="1.6" fill="#FFFFFF"/>`
    : '';
  const blush = blushColor
    ? // 径向渐变的腮红：中间稍深、边缘晕开，比纯色椭圆柔和
      `<ellipse cx="120" cy="162" rx="16" ry="10" fill="url(#blushGrad_${uid})"/>
        <ellipse cx="200" cy="162" rx="16" ry="10" fill="url(#blushGrad_${uid})"/>
        <circle cx="117" cy="160" r="1.4" fill="#FFFFFF" opacity="0.7"/>
        <circle cx="203" cy="160" r="1.4" fill="#FFFFFF" opacity="0.7"/>`
    : '';
  const openEye = (cx: number, cy: number, flip: number) => `<ellipse cx="${cx}" cy="${cy}" rx="12.5" ry="13.5" fill="#FFFFFF"/>
            <ellipse cx="${cx + 0.5 * flip}" cy="${cy + 1}" rx="9.5" ry="11" fill="url(#eyeIris_${uid})"/>
            <circle cx="${cx + 0.5 * flip}" cy="${cy + 2}" r="5" fill="#2E1065"/>
            <circle cx="${cx - 3.5 * flip}" cy="${cy - 4}" r="3.6" fill="#FFFFFF"/>
            <circle cx="${cx + 4.5 * flip}" cy="${cy + 6}" r="1.8" fill="#FFFFFF"/>
            <path d="M${cx - 5.5} ${cy + 7.5} Q${cx} ${cy + 10.5} ${cx + 5.5} ${cy + 7.5}" fill="none" stroke="rgba(255,255,255,0.68)" stroke-width="2" stroke-linecap="round"/>`;
  const browL = 'M119 144 Q134 132 148 143';
  const browR = 'M172 143 Q186 132 201 144';
  const closedL = 'M122 150 Q134 139 146 150';
  const closedR = 'M174 150 Q186 139 198 150';
  const lash = (d: string) => `<path d="${d}" fill="none" stroke="#4A1D42" stroke-width="3.2" stroke-linecap="round"/>`;
  const bothOpen = `<g class="${still ? '' : 'blink'}">${openEye(134, 148, 1)}${lash(browL)}${openEye(186, 148, -1)}${lash(browR)}</g>`;
  const bothClosed = `${lash(closedL)}${lash(closedR)}`;
  const eyes =
    expression === 'happy' || expression === 'sleepy'
      ? bothClosed
      : expression === 'wink'
        ? `<g class="${still ? '' : 'blink'}">${lash(closedL)}${openEye(186, 148, -1)}${lash(browR)}</g>`
        : expression === 'surprised'
          ? `<g class="${still ? '' : 'blink'}" transform="translate(160 148) scale(1.1) translate(-160 -148)">${openEye(134, 148, 1)}${openEye(186, 148, -1)}</g>${lash('M119 140 Q134 128 148 139')}${lash('M172 139 Q186 128 201 140')}`
          : bothOpen;

  const mouths: Record<Expression, string> = {
    smile: `<path d="M150 171 Q155 168 160 171 Q165 168 170 171 Q160 181 150 171 Z" fill="${lipsColor}"/><ellipse cx="158" cy="173" rx="3.2" ry="1.2" fill="#FFFFFF" opacity="0.65"/>`,
    wink: `<path d="M150 171 Q155 168 160 171 Q165 168 170 171 Q160 181 150 171 Z" fill="${lipsColor}"/><ellipse cx="158" cy="173" rx="3.2" ry="1.2" fill="#FFFFFF" opacity="0.65"/>`,
    happy: `<path d="M146 170 Q160 187 174 170 Q160 176 146 170 Z" fill="${lipsColor}" stroke="#831843" stroke-width="1.2"/><ellipse cx="160" cy="178" rx="5" ry="2.6" fill="#FB7185"/>`,
    surprised: `<ellipse cx="160" cy="174" rx="5" ry="6" fill="${lipsColor}" stroke="#831843" stroke-width="1.2"/>`,
    sleepy: `<path d="M153 173 Q160 177 167 173" fill="none" stroke="#831843" stroke-width="2" stroke-linecap="round"/>`,
  };

  return `<g class="layer-face">
          <!-- 脖子与珍珠项链（男孩 / 制服模式不画默认珍珠项链与金耳钉） -->
          <rect x="151" y="182" width="18" height="20" rx="8" fill="${skin.base}"/>
          ${showLegacyJewelry ? `<circle cx="147" cy="197" r="3" fill="#FFFFFF" stroke="#F9A8D4" stroke-width="1"/>
          <circle cx="153.5" cy="200" r="3.2" fill="#FFFFFF" stroke="#F9A8D4" stroke-width="1"/>
          <circle cx="160" cy="201" r="3.5" fill="#FEF08A" stroke="#F59E0B" stroke-width="1"/>
          <circle cx="166.5" cy="200" r="3.2" fill="#FFFFFF" stroke="#F9A8D4" stroke-width="1"/>
          <circle cx="173" cy="197" r="3" fill="#FFFFFF" stroke="#F9A8D4" stroke-width="1"/>` : ''}

          <!-- 小耳朵 -->
          <circle cx="105" cy="150" r="9" fill="${skin.base}"/>
          <circle cx="215" cy="150" r="9" fill="${skin.base}"/>
          ${showLegacyJewelry ? `<circle cx="105" cy="156" r="2.6" fill="#FBBF24"/>
          <circle cx="215" cy="156" r="2.6" fill="#FBBF24"/>` : ''}

          <!-- 圆润柔和脸蛋 -->
          <path d="M107 132 C107 98, 213 98, 213 132 C213 172, 190 190, 160 190 C130 190, 107 172, 107 132 Z" fill="url(#skinGrad_${uid})" stroke="${skin.stroke}" stroke-width="1.6"/>
          ${eyeshadow}
          ${eyes}
          <circle cx="160" cy="160" r="1.7" fill="#E5A68E"/>
          ${blush}
          <g class="rig-mouth" transform-origin="160 171">${mouths[expression]}</g>
        </g>`;
}


function makeupFinish(outfit: Look['outfit'], expression: Expression): string {
  const cheeks = (design: string) => [119, 201].map((x) => `<g transform="translate(${x} 161)">${design}</g>`).join('');
  const blush: Record<string, string> = {
    blush_coral: '<path d="M-5 1L-2 -2M0 2L3 -1" stroke="#FFF7ED" stroke-width="1.4" stroke-linecap="round"/>',
    blush_cream_peach: '<circle cx="-3" r="1.4" fill="#FFF"/><circle cx="1" cy="2" r="1" fill="#FFF"/><circle cx="4" cy="-1" r="1.2" fill="#FFF"/>',
    blush_rose: '<path d="M-4 0Q-3 -5 0 -2Q3 -5 4 0Q3 3 0 4Q-3 3 -4 0Z" fill="#FFF1F2"/>',
  };
  const eye: Record<string, string> = {
    eyes_gold: star(122, 134, 3.4, '#FDE047') + star(198, 134, 3.4, '#FDE047'),
    eyes_silver_blue: '<path d="M117 138L124 133M196 133L203 138" stroke="#E0F2FE" stroke-width="2.2" stroke-linecap="round"/>',
    eyes_apricot: '<circle cx="122" cy="135" r="1.6" fill="#FDBA74"/><circle cx="198" cy="135" r="1.6" fill="#FDBA74"/>',
  };
  const gloss: Record<string, string> = {
    lips_melon: '<path d="M156 172Q160 174 164 172" fill="none" stroke="#FFE4E6" stroke-width="1.65" stroke-linecap="round"/>',
    lips_orange: '<ellipse cx="160" cy="174.2" rx="3.8" ry="1.2" fill="#FDBA74"/>',
    lips_berry: '<ellipse cx="156" cy="172" rx="1.6" ry="1" fill="#FCE7F3"/><ellipse cx="163" cy="173.4" rx="2.1" ry="1" fill="#FCE7F3"/>',
  };
  const glossOn = expression === 'smile' || expression === 'wink';
  return (blush[outfit.blush] ? cheeks(blush[outfit.blush]) : '') + (eye[outfit.eyeshadow] ?? '') + (glossOn ? gloss[outfit.lips] ?? '' : '');
}

function crownSVG(crown: ItemDef | undefined, uid: string, hairStyle: string, view: HeadwearView): string {
  if (!crown || crown.none) return '';
  // 55 号的 16 款头饰：按款式表分正 / 背 / 侧出图（画在头发之后，帽子自然盖住发顶）
  const design = headwearDesignOf(crown.geometryId) ?? headwearDesignOf(crown.id);
  if (design) {
    return `<g class="layer-crown" data-headwear="${design.geometryId}" data-view="${view}">${headwearArt(design, view, crown.color ?? '#60A5FA', crown.accent ?? '#FFFFFF', crown.shade ?? '#1E3A8A')}</g>`;
  }
  const extra = newCrownSVG(crown);
  if (extra) {
    const clip = isHairClip(crown.geometryId ?? crown.id);
    return `<g class="layer-crown" transform="${clip ? 'translate(173 63) scale(1.35)' : 'translate(90 -7) scale(2.33)'}">${extra}</g>`;
  }
  if (crown.id === 'crown_bow') {
    return `<g class="layer-crown">
        <path d="M160 72 C136 46, 112 58, 124 80 C134 90, 150 82, 160 76 Z" fill="#FF6FA8" stroke="#BE185D" stroke-width="2"/>
        <path d="M160 72 C184 46, 208 58, 196 80 C186 90, 170 82, 160 76 Z" fill="#FF6FA8" stroke="#BE185D" stroke-width="2"/>
        <circle cx="160" cy="74" r="8" fill="#FDE047" stroke="#BE185D" stroke-width="2"/>
      </g>`;
  }
  if (crown.id === 'crown_pearl') {
    return `<g class="layer-crown">
        <path d="M128 78 C134 50, 150 40, 160 40 C170 40, 186 50, 192 78 Z" fill="url(#pearlCrown_${uid})" stroke="#A855F7" stroke-width="2"/>
        <circle cx="160" cy="38" r="6" fill="#FFFFFF" stroke="#C084FC" stroke-width="1.8"/>
        <circle cx="142" cy="48" r="4.5" fill="#FFFFFF" stroke="#C084FC" stroke-width="1.5"/>
        <circle cx="178" cy="48" r="4.5" fill="#FFFFFF" stroke="#C084FC" stroke-width="1.5"/>
        <circle cx="160" cy="65" r="5" fill="#F472B6" stroke="#fff" stroke-width="1.5"/>
      </g>`;
  }
  if (crown.id === 'crown_flower') {
    const flower = (x: number, y: number, c1: string) =>
      `<g>${[0, 72, 144, 216, 288].map((a) => `<circle cx="${x + 5.5 * Math.cos((a * Math.PI) / 180)}" cy="${y + 5.5 * Math.sin((a * Math.PI) / 180)}" r="4.6" fill="${c1}"/>`).join('')}<circle cx="${x}" cy="${y}" r="3" fill="#FDE047"/></g>`;
    return `<g class="layer-crown">
        <path d="M112 92 C130 70, 190 70, 208 92" fill="none" stroke="#6EE7B7" stroke-width="4" stroke-linecap="round"/>
        <ellipse cx="126" cy="96" rx="6" ry="3.4" transform="rotate(-30 126 96)" fill="#34D399"/>
        <ellipse cx="194" cy="96" rx="6" ry="3.4" transform="rotate(30 194 96)" fill="#34D399"/>
        ${flower(124, 86, '#F9A8D4')}${flower(148, 76, '#FFFFFF')}${flower(172, 76, '#F9A8D4')}${flower(196, 86, '#FFFFFF')}
      </g>`;
  }
  if (crown.id === 'crown_star_moon') {
    // 星月水晶冠：一弯水晶色的新月配一颗金星，戴在细细的水晶发箍上
    return `<g class="layer-crown">
        <path d="M128 84 Q160 74 192 84" fill="none" stroke="#DDD6FE" stroke-width="3.6" stroke-linecap="round"/>
        <circle cx="140" cy="82" r="2.6" fill="#FFFFFF" stroke="#A78BFA" stroke-width="1"/>
        <circle cx="180" cy="82" r="2.6" fill="#FFFFFF" stroke="#A78BFA" stroke-width="1"/>
        <path d="M154 46 A19 19 0 1 0 154 80 A25 25 0 0 1 154 46 Z" fill="${crown.color}" stroke="#7C3AED" stroke-width="1.8" stroke-linejoin="round"/>
        <path d="M146 60 A9 9 0 0 0 150 72" fill="none" stroke="#FFFFFF" stroke-width="1.8" stroke-linecap="round" opacity="0.8"/>
        ${star(176, 60, 9.5, '#FDE047')}${star(190, 77, 4.5, '#F9A8D4')}
      </g>`;
  }
  const dy = crownSeatY(hairStyle, view) - 78;
  return `<g class="layer-crown" data-headwear="crown_gold" data-view="${view}" transform="translate(0 ${dy})">
      <path d="M130 78 L136 48 L150 64 L160 40 L170 64 L184 48 L190 78 Z" fill="url(#goldCrown_${uid})" stroke="#B45309" stroke-width="2.2" stroke-linejoin="round"/>
      <circle cx="160" cy="66" r="4.5" fill="#EC4899" stroke="#fff" stroke-width="1.4"/>
      <circle cx="144" cy="69" r="3" fill="#38BDF8"/>
      <circle cx="176" cy="69" r="3" fill="#38BDF8"/>
      <circle cx="160" cy="38" r="3.5" fill="#FEF08A"/>
    </g>`;
}

/**
 * 47 号 §4：一次解析出的肢体姿态 + 这只角色的手部 / 足部穿戴状态。
 * 身体各分支、手掌、手套、鞋袜、物品图层都只读这一份，不再各自维护坐标。
 */
interface LimbContext {
  readonly styling?: Look['appearance']['styling'];
  readonly hugSubject?: string;
  readonly pose: LimbPose;
  readonly charPose: Pose;
  readonly cargoSkus?: readonly string[];
  readonly floorSit: boolean;
  readonly skin: { readonly base: string; readonly leg: string; readonly stroke: string };
  readonly glove: (HandColors & { readonly cuff: string; readonly variant?: string }) | null;
  readonly socks: ItemDef | undefined;
  readonly shoes: ItemDef | undefined;
  readonly shirt: boolean;
  /** 某只解剖手此刻的握持（由真实拿着的东西、道具、手势决定） */
  readonly palmWidth?:number;
  readonly gripOf: (side: AnatomicalSide) => GripId;
  /** 49 号 §5：站立姿态——腿脚不画在身体层里，改由 rigLegs 单独输出成可动的稳定节点 */
  readonly rig?: boolean;
  /**
   * 55 号 §4：绑在骨骼上的服饰（袖片描边、裤筒）。袖片跟着手臂两段走，裤筒在大腿 / 小腿节点里和袜筒同一个机制；
   * 走旧渲染的服饰没有这一项。
   */
  readonly garments?: GarmentLimbWear | null;
}

/** 55 号：需要放进 rig 节点、随骨骼一起动的服饰部件 */
interface GarmentLimbWear {
  readonly legwear: LegwearSpec | null;
  readonly sleeves: readonly SleeveLayerSpec[];
}

const num = (v: number): string => (Math.round(v * 10) / 10).toString();
/** 人物手臂皮肤线宽唯一来源（上臂、前臂、背面镜像前臂共用，禁止各处硬编码数字） */
const ARM_SKIN_STROKE_WIDTH = 13;

/** 一段袖片子段的 d：在 (from → to) 这段骨骼上取 [a, b] */
function sleeveSubPath(from: { x: number; y: number }, to: { x: number; y: number }, a: number, b: number): string {
  return `M${num(from.x + (to.x - from.x) * a)} ${num(from.y + (to.y - from.y) * a)}L${num(from.x + (to.x - from.x) * b)} ${num(from.y + (to.y - from.y) * b)}`;
}

/** 袖片描边的静态属性；带 limb 时由步态骨骼帧每帧按同一组关节坐标驱动 */
function sleeveStrokePath(stroke: SleeveStrokeSpec, d: string, limb?: 'a' | 'b', seg?: 'upper' | 'fore', span?: readonly [number, number]): string {
  const rigAttrs = limb && seg && span
    ? ` class="rig-sleeve-stroke" data-limb="${limb}" data-seg="${seg}" data-span="${span[0]},${span[1]}"`
    : '';
  return `<path${rigAttrs} data-garment="${stroke.garmentId}" d="${d}" stroke="${stroke.fill}" stroke-width="${num(stroke.width)}" stroke-linecap="round" stroke-linejoin="round" fill="none"/>`;
}

/** 某只手臂上的全部袖片（内层在前、外套在后）：seg = 'upper' 画上臂子段，'fore' 画前臂子段 */
function sleeveArt(wear: GarmentLimbWear | null | undefined, arm: ArmSegment, limb: 'a' | 'b' | undefined, seg: 'upper' | 'fore'): string {
  if (!wear) return '';
  let out = '';
  for (const layer of wear.sleeves) {
    for (const stroke of layer.strokes) {
      if (seg === 'upper') {
        const [a, b] = stroke.upper;
        if (b > a) out += sleeveStrokePath(stroke, sleeveSubPath(arm.shoulder, arm.elbow, a, b), limb, 'upper', stroke.upper);
      } else if (stroke.fore) {
        const [a, b] = stroke.fore;
        if (b > a) out += sleeveStrokePath(stroke, sleeveSubPath(arm.elbow, arm.wrist, a, b), limb, 'fore', stroke.fore);
      }
    }
  }
  return out;
}

/** 裤筒下部从 yc 到底端的一条带（裤口翻边 / 束口 / 拼布换色），两端跟着圆角走 */
function tubeBandPath(x: number, yc: number, w: number, y: number, h: number, rx: number): string {
  return `M${num(x)} ${num(yc)} H${num(x + w)} V${num(y + h - rx)} Q${num(x + w)} ${num(y + h)} ${num(x + w - rx)} ${num(y + h)} H${num(x + rx)} Q${num(x)} ${num(y + h)} ${num(x)} ${num(y + h - rx)} Z`;
}

function legOpeningArt(cx: number, y: number, width: number, fill: string, transform = ''): string {
  const half = width * 0.34;
  const d = `M${num(cx - half)} ${num(y - 4)} Q${num(cx)} ${num(y - 0.5)} ${num(cx + half)} ${num(y - 4)}
    Q${num(cx)} ${num(y + 1.8)} ${num(cx - half)} ${num(y - 4)} Z`;
  return `<path class="garment-leg-opening" d="${d}" fill="${fill}"${transform}/>`;
}

/**
 * 裤筒：盖在一段腿（大腿 / 小腿矩形，或非站立姿态的整条腿）上的同形圆角矩形，比皮肤略宽、略长以盖住关节。
 * 大腿节按 cover 截短（短裤只盖到大腿中段）；小腿节只有裤脚塞进靴筒（boot 为真）时才按 cover 截到靴筒口，
 * 否则一直盖到脚踝，免得裤脚和鞋之间露一段皮肤。
 * 侧条、缝线、口袋这些装饰都画在裤筒这一组里，跟着所在的腿骨一起动；outer = -1 / 1 表示裤腿外侧在画布的左边还是右边。
 */
function tubeArt(
  leg: LegRect,
  tube: LegTubeSpec,
  garmentId: string,
  opts: { boot?: boolean; part?: 'thigh' | 'shin'; topAt?: number; outer?: -1 | 1 } = {},
): string {
  // 侧面的小腿矩形带着「膝 → 脚」整段的旋转，可能比大腿还长：放进腿骨节点时由调用方指明是大腿还是小腿
  const part = opts.part ?? (leg.h > 30 ? 'thigh' : 'shin');
  const cover = part === 'shin' && !opts.boot ? 1 : tube.cover;
  const tf = leg.rot ? ` transform="rotate(${leg.rot[0]} ${leg.rot[1]} ${leg.rot[2]})"` : '';
  const x = leg.x - tube.padX;
  const w = leg.w + tube.padX * 2;
  // 顶端默认比皮肤高出 padTop；调用方给了 topAt（小腿裤筒抬到膝关节上方）就取更靠上的那个
  const skinTop = leg.y - tube.padTop;
  const y = opts.topAt !== undefined ? Math.min(skinTop, opts.topAt) : skinTop;
  const h = (leg.y + leg.h + tube.padBottom - y) * cover;
  const rx = Math.min(8, w / 2);
  const cx = leg.x + leg.w / 2;
  let out = `<g class="rig-tube" data-garment="${garmentId}" data-part="${part}"><rect x="${num(x)}" y="${num(y)}" width="${num(w)}" height="${num(h)}" rx="${num(rx)}" fill="${tube.fill}" stroke="${tube.stroke}" stroke-width="${num(tube.strokeWidth)}"${tf}/>`;
  if (tube.colorblock) out += `<path d="${tubeBandPath(x, y + h * 0.52, w, y, h, rx)}" fill="${tube.colorblock}"${tf}/>`;
  if (tube.cuff) {
    const yc = y + h - tube.cuff.height;
    out += `<path d="${tubeBandPath(x, yc, w, y, h, rx)}" fill="${tube.cuff.fill}" stroke="${tube.stroke}" stroke-width="${num(tube.strokeWidth)}" stroke-linejoin="round"${tf}/>`;
  }
  const line = (d: string, color: string, width: number, extra = ''): string => `<path d="${d}" stroke="${color}" stroke-width="${num(width)}" fill="none" stroke-linecap="round"${extra}${tf}/>`;
  const outerX = (inset: number): number => (opts.outer === -1 ? x + inset : x + w - inset);
  if (tube.stripe) out += line(`M${num(outerX(2.8))} ${num(y + 5)} V${num(y + h - 5)}`, tube.stripe, 2.2);
  if (tube.seam) out += line(`M${num(outerX(3.8))} ${num(y + 5)} V${num(y + h - 5)}`, tube.seam, 1.3, ' stroke-dasharray="2.6 2.4" opacity=".9"');
  if (tube.crease) out += line(`M${num(cx)} ${num(y + 6)} V${num(y + h - 6)}`, tube.crease, 1, ' opacity=".55"');
  if (tube.check) {
    let grid = '';
    for (const gx of [x + 4, cx, x + w - 4]) grid += `M${num(gx)} ${num(y + 7)} V${num(y + h - 7)} `;
    for (let gy = y + 9; gy < y + h - 6; gy += 7) grid += `M${num(x + 2)} ${num(gy)} H${num(x + w - 2)} `;
    out += line(grid, tube.check, 1.5, ' opacity=".5"');
  }
  if (tube.print) {
    const r = Math.min(3.4, w * 0.2);
    out += `<path d="${starPath(r)}" transform="translate(${num(cx)} ${num(y + h * 0.38)})" fill="${tube.print}"${tf}/><path d="${starPath(r * 0.75)}" transform="translate(${num(cx)} ${num(y + h * 0.8)})" fill="${tube.print}"${tf}/>`;
  }
  if (tube.gather) {
    let marks = '';
    for (const gx of [cx - 5, cx - 1.6, cx + 1.8, cx + 5.2]) marks += `M${num(gx)} ${num(y + h - 7.5)} V${num(y + h - 2.5)} `;
    out += line(marks, tube.stroke, 1.1, ' opacity=".8"');
  }
  if (tube.pocket) {
    const px = opts.outer === -1 ? x + 1.6 : x + w - 10.6;
    out += `<rect x="${num(px)}" y="${num(y + h * 0.4)}" width="9" height="11" rx="2.5" fill="${tube.pocket.fill}" stroke="${tube.stroke}" stroke-width="1.2"${tf}/>`;
  }
  if (tube.opening) out += legOpeningArt(cx, y + h, w, tube.opening, tf);
  return `${out}</g>`;
}

/** 腰臀片：盖住两条裤筒的顶端（骨盆不随腿转），左右按两条腿的实际位置算；腰带、纽扣、抽绳画在上面 */
function hipArt(ctx: LimbContext, view: LimbView): string {
  const wear = ctx.garments?.legwear;
  const hip = wear?.hip;
  const rects = legRects(ctx);
  if (!wear || !hip || !rects) return '';
  const side = view === 'side';
  const pad = Math.max(wear.thigh?.padX ?? 2, 2);
  const estTubeW = Math.max(rects[0].w, rects[1].w) + 2 * (wear.thigh?.padX ?? pad);
  const halfTube = side ? estTubeW / 2 + 1.1 : Math.max(rects[0].w, rects[1].w) / 2 + pad;
  const top = side ? 267 : 266;
  const bottom = side ? 301 : 302;
  if (side) {
    // 侧面骨盆胯片：上段圆润臀线、下缘做成圆弧裆底（盖住两条腿管在裆部以上的交叠区，下面再分出前后两条腿，不再像裙摆或两片叠布）
    const left = SIDE_HIP_X - halfTube;
    const right = SIDE_HIP_X + halfTube;
    const mid = SIDE_HIP_X;
    const r = Math.min(9, halfTube * 0.9);
    const shell = `M${num(left)} ${bottom} Q${num(left - 5)} ${top + 24} ${num(left - 3.2)} ${top + 12} Q${num(left - 1)} ${top} ${num(left + r)} ${top} H${num(right - r)} Q${num(right + 1)} ${top} ${num(right + 3.2)} ${top + 12} Q${num(right + 5)} ${top + 24} ${num(right)} ${bottom} Q${num(right)} ${num(bottom + 10)} ${mid} ${num(bottom + 10)} Q${num(left)} ${num(bottom + 10)} ${num(left)} ${bottom} Z M${num(right)} ${bottom} V${bottom}`;
    const bandTop = top + 3.5;
    const bandBottom = top + 11;
    const band = hip.waistband
      ? `<path d="M${num(left + 0.8)} ${num(bandTop)} H${num(right - 0.8)} L${num(right - 1)} ${num(bandBottom)} H${num(left + 1)} Z" fill="${hip.waistband}"/>`
      : '';
    const pocketLine = (d: string): string => `<path d="${d}" stroke="${hip.waistband ?? hip.stroke}" stroke-width="1.2" fill="none" stroke-linecap="round" opacity=".85"/>`;
    const pockets =
      hip.pockets === 'five_pocket' || hip.pockets === 'slant'
        ? pocketLine(`M${num(mid - 1)} ${num(bandBottom)} L${num(left + 2.5)} ${num(bandBottom + 7)}`)
        : '';
    return `<g class="layer-garment-hip" data-garment="${wear.garmentId}"><path d="${shell}" fill="${hip.fill}"/>${band}${pockets}</g>`;
  }
  const left = Math.min(rects[0].x, rects[1].x) - pad - 1;
  const right = Math.max(rects[0].x + rects[0].w, rects[1].x + rects[1].w) + pad + 1;
  const r = 12;
  const mid = (left + right) / 2;
  // The inner seam lifts between the moving legs. Only the two thigh tubes have hems.
  const seam = ` H${num(mid + 12)} Q${num(mid)} 288 ${num(mid - 12)} ${bottom}`;
  const waist = `Q${num(left)} ${top} ${num(left + r)} ${top} H${num(right - r)} Q${num(right)} ${top} ${num(right)} ${top + r}`;
  const shell = `M${num(left)} ${bottom} V${top + r} ${waist} V${bottom}`;
  const bandTop = top + 3;
  const bandBottom = top + 12;
  const band = hip.waistband
    ? `<path d="M${num(left + r)} ${bandTop} H${num(right - r)} Q${num(right - 1)} ${bandTop} ${num(right - 1)} ${bandTop + r - 3} L${num(right - 1)} ${bandBottom} H${num(left + 1)} L${num(left + 1)} ${bandTop + r - 3} Q${num(left + 1)} ${bandTop} ${num(left + r)} ${bandTop} Z" fill="${hip.waistband}"/>`
    : '';
  const button = hip.button ? `<circle cx="${num(mid)}" cy="${bandTop + 4.5}" r="2.6" fill="${hip.button}" stroke="#B45309" stroke-width="0.9"/>` : '';
  const tab = hip.tab
    ? `<path d="M${num(mid - 9)} ${bandBottom} V${bandBottom + 8} Q${num(mid)} ${bandBottom + 11} ${num(mid + 9)} ${bandBottom + 8} V${bandBottom}" fill="${hip.tab}" stroke="#FFFFFF" stroke-width="1.2"/><circle cx="${num(mid - 5)}" cy="${bandBottom + 5}" r="2" fill="#FDE047" stroke="#B45309" stroke-width="0.7"/><circle cx="${num(mid + 5)}" cy="${bandBottom + 5}" r="2" fill="#FDE047" stroke="#B45309" stroke-width="0.7"/>`
    : '';
  const drawstring = hip.drawstring
    ? `<path d="M${num(mid - 5)} ${bandBottom - 1} L${num(mid - 7)} ${bandBottom + 11} M${num(mid + 5)} ${bandBottom - 1} L${num(mid + 7)} ${bandBottom + 11}" stroke="#FFFFFF" stroke-width="2" stroke-linecap="round" fill="none"/>`
    : '';
  // 口袋：五袋牛仔裤的弧形袋口、休闲裤的斜插袋线画在前面；工装裤的贴袋在背面和侧面
  const pocketLine = (d: string): string => `<path d="${d}" stroke="${hip.stroke}" stroke-width="1.5" fill="none" stroke-linecap="round" opacity=".9"/>`;
  const pockets =
    hip.pockets === 'five_pocket' && view !== 'back'
      ? pocketLine(`M${num(left + 9)} ${bandBottom} Q${num(left + 17)} ${bandBottom + 9} ${num(left + 27)} ${bandBottom} M${num(right - 9)} ${bandBottom} Q${num(right - 17)} ${bandBottom + 9} ${num(right - 27)} ${bandBottom}`)
      : hip.pockets === 'slant' && view !== 'back'
        ? pocketLine(`M${num(mid - 14)} ${bandBottom} L${num(mid - 23)} ${bandBottom + 10} M${num(mid + 14)} ${bandBottom} L${num(mid + 23)} ${bandBottom + 10}`)
        : hip.pockets === 'patch' && view !== 'front'
          ? (side ? '' : pocketLine(`M${num(mid - 21)} ${bandBottom + 5} H${num(mid - 7)} V${bandBottom + 15} H${num(mid - 21)} Z M${num(mid + 7)} ${bandBottom + 5} H${num(mid + 21)} V${bandBottom + 15} H${num(mid + 7)} Z`))
          : '';
  return `<g class="layer-garment-hip" data-garment="${wear.garmentId}"><path d="${shell}${seam}" fill="${hip.fill}"/><path d="${shell}" fill="none" stroke="${hip.stroke}" stroke-width="${num(hip.strokeWidth)}" stroke-linejoin="round"/>${band}${pockets}${tab}${drawstring}${button}${view === 'front' ? hip.ornament ?? '' : ''}</g>`;
}

/** 当前鞋是不是高帮 / 靴（裤脚才需要塞进靴筒） */
function bootLike(ctx: LimbContext): boolean {
  const shoe = ctx.shoes && !ctx.shoes.none ? ctx.shoes : undefined;
  return Boolean(shoe && shoeCutOf(shoe) !== 'low' && shoeCutOf(shoe) !== 'open');
}

/** 侧面坐姿的裤筒：沿着「屈膝大腿 → 垂直小腿」同一条折线加粗描边；短裤只画到大腿中段 */
function sitPantsArt(ctx: LimbContext, x1: number, y1: number, x2: number, y2: number, x3: number, y3: number, legW: number): string {
  const wear = ctx.garments?.legwear;
  if (!wear) return '';
  const tube = wear.shin ?? wear.thigh;
  if (!tube) return '';
  const w = legW + tube.padX * 2 + 1;
  const stroke = `stroke-width="${num(w)}" stroke-linecap="round" stroke-linejoin="round" fill="none" stroke="${tube.fill}" data-garment="${wear.garmentId}" class="rig-tube" data-part="sit"`;
  if (!wear.shin && ctx.floorSit) {
    const length = tube.cover;
    return `<path d="M${x1} ${y1}L${num(x1 + length * (x2 - x1))} ${num(y1 + length * (y2 - y1))}" ${stroke}/>`;
  }
  if (!wear.shin) {
    // 坐姿短裤沿大腿线段 (x1,y1)->(x2,y2) 插值收口，平口 butt + 裤边，不再下垂遮住小腿变成“长裤”
    const t = Math.max(0.38, Math.min(0.68, tube.cover ?? 0.62));
    const ex = x1 + t * (x2 - x1);
    const ey = y1 + t * (y2 - y1);
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len = Math.hypot(dx, dy) || 1;
    const nx = (-dy / len) * (w * 0.5);
    const ny = (dx / len) * (w * 0.5);
    const cuff = tube.cuff
      ? `<line x1="${num(ex - nx)}" y1="${num(ey - ny)}" x2="${num(ex + nx)}" y2="${num(ey + ny)}" stroke="${tube.cuff.fill}" stroke-width="${num(Math.max(2, tube.cuff.height))}" stroke-linecap="round"/>`
      : '';
    return `<circle cx="${num(x1)}" cy="${num(y1)}" r="${num(w * 0.5)}" fill="${tube.fill}"/><path d="M${num(x1)} ${num(y1)}L${num(ex)} ${num(ey)}" stroke-width="${num(w)}" stroke-linecap="butt" fill="none" stroke="${tube.fill}" data-garment="${wear.garmentId}" class="rig-tube" data-part="sit"/>${cuff}`;
  }
  const cuff = tube.cuff
    ? `<path d="M${x3} ${y3 - tube.cuff.height} L${x3} ${y3}" stroke="${tube.cuff.fill}" stroke-width="${num(w + 0.6)}" stroke-linecap="round" fill="none"/>`
    : '';
  return `<path d="M${x1} ${y1} L${x2} ${y2} L${x3} ${y3}" ${stroke}/>${cuff}`;
}

/** 手的底色与描边（手套戴上后由手套颜色接管） */
function handSkin(ctx: LimbContext): HandColors {
  return { fill: ctx.skin.base, stroke: ctx.skin.stroke };
}

const inlineForearm = (arm: ArmSegment) => ['jump','twirl','wave','pat','brush','bath_scrub','cover_eyes'].includes(arm.intent.action);

function armStroke(arm:ArmSegment, color: string, limb?: 'a' | 'b', ctx?: LimbContext): string {
  if(!limb&&inlineForearm(arm))
    limb=(arm.side==='right')===(arm.facing==='right'||arm.facing==='down')?'a':'b';
  const split=arm.facing==='down' && !!limb && !inlineForearm(arm);
  const wear=ctx?.garments;
  if (!limb) return `<path d="${arm.d}" stroke="${color}" stroke-width="${ARM_SKIN_STROKE_WIDTH}" stroke-linecap="round" stroke-linejoin="round" fill="none"/>${sleeveArt(wear,arm,undefined,'upper')}${sleeveArt(wear,arm,undefined,'fore')}`;
  const {shoulder:{x:sx,y:sy},elbow:{x:ex,y:ey},wrist:{x:wx,y:wy}}=arm;
  // 皮肤的两段带 data-seg；袖片（class rig-sleeve-stroke）排在其后，骨骼层按 data-seg / data-span 每帧用同一组关节重写 d
  return `<g class="rig-arm" data-limb="${limb}" data-rest-elbow="${ex},${ey}" data-ends="${sx},${sy},${wx},${wy}" data-body="${arm.bodyType}" data-action="${arm.intent.action}" stroke="${color}" stroke-width="${ARM_SKIN_STROKE_WIDTH}" stroke-linecap="round" fill="none">
    <path data-seg="upper" d="M${sx} ${sy}L${ex} ${ey}"/>${split?'':`<path data-seg="fore" d="M${ex} ${ey}L${wx} ${wy}"/>`}${sleeveArt(wear,arm,limb,'upper')}${split?'':sleeveArt(wear,arm,limb,'fore')}
  </g>`;
}

/** 身体自带的双臂（手势替换掉的那几只不在身体层里画，避免多出手臂） */
function bodyArms(ctx: LimbContext): string {
  const { arms, gestureArms } = ctx.pose;
  return (gestureArms.a ? '' : armStroke(arms.a, ctx.skin.base, ctx.rig ? 'a' : undefined, ctx)) + (gestureArms.b ? '' : armStroke(arms.b, ctx.skin.base, ctx.rig ? 'b' : undefined, ctx));
}

function footwearState(ctx: LimbContext): FootwearState {
  const shoe = ctx.shoes && !ctx.shoes.none ? ctx.shoes : undefined;
  const sock = ctx.socks && !ctx.socks.none ? ctx.socks : undefined;
  return shoe ? (sock ? 'sock_shoe' : 'shoe') : sock ? 'sock' : 'bare';
}

function footArtAt(ctx: LimbContext, anchor: FootAnchor, backShoeMode?: 'heel' | 'sole'): FootArt {
  // 衬衫身形露出大腿：袜筒 / 靴筒沿用那条更长的小腿（与身体画腿用的是同一份）
  const shirt = ctx.shirt && !ctx.floorSit ? shirtLegsFor(ctx.pose.view, ctx.charPose) : null;
  const leg = shirt ? (anchor.slot === 'canvasLeft' || anchor.slot === 'far' ? shirt[0] : shirt[1]) : anchor.leg;
  return renderFootArt({ anchor: leg === anchor.leg ? anchor : { ...anchor, leg }, state: footwearState(ctx), skin: {fill:anchor.slot==='near'?ctx.skin.base:ctx.skin.leg,stroke:ctx.skin.stroke}, sock: ctx.socks, shoe: ctx.shoes, scale: ctx.pose.limbScale, backShoeMode });
}

/** 画布左脚（解剖右脚）与画布右脚（解剖左脚）的足部美术：under 画在小腿之下，over 画在小腿之上 */
function feetArt(ctx: LimbContext): { under: string; over: string } {
  const parts: FootArt[] = [ctx.pose.feet.right, ctx.pose.feet.left].map((anchor) => footArtAt(ctx, anchor));
  return { under: parts.map((p) => p.under).join(''), over: parts.map((p) => p.over).join('') };
}

/** 可见小腿矩形（长袜 / 靴筒沿用同一份）；衬衫身形露出大腿时用更长的腿 */
function legRects(ctx: LimbContext): readonly [LegRect, LegRect] | null {
  const a = ctx.pose.feet.right.leg;
  const b = ctx.pose.feet.left.leg;
  if (!a || !b) return ctx.floorSit ? [{ x: 134, y: 296, w: 13, h: 20 }, { x: 173, y: 296, w: 13, h: 20 }] : null;
  const shirt = ctx.shirt && !ctx.floorSit ? shirtLegsFor(ctx.pose.view, ctx.charPose) : null;
  return shirt ?? [a, b];
}

function legRectArt(l: LegRect, color: string): string {
  const tf = l.rot ? ` transform="rotate(${l.rot[0]} ${l.rot[1]} ${l.rot[2]})"` : '';
  return `<rect x="${l.x}" y="${l.y}" width="${l.w}" height="${l.h}" rx="${Math.min(6.5, l.w / 2)}" fill="${color}"${tf}/>`;
}

function kneelingShorts(color: string): string {
  return `<path d="M128 286H192L186 315Q172 320 161 316L160 308L159 316Q148 320 134 315Z" fill="${color}" stroke="#FFF" stroke-width="2" stroke-linejoin="round"/>`;
}

/** Project the knees together from the front, and fold shins back towards the heels in profile. */
function seizaLegs(ctx: LimbContext): string {
  const profile = ctx.pose.view === 'side';
  const feet = [ctx.pose.feet.right, ctx.pose.feet.left];
  if (feet[0].slot === 'near') feet.reverse();
  const legs = feet.map(({ slot, side, sole }) => {
    const sign = slot === 'canvasLeft' || slot === 'far' ? -1 : 1;
    const hipX = profile ? 150 + sign * 4 : 160 + sign * 16;
    const kneeX = profile ? 194 + sign * 4 : 160 + sign * 10;
    const kneeY = profile ? 323 + 3 * sign : 327;
    const ankleY = sole.y - (profile ? 12 : 7);
    const width = profile ? 18 : 20;
    const fill = slot === 'far' || ctx.pose.view === 'back' ? ctx.skin.leg : ctx.skin.base;
    return `<path data-seated-leg="${side}" d="M${hipX} 294L${kneeX} ${kneeY}L${sole.x} ${ankleY}" fill="none" stroke="${fill}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"/>`
      + sitPantsArt(ctx, hipX, 294, kneeX, kneeY, sole.x, ankleY, width);
  }).join('');
  return `<g data-seiza="${ctx.pose.view}">${legs}</g>`;
}

function legsArt(ctx: LimbContext): string {
  if (ctx.rig) return '';
  if (ctx.floorSit) return seizaLegs(ctx);
  if (ctx.charPose === 'sit' && ctx.garments) {
    return (['right', 'left'] as const).map(side => {
      const sign = ctx.pose.feet[side].slot === 'canvasLeft' ? -1 : 1;
      const hip = 160 + sign * 17;
      const knee = 160 + sign * 20;
      const foot = ctx.pose.feet[side].sole;
      return `<path data-seated-leg="${side}" d="M${hip} 294 L${knee} 318 L${foot.x} ${foot.y - 3}" stroke="${ctx.skin.leg}" stroke-width="14" fill="none" stroke-linejoin="round" stroke-linecap="round"/>`
        + sitPantsArt(ctx, hip, 294, knee, 318, foot.x, foot.y - 3, 14);
    }).join('');
  }
  const rects = legRects(ctx);
  if (!rects) return '';
  // 55 号：裤筒和皮肤腿同形，画在皮肤之上（袜筒 / 靴筒在脚部美术里，照旧盖在裤筒上）
  const wear = ctx.garments?.legwear;
  const tube = wear?.thigh ?? wear?.shin;
  return rects.map((rect) => legRectArt(rect, ctx.skin.leg) + (wear && tube ? tubeArt(rect, tube, wear.garmentId, { part: tube === wear.thigh ? 'thigh' : 'shin' }) : '')).join('');
}

// ───────────────────── 49 号 §5：站立姿态的可动腿脚（稳定节点 rig） ─────────────────────

/** 髋的静止高度（画布坐标）；正面 / 背面没有旋转中心的腿以 KNEE_Y 为膝 */
const HIP_Y = 300;
const KNEE_Y = 339;
/** 侧面大腿：髋和正面一样在 (160, 300)；只有小腿矩形时按髋到膝的距离补一条大腿（在裙摆 / 短裤下面） */
const SIDE_HIP_X = 160;

interface RigLeg {
  readonly hipX: number;
  readonly hipY: number;
  readonly kneeX: number;
  readonly kneeY: number;
  readonly thigh: LegRect;
  readonly shin: LegRect;
  /** 原矩形本来就画到大腿（衬衫）：在膝盖处分成了上下两段，袜筒也要分两段 */
  readonly split: boolean;
}

const rigLeg = (x: number, y: number, w: number, h: number, rot?: readonly [number, number, number]): LegRect => ({ x, y, w, h, rot });

/**
 * 把一条静止的腿拆成「大腿 + 小腿」：膝是原矩形的旋转中心（侧面）或 KNEE_Y（正面 / 背面）。
 * 原矩形从大腿一直画到脚（衬衫露出大腿）时在膝盖处分成上下两段并交叠，合起来和原来一样；
 * 裙装 / 短裤原本只画小腿，大腿段补在衣服下面（静止时被裙摆 / 短裤盖住）。
 */
function rigLegOf(drawn: LegRect): RigLeg {
  const l = drawn;
  const cx = l.x + l.w / 2;
  const rot = l.rot;
  if (!rot) {
    const long = l.y < KNEE_Y - 12;
    const shinTop = long ? KNEE_Y - 8 : l.y;
    return {
      hipX: cx,
      hipY: HIP_Y,
      kneeX: cx,
      kneeY: KNEE_Y,
      thigh: rigLeg(l.x, long ? l.y : HIP_Y, l.w, KNEE_Y + 8 - (long ? l.y : HIP_Y)),
      shin: rigLeg(l.x, shinTop, l.w, l.y + l.h - shinTop),
      split: long,
    };
  }
  const [, px, py] = rot;
  const long = l.y < py - 12;
  const hipX = SIDE_HIP_X;
  const hipY = HIP_Y;
  const thighLen = Math.hypot(px - hipX, py - hipY);
  const angle = (Math.atan2(-(px - hipX), py - hipY) * 180) / Math.PI;
  return {
    hipX,
    hipY,
    kneeX: px,
    kneeY: py,
    // 两脚略分开的侧面站姿：大腿从髋斜着下来，膝在原矩形的旋转中心
    thigh: long ? rigLeg(l.x, l.y, l.w, py + 8 - l.y, rot) : rigLeg(hipX - l.w / 2, hipY - 4, l.w, thighLen + 12, [angle, hipX, hipY]),
    shin: long ? rigLeg(l.x, py - 8, l.w, l.y + l.h - (py - 8), rot) : l,
    split: long,
  };
}

/** 55 号新袜子在小腿骨节点里的袜筒：袜口按袜长算，底端到脚踝，宽度和皮肤小腿矩形一样再加一点 */
function sockShinTubeArt(rig: RigLeg, sock: ItemDef): string {
  const l = rig.shin;
  const ankleY = l.y + l.h - 1;
  const top = sockShinTopOf(sock, rig.kneeY, ankleY);
  if (top === null) return '';
  return renderSockTube(sock, { x: l.x - 0.9, top, w: l.w + 1.8, bottom: ankleY }, l.rot);
}

/**
 * 过膝袜 / 连裤袜在大腿骨节点里的袜筒：从大腿矩形底端（越过膝 8）往上盖住这段大腿的 cover，
 * 和小腿袜筒同宽同色；过膝袜的袜口有一道撞色边。带旋转中心的侧面腿跟着同样的旋转。
 */
function sockThighTubeArt(thigh: LegRect, kneeY: number, sock: ItemDef, cover: number): string {
  const sc = sockColorsOf(sock);
  const bottom = kneeY + 8;
  const top = Math.max(thigh.y - 4, bottom - (bottom - thigh.y) * cover - 2);
  const x = thigh.x - 0.9;
  const w = thigh.w + 1.8;
  const tf = thigh.rot ? ` transform="rotate(${thigh.rot[0]} ${thigh.rot[1]} ${thigh.rot[2]})"` : '';
  const band = cover < 1
    ? `<rect x="${num(x)}" y="${num(top)}" width="${num(w)}" height="3.4" rx="1.7" fill="${sock.accent ?? '#FFFFFF'}"/>`
    : '';
  return `<g class="rig-sock-thigh"${tf}><rect x="${num(x)}" y="${num(top)}" width="${num(w)}" height="${num(Math.max(0, bottom - top))}" rx="${num(Math.min(4, w / 2))}" fill="${sc.fill}" stroke="${sc.stroke}" stroke-width="1.2"/>${band}</g>`;
}

/**
 * 站立时一只脚的 rig 标记：rig-thigh（绕髋转）、rig-shin（绕膝转）里的 rig-foot（脚掌保持平稳）。
 * 髋 / 膝 / 脚底的静止坐标写在 data- 上，步态层据此算 transform；静止画面与拆分前完全一样。
 */
function rigLegMarkup(ctx: LimbContext, anchor: FootAnchor, color: string = ctx.skin.leg): string {
  const shirt = ctx.shirt && !ctx.floorSit ? shirtLegsFor(ctx.pose.view, ctx.charPose) : null;
  const drawn = shirt ? (anchor.slot === 'canvasLeft' || anchor.slot === 'far' ? shirt[0] : shirt[1]) : anchor.leg;
  if (!drawn) return '';
  const rig = rigLegOf(drawn);
  const limb = anchor.slot === 'canvasLeft' || anchor.slot === 'near' ? 'a' : 'b';
  const n = (v: number): string => (Math.round(v * 10) / 10).toString();
  const sock = ctx.socks && !ctx.socks.none ? ctx.socks : null;
  const shoe = ctx.shoes && !ctx.shoes.none ? ctx.shoes : null;
  // 55 号新袜子：袜筒是腿骨节点里的同形筒（小腿筒在 rig-shin 里跟着小腿转，过膝袜 / 连裤袜的大腿筒在 rig-thigh 里），
  // 脚掌节点里只留脚上的袜子和鞋。裤筒画在袜筒之上，靴筒再盖住裤脚和袜口。
  const sockDesign = sock ? sockDesignOf(sock.geometryId) ?? sockDesignOf(sock.id) : undefined;
  const footArgs = { state: footwearState(ctx), skin: {fill:color,stroke:ctx.skin.stroke}, sock: ctx.socks, shoe: ctx.shoes, scale: ctx.pose.limbScale, skipTube: Boolean(sockDesign) };
  const footAnchor = sockDesign ? (shirt ? { ...anchor, leg: drawn } : anchor)
    : rig.split ? { ...anchor, leg: rig.shin } : anchor;
  const { under, over } = renderFootArt({ anchor: footAnchor, ...footArgs });
  let thighTube = '';
  let sockShin = '';
  if (sockDesign && sock) {
    if (sockDesign.height !== 'no_show') sockShin = sockShinTubeArt(rig, sock);
    if (sockDesign.height === 'over_knee' || sockDesign.height === 'tights') {
      // 过膝袜盖到大腿上 40%，连裤袜盖满整段大腿（腰臀另有衣身 / 裙摆 / 裤腰盖着）
      thighTube = sockThighTubeArt(rig.thigh, rig.kneeY, sock, sockDesign.height === 'tights' ? 1 : 0.4);
    }
  } else if (rig.split) {
    // 旧袜子：袜筒 / 靴筒按小腿段重算（跟着脚掌转）；及膝长袜在衣服下面的大腿段补一段，静止时与原来连成一体
    if (sock && ['knee', 'over_knee', 'tights'].includes(sockHeightOf(sock)) && (!shoe || shoeCutOf(shoe) !== 'boot')) {
      thighTube = renderFootArt({ anchor: { ...anchor, sole: { x: anchor.sole.x, y: rig.kneeY + 1 }, leg: rig.thigh }, ...footArgs, state: 'sock' }).over;
    }
  }
  // 连续裤筒在大腿 / 小腿骨之下覆盖整条腿（放在 rig-shin 内统一驱动）；塞进靴筒的画在鞋靴之前，阔腿裤画在之后
  const wear = ctx.garments?.legwear;
  const outer = limb === 'a' ? -1 : 1;
  const pantsGroup = continuousPantsGroupArt(ctx, rig, limb, outer, anchor.sole);
  const overBootPants = Boolean(wear?.shin && wear.overBoot);
  return (
    `<g class="rig-thigh" data-limb="${limb}">${legRectArt(rig.thigh, color)}${thighTube}</g>` +
    `<g class="rig-shin" data-limb="${limb}" data-hip="${n(rig.hipX)},${n(rig.hipY)}" data-knee="${n(rig.kneeX)},${n(rig.kneeY)}" data-sole="${n(anchor.sole.x)},${n(anchor.sole.y)}">` +
    (footArgs.state==='bare'
      ? `<path class="rig-calf" data-offset="${12.5*footArgs.scale}" d="M${rig.kneeX} ${rig.kneeY}L${anchor.sole.x} ${anchor.sole.y-12.5*footArgs.scale}" stroke="${color}" stroke-width="${rig.shin.w}" stroke-linecap="round"/>`
      : `<path d="M${n(rig.kneeX)} ${n(rig.kneeY)}L${n(anchor.sole.x)} ${n(anchor.sole.y-5)}" stroke="${color}" stroke-width="${n(rig.shin.w*.9)}" stroke-linecap="round"/>${legRectArt(rig.shin, color)}`) +
    sockShin +
    (overBootPants ? '' : pantsGroup) + `<g class="rig-foot" data-limb="${limb}" data-foot="${anchor.side}">${under}${over}</g>` +
    (overBootPants ? pantsGroup : '') + `</g>`
  );
}

/**
 * 站立 rig 的连续裤筒：整条腿（短裤=大腿段，长裤=髋→膝→踝）用同一条折线圆头描边，
 * 对应小腿骨骼节点，由步态骨骼帧按真实关节同步驱动；不再有「大腿裤筒矩形 + 小腿裤筒矩形」在膝盖拼接。
 */
interface ContinuousPantSpec {
  readonly params: PantRuntimeParams;
  readonly style: PantArtStyle;
  readonly hip: { readonly x: number; readonly y: number };
  readonly rest: { readonly hipX: number; readonly hipY: number; readonly kneeX: number; readonly kneeY: number; readonly soleX: number; readonly soleY: number };
}


function mixLegacyHex(a: string, b: string, t: number): string {
  const pa = /^#[0-9a-fA-F]{6}$/.test(a) ? parseInt(a.slice(1), 16) : null;
  const pb = /^#[0-9a-fA-F]{6}$/.test(b) ? parseInt(b.slice(1), 16) : null;
  if (pa === null || pb === null) return b;
  const c = (sh: number) => Math.round(((pa >> sh) & 255) * (1 - t) + ((pb >> sh) & 255) * t);
  return '#' + ((1 << 24) | (c(16) << 16) | (c(8) << 8) | c(0)).toString(16).slice(1).toUpperCase();
}

/** 旧公主裙 / 旧制服的同源泡芙袖骨骼规范（复用服装 accent/shade 色，供 Pixi rig 动态袖片随骨骼摆动；不改 2D SVG 输出） */
function legacyPuffSleeveSpec(dress: ItemDef, uniform: NpcUniform | undefined): SleeveLayerSpec {
  const bus = busUniformColors(uniform);
  const fill = bus ? bus.shirt : (dress.accent && dress.accent !== 'none' ? dress.accent : (dress.color && dress.color !== 'none' ? dress.color : '#FFD1E8'));
  const outline = bus ? '#0284C7' : (dress.shade && dress.shade !== 'none' ? dress.shade : mixLegacyHex(fill, '#4A2B4F', 0.3));
  return {
    garmentId: 'legacy_puff',
    layer: 'inner',
    outline,
    strokes: [
      { garmentId: 'legacy_puff', fill, width: 27, upper: [0, 0.36], fore: null },
      { garmentId: 'legacy_puff', fill: mixLegacyHex(fill, outline, 0.28), width: 13.5, upper: [0.36, 0.47], fore: null },
    ],
  };
}

/** 连续裤筒参数与样式纯解析（continuousPantsGroupArt 与 Pixi Graphics 动态裤筒共用同一真源；默认 2D 输出逐字节不变） */
function continuousPantSpec(
  ctx: LimbContext,
  rig: RigLeg,
  limb: 'a' | 'b',
  outer: -1 | 1,
  sole: { x: number; y: number },
): ContinuousPantSpec | null {
  const wear = ctx.garments?.legwear;
  if (!wear || (!wear.thigh && !wear.shin)) return null;
  const tTube = wear.thigh ?? wear.shin!;
  const isShorts = !wear.shin;
  const n1 = (v: number): number => Math.round(v * 10) / 10;
  const hipX = n1(rig.hipX);
  const hipY = n1(rig.hipY);
  const kneeX = n1(rig.kneeX);
  const kneeY = n1(rig.kneeY);
  const soleX = n1(sole.x);
  const soleY = n1(sole.y);

  let w: number;
  let thighCoverT = 1;
  let hemPathT = 1;
  const tucked = !isShorts && !wear.overBoot && bootLike(ctx);
  let hemW = 0;
  if (isShorts) {
    const tube = wear.thigh!;
    w = rig.thigh.w + tube.padX * 2;
    const y = rig.thigh.y - tube.padTop;
    const bottomY = y + (rig.thigh.y + rig.thigh.h + tube.padBottom - y) * tube.cover;
    const bcx = rig.thigh.x + rig.thigh.w / 2;
    const tDx = kneeX - hipX;
    const tDy = kneeY - hipY;
    const tL = Math.hypot(tDx, tDy) || 1;
    const hemBottomT = ((bcx - hipX) * tDx + (bottomY - hipY) * tDy) / (tL * tL);
    thighCoverT = hemBottomT - (w * 0.5) / tL;
  } else {
    const shinTube = wear.shin!;
    w = rig.shin.w + shinTube.padX * 2;
    const effCover = tucked ? shinTube.cover : 1;
    const skinTop = rig.shin.y - shinTube.padTop;
    const topAt = !rig.split && shinTube.topAboveKnee !== undefined ? rig.kneeY - shinTube.topAboveKnee : undefined;
    const y = topAt !== undefined ? Math.min(skinTop, topAt) : skinTop;
    const bottomY = y + (rig.shin.y + rig.shin.h + shinTube.padBottom - y) * effCover;
    // 塞进靴筒的部分藏在不透明靴筒后：外轮廓裤脚宽度收进靴筒矩形内（靴筒宽 = rig.shin.w + 1.8），不露出裤脚侧角
    hemW = tucked ? Math.min(w, rig.shin.w - 0.6) : w;
    const sDx = soleX - kneeX;
    const sDy = soleY - kneeY;
    const l2 = Math.hypot(sDx, sDy) || 1;
    const bcx = rig.shin.x + rig.shin.w / 2;
    const outerT = ((bcx - kneeX) * sDx + (bottomY - kneeY) * sDy) / (l2 * l2);
    hemPathT = outerT - (w * 0.5) / l2;
  }
  const cuffed = (isShorts ? wear.thigh : wear.shin)?.cuff;
  const opening = (isShorts ? wear.thigh : wear.shin)?.opening;
  const params: PantRuntimeParams = {
    kind: isShorts ? 'shorts' : 'pants',
    topExtend: 8,
    thighCoverT,
    hemPathT,
    width: w,
    // 裤筒顶端与裤脚等宽（等粗直筒筒身）：顶端加宽会在外撇站姿下把两条裤筒画成喇叭裙片
    topWidth: w,
    hemWidth: isShorts ? w : hemW,
    outer,
    cuffHeight: cuffed?.height ?? 0,
  };
  const style: PantArtStyle = {
    garmentId: wear.garmentId,
    limb,
    fill: tTube.fill,
    stroke: tTube.stroke,
    strokeWidth: tTube.strokeWidth,
    width: w,
    ...(tTube.edge ? { edge: tTube.edge } : {}),
    // 侧面远侧裤腿压暗一档（绘本前后腿明暗区分），避免两条同色的腿叠成一块裙摆
    ...(ctx.pose.view === 'side' && limb === 'b' ? { farFill: mixGarmentHex(tTube.fill, tTube.edge ?? '#5B4B8A', 0.36) } : {}),
    ...(tTube.stripe ? { stripe: tTube.stripe } : {}),
    ...(tTube.seam ? { seam: tTube.seam } : {}),
    ...(tTube.crease ? { crease: tTube.crease } : {}),
    ...(tTube.check ? { check: tTube.check } : {}),
    ...(tTube.print ? { print: tTube.print } : {}),
    ...(cuffed && !tucked ? { cuff: cuffed } : {}),
    ...(tTube.colorblock ? { colorblock: tTube.colorblock } : {}),
    ...(tTube.gather ? { gather: true } : {}),
    ...(opening ? { opening } : {}),
    ...(wear.thigh?.pocket ? { pocketFill: wear.thigh.pocket.fill } : {}),
  };
  return {
    params,
    style,
    hip: { x: hipX, y: hipY },
    rest: { hipX, hipY, kneeX, kneeY, soleX, soleY },
  };
}

function continuousPantsGroupArt(
  ctx: LimbContext,
  rig: RigLeg,
  limb: 'a' | 'b',
  outer: -1 | 1,
  sole: { x: number; y: number },
): string {
  const spec = continuousPantSpec(ctx, rig, limb, outer, sole);
  if (!spec) return '';
  return renderContinuousPantGroup(spec.hip, spec.rest, spec.params, spec.style, (cx, y, width, fill) => legOpeningArt(cx, y, width, fill));
}

/** 站立姿态的全部腿脚（先画的在前：正面 / 背面画布左脚，侧面远侧脚） */
function rigLegsMarkup(ctx: LimbContext): string {
  const { feet } = ctx.pose;
  if (ctx.pose.view === 'side') {
    const far = feet.left.slot === 'far' ? feet.left : feet.right;
    const near = far === feet.left ? feet.right : feet.left;
    return rigLegMarkup(ctx, far, ctx.skin.leg) + rigLegMarkup(ctx, near, ctx.skin.base);
  }
  return ctx.pose.view === 'front'
    ? rigLegMarkup(ctx, feet.right) + rigLegMarkup(ctx, feet.left)
    : rigLegMarkup(ctx, feet.left) + rigLegMarkup(ctx, feet.right);
}

function forearms(ctx:LimbContext) {
  if(!ctx.rig||ctx.pose.view!=='front') return '';
  return (['a','b'] as const).map(key=>{
    if(ctx.pose.gestureArms[key] || inlineForearm(ctx.pose.arms[key])) return '';
    const {elbow:e,wrist:w}=ctx.pose.arms[key];
    // 55 号：长袖的前臂袖片跟着这条前臂走（class rig-sleeve-stroke，骨骼层每帧用肘 / 腕坐标重写 d）
    return `<path data-forearm="${key}" d="M${e.x} ${e.y}L${w.x} ${w.y}" stroke="${ctx.skin.base}" stroke-width="${ARM_SKIN_STROKE_WIDTH}" stroke-linecap="round" fill="none"/>` + sleeveArt(ctx.garments, ctx.pose.arms[key], key, 'fore');
  }).join('');
}

/** 背面视角下位于胸前 / 脸前 / 腿上（被躯干、裙摆与后背自然遮挡）的动作集合 */
const BACK_FRONT_OF_BODY_ACTIONS = new Set([
  'cart',
  'microphone',
  'trolley',
  'tray',
  'box',
  'hold_box',
  'hug_teddy',
  'give_toy',
  'cover_eyes',
  'pat',
  'brush',
  'bath_scrub',
  'laser_point',
  'point',
  'scan',
  'offer_cash',
  'tap_card',
  'steer',
  // 56 号遗留：坐姿（坐椅子 / 席地）时前臂和手掌搭在身前的腿上，从背后看必须被身体挡住
  'sit',
  'sitFloor',
]);

function handLayerFor(ctx: LimbContext, side: AnatomicalSide): { palm: string; fingers: string } {
  const anchor = ctx.pose.hands[side];
  const isGesture = anchor.slot === 'canvasLeft' ? ctx.pose.gestureArms.a : ctx.pose.gestureArms.b;
  if (isGesture) return { palm: '', fingers: '' };
  const art = renderHandArt({ width: ctx.palmWidth, anchor, grip: ctx.gripOf(side), skin: handSkin(ctx), glove: ctx.glove, scale: ctx.pose.limbScale });
  return { palm: art.back, fingers: art.front };
}

function handLayers(ctx: LimbContext): { palms: string; fingers: string } {
  const left = handLayerFor(ctx, 'left');
  const right = handLayerFor(ctx, 'right');
  return { palms: left.palm + right.palm, fingers: left.fingers + right.fingers };
}

/**
 * 75 号 P1：站立背面垂手（非坐姿、不伸在身前、relaxed 空手）在后发之上的「前臂 + 袖片 + 掌心」轻量镜像层。
 * 原 `.layer-hand` 按契约仍排在 `.layer-back-body` 之前（层序由 doc55Rig / doc55FrameMotion 钉定），后画的
 * 后发与后背衣身会把小臂和掌心盖住；本层复用同一份前臂/袖片子段与 renderHandArt 掌心图形（仅去掉会被全图计数的
 * `data-joint` / `data-edge` 属性，外层用独立 class / `data-back-palm`），放在后发之后、双肩包 frontLayer 之前，
 * 不改变 `.layer-hand` 数量与层序，也不改变背包遮挡关系。步态中由 Pixi 骨骼绑定同步驱动前臂/袖片与掌心 / 掌形。
 */
/** 单段直线与「x ∈ [wristX-tol, wristX+tol] 且 y ≥ minY」腕部覆盖区域是否相交（先将线段裁到 y ≥ minY 半平面再比 x 区间） */
function segOverlapsWristBand(x0: number, y0: number, x1: number, y1: number, wristX: number, tol: number, minY: number): boolean {
  if (Math.max(y0, y1) < minY) return false;
  let ax = x0, bx = x1;
  if (y0 < minY || y1 < minY) {
    const t = (minY - y0) / (y1 - y0 || 1e-9);
    const ix = x0 + (x1 - x0) * t;
    if (y0 < minY) ax = ix;
    else bx = ix;
  }
  return Math.max(Math.min(ax, bx), wristX - tol) <= Math.min(Math.max(ax, bx), wristX + tol) + 1e-6;
}

/**
 * 规范 SVG 路径求值为折线段序列（支持 M/L/H/V/C/S/Q/T/A/Z 大小写绝对/相对、隐式重复参数，Bézier 与椭圆弧细分）：
 * 不再用数字两两配对正则（H/V 单参数、A 七参数、相对命令会让数字两两错位）。仅在渲染构建期使用。
 */
function pathSegmentsOf(d: string): Array<[number, number, number, number]> {
  const tokens = d.match(/[MmLlHhVvCcSsQqTtAaZz]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g) ?? [];
  const segs: Array<[number, number, number, number]> = [];
  let x = 0, y = 0, sx = 0, sy = 0, cmd = '', prevCmdU = '', ctrlX = 0, ctrlY = 0;
  const lineTo = (nx: number, ny: number) => { segs.push([x, y, nx, ny]); x = nx; y = ny; };
  const cubicTo = (x1: number, y1: number, x2: number, y2: number, nx: number, ny: number) => {
    const ox = x, oy = y;
    for (let i = 1; i <= 16; i++) {
      const t = i / 16, mt = 1 - t;
      const px = mt * mt * mt * ox + 3 * mt * mt * t * x1 + 3 * mt * t * t * x2 + t * t * t * nx;
      const py = mt * mt * mt * oy + 3 * mt * mt * t * y1 + 3 * mt * t * t * y2 + t * t * t * ny;
      segs.push([x, y, px, py]); x = px; y = py;
    }
    x = nx; y = ny;
  };
  const quadTo = (x1: number, y1: number, nx: number, ny: number) => {
    const ox = x, oy = y;
    for (let i = 1; i <= 12; i++) {
      const t = i / 12, mt = 1 - t;
      const px = mt * mt * ox + 2 * mt * t * x1 + t * t * nx;
      const py = mt * mt * oy + 2 * mt * t * y1 + t * t * ny;
      segs.push([x, y, px, py]); x = px; y = py;
    }
    x = nx; y = ny;
  };
  const arcTo = (rxIn: number, ryIn: number, phiDeg: number, laf: number, sf: number, nx: number, ny: number) => {
    const ox = x, oy = y;
    const rx0 = Math.abs(rxIn), ry0 = Math.abs(ryIn);
    if (rx0 < 1e-6 || ry0 < 1e-6) { lineTo(nx, ny); return; }
    const phi = (phiDeg * Math.PI) / 180, cp = Math.cos(phi), sp = Math.sin(phi);
    const x1p = cp * (ox - nx) / 2 + sp * (oy - ny) / 2, y1p = -sp * (ox - nx) / 2 + cp * (oy - ny) / 2;
    const lam = (x1p * x1p) / (rx0 * rx0) + (y1p * y1p) / (ry0 * ry0);
    const scale = lam > 1 ? Math.sqrt(lam) : 1, rx = rx0 * scale, ry = ry0 * scale;
    const den = (rx * rx * y1p * y1p) + (ry * ry * x1p * x1p);
    const coef = den > 0 ? (laf !== sf ? 1 : -1) * Math.sqrt(Math.max(0, (rx * rx * ry * ry - den) / den)) : 0;
    const cxp = coef * ((rx * y1p) / ry), cyp = coef * (-(ry * x1p) / rx);
    const cx = cp * cxp - sp * cyp + (ox + nx) / 2, cy = sp * cxp + cp * cyp + (oy + ny) / 2;
    const ux = (x1p - cxp) / rx, uy = (y1p - cyp) / ry, vx = (-x1p - cxp) / rx, vy = (-y1p - cyp) / ry;
    const a0 = Math.atan2(uy, ux);
    let da = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
    if (!sf && da > 0) da -= 2 * Math.PI;
    else if (sf && da < 0) da += 2 * Math.PI;
    const steps = Math.max(8, Math.ceil((Math.abs(da) / Math.PI) * 16));
    let px = ox, py = oy;
    for (let i = 1; i <= steps; i++) {
      const a = a0 + (da * i) / steps;
      const qx = cx + rx * Math.cos(a) * cp - ry * Math.sin(a) * sp;
      const qy = cy + rx * Math.cos(a) * sp + ry * Math.sin(a) * cp;
      segs.push([px, py, qx, qy]);
      px = qx; py = qy;
    }
    x = nx; y = ny;
  };

  const arity: Record<string, number> = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7, Z: 0 };
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (/^[A-Za-z]$/.test(tok)) {
      cmd = tok;
      i++;
      if (tok === 'Z' || tok === 'z') {
        lineTo(sx, sy);
        prevCmdU = 'Z'; cmd = '';
      }
      continue;
    }
    if (!cmd) { i++; continue; }
    const u = cmd.toUpperCase();
    const n = arity[u] ?? 0;
    if (i + n > tokens.length) break;
    const rel = cmd !== u;
    const a = tokens.slice(i, i + n).map(Number);
    i += n;
    const ox = x, oy = y;
    switch (u) {
      case 'M': {
        const nx = rel ? ox + a[0]! : a[0]!, ny = rel ? oy + a[1]! : a[1]!;
        x = nx; y = ny; sx = nx; sy = ny;
        cmd = rel ? 'l' : 'L';
        prevCmdU = 'M';
        break;
      }
      case 'L': lineTo(rel ? ox + a[0]! : a[0]!, rel ? oy + a[1]! : a[1]!); prevCmdU = 'L'; break;
      case 'H': lineTo(rel ? ox + a[0]! : a[0]!, oy); prevCmdU = 'H'; break;
      case 'V': lineTo(ox, rel ? oy + a[0]! : a[0]!); prevCmdU = 'V'; break;
      case 'C': {
        const x1 = rel ? ox + a[0]! : a[0]!, y1 = rel ? oy + a[1]! : a[1]!, x2 = rel ? ox + a[2]! : a[2]!, y2 = rel ? oy + a[3]! : a[3]!;
        cubicTo(x1, y1, x2, y2, rel ? ox + a[4]! : a[4]!, rel ? oy + a[5]! : a[5]!);
        ctrlX = x2; ctrlY = y2; prevCmdU = 'C';
        break;
      }
      case 'S': {
        const x1 = (prevCmdU === 'C' || prevCmdU === 'S') ? 2 * ox - ctrlX : ox;
        const y1 = (prevCmdU === 'C' || prevCmdU === 'S') ? 2 * oy - ctrlY : oy;
        const x2 = rel ? ox + a[0]! : a[0]!, y2 = rel ? oy + a[1]! : a[1]!;
        cubicTo(x1, y1, x2, y2, rel ? ox + a[2]! : a[2]!, rel ? oy + a[3]! : a[3]!);
        ctrlX = x2; ctrlY = y2; prevCmdU = 'S';
        break;
      }
      case 'Q': {
        const x1 = rel ? ox + a[0]! : a[0]!, y1 = rel ? oy + a[1]! : a[1]!;
        quadTo(x1, y1, rel ? ox + a[2]! : a[2]!, rel ? oy + a[3]! : a[3]!);
        ctrlX = x1; ctrlY = y1; prevCmdU = 'Q';
        break;
      }
      case 'T': {
        const x1 = (prevCmdU === 'Q' || prevCmdU === 'T') ? 2 * ox - ctrlX : ox;
        const y1 = (prevCmdU === 'Q' || prevCmdU === 'T') ? 2 * oy - ctrlY : oy;
        quadTo(x1, y1, rel ? ox + a[0]! : a[0]!, rel ? oy + a[1]! : a[1]!);
        ctrlX = x1; ctrlY = y1; prevCmdU = 'T';
        break;
      }
      case 'A':
        arcTo(a[0]!, a[1]!, a[2]!, a[3]!, a[4]!, rel ? ox + a[5]! : a[5]!, rel ? oy + a[6]! : a[6]!);
        prevCmdU = 'A';
        break;
      default: prevCmdU = ''; break;
    }
  }
  return segs;
}

/** 后发几何在该手腕横坐标附近是否真的垂到手腕高度（≥238）：规范路径边界与圆/椭圆几何求交，不被 H/V/A 命令错位干扰 */
function backHairCoversWrist(hairMarkup: string, wristX: number): boolean {
  const tol = 38, minY = 238;
  for (const m of hairMarkup.matchAll(/\sd="([^"]+)"/g)) {
    for (const [x0, y0, x1, y1] of pathSegmentsOf(m[1]!)) {
      if (segOverlapsWristBand(x0, y0, x1, y1, wristX, tol, minY)) return true;
    }
  }
  for (const m of hairMarkup.matchAll(/<(circle|ellipse)\b([^>]*?)\/?>/g)) {
    const attrs = m[2]!;
    const attrNum = (k: string, def = NaN) => { const v = new RegExp(`\\b${k}="([^"]+)"`).exec(attrs)?.[1]; return v === undefined ? def : Number(v); };
    const cx = attrNum('cx'), cy = attrNum('cy');
    const rx = m[1] === 'circle' ? attrNum('r') : attrNum('rx');
    const ry = m[1] === 'circle' ? attrNum('r') : attrNum('ry');
    if (![cx, cy, rx, ry].every(Number.isFinite)) continue;
    if (cy + ry >= minY && Math.abs(cx - wristX) <= tol + rx) return true;
  }
  return false;
}

function backPalmMirrorOf(ctx: LimbContext, side: AnatomicalSide, limb: 'a' | 'b', palmArtBack: string, backHairMarkup: string): string {
  if (ctx.charPose === 'sit' || ctx.gripOf(side) !== 'relaxed' || !palmArtBack) return '';
  if (!backHairCoversWrist(backHairMarkup, ctx.pose.hands[side].wrist.x)) return '';
  const anchor = ctx.pose.hands[side];
  const isGesture = anchor.slot === 'canvasLeft' ? ctx.pose.gestureArms.a : ctx.pose.gestureArms.b;
  if (isGesture) return '';
  const openEnd = palmArtBack.indexOf('>');
  const closeStart = palmArtBack.lastIndexOf('</g>');
  if (openEnd < 0 || closeStart <= openEnd) return '';
  const openTag = palmArtBack.slice(0, openEnd);
  const tf = /transform="([^"]+)"/.exec(openTag)?.[1];
  if (!tf) return '';
  const widthAttr = /data-width="([^"]+)"/.exec(openTag)?.[1];
  const mirror = /data-contour="([^"]+)"/.exec(openTag)?.[1] ?? '1';
  const inner = palmArtBack
    .slice(openEnd + 1, closeStart)
    .replace(' data-joint="wrist"', '')
    .replace(/data-edge="[^"]*"\s*/g, '');
  const { elbow, wrist } = anchor.arm;
  let foreSleeves = '';
  for (const layer of ctx.garments?.sleeves ?? []) {
    for (const stroke of layer.strokes) {
      if (!stroke.fore) continue;
      const [a, b] = stroke.fore;
      if (b <= a) continue;
      foreSleeves += `<path data-back-part="sleeve" data-back-span="${a},${b}" data-garment="${stroke.garmentId}" d="${sleeveSubPath(elbow, wrist, a, b)}" stroke="${stroke.fill}" stroke-width="${num(stroke.width)}" stroke-linecap="round" stroke-linejoin="round" fill="none"/>`;
    }
  }
  const foreSkin = `<path data-back-part="skin" d="${sleeveSubPath(elbow, wrist, 0, 1)}" fill="none" stroke="${ctx.skin.base}" stroke-width="${ARM_SKIN_STROKE_WIDTH}" stroke-linecap="round" stroke-linejoin="round"/>`;
  return `<g class="layer-back-palm" data-back-palm="${side}" data-back-limb="${limb}">${foreSkin}${foreSleeves}<g class="layer-back-palm-hand" data-back-palm-hand="1" data-back-contour="${mirror}"${widthAttr ? ` data-width="${widthAttr}"` : ''} transform="${tf}">${inner}</g></g>`;
}

/** 旧装饰槽（未接入真实装备时的魔杖 / 包包）：抓握点同样落在真实掌心 */
function handheldSVG(wand: ItemDef | undefined, bag: ItemDef | undefined, uid: string, ctx: LimbContext): string {
  let out = '';
  if (wand && !wand.none) {
    const wandPt = ctx.pose.hands.right.palm;
    // 兼容旧试穿/NPC/单测：wand_star 保持金黄、wand_rainbow 复用 auroraDress 渐变，新增手持物复用统一 bagArt.ts
    const isLegacyWand =
      wand.id === 'wand_star' ||
      wand.id === 'wand_heart' ||
      wand.id === 'wand_rainbow' ||
      wand.id === 'wand_moon' ||
      wand.id === 'wand_flower' ||
      wand.id === 'wand_snow';
    if (isLegacyWand) {
      const rainbow = wand.id === 'wand_rainbow';
      const extra = newWandHead(wand.id);
      const head = extra
        ? `<g transform="translate(0 -67) scale(1.85)">${extra}</g>`
        : wand.variant === 'heart'
          ? heart(0, -66, 22, '#FB7185', 1)
          : `<path d="M0 -90 L7 -74 L24 -72 L11 -61 L15 -45 L0 -54 L-15 -45 L-11 -61 L-24 -72 L-7 -74 Z" fill="${rainbow ? `url(#auroraDress_${uid})` : '#FDE047'}" stroke="#F59E0B" stroke-width="2"/>`;
      const headStroke =
        wand.variant === 'heart'
          ? `<path d="M0 -46 C-17 -58, -19 -72, -10 -76 C-4 -78, 0 -73, 0 -71 C0 -73, 4 -78, 10 -76 C19 -72, 17 -58, 0 -46 Z" fill="none" stroke="#BE185D" stroke-width="1.6"/>`
          : '';
      out += `<g class="layer-wand" data-hand="right" transform="translate(${wandPt.x.toFixed(1)}, ${wandPt.y.toFixed(1)}) rotate(16)">
          <rect x="-3" y="-68" width="6" height="84" rx="3" fill="${wand.color ?? '#F9A8D4'}" stroke="#fff" stroke-width="1.4"/>
          ${head}${headStroke}
          <circle cx="0" cy="-68" r="4.5" fill="#FFFFFF" opacity="0.85"/>
        </g>`;
    } else {
      const inner = scopeIds(renderHandheldArtworkInner(wand.id), svgUid());
      out += `<g class="layer-wand" data-hand="right" transform="translate(${wandPt.x.toFixed(1)} ${wandPt.y.toFixed(1)}) scale(1.38) translate(-24 -44)">${inner}</g>`;
    }
  }
  if (bag && !bag.none) {
    const bagPt = ctx.pose.hands.left.palm;
    const skin = WEARABLE_BAG_SKIN_MAP[bag.id];
    const defId = skin?.defId ?? 'carry.handbag.small';
    const inner = scopeIds(renderBagArtworkInner(defId, bag.id), svgUid());
    if (defId === 'carry.backpack.basic' || defId === 'carry.backpack.large') {
      out += `<g class="layer-bag" transform="translate(160 236) scale(2.4) translate(-24 -25)" opacity="0.96">${inner}</g>`;
    } else {
      out += `<g class="layer-bag" data-hand="left" transform="translate(${bagPt.x.toFixed(1)} ${bagPt.y.toFixed(1)}) scale(1.28) translate(-24 -12)">${inner}</g>`;
    }
  }
  return out;
}

// ───────────────────── 48 号 §7：公交制服（售票员 / 司机） ─────────────────────

interface BusUniformColors {
  readonly shirt: string;
  readonly bottom: string;
  /** 司机是外套（领带、翻领、金扣），售票员是衬衣（领结） */
  readonly jacket: boolean;
}

/**
 * 公交两套制服的配色：售票员天蓝衬衣 + 深蓝裙 / 裤，司机海军蓝上衣 + 藏青裤。
 * 只在岗时盖在人物自己的衣服上（存档里的穿搭不变）；其它制服和不穿制服返回 null。
 */
function busUniformColors(uniform: NpcUniform | undefined): BusUniformColors | null {
  if (uniform === 'bus_clerk') return { shirt: '#7DD3FC', bottom: '#1E3A8A', jacket: false };
  if (uniform === 'bus_driver') return { shirt: '#1E3A8A', bottom: '#172554', jacket: true };
  return null;
}

/** 公交制服在背面 / 侧面身体节点上的标记：只有这两套制服带，其它制服的画面不变 */
function busUniformMarker(uniform: NpcUniform | undefined): string {
  return uniform === 'bus_clerk' || uniform === 'bus_driver' ? ` data-uniform="${uniform}"` : '';
}

const isMarketUniform = (uniform: NpcUniform | undefined): uniform is 'supermarket' | 'supermarket_staff' =>
  uniform === 'supermarket' || uniform === 'supermarket_staff';

function marketUniformBackOverlay(uniform: NpcUniform | undefined): string {
  if (!isMarketUniform(uniform)) return '';
  return `<g class="layer-uniform" data-uniform="${uniform}"><path d="M148 200 L144 254 M172 200 L176 254" fill="none" stroke="#10B981" stroke-width="5" stroke-linecap="round"/><path d="M132 252 Q160 264 188 252 L190 258 Q160 271 130 258 Z" fill="#10B981" stroke="#FFFFFF" stroke-width="1.6"/><path d="M160 258 L152 271 M160 258 L168 271" fill="none" stroke="#34D399" stroke-width="3" stroke-linecap="round"/><circle cx="160" cy="257" r="3.4" fill="#FEF08A" stroke="#047857" stroke-width="1.1"/></g>`;
}

function marketUniformSideOverlay(uniform: NpcUniform | undefined, sit: boolean): string {
  if (!isMarketUniform(uniform)) return '';
  const apronPath = sit
    ? 'M148 206 L184 206 L190 296 L142 296 Z'
    : 'M150 206 L186 206 L192 308 L144 308 Z';
  return `<g class="layer-uniform" data-uniform="${uniform}"><path d="${apronPath}" fill="#10B981" stroke="#FFFFFF" stroke-width="2"/><rect x="160" y="256" width="18" height="16" rx="4" fill="#34D399" stroke="#FFFFFF" stroke-width="1.2"/><rect x="168" y="220" width="12" height="8" rx="2.5" fill="#FEF08A" stroke="#047857" stroke-width="1"/></g>`;
}

/**
 * 公交制服的正面：盖在人物自己的衣服之上。女孩身形连裙摆一起换成制服下装（坐姿、盘坐各用各的裙形），
 * 男孩身形的衣裤颜色由 boyBodySVG 给，这里只加领口、领结 / 领带、扣子和胸牌。
 */
function busUniformFront(uniform: 'bus_clerk' | 'bus_driver', pose: Pose, bodyType: BodyType, floorSit: boolean): string {
  const c = busUniformColors(uniform)!;
  const sit = pose === 'sit';
  const girl = bodyType === 'girl';
  const top = floorSit ? 210 : 196;
  const shirt = !girl
    ? ''
    : floorSit
      ? `<path d="M134 210 C144 220, 176 220, 186 210 L190 258 C176 264, 144 264, 130 258 Z" fill="${c.shirt}" stroke="#FFFFFF" stroke-width="2.2"/>`
      : sit
        ? `<path d="M134 196 C144 206, 176 206, 186 196 L190 244 C176 251, 144 251, 130 244 Z" fill="${c.shirt}" stroke="#FFFFFF" stroke-width="2.2"/>`
        : `<path d="M134 196 C144 206, 176 206, 186 196 L191 262 C176 268, 144 268, 129 262 Z" fill="${c.shirt}" stroke="#FFFFFF" stroke-width="2.2"/>`;
  const bottom = !girl
    ? ''
    : floorSit
      ? `<path d="M134 254 L186 254 C212 282, 224 328, 212 356 C184 366, 136 366, 108 356 C96 328, 108 282, 134 254 Z" fill="${c.bottom}" stroke="#FFFFFF" stroke-width="2.4"/>`
      : sit
        ? `<path d="M134 238 L186 238 C214 258, 226 288, 218 314 C192 326, 128 326, 102 314 C94 288, 106 258, 134 238 Z" fill="${c.bottom}" stroke="#FFFFFF" stroke-width="2.4"/>`
        : `<path d="M134 256 L186 256 C212 282, 232 318, 230 346 C206 357, 182 356, 160 352 C138 356, 114 357, 90 346 C88 318, 108 282, 134 256 Z" fill="${c.bottom}" stroke="#FFFFFF" stroke-width="2.4"/>`;
  const sleeves =
    !girl
      ? ''
      : floorSit
        ? `<ellipse cx="122" cy="222" rx="16" ry="14" fill="${c.shirt}" stroke="#FFFFFF" stroke-width="2"/><ellipse cx="198" cy="222" rx="16" ry="14" fill="${c.shirt}" stroke="#FFFFFF" stroke-width="2"/>`
        : `<ellipse cx="122" cy="208" rx="17" ry="15" fill="${c.shirt}" stroke="#FFFFFF" stroke-width="2"/><ellipse cx="198" cy="208" rx="17" ry="15" fill="${c.shirt}" stroke="#FFFFFF" stroke-width="2"/>`;
  const collar = `<path d="M145 ${top + 2} L160 ${top + 15} L175 ${top + 2} L170 ${top} L160 ${top + 7} L150 ${top} Z" fill="#FFFFFF" stroke="#0284C7" stroke-width="1.1"/>`;
  const trim =
    uniform === 'bus_clerk'
      ? // 售票员：粉色领结
        `<path d="M160 ${top + 13} L149 ${top + 7} C146 ${top + 11}, 146 ${top + 18}, 149 ${top + 21} Z M160 ${top + 13} L171 ${top + 7} C174 ${top + 11}, 174 ${top + 18}, 171 ${top + 21} Z" fill="#F472B6" stroke="#BE185D" stroke-width="1.3"/><circle cx="160" cy="${top + 13.5}" r="3" fill="#FBCFE8" stroke="#BE185D" stroke-width="1"/>`
      : // 司机：领带和两片翻领
        `<path d="M157 ${top + 9} L163 ${top + 9} L162 ${top + 34} L160 ${top + 40} L158 ${top + 34} Z" fill="#0F172A"/><path d="M146 ${top + 2} L158 ${top + 34} L150 ${top + 36} L139 ${top + 12} Z M174 ${top + 2} L162 ${top + 34} L170 ${top + 36} L181 ${top + 12} Z" fill="#1E3A8A" stroke="#93C5FD" stroke-width="1"/>`;
  const buttons =
    uniform === 'bus_driver'
      ? [42, 54, 66].map((dy) => `<circle cx="160" cy="${top + dy}" r="2.6" fill="#FDE047" stroke="#B45309" stroke-width="1"/>`).join('')
      : [30, 42, 54].map((dy) => `<circle cx="160" cy="${top + dy}" r="1.6" fill="#FFFFFF" stroke="#0284C7" stroke-width="0.8"/>`).join('');
  const badge = `<rect x="170" y="${top + 27}" width="15" height="9" rx="2.5" fill="#FEF08A" stroke="#0284C7" stroke-width="1.2"/><path d="M173.5 ${top + 31.5}h8" stroke="#0284C7" stroke-width="1.2"/>`;
  return `<g class="layer-uniform" data-uniform="${uniform}">${sleeves}${bottom}${shirt}${collar}${trim}${buttons}${badge}</g>`;
}

function boyBodySVG(dress: ItemDef | undefined, ctx: LimbContext, uniform: NpcUniform | undefined, armsMarkupOverride?: string): string {
  const { skin } = ctx;
  const pose = ctx.charPose;
  const bus = busUniformColors(uniform);
  const shirt =
    bus
      ? bus.shirt
      : uniform === 'supermarket' || uniform === 'supermarket_staff'
        ? '#ECFDF5'
        : uniform === 'security_guard'
          ? '#1E3A8A'
          : uniform === 'bank_teller_m' || uniform === 'bank_teller_f'
            ? '#F8FAFC'
            : uniform === 'food_staff'
              ? '#FEF9C3'
              : uniform === 'bakery'
                ? '#FFFBEB'
                : dress?.color ?? '#60A5FA';
  const shorts =
    bus
      ? bus.bottom
      : uniform === 'supermarket' || uniform === 'supermarket_staff'
        ? '#047857'
        : uniform === 'security_guard'
          ? '#0F172A'
          : uniform === 'bank_teller_m' || uniform === 'bank_teller_f'
            ? '#1E293B'
            : uniform === 'bakery'
              ? '#92400E'
              : '#3B82F6';
  const arms = armsMarkupOverride ?? bodyArms(ctx);
  const feet = feetArt(ctx);
  const legs = legsArt(ctx);
  // 43 号 H12：衬衫在男生身形上是白领子 + 扣子，别的衣物还是原来的圆领口
  const boyNeckline = (top: number): string =>
    isShirt(dress)
      ? shirtCollar(160, top)
      : `<path d="M144 ${top} Q160 ${top + 14} 176 ${top}" fill="none" stroke="${shorts}" stroke-width="3" stroke-linecap="round"/>`;
  if (ctx.floorSit) {
    return `<g class="layer-dress layer-boy-body is-floor-sit-front" data-pose="floor-sit">
      ${feet.under}${legs}${feet.over}
      ${kneelingShorts(shorts)}
      <path d="M128 212 L192 212 L206 246 L188 252 L188 296 L132 296 L132 252 L114 246 Z" fill="${shirt}" stroke="#FFFFFF" stroke-width="2.2" stroke-linejoin="round"/>${isShirt(dress) ? boyNeckline(212) : ''}
      ${arms}
    </g>`;
  }
  if (pose === 'sit') {
    return `<g class="layer-dress layer-boy-body is-seated-front" data-pose="sit">
      ${feet.under}
      ${legs}
      ${feet.over}
      <!-- 坐姿膝盖与横向短裤 -->
      <ellipse cx="139" cy="316" rx="14" ry="9" fill="${skin.base}"/>
      <ellipse cx="181" cy="316" rx="14" ry="9" fill="${skin.base}"/>
      <path d="M122 274 L198 274 L206 316 L166 316 L160 296 L154 316 L114 316 Z" fill="${shorts}" stroke="#FFFFFF" stroke-width="2" stroke-linejoin="round"/>
      <!-- 上衣与双臂 -->
      <path d="M128 198 L192 198 L206 232 L188 238 L188 278 L132 278 L132 238 L114 232 Z" fill="${shirt}" stroke="#FFFFFF" stroke-width="2.2" stroke-linejoin="round"/>
      ${boyNeckline(198)}
      ${arms}
    </g>`;
  }
  return `<g class="layer-dress layer-boy-body">
    ${ctx.rig ? '' : `${feet.under}${legs}${feet.over}`}
    <!-- 短裤 -->
    <path d="M126 278 L194 278 L198 338 L166 338 L160 308 L154 338 L122 338 Z" fill="${shorts}" stroke="#FFFFFF" stroke-width="2" stroke-linejoin="round"/>
    ${arms}
    <!-- 简洁T恤 -->
    <path d="M128 198 L192 198 L206 232 L188 238 L188 282 L132 282 L132 238 L114 232 Z" fill="${shirt}" stroke="#FFFFFF" stroke-width="2.2" stroke-linejoin="round"/>
    ${boyNeckline(198)}
  </g>`;
}

function uniformOverlayFront(uniform: NpcUniform | undefined, pose: Pose = 'stand', bodyType: BodyType = 'girl', floorSit = false): string {
  if (!uniform) return '';
  switch (uniform) {
    case 'mayor':
      return `<g class="layer-uniform">
        <path d="M128 198 L146 244 L130 286 L120 278 Z M192 198 L174 244 L190 286 L200 278 Z" fill="#F472B6" stroke="#BE185D" stroke-width="2"/>
        <path d="M146 198 L160 226 L174 198 Z" fill="#FFFFFF" stroke="#F9A8D4" stroke-width="1.6"/>
        ${star(178, 224, 8, '#FDE047')}
      </g>`;
    case 'supermarket':
    case 'supermarket_staff':
      return `<g class="layer-uniform" data-uniform="${uniform}">
        <path d="M138 206 L182 206 L188 308 Q160 318 132 308 Z" fill="#10B981" stroke="#FFFFFF" stroke-width="2"/>
        <rect x="145" y="258" width="30" height="22" rx="6" fill="#34D399" stroke="#FFFFFF" stroke-width="1.5"/>
        <rect x="160" y="220" width="18" height="10" rx="3" fill="#FEF08A" stroke="#047857" stroke-width="1.2"/>
      </g>`;
    case 'food_staff':
      return `<g class="layer-uniform" data-uniform="food_staff">
        <path d="M138 208 L182 208 L188 306 Q160 316 132 306 Z" fill="#FEF3C7" stroke="#D97706" stroke-width="2"/>
        <rect x="146" y="258" width="28" height="20" rx="6" fill="#FDE68A" stroke="#B45309" stroke-width="1.4"/>
        <rect x="160" y="220" width="18" height="9" rx="3" fill="#FFFFFF" stroke="#D97706" stroke-width="1.2"/>
      </g>`;
    case 'security_guard':
      return `<g class="layer-uniform" data-uniform="security_guard">
        <!-- 深蓝保安制服、胸牌与腰带（儿童友好无武器） -->
        <path d="M130 198 L190 198 L192 284 L128 284 Z" fill="#1E3A8A" stroke="#93C5FD" stroke-width="2"/>
        <path d="M153 198 L160 222 L167 198 Z" fill="#FFFFFF"/>
        <path d="M157 216 L163 216 L162 254 L160 262 L158 254 Z" fill="#0F172A"/>
        <rect x="128" y="274" width="64" height="10" rx="3" fill="#0F172A"/>
        <rect x="154" y="275" width="12" height="8" rx="2" fill="#FBBF24"/>
        <path d="M174 222 L182 225 L180 235 L174 238 L168 235 L166 225 Z" fill="#FDE047" stroke="#B45309" stroke-width="1.2"/>
      </g>`;
    case 'bank_teller_m':
      return `<g class="layer-uniform" data-uniform="bank_teller_m">
        <path d="M130 198 L190 198 L192 284 L128 284 Z" fill="#1E293B" stroke="#CBD5E1" stroke-width="2"/>
        <path d="M148 198 L160 232 L172 198 Z" fill="#FFFFFF"/>
        <path d="M157 210 L163 210 L162 250 L160 258 L158 250 Z" fill="#2563EB"/>
        <rect x="168" y="222" width="16" height="9" rx="2.5" fill="#FEF08A" stroke="#1D4ED8" stroke-width="1.2"/>
      </g>`;
    case 'bank_teller_f':
      return `<g class="layer-uniform" data-uniform="bank_teller_f">
        <path d="M132 198 L188 198 L192 276 L128 276 Z" fill="#1D4ED8" stroke="#DBEAFE" stroke-width="2"/>
        <path d="M148 198 L160 228 L172 198 Z" fill="#FFFFFF"/>
        <path d="M150 208 Q160 222 170 208 L165 230 L160 224 L155 230 Z" fill="#F472B6" stroke="#BE185D" stroke-width="1.2"/>
        <rect x="168" y="224" width="16" height="9" rx="2.5" fill="#FEF08A" stroke="#1E3A8A" stroke-width="1.2"/>
      </g>`;
    case 'bakery':
      return `<g class="layer-uniform">
        <path d="M138 208 L182 208 L188 308 Q160 318 132 308 Z" fill="#FFFDF5" stroke="#F59E0B" stroke-width="2.2"/>
        <path d="M144 260 L176 260 L174 282 Q160 288 146 282 Z" fill="#FDE68A" stroke="#D97706" stroke-width="1.4"/>
      </g>`;
    case 'hair_salon':
      return `<g class="layer-uniform">
        <path d="M136 218 L184 218 L192 310 Q160 318 128 310 Z" fill="#DDD6FE" stroke="#7C3AED" stroke-width="2"/>
        <rect x="144" y="260" width="32" height="22" rx="6" fill="#F5F3FF" stroke="#8B5CF6" stroke-width="1.4"/>
        <path d="M153 266 L160 276 M160 266 L153 276" stroke="#EC4899" stroke-width="2" stroke-linecap="round"/>
        <rect x="165" y="264" width="6" height="14" rx="2" fill="#F472B6"/>
      </g>`;
    case 'boutique':
      return `<g class="layer-uniform">
        <path d="M138 198 Q160 248 182 198" fill="none" stroke="#FDE047" stroke-width="6" stroke-linecap="round"/>
        <path d="M138 198 Q160 248 182 198" fill="none" stroke="#D97706" stroke-width="2" stroke-dasharray="3 4"/>
      </g>`;
    case 'bus_clerk':
    case 'bus_driver':
      return busUniformFront(uniform, pose, bodyType, floorSit);
  }
}

/**
 * 48 号：公交制服自带帽子（售票员的小帽、司机的大檐帽）。戴着制服帽时头上的皇冠 / 发饰不画——
 * 皇冠压在帽子上面，帽子和皇冠都不像话（默认的公主造型就戴着皇冠，结果在岗时永远看不到制服帽）。
 * 只是渲染期：下班换回自己的穿搭，皇冠原样回来，存档里的穿搭从头到尾不动。
 */
const uniformReplacesCrown = (uniform: NpcUniform | undefined): boolean => uniform === 'bus_clerk' || uniform === 'bus_driver';

function uniformHatFront(uniform: NpcUniform | undefined): string {
  if (uniform === 'bakery') {
    return `<g class="layer-uniform-hat">
      <path d="M114 82 C100 50, 128 24, 150 38 C158 18, 180 22, 186 40 C210 34, 218 62, 206 82 Z" fill="#FFFFFF" stroke="#E2E8F0" stroke-width="2.4"/>
      <rect x="116" y="76" width="88" height="16" rx="6" fill="#FFFFFF" stroke="#F59E0B" stroke-width="2"/>
    </g>`;
  }
  if (uniform === 'boutique') {
    return `<g class="layer-uniform-hat">
      <ellipse cx="160" cy="68" rx="44" ry="18" transform="rotate(-8 160 68)" fill="#F472B6" stroke="#BE185D" stroke-width="2.2"/>
      <circle cx="158" cy="50" r="5" fill="#BE185D"/>
    </g>`;
  }
  if (uniform === 'security_guard') {
    return `<g class="layer-uniform-hat" data-uniform-hat="security_guard">
      <path d="M114 78 C118 52, 202 52, 206 78 Z" fill="#1E3A8A" stroke="#0F172A" stroke-width="2.2"/>
      <rect x="112" y="75" width="96" height="12" rx="5" fill="#0F172A"/>
      <path d="M160 58 L164 66 L172 67 L166 72 L167 80 L160 76 L153 80 L154 72 L148 67 L156 66 Z" fill="#FDE047"/>
    </g>`;
  }
  if (uniform === 'food_staff') {
    return `<g class="layer-uniform-hat" data-uniform-hat="food_staff">
      <path d="M124 80 Q160 56 196 80 Z" fill="#FEF3C7" stroke="#D97706" stroke-width="2"/>
      <rect x="120" y="76" width="80" height="10" rx="4" fill="#F59E0B"/>
    </g>`;
  }
  if (uniform === 'bus_clerk') {
    // 48 号：小帽——天蓝帽身、粉色帽箍、一颗小徽章
    return `<g class="layer-uniform-hat" data-uniform-hat="bus_clerk">
      <path d="M120 84 C122 60, 198 60, 200 84 Z" fill="#7DD3FC" stroke="#0284C7" stroke-width="2.2"/>
      <rect x="118" y="80" width="84" height="10" rx="5" fill="#F472B6" stroke="#BE185D" stroke-width="1.5"/>
      <circle cx="160" cy="71" r="4.6" fill="#FEF08A" stroke="#D97706" stroke-width="1.2"/>
    </g>`;
  }
  if (uniform === 'bus_driver') {
    // 48 号：司机大檐帽——海军蓝帽身、金色帽箍、帽徽、黑色帽檐
    return `<g class="layer-uniform-hat" data-uniform-hat="bus_driver">
      <path d="M116 80 C120 52, 200 52, 204 80 Z" fill="#1E3A8A" stroke="#0F172A" stroke-width="2.2"/>
      <path d="M112 78 Q160 92 208 78 L206 86 Q160 100 114 86 Z" fill="#0F172A"/>
      <rect x="120" y="73" width="80" height="6" rx="3" fill="#FBBF24" stroke="#B45309" stroke-width="1"/>
      <circle cx="160" cy="63" r="6" fill="#FDE047" stroke="#B45309" stroke-width="1.3"/>
      <rect x="155" y="61" width="10" height="4" rx="1.4" fill="#1E3A8A"/>
    </g>`;
  }
  return '';
}

/** 48 号：方向盘的几何（画布坐标）。围着两只手的掌心画：圆心是两掌连线的中点，横向半径是它的一半 */
export interface SteeringWheelAnchor {
  readonly cx: number;
  readonly cy: number;
  readonly rx: number;
  readonly ry: number;
}

/**
 * 司机握方向盘时的轮圈位置：只从同一次肢体解析出的两只手掌心算出来，不另存一张手部坐标表。
 * 渲染手势层用它画方向盘，小镇司机运行时也可以用它对齐仪表台。
 */
export function steeringWheelOf(pose: LimbPose): SteeringWheelAnchor | null {
  const l = pose.hands.left.palm;
  const r = pose.hands.right.palm;
  const span = Math.hypot(r.x - l.x, r.y - l.y);
  if (span < 1) return null;
  return { cx: (l.x + r.x) / 2, cy: (l.y + r.y) / 2, rx: span / 2, ry: pose.view==='side'?18:Math.max(6, span * 0.3) };
}

/** 方向盘轮圈标记（已用 gesture-prop 壳，正面/侧面共用同一几何，保持单一来源） */
function steerWheelPropSVG(pose: LimbPose): string {
  const wheel = steeringWheelOf(pose);
  if (!wheel) return '';
  const cx = wheel.cx.toFixed(1);
  const cy = wheel.cy.toFixed(1);
  return `<g class="gesture-prop" data-gesture-prop="steering_wheel">
        <ellipse cx="${cx}" cy="${cy}" rx="${wheel.rx.toFixed(1)}" ry="${wheel.ry.toFixed(1)}" fill="none" stroke="#1F2937" stroke-width="7.5"/>
        <ellipse cx="${cx}" cy="${cy}" rx="${wheel.rx.toFixed(1)}" ry="${wheel.ry.toFixed(1)}" fill="none" stroke="#64748B" stroke-width="4"/>
        <path d="M${(wheel.cx - wheel.rx).toFixed(1)} ${cy}H${(wheel.cx + wheel.rx).toFixed(1)}M${cx} ${cy}V${(wheel.cy + wheel.ry).toFixed(1)}" stroke="#475569" stroke-width="3.2" stroke-linecap="round" fill="none"/>
        <ellipse cx="${cx}" cy="${cy}" rx="8" ry="4.4" fill="#F59E0B" stroke="#B45309" stroke-width="1.4"/>
      </g>`;
}

/**
 * 手势层：替换掉的手臂（画在脸和头发之上）、这双手的真实手掌与手指、以及手势自带的小物件。
 * 手臂路径与掌心都来自同一次肢体解析；物件的抓握点落在掌心上，手指压在物件之上。
 */
function gestureOverlaySVG(ctx: LimbContext, gesture: ActorGesture | undefined): string {
  if (!gesture || gesture === 'none') return '';
  const { pose, skin } = ctx;
  const { left, right } = pose.hands;
  const active = [left, right].find((h) => h.arm.intent.action === gesture);
  if (!active) return '';
  // point 在侧面/背面时 pose.gestureArms 为 false：普通层已画全 2 只手掌（不可再加 layer-hand 造成第三只手），
  // 标记组内补画同一关节坐标的指向手臂几何，使 <g data-gesture="point"> 有真实非零包围盒且全图手掌数恒为 2。
  const pointFallback = gesture === 'point' && !pose.gestureArms.a && !pose.gestureArms.b;
  const arms: string[] = [];
  const palms: string[] = [];
  const fingers: string[] = [];
  for (const side of ['left', 'right'] as const) {
    const anchor = pose.hands[side];
    if (pointFallback) {
      if (anchor !== active) continue;
      arms.push(armStroke(anchor.arm, skin.base, undefined, ctx));
      continue;
    }
    const isGesture = anchor.slot === 'canvasLeft' ? pose.gestureArms.a : pose.gestureArms.b;
    if (!isGesture) continue;
    // 手势手臂是静态的一整条（不进步态骨骼），袖片按这条手臂的肩 / 肘 / 腕画上去，穿新管线衣服做手势时不会露出裸臂
    arms.push(armStroke(anchor.arm, skin.base, undefined, ctx));
    const art = renderHandArt({ width:ctx.palmWidth, anchor, grip: ctx.gripOf(side), skin: handSkin(ctx), glove: ctx.glove, scale: pose.limbScale });
    palms.push(art.back);
    fingers.push(art.front);
  }
  const {palm}=active;
  const cx=(left.palm.x+right.palm.x)/2,cy=(left.palm.y+right.palm.y)/2;
  let props = '';
  switch (gesture) {
    case 'water': {
      // Pivot about the grip in palm coordinates. The outlet stays attached to the rotating spout.
      const dir=pose.view==='front'?-1:1;
      props=`<g class="gesture-prop" data-gesture-prop="watering_can" data-hand-side="${active.side}" transform="translate(${palm.x} ${palm.y}) scale(${dir} 1)">
        <g data-can-tilt="">
          <path d="M6 5Q-5 -2 0 -9Q8 -17 18 -7L25 5" stroke="#286972" stroke-width="7" stroke-linecap="round" fill="none"/>
          <path d="M6 5Q-5 -2 0 -9Q8 -17 18 -7L25 5" stroke="#8DDFD8" stroke-width="4" stroke-linecap="round" fill="none"/>
          <path d="M30 6Q49 0 57 -25L65 -22Q61 5 33 18Z" fill="#52B7BC" stroke="#286972" stroke-width="2.4"/>
          <path d="M5 -10Q19 -14 39 -10L42 13Q41 22 7 19Q1 17 5 -10Z" fill="#5FCBC4" stroke="#286972" stroke-width="2.5"/>
          <ellipse cx="22" cy="-10" rx="17" ry="4.3" fill="#267C88" stroke="#BDF6DF" stroke-width="2"/>
          <path d="M8 10L9 -4" stroke="#B8F4E1" stroke-width="3" stroke-linecap="round"/>
          <path d="M22 12Q10 3 18 0Q22 -1 23 3Q26 -2 30 0Q35 5 22 12Z" fill="#FFE29A" stroke="#AA7447" stroke-width="1.4"/>
          <path d="M56 -24L57 -32L71 -27L65 -21Z" fill="#FFD98C" stroke="#855B46" stroke-width="2.2"/>
          <ellipse data-spout="" cx="66" cy="-28" rx="7" ry="2.6" transform="rotate(18 66 -28)" fill="#FFF3B6" stroke="#855B46" stroke-width="1.8"/>
        </g></g>`;
      break;
    }
    case 'scoop':
    case 'taste': {
      const tasting = gesture === 'taste';
      const bowl = tasting
        ? { x: pose.view === 'side' ? 195 : 160, y: 177 }
        : { x: palm.x + (pose.view === 'side' ? 22 : 14), y: palm.y + 7 };
      const dx = bowl.x - palm.x, dy = bowl.y - palm.y;
      props = `<g class="gesture-prop" data-gesture-prop="spoon" data-hand-side="${active.side}" transform="translate(${palm.x} ${palm.y})">
        <path d="M${-dx * .37} ${-dy * .37}L${dx} ${dy}" stroke="#496987" stroke-width="5.5" stroke-linecap="round"/>
        <path d="M${-dx * .37} ${-dy * .37}L${dx} ${dy}" stroke="#E0F3FF" stroke-width="2.9" stroke-linecap="round"/>
        <g transform="translate(${dx} ${dy})"><ellipse rx="9.5" ry="4.2" fill="#A6CCEB" stroke="#496987" stroke-width="1.7"/>
          <path d="M-8 -1Q0 5 8 -1" fill="none" stroke="#FFF" stroke-width="1.8"/>
          ${tasting ? '<path d="M-7 -1Q0 -10 7 -1Q0 2 -7 -1" fill="#F6BB58"/>' : ''}
        </g></g>`;
      break;
    }
    case 'hug_teddy':
      props = ctx.hugSubject
        ? `<g data-hug-pet="true" transform="translate(${cx-49} ${cy-70})">${ctx.hugSubject}</g>`
        : `<g data-hug-teddy="true" transform="translate(${cx-42} ${cy-60}) scale(2.1)">${teddyArtwork()}</g>`;
      break;
    // 举着激光笔逗小伙伴：右手向前上方伸直，粉色激光笔的笔尖朝外（笔尖位置见 LASER_TIP_OFFSET）
    case 'laser_point':
      props = `<g class="layer-gesture" data-gesture="laser_point">
        <g transform="translate(${palm.x} ${palm.y}) rotate(${LASER_ANGLE}) translate(${LASER_REACH-25} 0)">
          <rect x="-2" y="-4.5" width="24" height="9" rx="4.5" fill="#F472B6" stroke="#BE185D" stroke-width="1.6"/>
          <rect x="15" y="-3" width="8" height="6" rx="2" fill="#FDE047" stroke="#D97706" stroke-width="1.2"/>
          <circle class="laser-tip" cx="25" cy="0" r="3.2" fill="#F43F5E"/>
        </g>
      </g>`;
      break;
    case 'pat':
      props = ctx.pose.view === 'back'
        ? ''
        : `<g class="layer-gesture" data-gesture="pat"><path d="M${(palm.x - 10).toFixed(1)} ${(palm.y - 18).toFixed(1)} Q${palm.x.toFixed(1)} ${(palm.y - 24).toFixed(1)} ${(palm.x + 9).toFixed(1)} ${(palm.y - 16).toFixed(1)}" fill="none" stroke="#F472B6" stroke-width="2.4" stroke-linecap="round"/></g>`;
      break;
    case 'brush':
      props = `<g class="layer-gesture" data-gesture="brush" transform="translate(${(palm.x-244).toFixed(1)} ${(palm.y-255).toFixed(1)})">
        <rect x="238" y="250" width="22" height="10" rx="4" fill="#F472B6" stroke="#BE185D" stroke-width="1.6"/>
        <line x1="242" y1="260" x2="242" y2="268" stroke="#FDE047" stroke-width="2"/>
        <line x1="249" y1="260" x2="249" y2="268" stroke="#FDE047" stroke-width="2"/>
        <line x1="256" y1="260" x2="256" y2="268" stroke="#FDE047" stroke-width="2"/>
      </g>`;
      break;
    case 'bath_scrub':
      props = `<g class="layer-gesture" data-gesture="bath_scrub">
        <circle cx="${right.palm.x}" cy="${right.palm.y}" r="11" fill="#FEF08A" stroke="#F59E0B" stroke-width="1.6"/>
        <circle cx="${left.palm.x}" cy="${left.palm.y}" r="11" fill="#E0F2FE" stroke="#38BDF8" stroke-width="1.6"/>
        <circle cx="${left.palm.x+12}" cy="${left.palm.y-16}" r="6" fill="#FFFFFF" opacity="0.9"/>
      </g>`;
      break;
    case 'scan':
      props = `<g class="layer-gesture" data-gesture="scan" transform="translate(${(palm.x - 230).toFixed(1)} ${(palm.y - 252).toFixed(1)})">
        <rect x="218" y="246" width="24" height="12" rx="4" fill="#334155" stroke="#94A3B8" stroke-width="1.6"/>
        <path d="M242 252 L262 246 L262 258 Z" fill="rgba(239,68,68,0.45)"/>
      </g>`;
      break;
    case 'offer_cash':
      props = `<g class="layer-gesture" data-gesture="offer_cash" transform="translate(${(palm.x - 229).toFixed(1)} ${(palm.y - 257).toFixed(1)})">
        <rect x="216" y="250" width="26" height="14" rx="3" fill="#86EFAC" stroke="#15803D" stroke-width="1.6"/>
        <circle cx="229" cy="257" r="4" fill="#FEF08A"/>
      </g>`;
      break;
    case 'hold_box':
      props=propSVG(ctx,'box',active.arm.facing);
      break;
    // 48 号：司机双手握方向盘——轮圈围着两只手的掌心画，手指压在轮圈之上
    case 'steer':
      props = steerWheelPropSVG(pose);
      break;
    // 48 号：右手捏着公交卡——卡片下沿就在掌心，手指压在卡片之上
    case 'tap_card':
      props = `<g class="layer-gesture" data-gesture="tap_card" data-gesture-prop="bus_card" transform="translate(${palm.x.toFixed(1)} ${palm.y.toFixed(1)}) rotate(-10) translate(0 7)">
        <rect x="-14" y="-25" width="28" height="19" rx="3.5" fill="#7DD3FC" stroke="#0284C7" stroke-width="1.6"/>
        <path d="M-14 -20.5a3.5 3.5 0 0 1 3.5 -3.5h21a3.5 3.5 0 0 1 3.5 3.5v2.5h-28Z" fill="#0284C7"/>
        <rect x="-9" y="-13" width="9" height="5" rx="1.5" fill="#FFFFFF" opacity="0.9"/>
        <circle cx="7" cy="-10.5" r="2.6" fill="#FEF08A" stroke="#D97706" stroke-width="0.8"/>
      </g>`;
      break;
    default:
      break;
  }
  // 整个手势（替换掉的手臂 + 手掌 + 物件 + 手指）包在一个标记组里：没有自带物件的手势也看得到，
  // 测试与调试可以直接确认「这个手势确实画了它自己的手臂」。物件自己的壳降级成普通分组，免得标记重复。
  const inner = props.replace(/^<g class="layer-gesture" data-gesture="[^"]*"/, '<g class="gesture-prop"');
  return `<g class="layer-gesture" data-gesture="${gesture}">${arms.join('')}${palms.join('')}${inner}${fingers.join('')}</g>`;
}

const oneHandProp = (prop?: CharacterProp) => prop === 'basket' || prop === 'microphone';

function pushedCart(facing: FacingDir, handCenterX: number) {
  const view = facing === 'up' ? 'back' : facing === 'down' ? 'front' : 'side';
  // 纵向的车轮在人物脚点的远侧或近侧，横向仍与人物站在同一深度。
  const groundY = facing === 'up' ? 369 : facing === 'down' ? 395 : 382;
  return { view, groundY, pivot: view === 'side' ? handCenterX : 160 } as const;
}

/** The rigid basket follows the actor's foot, independently of the animated handle. */
export function cartCargoOffsets(bodyType: BodyType, frame: ActorArtFrame) {
  const { hands } = resolveLimbPose({ facing: 'right', pose: 'stand', bodyType, prop: 'cart' });
  const handCenterX = (hands.left.palm.x + hands.right.palm.x) / 2;
  const offset = (facing: FacingDir) => {
    const { view, groundY, pivot } = pushedCart(facing, handCenterX);
    const { cargo } = shoppingCartGeometry(view, groundY);
    return {
      x: (pivot + cargo.x - frame.footX) * frame.scale * (facing === 'left' ? -1 : 1),
      y: (cargo.y - frame.footY) * frame.scale,
    };
  };
  return { down: offset('down'), up: offset('up'), right: offset('right'), left: offset('left') };
}

function propSVG(ctx:LimbContext,prop: CharacterProp | undefined, facing: FacingDir, items: string[] = []): string {
  // 背面看，解剖右手在画布右侧：篮子跟着右手走，不因转向换手
  if (!prop || prop === 'none') return '';
  const side=ctx.pose.view==='side';
  const right=ctx.pose.hands.right.palm,left=ctx.pose.hands.left.palm;
  const cx=(right.x+left.x)/2,cy=(right.y+left.y)/2;
  const handle=(x:number,y:number)=>`<path d="M${right.x-x} ${right.y-y}L${left.x-x} ${left.y-y}" stroke="#F472B6" stroke-width="8" stroke-linecap="round"/>`;
  const itemDots = (cx: number, cy: number, spread = 12) => {
    const palette = items.length ? items.slice(0, 5) : ['#FB7185', '#34D399', '#FBBF24'];
    return palette
      .map((col, i) => {
        const fill = col.startsWith('#') ? col : ['#FB7185', '#34D399', '#FBBF24', '#60A5FA', '#C084FC'][i % 5];
        return `<circle cx="${cx + (i - Math.floor(palette.length / 2)) * spread}" cy="${cy - (i % 2) * 7}" r="9" fill="${fill}" stroke="#FFFFFF" stroke-width="1.8"/>`;
      })
      .join('');
  };

  if (prop === 'microphone') {
    return `<g data-microphone="true" transform="translate(${right.x} ${right.y}) rotate(${facing === 'down' ? 28 : 18})">
      <path d="M-6 -21H6L4 14H-4Z" fill="#473273" stroke="#201942" stroke-width="2"/>
      <circle cy="-26" r="11" fill="#7550AF" stroke="#352261" stroke-width="2"/>
      <path d="M-8 -29H8M-9 -24H9M-4 -34V-18M3 -34V-18" stroke="#D8B4FE" stroke-width="1.6"/>
      <rect x="-7" y="-17" width="14" height="5" rx="2" fill="#FFB731"/>
    </g>`;
  }
  if (prop === 'cart') {
    const { view, groundY, pivot } = pushedCart(facing, cx);
    const key = side ? 'side' : facing;
    return `<g class="layer-prop prop-cart-${key}" transform="translate(${pivot} 0)">
      ${renderShoppingCartSVG({
        view,
        groundY,
        handle: [{ x: left.x - pivot, y: left.y }, { x: right.x - pivot, y: right.y }],
      })}
    </g>`;
  }

  if (prop === 'basket') {
    const x=right.x-30,y=right.y+8;
    return `<g class="layer-prop prop-basket" transform="translate(${x} ${y})">
      <path d="M12 10 C12 -14, 48 -14, 48 10" fill="none" stroke="#EC4899" stroke-width="4.5" stroke-linecap="round"/>
      ${itemDots(30, 14, 10)}
      <path d="M4 10 L56 10 L48 52 L12 52 Z" fill="#FBCFE8" stroke="#DB2777" stroke-width="3" stroke-linejoin="round"/>
      <path d="M8 24 L52 24 M10 38 L50 38 M24 10 L24 52 M36 10 L36 52" stroke="#F472B6" stroke-width="2"/>
    </g>`;
  }

  if (prop === 'trolley') {
    const tx=side?cx-10:cx-48;
    // Wheel centre at 368, independent of shoulder height and profile.
    const ty=378-10-86;
    const skus = ctx.cargoSkus ?? [];
    const loadMarkup = skus.length
      ? `<g transform="translate(48 64)">${renderSkuCargoCrate(skus, { scale: 1.06 })}</g>`
      : `<rect x="6" y="22" width="84" height="44" rx="6" fill="#D9A066" stroke="#92400E" stroke-width="3"/>
      <line x1="6" y1="36" x2="90" y2="36" stroke="#92400E" stroke-width="2"/>`;
    return `<g class="layer-prop prop-trolley" transform="translate(${tx} ${ty})">
      ${loadMarkup}
      <rect x="0" y="66" width="96" height="10" rx="4" fill="#2563EB" stroke="#1E3A8A" stroke-width="2.5"/>
      <path d="M4 66 V${cy-ty} H20" fill="none" stroke="#1E3A8A" stroke-width="5" stroke-linecap="round"/>
      ${handle(tx,ty)}
      <circle cx="20" cy="86" r="10" fill="#334155" stroke="#FFFFFF" stroke-width="2.4"/>
      <circle cx="78" cy="86" r="10" fill="#334155" stroke="#FFFFFF" stroke-width="2.4"/>
    </g>`;
  }

  if (prop === 'box') {
    const skus = ctx.cargoSkus ?? [];
    return `<g class="layer-prop prop-box" transform="translate(${cx-(side?16:38)} ${cy-36})">
      ${skus.length
        ? `<g transform="translate(38 42)">${renderSkuCargoCrate(skus, { scale: 1.02 })}</g>`
        : `<rect x="0" y="0" width="76" height="48" rx="6" fill="#D9A066" stroke="#92400E" stroke-width="2.6"/>
      <line x1="0" y1="16" x2="76" y2="16" stroke="#92400E" stroke-width="2"/>
      <rect x="26" y="5" width="24" height="9" rx="2" fill="#FEF3C7"/>`}
    </g>`;
  }

  // tray (bakery)
  const tx=cx-(side?22:46);
  const ty=cy-26;
  return `<g class="layer-prop prop-tray" transform="translate(${tx} ${ty})">
    ${itemDots(46, 6, 15)}
    <ellipse cx="46" cy="18" rx="44" ry="12" fill="#FDE68A" stroke="#D97706" stroke-width="3"/>
    <ellipse cx="46" cy="15" rx="34" ry="7" fill="#FFFBEB"/>
  </g>`;
}

/** 仅渲染期的儿童友好泳衣（洗澡覆盖，不修改存档装扮，无礼服/鞋子/翅膀/包包） */
/** 仅渲染期的儿童友好泳衣（洗澡覆盖，不修改存档装扮，无礼服/鞋子/翅膀/包包；手脚为裸足裸手，腿脚在水下不画鞋袜） */
function bathSwimwearBodySVG(bodyType: BodyType, ctx: LimbContext): string {
  const { skin } = ctx;
  const arms = bodyArms(ctx);
  if (bodyType === 'boy') {
    return `<g class="layer-dress layer-bath-swimwear" data-bath-swimwear="true">
      <rect x="134" y="308" width="13" height="36" rx="6" fill="${skin.leg}"/>
      <rect x="173" y="308" width="13" height="36" rx="6" fill="${skin.leg}"/>
      ${arms}
      <!-- 儿童友好短袖冲浪泳衣 + 泳裤 -->
      <path d="M128 198 L192 198 L204 230 L186 236 L186 286 L134 286 L134 236 L116 230 Z" fill="#38BDF8" stroke="#FFFFFF" stroke-width="2.2" stroke-linejoin="round"/>
      <path d="M134 236 H186 M134 256 H186" stroke="#FEF08A" stroke-width="5" opacity="0.9"/>
      <path d="M130 282 L190 282 L194 316 L166 316 L160 298 L154 316 L126 316 Z" fill="#0284C7" stroke="#FFFFFF" stroke-width="2"/>
    </g>`;
  }
  return `<g class="layer-dress layer-bath-swimwear" data-bath-swimwear="true">
    <rect x="135" y="308" width="12" height="36" rx="6" fill="${skin.leg}"/>
    <rect x="173" y="308" width="12" height="36" rx="6" fill="${skin.leg}"/>
    ${arms}
    <!-- 儿童友好荷叶边波点连体泳衣 -->
    <path d="M136 196 L146 196 L146 214 L136 214 Z M174 196 L184 196 L184 214 L174 214 Z" fill="#F472B6" stroke="#FFFFFF" stroke-width="1.6"/>
    <path d="M132 212 C146 218, 174 218, 188 212 L192 288 C196 306, 176 316, 160 314 C144 316, 124 306, 128 288 Z" fill="#F472B6" stroke="#FFFFFF" stroke-width="2.4"/>
    <path d="M124 276 Q142 290 160 278 Q178 290 196 276 L192 292 Q160 302 128 292 Z" fill="#FBCFE8" stroke="#FFFFFF" stroke-width="1.8"/>
    <circle cx="148" cy="236" r="4" fill="#FFFFFF" opacity="0.88"/>
    <circle cx="172" cy="238" r="4" fill="#FFFFFF" opacity="0.88"/>
    <circle cx="160" cy="256" r="4.5" fill="#FEF08A" opacity="0.95"/>
    <circle cx="144" cy="264" r="3.5" fill="#FFFFFF" opacity="0.85"/>
    <circle cx="176" cy="264" r="3.5" fill="#FFFFFF" opacity="0.85"/>
  </g>`;
}

/** 公交制服的背面装饰（代替公主裙背后的蝴蝶结）：一道过肩线和一条腰带 */
function backYokeOf(bus: BusUniformColors): string {
  const belt = bus.jacket
    ? '<rect x="132" y="232" width="56" height="8" rx="4" fill="#0F172A"/><rect x="154" y="233" width="12" height="6" rx="2" fill="#FDE047"/>'
    : '<rect x="132" y="232" width="56" height="8" rx="4" fill="#1E3A8A"/><rect x="154" y="233" width="12" height="6" rx="2" fill="#FEF08A"/>';
  return `<path d="M148 196 Q160 202 172 196" fill="none" stroke="#FFFFFF" stroke-width="2.2" stroke-linecap="round"/>${belt}`;
}

function renderBackCharacterInner(
  ctx: LimbContext,
  bodyType: BodyType,
  dress: ItemDef | undefined,
  hairStyle: string,
  hairColor: string,
  hairShade: string,
  uniform: NpcUniform | undefined,
  crown: ItemDef | undefined,
  uid: string,
  prop: CharacterProp | undefined,
  propItems: string[] | undefined,
  sideCarryMarkup = '',
  garments: RenderedGarmentLayers | null = null,
  uniformOverlayMarkup = '',
  omitLimbArt = false,
): string {
  const bus = busUniformColors(uniform);
  const safeDressColor = dress?.none || dress?.color === 'none' ? undefined : dress?.color;
  const safeDressAccent = dress?.none || dress?.accent === 'none' ? undefined : dress?.accent;
  // 公交制服在背面用自己的衣裤颜色；其它衣服绝不把 dress_none 的 'none' 当成填充色
  const busBack = bus
    ? { bodice: bus.shirt, accent: bus.shirt, shorts: bus.bottom, shirt: bus.shirt }
    : { bodice: safeDressColor ?? '#FF8AC2', accent: safeDressAccent ?? '#FFD1E8', shorts: SHIRT_SHORTS, shirt: safeDressColor ?? '#FF8AC2' };
  const { skin } = ctx;
  const bodice = busBack.bodice;
  const accent = busBack.accent;
  const isSit = ctx.charPose === 'sit';
  const armIsFront = (arm: ArmSegment): boolean => BACK_FRONT_OF_BODY_ACTIONS.has(arm.intent.action);
  const frontArms = omitLimbArt
    ? ''
    : (armIsFront(ctx.pose.arms.a) ? armStroke(ctx.pose.arms.a, skin.base, ctx.rig ? 'a' : undefined, ctx) : '') +
      (armIsFront(ctx.pose.arms.b) ? armStroke(ctx.pose.arms.b, skin.base, ctx.rig ? 'b' : undefined, ctx) : '');
  const sideArms = omitLimbArt
    ? ''
    : (!armIsFront(ctx.pose.arms.a) ? armStroke(ctx.pose.arms.a, skin.base, ctx.rig ? 'a' : undefined, ctx) : '') +
      (!armIsFront(ctx.pose.arms.b) ? armStroke(ctx.pose.arms.b, skin.base, ctx.rig ? 'b' : undefined, ctx) : '');
  const leftHand = handLayerFor(ctx, 'left');
  const rightHand = handLayerFor(ctx, 'right');
  const leftFront = armIsFront(ctx.pose.hands.left.arm);
  const rightFront = armIsFront(ctx.pose.hands.right.arm);
  const frontHands = omitLimbArt
    ? ''
    : (leftFront ? leftHand.palm + leftHand.fingers : '') +
      (rightFront ? rightHand.palm + rightHand.fingers : '');
  const sidePalms = omitLimbArt ? '' : (!leftFront ? leftHand.palm : '') + (!rightFront ? rightHand.palm : '');
  const sideFingers = omitLimbArt ? '' : (!leftFront ? leftHand.fingers : '') + (!rightFront ? rightHand.fingers : '');
  const feet = feetArt(ctx);
  const legs = legsArt(ctx);
  // 43 号 H12：衬衫从背后看也是上衣 + 短裤，不是裙子
  const shirtBack = !isShirt(dress)
    ? ''
    : `<g class="layer-back-body${isSit ? ' is-seated-back' : ''}"${isSit ? ' data-pose="sit"' : ''}${busUniformMarker(uniform)}>
          ${ctx.rig ? '' : `${feet.under}${legs}${feet.over}`}
          <!-- 短裤和上衣的背面：侧边手臂位于短裤外、袖口下，与垂手/提包无缝衔接 -->
          <path d="${isSit ? SHIRT_SHORTS_SEAT : SHIRT_SHORTS_STAND}" fill="${busBack.shorts}" stroke="#FFFFFF" stroke-width="2.2" stroke-linejoin="round"/>
          ${isSit ? '<path d="M160 298V318" stroke="#FFFFFF" stroke-width="2" stroke-linecap="round"/>' : ''}
          ${sideArms}
          <path d="${SHIRT_TOP}" fill="${busBack.shirt}" stroke="#FFFFFF" stroke-width="2.2" stroke-linejoin="round"/>
          <path d="M140 213H180" stroke="#FFFFFF" stroke-width="2" stroke-linecap="round" opacity=".7"/>
          <path d="M148 195.5Q160 201 172 195.5" fill="none" stroke="#FFFFFF" stroke-width="2.4" stroke-linecap="round"/>
          ${marketUniformBackOverlay(uniform)}
        </g>`;
  // 旧衣服的背面（男孩身形 / 衬衫 / 公主裙）；55 号新款另有一套分层衣身
  const legacyBack = bodyType === 'boy'
      ? `<g class="layer-back-body${isSit ? ' is-seated-back' : ''}"${isSit ? ' data-pose="sit"' : ''}${busUniformMarker(uniform)}>
          ${ctx.rig ? '' : `${feet.under}${legs}${feet.over}`}
          <path d="${isSit ? 'M122 276 L198 276 L204 320 L166 320 L160 300 L154 320 L116 320 Z' : 'M126 278 L194 278 L198 338 L166 338 L160 308 L154 338 L122 338 Z'}" fill="${bus ? bus.bottom : isMarketUniform(uniform) ? '#047857' : '#3B82F6'}" stroke="#FFFFFF" stroke-width="2"/>
          ${sideArms}
          <path d="M128 198 L192 198 L206 232 L188 238 L188 282 L132 282 L132 238 L114 232 Z" fill="${bus ? bus.shirt : isMarketUniform(uniform) ? '#ECFDF5' : uniform === 'bakery' ? '#FFFDF5' : bodice}" stroke="#FFFFFF" stroke-width="2.2"/>
          ${isMarketUniform(uniform) ? marketUniformBackOverlay(uniform) : uniform && !bus ? '<path d="M134 252 Q160 264 186 252" fill="none" stroke="#FFFFFF" stroke-width="4" stroke-linecap="round"/>' : ''}
        </g>`
      : shirtBack ||
        `<g class="layer-back-body${isSit ? ' is-seated-back' : ''}"${isSit ? ' data-pose="sit"' : ''}${busUniformMarker(uniform)}>
          ${ctx.rig ? '' : `${feet.under}${legs}${feet.over}`}
          <g class="rig-skirt" data-pivot="160,236"><path d="${isSit ? 'M134 236 L186 236 C214 258, 224 290, 218 318 C192 328, 128 328, 102 318 C96 290, 106 258, 134 236 Z' : 'M134 236 L186 236 C216 266, 236 312, 232 346 C208 358, 182 356, 160 352 C138 356, 112 358, 88 346 C84 312, 104 266, 134 236 Z'}" fill="${bus ? bus.bottom : dress?.gradient === 'aurora' ? `url(#auroraDress_${uid})` : `url(#dressGrad_${uid})`}" stroke="#FFFFFF" stroke-width="2.5"/></g>
          ${sideArms}
          ${omitLimbArt ? '' : `<ellipse cx="122" cy="208" rx="17" ry="15" fill="${bus ? bus.shirt : accent}" stroke="#FFFFFF" stroke-width="2"/>
          <ellipse cx="198" cy="208" rx="17" ry="15" fill="${bus ? bus.shirt : accent}" stroke="#FFFFFF" stroke-width="2"/>`}
          <path d="M134 196 L186 196 L190 238 L130 238 Z" fill="${bus ? bus.shirt : bodice}" stroke="#FFFFFF" stroke-width="2.2"/>
          ${bus ? backYokeOf(bus) : isMarketUniform(uniform) ? marketUniformBackOverlay(uniform) : `<!-- 背后蝴蝶结 -->
          <path d="M160 237 L138 225 C132 232, 132 246, 140 250 Z M160 237 L182 225 C188 232, 188 246, 180 250 Z" fill="#FFFFFF" stroke="#EC4899" stroke-width="1.6"/>
          <circle cx="160" cy="237" r="5" fill="#FBBF24"/>`}
        </g>`;
  // 里面穿的是旧衣服时：旧衣身照旧，外套衣身叠在它外面（外套袖片在手臂节点里）
  const backBody = !garments
    ? legacyBack
    : garments.legacyInner
      ? `<g class="layer-back-body layer-legacy-inner"${isSit ? ' is-seated-back' : ''}>${legacyBack}${garments.outerwear}</g>`
      : `<g class="layer-back-body layer-modern-clothing${isSit ? ' is-seated-back' : ''}"${isSit ? ' data-pose="sit"' : ''}>
          ${ctx.rig ? '' : `${feet.under}${legs}`}
          ${garments.skirt}
          ${ctx.rig ? '' : feet.over}
          ${hipArt(ctx, 'back')}
          ${sideArms}
          ${garments.torso}
          ${garments.outerwear}
          ${uniformOverlayMarkup}
        </g>`;
  // 伸到身前的手（推车、托盘、坐在腿上……）：手臂和手掌一起放进「身体之后」这一层，排在所有衣身之前，
  // 由躯干和裙摆把它整个挡住；从背面看不到这些手掌和前臂。垂在身侧的手（sideArms / sidePalms）不在这里。
  const behindBody = frontArms || frontHands
    ? `<g class="layer-behind-body" data-occlusion="front-of-body" data-actions="${[...new Set([ctx.pose.arms.a, ctx.pose.arms.b].filter(armIsFront).map((arm) => arm.intent.action))].join(' ')}">${frontHands}${frontArms}</g>`
    : '';
  const backHairMarkup = backHair(hairStyle, hairColor, hairShade);
  const leftMirror = !isSit && !leftFront ? backPalmMirrorOf(ctx, 'left', 'a', leftHand.palm, backHairMarkup) : '';
  const rightMirror = !isSit && !rightFront ? backPalmMirrorOf(ctx, 'right', 'b', rightHand.palm, backHairMarkup) : '';
  const backPalmMirrors = omitLimbArt ? '' : leftMirror || rightMirror ? `<g class="layer-back-palms">${leftMirror}${rightMirror}</g>` : '';
  return `
    ${prop && prop!=='basket'? propSVG(ctx,prop,'up',propItems):''}
    ${behindBody}
    ${sidePalms}
    ${backBody}
    ${sideCarryMarkup}
    ${prop==='basket'?propSVG(ctx,prop,'up',propItems):''}
    ${sideFingers}
    <rect x="151" y="180" width="18" height="22" rx="8" fill="${skin.base}"/>
    ${residentNeck(ctx.styling,'back')}
    <circle cx="105" cy="148" r="9" fill="${skin.base}"/>
    <circle cx="215" cy="148" r="9" fill="${skin.base}"/>
    ${backHairMarkup}
    ${backPalmMirrors}
    <ellipse cx="160" cy="134" rx="58" ry="58" fill="${hairColor}" stroke="${hairShade}" stroke-width="2.6"/>
    <path d="M130 98 Q160 88 190 98" fill="none" stroke="rgba(255,255,255,0.45)" stroke-width="4.5" stroke-linecap="round"/>
    ${residentHead(ctx.styling, 'back', uniformReplacesCrown(uniform) || !!crown && !crown.none)}
    ${garments?.headBack ? `<g class="layer-garment-head">${garments.headBack}</g>` : ''}
    ${uniformHatFront(uniform)}
    ${uniformReplacesCrown(uniform) ? '' : crownSVG(crown, uid, hairStyle, 'back')}

  `;
}

function renderSideCharacterInner(
  ctx: LimbContext,
  bodyType: BodyType,
  dress: ItemDef | undefined,
  hairStyle: string,
  hairColor: string,
  hairShade: string,
  lipsColor: string,
  blushColor: string | undefined,
  uniform: NpcUniform | undefined,
  crown: ItemDef | undefined,
  uid: string,
  prop: CharacterProp | undefined,
  propItems: string[] | undefined,
  garments: RenderedGarmentLayers | null = null,
  sideStrap = '',
  uniformOverlayMarkup = '',
  omitArmArt = false,
): string {
  const { skin, pose } = ctx;
  // 近侧 / 远侧由肢体解析按当前朝向给出（朝右时近侧是解剖右手，朝左时近侧是解剖左手）
  const farHand = pose.hands.left.layer === 'back' ? pose.hands.left : pose.hands.right;
  const nearHand = farHand === pose.hands.left ? pose.hands.right : pose.hands.left;
  const farFoot = pose.feet.left.slot === 'far' ? pose.feet.left : pose.feet.right;
  const nearFoot = farFoot === pose.feet.left ? pose.feet.right : pose.feet.left;
  const bodice = dress?.none || dress?.color === 'none' ? '#FF8AC2' : dress?.color ?? '#FF8AC2';
  const accent = dress?.none || dress?.accent === 'none' ? '#FFD1E8' : dress?.accent ?? '#FFD1E8';
  const isSit = ctx.charPose === 'sit';
  const bus = busUniformColors(uniform);
  const sideArms = omitArmArt ? '' : armStroke(nearHand.arm, skin.base, ctx.rig ? 'a' : undefined, ctx);
  const sideBackArm = omitArmArt ? '' : armStroke(farHand.arm, skin.leg, ctx.rig ? 'b' : undefined, ctx);
  const farFeet = footArtAt(ctx, farFoot);
  const nearFeet = footArtAt(ctx, nearFoot);
  const shirtLegs = ctx.shirt && !ctx.floorSit ? shirtLegsFor('side', ctx.charPose) : null;
  const farLeg = shirtLegs?.[0] ?? farFoot.leg;
  const nearLeg = shirtLegs?.[1] ?? nearFoot.leg;
  const wear = ctx.garments?.legwear;
  const pantsOnRect = (rect: LegRect): string => {
    const tube = wear?.thigh ?? wear?.shin;
    return wear && tube ? tubeArt(rect, tube, wear.garmentId) : '';
  };
  // 侧面站立：远侧腿在鞋面之下、近侧腿同理；袜筒 / 靴筒画在腿之上；站立时腿脚由 rig-legs 单独输出
  const standLegs = ctx.rig
    ? ''
    : farLeg && nearLeg
      ? `${legRectArt(farLeg, skin.leg)}${pantsOnRect(farLeg)}${farFeet.under}${farFeet.over}${legRectArt(nearLeg, skin.base)}${pantsOnRect(nearLeg)}${nearFeet.under}${nearFeet.over}`
      : `${farFeet.under}${farFeet.over}${nearFeet.under}${nearFeet.over}`;
  // 侧面坐姿：屈膝大腿前伸 + 垂直小腿（袜筒沿用小腿矩形）；裤筒沿着同一条折线加粗描边
  const legW = bodyType === 'boy' ? 14 : 13;
  const sitLegs = ctx.floorSit
    ? farFeet.under + farFeet.over + nearFeet.under + nearFeet.over + seizaLegs(ctx)
    : `<path d="M146 296 L202 296 L204 358" fill="none" stroke="${skin.leg}" stroke-width="${legW}" stroke-linecap="round" stroke-linejoin="round"/>
          ${sitPantsArt(ctx, 146, 296, 202, 296, 204, 358, legW)}
          ${farFeet.under}${farFeet.over}
          <path d="M154 298 L212 298 L214 360" fill="none" stroke="${skin.base}" stroke-width="${legW}" stroke-linecap="round" stroke-linejoin="round"/>
          ${sitPantsArt(ctx, 154, 298, 212, 298, 214, 360, legW)}
          ${nearFeet.under}${nearFeet.over}`;

  // 43 号 H12：衬衫侧面——短裤（大腿从裤腿里伸出来）+ 上衣；近处那只手臂的袖口盖在手臂上
  // 48 号：公交制服不走红裤衩的衬衫侧面，统一走下面的制服配色（女孩身形是制服裙）
  // near = 近侧手臂那一段：纯旧造型排在最后；外套叠在外面时排到外套衣身之后（衬衫的袖口片只在没有外套时画）
  const isShirtLook = bodyType === 'girl' && isShirt(dress) && !bus;
  const shirtSideArt = (near: string, strap = ''): string =>
    isShirtLook
      ? `<g class="layer-side-body${isSit ? ' is-seated-side' : ''}"${isSit ? ' data-pose="sit"' : ''}>
          ${sideBackArm}
          ${isSit ? sitLegs : standLegs}
          <path d="${isSit ? 'M126 268H188L196 312Q160 324 122 312Z' : 'M130 269.4H190L194 288.6L195 314Q160 322 125 314L126 288.6Z'}" fill="${SHIRT_SHORTS}" stroke="#FFFFFF" stroke-width="2.2" stroke-linejoin="round"/>
          <path d="${isSit ? 'M123.4 305Q160 317 194.6 305' : 'M125.6 307Q160 315 194.6 307'}" fill="none" stroke="#93C5FD" stroke-width="2.2" stroke-linecap="round"/>
          <path d="${isSit ? 'M130 194.2H182L186 203.2L184 236V271Q156 280.6 130 271V236L128 240L118 229.4L126 203.2Z' : 'M132 194.2H184L188 203.2L186 236V271Q158 280.6 132 271V236L130 240L120 229.4L128 203.2Z'}" fill="${bodice}" stroke="#FFFFFF" stroke-width="2.2" stroke-linejoin="round"/>
          ${shirtCollar(isSit ? 156 : 158, 195, 2.2, 3.2)}
          ${marketUniformSideOverlay(uniform, isSit)}
          ${strap}
          ${near}
        </g>`
      : '';

  // 侧面衣裤颜色：公交制服用自己的衣裤颜色，其它衣服（含别的制服）保持原样
  const sideSkirt = bus ? bus.bottom : dress?.gradient === 'aurora' ? `url(#auroraDress_${uid})` : `url(#dressGrad_${uid})`;
  const sideBodice = bus ? bus.shirt : bodice;
  const sideSleeve = bus ? bus.shirt : accent;
  const sideShorts = bus ? bus.bottom : '#3B82F6';
  const mark = busUniformMarker(uniform);
  // 旧衣服的侧面身体（男孩身形 / 公主裙），近侧手臂那一段由 near 给出；双肩包侧肩带插在衣身与近侧手臂/袖子之间
  const legacySideArt = (near: string, strap = ''): string =>
    isSit
    ? bodyType === 'boy'
      ? `<g class="layer-side-body is-seated-side" data-pose="sit"${mark}>
          ${sideBackArm}
          ${sitLegs}
          <!-- 坐姿前伸短裤 -->
          <path d="M128 272 L186 272 C202 284, 206 300, 198 312 L134 312 C126 306, 124 288, 128 272 Z" fill="${isMarketUniform(uniform) ? '#047857' : sideShorts}" stroke="#FFFFFF" stroke-width="2"/>
          <!-- 上衣 -->
          <path d="M132 198 L184 198 L188 278 L128 278 Z" fill="${isMarketUniform(uniform) ? '#ECFDF5' : uniform === 'bakery' ? '#FFFBEB' : sideBodice}" stroke="#FFFFFF" stroke-width="2.2"/>
          ${marketUniformSideOverlay(uniform, true)}
          ${strap}
          ${near}
        </g>`
      : `<g class="layer-side-body is-seated-side" data-pose="sit"${mark}>
          ${sideBackArm}
          ${sitLegs}
          <!-- 搭在膝上的侧面公主裙摆 -->
          <path d="M130 236 L180 236 C202 260, 222 286, 214 312 C188 320, 140 318, 114 306 C108 282, 114 258, 130 236 Z" fill="${sideSkirt}" stroke="#FFFFFF" stroke-width="2.4"/>
          <path d="M132 196 L180 196 L184 238 L128 238 Z" fill="${sideBodice}" stroke="#FFFFFF" stroke-width="2.2"/>
          ${marketUniformSideOverlay(uniform, true)}
          ${strap}
          <ellipse cx="156" cy="212" rx="16" ry="14" fill="${sideSleeve}" stroke="#FFFFFF" stroke-width="2"/>
          ${near}
        </g>`
    : bodyType === 'boy'
      ? `<g class="layer-side-body"${mark}>
          ${sideBackArm}
          ${standLegs}
          <!-- 短裤 -->
          <path d="M132 276 L186 276 L192 336 L160 336 L154 316 L148 336 L126 336 Z" fill="${isMarketUniform(uniform) ? '#047857' : sideShorts}" stroke="#FFFFFF" stroke-width="2"/>
          <!-- 上衣 -->
          <path d="M134 198 L184 198 L190 282 L130 282 Z" fill="${isMarketUniform(uniform) ? '#ECFDF5' : uniform === 'bakery' ? '#FFFBEB' : sideBodice}" stroke="#FFFFFF" stroke-width="2.2"/>
          ${marketUniformSideOverlay(uniform, false)}
          ${uniform === 'bakery' ? '<path d="M150 206 L186 206 L192 308 L144 308 Z" fill="#FFFDF5" stroke="#F59E0B" stroke-width="2"/>' : ''}
          ${strap}
          ${near}
        </g>`
      : `<g class="layer-side-body"${mark}>
          ${sideBackArm}
          ${standLegs}
          <!-- 侧面公主裙摆（随步态自然轻摆） -->
          <g class="rig-skirt" data-pivot="160,236"><path d="M134 236 L182 236 C206 270, 220 314, 214 346 C188 358, 130 358, 102 346 C96 314, 110 270, 134 236 Z" fill="${sideSkirt}" stroke="#FFFFFF" stroke-width="2.4"/></g>
          <path d="M134 196 L182 196 L186 238 L130 238 Z" fill="${sideBodice}" stroke="#FFFFFF" stroke-width="2.2"/>
          ${uniform === 'hair_salon' ? '<path d="M150 220 L186 220 L194 310 L146 310 Z" fill="#DDD6FE" stroke="#7C3AED" stroke-width="2"/>' : ''}
          ${uniform === 'mayor' ? '<path d="M136 198 L184 198 L188 274 L132 274 Z" fill="#F472B6" stroke="#BE185D" stroke-width="2"/>' : ''}
          ${marketUniformSideOverlay(uniform, false)}
          ${strap}
          ${near}
        </g>`;
  // 纯旧造型里跟手臂走的袖片（衬衫袖口、站着的男孩袖口、公主裙泡芙袖）：排在近侧手臂之后；叠了外套时由外套袖片代替
  const legacyNear = sideArms
    + (omitArmArt ? '' : isShirtLook
      ? (prop && prop !== 'none' ? '' : `<g class="rig-sleeve" data-limb="a" data-pivot="158,208"><path d="M150 197L173 197L176 221L152 224L149 210Z" fill="${bodice}" stroke="#FFFFFF" stroke-width="2.2" stroke-linejoin="round"/></g>`)
      : isSit
        ? ''
        : bodyType === 'boy'
          ? `<g class="rig-sleeve" data-limb="a" data-pivot="158,208"><path d="M148 199 L170 199 L173 221 L147 221 Z" fill="${isMarketUniform(uniform) ? '#ECFDF5' : uniform === 'bakery' ? '#FFFBEB' : sideBodice}" stroke="#FFFFFF" stroke-width="2" stroke-linejoin="round"/></g>`
          : `<g class="rig-sleeve" data-limb="a" data-pivot="158,208"><ellipse cx="158" cy="209" rx="15.5" ry="13.5" fill="${sideSleeve}" stroke="#FFFFFF" stroke-width="2"/></g>`);
  // 里面穿的是旧衣服时：旧衣身照旧，外套衣身叠在它外面，双肩包侧肩带在衣身/外套与近侧手臂之间
  const sideBody = !garments
    ? (isShirtLook ? shirtSideArt(legacyNear, sideStrap) : legacySideArt(legacyNear, sideStrap))
    : garments.legacyInner
      ? `<g class="layer-side-body layer-legacy-inner${isSit ? ' is-seated-side' : ''}"${isSit ? ' data-pose="sit"' : ''}>${(isShirtLook ? shirtSideArt('') : legacySideArt(''))}${garments.outerwear}${sideStrap}${sideArms}</g>`
      : `<g class="layer-side-body layer-modern-clothing${isSit ? ' is-seated-side' : ''}"${isSit ? ' data-pose="sit"' : ''}>
          ${sideBackArm}
          ${isSit ? sitLegs : standLegs}
          ${garments.skirt}
          ${hipArt(ctx, 'side')}
          ${garments.torso}
          ${garments.outerwear}
          ${uniformOverlayMarkup}
          ${sideStrap}
          ${sideArms}
        </g>`;

  // 55 号新增的 24 款发型：侧面按款式表出图；旧发型沿用原来的两种侧面后发和一付固定发顶
  const sideDesign = hairDesignOf(hairStyle);
  const sideBackHair = sideDesign
    ? hairSideBackArt(sideDesign, hairColor, hairShade)
    : hairStyle === 'boy_short' || hairStyle === 'boy_curly' || hairStyle === 'boy_cap'
      ? `<ellipse cx="144" cy="130" rx="54" ry="52" fill="${hairColor}" stroke="${hairShade}" stroke-width="2.5"/>`
      : `<path d="M148 78 C92 84, 78 168, 92 254 C112 268, 148 258, 158 228 L162 126 Z" fill="${hairColor}" stroke="${hairShade}" stroke-width="2.5"/>`;
  const sideHairTop = sideDesign
    ? hairSideTopArt(sideDesign, hairColor, hairShade)
    : `<path d="M108 136 C106 78, 156 66, 184 74 C208 80, 216 108, 212 128 C196 112, 174 106, 154 124 C138 116, 122 126, 108 136 Z" fill="${hairColor}" stroke="${hairShade}" stroke-width="2.4"/>`;

  return `
    <g class="rig-hair">${sideBackHair}</g>
    ${sideBody}
    <rect x="150" y="182" width="18" height="20" rx="8" fill="${skin.base}"/>
    ${residentNeck(ctx.styling,'side')}
    <g class="rig-head">
    <!-- 3/4 侧脸轮廓 -->
    <path d="M114 134 C114 96, 206 96, 210 134 C212 152, 214 156, 208 164 C204 182, 184 192, 160 192 C132 192, 114 172, 114 134 Z" fill="url(#skinGrad_${uid})" stroke="${skin.stroke}" stroke-width="1.6"/>
    <!-- 侧脸大眼睛（靠右） -->
    <ellipse cx="186" cy="148" rx="10.5" ry="13" fill="#FFFFFF"/>
    <ellipse cx="188" cy="149" rx="8" ry="10.5" fill="url(#eyeIris_${uid})"/>
    <circle cx="189" cy="150" r="4.5" fill="#2E1065"/>
    <circle cx="185" cy="144" r="3.2" fill="#FFFFFF"/>
    <path d="M174 142 Q186 132 198 143" fill="none" stroke="#4A1D42" stroke-width="3.2" stroke-linecap="round"/>
    <!-- 腮红与微笑 -->
    ${blushColor ? `<ellipse cx="178" cy="164" rx="12" ry="7.5" fill="url(#blushGrad_${uid})"/>` : ''}
    <g class="rig-mouth" transform-origin="195 172"><path d="M188 172 Q196 178 202 172" fill="none" stroke="${lipsColor}" stroke-width="2.8" stroke-linecap="round"/></g>
    <!-- 侧刘海与发顶 -->
    ${sideHairTop}
    <circle cx="134" cy="152" r="8.5" fill="${skin.base}"/>
    ${residentHead(ctx.styling, 'side', uniformReplacesCrown(uniform) || !!crown && !crown.none)}
    ${garments?.headFront ?? ''}
    ${uniformHatFront(uniform)}
    ${uniformReplacesCrown(uniform) ? '' : crownSVG(crown, uid, hairStyle, 'side')}
    </g>${prop && !oneHandProp(prop)?propSVG(ctx,prop,'right',propItems):''}
  `;
}

/** 款式表覆盖的槽位：这些槽里的物品 ID 即使不在目录里，只要款式表里有就能渲染（开发期 / 单测） */
const DESIGN_ITEM_SLOTS = ['dress', 'top', 'bottom', 'outerwear', 'shoes', 'socks', 'hairStyle', 'hairColor', 'crown', 'wand'] as const;

/**
 * 55 号：目录里还没有的物品（开发期和单测直接拿款式表的 ID 渲染时），按款式表合成一条物品定义。
 * 生产目录 items.json 本来就是按同一批款式表生成的，所以这里只是给「目录之外」兜底，不改任何渲染规则。
 */
/**
 * getGarmentSpec 对任何未知 ID 都会按 ID 前缀猜一条兜底描述符，所以衣装 / 鞋袜只认「去掉配色后缀后正好是基础款」的 ID；
 * 其余槽（发型、发色、头饰、手持）只认款式表里的原 ID（配色变体由目录给出，不在这里合成）。
 */
const GARMENT_SPEC_SLOTS: readonly string[] = ['dress', 'top', 'bottom', 'outerwear', 'shoes', 'socks'];

function designItemOf(id: string): ItemDef | undefined {
  const spec = getGarmentSpec(id);
  if (spec && GARMENT_SPEC_SLOTS.includes(spec.slot) && BASE_GARMENT_SPECS[splitPaletteSuffix(id).baseId]) {
    return {
      id: spec.id,
      slot: spec.slot,
      en: spec.id,
      zh: spec.id,
      price: 0,
      color: spec.primary,
      accent: spec.accent,
      shade: spec.shade,
      footwearCut: spec.footwearCut,
      sockHeight: spec.sockHeight,
      garmentKind: spec.garmentKind,
      geometryId: spec.geometryId,
      coverage: spec.coverage,
      tuckInBoot: spec.tuckInBoot,
      words: [],
      tags: [],
      assetId: spec.id,
    };
  }
  const hair = hairDesignOf(id.replace(/^hair_/, ''));
  if (hair && hair.geometryId === id) {
    return { id, slot: 'hairStyle', en: hair.en, zh: hair.zh, price: 0, hairStyle: hair.style as ItemDef['hairStyle'], color: '#FCD34D', accent: '#FFD166', shade: '#D97706', words: [], tags: [], assetId: id };
  }
  const tint = gradientHairColorOf(id);
  if (tint) {
    return { id, slot: 'hairColor', en: tint.en, zh: tint.zh, price: tint.price, color: tint.color, accent: tint.accent, shade: tint.shade, gradient: tint.gradient, words: [], tags: [], assetId: id };
  }
  const head = headwearDesignOf(splitPaletteSuffix(id).baseId);
  if (head) {
    const p = CLOTHING_PALETTES[splitPaletteSuffix(id).paletteId ?? 'P01'];
    return { id, slot: 'crown', en: head.en, zh: head.zh, price: head.price, color: p.primary, accent: p.accent, shade: p.shade, geometryId: head.geometryId, words: [], tags: [], assetId: id };
  }
  const hand = handheldDesignOf(id);
  if (hand) {
    return { id, slot: 'wand', en: hand.en, zh: hand.zh, price: hand.price, color: hand.color, accent: hand.accent, geometryId: hand.geometryId, words: [], tags: [], assetId: id };
  }
  return undefined;
}

/** renderCharacterSVG 与 renderCharacterRigPartSources 共用的外观/肢体/包具上下文解析（单一真源，逻辑与顺序完全不变） */
function prepareCharacterRenderEnv(look: Partial<Look> | null | undefined, content: Content, opts: CharacterRenderOptions) {
  const uid = `ch_${svgUid()}`;
  const { outfit } = normalizeOutfit(look?.outfit, content);
  const rawOutfit = look?.outfit;
  // 目录里还没有、但款式表里有的物品（开发期和单测直接拿款式 ID 渲染）：保留原 ID，下面按款式表合成一条物品定义。
  // content.item() 对未知 ID 会返回一条「虚拟空槽」物品，所以要用「真实目录物品」来判断。
  const realItem = (id: string): ItemDef | undefined => {
    const found = content.item(id);
    return found && !found.none ? found : undefined;
  };
  const designOverrides: Partial<Record<string, string>> = {};
  for (const slot of DESIGN_ITEM_SLOTS) {
    const id = rawOutfit?.[slot];
    if (id && !realItem(id) && designItemOf(id)) designOverrides[slot] = id;
  }
  const profileScale = opts.bodyProfile ? HUMAN_BODY_PROFILES[opts.bodyProfile] : undefined;
  const bodyType: BodyType = look?.appearance?.bodyType ?? profileScale?.defaultBodyType ?? 'girl';
  const uniformPlan: UniformRenderPlan | null = opts.bathMode ? null : resolveUniformPlan(opts.uniform, bodyType);
  // 55 号 + 统一制服：完整制服与叠穿制服均保留现代衣饰骨骼绑定管线，不再因 opts.uniform 退回旧静态图
  const effectiveOutfit: Outfit = opts.bathMode || uniformPlan?.fullOutfit
    ? { ...outfit, ...designOverrides }
    : resolveVisibleOutfit({ ...outfit, ...designOverrides });
  const skin = skinPaletteOf(look?.appearance?.skin);
  const iris = IRIS[look?.appearance?.eyes ?? 'violet'] ?? IRIS.violet;
  // 目录里有的物品以目录为准（颜色、价格、名称都读目录项）；目录里没有、但款式表里有的才按款式表合成
  const item = (id: string): ItemDef | undefined => realItem(id) ?? designItemOf(id) ?? content.item(id);
  const hairStyle = item(effectiveOutfit.hairStyle)?.hairStyle ?? 'long';
  const hairColor = item(effectiveOutfit.hairColor);
  const dress = item(effectiveOutfit.dress);
  const expression = opts.expression ?? 'smile';
  const pose = opts.pose ?? 'stand';
  const floorSit = pose === 'sit' && Boolean(opts.floorSit);
  const species = opts.species ?? 'human';
  const facing: FacingDir = opts.facing ?? 'down';
  const lipsColor = item(outfit.lips)?.color ?? '#F79BB5';
  const blushItem = item(outfit.blush);
  const eyeItem = item(outfit.eyeshadow);
  const blushColor = blushItem && !blushItem.none ? blushItem.color : undefined;
  // 55 号的 4 款双色渐变发色：从 color 渐变到 accent。头发的 fill 直接用渐变的 url，所有发型都适用
  const hairGradientId = hairColor?.gradient && hairColor.accent ? `hairGrad_${uid}` : null;
  const styling = look?.appearance?.styling;
  const streak = residentHair(styling?.hair, uid);
  const hColor = streak?.paint ?? (hairGradientId ? `url(#${hairGradientId})` : hairColor?.color ?? '#FCD34D');
  const hShade = streak?.shade ?? hairColor?.shade ?? '#D97706';
  const suppressLegacyEquip = opts.equippedBags !== undefined;
  const legacyWand = suppressLegacyEquip ? undefined : item(effectiveOutfit.wand);
  const legacyBag = suppressLegacyEquip ? undefined : item(outfit.bag);
  const gloveItem = opts.bathMode ? undefined : item(outfit.gloves);
  const prop = opts.prop && opts.prop !== 'none' ? opts.prop : undefined;

  // 55 号 + 统一制服：16 槽新服饰与整套职业制服全部走同一骨架绑定管线（洗澡时临时回到基础身体）
  const modernClothing = !opts.bathMode && (Boolean(uniformPlan?.fullOutfit) || usesModernClothingPipeline(effectiveOutfit,dress));
  const garmentView = facing === 'up' ? 'back' : facing === 'down' ? 'front' : facing;
  const garments = modernClothing
    ? renderGarmentLayers({ appearance: look?.appearance, outfit: effectiveOutfit } as Partial<Look>, garmentView, uid, {
        seated: pose === 'sit' || floorSit,
        items: { dress, top: item(effectiveOutfit.top), bottom: item(effectiveOutfit.bottom), outerwear: item(effectiveOutfit.outerwear) },
        ...(uniformPlan?.fullOutfit && uniformPlan.specs ? { overrideSpecs: uniformPlan.specs } : {}),
      })
    : null;
  const uniformOverlayMarkup = uniformPlan?.overlay ? uniformPlan.overlay(garmentView, pose === 'sit' || floorSit) : '';

  // 47 号 §4：一次解析肢体姿态；手掌、手套、鞋袜、物品图层都消费这一份结果
  function carryOf(side:AnatomicalSide):Carry|undefined {
    if(opts.bathMode) return;
    const held=heldInHand(opts.equippedBags,side);
    if(held==='bag') return 'bag';
    if(held==='handheld'){
      const id=side==='left'?opts.equippedBags?.leftHandheldId:opts.equippedBags?.rightHandheldId;
      return id==='umbrella_basic'?'umbrella':id==='umbrella_folded'?'folded':'wand';
    }
    if(opts.handItems?.[side])return 'small';
    if(side==='right'&&legacyWand&&!legacyWand.none) return 'wand';
    if(side==='left'&&legacyBag&&!legacyBag.none&&!WEARABLE_BAG_SKIN_MAP[legacyBag.id]?.defId.startsWith('carry.backpack')) return 'bag';
  }
  const carry={left:carryOf('left'),right:carryOf('right')};
  const limbPose = resolveLimbPose({ facing, pose, floorSit, bodyType, bodyProfile: opts.bodyProfile,
    gesture:opts.gesture,prop,carry,preview:opts.handPreview?.angles });
  opts.handPreview?.inspect?.(limbPose,facing);
  const heldPet = opts.gesture === 'hug_teddy' && opts.heldPet;
  const heldDef = heldPet && content.petDef(heldPet.kind);
  const ctx: LimbContext = {
    styling,
    hugSubject: heldPet && heldDef ? renderPetSVG(heldPet.kind, heldDef, {
      accessory: heldPet.accessory, happy: true, color: heldPet.color, size: 98,
    }) : undefined,
    pose: limbPose,
    charPose: pose,
    ...(opts.cargoSkus ? { cargoSkus: opts.cargoSkus } : {}),
    floorSit,
    skin,
    glove:
      gloveItem && !gloveItem.none
        ? { fill: gloveItem.color ?? '#FFFDF5', stroke: gloveItem.shade ?? '#C9A9B8', cuff: gloveItem.accent ?? gloveItem.color ?? '#FFFFFF', variant: gloveItem.variant }
        : null,
    // 洗澡时临时隐藏鞋袜（不写存档）；睡觉时视觉上脱掉鞋子，袜子照常
    socks: opts.bathMode ? undefined : item(effectiveOutfit.socks),
    shoes: opts.bathMode || opts.sleeping ? undefined : item(effectiveOutfit.shoes),
    shirt: isShirt(dress),
    palmWidth:opts.handPreview?.width,
    gripOf: side=>opts.handPreview?.grips?.[side]??opts.handPreview?.grip??limbPose.hands[side].arm.intent.grip,
    // 49 号 §5：站立（非洗澡）时腿脚单独输出成 rig 节点，身体、头和手都进 rig-torso
    rig: pose !== 'sit' && !opts.bathMode,
    // 55 号 §4：绑在骨骼上的服饰（袖片描边、裤筒），和皮肤肢体共用关节坐标
    garments: garments ? { legwear: garments.legwear, sleeves: garments.sleeves } : null,
  };
  // A real two-hand action temporarily occludes stowed gear without changing ownership.
  const gear=opts.equippedBags;
  const visibleGear=opts.bathMode?undefined:prop&&gear?{...gear,
    rightHandheldId:null,rightHandBag:null,...(oneHandProp(prop)?{}:{leftHandheldId:null,leftHandBag:null})}:gear;
  const bagLayers=renderEquippedBagsLayers(facing,visibleGear,limbPose.hands);
  for(const side of ['left','right'] as const){
    const hand=limbPose.hands[side];
    if(hand.arm.intent.action!=='small') continue;
    const layer=facing==='up' || hand.layer!=='front' ? 'backLayer' : 'frontLayer';
    bagLayers[layer]+=`<g data-slot-item="${encodeURIComponent(opts.handItems![side]!)}" transform="translate(${hand.palm.x} ${hand.palm.y}) scale(3.03)"></g>`;
  }
  const defs = `
        <defs>
          ${garments?.defs ?? ''}
          ${streak?.defs ?? ''}
          ${hairGradientId ? `<linearGradient id="${hairGradientId}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${hairColor!.color}"/><stop offset="100%" stop-color="${hairColor!.accent}"/></linearGradient>` : ''}
          <radialGradient id="skinGrad_${uid}" cx="50%" cy="40%" r="60%">
            <stop offset="0%" stop-color="${skin.light}"/>
            <stop offset="100%" stop-color="${skin.dark}"/>
          </radialGradient>
          <linearGradient id="eyeIris_${uid}" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="${iris[0]}"/>
            <stop offset="60%" stop-color="${iris[1]}"/>
            <stop offset="100%" stop-color="${iris[2]}"/>
          </linearGradient>
          <linearGradient id="dressGrad_${uid}" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="${dress && !dress.none && dress.color !== 'none' ? dress.color ?? '#FF8AC2' : '#FF8AC2'}"/>
            <stop offset="100%" stop-color="${dress && !dress.none && dress.accent !== 'none' ? dress.accent ?? '#FFD1E8' : '#FFD1E8'}"/>
          </linearGradient>
          <linearGradient id="auroraDress_${uid}" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stop-color="#FF7EB6"/>
            <stop offset="50%" stop-color="#C084FC"/>
            <stop offset="100%" stop-color="#67E8F9"/>
          </linearGradient>
          <linearGradient id="goldCrown_${uid}" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#FEF08A"/>
            <stop offset="100%" stop-color="#F59E0B"/>
          </linearGradient>
          <linearGradient id="pearlCrown_${uid}" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#FFFFFF"/>
            <stop offset="100%" stop-color="#E9D5FF"/>
          </linearGradient>
          <radialGradient id="blushGrad_${uid}" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stop-color="${blushColor ?? '#FF7EB6'}" stop-opacity="0.62"/>
            <stop offset="68%" stop-color="${blushColor ?? '#FF7EB6'}" stop-opacity="0.22"/>
            <stop offset="100%" stop-color="${blushColor ?? '#FF7EB6'}" stop-opacity="0"/>
          </radialGradient>
          <linearGradient id="hairSheen_${uid}" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.35"/>
            <stop offset="45%" stop-color="${hairColor?.color ?? '#FCD34D'}" stop-opacity="0"/>
            <stop offset="100%" stop-color="${hShade}" stop-opacity="0.28"/>
          </linearGradient>
        </defs>`;

  return {
    uid, outfit, profileScale, bodyType, uniformPlan, effectiveOutfit, skin, iris, item, hairStyle, hairColor, dress, expression, pose, floorSit, species, facing, lipsColor, blushColor, eyeItem, hairGradientId, hColor, hShade, streak, styling, legacyWand, legacyBag, prop, modernClothing, garmentView, garments, uniformOverlayMarkup, limbPose, ctx, gear, visibleGear, bagLayers, defs,
  };
}

/** 渲染一个角色。look 里的物品 id 不合法时自动回退到默认造型 */
export function renderCharacterSVG(look: Partial<Look> | null | undefined, content: Content, opts: CharacterRenderOptions = {}): string {
  const {
    uid,
    outfit,
    profileScale,
    bodyType,
    uniformPlan,
    effectiveOutfit,
    skin,
    item,
    hairStyle,
    dress,
    expression,
    pose,
    floorSit,
    species,
    facing,
    lipsColor,
    blushColor,
    eyeItem,
    hColor,
    hShade,
    styling,
    legacyWand,
    legacyBag,
    garments,
    uniformOverlayMarkup,
    ctx,
    bagLayers,
    defs,
  } = prepareCharacterRenderEnv(look, content, opts);
  const withRig = (inner: string, behindLegs = ''): string =>
    behindLegs + (ctx.rig ? `<g class="rig-legs">${rigLegsMarkup(ctx)}</g><g class="rig-torso">${inner}</g>` : inner);

  let viewContent = '';
  if (opts.bathMode) {
    // 仅渲染期泳衣覆盖：保留发型、发色、肤色、五官与表情，临时隐藏礼服/鞋子/袜子/手套/翅膀/皇冠/包包/魔杖
    const hands = handLayers(ctx);
    viewContent = `
        ${backHair(hairStyle, hColor, hShade)}
        ${ears(species)}
        ${bathSwimwearBodySVG(bodyType, ctx)}
        ${hands.palms}${hands.fingers}
        ${faceSVG(skin, lipsColor, blushColor, eyeItem && !eyeItem.none ? eyeItem.color : undefined, expression, Boolean(opts.still), uid)}
        ${makeupFinish(outfit, expression)}
        ${frontHair(hairStyle, hColor, hShade, uid)}
      `;
  } else if (facing === 'up') {
    // 背面：胸前手势在躯干前；侧手与手持包在裙裤外、后发下；双肩包（frontLayer）叠在后发之上
    // 向画面深处推车时，车的落地点比角色更远，必须先于双腿和躯干绘制。
    const rollingProp = opts.prop === 'cart' || opts.prop === 'trolley' ? opts.prop : undefined;
    viewContent = withRig(`
      ${gestureOverlaySVG(ctx,opts.gesture)}
      ${renderBackCharacterInner(ctx, bodyType, dress, hairStyle, hColor, hShade, opts.uniform, item(effectiveOutfit.crown), uid, rollingProp ? undefined : opts.prop, opts.propItems, bagLayers.backLayer, garments, uniformOverlayMarkup)}
      ${bagLayers.frontLayer}
    `, propSVG(ctx, rollingProp, 'up'));
  } else if (facing === 'right' || facing === 'left') {
    viewContent = withRig(sideViewContent(ctx, bodyType, dress, hairStyle, hColor, hShade, lipsColor, blushColor, opts.uniform, item(effectiveOutfit.crown), uid, opts.prop, opts.propItems, bagLayers,opts.gesture, garments, uniformOverlayMarkup));
    if (facing === 'left') viewContent = `<g transform="translate(320 0) scale(-1 1)">${viewContent}</g>`;
  } else {
    const hands = handLayers(ctx);
    const gesture = gestureOverlaySVG(ctx, opts.gesture);
    // 里面那件不是款式表里的衣服（旧连衣裙 / shirt_blue）时，里面照原来的画法画，外套衣身叠在它外面（袖片在手臂节点里）
    const legacyBody = garments && !garments.legacyInner ? '' : bodyType === 'boy' ? boyBodySVG(dress, ctx, opts.uniform) : dress ? dressSVG(dress, ctx, uid) : '';
    const feet = ctx.rig || !garments || garments.legacyInner ? null : feetArt(ctx);
    const modernSeated = ctx.charPose === 'sit';
    const bodyMarkup = !garments
      ? legacyBody
      : garments.legacyInner
        ? `<g class="layer-dress layer-legacy-inner"${garments.outerwear ? ' data-outerwear="over-legacy"' : ''}>${legacyBody}${garments.outerwear}</g>`
        : `<g class="layer-dress layer-modern-clothing${modernSeated ? ' is-seated-front' : ''}"${modernSeated ? ' data-pose="sit"' : ''}>
          ${feet ? feet.under + legsArt(ctx) : ''}
          ${garments.skirt}
          ${feet?.over ?? ''}
          ${hipArt(ctx, ctx.pose.view)}
          ${ctx.floorSit || modernSeated ? '' : bodyArms(ctx)}
          ${garments.torso}
          ${garments.outerwear}
          ${ctx.floorSit || modernSeated ? bodyArms(ctx) : ''}
        </g>`;

    viewContent = withRig(`
        ${wingsSVG(item(outfit.wings), uid)}
        ${bagLayers.backLayer}
        ${backHair(hairStyle, hColor, hShade)}
        ${ears(species)}
        ${bodyMarkup}
        ${uniformPlan?.fullOutfit ? uniformOverlayMarkup : uniformOverlayFront(opts.uniform, pose, bodyType, floorSit)}
        ${residentNeck(styling, 'front')}
        ${forearms(ctx)}
        ${hands.palms}
        ${bagLayers.frontLayer}
        ${faceSVG(skin, lipsColor, blushColor, eyeItem && !eyeItem.none ? eyeItem.color : undefined, expression, Boolean(opts.still), uid, bodyType !== 'boy' && !opts.uniform)}
        ${makeupFinish(outfit, expression)}
        ${frontHair(hairStyle, hColor, hShade, uid)}
        ${residentHead(styling, 'front', uniformReplacesCrown(opts.uniform) || effectiveOutfit.crown !== 'crown_none')}
        ${garments?.headFront ? `<g class="layer-garment-head">${garments.headFront}</g>` : ''}
        ${uniformHatFront(opts.uniform)}
        ${uniformReplacesCrown(opts.uniform) ? '' : crownSVG(item(effectiveOutfit.crown), uid, hairStyle, 'front')}
        ${handheldSVG(legacyWand, legacyBag, uid, ctx)}
        ${gesture}
        ${propSVG(ctx,opts.prop, 'down', opts.propItems)}
        ${hands.fingers}
      `);
  }

  const pivotY = pose === 'sit' && opts.seatContact && !floorSit ? SEAT_HIP_CANVAS_Y : 382;
  const profileTransform =
    profileScale
      ? `translate(160 ${pivotY}) scale(${profileScale.widthScale.toFixed(3)} ${profileScale.heightScale.toFixed(3)}) translate(-160 -${pivotY})`
      : '';
  const inner = `
        ${defs}
        ${opts.shadow === false ? '' : '<ellipse cx="160" cy="384" rx="76" ry="11" fill="rgba(236, 72, 153, 0.14)"/>'}
        ${profileTransform ? `<g class="layer-body-profile" data-body-profile="${opts.bodyProfile}" transform="${profileTransform}">${viewContent}</g>` : viewContent}
      `;
  const jump = pose === 'jump' ? '<g transform="translate(0,-14)">' : '';
  return `<svg viewBox="0 0 320 400" xmlns="http://www.w3.org/2000/svg" class="character-svg ${opts.className ?? ''}" data-facing="${facing}" role="img" aria-label="${opts.label ?? '小公主'}">${jump}${inner}${jump ? '</g>' : ''}</svg>`;
}

/** 侧面一帧（未镜像）：远侧手掌与物品在身体之后，近侧手掌与物品在身体之前，手指压在物品之上 */
function sideViewContent(
  ctx: LimbContext,
  bodyType: BodyType,
  dress: ItemDef | undefined,
  hairStyle: string,
  hairColor: string,
  hairShade: string,
  lipsColor: string,
  blushColor: string | undefined,
  uniform: NpcUniform | undefined,
  crown: ItemDef | undefined,
  uid: string,
  prop: CharacterProp | undefined,
  propItems: string[] | undefined,
  bagLayers: { backLayer: string; sideStrapLayer?: string; frontLayer: string },
  gesture?:ActorGesture,
  garments: RenderedGarmentLayers | null = null,
  uniformOverlayMarkup = '',
): string {
  const { pose } = ctx;
  const far = pose.hands.left.layer === 'back' ? pose.hands.left : pose.hands.right;
  const near = far === pose.hands.left ? pose.hands.right : pose.hands.left;
  const farArt = renderHandArt({ width:ctx.palmWidth, anchor: far, grip: ctx.gripOf(far.side), skin: {fill:ctx.skin.leg,stroke:ctx.skin.stroke}, glove: ctx.glove, scale: pose.limbScale });
  const nearArt = renderHandArt({ width:ctx.palmWidth, anchor: near, grip: ctx.gripOf(near.side), skin: handSkin(ctx), glove: ctx.glove, scale: pose.limbScale });
  // 48/56 号：侧视握方向盘时，两只真实手掌与轮圈收进同一个 data-gesture="steer" 标记组（掌心在轮圈下、手指压轮圈上），
  // 不再把 far 手手指压到躯干下或让双手落在标记组外（整图仍恰好 2 只 layer-hand，不重复画手）。
  if (gesture === 'steer' && far.arm.intent.action === 'steer' && near.arm.intent.action === 'steer') {
    return `
      ${bagLayers.backLayer}
      ${renderSideCharacterInner(ctx, bodyType, dress, hairStyle, hairColor, hairShade, lipsColor, blushColor, uniform, crown, uid, prop, propItems, garments, bagLayers.sideStrapLayer ?? '', uniformOverlayMarkup)}
      <g class="layer-gesture" data-gesture="steer">${farArt.back}${nearArt.back}${steerWheelPropSVG(pose)}${farArt.front}${nearArt.front}</g>
      ${bagLayers.frontLayer}
    `;
  }
  return `
      ${farArt.back}
      ${far.arm.intent.action===gesture&&near.arm.intent.action!==gesture?gestureOverlaySVG(ctx,gesture):''}
      ${bagLayers.backLayer}
      ${oneHandProp(prop)&&far.side==='right'?propSVG(ctx,prop,'right',propItems):''}
      ${farArt.front}
      ${renderSideCharacterInner(ctx, bodyType, dress, hairStyle, hairColor, hairShade, lipsColor, blushColor, uniform, crown, uid, prop, propItems, garments, bagLayers.sideStrapLayer ?? '', uniformOverlayMarkup)}
      ${nearArt.back}
      ${near.arm.intent.action===gesture?gestureOverlaySVG(ctx,gesture):''}
      ${bagLayers.frontLayer}
      ${oneHandProp(prop)&&near.side==='right'?propSVG(ctx,prop,'right',propItems):''}
      ${nearArt.front}
    `;
}

/** 一次产出正面/背面/侧面三层 SVG 内部片段，供 60fps 房间与商店零重建切换四向朝向 */
/**
 * 一次产出正面 / 背面 / 侧面三层 SVG 内部片段，供 60fps 房间与商店零重建切换四向朝向。
 * 47 号 §4.3：左右手拿的东西不同时，侧面不能只预渲染右面再镜像（那会把左手的东西换到近侧）——
 * 这时额外生成一层「朝左」的侧面（近侧 = 解剖左手），由 CSS 按 data-facing 选择。
 */
export function renderCharacter4DirInner(
  look: Partial<Look> | null | undefined,
  content: Content,
  opts: Omit<CharacterRenderOptions, 'facing'> = {},
): string {
  const stripSvg = (svg: string) => svg.replace(/^<svg[^>]*>/, '').replace(/<\/svg>$/, '');
  const down = stripSvg(renderCharacterSVG(look, content, { ...opts, facing: 'down', shadow: false }));
  const up = stripSvg(renderCharacterSVG(look, content, { ...opts, facing: 'up', shadow: false }));
  const right = stripSvg(renderCharacterSVG(look, content, { ...opts, facing: 'right', shadow: false }));
  const eq = opts.equippedBags;
  const asymmetric = !!opts.handItems||oneHandProp(opts.prop)||opts.pose==='wave'||!!(opts.gesture&&opts.gesture!=='none')||!!opts.handPreview?.grips||!!opts.handPreview?.angles||Boolean(
    eq &&
      ((eq.leftHandBag?.instanceId ?? '') !== (eq.rightHandBag?.instanceId ?? '') ||
        (eq.leftHandheldId ?? '') !== (eq.rightHandheldId ?? '')),
  );
  // 各场景朝左时统一给 .char-flip 加 scale(-1 1)：
  // - 对称外观只有「朝右」一层，朝左时整体镜像共用，CSS 不能把它藏起来（49 号 M1 修复：47 号起对称外观朝左整个人物消失）；
  // - 不对称外观多一层「朝左」（带 dir-side-own，CSS 只在自己的朝向显示）：朝左画面在画布里已经镜像过一次（近侧 = 解剖左手），
  //   这里先镜像回朝右的几何，.char-flip 再镜一次才是最终画面 —— 不然被镜像两次，人朝右走、脚下却在往左。
  const sideRight = `<g class="dir-view dir-side dir-side-right${asymmetric ? ' dir-side-own' : ''}">${right}</g>`;
  const sideLeft = asymmetric
    ? `<g class="dir-view dir-side dir-side-left dir-side-own"><g transform="translate(320 0) scale(-1 1)">${stripSvg(renderCharacterSVG(look, content, { ...opts, facing: 'left', shadow: false }))}</g></g>`
    : '';
  return `<ellipse cx="160" cy="384" rx="74" ry="11" fill="rgba(236, 72, 153, 0.14)"/>
    <g class="dir-view dir-down">${down}</g>
    <g class="dir-view dir-up">${up}</g>
    ${sideRight}${sideLeft}`;
}

/** 角色头像（只取头部），用于角色卡片和对话 */
export function renderBustSVG(look: Partial<Look> | null | undefined, content: Content, opts: CharacterRenderOptions = {}): string {
  const full = renderCharacterSVG({ ...(look ?? {}), outfit: { ...(look?.outfit ?? {}), wings: 'wings_none' } } as Partial<Look>, content, { ...opts, still: true, shadow: false });
  // 头像 = 完整角色裁切到头部区域（发型 / 头饰 / 表情都保留）
  return full
    .replace('viewBox="0 0 320 400"', 'viewBox="62 12 196 196"')
    .replace('class="character-svg', 'class="character-svg bust-svg');
}


// ───────────────────── Pixi 2.5D 纸娃娃部件切片源（纯字符串函数、零 DOM；默认 renderCharacterSVG 逐字节不变） ─────────────────────

export const RIG_PART_LOGICAL_W = 320;
export const RIG_PART_LOGICAL_H = 400;
export const RIG_PART_RASTER_SCALE = 2;
export const RIG_PART_PIXEL_W = RIG_PART_LOGICAL_W * RIG_PART_RASTER_SCALE; // 640（显式整数像素宽，WebKit/iPad Safari 防坑）
export const RIG_PART_PIXEL_H = RIG_PART_LOGICAL_H * RIG_PART_RASTER_SCALE; // 800
/** 统一脚底锚点在 320×400 画布中的坐标（与 motionLab `translate(-160 -378)` 一致） */
export const RIG_PART_GROUND_ANCHOR = { x: 160, y: 378 } as const;

export type RigPartView = 'down' | 'up' | 'right';
export type RigStaticPartKey = 'headBase' | 'backHair' | 'frontHairCrown' | 'torsoClothing' | 'skirt' | 'gearBack' | 'gearFront';

export interface RigPalmPartSpec {
  /** 完整独立 <svg>（含显式整数 width/height 与该切片同源 <defs>），内部手掌位于静止画布坐标 */
  readonly svg: string;
  /** 腕关节挂点在 320×400 逻辑画布中的静止坐标（Pixi Sprite.anchor = pivot / 逻辑尺寸） */
  readonly pivot: { readonly x: number; readonly y: number };
  /** 静止手掌 SVG rotate 角（度，与 renderHandArt 一致）；运行时旋转 = handAngleDeg - restAngleDeg */
  readonly restAngleDeg: number;
}

export interface RigPantDrawSpec {
  readonly params: PantRuntimeParams;
  /** 主色样式（farFill 拆到 farFill 字段，由 Pixi 按当前镜头远近动态选，避免 left 镜像复用时远侧压暗色贴错腿） */
  readonly style: PantArtStyle;
  readonly farFill?: string;
}

export interface RigLegPartSpec {
  /** 鞋/袜足纹理完整 <svg>（renderFootArt under+over，同源），以 restSole 为画布锚点；背面为脚尖朝前的后跟视角 */
  readonly shoeSvg: string;
  /** 可选背面抬脚后踢时的鞋底视角 <svg>（仅 up 切片生成，供 Pixi 跑步抬脚平滑切换露出鞋底） */
  readonly shoeSoleSvg?: string | null;
  readonly restSole: { readonly x: number; readonly y: number };
  /** 小腿/大腿皮肤线宽（3D 画布单位，与 rig.shin.w / rig.thigh.w 同源） */
  readonly legWidth: number;
  /** 裤筒参数（无裤时为 null；运动裤/牛仔裤/短裤用） */
  readonly pant: RigPantDrawSpec | null;
  /** 长袜袜筒色（有裤时被裤筒覆盖，光腿/裙下露袜时可见） */
  readonly sock?: { readonly fill: string; readonly stroke: string } | null;
}

export interface RigHandItemPartSpec {
  readonly svg: string;
  /** 掌心挂点在 320×400 逻辑画布中的静止坐标（手提包挂柄 / 手持物握点） */
  readonly pivot: { readonly x: number; readonly y: number };
}

export interface RigSlicePartBundle {
  readonly view: RigPartView;
  /** 该切片独有的 <defs>（所有渐变 id 带本切片 uid，互不重名） */
  readonly defs: string;
  /** 静态绘本纹理部件内部 SVG（320×400 画布坐标系，渲染器套共享 <svg> 外壳并加显式整数宽高） */
  readonly parts: Record<RigStaticPartKey, string>;
  /** 对应部件内部是否有实际图元（空裙摆 / 空包袋层隐藏精灵，少画空节点） */
  readonly hasContent: Record<RigStaticPartKey, boolean>;
  readonly palms: Record<'left' | 'right', RigPalmPartSpec>;
  /** 按解剖左右腿给出的腿规格（近/远皮肤色由渲染器按镜头深度从 legSkinNear/legSkinFar 选） */
  readonly legs: Record<'left' | 'right', RigLegPartSpec>;
  readonly legSkinNear: string;
  readonly legSkinFar: string;
  readonly armSkinNear: string;
  readonly armSkinFar: string;
  readonly armSkinStroke: string;
  readonly armStrokeWidth: number;
  readonly sleeves: readonly SleeveLayerSpec[];
  readonly handItems: Record<'left' | 'right', RigHandItemPartSpec | null>;
  /** 各部件旋转枢轴（320×400 画布坐标）：躯干绕骨盆、裙摆绕腰、头发绕后发中上、头绕颈底 */
  readonly pivots: {
    readonly pelvis: { readonly x: number; readonly y: number };
    readonly skirt: { readonly x: number; readonly y: number };
    readonly neck: { readonly x: number; readonly y: number };
    readonly head: { readonly x: number; readonly y: number };
  };
  /** 部件深度微调（加在 3D 投影 z 上，决定静态壳片之间以及与动态四肢之间的遮挡关系） */
  readonly depthBias: Record<RigStaticPartKey, number>;
}

export interface CharacterRigPartSources {
  readonly logicalWidth: number;
  readonly logicalHeight: number;
  readonly pixelWidth: number;
  readonly pixelHeight: number;
  readonly rasterScale: number;
  readonly groundAnchor: { readonly x: number; readonly y: number };
  readonly slices: Record<RigPartView, RigSlicePartBundle>;
  /** 体型预设外层缩放（与 renderCharacterSVG 的 .layer-body-profile 一致；null 表示默认比例） */
  readonly bodyProfileScale: { readonly id: HumanBodyProfileId; readonly pivotX: number; readonly pivotY: number; readonly widthScale: number; readonly heightScale: number } | null;
}

/** 在 SVG 字符串中定位带指定 class 的平衡 <g>...</g> 块（纯字符串扫描，不依赖 DOM，支持内部任意嵌套 <g>） */
function findSvgGroupByClass(svg: string, cls: string, fromIndex = 0): { start: number; end: number; outer: string; inner: string } | null {
  const openRe = new RegExp(`<g\\b[^>]*\\bclass="[^"]*\\b${cls}\\b[^"]*"[^>]*>`, 'g');
  openRe.lastIndex = fromIndex;
  const om = openRe.exec(svg);
  if (!om) return null;
  const start = om.index;
  const innerStart = start + om[0].length;
  const scan = /<g\b[^>]*>|<\/g>/g;
  scan.lastIndex = innerStart;
  let depth = 1;
  let sm: RegExpExecArray | null;
  while ((sm = scan.exec(svg))) {
    const tag = sm[0];
    if (tag.startsWith('</')) depth -= 1;
    else if (!tag.endsWith('/>')) depth += 1;
    if (depth === 0) {
      const end = sm.index + tag.length;
      return { start, end, outer: svg.slice(start, end), inner: svg.slice(innerStart, sm.index) };
    }
  }
  return null;
}

/** 从身体壳片片段中拆出裙摆（或男孩/短裤的短裤主体），返回裙摆块与去掉裙摆后的躯干壳片 */
function splitSkirtPiece(svg: string): { skirt: string; torso: string } {
  const sk = findSvgGroupByClass(svg, 'rig-skirt');
  if (sk) return { skirt: sk.outer, torso: svg.slice(0, sk.start) + svg.slice(sk.end) };
  for (const dPrefix of ['d="M126 278', 'd="M132 276']) {
    const pAt = svg.indexOf(dPrefix);
    if (pAt >= 0) {
      const start = svg.lastIndexOf('<path', pAt);
      const end = svg.indexOf('/>', pAt) + 2;
      if (start >= 0 && end > start) return { skirt: svg.slice(start, end), torso: svg.slice(0, start) + svg.slice(end) };
    }
  }
  return { skirt: '', torso: svg };
}

/** 把部件内部片段包成 WebKit/iPad 安全的完整 SVG：显式整数像素 width/height、固定 320×400 viewBox、自带同源 <defs> */
export function wrapRigPartSvg(inner: string, defs: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${RIG_PART_LOGICAL_W} ${RIG_PART_LOGICAL_H}" width="${RIG_PART_PIXEL_W}" height="${RIG_PART_PIXEL_H}"><defs>${defs}</defs>${inner}</svg>`;
}

/**
 * 导出 girl/boy 纸娃娃 Pixi 2.5D 所需的 `down / up / right` 三套同源静态切片与动态四肢绘制参数（纯函数、零 DOM）。
 * - 所有片段均来自 `character.ts` 内部同一组解析函数与上下文准备（prepareCharacterRenderEnv），不另写美术；
 * - `left` 不单独产切片：复用 `right` 切片纹理，由渲染层以 `scale.x = -1` 水平镜像（斜向由现有朝向迟滞选最近四向）；
 * - 背面 `headBase` 只有颈/耳/背头皮肤、不含正面五官；手臂/裤筒/袖片参数供 `Graphics` 每帧按 `gait3d` 投影关节重绘；
 * - 默认 `renderCharacterSVG` / `renderCharacter4DirInner` 行为与输出字符串完全不变。
 */
export function renderCharacterRigPartSources(
  look: Partial<Look> | null | undefined,
  content: Content,
  opts: Omit<CharacterRenderOptions, 'facing' | 'pose' | 'floorSit' | 'still'> = {},
): CharacterRigPartSources {
  const cleanHandPreview = opts.handPreview ? { ...opts.handPreview, inspect: undefined } : undefined;
  const mkEnv = (facing: FacingDir) =>
    prepareCharacterRenderEnv(look, content, {
      ...opts,
      handPreview: cleanHandPreview,
      facing,
      pose: 'stand',
      floorSit: false,
      still: true,
      shadow: false,
    });

  const buildSlice = (view: RigPartView): RigSlicePartBundle => {
    const facing: FacingDir = view === 'down' ? 'down' : view === 'up' ? 'up' : 'right';
    const R = mkEnv(facing);
    const { ctx, garments, skin, limbPose } = R;
    const limbView = ctx.pose.view; // 'front' | 'back' | 'side'
    const wrap = (inner: string): string => wrapRigPartSvg(inner, R.defs);

    // ── 包袋：背包层进 gearBack/gearFront，手提包/手持物单独成手挂点精灵，避免一件物品画两遍 ──
    const gearView = R.visibleGear;
    const backpackOnly = gearView
      ? { backBag: gearView.backBag, leftHandBag: null, rightHandBag: null, leftHandheldId: null, rightHandheldId: null }
      : undefined;
    const packLayers = renderEquippedBagsLayers(facing, backpackOnly, limbPose.hands);
    const wings = view === 'down' ? wingsSVG(R.item(R.outfit.wings), R.uid) : '';
    const gearBackInner = wings + packLayers.backLayer;
    const gearFrontInner = packLayers.frontLayer;

    // ── 躯干 / 裙摆（去手臂、去手掌） ──
    let skirtInner = '';
    let torsoInner = '';
    if (view === 'down') {
      const overlay = R.uniformPlan?.fullOutfit
        ? R.uniformOverlayMarkup
        : uniformOverlayFront(opts.uniform, 'stand', R.bodyType, false);
      if (garments && !garments.legacyInner) {
        skirtInner = garments.skirt;
        torsoInner = `${hipArt(ctx, 'front')}${garments.torso}${garments.outerwear}${overlay}${packLayers.sideStrapLayer}`;
      } else {
        const legacy = R.bodyType === 'boy' ? boyBodySVG(R.dress, ctx, opts.uniform, '') : R.dress ? dressSVG(R.dress, ctx, R.uid, '') : '';
        const sp = splitSkirtPiece(legacy);
        skirtInner = sp.skirt;
        torsoInner = sp.torso + (garments ? garments.outerwear : '') + overlay + packLayers.sideStrapLayer;
      }
    } else if (view === 'up') {
      const backRaw = renderBackCharacterInner(
        ctx,
        R.bodyType,
        R.dress,
        R.hairStyle,
        R.hColor,
        R.hShade,
        opts.uniform,
        R.item(R.effectiveOutfit.crown),
        R.uid,
        undefined,
        opts.propItems,
        '',
        garments,
        R.uniformOverlayMarkup,
        true,
      );
      const bodyG = findSvgGroupByClass(backRaw, 'layer-back-body');
      if (bodyG) {
        const sp = splitSkirtPiece(bodyG.inner);
        skirtInner = sp.skirt;
        torsoInner = sp.torso;
      } else {
        torsoInner = backRaw;
      }
      // 背面头发之后还会叠 backPalmMirrors（已在 omitLimbArt 省略），躯干不需要额外 outerwear（已在 backBody 内）
    } else {
      const sideRaw = renderSideCharacterInner(
        ctx,
        R.bodyType,
        R.dress,
        R.hairStyle,
        R.hColor,
        R.hShade,
        R.lipsColor,
        R.blushColor,
        opts.uniform,
        R.item(R.effectiveOutfit.crown),
        R.uid,
        undefined,
        opts.propItems,
        garments,
        packLayers.sideStrapLayer,
        R.uniformOverlayMarkup,
        true,
      );
      const sideBodyG = findSvgGroupByClass(sideRaw, 'layer-side-body');
      if (sideBodyG) {
        const sp = splitSkirtPiece(sideBodyG.outer);
        skirtInner = sp.skirt;
        torsoInner = sp.torso;
      } else {
        torsoInner = sideRaw;
      }
    }

    // ── 头发 / 头底（背面绝无正面五官；侧面右向切片，left 运行时镜像复用） ──
    let headBaseInner = '';
    let backHairInner = '';
    let frontHairCrownInner = '';
    if (view === 'down') {
      backHairInner = backHair(R.hairStyle, R.hColor, R.hShade);
      headBaseInner = `${faceSVG(skin, R.lipsColor, R.blushColor, R.eyeItem && !R.eyeItem.none ? R.eyeItem.color : undefined, R.expression, true, R.uid, R.bodyType !== 'boy' && !opts.uniform)}${makeupFinish(R.outfit, R.expression)}${residentNeck(R.styling, 'front')}${ears(R.species)}`;
      const crownItem = R.item(R.effectiveOutfit.crown);
      frontHairCrownInner = `${frontHair(R.hairStyle, R.hColor, R.hShade, R.uid)}${residentHead(R.styling, 'front', uniformReplacesCrown(opts.uniform) || R.effectiveOutfit.crown !== 'crown_none')}${garments?.headFront ? `<g class="layer-garment-head">${garments.headFront}</g>` : ''}${uniformHatFront(opts.uniform)}${uniformReplacesCrown(opts.uniform) ? '' : crownSVG(crownItem, R.uid, R.hairStyle, 'front')}`;
    } else if (view === 'up') {
      backHairInner = backHair(R.hairStyle, R.hColor, R.hShade);
      headBaseInner = `<rect x="151" y="180" width="18" height="22" rx="8" fill="${skin.base}"/>${residentNeck(R.styling, 'back')}<circle cx="105" cy="148" r="9" fill="${skin.base}"/><circle cx="215" cy="148" r="9" fill="${skin.base}"/>${ears(R.species)}`;
      const crownItem = R.item(R.effectiveOutfit.crown);
      frontHairCrownInner = `<ellipse cx="160" cy="134" rx="58" ry="58" fill="${R.hColor}" stroke="${R.hShade}" stroke-width="2.6"/><path d="M130 98 Q160 88 190 98" fill="none" stroke="rgba(255,255,255,0.45)" stroke-width="4.5" stroke-linecap="round"/>${residentHead(R.styling, 'back', uniformReplacesCrown(opts.uniform) || !!crownItem && !crownItem.none)}${garments?.headBack ? `<g class="layer-garment-head">${garments.headBack}</g>` : ''}${uniformHatFront(opts.uniform)}${uniformReplacesCrown(opts.uniform) ? '' : crownSVG(crownItem, R.uid, R.hairStyle, 'back')}`;
    } else {
      const sideDesign = hairDesignOf(R.hairStyle);
      backHairInner = sideDesign
        ? hairSideBackArt(sideDesign, R.hColor, R.hShade)
        : R.hairStyle === 'boy_short' || R.hairStyle === 'boy_curly' || R.hairStyle === 'boy_cap'
          ? `<ellipse cx="144" cy="130" rx="54" ry="52" fill="${R.hColor}" stroke="${R.hShade}" stroke-width="2.5"/>`
          : `<path d="M148 78 C92 84, 78 168, 92 254 C112 268, 148 258, 158 228 L162 126 Z" fill="${R.hColor}" stroke="${R.hShade}" stroke-width="2.5"/>`;
      const sideHairTop = sideDesign
        ? hairSideTopArt(sideDesign, R.hColor, R.hShade)
        : `<path d="M108 136 C106 78, 156 66, 184 74 C208 80, 216 108, 212 128 C196 112, 174 106, 154 124 C138 116, 122 126, 108 136 Z" fill="${R.hColor}" stroke="${R.hShade}" stroke-width="2.4"/>`;
      headBaseInner = `<rect x="150" y="182" width="18" height="20" rx="8" fill="${skin.base}"/>${residentNeck(R.styling, 'side')}<path d="M114 134 C114 96, 206 96, 210 134 C212 152, 214 156, 208 164 C204 182, 184 192, 160 192 C132 192, 114 172, 114 134 Z" fill="url(#skinGrad_${R.uid})" stroke="${skin.stroke}" stroke-width="1.6"/><ellipse cx="186" cy="148" rx="10.5" ry="13" fill="#FFFFFF"/><ellipse cx="188" cy="149" rx="8" ry="10.5" fill="url(#eyeIris_${R.uid})"/><circle cx="189" cy="150" r="4.5" fill="#2E1065"/><circle cx="185" cy="144" r="3.2" fill="#FFFFFF"/><path d="M174 142 Q186 132 198 143" fill="none" stroke="#4A1D42" stroke-width="3.2" stroke-linecap="round"/>${R.blushColor ? `<ellipse cx="178" cy="164" rx="12" ry="7.5" fill="url(#blushGrad_${R.uid})"/>` : ''}<g class="rig-mouth" transform-origin="195 172"><path d="M188 172 Q196 178 202 172" fill="none" stroke="${R.lipsColor}" stroke-width="2.8" stroke-linecap="round"/></g><circle cx="134" cy="152" r="8.5" fill="${skin.base}"/>`;
      const crownItem = R.item(R.effectiveOutfit.crown);
      frontHairCrownInner = `${sideHairTop}${residentHead(R.styling, 'side', uniformReplacesCrown(opts.uniform) || (!!crownItem && !crownItem.none))}${garments?.headFront ?? ''}${uniformHatFront(opts.uniform)}${uniformReplacesCrown(opts.uniform) ? '' : crownSVG(crownItem, R.uid, R.hairStyle, 'side')}`;
    }

    // ── 手掌静态纹理（原地腕挂点） ──
    const palms = {} as Record<'left' | 'right', RigPalmPartSpec>;
    for (const side of ['left', 'right'] as const) {
      const anchor = limbPose.hands[side];
      const art = renderHandArt({
        width: ctx.palmWidth,
        anchor,
        grip: ctx.gripOf(side),
        skin: handSkin(ctx),
        glove: ctx.glove,
        scale: limbPose.limbScale,
      });
      palms[side] = {
        svg: wrap(art.back + art.front),
        pivot: { x: anchor.wrist.x, y: anchor.wrist.y },
        restAngleDeg: anchor.angle,
      };
    }

    // ── 手提包 / 手持物纹理（挂柄锚点 = 掌心 anchor.palm） ──
    const handItems = {} as Record<'left' | 'right', RigHandItemPartSpec | null>;
    for (const side of ['left', 'right'] as const) {
      const bag = side === 'left' ? gearView?.leftHandBag : gearView?.rightHandBag;
      const handheldId = side === 'left' ? gearView?.leftHandheldId : gearView?.rightHandheldId;
      const h = limbPose.hands[side];
      const px = h.palm.x;
      const py = h.palm.y;
      if (bag && gearView) {
        const scale = limbView === 'side' ? (h.layer === 'front' ? 1.15 : 1.05) : 1.28;
        handItems[side] = { svg: wrap(renderHandBagMarkup(bag, side, px, py, scale)), pivot: { x: px, y: py } };
      } else if (handheldId && gearView) {
        let mirrorX = false;
        let scale = 1.38;
        if (view === 'down') {
          mirrorX = side === 'right';
          scale = 1.38;
        } else if (view === 'up') {
          mirrorX = side === 'left';
          scale = 1.38;
        } else {
          mirrorX = false;
          scale = h.layer === 'front' ? 1.24 : 1.1;
        }
        handItems[side] = { svg: wrap(renderHandheldMarkup(handheldId, side, px, py, mirrorX, scale)), pivot: { x: px, y: py } };
      } else {
        handItems[side] = null;
      }
    }

    // ── 腿脚参数（鞋纹理 + 动态皮肤/裤筒参数；近/远色由渲染器按深度选） ──
    const legs = {} as Record<'left' | 'right', RigLegPartSpec>;
    const shirtLegs = ctx.shirt && !ctx.floorSit ? shirtLegsFor(limbView, ctx.charPose) : null;
    for (const side of ['left', 'right'] as const) {
      const anchor = limbPose.feet[side];
      const drawn = shirtLegs ? (anchor.slot === 'canvasLeft' || anchor.slot === 'far' ? shirtLegs[0] : shirtLegs[1]) : anchor.leg;
      const legRect: LegRect = drawn ?? { x: anchor.sole.x - 6, y: HIP_Y, w: 13, h: KNEE_Y - HIP_Y + 30 };
      const rig = rigLegOf(legRect);
      const limbTag: 'a' | 'b' = anchor.slot === 'canvasLeft' || anchor.slot === 'near' ? 'a' : 'b';
      const outer: -1 | 1 = limbTag === 'a' ? -1 : 1;
      const pSpec = continuousPantSpec(ctx, rig, limbTag, outer, anchor.sole);
      const footArt = footArtAt(ctx, anchor, view === 'up' ? 'heel' : undefined);
      const soleFootArt = view === 'up' ? footArtAt(ctx, anchor, 'sole') : null;
      const sockItem = ctx.socks && !ctx.socks.none ? ctx.socks : undefined;
      const sockColors = sockItem ? sockColorsOf(sockItem) : null;
      legs[side] = {
        shoeSvg: wrap(footArt.under + footArt.over),
        shoeSoleSvg: soleFootArt ? wrap(soleFootArt.under + soleFootArt.over) : null,
        restSole: { x: anchor.sole.x, y: anchor.sole.y },
        legWidth: rig.shin.w,
        pant: pSpec
          ? {
              params: pSpec.params,
              style: { ...pSpec.style, farFill: undefined },
              farFill: pSpec.style.farFill,
            }
          : null,
        sock: sockColors && sockHeightOf(sockItem) !== 'no_show' ? sockColors : null,
      };
    }

    const sleeves: readonly SleeveLayerSpec[] =
      garments && garments.sleeves.length > 0
        ? garments.sleeves
        : !opts.bathMode && R.dress && !R.dress.none
          ? [legacyPuffSleeveSpec(R.dress, opts.uniform)]
          : [];

    const depthBias: Record<RigStaticPartKey, number> =
      view === 'down'
        ? { gearBack: -40, backHair: -30, skirt: -12, torsoClothing: 0, gearFront: 18, headBase: 20, frontHairCrown: 28 }
        : view === 'up'
          ? { gearBack: 1, skirt: -12, torsoClothing: 0, headBase: 2, backHair: 10, frontHairCrown: 20, gearFront: 40 }
          : { gearBack: -28, backHair: -22, skirt: -12, torsoClothing: 0, gearFront: 12, headBase: 16, frontHairCrown: 18 };

    const partInners: Record<RigStaticPartKey, string> = {
      headBase: headBaseInner,
      backHair: backHairInner,
      frontHairCrown: frontHairCrownInner,
      torsoClothing: torsoInner,
      skirt: skirtInner,
      gearBack: gearBackInner,
      gearFront: gearFrontInner,
    };
    const hasContent = {} as Record<RigStaticPartKey, boolean>;
    for (const k of Object.keys(partInners) as RigStaticPartKey[]) hasContent[k] = partInners[k].trim().length > 0;
    return {
      view,
      defs: R.defs,
      hasContent,
      parts: {
        headBase: wrap(headBaseInner),
        backHair: wrap(backHairInner),
        frontHairCrown: wrap(frontHairCrownInner),
        torsoClothing: wrap(torsoInner),
        skirt: wrap(skirtInner),
        gearBack: wrap(gearBackInner),
        gearFront: wrap(gearFrontInner),
      },
      palms,
      legs,
      legSkinNear: limbView === 'side' ? skin.base : skin.leg,
      legSkinFar: skin.leg,
      armSkinNear: skin.base,
      armSkinFar: limbView === 'side' ? skin.leg : skin.base,
      armSkinStroke: skin.stroke,
      armStrokeWidth: ARM_SKIN_STROKE_WIDTH,
      sleeves,
      handItems,
      pivots: {
        pelvis: { x: 160, y: 300 },
        skirt: { x: 160, y: 236 },
        neck: { x: 160, y: 190 },
        head: { x: 160, y: 138 },
      },
      depthBias,
    };
  };

  const slices: Record<RigPartView, RigSlicePartBundle> = {
    down: buildSlice('down'),
    up: buildSlice('up'),
    right: buildSlice('right'),
  };

  const envProbe = mkEnv('down');
  const ps = envProbe.profileScale;
  const pivotY = 382;
  return {
    logicalWidth: RIG_PART_LOGICAL_W,
    logicalHeight: RIG_PART_LOGICAL_H,
    pixelWidth: RIG_PART_PIXEL_W,
    pixelHeight: RIG_PART_PIXEL_H,
    rasterScale: RIG_PART_RASTER_SCALE,
    groundAnchor: { ...RIG_PART_GROUND_ANCHOR },
    slices,
    bodyProfileScale: ps && opts.bodyProfile
      ? { id: opts.bodyProfile, pivotX: 160, pivotY, widthScale: ps.widthScale, heightScale: ps.heightScale }
      : null,
  };
}
