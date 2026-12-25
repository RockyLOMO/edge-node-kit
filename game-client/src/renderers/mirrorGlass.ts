import { svgUid } from './uid';

/** Mirror-local coordinates use the same 34 by 86 portrait aperture as the dressing mirror. */
export function mirrorGlass(x: number, y: number, rx: number, ry: number, groundY: number, rectangular = false): string {
  const id = `glass_${svgUid()}`;
  const clip = rectangular
    ? `<rect x="${x - rx}" y="${y - ry}" width="${rx * 2}" height="${ry * 2}" rx="9"/>`
    : `<ellipse cx="${x}" cy="${y}" rx="${rx}" ry="${ry}"/>`;
  const scale = Math.min(rx / 17, ry / 36);
  return `<g pointer-events="none" opacity=".88"><defs><clipPath id="${id}">${clip}</clipPath></defs>
    <g clip-path="url(#${id})"><g transform="translate(${x} ${y + 50 * scale}) scale(${scale})">
      <g data-mirror-glass="${(groundY - y) / scale - 50}"></g>
    </g></g></g>`;
}
