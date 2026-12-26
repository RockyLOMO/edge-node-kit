/**
 * GPU 帧率/渲染性能（FPS）测试识别与按机器 CPU 预算补丁校验（纯函数，零 IO、零外部依赖）。
 * - 识别范围：文件名含 fps 的测试文件，或浏览器 .spec 性能测试（文件名含 performance，如 drag-performance / town-performance）。
 *   纯 CPU 算法单测（如 tests/unit/core/doc43Performance.test.ts 路线图基准）不算 GPU 帧率测试，不误伤普通物理机派单。
 * - 分配约束：Hub 派单只派给物理有显示适配器节点（不派 GA 云槽位 / 虚拟无显卡环境），物理节点内优先独显（discrete），其次集显。
 */
import { normalizeCpuBudget } from './cpu-budget.mjs';

export const MACHINE_CPU_BUDGET_NUM_KEYS = Object.freeze([
  'targetPercent', 'hardCapPercent', 'maxInstances', 'deadbandPercent', 'minExpandIntervalMs', 'minFreeMemMbPerInstance',
]);

export function isFpsGpuTestFile(file) {
  const p = String(file ?? '').replace(/\\/g, '/').toLowerCase();
  if (!p) return false;
  const base = p.slice(p.lastIndexOf('/') + 1);
  if (!/\.(?:spec|test)\.[cm]?[jt]sx?$/.test(base)) return false;
  if (/fps/.test(base)) return true;
  return /\.spec\./.test(base) && /performance/.test(base);
}

export function isFpsGpuUnit(unit) {
  const spec = unit && typeof unit === 'object' && unit.spec && typeof unit.spec === 'object' ? unit.spec : unit ?? {};
  const files = Array.isArray(spec.files) && spec.files.length ? spec.files : [spec.file ?? unit?.file];
  return files.some((f) => isFpsGpuTestFile(f));
}

/** 校验按机器 cpuBudget 补丁：null 表示恢复默认（清除本机覆盖）；返回清洗后的补丁对象或抛错。 */
export function validateMachineCpuBudgetPatch(raw) {
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('cpuBudget must be an object or null');
  const ranges = {
    targetPercent: [1, 100], hardCapPercent: [1, 100], maxInstances: [1, Infinity],
    deadbandPercent: [0, 100], minExpandIntervalMs: [0, Infinity], minFreeMemMbPerInstance: [0, Infinity],
  };
  const patch = {};
  for (const key of Object.keys(raw)) {
    if (!Object.hasOwn(ranges, key)) throw new Error(`unknown cpuBudget field: ${key}`);
    const v = Number(raw[key]);
    const [min, max] = ranges[key];
    if (!Number.isFinite(v) || v < min || v > max || (key === 'maxInstances' && !Number.isInteger(v))) {
      throw new Error(max === Infinity ? `${key} must be >= ${min}` : `${key} must be within ${min}..${max}`);
    }
    patch[key] = v;
  }
  return patch;
}

/** 把「全局默认基础 + 机器自定义补丁」合并为该机生效 CPU 预算（不改全局默认对象）。 */
export function mergeMachineCpuBudget(baseBudget, customPatch) {
  const base = normalizeCpuBudget(baseBudget);
  if (!customPatch || typeof customPatch !== 'object') return base;
  const merged = { ...base };
  for (const k of MACHINE_CPU_BUDGET_NUM_KEYS) {
    if (Number.isFinite(Number(customPatch[k]))) merged[k] = Number(customPatch[k]);
  }
  return normalizeCpuBudget(merged);
}
