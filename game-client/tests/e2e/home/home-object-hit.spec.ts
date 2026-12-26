import { expect, goHomeZone, tapHomeProp, test, waitActorArrived } from '../helpers';
import { openScene } from '../domains/fixture';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';

test('小屋实物边缘与空白分离，浴缸前壳可点，餐桌两侧都能坐下 @home', async ({ page }, info) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 100_000));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openScene(page);
  for (const zone of ['living', 'entryway', 'kitchen', 'bedroom', 'bathroom'] as const) {
    await goHomeZone(page, zone);
    await page.screenshot({ path: info.outputPath(zone + '.png'), scale: 'css' });
  }
  const tub = page.locator('[data-home-prop="bath_tub"]');
  const hits = await tub.evaluate((el) => {
    const matrix = (el as SVGGraphicsElement).getScreenCTM()!;
    return [[-44, -65], [44, -2], [0, -18]].map(([u, v]) => {
      const { x, y } = new DOMPoint(u, v).matrixTransform(matrix);
      return { x, y, hit: document.elementFromPoint(x, y)?.closest('[data-home-prop]')?.getAttribute('data-home-prop') };
    });
  });
  expect(hits.map(({ hit }) => hit)).toEqual([undefined, undefined, 'bath_tub']);
  await page.touchscreen.tap(hits[2].x, hits[2].y);
  const bubble = page.locator('.world-bubble[data-bubble-tag="word-click"]');
  await expect(bubble).toContainText('I want to take a bath.');
  await expect(bubble).toBeInViewport({ ratio: 1 });
  await expect(bubble).toHaveAttribute('aria-live', 'polite');
  await page.screenshot({ path: info.outputPath('bathroom-press.png'), scale: 'css' });
  await waitActorArrived(page, 'builtin:bath_tub');
  await page.keyboard.press('Escape');
  await goHomeZone(page, 'kitchen');
  await expect(tub).toHaveAttribute('data-offscreen', 'true');
  const table = page.locator('[data-home-prop="dining"]');
  await expect(table).toBeVisible();
  await expect(table.locator('[data-table-empty]')).toHaveCount(1);
  for (const [id, facing] of [['kitchen_chair', 'right'], ['kitchen_chair_right', 'left']]) {
    await tapHomeProp(page, id);
    const seat = page.locator(`[data-entity="player"][data-seat-kind="chair"][data-facing="${facing}"]`);
    await expect(seat).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 25_000) });
    await page.screenshot({ path: info.outputPath(id + '.png'), scale: 'css' });
  }

  await goHomeZone(page, 'living');
  const curtains = page.locator('[data-curtains="1"]');
  const panels = await curtains.evaluate(el => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return [.1, .5, .9].map(ratio => {
      const point = { x: x + width * ratio, y: y + height / 2 };
      const target = document.elementFromPoint(point.x, point.y);
      return { ...point, curtain: el.contains(target), glass: target?.hasAttribute('data-window-glass') };
    });
  });
  expect(panels.map(p => p.curtain)).toEqual([true, false, true]);
  expect(panels[1].glass).toBe(true);
  const panelPath = await curtains.locator('[data-scene-hit]').getAttribute('d');
  expect(panelPath?.match(/M/g)).toHaveLength(2);
  await page.touchscreen.tap(panels[2].x, panels[2].y);
  await expect(page.locator('[data-scene-outline="press"][data-item-id="curtains-1"] path')).toHaveAttribute('d', panelPath!);
  await page.screenshot({ path: info.outputPath('curtain-press.png'), scale: 'css' });
  await expect(curtains).toHaveAttribute('data-open', 'false', { timeout: scaledTimeout('ACTOR_ARRIVED', 25_000) });

  await goHomeZone(page, 'bedroom');
  const lamp = page.locator('[data-bedroom-lamp]');
  const lampPath = await lamp.locator('[data-scene-hit]').getAttribute('d');
  await lamp.tap();
  await expect(page.locator('[data-scene-outline="press"][data-item-id="bedroom_nightstand"] path')).toHaveAttribute('d', lampPath!);
  await expect(page.locator('[data-scene-outline="collision"][data-item-id="bedroom_nightstand"]')).toBeVisible();
  await page.screenshot({ path: info.outputPath('lamp-press.png'), scale: 'css' });
  await expect(lamp).toHaveAttribute('data-light-on', 'true', { timeout: scaledTimeout('ACTOR_ARRIVED', 25_000) });
});
