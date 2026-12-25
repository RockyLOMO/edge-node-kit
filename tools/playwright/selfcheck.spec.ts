import { expect, test } from '@playwright/test';
import { resolveBrowserPolicy } from './browser-policy.mjs';
import { withLoopbackNoProxy } from './no-proxy.mjs';
import { resolveChannel, reuseExistingServer } from './shared-config';
import { VIEWPORTS, useOptions } from './viewports';

test('iPad 模拟：视口、像素比和触摸与设备表一致', async ({ browser }) => {
  for (const spec of [VIEWPORTS.ipadLandscape, VIEWPORTS.ipadPortrait]) {
    const context = await browser.newContext(useOptions(spec));
    const page = await context.newPage();
    // 模拟移动设备时，页面没有 viewport meta 就会按 980px 的默认布局宽度排版，所以这里要带上
    await page.setContent('<meta name="viewport" content="width=device-width, initial-scale=1"><button id="b">点我</button>');
    const actual = await page.evaluate(() => ({
      width: innerWidth,
      height: innerHeight,
      dpr: devicePixelRatio,
      touchPoints: navigator.maxTouchPoints,
      coarse: matchMedia('(pointer: coarse)').matches,
    }));
    expect(actual.width, spec.id).toBe(spec.viewport.width);
    expect(actual.height, spec.id).toBe(spec.viewport.height);
    expect(actual.dpr, spec.id).toBe(spec.deviceScaleFactor);
    expect(actual.touchPoints > 0, `${spec.id} 触摸点`).toBe(spec.hasTouch);
    expect(actual.coarse, `${spec.id} 粗指针`).toBe(spec.hasTouch);
    await context.close();
  }
});

test('本机回环地址写进 NO_PROXY 和 no_proxy，原有配置保留', () => {
  const env: NodeJS.ProcessEnv = { NO_PROXY: 'example.com, 127.0.0.1', no_proxy: 'internal.test' };
  withLoopbackNoProxy(env);
  expect(env.NO_PROXY).toBe('example.com,127.0.0.1,internal.test,localhost');
  expect(env.no_proxy).toBe(env.NO_PROXY);

  const empty: NodeJS.ProcessEnv = {};
  withLoopbackNoProxy(empty);
  expect(empty.NO_PROXY).toBe('127.0.0.1,localhost');
  expect(empty.no_proxy).toBe('127.0.0.1,localhost');
});

test('默认浏览器是系统 Chrome；bundled 是可选的锁定 Chromium，msedge 禁用，未知值拒绝', () => {
  // 未设 / 空 / chrome 是同一个 canonical 策略：都走系统 Chrome 的 channel
  for (const env of [{}, { E2E_CHANNEL: '' }, { E2E_CHANNEL: '   ' }, { E2E_CHANNEL: 'chrome' }, { E2E_CHANNEL: ' CHROME ' }]) {
    expect(resolveChannel(env)).toBe('chrome');
    const policy = resolveBrowserPolicy(env);
    expect(policy.mode).toBe('system');
    expect(policy.canonicalChannel).toBe('chrome');
    expect(policy.channel).toBe('chrome');
  }
  expect(resolveBrowserPolicy({}).source).toBe('default');
  expect(resolveBrowserPolicy({ E2E_CHANNEL: 'chrome' }).source).toBe('env');
  // bundled：可选的锁定 Chromium，不传系统 channel
  for (const raw of ['bundled', 'BUNDLED']) {
    expect(resolveChannel({ E2E_CHANNEL: raw })).toBeUndefined();
    const policy = resolveBrowserPolicy({ E2E_CHANNEL: raw });
    expect(policy.mode).toBe('bundled');
    expect(policy.canonicalChannel).toBe('bundled');
    expect(policy.source).toBe('env');
  }
  expect(() => resolveChannel({ E2E_CHANNEL: ' msedge ' })).toThrow(/Unknown E2E_CHANNEL/);
  // 未知值直接拒绝，没有静默 fallback
  expect(() => resolveChannel({ E2E_CHANNEL: 'safari' })).toThrow(/Unknown E2E_CHANNEL/);
  expect(() => resolveBrowserPolicy({ E2E_CHANNEL: 'chromium' })).toThrow(/Unknown E2E_CHANNEL/);
  // 端口上已有服务时默认不复用，必须显式同意
  expect(reuseExistingServer({})).toBe(false);
  expect(reuseExistingServer({ E2E_REUSE_SERVER: '1' })).toBe(true);
});
