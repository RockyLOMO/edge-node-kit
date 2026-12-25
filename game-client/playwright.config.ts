import { randomUUID } from 'node:crypto';
import { defineConfig } from '@playwright/test';
import { resolveProject } from '../tools/playwright/projects.mjs';
import { defineSharedConfig, scaledTimeout } from '../tools/playwright/shared-config';
import { VIEWPORTS, useOptions } from '../tools/playwright/viewports';

const { timeout } = resolveProject('game');

// 运行标识随 Playwright worker 和服务进程继承。每次新进程生成独立控制令牌。
process.env.E2E_RUN_ID ??= randomUUID();
process.env.E2E_RUN_OWNER ??= randomUUID();
// Playwright 用已绑定的服务进程输出设置 worker 的默认 baseURL。
const webServer = {
  command: 'node tests/e2e/start-server.mjs',
  wait: { stdout: /^E2E_SERVER_READY (?<PLAYWRIGHT_TEST_BASE_URL>http:\/\/127\.0\.0\.1:\d+)\r?\n/m },
  timeout: scaledTimeout('SERVICE_READY', 30_000),
  reuseExistingServer: false,
  env: { E2E_BY_PLAYWRIGHT: '1' },
};
const shared = defineSharedConfig({ timeout });
// 外部常驻服务端（由 TestHub/TestAgent 预启动）直连：设了 E2E_EXTERNAL_BASE_URL 就不自建 webServer，
// 顶层 use.baseURL 指向外部服务（projects[0].use 只含视口参数、不含 baseURL，合并后此处生效）。
// E2E_RUN_ID / E2E_RUN_OWNER 仍按上面规则注入，globalTeardown 只清理本 worker 自己的 runRoot，不碰外部服务。
const externalBaseURL = String(process.env.E2E_EXTERNAL_BASE_URL ?? '').trim().replace(/\/+$/, '');

export default defineConfig({
  ...shared,
  outputDir: shared.outputDir ?? 'test-results/' + process.env.E2E_RUN_OWNER,
  globalSetup: './tests/e2e/prewarm-server.mjs',
  globalTeardown: './tests/e2e/teardown-server.mjs',
  projects: [{
    name: 'ipad',
    grepInvert: /@frozen-device\b/,
    use: useOptions(VIEWPORTS.ipadLandscape),
  }],
  ...(externalBaseURL
    ? { webServer: undefined, use: { ...shared.use, baseURL: externalBaseURL } }
    : { webServer }),
});
