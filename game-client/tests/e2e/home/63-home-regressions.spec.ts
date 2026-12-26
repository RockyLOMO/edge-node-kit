import { expect, expectClip, goHomeZone, lastClipAfter, tapHomeProp, test, waitActorArrived } from '../helpers';
import { openScene, whenSettled } from '../domains/fixture';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';

test('63 home · stable pages, shoes and real fridge states @home', async ({ page }, info) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 120000));
  await openScene(page);
  await page.screenshot({ path: info.outputPath('01-living.png') });
  await goHomeZone(page, 'entryway');
  const cabinet = page.locator('[data-home-prop="entryway_shoe_cabinet"]');
  await whenSettled(cabinet);
  await expectClip(page, 'I want to try this on.', () => cabinet.tap());
  const menu = page.locator('[data-object-menu="true"]');
  await expect(menu).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED') });
  await page.screenshot({ path: info.outputPath('02-shoes.png') });
  const size = () => menu.evaluate(el => [(el as HTMLElement).offsetWidth, (el as HTMLElement).offsetHeight]);
  const first = await size();
  expect(first[0]).toBeLessThanOrEqual(368);
  expect(first[1]).toBeLessThan(380);
  const next = menu.locator('[data-oam-item-next]');
  const header = menu.locator('.oam-head');
  await expect(header.locator('[data-oam-more]')).toContainText('查看更多');
  await expect(header.locator('[data-oam-close]')).toBeVisible();
  await expect(menu.locator('[data-oam-action], [data-oam-tab]')).toHaveCount(0);
  const tiles = menu.locator('[data-oam-item-grid] > button');
  expect(await tiles.count()).toBeGreaterThan(4);
  expect(await tiles.evaluateAll(nodes => new Set(nodes.map(node => (node as HTMLElement).offsetTop)).size)).toBe(2);
  for (let i = 0; i < 10 && await next.isVisible() && await next.isEnabled(); i++) {
    await next.tap();
    expect(await size()).toEqual(first);
  }
  await header.locator('[data-oam-close]').tap();
  await expect(menu).toBeHidden();
  await goHomeZone(page, 'bedroom');
  await tapHomeProp(page, 'wardrobe');
  await expect(header.locator('[data-oam-close]')).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED') });
  await expect(menu.locator('[data-oam-action]')).toHaveCount(0);
  await menu.locator('[data-oam-tab="bottom"]').tap();
  expect((await size())[0]).toBeGreaterThanOrEqual(320);
  await expect(menu.locator('[data-oam-item-grid]')).toHaveClass(/cols-4/);
  await expect(header).toContainText('Wardrobe');
  await page.screenshot({ path: info.outputPath('02-wardrobe.png') });
  await header.locator('[data-oam-more]').tap();
  const wardrobe = page.locator('.wardrobe-shell[data-mode="wardrobe"]');
  await expect(wardrobe).toBeVisible();
  await expect(wardrobe.locator('[data-wb-cat="bottom"]')).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Escape');
  await expect(wardrobe).toBeHidden();
  await goHomeZone(page, 'kitchen');
  const fridge = page.locator('[data-home-prop="fridge"]');
  for (const action of ['open', 'close']) {
    await tapHomeProp(page, 'fridge');
    await waitActorArrived(page, 'builtin:fridge');
    const clip = await lastClipAfter(page, async () => {
      await menu.locator(`[data-oam-action="${action}"]`).click();
      await page.locator('[data-home-prop="dining"]').dispatchEvent('pointerover', { pointerType: 'mouse' });
    });
    expect(clip).toContain(action);
    await expect(fridge.locator('[data-fridge-open]')).toHaveCount(action === 'open' ? 1 : 0);
    await page.screenshot({ path: info.outputPath(`03-fridge-${action}.png`) });
  }
});

test('63 home · sing, jump, seated legs and toilet speech @home', async ({ page }, info) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 120000));
  await openScene(page);
  const player = page.locator('[data-entity="player"]');
  const panel = page.locator('[data-target-id="actor:player"]');
  for (const id of ['sing', 'jump', 'sit_floor', 'stand_up']) {
    await player.dispatchEvent('click');
    await expect(panel).toBeVisible();
    const action = panel.locator(`[data-oam-action="${id}"]`);
    const size = await panel.evaluate(el => [el.clientWidth, el.clientHeight]);
    for (let i = 0; i < 4 && !await action.isVisible(); i++) {
      await panel.locator('[data-oam-next]').tap();
      expect(await panel.evaluate(el => [el.clientWidth, el.clientHeight])).toEqual(size);
    }
    await action.tap();
    await expect(panel).toBeHidden();
    if (id === 'sing') {
      await expect(player.locator('[data-disco-ball]')).toBeVisible();
      await expect(player.locator('[data-microphone]:visible')).toHaveCount(1);
    }
    if (id === 'sit_floor') await expect(player.locator('[data-seiza]:visible')).toHaveCount(1);
    if (id === 'jump') await expect(player.locator('.rig-legs:visible')).toHaveCount(1);
    await page.screenshot({ path: info.outputPath(`04-${id}.png`) });
  }
  await goHomeZone(page, 'bathroom');
  await tapHomeProp(page, 'bath_toilet');
  await waitActorArrived(page, 'builtin:bath_toilet');
  await expectClip(page, 'I need to pee.', async () => {
    await page.locator('[data-oam-action="pee"]').click();
    await page.locator('[data-home-prop="bath_tub"]').dispatchEvent('pointerover', { pointerType: 'mouse' });
  });
  await expect(page.locator('[data-seat-kind="toilet"]')).toBeVisible();
  await page.screenshot({ path: info.outputPath('05-toilet.png') });
});
