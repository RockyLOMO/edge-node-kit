/**
 * 47 号 M4：小镇树木增量（§7）的数据审计，以及与 48 号 §8 共用的树木 / 景观灯净空规则。
 * 纯规则测试（无 DOM / 浏览器）：种子表、落位结果、逐棵合法性、现有景物守恒、灯位数据、锚定树。
 * 打印最终坐标、挪动记录和各类景物数量：DOC47_TREE_REPORT=1 npm test -- tests/unit/doc47Trees.test.ts --silent=false
 * （vitest 默认只显示失败用例的日志，所以要加 --silent=false）。
 */
import { describe, expect, it } from 'vitest';
import { beforeExtraApartments } from './residenceFixtures';
import { hashSeed } from '../../../src/core/rng';
import { build2DNavGrid } from '../../../src/core/home/roomNav';
import { HOME_DOORS } from '../../../src/core/scene/town/townHomes';
import { TOWN_BUILDINGS, TOWN_BUS_STOPS, TOWN_JUNCTIONS, TOWN_NAV_CELL, TOWN_RESERVED_LOTS, TOWN_WALK_PATCHES, TOWN_WORLD_H, TOWN_WORLD_W, buildingBaseY } from '../../../src/core/scene/town/townLayout';
import { FORECOURT_CLEAR_WIDTH, buildTownRoadNetwork } from '../../../src/core/scene/town/townRoadNetwork';
import { propSolidRects } from '../../../src/core/scene/town/townSceneDef';
import {
  BUS_COMPANY_SOFT_RESERVE,
  LAMP_HALO_RADIUS,
  PropAuditor,
  TOWN_BUS_STOP_AREAS_48,
  TOWN_PARK_LAMP_SEEDS,
  TOWN_STRING_LIGHT_TREE_IDS,
  TOWN_TREE47_SEEDS,
  TREE_LAMP_MIN_CLEARANCE,
  auditTreeLampClearance,
  isTownTree,
  settleTownTrees,
  townBuildingNavRect,
  townPropNavRect,
  townProps,
  treeCrownBox,
  treeCrownCircle,
  treeCrownShapes,
  type TownPropDef,
} from '../../../src/core/scene/town/townProps';
import { townPropBounds, townPropSymbols } from '../../../src/renderers/town/townProps';

type Rect = { readonly x: number; readonly y: number; readonly w: number; readonly h: number };
const rectsOverlap = (a: Rect, b: Rect, pad = 0): boolean => a.x < b.x + b.w + pad && a.x + a.w > b.x - pad && a.y < b.y + b.h + pad && a.y + a.h > b.y - pad;

const network = buildTownRoadNetwork();
const props = townProps();
const is47 = (p: TownPropDef): boolean => p.id.startsWith('tree47_');
const newTrees = props.all.filter(is47);
const allTrees = props.all.filter(isTownTree);
const existingUpright = props.upright.filter((p) => !is47(p));

/** 改动前（git HEAD）的景物数量：路灯 198（含 43 号沿路生成的 138）、草花丛 136（48 + 4×12 + 10×4）。48 号没有增减这两个数量 */
const LAMP_COUNT = 198;
const GRASS_COUNT = 136;
/**
 * 全部既有景物的签名：hashSeed(「id:kind:x:y:variant」逐个用 ; 连接)，取自改动前的 git HEAD（47 号只新增树时为
 * 3238386786 / 3184429099）。48 号把它原位扩成新签名，下面两个值是 48 号之后的值：
 * - 立体景物：47 号的树之外多了 48 号的 24 件站务设施、第 8 站的站牌、公交公司营业牌和 32 组公园灯；
 *   另有两盏 43 号路灯沿路让了 40（n_13 4170→4130 让出车库行车道，s_13 3650→3690 让出公司站牌），
 *   其余原 480 件逐个不变（doc48TownTransit.test.ts 用扣除后的子集对上原来的签名）。
 * - 草花丛：south_home 分区那 12 簇因为公司楼占了原来的一簇位置而重新取样（grass_76..84 序号顺延、末尾补一簇），
 *   其余 124 簇逐个不变（doc48TownTransit.test.ts 对上 344267520）。
 */
const HEAD_UPRIGHT_SIGNATURE = 2974177930;
const HEAD_GRASS_SIGNATURE = 302883563;
const signature = (list: readonly TownPropDef[]): number => hashSeed(list.map((p) => `${p.id}:${p.kind}:${p.x}:${p.y}:${p.variant ?? ''}`).join(';'));

/** 47 号 §7 的种子表（方案原文，逐行照抄；测试用它独立核对实现里的种子） */
const PLAN: ReadonlyArray<{ readonly zone: string; readonly shade: ReadonlyArray<readonly [number, number]>; readonly blossom: ReadonlyArray<readonly [number, number]> }> = [
  { zone: 'nw_magic', shade: [[240, 160], [1450, 120], [650, 1020], [1480, 1090]], blossom: [[880, 980], [1180, 1020]] },
  { zone: 'market', shade: [[2450, 120], [3020, 125], [3620, 130], [3400, 1000]], blossom: [[2260, 950], [2950, 1110]] },
  { zone: 'plaza_outer', shade: [[1540, 1010], [2260, 1010], [1540, 1840], [2260, 1840]], blossom: [[1700, 990], [2100, 1850]] },
  { zone: 'garden_park', shade: [[610, 1700], [830, 1770], [1070, 1900], [1550, 2100], [880, 2880], [1680, 2940]], blossom: [[710, 1900], [1160, 2030], [1010, 3000], [1560, 3000]] },
  { zone: 'bank', shade: [[2940, 1800], [3460, 2010]], blossom: [[2480, 1970], [3610, 2340]] },
  { zone: 'east_home', shade: [[4760, 190], [5500, 180], [6170, 190], [4800, 1740], [6110, 1780], [6140, 2350]], blossom: [[5000, 920], [6000, 1960]] },
  { zone: 'south_home', shade: [[620, 4550], [1040, 4560], [1520, 3800], [3050, 4500]], blossom: [[2150, 4560], [2740, 4560]] },
  { zone: 'east_belt', shade: [[4100, 1160], [4420, 1740]], blossom: [] },
];

/** 方案派生出的 48 棵种子：ID = tree47_<区域>_<kind>_<两位序号>，variant = (序号 + 区域序号) % 4 */
const expectedSeeds = PLAN.flatMap((row, zi) =>
  (['shade', 'blossom'] as const).flatMap((art) =>
    row[art].map(([x, y], i) => ({
      id: `tree47_${row.zone}_${art}_${String(i + 1).padStart(2, '0')}`,
      kind: art === 'shade' ? 'town.tree.shade' : 'town.tree.blossom',
      x,
      y,
      variant: (i + 1 + zi + 1) % 4,
    })),
  ),
);

/** 原有 62 棵树（18 开花 + 44 绿荫）的 ID / 坐标 / 变体：改动前逐棵抄自 townProps.ts */
const EXISTING_TREES: ReadonlyArray<readonly [string, 'shade' | 'blossom', number, number, number]> = [
  ['plaza_blossom_ne', 'blossom', 2006, 1324, 0], ['plaza_blossom_nw', 'blossom', 1794, 1324, 1], ['plaza_blossom_sw', 'blossom', 1794, 1536, 2], ['plaza_blossom_se', 'blossom', 2006, 1536, 3],
  ['home_blossom_w', 'blossom', 456, 404, 1], ['home_blossom_e', 'blossom', 720, 126, 2], ['pocket_blossom', 'blossom', 1096, 1004, 0],
  ['market_blossom_w', 'blossom', 3128, 966, 2], ['market_blossom_e', 'blossom', 3664, 1064, 3],
  ['bank_blossom_w', 'blossom', 2076, 2402, 0], ['bank_blossom_e', 'blossom', 2648, 2402, 1], ['civic_blossom', 'blossom', 2742, 2402, 3],
  ['ehn_blossom_1', 'blossom', 4740, 330, 1], ['ehn_blossom_2', 'blossom', 5170, 330, 2], ['ehn_blossom_3', 'blossom', 6110, 330, 0],
  ['ehm_blossom_1', 'blossom', 4785, 1120, 3], ['ehm_blossom_2', 'blossom', 6100, 1100, 1], ['sh_blossom_1', 'blossom', 900, 3860, 2],
  ['north_shade_1', 'shade', 867, 466, 0], ['north_shade_2', 'shade', 1277, 466, 1], ['north_shade_3', 'shade', 1700, 466, 2], ['north_shade_4', 'shade', 2700, 1800, 3], ['north_shade_5', 'shade', 3301, 466, 0],
  ['north_shade_6', 'shade', 130, 200, 1], ['north_shade_7', 'shade', 1070, 112, 2],
  ['plaza_shade_ne', 'shade', 2015, 1153, 3], ['plaza_shade_se', 'shade', 2177, 1545, 0], ['plaza_shade_sw', 'shade', 1785, 1707, 1], ['plaza_shade_nw', 'shade', 1623, 1315, 2],
  ['garden_shade_1', 'shade', 520, 1662, 0], ['garden_shade_2', 'shade', 706, 1810, 1], ['garden_shade_3', 'shade', 902, 1908, 2], ['garden_shade_4', 'shade', 566, 2010, 3],
  ['garden_shade_5', 'shade', 1484, 1700, 0], ['garden_shade_6', 'shade', 1604, 1904, 1], ['garden_shade_7', 'shade', 1656, 2204, 2], ['garden_shade_8', 'shade', 1004, 2052, 3],
  ['park_shade_1', 'shade', 1000, 2806, 0], ['park_shade_2', 'shade', 1624, 2822, 1], ['park_shade_3', 'shade', 1606, 3060, 2],
  ['west_shade_1', 'shade', 453, 900, 1], ['west_shade_2', 'shade', 453, 1160, 2], ['west_shade_3', 'shade', 453, 1760, 0], ['west_shade_4', 'shade', 453, 2040, 3], ['west_shade_5', 'shade', 453, 2300, 1],
  ['east_shade_1', 'shade', 3747, 900, 2], ['east_shade_2', 'shade', 3747, 1760, 3], ['east_shade_3', 'shade', 3747, 2040, 0],
  ['ehm_shade_1', 'shade', 4920, 2050, 0], ['ehm_shade_2', 'shade', 6110, 2050, 1], ['ef_shade_1', 'shade', 4900, 3000, 2], ['ef_shade_2', 'shade', 6020, 3000, 3],
  ['sh_shade_1', 'shade', 360, 3850, 1], ['sh_shade_2', 'shade', 2910, 3870, 0],
  ['belt_shade_n_1', 'shade', 4060, 1250, 0], ['belt_shade_n_2', 'shade', 4160, 1250, 1], ['belt_shade_n_3', 'shade', 4260, 1250, 2], ['belt_shade_n_4', 'shade', 4360, 1250, 3],
  ['belt_shade_s_1', 'shade', 4060, 1610, 2], ['belt_shade_s_2', 'shade', 4160, 1610, 3], ['belt_shade_s_3', 'shade', 4260, 1610, 0], ['belt_shade_s_4', 'shade', 4360, 1610, 1],
];

/** 住宅门 64 宽净空通道占的导航格（与 PropAuditor 同一套算法，测试里独立重算） */
const corridorCells = new Set<number>();
for (const d of HOME_DOORS) {
  const fc = network.forecourts.find((f) => f.doorId === d.id);
  const y1 = fc ? fc.y + fc.height : d.y + 60;
  const c0 = Math.floor((d.x - FORECOURT_CLEAR_WIDTH / 2) / TOWN_NAV_CELL);
  const c1 = Math.floor((d.x + FORECOURT_CLEAR_WIDTH / 2) / TOWN_NAV_CELL);
  const r0 = Math.floor((d.y - 26) / TOWN_NAV_CELL);
  const r1 = Math.floor((y1 - 0.001) / TOWN_NAV_CELL);
  for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) corridorCells.add(r * 1000 + c);
}

/** 一棵新树若不合法，违反了哪些规则（测试独立重算，不调用落位逻辑） */
function treeViolations(p: TownPropDef): string[] {
  const out: string[] = [];
  const rect = townPropNavRect(p);
  if (!rect) return ['没有碰撞盒'];
  const trunk: Rect = { x: p.x - 7, y: p.y - 6, w: 14, h: 10 };
  if (rect.x < 20 || rect.y < 20 || rect.x + rect.w > TOWN_WORLD_W - 20 || rect.y + rect.h > TOWN_WORLD_H - 20) out.push('在世界边缘之外');
  for (const lot of TOWN_RESERVED_LOTS) if (rectsOverlap(rect, lot, 4)) out.push(`压预留地块 ${lot.id}`);
  for (const s of TOWN_BUS_STOPS) if (rectsOverlap(rect, s.rect, 4)) out.push(`压公交预留 ${s.id}`);
  for (const s of TOWN_BUS_STOP_AREAS_48) if (rectsOverlap(rect, s.rect, 4)) out.push(`压 48 号站牌区域 ${s.id}`);
  const c0 = Math.floor(rect.x / TOWN_NAV_CELL);
  const c1 = Math.floor((rect.x + rect.w - 0.001) / TOWN_NAV_CELL);
  const r0 = Math.floor(rect.y / TOWN_NAV_CELL);
  const r1 = Math.floor((rect.y + rect.h - 0.001) / TOWN_NAV_CELL);
  for (let r = r0; r <= r1; r++) {
    for (let c = c0; c <= c1; c++) {
      if (corridorCells.has(r * 1000 + c)) out.push('占住宅门净空通道');
      const cx = (c + 0.5) * TOWN_NAV_CELL;
      const cy = (r + 0.5) * TOWN_NAV_CELL;
      if (network.isPedCell(cx, cy)) out.push('占人行铺装');
      if (network.isOnVehicle(cx, cy) || network.isOnCrosswalk(cx, cy) || network.isOnVehicle(cx - 9, cy) || network.isOnVehicle(cx + 9, cy) || network.isOnVehicle(cx, cy - 9) || network.isOnVehicle(cx, cy + 9)) out.push('压车行道 / 斑马线');
    }
  }
  for (const b of TOWN_BUILDINGS) {
    if (rectsOverlap(rect, townBuildingNavRect(b))) out.push(`进建筑体量 ${b.id}`);
    if (rectsOverlap(trunk, { x: b.x, y: b.top, w: b.width, h: b.height })) out.push(`树干在 ${b.id} 的可见体量（含屋顶）里`);
  }
  for (const [px, py] of [[p.x, p.y], [trunk.x, trunk.y], [trunk.x + trunk.w, trunk.y], [trunk.x, trunk.y + trunk.h], [trunk.x + trunk.w, trunk.y + trunk.h]]) {
    if (network.isOnVehicle(px, py) || network.isOnCrosswalk(px, py) || network.isOnWalk(px, py)) out.push(`树干压铺装 / 车道 (${px}, ${py})`);
  }
  for (const patch of TOWN_WALK_PATCHES) if (rectsOverlap(trunk, patch)) out.push('树干压庭院铺装补丁');
  for (const o of props.upright) {
    if (o.id === p.id) continue;
    const other = townPropNavRect(o) ?? { x: o.x - 6, y: o.y - 6, w: 12, h: 12 };
    const marker = (rect.w <= 14 && rect.h <= 14) || (other.w <= 14 && other.h <= 14);
    if (rectsOverlap(rect, other, marker ? 26 : 0)) out.push(`与景物 ${o.id} 重叠`);
  }
  // 草花丛先于新树生成：新树必须让出每一簇的净空（与生成器的 nearProp 同一组数：树干碰撞盒中心 ±70 / ±46）
  for (const g of props.byKind('town.grass_cluster')) {
    if (Math.abs(g.x - p.x) < 70 && Math.abs(g.y - (p.y - 1)) < 46) out.push(`在草花丛 ${g.id} 的净空里`);
  }
  const reserve = BUS_COMPANY_SOFT_RESERVE;
  if (rectsOverlap(trunk, reserve.building)) out.push('在公交公司地块软保留内');
  if (rectsOverlap(trunk, reserve.depot)) out.push('在车库软保留内');
  if (rectsOverlap(trunk, reserve.entrance)) out.push('在车库车辆出入口走廊内');
  if (Math.hypot(p.x - reserve.crossing.x, p.y - reserve.crossing.y) < reserve.crossing.radius) out.push('离公司过街点不足 60');
  const box = treeCrownBox(p);
  const crown: Rect = { x: p.x + box.x0, y: p.y + box.y0, w: box.x1 - box.x0, h: box.y1 - box.y0 };
  for (const s of TOWN_BUS_STOP_AREAS_48) if (rectsOverlap(crown, s.rect)) out.push(`树冠盖住站牌区域 ${s.id}`);
  for (const t of allTrees) if (t.id !== p.id && Math.hypot(t.x - p.x, t.y - p.y) < 90) out.push(`离树 ${t.id} 不足 90`);
  for (const j of TOWN_JUNCTIONS) if (Math.hypot(j.x - p.x, j.y - p.y) < 190) out.push(`离路口 ${j.id} 不足 190`);
  for (const c of network.crosswalks) if (Math.hypot(c.x - p.x, c.y - p.y) < 100) out.push(`离过街点 ${c.id} 不足 100`);
  for (const f of network.forecourts) if (rectsOverlap(trunk, { x: f.x, y: f.y, w: f.width, h: f.height })) out.push(`占门前步道 ${f.doorId}`);
  for (const b of TOWN_BUILDINGS) {
    const baseY = buildingBaseY(b);
    for (const d of b.doors) if (rectsOverlap(crown, { x: d.spec.x - d.spec.width / 2, y: baseY - d.spec.height, w: d.spec.width, h: d.spec.height })) out.push(`树冠盖住门 ${d.id}`);
  }
  for (const o of props.upright) {
    const bounds = o.kind === 'town.store_sign' || o.kind === 'town.wayfinding_sign' ? townPropBounds(o) : null;
    if (bounds && rectsOverlap(crown, { x: o.x + bounds.offsetX, y: o.y + bounds.offsetY, w: bounds.width, h: bounds.height })) out.push(`树冠盖住招牌 ${o.id}`);
  }
  for (const v of auditTreeLampClearance([p])) out.push(`景观灯净空 ${v.lampId} (${v.rule})`);
  return out;
}

/** 取出母版里的一整个 <g>…</g>（含花瓣的嵌套 <g>） */
function symbolGroup(id: string): string {
  const all = townPropSymbols();
  const start = all.indexOf(`<g id="${id}">`);
  expect(start, `母版 ${id} 存在`).toBeGreaterThanOrEqual(0);
  const tags = /<g\b|<\/g>/g;
  tags.lastIndex = start;
  let depth = 0;
  for (let m = tags.exec(all); m; m = tags.exec(all)) {
    if (m[0] === '</g>') {
      if (--depth === 0) return all.slice(start, tags.lastIndex);
    } else depth += 1;
  }
  throw new Error(`母版 ${id} 的 <g> 不配对`);
}

describe('47 号 §7：48 棵新树的种子与落位', () => {
  it('种子表与方案逐项一致：8 个区域、32 绿荫 + 16 开花、ID 唯一、variant = (序号 + 区域序号) % 4', () => {
    expect(expectedSeeds).toHaveLength(48);
    expect(TOWN_TREE47_SEEDS).toHaveLength(48);
    expect(TOWN_TREE47_SEEDS.map((s) => ({ id: s.prop.id, kind: s.prop.kind, x: s.prop.x, y: s.prop.y, variant: s.prop.variant }))).toEqual(expectedSeeds);
    expect(new Set(TOWN_TREE47_SEEDS.map((s) => s.prop.id)).size).toBe(48);
    expect(TOWN_TREE47_SEEDS.filter((s) => s.prop.kind === 'town.tree.shade')).toHaveLength(32);
    expect(TOWN_TREE47_SEEDS.filter((s) => s.prop.kind === 'town.tree.blossom')).toHaveLength(16);
    for (const s of TOWN_TREE47_SEEDS) {
      expect(s.prop.id, s.prop.id).toMatch(/^tree47_[a-z_]+_(shade|blossom)_\d{2}$/);
      expect(s.prop.solid, s.prop.id).toEqual({ x: -7, y: -6, w: 14, h: 10 });
      // 种子都在自己的区域范围内
      expect(s.prop.x >= s.zone.x && s.prop.x <= s.zone.x + s.zone.w && s.prop.y >= s.zone.y && s.prop.y <= s.zone.y + s.zone.h, s.prop.id).toBe(true);
    }
  });

  it('落位结果：恰好 48 棵、种类 32 / 16、ID 唯一；原位合法或留有挪动记录；PropAuditor issues 为 0', () => {
    expect(newTrees).toHaveLength(48);
    expect(newTrees.filter((t) => t.kind === 'town.tree.shade')).toHaveLength(32);
    expect(newTrees.filter((t) => t.kind === 'town.tree.blossom')).toHaveLength(16);
    expect(new Set(props.all.map((p) => p.id)).size).toBe(props.all.length);
    expect(new Set(newTrees.map((t) => t.id))).toEqual(new Set(expectedSeeds.map((s) => s.id)));
    // 全部种子都落位了；没有解决不了的种子（47 号的失败也记在同一个 issues 里）
    expect(props.issues).toEqual([]);
    expect(props.issues.filter((i) => i.id.startsWith('tree47_'))).toEqual([]);
    // 47 号的挪动只在 treeAudit 里，不混进 43 号的 audit
    expect(props.audit.some((m) => m.id.startsWith('tree47_'))).toBe(false);
    const seedOf = new Map(TOWN_TREE47_SEEDS.map((s) => [s.prop.id, s]));
    const moved = new Set(props.treeAudit.map((m) => m.id));
    expect(moved.size).toBe(props.treeAudit.length);
    for (const t of newTrees) {
      const seed = seedOf.get(t.id)!;
      const move = props.treeAudit.find((m) => m.id === t.id);
      if (!move) {
        expect([t.x, t.y, t.variant], `${t.id} 原位落定`).toEqual([seed.prop.x, seed.prop.y, seed.prop.variant]);
        continue;
      }
      expect(move.from, t.id).toEqual({ x: seed.prop.x, y: seed.prop.y });
      expect(move.to, t.id).toEqual({ x: t.x, y: t.y });
      expect(move.distance, t.id).toBeCloseTo(Math.hypot(t.x - seed.prop.x, t.y - seed.prop.y), 6);
      expect(move.reason.length, t.id).toBeGreaterThan(0);
      const chebyshev = Math.max(Math.abs(t.x - seed.prop.x), Math.abs(t.y - seed.prop.y));
      if (move.stage === 'ring') {
        // 现有审计器的 20 单位环：环半径（切比雪夫）≤80，斜角上最远 80√2
        expect(chebyshev, t.id).toBeLessThanOrEqual(80);
        expect(chebyshev, t.id).toBeGreaterThan(0);
        expect(chebyshev % 20, t.id).toBe(0);
      } else {
        // 环搜索已经覆盖了环半径 80 以内的全部 20 网格点，所以网格阶段一定在环外
        expect(chebyshev, t.id).toBeGreaterThan(80);
        expect(move.distance, t.id).toBeLessThanOrEqual(180);
        expect((t.x - seed.prop.x) % 40 === 0 && (t.y - seed.prop.y) % 40 === 0, `${t.id} 在 40 网格上`).toBe(true);
        expect(t.x >= seed.zone.x && t.x <= seed.zone.x + seed.zone.w && t.y >= seed.zone.y && t.y <= seed.zone.y + seed.zone.h, `${t.id} 在同区域内`).toBe(true);
      }
    }
  });

  it('每棵新树都合法：路 / 水 / 建筑 / 景物 / 其它树干 / 软保留 / 公交站 / 门 / 路口 / 过街 / 招牌 / 灯', () => {
    const bad = newTrees.flatMap((t) => treeViolations(t).map((why) => `${t.id} (${t.x}, ${t.y}): ${why}`));
    expect(bad).toEqual([]);
  });

  it('新树不改变 NPC 可走的铺装格（道路连通不变），只挡草地格', () => {
    const grid = (list: readonly TownPropDef[]) =>
      build2DNavGrid({
        originX: 0,
        originY: 0,
        cols: TOWN_WORLD_W / TOWN_NAV_CELL,
        rows: TOWN_WORLD_H / TOWN_NAV_CELL,
        cellSize: TOWN_NAV_CELL,
        defaultWalkable: true,
        blockedRects: [
          { id: 'border_top', x: 0, y: 0, width: TOWN_WORLD_W, height: 20 },
          ...TOWN_BUILDINGS.map((b) => {
            const r = townBuildingNavRect(b);
            return { id: `bld_${b.id}`, x: r.x, y: r.y, width: r.w, height: r.h };
          }),
          ...propSolidRects(list),
        ],
      });
    const before = grid(props.all.filter((p) => !is47(p)));
    const after = grid(props.all);
    let pedCells = 0;
    const lost: string[] = [];
    for (let r = 0; r < before.rows; r++) {
      for (let c = 0; c < before.cols; c++) {
        if (!before.walkable[r][c] || !network.isPedCell((c + 0.5) * TOWN_NAV_CELL, (r + 0.5) * TOWN_NAV_CELL)) continue;
        pedCells += 1;
        if (!after.walkable[r][c]) lost.push(`(${c * TOWN_NAV_CELL}, ${r * TOWN_NAV_CELL})`);
      }
    }
    expect(pedCells).toBeGreaterThan(8000);
    expect(lost).toEqual([]);
  });

  it('现有景物数量与位置：原有 62 棵树逐棵原样，其余种类数量不变（48 号的站务设施与景观灯、70 / 74 号的公寓门牌另计）', () => {
    const count = (kind: Parameters<typeof props.byKind>[0]): number => props.byKind(kind).length;
    const old = props.all.filter((p) => isTownTree(p) && !is47(p));
    const row = (t: TownPropDef): [string, string, number, number, number] => [t.id, t.kind === 'town.tree.shade' ? 'shade' : 'blossom', t.x, t.y, t.variant ?? 0];
    expect(old.map(row).sort((a, b) => a[0].localeCompare(b[0]))).toEqual([...EXISTING_TREES].sort((a, b) => a[0].localeCompare(b[0])));
    expect(count('town.tree.blossom')).toBe(18 + 16);
    expect(count('town.tree.shade')).toBe(44 + 32);
    expect(count('town.flowerbed.round') + count('town.flowerbed.long')).toBe(24);
    expect(count('town.shrub')).toBe(66);
    // 14 → 22：48 号 §3.2 每站 1 张候车椅（与镇长椅同一种景物）
    expect(count('town.bench')).toBe(14 + 8);
    expect(count('town.planter')).toBe(44);
    expect(count('town.bin')).toBe(6);
    expect(count('town.fence')).toBe(16);
    expect(count('town.wayfinding_sign')).toBe(12);
    // 2 → 3：48 号 §3.1 公交公司主门的营业牌
    expect(count('town.store_sign')).toBe(2 + 1);
    expect(count('town.fountain')).toBe(1);
    expect(count('town.pond')).toBe(1);
    expect(count('town.doorplate')).toBe(25);
    expect(count('town.mailbox')).toBe(11);
    expect(count('town.mailbox_bank')).toBe(1);
    // 7 → 8：第 8 站（公交公司站）的站牌
    expect(count('town.bus_stop')).toBe(7 + 1);
    expect(count('town.street_lamp')).toBe(LAMP_COUNT);
    expect(count('town.grass_cluster')).toBe(GRASS_COUNT);
    // 48 号新增：每站 1 块线路牌 + 1 座雨棚（8 站），32 组公园景观灯
    expect(count('town.bus_route_board')).toBe(8);
    expect(count('town.bus_shelter')).toBe(8);
    expect(count('park.mushroom_lamp')).toBe(8);
    expect(count('park.star_lamp')).toBe(6);
    expect(count('park.tree_string')).toBe(4);
    expect(count('park.fountain_light')).toBe(8);
    expect(count('park.lotus_light')).toBe(6);
    // 既有景物的 ID / 种类 / 坐标 / 变体逐个不变（签名见上面常量旁的说明）
    expect(signature(beforeExtraApartments(props.upright.filter((p) => !is47(p))))).toBe(HEAD_UPRIGHT_SIGNATURE);
    expect(signature(props.byKind('town.grass_cluster'))).toBe(HEAD_GRASS_SIGNATURE);
    // 每栋住宅地块仍有 4 簇草花丛
    for (const b of TOWN_BUILDINGS.filter((it) => it.homes?.length)) {
      expect(props.all.filter((p) => p.kind === 'town.grass_cluster' && p.id.startsWith(`${b.id}_grass_`)), b.id).toHaveLength(4);
    }
  });
});

describe('48 号 §8：树木 / 景观灯净空', () => {
  it('灯位数据：32 个 = 蘑菇 8 + 星 6 + 树上串灯 4 组 + 喷泉 8 + 荷花 6', () => {
    expect(TOWN_PARK_LAMP_SEEDS).toHaveLength(32);
    const by = (asset: string): typeof TOWN_PARK_LAMP_SEEDS => TOWN_PARK_LAMP_SEEDS.filter((l) => l.assetId === asset);
    expect(by('park.mushroom_lamp').map((l) => [l.x, l.y])).toEqual([[930, 2820], [1040, 2860], [1170, 2820], [1500, 2840], [1660, 2820], [1080, 3060], [1500, 3080], [1670, 3050]]);
    expect(by('park.star_lamp').map((l) => [l.x, l.y])).toEqual([[1680, 1240], [2120, 1240], [1680, 1620], [2120, 1620], [800, 1900], [1500, 1950]]);
    // 树上串灯：绑在四棵锚定树的树冠中心
    expect(by('park.tree_string').map((l) => l.treeId)).toEqual([...TOWN_STRING_LIGHT_TREE_IDS]);
    for (const l of by('park.tree_string')) {
      const tree = props.byId(l.treeId!)!;
      const crown = treeCrownCircle(tree);
      expect([l.x, l.y], l.id).toEqual([tree.x + crown.cx, tree.y + crown.cy]);
    }
    // 喷泉 8 盏：均布在美术里水池的椭圆上（中心 / 半径取自 #twp_fountain，不另写一套坐标）
    const fountain = props.byId('fountain')!;
    const pool = /<ellipse cx="(-?[\d.]+)" cy="(-?[\d.]+)" rx="([\d.]+)" ry="([\d.]+)" fill="url\(#twp_pool\)"/.exec(symbolGroup('twp_fountain'));
    expect(pool, '喷泉母版里有水池椭圆').not.toBeNull();
    const [pcx, pcy, prx, pry] = pool!.slice(1).map(Number);
    const fountainLamps = by('park.fountain_light');
    expect(fountainLamps).toHaveLength(8);
    fountainLamps.forEach((l, k) => {
      const dx = (l.x - (fountain.x + pcx)) / prx;
      const dy = (l.y - (fountain.y + pcy)) / pry;
      expect(Math.abs(Math.hypot(dx, dy) - 1), l.id).toBeLessThan(0.03);
      const angle = ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360;
      // 坐标取整后角度有约 1° 的误差
      expect(Math.abs(angle - (22.5 + 45 * k)), l.id).toBeLessThan(1.5);
      expect(l.waterOnly, l.id).toBe(true);
    });
    // 荷花 6 盏：荷花池实例的 0.65 椭圆半径，30 / 90 / 150 / 210 / 270 / 330 度
    const pond = props.byId('pond')!;
    const lotus = by('park.lotus_light');
    expect(lotus).toHaveLength(6);
    lotus.forEach((l, k) => {
      const dx = (l.x - pond.x) / pond.rx!;
      const dy = (l.y - pond.y) / pond.ry!;
      expect(Math.abs(Math.hypot(dx, dy) - 0.65), l.id).toBeLessThan(0.02);
      expect(Math.abs(((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360 - (30 + 60 * k)), l.id).toBeLessThan(1.5);
      expect(l.waterOnly, l.id).toBe(true);
    });
    expect(new Set(TOWN_PARK_LAMP_SEEDS.map((l) => l.id)).size).toBe(32);
  });

  it('净空规则：全部树对全部灯 0 违规；规则本身能报出树干净空与光晕被盖', () => {
    expect(TREE_LAMP_MIN_CLEARANCE).toBe(36);
    expect(LAMP_HALO_RADIUS).toBe(60);
    expect(auditTreeLampClearance(allTrees, TOWN_PARK_LAMP_SEEDS)).toEqual([]);
    const lamp = TOWN_PARK_LAMP_SEEDS.find((l) => l.assetId === 'park.mushroom_lamp')!;
    const fake = (x: number, y: number): TownPropDef => ({ id: 'fake_tree', kind: 'town.tree.shade', x, y, variant: 0 });
    // (a) 树干脚点离灯底座不足 36
    expect(auditTreeLampClearance([fake(lamp.x + 30, lamp.y)], [lamp])).toEqual([{ lampId: lamp.id, treeId: 'fake_tree', rule: 'trunk_clearance', distance: 30, required: 36 }]);
    expect(auditTreeLampClearance([fake(lamp.x + 36, lamp.y)], [lamp])).toEqual([]);
    // (b) 树冠外接圆的圆心正好压在灯上：光晕被完全盖住（此时树干净空是满足的）
    const crown = treeCrownCircle(fake(0, 0));
    const over = fake(lamp.x - crown.cx, lamp.y - crown.cy);
    expect(auditTreeLampClearance([over], [lamp])).toEqual([{ lampId: lamp.id, treeId: 'fake_tree', rule: 'halo_covered', distance: 0, required: crown.r - LAMP_HALO_RADIUS }]);
    expect(Math.hypot(over.x - lamp.x, over.y - lamp.y)).toBeGreaterThanOrEqual(TREE_LAMP_MIN_CLEARANCE);
    // 边界：圆心离灯 R - 60 以内算被盖（规则要求严格大于），再多 0.05 就不算
    const edge = crown.r - LAMP_HALO_RADIUS;
    expect(auditTreeLampClearance([fake(lamp.x - crown.cx + edge - 0.05, lamp.y - crown.cy)], [lamp]).map((v) => v.rule)).toEqual(['halo_covered']);
    expect(auditTreeLampClearance([fake(lamp.x - crown.cx + edge + 0.05, lamp.y - crown.cy)], [lamp])).toEqual([]);
    // 树上串灯：没有底座，不参与 (a)；绑定的那棵树自己的树冠不算，别树的树冠盖住它才算
    const stringLamp = TOWN_PARK_LAMP_SEEDS.find((l) => l.assetId === 'park.tree_string')!;
    const bound = props.byId(stringLamp.treeId!)!;
    expect(auditTreeLampClearance([bound], [stringLamp])).toEqual([]);
    const other = { ...fake(bound.x, bound.y), variant: bound.variant };
    expect(auditTreeLampClearance([other], [stringLamp]).map((v) => v.rule)).toEqual(['halo_covered']);
  });

  it('树冠外接圆 / 外接矩形取自 renderer 母版：逐圆对拍，半径是实际最大外延', () => {
    const TOL = 0.15; // renderer 的坐标保留 1 位小数
    for (const kind of ['town.tree.shade', 'town.tree.blossom'] as const) {
      for (let v = 0; v < 4; v++) {
        const tree: TownPropDef = { id: `probe_${kind}_${v}`, kind, x: 0, y: 0, variant: v };
        const art = kind === 'town.tree.shade' ? 'shade' : 'blossom';
        const circles = [...symbolGroup(`twp_${art}_${v}_top`).matchAll(/<circle cx="(-?[\d.]+)" cy="(-?[\d.]+)" r="([\d.]+)"/g)].map((m) => ({ cx: Number(m[1]), cy: Number(m[2]), r: Number(m[3]) }));
        expect(circles.length, `${art}_${v} 母版里的圆`).toBeGreaterThanOrEqual(12);
        const shapes = treeCrownShapes(tree);
        for (const c of circles) {
          expect(shapes.some((s) => Math.hypot(c.cx - s.cx, c.cy - s.cy) + c.r <= s.r + TOL), `${art}_${v} 的圆 (${c.cx}, ${c.cy}, ${c.r}) 在 core 的形状里`).toBe(true);
        }
        const box = treeCrownBox(tree);
        const circle = treeCrownCircle(tree);
        const ext = { x0: Math.min(...circles.map((c) => c.cx - c.r)), x1: Math.max(...circles.map((c) => c.cx + c.r)), y0: Math.min(...circles.map((c) => c.cy - c.r)), y1: Math.max(...circles.map((c) => c.cy + c.r)) };
        expect(Math.abs(box.x0 - ext.x0), `${art}_${v} x0`).toBeLessThanOrEqual(TOL);
        expect(Math.abs(box.x1 - ext.x1), `${art}_${v} x1`).toBeLessThanOrEqual(TOL);
        expect(Math.abs(box.y0 - ext.y0), `${art}_${v} y0`).toBeLessThanOrEqual(TOL);
        expect(Math.abs(box.y1 - ext.y1), `${art}_${v} y1`).toBeLessThanOrEqual(TOL);
        const farthest = Math.max(...circles.map((c) => Math.hypot(c.cx - circle.cx, c.cy - circle.cy) + c.r));
        expect(Math.abs(circle.r - farthest), `${art}_${v} 半径 = 实际最大外延`).toBeLessThanOrEqual(TOL);
        // 外接圆包住全部树冠形状，且落在 renderer 的可见包围盒里
        for (const s of shapes) expect(Math.hypot(s.cx - circle.cx, s.cy - circle.cy) + s.r).toBeLessThanOrEqual(circle.r + 1e-9);
        const bounds = townPropBounds(tree)!;
        expect(box.x0 >= bounds.offsetX && box.x1 <= bounds.offsetX + bounds.width && box.y0 >= bounds.offsetY && box.y1 <= bounds.offsetY + bounds.height).toBe(true);
      }
    }
  });
});

describe('锚定树（48 号 §8 树上串灯绑定的四棵）', () => {
  const LOCKED: ReadonlyArray<readonly [string, number, number, number]> = [
    ['plaza_shade_ne', 2015, 1153, 3], ['plaza_shade_se', 2177, 1545, 0], ['garden_shade_2', 706, 1810, 1], ['garden_shade_6', 1604, 1904, 1],
  ];

  it('四棵树带 anchorLocked、坐标与变体未变，且从未出现在任何挪动 / issue 记录里', () => {
    expect([...TOWN_STRING_LIGHT_TREE_IDS]).toEqual(LOCKED.map(([id]) => id));
    expect(allTrees.filter((t) => t.anchorLocked).map((t) => t.id).sort()).toEqual(LOCKED.map(([id]) => id).sort());
    for (const [id, x, y, variant] of LOCKED) {
      const t = props.byId(id)!;
      expect([t.x, t.y, t.variant, t.anchorLocked], id).toEqual([x, y, variant, true]);
      expect(props.audit.some((m) => m.id === id), id).toBe(false);
      expect(props.treeAudit.some((m) => m.id === id), id).toBe(false);
      expect(props.issues.some((i) => i.id === id), id).toBe(false);
    }
  });

  it('落位逻辑遇到锚定树永不挪动（即使原位不合法），同一位置的非锚定树则会被挪走', () => {
    const world = { x: 0, y: 0, w: TOWN_WORLD_W, h: TOWN_WORLD_H };
    const placed = [...existingUpright, ...props.byKind('town.grass_cluster')];
    const fresh = (): PropAuditor => {
      const auditor = new PropAuditor(network);
      auditor.register(existingUpright.filter((p) => p.kind !== 'town.doorplate'));
      return auditor;
    };
    // 北街车行道正中：不合法的位置
    const locked = { ...props.byId('plaza_shade_ne')!, x: 1500, y: 620 };
    const auditor = fresh();
    const out = settleTownTrees(auditor, network, placed, [{ prop: locked, zone: world }]);
    expect(out.trees).toHaveLength(1);
    expect([out.trees[0].x, out.trees[0].y, out.trees[0].id], '锚定树原样返回').toEqual([1500, 620, 'plaza_shade_ne']);
    expect(out.audit).toEqual([]);
    expect(auditor.moves).toEqual([]);
    expect(auditor.issues.map((i) => i.id)).toEqual(['plaza_shade_ne']);
    // 公共审计器的 settle 同样不挪锚定树
    const base = fresh();
    expect(base.settle(locked)).toBe(locked);
    expect(base.moves).toEqual([]);
    // 对照：同一位置的非锚定树会被挪到合法位置
    const free = { ...locked, id: 'tree47_probe_free', anchorLocked: false };
    const control = fresh();
    const moved = settleTownTrees(control, network, placed, [{ prop: free, zone: world }]);
    expect(control.issues).toEqual([]);
    expect(moved.audit).toHaveLength(1);
    expect(moved.audit[0]).toMatchObject({ id: 'tree47_probe_free', from: { x: 1500, y: 620 }, stage: 'grid' });
    expect(treeViolations(moved.trees[0])).toEqual([]);
  });
});

/** 设 DOC47_TREE_REPORT=1：打印最终坐标、挪动记录和各类景物数量（人工核对用；不设时这条用例什么都不做） */
it('DOC47_TREE_REPORT：打印最终坐标与挪动记录', () => {
  if (!process.env.DOC47_TREE_REPORT) return;
  const seedOf = new Map(TOWN_TREE47_SEEDS.map((s) => [s.prop.id, s.prop]));
  const moved = new Map(props.treeAudit.map((m) => [m.id, m]));
  console.log(`DOC47 TREES (${newTrees.length})\n` + newTrees.map((t) => `${t.id}\t${t.kind === 'town.tree.shade' ? 'shade' : 'blossom'}\t${t.x}\t${t.y}\t${t.variant}`).join('\n'));
  console.log(`DOC47 MOVES (${props.treeAudit.length})\n` + props.treeAudit.map((m) => `${m.id}\t(${m.from.x},${m.from.y})->(${m.to.x},${m.to.y})\t${m.stage}\t${m.distance.toFixed(2)}\t${m.reason}`).join('\n'));
  console.log(`DOC47 UNMOVED (${newTrees.filter((t) => !moved.has(t.id)).length})\n` + newTrees.filter((t) => !moved.has(t.id)).map((t) => `${t.id}\t(${seedOf.get(t.id)!.x},${seedOf.get(t.id)!.y})`).join('\n'));
  console.log('DOC47 COUNTS\n' + [...new Set(props.all.map((p) => p.kind))].sort().map((k) => `${k}\t${props.byKind(k).length}`).join('\n'));
  console.log(`DOC47 ISSUES (${props.issues.length})\n` + props.issues.map((i) => `${i.id}\t${i.detail}`).join('\n'));
  console.log(`DOC47 LAMPS (${TOWN_PARK_LAMP_SEEDS.length})\n` + TOWN_PARK_LAMP_SEEDS.map((l) => `${l.id}\t${l.assetId}\t${l.x}\t${l.y}`).join('\n'));
});
