import { mirrorGlass } from '../mirrorGlass';
/**
 * 家具渲染器。每件家具在自己的 artW × artH 画布里绘制，锚点为「底边中心」，
 * 由 room.artTransform 负责摆到房间的正确位置。
 */
import type { FurnitureDef } from '../../core/types';
import { P2_FURNITURE_ART, P2_NATIVE_ART_IDS } from './furnitureExpansion';
import { groundShadow, heartMotif, HOME_STYLE, pastelKnob, petalBlossom, sparkle4 } from './homeStyle';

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
const WOOD_D = HOME_STYLE.wood.shade;

const star = sparkle4;
const heart = heartMotif;

function miniCupcake(x: number, y: number, s = 1): string {
  return `<g transform="translate(${x} ${y}) scale(${s})"><path d="M-6 0 L6 0 L4.5 8 L-4.5 8 Z" fill="#FBCFE8" stroke="#DB2777" stroke-width="1"/><path d="M-6.5 -0.5 C-6 -7, 0 -10, 0 -11 C0 -10, 6 -7, 6.5 -0.5 Z" fill="#E9D5FF" stroke="#9333EA" stroke-width="1"/><circle cy="-11" r="2" fill="#FB7185"/></g>`;
}

function miniDonut(x: number, y: number, s = 1): string {
  return `<g transform="translate(${x} ${y}) scale(${s})"><ellipse rx="9" ry="7" fill="#F9A8D4" stroke="#DB2777" stroke-width="1"/><ellipse rx="3.4" ry="2.6" fill="#FFF7ED" stroke="#DB2777" stroke-width="0.8"/><path d="M-6 -2 L-4 0 M0 -4 L2 -2 M4 1 L6 3" stroke="#A78BFA" stroke-width="1" stroke-linecap="round"/></g>`;
}

export const teddyArtwork = () => `
      ${groundShadow(20, 42.5, 11, 2.8)}
      <circle cx="12" cy="12" r="5.6" fill="#E2A264" stroke="#9A5B2C" stroke-width="1.6"/>
      <circle cx="28" cy="12" r="5.6" fill="#E2A264" stroke="#9A5B2C" stroke-width="1.6"/>
      <circle cx="12" cy="12" r="2.6" fill="#FFF3DB"/>
      <circle cx="28" cy="12" r="2.6" fill="#FFF3DB"/>
      <ellipse cx="20" cy="33" rx="10.5" ry="10" fill="#E2A264" stroke="#9A5B2C" stroke-width="1.7"/>
      <ellipse cx="20" cy="34" rx="5.8" ry="6" fill="#FFF3DB"/>
      <path d="M13 26.5 Q20 30.5 27 26.5" fill="none" stroke="${HOME_STYLE.pink.trim}" stroke-width="3" stroke-linecap="round"/>
      <circle cx="20" cy="19.5" r="11.2" fill="#E2A264" stroke="#9A5B2C" stroke-width="1.7"/>
      <ellipse cx="20" cy="22.8" rx="5" ry="3.8" fill="#FFF3DB"/>
      <circle cx="15.8" cy="17.8" r="1.6" fill="#4A2511"/><circle cx="24.2" cy="17.8" r="1.6" fill="#4A2511"/>
      <ellipse cx="20" cy="21.6" rx="2.1" ry="1.5" fill="#7C4321"/>
      <ellipse cx="13.5" cy="21.2" rx="2" ry="1.2" fill="${HOME_STYLE.pink.fill}" opacity="0.72"/>
      <ellipse cx="26.5" cy="21.2" rx="2" ry="1.2" fill="${HOME_STYLE.pink.fill}" opacity="0.72"/>`;

const ART: Record<string, (o: FurnitureArtOptions) => string> = {
  bed: ({ accent = HOME_STYLE.pink.mid, state }) => {
    const sleeping = !!state?.sleeping;
    const liveBed = !!state?.liveBed;
    return `
      <rect x="4" y="2" width="72" height="44" rx="14" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="2.2"/>
      <circle cx="12" cy="8" r="8" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="2.2"/>
      <circle cx="68" cy="8" r="8" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="2.2"/>
      ${star(40, 22, 7, HOME_STYLE.gold.fill)}
      <rect x="8" y="38" width="64" height="72" rx="10" fill="${HOME_STYLE.white}" stroke="${HOME_STYLE.pink.fill}" stroke-width="2"/>
      <ellipse cx="40" cy="50" rx="21" ry="9" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.lavender.mid}" stroke-width="1.8"/>
      ${
        liveBed
          ? ''
          : `${
              sleeping
                ? `<circle cx="40" cy="49" r="11" fill="#FFE2CE" stroke="#F5C2A8" stroke-width="1.2"/>
             <path d="M29 47 C29 34, 51 34, 51 47 C47 40, 33 40, 29 47 Z" fill="#FCD34D" stroke="#D97706" stroke-width="1"/>
             <path d="M34 51 Q36 53 38 51 M42 51 Q44 53 46 51" fill="none" stroke="#4A1D42" stroke-width="1.3" stroke-linecap="round"/>`
                : ''
            }
      <path d="M8 ${sleeping ? 58 : 64} Q16 ${sleeping ? 52 : 58} 24 ${sleeping ? 58 : 64} Q32 ${sleeping ? 52 : 58} 40 ${sleeping ? 58 : 64} Q48 ${sleeping ? 52 : 58} 56 ${sleeping ? 58 : 64} Q64 ${sleeping ? 52 : 58} 72 ${sleeping ? 58 : 64} L72 100 Q72 110 62 110 L18 110 Q8 110 8 100 Z" fill="${accent}" stroke="#FFFFFF" stroke-width="2"/>
      <circle cx="24" cy="82" r="2.4" fill="#FFFFFF" opacity="0.85"/><circle cx="44" cy="92" r="2.4" fill="#FFFFFF" opacity="0.85"/><circle cx="58" cy="78" r="2.4" fill="#FFFFFF" opacity="0.85"/><circle cx="34" cy="100" r="2" fill="#FFFFFF" opacity="0.7"/>`
      }
      <rect x="10" y="108" width="7" height="10" rx="2" fill="${WOOD_D}"/><rect x="63" y="108" width="7" height="10" rx="2" fill="${WOOD_D}"/>`;
  },
  table: ({ state }) => `
      ${groundShadow(40, 67, 29, 4.2)}
      <path d="M13 38 L15.5 66 Q18 68 20.5 66 L23 39 M57 39 L59.5 66 Q62 68 64.5 66 L67 38" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.deep}" stroke-width="1.8" stroke-linejoin="round"/>
      <path d="M6 34 H74 L71 45 Q64 49 58 44 Q52 49 46 44 Q40 49 34 44 Q28 49 22 44 Q16 49 9 45 Z" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.8" stroke-linejoin="round"/>
      <ellipse cx="40" cy="33" rx="34" ry="11.5" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.pink.trim}" stroke-width="2"/>
      <ellipse cx="40" cy="33" rx="24" ry="7" fill="none" stroke="${HOME_STYLE.gold.mid}" stroke-width="1.5" stroke-dasharray="3.5 2.5"/>
      ${
        state?.tea
          ? `<ellipse cx="31" cy="30" rx="8" ry="2.8" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.2"/>
             <path d="M27 21 H35 L34 28 H28 Z" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.4" stroke-linejoin="round"/>
             <path d="M35 22 C38.5 22, 38.5 26, 35 26" fill="none" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.3"/>
             <ellipse cx="50" cy="28" rx="8" ry="6" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.5"/>
             <path d="M42 27 L37 23" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2.2" stroke-linecap="round"/>
             <path d="M53 22 C56 19, 51 16, 54 13" fill="none" stroke="${HOME_STYLE.lavender.trim}" stroke-width="1.4" stroke-linecap="round"/>
             <circle cx="50" cy="21" r="1.7" fill="${HOME_STYLE.gold.fill}"/>`
          : `<path d="M24 27 V15 M24 23 L17 19 M24 21 L30 18" fill="none" stroke="${HOME_STYLE.leaf.deep}" stroke-width="1.9" stroke-linecap="round"/>
             ${petalBlossom(24, 13.5, 5.8, HOME_STYLE.pink.mid, HOME_STYLE.pink.stroke, HOME_STYLE.gold.fill)}
             <path d="M18 24 H30 L32 33 Q24 36 16 33 Z" fill="${HOME_STYLE.mint.fill}" stroke="${HOME_STYLE.mint.aqua}" stroke-width="1.6" stroke-linejoin="round"/>
             <line x1="20" y1="27" x2="28" y2="27" stroke="${HOME_STYLE.white}" stroke-width="1.6" stroke-linecap="round" opacity="0.75"/>
             <path d="M42 29 L59 27 L64 34 L47 36 Z" fill="${HOME_STYLE.lavender.light}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.6" stroke-linejoin="round"/>
             ${sparkle4(52.5, 31.3, 2.7, HOME_STYLE.gold.fill)}`
      }`,
  rug: ({ accent = HOME_STYLE.lavender.trim }) => `
      <ellipse cx="60" cy="40" rx="56" ry="34" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.lavender.mid}" stroke-width="2.2"/>
      <ellipse cx="60" cy="40" rx="46" ry="26" fill="${HOME_STYLE.lavender.soft}" stroke="${accent}" stroke-width="1.8" stroke-dasharray="5 4" opacity="0.78"/>
      ${star(60, 40, 7, accent, 0.82)}${star(36, 34, 4, accent, 0.62)}${star(84, 34, 4, accent, 0.62)}${star(48, 52, 3, HOME_STYLE.gold.trim, 0.72)}${star(72, 52, 3, HOME_STYLE.gold.trim, 0.72)}`,
  lamp: ({ state }) => `
      ${state?.on ? '<circle cx="22" cy="54" r="26" fill="rgba(254,243,199,0.55)"/>' : ''}
      <ellipse cx="22" cy="99" rx="13" ry="4.5" fill="${HOME_STYLE.gold.mid}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.6"/>
      <rect x="19.5" y="46" width="5" height="52" rx="2.5" fill="${HOME_STYLE.gold.mid}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.2"/>
      <path d="M8 48 L36 48 L31 16 L13 16 Z" fill="${state?.on ? HOME_STYLE.gold.light : HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.stroke}" stroke-width="2" stroke-linejoin="round"/>
      ${star(22, 32, 6, HOME_STYLE.pink.trim)}`,
  wardrobe: ({ state }) => `
      <path d="M6 28 Q40 6 74 28 L74 32 L6 32 Z" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2"/>
      <rect x="6" y="30" width="68" height="94" rx="8" fill="${HOME_STYLE.lavender.fill}" stroke="${HOME_STYLE.lavender.trim}" stroke-width="2.2"/>
      <rect x="10" y="36" width="60" height="26" rx="5" fill="${HOME_STYLE.lavender.light}" stroke="${HOME_STYLE.lavender.mid}" stroke-width="1.4"/>
      <circle cx="40" cy="49" r="3.2" fill="${HOME_STYLE.gold.mid}"/>
      ${
        state?.open
          ? `<rect x="12" y="66" width="56" height="54" rx="4" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.pink.fill}" stroke-width="1.4"/>
             <path d="M14 70 L66 70" stroke="${HOME_STYLE.pink.mid}" stroke-width="2"/>
             <path d="M22 72 L22 80 L14 100 L30 100 L22 80" fill="${HOME_STYLE.pink.mid}" stroke="#fff" stroke-width="1"/><path d="M40 72 L40 80 L32 100 L48 100 L40 80" fill="${HOME_STYLE.sky.trim}" stroke="#fff" stroke-width="1"/><path d="M58 72 L58 80 L50 100 L66 100 L58 80" fill="${HOME_STYLE.gold.mid}" stroke="#fff" stroke-width="1"/>`
          : `<line x1="40" y1="68" x2="40" y2="120" stroke="${HOME_STYLE.lavender.trim}" stroke-width="2"/><circle cx="34" cy="93" r="2.8" fill="${HOME_STYLE.gold.mid}"/><circle cx="46" cy="93" r="2.8" fill="${HOME_STYLE.gold.mid}"/>${heart(20, 82, 4, HOME_STYLE.pink.mid)}${heart(60, 82, 4, HOME_STYLE.pink.mid)}`
      }
      <rect x="10" y="122" width="8" height="6" rx="2" fill="${HOME_STYLE.lavender.stroke}"/><rect x="62" y="122" width="8" height="6" rx="2" fill="${HOME_STYLE.lavender.stroke}"/>`,
  sofa: ({ accent = HOME_STYLE.lavender.mid, rotation }) =>
    rotation === 3
      ? `<g data-sofa-back="true">
          ${groundShadow(60, 64, 52, 4)}
          <rect x="14" y="54" width="10" height="10" rx="3.5" fill="${HOME_STYLE.wood.shade}" stroke="${HOME_STYLE.wood.deep}" stroke-width="1.8"/>
          <rect x="96" y="54" width="10" height="10" rx="3.5" fill="${HOME_STYLE.wood.shade}" stroke="${HOME_STYLE.wood.deep}" stroke-width="1.8"/>
          <!-- 朝电视一侧探出的两只软抱枕，一眼读出背面朝向 -->
          <rect x="20" y="5" width="22" height="19" rx="7" transform="rotate(-10 31 15)" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.8"/>
          <rect x="78" y="5" width="22" height="19" rx="7" transform="rotate(10 89 15)" fill="${HOME_STYLE.gold.light}" stroke="${HOME_STYLE.gold.stroke}" stroke-width="1.8"/>
          <rect x="8" y="13" width="104" height="44" rx="15" fill="${accent}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2.2"/>
          <rect x="2" y="21" width="18" height="36" rx="9" fill="${accent}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2.2"/>
          <rect x="100" y="21" width="18" height="36" rx="9" fill="${accent}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2.2"/>
          <path d="M18 19 Q60 14 102 19" fill="none" stroke="${HOME_STYLE.white}" stroke-width="2.6" stroke-linecap="round" opacity="0.72"/>
          <path d="M22 25 V49 M98 25 V49" fill="none" stroke="${HOME_STYLE.white}" stroke-width="1.6" stroke-linecap="round" opacity="0.45"/>
          <path d="M10 53 H110" fill="none" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.8" opacity="0.35"/>
          ${star(60, 38, 6.2, HOME_STYLE.gold.fill)}
          ${star(44, 35, 3, HOME_STYLE.white, 0.9)}
          ${star(76, 41, 3, HOME_STYLE.white, 0.9)}
        </g>`
      : `${groundShadow(60, 64, 52, 4)}
      <rect x="14" y="56" width="9" height="9" rx="3" fill="${HOME_STYLE.wood.shade}" stroke="${HOME_STYLE.wood.deep}" stroke-width="1.7"/>
      <rect x="97" y="56" width="9" height="9" rx="3" fill="${HOME_STYLE.wood.shade}" stroke="${HOME_STYLE.wood.deep}" stroke-width="1.7"/>
      <rect x="14" y="8" width="92" height="32" rx="14" fill="${accent}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2.2"/>
      <path d="M22 14 Q60 10 98 14" fill="none" stroke="${HOME_STYLE.white}" stroke-width="2.2" stroke-linecap="round" opacity="0.62"/>
      <rect x="6" y="32" width="108" height="26" rx="11" fill="${accent}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2.2"/>
      <path d="M60 35 V55" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.5" opacity="0.55"/>
      <rect x="2" y="22" width="20" height="36" rx="9" fill="${accent}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2.2"/>
      <rect x="98" y="22" width="20" height="36" rx="9" fill="${accent}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2.2"/>
      <g>
        <rect x="24" y="17" width="21" height="19" rx="6" transform="rotate(-12 34 27)" fill="${HOME_STYLE.gold.light}" stroke="${HOME_STYLE.gold.stroke}" stroke-width="1.6"/>
        <rect x="75" y="17" width="21" height="19" rx="6" transform="rotate(12 85 27)" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.6"/>
        ${star(34.5, 26.5, 4.2, HOME_STYLE.pink.mid)}
        ${heart(85.5, 26.5, 4, HOME_STYLE.pink.mid)}
      </g>`,
  bookshelf: () => `
      ${groundShadow(40, 114.5, 34, 3.6)}
      <rect x="11" y="109" width="8" height="6" rx="2.5" fill="${HOME_STYLE.wood.shade}" stroke="${HOME_STYLE.wood.deep}" stroke-width="1.6"/>
      <rect x="61" y="109" width="8" height="6" rx="2.5" fill="${HOME_STYLE.wood.shade}" stroke="${HOME_STYLE.wood.deep}" stroke-width="1.6"/>
      <rect x="6" y="6" width="68" height="106" rx="10" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.deep}" stroke-width="2.2"/>
      <rect x="11" y="12" width="58" height="27" rx="4" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.3"/>
      <rect x="11" y="45" width="58" height="27" rx="4" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.3"/>
      <rect x="11" y="78" width="58" height="28" rx="4" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.3"/>
      <!-- 上层：马卡龙绘本书（柔和彩色描边 + 书脊线条 + 一本斜靠） -->
      <rect x="14" y="16" width="7.5" height="23" rx="1.6" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.3"/>
      <line x1="15.5" y1="22" x2="20" y2="22" stroke="${HOME_STYLE.white}" stroke-width="1.2"/>
      <rect x="23" y="19" width="8" height="20" rx="1.6" fill="${HOME_STYLE.sky.fill}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="1.3"/>
      <rect x="32.5" y="15" width="7" height="24" rx="1.6" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.3"/>
      <rect x="41" y="20" width="8.5" height="19" rx="1.6" fill="${HOME_STYLE.mint.mid}" stroke="${HOME_STYLE.mint.stroke}" stroke-width="1.3"/>
      <path d="M51 39 L55 16 L62 17.3 L58 39 Z" fill="${HOME_STYLE.lavender.fill}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.3" stroke-linejoin="round"/>
      <!-- 中层：三本书 + 糖果甜甜圈摆件 + 迷你小绿植 -->
      <rect x="14" y="50" width="8" height="22" rx="1.6" fill="${HOME_STYLE.mint.mid}" stroke="${HOME_STYLE.mint.stroke}" stroke-width="1.3"/>
      <rect x="23.5" y="53" width="6.5" height="19" rx="1.6" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.3"/>
      <rect x="31.5" y="48" width="8" height="24" rx="1.6" fill="${HOME_STYLE.sky.fill}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="1.3"/>
      <circle cx="49" cy="63" r="6.8" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.3"/>
      <circle cx="49" cy="63" r="2.7" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.pink.trim}" stroke-width="1"/>
      <path d="M62 64 V57 M62 60 L58 56 M62 59 L66 56" fill="none" stroke="${HOME_STYLE.leaf.deep}" stroke-width="1.4" stroke-linecap="round"/>
      <path d="M58.5 64 H65.5 L64.5 72 H59.5 Z" fill="${HOME_STYLE.gold.mid}" stroke="${HOME_STYLE.wood.deep}" stroke-width="1.2" stroke-linejoin="round"/>
      <!-- 下层：书册 + 薰衣草收纳箱 -->
      <rect x="14" y="83" width="8.5" height="23" rx="1.6" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.3"/>
      <rect x="24" y="86" width="7" height="20" rx="1.6" fill="${HOME_STYLE.lavender.fill}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.3"/>
      <rect x="32.5" y="82" width="8.5" height="24" rx="1.6" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.3"/>
      <rect x="44" y="90" width="22" height="16" rx="4" fill="${HOME_STYLE.lavender.light}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.5"/>
      ${pastelKnob(55, 98, 2.2)}
      <!-- 顶部圆润装饰檐 -->
      <rect x="3" y="3" width="74" height="7" rx="3.5" fill="${HOME_STYLE.wood.fill}" stroke="${HOME_STYLE.wood.deep}" stroke-width="1.8"/>
      <rect x="9" y="39" width="62" height="6" rx="2" fill="${HOME_STYLE.wood.fill}" stroke="${HOME_STYLE.wood.deep}" stroke-width="1.4"/>
      <rect x="9" y="72" width="62" height="6" rx="2" fill="${HOME_STYLE.wood.fill}" stroke="${HOME_STYLE.wood.deep}" stroke-width="1.4"/>`,
  painting: () => `
      <rect x="2" y="2" width="76" height="46" rx="8" fill="${HOME_STYLE.gold.mid}" stroke="${HOME_STYLE.gold.stroke}" stroke-width="2.2"/>
      <rect x="7" y="7" width="66" height="36" rx="4.5" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.1"/>
      <rect x="10" y="10" width="60" height="30" rx="3" fill="${HOME_STYLE.sky.light}"/>
      <path d="M16 38 Q40 4 64 38" stroke="${HOME_STYLE.pink.mid}" stroke-width="3.6" fill="none" stroke-linecap="round"/>
      <path d="M20.5 38 Q40 11 59.5 38" stroke="${HOME_STYLE.gold.fill}" stroke-width="3.6" fill="none" stroke-linecap="round"/>
      <path d="M25 38 Q40 18 55 38" stroke="${HOME_STYLE.leaf.fill}" stroke-width="3.6" fill="none" stroke-linecap="round"/>
      <path d="M29.5 38 Q40 24.5 50.5 38" stroke="${HOME_STYLE.sky.mid}" stroke-width="3.2" fill="none" stroke-linecap="round"/>
      <path d="M14 38 Q12 32 18 31 Q21 26 27 30 Q33 31 31 38 Z" fill="${HOME_STYLE.white}" stroke="${HOME_STYLE.sky.fill}" stroke-width="1.2"/>
      <path d="M49 38 Q47 32 53 31 Q57 26 62 30 Q68 32 65 38 Z" fill="${HOME_STYLE.white}" stroke="${HOME_STYLE.sky.fill}" stroke-width="1.2"/>
      ${star(61, 15.5, 3.6, HOME_STYLE.gold.fill)}${star(18, 17, 2.5, HOME_STYLE.white)}`,
  clock: () => {
    const now = new Date();
    const hDeg = (((now.getHours() % 12) + now.getMinutes() / 60) * 30).toFixed(1);
    const mDeg = ((now.getMinutes() + now.getSeconds() / 60) * 6).toFixed(1);
    const sDeg = (now.getSeconds() * 6).toFixed(1);
    return `
      <path d="M10 18 L6 4 L19 11 Z" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.8" stroke-linejoin="round"/>
      <path d="M34 18 L38 4 L25 11 Z" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.8" stroke-linejoin="round"/>
      <circle cx="22" cy="27" r="19" fill="${HOME_STYLE.white}" stroke="${HOME_STYLE.pink.trim}" stroke-width="2.4"/>
      <line x1="22" y1="10" x2="22" y2="13" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.6" stroke-linecap="round"/>
      <line x1="39" y1="27" x2="36" y2="27" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.6" stroke-linecap="round"/>
      <line x1="22" y1="44" x2="22" y2="41" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.6" stroke-linecap="round"/>
      <line x1="5" y1="27" x2="8" y2="27" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.6" stroke-linecap="round"/>
      <circle cx="15" cy="24" r="1.4" fill="${HOME_STYLE.pink.mid}"/><circle cx="29" cy="24" r="1.4" fill="${HOME_STYLE.pink.mid}"/>
      <line data-clock-hour="1" x1="22" y1="27" x2="22" y2="17" stroke="#5B2E48" stroke-width="2.4" stroke-linecap="round" transform="rotate(${hDeg} 22 27)"/>
      <line data-clock-min="1" x1="22" y1="27" x2="22" y2="13" stroke="#5B2E48" stroke-width="1.8" stroke-linecap="round" transform="rotate(${mDeg} 22 27)"/>
      <line data-clock-sec="1" x1="22" y1="29" x2="22" y2="12" stroke="#EC4899" stroke-width="1.1" stroke-linecap="round" transform="rotate(${sDeg} 22 27)"/>
      <circle cx="22" cy="27" r="2.2" fill="#EC4899"/>`;
  },
  wallshelf: () => `
      <path d="M12 26 L13 16 L23 16 L24 26 Z" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.deep}" stroke-width="1.4"/>
      <path d="M18 17 L18 12" stroke="${HOME_STYLE.mint.stroke}" stroke-width="1.6"/><circle cx="18" cy="11" r="4" fill="${HOME_STYLE.pink.mid}"/><circle cx="18" cy="11" r="1.6" fill="${HOME_STYLE.gold.fill}"/>
      ${star(44, 17, 7, HOME_STYLE.gold.fill)}<rect x="40" y="23" width="8" height="3" rx="1" fill="${HOME_STYLE.gold.stroke}"/>
      <rect x="56" y="21" width="18" height="5" rx="1" fill="${HOME_STYLE.sky.mid}"/><rect x="58" y="16" width="14" height="5" rx="1" fill="${HOME_STYLE.pink.mid}"/>
      <rect x="2" y="26" width="76" height="8" rx="3" fill="${WOOD}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.8"/>`,
  teddy: () => teddyArtwork(),
  plant: () => `
      ${groundShadow(22, 57, 12, 2.8)}
      <path d="M22 36 C16 30, 8 24, 10 15 C16 14, 21 22, 22 36 Z" fill="${HOME_STYLE.leaf.fill}" stroke="${HOME_STYLE.mint.stroke}" stroke-width="1.6" stroke-linejoin="round"/>
      <path d="M22 36 C28 30, 36 23, 34 14 C28 13, 23 21, 22 36 Z" fill="${HOME_STYLE.leaf.mid}" stroke="${HOME_STYLE.mint.stroke}" stroke-width="1.6" stroke-linejoin="round"/>
      <path d="M22 36 C14 35, 7 32, 8 25 C14 24, 19 29, 22 36 Z" fill="${HOME_STYLE.leaf.mid}" stroke="${HOME_STYLE.mint.stroke}" stroke-width="1.5" stroke-linejoin="round"/>
      <path d="M22 35 V14 M22 25 L31 19" fill="none" stroke="${HOME_STYLE.leaf.deep}" stroke-width="1.8" stroke-linecap="round"/>
      ${petalBlossom(22, 12, 6.2, HOME_STYLE.pink.mid, HOME_STYLE.pink.stroke, HOME_STYLE.gold.fill)}
      <circle cx="31.5" cy="18.5" r="3" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.stroke}" stroke-width="1.2"/>
      <path d="M11 39 H33 L30 56 Q22 59 14 56 Z" fill="${HOME_STYLE.wood.fill}" stroke="${HOME_STYLE.wood.deep}" stroke-width="1.8" stroke-linejoin="round"/>
      <rect x="8.5" y="34" width="27" height="6.5" rx="3.2" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.deep}" stroke-width="1.8"/>
      <line x1="12.5" y1="44" x2="31.5" y2="44" stroke="${HOME_STYLE.cream}" stroke-width="1.8" opacity="0.72"/>
      ${heart(22, 49.5, 3, HOME_STYLE.pink.mid)}`,
  vanity: () => `
      <ellipse cx="40" cy="30" rx="22" ry="27" fill="${HOME_STYLE.gold.mid}" stroke="${HOME_STYLE.gold.deep}" stroke-width="2"/>
      <ellipse cx="40" cy="30" rx="18" ry="23" fill="${HOME_STYLE.sky.light}" stroke="${HOME_STYLE.sky.fill}"/>${mirrorGlass(40, 30, 17, 22, 105)}
      <path d="M30 20 C34 12, 44 12, 48 18" stroke="#fff" stroke-width="3" fill="none" stroke-linecap="round"/>
      <rect x="26" y="48" width="8" height="12" rx="2" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}"/><rect x="44" y="51" width="10" height="9" rx="2" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}"/>
      <rect x="4" y="60" width="72" height="9" rx="4" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="2"/>
      <path d="M10 69 L12 105 L20 105 L22 69 M58 69 L60 105 L68 105 L70 69" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="2" stroke-linejoin="round"/>
      <rect x="26" y="73" width="28" height="14" rx="4" fill="${HOME_STYLE.white}" stroke="${HOME_STYLE.pink.mid}" stroke-width="1.6"/><circle cx="40" cy="80" r="2.2" fill="${HOME_STYLE.gold.mid}"/>`,
  toybox: ({ state }) => `
      <rect x="4" y="22" width="72" height="32" rx="6" fill="${HOME_STYLE.sky.fill}" stroke="${HOME_STYLE.sky.trim}" stroke-width="2.2"/>
      ${star(40, 40, 8, HOME_STYLE.gold.fill)}
      ${
        state?.open
          ? `<path d="M8 20 L72 8 L73 14 L9 26 Z" fill="${HOME_STYLE.sky.light}" stroke="${HOME_STYLE.sky.trim}" stroke-width="2.2" stroke-linejoin="round"/>
             <circle cx="26" cy="20" r="6" fill="${HOME_STYLE.pink.trim}"/><rect x="38" y="12" width="10" height="10" rx="2" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}"/><circle cx="58" cy="19" r="5" fill="${HOME_STYLE.mint.trim}"/>`
          : `<rect x="2" y="14" width="76" height="10" rx="5" fill="${HOME_STYLE.sky.light}" stroke="${HOME_STYLE.sky.trim}" stroke-width="2.2"/>`
      }`,
  petbed: ({ accent = HOME_STYLE.pink.mid }) => `
      ${groundShadow(40, 38, 36, 4)}
      <path d="M4 25 C4 6, 76 6, 76 25" fill="${HOME_STYLE.wood.fill}" stroke="${HOME_STYLE.wood.deep}" stroke-width="2.1"/>
      <ellipse cx="40" cy="26" rx="38" ry="13" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.deep}" stroke-width="2.1"/>
      <ellipse cx="40" cy="28" rx="28" ry="8" fill="${HOME_STYLE.cream}"/>
      ${heart(40, 28, 4.5, accent)}`,
  nightlight: ({ state }) => `
      ${state?.on ? '<circle cx="20" cy="22" r="18" fill="rgba(254,243,199,0.58)"/>' : ''}
      <path d="M24 5 C12 7, 8 24, 18 34 C22 38, 30 38, 34 34 C24 36, 16 26, 18 16 C19 11, 21 7, 24 5 Z" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.stroke}" stroke-width="1.6"/>
      <rect x="14" y="42" width="12" height="8" rx="2" fill="${HOME_STYLE.gold.mid}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.4"/>
      <ellipse cx="20" cy="51" rx="12" ry="3.5" fill="${HOME_STYLE.gold.mid}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.4"/>`,
  teaset: () => `
      <ellipse cx="17" cy="17" rx="10" ry="7.5" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.4"/>
      <path d="M7 16 L2 12" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2.2" stroke-linecap="round"/>
      <path d="M24 15 C29 15, 29 21, 24 20" fill="none" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.4"/>
      <ellipse cx="17" cy="9.5" rx="4" ry="2" fill="${HOME_STYLE.lavender.fill}" stroke="${HOME_STYLE.lavender.stroke}"/><circle cx="17" cy="6.8" r="1.6" fill="${HOME_STYLE.gold.fill}"/>
      <path d="M30 18 L39 18 L37.5 25.5 L31.5 25.5 Z" fill="#FFF" stroke="${HOME_STYLE.lavender.trim}" stroke-width="1.2"/>
      <path d="M23 13 Q26 9 24 6 M34 14 Q37 10 35 7" stroke="${HOME_STYLE.lavender.mid}" stroke-width="1.2" fill="none" stroke-linecap="round"/>`,
  flower: ({ accent = HOME_STYLE.pink.mid }) => `
      <path d="M20 31 L12 14 M20 31 L20 10 M20 31 L28 14" stroke="${HOME_STYLE.mint.trim}" stroke-width="1.8"/>
      <circle cx="12" cy="12" r="4.5" fill="${accent}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1"/><circle cx="12" cy="12" r="1.8" fill="${HOME_STYLE.gold.fill}"/>
      <circle cx="20" cy="8" r="4.5" fill="#FFF" stroke="${HOME_STYLE.lavender.mid}" stroke-width="1"/><circle cx="20" cy="8" r="1.8" fill="${HOME_STYLE.gold.fill}"/>
      <circle cx="28" cy="12" r="4.5" fill="${accent}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1"/><circle cx="28" cy="12" r="1.8" fill="${HOME_STYLE.gold.fill}"/>
      <path d="M14 28 C10 38, 12 48, 20 48 C28 48, 30 38, 26 28 Z" fill="${HOME_STYLE.sky.fill}" stroke="${HOME_STYLE.sky.trim}" stroke-width="1.8"/>`,
  musicbox: ({ state }) => `
      <path d="M4 15 L8 4 L36 4 L36 15 Z" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.8" stroke-linejoin="round"/>
      ${star(22, 9.5, 3.6, HOME_STYLE.gold.fill)}
      <rect x="4" y="14" width="32" height="16" rx="4" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.8"/>
      ${state?.playing ? `<circle cx="32" cy="6" r="1.8" fill="${HOME_STYLE.lavender.stroke}"/><path d="M33.8 6 L33.8 0.5" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.2"/><circle cx="8" cy="8" r="1.8" fill="${HOME_STYLE.lavender.stroke}"/><path d="M9.8 8 L9.8 2.5" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.2"/>` : ''}
      <circle cx="12" cy="22" r="2" fill="#fff"/><circle cx="28" cy="22" r="2" fill="#fff"/>`,
  mirror: () => `
      <path d="M12 97 L23 72 L34 97" fill="none" stroke="${HOME_STYLE.gold.deep}" stroke-width="2.4" stroke-linecap="round"/>
      <ellipse cx="23" cy="42" rx="20" ry="38" fill="${HOME_STYLE.gold.mid}" stroke="${HOME_STYLE.gold.deep}" stroke-width="2"/>
      <ellipse cx="23" cy="42" rx="16" ry="34" fill="${HOME_STYLE.sky.light}" stroke="${HOME_STYLE.sky.fill}"/>${mirrorGlass(23, 42, 15, 33, 97)}
      <path d="M14 28 C18 18, 28 16, 32 22" stroke="#fff" stroke-width="3.2" fill="none" stroke-linecap="round"/>
      <circle cx="23" cy="4" r="3.4" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}"/>`,
  dresser: ({ state }) => `
      <rect x="4" y="6" width="72" height="64" rx="8" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.trim}" stroke-width="2.2"/>
      ${heart(66, 20, 3.6, HOME_STYLE.pink.trim)}${heart(14, 38, 3.6, HOME_STYLE.pink.trim)}${star(66, 57, 4, HOME_STYLE.gold.mid)}
      <rect x="10" y="12" width="52" height="15" rx="4" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.pink.mid}" stroke-width="1.4"/><circle cx="36" cy="19.5" r="2.2" fill="${HOME_STYLE.gold.mid}"/>
      <rect x="10" y="31" width="52" height="15" rx="4" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.pink.mid}" stroke-width="1.4"/><circle cx="36" cy="38.5" r="2.2" fill="${HOME_STYLE.gold.mid}"/>
      ${
        state?.open
          ? `<path d="M14 50 L64 50 L60 74 L18 74 Z" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.4"/><rect x="20" y="54" width="18" height="12" rx="2" fill="${HOME_STYLE.lavender.fill}"/><rect x="40" y="56" width="14" height="10" rx="2" fill="${HOME_STYLE.gold.fill}"/><circle cx="37" cy="66" r="2.2" fill="#fff"/>`
          : `<rect x="10" y="50" width="52" height="15" rx="4" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.pink.mid}" stroke-width="1.4"/><circle cx="36" cy="57.5" r="2.2" fill="${HOME_STYLE.gold.mid}"/>`
      }
      <rect x="10" y="70" width="8" height="7" rx="2" fill="${HOME_STYLE.pink.stroke}"/><rect x="62" y="70" width="8" height="7" rx="2" fill="${HOME_STYLE.pink.stroke}"/>`,
  cushion: ({ accent = HOME_STYLE.pink.mid }) => `
      <ellipse cx="20" cy="13" rx="19" ry="10" fill="${accent}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="2"/>
      <ellipse cx="20" cy="11.5" rx="14" ry="6.5" fill="none" stroke="${HOME_STYLE.pink.light}" stroke-width="1.4"/>
      <ellipse cx="12" cy="11" rx="1.1" ry="1.7" fill="${HOME_STYLE.gold.fill}"/><ellipse cx="20" cy="15" rx="1.1" ry="1.7" fill="${HOME_STYLE.gold.fill}"/><ellipse cx="28" cy="11" rx="1.1" ry="1.7" fill="${HOME_STYLE.gold.fill}"/><ellipse cx="20" cy="8" rx="1.1" ry="1.7" fill="${HOME_STYLE.gold.fill}"/>`,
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
  // ───────── P1 新家具 ─────────
  // 落地鲜花架：两层白色小梯架，摆着三盆花。点一下（bloom）花从花苞开成花
  flower_stand: ({ state }) => {
    const open = !!state?.bloom;
    const pot = (x: number, y: number, color: string) =>
      `<path d="M${x} ${y - 8} L${x} ${y - 20} M${x - 2} ${y - 10} L${x - 8} ${y - 14} M${x + 2} ${y - 12} L${x + 8} ${y - 16}" fill="none" stroke="${HOME_STYLE.mint.stroke}" stroke-width="1.8" stroke-linecap="round"/>` +
      (open
        ? `${[0, 72, 144, 216, 288].map((deg) => `<circle cx="${(x + 4.6 * Math.cos((deg * Math.PI) / 180)).toFixed(1)}" cy="${(y - 21 + 4.6 * Math.sin((deg * Math.PI) / 180)).toFixed(1)}" r="3.7" fill="${color}"/>`).join('')}<circle cx="${x}" cy="${y - 21}" r="2.2" fill="${HOME_STYLE.gold.fill}"/>`
        : `<ellipse cx="${x}" cy="${y - 20}" rx="3.4" ry="4.8" fill="${HOME_STYLE.mint.fill}" stroke="${HOME_STYLE.mint.trim}" stroke-width="1.2"/>`) +
      `<path d="M${x - 8} ${y - 9} L${x + 8} ${y - 9} L${x + 6} ${y} L${x - 6} ${y} Z" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.deep}" stroke-width="1.5" stroke-linejoin="round"/>`;
    return `
      <rect x="8" y="14" width="5" height="88" rx="2.5" fill="${HOME_STYLE.white}" stroke="${HOME_STYLE.pink.mid}" stroke-width="1.8"/>
      <rect x="67" y="14" width="5" height="88" rx="2.5" fill="${HOME_STYLE.white}" stroke="${HOME_STYLE.pink.mid}" stroke-width="1.8"/>
      ${pot(22, 40, HOME_STYLE.pink.trim)}${pot(58, 40, HOME_STYLE.gold.fill)}${pot(40, 77, HOME_STYLE.lavender.mid)}
      <rect x="4" y="40" width="72" height="7" rx="3.5" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.8"/>
      <rect x="4" y="77" width="72" height="7" rx="3.5" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.8"/>
      <rect x="0" y="100" width="80" height="6" rx="3" fill="${HOME_STYLE.pink.mid}"/>`;
  },
  // 星星小帐篷：紫色的小尖帐篷。可以开灯（门帘里透出暖光），小伙伴可以待在里面
  star_tent: ({ state }) => `
      ${state?.on ? '<ellipse cx="42" cy="84" rx="40" ry="12" fill="rgba(254,243,199,0.58)"/>' : ''}
      <path d="M34 16 L30 3 M50 16 L54 3" stroke="${HOME_STYLE.gold.deep}" stroke-width="2.6" stroke-linecap="round"/>
      <path d="M4 92 L42 8 L80 92 Z" fill="${HOME_STYLE.lavender.mid}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="2.2" stroke-linejoin="round"/>
      <path d="M19 59 L65 59 M27 41 L57 41 M34 25 L50 25" stroke="${HOME_STYLE.gold.fill}" stroke-width="3" stroke-linecap="round"/>
      ${star(42, 31, 5.5, HOME_STYLE.gold.fill)}${star(22, 76, 4, HOME_STYLE.white)}${star(62, 76, 4, HOME_STYLE.white)}${heart(42, 84, 4, HOME_STYLE.pink.mid)}
      <path d="M29 92 L42 52 L55 92 Z" fill="${state?.on ? HOME_STYLE.gold.light : '#5B21B6'}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.6" stroke-linejoin="round"/>
      <rect x="2" y="90" width="80" height="6" rx="3" fill="${HOME_STYLE.lavender.fill}" stroke="${HOME_STYLE.lavender.mid}" stroke-width="1.2"/>`,
  // 泡泡宠物浴盆：给小伙伴洗澡的圆浴盆。点一下（bubbles）搓出泡泡
  pet_tub: ({ state }) => `
      <ellipse cx="40" cy="50" rx="34" ry="5" fill="${HOME_STYLE.shadow}"/>
      <path d="M72 26 L72 14 Q72 6 63 8" fill="none" stroke="${HOME_STYLE.sky.trim}" stroke-width="3.2" stroke-linecap="round"/>
      <path d="M6 24 L10 45 Q12 53 22 53 L58 53 Q68 53 70 45 L74 24 Z" fill="${HOME_STYLE.white}" stroke="${HOME_STYLE.sky.mid}" stroke-width="2.2" stroke-linejoin="round"/>
      <ellipse cx="40" cy="24" rx="34" ry="9" fill="${HOME_STYLE.sky.fill}" stroke="${HOME_STYLE.sky.mid}" stroke-width="2"/>
      <ellipse cx="40" cy="24" rx="27" ry="6" fill="${HOME_STYLE.sky.light}"/>
      <path d="M18 38 Q22 34 26 38 M50 44 Q54 40 58 44" stroke="${HOME_STYLE.sky.trim}" stroke-width="2" fill="none" stroke-linecap="round"/>
      ${
        state?.bubbles
          ? `<path d="M12 21 Q18 12 24 20 Q30 11 36 19 Q42 10 48 19 Q54 11 60 20 Q64 13 68 21" fill="${HOME_STYLE.white}" stroke="${HOME_STYLE.sky.light}" stroke-width="1.4"/>
             <circle cx="30" cy="12" r="4" fill="rgba(255,255,255,0.9)" stroke="${HOME_STYLE.sky.mid}" stroke-width="1.2"/><circle cx="43" cy="5" r="5.5" fill="rgba(255,255,255,0.9)" stroke="${HOME_STYLE.sky.mid}" stroke-width="1.2"/><circle cx="56" cy="11" r="3.4" fill="rgba(255,255,255,0.9)" stroke="${HOME_STYLE.sky.mid}" stroke-width="1.2"/><circle cx="20" cy="5" r="2.8" fill="rgba(255,255,255,0.9)" stroke="${HOME_STYLE.sky.mid}" stroke-width="1.2"/>
             <circle cx="42" cy="4" r="1.4" fill="${HOME_STYLE.white}"/><circle cx="29" cy="11" r="1.1" fill="${HOME_STYLE.white}"/>`
          : `<ellipse cx="30" cy="16" rx="8" ry="3" fill="${HOME_STYLE.white}" stroke="${HOME_STYLE.gold.light}" stroke-width="1.2"/><path d="M24 13 C24 8, 36 8, 36 13 Z" fill="${HOME_STYLE.gold.fill}"/><circle cx="31" cy="10" r="1.2" fill="#5B2E48"/>`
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
