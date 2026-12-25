/**
 * 拟真虚拟货币（硬币 1/2/5 + 纸币 10/20/50）与星光存钱罐的程序化绘本 SVG 渲染器。
 *
 * 视觉辨识特征：
 * - 硬币（Coins）：圆形金属星光浮雕，尺寸依次递增：
 *   - 1：铜粉（copper-pink）
 *   - 2：银蓝（silver-blue）
 *   - 5：暖金（warm-gold）
 * - 纸币（Bills）：绘本马卡龙长方形纸币，四角大数字 + 中央徽章水印：
 *   - 10：薄荷绿（mint green）
 *   - 20：蜜桃粉（peach pink）
 *   - 50：星光紫（starlight purple）
 */
import type { Denom, DenomId, WalletTierId } from '../../core/economy/currency';
import { isBillDenom } from '../../core/economy/currency';
import { svgUid } from '../uid';

const COIN_STYLES: Record<1 | 2 | 5, { r: number; fillA: string; fillB: string; rim: string; text: string; star: string }> = {
  1: { r: 17, fillA: '#FDE2D8', fillB: '#F4A999', rim: '#C2594A', text: '#882B20', star: '#FFF5F0' },
  2: { r: 20, fillA: '#E0F2FE', fillB: '#93C5FD', rim: '#2563EB', text: '#1E3A8A', star: '#F0F9FF' },
  5: { r: 23, fillA: '#FEF08A', fillB: '#F59E0B', rim: '#B45309', text: '#78350F', star: '#FFFBEB' },
};

const BILL_STYLES: Record<5 | 10 | 20 | 50, { bgA: string; bgB: string; border: string; badge: string; text: string; motif: string }> = {
  5: { bgA: '#FEF9C3', bgB: '#FCD34D', border: '#D97706', badge: '#FFFBEB', text: '#92400E', motif: '⭐' },
  10: { bgA: '#D1FAE5', bgB: '#6EE7B7', border: '#059669', badge: '#ECFDF5', text: '#065F46', motif: '🌿' },
  20: { bgA: '#FFE4E6', bgB: '#FDA4AF', border: '#E11D48', badge: '#FFF1F2', text: '#9F1239', motif: '🍑' },
  50: { bgA: '#EDE9FE', bgB: '#C4B5FD', border: '#7C3AED', badge: '#F5F3FF', text: '#4C1D95', motif: '✨' },
};

export function renderCoinSVG(denom: 1 | 2 | 5, size = 50): string {
  const st = COIN_STYLES[denom];
  const uid = svgUid();
  return `<svg width="${size}" height="${size}" viewBox="0 0 54 54" class="currency-svg coin-svg coin-${denom}" aria-hidden="true">
    <defs>
      <radialGradient id="coinG_${uid}" cx="36%" cy="32%" r="70%">
        <stop offset="0%" stop-color="${st.fillA}"/>
        <stop offset="100%" stop-color="${st.fillB}"/>
      </radialGradient>
    </defs>
    <circle cx="27" cy="28" r="${st.r}" fill="rgba(91,46,72,0.14)"/>
    <circle cx="27" cy="27" r="${st.r}" fill="url(#coinG_${uid})" stroke="${st.rim}" stroke-width="2.4"/>
    <circle cx="27" cy="27" r="${st.r - 4.2}" fill="none" stroke="${st.star}" stroke-width="1.4" stroke-dasharray="3 2"/>
    <path d="M27 ${27 - st.r + 6} L28.5 ${27 - st.r + 9} L31.5 ${27 - st.r + 9.4} L29.2 ${27 - st.r + 11.2} L29.8 ${27 - st.r + 14} L27 ${27 - st.r + 12.4} L24.2 ${27 - st.r + 14} L24.8 ${27 - st.r + 11.2} L22.5 ${27 - st.r + 9.4} L25.5 ${27 - st.r + 9} Z" fill="${st.star}" opacity="0.72"/>
    <text x="27" y="33" text-anchor="middle" font-size="${denom === 5 ? 19 : denom === 2 ? 17 : 15.5}" font-weight="900" fill="${st.text}" font-family="'Comic Sans MS','PingFang SC',sans-serif">${denom}</text>
  </svg>`;
}

export function renderBillSVG(denom: 5 | 10 | 20 | 50, width = 94, height = 52): string {
  const st = BILL_STYLES[denom];
  const uid = svgUid();
  return `<svg width="${width}" height="${height}" viewBox="0 0 100 56" class="currency-svg bill-svg bill-${denom}" aria-hidden="true">
    <defs>
      <linearGradient id="billG_${uid}" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="${st.bgA}"/>
        <stop offset="100%" stop-color="${st.bgB}"/>
      </linearGradient>
    </defs>
    <rect x="2" y="3" width="96" height="51" rx="9" fill="rgba(91,46,72,0.12)"/>
    <rect x="2" y="2" width="96" height="50" rx="9" fill="url(#billG_${uid})" stroke="${st.border}" stroke-width="2.4"/>
    <rect x="6" y="6" width="88" height="42" rx="6" fill="none" stroke="#FFFFFF" stroke-width="1.6" stroke-dasharray="4 2.5"/>
    <circle cx="50" cy="27" r="16" fill="${st.badge}" stroke="${st.border}" stroke-width="1.4" opacity="0.92"/>
    <path d="M50 15 L53 22 L60.5 22.8 L54.8 27.6 L56.6 35 L50 30.8 L43.4 35 L45.2 27.6 L39.5 22.8 L47 22 Z" fill="${st.bgB}" opacity="0.45"/>
    <text x="50" y="33" text-anchor="middle" font-size="18" font-weight="900" fill="${st.text}" font-family="'Comic Sans MS','PingFang SC',sans-serif">${denom}</text>
    <text x="14" y="18" text-anchor="middle" font-size="10.5" font-weight="900" fill="${st.text}">${denom}</text>
    <text x="86" y="18" text-anchor="middle" font-size="10.5" font-weight="900" fill="${st.text}">${denom}</text>
    <text x="14" y="44" text-anchor="middle" font-size="10.5" font-weight="900" fill="${st.text}">${denom}</text>
    <text x="86" y="44" text-anchor="middle" font-size="10.5" font-weight="900" fill="${st.text}">${denom}</text>
  </svg>`;
}

export function renderCurrencySVG(denom: Denom, compact = false): string {
  if (isBillDenom(denom)) {
    return renderBillSVG(denom, compact ? 74 : 96, compact ? 42 : 54);
  }
  return renderCoinSVG(denom, compact ? 42 : 52);
}

/** 按精确面额 ID 渲染硬币或纸币 SVG（明确区分 coin_5 圆形硬币 与 bill_5 长方形纸币） */
export function renderDenomSVG(id: DenomId, compact = false): string {
  switch (id) {
    case 'coin_1':
      return renderCoinSVG(1, compact ? 40 : 50);
    case 'coin_2':
      return renderCoinSVG(2, compact ? 40 : 50);
    case 'coin_5':
      return renderCoinSVG(5, compact ? 40 : 50);
    case 'bill_5':
      return renderBillSVG(5, compact ? 74 : 96, compact ? 42 : 54);
    case 'bill_10':
      return renderBillSVG(10, compact ? 74 : 96, compact ? 42 : 54);
    case 'bill_20':
      return renderBillSVG(20, compact ? 74 : 96, compact ? 42 : 54);
    case 'bill_50':
      return renderBillSVG(50, compact ? 74 : 96, compact ? 42 : 54);
  }
}

/** 顶部 HUD 随身钱包图标 SVG（按已装备钱包档位配色；默认仅图标不显示余额数字） */
export function renderWalletIconSVG(tier: WalletTierId = 'starter', size = 24): string {
  const palette =
    tier === 'large'
      ? { bodyA: '#DDD6FE', bodyB: '#8B5CF6', flap: '#A78BFA', stroke: '#5B21B6', clasp: '#FDE047' }
      : tier === 'medium'
        ? { bodyA: '#FEF3C7', bodyB: '#F59E0B', flap: '#FBBF24', stroke: '#92400E', clasp: '#FFFBEB' }
        : { bodyA: '#FCE7F3', bodyB: '#F472B6', flap: '#F9A8D4', stroke: '#9D174D', clasp: '#FDE047' };
  const uid = svgUid();
  return `<svg width="${size}" height="${size}" viewBox="0 0 32 32" class="wallet-hud-svg tier-${tier}" aria-hidden="true">
    <defs>
      <linearGradient id="walG_${uid}" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="${palette.bodyA}"/>
        <stop offset="100%" stop-color="${palette.bodyB}"/>
      </linearGradient>
    </defs>
    <rect x="4" y="8" width="24" height="18" rx="5" fill="url(#walG_${uid})" stroke="${palette.stroke}" stroke-width="2"/>
    <path d="M5 11 C5 7.5 8 6 12 6 L22 6 C24.5 6 26 7.5 26 9.5 L26 11 Z" fill="${palette.flap}" stroke="${palette.stroke}" stroke-width="1.8"/>
    <rect x="19" y="14" width="10" height="7" rx="3" fill="${palette.flap}" stroke="${palette.stroke}" stroke-width="1.8"/>
    <circle cx="22.8" cy="17.5" r="1.9" fill="${palette.clasp}" stroke="${palette.stroke}" stroke-width="1"/>
  </svg>`;
}

/** 客厅星光存钱罐 SVG（既用于客厅桌面道具，也用于存钱罐钱包弹窗左侧展示） */
export function renderPiggyBankSVG(size = 110): string {
  const uid = svgUid();
  return `<svg width="${size}" height="${size}" viewBox="0 0 120 110" class="piggy-bank-svg" role="img" aria-label="Piggy Bank 存钱罐">
    <defs>
      <radialGradient id="pigBody_${uid}" cx="38%" cy="34%" r="68%">
        <stop offset="0%" stop-color="#FFE4F0"/>
        <stop offset="65%" stop-color="#F9A8D4"/>
        <stop offset="100%" stop-color="#EC4899"/>
      </radialGradient>
    </defs>
    <ellipse cx="60" cy="96" rx="42" ry="9" fill="rgba(219,39,119,0.16)"/>
    <!-- 投币小金星币 -->
    <circle cx="62" cy="18" r="10" fill="#FDE047" stroke="#D97706" stroke-width="2"/>
    <text x="62" y="22.5" text-anchor="middle" font-size="11" font-weight="900" fill="#92400E">★</text>
    <!-- 小腿 -->
    <rect x="34" y="76" width="13" height="17" rx="6" fill="#F472B6" stroke="#BE185D" stroke-width="2"/>
    <rect x="73" y="76" width="13" height="17" rx="6" fill="#F472B6" stroke="#BE185D" stroke-width="2"/>
    <!-- 卷卷尾巴 -->
    <path d="M98 54 C110 48, 112 62, 102 64" fill="none" stroke="#EC4899" stroke-width="3.5" stroke-linecap="round"/>
    <!-- 身体 -->
    <ellipse cx="62" cy="60" rx="38" ry="30" fill="url(#pigBody_${uid})" stroke="#BE185D" stroke-width="2.4"/>
    <!-- 投币口 -->
    <rect x="52" y="34" width="20" height="5" rx="2.5" fill="#831843"/>
    <!-- 耳朵 -->
    <path d="M36 39 L28 24 L48 33 Z" fill="#FBCFE8" stroke="#BE185D" stroke-width="2.2" stroke-linejoin="round"/>
    <path d="M36 37 L33 28 L44 34 Z" fill="#F472B6"/>
    <!-- 猪鼻子 -->
    <ellipse cx="24" cy="58" rx="11" ry="9" fill="#FBCFE8" stroke="#BE185D" stroke-width="2.2"/>
    <circle cx="21" cy="57" r="2" fill="#9D174D"/>
    <circle cx="27" cy="57" r="2" fill="#9D174D"/>
    <!-- 眼睛和腮红 -->
    <circle cx="40" cy="50" r="3.6" fill="#4A1D42"/>
    <circle cx="38.8" cy="48.8" r="1.2" fill="#FFFFFF"/>
    <ellipse cx="44" cy="60" rx="5.5" ry="3.2" fill="#FB7185" opacity="0.5"/>
    <!-- 肚子上的星光徽章 -->
    <path d="M68 52 L71 59 L78 60 L72.5 64.5 L74 71.5 L68 67.8 L62 71.5 L63.5 64.5 L58 60 L65 59 Z" fill="#FEF08A" stroke="#D97706" stroke-width="1.4"/>
  </svg>`;
}
