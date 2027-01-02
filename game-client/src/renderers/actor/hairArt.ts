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

/** 正视发片绕头心一起蓬松；不用移动头、眼睛、耳朵或动作锚点。 */
export function faceHairVolume(art: string): string {
  return `<g transform="translate(160 134) scale(1.1) translate(-160 -134)">${art}</g>`;
}

/** 王冠底边贴着发顶（320×400 角色坐标）。 */
export function crownSeatY(style: string, view: 'front' | 'side' | 'back'): number {
  if (view === 'back') return 82; // 背面共用的圆形头发顶部 y=76
  if (view === 'side') return 75;
  const d = hairDesignOf(style);
  if (d?.bangs === 'straight' && (d.back === 'long' || d.back === 'low_twin')) return 79;
  if (d?.back === 'bob_wavy' || d?.back === 'angled_bob') return 85;
  if (d?.back === 'cap_fade') return 79;
  return 72;
}

// 短发正背视共享发顶，额头一侧接刘海，背面接后颈碎发。
const TEXTURED_TOP = 'M105 145 Q97 134 98 117 Q94 122 87 120 Q97 117 100 102 Q93 104 89 99 C102 101 107 86 120 85 Q111 82 112 74 C122 82 133 69 155 70 Q171 69 180 75 Q178 68 174 63 Q185 65 189 75 Q197 72 203 78 Q198 77 195 80 C216 82 212 104 226 108 Q223 111 217 110 Q219 120 225 122 Q220 125 215 122 Q214 134 208 143';
const PARTED_TOP = 'M105 141 Q96 132 99 113 Q95 116 92 115 Q100 109 104 95 Q109 85 116 83 Q109 84 106 80 C121 84 143 62 174 72 Q181 72 186 68 Q186 72 181 76 C210 70 217 90 221 106 Q222 114 226 118 Q221 118 218 114 Q219 133 210 143';

/** 正面刘海：从左太阳穴越过头顶到右太阳穴，下沿是发际线 */
const BANGS: Record<HairBangs, string> = {
  // 齐刘海沿额头分成几绺，发梢避开眉梢与眼尾。
  straight: 'M100 143 C94 99 117 66 157 71 C196 65 224 95 220 142 Q204 138 196 116 Q196 122 199 126 Q184 119 178 104 Q178 117 181 121 L173 119 Q168 114 168 108 Q168 118 171 124 Q160 125 153 123 Q146 115 146 105 Q144 115 148 121 Q138 117 138 105 Q130 124 114 130 Q108 137 100 143Z',
  // 斜刘海：长发束沿太阳穴外翻，短发束顺着分缝垂下
  side_sweep: 'M94 134 C93 88 122 67 157 70 C194 66 221 89 224 121 Q226 128 232 130 C208 133 191 124 180 110 Q184 118 190 121 Q166 119 154 101 Q156 114 166 122 Q149 116 146 99 C143 117 126 127 115 130 Q121 126 123 119 Q111 132 94 134Z',
  // 中分：从头顶中间分成两半
  middle_part: 'M100 138 C96 70 148 62 160 76 C172 62 224 70 220 138 Q205 132 192 115 L198 124 Q172 119 160 98 Q148 119 122 124 L128 115 Q115 132 100 138Z',
  // 三七分：分线偏向一侧，另一侧多
  side_part: `${PARTED_TOP} C210 125 187 123 182 98 Q174 119 149 125 Q156 117 158 112 C145 122 124 124 110 127 Q107 133 105 141Z`,
  // 刺猬头：发际线是一排尖
  spiky: 'M102 132 C100 80 134 66 160 68 C186 66 218 80 216 132 L204 118 L196 124 L184 110 L172 122 L160 108 L148 122 L136 110 L124 124 L116 118 Z',
  // 小卷毛：一圈圆鼓鼓的卷
  curly: 'M104 134 Q96 104 114 92 Q116 68 144 74 Q160 60 180 74 Q206 68 208 92 Q224 104 216 134 Q202 116 186 122 Q172 108 158 122 Q142 108 128 122 Q114 116 104 134 Z',
  // 西瓜头：齐齐的一圈帽沿，盖到耳朵
  bowl: 'M95 134 C92 48 228 48 225 134 Q198 119 160 119 Q122 119 95 134Z M98 133 Q92 172 106 186 Q110 157 111 127Z M222 133 Q228 172 214 186 Q210 157 209 127Z',
  // 层次碎发：几撮长短不一的尖
  textured: `${TEXTURED_TOP} C211 126 196 120 190 106 Q193 115 191 121 Q184 118 182 107 Q177 120 165 125 Q169 120 169 114 Q159 124 146 125 Q151 120 151 111 Q141 121 125 122 Q132 116 132 110 C127 115 120 122 114 134 Q112 130 114 124 Q107 131 105 145Z`,
  // 不对称：一侧长一侧短
  asym: 'M100 141 C93 75 139 66 161 72 C201 69 225 101 219 138 Q200 130 193 112 Q193 119 197 123 Q183 120 177 106 Q179 117 182 121 Q160 125 149 107 Q148 117 155 124 Q141 122 137 109 Q131 124 117 130 Q108 133 100 141Z',
  // 平头：只留一道短短的发际线
  crew: 'M101 128 C99 50 221 50 219 128 Q160 112 101 128 Z',
};

/** 侧面刘海（面朝 +X，画在 rig-head 里，盖在脸的上半部分） */
const SIDE_BANGS: Record<HairBangs, string> = {
  straight: 'M92 143 C83 96 125 67 170 76 Q214 79 211 136 Q201 133 196 115 L198 124 Q184 121 176 108 Q176 118 180 126 Q167 123 159 111 Q146 119 146 151 Q125 129 115 172 Q96 167 92 143Z',
  side_sweep: 'M94 154 C81 99 115 69 159 71 C195 65 226 94 207 135 Q209 120 198 110 Q191 120 172 123 Q178 119 179 111 C169 126 154 134 139 136 Q147 145 146 157 Q127 135 124 161 Q106 161 94 154Z',
  middle_part: 'M99 151 C90 94 122 68 162 72 Q219 72 214 137 Q192 125 177 104 Q154 130 134 131 L144 120 Q133 146 123 152 Z',
  side_part: 'M116 172 Q81 156 95 112 Q90 116 87 115 Q98 110 102 98 Q106 90 114 87 Q108 88 104 84 Q111 85 119 80 Q146 66 169 72 Q177 73 182 66 Q183 71 180 74 C207 76 214 100 215 116 L219 121 Q215 121 211 117 L210 135 Q201 126 197 103 Q190 119 165 125 Q170 120 173 114 Q155 123 143 149 Q131 138 124 153 Q121 166 116 172Z',
  spiky: 'M106 136 C104 82 150 64 186 72 C210 78 218 106 214 134 L204 120 L196 122 L184 108 L172 122 L158 108 L144 124 L132 112 L120 128 L112 120 Z',
  curly: 'M106 136 Q100 110 118 100 Q120 76 146 80 Q160 66 178 80 C202 78 212 96 214 118 Q218 130 212 138 Q200 115 186 120 Q170 110 156 124 Q140 112 128 126 Q116 120 106 136 Z',
  bowl: 'M95 157 C85 74 152 63 190 75 C214 83 221 104 216 131 Q182 111 150 125 L148 162 Q132 140 122 164 Q103 165 95 157Z',
  textured: 'M117 171 Q83 158 93 123 Q88 126 85 124 C96 116 89 99 109 89 Q103 89 99 84 Q113 86 129 75 Q148 69 166 72 Q173 72 174 64 Q177 69 174 73 Q190 70 203 81 Q199 81 197 83 C213 86 211 101 221 106 Q217 109 212 106 Q214 119 222 124 Q214 128 207 118 Q207 126 210 132 Q199 127 195 111 Q190 122 176 125 Q181 120 182 111 Q165 129 155 132 Q158 127 158 122 Q149 131 145 151 Q132 139 123 154 Q120 166 117 171Z',
  asym: 'M100 156 Q89 79 155 72 Q222 65 214 136 Q204 130 199 115 Q199 120 201 122 Q187 119 180 106 Q182 115 186 120 Q171 122 161 110 Q150 128 147 149 Q129 136 121 163Z',
  crew: 'M91 147 C74 63 201 51 212 126 Q180 116 151 119 Q140 121 137 141 Q123 138 120 161 Q101 158 91 147 Z',
};

// ───────────────────── 正 / 背面：头后面的头发 ─────────────────────

const PINK = '#F472B6';
const petal = (cx: number, cy: number, r: number, fill: string, core: string): string =>
  `<g transform="translate(${cx} ${cy})">${[0, 72, 144, 216, 288].map((deg) => `<circle cx="${(Math.cos((deg * Math.PI) / 180) * r * 0.62).toFixed(1)}" cy="${(Math.sin((deg * Math.PI) / 180) * r * 0.62).toFixed(1)}" r="${(r * 0.5).toFixed(1)}" fill="${fill}"/>`).join('')}<circle r="${(r * 0.34).toFixed(1)}" fill="${core}"/></g>`;
const bow = (cx: number, cy: number, w: number, fill: string): string =>
  `<g transform="translate(${cx} ${cy})"><path d="M0 0 C${-w * 0.4} ${-w * 0.5}, ${-w} ${-w * 0.4}, ${-w * 0.85} ${w * 0.1} C${-w * 0.75} ${w * 0.5}, ${-w * 0.3} ${w * 0.4}, 0 0 Z" fill="${fill}" stroke="#FFFFFF" stroke-width="1.4" stroke-linejoin="round"/><path d="M0 0 C${w * 0.4} ${-w * 0.5}, ${w} ${-w * 0.4}, ${w * 0.85} ${w * 0.1} C${w * 0.75} ${w * 0.5}, ${w * 0.3} ${w * 0.4}, 0 0 Z" fill="${fill}" stroke="#FFFFFF" stroke-width="1.4" stroke-linejoin="round"/><circle r="${(w * 0.22).toFixed(1)}" fill="#FDE047"/></g>`;

const LONG_BACK = 'M96 126 C84 185 86 246 100 284 C122 298 198 298 220 284 C234 246 236 185 224 126 C214 78 106 78 96 126 Z';
const BOB_BACK = 'M98 124 C88 160 90 190 104 206 C120 216 200 216 216 206 C230 190 232 160 222 124 C212 78 108 78 98 124 Z';
const SHORT_BACK = 'M100 133 C97 104 120 94 160 94 C194 94 218 102 220 133 Q223 153 216 170 Q191 186 160 181 Q129 186 104 170 Q97 153 100 133Z';

/** 一条辫子：从 (x, y0) 往下 5 节，左右交错 */
function braid(x: number, y0: number, color: string, shade: string, rx = 12, ry = 15, step = 17): string {
  const o = `fill="${color}" stroke="${shade}" stroke-width="2.3"`;
  return [0, 1, 2, 3, 4].map((i) => `<ellipse cx="${x + (i % 2 ? rx * 0.4 : -rx * 0.4)}" cy="${y0 + i * step}" rx="${rx}" ry="${ry}" ${o}/>`).join('');
}

/** 双马尾共用一束发，发圈压住发根，正面镜像、侧面顺着颈后外翻。 */
function ponyTuft(color: string, shade: string, side: boolean, mirror = false, placementOverride?: string): string {
  const placement = placementOverride ?? (side ? 'translate(107 170) scale(1.16 1)' : `translate(${mirror ? 216 : 104} 168) scale(${mirror ? -1 : 1} 1)`);
  return `<g transform="${placement}">
    <path d="M3 0 C-5 -10 -28 -7 -33 10 Q-29 6 -23 6 Q-34 19 -21 34 Q-20 27 -16 25 Q-16 30 -13 32 C-13 25 6 26 3 0Z" fill="${color}" stroke="${shade}" stroke-width="2" stroke-linejoin="round"/>
    <path d="M-30 7 Q-20 -2 -7 1 Q-19 2 -24 7Z M-25 15 Q-27 24 -21 31 Q-21 21 -14 16 Q-17 21 -13 28 Q-5 20 0 14 Q-4 11 -4 3 Q-12 8 -16 15 Q-22 19 -25 15Z" fill="${shade}" opacity=".38"/>
    <path d="M-22 10 Q-17 4 -9 5 L-12 8 L-9 8 Q-16 10 -18 14 L-18 10Z M-7 9 Q-6 13 -11 15Z" fill="#FFDEAF" opacity=".37"/>
    <path d="M-16 24 Q-15 14 -5 6 Q-13 15 -16 24Z M-26 14 Q-20 4 -11 3 Q-21 6 -26 14Z" fill="${shade}" opacity=".67"/>
    <path d="M-7 3 Q-4 -3 -1 -4 Q6 -1 5 8 Q2 12 -2 11 Q-3 6 -7 3Z" fill="#DC797E" stroke="${shade}" stroke-width="1.6" stroke-linejoin="round"/>
    <path d="M-4 2 Q-2 -2 1 -1 Q-2 0 -2 4Z" fill="#FFE0BA" opacity=".74"/>
  </g>`;
}

/** 头后面的头发（画在头之前）：正面看到的是轮廓外露的部分，背面看到的是整片后发 */
export function hairBackArt(d: HairDesign, color: string, shade: string): string {
  const o = `fill="${color}" stroke="${shade}" stroke-width="2.5"`;
  const path = (dd: string): string => `<path d="${dd}" ${o}/>`;
  const ellipse = (cx: number, cy: number, rx: number, ry: number): string => `<ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" ${o}/>`;
  const circle = (cx: number, cy: number, r: number, fill = color): string => `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${fill}" stroke="${shade}" stroke-width="2.4"/>`;
  const tie = (cx: number, cy: number): string => `<circle cx="${cx}" cy="${cy}" r="7" fill="${PINK}" stroke="#FFFFFF" stroke-width="2"/>`;
  const capShort = ellipse(160, 126, 58, 54);
  const capBig = ellipse(160, 128, 64, 53);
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
      return capShort;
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
      return path('M96 127 C96 81 138 67 159 72 C190 67 224 96 224 127 C223 191 276 228 239 262 Q248 238 231 218 Q241 260 216 274 Q211 265 202 263 Q160 277 118 263 Q109 265 104 274 Q79 260 89 218 Q72 238 81 262 C44 228 97 191 96 127 Z')
        + `<path d="M106 151 C107 199 72 229 104 272 Q86 237 104 211 Q99 240 111 249 Q105 208 113 184Z M214 151 C213 199 248 229 216 272 Q234 237 216 211 Q221 240 209 249 Q215 208 207 184Z" fill="${shade}" opacity=".36"/>
           <path d="M95 175 C93 200 65 222 80 247 Q77 228 93 200 L88 204Z M225 175 C227 200 255 222 240 247 Q243 228 227 200 L232 204Z M108 195 Q119 225 113 245 Q114 222 108 195Z M212 195 Q201 225 207 245 Q206 222 212 195Z" fill="#FFF8DF" opacity=".4"/>`;
    case 'low_twin':
      return path(SHORT_BACK) + ponyTuft(color, shade, false) + ponyTuft(color, shade, false, true);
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
    case 'bubble_pony': {
      const balls = [[176, 78, 16], [194, 104, 15], [206, 132, 14], [214, 160, 13], [218, 188, 12], [218, 214, 11]];
      // 同色发芯画在球串下层连起球间断缝；球位与发圈锚点保持原样
      const stem = `<path d="M${balls.map(([x, y]) => `${x} ${y}`).join(' L')}" fill="none" stroke="${color}" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"/>`;
      return stem + balls.map(([x, y, r]) => circle(x, y, r)).join('') + capShort + tie(170, 84);
    }
    case 'mini_braid':
      return braid(120, 174, color, shade, 7, 9, 15) + `<rect x="113" y="230" width="14" height="5" rx="2.5" fill="${PINK}"/>` + capShort;
    default:
      return capShort;
  }
}

// 长发贴在耳后，低束发在面颊前收细。所有发梢避开眼尾和耳饰。
function sideLocks(d: HairDesign, color: string, shade: string): string {
  if (d.length === 'short' || d.length === 'buzz' || d.bangs === 'bowl') return '';
  const tied = d.back === 'low_twin' || d.back === 'side_pony' || d.back === 'bubble_pony'
    || d.back === 'bun' || d.back === 'flower_buns' || d.back === 'cap';
  const tip = d.length === 'long' && !tied ? 208 : 191;
  const lock = tied
    ? 'M106 117 C115 143 101 163 121 184 C111 166 121 141 116 112Z'
    : `M104 110 C91 150 88 174 111 ${tip} Q95 178 101 134 L113 111Z`;
  const shadeEdge = tied
    ? 'M115 123 Q107 164 120 182 Q112 161 116 124Z'
    : `M98 127 Q87 167 111 ${tip} Q97 173 98 127Z`;
  const glint = tied ? 'M111 133 Q108 155 113 165 Q111 154 113 139Z' : 'M97 138 Q92 163 99 178 Q96 163 98 144Z';
  return [0, 1].map(m => `<g transform="translate(${m * 320} 0) scale(${1 - 2 * m} 1)">
    <path d="${lock}" fill="${color}" stroke="${shade}" stroke-width="1.65" stroke-linejoin="round"/>
    <path d="${shadeEdge}" fill="${shade}" opacity=".38"/>
    <path d="${glint}" fill="#FFE6BC" opacity=".27"/>
  </g>`).join('');
}

/** 薄暗面沿发束卷入的方向逐渐收尖。分缝、顺梳和短碎发共用相同的明暗层序。 */
function fringePlanes(style: HairBangs | undefined, side: boolean): string {
  if (side) {
    return style === 'textured' || style === 'side_part'
      ? 'M91 130 Q107 128 118 116 Q106 134 112 148 Q115 134 126 125 Q112 151 125 166 L112 177 Q91 155 91 130Z M139 153 Q140 129 170 108 Q163 120 151 143Z M168 125 Q184 116 189 99 Q188 119 176 129Z M198 92 Q209 118 220 119 L219 138 Q199 128 198 92Z'
      : 'M91 135 Q109 156 139 137 L126 171 L102 174Z M146 134 Q163 126 175 105 Q170 123 159 137Z M176 123 Q188 120 197 103 Q195 118 189 128Z M199 104 Q206 122 216 124 L211 139Z';
  }
  switch (style) {
    case 'side_part':
      return 'M96 132 Q121 117 134 93 Q129 111 118 117 Q157 109 171 88 Q163 113 132 125 L100 145Z M146 128 Q167 113 180 92 Q173 117 160 123Z M187 95 Q204 122 221 121 L211 146 Q191 129 187 95Z';
    case 'textured':
      return 'M95 119 Q112 117 121 96 Q117 119 105 133 L105 148Z M121 124 C143 112 143 101 150 94 Q148 115 128 130Z M142 130 Q162 116 166 99 Q168 111 156 126Z M165 126 Q179 113 183 95 Q184 116 171 128Z M191 95 Q203 118 219 116 L211 153 Q206 123 191 95Z';
    case 'straight':
    case 'asym':
      return 'M102 139 Q124 121 136 94 Q133 119 121 130Z M138 102 Q143 118 151 124 L141 127Z M149 98 Q158 120 166 125 L153 131 Q148 116 149 98Z M169 96 Q178 120 189 123 L181 131 Q170 118 169 96Z M190 95 Q202 121 219 127 L221 144 Q202 134 190 95Z';
    default:
      return 'M96 135 Q120 126 132 101 Q129 119 112 132Z M116 132 Q138 116 145 95 Q141 116 125 130Z M147 96 Q159 117 175 123 L165 132 Q152 121 147 96Z M176 95 Q192 116 219 129 L211 137 Q183 127 176 95Z';
  }
}

// 一条弧面亮带沿着发束断开。峰谷与亮斑错开，缩到衣柜格子时仍有整体光感。
const FRONT_GLOSS = 'M106 109 Q110 98 118 95 L116 101 Q122 94 129 94 L126 99 Q131 97 133 98 Q127 101 123 106 L124 101 Q119 102 113 108 L114 103Z M135 98 Q138 96 141 96 L139 100 Q136 101 135 98Z M151 97 Q154 101 158 99 L158 96 Q160 100 164 99 L166 97 Q169 100 169 104 L162 103 L160 105 L157 102 Q154 104 151 97Z M176 98 Q180 100 182 104 Q177 103 176 98Z M185 96 Q190 97 193 100 L192 95 Q202 96 207 107 L201 103 L202 107 Q196 101 191 102Z';
const PROFILE_GLOSS = 'M103 110 Q110 96 122 95 L118 101 Q125 96 133 97 Q126 100 123 105 L121 102 Q115 103 111 109 L112 105Z M137 96 Q141 94 145 96 L139 100Z M150 97 Q155 94 160 96 L159 94 Q165 95 168 101 Q163 98 161 100 L156 99 L153 102Z M177 97 Q183 96 187 100 L186 96 Q193 98 197 106 Q192 102 188 104 L187 102 L182 103Z';
const SHORT_GLOSS = 'M105 107 Q112 94 128 94 L123 97 Q131 95 135 97 Q128 99 126 103 L124 101 Q116 102 112 107 L113 103Z M140 97 Q149 100 157 96 Q154 101 149 101 L151 103 Q144 103 140 97Z M173 96 Q177 93 179 98 Q177 99 173 96Z M186 92 Q191 93 195 97 L195 94 Q202 97 207 105 Q201 101 197 101 L196 103 Q194 99 190 99Z';
const ROOT_SWIRL = 'M119 90 Q132 75 151 78 Q134 78 119 90Z M168 78 Q190 76 202 94 Q187 80 168 78Z M179 83 Q193 87 198 100 Q190 88 179 83Z M106 126 Q109 99 125 92 Q111 101 106 126Z M209 128 Q205 111 201 108 Q209 115 209 128Z';

/** 投影只落到前额和太阳穴。顶光、柔光带、发丝与下沿暗面共用同一刘海裁片。 */
function fringe(path: string, color: string, shade: string, uid: string, side: boolean, style?: HairBangs): string {
  const forehead = side
    ? 'M129 117 Q150 83 193 96 Q207 107 207 140 Q184 147 143 155Z'
    : 'M110 141 Q109 95 160 94 Q211 95 210 141 Q160 147 110 141Z';
  const short = style === 'textured' || style === 'side_part';
  const gloss = side ? PROFILE_GLOSS : short ? SHORT_GLOSS : FRONT_GLOSS;
  const strands = side
    ? 'M107 122 Q111 91 142 83 Q115 94 107 122Z M149 84 Q160 83 170 88 Q159 85 149 84Z M188 95 Q199 103 202 117 Q197 104 188 95Z'
    : 'M116 114 Q124 88 145 84 Q124 91 116 114Z M155 86 Q155 94 157 99 Q154 96 155 86Z M181 87 Q200 96 202 113 Q197 96 181 87Z';
  const sweep = side
    ? 'M93 146 Q99 122 123 113 Q99 128 93 146Z M108 153 Q110 141 125 131 Q112 144 108 153Z M148 114 Q151 97 170 87 Q154 100 148 114Z'
    : short ? 'M113 109 Q125 113 142 93 Q135 109 113 109Z M141 113 Q156 104 160 91 Q159 103 141 113Z M176 106 Q181 92 178 83 Q185 93 176 106Z M194 99 Q203 106 205 117 Q200 106 194 99Z'
      : 'M111 124 Q114 105 127 96 Q117 106 111 124Z M137 114 Q142 98 145 93 Q142 101 137 114Z M165 87 Q166 98 173 111 Q165 100 165 87Z M184 95 Q191 114 205 124 Q190 116 184 95Z';
  return `<defs><clipPath id="locks_${uid}"><path d="${path}"/></clipPath>
    <clipPath id="fringeShadow_${uid}"><path d="${forehead}"/></clipPath></defs>
    <g clip-path="url(#fringeShadow_${uid})"><path d="${path}" transform="translate(0 4)" fill="#B15B46" opacity=".21"/></g>
    <path d="${path}" fill="${color}" stroke="${shade}" stroke-width="1.9" stroke-linejoin="round"/>
    <path d="${path}" fill="url(#hairSheen_${uid})"/>
    <g clip-path="url(#locks_${uid})">
      <path d="${fringePlanes(style, side)}" fill="${shade}" opacity=".31"/>
      <path d="${ROOT_SWIRL}" fill="${shade}" opacity=".54"/>
      <path d="${sweep}" fill="${shade}" opacity=".46"/>
      <path d="${gloss}" fill="#FFE0B3" opacity="${short ? .27 : .37}"/>
      <path d="${strands}" fill="#FFF1D0" opacity=".29"/></g>`;
}

/** 后脑勺只接发顶和暗面，长发下沿保持开放，顺着原后发延伸到肩前。 */
export function hairNapeArt(d: HairDesign | undefined, color: string, shade: string, uid: string): string {
  const cropped = d?.length === 'short' || d?.length === 'buzz' || d?.back === 'cap' || d?.back === 'cap_layered';
  const pinned = d?.back === 'bun' || d?.back === 'side_pony' || d?.back === 'flower_buns' || d?.back === 'bubble_pony';
  const swept = d?.bangs === 'textured' || d?.bangs === 'side_part';
  const tied = d?.back === 'low_twin';
  const crown = cropped && swept ? (d.bangs === 'textured' ? TEXTURED_TOP : PARTED_TOP)
    : cropped || tied || pinned ? 'M100 142 C93 100 120 67 160 71 C197 66 226 95 220 142'
      : d?.length === 'long' ? 'M96 128 C95 88 123 65 160 69 C198 66 224 89 224 128'
        : 'M98 126 C98 88 123 65 160 69 C198 66 222 89 222 126';
  const nape = pinned
    ? ' C209 196 111 196 100 142Z'
    : cropped && !swept ? ' Q216 156 208 161 L209 157 Q206 170 187 177 L190 173 Q176 184 155 184 L159 180 Q139 182 124 170 L125 174 Q110 168 109 156 L108 160 Q102 154 100 142Z'
    : cropped ? ' Q208 150 215 157 Q211 157 208 155 Q207 168 197 173 L200 167 Q191 180 178 182 L181 178 Q172 184 158 185 L162 181 Q147 184 135 176 L138 181 Q122 175 116 163 L116 169 Q109 163 108 153 Q104 156 101 156 Q106 151 105 145Z'
    : '';
  const lower = tied
    ? ' Q205 153 198 153 Q211 155 212 164 Q189 162 160 180 Q128 162 107 164 L117 154 Q108 154 100 142Z'
    : ' Q218 143 204 157 Q209 151 203 141 Q198 168 181 175 Q189 164 185 148 Q176 173 161 178 Q165 173 160 163 Q148 178 132 173 Q142 167 143 153 Q127 176 119 164 Q121 162 119 147 Q113 158 112 155Z';
  const light = cropped ? SHORT_GLOSS : FRONT_GLOSS;
  const flow = tied
    ? 'M153 94 Q160 124 112 157 Q145 144 157 119 Q153 143 110 166 Q150 153 161 134 Q169 157 204 166 Q177 152 172 136 Q186 151 210 156 Q166 130 167 94 Q162 126 155 131 Q159 110 153 94Z'
    : cropped
      ? 'M107 128 Q113 151 125 156 Q116 154 113 149 Q120 165 130 172 Q106 160 107 128Z M126 123 Q130 151 151 160 Q141 160 134 154 Q138 165 151 176 Q123 164 126 123Z M151 129 Q159 152 178 155 Q168 145 172 129 Q179 147 192 150 Q185 167 170 172 Q176 165 176 161 Q155 158 151 129Z M206 128 Q206 148 189 164 Q199 160 202 156 L200 164 Q215 150 206 128Z'
      : 'M110 135 Q112 153 119 164 Q107 154 110 135Z M136 110 Q122 146 127 167 Q117 145 136 110Z M160 127 Q161 162 148 178 Q156 159 160 127Z M176 113 Q192 142 181 173 Q186 149 176 113Z M201 123 Q215 151 199 164 Q210 149 201 123Z';
  const strands = tied
    ? 'M122 107 Q121 123 108 141 Q129 122 122 107Z M194 99 Q197 124 212 136 Q193 125 194 99Z M160 84 Q165 100 160 137 Q159 123 160 84Z M158 151 Q141 165 118 166 Q139 169 158 151Z M166 153 Q180 166 199 167 Q182 168 166 153Z'
    : 'M117 96 Q102 131 117 155 Q106 126 117 96Z M136 87 Q113 117 122 137 Q117 119 136 87Z M163 83 Q137 108 143 143 Q142 109 163 83Z M171 90 Q186 105 183 132 Q179 102 171 90Z M192 103 Q212 134 202 151 Q209 134 192 103Z';
  const blend = d?.back === 'bowl_rim' ? ' Q218 191 160 193 Q102 191 98 126Z' : ' Q208 154 160 148 Q117 155 98 126Z';
  const art = `<path d="${crown}${nape || blend}" fill="${color}"/>
    <path d="${crown}${nape}" fill="none" stroke="${shade}" stroke-width="2.05" stroke-linejoin="round" stroke-linecap="round"/>
    <path d="${crown}${nape || lower}" fill="url(#hairSheen_${uid})" opacity="${cropped ? 1 : .63}"/>
    <path d="${flow}" fill="${shade}" opacity=".3"/>
    <path d="${ROOT_SWIRL} ${strands}" fill="${shade}" opacity=".49"/>
    <path d="${light}" fill="#FFE0B3" opacity=".31"/>
    <path d="M112 120 Q118 91 143 84 Q119 94 112 120Z M176 86 Q201 95 204 122 Q202 98 176 86Z M169 100 Q175 106 173 122 Q172 107 169 100Z" fill="#FFF4CC" opacity=".34"/>`;
  return cropped && swept ? `<g transform="translate(160 134) scale(-1.04 1.08) translate(-157 -134)">${art}</g>` : art;
}

/** 旧发型直接传前发轮廓，新款由特征表取轮廓与鬓发。 */
export function hairFrontArt(d: HairDesign | string, color: string, shade: string, uid: string): string {
  const bangs = typeof d === 'string' ? d : BANGS[d.bangs];
  const locks = typeof d === 'string' ? '' : sideLocks(d, color, shade);
  return `<g class="layer-front-hair">${faceHairVolume(locks + fringe(bangs, color, shade, uid, false, typeof d === 'string' ? undefined : d.bangs))}</g>`;
}

// ───────────────────── 侧面 ─────────────────────

const SIDE_LONG = 'M148 78 C92 84 78 168 92 254 C112 268 148 258 158 228 L162 126 Z';
const SIDE_BOB = 'M112 96 C84 108 76 160 88 206 C100 226 132 226 146 210 L152 120 Z';

/** 旧发型（不在 24 款 HairDesign 表内）的侧视后发：与各自正/背面基础轮廓一致，复用 cap/ponyTuft/braid 公共画法 */
function legacySideBackArt(style: string, color: string, shade: string): string | undefined {
  const o = `fill="${color}" stroke="${shade}" stroke-width="2.5"`;
  const short = `<ellipse cx="144" cy="128" rx="54" ry="49" ${o}/>`;
  switch (style) {
    case 'short_curls':
    case 'boy_curly':
      // 短卷沿用现有卷度后发分支（与 tight_curls 同一套卷凸结构）
      return hairSideBackArt({ back: 'cap_curly' }, color, shade);
    case 'boy_cap':
    case 'cat_ears':
      // 这两款正/背面是椭圆短发盖而非长披发，侧视同步用短发盖（帽子/猫耳在头顶层）
      return short;
    case 'twin':
      // 与 low_twin 侧视同一画法：短发盖 + 颈后马尾束
      return short + ponyTuft(color, shade, true);
    case 'side_pony':
      return short + ponyTuft(color, shade, true, false, 'translate(108 162) scale(1.16 1)');
    case 'pony':
      // 高马尾：脑后偏上扎起、向后下方垂坠甩出的马尾束（粉圈在头顶层）
      return short + ponyTuft(color, shade, true, false, 'translate(114 120) scale(1.65 1.95)');
    case 'buns':
      return short;
    case 'braids':
      // 与正背同层序：辫在下层只露出椭圆发盖外的节，辫尾配原款粉色发绳
      return braid(104, 166, color, shade) + `<rect x="95" y="248" width="18" height="6" rx="3" fill="${PINK}"/>` + short;
    default:
      return undefined;
  }
}

/** 侧面（面朝 +X）：身体后面的头发，画在身体之前 */
export function hairSideBackArt(d: Pick<HairDesign, 'back'>, color: string, shade: string, legacyStyle?: string): string {
  const o = `fill="${color}" stroke="${shade}" stroke-width="2.5"`;
  const path = (dd: string): string => `<path d="${dd}" ${o}/>`;
  const ellipse = (cx: number, cy: number, rx: number, ry: number): string => `<ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" ${o}/>`;
  const circle = (cx: number, cy: number, r: number): string => `<circle cx="${cx}" cy="${cy}" r="${r}" ${o}/>`;
  const short = ellipse(144, 128, 54, 49);
  const bumps = (pts: readonly (readonly [number, number])[], r: number): string => pts.map(([x, y]) => circle(x, y, r)).join('');

  if (legacyStyle !== undefined) {
    const legacy = legacySideBackArt(legacyStyle, color, shade);
    if (legacy !== undefined) return legacy;
  }

  switch (d.back) {
    case 'cap':
    case 'cap_fade':
      return d.back === 'cap_fade' ? ellipse(144, 128, 50, 47) : short;
    case 'cap_spiky':
      return [116, 140, 164, 186].map((x) => { const y = 130 - 52 * Math.sqrt(Math.max(0, 1 - ((x - 144) / 54) ** 2)); return `<path d="M${x - 8} ${(y + 9).toFixed(1)} Q${x} ${(y - 16).toFixed(1)} ${x + 8} ${(y + 9).toFixed(1)} Z" ${o}/>`; }).join('') + short;
    case 'cap_fluffy':
      return short;
    case 'cap_curly':
      return bumps([[100, 112], [108, 92], [126, 80], [146, 76], [166, 82], [184, 96], [192, 116], [102, 150], [190, 150]], 12) + ellipse(144, 130, 52, 50);
    case 'cap_layered':
      return path('M110 150 Q102 184 116 200 Q126 186 124 152 Z') + bumps([[126, 82], [150, 74], [174, 84]], 7) + short;
    case 'bowl_rim':
      return path('M108 100 C84 112 76 160 88 204 C100 222 134 222 148 206 L152 118 Z');
    case 'bob_wavy':
      return path(SIDE_BOB) + bumps([[94, 206], [112, 218], [132, 216]], 8);
    case 'angled_bob':
      return path('M112 96 C86 121 96 149 81 182 Q85 181 89 177 Q86 191 101 196 Q99 193 100 189 Q120 204 151 190 L154 118 Z');
    case 'bun':
    case 'flower_buns':
      return path('M116 100 C90 110 82 156 92 192 C102 210 130 210 144 196 L150 120 Z');
    case 'mini_braid':
      return braid(116, 176, color, shade, 7, 9, 15) + short;
    case 'low_twin':
      return short + ponyTuft(color, shade, true);
    case 'side_pony':
      // 高侧马尾：正背马尾轮廓水平镜像挂在脑后，发盖盖发根只露外侧弧束；粉色发圈在头顶层
      return path('M114 98 C62 84 38 130 50 190 C56 222 72 248 86 248 C72 202 74 150 116 120 Z') + short;
    case 'braids':
    case 'bow_braids':
      // 与正背同层序：辫在椭圆发盖下层，只露发盖外的辫节与辫尾粉绳（侧视不再叠大蝴蝶结）
      return braid(104, 166, color, shade) + `<rect x="95" y="248" width="18" height="6" rx="3" fill="${PINK}"/>` + short;
    case 'bubble_pony':
      // 后发椭圆在下，加密球串与发芯在上，球串连续不断缝
      const bubbles = [[122, 96, 14], [108, 114, 14], [99, 136, 13], [95, 160, 12], [94, 182, 11]];
      return ellipse(144, 130, 54, 52)
        + `<path d="M${bubbles.map(([x, y]) => `${x} ${y}`).join(' L')}" fill="none" stroke="${color}" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"/>`
        + bubbles.map(([x, y, r]) => circle(x, y, r)).join('');
    case 'wavy_long':
      return path('M146 74 Q89 74 92 143 C98 200 54 218 78 247 Q73 229 90 217 Q71 253 107 272 L105 263 Q122 281 148 266 Q178 238 147 174 L154 104 Z')
        + `<path d="M99 149 Q115 184 88 217 Q106 189 99 149 M123 163 Q128 210 112 239 Q119 218 121 200 Q113 253 148 260 L142 267 Q92 266 123 163Z M106 263 Q85 244 111 208 Q96 239 106 263" fill="${shade}" opacity=".36"/>`;
    case 'layered_long':
      return path(SIDE_LONG) + `<path d="M110 150 C104 200 106 244 112 262 M130 160 C126 206 128 246 136 260" fill="none" stroke="${shade}" stroke-width="1.6" opacity=".35"/><path d="M116 200 L117.4 203.6 L121 205 L117.4 206.4 L116 210 L114.6 206.4 L111 205 L114.6 203.6 Z" fill="#FFFFFF" opacity=".85"/>`;
    default:
      return path(SIDE_LONG);
  }
}

/** 棒球帽正面帽片（与 wardrobe.ts newHairBack('boy_cap') 同一组轮廓与配色），画在头顶层不被后发盖 */
export function boyCapHatFrontBackArt(): string {
  return '<path d="M104 114 C106 66, 214 66, 216 114 Z" fill="#38BDF8" stroke="#0369A1" stroke-width="2.6"/>'
    + '<path d="M100 112 Q160 98 228 112 Q220 124 160 118 Q106 120 100 112 Z" fill="#0EA5E9" stroke="#0369A1" stroke-width="2.2"/>';
}

/** 棒球帽背面帽片：帽冠后视圆顶＋帽后调节带线（帽舌朝前，背面不画横帽檐） */
export function boyCapHatBackArt(): string {
  return '<path d="M102 118 C104 64, 216 64, 218 118 Q160 128 102 118 Z" fill="#38BDF8" stroke="#0369A1" stroke-width="2.6"/>'
    + '<path d="M136 118 Q160 123 184 118" fill="none" stroke="#0369A1" stroke-width="2" stroke-linecap="round"/>';
}

/** 猫耳正/背面（与 wardrobe.ts newHairBack('cat_ears') 同一组轮廓，供背面顶层补画不被后发盖） */
export function catEarsBackTopArt(color: string, shade: string): string {
  const o = `fill="${color}" stroke="${shade}" stroke-width="2.5"`;
  return `<path d="M96 96 L84 52 L126 76 Z" ${o}/><path d="M224 96 L236 52 L194 76 Z" ${o}/>`
    + '<path d="M99 88 L93 64 L118 78 Z" fill="#F9A8D4"/><path d="M221 88 L227 64 L202 78 Z" fill="#F9A8D4"/>';
}

/** 侧面猫耳（面朝 +X）：远耳略靠后小一点、近耳靠前，耳基压在刘海下发根处 */
function catEarsSideArt(color: string, shade: string): string {
  const o = `fill="${color}" stroke="${shade}" stroke-width="2.5" stroke-linejoin="round"`;
  return `<path d="M118 92 L124 50 L158 78 Z" ${o}/><path d="M124 84 L128 62 L146 76 Z" fill="#F9A8D4"/>`
    + `<path d="M166 86 L186 46 L206 88 Z" ${o}/><path d="M173 82 L186 58 L198 84 Z" fill="#F9A8D4"/>`;
}

/** 侧面棒球帽帽片（面朝 +X，帽舌朝前 +X 伸出；同 boy_cap 蓝配色） */
function boyCapHatSideArt(): string {
  return '<path d="M96 122 C98 58, 204 58, 206 120 Q160 126 96 122 Z" fill="#38BDF8" stroke="#0369A1" stroke-width="2.6"/>'
    + '<path d="M196 114 Q236 108 246 120 Q230 130 194 124 Z" fill="#0EA5E9" stroke="#0369A1" stroke-width="2.2"/>';
}

/** 侧面：发顶和鬓角（画在 rig-head 里，随头部起伏）；发辫环、丸子这类戴在头顶的造型也在这里 */
export function hairSideTopArt(d: HairDesign | undefined, color: string, shade: string, uid: string, legacyStyle?: string): string {
  const o = `fill="${color}" stroke="${shade}" stroke-width="2.5"`;
  const style = d?.bangs ?? 'side_sweep';
  const base = fringe(SIDE_BANGS[style], color, shade, uid, true, style);
  if (legacyStyle !== undefined) {
    if (!d) {
      switch (legacyStyle) {
        case 'boy_cap':
          return base + boyCapHatSideArt();
        case 'cat_ears':
          return catEarsSideArt(color, shade) + base;
        case 'buns':
          return `<circle cx="124" cy="76" r="18" ${o}/><circle cx="150" cy="70" r="20" ${o}/>`
            + '<path d="M110 70 Q118 60 128 66 M136 62 Q146 52 158 58" fill="none" stroke="rgba(255,255,255,0.6)" stroke-width="3" stroke-linecap="round"/>'
            + base;
        case 'pony':
          return `${base}<circle cx="112" cy="125" r="7.5" fill="${PINK}" stroke="#FFFFFF" stroke-width="2"/>`;
        default:
          break;
      }
    } else if (d.back === 'side_pony') {
      return `${base}<circle cx="106" cy="100" r="7.5" fill="${PINK}" stroke="#FFFFFF" stroke-width="2"/>`;
    }
  }
  if (!d) return base;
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
