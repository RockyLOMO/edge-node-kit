import { defineSharedConfig } from './shared-config';

/** 根目录工具链的自检用例（npm run browser:check 会跑）：不需要静态服务，页面用 setContent 现场生成 */
export default defineSharedConfig({
  testDir: '.',
  testMatch: 'selfcheck.spec.ts',
  timeout: 30_000,
  outputDir: '../../test-results/browser-check/test',
});
