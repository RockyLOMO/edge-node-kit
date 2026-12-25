/**
 * 47 号 iPad 实测（按文件名归入 town 域，门禁按域自动选中）：
 * 单动作直达（营业中建筑直接走门进入、已知未解锁建筑原地轻提示）、真实落脚脚印、手足与鞋袜真实渲染。
 */
import { expect, test } from '../helpers';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import type { Page } from '@playwright/test';
import { openScene } from '../domains/fixture';

/** 当前真正显示着的脚印（池里回收的节点是 display:none） */
const VISIBLE_PRINTS = '.footprint-layer .footprint:not([style*="display: none"])';

/**
 * 把镜头移到花园与公园分区。四角分区导航只显示当前分区的相邻分区，测试账号落在哪个分区不固定：
 * 没有直达按钮时，先跳到与花园公园相邻的分区（集市街 / 银行广场 / 小屋街 / 南区住宅），最多三跳。
 */
async function focusGardenPark(page: Page): Promise<void> {
  const direct = page.locator('[data-zone-nav-target="garden_park"]');
  for (let hop = 0; hop < 3; hop += 1) {
    if ((await direct.count()) > 0) {
      await direct.tap();
      return;
    }
    const step = page
      .locator('[data-zone-nav-target="market_square"], [data-zone-nav-target="civic_plaza"], [data-zone-nav-target="home_lane"], [data-zone-nav-target="south_home"]')
      .first();
    await expect(step).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
    await step.tap();
  }
  throw new Error('分区导航里没有出现花园与公园');
}

test('47 单动作：营业中的建筑点一次直接走到门口并进入，不出现只有一项的菜单 @town', async ({ page }) => {
  await openScene(page, 'town');
  const market = page.locator('[data-zone-nav-target="market_square"]');
  if (await market.isVisible()) await market.tap();
  const supermarket = page.locator('[data-town-building="supermarket"]');
  await expect(supermarket).toBeInViewport({ ratio: 0.3 });
  await supermarket.tap();
  // 没有「Walk & Enter」这种只有一项的菜单
  await expect(page.locator('[data-object-menu="true"]')).toBeHidden();
  await expect(page).toHaveURL(/#\/supermarket$/, { timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
});

test('47 单动作：已知未解锁的建筑原地轻提示，不触发长距离寻路 @town', async ({ page }) => {
  await openScene(page, 'town');
  await focusGardenPark(page);
  const garden = page.locator('[data-town-building="garden"]');
  await expect(garden).toBeInViewport({ ratio: 0.3 });
  await expect(garden).toHaveClass(/is-locked/);
  const player = page.locator('[data-town-player="true"]');
  const before = await player.getAttribute('transform');
  await garden.tap();
  const hint = page.locator('[data-entity-hint="true"]');
  await expect(hint).toBeVisible();
  await expect(hint).toContainText(/Locked/);
  await expect(page.locator('[data-object-menu="true"]')).toBeHidden();
  // 人物没有出发：原地轻提示，不走到门口才吃闭门羹
  await expect(player).toHaveAttribute('transform', before!);
  // 轻提示不挡地面点击，稍后自动消失
  await expect(hint).toBeHidden({ timeout: scaledTimeout('UI_READY', 6_000) });
});

test('47 脚印：小镇里真实走过时落印并淡出，停下后不残留；人物手脚与鞋袜真实渲染 @town', async ({ page }) => {
  await openScene(page, 'town');
  const market = page.locator('[data-zone-nav-target="market_square"]');
  if (await market.isVisible()) await market.tap();
  const supermarket = page.locator('[data-town-building="supermarket"]');
  await expect(supermarket).toBeInViewport({ ratio: 0.3 });
  // 人物节点里有真实的手（layer-hand）与鞋（layer-shoe）。节点里叠着四向画面，同一时刻只显示当前朝向那一幅，所以只数可见的
  const playerArt = page.locator('[data-town-player="true"]');
  await expect(playerArt.locator('.layer-hand:visible')).toHaveCount(2);
  await expect(playerArt.locator('.layer-shoe:visible')).toHaveCount(2);
  // 脚印层在人物之下、夜间暗化层之下；全场节点池不超过 96。
  // 层结构是静态的，在点建筑之前就读：点完之后主角随时可能已经进门、场景已经切走（慢机器上尤其快）
  const order = await page.evaluate(() => {
    const svg = document.querySelector('.town-2d-svg');
    const kids = svg ? [...svg.children].map((el) => el.getAttribute('data-layer') ?? el.getAttribute('class')) : [];
    return { kids, all: document.querySelectorAll('.footprint-layer .footprint').length };
  });
  expect(order.kids.indexOf('ground-fx')).toBeGreaterThan(order.kids.indexOf('environment'));
  expect(order.kids.indexOf('ground-fx')).toBeLessThan(order.kids.indexOf('y-sorted'));
  expect(order.all).toBeLessThanOrEqual(96);
  // 点建筑后主角走往门口：路上应该落下主角自己的脚印。
  // 一枚脚印只留半秒到一秒多，主角进门后场景还会切走，可见的数量不能靠两次分开的读数（先等可见再数一遍，
  // 中间可能已经一枚不剩），也不能靠间隔越来越长的轮询（会错过整段可见的窗口）。
  // 让页面自己每一帧记下「此刻可见的、主角自己的脚印」最多有几枚，进了超市再读这个最大值
  await page.evaluate((selector) => {
    const holder = window as Window & { __p47PlayerPrintsMax?: number };
    holder.__p47PlayerPrintsMax = 0;
    const tick = () => {
      holder.__p47PlayerPrintsMax = Math.max(holder.__p47PlayerPrintsMax ?? 0, document.querySelectorAll(selector).length);
      if (location.hash !== '#/supermarket') requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, `${VISIBLE_PRINTS}[data-actor="player"]`);
  await supermarket.tap();
  await expect(page).toHaveURL(/#\/supermarket$/, { timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
  const seen = await page.evaluate(() => (window as Window & { __p47PlayerPrintsMax?: number }).__p47PlayerPrintsMax ?? 0);
  expect(seen).toBeGreaterThanOrEqual(1);
  expect(seen).toBeLessThanOrEqual(3);
});
