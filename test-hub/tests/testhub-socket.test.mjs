import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import net from 'node:net';
import { test } from 'node:test';
import { io as socketIOClient } from '../vendor/socketio-client.mjs';
import { attachSocket, createSocket } from '../socket.mjs';
import { OP_TO_EVENT } from '../agent-protocol.mjs';

const TOKEN = 'testhub-socket-token';

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function waitFor(check, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('condition not reached');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function defaultAuth(req) {
  if (req.headers.authorization === `Bearer ${TOKEN}`) return 'm1';
  const error = new Error('unauthorized');
  error.status = 401;
  throw error;
}

async function startHub(t, { authenticate = defaultAuth, handle }) {
  const server = createServer((_req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"ok":false,"code":"NOT_FOUND"}');
  });
  const hub = attachSocket(server, { authenticate, handle });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  let stopped = false;
  t.after(async () => {
    if (stopped) return;
    stopped = true;
    hub.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });
  const port = server.address().port;
  return { server, hub, port, baseUrl: `http://127.0.0.1:${port}` };
}

function openRawSocketIo(baseUrl, options = {}) {
  const client = socketIOClient(baseUrl, {
    path: options.path ?? '/v1/agent/io',
    transports: ['websocket'],
    reconnection: false,
    timeout: 2000,
    auth: options.token ? { token: options.token } : {},
    extraHeaders: options.extraHeaders ?? (options.token ? { authorization: `Bearer ${options.token}` } : {}),
    perMessageDeflate: false,
  });
  return client;
}

async function startProxy(t, targetPort) {
  const sockets = new Set();
  const server = net.createServer((client) => {
    const upstream = net.connect(targetPort, '127.0.0.1');
    sockets.add(client);
    sockets.add(upstream);
    const cleanup = () => {
      sockets.delete(client);
      sockets.delete(upstream);
      try { client.destroy(); } catch { /* ignore */ }
      try { upstream.destroy(); } catch { /* ignore */ }
    };
    client.on('error', cleanup);
    upstream.on('error', cleanup);
    client.on('close', cleanup);
    upstream.on('close', cleanup);
    client.pipe(upstream);
    upstream.pipe(client);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  let stopped = false;
  const cut = () => {
    for (const socket of [...sockets]) {
      try { socket.destroy(); } catch { /* ignore */ }
    }
    sockets.clear();
  };
  const close = async () => {
    if (stopped) return;
    stopped = true;
    cut();
    await new Promise((resolve) => server.close(resolve));
  };
  t.after(close);
  return { port: server.address().port, cut, close };
}

test('handshake authenticates bearer, rejects origin/wrong path/bad token; online tracks sockets', async (t) => {
  let handled = 0;
  const hub = await startHub(t, {
    handle: async (machineId, op, body) => {
      handled += 1;
      return { ok: true, machineId, op, body };
    },
  });

  const wrong = createSocket({ baseUrl: hub.baseUrl, token: 'wrong-token' });
  const error = await wrong.call('health', { n: 1 }, { timeoutMs: 2000 }).then(() => null, (caught) => caught);
  assert.ok(error instanceof Error);
  assert.equal(error.status, 401);
  assert.equal(error.code, 'UNAUTHORIZED');
  assert.equal(error.rejected, true);
  assert.equal(error.transient, false);
  assert.equal(error.aborted, false);
  assert.ok(!String(error.message).includes('wrong-token'));
  assert.ok(!String(error.stack).includes('wrong-token'));
  wrong.close();
  assert.equal(hub.hub.online('m1'), false);

  // Origin 头拒绝（浏览器来源不能连节点控制通道）
  const withOrigin = openRawSocketIo(hub.baseUrl, { token: TOKEN, extraHeaders: { authorization: `Bearer ${TOKEN}`, origin: `http://127.0.0.1:${hub.port}` } });
  const originOutcome = await new Promise((resolve) => {
    withOrigin.once('connect', () => resolve('connected'));
    withOrigin.once('connect_error', () => resolve('rejected'));
    setTimeout(() => resolve('timeout'), 3000);
  });
  withOrigin.disconnect();
  assert.equal(originOutcome, 'rejected');

  // 旧实时通道路径与错误 Socket.IO 路径不再提供升级或控制服务
  const legacyPath = '/v1/agent' + '/ws';
  const legacy = await fetch(`${hub.baseUrl}${legacyPath}`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(legacy.status, 404);
  const wrongPath = openRawSocketIo(hub.baseUrl, { token: TOKEN, path: '/socket.io' });
  const wrongPathOutcome = await new Promise((resolve) => {
    wrongPath.once('connect', () => resolve('connected'));
    wrongPath.once('connect_error', () => resolve('rejected'));
    setTimeout(() => resolve('timeout'), 3000);
  });
  wrongPath.disconnect();
  assert.equal(wrongPathOutcome, 'rejected');

  const noAuth = openRawSocketIo(hub.baseUrl, {});
  const noAuthOutcome = await new Promise((resolve) => {
    noAuth.once('connect', () => resolve('connected'));
    noAuth.once('connect_error', () => resolve('rejected'));
    setTimeout(() => resolve('timeout'), 3000);
  });
  noAuth.disconnect();
  assert.equal(noAuthOutcome, 'rejected');
  assert.equal(handled, 0);
  assert.equal(hub.hub.online('m1'), false);

  const client = createSocket({ baseUrl: hub.baseUrl, token: TOKEN });
  t.after(() => client.close());
  const reply = await client.call('health', { n: 7 }, { timeoutMs: 2000 });
  assert.deepEqual(reply, { ok: true, machineId: 'm1', op: 'health', body: { n: 7 } });
  assert.equal(handled, 1);
  assert.equal(hub.hub.online('m1'), true);
  assert.equal(hub.hub.online('other'), false);
  client.close();
  await waitFor(() => hub.hub.online('m1') === false);
});

test('six-event whitelist mapping, concurrent out-of-order acks, ok:false resolves and error sanitization', async (t) => {
  const gates = new Map();
  const entered = [];
  const hub = await startHub(t, {
    handle: async (machineId, op, body) => {
      if (body.mode === 'gate') {
        entered.push(body.n);
        if (!gates.has(body.n)) gates.set(body.n, deferred());
        return gates.get(body.n).promise;
      }
      if (body.mode === 'false') return { ok: false, code: 'STALE_LEASE' };
      if (body.mode === 'throw') {
        const error = new Error('raw-secret-message');
        error.status = 418;
        error.code = 'TEAPOT';
        throw error;
      }
      if (body.mode === 'boom') {
        const error = new Error(`raw-secret-stack ${TOKEN}`);
        error.code = 'unsafe code with spaces';
        throw error;
      }
      return { ok: true, machineId, op, value: body.value };
    },
  });
  assert.deepEqual(Object.keys(OP_TO_EVENT).sort(), ['accept', 'done', 'health', 'pull', 'renew', 'started']);
  const client = createSocket({ baseUrl: hub.baseUrl, token: TOKEN });
  t.after(() => client.close());

  const calls = Array.from({ length: 12 }, (_, n) => client.call('health', { mode: 'gate', n }, { timeoutMs: 3000 })
    .then((result) => ({ n, result })));
  await waitFor(() => entered.length === 12);
  for (const n of [...entered].reverse()) gates.get(n).resolve({ ok: true, echo: n });
  const done = await Promise.all(calls);
  for (const { n, result } of done) assert.deepEqual(result, { ok: true, echo: n });

  assert.deepEqual(await client.call('pull', { mode: 'false' }, { timeoutMs: 2000 }), { ok: false, code: 'STALE_LEASE' });

  const thrown = await client.call('accept', { mode: 'throw' }, { timeoutMs: 2000 }).then(() => null, (caught) => caught);
  assert.ok(thrown instanceof Error);
  assert.equal(thrown.status, 418);
  assert.equal(thrown.code, 'TEAPOT');
  assert.equal(thrown.rejected, true);
  assert.equal(thrown.transient, false);
  assert.equal(thrown.aborted, false);
  assert.ok(!String(thrown.message).includes('raw-secret'));
  assert.ok(!String(thrown.stack).includes('raw-secret'));

  const boom = await client.call('started', { mode: 'boom' }, { timeoutMs: 2000 }).then(() => null, (caught) => caught);
  assert.ok(boom instanceof Error);
  assert.equal(boom.status, 500);
  assert.equal(boom.code, 'INTERNAL');
  assert.equal(boom.transient, true);
  assert.equal(boom.rejected, false);
  assert.ok(!String(boom.message).includes('raw-secret'));
  assert.ok(!String(boom.stack).includes(TOKEN));

  // 非白名单 op 客户端直接拒绝、不发网络包
  const before = hub.hub.online('m1');
  const badOp = await client.call('exec', {}, { timeoutMs: 1000 }).then(() => null, (caught) => caught);
  assert.equal(badOp.status, 400);
  assert.equal(badOp.code, 'INVALID_REQUEST');
  assert.equal(badOp.rejected, true);
  assert.equal(hub.hub.online('m1'), before);

  assert.deepEqual(await client.call('done', { value: 9 }, { timeoutMs: 2000 }), { ok: true, machineId: 'm1', op: 'done', value: 9 });
});

test('unknown event, missing ack, extra args are rejected by server without calling handle', async (t) => {
  let handled = 0;
  const hub = await startHub(t, {
    handle: async () => { handled += 1; return { ok: true }; },
  });
  const raw = openRawSocketIo(hub.baseUrl, { token: TOKEN });
  t.after(() => raw.disconnect());
  await new Promise((resolve, reject) => { raw.once('connect', resolve); raw.once('connect_error', reject); });

  const unknownAck = await new Promise((resolve) => raw.emit('agent:unknown', { sessionId: 'x' }, resolve));
  assert.deepEqual(unknownAck, { type: 'error', status: 400, code: 'INVALID_REQUEST' });

  const extraArgsAck = await new Promise((resolve) => raw.emit('agent:pull', { a: 1 }, 'extra-arg', resolve));
  assert.deepEqual(extraArgsAck, { type: 'error', status: 400, code: 'INVALID_REQUEST' });

  const nonObjAck = await new Promise((resolve) => raw.emit('agent:pull', 'not-an-object', resolve));
  assert.deepEqual(nonObjAck, { type: 'error', status: 400, code: 'INVALID_REQUEST' });

  // 无 ACK 直接拒绝并计数
  raw.emit('agent:pull', { sessionId: '640ce485-2cd2-43e9-b81a-5b271376aed2' });
  await waitFor(() => hub.hub.stats().rejectedNoAck === 1);
  assert.equal(hub.hub.stats().rejectedInvalid >= 3, true);
  assert.equal(handled, 0, 'handle never invoked for invalid protocol traffic');
});

test('inflight bounded at 64 per client and globally on server; releases slots cleanly', async (t) => {
  let active = 0;
  let maxActive = 0;
  let total = 0;
  const releases = [];
  const hub = await startHub(t, {
    handle: async (_machineId, _op, body) => {
      if (body.mode !== 'hold') return { ok: true, value: body.n };
      total += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => releases.push(resolve));
      active -= 1;
      return { ok: true, n: body.n };
    },
  });
  const a = createSocket({ baseUrl: hub.baseUrl, token: TOKEN });
  const b = createSocket({ baseUrl: hub.baseUrl, token: TOKEN });
  t.after(() => {
    a.close();
    b.close();
    for (const release of releases.splice(0)) release();
  });

  const first = Array.from({ length: 64 }, (_, n) => a.call('renew', { mode: 'hold', n }, { timeoutMs: 5000 }));
  const overflow = await a.call('renew', { mode: 'hold', n: 64 }, { timeoutMs: 1000 }).then(() => null, (caught) => caught);
  assert.ok(overflow instanceof Error);
  assert.equal(overflow.code, 'TOO_MANY_INFLIGHT');
  assert.equal(overflow.status, 429);
  assert.equal(overflow.transient, true);
  await waitFor(() => total === 64);
  for (const release of releases.splice(0)) release();
  const results = await Promise.all(first);
  results.forEach((result, n) => assert.deepEqual(result, { ok: true, n }));
  assert.equal(maxActive, 64);
  assert.equal(total, 64);

  const left = Array.from({ length: 40 }, (_, n) => a.call('renew', { mode: 'hold', n }, { timeoutMs: 5000 }));
  const right = Array.from({ length: 24 }, (_, n) => b.call('renew', { mode: 'hold', n: 100 + n }, { timeoutMs: 5000 }));
  await waitFor(() => total === 128);
  const serverOverflow = await b.call('renew', { mode: 'hold', n: 999 }, { timeoutMs: 1000 }).then(() => null, (caught) => caught);
  assert.ok(serverOverflow instanceof Error);
  assert.equal(serverOverflow.code, 'TOO_MANY_INFLIGHT');
  assert.equal(serverOverflow.status, 429);
  assert.equal(serverOverflow.transient, true);
  for (const release of releases.splice(0)) release();
  const both = await Promise.all([...left, ...right]);
  assert.equal(both.length, 64);
  assert.equal(total, 128);
  assert.equal((await a.call('health', { n: 1 }, { timeoutMs: 2000 })).ok, true);
});

test('payload bytes (<=262144) and JSON tree limits enforced with 413/400 before handle', async (t) => {
  let handled = 0;
  const hub = await startHub(t, {
    handle: async () => { handled += 1; return { ok: true }; },
  });
  const client = createSocket({ baseUrl: hub.baseUrl, token: TOKEN });
  t.after(() => client.close());
  await client.call('pull', { okTree: true }, { timeoutMs: 2000 });
  assert.equal(handled, 1);

  // 字符串长度超限（32769 > 32768）
  const longStr = await client.call('pull', { s: 'x'.repeat(32769) }, { timeoutMs: 2000 }).then(() => null, (e) => e);
  assert.equal(longStr.status, 400);
  assert.equal(longStr.code, 'INVALID_REQUEST');

  // 深度 9
  let deep = { v: 1 };
  for (let i = 0; i < 8; i += 1) deep = { child: deep };
  const deepRes = await client.call('pull', deep, { timeoutMs: 2000 }).then(() => null, (e) => e);
  assert.equal(deepRes.status, 400);

  // 513 数组项
  const arrRes = await client.call('pull', { arr: Array.from({ length: 513 }, (_, i) => i) }, { timeoutMs: 2000 }).then(() => null, (e) => e);
  assert.equal(arrRes.status, 400);

  // 危险键 __proto__（JSON.parse 产生自有属性）
  const protoRes = await client.call('pull', JSON.parse('{"__proto__":{"x":1}}'), { timeoutMs: 2000 }).then(() => null, (e) => e);
  assert.equal(protoRes.status, 400);

  // 字节上限：通过树限制但 UTF-8 序列化超 262144 -> 413，不进 handle
  const bigBody = { a: Array.from({ length: 40 }, (_, i) => 'x'.repeat(4000) + i), b: Array.from({ length: 40 }, (_, i) => 'y'.repeat(4000) + i) };
  const tooBig = await client.call('pull', bigBody, { timeoutMs: 2000 }).then(() => null, (e) => e);
  assert.equal(tooBig.status, 413);
  assert.equal(tooBig.code, 'PAYLOAD_TOO_LARGE');
  assert.equal(tooBig.rejected, true);
  assert.equal(handled, 1, 'none of the oversized/invalid payloads reached handle');
});

test('disconnect fails pending transiently, next call reconnects without replay, timeout is transient', async (t) => {
  const held = [];
  const heldResolvers = [];
  let neverResolve = null;
  const hub = await startHub(t, {
    handle: async (_machineId, _op, body) => {
      if (body.mode === 'hold') {
        held.push(body.n);
        await new Promise((resolve) => heldResolvers.push(resolve));
        return { ok: true, n: body.n };
      }
      if (body.mode === 'never') {
        await new Promise((resolve) => { neverResolve = resolve; });
        return { ok: true };
      }
      return { ok: true, value: body.v };
    },
  });
  const proxy = await startProxy(t, hub.port);
  const client = createSocket({ baseUrl: `http://127.0.0.1:${proxy.port}`, token: TOKEN });
  t.after(() => {
    client.close();
    for (const resolve of heldResolvers.splice(0)) resolve();
    neverResolve?.();
  });

  const p1 = client.call('pull', { mode: 'hold', n: 1 }, { timeoutMs: 5000 });
  const p2 = client.call('pull', { mode: 'hold', n: 2 }, { timeoutMs: 5000 });
  const disconnected = (error) => error instanceof Error && error.transient === true
    && error.rejected === false && error.aborted === false && error.status === null;
  const r1 = assert.rejects(p1, disconnected);
  const r2 = assert.rejects(p2, disconnected);
  await waitFor(() => held.length === 2);
  proxy.cut();
  await Promise.all([r1, r2]);
  await waitFor(() => hub.hub.online('m1') === false);

  assert.deepEqual(await client.call('health', { v: 7 }, { timeoutMs: 3000 }), { ok: true, value: 7 });
  assert.deepEqual(held, [1, 2], 'no replay of unacknowledged packets after reconnect');
  assert.equal(hub.hub.online('m1'), true);

  const timed = await client.call('renew', { mode: 'never' }, { timeoutMs: 30 }).then(() => null, (caught) => caught);
  assert.ok(timed instanceof Error);
  assert.equal(timed.code, 'TIMEOUT');
  assert.equal(timed.transient, true);
  assert.equal(timed.rejected, false);
  assert.equal(timed.aborted, false);
  assert.equal(timed.status, null);
  assert.deepEqual(await client.call('health', { v: 8 }, { timeoutMs: 3000 }), { ok: true, value: 8 });
});

test('AbortSignal abort and late ACK settle at most once; client close and server close clean up', async (t) => {
  const held = [];
  const releases = [];
  const hub = await startHub(t, {
    handle: async (_machineId, _op, body) => {
      if (body.mode === 'hold') {
        held.push(body.n);
        await new Promise((resolve) => releases.push(resolve));
        return { ok: true, n: body.n };
      }
      return { ok: true };
    },
  });
  t.after(() => { for (const release of releases.splice(0)) release(); });

  const client = createSocket({ baseUrl: hub.baseUrl, token: TOKEN });
  t.after(() => client.close());

  // AbortSignal 竞争晚到 ACK
  const ac = new AbortController();
  const abortedP = client.call('renew', { mode: 'hold', n: 99 }, { timeoutMs: 5000, signal: ac.signal });
  const abortedAssert = assert.rejects(abortedP, (e) => e.aborted === true && e.code === 'ABORTED');
  await waitFor(() => held.includes(99));
  ac.abort();
  await abortedAssert;
  for (const r of releases.splice(0)) r();
  await new Promise((r) => setTimeout(r, 50));

  const pending = client.call('renew', { mode: 'hold', n: 1 }, { timeoutMs: 5000 });
  const rejected = assert.rejects(pending, (error) => error instanceof Error
    && error.aborted === true && error.code === 'CLOSED' && error.status === null);
  await waitFor(() => held.includes(1));
  client.close();
  await rejected;
  const afterClose = await client.call('health', {}, { timeoutMs: 1000 }).then(() => null, (caught) => caught);
  assert.ok(afterClose instanceof Error);
  assert.equal(afterClose.aborted, true);
  assert.equal(afterClose.code, 'CLOSED');
  await waitFor(() => hub.hub.online('m1') === false);
  client.close();

  const live = createSocket({ baseUrl: hub.baseUrl, token: TOKEN });
  t.after(() => live.close());
  assert.deepEqual(await live.call('health', {}, { timeoutMs: 2000 }), { ok: true });
  const serverPending = live.call('renew', { mode: 'hold', n: 2 }, { timeoutMs: 5000 });
  const serverRejected = assert.rejects(serverPending, (error) => error instanceof Error
    && error.transient === true && error.aborted === false);
  await waitFor(() => held.includes(2));
  assert.equal(hub.hub.online('m1'), true);
  hub.hub.close();
  assert.equal(hub.hub.online('m1'), false);
  await serverRejected;
  hub.hub.close();
  const offline = await live.call('health', {}, { timeoutMs: 800 }).then(() => true, () => false);
  assert.equal(offline, false);
});

test('sub-path prefix (external /testhub/v1/agent/io -> stripped to /v1/agent/io) roundtrips six events', async (t) => {
  const seenOps = [];
  const hub = await startHub(t, {
    handle: async (machineId, op, body) => { seenOps.push(op); return { ok: true, machineId, op, echo: body.v }; },
  });
  // 纯 TCP 字节转发代理：仅在首个请求行把 /testhub/ 剥成 /，不监听/处理任何 WebSocket 协议事件
  const server = net.createServer((client) => {
    const upstream = net.connect(hub.port, '127.0.0.1');
    let first = true;
    client.on('data', (chunk) => {
      if (first) {
        first = false;
        const text = chunk.toString('latin1').replace(/^([A-Z]+) \/testhub\//, '$1 /');
        upstream.write(Buffer.from(text, 'latin1'));
      } else {
        upstream.write(chunk);
      }
    });
    upstream.on('data', (chunk) => client.write(chunk));
    const done = () => { client.destroy(); upstream.destroy(); };
    client.on('error', done);
    upstream.on('error', done);
    client.on('close', done);
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));

  const client = createSocket({ baseUrl: `http://127.0.0.1:${server.address().port}/testhub/`, token: TOKEN });
  t.after(() => client.close());
  for (const op of ['health', 'pull', 'accept', 'started', 'renew', 'done']) {
    const res = await client.call(op, { v: op }, { timeoutMs: 3000 });
    assert.equal(res.ok, true);
    assert.equal(res.op, op);
  }
  assert.deepEqual(seenOps, ['health', 'pull', 'accept', 'started', 'renew', 'done']);
});
