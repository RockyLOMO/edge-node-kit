import { join } from 'node:path';
import { readJson, repoRuntimeForGitDir, transaction, writeJson } from '../agent/state.mjs';
import { costsFromHistory, defaultSeconds, estimatePhases } from './estimate.mjs';
import { git, nul, treeFingerprint, workspaceTree } from './git.mjs';

export const taskLimitSeconds = 30 * 60;

export function estimateTaskBudget(work, history, manual, { signature } = {}) {
  const options = { dynamicVisual: work.dynamicVisual };
  const e2eIds = new Set(work.tests.filter(({ kind }) => kind === 'e2e').map(({ id }) => id));
  const compatible = signature === undefined ? history : history.filter((sample) =>
    !e2eIds.has(sample.id) || (signature !== null && sample.signature === signature));
  const estimates = estimatePhases(work.tests, compatible, defaultSeconds, options);
  const costs = e2eIds.size ? costsFromHistory(work.tests, compatible, { ...options, estimates }) : new Map();
  const defaults = estimatePhases(work.tests, [], defaultSeconds, options);
  const estimatedSeconds = Math.ceil(estimates.reduce((sum, estimate, index) => {
    const phase = work.tests[index];
    const seconds = phase.kind === 'e2e' && phase.files
      ? estimate.base + phase.files.reduce((total, file) => total + (costs.get(`${phase.id}::${file}`) ?? estimate.perFile), 0)
      : estimate.whole;
    // A previous sample may have covered fewer visual cases. Keep the configured
    // case-based floor when checking whether to allocate a runner.
    return sum + (defaults[index].dynamic ? Math.max(seconds, defaults[index].whole) : seconds);
  }, 0));
  return { estimatedSeconds, limitSeconds: taskLimitSeconds, basis: 'single-machine-reference', manual,
    deferred: !manual && estimatedSeconds > taskLimitSeconds };
}

const pendingFile = (repoId) => join(repoRuntimeForGitDir(repoId), 'pending-regressions.json');
const readPending = async (repoId) => await readJson(pendingFile(repoId)) ?? {};
const isPending = (record) => record.pending ?? !!record.items?.length;

function summary(records, fingerprint) {
  const active = Object.values(records).filter(isPending);
  return {
    count: active.length,
    currentSnapshotPending: active.some((record) => record.workspaceFingerprint === fingerprint),
  };
}

function isAncestor(root, source, candidate) {
  try {
    return git(root, ['merge-base', source, candidate]).trim() === source;
  } catch {
    return false;
  }
}

/** Select work already present in the candidate and carry only its changed paths into planning. */
export async function pendingBatch(root, base) {
  const repoId = git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
  const records = Object.entries(await readPending(repoId)).filter(([, record]) => isPending(record) && record.changedPaths?.length && record.baseSha);
  if (!records.length) return null;
  const { head, tree } = workspaceTree(root);
  const fingerprint = treeFingerprint(tree);
  const histories = new Map();
  const treeInHistory = (record) => {
    if (!histories.has(record.baseSha)) {
      const trees = git(root, ['log', '--format=%T', record.baseSha + '..' + head]).trim().split('\n');
      histories.set(record.baseSha, new Set(trees.filter(Boolean).map(treeFingerprint)));
    }
    return histories.get(record.baseSha).has(record.workspaceFingerprint);
  };
  const selected = [];
  const incrementalBase = base ?? git(root, ['merge-base', 'refs/remotes/origin/main', head]).trim();
  let batchBase = incrementalBase;
  for (const [key, record] of records) {
    if (!isAncestor(root, record.baseSha, head)) continue;
    let included = record.workspaceFingerprint === fingerprint
      || (record.sourceSha && isAncestor(root, record.sourceSha, head));
    if (!included && !record.sourceSha) {
      included = treeInHistory(record);
      if (!included && record.tree && record.sourceHead && isAncestor(root, record.sourceHead, head)) {
        try {
          const differingPaths = new Set(nul(git(root, ['diff', '--no-renames', '--name-only', '-z', record.tree, tree, '--'])));
          included = !record.changedPaths.some((path) => differingPaths.has(path));
        } catch { /* None of the matching candidate states could be demonstrated. */ }
      }
    }
    if (!included) continue;
    batchBase = git(root, ['merge-base', batchBase, record.baseSha]).trim();
    selected.push([key, record]);
  }
  if (!selected.length) return null;
  return {
    base: batchBase, incrementalBase,
    fingerprint, selected,
    changePaths: [...new Set(selected.flatMap(([, record]) => record.changedPaths))].sort(),
    taskIds: [...new Set(selected.map(([, record]) => record.taskId).filter(Boolean))].sort(),
  };
}

/** A registered task owns its latest snapshot. Unregistered work is keyed by tree content. */
export async function pendingRegressions(plan, { add = false, batch = null } = {}) {
  if (!add && !batch) return summary(await readPending(plan.repoId), plan.workspaceFingerprint);
  const file = pendingFile(plan.repoId);
  return transaction(repoRuntimeForGitDir(plan.repoId), 'pending-regressions', async () => {
    const records = await readPending(plan.repoId);
    const snapshot = workspaceTree(plan.root);
    if (treeFingerprint(snapshot.tree) !== plan.workspaceFingerprint) return summary(records, plan.workspaceFingerprint);
    let changed = false;
    if (add) {
      const key = plan.taskId ? `task:${plan.taskId}` : Object.keys(records).find((entry) =>
        entry.startsWith('worktree:') && records[entry].workspaceFingerprint === plan.workspaceFingerprint)
        ?? `snapshot:${plan.workspaceFingerprint}`;
      const previous = records[key];
      if (previous?.workspaceFingerprint !== plan.workspaceFingerprint || (previous.pending !== false && !previous.sourceSha)) {
        records[key] = {
          ...previous,
          pending: true,
          taskId: plan.taskId ?? null,
          domains: plan.domains,
          workspaceFingerprint: plan.workspaceFingerprint,
          baseSha: plan.baseSha,
          sourceSha: git(plan.root, ['rev-parse', snapshot.head + '^{tree}']).trim() === snapshot.tree ? snapshot.head : null,
          sourceHead: snapshot.head,
          tree: snapshot.tree,
          changedPaths: [...new Set(plan.changedFiles.flatMap(({ path, oldPath }) => oldPath ? [oldPath, path] : [path]))].sort(),
        };
        delete records[key].items;
        delete records[key].completed;
        changed = true;
      }
    }
    if (batch?.fingerprint === plan.workspaceFingerprint) {
      for (const [key, record] of batch.selected) {
        // A refreshed task may have been registered while the batch was running.
        if (JSON.stringify(records[key]) !== JSON.stringify(record)) continue;
        const { items, completed, ...source } = record;
        records[key] = { ...source, pending: false };
        changed = true;
      }
    }
    if (changed) await writeJson(file, records);
    return summary(records, plan.workspaceFingerprint);
  });
}
