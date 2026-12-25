/**
 * 甜品与配料图标。甜品造型沿用原型（64×64），外面加一层盘子 / 杯子和顶料装饰。
 */
import type { Content } from '../../core/content';
import type { RecipeDef } from '../../core/types';
import type { BakeryMenuDef } from '../../core/inventory/shopCatalog';
import { P2_DESSERTS, P2_INGREDIENTS } from './foodExpansion';

type ServingArt = NonNullable<BakeryMenuDef['serving']>;
const DESSERTS: Record<string, string | ((style: ServingArt) => string)> = {
  cake: `<ellipse cx="32" cy="54" rx="24" ry="6" fill="#FDE68A" stroke="#D97706" stroke-width="1.6"/>
    <path d="M14 34 L50 34 L48 51 L16 51 Z" fill="#FFFBEB" stroke="#F59E0B" stroke-width="1.8"/>
    <rect x="15" y="40" width="34" height="5" fill="#FDA4AF"/>
    <path d="M12 34 Q18 27 24 34 Q32 27 40 34 Q46 27 52 34 L50 38 L14 38 Z" fill="#FFFFFF" stroke="#F9A8D4" stroke-width="1.6"/>
    <path d="M32 14 C25 14, 23 26, 32 30 C41 26, 39 14, 32 14 Z" fill="#F43F5E" stroke="#BE123C" stroke-width="1.6"/>
    <path d="M28 14 L32 11 L36 14" fill="none" stroke="#10B981" stroke-width="2.4" stroke-linecap="round"/>`,
  macaron: `<ellipse cx="26" cy="40" rx="16" ry="7" fill="#F9A8D4" stroke="#DB2777" stroke-width="1.6"/>
    <rect x="11" y="34" width="30" height="5" rx="2.5" fill="#FEF08A"/>
    <ellipse cx="26" cy="32" rx="16" ry="8" fill="#FFC2DF" stroke="#DB2777" stroke-width="1.6"/>
    <ellipse cx="42" cy="28" rx="14" ry="6.5" fill="#C4B5FD" stroke="#7C3AED" stroke-width="1.6"/>
    <rect x="29" y="23" width="26" height="4" rx="2" fill="#FFF"/>
    <ellipse cx="42" cy="21" rx="14" ry="7" fill="#DDD6FE" stroke="#7C3AED" stroke-width="1.6"/>`,
  cupcake: `<path d="M18 35 L46 35 L42 54 L22 54 Z" fill="#FBCFE8" stroke="#DB2777" stroke-width="1.8"/>
    <line x1="25" y1="36" x2="27" y2="53" stroke="#F472B6" stroke-width="1.5"/>
    <line x1="39" y1="36" x2="37" y2="53" stroke="#F472B6" stroke-width="1.5"/>
    <path d="M14 35 C12 24, 24 20, 32 14 C40 20, 52 24, 50 35 Z" fill="#E9D5FF" stroke="#9333EA" stroke-width="1.8"/>
    <circle cx="32" cy="14" r="4.5" fill="#FB7185"/>
    <circle cx="24" cy="28" r="2" fill="#FBBF24"/><circle cx="38" cy="26" r="2" fill="#38BDF8"/><circle cx="31" cy="31" r="2" fill="#34D399"/>`,
  pudding: `<ellipse cx="32" cy="53" rx="24" ry="6" fill="#FFF" stroke="#F9A8D4" stroke-width="1.8"/>
    <path d="M16 50 L21 24 C23 19, 41 19, 43 24 L48 50 Z" fill="#FDE68A" stroke="#D97706" stroke-width="1.8"/>
    <path d="M21 25 C22 19, 42 19, 43 25 C43 30, 38 28, 36 32 C34 35, 30 28, 27 32 C24 34, 20 29, 21 25 Z" fill="#B45309"/>
    <circle cx="32" cy="18" r="4.5" fill="#F43F5E"/>`,
  sundae: `<path d="M20 30 L44 30 L38 50 L26 50 Z" fill="#E0F2FE" stroke="#38BDF8" stroke-width="1.8"/>
    <ellipse cx="32" cy="54" rx="11" ry="3.5" fill="#BAE6FD" stroke="#38BDF8" stroke-width="1.6"/>
    <circle cx="25" cy="25" r="9.5" fill="#F9A8D4" stroke="#DB2777" stroke-width="1.6"/>
    <circle cx="39" cy="25" r="9.5" fill="#FDE68A" stroke="#D97706" stroke-width="1.6"/>
    <circle cx="32" cy="17" r="9" fill="#DDD6FE" stroke="#7C3AED" stroke-width="1.6"/>
    <line x1="42" y1="20" x2="52" y2="9" stroke="#F59E0B" stroke-width="3.5" stroke-linecap="round"/>`,
  milktea: `<line x1="36" y1="8" x2="32" y2="28" stroke="#EC4899" stroke-width="4.5" stroke-linecap="round"/>
    <path d="M19 22 L45 22 L41 54 L23 54 Z" fill="#FDE2C8" stroke="#B45309" stroke-width="1.8"/>
    <path d="M17 22 C17 15, 47 15, 47 22 Z" fill="#FFFFFF" stroke="#F9A8D4" stroke-width="1.8"/>
    <circle cx="26" cy="48" r="3" fill="#4A2511"/><circle cx="33" cy="49" r="3" fill="#4A2511"/><circle cx="38" cy="46" r="3" fill="#4A2511"/><circle cx="29" cy="43" r="2.6" fill="#4A2511"/>`,
  juice: `<path d="M20 16 L44 16 L40 54 L24 54 Z" fill="#FED7AA" stroke="#EA580C" stroke-width="1.8"/>
    <path d="M22 26 L42 26 L39 52 L25 52 Z" fill="#FDBA74"/>
    <path d="M25 32 Q32 29 39 33" fill="none" stroke="#FFFFFF" stroke-width="2" stroke-linecap="round" opacity="0.7"/>
    <line x1="38" y1="8" x2="33" y2="26" stroke="#34D399" stroke-width="3.2" stroke-linecap="round"/>
    <path d="M31 32 C24 26, 22 34, 30 34 Z" fill="#6EE7B7"/>`,
  cookie: `<circle cx="32" cy="34" r="20" fill="#FDE68A" stroke="#D97706" stroke-width="1.8"/>
    <path d="M32 18 L36.4 27.4 L46.6 28.4 L39 35 L41.2 45 L32 40 L22.8 45 L25 35 L17.4 28.4 L27.6 27.4 Z" fill="#FFF7D6" stroke="#F59E0B" stroke-width="1.4" stroke-linejoin="round"/>
    <circle cx="20" cy="40" r="1.8" fill="#B45309"/><circle cx="44" cy="40" r="1.8" fill="#B45309"/><circle cx="24" cy="22" r="1.6" fill="#B45309"/>`,
  // ───────── P1 新甜品 ─────────
  // 草莓甜甜圈：金黄的圈，上面淋着草莓糖霜和彩针
  donut: ({ icing = '#FB7185' }) => `<ellipse cx="32" cy="39" rx="22" ry="16" fill="#FDE68A" stroke="#D97706" stroke-width="1.8"/>
    <path d="M11 35 C11 21, 53 21, 53 35 C50 30, 42 27, 32 27 C22 27, 14 30, 11 35 Z" fill="${icing}" stroke="#BE123C" stroke-width="1.6"/>
    <path d="M16 31 Q19 35 22 30 M29 29 Q32 33 35 29 M43 30 Q46 34 49 31" fill="${icing}"/>
    <path d="M20 28 L23 30 M28 25 L31 27 M37 25 L40 27 M45 29 L48 31 M25 32 L27 34 M40 32 L42 34" stroke="#A855F7" stroke-width="1.6" stroke-linecap="round"/>
    <path d="M24 27 L26 29 M34 29 L36 31 M43 26 L45 28" stroke="#34D399" stroke-width="1.6" stroke-linecap="round"/>
    <ellipse cx="32" cy="38" rx="7.5" ry="5" fill="#FFF7ED" stroke="#D97706" stroke-width="1.4"/>`,
  // 蜂蜜华夫饼：金黄的格子饼，淋着蜂蜜，摆一颗草莓
  waffle: `<path d="M12 26 L52 26 L48 52 L16 52 Z" fill="#FCD34D" stroke="#D97706" stroke-width="1.8" stroke-linejoin="round"/>
    <path d="M19 26 L21.5 52 M26 26 L27.5 52 M32.5 26 L32.5 52 M39 26 L37.5 52 M46 26 L42.5 52 M14 33 L50 33 M15 40 L49 40 M16 46.5 L48 46.5" stroke="#D97706" stroke-width="1.5" stroke-linecap="round"/>
    <path d="M14 26 Q22 20 32 24 Q42 20 50 26 Z" fill="#FFFFFF" opacity="0.92"/>
    <path d="M16 27 Q24 32 32 27 Q40 32 48 27" fill="none" stroke="#FBBF24" stroke-width="2.6" stroke-linecap="round"/>
    <circle cx="24" cy="20" r="4.4" fill="#F43F5E" stroke="#BE123C" stroke-width="1.3"/>
    <path d="M21.5 17 L24 14.5 L26.5 17 Z" fill="#10B981"/>`,
  // 蓝莓泡泡奶昔：一杯蓝色的奶昔，插着吸管，冒着小泡泡
  smoothie: `<path d="M20 12 L44 12 L40 54 L24 54 Z" fill="rgba(191,219,254,0.92)" stroke="#60A5FA" stroke-width="1.8" stroke-linejoin="round"/>
    <path d="M22 26 L42 26 L40.5 40 L23.5 40 Z" fill="#3B82F6" opacity="0.7"/>
    <circle cx="28" cy="48" r="2" fill="#BFDBFE"/><circle cx="34" cy="50" r="1.6" fill="#BFDBFE"/><circle cx="36" cy="45" r="1.4" fill="#BFDBFE"/>
    <path d="M23 17 Q25 15 27 17" stroke="#FFFFFF" stroke-width="2" fill="none" stroke-linecap="round" opacity="0.85"/>
    <line x1="41" y1="8" x2="36" y2="28" stroke="#EC4899" stroke-width="4.2" stroke-linecap="round"/>
    <circle cx="27" cy="9" r="2.4" fill="rgba(255,255,255,0.9)" stroke="#93C5FD" stroke-width="1"/><circle cx="32" cy="5.5" r="3" fill="rgba(255,255,255,0.9)" stroke="#93C5FD" stroke-width="1"/>`,
  // 玫瑰鲜花果冻：粉红色的果冻，上面一层奶油、一瓣玫瑰和一片薄荷叶
  jelly: `<path d="M17 22 L47 22 L43 54 L21 54 Z" fill="rgba(251,113,133,0.84)" stroke="#BE123C" stroke-width="1.8" stroke-linejoin="round"/>
    <path d="M19 29 Q26 34 32 29 Q38 34 45 29" fill="none" stroke="#FDA4AF" stroke-width="2" stroke-linecap="round" opacity="0.9"/>
    <path d="M24 37 Q27 35 30 37" stroke="#FFFFFF" stroke-width="1.6" fill="none" stroke-linecap="round" opacity="0.75"/>
    <path d="M22 16 L42 16 Q45.5 16 44 20.5 L20 20.5 Q18.5 16 22 16 Z" fill="#FFF1F2" stroke="#F9A8D4" stroke-width="1.4"/>
    <path d="M28.5 12 C24 12, 23 17.5, 32 19.5 C41 17.5, 40 12, 35.5 12 C33 12, 32 14.2, 32 14.2 C32 14.2, 31 12, 28.5 12 Z" fill="#FB7185" stroke="#BE123C" stroke-width="1.2"/>
    <path d="M36 9.5 C40 5, 45.5 7, 43.5 11.5 C40.5 13.5, 37 12.5, 36 9.5 Z" fill="#34D399" stroke="#059669" stroke-width="1"/>`,
};

/** 顶料小图标（20×20 视区里的内容） */
function toppingGlyph(id: string): string {
  if (P2_INGREDIENTS[id]) return P2_INGREDIENTS[id];
  switch (id) {
    case 'strawberry':
      return `<path d="M0 -7 C-5 -7, -6 0, 0 6 C6 0, 5 -7, 0 -7 Z" fill="#F43F5E" stroke="#BE123C" stroke-width="1.2"/><path d="M-3 -7 L0 -9.5 L3 -7" fill="none" stroke="#10B981" stroke-width="1.6"/>`;
    case 'blueberry':
      return `<circle r="6" fill="#3B82F6" stroke="#1D4ED8" stroke-width="1.2"/><path d="M-2 -3 L0 -1 L2 -3" fill="none" stroke="#BFDBFE" stroke-width="1.2"/>`;
    case 'peach':
      return `<circle r="6.5" fill="#FDBA74" stroke="#EA580C" stroke-width="1.2"/><path d="M0 -6 Q1 0 0 6" fill="none" stroke="#FB7185" stroke-width="1"/><path d="M0 -6 C3 -9, 6 -7, 5 -5 C3 -5, 1 -5, 0 -6 Z" fill="#34D399"/>`;
    case 'cherry':
      return `<circle cx="-3" cy="3" r="4" fill="#E11D48"/><circle cx="4" cy="4" r="4" fill="#BE123C"/><path d="M-3 -1 Q0 -8 4 -8 M4 0 Q4 -6 4 -8" fill="none" stroke="#65A30D" stroke-width="1.3"/>`;
    case 'cream':
      return `<path d="M-7 3 C-7 -3, -3 -4, -2 -1 C-1 -6, 3 -6, 3 -2 C6 -3, 7 1, 5 3 Z" fill="#FFF1F2" stroke="#F9A8D4" stroke-width="1.2"/>`;
    case 'choco':
      return `<path d="M-6 -3 L6 -3 L4 5 L-4 5 Z" fill="#92400E"/><path d="M-3 -3 L-3 -7 L3 -7 L3 -3" fill="#78350F"/>`;
    case 'sprinkle':
      return `<rect x="-5" y="-6" width="10" height="13" rx="2.5" fill="#FFF7FA" stroke="#F9A8D4" stroke-width="1.2"/><path d="M-3 -1 L-1 1 M1 -2 L3 0 M-2 3 L0 5" stroke="#A855F7" stroke-width="1.3" stroke-linecap="round"/><path d="M1 2 L3 4" stroke="#34D399" stroke-width="1.3" stroke-linecap="round"/>`;
    case 'pearl':
      return `<rect x="-5" y="-6" width="10" height="13" rx="2.5" fill="#FFF7ED" stroke="#D97706" stroke-width="1.2"/><circle cx="-2" cy="0" r="1.6" fill="#78350F"/><circle cx="2" cy="1" r="1.6" fill="#78350F"/><circle cx="0" cy="4" r="1.6" fill="#78350F"/>`;
    case 'mint':
      return `<path d="M-6 2 C-6 -5, 4 -7, 6 -1 C4 5, -3 6, -6 2 Z" fill="#34D399" stroke="#059669" stroke-width="1.1"/><path d="M-4 1 L4 -1" stroke="#A7F3D0" stroke-width="1"/>`;
    case 'rose_petal':
      return `<path d="M-1 -7 C-6 -7, -7 -1, 0 5 C7 -1, 6 -7, 1 -7 C0 -7, 0 -5, 0 -5 C0 -5, 0 -7, -1 -7 Z" fill="#FB7185" stroke="#BE123C" stroke-width="1.1"/><path d="M-2.5 -3 Q0 -0.5 2.5 -3" fill="none" stroke="#FDA4AF" stroke-width="1"/>`;
    case 'honey':
      return `<path d="M-3 -7 L3 -7 L3 -2.5 C6.5 -0.5, 5.5 6, 0 6 C-5.5 6, -6.5 -0.5, -3 -2.5 Z" fill="#FBBF24" stroke="#D97706" stroke-width="1.1"/><circle cx="-1" cy="2" r="1.5" fill="#FDE68A"/>`;
    default:
      return `<rect x="-2.5" y="-6" width="5" height="10" rx="1" fill="#FEF08A" stroke="#F59E0B" stroke-width="1"/><path d="M0 -6 C-2 -9, 2 -11, 0 -13 C3 -11, 2 -8, 0 -6 Z" fill="#FB7185"/>`;
  }
}

const TOPPING_SPOTS: Array<[number, number]> = [
  [10, 34],
  [54, 34],
  [14, 52],
  [50, 52],
  [32, 7],
  [6, 20],
  [58, 20],
  [20, 9],
];

/** 只有甜品本体（64×64 视区） */
export function dessertBodySVG(id: string, style: ServingArt = {}): string {
  const art = DESSERTS[id] ?? P2_DESSERTS[id] ?? DESSERTS.cookie;
  const body = typeof art === 'function' ? art(style) : art;
  if (style.boxed) return `<rect x="5" y="11" width="54" height="44" rx="7" fill="#FFFBEB" stroke="#DC669B" stroke-width="2"/>
    ${[[6, 4], [31, 4], [6, 24], [31, 24]].map(([x, y]) => `<g transform="translate(${x} ${y}) scale(.42)">${body}</g>`).join('')}
    <path d="M6 33H58M32 11V55" stroke="#F9A8D4" stroke-width="4"/>
    <path d="M32 33Q18 21 20 33Q22 39 32 33Q42 39 44 33Q46 21 32 33Z" fill="#F472B6" stroke="#BE185D" stroke-width="1.5"/>`;
  return body + (style.layers?.map((fill, i, layers) =>
    `<rect x="17" y="${39 + i * 11 / layers.length}" width="30" height="${11 / layers.length}" fill="${fill}"/>`
  ).join('') ?? '');
}

/** 做好的甜品：盘子 / 杯垫 + 甜品 + 顶料小徽章 */
export function renderFoodSVG(def: RecipeDef, toppings: string[] = [], size = 64, style?: ServingArt): string {
  const plate =
    def.vessel === 'plate'
      ? `<ellipse cx="32" cy="57" rx="30" ry="6.5" fill="#FFFFFF" stroke="#F9A8D4" stroke-width="1.6"/><ellipse cx="32" cy="57" rx="21" ry="3.8" fill="none" stroke="#FBCFE8" stroke-width="1" stroke-dasharray="3 2"/>`
      : '';
  const badges = toppings
    .slice(0, TOPPING_SPOTS.length)
    .map((t, i) => {
      const [x, y] = TOPPING_SPOTS[i];
      return `<g transform="translate(${x} ${y})"><circle r="9" fill="#FFFFFF" stroke="#FDE68A" stroke-width="1.6"/>${toppingGlyph(t)}</g>`;
    })
    .join('');
  return `<svg width="${size}" height="${size}" viewBox="0 0 64 64" role="img" aria-label="${def.name}">${plate}${dessertBodySVG(def.id, style)}${badges}</svg>`;
}

const INGREDIENT_COLORS: Record<string, [string, string]> = {
  flour: ['#FFF7ED', '#D97706'],
  egg: ['#FEF3C7', '#D97706'],
  milk: ['#F8FAFC', '#38BDF8'],
  sugar: ['#FFFFFF', '#F472B6'],
  strawberry: ['#F43F5E', '#BE123C'],
  blueberry: ['#3B82F6', '#1D4ED8'],
  peach: ['#FDBA74', '#EA580C'],
  cherry: ['#E11D48', '#BE123C'],
  cream: ['#FFF1F2', '#F9A8D4'],
  choco: ['#92400E', '#78350F'],
  sprinkle: ['#F9A8D4', '#C084FC'],
  pearl: ['#78350F', '#78350F'],
  mint: ['#34D399', '#059669'],
  candle: ['#FDE047', '#F59E0B'],
  rose_petal: ['#FB7185', '#BE123C'],
  honey: ['#FBBF24', '#D97706'],
};

/** 配料图标（48×48） */
export function renderIngredientSVG(id: string, en: string, zh: string, size = 40): string {
  const extra = P2_INGREDIENTS[id];
  if (extra) return `<svg width="${size}" height="${size}" viewBox="0 0 48 48" role="img" aria-label="${zh}（${en}）"><g transform="translate(24 24) scale(1.9)">${extra}</g></svg>`;
  const [c, s] = INGREDIENT_COLORS[id] ?? ['#FFF7ED', '#D97706'];
  let body: string;
  switch (id) {
    // 玫瑰花瓣：两片粉红色的花瓣
    case 'rose_petal':
      body = `<path d="M20 8 C10 8, 7 20, 14 28 C17 32, 20 37, 20 37 C20 37, 23 32, 26 28 C33 20, 30 8, 20 8 Z" fill="${c}" stroke="${s}" stroke-width="1.8" stroke-linejoin="round"/><path d="M20 12 L20 33" stroke="#FDA4AF" stroke-width="1.3"/><path d="M32 20 C38 20, 40 27, 36 33 C34 36, 32 40, 32 40 C32 40, 30 36, 28 33 C25 27, 27 20, 32 20 Z" fill="#FDA4AF" stroke="${s}" stroke-width="1.5" stroke-linejoin="round"/>`;
      break;
    // 蜂蜜：一罐金黄色的蜂蜜
    case 'honey':
      body = `<rect x="11" y="16" width="26" height="27" rx="5" fill="${c}" stroke="${s}" stroke-width="2"/><rect x="15" y="9" width="18" height="8" rx="2.5" fill="#B45309"/><path d="M15 23 Q24 19 33 23" stroke="#FDE68A" stroke-width="2.4" fill="none" stroke-linecap="round"/><circle cx="24" cy="32" r="5" fill="#FFF7ED" stroke="#B45309" stroke-width="1.2"/><path d="M21 32 H27 M24 29 V35" stroke="#B45309" stroke-width="1.2"/>`;
      break;
    case 'egg':
      body = `<path d="M24 8 C32 8, 38 22, 38 30 C38 38, 32 42, 24 42 C16 42, 10 38, 10 30 C10 22, 16 8, 24 8 Z" fill="#FFFDF5" stroke="#FBBF24" stroke-width="2"/><ellipse cx="20" cy="22" rx="4" ry="6" fill="#FEF3C7"/>`;
      break;
    case 'milk':
      body = `<path d="M14 16 L34 16 L34 42 L14 42 Z" fill="#FFFFFF" stroke="#38BDF8" stroke-width="2"/><path d="M14 16 L18 8 L30 8 L34 16 Z" fill="#E0F2FE" stroke="#38BDF8" stroke-width="2"/><rect x="17" y="24" width="14" height="9" rx="2" fill="#BAE6FD"/>`;
      break;
    case 'cherry':
      body = `<circle cx="18" cy="32" r="8" fill="${c}" stroke="${s}" stroke-width="1.6"/><circle cx="31" cy="34" r="8" fill="${c}" stroke="${s}" stroke-width="1.6"/><path d="M18 24 Q23 12 30 10 M31 26 Q31 16 30 10" fill="none" stroke="#65A30D" stroke-width="2.2" stroke-linecap="round"/>`;
      break;
    case 'peach':
      body = `<path d="M24 12 C36 12, 40 24, 36 33 C33 40, 26 42, 24 38 C22 42, 15 40, 12 33 C8 24, 12 12, 24 12 Z" fill="${c}" stroke="${s}" stroke-width="2"/><path d="M24 13 Q26 24 24 37" fill="none" stroke="#FB7185" stroke-width="1.4"/><path d="M24 12 C27 6, 34 8, 33 11 C29 12, 26 12, 24 12 Z" fill="#34D399"/>`;
      break;
    case 'mint':
      body = `<path d="M10 30 C10 14, 30 10, 38 20 C34 36, 16 40, 10 30 Z" fill="${c}" stroke="${s}" stroke-width="2"/><path d="M13 28 L34 21" stroke="#A7F3D0" stroke-width="1.6"/>`;
      break;
    case 'cream':
      body = `<path d="M10 34 C8 24, 16 22, 18 26 C18 18, 28 16, 29 22 C34 18, 40 24, 37 30 C40 32, 38 38, 33 37 L14 39 Z" fill="${c}" stroke="${s}" stroke-width="2"/>`;
      break;
    case 'choco':
      body = `<path d="M16 16 L32 16 L34 40 L14 40 Z" fill="${c}" stroke="${s}" stroke-width="2"/><rect x="20" y="8" width="8" height="8" rx="1.5" fill="#78350F"/><path d="M19 24 L29 24" stroke="#D6A06A" stroke-width="2" stroke-linecap="round"/>`;
      break;
    case 'candle':
      body = `<rect x="19" y="16" width="10" height="24" rx="2" fill="${c}" stroke="${s}" stroke-width="1.8"/><path d="M19 22 L29 26 M19 32 L29 36" stroke="#FB7185" stroke-width="2.2"/><path d="M24 15 C20 11, 23 7, 24 5 C28 8, 27 12, 24 15 Z" fill="#FB7185"/>`;
      break;
    case 'strawberry':
    case 'blueberry':
      body = id === 'strawberry'
        ? `<path d="M24 12 C36 12, 40 22, 36 31 C33 38, 27 42, 24 42 C21 42, 15 38, 12 31 C8 22, 12 12, 24 12 Z" fill="${c}" stroke="${s}" stroke-width="2"/><path d="M15 14 L24 8 L33 14 L24 17 Z" fill="#10B981"/><circle cx="19" cy="26" r="1.3" fill="#FFF"/><circle cx="28" cy="30" r="1.3" fill="#FFF"/>`
        : `<circle cx="19" cy="28" r="8.5" fill="${c}" stroke="${s}" stroke-width="1.8"/><circle cx="31" cy="31" r="8" fill="#60A5FA" stroke="${s}" stroke-width="1.8"/><path d="M15 23 L18 25 L21 22" fill="none" stroke="#BFDBFE" stroke-width="1.6"/>`;
      break;
    default:
      // 罐装 / 袋装：面粉、糖、彩针、珍珠
      body = id === 'flour'
        ? `<path d="M12 16 L36 16 L38 40 L10 40 Z" fill="${c}" stroke="${s}" stroke-width="2"/><path d="M12 16 L16 9 L32 9 L36 16 Z" fill="#FFEDD5" stroke="${s}" stroke-width="2"/><circle cx="24" cy="29" r="6" fill="#fff" opacity="0.7"/>`
        : `<rect x="12" y="14" width="24" height="27" rx="5" fill="#FFF" stroke="${s}" stroke-width="2"/><rect x="15" y="8" width="18" height="7" rx="2.5" fill="${c}" stroke="${s}" stroke-width="1.4"/><rect x="15" y="21" width="18" height="17" rx="3.5" fill="${c}" opacity="0.85"/>${id === 'pearl' ? `<circle cx="20" cy="27" r="2.2" fill="#4A2511"/><circle cx="27" cy="30" r="2.2" fill="#4A2511"/><circle cx="23" cy="34" r="2.2" fill="#4A2511"/>` : id === 'sprinkle' ? `<path d="M19 26 L22 29 M25 25 L28 27 M20 33 L23 35" stroke="#A855F7" stroke-width="1.8" stroke-linecap="round"/><path d="M26 32 L28 35" stroke="#34D399" stroke-width="1.8" stroke-linecap="round"/>` : ''}`;
  }
  return `<svg width="${size}" height="${size}" viewBox="0 0 48 48" role="img" aria-label="${zh}（${en}）">${body}</svg>`;
}

/** 通用入口：按资源 id 渲染 */
export function foodArt(content: Content, assetId: string, opts: { size?: number; toppings?: string[] } = {}): string {
  const recipe = content.raw.recipes.recipes.find((r) => r.assetId === assetId);
  if (recipe) return renderFoodSVG(recipe, opts.toppings ?? [], opts.size ?? 64);
  const ing = content.raw.recipes.ingredients.find((i) => `ing.${i.id}` === assetId);
  if (ing) return renderIngredientSVG(ing.id, ing.en, ing.zh, opts.size ?? 40);
  return '';
}
