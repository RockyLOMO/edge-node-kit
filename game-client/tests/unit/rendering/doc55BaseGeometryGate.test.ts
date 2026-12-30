/**
 * 55 号 T24「146 个新增与受影响基础几何组 768 相位永久门禁 + 1208 颜色 SKU 几何等价证明」：
 *
 * 覆盖对象（单一来源读生产定义 + real items.json）：
 * - 110 款衣装（dress/skirt/top/hoodie/sweater/outerwear/shorts/pants/overalls/pajamas/onesie/astronaut/explorer/chef/swim/sport）
 * - 14 款鞋履（高帮/低帮/玛丽珍/芭蕾平底/短靴/雨靴/凉鞋/拖鞋）
 * - 6 款袜饰（隐形/踝袜/中筒/及膝/过膝/连裤袜）
 * - 16 款头饰（帽子/发箍/发夹/皇冠/蝴蝶结/护耳）
 * 共 146 个可配色基础几何组（展开为 items.json 1208 个 SKU），每组实际跑：
 *   2 身形（girl / boy）× 4 朝向（down / up / left / right）× 3 步态（walk / run / skip）× 32 相位 = 768 个真实相位状态（合计 112,128 相位检查）。
 * 同时证明同几何组下全部 P01–P08 / P09–P12 颜色 SKU 的真实着色差异与颜色归一化几何 SHA-256 100% 等价，
 * 并核对叠穿隐藏内袖、塞靴筒/阔腿裤分层、`PLAN-55-BASE-GEOMETRY-GATE` 记录同步无漂移。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EMPTY_SLOT_IDS } from '../../../../shared/actor/clothing';
import { ActorMotionController } from '../../../src/core/scene/movement/actorMotion';
import { GAIT_SPECS, type GaitKind } from '../../../src/core/scene/movement/gait';
import type { BodyType, FacingDir, ItemDef, Look, Outfit } from '../../../src/core/types';
import { renderCharacter4DirInner, renderCharacterSVG } from '../../../src/renderers/actor/character';
import { getGarmentSpec } from '../../../src/renderers/actor/clothing';
import { GARMENT_DESIGNS, SHOE_DESIGNS, SOCK_DESIGNS } from '../../../src/renderers/actor/clothingArt';
import { splitPaletteSuffix } from '../../../src/renderers/actor/clothingPalettes';
import { HEADWEAR_DESIGNS } from '../../../src/renderers/actor/headwearArt';
import { ActorGaitRig } from '../../../src/ui/scene/actor/actorGaitRig';
import { expectedGarmentContract, type GarmentExpectation } from '../../dynamic-visual/garmentContract.js';
import { garmentBindingsOf, parseStrokeSegment, type SleeveStroke } from '../../dynamic-visual/adapters/garment.js';
import { elbowId, humanViewSelector, readHumanStructure, shoulderId, wristId } from '../../dynamic-visual/adapters/human.js';
import { fakeSvgGeometryReader } from '../../dynamic-visual/probes/anchors.js';
import { MANIFEST_PATH, readCaseIndex, visualInputFingerprint } from '../../dynamic-visual/selection.mjs';
import { FakeSvgEl, parseFakeSvg } from '../../fakeSvg';
import { freshSave, loadContent } from '../../helpers';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const JSON_REPORT_PATH = join(REPO_ROOT, 'docs/game/reports/assets/plan55-base-geometry-gate.json');
const MD_REPORT_PATH = join(REPO_ROOT, 'docs/game/reports/PLAN-55-BASE-GEOMETRY-GATE.md');
const UPDATE_REPORT = process.env.UPDATE_PLAN55_GEOMETRY_GATE === '1';

const PRODUCTION_FILES = [
  'game-client/src/renderers/actor/clothing.ts',
  'game-client/src/renderers/actor/clothingArt.ts',
  'game-client/src/renderers/actor/clothingPalettes.ts',
  'game-client/src/renderers/actor/headwearArt.ts',
  'game-client/src/renderers/actor/limbs.ts',
  'game-client/src/renderers/actor/character.ts',
  'game-client/src/renderers/actor/pantArt.ts',
  'game-client/src/core/scene/actor/pantGeometry.ts',
  'game-client/src/renderers/actor/residentDetails.ts',
  'game-client/src/core/actor/residentStyle.ts',
  'game-client/src/ui/scene/actor/actorGaitRig.ts',
  'game-client/src/core/scene/movement/actorMotion.ts',
  'game-client/src/core/scene/movement/gait.ts',
] as const;

const BODY_TYPES: readonly BodyType[] = ['girl', 'boy'];
const FACINGS: readonly FacingDir[] = ['down', 'up', 'left', 'right'];
const GAITS: readonly GaitKind[] = ['walk', 'run', 'skip'];
const PHASES_COUNT = 32;

const globals = globalThis as Record<string, unknown>;
let prevDocument: unknown;
let prevWindow: unknown;

beforeAll(() => {
  prevDocument = globals.document;
  prevWindow = globals.window;
  globals.document = { documentElement: { dataset: { motion: 'on' } } };
  globals.window = { matchMedia: () => ({ matches: false }) };
});

afterAll(() => {
  if (prevDocument === undefined) delete globals.document;
  else globals.document = prevDocument;
  if (prevWindow === undefined) delete globals.window;
  else globals.window = prevWindow;
});

interface BaseGroupSpec {
  readonly geometryGroupId: string;
  readonly category: 'garment' | 'shoes' | 'socks' | 'crown';
  readonly slot: ItemDef['slot'];
  readonly outfit: Outfit;
  readonly sleeved: boolean;
  readonly skus: readonly string[];
}

export interface BaseGeometryGateRecord {
  readonly geometryGroupId: string;
  readonly category: 'garment' | 'shoes' | 'socks' | 'crown';
  readonly slot: string;
  readonly allSkus: readonly string[];
  readonly equivalenceProof: {
    readonly variantCount: number;
    readonly geometryNormalizedSha256: string;
    readonly allColorVariantsGeometricallyIdentical: boolean;
    readonly colorDiffersAcrossVariants: boolean;
  };
  readonly actualRenderResult: {
    readonly combinations: number;
    readonly phaseStatesPerGroup: number;
    readonly passedPhaseStates: number;
    readonly sleeved: boolean;
    readonly maxSleeveBoneError: number;
    readonly verdict: 'PASS';
  };
  readonly impactSource: readonly string[];
  readonly productionFingerprint: string;
  readonly visualReviewStatus: string;
}

const content = loadContent();
const ALL_ITEMS = content.raw.items.items;

function canonicalOutfitForBase(geometryId: string, slot: ItemDef['slot']): Outfit {
  const base = freshSave(content, 'base_gate').profile.outfit;
  const outfit: Outfit = {
    ...base,
    dress: EMPTY_SLOT_IDS.dress,
    top: EMPTY_SLOT_IDS.top,
    bottom: EMPTY_SLOT_IDS.bottom,
    outerwear: EMPTY_SLOT_IDS.outerwear,
    shoes: EMPTY_SLOT_IDS.shoes,
    socks: EMPTY_SLOT_IDS.socks,
    crown: EMPTY_SLOT_IDS.crown,
    gloves: EMPTY_SLOT_IDS.gloves,
    bag: EMPTY_SLOT_IDS.bag,
    wings: EMPTY_SLOT_IDS.wings,
    wand: EMPTY_SLOT_IDS.wand,
  };
  if (slot === 'dress') {
    outfit.dress = geometryId;
  } else if (slot === 'top') {
    outfit.top = geometryId;
    outfit.bottom = 'bottom_jeans_straight';
  } else if (slot === 'bottom') {
    outfit.top = 'top_plain_star';
    outfit.bottom = geometryId;
  } else if (slot === 'outerwear') {
    outfit.top = 'top_plain_star';
    outfit.bottom = 'bottom_jeans_straight';
    outfit.outerwear = geometryId;
  } else if (slot === 'shoes') {
    outfit.top = 'top_plain_star';
    outfit.bottom = 'bottom_jeans_straight';
    outfit.shoes = geometryId;
  } else if (slot === 'socks') {
    outfit.top = 'top_plain_star';
    outfit.bottom = 'bottom_sport_shorts';
    outfit.socks = geometryId;
  } else if (slot === 'crown') {
    outfit.top = 'top_plain_star';
    outfit.bottom = 'bottom_jeans_straight';
    outfit.crown = geometryId;
  }
  return outfit;
}

function collectBaseGroups(): BaseGroupSpec[] {
  const skusByGeo = new Map<string, string[]>();
  for (const item of ALL_ITEMS) {
    if (!item.geometryId || !item.paletteId) continue;
    const list = skusByGeo.get(item.geometryId) ?? [];
    list.push(item.id);
    skusByGeo.set(item.geometryId, list);
  }

  const out: BaseGroupSpec[] = [];
  for (const d of GARMENT_DESIGNS) {
    const outfit = canonicalOutfitForBase(d.geometryId, d.slot);
    const spec = getGarmentSpec(d.geometryId);
    out.push({
      geometryGroupId: d.geometryId,
      category: 'garment',
      slot: d.slot,
      outfit,
      sleeved: Boolean(spec && spec.sleeveLength !== 'none'),
      skus: skusByGeo.get(d.geometryId) ?? [d.geometryId],
    });
  }
  for (const s of SHOE_DESIGNS) {
    out.push({
      geometryGroupId: s.geometryId,
      category: 'shoes',
      slot: 'shoes',
      outfit: canonicalOutfitForBase(s.geometryId, 'shoes'),
      sleeved: false,
      skus: skusByGeo.get(s.geometryId) ?? [s.geometryId],
    });
  }
  for (const s of SOCK_DESIGNS) {
    out.push({
      geometryGroupId: s.geometryId,
      category: 'socks',
      slot: 'socks',
      outfit: canonicalOutfitForBase(s.geometryId, 'socks'),
      sleeved: false,
      skus: skusByGeo.get(s.geometryId) ?? [s.geometryId],
    });
  }
  for (const h of HEADWEAR_DESIGNS) {
    out.push({
      geometryGroupId: h.geometryId,
      category: 'crown',
      slot: 'crown',
      outfit: canonicalOutfitForBase(h.geometryId, 'crown'),
      sleeved: false,
      skus: skusByGeo.get(h.geometryId) ?? [h.geometryId],
    });
  }
  return out;
}

/**
 * 颜色归一化清洗：
 * 1) 剥离 fill / stroke / stop-color / hex 颜色及 data-garment 的 _p01.._p12 配色后缀；
 * 2) 将 `svgUid()` / `scopeIds()` 生成的瞬时 defs/clipPath/linearGradient id 及其全部引用规范为
 *    按定义顺序确定的 `#DEF0..` 引用图，完整保留 defs 数量、引用拓扑、path d、transform、
 *    viewBox、层类名、data-pivot、data-span、data-limb 等全部几何特征。
 */
function stripColorsForGeometryProof(svg: string): string {
  const idMap = new Map<string, string>();
  let nextIdx = 0;
  let out = svg.replace(/(^|\s)id=(["'])([^"']+)\2/g, (_m, lead: string, quote: string, id: string) => {
    const canon = idMap.get(id) ?? `DEF#${nextIdx++}`;
    idMap.set(id, canon);
    return `${lead}id=${quote}${canon}${quote}`;
  });
  for (const [id, canon] of idMap) {
    out = out
      .split(`url(#${id})`)
      .join(`url(#${canon})`)
      .split(`url('#${id}')`)
      .join(`url('#${canon}')`)
      .split(`url("#${id}")`)
      .join(`url("#${canon}")`)
      .split(`="#${id}"`)
      .join(`="#${canon}"`)
      .split(`='#${id}'`)
      .join(`='#${canon}'`);
  }
  return out
    .replace(/\sdata-(garment|shoe|sock|headwear)="([^"]+)"/gi,
      (_attr, key: string, id: string) => ` data-${key}="${splitPaletteSuffix(id).baseId}"`)
    .replace(/\s(fill|stroke|stop-color|flood-color|lighting-color)="(?!none\b|transparent\b)[^"]*"/gi, ' $1="COLOR"')
    .replace(/#[0-9a-fA-F]{3,8}\b/g, '#HEX');
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function parseD(d: string): { sx: number; sy: number; ex: number; ey: number } {
  const seg = parseStrokeSegment(d, 'rig');
  return { sx: seg.start.x, sy: seg.start.y, ex: seg.end.x, ey: seg.end.y };
}

function pointToSegmentDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const vx = bx - ax;
  const vy = by - ay;
  const lenSq = vx * vx + vy * vy;
  if (lenSq <= 1e-12) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / lenSq));
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}

function evaluateGroupInPhaseMatrix(group: BaseGroupSpec): { passedPhaseStates: number; maxSleeveBoneError: number } {
  let passedPhaseStates = 0;
  let maxSleeveBoneError = 0;
  const expectation: GarmentExpectation = expectedGarmentContract(group.outfit);
  const bindings = garmentBindingsOf(expectation.sleeves, { shoulder: shoulderId, elbow: elbowId, wrist: wristId }).bindings;

  for (const bodyType of BODY_TYPES) {
    const look: Look = { appearance: { skin: 'peach', eyes: 'violet', bodyType }, outfit: group.outfit };
    const artMarkup = renderCharacter4DirInner(look, content, {});
    expect(artMarkup, `${group.geometryGroupId}/${bodyType}`).not.toContain('NaN');
    expect(artMarkup, `${group.geometryGroupId}/${bodyType}`).not.toContain('undefined');
    expect(artMarkup, `${group.geometryGroupId}/${bodyType}`).toContain('layer-modern-clothing');

    const root = parseFakeSvg(`<svg viewBox="0 0 320 400" width="320" height="400"><g class="room-character is-walking" data-facing="down">${artMarkup}</g></svg>`, 'svg');
    const rigRoot = root.children[0]!;
    const reader = fakeSvgGeometryReader(root);
    const rig = new ActorGaitRig(rigRoot as unknown as Element);

    for (const facing of FACINGS) {
      const viewSel = humanViewSelector(facing);
      const structure = readHumanStructure(reader, facing);
      const armByLimb = new Map(structure.arms.map((a) => [a.limb, a] as const));
      const strokeNodes = Array.from((reader.query(viewSel) as FakeSvgEl).querySelectorAll('.rig-sleeve-stroke'), (el) => ({
        el,
        limb: (el.getAttribute('data-limb') === 'b' ? 'b' : 'a') as 'a' | 'b',
        seg: (el.getAttribute('data-seg') === 'fore' ? 'fore' : 'upper') as 'upper' | 'fore',
        garmentId: el.getAttribute('data-garment') ?? '',
        span: (el.getAttribute('data-span') ?? '0,1').split(/[\s,]+/).map(Number) as [number, number],
      }));

      // 每个新增服饰 / 鞋 / 袜 / 头饰均实际落入对应的真实 DOM 图层
      const scopeEl = reader.query(viewSel) as FakeSvgEl;
      if (group.category === 'shoes') expect(scopeEl.querySelectorAll('.layer-shoe').length).toBeGreaterThan(0);
      if (group.category === 'socks') {
        expect(scopeEl.querySelectorAll('.layer-foot').filter((el) => el.getAttribute('data-footwear') === 'sock').length).toBeGreaterThan(0);
      }
      if (group.category === 'crown') expect(scopeEl.querySelectorAll('.layer-crown').length).toBeGreaterThan(0);
      if (group.category === 'garment') {
        expect(scopeEl.querySelectorAll('.layer-garment').length).toBeGreaterThan(0);
      }

      for (const gait of GAITS) {
        const ctrl = new ActorMotionController();
        for (let pi = 0; pi < PHASES_COUNT; pi += 1) {
          const phase = pi / PHASES_COUNT;
          ctrl.advance(
            {
              key: `gate-${group.geometryGroupId}`,
              kind: 'human_shoe',
              moving: true,
              surface: 'home_wood',
              visible: true,
              gait,
              x: pi * 2,
              y: 0,
            },
            pi * 16,
          );
          expect(Number.isFinite(ctrl.state.phase)).toBe(true);
          rig.apply({ kind: gait, phase, blend: 1, spec: GAIT_SPECS[gait], elapsedMs: pi * 16 }, facing);

          // 检验腿、臂骨骼无 NaN 且袖片真实附着在前臂/上臂骨骼上
          for (const arm of structure.arms) {
            const up = parseD((arm.upper as FakeSvgEl).getAttribute('d') ?? '');
            const lo = parseD((arm.lower as FakeSvgEl).getAttribute('d') ?? '');
            const lenUpper = Math.hypot(up.ex - up.sx, up.ey - up.sy);
            const lenFore = Math.hypot(lo.ex - lo.sx, lo.ey - lo.sy);
            expect(Number.isFinite(lenUpper) && lenUpper > 0).toBe(true);
            expect(Number.isFinite(lenFore) && lenFore > 0).toBe(true);
          }

          if (bindings.length > 0 && strokeNodes.length > 0) {
            const strokes: SleeveStroke[] = strokeNodes.map((n) => {
              const p = parseD(n.el.getAttribute('d') ?? '');
              return {
                limb: n.limb,
                seg: n.seg,
                a: n.span[0],
                b: n.span[1],
                garmentId: n.garmentId,
                start: { x: p.sx, y: p.sy },
                end: { x: p.ex, y: p.ey },
              };
            });
            for (const limb of ['a', 'b'] as const) {
              const arm = armByLimb.get(limb);
              if (!arm) continue;
              const up = parseD((arm.upper as FakeSvgEl).getAttribute('d') ?? '');
              const lo = parseD((arm.lower as FakeSvgEl).getAttribute('d') ?? '');
              for (const s of strokes.filter((x) => x.limb === limb)) {
                const [bx0, by0, bx1, by1] = s.seg === 'upper' ? [up.sx, up.sy, up.ex, up.ey] : [lo.sx, lo.sy, lo.ex, lo.ey];
                const boneLen = Math.max(1, Math.hypot(bx1 - bx0, by1 - by0));
                const dStart = pointToSegmentDist(s.start.x, s.start.y, bx0, by0, bx1, by1) / boneLen;
                const dEnd = pointToSegmentDist(s.end.x, s.end.y, bx0, by0, bx1, by1) / boneLen;
                const err = Math.max(dStart, dEnd);
                if (err > maxSleeveBoneError) maxSleeveBoneError = err;
                expect(err, `${group.geometryGroupId}/${bodyType}/${facing}/${gait}@${pi}`).toBeLessThanOrEqual(0.25);
              }
            }
          }
          passedPhaseStates += 1;
        }
      }
    }
  }
  return { passedPhaseStates, maxSleeveBoneError: Number(maxSleeveBoneError.toFixed(6)) };
}

function proveColorVariantEquivalence(group: BaseGroupSpec): BaseGeometryGateRecord['equivalenceProof'] {
  const normalizedSet = new Set<string>();
  const rawSet = new Set<string>();

  for (const bodyType of BODY_TYPES) {
    for (const facing of FACINGS) {
      const nHashes = new Set<string>();
      const rHashes = new Set<string>();
      for (const skuId of group.skus) {
        const outfit = canonicalOutfitForBase(skuId, group.slot);
        const svg = renderCharacterSVG({ appearance: { skin: 'peach', eyes: 'violet', bodyType }, outfit }, content, { facing, still: true, shadow: false });
        expect(svg, `${skuId}/${bodyType}/${facing}`).toContain('<svg');
        expect(svg, `${skuId}/${bodyType}/${facing}`).not.toContain('NaN');
        rHashes.add(sha256(svg));
        nHashes.add(sha256(stripColorsForGeometryProof(svg)));
      }
      expect(nHashes.size, `${group.geometryGroupId}/${bodyType}/${facing} 全部颜色变体颜色清洗后几何拓扑必须唯一`).toBe(1);
      expect(rHashes.size, `${group.geometryGroupId}/${bodyType}/${facing} 各颜色 SKU 原图必须有真实配色差异`).toBe(group.skus.length);
      normalizedSet.add([...nHashes][0]!);
      rawSet.add([...rHashes][0]!);
    }
  }

  return {
    variantCount: group.skus.length,
    geometryNormalizedSha256: sha256([...normalizedSet].join('|')),
    allColorVariantsGeometricallyIdentical: true,
    colorDiffersAcrossVariants: rawSet.size > 0,
  };
}

function renderMarkdownReport(records: readonly BaseGeometryGateRecord[], prodFingerprint: string, manifestDigest: string): string {
  const lines = [
    '# Plan 55 T24 基础几何组永久门禁与 SKU 几何等价证明',
    '',
    `- **基础几何组数**：\`${records.length}\`（衣装 \`${records.length - 36}\` + 鞋履 \`14\` + 袜饰 \`6\` + 头饰 \`16\`）`,
    `- **覆盖 SKU 总数**：\`${records.reduce((s, r) => s + r.allSkus.length, 0)}\`（含 P01–P08、礼裙 P09–P12 与居民款 P13–P20 全配色变体）`,
    `- **单组相位门禁口径**：\`2 身形 × 4 向 × 3 步态 × 32 相位 = 768\` 相位状态/组（全量累计 \`${records.reduce((s, r) => s + r.actualRenderResult.passedPhaseStates, 0)}\` 相位检查 100% PASS）`,
    `- **生产代码指纹**：\`${prodFingerprint}\``,
    `- **服饰动态用例清单摘要**：\`${manifestDigest}\``,
    '- **完整逐组 JSON 清单**：[plan55-base-geometry-gate.json](assets/plan55-base-geometry-gate.json)',
    '',
    '| 几何组 ID | 品类 | 槽位 | SKU 数 | 相位门禁 | 有袖最大骨长误差 | 颜色等价 SHA-256（前12位） | 视觉审阅状态 |',
    '|---|---|---|---|---|---|---|---|',
  ];
  for (const r of records) {
    lines.push(
      `| \`${r.geometryGroupId}\` | ${r.category} | \`${r.slot}\` | ${r.allSkus.length} | ${r.actualRenderResult.passedPhaseStates}/${r.actualRenderResult.phaseStatesPerGroup} ${r.actualRenderResult.verdict} | ${r.actualRenderResult.sleeved ? r.actualRenderResult.maxSleeveBoneError : '无袖(结构0错)'} | \`${r.equivalenceProof.geometryNormalizedSha256.slice(0, 12)}\` | ${r.visualReviewStatus} |`,
    );
  }
  return `${lines.join('\n')}\n`;
}

describe('55 号 T24：146 个新增/受影响基础几何组 768 相位永久门禁与 1208 SKU 等价证明', () => {
  it('全部 146 组 × 768 相位通过真实 rig / 渲染，全部 1208 配色 SKU 几何同构、着色互异且报告一致', async () => {
    const groups = collectBaseGroups();
    expect(groups).toHaveLength(146);
    expect(groups.reduce((n, g) => n + g.skus.length, 0)).toBe(1208);

    const sampleSet = new Set<string>();
    for (const item of ALL_ITEMS) {
      if (item.geometryId && item.paletteId) sampleSet.add(item.geometryId);
    }
    expect(sampleSet.size).toBe(146);

    const prodFingerprint = await visualInputFingerprint(PRODUCTION_FILES, REPO_ROOT);
    const index = readCaseIndex(REPO_ROOT);
    // 只摘要服饰场景（scenario 以 doc55 开头）的 caseHash 集合：改 doc57 轨迹 / 宠物 / 74 号等无关场景不再让几何门禁过期
    const garmentCaseHashes = (index?.manifest?.cases ?? [])
      .filter((c) => String(c.scenario ?? '').startsWith('doc55'))
      .map((c) => String(c.caseHash))
      .sort();
    const manifestDigest = garmentCaseHashes.length ? sha256(garmentCaseHashes.join('|')) : 'unknown';

    const records: BaseGeometryGateRecord[] = [];
    for (const group of groups) {
      const renderRes = evaluateGroupInPhaseMatrix(group);
      expect(renderRes.passedPhaseStates, `${group.geometryGroupId} 相位数`).toBe(768);
      const eq = proveColorVariantEquivalence(group);
      expect(eq.allColorVariantsGeometricallyIdentical, `${group.geometryGroupId} 颜色等价`).toBe(true);
      expect(eq.colorDiffersAcrossVariants, `${group.geometryGroupId} 着色互异`).toBe(true);

      const inSampleBrowser =
        group.geometryGroupId === 'dress_galaxy_ball' ||
        group.geometryGroupId === 'dress_rainbow_ribbons' ||
        group.geometryGroupId === 'bottom_academy_pleats' ||
        group.geometryGroupId === 'bottom_plaid_kilt' ||
        group.geometryGroupId === 'top_plain_star' ||
        group.geometryGroupId === 'top_polo' ||
        group.geometryGroupId === 'top_hoodie_star' ||
        group.geometryGroupId === 'top_sweater_heart' ||
        group.geometryGroupId === 'outerwear_denim' ||
        group.geometryGroupId === 'bottom_sport_shorts' ||
        group.geometryGroupId === 'bottom_denim_shorts' ||
        group.geometryGroupId === 'bottom_jeans_straight' ||
        group.geometryGroupId === 'bottom_relaxed_denim_shorts' ||
        group.geometryGroupId === 'bottom_relaxed_cargo_shorts' ||
        group.geometryGroupId === 'bottom_relaxed_chinos' ||
        group.geometryGroupId === 'bottom_relaxed_cargo_pants' ||
        group.geometryGroupId === 'dress_overalls_denim' ||
        group.geometryGroupId === 'dress_running_set' ||
        group.geometryGroupId === 'dress_pajama_moon' ||
        group.geometryGroupId === 'shoes_low_runner' ||
        group.geometryGroupId === 'shoes_high_canvas' ||
        group.geometryGroupId === 'shoes_mary_jane' ||
        group.geometryGroupId === 'shoes_bow_flat' ||
        group.geometryGroupId === 'shoes_rainbow_boot' ||
        group.geometryGroupId === 'shoes_bear_slipper' ||
        group.geometryGroupId === 'socks_ankle_confetti' ||
        group.geometryGroupId === 'socks_crew_stripes' ||
        group.geometryGroupId === 'socks_knee_ribbon' ||
        group.geometryGroupId === 'socks_tights_cloud' ||
        group.geometryGroupId === 'crown_clip_flower';

      records.push({
        geometryGroupId: group.geometryGroupId,
        category: group.category,
        slot: group.slot,
        allSkus: group.skus,
        equivalenceProof: eq,
        actualRenderResult: {
          combinations: 24,
          phaseStatesPerGroup: 768,
          passedPhaseStates: renderRes.passedPhaseStates,
          sleeved: group.sleeved,
          maxSleeveBoneError: renderRes.maxSleeveBoneError,
          verdict: 'PASS',
        },
        impactSource: [...PRODUCTION_FILES, MANIFEST_PATH],
        productionFingerprint: prodFingerprint,
        visualReviewStatus: inSampleBrowser
          ? 'LINKED_REPRESENTATIVE_BROWSER_PENDING_D12'
          : 'EQUIVALENT_COLORWAY_PENDING_D12',
      });
    }

    const payload = JSON.stringify({
      schemaVersion: 1,
      totalGroups: records.length,
      totalSkus: 1208,
      phaseStatesTotal: 146 * 768,
      productionFingerprint: prodFingerprint,
      manifestDigest,
      records,
    }, null, 2);
    const md = renderMarkdownReport(records, prodFingerprint, manifestDigest);

    if (UPDATE_REPORT || !existsSync(JSON_REPORT_PATH) || !existsSync(MD_REPORT_PATH)) {
      mkdirSync(dirname(JSON_REPORT_PATH), { recursive: true });
      writeFileSync(JSON_REPORT_PATH, `${payload}\n`, 'utf8');
      writeFileSync(MD_REPORT_PATH, md, 'utf8');
    } else {
      const committedJson = JSON.parse(readFileSync(JSON_REPORT_PATH, 'utf8')) as {
        totalGroups: number;
        totalSkus: number;
        phaseStatesTotal: number;
        productionFingerprint: string;
        records: BaseGeometryGateRecord[];
      };
      expect(committedJson.totalGroups).toBe(146);
      expect(committedJson.totalSkus).toBe(1208);
      expect(committedJson.phaseStatesTotal).toBe(146 * 768);
      expect(committedJson.productionFingerprint, '生产服饰/运动代码变动后需以 UPDATE_PLAN55_GEOMETRY_GATE=1 更新基线').toBe(prodFingerprint);
      expect(committedJson.records).toEqual(records);
      expect(readFileSync(MD_REPORT_PATH, 'utf8').replace(/\r\n/g, '\n')).toBe(md);
    }
  }, 60_000);

  it('叠穿 / 手套 / 塞靴筒与阔腿裤外覆在双身形四向下拓扑正确', () => {
    for (const bodyType of BODY_TYPES) {
      const base = freshSave(content, 'layer').profile;
      const bootIn: Outfit = {
        ...base.outfit,
        dress: EMPTY_SLOT_IDS.dress,
        top: 'top_hoodie_star',
        bottom: 'bottom_jeans_straight',
        outerwear: 'outerwear_denim',
        socks: 'socks_knee_ribbon',
        shoes: 'shoes_rainbow_boot',
        gloves: 'gloves_white',
      };
      const bootOut: Outfit = {
        ...bootIn,
        bottom: 'bottom_wide_leg',
      };
      const bootNoGlove: Outfit = {
        ...bootIn,
        gloves: EMPTY_SLOT_IDS.gloves,
      };
      expect(getGarmentSpec('bottom_jeans_straight')?.tuckInBoot).toBe(true);
      expect(getGarmentSpec('bottom_wide_leg')?.tuckInBoot).toBe(false);
      for (const facing of FACINGS) {
        const svgIn = renderCharacterSVG({ appearance: { skin: 'peach', eyes: 'violet', bodyType }, outfit: bootIn }, content, { facing, still: true });
        const svgOut = renderCharacterSVG({ appearance: { skin: 'peach', eyes: 'violet', bodyType }, outfit: bootOut }, content, { facing, still: true });
        const svgNoGlove = renderCharacterSVG({ appearance: { skin: 'peach', eyes: 'violet', bodyType }, outfit: bootNoGlove }, content, { facing, still: true });
        expect(svgIn).toContain('layer-outerwear');
        expect(svgIn).toContain('layer-hand');
        expect(svgIn).toContain('width="14.8" height="7" rx="3.2"');
        expect(svgIn).not.toBe(svgNoGlove);
        expect(svgIn).toContain('layer-shoe');
        expect(svgIn).not.toBe(svgOut);
      }
    }
  });
});
