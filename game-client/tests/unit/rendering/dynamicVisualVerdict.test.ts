/**
 * 采集规格的结论口径（autoVerdictProblems）：自动检测全部 PASS、D12（视觉审阅）没人看过就是 BLOCKED。
 * 签收由 visual:review 单独登记；采集规格不因为「还没人看」失败（否则门禁模式在第一条就停，同一分片后面的 case 连采集都没有）。
 */
import { describe, expect, it } from 'vitest';
import { VISUAL_REVIEW_ASSERTION_ID } from '../../dynamic-visual/core/types.js';
import { autoVerdictProblems } from '../../e2e/domains/dynamicVisualVerdict.js';
import type { RunCaseReport } from '../../dynamic-visual/core/runner.js';

const PENDING = 'visual review pending: human or vision-capable agent sign-off is required';

function report(over: Partial<RunCaseReport> = {}): RunCaseReport {
  return {
    caseDef: { id: 'doc.test.case' },
    assertions: [
      { id: 'D04_CollisionCheck', verdict: 'PASS', frameIds: [] },
      { id: 'D11_StateTransitionCheck', verdict: 'PASS', frameIds: [] },
      { id: VISUAL_REVIEW_ASSERTION_ID, verdict: 'BLOCKED', frameIds: [], reason: PENDING },
    ],
    autoVerdict: 'PASS',
    finalVerdict: 'BLOCKED',
    blockedReason: `visual review pending: ${PENDING}`,
    ...over,
  } as unknown as RunCaseReport;
}

describe('采集规格的结论口径：自动层 PASS + D12 如实待签收', () => {
  it('自动检测全过、D12 如实 BLOCKED：没有问题', () => {
    expect(autoVerdictProblems(report())).toEqual([]);
  });

  it('自动检测没全过：逐条列出，不因为 D12 待签收而掩盖', () => {
    const problems = autoVerdictProblems(report({
      assertions: [
        { id: 'D04_CollisionCheck', verdict: 'FAIL', frameIds: [], reason: '穿门框' },
        { id: 'D11_StateTransitionCheck', verdict: 'BLOCKED', frameIds: [], reason: '缺探针' },
        { id: VISUAL_REVIEW_ASSERTION_ID, verdict: 'BLOCKED', frameIds: [], reason: PENDING },
      ],
      autoVerdict: 'FAIL',
    }));
    expect(problems).toHaveLength(3);
    expect(problems[0]).toContain('doc.test.case: D04_CollisionCheck FAIL');
    expect(problems[0]).toContain('穿门框');
    expect(problems[1]).toContain('doc.test.case: D11_StateTransitionCheck BLOCKED');
    expect(problems[2]).toBe('doc.test.case: 自动层结论 FAIL');
  });

  it('自动层结论不是 PASS：算问题', () => {
    expect(autoVerdictProblems(report({ autoVerdict: 'BLOCKED' }))).toEqual(['doc.test.case: 自动层结论 BLOCKED']);
  });

  it('采集阶段就声称有人看过（D12 PASS、最终 PASS、带审阅记录）：算问题，签收只能由 visual:review 登记', () => {
    const problems = autoVerdictProblems(report({
      assertions: [
        { id: 'D04_CollisionCheck', verdict: 'PASS', frameIds: [] },
        { id: VISUAL_REVIEW_ASSERTION_ID, verdict: 'PASS', frameIds: [] },
      ],
      finalVerdict: 'PASS',
      review: { verdict: 'PASS' } as unknown as RunCaseReport['review'],
    }));
    const text = problems.join('\n');
    expect(text).toContain('D12 必须是 BLOCKED');
    expect(text).toContain('visual review pending');
    expect(text).toContain('不是最终 PASS');
    expect(text).toContain('不应带审阅记录');
  });

  it('除 D12 外还有别的阻塞原因（例如适配器不支持）：算问题', () => {
    expect(autoVerdictProblems(report({ blockedReason: 'Adapter "x" does not support action "y"' }))).toEqual([
      'doc.test.case: 最终结论的原因应写明 visual review pending（实测 Adapter "x" does not support action "y"）',
    ]);
  });

  it('没有自动检测器：算问题（空跑不是通过）', () => {
    expect(autoVerdictProblems(report({ assertions: [{ id: VISUAL_REVIEW_ASSERTION_ID, verdict: 'BLOCKED', frameIds: [], reason: PENDING }] })))
      .toEqual(['doc.test.case: 没有自动检测器']);
  });
});
