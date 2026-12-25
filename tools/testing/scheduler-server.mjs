/**
 * 71 号 T-03 协调端 HTTP 控制服务（§3.2）：只监听 127.0.0.1 临时端口，Bearer 鉴权，单帧 ≤ frameMaxBytes（默认 64 KiB）。
 *
 * 信封：{ version: 1, runId, machineId, sessionId, seq, kind, payload }
 * 响应：{ kind: 'ack', ackOfSeq, code, payload: { ... } }
 * - 重复 seq 只重发已缓存的确认（不重复改账本）；缺号回 409 { code: 'SEQ_GAP', expectedSeq }；
 * - 未先 ready 的未知会话（如协调端重启后旧宿主继续 pull）回 409 STALE_LEASE，宿主据此停领并按原流程收尾自停；
 * - 业务拒绝（预留过期、accept 冲突、重复 done）用 HTTP 200 + payload.ok=false/code 表达，避免宿主无意义重试；
 * - /v1/done 在账本把完整结果 fsync 落盘并结算事件落盘后才返回 ack。
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_SCHEDULER_POLICY, SCHEDULER_ERRORS, SchedulerPolicyError } from './scheduler-policy.mjs';

const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');
const MAX_ARTIFACT_CHUNKS = 512;
const MAX_ARTIFACT_CHUNK_BYTES = 48 * 1024;
const MAX_TRACKED_ARTIFACTS = 64;

const ROUTES = new Map([
  ['/v1/ready', 'ready'],
  ['/v1/pull', 'pull'],
  ['/v1/accept', 'accept'],
  ['/v1/release', 'release'],
  ['/v1/started', 'started'],
  ['/v1/sample', 'sample'],
  ['/v1/artifact', 'artifact'],
  ['/v1/done', 'done'],
  ['/v1/bye', 'bye'],
]);

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function safeEqualText(a, b) {
  const left = Buffer.from(String(a ?? ''), 'utf8');
  const right = Buffer.from(String(b ?? ''), 'utf8');
  if (left.length !== right.length || !left.length) return false;
  return timingSafeEqual(left, right);
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > maxBytes) {
        done = true;
        reject(Object.assign(new Error('frame too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } });
    req.on('error', (error) => { if (!done) { done = true; reject(error); } });
  });
}

export async function createSchedulerControlServer({
  ledger, authToken, requestId = null, runId, policy = DEFAULT_SCHEDULER_POLICY, logger = () => {}, artifactDir = null,
} = {}) {
  if (!ledger) throw new Error('scheduler control server requires a ledger');
  if (!authToken || String(authToken).length < 16) throw new Error('scheduler control server requires a strong authToken');
  if (!runId) throw new Error('scheduler control server requires runId');
  const frameMaxBytes = policy?.dispatch?.frameMaxBytes ?? 64 * 1024;

  const sessions = new Map();          // `${machineId}|${sessionId}` -> { nextSeq, responses: Map<number, object> }
  const partialArtifacts = new Map();  // artifactId -> { total, finalSha256, chunks: Map<number, Buffer>, received, touchedAt }
  const completedArtifacts = new Map();// artifactId -> { rawText, json, sha256, touchedAt }

  const rememberResponse = (session, seq, body) => {
    session.responses.set(seq, body);
    while (session.responses.size > 64) session.responses.delete(session.responses.keys().next().value);
  };

  const pruneArtifacts = (now) => {
    for (const [id, entry] of partialArtifacts) {
      if (now - entry.touchedAt > 10 * 60_000) partialArtifacts.delete(id);
    }
    while (completedArtifacts.size > MAX_TRACKED_ARTIFACTS) completedArtifacts.delete(completedArtifacts.keys().next().value);
  };

  async function handleRoute(kind, frame) {
    const { machineId, sessionId, payload } = frame;
    switch (kind) {
      case 'ready': {
        const ledgerMachine = ledger.machineReady({
          machineId, sessionId,
          bootId: payload.bootId ?? payload.hostInfo?.bootId ?? null,
          hostInfo: { ...(payload.hostInfo ?? {}), selfStop: payload.hostInfo?.selfStop !== false },
          isLocal: payload.isLocal === true || machineId === 'local',
          speedFactor: payload.speedFactor ?? 1,
          hardwareKey: payload.hardwareKey ?? null,
          context: payload.context ?? null,
        });
        logger(`Host ready ${machineId} session=${sessionId.slice(0, 18)} cpus=${ledgerMachine.hostInfo?.cpus ?? '?'} totalMemMb=${ledgerMachine.hostInfo?.totalMemMb ?? '?'}`);
        return { payload: { ok: true, policyHash: policy.policyHash ?? ledger.state?.policyHash ?? null, policyVersion: policy.policyVersion, protocolVersion: policy.protocolVersion ?? 1, serverTime: Date.now() } };
      }

      case 'pull': {
        const snap = ledger.machineSnapshot({ machineId, sessionId, snapshot: payload.resourceSnapshot ?? {}, receivedAt: Date.now() });
        const renew = ledger.renewGrants({ machineId, sessionId, grants: Array.isArray(payload.grants) ? payload.grants.slice(0, 256) : [] });
        const grants = [...renew.renewed, ...renew.stale];
        const stop = (requestId ? ledger.getRequestStatus(requestId).done : false) || Boolean(ledger.fault);
        let offered = { offers: [], reason: stop ? 'stopped' : 'snapshot-invalid' };
        if (snap.ok && !stop) {
          offered = ledger.offerUnits({
            machineId, sessionId,
            freeSlots: Number.isFinite(Number(payload.freeSlots)) ? Number(payload.freeSlots) : 0,
            maxOffers: Number.isFinite(Number(payload.maxOffers)) ? Number(payload.maxOffers) : Number(payload.freeSlots ?? 1),
            prefetch: Number.isInteger(payload.prefetch) ? payload.prefetch : 0,
          });
        } else if (!snap.ok) {
          offered = { offers: [], reason: snap.code ?? SCHEDULER_ERRORS.INVALID_SAMPLE };
        }
        const cancelIds = [...new Set(renew.stale.map((entry) => entry.ledgerUnitId))];
        return {
          payload: {
            ok: snap.ok, code: snap.ok ? null : snap.code,
            offers: offered.offers ?? [], grants, cancelLedgerUnitIds: cancelIds,
            stop, reason: offered.reason ?? null,
            requestStatus: requestId ? ledger.getRequestStatus(requestId) : null,
            machineReason: ledger.getMachine?.(machineId)?.reason ?? null,
            serverTime: Date.now(),
          },
        };      }

      case 'accept': {
        const res = ledger.acceptOffer({
          machineId, sessionId, ledgerUnitId: String(payload.ledgerUnitId ?? ''),
          epoch: Number(payload.epoch), token: String(payload.token ?? ''),
          reservation: isPlainObject(payload.reservation) ? payload.reservation : {},
          timeoutMs: Number.isFinite(Number(payload.timeoutMs)) ? Number(payload.timeoutMs) : null,
        });
        return { payload: { ok: res.ok === true, code: res.code ?? null, ack: res.ack ?? null, duplicate: res.duplicate === true } };
      }

      case 'release': {
        const res = ledger.releaseOffer({
          machineId, sessionId, ledgerUnitId: String(payload.ledgerUnitId ?? ''),
          epoch: Number(payload.epoch), token: String(payload.token ?? ''), reason: payload.reason ?? 'host declined',
        });
        return { payload: { ok: res.ok === true, code: res.code ?? null } };
      }

      case 'started': {
        const res = ledger.noteStarted({
          machineId, ledgerUnitId: String(payload.ledgerUnitId ?? ''), epoch: Number(payload.epoch),
          token: String(payload.token ?? ''), pid: Number.isInteger(payload.pid) ? payload.pid : null,
          processStartedAt: Number.isFinite(Number(payload.processStartedAt)) ? Number(payload.processStartedAt) : null,
        });
        return { payload: { ok: res.ok === true, code: res.code ?? null } };
      }

      case 'sample': {
        const res = ledger.reportSample({ machineId, ledgerUnitId: String(payload.ledgerUnitId ?? ''), epoch: Number(payload.epoch), sample: isPlainObject(payload.sample) ? payload.sample : {} });
        return { payload: { ok: res.ok === true, code: res.code ?? null } };
      }

      case 'artifact': {
        const artifactId = String(payload.artifactId ?? '');
        const total = Number(payload.total);
        const index = Number(payload.index);
        if (!/^[0-9a-f]{16,64}$/.test(artifactId) || !Number.isInteger(total) || total < 1 || total > MAX_ARTIFACT_CHUNKS
          || !Number.isInteger(index) || index < 0 || index >= total || typeof payload.dataBase64 !== 'string') {
          return { payload: { ok: false, code: SCHEDULER_ERRORS.INVALID_SAMPLE } };
        }
        const bytes = Buffer.from(payload.dataBase64, 'base64');
        if (!bytes.length || bytes.length > MAX_ARTIFACT_CHUNK_BYTES || sha256Hex(bytes) !== payload.sha256OfChunk) {
          return { payload: { ok: false, code: SCHEDULER_ERRORS.INVALID_SAMPLE } };
        }
        pruneArtifacts(Date.now());
        let entry = partialArtifacts.get(artifactId);
        if (!entry) {
          entry = { total, finalSha256: String(payload.finalSha256 ?? ''), chunks: new Map(), received: 0, touchedAt: Date.now() };
          partialArtifacts.set(artifactId, entry);
        }
        entry.touchedAt = Date.now();
        if (entry.total !== total) return { payload: { ok: false, code: SCHEDULER_ERRORS.INVALID_SAMPLE } };
        if (!entry.chunks.has(index)) {
          entry.chunks.set(index, bytes);
          entry.received += 1;
        }
        if (entry.received === total) {
          const ordered = [];
          for (let i = 0; i < total; i++) {
            const part = entry.chunks.get(i);
            if (!part) return { payload: { ok: true, complete: false } };
            ordered.push(part);
          }
          const buffer = Buffer.concat(ordered);
          const hex = sha256Hex(buffer);
          if (entry.finalSha256 && hex !== entry.finalSha256) {
            partialArtifacts.delete(artifactId);
            return { payload: { ok: false, code: SCHEDULER_ERRORS.EVIDENCE_CONFLICT, complete: false } };
          }
          const rawText = buffer.toString('utf8');
          const json = JSON.parse(rawText);
          partialArtifacts.delete(artifactId);
          completedArtifacts.set(artifactId, { rawText, json, sha256: hex, touchedAt: Date.now() });
          if (artifactDir) {
            try {
              mkdirSync(artifactDir, { recursive: true });
              writeFileSync(join(artifactDir, `${artifactId}.json`), rawText);
            } catch { /* 磁盘缓存失败不影响内存交付 */ }
          }
          return { payload: { ok: true, complete: true, sha256: hex } };
        }
        return { payload: { ok: true, complete: false } };
      }

      case 'done': {
        let result = isPlainObject(payload.result) ? payload.result : null;
        if (!result && payload.artifactId) {
          const artifact = completedArtifacts.get(String(payload.artifactId));
          if (artifact && (!payload.resultSha256 || artifact.sha256 === payload.resultSha256)) result = artifact.json;
        }
        if (!result) {
          return { payload: { ok: false, retryable: true, code: SCHEDULER_ERRORS.INVALID_SAMPLE, outcome: 'ignored', error: 'complete result not available yet' } };
        }
        const res = await ledger.completeUnit({
          machineId, sessionId, ledgerUnitId: String(payload.ledgerUnitId ?? ''),
          epoch: Number(payload.epoch), attempt: Number(payload.attempt), token: String(payload.token ?? ''), result,
        });
        // 不在这里删除 completedArtifacts（已有 MAX_TRACKED_ARTIFACTS LRU 上限）：同一 done 重发（网络重试/重复上报）可能再次引用它做幂等判重
        return {
          payload: {
            ok: res.ok === true, outcome: res.outcome ?? null, unitState: res.unitState ?? null,
            code: res.code ?? null, reason: res.reason ?? null, duplicate: res.duplicate === true, ignored: res.ignored === true, blockRun: res.blockRun === true,
          },
        };
      }

      case 'bye': {
        const summaryArtifactId = /^[0-9a-f]{16,64}$/.test(String(payload.summaryArtifactId ?? '')) ? String(payload.summaryArtifactId) : null;
        const res = ledger.machineSessionEnded({
          machineId, sessionId,
          report: { reportPath: payload.reportPath ?? null, status: payload.status ?? null, exitCode: Number.isInteger(payload.exitCode) ? payload.exitCode : null, summaryArtifactId },
        });
        logger(`Host bye ${machineId} status=${payload.status ?? '?'} exit=${payload.exitCode ?? '?'}`);
        return { payload: { ok: res.ok !== false } };
      }

      default:
        return { status: 404, code: SCHEDULER_ERRORS.POLICY_DENIED, payload: { ok: false, code: SCHEDULER_ERRORS.POLICY_DENIED } };
    }
  }

  const server = createServer(async (req, res) => {
    const sendJson = (status, body) => {
      if (res.writableEnded || res.destroyed) return;
      const text = JSON.stringify(body);
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text), connection: 'close' });
      res.end(text);
    };
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/healthz' && req.method === 'GET') {
        if (!safeEqualText((req.headers.authorization ?? '').replace(/^Bearer\s+/i, ''), authToken)) {
          sendJson(401, { code: SCHEDULER_ERRORS.POLICY_DENIED });
          return;
        }
        sendJson(200, { ok: true, policyVersion: policy.policyVersion, seq: ledger.state?.seq ?? null });
        return;
      }
      const kind = ROUTES.get(url.pathname);
      if (!kind || req.method !== 'POST') {
        sendJson(404, { code: SCHEDULER_ERRORS.POLICY_DENIED, error: 'unknown route' });
        return;
      }
      const header = String(req.headers.authorization ?? '');
      const token = header.startsWith('Bearer ') ? header.slice(7) : '';
      if (!safeEqualText(token, authToken)) {
        sendJson(401, { code: SCHEDULER_ERRORS.POLICY_DENIED, error: 'unauthorized' });
        return;
      }
      let raw;
      try {
        raw = await readBody(req, frameMaxBytes);
      } catch (error) {
        sendJson(error.status === 413 ? 413 : 400, { code: SCHEDULER_ERRORS.POLICY_DENIED, error: 'invalid frame body' });
        return;
      }
      let frame;
      try { frame = JSON.parse(raw.toString('utf8')); } catch { frame = null; }
      if (!isPlainObject(frame) || !isPlainObject(frame.payload)
        || !Number.isInteger(frame.seq) || frame.seq < 1
        || typeof frame.machineId !== 'string' || !frame.machineId
        || typeof frame.sessionId !== 'string' || !frame.sessionId
        || frame.kind !== kind) {
        sendJson(400, { code: SCHEDULER_ERRORS.POLICY_DENIED, error: 'malformed envelope' });
        return;
      }
      if ((policy.protocolVersion ?? 1) !== 1 || frame.version !== (policy.protocolVersion ?? 1)) {
        sendJson(409, { code: SCHEDULER_ERRORS.VERSION_MISMATCH, expectedVersion: policy.protocolVersion ?? 1 });
        return;
      }
      if (frame.runId !== runId) {
        sendJson(409, { code: SCHEDULER_ERRORS.POLICY_DENIED, error: 'runId mismatch' });
        return;
      }

      const sessionKey = `${frame.machineId}|${frame.sessionId}`;
      let session = sessions.get(sessionKey);
      if (!session) {
        if (kind !== 'ready') {
          // 未知会话（协调端重启后旧宿主或伪造会话）：拒绝并给 STALE_LEASE，宿主据此自停，绝不自立新队列
          sendJson(409, { code: SCHEDULER_ERRORS.STALE_LEASE, error: 'unknown session; ready handshake required' });
          return;
        }
        session = { nextSeq: frame.seq, responses: new Map() };
        sessions.set(sessionKey, session);
      }
      if (frame.seq < session.nextSeq) {
        const cached = session.responses.get(frame.seq);
        sendJson(200, cached ?? { kind: 'ack', ackOfSeq: frame.seq, code: null, payload: { ok: true, duplicate: true } });
        return;
      }
      if (frame.seq > session.nextSeq) {
        sendJson(409, { code: 'SEQ_GAP', expectedSeq: session.nextSeq });
        return;
      }

      let outcome;
      try {
        outcome = await handleRoute(kind, frame);
      } catch (error) {
        if (error instanceof SchedulerPolicyError) {
          outcome = { status: 200, code: error.code, payload: { ok: false, code: error.code, error: String(error.message).slice(0, 300) } };
        } else {
          logger(`Control handler error ${kind} on ${frame.machineId}: ${error?.message ?? error}`);
          outcome = { status: 500, code: SCHEDULER_ERRORS.POLICY_DENIED, payload: { ok: false, code: SCHEDULER_ERRORS.POLICY_DENIED } };
        }
      }
      const body = { kind: 'ack', ackOfSeq: frame.seq, code: outcome.code ?? null, payload: outcome.payload ?? { ok: true } };
      session.nextSeq = frame.seq + 1;
      rememberResponse(session, frame.seq, body);
      sendJson(outcome.status ?? 200, body);
    } catch (error) {
      logger(`Control server request error: ${error?.message ?? error}`);
      try { sendJson(500, { code: SCHEDULER_ERRORS.POLICY_DENIED, error: 'internal error' }); } catch { /* 已关闭 */ }
    }
  });

  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;
  await new Promise((resolve, reject) => {
    const onError = (error) => { server.off('listening', onListen); reject(error); };
    const onListen = () => { server.off('error', onError); resolve(); };
    server.once('error', onError);
    server.once('listening', onListen);
    server.listen(0, '127.0.0.1');
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const url = `http://127.0.0.1:${port}`;
  return {
    server, port, url,
    getArtifact: (artifactId) => {
      const id = String(artifactId ?? '');
      if (!/^[0-9a-f]{16,64}$/.test(id)) return null;
      const hit = completedArtifacts.get(id);
      if (hit) return hit.json;
      if (artifactDir) {
        const file = join(artifactDir, `${id}.json`);
        if (existsSync(file)) {
          try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
        }
      }
      return null;
    },
    close: () => new Promise((resolve) => {
      let settled = false;
      const done = () => { if (!settled) { settled = true; resolve(); } };
      try { server.close(done); } catch { done(); }
      server.closeAllConnections?.();
      setTimeout(done, 2000).unref?.();
    }),
  };
}

export default createSchedulerControlServer;
