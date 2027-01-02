#!/usr/bin/env node
/**
 * 71 号 TestHub TestAgent：每台执行机一个常驻进程（node agent.mjs config.json）。
 *
 * - 每 4s 独立上报 /v1/agent/health（与任务执行互不阻塞，附内存与工作目录所在盘展示字段）；拉取 /v1/agent/pull；
 * - Hub 给几个 offer 就跑几个（单实例机器 Hub 仍只发单个 offer）；accept 确认后才 prepare，spawn 成功才发 started；
 * - 运行中每 5s 独立 renew，拒绝或连续失败 45s 终止本次子进程树；
 * - done 回传有界摘要：成功与失败均附脱敏 outputTail 和 caseSummary，并在 done 前经 HTTP 证据通道上传 test-results.json 逐用例明细；
 *   成功动态视觉分片在 done 前流式恢复 60 号声明产物与报告/录像（含 1×/0.25×），并落 visual-evidence.json 完成度索引；
 * - 多实例共享 CPU 组（offer.sharedLease）复用外层 withCpuGroup Job Object 会话与 slot 隔离检出；槽位数量、预算排队与 CPU 准入完全由 Hub 决定；
 * - 自更新：health ACK 收到新版本 agentRelease 后后台下载校验预检、软排空在跑单元，交 self-update.ps1 换文件重启（保留原任务登录模式）；
 * - 所有请求带 Bearer 配置 token，只访问回环 http/https，不跟随重定向；
 * - 仅终止自己 spawn 的子进程树（POSIX 进程组 / Windows taskkill /T），绝不按名称或无关 PID 杀进程。
 */
import { batchEnvOverrides, shardEnvOverrides } from '../../tools/testing/commands.mjs';
import { timeoutPolicy } from '../../tools/testing/timeout-policy.mjs';
import { DEFAULT_SCHEDULER_POLICY } from '../../tools/testing/scheduler-policy.mjs';
import { progressReader } from './progress.mjs';
import { createSocket } from '../socket.mjs';
import { opForApiPath } from '../agent-protocol.mjs';
import { commandFor, prepare, cleanupSlotCheckout } from '../checkout.mjs';
import { executeSeedRefresh, summarizeLocalSeed, validateSeedSyncDirective } from '../seed-sync.mjs';
import { applyCliConfigDirective, summarizeLocalCliConfigFile, cliConfigTargetPath, validateCliConfigDirective, tokenFingerprint } from '../cli-config-sync.mjs';
import { ensureWindowsGitToolchain, activateInstalledToolchain, defaultToolchainDir, toolchainEnv } from '../toolchain.mjs';
import { ensureSharedAudio } from './shared-audio.mjs';
import { sanitizeLogTail, collectFailureEvidence, collectVisualEvidence, isAllowedVisualEvidenceName, VISUAL_EVIDENCE_INDEX_KIND, VISUAL_EVIDENCE_INDEX_NAME } from '../evidence.mjs';
import { finalizeCaseDetail, CASE_DETAIL_FILE, CASE_RAW_DETAIL_FILE, MAX_RAW_DETAIL_BYTES } from '../case-results.mjs';
import { createLeasePool } from './lease.mjs';
import { readLocalAgentVersion, isValidReleaseInfo, resolveInstalledAppRoot, prepareAgentUpdate, startSelfUpdateHandover } from './self-update.mjs';
import { detectGpuInfo } from './gpu-info.mjs';
import { detectCameraInfo } from './camera-info.mjs';
import { newTraceId, currentTraceId, runWithTrace, traceLogPrefix } from '../trace-context.mjs';
import { createErrorLogger } from '../error-log.mjs';
import { createWarmServerManager } from './warm-servers.mjs';
import { DEFAULT_WORK_DIR_WIN, defaultAgentTempSweepTargets, shouldRunAgentSweep, sweepTestDataRootsAsync, testhubTempRoot, validateWorkDirInput } from '../retention.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, statSync, mkdirSync, mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync, statfsSync, createReadStream } from 'node:fs';
import { availableParallelism, cpus, freemem, totalmem } from 'node:os';
import { performance } from 'node:perf_hooks';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isMainModuleEntry } from '../entry-point.mjs';

const HEALTH_INTERVAL_MS = 4_000;
const DISK_SAMPLE_INTERVAL_MS = 30_000;
// 首次建连（DNS/TLS/WebSocket 握手 + namespace 鉴权）与 health ACK 共用这个预算，2.5s 在跨公网冷启动时容易误超时
const HEALTH_TIMEOUT_MS = 10_000;
// 单次 health 等待本地 GPU/摄像头探测缓存的最长预算：慢 WMI/execFileSync 不拖住首心跳，下一轮 4s 心跳再补缓存值
const HW_SNAPSHOT_WAIT_MS = 1_500;
const RENEW_INTERVAL_MS = 5_000;
const RENEW_RETRY_FAST_MS = 1_000;
const RENEW_TIMEOUT_MS = 4_000;
const RENEW_FAILURE_LIMIT_MS = 45_000;
const PULL_TIMEOUT_MS = 5_000;
const ACCEPT_TIMEOUT_MS = 5_000;
const STARTED_TIMEOUT_MS = 5_000;
const DONE_TIMEOUT_MS = 5_000;
const SHUTDOWN_DONE_TIMEOUT_MS = 1_500;
const SHUTDOWN_GRACE_MS = 20_000;
const EVIDENCE_UPLOAD_BUDGET_MS = 20_000;
const VISUAL_EVIDENCE_UPLOAD_BUDGET_MS = 180_000; // 成功视觉产物（含 1×/0.25× 录像）流式恢复上传预算，独立于失败证据 20s 契约
const VISUAL_UPLOAD_CONCURRENCY = 8; // 小 PNG 逐帧证据上千个，串行上传会撑爆时间预算；有界并发保吞吐且不冲垮 Hub
const VISUAL_UPLOAD_HARD_MAX_ITEMS = 4_000;
const CONFIG_MAX_BYTES = 1024 * 1024;
const MAX_CAPTURE_CHARS = 16 * 1024;
const MAX_ERROR_CHARS = 1200;
const TOKEN_RE = /^[\x21-\x7E]{1,4096}$/;
const DELIVERY_MODES = new Set(['auto', 'hub', 'seed']);
const CONFIG_KEYS = ['url', 'token', 'machineId', 'dir', 'repos'];
const OPTIONAL_CONFIG_KEYS = ['labels'];
const CONFIG_KEY_SET = new Set(CONFIG_KEYS);
const OPTIONAL_CONFIG_KEY_SET = new Set(OPTIONAL_CONFIG_KEYS);

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const hasControl = (text) => /[\u0000-\u001f\u007f]/.test(text);
const isSafeWord = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max && !hasControl(value) && !/\s/.test(value);
const safeCode = (code) => (typeof code === 'string' && /^[\x21-\x7E]{1,64}$/.test(code) ? code : null);
const safeUnit = (id) => String(id ?? '').slice(0, 80);

function errorMessage(error) {
  if (error && typeof error === 'object' && typeof error.message === 'string' && error.message) return error.message;
  if (typeof error === 'string' && error) return error;
  return 'unknown error';
}

/** 脱敏并截断失败摘要/日志：去掉 token、常见凭据模式、用户主目录、控制字符，保留尾部。 */
export function sanitizeSummary(raw, { secrets = [], maxChars = MAX_ERROR_CHARS } = {}) {
  let text = String(raw ?? '');
  text = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ' ');
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ');
  for (const secret of secrets) {
    if (typeof secret !== 'string' || !secret) continue;
    text = text.split(secret).join('[redacted]');
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) text = text.split(encoded).join('[redacted]');
  }
  text = text.replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [redacted]');
  text = text.replace(/\b(token|secret|password|passwd|pwd|api[_-]?key|authorization)\b\s*[:=]\s*("[^"]*"|'[^']*'|\S+)/gi, '$1=[redacted]');
  text = text.replace(/([?&](?:token|access_token|key|secret|password)=)[^&#\s]+/gi, '$1[redacted]');
  text = text.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[email]');
  text = text.replace(/([A-Za-z]:[\\/]+Users[\\/]+)[^\\/\s"']+/gi, '$1<user>');
  text = text.replace(/\/(?:home|Users)\/[^/\s"']+/g, '/<home>');
  text = text.replace(/\s+/g, ' ').trim();
  if (maxChars > 0 && text.length > maxChars) text = `…${text.slice(-(maxChars - 1))}`;
  return text;
}

function writeLog(message, secrets = []) {
  const line = sanitizeSummary(message, { secrets, maxChars: 400 });
  try { process.stderr.write(`[testhub-agent] ${traceLogPrefix()}${line}\n`); } catch { /* 日志失败不中断执行 */ }
}

function isLoopbackHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (host === 'localhost' || host === '[::1]' || host === '::1') return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!ipv4) return false;
  if (!ipv4.slice(1).every((part) => Number(part) <= 255)) return false;
  return ipv4[1] === '127';
}

function parseBaseUrl(value) {
  if (typeof value !== 'string' || !value || value.length > 2048) throw new Error('url must be a bounded string');
  let parsed;
  try { parsed = new URL(value); } catch { throw new Error('url must be a valid URL'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('url must use http or https');
  if (parsed.username || parsed.password) throw new Error('url must not contain credentials');
  if (parsed.search || parsed.hash) throw new Error('url must not contain query or hash');
  if (parsed.protocol !== "https:" && !isLoopbackHost(parsed.hostname)) throw new Error('url must target a loopback host');
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

/** 严格校验并规范化 agent 配置；报错不携带任何配置值。 */
export function validateConfig(raw) {
  if (!isPlainObject(raw)) throw new Error('config must be a JSON object');
  for (const key of Object.keys(raw)) if (!CONFIG_KEY_SET.has(key) && !OPTIONAL_CONFIG_KEY_SET.has(key)) throw new Error('unknown config field');
  for (const key of CONFIG_KEYS) if (!Object.hasOwn(raw, key)) throw new Error(`missing config field: ${key}`);
  parseBaseUrl(raw.url);
  if (typeof raw.token !== 'string' || !TOKEN_RE.test(raw.token)) throw new Error('token must be a non-empty printable string without whitespace');
  if (!isSafeWord(raw.machineId, 128)) throw new Error('machineId must be a non-empty printable string without whitespace');
  if (typeof raw.dir !== 'string' || !raw.dir || raw.dir.length > 4096 || hasControl(raw.dir)) throw new Error('dir must be a non-empty path string');
  if (!isPlainObject(raw.repos)) throw new Error('repos must be an object');
  const repos = {};
  for (const [alias, repo] of Object.entries(raw.repos)) {
    if (!isSafeWord(alias, 128) || alias === '__proto__' || alias === 'constructor' || alias === 'prototype') throw new Error('repos contains an invalid alias');
    if (!isPlainObject(repo)) throw new Error('repos entry must be an object');
    for (const key of Object.keys(repo)) if (key !== 'path' && key !== 'profile') throw new Error('unknown field in repos entry');
    if (typeof repo.path !== 'string' || !repo.path || repo.path.length > 4096 || hasControl(repo.path)) throw new Error('repos entry path is invalid');
    if (typeof repo.profile !== 'string' || !repo.profile || repo.profile.length > 256 || hasControl(repo.profile)) throw new Error('repos entry profile is invalid');
    repos[alias] = { path: repo.path, profile: repo.profile };
  }
  const out = { url: raw.url, token: raw.token, machineId: raw.machineId, dir: raw.dir, repos };
  if (Object.hasOwn(raw, 'labels')) {
    if (!Array.isArray(raw.labels) || raw.labels.length > 32) throw new Error('labels must be an array of up to 32 labels');
    const labels = [];
    const seen = new Set();
    for (const label of raw.labels) {
      if (typeof label !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,39}$/.test(label)) throw new Error('labels contains an invalid label');
      if (!seen.has(label)) { seen.add(label); labels.push(label); }
    }
    out.labels = labels;
  }
  return out;
}

function isRelativeFile(value) {
  if (typeof value !== 'string' || !value || value.length > 512 || hasControl(value)) return false;
  if (value.startsWith('/') || value.startsWith('\\') || /^[A-Za-z]:/.test(value)) return false;
  return !value.split(/[\\/]+/).some((part) => part === '..');
}

/** 校验服务端 offer；只透传固定白名单字段，未知 repo 或非法字段直接忽略。 */
function normalizeOffer(raw, repoMap) {
  if (!isPlainObject(raw)) return null;
  const { ledgerUnitId, epoch, attempt, token, repo, branch, sha, file, kind } = raw;
  if (!isSafeWord(ledgerUnitId, 256)) return null;
  if (!Number.isSafeInteger(epoch) || epoch < 0) return null;
  if (!Number.isSafeInteger(attempt) || attempt < 1) return null;
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
  if (typeof repo !== 'string' || !repoMap.has(repo)) return null;
  if (!isSafeWord(branch, 256)) return null;
  if (!isSafeWord(sha, 128)) return null;
  if (!isRelativeFile(file)) return null;
  if (!isSafeWord(kind, 64)) return null;
  const delivery = raw.delivery === undefined ? 'auto' : raw.delivery;
  if (typeof delivery !== 'string' || !DELIVERY_MODES.has(delivery)) return null;
  return {
    ledgerUnitId, epoch, attempt, token, repo, branch, sha, file, kind, delivery,
    files: raw.files, visual: raw.visual,
    sharedLease: raw.sharedLease === true,
    ...(Number.isFinite(raw.cpuHardCapPercent) ? { cpuHardCapPercent: raw.cpuHardCapPercent } : {}),
    ...(raw.warmServer === true ? { warmServer: true } : {}),
    ...(raw.retainVisualEvidence === true ? { retainVisualEvidence: true } : {}),
  };
}

// The server determines the cases and shard. Only the client knows its isolated evidence path.
export function visualEnvironment(base,offer) {
  if(!offer.visual)return {};
  const {index,count,plan}=offer.visual;
  const entry=plan?.runners?.[offer.file];
  if(offer.kind!=='game-e2e'||offer.files?.length!==1||offer.files[0]!==offer.file||
     !Number.isSafeInteger(index)||!Number.isSafeInteger(count)||index<0||index>=count||
     !entry||entry.shardCount!==count||!entry.shards?.[index]?.length||plan.head!==offer.sha){
    throw Error('Invalid visual shard');
  }
  const runId=randomUUID();
  const runDir=resolve(base,'evidence',runId);
  const env=shardEnvOverrides({shardIndex:index},{runDir,owner:runId,runId});
  const file=resolve(runDir,'plan.json');
  mkdirSync(runDir,{recursive:true});
  writeFileSync(file,JSON.stringify({...plan,runId,artifactsRoot:env.E2E_DYNAMIC_VISUAL_ROOT}),{flag:'wx'});
  return {...env,E2E_DYNAMIC_VISUAL_PLAN:file};
}

function safeCpuSnapshot() {
  try { return cpus(); } catch { return []; }
}

function cpuPercentBetween(prev, next) {
  if (!Array.isArray(prev) || !Array.isArray(next) || !prev.length || !next.length) return 0;
  let idle = 0;
  let total = 0;
  const count = Math.min(prev.length, next.length);
  for (let i = 0; i < count; i += 1) {
    const a = prev[i]?.times;
    const b = next[i]?.times;
    if (!a || !b) continue;
    for (const key of ['user', 'nice', 'sys', 'idle', 'irq']) {
      const delta = (b[key] ?? 0) - (a[key] ?? 0);
      if (delta <= 0) continue;
      total += delta;
      if (key === 'idle') idle += delta;
    }
  }
  if (total <= 0) return 0;
  const pct = Math.min(100, Math.max(0, 100 * (1 - idle / total)));
  return Math.round(pct * 10) / 10;
}

export function failureDetail({stdout,stderr}){
  const raw = [stderr, stdout].join('\n').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,'');
  const lines = raw.split(/\r?\n/).map(line=>line.trim()).filter(Boolean);
  // Prefer the assertion frame over the test declaration printed in the reporter title.
  const spec = /([^\\/\s()]+\.(?:spec|test)\.[cm]?[jt]sx?:\d+(?::\d+)?)/i;
  const frame = lines.find(line=>line.startsWith('at ') && spec.test(line)) ?? lines.find(line=>spec.test(line));
  const location = frame?.match(spec)?.[1];
  const helper = frame?.match(/^at (?:async )?([\w$.]+) \(/)?.[1];
  const reasons = lines.filter(line=>/Error:|Expected:|Received:|Timeout:|^FAIL\b|error TS\d+|AssertionError|not found|Expected string|^Locator:/.test(line));
  const parts = [
    helper ? helper+' ('+location+')' : location,
    ...reasons.slice(0,4),
    lines.find(line=>/waiting for locator/i.test(line)),
    ...lines.filter(line=>line.includes('›') && spec.test(line)).slice(-2).map(line=>line.slice(line.search(spec))),
    ...lines.filter(line=>/^\d+ failed\b|^✖/.test(line)).slice(-2),
  ].filter(Boolean);
  const summary = [...new Set(parts)].map(line=>sanitizeSummary(line,{maxChars:180})).join(' | ');
  return sanitizeSummary(summary || raw,{maxChars:1120});
}

function appendTail(current, chunk) {
  const next = current + chunk;
  return next.length > MAX_CAPTURE_CHARS ? next.slice(-MAX_CAPTURE_CHARS) : next;
}

async function pause(ms, signal) {
  if (signal?.aborted) return false;
  try {
    await sleep(ms, undefined, signal ? { signal } : {});
    return true;
  } catch {
    return false;
  }
}

function delayUnref(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function raceTimeout(promise, ms) {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(undefined), ms);
      timer.unref?.();
    }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
}

/** 仅作用于本次 spawn 的子进程树；Windows 用 taskkill /T，POSIX 用独立进程组。幂等。 */
function terminateChildTree(child, exitState) {
  if (!child || !Number.isInteger(child.pid) || child.pid <= 0) return;
  if (exitState?.done || exitState?.killing) return;
  if (exitState) exitState.killing = true;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore', timeout: 5_000 });
    } catch { /* ignore */ }
    try { if (child.exitCode === null && child.signalCode === null) child.kill(); } catch { /* ignore */ }
    return;
  }
  const pid = child.pid;
  try { process.kill(-pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* ignore */ } }
  const escalation = setTimeout(() => {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
    try { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); } catch { /* ignore */ }
  }, 3_000);
  escalation.unref?.();
}

function forceKillChildTree(child) {
  if (!child || !Number.isInteger(child.pid) || child.pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore', timeout: 5_000 });
    } catch { /* ignore */ }
    try { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); } catch { /* ignore */ }
    return;
  }
  try { process.kill(-child.pid, 'SIGKILL'); } catch { /* ignore */ }
  try { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); } catch { /* ignore */ }
}

function killChildTreeSync(child, exitState) {
  if (!child || !Number.isInteger(child.pid) || child.pid <= 0 || exitState?.done) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore', timeout: 5_000 });
    } catch { /* ignore */ }
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* ignore */ }
  }
}

async function stopChild(child, exitState, exitPromise) {
  if (!child || exitState?.done) return;
  const alive = child.exitCode === null && child.signalCode === null;
  if (alive) terminateChildTree(child, exitState);
  if (exitPromise) await Promise.race([exitPromise, delayUnref(alive ? 5_000 : 1_000)]);
  if (!exitState.done) {
    forceKillChildTree(child);
    if (exitPromise) await Promise.race([exitPromise, delayUnref(1_000)]);
  }
}

/**
 * 单元执行器：只按给定 offer 执行 accept → prepare → commandFor → spawn → started/renew → done，
 * 不做任何槽位数量或 CPU 预算决策。sharedLease 为真时在外层共享 CPU 组会话（withCpuGroup）内跑子进程，并在退出后清理 slot 检出。
 */
export function createUnitRunner({ config, baseUrl, postApi, leasePool, deps = {}, log = () => {}, toolchainPromise = null }) {
  const tcReady = toolchainPromise ?? (deps.toolchainPromise ?? null);
  const resolvedBaseUrl = baseUrl || parseBaseUrl(config.url);
  const pool = leasePool ?? createLeasePool();
  const timeoutEnv = isPlainObject(deps.timeoutEnv) ? deps.timeoutEnv : (() => {
    try {
      // 45/71 号统一技术等待倍率策略：只缩放等技术结果的上限，不改业务时钟、动画时长与断言阈值。
      return { ...timeoutPolicy({ env: process.env, machineId: config.machineId, localName: 'youfan-pc', policy: DEFAULT_SCHEDULER_POLICY, allowExplicitScale: true }).env };
    } catch { return {}; }
  })();
  const prepareImpl = deps.prepare ?? prepare;
  const commandForImpl = deps.commandFor ?? commandFor;
  const spawnImpl = deps.spawn ?? spawn;
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const collectEvidenceImpl = deps.collectFailureEvidence ?? collectFailureEvidence;
  const collectVisualEvidenceImpl = deps.collectVisualEvidence ?? collectVisualEvidence;
  let warmManagerInstance = null;
  const getWarmManager = () => warmManagerInstance ??= (deps.warmManager ?? createWarmServerManager({ config }));
  const sessionId = typeof deps.sessionId === 'string' && deps.sessionId ? deps.sessionId : randomUUID();
  const jobs = new Map();
  let localShuttingDown = false;
  const isShuttingDown = () => localShuttingDown || (typeof deps.isShuttingDown === 'function' ? Boolean(deps.isShuttingDown()) : false);
  // 复用与 Hub/看板同一套错误日志模块：本地写 JSONL（24h 保留）并自动经既有出站 HTTPS 上传 Hub；失败静默不影响测试。
  const errorLogger = deps.errorLogger ?? createErrorLogger({
    dir: config.dir,
    source: 'testagent',
    machineId: config.machineId,
    secrets: () => {
      const list = [config.token];
      for (const j of jobs.values()) if (j?.offer?.token) list.push(j.offer.token);
      return list;
    },
    upload: (entry) => {
      if (typeof fetchImpl !== 'function' || !config.token || isShuttingDown()) return Promise.resolve();
      return fetchImpl(`${resolvedBaseUrl}/v1/agent/error-log`, {
        method: 'POST',
        headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json', 'x-b3-traceid': entry.traceId },
        body: JSON.stringify({ entries: [entry] }),
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      }).catch(() => {});
    },
  });

  async function postConfirm(path, body, { timeoutMs, maxAttempts = 3, signal = null, backoffBase = 300 } = {}) {
    let lastDetail = 'failed';
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (signal?.aborted) return { ok: false, aborted: true, detail: 'aborted' };
      try {
        const data = await postApi(path, body, { timeoutMs, signal });
        if (data.ok === true) return { ok: true, body: data };
        const code = safeCode(data.code);
        return { ok: false, rejected: true, code, detail: `rejected${code ? ` ${code}` : ''}` };
      } catch (error) {
        if (signal?.aborted || error?.aborted) return { ok: false, aborted: true, detail: 'aborted' };
        const code = safeCode(error?.code);
        lastDetail = `${error instanceof Error ? error.message : 'request failed'}${code ? ` ${code}` : ''}`;
        if (error?.rejected || !error?.transient) return { ok: false, rejected: Boolean(error?.rejected), detail: lastDetail };
        if (attempt < maxAttempts && !(await pause(backoffBase * 2 ** (attempt - 1), signal))) {
          return { ok: false, aborted: true, detail: 'aborted' };
        }
      }
    }
    return { ok: false, retryExhausted: true, detail: lastDetail };
  }

  const renewIntervalMs = Number.isFinite(deps.renewIntervalMs) && deps.renewIntervalMs >= 1 ? deps.renewIntervalMs : RENEW_INTERVAL_MS;
  const renewRetryMs = Number.isFinite(deps.renewRetryMs) && deps.renewRetryMs >= 1 ? deps.renewRetryMs : RENEW_RETRY_FAST_MS;

  function startRenew(grant, job) {
    const cancel = new AbortController();
    let timer = null;
    let stopped = false;
    let inFlight = false;
    let failing = false;
    let failTimer = null;
    const clearFailure = () => {
      failing = false;
      if (failTimer) { clearTimeout(failTimer); failTimer = null; }
    };
    const noteFailure = () => {
      if (stopped || failing) return;
      failing = true;
      failTimer = setTimeout(() => {
        failTimer = null;
        if (!stopped) job.abort('lease-renewal-failed');
      }, RENEW_FAILURE_LIMIT_MS);
      failTimer.unref?.();
    };
    const tick = async () => {
      if (stopped || inFlight || job.aborted) return true;
      inFlight = true;
      try {
        const data = await postApi('/v1/agent/renew', {...grant,...(job.progress?{progress:job.progress}:{}),silentMs: job.lastOutput==null ? null : Math.floor(performance.now()-job.lastOutput)}, { timeoutMs: RENEW_TIMEOUT_MS, signal: cancel.signal });
        if (data.ok === true) {
          clearFailure();
          if (data.stop === 'timeout') job.abort('server-timeout');
          return true;
        }
        clearFailure();
        log(`unit ${safeUnit(grant.ledgerUnitId)} renew rejected`);
        job.abort('lease-rejected');
        return true;
      } catch (error) {
        if (stopped || job.aborted) return true;
        if (error?.rejected) {
          log(`unit ${safeUnit(grant.ledgerUnitId)} renew rejected`);
          job.abort('lease-rejected');
        } else {
          noteFailure();
        }
        return false; // 瞬时失败：下次 1s 快速重试，避免网络抖动时 5s+healthGate 间隔拖垮 60s 租约
      } finally {
        inFlight = false;
      }
    };
    const scheduleNext = (ms) => {
      if (stopped) return;
      timer = setTimeout(() => {
        timer = null;
        void tick().then((ok) => scheduleNext(ok === false ? renewRetryMs : renewIntervalMs), () => scheduleNext(renewRetryMs));
      }, ms);
      timer.unref?.();
    };
    scheduleNext(renewIntervalMs);
    return {
      stop() {
        if (stopped) return;
        stopped = true;
        if (timer) { clearTimeout(timer); timer = null; }
        clearFailure();
        cancel.abort();
      },
    };
  }

  function createJob(offer) {
    const controller = new AbortController();
    const job = {
      offer,
      controller,
      aborted: false,
      abortReason: null,
      child: null,
      exitState: null,
      exitPromise: null,
      renew: null,
      cleanupAbort: null,
      donePromise: null,
      abort(reason) {
        if (job.aborted) return;
        job.aborted = true;
        job.abortReason = reason || 'aborted';
        try { controller.abort(); } catch { /* ignore */ }
        if (job.child && job.exitState) terminateChildTree(job.child, job.exitState);
      },
    };
    job.donePromise = new Promise((resolve) => { job.resolveDone = resolve; });
    return job;
  }

  function sanitizeFailure(raw, offer) {
    const text = sanitizeSummary(typeof raw === 'string' ? raw : errorMessage(raw), {
      secrets: [config.token, offer.token],
      maxChars: MAX_ERROR_CHARS,
    });
    return text || 'failed';
  }

  function failureResult({ offer, code, durationStart, error, failureKind }) {
    return {
      code: Number.isInteger(code) && code !== 0 ? code : 1,
      durationMs: Math.max(0, Math.round(performance.now() - durationStart)),
      error: sanitizeFailure(error, offer),
      failureKind: failureKind === 'product' ? 'product' : 'infra',
    };
  }

  function successResult(durationStart) {
    return {
      code: 0,
      durationMs: Math.max(0, Math.round(performance.now() - durationStart)),
      error: null,
      failureKind: null,
    };
  }

  async function reportDone(grant, result) {
    const reply = await postConfirm('/v1/agent/done', { ...grant, result }, {
      timeoutMs: isShuttingDown() ? SHUTDOWN_DONE_TIMEOUT_MS : DONE_TIMEOUT_MS,
      maxAttempts: isShuttingDown() ? 2 : 6,
      signal: null,
      backoffBase: 300,
    });
    if (!reply.ok) log(`unit ${safeUnit(grant.ledgerUnitId)} done not confirmed (${reply.detail ?? 'failed'})`);
    return reply;
  }

  async function uploadFailureEvidence(offer, runDir) {
    let items = [];
    try {
      items = collectEvidenceImpl(runDir) ?? [];
    } catch (error) {
      log(`evidence collect failed for unit ${safeUnit(offer.ledgerUnitId)} (${errorMessage(error)})`);
      return;
    }
    if (!Array.isArray(items) || !items.length || typeof fetchImpl !== 'function') return;
    const deadline = Date.now() + EVIDENCE_UPLOAD_BUDGET_MS;
    for (const item of items) {
      if (isShuttingDown()) break;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      if (!item || typeof item.absPath !== 'string' || typeof item.name !== 'string') continue;
      try {
        const url = `${resolvedBaseUrl}/v1/agent/evidence?unit=${encodeURIComponent(offer.ledgerUnitId)}&name=${encodeURIComponent(item.name)}`;
        const response = await fetchImpl(url, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${config.token}`,
            'content-type': 'application/octet-stream',
          },
          body: readFileSync(item.absPath),
          redirect: 'error',
          signal: AbortSignal.timeout(Math.min(10_000, Math.max(500, remaining))),
        });
        if (response && response.ok === false) {
          log(`evidence upload rejected for unit ${safeUnit(offer.ledgerUnitId)} (status ${response.status ?? 'unknown'})`);
        }
      } catch (error) {
        log(`evidence upload failed for unit ${safeUnit(offer.ledgerUnitId)} (${errorMessage(error)})`);
      }
    }
  }

  /**
   * 成功动态视觉单元的产物恢复上传（仅 code===0 且 offer.visual 的分片触发，失败证据路径完全不变）：
   * - 从本单元独占的隔离 runDir（<workDir>/evidence/<runId>，dynamicRoot 在其中）只读 collectVisualEvidence 选出的文件；
   * - 经既有鉴权接口 /v1/agent/evidence?scope=visual 流式上传（大录像不整文件读进内存，Hub 复核 x-evidence-sha256）；
   * - 所有预期项上传完成后最后落 visual-evidence.json 索引（开始前先写 complete:false 的在途索引，防止旧 attempt 残留 complete:true）；
   *   任何本地缺失、类型/路径拒绝、超上限、上传失败或预算耗尽都会写入 missing 并令 complete=false。
   */
  async function uploadVisualEvidence(offer, ctx) {
    if (typeof fetchImpl !== 'function') return;
    const budgetMs = Number.isFinite(deps.visualEvidenceBudgetMs) && deps.visualEvidenceBudgetMs >= 50
      ? deps.visualEvidenceBudgetMs : VISUAL_EVIDENCE_UPLOAD_BUDGET_MS;
    const startedAt = Date.now();
    const indexReserveMs = Math.min(10_000, Math.max(500, Math.floor(budgetMs * 0.15)));
    const itemsDeadline = startedAt + budgetMs - indexReserveMs;
    const secrets = [config.token, offer.token];
    const shortErr = (e) => sanitizeSummary(errorMessage(e), { secrets, maxChars: 160 }) || 'error';

    const sendVisualPayload = async (payload, timeoutMs) => {
      const { name } = payload;
      if (!isAllowedVisualEvidenceName(name)) return { ok: false, error: 'name-not-allowed' };
      const url = `${resolvedBaseUrl}/v1/agent/evidence?unit=${encodeURIComponent(offer.ledgerUnitId)}&name=${encodeURIComponent(name)}&scope=visual`;
      let stream = null;
      try {
        const headers = {
          authorization: `Bearer ${config.token}`,
          'content-type': 'application/octet-stream',
        };
        const traceId = currentTraceId();
        if (traceId) headers['x-b3-traceid'] = traceId;
        let body;
        let duplex;
        if (Buffer.isBuffer(payload.buffer)) {
          body = payload.buffer;
          headers['content-length'] = String(body.length);
        } else {
          stream = createReadStream(payload.absPath);
          body = stream;
          duplex = 'half';
          headers['content-length'] = String(payload.size);
        }
        if (typeof payload.sha256 === 'string' && /^[0-9a-f]{64}$/.test(payload.sha256)) headers['x-evidence-sha256'] = payload.sha256;
        const options = {
          method: 'POST',
          headers,
          body,
          redirect: 'error',
          signal: AbortSignal.timeout(Math.min(60_000, Math.max(500, timeoutMs))),
        };
        if (duplex) options.duplex = duplex;
        const response = await fetchImpl(url, options);
        if (!response || response.ok !== true) return { ok: false, error: `http-${response?.status ?? 'unknown'}` };
        if (typeof response.json !== 'function') return { ok: false, error: 'invalid-response' };
        let data = null;
        try { data = await response.json(); } catch { return { ok: false, error: 'invalid-response-json' }; }
        if (!data || data.ok !== true) return { ok: false, error: 'rejected-response' };
        const remoteSize = typeof data.size === 'number' ? data.size : null;
        const remoteSha = typeof data.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(data.sha256) ? data.sha256.toLowerCase() : null;
        if (remoteSize === null || remoteSha === null) return { ok: false, error: 'unverified-response' };
        const expectedSize = Buffer.isBuffer(payload.buffer) ? payload.buffer.length : payload.size;
        if (remoteSize !== expectedSize) return { ok: false, error: 'size-mismatch-after-upload' };
        if (payload.sha256 && remoteSha !== payload.sha256.toLowerCase()) return { ok: false, error: 'sha256-mismatch-after-upload' };
        return { ok: true, size: remoteSize, sha256: remoteSha };
      } catch (error) {
        return { ok: false, error: shortErr(error) };
      } finally {
        if (stream) { try { stream.destroy(); } catch { /* ignore */ } }
      }
    };

    const runDirAbs = ctx?.runDir ? resolve(ctx.runDir) : null;
    const expectedRunId = typeof ctx?.expectedRunId === 'string' ? ctx.expectedRunId : '';
    const baseDirAbs = resolve(ctx?.baseDir || config.dir);
    const evidenceBase = resolve(baseDirAbs, 'evidence');
    const relRun = runDirAbs ? relative(evidenceBase, runDirAbs) : '';
    const dynamicRootAbs = ctx?.dynamicRoot ? resolve(ctx.dynamicRoot) : (runDirAbs ? resolve(runDirAbs, 'dynamic-root') : null);
    const relDyn = dynamicRootAbs && runDirAbs ? relative(runDirAbs, dynamicRootAbs) : '';
    const trustedRunDir = Boolean(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(expectedRunId)
      && relRun === expectedRunId
      && runDirAbs === join(evidenceBase, expectedRunId)
      && relDyn.length > 0 && relDyn !== '..' && !relDyn.startsWith('..' + sep) && !isAbsolute(relDyn)
    );

    const writeIndex = async (index, timeoutMs) => {
      const buf = Buffer.from(JSON.stringify(index), 'utf8');
      return sendVisualPayload({ name: VISUAL_EVIDENCE_INDEX_NAME, buffer: buf, size: buf.length }, timeoutMs);
    };

    if (!trustedRunDir) {
      await writeIndex({
        version: 1,
        kind: VISUAL_EVIDENCE_INDEX_KIND,
        unit: offer.ledgerUnitId,
        attempt: offer.attempt,
        runId: expectedRunId || null,
        status: 'incomplete',
        complete: false,
        reviewStatus: null,
        manifest: null,
        manifestSha256: null,
        expectedCount: 0,
        uploadedCount: 0,
        expectedBytes: 0,
        uploadedBytes: 0,
        localMissingCount: 0,
        files: [],
        missing: [{ name: 'manifest.json', path: 'manifest.json', reason: 'untrusted-run-directory' }],
        problems: ['visual runDir is not the isolated trusted run directory of this unit'],
      }, Math.min(15_000, budgetMs)).catch(() => {});
      return;
    }

    // 先落 in-progress 索引：避免同一 unitId 上旧 attempt 残留的 complete:true 在新上传中途误导客户端
    await writeIndex({
      version: 1,
      kind: VISUAL_EVIDENCE_INDEX_KIND,
      unit: offer.ledgerUnitId,
      attempt: offer.attempt,
      runId: expectedRunId,
      status: 'in-progress',
      complete: false,
      reviewStatus: null,
      manifest: 'manifest.json',
      manifestSha256: null,
      expectedCount: 0,
      uploadedCount: 0,
      expectedBytes: 0,
      uploadedBytes: 0,
      localMissingCount: 0,
      files: [],
      missing: [{ name: null, path: '', reason: 'upload-in-progress' }],
      problems: [],
    }, Math.min(10_000, Math.max(500, Math.floor(budgetMs / 4)))).catch(() => {});

    const shardCaseHashes = offer.visual?.plan?.runners?.[offer.file]?.shards?.[offer.visual?.index];
    let collected = null;
    try {
      collected = await collectVisualEvidenceImpl(runDirAbs, {
        specFile: offer.file,
        dynamicRoot: dynamicRootAbs,
        expectedRunId,
        ...(Array.isArray(shardCaseHashes) ? { expectedCaseHashes: shardCaseHashes.filter((h) => typeof h === 'string') } : {}),
      });
    } catch (error) {
      log(`visual evidence collect failed for unit ${safeUnit(offer.ledgerUnitId)} (${shortErr(error)})`);
      collected = null;
    }

    const records = [];
    let collectedMissing = [];
    let collectedMissingTotal = 0;
    let collectedProblems = [];
    let collectorOk = false;
    let collectedRunId = expectedRunId;
    let reviewStatus = null;
    let manifestRel = null;

    if (collected && typeof collected === 'object' && Array.isArray(collected.items)) {
      collectorOk = collected.ok === true;
      collectedMissingTotal = Number.isSafeInteger(collected.missingTotal) ? collected.missingTotal : (Array.isArray(collected.missing) ? collected.missing.length : 0);
      collectedMissing = (Array.isArray(collected.missing) ? collected.missing : []).slice(0, 2_500).map((m) => ({
        name: m && typeof m.name === 'string' && isAllowedVisualEvidenceName(m.name) ? m.name : null,
        path: sanitizeSummary(String(m?.path ?? ''), { secrets, maxChars: 220 }),
        reason: sanitizeSummary(String(m?.reason ?? 'missing'), { secrets, maxChars: 120 }) || 'missing',
      }));
      collectedProblems = (Array.isArray(collected.problems) ? collected.problems : []).slice(0, 100)
        .map((p) => sanitizeSummary(String(p ?? ''), { secrets, maxChars: 240 }))
        .filter(Boolean);
      collectedRunId = typeof collected.runId === 'string' && collected.runId ? collected.runId : expectedRunId;
      reviewStatus = typeof collected.reviewStatus === 'string' ? collected.reviewStatus : null;
      manifestRel = typeof collected.manifestRel === 'string' ? collected.manifestRel : null;
    } else {
      collectedProblems.push('visual evidence collector failed or returned invalid result');
      collectedMissing.push({ name: 'manifest.json', path: 'manifest.json', reason: 'collector-failed' });
      collectedMissingTotal = Math.max(1, collectedMissingTotal);
    }

    const items = collected && Array.isArray(collected.items) ? collected.items.slice(0, VISUAL_UPLOAD_HARD_MAX_ITEMS) : [];
    if (collected && Array.isArray(collected.items) && collected.items.length > items.length) {
      collectedProblems.push(`visual collector items exceeded hard bound ${VISUAL_UPLOAD_HARD_MAX_ITEMS}`);
    }
    let budgetExhausted = false;
    let uploadCursor = 0;

    const uploadOne = async (index) => {
      const item = items[index];
      const name = item && typeof item.name === 'string' ? item.name : '';
      const validShape = item && typeof item.absPath === 'string' && isAllowedVisualEvidenceName(name)
        && Number.isSafeInteger(item.size) && item.size >= 0;
      if (!validShape) {
        const cleanName = isAllowedVisualEvidenceName(name) ? name : null;
        records[index] = { name: cleanName, size: 0, sha256: null, kind: 'report', uploaded: false, error: 'invalid-collected-item' };
        return;
      }
      if (budgetExhausted) {
        records[index] = { name, size: item.size, sha256: item.sha256 ?? null, kind: item.kind ?? 'report', uploaded: false, error: isShuttingDown() ? 'agent-shutting-down' : 'upload-budget-exhausted' };
        return;
      }
      const res = await sendVisualPayload(
        { name, absPath: item.absPath, size: item.size, sha256: item.sha256 ?? null },
        Math.max(500, itemsDeadline - Date.now()),
      );
      if (res.ok) {
        records[index] = { name, size: item.size, sha256: res.sha256, kind: item.kind ?? 'report', uploaded: true };
      } else {
        records[index] = { name, size: item.size, sha256: item.sha256 ?? null, kind: item.kind ?? 'report', uploaded: false, error: res.error };
      }
    };

    async function uploadWorker() {
      while (uploadCursor < items.length) {
        if (isShuttingDown() || Date.now() >= itemsDeadline) budgetExhausted = true;
        const index = uploadCursor++;
        await uploadOne(index);
      }
    }
    await Promise.all(Array.from({ length: Math.min(VISUAL_UPLOAD_CONCURRENCY, items.length) }, () => uploadWorker()));
    records.length = items.length;
    const uploadedCount = records.reduce((n, r) => n + (r && r.uploaded ? 1 : 0), 0);
    const uploadedBytes = records.reduce((n, r) => n + (r && r.uploaded ? (r.size || 0) : 0), 0);

    const missing = [...collectedMissing];
    for (const r of records) {
      if (r.uploaded) continue;
      if (missing.length < 3_000) missing.push({ name: r.name, path: r.name ?? '', reason: r.error || 'upload-failed' });
      else if (missing.length === 3_000) missing.push({ name: null, path: '', reason: 'additional unuploaded items omitted' });
    }
    const expectedCount = records.length;
    const failedUploadCount = records.length - uploadedCount;
    const complete = Boolean(
      collectorOk
      && expectedCount > 0
      && failedUploadCount === 0
      && collectedMissingTotal === 0
      && collectedProblems.length === 0
      && !budgetExhausted
    );
    const manifestEntry = records.find((r) => r.uploaded && (r.name === manifestRel || r.name === 'manifest.json'));

    const finalIndex = {
      version: 1,
      kind: VISUAL_EVIDENCE_INDEX_KIND,
      unit: offer.ledgerUnitId,
      attempt: offer.attempt,
      runId: collectedRunId,
      status: complete ? 'finished' : 'incomplete',
      complete,
      reviewStatus,
      manifest: manifestEntry ? manifestEntry.name : (manifestRel || 'manifest.json'),
      manifestSha256: manifestEntry ? manifestEntry.sha256 : null,
      expectedCount,
      uploadedCount,
      expectedBytes: records.reduce((sum, r) => sum + r.size, 0),
      uploadedBytes,
      localMissingCount: collectedMissingTotal,
      files: records,
      missing: complete ? [] : (missing.length ? missing : [{ name: null, path: '', reason: 'incomplete-for-unclassified-reason' }]),
      problems: collectedProblems,
    };
    // 最后发布终态索引（覆盖此前的 in-progress 索引）；即使失败也不影响随后的 done 上报
    await writeIndex(finalIndex, Math.min(20_000, budgetMs)).catch((e) => {
      log(`visual evidence index upload failed for unit ${safeUnit(offer.ledgerUnitId)} (${shortErr(e)})`);
    });
  }

  async function uploadCaseDetail(offer, payload, caseReportDir) {
    if (!caseReportDir || isShuttingDown() || typeof fetchImpl !== 'function') return null;
    const secrets = [config.token, offer.token];
    let built;
    try {
      const rawPath = join(caseReportDir, CASE_RAW_DETAIL_FILE);
      const st = statSync(rawPath);
      if (!st.isFile() || st.size > MAX_RAW_DETAIL_BYTES) return { error: 'raw-case-detail-missing-or-oversize' };
      const raw = JSON.parse(readFileSync(rawPath, 'utf8'));
      raw.code = payload.code;
      built = finalizeCaseDetail({
        raw, unitId: offer.ledgerUnitId, sha: offer.sha, secrets,
      });
    } catch (error) {
      return { error: sanitizeSummary(errorMessage(error), { secrets, maxChars: 160 }) || 'detail-build-failed' };
    }
    if (!built.ok) return { error: built.reason || 'detail-build-failed' };
    try {
      const url = `${resolvedBaseUrl}/v1/agent/evidence?unit=${encodeURIComponent(offer.ledgerUnitId)}&name=${encodeURIComponent(CASE_DETAIL_FILE)}`;
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${config.token}`,
          'content-type': 'application/json',
          'x-evidence-sha256': built.sha256,
        },
        body: built.buf,
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
      if (!response || response.ok !== true) return { error: `http-${response?.status ?? 'unknown'}` };
      return { summary: built.summary, meta: { name: CASE_DETAIL_FILE, size: built.size, sha256: built.sha256 } };
    } catch (error) {
      return { error: sanitizeSummary(errorMessage(error), { secrets, maxChars: 160 }) || 'detail-upload-failed' };
    }
  }

  async function runOffer(offer) {
    const job = createJob(offer);
    job.workDirAtStart = config.dir; // 任务全程使用启动时的工作目录；在跑期间工作目录设置变更不影响本任务收尾路径
    jobs.set(offer.ledgerUnitId, job);
    const slotKey = (offer.sharedLease && !offer.warmServer) ? String(offer.ledgerUnitId).slice(0, 16) : undefined;
    const grant = {
      sessionId,
      ledgerUnitId: offer.ledgerUnitId,
      epoch: offer.epoch,
      attempt: offer.attempt,
      token: offer.token,
    };
    let durationStart = 0;
    let capture = null;
    let runDir = null;
    let visualDynamicRoot = null;
    let visualRunId = null;
    let releaseWarmServer = null;
    let caseReportDir = null;
    try {
      const accepted = await postConfirm('/v1/agent/accept', grant, {
        timeoutMs: ACCEPT_TIMEOUT_MS, maxAttempts: 3, signal: job.controller.signal, backoffBase: 300,
      });
      if (!accepted.ok) {
        if (!accepted.aborted) log(`unit ${safeUnit(offer.ledgerUnitId)} accept not confirmed (${accepted.detail ?? 'failed'})`);
        return;
      }
      durationStart = performance.now();
      job.renew = startRenew(grant, job);
      log(`unit ${safeUnit(offer.ledgerUnitId)} accepted`);

      const finish = async (built) => {
        let payload = built;
        // 成功与失败都带脱敏 outputTail（有界 10k 字符，validateJsonTree maxString=32768 内）
        if (capture) {
          const outputTail = sanitizeLogTail(`${capture.stderr}\n${capture.stdout}`, {
            secrets: [config.token, offer.token], maxChars: 10_000,
          });
          if (outputTail) payload = { ...payload, outputTail };
        }
        if (!isShuttingDown()) {
          const detailRes = await uploadCaseDetail(offer, payload, caseReportDir);
          if (detailRes?.meta && detailRes.summary) {
            const s = detailRes.summary;
            payload = {
              ...payload,
              detail: detailRes.meta,
              caseSummary: { total: s.total, passed: s.passed, failed: s.failed, skipped: s.skipped },
              unexpectedSkips: s.unexpectedSkips,
              ...(s.total > 0 ? {
                progress: {
                  total: s.total, passed: s.passed, failed: s.failed, skipped: s.skipped,
                  ...(job.progress?.caseDurations ? { caseDurations: job.progress.caseDurations } : {}),
                },
              } : {}),
            };
          } else if (detailRes?.error) {
            payload = { ...payload, detailError: detailRes.error };
          }
        }
        if (payload.code !== 0 && runDir && !isShuttingDown()) {
          await uploadFailureEvidence(offer, runDir);
        }
        // 视觉媒体产物体量大：只在发布门禁/调用方显式声明 retainVisualEvidence 时上传（成功与失败都传），日常批次零额外上传开销
        if (runDir && offer.visual && offer.kind === 'game-e2e' && offer.retainVisualEvidence === true && !isShuttingDown()) {
          try {
            await uploadVisualEvidence(offer, {
              runDir,
              baseDir: job.workDirAtStart || config.dir,
              dynamicRoot: visualDynamicRoot,
              expectedRunId: visualRunId,
            });
          } catch (error) {
            log(`visual evidence upload error for unit ${safeUnit(offer.ledgerUnitId)} (${errorMessage(error)})`);
          }
        }
        log(`unit ${safeUnit(offer.ledgerUnitId)} finished code=${payload.code} kind=${payload.failureKind ?? 'ok'}`);
        await reportDone(grant, job.progress ? { ...payload, progress: { ...job.progress, ...(payload.progress ?? {}) } } : payload);
      };

      const runBody = async (leaseEnv) => {
        const terminatedResult = (code = 1) => failureResult({
          offer,
          code: Number.isInteger(code) && code !== 0 ? code : 1,
          durationStart,
          error: `terminated: ${job.abortReason ?? 'aborted'}`,
          failureKind: 'infra',
        });

        if (job.aborted) return terminatedResult();
        let cwd;
        try {
          let audioTreeDir = null;
          if (offer.repo === 'xiaowang' && config.sharedAudio !== false) {
            try {
              const sharedImpl = deps.ensureSharedAudio ?? ensureSharedAudio;
              const shared = await sharedImpl({ config, repo: offer.repo, sha: offer.sha, signal: job.controller.signal });
              if (shared && typeof shared.treeDir === 'string' && shared.treeDir && shared.count > 0) audioTreeDir = shared.treeDir;
            } catch (error) {
              if (job.aborted) return terminatedResult();
              log(`shared audio sync fallback for unit ${safeUnit(offer.ledgerUnitId)}: ${errorMessage(error)}`);
            }
          }
          // 统一工具链安装/激活完成后再跑 git prepare（单飞缓存，就绪后零开销；失败回退本机 PATH 不阻塞测试）
          if (tcReady) { try { await tcReady; } catch { /* fallback local PATH */ } }
          cwd = await prepareImpl({ config: { ...config, dir: job.workDirAtStart || config.dir }, offer, signal: job.controller.signal, slotKey, ...(audioTreeDir ? { audioTreeDir } : {}) });
        } catch (error) {
          if (!job.aborted) errorLogger.record({ error, stage: 'prepare', unitId: offer.ledgerUnitId, code: error?.code });
          const raw = job.aborted ? `terminated: ${job.abortReason}` : `prepare failed: ${errorMessage(error)}`;
          return failureResult({ offer, code: 1, durationStart, error: raw, failureKind: 'infra' });
        }
        if (job.aborted) return terminatedResult();
        if (typeof cwd !== 'string' || !cwd || cwd.length > 4096 || hasControl(cwd)) {
          return failureResult({ offer, code: 1, durationStart, error: 'prepare returned invalid working directory', failureKind: 'infra' });
        }
        job.checkoutDir = cwd; // 供 Hub 下发的数据保留清理避开在跑检出

        let command;
        try {
          command = await commandForImpl({ config: { ...config, dir: job.workDirAtStart || config.dir }, offer, cwd });
        } catch (error) {
          if (!job.aborted) errorLogger.record({ error, stage: 'command-prepare', unitId: offer.ledgerUnitId });
          const raw = job.aborted ? `terminated: ${job.abortReason}` : `command failed: ${errorMessage(error)}`;
          return failureResult({ offer, code: 1, durationStart, error: raw, failureKind: 'infra' });
        }
        if (job.aborted) return terminatedResult();
        if (!isPlainObject(command)
          || typeof command.exe !== 'string' || !command.exe || command.exe.length > 4096 || command.exe.includes('\0')
          || !Array.isArray(command.args) || command.args.length > 10_000
          || !command.args.every((arg) => typeof arg === 'string' && arg.length <= 32_768 && !arg.includes('\0'))) {
          return failureResult({ offer, code: 1, durationStart, error: 'commandFor returned an invalid command', failureKind: 'infra' });
        }

        let reader = null;
        let unitEnv = {};
        try {
          if (offer.kind === 'game-e2e') {
            reader = progressReader(offer.files ?? [offer.file]);
            if (offer.visual) {
              unitEnv = visualEnvironment(job.workDirAtStart || config.dir, offer);
              runDir = unitEnv.E2E_ARTIFACTS_DIR ? dirname(unitEnv.E2E_ARTIFACTS_DIR) : null;
              visualDynamicRoot = unitEnv.E2E_DYNAMIC_VISUAL_ROOT ? resolve(unitEnv.E2E_DYNAMIC_VISUAL_ROOT) : null;
              visualRunId = typeof unitEnv.E2E_RUN_ID === 'string' ? unitEnv.E2E_RUN_ID : null;
            } else {
              const runId = randomUUID();
              runDir = resolve(job.workDirAtStart || config.dir, 'evidence', runId);
              mkdirSync(runDir, { recursive: true });
              unitEnv = batchEnvOverrides({ runDir, owner: runId, runId });
            }
            unitEnv = { ...unitEnv, ...timeoutEnv, XW_CI_SHARED_AUDIO: offer.repo === 'xiaowang' ? '1' : '' };
            if (offer.warmServer) {
              try {
                const srv = await getWarmManager().ensure({
                  checkoutDir: cwd,
                  sha: offer.sha,
                  clock: '10:30',
                  signal: job.controller.signal,
                  leaseEnv,
                });
                if (srv.fallback) {
                  // 仅当池槽全被占用（超过 maxServers 池阈值）或池被显式关闭时，才允许本地自起 server 兜底。
                  log(`warm server pool fallback (${srv.reason}, active=${srv.activeServers}/${srv.maxServers}); using local server`);
                  unitEnv = { ...unitEnv, E2E_EXTERNAL_BASE_URL: '', XW_TESTHUB_SKIP_BUILD: '' };
                } else {
                  releaseWarmServer = srv.release;
                  unitEnv = { ...unitEnv, E2E_EXTERNAL_BASE_URL: srv.baseURL, XW_TESTHUB_SKIP_BUILD: '1' };
                  log(`warm server ${srv.slotName} ready at ${srv.baseURL} (reused=${srv.reused})`);
                }
              } catch (error) {
                return failureResult({ offer, code: 1, durationStart, error: `warm server ensure failed: ${errorMessage(error)}`, failureKind: 'infra' });
              }
            }
          }
        } catch (error) {
          runDir = null;
          visualDynamicRoot = null;
          visualRunId = null;
          return failureResult({ offer, code: 1, durationStart, error: `environment failed: ${errorMessage(error)}`, failureKind: 'infra' });
        }

        // 临时文件统一放系统临时目录下的 testhub 子目录（丢了不影响），不散落系统 tmp 根目录、不占工作目录
        if (runDir) job.runDir = runDir;
        const agentTmpDir = testhubTempRoot(process.env);
        mkdirSync(agentTmpDir, { recursive: true });
        unitEnv.TMP = agentTmpDir;
        unitEnv.TEMP = agentTmpDir;
        unitEnv.TMPDIR = agentTmpDir;
        unitEnv.E2E_SCRATCH_ROOT = agentTmpDir;
        try {
          caseReportDir = mkdtempSync(join(agentTmpDir, 'xw-cases-'));
          unitEnv.XW_CASE_REPORT_DIR = caseReportDir;
        } catch {
          caseReportDir = null;
        }

        let child;
        try {
          child = spawnImpl(command.exe, command.args, {
            cwd,
            env: toolchainEnv({
              ...process.env,
              ...leaseEnv,
              ...unitEnv,
              ...(reader ? { PW_TEST_REPORTER: fileURLToPath(new URL('./progress.mjs', import.meta.url)) } : {}),
            }),
            shell: false,
            windowsHide: true,
            detached: process.platform !== 'win32',
            stdio: ['ignore', 'pipe', 'pipe'],
          });
        } catch (error) {
          return failureResult({ offer, code: 1, durationStart, error: `spawn failed: ${errorMessage(error)}`, failureKind: 'infra' });
        }

        job.lastOutput = performance.now();
        capture = { stdout: '', stderr: '' };
        const exitState = { done: false, killing: false };
        let spawnedOk = false;
        const exitPromise = new Promise((resolveExit) => {
          const settle = (info) => {
            if (exitState.done) return;
            exitState.done = true;
            resolveExit(info);
          };
          child.once('error', (error) => { if (!spawnedOk) settle({ error }); });
          child.once('close', (code, signal) => settle({ code, signal }));
        });
        if (child.stdout) {
          child.stdout.setEncoding('utf8');
          child.stdout.on('data', (chunk) => {
            job.lastOutput = performance.now();
            if (reader) job.progress = reader(chunk) ?? job.progress;
            capture.stdout = appendTail(capture.stdout, chunk);
          });
        }
        if (child.stderr) {
          child.stderr.setEncoding('utf8');
          child.stderr.on('data', (chunk) => { job.lastOutput = performance.now(); capture.stderr = appendTail(capture.stderr, chunk); });
        }
        job.child = child;
        job.exitState = exitState;
        job.exitPromise = exitPromise;
        const onAbort = () => terminateChildTree(child, exitState);
        job.controller.signal.addEventListener('abort', onAbort, { once: true });
        job.cleanupAbort = () => job.controller.signal.removeEventListener('abort', onAbort);
        if (job.controller.signal.aborted) terminateChildTree(child, exitState);

        const spawned = await new Promise((resolveSpawn) => {
          let settled = false;
          child.once('spawn', () => {
            spawnedOk = true;
            if (!settled) { settled = true; resolveSpawn({ ok: true }); }
          });
          child.once('error', (error) => { if (!settled) { settled = true; resolveSpawn({ ok: false, error }); } });
        });
        if (!spawned.ok) {
          job.child = null;
          return failureResult({ offer, code: 1, durationStart, error: `spawn failed: ${errorMessage(spawned.error)}`, failureKind: 'infra' });
        }
        if (job.aborted) {
          await stopChild(child, exitState, exitPromise);
          return terminatedResult();
        }

        const started = await postConfirm('/v1/agent/started', { ...grant, pid: child.pid }, {
          timeoutMs: STARTED_TIMEOUT_MS, maxAttempts: 3, signal: job.controller.signal, backoffBase: 300,
        });
        if (!started.ok) {
          await stopChild(child, exitState, exitPromise);
          const raw = job.aborted || started.aborted
            ? `terminated: ${job.abortReason ?? 'aborted'}`
            : `started not confirmed: ${started.detail ?? 'failed'}`;
          return failureResult({ offer, code: 1, durationStart, error: raw, failureKind: 'infra' });
        }

        const exitInfo = await exitPromise;
        if (job.aborted) {
          const code = Number.isInteger(exitInfo.code) && exitInfo.code !== 0 ? exitInfo.code : 1;
          return terminatedResult(code);
        }
        if (exitInfo.error) {
          await stopChild(child, exitState, exitPromise);
          return failureResult({ offer, code: 1, durationStart, error: `process error: ${errorMessage(exitInfo.error)}`, failureKind: 'infra' });
        }
        if (exitInfo.signal) {
          const signalName = safeCode(exitInfo.signal) ?? 'unknown';
          return failureResult({ offer, code: 1, durationStart, error: `terminated by signal ${signalName}`, failureKind: 'infra' });
        }
        if (exitInfo.code === 0) return successResult(durationStart);
        const code = Number.isInteger(exitInfo.code) ? exitInfo.code : 1;
        const output = failureDetail(capture);
        const raw = output ? `exit ${code}: ${output}` : `exited with code ${code}`;
        errorLogger.record({ stage: 'test-failed', unitId: offer.ledgerUnitId, message: raw, code });
        return failureResult({ offer, code, durationStart, error: raw, failureKind: 'product' });
      };

      let built;
      try {
        if (offer.sharedLease) {
          built = await pool.run((leaseEnv) => runBody(leaseEnv ?? {}), {
            hardCapPercent: offer.cpuHardCapPercent,
            signal: job.controller.signal,
          });
        } else {
          built = await runBody({});
        }
      } catch (error) {
        const prefix = offer.sharedLease ? 'shared lease failed: ' : 'unit execution failed: ';
        built = failureResult({ offer, code: 1, durationStart, error: prefix + errorMessage(error), failureKind: 'infra' });
      }
      if (!isPlainObject(built)) {
        built = failureResult({ offer, code: 1, durationStart, error: 'unit runner returned invalid result', failureKind: 'infra' });
      }
      await finish(built);
    } finally {
      try { job.cleanupAbort?.(); } catch { /* ignore */ }
      try { job.renew?.stop(); } catch { /* ignore */ }
      if (job.child && job.exitState && !job.exitState.done) {
        try { await stopChild(job.child, job.exitState, job.exitPromise); } catch { /* ignore */ }
      }
      jobs.delete(offer.ledgerUnitId);
      if (caseReportDir) { try { rmSync(caseReportDir, { recursive: true, force: true }); } catch { /* ignore */ } caseReportDir = null; }
      try { releaseWarmServer?.(); } catch { /* ignore */ }
      releaseWarmServer = null;
      try { job.resolveDone?.(); } catch { /* ignore */ }
      if (slotKey) {
        try {
          cleanupSlotCheckout({ dir: job.workDirAtStart || config.dir, repo: offer.repo, sha: offer.sha, slotKey });
        } catch (error) {
          log(`slot cleanup failed for unit ${safeUnit(offer.ledgerUnitId)} (${errorMessage(error)})`);
        }
      }
    }
  }

  async function stopAll({ force = false } = {}) {
    localShuttingDown = true;
    const list = [...jobs.values()];
    for (const job of list) {
      try { job.abort('shutdown'); } catch { /* ignore */ }
      if (force) {
        try { forceKillChildTree(job.child); } catch { /* ignore */ }
      }
    }
    await Promise.allSettled(list.map((job) => job.donePromise));
  }

  async function runOfferWithTrace(offer) {
    // 每次 runOffer（同一 attempt 的 accept/started/renew/done 及重试）共用一个新 TraceId，并发 offer 经 ALS 隔离
    return runWithTrace(newTraceId(), async () => {
      try {
        return await runOffer(offer);
      } catch (error) {
        errorLogger.record({ error, stage: 'offer-unhandled', unitId: offer?.ledgerUnitId });
        log('unit execution error (' + errorMessage(error) + ')');
        throw error;
      }
    });
  }

  return {
    runOffer: runOfferWithTrace, jobs, errorLogger, stopAll, isShuttingDown,
    protectedPaths() {
      try { return warmManagerInstance && typeof warmManagerInstance.protectedPaths === 'function' ? warmManagerInstance.protectedPaths() : []; }
      catch { return []; }
    },
    async closeWarmServers() {
    if (!warmManagerInstance) return;
    const m = warmManagerInstance;
    warmManagerInstance = null;
    await m.closeAll();
  } };
}

export async function runAgent(config,elevated,deps = {}) {
  const initialWorkDirAtBoot = config.dir; // 启动时原始工作目录：切换工作目录后旧目录仍一并清理
  const baseUrl = parseBaseUrl(config.url);
  const repoMap = new Map(Object.entries(config.repos));
  const sessionId = randomUUID();
  const cpuCount = Math.max(1, Number(availableParallelism()) || 1);
  const cpuModel = (() => {
    try {
      const list = cpus();
      const raw = list && list[0] && typeof list[0].model === 'string' ? list[0].model : '';
      return raw.split('').filter((ch) => ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) !== 127).join('').replace(/\s+/g, ' ').trim().slice(0, 160);
    } catch { return ''; }
  })();
  const shutdownController = new AbortController();
  const healthAbort = new AbortController();
  const diskRoot = parse(resolve(config.dir)).root;
  // 软分派时长窗口（ms）：到期后不再领新任务，跑完手头任务干净退出（不硬杀在跑测试）
  const scheduleWindowMs = Number.isFinite(deps.scheduleWindowMs) && deps.scheduleWindowMs > 0 ? deps.scheduleWindowMs : null;
  let windowStartedAtMs = Date.now();
  // GPU 型号只在启动时探测一次并缓存，避免每 3 秒心跳拉起 PowerShell/lspci
  let gpuInfoCache = null;
  const gpuReady = Promise.resolve()
    .then(() => (typeof deps.detectGpu === 'function' ? deps.detectGpu() : detectGpuInfo()))
    .then((g) => { if (g && typeof g.model === 'string' && g.model) gpuInfoCache = g; return gpuInfoCache; })
    .catch(() => null);

  // 摄像头硬件（物理/虚拟/无、交互会话标记）低频缓存：启动立即探测一次，之后每 60s 后台异步刷新，不阻塞心跳
  let cameraInfoCache = null;
  let cameraRefreshPromise = null;
  let lastCameraRefreshAtMs = 0;
  const CAMERA_REFRESH_INTERVAL_MS = 60_000;
  const refreshCameraInfo = (force = false) => {
    if (cameraRefreshPromise) return cameraRefreshPromise;
    if (!force && cameraInfoCache && Date.now() - lastCameraRefreshAtMs < CAMERA_REFRESH_INTERVAL_MS) return Promise.resolve(cameraInfoCache);
    lastCameraRefreshAtMs = Date.now();
    cameraRefreshPromise = Promise.resolve()
      .then(() => (typeof deps.detectCamera === 'function' ? deps.detectCamera() : detectCameraInfo()))
      .then((c) => { if (c && typeof c.model === 'string' && c.model) cameraInfoCache = c; return cameraInfoCache; })
      .catch(() => cameraInfoCache)
      .finally(() => { cameraRefreshPromise = null; });
    return cameraRefreshPromise;
  };
  const cameraFirstReady = refreshCameraInfo(true);

  let runner = null;
  let shuttingDown = false;
  let fatal = false;
  let shutdownGuard = null;
  let healthTimer = null;
  let healthInFlight = false;
  let healthStopped = false;
  let prevCpu = safeCpuSnapshot();
  let lastInvalidOfferLogAt = 0;
  const linkState = { pull: true, health: true };

  const pool = deps.leasePool ?? createLeasePool();
  const secrets = () => {
    const list = [config.token];
    if (runner) {
      for (const job of runner.jobs.values()) {
        if (job?.offer?.token) list.push(job.offer.token);
      }
    }
    return list;
  };
  const log = (message) => writeLog(message, secrets());

  function noteLink(channel, ok, detail = 'error') {
    const was = linkState[channel];
    linkState[channel] = ok;
    if (!ok && was) {
      log(`${channel} link unavailable (${sanitizeSummary(detail, { secrets: secrets(), maxChars: 120 })})`);
      runner?.errorLogger?.record({ stage: `link:${channel}`, message: sanitizeSummary(detail, { secrets: secrets(), maxChars: 200 }), traceId: currentTraceId() });
    } else if (ok && !was) log(`${channel} link restored`);
  }

  const rpc = deps.rpc ?? createSocket({ baseUrl, token:config.token });
  let lastHealthBody = null;
  let linkEpoch = 0;
  let confirmedHealthEpoch = 0;
  let healthGatePromise = null;
  const postApi = deps.postApi ?? (async (path, body, options) => {
    const op = opForApiPath(path);
    if (!op) throw Object.assign(new Error('unsupported agent operation'), { code: 'INVALID_REQUEST', status: 400, rejected: true });
    // renew/done 自含 sessionId/token/epoch 由 Hub 独立校验，绝不排在 healthGate（2.5s 超时且失败不更新 confirmedHealthEpoch）后面，防抖动时续租被拖死
    if (op !== 'health' && op !== 'renew' && op !== 'done' && linkEpoch !== confirmedHealthEpoch && lastHealthBody) {
      // 连接断开后先补发最近一次真实 health 样本确认会话，再放行 pull/renew 等业务；不伪造零值、不重置租约计时
      if (!healthGatePromise) {
        // 重连补发的 health 用独立新 ID，绝不继承正在执行单元的 traceId
        healthGatePromise = runWithTrace(newTraceId(), () => rpc.call('health', lastHealthBody, { timeoutMs: HEALTH_TIMEOUT_MS, signal: options?.signal }))
          .then((r) => { if (r && r.ok !== false) confirmedHealthEpoch = linkEpoch; return r; })
          .catch(() => null)
          .finally(() => { healthGatePromise = null; });
      }
      await healthGatePromise;
    }
    try {
      const r = await rpc.call(op, body, options);
      if (op === 'health') confirmedHealthEpoch = linkEpoch;
      return r;
    } catch (error) {
      if (error && error.code !== 'ABORTED' && (error.code === 'DISCONNECTED' || error.code === 'NETWORK' || error.code === 'CLOSED')) linkEpoch += 1;
      throw error;
    }
  });

  let diskSampleCache = null;
  let diskSampleAtMs = 0;
  // 上一次 health 往返耗时（ms）作为下一次心跳的采样上报，Hub 取最近多次平均后供看板展示
  let lastHealthLatencyMs = null;
  function sampleCpu() {
    const current = safeCpuSnapshot();
    const pct = cpuPercentBetween(prevCpu, current);
    prevCpu = current;
    return pct;
  }

  // 自更新状态机：idle → preparing（后台下载校验解包，照常跑测试）→ ready/draining（停止 pull 软排空）→ 交帮手换文件重启
  const localAgentVersion = deps.localAgentVersion !== undefined ? deps.localAgentVersion : readLocalAgentVersion();
  const suDeps = isPlainObject(deps.selfUpdate) ? deps.selfUpdate : {};
  const appRootForUpdate = deps.selfUpdateAppRoot !== undefined ? deps.selfUpdateAppRoot : resolveInstalledAppRoot();
  const isMainAgentEntry = isMainModuleEntry(import.meta.url);
  const selfUpdate = {
    enabled: suDeps.enabled === true || (suDeps.enabled !== false && isMainAgentEntry && appRootForUpdate !== null && Boolean(config.dir)),
    phase: 'idle',
    target: null,
    stageDir: null,
    failedVersion: null,
    retryAfterMs: 0,
    handoverStarted: false,
  };
  // 停止派单/启动新单的统一判据：仅预检完成进入 ready/draining 后排空停派；preparing 后台预准备期间照常拉单与启动单元
  const isSelfUpdateDraining = () => selfUpdate.phase === 'ready' || selfUpdate.phase === 'draining';
  const SELF_UPDATE_RETRY_COOLDOWN_MS = 10 * 60_000;
  // 专用种子刷新：Hub 在 health ACK 的 seedSync 字段下发指令，本地执行安全门与刷新后在后续 health 上报 seedState / seedSyncResult
  const seedSyncDeps = isPlainObject(deps.seedSync) ? deps.seedSync : {};
  const seedSyncRuntime = { inFlight: false, activeRequestId: null, lastResult: null, infoCache: null, infoCacheAt: 0, infoPromise: null };
  const SEED_INFO_CACHE_MS = 30_000;
  function refreshSeedInfoCache(force = false) {
    const nowMs = Date.now();
    if (seedSyncDeps.enabled === false) return Promise.resolve(null);
    if (seedSyncRuntime.infoPromise) return seedSyncRuntime.infoPromise;
    if (!force && seedSyncRuntime.infoCache && nowMs - seedSyncRuntime.infoCacheAt < SEED_INFO_CACHE_MS) return Promise.resolve(seedSyncRuntime.infoCache);
    if (seedSyncRuntime.inFlight) return Promise.resolve(seedSyncRuntime.infoCache);
    const seedPath = config?.repos?.xiaowang?.path;
    if (typeof seedPath !== 'string' || !seedPath) return Promise.resolve(null);
    const summarizeFn = typeof seedSyncDeps.summarizeLocalSeed === 'function' ? seedSyncDeps.summarizeLocalSeed : summarizeLocalSeed;
    seedSyncRuntime.infoPromise = Promise.resolve().then(() => summarizeFn({ seedPath }))
      .then((sum) => {
        if (!sum || sum.isGit !== true) { seedSyncRuntime.infoCache = null; seedSyncRuntime.infoCacheAt = Date.now(); return null; }
        seedSyncRuntime.infoCache = {
          head: sum.head || null, branch: sum.branch || null, detached: sum.detached === true, trackedDirty: sum.trackedDirty === true,
          lockHashes: sum.lockHashes && typeof sum.lockHashes === 'object' ? { ...sum.lockHashes } : {},
        };
        seedSyncRuntime.infoCacheAt = Date.now();
        return seedSyncRuntime.infoCache;
      })
      .catch(() => seedSyncRuntime.infoCache)
      .finally(() => { seedSyncRuntime.infoPromise = null; });
    return seedSyncRuntime.infoPromise;
  }
  function maybeStartSeedSync(rawDirective) {
    if (seedSyncDeps.enabled === false || !rawDirective || seedSyncRuntime.inFlight || shuttingDown || healthStopped) return;
    if (runner.jobs.size > 0) return; // 仅在本地无任务时启动；Hub 会在后续心跳继续下发
    let directive;
    try { directive = validateSeedSyncDirective(rawDirective); } catch { return; }
    if (seedSyncRuntime.lastResult && seedSyncRuntime.lastResult.requestId === directive.requestId) return;
    seedSyncRuntime.inFlight = true;
    seedSyncRuntime.activeRequestId = directive.requestId;
    log(`seed-sync start requestId=${directive.requestId} target=${directive.sha.slice(0, 12)} repo=${directive.repo}`);
    const execFn = typeof seedSyncDeps.executeSeedRefresh === 'function' ? seedSyncDeps.executeSeedRefresh : executeSeedRefresh;
    Promise.resolve()
      .then(() => execFn({
        config,
        directive,
        isBusy: () => runner.jobs.size > 0 || shuttingDown || healthStopped,
        ...(isPlainObject(seedSyncDeps.executorDeps) ? { deps: seedSyncDeps.executorDeps } : {}),
      }))
      .then((result) => {
        if (result && result.skipped && String(result.reason || '').startsWith('agent-busy')) {
          log(`seed-sync deferred (busy): ${directive.requestId}`);
          return;
        }
        seedSyncRuntime.lastResult = result && typeof result === 'object' ? result : {
          requestId: directive.requestId, at: new Date().toISOString(), ok: false, skipped: false, permanent: false, reason: 'invalid-result', error: 'executor returned non-object', headBefore: null, headAfter: null, npmCiDirs: [], durationMs: 0,
        };
        log(`seed-sync finished requestId=${directive.requestId} ok=${seedSyncRuntime.lastResult.ok} reason=${seedSyncRuntime.lastResult.reason || ''}`);
      })
      .catch((error) => {
        seedSyncRuntime.lastResult = {
          requestId: directive.requestId, at: new Date().toISOString(), ok: false, skipped: false, permanent: false, reason: 'executor-exception', error: String(error?.message || error).slice(0, 400), headBefore: null, headAfter: null, npmCiDirs: [], durationMs: 0,
        };
      })
      .finally(() => {
        seedSyncRuntime.inFlight = false;
        seedSyncRuntime.activeRequestId = null;
        seedSyncRuntime.infoCacheAt = 0;
        void refreshSeedInfoCache(true);
        if (!healthStopped && !shuttingDown) void sendHealth();
      });
  }
  // 一键分发 cli.json 配置：仅当 Hub 在 health ACK 下发 cliConfig（本机已被管理员加入 targets）时写本机 ~/.testhub/cli.json；
  // 周期（30s 缓存）只读扫描本地文件算出 adminToken 指纹与哈希随 health 上报（绝不上报 token 原文），文件丢失或被改可自动补齐。
  const cliConfigDeps = isPlainObject(deps.cliConfig) ? deps.cliConfig : {};
  const cliConfigFilePath = cliConfigTargetPath(cliConfigDeps.homedir || undefined);
  const cliConfigRuntime = {
    inFlight: false,
    checkedAtMs: 0,
    scanPromise: null,
    status: { ok: false, url: null, sha256: null, adminTokenSha256: null, path: cliConfigFilePath, appliedEpoch: null, appliedAt: null, checkedAt: null, error: '' },
  };
  const CLI_CONFIG_SCAN_CACHE_MS = 30_000;
  function refreshCliConfigScan(force = false) {
    if (cliConfigDeps.enabled === false) return Promise.resolve(null);
    const nowMs = Date.now();
    if (cliConfigRuntime.scanPromise) return cliConfigRuntime.scanPromise;
    if (!force && cliConfigRuntime.checkedAtMs && nowMs - cliConfigRuntime.checkedAtMs < CLI_CONFIG_SCAN_CACHE_MS) return Promise.resolve(cliConfigRuntime.status);
    const scanFn = typeof cliConfigDeps.summarizeFn === 'function'
      ? cliConfigDeps.summarizeFn
      : () => summarizeLocalCliConfigFile({ filePath: cliConfigFilePath });
    cliConfigRuntime.scanPromise = Promise.resolve()
      .then(() => scanFn())
      .then((s) => {
        if (s && typeof s === 'object') {
          cliConfigRuntime.status.ok = s.ok === true;
          cliConfigRuntime.status.url = s.url || null;
          cliConfigRuntime.status.sha256 = s.sha256 || null;
          cliConfigRuntime.status.adminTokenSha256 = s.adminTokenSha256 || null;
          cliConfigRuntime.status.checkedAt = typeof s.checkedAt === 'string' ? s.checkedAt : new Date().toISOString();
          cliConfigRuntime.status.error = s.ok ? '' : (s.error && s.error !== 'read:ENOENT' ? String(s.error).slice(0, 160) : '');
        }
        cliConfigRuntime.checkedAtMs = Date.now();
        return cliConfigRuntime.status;
      })
      .catch(() => cliConfigRuntime.status)
      .finally(() => { cliConfigRuntime.scanPromise = null; });
    return cliConfigRuntime.scanPromise;
  }
  function maybeApplyCliConfig(rawDirective) {
    if (cliConfigDeps.enabled === false || !rawDirective || cliConfigRuntime.inFlight || shuttingDown || healthStopped) return;
    let directive;
    try { directive = validateCliConfigDirective(rawDirective); } catch { return; }
    if (cliConfigRuntime.status.appliedEpoch === directive.epoch && cliConfigRuntime.status.ok === true
      && cliConfigRuntime.status.adminTokenSha256 === tokenFingerprint(directive.adminToken)) return;
    cliConfigRuntime.inFlight = true;
    cliConfigRuntime.status.inFlight = true;
    const applyFn = typeof cliConfigDeps.applyFn === 'function' ? cliConfigDeps.applyFn : applyCliConfigDirective;
    Promise.resolve()
      .then(() => applyFn({
        directive,
        url: config.url,
        ...(cliConfigDeps.homedir ? { homedir: cliConfigDeps.homedir } : {}),
        deps: isPlainObject(cliConfigDeps.applyDeps) ? cliConfigDeps.applyDeps : {},
      }))
      .then((res) => {
        const r = isPlainObject(res) ? res : { ok: false, error: 'invalid-result' };
        Object.assign(cliConfigRuntime.status, {
          ok: r.ok === true,
          url: r.url || cliConfigRuntime.status.url || null,
          sha256: r.sha256 || null,
          adminTokenSha256: r.adminTokenSha256 || null,
          path: r.path || cliConfigFilePath,
          appliedEpoch: directive.epoch,
          appliedAt: new Date().toISOString(),
          checkedAt: new Date().toISOString(),
          error: r.ok ? '' : String(r.error || 'apply-failed').slice(0, 160),
        });
        log(`cli-config apply epoch=${directive.epoch} ok=${r.ok === true}${r.error ? ' err=' + String(r.error).slice(0, 60) : ''}`);
      })
      .catch((error) => {
        Object.assign(cliConfigRuntime.status, { ok: false, error: 'apply-exception', checkedAt: new Date().toISOString() });
        log(`cli-config apply exception (${errorMessage(error)})`);
      })
      .finally(() => {
        cliConfigRuntime.inFlight = false;
        cliConfigRuntime.status.inFlight = false;
        cliConfigRuntime.checkedAtMs = Date.now();
        if (!healthStopped && !shuttingDown) void sendHealth();
      });
  }

  // 测试数据保留与工作目录：策略由 Hub 在心跳 ACK 下发（dataRetention: days/workDir/epoch），TestAgent 据此切换工作目录并触发两边清理
  const retentionSweepImpl = deps.sweepTestDataRoots ?? ((args) => sweepTestDataRootsAsync(args, { signal: shutdownController.signal }));
  const dataRetention = { directive: null, lastEpoch: null, lastRunAt: 0, inFlight: false, lastResult: null, promise: null, appliedWorkDir: null };
  function maybeApplyWorkDirDirective(directive) {
    let target = null;
    if (directive && typeof directive.workDir === 'string' && directive.workDir.trim()) {
      target = directive.workDir.trim();
    } else if (directive && directive.workDir === null && dataRetention.appliedWorkDir) {
      // 之前显式切过自定义目录，现恢复默认：回到默认工作目录
      target = (process.platform === 'win32' ? (directive.defaultWorkDir || DEFAULT_WORK_DIR_WIN) : null);
    }
    if (!target) return;
    const resolvedTarget = validateWorkDirInput(target);
    if (resolve(resolvedTarget) === resolve(config.dir)) { dataRetention.appliedWorkDir = resolvedTarget; return; }
    mkdirSync(resolvedTarget, { recursive: true });
    const probe = join(resolvedTarget, `.xw-write-probe-${process.pid}`);
    writeFileSync(probe, 'ok');
    unlinkSync(probe);
    config.dir = resolvedTarget;
    dataRetention.appliedWorkDir = resolvedTarget;
    const configFile = deps.configFile || null;
    if (typeof configFile === 'string' && configFile) {
      try {
        const rawCfg = JSON.parse(readFileSync(configFile, 'utf8'));
        rawCfg.dir = resolvedTarget;
        const tmpCfg = `${configFile}.${process.pid}.tmp`;
        writeFileSync(tmpCfg, JSON.stringify(rawCfg, null, 2) + '\n', 'utf8');
        renameSync(tmpCfg, configFile);
      } catch (error) { log(`workDir persisted to agent config failed (${errorMessage(error)})`); }
    }
    log(`workDir switched by Hub setting to ${resolvedTarget}`);
  }
  function collectActiveSweepPaths() {
    const out = [];
    try { for (const j of runner.jobs.values()) { if (j?.checkoutDir) out.push(j.checkoutDir); if (j?.runDir) out.push(j.runDir); } } catch { /* ignore */ }
    try { if (typeof runner.protectedPaths === 'function') out.push(...runner.protectedPaths()); } catch { /* ignore */ }
    return out;
  }
  function maybeTriggerDataSweep() {
    if (!dataRetention.directive || dataRetention.inFlight || !config.dir) return;
    if (!shouldRunAgentSweep(dataRetention.directive, dataRetention, Date.now())) return;
    const days = dataRetention.directive.days;
    dataRetention.inFlight = true;
    dataRetention.lastEpoch = dataRetention.directive.epoch;
    dataRetention.promise = Promise.resolve()
      .then(() => {
        const defWin = process.platform === 'win32' ? (dataRetention.directive?.defaultWorkDir || DEFAULT_WORK_DIR_WIN) : null;
        const workDirs = [];
        for (const wd of [config.dir, initialWorkDirAtBoot, defWin]) {
          if (!wd) continue;
          if (!workDirs.some((x) => String(x).toLowerCase() === String(wd).toLowerCase())) workDirs.push(wd);
        }
        const t = defaultAgentTempSweepTargets(process.env);
        return retentionSweepImpl({
          workDirs, tempRoots: t.tempRoots, legacyTmpRoots: t.legacyTmpRoots,
          retentionDays: days, activePaths: collectActiveSweepPaths(),
        });
      })
      .then((res) => {
        dataRetention.lastRunAt = Date.now();
        dataRetention.lastResult = {
          at: (res && typeof res.at === 'string' ? res.at : new Date().toISOString()).slice(0, 40),
          removedCount: Number.isFinite(Number(res?.removedCount)) ? Math.max(0, Number(res.removedCount)) : 0,
          errors: Number.isFinite(Number(res?.errors)) ? Math.max(0, Number(res.errors)) : 0,
        };
        log(`data retention sweep done (days=${days}, removed=${dataRetention.lastResult.removedCount}, errors=${dataRetention.lastResult.errors})`);
      })
      .catch((error) => { log(`data retention sweep failed (${errorMessage(error)})`); })
      .finally(() => { dataRetention.inFlight = false; });
    dataRetention.promise = dataRetention.promise.catch(() => {});
  }
  const startSelfUpdatePrepare = suDeps.prepare || (async (target) => prepareAgentUpdate({
    release: target,
    baseUrl,
    token: config.token,
    workDir: config.dir,
    ...(typeof deps.fetch === 'function' ? { fetchImpl: deps.fetch } : {}),
  }));
  const spawnSelfUpdateHandover = suDeps.startHandover || startSelfUpdateHandover;

  function maybeStartSelfUpdate(info) {
    if (!selfUpdate.enabled || selfUpdate.phase !== 'idle' || shuttingDown || healthStopped) return;
    if (!isValidReleaseInfo(info)) return;
    if (localAgentVersion && info.version === localAgentVersion) return;
    if (selfUpdate.failedVersion === info.version && Date.now() < selfUpdate.retryAfterMs) return;
    selfUpdate.phase = 'preparing';
    selfUpdate.target = { version: info.version, sha256: info.sha256, sizeBytes: info.sizeBytes };
    log(`self-update preparing version=${info.version} (local=${localAgentVersion || 'unknown'})`);
    Promise.resolve()
      .then(() => startSelfUpdatePrepare(selfUpdate.target))
      .then((prepared) => {
        if (shuttingDown || healthStopped) return;
        if (!prepared || typeof prepared.stageDir !== 'string' || !prepared.stageDir) throw new Error('prepare returned no stageDir');
        selfUpdate.stageDir = prepared.stageDir;
        selfUpdate.phase = 'ready';
        log(`self-update prepared version=${info.version}; entering soft drain`);
      })
      .catch((error) => {
        if (shuttingDown || healthStopped) return;
        log(`self-update prepare failed for ${info.version}: ${errorMessage(error)}`);
        selfUpdate.failedVersion = info.version;
        selfUpdate.retryAfterMs = Date.now() + SELF_UPDATE_RETRY_COOLDOWN_MS;
        selfUpdate.phase = 'idle';
        selfUpdate.target = null;
        selfUpdate.stageDir = null;
      });
  }

  async function sendHealth() {
    if (healthStopped || shuttingDown || healthInFlight) return;
    healthInFlight = true;
    try {
      const body = {
        sessionId,
        cpuPercent: sampleCpu(),
        cpus: cpuCount, elevated, visualShards:true,
        ...(typeof localAgentVersion === 'string' && localAgentVersion ? { agentVersion: localAgentVersion } : {}),
        ...(cpuModel ? { cpuModel } : {}),
        ...(typeof config.dir === 'string' && config.dir ? { workDir: config.dir } : {}),
        ...(config.labels ? { labels: config.labels } : {}),
        busy: runner.jobs.size > 0,
        ...(Number.isFinite(lastHealthLatencyMs) ? { latencyMs: lastHealthLatencyMs } : {}),
        ...(dataRetention.lastResult ? { dataCleanup: dataRetention.lastResult } : {}),
      };
      try {
        body.freeMemMb = Math.round(freemem() / 1048576);
        body.totalMemMb = Math.round(totalmem() / 1048576);
      } catch { /* 内存采集失败不影响 health */ }
      try {
        const nowMs = Date.now();
        if (!diskSampleCache || nowMs - diskSampleAtMs >= DISK_SAMPLE_INTERVAL_MS) {
          const st = statfsSync(diskRoot);
          diskSampleCache = {
            diskFreeBytes: Math.round(Number(st.bavail) * Number(st.bsize)),
            diskTotalBytes: Math.round(Number(st.blocks) * Number(st.bsize)),
            diskDrive: process.platform === 'win32' ? diskRoot.slice(0, 2) : '/',
          };
          diskSampleAtMs = nowMs;
        }
        Object.assign(body, diskSampleCache);
      } catch { /* statfsSync 失败不带磁盘字段 */ }
      if (!gpuInfoCache) { try { await Promise.race([gpuReady, sleep(HW_SNAPSHOT_WAIT_MS)]); } catch { /* GPU 读取失败不影响 health */ } }
      if (gpuInfoCache) body.gpu = gpuInfoCache;
      if (!cameraInfoCache) { try { await Promise.race([cameraFirstReady, sleep(HW_SNAPSHOT_WAIT_MS)]); } catch { /* 摄像头读取失败不影响 health */ } }
      void refreshCameraInfo(false);
      if (cameraInfoCache) body.camera = cameraInfoCache;
      void refreshSeedInfoCache(false);
      if (seedSyncRuntime.infoCache) {
        body.seedState = { ...seedSyncRuntime.infoCache, inFlight: seedSyncRuntime.inFlight, activeRequestId: seedSyncRuntime.activeRequestId };
      }
      if (seedSyncRuntime.lastResult) body.seedSyncResult = seedSyncRuntime.lastResult;
      void refreshCliConfigScan(false);
      body.cliConfig = { ...cliConfigRuntime.status, inFlight: cliConfigRuntime.inFlight };
      lastHealthBody = body;
      try {
        const healthStartedAt = performance.now();
        const hr = await postApi('/v1/agent/health', body, { timeoutMs: HEALTH_TIMEOUT_MS, signal: healthAbort.signal });
        const healthRttMs = Math.max(0, Math.round(performance.now() - healthStartedAt));
        if (Number.isFinite(healthRttMs) && healthRttMs <= 30_000) lastHealthLatencyMs = healthRttMs;
        if (!healthStopped && !shuttingDown) noteLink('health', true);
        maybeStartSelfUpdate(hr && typeof hr === 'object' ? hr.agentRelease : null);
        maybeStartSeedSync(hr && typeof hr === 'object' ? hr.seedSync : null);
        maybeApplyCliConfig(hr && typeof hr === 'object' ? hr.cliConfig : null);
        if (hr && typeof hr === 'object' && hr.dataRetention && typeof hr.dataRetention === 'object') {
          dataRetention.directive = hr.dataRetention;
          try { maybeApplyWorkDirDirective(hr.dataRetention); } catch (error) { log(`workDir directive rejected (${errorMessage(error)})`); }
        }
        maybeTriggerDataSweep();
      } catch (error) {
        if (!healthStopped && !shuttingDown) noteLink('health', false, error instanceof Error ? error.message : 'error');
      }
    } catch { /* 健康上报绝不中断主循环 */ } finally {
      healthInFlight = false;
    }
  }

  function startHealth() {
    const first = sendHealth();
    healthTimer = setInterval(() => { void sendHealth(); }, HEALTH_INTERVAL_MS);
    healthTimer.unref?.();
    return first;
  }

  function stopHealth() {
    healthStopped = true;
    if (healthTimer) { clearInterval(healthTimer); healthTimer = null; }
    try { healthAbort.abort(); } catch { /* ignore */ }
  }

  function beginShutdown(reason, exitCode = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    if (exitCode) process.exitCode = exitCode;
    log(`shutdown requested (${reason})`);
    try { shutdownController.abort(); } catch { /* ignore */ }
    try { healthAbort.abort(); } catch { /* ignore */ }
    for (const job of runner.jobs.values()) {
      try { job.abort(reason === 'fatal' ? 'fatal' : 'shutdown'); } catch { /* ignore */ }
    }
    shutdownGuard = setTimeout(() => {
      shutdownGuard = null;
      for (const job of runner.jobs.values()) {
        try { forceKillChildTree(job.child); } catch { /* ignore */ }
      }
      process.exit(exitCode || 0);
    }, SHUTDOWN_GRACE_MS);
  }

  const onSignal = () => {
    if (shuttingDown) {
      for (const job of runner.jobs.values()) {
        try { forceKillChildTree(job.child); } catch { /* ignore */ }
      }
      process.exit(process.exitCode || 0);
    }
    beginShutdown('signal', 0);
  };
  const onFatal = (error) => {
    if (!fatal) {
      fatal = true;
      log(`fatal error (${errorMessage(error)})`);
    }
    if (!shuttingDown) beginShutdown('fatal', 1);
    else process.exitCode = 1;
  };
  const onExit = () => {
    for (const job of runner.jobs.values()) {
      try {
        if (job.child && !job.exitState?.done) killChildTreeSync(job.child, job.exitState);
      } catch { /* ignore */ }
    }
  };
  const onExternalAbort = () => beginShutdown('external', 0);

  // 统一 Git/Bash/GNU tar 工具链：先从 Hub 分发接口拉取并校验 SHA256 安装（失败回退 GitHub 官方或本机 PATH），
  // 本地已装则立即同步激活，后台确保完成后再放行单元 prepare。
  const toolchainDir = config.toolchainDir || process.env.TESTHUB_TOOLCHAIN_DIR || defaultToolchainDir(config.dir);
  try { if (process.platform === 'win32') activateInstalledToolchain(toolchainDir); } catch { /* ignore */ }
  const autoInstallTc = typeof deps.ensureToolchain === 'function' || deps.autoProvisionToolchain === true;
  const toolchainPromise = autoInstallTc
    ? Promise.resolve()
      .then(() => (deps.ensureToolchain ?? ensureWindowsGitToolchain)({
        dir: toolchainDir,
        hubBaseUrl: baseUrl,
        hubToken: config.token,
        ...(typeof deps.toolchainFetchImpl === 'function' ? { fetchImpl: deps.toolchainFetchImpl } : {}),
        log,
      }))
      .catch((error) => {
        log(`unified toolchain unavailable, using local PATH (${errorMessage(error)})`);
        return null;
      })
    : Promise.resolve(null);

  runner = createUnitRunner({
    config,
    baseUrl,
    postApi,
    leasePool: pool,
    log,
    toolchainPromise,
    deps: { ...deps, sessionId, isShuttingDown: () => shuttingDown },
  });

  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  if (process.platform === 'win32') process.on('SIGBREAK', onSignal);
  process.on('uncaughtException', onFatal);
  process.on('unhandledRejection', onFatal);
  process.on('exit', onExit);
  if (deps.signal) {
    if (deps.signal.aborted) onExternalAbort();
    else deps.signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  let pullBackoff = 300;
  try {
    log(`agent started machine=${config.machineId} session=${sessionId}`);
    // 首轮先发一次 health 再进 pull 主循环：Hub 先经 health 登记 sessionId，避免首发 pull 未确认会话撞 STALE_LEASE/超时
    await startHealth();
    // 软分派时长窗口从拉单循环起点计时（不吞进启动首心跳/硬件探测耗时），且每次退避 pause 不超过剩余窗口
    windowStartedAtMs = Date.now();
    const windowAwarePause = (ms) => {
      if (scheduleWindowMs === null) return pause(ms, shutdownController.signal);
      const rem = scheduleWindowMs - (Date.now() - windowStartedAtMs);
      return pause(Math.max(50, Math.min(ms, rem)), shutdownController.signal);
    };
    while (!shuttingDown) {
      // 自更新软排空：停止 pull（Hub 不会无 pull 推单），等在跑单元自然跑完归零后交帮手并干净退出
      if (isSelfUpdateDraining()) {
        selfUpdate.phase = 'draining';
        if (runner.jobs.size > 0) {
          if (!(await windowAwarePause(1000))) break;
          continue;
        }
        try {
          spawnSelfUpdateHandover({
            appRoot: suDeps.appRoot || appRootForUpdate || resolve(config.dir),
            stageDir: selfUpdate.stageDir,
            version: selfUpdate.target.version,
            agentPid: process.pid,
            nodeExe: process.execPath,
          });
          selfUpdate.handoverStarted = true;
          log(`self-update handover spawned for ${selfUpdate.target.version}; exiting cleanly for file swap`);
          break;
        } catch (error) {
          log(`self-update handover spawn failed: ${errorMessage(error)}`);
          selfUpdate.failedVersion = selfUpdate.target.version;
          selfUpdate.retryAfterMs = Date.now() + SELF_UPDATE_RETRY_COOLDOWN_MS;
          selfUpdate.phase = 'idle';
          selfUpdate.target = null;
          selfUpdate.stageDir = null;
        }
      }
      let data;
      let pullBody = { sessionId };
      if (scheduleWindowMs !== null) {
        const remainingMs = scheduleWindowMs - (Date.now() - windowStartedAtMs);
        if (remainingMs <= 0) {
          if (runner.jobs.size === 0) { log('schedule window elapsed; stop accepting new units and exit cleanly'); break; }
          if (!(await windowAwarePause(1500))) break;
          continue;
        }
        pullBody = { sessionId, maxUnitSeconds: Math.max(1, Math.floor(remainingMs / 1000)) };
      }
      try {
        data = await postApi('/v1/agent/pull', pullBody, { timeoutMs: PULL_TIMEOUT_MS, signal: shutdownController.signal });
      } catch (error) {
        if (shuttingDown) break;
        noteLink('pull', false, error instanceof Error ? error.message : 'error');
        if (!(await windowAwarePause(pullBackoff))) break;
        pullBackoff = Math.min(5_000, pullBackoff * 2);
        continue;
      }
      if (shuttingDown) break;
      if (data.ok !== true) {
        const code = safeCode(data.code);
        noteLink('pull', false, `rejected${code ? ` ${code}` : ''}`);
        if (!(await windowAwarePause(2_000))) break;
        continue;
      }
      noteLink('pull', true);
      pullBackoff = 300;
      const rawList = Array.isArray(data.offers) && data.offers.length ? data.offers : (data.offer ? [data.offer] : []);
      let launched = 0;
      for (const raw of rawList) {
        if (isSelfUpdateDraining()) break;
        if (!isPlainObject(raw) || !raw.ledgerUnitId || runner.jobs.has(raw.ledgerUnitId)) continue;
        const offer = normalizeOffer(raw, repoMap);
        if (!offer) {
          if (Date.now() - lastInvalidOfferLogAt > 10_000) {
            lastInvalidOfferLogAt = Date.now();
            log('invalid offer ignored');
          }
          continue;
        }
        launched += 1;
        void runner.runOffer(offer).catch(() => { /* 已在 runOffer 作用域内记录一次脱敏错误，不重复输出 */ });
      }
      if (launched === 0) {
        if (!(await windowAwarePause(1500))) break;
        continue;
      }
      if (!(await windowAwarePause(200))) break;
    }
  } finally {
    stopHealth();
    if (dataRetention.promise) { try { await dataRetention.promise; } catch { /* ignore */ } }
    try { deps.signal?.removeEventListener('abort', onExternalAbort); } catch { /* ignore */ }
    try { await runner.stopAll({ force: false }); } catch { /* ignore */ }
    try { await raceTimeout(Promise.resolve().then(() => runner.closeWarmServers()).catch(() => {}), 15_000); } catch { /* ignore */ }
    try { rpc.close?.(); } catch { /* ignore */ }
    if (shutdownGuard) { clearTimeout(shutdownGuard); shutdownGuard = null; }
    try { await raceTimeout(Promise.resolve().then(() => pool.close()).catch(() => {}), 4_000); } catch { /* ignore */ }
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    if (process.platform === 'win32') process.off('SIGBREAK', onSignal);
    process.off('uncaughtException', onFatal);
    process.off('unhandledRejection', onFatal);
    process.off('exit', onExit);
    log('agent stopped');
  }
  if (fatal) process.exitCode = 1;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 1 && !(args.length===2 && args[1]==='--require-admin')) {
    process.stderr.write('usage: node agent.mjs <config.json>\n');
    process.exitCode = 2;
    return;
  }
  let raw;
  try {
    const text = readFileSync(resolve(args[0]), 'utf8');
    if (Buffer.byteLength(text, 'utf8') > CONFIG_MAX_BYTES) throw new Error('too large');
    raw = JSON.parse(text);
  } catch {
    writeLog('config error: unreadable or invalid JSON');
    process.exitCode = 2;
    return;
  }
  let config;
  try {
    config = validateConfig(raw);
  } catch (error) {
    writeLog(`config error: ${errorMessage(error)}`);
    process.exitCode = 2;
    return;
  }
  try {
    const elevated = process.platform==='win32'
      ? /S-1-16-(12288|16384)\b/.test(spawnSync(resolve(process.env.SystemRoot,'System32/whoami.exe'),['/groups','/fo','csv'],{windowsHide:true,encoding:'utf8',timeout:10000}).stdout??'')
      : process.getuid?.()===0;
    if(args[1]==='--require-admin'&&!elevated)throw new Error('Administrator token required');
    await runAgent(config,elevated,{ autoProvisionToolchain: true, configFile: resolve(args[0]) });
  } catch (error) {
    writeLog(`fatal: ${errorMessage(error)}`, [config.token]);
    process.exitCode = 1;
  }
}

if (isMainModuleEntry(import.meta.url)) void main();
