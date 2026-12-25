/**
 * 52 号 M4 / T08 / T09 / T10 / T12：三岗位 × 三难度工单生成（1000 种子压测）、语法正确性、听力选项与补充 #5 付款面额上限。
 */
import { describe, expect, it } from 'vitest';
import { BEAUTY_ROLE_IDS, beautyCustomerPaymentDenomCap, beautySalaryForTask } from '../../../../shared/actor/appearance';
import { canOpenBeautyWorkCheckout, generateBeautyWorkOrder } from '../../../src/core/service/serviceWorkOrder';

describe('52 号 T08 / T09 / T10 / T12: 美容院三岗位打工工单核心', () => {
  it('T08：1000 组随机种子覆盖 3 岗位 × 3 难度，全部可解、无肤色付费项、无同槽冲突、无语法错误', () => {
    const look = { hairStyle: 'hair_bob', hairColor: 'hairc_brown', eyes: 'brown', lips: 'lips_coral', blush: 'blush_peach', eyeshadow: 'eyes_none' };
    let checked = 0;

    for (const role of BEAUTY_ROLE_IDS) {
      for (const level of [1, 2, 3] as const) {
        for (let i = 0; i < 112; i++) {
          const order = generateBeautyWorkOrder({
            role,
            level,
            npcId: 'claire',
            currentLook: look,
            seed: `seed-${role}-L${level}-${i}`,
            mathLevel: level,
          });
          checked++;
          expect(order.steps.length).toBeGreaterThanOrEqual(1);
          expect(order.steps.length).toBeLessThanOrEqual(3);
          expect(order.total).toBeGreaterThan(0);
          expect(order.customerPaidTotal).toBeGreaterThanOrEqual(order.total);
          expect(order.expectedChange).toBe(order.customerPaidTotal - order.total);

          // 绝不出现 "a curly hair" / "a pink hair" 等冠词语法错误
          expect(order.promptEn).not.toMatch(/\ba (?:long|short|curly|bob|pink|yellow|brown|purple|blue|black|silver|strawberry|peach|mint|red|coral) hair\b/i);

          const usedSlots = new Set<string>();
          for (const st of order.steps) {
            expect(st.service.targetKind).not.toBe('skin');
            if (st.service.targetKind) {
              expect(usedSlots.has(st.service.targetKind)).toBe(false);
              usedSlots.add(st.service.targetKind);
              expect(st.service.targetId).not.toBe(look[st.service.targetKind as keyof typeof look]);
            }
            // 目标必在候选中，且同一步候选英文名全部互异
            expect(st.options.some((o) => o.serviceId === st.service.id)).toBe(true);
            const enSet = new Set(st.options.map((o) => o.en.toLowerCase()));
            expect(enSet.size).toBe(st.options.length);

            if (level === 1) expect(st.options.length).toBeLessThanOrEqual(3);
            if (level === 3 && st.service.targetKind === 'hairStyle') {
              // L3 发型展示全部唯一发型：52 号 15 款 + 55 号 §5.12 的 24 款
              expect(st.options.length).toBe(39);
            }
          }
        }
      }
    }
    expect(checked).toBeGreaterThanOrEqual(1000);
  });

  it('T09：L1 默认双语可见，L2 默认英文可见中文隐藏，L3 默认纯听不显示文本', () => {
    const l1 = generateBeautyWorkOrder({ role: 'hair_stylist', level: 1, npcId: 'lily', currentLook: {}, seed: 't09-1' });
    const l2 = generateBeautyWorkOrder({ role: 'hair_stylist', level: 2, npcId: 'lily', currentLook: {}, seed: 't09-2' });
    const l3 = generateBeautyWorkOrder({ role: 'hair_stylist', level: 3, npcId: 'lily', currentLook: {}, seed: 't09-3' });
    expect(l1.initialTextVisible).toBe(true);
    expect(l1.initialZhVisible).toBe(true);
    expect(l2.initialTextVisible).toBe(true);
    expect(l2.initialZhVisible).toBe(false);
    expect(l3.initialTextVisible).toBe(false);
    expect(l3.initialZhVisible).toBe(false);
  });

  it('补充 #5：小额服务订单（≤ 6 币）即使数学 L3 也不掏 50 币，总价 ≥ 10 且 L3 才可掏 50 币', () => {
    expect(beautyCustomerPaymentDenomCap(2, 3)).toBe(20);
    expect(beautyCustomerPaymentDenomCap(6, 3)).toBe(20);
    expect(beautyCustomerPaymentDenomCap(3, 1)).toBe(10);
    expect(beautyCustomerPaymentDenomCap(9, 3)).toBe(20);
    expect(beautyCustomerPaymentDenomCap(10, 3)).toBe(50);
    expect(beautyCustomerPaymentDenomCap(10, 2)).toBe(20);
  });

  it('T10 / T12：未完成服务严禁打开收银台；工资按冻结等级与稳定 taskId 落在公共档位 6–8 / 12–15 / 18–22', () => {
    expect(canOpenBeautyWorkCheckout('servicing', 1, 2)).toMatchObject({ ok: false, remaining: 1, reasonEn: 'Please finish the service first.' });
    expect(canOpenBeautyWorkCheckout('issued', 0, 1)).toMatchObject({ ok: false, remaining: 1 });
    expect(canOpenBeautyWorkCheckout('ready_checkout', 2, 2)).toEqual({ ok: true, remaining: 0 });

    const s1 = beautySalaryForTask(1, 'swt_stable_1');
    expect(s1).toBeGreaterThanOrEqual(6);
    expect(s1).toBeLessThanOrEqual(8);
    expect(beautySalaryForTask(1, 'swt_stable_1')).toBe(s1);

    const s2 = beautySalaryForTask(2, 'swt_stable_2');
    expect(s2).toBeGreaterThanOrEqual(12);
    expect(s2).toBeLessThanOrEqual(15);

    const s3 = beautySalaryForTask(3, 'swt_stable_3');
    expect(s3).toBeGreaterThanOrEqual(18);
    expect(s3).toBeLessThanOrEqual(22);
  });
});
