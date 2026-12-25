import { expect, type Frame, type Page, type TestInfo } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { closeAllDialogs, createCharacter, dismissGuide, goHomeZone, newIpadContext, openApp } from '../helpers';
import { tapKitchenControl } from '../domains/kitchen66Fixture';
import { leaveHome } from '../domains/portals';
import { E2E_PASSWORD } from '../test-accounts';
import { capture, headers, signIn, test } from './fixture';

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
async function views(page: Page, info: TestInfo, name: string) {
  for (const [width, height] of [[1366, 768], [844, 390], [1180, 820]]) {
    await page.setViewportSize({ width, height });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(await page.locator('button:visible, input:visible, summary:visible').evaluateAll(nodes =>
      nodes.filter(el => el.getBoundingClientRect().height < 44 || el.getBoundingClientRect().width < 44).map(el => el.textContent))).toEqual([]);
    await capture(page, info, 'gm-' + name + '-' + width);
  }
}
async function confirmGlobal(page: Page, name: string, info?: TestInfo) {
  const dialog = page.getByRole('dialog');
  const confirm = dialog.getByRole('button', { name: '确认' + name });
  await expect(confirm).toBeDisabled();
  if (info) {
    await page.setViewportSize({ width: 844, height: 390 });
    await expect.poll(() => dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await capture(page, info, 'gm-confirmation-844');
    await page.setViewportSize({ width: 1180, height: 820 });
  }
  await dialog.getByLabel('确认词').fill('全服');
  await dialog.getByLabel('确认词').press('Enter');
  await expect(dialog).toBeVisible();
  await confirm.click();
  await expect(page.locator('.feedback')).toContainText('已提交');
  await button(page, '关闭').click();
}

test('独立后台 · 登录、角色、调时、失败重试、规则联合发布与审计回滚', async ({ page, gm }, info) => {
  const writes: string[] = [], forbidden: string[] = [], errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', req => {
    const url = req.url();
    if (/characterId|\/characters|\/saves|\/assets\/audio|\/assets\/index-[^/]+\.js/.test(url)) forbidden.push(url);
    if (req.method() === 'PUT') writes.push(req.postDataJSON().requestId);
  });
  const base = gm.base + 'gm/';
  const response = await page.goto(new URL('/gm/', base).href);
  expect(response?.headers()['cache-control']).toContain('no-store');
  await expect(button(page, '登录后台')).toBeVisible();
  const ordinary = await page.request.post(gm.api + 'auth/register', { headers, data: { username: 'ordinaryplayer', password: E2E_PASSWORD } });
  expect(ordinary.status()).toBe(201);
  await page.goto(base);
  await expect(page.getByText(/拒绝访问/)).toBeVisible();
  await button(page, '退出登录').click();

  for (const role of ['viewer', 'operator', 'admin'] as const) {
    await page.getByLabel('账号').fill(gm.users[role].username);
    await page.getByLabel('密码').fill(E2E_PASSWORD);
    await button(page, '登录后台').click();
    await expect(page.locator('.clock-card')).toHaveCount(3);
    if (role === 'admin') break;
    await button(page, '游戏设置').click();
    if (role === 'viewer') await expect(button(page, '应用到本人')).toBeDisabled();
    else await expect(button(page, '应用到本人')).toBeEnabled();
    await button(page, '全服').click();
    await expect(button(page, '应用到全服')).toBeDisabled();
    await button(page, '店铺营业').click();
    await expect(button(page, '发布全服规则')).toBeDisabled();
    await button(page, '运行概览').click();
    await button(page, '退出').click();
  }
  await page.reload();
  await expect(page.locator('.venue')).toHaveCount(5);
  await views(page, info, 'overview');
  await page.locator('.clock-card.self').tap();
  const time = page.getByLabel('目标时间', { exact: true });
  await expect(time).toBeVisible();
  for (const invalid of ['24:00', '12:60', '', '1:00']) {
    await time.fill(invalid);
    await expect(button(page, '应用到本人')).toBeDisabled();
  }
  await time.fill('00:00');
  await expect(button(page, '应用到本人')).toBeEnabled();
  for (const value of ['06:00', '10:00', '12:00', '18:30', '21:00', '23:59']) {
    await page.locator('.presets button').filter({ hasText: value }).tap();
    await expect(time).toHaveValue(value);
    await expect(page.locator('.panorama').last()).toContainText(value);
    await expect(button(page, '应用到本人')).toBeEnabled();
  }
  await page.getByRole('button', { name: /黄昏/ }).press('Space');
  await button(page, '固定时刻').tap();
  await expect(page.locator('.panorama')).toHaveCount(2);
  await expect(page.locator('.panorama').last()).toContainText('18:30');
  await views(page, info, 'clock');
  expect(writes).toHaveLength(0);
  await page.route('**/gm/clock', route => route.fulfill({ status: 503, json: { error: { code: 'TEMPORARY_UNAVAILABLE', message: '暂时无法写入' } } }), { times: 1 });
  await button(page, '应用到本人').click();
  await expect(page.locator('.feedback')).toContainText('草稿已保留');
  await page.setViewportSize({ width: 844, height: 390 });
  await capture(page, info, 'gm-write-error-844');
  await page.setViewportSize({ width: 1180, height: 820 });
  await expect(page.getByLabel('目标时间', { exact: true })).toHaveValue('18:30');
  await button(page, '应用到本人').click();
  await expect(page.locator('.live')).toContainText('18:30:00');
  expect(writes[0]).toBe(writes[1]);
  await button(page, '全服').click();
  await expect(page.getByText('你的游戏仍在使用本人时间')).toBeVisible();
  await page.getByRole('button', { name: /夜晚/ }).click();
  await page.getByLabel('变更原因').fill('验证夜间灯光');
  await button(page, '应用到全服').click();
  await confirmGlobal(page, '应用到全服', info);
  await button(page, '去解除本人覆盖').click();
  await button(page, '解除本人覆盖').click();
  await expect(page.locator('.live')).toContainText('21:00:');
  await button(page, '全服').click();
  await expect(button(page, '解除全服覆盖')).toBeDisabled();
  await page.getByLabel('变更原因').fill('恢复全服现实时间');
  await button(page, '解除全服覆盖').click();
  await confirmGlobal(page, '解除全服覆盖');

  await button(page, '店铺营业').click();
  await page.getByLabel('公交公司关门', { exact: true }).fill('21:00');
  await expect(page.locator('.rules-editor .error')).toContainText('21:45');
  await expect(button(page, '发布全服规则')).toBeDisabled();
  await button(page, '公交班次').click();
  await page.getByLabel('司机截止', { exact: true }).fill('20:45');
  await page.getByLabel('变更原因').fill('晚班提前结束');
  await button(page, '店铺营业').click();
  await expect(page.locator('.diff')).toContainText('20:45');
  await capture(page, info, 'gm-rules-1180');
  await button(page, '发布全服规则').click();
  await confirmGlobal(page, '发布全服规则');
  await button(page, '全部恢复默认').click();
  await page.getByLabel('变更原因').fill('恢复默认班次');
  await button(page, '发布全服规则').click();
  await confirmGlobal(page, '发布全服规则');
  await button(page, '操作审计').click();
  await expect(page.locator('details')).toHaveCount(6);
  await page.locator('summary').nth(1).click();
  await views(page, info, 'audit');
  await button(page, '游戏规则').click();
  await expect(page.locator('details')).toHaveCount(2);
  await page.locator('summary').nth(1).click();
  await page.locator('details[open]').getByRole('button', { name: '以此版本为草稿' }).click();
  await expect(page.locator('.diff')).toContainText('20:45');
  await page.getByLabel('变更原因').fill('回滚至提前班次');
  await button(page, '发布全服规则').click();
  await confirmGlobal(page, '发布全服规则');
  await expect(page.locator('.rule-status')).toContainText('v3');
  expect(forbidden).toEqual([]);
  expect(errors).toEqual([]);
});

test('交互诊断 · 独立发布点击和碰撞轮廓，审计可还原且营业与班次不变', async ({ page, gm }, info) => {
  await signIn(page.request, gm, 'admin');
  const settings = async () => (await (await page.request.get(gm.api + 'gm/settings')).json()).values;
  const initial = await settings();
  const press = page.getByRole('switch', { name: '显示物品点击范围' });
  const collision = page.getByRole('switch', { name: '显示物品碰撞轮廓' });
  const publish = async (reason: string) => {
    await page.getByLabel('变更原因').fill(reason);
    await expect(page.locator('.diff')).toContainText('店铺和班次状态不变');
    await button(page, '发布全服规则').click();
    await confirmGlobal(page, '发布全服规则');
  };
  await page.goto(gm.base + 'gm/#/settings');
  await button(page, '交互诊断').click();
  await expect(press).toBeChecked();
  await expect(collision).toBeChecked();
  await expect(page.getByText(/蓝色实线/)).toBeVisible();
  await expect(page.getByText(/洋红色虚线/)).toBeVisible();
  await collision.tap();
  await expect(press).toBeChecked();
  await expect(collision).not.toBeChecked();
  await capture(page, info, 'gm-diagnostics');
  await publish('仅保留点击范围');
  expect(await settings()).toEqual({ ...initial, diagnostics: { ...initial.diagnostics, collision: false } });
  await page.reload();
  await button(page, '交互诊断').click();
  await expect(collision).not.toBeChecked();
  await collision.tap();
  await press.tap();
  await publish('仅保留碰撞轮廓');
  expect(await settings()).toEqual({ ...initial, diagnostics: { ...initial.diagnostics, press: false } });
  await button(page, '操作审计').click();
  await page.locator('summary').last().click();
  await expect(page.locator('details[open] .snapshot').last()).toContainText('显示物品碰撞轮廓　关闭');
  await page.locator('details[open]').getByRole('button', { name: '以此版本为草稿' }).click();
  await button(page, '交互诊断').click();
  await expect(press).toBeChecked();
  await expect(collision).not.toBeChecked();
  await button(page, '恢复默认').click();
  await publish('恢复两种轮廓显示');
  expect(await settings()).toEqual(initial);
});

test('交互诊断 · 管理后台独立配置 FPS 显示和低帧日志，阈值热更新，跨场景只显示一个读数', async ({ page, browser, gm }, info) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 100_000));
  await signIn(page.request, gm, 'admin');
  await page.goto(gm.base + 'gm/#/settings');
  await button(page, '交互诊断').tap();
  const toggle = page.getByRole('switch', { name: '显示游戏帧数' });
  const autoLog = page.getByRole('switch', { name: '自动上报低帧日志' });
  const threshold = page.getByRole('spinbutton', { name: '低帧阈值' });
  await expect(toggle).toBeChecked();
  await expect(autoLog).toBeChecked();
  await expect(threshold).toHaveValue('40');
  await expect(page.getByText(/连续低于阈值 3 秒上报一次，冷却 60 秒/)).toBeVisible();
  await expect(page.locator('[data-game-fps]')).toHaveCount(0);
  const settings = async () => (await (await page.request.get(gm.api + 'gm/settings')).json()).values;
  const initial = await settings();
  expect(initial.diagnostics).toEqual({ fps: true, press: true, collision: true, lowFpsReport: true, lowFpsThreshold: 40 });
  await capture(page, info, 'gm-fps-setting');
  const publish = async (reason: string, expected = '显示游戏帧数') => {
    await page.getByLabel('变更原因').fill(reason);
    await expect(page.locator('.diff')).toContainText(expected);
    await button(page, '发布全服规则').tap();
    await confirmGlobal(page, '发布全服规则');
  };
  const context = await newIpadContext(browser, { reducedMotion: 'reduce' });
  try {
    const player = await context.newPage();
    await openApp(player, gm.base);
    await createCharacter(player);
    await dismissGuide(player);
    const badge = player.locator('[data-game-fps]');
    const visibleReading = async (name: string) => {
      await expect(badge).toHaveCount(1, { timeout: 10_000 });
      await expect(badge).toHaveText(/^FPS (?:[1-9]\d*|<1)$/);
      await expect(badge).toBeInViewport({ ratio: 1 });
      await expect(badge).toHaveCSS('pointer-events', 'none');
      await expect(player.locator('.perf-overlay')).toHaveCount(0);
      expect(await player.evaluate(() => window.__xiaowangRenderDebug?.isEnabled())).toBe(false);
      expect(await badge.evaluate(node => {
        const a = node.getBoundingClientRect();
        return [...document.querySelectorAll('.top-hud button, .zone-edge-pill, [data-home-kitchen] button')].every(control => {
          const b = control.getBoundingClientRect();
          return a.top >= b.bottom || a.left >= b.right || b.top >= a.bottom || b.left >= a.right;
        });
      })).toBe(true);
      await capture(player, info, name);
    };
    await visibleReading('fps-home-default');
    await toggle.tap();
    await expect(toggle).not.toBeChecked();
    await expect(badge).toBeVisible();
    await publish('关闭游戏帧数显示');
    expect(await settings()).toEqual({ ...initial, diagnostics: { ...initial.diagnostics, fps: false } });
    await expect(badge).toHaveCount(0, { timeout: 10_000 });
    await capture(player, info, 'fps-home-off');
    await expect(autoLog).toBeChecked();
    await page.getByLabel('变更原因').fill('调整低帧阈值');
    for (const invalid of ['9', '61', '38.5', '']) {
      await threshold.fill(invalid);
      await expect(threshold).toHaveAttribute('aria-invalid', 'true');
      await expect(button(page, '发布全服规则')).toBeDisabled();
    }
    for (const valid of ['10', '60', '37']) {
      await threshold.fill(valid);
      await expect(threshold).toHaveAttribute('aria-invalid', 'false');
      await expect(button(page, '发布全服规则')).toBeEnabled();
    }
    await autoLog.tap();
    await expect(toggle).not.toBeChecked();
    await expect(page.locator('.diff')).toContainText('低帧阈值 40 → 37 FPS');
    await expect(page.locator('.diff')).toContainText('自动上报低帧日志 开启 → 关闭');
    await capture(page, info, 'gm-low-fps-edit');
    const reason = '关闭上报并调整低帧阈值';
    await publish(reason, '自动上报低帧日志');
    const updated = { ...initial, diagnostics: { ...initial.diagnostics, fps: false, lowFpsReport: false, lowFpsThreshold: 37 } };
    expect(await settings()).toEqual(updated);
    const response = await player.waitForResponse(async r => r.ok() && r.url().endsWith('/api/v1/world-clock')
      && (await r.json()).settings?.diagnostics?.lowFpsThreshold === 37, { timeout: 10_000 });
    expect((await response.json()).settings).toEqual(updated);
    await expect(badge).toHaveCount(0);
    await page.reload();
    await button(page, '交互诊断').tap();
    await expect(toggle).not.toBeChecked();
    await expect(autoLog).not.toBeChecked();
    await expect(threshold).toHaveValue('37');
    await button(page, '恢复默认').tap();
    await expect(toggle).toBeChecked();
    await expect(autoLog).toBeChecked();
    await expect(threshold).toHaveValue('40');
    await publish('恢复默认游戏帧数显示');
    expect(await settings()).toEqual(initial);
    await visibleReading('fps-home-restored');
    await player.locator('[data-open-phone="true"]').tap();
    await expect(player.locator('.modal-star-phone')).toBeVisible();
    await visibleReading('fps-phone');
    await closeAllDialogs(player);
    await goHomeZone(player, 'kitchen');
    await tapKitchenControl(player, '[data-home-prop="fridge"]');
    await tapKitchenControl(player, '[data-oam-action="take_food"]');
    await expect(player.locator('.fridge66')).toBeVisible();
    await visibleReading('fps-kitchen');
    // With reduced motion the fridge closes immediately above the HUD's Town button.
    const routes: string[] = [];
    const recordRoute = (frame: Frame) => { if (frame === player.mainFrame()) routes.push(frame.url()); };
    player.on('framenavigated', recordRoute);
    await tapKitchenControl(player, '.fridge66 [data-kitchen-back]');
    await expect(player.locator('.fridge66')).toHaveCount(0);
    await expect(player.getByText(/Please go to the door/)).toHaveCount(0);
    await goHomeZone(player, 'entryway');
    player.off('framenavigated', recordRoute);
    expect(routes).toEqual([]);
    await leaveHome(player);
    await expect(player.locator('[data-town-phase]').first()).toBeVisible();
    await visibleReading('fps-town');
    await button(page, '操作审计').tap();
    await page.locator('summary').filter({ hasText: reason }).tap();
    const snapshot = page.locator('details[open] .snapshot').last();
    await expect(snapshot).toContainText('显示游戏帧数　关闭');
    await expect(snapshot).toContainText('自动上报低帧日志　关闭');
    await expect(snapshot).toContainText('低帧阈值　37 FPS');
    await snapshot.scrollIntoViewIfNeeded();
    await capture(page, info, 'gm-low-fps-audit');
  } finally {
    await context.close();
  }
});
