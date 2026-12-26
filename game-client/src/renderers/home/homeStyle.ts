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
    trim: '#FF6FA8',
    stroke: '#DB2777',
  },
  lavender: {
    soft: '#FAF5FF',
    light: '#F3E8FF',
    fill: '#E9D5FF',
    mid: '#C084FC',
    trim: '#A855F7',
    stroke: '#9333EA',
  },
  gold: {
    soft: '#FFFBEB',
    light: '#FEF3C7',
    fill: '#FCD34D',
    mid: '#FBBF24',
    trim: '#F59E0B',
    stroke: '#F59E0B',
    deep: '#D97706',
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
  },
  mint: {
    soft: '#ECFDF5',
    light: '#D1FAE5',
    fill: '#A7F3D0',
    mid: '#6EE7B7',
    trim: '#34D399',
    stroke: '#10B981',
    aqua: '#14B8A6',
  },
  sky: {
    soft: '#F0F9FF',
    light: '#E0F2FE',
    fill: '#BAE6FD',
    mid: '#7DD3FC',
    trim: '#38BDF8',
    stroke: '#0EA5E9',
  },
  leaf: {
    light: '#BBF7D0',
    fill: '#86EFAC',
    mid: '#4ADE80',
    stroke: '#22C55E',
    deep: '#16A34A',
  },
  cream: '#FFFDF9',
  white: '#FFFFFF',
  shadow: 'rgba(219,39,119,0.11)',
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
  centerFill = HOME_STYLE.gold.fill,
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

/** 对称可爱爱心装饰 */
export function heartMotif(cx: number, cy: number, r: number, fill: string, stroke?: string): string {
  const strokeAttr = stroke ? ` stroke="${stroke}" stroke-width="1.3" stroke-linejoin="round"` : '';
  return `<path d="M${f1(cx)} ${f1(cy + r)} C${f1(cx - r)} ${f1(cy)}, ${f1(cx - r * 0.92)} ${f1(cy - r)}, ${f1(cx - r * 0.4)} ${f1(cy - r)} C${f1(cx - r * 0.1)} ${f1(cy - r)}, ${f1(cx)} ${f1(cy - r * 0.5)}, ${f1(cx)} ${f1(cy - r * 0.4)} C${f1(cx)} ${f1(cy - r * 0.5)}, ${f1(cx + r * 0.1)} ${f1(cy - r)}, ${f1(cx + r * 0.4)} ${f1(cy - r)} C${f1(cx + r * 0.92)} ${f1(cy - r)}, ${f1(cx + r)} ${f1(cy)}, ${f1(cx)} ${f1(cy + r)} Z" fill="${fill}"${strokeAttr}/>`;
}


export function homePropTransform(id: keyof typeof HOME_PROP_ORIGINS): string {
  const { x, y } = HOME_PROP_ORIGINS[id];
  return `translate(${x} ${y})`;
}
