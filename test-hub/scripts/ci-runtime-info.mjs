#!/usr/bin/env node
/**
 * 在公开 CI Job 开头执行：把 CPU / 内存 / GPU 型号写入 stdout（XW_HOST_CHUNK），供 TestHub 后续通过 GitHub 日志 API 读取。
 * 只采集本机硬件信息，绝不连接任何外部调度服务。
 */
import { collectHostInfo, formatMarkerLines } from '../ci-summary.mjs';

try {
  const host = collectHostInfo();
  process.stdout.write(formatMarkerLines('HOST', host) + '\n');
  const gpuText = host.gpu?.model ? `${host.gpu.model} (${host.gpu.kind})` : 'unknown';
  process.stdout.write(`[ci-host] cpu=${host.cpuModel} cores=${host.cpus} memTotalMb=${host.memTotalMb} gpu=${gpuText}\n`);
} catch {
  // 硬件信息采集失败不影响测试执行
}
