/**
 * 统一实体包具与手持物程序化 SVG 资产库 + 四向人物装备附件层（Doc 38 M0b + Doc 40 §5–§6）。
 *
 * 单一美术真源：
 * - 完整覆盖 7 种基础物理包具 + 9 种原有包皮肤（全面恢复独立轮廓）+ 8 种新增包包（含 2 款特色双肩包）；
 * - 完整覆盖 6 种原有魔法棒 + 8 种新增手持物（花束、小熊玩偶、泡泡棒、蕾丝扇子、星星灯笼、彩虹风车等）；
 * - 供衣柜卡片、玄关真实 2 挂钩、商店展架、HUD 随身物品、四向角色渲染（站/走/坐/躺/职业装/拍照）共用同一套纯 SVG；
 * - 严格按角色解剖左右手锚定，转向不互换所有权；实例 ID 经 uid.ts 作用域隔离，支持同页多实例无冲突。
 */
import type { FacingDir } from '../../core/types';
import type { AnatomicalSide, HandAnchor } from '../actor/limbs';
import {
  BAG_DEF_MAP,
  WEARABLE_BAG_SKIN_MAP,
  WEARABLE_HANDHELD_MAP,
  type BagDefId,
  type BagInstance,
} from '../../core/inventory/inventory';
import type { WearableHandheldDef } from '../../../../shared/inventory/inventory';
import { HANDBAG_GRIP, HANDHELD_GRIP } from '../actor/limbs';
import { scopeIds, svgUid } from '../uid';

function starPath(cx: number, cy: number, r: number, fill: string, stroke?: string): string {
  const pts: string[] = [];
  for (let i = 0; i < 10; i++) {
    const rad = ((i * 36 - 90) * Math.PI) / 180;
    const radLen = i % 2 === 0 ? r : r * 0.44;
    pts.push(`${(cx + radLen * Math.cos(rad)).toFixed(1)},${(cy + radLen * Math.sin(rad)).toFixed(1)}`);
  }
  return `<polygon points="${pts.join(' ')}" fill="${fill}"${stroke ? ` stroke="${stroke}" stroke-width="1.5" stroke-linejoin="round"` : ''}/>`;
}

function heartPath(cx: number, cy: number, r: number, fill: string, stroke?: string): string {
  return `<path d="M${cx} ${(cy + r).toFixed(1)} C${(cx - r * 0.95).toFixed(1)} ${(cy + r * 0.2).toFixed(1)}, ${(cx - r).toFixed(1)} ${(cy - r * 0.65).toFixed(1)}, ${(cx - r * 0.45).toFixed(1)} ${(cy - r * 0.72).toFixed(1)} C${(cx - r * 0.1).toFixed(1)} ${(cy - r * 0.78).toFixed(1)}, ${cx} ${(cy - r * 0.35).toFixed(1)}, ${cx} ${(cy - r * 0.32).toFixed(1)} C${cx} ${(cy - r * 0.35).toFixed(1)}, ${(cx + r * 0.1).toFixed(1)} ${(cy - r * 0.78).toFixed(1)}, ${(cx + r * 0.45).toFixed(1)} ${(cy - r * 0.72).toFixed(1)} C${(cx + r).toFixed(1)} ${(cy - r * 0.65).toFixed(1)}, ${(cx + r * 0.95).toFixed(1)} ${(cy + r * 0.2).toFixed(1)}, ${cx} ${(cy + r).toFixed(1)} Z" fill="${fill}"${stroke ? ` stroke="${stroke}" stroke-width="1.6" stroke-linejoin="round"` : ''}/>`;
}

function flowerAt(cx: number, cy: number, r: number, petal: string, center = '#FDE047'): string {
  const petals = [0, 72, 144, 216, 288]
    .map(
      (deg) =>
        `<circle cx="${(cx + r * 0.82 * Math.cos((deg * Math.PI) / 180)).toFixed(1)}" cy="${(cy + r * 0.82 * Math.sin((deg * Math.PI) / 180)).toFixed(1)}" r="${(r * 0.66).toFixed(1)}" fill="${petal}"/>`,
    )
    .join('');
  return `${petals}<circle cx="${cx}" cy="${cy}" r="${(r * 0.44).toFixed(1)}" fill="${center}"/>`;
}

function bowAt(cx: number, cy: number, s: number, fill: string, stroke: string): string {
  return `<path d="M${cx} ${cy} C${cx - s * 1.4} ${cy - s}, ${cx - s * 1.5} ${cy + s}, ${cx - s * 0.55} ${cy + s * 0.55} Z" fill="${fill}" stroke="${stroke}" stroke-width="1.4" stroke-linejoin="round"/>
    <path d="M${cx} ${cy} C${cx + s * 1.4} ${cy - s}, ${cx + s * 1.5} ${cy + s}, ${cx + s * 0.55} ${cy + s * 0.55} Z" fill="${fill}" stroke="${stroke}" stroke-width="1.4" stroke-linejoin="round"/>
    <circle cx="${cx}" cy="${cy}" r="${(s * 0.42).toFixed(1)}" fill="#FDE047" stroke="${stroke}" stroke-width="1.1"/>`;
}

function snowflakeAt(cx: number, cy: number, r: number, color: string): string {
  return [0, 60, 120]
    .map(
      (deg) =>
        `<g transform="translate(${cx} ${cy}) rotate(${deg})"><path d="M${-r} 0 H${r} M${(-r * 0.65).toFixed(1)} 0 l${(-r * 0.25).toFixed(1)} ${(-r * 0.25).toFixed(1)} m${(r * 0.25).toFixed(1)} ${(r * 0.25).toFixed(1)} l${(-r * 0.25).toFixed(1)} ${(r * 0.25).toFixed(1)} M${(r * 0.65).toFixed(1)} 0 l${(r * 0.25).toFixed(1)} ${(-r * 0.25).toFixed(1)} m${(-r * 0.25).toFixed(1)} ${(r * 0.25).toFixed(1)} l${(r * 0.25).toFixed(1)} ${(r * 0.25).toFixed(1)}" stroke="${color}" stroke-width="2" stroke-linecap="round"/></g>`,
    )
    .join('');
}

function bagColors(defId: BagDefId, skinId?: string): { body: string; accent: string; stroke: string } {
  const skin = skinId ? WEARABLE_BAG_SKIN_MAP[skinId] : undefined;
  const def = BAG_DEF_MAP.get(defId);
  if (!skin && defId === 'carry.backpack.basic') {
    return { body: '#C4B5FD', accent: '#FEF08A', stroke: '#6D28D9' };
  }
  const body = skin?.color ?? def?.defaultColor ?? '#F472B6';
  const accent = skin?.accent ?? def?.accentColor ?? '#FEF08A';
  return { body, accent, stroke: '#5B3A4E' };
}

/**
 * 统一包具内部 SVG 片段（基准 viewBox 0 0 48 48，挂柄顶点统一在 y≈8–11 方便玄关挂钩与手持挂接）。
 * 同时用于衣柜图标、玄关 2 挂钩、HUD、角色手持/双肩包背体。
 */
export function renderBagArtworkInner(defId: BagDefId, skinId?: string, fullRatio = 0): string {
  const { body, accent, stroke } = bagColors(defId, skinId);
  const bulge = fullRatio >= 0.75 ? 1.5 : 0;

  // 1) 17 款可穿戴特色包皮肤（9 款原有轮廓全面恢复 + 8 款新增造型严格对齐设计图）
  switch (skinId) {
    case 'bag_heart':
      return `
        <path d="M16 17 C16 8, 32 8, 32 17" fill="none" stroke="#9D4A6E" stroke-width="3" stroke-linecap="round"/>
        <path d="M${10 - bulge} 18 Q24 15.5 ${38 + bulge} 18 L${35.5 + bulge} 37 Q24 41.5 ${12.5 - bulge} 37 Z" fill="#F9A8D4" stroke="#9D4A6E" stroke-width="2.2" stroke-linejoin="round"/>
        ${heartPath(24, 28, 7.6, '#FFF5F8', '#DB2777')}
      `;
    case 'bag_star':
      return `
        <path d="M17 17 C17 8, 31 8, 31 17" fill="none" stroke="#D97706" stroke-width="2.8" stroke-linecap="round"/>
        <path d="M24 40 C9 29, 8 18, 17.5 16.5 C21.5 15.8, 24 19.5, 24 19.5 C24 19.5, 26.5 15.8, 30.5 16.5 C40 18, 39 29, 24 40 Z" fill="#FDE047" stroke="#D97706" stroke-width="2.1" stroke-linejoin="round"/>
        ${starPath(24, 27, 6.4, '#F59E0B', '#FFFBEB')}
      `;
    case 'bag_basket':
      return `
        ${flowerAt(17, 17, 4.2, '#FB7185')}
        ${flowerAt(24, 13.5, 4.6, '#FDE047', '#F97316')}
        ${flowerAt(31, 17, 4.2, '#F472B6')}
        <path d="M15 21 C15 9, 33 9, 33 21" fill="none" stroke="#92400E" stroke-width="2.8" stroke-linecap="round"/>
        <path d="M9 21 L39 21 L34 40 L14 40 Z" fill="#F59E0B" stroke="#92400E" stroke-width="2.1" stroke-linejoin="round"/>
        <path d="M11 27.5 L37 27.5 M12.5 34 L35.5 34 M19 21 L18 40 M24 21 L24 40 M29 21 L30 40" stroke="#B45309" stroke-width="1.4"/>
      `;
    case 'bag_shell':
      return `
        <path d="M16 18 C16 8, 32 8, 32 18" fill="none" stroke="#BE185D" stroke-width="2.7" stroke-linecap="round"/>
        <path d="M18 40 C2 26, 11 16, 17 19 Q21 12 24 18 Q27 12 31 19 C37 16, 46 26, 30 40 Z" fill="#F472B6" stroke="#BE185D" stroke-width="2.1" stroke-linejoin="round"/>
        <path d="M16 20 L21 38 M24 19 V39 M32 20 L27 38" stroke="#FCE7F3" stroke-width="1.8" stroke-linecap="round"/>
      `;
    case 'bag_kitten':
      return `
        <path d="M16 18 C16 8, 32 8, 32 18" fill="none" stroke="#B45309" stroke-width="2.7" stroke-linecap="round"/>
        <path d="M11 31 L10 17 L19 22 H29 L38 17 L37 31 Q37 41 24 41 Q11 41 11 31 Z" fill="#FBBF24" stroke="#B45309" stroke-width="2.1" stroke-linejoin="round"/>
        <path d="M13 20 L17 22.5 L12.5 24 Z M35 20 L31 22.5 L35.5 24 Z" fill="#F9A8D4"/>
        <circle cx="19" cy="30" r="1.8" fill="#78350F"/><circle cx="29" cy="30" r="1.8" fill="#78350F"/>
        <path d="M22 33.5 Q24 36 26 33.5" fill="none" stroke="#78350F" stroke-width="1.8" stroke-linecap="round"/>
      `;
    case 'bag_cloud':
      return `
        <path d="M16 19 C16 9, 32 9, 32 19" fill="none" stroke="#3B82F6" stroke-width="2.6" stroke-linecap="round"/>
        <path d="M12 39 Q4 36 11 29 Q11 21 19 23 Q24 15 30 23 Q38 21 39 29 Q45 34 37 39 Z" fill="#BAE6FD" stroke="#60A5FA" stroke-width="2.1" stroke-linejoin="round"/>
        <path d="M18 31 Q24 35 30 31" fill="none" stroke="#FFFFFF" stroke-width="2.5" stroke-linecap="round"/>
      `;
    case 'bag_candy':
      return `
        <path d="M17 19 C17 9, 31 9, 31 19" fill="none" stroke="#9333EA" stroke-width="2.6" stroke-linecap="round"/>
        <path d="M15 24 L6 18 V39 L16 33 M33 24 L42 18 V39 L32 33" fill="#FDE047" stroke="#D97706" stroke-width="1.6" stroke-linejoin="round"/>
        <ellipse cx="24" cy="29" rx="12.5" ry="9.5" fill="#E879F9" stroke="#9333EA" stroke-width="2.1"/>
        <path d="M20 22 Q15 29 20 36 M28 22 Q33 29 28 36" fill="none" stroke="#FFFFFF" stroke-width="2" stroke-linecap="round"/>
      `;
    case 'bag_bunny':
      return `
        <path d="M16 18 C16 8, 32 8, 32 18" fill="none" stroke="#DB2777" stroke-width="2.6" stroke-linecap="round"/>
        <ellipse cx="17" cy="18" rx="3.4" ry="8.8" fill="#FFF1F2" stroke="#EC4899" stroke-width="1.8"/>
        <ellipse cx="31" cy="18" rx="3.4" ry="8.8" fill="#FFF1F2" stroke="#EC4899" stroke-width="1.8"/>
        <ellipse cx="17" cy="18.5" rx="1.4" ry="5" fill="#F9A8D4"/>
        <ellipse cx="31" cy="18.5" rx="1.4" ry="5" fill="#F9A8D4"/>
        <circle cx="24" cy="30.5" r="11.5" fill="#FFE4E6" stroke="#EC4899" stroke-width="2.1"/>
        <circle cx="20" cy="29" r="1.5" fill="#4A1D42"/><circle cx="28" cy="29" r="1.5" fill="#4A1D42"/>
        <path d="M22.5 32.5 L25.5 32.5 L24 34.4 Z" fill="#FB7185"/>
      `;
    case 'bag_ribbon':
      return `
        <path d="M16 18 C16 9, 32 9, 32 18" fill="none" stroke="#7C3AED" stroke-width="2.6" stroke-linecap="round"/>
        <rect x="10" y="18" width="28" height="21" rx="7.5" fill="#DDD6FE" stroke="#7C3AED" stroke-width="2.1"/>
        ${bowAt(24, 28, 6.2, '#F472B6', '#BE185D')}
      `;
    // ── Doc 40 新增 8 款特色包包（对齐视觉参考图 3）──
    case 'bag_strawberry':
      return `
        <path d="M16 17 C16 8, 32 8, 32 17" fill="none" stroke="#8B4D67" stroke-width="2.9" stroke-linecap="round"/>
        <path d="M11 19 C15 15, 33 15, 37 19 C35 31, 29 38, 24 41 C19 38, 13 31, 11 19 Z" fill="#FB5A7A" stroke="#BE185D" stroke-width="2.1" stroke-linejoin="round"/>
        <path d="M15 18 L24 11 L33 18 L27 21 L24 18.5 L21 21 Z" fill="#4D9E1E" stroke="#2F6B10" stroke-width="1.3" stroke-linejoin="round"/>
        <circle cx="18" cy="26" r="1.6" fill="#FEF3C7"/><circle cx="24" cy="27" r="1.6" fill="#FEF3C7"/><circle cx="30" cy="26" r="1.6" fill="#FEF3C7"/>
      `;
    case 'bag_butterfly':
      return `
        <path d="M16 17 C16 8, 32 8, 32 17" fill="none" stroke="#6B4C73" stroke-width="2.9" stroke-linecap="round"/>
        <path d="M23 24 C14 14, 5 18, 9 27 C11 30, 15 31, 18 30 C11 33, 12 41, 19 39 C22 38, 23 34, 23 30 Z" fill="#A78BFA" stroke="#6D28D9" stroke-width="2" stroke-linejoin="round"/>
        <path d="M25 24 C34 14, 43 18, 39 27 C37 30, 33 31, 30 30 C37 33, 36 41, 29 39 C26 38, 25 34, 25 30 Z" fill="#A78BFA" stroke="#6D28D9" stroke-width="2" stroke-linejoin="round"/>
        <ellipse cx="24" cy="29" rx="2.8" ry="8.8" fill="#FEF08A" stroke="#CA8A04" stroke-width="1.3"/>
      `;
    case 'bag_teddy_bear':
      return `
        <path d="M16 17 C16 8, 32 8, 32 17" fill="none" stroke="#7A5643" stroke-width="2.8" stroke-linecap="round"/>
        <circle cx="12.5" cy="19.5" r="5.5" fill="#B8885C" stroke="#7A5643" stroke-width="2"/>
        <circle cx="12.5" cy="19.5" r="2.6" fill="#E3C19C"/>
        <circle cx="35.5" cy="19.5" r="5.5" fill="#B8885C" stroke="#7A5643" stroke-width="2"/>
        <circle cx="35.5" cy="19.5" r="2.6" fill="#E3C19C"/>
        <rect x="10.5" y="18" width="27" height="22" rx="10" fill="#C6976A" stroke="#7A5643" stroke-width="2.1"/>
        <ellipse cx="24" cy="32.5" rx="6.5" ry="4.8" fill="#FDE68A"/>
        <circle cx="18.5" cy="27" r="1.8" fill="#4A2C1D"/><circle cx="29.5" cy="27" r="1.8" fill="#4A2C1D"/>
        <ellipse cx="24" cy="31" rx="2.4" ry="1.8" fill="#4A2C1D"/>
      `;
    case 'bag_pearl_purse':
      return `
        <path d="M16 17 C16 8, 32 8, 32 17" fill="none" stroke="#856578" stroke-width="2.8" stroke-linecap="round"/>
        <rect x="10" y="17.5" width="28" height="22.5" rx="6" fill="#FCE7F3" stroke="#9D758E" stroke-width="2.1"/>
        <circle cx="13.5" cy="19.5" r="2.5" fill="#FFFFFF" stroke="#C8A2B8" stroke-width="1"/>
        <circle cx="17.5" cy="22" r="2.5" fill="#FFFFFF" stroke="#C8A2B8" stroke-width="1"/>
        <circle cx="21.8" cy="23.5" r="2.5" fill="#FFFFFF" stroke="#C8A2B8" stroke-width="1"/>
        <circle cx="26.2" cy="23.5" r="2.5" fill="#FFFFFF" stroke="#C8A2B8" stroke-width="1"/>
        <circle cx="30.5" cy="22" r="2.5" fill="#FFFFFF" stroke="#C8A2B8" stroke-width="1"/>
        <circle cx="34.5" cy="19.5" r="2.5" fill="#FFFFFF" stroke="#C8A2B8" stroke-width="1"/>
      `;
    case 'bag_rainbow_tote':
      return `
        <path d="M16 16 C16 7, 32 7, 32 16" fill="none" stroke="#6B546B" stroke-width="2.9" stroke-linecap="round"/>
        <rect x="${10 - bulge}" y="16" width="${28 + bulge * 2}" height="24" rx="5.5" fill="#BAE6FD" stroke="#6B546B" stroke-width="2.1"/>
        <path d="M15 33 A9 9 0 0 1 33 33" fill="none" stroke="#FB7185" stroke-width="2.8" stroke-linecap="round"/>
        <path d="M17.6 33 A6.4 6.4 0 0 1 30.4 33" fill="none" stroke="#FBBF24" stroke-width="2.6" stroke-linecap="round"/>
        <path d="M20.2 33 A3.8 3.8 0 0 1 27.8 33" fill="none" stroke="#4ADE80" stroke-width="2.4" stroke-linecap="round"/>
        <path d="M22.4 33 A1.6 1.6 0 0 1 25.6 33" fill="none" stroke="#A78BFA" stroke-width="2.2" stroke-linecap="round"/>
      `;
    case 'bag_daisy_tote':
      return `
        <path d="M16 16 C16 7, 32 7, 32 16" fill="none" stroke="#7A5E6A" stroke-width="2.9" stroke-linecap="round"/>
        <rect x="${10 - bulge}" y="16" width="${28 + bulge * 2}" height="24" rx="5.5" fill="#FEF08A" stroke="#7A5E6A" stroke-width="2.1"/>
        ${[0, 60, 120, 180, 240, 300]
          .map(
            (deg) =>
              `<ellipse cx="24" cy="22" rx="2.6" ry="5.6" transform="rotate(${deg} 24 28)" fill="#FFFFFF"/>`,
          )
          .join('')}
        <circle cx="24" cy="28" r="3.4" fill="#F97316"/>
      `;
    case 'bag_unicorn_backpack':
      return `
        <path d="M17 16 C17 9, 31 9, 31 16" fill="none" stroke="#7A6582" stroke-width="2.6" stroke-linecap="round"/>
        <rect x="${10.5 - bulge}" y="16" width="${27 + bulge * 2}" height="24.5" rx="8.5" fill="#E9D5FF" stroke="#7A6582" stroke-width="2.1"/>
        <polygon points="24,6 20.5,17.5 27.5,17.5" fill="#FDE047" stroke="#A16207" stroke-width="1.6" stroke-linejoin="round"/>
        <circle cx="17.5" cy="25.5" r="1.9" fill="#5B3A6E"/><circle cx="30.5" cy="25.5" r="1.9" fill="#5B3A6E"/>
        <rect x="16" y="30" width="16" height="6.8" rx="3.4" fill="#F9A8D4" stroke="#C084FC" stroke-width="1.2"/>
      `;
    case 'bag_moon_backpack':
      return `
        <path d="M17 15 C17 8, 31 8, 31 15" fill="none" stroke="#5B6E8A" stroke-width="2.8" stroke-linecap="round"/>
        <rect x="${10.5 - bulge}" y="15" width="${27 + bulge * 2}" height="25.5" rx="8.5" fill="#93C5FD" stroke="#5B6E8A" stroke-width="2.1"/>
        <path d="M27.5 20.5 A7.8 7.8 0 1 0 27.5 34.5 A6.2 6.2 0 1 1 27.5 20.5 Z" fill="#FEF08A" stroke="#D97706" stroke-width="1.3" stroke-linejoin="round"/>
      `;
    default:
      break;
  }

  // 2) 7 种基础实体包具轮廓
  if (defId === 'carry.backpack.basic' || defId === 'carry.backpack.large') {
    const w = defId === 'carry.backpack.large' ? 30 : 27;
    const x = 24 - w / 2;
    const bpBody = skinId ? body : defId === 'carry.backpack.large' ? '#60A5FA' : '#C4B5FD';
    const bpStroke = defId === 'carry.backpack.large' ? '#1E40AF' : '#6D28D9';
    return `
      <path d="M17.5 13 C17.5 7, 30.5 7, 30.5 13" fill="none" stroke="${bpStroke}" stroke-width="2.6" stroke-linecap="round"/>
      <rect x="${x - bulge}" y="13" width="${w + bulge * 2}" height="27.5" rx="9" fill="${bpBody}" stroke="${bpStroke}" stroke-width="2.2"/>
      ${starPath(24, 21.5, 4.8, '#FEF9C3')}
      <rect x="${x + 4.5}" y="28" width="${w - 9}" height="9" rx="3.5" fill="${accent}" stroke="#B45309" stroke-width="1.4"/>
    `;
  }
  if (defId === 'carry.canvas.tote') {
    return `
      <path d="M16 15 C16 6, 32 6, 32 15" fill="none" stroke="#B45309" stroke-width="2.6" stroke-linecap="round"/>
      <path d="M${11 - bulge} 15 L${37 + bulge} 15 L${35 + bulge} 39 L${13 - bulge} 39 Z" fill="${body}" stroke="#B45309" stroke-width="2.2" stroke-linejoin="round"/>
      ${fullRatio > 0 ? '<circle cx="20" cy="13" r="3.5" fill="#EF4444"/><circle cx="28" cy="13" r="3.2" fill="#34D399"/>' : ''}
      ${starPath(24, 28, 6, accent)}
    `;
  }
  if (defId === 'carry.shopping_bag') {
    return `
      <path d="M17 15 C17 7, 31 7, 31 15" fill="none" stroke="${accent}" stroke-width="2.6" stroke-linecap="round"/>
      <path d="M11 15 L37 15 L36 39 L12 39 Z" fill="${body}" stroke="${accent}" stroke-width="2.2" stroke-linejoin="round"/>
      <path d="M12 20 L36 20" stroke="#FFFFFF" stroke-width="1.6" opacity="0.75"/>
      ${heartPath(24, 29, 5.2, accent)}
    `;
  }
  if (defId === 'carry.basket') {
    return `
      <path d="M15 17 C15 6, 33 6, 33 17" fill="none" stroke="#92400E" stroke-width="2.8" stroke-linecap="round"/>
      <path d="M10 17 L38 17 L34 38 L14 38 Z" fill="${body}" stroke="#92400E" stroke-width="2.2" stroke-linejoin="round"/>
      <path d="M12 24 L36 24 M13 31 L35 31 M18 17 L19 38 M24 17 L24 38 M30 17 L29 38" stroke="#B45309" stroke-width="1.4"/>
      <circle cx="19" cy="15" r="2.6" fill="#FB7185"/><circle cx="29" cy="15" r="2.6" fill="#F472B6"/>
    `;
  }
  if (defId === 'carry.handbag.large') {
    return `
      <path d="M16 17 C16 9, 32 9, 32 17" fill="none" stroke="${stroke}" stroke-width="2.6" stroke-linecap="round"/>
      <rect x="${9 - bulge}" y="17" width="${30 + bulge * 2}" height="21" rx="7" fill="${body}" stroke="${stroke}" stroke-width="2.2"/>
      <path d="M12 23 Q24 27 36 23" fill="none" stroke="#FFFFFF" stroke-width="1.8" opacity="0.8"/>
      <rect x="21" y="24" width="6" height="4.5" rx="1.5" fill="${accent}" stroke="${stroke}" stroke-width="1.2"/>
    `;
  }
  return `
    <path d="M17 18 C17 10, 31 10, 31 18" fill="none" stroke="${stroke}" stroke-width="2.5" stroke-linecap="round"/>
    <path d="M12 18 Q24 15 36 18 L35 36 Q24 40 13 36 Z" fill="${body}" stroke="${stroke}" stroke-width="2.2" stroke-linejoin="round"/>
    ${heartPath(24, 27, 5, accent)}
  `;
}

/** 独立可复用包具图标 SVG（用于 HUD、My Bags 面板、衣柜、玄关挂架、商店与双容器标题） */
export function renderBagIconSVG(defId: BagDefId, skinId?: string, size = 36, fullRatio = 0, label?: string): string {
  const inner = renderBagArtworkInner(defId, skinId, fullRatio);
  const aria = label ? ` role="img" aria-label="${label}"` : ' aria-hidden="true"';
  return scopeIds(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" width="${size}" height="${size}"${aria}>${inner}</svg>`,
    svgUid(),
  );
}

/**
 * 统一手持物内部 SVG 片段（基准 viewBox 0 0 60 60，手握点大致位于下半部中心 (22, 46) 或 (30, 46)）。
 * 覆盖全部 6 款原有魔法棒 + 8 款新增手持物（对齐视觉参考图 3）。
 */
export function renderHandheldArtworkInner(itemId: string, opts?: { rainbowGradId?: string }): string {
  const def = WEARABLE_HANDHELD_MAP[itemId];
  const c = def?.color ?? '#F472B6';
  switch (itemId) {
    case 'wand_star':
      return `<line x1="14" y1="48" x2="34" y2="28" stroke="#F472B6" stroke-width="5" stroke-linecap="round"/>
        <path d="M38 10 L42 19 L52 20 L44 27 L46 36 L38 31 L30 36 L32 27 L24 20 L34 19 Z" fill="#FDE047" stroke="#D97706" stroke-width="1.8"/>`;
    case 'wand_heart':
      return `<line x1="14" y1="48" x2="34" y2="28" stroke="#FB7185" stroke-width="5" stroke-linecap="round"/>
        ${heartPath(40, 22, 11.5, '#FB7185', '#BE185D')}
        <circle cx="37" cy="19" r="2.2" fill="#FFFFFF" opacity="0.75"/>`;
    case 'wand_rainbow': {
      const gid = opts?.rainbowGradId ?? `miniRainbow${itemId}`;
      return `<defs><linearGradient id="${gid}" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#FF7EB6"/><stop offset="50%" stop-color="#C084FC"/><stop offset="100%" stop-color="#38BDF8"/></linearGradient></defs>
        <line x1="14" y1="48" x2="34" y2="28" stroke="#C084FC" stroke-width="5" stroke-linecap="round"/>
        <path d="M38 10 L42 19 L52 20 L44 27 L46 36 L38 31 L30 36 L32 27 L24 20 L34 19 Z" fill="url(#${gid})" stroke="#D97706" stroke-width="1.8"/>`;
    }
    case 'wand_moon':
      return `<path d="M12 49 L37 24" stroke="${c}" stroke-width="5" stroke-linecap="round"/>
        <g transform="translate(40 20) scale(1.25)"><path d="M3 -11 A12 12 0 1 0 9 8 A10 10 0 0 1 3 -11 Z" fill="#FDE047" stroke="#D97706" stroke-width="1"/></g>`;
    case 'wand_flower':
      return `<path d="M12 49 L37 24" stroke="${c}" stroke-width="5" stroke-linecap="round"/>
        ${flowerAt(40, 20, 10, '#F472B6', '#FDE047')}`;
    case 'wand_snow':
      return `<path d="M12 49 L37 24" stroke="${c}" stroke-width="5" stroke-linecap="round"/>
        ${snowflakeAt(40, 20, 12, '#38BDF8')}`;
    // ── Doc 40 新增 8 款手持物（对齐视觉参考图 3）──
    case 'wand_butterfly':
      return `<line x1="25" y1="50" x2="35" y2="24" stroke="#B794F4" stroke-width="5.2" stroke-linecap="round"/>
        <g transform="translate(36 22) rotate(22)">
          <path d="M0 0 C-14 -12, -20 4, -5 5 C-15 11, -6 17, 0 6 Z" fill="#F9A8D4" stroke="#DB2777" stroke-width="1.8" stroke-linejoin="round"/>
          <path d="M0 0 C14 -12, 20 4, 5 5 C15 11, 6 17, 0 6 Z" fill="#F472B6" stroke="#DB2777" stroke-width="1.8" stroke-linejoin="round"/>
          <ellipse cx="0" cy="3" rx="2.1" ry="6" fill="#BE185D"/>
        </g>`;
    case 'wand_crystal':
      return `<line x1="20" y1="51" x2="35" y2="27" stroke="#A78BFA" stroke-width="5.4" stroke-linecap="round"/>
        <polygon points="41,7 51,21 37,33 27,19" fill="#DDD6FE" stroke="#7C3AED" stroke-width="2" stroke-linejoin="round"/>
        <polygon points="41,7 51,21 39,20" fill="#FFFFFF" opacity="0.65"/>`;
    case 'handheld_flower_bouquet':
      return `<polygon points="16,25 44,25 30,52" fill="#FBCFE8" stroke="#DB2777" stroke-width="1.8" stroke-linejoin="round"/>
        <circle cx="19" cy="21" r="9.2" fill="#FB7185"/>
        <circle cx="19" cy="21" r="3" fill="#FFF7ED"/>
        <circle cx="41" cy="21" r="9.2" fill="#FB7185"/>
        <circle cx="41" cy="21" r="3" fill="#FFF7ED"/>
        <circle cx="30" cy="19" r="9.5" fill="#FBBF24"/>
        <circle cx="30" cy="19" r="3.2" fill="#FFFFFF"/>`;
    case 'handheld_teddy_plush':
      return `<circle cx="18" cy="15" r="6" fill="#B8885C" stroke="#7A5643" stroke-width="1.8"/>
        <circle cx="42" cy="15" r="6" fill="#B8885C" stroke="#7A5643" stroke-width="1.8"/>
        <ellipse cx="30" cy="43" rx="12" ry="11" fill="#C6976A" stroke="#7A5643" stroke-width="1.8"/>
        <ellipse cx="30" cy="24" rx="14" ry="12" fill="#C6976A" stroke="#7A5643" stroke-width="1.8"/>
        <ellipse cx="30" cy="28" rx="6.2" ry="4.5" fill="#FDE68A"/>
        <circle cx="24" cy="22.5" r="1.8" fill="#4A2C1D"/><circle cx="36" cy="22.5" r="1.8" fill="#4A2C1D"/>
        <ellipse cx="30" cy="26.5" rx="2.3" ry="1.7" fill="#4A2C1D"/>`;
    case 'handheld_bubble_wand':
      return `<line x1="27" y1="33" x2="27" y2="52" stroke="#F472B6" stroke-width="6.5" stroke-linecap="round"/>
        <circle cx="27" cy="23" r="10.5" fill="none" stroke="#F472B6" stroke-width="5.2"/>
        <circle cx="44" cy="17" r="7.5" fill="#7DD3FC" fill-opacity="0.45" stroke="#38BDF8" stroke-width="2"/>
        <circle cx="41.5" cy="14.5" r="2" fill="#FFFFFF" opacity="0.85"/>`;
    case 'handheld_lace_fan':
      return `<path d="M30 50 L8 25 A28 28 0 0 1 52 25 Z" fill="#FBCFE8" stroke="#B8769E" stroke-width="2" stroke-linejoin="round"/>
        <path d="M30 48 L16 20 M30 48 L24 17 M30 48 L36 17 M30 48 L44 20" stroke="#FFFFFF" stroke-width="1.8" stroke-linecap="round"/>
        <path d="M9 25 Q30 10 51 25" fill="none" stroke="#FFFFFF" stroke-width="2.2" stroke-dasharray="3 3"/>`;
    case 'handheld_star_lantern':
      return `<path d="M30 22 V11 H39" fill="none" stroke="#B4843E" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/>
        ${starPath(30, 36, 17, '#FDE68A', '#B4843E')}
        <circle cx="30" cy="36" r="4.5" fill="#FFFBEB" opacity="0.85"/>`;
    case 'handheld_rainbow_pinwheel':
      return `<line x1="30" y1="31" x2="24" y2="53" stroke="#C49A6C" stroke-width="3.8" stroke-linecap="round"/>
        <path d="M30 28 L13 18 L27 11 Z" fill="#FB7185"/>
        <path d="M30 28 L39 11 L47 26 Z" fill="#FBBF24"/>
        <path d="M30 28 L45 39 L29 45 Z" fill="#4ADE80"/>
        <path d="M30 28 L15 39 L12 24 Z" fill="#60A5FA"/>
        <circle cx="30" cy="28" r="3.6" fill="#FFFFFF" stroke="#94A3B8" stroke-width="1.2"/>`;
    // ── 55 号 §5.14 新增 8 款手持玩具：都以「下半部中心 (24, 44)」为握点，图案画在以 x=30 为中轴的画布里再整体左移 6 ──
    case 'handheld_star_balloon':
      return `<g transform="translate(-6 0)"><path d="M30 50 Q26 42 30 32" fill="none" stroke="#94A3B8" stroke-width="1.8"/><path d="M27 32 L30 36 L33 32 Z" fill="${def?.accent ?? '#F59E0B'}" stroke="${shadeOf(def)}" stroke-width="1.2" stroke-linejoin="round"/>${starPath(30, 19, 16, c, def?.accent ?? '#F59E0B')}<ellipse cx="24" cy="13" rx="3" ry="5.5" transform="rotate(-26 24 13)" fill="#FFFFFF" opacity=".6"/></g>`;
    case 'handheld_toy_rocket':
      return `<g transform="translate(-6 0)"><path d="M22 34 L12 46 L22 43 Z M38 34 L48 46 L38 43 Z" fill="${c}" stroke="${shadeOf(def)}" stroke-width="1.6" stroke-linejoin="round"/><path d="M26 42 Q30 53 34 42 Z" fill="#FDE047" stroke="#F59E0B" stroke-width="1.4"/><path d="M30 5 C39 12 41 26 38 43 L22 43 C19 26 21 12 30 5 Z" fill="#FFFFFF" stroke="${shadeOf(def)}" stroke-width="2"/><path d="M30 5 C35 9 38 14 39.4 19 L20.6 19 C22 14 25 9 30 5 Z" fill="${c}" stroke="${shadeOf(def)}" stroke-width="1.6"/><circle cx="30" cy="28" r="5.6" fill="#BAE6FD" stroke="#0284C7" stroke-width="1.8"/><circle cx="28" cy="26" r="1.6" fill="#FFFFFF"/></g>`;
    case 'handheld_toy_dinosaur':
      return `<g transform="translate(-6 0)"><path d="M20 37 L10 42 L19 46 Z" fill="${c}" stroke="${shadeOf(def)}" stroke-width="1.6" stroke-linejoin="round"/><ellipse cx="31" cy="41" rx="16" ry="12" fill="${c}" stroke="${shadeOf(def)}" stroke-width="2"/><ellipse cx="31" cy="44" rx="9" ry="7" fill="${def?.accent ?? '#FBBF24'}" opacity=".85"/><path d="M21 12 L24 4 L27 11 Z M27 9 L30 1 L33 9 Z M33 10 L37 3 L39 12 Z" fill="${def?.accent ?? '#FBBF24'}" stroke="${shadeOf(def)}" stroke-width="1.2" stroke-linejoin="round"/><circle cx="30" cy="21" r="12.5" fill="${c}" stroke="${shadeOf(def)}" stroke-width="2"/><circle cx="26" cy="20" r="2.1" fill="#1F2937"/><circle cx="35" cy="20" r="2.1" fill="#1F2937"/><circle cx="26.7" cy="19.3" r=".7" fill="#FFFFFF"/><circle cx="35.7" cy="19.3" r=".7" fill="#FFFFFF"/><path d="M26 26 Q30 29.5 34 26" fill="none" stroke="${shadeOf(def)}" stroke-width="1.6" stroke-linecap="round"/><circle cx="28.4" cy="24" r=".8" fill="${shadeOf(def)}"/><circle cx="31.6" cy="24" r=".8" fill="${shadeOf(def)}"/></g>`;
    case 'handheld_toy_robot':
      return `<g transform="translate(-6 0)"><line x1="30" y1="8" x2="30" y2="3" stroke="${shadeOf(def)}" stroke-width="2"/><circle cx="30" cy="3" r="2.4" fill="${def?.accent ?? '#FDE047'}"/><path d="M17 31 L11 38 M43 31 L49 38" stroke="${shadeOf(def)}" stroke-width="3.4" stroke-linecap="round"/><rect x="17" y="26" width="26" height="20" rx="4" fill="${c}" stroke="${shadeOf(def)}" stroke-width="2"/><rect x="24" y="31" width="12" height="9" rx="2" fill="${def?.accent ?? '#FDE047'}"/><rect x="21" y="46" width="7" height="5" rx="1.6" fill="${shadeOf(def)}"/><rect x="32" y="46" width="7" height="5" rx="1.6" fill="${shadeOf(def)}"/><rect x="20" y="8" width="20" height="15" rx="4" fill="${c}" stroke="${shadeOf(def)}" stroke-width="2"/><circle cx="26" cy="15" r="2.6" fill="#FFFFFF"/><circle cx="34" cy="15" r="2.6" fill="#FFFFFF"/><rect x="25" y="19" width="10" height="1.8" rx=".9" fill="${shadeOf(def)}"/></g>`;
    case 'handheld_toy_mic':
      return `<g transform="translate(-6 0)"><path d="M30 52 L30 34" stroke="${def?.accent ?? '#F472B6'}" stroke-width="7" stroke-linecap="round"/><circle cx="30" cy="22" r="12.5" fill="${c}" stroke="${shadeOf(def)}" stroke-width="2"/><path d="M19.5 18.5 H40.5 M18 22.5 H42 M19.5 26.5 H40.5 M26 11.5 V32.5 M30 10.5 V33.5 M34 11.5 V32.5" stroke="#FFFFFF" stroke-width="1" opacity=".55" fill="none"/><ellipse cx="25" cy="15.5" rx="3" ry="4.5" transform="rotate(-28 25 15.5)" fill="#FFFFFF" opacity=".55"/></g>`;
    case 'handheld_ribbon_wand':
      return `<g transform="translate(-6 0)"><path d="M34 22 C44 8 56 10 54 22" fill="none" stroke="${def?.accent ?? '#FDE047'}" stroke-width="3" stroke-linecap="round"/><path d="M34 22 C28 10 14 8 10 18" fill="none" stroke="#F472B6" stroke-width="3" stroke-linecap="round"/><path d="M34 22 C46 14 50 24 44 32 C40 37 46 42 52 40" fill="none" stroke="${c}" stroke-width="3" stroke-linecap="round"/><path d="M24 52 L34 22" stroke="${shadeOf(def)}" stroke-width="3.6" stroke-linecap="round"/><circle cx="34" cy="22" r="3.2" fill="#FDE047"/></g>`;
    case 'handheld_mini_kite':
      return `<g transform="translate(-6 0)"><path d="M30 42 Q24 48 30 52 Q36 56 30 59" fill="none" stroke="${shadeOf(def)}" stroke-width="1.6"/><path d="M24 46 L30 49 M36 55 L30 52" stroke="${def?.accent ?? '#BAE6FD'}" stroke-width="3" stroke-linecap="round"/><path d="M30 4 L45 23 L30 42 L15 23 Z" fill="${c}" stroke="${shadeOf(def)}" stroke-width="2" stroke-linejoin="round"/><path d="M30 4 V42 M15 23 H45" stroke="#FFFFFF" stroke-width="1.6" opacity=".8"/><path d="M30 4 L45 23 L30 23 Z" fill="${def?.accent ?? '#BAE6FD'}"/></g>`;
    case 'handheld_toy_drum':
      return `<g transform="translate(-6 0)"><path d="M13 6 L29 24 M47 6 L31 24" stroke="#B794F4" stroke-width="2.8" stroke-linecap="round"/><circle cx="13" cy="6" r="2.6" fill="#FDE047" stroke="#B45309" stroke-width="1"/><circle cx="47" cy="6" r="2.6" fill="#FDE047" stroke="#B45309" stroke-width="1"/><path d="M14 24 L14 44 A16 6 0 0 0 46 44 L46 24 Z" fill="${c}" stroke="${shadeOf(def)}" stroke-width="2"/><path d="M14 31 L22 38 L30 31 L38 38 L46 31" fill="none" stroke="${def?.accent ?? '#FDE68A'}" stroke-width="2.2" stroke-linejoin="round"/><ellipse cx="30" cy="24" rx="16" ry="5.5" fill="#FFF7ED" stroke="${shadeOf(def)}" stroke-width="2"/></g>`;
    default:
      return `<line x1="14" y1="48" x2="34" y2="28" stroke="${c}" stroke-width="5" stroke-linecap="round"/>
        ${starPath(39, 21, 11, '#FDE047', '#D97706')}`;
  }
}

/** 独立可复用手持物图标 SVG（用于衣柜、商店、魔镜与预览） */
export function renderHandheldIconSVG(itemId: string, size = 54, label?: string): string {
  const aria = label ? ` role="img" aria-label="${label}"` : ' aria-hidden="true"';
  const inner = renderHandheldArtworkInner(itemId);
  return scopeIds(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 60 60" width="${size}" height="${size}"${aria}>${inner}</svg>`,
    svgUid(),
  );
}

/** 顶部 HUD 背包快捷按钮专用紧凑 SVG */
export function renderHudBagsIconSVG(equippedCount: number, size = 24): string {
  const fill = equippedCount > 0 ? '#F472B6' : '#CBD5E1';
  const pocket = equippedCount > 0 ? '#FEF08A' : '#F1F5F9';
  const stroke = equippedCount > 0 ? '#9D174D' : '#64748B';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 36" width="${size}" height="${size}" aria-hidden="true">
    <path d="M13 10 C13 6, 23 6, 23 10" fill="none" stroke="${stroke}" stroke-width="2.4" stroke-linecap="round"/>
    <rect x="7" y="10" width="22" height="21" rx="7" fill="${fill}" stroke="${stroke}" stroke-width="2"/>
    <rect x="11" y="20" width="14" height="8" rx="3" fill="${pocket}" stroke="${stroke}" stroke-width="1.4"/>
    <circle cx="18" cy="15.5" r="2" fill="#FFFFFF"/>
  </svg>`;
}

type BagArtwork = Pick<BagInstance, 'instanceId' | 'defId' | 'skinId'>;
export interface CharacterEquippedBagsView {
  readonly backBag?: BagArtwork | null;
  readonly leftHandBag?: BagArtwork | null;
  readonly rightHandBag?: BagArtwork | null;
  /** 实体手持物（魔杖/花束/玩偶/泡泡棒/扇子/灯笼/风车等，与手提包互斥占手槽） */
  readonly leftHandheldId?: string | null;
  readonly rightHandheldId?: string | null;
}

type BagArtworkPieceRef = Pick<BagInstance, 'instanceId' | 'defId' | 'skinId'>;

export function renderHandBagMarkup(bag: BagArtworkPieceRef, hand: AnatomicalSide, x: number, y: number, scale = 1.28): string {
    const inner = scopeIds(renderBagArtworkInner(bag.defId, bag.skinId), svgUid());
    return `<g class="layer-equipped-handbag" data-bag-id="${bag.instanceId}" data-grip="${HANDBAG_GRIP.kind}" data-grip-point="${HANDBAG_GRIP.localGripPoint.x},${HANDBAG_GRIP.localGripPoint.y}" data-hand="${hand}" transform="translate(${x} ${y}) scale(${scale}) translate(${-HANDBAG_GRIP.localGripPoint.x} ${-HANDBAG_GRIP.localGripPoint.y})">${inner}</g>`;
}

export function handheldGripPointOf(itemId: string): { readonly x: number; readonly y: number } {
    if (
      itemId === 'wand_star' ||
      itemId === 'wand_heart' ||
      itemId === 'wand_rainbow' ||
      itemId === 'wand_moon' ||
      itemId === 'wand_flower' ||
      itemId === 'wand_snow'
    ) {
      return { x: 18, y: 44 };
    }
    if (itemId === 'wand_butterfly') return { x: 27, y: 44 };
    return HANDHELD_GRIP.localGripPoint;
}

export function renderHandheldMarkup(itemId: string, hand: AnatomicalSide, x: number, y: number, mirrorX: boolean, scale = 1.38): string {
    if (itemId==='umbrella_basic'||itemId==='umbrella_folded') {
      const canopy = itemId==='umbrella_basic' ?
        '<path d="M-108 -205Q-82 -262 0 -262T108 -205Q81 -220 54 -205Q27 -220 0 -205Q-27 -220 -54 -205Q-81 -220 -108 -205Z" fill="#6ADADF" stroke="#387A98" stroke-width="3"/><path d="M-54 -205Q-46 -249 0 -262Q-17 -236 0 -205Q-27 -220 -54 -205M54 -205Q46 -249 0 -262Q17 -236 0 -205Q27 -220 54 -205" fill="#FFF5B8"/><path d="M0 -259V-268" stroke="#387A98" stroke-width="6"/>' :
        '<path d="M-12 9L0 72L12 9Q0 17 -12 9" fill="#6ADADF" stroke="#387A98" stroke-width="3"/>';
      const lift = itemId === 'umbrella_basic' ? 18 : 0;
      return `<g class="layer-equipped-handheld" data-handheld-id="${itemId}" data-grip-point="0,0" pointer-events="none" data-hand="${hand}" transform="translate(${x} ${y})"><path d="M0 ${lift ? lift - 257 : -16}V${itemId==='umbrella_basic'?10:23}q0 15 12 10" fill="none" stroke="#665B78" stroke-width="6" stroke-linecap="round"/><g transform="translate(0 ${lift})">${canopy}</g></g>`;
    }
    const inner = scopeIds(renderHandheldArtworkInner(itemId), svgUid());
    const sx = mirrorX ? -scale : scale;
    const grip = handheldGripPointOf(itemId);
    return `<g class="layer-equipped-handheld" data-handheld-id="${itemId}" data-grip="${HANDHELD_GRIP.kind}" data-grip-point="${grip.x},${grip.y}" data-hand="${hand}" transform="translate(${x} ${y}) scale(${sx} ${scale}) translate(${-grip.x} ${-grip.y})">${inner}</g>`;
}


/** 某只解剖手此刻拿着什么：手提包（handle）、手持物（grip）还是空手（null） */
export function heldInHand(bags: CharacterEquippedBagsView | undefined, side: AnatomicalSide): 'bag' | 'handheld' | null {
  if (!bags) return null;
  if (side === 'left') return bags.leftHandBag ? 'bag' : bags.leftHandheldId ? 'handheld' : null;
  return bags.rightHandBag ? 'bag' : bags.rightHandheldId ? 'handheld' : null;
}

/**
 * 统一角色四向物理包具与手持物附着层（坐标基于标准 320×400 纸娃娃画布）。
 * 物品的抓握点落在 `resolveLimbPose` 给出的真实掌心上（不再用通用挂点表）：
 * - front（down）：双肩包肩带与背侧轮廓 + 解剖右手（画布左侧）/ 解剖左手（画布右侧）；
 * - back（up）：完整双肩包背体 + 解剖左手（画布左侧）/ 解剖右手（画布右侧）；
 * - side（left/right）：严格按解剖左右手区分近侧（前层）/ 远侧（背层），转向不互换所有权。
 */
export function renderEquippedBagsLayers(
  facing: FacingDir,
  bags: CharacterEquippedBagsView | undefined,
  hands: { readonly left: HandAnchor; readonly right: HandAnchor },
): { backLayer: string; sideStrapLayer: string; frontLayer: string } {
  if (!bags) return { backLayer: '', sideStrapLayer: '', frontLayer: '' };
  let backLayer = '';
  let sideStrapLayer = '';
  let frontLayer = '';

  if (bags.backBag) {
    const { body, accent, stroke } = bagColors(bags.backBag.defId, bags.backBag.skinId);
    const large = bags.backBag.defId === 'carry.backpack.large';
    const skinId = bags.backBag.skinId;
    if (facing === 'down') {
      const hornPeek =
        skinId === 'bag_unicorn_backpack'
          ? `<polygon points="160,178 151,206 169,206" fill="#FDE047" stroke="#A16207" stroke-width="2"/>`
          : '';
      backLayer += `<g class="layer-equipped-backpack-behind" data-bag-id="${bags.backBag.instanceId}">
        ${hornPeek}
        <rect x="${large ? 110 : 116}" y="206" width="${large ? 100 : 88}" height="${large ? 84 : 74}" rx="20" fill="${body}" stroke="${stroke}" stroke-width="2.6"/>
      </g>`;
      frontLayer += `<g class="layer-equipped-backpack-straps" data-bag-id="${bags.backBag.instanceId}">
        <path d="M132 198 C126 222, 128 244, 134 260" fill="none" stroke="${body}" stroke-width="8" stroke-linecap="round"/>
        <path d="M132 198 C126 222, 128 244, 134 260" fill="none" stroke="#FFFFFF" stroke-width="2" stroke-dasharray="4 4" stroke-linecap="round"/>
        <path d="M188 198 C194 222, 192 244, 186 260" fill="none" stroke="${body}" stroke-width="8" stroke-linecap="round"/>
        <path d="M188 198 C194 222, 192 244, 186 260" fill="none" stroke="#FFFFFF" stroke-width="2" stroke-dasharray="4 4" stroke-linecap="round"/>
      </g>`;
    } else if (facing === 'up') {
      // 背面直接复用统一包具艺术（含独角兽角、月亮、星星等真实皮肤特征）
      const bpInner = scopeIds(renderBagArtworkInner(bags.backBag.defId, skinId), svgUid());
      const scale = large ? 3.15 : 2.85;
      frontLayer += `<g class="layer-equipped-backpack-back" data-bag-id="${bags.backBag.instanceId}" transform="translate(160 236) scale(${scale}) translate(-24 -25)">${bpInner}</g>`;
    } else {
      const sideHorn =
        skinId === 'bag_unicorn_backpack'
          ? `<polygon points="116,184 112,206 128,206" fill="#FDE047" stroke="#A16207" stroke-width="2"/>`
          : '';
      backLayer += `<g class="layer-equipped-backpack-side" data-bag-id="${bags.backBag.instanceId}">
        ${sideHorn}
        <rect x="${large ? 102 : 110}" y="204" width="${large ? 44 : 36}" height="${large ? 84 : 74}" rx="15" fill="${body}" stroke="${stroke}" stroke-width="2.8"/>
        <rect x="${large ? 104 : 112}" y="244" width="18" height="30" rx="7" fill="${accent}" stroke="${stroke}" stroke-width="2"/>
      </g>`;
      sideStrapLayer += `<g class="layer-equipped-backpack-side-strap" data-bag-id="${bags.backBag.instanceId}">
        <path d="M144 205 C168 197, 181 215, 177 240 C174 254, 158 261, 143 261" fill="none" stroke="${stroke}" stroke-width="10.2" stroke-linecap="round"/>
        <path d="M144 205 C168 197, 181 215, 177 240 C174 254, 158 261, 143 261" fill="none" stroke="${body}" stroke-width="6.8" stroke-linecap="round"/>
        <path d="M144 205 C168 197, 181 215, 177 240 C174 254, 158 261, 143 261" fill="none" stroke="#FFFFFF" stroke-width="1.6" stroke-dasharray="3.5 3.5" stroke-linecap="round" opacity="0.88"/>
      </g>`;
    }
  }

  // 49 号 §5：手里拿的东西带 data-hand，走路时跟真实掌心一起动（渲染层只给这个组加增量 transform，不重建）
  const drawHandBagAt = (bag: BagArtwork, hand: AnatomicalSide, x: number, y: number, scale = 1.28): string =>
    renderHandBagMarkup(bag, hand, x, y, scale);
  const drawHandheldAt = (itemId: string, hand: AnatomicalSide, x: number, y: number, mirrorX: boolean, scale = 1.38): string =>
    renderHandheldMarkup(itemId, hand, x, y, mirrorX, scale);

  // 解剖左右手映射（锚点来自 resolveLimbPose：side / slot / palm 已经按朝向与姿势解析好）
  if (facing === 'down') {
    if (bags.rightHandBag) frontLayer += drawHandBagAt(bags.rightHandBag, 'right', hands.right.palm.x, hands.right.palm.y);
    else if (bags.rightHandheldId) frontLayer += drawHandheldAt(bags.rightHandheldId, 'right', hands.right.palm.x, hands.right.palm.y, true);
    if (bags.leftHandBag) frontLayer += drawHandBagAt(bags.leftHandBag, 'left', hands.left.palm.x, hands.left.palm.y);
    else if (bags.leftHandheldId) frontLayer += drawHandheldAt(bags.leftHandheldId, 'left', hands.left.palm.x, hands.left.palm.y, false);
  } else if (facing === 'up') {
    // 背面：双肩包留在最外层（frontLayer，叠在后发之上）；手提包与手持物归入侧手层（backLayer，位于裙裤外侧、后发之下）
    if (bags.leftHandBag) backLayer += drawHandBagAt(bags.leftHandBag, 'left', hands.left.palm.x, hands.left.palm.y);
    else if (bags.leftHandheldId) backLayer += drawHandheldAt(bags.leftHandheldId, 'left', hands.left.palm.x, hands.left.palm.y, true);
    if (bags.rightHandBag) backLayer += drawHandBagAt(bags.rightHandBag, 'right', hands.right.palm.x, hands.right.palm.y);
    else if (bags.rightHandheldId) backLayer += drawHandheldAt(bags.rightHandheldId, 'right', hands.right.palm.x, hands.right.palm.y, false);
  } else {
    const near = hands.left.layer === 'front' ? hands.left : hands.right;
    const far = near === hands.left ? hands.right : hands.left;
    const nearBag = near.side === 'left' ? bags.leftHandBag : bags.rightHandBag;
    const farBag = far.side === 'left' ? bags.leftHandBag : bags.rightHandBag;
    const nearItem = near.side === 'left' ? bags.leftHandheldId : bags.rightHandheldId;
    const farItem = far.side === 'left' ? bags.leftHandheldId : bags.rightHandheldId;
    if (nearBag) frontLayer += drawHandBagAt(nearBag, near.side, near.palm.x, near.palm.y, 1.15);
    else if (nearItem) frontLayer += drawHandheldAt(nearItem, near.side, near.palm.x, near.palm.y, false, 1.24);
    if (farBag) backLayer += drawHandBagAt(farBag, far.side, far.palm.x, far.palm.y, 1.05);
    else if (farItem) backLayer += drawHandheldAt(farItem, far.side, far.palm.x, far.palm.y, false, 1.1);
  }

  return { backLayer, sideStrapLayer, frontLayer };
}

// 55 号 §5.14 的 8 款手持玩具款式表在 handheldDesigns.ts（纯数据，目录生成器也读它）；这里转发给原来的调用方
export { HANDHELD_DESIGNS, handheldDesignOf, type HandheldDesign } from './handheldDesigns';

/** 手持物的描边色：主色压暗一档（实体手持目录只登记了主色和点缀色） */
function shadeOf(def: WearableHandheldDef | undefined): string {
  const hex = def?.color ?? '#F472B6';
  const n = Number.parseInt(hex.replace('#', ''), 16);
  if (Number.isNaN(n)) return '#7C3AED';
  const r = Math.round(((n >> 16) & 255) * 0.62);
  const g = Math.round(((n >> 8) & 255) * 0.62);
  const b = Math.round((n & 255) * 0.62);
  return `#${((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)}`;
}

/** 单件手持玩具的美术（60×60 画布），给对照表和测试用 */
export const HANDHELD_ART = (id: string): string => renderHandheldArtworkInner(id);
