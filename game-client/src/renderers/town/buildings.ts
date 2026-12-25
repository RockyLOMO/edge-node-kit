/**
 * 小镇地图：原街区坐标保留，英语屋和居民广场向东扩展。
 */
import type { Content } from '../../core/content';
import { scopeIds, svgUid } from '../uid';
import { renderNpcAvatarSVG } from '../actor/npcs';

const SIGN_EN: Record<string, string> = {
  home: 'Home', supermarket: 'Supermarket', hair_salon: 'Hair Salon', boutique: 'Starry Fashion House',
  theatre_preview: 'Starry Theatre', bakery: 'Bakery', shop: 'Home & Living', album: 'Album', petpark: 'Pet Park',
  garden: 'Garden', jewel: 'Jewels & Tailors', party: 'Party Hall', adventure: 'Adventure', library: 'Library & Post', english: 'English Room',
};

export const TOWN_RESIDENTS = [
  { id: 'mimi', en: 'Mimi', x: 562, y: 166 },
  { id: 'bear', en: 'Bear', x: 520, y: 164 },
  { id: 'kitty', en: 'Kitty', x: 40, y: 290 },
  { id: 'fox', en: 'Fox', x: 533, y: 269 },
  { id: 'sheep', en: 'Sheep', x: 200, y: 150 },
] as const;

export interface BuildingSpec {
  scene: string;
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
  roof: string;
  body: string;
  sign: string;
}

export const BUILDINGS: BuildingSpec[] = [
  { scene: 'home', name: '我的秘密小屋', x: 31, y: 66, w: 68, h: 43, roof: '#FF8AC2', body: '#FFF1F7', sign: 'home' },
  { scene: 'supermarket', name: '星光超市', x: 162, y: 207, w: 68, h: 43, roof: '#10B981', body: '#ECFDF5', sign: 'cart' },
  { scene: 'theatre_preview', name: '星光剧院预告', x: 163, y: 57, w: 68, h: 43, roof: '#C084FC', body: '#F5F3FF', sign: 'theatre' },
  { scene: 'bakery', name: '甜甜圈魔法屋', x: 288, y: 72, w: 68, h: 43, roof: '#FBBF24', body: '#FFF7ED', sign: 'donut' },
  { scene: 'shop', name: '家居生活馆', x: 418, y: 65, w: 68, h: 43, roof: '#34D399', body: '#ECFDF5', sign: 'bag' },
  { scene: 'album', name: '魔法贴纸图鉴', x: 37, y: 191, w: 68, h: 43, roof: '#60A5FA', body: '#EFF6FF', sign: 'book' },
  { scene: 'garden', name: '魔法花园', x: 286, y: 188, w: 68, h: 43, roof: '#4ADE80', body: '#F0FDF4', sign: 'flower' },
  { scene: 'hair_salon', name: '星光美容院', x: 412, y: 204, w: 68, h: 43, roof: '#A855F7', body: '#FAF5FF', sign: 'scissors' },
  { scene: 'boutique', name: '星光时尚馆', x: 82, y: 313, w: 68, h: 43, roof: '#EC4899', body: '#FFF1F5', sign: 'dress' },
  { scene: 'adventure', name: '童话探险区', x: 220, y: 316, w: 68, h: 43, roof: '#FCD34D', body: '#FFFBEB', sign: 'map' },
  { scene: 'library', name: '图书馆与邮局', x: 371, y: 313, w: 68, h: 43, roof: '#A78BFA', body: '#FAF5FF', sign: 'letter' },
  { scene: 'english', name: '星光英语屋', x: 547, y: 61, w: 76, h: 44, roof: '#7C77E8', body: '#EEF2FF', sign: 'book' },
];

/** 地图的逻辑尺寸 */
export const TOWN_W = 650;
export const TOWN_H = 390;

function signIcon(kind: string, x: number, y: number, roof: string): string {
  const dark = '#7C3AED';
  switch (kind) {
    case 'cart':
      return `<path d="M${x - 9} ${y - 4} H${x - 6} L${x - 4} ${y + 4} H${x + 7} L${x + 9} ${y - 2} H${x - 5}" fill="none" stroke="${roof}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><circle cx="${x - 2}" cy="${y + 7}" r="1.8" fill="${roof}"/><circle cx="${x + 6}" cy="${y + 7}" r="1.8" fill="${roof}"/>`;
    case 'scissors':
      return `<circle cx="${x - 4}" cy="${y + 5}" r="3" fill="none" stroke="${roof}" stroke-width="1.6"/><circle cx="${x + 4}" cy="${y + 5}" r="3" fill="none" stroke="${roof}" stroke-width="1.6"/><path d="M${x - 3} ${y + 2} L${x + 5} ${y - 7} M${x + 3} ${y + 2} L${x - 5} ${y - 7}" stroke="${roof}" stroke-width="1.7" stroke-linecap="round"/>`;
    case 'dress':
      return `<path d="M${x - 4} ${y - 7} H${x + 4} L${x + 3} ${y - 1} L${x + 9} ${y + 8} H${x - 9} L${x - 3} ${y - 1} Z" fill="#F472B6" stroke="#BE185D" stroke-width="1.3" stroke-linejoin="round"/>`;
    case 'home':
      return `<path d="M${x} ${y + 7} C${x - 10} ${y - 1}, ${x - 8} ${y - 8}, ${x - 3.5} ${y - 7} C${x - 1} ${y - 7}, ${x} ${y - 5}, ${x} ${y - 4} C${x} ${y - 5}, ${x + 1} ${y - 7}, ${x + 3.5} ${y - 7} C${x + 8} ${y - 8}, ${x + 10} ${y - 1}, ${x} ${y + 7} Z" fill="#fff" stroke="${roof}" stroke-width="1.4"/>`;
    case 'theatre':
      return `<g transform="translate(${x} ${y})"><rect x="-10" y="-8" width="20" height="16" rx="2" fill="#653076"/>
        <path d="M-10 -8H10L7 0L10 8H5L7 0Q0 -6 -7 0L-5 8H-10L-7 0Z" fill="#f46688" stroke="#a03557" stroke-width="1"/>
        <path d="M0 -3L1.5 0H4L2 2L3 5L0 3L-3 5L-2 2L-4 0H-1.5Z" fill="#ffe787"/></g>`;
    case 'donut':
      return `<ellipse cx="${x}" cy="${y}" rx="9" ry="7" fill="#FF8AC2" stroke="#DB2777" stroke-width="1.3"/><ellipse cx="${x}" cy="${y}" rx="3.4" ry="2.6" fill="#FFF7ED" stroke="#DB2777"/><path d="M${x - 6} ${y - 2} L${x - 4} ${y} M${x} ${y - 4} L${x + 2} ${y - 2}" stroke="#A78BFA" stroke-width="1.2" stroke-linecap="round"/>`;
    case 'bag':
      return `<path d="M${x - 7} ${y - 2} C${x - 7} ${y - 10}, ${x + 7} ${y - 10}, ${x + 7} ${y - 2}" fill="none" stroke="#D97706" stroke-width="1.6"/><path d="M${x - 9} ${y - 2} L${x + 9} ${y - 2} L${x + 7} ${y + 8} L${x - 7} ${y + 8} Z" fill="#fff" stroke="${roof}" stroke-width="1.3"/>`;
    case 'book':
      return `<path d="M${x - 9} ${y - 6} C${x - 4} ${y - 8}, ${x - 1} ${y - 6}, ${x} ${y - 5} C${x + 1} ${y - 6}, ${x + 4} ${y - 8}, ${x + 9} ${y - 6} L${x + 9} ${y + 6} C${x + 4} ${y + 4}, ${x + 1} ${y + 6}, ${x} ${y + 7} C${x - 1} ${y + 6}, ${x - 4} ${y + 4}, ${x - 9} ${y + 6} Z" fill="#fff" stroke="${roof}" stroke-width="1.3"/><path d="M${x} ${y - 5} L${x} ${y + 7}" stroke="${roof}" stroke-width="1"/>`;
    case 'paw':
      return `<ellipse cx="${x}" cy="${y + 2}" rx="5" ry="4" fill="#fff" stroke="${roof}" stroke-width="1.2"/>${[[-6, -4], [-2, -7], [2, -7], [6, -4]].map(([dx, dy]) => `<circle cx="${x + dx}" cy="${y + dy}" r="2.2" fill="#fff" stroke="${roof}" stroke-width="1.1"/>`).join('')}`;
    case 'flower':
      return `${[0, 72, 144, 216, 288].map((deg) => `<circle cx="${x + 5.5 * Math.cos((deg * Math.PI) / 180)}" cy="${y + 5.5 * Math.sin((deg * Math.PI) / 180)}" r="4" fill="#F9A8D4"/>`).join('')}<circle cx="${x}" cy="${y}" r="2.8" fill="#FDE047"/>`;
    case 'gem':
      return `<path d="M${x - 8} ${y - 3} L${x - 4} ${y - 8} L${x + 4} ${y - 8} L${x + 8} ${y - 3} L${x} ${y + 8} Z" fill="#C7D2FE" stroke="#6366F1" stroke-width="1.2" stroke-linejoin="round"/><path d="M${x - 8} ${y - 3} L${x + 8} ${y - 3} M${x - 4} ${y - 8} L${x} ${y + 8} L${x + 4} ${y - 8}" fill="none" stroke="#fff" stroke-width="0.9"/>`;
    case 'balloon':
      return `<ellipse cx="${x}" cy="${y - 2}" rx="6" ry="7.5" fill="#F9A8D4" stroke="#DB2777" stroke-width="1.2"/><path d="M${x} ${y + 6} Q${x - 3} ${y + 10} ${x} ${y + 12}" fill="none" stroke="#DB2777" stroke-width="1"/>`;
    case 'map':
      return `<path d="M${x - 9} ${y - 7} L${x - 3} ${y - 9} L${x + 3} ${y - 7} L${x + 9} ${y - 9} L${x + 9} ${y + 7} L${x + 3} ${y + 9} L${x - 3} ${y + 7} L${x - 9} ${y + 9} Z" fill="#FFF7ED" stroke="#D97706" stroke-width="1.2"/><path d="M${x - 6} ${y + 3} Q${x} ${y - 6} ${x + 6} ${y - 2}" fill="none" stroke="#FB7185" stroke-width="1.3" stroke-dasharray="2 1.5"/><circle cx="${x + 6}" cy="${y - 2}" r="1.8" fill="#FB7185"/>`;
    default:
      return `<rect x="${x - 9}" y="${y - 6}" width="18" height="12" rx="2" fill="#fff" stroke="${roof}" stroke-width="1.2"/><path d="M${x - 9} ${y - 6} L${x} ${y + 1} L${x + 9} ${y - 6}" fill="none" stroke="${roof}" stroke-width="1.2"/><circle cx="${x + 6}" cy="${y + 3}" r="2" fill="${dark}"/>`;
  }
}

export interface TownRenderOptions {
  /** 已开放、可进入的场景 id */
  open: readonly string[];
  /** 锁定场景的提示 */
  locks: Record<string, string>;
  /** 尚未解锁的后续建筑 */
  soon: { scene: string; hint: string; unlocked: boolean }[];
  /** 这些场景里有正在进行的任务步骤，显示感叹号 */
  busy: readonly string[];
  /** 已发现的隐藏星星 id */
  found: readonly string[];
  language: 'en-zh' | 'en' | 'zh-en';
  puzzleState: 'new' | 'active' | 'done';
}

/** 一行地图文字的大致宽度（英文按平均字宽、中文按全角算），用来给文字垫一块浅色底 */
const textWidth = (text: string, size: number): number =>
  [...text].reduce((sum, ch) => sum + (/[\u0000-ÿ]/.test(ch) ? size * 0.56 : size), 0);

/** 屋顶上的小特征：一眼认出是哪家店。只给已经开放的核心建筑画，都落在屋顶范围内 */
function roofFeature(b: BuildingSpec): string {
  const cx = b.x + b.w / 2;
  const top = b.y - 21;
  switch (b.scene) {
    case 'bakery': // 小烟囱和两团蒸汽
      return `<g class="bld-feature" aria-hidden="true"><rect x="${b.x + b.w - 21}" y="${top - 5}" width="8" height="13" rx="2" fill="#F9A8D4" stroke="#FFFFFF" stroke-width="1.4"/><circle cx="${b.x + b.w - 17}" cy="${top - 10}" r="3.2" fill="#FFFFFF" opacity="0.92"/><circle cx="${b.x + b.w - 12}" cy="${top - 15}" r="2.4" fill="#FFFFFF" opacity="0.78"/></g>`;
    case 'theatre_preview': // 两颗小星星
      return `<g class="bld-feature" aria-hidden="true" fill="#FDE047" stroke="#FFFFFF" stroke-width="1.2">${star(cx - 23, top + 3, 5)}${star(cx + 25, top + 7, 3.6)}</g>`;
    case 'garden': // 两片小叶子
      return `<g class="bld-feature" aria-hidden="true"><path d="M${cx} ${top - 3} C${cx - 10} ${top - 11}, ${cx - 13} ${top - 1}, ${cx} ${top - 1} Z" fill="#86EFAC" stroke="#FFFFFF" stroke-width="1.2"/><path d="M${cx} ${top - 3} C${cx + 10} ${top - 11}, ${cx + 13} ${top - 1}, ${cx} ${top - 1} Z" fill="#4ADE80" stroke="#FFFFFF" stroke-width="1.2"/></g>`;
    case 'english': // 屋顶上的 ABC
      return `<g class="bld-feature" aria-hidden="true"><rect x="${cx - 15}" y="${top - 7}" width="30" height="13" rx="6.5" fill="#FFFFFF" stroke="#7C77E8" stroke-width="1.4"/><text x="${cx}" y="${top + 2.4}" text-anchor="middle" font-size="8.5" font-weight="900" fill="#4C1D95" font-family="var(--font-cute)">ABC</text></g>`;
    case 'supermarket': // 星光超市屋顶绿白雨棚与小金星
      return `<g class="bld-feature" aria-hidden="true"><rect x="${cx - 14}" y="${top - 6}" width="28" height="11" rx="5.5" fill="#10B981" stroke="#FFFFFF" stroke-width="1.4"/>${star(cx, top - 0.5, 4.2)}</g>`;
    case 'hair_salon': // 星光美容院屋顶双色星星泡泡
      return `<g class="bld-feature" aria-hidden="true"><circle cx="${cx - 18}" cy="${top + 2}" r="4.2" fill="#E0F2FE" stroke="#38BDF8" stroke-width="1.3"/><circle cx="${cx + 19}" cy="${top + 4}" r="3.4" fill="#FBCFE8" stroke="#A855F7" stroke-width="1.2"/>${star(cx, top - 3, 4.4)}</g>`;
    case 'boutique': // 星光时尚馆屋顶粉色大蝴蝶结
      return `<g class="bld-feature" aria-hidden="true"><path d="M${cx} ${top + 1} C${cx - 11} ${top - 7}, ${cx - 11} ${top + 7}, ${cx} ${top + 1} C${cx + 11} ${top + 7}, ${cx + 11} ${top - 7}, ${cx} ${top + 1} Z" fill="#F472B6" stroke="#FFFFFF" stroke-width="1.3"/><circle cx="${cx}" cy="${top + 1}" r="2.6" fill="#FDE047"/></g>`;
    default:
      return '';
  }
}

function house(b: BuildingSpec, state: 'open' | 'locked' | 'soon', busy: boolean, hint: string, language: TownRenderOptions['language'] = 'en-zh'): string {
  const cx = b.x + b.w / 2;
  const label = b.name.length > 8 ? `${b.name.slice(0, 8)}…` : b.name;
  // 已开放的建筑屋顶高一些更醒目；未开放的矮一些，后排才不会被前排挡住
  const roofH = state === 'open' ? 44 : 30;
  const twoLines = language !== 'en';
  const pillW = Math.max(textWidth(language === 'zh-en' ? label : SIGN_EN[b.scene], 10.5), twoLines ? textWidth(language === 'zh-en' ? SIGN_EN[b.scene] : label, 8) : 0) + 10;
  return `<g class="bld bld-${state}" data-scene="${b.scene}" data-hint="${hint}" role="button" tabindex="0" aria-label="${b.name}${state === 'open' ? '' : '（未开放）'}">
      <ellipse cx="${cx}" cy="${b.y + b.h + 3}" rx="${b.w / 2 + 6}" ry="7" fill="rgba(120, 80, 140, 0.14)"/>
      <rect x="${b.x - 6}" y="${b.y - 4}" width="${b.w + 12}" height="${b.h + 6}" rx="10" fill="${b.body}" stroke="${b.roof}" stroke-width="2.4"/>
      <path d="M${b.x - 12} ${b.y + 2} Q${cx} ${b.y - roofH} ${b.x + b.w + 12} ${b.y + 2} Z" fill="${b.roof}" stroke="#FFFFFF" stroke-width="2.2" stroke-linejoin="round"/>
      <circle cx="${cx}" cy="${b.y - roofH + 22}" r="4.5" fill="#FFFFFF" opacity="0.9"/>
      <rect x="${cx - 10}" y="${b.y + b.h - 24}" width="20" height="26" rx="10" fill="${b.roof}" stroke="#FFFFFF" stroke-width="1.6"/>
      <circle cx="${cx + 5}" cy="${b.y + b.h - 10}" r="1.8" fill="#FDE047"/>
      <circle cx="${b.x + 16}" cy="${b.y + 20}" r="8" fill="#E0F2FE" stroke="#FFFFFF" stroke-width="1.8"/>
      <path d="M${b.x + 8} ${b.y + 20} L${b.x + 24} ${b.y + 20} M${b.x + 16} ${b.y + 12} L${b.x + 16} ${b.y + 28}" stroke="#FFFFFF" stroke-width="1.2"/>
      <circle cx="${b.x + b.w - 16}" cy="${b.y + 20}" r="8" fill="#E0F2FE" stroke="#FFFFFF" stroke-width="1.8"/>
      <path d="M${b.x + b.w - 24} ${b.y + 20} L${b.x + b.w - 8} ${b.y + 20} M${b.x + b.w - 16} ${b.y + 12} L${b.x + b.w - 16} ${b.y + 28}" stroke="#FFFFFF" stroke-width="1.2"/>
      <circle cx="${cx}" cy="${b.y + 14}" r="13" fill="#FFFFFF" opacity="0.95"/>
      ${signIcon(b.sign, cx, b.y + 14, b.roof)}
      ${state === 'open' ? roofFeature(b) : ''}
      ${busy && state === 'open' ? `<g class="bld-busy"><circle cx="${b.x + b.w + 2}" cy="${b.y - 6}" r="9" fill="#FDE047" stroke="#D97706" stroke-width="1.6"/><text x="${b.x + b.w + 2}" y="${b.y - 1}" text-anchor="middle" font-size="14" font-weight="900" fill="#B45309">!</text></g>` : ''}
      ${state === 'locked' ? `<g class="bld-lock"><circle cx="${b.x + b.w + 2}" cy="${b.y - 4}" r="8.5" fill="#FFFFFF" stroke="#94A3B8" stroke-width="1.5"/><rect x="${b.x + b.w - 2.5}" y="${b.y - 4}" width="9" height="7" rx="1.6" fill="#94A3B8"/><path d="M${b.x + b.w - 1} ${b.y - 4} L${b.x + b.w - 1} ${b.y - 7} A${2.5} ${2.5} 0 0 1 ${b.x + b.w + 4} ${b.y - 7} L${b.x + b.w + 4} ${b.y - 4}" fill="none" stroke="#94A3B8" stroke-width="1.6"/></g>` : ''}
      ${state === 'soon' ? `<g class="bld-soon-tag" aria-hidden="true"><rect x="${b.x + b.w - 15}" y="${b.y - 13}" width="31" height="13" rx="6.5" fill="#FFFFFF" stroke="#CBD5E1" stroke-width="1"/><text x="${b.x + b.w + 0.5}" y="${b.y - 3.8}" text-anchor="middle" font-size="7.5" font-weight="800" fill="#64748B" font-family="var(--font-cute)">筹建中</text></g>` : ''}
      <rect x="${cx - pillW / 2}" y="${b.y + b.h + 3}" width="${pillW}" height="${twoLines ? 25 : 15}" rx="7" fill="#FFFFFF" fill-opacity="0.74"/>
      <text x="${cx}" y="${b.y + b.h + 14}" text-anchor="middle" class="bld-label">${language === 'zh-en' ? label : SIGN_EN[b.scene]}</text>
      ${twoLines ? `<text x="${cx}" y="${b.y + b.h + 24}" text-anchor="middle" class="bld-label bld-label-sub">${language === 'zh-en' ? SIGN_EN[b.scene] : label}</text>` : ''}
    </g>`;
}

const tree = (x: number, y: number, s = 1) =>
  `<g transform="translate(${x} ${y}) scale(${s})"><rect x="-3" y="6" width="6" height="16" rx="2" fill="#C98A5B"/><circle cx="-10" cy="2" r="11" fill="#86EFAC"/><circle cx="10" cy="2" r="11" fill="#6EE7B7"/><circle cx="0" cy="-8" r="13" fill="#4ADE80"/><circle cx="-4" cy="-10" r="3" fill="#FFFFFF" opacity="0.5"/></g>`;
const bush = (x: number, y: number, s = 1) =>
  `<g transform="translate(${x} ${y}) scale(${s})"><circle cx="-10" cy="2" r="9" fill="#86EFAC"/><circle cx="10" cy="2" r="9" fill="#86EFAC"/><circle cx="0" cy="-3" r="10" fill="#6EE7B7"/></g>`;
const FLOWER_SPOTS: Array<[number, number, string]> = [
  [-14, 0, '#F9A8D4'],
  [0, -4, '#FDE047'],
  [14, 0, '#C4B5FD'],
];
const flowers = (x: number, y: number) =>
  `<g transform="translate(${x} ${y})">${FLOWER_SPOTS
    .map(([dx, dy, c]) => `<path d="M${dx} ${dy + 3} L${dx} ${dy + 10}" stroke="#4ADE80" stroke-width="1.6"/>${[0, 72, 144, 216, 288].map((deg) => `<circle cx="${dx + 3 * Math.cos((deg * Math.PI) / 180)}" cy="${dy + 3 * Math.sin((deg * Math.PI) / 180)}" r="2.4" fill="${c}"/>`).join('')}<circle cx="${dx}" cy="${dy}" r="1.6" fill="#fff"/>`)
    .join('')}</g>`;

function star(cx: number, cy: number, r: number): string {
  const s = r * 0.42;
  return `<path d="M${cx} ${cy - r} L${cx + s} ${cy - s} L${cx + r} ${cy} L${cx + s} ${cy + s} L${cx} ${cy + r} L${cx - s} ${cy + s} L${cx - r} ${cy} L${cx - s} ${cy - s} Z"/>`;
}

export function renderTownSVG(content: Content, opts: TownRenderOptions): string {
  const stateOf = (scene: string): 'open' | 'locked' | 'soon' =>
    opts.open.includes(scene) ? 'open' : scene in opts.locks ? 'locked' : 'soon';
  const hintOf = (scene: string): string => {
    if (opts.open.includes(scene)) return '';
    if (scene in opts.locks) return opts.locks[scene];
    const s = opts.soon.find((x) => x.scene === scene);
    return s ? (s.unlocked ? '这里正在装修中，敬请期待！' : s.hint) : '还没有开放哦';
  };
  const undiscovered = content.raw.scenes.discoveries.filter((d) => d.scene === 'town' && !opts.found.includes(d.id));
  return scopeIds(`<svg viewBox="0 0 ${TOWN_W} ${TOWN_H}" class="town-svg" xmlns="http://www.w3.org/2000/svg" role="group" aria-label="梦幻小镇地图">
    <defs>
      <linearGradient id="townSky" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#D8EEFF"/><stop offset="70%" stop-color="#FDF2F8"/><stop offset="100%" stop-color="#FFF7ED"/></linearGradient>
      <radialGradient id="townSun" cx="50%" cy="50%" r="50%"><stop offset="0%" stop-color="#FEF08A"/><stop offset="100%" stop-color="#FDE047" stop-opacity="0"/></radialGradient>
    </defs>
    <rect width="${TOWN_W}" height="${TOWN_H}" fill="url(#townSky)"/>
    <circle cx="352" cy="38" r="44" fill="url(#townSun)"/>
    <circle cx="352" cy="38" r="15" fill="#FDE047" stroke="#FCD34D" stroke-width="2"/>
    <g class="cloud cloud-a"><ellipse cx="62" cy="34" rx="20" ry="9" fill="#FFFFFF"/><ellipse cx="76" cy="28" rx="13" ry="9" fill="#FFFFFF"/><ellipse cx="48" cy="29" rx="11" ry="7" fill="#FFFFFF"/></g>
    <g class="cloud cloud-b"><ellipse cx="232" cy="22" rx="17" ry="8" fill="#FFFFFF" opacity="0.9"/><ellipse cx="244" cy="17" rx="11" ry="7" fill="#FFFFFF" opacity="0.9"/></g>
    <ellipse cx="80" cy="190" rx="150" ry="60" fill="#BBF0D0"/>
    <ellipse cx="330" cy="230" rx="150" ry="76" fill="#A7E8C0"/>
    <rect x="0" y="160" width="${TOWN_W}" height="${TOWN_H - 160}" fill="#A7E8C0"/>
    <path d="M0 168 Q176 128 332 155 Q496 181 650 150 L650 220 L0 220 Z" fill="#BBF0D0"/>
    <g fill="none" stroke="#FDE7C8" stroke-width="13" stroke-linecap="round">
      <path d="M39 146 Q125 127 221 149 T484 142 M43 268 Q130 289 220 273 T480 269"/>
      <path d="M65 106V141 M197 98V144 M322 113V147 M452 106V144 M71 147V191 M196 148V208 M320 148V190 M446 149V205 M116 275V311 M254 279V316 M405 271V311"/>
      <path d="M247 148 Q225 196 250 268"/>
      <path d="M484 142 Q550 165 585 140 V104 M585 140 Q606 243 540 273 Q510 281 480 269"/>
    </g>
    <ellipse cx="249" cy="157" rx="29" ry="23" fill="#FFF4DC"/>
    ${BUILDINGS.map((b) => house(b, stateOf(b.scene), opts.busy.includes(b.scene), hintOf(b.scene), opts.language)).join('\n')}
    <g class="fountain" transform="translate(44 -21) scale(.6)">
      <ellipse cx="344" cy="248" rx="24" ry="9" fill="#BAE6FD" stroke="#38BDF8" stroke-width="2"/>
      <path d="M322 240 L366 240 L360 248 L328 248 Z" fill="#E0F2FE" stroke="#38BDF8" stroke-width="2"/>
      <rect x="341" y="222" width="6" height="20" rx="3" fill="#E0F2FE" stroke="#38BDF8" stroke-width="1.6"/>
      <path d="M344 222 C334 214, 330 226, 334 236 M344 222 C354 214, 358 226, 354 236 M344 222 C344 214, 340 212, 344 208" fill="none" stroke="#7DD3FC" stroke-width="2.2" stroke-linecap="round"/>
    </g>
    ${tree(122, 39, 0.85)}${tree(381, 41, 0.65)}${tree(506, 232, 0.72)}${tree(462, 325, 0.78)}${tree(8, 140, 0.8)}${tree(392, 128, 0.85)}${tree(386, 206, 0.7)}
    ${bush(10, 154, 0.8)}${bush(390, 158, 0.7)}${bush(104, 270, 0.6)}
    ${flowers(390, 150)}${flowers(14, 174)}${flowers(121, 302)}${flowers(380, 196)}
    ${tree(621, 223, 1.2)}${tree(592, 313, 1.3)}${flowers(623, 280)}${flowers(549, 330)}
    ${TOWN_RESIDENTS.map(({ id, en, x, y }) => {
      const npc = content.npcs.get(id);
      if (!npc) return '';
      const marker = id === 'mimi' && opts.puzzleState !== 'done' ? (opts.puzzleState === 'active' ? '?' : '!') : '';
      return `<g class="town-resident" role="button" tabindex="0" aria-label="${en} / ${npc.name}" data-npc="${id}" transform="translate(${x} ${y})">
        <circle r="18" fill="#FFFBEB" stroke="#FFF" stroke-width="2"/>
        <g transform="translate(-16 -17)">${renderNpcAvatarSVG(npc.species, true, 32)}</g>
        <text y="27" class="bld-label" text-anchor="middle">${opts.language === 'zh-en' ? npc.name : en}</text>
        ${opts.language !== 'en' ? `<text y="37" class="bld-label bld-label-sub" text-anchor="middle">${opts.language === 'zh-en' ? en : npc.name}</text>` : ''}
        ${marker ? `<circle cx="16" cy="-14" r="8" fill="#FDE047"/><text x="16" y="-10" fill="#7C2D12" font-size="12" font-weight="900" text-anchor="middle">${marker}</text>` : ''}
      </g>`;
    }).join('')}
    ${undiscovered
      .map(
        (d) =>
          `<g class="discovery" data-find="${d.id}" transform="translate(${d.x} ${d.y})"><circle r="15" fill="transparent"/><g fill="#FDE047" stroke="#FFFFFF" stroke-width="1.4" opacity="0.8">${star(0, 0, 7)}</g></g>`,
      )
      .join('')}
  </svg>`, svgUid());
}

export function buildingThumbSVG(scene: string, size = 72): string {
  const b = BUILDINGS.find((x) => x.scene === scene) ?? BUILDINGS[0];
  const pad = 10;
  const g = house({ ...b, x: b.x + 1000, y: b.y + 1000 }, 'open', false, '');
  return `<svg width="${size}" height="${size}" viewBox="${b.x + 1000 - pad} ${b.y + 1000 - 52} ${b.w + pad * 2} ${b.h + pad + 52 + 14}" xmlns="http://www.w3.org/2000/svg" class="bld-thumb">${g.replace(/<text[\s\S]*?<\/text>/, '')}</svg>`;
}
