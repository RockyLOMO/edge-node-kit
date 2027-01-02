/**
 * TestHub 数据保留清理 Worker 入口（由 retention.mjs 的 sweepTestDataRootsAsync 通过 worker_threads 拉起）。
 * 在独立 Worker 线程事件循环里执行同步清理引擎 sweepTestDataRoots，避免目录扫描/EPERM 重试的同步阻塞
 * 与 Atomics.wait 卡死 TestAgent 主进程的 Socket.IO 心跳与 pull 定时器。
 */
import { parentPort, workerData } from 'node:worker_threads';
import { sweepTestDataRoots } from './retention.mjs';

try {
  const result = sweepTestDataRoots(workerData && typeof workerData === 'object' ? workerData : {});
  parentPort?.postMessage({ ok: true, result });
} catch (error) {
  parentPort?.postMessage({ ok: false, error: String(error?.message || error || 'sweep failed') });
}
