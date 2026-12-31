import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { fastTestWithClock, testWithClock } from '../clock/fixture';
import { closeAllDialogs, expect, expectHealthyPage, expectInvariant, readSave, reloadAndContinue, saveUntil } from '../helpers';
import { viewTownBuilding } from '../domains/portals';
import {
  APPLE_STORY,
  completeAppleBranch,
  completeFirstWalk,
  completeRibbonBranch,
  deliverStory,
  FIRST_WALK_STORY,
  HOME_LIGHT_STORY,
  mayorMemories,
  openMayorDeliveryMenu,
  RIBBON_STORY,
  startStoryFromWishes,
  turnOnHomeLightAndLeave,
  watchUnhandled,
} from './residentQuestHelpers';

const test = testWithClock('10:30');
const faultTest = fastTestWithClock('10:30');
const closedTest = testWithClock('07:48');

const ALL_STORIES = [FIRST_WALK_STORY, APPLE_STORY, RIBBON_STORY, HOME_LIGHT_STORY] as const;

test('74 居民故事全程：顺序（苹果→蝴蝶结→回家亮灯）触控实走与重登核验 @town', async ({ page }, info) => {
  const budget = (ms: number) => ({ timeout: scaledTimeout('TEST_TOTAL', ms) });
  test.setTimeout(scaledTimeout('TEST_TOTAL', 800_000));
  const arrival = scaledTimeout('ACTOR_ARRIVED', 75_000);
  const { phone, wishes } = await test.step('喷泉观察和重登交付', () => completeFirstWalk(page, info), budget(150_000));

  await test.step('手机同时接取两条支线，观察苹果后找阿阳，空车放行还车', async () => {
    await startStoryFromWishes(page, phone, APPLE_STORY, arrival);
    await startStoryFromWishes(page, phone, RIBBON_STORY, arrival);
    await closeAllDialogs(page);
    await completeAppleBranch(page, info, arrival, { expectRibbonStep: '01' });
  }, budget(210_000));

  await test.step('走到时尚馆橱窗看蝴蝶结，找到艾莉当面交付', async () => {
    await completeRibbonBranch(page, info, arrival);
  }, budget(180_000));

  await test.step('两条支线均完成后回小屋点灯，出门再告诉镇长', async () => {
    await wishes();
    await startStoryFromWishes(page, phone, HOME_LIGHT_STORY, arrival);
    await closeAllDialogs(page);
    await turnOnHomeLightAndLeave(page, info, arrival, { checkGuideBook: true });
    await openMayorDeliveryMenu(page, HOME_LIGHT_STORY, arrival);
    await deliverStory(page, info, HOME_LIGHT_STORY, '03', arrival);
    await reloadAndContinue(page, '[data-town-stage="true"]');
    await expect(page.locator('[data-resident-epilogue]')).toHaveCount(0);
    await mayorMemories(page, info, [FIRST_WALK_STORY, HOME_LIGHT_STORY], 'after-reload-memories.png');
    const save = (await readSave(page))!;
    for (const id of ALL_STORIES) {
      expect((save.progress?.storyFlags as Record<string, boolean>)?.[`done:${id}`], id).toBe(true);
      expect(save.quests.some(q => q.templateId === id), id).toBe(false);
    }
    await expectHealthyPage(page);
  }, budget(240_000));
});

faultTest('74 居民故事 A14：反序（蝴蝶结→苹果）＋ 交付断网与丢回执恢复，仅完成 1 条不重复 @town', async ({ page, context }, info) => {
  const budget = (ms: number) => ({ timeout: scaledTimeout('TEST_TOTAL', ms) });
  faultTest.setTimeout(scaledTimeout('TEST_TOTAL', 800_000));
  const arrival = scaledTimeout('ACTOR_ARRIVED', 75_000);
  const problems = watchUnhandled(page);
  const { phone, wishes } = await faultTest.step('喷泉观察和重登交付', () => completeFirstWalk(page, info, 'rev-'), budget(150_000));

  await faultTest.step('接取两条支线并反序先完成时尚馆蝴蝶结', async () => {
    await startStoryFromWishes(page, phone, APPLE_STORY, arrival);
    await startStoryFromWishes(page, phone, RIBBON_STORY, arrival);
    await closeAllDialogs(page);
    await completeRibbonBranch(page, info, arrival, { expectAppleStep: '01', suffix: '-rev' });
    await wishes();
    await expect(phone.locator(`[data-sp-story="${HOME_LIGHT_STORY}"]`)).toHaveCount(0);
    await closeAllDialogs(page);
  }, budget(210_000));

  await faultTest.step('再完成超市苹果并确认空车放行守恒', async () => {
    await completeAppleBranch(page, info, arrival, { suffix: '-rev' });
  }, budget(210_000));

  await faultTest.step('回小屋点灯后，镇长交付经历断网拦截与丢回执幂等恢复', async () => {
    await wishes();
    await startStoryFromWishes(page, phone, HOME_LIGHT_STORY, arrival);
    await closeAllDialogs(page);
    await turnOnHomeLightAndLeave(page, info, arrival, { checkGuideBook: true, suffix: 'rev-' });

    const deliver = await openMayorDeliveryMenu(page, HOME_LIGHT_STORY, arrival);
    let droppedOpId: string | null = null;
    let receiptQueried = false;
    let isOffline = false;
    page.on('request', req => {
      if (/\/api\/v1\/characters\/[^/]+\/receipts\/query$/.test(req.url())) receiptQueried = true;
    });
    const actionsRoute = '**/api/v1/characters/*/actions';
    await page.route(actionsRoute, async route => {
      const req = route.request();
      if (isOffline) {
        await route.abort('internetdisconnected');
        return;
      }
      const post = req.method() === 'POST'
        ? (req.postDataJSON() as { actions?: Array<{ opId?: string; action?: { type?: string; event?: { type?: string; npc?: string } } }> } | null)
        : null;
      const matched = post?.actions?.find(item =>
        item.action?.type === 'event' && item.action.event?.type === 'talk' && item.action.event.npc === 'claire');
      if (!droppedOpId && matched?.opId) {
        droppedOpId = matched.opId;
        const upstream = await route.fetch();
        expect(upstream.status()).toBe(200);
        await route.abort('failed');
        return;
      }
      await route.continue();
    });

    try {
      isOffline = true;
      await context.setOffline(true);
      await deliver.tap();
      await expectInvariant(
        page,
        async () => {
          await expect(page.locator('[data-resident-epilogue]')).toHaveCount(0);
          expect(droppedOpId, '断网期间不应发出交付请求').toBeNull();
        },
        { durationMs: 500 },
      );
    } finally {
      isOffline = false;
      await context.setOffline(false);
    }

    await expect.poll(() => droppedOpId, { timeout: scaledTimeout('SAVE_CLOUD', 20_000) }).toBeTruthy();
    await expect.poll(() => receiptQueried, { timeout: scaledTimeout('SAVE_CLOUD', 20_000) }).toBe(true);
    await saveUntil(
      page,
      save => (save.progress?.storyFlags as Record<string, boolean>)?.[`done:${HOME_LIGHT_STORY}`] === true,
      '等待丢回执交付恢复确认',
      scaledTimeout('SAVE_CLOUD', 30_000),
    );
    await page.unroute(actionsRoute);

    await reloadAndContinue(page, '[data-town-stage="true"]');
    await expect(page.locator('[data-resident-epilogue]')).toHaveCount(0);
    await mayorMemories(page, info, [FIRST_WALK_STORY, HOME_LIGHT_STORY], 'reverse-after-reload-memories.png');
    const save = (await readSave(page))!;
    for (const id of ALL_STORIES) {
      expect((save.progress?.storyFlags as Record<string, boolean>)?.[`done:${id}`], id).toBe(true);
      expect(save.quests.some(q => q.templateId === id), id).toBe(false);
    }
    expect(problems).toEqual([]);
    await expectHealthyPage(page);
  }, budget(240_000));
});

closedTest('74 居民故事 A14：店休边界（07:48）超市与时尚馆闭店不误进、不生成替身、任务进度保留 @town', async ({ page }, info) => {
  closedTest.setTimeout(scaledTimeout('TEST_TOTAL', 240_000));
  const { phone } = await completeFirstWalk(page, info, 'closed-');
  await startStoryFromWishes(page, phone, APPLE_STORY);
  await startStoryFromWishes(page, phone, RIBBON_STORY);
  await closeAllDialogs(page);

  const market = await viewTownBuilding(page, 'supermarket');
  await expect(market).toHaveAttribute('data-open', 'false');
  await market.tap();
  const marketHint = page.locator('[data-entity-hint="true"][data-target-id="bld_supermarket"]');
  await expect(marketHint).toBeVisible();
  await expect(marketHint).toContainText(/Closed · Opens 08:00|已打烊/);
  await expect(page.locator('[data-object-menu="true"]')).toBeHidden();
  await expect(page).toHaveURL(/#\/town$/);

  const boutique = await viewTownBuilding(page, 'boutique');
  await expect(boutique).toHaveAttribute('data-open', 'false');
  await boutique.tap();
  const boutiqueHint = page.locator('[data-entity-hint="true"][data-target-id="bld_boutique"]');
  await expect(boutiqueHint).toBeVisible();
  await expect(boutiqueHint).toContainText(/Closed · Opens 09:00|已打烊/);
  await expect(page.locator('[data-object-menu="true"]')).toBeHidden();
  await expect(page).toHaveURL(/#\/town$/);

  await reloadAndContinue(page, '[data-town-stage="true"]');
  const save = (await readSave(page))!;
  const flags = save.progress?.storyFlags as Record<string, boolean>;
  expect(flags?.[`done:${FIRST_WALK_STORY}`]).toBe(true);
  expect(flags?.[`done:${APPLE_STORY}`]).toBeFalsy();
  expect(flags?.[`done:${RIBBON_STORY}`]).toBeFalsy();
  expect(save.quests.some(q => q.templateId === APPLE_STORY && q.stepId === `${APPLE_STORY}.01`)).toBe(true);
  expect(save.quests.some(q => q.templateId === RIBBON_STORY && q.stepId === `${RIBBON_STORY}.01`)).toBe(true);
  await expectHealthyPage(page);
});
