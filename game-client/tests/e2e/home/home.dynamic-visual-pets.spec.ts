/**
 * 57 号宠物扩展矩阵的浏览器 lane（60 号 §4 / §6）：4 物种 × 走 / 跑 / （鸭）泳 × 四向 = 36 个 case，
 * 每个 32 相位 + 接缝 = 33 帧，在动作实验室测试宿主上经真实采集桥（window.motionLab）逐帧采集。
 *
 * 复用同一条生产链与同一套框架，不另起宠物动态测试架构：
 * - case 定义就是 scenarios/doc57Pets.ts 的扩展矩阵（doc57.pets.extended）：同一批 caseHash、同一批 D01 / D05 /
 *   D06 / D07 / D08 / D14 / D15 声明；Node 通道的 unit runner 与这里的浏览器 e2e runner 绑在同一个 scenario 上；
 * - 浏览器 adapter（LabPetPageAdapter）只把桥从真实 DOM 读出的锚点 / 抬起量 / 关节角 / 真实控制器步距换算成协议锚点、
 *   世界坐标和接触追踪器输出；不复制 solver / rig / 渲染器；
 * - 每个 case 同时跑一遍 Node 通道（PetLabAdapter + runDynamicVisualCase），逐帧核对两条通道的锚点、角度、支撑爪、
 *   接触事件和自动断言实测值一致；
 * - 证据走同一个 VisualRun / CaptureSink / manifest / verify / report：真实截图、×3 局部放大、每帧 size/sha256、
 *   报告只用相对路径；D12 没人看过就是 BLOCKED、最终结论不能是 PASS（视觉审阅另行签收，不伪造）。
 *
 * 按 case 选择与分片（60 号 §8.2）：verify 经 E2E_DYNAMIC_VISUAL_PLAN 带来这一份 spec 选中的 caseHash 和分片；
 * spec 用 dynamicVisualSelectionFor / selectShard 只跑选中分片的 case，并在加载时用 assertShardsCoverSelection 核对
 * 分片并集 = 计划。没有计划（单条 spec 诊断运行）才跑全部 case（按物种 × 动作分组）。
 * 可选 E2E_DYNAMIC_VISUAL_SHARD=<分片下标> 只跑其中一片（分布式执行用）；默认跑全部分片的非空分片，每片一个 test。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page, TestInfo } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { expect, test } from '../helpers';
import { ALL_ASSERTIONS } from '../../dynamic-visual/assertions/index.js';
import { PetLabAdapter } from '../../dynamic-visual/adapters/pet.js';
import { runDynamicVisualCase } from '../../dynamic-visual/core/runner.js';
import {
  VISUAL_REVIEW_ASSERTION_ID,
  type AssertionResult,
  type CaseDef,
  type FrameSample,
} from '../../dynamic-visual/core/types.js';
import {
  PET_CONTINUOUS_SCENARIO_ID,
  PET_EXTENDED_SCENARIO_ID,
  PET_FRAMES_PER_CASE,
  buildDoc57PetContinuousScenario,
  buildDoc57PetsScenario,
} from '../../dynamic-visual/scenarios/doc57Pets.js';
import { PET_SPECIES_GAIT } from '../../../src/core/scene/actor/petSpecies.js';
import type { PetKind } from '../../../src/core/types.js';
import {
  VisualRun,
  assertionOf,
  assertShardsCoverSelection,
  checkFrameArtifacts,
  dynamicVisualSelectionFor,
  openLab,
  repoRootOf,
  selectShard,
  visualInputFingerprint,
  type LabBridge,
  type RunCaseReport,
  type VisualRunResult,
} from '../domains/dynamicVisual';
import { LabPetPageAdapter } from '../domains/labPetAdapter';

// 实验室宿主不登录、不装声音包快速缓存：它不碰账号、不存档，只挂真实的 mountMotionLab
test.use({ testAccount: false, fastVoicePack: false });

const SPEC_PATH = 'game-client/tests/e2e/home/home.dynamic-visual-pets.spec.ts';
const D12 = VISUAL_REVIEW_ASSERTION_ID;
/** 一个测试最多跑一个分片（最多 14 个 case × 33 帧或 4 个连续 case + Node 对照）；按 TEST_TOTAL 走机器倍率 */
test.setTimeout(scaledTimeout('TEST_TOTAL', 1_500_000));

const FIXED_SCENARIO = buildDoc57PetsScenario({ extendedDetectors: true });
const CONTINUOUS_SCENARIO = buildDoc57PetContinuousScenario();
const FIXED_CASES: readonly CaseDef[] = FIXED_SCENARIO.cases;
const CONTINUOUS_CASES: readonly CaseDef[] = CONTINUOUS_SCENARIO.cases;
const ALL_CASES: readonly CaseDef[] = [...FIXED_CASES, ...CONTINUOUS_CASES];
if (FIXED_CASES.length !== 36) throw new Error(`doc57.pets.extended 应有 36 个 case，实际 ${FIXED_CASES.length}`);
if (CONTINUOUS_CASES.length !== 4) throw new Error(`doc57.pets.continuous 应有 4 个 case，实际 ${CONTINUOUS_CASES.length}`);
const isContinuous = (testCase: CaseDef): boolean => testCase.timeline.sampleMode === 'continuous';

/** 浏览器 lane 的输入指纹依赖：Node 通道那批生产依赖 + 真实宿主 / 采集桥 / 浏览器 adapter / 本 spec */
const DEPENDENCIES: readonly string[] = [
  'game-client/src/ui/scene/movement/motionLab.ts',
  'game-client/src/ui/scene/actor/actorGaitRig.ts',
  'game-client/src/ui/scene/actor/animalRig.ts',
  'game-client/src/ui/scene/actor/worldActorNode.ts',
  'game-client/src/renderers/actor/pets.ts',
  'game-client/src/core/scene/movement/actorMotion.ts',
  'game-client/src/core/scene/movement/animalSolver.ts',
  'game-client/src/core/scene/movement/biomechanics.ts',
  'game-client/src/core/scene/actor/petSpecies.ts',
  'game-client/tests/dynamic-visual/adapters/pet.ts',
  'game-client/tests/dynamic-visual/scenarios/doc57Pets.ts',
  'game-client/tests/dynamic-visual/assertions/index.ts',
  'game-client/tests/fakeSvg.ts',
  'game-client/tests/e2e/lab/entry.ts',
  'game-client/tests/e2e/domains/dynamicVisual.ts',
  'game-client/tests/e2e/domains/labPetAdapter.ts',
  SPEC_PATH,
];

// ---------------------------------------------------------------------------
// 按 case 选择 / 分片（60 号 §8.2）
// ---------------------------------------------------------------------------

interface CaseGroup {
  readonly label: string;
  readonly cases: readonly CaseDef[];
}

function buildGroups(): CaseGroup[] {
  const selection = dynamicVisualSelectionFor(SPEC_PATH);
  if (selection) {
    // 分片并集必须正好等于计划：少了、多了、重复都在加载时直接报错，不能悄悄少跑
    assertShardsCoverSelection(ALL_CASES, selection, selection.shards.map((_, index) => index));
    const shardCount = selection.shards.length;
    const requested = process.env.E2E_DYNAMIC_VISUAL_SHARD;
    let indexes = Array.from({ length: shardCount }, (_, index) => index).filter((index) => selection.shards[index]!.length > 0);
    if (requested !== undefined && requested !== '') {
      const index = Number(requested);
      if (!Number.isInteger(index) || index < 0 || index >= shardCount) {
        throw new Error(`E2E_DYNAMIC_VISUAL_SHARD=${requested} is not a valid shard index 0..${shardCount - 1}`);
      }
      if (selection.shards[index]!.length === 0) throw new Error(`E2E_DYNAMIC_VISUAL_SHARD=${requested} is an empty shard of the plan`);
      indexes = [index];
    }
    return indexes.map((index) => ({
      label: `分片 ${index + 1}/${shardCount}`,
      cases: selectShard(ALL_CASES, selection, index),
    }));
  }
  // 不在计划里（单条 spec 诊断运行）：固定相位按物种 × 动作分组（每组四向 4 个 case），连续回放单独一组
  const byGroup = new Map<string, CaseDef[]>();
  for (const testCase of ALL_CASES.filter((c) => !isContinuous(c))) {
    const key = `${testCase.subject.id}.${testCase.actionId}`;
    const list = byGroup.get(key);
    if (list) list.push(testCase);
    else byGroup.set(key, [testCase]);
  }
  const groups = [...byGroup.entries()].map(([label, cases]) => ({ label, cases }));
  const continuous = ALL_CASES.filter(isContinuous);
  if (continuous.length > 0) groups.push({ label: 'continuous', cases: continuous });
  return groups;
}

// ---------------------------------------------------------------------------
// Node 通道对照（同一批 case、同一个生产渲染器、同一套断言）
// ---------------------------------------------------------------------------

const nodeCache = new Map<string, Promise<RunCaseReport>>();

function nodeReport(testCase: CaseDef): Promise<RunCaseReport> {
  let cached = nodeCache.get(testCase.id);
  if (!cached) {
    cached = (async () => {
      const globals = globalThis as Record<string, unknown>;
      const prevDocument = globals.document;
      const prevWindow = globals.window;
      // motionOn()：家长开关没关、系统没要「减少动效」——完整动效矩阵（和 Node unit 测试同一套开关）
      globals.document = { documentElement: { dataset: { motion: 'on' } } };
      globals.window = { matchMedia: () => ({ matches: false }) };
      try {
        return await runDynamicVisualCase(testCase, new PetLabAdapter(), ALL_ASSERTIONS, new AbortController().signal);
      } finally {
        if (prevDocument === undefined) delete globals.document;
        else globals.document = prevDocument;
        if (prevWindow === undefined) delete globals.window;
        else globals.window = prevWindow;
      }
    })();
    nodeCache.set(testCase.id, cached);
  }
  return cached;
}

// ---------------------------------------------------------------------------
// 证据与一致性断言
// ---------------------------------------------------------------------------

/** 每一帧：artifactId 指向本案帧产物、文件在、大小 / sha256 一致、产物帧号 / 时刻 / 渲染提交号与采样一致；每帧都有 ×3 局部放大 */
function expectEveryFrameIsReal(outRoot: string, report: RunCaseReport): void {
  const continuous = report.sampleMode === 'continuous';
  expect(report.frames.length, `${report.caseDef.id}: 采样帧数`).toBeGreaterThan(0);
  if (!continuous) expect(report.frames.length, `${report.caseDef.id}: 固定相位采样帧数`).toBe(PET_FRAMES_PER_CASE);
  const checks = checkFrameArtifacts(outRoot, report);
  const samples = new Map(report.frames.map((f) => [f.frame, f] as const));
  for (const c of checks) {
    const sample = samples.get(c.entry.frame!)!;
    expect(c.entry.kind, `frame ${sample.frame} 的产物种类`).toBe('frame');
    expect(c.entry.tMs, `frame ${sample.frame} 产物上的时刻`).toBe(sample.tMs);
    expect(c.entry.dpr, `frame ${sample.frame} 的设备像素比`).toBe(2);
    expect(sample.renderSeq, `frame ${sample.frame} 必须带渲染提交号`).toBe(c.entry.renderSeq);
    expect(c.sizeOk, `frame ${sample.frame}: ${c.path} 的大小应等于 manifest 里的 ${c.entry.sizeBytes}`).toBe(true);
    expect(c.shaOk, `frame ${sample.frame}: ${c.path} 的 sha256 应等于 manifest 里的 ${c.entry.sha256}`).toBe(true);
    expect(c.bytes.byteLength, `frame ${sample.frame} 不能是空文件`).toBeGreaterThan(1000);
  }
  if (!continuous) {
    // 固定相位：每个相位各是一次渲染提交
    const seqs = report.frames.map((f) => f.renderSeq);
    expect(new Set(seqs).size, `${report.caseDef.id}: 每个相位的 renderSeq 应互不相同`).toBe(seqs.length);
  } else {
    // 连续采样：帧时序逐帧如实记录；相位回绕时累计周期必须递增；采满 3 个完整周期；D12 的关键帧覆盖第 0 帧与每次回绕
    const timing = report.frameTiming;
    expect(timing, `${report.caseDef.id}: 连续采样应有帧时序汇总`).toBeDefined();
    expect(timing!.nominalFrameRate, '连续采样标称帧率').toBe(60);
    expect(timing!.frameIntervalMs, '连续采样帧间隔').toBeCloseTo(1000 / 60, 9);
    expect(timing!.scheduledFrames, '计划帧数').toBe(report.frames.length);
    expect(timing!.recordedFrames, '帧时序汇总的帧数').toBe(report.frames.length);
    expect(timing!.droppedFrames, '掉帧帧号列表 = 每帧 droppedBefore > 0 的帧').toEqual(
      report.frames.filter((f) => (f.timing?.droppedBefore ?? 0) > 0).map((f) => f.frame),
    );
    expect(
      report.frames.reduce((sum, f) => sum + (f.timing?.droppedBefore ?? 0), 0),
      '掉帧总数 = 每帧 droppedBefore 之和',
    ).toBe(timing!.droppedFrameCount);
    expect(new Set(timing!.duplicateFrames).size, '重复帧列表不应有重复帧号').toBe(timing!.duplicateFrames.length);
    expect(Number.isFinite(timing!.effectiveFrameRate) && timing!.effectiveFrameRate! > 0, '实测帧率应为正数').toBe(true);
    let wraps = 0;
    let prev: FrameSample | undefined;
    for (let i = 0; i < report.frames.length; i++) {
      const f = report.frames[i]!;
      expect(f.frame, `frame ${i}: 帧号`).toBe(i);
      expect(f.timing, `frame ${i}: 连续帧必须带帧时序`).toBeDefined();
      expect(f.timing!.scheduledMs, `frame ${i}: 计划时刻`).toBeCloseTo((i * 1000) / 60, 6);
      expect(Number.isFinite(f.timing!.actualMs) && f.timing!.actualMs >= 0, `frame ${i}: 到达时刻应为有限非负数`).toBe(true);
      expect(Number.isInteger(f.timing!.droppedBefore) && f.timing!.droppedBefore >= 0, `frame ${i}: droppedBefore`).toBe(true);
      expect(typeof f.timing!.duplicate, `frame ${i}: duplicate 标记`).toBe('boolean');
      expect(timing!.duplicateFrames.includes(f.frame), `frame ${i}: duplicate 标记与汇总一致`).toBe(f.timing!.duplicate);
      expect(Number.isFinite(f.phase) && f.phase! >= 0 && f.phase! <= 1 + 1e-9, `frame ${i}: 相位在 [0,1]`).toBe(true);
      expect(Number.isFinite(f.cycle) && Number.isInteger(f.cycle), `frame ${i}: 累计周期`).toBe(true);
      if (f.timing!.duplicate) expect(f.renderSeq, `frame ${i}: 重复帧应与上一帧同一 renderSeq`).toBe(prev?.renderSeq);
      if (i === 0) {
        expect(f.cycle, '起始周期').toBe(0);
      } else {
        if (f.phase! < prev!.phase! - 1e-9) {
          wraps += 1;
          expect(f.cycle, `frame ${i}: 相位回绕时累计周期 +1`).toBe((prev!.cycle ?? 0) + 1);
        } else {
          expect(f.cycle, `frame ${i}: 未回绕时周期不变`).toBe(prev!.cycle);
        }
      }
      prev = f;
    }
    expect(report.frames[report.frames.length - 1]!.cycle!, '连续采样须达到 3 个完整周期').toBeGreaterThanOrEqual(3);
    const lastState = report.frames[report.frames.length - 1]!.state;
    const keyFrames = lastState.keyFrames;
    expect(Array.isArray(keyFrames), '连续采样应记录 D12 关键帧').toBe(true);
    const keys = keyFrames as number[];
    expect(keys[0], '关键帧从第 0 帧开始').toBe(0);
    expect(keys.length, '关键帧 = 第 0 帧 + 每次回绕帧').toBe(1 + wraps);
    for (const k of keys) expect(k >= 0 && k < report.frames.length && Number.isInteger(k), `关键帧 ${k} 应是已采集帧`).toBe(true);
  }
  const details = report.artifacts.filter((a) => a.kind === 'frame-detail');
  expect(details.length, '局部放大的件数').toBe(report.frames.length);
  for (const d of details) {
    expect(readFileSync(join(outRoot, report.caseHash, d.path)).byteLength, `局部放大 ${d.path} 的大小`).toBe(d.sizeBytes);
    expect(d.scale, '局部放大倍率').toBe(3);
    expect(d.frame, '局部放大属于哪一帧').toBeDefined();
  }
}

/** 自动检测器全部 PASS 且量到了数；D12 没人看过 = BLOCKED，最终结论不能是 PASS */
function expectVerdicts(report: RunCaseReport): AssertionResult[] {
  const automatic = report.assertions.filter((a) => a.id !== D12);
  expect(automatic.length, `${report.caseDef.id}: 自动检测器的数量`).toBeGreaterThan(0);
  for (const a of automatic) {
    expect(a.id, `${report.caseDef.id}: 不应出现 runner 的事件覆盖检查`).not.toBe('Runner_EventCoverage');
    expect(a.verdict, `${report.caseDef.id}: ${a.id} ${a.reason ?? ''}`).toBe('PASS');
    expect(Number.isFinite(a.actual), `${report.caseDef.id}: ${a.id} 应给出实测值（${a.reason ?? ''}）`).toBe(true);
  }
  expect(report.autoVerdict, `${report.caseDef.id}: 自动层结论`).toBe('PASS');
  const review = assertionOf(report, D12);
  expect(review?.verdict, '没人看过：D12 必须是 BLOCKED').toBe('BLOCKED');
  expect(review?.reason ?? '', 'D12 的原因').toContain('visual review pending');
  expect(report.finalVerdict, '自动 PASS + 视觉审阅未签收不是最终 PASS').toBe('BLOCKED');
  expect(report.blockedReason ?? '', '最终结论的原因').toContain('visual review pending');
  expect(report.review, '不应伪造审阅记录').toBeUndefined();
  return automatic;
}

interface ConsistencyStats {
  readonly maxSvg: number;
  readonly maxWorld: number;
  readonly maxAngleDeg: number;
  readonly assertionDiffs: Readonly<Record<string, number>>;
}

/** Node（假 DOM）与浏览器（真实 DOM）逐帧对照：锚点 / 关节角 / 支撑爪 / 接触事件 / 断言实测值 */
function expectChannelsConsistent(testCase: CaseDef, browser: RunCaseReport, node: RunCaseReport): ConsistencyStats {
  const caseId = testCase.id;
  expect(browser.frames.length, `${caseId}: 浏览器帧数`).toBe(node.frames.length);
  let maxSvg = 0;
  let maxWorld = 0;
  let maxAngleDeg = 0;
  for (let i = 0; i < browser.frames.length; i++) {
    const bf = browser.frames[i]!;
    const nf = node.frames[i]!;
    expect(bf.frame, `${caseId} frame ${i}: 帧号`).toBe(nf.frame);
    expect(bf.phase ?? 0, `${caseId} frame ${i}: 相位`).toBeCloseTo(nf.phase ?? 0, 6);
    const bAnchors = new Map(bf.anchors.map((a) => [a.id, a] as const));
    const nAnchors = new Map(nf.anchors.map((a) => [a.id, a] as const));
    expect([...bAnchors.keys()].sort(), `${caseId} frame ${i}: 锚点集合`).toEqual([...nAnchors.keys()].sort());
    for (const [id, ba] of bAnchors) {
      const na = nAnchors.get(id)!;
      expect(ba.p.space, `${caseId} frame ${i} anchor ${id}: 空间`).toBe(na.p.space);
      const dx = Math.abs(ba.p.x - na.p.x);
      const dy = Math.abs(ba.p.y - na.p.y);
      const d = Math.hypot(dx, dy);
      if (ba.p.space === 'svg') maxSvg = Math.max(maxSvg, d);
      else maxWorld = Math.max(maxWorld, d);
      expect(d, `${caseId} frame ${i} anchor ${id}: 浏览器 (${ba.p.x.toFixed(4)}, ${ba.p.y.toFixed(4)}) 与 Node (${na.p.x.toFixed(4)}, ${na.p.y.toFixed(4)}) 的差`).toBeLessThanOrEqual(ba.p.space === 'svg' ? 0.01 : 0.02);
    }
    const bAngles = (bf.state.angles ?? {}) as Record<string, number>;
    const nAngles = (nf.state.angles ?? {}) as Record<string, number>;
    expect(Object.keys(bAngles).sort(), `${caseId} frame ${i}: 角度键集合`).toEqual(Object.keys(nAngles).sort());
    for (const key of Object.keys(bAngles)) {
      const diff = Math.abs(bAngles[key]! - nAngles[key]!);
      maxAngleDeg = Math.max(maxAngleDeg, diff);
      expect(diff, `${caseId} frame ${i} angle ${key}: 浏览器 ${bAngles[key]} 与 Node ${nAngles[key]} 的差`).toBeLessThanOrEqual(0.05);
    }
    expect(bf.state.groundedFeet ?? null, `${caseId} frame ${i}: groundedFeet`).toEqual(nf.state.groundedFeet ?? null);
    expect(bf.state.grounded ?? null, `${caseId} frame ${i}: grounded`).toEqual(nf.state.grounded ?? null);
    expect(bf.events, `${caseId} frame ${i}: 接触事件`).toEqual(nf.events);
    const bRoot = bf.root;
    const nRoot = nf.root;
    if (bRoot || nRoot) {
      expect(bRoot?.space, `${caseId} frame ${i}: root 空间`).toBe(nRoot?.space);
      expect(Math.hypot((bRoot?.x ?? 0) - (nRoot?.x ?? 0), (bRoot?.y ?? 0) - (nRoot?.y ?? 0)), `${caseId} frame ${i}: root 名义行程`).toBeLessThanOrEqual(0.011);
    }
    for (const key of ['species', 'action', 'gait', 'facing', 'moving', 'swimming', 'contactObservable'] as const) {
      expect(bf.state[key], `${caseId} frame ${i}: state.${key}`).toEqual(nf.state[key]);
    }
    // 实验室步距滑块 step=0.01（motionLab.ts resetControls）：浏览器默认行程是 27.65，Node 通道用 petLegReach 的精确值
    // 27.6473…，round 到滑块格子的差 ≤ 0.01 世界单位；这是同一生产步态的滑块量化，不是测量分歧。实测差记进 metrics。
    const bCycle = Number(bf.state.cycleMs);
    const nCycle = Number(nf.state.cycleMs);
    expect(Math.abs(bCycle - nCycle) / Math.max(1e-9, Math.abs(nCycle)), `${caseId} frame ${i}: cycleMs ${bCycle} vs ${nCycle}`).toBeLessThanOrEqual(0.001);
    expect(Math.abs(Number(bf.state.nominalTravel) - Number(nf.state.nominalTravel)), `${caseId} frame ${i}: nominalTravel`).toBeLessThanOrEqual(0.011);
  }
  expect(maxSvg, `${caseId}: 浏览器与 Node 锚点最大差（svg）`).toBeLessThanOrEqual(0.01);
  expect(maxWorld, `${caseId}: 浏览器与 Node 支撑爪最大差（world）`).toBeLessThanOrEqual(0.02);
  expect(maxAngleDeg, `${caseId}: 浏览器与 Node 关节角最大差（度）`).toBeLessThanOrEqual(0.05);

  const bAutomatic = browser.assertions.filter((a) => a.id !== D12);
  const nAutomatic = node.assertions.filter((a) => a.id !== D12);
  expect(bAutomatic.map((a) => a.id), `${caseId}: 自动断言列表`).toEqual(nAutomatic.map((a) => a.id));
  const assertionDiffs: Record<string, number> = {};
  for (const ba of bAutomatic) {
    const na = nAutomatic.find((a) => a.id === ba.id)!;
    expect(ba.verdict, `${caseId}: ${ba.id} 结论必须等于 Node 通道`).toBe(na.verdict);
    expect(ba.verdict, `${caseId}: ${ba.id} ${ba.reason ?? ''}`).toBe('PASS');
    const bothFinite = Number.isFinite(ba.actual) && Number.isFinite(na.actual);
    expect(bothFinite, `${caseId}: ${ba.id} 两边都应有实测值（browser=${String(ba.actual)}, node=${String(na.actual)}）`).toBe(true);
    const diff = Math.abs((ba.actual ?? 0) - (na.actual ?? 0));
    assertionDiffs[ba.id] = diff;
    const tolerance = ba.unit === 'deg' ? 0.05 : ba.unit === 'world' ? 0.02 : ba.unit === 'svg' ? 0.01 : 0.01;
    expect(diff, `${caseId}: ${ba.id} 实测值（browser ${String(ba.actual)} vs node ${String(na.actual)} ${ba.unit ?? ''}）`).toBeLessThanOrEqual(tolerance);
  }
  return { maxSvg, maxWorld, maxAngleDeg, assertionDiffs };
}

const HEADING: Readonly<Record<string, readonly [number, number]>> = {
  right: [1, 0],
  left: [-1, 0],
  down: [0, 1],
  up: [0, -1],
};

interface ClipTimingRecord {
  readonly clipId: string;
  readonly nominalFps: number;
  readonly frameCount: number;
  readonly dropped?: number;
  readonly frames?: readonly unknown[];
  readonly meta?: { readonly source?: string; readonly timing?: { readonly nominalFps?: number; readonly droppedFrames?: number } };
}

/** 连续 case 的真实录像：1× 与 0.25× 各一段真实 webm（不是把 1× 拉长），帧时序逐帧保留，慢放注明是桥真实录的第二段 */
function expectContinuousClips(outRoot: string, report: RunCaseReport): ClipTimingRecord[] {
  expect(report.sampleMode, `${report.caseDef.id}: 连续采样模式`).toBe('continuous');
  const clips = report.artifacts.filter((a) => a.kind === 'video');
  expect(clips.map((c) => c.speed).sort(), '真实录像：1× 和 0.25× 各一段').toEqual([0.25, 1]);
  for (const c of clips) {
    expect(c.mime, `${c.id} 的容器`).toBe('video/webm');
    expect(c.fps, `${c.id} 的标称帧率`).toBe(60);
    const bytes = readFileSync(join(outRoot, report.caseHash, c.path));
    expect(bytes.byteLength, `${c.id} 的文件大小`).toBe(c.sizeBytes);
    expect([...bytes.subarray(0, 4)], `${c.id} 应是 webm（EBML 头）`).toEqual([0x1a, 0x45, 0xdf, 0xa3]);
    expect(bytes.byteLength, `${c.id} 不能是空文件`).toBeGreaterThan(1024);
  }
  const timings = report.artifacts
    .filter((a) => a.kind === 'frame-timing')
    .map((a) => JSON.parse(readFileSync(join(outRoot, report.caseHash, a.path), 'utf8')) as ClipTimingRecord);
  expect(timings.map((t) => t.clipId).sort(), '每段录像一份帧时序').toEqual(clips.map((a) => a.clipId!).sort());
  const slowId = clips.find((c) => c.speed === 0.25)!.clipId!;
  for (const t of timings) {
    expect(t.nominalFps, `${t.clipId}: 标称帧率如实记录`).toBe(60);
    const slow = t.clipId === slowId;
    expect(t.frameCount, `${t.clipId}: 录像帧时序逐帧保留`).toBeGreaterThan(slow ? 60 : 15);
    if (Array.isArray(t.frames)) expect(t.frames.length, `${t.clipId}: 帧时序条数 = frameCount`).toBe(t.frameCount);
    if (t.meta?.timing) {
      expect(t.meta.timing.nominalFps, `${t.clipId}: meta.timing 标称帧率`).toBe(60);
      expect(Number.isFinite(t.meta.timing.droppedFrames) && t.meta.timing.droppedFrames! >= 0, `${t.clipId}: 真实掉帧如实记录`).toBe(true);
    }
  }
  const slow = timings.find((t) => t.clipId === slowId);
  expect(slow, '慢放那一段的帧时序').toBeDefined();
  expect(String(slow?.meta?.source ?? ''), '慢放的来源要写明是用桥真实录的第二段').toContain('second real recording');
  return timings;
}

/**
 * 连续 Node 通道对照：Node 的固定相位 seek 只在一个周期内重建世界（根 = 步距 × phase）；浏览器连续帧跨周期累计
 * （根 = 步距 × (cycle + phase)）。对照时把第 k 个周期的 Node 样本沿朝向平移 k × Node 周期步距，再交给同一套断言。
 */
async function nodeContinuousSamples(testCase: CaseDef, browser: RunCaseReport): Promise<FrameSample[]> {
  const globals = globalThis as Record<string, unknown>;
  const prevDocument = globals.document;
  const prevWindow = globals.window;
  globals.document = { documentElement: { dataset: { motion: 'on' } } };
  globals.window = { matchMedia: () => ({ matches: false }) };
  const adapter = new PetLabAdapter();
  try {
    await adapter.setup(testCase, new AbortController().signal);
    await adapter.start(testCase.actionId);
    const out: FrameSample[] = [];
    for (const bf of browser.frames) {
      if (bf.phase === undefined) throw new Error(`${testCase.id}: browser frame ${bf.frame} has no phase`);
      // 浏览器实时回放的控制器 state.time / state.energy 一直在累计（animalPose 的尾巴 / 耳朵慢摆读它们）；
      // 固定相位 seek 会把它们重置成 0，所以连续对照先把浏览器观测到的二级时间状态同步进 Node 控制器再 seek 同一相位。
      const st = bf.state as Record<string, unknown>;
      const timeSec = Number(st.secondaryTimeSec);
      const energy = Number(st.secondaryEnergy);
      if (!Number.isFinite(timeSec) || !Number.isFinite(energy)) {
        throw new Error(`${testCase.id} frame ${bf.frame}: browser state missing secondaryTimeSec/secondaryEnergy`);
      }
      adapter.setSecondaryState({ timeSec, energy });
      await adapter.seek!(bf.phase);
      out.push(await adapter.observe());
    }
    return out;
  } finally {
    try {
      await adapter.reset();
    } finally {
      await adapter.dispose();
      if (prevDocument === undefined) delete globals.document;
      else globals.document = prevDocument;
      if (prevWindow === undefined) delete globals.window;
      else globals.window = prevWindow;
    }
  }
}

/** 连续帧的 Node / 浏览器逐帧对照：几何、累计世界行程、接触事件、角度与自动断言实测值 */
async function expectContinuousChannelsConsistent(testCase: CaseDef, browser: RunCaseReport): Promise<ConsistencyStats> {
  const caseId = testCase.id;
  const node = await nodeContinuousSamples(testCase, browser);
  expect(node.length, `${caseId}: Node 对照帧数`).toBe(browser.frames.length);
  const species = testCase.subject.id as PetKind;
  const gait = testCase.actionId === 'run' ? 'run' : 'walk';
  const speed = PET_SPECIES_GAIT[species][gait];
  const [hx, hy] = HEADING[String(testCase.view.facing)]!;
  let maxSvg = 0;
  let maxWorld = 0;
  let maxAngleDeg = 0;
  let maxRootWorld = 0;
  const adjusted: FrameSample[] = [];
  for (let i = 0; i < browser.frames.length; i++) {
    const bf = browser.frames[i]!;
    const nf = node[i]!;
    expect(nf.frame, `${caseId} frame ${i}: 帧号`).toBe(bf.frame);
    expect(nf.phase ?? 0, `${caseId} frame ${i}: 相位`).toBeCloseTo(bf.phase ?? 0, 6);
    const cycle = bf.cycle ?? 0;
    const nodeDistance = (Number(nf.state.cycleMs) * speed) / 1000;
    const shiftX = hx * cycle * nodeDistance;
    const shiftY = hy * cycle * nodeDistance;
    const bRoot = bf.root;
    const nRoot = nf.root;
    expect(bRoot?.space, `${caseId} frame ${i}: root 空间`).toBe(nRoot?.space);
    expect(bRoot && nRoot, `${caseId} frame ${i}: 两边都应有 root`).toBeTruthy();
    const dRoot = Math.hypot((bRoot?.x ?? 0) - ((nRoot?.x ?? 0) + shiftX), (bRoot?.y ?? 0) - ((nRoot?.y ?? 0) + shiftY));
    maxRootWorld = Math.max(maxRootWorld, dRoot);
    expect(dRoot, `${caseId} frame ${i}: root 累计名义行程`).toBeLessThanOrEqual(0.011 * (cycle + 1));

    const bAnchors = new Map(bf.anchors.map((a) => [a.id, a] as const));
    const nAnchors = new Map(nf.anchors.map((a) => [a.id, a] as const));
    expect([...bAnchors.keys()].sort(), `${caseId} frame ${i}: 锚点集合`).toEqual([...nAnchors.keys()].sort());
    for (const [id, ba] of bAnchors) {
      const na = nAnchors.get(id)!;
      expect(ba.p.space, `${caseId} frame ${i} anchor ${id}: 空间`).toBe(na.p.space);
      let d: number;
      if (ba.p.space === 'world') {
        // 世界锚点的相对根位置与周期无关；累计根的平移已单独核对
        d = Math.hypot(ba.p.x - bRoot!.x - (na.p.x - nRoot!.x), ba.p.y - bRoot!.y - (na.p.y - nRoot!.y));
        maxWorld = Math.max(maxWorld, d);
        expect(d, `${caseId} frame ${i} anchor ${id}: 浏览器与世界相对根的 Node 坐标差`).toBeLessThanOrEqual(0.02);
      } else {
        d = Math.hypot(ba.p.x - na.p.x, ba.p.y - na.p.y);
        maxSvg = Math.max(maxSvg, d);
        expect(d, `${caseId} frame ${i} anchor ${id}: 浏览器与 Node 的 svg 坐标差`).toBeLessThanOrEqual(0.01);
      }
    }
    const bAngles = (bf.state.angles ?? {}) as Record<string, number>;
    const nAngles = (nf.state.angles ?? {}) as Record<string, number>;
    expect(Object.keys(bAngles).sort(), `${caseId} frame ${i}: 角度键集合`).toEqual(Object.keys(nAngles).sort());
    for (const key of Object.keys(bAngles)) {
      const diff = Math.abs(bAngles[key]! - nAngles[key]!);
      maxAngleDeg = Math.max(maxAngleDeg, diff);
      expect(diff, `${caseId} frame ${i} angle ${key}: 浏览器与 Node 的差`).toBeLessThanOrEqual(0.05);
    }
    expect(bf.state.groundedFeet ?? null, `${caseId} frame ${i}: groundedFeet`).toEqual(nf.state.groundedFeet ?? null);
    expect(bf.state.grounded ?? null, `${caseId} frame ${i}: grounded`).toEqual(nf.state.grounded ?? null);
    expect(bf.events, `${caseId} frame ${i}: 接触事件`).toEqual(nf.events);
    for (const key of ['species', 'action', 'gait', 'facing', 'moving', 'swimming', 'contactObservable'] as const) {
      expect(bf.state[key], `${caseId} frame ${i}: state.${key}`).toEqual(nf.state[key]);
    }
    expect(Number.isFinite(Number(bf.state.secondaryTimeSec)), `${caseId} frame ${i}: 浏览器二级时间`).toBe(true);
    expect(Number.isFinite(Number(bf.state.secondaryEnergy)), `${caseId} frame ${i}: 浏览器二级能量`).toBe(true);
    expect(Math.abs(Number(bf.state.secondaryTimeSec) - Number(nf.state.secondaryTimeSec)), `${caseId} frame ${i}: 二级时间 time`).toBeLessThanOrEqual(1e-6);
    expect(Math.abs(Number(bf.state.secondaryEnergy) - Number(nf.state.secondaryEnergy)), `${caseId} frame ${i}: 二级能量 energy`).toBeLessThanOrEqual(1e-6);
    const bCycle = Number(bf.state.cycleMs);
    const nCycle = Number(nf.state.cycleMs);
    expect(Math.abs(bCycle - nCycle) / Math.max(1e-9, Math.abs(nCycle)), `${caseId} frame ${i}: cycleMs ${bCycle} vs ${nCycle}`).toBeLessThanOrEqual(0.001);
    const bInCycle = Number(bf.state.inCycleMs);
    const nInCycle = Number(nf.state.inCycleMs);
    expect(Math.abs(bInCycle - nInCycle) / Math.max(1e-9, Math.abs(nInCycle)), `${caseId} frame ${i}: inCycleMs`).toBeLessThanOrEqual(0.001);
    expect(
      Math.abs(Number(bf.state.nominalTravel) - (Number(nf.state.nominalTravel) + cycle * nodeDistance)),
      `${caseId} frame ${i}: 累计 nominalTravel`,
    ).toBeLessThanOrEqual(0.011 * (cycle + 1));

    const adjustedAnchors = nf.anchors.map((a) =>
      a.p.space === 'world' ? { ...a, p: { ...a.p, x: a.p.x + shiftX, y: a.p.y + shiftY } } : a,
    );
    adjusted.push({
      ...nf,
      frame: bf.frame,
      phase: bf.phase,
      cycle: bf.cycle,
      tMs: bf.tMs,
      ...(bf.timing ? { timing: bf.timing } : {}),
      ...(nf.root ? { root: { ...nf.root, x: nf.root.x + shiftX, y: nf.root.y + shiftY } } : {}),
      anchors: adjustedAnchors,
    });
  }
  expect(maxSvg, `${caseId}: 浏览器与 Node 锚点最大差（svg）`).toBeLessThanOrEqual(0.01);
  expect(maxWorld, `${caseId}: 浏览器与 Node 支撑爪相对根最大差（world）`).toBeLessThanOrEqual(0.02);
  expect(maxAngleDeg, `${caseId}: 浏览器与 Node 关节角最大差（度）`).toBeLessThanOrEqual(0.05);
  expect(maxRootWorld, `${caseId}: 浏览器与 Node 累计 root 最大差`).toBeLessThanOrEqual(0.011 * 4);

  const bAutomatic = browser.assertions.filter((a) => a.id !== D12);
  expect(bAutomatic.length, `${caseId}: 自动检测器数量`).toBeGreaterThan(0);
  const assertionDiffs: Record<string, number> = {};
  for (const ba of bAutomatic) {
    const fn = ALL_ASSERTIONS.get(ba.id);
    expect(fn, `${caseId}: 注册表应包含 ${ba.id}`).toBeDefined();
    const na = fn!({ testCase, samples: adjusted, artifacts: browser.artifacts });
    expect(na.verdict, `${caseId}: ${ba.id} Node 结论必须等于浏览器（Node: ${na.reason ?? '无'}）`).toBe(ba.verdict);
    expect(ba.verdict, `${caseId}: ${ba.id} ${ba.reason ?? ''}`).toBe('PASS');
    const bothFinite = Number.isFinite(ba.actual) && Number.isFinite(na.actual);
    expect(bothFinite, `${caseId}: ${ba.id} 两边都应有实测值（browser=${String(ba.actual)}, node=${String(na.actual)}）`).toBe(true);
    const diff = Math.abs((ba.actual ?? 0) - (na.actual ?? 0));
    assertionDiffs[ba.id] = diff;
    const tolerance = ba.unit === 'deg' ? 0.05 : ba.unit === 'world' ? 0.02 : ba.unit === 'svg' ? 0.01 : 0.01;
    expect(diff, `${caseId}: ${ba.id} 实测值（browser ${String(ba.actual)} vs node ${String(na.actual)} ${ba.unit ?? ''}）`).toBeLessThanOrEqual(tolerance);
  }
  return { maxSvg, maxWorld, maxAngleDeg, assertionDiffs };
}

function expectReportHtml(result: VisualRunResult, reports: readonly RunCaseReport[]): void {
  const html = readFileSync(result.htmlPath, 'utf8');
  for (const report of reports) {
    for (const a of report.artifacts.filter((x) => x.kind === 'frame')) {
      expect(html.includes(`${report.caseHash}/${a.path}`), `报告应按相对路径引用 ${report.caseHash}/${a.path}`).toBe(true);
    }
    expect(html.includes(report.caseDef.id), `报告应列出 case ${report.caseDef.id}`).toBe(true);
  }
  const refs = [...html.matchAll(/\b(?:src|href|poster)\s*=\s*"([^"]*)"/g)].map((m) => m[1]!);
  expect(refs.length, '报告应有资源引用').toBeGreaterThan(0);
  const absolute = refs.filter((r) => /^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(r) || r.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(r));
  expect(absolute, '报告的资源引用必须都是相对路径').toEqual([]);
  expect(result.problems, '报告视图不应发现原始产物和 manifest 对不上').toEqual([]);
  expect(result.registered, '派生产物应已登记进 manifest').toBe(true);
  for (const report of reports) {
    const view = result.views.find((v) => v.report.caseHash === report.caseHash)!;
    expect(view.sheets.length, `${report.caseDef.id}: 联系表页数`).toBeGreaterThan(0);
    expect(existsSync(join(result.outRoot, view.sheets[0]!.file)), '联系表文件应存在').toBe(true);
    for (const frame of view.frames) expect(frame.image, `${report.caseDef.id}: 第 ${frame.frame} 帧的原图应可读`).not.toBeNull();
  }
  for (const name of ['manifest.json', 'metrics.json', 'summary.json', 'index.html']) expect(existsSync(join(result.outRoot, name)), `${name} 应存在`).toBe(true);
}

interface CaseRow {
  caseId: string;
  caseHash: string;
  species: string;
  action: string;
  facing: string;
  sampleMode: string;
  frames: number;
  cycles: number | null;
  clips: Array<{ clipId: string; speed: number; sizeBytes: number; fps?: number }>;
  verdicts: Record<string, string>;
  d05Actual: number | null;
  d14Actual: number | null;
  d15Actual: number | null;
  maxSvgDiff: number;
  maxWorldDiff: number;
  maxAngleDiff: number;
  assertionDiffs: Record<string, number>;
}

async function runPetGroup(page: Page, testInfo: TestInfo, group: CaseGroup): Promise<void> {
  const bridge: LabBridge = await openLab(page);
  const run = await VisualRun.open(page, { testInfo, inputFingerprint: await visualInputFingerprint(DEPENDENCIES, repoRootOf()) });
  // 连续回放每帧只放行 40ms 真实回放（×0.25 = 10ms 运动 + 求值往返）：相位间隙约 0.04–0.08 周期，
  // 让 D07 的 60°（同一基线连续规格的阈值）量的是真实采样而不是稀疏采样跳变；固定相位不受它影响。
  const adapter = new LabPetPageAdapter({ bridge, playbackWindowMs: 40 });
  const started = Date.now();
  const reports: RunCaseReport[] = [];
  for (const testCase of group.cases) {
    const report = await run.runCase(testCase, adapter);
    if (isContinuous(testCase)) {
      expect(report.sampleMode, `${testCase.id}: 采样模式`).toBe('continuous');
      expect(report.frames.length, `${testCase.id}: 连续采样帧数（阻塞原因：${report.blockedReason ?? '无'}）`).toBeGreaterThan(1);
    } else {
      expect(report.frames.length, `${testCase.id}: 采样帧数（阻塞原因：${report.blockedReason ?? '无'}）`).toBe(PET_FRAMES_PER_CASE);
    }
    reports.push(report);
  }
  const result = await run.finish({ testInfo });
  const rows: CaseRow[] = [];
  for (const report of reports) {
    const testCase = report.caseDef;
    expectEveryFrameIsReal(result.outRoot, report);
    const automatic = expectVerdicts(report);
    const continuous = report.sampleMode === 'continuous';
    const stats = continuous
      ? await expectContinuousChannelsConsistent(testCase, report)
      : expectChannelsConsistent(testCase, report, await nodeReport(testCase));
    const clips = continuous
      ? (() => {
          expectContinuousClips(result.outRoot, report);
          return report.artifacts
            .filter((a) => a.kind === 'video')
            .map((a) => ({ clipId: a.clipId ?? a.id, speed: a.speed ?? Number.NaN, sizeBytes: a.sizeBytes, ...(a.fps !== undefined ? { fps: a.fps } : {}) }));
        })()
      : [];
    const verdicts: Record<string, string> = {};
    for (const a of report.assertions) verdicts[a.id] = a.verdict;
    rows.push({
      caseId: testCase.id,
      caseHash: report.caseHash,
      species: String(testCase.subject.id),
      action: testCase.actionId,
      facing: String(testCase.view.facing),
      sampleMode: report.sampleMode ?? 'unknown',
      frames: report.frames.length,
      cycles: continuous ? (report.frames[report.frames.length - 1]?.cycle ?? null) : null,
      clips,
      verdicts,
      d05Actual: automatic.find((a) => a.id === 'D05_GroundContactCheck')?.actual ?? null,
      d14Actual: automatic.find((a) => a.id === 'D14_CoordinationCheck')?.actual ?? null,
      d15Actual: automatic.find((a) => a.id === 'D15_SupportWindowsCheck')?.actual ?? null,
      maxSvgDiff: stats.maxSvg,
      maxWorldDiff: stats.maxWorld,
      maxAngleDiff: stats.maxAngleDeg,
      assertionDiffs: stats.assertionDiffs,
    });
  }
  expectReportHtml(result, reports);
  const scenario = group.cases.every(isContinuous)
    ? PET_CONTINUOUS_SCENARIO_ID
    : group.cases.every((c) => !isContinuous(c))
      ? PET_EXTENDED_SCENARIO_ID
      : 'mixed';
  await testInfo.attach(`${group.label} pet browser metrics`, {
    body: Buffer.from(JSON.stringify({ scenario, cases: rows }, null, 2)),
    contentType: 'application/json',
  });
  const bytes = reports.reduce((sum, r) => sum + r.artifacts.reduce((s, a) => s + a.sizeBytes, 0), 0);
  const lines = rows.map(
    (r) =>
      `${r.caseId}: ${r.sampleMode === 'continuous' ? `continuous ${r.frames} frames / ${String(r.cycles)} cycles / clips ${r.clips.map((c) => `${c.clipId}@${c.speed}x ${c.sizeBytes}B`).join('+')} · ` : ''}` +
      `${r.verdicts['D05_GroundContactCheck'] ? `D05 ${r.verdicts['D05_GroundContactCheck']} ${String(r.d05Actual)} · ` : ''}` +
      `${r.verdicts['D14_CoordinationCheck'] ? `D14 ${r.verdicts['D14_CoordinationCheck']} ${String(r.d14Actual)} · ` : ''}` +
      `${r.verdicts['D15_SupportWindowsCheck'] ? `D15 ${r.verdicts['D15_SupportWindowsCheck']} ${String(r.d15Actual)} · ` : ''}` +
      `diff svg ${r.maxSvgDiff.toExponential(1)} world ${r.maxWorldDiff.toExponential(1)} angle ${r.maxAngleDiff.toExponential(1)}°`,
  );
  console.log(
    `[pet-browser] ${group.label}: ${rows.length} case(s), ${rows.reduce((s, r) => s + r.frames, 0)} frames, ${Date.now() - started} ms, ${(bytes / 1024 / 1024).toFixed(1)} MiB, report ${result.htmlPath}\n[pet-browser]   ${lines.join('\n[pet-browser]   ')}`,
  );
}

const GROUPS = buildGroups();

test.describe('57 号宠物扩展矩阵（浏览器通道）：固定相位 36 案 + 真实连续回放 4 案 + D01/D05/D06/D07/D08/D14/D15 + Node 一致性', () => {
  for (const group of GROUPS) {
    test(`${group.label}：${group.cases.map((c) => `${String(c.subject.id)}.${c.actionId}.${String(c.view.facing)}`).join(', ')} @motion-lab`, async ({ page }, testInfo) => {
      await runPetGroup(page, testInfo, group);
    });
  }
});
