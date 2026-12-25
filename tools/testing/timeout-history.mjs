/**
 * 45 号 §4.2：历史校准出的等待倍率，记在本机的工具运行时目录里（不进仓库，也不改 machine.json）。
 *
 * - 每次完整的分发运行结束，把本机（参考机）和每台测试服报告里「通过用例的按文件样本」攒进记录（每个文件最多 10 条、最长 30 天）；
 * - 同一个文件两边各攒够 3 条、可比文件够 3 个，才按 45 号 §4.2 算这台机器的历史倍率，供下一轮用；不够就不动上一轮的倍率，只记原因；
 * - 只比签名相同的样本（同模式、同依赖、同代浏览器，见 estimate.mjs 的 sampleSignature）：哪一项变了，旧样本就不匹配；
 * - E2E_TIMEOUT_AUTO=0 关闭：既不算也不用；显式 E2E_TIMEOUT_SCALE 永远优先（见 timeout-policy.mjs）；
 * - 这里只读已有的 JSON 报告，不做基准测试，也不起任何常驻进程。
 */
import { machineRuntime, readJson, writeJson } from '../agent/state.mjs';
import { calibrateScale } from '../playwright/timeouts.mjs';
import { FILE_SAMPLE_LIMIT, FILE_SAMPLE_MAX_AGE_DAYS, fileSamplesOfReport } from './estimate.mjs';
import { DEFAULT_SCHEDULER_POLICY } from './scheduler-policy.mjs';

export const CALIBRATION_FILE = 'timeout-calibration.json';

export function calibrationFile(runtime = machineRuntime()) {
  return `${runtime}/${CALIBRATION_FILE}`;
}

export const emptyCalibration = () => ({ schemaVersion: 1, reference: { samples: [] }, machines: {} });

/** 读记录；读不到、损坏或不是这个结构就当空的（记录坏了不该挡住这一轮，只是这轮用机器固定值） */
export async function readCalibration(file = calibrationFile()) {
  try {
    const stored = await readJson(file);
    return stored && stored.schemaVersion === 1 && Array.isArray(stored.reference?.samples) && stored.machines && typeof stored.machines === 'object' ? stored : emptyCalibration();
  } catch {
    return emptyCalibration();
  }
}

export async function writeCalibration(store, file = calibrationFile()) {
  await writeJson(file, store);
}

/** 历史校准默认开着；E2E_TIMEOUT_AUTO=0 关闭 */
export function autoCalibration(env = process.env) {
  return env.E2E_TIMEOUT_AUTO !== '0';
}

/** 某台机器上一轮算出来的历史倍率（没有就是 undefined） */
export function historyScaleFor(store, machineId) {
  const scale = store?.machines?.[machineId]?.scale;
  return Number.isFinite(scale) ? scale : undefined;
}

/** 把一份报告的样本并进已有的样本：同一 runId + 阶段 + 文件只留一条，每个文件最多留最近的 FILE_SAMPLE_LIMIT 条，过期的丢掉 */
function mergeSamples(existing, fresh, now) {
  const seen = new Set();
  const out = [];
  for (const sample of [...fresh, ...existing]) {
    if (Number.isFinite(sample.ms) && sample.ms > 0 && now - Date.parse(sample.finishedAt ?? '') <= FILE_SAMPLE_MAX_AGE_DAYS * 86_400_000 && !seen.has(`${sample.runId}|${sample.phaseId}|${sample.file}`)) {
      seen.add(`${sample.runId}|${sample.phaseId}|${sample.file}`);
      out.push(sample);
    }
  }
  const count = new Map();
  return out.filter((sample) => {
    const key = `${sample.phaseId}|${sample.file}`;
    count.set(key, (count.get(key) ?? 0) + 1);
    return count.get(key) <= FILE_SAMPLE_LIMIT;
  });
}

/**
 * 一次完整运行之后更新记录（纯函数，不改入参）。reference 是参考机（本机）的报告，targets 是 [{ id, report }]。
 * 返回新的记录：reference.samples 攒起来；machines[id] 是这台机器的样本和这一轮算出来的倍率（算不出来时保留上一轮的倍率并写明原因）。
 */
export function updateCalibration(store, { reference, targets = [], now = Date.now(), limits = undefined }) {
  const current = store?.schemaVersion === 1 ? store : emptyCalibration();
  const next = { schemaVersion: 1, reference: { samples: current.reference.samples }, machines: {} };
  if (reference) next.reference.samples = mergeSamples(current.reference.samples, fileSamplesOfReport(reference, { machine: 'local', now }), now);
  // 只和参考机最新一轮的签名比：模式、依赖、浏览器换了一代，旧样本就不匹配
  const latest = fileSamplesOfReport(reference, { machine: 'local', now })[0]?.signature ?? null;
  const referenceSamples = next.reference.samples.filter((sample) => sample.signature === latest);
  for (const { id, report } of targets) {
    const previous = current.machines[id] ?? {};
    const samples = mergeSamples(previous.samples ?? [], fileSamplesOfReport(report, { machine: id, now }), now);
    const mine = samples.filter((sample) => sample.signature === latest);
    const result = calibrateScale({ reference: referenceSamples, target: mine, previous: previous.scale, limits });
    next.machines[id] = result.scale === null
      ? { ...previous, samples, scale: previous.scale ?? null, reason: result.reason, comparableFiles: result.files.length, checkedAt: new Date(now).toISOString() }
      : {
        samples, scale: result.scale, raw: result.raw, medianRatio: result.medianRatio, limitedBy: result.limitedBy, previous: result.previous,
        files: result.files.map(({ file }) => file), reason: null, computedAt: new Date(now).toISOString(), runId: report.runId ?? null,
      };
  }
  return next;
}

/** 给报告用的摘要（不含样本本身）：每台机器的倍率、原始值、受什么限制、可比文件数或算不出来的原因 */
export function calibrationSummary(store) {
  const out = {};
  for (const [id, entry] of Object.entries(store?.machines ?? {})) {
    out[id] = {
      scale: entry.scale ?? null, source: Number.isFinite(entry.scale) ? 'history' : 'fallback',
      raw: entry.raw ?? null, limitedBy: entry.limitedBy ?? null, files: entry.files?.length ?? entry.comparableFiles ?? 0,
      reason: entry.reason ?? null, computedAt: entry.computedAt ?? entry.checkedAt ?? null,
    };
  }
  return out;
}

/**
 * 71 号 §4.1 末段：新机 / 无校准历史时的等待倍率兜底（不改 calibrateScale 算法，倍率始终夹在 scaleMin..scaleMax = 1..4）。
 * 优先级：
 * 1. store 里已有该机有效历史倍率 -> { scale, source: 'history', reason: null }；
 * 2. machineId === 'local' 或 === localName（本机参考）-> policy.timeouts.localReferenceScale（默认 1），source: 'local-reference'；
 * 3. switchoverBaseline（或 policy.timeouts.switchoverBaseline）在 1..4 内 -> 用它，source: 'switchover-baseline'；
 * 4. 完全未知的远端 -> policy.timeouts.unknownScale（默认 1.5），source: 'unknown-default'。
 */
export function fallbackTimeoutScale({
  machineId,
  localName = 'youfan-pc',
  store = null,
  policy = DEFAULT_SCHEDULER_POLICY,
  switchoverBaseline = undefined,
} = {}) {
  const t = policy?.timeouts ?? DEFAULT_SCHEDULER_POLICY.timeouts;
  const scaleMin = Number.isFinite(t.scaleMin) ? t.scaleMin : 1;
  const scaleMax = Number.isFinite(t.scaleMax) ? t.scaleMax : 4;
  const clamp = (value) => Math.round(Math.min(scaleMax, Math.max(scaleMin, value)) * 100) / 100;

  const historyScale = historyScaleFor(store, machineId);
  if (Number.isFinite(historyScale)) {
    return { scale: clamp(historyScale), source: 'history', reason: null };
  }
  if (machineId === 'local' || (localName && machineId === localName)) {
    const ref = Number.isFinite(t.localReferenceScale) ? t.localReferenceScale : 1;
    return { scale: clamp(ref), source: 'local-reference', reason: 'local reference machine without calibration samples' };
  }
  const baselineRaw = switchoverBaseline !== undefined ? switchoverBaseline : t.switchoverBaseline;
  const baseline = typeof baselineRaw === 'number' ? baselineRaw : (typeof baselineRaw === 'string' && baselineRaw.trim() !== '' ? Number(baselineRaw) : NaN);
  if (Number.isFinite(baseline) && baseline >= scaleMin && baseline <= scaleMax) {
    return { scale: clamp(baseline), source: 'switchover-baseline', reason: 'switchover baseline without calibration samples' };
  }
  const unknown = Number.isFinite(t.unknownScale) ? t.unknownScale : 1.5;
  return { scale: clamp(unknown), source: 'unknown-default', reason: 'unknown machine without calibration samples' };
}
