import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function git(root, args, encoding = 'utf8', env = process.env) {
  return execFileSync('git', ['-c', 'core.safecrlf=false', ...args], { cwd: root, encoding, maxBuffer: 64 * 1024 * 1024, windowsHide: true, env });
}

/** Read source blobs at one commit with one Git process. Callers can fall back on a batch or object miss. */
export function batchGitBlobs(root, revision, paths) {
  const blobs = new Map();
  if (!paths.length) return blobs;
  const requests = [];
  let inputBytes = 0;
  for (const path of paths) {
    const request = `${revision}:${path}`;
    inputBytes += Buffer.byteLength(request) + 1;
    if (inputBytes > 8 * 1024 * 1024 || request.includes('\0')) return blobs;
    requests.push(request);
  }
  try {
    // -Z delimits requests and responses without quoting paths. Payload size is in bytes.
    const output = execFileSync('git', ['cat-file', '-Z', '--batch'], {
      cwd: root, input: requests.join('\0') + '\0',
      maxBuffer: 64 * 1024 * 1024, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let offset = 0;
    for (const [index, path] of paths.entries()) {
      const headerEnd = output.indexOf(0, offset);
      if (headerEnd === -1 || headerEnd - offset > Buffer.byteLength(requests[index]) + 96) return new Map();
      const header = output.toString('utf8', offset, headerEnd);
      offset = headerEnd + 1;
      if (header === requests[index] + ' missing') continue;
      const match = /^[0-9a-f]{40}(?:[0-9a-f]{24})? ([a-z]+) (\d+)$/.exec(header);
      if (!match) return new Map();
      const length = Number(match[2]);
      if (!Number.isSafeInteger(length) || length >= output.length - offset || output[offset + length] !== 0) return new Map();
      if (match[1] === 'blob') blobs.set(path, output.subarray(offset, offset + length));
      offset += length + 1;
    }
    return offset === output.length ? blobs : new Map();
  } catch {
    // Older Git and oversized batches use the existing per-file lookup.
    return new Map();
  }
}

export function nul(value) {
  return value.split('\0').filter(Boolean);
}

export function changesFromZ(value) {
  const parts = nul(value);
  const entries = [];
  for (let index = 0; index < parts.length;) {
    const status = parts[index++];
    const oldPath = parts[index++];
    if (!oldPath || !/^[ACDMRTUXB]\d*$/.test(status)) throw new Error('Unexpected Git name-status output');
    if (status.startsWith('R') || status.startsWith('C')) {
      const path = parts[index++];
      if (!path) throw new Error('Missing rename/copy destination');
      entries.push({ status, oldPath, path });
    } else {
      entries.push({ status, path: oldPath });
    }
  }
  return entries;
}

export function workspaceFiles(root) {
  return [...new Set(nul(git(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'])))].sort();
}

/**
 * 工作区里实际在磁盘上的文件：workspaceFiles() 去掉「还被跟踪着、但磁盘上已经删了」的那些。
 * 问一次 git 哪些被跟踪的文件不在了，而不是对每个文件各查一次是否存在（2026-12-21 改）：两万多个文件逐个查，
 * 本机 1.1 秒；文件属性查询慢的机器（gj-pc 实测 28 秒）会让测试服的就绪检查超时，那台机器每一轮都被排除。
 * 两种写法的结果相同（见 tests/workspace-files.test.mjs）。不适用于稀疏检出：没取出来的文件 git 不算「删了」。
 */
export function presentWorkspaceFiles(root) {
  const missing = new Set(nul(git(root, ['ls-files', '--deleted', '-z'])));
  return workspaceFiles(root).filter((path) => !missing.has(path));
}

export function worktreeChanges(root, revision) {
  return changesFromZ(git(root, ['diff', '--no-ext-diff', '--find-renames', '--name-status', '-z', revision, '--']))
    .concat(nul(git(root, ['ls-files', '--others', '--exclude-standard', '-z'])).map((path) => ({ status: '?', path })));
}

export function treeFingerprint(tree) {
  return createHash('sha256').update('xw-worktree-v2\0' + tree).digest('hex');
}

/** Git tree of the actual selected worktree files, independent of where their changes are staged. */
export function workspaceTree(root) {
  const status = nul(git(root, ['--no-optional-locks', 'status', '--porcelain=v2', '--branch', '--untracked-files=normal', '-z']));
  const head = status.find(line => line.startsWith('# branch.oid '))?.slice('# branch.oid '.length);
  if (!head || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(head)) throw new Error('Verification requires a committed HEAD');
  // Keep HEAD pinned to the same status observation. A clean checkout needs no temporary index.
  const committedTree = git(root, ['rev-parse', head + '^{tree}']).trim();
  if (status.every(line => line.startsWith('# '))) return { head, tree: committedTree };

  const temp = mkdtempSync(join(tmpdir(), 'xw-tree-'));
  const index = join(temp, 'index');
  const env = { ...process.env, GIT_INDEX_FILE: index };
  const indexGit = args => git(root, args, 'utf8', env);
  try {
    const sourceIndex = git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'index']).trim();
    // Copy the per-worktree index to keep its stat cache and tracked-path membership.
    try {
      copyFileSync(sourceIndex, index);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      indexGit(['read-tree', head]);
    }
    indexGit(['add', '-A', '--', '.']);
    return { head, tree: indexGit(['write-tree']).trim() };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function fingerprint(root, revision = 'HEAD', historical = false) {
  const tree = historical ? git(root, ['rev-parse', revision + '^{tree}']).trim() : workspaceTree(root).tree;
  return treeFingerprint(tree);
}
