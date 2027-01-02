import { join } from 'node:path';
import type { Locator } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { townAnchors } from '../../../src/core/scene/town/townProps';
import { testWithClock } from '../clock/fixture';
import { openStageForDish, readKitchenEconomy, tapKitchenControl } from '../domains/kitchen66Fixture';
import { frameForecourt, leaveHome, visitFromTown } from '../domains/portals';
import { closeAllDialogs, expect, expectHealthyPage, goHomeZone, saveUntil, tapHomeProp, tapWhenClear } from '../helpers';

// Chloe has an actual lunch break at the plaza and is free to visit.
const test = testWithClock('12:15');

/** Measure the painted side-view leg, shoe, cushion and chair feet in the same CSS pixels. */
async function expectDiningContact(actor: Locator, chairId: string) {
  const contact = await actor.evaluate((person, id) => {
    const chair = document.querySelector(`[data-home-prop="${id}"]`)!;
    const parts = Array.from(chair.querySelectorAll(':scope > rect'), rect => rect.getBoundingClientRect());
    const cushion = parts.find(rect => rect.width > rect.height)!;
    const floor = Math.max(...parts.map(rect => rect.bottom));
    const legs = Array.from(person.querySelectorAll<SVGPathElement>('.is-seated-side > path[fill="none"][stroke-linejoin="round"]'))
      .filter(path => path.getBoundingClientRect().height > cushion.height);
    const hips = legs.map(path => path.getPointAtLength(0).matrixTransform(path.getScreenCTM()!));
    const sole = Math.max(...Array.from(person.querySelectorAll('.layer-shoe, .layer-foot'),
      foot => foot.getBoundingClientRect().bottom));
    return {
      hipOnCushion: hips.some(p => p.x >= cushion.left && p.x <= cushion.right && p.y >= cushion.top && p.y <= cushion.bottom),
      hipYs: hips.map(p => p.y), cushion: [cushion.top, cushion.bottom],
      shoeGap: Math.abs(sole - floor), halfPad: cushion.height / 2,
    };
  }, chairId);
  expect(contact, `${chairId} 髋部应落在椅垫上`).toMatchObject({ hipOnCushion: true });
  expect(contact.shoeGap, `${chairId} 鞋底与椅脚落地误差`).toBeLessThanOrEqual(contact.halfPad);
}

test('74 小屋餐访：广场结识可可，采购做饭，主人占右椅，可可走到左椅吃饭告别 @home', async ({ page }, info) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 480_000));
  const arrive = scaledTimeout('ACTOR_ARRIVED', 90_000);
  const save = scaledTimeout('SAVE_CLOUD');
  const capture = (name: string) => page.screenshot({
    path: process.env.PLAN74_MEAL_OUT ? join(process.env.PLAN74_MEAL_OUT, name + '.png') : info.outputPath(name + '.png'),
    scale: 'css',
  });
  const bought = await openStageForDish(page, 'home:tomato_egg', [['tomato', 1], ['egg', 1]], {
    beforeShopping: async () => {
      await goHomeZone(page, 'entryway');
      await leaveHome(page);
      await frameForecourt(page, townAnchors().find(a => a.id === 'plaza_bench_e_seat_2')!);
      const friend = page.locator('.world-npc[data-npc-id="chloe"]');
      await expect(friend).toBeInViewport();
      await capture('meal-01-plaza');
      await tapWhenClear(page, friend);
      const talk = page.locator('[data-oam-action="talk_chloe"]');
      if (await talk.isVisible()) await talk.tap();
      // Single chat goes straight through the public action dispatcher.
      await saveUntil(page, s => Number((s.npcs?.friendship as Record<string, number>)?.chloe) > 0,
        '可可与主人在广场当面打招呼', arrive);
      await visitFromTown(page, 'home');
    },
  });
  const stage = page.locator('[data-k66-ready="true"]');
  const assist = stage.locator('[data-k66-assist]');
  for (let i = 0; i < 100 && !(await assist.textContent())?.includes('Choose where to serve'); i++) {
    await assist.tap();
  }
  await expect(assist).toContainText('Choose where to serve');
  await assist.tap();
  await tapKitchenControl(page, '[data-k66-serve="table"]');
  await expect(assist).toContainText('Carry your dish', { timeout: save });
  await assist.tap();
  await expect(page.locator('[data-k66-session]')).toHaveCount(0, { timeout: save });
  const table = page.locator('[data-home-prop="dining"]');
  await tapHomeProp(page, 'dining');
  await expect(table.locator('[data-table-count]')).toHaveText('×1', { timeout: arrive });
  const meal = async () => {
    const { coins, physical } = await readKitchenEconomy(page);
    const portions = physical.stacks.filter(s => s.sku === 'tomato_egg' && s.location.kind === 'home_container'
      && s.location.containerId === 'dining_table').reduce((n, s) => n + s.quantity, 0);
    return { coins, portions, visit: physical.kitchenV1?.visit?.status ?? null };
  };
  expect(await meal()).toEqual({ coins: bought.coins, portions: 1, visit: null });
  await tapHomeProp(page, 'kitchen_chair');
  const player = page.locator('[data-entity="player"][data-seat-kind="chair"]');
  await expect(player).toHaveAttribute('data-facing', 'right', { timeout: arrive });
  await expectDiningContact(player, 'kitchen_chair');
  await tapHomeProp(page, 'kitchen_chair_right');
  await expect(player).toHaveAttribute('data-facing', 'left', { timeout: arrive });
  await page.locator('[data-open-phone="true"]').tap();
  const phone = page.locator('[data-star-phone-modal="true"]');
  await phone.locator('[data-sp-app="contacts"]').tap();
  await phone.locator('[data-sp-contact="chloe"]').tap();
  await expect(phone.locator('[data-sp-meal-state]')).toHaveAttribute('data-sp-meal-state', 'ready');
  await phone.locator('[data-sp-meal-invite="chloe"]').tap();
  await expect(phone.locator('[data-sp-meal-state="coming"]')).toBeVisible({ timeout: save });
  await capture('meal-02-coming');
  await closeAllDialogs(page);
  const guest = page.locator('.world-npc[data-npc-id="chloe"][data-map-id="home"]');
  await expect(guest).toHaveCount(1, { timeout: arrive });
  await expect(guest).toHaveAttribute('data-meal-chair', 'kitchen_chair', { timeout: arrive });
  await expect(guest).toHaveAttribute('data-meal-visit', 'seated', { timeout: arrive });
  await expect(guest).toHaveClass(/is-seated/);
  await expect(guest).toHaveAttribute('data-facing', 'right');
  await expect(player).toHaveAttribute('data-facing', 'left');
  await expectDiningContact(player, 'kitchen_chair_right');
  await expectDiningContact(guest, 'kitchen_chair');
  expect(await meal()).toEqual({ coins: bought.coins, portions: 1, visit: 'seated' });
  await capture('meal-03-seated');
  await tapHomeProp(page, 'dining');
  const dishes = page.locator('[data-oam-action="table_dishes"]');
  if (await dishes.isVisible()) await dishes.tap();
  await page.locator('[data-meal-plate]').tap({ timeout: arrive });
  await page.locator('[data-meal-action="gift"]').tap({ timeout: arrive });
  await expect(guest).toHaveAttribute('data-meal-visit', 'eating', { timeout: save });
  await expect(guest.locator('[data-gesture="taste"] [data-gesture-prop="spoon"]')).toBeVisible();
  await capture('meal-04-taste');
  await expectDiningContact(guest, 'kitchen_chair');
  expect(await meal()).toEqual({ coins: bought.coins, portions: 0, visit: 'served' });
  await expect(table.locator('[data-table-empty]')).toHaveCount(1);
  await expect(guest).toHaveAttribute('data-meal-visit', 'farewell', { timeout: scaledTimeout('ACTOR_ARRIVED', 45_000) });
  await expect(guest.locator('[data-gesture="wave"]')).toHaveCount(1);
  await capture('meal-05-farewell');
  await expectDiningContact(guest, 'kitchen_chair');
  await expect(guest).not.toHaveClass(/is-seated/, { timeout: arrive });
  await goHomeZone(page, 'entryway');
  await expect(guest).toHaveCount(0, { timeout: arrive });
  await expect.poll(meal, { timeout: save }).toEqual({ coins: bought.coins, portions: 0, visit: null });
  await capture('meal-06-departed');
  await expectHealthyPage(page);
});
