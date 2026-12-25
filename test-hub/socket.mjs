/**
 * TestHub 实时传输层 —— 统一基于 Socket.IO（服务端 socket.io，客户端 socket.io-client）。
 *
 * 硬约束（AGENTS.md）：所有 WebSocket 实时通信必须走本模块封装的 Socket.IO，禁止手写裸 socket 升级、帧协议。
 * 传输策略：
 * - 仅启用 websocket 传输（无 HTTP 轮询降级、无压缩、无连接状态恢复、无静态客户端分发、无 Cookie）；
 * - 一个 TestAgent 进程对应一个 createSocket 实例；重连由下次调用按需立即触发（reconnection:false），
 *   断线时本地未完成调用立即以 transient 错误结算，绝不重放缓存包（不发送未连接状态下的请求）；
 * - 业务层（health 3s / pull 退避 / renew 5s+45s 容错 / postConfirm 有限次重试）保持唯一的重试策略归属；
 * - 事件白名单与 ACK 外壳集中定义在 agent-protocol.mjs；机器身份只取握手认证的 machineId，payload 不可指定。
 */
import { Server as SocketIOServer } from './vendor/socketio-server.mjs';
import { io as socketIOClient } from './vendor/socketio-client.mjs';
import { currentTraceId, newTraceId, normalizeTraceId, runWithTrace } from './trace-context.mjs';
import {
  ENGINE_IO_PATH,
  SOCKET_IO_NAMESPACE,
  MAX_APP_PAYLOAD_BYTES,
  MAX_ENGINE_BUFFER_BYTES,
  MAX_INFLIGHT,
  HANDSHAKE_TIMEOUT_MS,
  PING_INTERVAL_MS,
  PING_TIMEOUT_MS,
  eventForOp,
  opForEvent,
  makeReply,
  makeErrorReply,
  parseAckReply,
} from './agent-protocol.mjs';

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 600_000;
const TOKEN_RE = /^[\x21-\x7e]{1,4096}$/;
const MACHINE_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const safeCode = (value) => (typeof value === 'string' && CODE_RE.test(value) ? value : null);

function utf8Bytes(value) {
  try { return Buffer.byteLength(JSON.stringify(value), 'utf8'); } catch { return Infinity; }
}

function validateTree(value, depth = 0, budget = { nodes: 0 }) {
  if (++budget.nodes > 2000 || depth > 8) return false;
  if (value === null) return true;
  const type = typeof value;
  if (type === 'string') return value.length <= 32768;
  if (type === 'boolean') return true;
  if (type === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) {
    if (value.length > 512) return false;
    for (const item of value) if (!validateTree(item, depth + 1, budget)) return false;
    return true;
  }
  if (type === 'object') {
    if (!isPlainObject(value)) return false;
    const keys = Object.keys(value);
    if (keys.length > 128) return false;
    for (const key of keys) {
      if (!key || key.length > 64 || DANGEROUS_KEYS.has(key)) return false;
      if (!validateTree(value[key], depth + 1, budget)) return false;
    }
    return true;
  }
  return false;
}

function normalizeResult(result) {
  if (result === undefined || result === null || !isPlainObject(result)) return { ok: true };
  return result;
}

function errorReply(error) {
  let status = 500;
  let code = 'INTERNAL';
  try {
    if (Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599) status = error.status;
    code = safeCode(error?.code) ?? code;
  } catch { /* ignore */ }
  return makeErrorReply(status, code);
}

function socketError(code, message, { status = null, transient = false, rejected = false, aborted = false } = {}) {
  const error = new Error(message);
  error.name = 'SocketError';
  error.code = code;
  error.status = Number.isInteger(status) ? status : null;
  error.transient = Boolean(transient);
  error.rejected = Boolean(rejected);
  error.aborted = Boolean(aborted);
  return error;
}

function statusError(status, code, message = 'request rejected') {
  const valid = Number.isInteger(status) && status >= 300 && status <= 599 ? status : 500;
  const safe = safeCode(code) ?? (valid >= 300 && valid < 400 ? 'REDIRECT_REFUSED' : valid >= 500 ? 'INTERNAL' : 'REQUEST_REJECTED');
  const transient = valid >= 500 || valid === 408 || valid === 429;
  const rejected = valid >= 400 && valid < 500 && !transient;
  return socketError(safe, message, { status: valid, transient, rejected });
}

function rejectMiddleware(next, status, code, label) {
  const error = new Error(label);
  error.data = { status, code };
  next(error);
}

function hasForbiddenOriginHeaders(headers) {
  return hasOwn(headers, 'origin') || hasOwn(headers, 'sec-websocket-origin');
}

export function attachSocket(server, { authenticate, handle, namespace = SOCKET_IO_NAMESPACE } = {}) {
  if (!server || typeof server.on !== 'function' || typeof server.off !== 'function') {
    throw new TypeError('server must be an http.Server');
  }
  if (typeof authenticate !== 'function' || typeof handle !== 'function') {
    throw new TypeError('authenticate and handle are required');
  }

  const io = new SocketIOServer(server, {
    path: ENGINE_IO_PATH,
    serveClient: false,
    transports: ['websocket'],
    maxHttpBufferSize: MAX_ENGINE_BUFFER_BYTES,
    cookie: false,
    pingInterval: PING_INTERVAL_MS,
    pingTimeout: PING_TIMEOUT_MS,
    perMessageDeflate: false,
    connectionStateRecovery: null,
    allowRequest: (req, fn) => {
      if (closed || hasForbiddenOriginHeaders(req.headers ?? {})) return fn('forbidden', false);
      fn(null, true);
    },
  });
  const root = namespace === SOCKET_IO_NAMESPACE ? io : io.of(namespace);

  const connections = new Set();
  const byMachine = new Map();
  const stats = { rejectedNoAck: 0, rejectedInvalid: 0, rejectedOverload: 0 };
  let inflightTotal = 0;
  let closed = false;

  root.use((socket, next) => {
    if (closed) return rejectMiddleware(next, 503, 'SERVER_CLOSING', 'server closing');
    const headers = socket.handshake.headers ?? {};
    if (hasForbiddenOriginHeaders(headers)) return rejectMiddleware(next, 403, 'FORBIDDEN', 'forbidden');
    const shimHeaders = { ...headers };
    const authToken = socket.handshake.auth?.token;
    if (typeof authToken === 'string' && authToken && !hasOwn(shimHeaders, 'authorization')) {
      shimHeaders.authorization = `Bearer ${authToken}`;
    }
    let machineId;
    try {
      machineId = authenticate({ headers: shimHeaders, method: 'GET' });
    } catch (err) {
      const status = Number.isInteger(err?.status) && err.status >= 400 && err.status <= 599 ? err.status : 401;
      return rejectMiddleware(next, status, status === 403 ? 'FORBIDDEN' : 'UNAUTHORIZED', status === 403 ? 'forbidden' : 'unauthorized');
    }
    if (typeof machineId !== 'string' || !MACHINE_RE.test(machineId)) {
      return rejectMiddleware(next, 401, 'UNAUTHORIZED', 'unauthorized');
    }
    socket.data.machineId = machineId;
    next();
  });

  function cleanup(conn) {
    if (conn.closed) return false;
    conn.closed = true;
    connections.delete(conn);
    const peers = byMachine.get(conn.machineId);
    if (peers) {
      peers.delete(conn);
      if (!peers.size) byMachine.delete(conn.machineId);
    }
    return true;
  }

  function safeAck(ack, payload) {
    try { ack(payload); } catch { /* ignore */ }
  }

  root.on('connection', (socket) => {
    if (closed) {
      try { socket.disconnect(true); } catch { /* ignore */ }
      return;
    }
    const conn = { socket, machineId: socket.data.machineId, inflight: 0, closed: false };
    connections.add(conn);
    let peers = byMachine.get(conn.machineId);
    if (!peers) {
      peers = new Set();
      byMachine.set(conn.machineId, peers);
    }
    peers.add(conn);
    socket.on('disconnect', () => { cleanup(conn); });

    socket.onAny((event, ...args) => {
      if (closed || conn.closed) return;
      const hasAck = args.length > 0 && typeof args[args.length - 1] === 'function';
      const ack = hasAck ? args[args.length - 1] : null;
      const payloadArgs = hasAck ? args.slice(0, -1) : args;
      const op = opForEvent(event);

      if (!hasAck) {
        stats.rejectedNoAck += 1;
        return; // 无 ACK 回调直接拒绝并计数，绝不调用引擎
      }
      if (!op || payloadArgs.length !== 1 || !isPlainObject(payloadArgs[0])) {
        stats.rejectedInvalid += 1;
        safeAck(ack, makeErrorReply(400, 'INVALID_REQUEST'));
        return;
      }
      const body = payloadArgs[0];
      if (!validateTree(body) || utf8Bytes({ event, body }) > MAX_APP_PAYLOAD_BYTES) {
        const tooBig = utf8Bytes({ event, body }) > MAX_APP_PAYLOAD_BYTES;
        stats.rejectedInvalid += 1;
        safeAck(ack, makeErrorReply(tooBig ? 413 : 400, tooBig ? 'PAYLOAD_TOO_LARGE' : 'INVALID_REQUEST'));
        return;
      }
      if (conn.inflight >= MAX_INFLIGHT || inflightTotal >= MAX_INFLIGHT) {
        stats.rejectedOverload += 1;
        safeAck(ack, makeErrorReply(429, 'TOO_MANY_INFLIGHT'));
        return;
      }

      // 门禁全部通过后才提取传输层保留字段 traceId；原 body 不改动、业务 handle 不可见该字段
      const traceId = normalizeTraceId(hasOwn(body, 'traceId') ? body.traceId : undefined) ?? newTraceId();
      const cleanBody = { ...body };
      delete cleanBody.traceId;

      conn.inflight += 1;
      inflightTotal += 1;
      void (async () => {
        let reply;
        try {
          const result = normalizeResult(await runWithTrace(traceId, () => handle(conn.machineId, op, cleanBody)));
          reply = makeReply(result);
          if (utf8Bytes(reply) > MAX_APP_PAYLOAD_BYTES) reply = makeErrorReply(413, 'PAYLOAD_TOO_LARGE');
        } catch (error) {
          reply = errorReply(error);
        } finally {
          // 占用到 handle 真正结束才释放；连接断开不提前释放服务端计数
          conn.inflight = Math.max(0, conn.inflight - 1);
          inflightTotal = Math.max(0, inflightTotal - 1);
        }
        if (closed || !socket.connected) return;
        safeAck(ack, reply);
      })();
    });
  });

  function close() {
    if (closed) return;
    closed = true;
    byMachine.clear();
    for (const conn of [...connections]) {
      conn.closed = true;
      const transport = conn.socket.client?.conn?.transport;
      try { conn.socket.disconnect(true); } catch { /* ignore */ }
      try { transport?.ws?.terminate?.(); } catch { /* ignore */ }
    }
    connections.clear();
    try {
      const p = io.close();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch { /* ignore */ }
  }

  function online(machineId) {
    return !closed && typeof machineId === 'string' && (byMachine.get(machineId)?.size ?? 0) > 0;
  }

  return { close, online, stats: () => ({ ...stats }), _io: root };
}

function parseBaseUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) throw socketError('INVALID_BASE_URL', 'invalid baseUrl');
  let parsed;
  try { parsed = new URL(value); } catch { throw socketError('INVALID_BASE_URL', 'invalid baseUrl'); }
  const publicTls = parsed.protocol === 'https:' && parsed.hostname !== '127.0.0.1';
  const local = parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1' && Boolean(parsed.port) && parsed.pathname.startsWith('/') && !parsed.pathname.includes('..');
  if ((!publicTls && !local) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw socketError('INVALID_BASE_URL', 'invalid baseUrl');
  }
  return parsed;
}

export function createSocket({ baseUrl, token, namespace = SOCKET_IO_NAMESPACE } = {}) {
  const parsed = parseBaseUrl(baseUrl);
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw socketError('INVALID_TOKEN', 'invalid token');
  const prefix = parsed.pathname.replace(/\/+$/, '');
  const socket = socketIOClient(parsed.origin, {
    path: `${prefix}${ENGINE_IO_PATH}`,
    transports: ['websocket'],
    reconnection: false,
    autoConnect: false,
    forceNew: true,
    timeout: HANDSHAKE_TIMEOUT_MS,
    reconnectionDelay: 500,
    reconnectionDelayMax: 5000,
    randomizationFactor: 0.25,
    auth: { token },
    extraHeaders: { authorization: `Bearer ${token}` },
    perMessageDeflate: false,
    maxHttpBufferSize: MAX_ENGINE_BUFFER_BYTES,
  });
  const target = namespace === SOCKET_IO_NAMESPACE ? socket : socket.io.socket(namespace);
  if (namespace !== SOCKET_IO_NAMESPACE) {
    // 非默认 namespace 时自行桥接事件
    socket.on('connect', () => target.connect());
  }

  const state = {
    closed: false,
    connecting: false,
    pending: new Set(),
  };

  function release(entry, error, value) {
    if (entry.done) return;
    entry.done = true;
    state.pending.delete(entry);
    if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
    if (entry.signal && entry.onAbort) {
      try { entry.signal.removeEventListener('abort', entry.onAbort); } catch { /* ignore */ }
    }
    entry.signal = null;
    entry.onAbort = null;
    if (error) entry.reject(error);
    else entry.resolve(value);
  }

  function dropAll(error) {
    state.connecting = false;
    const entries = [...state.pending];
    for (const entry of entries) release(entry, error);
  }

  function terminateTransport() {
    const transport = socket.io?.engine?.transport;
    try { socket.disconnect(); } catch { /* ignore */ }
    try { transport?.ws?.terminate?.(); } catch { /* ignore */ }
  }

  function sendEntry(entry) {
    if (entry.done || state.closed || entry.sent) return;
    if (!target.connected) return; // 只在已连接时发送，未发出的请求在 connect 回调中发送
    entry.sent = true;
    try {
      target.emit(entry.event, entry.body, (reply) => onReply(entry, reply));
    } catch {
      release(entry, socketError('DISCONNECTED', 'send failed', { transient: true }));
    }
  }

  function onReply(entry, reply) {
    if (entry.done) return;
    const parsedReply = parseAckReply(reply);
    if (parsedReply.kind === 'reply') {
      release(entry, null, parsedReply.data);
      return;
    }
    if (parsedReply.kind === 'error') {
      release(entry, statusError(parsedReply.status, safeCode(parsedReply.code), parsedReply.status >= 500 ? 'server error' : 'request rejected'));
      return;
    }
    protocolFailure();
  }

  function protocolFailure() {
    if (state.closed) return;
    dropAll(socketError('PROTOCOL_ERROR', 'invalid response', { transient: true }));
    terminateTransport();
  }

  function ensureConnect() {
    if (state.closed || state.connecting || target.connected) return;
    state.connecting = true;
    try {
      if (namespace === SOCKET_IO_NAMESPACE) socket.connect();
      else target.connect();
    } catch {
      dropAll(socketError('NETWORK', 'connection failed', { transient: true }));
    }
  }

  target.on('connect', () => {
    state.connecting = false;
    if (state.closed) { terminateTransport(); return; }
    for (const entry of [...state.pending]) {
      if (!entry.done && !entry.sent) sendEntry(entry);
    }
  });

  target.on('connect_error', (error) => {
    if (state.closed) return;
    const data = isPlainObject(error?.data) ? error.data : null;
    if (data && Number.isInteger(data.status) && data.status >= 400 && data.status <= 599) {
      const status = data.status;
      const fallback = status === 401 ? 'UNAUTHORIZED' : status === 403 ? 'FORBIDDEN' : status === 429 ? 'TOO_MANY_INFLIGHT' : status >= 500 ? 'INTERNAL' : 'REQUEST_REJECTED';
      dropAll(statusError(status, safeCode(data.code) ?? fallback, status >= 500 ? 'server unavailable' : 'request rejected'));
    } else {
      dropAll(socketError('NETWORK', 'connection failed', { transient: true }));
    }
    terminateTransport();
  });

  target.on('disconnect', () => {
    if (state.closed) return;
    dropAll(socketError('DISCONNECTED', 'connection lost', { transient: true }));
  });

  function call(op, body = {}, options = {}) {
    return new Promise((resolve, reject) => {
      try {
        if (state.closed) throw socketError('CLOSED', 'socket closed', { aborted: true });
        const event = eventForOp(op);
        if (!event) throw socketError('INVALID_REQUEST', 'unknown control operation', { status: 400, rejected: true });
        if (body === undefined) body = {};
        if (!isPlainObject(body) || !validateTree(body)) {
          throw socketError('INVALID_REQUEST', 'invalid request body', { status: 400, rejected: true });
        }
        // 复制后由传输层写入 traceId（当前作用域或新生成），业务 body 同名键不可覆盖
        const wireBody = { ...body, traceId: currentTraceId() || newTraceId() };
        if (!validateTree(wireBody)) {
          throw socketError('INVALID_REQUEST', 'invalid request body', { status: 400, rejected: true });
        }
        if (utf8Bytes({ event, body: wireBody }) > MAX_APP_PAYLOAD_BYTES) {
          throw socketError('PAYLOAD_TOO_LARGE', 'request too large', { status: 413, rejected: true });
        }
        const opts = options ?? {};
        if (typeof opts !== 'object' || Array.isArray(opts)) {
          throw socketError('INVALID_REQUEST', 'invalid options', { status: 400, rejected: true });
        }
        const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_TIMEOUT_MS) {
          throw socketError('INVALID_REQUEST', 'invalid timeout', { status: 400, rejected: true });
        }
        const signal = opts.signal ?? null;
        if (signal !== null && (typeof signal !== 'object'
          || typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function')) {
          throw socketError('INVALID_REQUEST', 'invalid signal', { status: 400, rejected: true });
        }
        if (signal?.aborted) throw socketError('ABORTED', 'request aborted', { aborted: true });
        if (state.pending.size >= MAX_INFLIGHT) {
          throw socketError('TOO_MANY_INFLIGHT', 'too many in-flight requests', { status: 429, transient: true });
        }

        const entry = { op, event, body: wireBody, sent: false, done: false, timer: null, signal, onAbort: null, resolve, reject };
        state.pending.add(entry);
        entry.timer = setTimeout(() => {
          release(entry, socketError('TIMEOUT', 'request timeout', { transient: true }));
        }, Math.ceil(timeoutMs));
        entry.timer.unref?.();
        if (signal) {
          entry.onAbort = () => release(entry, socketError('ABORTED', 'request aborted', { aborted: true }));
          signal.addEventListener('abort', entry.onAbort, { once: true });
          if (signal.aborted) {
            release(entry, socketError('ABORTED', 'request aborted', { aborted: true }));
            return;
          }
        }
        if (target.connected) sendEntry(entry);
        else ensureConnect();
      } catch (error) {
        reject(error);
      }
    });
  }

  function close() {
    if (state.closed) return;
    state.closed = true;
    const entries = [...state.pending];
    for (const entry of entries) release(entry, socketError('CLOSED', 'socket closed', { aborted: true }));
    terminateTransport();
    try { socket.io?.disconnect?.(); } catch { /* ignore */ }
    try { target.removeAllListeners(); socket.removeAllListeners(); socket.io?.removeAllListeners?.(); } catch { /* ignore */ }
  }

  return { call, close };
}
