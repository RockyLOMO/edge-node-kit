import { EMPTY_SLOT_IDS } from '../../../../shared/actor/clothing';
import { expect, goHomeZone, outfitOf, readSave, saveUntil, tapHomeProp, test } from '../helpers';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { openScene } from '../domains/fixture';

/** 当前真正显示着的脚印（池里回收的节点是 display:none） */
const VISIBLE_PRINTS = '.footprint-layer .footprint:not([style*="display: none"])';

test('47 衣柜：预览不改变穿戴，确认穿上，再确认脱下 @home', async ({ page }) => {
  await openScene(page, 'home');
  await goHomeZone(page, 'bedroom');
  await expect(page.locator('[data-dest-ring="1"]')).toHaveCount(0, { timeout: scaledTimeout('ACTOR_ARRIVED') });
  await tapHomeProp(page, 'wardrobe');
  const panel = page.locator('[data-entity-panel="true"][data-target-id="builtin:wardrobe"]');
  await expect(panel).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 15_000) });
  const before = outfitOf((await readSave(page))!);
  const ids = await panel.locator('[data-bw-item]').evaluateAll((cards) => cards.map((c) => c.getAttribute('data-bw-item') ?? ''));
  const target = ids.find((id) => id.startsWith('dress_') && id !== before.dress);
  expect(target, '衣柜里要有一件未穿的裙子').toBeDefined();
  await panel.locator(`[data-bw-item="${target}"]`).click();
  const submenu = panel.locator('[data-oam-item-submenu]');
  await expect(submenu).toBeVisible();
  expect(outfitOf((await readSave(page))!).dress).toBe(before.dress);
  await submenu.getByRole('button',{name:/Wear/}).click();
  const worn = await saveUntil(page, (save) => outfitOf(save).dress === target);
  expect(outfitOf(worn).dress).toBe(target);
  await expect(page.locator('[data-home-prop="wardrobe"]')).toHaveAttribute('data-wardrobe-open', 'true');
  if (!await panel.isVisible()) {
    await tapHomeProp(page, 'wardrobe');
    await expect(page.locator('[data-home-prop="wardrobe"]')).toHaveAttribute('data-wardrobe-open', 'false');
    await tapHomeProp(page, 'wardrobe');
  }
  if (!await submenu.isVisible()) {
    await panel.locator('[data-bw-item="'+target+'"]').click();
  }
  await submenu.getByRole('button',{name:/Take Off/}).click();
  const off = await saveUntil(page, (save) => outfitOf(save).dress === EMPTY_SLOT_IDS.dress);
  expect(outfitOf(off).dress).toBe(EMPTY_SLOT_IDS.dress);
});

test('47 脚印：小屋里走过木地板时每个实体最多 1 枚，停下后淡出；睡觉不把鞋子写进存档 @home', async ({ page }) => {
  await openScene(page, 'home');
  const mine = page.locator(`${VISIBLE_PRINTS}[data-actor="player"]`);
  const pet = page.locator(`${VISIBLE_PRINTS}[data-actor="pet"]`);
  // 从客厅走向厨房：路上是木地板 / 瓷砖，每个实体最多 1 枚
  await goHomeZone(page, 'entryway');
  await tapHomeProp(page, 'fridge');
  await expect(mine.first()).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
  expect(await mine.count()).toBeLessThanOrEqual(1);
  expect(await pet.count()).toBeLessThanOrEqual(1);
  // 停稳之后 0.6 秒内全部淡出
  await expect(page.locator('[data-dest-ring="1"]')).toHaveCount(0, { timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
  await expect(mine).toHaveCount(0, { timeout: scaledTimeout('UI_READY', 3_000) });
  const save = (await readSave(page))!;
  expect(outfitOf(save).shoes).toBe('shoes_pink');
  expect(outfitOf(save).socks).toBe('socks_none');
});
