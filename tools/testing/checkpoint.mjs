import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { owner } from '../agent/state.mjs';
import { FAILED_TEST, UNEXPECTED_SKIP, environmentMismatches, mergeReports } from './aggregate.mjs';
import { collectDynamicCaptures, writeReport } from './evidence.mjs';
import { sameFile } from './regression-evidence.mjs';

/** 带版本的结果：epoch 高者优先，同 epoch 看 attempt；相等即重复事件（重复 done 只结算一次），更低的迟到写不覆盖 */
function isNewerVersion(incoming, recorded) {
  const epoch = Number.isFinite(incoming?.epoch) ? incoming.epoch : 1;
  const attempt = Number.isFinite(incoming?.attempt) ? incoming.attempt : 1;
  const recEpoch = Number.isFinite(recorded?.epoch) ? recorded.epoch : 1;
  const recAttempt = Number.isFinite(recorded?.attempt) ? recorded.attempt : 1;
  return epoch > recEpoch || (epoch === recEpoch && attempt > recAttempt);
}

const versionOf = (incoming) => ({
  epoch: Number.isFinite(incoming?.epoch) ? incoming.epoch : null,
  attempt: Number.isFinite(incoming?.attempt) ? incoming.attempt : null,
});

const fileOf = (test, files) => (Array.isArray(files) ? files : []).find((file) => sameFile(test.file ?? String(test.id ?? '').split(' > ')[0], file));

/**
 * 71 号 T-07：合并前把一份 part 报告里已被更高代次 / 更高 attempt 取代的单元结果去掉（§3.3：旧结果晚到只进审计）。
 * acceptedEpoch / acceptedAttempt：Map<unitKey, 数值>，unitKey 依次尝试 unit.key / unit.unitKey / unit.unitId / unitIdentity 形式
 * （file:<phase>:<file>、shard:<phase>:<file>#<index>）。没给这两个 Map 时原样返回。
 * 返回 { report, dropped: [{ phase, unit, kind, epoch, attempt, status }] }；一个阶段在这份 part 里的单元全是旧的就不再报这个阶段，
 * 整份 part 什么都不剩时 report 为 null。
 */
export function dropStaleUnitResults(report, { acceptedEpoch = null, acceptedAttempt = null } = {}) {
  if (!report || !Array.isArray(report.phases)) return { report, dropped: [] };
  const epochMap = acceptedEpoch instanceof Map ? acceptedEpoch : null;
  const attemptMap = acceptedAttempt instanceof Map ? acceptedAttempt : null;
  if (!epochMap && !attemptMap) return { report, dropped: [] };
  const lookup = (map, keys) => {
    if (!map) return null;
    for (const key of keys) {
      if (key === undefined || key === null || !map.has(key)) continue;
      const value = map.get(key);
      if (Number.isFinite(value)) return value;
    }
    return null;
  };
  const stale = (keys, epoch, attempt) => {
    const accEpoch = lookup(epochMap, keys);
    const accAttempt = lookup(attemptMap, keys);
    const e = Number.isFinite(epoch) ? epoch : null;
    const a = Number.isFinite(attempt) ? attempt : null;
    if (accEpoch !== null && e !== null && e < accEpoch) return true;
    if (accAttempt !== null && a !== null && (accEpoch === null || e === null || e === accEpoch) && a < accAttempt) return true;
    return false;
  };
  const dropped = [];
  const phases = [];
  let changed = false;
  for (const phase of report.phases) {
    const dropFiles = new Set();
    const dropShards = new Set();
    const shardFiles = new Set((phase.shards ?? []).map((shard) => shard.file));
    const consider = (keys, kind, label, version) => {
      if (!stale(keys, version.epoch, version.attempt)) return;
      (kind === 'shard' ? dropShards : dropFiles).add(label);
      dropped.push({ phase: phase.id, unit: keys[0] ?? null, kind, label, epoch: Number.isFinite(version.epoch) ? version.epoch : null, attempt: Number.isFinite(version.attempt) ? version.attempt : null, status: version.status ?? null });
    };
    for (const unit of phase.units ?? []) {
      const shard = unit.shard;
      const version = { epoch: unit.epoch, attempt: unit.attempt, status: unit.status };
      if (shard) consider([unit.key, unit.unitKey, unit.unitId, `shard:${phase.id}:${shard.file}#${shard.shardIndex}`], 'shard', `${shard.file}#${shard.shardIndex}`, version);
      else for (const file of unit.files ?? []) consider([unit.key, unit.unitKey, unit.unitId, `file:${phase.id}:${file}`], 'file', file, version);
    }
    for (const shard of phase.shards ?? []) {
      if (Number.isFinite(shard.epoch) || Number.isFinite(shard.attempt)) consider([shard.key, `shard:${phase.id}:${shard.file}#${shard.shardIndex}`], 'shard', `${shard.file}#${shard.shardIndex}`, { epoch: shard.epoch, attempt: shard.attempt, status: shard.status });
    }
    for (const batch of phase.batches ?? []) {
      if (!(Number.isFinite(batch.epoch) || Number.isFinite(batch.attempt))) continue;
      for (const file of batch.files ?? []) consider([batch.key, `file:${phase.id}:${file}`], 'file', file, { epoch: batch.epoch, attempt: batch.attempt, status: batch.status });
    }
    if (!dropFiles.size && !dropShards.size) { phases.push(phase); continue; }
    // 与 dedupeParts 同一口径：只删这个单元（文件 / 分片 / 它的用例 / 它的批次），结论按剩下的单元重算
    const shards = (phase.shards ?? []).filter((shard) => !dropShards.has(shard.file + '#' + shard.shardIndex));
    const files = (phase.files ?? []).filter((file) => !dropFiles.has(file) && (!shardFiles.has(file) || shards.some((shard) => shard.file === file)));
    if ((phase.files ?? []).length && !files.length && !shards.length) { changed = true; continue; }
    const tests = (phase.tests ?? []).filter((test) => (test.shardIndex !== undefined
      ? !dropShards.has((test.shardFile ?? fileOf(test, phase.files) ?? '') + '#' + test.shardIndex)
      : !dropFiles.has(fileOf(test, phase.files))));
    const batches = (phase.batches ?? []).filter((batch) => !(batch.files ?? []).every((file) => dropFiles.has(file)));
    const units = (phase.units ?? []).filter((unit) => (unit.kind === 'shard'
      ? !dropShards.has(unit.shard.file + '#' + unit.shard.shardIndex)
      : !(unit.files ?? []).every((file) => dropFiles.has(file))));
    const left = [...batches, ...shards, ...(batches.length || shards.length ? [] : units.filter((unit) => unit.kind === 'batch'))];
    const carried = phase.code === 2 && !left.some((entry) => entry.code === 2) && !!phase.error && !left.some((entry) => entry.error === phase.error);
    const failing = left.some((entry) => entry.code === 2 || entry.status === 'blocked') ? 2
      : left.some((entry) => (entry.code ?? (entry.status === 'passed' ? 0 : 1)) !== 0) ? 1 : 0;
    const code = carried || failing === 2 ? 2 : failing === 1 || tests.some((test) => FAILED_TEST.has(test.status)) ? 1 : 0;
    const errors = [...new Set([...left.flatMap((entry) => (entry.error ? [entry.error] : [])), ...(carried ? [phase.error] : [])])];
    const { category, batches: _batches, shards: _shards, units: _units, ...rest } = phase;
    changed = true;
    phases.push({
      ...rest, files, tests, ...(batches.length ? { batches } : {}), ...(shards.length ? { shards } : {}), ...(units.length ? { units } : {}),
      ...(code !== 0 && category !== undefined ? { category } : {}),
      code, status: code === 0 ? 'passed' : 'failed', error: errors.length ? errors.join('；') : undefined,
      unexpectedSkips: tests.filter((test) => UNEXPECTED_SKIP.has(test.status)).length,
      durationMs: left.length ? left.reduce((sum, entry) => sum + (entry.durationMs ?? 0), 0) : phase.durationMs,
      staleUnitsDropped: dropped.filter((entry) => entry.phase === phase.id).length,
    });
  }
  return { report: !changed ? report : (phases.length ? { ...report, phases } : null), dropped };
}

/**
 * 单机 runner 的续跑检查点。71 号 T-07 起第 3 个参数可带 attempt / epoch：同一 unit 已记录更高 epoch 或更高 attempt 的结果时，
 * 旧 epoch / 旧 attempt 的迟到写不覆盖（返回 { applied: false }），相等版本按重复 done 事件忽略；不带版本的写入保持原来的「后写覆盖」行为。
 * 返回 { applied, key, epoch?, attempt?, reason? }。
 */
export function verificationCheckpoint(runDir, report, inform) {
  const path = join(runDir, 'checkpoint.json');
  const holder = owner();
  const units = new Map();
  const versions = new Map(); // key -> { epoch, attempt }，只记带版本的写入
  const captures = new Map();
  let invalid = false;
  return (phase, outcome, { unit, artifactsRoot, drift, attempt = null, epoch = null } = {}) => {
    if (report.diagnostic || invalid || outcome.code !== 0 || outcome.status !== 'passed' || outcome.unexpectedSkips) return { applied: false, reason: 'not-a-pass' };
    try {
      if (drift?.()) {
        invalid = true;
        writeReport(path, { checkpoint: true, status: 'stale', runId: report.runId });
        return { applied: false, reason: 'stale' };
      }
      const key = unit?.key ?? phase.id;
      const shard = unit?.shard;
      const incoming = { epoch: epoch ?? unit?.epoch ?? null, attempt: attempt ?? unit?.attempt ?? null };
      const versioned = incoming.epoch !== null || incoming.attempt !== null;
      const recorded = versions.get(key);
      if (versioned && recorded && !isNewerVersion(incoming, recorded)) {
        return { applied: false, reason: isNewerVersion(recorded, incoming) ? 'stale-epoch-or-attempt' : 'duplicate-attempt', key, recorded, incoming: versionOf(incoming) };
      }
      if (!unit) {
        for (const [before, entry] of units) if (entry.id === phase.id) { units.delete(before); versions.delete(before); }
      }
      const stamp = versioned ? { key, epoch: incoming.epoch ?? 1, attempt: incoming.attempt ?? 1 } : {};
      units.set(key, { ...outcome, id: phase.id, ...stamp,
        ...(shard ? { shards: [{ ...shard, status: 'passed', code: 0, ...stamp }] } : {}),
      });
      if (versioned) versions.set(key, { epoch: incoming.epoch ?? 1, attempt: incoming.attempt ?? 1 });
      for (const spec of collectDynamicCaptures(artifactsRoot, { light: true })) captures.set(spec.dir, {
        ...spec,
        ...(shard ? { partialReuse: true, shardIndexes: [shard.shardIndex] } : {}),
      });
      const phases = new Map();
      for (const entry of units.values()) {
        const prior = phases.get(entry.id);
        const merged = prior ? { ...prior, tests: [...prior.tests, ...entry.tests],
          files: [...new Set([...(prior.files ?? []), ...(entry.files ?? [])])],
          shards: [...(prior.shards ?? []), ...(entry.shards ?? [])],
        } : { ...entry };
        // 阶段级 epoch / attempt 只在阶段只有一个带版本的单元时保留；多个单元合成一个阶段时只留各单元自己的版本（unitVersions）
        const versions = [...(prior?.unitVersions ?? []), ...(entry.epoch !== undefined ? [{ key: entry.key, epoch: entry.epoch, attempt: entry.attempt ?? 1 }] : [])];
        if (versions.length) merged.unitVersions = versions;
        if (prior !== undefined) { delete merged.epoch; delete merged.attempt; }
        phases.set(entry.id, merged);
      }
      const { schemaVersion, runId, key: evidence, context, plan, inputs, startedAt } = report;
      writeReport(path, {
        schemaVersion, runId, key: evidence, context, plan, inputs, startedAt,
        finishedAt: new Date().toISOString(), status: 'blocked', exitCode: 2, checkpoint: true,
        owner: holder, phases: [...phases.values()], dynamicVisual: { specs: [...captures.values()] },
      });
      return { applied: true, key, ...(versioned ? versionOf(incoming) : {}) };
    } catch (error) {
      inform('Verification checkpoint unavailable: ' + error.message);
      return { applied: false, reason: 'error', error: error.message };
    }
  };
}

/**
 * 多机分发的检查点。71 号 T-07 新增可选 acceptedEpoch / acceptedAttempt（Map<unitKey, 数值>）：每份 part 合并前先去掉被更高代次
 * 取代的单元结果（dropStaleUnitResults），同一 [machine, runId] 的 part 若 report.epoch 比已记录的低则整份忽略。没传新参数时行为不变。
 * 返回 { applied, machine?, reason?, droppedStaleUnits? }。
 */
export function distributedCheckpoint({ runDir, runId, plan, context, inputs, startedAt, diagnostic, moved, inform, acceptedEpoch = null, acceptedAttempt = null }) {
  const path = join(runDir, 'checkpoint.json');
  const holder = owner();
  const parts = new Map();
  let invalid = false;
  return (machine, report) => {
    if (diagnostic || invalid || !inputs || !report?.runId || !report.context || !Array.isArray(report.phases) ||
        report.status === 'stale' || report.plan?.workspaceFingerprint !== plan.workspaceFingerprint ||
        environmentMismatches([{ machine: 'coordinator', report: { context } }, { machine, report }]).length) return { applied: false, reason: 'not-applicable', machine };
    try {
      mkdirSync(runDir, { recursive: true });
      if (moved()) {
        invalid = true;
        writeReport(path, { checkpoint: true, status: 'stale', runId });
        return { applied: false, reason: 'stale', machine };
      }
      const key = JSON.stringify([machine, report.runId]);
      const recorded = parts.get(key);
      if (recorded && Number.isFinite(report.epoch) && Number.isFinite(recorded.report?.epoch) && report.epoch < recorded.report.epoch) {
        return { applied: false, reason: 'stale-part-epoch', machine, epoch: report.epoch, recordedEpoch: recorded.report.epoch };
      }
      const { report: filtered, dropped } = dropStaleUnitResults(report, { acceptedEpoch, acceptedAttempt });
      if (!filtered) return { applied: false, reason: 'all-units-stale', machine, droppedStaleUnits: dropped.length };
      parts.set(key, { machine, report: filtered });
      const completed = [...parts.values()];
      const merged = mergeReports(plan, completed);
      const specs = completed.flatMap(part => (part.report.dynamicVisual?.specs ?? []).map(spec => (
        part.machine === 'local' ? spec : { ...spec, machine: part.machine, dir: undefined, remoteDir: spec.dir, sourceRunId: part.report.runId }
      )));
      writeReport(path, {
        schemaVersion: 1, runId, context, plan, inputs, startedAt, status: 'blocked', exitCode: 2,
        finishedAt: new Date().toISOString(), checkpoint: true, owner: holder,
        phases: merged.phases, notExecuted: merged.notExecuted, dynamicVisual: { specs },
      });
      return { applied: true, machine, droppedStaleUnits: dropped.length };
    } catch (error) {
      inform('Distributed checkpoint unavailable: ' + error.message);
      return { applied: false, reason: 'error', machine, error: error.message };
    }
  };
}
