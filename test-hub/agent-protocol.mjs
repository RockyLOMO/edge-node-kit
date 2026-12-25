/**
 * TestHub 控制面协议唯一定义（Hub server 与 TestAgent 客户端共用；纯常量与纯函数，零外部依赖）。
 * 六个控制事件全部走 Socket.IO（传输实现只在 socket.mjs 内），文件传输仍走 HTTPS。
 * 传输层保留顶层可选字段 traceId（日志关联用）：socket.mjs 发送时写入、接收门禁后剥离，业务 handler 与 ACK 均不含它。
 */
export const AGENT_CONTROL_OPS = Object.freeze(['health', 'pull', 'accept', 'started', 'renew', 'done']);

export const OP_TO_EVENT = Object.freeze({
  health: 'agent:health',
  pull: 'agent:pull',
  accept: 'agent:accept',
  started: 'agent:started',
  renew: 'agent:renew',
  done: 'agent:done',
});

const EVENT_TO_OP = Object.freeze(Object.fromEntries(Object.entries(OP_TO_EVENT).map(([op, ev]) => [ev, op])));

const API_PATH_TO_OP = Object.freeze({
  '/v1/agent/health': 'health',
  '/v1/agent/pull': 'pull',
  '/v1/agent/accept': 'accept',
  '/v1/agent/started': 'started',
  '/v1/agent/renew': 'renew',
  '/v1/agent/done': 'done',
});

/** Engine.IO 挂载路径（Hub 侧）；公网 Nginx 去掉 /testhub 前缀后 Hub 收到的就是该路径。 */
export const ENGINE_IO_PATH = '/v1/agent/io';
export const SOCKET_IO_NAMESPACE = '/';

export const MAX_APP_PAYLOAD_BYTES = 262_144;
export const MAX_ENGINE_BUFFER_BYTES = 263_168;
export const MAX_INFLIGHT = 64;

export const HANDSHAKE_TIMEOUT_MS = 10_000;
export const PING_INTERVAL_MS = 15_000;
export const PING_TIMEOUT_MS = 15_000;

export function eventForOp(op) {
  return typeof op === 'string' && Object.prototype.hasOwnProperty.call(OP_TO_EVENT, op) ? OP_TO_EVENT[op] : null;
}

export function opForEvent(event) {
  return typeof event === 'string' && Object.prototype.hasOwnProperty.call(EVENT_TO_OP, event) ? EVENT_TO_OP[event] : null;
}

/** TestAgent 内部 postApi('/v1/agent/<op>') 路径到控制 op 的显式白名单映射（不做盲目字符串截取）。 */
export function opForApiPath(path) {
  if (typeof path !== 'string') return null;
  const clean = path.split('?')[0];
  return Object.prototype.hasOwnProperty.call(API_PATH_TO_OP, clean) ? API_PATH_TO_OP[clean] : null;
}

export function makeReply(data) {
  return { type: 'reply', data };
}

export function makeErrorReply(status, code) {
  return { type: 'error', status, code };
}

/** 解析对端 ACK 外壳；形状非法返回 { kind: 'invalid' }。 */
export function parseAckReply(reply) {
  if (reply === null || typeof reply !== 'object' || Array.isArray(reply)) return { kind: 'invalid' };
  if (reply.type === 'reply') {
    if (!('data' in reply) || reply.data === null || typeof reply.data !== 'object' || Array.isArray(reply.data)) return { kind: 'invalid' };
    return { kind: 'reply', data: reply.data };
  }
  if (reply.type === 'error') {
    if (!Number.isInteger(reply.status) || reply.status < 400 || reply.status > 599 || typeof reply.code !== 'string') return { kind: 'invalid' };
    return { kind: 'error', status: reply.status, code: reply.code };
  }
  return { kind: 'invalid' };
}
