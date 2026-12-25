/**
 * 钟面（43 号 H21）：茶会时间、收银台的钟面题共用这一张 100×100 的表盘。
 * minutes 是 12 点起过去的分钟数（0..719）：短针按小时、长针按分钟转。
 */
export function renderClockFaceSVG(minutes: number): string {
  const numbers = Array.from({ length: 12 }, (_, i) => {
    const angle = (i * Math.PI) / 6;
    return `<text x="${(50 + 34 * Math.sin(angle)).toFixed(2)}" y="${(53 - 34 * Math.cos(angle)).toFixed(2)}" text-anchor="middle" fill="#4B286C" font-size="10">${i || 12}</text>`;
  }).join('');
  return `<svg class="clock-face" width="100" height="100" viewBox="0 0 100 100" aria-hidden="true">
    <circle cx="50" cy="50" r="46" fill="#FFF8DC" stroke="#C084FC" stroke-width="4"/>
    ${numbers}
    <path d="M50 50V30" stroke="#BE185D" stroke-width="4" stroke-linecap="round" transform="rotate(${((minutes / 2) % 360).toFixed(2)} 50 50)"/>
    <path d="M50 50V20" stroke="#2563EB" stroke-width="3" stroke-linecap="round" transform="rotate(${((minutes % 60) * 6).toFixed(2)} 50 50)"/>
    <circle cx="50" cy="50" r="3" fill="#4B286C"/>
  </svg>`;
}
