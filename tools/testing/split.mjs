import { subsetSeconds } from './estimate.mjs';
import { phaseWorkUnits, publicShardDescriptor, shardCostKey, shardUnitKey } from './shards.mjs';

/** 跑这一类阶段的机器，必须在同一次运行里先跑它依赖的阶段（端到端要用本次运行构建出来的产物）。--retry-failed 据此决定重跑端到端时要带上哪些阶段 */
export const REQUIRES = { 'game-e2e': 'game-build' };

/** 每一项的工作量必须是有限的非负数。耗时模型缺了字段（比如没有 base）时它是 NaN，谁轻谁重比不出来，所有活都会悄悄落到一边——直接报错（2026-12-21） */
function requireCosts(units) {
  const bad = units.find((unit) => !Number.isFinite(unit.weight) || unit.weight < 0);
  if (bad) throw new Error(`file cost of ${bad.id} ${bad.file ?? ''}${bad.shard ? ' (shard)' : ''} must be a finite non-negative number, got ${bad.weight}`);
}

/**
 * 缺席机器的份额按权重分给还在的几处，各处的相对比例不变（2026-12-21 起；以前是均分，小份额的机器会因此接下一大块）：
 * 比如 gj-pc 离线，它那份按 xsy-pc : anzhi-pc : 本机 = 3.5 : 0.25 : 2.5 分给这三处。显式 --ratio 固定本机占比，这时缺席的份额只在测试机之间按权重分。
 * configured 是本轮选中的全部机器，machines 是预检和同步均通过的子集。
 */
export function effectiveShares({
  mode = 'split', localWeight = 1, remoteShare, machines = [], configured = machines, explicitRatio = false,
} = {}) {
  const healthy = machines.filter(m => Number(m.weight) > 0);
  if (mode === 'local' || !healthy.length) {
    return { remoteShare: 0, localShare: 1, machineShares: {}, weights: { local: Number(localWeight) || 1 } };
  }
  const ids = new Set(healthy.map(m => m.id));
  const missing = configured.reduce((sum, m) => sum + (ids.has(m.id) ? 0 : Math.max(0, Number(m.weight) || 0)), 0);
  const shareWithLocal = mode === 'split' && !explicitRatio;
  const localBase = mode === 'remote' ? 0 : Math.max(0, Number(localWeight) || 0);
  // 缺席的那份按比例加到还在的这一侧（含本机时算上本机）：仍在的权重各乘同一个倍数，总和不变、彼此的比例不变
  const side = healthy.reduce((sum, m) => sum + Number(m.weight), 0) + (shareWithLocal ? localBase : 0);
  const factor = side > 0 ? (side + missing) / side : 1;
  const local = shareWithLocal ? localBase * factor : localBase;
  const weights = { local };
  let remote = 0;
  for (const m of healthy) {
    weights[m.id] = Number(m.weight) * factor;
    remote += weights[m.id];
  }
  const rs = mode === 'remote' ? 1 : explicitRatio ? Math.max(0, Math.min(1, Number(remoteShare) || 0)) : remote / (local + remote);
  const machineShares = Object.fromEntries(healthy.map(m => [m.id, weights[m.id] / remote * rs]));
  return { remoteShare: rs, localShare: 1 - rs, machineShares, weights };
}

/**
 * 把计划里的阶段分给两台机器，让测试机承担约 remoteShare 的工作量。
 *
 * - 带文件列表的阶段（单测、端到端）按文件拆，其余阶段整个分给一边；
 * - remoteAvoidFiles 里的文件（例如在测试机上会超时的）和 forceLocal 里的阶段只在本机跑；
 * - 被依赖的阶段（game-build）不参与比例计算：哪台机器要跑端到端，就给哪台加上；
 * - 最重的一项先分，给「装下它之后自己那份还剩得多」的一边（和 splitAmongMachines 同一条规则，2026-12-21 起；本机的份额用完后剩下的全给测试机）。
 *
 * local / remote 是 estimatePhases 给出的两份耗时模型。返回两份按计划顺序排好的运行清单。
 *
 * costs（45 号 §5）：{ reference, local, remote }，键是「阶段::文件」、值是秒（estimate.mjs 的 fileCosts）。
 * 有历史耗时的文件按真实耗时算工作量（权重），没有的按这一阶段的平均单文件耗时；
 * reference 是两边比较用的同一份参考成本（工作量份额只按一份算，比例才说得清）。
 */
export function assignPhases(phases, { local, remote, remoteShare = 0.7, remoteAvoidFiles = [], forceLocal = [], costs = {}, dynamicVisual = null } = {}) {
  const localById = new Map(local.map((entry) => [entry.id, entry]));
  const remoteById = new Map(remote.map((entry) => [entry.id, entry]));
  const order = new Map(phases.map((phase, index) => [phase.id, index]));
  // 计划里没有端到端时，game-build 只是一个普通阶段，照常参与分配
  const dependency = new Set(phases.some((phase) => REQUIRES[phase.id]) ? Object.values(REQUIRES).filter((id) => order.has(id)) : []);
  const avoid = (file) => remoteAvoidFiles.some((name) => file === name || file.endsWith('/' + name));
  const costOf = (side, id, file) => costs?.[side]?.get(`${id}::${file}`);
  const average = (estimate, count) => subsetSeconds(estimate, count) / count;
  const totalCasesOf = (file) => {
    const runner = (dynamicVisual?.runners ?? []).find((entry) => entry.file === file && entry.kind === 'e2e' && !entry.wholeFile);
    const fromShards = Array.isArray(runner?.shards) ? runner.shards.reduce((sum, cases) => sum + (Array.isArray(cases) ? cases.length : 0), 0) : 0;
    return fromShards || Number(runner?.count) || 0;
  };
  const shardWeight = (phase, estimate, files, shard) => {
    const key = shardCostKey(phase.id, shard.file, shard.shardIndex);
    const direct = costs?.reference?.get(key) ?? costs?.local?.get(key) ?? costs?.remote?.get(key);
    if (Number.isFinite(direct)) return direct;
    const total = totalCasesOf(shard.file) || shard.caseHashes.length;
    const fileCost = costOf('reference', phase.id, shard.file) ?? costOf('local', phase.id, shard.file) ?? costOf('remote', phase.id, shard.file);
    if (Number.isFinite(fileCost)) return Math.max(0.001, fileCost * shard.caseHashes.length / total);
    return Math.max(0.001, average(estimate, files.length) * shard.caseHashes.length / total);
  };
  const units = [];
  phases.forEach((phase, index) => {
    const estimate = localById.get(phase.id);
    if (dependency.has(phase.id)) return;
    const files = Array.isArray(phase.files) && phase.files.length ? phase.files : null;
    const fixed = forceLocal.includes(phase.id) || !remoteById.has(phase.id);
    if (!files) {
      units.push({ id: phase.id, index, file: null, weight: estimate?.whole ?? 30, fixed: fixed || undefined });
      return;
    }
    const split = phaseWorkUnits(phase, dynamicVisual);
    let position = 0;
    for (const file of phase.files) {
      if (split.shards.some((shard) => shard.file === file)) {
        for (const shard of split.shards.filter((entry) => entry.file === file)) {
          units.push({
            id: phase.id, index, file, position: position++, fixed: fixed || avoid(file) || undefined,
            weight: shardWeight(phase, estimate, files, shard), shard: publicShardDescriptor(shard),
          });
        }
      } else {
        units.push({
          id: phase.id, index, file, position: position++, fixed: fixed || avoid(file) || undefined,
          weight: costOf('reference', phase.id, file) ?? costOf('local', phase.id, file) ?? costOf('remote', phase.id, file) ?? average(estimate, files.length),
        });
      }
    }
  });

  requireCosts(units);
  const total = units.reduce((sum, unit) => sum + unit.weight, 0) || 1;
  const targetRemote = remoteShare * total;
  const targetLocal = total - targetRemote;
  const chosen = { local: [], remote: [] };
  let loadLocal = 0;
  let loadRemote = 0;
  for (const unit of units.filter((unit) => unit.fixed)) {
    chosen.local.push(unit);
    loadLocal += unit.weight;
  }
  const free = units.filter((unit) => !unit.fixed).sort((a, b) => b.weight - a.weight || a.index - b.index || a.position - b.position);
  for (const unit of free) {
    // 装下这一项之后哪边的目标还剩得多就给哪边（和 splitAmongMachines 同一条规则，2026-12-21 起；按装下之前比时第二重的一项就归了本机）；
    // 本机的份额已经用完时，剩下的全部给测试机
    const roomRemote = targetRemote ? (targetRemote - loadRemote - unit.weight) / targetRemote : -1;
    const roomLocal = targetLocal ? (targetLocal - loadLocal - unit.weight) / targetLocal : -1;
    const toRemote = remoteShare > 0 && (loadLocal >= targetLocal || roomRemote >= roomLocal);
    chosen[toRemote ? 'remote' : 'local'].push(unit);
    if (toRemote) loadRemote += unit.weight;
    else loadLocal += unit.weight;
  }

  const build = (list) => {
    const grouped = new Map();
    for (const unit of list) {
      if (!grouped.has(unit.id)) grouped.set(unit.id, { id: unit.id, units: [] });
      grouped.get(unit.id).units.push(unit);
    }
    const runs = [...grouped.values()].sort((a, b) => order.get(a.id) - order.get(b.id)).map((group) => {
      const phase = phases[order.get(group.id)];
      if (group.units[0].file === null) return { id: group.id, files: phase.files ? [...phase.files] : undefined };
      const shards = group.units.filter((unit) => unit.shard).sort((a, b) => a.position - b.position).map((unit) => ({ ...unit.shard }));
      const files = group.units.filter((unit) => !unit.shard).map((unit) => unit.file);
      if (shards.length) return { id: group.id, ...(files.length ? { files } : {}), shards };
      return { id: group.id, files: files.length === phase.files.length ? [...phase.files] : files };
    });
    for (const [dependent, required] of Object.entries(REQUIRES)) {
      if (!runs.some((run) => run.id === dependent) || !order.has(required) || runs.some((run) => run.id === required)) continue;
      runs.push({ id: required, files: phases[order.get(required)].files, dependency: true });
      runs.sort((a, b) => order.get(a.id) - order.get(b.id));
    }
    return runs;
  };

  // 这一边按自己的模型估要多少秒：启动成本每个阶段只算一次；有这个文件历史耗时的用历史，没有的用这一边该阶段的单文件默认耗时
  const shardSeconds = (estimate, phaseId, shard, side, other) => {
    const key = shardCostKey(phaseId, shard.file, shard.shardIndex);
    const direct = costs?.[side]?.get(key) ?? costs?.[other]?.get(key);
    if (Number.isFinite(direct)) return direct;
    const total = totalCasesOf(shard.file) || shard.caseHashes.length;
    const fileCost = costOf(side, phaseId, shard.file) ?? costOf(other, phaseId, shard.file);
    if (Number.isFinite(fileCost)) return fileCost * shard.caseHashes.length / total;
    return (estimate?.perFile ?? 0) * shard.caseHashes.length / total;
  };
  const seconds = (estimates, runs, side, other) => runs.reduce((sum, run) => {
    const estimate = estimates.find((entry) => entry.id === run.id);
    if (!run.files && !Array.isArray(run.shards)) return sum + subsetSeconds(estimate, null);
    const shards = Array.isArray(run.shards) ? run.shards : [];
    const files = Array.isArray(run.files) ? run.files : [];
    return sum + (estimate?.base ?? 0)
      + files.reduce((inner, file) => inner + (costOf(side, run.id, file) ?? costOf(other, run.id, file) ?? estimate?.perFile ?? 0), 0)
      + shards.reduce((inner, shard) => inner + shardSeconds(estimate, run.id, shard, side, other), 0);
  }, 0);
  const runs = { local: build(chosen.local), remote: build(chosen.remote) };
  const basisRemote = chosen.remote.reduce((sum, unit) => sum + unit.weight, 0);
  return {
    runs,
    share: { remote: basisRemote / total, local: 1 - basisRemote / total },
    seconds: {
      local: seconds(local, runs.local, 'local', 'remote'),
      remote: seconds(remote, runs.remote, 'remote', 'local'),
      wall: Math.max(seconds(local, runs.local, 'local', 'remote'), seconds(remote, runs.remote, 'remote', 'local')),
      sequential: phases.reduce((sum, phase) => sum + subsetSeconds(localById.get(phase.id), phase.files?.length ?? null), 0),
    },
  };
}

/**
 * 把「测试服这一侧」的运行清单再分给几台测试服（44 号 §7.2）：每台有自己的权重（machine.json 里的 weight，例如 9 : 1），
 * 按工作量分，不按条数分。runs 是 assignPhases 给出的 remote 清单。
 *
 * - 带文件列表的阶段按文件拆；只有一个文件的阶段和整段阶段（docs、tooling 这类）整个给一台；
 * - 清单里标着 dependency 的阶段（game-build）不参与分配：哪台要跑端到端，就给哪台加上；
 * - 最重的一项先分，给「装下它之后自己那份（按比例）还剩得最多」的那台，平手时给排在前面的。所以只有一台时原样返回。
 *   2026-12-21 起按装下之后算。以前按装下之前的剩余份额选：份额很小的机器在拿到第一项之前剩余一直是满的，
 *   第三重的一项就分给了它——权重再小，重活照样派过去，慢机器拖长整轮。现在小份额的机器要等大机器都快装满、轮到轻的活才拿到它的那一两项。
 *
 * machines 是 [{ id, estimates, weight }]，estimates 是这台机器自己的耗时模型；basis 是算各项工作量用的那份模型
 * （各台机器速度不同，工作量只按一份算，比例才说得清）。返回每台机器的运行清单、它占这一侧工作量的比例、按它自己的历史估的秒数。
 *
 * costs（45 号 §5）：{ [机器 id]: Map }（或 reference），键是「阶段::文件」、值是秒。
 * 有历史耗时的文件按真实耗时算工作量，没有的按平均单文件耗时。files 里逐项给出每个文件的预计秒数和来源（history / default）。
 */
export function splitAmongMachines(runs, { machines = [], basis, costs = {}, dynamicVisual = null } = {}) {
  const list = machines.filter((machine) => machine.weight > 0);
  const reference = basis ?? list[0]?.estimates ?? [];
  const estimateOf = (id) => reference.find((entry) => entry.id === id);
  const order = new Map(runs.map((run, index) => [run.id, index]));
  const plannedFiles = new Map(runs.map((run) => [run.id, run.files]));
  const costOf = (id, run, file) => costs?.[id]?.get(`${run.id}::${file}`);
  const average = (estimate, count) => subsetSeconds(estimate, count) / count;
  const lead = list[0]?.id;
  const totalCasesOf = (file) => {
    const runner = (dynamicVisual?.runners ?? []).find((entry) => entry.file === file && entry.kind === 'e2e' && !entry.wholeFile);
    const fromShards = Array.isArray(runner?.shards) ? runner.shards.reduce((sum, cases) => sum + (Array.isArray(cases) ? cases.length : 0), 0) : 0;
    return fromShards || Number(runner?.count) || 0;
  };
  const shardCost = (run, estimate, shard, ids) => {
    const key = shardCostKey(run.id, shard.file, shard.shardIndex);
    for (const id of ids) {
      const direct = costs?.[id]?.get(key);
      if (Number.isFinite(direct)) return { seconds: direct, source: 'history' };
    }
    const total = totalCasesOf(shard.file) || shard.caseHashes.length;
    for (const id of ids) {
      const fileCost = costOf(id, run, shard.file);
      if (Number.isFinite(fileCost)) return { seconds: Math.max(0.001, fileCost * shard.caseHashes.length / total), source: 'history' };
    }
    const count = Array.isArray(run.files) && run.files.length ? run.files.length : Math.max(1, Array.isArray(run.shards) ? run.shards.length : 1);
    return { seconds: Math.max(0.001, average(estimate, count) * shard.caseHashes.length / total), source: 'default' };
  };
  const units = [];
  runs.forEach((run, index) => {
    if (run.dependency) return;
    const estimate = estimateOf(run.id);
    const shardList = Array.isArray(run.shards) && run.shards.length ? run.shards : null;
    if (shardList) {
      let position = 0;
      const ordinary = Array.isArray(run.files) ? run.files : [];
      for (const file of ordinary) {
        units.push({
          id: run.id, index, file, position: position++,
          weight: costOf('reference', run, file) ?? costOf(lead, run, file) ?? average(estimate, Math.max(ordinary.length, 1)),
        });
      }
      for (const shard of shardList) {
        units.push({
          id: run.id, index, file: shard.file, position: position++,
          weight: shardCost(run, estimate, shard, ['reference', lead]).seconds,
          shard: publicShardDescriptor(shard),
        });
      }
      return;
    }
    const files = Array.isArray(run.files) && run.files.length > 1 ? run.files : null;
    if (!files) {
      const whole = run.files?.length === 1 ? subsetSeconds(estimate, 1) : estimate?.whole ?? 30;
      units.push({ id: run.id, index, file: run.files?.length === 1 ? run.files[0] : null, position: 0, weight: whole });
      return;
    }
    files.forEach((file, position) => units.push({
      id: run.id, index, file, position,
      weight: costOf('reference', run, file) ?? costOf(lead, run, file) ?? average(estimate, files.length),
    }));
  });
  const totalWeight = list.reduce((sum, machine) => sum + machine.weight, 0);
  requireCosts(units);
  const total = units.reduce((sum, unit) => sum + unit.weight, 0) || 1;
  const target = list.map((machine) => (machine.weight / (totalWeight || 1)) * total);
  const load = list.map(() => 0);
  const chosen = list.map(() => []);
  for (const unit of [...units].sort((a, b) => b.weight - a.weight || a.index - b.index || a.position - b.position)) {
    let best = 0;
    for (let index = 1; index < list.length; index++) {
      const room = (at) => (target[at] > 0 ? (target[at] - load[at] - unit.weight) / target[at] : -Infinity);
      if (room(index) > room(best)) best = index;
    }
    chosen[best].push(unit);
    load[best] += unit.weight;
  }

  const out = { runs: {}, share: {}, seconds: {}, files: {} };
  list.forEach((machine, index) => {
    const grouped = new Map();
    for (const unit of [...chosen[index]].sort((a, b) => a.index - b.index || a.position - b.position)) {
      if (!grouped.has(unit.id)) grouped.set(unit.id, []);
      grouped.get(unit.id).push(unit);
    }
    const mine = [...grouped.entries()].sort((a, b) => order.get(a[0]) - order.get(b[0])).map(([id, group]) => {
      const planned = runs.find((run) => run.id === id);
      if (Array.isArray(planned?.shards) && planned.shards.length) {
        const ordered = [...group].sort((a, b) => a.position - b.position);
        const files = ordered.filter((unit) => !unit.shard).map((unit) => unit.file);
        const shards = ordered.filter((unit) => unit.shard).map((unit) => ({ ...unit.shard }));
        const plannedFilesList = Array.isArray(planned.files) ? planned.files : [];
        const orderedFiles = plannedFilesList.filter((file) => files.includes(file));
        return { id, ...(orderedFiles.length ? { files: orderedFiles } : {}), ...(shards.length ? { shards } : {}) };
      }
      const files = plannedFiles.get(id);
      // 这一台拿到的就是这个阶段的全部文件时不写 files，runner 按「整个阶段」跑
      if (!Array.isArray(files) || (group.length === files.length && group.every((unit) => unit.file !== null))) return { id, files };
      return { id, files: group.map((unit) => unit.file) };
    });
    for (const [dependent, required] of Object.entries(REQUIRES)) {
      // 这个被依赖的阶段本来就在这一侧的清单里（dependency 那一条）：哪台要跑端到端，就给哪台带上
      if (mine.some((run) => run.id === required) || !mine.some((run) => run.id === dependent)) continue;
      const source = runs.find((run) => run.id === required);
      if (source?.dependency) mine.push({ ...source });
    }
    mine.sort((a, b) => (order.get(a.id) ?? -1) - (order.get(b.id) ?? -1));
    out.runs[machine.id] = mine;
    out.share[machine.id] = load[index] / total;
    // 每个文件的预计秒数（按这台机器自己的历史；没有就按这台机器该阶段的平均单文件耗时）；启动成本每个阶段只算一次
    const files = [];
    let seconds = 0;
    for (const run of mine) {
      const estimate = machine.estimates?.find((entry) => entry.id === run.id);
      const shardList = Array.isArray(run.shards) ? run.shards : null;
      if (!Array.isArray(run.files) && !shardList) {
        seconds += subsetSeconds(estimate, null);
        continue;
      }
      seconds += estimate?.base ?? 0;
      for (const file of Array.isArray(run.files) ? run.files : []) {
        const own = costOf(machine.id, run, file);
        const cost = own ?? costOf(lead, run, file) ?? estimate?.perFile ?? 0;
        files.push({ phase: run.id, file, seconds: cost, source: own === undefined ? 'default' : 'history' });
        seconds += cost;
      }
      for (const shard of shardList ?? []) {
        const chosen = shardCost(run, estimate, shard, [machine.id, lead]);
        files.push({ phase: run.id, file: shard.file, shardIndex: shard.shardIndex, caseCount: shard.caseHashes.length, seconds: chosen.seconds, source: chosen.source });
        seconds += chosen.seconds;
      }
    }
    out.files[machine.id] = files;
    out.seconds[machine.id] = seconds;
  });
  return out;
}
