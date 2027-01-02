import { mirrorGlass } from '../mirrorGlass';
/**
 * 家具渲染器。每件家具在自己的 artW × artH 画布里绘制，锚点为「底边中心」，
 * 由 room.artTransform 负责摆到房间的正确位置。
 */
import type { FurnitureDef } from '../../core/types';
import { P2_FURNITURE_ART, P2_NATIVE_ART_IDS } from './furnitureExpansion';
import {
  boxShadow,
  cabinetFeet,
  glassSheen,
  groundShadow,
  heartMotif,
  HOME_STYLE,
  pastelKnob,
  petalBlossom,
  plushCushion,
  recessedCubby,
  sparkle4,
  topDeck,
} from './homeStyle';

export interface FurnitureArtOptions {
  rotation?: number;
  /** 房间主题色（床单、地毯等跟着主题变） */
  accent?: string;
  state?: Record<string, string | boolean>;
  /**
   * 43 号 H08：照片展示墙三个相框里挂的照片（左 / 中 / 右）。给出时相框各自成为可点的小格子（data-photo-frame = 0/1/2），
   * 里面是照片快照的缩略图；null 是空相框。
   */
  photoFrames?: { photo: string | null; label: string }[];
}

const WOOD = HOME_STYLE.wood.mid;

const star = sparkle4;
const heart = heartMotif;

function miniCupcake(x: number, y: number, s = 1): string {
  return `<g transform="translate(${x} ${y}) scale(${s})"><path d="M-6 0 L6 0 L4.5 8 L-4.5 8 Z" fill="#FBCFE8" stroke="#DB2777" stroke-width="1"/><path d="M-6.5 -0.5 C-6 -7, 0 -10, 0 -11 C0 -10, 6 -7, 6.5 -0.5 Z" fill="#E9D5FF" stroke="#9333EA" stroke-width="1"/><circle cy="-11" r="2" fill="#FB7185"/></g>`;
}

function miniDonut(x: number, y: number, s = 1): string {
  return `<g transform="translate(${x} ${y}) scale(${s})"><ellipse rx="9" ry="7" fill="#F9A8D4" stroke="#DB2777" stroke-width="1"/><ellipse rx="3.4" ry="2.6" fill="#FFF7ED" stroke="#DB2777" stroke-width="0.8"/><path d="M-6 -2 L-4 0 M0 -4 L2 -2 M4 1 L6 3" stroke="#A78BFA" stroke-width="1" stroke-linecap="round"/></g>`;
}

export const teddyArtwork = () => `
      ${groundShadow(20, 42.5, 11.5, 3, HOME_STYLE.shadowDeep)}
      <circle cx="12" cy="12" r="5.6" fill="#E8B074" stroke="${HOME_STYLE.wood.caramel}" stroke-width="1.6"/>
      <circle cx="28" cy="12" r="5.6" fill="#E8B074" stroke="${HOME_STYLE.wood.caramel}" stroke-width="1.6"/>
      <circle cx="12" cy="12" r="2.6" fill="#FFF3DB"/>
      <circle cx="28" cy="12" r="2.6" fill="#FFF3DB"/>
      <ellipse cx="20" cy="33" rx="10.5" ry="10" fill="#E8B074" stroke="${HOME_STYLE.wood.caramel}" stroke-width="1.7"/>
      <ellipse cx="20" cy="34" rx="5.8" ry="6" fill="#FFF3DB"/>
      <path d="M13 26.5 Q20 30.5 27 26.5" fill="none" stroke="${HOME_STYLE.pink.trim}" stroke-width="3" stroke-linecap="round"/>
      <circle cx="20" cy="19.5" r="11.2" fill="#E8B074" stroke="${HOME_STYLE.wood.caramel}" stroke-width="1.7"/>
      <ellipse cx="20" cy="22.8" rx="5" ry="3.8" fill="#FFF3DB"/>
      <circle cx="15.8" cy="17.8" r="1.6" fill="${HOME_STYLE.ink}"/><circle cx="24.2" cy="17.8" r="1.6" fill="${HOME_STYLE.ink}"/>
      <ellipse cx="20" cy="21.6" rx="2.1" ry="1.5" fill="${HOME_STYLE.wood.caramel}"/>
      <ellipse cx="13.5" cy="21.2" rx="2" ry="1.2" fill="${HOME_STYLE.pink.fill}" opacity="0.75"/>
      <ellipse cx="26.5" cy="21.2" rx="2" ry="1.2" fill="${HOME_STYLE.pink.fill}" opacity="0.75"/>`;

const ART: Record<string, (o: FurnitureArtOptions) => string> = {
  // 80×118：草莓小床（对齐卧室母本大床：圆润床头+接地影+床头落影+软被褶皱）
  bed: ({ accent = HOME_STYLE.pink.mid, state }) => {
    const sleeping = !!state?.sleeping;
    const liveBed = !!state?.liveBed;
    return `
      ${boxShadow(7, 108, 66, 9, 4.5)}
      ${cabinetFeet(10, 62, 107, 8, 9, HOME_STYLE.pink.trim, HOME_STYLE.pink.stroke, 1.6)}
      <rect x="4" y="4" width="72" height="40" rx="14" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="2.2"/>
      <circle cx="12" cy="10" r="8" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="2"/>
      <circle cx="68" cy="10" r="8" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="2"/>
      <path d="M16 9 H64" stroke="${HOME_STYLE.pink.soft}" stroke-width="2.4" stroke-linecap="round" opacity="0.8"/>
      ${star(40, 22, 6.5, HOME_STYLE.gold.fill)}
      <rect x="8" y="36" width="64" height="74" rx="11" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.pink.trim}" stroke-width="2.2"/>
      <rect x="10" y="37" width="60" height="5" rx="2" fill="${HOME_STYLE.pink.cast}" pointer-events="none"/>
      <rect x="16" y="42" width="48" height="17" rx="8" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.lavender.mid}" stroke-width="1.8"/>
      <line x1="23" y1="46" x2="57" y2="46" stroke="${HOME_STYLE.white}" stroke-width="2" stroke-linecap="round" opacity="0.85"/>
      ${
        liveBed
          ? ''
          : `${
              sleeping
                ? `<circle cx="40" cy="49" r="11" fill="#FFE2CE" stroke="#F5C2A8" stroke-width="1.2"/>
             <path d="M29 47 C29 34, 51 34, 51 47 C47 40, 33 40, 29 47 Z" fill="#FCD34D" stroke="#D97706" stroke-width="1"/>
             <path d="M34 51 Q36 53 38 51 M42 51 Q44 53 46 51" fill="none" stroke="${HOME_STYLE.ink}" stroke-width="1.3" stroke-linecap="round"/>`
                : ''
            }
      <path d="M8 ${sleeping ? 58 : 64} Q16 ${sleeping ? 52 : 58} 24 ${sleeping ? 58 : 64} Q32 ${sleeping ? 52 : 58} 40 ${sleeping ? 58 : 64} Q48 ${sleeping ? 52 : 58} 56 ${sleeping ? 58 : 64} Q64 ${sleeping ? 52 : 58} 72 ${sleeping ? 58 : 64} L72 100 Q72 110 62 110 L18 110 Q8 110 8 100 Z" fill="${accent}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="2"/>
      <path d="M12 ${sleeping ? 62 : 68} Q40 ${sleeping ? 68 : 74} 68 ${sleeping ? 62 : 68}" fill="none" stroke="${HOME_STYLE.white}" stroke-width="2.2" stroke-linecap="round" opacity="0.72"/>
      ${star(25, 83, 3.8, HOME_STYLE.white, 0.9)}${star(55, 83, 3.8, HOME_STYLE.gold.fill, 0.95)}${star(40, 96, 3.4, HOME_STYLE.white, 0.85)}`
      }`;
  },
  // 80×72：小圆桌（3/4 桌面厚沿 + 桌下腿影 + 柔和蜜木边）
  table: ({ state }) => `
      ${groundShadow(40, 67, 30, 4.5, HOME_STYLE.shadowDeep)}
      <path d="M13 38 L15.5 66 Q18 68 20.5 66 L23 39 M57 39 L59.5 66 Q62 68 64.5 66 L67 38" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.9" stroke-linejoin="round"/>
      <rect x="13" y="42" width="10" height="5" fill="${HOME_STYLE.wood.cast}" pointer-events="none"/>
      <rect x="57" y="42" width="10" height="5" fill="${HOME_STYLE.wood.cast}" pointer-events="none"/>
      <path d="M6 34 H74 L71 45 Q64 49 58 44 Q52 49 46 44 Q40 49 34 44 Q28 49 22 44 Q16 49 9 45 Z" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.8" stroke-linejoin="round"/>
      ${plushCushion(40, 31, 34, 11.5, { topFill: HOME_STYLE.pink.soft, rimFill: HOME_STYLE.pink.fill, stroke: HOME_STYLE.pink.stroke, thickness: 3.2, strokeWidth: 1.9 })}
      <ellipse cx="40" cy="31" rx="24" ry="7" fill="none" stroke="${HOME_STYLE.gold.mid}" stroke-width="1.5" stroke-dasharray="3.5 2.5"/>
      ${
        state?.tea
          ? `<ellipse cx="31" cy="29" rx="8" ry="2.8" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.2"/>
             <path d="M27 20 H35 L34 27 H28 Z" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.4" stroke-linejoin="round"/>
             <path d="M35 21 C38.5 21, 38.5 25, 35 25" fill="none" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.3"/>
             <ellipse cx="50" cy="27" rx="8" ry="6" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.5"/>
             <path d="M42 26 L37 22" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2.2" stroke-linecap="round"/>
             <path d="M53 21 C56 18, 51 15, 54 12" fill="none" stroke="${HOME_STYLE.lavender.trim}" stroke-width="1.4" stroke-linecap="round"/>
             <circle cx="50" cy="20" r="1.7" fill="${HOME_STYLE.gold.fill}"/>`
          : `<path d="M24 25 V14 M24 21 L17 17 M24 19 L30 16" fill="none" stroke="${HOME_STYLE.leaf.deep}" stroke-width="1.9" stroke-linecap="round"/>
             ${petalBlossom(24, 12.5, 5.8, HOME_STYLE.pink.mid, HOME_STYLE.pink.stroke, HOME_STYLE.gold.fill)}
             <path d="M18 22 H30 L32 31 Q24 34 16 31 Z" fill="${HOME_STYLE.mint.fill}" stroke="${HOME_STYLE.mint.aqua}" stroke-width="1.6" stroke-linejoin="round"/>
             <line x1="20" y1="25" x2="28" y2="25" stroke="${HOME_STYLE.white}" stroke-width="1.6" stroke-linecap="round" opacity="0.75"/>
             <path d="M42 27 L59 25 L64 32 L47 34 Z" fill="${HOME_STYLE.lavender.light}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.6" stroke-linejoin="round"/>
             ${sparkle4(52.5, 29.3, 2.7, HOME_STYLE.gold.fill)}`
      }`,
  rug: ({ accent = HOME_STYLE.lavender.trim }) => `
      <ellipse cx="60" cy="40" rx="56" ry="34" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.lavender.mid}" stroke-width="2.2"/>
      <ellipse cx="60" cy="40" rx="46" ry="26" fill="${HOME_STYLE.lavender.soft}" stroke="${accent}" stroke-width="1.8" stroke-dasharray="5 4" opacity="0.78"/>
      ${star(60, 40, 7, accent, 0.82)}${star(36, 34, 4, accent, 0.62)}${star(84, 34, 4, accent, 0.62)}${star(48, 52, 3, HOME_STYLE.gold.trim, 0.72)}${star(72, 52, 3, HOME_STYLE.gold.trim, 0.72)}`,
  // 44×104：星星台灯（接地影 + 3/4 底座厚沿 + 灯罩厚沿）
  lamp: ({ state }) => `
      ${state?.on ? '<circle cx="22" cy="44" r="22" fill="rgba(254,243,199,0.58)" pointer-events="none"/>' : ''}
      ${groundShadow(22, 100.5, 14, 3.5, HOME_STYLE.shadowDeep)}
      ${plushCushion(22, 95.5, 13, 4.2, { topFill: HOME_STYLE.gold.fill, rimFill: HOME_STYLE.gold.mid, stroke: HOME_STYLE.gold.deep, thickness: 2.8, strokeWidth: 1.7 })}
      <rect x="19.5" y="46" width="5" height="50" rx="2.5" fill="${HOME_STYLE.gold.mid}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.4"/>
      <path d="M8 48 L36 48 L31 15 Q22 12 13 15 Z" fill="${state?.on ? HOME_STYLE.gold.light : HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="2" stroke-linejoin="round"/>
      <ellipse cx="22" cy="48" rx="14" ry="3.2" fill="${state?.on ? HOME_STYLE.cream : HOME_STYLE.gold.light}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.5"/>
      <line x1="14" y1="20" x2="11.5" y2="41" stroke="${HOME_STYLE.white}" stroke-width="2.2" stroke-linecap="round" opacity="0.65"/>
      ${star(22, 31, 6, HOME_STYLE.pink.trim)}`,
  // 80×128：公主衣柜（3/4 宽顶盖 + 檐下落影 + 内凹挂衣腔 + 圆润柜脚）
  wardrobe: ({ state }) => `
      ${boxShadow(7, 118, 66, 9, 4.5)}
      ${cabinetFeet(10, 62, 118, 8, 8, HOME_STYLE.lavender.mid, HOME_STYLE.lavender.stroke, 1.7)}
      <rect x="6" y="24" width="68" height="96" rx="10" fill="${HOME_STYLE.lavender.fill}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2.2"/>
      ${topDeck(3, 12, 74, 15, { topFill: HOME_STYLE.cream, lipFill: HOME_STYLE.lavender.light, stroke: HOME_STYLE.lavender.stroke, castFill: HOME_STYLE.lavender.cast, castH: 5, rx: 6.5, strokeWidth: 2.1, bodyInset: 4 })}
      ${heart(40, 19, 3.8, HOME_STYLE.pink.mid, HOME_STYLE.pink.stroke)}
      <rect x="11" y="34" width="58" height="22" rx="6" fill="${HOME_STYLE.lavender.soft}" stroke="${HOME_STYLE.lavender.mid}" stroke-width="1.5"/>
      ${pastelKnob(40, 45, 2.8)}
      ${
        state?.open
          ? `${recessedCubby(11, 61, 58, 53, { fill: HOME_STYLE.pink.soft, stroke: HOME_STYLE.lavender.trim, castFill: HOME_STYLE.lavender.cast, ledgeFill: HOME_STYLE.wood.light, rx: 5, shadowH: 6, ledgeH: 4 })}
             <line x1="15" y1="69" x2="65" y2="69" stroke="${HOME_STYLE.gold.deep}" stroke-width="2.4" stroke-linecap="round"/>
             <path d="M22 71 L22 79 L15 101 Q22 104 29 101 L22 79" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.5" stroke-linejoin="round"/>
             <path d="M40 71 L40 79 L33 101 Q40 104 47 101 L40 79" fill="${HOME_STYLE.sky.mid}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="1.5" stroke-linejoin="round"/>
             <path d="M58 71 L58 79 L51 101 Q58 104 65 101 L58 79" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.5" stroke-linejoin="round"/>`
          : `<rect x="11" y="61" width="27" height="53" rx="6" fill="${HOME_STYLE.lavender.light}" stroke="${HOME_STYLE.lavender.trim}" stroke-width="1.5"/>
             <rect x="42" y="61" width="27" height="53" rx="6" fill="${HOME_STYLE.lavender.light}" stroke="${HOME_STYLE.lavender.trim}" stroke-width="1.5"/>
             ${pastelKnob(33.5, 88, 2.7)}${pastelKnob(46.5, 88, 2.7)}
             ${heart(23, 76, 3.8, HOME_STYLE.pink.mid, HOME_STYLE.pink.stroke)}${heart(57, 76, 3.8, HOME_STYLE.pink.mid, HOME_STYLE.pink.stroke)}`
      }`,
  // 120×68：棉花糖沙发（保留 rotation===3 背面 data-sofa-back="true"；柔化木脚边 + 靠背落影）
  sofa: ({ accent = HOME_STYLE.lavender.mid, rotation }) =>
    rotation === 3
      ? `<g data-sofa-back="true">
          ${boxShadow(8, 59, 104, 8, 4.5)}
          ${cabinetFeet(14, 96, 54, 10, 10, HOME_STYLE.wood.mid, HOME_STYLE.wood.stroke, 1.8)}
          <rect x="20" y="5" width="22" height="19" rx="7" transform="rotate(-10 31 15)" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.8"/>
          <rect x="78" y="5" width="22" height="19" rx="7" transform="rotate(10 89 15)" fill="${HOME_STYLE.gold.light}" stroke="${HOME_STYLE.gold.stroke}" stroke-width="1.8"/>
          <rect x="8" y="13" width="104" height="44" rx="15" fill="${accent}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2.2"/>
          <rect x="2" y="21" width="18" height="36" rx="9" fill="${accent}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2.2"/>
          <rect x="100" y="21" width="18" height="36" rx="9" fill="${accent}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2.2"/>
          <path d="M18 19 Q60 14 102 19" fill="none" stroke="${HOME_STYLE.white}" stroke-width="2.6" stroke-linecap="round" opacity="0.72"/>
          <path d="M22 25 V49 M98 25 V49" fill="none" stroke="${HOME_STYLE.white}" stroke-width="1.6" stroke-linecap="round" opacity="0.45"/>
          <path d="M10 52 H110" fill="none" stroke="${HOME_STYLE.lavender.cast}" stroke-width="4"/>
          ${star(60, 38, 6.2, HOME_STYLE.gold.fill)}
          ${star(44, 35, 3, HOME_STYLE.white, 0.9)}
          ${star(76, 41, 3, HOME_STYLE.white, 0.9)}
        </g>`
      : `${boxShadow(8, 59, 104, 8, 4.5)}
      ${cabinetFeet(14, 97, 56, 9, 9, HOME_STYLE.wood.mid, HOME_STYLE.wood.stroke, 1.8)}
      <rect x="14" y="8" width="92" height="32" rx="14" fill="${accent}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2.2"/>
      <path d="M22 14 Q60 10 98 14" fill="none" stroke="${HOME_STYLE.white}" stroke-width="2.2" stroke-linecap="round" opacity="0.65"/>
      <rect x="6" y="32" width="108" height="26" rx="11" fill="${accent}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2.2"/>
      <rect x="16" y="32" width="88" height="4.5" rx="2" fill="${HOME_STYLE.lavender.cast}" pointer-events="none"/>
      <path d="M60 36 V55" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.5" opacity="0.5"/>
      <rect x="2" y="22" width="20" height="36" rx="9" fill="${accent}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2.2"/>
      <rect x="98" y="22" width="20" height="36" rx="9" fill="${accent}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2.2"/>
      <g>
        <rect x="24" y="17" width="21" height="19" rx="6" transform="rotate(-12 34 27)" fill="${HOME_STYLE.gold.light}" stroke="${HOME_STYLE.gold.stroke}" stroke-width="1.6"/>
        <rect x="75" y="17" width="21" height="19" rx="6" transform="rotate(12 85 27)" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.6"/>
        ${star(34.5, 26.5, 4.2, HOME_STYLE.pink.mid)}
        ${heart(85.5, 26.5, 4, HOME_STYLE.pink.mid)}
      </g>`,
  // 80×118：绘本书架（V3 样板纠偏：去深棕木边与碎线，用真 3/4 顶板 + 内凹书格背影 + 大块面糖果书 + 薰衣草底抽屉）
  bookshelf: () => `
      ${boxShadow(6, 108, 68, 9, 4.5)}
      ${cabinetFeet(11, 60, 106, 9, 8, HOME_STYLE.gold.mid, HOME_STYLE.gold.deep, 1.7)}
      <rect x="6" y="14" width="68" height="94" rx="11" fill="${HOME_STYLE.wood.fill}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="2.2"/>
      ${topDeck(2, 2, 76, 14, { topFill: HOME_STYLE.cream, lipFill: HOME_STYLE.wood.mid, stroke: HOME_STYLE.wood.stroke, castFill: HOME_STYLE.wood.cast, castH: 4.5, rx: 6, strokeWidth: 2.1, bodyInset: 5 })}
      <!-- 上层内凹书格（糖果大本绘本，大块面高辨识） -->
      ${recessedCubby(12, 21, 56, 27, { fill: HOME_STYLE.pink.soft, stroke: HOME_STYLE.wood.stroke, castFill: HOME_STYLE.pink.cast, ledgeFill: HOME_STYLE.wood.light, rx: 5, shadowH: 5.5, ledgeH: 3.8 })}
      <rect x="16" y="25" width="11" height="21" rx="3" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.7"/>
      <rect x="29" y="28" width="11" height="18" rx="3" fill="${HOME_STYLE.sky.mid}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="1.7"/>
      <rect x="42" y="24" width="11" height="22" rx="3" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.7"/>
      ${star(60, 35.5, 4.2, HOME_STYLE.gold.fill)}
      <!-- 中层内凹书格（书本 + 可爱糖果圆盘摆件） -->
      ${recessedCubby(12, 53, 56, 26, { fill: HOME_STYLE.sky.soft, stroke: HOME_STYLE.wood.stroke, castFill: HOME_STYLE.sky.cast, ledgeFill: HOME_STYLE.wood.light, rx: 5, shadowH: 5.5, ledgeH: 3.8 })}
      <rect x="16" y="57" width="11" height="20" rx="3" fill="${HOME_STYLE.mint.mid}" stroke="${HOME_STYLE.mint.stroke}" stroke-width="1.7"/>
      <rect x="29" y="55" width="11" height="22" rx="3" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.7"/>
      <circle cx="56" cy="66" r="7" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.7"/>
      <circle cx="56" cy="66" r="2.6" fill="${HOME_STYLE.gold.fill}"/>
      <!-- 底部薰衣草圆角大抽屉 -->
      <rect x="12" y="84" width="56" height="18" rx="6.5" fill="${HOME_STYLE.lavender.fill}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.9"/>
      <rect x="14" y="85.5" width="52" height="3.5" rx="1.8" fill="${HOME_STYLE.lavender.soft}"/>
      ${pastelKnob(40, 93, 2.8)}`,
  // 80×50：彩虹挂画（墙面轻落影 + 画框内凹影）
  painting: () => `
      ${boxShadow(4, 6, 74, 44, 8, HOME_STYLE.shadow)}
      <rect x="2" y="2" width="76" height="45" rx="9" fill="${HOME_STYLE.gold.mid}" stroke="${HOME_STYLE.gold.deep}" stroke-width="2.1"/>
      <rect x="7" y="7" width="66" height="35" rx="5" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.gold.stroke}" stroke-width="1.2"/>
      <rect x="10" y="10" width="60" height="29" rx="3.5" fill="${HOME_STYLE.sky.light}"/>
      <rect x="10" y="10" width="60" height="4" rx="2" fill="${HOME_STYLE.sky.cast}" pointer-events="none"/>
      <path d="M16 37 Q40 4 64 37" stroke="${HOME_STYLE.pink.mid}" stroke-width="3.6" fill="none" stroke-linecap="round"/>
      <path d="M20.5 37 Q40 11 59.5 37" stroke="${HOME_STYLE.gold.fill}" stroke-width="3.6" fill="none" stroke-linecap="round"/>
      <path d="M25 37 Q40 18 55 37" stroke="${HOME_STYLE.leaf.fill}" stroke-width="3.6" fill="none" stroke-linecap="round"/>
      <path d="M29.5 37 Q40 24.5 50.5 37" stroke="${HOME_STYLE.sky.mid}" stroke-width="3.2" fill="none" stroke-linecap="round"/>
      <path d="M14 37 Q12 31 18 30 Q21 25 27 29 Q33 30 31 37 Z" fill="${HOME_STYLE.white}" stroke="${HOME_STYLE.sky.fill}" stroke-width="1.2"/>
      <path d="M49 37 Q47 31 53 30 Q57 25 62 29 Q68 31 65 37 Z" fill="${HOME_STYLE.white}" stroke="${HOME_STYLE.sky.fill}" stroke-width="1.2"/>
      ${star(61, 15.5, 3.6, HOME_STYLE.gold.fill)}${star(18, 17, 2.5, HOME_STYLE.white)}`,
  // 44×46：猫咪挂钟（严格保留 data-clock-hour/min/sec="1"）
  clock: () => {
    const now = new Date();
    const hDeg = (((now.getHours() % 12) + now.getMinutes() / 60) * 30).toFixed(1);
    const mDeg = ((now.getMinutes() + now.getSeconds() / 60) * 6).toFixed(1);
    const sDeg = (now.getSeconds() * 6).toFixed(1);
    return `
      ${groundShadow(22, 30, 19, 16, HOME_STYLE.shadow)}
      <path d="M10 18 L6 4 L19 11 Z" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.8" stroke-linejoin="round"/>
      <path d="M34 18 L38 4 L25 11 Z" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.8" stroke-linejoin="round"/>
      <circle cx="22" cy="27" r="19" fill="${HOME_STYLE.white}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="2.3"/>
      <circle cx="22" cy="27" r="16" fill="none" stroke="${HOME_STYLE.pink.light}" stroke-width="2"/>
      <line x1="22" y1="10" x2="22" y2="13" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.6" stroke-linecap="round"/>
      <line x1="39" y1="27" x2="36" y2="27" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.6" stroke-linecap="round"/>
      <line x1="22" y1="44" x2="22" y2="41" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.6" stroke-linecap="round"/>
      <line x1="5" y1="27" x2="8" y2="27" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.6" stroke-linecap="round"/>
      <circle cx="15" cy="24" r="1.4" fill="${HOME_STYLE.pink.mid}"/><circle cx="29" cy="24" r="1.4" fill="${HOME_STYLE.pink.mid}"/>
      <line data-clock-hour="1" x1="22" y1="27" x2="22" y2="17" stroke="${HOME_STYLE.ink}" stroke-width="2.4" stroke-linecap="round" transform="rotate(${hDeg} 22 27)"/>
      <line data-clock-min="1" x1="22" y1="27" x2="22" y2="13" stroke="${HOME_STYLE.ink}" stroke-width="1.8" stroke-linecap="round" transform="rotate(${mDeg} 22 27)"/>
      <line data-clock-sec="1" x1="22" y1="29" x2="22" y2="12" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.1" stroke-linecap="round" transform="rotate(${sDeg} 22 27)"/>
      <circle cx="22" cy="27" r="2.2" fill="${HOME_STYLE.pink.stroke}"/>`;
  },
  // 80×40：云朵置物架（3/4 宽搁板台面 + 托架 + 墙下落影）
  wallshelf: () => `
      ${boxShadow(5, 31, 70, 6, 3, HOME_STYLE.shadow)}
      <rect x="13" y="30" width="6" height="8" rx="3" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.4"/>
      <rect x="61" y="30" width="6" height="8" rx="3" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.4"/>
      ${topDeck(2, 22, 76, 10, { topFill: HOME_STYLE.cream, lipFill: HOME_STYLE.wood.mid, stroke: HOME_STYLE.wood.stroke, castFill: HOME_STYLE.wood.cast, castH: 3.5, rx: 4.5, strokeWidth: 1.9, bodyInset: 6 })}
      <path d="M12 24 L13 15 H23 L24 24 Z" fill="${HOME_STYLE.wood.fill}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.5" stroke-linejoin="round"/>
      <path d="M18 15 V10" stroke="${HOME_STYLE.mint.stroke}" stroke-width="1.8" stroke-linecap="round"/>
      ${petalBlossom(18, 8.5, 4.4, HOME_STYLE.pink.mid, HOME_STYLE.pink.stroke)}
      <rect x="38" y="21" width="10" height="3.5" rx="1.5" fill="${HOME_STYLE.gold.mid}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.2"/>
      ${star(43, 14.5, 6.2, HOME_STYLE.gold.fill)}
      <rect x="54" y="19" width="19" height="5.5" rx="2" fill="${HOME_STYLE.sky.mid}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="1.3"/>
      <rect x="56" y="13.5" width="15" height="5.5" rx="2" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.3"/>`,
  teddy: () => teddyArtwork(),
  // 44×60：小花盆栽（柔蜜木盆 + 3/4 盆沿落影）
  plant: () => `
      ${groundShadow(22, 57, 13, 3.2, HOME_STYLE.shadowDeep)}
      <path d="M22 36 C16 30, 8 24, 10 15 C16 14, 21 22, 22 36 Z" fill="${HOME_STYLE.leaf.fill}" stroke="${HOME_STYLE.mint.stroke}" stroke-width="1.6" stroke-linejoin="round"/>
      <path d="M22 36 C28 30, 36 23, 34 14 C28 13, 23 21, 22 36 Z" fill="${HOME_STYLE.leaf.mid}" stroke="${HOME_STYLE.mint.stroke}" stroke-width="1.6" stroke-linejoin="round"/>
      <path d="M22 36 C14 35, 7 32, 8 25 C14 24, 19 29, 22 36 Z" fill="${HOME_STYLE.leaf.mid}" stroke="${HOME_STYLE.mint.stroke}" stroke-width="1.5" stroke-linejoin="round"/>
      <path d="M22 35 V14 M22 25 L31 19" fill="none" stroke="${HOME_STYLE.leaf.deep}" stroke-width="1.8" stroke-linecap="round"/>
      ${petalBlossom(22, 12, 6.2, HOME_STYLE.pink.mid, HOME_STYLE.pink.stroke, HOME_STYLE.gold.fill)}
      <circle cx="31.5" cy="18.5" r="3" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.2"/>
      <path d="M11 39 H33 L30 56 Q22 59 14 56 Z" fill="${HOME_STYLE.wood.fill}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.9" stroke-linejoin="round"/>
      <rect x="11.5" y="40" width="21" height="3.5" fill="${HOME_STYLE.wood.cast}" pointer-events="none"/>
      <rect x="8.5" y="34" width="27" height="6.8" rx="3.4" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.8"/>
      <line x1="12" y1="36.2" x2="32" y2="36.2" stroke="${HOME_STYLE.cream}" stroke-width="1.4" stroke-linecap="round" opacity="0.8"/>
      ${heart(22, 49.5, 3, HOME_STYLE.pink.mid, HOME_STYLE.pink.stroke)}`,
  // 80×108：梦幻梳妆台（3/4 宽桌面 + 桌檐落影 + 内凹抽屉 + 接地影，保留 mirrorGlass）
  vanity: () => `
      ${boxShadow(7, 99, 66, 8, 4.5)}
      <ellipse cx="40" cy="30" rx="22" ry="26" fill="${HOME_STYLE.gold.mid}" stroke="${HOME_STYLE.gold.deep}" stroke-width="2.1"/>
      <ellipse cx="40" cy="30" rx="18" ry="22" fill="${HOME_STYLE.sky.light}" stroke="${HOME_STYLE.sky.trim}" stroke-width="1.3"/>${mirrorGlass(40, 30, 17, 21, 105)}
      <path d="M30 20 C34 12, 44 12, 48 18" stroke="${HOME_STYLE.white}" stroke-width="2.8" fill="none" stroke-linecap="round" opacity="0.82"/>
      <!-- 梳妆台腿与桌裙 -->
      <path d="M10 68 L12 104 Q16 106 20 104 L22 68 M58 68 L60 104 Q64 106 68 104 L70 68" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="2" stroke-linejoin="round"/>
      <rect x="8" y="68" width="64" height="22" rx="6" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="2"/>
      <!-- 3/4 宽梳妆桌面 + 台檐落影 -->
      ${topDeck(3, 55, 74, 15, { topFill: HOME_STYLE.cream, lipFill: HOME_STYLE.pink.light, stroke: HOME_STYLE.pink.stroke, castFill: HOME_STYLE.pink.cast, castH: 4.5, rx: 6, strokeWidth: 2, bodyInset: 6 })}
      <!-- 桌面上的香水瓶与首饰盒（带接触影） -->
      <ellipse cx="22" cy="62" rx="6" ry="2" fill="${HOME_STYLE.pink.cast}" pointer-events="none"/>
      <rect x="18" y="49" width="8" height="12" rx="3" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.4"/>
      <circle cx="22" cy="47.5" r="2.2" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1"/>
      <ellipse cx="58" cy="62" rx="7" ry="2" fill="${HOME_STYLE.pink.cast}" pointer-events="none"/>
      <rect x="52" y="52" width="12" height="9" rx="3" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.4"/>
      <!-- 中央抽屉 -->
      <rect x="24" y="75" width="32" height="12" rx="4.5" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.5"/>
      ${pastelKnob(40, 81, 2.5)}`,
  // 80×56：玩具箱（3/4 盖板落影 + 接地影 + 开盖内腔进深）
  toybox: ({ state }) => `
      ${boxShadow(5, 48, 70, 7, 4)}
      ${
        state?.open
          ? `<path d="M8 22 L12 6 Q40 2 68 6 L72 22 Z" fill="${HOME_STYLE.sky.light}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="2" stroke-linejoin="round"/>
             <rect x="8" y="18" width="64" height="10" rx="4" fill="${HOME_STYLE.sky.cast}"/>
             <circle cx="25" cy="20" r="6.5" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.5"/>
             <rect x="36" y="11" width="11" height="11" rx="2.5" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.4"/>
             <circle cx="57" cy="19" r="5.5" fill="${HOME_STYLE.mint.mid}" stroke="${HOME_STYLE.mint.stroke}" stroke-width="1.5"/>`
          : ''
      }
      <rect x="5" y="21" width="70" height="31" rx="8" fill="${HOME_STYLE.sky.fill}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="2.2"/>
      ${
        state?.open
          ? `<rect x="7" y="22" width="66" height="4" fill="${HOME_STYLE.sky.cast}" pointer-events="none"/>`
          : topDeck(2, 11, 76, 12, { topFill: HOME_STYLE.sky.soft, lipFill: HOME_STYLE.sky.light, stroke: HOME_STYLE.sky.stroke, castFill: HOME_STYLE.sky.cast, castH: 4, rx: 5.5, strokeWidth: 2.1, bodyInset: 4 })
      }
      <rect x="16" y="29" width="48" height="16" rx="5.5" fill="${HOME_STYLE.sky.soft}" stroke="${HOME_STYLE.sky.mid}" stroke-width="1.4"/>
      ${star(40, 37, 6.2, HOME_STYLE.gold.fill)}`,
  // 80×42：宠物小窝（柔和蜜木边 + 3/4 厚围边与软垫凹窝）
  petbed: ({ accent = HOME_STYLE.pink.mid }) => `
      ${groundShadow(40, 38, 36, 4.5, HOME_STYLE.shadowDeep)}
      <path d="M5 25 C5 7, 75 7, 75 25" fill="${HOME_STYLE.wood.fill}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="2.1"/>
      ${plushCushion(40, 24, 37, 12.5, { topFill: HOME_STYLE.wood.mid, rimFill: HOME_STYLE.wood.shade, stroke: HOME_STYLE.wood.stroke, thickness: 3.2, strokeWidth: 2 })}
      <ellipse cx="40" cy="25" rx="28" ry="8.5" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.3"/>
      <path d="M14 23 Q40 16 66 23" fill="none" stroke="${HOME_STYLE.wood.cast}" stroke-width="3" pointer-events="none"/>
      ${heart(40, 26, 4.5, accent, HOME_STYLE.pink.stroke)}`,
  // 40×56：月亮小夜灯（接地影 + 3/4 底座）
  nightlight: ({ state }) => `
      ${state?.on ? '<circle cx="20" cy="22" r="18" fill="rgba(254,243,199,0.62)" pointer-events="none"/>' : ''}
      ${groundShadow(20, 52.5, 13, 3.2, HOME_STYLE.shadowDeep)}
      ${plushCushion(20, 48, 12, 3.6, { topFill: HOME_STYLE.gold.fill, rimFill: HOME_STYLE.gold.mid, stroke: HOME_STYLE.gold.deep, thickness: 2.5, strokeWidth: 1.5 })}
      <rect x="15" y="39" width="10" height="9" rx="3" fill="${HOME_STYLE.gold.mid}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.5"/>
      <path d="M24 5 C12 7, 8 24, 18 35 C22 39, 30 39, 34 35 C24 37, 16 26, 18 16 C19 11, 21 7, 24 5 Z" fill="${state?.on ? HOME_STYLE.gold.light : HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.9" stroke-linejoin="round"/>
      ${star(26, 16, 3.2, HOME_STYLE.pink.mid)}`,
  // 40×28：下午茶茶具（3/4 托盘 + 茶壶茶杯投影）
  teaset: () => `
      ${groundShadow(20, 25, 17, 3, HOME_STYLE.shadowDeep)}
      <ellipse cx="20" cy="23" rx="17" ry="4.5" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.5"/>
      <ellipse cx="16" cy="16" rx="9.5" ry="7.2" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.6"/>
      <path d="M7 15 L2.5 11" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2.2" stroke-linecap="round"/>
      <path d="M23 14 C28 14, 28 20, 23 19" fill="none" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.5"/>
      <ellipse cx="16" cy="9" rx="4.2" ry="2.2" fill="${HOME_STYLE.lavender.fill}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.2"/>
      <circle cx="16" cy="6.2" r="1.7" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1"/>
      <path d="M28 17 H37 L35.5 23.5 H29.5 Z" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.3" stroke-linejoin="round"/>
      <path d="M21 12 Q24 8 22 5 M32 13 Q35 9 33 6" stroke="${HOME_STYLE.lavender.mid}" stroke-width="1.2" fill="none" stroke-linecap="round"/>`,
  // 40×50：花园花瓶（接地影 + 3/4 瓶口 + 五瓣糖果花）
  flower: ({ accent = HOME_STYLE.pink.mid }) => `
      ${groundShadow(20, 47, 11, 2.8, HOME_STYLE.shadowDeep)}
      <path d="M20 29 L12 15 M20 29 V10 M20 29 L28 15" stroke="${HOME_STYLE.leaf.deep}" stroke-width="2" stroke-linecap="round"/>
      ${petalBlossom(11, 14, 4.5, accent, HOME_STYLE.pink.stroke)}
      ${petalBlossom(20, 9.5, 4.8, HOME_STYLE.white, HOME_STYLE.lavender.mid)}
      ${petalBlossom(29, 14, 4.5, accent, HOME_STYLE.pink.stroke)}
      <path d="M13 26 C9 37, 11 46, 20 46 C29 46, 31 37, 27 26 Z" fill="${HOME_STYLE.sky.fill}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="1.9" stroke-linejoin="round"/>
      <ellipse cx="20" cy="26" rx="7.2" ry="2.8" fill="${HOME_STYLE.sky.light}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="1.6"/>
      ${glassSheen(15, 32, 17, 41, 2, 0.78)}`,
  // 40×32：八音盒（3/4 盒盖进深 + 接地影）
  musicbox: ({ state }) => `
      ${boxShadow(4, 26, 32, 5, 3)}
      <path d="M5 14 L8 3 H32 L35 14 Z" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.8" stroke-linejoin="round"/>
      <rect x="8" y="5" width="24" height="8" rx="2.5" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.pink.trim}" stroke-width="1"/>
      ${star(20, 9, 3.4, HOME_STYLE.gold.fill)}
      <rect x="4" y="13" width="32" height="15" rx="4.5" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.8"/>
      <rect x="6" y="14" width="28" height="3" fill="${HOME_STYLE.pink.cast}" pointer-events="none"/>
      ${state?.playing ? `<circle cx="32" cy="6" r="1.8" fill="${HOME_STYLE.lavender.stroke}"/><path d="M33.8 6 L33.8 0.5" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.2"/><circle cx="8" cy="8" r="1.8" fill="${HOME_STYLE.lavender.stroke}"/><path d="M9.8 8 L9.8 2.5" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.2"/>` : ''}
      ${pastelKnob(20, 21, 2.2)}`,
  // 46×100：穿衣镜（接地影 + 暖金镜框，保留 mirrorGlass）
  mirror: () => `
      ${groundShadow(23, 96.5, 16, 3.5, HOME_STYLE.shadowDeep)}
      <path d="M12 96 L23 72 L34 96" fill="none" stroke="${HOME_STYLE.gold.deep}" stroke-width="2.6" stroke-linecap="round"/>
      <ellipse cx="23" cy="43" rx="20" ry="38" fill="${HOME_STYLE.gold.mid}" stroke="${HOME_STYLE.gold.deep}" stroke-width="2.1"/>
      <ellipse cx="23" cy="43" rx="16" ry="34" fill="${HOME_STYLE.sky.light}" stroke="${HOME_STYLE.sky.trim}" stroke-width="1.3"/>${mirrorGlass(23, 43, 15, 33, 97)}
      <path d="M14 28 C18 18, 28 16, 32 22" stroke="${HOME_STYLE.white}" stroke-width="3" fill="none" stroke-linecap="round" opacity="0.82"/>
      <circle cx="23" cy="4.5" r="3.4" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.4"/>`,
  // 80×78：小斗柜（3/4 奶油顶板 + 台檐落影 + 圆润抽屉与柜脚）
  dresser: ({ state }) => `
      ${boxShadow(6, 70, 68, 7.5, 4)}
      ${cabinetFeet(10, 61, 68, 9, 7, HOME_STYLE.pink.trim, HOME_STYLE.pink.stroke, 1.7)}
      <rect x="5" y="13" width="70" height="58" rx="9" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="2.2"/>
      ${topDeck(2, 3, 76, 12, { topFill: HOME_STYLE.cream, lipFill: HOME_STYLE.pink.light, stroke: HOME_STYLE.pink.stroke, castFill: HOME_STYLE.pink.cast, castH: 4, rx: 5.5, strokeWidth: 2, bodyInset: 4 })}
      <rect x="11" y="19" width="58" height="14" rx="4.5" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.4"/>${pastelKnob(40, 26, 2.4)}
      <rect x="11" y="36" width="58" height="14" rx="4.5" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.4"/>${pastelKnob(40, 43, 2.4)}
      ${
        state?.open
          ? `<path d="M13 53 H67 L63 75 H17 Z" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.6" stroke-linejoin="round"/><rect x="20" y="56" width="18" height="12" rx="3" fill="${HOME_STYLE.lavender.fill}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.2"/><rect x="42" y="58" width="14" height="10" rx="3" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.2"/>${pastelKnob(40, 69, 2.2)}`
          : `<rect x="11" y="53" width="58" height="14" rx="4.5" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.4"/>${pastelKnob(40, 60, 2.4)}`
      }
      ${heart(18, 26, 2.8, HOME_STYLE.pink.mid)}${star(62, 43, 3.2, HOME_STYLE.gold.mid)}`,
  // 40×24：草莓坐垫（3/4 厚度软垫 + 接地影）
  cushion: ({ accent = HOME_STYLE.pink.mid }) => `
      ${groundShadow(20, 20.5, 18.5, 3.5, HOME_STYLE.shadowDeep)}
      ${plushCushion(20, 10.5, 18.5, 8.8, { topFill: accent, rimFill: HOME_STYLE.pink.shade, stroke: HOME_STYLE.pink.stroke, thickness: 3.4, strokeWidth: 1.9 })}
      <ellipse cx="20" cy="10" rx="13" ry="5.5" fill="none" stroke="${HOME_STYLE.pink.light}" stroke-width="1.4"/>
      <ellipse cx="12" cy="10" rx="1.1" ry="1.6" fill="${HOME_STYLE.gold.fill}"/><ellipse cx="20" cy="13.5" rx="1.1" ry="1.6" fill="${HOME_STYLE.gold.fill}"/><ellipse cx="28" cy="10" rx="1.1" ry="1.6" fill="${HOME_STYLE.gold.fill}"/><ellipse cx="20" cy="7" rx="1.1" ry="1.6" fill="${HOME_STYLE.gold.fill}"/>`,
  counter: () => `
      <rect x="10" y="30" width="100" height="36" rx="4" fill="#FDE68A" stroke="#D97706" stroke-width="2"/>
      <path d="M30 30 L30 66 M50 30 L50 66 M70 30 L70 66 M90 30 L90 66" stroke="#FCA5A5" stroke-width="8" opacity="0.5"/>
      <ellipse cx="60" cy="48" rx="10" ry="9" fill="#F9A8D4" stroke="#DB2777" stroke-width="1.6"/><ellipse cx="60" cy="48" rx="3.8" ry="3.4" fill="#FDE68A" stroke="#DB2777" stroke-width="1.2"/>
      <path d="M22 22 L22 12 L32 10 L32 22 Z" fill="#FFFBEB" stroke="#F59E0B" stroke-width="1.4"/><path d="M22 15 L32 13" stroke="#FDA4AF" stroke-width="2.4"/><path d="M26 10 C23 8, 26 5, 27 4" stroke="#F43F5E" stroke-width="3" stroke-linecap="round"/>
      <path d="M84 22 L84 13 L96 13 L96 22 Z" fill="#FDE2C8" stroke="#B45309" stroke-width="1.4"/><path d="M88 14 L90 6" stroke="#EC4899" stroke-width="2" stroke-linecap="round"/>
      <rect x="2" y="22" width="116" height="12" rx="6" fill="#FFF7ED" stroke="#D97706" stroke-width="2"/>`,
  btable: () => `
      <path d="M10 34 L14 67 L22 67 L24 38 M56 38 L58 67 L66 67 L70 34" fill="${WOOD}" stroke="#D97706" stroke-width="2" stroke-linejoin="round"/>
      <ellipse cx="40" cy="32" rx="36" ry="13" fill="#FFF7FA" stroke="#F9A8D4" stroke-width="2.2"/>
      <g fill="#FBCFE8"><circle cx="22" cy="31" r="2.4"/><circle cx="34" cy="28" r="2.4"/><circle cx="46" cy="31" r="2.4"/><circle cx="58" cy="33" r="2.4"/><circle cx="28" cy="36" r="2.4"/><circle cx="52" cy="38" r="2.4"/><circle cx="40" cy="38" r="2.4"/></g>
      <ellipse cx="40" cy="29" rx="10" ry="3.4" fill="#fff" stroke="#C084FC" stroke-width="1"/>
      <path d="M33 21 L47 21 L45 28 L35 28 Z" fill="#E9D5FF" stroke="#7E22CE" stroke-width="1.4"/>
      <path d="M47 22 C51 22, 51 26, 47 26" fill="none" stroke="#7E22CE" stroke-width="1.4"/>`,
  sign: () => `
      <path d="M20 0 L24 16 M100 0 L96 16" stroke="#B45309" stroke-width="2.2" stroke-linecap="round"/>
      <rect x="4" y="14" width="112" height="42" rx="12" fill="#FF8AC2" stroke="#DB2777" stroke-width="2.6"/>
      <ellipse cx="30" cy="35" rx="13" ry="11" fill="#FDE68A" stroke="#D97706" stroke-width="1.6"/>
      <path d="M18 32 C24 24, 36 24, 42 32" stroke="#F472B6" stroke-width="3.4" fill="none" stroke-linecap="round"/>
      <ellipse cx="30" cy="35" rx="4.6" ry="3.8" fill="#FF8AC2" stroke="#DB2777" stroke-width="1"/>
      <path d="M22 30 L24 31 M30 27 L31 29 M37 31 L35 32" stroke="#A78BFA" stroke-width="1.4" stroke-linecap="round"/>
      ${star(66, 35, 6, '#FDE047')}${heart(86, 35, 6.5, '#FFFFFF')}${star(106, 35, 6, '#FDE047')}`,
  menu: () => `
      <path d="M6 58 L14 6 L26 6 L34 58 Z" fill="#FFF7ED" stroke="#B45309" stroke-width="2" stroke-linejoin="round"/>
      ${miniCupcake(20, 24, 0.9)}
      <path d="M16 31 L24 31 M17 35 L23 35 M17 39 L22 39" stroke="#C4B5FD" stroke-width="1.3" stroke-linecap="round"/>
      <path d="M16 46 L24 46 M17 50 L23 50" stroke="#F9A8D4" stroke-width="1.3" stroke-linecap="round"/>`,
  displayshelf: () => `
      <rect x="6" y="4" width="68" height="104" rx="6" fill="#FBCFE8" stroke="#F472B6" stroke-width="2.2"/>
      <rect x="12" y="10" width="56" height="92" rx="3" fill="#F0F9FF" stroke="#BAE6FD" stroke-width="1.2"/>
      ${miniCupcake(24, 30, 0.85)}${miniDonut(50, 30, 0.8)}
      <rect x="12" y="38" width="56" height="5" fill="#F472B6"/>
      <path d="M20 68 L20 58 L32 52 L32 68 Z" fill="#FFFBEB" stroke="#F59E0B" stroke-width="1.2"/><path d="M20 60 L32 54" stroke="#FDA4AF" stroke-width="2.4"/><path d="M26 52 C23 50, 26 47, 27 46" stroke="#F43F5E" stroke-width="2.6" stroke-linecap="round"/>
      <circle cx="50" cy="61" r="6" fill="#FDE68A" stroke="#D97706" stroke-width="1.2"/><circle cx="48" cy="59" r="1" fill="#B45309"/><circle cx="52" cy="62" r="1" fill="#B45309"/>
      <rect x="12" y="72" width="56" height="5" fill="#F472B6"/>
      ${miniDonut(26, 92, 0.85)}${miniCupcake(50, 100, 0.8)}
      <path d="M16 92 L56 14" stroke="rgba(255,255,255,0.55)" stroke-width="4"/>`,
  oven: ({ state }) => `
      <rect x="6" y="6" width="68" height="78" rx="8" fill="#DDD6FE" stroke="#8B5CF6" stroke-width="2.2"/>
      <circle cx="18" cy="16" r="3.4" fill="#fff" stroke="#7C3AED" stroke-width="1.4"/><circle cx="30" cy="16" r="3.4" fill="#fff" stroke="#7C3AED" stroke-width="1.4"/>
      <rect x="44" y="13" width="24" height="6" rx="3" fill="#A78BFA"/>
      <rect x="14" y="26" width="52" height="34" rx="6" fill="#312E81" stroke="#7C3AED" stroke-width="2"/>
      <rect x="18" y="30" width="44" height="26" rx="4" fill="${state?.bake ? '#FEF08A' : '#FDE68A'}" opacity="${state?.bake ? 1 : 0.8}"/>
      <ellipse cx="40" cy="47" rx="13" ry="6" fill="#FDBA74" stroke="#D97706" stroke-width="1.2"/><path d="M33 45 Q40 40 47 45" stroke="#FCD34D" stroke-width="2" fill="none"/>
      <rect x="14" y="66" width="52" height="6" rx="3" fill="#A78BFA"/>
      <rect x="12" y="84" width="8" height="6" rx="2" fill="#7C3AED"/><rect x="60" y="84" width="8" height="6" rx="2" fill="#7C3AED"/>`,
  // ───────── P1 新家具（小屋三件同步升级 V3 3/4 立体；烘焙专属 dessert_case 保留不动） ─────────
  // 80×106：落地鲜花架（3/4 搁板厚沿 + 落影 + 五瓣糖果花 + 柔和蜜木花盆）
  flower_stand: ({ state }) => {
    const open = !!state?.bloom;
    const pot = (x: number, y: number, color: string, petalStroke: string) =>
      `<path d="M${x} ${y - 8} V${y - 20} M${x - 2} ${y - 10} L${x - 8} ${y - 14} M${x + 2} ${y - 12} L${x + 8} ${y - 16}" fill="none" stroke="${HOME_STYLE.leaf.deep}" stroke-width="1.8" stroke-linecap="round"/>` +
      (open
        ? petalBlossom(x, y - 21, 5.4, color, petalStroke)
        : `<ellipse cx="${x}" cy="${y - 20}" rx="3.8" ry="5.2" fill="${HOME_STYLE.mint.fill}" stroke="${HOME_STYLE.mint.stroke}" stroke-width="1.4"/>`) +
      `<path d="M${x - 8.5} ${y - 9.5} H${x + 8.5} L${x + 6.5} ${y} H${x - 6.5} Z" fill="${HOME_STYLE.wood.fill}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.6" stroke-linejoin="round"/>` +
      `<rect x="${x - 9.5}" y="${y - 12}" width="19" height="3.8" rx="1.9" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.4"/>`;
    return `
      ${boxShadow(3, 98, 74, 7.5, 4)}
      <rect x="8" y="14" width="6" height="86" rx="3" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.9"/>
      <rect x="66" y="14" width="6" height="86" rx="3" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.9"/>
      ${topDeck(4, 38, 72, 10, { topFill: HOME_STYLE.pink.soft, lipFill: HOME_STYLE.pink.fill, stroke: HOME_STYLE.pink.stroke, castFill: HOME_STYLE.pink.cast, castH: 4, rx: 4.5, strokeWidth: 1.9, bodyInset: 6 })}
      ${topDeck(4, 74, 72, 10, { topFill: HOME_STYLE.pink.soft, lipFill: HOME_STYLE.pink.fill, stroke: HOME_STYLE.pink.stroke, castFill: HOME_STYLE.pink.cast, castH: 4, rx: 4.5, strokeWidth: 1.9, bodyInset: 6 })}
      ${pot(23, 41, HOME_STYLE.pink.mid, HOME_STYLE.pink.stroke)}${pot(57, 41, HOME_STYLE.gold.fill, HOME_STYLE.gold.deep)}${pot(40, 77, HOME_STYLE.lavender.mid, HOME_STYLE.lavender.stroke)}
      <rect x="2" y="96" width="76" height="8" rx="4" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.9"/>
      <line x1="10" y1="98.5" x2="70" y2="98.5" stroke="${HOME_STYLE.pink.soft}" stroke-width="1.6" stroke-linecap="round"/>`;
  },
  // 84×96：星星小帐篷（立体顶盖分层 + 接地影 + 暖光门帘进深）
  star_tent: ({ state }) => `
      ${state?.on ? '<ellipse cx="42" cy="84" rx="40" ry="12" fill="rgba(254,243,199,0.62)" pointer-events="none"/>' : ''}
      ${groundShadow(42, 91, 39, 5.5, HOME_STYLE.shadowDeep)}
      <path d="M35 16 L30 3 M49 16 L54 3" stroke="${HOME_STYLE.wood.stroke}" stroke-width="2.8" stroke-linecap="round"/>
      <path d="M4 90 L42 8 L80 90 Z" fill="${HOME_STYLE.lavender.fill}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2.3" stroke-linejoin="round"/>
      <!-- 右侧柔和同色立体明暗面（无斜边但呈三角帐篷体积感） -->
      <path d="M42 8 L80 90 H54 L42 46 Z" fill="${HOME_STYLE.lavender.cast}" pointer-events="none"/>
      <path d="M19 58 H65 M27 40 H57 M34 24 H50" stroke="${HOME_STYLE.gold.fill}" stroke-width="3" stroke-linecap="round"/>
      ${star(42, 30, 5.5, HOME_STYLE.gold.fill)}${star(22, 74, 4, HOME_STYLE.white)}${star(62, 74, 4, HOME_STYLE.white)}
      <!-- 帐篷门洞 + 卷起帘边 -->
      <path d="M28 90 L42 50 L56 90 Z" fill="${state?.on ? HOME_STYLE.gold.light : '#7E22CE'}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.8" stroke-linejoin="round"/>
      <path d="M28 90 Q35 72 42 50 M56 90 Q49 72 42 50" fill="none" stroke="${HOME_STYLE.pink.fill}" stroke-width="2.2" stroke-linecap="round"/>
      ${heart(42, 81, 3.8, HOME_STYLE.pink.mid, HOME_STYLE.pink.stroke)}
      <rect x="3" y="88" width="78" height="6.5" rx="3.2" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.6"/>`,
  // 80×56：泡泡宠物浴盆（与卫生间经典大浴缸完全同源的 3/4 开口立体盆）
  pet_tub: ({ state }) => `
      ${groundShadow(40, 51, 35, 5, HOME_STYLE.shadowDeep)}
      <path d="M72 26 V14 Q72 6 63 8" fill="none" stroke="${HOME_STYLE.gold.deep}" stroke-width="3.8" stroke-linecap="round"/>
      <path d="M72 26 V14 Q72 6 63 8" fill="none" stroke="${HOME_STYLE.gold.mid}" stroke-width="1.8" stroke-linecap="round"/>
      <path d="M6 24 L10 45 Q12 52 22 52 H58 Q68 52 70 45 L74 24 Z" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="2.2" stroke-linejoin="round"/>
      <path d="M10 30 Q40 36 70 30" fill="none" stroke="${HOME_STYLE.sky.cast}" stroke-width="3.5" pointer-events="none"/>
      <ellipse cx="40" cy="24" rx="34" ry="9.5" fill="${HOME_STYLE.sky.fill}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="2.1"/>
      <ellipse cx="40" cy="24" rx="27" ry="6" fill="${HOME_STYLE.sky.light}"/>
      <path d="M16 37 C18 44, 24 47, 32 47" stroke="${HOME_STYLE.sky.light}" stroke-width="2.6" fill="none" stroke-linecap="round"/>
      ${star(56, 41, 3.2, HOME_STYLE.sky.mid)}
      ${cabinetFeet(14, 58, 49, 8, 5.5, HOME_STYLE.gold.mid, HOME_STYLE.gold.deep, 1.3)}
      ${
        state?.bubbles
          ? `<path d="M12 21 Q18 12 24 20 Q30 11 36 19 Q42 10 48 19 Q54 11 60 20 Q64 13 68 21" fill="${HOME_STYLE.white}" stroke="${HOME_STYLE.sky.light}" stroke-width="1.5"/>
             <circle cx="30" cy="12" r="4.2" fill="rgba(255,255,255,0.92)" stroke="${HOME_STYLE.sky.mid}" stroke-width="1.3"/><circle cx="43" cy="6" r="5.5" fill="rgba(255,255,255,0.92)" stroke="${HOME_STYLE.sky.mid}" stroke-width="1.3"/><circle cx="56" cy="11" r="3.6" fill="rgba(255,255,255,0.92)" stroke="${HOME_STYLE.sky.mid}" stroke-width="1.3"/><circle cx="20" cy="6" r="3" fill="rgba(255,255,255,0.92)" stroke="${HOME_STYLE.sky.mid}" stroke-width="1.3"/>
             <circle cx="41.8" cy="4.8" r="1.4" fill="${HOME_STYLE.white}"/><circle cx="29" cy="11" r="1.1" fill="${HOME_STYLE.white}"/>`
          : `<ellipse cx="30" cy="17" rx="8" ry="3.2" fill="${HOME_STYLE.white}" stroke="${HOME_STYLE.gold.light}" stroke-width="1.2"/><circle cx="30" cy="13" r="4.8" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.2"/><circle cx="31.5" cy="12" r="0.9" fill="${HOME_STYLE.ink}"/><path d="M34 13 L38 14 L34.5 15.5 Z" fill="#FB923C"/>`
      }`,
  // 玻璃甜品柜：两层玻璃柜，摆着蛋糕和甜甜圈。可以开灯
  dessert_case: ({ state }) => `
      <rect x="8" y="6" width="104" height="74" rx="8" fill="${state?.on ? 'rgba(254,240,138,0.6)' : 'rgba(224,242,254,0.75)'}" stroke="#38BDF8" stroke-width="2.4"/>
      <rect x="15" y="13" width="34" height="30" rx="3" fill="rgba(255,255,255,0.5)"/>
      <rect x="10" y="43" width="100" height="5" rx="2" fill="#FFFFFF" stroke="#F9A8D4" stroke-width="1"/>
      <g transform="translate(34 43)"><path d="M-10 -8 L10 -8 L9 0 L-9 0 Z" fill="#FFFBEB" stroke="#F59E0B" stroke-width="1"/><rect x="-9.6" y="-5" width="19.2" height="2.6" fill="#FDA4AF"/><path d="M-11 -8 Q-6 -12 0 -8 Q6 -12 11 -8 L10 -6 L-10 -6 Z" fill="#fff"/><circle cy="-11" r="2.2" fill="#F43F5E"/></g>
      ${miniDonut(62, 43, 0.85)}${miniCupcake(90, 43, 0.85)}
      ${miniCupcake(34, 79, 0.9)}${miniDonut(60, 79, 0.9)}
      <rect x="2" y="0" width="116" height="8" rx="4" fill="#FDE68A" stroke="#D97706" stroke-width="1.8"/>
      <rect x="2" y="79" width="116" height="9" rx="4" fill="#FBCFE8" stroke="#F472B6" stroke-width="1.8"/>`,
};

export function renderFurnitureSVG(def: FurnitureDef, options: FurnitureArtOptions = {}): string {
  const extra = P2_FURNITURE_ART[def.id]?.(options);
  const art = extra
    ? P2_NATIVE_ART_IDS.has(def.id)
      ? extra
      : `<g transform="scale(${def.artW / 80} ${def.artH / 80})">${extra}</g>`
    : ART[def.id]?.(options) ?? '';
  return `<svg width="${def.artW}" height="${def.artH}" viewBox="0 0 ${def.artW} ${def.artH}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${def.name}">${art}</svg>`;
}
