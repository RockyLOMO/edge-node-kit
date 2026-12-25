import { formatDeferred } from '../../../tools/playwright/run-resources.mjs';
import { cleanupRun } from './start-server.mjs';

/**
 * Playwright 在整个 run 收尾时关闭各场景专用服务，再删除当前运行的临时数据。
 * 停不掉、删不掉、来历不明的目录不吞掉：逐条打印「E2E_CLEANUP_DEFERRED {…}」，runner 把它们收进报告。
 * 60 号 §6 的实验室宿主挂在 <runRoot>/static/ 下（dist 的链接 + lab → game-client/dist-lab）：cleanupRun 先停服务、再拆这些链接
 * （removeStaticRootLinks，只删链接本身），最后才删运行目录——game-client/dist、game-client/dist-lab 不会被碰到。
 */
export default async function teardown() {
  const report = await cleanupRun();
  for (const item of report.deferred) console.log(formatDeferred(item));
}
