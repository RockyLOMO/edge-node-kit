import { MARKET_PORTAL_POINTS, MARKET_ENCLOSURES, MARKET_GATE_OPENINGS, MARKET_EXTENTS } from '../../core/scene/supermarket/marketLayout';
import { renderFloorDecal } from './floorDecal';
import { MARKET_PANORAMA_ZONES, MARKET_STATION_MAP, MARKET_WALL_H, MARKET_WORLD_H, MARKET_WORLD_W } from '../../core/scene/supermarket/marketCatalog';
import { MARKET_LIGHT } from './marketProjection';
import { HOME_STYLE, petalBlossom, sparkle4 } from '../home/homeStyle';
import { scopeIds, svgUid } from '../uid';

const { cream, gold, leaf, mint, pink, wood } = HOME_STYLE;
const { highlight, shadow } = MARKET_LIGHT;

function archedWindow(x: number, fixtureWidth: number, wallY = 0): string {
  const w = fixtureWidth;
  const frame = `M0 70V28Q0 3 23 3H${w - 23}Q${w} 3 ${w} 28v42q0 8 -8 8H8q-8 0 -8-8Z`;
  return `<g transform="translate(${x} ${wallY + 13})" data-market-north-window="">
    <path d="${frame}" transform="translate(3 4)" fill="${shadow}" opacity=".14"/>
    <path d="${frame}" fill="${wood.mid}" stroke="#d69360" stroke-width="2.2"/>
    <svg x="5" y="8" width="${w - 10}" height="65" viewBox="0 0 128 65" preserveAspectRatio="none">
      <path d="M0 61V23Q0 0 18 0H110Q128 0 128 23v38q0 4-5 4H5q-5 0-5-4Z" fill="url(#sky)"/>
      <path d="M0 52Q24 37 47 51Q89 35 128 48v12q0 5-5 5H5q-5 0-5-5Z" fill="${leaf.light}"/>
      <path d="M0 59q32 -11 61 -4t67 -2v7q0 5-5 5H5q-5 0-5-5Z" fill="#81dcb6"/>
      <path d="M14 26q4-7 10-3 6-9 13-2 9-1 10 5Zm74-7q3-5 8-3 6-7 11 0 7 0 8 3Z" fill="#fff" opacity=".88"/>
      <path d="M10 42l26-32m60 39 20-24" stroke="#fff" stroke-width="3" stroke-linecap="round" opacity=".53"/>
      <path d="M64 0v65M0 35H128" stroke="${cream}" stroke-width="3"/>
    </svg>
    <path d="M4 32V28Q4 7 24 7H${w - 25}" fill="none" stroke="${highlight}" stroke-width="1.6"/>
    <rect x="-5" y="74" width="${w + 10}" height="9" rx="4" fill="${wood.mid}" stroke="#d69360" stroke-width="1.3"/>
    <path d="M1 76H${w - 1}" stroke="${highlight}" stroke-width="1.45" stroke-linecap="round"/>
  </g>`;
}

function pendant(x: number, color: string, wallY = 0): string {
  return `<g transform="translate(${x} ${wallY})" data-market-pendant="">
    <ellipse cy="53" rx="38" ry="34" fill="url(#pendant-glow)"/>
    <path d="M0 0v27" stroke="#c28b60" stroke-width="2.6"/>
    <rect x="-10" y="0" width="20" height="5" rx="2.5" fill="#eab37f"/>
    <path d="M-17 43q1-14 12-18 5-3 10 0 11 4 12 18Z" fill="${color}" stroke="#bd815b" stroke-width="1.65"/>
    <path d="M-9 37q2-7 9-8" fill="none" stroke="#fff5db" stroke-width="2" stroke-linecap="round"/>
    <ellipse cy="44" rx="17.5" ry="5" fill="#fff2bc" stroke="#cf9a62" stroke-width="1.4"/>
    <ellipse cy="44" rx="8" ry="2.2" fill="#fffbee"/>
  </g>`;
}

function mat(x: number, y: number, fiber: string, edge: string): string {
  return `<g transform="translate(${x} ${y})" data-market-doormat="">
    <rect x="-49" y="-12" width="104" height="27" rx="8" fill="${shadow}" opacity=".14"/>
    <rect x="-52" y="-16" width="104" height="28" rx="7" fill="${fiber}" stroke="${edge}" stroke-width="1.45"/>
    <rect x="-47" y="-11" width="94" height="18" rx="4" fill="none" stroke="#fff7eb" stroke-opacity=".7"/>
    ${sparkle4(0, -2, 6.5, '#fff8d8', .9)}
  </g>`;
}

const wallFinishes = {
  entrance: { wall: '#fff2d7', trim: '#f0c28f', pattern: 'wallpaper-dot' },
  market: { wall: '#eefcf0', trim: '#bce6ca', pattern: 'wallpaper-tile' },
  checkout: { wall: '#fff3e0', trim: '#f0c28f', pattern: 'wallpaper-dot' },
  dining: { wall: '#fff0f0', trim: '#f4c0bb', pattern: 'wallpaper-petal' },
} as const;

function publicNorthWall(): string {
  const regions = MARKET_PANORAMA_ZONES.map(({ id, minX, maxX }) => {
    const finish = wallFinishes[id as keyof typeof wallFinishes];
    if (!finish) return '';
    const w = maxX - minX;
    return `<g transform="translate(${minX} 0)" data-market-wall-zone="${id}">
      <rect width="${w}" height="${MARKET_WALL_H}" fill="${finish.wall}"/>
      <rect width="${w}" height="${MARKET_WALL_H}" fill="url(#${finish.pattern})"/>
      <rect y="${MARKET_WALL_H - 18}" width="${w}" height="14" fill="${finish.trim}"/>
      <path d="M0 ${MARKET_WALL_H - 17}H${w}" stroke="#fff9eb" stroke-width="2.5"/>
    </g>`;
  }).join('');

  const entrance = MARKET_PORTAL_POINTS.entrance.wall;
  const dairy = MARKET_STATION_MAP.get('fridge_dairy')!;
  const fish = MARKET_STATION_MAP.get('freezer_seafood')!;
  const meat = MARKET_STATION_MAP.get('fridge_meat')!;
  const till = MARKET_STATION_MAP.get('checkout_counter')!;
  const cart = MARKET_STATION_MAP.get('cart_rack')!;
  const windows = [
    { x: entrance.x + 77, w: 132 },
    { x: meat.x - 89, w: 178 },
    { x: fish.x - 89, w: 178 },
    { x: dairy.x - 89, w: 178 },
    { x: till.x - 50, w: 115 },
    { x: 2118, w: 104 },
  ];
  return `<g data-market-north-light="" opacity=".63">
    ${windows.map(({ x, w }) => `<path d="M${x + 6} ${MARKET_WALL_H}h${w - 12}l53 142h-${w + 4}Z" fill="url(#window-light)"/>`).join('')}
  </g>
  <g data-market-wall="north">
    <rect width="${MARKET_WORLD_W}" height="${MARKET_WALL_H}" fill="#fff2d7"/>
    ${regions}
    <rect y="${MARKET_WALL_H - 5}" width="${MARKET_WORLD_W}" height="8" rx="3" fill="#e8ae7d"/>
    <path d="M0 ${MARKET_WALL_H + 3}H${MARKET_WORLD_W}" stroke="${shadow}" stroke-opacity=".11" stroke-width="3"/>
    ${windows.map(({ x, w }) => archedWindow(x, w)).join('')}
    <g pointer-events="none" opacity=".88">
      <path d="M518 62Q640 76 762 62" fill="none" stroke="#E2B48D" stroke-width="1.6"/>
      <polygon points="560,66 574,67 567,79" fill="#FF9EB5"/><polygon points="602,69 616,69 609,81" fill="#FFE07D"/>
      <polygon points="644,70 658,69 651,81" fill="#9EE2B8"/><polygon points="686,69 700,67 693,79" fill="#8CD4FF"/>
      <path d="M840 62Q960 75 1080 62" fill="none" stroke="#E2B48D" stroke-width="1.6"/>
      <polygon points="882,66 896,67 889,79" fill="#FFE07D"/><polygon points="924,69 938,69 931,81" fill="#9EE2B8"/>
      <polygon points="966,70 980,69 973,81" fill="#FF9EB5"/><polygon points="1008,69 1022,67 1015,79" fill="#B5A4FF"/>
      <path d="M1160 62Q1280 75 1400 62" fill="none" stroke="#E2B48D" stroke-width="1.6"/>
      <polygon points="1202,66 1216,67 1209,79" fill="#8CD4FF"/><polygon points="1244,69 1258,69 1251,81" fill="#FF9EB5"/>
      <polygon points="1286,70 1300,69 1293,81" fill="#FFE07D"/><polygon points="1328,69 1342,67 1335,79" fill="#9EE2B8"/>
    </g>
    ${pendant(cart.x + 36, '#f6ce86')}
    ${pendant((meat.x + fish.x) / 2, '#ffce93')}
    ${pendant((fish.x + dairy.x) / 2, '#ffdca2')}
    ${pendant(till.x + 109, '#efb0a0')}
    ${pendant(1420, pink.mid)}
  </g>`;
}

/** 图6 / 图8 / 图10：贴在地板上的通道贴纸（属于地面的一部分，随公共大厅一起在房间剖切时隐藏，位于 y-sorted 之下） */
function publicFloorDecals(): string {
  const staffEntry = MARKET_GATE_OPENINGS.gate_staff_entry;
  const staffLink = MARKET_GATE_OPENINGS.gate_staff_link;
  return `<g data-market-floor-decals="">
    ${renderFloorDecal({ text: 'STAFF ONLY', tone: 'staff', x: staffEntry.linePos - 86, y: (staffEntry.spanMin + staffEntry.spanMax) / 2, width: 116 })}
    ${renderFloorDecal({ text: 'STAFF ONLY', tone: 'staff', x: staffLink.linePos + 72, y: (staffLink.spanMin + staffLink.spanMax) / 2 + 6, width: 110 })}
    ${renderFloorDecal({ text: 'CHECKOUT', subText: '收银通道', tone: 'checkout', x: 1660, y: 396, width: 122 })}
  </g>`;
}

function roomBackdrops(): string {
  return Object.entries(MARKET_ENCLOSURES).map(([room, { x0, y0, x1, y1 }]) => {
    const width = x1 - x0;
    const height = y1 - y0;
    if (room === 'restroom_men' || room === 'restroom_women') {
      const men = room === 'restroom_men';
      const wall = men ? '#E3F7F0' : '#FFE6EF';
      const trim = men ? '#91D9C0' : '#ECA4BF';
      const floor = men ? '#F4FCF8' : '#FFF7FA';
      const floorTop = MARKET_EXTENTS.floor.y0 - y0;
      const center = width / 2;
      const fiber = men ? '#C8F0E3' : '#FFD6E5';
      // The privacy panels occupy the old centre light position. Keep the
      // light above the vanity and the window over the neighbouring dryer.
      const sinkX = MARKET_STATION_MAP.get(men ? 'restroom_sink_men' : 'restroom_sink_women')!.x - x0;
      const dryerX = MARKET_STATION_MAP.get(men ? 'restroom_dryer_men' : 'restroom_dryer_women')!.x - x0;
      return `<g data-market-room-backdrop="${room}" visibility="hidden" transform="translate(${x0} ${y0})">
        <rect width="${width}" height="${height}" fill="${floor}"/>
        <rect y="${floorTop}" width="${width}" height="${height - floorTop}" fill="url(#wallpaper-tile)" opacity=".24"/>
        <rect width="${width}" height="${floorTop}" fill="${wall}"/>
        <rect width="${width}" height="${floorTop}" fill="url(#wallpaper-tile)" opacity=".65"/>
        <rect y="${floorTop - 8}" width="${width}" height="8" fill="${trim}"/>
        <path d="M0 ${floorTop - 7}H${width}" stroke="#FFFFFF" stroke-width="1.5"/>
        ${archedWindow(dryerX - 50, 100)}
        ${pendant(sinkX, men ? mint.mid : pink.mid, 27)}
        <g data-market-restroom-mat="" pointer-events="none">
          ${mat(center, height - 55, fiber, trim)}
        </g>
        <path d="M2 0V${height - 2}H${width - 2}V0" fill="none" stroke="${trim}" stroke-width="4"/>
      </g>`;
    }
    const wall = '#fff2d7', trim = '#f0bc88';
    return `<g data-market-room-backdrop="${room}" visibility="hidden" transform="translate(${x0} ${y0})">
      <rect width="${width}" height="${height}" fill="url(#market-warm-wood)"/>
      <rect width="${width}" height="104" fill="${wall}"/>
      <rect width="${width}" height="104" fill="url(#wallpaper-dot)"/>
      <rect y="96" width="${width}" height="8" fill="${trim}"/>
      <g transform="translate(88 48)">
        <circle r="22" fill="#FFFDF5" stroke="#D59A6C" stroke-width="3"/>
        <path d="M0 0V-12M0 0L8 5" stroke="#7A5236" stroke-width="2.4" stroke-linecap="round"/>
        <circle r="2.5" fill="#F28AA2"/>
      </g>
      <g transform="translate(420 48)">
        <rect x="-36" y="-20" width="72" height="40" rx="6" fill="#F7D9B5" stroke="#C88B59" stroke-width="2"/>
        <rect x="-28" y="-12" width="22" height="16" rx="2" fill="#FFFDF5" stroke="#E0B68D"/>
        <rect x="2" y="-10" width="26" height="14" rx="2" fill="#DDF7EA" stroke="#7EC4A8"/>
        <circle cx="-17" cy="-12" r="2.5" fill="#FF7E82"/><circle cx="15" cy="-10" r="2.5" fill="#FFE066"/>
      </g>
      <rect x="20" y="266" width="144" height="84" rx="18" fill="#DDF4E8" fill-opacity=".82" stroke="#9BD0B8" stroke-width="1.8" stroke-dasharray="6 4"/>
      ${pendant(width * .22, gold.mid)}
      ${pendant(width * .78, gold.mid)}
      <path d="M4 0V${height - 4}H${width - 4}V0" fill="none" stroke="${trim}" stroke-width="8"/>
      <path d="M9 105V${height - 8}M${width - 9} 105V${height - 8}" stroke="#e3a57c" stroke-width="1.3" opacity=".48"/>
    </g>`;
  }).join('');
}

export function renderMarketInterior(): string {
  const table = MARKET_STATION_MAP.get('dining_table')!;
  const entrance = MARKET_PORTAL_POINTS.entrance.wall;
  const exit = MARKET_PORTAL_POINTS.exit.wall;
  return scopeIds(`<g pointer-events="none" aria-hidden="true">
    <defs>
      <linearGradient id="sky" x2="0" y2="1"><stop stop-color="#9cdeff"/><stop offset="1" stop-color="#e8faff"/></linearGradient>
      <linearGradient id="window-light" x2=".45" y2="1">
        <stop stop-color="#fffad8" stop-opacity=".69"/><stop offset="1" stop-color="#fffad8" stop-opacity="0"/>
      </linearGradient>
      <radialGradient id="pendant-glow">
        <stop stop-color="#fff3bd" stop-opacity=".82"/><stop offset="1" stop-color="#fff3bd" stop-opacity="0"/>
      </radialGradient>
      <linearGradient id="dining-rug" x1="0" y1="0" x2=".25" y2="1">
        <stop stop-color="#ffd0cb"/><stop offset="1" stop-color="#f399ab"/>
      </linearGradient>
      <pattern id="market-warm-wood" width="120" height="24" patternUnits="userSpaceOnUse">
        <rect width="120" height="24" fill="#fbe8d3"/>
        <rect width="120" height="12" fill="#fcecd9" opacity=".55"/>
        <path d="M0 .4h120m-120 12h120" fill="none" stroke="#ddac82" stroke-width=".8" opacity=".22"/>
        <path d="M44 .4v12m52 0V24" fill="none" stroke="#ddac82" stroke-width=".7" opacity=".16"/>
        <path d="M6 4q20 -1 30 0m24 14q12 -2 25 0m13 3q9 -1 19 0" fill="none" stroke="#e7b693" stroke-width=".6" opacity=".16"/>
      </pattern>
      <pattern id="wallpaper-dot" width="23" height="23" patternUnits="userSpaceOnUse">
        <circle cx="5" cy="5" r="1.5" fill="#e9a976" opacity=".26"/><circle cx="16" cy="17" r="1.3" fill="#fff" opacity=".75"/>
      </pattern>
      <pattern id="wallpaper-tile" width="36" height="30" patternUnits="userSpaceOnUse">
        <path d="M0 0h36M0 15h36M18 0v15M0 15v15" fill="none" stroke="#8cc9b3" stroke-width="1" opacity=".29"/>
      </pattern>
      <pattern id="wallpaper-petal" width="54" height="44" patternUnits="userSpaceOnUse">
        <rect width="23" height="44" fill="#f9c7d3" opacity=".24"/>
        <g opacity=".55">${petalBlossom(12, 13, 4.2, '#ed9cbb', undefined, gold.fill)}
          ${petalBlossom(39, 35, 3.6, '#f2b2c8', undefined, gold.fill)}</g>
      </pattern>
    </defs>
    <g data-market-public-backdrop="">
      <rect width="${MARKET_WORLD_W}" height="${MARKET_WORLD_H}" fill="url(#market-warm-wood)"/>
      ${publicNorthWall()}
      <rect y="${MARKET_WORLD_H - 12}" width="${MARKET_WORLD_W}" height="12" fill="#eab481"/>
      <path d="M0 ${MARKET_WORLD_H - 11}H${MARKET_WORLD_W}" stroke="#f9d9a8" stroke-width="2.2"/>
      ${mat(entrance.x, entrance.y + 17, '#bce9d0', '#74b99d')}
      ${mat(exit.x, exit.y + 17, '#ffd7e2', '#dc8fa5')}
      <rect x="58" y="218" width="116" height="56" rx="16" fill="#FFF4DE" fill-opacity=".58" stroke="#EBC49B" stroke-width="1.4" stroke-dasharray="6 5"/>
      <rect x="1396" y="352" width="146" height="44" rx="14" fill="#E8F6EE" fill-opacity=".68" stroke="#A7D4C0" stroke-width="1.3" stroke-dasharray="5 4"/>
      <g data-market-dining-rug="" transform="translate(${table.x} ${table.y - 14})">
        <ellipse cx="3" cy="4" rx="103" ry="58" fill="${shadow}" opacity=".14"/>
        <ellipse rx="103" ry="58" fill="url(#dining-rug)" stroke="#e8949a" stroke-width="1.85"/>
        <ellipse rx="95" ry="50" fill="none" stroke="#fff6e9" stroke-width="2" stroke-dasharray="6 4"/>
        ${petalBlossom(-72, 16, 5.6, '#ffe3d5')}
        ${petalBlossom(74, 15, 5.6, '#ffe3d5')}
      </g>
      ${publicFloorDecals()}
    </g>
    ${roomBackdrops()}
  </g>`, svgUid());
}
