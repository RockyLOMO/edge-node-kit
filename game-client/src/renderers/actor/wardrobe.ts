/** P2 服饰的小画件。商品和穿戴共用同一轮廓，变换只负责适配原角色坐标。 */
import type { ItemDef } from '../../core/types';
import { garmentInk } from './clothingArt';

const star = (fill: string) => `<path d="M0 -11 L3 -3 L11 -3 L5 2 L7 10 L0 5 L-7 10 L-5 2 L-11 -3 L-3 -3Z" fill="${fill}" stroke="#fff" stroke-width="1"/>`;
const flower = (color: string, center = '#FDE047') => [0, 72, 144, 216, 288].map((a) =>
  `<ellipse cy="-6" rx="4" ry="6" transform="rotate(${a})" fill="${color}"/>`,
).join('') + `<circle r="4" fill="${center}"/>`;
const snow = (color: string) => [0, 60, 120].map((a) =>
  `<path d="M-11 0H11 M-8 0l-3 -3m3 3l-3 3 M8 0l3 -3m-3 3l3 3" transform="rotate(${a})" stroke="${color}" stroke-width="2" stroke-linecap="round"/>`,
).join('');
const moon = `<path d="M3 -11A12 12 0 1 0 9 8A10 10 0 0 1 3 -11Z" fill="#FDE047" stroke="#D97706" stroke-width="1"/>`;
const berry = `<path d="M-9 -4Q0 -10 9 -4Q10 4 0 11Q-10 4 -9 -4Z" fill="#FB7185" stroke="#BE123C"/><path d="M-7 -5L0 -10L7 -5L0 -2Z" fill="#34D399"/><path d="M-4 1v2m4 -1v2m4 -3v2" stroke="#FFF7ED" stroke-linecap="round"/>`;
const bow = (c: string) => `<path d="M0 0Q-16 -11 -15 0T0 0Q16 -11 15 0T0 0Z" fill="${c}" stroke="#fff" stroke-width="1.4"/><circle r="3.5" fill="#FDE047"/>`;
const rainbow = (radius: number) => ['#FB7185', '#FBBF24', '#34D399', '#60A5FA', '#A78BFA'].map((c,i) => {
  const r = radius - i * 2.6;
  return `<path d="M${-r} 0a${r} ${r} 0 0 1 ${2*r} 0" fill="none" stroke="${c}" stroke-width="2.8" stroke-linecap="round"/>`;
}).join('');

// ───────────────────── 衬衫（43 号 H12：蓝衬衫）─────────────────────
/** 衬衫类衣物（variant = shirt）是「短袖上衣 + 短裤」，不是裙子；短裤和男生身形的那条同色 */
export const SHIRT_SHORTS = '#3B82F6';
/** 哪些衣物按衬衫画：每件都要在这里登记，别的衣物不会借用衬衫的画法 */
const SHIRT_IDS: ReadonlySet<string> = new Set(['shirt_blue']);
/** 衬衫比裙子短：图标里放大一点，和别的衣物占同样大的位置（角色身上的摆放不变） */
export const SHIRT_ICON_FIT = 'translate(30 6) scale(1.3) translate(-30 -3.5)';
/** 领子和扣子（以领口中心为原点，约 15×24）：图标和角色各个朝向共用同一个 */
export const SHIRT_COLLAR =
  '<path d="M-7.5 0Q-4 6.5 0 5.2Q4 6.5 7.5 0Q4 -1.2 0 -0.2Q-4 -1.2 -7.5 0Z" fill="#FFFFFF"/>' +
  '<circle cy="10" r="1.1" fill="#FFFFFF"/><circle cy="14.5" r="1.1" fill="#FFFFFF"/><circle cy="19" r="1.1" fill="#FFFFFF"/>';

const DRESS_SHAPES: Record<string, string> = {
  pinafore: 'M21 18H39L49 48Q30 53 11 48Z',
  gown: 'M22 18H38Q42 29 53 49Q43 55 31 51Q17 55 7 49Q18 31 22 18Z',
  tiered: 'M22 18H38L44 29H41L49 39H45L54 48Q42 54 30 50Q18 54 6 48L15 39H11L19 29H16Z',
  petal: 'M22 18H38Q44 27 52 38Q55 47 43 46Q40 55 30 48Q20 55 17 46Q5 47 8 38Q16 27 22 18Z',
  cape: 'M23 18H37L47 48Q27 52 13 47Z',
  sport: 'M22 18H38L47 42L43 49H17L13 42Z',
};
const DRESS_BADGES: Record<string, string> = {
  dress_bear_pinafore: '<circle cx="-6" cy="-5" r="4" fill="#A65C38"/><circle cx="6" cy="-5" r="4" fill="#A65C38"/><ellipse rx="9" ry="7" fill="#D89258"/><ellipse cy="2" rx="4" ry="3" fill="#FFF1C6"/><path d="M-3 -1v1m6 -1v1" stroke="#4B2632" stroke-linecap="round"/>',
  dress_ice_princess: snow('#fff'),
  dress_candy_party: '<path d="M-5 -3L-11 -7V7L-5 3m10 -6l6 -4V7L5 3" fill="#A78BFA"/><ellipse rx="7" ry="5" fill="#FBBF24"/><path d="M-2 -3l4 6M2 -3l4 5" stroke="#fff"/>',
  dress_seashell: '<path d="M-3 8C-17 -4 -6 -12 0 -8C6 -12 17 -4 3 8Z" fill="#FCE7F3" stroke="#EC4899"/><path d="M0 -7V7M-6 -5L-2 7M6 -5L2 7" stroke="#F472B6"/>',
  dress_blueberry_apron: '<circle cx="-4" r="5" fill="#4F46E5"/><circle cx="4" cy="3" r="5" fill="#6366F1"/><path d="M-4 -4Q-1 -10 4 -8" fill="none" stroke="#10B981" stroke-width="3"/>',
  dress_berry_picnic: berry,
  dress_rain_cape: '<path d="M0 -10Q16 8 0 10Q-16 8 0 -10Z" fill="#38BDF8" stroke="#fff"/>',
  dress_moon_fairy: moon,
  dress_forest_butterfly: '<path d="M0 1C-20 -14 -14 6 -4 3C-15 9 -5 14 0 5C5 14 15 9 4 3C14 6 20 -14 0 1Z" fill="#FDE047" stroke="#fff"/><path d="M0 -2V7" stroke="#047857" stroke-width="2"/>',
  dress_pumpkin_carriage: '<ellipse rx="10" ry="7" fill="#FBBF24" stroke="#C2410C"/><ellipse rx="4" ry="7" fill="#FB923C"/><path d="M0 -6q0 -5 4 -4" fill="none" stroke="#16A34A" stroke-width="2"/>',
  dress_gift_wrap: bow('#FDBA74'),
  dress_spring_flower: flower('#FDE68A', '#FB7185'),
  dress_winter_bells: '<path d="M-7 4q3 -3 3 -7a4 4 0 0 1 8 0q0 4 3 7Z" fill="#FDE047" stroke="#D97706"/><circle cy="6" r="2" fill="#FBBF24"/>',
  dress_little_chef: '<path d="M-7 1Q-13 -6 -5 -7Q0 -14 5 -7Q13 -6 7 1L6 8H-6Z" fill="#FFF7ED" stroke="#FCA5A5"/>',
  dress_space_explorer: '<path d="M-7 7Q-4 -9 8 -10Q9 2 -5 9Z" fill="#E0E7FF" stroke="#4338CA"/><circle cx="2" cy="-3" r="3" fill="#38BDF8"/><path d="M-5 5l-5 7 7 -3" fill="#FB923C"/>',
  dress_rainbow_sport: rainbow(11),
  dress_starlight_lavender: star('#FDE047'),
  dress_mint_ribbon: bow('#34D399'),
  dress_cherry_blossom: flower('#F472B6', '#FEF08A'),
};

/** 衬衫的小画件（和裙子同一套 60 宽的坐标）：短袖上衣 + 短裤，上衣上别领子和扣子；上衣是平色，不用裙摆的渐变 */
function newShirtSVG(item: ItemDef): string {
  if (!SHIRT_IDS.has(item.id)) return '';
  return `<path d="M20 27H40L41.6 33L42.2 40.5H32.6L30 34.2L27.4 40.5H17.8L18.4 33Z" fill="${SHIRT_SHORTS}" stroke="${garmentInk({ shade: SHIRT_SHORTS })}" stroke-width=".68" stroke-linejoin="round"/>
    <path d="M17.9 38.6H27.3M32.7 38.6H42.1" stroke="#93C5FD" stroke-width="1.1"/>
    <path d="M22 3.5H38L40.5 6L45.5 14.5L40.5 18.5L40 16.5V27.5Q30 30.5 20 27.5V16.5L19.5 18.5L14.5 14.5L19.5 6Z" fill="${item.color ?? '#60A5FA'}" stroke="${garmentInk({ shade: item.shade ?? item.color ?? '#60A5FA' })}" stroke-width=".68" stroke-linejoin="round"/>
    <rect x="22.6" y="14.5" width="4.4" height="4.4" rx="1" fill="#fff" opacity=".55"/>
    <g transform="translate(30 3.8)">${SHIRT_COLLAR}</g>`;
}

export function newDressSVG(item: ItemDef, fill = item.color ?? '#F472B6'): string {
  // 衬衫（variant = shirt）没有裙摆和徽章，是另一套画法
  if (item.variant === 'shirt') return newShirtSVG(item);
  const shape = DRESS_SHAPES[item.variant ?? ''];
  const badge = DRESS_BADGES[item.id];
  if (!shape || !badge) return '';
  const c = item.color ?? '#F472B6';
  const a = item.accent ?? '#FDE68A';
  const style = item.variant;
  const ink = garmentInk({ shade: item.shade ?? c });
  return `<path d="${shape}" fill="${fill}" stroke="${ink}" stroke-width=".74" stroke-linejoin="round"/>
    <path d="M20 3Q30 8 40 3L42 19Q30 23 18 19Z" fill="${c}" stroke="${ink}" stroke-width=".65"/>
    ${style === 'cape' ? `<path d="M19 4Q30 -2 41 4L49 24Q38 27 30 19Q22 27 11 24Z" fill="${a}" stroke="${ink}" stroke-width=".65"/>` : ''}
    ${style === 'pinafore' ? `<path d="M22 4V17M38 4V17" stroke="${a}" stroke-width="4" stroke-linecap="round"/><path d="M22 19H38L43 40Q30 47 17 40Z" fill="${a}" stroke="${ink}" stroke-width=".65"/><path d="M25 37Q30 42 35 37" fill="none" stroke="${c}" stroke-width="1.4"/>` : ''}
    ${style === 'tiered' ? `<path d="M18 28Q30 33 42 28M14 38Q30 44 46 38" fill="none" stroke="${a}" stroke-width="2"/>` : ''}
    ${style === 'petal' ? `<path d="M27 21Q20 31 17 45M33 21Q40 31 43 45" fill="none" stroke="${a}" stroke-width="1.8"/>` : ''}
    ${style === 'gown' ? `<path d="M23 21Q17 36 11 48M37 21Q43 36 49 48M30 23V50" fill="none" stroke="${a}" stroke-width="2"/>` : ''}
    ${style === 'sport' ? `<path d="M19 34L15 44M41 34L45 44M20 46H40" fill="none" stroke="${a}" stroke-width="2"/>` : ''}
    <path d="M20 20 Q30 22 40 20 L41 22 Q30 24 19 22 Z" fill="${ink}" opacity=".17"/>
    <path d="M20 19H40" stroke="${a}" stroke-width="2.2" stroke-linecap="round"/>
    <g transform="translate(30 32) scale(.8)">${badge}</g>`;
}

export function newHairBack(style: string, c: string, s: string): string {
  const outline = `fill="${c}" stroke="${s}" stroke-width="2.5"`;
  const cap = `<ellipse cx="160" cy="132" rx="64" ry="60" ${outline}/>`;
  switch (style) {
    case 'side_pony':
      return `<path d="M212 145Q271 135 268 196Q265 229 229 245Q246 202 218 174Z" ${outline}/><path d="M244 167Q262 193 246 215" fill="none" stroke="${s}" stroke-width="3"/><circle cx="222" cy="151" r="8" fill="#F472B6"/>${cap}`;
    case 'braids':
      return [103,217].map(x => `<g transform="translate(${x} 153)">${[0,1,2,3,4].map(i => `<ellipse cx="${i%2 ? 5 : -5}" cy="${i*18}" rx="13" ry="17" ${outline}/>`).join('')}<rect x="-9" y="75" width="18" height="6" rx="3" fill="#F472B6"/><path d="M-6 81H6L9 99Q0 105 -9 99Z" ${outline}/></g>`).join('') + cap;
    case 'half_up':
      return `<path d="M98 120Q76 183 99 260Q112 285 146 267Q160 283 175 267Q211 285 223 260Q242 181 222 120Z" ${outline}/><path d="M145 79Q160 42 176 79" ${outline}/><circle cx="160" cy="71" r="7" fill="#F9A8D4"/>${cap}`;
    case 'short_curls':
      return [[103,116],[98,146],[99,177],[111,199],[209,199],[221,177],[222,146],[217,116]].map(([x,y]) => `<circle cx="${x}" cy="${y}" r="17" ${outline}/>`).join('') + cap;
    case 'princess_waves':
      return `<path d="M96 122 Q72 178 88 242 Q76 286 106 300 Q124 274 134 294 Q160 310 186 294 Q196 274 214 300 Q244 286 232 242 Q248 178 224 122 Z" ${outline}/>` + cap;
    case 'cat_ears':
      return `<path d="M96 96 L84 52 L126 76 Z" ${outline}/><path d="M224 96 L236 52 L194 76 Z" ${outline}/><path d="M99 88 L93 64 L118 78 Z" fill="#F9A8D4"/><path d="M221 88 L227 64 L202 78 Z" fill="#F9A8D4"/>` + cap;
    case 'boy_short':
      return `<ellipse cx="160" cy="126" rx="58" ry="54" ${outline}/>`;
    case 'boy_curly':
      return [[106,112],[102,134],[214,112],[218,134],[126,84],[160,76],[194,84]].map(([x,y]) => `<circle cx="${x}" cy="${y}" r="18" ${outline}/>`).join('') + `<ellipse cx="160" cy="126" rx="58" ry="52" ${outline}/>`;
    case 'boy_cap':
      return `<ellipse cx="160" cy="126" rx="58" ry="52" ${outline}/><path d="M104 114 C106 66, 214 66, 216 114 Z" fill="#38BDF8" stroke="#0369A1" stroke-width="2.6"/><path d="M100 112 Q160 98 228 112 Q220 124 160 118 Q106 120 100 112 Z" fill="#0EA5E9" stroke="#0369A1" stroke-width="2.2"/>`;
    default:
      return '';
  }
}

export const NEW_BANGS: Record<string, string> = {
  side_pony: 'M100 140Q96 75 158 70Q220 65 220 135Q184 129 152 106Q130 132 100 140Z',
  braids: 'M100 138Q96 72 158 70Q224 71 220 138Q195 129 184 103Q174 123 160 129Q145 121 136 104Q122 131 100 138Z',
  half_up: 'M100 139Q99 73 157 70Q223 65 220 140Q190 117 171 104Q153 125 141 112Q124 134 100 139Z',
  short_curls: 'M100 136Q93 114 105 106Q98 89 122 85Q123 66 146 74Q160 58 177 73Q198 67 202 86Q224 90 215 107Q229 118 220 136Q204 141 193 124Q178 139 164 123Q150 141 135 124Q118 143 100 136Z',
  princess_waves: 'M98 140Q96 72 160 68Q224 72 222 140Q196 118 176 104Q160 122 144 104Q124 118 98 140Z',
  cat_ears: 'M100 138Q98 74 160 70Q222 74 220 138Q192 124 176 108Q160 126 144 108Q128 124 100 138Z',
  boy_short: 'M104 134 Q102 74 160 70 Q218 74 216 134 Q206 112 192 118 Q182 98 164 118 Q150 100 134 120 Q118 106 104 134 Z',
  boy_curly: 'M104 134 Q96 104 114 92 Q116 68 144 74 Q160 60 180 74 Q206 68 208 92 Q224 104 216 134 Q202 116 186 122 Q172 108 158 122 Q142 108 128 122 Q114 116 104 134 Z',
  boy_cap: 'M108 132 Q118 112 138 118 Q152 108 170 118 Q192 112 212 130 Q200 112 160 110 Q120 112 108 132 Z',
};

/** 沿 320×400 发顶弧度落座。实穿传角色渐变，衣柜通过 viewBox 直接取景。 */
export function goldCrownArt(fill: string): string {
  const finials = [[133, 52, 3.4], [160, 41, 3.9], [187, 52, 3.4]].map(([x, y, r]) =>
    `<circle cx="${x}" cy="${y}" r="${r}" fill="${fill}" stroke="#784127" stroke-width="1.65"/>
      <circle cx="${x - 1}" cy="${y - 1}" r="1.25" fill="#FFFFDF"/>`,
  ).join('');
  return `<g stroke-linejoin="round">
    <path d="M130 81 Q135 75 133 52 Q141 59 148 60 Q155 54 160 41 Q165 54 172 60 Q179 59 187 52 Q185 75 190 81 Q160 66 130 81Z" fill="${fill}" stroke="#784127" stroke-width="1.85"/>
    <path d="M134 55 Q136 69 133 78 L143 74Z M186 55 Q184 69 187 78 L179 74Z" fill="#B55B2D" opacity=".45"/>
    <path d="M136 57 Q141 61 148 62 Q154 58 159 47 L152 67 L151 64 L148 72Z M173 63 Q178 62 183 58 L176 68Z" fill="#FFF9CA" opacity=".76"/>
    <path d="M139 75 Q160 67 181 75" fill="none" stroke="#FFF5AF" stroke-width="1.4"/>
    <path d="M160 55 Q169 60 160 68 Q151 60 160 55Z" fill="#E16A89" stroke="#8F432F" stroke-width="1.3"/>
    <path d="M160 66 L160 61 L164 60 Q164 63 160 66Z" fill="#BF4664"/>
    <ellipse cx="159" cy="59" rx="1.4" ry="1.8" fill="#FFE5CF"/>
    ${finials}
  </g>`;
}

export function newCrownSVG(item: ItemDef): string {
  switch (item.id) {
    case 'crown_strawberry_clip':
      return `<g transform="translate(32 26) rotate(18) scale(1.14)" stroke-linejoin="round">
        <path d="M-10 7 L9 -6" stroke="#844027" stroke-width="4" stroke-linecap="round"/>
        <path d="M-10 7 L9 -6" stroke="#FFD597" stroke-width="2" stroke-linecap="round"/>
        <path d="M0 -5 C-7 -9 -12 -2 -7 5 C-4 10 0 13 4 9 C12 3 11 -8 0 -5Z" fill="#F17977" stroke="#793635" stroke-width="1.35"/>
        <path d="M-7 3 Q2 10 8 -2 Q8 5 1 10 Q-3 10 -7 3Z" fill="#CE4E61" opacity=".76"/>
        <path d="M-7 -6 Q-5 -9 -2 -8 Q-3 -12 0 -11 Q3 -11 2 -8 Q6 -10 7 -6 Q5 -4 2 -5 Q1 -1 -1 -3 L-3 -5 Q-5 -4 -7 -6Z" fill="#A5B45D" stroke="#654627" stroke-width="1.1"/>
        <path d="M-5 -6 L-3 -7 M0 -9 L0 -7 M-5 -1 L-5 1 M0 0 L0 1 M5 -1 L5 0 M-2 4 L-2 5 M3 4 L3 5" fill="none" stroke="#FFF1B3" stroke-width="1.35" stroke-linecap="round"/>
      </g>`;
    case 'crown_rainbow_band':
      return `<path d="M9 41Q30 4 51 41" fill="none" stroke="#A78BFA" stroke-width="4" stroke-linecap="round"/><g transform="translate(30 34)">${rainbow(18)}</g><path d="M9 37Q8 29 14 30Q15 25 19 31Q25 31 23 37Z M37 37Q35 30 41 31Q45 24 48 30Q54 31 51 37Z" fill="#fff" stroke="#93C5FD"/>`;
    case 'crown_moon_clip':
      return `<path d="M14 38L48 25" stroke="#C084FC" stroke-width="6" stroke-linecap="round"/><g transform="translate(28 25) scale(1.5)">${moon}</g><g transform="translate(46 21) scale(.45)">${star('#FBBF24')}</g>`;
    case 'crown_bunny_band':
      return '<path d="M10 44Q30 17 50 44" fill="none" stroke="#F472B6" stroke-width="4"/><ellipse cx="22" cy="21" rx="6" ry="16" transform="rotate(-15 22 21)" fill="#fff" stroke="#F472B6"/><ellipse cx="38" cy="21" rx="6" ry="16" transform="rotate(15 38 21)" fill="#fff" stroke="#F472B6"/><path d="M19 11l4 15m17 -15l-4 15" stroke="#F9A8D4" stroke-width="3" stroke-linecap="round"/>';
    case 'crown_starfish':
      return `<path d="M8 43Q30 23 52 43" fill="none" stroke="#FB923C" stroke-width="3"/><g transform="translate(30 28) scale(1.45)">${star('#FB923C')}</g><circle cx="14" cy="39" r="4" fill="#FDE68A"/><circle cx="46" cy="39" r="4" fill="#FDE68A"/>`;
    case 'crown_snowflake':
      return `<path d="M8 45Q30 31 52 45" fill="none" stroke="#38BDF8" stroke-width="3"/><g transform="translate(30 27) scale(1.6)">${snow('#38BDF8')}</g><circle cx="15" cy="42" r="3" fill="#BAE6FD"/><circle cx="45" cy="42" r="3" fill="#BAE6FD"/>`;
    case 'crown_crystal_tiara':
      return `<path d="M10 43 L16 24 L23 33 L30 13 L37 33 L44 24 L50 43 Z" fill="#E0F2FE" stroke="#38BDF8" stroke-width="2" stroke-linejoin="round"/><circle cx="30" cy="31" r="4" fill="#38BDF8" stroke="#fff" stroke-width="1.2"/><circle cx="16" cy="24" r="2.4" fill="#fff"/><circle cx="44" cy="24" r="2.4" fill="#fff"/>`;
    case 'crown_bunny_ears':
      return `<path d="M12 45 Q30 20 48 45" fill="none" stroke="#F472B6" stroke-width="3.5"/><ellipse cx="21" cy="21" rx="6" ry="15" transform="rotate(-12 21 21)" fill="#FFF1F2" stroke="#EC4899" stroke-width="1.8"/><ellipse cx="39" cy="21" rx="6" ry="15" transform="rotate(12 39 21)" fill="#FFF1F2" stroke="#EC4899" stroke-width="1.8"/><ellipse cx="21" cy="22" rx="2.6" ry="9" transform="rotate(-12 21 22)" fill="#F9A8D4"/><ellipse cx="39" cy="22" rx="2.6" ry="9" transform="rotate(12 39 22)" fill="#F9A8D4"/>`;
    case 'hat_green':
      // 绿色帽子（43 号 H12 的 green hat）：圆圆的帽顶、一圈深绿帽带（别一朵小雏菊）和帽檐；戴在头顶上，比发箍高
      return `<path d="M12 37.5C12 3 48 3 48 37.5Z" fill="#4ADE80" stroke="#15803D" stroke-width="2" stroke-linejoin="round"/><path d="M13.6 27.4Q30 33 46.4 27.4" fill="none" stroke="#16A34A" stroke-width="4"/><ellipse cx="30" cy="38" rx="25" ry="6.2" fill="#34D399" stroke="#15803D" stroke-width="2"/><g transform="translate(21.5 29.3) scale(.42)">${flower('#fff', '#FDE047')}</g>`;
    default: return '';
  }
}

export function newWingsSVG(item: ItemDef): string {
  let wing: string;
  switch (item.id) {
    case 'wings_leaf':
      wing = '<path d="M30 36Q6 37 5 10Q30 13 30 36Z" fill="#34D399" stroke="#fff" stroke-width="1.5"/><path d="M10 16L28 33M15 23V17M20 28L13 28" stroke="#D1FAE5" fill="none" stroke-width="1.4"/>'; break;
    case 'wings_galaxy':
      wing = `<path d="M30 35Q3 35 5 19Q6 7 18 13Q32 17 30 35Q18 51 11 44Q8 38 30 35Z" fill="#A78BFA" stroke="#fff" stroke-width="1.5"/><g transform="translate(16 22) scale(.52)">${star('#FDE047')}</g><circle cx="22" cy="29" r="2" fill="#fff"/>`; break;
    case 'wings_crystal':
      wing = '<path d="M30 35L9 31L4 9L17 14L29 5L30 35L24 47L13 39Z" fill="#7DD3FC" stroke="#fff" stroke-width="1.5"/><path d="M4 9L30 35L17 14L24 47" fill="#E0F2FE" stroke="#38BDF8" stroke-width="1"/>'; break;
    default: return '';
  }
  return wing + `<g transform="translate(60 0) scale(-1 1)">${wing}</g>`;
}

export function newWandHead(id: string): string {
  if (id === 'wand_moon') return moon;
  if (id === 'wand_flower') return flower('#F472B6');
  if (id === 'wand_snow') return snow('#38BDF8');
  return '';
}

export function newPetAccessory(id: string): string {
  if (id === 'petacc_star') return bow('#FBBF24') + `<g transform="scale(.55)">${star('#FEF08A')}</g>`;
  if (id === 'petacc_scarf') return '<path d="M-15 -5Q0 2 15 -5L14 3L6 6L9 15L1 13L-3 6L-14 3Z" fill="#FB7185" stroke="#BE185D"/><path d="M-12 0Q0 6 12 0" fill="none" stroke="#FDE047" stroke-width="2"/><path d="M-9 3Q0 8 9 3" fill="none" stroke="#7DD3FC" stroke-width="2"/>';
  if (id === 'petacc_bell') return '<path d="M-14 -6Q0 3 14 -6" fill="none" stroke="#FB7185" stroke-width="4"/><circle cy="4" r="6" fill="#FDE047" stroke="#D97706"/><path d="M-4 5H4" stroke="#B45309"/><circle cy="5" r="1.5" fill="#B45309"/>';
  return '';
}
