import { expect, test, type Page, type Locator } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { closeAllDialogs, createCharacter, dismissGuide, goHomeZone, openApp, passStartGate,
  readSave, roomOfSave, saveUntil, selectCharacter, swipeTouch, tapWhenClear } from '../helpers';

async function home(page: Page) {
  await openApp(page);
  await createCharacter(page, { nickname: '小莓' });
  await dismissGuide(page);
  await closeAllDialogs(page);
  return (await readSave(page))!;
}
async function centre(node: Locator) {
  const rect = (await node.boundingBox())!;
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

test('同页离线十分钟，百次设置与反复拿放只在重连后提交，物品、钱包和手槽守恒', async ({ page, context }) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 1_200_000));
  const start = await home(page);
  await goHomeZone(page, 'bedroom');
  // 声音开关现行入口在齿轮 ⚙️ 设置弹框（d4377240 起 HUD 移除 data-hud="sound"）；
  // 在线先打开弹框加载模块，避免离线动态 import 拉不到 chunk。
  await page.locator('[data-hud="parent"]').tap();
  const button = page.locator('[data-setting="sound"]');
  await expect(button).toBeVisible();
  const toy = page.locator('[data-scene-item="bi_teddy_1"]');
  const box = page.locator('[data-bedroom-toybox="true"]');
  const count = box.locator('text');
  const initialCount = Number(await count.textContent());
  const actions: Array<{ opId: string; dependsOn: string[]; action: { type: string } }> = [];
  let offline = false;
  let first = Infinity;
  page.on('request', req => {
    if (!req.url().endsWith('/actions')) return;
    first = Math.min(first, Date.now());
    actions.push(...req.postDataJSON().actions);
  });
  await context.setOffline(true);
  const began = Date.now();
  try {
    for (let index = 0; index < 101; index++) {
      await button.tap();
      await expect(button).toHaveAttribute('aria-label', index % 2 ? /声音：开/ : /声音：关/);
      await expect(button).toHaveAttribute('aria-pressed', index % 2 ? 'true' : 'false');
    }
    await closeAllDialogs(page);
    await expect(page.locator('[data-settings-modal]')).toHaveCount(0);
    await expect(page.locator('.room-editor')).toBeVisible();
    for (let index = 0; index < 10; index++) {
      if (index > 0) {
        await tapWhenClear(page, box, { message: '离线取回小熊时玩具箱被遮挡' });
        await expect(page.locator('[data-toybox-take="bi_teddy_1"]')).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED') });
        await page.locator('[data-toybox-take="bi_teddy_1"]').tap();
        await expect(page.locator('[data-scene-item="bi_teddy_1"].is-in-hand')).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED') });
      }
      await swipeTouch(page, await centre(toy), await centre(box), 14);
      await expect(toy).toHaveCount(0, { timeout: scaledTimeout('ACTOR_ARRIVED') });
      // 收纳动画尚未合盖时点击会变成关箱。离线只观察界面，不发起服务端读取。
      await expect(count).toHaveText(String(initialCount + 1));
      await expect(box).toHaveAttribute('data-toybox-open', 'false');
      await expect(page.getByRole('dialog')).toHaveCount(0);
    }
    // 真实时长，不修改页面或服务器时钟。
    const remaining = 600_000 - (Date.now() - began);
    if (remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining));
    await expect(page.locator('.room-editor')).toBeVisible();
    await expect(page.locator('.save-chip,[data-save-state]')).toHaveCount(0);
    await expect(page.getByRole('dialog').filter({ visible: true })).toHaveCount(0);
    expect(actions).toEqual([]);
    await page.screenshot({ path: test.info().outputPath('offline-after-ten-minutes.png') });
    offline = true;
  } finally {
    if (!offline) await context.setOffline(false);
  }
  const online = Date.now();
  const received = page.waitForResponse(r => r.url().endsWith('/actions') && r.ok(), { timeout: scaledTimeout('SAVE_CLOUD') });
  await context.setOffline(false);
  await received;
  expect(first).toBeGreaterThanOrEqual(online);
  // 现行重连先走 recover 握手（verify + changes/reconcile/refresh 多次往返）再补发 /actions，耗时分级缩放而非写死 2s/5s
  expect(Date.now() - online).toBeLessThanOrEqual(scaledTimeout('SAVE_CLOUD', 30_000));
  expect(actions.filter(a => a.action.type === 'setSettings')).toHaveLength(1);
  const transfers = actions.filter(a => a.action.type === 'setSceneItems');
  expect(transfers.length).toBeGreaterThanOrEqual(19);
  expect(transfers[1].dependsOn).toContain(transfers[0].opId);
  expect(new Set(actions.map(a => a.opId)).size).toBe(actions.length);
  const save = await saveUntil(page, s => s.settings?.sound === false &&
    JSON.stringify(roomOfSave(s, 'home')?.sceneItems).includes('bedroom_toybox'));
  const toys = roomOfSave(save, 'home').sceneItems as { instanceId: string; location: { owner?: { id: string } } }[];
  expect(toys.filter(item => item.instanceId === 'bi_teddy_1')).toHaveLength(1);
  expect(toys.find(item => item.instanceId === 'bi_teddy_1')?.location.owner?.id).toBe('bedroom_toybox');
  expect(save.inventory?.coins).toBe(start.inventory?.coins);
});

test('离线页被关闭后，新页只能在联网选角后恢复服务器确认的版本', async ({ page, context }) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 240_000));
  const before = await home(page);
  const id = String(before.profile?.characterId);
  await page.locator('[data-hud="parent"]').tap();
  const sound = page.locator('[data-setting="sound"]');
  await expect(sound).toBeVisible();
  await context.setOffline(true);
  try {
    await sound.tap();
    await expect(sound).toHaveAttribute('aria-label', /声音：关/);
    await expect(sound).toHaveAttribute('aria-pressed', 'false');
    await page.close({ runBeforeUnload: false });
  } finally { await context.setOffline(false); }
  const replacement = await context.newPage();
  await openApp(replacement);
  await selectCharacter(replacement, id);
  await passStartGate(replacement);
  await replacement.locator('[data-hud="parent"]').tap();
  const restoredSound = replacement.locator('[data-setting="sound"]');
  await expect(restoredSound).toHaveAttribute('aria-label', /声音：开/);
  await expect(restoredSound).toHaveAttribute('aria-pressed', 'true');
  expect((await readSave(replacement))!.settings?.sound).toBe(before.settings?.sound);
});
