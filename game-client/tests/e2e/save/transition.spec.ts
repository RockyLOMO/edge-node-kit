import { expect, test, type Page } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { closeAllDialogs, createCharacter, dismissGuide, goHomeZone, openApp, readSave, roomOfSave, saveUntil,
  swipeTouch, type SaveSnapshot } from '../helpers';
import { enterTownBuilding, leaveHome } from '../domains/portals';

type PlacedItem = { instanceId: string; location: { kind: string; owner?: { id: string } } };
const itemsOf = (save: SaveSnapshot): PlacedItem[] => (roomOfSave(save, 'home')?.sceneItems ?? []) as PlacedItem[];
const targetId = 'bi_teddy_1';
async function startHome(page: Page): Promise<void> {
  await openApp(page);
  await createCharacter(page);
  await dismissGuide(page);
  await closeAllDialogs(page);
}

test('69 小屋断网触控移动物品，恢复后只提交变更实例，再经正门往返小镇', async ({ page, context }) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 240_000));
  const writes: Array<{ actions: Array<{ action: { type: string; items?: PlacedItem[] } }> }> = [];
  const portals: string[] = [];
  page.on('request', request => {
    if (request.method() !== 'POST') return;
    if (request.url().endsWith('/actions')) writes.push(request.postDataJSON());
    if (request.url().endsWith('/transition')) portals.push(request.postDataJSON().portalId);
  });
  await startHome(page);
  const initial = (await readSave(page))!;
  const opening = itemsOf(initial);
  expect(opening.find(item => item.instanceId === targetId)?.location.kind).not.toBe('container');
  expect(opening.length).toBeGreaterThanOrEqual(8);
  await goHomeZone(page, 'bedroom');
  const room = await page.locator('.room-editor').elementHandle();
  const target = page.locator('[data-scene-item="' + targetId + '"]');
  const box = page.locator('[data-bedroom-toybox="true"]');
  await expect(target).toBeInViewport();
  await expect(box).toBeInViewport();
  const centre = async (locator: typeof target) => {
    const rect = (await locator.boundingBox())!;
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  };
  await context.setOffline(true);
  try {
    const count = writes.length;
    await swipeTouch(page, await centre(target), await centre(box), 14);
    await expect(target).toHaveCount(0, { timeout: scaledTimeout('ACTOR_ARRIVED') });
    expect(writes).toHaveLength(count);
    await expect(page.getByRole('dialog').filter({ visible: true })).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath('offline-toybox.png') });
  } finally { await context.setOffline(false); }
  const confirmed = await saveUntil(page, save =>
    itemsOf(save).find(item => item.instanceId === targetId)?.location.owner?.id === 'bedroom_toybox', '玩具箱中的小熊未获得服务端确认');
  expect(await room!.evaluate(node => node === document.querySelector('.room-editor'))).toBe(true);
  expect(itemsOf(confirmed).map(item => item.instanceId).sort()).toEqual(opening.map(item => item.instanceId).sort());
  const moves = writes.flatMap(batch => batch.actions).filter(entry => entry.action.type === 'setSceneItems');
  expect(moves.length).toBeGreaterThan(0);
  for (const entry of moves) expect(entry.action.items!.length).toBeLessThan(opening.length);
  expect(confirmed.inventory?.coins).toBe(initial.inventory?.coins);
  await goHomeZone(page, 'entryway');
  await leaveHome(page);
  await expect(page.locator('.town-2d-svg')).toBeVisible();
  const town = (await readSave(page))!;
  expect(town.profile?.lastScene).toBe('town');
  expect(town.rooms).toHaveLength(0);
  await enterTownBuilding(page, 'home');
  await expect(page.locator('.room-editor')).toBeVisible();
  const back = (await readSave(page))!;
  expect(back.profile?.lastScene).toBe('home');
  expect(itemsOf(back)).toEqual(itemsOf(confirmed));
  expect(portals).toEqual(['home_front_door', 'town_to_home']);
  await page.screenshot({ path: test.info().outputPath('door-roundtrip.png') });
});

test('69 离线出门取消后，恢复网络不会自行离开当前图', async ({ page, context }) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 180_000));
  await startHome(page);
  await goHomeZone(page, 'entryway');
  let transitions = 0;
  page.on('request', request => { if (request.url().endsWith('/transition')) transitions++; });
  await context.setOffline(true);
  try {
    await page.getByRole('button', { name: 'Door 出门去小镇', exact: true }).tap();
    const dialog = page.getByRole('dialog', { name: /Stay here/ });
    await expect(dialog).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED') });
    await dialog.getByRole('button', { name: /Stay/ }).tap();
    await expect(dialog).toBeHidden();
    await expect(page).toHaveURL(/#\/home$/);
  } finally { await context.setOffline(false); }
  await page.locator('[data-hud="sound"]').tap();
  await saveUntil(page, save => save.settings?.sound === false, '恢复联网后声音开关未确认');
  expect(transitions).toBe(0);
  await expect(page.locator('.room-editor')).toBeVisible();
});
