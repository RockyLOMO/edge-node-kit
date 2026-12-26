import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { TOWN_CENTER, townBuildingById } from '../../../src/core/scene/town/townLayout';
import { TOWN_ACTIVITY_ANCHORS } from '../../../src/core/scene/town/townProps';
import { testWithClock } from '../clock/fixture';
import { openScene } from '../domains/fixture';
import { frameForecourt } from '../domains/portals';
import { playerWorld, walkTownTo } from '../domains/townWalk';
import { expect, expectHealthyPage, readSave, tapWhenClear } from '../helpers';

const test = testWithClock('10:30');

test('街角偶遇可忽略或回应，重听不换句，不代替居民任务 @town', async ({ page }, info) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 150_000));
  await openScene(page, 'town');
  const before = await readSave(page);
  const mayor = TOWN_ACTIVITY_ANCHORS.find(a => a.id === 't_mayor')!;
  const start = await playerWorld(page);
  const home = townBuildingById('home')!;
  expect(Math.hypot(start.x - home.doorX, start.y - home.doorY)).toBeLessThan(80);
  // Frame the west path by touch. The centre of the square is covered by the fountain.
  await frameForecourt(page, { x: mayor.x - 64, y: mayor.y });
  await expect(page.locator('[data-npc-id="claire"]').first()).toBeInViewport();
  expect(await playerWorld(page)).toEqual(start);
  await walkTownTo(page, { x: mayor.x - 150, y: mayor.y - 68 },
    { sprint: true, arriveWithin: 48, settleMs: scaledTimeout('ACTOR_ARRIVED', 80_000) });
  const target = await page.locator('.town-2d-svg').evaluate((svg, p) => {
    const matrix = (svg as SVGSVGElement).getScreenCTM()!;
    for (const dx of [-55, -49, -61]) for (const dy of [0, -24, 14]) {
      const { x, y } = new DOMPoint(p.x + dx, p.y + dy).matrixTransform(matrix);
      const hit = document.elementFromPoint(x, y);
      if (hit?.closest('.town-2d-svg') && !hit.closest('.is-interactive,[data-npc-id],.town-2d-star,.town-animal,[data-prop],.town-bus')) return { x, y };
    }
    throw new Error('Town ground is covered beside the welcome spot');
  }, { x: mayor.x, y: mayor.y });
  await page.touchscreen.tap(target.x, target.y);
  const bubble = page.locator('.dialogue-aside[data-open="true"]');
  await expect(bubble).toBeVisible({ timeout: scaledTimeout('UI_READY', 12_000) });
  await expect(bubble).toHaveAttribute('data-speaker', 'npc');
  const line = bubble.locator('.dialogue-aside-line');
  const reply = bubble.locator('.dialogue-aside-reply');
  const id = await bubble.getAttribute('data-variant');
  expect(id).toMatch(/^town74-e\d{2}-npc-[ab]$/);
  const position = await playerWorld(page);
  for (const button of [line, reply]) {
    const rect = await button.boundingBox();
    expect(rect?.width).toBeGreaterThanOrEqual(44);
    expect(rect?.height).toBeGreaterThanOrEqual(44);
  }
  await line.tap();
  await expect(bubble).toHaveAttribute('data-variant', id!);
  await page.screenshot({ path: info.outputPath('street-greeting.png') });
  await reply.tap();
  await expect(bubble).toHaveAttribute('data-speaker', 'player');
  await expect(bubble).toHaveAttribute('data-variant', id!.replace('-npc-', '-player-'));
  await expect(reply).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('street-reply.png') });
  expect(await playerWorld(page)).toEqual(position);
  const after = await readSave(page);
  expect(after?.quests).toEqual(before?.quests);
  expect(after?.npcs).toEqual(before?.npcs);
  expect(after?.inventory).toEqual(before?.inventory);

  await frameForecourt(page, TOWN_CENTER);
  await expect(bubble).toHaveCount(0);
  const fountain = page.locator('[data-prop="fountain"] > rect[fill="transparent"]');
  await expect(fountain).toBeInViewport();
  await tapWhenClear(page, fountain);
  await expect(page.locator('[data-street="fountain"]')).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 12_000) });
  await page.screenshot({ path: info.outputPath('street-fountain.png') });
  await expect(page.locator('[data-street="fountain"]')).toHaveCount(0);
  expect((await readSave(page))?.quests).toEqual(before?.quests);
  await expectHealthyPage(page);
});
