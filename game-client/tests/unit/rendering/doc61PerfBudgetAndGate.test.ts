/**
 * 61 号 §8（U11–U13）：性能预算相对判定、噪声拒绝、影响选择矩阵与证据完整性守卫。
 */
import { describe, expect, it } from 'vitest';
import {
  ABSOLUTE_BUDGET_60HZ,
  comparePerfPair,
  evaluateAbsoluteBudget,
  MIN_PERF_ROUNDS,
  REQUIRED_PERF_METRICS,
  selectPerfCasesForPaths,
  SMOKE_CASES,
} from '../../../../tools/perf/budget.mjs';

const env = { machine: 'Youfan-PC', browserVersion: '159.0.8154.58', viewport: '1180x820' };
const baseSample = {
  head: 'base123',
  env,
  inputHash: 'abc',
  samplesValid: true,
  truncated: false,
  diagnosticOnly: false,
  avgFps: 59.5,
  avgFpsRounds: [59.2, 59.5, 59.8],
  low1Fps: 48,
  rawP95Ms: 16.8,
  rawP99Ms: 17.5,
  scriptP95Ms: 1.4,
  flushP95Ms: 0.6,
  mountMs: 650,
  slow50Pct: 0.1,
  slow100Pct: 0,
  slow250Count: 0,
  cases: { P03: true, P04: true },
};

describe('Plan 61 M5: 性能门禁判定与影响选择 (U11–U13)', () => {
  it('U11: 同机基线/候选退化阈值边界与噪声 CV>10% 判定准确', () => {
    // 无退化通过
    expect(comparePerfPair({ baseline: baseSample, candidate: { ...baseSample, head: 'cand1' } }).status).toBe('passed');

    // FPS 下降 >=5% 且 >=3fps 阻断
    const fpsReg = comparePerfPair({
      baseline: baseSample,
      candidate: { ...baseSample, head: 'cand2', avgFps: 55.0, avgFpsRounds: [54.9, 55.0, 55.1] },
    });
    expect(fpsReg.status).toBe('failed');
    expect(fpsReg.problems[0]).toMatch(/avgFps/);

    // raw P95 增长 >=15% 且 >=1ms 阻断
    const p95Reg = comparePerfPair({
      baseline: baseSample,
      candidate: { ...baseSample, head: 'cand3', rawP95Ms: 20.5 },
    });
    expect(p95Reg.status).toBe('failed');
    expect(p95Reg.problems[0]).toMatch(/rawP95Ms/);

    // 严重噪声 CV > 10% 判 INCONCLUSIVE
    const noisy = comparePerfPair({
      baseline: baseSample,
      candidate: { ...baseSample, head: 'cand4', avgFpsRounds: [40, 60, 50] },
    });
    expect(noisy.status).toBe('inconclusive');

    // 异机不可合成比较
    const diffMachine = comparePerfPair({
      baseline: baseSample,
      candidate: { ...baseSample, env: { ...env, machine: 'Other-PC' } },
    });
    expect(diffMachine.status).toBe('blocked');
  });

  it('U12: §7.1 路径影响选择矩阵完整覆盖数据/SVG/碰撞/天气/公共运行时/未知路径/纯文档', () => {
    // 纯文档不触发
    expect(selectPerfCasesForPaths(['docs/61-foo.md', 'README.md']).triggered).toBe(false);
    // 服饰/角色
    expect(selectPerfCasesForPaths(['game-client/src/renderers/actor/clothingArt.ts']).cases).toContain('P12');
    // 公共运行时触发四域 smoke + 生命周期 + Debug
    const core = selectPerfCasesForPaths(['game-client/src/ui/scene/rendering/sceneRenderer.ts']).cases;
    for (const id of [...SMOKE_CASES, 'P16', 'P17', 'P18']) expect(core).toContain(id);
    // 碰撞/导航
    expect(selectPerfCasesForPaths(['game-client/src/core/scene/navigation/collision.ts']).cases).toContain('P08');
    // 小镇
    expect(selectPerfCasesForPaths(['game-client/src/scenes/town/town.ts']).cases).toContain('P09');
    // 天气/室外环境
    expect(selectPerfCasesForPaths(['game-client/src/core/scene/weather/outdoorVisual.ts']).cases).toContain('P11');
    // 未知生产路径保守选择
    expect(selectPerfCasesForPaths(['game-client/src/experimental/newWidget.ts']).cases).toContain('P07');
  });

  it('U13: 漏 case、损坏哈希、过期 HEAD、截断录制与隔离 run 全部拒绝通过', () => {
    expect(
      comparePerfPair({
        baseline: baseSample,
        candidate: { ...baseSample, cases: { P03: true } },
        requiredCases: ['P03', 'P04'],
      }).status,
    ).toBe('blocked');

    expect(
      comparePerfPair({
        baseline: baseSample,
        candidate: { ...baseSample, samplesValid: false },
      }).status,
    ).toBe('blocked');

    expect(
      comparePerfPair({
        baseline: baseSample,
        candidate: { ...baseSample, head: 'old-head' },
        expectedHead: 'new-head',
      }).status,
    ).toBe('blocked');

    expect(
      comparePerfPair({
        baseline: baseSample,
        candidate: { ...baseSample, truncated: true },
      }).status,
    ).toBe('blocked');

    expect(
      comparePerfPair({
        baseline: baseSample,
        candidate: { ...baseSample, diagnosticOnly: true },
      }).status,
    ).toBe('blocked');

    // 缺失必要证据字段（env / inputHash / samplesValid / head）或非法样本全部阻断
    expect(comparePerfPair({ baseline: { ...baseSample, env: {} }, candidate: { ...baseSample, env: {} } }).status).toBe('blocked');
    expect(comparePerfPair({ baseline: { ...baseSample, inputHash: undefined }, candidate: { ...baseSample, inputHash: undefined } }).status).toBe('blocked');
    expect(comparePerfPair({ baseline: baseSample, candidate: { ...baseSample, samplesValid: undefined } }).status).toBe('blocked');
    expect(comparePerfPair({ baseline: { ...baseSample, head: '' }, candidate: baseSample }).status).toBe('blocked');
    expect(comparePerfPair({ baseline: baseSample, candidate: { ...baseSample, avgFpsRounds: [59, Number.NaN, 60] } }).status).toBe('blocked');
    expect(comparePerfPair({ baseline: baseSample, candidate: { ...baseSample, avgFpsRounds: [] } }).status).toBe('blocked');
    expect(comparePerfPair({ baseline: baseSample, candidate: { ...baseSample, rawP95Ms: -1 } }).status).toBe('blocked');
    expect(comparePerfPair({ baseline: baseSample, candidate: { ...baseSample, slow250Count: 0.5 } }).status).toBe('blocked');
    expect(comparePerfPair({ baseline: baseSample, candidate: { ...baseSample, low1Fps: 0 } }).status).toBe('blocked');
    expect(comparePerfPair({ baseline: baseSample, candidate: { ...baseSample, cases: { P03: true, P04: false } }, requiredCases: ['P03', 'P04'] }).status).toBe('blocked');

    // 采样轮数不足（少于 3 轮或只给标量 avgFps）全部阻断
    expect(MIN_PERF_ROUNDS).toBe(3);
    expect(comparePerfPair({ baseline: baseSample, candidate: { ...baseSample, avgFpsRounds: [59.5] } }).status).toBe('blocked');
    expect(comparePerfPair({ baseline: baseSample, candidate: { ...baseSample, avgFpsRounds: [59.2, 59.5] } }).status).toBe('blocked');
    expect(comparePerfPair({ baseline: baseSample, candidate: { ...baseSample, avgFpsRounds: undefined } }).status).toBe('blocked');
    expect(evaluateAbsoluteBudget({ ...baseSample, avgFpsRounds: [59.2, 59.5] }).status).toBe('blocked');
    expect(evaluateAbsoluteBudget({ ...baseSample, avgFpsRounds: undefined }).status).toBe('blocked');

    // 缺失任一必要性能指标不得通过
    for (const metric of REQUIRED_PERF_METRICS) {
      const missingCand = { ...baseSample, [metric]: undefined };
      expect(comparePerfPair({ baseline: baseSample, candidate: missingCand }).status, `comparePerfPair missing ${metric}`).toBe('blocked');
      expect(evaluateAbsoluteBudget(missingCand).status, `evaluateAbsoluteBudget missing ${metric}`).toBe('blocked');
    }
  });

  it('U14: 绝对 60Hz 预算校验与 enforceAbsoluteBudget 生效', () => {
    expect(ABSOLUTE_BUDGET_60HZ.minAvgFps).toBe(58);
    expect(evaluateAbsoluteBudget(baseSample).status).toBe('passed');
    const badAbs = evaluateAbsoluteBudget({ ...baseSample, avgFpsRounds: [56, 56, 56], rawP95Ms: 22, slow250Count: 1 });
    expect(badAbs.status).toBe('failed');
    expect(badAbs.problems.join(' ')).toMatch(/avgFps/);
    expect(badAbs.problems.join(' ')).toMatch(/rawP95Ms/);
    expect(badAbs.problems.join(' ')).toMatch(/slow250Count/);
    // 基线同样偏慢时，相对比较可能 passed，但启用绝对预算必须拦截
    const slowBase = { ...baseSample, avgFps: 50, avgFpsRounds: [50, 50, 50] };
    const slowCand = { ...slowBase, head: 'cand-slow' };
    expect(comparePerfPair({ baseline: slowBase, candidate: slowCand }).status).toBe('passed');
    expect(comparePerfPair({ baseline: slowBase, candidate: slowCand, enforceAbsoluteBudget: true }).status).toBe('failed');
  });
});
