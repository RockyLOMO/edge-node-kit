/**
 * TestAgent 摄像头探测（纯 Node 内置模块，分类/汇总规则复用 ../camera.mjs）。
 * 与 gpu-info.mjs 一致：不在心跳热路径同步拉 PowerShell；由调用方负责缓存与低频刷新。
 * Windows 下额外报告 sessionId / interactive（Session 0 服务会话无法打开真实摄像头，Hub 调度据此优先交互会话节点）。
 */
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { classifyCameraDevice, summarizeCameras } from '../camera.mjs';

function detectWindowsCameras(timeoutMs) {
  const script = [
    "$sid = (Get-Process -Id $PID).SessionId",
    "$devs = @(Get-CimInstance Win32_PnPEntity -ErrorAction Stop | Where-Object { ($_.PNPClass -eq 'Camera' -or $_.PNPClass -eq 'Image') -and $_.Status -eq 'OK' } | Select-Object Name,PNPClass)",
    "[pscustomobject]@{ sessionId = $sid; devices = $devs } | ConvertTo-Json -Compress -Depth 4",
  ].join('; ');
  const out = execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', timeout: timeoutMs, windowsHide: true, maxBuffer: 2 * 1024 * 1024,
  });
  const parsed = JSON.parse(String(out || '').trim() || '{}');
  const rawList = parsed && Array.isArray(parsed.devices) ? parsed.devices : parsed && parsed.devices ? [parsed.devices] : [];
  const list = rawList.map((d) => classifyCameraDevice(d?.Name ?? d?.name ?? '', d?.PNPClass ?? d?.pnpClass ?? '')).filter(Boolean);
  const interactive = Number(parsed?.sessionId) > 0;
  return summarizeCameras(list, { interactive });
}

function detectLinuxCameras() {
  const root = '/sys/class/video4linux';
  const list = [];
  try {
    for (const entry of readdirSync(root)) {
      if (!/^video\d+$/.test(entry)) continue;
      try {
        const name = readFileSync(join(root, entry, 'name'), 'utf8').trim();
        const item = classifyCameraDevice(name, 'Camera');
        if (item) list.push(item);
      } catch { /* 单个节点读取失败跳过 */ }
    }
  } catch { /* 无 video4linux */ }
  return summarizeCameras(list, { interactive: true });
}

/** 同步探测一次摄像头信息（由 TestAgent 在后台低频缓存刷新）。 */
export function detectCameraInfo({ timeoutMs = 4000, platform = process.platform } = {}) {
  try {
    if (platform === 'win32') return detectWindowsCameras(timeoutMs);
    if (platform === 'linux') return detectLinuxCameras();
    return { model: '当前平台未启用摄像头探测', kind: 'none', count: 0, interactive: true };
  } catch {
    return { model: '摄像头信息读取失败', kind: 'none', count: 0, interactive: true };
  }
}
