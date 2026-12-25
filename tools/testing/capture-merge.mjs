/**
 * 动态视觉采集合并带重试的那一层（合并在 game-client/tests/dynamic-visual/report/merge-captures.mjs 的 mergeCaptures）。
 *
 * mergeCaptures 把每个新 case 先拷进目标目录下的临时目录（.<case>.<uuid>.tmp）再 rename 成正式目录。Windows 上这个 rename
 * 会偶发 EPERM：刚写完几十上百个文件，杀毒 / 搜索索引还握着其中某个的句柄。2026-12-18 第四轮三机验证，本机 13 个工作单元
 * 全过，收尾合并 home.dynamic-visual-pets 时撞上一次：整个端到端阶段因此 blocked，本机的结果不进合成报告、本机也不再接单元。
 *
 * 这里做三件事：只对「rename 被占着」这一类错误重试，别的原因（同一个 case 出现在两片里、产物哈希不对……）照旧立刻失败；
 * 失败以后清掉目标目录里留下的 .tmp 目录（mergeCaptures 回滚时只删已经 rename 进去的，正在写的那个留在原地，后面的扫描会把它
 * 当成一个坏掉的 spec）；等待可以注入，自测不用真等。合并在这里重试不改采集的任何内容：每一次都是从目标目录合并以前的状态重来。
 *
 * 草稿由测试工具链会话写在任务临时目录里（2026-12-18），验收 Agent 在它交接以后并入 runner.mjs / visual-pull.mjs 的调用处。
 * 不改 merge-captures.mjs：它在端到端结果的输入摘要里，改了已有的通过结果都不能复用。
 */
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/** 目标目录里合并到一半留下的临时目录（mergeCaptures 起的名字） */
export const isMergeTemp = (name) => name.startsWith('.') && name.endsWith('.tmp');
const TRANSIENT = new Set(['EPERM', 'EBUSY', 'ENOTEMPTY']);
const isHeldRename = (error) => TRANSIENT.has(error?.code) && /rename/i.test(String(error?.message ?? ''));

/** 清掉目标目录里的 .tmp 目录，返回清掉的名字。别的目录和文件不动；删不掉的留着，原因会随下一次失败一起报出来 */
export function clearMergeTemps(targetDir) {
  const removed = [];
  let names;
  try {
    names = readdirSync(targetDir);
  } catch {
    return removed; // 目标目录还不存在：没什么可清
  }
  for (const name of names) {
    if (!isMergeTemp(name)) continue;
    try {
      rmSync(join(targetDir, name), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      removed.push(name);
    } catch {
      // 尽力而为
    }
  }
  return removed;
}

/**
 * merge(targetDir, sourceDirs) 是同步的 mergeCaptures。rename 被占着时等一会儿再来，最多 attempts 次（一次比一次等得久）。
 * attempts 给 1 就是不重试。
 */
export async function mergeCaptureWithRetry(merge, targetDir, sourceDirs, { attempts = 8, delayMs = 400, wait = (ms) => new Promise((done) => setTimeout(done, ms)) } = {}) {
  if (!Number.isInteger(attempts) || attempts < 1) throw new Error('attempts must be a positive integer');
  for (let attempt = 1; ; attempt++) {
    try {
      return merge(targetDir, sourceDirs);
    } catch (error) {
      clearMergeTemps(targetDir);
      if (!isHeldRename(error) || attempt >= attempts) throw error;
      await wait(delayMs * attempt);
    }
  }
}

const countDuplicates = (list) => {
  const seen = new Set();
  const duplicates = [];
  for (const hash of list) if (seen.has(hash)) { if (!duplicates.includes(hash)) duplicates.push(hash); } else seen.add(hash);
  return duplicates;
};

/**
 * 71 号 T-07 / A-13：一个分片（或一份采集）实际拿到的 case 必须与计划严格集合相等。
 * captured 按数组计重（同一 hash 出现 >1 次记入 duplicates）；extra = captured 里不在计划中的；missing = 计划里有而 captured 没有的；
 * plannedCaseHashes 自身有重复记入 plannedDuplicates。ok 当且仅当 missing / extra / duplicates / plannedDuplicates 全空。
 */
export function validateCaseSet({ plannedCaseHashes = [], capturedCaseHashes = [], shardKey = '' } = {}) {
  const planned = Array.isArray(plannedCaseHashes) ? plannedCaseHashes.map(String) : [];
  const captured = Array.isArray(capturedCaseHashes) ? capturedCaseHashes.map(String) : [];
  const plannedSet = new Set(planned);
  const capturedSet = new Set(captured);
  const missing = planned.filter((hash) => !capturedSet.has(hash));
  const extra = captured.filter((hash) => !plannedSet.has(hash));
  const duplicates = countDuplicates(captured);
  const plannedDuplicates = countDuplicates(planned);
  return { ok: missing.length === 0 && extra.length === 0 && duplicates.length === 0 && plannedDuplicates.length === 0, missing, extra, duplicates, plannedDuplicates, shardKey };
}

const shardKeyOf = (shard) => `${shard?.phase ?? ''}::${shard?.file ?? ''}#${shard?.shardIndex ?? ''}`;
const fileShardKeyOf = (shard) => `${shard?.file ?? ''}#${shard?.shardIndex ?? ''}`;

/**
 * 71 号 T-07 / A-13：每个计划非空分片的 caseHash 并集 = 各分片实际捕获的并集，交集为空，每片恰好一次；漏片、漏帧、重复、多 case 都列 problems。
 * planShards：计划分片描述 [{ phase, file, shardIndex, caseHashes }]（shards.mjs 的工作单元）；
 * capturedShardEntries：各分片实际捕获 [{ phase?, file, shardIndex, caseHashes }]（没给 phase 的按 file#shardIndex 对回计划；同一片被两次运行各报一次时两条都算，按「恰好一次」报重复）。
 * 返回 { ok, problems: [string], missing: [hash], extra: [hash], duplicates: [hash], plannedShards, capturedShards }。
 */
export function assertPlanCaseUnion(planShards = [], capturedShardEntries = []) {
  const problems = [];
  const plannedBy = new Map();
  const plannedByFileKey = new Map();
  for (const shard of Array.isArray(planShards) ? planShards : []) {
    const key = shardKeyOf(shard);
    if (plannedBy.has(key)) problems.push(`plan lists shard ${key} more than once`);
    else plannedBy.set(key, shard);
    if (!plannedByFileKey.has(fileShardKeyOf(shard))) plannedByFileKey.set(fileShardKeyOf(shard), key);
    const own = countDuplicates(shard.caseHashes ?? []);
    for (const hash of own) problems.push(`planned shard ${key} lists case ${hash} twice`);
  }
  const plannedCaseShard = new Map();
  for (const [key, shard] of plannedBy) {
    for (const hash of shard.caseHashes ?? []) {
      if (plannedCaseShard.has(hash)) problems.push(`planned case ${hash} appears in both shard ${plannedCaseShard.get(hash)} and shard ${key}`);
      else plannedCaseShard.set(hash, key);
    }
  }
  const capturedBy = new Map();
  for (const entry of Array.isArray(capturedShardEntries) ? capturedShardEntries : []) {
    const key = entry.phase === undefined ? (plannedByFileKey.get(fileShardKeyOf(entry)) ?? shardKeyOf(entry)) : shardKeyOf(entry);
    if (!capturedBy.has(key)) capturedBy.set(key, []);
    capturedBy.get(key).push(entry);
  }
  for (const [key, entries] of capturedBy) {
    if (!plannedBy.has(key)) problems.push(`captured shard ${key} is not part of the plan`);
    if (entries.length > 1) problems.push(`shard ${key} was captured by ${entries.length} runs`);
  }
  const missing = [];
  const extra = [];
  const duplicates = [];
  const capturedCaseShard = new Map();
  for (const [key, shard] of plannedBy) {
    const entries = capturedBy.get(key) ?? [];
    if (!entries.length) { problems.push(`shard ${key} was not captured`); for (const hash of shard.caseHashes ?? []) missing.push(hash); continue; }
    const planned = new Set(shard.caseHashes ?? []);
    const seen = new Set();
    for (const entry of entries) {
      const hashes = entry.caseHashes ?? [];
      for (const hash of countDuplicates(hashes)) { problems.push(`case ${hash} was captured twice in shard ${key}`); duplicates.push(hash); }
      for (const hash of hashes) {
        if (!planned.has(hash)) { problems.push(`case ${hash} captured in shard ${key} is not planned`); extra.push(hash); }
        if (capturedCaseShard.has(hash) && capturedCaseShard.get(hash) !== key) { problems.push(`case ${hash} was captured by both shard ${capturedCaseShard.get(hash)} and shard ${key}`); duplicates.push(hash); }
        else capturedCaseShard.set(hash, key);
        seen.add(hash);
      }
    }
    for (const hash of planned) if (!seen.has(hash)) { problems.push(`case ${hash} in shard ${key} was not captured (missing frame)`); missing.push(hash); }
  }
  return {
    ok: problems.length === 0, problems, missing: [...new Set(missing)], extra: [...new Set(extra)], duplicates: [...new Set(duplicates)],
    plannedShards: plannedBy.size, capturedShards: capturedBy.size,
  };
}
