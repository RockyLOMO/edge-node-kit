#!/usr/bin/env node
/**
 * 云端一次性薄 TestAgent 入口包装器（GitHub Actions ubuntu-latest 等临时 VM 使用）：
 * 复用 agent.mjs 的 runAgent 协议与清理逻辑，额外提供「连续空闲 N 秒无活跃/待领任务即退出」
 * 与「最长运行 M 分钟硬超时」生命周期边界。只追踪内存状态，不落盘、不打印 token。
 *
 * 用法：node testagent/run-cloud.mjs <agent.json> [--idle-seconds 60] [--max-minutes 35]
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAgent, validateConfig, sanitizeSummary } from './agent.mjs';
import { createSocket } from '../socket.mjs';

const AGENT_API_PREFIX = '/v1/agent/';
const IDLE_CHECK_INTERVAL_MS = 1_000;
const CONFIG_MAX_BYTES = 1024 * 1024;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeOp(value) {
  const text = String(value ?? '').split('?')[0];
  return text.startsWith(AGENT_API_PREFIX) ? text.slice(AGENT_API_PREFIX.length) : text.replace(/^\/+/, '');
}

function ledgerIdOf(body) {
  if (!isPlainObject(body)) return null;
  const raw = body.ledgerUnitId;
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const text = String(raw);
  return text.length ? text : null;
}

export async function runCloudAgent(rawConfig, {
  idleSeconds = 60,
  maxMinutes = 360,
  windowMinutes = 300,
  deps = {},
  runAgentImpl,
  elevated,
} = {}) {
  const config = validateConfig(rawConfig);
  const d = isPlainObject(deps) ? deps : {};
  const impl = typeof runAgentImpl === 'function' ? runAgentImpl : runAgent;
  const elevatedFlag = typeof elevated === 'boolean' ? elevated : (process.getuid?.() === 0);

  const idleSecNum = typeof idleSeconds === 'number' ? idleSeconds : Number(idleSeconds);
  const idleMs = (Number.isFinite(idleSecNum) && idleSecNum >= 0 ? idleSecNum : 60) * 1_000;
  const maxMinNum = typeof maxMinutes === 'number' ? maxMinutes : Number(maxMinutes);
  const maxMs = (Number.isFinite(maxMinNum) && maxMinNum > 0 ? maxMinNum : 360) * 60_000;
  const windowMinNum = typeof windowMinutes === 'number' ? windowMinutes : Number(windowMinutes);
  const windowMs = Number.isFinite(windowMinNum) && windowMinNum > 0 ? windowMinNum * 60_000 : null;

  const controller = new AbortController();
  const active = new Set();
  const pendingSet = new Set();
  let lastActivityAt = Date.now();
  const touch = () => { lastActivityAt = Date.now(); };

  // 外部 abort 跟随：不自动中止外部 signal，只在本进程包装器退出时解绑监听。
  const externalSignals = [];
  const onExternalAbort = () => {
    if (!controller.signal.aborted) {
      try { controller.abort(); } catch { /* ignore */ }
    }
  };
  for (const sig of [d.externalSignal, d.signal]) {
    if (!sig || typeof sig.addEventListener !== 'function' || externalSignals.includes(sig)) continue;
    externalSignals.push(sig);
    if (sig.aborted) onExternalAbort();
    else sig.addEventListener('abort', onExternalAbort, { once: true });
  }

  // 默认与 runAgent 内部一致：单一真实 socket，postApi 走 path -> op 映射到同一 rpc.call。
  // 若调用方注入了 deps.rpc 或 deps.postApi（测试/自定义传输），两条入口都复用注入实现，绝不偷连真实 Hub。
  const hasCustomRpc = Boolean(d.rpc && typeof d.rpc.call === 'function');
  const hasCustomPostApi = typeof d.postApi === 'function';
  let realRpc = hasCustomRpc ? d.rpc : null;

  function getRealRpc() {
    if (!realRpc) realRpc = createSocket({ baseUrl: config.url, token: config.token });
    return realRpc;
  }

  function invokeRpc(op, body, options) {
    if (hasCustomRpc) return d.rpc.call(op, body, options);
    if (hasCustomPostApi) return d.postApi(`${AGENT_API_PREFIX}${op}`, body, options);
    return getRealRpc().call(op, body, options);
  }

  function invokePost(path, op, body, options) {
    if (hasCustomPostApi) return d.postApi(path, body, options);
    return invokeRpc(op, body, options);
  }

  async function trackRequest(op, body, exec) {
    const id = ledgerIdOf(body);
    if (op === 'accept') {
      if (id !== null) pendingSet.add(id);
      touch();
    } else if (op === 'done') {
      // done 发起即表示本地执行已结束进入结算，立即释放活跃标记并刷新空闲起点。
      if (id !== null) {
        active.delete(id);
        pendingSet.delete(id);
      }
      touch();
    } else if (op === 'started') {
      touch();
    }

    let res;
    try {
      res = await exec();
    } catch (error) {
      if (op === 'accept' && id !== null) pendingSet.delete(id);
      throw error;
    }

    if (op === 'accept' && id !== null) {
      pendingSet.delete(id);
      if (res && res.ok === true) {
        active.add(id);
        touch();
      }
    } else if (op === 'renew' && id !== null) {
      // 租约被拒说明 Hub 已回收/重派该单元，不再算作本机活跃任务；renew 本身不刷新空闲时间。
      if (res && res.ok === false) {
        active.delete(id);
        pendingSet.delete(id);
      }
    } else if (op === 'pull') {
      if (res && (res.offer || (Array.isArray(res.offers) && res.offers.length > 0))) touch();
    }
    return res;
  }

  const trackedCall = (op, body = {}, options = {}) => {
    const cleanOp = normalizeOp(op);
    const b = isPlainObject(body) ? body : {};
    return trackRequest(cleanOp, b, () => invokeRpc(cleanOp, b, options));
  };

  const trackedRpc = {
    call: trackedCall,
    close() {
      if (realRpc && typeof realRpc.close === 'function') {
        try { realRpc.close(); } catch { /* ignore */ }
      }
    },
  };

  const trackedPostApi = (path, body = {}, options = {}) => {
    const cleanOp = normalizeOp(path);
    const b = isPlainObject(body) ? body : {};
    const fullPath = String(path);
    return trackRequest(cleanOp, b, () => invokePost(fullPath, cleanOp, b, options));
  };

  const checkIdle = () => {
    if (controller.signal.aborted) return;
    if (active.size === 0 && pendingSet.size === 0 && Date.now() - lastActivityAt >= idleMs) {
      try { controller.abort(); } catch { /* ignore */ }
    }
  };

  const idleTimer = setInterval(checkIdle, IDLE_CHECK_INTERVAL_MS);
  idleTimer.unref?.();
  const maxTimer = setTimeout(() => {
    if (!controller.signal.aborted) {
      try { controller.abort(); } catch { /* ignore */ }
    }
  }, maxMs);
  maxTimer.unref?.();

  try {
    if (controller.signal.aborted) return undefined;
    const agentDeps = {
      ...d,
      scheduleWindowMs: d.scheduleWindowMs ?? windowMs,
      signal: controller.signal,
      rpc: trackedRpc,
      postApi: trackedPostApi,
    };
    return await impl(config, elevatedFlag, agentDeps);
  } finally {
    clearInterval(idleTimer);
    clearTimeout(maxTimer);
    for (const sig of externalSignals) {
      try { sig.removeEventListener('abort', onExternalAbort); } catch { /* ignore */ }
    }
    // 幂等兜底：即便假 runAgentImpl 未关闭 rpc，也不残留长连接句柄导致进程无法自然退出。
    try { trackedRpc.close(); } catch { /* ignore */ }
  }
}

function parseArgs(argv) {
  let configPath = null;
  let idleSeconds = 60;
  let maxMinutes = 360;
  let windowMinutes = 300;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const nextValue = () => {
      if (i + 1 >= argv.length) throw new Error(`missing value for ${arg}`);
      i += 1;
      return argv[i];
    };
    if (arg === '--idle-seconds') idleSeconds = Number(nextValue());
    else if (arg.startsWith('--idle-seconds=')) idleSeconds = Number(arg.slice('--idle-seconds='.length));
    else if (arg === '--max-minutes') maxMinutes = Number(nextValue());
    else if (arg.startsWith('--max-minutes=')) maxMinutes = Number(arg.slice('--max-minutes='.length));
    else if (arg === '--window-minutes') windowMinutes = Number(nextValue());
    else if (arg.startsWith('--window-minutes=')) windowMinutes = Number(arg.slice('--window-minutes='.length));
    else if (arg.startsWith('--')) throw new Error('unknown option');
    else if (configPath === null) configPath = arg;
    else throw new Error('unexpected extra argument');
  }
  if (!configPath) throw new Error('usage: node run-cloud.mjs <config.json> [--idle-seconds 60] [--max-minutes 360] [--window-minutes 300]');
  return { configPath, idleSeconds, maxMinutes, windowMinutes };
}

function reportFatal(error, secrets = [], exitCode = 1) {
  const message = sanitizeSummary(error instanceof Error ? error.message : 'fatal error', {
    secrets,
    maxChars: 400,
  });
  try { process.stderr.write(`[testhub-cloud] ${message}\n`); } catch { /* ignore */ }
  process.exitCode = exitCode;
}

async function main() {
  let parsedArgs;
  try {
    parsedArgs = parseArgs(process.argv.slice(2));
  } catch (error) {
    reportFatal(error, [], 2);
    return;
  }
  let raw;
  try {
    const text = readFileSync(resolve(parsedArgs.configPath), 'utf8');
    if (Buffer.byteLength(text, 'utf8') > CONFIG_MAX_BYTES) throw new Error('config too large');
    raw = JSON.parse(text);
    validateConfig(raw);
  } catch (error) {
    const secrets = isPlainObject(raw) && typeof raw.token === 'string' ? [raw.token] : [];
    reportFatal(error, secrets, 2);
    return;
  }
  try {
    await runCloudAgent(raw, { idleSeconds: parsedArgs.idleSeconds, maxMinutes: parsedArgs.maxMinutes, windowMinutes: parsedArgs.windowMinutes });
    process.exitCode = 0;
  } catch (error) {
    reportFatal(error, [raw.token], 1);
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const self = fileURLToPath(import.meta.url);
    const entry = resolve(process.argv[1]);
    return process.platform === 'win32' ? self.toLowerCase() === entry.toLowerCase() : self === entry;
  } catch {
    return false;
  }
}

if (isMainModule()) void main();
