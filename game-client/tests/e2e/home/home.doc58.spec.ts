/** 断网与不确定回执均从已确认的业务数据核对，不依赖本机快照。 */
import { expect as rawExpect, test as rawTest, type Page } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import {
  cloudRevisionOf,
  closeAllDialogs,
  coinsOf,
  createCharacter,
  currentCharacterId,
  dismissGuide,
  expect,
  gotoScene,
  newIpadContext,
  ownedFurnitureOf,
  ownedItemsOf,
  readEconomy,
  readSave,
  registerAccount,
  reloadAndContinue,
  saveUntil,
  SUB,
  tapWhenClear,
  waitCloudSaved,
  waitForSceneCameraSettled,
} from '../helpers';
import { openScene } from '../domains/fixture';

/** 顶栏声音按钮：点一下切换声音开关（真实界面操作，写进家长设置） */
const toggleSound = async (page: Page): Promise<void> => {
  const before = await page.locator('[data-hud="sound"]').getAttribute('aria-label');
  await page.locator('[data-hud="sound"]').click();
  await expect(page.locator('[data-hud="sound"]')).not.toHaveAttribute('aria-label', before ?? '');
};
const watchUnhandled = (page: Page): string[] => {
  const problems: string[] = [];
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error' && /Uncaught \(in promise\)|Unhandled/.test(message.text())) problems.push(`console: ${message.text().slice(0, 200)}`);
  });
  return problems;
};
rawTest('58 号：断网、恢复反复 10 次——每次的改动都传上去且只传一份，库存不变、没有没处理的异常，小屋不重置也不弹冲突选择', async ({ page, context }) => {
  rawTest.setTimeout(scaledTimeout('TEST_TOTAL', 900_000));
  const problems = watchUnhandled(page);
  await openScene(page, 'home');
  const id = (await currentCharacterId(page))!;
  await waitCloudSaved(page, 1, { message: '新角色没有上传到云端' });
  const first = (await readSave(page))!;
  const start = await cloudRevisionOf(page, id);

  for (let round = 1; round <= 10; round++) {
    const before = (await readSave(page))!;
    await context.setOffline(true);
    await toggleSound(page);
    await context.setOffline(false);
    await saveUntil(page, (save) => save.settings?.sound !== before.settings?.sound, '恢复后声音设置未确认');
    await waitCloudSaved(page, start + round, { message: `第 ${round} 轮：恢复联网后改动没有传上去` });
    // 正在玩的小屋还在（没有退回选角页），也没有让家长选择的冲突按钮
    await rawExpect(page.locator('#app[data-game-scene]')).toHaveCount(1);
    await rawExpect(page.locator('.profiles')).toHaveCount(0);
    await rawExpect(page.getByRole('button', { name: '用本地覆盖云端' })).toHaveCount(0);
    await rawExpect(page.getByRole('button', { name: '采用云端' })).toHaveCount(0);
  }

  const last = (await readSave(page))!;
  // 10 次改动 = 云端正好多 10 版，没有多传；声音切了 10 次，回到原来的状态
  rawExpect(await cloudRevisionOf(page, id)).toBe(start + 10);
  rawExpect(last.settings?.sound).toBe(first.settings?.sound);
  // 库存守恒：拥有的物品和家具一件不多一件不少，金币不变
  rawExpect([...new Set(ownedItemsOf(last))].sort()).toEqual([...new Set(ownedItemsOf(first))].sort());
  rawExpect(ownedItemsOf(last)).toHaveLength(ownedItemsOf(first).length);
  rawExpect(ownedFurnitureOf(last)).toEqual(ownedFurnitureOf(first));
  rawExpect(coinsOf(last)).toBe(coinsOf(first));
  rawExpect(problems).toEqual([]);
});

rawTest('58 号 T23：美容院打工发薪丢回执同 commandId 重试 + 并发本地编辑与刷新持久不双发', async ({ browser }) => {
  rawTest.setTimeout(180_000);
  const ctx = await newIpadContext(browser);
  try {
    const page = await ctx.newPage();
    await page.goto(SUB);
    await registerAccount(page);
    await createCharacter(page, { nickname: '发薪测试' });
    await dismissGuide(page);
    await closeAllDialogs(page);
    await waitCloudSaved(page);

    const coinsBefore = (await readEconomy(page)).coins;
    await gotoScene(page, 'hair_salon');
    const SALON_SCENE = '[data-beauty-salon-scene="true"]';
    const SALON_WORLD = '.beauty-world';
    await rawExpect(page.locator(SALON_SCENE)).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 25_000) });

    // 仅走洗护助理 L1 闭环并在收银最后一步注入“服务端已提交但响应丢失”故障
    await page.locator('[data-beauty-prop="reception_desk"]').click();
    await rawExpect(page.locator('[data-object-menu="true"]')).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
    await page.locator('[data-object-menu="true"] [data-oam-action="apply_work"]').click();
    await page.locator('[data-beauty-role="wash_assistant"]').click();

    await rawExpect
      .poll(async () => (await readEconomy(page)).serviceWork?.taskId ?? null, { timeout: scaledTimeout('SAVE_CLOUD', 20_000) })
      .not.toBeNull();
    const issued = (await readEconomy(page)).serviceWork!;

    const customer = page.locator('[data-beauty-customer]');
    await rawExpect(customer).toHaveAttribute('data-activity', 'queue', { timeout: scaledTimeout('ACTOR_ARRIVED', 90_000) });
    await tapWhenClear(page, customer, { message: '点不到接待区顾客' });
    await rawExpect(customer).toHaveClass(/is-seated/, { timeout: scaledTimeout('ACTOR_ARRIVED', 45_000) });

    const beautyNeighbors: Readonly<Record<string, readonly string[]>> = {
      reception: ['wash', 'color', 'makeup'],
      wash: ['reception', 'style', 'color', 'makeup'],
      style: ['wash', 'checkout', 'makeup', 'waiting_exit'],
      checkout: ['style', 'makeup', 'waiting_exit'],
      color: ['reception', 'wash', 'makeup'],
      makeup: ['wash', 'style', 'color', 'waiting_exit'],
      waiting_exit: ['style', 'checkout', 'makeup'],
    };
    const beautyDist = (from: string, goal: string): number => {
      if (from === goal) return 0;
      const q: Array<[string, number]> = [[from, 0]];
      const seen = new Set([from]);
      while (q.length > 0) {
        const [cur, d] = q.shift()!;
        for (const nxt of beautyNeighbors[cur] ?? []) {
          if (nxt === goal) return d + 1;
          if (!seen.has(nxt)) {
            seen.add(nxt);
            q.push([nxt, d + 1]);
          }
        }
      }
      return Number.POSITIVE_INFINITY;
    };
    const goBeautyZone = async (target: string): Promise<void> => {
      for (let i = 0; i < 12; i += 1) {
        const targets = await page
          .locator('[data-zone-nav-target]')
          .evaluateAll((nodes) => nodes.map((n) => n.getAttribute('data-zone-nav-target') ?? ''));
        if (targets.includes(target)) {
          await page.locator(`[data-zone-nav-target="${target}"]`).tap();
          await waitForSceneCameraSettled(page, SALON_WORLD, 'transform');
          return;
        }
        const nxt = targets.filter(Boolean).sort((a, b) => beautyDist(a, target) - beautyDist(b, target))[0];
        if (!nxt) break;
        await page.locator(`[data-zone-nav-target="${nxt}"]`).tap();
        await waitForSceneCameraSettled(page, SALON_WORLD, 'transform');
      }
      throw new Error(`美容院分区导航未能到达 ${target}`);
    };

    for (let idx = 0; idx < issued.steps.length; idx += 1) {
      const dtoNow = (await readEconomy(page)).serviceWork!;
      const step = dtoNow.steps[idx]!;
      await goBeautyZone(step.zone);
      await tapWhenClear(page, customer, { message: `点不到第 ${idx + 1} 步顾客` });
      await rawExpect(page.locator(`[data-work-option="${step.serviceId}"]`)).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
      await page.locator(`[data-work-option="${step.serviceId}"]`).click();
      await rawExpect(page.locator('[data-scene-status-slot="true"] [data-status-progress]')).toHaveText(
        `${idx + 1}/${issued.steps.length}`,
        { timeout: scaledTimeout('ACTION', 25_000) },
      );
    }

    await rawExpect
      .poll(async () => (await readEconomy(page)).serviceWork?.status ?? null, { timeout: scaledTimeout('SAVE_CLOUD', 20_000) })
      .toBe('ready_checkout');

    await goBeautyZone('checkout');
    await tapWhenClear(page, page.locator('[data-beauty-prop="checkout_counter"]'), { message: '点不到美容院收银台' });
    const checkout = page.locator('.checkout-counter');
    await rawExpect(checkout).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 35_000) });

    // 拦截第一次 complete_service_work：先真实提交给服务端落盘，再强行断掉回执触发前端弱网重试条
    let abortedCmdId: string | null = null;
    let interceptArmed = true;
    await page.route('**/api/v1/saves/*/economy/commands', async (route) => {
      const req = route.request();
      const post = req.method() === 'POST' ? (req.postDataJSON() as { commandId?: string; command?: { kind?: string } } | null) : null;
      if (interceptArmed && post?.command?.kind === 'complete_service_work') {
        interceptArmed = false;
        abortedCmdId = post.commandId ?? null;
        const upstream = await route.fetch();
        rawExpect(upstream.status()).toBe(200);
        await route.abort('failed');
        return;
      }
      await route.continue();
    });

    for (const ch of String(issued.total)) {
      await checkout.locator('.checkout-key', { hasText: new RegExp(`^${ch}$`) }).tap();
    }
    await checkout.locator('.checkout-confirm-btn').tap();
    if (issued.expectedChange > 0) {
      await rawExpect(checkout.locator('[data-drawer-denom]').first()).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
      let rem = issued.expectedChange;
      for (const denom of [50, 20, 10, 5, 2, 1]) {
        const count = Math.floor(rem / denom);
        rem -= count * denom;
        for (let i = 0; i < count; i += 1) await checkout.locator(`[data-drawer-denom="${denom}"]`).tap();
      }
      await checkout.locator('.checkout-pay-btn').tap();
    }

    const noticeDlg = page.locator('.modal-notice');
    if (await noticeDlg.waitFor({ state: 'visible', timeout: scaledTimeout('UI_READY', 3_000) }).then(() => true, () => false)) {
      await noticeDlg.getByRole('button', { name: /Got It|知道啦|Close|关闭/ }).first().click();
      await rawExpect(noticeDlg).toBeHidden({ timeout: scaledTimeout('UI_READY', 5_000) });
    }

    const retryBtn = page.locator('[data-economy-retry="true"]');
    await rawExpect(retryBtn).toBeVisible({ timeout: scaledTimeout('UI_READY', 15_000) });
    rawExpect(abortedCmdId).toBeTruthy();
    await rawExpect(page.locator(`[data-retry-command-id="${abortedCmdId}"]`)).toBeVisible();

    await retryBtn.click();
    await rawExpect(checkout.locator('.checkout-done-box')).toBeVisible({ timeout: scaledTimeout('SAVE_CLOUD', 25_000) });

    // 验证工资恰好发放一次、工单清零，并发切声音并在刷新后保持最新工资与本地偏好
    const expectedAfter = coinsBefore + issued.salary;
    await rawExpect.poll(async () => (await readEconomy(page)).coins, { timeout: scaledTimeout('SAVE_CLOUD', 20_000) }).toBe(expectedAfter);
    await rawExpect.poll(async () => (await readEconomy(page)).serviceWork ?? null, { timeout: scaledTimeout('SAVE_CLOUD', 20_000) }).toBeNull();
    await closeAllDialogs(page);

    const soundBefore = await page.locator('[data-hud="sound"]').getAttribute('aria-label');
    await toggleSound(page);
    await waitCloudSaved(page);
    await reloadAndContinue(page, SALON_SCENE);
    rawExpect((await readEconomy(page)).coins).toBe(expectedAfter);
    await rawExpect(page.locator('[data-hud="sound"]')).not.toHaveAttribute('aria-label', soundBefore ?? '');
  } finally {
    await ctx.close();
  }
});
