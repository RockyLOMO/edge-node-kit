/** Small, reusable street vignettes. All origins are the object's ground or attachment point.
 * The owning layer supplies position, depth, visibility and the shared motion sampler. */
export const breadLoaf = `<g data-street-art="bread" stroke-linejoin="round">
  <ellipse cy="8" rx="18" ry="4" fill="#713342" opacity=".25"/>
  <path d="M-17 3Q-17-12-1-12Q16-12 17 3Q17 11 1 10Q-15 11-17 3Z" fill="#f8ac47" stroke="#a65328" stroke-width="1.8"/>
  <path d="M-11-5Q-7-9-4-9M-3-3Q2-9 5-9M6-2Q9-5 12-5" stroke="#fff0ad" stroke-width="3.5" fill="none" stroke-linecap="round"/>
  <path d="M-15 5Q3 10 15 4" stroke="#d57732" stroke-width="2.2" fill="none"/></g>`;

export function balcony(width: number, i: number): string {
  const color = ['#ed888c', '#7daebf', '#a297d6', '#eeb66e'][i % 4];
  const half = width / 2;
  return `<g data-street-art="balcony">
    <path d="M${-half} 5h${width}l-3 6h${6 - width}Z" fill="#78585c" opacity=".18"/>
    <rect x="${-half}" y="1" width="${width}" height="5" rx="2" fill="#fff2cc" stroke="#bf8664"/>
    <path d="M${1 - half}-11H${half - 1}M${1 - half} 1v-12M${half - 1} 1v-12M-5 1v-12M5 1v-12" stroke="#705660" stroke-width="1.6"/>
    ${i % 3 === 1 ? `<g transform="translate(0 -11)"><g data-laundry=""><path d="M-10 0H10V14Q2 19-10 14Z" fill="${color}" stroke="#fff7e7"/><path d="M-9 11H9" stroke="#fff2cd" stroke-width="2.2"/></g></g>`
      : `<path d="M-9-6H9L7 1H-7Z" fill="${color}" stroke="#9e6465"/><path d="M-4-6Q-17-15-5-14L0-9Q7-19 10-13L6-6Z" fill="#4d9f72"/><circle cx="-4" cy="-12" r="3" fill="#ffe680"/>`}
  </g>`;
}

export const streetArt = {
  pigeon: `<ellipse rx="11" ry="3.4" fill="#476277" opacity=".18"/><g data-flight="">
    <path d="M-3-4V0h2M3-5V0h2" stroke="#d57640" stroke-width="1.6" fill="none"/>
    <path d="M-11-10L-14-13L-6-12Q-2-15 4-12Q6-22 12-17Q17-14 12-10Q11-1 2-2Q-6-2-11-10Z" fill="#a9bed4" stroke="#5d7087" stroke-width="1.3"/>
    <path d="M5-11Q10-8 12-11" stroke="#55938e" stroke-width="2.2" fill="none"/>
    <circle cx="10" cy="-15" r="1.4" fill="#493545"/><path d="M13-15L18-13L13-12Z" fill="#ee9653"/>
    <g transform="translate(2 -8)"><path data-wing="" d="M1 1Q-7-10-14-3Q-8 4 1 1Z" fill="#768ba8" stroke="#576886"/></g></g>`,
  leaves: `<g stroke="#99683f" stroke-width=".8"><path d="M-11 0Q-11-10 1-6Q-2 3-11 0Z" fill="#e9a441"/>
    <path d="M3 3Q10-4 16 1Q13 7 3 3Z" fill="#d1774e"/><path d="M-18 3l14-7M1 4l10-2" stroke-linecap="round"/></g>`,
  puddle: `<g fill="none" stroke="#f5ffff" stroke-width="1.7"><ellipse rx="26" ry="10"/><ellipse rx="15" ry="5"/></g>
    <path d="M-8-5q-9-13-12-7M6-5q9-20 13-13" stroke="#88ccde" stroke-width="2" fill="none" stroke-linecap="round"/>`,
  butterfly: `<g transform="translate(0 -26)"><path d="M0 0Q-13-17-11-3Q-9 1-3 1Q-12 6-4 7L0 1Q11 13 7 3L3 1Q15-2 9-9Q4-12 0 0Z" fill="#ffad4b" stroke="#b05971" stroke-width="1.3"/><path d="M0 5V-3M-3-6L0-3L3-6" fill="none" stroke="#804761" stroke-width="1.6"/></g>`,
  drops: `<g fill="#e1faff" stroke="#7dabc1"><circle cx="-14" cy="-19" r="2.1"/><circle cx="4" cy="-25" r="2.6"/><circle cx="14" cy="-14" r="1.7"/></g>`,
  fish: `<g transform="rotate(-16)"><path d="M-8 0L-16-6L-15 6Z" fill="#fd8359"/><ellipse rx="11" ry="5" fill="#f8ae54" stroke="#b36746"/><path d="M-4-4Q1 0-4 4" fill="none" stroke="#fff4d1" stroke-width="3"/><circle cx="7" cy="-1" r="1.4" fill="#53334c"/></g>`,
  fountain: `<g fill="#b2effa" fill-opacity=".74" stroke="white" stroke-width="1.4"><circle cx="-16" cy="-27" r="6"/><circle cx="7" cy="-11" r="4"/><circle cx="18" cy="-18" r="8"/></g>`,
  mailbox: `<g transform="translate(0 -25)"><path d="M-8 2V-4H8V2Z" fill="#643f62"/><rect x="-8" y="-10" width="16" height="10" rx="1.5" fill="#fff7df" stroke="#c27a76"/><path d="M-7-9L0-4L7-9" stroke="#cf817a" fill="none"/><circle cy="-3" r="1.8" fill="#e26074"/></g>`,
  fireflies: Array.from({ length: 5 }, (_, i) => `<g transform="translate(${i * 17 - 34} ${[-12,-31,-17,-35,-20][i]})"><circle r="7" fill="#fcdb56" opacity=".25"/><circle r="2" fill="#fffbb3"/></g>`).join(''),
  kite: `<path data-thread="" d="M0-5Q22-33 36-82" fill="none" stroke="#82665b" stroke-width="1.2"/>
    <g data-sail="" transform="translate(36 -82)">
      <path d="M0 27Q-2 42 10 44T12 60" fill="none" stroke="#745360" stroke-width="1.4"/>
      <path d="M-3 33L7 37L-3 39L5 31ZM6 46L18 43L17 50L8 41Z" fill="#ea6e77"/>
      <path d="M0-26L23-6L0 27L-23-6Z" fill="#ffb849" stroke="#a45653" stroke-width="2" stroke-linejoin="round"/>
      <path d="M0-25L-22-6H0L0 26L22-6H0" fill="#f2707a"/><path d="M0-24V26M-22-6H22" stroke="#fff8d9" stroke-width="1.4"/>
      <path d="M-9-2L-5-9L0-14L4-9L10-3L4-1L0 6L-4 0Z" fill="#fff4b1"/></g>
    <ellipse rx="15" ry="4" fill="#445948" opacity=".25"/>
    <g data-spool=""><rect x="-10" y="-16" width="20" height="14" rx="3" fill="#ffdf9d" stroke="#945b46" stroke-width="1.8"/>
      <path d="M-11-18H11M-11-2H11" stroke="#b56e44" stroke-width="4.4" stroke-linecap="round"/>
      <path d="M-8-13H8M-8-9H8M-8-5H8" stroke="#ea8784" stroke-width="1.6"/></g>`,
  direction: `<path d="M0 0H47M34-10L48 0L34 10" fill="none" stroke="#fff8bf" stroke-width="11" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="M0 0H47M34-10L48 0L34 10" fill="none" stroke="#29a899" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>`,
} as const;
