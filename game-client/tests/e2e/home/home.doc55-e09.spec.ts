/**
 * 55 号 E09 按 69 号重验。两个真实 iPad 上下文分别登录，接管须确认，
 * 旧页未送达的动作不能进入新会话。正式交易由玩家操作，重放复用原请求。
 */
import { expect, test, type Browser, type Page, type Request, type Route } from '@playwright/test';
import type { SubmitActionsRequest } from '../../../../shared/save/playProtocol';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { leaveHome, visitFromTown } from '../domains/portals';
import {
  SUB, closeAllDialogs, coinsOf, createCharacter, currentCharacterId, dismissGuide, expectInvariant, goHomeZone, listProfiles,
  loginAccount, newIpadContext, openParentCenter, outfitOf, ownedItemsOf, parentTab, passStartGate, readEconomy,
  readSave, registerAccount, reloadAndContinue, saveUntil, swipeTouch, tapHomeProp, waitForSceneCameraSettled,
} from '../helpers';

const ACTIONS = '**/api/v1/characters/*/actions';
const ECONOMY = '**/api/v1/saves/*/economy/commands';
const HOME = '.room-editor.is-live-home';
const saveTimeout = scaledTimeout('SAVE_CLOUD', 30_000);
const arrived = scaledTimeout('ACTOR_ARRIVED', 60_000);

async function withDevices(browser: Browser, nickname: string, run: (a: Page, b: Page, id: string) => Promise<void>) {
  const ctxA = await newIpadContext(browser);
  const ctxB = await newIpadContext(browser);
  try {
    const a = await ctxA.newPage();
    const b = await ctxB.newPage();
    const uncaught: string[] = [];
    for (const p of [a, b]) p.on('pageerror', err => uncaught.push(err.message));
    await a.goto(SUB);
    const { username, password } = await registerAccount(a);
    await createCharacter(a, { bodyType: 'girl', nickname });
    await dismissGuide(a);
    await closeAllDialogs(a);
    const id = (await currentCharacterId(a))!;
    expect(id).toBeTruthy();
    const first = (await readSave(a, id))!;
    expect(first.profile?.revision).toBeGreaterThanOrEqual(1);
    expect(coinsOf(first)).toBe(60);
    await b.goto(SUB);
    await loginAccount(b, username, password);
    await expect(b.locator('.profiles')).toBeVisible();
    await run(a, b, id);
    expect(uncaught).toEqual([]);
  } finally {
    await ctxA.close();
    await ctxB.close();
  }
}

async function takeover(page: Page, id: string) {
  // 上一次被接管后若仍显示小屋，先刷新取得最新角色列表。丢弃有待提交动作的旧页另走 leaveDisplaced。
  if (!await page.locator('.profiles').isVisible()) await page.reload();
  const card = page.locator('[data-profile="' + id + '"]');
  await card.getByRole('button', { name: /继续扮演/ }).tap();
  const dialog = page.getByRole('dialog', { name: '这个角色正在另一台设备上玩' });
  await expect(dialog).toContainText('还未提交的进度不会自动合并');
  const opened = page.waitForResponse(r => r.url().endsWith('/open') && r.ok());
  await dialog.getByRole('button', { name: '切换到这台设备' }).tap();
  expect((await opened).request().postDataJSON()).toMatchObject({ takeover: true });
  await passStartGate(page);
  await expect(page.locator(HOME)).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 30_000) });
  await dismissGuide(page);
  await closeAllDialogs(page);
}

async function leaveDisplaced(page: Page) {
  const stale = page.waitForResponse(r => r.url().includes('/changes?'), { timeout: saveTimeout });
  await page.context().setOffline(false);
  const response = await stale;
  expect(response.status()).toBe(409);
  expect(await response.json()).toMatchObject({ error: { code: 'WRITER_EPOCH_STALE' } });
  await expect(page.getByRole('button', { name: /使用云端|保留本机|解决冲突/ })).toHaveCount(0);
  await page.goto(SUB + '#/');
  const leave = page.getByRole('dialog', { name: /要离开吗/ });
  await expect(leave).toContainText('这个角色已在别处打开');
  const closed = page.waitForResponse(r => r.url().endsWith('/close') && r.ok());
  await leave.getByRole('button', { name: /放弃未发送的进度并退出/ }).tap();
  expect(await (await closed).json()).toMatchObject({ closed: false });
  await expect(page.locator('.profiles')).toBeVisible();
}

async function toggleSound(page: Page): Promise<boolean> {
  const button = page.locator('[data-hud="sound"]');
  await expect(button).toHaveAttribute('aria-label', /声音：[开关]/);
  const next = (await button.getAttribute('aria-label'))!.includes('声音：关');
  await button.tap();
  await expect(button).toHaveAttribute('aria-label', next ? /声音：开/ : /声音：关/);
  return next;
}

async function wearHomeWardrobeItem(page: Page, cat: string, itemId: string): Promise<void> {
  await expect(page.locator(HOME)).toBeVisible();
  await goHomeZone(page, 'bedroom');
  const panel = page.locator('[data-entity-panel="true"][data-target-id="builtin:wardrobe"]');
  await tapHomeProp(page, 'wardrobe');
  await expect(panel).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 25_000) });
  await panel.locator('[data-oam-more="true"]').tap();
  const shell = page.locator('.wardrobe-shell[data-mode="wardrobe"]');
  await expect(shell).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
  await shell.locator(`[data-wb-cat="${cat}"]`).tap();
  const direct = shell.locator(`[data-wb-item="${itemId}"]`);
  const swatch = shell.locator(`[data-wb-swatch="${itemId}"]`);
  const sub = shell.locator(`[data-wb-submenu="${itemId}"]`).first();
  const tryOpen = async (): Promise<boolean> => {
    if ((await direct.count()) > 0 && (await direct.first().isVisible())) {
      await direct.first().tap();
      return true;
    }
    if ((await swatch.count()) > 0 && (await swatch.first().isVisible())) {
      await swatch.first().tap();
      if (!(await sub.isVisible().catch(() => false)) && (await direct.count()) > 0 && (await direct.first().isVisible())) {
        await direct.first().tap();
      }
      return true;
    }
    return false;
  };
  if (!(await tryOpen())) {
    const pagerNext = shell.locator('[data-wb-pager="true"] button').last();
    for (let p = 0; p < 16; p += 1) {
      if (!(await pagerNext.isVisible()) || (await pagerNext.isDisabled())) break;
      await pagerNext.tap();
      if (await tryOpen()) break;
    }
  }
  await expect(sub).toBeVisible({ timeout: scaledTimeout('UI_READY', 8_000) });
  const wearBtn = sub.getByRole('button', { name: /Wear|穿上/ });
  await expect(wearBtn).toBeVisible();
  await wearBtn.tap();
  await expect(sub.getByRole('button', { name: /Take Off|脱下/ })).toBeVisible();
  await closeAllDialogs(page);
}

async function pay(page: Page, amount: number, cash: readonly string[]) {
  const checkout = page.locator('.checkout-counter');
  await expect(checkout).toBeVisible({ timeout: arrived });
  for (const digit of String(amount)) await checkout.locator('.checkout-key', { hasText: new RegExp('^' + digit + '$') }).tap();
  await expect(checkout.locator('[data-checkout-input]')).toHaveText(String(amount));
  await checkout.locator('.checkout-confirm-btn').tap();
  for (const id of cash) await checkout.locator('[data-wallet-denom-id="' + id + '"]:not([disabled])').tap();
  await checkout.locator('.checkout-pay-btn').tap();
  await expect(checkout.locator('.checkout-done-box')).toBeVisible({ timeout: saveTimeout });
  await expect(checkout).toBeHidden({ timeout: scaledTimeout('UI_READY', 15_000) });
}

async function buyInBoutique(page: Page, item: 'top_sweater_heart' | 'socks_tights_cloud') {
  await goHomeZone(page, 'entryway');
  await leaveHome(page);
  await visitFromTown(page, 'boutique');
  const sweater = item === 'top_sweater_heart';
  if (sweater) {
    await page.locator('[data-btq-rack="dress"]').tap();
    await page.locator('[data-btq-clothes-filter="top"]').tap();
  } else {
    await page.locator('[data-btq-rack="shoes_acc"]').tap();
  }
  await page.locator('[data-btq-item="' + item + '"]').tap();
  await expect(page.locator('.shop-total-pill')).toContainText(sweater ? '14' : '4');
  await page.locator('[data-btq-checkout="true"]').tap();
  if (sweater) await pay(page, 14, ['bill_10', 'coin_2', 'coin_2']);
  else await pay(page, 4, ['coin_1', 'coin_1', 'coin_1', 'coin_1']);
  await saveUntil(page, s => ownedItemsOf(s).includes(item) && coinsOf(s) === (sweater ? 46 : 22) &&
    outfitOf(s)[sweater ? 'top' : 'socks'] === item);
  await page.getByRole('button', { name: '回到小镇地图', exact: true }).tap();
  await visitFromTown(page, 'home');
  await expect(page.locator(HOME)).toBeVisible();
}

async function visitSalon(page: Page) {
  await goHomeZone(page, 'entryway');
  await leaveHome(page);
  await visitFromTown(page, 'hair_salon');
  await page.locator('[data-beauty-prop="reception_desk"]').tap();
  await page.locator('[data-oam-action="customer_service"]').tap();
  const modal = page.locator('[data-beauty-customer-modal="true"]');
  await modal.locator('[data-beauty-tab="hairStyle"]').tap();
  await modal.locator('[data-beauty-service="svc:hair_textured"]').tap();
  await modal.locator('[data-beauty-tab="hairColor"]').tap();
  await modal.locator('[data-beauty-service="svc:hairc_ocean"]').tap();
  await expect(modal.locator('.beauty-quote-text')).toContainText('合计 20 币');
  await modal.locator('[data-beauty-confirm-order="true"]').tap();
  await pay(page, 20, ['bill_20']);
  for (const seat of ['seat_style', 'seat_color']) {
    const highlight = page.locator('[data-guide-highlight="' + seat + '"]');
    await expect(highlight).toBeVisible({ timeout: arrived });
    await waitForSceneCameraSettled(page, '.beauty-world', 'transform');
    const target = page.locator('[data-beauty-prop="' + seat + '"]');
    await expect(target).toBeInViewport();
    await target.tap();
    await expect(highlight).toBeHidden({ timeout: arrived });
  }
  await expect(page.locator('[data-guide-highlight]')).toHaveCount(0);
  await saveUntil(page, s => coinsOf(s) === 26 && outfitOf(s).hairStyle === 'hair_textured' && outfitOf(s).hairColor === 'hairc_ocean');
  // 染发结束时的可见邻区不一定有接待区，入口在两个区域之间的过道。按实际门的位置滑镜头。
  const door = page.locator('[data-beauty-prop="entry_door"]');
  const stage = await page.locator('.beauty-viewport').boundingBox();
  if (!stage) throw new Error('美容院可视区域未就绪');
  const centre = { x: stage.x + stage.width / 2, y: stage.y + stage.height / 2 };
  for (let i = 0; i < 6; i++) {
    const rect = await door.boundingBox();
    if (!rect) throw new Error('找不到美容院入口');
    const dx = centre.x - (rect.x + rect.width / 2);
    const dy = centre.y - (rect.y + rect.height / 2);
    const shiftX = Math.abs(dx) < stage.width * .42 ? 0 : Math.sign(dx) * Math.min(Math.abs(dx), stage.width * .6);
    const shiftY = Math.abs(dy) < stage.height * .25 ? 0 : Math.sign(dy) * Math.min(Math.abs(dy), stage.height * .55);
    if (!shiftX && !shiftY) break;
    await swipeTouch(page, { x: centre.x - shiftX / 2, y: centre.y - shiftY / 2 },
      { x: centre.x + shiftX / 2, y: centre.y + shiftY / 2 });
    await waitForSceneCameraSettled(page, '.beauty-world', 'transform');
  }
  await expect(door).toBeInViewport({ ratio: .75 });
  await door.tap();
  await visitFromTown(page, 'home');
  await expect(page.locator(HOME)).toBeVisible();
}

async function buyWithReplay(page: Page) {
  let replays = 0;
  const handler = async (route: Route) => {
    const request = route.request().postDataJSON();
    if (request.command?.kind !== 'checkout_purchase') return route.continue();
    const first = await route.fetch();
    expect(first.status()).toBe(200);
    expect(await first.json()).toMatchObject({ commandId: request.commandId, replayed: false });
    const repeat = await route.fetch();
    expect(repeat.status()).toBe(200);
    expect(await repeat.json()).toMatchObject({ commandId: request.commandId, replayed: true });
    replays++;
    await route.fulfill({ response: first });
  };
  await page.route(ECONOMY, handler);
  try { await buyInBoutique(page, 'socks_tights_cloud'); }
  finally { await page.unroute(ECONOMY, handler); }
  expect(replays).toBe(1);
  expect((await readEconomy(page)).coins).toBe(22);
}

function settingsActions(request: Request) {
  if (!request.url().endsWith('/actions')) return [];
  return (request.postDataJSON() as SubmitActionsRequest).actions.filter(e => e.action.type === 'setSettings');
}

async function dropAppliedResponse(page: Page) {
  const sent: string[] = [];
  const handler = async (route: Route) => {
    const [command] = settingsActions(route.request());
    if (!command) return route.continue();
    sent.push(command.opId);
    if (sent.length > 1) return route.continue();
    const original = await route.fetch();
    expect(original.status()).toBe(200);
    expect((await original.json()).results).toContainEqual(expect.objectContaining({ status: 'applied', opId: command.opId }));
    await route.abort('connectionreset');
  };
  await page.route(ACTIONS, handler);
  try {
    const receipt = page.waitForResponse(r => r.url().endsWith('/receipts/query') && r.ok(), { timeout: saveTimeout });
    const next = await toggleSound(page);
    const checked = await receipt;
    expect(checked.request().postDataJSON().ids).toContain(sent[0]);
    expect((await checked.json()).receipts).toContainEqual(expect.objectContaining({ id: sent[0], kind: 'action', status: 'applied' }));
    await saveUntil(page, s => s.settings?.sound === next);
    await expectInvariant(page, () => { expect(sent).toHaveLength(1); }, { durationMs: 1500 });
  } finally {
    await page.unroute(ACTIONS, handler);
  }
}

async function editWhileWaiting(page: Page): Promise<Request> {
  // 第一个操作已由服务端写入，故意压住回包，在真实家长设置中编辑另一项，再放行。
  await openParentCenter(page);
  await parentTab(page, /设置/);
  const sound = page.getByRole('checkbox', { name: '音效', exact: true });
  const music = page.getByRole('checkbox', { name: '背景音乐（八音盒）', exact: true });
  const nextSound = !await sound.isChecked();
  const nextMusic = !await music.isChecked();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const requests: Request[] = [];
  let applied = false;
  const handler = async (route: Route) => {
    if (!settingsActions(route.request()).length) return route.continue();
    requests.push(route.request());
    if (requests.length !== 1) return route.continue();
    const first = await route.fetch();
    expect(first.status()).toBe(200);
    applied = true;
    await held;
    await route.fulfill({ response: first });
  };
  await page.route(ACTIONS, handler);
  try {
    await sound.tap();
    await expect.poll(() => applied, { timeout: saveTimeout }).toBe(true);
    await music.tap();
    await expect(music).toBeChecked({ checked: nextMusic });
    expect(requests).toHaveLength(1);
    release();
    await saveUntil(page, s => s.settings?.sound === nextSound && s.settings?.bgm === nextMusic &&
      outfitOf(s).socks === 'socks_knee_ribbon');
    await expect(sound).toBeChecked({ checked: nextSound });
    await expect(music).toBeChecked({ checked: nextMusic });
    expect(requests).toHaveLength(2);
    const [first, second] = requests.map(r => r.postDataJSON() as SubmitActionsRequest);
    expect(second.version).toBeGreaterThan(first.version);
    expect(second.actions).toContainEqual(expect.objectContaining({ action: { type: 'setSettings', patch: { bgm: nextMusic } } }));
    return requests[1];
  } finally {
    release();
    await page.unroute(ACTIONS, handler);
  }
}

async function replayCaptured(page: Page, request: Request) {
  const body = request.postDataJSON() as SubmitActionsRequest;
  return page.request.post(request.url(), {
    data: body,
    headers: {
      'x-dreamtown-request': '1', 'x-play-session': body.sessionId,
      'x-writer-epoch': String(body.writerEpoch), 'x-data-epoch': String(body.dataEpoch),
    },
  });
}

async function assertPurchases(page: Page, id: string) {
  const s = (await readSave(page, id))!;
  expect(coinsOf(s)).toBe(22);
  expect((await readEconomy(page)).coins).toBe(22);
  expect(ownedItemsOf(s)).toEqual(expect.arrayContaining(['top_sweater_heart', 'socks_tights_cloud']));
  expect(outfitOf(s)).toMatchObject({ hairStyle: 'hair_textured', hairColor: 'hairc_ocean', socks: 'socks_knee_ribbon' });
  return s;
}

test.describe('55 号 T10（E09）双设备并发、服饰互斥、权威资产与回执重放', () => {
  test('双设备 8 大并发场景，验证重进、删角与旧写入权拦截', async ({ browser }) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 780_000));
    const nickname = '双端同步员';
    await withDevices(browser, nickname, async (a, b, id) => {
      // 1. 离线穿连衣裙，在线设备经接管穿上下装。旧页重连后不能覆盖新页。
      await a.context().setOffline(true);
      await wearHomeWardrobeItem(a, 'dress', 'dress_galaxy_ball');
      expect(outfitOf((await readSave(b, id))!).dress).toBe('dress_pink');
      await takeover(b, id);
      await wearHomeWardrobeItem(b, 'top', 'top_polo');
      await wearHomeWardrobeItem(b, 'bottom', 'bottom_denim_shorts');
      await saveUntil(b, s => outfitOf(s).top === 'top_polo' && outfitOf(s).bottom === 'bottom_denim_shorts');
      await leaveDisplaced(a);
      expect(outfitOf((await readSave(b, id))!)).toMatchObject({
        dress: 'dress_none', top: 'top_polo', bottom: 'bottom_denim_shorts',
      });

      // 2. 不同槽位。新设备不能自动接收旧页的袜子，重新选角再穿上时两件都应保留。
      await b.context().setOffline(true);
      await wearHomeWardrobeItem(b, 'shoes', 'socks_crew_stripes');
      await takeover(a, id);
      await wearHomeWardrobeItem(a, 'shoes', 'shoes_high_canvas');
      await saveUntil(a, s => outfitOf(s).shoes === 'shoes_high_canvas');
      await leaveDisplaced(b);
      expect(outfitOf((await readSave(a, id))!)).toMatchObject({ socks: 'socks_none', shoes: 'shoes_high_canvas' });
      await takeover(b, id);
      await wearHomeWardrobeItem(b, 'shoes', 'socks_crew_stripes');
      await saveUntil(b, s => outfitOf(s).socks === 'socks_crew_stripes' && outfitOf(s).shoes === 'shoes_high_canvas');

      // 3. 同槽位相冲突，接管后以实际确认的上衣为准。
      await b.context().setOffline(true);
      await wearHomeWardrobeItem(b, 'top', 'top_plain_star');
      await takeover(a, id);
      await wearHomeWardrobeItem(a, 'top', 'top_hoodie_star');
      await saveUntil(a, s => outfitOf(s).top === 'top_hoodie_star');
      await leaveDisplaced(b);
      expect(outfitOf((await readSave(a, id))!).top).toBe('top_hoodie_star');

      // 4. 购买、离线编辑、重新选角，不能抹掉物品或重复扣款。
      await a.context().setOffline(true);
      await wearHomeWardrobeItem(a, 'shoes', 'socks_ankle_confetti');
      await takeover(b, id);
      await buyInBoutique(b, 'top_sweater_heart');
      await leaveDisplaced(a);
      expect(outfitOf((await readSave(b, id))!).socks).toBe('socks_crew_stripes');
      await takeover(a, id);
      await wearHomeWardrobeItem(a, 'shoes', 'socks_ankle_confetti');
      const purchase = await saveUntil(a, s => outfitOf(s).socks === 'socks_ankle_confetti');
      expect(ownedItemsOf(purchase)).toContain('top_sweater_heart');
      expect(coinsOf(purchase)).toBe(46);
      expect((await readEconomy(a)).coins).toBe(46);

      // 5. 美容院真实付款并入座，另一页旧穿搭不能回滚已购买的发型和发色。
      await a.context().setOffline(true);
      await wearHomeWardrobeItem(a, 'shoes', 'shoes_low_runner');
      await takeover(b, id);
      await visitSalon(b);
      await leaveDisplaced(a);
      expect(outfitOf((await readSave(b, id))!).shoes).toBe('shoes_high_canvas');
      await takeover(a, id);
      await wearHomeWardrobeItem(a, 'shoes', 'shoes_low_runner');
      const beauty = await saveUntil(a, s => outfitOf(s).shoes === 'shoes_low_runner');
      expect(coinsOf(beauty)).toBe(26);
      expect(outfitOf(beauty)).toMatchObject({ hairStyle: 'hair_textured', hairColor: 'hairc_ocean' });
      expect((await readEconomy(a)).beautyAppearance).toMatchObject({ hairStyle: 'hair_textured', hairColor: 'hairc_ocean' });

      // 6. 经济命令原样重放只扣一次，普通动作丢回包后须按原编号查到已确认结果。
      await buyWithReplay(a);
      await dropAppliedResponse(a);

      // 7. 同页重连补交衣柜动作，再在首份设置回执到达前更改另一项。
      await a.context().setOffline(true);
      await wearHomeWardrobeItem(a, 'shoes', 'socks_knee_ribbon');
      expect(outfitOf((await readSave(b, id))!).socks).toBe('socks_tights_cloud');
      await a.context().setOffline(false);
      await saveUntil(a, s => outfitOf(s).socks === 'socks_knee_ribbon');
      const captured = await editWhileWaiting(a);
      const before = await assertPurchases(a, id);

      // 8. 重开后资产、造型与设置保持一致。相同的已确认请求也不能跨写入代次或突破删除标记。
      await takeover(b, id);
      const stale = await replayCaptured(a, captured);
      expect(stale.status()).toBe(409);
      expect(await stale.json()).toMatchObject({ error: { code: 'WRITER_EPOCH_STALE' } });
      await reloadAndContinue(b, HOME);
      const after = await assertPurchases(b, id);
      expect(after.settings?.sound).toBe(before.settings?.sound);
      expect(after.settings?.bgm).toBe(before.settings?.bgm);
      expect(ownedItemsOf(after)).toEqual(ownedItemsOf(before));
      const toggle = b.waitForRequest(r => settingsActions(r).length > 0);
      const lastSound = await toggleSound(b);
      const current = await toggle;
      await saveUntil(b, s => s.settings?.sound === lastSound);
      await openParentCenter(b);
      await parentTab(b, /角色/);
      await b.locator('.profile-row').filter({ hasText: nickname }).getByRole('button', { name: '删除' }).tap();
      await b.getByLabel('输入昵称以确认删除').fill(nickname);
      const deleted = b.waitForResponse(r => r.request().method() === 'DELETE' && r.url().endsWith('/characters/' + id));
      await b.getByRole('button', { name: '确认删除', exact: true }).tap();
      const result = await deleted;
      expect(result.status()).toBe(200);
      expect(await result.json()).toMatchObject({ deleted: true });
      await expect(b.locator('.profiles')).toBeVisible();
      for (const [page, request] of [[a, captured], [b, current]] as const) {
        const replay = await replayCaptured(page, request);
        expect(replay.status()).toBe(404);
        expect(await replay.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
        expect(await readSave(page, id)).toBeNull();
        expect(await listProfiles(page)).toEqual([]);
      }
    });
  });

  test('连续 10 次断网重连，七次同页确认、三次明确接管，旧页不补交、不弹冲突选项、不重复写入', async ({ browser }) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 780_000));
    await withDevices(browser, '十轮重连员', async (page, peer, id) => {
      const sends: string[] = [];
      page.on('request', r => { for (const entry of settingsActions(r)) sends.push(entry.opId); });
      let confirmations = 0;
      let takeovers = 0;
      for (let round = 1; round <= 10; round++) {
        const before = (await readSave(page, id))!;
        const previous = Boolean(before.settings?.sound);
        const beforeCount = sends.length;
        await page.context().setOffline(true);
        const local = await toggleSound(page);
        expect(local).toBe(!previous);
        expect((await readSave(peer, id))!.settings?.sound).toBe(previous);
        expect(sends).toHaveLength(beforeCount);
        if ([2, 5, 9].includes(round)) {
          await takeover(peer, id);
          const top = round === 5 ? 'top_polo' : 'top_plain_star';
          await wearHomeWardrobeItem(peer, 'top', top);
          await saveUntil(peer, s => outfitOf(s).top === top);
          await leaveDisplaced(page);
          expect(sends).toHaveLength(beforeCount);
          await takeover(page, id);
          await expect(page.locator('[data-hud="sound"]')).toHaveAttribute('aria-label', previous ? /声音：开/ : /声音：关/);
          const verified = (await readSave(page, id))!;
          expect(verified.settings?.sound).toBe(previous);
          expect(outfitOf(verified).top).toBe(top);
          takeovers++;
        } else {
          const received = page.waitForResponse(r => r.ok() && settingsActions(r.request()).length > 0, { timeout: saveTimeout });
          await page.context().setOffline(false);
          const response = await received;
          expect(sends).toHaveLength(beforeCount + 1);
          expect((await response.json()).results).toContainEqual(expect.objectContaining({ opId: sends[beforeCount], status: 'applied' }));
          await saveUntil(page, s => s.settings?.sound === local);
          confirmations++;
        }
        await expect(page.getByRole('button', { name: /使用云端|保留本机|解决冲突/ })).toHaveCount(0);
        expect((await readSave(peer, id))!.profile?.revision).toBeGreaterThan(Number(before.profile?.revision));
      }
      expect(confirmations).toBe(7);
      expect(takeovers).toBe(3);
      expect(new Set(sends).size).toBe(7);
      await expectInvariant(page, () => { expect(sends).toHaveLength(7); }, { durationMs: 1500 });
      expect((await readEconomy(page)).coins).toBe(60);
    });
  });
});
