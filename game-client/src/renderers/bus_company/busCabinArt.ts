import { BUS_CABIN_MAP, BUS_DRIVER_SEAT, BUS_WINDOW_LAYOUT } from '../../core/scene/bus_company/busCabinMap';
import { scopeIds, svgUid } from '../uid';

// The cutaway looks across the aisle: the shell leans back, with its near edge
// to the left of the rider and a shallow cushion running forward to the right.
const chair = `
  <ellipse cx="-5" cy="20" rx="27" ry="5" fill="#5b4554" opacity=".18"/>
  <path d="M-20 11V20L-14 22L-10 20V12M3 11V20L9 22L13 20V11" stroke="#476476" stroke-width="1.6" fill="#8da6b2"/>
  <path d="M-17 13V20M6 13V20" stroke="#d2ebee" stroke-width="2.5"/>
  <path d="M-23 2L-32 -41Q-33 -48 -27 -50L-18 -52Q-10 -54 -9 -46L-1 -8L-9 4Z" fill="#318696" stroke="#265976" stroke-width="2"/>
  <path d="M-23 -41Q-24 -47 -19 -50Q-11 -54 -8 -47L1 -12L-14 -4Z" fill="url(#seatBack)" stroke="#265976" stroke-width="1.6"/>
  <path d="M-18 -45Q-14 -49 -12 -44L-10 -35" stroke="#dafff2" stroke-width="2" fill="none" stroke-linecap="round"/>
  <path d="M-19 -27L-6 -31M-17 -21L-5 -25" stroke="#257b82" stroke-width="1.6" opacity=".6"/>
  <path d="M-30 -34L-31 -40Q-32 -46 -27 -47L-23 -47L-21 -36Z" fill="#ffd267"/>
  <path d="M-28 -41L-27 -38" stroke="#fff4c0" stroke-width="2" stroke-linecap="round"/>
  <path d="M-26 0L-19 -7L20 -6Q24 -6 23 1L19 9Q17 16 9 16H-18Q-27 16 -27 9Z" fill="#2e8592" stroke="#265976" stroke-width="2"/>
  <path d="M-24 -5L-12 -11L16 -10Q25 -10 23 -5L18 1Q16 5 8 5H-21Q-29 5 -24 -5Z" fill="url(#seatPad)" stroke="#265976" stroke-width="1.6"/>
  <path d="M-19 1H10Q15 1 16 -2L18 -5" stroke="#d4ffea" stroke-width="1.8" fill="none" stroke-linecap="round"/>
  <circle cx="-21" cy="10" r="2.2" fill="#92d6da" stroke="#265976"/>`;

// The wheel is the driver's steering gesture, already drawn between palms and
// fingers. Only its column and the console behind the actual grip belong here.
const cockpit = `
  <path d="M35 -32H55V32H36L40 17V-7L32 -19Z" fill="#43657e" stroke="#304d68" stroke-width="2"/>
  <path d="M43 -8V17L39 26H55V-8Z" fill="#6a91aa"/>
  <path d="M45 -4H52M45 0H52M45 4H52" stroke="#385873" stroke-width="1.6" stroke-linecap="round"/>
  <path d="M28 -31Q34 -43 42 -43H55V-15H36Q32 -15 30 -19Z" fill="#83b4c7" stroke="#365773" stroke-width="2"/>
  <path d="M28 -31Q34 -43 42 -43H55V-37H42Q37 -37 33 -29Z" fill="#b7e1e8"/>
  <path d="M35 -28Q39 -36 45 -36H55V-24H37Z" fill="#25475e"/>
  <path d="M40 -28A6 6 0 0 1 51 -28" stroke="#a5f1d1" stroke-width="1.8" fill="none"/>
  <path d="M45 -27L48 -31" stroke="#ffd878" stroke-width="1.4" stroke-linecap="round"/>
  <circle cx="46" cy="-20" r="1.7" fill="#ff9b86"/><circle cx="52" cy="-20" r="1.7" fill="#ffd96f"/>
  <path d="M15.6 -27L35 -20" stroke="#263e56" stroke-width="6" stroke-linecap="round"/>
  <path d="M15.6 -28L35 -21" stroke="#8aabbb" stroke-width="2.6" stroke-linecap="round"/>
  <path d="M32 -25L29 -17L36 -15L39 -23Z" fill="#51728a" stroke="#304c65" stroke-width="1.5"/>`;

/** Fixed drawing only. Passenger anchors, aperture views and grab handles are all in cabin coordinates. */
export function busCabinScene(color: string): string {
  const { width, height, seats } = BUS_CABIN_MAP;
  const windows = [15, 132, 249, 366, 483];
  const horizon = BUS_WINDOW_LAYOUT.baseY - BUS_WINDOW_LAYOUT.depthScale * BUS_WINDOW_LAYOUT.far;
  return scopeIds(`<svg class="transit-map" viewBox="0 0 ${width} ${height}" preserveAspectRatio="xMidYMid meet" role="group" aria-label="Bus interior 公交车厢">
    <defs>
      <linearGradient id="sky" x1="0" x2="0" y1="25" y2="${horizon + 8}" gradientUnits="userSpaceOnUse">
        <stop stop-color="var(--ov-sky-top)"/><stop offset="1" stop-color="var(--ov-sky-horizon)"/>
      </linearGradient>
      <linearGradient id="distance" x1="0" x2="0" y1="${horizon}" y2="${horizon + 24}" gradientUnits="userSpaceOnUse">
        <stop stop-color="var(--ov-sky-horizon)"/><stop offset="1" stop-color="var(--ov-sky-horizon)" stop-opacity="0"/>
      </linearGradient>
      <clipPath id="groundDepth" data-window-ground-clip=""><rect x="0" y="${horizon}" width="${width}" height="125"/></clipPath>
      <linearGradient id="floor" x2="0" y2="1"><stop stop-color="#c9a283"/><stop offset=".38" stop-color="#f6d39f"/><stop offset=".72" stop-color="#ffe4b5"/><stop offset="1" stop-color="#dcad87"/></linearGradient>
      <linearGradient id="seatBack" x2="0" y2="1"><stop stop-color="#88ead3"/><stop offset="1" stop-color="#459fa6"/></linearGradient>
      <linearGradient id="seatPad" x2="0" y2="1"><stop stop-color="#66bdb8"/><stop offset="1" stop-color="#a2f1d2"/></linearGradient>
      <clipPath id="glass" data-window-glass-clip="">${windows.map(x => `<rect x="${x}" y="26" width="${x === 483 ? 64 : 107}" height="95" rx="11"/>`).join('')}</clipPath>
      <g id="cushion">${chair}</g>
      <path id="star" d="M0 -6L2 -2L7 -1L3 2L4 7L0 5L-4 7L-3 2L-7 -1L-2 -2Z"/>
    </defs>
    <g data-layer="environment" pointer-events="none">
      <path fill="#ffeed0" d="M0 0H560V300H0Z"/>
      <path fill="${color}" d="M0 0H560V18H0ZM0 120H560V155H0Z"/>
      <path stroke="#446477" stroke-width="3" opacity=".45" d="M0 18H560M0 129H560M0 151H560"/>
      ${windows.map(x => `<rect x="${x - 2}" y="24" width="${x === 483 ? 68 : 111}" height="99" rx="12" fill="#6090a3" stroke="#355470" stroke-width="1.8"/>`).join('')}
      <rect y="12" width="560" height="5" fill="#ffe9ae"/>
      <path stroke="#fffbe2" stroke-width="2.5" d="M5 6H555"/>
      ${[40,95,157,212,274,329,391,446].map(x => `<g transform="translate(${x} 9)">
        <path stroke="#427581" stroke-width="4" d="M0 0V17"/>
        <path stroke="#9ae2d6" stroke-width="1" d="M-.6 1V16"/>
        <path d="M-3 15Q0 10 3 15L9 24Q12 29 6 30H-6Q-12 29 -9 24Z" stroke="#b97233" stroke-width="5" fill="none"/>
        <path d="M-3 15Q0 10 3 15L9 24Q12 29 6 30H-6Q-12 29 -9 24Z" stroke="#ffdb6f" stroke-width="3" fill="none"/>
      </g>`).join('')}
      <path fill="url(#floor)" d="M0 151H560V290H0Z"/>
      ${[158,173,188,203,218,233,248,263,278].map((y,i) => `<path d="M0 ${y}H560M${i%2 ? 55 : 145} ${y}v15m180 -15v15m180 -15v15" fill="none" stroke="#b98566" opacity=".45"/>`).join('')}
      <rect x="8" y="179" width="433" height="45" rx="9" fill="#6f9b9d"/>
      <rect x="8" y="179" width="433" height="41" rx="9" fill="#a5d6ca"/>
      <rect x="13" y="184" width="423" height="31" rx="6" fill="none" stroke="#e3fff2" stroke-dasharray="5 3"/>
      <path d="M0 282H560V300H0Z" fill="${color}"/>
      <path d="M0 283H560M0 298H560" stroke="#41677b" stroke-width="2.8"/>
      <rect x="378" y="250" width="90" height="34" rx="5" fill="#58687a" stroke="#31435f" stroke-width="2"/>
      <path d="M382 256H464M382 265H464M382 274H464" stroke="#ffda65" stroke-width="3"/>
      <g class="transit-door-shut" fill="#aadfeb" stroke="#386278" stroke-width="2">
        <rect x="375" y="261" width="48" height="38" rx="4"/><rect x="423" y="261" width="48" height="38" rx="4"/>
        <path stroke="#fff9e8" stroke-width="2" d="M380 268H416M430 268H465"/>
        <path stroke="#c27a42" stroke-width="4" stroke-linecap="round" d="M416 278V287M430 278V287"/>
      </g>
      <g class="transit-door-open"><path d="M382 287H465L480 300H367Z" fill="#fff1aa"/>
      <path d="M416 282L423 287L430 282M416 289L423 294L430 289" fill="none" stroke="#36826b" stroke-width="3" stroke-linecap="round"/></g>
      <g transform="translate(${BUS_DRIVER_SEAT.x} ${BUS_DRIVER_SEAT.surfaceY})"><use href="#cushion"/>${cockpit}</g>
      <path d="M471 208H560V289H471Z" fill="#598399" stroke="#375068" stroke-width="2"/>
      <path d="M471 208L481 194H550L560 208Z" fill="#80b2c7" stroke="#375068" stroke-width="2"/>
      <rect x="478" y="214" width="74" height="57" rx="6" fill="#e7f4e8" stroke="#38536a" stroke-width="2"/>
      <use href="#star" transform="translate(515 241) scale(2.2)" fill="#ffd551" stroke="#c88c3d"/>
    </g>
    <g data-layer="window-view" pointer-events="none">
      <g data-window-sky-layer="" data-gpu-subpart=""><rect width="${width}" height="125" fill="url(#sky)"/></g>
      <g data-window-ground-tint="" data-gpu-subpart=""><rect width="${width}" height="125" fill="var(--ov-ground-top)"/></g>
      <use data-window-ground="" data-gpu-subpart=""/>
      <g data-window-distance-fade="" data-gpu-subpart=""><rect width="${width}" height="125" fill="url(#distance)"/></g>
      <g data-window-landmarks="" data-gpu-subpart=""/>
      <g data-window-weather="" transform="translate(0 -116)" data-gpu-subpart=""/>
      <g data-window-glare="" data-gpu-subpart="">${windows.map(x => `<path d="M${x+45} 26L${x+3} 117H${x+17}L${x+59} 26ZM${x+66} 26L${x+24} 117H${x+29}L${x+71} 26Z" fill="#fffcfb" opacity=".23"/>`).join('')}</g>
    </g>
    <g data-layer="ground-fx" pointer-events="none"/>
    <g data-layer="y-sorted">
      ${seats.map(seat => `<g class="transit-seat" role="button" tabindex="0" data-transit-seat="${seat.id}" aria-label="Seat ${seat.id} 座位 ${seat.id}">
        <rect class="seat-outline" x="-34" y="-54" width="68" height="75" rx="13" fill="transparent"/>
        <use href="#cushion"/>
        <rect class="seat-tag" x="-14" y="4" width="23" height="12" rx="5" fill="#fcffef"/>
        <text text-anchor="middle" x="-2.5" y="13.7" fill="#225172" font-size="10" font-weight="900" data-artwork-text="true">${seat.id}</text>
        <use href="#star" class="seat-selection" transform="translate(-22 9.5)" fill="#ffd255" stroke="#a95d21" stroke-width="1"/>
      </g>`).join('')}
    </g>
    <g data-layer="foreground" pointer-events="none">
      <path d="M485 201H537" stroke="#325976" stroke-width="7" stroke-linecap="round"/>
      <path d="M485 200H537" stroke="#d7f3f5" stroke-width="2.5" stroke-linecap="round"/>
      <circle cx="545" cy="201" r="3" fill="#ff8e78" stroke="#5b4145"/>
    </g>
    <g data-layer="interaction">
      <g class="transit-bell" role="button" tabindex="0" aria-label="Ring to get off at the next stop 按铃，下一站下车" aria-pressed="false">
        <rect x="396" y="56" width="94" height="29" rx="7" fill="#244b62" stroke="#ffe796" stroke-width="1.4"/>
        <g fill="#fff" text-anchor="middle" font-weight="900" data-artwork-text="true">
          <g class="bell-idle">
            <text x="430" y="68.6" font-size="8.8" data-artwork-text="true">Get off next</text>
            <text x="430" y="78.4" font-size="6.9" data-artwork-text="true">按铃 · 下一站下车</text>
          </g>
          <g class="bell-requested">
            <text x="430" y="68.6" font-size="8.5" data-artwork-text="true">Tap to cancel</text>
            <text x="430" y="78.4" font-size="6.9" data-artwork-text="true">已按铃 · 点此取消</text>
          </g>
        </g>
        <circle cx="476.5" cy="70.5" r="11.5" fill="#ffdf6c" stroke="#855535" stroke-width=".8"/>
        <circle cx="476.5" cy="71.5" r="9" fill="#963548"/>
        <circle class="bell-cap" cx="476.5" cy="69.8" r="9" fill="#e74c52"/>
        <path d="M470 68Q471 64 475 63" fill="none" stroke="#fff1e1" stroke-width="1.1" stroke-linecap="round"/>
        <path class="bell-idle" fill="white" d="M471.5 73Q473.4 71.3 473.4 69A3.1 3.1 0 0 1 479.6 69Q479.6 71.3 481.5 73ZM474.8 74H478.2Q476.5 77 474.8 74Z"/>
        <path class="bell-requested" d="M472 70L475.4 73.3L481 66.9" stroke="#fff" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/>
      </g>
      <rect class="transit-exit" role="button" tabindex="0" aria-label="Get off 下车" x="373" y="249" width="99" height="50" rx="6" fill="transparent"/>
    </g>
  </svg>`, svgUid());
}
