/**
 * 57 号宠物矩阵（Plan 60 §6、57 号 §9 T15、TESTING.md §6.3.2）：doc57.pet adapter + doc57Pets 场景在 Node 里跑完整矩阵。
 *
 * - 登记：36 个 case（4 物种 × 走 / 跑 × 四向 = 32，鸭泳四向 = 4），每个 32 相位 + 接缝 = 33 帧；依赖命中真实生产路径；
 * - 每个 case 过 runDynamicVisualCase：自动层（D01 连接 / D06 骨长 / D07 连续 / D08 接缝）必须真的 PASS，
 *   视觉层 D12 没有帧 = BLOCKED（设计如此：本通道没有画面，浏览器采集通道接 CaptureSink 后才可能签收）；
 * - 直接读渲染结果的补充核对（不经检测器）：锚点集合每帧一致、全部有限且在画布附近、0/1 接缝逐锚点相等、相邻帧无跳变、
 *   腿的可达半径与膝在中垂线上（现有 IK 目标）、侧视每只爪都有落地和抬起；
 * - D05 接地是侧视陆地 case（4 物种 × 走 / 跑 × 左 / 右 = 16 个）的门禁：场景默认按名义行程重建世界坐标并声明 D05，这 16 个 case 的
 *   自动层含 D05 必须 PASS、最终 BLOCKED 待签收（TESTING.md §6.3.2 C「接地与脚步」：滑步即失败；57 号 T11）。滑步时每个物种的 it
 *   用一张表给出它四个 case 的 D05 结论、漂移、最差的爪、超限帧数、autoVerdict；与接地无关的核对（连接 / 骨长 / 连续 / 接缝 / 几何 /
 *   D12 待签收）先于这张表逐 case 断言，滑步不会把它们盖住。正 / 背面、鸭泳不声明 D05，理由在 parameters.notApplicable；
 * - D05 真的在量：16 个侧视 case 的 D05 跑了（不是 BLOCKED），量到的数 = 按它的定义从渲染出的世界爪重算，左右镜像同数（测量，不是门禁）；
 * - 确定性：同一个 case 跑两遍逐位相同；真实夹具 fixtures/doc57-pets.json（4 个 case × 5 帧，从真实 rig 录下）逐项复现；
 * - 反例：检测器在这个 adapter 上真的咬人——爪偏 1 单位 D01 点名帧、接缝帧角度错位 D08、腿翻转 D07、骨拉长 D06、支撑爪滑步 D05、
 *   未声明的朝向 / 不能游泳的物种 / 缺 reduced-motion 开关 / 有 sink 没画面桥 全部 BLOCKED。
 *
 * 纯 Node：生产 rig 经 tests/fakeSvg.ts 挂在假 DOM 上；motionOn() 读 document / window，这里装最小的开关（动效开）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fixtureJson from '../../dynamic-visual/fixtures/doc57-pets.json';
import { ALL_ASSERTIONS } from '../../dynamic-visual/assertions/index.js';
import { DynamicVisualRegistry } from '../../dynamic-visual/core/registry.js';
import { runDynamicVisualCase, type RunCaseReport } from '../../dynamic-visual/core/runner.js';
import {
  VISUAL_REVIEW_ASSERTION_ID,
  type Anchor,
  type ArtifactEntry,
  type CaptureSink,
  type CaseDef,
  type FrameSample,
  type RunContext,
  type ScenarioAdapter,
} from '../../dynamic-visual/core/types.js';
import {
  PET_ADAPTER_ID,
  PET_ANCHOR_ID_PATTERN,
  PET_SPECIES,
  PetLabAdapter,
  ankleId,
  kneeId,
  legRootId,
  pawId,
  supportFootId,
} from '../../dynamic-visual/adapters/pet.js';
import {
  PET_FRAMES_PER_CASE,
  PET_MATRIX_COUNTS,
  PET_PRODUCTION_DEPENDENCIES,
  PET_SCENARIO_ID,
  buildDoc57PetsScenario,
  petCaseId,
  petRigTable,
} from '../../dynamic-visual/scenarios/doc57Pets.js';

const REVIEW = VISUAL_REVIEW_ASSERTION_ID;
const globals = globalThis as Record<string, unknown>;
let prevDocument: unknown;
let prevWindow: unknown;

beforeAll(() => {
  prevDocument = globals.document;
  prevWindow = globals.window;
  // motionOn()：家长开关没关、系统没要「减少动效」——完整动效矩阵
  globals.document = { documentElement: { dataset: { motion: 'on' } } };
  globals.window = { matchMedia: () => ({ matches: false }) };
});

afterAll(() => {
  if (prevDocument === undefined) delete globals.document;
  else globals.document = prevDocument;
  if (prevWindow === undefined) delete globals.window;
  else globals.window = prevWindow;
});

const scenario = buildDoc57PetsScenario();
const signal = (): AbortSignal => new AbortController().signal;

function describeAssertion(a: { id: string; verdict: string; reason?: string; frameIds: readonly number[] }): string {
  return `${a.id} ${a.verdict}${a.reason ? `: ${a.reason}` : ''}${a.frameIds.length ? ` @frames ${a.frameIds.slice(0, 8).join(',')}${a.frameIds.length > 8 ? ',…' : ''}` : ''}`;
}

/** 自动层必须全 PASS：返回第一条不是 PASS 的自动断言的描述（给 expect 的失败信息用），没有就返回 null */
function firstAutomaticProblem(report: RunCaseReport): string | null {
  const automatic = report.assertions.filter((a) => a.id !== REVIEW);
  if (automatic.length === 0) return 'no automatic assertion ran';
  if (report.blockedReason && report.frames.length === 0) return `blocked before sampling: ${report.blockedReason}`;
  const bad = automatic.find((a) => a.verdict !== 'PASS');
  return bad ? describeAssertion(bad) : null;
}

function expectVisualBlocked(report: RunCaseReport, label: string): void {
  expect(report.finalVerdict, `${label}: finalVerdict`).toBe('BLOCKED');
  expect(report.blockedReason ?? '', `${label}: blockedReason`).toMatch(/^visual review pending: /);
  expectReviewPending(report, label);
}

/** 视觉层没有帧：D12 BLOCKED 等签收。与自动层结论无关——自动层 FAIL 时 finalVerdict 是 FAIL，D12 自己照旧待签收 */
function expectReviewPending(report: RunCaseReport, label: string): void {
  const review = report.assertions.find((a) => a.id === REVIEW);
  expect(review?.verdict, `${label}: D12 verdict`).toBe('BLOCKED');
  expect(review?.reason ?? '', `${label}: D12 reason`).toMatch(/^visual review pending: human or vision-capable agent sign-off is required$/);
  expect(report.sampleMode, `${label}: sampleMode`).toBe('fixed-phase');
}

const D05 = 'D05_GroundContactCheck';

/** 接地门禁的 case：侧视（左 / 右）陆地步态——只有侧视读得到接触，也只有陆地步态有地面支撑 */
const isSideLand = (c: CaseDef): boolean => (c.view.facing === 'left' || c.view.facing === 'right') && c.actionId !== 'swim';

/**
 * 按 D05 的定义从帧里重算（assertions/index.ts D05_GroundContactCheck）：每只支撑爪在一段连续支撑窗内的累计世界位移
 * （逐帧 |Δ| 相加，一不接地就清窗），取全部爪 / 全部窗的最大值，保留 4 位——与检测器的 actual 同一个算法、同一个数
 */
function recomputeSupportDrift(report: RunCaseReport, footIds: readonly string[]): number {
  let max = 0;
  for (const footId of footIds) {
    let start: { x: number; y: number } | null = null;
    let total = 0;
    for (const f of report.frames) {
      const grounded = (f.state.groundedFeet as readonly string[] | undefined) ?? [];
      if (!grounded.includes(footId)) {
        start = null;
        total = 0;
        continue;
      }
      const p = anchorOf(f, footId).p;
      if (start) {
        total += Math.hypot(p.x - start.x, p.y - start.y);
        if (total > max) max = total;
      }
      start = p;
    }
  }
  return Number(max.toFixed(4));
}

/** 接地门禁表的一行：这个 case 的 D05 结论、累计漂移、最差的爪、超限帧数、自动层 / 最终结论 */
interface GateRow {
  readonly line: string;
  readonly ok: boolean;
}

function gateRow(testCase: CaseDef, report: RunCaseReport): GateRow {
  const d05 = report.assertions.find((a) => a.id === D05);
  const ran = d05?.verdict === 'PASS' || d05?.verdict === 'FAIL';
  const worst = /Support foot "([^"]+)" drift/.exec(d05?.reason ?? '')?.[1];
  const over = d05?.frameIds.length ?? 0;
  const line =
    `${testCase.subject.id} ${testCase.actionId} ${testCase.view.facing}: D05 ${d05?.verdict ?? 'not declared'}, ` +
    (ran ? `support-paw drift ${d05!.actual}u` : `no measurement (${d05?.reason ?? 'assertion missing'})`) +
    `, limit ${d05?.limit ?? 1}u` +
    (worst ? `, worst ${worst}` : '') +
    (over > 0 ? `, over the limit in ${over} frames` : '') +
    `; autoVerdict ${report.autoVerdict}, finalVerdict ${report.finalVerdict}`;
  // 门禁 = 和其他 case 同一个终点：D05 真的跑了，自动层（含 D05）PASS，最终 BLOCKED 等 D12 签收
  const ok = ran && report.autoVerdict === 'PASS' && report.finalVerdict === 'BLOCKED';
  return { line, ok };
}

const anchorOf = (frame: FrameSample, id: string): Anchor => {
  const a = frame.anchors.find((x) => x.id === id);
  if (!a) throw new Error(`frame ${frame.frame}: anchor ${id} missing`);
  return a;
};
const dist = (a: { x: number; y: number }, b: { x: number; y: number }): number => Math.hypot(a.x - b.x, a.y - b.y);

/** 相邻帧（1/32 周期）任一 svg 锚点的最大位移（画布单位）：实测最大 3.25（兔快跳侧视的爪）；爪的瞬移（索引错位、IK 翻转）≥ 10 */
const MAX_ANCHOR_STEP = 6;

/** 不经检测器、直接看渲染结果：集合一致、有限、在画布附近、接缝相等、相邻帧无跳变、IK 可达半径与中垂线、侧视落地 / 抬起 */
function expectRenderedGeometry(testCase: CaseDef, report: RunCaseReport): void {
  const label = testCase.id;
  const frames = report.frames;
  expect(frames).toHaveLength(PET_FRAMES_PER_CASE);
  frames.forEach((f, i) => {
    expect(f.phase, `${label}: frame ${i} phase`).toBeCloseTo(i / (PET_FRAMES_PER_CASE - 1), 9);
    expect(f.timing, `${label}: fixed-phase frames carry no continuous timing`).toBeUndefined();
  });
  expect(frames[PET_FRAMES_PER_CASE - 1]!.cycle).toBe(1);
  expect(frames[0]!.cycle).toBe(0);

  const ids = frames[0]!.anchors.map((a) => a.id).sort();
  expect(ids.length, `${label}: anchor count`).toBeGreaterThan(10);
  for (const id of ids) expect(id, `${label}: anchor id shape`).toMatch(PET_ANCHOR_ID_PATTERN);
  const pawCount = Number(testCase.parameters.pawCount);
  for (let i = 0; i < pawCount; i++) {
    for (const id of [pawId(i), `paw_attach_${i}`, legRootId(i), kneeId(i), ankleId(i), `socket_${i}`, supportFootId(i)]) {
      expect(ids, `${label}: paw ${i} exposes ${id}`).toContain(id);
    }
  }
  for (const id of ['head', 'torso', 'torso_pivot', 'neck_head', 'neck_torso', 'tail_root_tail', 'tail_root_torso', 'ear_root_ear', 'ear_root_head']) {
    expect(ids, `${label}: body anchor ${id}`).toContain(id);
  }
  const wings = testCase.subject.id === 'duck' && (testCase.view.facing === 'down' || testCase.view.facing === 'up');
  for (const id of ['wing_l', 'wing_r', 'wing_root_l_wing', 'wing_root_l_torso', 'wing_root_r_wing', 'wing_root_r_torso']) {
    expect(ids.includes(id), `${label}: wing anchor ${id} present exactly for the duck's front / back view`).toBe(wings);
  }

  for (const f of frames) {
    expect(f.anchors.map((a) => a.id).sort(), `${label}: frame ${f.frame} anchor set`).toEqual(ids);
    for (const a of f.anchors) {
      expect(Number.isFinite(a.p.x) && Number.isFinite(a.p.y), `${label}: frame ${f.frame} ${a.id} finite`).toBe(true);
      expect(a.visible, `${label}: frame ${f.frame} ${a.id} visible`).toBe(true);
      if (a.p.space === 'svg') {
        expect(a.p.x, `${label}: frame ${f.frame} ${a.id} x in the art box`).toBeGreaterThan(-25);
        expect(a.p.x, `${label}: frame ${f.frame} ${a.id} x in the art box`).toBeLessThan(125);
        expect(a.p.y, `${label}: frame ${f.frame} ${a.id} y in the art box`).toBeGreaterThan(-25);
        expect(a.p.y, `${label}: frame ${f.frame} ${a.id} y in the art box`).toBeLessThan(125);
      } else {
        expect(a.p.space, `${label}: frame ${f.frame} ${a.id} space`).toBe('world');
      }
    }
    const angles = f.state.angles as Record<string, number>;
    for (const [key, value] of Object.entries(angles)) {
      expect(Number.isFinite(value), `${label}: frame ${f.frame} angle ${key} finite`).toBe(true);
    }
  }

  // 0/1 接缝：相位 1 真实求解，每个 svg 锚点与相位 0 相同（世界锚点按名义行程差一个周期，不比）
  const first = frames[0]!;
  const last = frames[frames.length - 1]!;
  for (const a of first.anchors) {
    if (a.p.space !== 'svg') continue;
    expect(dist(a.p, anchorOf(last, a.id).p), `${label}: seam drift of ${a.id}`).toBeLessThanOrEqual(1e-9);
  }
  const angles0 = first.state.angles as Record<string, number>;
  const angles1 = last.state.angles as Record<string, number>;
  expect(Object.keys(angles1).sort(), `${label}: angle keys at the seam`).toEqual(Object.keys(angles0).sort());
  for (const key of Object.keys(angles0)) {
    expect(Math.abs(angles1[key]! - angles0[key]!), `${label}: seam angle ${key}`).toBeLessThanOrEqual(1e-9);
  }

  // 相邻帧无跳变
  for (let i = 1; i < frames.length; i++) {
    for (const a of frames[i]!.anchors) {
      if (a.p.space !== 'svg') continue;
      expect(dist(a.p, anchorOf(frames[i - 1]!, a.id).p), `${label}: ${a.id} jump between frames ${i - 1} and ${i}`).toBeLessThanOrEqual(MAX_ANCHOR_STEP);
    }
  }

  // 现有 IK 目标：踝离挂点不超过可达半径 2 × bone − 0.35（取整 0.05 的余量），膝（控制点）在挂点—踝的中垂线上
  const table = petRigTable(testCase.subject.id as never, testCase.view.facing ?? 'down');
  for (const f of frames) {
    for (const paw of table.paws) {
      const i = paw.index;
      const reach = dist(anchorOf(f, ankleId(i)).p, anchorOf(f, legRootId(i)).p);
      expect(reach, `${label}: frame ${f.frame} paw ${i} reach`).toBeLessThanOrEqual(2 * paw.bone - 0.35 + 0.2);
      expect(reach, `${label}: frame ${f.frame} paw ${i} leg never collapses`).toBeGreaterThan(0.5);
      const toKnee = dist(anchorOf(f, kneeId(i)).p, anchorOf(f, legRootId(i)).p);
      const toAnkle = dist(anchorOf(f, kneeId(i)).p, anchorOf(f, ankleId(i)).p);
      expect(Math.abs(toKnee - toAnkle), `${label}: frame ${f.frame} paw ${i} knee on the perpendicular bisector`).toBeLessThanOrEqual(0.1);
    }
  }

  // 侧视陆地：每只爪都有落地帧和抬起帧（U56-01 的接触表在渲染结果上的回声）；兔的慢 / 快跳每周期有一段四爪腾空
  if (testCase.parameters.contactObservable === true) {
    const groundedPerFrame = frames.map((f) => (f.state.groundedFeet as readonly string[] | undefined) ?? []);
    for (let i = 0; i < pawCount; i++) {
      expect(groundedPerFrame.some((g) => g.includes(supportFootId(i))), `${label}: paw ${i} is in contact in some phase`).toBe(true);
      expect(groundedPerFrame.some((g) => !g.includes(supportFootId(i))), `${label}: paw ${i} is lifted in some phase`).toBe(true);
    }
    for (const g of groundedPerFrame) for (const id of g) expect(id, `${label}: grounded foot id`).toMatch(/^support_foot_\d$/);
    if (testCase.subject.id === 'rabbit') {
      expect(groundedPerFrame.some((g) => g.length === 0), `${label}: rabbit has an airborne phase`).toBe(true);
    }
  } else {
    expect(frames.every((f) => f.state.groundedFeet === undefined), `${label}: contact not claimed where it is not readable`).toBe(true);
    expect(typeof frames[0]!.state.contactNaReason, `${label}: contact N/A has a reason`).toBe('string');
  }
}

describe('57 号 T15 / 60 号 §6：doc57.pet 实验室矩阵登记', () => {
  it('4 物种 × 走 / 跑 × 四向 + 鸭泳四向 = 36 个 case，1056 + 132 个相位状态，依赖是真实生产路径；侧视陆地 16 个默认声明 D05，其余的不适用理由具体', () => {
    expect(scenario.id).toBe(PET_SCENARIO_ID);
    expect(scenario.cases).toHaveLength(PET_MATRIX_COUNTS.landCases + PET_MATRIX_COUNTS.swimCases);
    expect(PET_MATRIX_COUNTS).toEqual({ landCases: 32, swimCases: 4, landPhaseStates: 1056, swimPhaseStates: 132 });
    expect(new Set(scenario.cases.map((c) => c.id)).size).toBe(scenario.cases.length);
    expect(scenario.cases.filter(isSideLand)).toHaveLength(16);
    for (const c of scenario.cases) {
      expect(c.adapterId).toBe(PET_ADAPTER_ID);
      expect(c.subject.kind).toBe('animal');
      expect(c.timeline).toEqual({ kind: 'cycle', phases: 32, minFrames: 33, seamCheck: true, sampleMode: 'fixed-phase' });
      expect(c.assertionIds[c.assertionIds.length - 1]).toBe(REVIEW);
      const na = c.parameters.notApplicable as Record<string, string | undefined>;
      if (isSideLand(c)) {
        // 接地门禁（默认口径）：侧视陆地按名义行程重建世界坐标，D05 是必须过的自动断言，没有不适用理由
        expect(c.assertionIds, `${c.id} automatic assertions`).toEqual(['D01_ConnectionCheck', 'D06_BoneLengthCheck', 'D07_MotionContinuityCheck', 'D08_CycleSeamCheck', D05, REVIEW]);
        expect(c.parameters.grounding, `${c.id} grounding`).toBe('nominal-travel');
        expect(na.D05_GroundContactCheck, `${c.id}: a side-facing land case has no D05 N/A reason`).toBeUndefined();
      } else {
        // 自动层是 D01 / D06 / D07 / D08；D05 不适用，理由是这一类 case 真实读不到接触的那一条，不是「实验室原地」
        expect(c.assertionIds, `${c.id} automatic assertions`).toEqual(['D01_ConnectionCheck', 'D06_BoneLengthCheck', 'D07_MotionContinuityCheck', 'D08_CycleSeamCheck', REVIEW]);
        expect(c.parameters.grounding, `${c.id} grounding`).toBe('scene-lane');
        const reason = na.D05_GroundContactCheck ?? '';
        expect(reason, `${c.id} D05 N/A reason`).not.toBe('');
        if (c.actionId === 'swim') expect(reason, `${c.id} swim N/A: no ground support in the water`).toMatch(/没有地面支撑/);
        else expect(reason, `${c.id} front / back N/A: depth is drawn as screen y`).toMatch(/景深画成屏幕 y/);
        expect(reason, `${c.id} N/A reason is not the in-place lab cycle`).not.toMatch(/travel = 0/);
      }
      expect((c.parameters.connections as unknown[]).length, `${c.id} connection table`).toBe((c.subject.id === 'duck' ? 4 : 8) + 3 + (c.subject.id === 'duck' && (c.view.facing === 'down' || c.view.facing === 'up') ? 2 : 0));
      expect((c.parameters.supportFootAnchorIds as string[]).length, `${c.id} supporting paws`).toBe(c.subject.id === 'duck' ? 2 : 4);
      expect(c.dependencies).toEqual(PET_PRODUCTION_DEPENDENCIES);
      for (const dep of [
        'game-client/src/renderers/actor/pets.ts',
        'game-client/src/ui/scene/actor/animalRig.ts',
        'game-client/src/core/scene/movement/animalSolver.ts',
        'game-client/src/core/scene/actor/petSpecies.ts',
        'game-client/src/ui/scene/movement/motionLab.ts',
      ]) {
        expect(c.dependencies, `${c.id} depends on ${dep}`).toContain(dep);
      }
      expect(c.parameters.pawCount, `${c.id} paw count`).toBe(c.subject.id === 'duck' ? 2 : 4);
    }
    // 显式覆盖只作用在侧视陆地上：'scene-lane' 退回不声明（没有接地结论，不是通过），'nominal-travel' 也不会给正 / 背面、鸭泳声明 D05
    const optedOut = buildDoc57PetsScenario({ grounding: 'scene-lane' });
    expect(optedOut.cases.every((c) => !c.assertionIds.includes(D05))).toBe(true);
    expect(optedOut.cases.filter((c) => isSideLand(c)).map((c) => (c.parameters.notApplicable as Record<string, string>).D05_GroundContactCheck).every((r) => /显式退回/.test(r))).toBe(true);
    expect(optedOut.cases.find((c) => c.id === petCaseId('cat', 'walk', 'right'))!.parameters.grounding).toBe('scene-lane');
    const allNominal = buildDoc57PetsScenario({ grounding: 'nominal-travel' });
    expect(allNominal.cases.filter((c) => c.assertionIds.includes(D05)).map((c) => c.id)).toEqual(scenario.cases.filter(isSideLand).map((c) => c.id));
    const shape = (c: CaseDef) => ({ ids: c.assertionIds, grounding: c.parameters.grounding, na: c.parameters.notApplicable });
    const byId = new Map(scenario.cases.map((c) => [c.id, c] as const));
    // 强制 nominal-travel 也只给侧视陆地声明 D05：正 / 背面、鸭泳的断言 id 和不适用理由与默认逐条相同（只有记录的 grounding 参数不同，不影响结论）
    for (const c of allNominal.cases) {
      const d = byId.get(c.id)!;
      expect(c.assertionIds, `${c.id}: forced nominal-travel keeps the default's assertion ids`).toEqual(d.assertionIds);
      expect(c.parameters.notApplicable, `${c.id}: forced nominal-travel keeps the default's N/A reasons`).toEqual(d.parameters.notApplicable);
    }
    for (const c of optedOut.cases) {
      if (!isSideLand(c)) expect(shape(c), `${c.id}: the scene-lane opt-out leaves non-side-land cases alone`).toEqual(shape(byId.get(c.id)!));
    }
    for (const species of PET_SPECIES) {
      for (const gait of ['walk', 'run'] as const) {
        for (const facing of ['down', 'up', 'left', 'right'] as const) {
          expect(scenario.cases.some((c) => c.id === petCaseId(species, gait, facing)), `${species} ${gait} ${facing}`).toBe(true);
        }
      }
    }
    expect(scenario.cases.filter((c) => c.actionId === 'swim').map((c) => c.subject.id)).toEqual(['duck', 'duck', 'duck', 'duck']);
  });

  it('登记通过；改 pets.ts / animalRig.ts / animalSolver.ts / petSpecies.ts / motionLab.ts 选中且只选中这 36 个 case', () => {
    const registry = new DynamicVisualRegistry();
    registry.registerAdapter(new PetLabAdapter());
    registry.registerScenario(scenario);
    expect(registry.scenariosRegistered.map((s) => s.id)).toEqual([PET_SCENARIO_ID]);
    expect(registry.expandCases({ adapterId: PET_ADAPTER_ID })).toHaveLength(36);
    for (const path of ['game-client/src/renderers/actor/pets.ts', 'game-client/src/ui/scene/actor/animalRig.ts', 'game-client/src/core/scene/movement/animalSolver.ts', 'game-client/src/core/scene/actor/petSpecies.ts', 'game-client/src/ui/scene/movement/motionLab.ts']) {
      const affected = registry.resolveAffectedCases([{ path, status: 'M' }]);
      expect(affected.outcome, path).toBe('selected');
      expect(affected.caseIds, path).toHaveLength(36);
      expect(affected.fullFallback, path).toBe(false);
    }
    expect(registry.resolveAffectedCases(['docs/README.md']).outcome).toBe('docs-only');
    expect(() => registry.registerAdapter(new PetLabAdapter())).toThrow(/Duplicate/);
  });
});

describe.each(PET_SPECIES)('doc57.pet 矩阵：%s（自动层 PASS，视觉层 BLOCKED）', (species) => {
  it(`${species}：每个 case 33 帧，D01/D06/D07/D08 全 PASS，D12 没有帧 BLOCKED；侧视陆地 4 个 case 另要 D05 支撑爪漂移 ≤ 1u（autoVerdict PASS）`, async () => {
    const adapter = new PetLabAdapter();
    const cases = scenario.cases.filter((c) => c.subject.id === species);
    expect(cases.length).toBe(species === 'duck' ? 12 : 8);
    const groundRows: GateRow[] = [];
    for (const testCase of cases) {
      const report = await runDynamicVisualCase(testCase, adapter, ALL_ASSERTIONS, signal());
      expect(report.assertions.map((a) => a.id)).toEqual([...testCase.assertionIds]);
      if (!isSideLand(testCase)) {
        const problem = firstAutomaticProblem(report);
        expect(problem, `${testCase.id}: first automatic assertion that is not PASS`).toBeNull();
        expect(report.autoVerdict, `${testCase.id}: autoVerdict`).toBe('PASS');
        expectVisualBlocked(report, testCase.id);
        expectRenderedGeometry(testCase, report);
        continue;
      }
      // 接地门禁的 case：与接地无关的部分先逐 case 断言——滑步不能盖住连接 / 骨长 / 连续 / 接缝 / 几何 / D12 待签收；D05 在循环后按物种一张表断言
      const others = report.assertions.filter((a) => a.id !== REVIEW && a.id !== D05);
      expect(others.length, `${testCase.id}: automatic assertions other than D05 ran`).toBe(4);
      const bad = others.find((a) => a.verdict !== 'PASS');
      expect(bad ? describeAssertion(bad) : null, `${testCase.id}: first automatic assertion other than D05 that is not PASS`).toBeNull();
      expectReviewPending(report, testCase.id);
      expectRenderedGeometry(testCase, report);
      groundRows.push(gateRow(testCase, report));
    }
    // 接地门禁（TESTING.md §6.3.2 C「接地与脚步」：单次支撑累计世界漂移 ≤ 1u，滑步即失败；57 号 T11）：侧视 走 / 跑 × 左 / 右 四个 case 一张表
    expect(groundRows).toHaveLength(4);
    const sliding = groundRows.filter((r) => !r.ok).map((r) => r.line);
    expect(sliding, [
      `${species}: side-facing land cases must pass D05 (ground contact) on the default matrix — ${sliding.length} of ${groundRows.length} not PASS`,
      '  species gait facing: D05 verdict, cumulative support-paw drift per stance window, worst paw, frames over the limit; autoVerdict, finalVerdict',
      ...groundRows.map((r) => `  ${r.line}`),
      '  the stance travel the solver writes (animalSolver.ts 2·halfTravel, rig units × PET_ACTOR_SCALE) is not the root travel during stance, so the supporting paw slides against the ground',
    ].join('\n')).toEqual([]);
  });
});

describe('doc57.pet：确定性', () => {
  it('同一个 case 跑两遍，帧（相位、锚点、角度、事件）逐位相同', async () => {
    for (const id of [petCaseId('cat', 'walk', 'right'), petCaseId('duck', 'swim', 'down'), petCaseId('rabbit', 'run', 'up')]) {
      const testCase = scenario.cases.find((c) => c.id === id)!;
      const a = await runDynamicVisualCase(testCase, new PetLabAdapter(), ALL_ASSERTIONS, signal());
      const b = await runDynamicVisualCase(testCase, new PetLabAdapter(), ALL_ASSERTIONS, signal());
      expect(a.caseHash).toBe(b.caseHash);
      expect(JSON.stringify(a.frames), id).toBe(JSON.stringify(b.frames));
    }
  });

  it('真实夹具 fixtures/doc57-pets.json（4 个 case 各 5 帧从真实 rig 录下）：caseHash、锚点集合、坐标、角度、支撑爪逐项复现', async () => {
    interface FixtureFrame {
      phase: number;
      anchors: Record<string, [number, number, string]>;
      angles: Record<string, number>;
      groundedFeet: readonly string[] | null;
    }
    const fixture = fixtureJson as unknown as {
      protocolVersion: string;
      adapter: string;
      frames: readonly number[];
      cases: Record<string, { caseHash: string; frameCount: number; frames: Record<string, FixtureFrame> }>;
    };
    expect(fixture.protocolVersion).toBe('60.2.0');
    expect(fixture.adapter).toBe(`${PET_ADAPTER_ID}@1.0.0`);
    expect(Object.keys(fixture.cases)).toEqual([petCaseId('cat', 'walk', 'right'), petCaseId('duck', 'swim', 'down'), petCaseId('rabbit', 'run', 'left'), petCaseId('dog', 'walk', 'up')]);
    for (const [id, recorded] of Object.entries(fixture.cases)) {
      const testCase = scenario.cases.find((c) => c.id === id);
      expect(testCase, `fixture case ${id} is in the matrix`).toBeDefined();
      const report = await runDynamicVisualCase(testCase!, new PetLabAdapter(), ALL_ASSERTIONS, signal());
      expect(report.caseHash, `${id}: caseHash`).toBe(recorded.caseHash);
      expect(report.frames).toHaveLength(recorded.frameCount);
      for (const frameIndex of fixture.frames) {
        const want = recorded.frames[String(frameIndex)]!;
        const got = report.frames[frameIndex]!;
        expect(got.phase, `${id} frame ${frameIndex} phase`).toBe(want.phase);
        expect(got.anchors.map((a) => a.id).sort(), `${id} frame ${frameIndex} anchor set`).toEqual(Object.keys(want.anchors).sort());
        for (const [anchorId, [x, y, space]] of Object.entries(want.anchors)) {
          const a = anchorOf(got, anchorId);
          expect(a.p.space, `${id} frame ${frameIndex} ${anchorId} space`).toBe(space);
          expect(Math.abs(a.p.x - x), `${id} frame ${frameIndex} ${anchorId} x`).toBeLessThanOrEqual(1e-3);
          expect(Math.abs(a.p.y - y), `${id} frame ${frameIndex} ${anchorId} y`).toBeLessThanOrEqual(1e-3);
        }
        const angles = got.state.angles as Record<string, number>;
        expect(Object.keys(angles).sort(), `${id} frame ${frameIndex} angle keys`).toEqual(Object.keys(want.angles).sort());
        for (const [key, value] of Object.entries(want.angles)) {
          expect(Math.abs(angles[key]! - value), `${id} frame ${frameIndex} angle ${key}`).toBeLessThanOrEqual(1e-2);
        }
        expect((got.state.groundedFeet as readonly string[] | undefined) ?? null, `${id} frame ${frameIndex} grounded feet`).toEqual(want.groundedFeet);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 反例：检测器在这个 adapter 上真的咬人
// ---------------------------------------------------------------------------

class FaultyPetAdapter implements ScenarioAdapter {
  readonly id = `${PET_ADAPTER_ID}+fault`;
  readonly version = '1.0.0-fault';
  readonly capabilities;
  readonly mode = 'lab' as const;
  private readonly inner: PetLabAdapter;
  constructor(private readonly fault: (sample: FrameSample) => FrameSample) {
    this.inner = new PetLabAdapter();
    this.capabilities = this.inner.capabilities;
  }
  get seek(): ((phase: number) => Promise<void>) | undefined {
    return this.inner.seek;
  }
  async setup(testCase: CaseDef, signal: AbortSignal, ctx?: RunContext): Promise<void> {
    await this.inner.setup(testCase, signal, ctx);
  }
  async start(actionId: string): Promise<void> {
    await this.inner.start(actionId);
  }
  async observe(): Promise<FrameSample> {
    return this.fault(await this.inner.observe());
  }
  async reset(): Promise<void> {
    await this.inner.reset();
  }
  async dispose(): Promise<void> {
    await this.inner.dispose();
  }
}

const moveAnchor = (sample: FrameSample, id: string, dx: number, dy: number): FrameSample => ({
  ...sample,
  anchors: sample.anchors.map((a) => (a.id === id ? { ...a, p: { ...a.p, x: a.p.x + dx, y: a.p.y + dy } } : a)),
});

/** 场景默认就声明 D05（侧视陆地）：反例直接拿默认矩阵的 case */
describe('doc57.pet：反例——检测器真的咬人', () => {
  it('一只爪在一帧偏 1 单位（.pet-paw-wrap 写错：爪心和爪上的踝挂点一起偏）：D01 FAIL 并点名那一帧，D06 同时 FAIL，最终 FAIL', async () => {
    const testCase = scenario.cases.find((c) => c.id === petCaseId('cat', 'walk', 'down'))!;
    const adapter = new FaultyPetAdapter((s) => (s.frame === 7 ? moveAnchor(moveAnchor(s, 'paw_0', 1, 0), 'paw_attach_0', 1, 0) : s));
    const report = await runDynamicVisualCase(testCase, adapter, ALL_ASSERTIONS, signal());
    const d01 = report.assertions.find((a) => a.id === 'D01_ConnectionCheck')!;
    expect(d01.verdict).toBe('FAIL');
    expect(d01.frameIds).toEqual([7]);
    expect(d01.reason).toMatch(/^Joint gap 1\.0\d\d exceeded 0\.5$/);
    expect(report.assertions.find((a) => a.id === 'D06_BoneLengthCheck')?.verdict).toBe('FAIL');
    expect(report.autoVerdict).toBe('FAIL');
    expect(report.finalVerdict).toBe('FAIL');
  });

  it('接缝帧姿态错位（相位 1 的尾角偏 10°）：D08 FAIL，frameIds 是首末两帧', async () => {
    const testCase = scenario.cases.find((c) => c.id === petCaseId('dog', 'run', 'left'))!;
    const adapter = new FaultyPetAdapter((s) =>
      (s.phase ?? 0) >= 1 ? { ...s, state: { ...s.state, angles: { ...(s.state.angles as Record<string, number>), tail: (s.state.angles as Record<string, number>).tail! + 10 } } } : s,
    );
    const report = await runDynamicVisualCase(testCase, adapter, ALL_ASSERTIONS, signal());
    const d08 = report.assertions.find((a) => a.id === 'D08_CycleSeamCheck')!;
    expect(d08.verdict).toBe('FAIL');
    expect(d08.frameIds).toEqual([0, PET_FRAMES_PER_CASE - 1]);
    expect(d08.reason).toMatch(/Cycle seam 10\.00° exceeded 3°/);
    expect(report.autoVerdict).toBe('FAIL');
  });

  it('腿在相邻帧翻转 40°：D07 FAIL 并点名帧', async () => {
    const testCase = scenario.cases.find((c) => c.id === petCaseId('rabbit', 'walk', 'right'))!;
    const adapter = new FaultyPetAdapter((s) => (s.frame === 12 ? { ...s, state: { ...s.state, angles: { ...(s.state.angles as Record<string, number>), leg_0: (s.state.angles as Record<string, number>).leg_0! + 40 } } } : s));
    const report = await runDynamicVisualCase(testCase, adapter, ALL_ASSERTIONS, signal());
    const d07 = report.assertions.find((a) => a.id === 'D07_MotionContinuityCheck')!;
    expect(d07.verdict).toBe('FAIL');
    expect(d07.frameIds).toContain(12);
    expect(d07.reason).toMatch(/Angle jump 4\d(\.\d+)?° exceeded 25°/);
  });

  it('踝离开爪（骨被拉长 1 单位）：D06 FAIL 并点名帧', async () => {
    const testCase = scenario.cases.find((c) => c.id === petCaseId('duck', 'walk', 'up'))!;
    const adapter = new FaultyPetAdapter((s) => (s.frame === 5 ? moveAnchor(s, 'ankle_1', 0, -1) : s));
    const report = await runDynamicVisualCase(testCase, adapter, ALL_ASSERTIONS, signal());
    const d06 = report.assertions.find((a) => a.id === 'D06_BoneLengthCheck')!;
    expect(d06.verdict).toBe('FAIL');
    expect(d06.frameIds).toEqual([5]);
    expect(d06.reason).toMatch(/Bone length error \d+(\.\d+)?% exceeded 3\.13%/);
  });

  it('支撑爪在支撑窗内越走越偏（累计滑步）：D05 FAIL 并点名漂移的爪和帧', async () => {
    const testCase = scenario.cases.find((c) => c.id === petCaseId('cat', 'walk', 'right'))!;
    expect(testCase.assertionIds).toContain(D05);
    // 爪 3 每撑地一帧再多滑 2 世界单位（累计，不是常量偏移：常量偏移在支撑窗内不产生相对漂移）
    let slipped = 0;
    const adapter = new FaultyPetAdapter((s) => {
      const foot = s.anchors.find((a) => a.id === supportFootId(3));
      if (foot?.meta?.inContact !== true) {
        slipped = 0;
        return s;
      }
      slipped += 2;
      return moveAnchor(s, supportFootId(3), slipped, 0);
    });
    const report = await runDynamicVisualCase(testCase, adapter, ALL_ASSERTIONS, signal());
    const d05 = report.assertions.find((a) => a.id === 'D05_GroundContactCheck')!;
    expect(d05.verdict).toBe('FAIL');
    expect(d05.frameIds).toContain(1);
    expect(d05.reason).toMatch(/^Support foot "support_foot_3" drift \d+\.\d+u exceeded 1u$/);
    expect(Number(d05.actual)).toBeGreaterThan(30);
    expect(report.autoVerdict).toBe('FAIL');
  });

  it('要了 adapter 没声明的朝向：不碰 adapter，直接 BLOCKED 并点名朝向', async () => {
    const testCase = scenario.cases.find((c) => c.id === petCaseId('cat', 'walk', 'left'))!;
    const report = await runDynamicVisualCase(testCase, new PetLabAdapter({ supportedFacings: ['down'] }), ALL_ASSERTIONS, signal());
    expect(report.finalVerdict).toBe('BLOCKED');
    expect(report.frames).toHaveLength(0);
    expect(report.blockedReason).toMatch(/does not support facing "left"/);
    const bogus = await runDynamicVisualCase({ ...testCase, view: { ...testCase.view, facing: 'diagonal' as never } }, new PetLabAdapter(), ALL_ASSERTIONS, signal());
    expect(bogus.finalVerdict).toBe('BLOCKED');
    expect(bogus.blockedReason).toMatch(/does not support facing/);
  });

  it('猫不能游泳、缺少动效开关、有画面通道却没有画面桥：都是 BLOCKED，不伪造', async () => {
    const duck = scenario.cases.find((c) => c.id === petCaseId('duck', 'swim', 'down'))!;
    const cat = await runDynamicVisualCase({ ...duck, id: petCaseId('cat', 'swim', 'down'), subject: { ...duck.subject, id: 'cat' } }, new PetLabAdapter(), ALL_ASSERTIONS, signal());
    expect(cat.finalVerdict).toBe('BLOCKED');
    expect(cat.blockedReason).toMatch(/cat cannot swim/);

    const documentWas = globals.document;
    delete globals.document;
    try {
      const noSwitch = await runDynamicVisualCase(duck, new PetLabAdapter(), ALL_ASSERTIONS, signal());
      expect(noSwitch.finalVerdict).toBe('BLOCKED');
      expect(noSwitch.blockedReason).toMatch(/motionOn\(\) reads document \/ window/);
    } finally {
      globals.document = documentWas;
    }

    let saved = 0;
    const sink: CaptureSink = {
      dpr: 1,
      saveFrame: (req) => {
        saved += 1;
        return { id: `frame-${String(req.frame).padStart(3, '0')}`, kind: 'frame', path: `frames/${req.frame}.png`, sizeBytes: req.png.length, sha256: '0'.repeat(64), frame: req.frame, tMs: req.tMs } satisfies ArtifactEntry;
      },
      beginClip: () => {},
      endClip: () => {
        throw new Error('no clips in fixed phase');
      },
    };
    const noBridge = await runDynamicVisualCase(duck, new PetLabAdapter(), ALL_ASSERTIONS, signal(), { capture: sink });
    expect(noBridge.finalVerdict).toBe('BLOCKED');
    expect(noBridge.blockedReason).toMatch(/no screenshot bridge/);
    expect(saved).toBe(0);
    expect(noBridge.frames).toHaveLength(0);
  });

  it('宿主给了画面桥：每一帧都经基类落盘，artifactId 指向本帧产物；D12 仍 BLOCKED（没人看）', async () => {
    const testCase = scenario.cases.find((c) => c.id === petCaseId('dog', 'walk', 'up'))!;
    const saved: ArtifactEntry[] = [];
    const sink: CaptureSink = {
      dpr: 1,
      saveFrame: (req) => {
        const entry = { id: `frame-${String(req.frame).padStart(3, '0')}`, kind: 'frame' as const, path: `frames/${String(req.frame).padStart(3, '0')}.png`, sizeBytes: req.png.length, sha256: '1'.repeat(64), frame: req.frame, tMs: req.tMs, phase: req.phase, renderSeq: req.renderSeq, dpr: sink.dpr, viewport: req.viewport };
        saved.push(entry);
        return entry;
      },
      beginClip: () => {},
      endClip: () => {
        throw new Error('no clips in fixed phase');
      },
    };
    let shot = 0;
    const adapter = new PetLabAdapter({
      screenshot: () => {
        shot += 1;
        return { png: new Uint8Array([137, 80, 78, 71]), width: 100, height: 100, renderSeq: shot, viewport: { x: 0, y: 0, width: 100, height: 100, space: 'css-px' } };
      },
    });
    const report = await runDynamicVisualCase(testCase, adapter, ALL_ASSERTIONS, signal(), { capture: sink });
    expect(report.frames).toHaveLength(PET_FRAMES_PER_CASE);
    expect(saved).toHaveLength(PET_FRAMES_PER_CASE);
    expect(shot).toBe(PET_FRAMES_PER_CASE);
    expect(report.frames.every((f) => f.artifactId === `frame-${String(f.frame).padStart(3, '0')}`)).toBe(true);
    expect(report.frames.every((f, i) => f.renderSeq === i + 1)).toBe(true);
    expect(report.autoVerdict).toBe('PASS');
    expectVisualBlocked(report, testCase.id);
    expect(report.artifacts).toHaveLength(PET_FRAMES_PER_CASE);
  });
});

describe('doc57.pet：D05 接线——侧视陆地 case 真的在量支撑爪漂移（测量，不是门禁；门禁在上面每个物种的 it 里）', () => {
  it('侧视 16 个陆地 case 都声明了 D05，D05 真的跑了（不是 BLOCKED）量出漂移：数 = 从渲染出的世界爪按定义重算，左右镜像同数', async () => {
    const measured: Record<string, string> = {};
    let declared = 0;
    for (const testCase of scenario.cases) {
      const isDeclared = testCase.assertionIds.includes(D05);
      expect(isDeclared, `${testCase.id}: D05 declared exactly for side land cases`).toBe(isSideLand(testCase));
      if (!isDeclared) continue;
      declared += 1;
      const report = await runDynamicVisualCase(testCase, new PetLabAdapter(), ALL_ASSERTIONS, signal());
      const d05 = report.assertions.find((a) => a.id === D05)!;
      expect(d05.verdict, `${testCase.id}: D05 ran (PASS or FAIL, never BLOCKED)`).toMatch(/^(PASS|FAIL)$/);
      expect(d05.metric).toBe('support_foot_drift');
      expect(Number.isFinite(d05.actual) && d05.actual! >= 0, `${testCase.id}: D05 actual`).toBe(true);
      expect(d05.unit).toBe('world');
      expect(d05.limit, `${testCase.id}: D05 limit`).toBe(1);
      // 量到的是真的渲染结果：检测器的数 = 按它的定义（每只爪在一段连续支撑窗内的累计世界位移，取最大）从帧里的世界爪重算
      expect(d05.actual, `${testCase.id}: D05 actual is the drift of the rendered world paws`).toBe(
        recomputeSupportDrift(report, testCase.parameters.supportFootAnchorIds as string[]),
      );
      // 左右镜像必须量到同一个数
      const key = `${testCase.subject.id}.${testCase.actionId}`;
      const mirror = measured[key];
      if (mirror !== undefined) expect(String(d05.actual), `${key}: left and right measure the same drift`).toBe(mirror);
      measured[key] = String(d05.actual);
    }
    expect(declared).toBe(16);
    // 走 / 跑各自量到的是不同的数（步距、支撑比都不同）
    expect(Object.keys(measured)).toHaveLength(8);
    expect(measured['cat.walk']).not.toBe(measured['cat.run']);
    expect(Object.keys(measured).sort()).toEqual(['cat.run', 'cat.walk', 'dog.run', 'dog.walk', 'duck.run', 'duck.walk', 'rabbit.run', 'rabbit.walk']);
  });
});
