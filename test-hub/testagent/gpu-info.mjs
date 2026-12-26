/**
 * TestAgent 显卡（GPU）型号与类型（独显/集显/虚拟）探测。
 * 纯 Node 内置模块，不依赖 Hub 或测试调度代码；只在进程内做结果缓存，绝不在心跳热路径频繁起子进程。
 * kind 取值：'discrete'（独显）| 'integrated'（集显/核显）| 'virtual'（虚拟显示适配器/云端 VM）| 'unknown'（未知）。
 */
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';

const VALID_KINDS = new Set(['discrete', 'integrated', 'virtual', 'unknown']);
const cleanText = (value, max = 160) => String(value ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

export function classifyGpuKind(model, vendorHint = '') {
  const text = `${vendorHint} ${model}`.toLowerCase();
  if (/basic display|basic render|remote display|remote desktop|citrix|vmware|virtio|qxl|bochs|hyper-v|parallels display|virtualbox|orayidd|oray.*display|iddcx|indirect display|virtual display|sunlogin|todesk|parsec|amazon\.com.*device|cirrus|red hat.*display/i.test(text)) return 'virtual';
  if (/nvidia|geforce|\brtx\b|\bgtx\b|quadro|tesla/.test(text)) return 'discrete';
  if (/intel/.test(text)) {
    if (/\barc\b/.test(text)) return 'discrete';
    return 'integrated';
  }
  if (/amd|radeon/.test(text)) {
    if (/radeon\s+(rx|pro)|\brx\s*\d|firepro|instinct/.test(text)) return 'discrete';
    return 'integrated';
  }
  return 'unknown';
}

export function normalizeGpuInfo(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const model = cleanText(raw.model, 160);
  if (!model) return null;
  const kind = VALID_KINDS.has(raw.kind) ? raw.kind : classifyGpuKind(model);
  return { model, kind };
}

function gpuFromController(c) {
  const model = cleanText(c?.Name ?? c?.name);
  if (!model) return null;
  const kind = classifyGpuKind(model, String(c?.AdapterCompatibility ?? ''));
  return { model, kind };
}

function pickPreferredGpu(list) {
  const real = list.filter((g) => g.kind !== 'virtual');
  const pool = real.length ? real : list;
  // 独显优先排在卡片展示首位，其次集显
  const discrete = pool.find((g) => g.kind === 'discrete');
  return discrete ?? pool[0] ?? null;
}

function detectWindowsGpu(timeoutMs) {
  const script = "Get-CimInstance Win32_VideoController -ErrorAction Stop | Select-Object Name,AdapterCompatibility | ConvertTo-Json -Compress";
  const out = execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', timeout: timeoutMs, windowsHide: true, maxBuffer: 2 * 1024 * 1024,
  });
  const parsed = JSON.parse(String(out || '').trim() || '[]');
  const arr = Array.isArray(parsed) ? parsed : [parsed];
  const gpus = arr.map(gpuFromController).filter(Boolean);
  if (!gpus.length) return { model: '未检测到显示适配器', kind: 'unknown' };
  // 多张物理显卡合并型号展示时若存在独显优先展示独显，其余作为附加型号列出
  const preferred = pickPreferredGpu(gpus);
  return preferred;
}

export function parseLspciGpuLine(line) {
  const raw = String(line ?? '');
  if (!/VGA compatible controller|3D controller|Display controller/i.test(raw)) return null;
  // lspci 默认格式「00:03.0 VGA compatible controller: 型号」（可能带 [0300] 类码与尾部 [8086:1234] ID）：
  // 必须先吃掉槽位 token（含内部冒号），不能 /^[^:]+:/ 只切到槽位里的第一个冒号
  const stripped = raw
    .replace(/^\S+\s+(?:VGA compatible controller|3D controller|Display controller)(?:\s+\[[0-9a-f]{4}\])?:\s*/i, '')
    .replace(/\s*\[[0-9a-f]{4}:[0-9a-f]{4}\].*$/i, '');
  const model = cleanText(stripped, 160);
  if (!model) return null;
  return { model, kind: classifyGpuKind(model, raw) };
}

function detectLinuxGpu(timeoutMs) {
  // 1) NVIDIA 专有驱动目录最准
  try {
    const dirs = readdirSync('/proc/driver/nvidia/gpus');
    for (const d of dirs) {
      try {
        const info = readFileSync(`/proc/driver/nvidia/gpus/${d}/information`, 'utf8');
        const m = /^Model:\s*(.+)$/m.exec(info);
        if (m) return { model: cleanText(m[1], 160), kind: 'discrete' };
      } catch { /* next */ }
    }
  } catch { /* no nvidia proc */ }

  // 2) lspci 解析 VGA / 3D / Display 控制器
  try {
    const out = execFileSync('lspci', [], { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 });
    const gpus = [];
    for (const line of String(out).split(/\r?\n/)) {
      const g = parseLspciGpuLine(line);
      if (g) gpus.push(g);
    }
    if (gpus.length) {
      const preferred = pickPreferredGpu(gpus);
      if (preferred) return preferred;
    }
  } catch { /* lspci absent */ }

  return { model: '未检测到独立显卡（CPU/虚拟环境）', kind: 'virtual' };
}

/** 同步探测一次显卡信息（调用方负责缓存，不要放进每 3 秒的心跳循环里重复执行）。 */
export function detectGpuInfo({ timeoutMs = 4000, platform = process.platform } = {}) {
  try {
    if (platform === 'win32') return normalizeGpuInfo(detectWindowsGpu(timeoutMs));
    return normalizeGpuInfo(detectLinuxGpu(timeoutMs));
  } catch {
    return { model: '显卡信息读取失败', kind: 'unknown' };
  }
}
