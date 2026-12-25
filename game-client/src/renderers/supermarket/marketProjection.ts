import type { Vec2 } from '../../core/home/roomNav';

/** Screen axes follow the same floor axes as navigation. */
export const MARKET_LIGHT = {
  shadow: '#ba765e',
  shadowOpacity: .18,
  shadowX: 3,
  shadowY: 4,
  outline: '#d99162',
  highlight: '#fffaf0',
} as const;

export interface MarketWallFrame {
  readonly axis: 'x' | 'y';
  readonly linePos: number;
  readonly spanMin: number;
  readonly spanMax: number;
}

export function marketFaceOrigin({ axis, linePos, spanMin, spanMax }: MarketWallFrame): Vec2 {
  const middle = (spanMin + spanMax) / 2;
  return axis === 'x' ? { x: linePos, y: middle } : { x: middle, y: linePos };
}

export function marketGroundShadow(x: number, y: number, width: number, depth: number, opacity: number = MARKET_LIGHT.shadowOpacity): string {
  return `<ellipse cx="${x + MARKET_LIGHT.shadowX}" cy="${y + MARKET_LIGHT.shadowY}" rx="${width / 2}" ry="${depth / 2}"
    fill="${MARKET_LIGHT.shadow}" opacity="${opacity}" pointer-events="none"/>`;
}
