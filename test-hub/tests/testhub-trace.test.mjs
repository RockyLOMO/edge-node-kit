import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { io as socketIOClient } from '../vendor/socketio-client.mjs';
import { attachSocket, createSocket } from '../socket.mjs';
import { createUnitRunner, runAgent } from '../testagent/agent.mjs';
import { runCli } from '../cli.mjs';
import { start } from '../server.mjs';
import { currentTraceId, newTraceId, normalizeTraceId, runWithTrace, traceLogPrefix } from '../trace-context.mjs';

const TRACE_RE = /^[0-9a-f]{32}$/;
const hexToken = (bytes = 32) => randomBytes(bytes).toString('hex');

const tempDir = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'testhub-trace-'));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* ignore */ } });
  return dir;
};

async function startSocketHub(t, handle) {
  const server = createServer((_req, res) => { res.writeHead(404); res.end('{}'); });
  const hub = attachSocket(server, {
    authenticate: (req) => {
      const auth = req.headers?.authorization;
      if (typeof auth === 'string' && auth.startsWith('Bearer ') && auth.slice(7)) return 'm1';
      const err = new Error('unauthorized'); err.status = 401; throw err;
    },
    handle,
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    hub.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });
  return { baseUrl: `http://127.0.0.1:${server.address().port}` };
}

function emitAck(client, event, payload, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('ack timeout')), timeoutMs);
    client.emit(event, payload, (reply) => { clearTimeout(timer); resolve(reply); });
  });
}

test('A-02 test-hub trace-context 契约向量与 32 路并发 ALS 隔离', async () => {
  assert.equal(normalizeTraceId('7DE29E6FB9404E1D9765B7B9FCB48860'), '7de29e6fb9404e1d9765b7b9fcb48860');
  assert.equal(normalizeTraceId('0123456789ABCDEF'), '0123456789abcdef');
  for (const bad of ['', ' ', '0'.repeat(16), '0'.repeat(32), 'z'.repeat(32), 'a'.repeat(64), `${'a'.repeat(16)},${'b'.repeat(16)}`, ['a'.repeat(32)], 42, null, undefined, {}]) {
    assert.equal(normalizeTraceId(bad), undefined);
  }
  assert.match(newTraceId(), TRACE_RE);
  assert.equal(currentTraceId(), undefined);
  assert.equal(traceLogPrefix(), '');

  const ids = Array.from({ length: 32 }, () => newTraceId());
  const results = await Promise.all(ids.map(async (id, i) => runWithTrace(id, async () => {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 1 + (i % 5)));
    assert.equal(currentTraceId(), id);
    assert.equal(traceLogPrefix(), `[traceId=${id}] `);
    if (i % 3 === 0) {
      await assert.rejects(runWithTrace(id, async () => { throw new Error('inner'); }));
    }
    assert.equal(currentTraceId(), id);
    return currentTraceId();
  })));
  assert.deepEqual(results, ids);
  assert.equal(currentTraceId(), undefined);
  assert.equal(traceLogPrefix(), '');
  runWithTrace('bad', () => assert.match(currentTraceId(), TRACE_RE));
  assert.equal(currentTraceId(), undefined);
});

test('A-04 socket 六种事件：传输层 traceId 写入/剥离、原 body 不可变、ACK 不变、并发不串号', async (t) => {
  const seen = [];
  const { baseUrl } = await startSocketHub(t, async (machineId, op, body) => {
    const before = currentTraceId();
    assert.equal('traceId' in body, false, '业务 handle 不得看到 traceId 字段');
    await new Promise((resolve) => setTimeout(resolve, 2));
    assert.equal(currentTraceId(), before, 'await 后 traceId 保持不变');
    seen.push({ machineId, op, body: structuredClone(body), traceId: before });
    return { ok: true, op, marker: body.marker ?? null };
  });

  const token = hexToken();
  const client = createSocket({ baseUrl, token });
  t.after(() => client.close());

  const ops = ['health', 'pull', 'accept', 'started', 'renew', 'done'];
  for (const [index, op] of ops.entries()) {
    const tid = `0123456789abcdef0123456789abcd${String(index).padStart(2, '0')}`;
    const payload = { sessionId: randomUUID(), marker: op };
    const beforeJson = JSON.stringify(payload);
    const reply = await runWithTrace(tid, () => client.call(op, payload));
    assert.deepEqual(reply, { ok: true, op, marker: op }, `ACK 形状不变 (${op})`);
    assert.equal(JSON.stringify(payload), beforeJson, '调用方原 body 不可变');
  }
  assert.equal(seen.length, 6);
  for (let i = 0; i < 6; i++) {
    assert.equal(seen[i].machineId, 'm1');
    assert.equal(seen[i].op, ops[i]);
    assert.equal(seen[i].traceId, `0123456789abcdef0123456789abcd${String(i).padStart(2, '0')}`);
    assert.deepEqual(seen[i].body, { sessionId: seen[i].body.sessionId, marker: ops[i] });
  }

  seen.length = 0;
  await Promise.all([
    runWithTrace('1111111111111111111111111111111a', () => client.call('renew', { marker: 'A' })),
    runWithTrace('2222222222222222222222222222222b', () => client.call('renew', { marker: 'B' })),
  ]);
  assert.equal(seen.length, 2);
  assert.equal(seen.find((entry) => entry.body.marker === 'A').traceId, '1111111111111111111111111111111a');
  assert.equal(seen.find((entry) => entry.body.marker === 'B').traceId, '2222222222222222222222222222222b');

  seen.length = 0;
  const reply = await client.call('pull', { marker: 'spoof', traceId: 'spoofed-value' });
  assert.equal(reply.ok, true);
  assert.equal(seen[0].body.marker, 'spoof');
  assert.equal('traceId' in seen[0].body, false);
  assert.match(seen[0].traceId, TRACE_RE);

  seen.length = 0;
  const raw = socketIOClient(baseUrl, {
    path: '/v1/agent/io', transports: ['websocket'], reconnection: false, timeout: 2000,
    extraHeaders: { authorization: `Bearer ${token}` }, perMessageDeflate: false,
  });
  t.after(() => { try { raw.disconnect(); } catch { /* ignore */ } });
  await new Promise((resolve, reject) => { raw.once('connect', resolve); raw.once('connect_error', reject); });

  assert.equal((await emitAck(raw, 'agent:health', { sessionId: randomUUID(), marker: 'legacy' })).data?.ok, true);
  assert.match(seen.at(-1).traceId, TRACE_RE);

  assert.equal((await emitAck(raw, 'agent:health', { sessionId: randomUUID(), marker: 'upper', traceId: 'ABCDEF0123456789ABCDEF0123456789' })).data?.ok, true);
  assert.equal(seen.at(-1).traceId, 'abcdef0123456789abcdef0123456789');
  assert.equal('traceId' in seen.at(-1).body, false);

  assert.equal((await emitAck(raw, 'agent:health', { sessionId: randomUUID(), marker: 'bad', traceId: 'bad,id' })).data?.ok, true);
  assert.match(seen.at(-1).traceId, TRACE_RE);

  seen.length = 0;
  const bigItems = Array.from({ length: 65 }, () => 'x'.repeat(4032));
  const wireBytes = Buffer.byteLength(JSON.stringify({ event: 'agent:health', body: { items: bigItems, traceId: newTraceId() } }));
  assert.ok(wireBytes > 262_144 && wireBytes < 262_900, `构造测试包字节数=${wireBytes}`);
  await assert.rejects(client.call('health', { items: bigItems }), (err) => err?.status === 413);
  assert.equal(seen.length, 0);
  const tooBigReply = await emitAck(raw, 'agent:health', { items: bigItems });
  assert.equal(tooBigReply.type, 'error');
  assert.equal(tooBigReply.status, 413);
  assert.equal(seen.length, 0, '超限报文不进入业务 handle');
});

test('A-05 并发 runOffer 各自 traceId 稳定且不同，accept 重试与 started/done 同 ID', async (t) => {
  const dir = tempDir(t);
  const calls = [];
  let offerARetried = false;
  const postApi = async (path, body) => {
    const traceId = currentTraceId();
    const isRetryTarget = path === '/v1/agent/accept' && body?.ledgerUnitId === 'a'.repeat(64) && !offerARetried;
    calls.push({ path, unit: body?.ledgerUnitId, traceId, threw: isRetryTarget });
    if (isRetryTarget) {
      offerARetried = true;
      throw Object.assign(new Error('transient net drop'), { code: 'NETWORK', transient: true });
    }
    return { ok: true };
  };

  const runner = createUnitRunner({
    config: { url: 'http://127.0.0.1:9876/testhub', token: hexToken(), machineId: 'm-trace', dir, repos: {} },
    baseUrl: 'http://127.0.0.1:9876/testhub',
    postApi,
    leasePool: { run: (fn) => fn({}), async close() {} },
    log: () => {},
    deps: {
      prepare: async () => dir,
      commandFor: () => ({ exe: process.execPath, args: ['-e', 'setTimeout(()=>process.exit(0), 60)'] }),
    },
  });
  t.after(async () => { await runner.stopAll({ force: true }); });

  const base = { epoch: 1, attempt: 1, token: hexToken(), repo: 'demo', branch: 'main', sha: 'b'.repeat(40), file: 'ok.test.mjs', kind: 'node', delivery: 'auto' };
  const offerA = { ...base, ledgerUnitId: 'a'.repeat(64) };
  const offerB = { ...base, ledgerUnitId: 'b'.repeat(64) };
  await Promise.all([runner.runOffer(offerA), runner.runOffer(offerB)]);

  const aCalls = calls.filter((c) => c.unit === offerA.ledgerUnitId);
  const bCalls = calls.filter((c) => c.unit === offerB.ledgerUnitId);
  assert.ok(aCalls.length >= 4 && bCalls.length >= 3, `calls=${JSON.stringify(calls)}`);
  const aIds = new Set(aCalls.map((c) => c.traceId));
  const bIds = new Set(bCalls.map((c) => c.traceId));
  assert.equal(aIds.size, 1, 'offer A 的 accept 重试/started/done 共用一个 traceId');
  assert.equal(bIds.size, 1, 'offer B 的 accept/started/done 共用一个 traceId');
  assert.match([...aIds][0], TRACE_RE);
  assert.notEqual([...aIds][0], [...bIds][0], '并发 offer traceId 不串号');
  assert.equal(currentTraceId(), undefined);
});

test('A-05 runAgent 重连补发 health 使用独立 traceId，不继承当前单元 traceId', async (t) => {
  const dir = tempDir(t);
  const calls = [];
  let epochBroken = false;
  let epochDroppedAccept = false;
  const rpc = {
    async call(op) {
      // 与真实 createSocket.call 一致：作用域内有 ID 用作用域的，没有则生成新 ID
      const ambient = currentTraceId();
      const traceId = ambient || newTraceId();
      const willDrop = op === 'accept' && !epochDroppedAccept;
      if (willDrop) epochDroppedAccept = true;
      calls.push({ op, ambient, traceId, dropped: willDrop });
      if (op === 'health') return { ok: true };
      if (op === 'pull') {
        if (!epochBroken) {
          epochBroken = true;
          return {
            ok: true,
            offers: [{ ledgerUnitId: 'c'.repeat(64), epoch: 1, attempt: 1, token: hexToken(), repo: 'demo', branch: 'main', sha: 'b'.repeat(40), file: 'ok.test.mjs', kind: 'node', delivery: 'auto' }],
          };
        }
        return { ok: true, offers: [] };
      }
      if (willDrop) throw Object.assign(new Error('socket lost'), { code: 'DISCONNECTED', transient: true });
      return { ok: true };
    },
    close() {},
  };

  const controller = new AbortController();
  const done = runAgent({
    url: 'http://127.0.0.1:9876/testhub', token: hexToken(), machineId: 'm-gate', dir, repos: { demo: { path: dir, profile: 'node' } },
  }, false, {
    rpc,
    signal: controller.signal,
    detectGpu: async () => null,
    prepare: async () => dir,
    commandFor: () => ({ exe: process.execPath, args: ['-e', 'setTimeout(()=>process.exit(0), 30)'] }),
    leasePool: { run: (fn) => fn({}), async close() {} },
  });

  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (calls.some((c) => c.op === 'accept' && !c.dropped && c.traceId)) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  controller.abort();
  await done;

  const dropIdx = calls.findIndex((c) => c.dropped);
  assert.ok(dropIdx >= 0, '应发生一次断链 accept');
  const afterDrop = calls.slice(dropIdx + 1);
  const gateHealth = afterDrop.find((c) => c.op === 'health');
  const nextAccept = afterDrop.find((c) => c.op === 'accept');
  assert.ok(gateHealth && nextAccept, `断链后重试 accept 前必须补发一次 health: ${JSON.stringify(calls)}`);
  assert.ok(afterDrop.indexOf(gateHealth) < afterDrop.indexOf(nextAccept), '补发 health 必须先于重试 accept');
  assert.match(gateHealth.traceId, TRACE_RE);
  assert.equal(nextAccept.op, 'accept');
  assert.ok(nextAccept.ambient, '单元内 accept 应在 runOffer ALS 作用域中');
  assert.notEqual(gateHealth.ambient, nextAccept.ambient, '重连补发 health 不得继承当前单元 traceId');
  assert.notEqual(gateHealth.traceId, calls[0].traceId, '重连补发 health 不沿用上次 health 的 ID');
});

test('A-06 CLI 单次命令 HTTP 与二进制请求共享同一 traceId、跨命令不同，stdout/退出码/脱敏不变', async (t) => {
  const dir = tempDir(t);
  const cfgPath = join(dir, 'cli.json');
  const adminToken = hexToken();
  writeFileSync(cfgPath, JSON.stringify({ url: 'http://127.0.0.1:17471/testhub', adminToken }));

  const seenHeaders = [];
  const fetchImpl = async (url, options = {}) => {
    const u = String(url);
    seenHeaders.push({ url: u, traceId: options.headers?.['x-b3-traceid'], auth: options.headers?.authorization });
    if (u.includes('/evidence/')) return new Response(Buffer.from('evidence-content'), { status: 200 });
    if (u.endsWith('/evidence')) return new Response(JSON.stringify({ files: [{ name: 'error.txt' }] }), { status: 200 });
    if (u.includes('/v1/jobs/')) {
      return new Response(JSON.stringify({ status: 'failed', units: [{ unitId: 'u1', state: 'failed', file: 'a.test.mjs' }] }), { status: 200 });
    }
    return new Response(JSON.stringify([{ machineId: 'm1', labels: [] }]), { status: 200 });
  };

  let out1 = '', err1 = '';
  const code1 = await runCli(['evidence', randomUUID(), '--unit', 'u1', '--out', join(dir, 'ev')], {
    env: { ...process.env, TESTHUB_CONFIG: cfgPath }, fetch: fetchImpl,
    stdout: (s) => { out1 += s; }, stderr: (s) => { err1 += s; },
  });
  assert.equal(code1, 0, `stderr=${err1}`);
  assert.equal(err1, '');
  assert.equal(JSON.parse(out1).files, 1);
  assert.ok(seenHeaders.length >= 3, '包含 JSON 请求与二进制下载请求');
  assert.ok(seenHeaders.every((h) => h.traceId && h.traceId === seenHeaders[0].traceId), '同一次 CLI 命令所有请求共享一个 traceId');
  assert.match(seenHeaders[0].traceId, TRACE_RE);
  assert.ok(seenHeaders.every((h) => h.auth === `Bearer ${adminToken}`), 'Authorization 头保持不变');
  assert.ok(!out1.includes(seenHeaders[0].traceId), 'stdout JSON 不混入 traceId');

  let out2 = '', err2 = '';
  const code2 = await runCli(['nodes'], {
    env: { ...process.env, TESTHUB_CONFIG: cfgPath }, fetch: fetchImpl,
    stdout: (s) => { out2 += s; }, stderr: (s) => { err2 += s; },
  });
  assert.equal(code2, 0, `stderr=${err2}`);
  assert.ok(seenHeaders.at(-1).traceId !== seenHeaders[0].traceId, '第二次命令生成新 traceId');

  const failFetch = async () => new Response(JSON.stringify({ code: 'INTERNAL', error: 'boom' }), { status: 500 });
  let out3 = '', err3 = '';
  const code3 = await runCli(['nodes'], {
    env: { ...process.env, TESTHUB_CONFIG: cfgPath }, fetch: failFetch,
    stdout: (s) => { out3 += s; }, stderr: (s) => { err3 += s; },
  });
  assert.equal(code3, 2);
  assert.equal(out3, '');
  const errObj = JSON.parse(err3);
  assert.equal(errObj.ok, false);
  assert.equal(errObj.status, 500);
  assert.ok(!err3.includes(adminToken));
  assert.equal(existsSync(join(dir, 'ev')), true);
});

test('A-04/A-06 Hub HTTP 与 Socket：x-b3-traceid 头、失败安全摘要、低频 op 日志、health 成功不打新日志', async (t) => {
  const dir = tempDir(t);
  const adminToken = hexToken(), agentToken = hexToken();
  const svc = await start({ dir, port: 0, adminToken, agents: { m1: agentToken }, repos: {} });
  t.after(async () => { await svc.close(); });
  const baseUrl = `http://127.0.0.1:${svc.server.address().port}`;

  const errLines = [];
  const origErr = console.error;
  console.error = (...args) => { errLines.push(args.map(String).join(' ')); };

  try {
    const h1 = await fetch(`${baseUrl}/healthz`);
    assert.equal(h1.status, 200);
    assert.match(h1.headers.get('x-b3-traceid'), TRACE_RE);
    assert.deepEqual(await h1.json(), { ok: true });

    const h2 = await fetch(`${baseUrl}/healthz`, { headers: { 'x-b3-traceid': '7DE29E6FB9404E1D9765B7B9FCB48860' } });
    assert.equal(h2.headers.get('x-b3-traceid'), '7de29e6fb9404e1d9765b7b9fcb48860');

    const h3 = await fetch(`${baseUrl}/healthz`, { headers: { 'x-b3-traceid': 'not-a-valid-trace' } });
    assert.match(h3.headers.get('x-b3-traceid'), TRACE_RE);
    assert.notEqual(h3.headers.get('x-b3-traceid'), 'not-a-valid-trace');

    const secretQuery = 'supersecretqueryvalue';
    const u401 = await fetch(`${baseUrl}/v1/nodes?probe=${secretQuery}`, { headers: { 'x-b3-traceid': '11112222333344445555666677778888' } });
    assert.equal(u401.status, 401);
    assert.equal(u401.headers.get('x-b3-traceid'), '11112222333344445555666677778888');
    await u401.json();

    const rpc = createSocket({ baseUrl, token: agentToken });
    t.after(() => rpc.close());
    await rpc.call('health', { sessionId: randomUUID(), cpuPercent: 5 });
    await runWithTrace('7de29e6fb9404e1d9765b7b9fcb48860', () => rpc.call('health', { sessionId: randomUUID(), cpuPercent: 5 }));
    await runWithTrace('7de29e6fb9404e1d9765b7b9fcb48860', () =>
      rpc.call('accept', { sessionId: randomUUID(), ledgerUnitId: 'unit-trace-1', epoch: 0, attempt: 1, token: hexToken() }).catch(() => null));

    const joined = errLines.join('\n');
    const httpFailLines = errLines.filter((line) => line.includes('service=hub') && line.includes('status=401'));
    assert.ok(httpFailLines.some((line) => line.includes('[traceId=11112222333344445555666677778888]')), `HTTP 失败摘要需带 traceId: ${joined}`);
    for (const line of httpFailLines) {
      assert.ok(line.includes('method=GET'));
      assert.ok(line.includes('code='));
      assert.ok(!line.includes(secretQuery), '失败日志绝不输出 URL query');
      assert.ok(!line.includes(adminToken));
    }
    const acceptLines = errLines.filter((line) => line.includes('op=accept'));
    assert.ok(acceptLines.some((line) => line.includes('[traceId=7de29e6fb9404e1d9765b7b9fcb48860]') && line.includes('unit=unit-trace-1') && line.includes('status=')));
    assert.ok(!errLines.some((line) => line.includes('op=health') || line.includes('op=renew')), 'health/renew 不打新增 op 日志');
  } finally {
    console.error = origErr;
  }
});
