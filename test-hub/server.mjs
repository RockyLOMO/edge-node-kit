import { serveMirror } from './mirror.mjs';
/**
 * 71 TestHub 常驻服务：只监听 127.0.0.1，admin / agent 分权 Bearer 鉴权。
 * 提交计划交给 checkout.plan，任务状态与 agent 操作交给 HubEngine，bundle 只在已分配时流式下发。
 */
import { assets } from './viewer.mjs';
import { timingSafeEqual, createHash, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { acquireCoordinator } from '../tools/testing/scheduler-ledger.mjs';
import { audioBlobBuffer, audioBlobPackFrames, audioBlobPackItems, audioManifestFor, branchHead, makeBundle, plan } from './checkout.mjs';
import { splitVisualItems } from './visual.mjs';
import { isDynamicVisualSpec } from '../game-client/tests/dynamic-visual/selection.mjs';
import { groupPlan, domainCommand } from './domain.mjs';
import { HubHistory } from './history.mjs';
import { attachSocket } from './socket.mjs';
import { HubEngine } from './engine.mjs';
import { readCaseDurations } from './case-durations.mjs';
import { weightsFromDurations } from './shard-balance.mjs';
import {
  MAX_EVIDENCE_FILE_BYTES,
  MAX_EVIDENCE_FILES_PER_UNIT,
  MAX_EVIDENCE_UNIT_BYTES,
  evidenceFilePath,
  isValidEvidenceUnitId,
  listEvidenceFiles,
  validateEvidenceRel,
  writeEvidenceFile,
} from './evidence.mjs';
import { normalizeCpuBudget, readCpuBudgetFile, writeJsonAtomic } from './cpu-budget.mjs';
import { isFpsGpuUnit, mergeMachineCpuBudget, validateMachineCpuBudgetPatch } from './gpu-perf.mjs';
import { createGhRunsReader } from './gh-runs.mjs';
import { createDeployStatusReader, createGameReleaseReader } from './deploy-status.mjs';
import { createGhCiReader } from './gh-ci-runs.mjs';
import { currentTraceId, newTraceId, normalizeTraceId, runWithTrace, traceLogPrefix } from './trace-context.mjs';
import { normalizeGithubConfig } from './gh-dispatch.mjs';
import {
  matchesSelectorDomains,
  validateDomains,
  validateRequireLabels,
  validateVisualCases,
  validateVisualShards,
} from './scope.mjs';

const TICK_MS = 2000;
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
const JOB_FIELDS = new Set(['repo', 'branches', 'tests', 'id', 'afterJob', 'domains', 'visualShards', 'visualCases', 'retryFailedFrom', 'requireLabels', 'balanceVisual', 'warmServer', 'cloudEligible']);
const AGENT_OPS = new Set(['health', 'pull', 'accept', 'started', 'renew', 'done']);
const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,39}$/;
const MACHINE_LABELS_FILE = 'machine-labels.json';
const CPU_BUDGET_FILE = 'cpu-budget.json';
const CPU_BUDGET_FIELDS = new Set(['enabled', 'targetPercent', 'hardCapPercent', 'maxInstances', 'deadbandPercent', 'minExpandIntervalMs', 'minFreeMemMbPerInstance']);
const GA_INT_RANGES = Object.freeze({
  maxConcurrentRuns: [1, 32], maxConcurrentJobs: [1, 256], windowMinutes: [15, 360],
  runnerConcurrency: [1, 8], idleExitSeconds: [10, 600], maxRunMinutes: [5, 360], minDispatchIntervalMs: [0, 300000],
});
const GA_OVERRIDE_FIELDS = new Set([
  'enabled', ...Object.keys(GA_INT_RANGES), 'slots', 'owner', 'repo', 'workflowId', 'ref',
]);
const GA_SLOTS_STR_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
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

function sendError(res, status, code, message = 'request rejected', extraHeaders = {}) {
  try {
    const reqPath = String(res.req?.url || '').split('?', 1)[0];
    if (status >= 400 && reqPath !== '/healthz') {
      const method = String(res.req?.method || 'GET').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 16) || 'GET';
      const safeCode = typeof code === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(code) ? code : 'ERROR';
      const tid = currentTraceId() || normalizeTraceId(res.getHeader('x-b3-traceid'));
      console.error(`[testhub] ${tid ? `[traceId=${tid}] ` : ''}service=hub method=${method} status=${status} code=${safeCode}`);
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

function requireAdmin(req, credentials) {
  const credential = authenticate(req, 'admin', credentials);
  if (!credential) throw new HttpError(401, 'UNAUTHORIZED', 'unauthorized');
  return credential.id;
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
  if (hasRetry && (body.tests === undefined || (Array.isArray(body.tests) && body.tests.length === 0))) {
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
  let domains = null, visualShards = null, visualCases = null, requireLabels = null;
  try {
    domains = validateDomains(body.domains);
    visualShards = validateVisualShards(body.visualShards);
    visualCases = validateVisualCases(body.visualCases);
    requireLabels = validateRequireLabels(body.requireLabels);
  } catch (error) {
    throw new HttpError(400, 'INVALID_REQUEST', error.message);
  }
  if (hasOwn(body, 'balanceVisual') && typeof body.balanceVisual !== 'boolean') throw new HttpError(400, 'INVALID_REQUEST', 'balanceVisual must be boolean');
  if (hasOwn(body, 'warmServer') && typeof body.warmServer !== 'boolean') throw new HttpError(400, 'INVALID_REQUEST', 'warmServer must be boolean');
  if (hasOwn(body, 'cloudEligible') && typeof body.cloudEligible !== 'boolean') throw new HttpError(400, 'INVALID_REQUEST', 'cloudEligible must be boolean');
  return {
    repo: body.repo, branches: [...body.branches], tests, id,
    ...(body.afterJob !== undefined ? { afterJob: body.afterJob.toLowerCase() } : {}),
    ...(domains ? { domains } : {}),
    ...(visualShards ? { visualShards } : {}),
    ...(visualCases ? { visualCases } : {}),
    ...(retryFailedFrom ? { retryFailedFrom } : {}),
    ...(requireLabels ? { requireLabels } : {}),
    ...(hasOwn(body, 'balanceVisual') ? { balanceVisual: body.balanceVisual } : {}),
    ...(hasOwn(body, 'warmServer') ? { warmServer: body.warmServer } : {}),
    ...(hasOwn(body, 'cloudEligible') ? { cloudEligible: body.cloudEligible } : {}),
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

function agentHasAssignment(engine, machineId, repo, sha) {
  return engine.list().some(job => job.repo === repo && job.units.some(unit =>
    unit.machineId === machineId && unit.sha === sha && unit.state === 'running'));
}

export async function start(inputConfig, deps = {}) {
  const cfg = parseConfig(inputConfig);
  const githubRaw = isPlainObject(inputConfig?.github) ? inputConfig.github : null;
  const serverRemarks = isPlainObject(inputConfig?.remarks) ? inputConfig.remarks : {};
  let dashboardHash;
  try {
    const hash=readFileSync(join(cfg.dir,'viewer.sha256'),'ascii').trim();
    if (/^[a-f0-9]{64}$/.test(hash)) dashboardHash=Buffer.from(hash,'hex');
  } catch (e) { if (e.code!=='ENOENT') throw e; }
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
      if (patch.deadbandPercent !== undefined && patch.deadbandPercent > eff.targetPercent - 10) {
        throw new Error(`deadbandPercent 不能超过 ${Math.max(0, eff.targetPercent - 10)}`);
      }
      return patch;
    } catch (error) {
      if (wrapHttp) throw new HttpError(400, 'INVALID_REQUEST', error?.message || 'invalid cpuBudget');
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
        Object.keys(entry).some(k=>!['enabled','delivery','runnerConcurrency','cpuBudget'].includes(k))||
        (hasOwn(entry,'enabled')&&typeof entry.enabled!=='boolean')||
        (hasOwn(entry,'delivery')&&!['auto','hub','seed'].includes(entry.delivery))||
        (hasOwn(entry,'runnerConcurrency')&&(!Number.isInteger(entry.runnerConcurrency)||entry.runnerConcurrency<1||entry.runnerConcurrency>8)))throw new Error('invalid node policy');
      const clean={...fallback,...entry};
      if(hasOwn(entry,'cpuBudget')){
        const p=validateMachineBudgetOrThrow(entry.cpuBudget,false);
        if(p===null)delete clean.cpuBudget; else clean.cpuBudget=p;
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
      return isPlainObject(parsed) ? parsed : {};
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
  let ghRunsReader = null;
  let deployReader = null;
  let gameReleaseReader = null;
  const hubStartedAt = new Date().toISOString();
  const hubBuildInfo = (() => {
    try {
      const raw = JSON.parse(readFileSync(new URL('./build-info.json', import.meta.url), 'utf8'));
      return { version: typeof raw?.version === 'string' ? raw.version.slice(0, 64) : null, deployedAt: typeof raw?.deployedAt === 'string' ? raw.deployedAt : null };
    } catch { return { version: null, deployedAt: null }; }
  })();
  let ghCiReader = null;
  const recordedRunStates = new Map();
  const recentDispatches = [];
  function noteDispatch(slot) {
    recentDispatches.push({ slot, atMs: Date.now() });
    if (recentDispatches.length > 40) recentDispatches.splice(0, recentDispatches.length - 40);
  }
  let tickTimer = null;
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
      if (Number.isInteger(raw.seq) && raw.seq >= 1 && raw.seq <= 999999999999) entry.seq = raw.seq;
      if (typeof raw.wakeHash === 'string' && /^[0-9a-f]{24,64}$/.test(raw.wakeHash)) entry.wakeHash = raw.wakeHash;
      if (Object.keys(entry).length) state.jobs[id] = entry;
    }
  }

  function saveState() {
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

  function readSummary(id) {
    let summary;
    try {
      summary = engine.summary(id);
    } catch {
      throw new HttpError(500, 'INTERNAL', 'internal error');
    }
    if (summary === null || summary === undefined) return null;
    if (!isPlainObject(summary)) throw new HttpError(500, 'INTERNAL', 'internal error');
    return summary;
  }

  function machineKindOf(machineId) {
    if (machineId === 'ga-ci') return 'ga';
    try {
      if (ghConfig().slots.includes(machineId)) return 'ga';
    } catch { /* ignore */ }
    try {
      if (engine.labelsFor(machineId).includes('gh-runner')) return 'ga';
    } catch { /* ignore */ }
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
    return nodes.filter(n=>registered(n.machineId)).map(n=>{
      const machineKind = machineKindOf(n.machineId);
      const isGa = machineKind === 'ga';
      return {
        ...n,
        machineKind,
        remark: remarkOf(n.machineId),
        cpuBudget: budgetForMachine(n.machineId),
        cpuBudgetCustom: isGa ? null : (policyOf(n.machineId)?.cpuBudget ?? null),
        runnerConcurrency: isGa ? (n.runnerConcurrency ?? n.targetSlots ?? ghConfig().runnerConcurrency) : (n.runnerConcurrency ?? null),
        policyRunnerConcurrency: isGa ? (policyOf(n.machineId).runnerConcurrency ?? null) : null,
        transport: sockets?.online(n.machineId) ? 'socket.io' : null,
      };
    });
  }

  function githubSummary() {
    const c = ghConfig();
    const nodes = listNodes();
    const countOf = (v) => (Array.isArray(v) ? v.length : (Number(v) || 0));
    const slots = c.slots.map((slot) => {
      const n = nodes.find((x) => x.machineId === slot);
      return { slot, registered: hasOwn(cfg.checkoutConfig.agents, slot), online: n?.online === true, running: countOf(n?.running), reserved: countOf(n?.reserved), targetSlots: n?.targetSlots ?? c.runnerConcurrency };
    });
    return {
      enabled: c.enabled, owner: c.owner, repo: c.repo, workflowId: c.workflowId, ref: c.ref,
      maxConcurrentRuns: c.maxConcurrentRuns, maxConcurrentJobs: c.maxConcurrentJobs, windowMinutes: c.windowMinutes,
      runnerConcurrency: c.runnerConcurrency,
      idleExitSeconds: c.idleExitSeconds, maxRunMinutes: c.maxRunMinutes, minDispatchIntervalMs: c.minDispatchIntervalMs,
      hasToken: Boolean(c.token), configured: Boolean(c.token && c.owner && c.repo), slotsConfigured: c.slots, slots,
    };
  }

  function buildStatusPayload() {
    return {
      updatedAt: new Date().toISOString(),
      nodes: listNodes(),
      jobs: listSummaries().sort((a, b) => b.submittedAt - a.submittedAt),
      cpuBudget: cpuBudgetOf(),
      github: githubSummary(),
      githubRuns: ghRunsReader ? ghRunsReader.getSnapshot() : null,
      deployments: deployReader ? deployReader.getSnapshot() : null,
      gameRelease: gameReleaseReader ? gameReleaseReader.getSnapshot() : null,
      githubCi: ghCiReader ? ghCiReader.getSnapshot() : null,
      hubInfo: { startedAt: hubStartedAt, ...hubBuildInfo },
    };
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

    // 1) 账本内的物理批次（单任务提交也是一个批次）
    for (const s of listSummaries()) {
      const mMap = new Map();
      const machineIds = new Set();
      for (const u of s.units ?? []) {
        if (!u.machineId) continue;
        machineIds.add(u.machineId);
        const mk = machineKindOf(u.machineId);
        mMap.set(`${mk}:${u.machineId}`, machineNodeOf(u.machineId, mk));
      }
      const firstU = (s.units ?? []).find((u) => u.branch || u.sha) ?? {};
      byId.set(String(s.id), {
        ...s,
        id: String(s.id), source: 'testhub', status: s.status, paused: s.paused === true,
        submittedAt: s.submittedAt ?? 0, total: s.total ?? (s.units?.length || 0), counts: s.counts ?? null,
        branch: firstU.branch ?? null, sha: firstU.sha ?? null,
        inputs: (firstU.branch || firstU.sha) ? [{ branch: firstU.branch || '', sha: firstU.sha || '' }] : [],
        title: '物理机测试批次', externalUrl: null, sampleKind: s.units?.[0]?.kind ?? null,
        machineIds: [...machineIds], nodes: [...mMap.values()], ciJobs: [],
      });
    }

    // 2) SQLite 里已落库但不在当前账本内的历史物理批
    for (const r of unitBatchSummaryCache.items) {
      if (r.hasGa || byId.has(String(r.jobId))) continue;
      const nodes = (r.machines ?? []).filter((m) => m.machineKind !== 'ga').map((m) => machineNodeOf(m.machineId, 'physical', { gpuModel: m.gpuModel }));
      byId.set(String(r.jobId), {
        id: String(r.jobId), source: 'testhub', historyOnly: true,
        status: r.active > 0 ? 'running' : (r.failed > 0 ? 'failed' : (r.passed > 0 ? 'passed' : 'cancelled')), paused: false,
        submittedAt: r.startedAt ?? r.finishedAt ?? 0, total: r.total,
        counts: { pending: 0, reserved: 0, running: r.active || 0, committing: 0, passed: r.passed || 0, failed: r.failed || 0, blocked: 0, cancelled: r.cancelled || 0 },
        branch: r.branch ?? null, sha: r.sha ?? null,
        inputs: (r.branch || r.sha) ? [{ branch: r.branch || '', sha: r.sha || '' }] : [],
        title: '物理机测试批次（历史归档）', externalUrl: null, sampleKind: r.sampleKind ?? null,
        machineIds: nodes.map((n) => n.machineId), nodes, ciJobs: [],
      });
    }

    // 3) GA 批次（原生 CI run 为批次，Job / 文件为批次内任务）
    let ghRuns = [];
    try { ghRuns = ghCiReader && typeof ghCiReader.getSnapshot === 'function' ? (ghCiReader.getSnapshot().runs ?? []) : []; } catch { ghRuns = []; }
    const gaIds = new Set(ghRuns.map((r) => `ghci:${r.id}`));
    for (const r of unitBatchSummaryCache.items) {
      if (String(r.jobId).startsWith('ghci:')) gaIds.add(String(r.jobId));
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
    const all = [...byId.values()].filter((b) => {
      if (machineKind === 'physical' && b.source !== 'testhub') return false;
      if (machineKind === 'ga' && b.source !== 'ga-ci') return false;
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
    let list;
    try {
      list = engine.list();
    } catch {
      throw new HttpError(500, 'INTERNAL', 'internal error');
    }
    if (!Array.isArray(list)) throw new HttpError(500, 'INTERNAL', 'internal error');
    let changedAny = false;
    const out = [];
    for (const summary of list) {
      if (!isPlainObject(summary) || typeof summary.id !== 'string') throw new HttpError(500, 'INTERNAL', 'internal error');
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
          summary = engine.summary(waiter.jobId);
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
    let result;
    try {
      try { reloadPolicy(); policyFault=false; }
      catch { if(!policyFault)console.error('Invalid node-policy.json, retaining previous node policies'); policyFault=true; }
      result = engine.tick();
      history.tick();
      try { recordTerminalRunsToHistory(); } catch { /* 入库失败不影响调度节拍 */ }
      const expired = Object.keys(state.jobs).filter(id => !inflight.has(id) && !engine.ledger.state.requests[id]);
      if (expired.length) {
        for (const id of expired) delete state.jobs[id];
        saveState();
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

  const ghConfig = () => normalizeGithubConfig({ ...(githubRaw ?? {}), ...loadGaOverrides() }, process.env);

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
        latest = engine.summary(id);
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

  async function executeSubmission(id, request, fingerprint) {
    let items, inputs;
    try {
      const profile = cfg.checkoutConfig.repos[request.repo].profile;
      const tests = [...new Set(request.tests)];
      const branches = [...new Set(request.branches)];
      const resolvedAll = await plan(cfg.checkoutConfig, {repo: request.repo, branches, tests});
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
      if (request.requireLabels?.length) {
        items = items.map((item) => ({
          ...item,
          requireLabels: [...new Set([...(item.requireLabels ?? []), ...request.requireLabels])],
        }));
      }
      // game-e2e 默认走 TestAgent 的常驻 server 池（池满自动本地起服兜底）；显式 warmServer:false 关闭。
      if (request.warmServer !== false) {
        items = items.map((item) => item.kind === 'game-e2e' ? { ...item, warmServer: true } : item);
      }
      // 云端可执行默认只对纯逻辑单测开放（不碰 E2E/视觉/性能）；requireLabels 点名 gh-runner 亦可上云。
      items = items.map((item) => {
        const ce = isFpsGpuUnit(item) ? false : (request.cloudEligible !== undefined
          ? request.cloudEligible
          : (item.cloudEligible ?? (item.kind === 'game-unit' || item.kind === 'server-unit')));
        return ce ? { ...item, cloudEligible: true } : item;
      });
    } catch {
      throw new HttpError(400, 'PLAN_FAILED', 'unable to plan requested job');
    }
    if (!Array.isArray(items)) throw new HttpError(500, 'PLAN_FAILED', 'unable to plan requested job');
    const existing = hasOwn(state.jobs, id) && isPlainObject(state.jobs[id]) ? state.jobs[id] : null;
    if (existing && existing.fingerprint && existing.fingerprint !== fingerprint) {
      throw new HttpError(409, 'ID_CONFLICT', 'job id already used with a different request');
    }
    state.jobs[id] = { ...(existing ?? {}), repo: request.repo, fingerprint, inputs, parentId:request.parentId, branches: [...new Set(request.branches)] };
    saveState();
    let submitted;
    try {
      submitted = await engine.submit({ id, repo: request.repo, items, afterJob:request.afterJob });
    } catch {
      throw new HttpError(500, 'ENGINE_ERROR', 'submit failed');
    }
    let summary = null;
    try { summary = engine.summary(id); } catch { summary = null; }
    if (!isPlainObject(summary)) summary = isPlainObject(submitted) ? submitted : null;
    if (!summary) throw new HttpError(500, 'ENGINE_ERROR', 'submit failed');
    const { cursor } = cursorFor(id, summary);
    return { ...summary, cursor };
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
      const run = engine.summary(id);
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
          row.head = await branchHead(cfg.checkoutConfig,repo,branch);
          if (base === row.head) continue;
          const hash = sha256Hex(canonicalJson([id,branch,base,row.head,...(domains?[domains]:[])]));
          const childId = [hash.slice(0,8),hash.slice(8,12),hash.slice(12,16),hash.slice(16,20),hash.slice(20,32)].join('-');
          if (!dryRun && state.jobs[childId]?.parentId === id && engine.summary(childId)) {
            row.jobId = childId;
            row.changed = state.jobs[childId].changed ?? null;
            continue;
          }
          if (!dryRun && (state.jobs[childId] || engine.summary(childId))) throw new Error('id conflict');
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
    validateJsonTree(body, { maxDepth: 8, maxNodes: 8000, maxArray: 2048, maxString: 32768, maxKey: 64, maxKeys: 128 });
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
      ...(request.requireLabels?{requireLabels:request.requireLabels}:{}),
      ...(request.balanceVisual === false ? { balanceVisual: false } : {}),
      ...(request.warmServer === false ? { warmServer: false } : {}),
      ...(hasOwn(request, 'cloudEligible') ? { cloudEligible: request.cloudEligible } : {}),
    };
    const fingerprint = sha256Hex(canonicalJson(fpPayload));
    let id = request.id;
    if (id) {
      const prior = hasOwn(state.jobs, id) ? state.jobs[id] : null;
      if (prior && prior.fingerprint !== fingerprint) throw new HttpError(409, 'ID_CONFLICT', 'job id already used with a different request');
      if (!prior) {
        let existing = null;
        try { existing = engine.summary(id); } catch { existing = null; }
        if (existing) throw new HttpError(409, 'ID_CONFLICT', 'job id already exists');
      } else {
        let existing = null;
        try { existing = engine.summary(id); } catch { existing = null; }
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
        return payload;
      } catch (error) {
        const rawCode = error instanceof HttpError && typeof error.code === 'string' ? error.code : (typeof error?.code === 'string' ? error.code : 'ENGINE_ERROR');
        logSocketResult('error', rawCode);
        throw error;
      }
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
        return sendError(res,401,'Unauthorized','Viewer login required',{'WWW-Authenticate':'Basic realm="TestHub Viewer", charset="UTF-8"'});
      }
      res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
      res.setHeader('Referrer-Policy','no-referrer');
      res.setHeader('X-Content-Type-Options','nosniff');
      res.setHeader('Cache-Control','no-store');
      if(pathname==='/api/status') return sendJson(res,200,buildStatusPayload());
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
      if(!isPlainObject(body)||!Object.keys(body).length||Object.keys(body).some(k=>!['enabled','delivery','runnerConcurrency','cpuBudget'].includes(k))
        || (hasOwn(body,'enabled')&&typeof body.enabled!=='boolean')
        || (hasOwn(body,'delivery')&&!['auto','hub','seed'].includes(body.delivery))
        || (hasOwn(body,'runnerConcurrency')&&!(body.runnerConcurrency===null||(Number.isInteger(body.runnerConcurrency)&&body.runnerConcurrency>=1&&body.runnerConcurrency<=8))))throw new HttpError(400,'INVALID_REQUEST');
      reloadPolicy();
      const next=Object.fromEntries(policies);
      const merged={...policyOf(id),...body};
      if(body.runnerConcurrency===null)delete merged.runnerConcurrency;
      if(hasOwn(body,'cpuBudget')){
        const patch=validateMachineBudgetOrThrow(body.cpuBudget,true);
        if(patch===null)delete merged.cpuBudget;
        else merged.cpuBudget={...(policyOf(id)?.cpuBudget||{}),...patch};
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

    if (pathname === '/v1/gh-dispatch/status') {
      if (method !== 'GET') return methodNotAllowed('GET');
      requireAdmin(req, cfg.credentials);
      return sendJson(res, 200, { ok: true, ...githubSummary(), githubCi: ghCiReader ? ghCiReader.getSnapshot() : null });
    }
    if (pathname === '/v1/gh-ci/status') {
      if (method !== 'GET') return methodNotAllowed('GET');
      requireAdmin(req, cfg.credentials);
      return sendJson(res, 200, { ok: true, githubCi: ghCiReader ? ghCiReader.getSnapshot() : null });
    }
    if (pathname === '/v1/gh-ci/runs') {
      if (method !== 'POST') return methodNotAllowed('POST');
      requireAdmin(req, cfg.credentials);
      if (!ghCiReader) throw new HttpError(503, 'INTERNAL', 'native CI reader unavailable');
      const body = await parseJsonBody(req);
      try {
        const result = await ghCiReader.trigger(body);
        return sendJson(res, 200, result);
      } catch (error) {
        throw new HttpError(Number.isInteger(error?.status) ? error.status : 502, typeof error?.code === 'string' ? error.code : 'GH_DISPATCH_FAILED', String(error?.message ?? 'trigger failed').slice(0, 200));
      }
    }
    if (pathname === '/v1/ga-config') {
      requireAdmin(req, cfg.credentials);
      if (method === 'GET') return sendJson(res, 200, { ok: true, config: githubSummary() });
      if (method !== 'POST') return methodNotAllowed('GET, POST');
      const body = await parseJsonBody(req);
      if (!isPlainObject(body) || !Object.keys(body).length) throw new HttpError(400, 'INVALID_REQUEST', 'expected non-empty ga-config body');
      for (const key of Object.keys(body)) {
        if (!GA_OVERRIDE_FIELDS.has(key)) throw new HttpError(400, 'INVALID_REQUEST', `unknown ga-config field: ${key}`);
        if (key === 'enabled') {
          if (typeof body[key] !== 'boolean') throw new HttpError(400, 'INVALID_REQUEST', 'enabled must be boolean');
        } else if (Object.hasOwn(GA_INT_RANGES, key)) {
          const [min, max] = GA_INT_RANGES[key];
          if (!Number.isInteger(body[key]) || body[key] < min || body[key] > max) {
            throw new HttpError(400, 'INVALID_REQUEST', `${key} must be an integer in ${min}..${max}`);
          }
        } else if (key === 'slots') {
          if (!Array.isArray(body.slots) || !body.slots.length || body.slots.length > 32 || body.slots.some((s) => typeof s !== 'string' || !GA_SLOTS_STR_RE.test(s))) {
            throw new HttpError(400, 'INVALID_REQUEST', 'slots must be an array of 1..32 slot names');
          }
        } else if (key === 'owner') {
          if (typeof body.owner !== 'string' || !GA_OWNER_RE.test(body.owner)) throw new HttpError(400, 'INVALID_REQUEST', 'invalid owner');
        } else if (key === 'repo') {
          if (typeof body.repo !== 'string' || !GA_REPO_RE.test(body.repo) || body.repo.includes('..')) throw new HttpError(400, 'INVALID_REQUEST', 'invalid repo');
        } else if (key === 'workflowId') {
          if (typeof body.workflowId !== 'string' || !GA_WF_RE.test(body.workflowId)) throw new HttpError(400, 'INVALID_REQUEST', 'invalid workflowId');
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
        const info = engine.ledger.getUnitResult(unitId);
        if (!info) {
          if (!engine.ledger.getUnit(unitId)) return notFound();
          return sendJson(res, 200, { ok: true, found: false, unit: null, result: null, full: null });
        }
        return sendJson(res, 200, { ok: true, found: true, ...info });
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
      return sendJson(res, 200, buildStatusPayload());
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
        const out = engine.ledger.cancelRequest(id);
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
      const existing = listEvidenceFiles(cfg.dir, unit);
      const prev = existing.find((f) => f.name === rel);
      if (!prev && existing.length >= MAX_EVIDENCE_FILES_PER_UNIT) {
        throw new HttpError(400, 'EVIDENCE_LIMIT', 'too many evidence files for unit');
      }
      const buf = await readRawBody(req, MAX_EVIDENCE_FILE_BYTES);
      const otherBytes = existing.reduce((sum, f) => sum + f.size, 0) - (prev?.size ?? 0);
      if (otherBytes + buf.length > MAX_EVIDENCE_UNIT_BYTES) {
        throw new HttpError(413, 'EVIDENCE_LIMIT', 'unit evidence total size limit exceeded');
      }
      writeEvidenceFile(cfg.dir, unit, rel, buf);
      return sendJson(res, 200, { ok: true, name: rel, size: buf.length });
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
      if (!hasOwn(cfg.checkoutConfig.repos, repo) || !agentHasAssignment(engine, machineId, repo, sha)) {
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
        isGaMachineOf: id => machineKindOf(id) === 'ga',
        gaConcurrencyOf: id => policyOf(id).runnerConcurrency ?? ghConfig().runnerConcurrency,
      });
      ghRunsReader = createGhRunsReader({
        config: () => ghConfig(),
        fetchImpl: typeof deps.fetchImpl === 'function' ? deps.fetchImpl : globalThis.fetch,
        recentDispatches: () => recentDispatches.slice(),
      });
      ghCiReader = createGhCiReader({
        config: () => {
          const c = ghConfig();
          return { token: c.token, owner: c.owner, repo: c.repo, workflowId: c.workflowId || 'test.yml', apiBase: c.apiBase };
        },
        history: () => history,
        fetchImpl: typeof deps.fetchImpl === 'function' ? deps.fetchImpl : globalThis.fetch,
      });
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
    tickTimer = setInterval(runTick, TICK_MS);
    tickTimer.unref?.();
  } catch (error) {
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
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
      sockets?.close();
      if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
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

const isMain = Boolean(process.argv[1]) && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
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
    const { server, close } = await start(config);
    const address = server.address();
    const port = address && typeof address === 'object' ? address.port : null;
    process.stdout.write(`TestHub listening on http://127.0.0.1:${port}\n`);
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      Promise.resolve(close()).catch(() => {}).finally(() => { process.exitCode = 0; });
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
