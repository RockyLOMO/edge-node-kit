/**
 * TestHub GitHub Actions 运行记录只读缓存读取器。
 *
 * - getSnapshot() 同步返回内存快照（新顶层对象、新数组、新 run 对象），按需 lazy 触发后台刷新；
 * - 不使用 setInterval / 文件落盘 / 控制台打印 token，token 只出现在 Authorization 请求头；
 * - ETag + If-None-Match 支持 304；single-flight inflight 去重；403/429 与 5xx/网络异常退避并保留旧缓存；
 * - run 仅按白名单字段投影，slot 依次由标题、永久缓存、Jobs API（限流保护）与 recentDispatches 兜底解析。
 */

const DEFAULT_API_BASE = 'https://api.github.com';
const DEFAULT_WORKFLOW_ID = 'test.yml';
const GITHUB_API_VERSION = '2022-11-28';
const REQUEST_TIMEOUT_MS = 15_000;
const LIST_PER_PAGE = 30;
const MAX_RUNS = 30;
const JOBS_PER_PAGE = 10;
const MAX_JOBS_LOOKUPS_PER_REFRESH = 3;
const MIN_REMAINING_FOR_JOBS = 200;
const NEGATIVE_SLOT_TTL_MS = 10_000;
const DISPATCH_MATCH_WINDOW_MS = 5 * 60_000;
const RATE_LIMIT_FALLBACK_BACKOFF_MS = 60_000;
const RATE_LIMIT_EXTRA_BUFFER_MS = 2_000;
const FAILURE_BACKOFF_BASE_MS = 30_000;
const FAILURE_BACKOFF_MAX_MS = 5 * 60_000;
const MAX_RETRY_AFTER_SECONDS = 86_400;

const TITLE_SLOT_PATTERNS = [
  /^Build-([A-Za-z0-9._-]+)$/,
  /^TestHub GA\s+([A-Za-z0-9._-]+)$/,
  /^Cloud TestAgent \(([^)]+)\)$/,
];
const JOB_SLOT_PATTERNS = [
  /^Build ([A-Za-z0-9._-]+)$/,
  /^Cloud TestAgent \(([^)]+)\)$/,
];

export function parseGaSlotFromTitle(title) {
  if (typeof title !== 'string') return null;
  for (const pattern of TITLE_SLOT_PATTERNS) {
    const match = pattern.exec(title);
    if (match && match[1]) return match[1];
  }
  return null;
}

function safeUrl(value) {
  return typeof value === 'string' && value.startsWith('https://github.com/') ? value : null;
}

function headerValue(response, name) {
  const headers = response && response.headers;
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  if (typeof headers !== 'object') return null;
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) return headers[key];
  }
  return null;
}

function parseHeaderNumber(value) {
  if (value === null || value === undefined || String(value).trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function parseRateLimit(response, previous) {
  const remaining = parseHeaderNumber(headerValue(response, 'x-ratelimit-remaining'));
  const resetSec = parseHeaderNumber(headerValue(response, 'x-ratelimit-reset'));
  const nextRemaining = remaining !== null && remaining >= 0
    ? remaining
    : (previous ? previous.remaining : null);
  const nextResetAtMs = resetSec !== null && resetSec > 0 && resetSec < 1e11
    ? resetSec * 1000
    : (previous ? previous.resetAtMs : null);
  if (nextRemaining === null && nextResetAtMs === null) {
    return previous ? { ...previous } : null;
  }
  return { remaining: nextRemaining, resetAtMs: nextResetAtMs };
}

function computeRateLimitBackoff(response, now) {
  const candidates = [];
  const retryAfter = parseHeaderNumber(headerValue(response, 'retry-after'));
  if (retryAfter !== null && retryAfter >= 0 && retryAfter <= MAX_RETRY_AFTER_SECONDS) {
    candidates.push(now + retryAfter * 1000);
  }
  const resetSec = parseHeaderNumber(headerValue(response, 'x-ratelimit-reset'));
  if (resetSec !== null && resetSec > 0 && resetSec < 1e11) {
    candidates.push(resetSec * 1000);
  }
  if (candidates.length === 0) return now + RATE_LIMIT_FALLBACK_BACKOFF_MS;
  return Math.max(...candidates) + RATE_LIMIT_EXTRA_BUFFER_MS;
}

function computeFailureBackoff(consecutiveFailures) {
  const exponent = Math.max(0, consecutiveFailures - 1);
  return Math.min(FAILURE_BACKOFF_BASE_MS * Math.pow(2, exponent), FAILURE_BACKOFF_MAX_MS);
}

function baseHeaders(token) {
  return {
    accept: 'application/vnd.github+json',
    'x-github-api-version': GITHUB_API_VERSION,
    authorization: `Bearer ${token}`,
  };
}

function projectRun(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    id: Number(r.id),
    runNumber: Number(r.run_number) || 0,
    runAttempt: Number(r.run_attempt) || 1,
    title: String(r.display_title || r.name || '').slice(0, 200),
    status: String(r.status || 'unknown'),
    conclusion: r.conclusion == null ? null : String(r.conclusion),
    event: r.event ? String(r.event) : null,
    headBranch: r.head_branch ? String(r.head_branch) : null,
    headSha: r.head_sha ? String(r.head_sha) : null,
    createdAt: String(r.created_at || ''),
    updatedAt: String(r.updated_at || ''),
    htmlUrl: safeUrl(r.html_url),
    slot: null,
  };
}

function matchDispatchSlot(item, dispatches) {
  const createdMs = Date.parse(item.createdAt);
  if (!Number.isFinite(createdMs)) return null;
  let bestSlot = null;
  let bestDiff = Infinity;
  for (const entry of dispatches) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.slot === undefined || entry.slot === null || entry.slot === '') continue;
    const atMs = Number(entry.atMs);
    if (!Number.isFinite(atMs)) continue;
    const diff = Math.abs(createdMs - atMs);
    if (diff < DISPATCH_MATCH_WINDOW_MS && diff < bestDiff) {
      bestDiff = diff;
      bestSlot = String(entry.slot);
    }
  }
  return bestSlot;
}

export function createGhRunsReader({
  config,
  fetchImpl,
  recentDispatches = () => [],
  ttlMs = 20_000,
  nowImpl = () => Date.now(),
} = {}) {
  const doFetch = typeof fetchImpl === 'function'
    ? fetchImpl
    : (url, opts) => globalThis.fetch(url, opts);

  let runs = [];
  let fetchedAt = null;
  let lastAttemptAt = null;
  let stale = false;
  let ok = false;
  let errorCode = null;
  let rateLimit = null;
  let etag = null;
  let inflight = null;
  let backoffUntil = 0;
  let failures = 0;

  // key `${id}:${runAttempt}` -> 正向永久缓存；负向缓存只保留 10s 供 Jobs 查询去重。
  const slotCache = new Map();
  const slotMissUntil = new Map();

  function resolveConfig() {
    let raw;
    try {
      raw = typeof config === 'function' ? config() : config;
    } catch {
      raw = null;
    }
    const c = raw && typeof raw === 'object' ? raw : {};
    const token = typeof c.token === 'string' ? c.token : '';
    const owner = c.owner === undefined || c.owner === null ? '' : String(c.owner);
    const repo = c.repo === undefined || c.repo === null ? '' : String(c.repo);
    const workflowId = c.workflowId === undefined || c.workflowId === null || c.workflowId === ''
      ? DEFAULT_WORKFLOW_ID
      : String(c.workflowId);
    const rawBase = typeof c.apiBase === 'string' && c.apiBase.trim() !== ''
      ? c.apiBase.trim()
      : DEFAULT_API_BASE;
    const apiBase = rawBase.replace(/\/+$/, '') || DEFAULT_API_BASE;
    return { token, owner, repo, workflowId, apiBase, configured: Boolean(token && owner && repo) };
  }

  function buildSnapshot(configured) {
    if (!configured) {
      return {
        ok: false,
        configured: false,
        fetchedAt: null,
        stale: false,
        errorCode: null,
        rateLimit: null,
        active: [],
        completed: [],
      };
    }
    const active = [];
    const completed = [];
    for (const r of runs) {
      if (r.status === 'completed') completed.push({ ...r });
      else active.push({ ...r });
    }
    return {
      ok,
      configured: true,
      fetchedAt,
      stale,
      errorCode,
      rateLimit: rateLimit ? { ...rateLimit } : null,
      active,
      completed,
    };
  }

  function recordFailure(code, now, response = null) {
    lastAttemptAt = now;
    failures += 1;
    backoffUntil = now + computeFailureBackoff(failures);
    stale = true;
    ok = false;
    errorCode = code;
    if (response) rateLimit = parseRateLimit(response, rateLimit);
  }

  async function fetchSlotFromJobs(cfg, rawId) {
    const repoBase = `${cfg.apiBase}/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}`;
    const url = `${repoBase}/actions/runs/${encodeURIComponent(String(rawId))}/jobs?per_page=${JOBS_PER_PAGE}`;
    try {
      const response = await doFetch(url, {
        method: 'GET',
        headers: baseHeaders(cfg.token),
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response || response.status !== 200 || typeof response.json !== 'function') {
        return { queried: false, slot: null };
      }
      const body = await response.json();
      if (!body || !Array.isArray(body.jobs)) return { queried: false, slot: null };
      for (const job of body.jobs) {
        if (!job || typeof job.name !== 'string') continue;
        for (const pattern of JOB_SLOT_PATTERNS) {
          const match = pattern.exec(job.name);
          if (match && match[1]) return { queried: true, slot: match[1] };
        }
      }
      return { queried: true, slot: null };
    } catch {
      return { queried: false, slot: null };
    }
  }

  async function resolveSlots(cfg, rawRuns) {
    const projected = rawRuns.slice(0, MAX_RUNS).map(projectRun);

    // ① 标题解析（写入永久缓存）→ ② 内存 slotCache。
    for (const item of projected) {
      const key = `${item.id}:${item.runAttempt}`;
      const fromTitle = parseGaSlotFromTitle(item.title);
      if (fromTitle) {
        item.slot = fromTitle;
        slotCache.set(key, fromTitle);
        continue;
      }
      const cached = slotCache.get(key);
      if (cached) item.slot = cached;
    }

    // ③ 剩余额度充足时，仅对活跃且未知 slot 的最新至多 3 个 run 查 Jobs（负结果缓存 10s）。
    const remaining = rateLimit && typeof rateLimit.remaining === 'number' ? rateLimit.remaining : null;
    if (remaining !== null && remaining >= MIN_REMAINING_FOR_JOBS) {
      const now = nowImpl();
      const candidates = [];
      for (let i = 0; i < projected.length; i++) {
        const item = projected[i];
        if (item.slot || item.status === 'completed') continue;
        const key = `${item.id}:${item.runAttempt}`;
        const missUntil = slotMissUntil.get(key) || 0;
        if (missUntil > now) continue;
        const createdMs = Date.parse(item.createdAt);
        const rawId = rawRuns[i] && typeof rawRuns[i] === 'object' && rawRuns[i].id !== undefined
          ? rawRuns[i].id
          : item.id;
        candidates.push({
          index: i,
          item,
          key,
          rawId,
          sortMs: Number.isFinite(createdMs) ? createdMs : 0,
        });
      }
      candidates.sort((a, b) => (b.sortMs - a.sortMs) || (b.item.id - a.item.id) || (a.index - b.index));
      const chosen = candidates.slice(0, MAX_JOBS_LOOKUPS_PER_REFRESH);
      await Promise.all(chosen.map(async (cand) => {
        const result = await fetchSlotFromJobs(cfg, cand.rawId);
        if (result.slot) {
          cand.item.slot = result.slot;
          slotCache.set(cand.key, result.slot);
          slotMissUntil.delete(cand.key);
        } else if (result.queried) {
          slotMissUntil.set(cand.key, nowImpl() + NEGATIVE_SLOT_TTL_MS);
        }
      }));
      if (slotMissUntil.size > 500) {
        const nowCleanup = nowImpl();
        for (const [k, exp] of slotMissUntil) {
          if (exp <= nowCleanup) slotMissUntil.delete(k);
        }
      }
    }

    // ④ 仍无 slot 时按 recentDispatches 时间窗兜底（不写永久缓存，保留后续 Jobs 精确解析机会）。
    if (projected.some((r) => !r.slot) && typeof recentDispatches === 'function') {
      let dispatches = [];
      try {
        const value = recentDispatches();
        if (Array.isArray(value)) dispatches = value;
      } catch {
        dispatches = [];
      }
      if (dispatches.length) {
        for (const item of projected) {
          if (item.slot) continue;
          item.slot = matchDispatchSlot(item, dispatches);
        }
      }
    }

    return projected;
  }

  async function doRefresh(cfg) {
    const repoBase = `${cfg.apiBase}/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}`;
    const url = `${repoBase}/actions/workflows/${encodeURIComponent(cfg.workflowId)}/runs?per_page=${LIST_PER_PAGE}&page=1`;
    const headers = baseHeaders(cfg.token);
    if (etag) headers['if-none-match'] = etag;

    lastAttemptAt = nowImpl();
    let response;
    try {
      response = await doFetch(url, {
        method: 'GET',
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      recordFailure('NETWORK', nowImpl());
      return;
    }

    const status = response && typeof response.status === 'number' ? response.status : 0;
    if (status === 304) {
      const now = nowImpl();
      lastAttemptAt = now;
      fetchedAt = now;
      stale = false;
      ok = true;
      errorCode = null;
      failures = 0;
      backoffUntil = 0;
      rateLimit = parseRateLimit(response, rateLimit);
      const nextEtag = headerValue(response, 'etag');
      if (nextEtag) etag = String(nextEtag);
      return;
    }

    if (status === 200) {
      let body;
      try {
        body = response && typeof response.json === 'function' ? await response.json() : null;
      } catch {
        recordFailure('INVALID_RESPONSE', nowImpl());
        return;
      }
      if (!body || !Array.isArray(body.workflow_runs)) {
        recordFailure('INVALID_RESPONSE', nowImpl());
        return;
      }
      rateLimit = parseRateLimit(response, rateLimit);
      const nextEtag = headerValue(response, 'etag');
      if (nextEtag) etag = String(nextEtag);
      const nextRuns = await resolveSlots(cfg, body.workflow_runs);
      runs = nextRuns;
      const now = nowImpl();
      fetchedAt = now;
      lastAttemptAt = now;
      stale = false;
      ok = true;
      errorCode = null;
      failures = 0;
      backoffUntil = 0;
      return;
    }

    if (status === 403 || status === 429) {
      const now = nowImpl();
      lastAttemptAt = now;
      rateLimit = parseRateLimit(response, rateLimit);
      backoffUntil = computeRateLimitBackoff(response, now);
      stale = true;
      ok = false;
      errorCode = status === 429 ? 'RATE_LIMITED' : 'HTTP_403';
      return;
    }

    recordFailure(status > 0 ? `HTTP_${status}` : 'NETWORK', nowImpl(), response);
  }

  function refresh() {
    const cfg = resolveConfig();
    if (!cfg.configured) return buildSnapshot(false);
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        // 先让出一次微任务，确保 inflight 同步赋值完成后再发起任何网络请求。
        await Promise.resolve();
        await doRefresh(cfg);
      } catch {
        recordFailure('NETWORK', nowImpl());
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
      if (ttlExpired && !inflight && now >= backoffUntil) {
        refresh().catch(() => {});
      }
    }
    return buildSnapshot(cfg.configured);
  }

  function invalidate() {
    return refresh();
  }

  return { getSnapshot, refresh, invalidate };
}
