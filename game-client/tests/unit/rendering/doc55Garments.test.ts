/**
 * 55 号服饰矩阵（doc55.garments）：D13 服饰逐帧附着在真实生产渲染上的结论。
 *
 * 通道：生产 renderCharacter4DirInner + ActorGaitRig + ActorMotionController，Node 假 DOM（adapters/human.ts）。
 * 没有像素：D12 视觉审阅一律 BLOCKED（设计如此），finalVerdict 不会变成 PASS——几何层结论不等于视觉验收。
 *
 * ── 长袖袖口缺陷已在本分支修好（55 号 §4.1，`2026193c` 起） ──
 * 57 分支的旧口径（整条袖子按上臂角绕肩刚体旋转、非侧视不写 DOM）量到长袖 24 条里 21 条 FAIL
 * （走 left/right 0.2653、up 0.469–0.4844；跑 down 2.0565–2.0718、up 2.1951–2.236、left/right 0.9798；
 * 限值 0.25 骨长），短袖 32 条 PASS。55 号把袖片改成绑在手臂两段骨上的描边子段（`.rig-sleeve-stroke`，
 * 上臂 / 前臂分别用和皮肤手臂同一组肩 / 肘 / 腕坐标每帧重写 d），所以长袖袖口始终骑在前臂上。
 *
 * 原 §10.2 的 288 个 case 继续保留，新样本沿用同一限值（D13 默认 0.25 骨长）：
 * - 12 套 §10.2 搭配 × 2 身形（女 / 男）× 3 步态（走 / 跑 / 蹦）× 4 朝向 = 288 个 case 全部 PASS；
 * - 长袖 120 个 case（hoodie-jeans / hoodie-shorts / jacket-tee / pajama / sweater-kilt × 2 身形 × 3 步态 × 4 向）
 *   与短 / 中袖 168 个 case（其余 7 套 × 2 × 3 × 4）实测都在 0.01 骨长以内（D13 默认限值 0.25，不放宽）。
 *
 * 声明不是从渲染结果反推的：袖口骑哪段骨由服饰合同 GarmentSpec.sleeveLength 决定（garment.ts），
 * 阈值用 D13 默认，本场景不放宽。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ALL_ASSERTIONS, D13_ID } from '../../dynamic-visual/assertions/index.js';
import { HumanLabAdapter } from '../../dynamic-visual/adapters/human.js';
import { runDynamicVisualCase } from '../../dynamic-visual/core/runner.js';
import { VISUAL_REVIEW_ASSERTION_ID, type Anchor, type CaseDef, type CaseRunReport, type FrameSample } from '../../dynamic-visual/core/types.js';
import {
  GARMENT_BODY_TYPES,
  GARMENT_FACINGS,
  GARMENT_FRAMES_PER_CASE,
  GARMENT_GAITS,
  GARMENT_MATRIX_COUNTS,
  GARMENT_OUTFITS,
  GARMENT_SCENARIO_ID,
  buildDoc55GarmentsScenario,
  garmentCaseId,
  garmentRigTable,
  readGarmentTableFromMarkup,
} from '../../dynamic-visual/scenarios/doc55Garments.js';
import { CONTINUOUS_OUTFIT_IDS } from '../../dynamic-visual/scenarios/doc55GarmentsContinuous.js';
import { getGarmentSpec } from '../../../src/renderers/actor/clothing';
import { garmentDesignOf, shoeDesignOf } from '../../../src/renderers/actor/clothingArt';
import { humanLabMarkup } from '../../dynamic-visual/adapters/human.js';
import { garmentBindingsOf } from '../../dynamic-visual/adapters/garment.js';
import { checkGarmentContract, expectedGarmentContract } from '../../dynamic-visual/garmentContract.js';
import { loadContent } from '../../helpers.js';

const globals = globalThis as Record<string, unknown>;
let prevDocument: unknown;
let prevWindow: unknown;

beforeAll(() => {
  prevDocument = globals.document;
  prevWindow = globals.window;
  // motionOn()：家长开关没关、系统没要「减少动效」——完整动效矩阵（与宠物矩阵同一套最小开关）
  globals.document = { documentElement: { dataset: { motion: 'on' } } };
  globals.window = { matchMedia: () => ({ matches: false }) };
});

afterAll(() => {
  if (prevDocument === undefined) delete globals.document;
  else globals.document = prevDocument;
  if (prevWindow === undefined) delete globals.window;
  else globals.window = prevWindow;
});

const scenario = buildDoc55GarmentsScenario();
const signal = (): AbortSignal => new AbortController().signal;

const describeAssertion = (a: { id: string; verdict: string; reason?: string; metric?: string; actual?: number; limit?: number; unit?: string; frameIds: readonly number[] }): string =>
  `${a.id} ${a.verdict}${a.metric ? ` ${a.metric}=${String(a.actual)}${a.limit !== undefined ? `/${String(a.limit)}` : ''}${a.unit ? ` ${a.unit}` : ''}` : ''}` +
  `${a.reason ? `: ${a.reason}` : ''}${a.frameIds.length ? ` @frames ${a.frameIds.slice(0, 8).join(',')}${a.frameIds.length > 8 ? ',…' : ''}` : ''}`;

/**
 * D13 实测限值（2026-12-15 修复后起，288 个 case 全部 PASS，限值仍是 D13 默认 0.25 骨长，场景不放宽）。
 * 修复后的袖片描边骑在骨上，长短袖实测都在 0.002 骨长以内；这里只钉住一个远小于 0.25 的回归上限，
 * 每个 case 的逐项 verdict / actual 都由运行断言本身判（不再维护 7×8 的 56 行手抄表）。
 */
const D13_MAX_ACTUAL = 0.01;

const NOT_APPLICABLE_IDS = [
  'D01_ConnectionCheck',
  'D02_AttachmentCheck',
  'D03_TrajectoryCheck',
  'D04_CollisionCheck',
  'D05_GroundContactCheck',
  'D06_BoneLengthCheck',
  'D09_OcclusionCheck',
  'D10_SpeedSyncCheck',
  'D11_StateTransitionCheck',
];

describe('doc55.garments：声明面（合同，不是从渲染结果反推）', () => {
  it('矩阵形态：18 套搭配 × 2 身形 × 走 / 跑 / 蹦 × 四向 = 432 个 case，每个 32 相位 + 接缝帧', () => {
    expect(scenario.id).toBe(GARMENT_SCENARIO_ID);
    expect(GARMENT_MATRIX_COUNTS.outfits).toBe(18);
    expect(GARMENT_MATRIX_COUNTS.bodyTypes).toBe(2);
    expect(GARMENT_MATRIX_COUNTS.gaits).toBe(3);
    expect(GARMENT_MATRIX_COUNTS.cases).toBe(432);
    expect(scenario.cases).toHaveLength(432);
    expect(new Set(scenario.cases.map((c) => c.id)).size).toBe(432);
    const expected = GARMENT_OUTFITS.flatMap((o) =>
      GARMENT_BODY_TYPES.flatMap((b) => GARMENT_GAITS.flatMap((g) => GARMENT_FACINGS.map((f) => garmentCaseId(o.id, b, g, f)))),
    );
    expect(scenario.cases.map((c) => c.id)).toEqual(expected);
    for (const c of scenario.cases) {
      expect(c.parameters.bodyType, c.id).toBe((c.parameters.look as { appearance: { bodyType: string } }).appearance.bodyType);
    }
    for (const c of scenario.cases) {
      expect(c.timeline, c.id).toEqual({ kind: 'cycle', phases: 32, minFrames: GARMENT_FRAMES_PER_CASE, seamCheck: true, sampleMode: 'fixed-phase' });
      expect(c.adapterId, c.id).toBe('doc55.human');
    }
  });

  it('固定相位与连续回放共用六类鞋履、露脚背、塞靴、阔腿盖靴与开襟长袖叠穿样本', () => {
    const samples = CONTINUOUS_OUTFIT_IDS.map((id) => GARMENT_OUTFITS.find((o) => o.id === id)!.look.outfit);
    const styles = samples.map((look) => shoeDesignOf(look.shoes)?.style);
    expect(styles).toEqual(expect.arrayContaining(['canvas', 'basketball', 'runner', 'mary_jane', 'ankle_boot', 'rainbow_boot']));
    const bottoms = (style: string) => samples.filter((_, i) => styles[i] === style).map((look) => garmentDesignOf(look.bottom));
    expect(bottoms('basketball')).toContainEqual(expect.objectContaining({ legs: 'shorts' }));
    expect(bottoms('mary_jane')).toContainEqual(expect.objectContaining({ legs: 'skirt' }));
    expect(bottoms('rainbow_boot')).toContainEqual(expect.objectContaining({ legs: 'pants', fit: 'straight', tuckInBoot: true }));
    const wide = samples[styles.indexOf('ankle_boot')]!;
    expect(garmentDesignOf(wide.bottom)).toMatchObject({ legs: 'pants', fit: 'wide', tuckInBoot: false });
    expect(garmentDesignOf(wide.outerwear)).toMatchObject({ closure: 'open_buttons', sleeveLength: 'long' });
    expect(garmentDesignOf(wide.top)?.sleeveLength).toBe('long');
    expect(expectedGarmentContract(wide).layers.map((layer) => layer.garmentId)).toEqual([wide.outerwear]);
  });

  it('每个 case 都声明 D13 + D12（D12 永远最后），D07 / D08 用渲染后的肢体方向角；其余检测器逐条写了不适用理由', () => {
    for (const c of scenario.cases) {
      expect(c.assertionIds, c.id).toEqual(['D07_MotionContinuityCheck', 'D08_CycleSeamCheck', D13_ID, VISUAL_REVIEW_ASSERTION_ID]);
      expect(c.assertionIds[c.assertionIds.length - 1], c.id).toBe(VISUAL_REVIEW_ASSERTION_ID);
      const na = c.parameters.notApplicable as Record<string, string>;
      for (const id of NOT_APPLICABLE_IDS) {
        expect(na[id], `${c.id}: ${id} 的不适用理由`).toBeTruthy();
      }
      // 阈值用检测器默认，场景不放宽
      const bindings = c.parameters.garmentBindings as readonly { maxDistBoneLengths?: number; maxOffsetJumpBoneLengths?: number }[];
      expect(bindings.length, c.id).toBeGreaterThan(0);
      for (const b of bindings) {
        expect(b.maxDistBoneLengths, c.id).toBeUndefined();
        expect(b.maxOffsetJumpBoneLengths, c.id).toBeUndefined();
      }
    }
  });

  it('绑定表来自独立预期合同：应存在的袖子 / 骨段 / 内外层由穿搭 + GarmentSpec 推导，且与真实渲染逐项一致', () => {
    for (const c of scenario.cases) {
      const outfitId = c.parameters.outfitId as string;
      const bodyType = c.parameters.bodyType as 'girl' | 'boy';
      const entry = GARMENT_OUTFITS.find((o) => o.id === outfitId)!;
      const expectation = expectedGarmentContract(entry.look.outfit);
      const table = garmentRigTable(outfitId, c.view.facing!, bodyType);
      const bindings = c.parameters.garmentBindings as readonly { pointAnchorId: string; boneStartAnchorId: string; boneEndAnchorId: string }[];

      // 预期值只来自穿搭 + GarmentSpec；声明条数不能由实际渲染节点数决定
      const expectedBindings = garmentBindingsOf(expectation.sleeves, {
        shoulder: (limb) => `shoulder_${limb}`,
        elbow: (limb) => `elbow_${limb}`,
        wrist: (limb) => `wrist_${limb}`,
      });
      expect(expectation.layers.length, `${c.id}: 合同里至少应有一层袖子`).toBeGreaterThan(0);
      expect(bindings, c.id).toEqual(expectedBindings.bindings);
      expect(bindings, c.id).toHaveLength(expectation.sleeves.length * 2);
      expect(c.parameters.longSleeves, c.id).toBe(expectation.longSleeves);
      expect(c.parameters.shortSleeves, c.id).toBe(expectation.shortSleeves);

      // 每层袖子的定义与 GarmentSpec 一致（不读渲染结果）
      for (const layer of expectation.layers) {
        const spec = getGarmentSpec(layer.garmentId);
        expect(spec, `${c.id}: ${layer.garmentId} 没有 GarmentSpec`).toBeTruthy();
        expect(layer.sleeveLength, `${c.id}: ${layer.garmentId} sleeveLength`).toBe(spec!.sleeveLength);
        expect(layer.slot, `${c.id}: ${layer.garmentId} slot`).toBe(spec!.slot);
        expect(layer.layer, `${c.id}: ${layer.garmentId} layer`).toBe(spec!.slot === 'outerwear' ? 'outer' : 'inner');
        expect(layer.segments, `${c.id}: ${layer.garmentId} 骨段`).toEqual(spec!.sleeveLength === 'long' ? ['upper', 'fore'] : ['upper']);
      }
      for (const sleeve of expectation.sleeves) {
        expect(sleeve.pivotBone, c.id).toEqual(['shoulder', 'elbow']);
        expect(sleeve.endBone, c.id).toEqual(
          sleeve.sleeveLength === 'long' ? ['elbow', 'wrist'] : ['shoulder', 'elbow'],
        );
        const pivot = bindings.find((b) => b.pointAnchorId === `sleeve_${sleeve.limb}_${sleeve.index}_pivot`)!;
        const end = bindings.find((b) => b.pointAnchorId === `sleeve_${sleeve.limb}_${sleeve.index}_end`)!;
        expect(pivot, c.id).toMatchObject({ boneStartAnchorId: `shoulder_${sleeve.limb}`, boneEndAnchorId: `elbow_${sleeve.limb}` });
        expect(end, c.id).toMatchObject(
          sleeve.sleeveLength === 'long'
            ? { boneStartAnchorId: `elbow_${sleeve.limb}`, boneEndAnchorId: `wrist_${sleeve.limb}` }
            : { boneStartAnchorId: `shoulder_${sleeve.limb}`, boneEndAnchorId: `elbow_${sleeve.limb}` },
        );
      }

      // 真实渲染的袖子层必须和独立预期逐项一致（limb / index / garment / layer / segments）
      // 不同朝向的 DOM 手臂顺序可能相反（侧视先画远侧），按 limb 归一后逐条比对
      const sleeveKey = (s: { limb: string; index: number; garmentId: string; layer: string }): string =>
        `${s.limb}|${s.index}|${s.garmentId}|${s.layer}`;
      const actual = table.structure.sleeves
        .map((s) => ({ limb: s.limb, index: s.index, garmentId: s.garmentId, layer: s.layer, segments: s.segments }))
        .sort((a, b) => sleeveKey(a).localeCompare(sleeveKey(b)));
      const expected = expectation.sleeves
        .map((s) => ({ limb: s.limb, index: s.index, garmentId: s.garmentId, layer: s.layer, segments: s.segments }))
        .sort((a, b) => sleeveKey(a).localeCompare(sleeveKey(b)));
      expect(actual, `${c.id}: 真实渲染的袖子与独立预期不一致`).toEqual(expected);
      expect(table.expectation, c.id).toEqual(expectation);
    }
  });

  it('独立预期合同明确外层长袖隐藏内层袖片：jacket-tee 只有 outer 一层，tee-shorts 只有 inner 一层', () => {
    const jacket = GARMENT_OUTFITS.find((o) => o.id === 'jacket-tee')!;
    const jacketExpectation = expectedGarmentContract(jacket.look.outfit);
    expect(jacketExpectation.hideInnerSleeves).toBe(true);
    expect(jacketExpectation.layers).toEqual([
      { garmentId: 'outerwear_denim', slot: 'outerwear', layer: 'outer', sleeveLength: 'long', segments: ['upper', 'fore'] },
    ]);
    expect(jacketExpectation.bodyLayers).toEqual([
      { garmentId: 'top_plain_star', slot: 'top' },
      { garmentId: 'outerwear_denim', slot: 'outerwear' },
    ]);
    expect(jacketExpectation.sleeves.map((s) => `${s.limb}#${s.index}:${s.garmentId}:${s.layer}`)).toEqual([
      'a#0:outerwear_denim:outer',
      'b#0:outerwear_denim:outer',
    ]);

    const tee = GARMENT_OUTFITS.find((o) => o.id === 'tee-shorts')!;
    const teeExpectation = expectedGarmentContract(tee.look.outfit);
    expect(teeExpectation.hideInnerSleeves).toBe(false);
    expect(teeExpectation.layers).toEqual([
      { garmentId: 'top_plain_star', slot: 'top', layer: 'inner', sleeveLength: 'short', segments: ['upper'] },
    ]);
    expect(teeExpectation.sleeves.map((s) => `${s.limb}#${s.index}:${s.garmentId}:${s.endBone.join('>')}`)).toEqual([
      'a#0:top_plain_star:shoulder>elbow',
      'b#0:top_plain_star:shoulder>elbow',
    ]);
  });

  it('测量口径站得住：静止姿态下每个服饰点都在它该骑的骨上（≤ 0.1 骨长），所以步态里的偏差是渲染没跟上，不是点选错了', () => {
    const pointToSegment = (px: number, py: number, ax: number, ay: number, bx: number, by: number): number => {
      const dx = bx - ax;
      const dy = by - ay;
      const len = Math.hypot(dx, dy);
      const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (len * len)));
      return Math.hypot(px - (ax + t * dx), py - (ay + t * dy)) / len;
    };
    const worst: string[] = [];
    for (const outfit of GARMENT_OUTFITS) {
      for (const bodyType of GARMENT_BODY_TYPES) {
        for (const facing of GARMENT_FACINGS) {
          const table = garmentRigTable(outfit.id, facing, bodyType);
          for (const sleeve of table.structure.sleeves) {
            const arm = table.structure.arms.find((a) => a.limb === sleeve.limb);
            if (!arm) {
              worst.push(`${outfit.id}/${bodyType}/${facing}: sleeve ${sleeve.limb}#${sleeve.index} 没有对应的手臂`);
              continue;
            }
            const r = arm.rest;
            const long = getGarmentSpec(sleeve.garmentId)?.sleeveLength === 'long';
            const pivotOff = pointToSegment(sleeve.pivot.x, sleeve.pivot.y, r.sx, r.sy, r.ex, r.ey);
            const endOff = long ? pointToSegment(sleeve.end.x, sleeve.end.y, r.ex, r.ey, r.wx, r.wy) : pointToSegment(sleeve.end.x, sleeve.end.y, r.sx, r.sy, r.ex, r.ey);
            if (pivotOff > 0.1 || endOff > 0.1) {
              worst.push(`${outfit.id}/${bodyType}/${facing} ${sleeve.limb}#${sleeve.index} ${sleeve.garmentId}: pivot ${pivotOff.toFixed(3)} / end ${endOff.toFixed(3)} 骨长`);
            }
          }
        }
      }
    }
    expect(worst, ['静止姿态下服饰点必须贴在自己的骨上', ...worst].join('\n')).toEqual([]);
  });
});

describe('doc55.garments：真实跑（生产渲染器 + rig + 控制器）', () => {
  it('432 个 case 全部跑完；D07 / D08 PASS；D13 全部 PASS 且实测 ≤ 0.01 骨长；D12 没有画面仍 BLOCKED', async () => {
    const adapter = new HumanLabAdapter();
    const rows: string[] = [];
    const bad: string[] = [];
    for (const testCase of scenario.cases) {
      const report: CaseRunReport = await runDynamicVisualCase(testCase, adapter, ALL_ASSERTIONS, signal());
      expect(report.assertions.map((a) => a.id), testCase.id).toEqual([...testCase.assertionIds]);
      expect(report.frames, testCase.id).toHaveLength(GARMENT_FRAMES_PER_CASE);

      for (const id of ['D07_MotionContinuityCheck', 'D08_CycleSeamCheck']) {
        const a = report.assertions.find((x) => x.id === id)!;
        rows.push(`  ${testCase.id} ${describeAssertion(a)}`);
        if (a.verdict !== 'PASS') bad.push(`${testCase.id}: ${describeAssertion(a)}`);
      }

      const d13 = report.assertions.find((x) => x.id === D13_ID)!;
      rows.push(`  ${testCase.id} ${describeAssertion(d13)}`);
      // 真的在量：不是 BLOCKED / NA 的空结论
      expect(typeof d13.actual, `${testCase.id} D13 actual`).toBe('number');
      expect(Number.isFinite(d13.actual as number), `${testCase.id} D13 actual finite`).toBe(true);
      if (d13.verdict !== 'PASS') {
        bad.push(`${testCase.id}: D13 结论 ${d13.verdict} 不是 PASS（${describeAssertion(d13)}）`);
      }
      if ((d13.actual as number) > D13_MAX_ACTUAL) {
        bad.push(`${testCase.id}: D13 实测 ${String(d13.actual)} 超过回归上限 ${D13_MAX_ACTUAL}`);
      }

      // 视觉层：本通道没有画面，永远待签收
      const review = report.assertions.find((a) => a.id === VISUAL_REVIEW_ASSERTION_ID);
      expect(review?.verdict, `${testCase.id}: D12`).toBe('BLOCKED');
      expect(report.finalVerdict, testCase.id).not.toBe('PASS');
    }
    expect(bad, ['D07 / D08 必须 PASS，D13 必须与实测表一致', ...rows].join('\n')).toEqual([]);
  }, 900_000);

  it('长袖 168 条与短 / 中袖 264 条全部 PASS，袖口都骑在各自的骨段上（原 0.25 骨长限值，不放宽）', async () => {
    const adapter = new HumanLabAdapter();
    const longCases = scenario.cases.filter((c) => (c.parameters.longSleeves as number) > 0);
    const shortCases = scenario.cases.filter((c) => (c.parameters.longSleeves as number) === 0);
    expect(longCases).toHaveLength(168);
    expect(shortCases).toHaveLength(264);

    const failing: string[] = [];
    for (const testCase of [...longCases, ...shortCases]) {
      const report = await runDynamicVisualCase(testCase, adapter, ALL_ASSERTIONS, signal());
      const d13 = report.assertions.find((a) => a.id === D13_ID)!;
      if (d13.verdict !== 'PASS') failing.push(`${testCase.id}: ${describeAssertion(d13)}`);
    }
    expect(failing, ['432 个 case 的 D13 必须全部 PASS', ...failing].join('\n')).toEqual([]);
  }, 900_000);

  it('同一个 case 跑两遍，D13 的结论与数值逐位相同', async () => {
    const adapter = new HumanLabAdapter();
    for (const id of [garmentCaseId('tee-shorts', 'girl', 'walk', 'right'), garmentCaseId('hoodie-jeans', 'boy', 'skip', 'down')]) {
      const testCase = scenario.cases.find((c) => c.id === id)!;
      const a = await runDynamicVisualCase(testCase, adapter, ALL_ASSERTIONS, signal());
      const b = await runDynamicVisualCase(testCase, adapter, ALL_ASSERTIONS, signal());
      const ra = a.assertions.find((x) => x.id === D13_ID)!;
      const rb = b.assertions.find((x) => x.id === D13_ID)!;
      expect({ v: rb.verdict, actual: rb.actual, frames: rb.frameIds }, id).toEqual({ v: ra.verdict, actual: ra.actual, frames: ra.frameIds });
    }
  }, 600_000);
});

/**
 * 独立预期合同的故障注入：把真实渲染标记改坏（不改生产代码），确认合同核对会点名缺整条袖子 / 单侧 /
 * 前臂袖片 / 服饰层，而不是只看一眼渲染出来的节点有几条就放过。
 */
describe('doc55.garments：独立预期合同故障注入（改标记，不是产品结论）', () => {
  const markupOf = (outfitId: string, facing: 'down' | 'up' | 'left' | 'right' = 'down'): string => {
    const entry = GARMENT_OUTFITS.find((o) => o.id === outfitId)!;
    return humanLabMarkup(entry.look, loadContent(), facing);
  };

  const mutateStrokes = (
    markup: string,
    drop: (attrs: Record<string, string>) => boolean,
  ): string =>
    markup.replace(/<path class="rig-sleeve-stroke"[^>]*\/>/g, (tag) => {
      const attrs: Record<string, string> = {};
      for (const match of tag.matchAll(/\b(data-[a-z-]+)="([^"]*)"/g)) attrs[match[1]!] = match[2]!;
      return drop(attrs) ? '' : tag;
    });

  const errorOf = (fn: () => unknown): string => {
    try {
      fn();
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    throw new Error('预期合同核对应当失败，但没有抛错');
  };

  it('整条袖子缺失：删掉 hoodie-jeans 的全部袖片描边 → missing_sleeve 点名内层 top_hoodie_star 与双臂', () => {
    const markup = mutateStrokes(markupOf('hoodie-jeans'), (attrs) => attrs['data-garment'] === 'top_hoodie_star');
    const message = errorOf(() => readGarmentTableFromMarkup('hoodie-jeans', 'down', markup));
    expect(message).toContain('[missing_sleeve]');
    expect(message).toContain('整条袖子缺失');
    expect(message).toContain('top_hoodie_star');
    expect(message).toContain('手臂 a / b');
    expect(message).not.toContain('[unexpected_sleeve]');
  });

  it('单侧缺失：只删掉手臂 b 的卫衣袖片 → missing_side 点名手臂 b，不误报手臂 a', () => {
    const markup = mutateStrokes(
      markupOf('hoodie-jeans'),
      (attrs) => attrs['data-garment'] === 'top_hoodie_star' && attrs['data-limb'] === 'b',
    );
    const message = errorOf(() => readGarmentTableFromMarkup('hoodie-jeans', 'down', markup));
    expect(message).toContain('[missing_side]');
    expect(message).toContain('单侧袖子缺失');
    expect(message).toContain('手臂 b');
    expect(message).toContain('top_hoodie_star');
    expect(message).not.toContain('手臂 a 上');
    expect(message).not.toContain('[missing_sleeve]');
  });

  it('前臂袖片缺失：删掉长袖的 data-seg="fore" 描边 → missing_segment 点名前臂与左右手臂', () => {
    const markup = mutateStrokes(
      markupOf('hoodie-jeans'),
      (attrs) => attrs['data-garment'] === 'top_hoodie_star' && attrs['data-seg'] === 'fore',
    );
    const message = errorOf(() => readGarmentTableFromMarkup('hoodie-jeans', 'down', markup));
    expect(message).toContain('[missing_segment]');
    expect(message).toContain('前臂袖片');
    expect(message).toContain('data-seg="fore"');
    expect(message).toContain('手臂 a');
    expect(message).toContain('手臂 b');
    expect(message).toContain('top_hoodie_star');
  });

  it('服饰层缺失（衣身层）：jacket-tee 去掉外层 .layer-garment → missing_layer 点名 outerwear_denim', () => {
    const markup = markupOf('jacket-tee').replace(/class="layer-garment layer-outerwear"/g, 'class="layer-missing layer-outerwear"');
    const message = errorOf(() => readGarmentTableFromMarkup('jacket-tee', 'down', markup));
    expect(message).toContain('[missing_layer]');
    expect(message).toContain('服饰层缺失');
    expect(message).toContain('.layer-garment[data-garment="outerwear_denim"]');
    expect(message).not.toContain('[missing_sleeve]');
  });

  it('服饰层缺失（袖片层）：jacket-tee 删掉外层全部袖片 → missing_sleeve 点名 outer 层 outerwear_denim', () => {
    const markup = mutateStrokes(markupOf('jacket-tee'), (attrs) => attrs['data-garment'] === 'outerwear_denim');
    const message = errorOf(() => readGarmentTableFromMarkup('jacket-tee', 'down', markup));
    expect(message).toContain('[missing_sleeve]');
    expect(message).toContain('服饰层 outer');
    expect(message).toContain('outerwear_denim');
  });

  it('多出本应被隐藏的内层袖片：jacket-tee 注入 top_plain_star 袖片 → unexpected_sleeve 点名外层隐藏合同', () => {
    const entry = GARMENT_OUTFITS.find((o) => o.id === 'jacket-tee')!;
    const expectation = expectedGarmentContract(entry.look.outfit);
    const issues = checkGarmentContract(expectation, {
      strokes: [
        { limb: 'a', seg: 'upper', garmentId: 'outerwear_denim' },
        { limb: 'a', seg: 'fore', garmentId: 'outerwear_denim' },
        { limb: 'b', seg: 'upper', garmentId: 'outerwear_denim' },
        { limb: 'b', seg: 'fore', garmentId: 'outerwear_denim' },
        { limb: 'a', seg: 'upper', garmentId: 'top_plain_star' },
      ],
    });
    expect(issues).toHaveLength(1);
    expect(issues[0]!.kind).toBe('unexpected_sleeve');
    expect(issues[0]!.message).toContain('top_plain_star');
    expect(issues[0]!.message).toContain('outerwear_denim 按合同隐藏内层袖片');
  });
});

/**
 * 检测器在这份真实数据上真的咬人（自测，不是产品结论）：拿刚跑出来的真实帧改一处，检测器必须点名。
 * 不改生产代码、不往生产游戏注入缺陷——只改喂给断言的样本。
 */
describe('doc55.garments：咬人自测（改样本，不是产品结论）', () => {
  const runCase = async (id: string): Promise<{ testCase: CaseDef; frames: readonly FrameSample[] }> => {
    const testCase = scenario.cases.find((c) => c.id === id)!;
    const report = await runDynamicVisualCase(testCase, new HumanLabAdapter(), ALL_ASSERTIONS, signal());
    return { testCase, frames: report.frames };
  };

  it('短袖（PASS）：把袖口沿骨往外挪 0.6 骨长 → D13 FAIL 并点名这条袖口', async () => {
    const { testCase, frames } = await runCase(garmentCaseId('tee-shorts', 'girl', 'walk', 'right'));
    const target = 'sleeve_a_0_end';
    const mutated: FrameSample[] = frames.map((f) => {
      const anchors: Anchor[] = f.anchors.map((a) => (a.id === target ? { ...a, p: { ...a.p, x: a.p.x + 20 } } : a));
      return { ...f, anchors };
    });
    const before = ALL_ASSERTIONS.get(D13_ID)!({ testCase, samples: frames });
    const after = ALL_ASSERTIONS.get(D13_ID)!({ testCase, samples: mutated });
    expect(before.verdict).toBe('PASS');
    expect(after.verdict).toBe('FAIL');
    expect(after.metric).toBe('garment_bone_offset');
    expect(after.reason ?? '').toContain(target);
  }, 600_000);

  it('短袖（PASS）：让袖口在相邻帧之间沿骨瞬移 → 偏移跳变 FAIL', async () => {
    const { testCase, frames } = await runCase(garmentCaseId('ballgown', 'girl', 'walk', 'left'));
    const target = 'sleeve_a_0_end';
    const mutated: FrameSample[] = frames.map((f, i) => {
      if (i % 2 !== 0) return f;
      const anchors: Anchor[] = f.anchors.map((a) => (a.id === target ? { ...a, p: { ...a.p, y: a.p.y - 22 } } : a));
      return { ...f, anchors };
    });
    const after = ALL_ASSERTIONS.get(D13_ID)!({ testCase, samples: mutated });
    expect(after.verdict).toBe('FAIL');
    expect(after.reason ?? '').toMatch(/jumped/);
  }, 600_000);

  it('长袖（PASS）：把袖口从当前前臂挪开 → D13 FAIL 并点名袖口；挪回前臂 → PASS', async () => {
    const { testCase, frames } = await runCase(garmentCaseId('hoodie-jeans', 'girl', 'run', 'down'));
    const before = ALL_ASSERTIONS.get(D13_ID)!({ testCase, samples: frames });
    expect(before.verdict).toBe('PASS');
    const moved: FrameSample[] = frames.map((f) => {
      const anchors: Anchor[] = f.anchors.map((a) => (/^sleeve_[ab]_\d+_end$/.test(a.id) ? { ...a, p: { ...a.p, x: a.p.x + 20, y: a.p.y } } : a));
      return { ...f, anchors };
    });
    const after = ALL_ASSERTIONS.get(D13_ID)!({ testCase, samples: moved });
    expect(after.verdict).toBe('FAIL');
    expect(after.reason ?? '').toMatch(/sleeve_[ab]_\d+_end/);
    // 把每条袖口锚回当前前臂（t = 0.8）→ 转 PASS，证明长袖量的是前臂骨段
    const fixed: FrameSample[] = frames.map((f) => {
      const anchors: Anchor[] = f.anchors.map((a) => {
        const m = /^sleeve_([ab])_\d+_end$/.exec(a.id);
        if (!m) return a;
        const wrist = f.anchors.find((x) => x.id === `wrist_${m[1]}`);
        const elbow = f.anchors.find((x) => x.id === `elbow_${m[1]}`);
        if (!wrist || !elbow) return a;
        return { ...a, p: { x: elbow.p.x + (wrist.p.x - elbow.p.x) * 0.8, y: elbow.p.y + (wrist.p.y - elbow.p.y) * 0.8, space: wrist.p.space } };
      });
      return { ...f, anchors };
    });
    const fixedResult = ALL_ASSERTIONS.get(D13_ID)!({ testCase, samples: fixed });
    expect(fixedResult.verdict).toBe('PASS');
  }, 600_000);
});
