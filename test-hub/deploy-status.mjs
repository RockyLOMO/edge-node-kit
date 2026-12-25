/**
 * 部署状态只读缓存读取器：查询主仓（游戏/后端与 TestHub 部署工作流）最近一次 workflow run 的状态与时间。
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
  { key: 'test-hub', label: 'test-hub', workflowId: 'deploy-test-hub.yml' },
]);

function projectRun(key, label, workflowId, raw) {
  if (!raw || typeof raw !== 'object') {
    return { key, label, workflowId, runNumber: null, status: 'none', conclusion: null, createdAt: null, updatedAt: null, headSha: null, htmlUrl: null };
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

  const items = new Map(); // key -> projected run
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
      items: targets.map((t) => ({ ...(items.get(t.key) ?? projectRun(t.key, t.label, t.workflowId, null)) })),
    };
  }

  async function fetchOne(cfg, target) {
    const url = `${cfg.apiBase}/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}`
      + `/actions/workflows/${encodeURIComponent(target.workflowId)}/runs?per_page=5&page=1`;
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
      return { ok: true, item: projectRun(target.key, target.label, target.workflowId, list[0] ?? null) };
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
