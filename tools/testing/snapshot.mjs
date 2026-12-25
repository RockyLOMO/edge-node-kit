import { git, treeFingerprint, workspaceTree } from './git.mjs';

/** 临时引用只住在这里：给 bundle 一个正端用，不进任何分支，打完 bundle 就删 */
const SNAPSHOT_REFS = 'refs/xw-verify/snapshots/';

export function worktreeDirty(root) {
  return !!git(root, ['--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=normal', '-z']);
}

/**
 * 之前哪一轮的进程被结束时，临时引用会留下来。只清超过一天的：正在用的那一轮（最长也就几个小时）不受影响。
 * 提交对象本身不用管：没有引用指向它们以后，Git 自己会回收。
 */
export function pruneSnapshots(root, keep = '') {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const listing = git(root, ['for-each-ref', '--format=%(refname) %(committerdate:unix)', SNAPSHOT_REFS]).trim();
  const removed = [];
  for (const line of listing ? listing.split('\n') : []) {
    const [ref, date] = line.trim().split(/\s+/);
    if (ref !== keep && Number(date) * 1000 < cutoff) removed.push(ref);
  }
  for (const ref of removed) {
    try {
      git(root, ['update-ref', '-d', ref]);
    } catch {
      // 另一个进程刚好删掉了
    }
  }
  return removed;
}

export function snapshotCommit(root, runId) {
  pruneSnapshots(root);
  const { head, tree } = workspaceTree(root);
  const dirty = tree !== git(root, ['rev-parse', head + '^{tree}']).trim();
  const ref = SNAPSHOT_REFS + runId;
  const sha = dirty ? git(root, ['commit-tree', tree, '-p', head, '-m', 'Working-tree snapshot for distributed verification (not on any branch)']).trim() : head;
  // 即使干净也固定到临时引用，打 bundle 时不跟随移动的 HEAD。
  git(root, ['update-ref', ref, sha]);
  let released = false;
  return {
    sha, dirty, ref, workspaceFingerprint: treeFingerprint(tree),
    release() {
      if (released) return;
      git(root, ['update-ref', '-d', ref, sha]);
      released = true;
    },
  };
}

/**
 * 给测试机打增量 bundle 时从哪个提交往后打：测试机已有、又是 target 祖先的提交里，离 target 最近的那个。
 * 测试机已经有 target 时返回 false（不用传）；没有可用的起点时返回 null（只能传全量）。
 * bases 是测试机上记下的几个基准提交（remote.ps1 每次同步后维护 refs/xw-verify/base）。
 */
export function bundleBase(root, target, { head, hasSha, bases = [] }) {
  if (hasSha) return false;
  let best = null;
  for (const candidate of new Set([...bases, head])) {
    if (!/^[0-9a-f]{40}$/.test(candidate ?? '')) continue;
    try {
      git(root, ['merge-base', '--is-ancestor', candidate, target]);
      const ahead = Number(git(root, ['rev-list', '--count', candidate + '..' + target]).trim());
      if (!best || ahead < best.ahead) best = { sha: candidate, ahead };
    } catch {
      // 本机没有这个提交（测试机上留着的可能是别处的快照），或者它不是 target 的祖先
    }
  }
  return best?.sha ?? null;
}
