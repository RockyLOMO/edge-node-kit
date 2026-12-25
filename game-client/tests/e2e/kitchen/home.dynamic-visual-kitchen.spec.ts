import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { KITCHEN_HANDS_DEPENDENCIES, KITCHEN_CASES, KITCHEN_HANDS_SPEC } from '../../dynamic-visual/scenarios/doc66KitchenHands';
import { LiveKitchenHands } from '../../dynamic-visual/adapters/kitchenHands';
import { expect, test } from '../helpers';
import { VisualRun, checkFrameArtifacts, dynamicVisualSelectionFor, repoRootOf, selectShard, visualInputFingerprint } from '../domains/dynamicVisual';
import { autoVerdictProblems } from '../domains/dynamicVisualVerdict';

const runnerSelection = dynamicVisualSelectionFor(KITCHEN_HANDS_SPEC);
const requested = process.env.E2E_DYNAMIC_VISUAL_SHARD;
const cases = runnerSelection
  ? requested !== undefined && requested !== ''
    ? selectShard(KITCHEN_CASES, runnerSelection, Number(requested))
    : runnerSelection.shards.flatMap((_shard, index) => selectShard(KITCHEN_CASES, runnerSelection, index))
  : KITCHEN_CASES;
for (const scenario of cases) {
  test(`厨房接触逐帧 ${scenario.id} @home`, async ({ page }, info) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 360_000));
    const run = await VisualRun.open(page, { testInfo: info,
      inputFingerprint: await visualInputFingerprint(KITCHEN_HANDS_DEPENDENCIES, repoRootOf()) });
    const report = await run.runCase(scenario, new LiveKitchenHands(page), { timeoutMs: scaledTimeout('TEST_TOTAL', 320_000) });
    const evidence = await run.finish({ testInfo: info });
    // 自动层全过；D12（视觉审阅）没人看过就是 BLOCKED，签收由 visual:review 单独登记（口径见 dynamicVisualVerdict）
    // 断言本身仍是 problems 深等于 []；自定义消息优先带原始失败原因（TestHub 摘要只留 Error 行与前几条匹配行）。
    const problems = autoVerdictProblems(report);
    const primary = problems.find(p => !/D12|没人看过|视觉审阅未签收|自动 PASS|最终结论|自动层结论/.test(p))
      ?? problems.find(p => p.includes('自动层结论'))
      ?? problems[0]
      ?? '';
    expect(problems, `${primary}（共 ${problems.length} 条）`.replace(/\s+/g, ' ').slice(0, 180)).toEqual([]);
    const held = report.frames.filter(frame => frame.state.held);
    expect(held.length).toBeGreaterThan(scenario.actionId === 'fridge' ? 6 : 10);
    expect(report.frames.at(-1)?.state.complete).toBe(true);

    // workbench 的 crack 前两次敲击单手持蛋，进度到 0.4 后双手掰壳。两段都必须实际采到。
    const splitAt = 0.4;
    if (scenario.actionId === 'crack') {
      expect(held.some(({ state }) => Number(state.progress) < splitAt)).toBe(true);
      expect(held.some(({ state }) => Number(state.progress) >= splitAt)).toBe(true);
    }
    for (const { state } of held) {
      const single = scenario.actionId === 'fridge' || (scenario.actionId === 'crack' && Number(state.progress) < splitAt);
      expect(state.visible).toBe(single ? 1 : 2);
      expect(state.gap).not.toBeNull();
      expect(Number(state.gap)).toBeLessThanOrEqual(3);
      expect(state.covers).toBe(true);
      expect(state.glove).toBe(String(scenario.parameters.costume === 'gloved'));
      expect(state.sleeve).toBe(scenario.parameters.costume === 'short' ? 'short' : 'long');
      for (const arm of state.armMetrics as { legal: boolean; minWidthRatio: number; gap: number }[]) {
        expect(arm.legal).toBe(true);
        expect(arm.minWidthRatio).toBeGreaterThanOrEqual(.8);
        expect(arm.gap).toBeLessThanOrEqual(1);
      }
      const expectedHand = (state.anchors as { id: string; x: number; y: number }[]).find(point => point.id === scenario.parameters.side);
      const grip = state.grip as { x: number; y: number };
      expect(expectedHand).toBeDefined();
      expect(Math.hypot(expectedHand!.x-grip.x, expectedHand!.y-grip.y)).toBeLessThanOrEqual(3);
    }
    expect(new Set(report.frames.map(frame => JSON.stringify(frame.state.material))).size).toBeGreaterThan(1);
    const images = checkFrameArtifacts(evidence.outRoot, report);
    expect(images).toHaveLength(report.frames.length);
    expect(images.every(frame => frame.sizeOk && frame.shaOk)).toBe(true);
    // Unique names alone would let a duplicated still image pass as a gesture.
    const holding = new Set(held.map(frame => frame.artifactId));
    const hashes = images.filter(frame => holding.has(frame.entry.id)).map(frame => frame.entry.sha256);
    expect(new Set(hashes).size).toBeGreaterThan(3);
  });
}

