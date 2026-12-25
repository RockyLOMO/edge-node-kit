/**
 * 55 号 H-11 / E08（真实浏览器片段）：精品店目录分类与 `outfitTags` 搭配订单。
 *
 * 钉住三件事：
 * - 四类展架（服装 / 包包 / 手持物 / 鞋袜配饰）与服装五个子分类上架的是真实目录里对应槽位的商品，不是空架子；
 * - 工作模式接单后，订单来自 `outfitTags` 主件（连体或上下装）并带槽位图标，订单里每一件都能在对应展架找到；
 * - 按单挑齐全部商品后打开收银台且明细与订单一致；顾客模式下加入购物篮、打开收银台后取消不会提前扣款。
 */
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { closeAllDialogs, createCharacter, dismissGuide, expect, gotoScene, openApp, readEconomy, test } from '../helpers';

const CLOTHING_SLOTS = ['dress', 'top', 'bottom', 'outerwear'];
const SHOES_ACC_SLOTS = ['shoes', 'socks', 'gloves', 'crown', 'wings'];

function iconOfSlot(slot: string): string {
  if (slot === 'bag') return '👜';
  if (slot === 'wand') return '✨';
  if (slot === 'top') return '👕';
  if (slot === 'bottom') return '👖';
  if (slot === 'outerwear') return '🧥';
  if (slot === 'shoes' || slot === 'socks' || slot === 'gloves') return '👟';
  if (slot === 'crown') return '👑';
  if (slot === 'wings') return '🪽';
  return '👗';
}

async function openBoutique(page: Parameters<typeof openApp>[0]): Promise<void> {
  await openApp(page);
  await createCharacter(page);
  await dismissGuide(page);
  await gotoScene(page, 'boutique');
  await expect(page.locator('.boutique-scene')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 25_000) });
  await expect(page.locator('[data-btq-rack]')).toHaveCount(4);
}

test.describe('55 号 E08：精品店真实目录与 outfitTags 订单', () => {
  test('四类展架按槽位上架，接单后订单全部可找到并按单挑齐进入收银台', async ({ page }, testInfo) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 240_000));
    await openBoutique(page);

    // 服装展架 + 五个子分类
    for (const filter of ['all', 'dress', 'top', 'bottom', 'outerwear']) {
      await expect(page.locator(`[data-btq-clothes-filter="${filter}"]`)).toBeVisible();
    }
    for (const filter of ['dress', 'top', 'bottom', 'outerwear']) {
      await page.locator(`[data-btq-clothes-filter="${filter}"]`).click();
      const slots = await page.locator('[data-btq-item]').evaluateAll((nodes) => nodes.map((n) => n.getAttribute('data-btq-slot')));
      expect(slots.length, `${filter} 子分类应有商品`).toBeGreaterThan(0);
      expect(new Set(slots), `${filter} 子分类只能出现 ${filter}`).toEqual(new Set([filter]));
    }
    await page.locator('[data-btq-clothes-filter="all"]').click();
    const clothingSlots = await page.locator('[data-btq-item]').evaluateAll((nodes) => nodes.map((n) => n.getAttribute('data-btq-slot') ?? ''));
    expect(clothingSlots.length).toBeGreaterThan(0);
    for (const slot of clothingSlots) expect(CLOTHING_SLOTS, `服装展架出现非服装槽位 ${slot}`).toContain(slot);

    for (const [rack, allowed] of [
      ['bags', ['bag']],
      ['handhelds', ['wand']],
      ['shoes_acc', SHOES_ACC_SLOTS],
    ] as const) {
      await page.locator(`[data-btq-rack="${rack}"]`).click();
      await expect(page.locator(`[data-btq-rack="${rack}"]`)).toHaveClass(/active/);
      const slots = await page.locator('[data-btq-item]').evaluateAll((nodes) => nodes.map((n) => n.getAttribute('data-btq-slot') ?? ''));
      expect(slots.length, `${rack} 展架不应为空`).toBeGreaterThan(0);
      for (const slot of slots) expect(allowed, `${rack} 展架出现错误槽位 ${slot}`).toContain(slot);
    }

    // 切到小店长工作模式：自动接待一位顾客并按 outfitTags 出单
    await page.locator('[data-shop-mode="work"]').click();
    const ticket = page.locator('.shop-work-ticket');
    await expect(ticket).toBeVisible({ timeout: scaledTimeout('UI_READY', 20_000) });
    const chips = page.locator('[data-btq-need]');
    const needCount = await chips.count();
    expect(needCount, 'L1 起至少点一件主件，L3 最多三件').toBeGreaterThanOrEqual(1);
    expect(needCount).toBeLessThanOrEqual(3);

    const needs: { id: string; slot: string; icon: string }[] = [];
    for (let i = 0; i < needCount; i += 1) {
      const chip = chips.nth(i);
      const id = (await chip.getAttribute('data-btq-need')) ?? '';
      const slot = (await chip.getAttribute('data-btq-slot')) ?? '';
      expect(id, '订单条目必须带物品 id').not.toBe('');
      expect([...CLOTHING_SLOTS, 'bag', 'wand', ...SHOES_ACC_SLOTS], `订单出现非售卖槽位 ${slot}`).toContain(slot);
      const text = (await chip.textContent()) ?? '';
      const icon = iconOfSlot(slot);
      expect(text.startsWith(icon), `订单条目 ${id} 图标应按槽位 ${slot} 显示 ${icon}，实际「${text}」`).toBe(true);
      expect(text).toContain('(');
      needs.push({ id, slot, icon });
    }
    // 同一单里不会出现重复物品（否则挑一件会同时勾掉两行，订单无法完成）
    expect(new Set(needs.map((n) => n.id)).size, '订单条目不应重复').toBe(needs.length);
    await page.screenshot({ path: testInfo.outputPath('55-boutique-work-ticket.png'), animations: 'disabled' });

    // 每一件都能在四个展架之一找到，并记录所在展架
    const rackOf = new Map<string, string>();
    for (const rack of ['dress', 'bags', 'handhelds', 'shoes_acc'] as const) {
      await page.locator(`[data-btq-rack="${rack}"]`).click();
      const ids = await page.locator('[data-btq-item]').evaluateAll((nodes) => nodes.map((n) => n.getAttribute('data-btq-item') ?? ''));
      for (const id of ids) if (needs.some((n) => n.id === id)) rackOf.set(id, rack);
    }
    for (const need of needs) {
      expect(rackOf.get(need.id), `订单物品 ${need.id}（${need.slot}）必须能在展架买到`).toBeTruthy();
      const expectedRack = CLOTHING_SLOTS.includes(need.slot) ? 'dress' : need.slot === 'bag' ? 'bags' : need.slot === 'wand' ? 'handhelds' : 'shoes_acc';
      expect(rackOf.get(need.id), `订单物品 ${need.id}（${need.slot}）应上架在 ${expectedRack}`).toBe(expectedRack);
    }

    // 按单依次挑选：勾选状态逐个增加，最后一件触发收银台
    let done = 0;
    for (const need of needs) {
      await page.locator(`[data-btq-rack="${rackOf.get(need.id)}"]`).click();
      const card = page.locator(`[data-btq-item="${need.id}"]`);
      await expect(card, `展架上找不到订单物品 ${need.id}`).toBeVisible();
      await card.click();
      done += 1;
      await expect(page.locator('.work-need-chip.is-done')).toHaveCount(done);
    }

    const checkout = page.locator('.modal-checkout');
    await expect(checkout).toBeVisible({ timeout: scaledTimeout('UI_READY', 20_000) });
    await expect(checkout.locator('.checkout-item-row')).toHaveCount(needCount);
    const receiptText = (await checkout.locator('.checkout-items-list').textContent()) ?? '';
    for (const need of needs) expect(receiptText, `收银台明细缺少订单物品 ${need.id}`).toContain(need.icon);
    await closeAllDialogs(page);
    await expect(checkout).toHaveCount(0);
  });

  test('顾客模式加购后打开收银台再取消：不提前扣款，购物篮保留', async ({ page }, testInfo) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 180_000));
    await openBoutique(page);
    await expect(page.locator('[data-shop-mode="customer"]')).toHaveClass(/is-active/);

    // 找一件未拥有、价格大于 0 的服装；有上衣 / 裤子这类非裙子的就优先挑它——收银台明细的图标要按槽位显示，
    // 只挑裙子的话「全是 👗」的旧实现对不对都看不出来（2026-12-16 三机验证时打工订单里是卫衣 + 牛仔裤，明细却都是 👗）。
    // 展架有六百多张卡：一次 evaluateAll 读回前 150 张的 id / 槽位 / 价格，别逐张往返（逐张读三分钟都读不完）
    const catalog = await page.locator('[data-btq-item]').evaluateAll((nodes) => nodes.slice(0, 150).map((node) => ({
      id: node.getAttribute('data-btq-item') ?? '',
      slot: node.getAttribute('data-btq-slot') ?? '',
      price: node.querySelector('.shop-item-price')?.textContent ?? '',
    })));
    const payable = catalog
      .filter((entry) => entry.id && !entry.price.includes('已拥有'))
      .map((entry) => ({ ...entry, coins: Number(/(\d+)\s*币/.exec(entry.price)?.[1] ?? 0) }))
      .filter((entry) => entry.coins > 0);
    const picked = payable.find((entry) => entry.slot !== 'dress') ?? payable[0];
    const pickedId = picked?.id ?? '';
    const pickedSlot = picked?.slot ?? '';
    const pickedPrice = picked?.coins ?? 0;
    expect(pickedId, '服装展架应至少有一件未拥有的付费商品').not.toBe('');
    expect(pickedSlot, '商品卡要带槽位').not.toBe('');
    const before = await readEconomy(page);

    await page.locator(`[data-btq-item="${pickedId}"]`).click();
    await expect(page.locator('.cart-chip')).toHaveCount(1);
    await expect(page.locator('.shop-total-pill')).toContainText(String(pickedPrice));
    await page.screenshot({ path: testInfo.outputPath('55-boutique-cart.png'), animations: 'disabled' });
    await page.locator('[data-btq-checkout="true"]').click();

    const checkout = page.locator('.modal-checkout');
    await expect(checkout).toBeVisible({ timeout: scaledTimeout('UI_READY', 20_000) });
    await expect(checkout.locator('.checkout-item-row')).toHaveCount(1);
    // 收银台明细的图标和购物篮按同一个槽位显示（不再不分槽位都是 👗）
    await expect(checkout.locator('.checkout-item-row').first(), `收银台明细的图标应按槽位 ${pickedSlot} 显示`).toContainText(iconOfSlot(pickedSlot));
    await closeAllDialogs(page);
    await expect(checkout).toHaveCount(0);
    await expect(page.locator('.cart-chip')).toHaveCount(1);

    // 取消不产生任何扣款，权威经济状态不变
    expect((await readEconomy(page)).coins).toBe(before.coins);
  });
});
