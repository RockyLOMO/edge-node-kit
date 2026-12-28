/**
 * 50 号 §4：小屋院子（同一张地图右侧接出来的连续院子）的画法——天空、围栏、草地、步道、自动门和固定设施。
 *
 * - 纯字符串生成，零 DOM 依赖；几何全部取自 core/room.ts 的 GARDEN（和导航、摆放用的格位同源）；
 * - 背景层（天空 / 草地 / 步道 / 泳池 / 花坛）画在人物后面；树、长椅、灯、宠物小屋、许愿池按脚底高度参与前后排序；
 * - 自动门的两片玻璃沿斜轨反向滑开；远端墙柱垂直衔接厨房后墙；
 * - 夜灯跟房间自己的 is-day / is-evening / is-night 走（真实世界时钟），不另设计时器。
 */
import { GARDEN, ROOM_H } from '../../core/home/room';
import { doorLineX } from '../../core/scene/interaction/autoDoor';
import { gardenWallCenterX } from '../../core/scene/home/homeLayout';
import { groundSpanSortY, slidingLeafSortY } from '../../ui/scene/rendering/sceneDepth';
import { glassSheen, groundShadow, heartMotif, HOME_STYLE, petalBlossom, sparkle4 } from './homeStyle';

import { renderSlidingDoorLeaves } from '../objects/door';

const g = GARDEN;

/**
 * 院子的地表状况（50 号 §7.2 的视觉档位，来自 worldEnvironment 的 surfaceLevels）：
 * snow 0..4（没有 / 零星白斑 / 薄层 / 明显覆盖 / 厚层）、wet 0..3、puddle 0..2。不传 = 没有雪也没有水。
 * 积雪是游戏里的覆盖程度，不是真实雪深。
 */
export interface GardenSurface {
  readonly snow: number;
  readonly wet: number;
  readonly puddle: number;
}
export const NO_GARDEN_SURFACE: GardenSurface = { snow: 0, wet: 0, puddle: 0 };

/** 每一档的覆盖程度：草地 1.0，步道乘 0.75，屋顶 1.1，树冠 / 花坛 0.9（§7.2 的表） */
const SNOW_COVER = [0, 0.14, 0.38, 0.66, 0.92] as const;
const WET_DARKEN = [0, 0.05, 0.11, 0.17] as const;
const snowOf = (s: GardenSurface, factor = 1): number => Math.min(1, SNOW_COVER[Math.max(0, Math.min(4, s.snow))] * factor);

// The door line, the threshold, and the solid wall share the home layout's slope.
export const GARDEN_DOOR_SLANT_K: number = g.door.slant;
const slantX = (y: number): number => doorLineX(g.door, y);
export const GARDEN_DOOR_SLANT_TOP_X = slantX(g.floorTop);
const PARTITION_EDGE = '#BC936F';

const gardenPartition = { width: g.partitionWidth };
type PartitionArt = { sortY: number; markup: string };

function gardenCanopyClipId(tag: string): string {
  return `gardenExterior_${tag}`;
}

const rnd = (seed: number): number => {
  // 稳定的伪随机（草地草叶、花坛里的花用）：同一个位置每次画出来都一样
  const x = Math.sin(seed * 127.1 + 311.7) * 43758.5453;
  return x - Math.floor(x);
};

/** 天空、围栏、草地、步道、泳池池底、花坛——都在人物后面 */
/** 草地上雪斑的位置（0..1 的比例坐标）和基础大小：固定种子，不随帧重排 */
const SNOW_PATCHES: readonly (readonly [number, number, number])[] = Array.from({ length: 56 }, (_, i) => [rnd(i * 3 + 101), rnd(i * 3 + 102), 10 + rnd(i * 3 + 103) * 16]);
/** 积水的固定低洼处（世界坐标，62 号 V3 右移 +280u）：步道拐角两边、长椅前、许愿池前、垫子旁边 */
const PUDDLE_SPOTS: readonly (readonly [number, number, number, number])[] = [
  [1376, 214, 15, 5],
  [1398, 252, 12, 4.5],
  [1464, 304, 16, 5],
  [1644, 286, 12, 4],
  [1750, 246, 13, 4.5],
  [1342, 322, 14, 4.5],
  [1600, 342, 15, 4.5],
  [1860, 300, 12, 4],
];

export function renderGardenBackdrop(tag: string, surface: GardenSurface = NO_GARDEN_SURFACE, _butterflies = false): { defs: string; markup: string } {
  const x0 = g.minX;
  const visX0 = gardenWallCenterX(g.floorTop);
  const skyX0 = gardenWallCenterX(0);
  const x1 = g.maxX;
  const top = g.floorTop;
  const bottom = g.floorBottom;
  const pool = g.pool;
  // 草地：柔和嫩绿草叶（避开泳池范围）+ 小雏菊散落在草坪边缘
  const blades: string[] = [];
  for (let i = 0; i < 120; i++) {
    const bx = x0 + 18 + rnd(i * 2 + 1) * (x1 - x0 - 36);
    const by = top + 14 + rnd(i * 2 + 2) * (bottom - top - 26);
    if (bx > pool.minX - 10 && bx < pool.maxX + 10 && by > pool.minY - 6 && by < pool.maxY + 8) continue;
    blades.push(`<path d="M${bx.toFixed(1)} ${by.toFixed(1)} q2 -6 1 -9 M${(bx + 3).toFixed(1)} ${by.toFixed(1)} q3 -5 6 -7" stroke="#5EB86B" stroke-width="1.5" stroke-linecap="round" fill="none" opacity="0.46"/>`);
  }
  // 步道：奶油蜜色石板踏步 + 偶尔点缀小鹅卵石（门 → 池前 → 许愿池 → 宠物小屋）
  const pathD = g.path.map((pt, i) => `${i ? 'L' : 'M'}${pt.x} ${pt.y}`).join(' ');
  const stones = g.path.slice(1).map((end, i) => {
    const start = g.path[i];
    const count = Math.round(Math.hypot(end.x - start.x, end.y - start.y) / 42);
    return Array.from({ length: count }, (_, j) => {
      const t = (j + 0.5) / count;
      const x = start.x + (end.x - start.x) * t;
      const y = start.y + (end.y - start.y) * t;
      const rx = 12.5 + ((i + j) % 3) * 1.4;
      const ry = 8.8 + ((i * 2 + j) % 2);
      const fill = (i + j) % 2 === 0 ? HOME_STYLE.wood.cream : '#FDEED6';
      const pebble = (i + j) % 3 === 0 ? `<circle cx="${(x + rx + 2).toFixed(1)}" cy="${(y + 4).toFixed(1)}" r="2.2" fill="${HOME_STYLE.cream}" stroke="#DEC09A" stroke-width="1"/>` : '';
      return `<ellipse cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" rx="${rx.toFixed(1)}" ry="${ry.toFixed(1)}" fill="${fill}" stroke="#DFBE91" stroke-width="1.5"/>${pebble}`;
    }).join('');
  }).join('');
  // 花坛：暖蜜木框（去除粗白贴纸边）+ 可爱五瓣糖果小花与绿叶
  const FLOWER_STYLES: ReadonlyArray<readonly [string, string]> = [
    [HOME_STYLE.pink.mid, HOME_STYLE.pink.stroke],
    [HOME_STYLE.gold.fill, HOME_STYLE.gold.stroke],
    [HOME_STYLE.lavender.fill, HOME_STYLE.lavender.stroke],
    [HOME_STYLE.sky.fill, HOME_STYLE.sky.trim],
    [HOME_STYLE.white, HOME_STYLE.pink.mid],
    [HOME_STYLE.pink.fill, HOME_STYLE.pink.stroke],
  ];
  const flowerBeds = g.flowers
    .map((bed, bi) => {
      const w = bed.maxX - bed.minX;
      const h = bed.maxY - bed.minY;
      const flowers: string[] = [];
      for (let i = 0; i < 10; i++) {
        const fx = bed.minX + 8 + rnd(bi * 11 + i * 3) * (w - 16);
        const fy = bed.minY + 5 + rnd(bi * 11 + i * 3 + 1) * (h - 10);
        const [pf, ps] = FLOWER_STYLES[Math.floor(rnd(bi * 11 + i * 3 + 2) * FLOWER_STYLES.length) % FLOWER_STYLES.length];
        flowers.push(`<ellipse cx="${(fx - 3).toFixed(1)}" cy="${(fy + 3).toFixed(1)}" rx="3.4" ry="1.8" fill="${HOME_STYLE.leaf.mid}" transform="rotate(-24 ${fx.toFixed(1)} ${fy.toFixed(1)})"/>${petalBlossom(fx, fy, 4.4, pf, ps)}`);
      }
      return `<g class="garden-flower-bed" data-home-prop="${bed.id}" data-word-en="Flower Bed" data-word-zh="花坛" data-sort-y="${bed.maxY.toFixed(1)}">
        <rect x="${bed.minX}" y="${bed.minY + 2}" width="${w}" height="${h}" rx="7" fill="rgba(75,110,65,0.16)"/>
        <rect x="${bed.minX}" y="${bed.minY}" width="${w}" height="${h}" rx="7" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.caramel}" stroke-width="2"/>
        <rect x="${bed.minX + 4}" y="${bed.minY + 3.5}" width="${w - 8}" height="${h - 7}" rx="4" fill="#AE7B56" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1"/>
        <line x1="${bed.minX + 4}" y1="${bed.maxY - 1.5}" x2="${bed.maxX - 4}" y2="${bed.maxY - 1.5}" stroke="${HOME_STYLE.wood.fill}" stroke-width="1.2" opacity="0.6"/>
        ${flowers.join('')}
      </g>`;
    })
    .join('');

  const defs = `<linearGradient id="gardenSky_${tag}" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" style="stop-color: var(--ov-sky-top, #AEE3FF)"/>
      <stop offset="70%" style="stop-color: var(--ov-sky-horizon, #DDF4FF)"/>
      <stop offset="100%" style="stop-color: var(--ov-sky-horizon, #EFFBFF)"/>
    </linearGradient>
    <linearGradient id="gardenGrass_${tag}" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" style="stop-color: var(--ov-ground-top, #AEEC87)"/>
      <stop offset="100%" style="stop-color: var(--ov-ground-bottom, #8FDD70)"/>
    </linearGradient>
    <linearGradient id="gardenWater_${tag}" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" style="stop-color: var(--ov-water-top, #8FE0FF)"/>
      <stop offset="100%" style="stop-color: var(--ov-water-bottom, #45BDF5)"/>
    </linearGradient>
    <clipPath id="${gardenCanopyClipId(tag)}" clipPathUnits="userSpaceOnUse">
      <polygon points="${gardenWallCenterX(0) + g.partitionWidth / 2},0 ${x1 + 300},0 ${x1 + 300},${bottom}
        ${gardenWallCenterX(bottom) + g.partitionWidth / 2},${bottom} ${gardenWallCenterX(g.door.y1) + g.partitionWidth / 2},${g.door.y1}"/>
    </clipPath>`;

  const picket = (x: number, y: number, height: number): string =>
    `<path d="M${x} ${y + height} V${y + 7} Q${x + 5} ${y - 2} ${x + 10} ${y + 7} V${y + height} Z" fill="${HOME_STYLE.cream}" stroke="#DFBA8A" stroke-width="1.4" stroke-linejoin="round"/>`;
  const topFence: string[] = [];
  for (let x = visX0 + 8; x < x0 + 16; x += 16) {
    topFence.push(picket(x, top - 26, 26));
  }
  for (let x = x0 + 16; x < x1 - 6; x += 16) {
    topFence.push(picket(x, top - 26, 26));
    if ((x - x0) % 128 === 16) {
      topFence.push(`<rect x="${x - 2}" y="${top - 28}" width="14" height="28" rx="2.5" fill="${HOME_STYLE.wood.cream}" stroke="#D9A36B" stroke-width="1.4"/><circle cx="${x + 5}" cy="${top - 30}" r="3.4" fill="${HOME_STYLE.gold.mid}" stroke="${HOME_STYLE.wood.deep}" stroke-width="1.2"/>`);
    }
  }
  const rightFence: string[] = [];
  for (let y = top - 6; y < bottom - 8; y += 18) rightFence.push(`<rect x="${x1 - 14}" y="${y}" width="14" height="10" rx="3" fill="${HOME_STYLE.cream}" stroke="#DFBA8A" stroke-width="1.4"/>`);
  const bottomHedge: string[] = [];
  // 平滑连续的底部草篱（先统一画柔和绿边与主体，再点缀浅绿高光与小花，彻底消除鱼鳞圆圈重叠感）
  const hedgeBack: string[] = [];
  const hedgeMain: string[] = [];
  const hedgeTop: string[] = [];
  for (let x = x0 + 36; x < x1 - 4; x += 26) {
    hedgeBack.push(`<circle cx="${x}" cy="${bottom - 3}" r="11.5" fill="${HOME_STYLE.leaf.deep}"/>`);
    hedgeMain.push(`<circle cx="${x}" cy="${bottom - 3}" r="9.8" fill="${HOME_STYLE.leaf.mid}"/><circle cx="${x + 13}" cy="${bottom - 1}" r="8.2" fill="${HOME_STYLE.leaf.fill}"/>`);
    if (x % 52 === 36) hedgeTop.push(petalBlossom(x + 2, bottom - 4, 2.8, HOME_STYLE.pink.fill, HOME_STYLE.pink.trim));
  }
  bottomHedge.push(`${hedgeBack.join('')}${hedgeMain.join('')}${hedgeTop.join('')}`);

  // 50 号 §7.2：草地上的雪——零星的白斑，雪越大越多、越连成片；步道上的雪单独画（系数 0.75）
  const grassSnow = surface.snow >= 1 ? SNOW_PATCHES.slice(0, [0, 14, 26, 40, 56][surface.snow] ?? 56) : [];
  const groundSnow =
    grassSnow.length > 0
      ? `<g class="garden-snow-ground" data-snow="${surface.snow}">` +
        grassSnow
          .map(([fx, fy, r], i) => {
            const px = x0 + 14 + fx * (x1 - x0 - 28);
            const py = top + 8 + fy * (bottom - top - 16);
            const rr = r * (0.55 + snowOf(surface) * 0.7);
            return `<ellipse cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" rx="${rr.toFixed(1)}" ry="${(rr * 0.52).toFixed(1)}" fill="#FFFFFF" opacity="${Math.min(0.95, 0.3 + rnd(i * 7 + 5) * 0.35 + snowOf(surface) * 0.4).toFixed(2)}"/>`;
          })
          .join('') +
        (surface.snow >= 3 ? `<rect x="${visX0}" y="${top}" width="${x1 - visX0}" height="${bottom - top}" fill="#FFFFFF" opacity="${(snowOf(surface) - 0.5).toFixed(2)}"/>` : '') +
        '</g>'
      : '';
  const pathSnow = surface.snow >= 1 ? `<path d="${pathD}" fill="none" stroke="#FFFFFF" stroke-width="46" stroke-linecap="round" stroke-linejoin="round" opacity="${snowOf(surface, 0.75).toFixed(2)}"/>` : '';
  const bedSnow = surface.snow >= 2 ? `<g class="garden-snow-beds" opacity="${snowOf(surface, 0.9).toFixed(2)}">${g.flowers.map((bed) => `<rect x="${bed.minX + 2}" y="${bed.minY + 1}" width="${bed.maxX - bed.minX - 4}" height="${(bed.maxY - bed.minY) * 0.5}" rx="7" fill="#FFFFFF"/>`).join('')}</g>` : '';
  // 湿润：整片地面压暗一点；积水：固定几处低洼（步道边、草坪上），不挡门、不挡脚印
  const wetShade = surface.wet >= 1 ? `<rect class="garden-wet" data-wet="${surface.wet}" x="${visX0}" y="${top}" width="${x1 - visX0}" height="${bottom - top}" fill="#1E3A5F" opacity="${WET_DARKEN[Math.min(3, surface.wet)]}"/>` : '';
  const puddles =
    surface.puddle >= 1
      ? `<g class="garden-puddles" data-puddle="${surface.puddle}">` +
        PUDDLE_SPOTS.slice(0, surface.puddle >= 2 ? PUDDLE_SPOTS.length : 3)
          .map(([px, py, rx, ry]) => `<ellipse cx="${px}" cy="${py}" rx="${rx}" ry="${ry}" fill="url(#gardenWater_${tag})" stroke="#FFFFFF" stroke-width="1.4" stroke-opacity="0.55"/>`)
          .join('') +
        '</g>'
      : '';

  const markup = `<g class="garden-backdrop" data-garden="true" data-snow="${surface.snow}" data-wet="${surface.wet}" data-puddle="${surface.puddle}">
    <!-- 天空延伸到厨房墙角，与竖直墙柱衔接。 -->
    <rect x="${x1}" y="0" width="300" height="${top}" fill="url(#gardenSky_${tag})"/>
    <rect x="${skyX0}" y="0" width="${x1 - skyX0}" height="${top}" fill="url(#gardenSky_${tag})"/>
    <circle class="garden-sun" cx="${x1 - 124}" cy="30" r="17" fill="#FFF3B0" stroke="#FDE68A" stroke-width="3" style="opacity: var(--ov-sun-opacity, 1)"/>
    <g class="garden-moon" style="opacity: var(--ov-moon-opacity, 0)">
      <circle cx="${x1 - 140}" cy="32" r="15" fill="#FEF9C3" stroke="#FDE68A" stroke-width="1.6"/>
      <circle cx="${x1 - 134}" cy="28" r="12" style="fill: var(--ov-sky-top, #202F56)"/>
    </g>
    <g class="garden-stars" fill="#FEF9C3" style="opacity: var(--ov-star-opacity, 0)">
      <circle cx="${x0 + 68}" cy="22" r="2.0"/><circle cx="${x0 + 148}" cy="44" r="1.6"/>
      <circle cx="${x0 + 236}" cy="18" r="2.2"/><circle cx="${x0 + 324}" cy="38" r="1.5"/>
      <circle cx="${x0 + 412}" cy="24" r="2.0"/><circle cx="${x0 + 492}" cy="48" r="1.7"/>
      <circle cx="${x0 + 626}" cy="20" r="2.1"/><circle cx="${x0 + 668}" cy="42" r="1.5"/>
    </g>
    <g fill="#FFFFFF" opacity="0.9">
      <path d="M${x0 + 170} 40 Q${x0 + 164} 29 ${x0 + 177} 26 Q${x0 + 183} 14 ${x0 + 200} 18 Q${x0 + 214} 12 ${x0 + 225} 23 Q${x0 + 239} 25 ${x0 + 234} 40 Z"/>
      <path d="M${x0 + 356} 66 Q${x0 + 351} 57 ${x0 + 362} 54 Q${x0 + 368} 44 ${x0 + 382} 48 Q${x0 + 394} 43 ${x0 + 402} 53 Q${x0 + 414} 55 ${x0 + 409} 66 Z"/>
      <path d="M${x0 + 516} 34 Q${x0 + 512} 26 ${x0 + 522} 24 Q${x0 + 528} 15 ${x0 + 540} 19 Q${x0 + 550} 17 ${x0 + 554} 26 Q${x0 + 563} 28 ${x0 + 558} 34 Z" opacity="0.82"/>
    </g>
    <!-- 草地 -->
    <rect x="${x1}" y="${top}" width="300" height="${bottom - top}" fill="url(#gardenGrass_${tag})"/>
    <rect x="${visX0}" y="${top}" width="${x1 - visX0}" height="${bottom - top}" fill="url(#gardenGrass_${tag})"/>
    <!-- 50 号 §7.2：草地上的雪（在草叶和步道下面） -->
    ${groundSnow}
    <g>${blades.join('')}
      ${Array.from({ length: 20 }, (_, i) => {
        const fx = x0 + 28 + i * 34;
        const fy = i % 2 === 0 ? 280 + rnd(i + 41) * 28 : 138 + rnd(i + 67) * 32;
        if (fx > g.fountain.minX - 14 && fx < g.fountain.maxX + 14 && fy > g.fountain.minY - 12) return '';
        if (fx > pool.minX - 14 && fx < pool.maxX + 14 && fy > pool.minY - 10 && fy < pool.maxY + 14) return '';
        if (fx > g.bench.minX - 12 && fx < g.bench.maxX + 12 && fy > 258 && fy < 326) return '';
        const [pf, ps] = FLOWER_STYLES[i % FLOWER_STYLES.length];
        return `<g class="garden-wildflower" style="--wf-delay:${(i * -0.45).toFixed(2)}s" transform="translate(${fx.toFixed(1)} ${fy.toFixed(1)})"><path d="M0 4 V-4 M0 4 L-4 1 M0 3 L3.5 0.5" stroke="${HOME_STYLE.leaf.deep}" stroke-width="1.3" stroke-linecap="round"/>${petalBlossom(0, -4, 4.2, pf, ps)}</g>`;
      }).join('')}
    </g>
    <!-- 步道（颜色随五时段 --ov-path 联动） -->
    <path d="${pathD}" fill="none" stroke="#DEC5A0" stroke-width="52" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="${pathD}" fill="none" style="stroke: var(--ov-path, #E8D5B8)" stroke-width="44" stroke-linecap="round" stroke-linejoin="round"/>
    <!-- 步道上的雪（系数 0.75） -->
    ${stones}
    ${pathSnow}
    ${wetShade}${puddles}
    <!-- 泳池：奶油砂岩砖沿 + 波光池水（无粗白贴纸框） -->
    <g class="garden-pool" data-home-prop="garden_pool" data-word-en="Swimming Pool" data-word-zh="泳池" data-sort-y="${pool.maxY}">
      <rect x="${pool.minX}" y="${pool.minY + 3}" width="${pool.maxX - pool.minX}" height="${pool.maxY - pool.minY}" rx="22" fill="rgba(65,105,75,0.16)"/>
      <rect x="${pool.minX}" y="${pool.minY}" width="${pool.maxX - pool.minX}" height="${pool.maxY - pool.minY}" rx="22" fill="${HOME_STYLE.wood.cream}" stroke="#DFB684" stroke-width="2.4"/>
      <path d="M${pool.minX + 36} ${pool.minY} V${pool.minY + 7} M${pool.minX + 76} ${pool.minY} V${pool.minY + 7} M${pool.minX + 120} ${pool.minY} V${pool.minY + 7} M${pool.minX + 164} ${pool.minY} V${pool.minY + 7} M${pool.minX + 204} ${pool.minY} V${pool.minY + 7} M${pool.minX + 36} ${pool.maxY - 7} V${pool.maxY} M${pool.minX + 76} ${pool.maxY - 7} V${pool.maxY} M${pool.minX + 120} ${pool.maxY - 7} V${pool.maxY} M${pool.minX + 164} ${pool.maxY - 7} V${pool.maxY} M${pool.minX + 204} ${pool.maxY - 7} V${pool.maxY}" stroke="#E5C8A0" stroke-width="1.3"/>
      <rect x="${pool.minX + 7}" y="${pool.minY + 7}" width="${pool.maxX - pool.minX - 14}" height="${pool.maxY - pool.minY - 14}" rx="16" fill="#D8F5FF" stroke="${HOME_STYLE.sky.mid}" stroke-width="1.8"/>
      <rect x="${pool.waterMinX}" y="${pool.waterMinY}" width="${pool.waterMaxX - pool.waterMinX}" height="${pool.waterMaxY - pool.waterMinY}" rx="14" fill="url(#gardenWater_${tag})" stroke="${HOME_STYLE.white}" stroke-width="2"/>
      <g class="garden-pool-ripples" fill="none" stroke="#FFFFFF" stroke-width="1.9" stroke-linecap="round" opacity="0.72">
        <path d="M${pool.waterMinX + 24} 184 q10 -5 20 0 t20 0"/>
        <path d="M${pool.waterMinX + 126} 206 q10 -5 20 0 t20 0"/>
        <path d="M${pool.waterMinX + 54} 214 q10 -5 20 0 t20 0"/>
        <path d="M${pool.waterMinX + 146} 180 q10 -5 20 0 t20 0"/>
      </g>
      ${sparkle4(pool.waterMinX + 46, 178, 3.2, HOME_STYLE.white, 0.85)}
      ${sparkle4(pool.waterMinX + 158, 200, 2.8, HOME_STYLE.white, 0.8)}
      <path d="M${pool.maxX - 22} ${pool.minY + 8} V${pool.maxY - 12} M${pool.maxX - 10} ${pool.minY + 8} V${pool.maxY - 12} M${pool.maxX - 22} ${pool.minY + 26} H${pool.maxX - 10} M${pool.maxX - 22} ${pool.minY + 44} H${pool.maxX - 10}" stroke="${HOME_STYLE.sky.trim}" stroke-width="4.4" stroke-linecap="round"/>
      <path d="M${pool.maxX - 22} ${pool.minY + 8} V${pool.maxY - 12} M${pool.maxX - 10} ${pool.minY + 8} V${pool.maxY - 12} M${pool.maxX - 22} ${pool.minY + 26} H${pool.maxX - 10} M${pool.maxX - 22} ${pool.minY + 44} H${pool.maxX - 10}" stroke="${HOME_STYLE.cream}" stroke-width="2.2" stroke-linecap="round"/>
    </g>
    <!-- 花坛 -->
    ${flowerBeds}${bedSnow}
    <!-- 后围栏 -->
    <g class="garden-fence" pointer-events="none">
      ${[1290, 1360, 1680, 1930].map((x) => `<g><path d="M${x - 30} 116 Q${x - 36} 96 ${x - 15} 98 Q${x - 3} 76 ${x + 13} 96 Q${x + 34} 93 ${x + 30} 116 Z" fill="${HOME_STYLE.leaf.fill}" stroke="${HOME_STYLE.leaf.deep}" stroke-width="1.8" stroke-linejoin="round"/>${petalBlossom(x - 12, 102, 3.4, HOME_STYLE.pink.fill, HOME_STYLE.pink.trim)}${petalBlossom(x + 12, 106, 3.2, HOME_STYLE.cream, HOME_STYLE.gold.stroke)}</g>`).join('')}
      <rect x="${visX0}" y="${top - 17}" width="${x1 - visX0 - 10}" height="5" fill="${HOME_STYLE.wood.cream}" stroke="#DFBA8A" stroke-width="1.2"/>
      <rect x="${visX0}" y="${top - 7}" width="${x1 - visX0 - 10}" height="5" fill="${HOME_STYLE.wood.cream}" stroke="#DFBA8A" stroke-width="1.2"/>
      ${topFence.join('')}
      ${rightFence.join('')}
      <rect x="${x1 - 16}" y="${top - 30}" width="16" height="${bottom - top + 30}" fill="none" stroke="#DFBA8A" stroke-width="1.5"/>
      ${bottomHedge.join('')}
    </g>
  </g>`;
  return { defs, markup };
}


/** Flat sill on the common wall line. It meets the garden stone path at the doorway. */
export function renderGardenDoorThreshold(): string {
  const entryY = g.path[0]!.y;
  const center = doorLineX(g.door, entryY);
  const left = center - gardenPartition.width / 2;
  const railTop = entryY - 16;
  const railBottom = entryY + 16;
  const topX = doorLineX(g.door, railTop);
  const bottomX = doorLineX(g.door, railBottom);
  const matAngle = -Math.atan(GARDEN_DOOR_SLANT_K) * 180 / Math.PI;
  const from = g.door.y2;
  const to = g.floorBottom;
  const near = (y: number, width: number) => doorLineX(g.door, y) - width / 2;
  const far = (y: number, width: number) => doorLineX(g.door, y) + width / 2;
  const shadow = (width: number) => `${near(from, width)},${from} ${far(from, width)},${from} ${far(to, width)},${to} ${near(to, width)},${to}`;
  return `<g pointer-events="none">
    <polygon data-garden-wall-contact="" points="${shadow(gardenPartition.width + 6)}" fill="#834B27" opacity=".07"/>
    <polygon points="${shadow(gardenPartition.width + 2.5)}" fill="#774522" opacity=".09"/>
    <g class="garden-door-steps" stroke-linejoin="round">
      <path d="M${left - 4} ${entryY - 17}H${center + 22}Q${center + 28} ${entryY - 17} ${center + 28} ${entryY - 12}V${entryY + 12}
        Q${center + 28} ${entryY + 17} ${center + 22} ${entryY + 17}H${left - 4}Z" fill="#F4DCBE" stroke="#DFC4A4" stroke-width="1"/>
      <path d="M${topX - 3} ${railTop}L${bottomX - 3} ${railBottom}M${topX + 3} ${railTop}L${bottomX + 3} ${railBottom}"
        fill="none" stroke="#BEA383" stroke-width=".6" opacity=".54"/>
      <path d="M${center + 10} ${entryY - 16}v32" fill="none" stroke="#FFF4E2" stroke-width=".85"/>
    </g>
    <g class="garden-door-mat" transform="translate(${left - 3} ${entryY}) rotate(${matAngle})">
      <path d="M0,-19 A17,19 0 0,0 0,19 Z" fill="#A8E6CE" stroke="#5FB395" stroke-width="1.45"/>
      <path d="M-3,-13 A10,13 0 0,0 -3,13" fill="none" stroke="#FFFFFF" stroke-width="1.1" stroke-dasharray="3.5 3" opacity=".82"/>
    </g>
    <g class="garden-door-planter" transform="translate(${doorLineX(g.door, g.door.y1) + gardenPartition.width / 2} ${g.door.y1})">
      <path d="M3 2Q1 -19 15 -24Q24 -7 19 3Z" fill="#7AD38E" stroke="#3F8A55" stroke-width="1.25"/>
      ${petalBlossom(15, 0, 3.5, HOME_STYLE.pink.mid, HOME_STYLE.pink.stroke)}
    </g>
  </g>`;
}

/** Project each section vertically from the same footprint and the same 10u casing. */
const GARDEN_PARTITION_RISE = 110;
const GARDEN_PARTITION_BASEBOARD = 7;

function partitionPoint(groundY: number, height: number, side: -1 | 1 = -1): string {
  const x = doorLineX(g.door, groundY) + side * gardenPartition.width / 2;
  return `${x},${groundY - height}`;
}

function partitionFace(from: number, to: number, high: number, low: number, side: -1 | 1 = -1): string {
  return [partitionPoint(from, high, side), partitionPoint(to, high, side), partitionPoint(to, low, side), partitionPoint(from, low, side)].join(' ');
}

function partitionCap(from: number, to: number, height: number): string {
  return [partitionPoint(from, height), partitionPoint(from, height, 1), partitionPoint(to, height, 1), partitionPoint(to, height)].join(' ');
}

function partitionEnd(at: number, high: number, low: number): string {
  return [partitionPoint(at, high), partitionPoint(at, high, 1), partitionPoint(at, low, 1), partitionPoint(at, low)].join(' ');
}

function renderGardenWallEnd(at: number, high: number, low: number): string {
  return `<polygon data-garden-wall-end="" points="${partitionEnd(at, high, low)}" fill="#E9CDB0"/>
    <polyline points="${partitionPoint(at, high, 1)} ${partitionPoint(at, low, 1)}" fill="none" stroke="${PARTITION_EDGE}" stroke-width=".92" stroke-linecap="round"/>
    <polyline points="${partitionPoint(at, high)} ${partitionPoint(at, low)}" fill="none" stroke="#C89F7D" stroke-width=".8" stroke-linecap="round"/>`;
}

function renderGardenWallFace(from: number, to: number, high: number): string {
  return `<polygon data-garden-wall-face="" points="${partitionFace(from, to, high, 0)}" fill="#F7E4CC"/>
      <polygon points="${partitionFace(from, to, GARDEN_PARTITION_BASEBOARD, 0)}" fill="#EBD7BB"/>
      <polyline data-garden-wall-base="" points="${partitionPoint(from, 0)} ${partitionPoint(to, 0)}" fill="none" stroke="${PARTITION_EDGE}" stroke-width="1"/>
      <polyline points="${partitionPoint(from, GARDEN_PARTITION_BASEBOARD)} ${partitionPoint(to, GARDEN_PARTITION_BASEBOARD)}" fill="none" stroke="#F9E8D1" stroke-width="1"/>
      <polygon data-garden-wall-cap="" points="${partitionCap(from, to, high)}" fill="#FFF6E8"/>
      <polyline points="${partitionPoint(from, high, 1)} ${partitionPoint(to, high, 1)}" fill="none" stroke="#D4AE89" stroke-width=".85"/>
      <polyline points="${partitionPoint(from, high)} ${partitionPoint(to, high)}" fill="none" stroke="${PARTITION_EDGE}" stroke-width=".8"/>
      <polyline points="${partitionPoint(from, high - 3)} ${partitionPoint(to, high - 3)}" fill="none" stroke="#FFF7EB" stroke-width="1.15"/>`;
}

/** The upright return closes the edge of the kitchen wall down to the far door jamb. */
export function renderGardenDoorRearJamb(): PartitionArt {
  const { y1 } = g.door;
  const center = gardenWallCenterX(y1);
  const left = center - gardenPartition.width / 2;
  return { sortY: y1,
    markup: `<g data-garden-door-rear-jamb="" data-sort-y="${y1}" pointer-events="none">
    <rect data-garden-wall-face="" x="${left}" y="0" width="${gardenPartition.width}" height="${y1}" fill="#E9CDB0"/>
    <path d="M${left} 0V${y1}h${gardenPartition.width}V0" fill="none" stroke="${PARTITION_EDGE}" stroke-width=".9"/>
    <path d="M${left + 2.5} 0V${y1 - 1}" fill="none" stroke="#FFF7EB" stroke-width="1.15"/>
    <rect x="${center - 2.75}" y="${y1 - 64}" width="5.5" height="7.5" rx="2.75" class="garden-door-sensor"
      data-door-sensor="true" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width=".9"/>
  </g>` };
}

export const GARDEN_DOOR_SORT_Y = groundSpanSortY(g.door.y1, g.door.y2);

/** Two panes meet at the path center and travel in opposite directions on the shared track. */
export function renderGardenAutoDoor(openness: number): readonly PartitionArt[] {
  const { y1, y2, slant } = g.door;
  const midY = GARDEN_DOOR_SORT_Y;
  const halfSpan = (y2 - y1) / 2;
  const h = GARDEN_PARTITION_RISE;
  // Account for the projected end's thickness when choosing the pocket clearance.
  const endClearance = Math.min(h, gardenPartition.width / Math.abs(slant));
  const travelY = (halfSpan + endClearance) / g.door.passableAt;
  const clip = [
    partitionPoint(y1, h), partitionPoint(y1, h, 1), partitionPoint(y2, h, 1),
    partitionPoint(y2, 0, 1), partitionPoint(y2, 0), partitionPoint(y1, 0),
  ].join(' ');
  return (['start', 'end'] as const).map(onlySide => {
    const far = onlySide === 'start';
    const edge = far ? y1 : y2;
    const sortY = slidingLeafSortY(edge, midY, travelY, openness);
    const owner = far ? 'data-home-prop="garden_auto_door"' : 'data-home-part-of="garden_auto_door"';
    return { sortY, markup: renderSlidingDoorLeaves({
      id: 'garden_auto_door',
      onlySide,
      openness,
      travel: { x: travelY * slant, y: travelY },
      clip: { points: clip },
      leaves: side => {
        const from = side === 'start' ? y1 : midY;
        const to = side === 'start' ? midY : y2;
        const reflectionY = (from + to) / 2;
        const gripY = midY + (side === 'start' ? -17 : 17);
        return `<polygon data-garden-door-pane="" points="${partitionFace(from, to, h, 0)}"
          fill="#C6EDEE" fill-opacity=".76" stroke="#8EAD9F" stroke-width="1.25"/>
          <polygon data-garden-door-top="" points="${partitionCap(from, to, h)}" fill="#E5F8F0" stroke="#A3C5B8" stroke-width=".8"/>
          <polyline data-garden-glass-edge="" points="${partitionPoint(midY, h)} ${partitionPoint(midY, 0)}"
            fill="none" stroke="#A3C6BA" stroke-width="1"/>
          <polyline points="${partitionPoint(from, 4)} ${partitionPoint(to, 4)}" fill="none" stroke="#FFFCF3" stroke-opacity=".9" stroke-width="1.8"/>
          <polyline points="${partitionPoint(reflectionY - 11, h - 24)} ${partitionPoint(reflectionY + 3, h - 11)}" fill="none" stroke="white" stroke-width="2.1" stroke-linecap="round" opacity=".85"/>
          <polyline points="${partitionPoint(reflectionY + 8, h - 31)} ${partitionPoint(reflectionY + 21, h - 18)}" fill="none" stroke="#F3FFFF" stroke-width="1.2" stroke-linecap="round" opacity=".72"/>
          <circle cx="${doorLineX(g.door, gripY) - gardenPartition.width / 2}" cy="${gripY - 48}" r="2.25"
            fill="#FFF0D1" stroke="#C39066" stroke-width=".92"/>`;
      },
      leafNames: ['top', 'bottom'],
      leafClass: 'garden-door-leaf',
      rootAttributes: `class="garden-auto-door" ${owner} data-word-en="Automatic Door" data-word-zh="自动门" data-sort-y="${sortY}" data-door-edge-y="${edge}" data-door-seam-y="${midY}"`,
    }) };
  });
}

/** Draw the continuous wall in ground-contact spans so an actor can pass in front of each piece. */
export function renderGardenPartitionWalls(): readonly PartitionArt[] {
  const start = g.door.y2;
  const middle = groundSpanSortY(start, ROOM_H);
  const spans = [[start, middle], [middle, ROOM_H]] as const;
  return spans.map(([from, to], index) => {
    const sortY = groundSpanSortY(from, to);
    return { sortY,
      markup: `<g data-home-wall="garden_door_wall" data-garden-wall-segment="${index}" data-sort-y="${sortY}" pointer-events="none">
        ${from === start ? renderGardenWallEnd(start, GARDEN_PARTITION_RISE, 0) : ''}
        ${renderGardenWallFace(from, to, GARDEN_PARTITION_RISE)}
        ${to === ROOM_H ? renderGardenWallEnd(ROOM_H, GARDEN_PARTITION_RISE, 0) : ''}
      </g>` };
  });
}

/** 树：彩色绘本描边 + 柔暖树干（去除厚白贴纸边框；每棵树保留恰好 3 个 snowCap） */
function tree(t: { id: string; x: number; y: number; blossom: boolean }, tag: string, surface: GardenSurface): { sortY: number; markup: string } {
  const main = t.blossom ? HOME_STYLE.pink.mid : HOME_STYLE.leaf.fill;
  const light = t.blossom ? HOME_STYLE.pink.soft : HOME_STYLE.leaf.light;
  const dark = t.blossom ? HOME_STYLE.pink.trim : HOME_STYLE.leaf.mid;
  const outline = t.blossom ? HOME_STYLE.pink.trim : HOME_STYLE.leaf.stroke;
  const clip = `url(#${gardenCanopyClipId(tag)})`;
  return {
    sortY: t.y,
    markup: `<g class="garden-tree${t.blossom ? ' is-blossom' : ''}" data-home-prop="${t.id}" data-word-en="${t.blossom ? 'Blossom Tree' : 'Shady Tree'}" data-word-zh="${t.blossom ? '花树' : '大树'}" data-sort-y="${t.y}" tabindex="0" role="button" aria-label="${t.blossom ? 'Blossom Tree 花树' : 'Shady Tree 大树'}">
      ${groundShadow(t.x, t.y - 1, 24, 6, 'rgba(60,115,65,0.18)')}
      <!-- 柔暖蜂蜜树干与小分枝 -->
      <path d="M${t.x - 9.5} ${t.y} Q${t.x - 7} ${t.y - 32} ${t.x - 6} ${t.y - 68} H${t.x + 6} Q${t.x + 7} ${t.y - 32} ${t.x + 9.5} ${t.y} Z" fill="${HOME_STYLE.wood.shade}" stroke="#B9763F" stroke-width="2" stroke-linejoin="round"/>
      <path d="M${t.x - 4} ${t.y - 44} L${t.x - 17} ${t.y - 62} M${t.x + 4} ${t.y - 48} L${t.x + 17} ${t.y - 64}" stroke="#B9763F" stroke-width="3.6" stroke-linecap="round"/>
      <line x1="${t.x - 2}" y1="${t.y - 10}" x2="${t.x - 1}" y2="${t.y - 36}" stroke="${HOME_STYLE.wood.fill}" stroke-width="1.6" stroke-linecap="round" opacity="0.65"/>
      <!-- 树冠：柔和彩色描边层次云团（无粗白贴纸框） -->
      <g data-garden-tree-canopy="" data-garden-tree-hit="" clip-path="${clip}">
      <circle cx="${t.x - 30}" cy="${t.y - 70}" r="29" fill="${dark}" opacity="0.45"/>
      <circle cx="${t.x + 30}" cy="${t.y - 72}" r="30" fill="${dark}" opacity="0.45"/>
      <circle cx="${t.x}" cy="${t.y - 100}" r="45" fill="${main}" stroke="${outline}" stroke-width="2.2"/>
      <circle cx="${t.x - 34}" cy="${t.y - 78}" r="29.5" fill="${main}" stroke="${outline}" stroke-width="2.2"/>
      <circle cx="${t.x + 34}" cy="${t.y - 80}" r="30.5" fill="${main}" stroke="${outline}" stroke-width="2.2"/>
      <!-- 柔和内融合遮挡树冠接缝 -->
      <circle cx="${t.x}" cy="${t.y - 96}" r="41" fill="${main}"/>
      <circle cx="${t.x - 31}" cy="${t.y - 78}" r="26" fill="${main}"/>
      <circle cx="${t.x + 31}" cy="${t.y - 80}" r="27" fill="${main}"/>
      <path d="M${t.x - 30} ${t.y - 118} Q${t.x - 8} ${t.y - 134} ${t.x + 14} ${t.y - 124}" fill="none" stroke="${light}" stroke-width="8" stroke-linecap="round" opacity="0.82"/>
      <circle cx="${t.x + 24}" cy="${t.y - 92}" r="9" fill="${light}" opacity="0.72"/>
      ${
        t.blossom
          ? petalBlossom(t.x - 24, t.y - 96, 5.2, HOME_STYLE.white, HOME_STYLE.pink.trim) +
            petalBlossom(t.x + 14, t.y - 120, 5.2, HOME_STYLE.white, HOME_STYLE.pink.trim) +
            petalBlossom(t.x + 34, t.y - 74, 4.6, HOME_STYLE.white, HOME_STYLE.pink.trim) +
            petalBlossom(t.x - 4, t.y - 76, 4.8, HOME_STYLE.white, HOME_STYLE.pink.trim)
          : `<circle cx="${t.x - 28}" cy="${t.y - 82}" r="4.5" fill="${HOME_STYLE.leaf.deep}" opacity="0.22"/><circle cx="${t.x + 10}" cy="${t.y - 108}" r="5.5" fill="${HOME_STYLE.leaf.light}" opacity="0.7"/>${petalBlossom(t.x + 26, t.y - 74, 3.8, HOME_STYLE.gold.light, HOME_STYLE.gold.stroke)}`
      }
      ${snowCap(t.x, t.y - 100, 46, surface)}${snowCap(t.x - 34, t.y - 78, 30, surface)}${snowCap(t.x + 34, t.y - 80, 31, surface)}
      </g>
    </g>`,
  };
}

/**
 * 树冠上的雪（系数 0.9）：贴着树冠上沿的一块白，大小不超过树冠自己的轮廓——不是整张图盖一层白。
 * 雪小（只有零星白斑）时树冠上不画。
 */
function snowCap(cx: number, cy: number, r: number, surface: GardenSurface): string {
  if (surface.snow < 2) return '';
  return `<ellipse class="garden-snow-cap" cx="${cx}" cy="${(cy - r * 0.45).toFixed(1)}" rx="${(r * 0.7).toFixed(1)}" ry="${(r * 0.34).toFixed(1)}" fill="#FFFFFF" opacity="${snowOf(surface, 0.9).toFixed(2)}"/>`;
}

/** 草坪灯：呼应卧室暖金台灯，配粉彩小灯帽与圆润灯柱 */
function lamp(l: { id: string; x: number; y: number }, surface: GardenSurface = NO_GARDEN_SURFACE): { sortY: number; markup: string } {
  return {
    sortY: l.y,
    markup: `<g class="garden-lamp" data-home-prop="${l.id}" data-word-en="Lamp" data-word-zh="草坪灯" data-sort-y="${l.y}" tabindex="0" role="button" aria-label="Lamp 草坪灯">
      <path data-scene-hit="" transform="translate(${l.x} ${l.y})" d="M-16 -80Q0 -108 16 -80L11 -62H6V-11L12 -6V0H-12V-6L-6 -11V-62H-11Z" fill="transparent"/>
      <ellipse pointer-events="none" class="garden-lamp-ground" cx="${l.x}" cy="${l.y - 2}" rx="54" ry="18" fill="#FFE4A3" style="opacity: calc(var(--ov-lamp, 0) * 0.28)"/>
      <ellipse pointer-events="none" class="garden-lamp-glow" cx="${l.x}" cy="${l.y - 76}" rx="48" ry="42" fill="#FEF08A" style="opacity: calc(var(--ov-lamp, 0) * 0.36)"/>
      ${groundShadow(l.x, l.y, 11, 3, 'rgba(60,110,65,0.18)')}
      <ellipse cx="${l.x}" cy="${l.y - 1}" rx="9.5" ry="3.4" fill="${HOME_STYLE.gold.mid}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.5"/>
      <rect x="${l.x - 2.4}" y="${l.y - 64}" width="4.8" height="62" rx="2" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.4"/>
      <circle cx="${l.x}" cy="${l.y - 74}" r="11.5" fill="${HOME_STYLE.gold.soft}" stroke="${HOME_STYLE.gold.stroke}" stroke-width="2"/>
      <circle class="garden-lamp-bulb" cx="${l.x}" cy="${l.y - 74}" r="6" fill="${HOME_STYLE.gold.mid}"/>
      ${glassSheen(l.x - 5.5, l.y - 78, l.x - 3.5, l.y - 70, 1.8, 0.8)}
      <path d="M${l.x - 14} ${l.y - 82} Q${l.x} ${l.y - 97} ${l.x + 14} ${l.y - 82} Z" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.6" stroke-linejoin="round"/>
      <circle cx="${l.x}" cy="${l.y - 91}" r="2.6" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.2"/>
      ${surface.snow >= 2 ? `<path class="garden-snow-cap" d="M${l.x - 10} ${l.y - 86} Q${l.x} ${l.y - 97} ${l.x + 10} ${l.y - 86}" fill="none" stroke="#FFFFFF" stroke-width="5" stroke-linecap="round" opacity="${snowOf(surface, 1.1).toFixed(2)}"/>` : ''}
    </g>`,
  };
}

/** 宠物小屋：粉红瓦片屋顶 + 暖奶油木板墙（无粗白贴纸框；保持前后 sortY 遮挡不变） */
function petHouse(surface: GardenSurface = NO_GARDEN_SURFACE): Array<{ sortY: number; markup: string }> {
  const p = g.petHouse;
  const cx = (p.minX + p.maxX) / 2;
  const bodyTop = 112;
  const bodyBottom = p.frontY;
  const dw = p.doorRadius;
  const dh = 58;
  return [
    {
      sortY: 150,
      markup: `<g class="garden-pet-house-back">
        <rect x="${p.minX + 8}" y="${bodyTop}" width="${p.maxX - p.minX - 16}" height="${bodyBottom - bodyTop}" fill="${HOME_STYLE.wood.fill}"/>
        <path d="M${cx - dw} ${bodyBottom} V${bodyBottom - dh + dw} A${dw} ${dw} 0 0 1 ${cx + dw} ${bodyBottom - dh + dw} V${bodyBottom} Z" fill="#8A6142"/>
      </g>`,
    },
    {
      sortY: bodyBottom + 1,
      markup: `<g class="garden-pet-house room-prop home-zone-prop" data-home-prop="garden_pet_house" data-word-en="Pet House" data-word-zh="宠物小屋" data-sort-y="${bodyBottom + 1}" tabindex="0" role="button" aria-label="Pet House 宠物小屋">
        <path data-scene-hit="" d="M${p.minX} ${bodyBottom}V${bodyTop + 4}H${p.minX - 10}L${cx} 46L${p.maxX + 10} ${bodyTop + 4}H${p.maxX}V${bodyBottom}Z" fill="transparent"/>
        ${groundShadow(cx, bodyBottom + 1, (p.maxX - p.minX) / 2 + 6, 8, 'rgba(65,105,70,0.18)')}
        <!-- 屋前墙：暖蜜奶油木板墙（门洞留空 evenodd） -->
        <path fill-rule="evenodd" d="M${p.minX} ${bodyTop} H${p.maxX} V${bodyBottom} H${p.minX} Z M${cx - dw} ${bodyBottom} V${bodyBottom - dh + dw} A${dw} ${dw} 0 0 1 ${cx + dw} ${bodyBottom - dh + dw} V${bodyBottom} Z" fill="${HOME_STYLE.wood.light}" stroke="${HOME_STYLE.wood.deep}" stroke-width="2.1" stroke-linejoin="round"/>
        <path d="M${p.minX + 4} ${bodyTop + 22} H${p.maxX - 4} M${p.minX + 4} ${bodyTop + 44} H${cx - dw} M${cx + dw} ${bodyTop + 44} H${p.maxX - 4} M${p.minX + 4} ${bodyTop + 66} H${cx - dw} M${cx + dw} ${bodyTop + 66} H${p.maxX - 4}" stroke="${HOME_STYLE.wood.mid}" stroke-width="1.3" opacity="0.8"/>
        <rect x="${p.minX + 2}" y="${bodyBottom - 10}" width="${p.maxX - p.minX - 4}" height="8" rx="2" fill="${HOME_STYLE.wood.fill}" opacity="0.65"/>
        <path d="M${cx - dw - 2.5} ${bodyBottom} V${bodyBottom - dh + dw} A${dw + 2.5} ${dw + 2.5} 0 0 1 ${cx + dw + 2.5} ${bodyBottom - dh + dw} V${bodyBottom}" fill="none" stroke="${HOME_STYLE.pink.mid}" stroke-width="3.2"/>
        ${petalBlossom(p.minX + 20, bodyBottom - 16, 5, HOME_STYLE.pink.mid, HOME_STYLE.pink.stroke)}
        ${petalBlossom(p.maxX - 20, bodyBottom - 16, 5, HOME_STYLE.gold.fill, HOME_STYLE.gold.stroke)}
        <!-- 屋顶：甜粉糖果扇贝瓦屋顶 -->
        <path d="M${p.minX - 10} ${bodyTop + 4} L${cx} 46 L${p.maxX + 10} ${bodyTop + 4} Z" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="2.4" stroke-linejoin="round"/>
        <path d="M${p.minX + 4} ${bodyTop - 1} Q${p.minX + 28} ${bodyTop + 8} ${p.minX + 52} ${bodyTop - 1} Q${p.minX + 76} ${bodyTop + 8} ${p.minX + 100} ${bodyTop - 1} Q${p.minX + 124} ${bodyTop + 8} ${p.maxX - 4} ${bodyTop - 1}" fill="none" stroke="${HOME_STYLE.pink.soft}" stroke-width="2.4" stroke-linecap="round"/>
        <circle cx="${cx}" cy="84" r="12" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.gold.stroke}" stroke-width="2"/>
        ${heartMotif(cx, 84.5, 5.4, HOME_STYLE.pink.mid, HOME_STYLE.pink.stroke)}
        <!-- 屋顶上的雪（系数 1.1）：沿屋脊和两片屋面各一条，压在屋顶轮廓里面；大雪更厚 -->
        ${surface.snow >= 2 ? `<path class="garden-snow-cap" data-snow-cap="roof" d="M${p.minX - 3} ${bodyTop + 1} L${cx} 51 L${p.maxX + 3} ${bodyTop + 1}" fill="none" stroke="#FFFFFF" stroke-width="${surface.snow >= 4 ? 13 : 9}" stroke-linejoin="round" stroke-linecap="round" opacity="${snowOf(surface, 1.1).toFixed(2)}"/>` : ''}
      </g>`,
    },
  ];
}

/** 长椅：明确正朝南（down）——后背高靠背立柱与斜木条在后、深色坐面投影、向前突出的圆润坐垫前沿、弧形薄荷扶手与前腿稳落前缘 */
function bench(surface: GardenSurface = NO_GARDEN_SURFACE): { sortY: number; markup: string } {
  const b = g.bench;
  const w = b.maxX - b.minX;
  const sy = b.sortY;
  return {
    sortY: sy,
    markup: `<g class="garden-bench room-prop home-zone-prop" data-home-prop="garden_bench" data-facing="${b.facing}" data-surface-anchor="garden_bench:top" data-word-en="Bench" data-word-zh="长椅" data-sort-y="${sy}" tabindex="0" role="button" aria-label="Bench 长椅">
      ${groundShadow((b.minX + b.maxX) / 2, sy, w * 0.54, 5.5, 'rgba(60,110,65,0.2)')}
      <!-- 后排深色支撑腿（在坐面后方，略高形成透视纵深） -->
      <path d="M${b.minX + 10} 299 V311 M${b.maxX - 10} 299 V311" stroke="${HOME_STYLE.mint.stroke}" stroke-width="4.4" stroke-linecap="round"/>
      <!-- 靠背两侧高木立柱 -->
      <rect x="${b.minX + 3}" y="256" width="6" height="36" rx="3" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.deep}" stroke-width="1.6"/>
      <rect x="${b.maxX - 9}" y="256" width="6" height="36" rx="3" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.deep}" stroke-width="1.6"/>
      <!-- 正朝南靠背双横木条 -->
      <rect x="${b.minX}" y="259" width="${w}" height="12" rx="5.5" fill="${HOME_STYLE.wood.light}" stroke="${HOME_STYLE.wood.deep}" stroke-width="1.9"/>
      <line x1="${b.minX + 6}" y1="262.5" x2="${b.maxX - 6}" y2="262.5" stroke="${HOME_STYLE.cream}" stroke-width="1.5" stroke-linecap="round" opacity="0.82"/>
      <rect x="${b.minX}" y="274" width="${w}" height="11.5" rx="5" fill="${HOME_STYLE.wood.light}" stroke="${HOME_STYLE.wood.deep}" stroke-width="1.9"/>
      <line x1="${b.minX + 6}" y1="277.5" x2="${b.maxX - 6}" y2="277.5" stroke="${HOME_STYLE.cream}" stroke-width="1.4" stroke-linecap="round" opacity="0.72"/>
      <!-- 坐面（明显向前突出 + 靠背根部阴影带 + 圆润前唇厚度） -->
      <rect x="${b.minX - 3}" y="287" width="${w + 6}" height="17" rx="6" fill="${HOME_STYLE.wood.fill}" stroke="${HOME_STYLE.wood.deep}" stroke-width="2"/>
      <rect x="${b.minX - 1}" y="287.5" width="${w + 2}" height="5" rx="2.5" fill="${HOME_STYLE.wood.deep}" opacity="0.16"/>
      <rect x="${b.minX - 3}" y="299" width="${w + 6}" height="6" rx="3" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.deep}" stroke-width="1.6"/>
      <line x1="${b.minX + 5}" y1="292.5" x2="${b.maxX - 5}" y2="292.5" stroke="${HOME_STYLE.cream}" stroke-width="1.6" stroke-linecap="round" opacity="0.74"/>
      <!-- 粉彩小靠枕（紧靠靠背前侧，坐落在座面上） -->
      <rect x="${b.minX + 10}" y="278" width="22" height="12" rx="5.5" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.4"/>
      <path d="M${b.minX + 15} 282 H${b.minX + 27}" stroke="${HOME_STYLE.white}" stroke-width="1.4" stroke-linecap="round" opacity="0.72"/>
      <!-- 两侧薄荷弧形扶手（由后柱向前连至前腿） -->
      <path d="M${b.minX + 3} 281 Q${b.minX - 3} 282 ${b.minX + 1} 296" fill="none" stroke="${HOME_STYLE.mint.aqua}" stroke-width="4.4" stroke-linecap="round"/>
      <path d="M${b.maxX - 3} 281 Q${b.maxX + 3} 282 ${b.maxX - 1} 296" fill="none" stroke="${HOME_STYLE.mint.aqua}" stroke-width="4.4" stroke-linecap="round"/>
      <!-- 前排薄荷椅腿（稳稳承接坐垫前沿下方，绝不穿插到靠背后面） -->
      <path d="M${b.minX + 4} 303 V316 M${b.maxX - 4} 303 V316" stroke="${HOME_STYLE.mint.aqua}" stroke-width="5.2" stroke-linecap="round"/>
      <path d="M${b.minX + 4} 303 V316 M${b.maxX - 4} 303 V316" stroke="${HOME_STYLE.mint.fill}" stroke-width="2.2" stroke-linecap="round"/>
      ${surface.snow >= 2 ? `<g class="garden-snow-cap" data-snow-cap="bench" opacity="${snowOf(surface).toFixed(2)}"><rect x="${b.minX + 3}" y="259" width="${w - 6}" height="6" rx="3" fill="#FFFFFF"/><rect x="${b.minX - 1}" y="288" width="${w + 2}" height="4.5" rx="2.25" fill="#FFFFFF"/></g>` : ''}
    </g>`,
  };
}

/** 天气仙女的许愿池：石柱实打实落入下水盆（彻底修复悬空缝隙！不遮挡 (1721,262) 宠物垫） */
function fountain(tag: string): { sortY: number; markup: string } {
  const f = g.fountain;
  const cx = f.center.x;
  const cy = f.maxY - 12; // 306
  const rx = (f.maxX - f.minX) / 2 + 1; // 46
  return {
    sortY: f.maxY + 2,
    markup: `<g class="garden-fountain room-prop home-zone-prop" data-home-prop="garden_wish_fountain" data-word-en="Wish Fountain" data-word-zh="许愿池" data-sort-y="${f.maxY + 2}" tabindex="0" role="button" aria-label="Wish Fountain 许愿池">
      ${groundShadow(cx, cy + 10, rx + 2, 7, 'rgba(55,100,85,0.18)')}
      <!-- 下层大理石水盆 -->
      <ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="14" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.sky.mid}" stroke-width="2.2"/>
      <ellipse cx="${cx}" cy="${cy - 2}" rx="${rx - 8}" ry="9.5" fill="url(#gardenWater_${tag})" stroke="${HOME_STYLE.sky.fill}" stroke-width="1"/>
      <ellipse cx="${cx}" cy="${cy - 2}" rx="18" ry="4.5" fill="none" stroke="${HOME_STYLE.white}" stroke-width="1.4" opacity="0.65"/>
      <!-- 连续落地石柱（直接从水中 y=304 延伸到上碗底 y=274，零悬空缝隙） -->
      <path d="M${cx - 8} ${cy - 1} L${cx - 6} 274 H${cx + 6} L${cx + 8} ${cy - 1} Z" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.sky.mid}" stroke-width="1.8" stroke-linejoin="round"/>
      <line x1="${cx}" y1="276" x2="${cx}" y2="${cy - 3}" stroke="${HOME_STYLE.sky.light}" stroke-width="2"/>
      <!-- 上层扇贝许愿碗 -->
      <ellipse cx="${cx}" cy="274" rx="20" ry="6.5" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.sky.mid}" stroke-width="2"/>
      <ellipse cx="${cx}" cy="272.8" rx="15" ry="4.2" fill="url(#gardenWater_${tag})"/>
      <g class="garden-fountain-jet" fill="none" stroke="${HOME_STYLE.sky.fill}" stroke-width="2.5" stroke-linecap="round">
        <path d="M${cx - 2} 270 Q${cx - 19} 252 ${cx - 28} ${cy - 6}"/>
        <path d="M${cx + 2} 270 Q${cx + 19} 252 ${cx + 28} ${cy - 6}"/>
        <path d="M${cx} 270 V248"/>
      </g>
      <circle cx="${cx - 28}" cy="${cy - 5}" r="2.2" fill="${HOME_STYLE.white}" opacity="0.88"/>
      <circle cx="${cx + 28}" cy="${cy - 5}" r="2.2" fill="${HOME_STYLE.white}" opacity="0.88"/>
      <path class="garden-fountain-star" d="M${cx} 230 l3.2 7.5 8 0.7 -6 5.3 1.7 7.8 -6.9 -4.1 -6.9 4.1 1.7 -7.8 -6 -5.3 8 -0.7 Z" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.stroke}" stroke-width="1.8" stroke-linejoin="round"/>
    </g>`,
  };
}

/** 一块宠物垫（粉/蓝糖果描边 + 虚线滚边与四角星点缀） */
function mat(m: { x: number; y: number }, i: number): { sortY: number; markup: string } {
  const fill = i ? HOME_STYLE.sky.fill : HOME_STYLE.pink.fill;
  const inner = i ? HOME_STYLE.sky.light : HOME_STYLE.pink.soft;
  const stroke = i ? HOME_STYLE.sky.stroke : HOME_STYLE.pink.trim;
  return {
    sortY: m.y,
    markup: `<g class="garden-mat" data-home-prop="garden_mat_${i + 1}" data-word-en="Pet Mat" data-word-zh="宠物垫" data-sort-y="${m.y}" transform="translate(${m.x} ${m.y})">
        <ellipse rx="26" ry="11" fill="${fill}" stroke="${stroke}" stroke-width="2"/>
        <ellipse rx="18.5" ry="7" fill="${inner}" stroke="${HOME_STYLE.white}" stroke-width="1.4" stroke-dasharray="3.5 2.5"/>
        ${sparkle4(0, 0, 2.8, HOME_STYLE.white, 0.9)}
      </g>`,
  };
}

/**
 * 泳池靠观众这一侧的「前片」：排在下水的人和小伙伴后面（sortY 比他们大），把下半身盖在水面下；
 * 站在池子前面（更靠下）的人 sortY 更大，照常画在它上面。没人下水时它就是池水本身的一部分。
 */
function poolFront(): { sortY: number; markup: string } {
  const pool = g.pool;
  const top = pool.waterMinY + 30;
  const r = 14;
  return {
    sortY: GARDEN_POOL_FRONT_SORT_Y,
    markup: `<g class="garden-pool-front" data-garden-pool-front="true" pointer-events="none">
      <path d="M${pool.waterMinX} ${top} Q${pool.waterMinX + 54} ${top - 3} ${pool.waterMinX + 108} ${top} Q${pool.waterMinX + 162} ${top + 3} ${pool.waterMaxX} ${top} V${pool.waterMaxY - r} A${r} ${r} 0 0 1 ${pool.waterMaxX - r} ${pool.waterMaxY} H${pool.waterMinX + r} A${r} ${r} 0 0 1 ${pool.waterMinX} ${pool.waterMaxY - r} Z" style="fill: var(--ov-water-bottom, #45BDF5)" opacity="0.58"/>
      <path d="M${pool.waterMinX} ${top} Q${pool.waterMinX + 54} ${top - 3} ${pool.waterMinX + 108} ${top} Q${pool.waterMinX + 162} ${top + 3} ${pool.waterMaxX} ${top}" fill="none" stroke="#FFFFFF" stroke-width="1.8" stroke-linecap="round" opacity="0.45"/>
      <path d="M${pool.waterMinX + 10} ${top + 9} q10 -4 20 0 t20 0 t20 0 t20 0 t20 0 t20 0 t20 0 t20 0 t20 0 t20 0" fill="none" stroke="#FFFFFF" stroke-width="1.9" stroke-linecap="round" opacity="0.65"/>
      <path d="M${pool.waterMinX + 40} ${top + 23} q10 -4 20 0 t20 0 t20 0 t20 0 t20 0 t20 0 t20 0 t20 0" fill="none" stroke="#FFFFFF" stroke-width="1.8" stroke-linecap="round" opacity="0.48"/>
    </g>`,
  };
}

/** 泳池前片的排序高度：下水的人（泳池座位的锚点）和小伙伴（水面上的点）都排在它后面 */
export const GARDEN_POOL_FRONT_SORT_Y = 236;

/** 花园木质秋千：糖果 A 字框架 + 缠绕小花藤 + [data-swing-pendulum] 绕横梁 (0, -98) 平滑摆动 */
function swing(surface: GardenSurface = NO_GARDEN_SURFACE): { sortY: number; markup: string } {
  const s = g.swing;
  const ropeLen = s.seatSurfaceY - s.pivotY; // 78
  const pivotLocalY = s.pivotY - s.y; // -98
  return {
    sortY: s.y,
    markup: `<g class="garden-swing room-prop home-zone-prop" data-home-prop="garden_swing" data-facing="${s.facing}" data-word-en="Swing" data-word-zh="秋千" data-sort-y="${s.y}" tabindex="0" role="button" aria-label="Swing 秋千" transform="translate(${s.x} ${s.y})">
      ${groundShadow(0, -1, 38, 6, 'rgba(60,110,65,0.2)')}
      <!-- 后排支撑斜腿 -->
      <path d="M-28 ${pivotLocalY + 2} L-36 -10 M28 ${pivotLocalY + 2} L36 -10" stroke="${HOME_STYLE.wood.mid}" stroke-width="5.2" stroke-linecap="round"/>
      <!-- 顶部横梁（粉彩小花点缀） -->
      <rect x="-36" y="${pivotLocalY - 4}" width="72" height="9" rx="4.5" fill="${HOME_STYLE.wood.light}" stroke="${HOME_STYLE.wood.deep}" stroke-width="1.9"/>
      <line x1="-29" y1="${pivotLocalY - 1}" x2="29" y2="${pivotLocalY - 1}" stroke="${HOME_STYLE.cream}" stroke-width="1.4" stroke-linecap="round" opacity="0.78"/>
      <!-- 摆动吊绳与木座板：绕横梁中心 (0, pivotLocalY) 旋转 -->
      <g class="garden-swing-pendulum" data-swing-pendulum="true" transform="translate(0 ${pivotLocalY})">
        <line x1="-15" y1="3" x2="-15" y2="${ropeLen}" stroke="#D9A36B" stroke-width="2.4" stroke-linecap="round"/>
        <line x1="15" y1="3" x2="15" y2="${ropeLen}" stroke="#D9A36B" stroke-width="2.4" stroke-linecap="round"/>
        <circle cx="-15" cy="3" r="2.6" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.stroke}" stroke-width="1.2"/>
        <circle cx="15" cy="3" r="2.6" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.stroke}" stroke-width="1.2"/>
        <!-- 小花结装饰 -->
        ${petalBlossom(-15, 18, 3.4, HOME_STYLE.pink.fill, HOME_STYLE.pink.stroke)}
        ${petalBlossom(15, 18, 3.4, HOME_STYLE.pink.fill, HOME_STYLE.pink.stroke)}
        <!-- 甜粉软垫木座板 -->
        <rect x="-21" y="${ropeLen - 2}" width="42" height="8" rx="4" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.8"/>
        <line x1="-15" y1="${ropeLen + 1}" x2="15" y2="${ropeLen + 1}" stroke="${HOME_STYLE.white}" stroke-width="1.4" stroke-linecap="round" opacity="0.72"/>
      </g>
      <!-- 前排主支撑斜腿（画在吊绳两侧稳稳落地） -->
      <path d="M-26 ${pivotLocalY + 2} L-31 0 M26 ${pivotLocalY + 2} L31 0" stroke="${HOME_STYLE.wood.shade}" stroke-width="5.6" stroke-linecap="round"/>
      <path d="M-26 ${pivotLocalY + 2} L-31 0 M26 ${pivotLocalY + 2} L31 0" stroke="${HOME_STYLE.wood.light}" stroke-width="2" stroke-linecap="round"/>
      ${petalBlossom(-28, pivotLocalY + 18, 4, HOME_STYLE.pink.mid, HOME_STYLE.pink.stroke)}
      ${petalBlossom(28, pivotLocalY + 18, 4, HOME_STYLE.gold.fill, HOME_STYLE.gold.stroke)}
      ${surface.snow >= 2 ? `<rect class="garden-snow-cap" data-snow-cap="swing" x="-34" y="${pivotLocalY - 4.5}" width="68" height="4.8" rx="2.4" fill="#FFFFFF" opacity="${snowOf(surface).toFixed(2)}"/>` : ''}
    </g>`,
  };
}

/** 按脚底高度参与排序的设施（人物、小伙伴和它们有前后） */
export function renderGardenProps(tag: string, surface: GardenSurface = NO_GARDEN_SURFACE): Array<{ sortY: number; markup: string }> {
  return [...g.trees.map((t) => tree(t, tag, surface)), ...g.lamps.map((l) => lamp(l, surface)), ...petHouse(surface), bench(surface), swing(surface), fountain(tag), ...g.mats.map((m, i) => mat(m, i)), poolFront()];
}
