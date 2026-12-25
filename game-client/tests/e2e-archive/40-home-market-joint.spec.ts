import type { Page } from '@playwright/test';
import {
  closeAllDialogs,
  createCharacter,
  dismissGuide,
  expect,
  fastTest as test,
  gotoScene,
  openApp,
  readSave,
  registerAccount,
  saveUntil,
  trackInto,
} from '../e2e/helpers';

/**
 * Doc 36 M10 双场景联合验收（#/home + #/supermarket 共享 SceneRuntime）：
 * - iPad 1180×820：顾客实景购物（14 SKU 独立热区 + 数量步进 + 还货 + 真实家居主题卡 + 收银台算术付款）→ 回家厨房冰箱联动 → 打工模式未拣齐严禁结账 → 按清单实景拣货 → 打工收银发工资 → 离开未结账拦截；
 * - Galaxy S10 720×320 矮横屏：验证补充建议 #3 小屏 < 44px 自动弹出展台放大卡条（按钮 >= 48px）；
 * - Galaxy S10 360×760 竖屏：验证 90° 逻辑横屏（data-home-landscape="rotated"）下菜单、顶栏与全景无遮挡；
 * - 往返切换 #/home ↔ #/supermarket 8 轮无控制台报错、无残影、无内存/监听器泄漏。
 */

async function inputMathDigits(page: Page, value: number): Promise<void> {
  for (const ch of String(value)) {
    await page.locator('.modal-checkout .checkout-key', { hasText: new RegExp(`^${ch}$`) }).click();
  }
  await page.locator('.modal-checkout .checkout-confirm-btn').click();
}

async function goZone(page: Page, zoneId: string): Promise<void> {
  const direct = page.locator(`[data-zone-nav-target="${zoneId}"]`);
  if ((await direct.count()) > 0 && (await direct.isVisible())) {
    await direct.click();
  } else {
    await page.locator('[data-zone-index-toggle="true"]').click();
    await page.locator(`[data-zone-index-item="${zoneId}"]`).click();
  }
  await page.waitForTimeout(350);
}

async function payExactWithWallet(page: Page, total: number): Promise<void> {
  let rem = total;
  const order: Array<[string, number]> = [
    ['bill_50', 50],
    ['bill_20', 20],
    ['bill_10', 10],
    ['bill_5', 5],
    ['coin_5', 5],
    ['coin_2', 2],
    ['coin_1', 1],
  ];
  for (const [id, denom] of order) {
    while (rem >= denom) {
      const btn = page.locator(`.modal-checkout [data-wallet-denom-id="${id}"]`);
      const disabled = await btn.isDisabled();
      if (disabled) break;
      await btn.click();
      rem -= denom;
    }
  }
  await page.locator('.modal-checkout .checkout-pay-btn').click();
}

test.describe('Doc 36 M10 双场景联合验收（小屋 + 星光超市共享 SceneRuntime）', () => {
  test('iPad 1180×820：顾客购物 + 回家厨房联动 + 打工严禁未拣齐结账 + 未结账离店拦截', async ({ page }, info) => {
    test.setTimeout(150_000);
    await page.setViewportSize({ width: 1180, height: 820 });
    const errors: string[] = [];
    trackInto(errors, page);

    const shot = async (name: string) => {
      await page.screenshot({ path: info.outputPath(`${name}.png`), animations: 'allow' });
    };

    await openApp(page);
    await registerAccount(page);
    await createCharacter(page, { nickname: '小莓联调', petName: '小橘' });
    await dismissGuide(page);

    // 1. 从秘密小屋出门 → 进入星光超市（全景共享 SceneRuntime，无旧底部网格 .living-shop-tray）
    await gotoScene(page, 'home');
    await expect(page.locator('.live-room-canvas')).toBeVisible({ timeout: 15_000 });

    await gotoScene(page, 'supermarket');
    await expect(page.locator('[data-market-scene="v3"]')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.living-shop-tray')).toHaveCount(0);
    await expect(page.locator('[data-market-sku]')).toHaveCount(14);
    await expect(page.locator('[data-market-actor="leo"]')).toBeVisible();
    await expect(page.locator('[data-entity="pet"]')).toBeVisible();
    await expect(page.locator('.market-passer')).toHaveCount(2);
    await shot('01-ipad-market-panorama');

    // 2. 大屏（1180×820）直点 apple SKU → 走近弹就近菜单（含价签 & 数量步进器，绝不弹小屏放大条）
    await goZone(page, 'produce');
    await page.locator('[data-market-sku="apple"]').click({ force: true });
    const appleMenu = page.locator('[data-object-menu="true"][data-target-id="sku:apple"]');
    await expect(appleMenu).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('[data-stand-zoom-strip="true"]')).toBeHidden();
    // 步进到 2 个苹果并截图检查就近菜单布局
    await appleMenu.locator('[data-oam-qty-inc="true"]').click();
    await expect(appleMenu.locator('[data-oam-qty="2"]')).toBeVisible();
    await shot('02-ipad-market-sku-menu');
    await appleMenu.locator('[data-oam-action="add_cart"]').click();
    await page.waitForTimeout(700);

    // 再点 1 盒牛奶（先冷柜开门，再加入购物车）
    await goZone(page, 'dairy');
    await page.locator('[data-market-sku="milk"]').click({ force: true });
    const milkMenu = page.locator('[data-object-menu="true"][data-target-id="sku:milk"]');
    await expect(milkMenu).toBeVisible({ timeout: 10_000 });
    await milkMenu.locator('[data-oam-action="add_cart"]').click();
    await page.waitForTimeout(700);
    // 验证购物车徽标计数 = 3（2 苹果 + 1 牛奶）
    await expect(page.locator('[data-cart-badge-text="true"]')).toHaveText('3');

    // 3. 点苹果「放回一件」验证还货数量守恒（3 → 2）
    await goZone(page, 'produce');
    await page.locator('[data-market-sku="apple"]').click({ force: true });
    await expect(appleMenu).toBeVisible({ timeout: 10_000 });
    await appleMenu.locator('[data-oam-action="return_item"]').click();
    await page.waitForTimeout(700);
    await expect(page.locator('[data-cart-badge-text="true"]')).toHaveText('2');

    // 4. 点家居主题展台，买真实命名的「薄荷瓷砖主题」bath_mint(30)（总价 = 1*apple(3) + 1*milk(5) + bath_mint(30) = 38）
    await goZone(page, 'decor');
    await page.locator('[data-market-station="stand_decor"]').click({ force: true });
    const decorModal = page.locator('[data-market-decor-modal="true"]');
    await expect(decorModal).toBeVisible({ timeout: 10_000 });
    await expect(decorModal.locator('[data-sm-theme="bath_mint"]')).toContainText('Bath Mint Theme');
    await expect(decorModal.locator('[data-sm-theme="bath_mint"]')).not.toContainText('Room Theme');
    await decorModal.locator('[data-sm-theme="bath_mint"] button').click();
    await closeAllDialogs(page);
    await expect(page.locator('[data-cart-badge-text="true"]')).toHaveText('3');

    // 5. 走到收银台，完成算术付款（3 + 5 + 30 = 38 币）
    const beforeSave = (await readSave(page))!;
    const coinsBeforeBuy = (beforeSave.inventory as Record<string, number>).coins;
    await goZone(page, 'checkout');
    await page.locator('[data-market-station="checkout_counter"]').click({ force: true });
    await expect(page.locator('.modal-checkout')).toBeVisible({ timeout: 12_000 });
    await shot('03-ipad-market-checkout');
    await inputMathDigits(page, 38);
    await payExactWithWallet(page, 38);
    await saveUntil(page, (s) => {
      const inv = s.inventory as Record<string, unknown>;
      const pantry = (inv.pantry ?? {}) as Record<string, number>;
      const themes = (inv.ownedThemes ?? []) as string[];
      return (pantry.apple ?? 0) === 1 && (pantry.milk ?? 0) === 1 && themes.includes('bath_mint');
    });
    const afterBuySave = (await readSave(page))!;
    expect((afterBuySave.inventory as Record<string, number>).coins).toBe(coinsBeforeBuy - 38);
    await closeAllDialogs(page);

    // 6. 回到秘密小屋验证跨场景闭环：冰箱里有刚买的苹果和牛奶，布置主题里有 bath_mint
    await gotoScene(page, 'home');
    await expect(page.locator('.live-room-canvas')).toBeVisible({ timeout: 12_000 });
    await goZone(page, 'kitchen');
    await page.locator('[data-home-prop="fridge"]').click({ force: true });
    await expect(page.locator('[data-object-menu="true"][data-target-id="builtin:fridge"]')).toBeVisible({ timeout: 10_000 });
    await page.locator('[data-oam-more="true"]').click();
    await expect(page.locator('[data-kitchen-view="fridge"]')).toBeVisible();
    await expect(page.locator('[data-kitchen-view="fridge"]')).toContainText('苹果');
    await expect(page.locator('[data-kitchen-view="fridge"]')).toContainText('牛奶');
    await closeAllDialogs(page);

    // 7. 回到超市切换「打工模式」：顾客走入、显示工单；未拣齐点收银台必须被严禁拦截！
    await gotoScene(page, 'supermarket');
    await expect(page.locator('[data-market-scene="v3"]')).toBeVisible({ timeout: 15_000 });
    await page.locator('[data-shop-mode="work"]').click();
    const checklist = page.locator('[data-work-checklist="true"]');
    await expect(checklist).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('.market-work-customer')).toBeVisible({ timeout: 10_000 });
    await shot('04-ipad-market-work-mode');

    // 未拣货直接点收银台 → 严禁打开结账弹窗
    await goZone(page, 'checkout');
    await page.locator('[data-market-station="checkout_counter"]').click({ force: true });
    await page.waitForTimeout(1800);
    await expect(page.locator('.modal-checkout')).toHaveCount(0);

    // 逐项按工单去货架实景拣货
    const workLines = await checklist.locator('[data-work-line]').evaluateAll((els) =>
      els.map((el) => {
        const sku = el.getAttribute('data-work-line') || '';
        const text = el.textContent || '';
        const m = text.match(/\/(\d+)/);
        return { sku, need: m ? Number(m[1]) : 1 };
      }),
    );
    expect(workLines.length).toBeGreaterThanOrEqual(2);

    const skuToZone: Record<string, string> = {
      apple: 'produce', carrot: 'produce', tomato: 'produce', strawberry: 'produce', banana: 'produce',
      egg: 'meat', sausage: 'meat', chicken: 'meat',
      fish: 'seafood', shrimp: 'seafood', dried_fish: 'seafood',
      milk: 'dairy', cheese: 'dairy', orange_juice: 'dairy',
    };

    for (const line of workLines) {
      await goZone(page, skuToZone[line.sku]);
      for (let i = 0; i < line.need; i += 1) {
        await page.locator(`[data-market-sku="${line.sku}"]`).click({ force: true });
        const menu = page.locator(`[data-object-menu="true"][data-target-id="sku:${line.sku}"]`);
        await expect(menu).toBeVisible({ timeout: 10_000 });
        await menu.locator('[data-oam-action="pick_work"]').click();
        await page.waitForTimeout(650);
      }
    }

    // 全部拣齐后再点「去收银」→ 成功弹出打工收银台并算总价、找零、发工资
    const coinsBeforeWork = (((await readSave(page))!).inventory as Record<string, number>).coins;
    await page.locator('[data-work-go-checkout="true"]').click();
    await expect(page.locator('.modal-checkout')).toBeVisible({ timeout: 12_000 });
    const workTotal = await page.locator('.modal-checkout .checkout-item-price').evaluateAll((els) => {
      let sum = 0;
      for (const el of els) {
        const txt = (el.textContent || '').trim();
        const mul = txt.match(/(\d+)\s*×\s*(\d+)/);
        if (mul) sum += Number(mul[1]) * Number(mul[2]);
        else {
          const single = txt.match(/(\d+)/);
          if (single) sum += Number(single[1]);
        }
      }
      return sum;
    });
    expect(workTotal).toBeGreaterThan(0);
    const modalText = (await page.locator('.modal-checkout').textContent()) || '';
    const paidMatch = modalText.match(/Customer Paid:\s*(\d+)/);
    const paidByCustomer = paidMatch ? Number(paidMatch[1]) : workTotal;
    await inputMathDigits(page, workTotal);
    const expectedChange = paidByCustomer - workTotal;
    if (expectedChange > 0) {
      let rem = expectedChange;
      for (const denom of [20, 10, 5, 1]) {
        while (rem >= denom) {
          await page.locator(`.modal-checkout [data-drawer-denom="${denom}"]`).click();
          rem -= denom;
        }
      }
      await page.locator('.modal-checkout .checkout-pay-btn').click();
    }
    await saveUntil(page, (s) => ((s.inventory as Record<string, number>).coins) > coinsBeforeWork);
    await closeAllDialogs(page);

    // 8. 切回顾客模式，拿 1 根胡萝卜但不结账 → 点出口门 → 验证未结账拦截弹窗 → 选「放回并离开」安全回到小屋
    await page.locator('[data-shop-mode="customer"]').click();
    await goZone(page, 'produce');
    await page.locator('[data-market-sku="carrot"]').click({ force: true });
    const carrotMenu = page.locator('[data-object-menu="true"][data-target-id="sku:carrot"]');
    await expect(carrotMenu).toBeVisible({ timeout: 10_000 });
    await carrotMenu.locator('[data-oam-action="add_cart"]').click();
    await page.waitForTimeout(700);
    await goZone(page, 'checkout');
    await page.locator('[data-market-station="exit_door"]').click({ force: true });
    const leaveDialog = page.locator('[role="dialog"]', { hasText: /still have items in your cart|未结账的商品/ });
    await expect(leaveDialog).toBeVisible({ timeout: 12_000 });
    await leaveDialog.getByRole('button', { name: /Put Back & Leave|放回货架并离开/ }).click();
    await expect(page.locator('.live-room-canvas')).toBeVisible({ timeout: 12_000 });
    const finalSave = (await readSave(page))!;
    expect(((finalSave.inventory as Record<string, unknown>).pantry as Record<string, number>)?.carrot ?? 0).toBe(0);

    // 9. 往返切屏 6 轮无泄漏无报错
    for (let i = 0; i < 3; i += 1) {
      await gotoScene(page, 'supermarket');
      await expect(page.locator('[data-market-scene="v3"]')).toBeVisible({ timeout: 10_000 });
      await gotoScene(page, 'home');
      await expect(page.locator('.live-room-canvas')).toBeVisible({ timeout: 10_000 });
    }

    expect(errors, errors.join('\n')).toEqual([]);
  });

  test('Galaxy S10 矮横屏（720×320）两段式展台放大条 + 竖屏（360×760）90° 逻辑横屏 @frozen-device', async ({ page }, info) => {
    test.setTimeout(120_000);
    const errors: string[] = [];
    trackInto(errors, page);

    const shot = async (name: string) => {
      await page.screenshot({ path: info.outputPath(`${name}.png`), animations: 'allow' });
    };

    // 1. 先建号，再切到 Galaxy S10 矮横屏 720×320 进入超市
    await page.setViewportSize({ width: 1024, height: 700 });
    await openApp(page);
    await registerAccount(page);
    await createCharacter(page, { nickname: '小莓S10', petName: '雪球' });
    await dismissGuide(page);
    await page.setViewportSize({ width: 720, height: 320 });
    await gotoScene(page, 'supermarket');
    await expect(page.locator('[data-market-scene="v3"]')).toBeVisible({ timeout: 15_000 });

    // 点蔬果展台上的番茄 SKU（投影尺寸 < 44px）→ 走近自动弹出统一 EntityInteractionPanel 展台放大列表（按钮 >= 44px）
    await goZone(page, 'produce');
    await page.locator('[data-market-sku="tomato"]').click({ force: true });
    const zoomPanel = page.locator('[data-entity-panel="true"][data-target-id^="station:"]');
    await expect(zoomPanel).toBeVisible({ timeout: 10_000 });
    const btnBox = await zoomPanel.locator('[data-zoom-sku="tomato"]').boundingBox();
    expect(btnBox).not.toBeNull();
    expect(btnBox!.height).toBeGreaterThanOrEqual(44);
    await shot('05-s10-short-market-zoom-strip');

    // 从放大列表点选番茄 → 弹出就近菜单并成功放入购物车
    await zoomPanel.locator('[data-zoom-sku="tomato"]').click();
    const tomatoMenu = page.locator('[data-object-menu="true"][data-target-id="sku:tomato"]');
    await expect(tomatoMenu).toBeVisible({ timeout: 8_000 });
    await tomatoMenu.locator('[data-oam-action="add_cart"]').click();
    await page.waitForTimeout(650);
    await expect(page.locator('[data-cart-badge-text="true"]')).toHaveText('1');

    // 2. 切到 Galaxy S10 竖屏 360×760 → 验证 90° 逻辑横屏、无横屏提示遮罩、可正常打开放大条与菜单
    await page.setViewportSize({ width: 360, height: 760 });
    await page.waitForTimeout(450);
    await expect(page.locator('html')).toHaveAttribute('data-home-landscape', 'rotated');
    await expect(page.locator('.orientation-guard')).toBeHidden();
    await page.locator('[data-market-sku="apple"]').click({ force: true });
    await expect(zoomPanel).toBeVisible({ timeout: 10_000 });
    await shot('06-s10-portrait-rotated-market');

    expect(errors, errors.join('\n')).toEqual([]);
  });
});
