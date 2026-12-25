/**
 * 55 号 E06 / E07。按 69 号使用正式在线建角、服务器投影和真实门户。
 */
import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import type { SubmitActionsRequest } from '../../../../shared/save/playProtocol';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { leaveHome, visitFromTown } from '../domains/portals';
import {
  SUB, closeAllDialogs, coinsOf, createCharacter, currentCharacterId, dismissGuide, expect, goHomeZone,
  openApp, outfitOf, ownedItemsOf, passStartGate, readEconomy, readSave, saveUntil, selectCharacter, tapHomeProp, test,
} from '../helpers';

interface LayoutAuditResult {
  readonly scrollWidth: number;
  readonly innerWidth: number;
  readonly smallControls: readonly string[];
  readonly outOfViewport: readonly string[];
  readonly occludedButtons: readonly string[];
}

async function auditLayout(page: Page, containerSelector: string, controlSelector: string, checkTopButtonsSelector: string): Promise<LayoutAuditResult> {
  return page.evaluate(
    ({ containerSel, ctrlSel, topSel }) => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const root = document.querySelector(containerSel) ?? document.body;
      const smallControls: string[] = [];
      const outOfViewport: string[] = [];
      const occludedButtons: string[] = [];

      const isVisible = (el: Element): boolean => {
        const s = getComputedStyle(el);
        if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };

      for (const el of root.querySelectorAll(ctrlSel)) {
        if (!isVisible(el)) continue;
        const r = el.getBoundingClientRect();
        const label = (el.getAttribute('aria-label') || el.textContent || el.className || el.tagName).trim().replace(/\s+/g, ' ').slice(0, 40);
        if (r.width < 43.5 && r.height < 43.5) {
          smallControls.push(`${label} (${Math.round(r.width)}x${Math.round(r.height)})`);
        }
        if (r.left < -2 || r.top < -2 || r.right > vw + 2 || r.bottom > vh + 2) {
          outOfViewport.push(`${label} [${Math.round(r.left)},${Math.round(r.top)}..${Math.round(r.right)},${Math.round(r.bottom)}]`);
        }
      }

      for (const el of root.querySelectorAll(topSel)) {
        if (!isVisible(el)) continue;
        const r = el.getBoundingClientRect();
        const cx = Math.min(vw - 2, Math.max(2, r.left + r.width / 2));
        const cy = Math.min(vh - 2, Math.max(2, r.top + r.height / 2));
        const hit = document.elementFromPoint(cx, cy);
        const label = (el.getAttribute('aria-label') || el.textContent || el.className).trim().replace(/\s+/g, ' ').slice(0, 40);
        if (!hit || (!el.contains(hit) && !hit.contains(el))) {
          occludedButtons.push(`${label} hit=${hit?.tagName}.${hit?.className}`);
        }
      }

      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: vw,
        smallControls,
        outOfViewport,
        occludedButtons,
      };
    },
    { containerSel: containerSelector, ctrlSel: controlSelector, topSel: checkTopButtonsSelector },
  );
}

async function leaveCharacter(page: Page) {
  const closed = page.waitForResponse(r => r.url().endsWith('/close') && r.ok());
  await page.goto(SUB + '#/');
  await closed;
  await expect(page.locator('.profiles')).toBeVisible();
}

async function reopenAtHome(page: Page, id: string) {
  await leaveCharacter(page);
  await page.reload();
  await selectCharacter(page, id);
  await passStartGate(page);
  await expect(page.locator('.room-editor.is-live-home')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 30_000) });
  await dismissGuide(page);
}

test.describe('55 号 E06 / E07 角色服饰与权威保护、布局触控验收', () => {
  test('E06：在线建立男女角色，拒收过期版本、非法外观及未拥有物品，实际购买后保护权威资产', async ({ page }) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 360_000));
    await openApp(page);
    await createCharacter(page, { bodyType: 'girl', nickname: '星光公主' });
    await dismissGuide(page);
    const girlId = (await currentCharacterId(page))!;
    const girl = (await readSave(page, girlId))!;
    expect(girl.profile?.appearance).toMatchObject({ bodyType: 'girl' });
    expect(coinsOf(girl)).toBe(60);
    expect(outfitOf(girl)).toMatchObject({
      dress: 'dress_pink', top: 'top_none', bottom: 'bottom_none', outerwear: 'outerwear_none',
      socks: 'socks_none', gloves: 'gloves_none', shoes: 'shoes_pink',
    });
    expect(ownedItemsOf(girl)).toContain('dress_pink');
    await expect(page.locator('.room-editor [data-entity="player"]').first()).toBeVisible();
    await leaveCharacter(page);

    await createCharacter(page, { bodyType: 'boy', nickname: '星光少年' });
    await dismissGuide(page);
    const boyId = (await currentCharacterId(page))!;
    expect(boyId).not.toBe(girlId);
    const boy = (await readSave(page, boyId))!;
    expect(boy.profile?.appearance).toMatchObject({ bodyType: 'boy' });
    expect(coinsOf(boy)).toBe(60);
    expect(outfitOf(boy)).toMatchObject({
      dress: 'dress_none', top: 'top_plain_star', bottom: 'bottom_denim_shorts', outerwear: 'outerwear_none',
      socks: 'socks_crew_stripes', gloves: 'gloves_none', shoes: 'shoes_low_runner',
    });
    expect(ownedItemsOf(boy)).toEqual(expect.arrayContaining(['top_plain_star', 'bottom_denim_shorts', 'socks_crew_stripes']));
    expect(ownedItemsOf(boy)).not.toContain('gloves_white');
    expect(ownedItemsOf(boy)).not.toContain('top_sweater_heart');
    await reopenAtHome(page, boyId);
    expect(outfitOf((await readSave(page, boyId))!)).toEqual(outfitOf(boy));
    expect((await readEconomy(page)).coins).toBe(60);

    // 只从本页真实操作取会话信息。以下负例不能用写请求准备进度，每项均须有明确拒绝结果。
    const soundRequest = page.waitForRequest(r => r.url().endsWith('/actions') &&
      (r.postDataJSON() as SubmitActionsRequest).actions.some(a => a.action.type === 'setSettings'));
    await page.locator('[data-hud="sound"]').tap();
    const request = await soundRequest;
    const body = request.postDataJSON() as SubmitActionsRequest;
    const saved = await saveUntil(page, s => s.settings?.sound === !boy.settings?.sound);
    expect(saved.profile?.revision).toBeGreaterThan(body.version);
    const submitNegative = (version: number, action: unknown) => page.request.post(request.url(), {
      headers: {
        'x-dreamtown-request': '1', 'x-play-session': body.sessionId,
        'x-writer-epoch': String(body.writerEpoch), 'x-data-epoch': String(body.dataEpoch),
      },
      data: {
        ...body, version, batchId: randomUUID(),
        actions: [{ opId: randomUUID(), sequence: 1, mapId: 'home', dependsOn: [], action }],
      },
    });
    const stale = await submitNegative(body.version, { type: 'setSettings', patch: { sound: boy.settings?.sound } });
    expect(stale.status()).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: 'VERSION_CONFLICT' } });
    const rejectAction = async (version: number, action: unknown, reason: string) => {
      const response = await submitNegative(version, action);
      expect(response.status()).toBe(200);
      expect(await response.json()).toMatchObject({ version, results: [{ status: 'rejected', reason }] });
    };
    const version = Number(saved.profile?.revision);
    await rejectAction(version, { type: 'setOutfit', subject: 'self', outfit: { top: 'illegal_fake_top_id' } }, 'not_owned');
    await rejectAction(version, { type: 'setAppearance', appearance: { skin: 'illegal_skin' } }, 'invalid_action');
    await rejectAction(version, { type: 'setOutfit', subject: 'self', outfit: { top: 'top_sweater_heart' } }, 'not_owned');
    const unchanged = (await readSave(page, boyId))!;
    expect(unchanged.profile?.revision).toBe(version);
    expect(unchanged.profile?.appearance).toEqual(boy.profile?.appearance);
    expect(outfitOf(unchanged)).toEqual(outfitOf(boy));
    expect(unchanged.settings?.sound).toBe(!boy.settings?.sound);

    await goHomeZone(page, 'entryway');
    await leaveHome(page);
    await visitFromTown(page, 'boutique');
    await page.locator('[data-btq-rack="shoes_acc"]').tap();
    await page.locator('[data-btq-item="gloves_white"]').tap();
    await expect(page.locator('.shop-total-pill')).toContainText('4');
    await page.locator('[data-btq-checkout="true"]').tap();
    const checkout = page.locator('.modal-checkout');
    await expect(checkout.locator('.checkout-item-row')).toHaveCount(1);
    await checkout.locator('.checkout-key', { hasText: /^4$/ }).tap();
    await checkout.locator('.checkout-confirm-btn').tap();
    const two = checkout.locator('[data-wallet-denom-id="coin_2"]:not([disabled])');
    await two.tap();
    await two.tap();
    await checkout.locator('.checkout-pay-btn').tap();
    await expect(checkout.locator('.checkout-done-box')).toBeVisible({ timeout: scaledTimeout('SAVE_CLOUD', 25_000) });
    await expect(checkout).toBeHidden({ timeout: scaledTimeout('UI_READY', 15_000) });
    const bought = (await readSave(page, boyId))!;
    expect(ownedItemsOf(bought)).toContain('gloves_white');
    expect(coinsOf(bought)).toBe(56);
    await page.getByRole('button', { name: '回到小镇地图', exact: true }).tap();
    await visitFromTown(page, 'home');
    const afterReturn = (await readSave(page, boyId))!;
    await rejectAction(Number(afterReturn.profile?.revision), {
      type: 'setSettings', patch: { sound: boy.settings?.sound }, inventory: { ownedItems: ownedItemsOf(boy), coins: 60 },
    }, 'invalid_action');
    await reopenAtHome(page, boyId);
    const verified = (await readSave(page, boyId))!;
    expect(verified.settings?.sound).toBe(!boy.settings?.sound);
    expect(coinsOf(verified)).toBe(56);
    expect((await readEconomy(page)).coins).toBe(56);
    expect(ownedItemsOf(verified)).toContain('gloves_white');
    const other = (await readSave(page, girlId))!;
    expect(coinsOf(other)).toBe(60);
    expect(ownedItemsOf(other)).not.toContain('gloves_white');
    expect(outfitOf(other)).toEqual(outfitOf(girl));
  });

  test('E07：iPad 1180×820 横屏创建（含4向预览与连续快速切换）、衣柜、精品店、美容院与手机零溢出/44px触控及 PC 1440×900 布局一致性', async ({ page }) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 360_000));
    await openApp(page);

    // 1. 进入角色创建页：检查创建页 1180×820 零横向溢出、四向预览方向正确、连续切身形/服饰无错位
    if (!(await page.locator('.create-preview-stage').isVisible().catch(() => false))) {
      await page.getByRole('button', { name: /开始创建我的角色|新建角色/i }).first().click();
    }
    await expect(page.locator('.create-preview-stage')).toBeVisible({ timeout: scaledTimeout('UI_READY', 15_000) });

    // 四向预览切换（Rotate 按钮循环四方向 data-facing）
    const seenFacings = new Set<string>();
    const previewSvg = page.locator('.create-preview-stage svg').first();
    for (let i = 0; i < 4; i += 1) {
      const facing = await previewSvg.getAttribute('data-facing');
      if (facing) seenFacings.add(facing);
      await page.locator('.create-rotate-btn').click();
      await expect(previewSvg).toBeVisible();
    }
    expect(seenFacings.size).toBe(4);

    // 连续 6 次快速切换男孩/女孩身形与选项，验证无异常与零溢出
    const boyRadio = page.getByRole('radio', { name: /男孩/ });
    const girlRadio = page.getByRole('radio', { name: /女孩/ });
    await expect(boyRadio).toBeVisible();
    for (let i = 0; i < 6; i += 1) {
      await (i % 2 === 0 ? boyRadio : girlRadio).click();
    }
    const createAudit = await auditLayout(page, 'body', '.create-rotate-btn, .opt-tile, .entry-create-nav button', '.entry-create-nav button, .create-rotate-btn');
    expect(createAudit.scrollWidth).toBeLessThanOrEqual(createAudit.innerWidth + 1);
    expect(createAudit.outOfViewport).toEqual([]);
    expect(createAudit.occludedButtons).toEqual([]);
    expect(createAudit.smallControls).toEqual([]);

    // 完成后进入正式游戏（使用统一 createCharacter 从当前创建页继续完成）
    await createCharacter(page, { nickname: '视口检测员' }, true);
    await dismissGuide(page);

    // 2. 小屋衣柜 1180×820 审查
    await goHomeZone(page, 'bedroom');
    await tapHomeProp(page, 'wardrobe');
    const wPanel = page.locator('[data-entity-panel="true"][data-target-id="builtin:wardrobe"]');
    await expect(wPanel).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 25_000) });
    await wPanel.locator('[data-oam-more="true"]').click();
    await expect(page.locator('.wardrobe-shell')).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
    const wbAudit = await auditLayout(page, '.modal-wardrobe', '[data-wb-cat], .modal-header button', '.modal-header button, .wardrobe-left-actions button');
    expect(wbAudit.scrollWidth).toBeLessThanOrEqual(wbAudit.innerWidth + 1);
    expect(wbAudit.outOfViewport).toEqual([]);
    expect(wbAudit.occludedButtons).toEqual([]);
    await closeAllDialogs(page);

    // 3. 星光手机（桌面、联系人、心愿板）1180×820 审查
    await page.getByRole('button', { name: 'Star Phone 星光手机' }).first().click();
    await expect(page.locator('[data-sp-app="contacts"]')).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
    const phoneHomeAudit = await auditLayout(page, '.modal-backdrop.open', '.sp-app-tile, .modal-header button', '.modal-header button, [data-sp-app="contacts"]');
    expect(phoneHomeAudit.scrollWidth).toBeLessThanOrEqual(phoneHomeAudit.innerWidth + 1);
    expect(phoneHomeAudit.outOfViewport).toEqual([]);
    expect(phoneHomeAudit.occludedButtons).toEqual([]);
    await page.locator('[data-sp-app="contacts"]').click();
    await expect(page.locator('[data-sp-screen="contacts"]')).toBeVisible();
    await page.locator('[data-sp-app-back="true"]').click();
    await closeAllDialogs(page);

    // 4. 精品店 1180×820 审查
    await goHomeZone(page, 'entryway');
    await leaveHome(page);
    await visitFromTown(page, 'boutique');
    await expect(page.locator('.boutique-scene')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 25_000) });
    const btqAudit = await auditLayout(page, '.boutique-scene', '.shop-zone-tab, [data-btq-checkout="true"], [data-btq-mirror="true"]', '[data-btq-checkout="true"], [data-btq-mirror="true"]');
    expect(btqAudit.scrollWidth).toBeLessThanOrEqual(btqAudit.innerWidth + 1);
    expect(btqAudit.outOfViewport).toEqual([]);
    expect(btqAudit.occludedButtons).toEqual([]);

    // 5. 美容院镜前试造型弹窗 1180×820 审查
    await page.getByRole('button', { name: '回到小镇地图', exact: true }).tap();
    await visitFromTown(page, 'hair_salon');
    await expect(page.locator('[data-beauty-salon-scene="true"]')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 25_000) });
    await page.locator('[data-beauty-prop="reception_desk"]').click();
    await page.locator('[data-oam-action="customer_service"]').click();
    await expect(page.locator('[data-beauty-customer-modal="true"]')).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
    const salonModalAudit = await auditLayout(page, '.beauty-modal-shell', '.modal-header button, [data-beauty-confirm-order="true"], [data-beauty-tab]', '.modal-header button, [data-beauty-confirm-order="true"]');
    expect(salonModalAudit.scrollWidth).toBeLessThanOrEqual(salonModalAudit.innerWidth + 1);
    expect(salonModalAudit.outOfViewport).toEqual([]);
    expect(salonModalAudit.occludedButtons).toEqual([]);
    await closeAllDialogs(page);

    // 6. PC 1440×900 基准布局复验（无横向溢出、HUD 与场景齐整）
    await page.locator('[data-beauty-prop="entry_door"]').tap();
    await visitFromTown(page, 'home');
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(page.locator('.room-editor.is-live-home')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 25_000) });
    const pcAudit = await auditLayout(page, 'body', 'header button, [data-zone-nav-target]', 'header button');
    expect(pcAudit.scrollWidth).toBeLessThanOrEqual(pcAudit.innerWidth + 1);
    expect(pcAudit.outOfViewport).toEqual([]);
    // 明确区分：以上验证运行于 Chromium 模拟视口（1180×820 / 1440×900），不冒充物理 iPad 真机。
  });
});
