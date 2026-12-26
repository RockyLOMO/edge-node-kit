/**
 * 55 号 §5.12：24 款新增发型的款式表和三向美术。
 *
 * 每款由「刘海 + 后发造型 + 长度」描述，正 / 背 / 侧三个视角都按同一份描述出图；
 * 配色只换颜色，不改轮廓。男孩推荐 12、女孩推荐 12，男女都能选。
 *
 * 画布 320×400：正 / 背面头心约 (160, 132)、头半径约 58–64，发际线 y≈118–136；
 * 侧面（面朝 +X）脸的轮廓在 x 114–212、发顶 y≈66–74。颜色可以直接传渐变的 url(#…)，当普通 fill 用。
 */
export type HairBangs =
  | 'straight'
  | 'side_sweep'
  | 'middle_part'
  | 'side_part'
  | 'spiky'
  | 'curly'
  | 'bowl'
  | 'textured'
  | 'asym'
  | 'crew';

export type HairBack =
  | 'cap'
  | 'cap_fade'
  | 'cap_spiky'
  | 'cap_fluffy'
  | 'cap_curly'
  | 'cap_layered'
  | 'bowl_rim'
  | 'bob_wavy'
  | 'angled_bob'
  | 'long'
  | 'layered_long'
  | 'wavy_long'
  | 'low_twin'
  | 'side_pony'
  | 'braids'
  | 'bow_braids'
  | 'crown_braid'
  | 'bun'
  | 'flower_buns'
  | 'bubble_pony'
  | 'mini_braid';

export type HairLength = 'buzz' | 'short' | 'medium' | 'long';

export interface HairDesign {
  /** 物品 ID（hair_crop） */
  readonly geometryId: string;
  /** HAIR_STYLES 里的样式 id（crop） */
  readonly style: string;
  readonly en: string;
  readonly zh: string;
  readonly recommendedFor: readonly ('boy' | 'girl')[];
  readonly bangs: HairBangs;
  readonly back: HairBack;
  readonly length: HairLength;
  /** 每组前 6 款：创建角色时免费可选 */
  readonly starter: boolean;
  /** 美容院解锁价：简单剪发 6、编发 8、卷发 / 复杂造型 10 */
  readonly servicePrice: number;
  readonly actionKind: 'style.cut' | 'style.braid' | 'style.curl';
}

const hair = (
  geometryId: string, en: string, zh: string, recommendedFor: readonly ('boy' | 'girl')[], starter: boolean,
  bangs: HairBangs, back: HairBack, length: HairLength, servicePrice: number, actionKind: HairDesign['actionKind'],
): HairDesign => ({ geometryId, style: geometryId.replace(/^hair_/, ''), en, zh, recommendedFor, bangs, back, length, starter, servicePrice, actionKind });

/** 5.12 男孩推荐 12（每组前 6 款创建时免费） */
export const BOY_HAIR_DESIGNS: readonly HairDesign[] = [
  hair('hair_crop', 'Crew cut', '清爽平头', ['boy'], true, 'crew', 'cap', 'buzz', 6, 'style.cut'),
  hair('hair_side_part', 'Side part', '三七分', ['boy'], true, 'side_part', 'cap', 'short', 6, 'style.cut'),
  hair('hair_fluffy', 'Fluffy hair', '蓬松短发', ['boy'], true, 'textured', 'cap_fluffy', 'short', 6, 'style.cut'),
  hair('hair_tight_curls', 'Tight curls', '小卷毛', ['boy'], true, 'curly', 'cap_curly', 'short', 10, 'style.curl'),
  hair('hair_bowl', 'Bowl cut', '西瓜头', ['boy'], true, 'bowl', 'bowl_rim', 'medium', 6, 'style.cut'),
  hair('hair_spiky', 'Spiky hair', '刺猬头', ['boy'], true, 'spiky', 'cap_spiky', 'short', 6, 'style.cut'),
  hair('hair_textured', 'Textured fringe', '层次碎发', ['boy'], false, 'textured', 'cap_layered', 'medium', 8, 'style.cut'),
  hair('hair_middle_part', 'Middle part', '中分', ['boy'], false, 'middle_part', 'cap', 'medium', 6, 'style.cut'),
  hair('hair_sport_fade', 'Sport cut', '运动短发', ['boy'], false, 'side_sweep', 'cap_fade', 'buzz', 6, 'style.cut'),
  hair('hair_wavy_mid', 'Wavy medium hair', '微卷中长发', ['boy'], false, 'side_sweep', 'bob_wavy', 'medium', 10, 'style.curl'),
  hair('hair_mini_braid', 'Mini braid', '小辫子', ['boy'], false, 'side_sweep', 'mini_braid', 'short', 8, 'style.braid'),
  hair('hair_asym_short', 'Asymmetric short hair', '不对称短发', ['boy'], false, 'asym', 'cap', 'short', 8, 'style.cut'),
];

/** 5.12 女孩推荐 12（每组前 6 款创建时免费） */
export const GIRL_HAIR_DESIGNS: readonly HairDesign[] = [
  hair('hair_straight_bangs', 'Bangs and long hair', '齐刘海长发', ['girl'], true, 'straight', 'long', 'long', 6, 'style.cut'),
  hair('hair_low_twin', 'Low twin tails', '低双马尾', ['girl'], true, 'straight', 'low_twin', 'long', 6, 'style.braid'),
  hair('hair_high_side_pony', 'High side ponytail', '高侧马尾', ['girl'], true, 'side_sweep', 'side_pony', 'long', 6, 'style.braid'),
  hair('hair_ribbon_braids', 'Ribbon braids', '缎带双辫', ['girl'], true, 'straight', 'braids', 'long', 8, 'style.braid'),
  hair('hair_crown_braid', 'Crown braid', '公主环编', ['girl'], true, 'side_sweep', 'crown_braid', 'long', 8, 'style.braid'),
  hair('hair_single_bun', 'Single bun', '单丸子头', ['girl'], true, 'straight', 'bun', 'medium', 6, 'style.braid'),
  hair('hair_flower_buns', 'Flower buns', '花朵双丸子', ['girl'], false, 'straight', 'flower_buns', 'medium', 8, 'style.braid'),
  hair('hair_loose_waves', 'Loose waves', '松散波浪长发', ['girl'], false, 'side_sweep', 'wavy_long', 'long', 10, 'style.curl'),
  hair('hair_bubble_pony', 'Bubble ponytail', '气泡马尾', ['girl'], false, 'straight', 'bubble_pony', 'long', 8, 'style.braid'),
  hair('hair_angled_bob', 'Angled bob', '斜切波波头', ['girl'], false, 'asym', 'angled_bob', 'medium', 6, 'style.cut'),
  hair('hair_double_bow_braid', 'Double bow braid', '双蝴蝶结编发', ['girl'], false, 'middle_part', 'bow_braids', 'long', 10, 'style.braid'),
  hair('hair_galaxy_flow', 'Galaxy long hair', '星河层次长发', ['girl'], false, 'textured', 'layered_long', 'long', 10, 'style.curl'),
];

export const HAIR_DESIGNS: readonly HairDesign[] = [...BOY_HAIR_DESIGNS, ...GIRL_HAIR_DESIGNS];

/** 5.12 额外的 4 款双色渐变发色（不计入 146 基础款）：从 color 渐变到 accent，染发 12 币 */
export interface GradientHairColor {
  readonly geometryId: string;
  readonly en: string;
  readonly zh: string;
  readonly color: string;
  readonly accent: string;
  readonly shade: string;
  readonly gradient: string;
  readonly price: number;
}

export const GRADIENT_HAIR_COLORS: readonly GradientHairColor[] = [
  { geometryId: 'hairc_sunset', en: 'Sunset gradient hair', zh: '日落渐变', color: '#FF7E6B', accent: '#FFD166', shade: '#B94D29', gradient: 'sunset', price: 12 },
  { geometryId: 'hairc_ocean', en: 'Ocean gradient hair', zh: '海洋渐变', color: '#3D9DEB', accent: '#7DE0C2', shade: '#245DAD', gradient: 'ocean', price: 12 },
  { geometryId: 'hairc_berry', en: 'Berry gradient hair', zh: '莓果渐变', color: '#F65B9A', accent: '#B36AE4', shade: '#733AA5', gradient: 'berry', price: 12 },
  { geometryId: 'hairc_aurora', en: 'Aurora gradient hair', zh: '极光渐变', color: '#7DE0C2', accent: '#B997FA', shade: '#4678A4', gradient: 'aurora_hair', price: 12 },
];

const GRADIENT_BY_ID: ReadonlyMap<string, GradientHairColor> = new Map(GRADIENT_HAIR_COLORS.map((c) => [c.geometryId, c]));

export function gradientHairColorOf(id: string | null | undefined): GradientHairColor | undefined {
  return id ? GRADIENT_BY_ID.get(id) : undefined;
}

const HAIR_BY_STYLE: ReadonlyMap<string, HairDesign> = new Map(HAIR_DESIGNS.map((d) => [d.style, d]));

export function hairDesignOf(style: string | null | undefined): HairDesign | undefined {
  return style ? HAIR_BY_STYLE.get(style) : undefined;
}

// ───────────────────── 刘海 ─────────────────────

/** 王冠底边贴着发顶（320×400 角色坐标）。齐刘海最高点是 y=87，部分后发没有更高的头顶发片。 */
export function crownSeatY(style: string, view: 'front' | 'side' | 'back'): number {
  if (view === 'back') return 82; // 背面共用的圆形头发顶部 y=76
  if (view === 'side') return 81; // 侧刘海最高点约 y=73
  const d = hairDesignOf(style);
  if (d?.bangs === 'straight' && (d.back === 'long' || d.back === 'low_twin')) return 93;
  if (d?.back === 'bob_wavy' || d?.back === 'angled_bob') return 91;
  if (d?.back === 'cap_fade') return 85;
  return 78;
}

/** 正面刘海：从左太阳穴越过头顶到右太阳穴，下沿是发际线 */
const BANGS: Record<HairBangs, string> = {
  // 齐刘海：一条几乎平直的发际线
  straight: 'M100 138 C96 70 224 70 220 138 C218 124 212 118 204 116 L116 116 C108 118 102 124 100 138 Z',
  // 斜刘海：往一侧梳
  side_sweep: 'M100 138 C96 70 224 70 220 138 C208 124 180 108 142 122 C124 128 108 134 100 138 Z',
  // 中分：从头顶中间分成两半
  middle_part: 'M100 138 C96 70 158 60 160 98 C162 60 224 70 220 138 C210 120 196 108 176 106 C168 108 163 110 160 98 C157 110 152 108 144 106 C124 108 110 120 100 138 Z',
  // 三七分：分线偏向一侧，另一侧多
  side_part: 'M102 132 C100 78 150 66 176 72 C204 78 218 104 216 132 C202 114 184 106 156 112 C134 116 116 124 102 132 Z',
  // 刺猬头：发际线是一排尖
  spiky: 'M102 132 C100 80 134 66 160 68 C186 66 218 80 216 132 L204 118 L196 128 L184 112 L172 126 L160 110 L148 126 L136 112 L124 128 L116 118 Z',
  // 小卷毛：一圈圆鼓鼓的卷
  curly: 'M104 134 Q96 104 114 92 Q116 68 144 74 Q160 60 180 74 Q206 68 208 92 Q224 104 216 134 Q202 116 186 122 Q172 108 158 122 Q142 108 128 122 Q114 116 104 134 Z',
  // 西瓜头：齐齐的一圈帽沿，盖到耳朵
  bowl: 'M98 136 C96 68 224 68 222 136 Q160 128 98 136 Z M98 136 Q92 176 106 190 L114 134 Z M222 136 Q228 176 214 190 L206 134 Z',
  // 层次碎发：几撮长短不一的尖
  textured: 'M102 134 C100 78 150 66 186 74 C208 80 216 106 216 134 L200 118 L192 128 L178 112 L166 124 L150 110 L136 126 L124 116 L116 128 Z',
  // 不对称：一侧长一侧短
  asym: 'M100 138 C96 72 190 58 218 104 C222 116 220 130 218 138 C204 126 190 118 170 124 C146 132 120 138 100 138 Z',
  // 平头：只留一道短短的发际线
  crew: 'M104 128 C104 76 216 76 216 128 Q160 112 104 128 Z',
};

/** 侧面刘海（面朝 +X，画在 rig-head 里，盖在脸的上半部分） */
const SIDE_BANGS: Record<HairBangs, string> = {
  straight: 'M106 138 C104 76 158 64 188 74 C212 82 220 108 214 134 C206 126 198 122 190 122 C176 112 160 110 150 124 C136 116 120 126 106 138 Z',
  side_sweep: 'M108 136 C106 78 156 66 184 74 C208 80 216 108 212 128 C196 112 174 106 154 124 C138 116 122 126 108 136 Z',
  middle_part: 'M106 138 C104 76 158 64 188 74 C212 82 220 108 214 134 C204 120 192 110 176 108 C168 100 162 92 158 82 C152 96 142 108 130 118 C120 124 112 130 106 138 Z',
  side_part: 'M108 134 C106 80 154 66 182 74 C206 80 216 106 212 130 C198 114 178 106 154 114 C134 118 120 126 108 134 Z',
  spiky: 'M106 136 C104 82 150 64 186 72 C210 78 218 106 214 134 L204 120 L196 128 L184 110 L172 124 L158 108 L144 124 L132 112 L120 128 L112 120 Z',
  curly: 'M106 136 Q100 110 118 100 Q120 76 146 80 Q160 66 178 80 C202 78 212 96 214 118 Q218 130 212 138 Q200 120 186 126 Q170 112 156 126 Q140 112 128 126 Q116 120 106 136 Z',
  bowl: 'M104 138 C102 74 158 62 190 72 C214 80 222 108 216 138 L214 176 Q206 186 198 176 L196 128 C178 114 160 114 150 126 C136 118 120 126 104 138 Z',
  textured: 'M106 136 C104 80 152 64 186 72 C210 78 218 106 214 136 L202 120 L194 130 L180 112 L166 124 L150 110 L136 126 L124 114 L114 128 Z',
  asym: 'M106 138 C104 76 176 58 204 86 C214 96 216 122 214 138 C200 126 184 118 164 124 C144 132 122 138 106 138 Z',
  crew: 'M110 130 C110 84 200 80 212 126 Q160 108 110 130 Z',
};

// ───────────────────── 正 / 背面：头后面的头发 ─────────────────────

const PINK = '#F472B6';
const petal = (cx: number, cy: number, r: number, fill: string, core: string): string =>
  `<g transform="translate(${cx} ${cy})">${[0, 72, 144, 216, 288].map((deg) => `<circle cx="${(Math.cos((deg * Math.PI) / 180) * r * 0.62).toFixed(1)}" cy="${(Math.sin((deg * Math.PI) / 180) * r * 0.62).toFixed(1)}" r="${(r * 0.5).toFixed(1)}" fill="${fill}"/>`).join('')}<circle r="${(r * 0.34).toFixed(1)}" fill="${core}"/></g>`;
const bow = (cx: number, cy: number, w: number, fill: string): string =>
  `<g transform="translate(${cx} ${cy})"><path d="M0 0 C${-w * 0.4} ${-w * 0.5}, ${-w} ${-w * 0.4}, ${-w * 0.85} ${w * 0.1} C${-w * 0.75} ${w * 0.5}, ${-w * 0.3} ${w * 0.4}, 0 0 Z" fill="${fill}" stroke="#FFFFFF" stroke-width="1.4" stroke-linejoin="round"/><path d="M0 0 C${w * 0.4} ${-w * 0.5}, ${w} ${-w * 0.4}, ${w * 0.85} ${w * 0.1} C${w * 0.75} ${w * 0.5}, ${w * 0.3} ${w * 0.4}, 0 0 Z" fill="${fill}" stroke="#FFFFFF" stroke-width="1.4" stroke-linejoin="round"/><circle r="${(w * 0.22).toFixed(1)}" fill="#FDE047"/></g>`;

const LONG_BACK = 'M96 126 C84 185 86 246 100 284 C122 298 198 298 220 284 C234 246 236 185 224 126 C214 78 106 78 96 126 Z';
const BOB_BACK = 'M98 124 C88 160 90 190 104 206 C120 216 200 216 216 206 C230 190 232 160 222 124 C212 78 108 78 98 124 Z';
const SHORT_BACK = 'M98 124 C88 170 92 214 106 234 C124 244 196 244 214 234 C228 214 232 170 222 124 C212 78 108 78 98 124 Z';

/** 一条辫子：从 (x, y0) 往下 5 节，左右交错 */
function braid(x: number, y0: number, color: string, shade: string, rx = 12, ry = 15, step = 17): string {
  const o = `fill="${color}" stroke="${shade}" stroke-width="2.3"`;
  return [0, 1, 2, 3, 4].map((i) => `<ellipse cx="${x + (i % 2 ? rx * 0.4 : -rx * 0.4)}" cy="${y0 + i * step}" rx="${rx}" ry="${ry}" ${o}/>`).join('');
}

/** 头后面的头发（画在头之前）：正面看到的是轮廓外露的部分，背面看到的是整片后发 */
export function hairBackArt(d: HairDesign, color: string, shade: string): string {
  const o = `fill="${color}" stroke="${shade}" stroke-width="2.5"`;
  const path = (dd: string): string => `<path d="${dd}" ${o}/>`;
  const ellipse = (cx: number, cy: number, rx: number, ry: number): string => `<ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" ${o}/>`;
  const circle = (cx: number, cy: number, r: number, fill = color): string => `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${fill}" stroke="${shade}" stroke-width="2.4"/>`;
  const tie = (cx: number, cy: number): string => `<circle cx="${cx}" cy="${cy}" r="7" fill="${PINK}" stroke="#FFFFFF" stroke-width="2"/>`;
  const capShort = ellipse(160, 126, 58, 54);
  const capBig = ellipse(160, 132, 64, 60);
  const arcPoint = (cx: number, cy: number, rx: number, ry: number, deg: number): [number, number] => [
    Math.round(cx + rx * Math.cos((deg * Math.PI) / 180)),
    Math.round(cy + ry * Math.sin((deg * Math.PI) / 180)),
  ];

  switch (d.back) {
    case 'cap':
      return capShort;
    case 'cap_fade':
      return ellipse(160, 128, 53, 49);
    case 'cap_spiky':
      return [118, 138, 160, 182, 202].map((x) => {
        const y = 126 - 54 * Math.sqrt(Math.max(0, 1 - ((x - 160) / 58) ** 2));
        return `<path d="M${x - 9} ${(y + 10).toFixed(1)} Q${x} ${(y - 18).toFixed(1)} ${x + 9} ${(y + 10).toFixed(1)} Z" ${o}/>`;
      }).join('') + capShort;
    case 'cap_fluffy':
      return [210, 235, 270, 305, 330].map((deg) => { const [x, y] = arcPoint(160, 126, 56, 52, deg); return circle(x, y, 11); }).join('') + ellipse(160, 126, 60, 55);
    case 'cap_curly':
      return [200, 225, 250, 270, 290, 315, 340].map((deg) => { const [x, y] = arcPoint(160, 128, 52, 48, deg); return circle(x, y, 13); }).join('')
        + circle(116, 168, 12) + circle(204, 168, 12) + ellipse(160, 128, 56, 52);
    case 'cap_layered':
      return path('M104 146 Q98 182 112 198 Q122 184 120 150 Z') + path('M216 146 Q222 182 208 198 Q198 184 200 150 Z') + capShort
        + [132, 160, 188].map((x) => `<path d="M${x - 7} 84 Q${x} 66 ${x + 7} 84 Z" ${o}/>`).join('');
    case 'bowl_rim':
      return path('M98 122 C90 158 92 194 104 212 C124 222 196 222 216 212 C228 194 230 158 222 122 C212 78 108 78 98 122 Z') + capBig;
    case 'bob_wavy':
      return path(BOB_BACK) + [[112, 208], [136, 214], [160, 216], [184, 214], [208, 208]].map(([x, y]) => circle(x, y, 9)).join('');
    case 'angled_bob':
      return path('M98 124 C86 164 90 200 108 216 C130 224 170 216 200 196 C226 178 232 150 222 124 C212 78 108 78 98 124 Z');
    case 'long':
      return path(LONG_BACK);
    case 'layered_long':
      return path(LONG_BACK)
        + `<path d="M118 150 C110 200 112 250 120 284 M202 150 C210 200 208 250 200 284 M140 160 C136 210 138 260 146 292 M180 160 C184 210 182 260 174 292" fill="none" stroke="${shade}" stroke-width="1.6" opacity=".35"/>`
        + [[128, 200], [192, 224], [150, 262]].map(([x, y]) => `<path d="M${x} ${y - 5} L${x + 1.4} ${y - 1.4} L${x + 5} ${y} L${x + 1.4} ${y + 1.4} L${x} ${y + 5} L${x - 1.4} ${y + 1.4} L${x - 5} ${y} L${x - 1.4} ${y - 1.4} Z" fill="#FFFFFF" opacity=".85"/>`).join('');
    case 'wavy_long':
      return path('M96 122 Q72 178 88 242 Q76 286 106 300 Q124 274 134 294 Q160 310 186 294 Q196 274 214 300 Q244 286 232 242 Q248 178 224 122 Z') + capBig;
    case 'low_twin':
      return path('M106 196 C80 214 68 254 80 286 C88 304 108 304 112 286 C104 260 106 228 114 200 Z')
        + path('M214 196 C240 214 252 254 240 286 C232 304 212 304 208 286 C216 260 214 228 206 200 Z')
        + path(SHORT_BACK) + tie(110, 200) + tie(210, 200);
    case 'side_pony':
      return path('M206 98 C258 84 282 130 270 190 C264 222 248 248 234 248 C248 202 246 150 204 120 Z') + capShort + tie(212, 106);
    case 'braids':
    case 'bow_braids':
      return braid(104, 168, color, shade) + braid(216, 168, color, shade)
        + [104, 216].map((x) => `<rect x="${x - 9}" y="250" width="18" height="6" rx="3" fill="${PINK}"/>`).join('')
        + (d.back === 'bow_braids' ? bow(104, 148, 22, PINK) + bow(216, 148, 22, PINK) : '') + capBig;
    case 'crown_braid': {
      const pt = (t: number): [number, number] => [
        Math.round((1 - t) ** 2 * 102 + 2 * (1 - t) * t * 160 + t * t * 218),
        Math.round((1 - t) ** 2 * 116 + 2 * (1 - t) * t * 50 + t * t * 116),
      ];
      const ticks = [0.15, 0.25, 0.35, 0.45, 0.55, 0.65, 0.75, 0.85].map((t) => { const [x, y] = pt(t); return `M${x - 3} ${y - 6} L${x + 3} ${y + 6}`; }).join('');
      return path(LONG_BACK)
        + `<path d="M102 116 Q160 50 218 116" fill="none" stroke="${shade}" stroke-width="17" stroke-linecap="round"/><path d="M102 116 Q160 50 218 116" fill="none" stroke="${color}" stroke-width="13" stroke-linecap="round"/><path d="${ticks}" stroke="${shade}" stroke-width="1.8" fill="none" stroke-linecap="round" opacity=".8"/>`;
    }
    case 'bun':
      return circle(160, 58, 22) + `<path d="M150 52 Q160 44 170 54" fill="none" stroke="${shade}" stroke-width="2.4" stroke-linecap="round"/>` + capShort;
    case 'flower_buns':
      return circle(104, 82, 21) + circle(216, 82, 21) + capBig + petal(96, 68, 9, '#FBCFE8', '#FDE047') + petal(224, 68, 9, '#FBCFE8', '#FDE047');
    case 'bubble_pony':
      return [[176, 78, 16], [194, 104, 15], [206, 132, 14], [214, 160, 13], [218, 188, 12], [218, 214, 11]].map(([x, y, r]) => circle(x, y, r)).join('') + capShort + tie(170, 84);
    case 'mini_braid':
      return braid(120, 174, color, shade, 7, 9, 15) + `<rect x="113" y="230" width="14" height="5" rx="2.5" fill="${PINK}"/>` + capShort;
    default:
      return capShort;
  }
}

/** 正面垂在肩前的鬓发：长发到胸口，中长发到下巴 */
function sideLocks(d: HairDesign, color: string, shade: string): string {
  const o = `fill="${color}" stroke="${shade}" stroke-width="2.4" stroke-linejoin="round"`;
  if (d.length === 'long') {
    return `<path d="M102 128 C94 176 98 228 112 262 C120 270 130 264 127 252 C118 214 116 168 119 134 Z" ${o}/><path d="M218 128 C226 176 222 228 208 262 C200 270 190 264 193 252 C202 214 204 168 201 134 Z" ${o}/>`;
  }
  if (d.length === 'medium') {
    return `<path d="M102 128 C96 156 98 180 108 198 C116 202 124 196 122 186 C116 166 115 148 118 134 Z" ${o}/><path d="M218 128 C224 156 222 180 212 198 C204 202 196 196 198 186 C204 166 205 148 202 134 Z" ${o}/>`;
  }
  return '';
}

/** 正面：盖在脸上的刘海和鬓发（带柔光和高光） */
export function hairFrontArt(d: HairDesign, color: string, shade: string, sheen: (pathD: string) => string): string {
  const bangs = BANGS[d.bangs];
  return `<g class="layer-front-hair">
    ${sideLocks(d, color, shade)}
    <path d="${bangs}" fill="${color}" stroke="${shade}" stroke-width="2.4" stroke-linejoin="round"/>
    ${sheen(bangs)}
    <path d="M126 92 Q146 84 166 90" fill="none" stroke="rgba(255,255,255,0.62)" stroke-width="4.5" stroke-linecap="round"/>
    <path d="M178 93 Q188 95 194 101" fill="none" stroke="rgba(255,255,255,0.55)" stroke-width="3.5" stroke-linecap="round"/>
  </g>`;
}

// ───────────────────── 侧面 ─────────────────────

const SIDE_LONG = 'M148 78 C92 84 78 168 92 254 C112 268 148 258 158 228 L162 126 Z';
const SIDE_BOB = 'M112 96 C84 108 76 160 88 206 C100 226 132 226 146 210 L152 120 Z';

/** 侧面（面朝 +X）：身体后面的头发，画在身体之前 */
export function hairSideBackArt(d: HairDesign, color: string, shade: string): string {
  const o = `fill="${color}" stroke="${shade}" stroke-width="2.5"`;
  const path = (dd: string): string => `<path d="${dd}" ${o}/>`;
  const ellipse = (cx: number, cy: number, rx: number, ry: number): string => `<ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" ${o}/>`;
  const circle = (cx: number, cy: number, r: number): string => `<circle cx="${cx}" cy="${cy}" r="${r}" ${o}/>`;
  const short = ellipse(144, 130, 54, 52);
  const bumps = (pts: readonly (readonly [number, number])[], r: number): string => pts.map(([x, y]) => circle(x, y, r)).join('');

  switch (d.back) {
    case 'cap':
    case 'cap_fade':
      return ellipse(144, 130, d.back === 'cap_fade' ? 50 : 54, d.back === 'cap_fade' ? 48 : 52);
    case 'cap_spiky':
      return [116, 140, 164, 186].map((x) => { const y = 130 - 52 * Math.sqrt(Math.max(0, 1 - ((x - 144) / 54) ** 2)); return `<path d="M${x - 8} ${(y + 9).toFixed(1)} Q${x} ${(y - 16).toFixed(1)} ${x + 8} ${(y + 9).toFixed(1)} Z" ${o}/>`; }).join('') + short;
    case 'cap_fluffy':
      return bumps([[104, 104], [122, 86], [144, 78], [166, 86], [186, 104]], 11) + ellipse(144, 130, 56, 52);
    case 'cap_curly':
      return bumps([[100, 112], [108, 92], [126, 80], [146, 76], [166, 82], [184, 96], [192, 116], [102, 150], [190, 150]], 12) + ellipse(144, 130, 52, 50);
    case 'cap_layered':
      return path('M110 150 Q102 184 116 200 Q126 186 124 152 Z') + bumps([[126, 82], [150, 74], [174, 84]], 7) + short;
    case 'bowl_rim':
      return path('M108 100 C84 112 76 160 88 204 C100 222 134 222 148 206 L152 118 Z');
    case 'bob_wavy':
      return path(SIDE_BOB) + bumps([[94, 206], [112, 218], [132, 216]], 8);
    case 'angled_bob':
      return path('M112 96 C82 110 74 164 88 210 C100 230 136 224 152 204 L154 118 Z');
    case 'bun':
    case 'flower_buns':
      return path('M116 100 C90 110 82 156 92 192 C102 210 130 210 144 196 L150 120 Z');
    case 'mini_braid':
      return braid(116, 176, color, shade, 7, 9, 15) + short;
    case 'low_twin':
      return path('M108 170 C84 190 78 232 90 262 C98 276 114 274 116 258 C108 232 110 200 118 174 Z') + path(SIDE_LONG)
        + `<circle cx="112" cy="176" r="7" fill="${PINK}" stroke="#FFFFFF" stroke-width="2"/>`;
    case 'side_pony':
      return path('M150 92 C120 70 88 86 84 128 C82 156 96 176 110 172 C98 146 106 116 138 108 Z') + path(SIDE_LONG)
        + `<circle cx="140" cy="100" r="7" fill="${PINK}" stroke="#FFFFFF" stroke-width="2"/>`;
    case 'braids':
    case 'bow_braids':
      return braid(106, 170, color, shade, 11, 14, 16) + `<rect x="99" y="248" width="16" height="5" rx="2.5" fill="${PINK}"/>` + path(SIDE_LONG)
        + (d.back === 'bow_braids' ? bow(106, 150, 20, PINK) : '');
    case 'bubble_pony':
      return [[128, 104, 15], [114, 128, 14], [104, 154, 13], [98, 180, 12], [96, 206, 11]].map(([x, y, r]) => circle(x, y, r)).join('') + ellipse(144, 130, 54, 52);
    case 'wavy_long':
      return path('M148 78 C92 84 78 168 92 254 Q80 274 100 284 Q116 268 128 282 Q146 290 158 274 L162 126 Z');
    case 'layered_long':
      return path(SIDE_LONG) + `<path d="M110 150 C104 200 106 244 112 262 M130 160 C126 206 128 246 136 260" fill="none" stroke="${shade}" stroke-width="1.6" opacity=".35"/><path d="M116 200 L117.4 203.6 L121 205 L117.4 206.4 L116 210 L114.6 206.4 L111 205 L114.6 203.6 Z" fill="#FFFFFF" opacity=".85"/>`;
    default:
      return path(SIDE_LONG);
  }
}

/** 侧面：发顶和鬓角（画在 rig-head 里，随头部起伏）；发辫环、丸子这类戴在头顶的造型也在这里 */
export function hairSideTopArt(d: HairDesign, color: string, shade: string): string {
  const o = `fill="${color}" stroke="${shade}" stroke-width="2.5"`;
  const base = `<path d="${SIDE_BANGS[d.bangs]}" ${o.replace('2.5', '2.4')} stroke-linejoin="round"/>`;
  const circle = (cx: number, cy: number, r: number): string => `<circle cx="${cx}" cy="${cy}" r="${r}" ${o}/>`;
  switch (d.back) {
    case 'crown_braid':
      return `${base}<path d="M108 112 Q150 54 196 100" fill="none" stroke="${shade}" stroke-width="16" stroke-linecap="round"/><path d="M108 112 Q150 54 196 100" fill="none" stroke="${color}" stroke-width="12" stroke-linecap="round"/>`;
    case 'bun':
      return circle(138, 66, 21) + base;
    case 'flower_buns':
      return circle(122, 76, 19) + petal(114, 62, 8, '#FBCFE8', '#FDE047') + base;
    case 'bubble_pony':
      return circle(150, 76, 15) + base;
    case 'cap_spiky':
      return `<path d="M120 88 Q128 62 136 84 Z M140 82 Q148 54 156 80 Z M160 82 Q168 58 176 86 Z" ${o}/>` + base;
    default:
      return base;
  }
}

// ───────────────────── 图标 ─────────────────────

/**
 * 60×60 的发型图标：后发 + 脸 + 刘海 + 鬓发，取头部这一块放大到铺满图标（头顶的发髻、发辫和两侧鬓发都在取景里；
 * 长发垂到肩以下的部分不进图标）。
 */
export function hairIconArt(d: HairDesign, color: string, shade: string): string {
  const k = 52 / 184;
  const tx = (30 - 160 * k).toFixed(2);
  const ty = (30 - 132 * k).toFixed(2);
  return `<g transform="translate(${tx} ${ty}) scale(${k.toFixed(4)})">${hairBackArt(d, color, shade)}<circle cx="160" cy="140" r="50" fill="#FFE2CE"/>${sideLocks(d, color, shade)}<path d="${BANGS[d.bangs]}" fill="${color}" stroke="${shade}" stroke-width="6" stroke-linejoin="round"/></g>`;
}
