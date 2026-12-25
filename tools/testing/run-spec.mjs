import { verificationCoverage } from './verify-options.mjs';
import { dynamicShardUnitsForFile, expectedPhaseShards, normalizeShardDescriptor, phaseWorkUnits, publicShardDescriptor, validateShardAgainstPlan } from './shards.mjs';

/**
 * 把「跑哪些阶段、各跑哪些文件」的清单对照计划核对一遍，返回按计划顺序排好的阶段列表。
 * 清单由 buildRunSpec 生成：{ label, phases: [{ id, files? }], timeout? }。
 */
export function selectRun(plan, spec) {
  if (!spec || !Array.isArray(spec.phases) || !spec.phases.length) throw new Error('Run spec needs a non-empty phases array');
  if (spec.coverage !== undefined && spec.coverage !== verificationCoverage(plan)) {
    throw new Error('Run spec and verification plan use different coverage');
  }
  // 清单是按带 --only 的计划写的：拿去对筛的域不一样的计划（或没筛的）就拒绝，两边的测试清单对不上
  const only = spec.only === undefined ? [] : spec.only;
  if (JSON.stringify(only) !== JSON.stringify(plan.only ?? [])) {
    throw new Error('Run spec and verification plan use different --only domains');
  }
  const byId = new Map(plan.tests.map((phase) => [phase.id, phase]));
  const order = new Map(plan.tests.map((phase, index) => [phase.id, index]));
  const requested = new Set();
  const tests = [];
  for (let entry of spec.phases) {
    const phase = byId.get(entry.id);
    if (!phase) throw new Error('Run spec asks for a phase outside the plan: ' + entry.id);
    if (requested.has(entry.id)) throw new Error('Run spec repeats a phase: ' + entry.id);
    requested.add(entry.id);
    // 给了 batches、没给 files（整段都是它的）：文件就是这个阶段的全部，下面的校验和分批才有依据
    if (entry.files === undefined && entry.batches !== undefined && Array.isArray(phase.files)) entry = { ...entry, files: [...phase.files] };
    const hasFiles = entry.files !== undefined;
    const hasShards = entry.shards !== undefined;
    if (!hasFiles && !hasShards) {
      const split = phaseWorkUnits(phase, plan.dynamicVisual);
      if (!split.shards.length) {
        tests.push({ ...phase });
        continue;
      }
      tests.push({
        ...phase,
        files: [...phase.files],
        ordinaryFiles: split.ordinaryFiles,
        shards: split.shards.map(publicShardDescriptor),
      });
      continue;
    }
    if (!Array.isArray(phase.files) || (!hasShards && (!hasFiles || !entry.files.length))) throw new Error('Run spec gives files to a phase that takes none: ' + entry.id);
    if (hasFiles && !Array.isArray(entry.files)) throw new Error('Run spec files must be an array for ' + entry.id);
    const allowed = new Set(phase.files);
    const explicitFiles = hasFiles ? entry.files : [];
    if (new Set(explicitFiles).size !== explicitFiles.length) throw new Error('Run spec repeats a file in ' + entry.id);
    for (const file of explicitFiles) {
      if (!allowed.has(file)) throw new Error('Run spec file is outside the plan for ' + entry.id + ': ' + file);
    }
    const shards = [];
    const shardKeys = new Set();
    if (hasShards) {
      if (!Array.isArray(entry.shards)) throw new Error('Run spec shards must be an array for ' + entry.id);
      for (const raw of entry.shards) {
        const problem = validateShardAgainstPlan(plan, raw);
        if (problem) throw new Error('Run spec shard is outside the plan for ' + entry.id + ': ' + problem);
        const normalized = normalizeShardDescriptor(raw, entry.id);
        if (normalized.phase !== entry.id) throw new Error(`Run spec shard phase ${normalized.phase} is outside ${entry.id}`);
        if (!allowed.has(normalized.file)) throw new Error('Run spec shard file is outside the plan for ' + entry.id + ': ' + normalized.file);
        const key = `${normalized.file}#${normalized.shardIndex}`;
        if (shardKeys.has(key)) throw new Error(`Run spec repeats a shard in ${entry.id}: ${key}`);
        shardKeys.add(key);
        shards.push(publicShardDescriptor(normalized));
      }
    }
    const ordinaryFiles = [];
    for (const file of explicitFiles) {
      const units = dynamicShardUnitsForFile(file, phase, plan.dynamicVisual);
      if (units) {
        // 动态视觉分片文件即使只写了 files（老清单），也按分片隔离跑，绝不把 file#shard 当文件交给 Playwright
        const existing = shards.some((shard) => shard.file === file);
        if (existing) throw new Error(`Run spec lists ${file} as both a file and a shard in ${entry.id}`);
        for (const unit of units) {
          const normalized = publicShardDescriptor(unit);
          if (!allowed.has(normalized.file)) throw new Error('Run spec shard file is outside the plan for ' + entry.id + ': ' + normalized.file);
          shards.push(normalized);
          shardKeys.add(`${normalized.file}#${normalized.shardIndex}`);
        }
      } else if (shards.some((shard) => shard.file === file)) {
        throw new Error(`Run spec lists ${file} as both a file and a shard in ${entry.id}`);
      } else {
        ordinaryFiles.push(file);
      }
    }
    // 显式 shard 列表里的文件如果在 files 里出现（普通文件与分片同名）已经报错；文件顺序照计划
    const touchedFiles = phase.files.filter((file) => ordinaryFiles.includes(file) || shards.some((shard) => shard.file === file));
    const expectedShards = expectedPhaseShards(phase, plan.dynamicVisual);
    const shardsFull = expectedShards.every((unit) => shards.some((shard) => shard.file === unit.file && shard.shardIndex === unit.shardIndex))
      && shards.every((shard) => expectedShards.some((unit) => unit.file === shard.file && unit.shardIndex === shard.shardIndex));
    const full = touchedFiles.length === phase.files.length && shardsFull;
    const test = { ...phase, files: touchedFiles };
    // 2026-12-18 快速收口 V3：分发器把普通文件按预计耗时分成几批（units.mjs 的 planBatches），runner 一批一次调用、批和批能并发。
    // batches 必须正好是普通文件的一种划分（不重、不漏），写错了不往下跑
    if (entry.batches !== undefined) {
      if (!Array.isArray(entry.batches) || !entry.batches.length || entry.batches.some((batch) => !Array.isArray(batch) || !batch.length)) {
        throw new Error('Run spec batches must be a non-empty array of non-empty file arrays for ' + entry.id);
      }
      const listed = entry.batches.flat();
      const covered = new Set(listed);
      if (listed.length !== ordinaryFiles.length || covered.size !== ordinaryFiles.length || ordinaryFiles.some((file) => !covered.has(file))) {
        throw new Error('Run spec batches must cover exactly the ordinary files of ' + entry.id);
      }
      if (entry.batches.length > 1) test.batches = entry.batches.map((batch) => [...batch]);
    }
    if (shards.length) {
      test.ordinaryFiles = ordinaryFiles;
      test.shards = shards;
    }
    if (!full) test.partial = true;
    tests.push(test);
  }
  tests.sort((a, b) => order.get(a.id) - order.get(b.id));
  return { label: spec.label ?? 'subset', tests, skipped: plan.tests.filter(({ id }) => !requested.has(id)).map(({ id }) => id) };
}
/**
 * 生成一份清单：这一段要跑哪些阶段、各跑哪些文件（拿到整段时不写 files），
 * 以及 45 号 §3.1 的等待倍率配置 { machineId, scale, source, policyVersion }（给了才带）。
 * selectRun 不看 timeout 这一段，所以旧清单照常能跑。
 */
export function buildRunSpec(plan, label, runs, timeout) {
  const byId = new Map(plan.tests.map((phase) => [phase.id, phase]));
  return {
    label,
    ...(plan.coverage || plan.level === 'T4' ? { coverage: verificationCoverage(plan) } : {}),
    ...(plan.only?.length ? { only: [...plan.only] } : {}),
    ...(plan.headSha ? { captureHead: plan.headSha } : {}),
    ...(plan.workspaceFingerprint ? { workspaceFingerprint: plan.workspaceFingerprint } : {}),
    ...(plan.batchChanges ? { batchChanges: plan.batchChanges } : {}),
    phases: runs.map(({ id, files, shards, batches }) => {
      const plannedBatches = Array.isArray(batches) && batches.length ? { batches: batches.map((batch) => [...batch]) } : {};
      if (Array.isArray(shards) && shards.length) {
        return {
          id,
          ...(Array.isArray(files) && files.length ? { files: [...files] } : {}),
          ...plannedBatches,
          shards: shards.map(publicShardDescriptor),
        };
      }
      const planned = byId.get(id).files;
      return { id, files: planned && files && files.length < planned.length ? files : undefined, ...plannedBatches };
    }),
    ...(timeout ? { timeout } : {}),
  };
}
/**
 * 各段清单合起来，强制回归的每个文件是不是恰好派发了一次（46 号 §8.3：不漏跑、不重复派发）。
 * segments 是每一段的运行清单（[{ id, files? }]）。返回没派好的说明；空数组 = 齐全。
 */
export function mandatoryGaps(plan, segments = []) {
  const mandatory = plan.regression?.mandatory ?? [];
  if (!mandatory.length) return [];
  const files = new Set(mandatory.map((entry) => entry.file));
  const planned = new Map(plan.tests.map((phase) => [phase.id, phase.files]));
  const counted = new Map();
  const shardCounted = new Map();
  const bump = (key) => counted.set(key, (counted.get(key) ?? 0) + 1);
  const bumpShard = (key) => shardCounted.set(key, (shardCounted.get(key) ?? 0) + 1);
  const expectedShards = new Map();
  for (const runner of plan.dynamicVisual?.runners ?? []) {
    if (runner.kind !== 'e2e' || runner.wholeFile || !Array.isArray(runner.shards)) continue;
    runner.shards.forEach((cases, shardIndex) => {
      if (Array.isArray(cases) && cases.length) expectedShards.set(`${runner.file}#${shardIndex}`, { file: runner.file, shardIndex });
    });
  }
  const shardFiles = new Set([...expectedShards.values()].map((entry) => entry.file));
  for (const runs of segments) {
    for (const run of runs ?? []) {
      // 被依赖的阶段（game-build）每台要跑端到端的都带一份，不算重复
      if (run.dependency) continue;
      if (run.id === 'tooling') bump('tooling');
      for (const shard of Array.isArray(run.shards) ? run.shards : []) bumpShard(`${run.id}::${shard.file}#${shard.shardIndex}`);
      // 带分片的运行：files 只是普通文件；分片文件按片计数，不把同一文件的多个分片误当成重复派发
      const plannedFiles = planned.get(run.id) ?? [];
      const hasShards = Array.isArray(run.shards) && run.shards.length > 0;
      const runFiles = hasShards
        ? (Array.isArray(run.files) ? run.files : plannedFiles.filter((file) => !shardFiles.has(file)))
        : (run.files ?? plannedFiles);
      for (const file of runFiles) {
        if (!files.has(file) || shardFiles.has(file)) continue;
        bump(file);
      }
    }
  }
  const gaps = [];
  for (const entry of mandatory) {
    if (entry.phase === 'tooling' && !Array.isArray(planned.get('tooling'))) {
      const toolCount = counted.get('tooling') ?? 0;
      if (toolCount !== 1) gaps.push(`${entry.phase} for ${entry.file} :: ${entry.case} is dispatched ${toolCount} time(s)`);
      continue;
    }
    if (shardFiles.has(entry.file)) {
      const expected = [...expectedShards.entries()].filter(([, value]) => value.file === entry.file);
      const problems = expected.map(([key, value]) => ({
        key,
        count: [...shardCounted.entries()].filter(([k]) => k === `${entry.phase}::${value.file}#${value.shardIndex}` || k === `game-e2e::${value.file}#${value.shardIndex}`).reduce((sum, [, n]) => sum + n, 0),
      })).filter((item) => item.count !== 1);
      if (problems.length) gaps.push(`${entry.phase} for ${entry.file} :: ${entry.case} shard(s) dispatched incorrectly: ${problems.map((item) => `${item.key}=${item.count}`).join(', ')}`);
      continue;
    }
    const count = counted.get(entry.file) ?? 0;
    if (count !== 1) gaps.push(`${entry.phase} for ${entry.file} :: ${entry.case} is dispatched ${count} time(s)`);
  }
  return gaps;
}
