/**
 * 55 号 §5.13：16 款头饰的款式表和三向美术（帽子、发箍、发夹、王冠、耳罩、派对帽共用 crown 槽）。
 *
 * 头饰画在头发之后：帽子盖住发顶，下面的刘海和后发照常露出来（遮挡靠真实的绘制顺序，不裁头发）。
 * 正 / 背 / 侧三个视角各有一副图：棒球帽侧面有朝前的帽檐、背面是帽扣带，王冠背面只剩一圈细边。
 *
 * 画布 320×400：正 / 背面头心约 (160, 134)、发顶 y≈68、头侧 x≈100 / 220；侧面（面朝 +X）发顶 (160, 66)、前额 x≈212。
 */
export type HeadwearKind = 'cap' | 'bucket' | 'beret' | 'beanie' | 'sunhat' | 'visor' | 'headband' | 'clip' | 'tiara' | 'earmuffs' | 'party_hat';
export type HeadwearMotif = 'none' | 'star' | 'rainbow' | 'bow' | 'flower' | 'moon' | 'butterfly' | 'crystal';
/** 头饰的穿搭风格标签（衣服的 OutfitTag 里适合配饰的那几个） */
export type HeadwearTag = 'everyday' | 'sport' | 'party' | 'princess' | 'rainy' | 'school' | 'explorer';

export interface HeadwearDesign {
  /** 物品 ID（crown_baseball） */
  readonly geometryId: string;
  readonly en: string;
  readonly zh: string;
  readonly kind: HeadwearKind;
  readonly motif: HeadwearMotif;
  /** 发箍 / 发夹 / 耳罩 8 币，帽子和王冠 12 币 */
  readonly price: number;
  readonly recommendedFor: readonly ('boy' | 'girl')[];
  readonly outfitTags: readonly HeadwearTag[];
}

/**
 * 款式表只定形状、图案、价格和标签；颜色全部来自 55 号的配色表（目录生成器按 8 套配色展开，
 * 首配色 P01 的物品颜色由 getGarmentSpec 从配色表取），所以这里不单独写颜色。
 */
const hw = (
  geometryId: string, en: string, zh: string, kind: HeadwearKind, motif: HeadwearMotif, price: number,
  outfitTags: readonly HeadwearTag[],
): HeadwearDesign => ({ geometryId, en, zh, kind, motif, price, recommendedFor: ['boy', 'girl'], outfitTags });

/** 5.13 头饰 16 */
export const HEADWEAR_DESIGNS: readonly HeadwearDesign[] = [
  hw('crown_baseball', 'Baseball cap', '棒球帽', 'cap', 'none', 12, ['sport', 'everyday']),
  hw('crown_bucket', 'Bucket hat', '渔夫帽', 'bucket', 'none', 12, ['explorer', 'everyday']),
  hw('crown_beret', 'Beret', '贝雷帽', 'beret', 'none', 12, ['school', 'everyday']),
  hw('crown_beanie', 'Beanie', '毛线帽', 'beanie', 'none', 12, ['rainy', 'everyday']),
  hw('crown_sunhat', 'Sun hat', '遮阳帽', 'sunhat', 'none', 12, ['everyday']),
  hw('crown_visor', 'Visor', '运动遮阳帽', 'visor', 'none', 12, ['sport']),
  hw('crown_headband_star', 'Star headband', '星星发箍', 'headband', 'star', 8, ['everyday', 'party']),
  hw('crown_headband_rainbow', 'Rainbow headband', '彩虹发箍', 'headband', 'rainbow', 8, ['party']),
  hw('crown_headband_bow', 'Bow headband', '蝴蝶结发箍', 'headband', 'bow', 8, ['party', 'school']),
  hw('crown_clip_flower', 'Flower clip', '花朵发夹', 'clip', 'flower', 8, ['everyday', 'party']),
  hw('crown_clip_moon', 'Moon clip', '月亮发夹', 'clip', 'moon', 8, ['party', 'everyday']),
  hw('crown_clip_butterfly', 'Butterfly clip', '蝴蝶发夹', 'clip', 'butterfly', 8, ['everyday', 'party']),
  hw('crown_tiara_crystal', 'Crystal tiara', '水晶王冠', 'tiara', 'crystal', 12, ['princess', 'party']),
  hw('crown_tiara_flower', 'Flower tiara', '花冠', 'tiara', 'flower', 12, ['princess', 'party']),
  hw('crown_earmuffs', 'Earmuffs', '彩色耳罩', 'earmuffs', 'none', 8, ['rainy', 'everyday']),
  hw('crown_party_hat', 'Party hat', '派对帽', 'party_hat', 'none', 12, ['party']),
];

const HEADWEAR_BY_ID: ReadonlyMap<string, HeadwearDesign> = new Map(HEADWEAR_DESIGNS.map((d) => [d.geometryId, d]));

export function headwearDesignOf(id: string | null | undefined): HeadwearDesign | undefined {
  return id ? HEADWEAR_BY_ID.get(id) : undefined;
}

/** Pass the catalog's geometryId for colored designs, or the ID for standalone art. */
export function isHairClip(id: string): boolean {
  return headwearDesignOf(id)?.kind === 'clip' || id.endsWith('_clip');
}

export type HeadwearView = 'front' | 'back' | 'side';

const GOLD = '#FDE047';
const GOLD_DARK = '#B45309';
const RAINBOW = ['#F87171', '#FBBF24', '#34D399', '#60A5FA', '#A78BFA'] as const;

const f1 = (v: number): string => (Math.round(v * 10) / 10).toString();
const at = (x: number, y: number, s: number, inner: string): string => `<g transform="translate(${f1(x)} ${f1(y)}) scale(${f1(s)})">${inner}</g>`;

/**
 * 以原点为中心的小图案。accent = 图案的主色，shade = 描边（都来自这一件头饰的配色，所以同一款的 8 种配色连图案也各不相同；
 * 金色只在星星、花心和蝴蝶结这些本来就是金色的地方用）。
 */
function motifArt(motif: HeadwearMotif, accent: string, shade: string): string {
  switch (motif) {
    case 'star':
      return `<path d="M0 -12L5 -5L12 -4L6.6 1.8L8.4 10L0 5.4L-8.4 10L-6.6 1.8L-12 -4L-5 -5Z" fill="${GOLD}" stroke="${shade}" stroke-width="1.2" stroke-linejoin="round"/>`;
    case 'rainbow':
      return RAINBOW.map((color, i) => `<path d="M${-14 + i * 1.6} ${6 - i * 2.4} Q0 ${-14 + i * 2.8} ${14 - i * 1.6} ${6 - i * 2.4}" fill="none" stroke="${color}" stroke-width="2.6" stroke-linecap="round"/>`).join('');
    case 'bow':
      return `<path d="M0 0 C-6 -9, -16 -7, -14 1 C-13 6, -5 5, 0 0 Z M0 0 C6 -9, 16 -7, 14 1 C13 6, 5 5, 0 0 Z" fill="${accent}" stroke="${shade}" stroke-width="1.4" stroke-linejoin="round"/><circle r="3" fill="${GOLD}"/>`;
    case 'flower':
      return [0, 72, 144, 216, 288].map((deg) => `<circle cx="${f1(Math.cos((deg * Math.PI) / 180) * 6.4)}" cy="${f1(Math.sin((deg * Math.PI) / 180) * 6.4)}" r="5.2" fill="${accent}" stroke="${shade}" stroke-width="0.9"/>`).join('') + `<circle r="3.6" fill="${GOLD}"/>`;
    case 'moon':
      return `<path d="M0 -11 A11 11 0 1 0 0 11 A8.2 8.2 0 1 1 0 -11 Z" fill="${GOLD}" stroke="${shade}" stroke-width="1.2"/><path d="M9 -9 L10 -6 L13 -5 L10 -4 L9 -1 L8 -4 L5 -5 L8 -6 Z" fill="${accent}" stroke="${shade}" stroke-width="0.8"/>`;
    case 'butterfly':
      return `<ellipse cx="-7" cy="-4" rx="7" ry="6" transform="rotate(-24 -7 -4)" fill="${accent}" stroke="${shade}" stroke-width="1.2"/><ellipse cx="7" cy="-4" rx="7" ry="6" transform="rotate(24 7 -4)" fill="${accent}" stroke="${shade}" stroke-width="1.2"/><ellipse cx="-5.6" cy="5" rx="4.6" ry="4" fill="${GOLD}" stroke="${shade}" stroke-width="1"/><ellipse cx="5.6" cy="5" rx="4.6" ry="4" fill="${GOLD}" stroke="${shade}" stroke-width="1"/><rect x="-1.4" y="-7" width="2.8" height="14" rx="1.4" fill="#4A1D42"/>`;
    case 'crystal':
      return `<path d="M0 -12L5 -3L0 6L-5 -3Z" fill="${accent}" stroke="${shade}" stroke-width="1.4" stroke-linejoin="round"/><path d="M0 -12L5 -3L0 6L1.4 -3.6Z" fill="#FFFFFF" opacity=".5"/>`;
    default:
      return '';
  }
}

/**
 * 一件头饰在某个视角的图（画布坐标）。
 * color = 帽身主色，accent = 帽带 / 帽檐 / 图案色，shade = 描边和暗部。
 */
export function headwearArt(d: HeadwearDesign, view: HeadwearView, color: string, accent: string, shade: string): string {
  const o = `fill="${color}" stroke="${shade}" stroke-width="2.4" stroke-linejoin="round"`;
  const ao = `fill="${accent}" stroke="${shade}" stroke-width="1.8" stroke-linejoin="round"`;
  const line = (dd: string, stroke: string, width: number, extra = ''): string => `<path d="${dd}" fill="none" stroke="${stroke}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"${extra}/>`;
  const side = view === 'side';
  const back = view === 'back';
  let art = '';

  switch (d.kind) {
    case 'cap': {
      // 棒球帽：帽体 + 朝前的帽檐；背面是帽扣带，侧面帽檐朝前（+X）
      if (side) {
        art = `<path d="M104 112 C104 64, 206 60, 214 112 Q160 100, 104 112 Z" ${o}/>`
          + `<path d="M150 104 L224 108 Q232 114, 224 122 L152 116 Z" ${ao}/>`
          + line('M160 70 Q160 90 158 104', shade, 1.6) + `<circle cx="160" cy="64" r="3.4" fill="${accent}"/>`;
      } else {
        art = `<path d="M104 116 C104 66, 216 66, 216 116 Q160 104, 104 116 Z" ${o}/>`
          + (back
            ? line('M112 110 Q160 121 208 110', shade, 1.6) + `<path d="M150 113 Q160 118 170 113 L170 120 Q160 125 150 120 Z" ${ao}/>`
            : `<path d="M102 115 Q160 100, 218 115 L228 123 Q160 110, 92 123 Z" ${ao}/>`)
          + line('M160 68 Q160 88 160 104', shade, 1.6) + `<circle cx="160" cy="66" r="3.4" fill="${accent}"/>`;
      }
      break;
    }
    case 'bucket': {
      // 渔夫帽：平顶 + 一圈往下斜的大帽檐
      art = side
        ? `<path d="M106 110 C106 70, 212 68, 216 110 Z" ${o}/><path d="M82 110 Q162 98, 240 110 L242 122 Q162 136, 80 122 Z" ${ao}/>${line('M108 96 Q164 88, 214 96', shade, 1.4)}`
        : `<path d="M110 108 C110 68, 210 68, 210 108 Z" ${o}/><path d="M84 108 Q160 94, 236 108 L238 120 Q160 136, 82 120 Z" ${ao}/>${line('M112 94 Q160 86, 208 94', shade, 1.4)}`;
      break;
    }
    case 'beret': {
      // 贝雷帽：歪向一侧的软帽 + 小帽蒂
      art = side
        ? `<path d="M104 110 C100 74, 150 56, 198 64 C226 70, 230 98, 212 112 Q160 98, 104 110 Z" ${o}/><circle cx="186" cy="60" r="4" ${ao}/>${line('M118 92 Q160 76, 204 86', shade, 1.4, ' opacity=".6"')}`
        : `<path d="M100 106 C96 70, 150 52, 198 64 C228 72, 232 100, 212 112 Q160 98, 104 112 Z" ${o}/><circle cx="196" cy="58" r="4" ${ao}/>${line('M116 90 Q160 74, 206 86', shade, 1.4, ' opacity=".6"')}`;
      break;
    }
    case 'beanie': {
      // 毛线帽：翻边帽带 + 罗纹 + 绒球
      art = `<circle cx="160" cy="58" r="9" fill="${accent}" stroke="${shade}" stroke-width="2"/>`
        + `<path d="M102 110 C102 62, 218 62, 218 110 Q160 98, 102 110 Z" ${o}/>`
        + `<path d="M102 110 Q160 98, 218 110 L218 124 Q160 112, 102 124 Z" ${ao}/>`
        + `<path d="M116 106 V120 M132 104 V118 M148 103 V116 M164 103 V116 M180 104 V118 M196 106 V120" fill="none" stroke="${shade}" stroke-width="1.2" opacity=".55"/>`;
      break;
    }
    case 'sunhat': {
      // 遮阳帽：宽宽的平帽檐 + 丝带
      art = `<path d="M112 108 C112 68, 208 68, 208 108 Z" ${o}/>`
        + (side ? `<ellipse cx="162" cy="110" rx="82" ry="15" ${ao}/>` : `<ellipse cx="160" cy="110" rx="84" ry="15" ${ao}/>`)
        + `<path d="M112 104 Q160 94, 208 104 L208 96 Q160 86, 112 96 Z" fill="${accent}" stroke="${shade}" stroke-width="1.6"/>`;
      break;
    }
    case 'visor': {
      // 运动遮阳帽：一圈额带（主色）+ 朝前的帽檐（辅色），头顶露出来
      art = side
        ? `<path d="M108 106 C120 96, 180 92, 212 104 L216 96 C190 84, 126 86, 104 98 Z" ${o}/><path d="M146 102 L228 108 Q236 114, 228 122 L148 114 Z" ${ao}/>`
        : `<path d="M104 108 C104 92, 216 92, 216 108 L216 98 C216 82, 104 82, 104 98 Z" ${o}/>` + (back ? '' : `<path d="M102 108 Q160 96, 218 108 L228 116 Q160 104, 92 116 Z" ${ao}/>`);
      break;
    }
    case 'headband': {
      // 发箍：贴着头顶的一道弧（主色）+ 正中的图案（背面只看到弧）
      art = side
        ? `<path d="M108 122 C108 74, 200 68, 214 118 L204 116 C194 78, 118 84, 118 120 Z" ${o}/>`
        : `<path d="M100 122 C100 70, 220 70, 220 122 L210 120 C210 80, 110 80, 110 120 Z" ${o}/>`;
      if (!back) art += at(side ? 176 : 160, side ? 82 : 76, 1, motifArt(d.motif, accent, shade));
      break;
    }
    case 'clip': {
      // 发夹：别在头发一侧的一根夹身（主色，带一圈深色边）+ 小图案（背面看不见）
      if (!back) {
        const bar = side ? 'M176 92 L204 104' : 'M186 90 L210 104';
        art = line(bar, shade, 5.4) + line(bar, color, 3.2) + at(side ? 190 : 198, side ? 96 : 97, 1, motifArt(d.motif, accent, shade));
      }
      break;
    }
    case 'tiara': {
      // 王冠 / 花冠：正面立在发顶前缘，侧面只看到前半段，背面是一道细边
      if (d.motif === 'flower') {
        // 花冠：绿枝上一朵主色、一朵辅色交替的小花
        const blooms = (xs: readonly number[], y: (x: number) => number): string => xs.map((x, i) => at(x, y(x), i === Math.floor(xs.length / 2) ? 1 : 0.8, motifArt('flower', i % 2 ? color : accent, shade))).join('');
        art = side
          ? `<path d="M116 106 Q160 84, 208 104" fill="none" stroke="#22C55E" stroke-width="3.4"/>` + blooms([134, 160, 186, 206], (x) => 104 - Math.abs(x - 162) * 0.24)
          : back ? `<path d="M120 108 Q160 94, 200 108" fill="none" stroke="#22C55E" stroke-width="3.4"/>`
            : `<path d="M112 110 Q160 90, 208 110" fill="none" stroke="#22C55E" stroke-width="3.4"/>` + blooms([120, 140, 160, 180, 200], (x) => 108 - Math.abs(x - 160) * 0.26);
      } else {
        // 水晶王冠：冠环是主色，立着的水晶是辅色
        const band = `fill="${color}" stroke="${shade}" stroke-width="2.2" stroke-linejoin="round"`;
        const edge = `fill="${color}" stroke="${shade}" stroke-width="1.8" stroke-linejoin="round"`;
        const gem = (x: number, y: number, s: number): string => at(x, y, s, motifArt('crystal', accent, shade));
        art = side
          ? `<path d="M136 108 L146 78 L160 96 L176 66 L190 96 L204 82 L210 106 Q176 92, 136 108 Z" ${band}/>` + gem(176, 92, 0.9)
          : back ? `<path d="M118 108 Q160 94, 202 108 L202 102 Q160 88, 118 102 Z" ${edge}/>`
            : `<path d="M114 104 L122 72 L138 90 L160 56 L182 90 L198 72 L206 104 Q160 88, 114 104 Z" ${band}/>` + gem(160, 84, 1.1) + gem(126, 88, 0.6) + gem(194, 88, 0.6);
      }
      break;
    }
    case 'earmuffs': {
      // 耳罩：跨过头顶的一道箍 + 两只捂住耳朵的罩子
      art = side
        ? `<path d="M128 148 C128 92, 196 92, 196 148" fill="none" stroke="${color}" stroke-width="5"/>` + `<ellipse cx="130" cy="152" rx="13" ry="16" ${o}/>` + `<ellipse cx="130" cy="152" rx="7" ry="10" fill="${accent}"/>`
        : `<path d="M96 150 C96 86, 224 86, 224 150" fill="none" stroke="${color}" stroke-width="5"/>`
          + `<ellipse cx="96" cy="150" rx="13" ry="16" ${o}/><ellipse cx="224" cy="150" rx="13" ry="16" ${o}/>`
          + `<ellipse cx="96" cy="150" rx="7" ry="10" fill="${accent}"/><ellipse cx="224" cy="150" rx="7" ry="10" fill="${accent}"/>`;
      break;
    }
    case 'party_hat': {
      // 派对帽：条纹锥形帽 + 顶上的绒球
      art = `<path d="M160 26 L190 106 Q160 94, 130 106 Z" ${o}/>`
        + `<path d="M142 76 Q160 68, 178 76 L184 92 Q160 82, 136 92 Z" fill="${accent}"/>`
        + `<circle cx="160" cy="26" r="6" fill="${GOLD}" stroke="${GOLD_DARK}" stroke-width="1.4"/>`;
      break;
    }
    default:
      break;
  }
  return art;
}

/**
 * 头饰图标取景（画布坐标）：正面视角下每一类头饰实际占的那一块 [中心 x, 中心 y, 宽, 高]。
 * 图标按这块取景缩放，发夹、发箍这些细小的款才不会缩成一个小点。
 */
const ICON_WINDOW: Record<HeadwearKind, readonly [number, number, number, number]> = {
  cap: [160, 95, 140, 64],
  bucket: [160, 102, 158, 70],
  beret: [164, 82, 138, 62],
  beanie: [160, 87, 118, 77],
  sunhat: [160, 97, 170, 59],
  visor: [160, 102, 138, 42],
  headband: [160, 93, 122, 60],
  clip: [198, 97, 36, 36],
  tiara: [160, 86, 96, 52],
  earmuffs: [160, 126, 156, 82],
  party_hat: [160, 63, 62, 88],
};

/** 60×60 的头饰图标：戴在头上的那一副（正面视角），按这一类的实际占位取景放大到铺满图标 */
export function headwearIconArt(d: HeadwearDesign, color: string, accent: string, shade: string): string {
  const [cx, cy, w, h] = ICON_WINDOW[d.kind];
  // 四周各留 4：细描边（2.4 × k）不会被图标边缘切掉
  const k = Math.min(52 / w, 52 / h);
  return `<g transform="translate(${(30 - cx * k).toFixed(2)} ${(30 - cy * k).toFixed(2)}) scale(${k.toFixed(3)})">${headwearArt(d, 'front', color, accent, shade)}</g>`;
}
