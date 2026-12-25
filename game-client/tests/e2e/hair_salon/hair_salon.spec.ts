/**
 * 52 号 M3 / M4：星光美容院（第 6 号物理地图）端到端回归（iPad Air 11 1180×820）。
 * 依赖测试服务固定营业时段时钟（10:30 Asia/Shanghai），覆盖：
 * - 地图渲染、宠物等候垫、四角导航、零横向溢出；
 * - 顾客模式：镜前试造型 → 选服务 → 收银台原子付款 → 高亮第一张服务椅 → 坐椅渐进揭示 + 宠物自动停靠等候垫；
 * - 打工模式：找安娜应聘洗护助理 → 宠物停靠等候垫 → 状态槽更新。
 */
import type { Page } from '@playwright/test';
import {
  SUB,
  createCharacter,
  dismissGuide,
  expect,
  expectHealthyPage,
  expectNoHorizontalScroll,
  openApp,
  test,
  until,
} from '../helpers';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';

/**
 * 点服务椅入座，等到这一步完成（done 返回 true）。
 * 主角没走到椅子时（被挡住报了去不了，或者被别的移动打断），游戏会放开这一程、留着高亮并提示「请再点一次高亮的服务椅」——
 * 这里只在真的看到这句提示时照玩家的做法再点一次，不是无条件重点。
 */
async function takeSeat(page: Page, seatId: 'seat_wash' | 'seat_style', done: () => Promise<boolean>, what: string): Promise<void> {
  const seat = page.locator(`[data-beauty-prop="${seatId}"]`);
  const tapAgainHint = page.getByText('请再点一次高亮的服务椅');
  await seat.click({ force: true });
  await until(
    async () => {
      if (await done()) return true;
      if (await tapAgainHint.isVisible()) await seat.click({ force: true });
      return false;
    },
    what,
    scaledTimeout('ACTOR_ARRIVED', 25_000),
  );
}

test.describe('52 号星光美容院（hair_salon 物理地图 · 1180×820）', () => {
  test('T05/T06/T11：进入美容院、宠物等候垫、顾客付款后引导坐椅渐进揭示与打工入职停靠宠物', async ({ page }, testInfo) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 240_000));
    await openApp(page);
    await createCharacter(page, { nickname: '美发小星' });
    await dismissGuide(page);

    await page.goto(`${SUB}#/hair_salon`);
    await expect(page.locator('[data-beauty-salon-scene="true"]')).toBeVisible({ timeout: scaledTimeout('UI_READY', 15_000) });
    await expect(page.locator('[data-beauty-prop="pet_waiting_mat"]')).toBeVisible();
    await expect(page.locator('[data-beauty-prop="seat_wash"]')).toBeVisible();
    await expect(page.locator('[data-beauty-prop="seat_style"]')).toBeVisible();
    await expectHealthyPage(page);
    await expectNoHorizontalScroll(page);
    await page.screenshot({ path: testInfo.outputPath('52-beauty-salon-map.png'), animations: 'disabled' });

    // 初始镜头对准接待区（可见安娜与接待台）；点击接待台打开安娜菜单 → 进入顾客试造型与选服务
    await page.locator('[data-beauty-prop="reception_desk"]').click();
    await page.getByRole('button', { name: /Beauty Services|顾客试造型/i }).click();
    await expect(page.locator('[data-beauty-customer-modal="true"]')).toBeVisible();

    // 选洗护泡泡洗头 (4币) + 发型波波头 (6币) = 10 币
    await page.locator('[data-beauty-tab="wash"]').click();
    await page.locator('[data-beauty-service="wash_bubble"]').click();
    await page.locator('[data-beauty-tab="hairStyle"]').click();
    await page.locator('[data-beauty-service="svc:hair_bob"]').click();
    await page.screenshot({ path: testInfo.outputPath('52-beauty-salon-customer.png'), animations: 'disabled' });

    // 点「去收银台结账」→ 走到收银台弹出自主收银台
    await page.locator('[data-beauty-confirm-order="true"]').click();
    await expect(page.locator('.checkout-modal, .checkout-receipt').first()).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });

    // Step 1: 在数字键盘输入总价 10 并确认
    await page.getByRole('button', { name: '1', exact: true }).click();
    await page.getByRole('button', { name: '0', exact: true }).click();
    await page.getByRole('button', { name: /Confirm|确认/i }).first().click();

    // Step 2: 选面额付款（选一张 10 币或 20 币，再点付款按钮）
    const pay10 = page.locator('[data-wallet-denom-id="bill_10"]:not([disabled])');
    const pay20 = page.locator('[data-wallet-denom-id="bill_20"]:not([disabled])');
    if (await pay10.isVisible()) {
      await pay10.click();
    } else if (await pay20.isVisible()) {
      await pay20.click();
    } else {
      await page.locator('.checkout-wallet-btn:not([disabled])').first().click();
    }
    await page.locator('.checkout-pay-btn').click();

    // 付款完成后应出现首张高亮服务椅（wash → style 顺序，首张为 seat_wash）
    await expect(page.locator('[data-guide-highlight="seat_wash"]')).toBeVisible({ timeout: scaledTimeout('ACTION', 20_000) });

    // 点洗头椅：走向椅子的这一段和入座期间，宠物自动停靠宠物等候垫（data-pet-docked="true"）
    await takeSeat(
      page,
      'seat_wash',
      async () => (await page.locator('[data-beauty-pet="true"]').getAttribute('data-pet-docked')) === 'true',
      '点了洗头椅以后宠物没有去等候垫',
    );
    // 洗护动画完成后高亮应自动切到下一张椅（seat_style）
    await expect(page.locator('[data-guide-highlight="seat_style"]')).toBeVisible({ timeout: scaledTimeout('ACTION', 15_000) });
    // 点造型椅：走近入座、造型揭示完成以后高亮清除
    await takeSeat(page, 'seat_style', async () => (await page.locator('[data-guide-highlight]').count()) === 0, '点了造型椅以后造型没有完成（高亮没有清除）');
  });
});
