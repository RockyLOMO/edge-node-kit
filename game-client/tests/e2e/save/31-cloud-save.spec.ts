import { test, expect, type Page } from '@playwright/test';
import type { GetCharacterAlbumResult } from '../../../../shared/save/playProtocol';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { closeAllDialogs, createCharacter, dismissGuide, listProfiles, loginAccount, newIpadContext,
  openApp, openParentCenter, parentTab, passStartGate, readSave, readServer, registerAccount, saveUntil,
  selectCharacter, SUB } from '../helpers';
import { viewFashionStage } from '../boutique/fixture';
import { visitFromTown, leaveHome } from '../domains/portals';

async function start(page: Page) {
  await page.goto(SUB);
  const { username } = await registerAccount(page);
  await createCharacter(page, { nickname: '小莓' });
  await dismissGuide(page);
  await closeAllDialogs(page);
  const [character] = await listProfiles(page);
  expect(character.nickname).toBe('小莓');
  return { username, id: character.characterId };
}
async function login(page: Page, username: string) {
  await page.goto(SUB);
  await loginAccount(page, username);
  await expect(page.locator('.profiles')).toBeVisible();
}
const sound = (page: Page) => page.locator('[data-hud="sound"]');

test('建角在线确认，普通修改只提交一次业务意图，缓存和页面存储不含游戏数据', async ({ page }) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 240_000));
  const writes: string[] = [];
  page.on('request', request => {
    if (request.method() !== 'GET' && request.url().includes('/api/v1/')) writes.push(request.url());
  });
  const { id } = await start(page);
  expect(writes.filter(url => url.endsWith('/characters'))).toHaveLength(1);
  const toggle = page.waitForRequest(request => request.url().endsWith('/actions') &&
    request.postDataJSON().actions.some((e: { action: { type: string } }) => e.action.type === 'setSettings'));
  await sound(page).tap();
  const action = (await toggle).postDataJSON().actions.find((e: { action: { type: string } }) => e.action.type === 'setSettings');
  expect(action.action).toEqual({ type: 'setSettings', patch: { sound: false } });
  await saveUntil(page, s => s.settings?.sound === false);
  expect(writes.some(url => /\/saves\/[^/]+$/.test(url))).toBe(false);
  await expect(page.locator('.save-chip,[data-save-state]')).toHaveCount(0);
  const state = await page.evaluate(async id => {
    const cached = await Promise.all((await caches.keys()).map(async key => (await caches.open(key)).keys()));
    return {
      api: cached.flat().filter(req => req.url.includes('/api/')).length,
      profiles: [localStorage, sessionStorage].some(storage => Object.keys(storage).some(key =>
        key.startsWith('dreamtown.account') || key === 'dreamtown.currentProfileId' || storage.getItem(key)?.includes(id))),
    };
  }, id);
  expect(state).toEqual({ api: 0, profiles: false });
});

test('另一台设备接管，旧页离线操作不能覆盖新进度', async ({ browser }) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 300_000));
  const deviceA = await newIpadContext(browser), deviceB = await newIpadContext(browser);
  try {
    const a = await deviceA.newPage(), b = await deviceB.newPage();
    const { username, id } = await start(a);
    await deviceA.setOffline(true);
    await sound(a).tap();
    await expect(sound(a)).toHaveAttribute('aria-label', /声音：关/);
    await login(b, username);
    await selectCharacter(b, id);
    await passStartGate(b);
    await expect(sound(b)).toHaveAttribute('aria-label', /声音：开/);
    const reopened = a.waitForResponse(r => r.url().includes('/auth/session') || r.url().includes('/changes?') || r.url().endsWith('/actions'));
    await deviceA.setOffline(false);
    await reopened;
    await expect(a.locator('.save-chip,[data-sync-state]')).toHaveCount(0);
    await expect(sound(b)).toHaveAttribute('aria-label', /声音：开/);
    expect((await readSave(b))!.settings?.sound).toBe(true);
    await sound(b).tap();
    await saveUntil(b, s => s.settings?.sound === false);
    expect((await listProfiles(b)).map(c => c.characterId)).toEqual([id]);
  } finally { await deviceA.close(); await deviceB.close(); }
});

test('动作已经写入但回包丢失，按同一 opId 取回执，不重复写动作', async ({ page }) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 240_000));
  await openApp(page);
  await createCharacter(page);
  await dismissGuide(page);
  await closeAllDialogs(page);
  const sent: string[] = [];
  let lost = false;
  await page.route('**/api/v1/characters/*/actions', async route => {
    const command = route.request().postDataJSON().actions.find((entry: { action: { type: string } }) => entry.action.type === 'setSettings');
    if (!command) return route.continue();
    sent.push(command.opId);
    if (lost) return route.continue();
    const result = await route.fetch();
    expect(result.ok()).toBe(true);
    lost = true;
    await route.abort('connectionreset');
  });
  const recovered = page.waitForResponse(response => response.url().includes('/receipts') && response.ok(),
    { timeout: scaledTimeout('SAVE_CLOUD') });
  await sound(page).tap();
  const receipt = await (await recovered).json();
  expect(receipt.receipts).toContainEqual(expect.objectContaining({ id: sent[0], status: 'applied' }));
  await saveUntil(page, s => s.settings?.sound === false);
  await expect(sound(page)).toHaveAttribute('aria-label', /声音：关/);
  expect(sent).toHaveLength(1);
});

test('照片单独上传，另一台设备只按相册索引取图片', async ({ browser }) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 420_000));
  const deviceA = await newIpadContext(browser), deviceB = await newIpadContext(browser);
  try {
    const a = await deviceA.newPage(), b = await deviceB.newPage();
    const { username, id } = await start(a);
    await leaveHome(a);
    await visitFromTown(a, 'boutique');
    const room = await viewFashionStage(a);
    await room.locator('[data-boutique-station="photo"]').tap();
    await room.locator('[data-photo-shutter]').tap({ timeout: scaledTimeout('ACTOR_ARRIVED', 60_000) });
    await room.locator('[data-photo-save]').tap();
    await expect(room.getByText('Open Photos', { exact: true })).toBeVisible({ timeout: scaledTimeout('SAVE_CLOUD') });
    const saved = await saveUntil(a, s => s.album[0]?.hasPng === true, '未确认照片', scaledTimeout('SAVE_CLOUD'));
    expect(saved.album[0].pngSize).toBeGreaterThan(1000);
    await login(b, username);
    const album = await readServer<GetCharacterAlbumResult>(b, 'characters/' + id + '/album?limit=1');
    expect(album.items).toHaveLength(1);
    const ref = album.items[0].pngRef!;
    expect(ref.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(ref.bytes).toBe(saved.album[0].pngSize);
    expect(album.items[0]).not.toHaveProperty('pngDataUrl');
    expect(album.items[0]).not.toHaveProperty('svg');
    const photo = await b.request.get(new URL('api/v1/characters/' + id + '/photos/' + ref.sha256, b.url()).href,
      { headers: { 'x-dreamtown-request': '1' } });
    expect(photo.ok()).toBe(true);
    expect(photo.headers()['content-type']).toContain('image/png');
    expect((await photo.body()).byteLength).toBe(ref.bytes);
  } finally { await deviceA.close(); await deviceB.close(); }
});

test('家长输入昵称删除角色，另一台设备登录不会恢复被删角色', async ({ browser }) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 240_000));
  const deviceA = await newIpadContext(browser), deviceB = await newIpadContext(browser);
  try {
    const a = await deviceA.newPage(), b = await deviceB.newPage();
    const { username } = await start(a);
    await openParentCenter(a);
    await parentTab(a, /角色/);
    await a.locator('.profile-row', { hasText: '小莓' }).getByRole('button', { name: '删除' }).tap();
    await a.getByRole('dialog').locator('input').fill('小莓');
    await a.getByRole('dialog').getByRole('button', { name: '确认删除' }).tap();
    await expect.poll(() => listProfiles(a), { timeout: scaledTimeout('SAVE_CLOUD') }).toEqual([]);
    await login(b, username);
    await expect(b.locator('.profile-card[data-profile]')).toHaveCount(0);
    expect(await listProfiles(b)).toEqual([]);
  } finally { await deviceA.close(); await deviceB.close(); }
});
