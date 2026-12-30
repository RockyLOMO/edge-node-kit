import type { Locator, Page, TestInfo } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import {
  closeAllDialogs, expect, expectHealthyPage, goHomeZone, readEconomy, readSave, reloadAndContinue, saveUntil,
  swipeTouch, tapHomeProp, tapWhenClear, waitForSceneCameraSettled,
} from '../helpers';
import { openScene } from '../domains/fixture';
import { TOWN_CENTER } from '../../../src/core/scene/town/townLayout';
import { TOWN_ACTIVITY_ANCHORS } from '../../../src/core/scene/town/townProps';
import { frameForecourt, leaveHome, visitFromTown } from '../domains/portals';
import {
  dismissRouteSticker, focusMarketStation, leaveSupermarket, openMarketCounterMenu, openMarketSkuMenu, tapMarketStation,
} from '../domains/shopping';
import { viewFashionArea } from '../boutique/fixture';

export const FIRST_WALK_STORY = 'story74_first_walk' as const;
export const APPLE_STORY = 'story74_apple' as const;
export const RIBBON_STORY = 'story74_ribbon' as const;
export const HOME_LIGHT_STORY = 'story74_home_light' as const;

export const RESIDENT_MEMORIES = {
  story74_first_walk: { id: 'resident.claire.fountain_star', npc: 'claire', prop: 'routeMap', en: 'Look at the star!' },
  story74_apple: { id: 'resident.leo.red_apple', npc: 'leo', prop: 'apple', en: 'The apple is red.' },
  story74_ribbon: { id: 'resident.iris.ribbon_bow', npc: 'iris', prop: 'swatch', en: 'I like this bow.' },
  story74_home_light: { id: 'resident.claire.home_light', npc: 'claire', prop: 'litWindow', en: 'The light is on.' },
} as const;

export type StoryKey = keyof typeof RESIDENT_MEMORIES;

export function watchUnhandled(page: Page): string[] {
  const problems: string[] = [];
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error' && /Uncaught \(in promise\)|Unhandled/.test(message.text())) {
      problems.push(`console: ${message.text().slice(0, 200)}`);
    }
  });
  return problems;
}

export async function captureEpilogue(page: Page, info: TestInfo, key: StoryKey, suffix = ''): Promise<void> {
  const { id, npc, prop } = RESIDENT_MEMORIES[key];
  const cue = page.locator(`[data-npc-id="${npc}"] [data-resident-epilogue="${id}"][data-memory-ready="true"]`);
  await expect(cue).toBeInViewport({ timeout: scaledTimeout('UI_READY', 12_000) });
  await expect(cue).toHaveAttribute('data-memory-prop', prop);
  await expect(cue).toHaveAttribute('pointer-events', 'none');
  await page.screenshot({ path: info.outputPath(`${key}${suffix}-epilogue.png`) });
}

export async function mayorMemories(
  page: Page,
  info: TestInfo,
  stories: readonly StoryKey[],
  screenshot?: string,
): Promise<void> {
  await page.locator('[data-open-phone="true"]').tap();
  const phone = page.locator('[data-star-phone-modal="true"]');
  await phone.locator('[data-sp-app="contacts"]').tap();
  await phone.locator('[data-sp-contact="claire"]').tap();
  const detail = phone.locator('[data-sp-contact-detail="claire"]');
  await expect(detail.locator('[data-sp-contact-story] [data-beat-id]')).toHaveCount(1);
  await expect(detail.locator('[data-resident-memory]')).toHaveCount(stories.length);
  for (const key of stories) {
    const line = detail.locator(`[data-resident-memory="${RESIDENT_MEMORIES[key].id}"]`);
    await expect(line).toContainText(RESIDENT_MEMORIES[key].en);
    await line.scrollIntoViewIfNeeded();
    await expect(line).toBeInViewport();
  }
  if (!stories.length) await expect(detail.locator('[data-beat-id="resident.claire.after"]')).toHaveCount(0);
  if (screenshot) await page.screenshot({ path: info.outputPath(screenshot) });
  await closeAllDialogs(page);
}

export async function expectMayorInReach(page: Page): Promise<void> {
  const distance = await page.locator('.town-2d-svg').evaluate((svg: SVGSVGElement) => {
    const inverse = svg.getScreenCTM()!.inverse();
    const foot = (selector: string) => new DOMPoint(0, 0)
      .matrixTransform(svg.querySelector<SVGGElement>(selector)!.getScreenCTM()!)
      .matrixTransform(inverse);
    const player = foot('[data-town-player="true"]');
    const mayor = foot('.world-npc[data-npc-id="claire"]');
    return Math.hypot(player.x - mayor.x, player.y - mayor.y);
  });
  expect(distance, '面对面走近镇长，不能重叠').toBeGreaterThanOrEqual(40);
  expect(distance, '脚点必须在镇长的实际对话距离内').toBeLessThanOrEqual(64);
}

export async function openWishes(page: Page): Promise<Locator> {
  await page.locator('[data-open-phone="true"]').tap();
  const phone = page.locator('[data-star-phone-modal="true"]');
  await phone.locator('[data-sp-app="wishes"]').tap();
  await expect(phone.locator('[data-sp-screen="wishes"]')).toBeVisible();
  return phone;
}

export function atQuestStep(
  page: Page,
  id: string,
  step: '01' | '02' | '03',
  timeout?: number,
) {
  return saveUntil(
    page,
    save => save.quests.some(q => q.templateId === id && q.stepId === `${id}.${step}`),
    `${id} 等待第 ${step} 步`,
    timeout,
  );
}

export async function startStoryFromWishes(
  page: Page,
  phone: Locator,
  id: string,
  timeout?: number,
): Promise<void> {
  const offer = phone.locator(`[data-sp-story="${id}"]`);
  await offer.tap();
  await atQuestStep(page, id, '01', timeout);
  await expect(offer).toHaveCount(0);
}

export async function deliverStory(
  page: Page,
  info: TestInfo,
  id: StoryKey,
  step: '02' | '03',
  arrivalTimeout: number,
  suffix = '',
): Promise<void> {
  const action = page.locator(`[data-oam-action="quest_delivery_${id}"]`);
  await expect(action).toBeVisible({ timeout: arrivalTimeout });
  if (id === HOME_LIGHT_STORY) await expectMayorInReach(page);
  // Meeting someone or opening the menu must not submit the story on its own.
  await atQuestStep(page, id, step, arrivalTimeout);
  await expect(page.locator('[data-resident-epilogue]')).toHaveCount(0);
  await page.screenshot({ path: info.outputPath(`${id}${suffix}-delivery.png`) });
  await action.tap();
  await captureEpilogue(page, info, id, suffix);
  const done = await saveUntil(page, save => (save.progress?.storyFlags as Record<string, boolean>)?.[`done:${id}`] === true);
  expect(done.quests.some(q => q.templateId === id)).toBe(false);
}

export async function completeFirstWalk(
  page: Page,
  info: TestInfo,
  prefix = '',
): Promise<{ phone: Locator; wishes: () => Promise<Locator> }> {
  await openScene(page, 'town');
  const town = '[data-town-stage="true"]';
  const player = page.locator('[data-town-player="true"]');
  const before = await player.getAttribute('transform');
  const wishes = () => openWishes(page);
  const phone = await wishes();
  await phone.locator(`[data-sp-story="${FIRST_WALK_STORY}"]`).tap();
  await atQuestStep(page, FIRST_WALK_STORY, '01');
  await closeAllDialogs(page);
  await expect(player).toHaveAttribute('transform', before!);
  // Only move the camera. The subsequent physical tap is what starts the walk.
  await frameForecourt(page, TOWN_CENTER);
  const fountain = page.locator('[data-prop="fountain"] > rect[fill="transparent"]').first();
  await expect(fountain).toBeInViewport();
  await page.screenshot({ path: info.outputPath(`${prefix}first-walk-plaza.png`) });
  await tapWhenClear(page, fountain);
  await atQuestStep(page, FIRST_WALK_STORY, '02');
  await reloadAndContinue(page, town);
  await atQuestStep(page, FIRST_WALK_STORY, '02');
  await mayorMemories(page, info, []);
  await atQuestStep(page, FIRST_WALK_STORY, '02');
  await frameForecourt(page, TOWN_ACTIVITY_ANCHORS.find(a => a.id === 't_mayor')!);
  const mayor = page.locator('[data-npc-id="claire"]').first();
  await expect(mayor).toBeInViewport();
  await tapWhenClear(page, mayor);
  const talk = page.locator('[data-oam-action="talk_claire"]');
  if (await talk.isVisible()) await talk.tap();
  const deliver = page.locator(`[data-oam-action="quest_delivery_${FIRST_WALK_STORY}"]`);
  await expect(deliver).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
  await expectMayorInReach(page);
  await atQuestStep(page, FIRST_WALK_STORY, '02');
  await page.screenshot({ path: info.outputPath(`${prefix}first-walk-delivery.png`) });
  await expect(page.locator('[data-resident-epilogue]')).toHaveCount(0);
  await deliver.tap();
  await captureEpilogue(page, info, FIRST_WALK_STORY, prefix ? `-${prefix.replace(/-$/, '')}` : '');
  await saveUntil(page, save => (save.progress?.storyFlags as Record<string, boolean>)?.[`done:${FIRST_WALK_STORY}`] === true);
  expect((await readSave(page))?.quests.some(q => q.templateId === FIRST_WALK_STORY)).toBe(false);
  await mayorMemories(page, info, [FIRST_WALK_STORY], `${prefix}first-walk-memory.png`);
  await wishes();
  for (const id of ['apple', 'ribbon']) await expect(phone.locator(`[data-sp-story="story74_${id}"]`)).toHaveCount(1);
  await expect(phone.locator(`[data-sp-story="${HOME_LIGHT_STORY}"]`)).toHaveCount(0);
  await expectHealthyPage(page);
  return { phone, wishes };
}

export async function completeAppleBranch(
  page: Page,
  info: TestInfo,
  arrivalTimeout: number,
  opts: { expectRibbonStep?: '01'; suffix?: string } = {},
): Promise<void> {
  const suffix = opts.suffix ?? '';
  await visitFromTown(page, 'supermarket');
  await expect(page.locator('[data-market-scene="v5-2d"]')).toBeVisible();
  await dismissRouteSticker(page);
  const status = page.locator('[data-scene-status-slot="true"]');
  const before = await readEconomy(page);
  // The one-way gate requires a borrowed cart even when just looking.
  await tapMarketStation(page, 'cart_rack');
  await expect(status).toContainText(/Cart \(0\)|购物车\(0\)/);
  await atQuestStep(page, APPLE_STORY, '01', arrivalTimeout);
  const { menu } = await openMarketSkuMenu(page, 'apple');
  await expect(menu).toBeVisible();
  await atQuestStep(page, APPLE_STORY, '02', arrivalTimeout);
  await page.screenshot({ path: info.outputPath(`${suffix}apple-observed.png`) });
  await openMarketCounterMenu(page);
  await deliverStory(page, info, APPLE_STORY, '02', arrivalTimeout, suffix);
  if (opts.expectRibbonStep) await atQuestStep(page, RIBBON_STORY, opts.expectRibbonStep, arrivalTimeout);
  await openMarketCounterMenu(page);
  await page.locator('[data-oam-action="leo_empty_pass"]').tap();
  await expect(status).toContainText(/No-Purchase Exit|空车放行/);
  await focusMarketStation(page, 'cart_return', 360);
  await tapMarketStation(page, 'cart_return');
  await expect(page.locator('.market-player .prop-cart-side, .market-player .prop-cart-up, .market-player .prop-cart-down')).toHaveCount(0);
  await leaveSupermarket(page);
  const after = await readEconomy(page);
  expect(after.coins).toBe(before.coins);
  expect(after.pantry.apple).toBe(before.pantry.apple);
}

export async function completeRibbonBranch(
  page: Page,
  info: TestInfo,
  arrivalTimeout: number,
  opts: { expectAppleStep?: '01'; suffix?: string } = {},
): Promise<void> {
  const suffix = opts.suffix ?? '';
  await visitFromTown(page, 'boutique');
  const room = await viewFashionArea(page, [], 'window');
  await room.locator('[data-boutique-station="window"]').tap();
  const bow = page.locator('[data-oam-action]').filter({ hasText: 'Look at the bow' });
  await expect(bow).toBeVisible();
  await atQuestStep(page, RIBBON_STORY, '01', arrivalTimeout);
  await bow.tap();
  await atQuestStep(page, RIBBON_STORY, '02', arrivalTimeout);
  await viewFashionArea(page, ['checkout'], 'checkout');
  // Iris stands behind the till, above the initial checkout view. Drag down the aisle to see her.
  const world = await room.locator('.btq-world').boundingBox();
  if (!world) throw new Error('时尚馆画面未显示');
  const aisle = world.x + world.width * .37;
  await swipeTouch(page, { x: aisle, y: world.y + world.height * .37 }, { x: aisle, y: world.y + world.height * .82 });
  await waitForSceneCameraSettled(page, '.btq-world', 'viewBox');
  const iris = room.locator('[data-npc-id="iris"]').first();
  await expect(iris).toBeInViewport();
  await iris.tap();
  await deliverStory(page, info, RIBBON_STORY, '02', arrivalTimeout, suffix);
  if (opts.expectAppleStep) await atQuestStep(page, APPLE_STORY, opts.expectAppleStep, arrivalTimeout);
  await viewFashionArea(page, ['window'], 'door');
  await room.locator('[data-boutique-station="door"]').tap();
  await expect(page.locator('.town-2d-svg')).toBeVisible({ timeout: arrivalTimeout });
}

export async function turnOnHomeLightAndLeave(
  page: Page,
  info: TestInfo,
  arrivalTimeout: number,
  opts: { checkGuideBook?: boolean; suffix?: string } = {},
): Promise<void> {
  const suffix = opts.suffix ?? '';
  await visitFromTown(page, 'home');
  await goHomeZone(page, 'bedroom');
  const lamp = page.locator('[data-bedroom-lamp="true"]');
  await expect(lamp).toBeInViewport();
  if (await lamp.getAttribute('data-light-on') === 'true') {
    await lamp.tap();
    await expect(lamp).toHaveAttribute('data-light-on', 'false', { timeout: arrivalTimeout });
  }
  await atQuestStep(page, HOME_LIGHT_STORY, '01', arrivalTimeout);
  await lamp.tap();
  await expect(lamp).toHaveAttribute('data-light-on', 'true', { timeout: arrivalTimeout });
  await atQuestStep(page, HOME_LIGHT_STORY, '02', arrivalTimeout);
  await page.screenshot({ path: info.outputPath(`${suffix}home-light-on.png`) });
  // The entrance is culled while viewing the bedroom. Pan there before looking up its live door.
  await goHomeZone(page, 'entryway');
  if (opts.checkGuideBook !== false) {
    await tapHomeProp(page, 'town_guide_book');
    const book = page.locator('[data-town-guide-book="true"]');
    await book.locator('[data-tgb-tab="residents"]').tap();
    await expect(book.locator('[data-resident-memory]')).toHaveCount(3);
    for (const key of [FIRST_WALK_STORY, APPLE_STORY, RIBBON_STORY] as const) {
      const { id, npc, en } = RESIDENT_MEMORIES[key];
      await expect(book.locator(`[data-tgb-resident="${npc}"] [data-resident-memory="${id}"]`)).toContainText(en);
    }
    await expect(book.locator(`[data-resident-memory="${RESIDENT_MEMORIES[HOME_LIGHT_STORY].id}"]`)).toHaveCount(0);
    await page.screenshot({ path: info.outputPath(`${suffix}before-light-guide.png`) });
    await closeAllDialogs(page);
    await atQuestStep(page, HOME_LIGHT_STORY, '02', arrivalTimeout);
  }
  await leaveHome(page);
  await atQuestStep(page, HOME_LIGHT_STORY, '03', arrivalTimeout);
}

export async function openMayorDeliveryMenu(
  page: Page,
  id: StoryKey,
  arrivalTimeout: number,
): Promise<Locator> {
  await frameForecourt(page, TOWN_ACTIVITY_ANCHORS.find(a => a.id === 't_mayor')!);
  const mayor = page.locator('[data-npc-id="claire"]').first();
  await expect(mayor).toBeInViewport();
  await mayor.tap();
  const talk = page.locator('[data-oam-action="talk_claire"]');
  if (await talk.isVisible()) await talk.tap();
  const deliver = page.locator(`[data-oam-action="quest_delivery_${id}"]`);
  await expect(deliver).toBeVisible({ timeout: arrivalTimeout });
  await expectMayorInReach(page);
  return deliver;
}
