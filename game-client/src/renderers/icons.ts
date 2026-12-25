/**
 * 贴纸与界面小图标（全部为矢量，可安全放进照片和存档快照）。
 */

function star(cx: number, cy: number, r: number, fill: string, opacity = 1): string {
  const s = r * 0.42;
  return `<path d="M${cx} ${cy - r} L${cx + s} ${cy - s} L${cx + r} ${cy} L${cx + s} ${cy + s} L${cx} ${cy + r} L${cx - s} ${cy + s} L${cx - r} ${cy} L${cx - s} ${cy - s} Z" fill="${fill}" opacity="${opacity}"/>`;
}

function heart(cx: number, cy: number, r: number, fill: string): string {
  return `<path d="M${cx} ${cy + r} C${cx - r} ${cy}, ${cx - r * 0.9} ${cy - r}, ${cx - r * 0.4} ${cy - r} C${cx - r * 0.1} ${cy - r}, ${cx} ${cy - r * 0.5}, ${cx} ${cy - r * 0.4} C${cx} ${cy - r * 0.5}, ${cx + r * 0.1} ${cy - r}, ${cx + r * 0.4} ${cy - r} C${cx + r * 0.9} ${cy - r}, ${cx + r} ${cy}, ${cx} ${cy + r} Z" fill="${fill}"/>`;
}

const ICON: Record<string, string> = {
  key: `<circle cx="19" cy="19" r="10" fill="none" stroke="#F59E0B" stroke-width="5"/><circle cx="19" cy="19" r="3" fill="#FFF7ED"/><path d="M26 26 L40 40 M34 34 L39 29 M30 30 L35 25" stroke="#F59E0B" stroke-width="5" stroke-linecap="round"/>`,
  photo: `<rect x="5" y="12" width="38" height="28" rx="5" fill="#FFFFFF" stroke="#A855F7" stroke-width="2.6"/><path d="M15 12 L18 6 L30 6 L33 12 Z" fill="#E9D5FF" stroke="#A855F7" stroke-width="2.2" stroke-linejoin="round"/><circle cx="24" cy="26" r="8" fill="#C084FC" stroke="#7E22CE" stroke-width="2"/><circle cx="24" cy="26" r="3.6" fill="#FFF7FA"/>`,
  party: `<path d="M10 40 L24 8 L38 40 Z" fill="#FF8AC2" stroke="#DB2777" stroke-width="2" stroke-linejoin="round"/><path d="M16.5 26 L31.5 26 M13.3 33 L34.7 33" stroke="#FFFFFF" stroke-width="2"/>${[0, 1, 2, 3, 4].map((i) => star(10 + i * 7.5, 6 + (i % 2) * 3, 3.2, ['#FDE047', '#60A5FA', '#34D399', '#FB7185', '#A78BFA'][i])).join('')}`,
  star: `${star(24, 24, 19, '#FDE047')}<path d="M24 9 L25.6 21 L36 24" stroke="#FEF9C3" stroke-width="3" fill="none" stroke-linecap="round"/>`,
  math: `<rect x="5" y="7" width="38" height="34" rx="7" fill="#ECFDF5" stroke="#10B981" stroke-width="2.6"/><path d="M24 13 L24 23 M19 18 L29 18" stroke="#047857" stroke-width="3.4" stroke-linecap="round"/><circle cx="16" cy="31" r="2.6" fill="#047857"/><circle cx="24" cy="31" r="2.6" fill="#047857"/><circle cx="32" cy="31" r="2.6" fill="#047857"/>`,
  abc: `<rect x="5" y="7" width="38" height="34" rx="7" fill="#EDE9FE" stroke="#8B5CF6" stroke-width="2.6"/><text x="24" y="31" text-anchor="middle" font-family="'Comic Sans MS','Microsoft YaHei',sans-serif" font-size="17" font-weight="900" fill="#6D28D9">ABC</text>`,
  letter: `<rect x="5" y="11" width="38" height="27" rx="5" fill="#FFF7FA" stroke="#F472B6" stroke-width="2.6"/><path d="M6 13 L24 27 L42 13" fill="none" stroke="#F472B6" stroke-width="2.4" stroke-linejoin="round"/>${heart(24, 33, 5, '#FB7185')}`,
  coin: `<circle cx="24" cy="24" r="19" fill="#FBBF24" stroke="#D97706" stroke-width="2.4"/><circle cx="24" cy="24" r="13" fill="#FDE047"/>${star(24, 24, 9, '#D97706')}`,
  gem: `<path d="M8 20 L15 10 L33 10 L40 20 L24 41 Z" fill="#C7D2FE" stroke="#6366F1" stroke-width="2" stroke-linejoin="round"/><path d="M8 20 L40 20 M15 10 L24 41 L33 10" fill="none" stroke="#FFFFFF" stroke-width="1.6"/>`,
  lock: `<rect x="10" y="21" width="28" height="21" rx="6" fill="#94A3B8"/><path d="M16 21 L16 15 A8 8 0 0 1 32 15 L32 21" fill="none" stroke="#94A3B8" stroke-width="4"/><circle cx="24" cy="31" r="3.4" fill="#F1F5F9"/>`,
  heart: heart(24, 25, 17, '#FB7185'),
  sparkle: `${star(24, 24, 17, '#FEF08A')}${star(37, 11, 5.5, '#F9A8D4')}${star(10, 34, 4.5, '#C4B5FD')}`,
  // 小屋：顶部栏的「回小镇」
  house: `<path d="M7 24 L24 9 L41 24 Z" fill="#FF8AC2" stroke="#DB2777" stroke-width="2.2" stroke-linejoin="round"/><rect x="12" y="24" width="24" height="16" rx="3" fill="#FFF1F7" stroke="#DB2777" stroke-width="2.2"/><rect x="20.5" y="30" width="7" height="10" rx="2.5" fill="#FF8AC2"/><circle cx="24" cy="9" r="3" fill="#FDE047"/>`,
  // 图鉴：一本摊开的书
  book: `<path d="M6 12 C13 9, 20 10, 24 13.5 C28 10, 35 9, 42 12 V37 C35 34, 28 35, 24 38 C20 35, 13 34, 6 37 Z" fill="#FFFFFF" stroke="#A855F7" stroke-width="2.2" stroke-linejoin="round"/><path d="M24 13.5 V38" stroke="#A855F7" stroke-width="2"/>${star(24, 9, 4.5, '#FDE047')}`,
  sound: `<path d="M8 19 H15 L25 10 V38 L15 29 H8 Z" fill="#C084FC" stroke="#7E22CE" stroke-width="2.2" stroke-linejoin="round"/><path d="M31 18 C36 21, 36 27, 31 30 M35 13 C43 19, 43 29, 35 35" fill="none" stroke="#7E22CE" stroke-width="2.6" stroke-linecap="round"/>`,
  mute: `<path d="M8 19 H15 L25 10 V38 L15 29 H8 Z" fill="#E9D5FF" stroke="#7E22CE" stroke-width="2.2" stroke-linejoin="round"/><path d="M32 18 L43 30 M43 18 L32 30" stroke="#BE123C" stroke-width="3" stroke-linecap="round"/>`,
};

/** 全部界面小图标的 key；素材清单（scripts/gen-manifest.mjs）里的 ui.* 必须与此一致 */
export const ICON_KEYS = Object.keys(ICON);

/** 泡泡（U+1FAE7 的泡泡表情在旧字体上没有字形，菜单里一律用这枚矢量图标） */
const BUBBLES = `<circle cx="19" cy="28" r="12" fill="#E0F2FE" stroke="#38BDF8" stroke-width="2.6"/><path d="M13 23 A7 7 0 0 1 20 18.5" fill="none" stroke="#FFFFFF" stroke-width="2.6" stroke-linecap="round"/><circle cx="34" cy="14" r="7.5" fill="#FCE7F3" stroke="#F472B6" stroke-width="2.4"/><path d="M30.5 11 A4 4 0 0 1 34.5 8.8" fill="none" stroke="#FFFFFF" stroke-width="2" stroke-linecap="round"/><circle cx="35" cy="34" r="5" fill="#EDE9FE" stroke="#A855F7" stroke-width="2.2"/><circle cx="11" cy="11" r="3.6" fill="#ECFDF5" stroke="#34D399" stroke-width="2"/>`;

export function renderBubblesIconSVG(size = 24): string {
  return `<svg width="${size}" height="${size}" viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" class="icon-svg" aria-hidden="true">${BUBBLES}</svg>`;
}

export function renderIconSVG(key: string, size = 32): string {
  return `<svg width="${size}" height="${size}" viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" class="icon-svg" aria-hidden="true">${ICON[key] ?? ICON.sparkle}</svg>`;
}

/** 贴纸：白色波浪边 + 彩色圆环 + 中间的图案 + 星光 */
export function renderStickerSVG(inner: string, opts: { locked?: boolean; size?: number; ring?: string } = {}): string {
  const size = opts.size ?? 96;
  const ring = opts.ring ?? '#F9A8D4';
  const scallops = Array.from({ length: 14 }, (_, i) => {
    const a = (i / 14) * Math.PI * 2;
    return `<circle cx="${48 + 43 * Math.cos(a)}" cy="${48 + 43 * Math.sin(a)}" r="6.5" fill="${opts.locked ? '#CBD5E1' : '#FFFFFF'}"/>`;
  }).join('');
  const body = opts.locked
    ? `<circle cx="48" cy="48" r="44" fill="#E2E8F0"/><text x="48" y="60" text-anchor="middle" font-family="'Comic Sans MS','Microsoft YaHei',sans-serif" font-size="32" font-weight="900" fill="#94A3B8">?</text>`
    : `<circle cx="48" cy="48" r="44" fill="#FFFFFF"/><circle cx="48" cy="48" r="40" fill="#FFFDF7" stroke="${ring}" stroke-width="3" stroke-dasharray="7 4"/>
       <g transform="translate(48 48) scale(0.95) translate(-24 -24)">${inner}</g>
       ${star(76, 20, 5, '#FDE047')}${star(18, 66, 3.6, '#F9A8D4')}`;
  return `<svg width="${size}" height="${size}" viewBox="0 0 96 96" xmlns="http://www.w3.org/2000/svg" class="sticker-svg${opts.locked ? ' is-locked' : ''}" role="img" aria-label="贴纸">${scallops}${body}</svg>`;
}

export { star as starPath, heart as heartPath };
