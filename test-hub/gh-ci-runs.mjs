/**
 * GitHub 原生公开 CI 结果回收器（松耦合，方向严格单向：TestHub Hub → GitHub 官方 API）。
 * - 只由 Hub 主动调用 GitHub REST API：workflow_dispatch 触发、runs/jobs 状态轮询、job 纯文本日志下载；
 * - 从日志里的 XW_HOST_CHUNK / XW_RESULT_CHUNK 重组 CPU/内存/GPU 与按测试文件聚合的结果，写入 unit_runs（与物理机同表同构）；
 * - ETag/304、single-flight、TTL 与失败退避；GitHub token 只存于 Hub 侧请求头，不写入任何快照/日志；
 * - 302 下载日志跳转地址时不携带 Authorization 请求头（GitHub 预签名 blob URL 自带签名，令牌绝不外泄给第三方域）。
 */
import { parseMarkerChunks, sanitizeResultSummary } from './ci-summary.mjs';

const DEFAULT_API_BASE = 'https://api.github.com';
const GITHUB_API_VERSION = '2022-11-28';
const MAX_LOG_BYTES = 32 * 1024 * 1024;
const MAX_RUNS = 20;
const MAX_LOG_FETCH_PER_CYCLE = 6;

const SAFE_SUITE = new Set(['unit', 'playwright', 'game-unit', 'server-unit', 'test-hub', 'all']);

function cleanModel(value) {
  if (!value || typeof value !== 'object') return null;
  const model = typeof value.model === 'string' ? value.model.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 160) : '';
  if (!model) return null;
  const kind = ['discrete', 'integrated', 'virtual', 'unknown'].includes(value.kind) ? value.kind : 'unknown';
  return { model, kind };
}

export function createGhCiReader({
  config,
  fetchImpl,
  history,
  nowImpl = () => Date.now(),
  runsTtlMs = 15_000,
  idleTtlMs = 30_000,
} = {}) {
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : (url, opts) => globalThis.fetch(url, opts);
  const resolveHistory = typeof history === 'function' ? history : () => history;

  const runsById = new Map(); // runId -> { run, jobs: Map(jobId -> jobEntry), jobsFetchedAt }
  let lastFetchAt = 0;
  let nextAllowedAt = 0;
  let lastAttemptAt = 0;
  let ok = false;
  let stale = false;
  let errorCode = null;
  let inflight = null;
  let failures = 0;
  let etag = null;

  function resolveConfig() {
    let raw = null;
    try { raw = typeof config === 'function' ? config() : config; } catch { raw = null; }
    const c = raw && typeof raw === 'object' ? raw : {};
    const token = typeof c.token === 'string' ? c.token : '';
    const owner = typeof c.owner === 'string' && c.owner ? c.owner : 'RockyLOMO';
    const repo = typeof c.repo === 'string' && c.repo ? c.repo : '';
    const workflowId = typeof c.workflowId === 'string' && c.workflowId ? c.workflowId : 'test.yml';
    const apiBase = typeof c.apiBase === 'string' && c.apiBase.startsWith('https://') ? c.apiBase.replace(/\/+$/, '') : DEFAULT_API_BASE;
    return { token, owner, repo, workflowId, apiBase, configured: Boolean(token && owner && repo && workflowId) };
  }

  async function apiGetText(cfg, path, { auth = true, extraHeaders = {}, redirect = 'manual' } = {}) {
    const url = path.startsWith('http') ? path : `${cfg.apiBase}${path}`;
    const headers = { accept: 'application/vnd.github+json', 'x-github-api-version': GITHUB_API_VERSION, ...extraHeaders };
    if (auth) headers.authorization = `Bearer ${cfg.token}`;
    const res = await doFetch(url, { method: 'GET', headers, redirect, signal: AbortSignal.timeout(20_000) });
    return res;
  }

  async function apiGetJson(cfg, path, headers = {}) {
    const res = await apiGetText(cfg, path, { extraHeaders: headers });
    if (res.status !== 200) {
      const err = new Error(`HTTP_${res.status}`);
      err.code = `HTTP_${res.status}`;
      throw err;
    }
    return res.json();
  }

  async function downloadJobLogText(cfg, jobId) {
    const path = `/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/actions/jobs/${encodeURIComponent(String(jobId))}/logs`;
    let res = await apiGetText(cfg, path, { extraHeaders: { accept: 'application/vnd.github+json' } });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers && typeof res.headers.get === 'function' ? res.headers.get('location') : null;
      if (!loc || !/^https:\/\//.test(loc)) throw new Error('LOG_REDIRECT_INVALID');
      // 关键：跳转 URL（GitHub 预签名存储地址）绝不携带 GitHub token
      const res2 = await doFetch(loc, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(25_000) });
      if (!res2.ok) {
        const err = new Error(`HTTP_${res2.status}`);
        err.code = `HTTP_${res2.status}`;
        throw err;
      }
      const buf = Buffer.from(await res2.arrayBuffer());
      return buf.subarray(0, MAX_LOG_BYTES).toString('utf8');
    }
    if (res.status === 404) return '';
    if (!res.ok) {
      const err = new Error(`HTTP_${res.status}`);
      err.code = `HTTP_${res.status}`;
      throw err;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.subarray(0, MAX_LOG_BYTES).toString('utf8');
  }

  function toMs(v) {
    if (!v) return null;
    const t = typeof v === 'number' ? v : Date.parse(v);
    return Number.isFinite(t) ? Math.round(t) : null;
  }

  function projectJob(j, prev) {
    const base = {
      id: Number(j.id) || 0,
      runAttempt: Number(j.run_attempt) || 1,
      name: String(j.name || '').slice(0, 200),
      status: String(j.status || 'unknown'),
      conclusion: j.conclusion ? String(j.conclusion).slice(0, 40) : null,
      startedAt: j.started_at || null,
      completedAt: j.completed_at || null,
      htmlUrl: typeof j.html_url === 'string' && j.html_url.startsWith('https://github.com/') ? j.html_url : null,
      runnerName: typeof j.runner_name === 'string' ? j.runner_name.slice(0, 80) : null,
    };
    const keep = prev && prev.runAttempt === base.runAttempt ? prev : null;
    return {
      ...base,
      host: keep?.host ?? null,
      hostChecked: keep?.hostChecked ?? false,
      harvested: keep?.harvested ?? false,
      importedFiles: keep?.importedFiles ?? 0,
    };
  }

  function importJobSummary(run, jobEntry, summary) {
    const h = resolveHistory();
    if (!h || typeof h.recordUnitRuns !== 'function' || !summary || !summary.items.length) return 0;
    const jobEnd = toMs(jobEntry.completedAt) || Date.now();
    const rows = summary.items.map((it) => ({
      runKey: `ghci:${run.id}:${jobEntry.id}:${it.file}`,
      unitId: `gh:${it.file}`.slice(0, 200),
      jobId: `ghci:${run.id}`,
      attempt: jobEntry.runAttempt || 1,
      machineId: 'ga-ci',
      machineKind: 'ga',
      status: it.status,
      kind: it.kind || summary.kind || 'test',
      file: it.file,
      files: [it.file],
      branch: run.headBranch || null,
      sha: run.headSha || null,
      startedAt: summary.durationMs > 0 ? Math.max(0, jobEnd - Math.max(summary.durationMs, it.durationMs)) : (toMs(jobEntry.startedAt) || jobEnd),
      finishedAt: jobEnd,
      durationMs: it.durationMs || null,
      totalCount: it.totalCount,
      passedCount: it.passedCount,
      failedCount: it.failedCount,
      error: it.error,
      gpuModel: summary.host?.gpu?.model || jobEntry.host?.gpu?.model || null,
      externalUrl: jobEntry.htmlUrl || run.htmlUrl || null,
    }));
    h.recordUnitRuns(rows);
    return rows.length;
  }

  async function doRefresh(cfg) {
    lastAttemptAt = nowImpl();
    const path = `/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/actions/workflows/${encodeURIComponent(cfg.workflowId)}/runs?per_page=${MAX_RUNS}`;
    const res = await apiGetText(cfg, path, { extraHeaders: etag ? { 'if-none-match': etag } : {} });
    if (res.status === 304) {
      lastFetchAt = nowImpl();
      stale = false; ok = true; errorCode = null; failures = 0; nextAllowedAt = 0;
      return;
    }
    if (res.status !== 200) {
      const err = new Error(`HTTP_${res.status}`);
      err.code = `HTTP_${res.status}`;
      throw err;
    }
    const tag = res.headers && typeof res.headers.get === 'function' ? res.headers.get('etag') : null;
    if (tag) etag = String(tag);
    const body = await res.json();
    const list = Array.isArray(body?.workflow_runs) ? body.workflow_runs.slice(0, MAX_RUNS) : [];

    const keepIds = new Set();
    for (const raw of list) {
      const id = Number(raw.id) || 0;
      if (!id) continue;
      keepIds.add(id);
      let bucket = runsById.get(id);
      if (!bucket) {
        bucket = { jobs: new Map(), jobsFetchedAt: 0 };
        runsById.set(id, bucket);
      }
      bucket.run = {
        id,
        runNumber: Number(raw.run_number) || 0,
        runAttempt: Number(raw.run_attempt) || 1,
        status: String(raw.status || 'unknown'),
        conclusion: raw.conclusion ? String(raw.conclusion).slice(0, 40) : null,
        event: String(raw.event || '').slice(0, 40),
        title: String(raw.display_title || raw.name || '').slice(0, 140),
        headBranch: raw.head_branch ? String(raw.head_branch).slice(0, 120) : null,
        headSha: raw.head_sha ? String(raw.head_sha).slice(0, 40) : null,
        createdAt: raw.created_at || null,
        updatedAt: raw.updated_at || null,
        htmlUrl: typeof raw.html_url === 'string' && raw.html_url.startsWith('https://github.com/') ? raw.html_url : null,
      };
    }
    for (const key of [...runsById.keys()]) if (!keepIds.has(key)) runsById.delete(key);

    // 拉 jobs 列表：活跃 run 每次刷新，已完成 run 在全部 job 回收完之前补拉
    for (const bucket of runsById.values()) {
      const runDone = bucket.run.status === 'completed';
      const allDone = runDone && [...bucket.jobs.values()].length > 0 && [...bucket.jobs.values()].every((j) => j.harvested);
      if (allDone) continue;
      if (bucket.jobsFetchedAt && nowImpl() - bucket.jobsFetchedAt < runsTtlMs) continue;
      try {
        const jobsBody = await apiGetJson(cfg, `/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/actions/runs/${bucket.run.id}/jobs?per_page=100`);
        const listJobs = Array.isArray(jobsBody?.jobs) ? jobsBody.jobs : [];
        const seen = new Set();
        for (const j of listJobs) {
          const jid = Number(j.id) || 0;
          if (!jid) continue;
          seen.add(jid);
          bucket.jobs.set(jid, projectJob(j, bucket.jobs.get(jid)));
        }
        for (const jid of [...bucket.jobs.keys()]) if (!seen.has(jid)) bucket.jobs.delete(jid);
        bucket.jobsFetchedAt = nowImpl();
      } catch { /* 单轮 jobs 失败下轮重试 */ }
    }

    // 收集本轮需要下载日志的 job（最多 MAX_LOG_FETCH_PER_CYCLE 个，串行温和拉取）
    const pending = [];
    for (const bucket of runsById.values()) {
      for (const entry of bucket.jobs.values()) {
        const needFinal = entry.status === 'completed' && !entry.harvested;
        const needHost = entry.status !== 'completed' && !entry.hostChecked;
        if (needFinal || needHost) pending.push({ bucket, entry, needFinal });
      }
    }
    pending.sort((a, b) => Number(b.needFinal) - Number(a.needFinal) || b.bucket.run.id - a.bucket.run.id);
    for (const item of pending.slice(0, MAX_LOG_FETCH_PER_CYCLE)) {
      const { bucket, entry, needFinal } = item;
      try {
        const text = await downloadJobLogText(cfg, entry.id);
        const host = parseMarkerChunks(text, 'HOST');
        if (host && typeof host === 'object') {
          const cpus = Number(host.cpus);
          entry.host = {
            cpuModel: typeof host.cpuModel === 'string' ? host.cpuModel.slice(0, 120) : null,
            cpus: Number.isInteger(cpus) && cpus > 0 ? cpus : null,
            memTotalMb: Number.isFinite(Number(host.memTotalMb)) ? Math.round(Number(host.memTotalMb)) : null,
            platform: typeof host.platform === 'string' ? host.platform.slice(0, 32) : null,
            gpu: cleanModel(host.gpu),
          };
        }
        entry.hostChecked = true;
        if (needFinal) {
          const rawSummary = parseMarkerChunks(text, 'RESULT');
          const summary = sanitizeResultSummary(rawSummary);
          entry.importedFiles = summary ? importJobSummary(bucket.run, entry, summary) : 0;
          entry.harvested = true;
        }
      } catch {
        // 日志尚未生成/网络抖动：本轮跳过，下轮重试（不设死 harvested）
      }
    }

    lastFetchAt = nowImpl();
    ok = true; stale = false; errorCode = null; failures = 0; nextAllowedAt = 0;
  }

  async function refresh() {
    const cfg = resolveConfig();
    if (!cfg.configured) return getSnapshot();
    if (inflight) return inflight;
    if (nowImpl() < nextAllowedAt) return getSnapshot();
    inflight = (async () => {
      try {
        await doRefresh(cfg);
      } catch (error) {
        failures += 1;
        errorCode = typeof error?.code === 'string' ? error.code : 'NETWORK';
        stale = runsById.size > 0;
        ok = false;
        nextAllowedAt = nowImpl() + Math.min(5 * 60_000, 20_000 * Math.pow(2, Math.min(4, failures - 1)));
      } finally {
        inflight = null;
      }
      return getSnapshot();
    })();
    return inflight;
  }

  function tick() {
    const cfg = resolveConfig();
    if (!cfg.configured || inflight || nowImpl() < nextAllowedAt) return;
    const anyActive = [...runsById.values()].some((b) => b.run.status !== 'completed' || [...b.jobs.values()].some((j) => !j.harvested));
    const ttl = anyActive ? runsTtlMs : idleTtlMs;
    if (lastFetchAt && nowImpl() - lastFetchAt < ttl) return;
    void refresh().catch(() => {});
  }

  function getSnapshot() {
    const cfg = resolveConfig();
    const runs = [...runsById.values()]
      .map((b) => ({
        ...b.run,
        jobs: [...b.jobs.values()].map((j) => ({ ...j })).sort((a, b) => a.id - b.id),
      }))
      .sort((a, b) => (Date.parse(b.createdAt || '') || 0) - (Date.parse(a.createdAt || '') || 0));
    let hostSummary = null;
    for (const r of runs) {
      for (const j of r.jobs) {
        if (j.host && (j.host.gpu || j.host.cpuModel) && (!hostSummary || (Date.parse(j.completedAt || j.startedAt || '') || 0) > (Date.parse(hostSummary.at || '') || 0))) {
          hostSummary = { ...j.host, at: j.completedAt || j.startedAt || r.createdAt, jobName: j.name, runId: r.id };
        }
      }
    }
    return {
      ok: cfg.configured ? ok : false,
      configured: cfg.configured,
      fetchedAt: lastFetchAt || null,
      stale,
      errorCode,
      workflowId: cfg.workflowId,
      repo: cfg.repo ? `${cfg.owner}/${cfg.repo}` : null,
      hostSummary,
      runs,
    };
  }

  async function trigger(input = {}) {
    const cfg = resolveConfig();
    if (!cfg.token) throw Object.assign(new Error('GitHub token 未配置，无法触发原生 CI'), { status: 400, code: 'NO_GH_TOKEN' });
    const suite = String(input?.suite ?? 'unit');
    if (!SAFE_SUITE.has(suite)) throw Object.assign(new Error('suite 不在允许范围内（unit/playwright/game-unit/server-unit/test-hub/all）'), { status: 400, code: 'INVALID_REQUEST' });
    const shardsRaw = input?.shards === undefined ? '4' : String(input.shards);
    if (!/^\d+$/.test(shardsRaw) || Number(shardsRaw) < 1 || Number(shardsRaw) > 32) {
      throw Object.assign(new Error('shards 必须是 1..32 的整数'), { status: 400, code: 'INVALID_REQUEST' });
    }
    const files = input?.files === undefined || input.files === null ? '' : String(input.files).trim();
    if (files.length > 2000 || !/^[\w.,\s/-]*$/.test(files) || files.includes('..')) {
      throw Object.assign(new Error('files 只能是空格或逗号分隔的测试文件路径'), { status: 400, code: 'INVALID_REQUEST' });
    }
    const ref = input?.ref === undefined || input.ref === '' ? 'main' : String(input.ref);
    if (!/^[A-Za-z0-9][A-Za-z0-9/._-]{0,199}$/.test(ref) || ref.includes('..')) {
      throw Object.assign(new Error('ref 分支名格式非法'), { status: 400, code: 'INVALID_REQUEST' });
    }

    const url = `${cfg.apiBase}/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/actions/workflows/${encodeURIComponent(cfg.workflowId)}/dispatches`;
    const res = await doFetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${cfg.token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': GITHUB_API_VERSION,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ ref, inputs: { suite, files, shards: shardsRaw } }),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status !== 204) {
      let detail = '';
      try { const j = await res.json(); detail = String(j?.message || '').slice(0, 200); } catch { /* ignore */ }
      throw Object.assign(new Error(`GitHub workflow_dispatch 失败（HTTP ${res.status}${detail ? `：${detail}` : ''}）`), { status: 502, code: 'GH_DISPATCH_FAILED' });
    }
    lastFetchAt = 0; // 下次 tick 立即拉新 run
    void refresh().catch(() => {});
    return { ok: true, repo: `${cfg.owner}/${cfg.repo}`, workflowId: cfg.workflowId, ref, inputs: { suite, files, shards: shardsRaw } };
  }

  return { tick, refresh, getSnapshot, trigger };
}
