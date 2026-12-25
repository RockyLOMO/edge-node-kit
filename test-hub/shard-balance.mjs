/**
 * 动态视觉分片 LPT（Longest Processing Time first）均衡（纯函数、确定性）。
 * 只重排「同一批计划内部」哪些 caseHash 放进哪个分片槽位，不增减用例、不改变 shardCount；
 * 已提交批次不会重排（只在 splitVisualItems 规划新批次时调用）。
 */
export function balanceShards(hashes, shardCount, weights = {}) {
  if (!Array.isArray(hashes)) throw new TypeError('hashes must be an array');
  if (!Number.isSafeInteger(shardCount) || shardCount < 1) throw new TypeError('shardCount must be a positive integer');
  const buckets = Array.from({ length: shardCount }, () => []);
  if (!hashes.length) return buckets;
  const sums = Array.from({ length: shardCount }, () => 0);
  const weightOf = (hash) => {
    const w = weights && typeof weights === 'object' ? weights[hash] : undefined;
    return Number.isFinite(w) && w > 0 ? w : 1;
  };
  const sorted = hashes.map((hash, order) => ({ hash, order, w: weightOf(hash) }))
    .sort((a, b) => (b.w - a.w) || (a.order - b.order));
  for (const item of sorted) {
    let best = 0;
    for (let b = 1; b < shardCount; b++) {
      if (sums[b] < sums[best]) best = b;
    }
    buckets[best].push(item.hash);
    sums[best] += item.w;
  }
  return buckets;
}

/** 统计一组非负耗时样本的中位数（无样本返回 undefined）。 */
export function medianOf(values) {
  const list = (Array.isArray(values) ? values : []).filter((v) => Number.isFinite(v) && v > 0).slice().sort((a, b) => a - b);
  if (!list.length) return undefined;
  const mid = list.length >> 1;
  return list.length % 2 ? list[mid] : (list[mid - 1] + list[mid]) / 2;
}

/**
 * 把「caseHash -> 最近若干次耗时样本」转成无量纲相对权重：以所有样本中位数的中位数为基准（=1），
 * 使无历史样本的 hash（balanceShards 默认权重 1）与有样本的 hash 处于同一量纲，
 * 避免「样本是毫秒十几万、无样本是 1」导致 LPT 把未采样用例全塞进同一个桶。
 */
export function weightsFromDurations(durations) {
  const medians = [];
  const raw = new Map();
  if (!durations || typeof durations !== 'object') return {};
  for (const [hash, samples] of Object.entries(durations)) {
    const median = medianOf(samples);
    if (median !== undefined) { raw.set(hash, median); medians.push(median); }
  }
  const baseline = medianOf(medians);
  if (!baseline) return {};
  const weights = {};
  for (const [hash, median] of raw) {
    const ratio = Math.min(5, Math.max(0.2, median / baseline));
    weights[hash] = Math.round(ratio * 1000) / 1000;
  }
  return weights;
}
