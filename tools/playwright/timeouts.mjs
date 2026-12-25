/**
 * 45 号 §3：技术等待的分类预算与机器倍率（纯函数，Node 工具与 Playwright 共用，不读文件、不读时钟）。
 *
 * - base 是未缩放的值；actual = min(cap, ceil(base × scale))。cap 是该类别的硬上限。
 * - 倍率只放大「等技术结果」的上限，不改产品时钟、业务时限、动画时长和断言内容。
 * - 显式 base 也只缩放一次：不要把已经缩放过的毫秒数再传进来。
 * - 一次运行开始时算一次倍率（readTimeoutScale / resolveScale），之后每个等待都用同一个值，不逐次重新估算。
 */

export const TIMEOUT_POLICY_VERSION = '45-classified-v1';
export const SCALE_MIN = 1;
export const SCALE_MAX = 4;

/** 分类预算表（毫秒）。实施默认值见 45 号 §3.2；改这里等于改全仓的技术等待上限。 */
export const TIMEOUT_KINDS = Object.freeze({
  UI_READY: { base: 10_000, cap: 40_000 },
  ACTION: { base: 15_000, cap: 60_000 },
  NAVIGATION: { base: 30_000, cap: 120_000 },
  ACTOR_ARRIVED: { base: 30_000, cap: 120_000 },
  SAVE_LOCAL: { base: 30_000, cap: 120_000 },
  SAVE_CLOUD: { base: 90_000, cap: 360_000 },
  RESOURCE_READY: { base: 600_000, cap: 1_200_000 },
  START_GATE: { base: 420_000, cap: 1_200_000 },
  SERVICE_READY: { base: 30_000, cap: 120_000 },
  CONTROL_CHANNEL: { base: 20_000, cap: 80_000 },
  TEST_TOTAL: { base: 240_000, cap: 3_600_000 },
  UNIT_TOTAL: { base: 5_000, cap: 120_000 },
  PROBE_REQUEST: { base: 2_000, cap: 8_000 },
});

export const SCALE_SOURCES = Object.freeze(['default', 'explicit', 'machine-default', 'history']);

/** 校验一个倍率：必须是 [1, 4] 里的有限数字，否则抛带清楚原因的配置错误（不静默吞错、不悄悄退回 1）。 */
export function parseScale(value, label = '等待倍率') {
  const text = typeof value === 'number' ? value : String(value ?? '').trim();
  const number = typeof text === 'number' ? text : text === '' ? Number.NaN : Number(text);
  if (!Number.isFinite(number) || number < SCALE_MIN || number > SCALE_MAX) {
    throw new Error(`${label}必须是 ${SCALE_MIN}–${SCALE_MAX} 之间的有限数字，收到 ${JSON.stringify(value)}`);
  }
  return number;
}

/**
 * Playwright / 测试进程里读倍率：环境变量 E2E_TIMEOUT_SCALE。
 * 分发工具会把它设成「显式 > 历史校准 > 机器默认」算出来的值，并用 E2E_TIMEOUT_SCALE_SOURCE 记下来源；
 * 直接跑 Playwright 时不设就是 1.0（source: default）。
 */
export function readTimeoutScale(env = process.env) {
  const raw = env.E2E_TIMEOUT_SCALE;
  if (raw === undefined || raw === '') return { scale: 1, source: 'default' };
  const source = SCALE_SOURCES.includes(env.E2E_TIMEOUT_SCALE_SOURCE) ? env.E2E_TIMEOUT_SCALE_SOURCE : 'explicit';
  return { scale: parseScale(raw, 'E2E_TIMEOUT_SCALE '), source };
}

/**
 * 分发工具用：显式环境变量 > 历史校准 > 机器清单里的默认值 > 1.0。
 * 固定值是兜底（45 号 §4.2）：历史样本够了才由调用方传 history，不够就不传、沿机器默认值。
 */
export function resolveScale({ explicit, history, machineDefault } = {}) {
  const given = (value) => value !== undefined && value !== null && value !== '';
  if (given(explicit)) return { scale: parseScale(explicit, 'E2E_TIMEOUT_SCALE '), source: 'explicit' };
  if (given(history)) return { scale: parseScale(history, '历史校准倍率'), source: 'history' };
  if (given(machineDefault)) return { scale: parseScale(machineDefault, 'machine.json 的 timeoutScale '), source: 'machine-default' };
  return { scale: 1, source: 'default' };
}

/** 历史校准的默认门槛（45 号 §4.2） */
export const CALIBRATION = Object.freeze({ minSamples: 3, minFiles: 3, minFileMs: 1000, margin: 1.2, step: 0.25, maxChange: 0.5 });

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length ? (sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2) : Number.NaN;
}

/**
 * 用两边各自的历史样本估「目标机相对参考机」的等待倍率（纯函数，45 号 §4.2）。
 * reference / target：[{ file, ms }]，由调用方先筛成同一模式、同一套 fixture / 依赖的可比样本。
 *
 * 同一个文件两边各至少 minSamples 条才比；两边中位耗时有一边不到 minFileMs 的不比（计时噪声大）。
 * 可比的文件不足 minFiles 个就给不出倍率（scale: null），调用方沿机器固定值。
 * raw = 中位比值 × margin；倍率向上取到 0.25，夹到 [1, 4]；有上一轮的历史倍率（previous）时一轮最多变 maxChange。
 * 失败的样本不该进来，所以失败不会自动把倍率抬高；倍率只放大技术等待的上限，不改断言。
 */
export function calibrateScale({ reference = [], target = [], previous, limits = {} } = {}) {
  const { minSamples, minFiles, minFileMs, margin, step, maxChange } = { ...CALIBRATION, ...limits };
  const byFile = (samples) => {
    const map = new Map();
    for (const sample of samples) {
      if (!Number.isFinite(sample?.ms) || sample.ms <= 0 || !sample.file) continue;
      if (!map.has(sample.file)) map.set(sample.file, []);
      map.get(sample.file).push(sample.ms);
    }
    return map;
  };
  const mine = byFile(reference);
  const theirs = byFile(target);
  const files = [];
  for (const [file, referenceMs] of mine) {
    const targetMs = theirs.get(file);
    if (!targetMs || referenceMs.length < minSamples || targetMs.length < minSamples) continue;
    const referenceMedian = median(referenceMs);
    const targetMedian = median(targetMs);
    if (referenceMedian < minFileMs || targetMedian < minFileMs) continue;
    files.push({ file, referenceMs: referenceMedian, targetMs: targetMedian, ratio: targetMedian / referenceMedian });
  }
  const summary = { files, referenceSamples: mine.size, targetSamples: theirs.size };
  if (files.length < minFiles) {
    return { scale: null, reason: files.length ? `comparable files ${files.length} < ${minFiles}` : 'no comparable file', ...summary };
  }
  const raw = median(files.map((entry) => entry.ratio)) * margin;
  const unrounded = Math.ceil(raw / step - 1e-9) * step;
  let scale = Math.min(SCALE_MAX, Math.max(SCALE_MIN, unrounded));
  let limitedBy = unrounded > SCALE_MAX || unrounded < SCALE_MIN ? 'range' : null;
  if (Number.isFinite(previous)) {
    previous = parseScale(previous, '上一轮的历史倍率');
    const bounded = Math.min(previous + maxChange, Math.max(previous - maxChange, scale));
    if (bounded !== scale) limitedBy = 'step';
    scale = bounded;
  }
  // 0.25 的倍数：去掉二进制小数的尾巴
  scale = Math.round(scale * 100) / 100;
  return { scale, raw, medianRatio: raw / margin, previous: Number.isFinite(previous) ? previous : null, limitedBy, ...summary };
}

/** 某个类别的实际等待上限（毫秒）。base 不传就用表里的默认值。 */
export function timeoutFor(kind, { scale = 1, base } = {}) {
  const entry = TIMEOUT_KINDS[kind];
  if (!entry) throw new Error(`未知的等待类别：${JSON.stringify(kind)}`);
  const unscaled = base ?? entry.base;
  if (typeof unscaled !== 'number' || !Number.isFinite(unscaled) || unscaled <= 0) {
    throw new Error(`${kind} 的 base 必须是正数（未缩放的毫秒数），收到 ${JSON.stringify(base)}`);
  }
  return Math.min(entry.cap, Math.ceil(unscaled * parseScale(scale, `${kind} 的倍率`)));
}

/** 报告里记下这一轮每个类别实际用的上限（base / cap / actual） */
export function describeBudgets(scale = 1) {
  const checked = parseScale(scale);
  return Object.entries(TIMEOUT_KINDS).map(([kind, { base, cap }]) => ({
    kind, base, cap, actual: timeoutFor(kind, { scale: checked }),
  }));
}
