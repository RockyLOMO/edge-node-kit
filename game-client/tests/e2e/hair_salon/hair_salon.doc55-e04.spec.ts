/**
 * 55 号 H-11 E04 真实浏览器完整验收（iPad Air 11 1180×820）。
 *
 * 覆盖：
 * 1. 男孩与女孩双身形分别进入星光美容院，选取 55 号新增发型与双色渐变发色（hair_textured + hairc_ocean，另验 hairc_sunset 预览）；
 * 2. 镜前预览仅改 preview SVG，支付前绝不修改实际存档、经济投影或舞台角色 SVG；
 * 3. 收银台原子扣款只扣一次、服务价保持原定价（8+12=20 币），按高亮服务椅渐进揭示后实际发型与渐变发色更新；
 * 4. 刷新美容院与返回小屋后人物 SVG 仍一致渲染同款 55 发型（M102 134... textured bangs）与渐变（#3D9DEB）；
 * 5. 男孩与女孩使用同一款发型 + 渐变发色均正确无错位；
 * 6. 当前已穿同款服务禁用且直调 beauty_service_purchase 被 400 拒绝；相同 commandId 重复支付洗护服务幂等不双扣；
 *    现行角色动作接口忽略 setOutfit 伪造的 hairStyle/hairColor、
 *    以 not_authorized 拒绝篡改 appearance.eyes，合法 setSettings 变更照常保存并在重开投影后保持；
 * 7. ownedItems 不含 service_only 发型（不越权授予），52 号美容院打工岗位照常可入职并投影围裙。
 */
import type { Page } from '@playwright/test';
import { BEAUTY_SERVICE_BY_ID } from '../../../../shared/actor/appearance';
import { liveWriterOf, postBeautyCommandAsPage, trackLiveWriterSessions } from './salonCommands';
import type { BeautyCommandPayload, EconomyCommandResult } from '../../../../shared/protocol';
import type { GetCharacterChangesResult, SubmitActionsResult } from '../../../../shared/save/playProtocol';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import {
  closeAllDialogs,
  createCharacter,
  currentCharacterId,
  dismissGuide,
  expect,
  gotoScene,
  openApp,
  outfitOf,
  ownedItemsOf,
  readEconomy,
  readSave,
  readServer,
  reloadAndContinue,
  saveUntil,
  test,
  until,
  waitCloudSaved,
  waitForSceneCameraSettled,
} from '../helpers';

const SALON_SCENE = '[data-beauty-salon-scene="true"]';
const SALON_WORLD = '.beauty-world';
const SALON_PLAYER = `${SALON_SCENE} [data-entity="player"]`;
const HOME_PLAYER = '.room-editor [data-entity="player"]';

const BEAUTY_NEIGHBORS: Readonly<Record<string, readonly string[]>> = {
  reception: ['wash', 'color', 'makeup'],
  wash: ['reception', 'style', 'color', 'makeup'],
  style: ['wash', 'checkout', 'makeup', 'waiting_exit'],
  checkout: ['style', 'makeup', 'waiting_exit'],
  color: ['reception', 'wash', 'makeup'],
  makeup: ['wash', 'style', 'color', 'waiting_exit'],
  waiting_exit: ['style', 'checkout', 'makeup'],
};

function dist(from: string, goal: string): number {
  if (from === goal) return 0;
  const q: Array<[string, number]> = [[from, 0]];
  const seen = new Set([from]);
  while (q.length > 0) {
    const [cur, d] = q.shift()!;
    for (const next of BEAUTY_NEIGHBORS[cur] ?? []) {
      if (next === goal) return d + 1;
      if (!seen.has(next)) {
        seen.add(next);
        q.push([next, d + 1]);
      }
    }
  }
  return Number.POSITIVE_INFINITY;
}

async function goBeautyZone(page: Page, target: string): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    const targets = await page
      .locator('[data-zone-nav-target]')
      .evaluateAll((nodes) => nodes.map((n) => n.getAttribute('data-zone-nav-target') ?? ''));
    if (targets.includes(target)) {
      await page.locator(`[data-zone-nav-target="${target}"]`).tap();
      await waitForSceneCameraSettled(page, SALON_WORLD, 'transform');
      return;
    }
    const next = targets.filter(Boolean).sort((a, b) => dist(a, target) - dist(b, target))[0];
    if (!next) break;
    await page.locator(`[data-zone-nav-target="${next}"]`).tap();
    await waitForSceneCameraSettled(page, SALON_WORLD, 'transform');
  }
  throw new Error(`美容院分区导航未能切换到 ${target}`);
}

async function takeSeat(page: Page, seatId: 'seat_style' | 'seat_color', done: () => Promise<boolean>, label: string): Promise<void> {
  const seat = page.locator(`[data-beauty-prop="${seatId}"]`);
  const retryHint = page.getByText('请再点一次高亮的服务椅');
  await seat.click({ force: true });
  await until(
    async () => {
      if (await done()) return true;
      if (await retryHint.isVisible()) await seat.click({ force: true });
      return false;
    },
    label,
    scaledTimeout('ACTOR_ARRIVED', 25_000),
  );
}

/** 验证角色或预览容器内确实按 bodyType 渲染出 hair_textured 刘海几何与海洋渐变 #3D9DEB */
async function expectTexturedOceanHair(page: Page, containerSelector: string, bodyType: 'boy' | 'girl'): Promise<void> {
  const root = page.locator(containerSelector).first();
  await expect(root).toBeVisible({ timeout: scaledTimeout('UI_READY', 15_000) });
  await expect(root.locator(`.rig-arm[data-body="${bodyType}"]:visible`).first()).toBeVisible();
  const rendered = await root.evaluate((el) => {
    const grads = [...el.querySelectorAll('linearGradient[id^="hairGrad_"] stop[offset="0%"]')].map((s) => s.getAttribute('stop-color') ?? '');
    const frontPaths = [...el.querySelectorAll('.dir-front .layer-front-hair path, .layer-front-hair path')];
    const frontPath = frontPaths.map((p) => p.getAttribute('d') ?? '').join('\n');
    const frontFills = frontPaths.map((p) => p.getAttribute('fill') ?? '');
    return { grads, frontPath, frontFills };
  });
  expect(rendered.grads.length, `${containerSelector} 至少 1 个方向渲染 hairGrad`).toBeGreaterThanOrEqual(1);
  for (const c of rendered.grads) expect(c, `${containerSelector} 渐变停靠点应为海洋渐变主色 #3D9DEB`).toBe('#3D9DEB');
  expect(rendered.frontFills.some((f) => /^url\(#hairGrad_/.test(f)), `${containerSelector} 刘海应使用 hairGrad 渐变填充`).toBe(true);
  expect(rendered.frontPath, `${containerSelector} 应渲染层次碎发 hair_textured 刘海路径`).toContain('L200 118 L192 128 L178 112');
}

async function buyTexturedOceanFlow(page: Page, bodyType: 'boy' | 'girl', nickname: string): Promise<{ characterId: string; coinsBefore: number }> {
  trackLiveWriterSessions(page);
  await openApp(page);
  await createCharacter(page, { bodyType, nickname });
  await dismissGuide(page);
  const characterId = (await currentCharacterId(page))!;
  expect(characterId).toBeTruthy();
  await gotoScene(page, 'hair_salon');
  await expect(page.locator(SALON_SCENE)).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 25_000) });

  const econBefore = await readEconomy(page);
  const saveBefore = (await readSave(page))!;
  const coinsBefore = econBefore.coins;
  const hairBefore = outfitOf(saveBefore).hairStyle;
  const colorBefore = outfitOf(saveBefore).hairColor;

  // 验证 52 号服务价未被修改
  expect(BEAUTY_SERVICE_BY_ID.get('svc:hair_textured')?.price).toBe(8);
  expect(BEAUTY_SERVICE_BY_ID.get('svc:hairc_ocean')?.price).toBe(12);
  expect(BEAUTY_SERVICE_BY_ID.get('svc:hairc_sunset')?.price).toBe(12);

  // 打开安娜顾客模式选发型 + 渐变发色
  await page.locator('[data-beauty-prop="reception_desk"]').click();
  const menu = page.locator('[data-object-menu="true"]');
  await expect(menu).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
  await menu.locator('[data-oam-action="customer_service"]').click();

  const modal = page.locator('[data-beauty-customer-modal="true"]');
  await expect(modal).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });

  // 选中 55 号新增发型 hair_textured
  await modal.locator('[data-beauty-tab="hairStyle"]').click();
  await modal.locator('[data-beauty-service="svc:hair_textured"]').click();

  // 先点日落渐变看预览，再换海洋渐变 hairc_ocean（8+12=20 币）
  await modal.locator('[data-beauty-tab="hairColor"]').click();
  await modal.locator('[data-beauty-service="svc:hairc_sunset"]').click();
  await expect
    .poll(() => modal.locator('.create-preview-stage linearGradient[id^="hairGrad_"] stop[offset="0%"]').first().getAttribute('stop-color'))
    .toBe('#FF7E6B');
  await modal.locator('[data-beauty-service="svc:hairc_ocean"]').click();
  await expect(modal.locator('.beauty-quote-text')).toContainText('合计 20 币');
  await expectTexturedOceanHair(page, '[data-beauty-customer-modal="true"] .create-preview-stage', bodyType);

  // 预览不改变真实存档、经济投影或场景舞台中的人物外观
  expect((await readEconomy(page)).coins).toBe(coinsBefore);
  expect((await readEconomy(page)).beautyAppearance?.hairStyle).toBe(hairBefore);
  expect(outfitOf((await readSave(page))!).hairStyle).toBe(hairBefore);
  expect(outfitOf((await readSave(page))!).hairColor).toBe(colorBefore);
  await expect(page.locator(`${SALON_PLAYER} linearGradient[id^="hairGrad_"]`)).toHaveCount(0);

  // 去收银台付款（20 币只扣一次）
  await modal.locator('[data-beauty-confirm-order="true"]').click();
  const checkout = page.locator('.checkout-counter');
  await expect(checkout).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
  await checkout.locator('.checkout-key', { hasText: /^2$/ }).tap();
  await checkout.locator('.checkout-key', { hasText: /^0$/ }).tap();
  await expect(checkout.locator('[data-checkout-input]')).toHaveText('20');
  await checkout.locator('.checkout-confirm-btn').tap();

  const bill20 = checkout.locator('[data-wallet-denom-id="bill_20"]:not([disabled])');
  await expect(bill20).toBeVisible({ timeout: scaledTimeout('UI_READY', 8_000) });
  await bill20.tap();
  await checkout.locator('.checkout-pay-btn').tap();
  await expect(checkout.locator('.checkout-done-box')).toBeVisible({ timeout: scaledTimeout('SAVE_CLOUD', 25_000) });
  await expect(checkout).toBeHidden({ timeout: scaledTimeout('UI_READY', 15_000) });

  // 按高亮顺序在造型椅与染发椅完成渐进揭示
  await expect(page.locator('[data-guide-highlight="seat_style"]')).toBeVisible({ timeout: scaledTimeout('ACTION', 15_000) });
  await takeSeat(
    page,
    'seat_style',
    async () => (await page.locator('[data-guide-highlight="seat_color"]').count()) > 0,
    '造型椅完成后应高亮染发椅',
  );
  await goBeautyZone(page, 'color');
  await takeSeat(
    page,
    'seat_color',
    async () => (await page.locator('[data-guide-highlight]').count()) === 0,
    '染发椅完成后高亮应清除',
  );

  // 确认扣款只一次、外观实时生效
  await expect.poll(async () => (await readEconomy(page)).coins, { timeout: scaledTimeout('SAVE_CLOUD') }).toBe(coinsBefore - 20);
  expect((await readEconomy(page)).beautyAppearance).toMatchObject({
    hairStyle: 'hair_textured',
    hairColor: 'hairc_ocean',
  });
  await expectTexturedOceanHair(page, SALON_PLAYER, bodyType);

  // 刷新美容院：外观、金币保持
  await reloadAndContinue(page, SALON_SCENE);
  expect((await readEconomy(page)).coins).toBe(coinsBefore - 20);
  expect((await readEconomy(page)).beautyAppearance).toMatchObject({
    hairStyle: 'hair_textured',
    hairColor: 'hairc_ocean',
  });
  await expectTexturedOceanHair(page, SALON_PLAYER, bodyType);

  // 返回小屋：人物渲染一致，ownedItems 不包含 service_only 发型
  await gotoScene(page, 'home');
  await expect(page.locator('.room-editor.is-live-home')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 25_000) });
  const homeSave = await saveUntil(
    page,
    (s) => outfitOf(s).hairStyle === 'hair_textured' && outfitOf(s).hairColor === 'hairc_ocean',
    '回小屋后新发型与渐变发色应与权威外观一致',
  );
  expect(homeSave.profile?.appearance).toMatchObject({ bodyType });
  expect(ownedItemsOf(homeSave)).not.toContain('hair_textured');
  expect(ownedItemsOf(homeSave)).not.toContain('hairc_ocean');
  await expectTexturedOceanHair(page, HOME_PLAYER, bodyType);

  return { characterId, coinsBefore };
}

test.describe('55 号 E04：美容院新增发型与渐变发色完整端到端验收（1180×820）', () => {
  test('男孩身形选层次碎发与海洋渐变：预览不改真档→单次扣款→刷新及回小屋一致→防重复/幂等/动作防篡改及52打工不受破坏', async ({ page }) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 480_000));
    const { characterId, coinsBefore } = await buyTexturedOceanFlow(page, 'boy', '海浪少年');

    // 回到美容院验证当前已选款式处于 disabled 状态，且 52 打工岗位照常可用（围裙投影、取消释放正常）
    await gotoScene(page, 'hair_salon');
    await expect(page.locator(SALON_SCENE)).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 25_000) });
    await page.locator('[data-beauty-prop="reception_desk"]').click();
    const menu = page.locator('[data-object-menu="true"]');
    await expect(menu).toBeVisible();
    await menu.locator('[data-oam-action="customer_service"]').click();
    const modal = page.locator('[data-beauty-customer-modal="true"]');
    await modal.locator('[data-beauty-tab="hairStyle"]').click();
    await expect(modal.locator('[data-beauty-service="svc:hair_textured"]')).toBeDisabled();
    await modal.locator('[data-beauty-tab="hairColor"]').click();
    await expect(modal.locator('[data-beauty-service="svc:hairc_ocean"]')).toBeDisabled();
    await closeAllDialogs(page);

    await page.locator('[data-beauty-prop="reception_desk"]').click();
    await expect(menu).toBeVisible();
    await menu.locator('[data-oam-action="apply_work"]').click();
    await page.locator('[data-beauty-role="hair_stylist"]').click();
    await expect(page.locator('[data-scene-status-slot="true"]')).toContainText(/Hair Stylist|发型师/, { timeout: scaledTimeout('UI_READY', 15_000) });
    await expect.poll(async () => page.locator(`${SALON_PLAYER} .layer-uniform`).count(), { timeout: scaledTimeout('UI_READY') }).toBeGreaterThanOrEqual(1);
    await expect.poll(async () => (await readEconomy(page)).serviceWork?.role ?? null, { timeout: scaledTimeout('SAVE_CLOUD') }).toBe('hair_stylist');

    // 下班脱下工作围裙，恢复海浪少年永久发型与渐变
    await page.locator('[data-beauty-prop="reception_desk"]').click();
    await expect(menu).toBeVisible();
    await menu.locator('[data-oam-action="clock_out"]').click();
    await expect.poll(async () => page.locator(`${SALON_PLAYER} .layer-uniform`).count(), { timeout: scaledTimeout('UI_READY') }).toBe(0);
    await expectTexturedOceanHair(page, SALON_PLAYER, 'boy');
    expect((await readEconomy(page)).coins).toBe(coinsBefore - 20);
    await waitCloudSaved(page);

    // 69 号现行接口下的权限边界、重复请求拒绝与幂等验证（通过 Playwright context request 直调，避免预期 4xx 进入页面 issues）
    // 先确认当前页写入会话与最新服务端投影对齐，再读取防篡改基线
    await reloadAndContinue(page, SALON_SCENE);
    const beforeTamper = (await readSave(page, characterId))!;
    expect(outfitOf(beforeTamper).hairStyle).toBe('hair_textured');
    expect(outfitOf(beforeTamper).hairColor).toBe('hairc_ocean');
    const eyesBefore = String((beforeTamper.profile?.appearance as Record<string, unknown> | undefined)?.eyes ?? '');
    expect(eyesBefore).toBeTruthy();
    const tamperEyes = eyesBefore === 'green' ? 'blue' : 'green';
    const nextSound = beforeTamper.settings?.sound !== true;

    const baseAppUrl = page.url().split('#')[0]!;
    const actionsApiUrl = new URL(`api/v1/characters/${encodeURIComponent(characterId)}/actions`, baseAppUrl).href;
    const csrf = { 'x-dreamtown-request': '1' };

    // 2) 现行 actions 接口：同批提交伪造发型/发色、篡改瞳色与合法设置变更，各自独立核验、互不污染
    const runStamp = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    let submitBody: SubmitActionsResult | null = null;
    let baseVersion = 0;
    let expectedResults: Array<{ opId: string; status: 'applied' | 'rejected'; reason?: string }> | null = null;
    for (let attempt = 0; attempt < 4 && !submitBody; attempt += 1) {
      const writer = await liveWriterOf(page, characterId);
      const changes = await readServer<GetCharacterChangesResult>(page, `characters/${encodeURIComponent(characterId)}/changes?knownVersion=0`);
      baseVersion = changes.version;
      const stamp = `${runStamp}_${attempt}`;
      const ids = { outfit: `e04_outfit_${stamp}`, eyes: `e04_eyes_${stamp}`, settings: `e04_settings_${stamp}` };
      const res = await page.request.post(actionsApiUrl, {
        headers: {
          ...csrf,
          'x-play-session': writer.sessionId,
          'x-writer-epoch': String(writer.writerEpoch),
          'x-data-epoch': String(changes.dataEpoch),
        },
        data: {
          sessionId: writer.sessionId,
          writerEpoch: writer.writerEpoch,
          dataEpoch: changes.dataEpoch,
          version: changes.version,
          batchId: `e04_batch_${stamp}`,
          actions: [
            { opId: ids.outfit, sequence: 1, mapId: changes.mapId, dependsOn: [], action: { type: 'setOutfit', subject: 'self', outfit: { hairStyle: 'hair_twin', hairColor: 'hairc_pink' } } },
            { opId: ids.eyes, sequence: 2, mapId: changes.mapId, dependsOn: [], action: { type: 'setAppearance', appearance: { eyes: tamperEyes } } },
            { opId: ids.settings, sequence: 3, mapId: changes.mapId, dependsOn: [], action: { type: 'setSettings', patch: { sound: nextSound } } },
          ],
        },
      });
      if (res.status() === 409) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: { code?: string } };
        if (errBody.error?.code === 'VERSION_CONFLICT') continue;
      }
      expect(res.status(), '提交现行角色动作接口应返回 200（逐项给出 applied/rejected 回执）').toBe(200);
      submitBody = (await res.json()) as SubmitActionsResult;
      expectedResults = [
        { opId: ids.outfit, status: 'applied' },
        { opId: ids.eyes, status: 'rejected', reason: 'not_authorized' },
        { opId: ids.settings, status: 'applied' },
      ];
    }
    if (!submitBody || !expectedResults) throw new Error('现行角色动作接口多次 VERSION_CONFLICT 仍未提交成功');
    expect(submitBody.results).toMatchObject(expectedResults);
    // 被拒绝的篡改项不推进版本，仅两项有效 applied 各推进一次版本
    expect(submitBody.version).toBe(baseVersion + 2);

    const afterActions = (await readSave(page, characterId))!;
    expect(afterActions.settings?.sound).toBe(nextSound);
    expect(outfitOf(afterActions).hairStyle).toBe('hair_textured');
    expect(outfitOf(afterActions).hairColor).toBe('hairc_ocean');
    expect((afterActions.profile?.appearance as Record<string, unknown> | undefined)?.eyes).toBe(eyesBefore);

    // 重复服务（已穿同款 hair_textured）必须被 400 COMMAND_REJECTED 拒绝，不扣款
    const dupLookRes = await postBeautyCommandAsPage(page, characterId, `e04_duplook_${Date.now()}`, {
      kind: 'beauty_service_purchase',
      orderId: `e04_dup_ord_${Date.now()}`,
      serviceIds: ['svc:hair_textured'],
      paid: { bill_10: 1 },
    });
    expect(dupLookRes.status()).toBe(400);
    expect(((await dupLookRes.json()) as { error?: { code?: string } }).error?.code).toBe('COMMAND_REJECTED');
    expect((await readEconomy(page)).coins).toBe(coinsBefore - 20);

    // 同一个 commandId 重放可重复洗护（4 币）：第一次扣 4 币，第二次幂等重放绝不再扣
    const stableCid = `e04_idem_${Date.now()}`;
    const washCommand: BeautyCommandPayload = {
      kind: 'beauty_service_purchase',
      orderId: `e04_wash_${Date.now()}`,
      serviceIds: ['wash_bubble'],
      paid: { coin_5: 1 },
    };
    const wash1 = await postBeautyCommandAsPage(page, characterId, stableCid, washCommand);
    expect(wash1.status()).toBe(200);
    const wash1Body = (await wash1.json()) as EconomyCommandResult;
    const wash2 = await postBeautyCommandAsPage(page, characterId, stableCid, washCommand);
    expect(wash2.status()).toBe(200);
    const wash2Body = (await wash2.json()) as EconomyCommandResult;
    expect(wash2Body.replayed).toBe(true);
    expect(wash1Body.projection.coins).toBe(coinsBefore - 24);
    expect(wash2Body.projection.coins).toBe(coinsBefore - 24);

    // 重新载入同步最新服务端版本，确认外观、设置与金额重开投影一致
    await reloadAndContinue(page, SALON_SCENE);
    expect((await readEconomy(page)).coins).toBe(coinsBefore - 24);
    expect((await readSave(page, characterId))!.settings?.sound).toBe(nextSound);
    await expectTexturedOceanHair(page, SALON_PLAYER, 'boy');
  });

  test('女孩身形使用同一款 55 发型（hair_textured）与海洋渐变（hairc_ocean）：四向预览、购买、刷新与回小屋均正确', async ({ page }) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 360_000));
    await buyTexturedOceanFlow(page, 'girl', '海浪女孩');
  });
});
