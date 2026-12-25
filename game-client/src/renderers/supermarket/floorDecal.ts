/**
 * 地面贴纸公共渲染器（66 号图6 沉淀到底层）——任何场景需要在地板上印通道标识、导视文字时统一复用。
 *
 * 2.5D 正交 3/4 俯斜下，地面贴花不是立牌、没有木杆或投影立牌厚度，而是「画在地板上的一部分」：
 * - 局部纵向按 `scale(1 0.55)` 压扁（地面透视压缩），跟地砖同一透视平面；
 * - `pointer-events="none"`，绝不遮挡地面点击 / 寻路 / 门交互；
 * - 甜美马卡龙绘本风：淡彩半透明漆底 + 手绘虚线边 + 清晰英文主字（可带中文小字副行）。
 */
import { HOME_STYLE } from '../home/homeStyle';

function escapeXml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

export interface FloorDecalOptions {
  readonly text: string;
  readonly subText?: string;
  /** staff = 珊瑚粉员工通道；checkout = 薄荷绿收银通道；nocart = 暖杏无购物通道；info = 天空蓝通用 */
  readonly tone?: 'staff' | 'checkout' | 'nocart' | 'info' | string;
  /** 有世界坐标时直接 translate 到 (x, y)；不传则留在 (0, 0) 由调用方外层定位 */
  readonly x?: number;
  readonly y?: number;
  /** 贴纸宽（压扁前局部坐标，默认按字数自适应，最小 86） */
  readonly width?: number;
  /** 地面内旋转角（度，可选） */
  readonly angle?: number;
}

const TONES: Readonly<Record<string, { fill: string; stroke: string; ink: string }>> = {
  staff: { fill: '#FAD0D8', stroke: '#D66E86', ink: '#96364F' },
  checkout: { fill: '#C4F1E2', stroke: '#53B295', ink: '#236C58' },
  nocart: { fill: '#FFE3B8', stroke: '#E0A45C', ink: '#8E5B1E' },
  info: { fill: '#D4EFFC', stroke: '#6EB4D4', ink: '#2B6584' },
};

export function renderFloorDecal(opts: FloorDecalOptions): string {
  const tone = TONES[opts.tone ?? 'info'] ?? { fill: opts.tone ?? '#E5E7EB', stroke: '#9CA3AF', ink: HOME_STYLE.wood.stroke };
  const text = escapeXml(opts.text);
  const sub = opts.subText ? escapeXml(opts.subText) : '';
  const width = Math.max(86, Math.round(opts.width ?? Math.max(opts.text.length * 10.5 + 28, sub ? opts.subText!.length * 10 + 24 : 0)));
  const halfH = sub ? 23 : 18;
  const tx = opts.x !== undefined || opts.y !== undefined ? `translate(${opts.x ?? 0} ${opts.y ?? 0}) ` : '';
  const rot = opts.angle ? `rotate(${opts.angle}) ` : '';
  return `<g data-floor-decal="true" pointer-events="none" transform="${tx}${rot}scale(1 0.55)">
    <rect x="${-width / 2}" y="${-halfH}" width="${width}" height="${halfH * 2}" rx="11" fill="${tone.fill}" fill-opacity=".48" stroke="${tone.stroke}" stroke-opacity=".55" stroke-width="1.8" stroke-dasharray="7 4"/>
    <path d="M${-width / 2 + 12} ${-halfH + 5}H${width / 2 - 12}" stroke="#FFFFFF" stroke-width="1.4" stroke-linecap="round" opacity=".5"/>
    <text x="0" y="${sub ? -2 : 5.5}" text-anchor="middle" font-size="${sub ? 16 : 16.5}" font-weight="900" letter-spacing="1.1" fill="${tone.ink}" data-artwork-text="true">${text}</text>
    ${sub ? `<text x="0" y="14" text-anchor="middle" font-size="10.5" font-weight="800" letter-spacing=".8" fill="${tone.ink}" opacity=".92">${sub}</text>` : ''}
  </g>`;
}
