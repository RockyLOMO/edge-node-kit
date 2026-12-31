import { HOME_PROP_ORIGINS } from '../../core/scene/home/homeLayout';
/**
 * 小屋（我的小屋）统一糖果绘本风（老风格基准）共享纯 SVG 色板与几何母题。
 *
 * 视觉约束：
 * - 纯函数、零 DOM 依赖、零静态 SVG id（防止多实例渲染 id 冲突）；
 * - 统一粉/紫/金/暖蜜木/薄荷/天蓝马卡龙色阶与和谐彩色描边；
 * - 供家具、玄关、厨房、卫浴与院子渲染器共同复用，消除各区各自为政的描边与暗褐配色。
 */

export const HOME_STYLE = {
  pink: {
    soft: '#FFF0F6',
    light: '#FFE4F0',
    fill: '#FFC2DF',
    mid: '#FF88BE',
    shade: '#F472B6',
    trim: '#FF6FA8',
    stroke: '#DB2777',
    cast: 'rgba(219,39,119,0.15)',
  },
  lavender: {
    soft: '#FAF5FF',
    light: '#F3E8FF',
    fill: '#E9D5FF',
    mid: '#C084FC',
    shade: '#A855F7',
    trim: '#A855F7',
    stroke: '#9333EA',
    cast: 'rgba(147,51,234,0.14)',
  },
  gold: {
    soft: '#FFFBEB',
    light: '#FEF3C7',
    fill: '#FCD34D',
    mid: '#FBBF24',
    trim: '#F59E0B',
    stroke: '#F59E0B',
    deep: '#D97706',
    cast: 'rgba(217,119,6,0.15)',
  },
  wood: {
    cream: '#FFFBEB',
    light: '#FFF5E4',
    fill: '#FDE8CD',
    mid: '#F7CFA2',
    shade: '#E8B88A',
    stroke: '#D9935B',
    deep: '#C47B2B',
    caramel: '#B87442',
    cast: 'rgba(196,123,43,0.16)',
  },
  mint: {
    soft: '#ECFDF5',
    light: '#D1FAE5',
    fill: '#A7F3D0',
    mid: '#6EE7B7',
    shade: '#4ADEB0',
    trim: '#34D399',
    stroke: '#10B981',
    aqua: '#14B8A6',
    cast: 'rgba(16,185,129,0.16)',
  },
  sky: {
    soft: '#F0F9FF',
    light: '#E0F2FE',
    fill: '#BAE6FD',
    mid: '#7DD3FC',
    shade: '#56C3FA',
    trim: '#38BDF8',
    stroke: '#0EA5E9',
    cast: 'rgba(14,165,233,0.16)',
  },
  leaf: {
    light: '#BBF7D0',
    fill: '#86EFAC',
    mid: '#4ADE80',
    stroke: '#22C55E',
    deep: '#16A34A',
    cast: 'rgba(22,163,74,0.16)',
  },
  stone: {
    light: '#FBF5F2',
    fill: '#F2E4EC',
    shade: '#DFC7D7',
    stroke: '#B895AC',
  },
  ink: '#5B2E48',
  cream: '#FFFDF9',
  white: '#FFFFFF',
  shadow: 'rgba(219,39,119,0.11)',
  shadowDeep: 'rgba(180,83,128,0.16)',
  shadowSoft: 'rgba(168,85,247,0.09)',
} as const;

const f1 = (v: number): string => (Math.round(v * 10) / 10).toString();

/** 标志性四角星光（与卧室基准 bedroomObjects.ts 比例 s = r * 0.42 一致） */
export function sparkle4(cx: number, cy: number, r: number, fill: string, opacity = 1): string {
  const s = r * 0.42;
  const op = opacity < 1 ? ` opacity="${opacity}"` : '';
  return `<path d="M${f1(cx)} ${f1(cy - r)} L${f1(cx + s)} ${f1(cy - s)} L${f1(cx + r)} ${f1(cy)} L${f1(cx + s)} ${f1(cy + s)} L${f1(cx)} ${f1(cy + r)} L${f1(cx - s)} ${f1(cy + s)} L${f1(cx - r)} ${f1(cy)} L${f1(cx - s)} ${f1(cy - s)} Z" fill="${fill}"${op}/>`;
}

/** 清新五瓣糖果小花（带柔和彩色描边与暖黄花心，取代生硬的同心圆点花朵） */
export function petalBlossom(
  cx: number,
  cy: number,
  r: number,
  petalFill: string,
  petalStroke?: string,
  centerFill: string = HOME_STYLE.gold.fill,
): string {
  const pr = f1(r * 0.56);
  const dist = r * 0.58;
  const strokeAttr = petalStroke ? ` stroke="${petalStroke}" stroke-width="0.9"` : '';
  const petals = [0, 72, 144, 216, 288]
    .map((deg) => {
      const rad = (deg * Math.PI) / 180;
      return `<circle cx="${f1(cx + dist * Math.cos(rad))}" cy="${f1(cy + dist * Math.sin(rad))}" r="${pr}" fill="${petalFill}"${strokeAttr}/>`;
    })
    .join('');
  return `<g>${petals}<circle cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(r * 0.42)}" fill="${centerFill}"/></g>`;
}

/** 圆润小金拉手（柜门/抽屉/挂钩通用，含 tiny 奶油高光点） */
export function pastelKnob(cx: number, cy: number, r = 2.6): string {
  return `<g><circle cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(r)}" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.2"/><circle cx="${f1(cx - r * 0.3)}" cy="${f1(cy - r * 0.3)}" r="${f1(Math.max(0.7, r * 0.28))}" fill="${HOME_STYLE.cream}" opacity="0.9"/></g>`;
}

/** 玻璃/陶瓷斜向高光条 */
export function glassSheen(x1: number, y1: number, x2: number, y2: number, w = 2.4, opacity = 0.72): string {
  return `<line x1="${f1(x1)}" y1="${f1(y1)}" x2="${f1(x2)}" y2="${f1(y2)}" stroke="${HOME_STYLE.white}" stroke-width="${w}" stroke-linecap="round" opacity="${opacity}"/>`;
}

/** 柔和接地椭圆投影 */
export function groundShadow(cx: number, cy: number, rx: number, ry: number, fill: string = HOME_STYLE.shadow): string {
  return `<ellipse cx="${f1(cx)}" cy="${f1(cy)}" rx="${f1(rx)}" ry="${f1(ry)}" fill="${fill}" pointer-events="none"/>`;
}

/** 贴地圆角矩形接触投影（供柜体、书柜、衣柜、餐桌、床架等 3/4 正交家具使用，不拦截点击） */
export function boxShadow(
  x: number,
  y: number,
  w: number,
  h: number,
  rx = 4.5,
  fill: string = HOME_STYLE.shadowDeep,
): string {
  return `<rect x="${f1(x)}" y="${f1(y)}" width="${f1(w)}" height="${f1(h)}" rx="${f1(rx)}" fill="${fill}" pointer-events="none"/>`;
}

export interface TopDeckOptions {
  /** 俯视受光顶面底色（默认奶油白） */
  topFill?: string;
  /** 前缘厚唇微暗色（不传则仅画单层顶盖） */
  lipFill?: string;
  /** 顶盖外描边色 */
  stroke: string;
  /** 顶盖下方投到柜体正面的同色系落影 */
  castFill?: string;
  /** 落影高度（默认 4） */
  castH?: number;
  /** 圆角半径（默认 4.5） */
  rx?: number;
  /** 外轮廓线宽（默认 2） */
  strokeWidth?: number;
  /** 前缘厚唇厚度（默认 3） */
  lipH?: number;
  /** 下方柜体相对顶盖左右内收量，用于精确对齐落影宽度（默认 3） */
  bodyInset?: number;
}

/**
 * 星露谷式 3/4 正交俯视顶盖/宽台面（零左右歪斜侧边）：
 * 受光顶面 + 前缘厚唇 + 投射到正面柜体的同色系微透明落影。
 */
export function topDeck(x: number, y: number, w: number, h: number, opts: TopDeckOptions): string {
  const rx = opts.rx ?? 4.5;
  const sw = opts.strokeWidth ?? 2;
  const topFill = opts.topFill ?? HOME_STYLE.cream;
  const lipH = opts.lipH ?? Math.min(3.2, h * 0.34);
  const castH = opts.castH ?? 4;
  const inset = opts.bodyInset ?? 3;
  const cast = opts.castFill
    ? `<rect x="${f1(x + inset)}" y="${f1(y + h)}" width="${f1(Math.max(2, w - inset * 2))}" height="${f1(castH)}" fill="${opts.castFill}" pointer-events="none"/>`
    : '';
  const lip = opts.lipFill
    ? `<rect x="${f1(x + 1.5)}" y="${f1(y + h - lipH)}" width="${f1(Math.max(2, w - 3))}" height="${f1(lipH)}" rx="${f1(Math.min(rx, lipH * 0.6))}" fill="${opts.lipFill}" pointer-events="none"/>`
    : '';
  return `${cast}<rect x="${f1(x)}" y="${f1(y)}" width="${f1(w)}" height="${f1(h)}" rx="${f1(rx)}" fill="${topFill}" stroke="${opts.stroke}" stroke-width="${sw}" stroke-linejoin="round"/>${lip}`;
}

export interface RecessedCubbyOptions {
  /** 内腔背板底色 */
  fill: string;
  /** 内腔边框色 */
  stroke: string;
  /** 腔顶向下投射的进深落影色 */
  castFill: string;
  /** 底部厚隔板受光面（可选） */
  ledgeFill?: string;
  rx?: number;
  shadowH?: number;
  ledgeH?: number;
  strokeWidth?: number;
}

/**
 * 3/4 正交内凹柜腔 / 书格 / 储物格：背板 + 顶部进深暗带 + 底部隔板受光面。
 */
export function recessedCubby(x: number, y: number, w: number, h: number, opts: RecessedCubbyOptions): string {
  const rx = opts.rx ?? 4.5;
  const shadowH = opts.shadowH ?? Math.min(5.5, h * 0.24);
  const ledgeH = opts.ledgeH ?? 3.5;
  const sw = opts.strokeWidth ?? 1.4;
  const ledge = opts.ledgeFill
    ? `<rect x="${f1(x + 1)}" y="${f1(y + h - ledgeH)}" width="${f1(Math.max(2, w - 2))}" height="${f1(ledgeH)}" rx="1.5" fill="${opts.ledgeFill}" pointer-events="none"/>`
    : '';
  return `<rect x="${f1(x)}" y="${f1(y)}" width="${f1(w)}" height="${f1(h)}" rx="${f1(rx)}" fill="${opts.fill}" stroke="${opts.stroke}" stroke-width="${sw}" stroke-linejoin="round"/><rect x="${f1(x + 1)}" y="${f1(y + 1)}" width="${f1(Math.max(2, w - 2))}" height="${f1(shadowH)}" rx="2" fill="${opts.castFill}" pointer-events="none"/>${ledge}`;
}

/** 圆润柜脚对（呼应浴缸/衣柜大圆角绘本语言） */
export function cabinetFeet(
  leftX: number,
  rightX: number,
  y: number,
  w: number,
  h: number,
  fill: string,
  stroke: string,
  sw = 1.6,
): string {
  const rx = Math.min(w * 0.45, 3.8);
  return `<rect x="${f1(leftX)}" y="${f1(y)}" width="${f1(w)}" height="${f1(h)}" rx="${f1(rx)}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}"/><rect x="${f1(rightX)}" y="${f1(y)}" width="${f1(w)}" height="${f1(h)}" rx="${f1(rx)}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}"/>`;
}

/** 3/4 厚实圆桌/软垫圆台（带厚度裙边 + 受光顶面） */
export function plushCushion(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  opts: { topFill: string; rimFill: string; stroke: string; thickness?: number; strokeWidth?: number },
): string {
  const t = opts.thickness ?? 4;
  const sw = opts.strokeWidth ?? 2;
  return `<ellipse cx="${f1(cx)}" cy="${f1(cy + t)}" rx="${f1(rx)}" ry="${f1(ry)}" fill="${opts.rimFill}" stroke="${opts.stroke}" stroke-width="${sw}"/><ellipse cx="${f1(cx)}" cy="${f1(cy)}" rx="${f1(rx)}" ry="${f1(ry)}" fill="${opts.topFill}" stroke="${opts.stroke}" stroke-width="${sw}"/>`;
}

/** 对称可爱爱心装饰 */
export function heartMotif(cx: number, cy: number, r: number, fill: string, stroke?: string): string {
  const strokeAttr = stroke ? ` stroke="${stroke}" stroke-width="1.3" stroke-linejoin="round"` : '';
  return `<path d="M${f1(cx)} ${f1(cy + r)} C${f1(cx - r)} ${f1(cy)}, ${f1(cx - r * 0.92)} ${f1(cy - r)}, ${f1(cx - r * 0.4)} ${f1(cy - r)} C${f1(cx - r * 0.1)} ${f1(cy - r)}, ${f1(cx)} ${f1(cy - r * 0.5)}, ${f1(cx)} ${f1(cy - r * 0.4)} C${f1(cx)} ${f1(cy - r * 0.5)}, ${f1(cx + r * 0.1)} ${f1(cy - r)}, ${f1(cx + r * 0.4)} ${f1(cy - r)} C${f1(cx + r * 0.92)} ${f1(cy - r)}, ${f1(cx + r)} ${f1(cy)}, ${f1(cx)} ${f1(cy + r)} Z" fill="${fill}"${strokeAttr}/>`;
}


export function homePropTransform(id: keyof typeof HOME_PROP_ORIGINS): string {
  const { x, y } = HOME_PROP_ORIGINS[id];
  return `translate(${x} ${y})`;
}
