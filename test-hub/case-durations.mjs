/**
 * 单用例实测耗时的跨批持久化（存在 Hub <dir>/case-durations.json，纯本地状态，不含任何用例标题或账号信息，只有匿名 caseHash 序号键）。
 * 供下一次提交动态视觉分片时按实测耗时做 LPT 均衡。
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

const FILE_NAME = 'case-durations.json';
const HASH_RE = /^[0-9a-f]{64}$/;
const MAX_KEYS = 20000;
const MAX_SAMPLES_PER_HASH = 15;
const MAX_MS = 900_000;

export function readCaseDurations(dir) {
  try {
    const raw = JSON.parse(readFileSync(join(dir, FILE_NAME), 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    let count = 0;
    for (const [hash, samples] of Object.entries(raw)) {
      if (!HASH_RE.test(hash) || !Array.isArray(samples)) continue;
      const clean = samples.filter((v) => Number.isFinite(v) && v > 0 && v <= MAX_MS).slice(-MAX_SAMPLES_PER_HASH);
      if (clean.length) { out[hash] = clean; if (++count >= MAX_KEYS) break; }
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * 某次动态视觉分片单元完成后，把 progress.caseDurations（[{i: 分片内第几条(1起), ms}]）映射回有序 caseHash 写入样本库。
 * visual 为 u.spec.visual（含 index 与 plan），file 为 u.spec.file。返回记录的样本数。
 */
export function recordCaseDurations(dir, file, visual, caseDurations) {
  if (!visual || !Array.isArray(caseDurations) || !caseDurations.length) return 0;
  const runner = visual.plan?.runners?.[file];
  const hashes = runner?.shards?.[visual.index];
  if (!Array.isArray(hashes) || !hashes.length) return 0;
  // 只有「本片每一条 case 各对应一条时长样本」完整 1:1 对齐时才写入；
  // 部分子集或整片聚合成单条测试（total=1）的聚合耗时绝不能错记到 hashes[0] 头上。
  if (caseDurations.length !== hashes.length) return 0;
  const seen = new Set();
  for (const item of caseDurations) {
    if (!Number.isSafeInteger(item?.i) || item.i < 1 || item.i > hashes.length || seen.has(item.i)) return 0;
    seen.add(item.i);
  }
  const current = readCaseDurations(dir);
  let written = 0;
  for (const item of caseDurations) {
    const index = item?.i;
    const ms = item?.ms;
    if (!Number.isSafeInteger(index) || index < 1 || index > hashes.length) continue;
    if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_MS) continue;
    const hash = hashes[index - 1];
    if (typeof hash !== 'string' || !HASH_RE.test(hash)) continue;
    const list = Array.isArray(current[hash]) ? current[hash] : [];
    current[hash] = [...list, Math.round(ms)].slice(-MAX_SAMPLES_PER_HASH);
    written++;
  }
  if (!written) return 0;
  // 控制文件规模：超出键数上限时只保留前 MAX_KEYS 个键（哈希顺序稳定）。
  const keys = Object.keys(current);
  const bounded = {};
  for (const key of keys.slice(0, MAX_KEYS)) bounded[key] = current[key];
  const target = join(dir, FILE_NAME);
  const tmp = join(dir, `.${FILE_NAME}.${randomBytes(4).toString('hex')}.tmp`);
  writeFileSync(tmp, JSON.stringify(bounded), 'utf8');
  renameSync(tmp, target);
  return written;
}
