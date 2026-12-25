/**
 * TestHub GitHub Actions 云端弹性槽触发策略与 GitHub workflow_dispatch 客户端。
 *
 * - 纯函数策略（normalizeGithubConfig / planCloudDispatches）不读写 server 内部状态、不落盘；
 * - dispatchWorkflow 仅发起 GitHub workflow_dispatch API，token 只走 Authorization 头，
 *   绝不进入错误消息、inputs 或任何返回摘要；
 * - 云端槽位一旦在线或仍有 running/reserved 租约即视为占用，绝不向同一槽并发派第二个 runner。
 */

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
const WORKFLOW_ID_RE = /^(?:[A-Za-z0-9._-]+\.ya?ml|\d+)$/;
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9/._-]{0,199}$/;
const SLOT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TOKEN_RE = /^[\x21-\x7e]{16,512}$/;

const DEFAULT_SLOTS = Object.freeze(['gh-01', 'gh-02', 'gh-03', 'gh-04', 'gh-05']);
const DEFAULT_API_BASE = 'https://api.github.com';
const DEFAULT_WORKFLOW_ID = 'test.yml';
const DEFAULT_REF = 'main';
const GITHUB_API_VERSION = '2022-11-28';
const DISPATCH_TIMEOUT_MS = 20_000;
const MAX_DETAIL_CHARS = 300;
const MAX_PER_DISPATCH = 8;

const isObject = (value) => value !== null && typeof value === 'object';

function clampInt(value, min, max, fallback) {
  const n = typeof value === 'number' ? value : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function validToken(value) {
  return typeof value === 'string' && TOKEN_RE.test(value) ? value : '';
}

function validRef(value) {
  if (typeof value !== 'string' || !REF_RE.test(value)) return false;
  if (value.includes('..') || value.endsWith('/') || value.endsWith('.lock')) return false;
  return true;
}

function normalizeSlots(rawSlots) {
  const out = [];
  const seen = new Set();
  if (Array.isArray(rawSlots)) {
    for (const item of rawSlots) {
      if (typeof item !== 'string' || !SLOT_RE.test(item) || seen.has(item)) continue;
      seen.add(item);
      out.push(item);
      if (out.length >= 32) break;
    }
  }
  return out.length ? out : [...DEFAULT_SLOTS];
}

function normalizeApiBase(value) {
  if (typeof value === 'string' && (value.startsWith('https://') || value.startsWith('http://127.0.0.1'))) {
    const stripped = value.replace(/\/+$/, '');
    if (stripped) return stripped;
  }
  return DEFAULT_API_BASE;
}

export function normalizeGithubConfig(raw, env = process.env) {
  const r = isObject(raw) && !Array.isArray(raw) ? raw : {};
  const e = isObject(env) ? env : {};
  const token = validToken(r.token) || validToken(e.TESTHUB_GH_TOKEN);
  return {
    enabled: r.enabled === true,
    owner: typeof r.owner === 'string' && OWNER_RE.test(r.owner) ? r.owner : '',
    repo: typeof r.repo === 'string' && REPO_RE.test(r.repo) && !r.repo.includes('..') ? r.repo : '',
    workflowId: typeof r.workflowId === 'string' && WORKFLOW_ID_RE.test(r.workflowId) ? r.workflowId : DEFAULT_WORKFLOW_ID,
    ref: validRef(r.ref) ? r.ref : DEFAULT_REF,
    apiBase: normalizeApiBase(r.apiBase),
    slots: normalizeSlots(r.slots),
    maxConcurrentRuns: clampInt(r.maxConcurrentRuns, 1, 32, 5),
    maxConcurrentJobs: clampInt(r.maxConcurrentJobs, 1, 256, 5),
    windowMinutes: clampInt(r.windowMinutes, 15, 360, 300),
    runnerConcurrency: clampInt(r.runnerConcurrency, 1, 8, 2),
    minDispatchIntervalMs: clampInt(r.minDispatchIntervalMs, 0, 300_000, 30_000),
    idleExitSeconds: clampInt(r.idleExitSeconds, 10, 600, 60),
    maxRunMinutes: clampInt(r.maxRunMinutes, 5, 360, 360),
    token,
  };
}

function leaseCount(value) {
  if (Array.isArray(value)) return value.length;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function isSlotOccupied(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.online === true) return true;
  // 心跳过期（online=false）但仍有未回收租约时同样视为占用，绝不重派同槽互踢 session。
  return leaseCount(node.running) + leaseCount(node.reserved) > 0;
}

function isCloudPendingUnit(unit) {
  if (!unit || typeof unit !== 'object' || unit.state !== 'pending') return false;
  if (unit.cloudEligible === true || unit.spec?.cloudEligible === true) return true;
  const labels = unit.requireLabels ?? unit.spec?.requireLabels;
  return Array.isArray(labels) && labels.includes('gh-runner');
}

export const DEFAULT_STARTUP_GRACE_MS = 180_000;

export function planCloudDispatches({ config, nodes = [], units = [], nowMs = Date.now(), lastDispatchAtMs = 0, recentDispatches = [], startupGraceMs = DEFAULT_STARTUP_GRACE_MS } = {}) {
  const c = normalizeGithubConfig(config);
  if (!c.enabled) return { toTrigger: [], reason: 'disabled' };
  if (!c.token) return { toTrigger: [], reason: 'no-token' };

  const now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  const last = typeof lastDispatchAtMs === 'number' && Number.isFinite(lastDispatchAtMs) ? lastDispatchAtMs : 0;
  if (last > 0 && now - last < c.minDispatchIntervalMs) {
    return { toTrigger: [], reason: 'interval-hold' };
  }

  // 启动保护窗口：已 dispatch 但 VM 仍在装依赖/尚未连上 Hub 的槽位视为启动中（占用池容量，不重复触发）。
  const startingSlots = new Set();
  if (Array.isArray(recentDispatches) && startupGraceMs > 0) {
    for (const d of recentDispatches) {
      if (!d || typeof d.slot !== 'string' || !Number.isFinite(d.atMs)) continue;
      const age = now - d.atMs;
      if (age >= 0 && age < startupGraceMs) startingSlots.add(d.slot);
    }
  }

  const nodeList = Array.isArray(nodes) ? nodes : [];
  const freeSlots = [];
  let occupiedCount = 0;
  for (const slot of c.slots) {
    let found = null;
    for (const n of nodeList) {
      if (n && typeof n === 'object' && n.machineId === slot) { found = n; break; }
    }
    if (found && isSlotOccupied(found)) {
      occupiedCount += 1;
    } else if (startingSlots.has(slot)) {
      occupiedCount += 1;
    } else {
      freeSlots.push(slot);
    }
  }

  const unitList = Array.isArray(units) ? units : [];
  let pendingCloud = 0;
  for (const u of unitList) if (isCloudPendingUnit(u)) pendingCloud += 1;

  if (pendingCloud === 0) return { toTrigger: [], reason: 'no-cloud-pending' };

  // 启动中的槽位至少能承接等量待跑任务，避免同一小批在首台 VM 尚在装环境时又重复拉起更多空跑 VM
  const startingCount = [...startingSlots].filter((s) => !nodeList.some((n) => n?.machineId === s && isSlotOccupied(n))).length;
  const need = Math.max(0, pendingCloud - startingCount);
  const room = Math.max(0, Math.min(c.maxConcurrentRuns, c.maxConcurrentJobs) - occupiedCount);
  const toTrigger = freeSlots.slice(0, Math.min(room, need, MAX_PER_DISPATCH));
  if (toTrigger.length === 0) return { toTrigger: [], reason: 'at-cap-or-no-free-slot' };
  return { toTrigger, reason: 'dispatch' };
}

function stringifyValues(inputs) {
  const out = Object.create(null);
  if (!isObject(inputs) || Array.isArray(inputs)) return out;
  for (const [key, value] of Object.entries(inputs)) {
    if (key === 'slot' || value === undefined) continue;
    out[key] = String(value);
  }
  return out;
}

function makeRedactor(token) {
  const encoded = token ? encodeURIComponent(token) : '';
  return (text) => {
    let s = String(text ?? '');
    if (token) {
      s = s.split(token).join('[redacted]');
      if (encoded && encoded !== token) s = s.split(encoded).join('[redacted]');
    }
    return s.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  };
}

export async function dispatchWorkflow({ config, slot, ref, inputs = {}, fetchImpl = globalThis.fetch } = {}) {
  const c = normalizeGithubConfig(config);
  if (typeof slot !== 'string' || !c.slots.includes(slot)) {
    const error = new Error('slot is not in configured github slots');
    error.code = 'INVALID_SLOT';
    throw error;
  }
  if (!c.token) {
    const error = new Error('GitHub token is not configured');
    error.code = 'NO_GH_TOKEN';
    throw error;
  }
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
  const redact = makeRedactor(c.token);
  const url = `${c.apiBase}/repos/${encodeURIComponent(c.owner)}/${encodeURIComponent(c.repo)}`
    + `/actions/workflows/${encodeURIComponent(c.workflowId)}/dispatches`;
  const payload = {
    ref: ref || c.ref,
    inputs: {
      slot,
      idle_seconds: String(c.idleExitSeconds),
      max_minutes: String(c.maxRunMinutes),
      window_minutes: String(c.windowMinutes),
      ...stringifyValues(inputs),
    },
  };

  let response;
  try {
    response = await doFetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${c.token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': GITHUB_API_VERSION,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(DISPATCH_TIMEOUT_MS),
    });
  } catch (cause) {
    const detail = redact(cause instanceof Error ? cause.message : String(cause ?? '')).slice(0, MAX_DETAIL_CHARS);
    const wrapped = new Error(redact(detail ? `GitHub dispatch request failed: ${detail}` : 'GitHub dispatch request failed'));
    wrapped.transient = true;
    throw wrapped;
  }

  const status = response && typeof response.status === 'number' ? response.status : 0;
  if (status === 204 || status === 201) return { ok: true, slot };

  let rawDetail = '';
  if (response && typeof response.text === 'function') {
    try { rawDetail = await response.text(); } catch { rawDetail = ''; }
  }
  const detail = redact(rawDetail).slice(0, MAX_DETAIL_CHARS);
  const message = status > 0
    ? `GitHub dispatch HTTP ${status}${detail ? `: ${detail}` : ''}`
    : `GitHub dispatch failed: invalid response${detail ? ` (${detail})` : ''}`;
  const error = new Error(redact(message));
  if (status > 0) error.status = status;
  error.transient = status === 0 || status === 429 || status >= 500;
  throw error;
}
