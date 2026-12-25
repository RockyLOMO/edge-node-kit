/**
 * TestHub Hub 侧 CPU 预算与多实例标签策略（全部调度逻辑收口在 Hub）。
 *
 * 铁律：
 * 1. 多实例必须「机器带 multi-instance 标签」且「预算配置 enabled !== false」同时满足；否则有效并发恒为 1。
 * 2. 不超预算：CPU >= targetPercent 不再加路；CPU >= hardCapPercent 完全停领新单；
 *    下发给执行端的 hardCapPercent 同时作为受管租约 Windows Job Object 组的 OS 硬顶（多实例总 CPU 由 OS 兜底）。
 * 3. 不低于预算（多实例机器）：CPU 低于目标下沿 (targetPercent - deadbandPercent) 且未达 maxInstances 时，
 *    按扩展间隔平滑补 1 路，使整机 CPU 向目标区间 [target-deadband, target] 靠拢。
 * 4. 内存准入（已实现的保留）：可用内存低于 minFreeMemMbPerInstance 时不向上扩路；硬盘空间只做管理页展示，绝不参与准入/调度。
 */
import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';

export const MULTI_INSTANCE_LABEL = 'multi-instance';

export const DEFAULT_CPU_BUDGET = Object.freeze({
  enabled: true,          // 总开关（false 时所有机器一律退回严格单实例）；机器还必须带 multi-instance 标签才会多实例
  targetPercent: 65,      // 目标 CPU 百分比（20..70，且不超过 hardCapPercent）
  hardCapPercent: 70,     // 硬上限百分比（20..70；不超过平台受管租约 verifyManagedLeaseSync 的 70 上限）
  maxInstances: 3,        // 打了 multi-instance 标签的机器允许的最大并发实例数（1..8）
  deadbandPercent: 10,    // 目标区间下沿 = targetPercent - deadbandPercent
  minExpandIntervalMs: 15000, // 两次向上加路的最小间隔（让新起的构建/浏览器负载反映到 CPU 采样后再决定是否继续加）
  minFreeMemMbPerInstance: 2048, // 向上扩路所需的最低可用内存 MB（已实现内存准入保留；不杀在跑任务）
});

export function normalizeCpuBudget(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const num = (key, fallback, min, max) => {
    const v = Number(src[key]);
    return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
  };
  const hardCapPercent = num('hardCapPercent', DEFAULT_CPU_BUDGET.hardCapPercent, 20, 70);
  const targetPercent = Math.min(hardCapPercent, num('targetPercent', DEFAULT_CPU_BUDGET.targetPercent, 20, 70));
  const deadbandPercent = Math.min(num('deadbandPercent', DEFAULT_CPU_BUDGET.deadbandPercent, 0, 30), Math.max(0, targetPercent - 10));
  return {
    enabled: src.enabled === undefined ? DEFAULT_CPU_BUDGET.enabled : src.enabled === true,
    targetPercent,
    hardCapPercent,
    maxInstances: Math.round(num('maxInstances', DEFAULT_CPU_BUDGET.maxInstances, 1, 8)),
    deadbandPercent,
    minExpandIntervalMs: num('minExpandIntervalMs', DEFAULT_CPU_BUDGET.minExpandIntervalMs, 0, 120000),
    minFreeMemMbPerInstance: num('minFreeMemMbPerInstance', DEFAULT_CPU_BUDGET.minFreeMemMbPerInstance, 512, 32768),
  };
}

export function hasMultiInstanceLabel(labels) {
  return Array.isArray(labels) && labels.includes(MULTI_INSTANCE_LABEL);
}

/** 综合「标签 + 总开关 + maxInstances」后的有效最大并发实例数：无标签或未启用恒为 1。 */
export function effectiveMaxInstances(labels, budget) {
  const b = normalizeCpuBudget(budget);
  if (!b.enabled || !hasMultiInstanceLabel(labels)) return 1;
  return b.maxInstances;
}

/**
 * Hub 调度纯函数：计算机台当前期望目标并发与可下发空槽。
 * 输入：
 * - labels：机器完整标签（agent 自报 + Hub 管理员配置合并后的数组）
 * - budget：CPU 预算配置（会自动 normalize）
 * - cpuPercent：最近上报的整机 CPU 百分比（0..100；未知传 null）
 * - activeCount：Hub 账本中该机 running + reserved 单元数（调度权威计数，防止预留未启动时超发）
 * - nowMs / lastExpandAtMs：当前时间与上次向上扩路时间戳（ms）
 * - coolingDown / policyEnabled：节点冷却中 / 节点策略启用
 * - freeMemMb：可用内存 MB（未知传 null 表示不据此拦截；已知且低于 minFreeMemMbPerInstance 时不扩路）
 * 输出：{ multiInstance, maxInstances, targetSlots, freeSlots, shouldRecordExpand, reason }
 */
export function computeMachineSlots({
  labels = [], budget = null, cpuPercent = null, activeCount = 0,
  nowMs = Date.now(), lastExpandAtMs = null, coolingDown = false, policyEnabled = true, freeMemMb = null,
} = {}) {
  const b = normalizeCpuBudget(budget);
  const multiInstance = b.enabled && hasMultiInstanceLabel(labels);
  const active = Math.max(0, Math.floor(Number(activeCount) || 0));

  if (!policyEnabled || coolingDown) {
    return { multiInstance, maxInstances: multiInstance ? b.maxInstances : 1, targetSlots: 0, freeSlots: 0, shouldRecordExpand: false, reason: !policyEnabled ? 'disabled' : 'cooldown' };
  }

  if (!multiInstance) {
    // 单实例模式：严格维持原有公式（空闲、未冷却、CPU < targetPercent 给 1 槽，否则 0 槽）。
    const cpuOk = !Number.isFinite(cpuPercent) || cpuPercent < b.targetPercent;
    const free = active === 0 && cpuOk ? 1 : 0;
    return { multiInstance: false, maxInstances: 1, targetSlots: 1, freeSlots: free, shouldRecordExpand: false, reason: free ? 'single-free' : (active ? 'single-busy' : 'single-cpu-high') };
  }

  const maxInstances = b.maxInstances;
  const hasCpu = Number.isFinite(cpuPercent);
  // 撞上硬顶：完全不领新单（无论是否首路）。
  if (hasCpu && cpuPercent >= b.hardCapPercent) {
    return { multiInstance, maxInstances, targetSlots: active, freeSlots: 0, shouldRecordExpand: false, reason: 'above-hard-cap' };
  }
  // 高于目标预算：保持现有在跑任务，不加新（让 CPU 自然回落）。
  if (hasCpu && cpuPercent > b.targetPercent) {
    return { multiInstance, maxInstances, targetSlots: active, freeSlots: 0, shouldRecordExpand: false, reason: 'above-target-hold' };
  }
  // 已达最大实例数：保持上限。
  if (active >= maxInstances) {
    return { multiInstance, maxInstances, targetSlots: maxInstances, freeSlots: 0, shouldRecordExpand: false, reason: 'at-max-instances' };
  }
  // 可用内存不足（已实现的内存准入）：不向上扩路，保持现有任务继续跑。
  if (Number.isFinite(freeMemMb) && freeMemMb < b.minFreeMemMbPerInstance) {
    return { multiInstance, maxInstances, targetSlots: active, freeSlots: 0, shouldRecordExpand: false, reason: 'low-memory-hold' };
  }

  const lowBand = b.targetPercent - b.deadbandPercent;
  // 冷启动首路或 CPU 低于目标下沿：补 1 路向目标预算靠拢（受最小加路间隔约束，避免 CPU 采样滞后连发）。
  if (!hasCpu || cpuPercent < lowBand || active === 0) {
    const cooldownOk = lastExpandAtMs === null || lastExpandAtMs === undefined || nowMs - lastExpandAtMs >= b.minExpandIntervalMs;
    if (cooldownOk) {
      const targetSlots = Math.min(maxInstances, active + 1);
      return {
        multiInstance, maxInstances, targetSlots,
        freeSlots: Math.max(0, targetSlots - active),
        shouldRecordExpand: active > 0, // 仅向上扩路（非冷启动第 1 路）记录扩展时间戳
        reason: active === 0 ? 'multi-cold-start' : 'below-budget-expand',
      };
    }
    return { multiInstance, maxInstances, targetSlots: active, freeSlots: 0, shouldRecordExpand: false, reason: 'expand-interval-hold' };
  }

  // 处于 [target - deadband, target] 目标区间内：不加不减，保持贴近预算。
  return { multiInstance, maxInstances, targetSlots: active, freeSlots: 0, shouldRecordExpand: false, reason: 'within-target-band' };
}

/** 原子写 JSON 配置文件（供 Hub 管理接口持久化预算/机器标签）。 */
export function writeJsonAtomic(path, value) {
  const dir = dirname(path);
  const tmp = join(dir, `.tmp-${randomBytes(8).toString('hex')}`);
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
  renameSync(tmp, path);
}

/** 从文件读取预算配置（缺失/损坏回落 normalizeCpuBudget(null)，不抛错）。 */
export function readCpuBudgetFile(path) {
  try { return normalizeCpuBudget(JSON.parse(readFileSync(path, 'utf8'))); }
  catch { return normalizeCpuBudget(null); }
}
