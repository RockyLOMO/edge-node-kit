import { defineConfig, type PlaywrightTestConfig } from '@playwright/test';
import { resolveBrowserPolicy, resolveChannel } from './browser-policy.mjs';
import { withLoopbackNoProxy } from './no-proxy.mjs';
import { readTimeoutScale, timeoutFor } from './timeouts.mjs';

/**
 * Playwright Test 的公共配置（26 号方案 §5.1）。
 * 四个工程共用：浏览器选择、无头、语言和时区、代理绕过、超时、串行执行、失败截图和 trace。
 * 各工程的 playwright.config.ts 只声明自己的目录、端口、URL 和超时。
 */

export { resolveBrowserPolicy, resolveChannel, withLoopbackNoProxy };

/**
 * 45 号 §3：这一轮实际用的等待倍率。配置加载时读一次环境变量，之后全程不变：
 * 显式 E2E_TIMEOUT_SCALE > 分发工具按机器设的默认值 > 1.0。倍率只放大技术等待的上限，不改产品时钟和断言内容。
 */
export const timeoutScale = readTimeoutScale(process.env);

/** 某个类别的实际等待上限（毫秒）。base 是未缩放的值，不传用类别默认值。 */
export function scaledTimeout(kind: string, base?: number): number {
  return timeoutFor(kind, { scale: timeoutScale.scale, base });
}

export interface SharedConfigOptions {
  /** 测试目录，相对配置文件所在目录 */
  testDir?: string;
  /** 只跑这些文件（相对 testDir 的正则或通配） */
  testMatch?: PlaywrightTestConfig['testMatch'];
  /** 静态服务的地址，例如 http://127.0.0.1:4179 */
  baseURL?: string;
  /** 单条用例的超时（毫秒，未缩放的 base；实际值按 TEST_TOTAL 类别和机器倍率算） */
  timeout?: number;
  /** 失败产物目录；不填用 E2E_ARTIFACTS_DIR，再没有则用 Playwright 默认的 test-results/ */
  outputDir?: string;
  /** 工程的静态服务：启动命令和健康检查 URL。是否复用已有服务由公共规则决定（见下） */
  webServer?: PlaywrightTestConfig['webServer'];
}

/**
 * 不复用端口上已有的服务：占用端口的可能是别的工程、别的 Agent 或用户自己的进程，
 * 静默连上去会测到不是本工程的东西。要复用必须显式设 E2E_REUSE_SERVER=1（确认那是本工程自己的服务），
 * 否则换一个端口（E2E_PORT）或者先停掉占用的进程。
 */
export function reuseExistingServer(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.E2E_REUSE_SERVER === '1';
}

export function defineSharedConfig(options: SharedConfigOptions = {}): PlaywrightTestConfig {
  withLoopbackNoProxy();
  const policy = resolveBrowserPolicy();
  return defineConfig({
    testDir: options.testDir ?? './tests/e2e',
    testMatch: options.testMatch,
    // 直接跑 Playwright 时可用 E2E_ARTIFACTS_DIR 让每次诊断运行写自己的产物目录，不共写工作区 test-results/
    outputDir: options.outputDir ?? (process.env.E2E_ARTIFACTS_DIR?.trim() || undefined),
    timeout: scaledTimeout('TEST_TOTAL', options.timeout ?? 60_000),
    expect: { timeout: scaledTimeout('UI_READY') },
    // 用例之间不共享浏览器状态；为了输出好读，串行执行
    fullyParallel: false,
    workers: 1,
    reporter: [['list']],
    use: {
      baseURL: options.baseURL,
      // 默认（E2E_CHANNEL 未设）是系统 Chrome（channel=chrome）；E2E_CHANNEL=bundled 不传 channel，用 Playwright 锁定的
      // 自管理 Chromium（无头即 chromium-headless-shell）。未知值在 resolveBrowserPolicy 里已经拒绝。
      channel: policy.channel,
      headless: true,
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
      // 找不到控件时按 ACTION 类别等（默认 15 秒），不用等到整个用例超时
      actionTimeout: scaledTimeout('ACTION'),
      navigationTimeout: scaledTimeout('NAVIGATION'),
      trace: 'retain-on-failure',
      screenshot: 'only-on-failure',
    },
    // webServer.timeout 传的是未缩放的 base（默认 30 秒），按 SERVICE_READY 类别缩放
    webServer: options.webServer ? scaleWebServer(options.webServer) : undefined,
  });
}

/** webServer 可以是一条或多条：每一条的 timeout 都按未缩放的 base 处理 */
function scaleWebServer(server: NonNullable<PlaywrightTestConfig['webServer']>): PlaywrightTestConfig['webServer'] {
  const one = (entry: Exclude<NonNullable<PlaywrightTestConfig['webServer']>, unknown[]>) => ({
    ...entry,
    timeout: scaledTimeout('SERVICE_READY', entry.timeout ?? 30_000),
    reuseExistingServer: reuseExistingServer(),
  });
  return Array.isArray(server) ? server.map(one) : one(server);
}
