import { serveMirror } from './mirror.mjs';
/**
 * 71 TestHub 常驻服务：只监听 127.0.0.1，admin / agent 分权 Bearer 鉴权。
 * 提交计划交给 checkout.plan，任务状态与 agent 操作交给 HubEngine，bundle 只在已分配时流式下发。
 */
import { assets } from './viewer.mjs';
import { timingSafeEqual, createHash, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream, mkdirSync, readFileSync, renameSync, statfsSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { isAbsolute, join, resolve, dirname } from 'node:path';
import { cpus as osCpus, totalmem as osTotalmem, freemem as osFreemem } from 'node:os';
import { fileURLToPath } from 'node:url';
import { isMainModuleEntry } from './entry-point.mjs';
import { acquireCoordinator } from '../tools/testing/scheduler-ledger.mjs';
import { audioBlobBuffer, audioBlobPackFrames, audioBlobPackItems, audioManifestFor, branchHead, listFilesForBranch, makeBundle, plan } from './checkout.mjs';
import { createBranchSync } from './branch-sync.mjs';
import { createAgentReleaseStore } from './agent-release.mjs';
import { createGaWorkspaceSync } from './ga-workspace-sync.mjs';
import { GIT_TOOLCHAIN, ensureWindowsGitToolchain, activateInstalledToolchain, getActiveToolchain } from './toolchain.mjs';
import { splitVisualItems } from './visual.mjs';
import { isDynamicVisualSpec } from '../game-client/tests/dynamic-visual/selection.mjs';
import { CASE_DETAIL_FILE, filterCaseItems } from './case-results.mjs';
import { groupPlan, domainCommand, fullSuiteSelectorsFromFiles } from './domain.mjs';
import { HubHistory } from './history.mjs';
import { attachSocket } from './socket.mjs';
import { HubEngine } from './engine.mjs';
import { readCaseDurations } from './case-durations.mjs';
import { weightsFromDurations } from './shard-balance.mjs';
import {
  MAX_EVIDENCE_FILE_BYTES,
  MAX_EVIDENCE_FILES_PER_UNIT,
  MAX_EVIDENCE_UNIT_BYTES,
  MAX_VISUAL_EVIDENCE_FILE_BYTES,
  MAX_VISUAL_EVIDENCE_FILES_PER_UNIT,
  MAX_VISUAL_EVIDENCE_UNIT_BYTES,
  evidenceFilePath,
  isAllowedVisualEvidenceName,
  isValidEvidenceUnitId,
  listEvidenceFiles,
  validateEvidenceRel,
  VISUAL_EVIDENCE_INDEX_NAME,
  writeEvidenceFile,
  writeEvidenceStream,
} from './evidence.mjs';
import { normalizeCpuBudget, readCpuBudgetFile, writeJsonAtomic } from './cpu-budget.mjs';
import { DEFAULT_RETENTION_DAYS, DEFAULT_TEMP_MIN_AGE_MS, MIN_RETENTION_DAYS, MAX_RETENTION_DAYS, RETENTION_SWEEP_INTERVAL_MS, createRetentionStore, resolveEffectiveWorkDir, sweepHubTestData, testhubTempRoot, validateWorkDirInput } from './retention.mjs';
import { createSeedSyncController } from './seed-sync-hub.mjs';
import { isValidSeedBranch } from './seed-sync.mjs';
import { createCliConfigDistributor } from './cli-config-hub.mjs';
import { isFpsGpuUnit, mergeMachineCpuBudget, validateMachineCpuBudgetPatch } from './gpu-perf.mjs';
import { createDeployStatusReader, createGameReleaseReader } from './deploy-status.mjs';
import { createGhCiReader, normalizeGaCiConfig, GA_WEIGHT_MAX, GA_MAX_PARALLEL_LIMIT } from './gh-ci-runs.mjs';
import {
  allocateExecutionTargets,
  planGaDispatches,
  projectGaDispatchUnits,
  physicalWeightSumFromNodes,
  isTerminalUnitState,
  classifySelectorsForEstimate,
  estimateExecutionDuration,
  isGaDispatchBlockingNewTrigger,
  canRequeueGaPreStartCancellation,
  planGaUnexecutedRequeue,
} from './dispatch-policy.mjs';
import { currentTraceId, newTraceId, normalizeTraceId, runWithTrace, traceLogPrefix } from './trace-context.mjs';
import { createErrorLogger } from './error-log.mjs';
import {
  matchesSelectorDomains,
  validateDomains,
  validateVisualCases,
  validateVisualShards,
} from './scope.mjs';

const TICK_MS = 2000;
// 非账本批次（GA-only 等）的 30 天保留清理：低频执行；原先每 2 秒对每条旧任务全量 readSummary，会把主线程每次卡死近 1 秒。
const JOBS_RETENTION_SCAN_INTERVAL_MS = 5 * 60_000;
// 看板状态接口短缓存：合并 2s 轮询与并发重复请求，账本 seq/策略/标签/jobs 变化时立即失效。
const STATUS_CACHE_TTL_MS = 2_000;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_URL_LENGTH = 4096;
const MAX_WAITERS = 512;
const MAX_WAIT_SECONDS = 600;
const STATE_FILE = 'testhub-server-state.json';
const MIN_TOKEN_LENGTH = 16;
const MAX_TOKEN_LENGTH = 256;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CURSOR_RE = /^[1-9][0-9]{0,11}-[0-9a-f]{24}$/;
const SHA_RE = /^[0-9a-f]{7,64}$/i;
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MACHINE_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TOKEN_RE = /^[\x21-\x7e]{16,256}$/;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const JOB_FIELDS = new Set(['repo', 'branches', 'tests', 'id', 'afterJob', 'domains', 'visualShards', 'visualCases', 'retryFailedFrom', 'balanceVisual', 'warmServer', 'prefer', 'suite', 'retainVisualEvidence']);
const AGENT_OPS = new Set(['health', 'pull', 'accept', 'started', 'renew', 'done']);
const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,39}$/;
const MACHINE_LABELS_FILE = 'machine-labels.json';
const CPU_BUDGET_FILE = 'cpu-budget.json';
const CPU_BUDGET_FIELDS = new Set(['enabled', 'targetPercent', 'hardCapPercent', 'maxInstances', 'deadbandPercent', 'minExpandIntervalMs', 'minFreeMemMbPerInstance']);
const GA_OVERRIDE_FIELDS = new Set(['weight', 'maxParallel', 'owner', 'repo', 'workflowId', 'ref']);
const GA_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const GA_REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
const GA_WF_RE = /^(?:[A-Za-z0-9._-]+\.ya?ml|\d+)$/;
const RUN_TERMINAL_STATES = new Set(['passed', 'failed', 'blocked', 'cancelled']);
const EVIDENCE_MIME = new Map([
  ['.md', 'text/markdown; charset=utf-8'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.log', 'text/plain; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
]);
const TERMINAL_JOB_STATUS = new Set(['passed', 'failed', 'blocked', 'cancelled']);
let hubHttpErrorSink = null;
const DEFAULT_DASHBOARD_HASH = Buffer.from('894d79ac8352d836cd3749332f4c09bb949d7ef0f32ac4b51cc58c7c9d9d42f7', 'hex');
class HttpError extends Error {
  constructor(status, code, message = 'request rejected', headers = null) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.publicMessage = message;
    this.headers = headers;
  }
}

const sha256Hex = (value) => createHash('sha256').update(value).digest('hex');
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const lowerText = (value) => (typeof value === 'string' ? value.toLowerCase() : '');

function canonicalJson(value, depth = 0) {
  if (depth > 12 || value === undefined) return 'null';
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return JSON.stringify(value);
  if (type === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item, depth + 1)).join(',')}]`;
  if (type === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key], depth + 1)}`).join(',')}}`;
  }
  return 'null';
}

function parseConfig(input) {
  if (!isPlainObject(input)) throw new HttpError(500, 'CONFIG_INVALID', 'configuration must be an object');
  const { port, dir, adminToken, agents, repos } = input;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new HttpError(500, 'CONFIG_INVALID', 'invalid port');
  if (typeof dir !== 'string' || !dir.trim() || dir.length > 1024 || dir.includes('\0')) throw new HttpError(500, 'CONFIG_INVALID', 'invalid data directory');
  if (!isPlainObject(agents)) throw new HttpError(500, 'CONFIG_INVALID', 'invalid agents');
  if (!isPlainObject(repos)) throw new HttpError(500, 'CONFIG_INVALID', 'invalid repos');

  const credentials = new Map();
  const register = (token, role, id) => {
    if (typeof token !== 'string' || token.length < MIN_TOKEN_LENGTH || token.length > MAX_TOKEN_LENGTH || !TOKEN_RE.test(token)) {
      throw new HttpError(500, 'CONFIG_INVALID', `invalid ${role} token`);
    }
    const digest = sha256Hex(token);
    if (credentials.has(digest)) throw new HttpError(500, 'CONFIG_INVALID', 'tokens must be independent');
    credentials.set(digest, { role, id });
  };
  register(adminToken, 'admin', 'admin');

  const agentTokens = {};
  for (const machineId of Object.keys(agents)) {
    if (!MACHINE_RE.test(machineId)) throw new HttpError(500, 'CONFIG_INVALID', 'invalid agent id');
    register(agents[machineId], 'agent', machineId);
    agentTokens[machineId] = agents[machineId];
  }

  const repoMap = {};
  for (const alias of Object.keys(repos)) {
    if (!REPO_RE.test(alias)) throw new HttpError(500, 'CONFIG_INVALID', 'invalid repository alias');
    const raw = repos[alias];
    if (!isPlainObject(raw)) throw new HttpError(500, 'CONFIG_INVALID', `invalid repository "${alias}"`);
    if (typeof raw.path !== 'string' || !raw.path.trim() || raw.path.length > 2048 || raw.path.includes('\0')) {
      throw new HttpError(500, 'CONFIG_INVALID', `invalid repository path for "${alias}"`);
    }
    if (typeof raw.profile !== 'string' || !raw.profile.trim() || raw.profile.length > 256) {
      throw new HttpError(500, 'CONFIG_INVALID', `invalid repository profile for "${alias}"`);
    }
    for (const key of ['refPrefix', 'remote']) {
      if (hasOwn(raw, key) && raw[key] !== undefined && raw[key] !== null) {
        if (typeof raw[key] !== 'string' || raw[key].length > 512 || raw[key].includes('\0')) {
          throw new HttpError(500, 'CONFIG_INVALID', `invalid repository ${key} for "${alias}"`);
        }
      }
    }
    repoMap[alias] = { ...raw };
  }

  const resolvedDir = resolve(dir);
  const checkoutConfig = { ...input, port, dir: resolvedDir, adminToken, agents: agentTokens, repos: repoMap };
  return { port, dir: resolvedDir, credentials, checkoutConfig };
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  let text;
  try {
    text = JSON.stringify(payload);
  } catch {
    status = 500;
    text = '{"ok":false,"code":"INTERNAL","error":"internal error"}';
  }
  const body = Buffer.from(text, 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    connection: 'close',
    ...extraHeaders,
  });
  res.end(body);
}

function sendJsonText(res, status, text, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const body = Buffer.from(text, 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    connection: 'close',
    ...extraHeaders,
  });
  res.end(body);
}

function sendError(res, status, code, message = 'request rejected', extraHeaders = {}) {
  try {
    const reqPath = String(res.req?.url || '').split('?', 1)[0];
    if (status >= 400 && reqPath !== '/healthz') {
      const method = String(res.req?.method || 'GET').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 16) || 'GET';
      const safeCode = typeof code === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(code) ? code : 'ERROR';
      const tid = currentTraceId() || normalizeTraceId(res.getHeader('x-b3-traceid'));
      console.error(`[testhub] ${tid ? `[traceId=${tid}] ` : ''}service=hub method=${method} status=${status} code=${safeCode}`);
      if (status >= 500 && typeof hubHttpErrorSink === 'function') {
        hubHttpErrorSink({ traceId: tid, stage: 'hub:http', message: `${method} ${reqPath} status=${status} code=${safeCode}`, code: safeCode });
      }
    }
  } catch { /* 日志失败不影响响应 */ }
  sendJson(res, status, { ok: false, code, error: message }, extraHeaders);
}

function failRequest(res, error) {
  if (res.headersSent || res.writableEnded) {
    if (!res.destroyed) res.destroy();
    return;
  }
  if (error instanceof HttpError) {
    const headers = { ...(error.headers ?? {}) };
    if (error.status === 401) headers['www-authenticate'] = 'Bearer';
    sendError(res, error.status, error.code, error.publicMessage, headers);
    return;
  }
  sendError(res, 500, 'INTERNAL', 'internal error');
}

function readBody(req) {
  return new Promise((resolvePromise, rejectPromise) => {
    const contentLength = req.headers['content-length'];
    if (contentLength !== undefined) {
      if (typeof contentLength !== 'string' || !/^\d+$/.test(contentLength)) {
        rejectPromise(new HttpError(400, 'BAD_REQUEST', 'invalid content length'));
        return;
      }
      if (Number(contentLength) > MAX_BODY_BYTES) {
        req.on('error', () => {});
        req.resume();
        rejectPromise(new HttpError(413, 'PAYLOAD_TOO_LARGE', 'request body too large'));
        return;
      }
    }
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      rejectPromise(error);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > MAX_BODY_BYTES) {
        fail(new HttpError(413, 'PAYLOAD_TOO_LARGE', 'request body too large'));
        req.on('error', () => {});
        req.pause();
        req.resume();
        return;
      }
      chunks.push(buffer);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolvePromise(Buffer.concat(chunks));
    });
    req.on('error', () => fail(new HttpError(400, 'BAD_REQUEST', 'invalid request body')));
    req.on('aborted', () => fail(new HttpError(400, 'BAD_REQUEST', 'request aborted')));
  });
}

function readRawBody(req, maxBytes) {
  return new Promise((resolvePromise, rejectPromise) => {
    const contentLength = req.headers['content-length'];
    if (contentLength !== undefined) {
      if (typeof contentLength !== 'string' || !/^\d+$/.test(contentLength)) {
        rejectPromise(new HttpError(400, 'BAD_REQUEST', 'invalid content length'));
        return;
      }
      if (Number(contentLength) > maxBytes) {
        req.on('error', () => {});
        req.resume();
        rejectPromise(new HttpError(413, 'PAYLOAD_TOO_LARGE', 'request body too large'));
        return;
      }
    }
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      rejectPromise(error);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > maxBytes) {
        fail(new HttpError(413, 'PAYLOAD_TOO_LARGE', 'request body too large'));
        req.on('error', () => {});
        req.resume();
        return;
      }
      chunks.push(buffer);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolvePromise(Buffer.concat(chunks));
    });
    req.on('error', () => fail(new HttpError(400, 'BAD_REQUEST', 'invalid request body')));
    req.on('aborted', () => fail(new HttpError(400, 'BAD_REQUEST', 'request aborted')));
  });
}

async function parseJsonBody(req) {
  const raw = await readBody(req);
  const text = raw.toString('utf8').replace(/^\uFEFF/, '');
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'BAD_REQUEST', 'invalid JSON body');
  }
  if (!isPlainObject(value)) throw new HttpError(400, 'BAD_REQUEST', 'JSON body must be an object');
  return value;
}

function validateJsonTree(root, options = {}) {
  const { maxDepth = 8, maxNodes = 2000, maxArray = 512, maxString = 32768, maxKey = 64, maxKeys = 128 } = options;
  let nodes = 0;
  const visit = (value, depth) => {
    if (++nodes > maxNodes) throw new HttpError(400, 'INVALID_REQUEST', 'request body too complex');
    if (depth > maxDepth) throw new HttpError(400, 'INVALID_REQUEST', 'request body too deep');
    if (value === null) return;
    const type = typeof value;
    if (type === 'string') {
      if (value.length > maxString) throw new HttpError(400, 'INVALID_REQUEST', 'request value too long');
      return;
    }
    if (type === 'boolean') return;
    if (type === 'number') {
      if (!Number.isFinite(value)) throw new HttpError(400, 'INVALID_REQUEST', 'invalid number');
      return;
    }
    if (Array.isArray(value)) {
      if (value.length > maxArray) throw new HttpError(400, 'INVALID_REQUEST', 'request array too long');
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (isPlainObject(value)) {
      const keys = Object.keys(value);
      if (keys.length > maxKeys) throw new HttpError(400, 'INVALID_REQUEST', 'too many request fields');
      for (const key of keys) {
        if (!key || key.length > maxKey || DANGEROUS_KEYS.has(key)) throw new HttpError(400, 'INVALID_REQUEST', 'invalid request field');
        visit(value[key], depth + 1);
      }
      return;
    }
    throw new HttpError(400, 'INVALID_REQUEST', 'invalid JSON value');
  };
  visit(root, 0);
  return root;
}

function bearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer[ \t]+([\x21-\x7e]+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

function authenticate(req, role, credentials) {
  const token = bearerToken(req);
  if (!token || token.length > MAX_TOKEN_LENGTH) return null;
  const credential = credentials.get(sha256Hex(token));
  if (!credential || credential.role !== role) return null;
  return credential;
}

function requireAdminAuth(req, credentials, dashboardHash = null) {
  const credential = authenticate(req, 'admin', credentials);
  if (credential) return credential.id;
  const auth = req.headers.authorization;
  if (dashboardHash && typeof auth === 'string' && auth.startsWith('Basic ')
    && timingSafeEqual(dashboardHash, createHash('sha256').update(auth).digest())) {
    return 'admin-web';
  }
  throw new HttpError(401, 'UNAUTHORIZED', 'unauthorized');
}

function requireAgent(req, credentials) {
  const credential = authenticate(req, 'agent', credentials);
  if (!credential) throw new HttpError(401, 'UNAUTHORIZED', 'unauthorized');
  return credential.id;
}

function decodeSegment(raw) {
  let value;
  try {
    value = decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, 'BAD_REQUEST', 'invalid path segment');
  }
  if (!value || value.length > 512 || value.includes('/') || value.includes('\\') || value.includes('\0')) {
    throw new HttpError(400, 'BAD_REQUEST', 'invalid path segment');
  }
  return value;
}

function decodeJobId(raw) {
  const value = decodeSegment(raw);
  if (!UUID_RE.test(value)) throw new HttpError(400, 'INVALID_REQUEST', 'job id must be a UUID');
  return value.toLowerCase();
}

function validateBranchName(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 200 || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value)) {
    throw new HttpError(400, 'INVALID_REQUEST', 'invalid branch name');
  }
  if (value.includes('..') || value.includes('@{') || value.endsWith('/') || value.endsWith('.')) {
    throw new HttpError(400, 'INVALID_REQUEST', 'invalid branch name');
  }
  const parts = value.split('/');
  if (parts.some((part) => !part || part.startsWith('.') || part.toLowerCase().endsWith('.lock'))) {
    throw new HttpError(400, 'INVALID_REQUEST', 'invalid branch name');
  }
}

function validateTestSelector(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 500 || !/^[A-Za-z0-9_@./+-]+$/.test(value)) {
    throw new HttpError(400, 'INVALID_REQUEST', 'invalid test selector');
  }
  if (value.startsWith('/') || value.startsWith('-')) {
    throw new HttpError(400, 'INVALID_REQUEST', 'invalid test selector');
  }
  const segments = value.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new HttpError(400, 'INVALID_REQUEST', 'invalid test selector');
  }
  return value;
}

function validateJobRequest(body, repos) {
  for (const key of Object.keys(body)) {
    if (!JOB_FIELDS.has(key)) throw new HttpError(400, 'INVALID_REQUEST', 'unknown job field');
  }
  if (typeof body.repo !== 'string' || !REPO_RE.test(body.repo) || !hasOwn(repos, body.repo)) {
    throw new HttpError(400, 'INVALID_REQUEST', 'unknown repo');
  }
  if (!Array.isArray(body.branches) || body.branches.length < 1 || body.branches.length > 32) {
    throw new HttpError(400, 'INVALID_REQUEST', 'branches must be a bounded non-empty array');
  }
  for (const branch of body.branches) validateBranchName(branch);
  let tests = [];
  const hasRetry = hasOwn(body, 'retryFailedFrom');
  const suiteFull = hasOwn(body, 'suite');
  if (suiteFull && body.suite !== 'full') throw new HttpError(400, 'INVALID_REQUEST', "suite must be 'full'");
  if (suiteFull && hasRetry) throw new HttpError(400, 'INVALID_REQUEST', 'suite full cannot be combined with retryFailedFrom');
  if (suiteFull && !(body.tests === undefined || (Array.isArray(body.tests) && body.tests.length === 0))) {
    throw new HttpError(400, 'INVALID_REQUEST', 'suite full enumerates tests on the server; omit tests or pass []');
  }
  if ((hasRetry || suiteFull) && (body.tests === undefined || (Array.isArray(body.tests) && body.tests.length === 0))) {
    tests = [];
  } else {
    if (!Array.isArray(body.tests) || body.tests.length < 1 || body.tests.length > 512) {
      throw new HttpError(400, 'INVALID_REQUEST', 'tests must be a bounded non-empty array');
    }
    tests = body.tests.map(validateTestSelector);
  }
  let id = null;
  if (hasOwn(body, 'id')) {
    if (typeof body.id !== 'string' || !UUID_RE.test(body.id)) throw new HttpError(400, 'INVALID_REQUEST', 'id must be a UUID');
    id = body.id.toLowerCase();
  }
  if(hasOwn(body,'afterJob') && (typeof body.afterJob!=='string'||!UUID_RE.test(body.afterJob)||body.afterJob.toLowerCase()===id))
    throw new HttpError(400,'INVALID_REQUEST','invalid predecessor');
  let retryFailedFrom = null;
  if (hasRetry) {
    if (typeof body.retryFailedFrom !== 'string' || !UUID_RE.test(body.retryFailedFrom) || body.retryFailedFrom.toLowerCase() === id) {
      throw new HttpError(400, 'INVALID_REQUEST', 'invalid retryFailedFrom job id');
    }
    retryFailedFrom = body.retryFailedFrom.toLowerCase();
  }
  let domains = null, visualShards = null, visualCases = null;
  try {
    domains = validateDomains(body.domains);
    visualShards = validateVisualShards(body.visualShards);
    visualCases = validateVisualCases(body.visualCases);
  } catch (error) {
    throw new HttpError(400, 'INVALID_REQUEST', error.message);
  }
  if (hasOwn(body, 'prefer') && body.prefer !== 'ga' && body.prefer !== 'physical') {
    throw new HttpError(400, 'INVALID_REQUEST', "prefer must be 'ga' or 'physical'");
  }
  if (hasOwn(body, 'balanceVisual') && typeof body.balanceVisual !== 'boolean') throw new HttpError(400, 'INVALID_REQUEST', 'balanceVisual must be boolean');
  if (hasOwn(body, 'warmServer') && typeof body.warmServer !== 'boolean') throw new HttpError(400, 'INVALID_REQUEST', 'warmServer must be boolean');
  if (hasOwn(body, 'retainVisualEvidence') && typeof body.retainVisualEvidence !== 'boolean') throw new HttpError(400, 'INVALID_REQUEST', 'retainVisualEvidence must be boolean');
  return {
    repo: body.repo, branches: [...body.branches], tests, id,
    ...(body.afterJob !== undefined ? { afterJob: body.afterJob.toLowerCase() } : {}),
    ...(domains ? { domains } : {}),
    ...(visualShards ? { visualShards } : {}),
    ...(visualCases ? { visualCases } : {}),
    ...(retryFailedFrom ? { retryFailedFrom } : {}),
    ...(body.prefer ? { prefer: body.prefer } : {}),
    ...(hasOwn(body, 'balanceVisual') ? { balanceVisual: body.balanceVisual } : {}),
    ...(hasOwn(body, 'warmServer') ? { warmServer: body.warmServer } : {}),
    ...(body.retainVisualEvidence === true ? { retainVisualEvidence: true } : {}),
    ...(suiteFull ? { suite: 'full' } : {}),
  };
}

function assertMachineIdentity(value, machineId) {
  let nodes = 0;
  const visit = (current, depth) => {
    if (++nodes > 2000 || depth > 8 || current === null) return;
    if (Array.isArray(current)) {
      for (const item of current) visit(item, depth + 1);
      return;
    }
    if (!isPlainObject(current)) return;
    for (const key of Object.keys(current)) {
      if (key === 'machineId' && current[key] !== machineId) throw new HttpError(403, 'FORBIDDEN', 'machine identity mismatch');
      visit(current[key], depth + 1);
    }
  };
  visit(value, 0);
}

function parseWaitQuery(url) {
  const seen = new Set();
  for (const key of url.searchParams.keys()) {
    if (key !== 'after' && key !== 'timeout') throw new HttpError(400, 'INVALID_REQUEST', 'unknown wait parameter');
    if (seen.has(key)) throw new HttpError(400, 'INVALID_REQUEST', 'duplicate wait parameter');
    seen.add(key);
  }
  let after = null;
  if (!seen.has('after')) throw new HttpError(400, 'INVALID_REQUEST', 'missing after cursor');
  {
    const raw = url.searchParams.get('after') ?? '';
    if (!CURSOR_RE.test(raw)) throw new HttpError(400, 'INVALID_REQUEST', 'invalid after cursor');
    after = raw;
  }
  let seconds = MAX_WAIT_SECONDS;
  if (seen.has('timeout')) {
    const raw = url.searchParams.get('timeout') ?? '';
    if (!/^\d+(?:\.\d+)?$/.test(raw)) throw new HttpError(400, 'INVALID_REQUEST', 'invalid wait timeout');
    seconds = Number(raw);
    if (!Number.isFinite(seconds) || seconds < 0 || seconds > MAX_WAIT_SECONDS) throw new HttpError(400, 'INVALID_REQUEST', 'wait timeout out of range');
  }
  return { after, timeoutMs: Math.min(MAX_WAIT_SECONDS * 1000, Math.round(seconds * 1000)) };
}

function parseBundleQuery(url) {
  const seen = new Set();
  for (const key of url.searchParams.keys()) {
    if (key !== 'base') throw new HttpError(400, 'INVALID_REQUEST', 'unknown bundle parameter');
    if (seen.has(key)) throw new HttpError(400, 'INVALID_REQUEST', 'duplicate bundle parameter');
    seen.add(key);
  }
  if (!seen.has('base')) return null;
  const raw = url.searchParams.get('base') ?? '';
  if (raw === '') return null;
  if (!SHA_RE.test(raw)) throw new HttpError(400, 'INVALID_REQUEST', 'invalid base revision');
  return raw.toLowerCase();
}

function parseAudioAssetQuery(url, kind) {
  const allowed = kind === 'manifest' ? new Set(['repo', 'sha']) : new Set(['repo', 'sha', 'oid']);
  const seen = new Set();
  for (const key of url.searchParams.keys()) {
    if (!allowed.has(key)) throw new HttpError(400, 'INVALID_REQUEST', 'unknown audio asset parameter');
    if (seen.has(key)) throw new HttpError(400, 'INVALID_REQUEST', 'duplicate audio asset parameter');
    seen.add(key);
  }
  const repo = url.searchParams.get('repo') ?? '';
  const shaRaw = (url.searchParams.get('sha') ?? '').toLowerCase();
  const oid = (url.searchParams.get('oid') ?? '').toLowerCase();
  if (!REPO_RE.test(repo) || !SHA_RE.test(shaRaw)) throw new HttpError(400, 'INVALID_REQUEST', 'invalid audio asset query');
  if (kind !== 'manifest' && !/^[0-9a-f]{40}$/.test(oid)) throw new HttpError(400, 'INVALID_REQUEST', 'invalid audio blob oid');
  return { repo, sha: shaRaw, oid };
}

function mapEngineError(error) {
  const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : null;
  const rawCode = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(error.code) ? error.code : null;
  const known = {
    POLICY_DENIED: [403, 'forbidden'], FORBIDDEN: [403, 'forbidden'], UNAUTHORIZED: [401, 'unauthorized'],
    STALE_LEASE: [409, 'conflict'], CONFLICT: [409, 'conflict'], EVIDENCE_CONFLICT: [409, 'conflict'],
    NO_CAPACITY: [409, 'conflict'], VERSION_MISMATCH: [409, 'conflict'], SEQ_GAP: [409, 'conflict'],
    ALREADY_EXISTS: [409, 'conflict'], NOT_FOUND: [404, 'not found'],
    INVALID_SAMPLE: [400, 'invalid request'], INVALID_REQUEST: [400, 'invalid request'], VALIDATION_ERROR: [400, 'invalid request'],
  };
  if (rawCode && known[rawCode]) {
    const [mappedStatus, message] = known[rawCode];
    return new HttpError(status ?? mappedStatus, rawCode, message);
  }
  if (status) return new HttpError(status, rawCode ?? 'ENGINE_ERROR', 'request rejected');
  return new HttpError(500, 'ENGINE_ERROR', 'internal error');
}

// The owner only needs a verdict. Capacity, retries and agent lifecycles stay inside the Hub.
function computeWakeHash(summary) {
  const failed = summary.units.filter(u => ['failed','blocked','cancelled'].includes(u.state)).map(u => u.unitId).sort();
  return sha256Hex(canonicalJson({
    terminal: TERMINAL_JOB_STATUS.has(summary.status) ? summary.status : null, failed
  }));
}

// Derive a report from the same retained ledger. A group failure does not imply every selector failed.
function batchReport(summary) {
  const results=new Map();
  for(const u of summary.units){
    const key=u.sha+' '+u.kind;
    let row=results.get(key);
    if(!row){
      row={sha:u.sha,kind:u.kind,groups:0,selectors:0,states:{},attempts:0,prepareMs:0,executionMs:0};
      results.set(key,row);
    }
    row.groups++;
    row.states[u.state]=(row.states[u.state]??0)+1;
    if(!u.visual||u.visual.index===0)row.selectors+=u.files?.length??1;
    row.attempts+=u.attempt??0;
    row.prepareMs+=u.prepareMs??0;
    row.executionMs+=u.executionMs??0;
    if(u.progress){
      row.cases??={groupsReporting:0,total:0,passed:0,failed:0,skipped:0};
      row.cases.groupsReporting++;
      for(const f of ['total','passed','failed','skipped'])row.cases[f]+=u.progress[f];
    }
  }
  return {id:summary.id,repo:summary.repo,inputs:summary.inputs,status:summary.status,counts:summary.counts,
    final:TERMINAL_JOB_STATUS.has(summary.status),breakdown:[...results.values()],
    issues:summary.units.filter(u=>['failed','blocked','cancelled'].includes(u.state))
      .map(u=>({unitId:u.unitId,sha:u.sha,kind:u.kind,state:u.state,files:u.files??[u.file],
        machineId:u.machineId,attempt:u.attempt,visual:u.visual,failureKind:u.failureKind,error:u.error}))};
}

// 只查账本单元的运行状态（O(单元数) 单遍扫描）：原先调用 engine.list() 会为全部批次各生成一遍完整摘要（单次约 0.85s CPU），
// 而每次 bundle/音频拉取都会调它。字段口径与 HubEngine.summary 完全一致（state 为 running 时 machineId = unit.owner）。
function agentHasAssignment(engine, machineId, repo, sha) {
  const state = engine.ledger?.state ?? {};
  const requests = state.requests ?? {};
  for (const unit of Object.values(state.units ?? {})) {
    if (unit.state !== 'running' || unit.owner !== machineId || unit.spec?.sha !== sha) continue;
    for (const requestId of unit.requests ?? []) {
      const request = requests[requestId];
      if (request && request.repo === repo) return true;
    }
  }
  return false;
}

export async function start(inputConfig, deps = {}) {
  const cfg = parseConfig(inputConfig);
  const githubRaw = isPlainObject(inputConfig?.github) ? inputConfig.github : null;
  const serverRemarks = isPlainObject(inputConfig?.remarks) ? inputConfig.remarks : {};
  let dashboardHash = DEFAULT_DASHBOARD_HASH;
  try {
    const hash=readFileSync(join(cfg.dir,'viewer.sha256'),'ascii').trim();
    if (/^[a-f0-9]{64}$/.test(hash)) dashboardHash=Buffer.from(hash,'hex');
  } catch (e) { if (e.code!=='ENOENT') throw e; }
  const requireAdmin = (req, credentials = cfg.credentials) => requireAdminAuth(req, credentials, dashboardHash);
  const policyPath = join(cfg.dir, 'node-policy.json');
  let policies = new Map(), lastPolicyText;
  const fallback = {enabled:true, delivery:'auto'};
  const retired = {enabled:false,delivery:'auto'};
  const registered = id=>hasOwn(cfg.checkoutConfig.agents,id);
  const policyOf = machineId => registered(machineId) ? policies.get(machineId) ?? fallback : retired;
  function validateMachineBudgetOrThrow(raw, wrapHttp) {
    try {
      const patch = validateMachineCpuBudgetPatch(raw);
      if (patch === null) return null;
      const eff = mergeMachineCpuBudget(cpuBudgetOf(), patch);
      if (patch.targetPercent !== undefined && patch.targetPercent > eff.hardCapPercent) {
        throw new Error('targetPercent 不能高于 hardCapPercent');
      }
      if (patch.deadbandPercent !== undefined && patch.deadbandPercent > eff.targetPercent) {
        throw new Error(`deadbandPercent 不能超过 ${eff.targetPercent}`);
      }
      return patch;
    } catch (error) {
      if (wrapHttp) throw new HttpError(400, 'INVALID_REQUEST', error?.message || 'invalid cpuBudget');
      throw new Error('invalid node policy');
    }
  }

  function validateMachineWorkDirOrThrow(raw, wrapHttp) {
    try {
      if (raw === null || raw === undefined) return null;
      if (typeof raw !== 'string') throw new Error('workDir 必须是字符串或 null');
      const trimmed = raw.trim();
      if (!trimmed) return null;
      return validateWorkDirInput(trimmed);
    } catch (error) {
      if (wrapHttp) throw new HttpError(400, 'INVALID_REQUEST', error?.message || 'invalid workDir');
      throw new Error('invalid node policy');
    }
  }

  function reloadPolicy() {
    let raw;
    try { raw = readFileSync(policyPath, 'utf8').replace(/^\uFEFF/,''); }
    catch (error) {
      if(error.code==='ENOENT' && lastPolicyText===undefined)return;
      throw new Error('node-policy.json unavailable');
    }
    if(raw===lastPolicyText)return;
    const data=JSON.parse(raw);
    if(!isPlainObject(data))throw new Error('invalid node policy');
    const next=new Map();
    for(const [id,entry] of Object.entries(data)){
      if(!hasOwn(cfg.checkoutConfig.agents,id)||!isPlainObject(entry)||
        Object.keys(entry).some(k=>!['enabled','delivery','runnerConcurrency','cpuBudget','weight','workDir'].includes(k))||
        (hasOwn(entry,'enabled')&&typeof entry.enabled!=='boolean')||
        (hasOwn(entry,'delivery')&&!['auto','hub','seed'].includes(entry.delivery))||
        (hasOwn(entry,'runnerConcurrency')&&(!Number.isInteger(entry.runnerConcurrency)||entry.runnerConcurrency<1||entry.runnerConcurrency>8))||
        (hasOwn(entry,'weight')&&(!Number.isInteger(entry.weight)||entry.weight<1)))throw new Error('invalid node policy');
      const clean={...fallback,...entry};
      if(hasOwn(entry,'cpuBudget')){
        const p=validateMachineBudgetOrThrow(entry.cpuBudget,false);
        if(p===null)delete clean.cpuBudget; else clean.cpuBudget=p;
      }
      if(hasOwn(entry,'workDir')){
        const wd=validateMachineWorkDirOrThrow(entry.workDir,false);
        if(wd===null)delete clean.workDir; else clean.workDir=wd;
      }
      next.set(id,clean);
    }
    policies=next;
    lastPolicyText=raw;
  }
  let policyFault=false;
  const statePath = join(cfg.dir, STATE_FILE);
  const machineLabelsPath = join(cfg.dir, MACHINE_LABELS_FILE);
  const cpuBudgetPath = join(cfg.dir, CPU_BUDGET_FILE);
  const machineLabelsMap = new Map();
  const loadMachineLabels = () => {
    machineLabelsMap.clear();
    let parsed;
    try { parsed = JSON.parse(readFileSync(machineLabelsPath, 'utf8').replace(/^﻿/, '')); }
    catch { return; }
    if (!isPlainObject(parsed)) return;
    for (const [id, list] of Object.entries(parsed)) {
      if (!MACHINE_RE.test(id) || !Array.isArray(list)) continue;
      const clean = [...new Set(list.filter((l) => typeof l === 'string' && LABEL_RE.test(l)))].slice(0, 32);
      if (clean.length) machineLabelsMap.set(id, clean);
    }
  };
  const saveMachineLabels = () => {
    writeJsonAtomic(machineLabelsPath, Object.fromEntries(machineLabelsMap));
  };
  const extraLabelsOf = (machineId) => machineLabelsMap.get(machineId) ?? [];
  const cpuBudgetOf = () => readCpuBudgetFile(cpuBudgetPath);
  const budgetForMachine = (machineId) => mergeMachineCpuBudget(cpuBudgetOf(), policyOf(machineId)?.cpuBudget);
  const gaConfigPath = join(cfg.dir, 'ga-config.json');
  const loadGaOverrides = () => {
    try {
      const parsed = JSON.parse(readFileSync(gaConfigPath, 'utf8').replace(/^\uFEFF/, ''));
      if (!isPlainObject(parsed)) return {};
      const clean = {};
      for (const k of GA_OVERRIDE_FIELDS) if (hasOwn(parsed, k)) clean[k] = parsed[k];
      return clean;
    } catch { return {}; }
  };
  const remarksPath = join(cfg.dir, 'machine-remarks.json');
  const cleanRemark = (v) => (typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 32) : '');
  const remarkOf = (id) => {
    let fromFile = '';
    try {
      const parsed = JSON.parse(readFileSync(remarksPath, 'utf8').replace(/^\uFEFF/, ''));
      if (isPlainObject(parsed)) fromFile = cleanRemark(parsed[id]);
    } catch { /* absent or unreadable */ }
    return fromFile || cleanRemark(serverRemarks[id]) || null;
  };
  const state = { schemaVersion: 1, jobs: {} };
  const waiters = new Set();
  const inflight = new Map();
  let coordinator = null;
  let engine = null;
  let history = null;
  let server = null, sockets;
  let deployReader = null;
  let gameReleaseReader = null;
  let gameDevReleaseReader = null;
  const hubStartedAt = new Date().toISOString();
  const hubBuildInfo = (() => {
    try {
      const raw = JSON.parse(readFileSync(new URL('./build-info.json', import.meta.url), 'utf8'));
      return { version: typeof raw?.version === 'string' ? raw.version.slice(0, 64) : null, deployedAt: typeof raw?.deployedAt === 'string' ? raw.deployedAt : null };
    } catch { return { version: null, deployedAt: null }; }
  })();
  const agentReleaseStore = deps.agentReleaseStore ?? (() => {
    const hubModuleDir = dirname(fileURLToPath(import.meta.url));
    const releasesDir = resolve(hubModuleDir, '..', '..');
    const relOpt = isPlainObject(deps.agentRelease) ? deps.agentRelease : {};
    const version = 'version' in relOpt ? relOpt.version : hubBuildInfo.version;
    const defaultArchive = version ? join(releasesDir, `agent-${version}.tgz`) : join(cfg.dir, 'no-agent-release.tgz');
    return createAgentReleaseStore({ version, archiveFile: typeof relOpt.archiveFile === 'string' ? relOpt.archiveFile : defaultArchive });
  })();
  const retentionStore = deps.retentionStore ?? createRetentionStore({ dir: cfg.dir });
  const cliConfigDistributor = deps.cliConfigDistributor ?? createCliConfigDistributor({ dir: cfg.dir, adminToken: cfg.checkoutConfig.adminToken });
  let seedSyncController = deps.seedSyncController ?? null;
  let seedSyncTimer = null;
  let seedSyncBootTimer = null;
  let retentionTimer = null;
  let retentionBootTimer = null;
  let hubRetentionSweepInFlight = false;
  async function runHubDataSweep() {
    if (hubRetentionSweepInFlight) return { skipped: true };
    hubRetentionSweepInFlight = true;
    try {
      const fn = deps.sweepHubTestDataImpl ?? sweepHubTestData;
      return await Promise.resolve(fn({
        dir: cfg.dir,
        retentionDays: retentionStore.get().retentionDays,
        tempRoots: [testhubTempRoot(process.env)],
        tempMinAgeMs: DEFAULT_TEMP_MIN_AGE_MS,
        isUnitActive: (unitId) => {
          try {
            const u = engine.ledger.getUnit(unitId);
            return Boolean(u && !TERMINAL_JOB_STATUS.has(u.state));
          } catch { return true; }
        },
      }));
    } catch { return { error: true }; }
    finally { hubRetentionSweepInFlight = false; }
  }
  if (deps.disableRetentionTimer !== true) {
    retentionTimer = setInterval(() => { void runHubDataSweep(); }, RETENTION_SWEEP_INTERVAL_MS);
    retentionTimer.unref?.();
    // Hub 启动 20 秒后先做一次自清理（bundles/旧证据/临时目录立即按默认保留策略收口；之后平时每 24 小时定时自清理）
    retentionBootTimer = setTimeout(() => { retentionBootTimer = null; void runHubDataSweep(); }, 20_000);
    retentionBootTimer.unref?.();
  }
  let ghCiReader = null;
  let branchSync = null;
  let gaWorkspaceSync = null;
  const gaPrepareTasks = new Map();
  const recordedRunStates = new Map();
  let gaTickRunning = false;
  let gaKickTimer = null;
  let lastGaLinkFetchAt = 0;
  let cachedGaCandidates = [];
  let runOwnerCache = { at: 0, map: new Map() };
  const unitTraceMap = new Map();
  const errorLogger = createErrorLogger({ dir: cfg.dir, source: 'hub' });
  hubHttpErrorSink = (info) => errorLogger.record(info);
  let tickTimer = null;
  let prevAnzhiCpuTimes = null;
  let anzhiCpuPercent = null;
  let anzhiDiskCache = { at: 0, value: null };
  let closing = false;
  let closePromise = null;

  try {
    coordinator = await acquireCoordinator({ dir: cfg.dir, waitMs: 0 });
  } catch (error) {
    const busy = error?.code === 'POLICY_DENIED';
    const wrapped = new Error(busy ? 'another coordinator is already running for this directory' : 'unable to acquire coordinator lock');
    wrapped.code = busy ? 'COORDINATOR_BUSY' : 'LOCK_FAILED';
    throw wrapped;
  }

  const releaseCoordinator = () => {
    try { coordinator?.release(); } catch { /* ignore */ }
    coordinator = null;
  };

  function loadState() {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(statePath, 'utf8').replace(/^\uFEFF/, ''));
    } catch {
      return;
    }
    if (!isPlainObject(parsed) || !isPlainObject(parsed.jobs)) return;
    for (const id of Object.keys(parsed.jobs)) {
      const raw = parsed.jobs[id];
      if (!UUID_RE.test(id) || !isPlainObject(raw)) continue;
      const entry = {};
      if (raw.paused === true) entry.paused = true;
      if (Number.isInteger(raw.changed)) entry.changed = raw.changed;
      if (Array.isArray(raw.inputs)) entry.inputs = raw.inputs;
      if (typeof raw.parentId === 'string') entry.parentId = raw.parentId;
      if (Array.isArray(raw.branches)) entry.branches = raw.branches;
      if (typeof raw.repo === 'string' && REPO_RE.test(raw.repo)) entry.repo = raw.repo;
      if (typeof raw.fingerprint === 'string' && /^[0-9a-f]{64}$/.test(raw.fingerprint)) entry.fingerprint = raw.fingerprint;
      if (raw.prefer === 'ga' || raw.prefer === 'physical') entry.prefer = raw.prefer;
      if (normalizeTraceId(raw.traceId)) entry.traceId = normalizeTraceId(raw.traceId);
      if (raw.cancelled === true) entry.cancelled = true;
      if (Number.isFinite(raw.submittedAt) && raw.submittedAt > 0) entry.submittedAt = raw.submittedAt;
      if (typeof raw.afterJob === 'string' && UUID_RE.test(raw.afterJob)) entry.afterJob = raw.afterJob;
      if (Array.isArray(raw.pendingPhysical)) entry.pendingPhysical = raw.pendingPhysical.filter(isPlainObject);
      if (isPlainObject(raw.ga) && Array.isArray(raw.ga.dispatches)) {
        const dispatches = raw.ga.dispatches.filter((d) => isPlainObject(d) && typeof d.id === 'string' && Array.isArray(d.files)).map((d) => ({
          id: d.id,
          suite: typeof d.suite === 'string' ? d.suite : 'unit',
          kind: typeof d.kind === 'string' ? d.kind : 'game-unit',
          branch: typeof d.branch === 'string' ? d.branch : null,
          sha: typeof d.sha === 'string' ? d.sha : null,
          files: d.files.filter((f) => typeof f === 'string'),
          filesInput: typeof d.filesInput === 'string' ? d.filesInput : d.files.join(' '),
          shards: typeof d.shards === 'string' ? d.shards : '1',
          ref: typeof d.ref === 'string' ? d.ref : 'main',
          state: ['planned', 'dispatched', 'linked', 'failed'].includes(d.state) ? d.state : 'planned',
          attempts: Number.isInteger(d.attempts) && d.attempts >= 0 ? d.attempts : 0,
          nextAttemptAtMs: Number.isFinite(d.nextAttemptAtMs) ? d.nextAttemptAtMs : 0,
          requestedAtMs: Number.isFinite(d.requestedAtMs) ? d.requestedAtMs : null,
          runId: Number.isInteger(d.runId) && d.runId > 0 ? d.runId : null,
          lastError: typeof d.lastError === 'string' ? d.lastError : null,
          ...(d.cancelled === true ? { cancelled: true } : {}),
          ...(d.checkoutRef ? { checkoutRef: d.checkoutRef } : {}),
          ...(Array.isArray(d.retiredRunIds) ? { retiredRunIds: d.retiredRunIds.map(Number).filter(Number.isFinite).slice(-10) } : {}),
          ...(Number.isFinite(Number(d.supersededRetries)) ? { supersededRetries: Number(d.supersededRetries) } : {}),
          ...(Number.isFinite(Number(d.infraRequeues)) ? { infraRequeues: Number(d.infraRequeues) } : {}),
        })).filter((d) => d.files.length > 0);
        if (dispatches.length) entry.ga = { dispatches };
      }
      if (Number.isInteger(raw.seq) && raw.seq >= 1 && raw.seq <= 999999999999) entry.seq = raw.seq;
      if (typeof raw.wakeHash === 'string' && /^[0-9a-f]{24,64}$/.test(raw.wakeHash)) entry.wakeHash = raw.wakeHash;
      if (Object.keys(entry).length) state.jobs[id] = entry;
    }
  }

  let stateEpoch = 0;
  let statusPayloadCache = null;
  const statusCacheTtlMs = Number.isFinite(deps.statusCacheTtlMs) ? Math.max(0, deps.statusCacheTtlMs) : STATUS_CACHE_TTL_MS;
  const jobsRetentionScanIntervalMs = Number.isFinite(deps.jobsRetentionScanIntervalMs)
    ? Math.max(0, deps.jobsRetentionScanIntervalMs)
    : JOBS_RETENTION_SCAN_INTERVAL_MS;
  let lastJobsRetentionScanAt = Date.now();

  function saveState() {
    stateEpoch += 1;
    const data = JSON.stringify({ schemaVersion: 1, jobs: state.jobs });
    const temp = `${statePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      writeFileSync(temp, data, 'utf8');
      try {
        renameSync(temp, statePath);
      } catch {
        writeFileSync(statePath, data, 'utf8');
        try { unlinkSync(temp); } catch { /* ignore */ }
      }
    } catch {
      try { unlinkSync(temp); } catch { /* ignore */ }
    }
  }

  function cursorFor(id, summary, { save = true } = {}) {
    if (state.jobs[id]?.inputs) summary.inputs = state.jobs[id].inputs;
    if (state.jobs[id]?.parentId) summary.parentId = state.jobs[id].parentId;
    if (state.jobs[id]?.branches) summary.branches = state.jobs[id].branches;
    const hash = computeWakeHash(summary);
    let entry = hasOwn(state.jobs, id) && isPlainObject(state.jobs[id]) ? state.jobs[id] : null;
    let changed = false;
    if (!entry) {
      entry = {};
      state.jobs[id] = entry;
      changed = true;
    }
    if (typeof summary?.repo === 'string' && entry.repo !== summary.repo) {
      entry.repo = summary.repo;
      changed = true;
    }
    if (!Number.isInteger(entry.seq) || entry.seq < 1) {
      entry.seq = 1;
      changed = true;
    }
    if (entry.wakeHash !== hash) {
      if (entry.wakeHash !== undefined) entry.seq = Math.min(entry.seq + 1, 999999999999);
      else entry.seq = 1;
      entry.wakeHash = hash;
      changed = true;
    }
    const cursor = `${entry.seq}-${hash.slice(0, 24)}`;
    if (changed && save) saveState();
    return { cursor, changed };
  }

  function physicalHardwareOf(machineId) {
    if (!machineId) return { cpuModel: null, cpus: null, memTotalMb: null, gpuModel: null, machineKind: null };
    let snap = null;
    try { snap = engine.ledger.getMachine?.(machineId)?.snapshot ?? null; } catch { snap = null; }
    return {
      machineKind: 'physical',
      cpuModel: snap?.cpuModel ?? null,
      cpus: snap?.cpus ?? null,
      memTotalMb: snap?.totalMemMb ?? snap?.memTotalMb ?? null,
      gpuModel: snap?.gpu?.model ?? null,
    };
  }

  function queryGaRowsForJob(jobId) {
    if (!history || typeof history.queryUnitRuns !== 'function') return [];
    const out = [];
    let offset = 0;
    try {
      while (offset < 10_000) {
        const page = history.queryUnitRuns({ jobId, limit: 500, offset });
        const items = Array.isArray(page?.items) ? page.items : [];
        for (const it of items) if (String(it.runKey ?? '').startsWith('ghci:')) out.push(it);
        if (items.length < 500) break;
        offset += 500;
      }
    } catch { /* 查询失败时仅用当前已知状态 */ }
    return out;
  }

  /**
   * 统一批次摘要：物理账本单元、待派发物理单元与 GA 执行单元合并为同一数据结构。
   * 对外只暴露统一测试字段、执行机器标识（machineId/machineKind）与硬件信息、状态与错误；不暴露 GA 连接/触发内部细节。
   */
  function readSummary(id, depth = 0) {
    const entry = hasOwn(state.jobs, id) && isPlainObject(state.jobs[id]) ? state.jobs[id] : null;
    let phys = null;
    try { phys = engine.summary(id); } catch { phys = null; }
    if (phys !== null && !isPlainObject(phys)) phys = null;
    const gaDispatches = Array.isArray(entry?.ga?.dispatches) ? entry.ga.dispatches : [];
    const hasGa = gaDispatches.length > 0;
    const pendingPhys = Array.isArray(entry?.pendingPhysical) ? entry.pendingPhysical : [];

    if (!phys && !hasGa && !pendingPhys.length) return null;

    const units = [];
    for (const u of phys?.units ?? []) {
      const hw = physicalHardwareOf(u.machineId);
      units.push({
        ...u,
        machineKind: u.machineKind ?? hw.machineKind,
        cpuModel: u.cpuModel ?? hw.cpuModel,
        cpus: u.cpus ?? hw.cpus,
        memTotalMb: u.memTotalMb ?? hw.memTotalMb,
        gpuModel: u.gpuModel ?? hw.gpuModel,
      });
    }
    pendingPhys.forEach((item, idx) => {
      const files = Array.isArray(item.files) && item.files.length ? item.files.map(String) : [String(item.file ?? '')];
      units.push({
        unitId: sha256Hex(`${id}-${idx}`),
        kind: item.kind,
        file: files[0] ?? '',
        files,
        branch: item.branch ?? null,
        sha: item.sha ?? null,
        state: 'pending',
        machineId: null,
        machineKind: null,
        cpuModel: null, cpus: null, memTotalMb: null, gpuModel: null,
        attempt: 0,
        prepareMs: null, executionMs: null,
        error: null,
        started: false, startedAt: null, finishedAt: null, durationMs: null,
      });
    });

    const gaRunEndCandidates = [];
    if (hasGa) {
      const gaRows = queryGaRowsForJob(id);
      for (const d of gaDispatches) {
        const runEntry = d.runId && ghCiReader ? ghCiReader.getRun(d.runId) : null;
        // GA Run 的 updated_at（GitHub 运行最后更新时间，completed 时即结束时间）作为 GA 结束时间的可靠兜底
        const ru = runEntry?.run?.updatedAt ? Date.parse(String(runEntry.run.updatedAt)) : NaN;
        if (runEntry?.run?.status === 'completed' && Number.isFinite(ru) && ru > 0) gaRunEndCandidates.push(ru);
        units.push(...projectGaDispatchUnits(d, runEntry, gaRows, { deferUnexecutedRequeue: true }));
      }
    }

    if (entry?.cancelled === true) {
      for (let i = 0; i < units.length; i += 1) {
        if (!isTerminalUnitState(units[i].state)) {
          const cancelEnd = Number(entry.cancelledAt ?? engine.ledger.state.requests[id]?.cancelledAt);
          units[i] = {
            ...units[i],
            state: 'cancelled',
            error: units[i].error ?? '批次已取消',
            finishedAt: units[i].finishedAt ?? (Number.isFinite(cancelEnd) && cancelEnd > 0 ? cancelEnd : Date.now()),
          };
        }
      }
    }

    const counts = { pending: 0, reserved: 0, running: 0, committing: 0, passed: 0, failed: 0, blocked: 0, cancelled: 0 };
    for (const u of units) {
      if (hasOwn(counts, u.state)) counts[u.state] += 1;
      else counts.pending += 1;
    }
    const total = units.length;
    const done = total > 0 && (counts.passed + counts.failed + counts.blocked + counts.cancelled) === total;
    const status = done
      ? (counts.blocked ? 'blocked' : counts.failed ? 'failed' : counts.cancelled ? 'cancelled' : 'passed')
      : (counts.running || counts.reserved || counts.committing ? 'running' : 'queued');
    const paused = entry?.paused === true || phys?.paused === true;
    const afterJobId = entry?.afterJob ?? phys?.afterJob ?? null;
    let waitingFor = null;
    if (afterJobId && depth < 16 && !done) {
      const pred = readSummary(afterJobId, depth + 1);
      if (!pred || !TERMINAL_JOB_STATUS.has(pred.status)) waitingFor = afterJobId;
    }

    const alerts = Array.isArray(phys?.alerts) ? [...phys.alerts] : [];
    // nonTerminalGa（全量 GA 文件 sha256 集合）与 onlinePhys（engine.nodes()）只在真正用到的分支才计算：
    // 终态/暂停/等待前序的批次无需它们，避免每条摘要都白跑一遍全量队列推演。
    let nonTerminalGaCache = null;
    const nonTerminalGa = () => {
      if (nonTerminalGaCache === null) {
        const gaUnitIds = hasGa ? gaUnitIdsSet(gaDispatches) : null;
        nonTerminalGaCache = Boolean(gaUnitIds) && units.some((u) => !isTerminalUnitState(u.state) && gaUnitIds.has(u.unitId));
      }
      return nonTerminalGaCache;
    };
    const needOnlinePhys = !paused && !done && !waitingFor && (pendingPhys.length > 0 || counts.pending > 0) && !nonTerminalGa();
    const onlinePhys = needOnlinePhys
      ? (() => { try { return engine.nodes().some((n) => n.online === true && n.enabled !== false); } catch { return false; } })()
      : true;
    if (needOnlinePhys && !onlinePhys) {
      if (!alerts.some((a) => a?.code === 'NO_CLIENTS')) alerts.push({ code: 'NO_CLIENTS' });
    }

    const submittedAt = Number.isFinite(phys?.submittedAt) ? phys.submittedAt : (Number.isFinite(entry?.submittedAt) ? entry.submittedAt : 0);
    const etaSeconds = done ? 0 : (paused || waitingFor ? null : (typeof phys?.etaSeconds === 'number' ? phys.etaSeconds : (nonTerminalGa() ? 180 : null)));
    const unitEndTimes = units.map((u) => Number(u.finishedAt)).filter((n) => Number.isFinite(n) && n > 0);
    const allFinishCandidates = [...unitEndTimes, ...(done ? gaRunEndCandidates : [])];
    const finishedAt = done
      ? (allFinishCandidates.length ? Math.max(...allFinishCandidates) : Math.max(submittedAt, Number(engine.ledger.state.requests[id]?.cancelledAt) || 0, Date.now()))
      : null;
    const out = {
      id, repo: phys?.repo ?? entry?.repo, traceId: entry?.traceId ?? null, total, counts, units: units.map((u) => ({
        ...u, traceId: u.traceId ?? unitTraceMap.get(u.unitId) ?? null,
      })), status, alerts, submittedAt, finishedAt,
      safeToWait: !paused && !done && (counts.running > 0 || !!waitingFor || nonTerminalGa()) && !alerts.length,
      etaSeconds,
    };
    const pref = entry?.prefer ?? phys?.prefer;
    if (pref === 'ga' || pref === 'physical') out.prefer = pref;
    if (paused) out.paused = true;
    if (afterJobId) { out.afterJob = afterJobId; out.waitingFor = waitingFor; }
    if (entry?.parentId) out.parentId = entry.parentId;
    return out;
  }

  function gaUnitIdsSet(dispatches) {
    const set = new Set();
    for (const d of dispatches) {
      for (const f of d.files ?? []) set.add(sha256Hex(`ga:${d.id}:${f}`));
    }
    return set;
  }

  function machineKindOf(machineId) {
    const s = String(machineId ?? '');
    if (s === 'ga-ci' || s.startsWith('ga-ci:')) return 'ga';
    return 'physical';
  }

  function listNodes() {
    let nodes;
    try {
      nodes = engine.nodes();
    } catch {
      throw new HttpError(500, 'INTERNAL', 'internal error');
    }
    if (!Array.isArray(nodes)) throw new HttpError(500, 'INTERNAL', 'internal error');
    const retentionDirective = retentionStore.directive();
    return nodes.filter(n=>registered(n.machineId)).map(n=>{
      const machineKind = machineKindOf(n.machineId);
      return {
        ...n,
        weight: policyOf(n.machineId)?.weight ?? 5,
        machineKind,
        remark: remarkOf(n.machineId),
        cpuBudget: budgetForMachine(n.machineId),
        cpuBudgetCustom: policyOf(n.machineId)?.cpuBudget ?? null,
        workDirCustom: policyOf(n.machineId)?.workDir ?? null,
        workDirDefault: resolveEffectiveWorkDir(null, retentionDirective.workDir, retentionDirective.defaultWorkDir),
        runnerConcurrency: n.runnerConcurrency ?? null,
        policyRunnerConcurrency: policyOf(n.machineId).runnerConcurrency ?? null,
        transport: sockets?.online(n.machineId) ? 'socket.io' : null,
        cliConfig: cliConfigDistributor.statusFor(n.machineId, n.cliConfigState),
      };
    });
  }

  function githubSummary() {
    const c = ghConfig();
    return {
      owner: c.owner, repo: c.repo, workflowId: c.workflowId, ref: c.ref, weight: c.weight, maxParallel: c.maxParallel,
      hasToken: Boolean(c.token), configured: Boolean(c.configured),
    };
  }

  function anzhiServerStatus() {
    const list = osCpus();
    const sample = (prev, cur) => {
      let idleA = 0, totalA = 0, idleB = 0, totalB = 0;
      for (const c of prev) for (const k of Object.keys(c.times)) idleA += k === 'idle' ? c.times[k] : 0, totalA += c.times[k];
      for (const c of cur) for (const k of Object.keys(c.times)) idleB += k === 'idle' ? c.times[k] : 0, totalB += c.times[k];
      const dt = totalB - totalA, di = idleB - idleA;
      return dt > 0 ? Math.max(0, Math.min(100, Math.round((1 - di / dt) * 100))) : null;
    };
    const cpuPct = prevAnzhiCpuTimes ? sample(prevAnzhiCpuTimes, list) : anzhiCpuPercent;
    prevAnzhiCpuTimes = list;
    anzhiCpuPercent = cpuPct ?? anzhiCpuPercent;
    return {
      label: 'AnZhi Server',
      displayOnly: true,
      online: true,
      cpuPercent: anzhiCpuPercent,
      cpus: list.length,
      cpuModel: cleanCpuModelText(list[0]?.model),
      freeMemMb: Math.round(osFreemem() / 1048576),
      totalMemMb: Math.round(osTotalmem() / 1048576),
      ...anzhiDriveDiskInfo('D:\\'),
      uptimeSeconds: Math.round(process.uptime()),
      hubVersion: hubBuildInfo.version ? String(hubBuildInfo.version).slice(0, 12) : null,
      note: '仅展示 AnZhi 宿主机运行状况，不接入物理机测试节点、不参与派单',
    };
  }

  // D 盘存储纯展示（与物理机 diskDrive/diskFreeBytes/diskTotalBytes 同字段同字节单位，5s 本地缓存，绝不参与调度）
  function anzhiDriveDiskInfo(drive) {
    const now = Date.now();
    if (anzhiDiskCache.value && now - anzhiDiskCache.at < 5000) return anzhiDiskCache.value;
    let value = { diskDrive: drive, diskFreeBytes: null, diskTotalBytes: null };
    try {
      const st = statfsSync(drive);
      const bsize = Number(st.bsize) || 0;
      const blocks = Number(st.blocks) || 0;
      const availBlocks = Number.isFinite(Number(st.bavail)) ? Number(st.bavail) : Number(st.bfree);
      const total = Math.max(0, Math.round(blocks * bsize));
      const free = Math.max(0, Math.round(availBlocks * bsize));
      if (total > 0) value = { diskDrive: drive, diskFreeBytes: free, diskTotalBytes: total };
    } catch { /* 非 Windows 或无 D 盘时保留 null 值 */ }
    anzhiDiskCache = { at: now, value };
    return value;
  }

  function cleanCpuModelText(v) {
    return typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 160) : null;
  }

  function buildStatusPayload() {
    return {
      updatedAt: new Date().toISOString(),
      anzhiServer: anzhiServerStatus(),
      nodes: listNodes(),
      jobs: listSummaries().sort((a, b) => b.submittedAt - a.submittedAt),
      cpuBudget: cpuBudgetOf(),
      github: githubSummary(),
      deployments: deployReader ? deployReader.getSnapshot() : null,
      gameRelease: gameReleaseReader ? gameReleaseReader.getSnapshot() : null,
      gameDevRelease: gameDevReleaseReader ? gameDevReleaseReader.getSnapshot() : null,
      githubCi: ghCiReader ? ghCiReader.getSnapshot() : null,
      hubInfo: { startedAt: hubStartedAt, ...hubBuildInfo },
    };
  }

  const statusLabelsKey = () => JSON.stringify([...machineLabelsMap.entries()]);
  // 机器心跳快照只更新内存 snapshot/snapshotSeq 不写账本事件（ledger.state.seq 不变），所以一并纳入缓存键让心跳数据也立即失效。
  const statusMachineSnapshotSeq = () => {
    let sum = 0;
    for (const m of Object.values(engine.ledger.state.machines ?? {})) sum += Number(m?.snapshotSeq) || 0;
    return sum;
  };
  function buildStatusPayloadText() {
    const now = Date.now();
    const labelsKey = statusLabelsKey();
    const seq = engine.ledger.state.seq;
    const machineSeq = statusMachineSnapshotSeq();
    const jobCount = Object.keys(state.jobs).length;
    if (statusPayloadCache && statusCacheTtlMs > 0 && now - statusPayloadCache.at < statusCacheTtlMs &&
        statusPayloadCache.seq === seq && statusPayloadCache.machineSeq === machineSeq &&
        statusPayloadCache.policies === policies && statusPayloadCache.policyText === lastPolicyText &&
        statusPayloadCache.stateEpoch === stateEpoch && statusPayloadCache.labelsKey === labelsKey &&
        statusPayloadCache.jobCount === jobCount) {
      return statusPayloadCache.text;
    }
    const text = JSON.stringify(buildStatusPayload());
    statusPayloadCache = { at: now, text, seq, machineSeq, policies, policyText: lastPolicyText, stateEpoch, labelsKey, jobCount };
    return text;
  }

  function toMs(value, fallback = null) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.round(value);
    if (typeof value === 'string' && value) { const p = Date.parse(value); if (Number.isFinite(p)) return p; }
    return fallback;
  }

  function runMatchesFilter(it, { machine = '', machineKind = '', status = '', kind = '', q = '', batch = '' } = {}) {
    if (machine && machine !== 'all' && it.machineId !== machine) return false;
    if ((machineKind === 'physical' || machineKind === 'ga') && it.machineKind !== machineKind) return false;
    if (kind && kind !== 'all' && it.kind !== kind) return false;
    if (batch && it.jobId !== batch) return false;
    if (q) {
      const hay = `${it.unitId} ${it.file} ${(it.files || []).join(' ')} ${it.error || ''} ${it.branch || ''} ${it.sha || ''} ${it.jobId} ${it.machineId}`.toLowerCase();
      if (!hay.includes(q.toLowerCase())) return false;
    }
    return true;
  }

  /** 把当前正在账本里执行的非终态单元投影成与 unit_runs 一致的统一结构（物理机与 GA 同构） */
  function liveRunItems() {
    const out = [];
    const now = Date.now();
    for (const u of Object.values(engine.ledger.state.units ?? {})) {
      if (RUN_TERMINAL_STATES.has(u.state) || u.state === 'pending') continue;
      const machineId = u.owner ?? null;
      if (!machineId) continue;
      const files = Array.isArray(u.spec?.files) && u.spec.files.length ? u.spec.files.map(String) : [String(u.spec?.file ?? '')].filter(Boolean);
      const live = engine.liveProgress?.get?.(u.unitId);
      const p = live && live.epoch === u.epoch && live.attempt === u.attempt && live.value && typeof live.value === 'object' ? live.value : null;
      const startMs = toMs(u.grant?.startedAtMs ?? u.grant?.startedAt ?? u.grant?.grantedAtMs, null);
      const state = String(u.state);
      out.push({
        runKey: `live:${u.unitId}:${u.attempt}`, unitId: u.unitId, jobId: Array.isArray(u.requests) ? String(u.requests[0] ?? '') : '',
        attempt: Number(u.attempt) || 1, machineId, machineKind: machineKindOf(machineId),
        status: state, state, kind: String(u.spec?.kind ?? u.kind ?? ''),
        file: files[0] ?? '', files: files.slice(0, 64), branch: u.spec?.branch ?? null, sha: u.spec?.sha ?? null,
        startedAt: startMs, finishedAt: null, durationMs: startMs ? Math.max(0, now - startMs) : null,
        totalCount: Number.isInteger(p?.total) ? p.total : null,
        passedCount: Number.isInteger(p?.passed) ? p.passed : null,
        failedCount: Number.isInteger(p?.failed) ? p.failed : null,
        error: null, gpuModel: engine.ledger.getMachine?.(machineId)?.snapshot?.gpu?.model ?? null, live: true,
      });
    }
    return out;
  }

  /** 增量把终态单元写入 SQLite unit_runs（按 unitId:attempt 去重，状态不变不重复写库） */
  function recordTerminalRunsToHistory() {
    if (!history || typeof history.recordUnitRuns !== 'function') return;
    const rows = [];
    const gpuCache = new Map();
    const gpuOf = (machineId) => {
      if (!gpuCache.has(machineId)) gpuCache.set(machineId, engine.ledger.getMachine?.(machineId)?.snapshot?.gpu?.model ?? null);
      return gpuCache.get(machineId);
    };
    for (const u of Object.values(engine.ledger.state.units ?? {})) {
      if (!RUN_TERMINAL_STATES.has(u.state)) continue;
      const r = u.result && typeof u.result === 'object' ? u.result : {};
      const machineId = r.machineId ?? u.owner ?? u.lastCompleted?.machineId ?? null;
      if (typeof machineId !== 'string' || !machineId) continue;
      const attempt = Number(u.attempt) || 1;
      const runKey = `${u.unitId}:${attempt}`;
      if (recordedRunStates.get(runKey) === u.state) continue;
      recordedRunStates.set(runKey, u.state);
      const files = Array.isArray(u.spec?.files) && u.spec.files.length ? u.spec.files.map(String) : [String(u.spec?.file ?? '')].filter(Boolean);
      const p = r.progress && typeof r.progress === 'object' ? r.progress : null;
      const finishedAt = toMs(r.finishedAt, toMs(r.at, Date.now()));
      const totalDur = Number.isFinite(r.durationMs) ? Math.round(r.durationMs) : null;
      const prepareMs = Number.isFinite(r.prepareMs) ? r.prepareMs : 0;
      const startedAt = toMs(r.startedAt, finishedAt && totalDur !== null ? Math.max(0, finishedAt - totalDur - prepareMs) : null);
      rows.push({
        runKey, unitId: u.unitId, jobId: Array.isArray(u.requests) ? String(u.requests[0] ?? '') : '', attempt,
        machineId, machineKind: machineKindOf(machineId), status: String(u.state), kind: String(u.spec?.kind ?? u.kind ?? ''),
        file: files[0] ?? '', files: files.slice(0, 64), branch: u.spec?.branch ?? null, sha: u.spec?.sha ?? null,
        startedAt, finishedAt, durationMs: totalDur,
        totalCount: Number.isInteger(p?.total) ? p.total : (Number.isInteger(r.tests) && r.tests > 0 ? r.tests : null),
        passedCount: Number.isInteger(p?.passed) ? p.passed : null,
        failedCount: Number.isInteger(p?.failed) ? p.failed : (Number.isInteger(r.failedTests) && r.tests > 0 ? r.failedTests : null),
        error: typeof r.error === 'string' ? r.error.slice(0, 1500) : (u.blockedReason ? String(u.blockedReason).slice(0, 1000) : null),
        gpuModel: gpuOf(machineId),
      });
    }
    if (recordedRunStates.size > 60000) {
      // 有界内存去重缓存：超限时清空即可，下次 upsert 幂等且只多写一轮
      recordedRunStates.clear();
    }
    for (let i = 0; i < rows.length; i += 500) history.recordUnitRuns(rows.slice(i, i + 500));
  }

  function gaHostByJobKeyMap() {
    const map = new Map();
    let snap = null;
    try { snap = ghCiReader && typeof ghCiReader.getSnapshot === 'function' ? ghCiReader.getSnapshot() : null; } catch { snap = null; }
    for (const run of snap?.runs ?? []) {
      for (const j of run.jobs ?? []) {
        if (j.host) map.set(`${run.id}:${j.id}`, j.host);
      }
    }
    return map;
  }

  /** 给单元记录附加执行机器的 CPU 型号/线程/内存（GA 取对应 Job 日志回收的 host，物理机取节点最近健康快照）。 */
  function decorateRunHardware(items) {
    let gaHosts = null;
    return items.map((it) => {
      let hw = null;
      if (it.machineKind === 'ga' || it.machineId === 'ga-ci') {
        const m = /^ghci:(\d+):(\d+):/.exec(String(it.runKey ?? ''));
        if (m) { if (!gaHosts) gaHosts = gaHostByJobKeyMap(); hw = gaHosts.get(`${m[1]}:${m[2]}`) ?? null; }
      } else if (it.machineId) {
        try {
          const snap = engine.ledger.getMachine?.(it.machineId)?.snapshot;
          if (snap) hw = { cpuModel: snap.cpuModel ?? null, cpus: snap.cpus ?? null, memTotalMb: snap.totalMemMb ?? null };
        } catch { /* ignore */ }
      }
      const out = {
        ...it,
        cpuModel: it.cpuModel ?? hw?.cpuModel ?? null,
        cpus: it.cpus ?? hw?.cpus ?? null,
        memTotalMb: it.memTotalMb ?? hw?.memTotalMb ?? null,
      };
      const gm = /^ghci:\d+:(\d+):/.exec(String(it.runKey ?? ''));
      if (gm) out.githubJobId = Number(gm[1]);
      return out;
    });
  }

  function ciJobToRunStatus(j) {
    if (j.status !== 'completed') return (j.status === 'queued' || j.status === 'requested' || j.status === 'waiting') ? 'queued' : 'running';
    if (j.conclusion === 'success') return 'passed';
    if (j.conclusion === 'cancelled' || j.conclusion === 'skipped') return 'cancelled';
    return 'failed';
  }

  function searchUnifiedRuns(params) {
    const limitRaw = Number(params.get('limit'));
    const limit = Math.min(500, Math.max(1, Number.isInteger(limitRaw) && limitRaw > 0 ? limitRaw : 50));
    const offsetRaw = Number(params.get('offset'));
    const offset = Math.max(0, Number.isInteger(offsetRaw) && offsetRaw >= 0 ? offsetRaw : 0);
    const filter = {
      machine: String(params.get('machine') ?? ''),
      machineKind: String(params.get('machineKind') ?? ''),
      status: String(params.get('status') ?? ''),
      kind: String(params.get('kind') ?? ''),
      q: String(params.get('q') ?? '').slice(0, 200),
      batch: String(params.get('batch') ?? '').slice(0, 200),
    };
    // 批次明细模式：一次拉齐该批次全部已落库文件 + 实时在跑单元 + GA 未落库 Job 条目
    if (filter.batch) {
      const dbItems = history.queryUnitRuns({ jobId: filter.batch, status: '', kind: '', q: '', limit: 500, offset: 0 }).items;
      const liveItems = liveRunItems().filter((it) => it.jobId === filter.batch && runMatchesFilter(it, { ...filter, status: '' }));
      const liveFiles = new Set(liveItems.map((it) => `${it.machineId}|${it.file}`));
      const merged = [...liveItems, ...dbItems.filter((it) => !liveFiles.has(`${it.machineId}|${it.file}`))];
      if (!filter.batch.startsWith('ghci:')) {
        const s = readSummary(filter.batch);
        const dbGaFiles = new Set(merged.filter((it) => it.machineKind === 'ga' || it.machineId === 'ga-ci').map((it) => String(it.file)));
        for (const u of s?.units ?? []) {
          if (!u.machineId || machineKindOf(u.machineId) !== 'ga' || dbGaFiles.has(String(u.file))) continue;
          merged.push({
            runKey: `galive:${filter.batch}:${u.unitId}`, unitId: u.unitId, jobId: filter.batch, attempt: u.attempt || 1,
            machineId: u.machineId, machineKind: 'ga', status: u.state, state: u.state, kind: u.kind || 'test',
            file: u.file, files: u.files ?? [u.file], branch: u.branch ?? null, sha: u.sha ?? null,
            startedAt: u.startedAt ?? null, finishedAt: u.finishedAt ?? null, durationMs: u.durationMs ?? null,
            totalCount: u.progress?.total ?? null, passedCount: u.progress?.passed ?? null, failedCount: u.progress?.failed ?? null,
            error: u.error ?? null, gpuModel: u.gpuModel ?? null, cpuModel: u.cpuModel ?? null, cpus: u.cpus ?? null, memTotalMb: u.memTotalMb ?? null,
            live: true,
          });
        }
      }
      if (filter.batch.startsWith('ghci:')) {
        const runIdNum = Number(filter.batch.slice(5));
        let snap = null;
        try { snap = ghCiReader && typeof ghCiReader.getSnapshot === 'function' ? ghCiReader.getSnapshot() : null; } catch { snap = null; }
        const run = (snap?.runs ?? []).find((r) => Number(r.id) === runIdNum);
        if (run) {
          const seenJobIds = new Set();
          for (const it of merged) {
            const m = /^ghci:\d+:(\d+):/.exec(String(it.runKey ?? ''));
            if (m) seenJobIds.add(Number(m[1]));
          }
          for (const j of run.jobs ?? []) {
            if (seenJobIds.has(Number(j.id))) continue;
            const st = ciJobToRunStatus(j);
            const t0 = toMs(j.startedAt, null);
            const t1 = toMs(j.completedAt, null);
            merged.push({
              runKey: `ghjob:${run.id}:${j.id}`, unitId: `ghjob:${j.id}`, jobId: filter.batch, attempt: j.runAttempt || 1,
              machineId: 'ga-ci', machineKind: 'ga', status: st, state: st, kind: 'ga-job',
              file: j.name || `job-${j.id}`, files: [], branch: run.headBranch || null, sha: run.headSha || null,
              startedAt: t0, finishedAt: t1, durationMs: t0 ? Math.max(0, (t1 ?? Date.now()) - t0) : null,
              totalCount: null, passedCount: null, failedCount: null,
              error: st === 'failed' ? `GitHub Job ${j.conclusion || 'failed'}` : null,
              gpuModel: j.host?.gpu?.model ?? null, cpuModel: j.host?.cpuModel ?? null, cpus: j.host?.cpus ?? null, memTotalMb: j.host?.memTotalMb ?? null,
              externalUrl: j.htmlUrl || run.htmlUrl || null, live: true, githubJobId: Number(j.id), isJobEntry: true,
            });
          }
        }
      }
      merged.sort((a, b) => {
        const ta = a.startedAt ?? a.finishedAt ?? 0;
        const tb = b.startedAt ?? b.finishedAt ?? 0;
        if (tb !== ta) return tb - ta;
        return String(a.file).localeCompare(String(b.file));
      });
      const items = decorateRunHardware(merged.slice(offset, offset + limit));
      return { ok: true, total: merged.length, limit, offset, items };
    }
    const live = liveRunItems().filter((it) => {
      if (filter.status && filter.status !== 'all') {
        if (filter.status === '__active') { if (!['running', 'reserved', 'committing', 'preparing'].includes(it.status)) return false; }
        else if (it.status !== filter.status) return false;
      }
      return runMatchesFilter(it, filter);
    });
    const wantTerminal = !filter.status || filter.status === 'all' || RUN_TERMINAL_STATES.has(filter.status);
    if (!wantTerminal) return { ok: true, total: live.length, limit, offset, items: decorateRunHardware(live.slice(offset, offset + limit)) };
    const dbRes = live.length === 0
      ? history.queryUnitRuns({ machineId: filter.machine, machineKind: filter.machineKind, status: filter.status === 'all' ? '' : filter.status, kind: filter.kind, q: filter.q, limit, offset })
      : history.queryUnitRuns({ machineId: filter.machine, machineKind: filter.machineKind, status: filter.status === 'all' ? '' : filter.status, kind: filter.kind, q: filter.q, limit: Math.min(500, Math.max(500, offset + limit)), offset: 0 });
    if (live.length === 0) return { ok: true, total: dbRes.total, limit, offset, items: decorateRunHardware(dbRes.items) };
    const merged = [...live, ...dbRes.items].sort((a, b) => {
      const ta = a.finishedAt ?? a.startedAt ?? 0;
      const tb = b.finishedAt ?? b.startedAt ?? 0;
      if (tb !== ta) return tb - ta;
      if (a.live !== b.live) return a.live ? -1 : 1;
      return 0;
    });
    return { ok: true, total: dbRes.total + live.length, limit, offset, items: decorateRunHardware(merged.slice(offset, offset + limit)) };
  }

  let unitBatchSummaryCache = { at: 0, items: [] };

  function gaRunBatchStatus(run) {
    if (run.status !== 'completed') return (run.status === 'queued' || run.status === 'requested' || run.status === 'waiting') ? 'queued' : 'running';
    if (run.conclusion === 'success') return 'passed';
    if (run.conclusion === 'cancelled' || run.conclusion === 'skipped') return 'cancelled';
    if (run.conclusion === 'failure' || run.conclusion === 'timed_out') return 'failed';
    return 'blocked';
  }

  /**
   * 统一批次查询：把物理批次（jobId）、实时账本批次与 GitHub Actions 原生 CI run（batchId = 'ghci:' + run.id）
   * 合并成同一结构；每个批次带执行机器摘要（GA 含各 Job runner 的 CPU 型号/线程/内存/GPU），并支持文件/错误关键字检索。
   */
  function searchUnifiedBatches(params) {
    const limitRaw = Number(params.get('limit'));
    const limit = Math.min(200, Math.max(1, Number.isInteger(limitRaw) && limitRaw > 0 ? limitRaw : 50));
    const offsetRaw = Number(params.get('offset'));
    const offset = Math.max(0, Number.isInteger(offsetRaw) && offsetRaw >= 0 ? offsetRaw : 0);
    const machineKind = String(params.get('machineKind') ?? '');
    const status = String(params.get('status') ?? '');
    const kind = String(params.get('kind') ?? '');
    const machine = String(params.get('machine') ?? '');
    const q = String(params.get('q') ?? '').slice(0, 120).trim();

    const nodeInfo = new Map();
    for (const n of listNodes()) {
      nodeInfo.set(n.machineId, {
        machineId: n.machineId, machineKind: n.machineKind, online: n.online === true,
        cpuModel: n.cpuModel ?? null, cpus: n.cpus ?? null, memTotalMb: n.totalMemMb ?? null,
        gpuModel: n.gpu?.model ?? null, workDir: n.workDir ?? null,
      });
    }
    const machineNodeOf = (machineId, mk, fallback = {}) => {
      const base = nodeInfo.get(machineId);
      if (base) return { ...base };
      return { machineId, machineKind: mk || 'physical', online: null, cpuModel: null, cpus: null, memTotalMb: null, gpuModel: fallback.gpuModel ?? null };
    };

    if (Date.now() - unitBatchSummaryCache.at > 3000 || unitBatchSummaryCache.items.length === 0) {
      try {
        unitBatchSummaryCache = { at: Date.now(), items: history?.queryUnitBatchSummaries()?.items ?? [] };
      } catch { unitBatchSummaryCache = { at: Date.now(), items: [] }; }
    }
    const sqlById = new Map(unitBatchSummaryCache.items.map((r) => [String(r.jobId), r]));
    const byId = new Map();

    // 0) 已关联到统一 Hub 批次的 GA run：折叠进统一批次卡，不再单独渲染 ghci:<runId> 卡
    let ghRuns = [];
    try { ghRuns = ghCiReader && typeof ghCiReader.getSnapshot === 'function' ? (ghCiReader.getSnapshot().runs ?? []) : []; } catch { ghRuns = []; }
    const ownerMap = ownerMapForRuns();
    const ghRunById = new Map(ghRuns.map((r) => [Number(r.id), r]));
    const jobHostNodes = (runs) => {
      const hostMap = new Map();
      for (const run of runs) {
        for (const j of run.jobs ?? []) {
          const h = j.host;
          if (!h) continue;
          const key = `${h.cpuModel || ''}|${h.cpus || ''}|${h.memTotalMb || ''}|${h.gpu?.model || ''}`;
          if (!hostMap.has(key) && hostMap.size < 8) {
            hostMap.set(key, { machineId: `ga-ci:${j.id}`, machineKind: 'ga', online: null, runnerName: j.runnerName || null, cpuModel: h.cpuModel ?? null, cpus: h.cpus ?? null, memTotalMb: h.memTotalMb ?? null, gpuModel: h.gpu?.model ?? null });
          }
        }
      }
      return [...hostMap.values()];
    };

    // 1) 统一批次（单任务提交也是一个批次；内部可含物理机与 GA 单元）
    for (const s of listSummaries()) {
      const mMap = new Map();
      const machineIds = new Set();
      for (const u of s.units ?? []) {
        if (!u.machineId) continue;
        machineIds.add(u.machineId);
        const mk = machineKindOf(u.machineId);
        mMap.set(`${mk}:${u.machineId}`, machineNodeOf(u.machineId, mk));
      }
      // 优先从 ghCiReader.getRun（含 pinnedRunIds 缓存）取，避免批次多、run 掉出最近 MAX_RUNS 快照后详情丢 ciJobs/硬件
      const linkedRuns = (state.jobs[s.id]?.ga?.dispatches ?? []).map((d) => {
        if (!d.runId) return null;
        try {
          const entry = ghCiReader && typeof ghCiReader.getRun === 'function' ? ghCiReader.getRun(d.runId) : null;
          if (entry && entry.run) return { ...entry.run, jobs: Array.isArray(entry.jobs) ? entry.jobs : [] };
        } catch { /* fallback snapshot map */ }
        return ghRunById.get(Number(d.runId)) ?? null;
      }).filter(Boolean);
      for (const n of jobHostNodes(linkedRuns)) mMap.set(`ga:${n.machineId}`, n);
      const ciJobs = [];
      for (const run of linkedRuns) {
        for (const j of run.jobs ?? []) {
          ciJobs.push({
            id: Number(j.id), name: String(j.name || ''), status: String(j.status || ''), conclusion: j.conclusion ?? null,
            startedAt: j.startedAt || null, completedAt: j.completedAt || null, htmlUrl: j.htmlUrl || null,
            runnerName: j.runnerName || null, host: j.host ?? null, importedFiles: Number(j.importedFiles) || 0,
          });
        }
      }
      const firstU = (s.units ?? []).find((u) => u.branch || u.sha) ?? {};
      const inInputs = Array.isArray(s.inputs) && s.inputs.length ? s.inputs : ((firstU.branch || firstU.sha) ? [{ branch: firstU.branch || '', sha: firstU.sha || '' }] : []);
      byId.set(String(s.id), {
        ...s,
        id: String(s.id), source: 'testhub', status: s.status, paused: s.paused === true,
        submittedAt: s.submittedAt ?? 0, total: s.total ?? (s.units?.length || 0), counts: s.counts ?? null,
        branch: firstU.branch ?? inInputs[0]?.branch ?? null, sha: firstU.sha ?? inInputs[0]?.sha ?? null,
        inputs: inInputs,
        title: '统一测试批次', externalUrl: null, sampleKind: s.units?.[0]?.kind ?? null,
        machineIds: [...machineIds], nodes: [...mMap.values()], ciJobs,
      });
    }

    // 2) SQLite 里已落库但不在当前账本内的历史物理批
    for (const r of unitBatchSummaryCache.items) {
      if (r.hasGa || byId.has(String(r.jobId))) continue;
      const nodes = (r.machines ?? []).filter((m) => m.machineKind !== 'ga').map((m) => machineNodeOf(m.machineId, 'physical', { gpuModel: m.gpuModel }));
      byId.set(String(r.jobId), {
        id: String(r.jobId), source: 'testhub', historyOnly: true,
        status: r.active > 0 ? 'running' : (r.failed > 0 ? 'failed' : (r.passed > 0 ? 'passed' : 'cancelled')), paused: false,
        submittedAt: r.startedAt ?? r.finishedAt ?? 0, finishedAt: r.finishedAt ?? null, total: r.total,
        counts: { pending: 0, reserved: 0, running: r.active || 0, committing: 0, passed: r.passed || 0, failed: r.failed || 0, blocked: 0, cancelled: r.cancelled || 0 },
        branch: r.branch ?? null, sha: r.sha ?? null,
        inputs: (r.branch || r.sha) ? [{ branch: r.branch || '', sha: r.sha || '' }] : [],
        title: '物理机测试批次（历史归档）', externalUrl: null, sampleKind: r.sampleKind ?? null,
        machineIds: nodes.map((n) => n.machineId), nodes, ciJobs: [],
      });
    }

    // 3) 未关联到统一 Hub 批次的 GA 批次（例如公开仓 push 自动触发的原生 CI run）
    const gaIds = new Set(ghRuns.map((r) => `ghci:${r.id}`).filter((bid) => {
      const rid = Number(String(bid).slice(5));
      return !ownerMap.has(rid);
    }));
    for (const r of unitBatchSummaryCache.items) {
      const bid = String(r.jobId);
      // SQL 聚合缓存有 3s TTL，关联前落库的 ghci: 键可能仍在缓存里：已归属统一批次的 run 一律不再单独成卡
      if (bid.startsWith('ghci:') && !ownerMap.has(Number(bid.slice(5)))) gaIds.add(bid);
    }
    const ghRunByBatchId = new Map(ghRuns.map((r) => [`ghci:${r.id}`, r]));
    for (const batchId of gaIds) {
      const run = ghRunByBatchId.get(batchId) ?? null;
      const sqlRow = sqlById.get(batchId) ?? null;
      const ciJobs = run ? (run.jobs ?? []).map((j) => ({
        id: Number(j.id), name: String(j.name || ''), status: String(j.status || ''), conclusion: j.conclusion ?? null,
        startedAt: j.startedAt || null, completedAt: j.completedAt || null, htmlUrl: j.htmlUrl || null,
        runnerName: j.runnerName || null, host: j.host ?? null, importedFiles: Number(j.importedFiles) || 0,
      })) : [];
      // 去重后的执行机器硬件摘要（按 CPU+内存+GPU 去重，最多 8 组）
      const hostMap = new Map();
      for (const j of ciJobs) {
        const h = j.host;
        if (!h) continue;
        const key = `${h.cpuModel || ''}|${h.cpus || ''}|${h.memTotalMb || ''}|${h.gpu?.model || ''}`;
        if (!hostMap.has(key) && hostMap.size < 8) {
          hostMap.set(key, { machineId: `ga-ci:${j.id}`, machineKind: 'ga', online: null, runnerName: j.runnerName || null, cpuModel: h.cpuModel ?? null, cpus: h.cpus ?? null, memTotalMb: h.memTotalMb ?? null, gpuModel: h.gpu?.model ?? null });
        }
      }
      let counts = null;
      let total = 0;
      if (sqlRow && sqlRow.total > 0) {
        total = Number(sqlRow.total) || 0;
        counts = { pending: 0, reserved: 0, running: sqlRow.active || 0, committing: 0, passed: sqlRow.passed || 0, failed: sqlRow.failed || 0, blocked: 0, cancelled: sqlRow.cancelled || 0 };
      } else if (ciJobs.length) {
        counts = { pending: 0, reserved: 0, running: 0, committing: 0, passed: 0, failed: 0, blocked: 0, cancelled: 0 };
        for (const j of ciJobs) {
          const st = ciJobToRunStatus(j);
          if (st === 'passed') counts.passed += 1;
          else if (st === 'failed') counts.failed += 1;
          else if (st === 'cancelled') counts.cancelled += 1;
          else if (st === 'queued') counts.pending += 1;
          else counts.running += 1;
        }
        total = ciJobs.length;
      }
      const sqlStatus = sqlRow
        ? (sqlRow.active > 0 ? 'running' : (sqlRow.failed > 0 ? 'failed' : (sqlRow.passed > 0 ? 'passed' : 'cancelled')))
        : 'passed';
      const batch = {
        id: batchId, source: 'ga-ci', historyOnly: !run,
        status: run ? gaRunBatchStatus(run) : sqlStatus, paused: false,
        submittedAt: (run && toMs(run.createdAt, null)) || sqlRow?.startedAt || sqlRow?.finishedAt || 0,
        finishedAt: (() => {
          const ts = ciJobs.map((j) => (j.completedAt ? Date.parse(j.completedAt) : NaN)).filter((n) => Number.isFinite(n) && n > 0);
          if (ts.length) return Math.max(...ts);
          return run && run.status === 'completed' && run.updatedAt ? (Date.parse(run.updatedAt) || null) : (sqlRow?.finishedAt ?? null);
        })(),
        total, counts,
        branch: run?.headBranch ?? sqlRow?.branch ?? null, sha: run?.headSha ?? sqlRow?.sha ?? null,
        inputs: (run?.headBranch || run?.headSha) ? [{ branch: run?.headBranch || '', sha: run?.headSha || '' }] : [],
        title: run ? String(run.title || 'GitHub Actions 批次') : `${sqlRow?.sampleKind || 'GA'} 历史批次`,
        runNumber: run?.runNumber ?? null,
        externalUrl: run?.htmlUrl || (sqlRow?.externalUrl ? String(sqlRow.externalUrl).replace(/\/job\/\d+.*$/, '') : null),
        sampleKind: null,
        machineIds: ['ga-ci'],
        nodes: hostMap.size ? [...hostMap.values()] : (run ? [] : [machineNodeOf('ga-ci', 'ga')].filter(() => nodeInfo.has('ga-ci'))),
        ciJobs,
      };
      byId.set(batchId, batch);
    }

    let kwBatchIds = null;
    if (q) {
      try { kwBatchIds = history?.searchBatchIdsByKeyword(q) ?? new Set(); } catch { kwBatchIds = new Set(); }
    }
    const qLower = q.toLowerCase();
    // 与实际执行池标签同一判定：混合批次同时属于 physical 与 ga（两边筛选都能搜到）
    const poolsOfBatch = (b) => {
      if (b.source === 'ga-ci') return { ga: true, phys: false };
      let ga = false;
      let phys = false;
      for (const u of b.units ?? []) {
        if (!u || typeof u !== 'object') continue;
        if (u.machineKind === 'ga' || u.machineId === 'ga-ci' || String(u.machineId ?? '').startsWith('ga-ci:')) ga = true;
        else if (u.machineKind === 'physical' || u.machineId) phys = true;
      }
      for (const n of b.nodes ?? []) {
        if (n?.machineKind === 'ga') ga = true;
        else if (n?.machineKind === 'physical' && n.machineId !== 'ga-ci') phys = true;
      }
      if (!ga && Array.isArray(b.ciJobs) && b.ciJobs.length > 0) ga = true;
      if (!ga && !phys && b.source === 'testhub') {
        if (b.prefer === 'ga') ga = true; else phys = true;
      }
      return { ga, phys };
    };
    const all = [...byId.values()].filter((b) => {
      if (machineKind === 'physical' || machineKind === 'ga') {
        const pools = poolsOfBatch(b);
        if (machineKind === 'physical' && !pools.phys) return false;
        if (machineKind === 'ga' && !pools.ga) return false;
      }
      if (status && status !== 'all') {
        if (status === '__active') { if (!['running', 'queued'].includes(b.status)) return false; }
        else if (b.status !== status) return false;
      }
      if (kind && kind !== 'all' && b.source !== 'ga-ci' && b.sampleKind !== kind) return false;
      if (machine && machine !== 'all' && !(b.machineIds ?? []).includes(machine)) return false;
      if (qLower) {
        const nodeHay = (b.nodes ?? []).map((n) => `${n.machineId} ${n.cpuModel || ''} ${n.runnerName || ''}`).join(' ');
        const hay = `${b.id} ${b.title || ''} ${b.branch || ''} ${b.sha || ''} ${b.externalUrl || ''} ${nodeHay}`.toLowerCase();
        if (!hay.includes(qLower) && !(kwBatchIds && kwBatchIds.has(b.id))) return false;
      }
      return true;
    });
    all.sort((a, b) => (Number(b.submittedAt) || 0) - (Number(a.submittedAt) || 0));
    return { ok: true, total: all.length, limit, offset, items: all.slice(offset, offset + limit) };
  }

  function listSummaries() {
    const ids = new Set();
    try {
      for (const s of engine.list()) if (isPlainObject(s) && typeof s.id === 'string') ids.add(s.id);
    } catch {
      throw new HttpError(500, 'INTERNAL', 'internal error');
    }
    for (const id of Object.keys(state.jobs)) ids.add(id);
    let changedAny = false;
    const out = [];
    for (const id of ids) {
      const summary = readSummary(id);
      if (!isPlainObject(summary)) continue;
      const result = cursorFor(summary.id, summary, { save: false });
      if (result.changed) changedAny = true;
      out.push({ ...summary, cursor: result.cursor });
    }
    if (changedAny) saveState();
    return out;
  }

  function cleanupWaiter(waiter) {
    if (!waiter || waiter.done) return;
    waiter.done = true;
    if (waiter.timer) { clearTimeout(waiter.timer); waiter.timer = null; }
    waiters.delete(waiter);
    waiter.res.off?.('close', waiter.onClose);
    waiter.req.off?.('aborted', waiter.onAbort);
  }

  function finishWaiter(waiter, status, payload) {
    if (!waiter || waiter.done) return;
    cleanupWaiter(waiter);
    sendJson(waiter.res, status, payload);
  }

  function notifyWaiters() {
    if (closing || !waiters.size) return;
    const cache = new Map();
    let changedAny = false;
    for (const waiter of [...waiters]) {
      if (waiter.done) continue;
      let info = cache.get(waiter.jobId);
      if (!info) {
        let summary = null;
        let errored = false;
        try {
          summary = readSummary(waiter.jobId);
        } catch {
          errored = true;
        }
        if (summary && !isPlainObject(summary)) summary = null;
        if (!summary) {
          info = { missing: !errored, summary: null };
        } else {
          const result = cursorFor(waiter.jobId, summary, { save: false });
          if (result.changed) changedAny = true;
          info = { missing: false, summary, cursor: result.cursor };
        }
        cache.set(waiter.jobId, info);
      }
      if (info.missing) {
        finishWaiter(waiter, 404, { ok: false, code: 'NOT_FOUND', error: 'job not found' });
        continue;
      }
      if (info.summary && info.cursor !== waiter.baseline) {
        finishWaiter(waiter, 200, { ...info.summary, cursor: info.cursor });
      }
    }
    if (changedAny) saveState();
  }

  function safeNotify() {
    try { notifyWaiters(); } catch { /* notification must not break requests */ }
  }

  function runTick() {
    if (closing) return;
    try { ghCiReader?.tick(); } catch { /* GA 原生 CI 轮询不影响本地账本节拍 */ }
    try { void runGaDispatchTick(); } catch { /* GA 派发失败由批次内错误状态兜底 */ }
    let result;
    try {
      try { reloadPolicy(); policyFault=false; }
      catch { if(!policyFault)console.error('Invalid node-policy.json, retaining previous node policies'); policyFault=true; }
      result = engine.tick();
      history.tick();
      try { recordTerminalRunsToHistory(); } catch { /* 入库失败不影响调度节拍 */ }
      const now = Date.now();
      // 非账本批次（GA-only 等）保留清理低频执行：判断条件与删除规则保持不变，只是不再每 2 秒全量重算旧批次摘要。
      if (now - lastJobsRetentionScanAt >= jobsRetentionScanIntervalMs) {
        lastJobsRetentionScanAt = now;
        const expired = Object.keys(state.jobs).filter((id) => {
          if (inflight.has(id) || engine.ledger.state.requests[id]) return false;
          const s = readSummary(id);
          if (!s) return true;
          return TERMINAL_JOB_STATUS.has(s.status) && now - (s.submittedAt || 0) > 30 * 24 * 3600_000;
        });
        if (expired.length) {
          for (const id of expired) delete state.jobs[id];
          saveState();
        }
      }
    } catch {
      result = null;
    }
    if (result && typeof result.then === 'function') {
      result.then(safeNotify, safeNotify);
      return;
    }
    safeNotify();
  }

  let hubToolchainCachePromise = null;
  const hubToolchainVerified = { path: null, size: 0, mtimeMs: 0 };
  function ensureHubToolchainArchive(tcSpec) {
    if (hubToolchainCachePromise) return hubToolchainCachePromise;
    hubToolchainCachePromise = (async () => {
      const cacheDir = join(cfg.dir, 'toolchain-archives');
      mkdirSync(cacheDir, { recursive: true });
      const cachePath = join(cacheDir, tcSpec.assetName);
      const checkFileHash = (file, size) => {
        if (statSync(file).size !== size) return false;
        return createHash('sha256').update(readFileSync(file)).digest('hex') === tcSpec.sha256;
      };
      try {
        const st = statSync(cachePath);
        if (st.size === tcSpec.sizeBytes && hubToolchainVerified.path === cachePath && hubToolchainVerified.mtimeMs === st.mtimeMs) return cachePath;
        if (checkFileHash(cachePath, tcSpec.sizeBytes)) {
          hubToolchainVerified.path = cachePath; hubToolchainVerified.size = st.size; hubToolchainVerified.mtimeMs = st.mtimeMs;
          return cachePath;
        }
      } catch { /* cache miss */ }

      const doFetch = typeof deps.toolchainFetchImpl === 'function' ? deps.toolchainFetchImpl
        : (typeof deps.fetchImpl === 'function' ? deps.fetchImpl : globalThis.fetch);
      const res = await doFetch(tcSpec.url, {
        method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(600_000),
      });
      if (!res || res.status !== 200) throw new HttpError(502, 'TOOLCHAIN_FETCH_FAILED', `下载工具链失败（HTTP ${res ? res.status : 'none'}）`);
      const buf = Buffer.from(await res.arrayBuffer());
      const tmpPath = `${cachePath}.tmp-${process.pid}-${Date.now()}`;
      try {
        writeFileSync(tmpPath, buf);
        if (buf.length !== tcSpec.sizeBytes || createHash('sha256').update(buf).digest('hex') !== tcSpec.sha256) {
          throw new Error('工具链下载校验失败（大小或 SHA256 不符）');
        }
        renameSync(tmpPath, cachePath);
      } finally {
        try { if (statSync(tmpPath).isFile()) unlinkSync(tmpPath); } catch { /* ignore */ }
      }
      const st2 = statSync(cachePath);
      hubToolchainVerified.path = cachePath; hubToolchainVerified.size = st2.size; hubToolchainVerified.mtimeMs = st2.mtimeMs;
      return cachePath;
    })().finally(() => { hubToolchainCachePromise = null; });
    return hubToolchainCachePromise;
  }

  const ghConfig = () => normalizeGaCiConfig({ ...(githubRaw ?? {}), ...loadGaOverrides() }, process.env);

  async function handleWait(req, res, url, id) {
    const { after, timeoutMs } = parseWaitQuery(url);
    const summary = readSummary(id);
    if (!summary) throw new HttpError(404, 'NOT_FOUND', 'job not found');
    const { cursor } = cursorFor(id, summary);
    if (after !== cursor || TERMINAL_JOB_STATUS.has(summary.status)) {
      sendJson(res, 200, { ...summary, cursor });
      return;
    }
    if (timeoutMs <= 0) {
      sendJson(res, 200, { ...summary, cursor });
      return;
    }
    if (waiters.size >= MAX_WAITERS) throw new HttpError(429, 'TOO_MANY_WAITERS', 'too many waiters');
    const waiter = { req, res, jobId: id, baseline: cursor, done: false, timer: null, onClose: null, onAbort: null };
    waiter.onClose = () => cleanupWaiter(waiter);
    waiter.onAbort = () => cleanupWaiter(waiter);
    waiter.timer = setTimeout(() => {
      if (waiter.done) return;
      let latest;
      try {
        latest = readSummary(id);
      } catch {
        finishWaiter(waiter, 500, { ok: false, code: 'INTERNAL', error: 'internal error' });
        return;
      }
      if (!isPlainObject(latest)) {
        finishWaiter(waiter, 404, { ok: false, code: 'NOT_FOUND', error: 'job not found' });
        return;
      }
      let result;
      try {
        result = cursorFor(id, latest, { save: false });
      } catch {
        finishWaiter(waiter, 500, { ok: false, code: 'INTERNAL', error: 'internal error' });
        return;
      }
      finishWaiter(waiter, 200, { ...latest, cursor: result.cursor });
      if (result.changed) saveState();
    }, timeoutMs);
    waiter.timer.unref?.();
    res.once('close', waiter.onClose);
    req.once('aborted', waiter.onAbort);
    waiters.add(waiter);
  }

  // --suite full：服务端按 checkoutCfg 已同步的分支 ref 枚举全部测试文件并去重合并（多分支枚举合并成同一选择器集，plan 再按各分支 sha 展开）
  async function resolveSuiteFullTests(checkoutCfg, repo, branches) {
    const merged = new Set();
    for (const branch of branches) {
      const files = await listFilesForBranch(checkoutCfg, repo, branch);
      for (const f of fullSuiteSelectorsFromFiles(files)) merged.add(f);
    }
    return [...merged].sort();
  }

  async function executeSubmission(id, request, fingerprint) {
    let items, inputs, profile;
    try {
      profile = cfg.checkoutConfig.repos[request.repo].profile;
      const branches = [...new Set(request.branches)];
      let checkoutCfg = cfg.checkoutConfig;
      // 服务端收口分支同步：配置了 branchRemotes 时由 Hub 主动从私有远端拉取分支到 seed 的 fetched 命名空间
      if (branchSync && branchSync.enabledFor(request.repo)) {
        await branchSync.ensureBranches(request.repo, branches);
        checkoutCfg = branchSync.scopedCheckoutConfig(cfg.checkoutConfig, request.repo);
      }
      const tests = request.suite === 'full' ? await resolveSuiteFullTests(checkoutCfg, request.repo, branches) : [...new Set(request.tests)];
      const resolvedAll = await plan(checkoutCfg, {repo: request.repo, branches, tests});
      inputs = branches.map(branch => ({branch, sha:resolvedAll.find(item => item.branch === branch)?.sha}));
      if (inputs.some(item => !item.sha || (request.expected && request.expected !== item.sha))) throw new Error('head changed during planning');
      const resolved = request.domains?.length
        ? resolvedAll.filter((item) => matchesSelectorDomains(item.file, request.domains))
        : resolvedAll;
      // A second branch may name the very same commit. Only equal inputs share execution.
      const unique = new Map();
      for (const item of resolved) {
        const key = JSON.stringify([item.sha, item.kind, item.file]);
        if (!unique.has(key)) unique.set(key, item);
      }
      items = [...unique.values()];
      if (!items.length) throw new Error('empty selection after domain filter');
      if (profile === 'xiaowang') {
        const split = items.some(item => item.kind === 'game-e2e' && isDynamicVisualSpec(item.file))
          ? await splitVisualItems({
            root: cfg.checkoutConfig.repos[request.repo].path,
            items,
            shardIndices: request.visualShards ?? null,
            caseHashes: request.visualCases ?? null,
            weights: weightsFromDurations(readCaseDurations(cfg.dir)),
            balanceVisual: request.balanceVisual !== false,
          })
          : items;
        for (const file of Object.keys(request.visualShards ?? {})) {
          if (!split.some((item) => item.file === file && item.visual)) throw new Error(`visual shard filter matched no visual shard for ${file}`);
        }
        for (const file of Object.keys(request.visualCases ?? {})) {
          if (!split.some((item) => item.file === file && item.visual)) throw new Error(`case subset filter matched no visual shard for ${file}`);
        }
        items = [...groupPlan(split.filter(item => !item.visual)), ...split.filter(item => item.visual)];
        for (const offer of items) domainCommand({cwd: cfg.dir, offer});
      }
      // game-e2e 走物理机时默认使用 TestAgent 常驻 server 池；显式 warmServer:false 关闭。
      if (request.warmServer !== false) {
        items = items.map((item) => item.kind === 'game-e2e' ? { ...item, warmServer: true } : item);
      }
      // 视觉媒体产物仅对被显式声明 retainVisualEvidence 的动态视觉分片开启上传，日常批次零额外上传开销
      if (request.retainVisualEvidence === true) {
        items = items.map((item) => item.visual ? { ...item, retainVisualEvidence: true } : item);
      }
    } catch (error) {
      const safeMsg = String(error?.message || '').replace(/https?:\/\/[^\s/@]+@/g, 'https://').replace(/[A-Za-z]:\\[^\s"']+/g, '<path>').slice(0, 220);
      throw new HttpError(400, 'PLAN_FAILED', safeMsg ? `unable to plan requested job: ${safeMsg}` : 'unable to plan requested job');
    }
    if (!Array.isArray(items)) throw new HttpError(500, 'PLAN_FAILED', 'unable to plan requested job');
    const existing = hasOwn(state.jobs, id) && isPlainObject(state.jobs[id]) ? state.jobs[id] : null;
    if (existing && existing.fingerprint && existing.fingerprint !== fingerprint) {
      throw new HttpError(409, 'ID_CONFLICT', 'job id already used with a different request');
    }

    // 执行池选择只由 Hub server 按权重 + prefer（physical 时物理池可用即全进物理池）+ 固有规则决定；调用方不参与选池。
    const gaCfg = ghConfig();
    const gaAvailable = Boolean(ghCiReader && gaCfg.configured && gaCfg.weight > 0);
    let physWeight = 0;
    try { physWeight = physicalWeightSumFromNodes(engine.nodes()); } catch { physWeight = 0; }
    const alloc = allocateExecutionTargets({
      items, profile, prefer: request.prefer, gaWeight: gaCfg.weight, physicalWeight: physWeight, gaAvailable,
    });
    const physicalItems = alloc.physical;
    const gaPlans = planGaDispatches(alloc.ga, profile, { maxParallel: gaCfg.maxParallel });

    const predInLedger = request.afterJob && Boolean(engine.ledger.state.requests[request.afterJob]);
    const next = { ...(existing ?? {}), repo: request.repo, fingerprint, inputs, parentId: request.parentId, branches: [...new Set(request.branches)] };
    if (!Number.isFinite(next.submittedAt)) next.submittedAt = Date.now();
    if (!next.traceId && currentTraceId()) next.traceId = currentTraceId();
    if (request.afterJob) next.afterJob = request.afterJob; else delete next.afterJob;
    if (request.prefer) next.prefer = request.prefer; else delete next.prefer;
    if (gaPlans.length) {
      next.ga = {
        dispatches: gaPlans.map((p) => ({
          id: randomBytes(12).toString('hex'),
          suite: p.suite, kind: p.kind, branch: p.branch, sha: p.sha,
          files: [...p.files], filesInput: p.filesInput, shards: p.shards, ref: gaCfg.ref || 'main',
          checkoutRef: null, state: gaWorkspaceSync ? 'preparing' : 'planned',
          attempts: 0, prepareAttempts: 0, nextAttemptAtMs: 0, requestedAtMs: null, runId: null, lastError: null,
        })),
      };
    } else {
      delete next.ga;
    }
    delete next.pendingPhysical;

    try {
      if (physicalItems.length) {
        if (!request.afterJob || predInLedger) {
          await engine.submit({ id, repo: request.repo, items: physicalItems, afterJob: request.afterJob });
        } else {
          next.pendingPhysical = physicalItems;
        }
      }
    } catch {
      throw new HttpError(500, 'ENGINE_ERROR', 'submit failed');
    }
    state.jobs[id] = next;
    saveState();
    scheduleGaTick(50);
    let summary = null;
    try { summary = readSummary(id); } catch { summary = null; }
    if (!isPlainObject(summary)) throw new HttpError(500, 'ENGINE_ERROR', 'submit failed');
    const { cursor } = cursorFor(id, summary);
    return { ...summary, cursor };
  }

  function ownerMapForRuns() {
    if (Date.now() - runOwnerCache.at < 3000) return runOwnerCache.map;
    const map = new Map();
    for (const [jobId, job] of Object.entries(state.jobs)) {
      for (const d of job?.ga?.dispatches ?? []) {
        if (Number.isInteger(d.runId) && d.runId > 0) map.set(Number(d.runId), jobId);
      }
    }
    runOwnerCache = { at: Date.now(), map };
    return map;
  }

  // 只把仍非终态批次的 run 钉在 gh-ci 每轮优先/补拉名单里（历史终态批次不再永久钉住：
  // 否则 ownerMapForRuns 累积上百个历史 runId，doRefresh 每轮串行拉上百个 /runs/{id} 拖垮日志回收）。
  // 终态批次若仍有未回收日志的 job，由 gh-ci-runs 内存桶按 unharvested 自动保留补拉直至完成。
  function activePinnedRunIds() {
    const ids = new Set();
    for (const [jobId, job] of Object.entries(state.jobs)) {
      const dispatches = Array.isArray(job?.ga?.dispatches) ? job.ga.dispatches : [];
      if (!dispatches.length) continue;
      let terminal = false;
      try {
        const s = readSummary(jobId);
        terminal = Boolean(s && TERMINAL_JOB_STATUS.has(String(s.status || '')));
      } catch {
        terminal = false;
      }
      if (terminal) continue;
      for (const d of dispatches) {
        if (Number.isInteger(d.runId) && d.runId > 0) ids.add(Number(d.runId));
      }
    }
    return [...ids];
  }

  function scheduleGaTick(delayMs = 200) {
    if (closing || gaKickTimer) return;
    gaKickTimer = setTimeout(() => {
      gaKickTimer = null;
      void runGaDispatchTick();
    }, delayMs);
    gaKickTimer.unref?.();
  }

  /**
   * Hub 侧 GA 派发与跟踪状态机（异步，不阻塞提交 HTTP 响应）：
   * planned →（先落 requestedAtMs 再调 workflow_dispatch，崩溃不重复触发）→ dispatched → linked（关联 runId）；
   * 前序 afterJob 未终态或批次暂停时不派发；dispatch 多次失败置 failed，单元转为 blocked 并携带错误立即通知调用方。
   */
  async function runGaDispatchTick() {
    if (closing || gaTickRunning) return;
    gaTickRunning = true;
    let stateDirty = false;
    let needLinkFetch = false;
    try {
      const now = Date.now();
      // GitHub concurrency.group 只保留 1 个 pending：若已关联的 GA run 在未开跑任何测试前被 GitHub 顶掉（非用户取消），
      // 清掉旧 runId 退回 planned 自动重排；旧 runId 记入 retiredRunIds，避免链接循环按同 tag 再挑回旧的取消 run。
      if (ghCiReader) {
        for (const job of Object.values(state.jobs)) {
          if (!isPlainObject(job) || job.cancelled === true) continue;
          for (const d of job.ga?.dispatches ?? []) {
            if (!d || d.cancelled === true || d.state !== 'linked' || !d.runId) continue;
            if (!canRequeueGaPreStartCancellation(ghCiReader.getRun(d.runId), d)) continue;
            const retired = Array.isArray(d.retiredRunIds) ? d.retiredRunIds : [];
            d.retiredRunIds = [...retired, Number(d.runId)].slice(-10);
            d.supersededRetries = (Number(d.supersededRetries) || 0) + 1;
            d.runId = null;
            d.state = 'planned';
            d.requestedAtMs = 0;
            d.nextAttemptAtMs = now + 1000;
            d.lastError = null;
            stateDirty = true;
            runOwnerCache.at = 0;
            unitBatchSummaryCache.at = 0;
            lastGaLinkFetchAt = 0;
          }
        }
        // GA run 整体跑完但部分 matrix 分片被跳过（未执行文件投影为 infra blocked）时：
        // 不等批次落到 blocked 终态唤醒 Agent，直接在 Hub 内部把未执行文件拆出自动重派（有上限防死循环）。
        for (const [jobKey, job] of Object.entries(state.jobs)) {
          if (!isPlainObject(job) || job.cancelled === true || job.paused === true) continue;
          const snapshot = Array.isArray(job.ga?.dispatches) ? [...job.ga.dispatches] : [];
          let gaRows = null;
          for (const d of snapshot) {
            if (!d || d.cancelled === true || d.state !== 'linked' || !d.runId) continue;
            const runEntry = ghCiReader.getRun(d.runId);
            if (!runEntry?.run || runEntry.run.status !== 'completed') continue;
            if (gaRows === null) {
              try { gaRows = queryGaRowsForJob(jobKey); } catch { gaRows = []; }
            }
            let projected = [];
            try { projected = projectGaDispatchUnits(d, runEntry, gaRows); } catch { continue; }
            const plan = planGaUnexecutedRequeue(d, projected);
            if (!plan) continue;
            const nowMs = Date.now();
            if (plan.kept.length === 0) {
              d.retiredRunIds = [...(Array.isArray(d.retiredRunIds) ? d.retiredRunIds : []), Number(d.runId)].slice(-10);
              d.infraRequeues = (Number(d.infraRequeues) || 0) + 1;
              d.runId = null;
              d.state = 'planned';
              d.requestedAtMs = 0;
              d.nextAttemptAtMs = nowMs + 1000;
              d.lastError = null;
            } else {
              const oldShards = Math.max(1, Number(d.shards) || 1);
              d.files = [...plan.kept];
              d.filesInput = plan.kept.join(' ');
              d.shards = String(Math.min(oldShards, plan.kept.length));
              job.ga.dispatches.push({
                id: randomBytes(12).toString('hex'),
                suite: d.suite, kind: d.kind, branch: d.branch, sha: d.sha,
                files: [...plan.unexecuted], filesInput: plan.unexecuted.join(' '),
                shards: String(Math.min(oldShards, plan.unexecuted.length)),
                ref: d.ref || 'main', checkoutRef: d.checkoutRef ?? null,
                state: d.checkoutRef || !gaWorkspaceSync ? 'planned' : 'preparing',
                attempts: 0, prepareAttempts: 0, nextAttemptAtMs: nowMs + 1000,
                requestedAtMs: null, runId: null, lastError: null,
                infraRequeues: (Number(d.infraRequeues) || 0) + 1,
              });
            }
            stateDirty = true;
            runOwnerCache.at = 0;
            unitBatchSummaryCache.at = 0;
            lastGaLinkFetchAt = 0;
          }
        }
      }
      for (const id of Object.keys(state.jobs)) {
        const job = state.jobs[id];
        if (!isPlainObject(job) || job.cancelled === true) continue;
        const predDone = !job.afterJob || (() => {
          const pred = readSummary(job.afterJob);
          return Boolean(pred && TERMINAL_JOB_STATUS.has(pred.status));
        })();

        if (Array.isArray(job.pendingPhysical) && job.pendingPhysical.length && predDone && job.paused !== true) {
          const items = job.pendingPhysical;
          try {
            await engine.submit({ id, repo: job.repo, items });
            if (job.pendingPhysical === items) delete job.pendingPhysical;
            stateDirty = true;
          } catch { /* 下轮 tick 重试 */ }
        }

        const dispatches = Array.isArray(job.ga?.dispatches) ? job.ga.dispatches : [];
        for (const d of dispatches) {
          if (d.cancelled === true || d.runId) continue;
          // preparing：后台非阻塞准备公开仓 dispatch/<sha> 代码快照与匹配音频 asset（不阻塞 HTTP 与其它 dispatch 触发）
          if (d.state === 'preparing' && !job.paused && predDone && now >= (d.nextAttemptAtMs || 0) && !gaPrepareTasks.has(d.id)) {
            if (!gaWorkspaceSync) {
              d.state = 'failed';
              d.lastError = 'GA 工作区准备服务未就绪';
              stateDirty = true;
            } else if (gaPrepareTasks.size < 3) {
              const dispatchId = d.id;
              const jobId = id;
              const task = (async () => {
                try {
                  const ready = await gaWorkspaceSync.ensureReady({ repo: job.repo, sha: d.sha, baseRef: d.ref || ghConfig().ref || 'main' });
                  const curJob = state.jobs[jobId];
                  const cur = curJob?.ga?.dispatches?.find((x) => x.id === dispatchId);
                  if (!cur || cur.cancelled || curJob.cancelled || cur.state !== 'preparing') return;
                  cur.checkoutRef = ready.checkoutRef;
                  cur.state = 'planned';
                  cur.prepareAttempts = 0;
                  cur.nextAttemptAtMs = 0;
                  cur.lastError = null;
                  saveState();
                  scheduleGaTick(50);
                } catch (err) {
                  const curJob = state.jobs[jobId];
                  const cur = curJob?.ga?.dispatches?.find((x) => x.id === dispatchId);
                  if (!cur || cur.state !== 'preparing') return;
                  cur.prepareAttempts = (Number(cur.prepareAttempts) || 0) + 1;
                  cur.lastError = `GA 分支/音频准备失败：${String(err?.message || err).slice(0, 240)}`;
                  if (err?.permanent === true || cur.prepareAttempts >= 4) {
                    cur.state = 'failed';
                  } else {
                    cur.nextAttemptAtMs = Date.now() + Math.min(120_000, 15_000 * Math.pow(2, cur.prepareAttempts - 1));
                  }
                  saveState();
                }
              })().finally(() => {
                gaPrepareTasks.delete(dispatchId);
                scheduleGaTick(100);
                try { safeNotify(); } catch { /* ignore */ }
              });
              gaPrepareTasks.set(dispatchId, task);
            }
          }
          if (d.state === 'planned' && !job.paused && predDone && now >= (d.nextAttemptAtMs || 0)) {
            if (!ghCiReader) {
              d.state = 'failed';
              d.lastError = 'GA 服务未就绪';
              stateDirty = true;
              continue;
            }
            // 其它已触发 dispatch 还在 concurrency 组排队未开跑时暂缓触发，绝不顶掉它们；本 tick 内刚触发的 d 也会阻塞后续 d。
            let blockedByPendingGa = false;
            for (const otherJob of Object.values(state.jobs)) {
              if (!isPlainObject(otherJob) || otherJob.cancelled === true || blockedByPendingGa) continue;
              for (const other of otherJob.ga?.dispatches ?? []) {
                if (!other || other.id === d.id) continue;
                const otherRunEntry = other.runId ? ghCiReader.getRun(other.runId) : null;
                if (isGaDispatchBlockingNewTrigger(other, otherRunEntry, now)) { blockedByPendingGa = true; break; }
              }
            }
            if (blockedByPendingGa) {
              const nextAt = now + 3000;
              if (!d.nextAttemptAtMs || d.nextAttemptAtMs < nextAt) {
                d.nextAttemptAtMs = nextAt;
                stateDirty = true;
              }
              continue;
            }
            d.state = 'dispatched';
            d.attempts = (Number(d.attempts) || 0) + 1;
            d.requestedAtMs = Date.now();
            d.lastError = null;
            saveState(); // 先持久化触发时间与状态，避免进程崩溃后重复 workflow_dispatch
            try {
              await ghCiReader.trigger({ suite: d.suite, files: d.filesInput, shards: d.shards, ref: d.ref || ghConfig().ref || 'main', checkoutRef: d.checkoutRef || undefined, tag: d.id });
            } catch (err) {
              d.lastError = String(err?.message ?? 'GA workflow_dispatch failed').slice(0, 300);
              if (err?.permanent === true || err?.code === 'NO_GH_TOKEN' || d.attempts >= 5) {
                d.state = 'failed';
              } else {
                d.state = 'planned';
                d.nextAttemptAtMs = Date.now() + Math.min(60_000, 5_000 * Math.pow(2, d.attempts - 1));
              }
            }
            stateDirty = true;
          }
          if (d.state === 'dispatched' && !d.runId && !d.cancelled) needLinkFetch = true;
        }
      }

      if (needLinkFetch && ghCiReader) {
        if (Date.now() - lastGaLinkFetchAt >= 5000) {
          lastGaLinkFetchAt = Date.now();
          try {
            cachedGaCandidates = (await ghCiReader.listWorkflowDispatchRuns({ perPage: 50 }))
              .slice()
              .sort((a, b) => (a.createdAtMs || 0) - (b.createdAtMs || 0));
          } catch { /* 保留旧候选列表 */ }
        }
        const claimed = new Set(ownerMapForRuns().keys());
        for (const [jobId, job] of Object.entries(state.jobs)) {
          if (!isPlainObject(job) || job.cancelled === true) continue;
          for (const d of job.ga?.dispatches ?? []) {
            if (d.state !== 'dispatched' || d.runId || d.cancelled) continue;
            const ref = d.ref || 'main';
            const t0 = Number(d.requestedAtMs) || 0;
            const retiredIds = new Set(Array.isArray(d.retiredRunIds) ? d.retiredRunIds.map(Number) : []);
            // 优先按 run-name 中的 [dispatchId] tag 精确关联，彻底避免时间窗口误配
            let cand = cachedGaCandidates.find((c) => !claimed.has(c.id) && !retiredIds.has(Number(c.id)) && c.headBranch === ref
              && String(c.title || '').includes(`[${d.id}]`));
            if (!cand) {
              // 兼容升级窗口内未带 tag 的旧触发：绝不抢占带其它 dispatch tag 的运行
              cand = cachedGaCandidates.find((c) => !claimed.has(c.id) && !retiredIds.has(Number(c.id)) && c.headBranch === ref
                && !/\[[0-9a-f]{24}\]/.test(String(c.title || ''))
                && Number.isFinite(c.createdAtMs) && c.createdAtMs >= t0 - 20_000 && c.createdAtMs <= t0 + 15 * 60_000);
            }
            if (cand) {
              d.runId = Number(cand.id);
              d.state = 'linked';
              claimed.add(d.runId);
              try { history?.reassignGaRunJob?.(d.runId, jobId); } catch { /* ignore */ }
              stateDirty = true;
              runOwnerCache.at = 0;
              unitBatchSummaryCache.at = 0;
              try { ghCiReader.tick(); } catch { /* ignore */ }
            } else if (t0 > 0 && Date.now() - t0 > 5 * 60_000) {
              if ((d.attempts || 0) < 5) {
                d.state = 'planned';
                d.nextAttemptAtMs = Date.now() + 10_000;
              } else {
                d.state = 'failed';
                d.lastError = 'GitHub 未出现对应的 workflow_dispatch 运行';
              }
              stateDirty = true;
            }
          }
        }
      }
    } finally {
      gaTickRunning = false;
      if (stateDirty) saveState();
      try { safeNotify(); } catch { /* ignore */ }
    }
  }

  // An explicit recheck can already be queued when an older batch finishes.
  // Compare selectors, not the number of groups or visual shards. Explicit submissions
  // remain independent so an operator can still deliberately reproduce a failure.
  function matchingIncrement(repo, branch, sha, tests) {
    const wanted = new Set(tests);
    for (const id of Object.keys(state.jobs).reverse()) {
      const job = state.jobs[id];
      if (job.repo !== repo || job.inputs?.length !== 1 ||
          job.inputs[0].branch !== branch || job.inputs[0].sha !== sha) continue;
      const run = readSummary(id);
      if (!run || run.paused || run.afterJob || !['queued','running','passed'].includes(run.status)) continue;
      const files = new Set(run.units.flatMap(u => u.files ?? [u.file]));
      if (files.size === wanted.size && tests.every(file => files.has(file))) return id;
    }
    return null;
  }

  // Reconcile only when the owner collects the result. Keep the original verdict immutable.
  const checking = new Map();

  // 只重跑指定批里终态未通过（failed/blocked/cancelled）的单元：普通文件取其 files 选择器；动态视觉默认只带失败分片 index。
  function applyRetryFailedFrom(request) {
    if (!request.retryFailedFrom) return;
    const source = readSummary(request.retryFailedFrom);
    if (!source || !Array.isArray(source.units)) throw new HttpError(400, 'INVALID_REQUEST', 'unknown retryFailedFrom job');
    const files = new Set(request.tests.map(validateTestSelector));
    const failedShards = new Map();
    for (const unit of source.units) {
      if (!['failed', 'blocked', 'cancelled'].includes(unit.state)) continue;
      const unitFiles = Array.isArray(unit.files) && unit.files.length ? unit.files : [unit.file];
      for (const file of unitFiles) if (typeof file === 'string' && file) files.add(validateTestSelector(file));
      if (unit.visual && typeof unit.file === 'string' && Number.isSafeInteger(unit.visual.index)) {
        if (!failedShards.has(unit.file)) failedShards.set(unit.file, new Set());
        failedShards.get(unit.file).add(unit.visual.index);
      }
    }
    if (!files.size) throw new HttpError(400, 'INVALID_REQUEST', 'retryFailedFrom job has no failed, blocked or cancelled units');
    if (files.size > 512) throw new HttpError(400, 'INVALID_REQUEST', 'retry selection exceeds 512 tests; narrow it with --domains');
    request.tests = [...files].sort();
    // 调用方显式给了 --visual-shard / --cases 时以显式选择为准，否则自动只跑原批失败的分片。
    if (!request.visualShards && !request.visualCases && failedShards.size) {
      const map = Object.create(null);
      for (const [file, set] of failedShards) map[file] = [...set].sort((a, b) => a - b);
      try { request.visualShards = validateVisualShards(map); } catch (error) { throw new HttpError(400, 'INVALID_REQUEST', error.message); }
    }
    for (const map of [request.visualShards, request.visualCases]) {
      if (!map) continue;
      for (const key of Object.keys(map)) {
        if (!request.tests.includes(key)) throw new HttpError(400, 'INVALID_REQUEST', `${key} in visual shard/case filter is not in tests`);
      }
    }
  }

  async function collect(id, opts = {}) {
    const dryRun = opts.dryRun === true;
    const domains = opts.domains ?? null;
    const original = readSummary(id);
    if (!original) throw new HttpError(404, 'NOT_FOUND');
    const increments = [];
    const {repo} = original;
    if (!original.paused && TERMINAL_JOB_STATUS.has(original.status)) {
      for (const {branch,sha:base} of state.jobs[id]?.inputs ?? []) {
        const row = {branch,base,head:null,changed:0,jobId:null,review:null};
        increments.push(row);
        try {
          let headCfg = cfg.checkoutConfig;
          if (branchSync && branchSync.enabledFor(repo)) {
            await branchSync.ensureBranches(repo, [branch]);
            headCfg = branchSync.scopedCheckoutConfig(cfg.checkoutConfig, repo);
          }
          row.head = await branchHead(headCfg, repo, branch);
          if (base === row.head) continue;
          const hash = sha256Hex(canonicalJson([id,branch,base,row.head,...(domains?[domains]:[])]));
          const childId = [hash.slice(0,8),hash.slice(8,12),hash.slice(12,16),hash.slice(16,20),hash.slice(20,32)].join('-');
          if (!dryRun && state.jobs[childId]?.parentId === id && readSummary(childId)) {
            row.jobId = childId;
            row.changed = state.jobs[childId].changed ?? null;
            continue;
          }
          if (!dryRun && (state.jobs[childId] || readSummary(childId))) throw new Error('id conflict');
          const {selectIncrement} = await import('./increment.mjs');
          const tests = original.units.filter(u => u.sha === base).flatMap(u => u.files ?? [u.file]);
          const selected = await selectIncrement({
            ...cfg.checkoutConfig.repos[repo], base, head:row.head, tests,
            ...(domains ? { domains } : {}),
          });
          row.changed = selected.changed;
          row.review = selected.review;
          if (selected.review || !selected.tests.length) continue;
          const existing = matchingIncrement(repo, branch, row.head, selected.tests);
          if (dryRun) {
            row.dryRun = true;
            if (existing) { row.wouldReuse = existing; row.tests = selected.tests; }
            else { row.plannedJobId = childId; row.tests = selected.tests; }
            continue;
          }
          if (existing) {
            row.jobId = existing;
            row.reused = true;
            continue;
          }
          const request = validateJobRequest({
            id:childId, repo, branches:[branch], tests:selected.tests,
            ...(domains ? { domains } : {}),
            ...(state.jobs[id]?.prefer ? { prefer: state.jobs[id].prefer } : {}),
          }, cfg.checkoutConfig.repos);
          await executeSubmission(childId,{...request,expected:row.head,parentId:id},hash);
          state.jobs[childId].changed = row.changed;
          saveState();
          row.jobId = childId;
        } catch {
          row.review = 'Cannot confirm branch head or select affected tests. Refresh the repository and retry result.';
        }
      }
    }
    const {cursor}=cursorFor(id,original);
    return {...original,...(dryRun?{dryRun:true}:{}),cursor,increments,report:batchReport(original)};
  }

  async function handleSubmit(req, res) {
    const body = await parseJsonBody(req);
    // visualShards/visualCases 的键是仓库相对 spec 路径（最长 ~500 字符），不能套用默认 maxKey:64
    validateJsonTree(body, { maxDepth: 8, maxNodes: 8000, maxArray: 2048, maxString: 32768, maxKey: 512, maxKeys: 128 });
    const request = validateJobRequest(body, cfg.checkoutConfig.repos);
    if(request.afterJob&&!readSummary(request.afterJob))throw new HttpError(400,'INVALID_REQUEST','unknown predecessor');
    if(request.retryFailedFrom) applyRetryFailedFrom(request);
    const fpPayload = {
      repo: request.repo, branches: request.branches, tests: request.tests,
      ...(request.afterJob?{afterJob:request.afterJob}:{}),
      ...(request.domains?{domains:request.domains}:{}),
      ...(request.visualShards?{visualShards:request.visualShards}:{}),
      ...(request.visualCases?{visualCases:request.visualCases}:{}),
      ...(request.retryFailedFrom?{retryFailedFrom:request.retryFailedFrom}:{}),
      ...(request.balanceVisual === false ? { balanceVisual: false } : {}),
      ...(request.warmServer === false ? { warmServer: false } : {}),
      ...(request.retainVisualEvidence === true ? { retainVisualEvidence: true } : {}),
      ...(request.prefer ? { prefer: request.prefer } : {}),
      ...(request.suite ? { suite: request.suite } : {}),
    };
    const fingerprint = sha256Hex(canonicalJson(fpPayload));
    let id = request.id;
    if (id) {
      const prior = hasOwn(state.jobs, id) ? state.jobs[id] : null;
      if (prior && prior.fingerprint !== fingerprint) throw new HttpError(409, 'ID_CONFLICT', 'job id already used with a different request');
      if (!prior) {
        let existing = null;
        try { existing = readSummary(id); } catch { existing = null; }
        if (existing) throw new HttpError(409, 'ID_CONFLICT', 'job id already exists');
      } else {
        let existing = null;
        try { existing = readSummary(id); } catch { existing = null; }
        if (isPlainObject(existing)) {
          const { cursor } = cursorFor(id, existing);
          sendJson(res, 200, { ...existing, cursor });
          return;
        }
      }
      const active = inflight.get(id);
      if (active) {
        if (active.fingerprint !== fingerprint) throw new HttpError(409, 'ID_CONFLICT', 'job id already used with a different request');
        const summary = await active.promise;
        sendJson(res, 200, summary);
        return;
      }
    } else {
      do { id = randomUUID(); } while (hasOwn(state.jobs, id));
    }
    const run = executeSubmission(id, request, fingerprint);
    if (request.id) inflight.set(id, { fingerprint, promise: run });
    try {
      const summary = await run;
      sendJson(res, 200, summary);
    } finally {
      if (request.id && inflight.get(id)?.promise === run) inflight.delete(id);
    }
  }

  async function streamBundle(req, res, repo, sha, base) {
    let file;
    try {
      file = await makeBundle(cfg.checkoutConfig, repo, sha, base);
    } catch {
      throw new HttpError(500, 'BUNDLE_FAILED', 'bundle unavailable');
    }
    if (typeof file !== 'string' || !isAbsolute(file)) throw new HttpError(500, 'BUNDLE_FAILED', 'bundle unavailable');
    let size;
    try {
      const stat = statSync(file);
      if (!stat.isFile()) throw new Error('not a file');
      size = stat.size;
    } catch {
      throw new HttpError(500, 'BUNDLE_FAILED', 'bundle unavailable');
    }
    if (res.destroyed || res.writableEnded) return;
    const stream = createReadStream(file);
    let opened = false;
    let failed = false;
    const destroyStream = () => { try { stream.destroy(); } catch { /* ignore */ } };
    req.once('aborted', destroyStream);
    res.once('close', () => { if (!res.writableEnded) destroyStream(); });
    stream.on('error', () => {
      if (failed) return;
      failed = true;
      if (!opened) {
        if (!res.headersSent) sendError(res, 500, 'BUNDLE_FAILED', 'bundle unavailable');
        else if (!res.destroyed) res.destroy();
      } else if (!res.destroyed) {
        res.destroy();
      }
    });
    stream.once('open', () => {
      opened = true;
      if (res.destroyed || res.writableEnded) { destroyStream(); return; }
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(size),
        'content-disposition': `attachment; filename="${sha}.bundle"`,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        connection: 'close',
      });
      stream.pipe(res);
    });
  }

  async function handleAgent(machineId,op,body){
      const logUnit = typeof body?.ledgerUnitId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(body.ledgerUnitId) ? body.ledgerUnitId : '-';
      const logSocketResult = (status, code) => {
        if (op !== 'accept' && op !== 'started' && op !== 'done' && status !== 'error') return;
        const safeOp = AGENT_OPS.has(op) ? op : 'unknown';
        const safeCode = typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? ` code=${code}` : '';
        try { console.error(`[testhub] ${traceLogPrefix()}op=${safeOp} unit=${logUnit} status=${status}${safeCode}`); } catch { /* ignore */ }
      };
      try {
        if(!AGENT_OPS.has(op)||!isPlainObject(body))throw new HttpError(400,'INVALID_REQUEST');
        validateJsonTree(body, { maxDepth: 8, maxNodes: 2000, maxArray: 512, maxString: 32768, maxKey: 64, maxKeys: 128 });
        if (typeof body.sessionId !== 'string' || !UUID_RE.test(body.sessionId)) {
          throw new HttpError(400, 'INVALID_REQUEST', 'sessionId must be a UUID');
        }
        assertMachineIdentity(body, machineId);
        const cleanBody = { ...body };
        delete cleanBody.machineId;
        let result;
        try {
          result = await engine.handle(machineId, op, cleanBody);
          const tid = currentTraceId();
          const lid = typeof cleanBody.ledgerUnitId === 'string' ? cleanBody.ledgerUnitId : null;
          if (tid && lid) {
            unitTraceMap.set(lid, tid);
            if (unitTraceMap.size > 50_000) {
              const oldest = unitTraceMap.keys().next().value;
              if (oldest !== undefined) unitTraceMap.delete(oldest);
            }
          }
          if (op === 'done' && cleanBody.result && Number(cleanBody.result.code) !== 0) {
            errorLogger.record({
              traceId: tid, stage: 'hub:unit-failed', machineId, unitId: lid,
              message: String(cleanBody.result.error || 'unit failed'),
              code: cleanBody.result.code,
            });
          }
        } catch (error) {
          throw mapEngineError(error);
        } finally {
          safeNotify();
        }
        const payload = result === undefined || result === null
          ? { ok: true }
          : (!isPlainObject(result)
            ? { ok: true }
            : (typeof result.ok === 'boolean'
              ? result
              : (hasOwn(result, 'error') || hasOwn(result, 'code')) ? { ok: false, ...result } : { ok: true, ...result }));
        if (payload.ok === false) logSocketResult('rejected', payload.code);
        else logSocketResult('ok');
        // health ACK 顺带下发 Hub 当前发布版本描述、测试数据保留策略与专用种子刷新指令（纯附加字段，旧 TestAgent 忽略）
        if (op === 'health' && payload.ok !== false) {
          const rel = await agentReleaseStore.manifest();
          const base = rel ? { ...payload, agentRelease: rel } : payload;
          let sd = null;
          if (seedSyncController) {
            try {
              seedSyncController.recordAgentReport(machineId, cleanBody.seedState, cleanBody.seedSyncResult);
              sd = seedSyncController.directiveFor(machineId);
            } catch { /* 种子指令异常不影响健康心跳 */ }
          }
          let cc = null;
          try { cc = cliConfigDistributor ? cliConfigDistributor.directiveFor(machineId) : null; } catch { /* 配置下发异常不影响心跳 */ }
          const retentionBase = retentionStore.directive();
          // 全局 data-retention.workDir 仅作默认目录；node-policy 中本机 workDir 覆盖优先，两者都未设时传 null 保持本机 agent.json dir 语义
          const machineRetention = { ...retentionBase, workDir: resolveEffectiveWorkDir(policyOf(machineId)?.workDir, retentionBase.workDir, null) };
          return { ...base, dataRetention: machineRetention, ...(sd ? { seedSync: sd } : {}), ...(cc ? { cliConfig: cc } : {}) };
        }
        return payload;
      } catch (error) {
        const rawCode = error instanceof HttpError && typeof error.code === 'string' ? error.code : (typeof error?.code === 'string' ? error.code : 'ENGINE_ERROR');
        logSocketResult('error', rawCode);
        throw error;
      }
  }

  const UNIT_RESULT_STATES = new Set(['pending', 'reserved', 'running', 'committing', 'passed', 'failed', 'blocked', 'cancelled']);
  const caseDetailCache = new Map(); // unitId:sha256 -> parsed detail JSON（不可变文件，按内容哈希做 key）

  function singleQueryParams(url, allowed) {
    const out = Object.create(null);
    for (const [k, v] of url.searchParams) {
      if (!allowed.has(k)) throw new HttpError(400, 'INVALID_QUERY', `unknown query parameter: ${k}`);
      if (Object.hasOwn(out, k)) throw new HttpError(400, 'INVALID_QUERY', `duplicate query parameter: ${k}`);
      out[k] = v;
    }
    return out;
  }

  function intParam(raw, { def, min, max, name }) {
    if (raw === undefined) return def;
    if (!/^\d+$/.test(String(raw))) throw new HttpError(400, 'INVALID_QUERY', `${name} must be an integer`);
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < min || n > max) throw new HttpError(400, 'INVALID_QUERY', `${name} out of range`);
    return n;
  }

  function parseBatchResultsQuery(url) {
    const p = singleQueryParams(url, new Set(['state', 'after', 'limit', 'tail']));
    let states = null;
    if (p.state !== undefined && p.state !== 'all' && p.state !== '') {
      const list = p.state.split(',').map((x) => x.trim()).filter(Boolean);
      if (!list.length || list.some((x) => !UNIT_RESULT_STATES.has(x))) {
        throw new HttpError(400, 'INVALID_QUERY', 'state must be comma-separated unit states or all');
      }
      states = new Set(list);
    }
    const after = p.after === undefined || p.after === '' ? null : p.after;
    if (after !== null && !/^[\x21-\x7e]{1,128}$/.test(after)) throw new HttpError(400, 'INVALID_QUERY', 'invalid after cursor');
    const limit = intParam(p.limit, { def: 50, min: 1, max: 200, name: 'limit' });
    let tail = false;
    if (p.tail !== undefined) {
      if (p.tail === '1' || p.tail === 'true') tail = true;
      else if (p.tail !== '0' && p.tail !== 'false') throw new HttpError(400, 'INVALID_QUERY', 'tail must be 0 or 1');
    }
    return { states, after, limit, tail };
  }

  function parseUnitResultQuery(url) {
    const p = singleQueryParams(url, new Set(['cases', 'after', 'limit', 'job']));
    const cases = p.cases === undefined ? null : p.cases;
    if (cases !== null && !['all', 'failed', 'passed', 'skipped'].includes(cases)) {
      throw new HttpError(400, 'INVALID_QUERY', 'cases must be all, failed, passed or skipped');
    }
    const after = intParam(p.after, { def: 0, min: 0, max: 10_000_000, name: 'after' });
    const limit = intParam(p.limit, { def: 200, min: 1, max: 2000, name: 'limit' });
    let job = null;
    if (p.job !== undefined) job = decodeJobId(p.job);
    return { cases, after, limit, job };
  }

  function readCaseDetailVerified(unitId, meta) {
    if (!meta || meta.name !== CASE_DETAIL_FILE || typeof meta.sha256 !== 'string') return { available: false, reason: 'no-detail-receipt' };
    let st = null;
    try { st = statSync(evidenceFilePath(cfg.dir, unitId, CASE_DETAIL_FILE)); } catch { st = null; }
    if (!st) return { available: false, reason: 'detail-file-missing' };
    const key = `${unitId}:${meta.sha256}:${st.mtimeMs}:${st.size}`;
    if (caseDetailCache.has(key)) return caseDetailCache.get(key);
    let out;
    try {
      const filePath = evidenceFilePath(cfg.dir, unitId, CASE_DETAIL_FILE);
      if (!st.isFile() || st.size !== meta.size || st.size > MAX_EVIDENCE_FILE_BYTES) out = { available: false, reason: 'size-mismatch' };
      else {
        const buf = readFileSync(filePath);
        if (createHash('sha256').update(buf).digest('hex') !== meta.sha256) out = { available: false, reason: 'sha256-mismatch' };
        else {
          const parsed = JSON.parse(buf.toString('utf8'));
          if (!parsed || !Array.isArray(parsed.cases) || !parsed.summary) out = { available: false, reason: 'invalid-detail-json' };
          else out = { available: true, parsed, sha256: meta.sha256, size: meta.size };
        }
      }
    } catch {
      out = { available: false, reason: 'detail-file-missing' };
    }
    caseDetailCache.set(key, out);
    if (caseDetailCache.size > 64) caseDetailCache.delete(caseDetailCache.keys().next().value);
    return out;
  }

  async function handleRequest(req, res) {
    if (typeof req.url !== 'string' || req.url.length > MAX_URL_LENGTH) throw new HttpError(414, 'URI_TOO_LONG', 'request URI too long');
    let url;
    try {
      url = new URL(req.url, 'http://127.0.0.1');
    } catch {
      throw new HttpError(400, 'BAD_REQUEST', 'invalid request URL');
    }
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();
    const methodNotAllowed = (allow) => sendError(res, 405, 'METHOD_NOT_ALLOWED', 'method not allowed', { allow });
    const notFound = () => sendError(res, 404, 'NOT_FOUND', 'not found');

    if (dashboardHash && (assets.has(pathname)||pathname==='/api/status'||pathname==='/api/runs'||pathname==='/api/batches')){
      if(method!=='GET')return methodNotAllowed('GET');
      if(!timingSafeEqual(dashboardHash,createHash('sha256').update(req.headers.authorization??'').digest())){
        return sendError(res,401,'Unauthorized','Admin login required',{'WWW-Authenticate':'Basic realm="TestHub Admin", charset="UTF-8"'});
      }
      res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
      res.setHeader('Referrer-Policy','no-referrer');
      res.setHeader('X-Content-Type-Options','nosniff');
      res.setHeader('Cache-Control','no-store');
      if(pathname==='/api/status') return sendJsonText(res,200,buildStatusPayloadText());
      if(pathname==='/api/runs') return sendJson(res,200,searchUnifiedRuns(url.searchParams));
      if(pathname==='/api/batches') return sendJson(res,200,searchUnifiedBatches(url.searchParams));
      const [file,mime]=assets.get(pathname);
      const bytes=readFileSync(new URL(file,import.meta.url));
      return res.writeHead(200,{'content-type':mime+'; charset=utf-8'}).end(bytes);
    }
    if (pathname === '/healthz') {
      if (method !== 'GET') return methodNotAllowed('GET');
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/version') {
      if (method !== 'GET') return methodNotAllowed('GET');
      return sendJson(res, 200, { ok: true, version: hubBuildInfo.version, deployedAt: hubBuildInfo.deployedAt, startedAt: hubStartedAt });
    }

    if (pathname === '/v1/mirror') {
      requireAdmin(req,cfg.credentials);
      return serveMirror(req,res,cfg.checkoutConfig);
    }
    if (pathname.startsWith('/v1/nodes/') && pathname.endsWith('/policy')) {
      requireAdmin(req,cfg.credentials);
      if(method!=='POST')return methodNotAllowed('POST');
      const id=decodeSegment(pathname.slice('/v1/nodes/'.length,-'/policy'.length));
      if(!hasOwn(cfg.checkoutConfig.agents,id))return notFound();
      const body=await parseJsonBody(req);
      if(!isPlainObject(body)||!Object.keys(body).length||Object.keys(body).some(k=>!['enabled','delivery','runnerConcurrency','cpuBudget','weight','workDir'].includes(k))
        || (hasOwn(body,'enabled')&&typeof body.enabled!=='boolean')
        || (hasOwn(body,'delivery')&&!['auto','hub','seed'].includes(body.delivery))
        || (hasOwn(body,'runnerConcurrency')&&!(body.runnerConcurrency===null||(Number.isInteger(body.runnerConcurrency)&&body.runnerConcurrency>=1&&body.runnerConcurrency<=8)))
        || (hasOwn(body,'weight')&&(!Number.isInteger(body.weight)||body.weight<1)))throw new HttpError(400,'INVALID_REQUEST');
      reloadPolicy();
      const next=Object.fromEntries(policies);
      const merged={...policyOf(id),...body};
      if(body.runnerConcurrency===null)delete merged.runnerConcurrency;
      if(hasOwn(body,'cpuBudget')){
        const patch=validateMachineBudgetOrThrow(body.cpuBudget,true);
        if(patch===null)delete merged.cpuBudget;
        else merged.cpuBudget={...(policyOf(id)?.cpuBudget||{}),...patch};
      }
      if(hasOwn(body,'workDir')){
        const wd=validateMachineWorkDirOrThrow(body.workDir,true);
        if(wd===null)delete merged.workDir; else merged.workDir=wd;
      }
      next[id]=merged;
      const temp=policyPath+'.'+randomUUID();
      try{
        writeFileSync(temp,JSON.stringify(next,null,2),{flag:'wx',mode:0o600});
        renameSync(temp,policyPath);
      }finally{try{unlinkSync(temp)}catch{}}
      reloadPolicy();
      safeNotify();
      return sendJson(res,200,{machineId:id,...policyOf(id)});
    }

    if (pathname.startsWith('/v1/nodes/') && pathname.endsWith('/cli-config')) {
      requireAdmin(req, cfg.credentials);
      if (method !== 'POST') return methodNotAllowed('POST');
      const id = decodeSegment(pathname.slice('/v1/nodes/'.length, -'/cli-config'.length));
      if (!MACHINE_RE.test(id) || !registered(id) || machineKindOf(id) === 'ga') return notFound();
      const body = await parseJsonBody(req);
      if (Object.keys(body).some((k) => k !== 'enabled') || (hasOwn(body, 'enabled') && typeof body.enabled !== 'boolean')) {
        throw new HttpError(400, 'INVALID_REQUEST', 'cli-config accepts only boolean enabled');
      }
      const enabled = body.enabled !== false;
      try {
        if (enabled) cliConfigDistributor.requestDistribution(id);
        else cliConfigDistributor.cancelDistribution(id);
      } catch (error) {
        throw new HttpError(500, 'INTERNAL', String(error?.message || error).slice(0, 120));
      }
      safeNotify();
      return sendJson(res, 200, { ok: true, machineId: id, enabled, cliConfig: cliConfigDistributor.statusFor(id, null) });
    }

    if (pathname.startsWith('/v1/nodes/') && pathname.endsWith('/labels')) {
      requireAdmin(req, cfg.credentials);
      if (method !== 'POST') return methodNotAllowed('POST');
      const id = decodeSegment(pathname.slice('/v1/nodes/'.length, -'/labels'.length));
      if (!hasOwn(cfg.checkoutConfig.agents, id)) return notFound();
      const body = await parseJsonBody(req);
      if (!isPlainObject(body) || !Object.keys(body).length || Object.keys(body).some((k) => !['labels', 'add', 'remove'].includes(k))) {
        throw new HttpError(400, 'INVALID_REQUEST', 'expected labels or add/remove');
      }
      const checkLabels = (list, field) => {
        if (!Array.isArray(list) || list.length > 32 || list.some((l) => typeof l !== 'string' || !LABEL_RE.test(l))) {
          throw new HttpError(400, 'INVALID_REQUEST', `invalid labels in ${field}`);
        }
        return list;
      };
      if (hasOwn(body, 'labels') && (hasOwn(body, 'add') || hasOwn(body, 'remove'))) {
        throw new HttpError(400, 'INVALID_REQUEST', 'labels cannot combine with add/remove');
      }
      let nextHub;
      if (hasOwn(body, 'labels')) {
        nextHub = [...new Set(checkLabels(body.labels, 'labels'))];
      } else {
        if (!hasOwn(body, 'add') && !hasOwn(body, 'remove')) throw new HttpError(400, 'INVALID_REQUEST', 'expected add or remove');
        const set = new Set(machineLabelsMap.get(id) ?? []);
        for (const l of checkLabels(hasOwn(body, 'remove') ? body.remove : [], 'remove')) set.delete(l);
        for (const l of checkLabels(hasOwn(body, 'add') ? body.add : [], 'add')) set.add(l);
        nextHub = [...set];
      }
      if (nextHub.length > 32) throw new HttpError(400, 'INVALID_REQUEST', 'too many labels');
      const previous = machineLabelsMap.get(id);
      if (nextHub.length) machineLabelsMap.set(id, nextHub); else machineLabelsMap.delete(id);
      try { saveMachineLabels(); } catch (error) {
        if (previous) machineLabelsMap.set(id, previous); else machineLabelsMap.delete(id);
        throw error;
      }
      engine.syncMachineLabels?.(id);
      safeNotify();
      return sendJson(res, 200, { ok: true, machineId: id, hubLabels: machineLabelsMap.get(id) ?? [], labels: engine.labelsFor?.(id) ?? nextHub });
    }

    if (pathname.startsWith('/v1/nodes/') && pathname.endsWith('/remark')) {
      requireAdmin(req, cfg.credentials);
      if (method !== 'POST') return methodNotAllowed('POST');
      const id = decodeSegment(pathname.slice('/v1/nodes/'.length, -'/remark'.length));
      if (!MACHINE_RE.test(id) || !registered(id)) return notFound();
      const body = await parseJsonBody(req);
      if (!isPlainObject(body) || Object.keys(body).length !== 1 || typeof body.remark !== 'string' || body.remark.length > 200) {
        throw new HttpError(400, 'INVALID_REQUEST', 'expected { remark: string }');
      }
      const cleaned = cleanRemark(body.remark);
      let current = {};
      try {
        const parsed = JSON.parse(readFileSync(remarksPath, 'utf8').replace(/^﻿/, ''));
        if (isPlainObject(parsed)) current = parsed;
      } catch { /* start fresh */ }
      const next = {};
      for (const [k, v] of Object.entries(current)) if (k !== id && cleanRemark(v)) next[k] = cleanRemark(v);
      if (cleaned) next[id] = cleaned;
      writeJsonAtomic(remarksPath, next);
      safeNotify();
      return sendJson(res, 200, { ok: true, machineId: id, remark: remarkOf(id) });
    }

    // 预估接口：只返回预估秒数与门禁结论，不做任何 git/执行/触发动作，也不暴露内部连接信息。
    if (pathname === '/v1/estimates') {
      if (method !== 'POST') return methodNotAllowed('POST');
      requireAdmin(req, cfg.credentials);
      const body = await parseJsonBody(req);
      if (!isPlainObject(body)) throw new HttpError(400, 'INVALID_REQUEST', 'expected JSON object body');
      for (const key of Object.keys(body)) {
        if (!['repo', 'tests', 'prefer', 'suite', 'branch', 'branches'].includes(key)) throw new HttpError(400, 'INVALID_REQUEST', `unknown estimate field: ${key}`);
      }
      if (typeof body.repo !== 'string' || !REPO_RE.test(body.repo) || !hasOwn(cfg.checkoutConfig.repos, body.repo)) {
        throw new HttpError(400, 'INVALID_REQUEST', 'unknown repo');
      }
      const estSuiteFull = hasOwn(body, 'suite');
      if (estSuiteFull && body.suite !== 'full') throw new HttpError(400, 'INVALID_REQUEST', "suite must be 'full'");
      if (!estSuiteFull && (hasOwn(body, 'branch') || hasOwn(body, 'branches'))) {
        throw new HttpError(400, 'INVALID_REQUEST', 'branch/branches is only valid with suite full');
      }
      if (estSuiteFull && !(body.tests === undefined || (Array.isArray(body.tests) && body.tests.length === 0))) {
        throw new HttpError(400, 'INVALID_REQUEST', 'suite full estimates enumerate tests on the server; omit tests or pass []');
      }
      if (!estSuiteFull && (!Array.isArray(body.tests) || body.tests.length < 1 || body.tests.length > 512)) {
        throw new HttpError(400, 'INVALID_REQUEST', 'tests must be a bounded non-empty array (1..512)');
      }
      if (hasOwn(body, 'prefer') && body.prefer !== 'ga' && body.prefer !== 'physical') {
        throw new HttpError(400, 'INVALID_REQUEST', "prefer must be 'ga' or 'physical'");
      }
      let tests;
      if (estSuiteFull) {
        let estBranches = ['main'];
        if (hasOwn(body, 'branch')) {
          validateBranchName(body.branch);
          estBranches = [body.branch];
        } else if (hasOwn(body, 'branches')) {
          if (!Array.isArray(body.branches) || body.branches.length < 1 || body.branches.length > 8) {
            throw new HttpError(400, 'INVALID_REQUEST', 'branches must contain 1 to 8 branch names');
          }
          for (const b of body.branches) validateBranchName(b);
          estBranches = [...new Set(body.branches)];
        }
        let checkoutCfg = cfg.checkoutConfig;
        try {
          if (branchSync && branchSync.enabledFor(body.repo)) {
            await branchSync.ensureBranches(body.repo, estBranches);
            checkoutCfg = branchSync.scopedCheckoutConfig(cfg.checkoutConfig, body.repo);
          }
          tests = await resolveSuiteFullTests(checkoutCfg, body.repo, estBranches);
        } catch (error) {
          throw new HttpError(400, 'INVALID_REQUEST', `unable to enumerate suite full files: ${String(error?.message || error).slice(0, 180)}`);
        }
        if (!tests.length) throw new HttpError(400, 'INVALID_REQUEST', 'suite full found no test files');
      } else {
        tests = [...new Set(body.tests.map(validateTestSelector))];
      }
      const profile = cfg.checkoutConfig.repos[body.repo].profile;
      let rawItems;
      try { rawItems = classifySelectorsForEstimate(profile, tests); }
      catch (error) { throw new HttpError(400, 'INVALID_REQUEST', String(error?.message ?? 'invalid selector').slice(0, 160)); }

      const gaCfg = ghConfig();
      let engineNodes = [];
      try { engineNodes = engine.nodes(); } catch { engineNodes = []; }
      const onlinePhys = engineNodes.filter((n) => n.enabled !== false && n.online === true && n.machineKind !== 'ga');
      const physSlots = onlinePhys.reduce((s, n) => s + Math.max(1, Number(n.targetSlots) || 1), 0) || 1;
      const physicalWeight = physicalWeightSumFromNodes(engineNodes);
      const gaAvailable = Boolean(ghCiReader && gaCfg.configured && gaCfg.weight > 0);

      const allFiles = [...new Set(rawItems.flatMap((it) => (Array.isArray(it.files) && it.files.length ? it.files : [it.file])).filter((f) => typeof f === 'string' && !f.startsWith('@')))];
      const allKinds = [...new Set(rawItems.map((it) => it.kind))];
      let samples = { fileSamples: new Map(), kindSamples: new Map() };
      try { samples = history?.queryDurationSamples?.(allFiles, allKinds) ?? samples; } catch { /* 无样本时用类型默认值 */ }
      const medianSec = (arr) => {
        if (!Array.isArray(arr) || !arr.length) return null;
        const s = [...arr].sort((a, b) => a - b);
        const mid = Math.floor(s.length / 2);
        const ms = s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
        return ms / 1000;
      };
      const fileMedians = new Map();
      for (const [f, arr] of samples.fileSamples) { const v = medianSec(arr); if (v !== null) fileMedians.set(f, v); }
      const kindMedians = new Map();
      for (const [k, arr] of samples.kindSamples) { const v = medianSec(arr); if (v !== null) kindMedians.set(k, v); }

      const est = estimateExecutionDuration({
        items: rawItems, profile, prefer: body.prefer,
        gaWeight: gaCfg.weight, physicalWeight, gaAvailable,
        physicalParallelSlots: physSlots, fileMedians, kindMedians,
        gaMaxParallel: gaCfg.maxParallel,
      });
      return sendJson(res, 200, {
        ok: true, repo: body.repo, selectorCount: tests.length, filesCount: allFiles.length,
        sampledFiles: allFiles.filter((f) => fileMedians.has(f)).length,
        ...est,
      });
    }

    if (pathname === '/v1/ga-config') {
      requireAdmin(req, cfg.credentials);
      if (method === 'GET') return sendJson(res, 200, { ok: true, config: githubSummary() });
      if (method !== 'POST') return methodNotAllowed('GET, POST');
      const body = await parseJsonBody(req);
      if (!isPlainObject(body) || !Object.keys(body).length) throw new HttpError(400, 'INVALID_REQUEST', 'expected non-empty ga-config body');
      for (const key of Object.keys(body)) {
        if (!GA_OVERRIDE_FIELDS.has(key)) throw new HttpError(400, 'INVALID_REQUEST', `unknown ga-config field: ${key}`);
        if (key === 'weight') {
          if (!Number.isInteger(body.weight) || body.weight < 0 || body.weight > GA_WEIGHT_MAX) {
            throw new HttpError(400, 'INVALID_REQUEST', `weight must be an integer in 0..${GA_WEIGHT_MAX}`);
          }
        } else if (key === 'owner') {
          if (typeof body.owner !== 'string' || !GA_OWNER_RE.test(body.owner)) throw new HttpError(400, 'INVALID_REQUEST', 'invalid owner');
        } else if (key === 'repo') {
          if (typeof body.repo !== 'string' || !GA_REPO_RE.test(body.repo) || body.repo.includes('..')) throw new HttpError(400, 'INVALID_REQUEST', 'invalid repo');
        } else if (key === 'workflowId') {
          if (typeof body.workflowId !== 'string' || !GA_WF_RE.test(body.workflowId)) throw new HttpError(400, 'INVALID_REQUEST', 'invalid workflowId');
        } else if (key === 'maxParallel') {
          if (!Number.isInteger(body.maxParallel) || body.maxParallel < 1 || body.maxParallel > GA_MAX_PARALLEL_LIMIT) {
            throw new HttpError(400, 'INVALID_REQUEST', `maxParallel must be an integer in 1..${GA_MAX_PARALLEL_LIMIT}`);
          }
        } else if (key === 'ref') {
          if (typeof body.ref !== 'string' || body.ref.length > 200 || body.ref.includes('..') || !/^[A-Za-z0-9][A-Za-z0-9/._-]*$/.test(body.ref)) {
            throw new HttpError(400, 'INVALID_REQUEST', 'invalid ref');
          }
        }
      }
      writeJsonAtomic(gaConfigPath, { ...loadGaOverrides(), ...body });
      safeNotify();
      return sendJson(res, 200, { ok: true, config: githubSummary() });
    }
    if (pathname === '/v1/data-retention') {
      requireAdmin(req, cfg.credentials);
      if (method === 'GET') return sendJson(res, 200, { ok: true, ...retentionStore.get() });
      if (method !== 'POST' && method !== 'PUT') return methodNotAllowed('GET, POST');
      const body = await parseJsonBody(req);
      if (!isPlainObject(body) || !Object.keys(body).length) throw new HttpError(400, 'INVALID_REQUEST', 'expected non-empty data-retention body');
      for (const key of Object.keys(body)) {
        if (key === 'retentionDays') {
          if (!Number.isInteger(body.retentionDays) || body.retentionDays < MIN_RETENTION_DAYS || body.retentionDays > MAX_RETENTION_DAYS) {
            throw new HttpError(400, 'INVALID_REQUEST', `retentionDays must be an integer ${MIN_RETENTION_DAYS}..${MAX_RETENTION_DAYS}`);
          }
        } else if (key === 'workDir') {
          if (body.workDir !== null && body.workDir !== '' && typeof body.workDir !== 'string') throw new HttpError(400, 'INVALID_REQUEST', 'workDir must be string or null');
          if (typeof body.workDir === 'string' && body.workDir.trim()) {
            try { validateWorkDirInput(body.workDir.trim()); } catch (error) { throw new HttpError(400, 'INVALID_REQUEST', error.message); }
          }
        } else if (key === 'runNow') {
          if (typeof body.runNow !== 'boolean') throw new HttpError(400, 'INVALID_REQUEST', 'runNow must be boolean');
        } else {
          throw new HttpError(400, 'INVALID_REQUEST', `unknown data-retention field: ${key}`);
        }
      }
      const prev = retentionStore.get();
      let next;
      try { next = retentionStore.update({
        ...(body.retentionDays !== undefined ? { retentionDays: body.retentionDays } : {}),
        ...(Object.hasOwn(body, 'workDir') ? { workDir: body.workDir } : {}),
        ...(body.runNow !== undefined ? { runNow: body.runNow } : {}),
      }); }
      catch (error) { throw new HttpError(400, 'INVALID_REQUEST', error.message); }
      if (body.runNow === true || next.retentionDays !== prev.retentionDays) void runHubDataSweep();
      safeNotify();
      return sendJson(res, 200, { ok: true, ...next });
    }

    // 专用种子自动/手动刷新：查询状态、下发刷新指令、更新自动刷新设置（仅 admin）
    if (pathname === '/v1/seeds') {
      requireAdmin(req, cfg.credentials);
      if (method !== 'GET') return methodNotAllowed('GET');
      const view = seedSyncController ? seedSyncController.view(listNodes()) : { settings: {}, target: null, machines: [] };
      return sendJson(res, 200, { ok: true, ...view });
    }
    if (pathname === '/v1/seeds/config') {
      requireAdmin(req, cfg.credentials);
      if (method !== 'POST' && method !== 'PUT') return methodNotAllowed('POST, PUT');
      const body = await parseJsonBody(req);
      if (!isPlainObject(body) || !Object.keys(body).length) throw new HttpError(400, 'INVALID_REQUEST', 'expected non-empty seed settings body');
      let next;
      try { next = seedSyncController ? seedSyncController.updateSettings(body) : null; }
      catch (error) { throw new HttpError(400, 'INVALID_REQUEST', String(error?.message || error).slice(0, 200)); }
      if (!next) throw new HttpError(503, 'SEED_SYNC_UNAVAILABLE', 'seed sync controller unavailable');
      safeNotify();
      return sendJson(res, 200, { ok: true, settings: next });
    }
    if (pathname === '/v1/seeds/refresh') {
      requireAdmin(req, cfg.credentials);
      if (method !== 'POST') return methodNotAllowed('POST');
      if (!seedSyncController) throw new HttpError(503, 'SEED_SYNC_UNAVAILABLE', 'seed sync controller unavailable');
      const body = await parseJsonBody(req);
      if (!isPlainObject(body)) throw new HttpError(400, 'INVALID_REQUEST', 'expected JSON object body');
      const allowedKeys = new Set(['branch', 'repo', 'machineIds', 'force', 'npmCi']);
      for (const k of Object.keys(body)) {
        if (!allowedKeys.has(k)) throw new HttpError(400, 'INVALID_REQUEST', `unknown seed-refresh field: ${k}`);
      }
      if (body.branch !== undefined && !isValidSeedBranch(body.branch)) throw new HttpError(400, 'INVALID_REQUEST', 'invalid branch');
      if (body.repo !== undefined && (typeof body.repo !== 'string' || !REPO_RE.test(body.repo))) throw new HttpError(400, 'INVALID_REQUEST', 'invalid repo');
      if (body.force !== undefined && typeof body.force !== 'boolean') throw new HttpError(400, 'INVALID_REQUEST', 'force must be boolean');
      if (body.npmCi !== undefined && body.npmCi !== 'auto' && body.npmCi !== 'always') throw new HttpError(400, 'INVALID_REQUEST', 'npmCi must be auto or always');
      const nodes = listNodes();
      let machineIds;
      if (body.machineIds !== undefined) {
        if (!Array.isArray(body.machineIds) || !body.machineIds.length || body.machineIds.length > 32
          || body.machineIds.some((id) => typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id))) {
          throw new HttpError(400, 'INVALID_REQUEST', 'machineIds must be 1..32 valid machine ids');
        }
        const knownPhysical = new Set(nodes.filter((n) => n.machineKind !== 'ga' && n.machineId !== 'ga-ci').map((n) => n.machineId));
        for (const id of new Set(body.machineIds)) {
          if (!knownPhysical.has(id)) throw new HttpError(400, 'INVALID_REQUEST', `unknown physical machineId: ${id}`);
        }
        machineIds = [...new Set(body.machineIds)];
      } else {
        machineIds = seedSyncController.defaultTargetMachineIds(nodes);
        if (!machineIds.length) throw new HttpError(400, 'NO_TARGET_MACHINE', 'no online eligible dedicated-seed machine');
      }
      let target;
      try { target = await seedSyncController.resolveTarget({ branch: body.branch || null, repo: body.repo || null }); }
      catch (error) { throw new HttpError(400, 'SEED_TARGET_RESOLVE_FAILED', String(error?.message || error).slice(0, 200)); }
      let directives;
      try {
        directives = seedSyncController.enqueueRefresh({
          sha: target.sha, branch: target.branch, repo: target.repo, machineIds,
          force: body.force === true, npmCi: body.npmCi === 'always' ? 'always' : 'auto',
        });
      } catch (error) { throw new HttpError(400, 'INVALID_REQUEST', String(error?.message || error).slice(0, 200)); }
      safeNotify();
      return sendJson(res, 200, { ok: true, target, directives });
    }

    if (pathname === '/v1/cpu-budget') {
      requireAdmin(req, cfg.credentials);
      if (method === 'GET') return sendJson(res, 200, { ok: true, budget: cpuBudgetOf() });
      if (method !== 'POST' && method !== 'PUT') return methodNotAllowed('GET, POST');
      const body = await parseJsonBody(req);
      for (const key of Object.keys(body)) {
        if (!CPU_BUDGET_FIELDS.has(key)) throw new HttpError(400, 'INVALID_REQUEST', `unknown cpu-budget field: ${key}`);
        if (key === 'enabled') {
          if (typeof body[key] !== 'boolean') throw new HttpError(400, 'INVALID_REQUEST', 'enabled must be boolean');
        } else if (typeof body[key] !== 'number' || !Number.isFinite(body[key])) {
          throw new HttpError(400, 'INVALID_REQUEST', `${key} must be a finite number`);
        }
      }
      const budget = normalizeCpuBudget({ ...cpuBudgetOf(), ...body });
      writeJsonAtomic(cpuBudgetPath, budget);
      safeNotify();
      return sendJson(res, 200, { ok: true, budget });
    }

    if (pathname.startsWith('/v1/units/')) {
      if (method !== 'GET') return methodNotAllowed('GET');
      requireAdmin(req, cfg.credentials);
      const parts = pathname.slice('/v1/units/'.length).split('/');
      if (parts.length < 2 || !parts[0]) return notFound();
      const unitId = decodeSegment(parts[0]);
      if (!isValidEvidenceUnitId(unitId)) throw new HttpError(400, 'INVALID_REQUEST', 'invalid unit id');
      if (parts.length === 2 && parts[1] === 'result') {
        const q = parseUnitResultQuery(url);
        const info = engine.ledger.getUnitResult(unitId);
        if (!info) {
          const ledgerUnit = engine.ledger.getUnit(unitId);
          if (!ledgerUnit) {
            // GA 单元不在物理账本里：带 ?job=<批号> 时可从该批次统一摘要中定位并返回其逐文件明细。
            if (!q.job) return notFound();
            const gs = readSummary(q.job);
            const gu = gs?.units?.find((u) => u.unitId === unitId);
            if (!gu) return notFound();
            const total = gu.progress?.total ?? null;
            const passed = gu.progress?.passed ?? null;
            const failed = gu.progress?.failed ?? null;
            const skipped = (total !== null && passed !== null && failed !== null ? Math.max(0, total - passed - failed) : null);
            return sendJson(res, 200, {
              ok: true, found: true, unit: gu, result: null, full: null,
              detail: {
                available: total !== null, kind: 'ga-unit-summary',
                counts: { total, passed, failed, skipped },
                error: gu.error ?? null, durationMs: gu.durationMs ?? null, machineKind: gu.machineKind ?? 'ga',
              },
            });
          }
          return sendJson(res, 200, { ok: true, found: false, unit: null, result: null, full: null, detail: { available: false } });
        }
        const meta = info.full?.detail ?? info.result?.detail ?? null;
        const detailMeta = { name: meta?.name, size: meta?.size, sha256: meta?.sha256 };
        const verified = readCaseDetailVerified(unitId, meta ? detailMeta : null);
        const outputTail = typeof info.full?.outputTail === 'string' ? info.full.outputTail : null;
        let detail;
        if (!verified.available) {
          detail = { available: false, reason: verified.reason, outputTail };
        } else {
          const p = verified.parsed;
          detail = {
            available: true,
            sha256: verified.sha256,
            size: verified.size,
            counts: p.summary,
            unexpectedSkips: p.summary?.unexpectedSkips ?? 0,
            casesTruncated: p.casesTruncated === true,
            outputTail,
          };
          if (q.cases !== null) {
            const list = filterCaseItems(p.cases, q.cases);
            const slice = list.slice(q.after, q.after + q.limit);
            detail.cases = {
              filter: q.cases, total: list.length, after: q.after, items: slice,
              nextAfter: q.after + q.limit < list.length ? q.after + q.limit : null,
            };
          }
        }
        return sendJson(res, 200, { ok: true, found: true, ...info, detail });
      }
      if (parts[1] === 'evidence') {
        if (parts.length === 2) {
          return sendJson(res, 200, { ok: true, unit: unitId, files: listEvidenceFiles(cfg.dir, unitId) });
        }
        const rel = parts.slice(2).map((seg) => decodeSegment(seg)).join('/');
        let filePath;
        try { filePath = evidenceFilePath(cfg.dir, unitId, rel); }
        catch (error) { throw new HttpError(400, 'INVALID_REQUEST', error.message); }
        let st;
        try { st = statSync(filePath); } catch { return notFound(); }
        if (!st.isFile()) return notFound();
        const ext = rel.slice(rel.lastIndexOf('.')).toLowerCase();
        const type = EVIDENCE_MIME.get(ext) ?? 'application/octet-stream';
        const safeName = rel.split('/').pop().replace(/[^A-Za-z0-9._-]/g, '_');
        res.writeHead(200, {
          'content-type': type,
          'content-length': String(st.size),
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'content-disposition': `attachment; filename="${safeName}"`,
        });
        const stream = createReadStream(filePath);
        stream.on('error', () => { if (!res.destroyed) res.destroy(); });
        stream.pipe(res);
        return;
      }
      return notFound();
    }

    if (pathname === '/v1/nodes') {
      if (method !== 'GET') return methodNotAllowed('GET');
      requireAdmin(req, cfg.credentials);
      return sendJson(res, 200, listNodes());
    }

    if (pathname === '/v1/runs') {
      if (method !== 'GET') return methodNotAllowed('GET');
      requireAdmin(req, cfg.credentials);
      return sendJson(res, 200, searchUnifiedRuns(url.searchParams));
    }

    if (pathname === '/v1/batches') {
      if (method !== 'GET') return methodNotAllowed('GET');
      requireAdmin(req, cfg.credentials);
      return sendJson(res, 200, searchUnifiedBatches(url.searchParams));
    }

    if (pathname === '/v1/viewer-status') {
      if (method !== 'GET') return methodNotAllowed('GET');
      requireAdmin(req, cfg.credentials);
      return sendJsonText(res, 200, buildStatusPayloadText());
    }

    if (pathname === '/v1/jobs') {
      if (method === 'GET') {
        requireAdmin(req, cfg.credentials);
        return sendJson(res, 200, listSummaries());
      }
      if (method === 'POST') {
        requireAdmin(req, cfg.credentials);
        return handleSubmit(req, res);
      }
      return methodNotAllowed('GET, POST');
    }

    if (pathname.startsWith('/v1/jobs/')) {
      const rest = pathname.slice('/v1/jobs/'.length);
      if (rest.endsWith('/results')) {
        if (method !== 'GET') return methodNotAllowed('GET');
        requireAdmin(req, cfg.credentials);
        const id = decodeJobId(rest.slice(0, -'/results'.length));
        const q = parseBatchResultsQuery(url);
        const summary = readSummary(id);
        if (!summary) return notFound();
        const all = (summary.units ?? [])
          .filter((u) => !q.states || q.states.has(u.state))
          .sort((a, b) => (a.unitId < b.unitId ? -1 : a.unitId > b.unitId ? 1 : 0));
        const filtered = q.after !== null ? all.filter((u) => u.unitId > q.after) : all;
        const page = filtered.slice(0, q.limit);
        const nextAfter = filtered.length > page.length && page.length ? page.at(-1).unitId : null;
        const units = page.map((u) => {
          const isGa = u.machineKind === 'ga' || u.machineId === 'ga-ci';
          let cs = u.caseSummary ?? null;
          if (!cs && u.progress && Number.isFinite(u.progress.total)) {
            const passed = u.progress.passed ?? 0, failed = u.progress.failed ?? 0;
            const skipped = isGa ? Math.max(0, u.progress.total - passed - failed) : (u.progress.skipped ?? 0);
            cs = { total: u.progress.total, passed, failed, skipped };
          }
          const out = {
            unitId: u.unitId, kind: u.kind, file: u.file ?? (u.files?.[0] ?? ''), files: u.files ?? (u.file ? [u.file] : []),
            branch: u.branch ?? null, sha: u.sha ?? null, state: u.state,
            machineId: u.machineId ?? null, machineKind: u.machineKind ?? null,
            attempt: u.attempt ?? null, started: u.started !== false,
            startedAt: u.startedAt ?? null, finishedAt: u.finishedAt ?? null,
            durationMs: u.durationMs ?? null, prepareMs: u.prepareMs ?? null, executionMs: u.executionMs ?? null,
            error: u.error ?? null, failureKind: u.failureKind ?? null,
            progress: u.progress ?? null, visual: u.visual ?? null,
            caseSummary: cs,
            detailAvailable: Boolean(u.detail?.name) || isGa,
            detailUrl: isGa
              ? `/v1/units/${encodeURIComponent(u.unitId)}/result?job=${encodeURIComponent(id)}`
              : `/v1/units/${encodeURIComponent(u.unitId)}/result`,
          };
          if (q.tail) {
            let outputTail = null;
            if (!isGa) {
              try { outputTail = engine.ledger.getUnitResult(u.unitId)?.full?.outputTail ?? null; } catch { outputTail = null; }
            }
            out.outputTail = outputTail;
          }
          return out;
        });
        return sendJson(res, 200, {
          ok: true, id: summary.id, status: summary.status, done: summary.done,
          counts: summary.counts, inputs: summary.inputs ?? null,
          total: all.length, remainingAfterPage: filtered.length - page.length, nextAfter, units,
        });
      }
      if (rest.endsWith('/policy')) {
        if (method !== 'POST') return methodNotAllowed('POST');
        requireAdmin(req, cfg.credentials);
        const id = decodeJobId(rest.slice(0, -'/policy'.length));
        const body = await parseJsonBody(req);
        if (!isPlainObject(body) || Object.keys(body).length !== 1 || typeof body.paused !== 'boolean') {
          throw new HttpError(400, 'INVALID_REQUEST', 'expected paused boolean');
        }
        const job = state.jobs[id];
        if (!job || !readSummary(id)) return notFound();
        const previous = job.paused;
        job.paused = body.paused;
        try { saveState(); } catch (error) { job.paused = previous; throw error; }
        safeNotify();
        return sendJson(res, 200, { id, paused: job.paused });
      }
      if (rest.endsWith('/report')) {
        if(method!=='GET')return methodNotAllowed('GET');
        requireAdmin(req,cfg.credentials);
        const id=decodeJobId(rest.slice(0,-'/report'.length));
        const summary=readSummary(id);
        if(!summary)return notFound();
        cursorFor(id,summary);
        return sendJson(res,200,batchReport(summary));
      }
      if (rest.endsWith('/result')) {
        if (method !== 'POST') return methodNotAllowed('POST');
        requireAdmin(req,cfg.credentials);
        const id = decodeJobId(rest.slice(0,-'/result'.length));
        const body = await parseJsonBody(req);
        for (const key of Object.keys(body)) {
          if (key !== 'dryRun' && key !== 'domains') throw new HttpError(400,'INVALID_REQUEST','unknown result field');
        }
        if (hasOwn(body,'dryRun') && typeof body.dryRun !== 'boolean') throw new HttpError(400,'INVALID_REQUEST','dryRun must be boolean');
        let domains = null;
        try { domains = validateDomains(body.domains); } catch (error) { throw new HttpError(400,'INVALID_REQUEST',error.message); }
        const opts = { dryRun: body.dryRun === true, ...(domains ? { domains } : {}) };
        const checkKey = id + (opts.dryRun ? ':dry' : '') + (domains ? ':d:' + domains.join(',') : '');
        if (!checking.has(checkKey)) checking.set(checkKey,collect(id,opts).finally(() => checking.delete(checkKey)));
        return sendJson(res,200,await checking.get(checkKey));
      }
      if (rest.endsWith('/cancel')) {
        if (method !== 'POST') return methodNotAllowed('POST');
        requireAdmin(req, cfg.credentials);
        const id = decodeJobId(rest.slice(0, -'/cancel'.length));
        if (!readSummary(id)) return notFound();
        const hasLedger = Boolean(engine.ledger.state.requests[id]);
        const out = hasLedger ? engine.ledger.cancelRequest(id) : { cancelled: 0 };
        const job = state.jobs[id] ?? (state.jobs[id] = {});
        job.cancelled = true;
        job.cancelledAt = Number.isFinite(Number(job.cancelledAt)) && Number(job.cancelledAt) > 0 ? Number(job.cancelledAt) : Date.now();
        job.pendingPhysical = [];
        for (const d of job.ga?.dispatches ?? []) {
          if (d.state === 'planned' || (d.state === 'dispatched' && !d.runId)) d.cancelled = true;
        }
        saveState();
        safeNotify();
        return sendJson(res, 200, { ok: true, id, cancelledUnits: out.cancelled ?? 0, status: readSummary(id)?.status ?? null });
      }
      if (rest.endsWith('/wait')) {
        const idPart = rest.slice(0, -'/wait'.length);
        if (!idPart || idPart.includes('/')) return notFound();
        if (method !== 'GET') return methodNotAllowed('GET');
        requireAdmin(req, cfg.credentials);
        const id = decodeJobId(idPart);
        return handleWait(req, res, url, id);
      }
      if (!rest || rest.includes('/')) return notFound();
      if (method !== 'GET') return methodNotAllowed('GET');
      requireAdmin(req, cfg.credentials);
      const id = decodeJobId(rest);
      const summary = readSummary(id);
      if (!summary) return sendError(res, 404, 'NOT_FOUND', 'job not found');
      const { cursor } = cursorFor(id, summary);
      return sendJson(res, 200, { ...summary, cursor });
    }

    if (pathname.startsWith('/v1/history/')) {
      requireAdmin(req, cfg.credentials);
      if (method !== 'GET') return methodNotAllowed('GET');
      const machine = decodeSegment(pathname.slice('/v1/history/'.length));
      const since = Number(url.searchParams.get('since') || Date.now() - 86400000);
      if (!MACHINE_RE.test(machine) || !Number.isFinite(since)) throw new HttpError(400, 'INVALID_QUERY');
      return sendJson(res, 200, history.samples(machine, since));
    }

    if (pathname === '/v1/agent/evidence') {
      if (method !== 'POST') return methodNotAllowed('POST');
      const machineId = requireAgent(req, cfg.credentials);
      const unit = url.searchParams.get('unit') ?? '';
      if (!isValidEvidenceUnitId(unit)) throw new HttpError(400, 'INVALID_REQUEST', 'invalid unit id');
      const u = engine.ledger.getUnit(unit);
      if (!u || (u.owner !== machineId && u.lastCompleted?.machineId !== machineId)) {
        throw new HttpError(403, 'FORBIDDEN', 'unit is not assigned to this agent');
      }
      let rel;
      try { rel = validateEvidenceRel(url.searchParams.get('name')); }
      catch (error) { throw new HttpError(400, 'INVALID_EVIDENCE', error.message); }
      const drainRequest = () => { try { req.on('error', () => {}); req.resume(); } catch { /* ignore */ } };
      const scopes = url.searchParams.getAll('scope');
      if (scopes.length > 1) { drainRequest(); throw new HttpError(400, 'INVALID_REQUEST', 'duplicate scope query parameter'); }
      const scope = scopes[0] ?? '';

      if (!scope) {
        // 旧失败证据上传契约保持不变：单文件 2 MiB、单单元 12 MiB / 48 个（visual/ 子目录下的视觉包独立配额，互不挤占）。
        const expectedShaHeader = req.headers['x-evidence-sha256'];
        if (expectedShaHeader !== undefined && (Array.isArray(expectedShaHeader) || typeof expectedShaHeader !== 'string' || !/^[0-9a-f]{64}$/i.test(expectedShaHeader))) {
          drainRequest();
          throw new HttpError(400, 'INVALID_EVIDENCE', 'invalid x-evidence-sha256 header');
        }
        const existing = listEvidenceFiles(cfg.dir, unit, { maxFiles: 20_000 })
          .filter((f) => !f.name.startsWith('visual/') && f.name !== 'visual-evidence.json');
        const prev = existing.find((f) => f.name === rel);
        if (!prev && existing.length >= MAX_EVIDENCE_FILES_PER_UNIT) {
          drainRequest();
          throw new HttpError(400, 'EVIDENCE_LIMIT', 'too many evidence files for unit');
        }
        const buf = await readRawBody(req, MAX_EVIDENCE_FILE_BYTES);
        const otherBytes = existing.reduce((sum, f) => sum + f.size, 0) - (prev?.size ?? 0);
        if (otherBytes + buf.length > MAX_EVIDENCE_UNIT_BYTES) {
          drainRequest();
          throw new HttpError(413, 'EVIDENCE_LIMIT', 'unit evidence total size limit exceeded');
        }
        const sha256 = createHash('sha256').update(buf).digest('hex');
        if (expectedShaHeader && sha256 !== expectedShaHeader.toLowerCase()) {
          drainRequest();
          throw new HttpError(400, 'EVIDENCE_DIGEST_MISMATCH', 'evidence sha256 mismatch');
        }
        writeEvidenceFile(cfg.dir, unit, rel, buf);
        return sendJson(res, 200, { ok: true, name: rel, size: buf.length, sha256 });
      }

      if (scope !== 'visual') { drainRequest(); throw new HttpError(400, 'INVALID_REQUEST', 'unknown evidence scope'); }
      // 更大但有界的上限只给 Hub 账本核验为动态视觉分片、且归本机所有的单元，不接受客户端自报身份。
      const spec = u.spec && typeof u.spec === 'object' ? u.spec : {};
      const specKind = spec.kind ?? u.kind;
      const specFile = spec.file ?? (Array.isArray(spec.files) ? spec.files[0] : u.files?.[0]);
      const visual = spec.visual && typeof spec.visual === 'object' && !Array.isArray(spec.visual) ? spec.visual : null;
      if (specKind !== 'game-e2e' || !visual || !Number.isSafeInteger(visual.index) || !isDynamicVisualSpec(specFile) || spec.retainVisualEvidence !== true) {
        drainRequest();
        throw new HttpError(403, 'FORBIDDEN', 'visual evidence scope requires a verified dynamic visual unit');
      }
      if (!isAllowedVisualEvidenceName(rel)) {
        drainRequest();
        throw new HttpError(400, 'INVALID_EVIDENCE', 'evidence path or file type not allowed for visual scope');
      }
      const maxFileBytes = MAX_VISUAL_EVIDENCE_FILE_BYTES;
      const maxUnitBytes = MAX_VISUAL_EVIDENCE_UNIT_BYTES;
      const maxFiles = MAX_VISUAL_EVIDENCE_FILES_PER_UNIT;
      const expectedShaHeader = req.headers['x-evidence-sha256'];
      if (expectedShaHeader !== undefined && (Array.isArray(expectedShaHeader) || typeof expectedShaHeader !== 'string' || !/^[0-9a-f]{64}$/i.test(expectedShaHeader))) {
        drainRequest();
        throw new HttpError(400, 'INVALID_EVIDENCE', 'invalid x-evidence-sha256 header');
      }
      const expectedSha256 = expectedShaHeader ? expectedShaHeader.toLowerCase() : null;
      const contentLength = req.headers['content-length'];
      let declaredLength = null;
      if (contentLength !== undefined) {
        if (typeof contentLength !== 'string' || !/^\d+$/.test(contentLength)) {
          drainRequest();
          throw new HttpError(400, 'BAD_REQUEST', 'invalid content length');
        }
        declaredLength = Number(contentLength);
        if (declaredLength > maxFileBytes) {
          drainRequest();
          throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'request body too large');
        }
      }

      const storedRel = rel === VISUAL_EVIDENCE_INDEX_NAME ? VISUAL_EVIDENCE_INDEX_NAME : 'visual/' + rel;
      const checkQuota = (incomingBytes) => {
        const existing = listEvidenceFiles(cfg.dir, unit, { maxFiles: 20_000 })
          .filter((f) => f.name.startsWith('visual/') || f.name === VISUAL_EVIDENCE_INDEX_NAME);
        const prev = existing.find((f) => f.name === storedRel);
        if (!prev && existing.length >= maxFiles) {
          throw new HttpError(400, 'EVIDENCE_LIMIT', 'too many evidence files for unit');
        }
        const otherBytes = existing.reduce((sum, f) => sum + f.size, 0) - (prev?.size ?? 0);
        if (otherBytes + incomingBytes > maxUnitBytes) {
          throw new HttpError(413, 'EVIDENCE_LIMIT', 'unit evidence total size limit exceeded');
        }
      };
      try {
        checkQuota(declaredLength ?? 0);
      } catch (error) {
        drainRequest();
        throw error;
      }

      let stored;
      try {
        stored = await writeEvidenceStream(cfg.dir, unit, storedRel, req, {
          maxBytes: maxFileBytes,
          expectedSha256,
          beforeCommit: ({ size }) => checkQuota(size),
        });
      } catch (error) {
        if (error instanceof HttpError) throw error;
        const code = error?.code;
        if (code === 'EVIDENCE_FILE_TOO_LARGE') throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'request body too large');
        if (code === 'EVIDENCE_DIGEST_MISMATCH') throw new HttpError(400, 'EVIDENCE_DIGEST_MISMATCH', 'evidence sha256 mismatch');
        if (code === 'INVALID_EVIDENCE') throw new HttpError(400, 'INVALID_EVIDENCE', 'invalid evidence upload');
        throw new HttpError(400, 'BAD_REQUEST', 'evidence upload failed');
      }
      return sendJson(res, 200, { ok: true, name: rel, size: stored.size, sha256: stored.sha256 });
    }

    // TestAgent 报错自动上传入口（agent Bearer 鉴权，machineId 以鉴权身份为准）
    if (pathname === '/v1/agent/error-log') {
      if (method !== 'POST') return methodNotAllowed('POST');
      const machineId = requireAgent(req, cfg.credentials);
      const body = await parseJsonBody(req);
      if (!isPlainObject(body) || !Array.isArray(body.entries) || body.entries.length < 1 || body.entries.length > 20) {
        throw new HttpError(400, 'INVALID_REQUEST', 'entries must be an array of 1..20 items');
      }
      let accepted = 0;
      for (const e of body.entries) if (errorLogger.ingestFromAgent(e, machineId)) accepted += 1;
      return sendJson(res, 200, { ok: true, accepted, traceId: currentTraceId() ?? null });
    }

    // 统一 Git/Bash/GNU tar 工具链分发（agent Bearer 或 admin Bearer 均可；sha256 在 Hub 侧核验后才下发）
    if (pathname === '/v1/toolchain/manifest' || pathname === '/v1/toolchain/windows-git') {
      if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed('GET, HEAD');
      try { requireAgent(req, cfg.credentials); } catch { requireAdmin(req, cfg.credentials); }
      const tcOverrides = isPlainObject(inputConfig?.toolchain) ? inputConfig.toolchain : {};
      const rawName = typeof tcOverrides.assetName === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/.test(tcOverrides.assetName) && !tcOverrides.assetName.includes('..')
        ? tcOverrides.assetName : GIT_TOOLCHAIN.assetName;
      const tcSpec = {
        tag: typeof tcOverrides.tag === 'string' ? tcOverrides.tag : GIT_TOOLCHAIN.tag,
        gitVersion: typeof tcOverrides.gitVersion === 'string' ? tcOverrides.gitVersion : GIT_TOOLCHAIN.gitVersion,
        assetName: rawName,
        sha256: typeof tcOverrides.sha256 === 'string' && /^[a-f0-9]{64}$/.test(tcOverrides.sha256) ? tcOverrides.sha256 : GIT_TOOLCHAIN.sha256,
        sizeBytes: Number.isSafeInteger(tcOverrides.sizeBytes) && tcOverrides.sizeBytes > 0 ? tcOverrides.sizeBytes : GIT_TOOLCHAIN.sizeBytes,
        url: typeof tcOverrides.url === 'string' ? tcOverrides.url : GIT_TOOLCHAIN.url,
      };
      if (pathname === '/v1/toolchain/manifest') {
        return sendJson(res, 200, {
          ok: true, tag: tcSpec.tag, gitVersion: tcSpec.gitVersion, assetName: tcSpec.assetName,
          sha256: tcSpec.sha256, sizeBytes: tcSpec.sizeBytes, activeOnHub: Boolean(getActiveToolchain()),
        });
      }
      const archiveFile = await ensureHubToolchainArchive(tcSpec);
      const st = statSync(archiveFile);
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(st.size),
        'x-toolchain-sha256': tcSpec.sha256,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      if (method === 'HEAD') { res.end(); return; }
      const stream = createReadStream(archiveFile);
      stream.on('error', () => { try { if (!res.writableEnded) res.destroy(); } catch { /* ignore */ } });
      stream.pipe(res);
      return;
    }

    // TestAgent 自更新发布包分发（agent Bearer 或 admin Bearer；与工具链一致的 HTTPS 文件下载通道）
    if (pathname === '/v1/agent-release/manifest' || pathname === '/v1/agent-release/package') {
      if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed('GET, HEAD');
      try { requireAgent(req, cfg.credentials); } catch { requireAdmin(req, cfg.credentials); }
      if (pathname === '/v1/agent-release/manifest') {
        const manifest = await agentReleaseStore.manifest();
        return sendJson(res, 200, manifest ? { ok: true, ...manifest } : { ok: true, version: null });
      }
      const rel = await agentReleaseStore.resolveArchive();
      if (!rel) return notFound();
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(rel.sizeBytes),
        'x-agent-release-sha256': rel.sha256,
        'x-agent-release-version': rel.version,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      if (method === 'HEAD') { res.end(); return; }
      const stream = createReadStream(rel.file);
      stream.on('error', () => { try { if (!res.writableEnded) res.destroy(); } catch { /* ignore */ } });
      stream.pipe(res);
      return;
    }

    // 看板页面报错自动上报（与 game 匿名启动错误上报同理：无需 admin token，服务端限流 + 白名单清洗，仅存 24h）
    if (pathname === '/v1/error-logs') {
      if (method !== 'POST') return methodNotAllowed('POST');
      const body = await parseJsonBody(req);
      if (!isPlainObject(body) || !Array.isArray(body.entries) || body.entries.length < 1 || body.entries.length > 5) {
        throw new HttpError(400, 'INVALID_REQUEST', 'entries must be an array of 1..5 items');
      }
      const clientKey = String(req.socket?.remoteAddress || 'local');
      let accepted = 0;
      for (const e of body.entries) if (errorLogger.ingestFromWeb(e, clientKey)) accepted += 1;
      return sendJson(res, 200, { ok: true, accepted, traceId: currentTraceId() ?? null });
    }

    // 控制面六个操作（health/pull/accept/started/renew/done）只走 Socket.IO（socket.mjs），不再提供 HTTP POST 入口。
    // 文件上传 /v1/agent/evidence 与 bundle 下载 /v1/bundle/ 仍为独立 HTTPS 通道
    if (pathname.startsWith('/v1/agent/')) return notFound();

    if (pathname.startsWith('/v1/bundle/')) {
      const rest = pathname.slice('/v1/bundle/'.length);
      const parts = rest.split('/');
      if (parts.length !== 2 || !parts[0] || !parts[1]) return notFound();
      if (method !== 'GET') return methodNotAllowed('GET');
      const machineId = requireAgent(req, cfg.credentials);
      const repo = decodeSegment(parts[0]);
      const shaRaw = decodeSegment(parts[1]);
      if (!REPO_RE.test(repo) || !SHA_RE.test(shaRaw)) throw new HttpError(400, 'INVALID_REQUEST', 'invalid bundle request');
      const sha = shaRaw.toLowerCase();
      const base = parseBundleQuery(url);
      const seedGrant = seedSyncController ? seedSyncController.isBundleAuthorized(machineId, repo, sha) : false;
      if (!hasOwn(cfg.checkoutConfig.repos, repo) || (!agentHasAssignment(engine, machineId, repo, sha) && !seedGrant)) {
        throw new HttpError(403, 'FORBIDDEN', 'bundle not assigned');
      }
      return streamBundle(req, res, repo, sha, base);
    }

    // 物理机共享音频按需下载（同样只对本机已分配该 commit 的 agent 开放；只读 git 对象，不暴露仓库其它内容）
    if (pathname === '/v1/assets/audio-manifest' || pathname === '/v1/assets/audio-blob') {
      if (method !== 'GET') return methodNotAllowed('GET');
      const machineId = requireAgent(req, cfg.credentials);
      const isManifest = pathname.endsWith('/audio-manifest');
      const q = parseAudioAssetQuery(url, isManifest ? 'manifest' : 'blob');
      if (!hasOwn(cfg.checkoutConfig.repos, q.repo) || !agentHasAssignment(engine, machineId, q.repo, q.sha)) {
        throw new HttpError(403, 'FORBIDDEN', 'audio asset not assigned');
      }
      if (isManifest) {
        const manifest = await audioManifestFor(cfg.checkoutConfig, q.repo, q.sha);
        return sendJson(res, 200, { ok: true, ...manifest });
      }
      const buf = await audioBlobBuffer(cfg.checkoutConfig, q.repo, q.sha, q.oid);
      if (!buf) throw new HttpError(404, 'NOT_FOUND', 'audio blob not found');
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(buf.length),
        etag: `"${q.oid}"`,
        'cache-control': 'private, max-age=31536000, immutable',
        'x-content-type-options': 'nosniff',
      });
      return res.end(buf);
    }

    // 批量音频包（一次持久 cat-file --batch 流式输出多个白名单 blob 帧；客户端断开或结束即杀子进程）
    if (pathname === '/v1/assets/audio-pack') {
      if (method !== 'POST') return methodNotAllowed('POST');
      const machineId = requireAgent(req, cfg.credentials);
      const body = await parseJsonBody(req);
      const keys = Object.keys(body);
      if (keys.some((k) => k !== 'repo' && k !== 'sha' && k !== 'oids')) {
        throw new HttpError(400, 'INVALID_REQUEST', 'unknown audio pack field');
      }
      const repo = typeof body.repo === 'string' ? body.repo : '';
      const sha = typeof body.sha === 'string' ? body.sha.toLowerCase() : '';
      if (!REPO_RE.test(repo) || !SHA_RE.test(sha) || !Array.isArray(body.oids)) {
        throw new HttpError(400, 'INVALID_REQUEST', 'invalid audio pack request');
      }
      const oids = body.oids.map((o) => (typeof o === 'string' ? o.toLowerCase() : ''));
      if (!oids.length || oids.length > 256 || oids.some((o) => !/^[0-9a-f]{40}$/.test(o))) {
        throw new HttpError(400, 'INVALID_REQUEST', 'invalid audio pack oids');
      }
      if (!hasOwn(cfg.checkoutConfig.repos, repo) || !agentHasAssignment(engine, machineId, repo, sha)) {
        throw new HttpError(403, 'FORBIDDEN', 'audio asset not assigned');
      }
      const items = await audioBlobPackItems(cfg.checkoutConfig, repo, sha, oids);
      if (!items) throw new HttpError(400, 'INVALID_REQUEST', 'oid outside audio tree');

      const ac = new AbortController();
      const onDisconnect = () => { if (!res.writableEnded) ac.abort(); };
      req.once('aborted', onDisconnect);
      res.once('close', onDisconnect);
      const frames = audioBlobPackFrames(cfg.checkoutConfig, repo, sha, items, { signal: ac.signal });
      try {
        let step = await frames.next(); // 先取首帧：若 git 启动即失败，尚未 writeHead，走统一 JSON 错误
        if (step.done || res.destroyed || res.writableEnded) return;
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'cache-control': 'private, max-age=31536000, immutable',
          'x-content-type-options': 'nosniff',
        });
        while (!step.done) {
          if (!res.write(step.value)) {
            await new Promise((resolve, reject) => {
              const cleanup = () => { res.off('drain', onDrain); res.off('close', onClose); };
              const onDrain = () => { cleanup(); resolve(); };
              const onClose = () => { cleanup(); reject(new Error('audio pack client closed')); };
              res.once('drain', onDrain);
              res.once('close', onClose);
            });
          }
          if (res.destroyed || res.writableEnded || ac.signal.aborted) break;
          step = await frames.next();
        }
        if (!res.destroyed && !res.writableEnded) res.end();
      } finally {
        ac.abort();
        try { await frames.return(undefined); } catch { /* ignore */ }
        req.off('aborted', onDisconnect);
        res.off('close', onDisconnect);
      }
      return;
    }

    return notFound();
  }

  try {
    loadState();
    loadMachineLabels();
    try {
      reloadPolicy();
      engine = new HubEngine({
        dir: cfg.dir,
        policyOf,
        paused: id => state.jobs[id]?.paused === true,
        cpuBudgetOf: budgetForMachine,
        extraLabelsOf,
      });
      ghCiReader = createGhCiReader({
        config: () => {
          const c = ghConfig();
          return { token: c.token, owner: c.owner, repo: c.repo, workflowId: c.workflowId || 'test.yml', apiBase: c.apiBase };
        },
        history: () => history,
        fetchImpl: typeof deps.fetchImpl === 'function' ? deps.fetchImpl : globalThis.fetch,
        ...(deps.runsTtlMs !== undefined ? { runsTtlMs: deps.runsTtlMs } : {}),
        ...(deps.idleTtlMs !== undefined ? { idleTtlMs: deps.idleTtlMs } : {}),
        pinnedRunIds: () => activePinnedRunIds(),
        jobIdForRun: (runId) => ownerMapForRuns().get(Number(runId)) ?? null,
        onUpdate: () => {
          try { safeNotify(); } catch { /* ignore */ }
          scheduleGaTick(100);
        },
      });
      branchSync = deps.branchSync !== undefined ? deps.branchSync : createBranchSync({
        repoPathFor: (r) => cfg.checkoutConfig.repos?.[r]?.path || null,
        remoteUrlFor: (r) => {
          const remotes = isPlainObject(inputConfig?.branchRemotes) ? inputConfig.branchRemotes : {};
          return typeof remotes[r] === 'string' ? remotes[r] : null;
        },
        token: () => ghConfig().token,
        askpassDir: join(cfg.dir, 'git-askpass'),
      });
      gaWorkspaceSync = deps.gaWorkspaceSync !== undefined ? deps.gaWorkspaceSync : createGaWorkspaceSync({
        repoPathFor: (r) => cfg.checkoutConfig.repos?.[r]?.path || null,
        config: () => {
          const c = ghConfig();
          return { token: c.token, owner: c.owner, repo: c.repo, apiBase: c.apiBase, ref: c.ref };
        },
        ...(typeof deps.fetchImpl === 'function' ? { fetchImpl: deps.fetchImpl } : {}),
        workDir: join(cfg.dir, 'ga-workspace'),
        activeShas: () => {
          const out = [];
          for (const jb of Object.values(state.jobs)) {
            if (!isPlainObject(jb)) continue;
            for (const d of jb.ga?.dispatches ?? []) if (d.sha) out.push(d.sha);
          }
          return out;
        },
      });
      if (!seedSyncController) {
        seedSyncController = createSeedSyncController({
          dir: cfg.dir,
          resolveBranchHead: deps.seedSyncResolveHead ?? (async (repo, branch) => {
            let headCfg = cfg.checkoutConfig;
            if (branchSync && branchSync.enabledFor(repo)) {
              await branchSync.ensureBranches(repo, [branch]);
              headCfg = branchSync.scopedCheckoutConfig(cfg.checkoutConfig, repo);
            }
            return branchHead(headCfg, repo, branch);
          }),
        });
      }
      if (deps.disableSeedSyncTimer !== true) {
        const seedSyncMonitorTick = async () => {
          try {
            if (!seedSyncController) return;
            const s = seedSyncController.getSettings();
            if (!s.enabled || !s.auto) return;
            const target = await seedSyncController.resolveTarget({});
            seedSyncController.autoTick({
              machines: listNodes(), targetSha: target.sha, branch: target.branch, repo: target.repo,
            });
          } catch { /* 目标分支拉取/解析失败时等待下一周期重试，绝不影响调度主循环 */ }
        };
        seedSyncTimer = setInterval(() => { void seedSyncMonitorTick(); }, 60_000);
        seedSyncTimer.unref?.();
        seedSyncBootTimer = setTimeout(() => { seedSyncBootTimer = null; void seedSyncMonitorTick(); }, 25_000);
        seedSyncBootTimer.unref?.();
      }
      try { gaWorkspaceSync?.maybeScheduleCleanup?.(); } catch { /* ignore */ }
      if (process.platform === 'win32') {
        try {
          const tcDir = (typeof inputConfig?.toolchainDir === 'string' && inputConfig.toolchainDir) || process.env.TESTHUB_TOOLCHAIN_DIR || join(cfg.dir, 'toolchain');
          activateInstalledToolchain(tcDir);
          const autoTc = deps.autoProvisionToolchain === true || (isPlainObject(inputConfig?.toolchain) && inputConfig.toolchain.autoProvision === true);
          if (autoTc) {
            void ensureWindowsGitToolchain({ dir: tcDir, fetchImpl: typeof deps.toolchainFetchImpl === 'function' ? deps.toolchainFetchImpl : undefined }).catch(() => {});
          }
        } catch { /* 工具链准备失败不阻塞 Hub 启动 */ }
      }
      deployReader = createDeployStatusReader({
        config: () => ({
          token: ghConfig().token,
          owner: typeof inputConfig?.deployRepo?.owner === 'string' ? inputConfig.deployRepo.owner : 'RockyLOMO',
          repo: typeof inputConfig?.deployRepo?.repo === 'string' ? inputConfig.deployRepo.repo : 'xiaowang',
          apiBase: ghConfig().apiBase,
        }),
        fetchImpl: typeof deps.fetchImpl === 'function' ? deps.fetchImpl : globalThis.fetch,
      });
      gameReleaseReader = createGameReleaseReader({
        url: typeof inputConfig?.gameReleaseUrl === 'string' && inputConfig.gameReleaseUrl
          ? inputConfig.gameReleaseUrl
          : (process.env.GAME_RELEASE_URL || 'http://127.0.0.1:4180/release.json'),
        fetchImpl: typeof deps.gameReleaseFetchImpl === 'function' ? deps.gameReleaseFetchImpl : undefined,
      });
      gameDevReleaseReader = createGameReleaseReader({
        url: typeof inputConfig?.gameDevReleaseUrl === 'string' && inputConfig.gameDevReleaseUrl
          ? inputConfig.gameDevReleaseUrl
          : (process.env.DEV_GAME_RELEASE_URL || 'http://127.0.0.1:4181/release.json'),
        fetchImpl: typeof deps.gameDevReleaseFetchImpl === 'function'
          ? deps.gameDevReleaseFetchImpl
          : (typeof deps.gameReleaseFetchImpl === 'function' ? deps.gameReleaseFetchImpl : undefined),
      });
      history = new HubHistory({ dir: cfg.dir, ledger: engine.ledger });
      const required = ['tick', 'close', 'nodes', 'list', 'summary', 'submit', 'handle'];
      if (!engine || required.some((name) => typeof engine[name] !== 'function')) throw new Error('engine missing methods');
    } catch {
      throw new Error('engine initialization failed');
    }

    server = createServer((req, res) => {
      const traceId = normalizeTraceId(req.headers['x-b3-traceid']) ?? newTraceId();
      try { res.setHeader('x-b3-traceid', traceId); } catch { /* ignore */ }
      runWithTrace(traceId, () => {
        Promise.resolve()
          .then(() => handleRequest(req, res))
          .catch((error) => failRequest(res, error));
      });
    });
    sockets=attachSocket(server,{authenticate:req=>requireAgent(req,cfg.credentials),handle:handleAgent});
    server.requestTimeout = 180_000;
    server.headersTimeout = 15_000;
    server.keepAliveTimeout = 5_000;
    server.on('clientError', (_error, socket) => {
      if (!socket?.writable) { try { socket?.destroy(); } catch { /* ignore */ } return; }
      try {
        const body = '{"ok":false,"code":"BAD_REQUEST","error":"bad request"}';
        socket.end(`HTTP/1.1 400 Bad Request\r\ncontent-type: application/json; charset=utf-8\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
      } catch { /* ignore */ }
    });

    await new Promise((resolvePromise, rejectPromise) => {
      const onError = (error) => {
        server.off('listening', onListening);
        const wrapped = new Error('listen failed');
        if (error?.code) wrapped.code = error.code;
        rejectPromise(wrapped);
      };
      const onListening = () => {
        server.off('error', onError);
        resolvePromise();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(cfg.port, '127.0.0.1');
    });
    server.on('error', () => {});
    tickTimer = setInterval(runTick, Number.isFinite(deps.tickMs) && deps.tickMs >= 20 ? deps.tickMs : TICK_MS);
    tickTimer.unref?.();
  } catch (error) {
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
    if (seedSyncTimer) { clearInterval(seedSyncTimer); seedSyncTimer = null; }
    if (seedSyncBootTimer) { clearTimeout(seedSyncBootTimer); seedSyncBootTimer = null; }
    try { server?.close(); } catch { /* ignore */ }
    try { server?.closeAllConnections?.(); } catch { /* ignore */ }
    history?.close();
      sockets?.close();
    try { await Promise.resolve(engine?.close()); } catch { /* ignore */ }
    releaseCoordinator();
    if (error instanceof HttpError) {
      const wrapped = new Error(error.publicMessage);
      wrapped.code = error.code;
      throw wrapped;
    }
    if (error && typeof error.code === 'string' && /^[A-Z0-9_]{2,64}$/.test(error.code)) throw error;
    const wrapped = new Error('start failed');
    wrapped.code = 'START_FAILED';
    throw wrapped;
  }

  async function close() {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      closing = true;
      hubHttpErrorSink = null;
      sockets?.close();
      if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
      if (retentionTimer) { clearInterval(retentionTimer); retentionTimer = null; }
      if (retentionBootTimer) { clearTimeout(retentionBootTimer); retentionBootTimer = null; }
      if (seedSyncTimer) { clearInterval(seedSyncTimer); seedSyncTimer = null; }
      if (seedSyncBootTimer) { clearTimeout(seedSyncBootTimer); seedSyncBootTimer = null; }
      if (gaKickTimer) { clearTimeout(gaKickTimer); gaKickTimer = null; }
      for (const waiter of [...waiters]) {
        finishWaiter(waiter, 503, { ok: false, code: 'SERVER_CLOSING', error: 'server closing' });
      }
      await new Promise((resolveClose) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolveClose();
        };
        const timer = setTimeout(done, 2000);
        timer.unref?.();
        try {
          server.close(done);
        } catch {
          done();
        }
        try { server.closeAllConnections?.(); } catch { /* ignore */ }
      });
      history?.close();
      try { await Promise.resolve(engine.close()); } catch { /* ignore */ }
      saveState();
      releaseCoordinator();
    })();
    return closePromise;
  }

  return { server, close };
}

const isMain = isMainModuleEntry(import.meta.url);
if (isMain) {
  try {
    if (process.argv.length !== 3) {
      const error = new Error('usage');
      error.code = 'USAGE';
      throw error;
    }
    let raw;
    try {
      raw = readFileSync(process.argv[2], 'utf8');
    } catch {
      const error = new Error('config unreadable');
      error.code = 'CONFIG_READ';
      throw error;
    }
    let config;
    try {
      config = JSON.parse(raw.replace(/^\uFEFF/, ''));
    } catch {
      const error = new Error('config invalid');
      error.code = 'CONFIG_PARSE';
      throw error;
    }
    const { server, close } = await start(config, { autoProvisionToolchain: true });
    const address = server.address();
    const port = address && typeof address === 'object' ? address.port : null;
    process.stdout.write(`TestHub listening on http://127.0.0.1:${port}\n`);
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      Promise.resolve(close()).catch(() => {}).finally(() => { process.exit(0); });
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } catch (error) {
    const code = typeof error?.code === 'string' && /^[A-Z0-9_]{2,64}$/.test(error.code) ? ` (${error.code})` : '';
    process.stderr.write(`TestHub failed to start${code}\n`);
    process.exitCode = 1;
  }
}

export default start;
