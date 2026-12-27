/**
 * 统一蝴蝶与蜜蜂 SVG 美术片段（纯函数，零 DOM 依赖）。
 * 供小屋院子与星光小镇的 PollinatorLayer 以及小镇浇花小蝴蝶共同复用。
 */
export const BUTTERFLY_PALETTES: ReadonlyArray<readonly [string, string]> = [
  ['#F472B6', '#BE185D'], // 粉桃
  ['#C4B5FD', '#7C3AED'], // 薰衣草紫
  ['#7DD3FC', '#0284C7'], // 天空蓝
  ['#FDE047', '#D97706'], // 柠檬黄
  ['#FDBA74', '#C2410C'], // 杏橙
];

/** 蝴蝶局部 SVG（原点 = 身体中心，翅膀节点带 data-pollinator-wing 供扇翅变换） */
export function renderButterflyInnerSVG(paletteIndex = 0): string {
  const [fill, stroke] = BUTTERFLY_PALETTES[Math.abs(Math.trunc(paletteIndex)) % BUTTERFLY_PALETTES.length]!;
  return `<g data-pollinator-wing="true">
    <path d="M0 1 C-13 -14 -14 3 -5 2 Q-6 10 0 3 Q6 10 5 2 C14 3 13 -14 0 1 Z" fill="${fill}" stroke="${stroke}" stroke-width="1.2" stroke-linejoin="round"/>
    <circle cx="-6" cy="-4" r="1.7" fill="#FFFFFF" opacity="0.72"/>
    <circle cx="6" cy="-4" r="1.7" fill="#FFFFFF" opacity="0.72"/>
  </g>
  <path d="M0 -2.5 V4.5 M-1 -2.5 L-3.6 -5.8 M1 -2.5 L3.6 -5.8" stroke="#6E4458" stroke-linecap="round" stroke-width="1.2" fill="none"/>`;
}

/** 蜜蜂局部 SVG（原点 = 身体中心，翅膀节点带 data-pollinator-wing 供振翅变换） */
export function renderBeeInnerSVG(): string {
  return `<g data-pollinator-wing="true">
    <ellipse cx="-2" cy="-4.8" rx="3.5" ry="2.2" fill="rgba(255,255,255,0.9)" stroke="#93C5FD" stroke-width="0.9"/>
    <ellipse cx="2.2" cy="-4.8" rx="3.5" ry="2.2" fill="rgba(255,255,255,0.9)" stroke="#93C5FD" stroke-width="0.9"/>
  </g>
  <ellipse cx="0" cy="0" rx="5.8" ry="3.8" fill="#FDE047" stroke="#78350F" stroke-width="1.2"/>
  <path d="M-2 -3.3 V3.3 M1 -3.6 V3.6" stroke="#78350F" stroke-width="1.5"/>
  <circle cx="3.8" cy="-0.8" r="0.8" fill="#451A03"/>
  <path d="M5.4 0 L7.2 -0.6" stroke="#78350F" stroke-width="1" stroke-linecap="round"/>`;
}
