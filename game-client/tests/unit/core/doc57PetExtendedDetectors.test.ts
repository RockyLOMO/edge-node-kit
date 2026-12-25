/**
 * 57 号宠物矩阵的扩展检测器（60 号 §5 缺口行 37 / 38）：D14 整体运动协调 + D15 每脚每窗支撑结构，
 * 在真实的 doc57.pet adapter（生产 solver + rig + 渲染器，Node 假 DOM）上跑出 PASS / FAIL。
 *
 * 为什么不改默认矩阵：`tests/unit/dynamicVisualPets.test.ts` 逐字钉死了默认 case 的 assertionIds（RED-bound 记录），
 * 所以扩展只在 `buildDoc57PetsScenario({ extendedDetectors: true })` 里打开，本文件单独跑这一份。
 *
 * 声明不是从渲染结果反推的：
 * - D14 的反相对来自步态档案 `actorMotion.animals[物种][走/跑].feet[].at`（落地相位）——同一带两只脚落地相位差 ≈ 半个周期
 *   才是合同上的反相；猫跑（.48/.60）、兔跳（.58/.66、0/.03）合同上就不反相，不声明，理由写进 notApplicable；
 * - D15 的适用面与 D05 相同（侧视 + 陆地步态 + 按名义行程重建世界坐标），参数就是每只爪的世界锚点，阈值用检测器默认。
 *
 * 自动层 PASS 只代表几何层：本通道没有画面，D12 视觉审阅一律 BLOCKED（设计如此），finalVerdict 不会变成 PASS。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ALL_ASSERTIONS, D14_ID, D15_ID } from '../../dynamic-visual/assertions/index.js';
import { PET_SPECIES, PetLabAdapter } from '../../dynamic-visual/adapters/pet.js';
import { runDynamicVisualCase, type RunCaseReport } from '../../dynamic-visual/core/runner.js';
import { VISUAL_REVIEW_ASSERTION_ID, type Anchor, type CaseDef, type FrameSample } from '../../dynamic-visual/core/types.js';
import { PET_EXTENDED_SCENARIO_ID, PET_SCENARIO_ID, buildDoc57PetsScenario, petExtendedCaseId } from '../../dynamic-visual/scenarios/doc57Pets.js';

const globals = globalThis as Record<string, unknown>;
let prevDocument: unknown;
let prevWindow: unknown;

beforeAll(() => {
  prevDocument = globals.document;
  prevWindow = globals.window;
  // motionOn()：家长开关没关、系统没要「减少动效」——完整动效矩阵（与 dynamicVisualPets.test.ts 同一套最小开关）
  globals.document = { documentElement: { dataset: { motion: 'on' } } };
  globals.window = { matchMedia: () => ({ matches: false }) };
});

afterAll(() => {
  if (prevDocument === undefined) delete globals.document;
  else globals.document = prevDocument;
  if (prevWindow === undefined) delete globals.window;
  else globals.window = prevWindow;
});

const scenario = buildDoc57PetsScenario({ extendedDetectors: true });
const baseline = buildDoc57PetsScenario();
const signal = (): AbortSignal => new AbortController().signal;

const isSide = (c: CaseDef): boolean => c.view.facing === 'left' || c.view.facing === 'right';
const isSideLand = (c: CaseDef): boolean => isSide(c) && c.actionId !== 'swim';

const describeAssertion = (a: { id: string; verdict: string; reason?: string; metric?: string; actual?: number; limit?: number; unit?: string; frameIds: readonly number[] }): string =>
  `${a.id} ${a.verdict}${a.metric ? ` ${a.metric}=${String(a.actual)}${a.limit !== undefined ? `/${String(a.limit)}` : ''}${a.unit ? ` ${a.unit}` : ''}` : ''}` +
  `${a.reason ? `: ${a.reason}` : ''}${a.frameIds.length ? ` @frames ${a.frameIds.slice(0, 8).join(',')}${a.frameIds.length > 8 ? ',…' : ''}` : ''}`;

const naOf = (c: CaseDef): Record<string, string> => (c.parameters.notApplicable ?? {}) as Record<string, string>;

describe('doc57.pets 扩展检测器：声明面（合同，不是从渲染结果反推）', () => {
  it('扩展矩阵与默认矩阵一一对应（独立的 scenario id + `.extended` case id）；默认矩阵的 assertionIds 一个字都没变', () => {
    expect(scenario.id).toBe(PET_EXTENDED_SCENARIO_ID);
    expect(baseline.id).toBe(PET_SCENARIO_ID);
    const baseId = (id: string): string => id.replace(/\.extended$/, '');
    expect(scenario.cases.map((c) => c.id)).toEqual(baseline.cases.map((c) => `${c.id}.extended`));
    expect(scenario.cases.map((c) => baseId(c.id))).toEqual(baseline.cases.map((c) => c.id));
    const byId = new Map(baseline.cases.map((c) => [c.id, c] as const));
    for (const c of scenario.cases) {
      const d = byId.get(baseId(c.id))!;
      // 扩展只是在默认集合里插入 D14 / D15，其余 id 与顺序不变，REVIEW 永远最后
      expect(c.assertionIds.filter((id) => id !== D14_ID && id !== D15_ID), c.id).toEqual([...d.assertionIds]);
      expect(c.assertionIds[c.assertionIds.length - 1], c.id).toBe(VISUAL_REVIEW_ASSERTION_ID);
      expect(d.assertionIds.includes(D14_ID) || d.assertionIds.includes(D15_ID), c.id).toBe(false);
    }
  });

  it('D15 只声明在侧视陆地 case（与 D05 同一适用面），其余写源码依据', () => {
    const declared = scenario.cases.filter((c) => c.assertionIds.includes(D15_ID)).map((c) => c.id);
    const expected = scenario.cases.filter((c) => isSideLand(c) && c.assertionIds.includes('D05_GroundContactCheck')).map((c) => c.id);
    expect(declared).toEqual(expected);
    expect(declared).toHaveLength(PET_SPECIES.length * 2 * 2); // 物种 × 走/跑 × 左/右
    for (const c of scenario.cases) {
      const params = c.parameters.supportWindows as { footAnchorIds?: readonly string[] } | undefined;
      if (c.assertionIds.includes(D15_ID)) {
        expect(params?.footAnchorIds?.length, c.id).toBeGreaterThan(0);
        expect(c.parameters.supportFootAnchorIds, c.id).toEqual(params?.footAnchorIds);
      } else {
        expect(params, c.id).toBeUndefined();
        expect(naOf(c)[D15_ID], `${c.id}: D15 的不适用理由`).toBeTruthy();
      }
    }
  });

  it('D14 只声明在「侧视 + 档案里真有同带反相对」的 case：猫走 / 狗走 / 狗跑 / 鸭走 / 鸭跑 / 鸭泳', () => {
    const declared = scenario.cases.filter((c) => c.assertionIds.includes(D14_ID)).map((c) => c.id);
    const expected = [
      ...(['walk', 'run'] as const).flatMap((gait) => (['left', 'right'] as const).map((f) => petExtendedCaseId('cat', gait, f))),
      ...(['walk', 'run'] as const).flatMap((gait) => (['left', 'right'] as const).map((f) => petExtendedCaseId('dog', gait, f))),
      ...(['walk', 'run'] as const).flatMap((gait) => (['left', 'right'] as const).map((f) => petExtendedCaseId('duck', gait, f))),
      ...(['left', 'right'] as const).map((f) => petExtendedCaseId('duck', 'swim', f)),
    ].filter((id) => !id.startsWith('doc57.pet.cat.run'));
    expect(declared.sort()).toEqual([...expected].sort());
    // 猫跑（at = .48/.60 与 0/.10）与兔跳（.58/.66 与 0/.03）合同上不反相：侧视也不声明，理由指向 actorMotion.animals
    for (const species of ['cat', 'rabbit'] as const) {
      for (const facing of ['left', 'right'] as const) {
        const runCase = scenario.cases.find((c) => c.id === petExtendedCaseId(species, 'run', facing))!;
        expect(runCase.assertionIds, runCase.id).not.toContain(D14_ID);
        expect(naOf(runCase)[D14_ID], runCase.id).toMatch(/actorMotion\.animals/);
      }
    }
    // 正 / 背面一律不声明：animalRig 非侧视分支不用步幅前向
    for (const c of scenario.cases.filter((x) => !isSide(x))) {
      expect(c.assertionIds, c.id).not.toContain(D14_ID);
      expect(naOf(c)[D14_ID], c.id).toMatch(/animalRig\.ts/);
    }
  });
});

describe('doc57.pets 扩展检测器：真实跑（生产 solver + rig + 渲染器）', () => {
  it('36 个 case 全部跑完；声明的 D14 / D15 真的量到了并且 PASS；D12 没有画面仍 BLOCKED', async () => {
    const adapter = new PetLabAdapter();
    const rows: string[] = [];
    const bad: string[] = [];
    for (const testCase of scenario.cases) {
      const report: RunCaseReport = await runDynamicVisualCase(testCase, adapter, ALL_ASSERTIONS, signal());
      expect(report.assertions.map((a) => a.id), testCase.id).toEqual([...testCase.assertionIds]);
      for (const id of [D14_ID, D15_ID]) {
        if (!testCase.assertionIds.includes(id)) continue;
        const a = report.assertions.find((x) => x.id === id)!;
        rows.push(`  ${testCase.id} ${describeAssertion(a)}`);
        if (a.verdict !== 'PASS') bad.push(`${testCase.id}: ${describeAssertion(a)}`);
        // 真的在量：不是 BLOCKED / NA 的空结论
        expect(typeof a.actual, `${testCase.id} ${id} actual`).toBe('number');
        expect(Number.isFinite(a.actual as number), `${testCase.id} ${id} actual finite`).toBe(true);
      }
      // 视觉层：本通道没有画面，永远待签收
      const review = report.assertions.find((a) => a.id === VISUAL_REVIEW_ASSERTION_ID);
      expect(review?.verdict, `${testCase.id}: D12`).toBe('BLOCKED');
      expect(report.finalVerdict, testCase.id).not.toBe('PASS');
      const automatic = report.assertions.filter((a) => a.id !== VISUAL_REVIEW_ASSERTION_ID);
      const notPass = automatic.find((a) => a.verdict !== 'PASS');
      if (notPass) bad.push(`${testCase.id}: ${describeAssertion(notPass)}`);
    }
    expect(bad, ['扩展检测器在真实渲染上必须 PASS', ...rows].join('\n')).toEqual([]);
  }, 600_000);

  it('同一个 case 跑两遍，D14 / D15 的结论与数值逐位相同', async () => {
    const adapter = new PetLabAdapter();
    const ids = [petExtendedCaseId('cat', 'walk', 'right'), petExtendedCaseId('duck', 'swim', 'left')];
    for (const id of ids) {
      const testCase = scenario.cases.find((c) => c.id === id)!;
      const a = await runDynamicVisualCase(testCase, adapter, ALL_ASSERTIONS, signal());
      const b = await runDynamicVisualCase(testCase, adapter, ALL_ASSERTIONS, signal());
      for (const det of [D14_ID, D15_ID]) {
        const ra = a.assertions.find((x) => x.id === det);
        const rb = b.assertions.find((x) => x.id === det);
        if (!ra || !rb) continue;
        expect({ v: rb.verdict, actual: rb.actual, frames: rb.frameIds }, `${id} ${det}`).toEqual({ v: ra.verdict, actual: ra.actual, frames: ra.frameIds });
      }
    }
  }, 300_000);
});

/**
 * 检测器在这份真实数据上真的咬人（自测，不是产品结论）：拿刚跑出来的真实帧改一处，检测器必须点名。
 * 不改生产代码、不往生产游戏注入缺陷——只改喂给断言的样本。
 */
describe('doc57.pets 扩展检测器：咬人自测（改样本，不是产品结论）', () => {
  const runCase = async (id: string): Promise<{ testCase: CaseDef; frames: readonly FrameSample[] }> => {
    const testCase = scenario.cases.find((c) => c.id === id)!;
    const report = await runDynamicVisualCase(testCase, new PetLabAdapter(), ALL_ASSERTIONS, signal());
    return { testCase, frames: report.frames };
  };

  it('D14：把一条腿的角度序列改成和它的配对腿同相 → 反相对 FAIL', async () => {
    const { testCase, frames } = await runCase(petExtendedCaseId('cat', 'walk', 'right'));
    const params = testCase.parameters.coordination as { antiPhase: readonly { a: string; b: string }[] };
    const pair = params.antiPhase[0]!;
    const mutated: FrameSample[] = frames.map((f) => {
      const angles = { ...(f.state.angles as Record<string, number>) };
      angles[pair.a] = angles[pair.b]!;
      return { ...f, state: { ...f.state, angles } };
    });
    const before = ALL_ASSERTIONS.get(D14_ID)!({ testCase, samples: frames });
    const after = ALL_ASSERTIONS.get(D14_ID)!({ testCase, samples: mutated });
    expect(before.verdict).toBe('PASS');
    expect(after.verdict).toBe('FAIL');
    expect(after.metric).toBe('antiphase_agreement');
    expect(after.reason ?? '').toMatch(/swing in phase/);
  }, 300_000);

  it('D15：让一只支撑爪在自己的支撑窗里滑 5 个世界单位 → 该窗漂移 FAIL', async () => {
    const { testCase, frames } = await runCase(petExtendedCaseId('dog', 'walk', 'left'));
    const footIds = (testCase.parameters.supportWindows as { footAnchorIds: readonly string[] }).footAnchorIds;
    const target = footIds[0]!;
    const mutated: FrameSample[] = frames.map((f, i) => {
      const grounded = (f.state.groundedFeet as readonly string[] | undefined) ?? [];
      if (!grounded.includes(target)) return f;
      const anchors: Anchor[] = f.anchors.map((a) => (a.id === target ? { ...a, p: { ...a.p, x: a.p.x + (i % 2 === 0 ? 5 : 0) } } : a));
      return { ...f, anchors };
    });
    const before = ALL_ASSERTIONS.get(D15_ID)!({ testCase, samples: frames });
    const after = ALL_ASSERTIONS.get(D15_ID)!({ testCase, samples: mutated });
    expect(before.verdict).toBe('PASS');
    expect(after.verdict).toBe('FAIL');
    expect(after.metric).toBe('support_window_drift');
    expect(after.reason ?? '').toContain(target);
  }, 300_000);
});
