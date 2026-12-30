/**
 * 部署状态只读缓存读取器：查询主仓（游戏正式、游戏 dev 与 TestHub 部署工作流）最近一次 workflow run 的状态与时间。
 * - getSnapshot() 同步返回内存快照，按需 lazy 触发后台刷新；不使用 setInterval；
 * - ETag + If-None-Match 支持 304；single-flight inflight 去重；401/403/429/5xx/网络异常退避并保留旧缓存；
 * - token 只出现在 Authorization 请求头，绝不写入快照、错误或日志。
 */

const DEFAULT_API_BASE = 'https://api.github.com';
const GITHUB_API_VERSION = '2022-11-28';
const REQUEST_TIMEOUT_MS = 10_000;
const BACKOFF_MAX_MS = 5 * 60_000;
const BACKOFF_BASE_MS = 30_000;

const DEFAULT_TARGETS = Object.freeze([
  { key: 'game-server', label: 'game-server', workflowId: 'deploy-game.yml' },
  { key: 'game-server-dev', label: 'game-server-dev', workflowId: 'deploy-game-dev.yml' },
  { key: 'test-hub', label: 'test-hub', workflowId: 'deploy-test-hub.yml' },
]);

const DEV_RUN_TITLE_RE = /^Deploy game dev \((.+)\)$/;

/** 新版 deploy-game-dev.yml 的 run-name 为 "Deploy game dev (<目标分支>)"，直接从中取目标分支；旧 run 回退 head_branch。 */
function branchOfRun(raw) {
  const t = raw && (raw.display_title || raw.name) ? String(raw.display_title || raw.name) : '';
  const m = DEV_RUN_TITLE_RE.exec(t);
  if (m && m[1].trim()) return m[1].trim().slice(0, 120);
  return raw && raw.head_branch ? String(raw.head_branch).slice(0, 120) : null;
}

function projectRun(key, label, workflowId, raw) {
  if (!raw || typeof raw !== 'object') {
    return { key, label, workflowId, runNumber: null, status: 'none', conclusion: null, createdAt: null, updatedAt: null, headSha: null, branch: null, headBranch: null, event: null, htmlUrl: null };
  }
  return {
    key,
    label,
    workflowId,
    id: Number(raw.id) || null,
    runNumber: Number(raw.run_number) || null,
    status: String(raw.status || 'unknown'),
    conclusion: raw.conclusion == null ? null : String(raw.conclusion),
    createdAt: raw.created_at ? String(raw.created_at) : null,
    updatedAt: raw.updated_at ? String(raw.updated_at) : null,
    headSha: raw.head_sha ? String(raw.head_sha) : null,
    branch: branchOfRun(raw),
    headBranch: raw.head_branch ? String(raw.head_branch).slice(0, 120) : null,
    event: raw.event ? String(raw.event).slice(0, 40) : null,
    title: String(raw.display_title || raw.name || '').slice(0, 120),
    htmlUrl: typeof raw.html_url === 'string' && raw.html_url.startsWith('https://github.com/') ? raw.html_url : null,
  };
}

export function createDeployStatusReader({
  config,
  fetchImpl,
  targets = DEFAULT_TARGETS,
  ttlMs = 60_000,
  nowImpl = () => Date.now(),
} = {}) {
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : (url, opts) => globalThis.fetch(url, opts);

  const items = new Map(); // key -> projected run (最近一次 run，无论成功失败/进行中)
  const lastSuccess = new Map(); // key -> { headSha, updatedAt, runNumber }
  const etags = new Map();
  let fetchedAt = null;
  let lastAttemptAt = null;
  let stale = false;
  let ok = false;
  let errorCode = null;
  let inflight = null;
  let backoffUntil = 0;
  let failures = 0;

  function resolveConfig() {
    let raw = null;
    try { raw = typeof config === 'function' ? config() : config; } catch { raw = null; }
    const c = raw && typeof raw === 'object' ? raw : {};
    const token = typeof c.token === 'string' ? c.token : '';
    const owner = typeof c.owner === 'string' ? c.owner : 'RockyLOMO';
    const repo = typeof c.repo === 'string' && c.repo ? c.repo : 'xiaowang';
    const apiBase = typeof c.apiBase === 'string' && c.apiBase.startsWith('https://') ? c.apiBase.replace(/\/+$/, '') : DEFAULT_API_BASE;
    return { token, owner, repo, apiBase, configured: Boolean(token && owner && repo) };
  }

  function buildSnapshot(configured) {
    return {
      ok: configured ? ok : false,
      configured,
      fetchedAt,
      stale: configured ? stale : false,
      errorCode: configured ? errorCode : null,
      items: targets.map((t) => ({
        ...(items.get(t.key) ?? projectRun(t.key, t.label, t.workflowId, null)),
        lastSuccess: lastSuccess.get(t.key) ?? null,
      })),
    };
  }

  async function fetchOne(cfg, target) {
    const url = `${cfg.apiBase}/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}`
      + `/actions/workflows/${encodeURIComponent(target.workflowId)}/runs?per_page=10&page=1`;
    const headers = {
      accept: 'application/vnd.github+json',
      'x-github-api-version': GITHUB_API_VERSION,
      authorization: `Bearer ${cfg.token}`,
    };
    const prevEtag = etags.get(target.key);
    if (prevEtag) headers['if-none-match'] = prevEtag;

    const response = await doFetch(url, { method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    const status = response && typeof response.status === 'number' ? response.status : 0;
    if (status === 304) return { ok: true, unchanged: true };
    if (status === 200) {
      const body = await response.json();
      const list = body && Array.isArray(body.workflow_runs) ? body.workflow_runs : [];
      const etag = response.headers && typeof response.headers.get === 'function' ? response.headers.get('etag') : null;
      if (etag) etags.set(target.key, String(etag));
      const okRun = list.find((r) => r && r.status === 'completed' && r.conclusion === 'success') ?? null;
      const ls = okRun ? {
        headSha: okRun.head_sha ? String(okRun.head_sha) : null,
        branch: branchOfRun(okRun),
        headBranch: okRun.head_branch ? String(okRun.head_branch).slice(0, 120) : null,
        updatedAt: okRun.updated_at ? String(okRun.updated_at) : null,
        runNumber: Number(okRun.run_number) || null,
      } : null;
      return { ok: true, item: projectRun(target.key, target.label, target.workflowId, list[0] ?? null), lastSuccess: ls };
    }
    if (status === 404) {
      // workflow 尚未 push 到主仓或还没有任何运行记录：正常显示「尚未运行/未上线」
      return { ok: true, item: projectRun(target.key, target.label, target.workflowId, null) };
    }
    const err = new Error(`HTTP_${status || 'NETWORK'}`);
    err.code = status === 429 || status === 403 ? `HTTP_${status}` : `HTTP_${status || 'NETWORK'}`;
    throw err;
  }

  async function doRefresh(cfg) {
    lastAttemptAt = nowImpl();
    try {
      const results = await Promise.all(targets.map(async (t) => ({ target: t, result: await fetchOne(cfg, t) })));
      for (const { target, result } of results) {
        if (!result.unchanged && result.item) items.set(target.key, result.item);
        if (!result.unchanged && Object.hasOwn(result, 'lastSuccess')) {
          if (result.lastSuccess) lastSuccess.set(target.key, result.lastSuccess);
          else lastSuccess.delete(target.key);
        }
      }
      fetchedAt = nowImpl();
      stale = false;
      ok = true;
      errorCode = null;
      failures = 0;
      backoffUntil = 0;
    } catch (error) {
      failures += 1;
      const code = typeof error?.code === 'string' ? error.code : 'NETWORK';
      errorCode = code;
      stale = true;
      ok = false;
      const factor = Math.pow(2, Math.max(0, failures - 1));
      backoffUntil = nowImpl() + Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * factor);
    }
  }

  function refresh() {
    const cfg = resolveConfig();
    if (!cfg.configured) return Promise.resolve(buildSnapshot(false));
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        await Promise.resolve();
        await doRefresh(cfg);
      } catch {
        failures += 1;
        errorCode = 'NETWORK';
        stale = true;
        ok = false;
      } finally {
        inflight = null;
      }
      return buildSnapshot(resolveConfig().configured);
    })();
    return inflight;
  }

  function getSnapshot() {
    const cfg = resolveConfig();
    if (cfg.configured) {
      const now = nowImpl();
      const ttlExpired = lastAttemptAt === null || now - lastAttemptAt >= ttlMs;
      if (ttlExpired && !inflight && now >= backoffUntil) refresh().catch(() => {});
    }
    return buildSnapshot(cfg.configured);
  }

  return { getSnapshot, refresh, invalidate: refresh };
}

/**
 * 读取当前实际运行的 game-server /release.json（Hub 同机部署时默认打本机 127.0.0.1:4180，避免把最近一次失败的 workflow SHA 当成线上版本）。
 * 与部署记录一致：TTL 懒刷新、single-flight、短超时、任何错误静默保留旧值、绝不阻断 getSnapshot()。
 */
export function createGameReleaseReader({ url = 'http://127.0.0.1:4180/release.json', fetchImpl, ttlMs = 30_000, timeoutMs = 3_000, nowImpl = () => Date.now() } = {}) {
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : (u, opts) => globalThis.fetch(u, opts);
  let version = null;
  let appVersion = null;
  let fetchedAt = null;
  let lastAttemptAt = null;
  let inflight = null;

  function getSnapshot() {
    const now = nowImpl();
    if ((lastAttemptAt === null || now - lastAttemptAt >= ttlMs) && !inflight) {
      lastAttemptAt = now;
      inflight = (async () => {
        try {
          const res = await doFetch(url, {
            method: 'GET',
            headers: { accept: 'application/json' },
            cache: 'no-store',
            redirect: 'error',
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (res && res.status === 200 && typeof res.json === 'function') {
            const body = await res.json();
            version = body && typeof body.version === 'string' && body.version.length <= 80 ? body.version : null;
            appVersion = body && typeof body.appVersion === 'string' && body.appVersion.length <= 80 ? body.appVersion : null;
            fetchedAt = nowImpl();
          }
        } catch { /* 本地游戏服务重启中或尚未就绪：保留上次已知版本，不影响看板 */ } finally {
          inflight = null;
        }
      })();
      inflight.catch(() => { inflight = null; });
    }
    return { version, appVersion, fetchedAt };
  }

  return { getSnapshot, refresh: () => { lastAttemptAt = null; return getSnapshot(); } };
}
