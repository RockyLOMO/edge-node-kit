/**
 * 小镇静态地面层（41 号 §4.5 / §10.2 / §10.3）：草坪、地块前庭、人行道、路缘、车行道、
 * 车道线、斑马线与停止线、中央步行广场、公园小径、荷花池和草花丛。
 *
 * 全部几何来自 core/scene/townRoadNetwork / townLayout / townProps 这一份派生数据：
 * - 车行道与人行道用「同一组中心线描不同宽度」得到并集，路口没有内部接缝；
 * - 路口内外路缘用圆角补片补圆，弯道是真实的相切圆弧；
 * - 车道线在路口与斑马线前终止。这里不写任何坐标，只负责把几何画出来。
 * 整层是一次性生成的静态标记，挂在 environment 层，不参与逐帧排序或重绘。
 */
import { svgUid } from '../uid';
import { buildTownRoadNetwork, type CrosswalkGeometry, type TownRoadNetwork } from '../../core/scene/town/townRoadNetwork';
import {
  PLAZA_LAYERS,
  PLAZA_RADIUS,
  ROAD_CROSS_SECTION,
  TOWN_BUILDINGS,
  TOWN_CENTER,
  TOWN_RESERVED_LOTS,
  TOWN_WALK_PATCHES,
  TOWN_WORLD_H,
  TOWN_WORLD_W,
  TOWN_ZONES,
  buildingBaseY,
} from '../../core/scene/town/townLayout';
import { townProps, type TownPropDef } from '../../core/scene/town/townProps';
import { Rng } from '../../core/rng';
import type { SurfaceMemory } from '../../core/scene/weather/worldEnvironment';

/** 50 号 §7.2：小镇各材质的雪 / 湿 / 积水透明度（由全局 SurfaceMemory 推导，不逐树逐栋重画） */
export function townWeatherStyleVars(memory: SurfaceMemory): Readonly<Record<string, string>> {
  const s = memory.snow > 1 ? Math.min(1, memory.snow / 100) : 0;
  const w = memory.wet > 2 ? Math.min(1, memory.wet / 100) : 0;
  const p = memory.puddle > 5 ? Math.min(1, memory.puddle / 100) : 0;
  // 视觉材质系数（§7.2 表）：草地 1.0、人行石板 0.75、车行道 0.50、屋顶 1.1、树冠 0.90、车顶 0.55
  const f = (v: number): string => Math.max(0, Math.min(1, v)).toFixed(2);
  return {
    '--tw-snow-grass': f(s * 0.92),
    '--tw-snow-veil': f(s >= 0.45 ? (s - 0.45) * 0.75 : 0),
    '--tw-snow-paving': f(s * 0.75 * 0.85),
    '--tw-snow-road': f(s * 0.5 * 0.72),
    '--tw-snow-roof': f(s >= 0.15 ? Math.min(1, s * 1.1) : 0),
    '--tw-snow-tree': f(s >= 0.15 ? s * 0.9 : 0),
    '--tw-snow-bus': f(s >= 0.15 ? s * 0.48 : 0),
    '--tw-wet-ground': f(w * 0.14),
    '--tw-wet-road': f(w * 0.24),
    '--tw-wet-bus': f(w >= 0.2 ? w * 0.55 : 0),
    '--tw-puddle-1': f(p > 0 ? 0.45 + p * 0.4 : 0),
    '--tw-puddle-2': f(memory.puddle >= 35 ? 0.5 + p * 0.4 : 0),
  };
}

/** 固定种子的草地雪斑（覆盖整镇草坪，不随帧重排；道路与人行道在其上另叠各自系数） */
function grassSnowOverlayMarkup(): string {
  const rng = new Rng('town-snow-grass-50');
  const spots: string[] = [];
  for (let i = 0; i < 180; i++) {
    const x = 60 + rng.next() * (TOWN_WORLD_W - 120);
    const y = 60 + rng.next() * (TOWN_WORLD_H - 120);
    const rx = 26 + rng.next() * 44;
    const ry = rx * (0.45 + rng.next() * 0.2);
    spots.push(`<ellipse cx="${f1(x)}" cy="${f1(y)}" rx="${f1(rx)}" ry="${f1(ry)}" fill="#FFFFFF" opacity="${(0.5 + rng.next() * 0.42).toFixed(2)}"/>`);
  }
  return `<g class="twg-snow-grass" data-weather-surface="grass-snow">${spots.join('')}</g>
    <rect class="twg-snow-grass-veil" x="0" y="0" width="${TOWN_WORLD_W}" height="${TOWN_WORLD_H}" fill="#FFFFFF"/>`;
}

/** 固定种子的低洼积水（只在合法空地 / 公园步道旁，绝不压建筑、斑马线或车行中心线） */
function townPuddlesMarkup(net: TownRoadNetwork, uid: string): string {
  const rng = new Rng('town-puddles-50');
  const tier1: string[] = [];
  const tier2: string[] = [];
  const inBuilding = (x: number, y: number): boolean =>
    TOWN_BUILDINGS.some((b) => x >= b.x - 24 && x <= b.x + b.width + 24 && y >= b.top - 10 && y <= buildingBaseY(b) + 74);
  for (let tries = 0; tries < 420 && tier1.length + tier2.length < 38; tries++) {
    const x = 140 + rng.next() * (TOWN_WORLD_W - 280);
    const y = 140 + rng.next() * (TOWN_WORLD_H - 280);
    if (inBuilding(x, y)) continue;
    if (net.isOnCrosswalk(x, y) || net.isOnVehicle(x, y)) continue;
    const rx = 18 + rng.next() * 18;
    const ry = 7 + rng.next() * 6;
    const el = `<ellipse cx="${f1(x)}" cy="${f1(y)}" rx="${f1(rx)}" ry="${f1(ry)}" fill="url(#twg_water_${uid})" stroke="#FFFFFF" stroke-width="1.5" stroke-opacity="0.5"/>`;
    if (tier1.length < 16) tier1.push(el);
    else tier2.push(el);
  }
  return `<g class="twg-puddles" data-weather-surface="puddles"><g class="twg-puddle-1">${tier1.join('')}</g><g class="twg-puddle-2">${tier2.join('')}</g></g>`;
}

const C = {
  lawnTop: '#D9F99D',
  lawnMid: '#BBF7D0',
  lawnBottom: '#A7F3D0',
  sidewalk: '#F6EBD6',
  sidewalkLine: '#E6D5B6',
  sidewalkEdge: '#CDB793',
  curb: '#B5A999',
  asphalt: '#D2CCC3',
  dash: '#FFFDF9',
  plaza: '#F7E9CB',
  plazaLine: '#E4D0AA',
  forecourt: '#F9EBD0',
  path: '#F3E2BF',
} as const;

const DISTRICT_TINT: Readonly<Record<string, string>> = {
  home_lane: '#FEF3E2',
  market_square: '#FFF0E0',
  garden_park: '#E3FBE9',
  civic_plaza: '#E9F1FF',
  // 43 号新增四区
  east_home_n: '#FFF1F2',
  east_home_mid: '#EEF2FF',
  south_home: '#F0FDF4',
  east_future: '#F8FAFC',
};

const f1 = (v: number): string => (Math.round(v * 10) / 10).toString();

function defsMarkup(uid: string): string {
  return `<defs>
    <linearGradient id="twg_lawn_${uid}" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${C.lawnTop}"/>
      <stop offset="50%" stop-color="${C.lawnMid}"/>
      <stop offset="100%" stop-color="${C.lawnBottom}"/>
    </linearGradient>
    <radialGradient id="twg_lawnLight_${uid}" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#F3FCCF" stop-opacity="0.85"/>
      <stop offset="100%" stop-color="#F3FCCF" stop-opacity="0"/>
    </radialGradient>
    <pattern id="twg_paving_${uid}" width="46" height="46" patternUnits="userSpaceOnUse">
      <rect width="46" height="46" fill="${C.sidewalk}"/>
      <path d="M0 0H46V46" fill="none" stroke="${C.sidewalkLine}" stroke-width="1.2"/>
    </pattern>
    <pattern id="twg_plaza_${uid}" width="44" height="44" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
      <rect width="44" height="44" fill="${C.plaza}"/>
      <path d="M0 0H44V44" fill="none" stroke="${C.plazaLine}" stroke-width="1.1"/>
    </pattern>
    <linearGradient id="twg_water_${uid}" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#8FE0FC"/>
      <stop offset="60%" stop-color="#5CC8F5"/>
      <stop offset="100%" stop-color="#38BDF8"/>
    </linearGradient>
  </defs>`;
}

function lawnMarkup(uid: string): string {
  const blobs = [
    [700, 1000, 520, 220], [3000, 1000, 560, 230], [760, 1950, 480, 230],
    [3120, 1950, 540, 230], [1480, 2800, 520, 240], [2600, 2860, 500, 220],
    // 43 号新增住宅带的几片亮草
    [5450, 880, 540, 220], [5450, 3060, 560, 230], [2100, 4640, 560, 220], [5450, 4560, 520, 200], [4250, 1430, 150, 420],
  ]
    .map(([x, y, rx, ry]) => `<ellipse cx="${x}" cy="${y}" rx="${rx}" ry="${ry}" fill="url(#twg_lawnLight_${uid})"/>`)
    .join('');
  const districts = TOWN_ZONES.map(
    (z) => `<rect x="${z.minX + 40}" y="${(z.minY ?? 0) + 40}" width="${z.maxX - z.minX - 80}" height="${(z.maxY ?? TOWN_WORLD_H) - (z.minY ?? 0) - 80}" rx="180" fill="${DISTRICT_TINT[z.id] ?? '#FFFFFF'}" opacity="0.34"/>`,
  ).join('');
  // 每栋建筑的前庭：一块略暖的院落草坪，门前步道从中穿过
  const yards = TOWN_BUILDINGS.map((b) => {
    const base = buildingBaseY(b);
    return `<rect x="${b.x - 18}" y="${base + 2}" width="${b.width + 36}" height="56" rx="12" fill="#EAF7C6" opacity="0.9"/>
      <rect x="${b.x - 18}" y="${base + 50}" width="${b.width + 36}" height="8" fill="#DDF1B4" opacity="0.9"/>`;
  }).join('');
  return `<rect x="0" y="0" width="${TOWN_WORLD_W}" height="${TOWN_WORLD_H}" fill="url(#twg_lawn_${uid})"/>
    <g class="twg-lawn-blobs">${blobs}</g>${districts}${yards}`;
}

/** 预留地块（43 号 §4.4）：只画一圈淡虚线和中英文说明，不画任何可进入的建筑、不注册玩法 */
function reservedLotsMarkup(): string {
  return TOWN_RESERVED_LOTS.map(
    (lot) => `<g class="twg-reserved" data-reserved-lot="${lot.id}">
      <rect x="${lot.x}" y="${lot.y}" width="${lot.w}" height="${lot.h}" rx="26" fill="#F8FAFC" opacity="0.3"/>
      <rect x="${lot.x}" y="${lot.y}" width="${lot.w}" height="${lot.h}" rx="26" fill="none" stroke="#94A3B8" stroke-width="3" stroke-dasharray="16 12" opacity="0.7"/>
      <text x="${lot.x + lot.w / 2}" y="${lot.y + lot.h / 2}" text-anchor="middle" font-size="30" font-weight="800" fill="#64748B" opacity="0.6" font-family="var(--font-cute)" data-artwork-text="true">${lot.en} · ${lot.zh}</text>
    </g>`,
  ).join('');
}

/** 人行道：外缘描边 → 铺装填充 → 路口外角圆角补片；之后是广场、小径、门前步道等纯步行面 */
function walkwayMarkup(net: TownRoadNetwork, uid: string): string {
  const outer = net.chains[0].outer;
  const center = net.roadCenterPath;
  const plazaRing = (PLAZA_LAYERS.walkInner + PLAZA_LAYERS.walkOuter) / 2;
  const plaza = `
    <circle cx="${TOWN_CENTER.x}" cy="${TOWN_CENTER.y}" r="${PLAZA_LAYERS.apron}" fill="url(#twg_plaza_${uid})" stroke="${C.plazaLine}" stroke-width="2"/>
    <circle cx="${TOWN_CENTER.x}" cy="${TOWN_CENTER.y}" r="${plazaRing}" fill="none" stroke="url(#twg_plaza_${uid})" stroke-width="${f1(PLAZA_LAYERS.walkOuter - PLAZA_LAYERS.walkInner)}"/>
    <circle cx="${TOWN_CENTER.x}" cy="${TOWN_CENTER.y}" r="${f1(PLAZA_LAYERS.walkInner)}" fill="none" stroke="${C.plazaLine}" stroke-width="2"/>
    <circle cx="${TOWN_CENTER.x}" cy="${TOWN_CENTER.y}" r="${f1(PLAZA_LAYERS.walkOuter)}" fill="none" stroke="${C.plazaLine}" stroke-width="2"/>`;
  const spokes = [0, 90, 180, 270]
    .map((deg) => {
      const rad = (deg * Math.PI) / 180;
      const x1 = TOWN_CENTER.x + Math.cos(rad) * (PLAZA_LAYERS.apron - 6);
      const y1 = TOWN_CENTER.y + Math.sin(rad) * (PLAZA_LAYERS.apron - 6);
      const x2 = TOWN_CENTER.x + Math.cos(rad) * (PLAZA_LAYERS.walkInner + 6);
      const y2 = TOWN_CENTER.y + Math.sin(rad) * (PLAZA_LAYERS.walkInner + 6);
      return `<path d="M${f1(x1)} ${f1(y1)}L${f1(x2)} ${f1(y2)}" stroke="${C.plaza}" stroke-width="${PLAZA_LAYERS.spokeHalf * 2}" stroke-linecap="butt"/>`;
    })
    .join('');
  const connectors = [45, 135, 225, 315]
    .map((deg) => {
      const rad = (deg * Math.PI) / 180;
      const x1 = TOWN_CENTER.x + Math.cos(rad) * (PLAZA_LAYERS.walkOuter - 16);
      const y1 = TOWN_CENTER.y + Math.sin(rad) * (PLAZA_LAYERS.walkOuter - 16);
      const x2 = TOWN_CENTER.x + Math.cos(rad) * (PLAZA_RADIUS + 6);
      const y2 = TOWN_CENTER.y + Math.sin(rad) * (PLAZA_RADIUS + 6);
      return `<path d="M${f1(x1)} ${f1(y1)}L${f1(x2)} ${f1(y2)}" stroke="${C.plaza}" stroke-width="${PLAZA_LAYERS.connectorHalf * 2}" stroke-linecap="butt"/>`;
    })
    .join('');
  const paths = net.pedestrianPaths
    .map((p) => `<path d="${p.d}" fill="none" stroke="${C.sidewalkEdge}" stroke-width="${p.width + 3}" stroke-linecap="round" stroke-linejoin="round"/>
      <path d="${p.d}" fill="none" stroke="${C.path}" stroke-width="${p.width}" stroke-linecap="round" stroke-linejoin="round"/>`)
    .join('');
  const paved = [...net.forecourts.map((f) => ({ x: f.x, y: f.y, w: f.width, h: f.height, fill: C.forecourt })), ...TOWN_WALK_PATCHES.map((p) => ({ x: p.x, y: p.y, w: p.w, h: p.h, fill: C.forecourt }))]
    .map((r) => `<rect x="${f1(r.x)}" y="${f1(r.y)}" width="${f1(r.w)}" height="${f1(r.h)}" fill="${r.fill}" stroke="${C.sidewalkLine}" stroke-width="1.4"/>`)
    .join('');
  return `
    <g class="twg-walk-edge">
      <path d="${center}" fill="none" stroke="${C.sidewalkEdge}" stroke-width="${f1(outer * 2 + 3)}" stroke-linejoin="round"/>
      <path d="${net.fillets.sidewalk}" fill="none" stroke="${C.sidewalkEdge}" stroke-width="3"/>
    </g>
    <g class="twg-walk">
      <path d="${center}" fill="none" stroke="url(#twg_paving_${uid})" stroke-width="${f1(outer * 2)}" stroke-linejoin="round"/>
      <path d="${net.fillets.sidewalk}" fill="${C.sidewalk}"/>
      ${plaza}${spokes}${connectors}${paved}${paths}
    </g>
    <g class="twg-snow-paving" data-weather-surface="paving-snow">
      <path d="${center}" fill="none" stroke="#FFFFFF" stroke-width="${f1(outer * 2 - 4)}" stroke-linejoin="round"/>
      <path d="${net.fillets.sidewalk}" fill="#FFFFFF"/>
      <circle cx="${TOWN_CENTER.x}" cy="${TOWN_CENTER.y}" r="${PLAZA_LAYERS.apron}" fill="#FFFFFF"/>
      <circle cx="${TOWN_CENTER.x}" cy="${TOWN_CENTER.y}" r="${plazaRing}" fill="none" stroke="#FFFFFF" stroke-width="${f1(PLAZA_LAYERS.walkOuter - PLAZA_LAYERS.walkInner)}"/>
    </g>`;
}

/** 车行面：路缘描边 → 沥青填充 → 路口内角圆角补片 */
function roadwayMarkup(net: TownRoadNetwork): string {
  const { vehicleHalf, curb } = net.chains[0];
  const center = net.roadCenterPath;
  return `
    <g class="twg-curb">
      <path d="${center}" fill="none" stroke="${C.curb}" stroke-width="${f1((vehicleHalf + curb) * 2)}" stroke-linejoin="round"/>
      <path d="${net.fillets.curb}" fill="none" stroke="${C.curb}" stroke-width="${curb * 2}"/>
    </g>
    <g class="twg-road">
      <path d="${center}" fill="none" stroke="${C.asphalt}" stroke-width="${f1(vehicleHalf * 2)}" stroke-linejoin="round"/>
      <path d="${net.fillets.asphalt}" fill="${C.asphalt}"/>
    </g>
    <g class="twg-wet-road" data-weather-surface="road-wet">
      <path d="${center}" fill="none" stroke="#1E3A5F" stroke-width="${f1(vehicleHalf * 2)}" stroke-linejoin="round"/>
      <path d="${net.fillets.asphalt}" fill="#1E3A5F"/>
    </g>
    <g class="twg-snow-road" data-weather-surface="road-snow">
      <path d="${center}" fill="none" stroke="#FFFFFF" stroke-width="${f1(vehicleHalf * 2 - 6)}" stroke-linejoin="round"/>
      <path d="${net.fillets.asphalt}" fill="#FFFFFF"/>
    </g>`;
}

function crosswalkMarkup(c: CrosswalkGeometry): string {
  const stripes: string[] = [];
  for (let x = -c.span + 9; x <= c.span - 9; x += 18) {
    stripes.push(`<rect x="${f1(x - 4.5)}" y="-27" width="9" height="54" rx="2.5"/>`);
  }
  return `<g class="twg-crosswalk" data-crosswalk="${c.id}" transform="translate(${f1(c.x)} ${f1(c.y)}) rotate(${c.rotation})" fill="${C.dash}" opacity="0.92">${stripes.join('')}</g>`;
}

/** 直路斑马线前的停止线（右侧通行：来车车道在靠近路口的一侧） */
function stopLineMarkup(c: CrosswalkGeometry): string {
  const half = ROAD_CROSS_SECTION.main.vehicleHalf;
  const laneIn = 8;
  const laneOut = half - 8;
  if (c.id.startsWith('cw_ring')) return '';
  const ns = Math.abs(c.rotation) === 90;
  return ns
    ? `<g class="twg-stop" fill="${C.dash}" opacity="0.8">
        <rect x="${f1(c.x - 44)}" y="${f1(c.y + laneIn)}" width="5" height="${f1(laneOut - laneIn)}"/>
        <rect x="${f1(c.x + 39)}" y="${f1(c.y - laneOut)}" width="5" height="${f1(laneOut - laneIn)}"/>
      </g>`
    : `<g class="twg-stop" fill="${C.dash}" opacity="0.8">
        <rect x="${f1(c.x - laneOut)}" y="${f1(c.y - 44)}" width="${f1(laneOut - laneIn)}" height="5"/>
        <rect x="${f1(c.x + laneIn)}" y="${f1(c.y + 39)}" width="${f1(laneOut - laneIn)}" height="5"/>
      </g>`;
}

function pondMarkup(p: TownPropDef): string {
  const rx = p.rx ?? 130;
  const ry = p.ry ?? 78;
  const leaves = [[-58, -12, 20], [-22, 18, 24], [30, -22, 21], [62, 14, 19], [8, -4, 17], [78, -14, 15]]
    .map(([x, y, r], i) => `<g transform="translate(${p.x + Number(x)} ${p.y + Number(y)})"><ellipse rx="${r}" ry="${f1(Number(r) * 0.62)}" fill="${i % 2 ? '#4ADE80' : '#34D399'}" stroke="#16A34A" stroke-width="1.6"/><path d="M0 0L${r} ${f1(-Number(r) * 0.2)}" stroke="#16A34A" stroke-width="1.6"/></g>`)
    .join('');
  const flowers = [[-40, 4, '#F9A8D4'], [44, -8, '#FBCFE8']]
    .map(([x, y, color]) => `<g transform="translate(${p.x + Number(x)} ${p.y + Number(y)})">${[0, 72, 144, 216, 288].map((deg) => `<ellipse cx="${f1(6 * Math.cos((deg * Math.PI) / 180))}" cy="${f1(6 * Math.sin((deg * Math.PI) / 180))}" rx="5" ry="3.2" fill="${color}" stroke="#EC4899" stroke-width="1"/>`).join('')}<circle r="3.4" fill="#FDE047"/></g>`)
    .join('');
  return `<g class="twg-pond" data-prop="${p.id}">
    <ellipse cx="${p.x}" cy="${f1(p.y + 5)}" rx="${rx + 14}" ry="${ry + 12}" fill="#EAD9A6"/>
    <ellipse cx="${p.x}" cy="${p.y}" rx="${rx + 7}" ry="${ry + 6}" fill="#D6E8A8"/>
    <ellipse cx="${p.x}" cy="${p.y}" rx="${rx}" ry="${ry}" fill="url(#twg_water_UID)" stroke="#38BDF8" stroke-width="3"/>
    <ellipse cx="${f1(p.x - rx * 0.35)}" cy="${f1(p.y - ry * 0.35)}" rx="${f1(rx * 0.4)}" ry="${f1(ry * 0.28)}" fill="#FFFFFF" opacity="0.32"/>
    <ellipse cx="${f1(p.x + rx * 0.3)}" cy="${f1(p.y + ry * 0.3)}" rx="34" ry="9" fill="none" stroke="#FFFFFF" stroke-width="1.6" opacity="0.5"/>
    <g class="tw-pond-ripples" fill="none" stroke="#FFFFFF" stroke-width="1.8" opacity="0">
      <ellipse cx="${f1(p.x - 42)}" cy="${f1(p.y - 14)}" rx="16" ry="6"/><ellipse cx="${f1(p.x + 22)}" cy="${f1(p.y + 18)}" rx="20" ry="7"/><ellipse cx="${f1(p.x - 4)}" cy="${f1(p.y - 26)}" rx="12" ry="4.5"/>
    </g>
    ${leaves}${flowers}
  </g>`;
}

function grassMarkup(grass: readonly TownPropDef[]): string {
  return grass.map((g) => `<use href="#twp_grass_${g.variant ?? 0}" x="${g.x}" y="${g.y}"/>`).join('');
}

let cached: { markup: string; uid: string } | null = null;

/** 地面层全部标记（含 defs）。uid 用于隔离渐变 / 图案 id。 */
export function townGroundMarkup(): { markup: string; uid: string } {
  if (cached) return cached;
  const net = buildTownRoadNetwork();
  const uid = svgUid();
  const pond = townProps().byId('pond')!;
  const markup = `${defsMarkup(uid)}${lawnMarkup(uid)}
    <g class="twg-ground" data-town-ground="true">
      ${grassSnowOverlayMarkup()}
      ${reservedLotsMarkup()}
      ${walkwayMarkup(net, uid)}
      ${roadwayMarkup(net)}
      <g class="twg-markings">
        <path d="${net.dashPath}" fill="none" stroke="${C.dash}" stroke-width="3" stroke-linecap="round" opacity="0.78"/>
        ${net.crosswalks.map((c) => stopLineMarkup(c) + crosswalkMarkup(c)).join('')}
      </g>
      <rect class="twg-wet-ground" x="0" y="0" width="${TOWN_WORLD_W}" height="${TOWN_WORLD_H}" fill="#1E3A5F"/>
      ${townPuddlesMarkup(net, uid)}
      ${pondMarkup(pond).replaceAll('twg_water_UID', `twg_water_${uid}`)}
      <g class="twg-grass" pointer-events="none">${grassMarkup(townProps().byKind('town.grass_cluster'))}</g>
    </g>`;
  cached = { markup, uid };
  return cached;
}
