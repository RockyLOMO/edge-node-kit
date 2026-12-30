import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { Plan74SceneAdapter } from '../../dynamic-visual/adapters/plan74Actions.js';
import {
  PLAN74_ACTIONS_DEPENDENCIES as DEPS,
  PLAN74_ACTIONS_SCENARIO,
  PLAN74_ACTIONS_SPEC,
} from '../../dynamic-visual/scenarios/doc74Actions.js';
import { testWithClock } from '../clock/fixture';
import { expect } from '../helpers';
import { VisualRun, checkFrameArtifacts, dynamicVisualSelectionFor, repoRootOf, selectShard, visualInputFingerprint } from '../domains/dynamicVisual';
import { autoVerdictProblems } from '../domains/dynamicVisualVerdict';

// 帧间隔预算是 60 号采样窗口本身；retain-on-failure 的 CDP screencast 会扰动页面渲染节拍，按同类采集 spec 先例关 trace。
const testAt1030 = testWithClock('10:30');
const testAt1410 = testWithClock('14:10');
const testAt1143 = testWithClock('11:43');
const testAt0959 = testWithClock('09:59');

testAt1030.use({ trace: 'off' });
testAt1410.use({ trace: 'off' });
testAt1143.use({ trace: 'off' });
testAt0959.use({ trace: 'off' });

function clockTestFor(actionId: string) {
  if (actionId === 'nod_holding') return testAt1410;
  if (actionId === 'stock_place') return testAt1143;
  if (actionId === 'fitting_cycle') return testAt0959;
  return testAt1030;
}

const runnerSelection = dynamicVisualSelectionFor(PLAN74_ACTIONS_SPEC);
const requestedShard = process.env.E2E_DYNAMIC_VISUAL_SHARD;
const selectedCases = runnerSelection
  ? requestedShard !== undefined && requestedShard !== ''
    ? selectShard(PLAN74_ACTIONS_SCENARIO.cases, runnerSelection, Number(requestedShard))
    : runnerSelection.shards.flatMap((_shard, index) => selectShard(PLAN74_ACTIONS_SCENARIO.cases, runnerSelection, index))
  : PLAN74_ACTIONS_SCENARIO.cases;

for (const testCase of selectedCases) {
  const t = clockTestFor(testCase.actionId);
  t(`74 号 T09 动作完整周期连续采集 ${testCase.id} @town @dynamic-visual`, async ({ page, baseURL }, info) => {
    t.setTimeout(scaledTimeout('TEST_TOTAL', 1_200_000));
    const stepDtMs = Number(testCase.parameters.stepDtMs) || 1000 / 30;
    const run = await VisualRun.open(page, {
      testInfo: info,
      inputFingerprint: await visualInputFingerprint(DEPS, repoRootOf()),
    });
    const adapter = new Plan74SceneAdapter(page, baseURL ?? undefined);
    const report = await run.runCase(testCase, adapter, {
      stepDtMs,
      timeoutMs: scaledTimeout('TEST_TOTAL', 900_000),
    });
    const evidence = await run.finish({ testInfo: info });

    // 自动断言全过；D12 未签收前必须是 BLOCKED（与 60 号采集 spec 同一口径），签收由 visual:review 单独登记。
    expect(autoVerdictProblems(report), JSON.stringify(report.assertions.map((a) => [a.id, a.verdict, a.reason ?? '']))).toEqual([]);
    expect(report.sampleMode).toBe('continuous');
    expect(report.frames.length).toBeGreaterThanOrEqual(Math.max(60, testCase.timeline.minFrames));

    const videoSpeeds = [...new Set(report.artifacts.filter((a) => a.kind === 'video').map((a) => Number(a.speed)))]
      .sort((a, b) => a - b);
    expect(videoSpeeds).toEqual([0.25, 1]);

    const observedFrames = new Set(report.frames.map((f) => f.frame));
    const lastState = report.frames[report.frames.length - 1]?.state ?? {};
    const keyFrames = (lastState.keyFrames ?? []) as number[];
    expect(keyFrames.length).toBeGreaterThan(0);
    expect(keyFrames.every((k) => observedFrames.has(k))).toBe(true);
    expect(checkFrameArtifacts(evidence.outRoot, report).every((f) => f.sizeOk && f.shaOk)).toBe(true);

    // 动作自身的真实 DOM 终态核验（不只靠事件字符串）：
    if (testCase.actionId === 'nod_holding') {
      // 双手持物：每一段采样帧上主角都真实持着伞（开伞或收伞状态之一），不是空着手点头。
      expect(report.frames.every((f) => Boolean(f.state.umbrellaOpen || f.state.umbrellaFolded))).toBe(true);
      expect(Math.max(...report.frames.map((f) => Number(f.state.headShiftPx) || 0))).toBeGreaterThanOrEqual(4);
    }
    if (testCase.actionId === 'auto_door') {
      expect(Math.max(...report.frames.map((f) => Number(f.state.doorOpenPct) || 0))).toBeGreaterThanOrEqual(85);
    }
    if (testCase.actionId === 'stock_place') {
      expect(report.frames.some((f) => Number(f.state.boxCount) === 0 && Number(f.state.stockNow) > 0)).toBe(true);
    }
    if (testCase.actionId === 'fitting_cycle') {
      expect(report.frames.some((f) => f.state.fittingLight === 'busy')).toBe(true);
    }
    if (testCase.actionId === 'bus_board') {
      expect(report.frames.some((f) => f.state.rideState === 'aboard')).toBe(true);
      expect(report.frames.some((f) => f.state.rideState === 'none')).toBe(true);
    }
  });
}
