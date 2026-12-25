/**
 * T28 / WF05：动态视觉分片的唯一工作单元定义。
 *
 * 一个动态视觉 e2e spec 选中了 case 并且清单给了分片时，按 case 选择的工作单元是
 *   { phase, file, runnerId, selectionKey, shardIndex, caseHashes }
 * —— 不是把 `file#shard` 当成文件路径交给 Playwright。普通 spec 仍然是文件粒度。
 * 本模块是纯函数，split / estimate / run-spec / runner / aggregate / distribute / evidence 共用同一条规则。
 */

export const SHARD_FIELDS = Object.freeze(['phase', 'file', 'runnerId', 'selectionKey', 'shardIndex', 'caseHashes']);

export function isShardRunner(runner) {
  return !!runner && runner.kind === 'e2e' && !runner.wholeFile && Number(runner.count) > 0
    && Array.isArray(runner.shards) && runner.shards.some((cases) => Array.isArray(cases) && cases.length > 0);
}

/**
 * 一个动态视觉 runner 的非空分片工作单元。runner 没有分片（老计划、wholeFile、普通文件）返回 null。
 * phaseId 默认 game-e2e；selectionKey 取 plan.dynamicVisual.selectionKey（没有就取 runner 自己的，再没有 null）。
 */
export function runnerShardUnits(runner, { phaseId = 'game-e2e', selectionKey = null } = {}) {
  if (!isShardRunner(runner)) return null;
  const key = selectionKey ?? runner.selectionKey ?? null;
  const units = [];
  runner.shards.forEach((cases, shardIndex) => {
    if (!Array.isArray(cases) || cases.length === 0) return;
    units.push({
      phase: phaseId,
      file: runner.file,
      runnerId: runner.file,
      selectionKey: key,
      shardIndex,
      caseHashes: [...cases],
    });
  });
  return units.length ? units : null;
}

/** 某一个 e2e 阶段文件的分片工作单元；不属于按分片跑的动态视觉文件时返回 null */
export function dynamicShardUnitsForFile(file, phase, dynamicVisual) {
  if (!dynamicVisual || dynamicVisual.stale) return null;
  if (phase?.kind !== 'e2e' || phase.id !== 'game-e2e') return null;
  const runner = (dynamicVisual.runners ?? []).find((entry) => entry.file === file && entry.kind === 'e2e' && !entry.wholeFile);
  if (!runner) return null;
  return runnerShardUnits(runner, { phaseId: phase.id, selectionKey: dynamicVisual.selectionKey ?? null });
}

/** 把工作单元 / 报告里的 shard 描述规范成固定字段（丢弃 weight 等调度内部字段） */
export function normalizeShardDescriptor(raw, phaseId = raw?.phase ?? 'game-e2e') {
  if (!raw || typeof raw !== 'object') throw new Error('shard descriptor must be an object');
  const shard = {
    phase: String(raw.phase ?? phaseId),
    file: String(raw.file ?? ''),
    runnerId: String(raw.runnerId ?? raw.file ?? ''),
    selectionKey: raw.selectionKey ?? null,
    shardIndex: Number(raw.shardIndex),
    caseHashes: Array.isArray(raw.caseHashes) ? raw.caseHashes.map(String) : [],
  };
  if (!shard.file) throw new Error('shard descriptor needs a file');
  if (!Number.isInteger(shard.shardIndex) || shard.shardIndex < 0) throw new Error(`shard ${shard.file}: shardIndex must be a non-negative integer`);
  if (!shard.caseHashes.length || shard.caseHashes.some((hash) => !/^[0-9a-f]{64}$/.test(hash))) throw new Error(`shard ${shard.file}#${shard.shardIndex}: caseHashes must be non-empty 64-hex SHA-256 values`);
  if (new Set(shard.caseHashes).size !== shard.caseHashes.length) throw new Error(`shard ${shard.file}#${shard.shardIndex}: caseHashes contains a duplicate`);
  return shard;
}

export const publicShardDescriptor = (shard) => {
  const normalized = normalizeShardDescriptor(shard);
  return {
    phase: normalized.phase,
    file: normalized.file,
    runnerId: normalized.runnerId,
    selectionKey: normalized.selectionKey,
    shardIndex: normalized.shardIndex,
    caseHashes: [...normalized.caseHashes],
  };
};

/** 工作单元的唯一键（同一份计划的同一分片只有一个键） */
export function shardUnitKey(shard) {
  const d = normalizeShardDescriptor(shard);
  return `${d.phase}::${d.file}::${d.selectionKey ?? ''}::${d.shardIndex}`;
}

/**
 * 一个阶段的工作单元拆分：
 * - 普通文件保持文件粒度（ordinaryFiles）；
 * - 动态视觉 e2e 文件拆成非空分片（shards）；
 * - phase.shards 显式给出时（--retry-failed 只重跑失效片）只认这些分片，files 里只留普通文件。
 */
export function phaseWorkUnits(phase, dynamicVisual, { explicitShards = null } = {}) {
  const files = Array.isArray(phase.files) ? phase.files : [];
  const ordinaryFiles = [];
  const shards = [];
  const seen = new Set();
  const shardFiles = new Set();
  const add = (raw) => {
    const descriptor = normalizeShardDescriptor(raw, phase.id);
    if (descriptor.phase !== phase.id) throw new Error(`shard ${descriptor.file}#${descriptor.shardIndex}: phase ${descriptor.phase} is not ${phase.id}`);
    const key = shardUnitKey(descriptor);
    if (seen.has(key)) throw new Error(`duplicate shard ${descriptor.file}#${descriptor.shardIndex}`);
    seen.add(key);
    shardFiles.add(descriptor.file);
    shards.push(descriptor);
  };
  const explicit = explicitShards ?? (Array.isArray(phase.shards) && phase.shards.length ? phase.shards : null);
  if (explicit) for (const raw of explicit) add(raw);
  for (const file of files) {
    if (shardFiles.has(file)) continue;
    const units = explicit ? null : dynamicShardUnitsForFile(file, phase, dynamicVisual);
    if (units && !explicit) {
      for (const unit of units) add(unit);
    } else if (!shardFiles.has(file)) {
      ordinaryFiles.push(file);
    }
  }
  return { ordinaryFiles, shards };
}

/**
 * 核对运行清单 / 报告里的分片是否属于这份计划、是否和清单的分片定义一致。
 * 返回问题说明（null = 合法）。
 */
export function validateShardAgainstPlan(plan, shard) {
  const dynamic = plan?.dynamicVisual;
  if (!dynamic || dynamic.stale) return `plan has no dynamic visual selection (shard ${shard?.file}#${shard?.shardIndex})`;
  let d;
  try {
    d = normalizeShardDescriptor(shard);
  } catch (error) {
    return error.message;
  }
  const runner = (dynamic.runners ?? []).find((entry) => entry.file === d.file && entry.kind === 'e2e' && !entry.wholeFile);
  if (!runner) return `shard file ${d.file} is not a case-selected dynamic visual runner in this plan`;
  if (!Array.isArray(runner.shards) || !runner.shards.length) return `dynamic visual runner ${d.file} has no shard list in this plan`;
  const expectedKey = dynamic.selectionKey ?? runner.selectionKey ?? null;
  if ((d.selectionKey ?? null) !== (expectedKey ?? null)) return `shard ${d.file}#${d.shardIndex}: selectionKey does not match this plan`;
  if (d.runnerId !== d.file) return `shard ${d.file}#${d.shardIndex}: runnerId ${d.runnerId} does not match its file`;
  if (!Number.isInteger(d.shardIndex) || d.shardIndex < 0 || d.shardIndex >= runner.shards.length) return `shard ${d.file}#${d.shardIndex}: shard index is outside 0..${runner.shards.length - 1}`;
  const expected = runner.shards[d.shardIndex];
  if (!Array.isArray(expected) || !expected.length) return `shard ${d.file}#${d.shardIndex}: shard is empty in this plan`;
  if (JSON.stringify(d.caseHashes) !== JSON.stringify(expected)) return `shard ${d.file}#${d.shardIndex}: caseHashes do not match this plan`;
  return null;
}

/** 这份计划里某个 e2e 阶段应该跑的全部分片（按计划 runner 顺序、分片顺序） */
export function expectedPhaseShards(phase, dynamicVisual) {
  if (!Array.isArray(phase?.files)) return [];
  const out = [];
  for (const file of phase.files) {
    const units = dynamicShardUnitsForFile(file, phase, dynamicVisual);
    if (units) out.push(...units);
  }
  return out;
}

/** 一个动态视觉 runner 的全部分片 caseHash 并集核对：并集 = 计划且没有重复 */
export function shardCaseCoverage(runner, units) {
  const problems = [];
  const planned = Array.isArray(runner?.cases) ? runner.cases : [];
  const flat = [];
  for (const unit of units ?? []) {
    if (unit.file !== runner.file) problems.push(`shard ${unit.file}#${unit.shardIndex} belongs to another runner`);
    for (const hash of unit.caseHashes ?? []) flat.push(hash);
  }
  const seen = new Set();
  for (const hash of flat) {
    if (seen.has(hash)) problems.push(`case ${hash} appears in more than one shard run`);
    seen.add(hash);
  }
  for (const hash of planned) if (!seen.has(hash)) problems.push(`planned case ${hash} was not run by any shard`);
  for (const hash of flat) if (!planned.includes(hash)) problems.push(`case ${hash} is not in the planned selection`);
  return problems;
}

/** 按分片的耗时 / 成本键（estimate + split 共用；不是给 Playwright 的文件名） */
export function shardCostKey(phaseId, file, shardIndex) {
  return `${phaseId}::${file}#shard=${shardIndex}`;
}
