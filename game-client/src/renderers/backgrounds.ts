/**
 * 拍照背景（320×400，和角色同一坐标系）与照片合成。
 */
import type { Content } from '../core/content';
import type { Expression, Look, Pose, StickerPlacement } from '../core/types';
import { renderCharacterSVG } from './actor/character';
import { scopeIds, svgUid } from './uid';
import { portraitLayers, type Portrait } from './boutique/portrait';
import { escapeSvgText } from '../core/home/photoWall';

function star(cx: number, cy: number, r: number, fill: string, opacity = 1): string {
  const s = r * 0.42;
  return `<path d="M${cx} ${cy - r} L${cx + s} ${cy - s} L${cx + r} ${cy} L${cx + s} ${cy + s} L${cx} ${cy + r} L${cx - s} ${cy + s} L${cx - r} ${cy} L${cx - s} ${cy - s} Z" fill="${fill}" opacity="${opacity}"/>`;
}

function flower(x: number, y: number, c: string, s = 1): string {
  return `<g transform="translate(${x} ${y}) scale(${s})"><path d="M0 4 L0 18" stroke="#4ADE80" stroke-width="2"/>${[0, 72, 144, 216, 288].map((deg) => `<circle cx="${5 * Math.cos((deg * Math.PI) / 180)}" cy="${5 * Math.sin((deg * Math.PI) / 180)}" r="4" fill="${c}"/>`).join('')}<circle r="2.6" fill="#FDE047"/></g>`;
}

const BACKGROUND: Record<string, string> = {
  candy_shop: `<rect width="320" height="400" fill="#FCE7F3"/>
    <rect y="305" width="320" height="95" fill="#FBCFE8"/><path d="M0 320H320M0 349H320M0 385H320M56 320L38 400M160 320V400M264 320L282 400" stroke="#FFF" stroke-width="2"/>
    <path d="M0 28H320V87Q305 106 290 87Q274 107 258 87Q242 107 226 87Q210 107 194 87Q178 107 162 87Q146 107 130 87Q114 107 98 87Q82 107 66 87Q50 107 34 87Q18 107 0 87Z" fill="#F472B6"/>
    <path d="M33 28V87M97 28V87M161 28V87M225 28V87M289 28V87" stroke="#FDE68A" stroke-width="27"/>
    <path d="M36 299V158M281 299V174" stroke="#D97706" stroke-width="6"/><circle cx="36" cy="157" r="27" fill="#FB7185" stroke="#FFF" stroke-width="4"/><circle cx="281" cy="165" r="25" fill="#A78BFA" stroke="#FFF" stroke-width="4"/>
    <path d="M22 154Q55 135 50 158Q32 175 37 153M265 165Q285 141 296 163Q287 182 277 168" fill="none" stroke="#FFF" stroke-width="4" stroke-linecap="round"/>`,
  snow_castle: `<rect width="320" height="400" fill="#BAE6FD"/><path d="M0 303Q52 266 105 307Q174 268 226 307Q275 286 320 315V400H0Z" fill="#F0F9FF"/>
    <g fill="#E0E7FF" stroke="#818CF8" stroke-width="2"><path d="M21 294V128H71V294ZM249 294V128H299V294Z"/><path d="M17 128L46 78L75 128ZM245 128L274 78L303 128Z"/><path d="M90 282V150H103V136H116V150H129V136H142V150H155V136H168V150H181V136H194V150H207V136H220V150H232V282Z"/></g>
    <path d="M137 281V219Q160 172 183 219V281Z" fill="#7DD3FC" stroke="#60A5FA" stroke-width="2"/><path d="M40 159H52V203H40ZM268 159H280V203H268Z" fill="#F0F9FF"/>
    ${[[33,47],[92,63],[163,52],[221,65],[288,43],[21,235],[302,222]].map(([x,y])=>star(x,y,9,'#FFF')).join('')}`,
  pet_meadow: `<rect width="320" height="400" fill="#D1FAE5"/><circle cx="257" cy="72" r="34" fill="#FDE68A"/>
    <path d="M0 180Q65 113 137 177Q217 111 320 175V400H0Z" fill="#86EFAC"/><path d="M0 245Q80 217 158 243Q245 215 320 238V400H0Z" fill="#6EE7B7"/>
    <path d="M11 284V204L51 172L91 204V284Z" fill="#FDBA74" stroke="#C2410C" stroke-width="3"/><path d="M5 203L51 164L97 203" fill="none" stroke="#F472B6" stroke-width="9" stroke-linecap="round"/><path d="M34 284V239Q51 211 68 239V284Z" fill="#92400E"/><path d="M241 269H301L292 293H251Z" fill="#60A5FA" stroke="#0284C7" stroke-width="3"/><ellipse cx="271" cy="269" rx="29" ry="9" fill="#E0F2FE"/>
    ${[22,55,265,295].map((x,i)=>flower(x,326+i%2*27,['#F472B6','#A78BFA'][i%2],1.25)).join('')}`,
  gift_room: `<rect width="320" height="400" fill="#FEF3C7"/><rect y="312" width="320" height="88" fill="#FDBA74"/>
    <path d="M0 45Q160 135 320 45" fill="none" stroke="#F59E0B" stroke-width="3"/>
    ${[[26,59],[67,75],[108,85],[149,90],[190,87],[231,79],[272,65]].map(([x,y],i)=>`<path d="M${x} ${y}l25 3l-11 25Z" fill="${['#FB7185','#38BDF8','#A78BFA'][i%3]}"/>`).join('')}
    <path d="M13 244H91V321H13Z M239 257H307V327H239Z" fill="#7DD3FC" stroke="#0284C7" stroke-width="3"/><path d="M44 235H60V322H44Z M266 246H281V327H266Z" fill="#F472B6"/><path d="M52 245Q19 232 30 219Q42 210 52 235Q62 210 74 219Q85 232 52 245ZM273 256Q248 249 252 234Q263 226 273 247Q287 226 295 234Q302 249 273 256Z" fill="#F9A8D4" stroke="#DB2777" stroke-width="2"/>`,
  rainbow_park: `<rect width="320" height="400" fill="#E0F2FE"/><path d="M0 252Q82 195 160 242Q240 201 320 248V400H0Z" fill="#A7F3D0"/><path d="M0 354Q160 309 320 350V400H0Z" fill="#FDE68A"/>
    ${['#FB7185','#FBBF24','#34D399','#60A5FA','#A78BFA'].map((c,i)=>{const r=99-i*11;return `<path d="M${160-r} 151a${r} ${r} 0 0 1 ${2*r} 0" fill="none" stroke="${c}" stroke-width="10"/>`;}).join('')}
    <path d="M11 290L53 188L95 290M225 290L264 190L307 290" fill="none" stroke="#A78BFA" stroke-width="7"/>
    <path d="M39 216V267M66 216V267M251 215V265M277 215V265" stroke="#6366F1" stroke-width="2"/><path d="M36 267H69M248 265H280" stroke="#F472B6" stroke-width="7" stroke-linecap="round"/>`,
  moon_garden: `<rect width="320" height="400" fill="#312E81"/><path d="M244 37a36 36 0 1 0 33 51a29 29 0 0 1 -33 -51Z" fill="#FEF08A"/>
    <path d="M0 244Q60 176 147 249Q234 188 320 240V400H0Z" fill="#4338CA"/><path d="M0 295Q72 254 156 297Q243 254 320 294V400H0Z" fill="#0F766E"/>
    ${[[28,54],[72,82],[128,51],[167,94],[209,62],[295,119],[20,160]].map(([x,y])=>star(x,y,6,'#FFF7D6')).join('')}
    <path d="M23 313V214Q38 197 53 214V313M267 313V214Q282 197 297 214V313" fill="none" stroke="#A78BFA" stroke-width="5"/><path d="M26 229H50V257H26ZM270 229H294V257H270Z" fill="#FDE68A" stroke="#FBBF24" stroke-width="2"/>
    ${[25,57,86,239,268,295].map((x,i)=>flower(x,337+(i%3)*8,['#F9A8D4','#DDD6FE','#FDE047'][i%3],1.4)).join('')}`,
  castle: `
    <defs><linearGradient id="bgWall" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#FFE4F2"/><stop offset="100%" stop-color="#F3E8FF"/></linearGradient></defs>
    <rect width="320" height="400" fill="url(#bgWall)"/>
    <path d="M0 0 L320 0 L320 70 Q290 96 260 70 Q230 44 200 70 Q170 96 140 70 Q110 44 80 70 Q50 96 20 70 L0 58 Z" fill="#FFFFFF" opacity="0.55"/>
    <path d="M20 0 L34 26 L48 0 M74 0 L88 26 L102 0 M128 0 L142 26 L156 0 M182 0 L196 26 L210 0 M236 0 L250 26 L264 0" fill="none" stroke="#F9A8D4" stroke-width="2"/>
    ${([[30, 20, '#FB7185'], [88, 20, '#FDE047'], [146, 20, '#60A5FA'], [204, 20, '#A78BFA'], [262, 20, '#34D399']] as Array<[number, number, string]>).map(([x, , c]) => `<path d="M${x} 26 L${x + 7} 38 L${x + 14} 26 Z" fill="${c}"/>`).join('')}
    <rect x="18" y="150" width="26" height="220" rx="12" fill="#FFFFFF" opacity="0.7"/><rect x="276" y="150" width="26" height="220" rx="12" fill="#FFFFFF" opacity="0.7"/>
    <circle cx="31" cy="150" r="16" fill="#FDE047" opacity="0.8"/><circle cx="289" cy="150" r="16" fill="#FDE047" opacity="0.8"/>
    <path d="M90 120 Q160 40 230 120" fill="none" stroke="#FBCFE8" stroke-width="10"/>
    ${star(118, 84, 6, '#FFFFFF')}${star(160, 62, 8, '#FEF08A')}${star(202, 84, 6, '#FFFFFF')}
    <rect x="0" y="346" width="320" height="54" fill="#FFD1E8"/><rect x="0" y="346" width="320" height="6" fill="#FFFFFF" opacity="0.8"/>`,
  garden: `
    <defs><linearGradient id="bgSky" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#BAE6FD"/><stop offset="100%" stop-color="#E0F2FE"/></linearGradient></defs>
    <rect width="320" height="400" fill="url(#bgSky)"/>
    <circle cx="52" cy="54" r="22" fill="#FEF08A"/><circle cx="52" cy="54" r="14" fill="#FDE047"/>
    <path d="M40 172 Q160 60 280 172" fill="none" stroke="#FB7185" stroke-width="9"/><path d="M50 172 Q160 72 270 172" fill="none" stroke="#FDE047" stroke-width="9"/><path d="M60 172 Q160 84 260 172" fill="none" stroke="#6EE7B7" stroke-width="9"/><path d="M70 172 Q160 96 250 172" fill="none" stroke="#93C5FD" stroke-width="9"/>
    <ellipse cx="74" cy="176" rx="30" ry="13" fill="#FFFFFF"/><ellipse cx="248" cy="176" rx="30" ry="13" fill="#FFFFFF"/>
    <ellipse cx="250" cy="70" rx="24" ry="10" fill="#FFFFFF" opacity="0.9"/><ellipse cx="262" cy="64" rx="14" ry="8" fill="#FFFFFF" opacity="0.9"/>
    <ellipse cx="60" cy="330" rx="180" ry="90" fill="#86EFAC"/><ellipse cx="280" cy="340" rx="180" ry="90" fill="#6EE7B7"/>
    <path d="M22 0 L24 70 M26 34 L10 20 M25 48 L44 32" stroke="#8FD9A5" stroke-width="6" stroke-linecap="round"/>
    ${flower(26, 322, '#F9A8D4', 1.3)}${flower(292, 316, '#C4B5FD', 1.3)}${flower(58, 350, '#FDE047', 1.1)}${flower(264, 352, '#FB7185', 1.1)}
    <ellipse cx="160" cy="388" rx="86" ry="10" fill="rgba(22,101,52,0.14)"/>`,
  starry: `
    <defs><linearGradient id="bgNight" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#312E81"/><stop offset="60%" stop-color="#6D28D9"/><stop offset="100%" stop-color="#C084FC"/></linearGradient></defs>
    <rect width="320" height="400" fill="url(#bgNight)"/>
    ${[
      [26, 40, 3], [70, 26, 2], [118, 54, 3.5], [168, 22, 2.4], [212, 48, 3], [262, 30, 2], [296, 62, 3.2], [40, 96, 2.2], [92, 84, 2.8], [150, 104, 2], [232, 98, 2.6], [284, 118, 2], [18, 150, 2.4], [300, 170, 2.6],
    ]
      .map(([x, y, r]) => star(x, y, r, '#FEF08A'))
      .join('')}
    <circle cx="272" cy="64" r="30" fill="#FEF9C3"/><circle cx="284" cy="56" r="26" fill="#6D28D9" opacity="0.92"/>
    <path d="M0 250 Q80 214 160 250 Q240 286 320 250 L320 400 L0 400 Z" fill="#4C1D95" opacity="0.75"/>
    <ellipse cx="160" cy="388" rx="90" ry="10" fill="rgba(233,213,255,0.25)"/>`,
  rainbow: `
    <defs><linearGradient id="bgCloud" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#EDE9FE"/><stop offset="100%" stop-color="#FFF1F2"/></linearGradient></defs>
    <rect width="320" height="400" fill="url(#bgCloud)"/>
    <path d="M10 300 Q160 20 310 300" fill="none" stroke="#FB7185" stroke-width="16"/><path d="M30 300 Q160 56 290 300" fill="none" stroke="#FDE047" stroke-width="16"/><path d="M50 300 Q160 92 270 300" fill="none" stroke="#6EE7B7" stroke-width="16"/><path d="M70 300 Q160 128 250 300" fill="none" stroke="#93C5FD" stroke-width="16"/>
    ${[[30, 296], [290, 296], [24, 160], [296, 170]].map(([x, y]) => `<g fill="#FFFFFF"><ellipse cx="${x}" cy="${y}" rx="34" ry="15"/><ellipse cx="${x - 12}" cy="${y - 10}" rx="18" ry="13"/><ellipse cx="${x + 14}" cy="${y - 8}" rx="16" ry="11"/></g>`).join('')}
    <rect x="0" y="330" width="320" height="70" fill="#FFFFFF" opacity="0.75"/><ellipse cx="160" cy="392" rx="100" ry="10" fill="#E9D5FF" opacity="0.8"/>`,
  seaside: `
    <defs><linearGradient id="bgSea" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#E0F2FE"/><stop offset="100%" stop-color="#7DD3FC"/></linearGradient></defs>
    <rect width="320" height="400" fill="url(#bgSea)"/>
    <circle cx="262" cy="62" r="24" fill="#FEF08A"/><circle cx="262" cy="62" r="15" fill="#FDE047"/>
    <ellipse cx="70" cy="60" rx="28" ry="11" fill="#FFFFFF"/><ellipse cx="84" cy="53" rx="16" ry="9" fill="#FFFFFF"/>
    <path d="M0 236 Q40 224 80 236 Q120 248 160 236 Q200 224 240 236 Q280 248 320 236 L320 320 L0 320 Z" fill="#38BDF8" opacity="0.55"/>
    <path d="M0 262 Q40 250 80 262 Q120 274 160 262 Q200 250 240 262 Q280 274 320 262 L320 330 L0 330 Z" fill="#0EA5E9" opacity="0.45"/>
    <path d="M204 226 L204 176 L238 216 Z" fill="#FFFFFF" stroke="#F9A8D4" stroke-width="2"/><path d="M204 226 L260 226 L250 236 L212 236 Z" fill="#FB7185"/>
    <path d="M0 316 Q80 300 160 316 Q240 332 320 316 L320 400 L0 400 Z" fill="#FEEFC8"/>
    <ellipse cx="160" cy="390" rx="88" ry="10" fill="rgba(217,119,6,0.16)"/>
    <path d="M46 352 a9 6 0 0 1 18 0 Z" fill="#FB7185" stroke="#DB2777" stroke-width="1.4"/><path d="M50 352 L64 352" stroke="#DB2777" stroke-width="1.2"/>
    <path d="M268 362 a8 5 0 0 1 16 0 Z" fill="#C4B5FD" stroke="#8B5CF6" stroke-width="1.3"/>`,
  bakery: `
    <defs><linearGradient id="bgShop" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#FFF7ED"/><stop offset="100%" stop-color="#FFEDD5"/></linearGradient></defs>
    <rect width="320" height="400" fill="url(#bgShop)"/>
    ${Array.from({ length: 10 }, (_, i) => `<path d="M${i * 32} 0 L${i * 32 + 32} 0 L${i * 32 + 32} 40 Q${i * 32 + 16} 62 ${i * 32} 40 Z" fill="${i % 2 ? '#FFF7FA' : '#FF8AC2'}"/>`).join('')}
    <rect x="0" y="330" width="320" height="70" fill="#FAD9B8"/><rect x="0" y="330" width="320" height="5" fill="#EFC09A"/>
    <rect x="20" y="132" width="110" height="8" rx="4" fill="#F6C98F" stroke="#D97706" stroke-width="1.6"/><rect x="190" y="132" width="110" height="8" rx="4" fill="#F6C98F" stroke="#D97706" stroke-width="1.6"/>
    <rect x="20" y="222" width="110" height="8" rx="4" fill="#F6C98F" stroke="#D97706" stroke-width="1.6"/><rect x="190" y="222" width="110" height="8" rx="4" fill="#F6C98F" stroke="#D97706" stroke-width="1.6"/>
    <rect x="30" y="108" width="20" height="24" rx="4" fill="#FF8AC2" stroke="#DB2777" stroke-width="1.4"/><rect x="58" y="114" width="16" height="18" rx="3" fill="#C4B5FD" stroke="#8B5CF6" stroke-width="1.4"/><rect x="82" y="104" width="24" height="28" rx="5" fill="#FDE047" stroke="#D97706" stroke-width="1.4"/>
    <rect x="200" y="110" width="22" height="22" rx="4" fill="#6EE7B7" stroke="#059669" stroke-width="1.4"/><rect x="230" y="104" width="20" height="28" rx="5" fill="#FB7185" stroke="#DB2777" stroke-width="1.4"/><rect x="258" y="114" width="24" height="18" rx="3" fill="#93C5FD" stroke="#2563EB" stroke-width="1.4"/>
    <ellipse cx="60" cy="216" rx="18" ry="6" fill="#FFFFFF" stroke="#F9A8D4" stroke-width="1.4"/><path d="M46 208 Q60 190 74 208 Z" fill="#FFFBEB" stroke="#F59E0B" stroke-width="1.4"/><circle cx="60" cy="194" r="4" fill="#F43F5E"/>
    <ellipse cx="250" cy="216" rx="18" ry="6" fill="#FFFFFF" stroke="#F9A8D4" stroke-width="1.4"/><path d="M238 206 L262 206 L258 216 L242 216 Z" fill="#FBCFE8" stroke="#DB2777" stroke-width="1.4"/><path d="M237 205 C239 192, 261 192, 263 205 Z" fill="#E9D5FF" stroke="#9333EA" stroke-width="1.4"/>
    <ellipse cx="160" cy="392" rx="86" ry="10" fill="rgba(180,83,9,0.16)"/>`,
};

/** 每次渲染换一组 id：相册里多张同背景的照片同时显示时，渐变定义不会重名 */
const scopedBackground = (id: string): string => scopeIds(BACKGROUND[id] ?? BACKGROUND.castle, svgUid());

export function renderBackgroundSVG(id: string): string {
  return `<svg viewBox="0 0 320 400" xmlns="http://www.w3.org/2000/svg" class="bg-svg" preserveAspectRatio="xMidYMid slice">${scopedBackground(id)}</svg>`;
}

/** 背景的纯内容部分（不带外层 svg 标签），用于和角色合成一张照片 */
export function backgroundMarkup(id: string): string {
  return scopedBackground(id);
}

export interface PhotoComposeOptions {
  portrait?: Portrait;
  background: string;
  look: Look;
  expression: Expression;
  pose: Pose;
  stickers: StickerPlacement[];
  /** 把贴纸 id 变成 SVG 的函数（由素材注册表提供，避免循环依赖） */
  stickerArt: (id: string) => string;
  caption?: string;
  content: Content;
}

/** 合成一张完整照片的 SVG：背景 + 角色 + 贴纸 + 署名 */
export function composePhotoSVG(opts: PhotoComposeOptions): string {
  const held = opts.portrait?.pet?.held ? opts.portrait.pet.state : undefined;
  const character = renderCharacterSVG(opts.look, opts.content, { expression: opts.expression, pose: opts.pose, still: true, shadow: true,
    equippedBags: opts.portrait?.equipment, gesture: held ? 'hug_teddy' : undefined, heldPet: held,
    floorSit: opts.pose === 'sit' && !opts.portrait?.props.chair })
    .replace(/^<svg[^>]*>/, '')
    .replace(/<\/svg>\s*$/, '');
  const stickers = opts.stickers
    .map((s, index) => {
      const art = opts.stickerArt(s.id).replace(/^<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '');
      return `<g data-photo-drag="sticker-${index}" transform="translate(${(s.x * 320).toFixed(1)} ${(s.y * 400).toFixed(1)}) scale(${(s.size / 96).toFixed(3)}) translate(-48 -48)">${art}</g>`;
    })
    .join('');
  // 署名放在照片上方的缎带上，不挡住角色
  const name = escapeSvgText(opts.caption ?? '');
  const ribbon = Math.min(292, (opts.caption?.length ?? 0) * 17 + 28);
  const caption = name
    ? `<g font-family="'Comic Sans MS','Microsoft YaHei','PingFang SC',sans-serif" font-weight="700" text-anchor="middle"><rect x="${160 - ribbon / 2}" y="10" width="${ribbon}" height="26" rx="13" fill="#FFFFFF" stroke="#F9A8D4" stroke-width="2"/><text x="160" y="29" font-size="16" fill="#9D174D">${name}</text></g>`
    : '';
  const portrait = opts.portrait ? portraitLayers(opts.portrait, character, opts.content) : `<g transform="translate(8 0)">${character}</g>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 400" width="640" height="800">${backgroundMarkup(opts.background)}${portrait}${stickers}${caption}</svg>`;
}
