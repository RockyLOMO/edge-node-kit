import { describe, expect, it } from 'vitest';
import {
  DENOMINATIONS,
  canMakeAmount,
  generateMathTask,
  validateMathTask,
  type MathContext,
} from '../../../src/core/education/mathgen';
import { MATH_TEMPLATE_IDS, type MathTemplateId } from '../../../src/core/types';
import { Rng } from '../../../src/core/rng';
import { curriculumAllows, templatesForCurriculum } from '../../../src/core/education/learning';

const SEEDS = 1000;

describe('数学任务模板', () => {
  for (const templateId of MATH_TEMPLATE_IDS) {
    for (let level = 0; level <= 2; level++) {
      it(`${templateId} 难度 ${level}：${SEEDS} 个固定种子全部合法`, () => {
        const answers = new Set<number>();
        for (let seed = 1; seed <= SEEDS; seed++) {
          const task = generateMathTask(templateId, new Rng(`${templateId}:${level}:${seed}`), level);
          expect(validateMathTask(task), JSON.stringify(task)).toEqual([]);
          expect(task.answer).toBeGreaterThanOrEqual(0);
          expect(Number.isInteger(task.answer)).toBe(true);
          expect(task.question.length).toBeGreaterThan(4);
          expect(task.speech.length).toBeGreaterThan(4);
          answers.add(task.answer);
        }
        expect(answers.size).toBeGreaterThan(1); // 题目确实有变化
      });
    }
  }

  it('同一种子生成同一道题（可复现）', () => {
    for (const templateId of MATH_TEMPLATE_IDS) {
      const a = generateMathTask(templateId, new Rng(42), 1);
      const b = generateMathTask(templateId, new Rng(42), 1);
      expect(a).toEqual(b);
    }
  });

  it('题目与真实订单一致：价格、数量、名称来自订单', () => {
    const ctx: MathContext = { names: ['草莓蛋糕', '珍珠奶茶'], prices: [8, 7] };
    const add = generateMathTask('add20', new Rng(1), 1, ctx);
    expect(add.answer).toBe(15);
    expect(add.question).toContain('草莓蛋糕 8 元');
    expect(add.hint).toEqual({ kind: 'make10', a: 8, b: 7, need: 2, rem: 5 });

    const change = generateMathTask('change', new Rng(1), 1, ctx);
    expect(change.answer).toBe(5);
    expect(change.hint).toEqual({ kind: 'change', paid: 20, total: 15, change: 5 });

    const mul = generateMathTask('mul', new Rng(1), 2, { names: ['粉红马卡龙'], prices: [4], qty: 3 });
    expect(mul.answer).toBe(12);
    expect(mul.question).toContain('3 份粉红马卡龙，每份 4 元');

    const pay10 = generateMathTask('change', new Rng(1), 0, { names: ['焦糖布丁'], prices: [5] });
    expect(pay10.hint).toEqual({ kind: 'change', paid: 10, total: 5, change: 5 });
  });

  it('面额组合：1–99 元都能用 1/5/10/20/50 凑出，负数和非整数不行', () => {
    for (let n = 0; n <= 99; n++) expect(canMakeAmount(n), String(n)).toBe(true);
    expect(canMakeAmount(-1)).toBe(false);
    expect(canMakeAmount(1.5)).toBe(false);
    expect(DENOMINATIONS).toEqual([1, 5, 10, 20, 50]);
  });

  it('校验器能抓出被篡改的题', () => {
    const task = generateMathTask('mul', new Rng(3), 1);
    expect(validateMathTask({ ...task, answer: task.answer + 1 })).not.toEqual([]);
    expect(validateMathTask({ ...task, answer: -1 })).not.toEqual([]);
    const share = generateMathTask('share', new Rng(3), 2);
    const shareHint = share.hint as { kind: 'share'; total: number; groups: number; each: number };
    expect(validateMathTask({ ...share, hint: { ...shareHint, total: shareHint.total + 1 } })).not.toEqual([]);
    const add = generateMathTask('add20', new Rng(3), 0);
    expect(validateMathTask({ ...add, topic: 'mul' })).not.toEqual([]); // 知识点与模板不符
    expect(validateMathTask({ ...add, level: 2, hint: { ...(add.hint as object), a: (add.hint as { a: number }).a + 10 } as never })).not.toEqual([]);
    const count = generateMathTask('count', new Rng(3), 1);
    expect(validateMathTask({ ...count, answer: count.answer + 1 })).not.toEqual([]);
    const countHint = count.hint as { kind: 'count'; have: number; need: number; add: number };
    expect(validateMathTask({ ...count, hint: { ...countHint, add: countHint.add + 1 } })).not.toEqual([]);
    const noCarry = generateMathTask('add100', new Rng(3), 0);
    expect((noCarry.hint as { a: number; b: number }).a % 10 + (noCarry.hint as { a: number; b: number }).b % 10).toBeLessThan(10);
  });

  it('家长选择的课程范围决定可用模板', () => {
    // P1：一年级加了认识图形（shape），二年级加了厘米测量（measure）
    expect(templatesForCurriculum('g1')).toEqual(['add20', 'change', 'count', 'shape']);
    expect(templatesForCurriculum('g2')).toEqual(['mul', 'share', 'add100', 'change', 'measure']);
    expect(templatesForCurriculum('both')).toEqual(MATH_TEMPLATE_IDS);
    for (const id of ['compare', 'sub', 'pattern', 'time'] as const) {
      expect(curriculumAllows('g1', id)).toBe(false);
      expect(curriculumAllows('g2', id)).toBe(false);
    }
    expect(curriculumAllows('g1', 'mul' as MathTemplateId)).toBe(false);
    expect(curriculumAllows('g2', 'add20' as MathTemplateId)).toBe(false);
    expect(curriculumAllows('g1', 'shape' as MathTemplateId)).toBe(true);
    expect(curriculumAllows('g2', 'measure' as MathTemplateId)).toBe(true);
  });
});
