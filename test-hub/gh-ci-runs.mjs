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

export const DEFAULT_GA_WEIGHT = 100;
export const GA_WEIGHT_MAX = 100_000;
export const DEFAULT_GA_MAX_PARALLEL = 5;
export const GA_MAX_PARALLEL_LIMIT = 20;

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
const WORKFLOW_ID_RE = /^(?:[A-Za-z0-9._-]+\.ya?ml|\d+)$/;
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9/._-]{0,199}$/;

/**
 * GA 原生公开 CI 配置归一化（唯一配置形态：公开仓目标 + ref + weight，默认权重 100）。
 * 不保留旧 WSS 槽位/并发池字段；weight=0 表示权重分配时不派 GA。
 */
export function normalizeGaCiConfig(raw = {}, env = process.env) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const e = env && typeof env === 'object' ? env : {};
  const tokR = typeof r.token === 'string' && /^[\x21-\x7e]{16,512}$/.test(r.token) ? r.token : '';
  const tokE = typeof e.TESTHUB_GH_TOKEN === 'string' && /^[\x21-\x7e]{16,512}$/.test(e.TESTHUB_GH_TOKEN) ? e.TESTHUB_GH_TOKEN : '';
  const owner = typeof r.owner === 'string' && OWNER_RE.test(r.owner) ? r.owner : 'RockyLOMO';
  const repo = typeof r.repo === 'string' && REPO_RE.test(r.repo) && !r.repo.includes('..') ? r.repo : 'edge-node-kit';
  const workflowId = typeof r.workflowId === 'string' && WORKFLOW_ID_RE.test(r.workflowId) ? r.workflowId : 'test.yml';
  const ref = typeof r.ref === 'string' && refValid(r.ref) ? r.ref : 'main';
  const weight = Number.isInteger(r.weight) && r.weight >= 0 && r.weight <= GA_WEIGHT_MAX ? r.weight : DEFAULT_GA_WEIGHT;
  const maxParallel = Number.isInteger(r.maxParallel) && r.maxParallel >= 1 && r.maxParallel <= GA_MAX_PARALLEL_LIMIT
    ? r.maxParallel : DEFAULT_GA_MAX_PARALLEL;
  const apiBase = typeof r.apiBase === 'string' && (r.apiBase.startsWith('https://') || r.apiBase.startsWith('http://127.0.0.1'))
    ? r.apiBase.replace(/\/+$/, '') : DEFAULT_API_BASE;
  const token = tokR || tokE;
  return { token, owner, repo, workflowId, ref, weight, maxParallel, apiBase, configured: Boolean(token && owner && repo && workflowId) };
}

function refValid(value) {
  return REF_RE.test(value) && !value.includes('..') && !value.endsWith('/') && !value.endsWith('.lock');
}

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
  pinnedRunIds = null,
  jobIdForRun = null,
  onUpdate = null,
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
  let lastListIds = [];

  function resolveConfig() {
    let raw = null;
    try { raw = typeof config === 'function' ? config() : config; } catch { raw = null; }
    return normalizeGaCiConfig(raw);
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
    // GitHub Job 刚转 completed 时日志归档有最终一致性延迟，/logs 常短暂返回 404：绝不能当空日志标记已回收，
    // 否则 harvested 一旦置 true 永不再拉（allDone 也会停刷该 run），对应文件结果永久丢失（实测批次 7db23001 两个 Job 共 6 文件被卡 blocked）。
    if (res.status === 404) {
      const err = new Error('HTTP_404');
      err.code = 'HTTP_404';
      throw err;
    }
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

  function projectJob(j, prev, runUpdatedAt) {
    // GitHub 偶发在 Job 刚转 completed 时 completed_at 仍为 null（最终一致性），且一旦日志已回收就不再重拉 jobs：
    // 优先保留已知 completed_at，缺失时退回 run.updated_at，避免已结束 GA 任务永远没有结束时间。
    const completedAt = j.completed_at
      || (prev && prev.completedAt ? prev.completedAt : null)
      || (j.status === 'completed' && runUpdatedAt ? runUpdatedAt : null);
    const base = {
      id: Number(j.id) || 0,
      runAttempt: Number(j.run_attempt) || 1,
      name: String(j.name || '').slice(0, 200),
      status: String(j.status || 'unknown'),
      conclusion: j.conclusion ? String(j.conclusion).slice(0, 40) : null,
      startedAt: j.started_at || null,
      completedAt: completedAt || null,
      htmlUrl: typeof j.html_url === 'string' && j.html_url.startsWith('https://github.com/') ? j.html_url : null,
      runnerName: typeof j.runner_name === 'string' ? j.runner_name.slice(0, 80) : null,
    };
    const keep = prev && prev.runAttempt === base.runAttempt ? prev : null;
    return {
      ...base,
      host: keep?.host ?? null,
      hostChecked: keep?.hostChecked ?? false,
      harvested: (base.status === 'completed' && base.conclusion === 'skipped') ? true : (keep?.harvested ?? false),
      importedFiles: keep?.importedFiles ?? 0,
    };
  }

  function importJobSummary(run, jobEntry, summary) {
    const h = resolveHistory();
    if (!h || typeof h.recordUnitRuns !== 'function' || !summary || !summary.items.length) return 0;
    const jobEnd = toMs(jobEntry.completedAt) || Date.now();
    let linkedJobId = null;
    if (typeof jobIdForRun === 'function') {
      try { linkedJobId = jobIdForRun(run.id); } catch { linkedJobId = null; }
    }
    const batchId = typeof linkedJobId === 'string' && linkedJobId ? linkedJobId : `ghci:${run.id}`;
    const rows = summary.items.map((it) => ({
      runKey: `ghci:${run.id}:${jobEntry.id}:${it.file}`,
      unitId: `gh:${it.file}`.slice(0, 200),
      jobId: batchId,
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
    if (res.status !== 200 && res.status !== 304) {
      const err = new Error(`HTTP_${res.status}`);
      err.code = `HTTP_${res.status}`;
      throw err;
    }
    // 304 只表示 run 列表没变，绝不代表 jobs/日志已回收完：必须继续走 jobs 刷新与日志补拉，
    // 否则稳态期（没有新 workflow run 时）每轮 304 提前 return 会让未回收 job 永久卡在 running/blocked。
    const notModified = res.status === 304;
    if (!notModified) {
      const tag = res.headers && typeof res.headers.get === 'function' ? res.headers.get('etag') : null;
      if (tag) etag = String(tag);
    }
    const body = notModified ? null : await res.json();
    const list = Array.isArray(body?.workflow_runs) ? body.workflow_runs.slice(0, MAX_RUNS) : [];
    if (!notModified) {
      lastListIds = list.map((raw) => Number(raw?.id) || 0).filter((id) => id > 0);
    }

    const keepIds = new Set(notModified ? lastListIds : []);
    const upsertRun = (raw) => {
      const id = Number(raw?.id) || 0;
      if (!id) return;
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
    };
    if (!notModified) for (const raw of list) upsertRun(raw);

    // Hub 统一批次关联的 run 即使在最近 MAX_RUNS 之外也单独按 ID 钉住跟踪，绝不因新 push 挤出而丢结果。
    let pinned = [];
    if (typeof pinnedRunIds === 'function') {
      try { pinned = [...(pinnedRunIds() ?? [])]; } catch { pinned = []; }
    }
    for (const rawId of pinned.slice(0, 200)) {
      const id = Number(rawId) || 0;
      if (!id) continue;
      const existing = runsById.get(id);
      // 已缓存 completed 的 run 元数据不可变：每轮重复串行拉 /runs/{id} 会白耗数十秒拖慢日志下载（大 Hub 历史批次多时尤其明显）
      if (existing && existing.run && existing.run.status === 'completed') { keepIds.add(id); continue; }
      if (keepIds.has(id)) continue;
      try {
        const single = await apiGetJson(cfg, `/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/actions/runs/${id}`);
        upsertRun(single);
      } catch { /* 单条拉取失败下轮重试 */ }
    }
    // 掉出最近列表且已不在 pinned 名单里的桶，只要还有已完成但未回收日志的 job 就保留继续补拉，绝不半途丢桶；
    // 全部 job 都回收完（harvested）后下轮自然清除。
    for (const key of [...runsById.keys()]) {
      if (keepIds.has(key)) continue;
      const b = runsById.get(key);
      const hasUnharvestedCompleted = b && [...b.jobs.values()].some((j) => j && j.status === 'completed' && !j.harvested);
      if (!hasUnharvestedCompleted) runsById.delete(key);
    }

    // 拉 jobs 列表：活跃 run 每次刷新，已完成 run 在全部 job 回收完之前补拉；
    // 已回收但 completedAt 仍缺失的 job 也必须继续补拉，直到拿到真实结束时间。
    for (const bucket of runsById.values()) {
      const runDone = bucket.run.status === 'completed';
      const allDone = runDone && [...bucket.jobs.values()].length > 0 && [...bucket.jobs.values()].every((j) => j.harvested && j.completedAt);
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
          bucket.jobs.set(jid, projectJob(j, bucket.jobs.get(jid), bucket.run.updatedAt));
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
    // Hub 统一批次关联（pinned）的 run 优先回收日志：避免公开仓新 push 的大量无关 run 把 pinned run 挤在队尾（每轮仅 MAX_LOG_FETCH_PER_CYCLE 个）
    const pinnedSet = new Set(pinned.map((x) => Number(x) || 0));
    pending.sort((a, b) =>
      Number(pinnedSet.has(b.bucket.run.id)) - Number(pinnedSet.has(a.bucket.run.id))
      || Number(b.needFinal) - Number(a.needFinal)
      || b.bucket.run.id - a.bucket.run.id
    );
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
          // 空日志正文同样不落 harvested：留待下轮重试，避免拿到 0 字节后把 harvested 永久钉死
          if (!text) continue;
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
        if (typeof onUpdate === 'function') {
          try { onUpdate(); } catch { /* 上层回调异常不影响轮询 */ }
        }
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
    // 保留最近最多 10 组不同的硬件配置（按 CPU+线程+内存+GPU 去重，按最近观测时间倒序），供看板 GA 概览展示
    const hostByKey = new Map();
    for (const r of runs) {
      for (const j of r.jobs) {
        const h = j.host;
        if (!h || (!h.gpu && !h.cpuModel)) continue;
        const atMs = Date.parse(j.completedAt || j.startedAt || r.createdAt || '') || 0;
        const key = `${h.cpuModel || ''}|${h.cpus ?? ''}|${h.memTotalMb ?? ''}|${h.gpu?.model || ''}`;
        const prev = hostByKey.get(key);
        if (!prev) {
          hostByKey.set(key, { ...h, at: j.completedAt || j.startedAt || r.createdAt, atMs, jobName: j.name, sampleJobs: 1 });
        } else {
          prev.sampleJobs += 1;
          if (atMs >= prev.atMs) { prev.atMs = atMs; prev.at = j.completedAt || j.startedAt || r.createdAt; prev.jobName = j.name; }
        }
      }
    }
    const hostSummaries = [...hostByKey.values()]
      .sort((a, b) => b.atMs - a.atMs)
      .slice(0, 10)
      .map(({ atMs, ...rest }) => rest);
    return {
      ok: cfg.configured ? ok : false,
      configured: cfg.configured,
      fetchedAt: lastFetchAt || null,
      stale,
      errorCode,
      workflowId: cfg.workflowId,
      repo: cfg.repo ? `${cfg.owner}/${cfg.repo}` : null,
      hostSummary,
      hostSummaries,
      runs,
    };
  }

  async function trigger(input = {}) {
    const cfg = resolveConfig();
    if (!cfg.token) throw Object.assign(new Error('GitHub token 未配置，无法触发原生 CI'), { status: 400, code: 'NO_GH_TOKEN', permanent: true });
    const suite = String(input?.suite ?? 'unit');
    if (!SAFE_SUITE.has(suite)) throw Object.assign(new Error('suite 不在允许范围内'), { status: 400, code: 'INVALID_REQUEST', permanent: true });
    const shardsRaw = input?.shards === undefined ? '4' : String(input.shards);
    if (!/^\d+$/.test(shardsRaw) || Number(shardsRaw) < 1 || Number(shardsRaw) > 32) {
      throw Object.assign(new Error('shards 必须是 1..32 的整数'), { status: 400, code: 'INVALID_REQUEST', permanent: true });
    }
    const files = input?.files === undefined || input.files === null ? '' : String(input.files).trim();
    // GitHub workflow_dispatch 全部 inputs 合计上限约 64K 字符；files 上限 60K 留出其余字段余量
    if (files.length > 60_000 || !/^[\w.,\s/-]*$/.test(files) || files.includes('..')) {
      throw Object.assign(new Error('files 只能是空格或逗号分隔的测试文件路径'), { status: 400, code: 'INVALID_REQUEST', permanent: true });
    }
    const ref = input?.ref === undefined || input.ref === '' ? 'main' : String(input.ref);
    if (!refValid(ref)) {
      throw Object.assign(new Error('ref 分支名格式非法'), { status: 400, code: 'INVALID_REQUEST', permanent: true });
    }
    const checkoutRef = input?.checkoutRef === undefined || input.checkoutRef === null || input.checkoutRef === ''
      ? '' : String(input.checkoutRef);
    // 只允许本 Hub 服务端生成的不变量快照分支 dispatch/<40hex sha>，杜绝任意 ref 注入
    if (checkoutRef && !/^dispatch\/[a-f0-9]{40}$/.test(checkoutRef)) {
      throw Object.assign(new Error('checkoutRef 必须是 dispatch/<sha> 快照分支'), { status: 400, code: 'INVALID_REQUEST', permanent: true });
    }
    const tag = input?.tag === undefined || input.tag === null || input.tag === '' ? '' : String(input.tag);
    if (tag && !/^[A-Za-z0-9-]{1,40}$/.test(tag)) {
      throw Object.assign(new Error('tag 格式非法'), { status: 400, code: 'INVALID_REQUEST', permanent: true });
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
      body: JSON.stringify({ ref, inputs: { suite, files, shards: shardsRaw, checkout_ref: checkoutRef, tag } }),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status !== 204) {
      let detail = '';
      try { const j = await res.json(); detail = String(j?.message || '').slice(0, 200); } catch { /* ignore */ }
      const permanent = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
      throw Object.assign(new Error(`GitHub workflow_dispatch 失败（HTTP ${res.status}${detail ? `：${detail}` : ''}）`), {
        status: 502, code: 'GH_DISPATCH_FAILED', permanent, upstreamStatus: res.status, transient: !permanent,
      });
    }
    lastFetchAt = 0; // 下次 tick 立即拉新 run
    void refresh().catch(() => {});
    return { ok: true };
  }

  /** 按 GitHub runId 直接读当前缓存（含 pinned run），供统一批次投影使用。 */
  function getRun(runId) {
    const id = Number(runId) || 0;
    const bucket = runsById.get(id);
    if (!bucket || !bucket.run) return null;
    return {
      run: { ...bucket.run },
      jobs: [...bucket.jobs.values()].map((j) => ({ ...j })).sort((a, b) => a.id - b.id),
    };
  }

  /** 拉取最近的 workflow_dispatch runs（仅 Hub 内部用于把触发后的 run 关联回统一批次）。 */
  async function listWorkflowDispatchRuns({ perPage = 30 } = {}) {
    const cfg = resolveConfig();
    if (!cfg.configured) return [];
    const n = Math.min(100, Math.max(1, Math.trunc(perPage) || 30));
    const body = await apiGetJson(cfg, `/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/actions/workflows/${encodeURIComponent(cfg.workflowId)}/runs?event=workflow_dispatch&per_page=${n}`);
    const list = Array.isArray(body?.workflow_runs) ? body.workflow_runs : [];
    return list.map((raw) => ({
      id: Number(raw?.id) || 0,
      headBranch: raw?.head_branch ? String(raw.head_branch) : null,
      headSha: raw?.head_sha ? String(raw.head_sha) : null,
      status: String(raw?.status || ''),
      title: typeof raw?.display_title === 'string' ? raw.display_title : (typeof raw?.name === 'string' ? raw.name : ''),
      createdAt: raw?.created_at || null,
      createdAtMs: raw?.created_at ? Date.parse(raw.created_at) : null,
    })).filter((r) => r.id > 0);
  }

  return { tick, refresh, getSnapshot, getRun, trigger, listWorkflowDispatchRuns };
}
