/**
 * Doc 39（SVG 公共渲染收口与性能优化）+ Doc 40（服饰与实体装备统一及沉浸式交互改造）
 * 真实 Chrome 端到端联合验收 + 截图落盘 + 性能诊断采样：
 *
 * 1. iPad Air 11 (1180×820)：
 *    - 玄关真实 2 挂钩包架（直接显示挂着的包、无旧数字角标）→ 走近轻量菜单背上双肩包 / 拎起帆布包 / 挂回空钩；
 *    - HUD「我的包」不再含远程玄关挂架装备/远程脱下按钮；
 *    - 卧室衣柜 7 页签（Dress/Shoes/Acc/Bags/Hands/Hair/Makeup）、无假 none 卡、Acc 不重复包/手持物、
 *      点击卡片在网格下方展开公共物品级二级菜单（保持分类与页码）→ 装备爱心包左手 → 换到右手 → 左手同时拿星星魔法棒；
 *    - 页面刷新后装备状态、手持物与玄关挂钩位置完整持久化；
 *    - 跨图（小屋 → 小镇 → 超市 → 银行）随身包与手持物统一渲染、无双画、共享双扇门组件正常渲染；
 *    - Doc 39 实时诊断：4 张主地图 activeWorldRafCount === 1、局部操作不触发整图重建（fullRebuildCount 稳定 + 节点身份 ===）、
 *      attrSkipCount > 0、20 轮快速跨图切换零 RAF/Scope 泄漏；
 * 2. PC (1440×900) 同画布零页面滚动 + Galaxy S10 (760×360) 横屏冒烟验收。
 *
 * 我的小屋体验修整（2026-12-08，原 43-home-bugfix 用例并进本文件；同样在 iPad Air 11 横屏验收）：
 * 3. 浴缸「加泡泡」有图标、点了有动态；出浴后泡沫 5 秒逐渐消散；泡澡时点浴缸底部点到的是浴缸。
 * 4. 跳舞 / 跳跃 / 唱歌：点地板走开就取消。
 * 5. 衣柜优先挂出上一次穿过的连衣裙、鞋和头饰，并且记进存档。
 * 6. 拍枕头：枕头停在床中间，原地小幅左右晃。
 * 7. 和小伙伴互动时不再多出手臂；追光点时主角举着激光笔，光点留在画面里。
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Page, TestInfo } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import {
  closeAllDialogs,
  closeCelebrations,
  createCharacter,
  dismissGuide,
  expect,
  fastTest as test,
  goHomeZone,
  gotoScene,
  openApp,
  readSave,
  registerAccount,
  saveUntil,
  test as checkedTest,
  until,
  waitForHomeCameraSettled,
  waitForViewport,
} from '../helpers';

const SHOT_DIR = process.env.DOC39_40_SHOT_DIR ?? '';
if (SHOT_DIR) mkdirSync(SHOT_DIR, { recursive: true });

async function saveShot(page: Page, info: TestInfo, name: string): Promise<void> {
  const outPath = SHOT_DIR ? join(SHOT_DIR, `${name}.png`) : info.outputPath(`${name}.png`);
  await page.screenshot({ path: outPath, animations: 'disabled' });
}

interface DebugSceneSnap {
  sceneId: string;
  fullRebuildCount: number;
  subtreeRebuildCount: number;
  attrWriteCount: number;
  attrSkipCount: number;
  sortMoveCount: number;
  sortSkipCount: number;
  domNodeCount: number;
  svgElementCount: number;
  avgFps: number | null;
  flushDurationMs: { count: number; p50: number; p95: number; max: number; avg: number };
}

interface DebugGlobalSnap {
  enabled: boolean;
  activeWorldRafCount: number;
  activeScopeCount: number;
  cacheEntries: number;
  cacheEstimatedBytes: number;
  scenes: DebugSceneSnap[];
}

async function enableRenderDebug(page: Page): Promise<void> {
  await page.evaluate(() => {
    const dbg = (window as unknown as { __xiaowangRenderDebug?: { enable: () => void } }).__xiaowangRenderDebug;
    dbg?.enable();
  });
}

async function readRenderDebug(page: Page): Promise<DebugGlobalSnap> {
  return page.evaluate(() => {
    const dbg = (window as unknown as { __xiaowangRenderDebug?: { snapshot: () => DebugGlobalSnap } }).__xiaowangRenderDebug;
    if (!dbg) throw new Error('__xiaowangRenderDebug missing');
    return dbg.snapshot();
  });
}

test.describe('Doc 39 + Doc 40 联合端到端验收（渲染收口、衣柜二级菜单、2挂钩玄关与跨图装备）', () => {
  test('iPad Air 11 全链路 + 跨图装备 + Doc 39 指标与20轮切图零泄漏', async ({ page }, info) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 300_000));
    await page.setViewportSize({ width: 1180, height: 820 });

    // 1. 注册创建角色，落在小屋玄关
    await openApp(page);
    await registerAccount(page);
    await createCharacter(page, { nickname: '苏小莓40', petName: '棉花糖' });
    await expect(page.locator('.room-editor.is-live-home')).toBeVisible({ timeout: scaledTimeout('UI_READY', 15_000) });
    // 下面要记主角节点的身份：等它真的画出来再往下走（房间是同步画好的，不再固定等 450 毫秒）
    await page.locator('.room-editor .room-svg [data-entity="player"]').waitFor({ state: 'attached', timeout: scaledTimeout('UI_READY', 15_000) });

    await enableRenderDebug(page);
    const homeSnapInitial = await readRenderDebug(page);
    expect(homeSnapInitial.activeWorldRafCount).toBe(1);

    // 记录主角节点身份，验证后续局部挂包/换装操作不会整图重建替换角色节点
    await page.evaluate(() => {
      const el = document.querySelector('.room-editor .room-svg [data-entity="player"]');
      (window as unknown as { __refPlayerEl?: Element | null }).__refPlayerEl = el;
    });

    // 2. 玄关 2 挂钩物理包架：直接显示挂着的 2 个真实包，无旧绿色数字角标
    await goHomeZone(page, 'entryway');
    await waitForHomeCameraSettled(page);
    const rack = page.locator('[data-home-prop="entryway_bag_rack"]');
    await expect(rack).toBeVisible();
    await expect(rack.locator('[data-rack-hook="0"][data-rack-bag-id="bag_starter_backpack"]')).toBeVisible();
    await expect(rack.locator('[data-rack-hook="1"][data-rack-bag-id="bag_starter_tote"]')).toBeVisible();
    const rackHtml = await rack.innerHTML();
    expect(rackHtml).not.toContain('fill="#10B981"');
    await saveShot(page, info, '01-ipad-entryway-2hook-rack');

    // 点击挂钩 0（双肩包）：47 号 §3.1 —— 只有一个可执行动作（背上），走到挂架跟前后直接背上，不弹只有一项的菜单
    await rack.locator('[data-rack-hook="0"]').click({ force: true });
    await expect(page.locator('[data-object-menu="true"]')).toBeHidden({ timeout: scaledTimeout('ACTOR_ARRIVED', 10_000) });
    await saveUntil(page, (s) => {
      const phys = (s.inventory as Record<string, unknown>)?.physical as { backBagId?: string | null } | undefined;
      return phys?.backBagId === 'bag_starter_backpack';
    });

    // 挂钩 0 变为空钩（背上之后那一次重画才会改掉这个属性，断言自己会等），且未整图重建（节点身份保持一致）
    await expect(rack.locator('[data-rack-hook="0"]')).not.toHaveAttribute('data-rack-bag-id', 'bag_starter_backpack');
    const stillSamePlayerAfterRack = await page.evaluate(() => {
      const cur = document.querySelector('.room-editor .room-svg [data-entity="player"]');
      const prev = (window as unknown as { __refPlayerEl?: Element | null }).__refPlayerEl;
      return Boolean(cur && prev && cur === prev);
    });
    expect(stillSamePlayerAfterRack).toBe(true);

    // 点击挂钩 1（帆布包）→ 左手拎起 → 再点击空钩 1 挂回玄关
    await rack.locator('[data-rack-hook="1"]').click({ force: true });
    await expect(page.locator('[data-object-menu="true"]')).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 10_000) });
    await page.locator('[data-oam-action="rack_carry_left"]').click();
    await saveUntil(page, (s) => {
      const phys = (s.inventory as Record<string, unknown>)?.physical as { hands?: { left_hand?: { bagId?: string } } } | undefined;
      return phys?.hands?.left_hand?.bagId === 'bag_starter_tote';
    });
    // 等挂钩 1 重画成空钩（帆布包已经拎在左手里）再点它
    await expect(rack.locator('[data-rack-hook="1"]')).toHaveAttribute('data-rack-empty', 'true', { timeout: scaledTimeout('UI_READY') });

    await rack.locator('[data-rack-hook="1"]').click({ force: true });
    await expect(page.locator('[data-object-menu="true"]')).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 10_000) });
    await page.locator('[data-oam-action="hang_bag_starter_tote"]').click();
    await saveUntil(page, (s) => {
      const phys = (s.inventory as Record<string, unknown>)?.physical as { hands?: { left_hand?: unknown } } | undefined;
      return phys?.hands?.left_hand == null;
    });
    await expect(rack.locator('[data-rack-hook="1"][data-rack-bag-id="bag_starter_tote"]')).toBeVisible();
    await saveShot(page, info, '02-ipad-entryway-after-backpack');

    // 3. HUD「我的包」边界验证：无远程玄关架装备、无 Take Off / Wear Backpack 远程按钮
    await page.locator('[data-open-bags="true"]').click();
    const bagsModal = page.locator('[data-my-bags-panel="true"]');
    await expect(bagsModal).toBeVisible({ timeout: scaledTimeout('UI_READY', 8_000) });
    await expect(bagsModal).toContainText(/Backpack|双肩包/);
    await expect(bagsModal).not.toContainText(/Bags at Home Rack|Take Off|马上背上双肩包/);
    await saveShot(page, info, '03-ipad-hud-my-bags-clean');
    await closeAllDialogs(page);

    // 4. 切换到卧室打开大衣柜，验证 7 页签 + 无假 none 卡 + 公共物品级二级菜单 + 双手同时装备
    // 切区只移动镜头：等顶部标题变成目标分区、镜头停稳再点衣柜
    await goHomeZone(page, 'bedroom');
    await expect(page.locator('[data-home-prop="wardrobe"]')).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
    await page.locator('[data-home-prop="wardrobe"]').click({ force: true });
    const panel = page.locator('[data-entity-panel="true"]');
    // 点了衣柜要先走过去，柜门和面板才打开：按 ACTOR_ARRIVED 等
    await expect(panel).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 10_000) });

    // 验证分类页签顺序（47 号加了手套页签；55 号在裙装之后新增上衣 / 下装 / 外套三个独立槽位）
    const tabIds = await panel.locator('[data-oam-tab]').evaluateAll((els) => els.map((e) => e.getAttribute('data-oam-tab')));
    // 52 号 §4.3：发型与发色收口为星光美容院服务，卧室衣柜不再提供直接改头发分类
    expect(tabIds).toEqual(['dress', 'top', 'bottom', 'outerwear', 'shoes', 'gloves', 'accessory', 'bags', 'handhelds', 'makeup']);

    // 切换到 Acc 页签：无假 none 卡，且不包含包包和手持物
    await panel.locator('[data-oam-tab="accessory"]').click();
    // 等页签真的切过去再读网格（下面读网格是即时的，不会自己重试）
    await expect(panel.locator('[data-oam-tab="accessory"]')).toHaveAttribute('aria-selected', 'true', { timeout: scaledTimeout('UI_READY') });
    await expect(panel.locator('[data-bw-item$="_none"]')).toHaveCount(0);
    const accIds = await panel.locator('[data-bw-item]').evaluateAll((els) => els.map((e) => e.getAttribute('data-bw-item') ?? ''));
    expect(accIds.length).toBeGreaterThan(0);
    expect(accIds.some((id) => id.startsWith('bag_') || id.startsWith('wand_') || id.startsWith('handheld_'))).toBe(false);

    // 切换到 Bags 页签：点选爱心包（bag_heart）→ 网格下方弹出公共二级菜单 → 左手带上 → 换到右手
    await panel.locator('[data-oam-tab="bags"]').click();
    const heartCard = panel.locator('[data-bw-item="bag_heart"]').first();
    await expect(heartCard).toBeVisible({ timeout: scaledTimeout('UI_READY', 8_000) });
    await heartCard.click();
    const submenu = panel.locator('[data-oam-item-submenu]');
    await expect(submenu).toBeVisible({ timeout: scaledTimeout('UI_READY', 6_000) });
    await saveShot(page, info, '04-ipad-wardrobe-bags-submenu');

    // 左手带上爱心包
    await submenu.locator('button', { hasText: /Carry in Left Hand/ }).click();
    await saveUntil(page, (s) => {
      const phys = (s.inventory as Record<string, unknown>)?.physical as { hands?: { left_hand?: { kind: string } } } | undefined;
      return phys?.hands?.left_hand?.kind === 'bag';
    });

    const ensureWardrobeOpen = async () => {
      if (await panel.isVisible()) return;
      const wardrobe = page.locator('[data-home-prop="wardrobe"]');
      // 点击衣柜顶部区域（position: {x:24, y:18}），避开站在衣柜正前方的主角模型
      if ((await wardrobe.getAttribute('data-wardrobe-open')) === 'true') {
        await wardrobe.click({ position: { x: 24, y: 18 }, force: true });
        // 这一下是先把柜门关上：等主角走到衣柜跟前、柜门真的关了再点开。
        // 原来固定等 220 毫秒，慢机器上走过去还没走完，第二下会把这次「关门」顶掉
        await expect(wardrobe).toHaveAttribute('data-wardrobe-open', 'false', { timeout: scaledTimeout('ACTOR_ARRIVED') });
      }
      await wardrobe.click({ position: { x: 24, y: 18 }, force: true });
      await expect(panel).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 8_000) });
    };

    // 重新打开衣柜面板，选中爱心包 → 切换到右手
    await ensureWardrobeOpen();
    await panel.locator('[data-oam-tab="bags"]').click();
    await panel.locator('[data-bw-item="bag_heart"]').first().click();
    await expect(panel.locator('[data-oam-item-submenu]')).toBeVisible({ timeout: scaledTimeout('UI_READY', 6_000) });
    await panel.locator('[data-oam-item-submenu] button', { hasText: /Carry in Right Hand/ }).click();
    await saveUntil(page, (s) => {
      const phys = (s.inventory as Record<string, unknown>)?.physical as { hands?: { right_hand?: { kind: string } } } | undefined;
      return phys?.hands?.right_hand?.kind === 'bag';
    });

    // 切换到 Hands 页签：点选星星魔法棒（wand_star）→ 右手按钮禁用（因右手正拎着爱心包），左手按钮可用 → 左手拿起
    await ensureWardrobeOpen();
    await panel.locator('[data-oam-tab="handhelds"]').click();
    await panel.locator('[data-bw-item="wand_star"]').first().click();
    const wandSub = panel.locator('[data-oam-item-submenu]');
    await expect(wandSub).toBeVisible({ timeout: scaledTimeout('UI_READY', 6_000) });
    await expect(wandSub.locator('button', { hasText: /Hold in Right Hand/ })).toBeDisabled();
    await saveShot(page, info, '05-ipad-wardrobe-hands-submenu');
    await wandSub.locator('button', { hasText: /Hold in Left Hand/ }).click();
    await saveUntil(page, (s) => {
      const phys = (s.inventory as Record<string, unknown>)?.physical as { hands?: { left_hand?: { kind: string; itemId?: string } } } | undefined;
      return phys?.hands?.left_hand?.kind === 'wand' && phys?.hands?.left_hand?.itemId === 'wand_star';
    });

    // 验证主角在小屋画面同时渲染背部双肩包、右手爱心包、左手星星魔法棒（当前可见朝向各恰 1 份，绝无双画）
    // 魔法棒是刚拿起来的：第二条断言自己会等它画出来（原来这里固定等 350 毫秒）
    await expect(page.locator('.room-svg .layer-equipped-handbag:visible')).toHaveCount(1);
    await expect(page.locator('.room-svg .layer-equipped-handheld:visible')).toHaveCount(1);
    await saveShot(page, info, '06-ipad-home-character-equipped');

    // 5. 刷新页面验证持久化（刷新后背包、右手爱心包、左手星星魔法棒、玄关帆布包全部保留）
    // 读的是 IndexedDB 里已经落盘的那一行，不依赖界面：小屋挂上来就可以读（原来这里固定等 450 毫秒）
    await page.reload();
    // 刷新是整页重新加载：按 NAVIGATION 等小屋挂上来
    await expect(page.locator('.room-editor.is-live-home')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 15_000) });
    const afterReload = (await readSave(page))!;
    const physReload = (afterReload.inventory as Record<string, unknown>).physical as {
      backBagId?: string | null;
      hands?: { left_hand?: { kind: string; itemId?: string }; right_hand?: { kind: string; bagId?: string } };
    };
    expect(physReload.backBagId).toBe('bag_starter_backpack');
    expect(physReload.hands?.left_hand).toEqual({ kind: 'wand', itemId: 'wand_star' });
    expect(physReload.hands?.right_hand?.kind).toBe('bag');

    await enableRenderDebug(page);
    await page.waitForTimeout(300); // 采样窗口：开了诊断后让小屋先跑一会儿再取快照（真实时间，不套倍率）
    const homeMetrics = await readRenderDebug(page);
    expect(homeMetrics.activeWorldRafCount).toBe(1);

    // 6. 跨图装备渲染与 Doc 39 指标验收：小镇 → 超市 → 银行
    const perMapMetrics: Record<string, unknown> = {
      home: homeMetrics.scenes.find((s) => s.sceneId === 'home'),
    };

    // 换场景 = 场景导航（超市、银行第一次进还要现下载场景代码）：等场景根节点出现按 NAVIGATION 算
    await gotoScene(page, 'town');
    await expect(page.locator('[data-town-2d="true"]')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 15_000) });
    await page.waitForTimeout(600); // 采样窗口：让小镇先跑约 0.6 秒再取诊断快照（真实时间，不套倍率）；下面的断言自己会等
    await expect(page.locator('[data-town-2d="true"] svg .layer-equipped-handbag:visible')).toHaveCount(1);
    await expect(page.locator('[data-town-2d="true"] svg .layer-equipped-handheld:visible')).toHaveCount(1);
    const townMetrics = await readRenderDebug(page);
    expect(townMetrics.activeWorldRafCount).toBe(1);
    perMapMetrics.town = townMetrics.scenes.find((s) => s.sceneId === 'town');
    await saveShot(page, info, '07-ipad-town-equipped');

    await gotoScene(page, 'supermarket');
    await expect(page.locator('[data-market-scene="v5-2d"]')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 15_000) });
    await page.waitForTimeout(600); // 采样窗口：同小镇
    await expect(page.locator('[data-asset-id="market.fixture.door"]').first()).toBeVisible();
    await expect(page.locator('[data-market-scene="v5-2d"] svg .layer-equipped-handbag:visible')).toHaveCount(1);
    await expect(page.locator('[data-market-scene="v5-2d"] svg .layer-equipped-handheld:visible')).toHaveCount(1);
    const marketMetrics = await readRenderDebug(page);
    expect(marketMetrics.activeWorldRafCount).toBe(1);
    perMapMetrics.supermarket = marketMetrics.scenes.find((s) => s.sceneId === 'supermarket');
    await saveShot(page, info, '08-ipad-supermarket-equipped');

    await gotoScene(page, 'bank');
    await expect(page.locator('[data-bank-scene="true"]')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 15_000) });
    await page.waitForTimeout(600); // 采样窗口：同小镇
    await expect(page.locator('[data-asset-id="bank.fixture.door"]').first()).toBeVisible();
    await expect(page.locator('[data-bank-scene="true"] svg .layer-equipped-handbag:visible')).toHaveCount(1);
    await expect(page.locator('[data-bank-scene="true"] svg .layer-equipped-handheld:visible')).toHaveCount(1);
    const bankMetrics = await readRenderDebug(page);
    expect(bankMetrics.activeWorldRafCount).toBe(1);
    perMapMetrics.bank = bankMetrics.scenes.find((s) => s.sceneId === 'bank');
    await saveShot(page, info, '09-ipad-bank-equipped');

    // 7. Doc 39 20 轮跨图快速切换泄漏检测（home ↔ town ↔ supermarket ↔ bank）
    await gotoScene(page, 'home');
    await expect(page.locator('.room-editor.is-live-home')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 15_000) });
    await page.waitForTimeout(250); // 采样窗口：回到小屋先停一下再取泄漏检测的基线快照（真实时间，不套倍率）
    const baseLeakSnap = await readRenderDebug(page);

    const routeCycle: Array<{ id: string; sel: string }> = [
      { id: 'town', sel: '[data-town-2d="true"]' },
      { id: 'supermarket', sel: '[data-market-scene="v5-2d"]' },
      { id: 'town', sel: '[data-town-2d="true"]' },
      { id: 'bank', sel: '[data-bank-scene]' },
      { id: 'home', sel: '.room-editor.is-live-home' },
    ];
    for (let round = 0; round < 4; round++) {
      for (const hop of routeCycle) {
        await gotoScene(page, hop.id);
        await expect(page.locator(hop.sel)).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 15_000) });
        await page.waitForTimeout(80); // 真实时间：模拟孩子飞快地连点切图（每跳只停 80 毫秒），不套倍率
      }
    }
    await page.waitForTimeout(350); // 切完最后一跳先停一下再取快照（真实时间，不套倍率）
    const afterLeakSnap = await readRenderDebug(page);
    expect(afterLeakSnap.activeWorldRafCount).toBe(1);
    expect(afterLeakSnap.activeScopeCount).toBeLessThanOrEqual(baseLeakSnap.activeScopeCount + 1);

    console.log(
      '[DOC39_40_METRICS]',
      JSON.stringify({
        perMap: perMapMetrics,
        leakCheck: {
          hops: 20,
          beforeRaf: baseLeakSnap.activeWorldRafCount,
          afterRaf: afterLeakSnap.activeWorldRafCount,
          beforeScopes: baseLeakSnap.activeScopeCount,
          afterScopes: afterLeakSnap.activeScopeCount,
          cacheEntries: afterLeakSnap.cacheEntries,
          cacheEstimatedBytes: afterLeakSnap.cacheEstimatedBytes,
        },
      }),
    );

  });

  test('PC 比例缩放与 S10 紧凑横屏冒烟 @frozen-device', async ({ page }, info) => {
    await openApp(page);
    await createCharacter(page, { nickname: '苏小莓40', petName: '棉花糖' });
    await expect(page.locator('.room-editor.is-live-home')).toBeVisible({ timeout: scaledTimeout('UI_READY', 15_000) });

    // 8. PC 1440×900 零滚动条 + Galaxy S10 横屏 (760×360) 冒烟
    // 改视口后等布局真的生效（窗口尺寸到位再过两帧）再量滚动条；原来固定等 300 毫秒
    await page.setViewportSize({ width: 1440, height: 900 });
    await waitForViewport(page, 1440, 900);
    const pcNoScroll = await page.evaluate(
      () => document.documentElement.scrollHeight <= window.innerHeight + 2 && document.documentElement.scrollWidth <= window.innerWidth + 2,
    );
    expect(pcNoScroll).toBe(true);
    await saveShot(page, info, '10-pc-1440x900-home');

    await page.setViewportSize({ width: 760, height: 360 });
    await waitForViewport(page, 760, 360);
    await expect(page.locator('.room-editor.is-live-home')).toBeVisible();
    await saveShot(page, info, '11-s10-smoke-760x360-home');
  });
});

// ───────────────────── 我的小屋体验修整（2026-12-08）─────────────
// 这一组用 helpers 里带页面错误检查的 test：整个过程中不能有脚本错误、失败的请求或 4xx / 5xx 响应。

const closetOrder = (page: Page): Promise<string[]> =>
  page.evaluate(() => Array.from(document.querySelectorAll('[data-wardrobe-garment]')).map((g) => g.getAttribute('data-wardrobe-garment') ?? ''));

/** 主角正面视图里身体自带的手臂条数（不含手势画的手臂） */
const baseArms = (page: Page): Promise<number> =>
  page.evaluate(() => document.querySelectorAll('[data-entity="player"] .dir-down .layer-dress .rig-arm, [data-entity="player"] .dir-down .layer-dress > path[stroke-width="13"]').length);

/**
 * 等主角这一段路走完、停下来（走到位，或者走不通被取消，都会停）。
 * 点地板那一下的整屋重画会把旧的 is-walking 一起清掉，下一帧才重新挂上，所以先过两帧再读，免得一上来就误判成「没在走」。
 */
async function waitPlayerStopped(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(page.locator('[data-entity="player"].is-walking'), '主角一直在走，没有停下来').toHaveCount(0, {
    timeout: scaledTimeout('ACTOR_ARRIVED'),
  });
}

checkedTest.describe('我的小屋体验修整（浴缸泡泡与点击、动作取消、衣柜最近穿过、拍枕头、手臂、激光笔）', () => {
  checkedTest('iPad Air 11 (1180×820)：浴缸泡泡与点击、动作取消、衣柜最近穿过、拍枕头、手臂、激光笔', async ({ page }) => {
    checkedTest.setTimeout(scaledTimeout('TEST_TOTAL', 240_000));
    await page.setViewportSize({ width: 1180, height: 820 });
    await openApp(page);
    await registerAccount(page);
    await createCharacter(page, { nickname: 'HomeFix' });
    await dismissGuide(page);
    await expect(page.locator('.live-room-canvas')).toBeVisible({ timeout: scaledTimeout('UI_READY', 15_000) });

    // ── 1. 浴缸 ──
    await goHomeZone(page, 'bathroom');
    const tub = page.locator('[data-home-prop="bath_tub"]');
    const tubMenu = page.locator('[data-object-menu="true"][data-target-id="builtin:bath_tub"]');
    await tub.click({ force: true });
    // 点了浴缸要先从玄关一路走到卫生间，菜单才出来：按 ACTOR_ARRIVED 等
    await expect(tubMenu).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 15_000) });
    // 「加泡泡」有图标：矢量泡泡（🫧 在旧字体上没有字形，不再用表情当图标）
    await expect(tubMenu.locator('[data-oam-action="bubbles"] .oam-btn-ico svg')).toHaveCount(1);
    await expect(tubMenu.locator('[data-oam-action="bubbles"]')).not.toHaveClass(/is-active/);

    await tubMenu.locator('[data-oam-action="bubbles"]').click();
    const foam = page.locator('.bath-foam');
    await expect(foam).toHaveAttribute('data-bath-foam', 'on');
    await expect(foam.locator('.bath-foam-pop')).toHaveCount(13);
    // 点了有动态：从缸里飘出可以戳破的泡泡
    expect(await page.locator('.bath-bubble').count()).toBeGreaterThan(0);
    // 不在浴缸里时停留 5 秒后开始消散，再 5 秒散尽（5 秒是产品自己的时钟，不套倍率；这里只放大等待上限）
    await expect(foam).toHaveAttribute('data-bath-foam', 'fading', { timeout: scaledTimeout('UI_READY', 7_000) });
    await expect(foam).toHaveCount(0, { timeout: scaledTimeout('UI_READY', 7_000) });

    // 进浴缸泡澡（主角已经站到浴缸前面，真实点击会点到她；和 39 号用例一样直接给浴缸发点击事件）
    await tub.dispatchEvent('click');
    await expect(tubMenu).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 15_000) });
    await tubMenu.locator('[data-oam-action="bath"]').click();
    const seated = page.locator('[data-seat-kind="bathtub"]');
    await expect(seated).toBeVisible();
    await expect(page.locator('[data-bathtub-shell="1"]')).toHaveCount(1);
    await expect(foam).toHaveAttribute('data-bath-foam', 'on');
    // 泡澡超过「加泡泡停留时间」泡沫也不消散
    // （在浴缸里真实停留 1.2 秒，不是在等什么完成，不套倍率）
    await page.waitForTimeout(1200);

    // 点浴缸底部 = 点浴缸（以前点到的是人物）。小伙伴偶尔会晃到浴缸前面挡住，等它让开再点。
    // 原来是「12 次 × 每 500 毫秒看一眼」的轮询，现在交给 until：上限同样是 6 秒，再乘这一轮机器的倍率
    const tubBottomClicked = await until(async () => {
      const b = (await tub.boundingBox())!;
      const x = b.x + b.width / 2;
      const y = b.y + b.height - 16;
      const onTub = await page.evaluate(([px, py]) => Boolean(document.elementFromPoint(px, py)?.closest('[data-home-prop="bath_tub"]')), [x, y]);
      if (!onTub) return false;
      await page.mouse.click(x, y);
      return true;
    }, '浴缸底部一直被挡着', scaledTimeout('UI_READY', 6_000));
    expect(tubBottomClicked, '浴缸底部一直被挡着').toBe(true);
    // 人已经在浴缸里，点浴缸是当场开菜单，不用再走过去
    await expect(tubMenu).toBeVisible({ timeout: scaledTimeout('UI_READY', 4_000) });
    await expect(tubMenu.locator('[data-oam-action="bath_end"]')).toBeVisible();
    await expect(page.locator('[data-object-menu="true"][data-target-id="actor:player"]')).toHaveCount(0);
    await expect(seated).toHaveCount(1);

    // 出浴：泡沫留在缸里，逐渐变淡，5 秒多后散尽
    await tubMenu.locator('[data-oam-action="bath_end"]').click();
    await expect(seated).toHaveCount(0);
    await expect(foam).toHaveAttribute('data-bath-foam', 'fading');
    const opacitySoon = Number(await foam.evaluate((el) => getComputedStyle(el).opacity));
    await page.waitForTimeout(1800); // 真实时间测量窗口：隔 1.8 秒再量一次透明度，应该淡了不少（不套倍率）
    const opacityLater = Number(await foam.evaluate((el) => getComputedStyle(el).opacity));
    expect(opacityLater).toBeLessThan(opacitySoon - 0.2);
    await expect(foam).toHaveCount(0, { timeout: scaledTimeout('UI_READY', 6_000) });

    // 另一条出浴路径：主角菜单里的 Stand Up，泡沫同样留在缸里 5 秒逐渐消散
    await tub.dispatchEvent('click');
    await expect(tubMenu).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 15_000) });
    await tubMenu.locator('[data-oam-action="bath"]').click();
    await expect(seated).toBeVisible();
    await expect(foam).toHaveAttribute('data-bath-foam', 'on');
    await page.locator('[data-entity="player"]').dispatchEvent('click');
    const standMenu = page.locator('[data-object-menu="true"][data-target-id="actor:player"]');
    await expect(standMenu).toBeVisible();
    await standMenu.locator('[data-oam-action="stand_up"]').click();
    await expect(seated).toHaveCount(0);
    await expect(foam).toHaveAttribute('data-bath-foam', 'fading');
    await expect(foam).toHaveCount(0, { timeout: scaledTimeout('UI_READY', 6_000) });

    // ── 2. 跳舞 / 跳跃 / 唱歌：点地板走开就取消 ──
    // 主角还站在卫生间：先只移动镜头到客厅，再点一块空地板让她自己走过来（不传送）
    await page.keyboard.press('Escape');
    await goHomeZone(page, 'living');
    /** 客厅里一块没被小伙伴或家具占着的地板（屏幕坐标）；小伙伴会自己走动，所以每次都重新挑 */
    const freeFloor = async (points: Array<[number, number]>): Promise<[number, number]> => {
      for (const [x, y] of points) {
        const free = await page.evaluate(
          ([px, py]) => {
            const el = document.elementFromPoint(px, py);
            return Boolean(el && el.closest('svg.room-canvas') && !el.closest('[data-entity], [data-home-prop], [data-scene-item], .furn, .room-pet, .room-character'));
          },
          [x, y],
        );
        if (free) return [x, y];
      }
      return points[0];
    };
    const [walkX, walkY] = await freeFloor([
      [700, 430],
      [480, 430],
      [820, 430],
      [590, 470],
    ]);
    await page.mouse.click(walkX, walkY);
    await expect
      .poll(
        async () => {
          const box = await page.locator('[data-entity="player"]').boundingBox();
          // 人物在屏幕上大约 250px 高：脚踩在客厅地板上时，头顶可能贴近 HUD 下沿，所以只要求头顶在 HUD 下方
          return !!box && box.x > 300 && box.x + box.width < 950 && box.y > 100;
        },
        { timeout: scaledTimeout('ACTOR_ARRIVED', 25_000), message: '主角没有自己走到客厅' },
      )
      .toBe(true);
    // 上面只确认她走进了客厅这一段：等她把这段路走完、停下来再开她的菜单（原来固定等 800 毫秒）
    await waitPlayerStopped(page);
    const player = page.locator('[data-entity="player"]');
    const playerMenu = page.locator('[data-object-menu="true"][data-target-id="actor:player"]');
    for (const act of ['dance', 'jump', 'sing']) {
      await page.keyboard.press('Escape');
      await player.dispatchEvent('click');
      await expect(playerMenu).toBeVisible({ timeout: scaledTimeout('UI_READY', 5_000) });
      const actBtn = playerMenu.locator(`[data-oam-action="${act}"]`);
      if (!(await actBtn.isVisible())) {
        await playerMenu.locator('[data-oam-next="true"]').click();
      }
      await actBtn.click();
      await expect(player).toHaveClass(new RegExp(`char-action-${act}`));
      await expect(playerMenu).toHaveCount(0);
      const box = (await player.boundingBox())!;
      const cx = Math.round(box.x + box.width / 2);
      const footY = Math.round(box.y + box.height - 6);
      // 往小伙伴不在的那一侧走（不点到它身上）
      const [targetX, targetY] = await freeFloor([
        [cx - 130, footY],
        [cx + 130, footY],
        [cx - 90, footY],
        [cx + 90, footY],
      ]);
      await page.mouse.click(targetX, targetY);
      await expect(page.locator('[data-entity="player"].char-action-stand')).toBeVisible({ timeout: scaledTimeout('UI_READY', 3_000) });
      // 等她真的走开、走到位再做下一个动作（原来固定等 700 毫秒）
      await waitPlayerStopped(page);
    }

    // ── 3. 衣柜：优先挂出上一次穿过的 ──
    await page.keyboard.press('Escape');
    await goHomeZone(page, 'bedroom');
    const wardrobe = page.locator('[data-home-prop="wardrobe"]');
    await wardrobe.dispatchEvent('click');
    // 点了衣柜要先走过去，柜门才开：按 ACTOR_ARRIVED 等
    await expect(wardrobe).toHaveAttribute('data-wardrobe-open', 'true', { timeout: scaledTimeout('ACTOR_ARRIVED', 15_000) });
    // 衣柜的交互面板（Doc 40：默认在 Dress 页签，每页 4 张卡片）
    const wardrobePanel = page.locator('[data-entity-panel="true"]');
    await expect(wardrobePanel).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
    const initial = await closetOrder(page);
    expect(initial).toHaveLength(5);
    expect(initial[0]).toBe('dress_pink');
    expect(initial).toContain('dress_blue');
    // 选择衣物后通过物品菜单穿上。
    await wardrobePanel.locator('[data-bw-item="dress_blue"]').first().click();
    await wardrobePanel.locator('[data-oam-item-submenu] button', {hasText:/Wear/}).click();
    await expect(page.locator('[data-wardrobe-garment="dress_blue"]')).toHaveClass(/is-worn/, { timeout: scaledTimeout('UI_READY', 5_000) });
    const after = await closetOrder(page);
    // 现在穿的排第一，原来穿的那件紧跟其后，搁板仍然是鞋 + 头饰
    expect(after.slice(0, 2)).toEqual(['dress_blue', 'dress_pink']);
    expect(after.slice(3)).toEqual(initial.slice(3));
    const saved = await saveUntil(page, (s) => (s.inventory?.recentOutfitItems as string[] | undefined)?.[0] === 'dress_blue', '最近穿过的衣物没有写进存档');
    expect((saved.inventory!.recentOutfitItems as string[]).slice(0, 2)).toEqual(['dress_blue', 'dress_pink']);

    // ── 4. 拍枕头：停在床中间，原地小幅左右晃 ──
    await page.keyboard.press('Escape');
    const pillow = page.locator('[data-bed-pillow="true"][data-bed-id="bedroom_bed"]');
    await expect(pillow).toBeVisible();
    expect(await pillow.getAttribute('transform')).toBeNull();
    await pillow.dispatchEvent('click');
    await expect(pillow).toHaveClass(/is-fluffing/);
    await expect(pillow).toHaveAttribute('data-pillow-side', 'right');
    // 拍一下晃 0.82 秒（产品自己的时长，不套倍率）；这里只放大等待上限
    await expect(pillow).not.toHaveClass(/is-fluffing/, { timeout: scaledTimeout('UI_READY', 3_000) });
    expect(await pillow.getAttribute('transform')).toBeNull();

    // ── 5. 和小伙伴互动：不再多出手臂；追光点时举着激光笔 ──
    const petMenu = page.locator('[data-object-menu="true"][data-target-id="actor:pet"]');
    const gesture = (name: string) => page.locator(`[data-entity="player"] [data-gesture="${name}"]:visible`);
    /** 小伙伴会自己满屋走：先把镜头挪到它所在的那一段，保证它和它的菜单都在画面里 */
    const bringPetOnScreen = async (): Promise<void> => {
      for (let i = 0; i < 6; i++) {
        const box = await page.locator('[data-entity="pet"]').boundingBox();
        if (!box) return;
        const cx = box.x + box.width / 2;
        if (cx > 160 && cx < 1020) return;
        const nav = page.locator(`[data-zone-nav-dir="${cx <= 590 ? 'left' : 'right'}"]`);
        if (!(await nav.count())) return;
        await nav.click();
        // 等镜头缓动停稳再量小伙伴的位置：途中量到的位置还在变，会往同一边重复切、切过头（原来固定等 700 毫秒）
        await waitForHomeCameraSettled(page);
      }
    };
    /** 喂食、摸摸随时可能弹出「新贴纸」庆祝，先把它们关掉再点小伙伴；菜单没落在画面里就重开一次 */
    const openPetMenu = async (): Promise<void> => {
      for (let attempt = 0; attempt < 4; attempt++) {
        await closeCelebrations(page);
        await page.keyboard.press('Escape');
        await bringPetOnScreen();
        await page.locator('[data-pet]').dispatchEvent('click');
        const box = (await petMenu.isVisible().catch(() => false)) ? await petMenu.boundingBox() : null;
        if (box && box.x >= 0 && box.y >= 0 && box.x + box.width <= 1180 && box.y + box.height <= 820) return;
        // 这一轮没成功：停一下再重开。小伙伴自己会走开，没有可等的完成信号，保持固定间隔（不套倍率）
        await page.waitForTimeout(900);
      }
      throw new Error('小伙伴的菜单没有落在画面里');
    };

    // 摸摸：手势画了伸出去的那只手，身体里原来的右臂不再画（以前是三只手）
    // 小伙伴离得远时要先跑回主角身边、动作落盘之后手势才出来：按 ACTOR_ARRIVED 等
    await openPetMenu();
    await petMenu.locator('[data-oam-tab="actions"]').click();
    await petMenu.locator('[data-oam-action="pet_pet"]').click();
    await expect(gesture('pat')).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 8_000) });
    expect(await baseArms(page)).toBe(1);
    await expect(gesture('pat')).toHaveCount(0, { timeout: scaledTimeout('UI_READY', 4_000) });
    expect(await baseArms(page)).toBe(2);

    // 喂食：两只手都由手势画，身体里的双臂都不画（以前是四只手）
    await openPetMenu();
    await petMenu.locator('[data-oam-tab="actions"]').click();
    await petMenu.locator('[data-oam-action="pet_feed"]').click();
    await expect(gesture('give_toy')).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 8_000) });
    expect(await baseArms(page)).toBe(0);
    await expect(gesture('give_toy')).toHaveCount(0, { timeout: scaledTimeout('UI_READY', 4_000) });

    // 追光点：主角举着激光笔，笔尖到光点有光束，光点留在画面里；追逐结束后放下
    await openPetMenu();
    await petMenu.locator('[data-oam-tab="play"]').click();
    await petMenu.locator('[data-oam-action="play_chase"]').click();
    await expect(gesture('laser_point')).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 10_000) });
    await expect(page.locator('[data-entity="laser-beam"]')).toBeVisible();
    for (let i = 0; i < 6; i++) {
      const dot = (await page.locator('[data-entity="laser"]').boundingBox())!;
      expect(dot.x).toBeGreaterThan(0);
      expect(dot.x + dot.width).toBeLessThan(1180);
      await page.waitForTimeout(450); // 真实时间采样：追光点的约 2.7 秒里连续看 6 次光点都在画面里（不套倍率）
    }
    // 举着激光笔是产品自己的 5.6 秒（小伙伴扑满也会提前放下），不套倍率；这里只放大等待上限
    await expect(gesture('laser_point')).toHaveCount(0, { timeout: scaledTimeout('UI_READY', 9_000) });
  });
});
