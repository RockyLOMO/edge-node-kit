/**
 * 穿搭物品图标（60×60）。沿用原型的图标造型与配色，补充新增物品。
 */
import type { ItemDef } from '../../core/types';
import { WEARABLE_BAG_SKIN_MAP } from '../../core/inventory/inventory';
import { renderBagIconSVG, renderHandheldIconSVG } from './bagArt';
import { NEW_BANGS, SHIRT_ICON_FIT, newCrownSVG, newDressSVG, newHairBack, newPetAccessory, newShoeSVG, newWingsSVG } from '../actor/wardrobe';
import { hairDesignOf, hairIconArt } from '../actor/hairArt';
import { headwearDesignOf, headwearIconArt } from '../actor/headwearArt';
import { splitPaletteSuffix } from '../actor/clothingPalettes';
import { wornIconSVG } from '../actor/wornIcons';
import { scopeIds, svgUid } from '../uid';

function star(cx: number, cy: number, r: number, fill: string): string {
  const s = r * 0.42;
  return `<path d="M${cx} ${cy - r} L${cx + s} ${cy - s} L${cx + r} ${cy} L${cx + s} ${cy + s} L${cx} ${cy + r} L${cx - s} ${cy + s} L${cx - r} ${cy} L${cx - s} ${cy - s} Z" fill="${fill}"/>`;
}

function heart(cx: number, cy: number, r: number, fill: string): string {
  return `<path d="M${cx} ${cy + r} C${cx - r} ${cy}, ${cx - r * 0.9} ${cy - r}, ${cx - r * 0.4} ${cy - r} C${cx - r * 0.1} ${cy - r}, ${cx} ${cy - r * 0.5}, ${cx} ${cy - r * 0.4} C${cx} ${cy - r * 0.5}, ${cx + r * 0.1} ${cy - r}, ${cx + r * 0.4} ${cy - r} C${cx + r * 0.9} ${cy - r}, ${cx + r} ${cy}, ${cx} ${cy + r} Z" fill="${fill}"/>`;
}

function bow(cx: number, cy: number, s: number, fill: string, stroke: string): string {
  return `<path d="M${cx} ${cy} C${cx - s * 1.5} ${cy - s}, ${cx - s * 1.7} ${cy + s}, ${cx - s * 0.7} ${cy + s * 0.6} Z" fill="${fill}" stroke="${stroke}" stroke-width="1.6"/>
    <path d="M${cx} ${cy} C${cx + s * 1.5} ${cy - s}, ${cx + s * 1.7} ${cy + s}, ${cx + s * 0.7} ${cy + s * 0.6} Z" fill="${fill}" stroke="${stroke}" stroke-width="1.6"/>
    <circle cx="${cx}" cy="${cy}" r="${s * 0.45}" fill="#FDE047" stroke="${stroke}" stroke-width="1.2"/>`;
}

const NONE = (label: string, size: number) =>
  `<svg width="${Math.round(size * 0.8)}" height="${Math.round(size * 0.8)}" viewBox="0 0 48 48" role="img" aria-label="${label}"><circle cx="24" cy="24" r="16" fill="#F8FAFC" stroke="#CBD5E1" stroke-width="2" stroke-dasharray="4 3"/><path d="M17 17 L31 31 M31 17 L17 31" stroke="#94A3B8" stroke-width="2.5" stroke-linecap="round"/></svg>`;

const DRESS_TRIM: Record<string, (a: string) => string> = {
  none: () => '',
  starry: () => star(30, 40, 3.6, '#FEF08A') + star(22, 32, 2.4, '#fff'),
  ruffle: (a) => `<path d="M13 49 Q19 45 25 49 Q31 45 37 49 Q43 45 47 49" fill="none" stroke="${a}" stroke-width="3" stroke-linecap="round"/>`,
  lace: () => [17, 24, 31, 38, 44].map((x) => `<circle cx="${x}" cy="48" r="1.7" fill="#fff"/>`).join(''),
  polka: () => [[23, 34], [37, 36], [30, 44], [19, 43], [41, 44]].map(([x, y]) => `<circle cx="${x}" cy="${y}" r="2" fill="#fff"/>`).join(''),
  bows: (a) => bow(23, 36, 4, '#fff', a) + bow(37, 43, 3.4, '#fff', a),
  hearts: () => heart(23, 36, 4, '#fff') + heart(37, 43, 3.4, '#FECDD3'),
};

function head(): string {
  return `<circle cx="30" cy="36" r="10" fill="#FFE6D5"/>`;
}

const HAIR_STYLE: Record<string, string> = {
  long: 'M14 52 C8 30, 18 10, 30 10 C42 10, 52 30, 46 52 C42 42, 36 32, 30 32 C24 32, 18 42, 14 52 Z',
  twin: 'M20 30 C10 28, 8 44, 14 50 C18 46, 20 40, 20 34 M40 30 C50 28, 52 44, 46 50 C42 46, 40 40, 40 34 M16 30 C14 14, 46 14, 44 30 C38 24, 22 24, 16 30 Z',
  bob: 'M14 42 C8 20, 52 20, 46 42 C40 36, 36 30, 30 30 C24 30, 20 36, 14 42 Z',
  buns: 'M12 20 a6 6 0 1 1 0.1 0 Z M48 20 a6 6 0 1 1 0.1 0 Z M16 34 C14 16, 46 16, 44 34 C38 26, 22 26, 16 34 Z',
  curly: 'M14 50 a5 5 0 1 0 0 0.1 Z M20 54 a5 5 0 1 0 0 0.1 Z M28 56 a5 5 0 1 0 0 0.1 Z M36 55 a5 5 0 1 0 0 0.1 Z M44 50 a5 5 0 1 0 0 0.1 Z M15 34 C13 14, 47 14, 45 34 C38 26, 22 26, 15 34 Z',
  pony: 'M16 32 C14 14, 46 14, 44 32 C38 26, 22 26, 16 32 Z M42 22 C54 20, 56 34, 50 46 C48 38, 46 30, 42 26 Z',
};

/** 物品图标：每次渲染换一组渐变 id，同款图标在一页里出现多次也不重名 */
export function renderItemIconSVG(item: ItemDef, size = 54): string {
  return scopeIds(itemIconSVG(item, size), svgUid());
}

function itemIconSVG(item: ItemDef, size = 54): string {
  if (item.none) return NONE(item.zh, size);
  const c = item.color ?? '#FF8AC2';
  const a = item.accent ?? '#FFD1E8';
  const open = (viewBox = '0 0 60 60') => `<svg width="${size}" height="${size}" viewBox="${viewBox}" role="img" aria-label="${item.zh}">`;
  const trim = DRESS_TRIM[item.trim ?? 'none'] ?? DRESS_TRIM.none;

  // 55 号新款的图标是「穿在假人身上裁下来的那一块」（旧物品沿用下面原来的图标）
  const worn = wornIconSVG(item, size);
  if (worn) return worn;

  switch (item.slot) {
    case 'hairStyle': {
      const style = item.hairStyle ?? 'long';
      // 55 号新增的 24 款发型：图标按款式表出图（后发 + 脸 + 刘海 + 鬓发）
      const design = hairDesignOf(style);
      if (design) return `${open()}${hairIconArt(design, c, item.shade ?? '#D97706')}</svg>`;
      if (NEW_BANGS[style]) {
        const shade = '#D97706';
        return `${open()}<g transform="translate(-10 -9) scale(.25)">${newHairBack(style, c, shade)}<ellipse cx="160" cy="139" rx="49" ry="48" fill="#FFE2CE"/><path d="${NEW_BANGS[style]}" fill="${c}" stroke="${shade}" stroke-width="3"/></g></svg>`;
      }
      const d = HAIR_STYLE[item.hairStyle ?? 'long'] ?? HAIR_STYLE.long;
      return `${open()}${head()}<path d="${d}" fill="${c}" stroke="${a}" stroke-width="1.8" stroke-linejoin="round"/><circle cx="20" cy="14" r="0" fill="none"/>${item.hairStyle === 'twin' ? `<circle cx="17" cy="32" r="2.4" fill="#FEF08A"/><circle cx="43" cy="32" r="2.4" fill="#FEF08A"/>` : ''}</svg>`;
    }
    case 'hairColor': {
      // 55 号的 4 款双色渐变发色：色卡用真正的渐变（从主色渐变到辅色）
      const grad = item.gradient && item.accent && item.accent !== c ? `hairSwatch_${svgUid()}` : null;
      return `${open()}${grad ? `<defs><linearGradient id="${grad}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${c}"/><stop offset="100%" stop-color="${item.accent}"/></linearGradient></defs>` : ''}<rect x="10" y="10" width="40" height="40" rx="12" fill="#FFF7FA" stroke="#FBCFE8" stroke-width="2"/><path d="M16 40 C16 22, 44 22, 44 40 C40 32, 36 30, 30 30 C24 30, 20 32, 16 40 Z" fill="${grad ? `url(#${grad})` : c}" stroke="${a}" stroke-width="1.8" stroke-linejoin="round"/><path d="M22 27 Q30 23 38 27" fill="none" stroke="rgba(255,255,255,0.65)" stroke-width="2.4" stroke-linecap="round"/></svg>`;
    }
    case 'dress': {
      const extra = newDressSVG(item);
      // 衬衫是上衣 + 短裤，比裙子短：图标里放大一点，和别的衣物占同样大的位置
      if (extra) return `${open()}<g transform="${item.variant === 'shirt' ? SHIRT_ICON_FIT : 'translate(0 4)'}">${extra}</g></svg>`;
      const fill = item.gradient === 'aurora' ? 'url(#miniAurora)' : c;
      return `${open()}<defs><linearGradient id="miniAurora" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#FF7EB6"/><stop offset="50%" stop-color="#C084FC"/><stop offset="100%" stop-color="#38BDF8"/></linearGradient></defs>
        <path d="M21 11 L26 16 L34 16 L39 11 L43 18 L38 25 L50 50 C38 55, 22 55, 10 50 L22 25 L17 18 Z" fill="${fill}" stroke="#FFFFFF" stroke-width="2" stroke-linejoin="round"/>
        <rect x="21" y="23" width="18" height="4" rx="2" fill="#FEF08A"/>
        ${trim(a)}
        <circle cx="30" cy="44" r="1.6" fill="#FFFFFF"/></svg>`;
    }
    case 'top': {
      const stroke = item.shade ?? '#475569';
      return `${open()}<path d="M18 14 L25 14 Q30 19 35 14 L42 14 L51 24 L45 31 L41 27 L41 48 L19 48 L19 27 L15 31 L9 24 Z" fill="${c}" stroke="${stroke}" stroke-width="1.8" stroke-linejoin="round"/><path d="M24 14 Q30 21 36 14" fill="none" stroke="${a}" stroke-width="2.2" stroke-linecap="round"/>${star(30, 31, 4.5, a)}</svg>`;
    }
    case 'bottom': {
      const stroke = item.shade ?? '#475569';
      const isSkirt = item.id.includes('pleat') || item.id.includes('skirt') || item.id.includes('kilt');
      if (isSkirt) {
        return `${open()}<rect x="19" y="13" width="22" height="6" rx="2.5" fill="${a}" stroke="${stroke}" stroke-width="1.6"/><path d="M19 19 L41 19 L48 47 Q30 51 12 47 Z" fill="${c}" stroke="${stroke}" stroke-width="1.8" stroke-linejoin="round"/><path d="M25 19 L22 48 M30 19 L30 49 M35 19 L38 48" stroke="${a}" stroke-width="1.5" stroke-linecap="round"/></svg>`;
      }
      const isShorts = item.id.includes('shorts');
      const hemY = isShorts ? 38 : 49;
      return `${open()}<rect x="17" y="12" width="26" height="6" rx="2.5" fill="${a}" stroke="${stroke}" stroke-width="1.6"/><path d="M17 18 L43 18 L45 ${hemY} L33 ${hemY} L30 30 L27 ${hemY} L15 ${hemY} Z" fill="${c}" stroke="${stroke}" stroke-width="1.8" stroke-linejoin="round"/></svg>`;
    }
    case 'outerwear': {
      const stroke = item.shade ?? '#475569';
      return `${open()}<path d="M17 13 L25 13 L30 20 L35 13 L43 13 L52 26 L46 47 L40 45 L42 29 L42 49 L18 49 L18 29 L20 45 L14 47 L8 26 Z" fill="${c}" stroke="${stroke}" stroke-width="1.8" stroke-linejoin="round"/><path d="M30 20 L30 49" stroke="${a}" stroke-width="2.2" stroke-linecap="round"/><path d="M24 13 L28 21 M36 13 L32 21" stroke="${a}" stroke-width="2" stroke-linecap="round"/></svg>`;
    }
    case 'shoes': {
      const extra = newShoeSVG(item);
      if (extra) return `${open()}<g transform="translate(19 42) scale(1.15)">${extra}</g><g transform="translate(42 36) scale(1.05)">${extra}</g></svg>`;
      if (item.glass) {
        return `${open()}<ellipse cx="22" cy="38" rx="12" ry="7" fill="rgba(186,230,253,0.8)" stroke="#38BDF8" stroke-width="2"/><ellipse cx="40" cy="34" rx="12" ry="7" fill="rgba(186,230,253,0.8)" stroke="#38BDF8" stroke-width="2"/>${star(40, 30, 3, '#fff')}${star(20, 36, 2.2, '#fff')}</svg>`;
      }
      // 蝴蝶结芭蕾鞋：鞋面上各系一个白色蝴蝶结
      if (item.id === 'shoes_ribbon') {
        return `${open()}<ellipse cx="22" cy="38" rx="12" ry="7" fill="${c}" stroke="#BE185D" stroke-width="2"/><ellipse cx="40" cy="34" rx="12" ry="7" fill="${c}" stroke="#BE185D" stroke-width="2"/>${bow(22, 31, 4.6, a, '#BE185D')}${bow(40, 27, 4.6, a, '#BE185D')}</svg>`;
      }
      return `${open()}<ellipse cx="22" cy="38" rx="12" ry="7" fill="${c}" stroke="#BE185D" stroke-width="2"/><ellipse cx="40" cy="34" rx="12" ry="7" fill="${c}" stroke="#BE185D" stroke-width="2"/><rect x="16" y="30" width="12" height="4" rx="2" fill="${a}"/><rect x="34" y="26" width="12" height="4" rx="2" fill="${a}"/></svg>`;
    }
    case 'socks': {
      // 一双袜子：侧面轮廓，袜口用强调色；长袜的袜筒更高
      const top = item.sockHeight === 'knee' ? 8 : 22;
      const stroke = item.shade ?? '#B7798F';
      const one = (x: number, flip: number): string =>
        `<g transform="translate(${x} 0) scale(${flip} 1)">
          <path d="M-7 ${top}H7V31L15.5 33.4Q21 34.6 21 39Q21 44 16.5 44H2Q-7 44 -7 35Z" fill="${c}" stroke="${stroke}" stroke-width="1.6" stroke-linejoin="round"/>
          <path d="M-7 ${top}H7V${top + 5}H-7Z" fill="${a}" stroke="${stroke}" stroke-width="1.2" stroke-linejoin="round"/>
          ${item.variant === 'rainbow' ? `<path d="M-7 ${top + 9}H7M-7 ${top + 14}H7M-7 ${top + 19}H7" stroke="${a}" stroke-width="2.4"/><path d="M-7 ${top + 11.5}H7M-7 ${top + 16.5}H7" stroke="#93C5FD" stroke-width="2.4"/>` : ''}
          ${item.variant === 'star' ? `<path d="M0 ${top + 9}l1.2 2.6 2.8.3-2.1 2 .6 2.8-2.5-1.4-2.5 1.4.6-2.8-2.1-2 2.8-.3Z" fill="${a}"/>` : ''}
          ${item.variant === 'bunny' ? `<ellipse cx="-2.6" cy="${top + 11}" rx="1.6" ry="3.8" fill="#FFFFFF" stroke="${a}" stroke-width="0.8"/><ellipse cx="2.6" cy="${top + 11}" rx="1.6" ry="3.8" fill="#FFFFFF" stroke="${a}" stroke-width="0.8"/><circle cx="-2.6" cy="${top + 18}" r="0.9" fill="#4A1D42"/><circle cx="2.6" cy="${top + 18}" r="0.9" fill="#4A1D42"/>` : ''}
          ${item.variant === 'lace' ? [-5, -1.7, 1.7, 5].map((dx) => `<circle cx="${dx}" cy="${top + 5.4}" r="1.7" fill="#FFFFFF" stroke="${a}" stroke-width="0.7"/>`).join('') : ''}
        </g>`;
      return `${open()}${one(19, 1)}${one(41, -1)}</svg>`;
    }
    case 'gloves': {
      // 一只五指手套：四指长短不一 + 拇指，袖口用强调色
      const stroke = item.shade ?? '#B7798F';
      const finger = (x: number, len: number): string =>
        `<path d="M${x} -1V${-1 - len}" stroke="${stroke}" stroke-width="5.2" stroke-linecap="round"/><path d="M${x} -1V${-1 - len}" stroke="${c}" stroke-width="3.6" stroke-linecap="round"/>`;
      const trim =
        item.variant === 'lace'
          ? [-6, -2, 2, 6].map((x) => `<circle cx="${x}" cy="14.4" r="1.6" fill="#FFFFFF" stroke="${stroke}" stroke-width="0.6"/>`).join('')
          : item.variant === 'star'
            ? `<path d="M0 1.4l1.3 2.8 3 .4-2.3 2.1.7 3-2.7-1.6-2.7 1.6.7-3-2.3-2.1 3-.4Z" fill="${a}"/>`
            : item.variant === 'winter'
              ? [-8, -4, 0, 4, 8].map((x) => `<circle cx="${x}" cy="10.6" r="2.4" fill="#FFFFFF" stroke="${stroke}" stroke-width="0.6"/>`).join('')
              : item.variant === 'magic'
                ? `<circle cx="-4" cy="3" r="1.2" fill="#FFFFFF"/><circle cx="4" cy="1" r="1" fill="${a}"/><circle cx="0.6" cy="6" r="0.9" fill="#FFFFFF"/>`
                : '';
      return `${open()}<g transform="translate(28 34) scale(1.3)">
        ${finger(-6.3, 9)}${finger(-2.1, 11)}${finger(2.1, 10)}${finger(6.3, 7.5)}
        <path d="M8.6 6L14.4 0" stroke="${stroke}" stroke-width="5.6" stroke-linecap="round"/><path d="M8.6 6L14.4 0" stroke="${c}" stroke-width="4" stroke-linecap="round"/>
        <rect x="-9.4" y="-3" width="18.8" height="15" rx="5" fill="${c}" stroke="${stroke}" stroke-width="1.4"/>
        <rect x="-10.6" y="10.4" width="21.2" height="6.6" rx="3" fill="${a}" stroke="${stroke}" stroke-width="1.3"/>
        ${trim}
      </g></svg>`;
    }
    case 'lips':
      return `${open()}<rect x="21" y="30" width="18" height="22" rx="4" fill="#FBBF24" stroke="#B45309" stroke-width="1.8"/><rect x="23" y="22" width="14" height="9" rx="2" fill="#FEF08A" stroke="#D97706" stroke-width="1.4"/><path d="M25 22 L25 11 C25 8, 35 6, 35 12 L35 22 Z" fill="${c}" stroke="#831843" stroke-width="1.4"/><ellipse cx="28" cy="13" rx="1.6" ry="3.2" fill="#FFFFFF" opacity="0.55"/></svg>`;
    case 'blush':
      return `${open()}<circle cx="30" cy="33" r="20" fill="#FFE4F0" stroke="#EC4899" stroke-width="2"/><circle cx="30" cy="33" r="14" fill="${c}" opacity="0.88"/><path d="M23 30 Q30 24 37 30" fill="none" stroke="#FFFFFF" stroke-width="2.2" stroke-linecap="round"/><circle cx="44" cy="18" r="7" fill="#FFFFFF" stroke="#F9A8D4" stroke-width="1.8"/></svg>`;
    case 'eyeshadow':
      return `${open()}<rect x="8" y="16" width="44" height="28" rx="9" fill="#F5F3FF" stroke="#A855F7" stroke-width="2"/><circle cx="20" cy="30" r="7" fill="${c}"/><circle cx="34" cy="30" r="7" fill="${c}" opacity="0.65"/><path d="M44 22 L47 22 L47 38 L44 38 Z" fill="#FBBF24"/></svg>`;
    case 'crown': {
      // 55 号的 16 款头饰：图标就是戴在头上的那一副（正面）
      const headwear = headwearDesignOf(splitPaletteSuffix(item.geometryId ?? item.id).baseId);
      if (headwear) return `${open()}${headwearIconArt(headwear, c, a, item.shade ?? '#A83267')}</svg>`;
      const extra = newCrownSVG(item);
      if (extra) return `${open()}${extra}</svg>`;
      if (item.id === 'crown_bow') return `${open()}${bow(30, 31, 13, '#FF6FA8', '#BE185D')}</svg>`;
      if (item.id === 'crown_flower') {
        const fl = (x: number, y: number, col: string) => [0, 72, 144, 216, 288].map((deg) => `<circle cx="${x + 4 * Math.cos((deg * Math.PI) / 180)}" cy="${y + 4 * Math.sin((deg * Math.PI) / 180)}" r="3.4" fill="${col}"/>`).join('') + `<circle cx="${x}" cy="${y}" r="2.2" fill="#FDE047"/>`;
        return `${open()}<path d="M10 40 Q30 14 50 40" fill="none" stroke="#6EE7B7" stroke-width="3.5" stroke-linecap="round"/>${fl(14, 38, '#F9A8D4')}${fl(22, 28, '#fff')}${fl(30, 24, '#F9A8D4')}${fl(38, 28, '#fff')}${fl(46, 38, '#F9A8D4')}</svg>`;
      }
      // 星月水晶冠：一弯水晶色的新月配一颗金星
      if (item.id === 'crown_star_moon') {
        return `${open()}<path d="M8 47 Q30 39 52 47" fill="none" stroke="#DDD6FE" stroke-width="3" stroke-linecap="round"/><circle cx="14" cy="46" r="2.4" fill="#fff" stroke="#A78BFA" stroke-width="1"/><circle cx="46" cy="46" r="2.4" fill="#fff" stroke="#A78BFA" stroke-width="1"/><path d="M30 8 A19 19 0 1 0 30 44 A26 26 0 0 1 30 8 Z" fill="${c}" stroke="#7C3AED" stroke-width="2" stroke-linejoin="round"/>${star(47, 20, 8.5, '#FDE047')}${star(55, 37, 3.8, '#F9A8D4')}</svg>`;
      }
      return `${open()}<path d="M10 42 L15 20 L24 30 L30 14 L36 30 L45 20 L50 42 Z" fill="${c}" stroke="${item.id === 'crown_pearl' ? '#A855F7' : '#B45309'}" stroke-width="2" stroke-linejoin="round"/><circle cx="30" cy="33" r="4" fill="#EC4899" stroke="#fff" stroke-width="1.2"/>${item.id === 'crown_pearl' ? `<circle cx="15" cy="20" r="3" fill="#fff" stroke="#C084FC" stroke-width="1.2"/><circle cx="30" cy="14" r="3.4" fill="#fff" stroke="#C084FC" stroke-width="1.2"/><circle cx="45" cy="20" r="3" fill="#fff" stroke="#C084FC" stroke-width="1.2"/>` : ''}</svg>`;
    }
    case 'wings': {
      const extra = newWingsSVG(item);
      if (extra) return `${open()}${extra}</svg>`;
      // 梦幻蝶翼：彩虹色渐变，翅上有金色圆斑
      if (item.variant === 'butterfly') {
        const wing = 'M30 28 C16 10, 4 14, 8 28 C12 38, 22 36, 28 34 C16 40, 12 50, 22 50 C27 50, 29 42, 30 36 Z';
        const mirrored = 'M30 28 C44 10, 56 14, 52 28 C48 38, 38 36, 32 34 C44 40, 48 50, 38 50 C33 50, 31 42, 30 36 Z';
        return `${open()}<defs><linearGradient id="miniWing${item.id}" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#FFF7BA"/><stop offset="40%" stop-color="#F9A8D4"/><stop offset="75%" stop-color="#C4B5FD"/><stop offset="100%" stop-color="#93C5FD"/></linearGradient></defs><path d="${wing}" fill="url(#miniWing${item.id})" stroke="#fff" stroke-width="1.8"/><path d="${mirrored}" fill="url(#miniWing${item.id})" stroke="#fff" stroke-width="1.8"/><circle cx="21" cy="44" r="2.8" fill="#FDE047"/><circle cx="39" cy="44" r="2.8" fill="#FDE047"/><circle cx="14" cy="25" r="1.8" fill="#A78BFA"/><circle cx="46" cy="25" r="1.8" fill="#A78BFA"/></svg>`;
      }
      return `${open()}<path d="M30 28 C16 10, 4 14, 8 28 C12 38, 22 36, 28 34 C16 40, 12 50, 22 50 C27 50, 29 42, 30 36 Z" fill="${c}" stroke="#fff" stroke-width="1.8"/><path d="M30 28 C44 10, 56 14, 52 28 C48 38, 38 36, 32 34 C44 40, 48 50, 38 50 C33 50, 31 42, 30 36 Z" fill="${c}" stroke="#fff" stroke-width="1.8"/>${item.variant === 'sakura' ? star(18, 26, 3, '#FEF08A') + star(42, 26, 3, '#FEF08A') : ''}</svg>`;
    }
    case 'wand':
      return renderHandheldIconSVG(item.id, size, item.zh);
    case 'bag': {
      const skin = WEARABLE_BAG_SKIN_MAP[item.id];
      return renderBagIconSVG(skin?.defId ?? 'carry.handbag.small', item.id, size, 0, item.zh);
    }
    case 'petAcc': {
      const extra = newPetAccessory(item.id);
      if (extra) return `${open()}<g transform="translate(30 28) scale(1.5)">${extra}</g></svg>`;
      if (item.id === 'petacc_hat') return `${open()}<ellipse cx="30" cy="36" rx="24" ry="8" fill="${c}" stroke="#D97706" stroke-width="2"/><path d="M16 34 C16 20, 44 20, 44 34 Z" fill="${c}" stroke="#D97706" stroke-width="2"/><path d="M17 31 L43 31" stroke="#FF6FA8" stroke-width="3.5"/></svg>`;
      if (item.id === 'petacc_flower') return `${open()}${[0, 72, 144, 216, 288].map((deg) => `<circle cx="${30 + 9 * Math.cos((deg * Math.PI) / 180)}" cy="${30 + 9 * Math.sin((deg * Math.PI) / 180)}" r="7.5" fill="${c}"/>`).join('')}<circle cx="30" cy="30" r="5" fill="#FDE047"/></svg>`;
      return `${open()}${bow(30, 30, 14, c, '#BE185D')}</svg>`;
    }
  }
  return '';
}
