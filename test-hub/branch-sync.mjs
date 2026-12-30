/**
 * Hub 服务端分支同步（收口在服务端，调用方只传分支名）：
 * - 调用方把分支推送到私有远端（如 origin）后，在提交接口传分支名即可；Hub 在规划前主动从受信远端 fetch；
 * - fetch 只写入 seed 对象库的独立命名空间 refs/xw-testhub/fetched/<repo>/<branch>，不修改 refs/heads/*、不 checkout、
 *   不与已 checkout 的 worktree 冲突，也不改变既有 /v1/mirror（test/* 增量包镜像）行为；
 * - plan / branchHead 通过 scopedCheckoutConfig 把 refPrefix 指向该命名空间做 rev-parse，精确锁定拉取时的 SHA。
 */
import { isValidBranch, validateRemote } from './checkout.mjs';
import { runGitAuth } from './git-auth.mjs';

const REPO_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FETCH_REF_LOCKS = new Map();

/**
 * 按 key 串行执行异步任务（不同 key 仍可并发；同 key 严格一个接一个执行，杜绝并发 git fetch 写同一 ref 撞 cannot lock ref）。
 * 内部链永远吞掉异常（不泄漏未处理拒绝），返回给调用方的 Promise 保留原任务结果/异常。
 */
export function enqueueKeyedSerial(key, task, store = FETCH_REF_LOCKS) {
  const prev = store.get(key) || Promise.resolve();
  const run = prev.then(() => task(), () => task());
  const tail = run.then(() => undefined, () => undefined);
  store.set(key, tail);
  return run.finally(() => { if (store.get(key) === tail) store.delete(key); });
}

export function createBranchSync({ repoPathFor, remoteUrlFor, token, askpassDir, maxConcurrency = 3, sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const getToken = typeof token === 'function' ? token : () => token || '';

  function remoteOf(repo) {
    const raw = typeof remoteUrlFor === 'function' ? remoteUrlFor(repo) : null;
    if (!raw || typeof raw !== 'string') return null;
    try { return validateRemote(raw); } catch { return null; }
  }

  function refPrefixFor(repo) {
    if (typeof repo !== 'string' || !REPO_KEY_RE.test(repo)) throw new Error(`invalid repo alias: ${String(repo).slice(0, 40)}`);
    return `refs/xw-testhub/fetched/${repo}/`;
  }

  function enabledFor(repo) {
    if (typeof repoPathFor !== 'function') return false;
    try { return Boolean(repoPathFor(repo) && remoteOf(repo)); } catch { return false; }
  }

  async function fetchOne(repo, seedPath, url, branch) {
    if (!isValidBranch(branch)) {
      throw Object.assign(new Error(`非法分支名：${String(branch).slice(0, 80)}`), { permanent: true });
    }
    const prefix = refPrefixFor(repo);
    const dst = `${prefix}${branch}`;
    return enqueueKeyedSerial(`${seedPath}
${dst}`, async () => {
      for (let attempt = 1; ; attempt++) {
        try {
          await runGitAuth([
            'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules',
            '--', url, `+refs/heads/${branch}:${dst}`,
          ], {
            cwd: seedPath,
            token: getToken(),
            askpassDir,
            timeoutMs: 180_000,
          });
          break;
        } catch (err) {
          const msg = String(err?.message || err);
          if (/cannot lock ref|Unable to create .*\.lock|File exists.*\.lock/i.test(msg) && attempt < 3) {
            await sleepImpl(250 * attempt);
            continue;
          }
          if (/couldn'?t find remote ref|could not find remote ref|does not match any/i.test(msg)) {
            throw Object.assign(new Error(`分支在远端不存在（请先 git push 到远端）：${branch}`), { permanent: true });
          }
          throw Object.assign(new Error(`从远端拉取分支 ${branch} 失败：${msg.slice(0, 240)}`), { permanent: err?.permanent === true });
        }
      }
      const rev = await runGitAuth(['rev-parse', '--verify', '--quiet', `${dst}^{commit}`], {
        cwd: seedPath, askpassDir, timeoutMs: 30_000,
      });
      const sha = rev.stdout.trim();
      if (!/^[a-f0-9]{40}$/.test(sha)) {
        throw Object.assign(new Error(`分支 ${branch} 未解析到有效提交`), { permanent: true });
      }
      return { branch, sha };
    });
  }

  /** 拉取 branches 到 seed 的 fetched 命名空间；返回 Map<branch, sha>。 */
  async function ensureBranches(repo, branches) {
    const list = [...new Set(Array.isArray(branches) ? branches : [])];
    if (!list.length) return new Map();
    if (!enabledFor(repo)) throw Object.assign(new Error(`仓库 ${repo} 未配置服务端分支远端`), { permanent: true });
    const seedPath = repoPathFor(repo);
    const url = remoteOf(repo);
    const out = new Map();
    let cursor = 0;
    const workers = Array.from({ length: Math.min(Math.max(1, maxConcurrency), list.length) }, async () => {
      for (;;) {
        const i = cursor++;
        if (i >= list.length) return;
        const r = await fetchOne(repo, seedPath, url, list[i]);
        out.set(r.branch, r.sha);
      }
    });
    await Promise.all(workers);
    return out;
  }

  /**
   * 生成仅用于 plan / branchHead 的只读配置视图：refPrefix 指向 refs/xw-testhub/fetched/<repo>/，
   * 且关闭 checkout.mjs 内部的二次 fetch（对象已由 ensureBranches 拉入同一 seed 对象库）。
   */
  function scopedCheckoutConfig(checkoutConfig, repo) {
    if (!enabledFor(repo)) return checkoutConfig;
    const repos = checkoutConfig?.repos?.[repo];
    if (!repos) return checkoutConfig;
    return {
      ...checkoutConfig,
      repos: {
        ...checkoutConfig.repos,
        [repo]: { ...repos, remote: null, refPrefix: refPrefixFor(repo) },
      },
    };
  }

  return { enabledFor, refPrefixFor, ensureBranches, scopedCheckoutConfig };
}
