/**
 * 71 号 TestHub 私有历史：SQLite 保存 30 天每分钟每机 CPU/在跑数与统一测试执行记录（物理机/GA 同构入库搜索）；
 * 终态批次首次发现满 30 天后收口并清理本服务生成的无引用结果文件。
 * 只写 dir 下 history.sqlite；只删 ledger.resultsDir 中带 ledgerUnitId 归属标记的精确文件。
 */
import { lstatSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TERMINAL_UNIT_STATES } from '../tools/testing/scheduler-ledger.mjs';

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const RETENTION_MS = 30 * DAY_MS;
const MAX_SAMPLES = 1440;
const SAFE_UNIT_ID = /^[A-Za-z0-9_][A-Za-z0-9._@#-]{0,199}$/;
const TERMINAL = new Set(TERMINAL_UNIT_STATES);

function rowToRunItem(row) {
  let files = [];
  try { const p = JSON.parse(row.files); if (Array.isArray(p)) files = p.map(String).slice(0, 64); } catch { /* keep */ }
  if (!files.length && row.file) files = [row.file];
  return {
    runKey: row.run_key, unitId: row.unit_id, jobId: row.job_id, attempt: row.attempt,
    machineId: row.machine_id, machineKind: row.machine_kind, status: row.status, state: row.status,
    kind: row.kind, file: row.file, files, branch: row.branch, sha: row.sha,
    startedAt: row.started_at, finishedAt: row.finished_at, durationMs: row.duration_ms,
    totalCount: row.total_count, passedCount: row.passed_count, failedCount: row.failed_count,
    error: row.error, gpuModel: row.gpu_model, externalUrl: row.external_url ?? null, live: false,
  };
}

export class HubHistory {
  #db;
  #ledger;
  #now;
  #closed = false;
  #sampleMinutes = new Map();

  constructor({ dir, ledger, now = () => Date.now() } = {}) {
    if (typeof dir !== 'string' || !dir) throw new TypeError('HubHistory requires a private dir');
    if (!ledger?.state || typeof ledger.closeRequest !== 'function') throw new TypeError('HubHistory requires a SchedulerLedger');
    mkdirSync(dir, { recursive: true });
    this.#ledger = ledger;
    this.#now = now;
    this.#db = new DatabaseSync(join(resolve(dir), 'history.sqlite'));
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS samples (
        machine_id TEXT NOT NULL, minute INTEGER NOT NULL, cpu REAL NOT NULL, running INTEGER NOT NULL,
        PRIMARY KEY (machine_id, minute)
      );
      CREATE TABLE IF NOT EXISTS terminal (
        request_id TEXT PRIMARY KEY, terminal_at INTEGER NOT NULL, retired_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS cleanup (unit_id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS unit_runs (
        run_key TEXT PRIMARY KEY,
        unit_id TEXT NOT NULL,
        job_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        machine_id TEXT NOT NULL,
        machine_kind TEXT NOT NULL,
        status TEXT NOT NULL,
        kind TEXT NOT NULL,
        file TEXT NOT NULL,
        files TEXT NOT NULL,
        branch TEXT,
        sha TEXT,
        started_at INTEGER,
        finished_at INTEGER NOT NULL,
        duration_ms INTEGER,
        total_count INTEGER,
        passed_count INTEGER,
        failed_count INTEGER,
        error TEXT,
        gpu_model TEXT,
        external_url TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_unit_runs_machine ON unit_runs(machine_id, finished_at DESC);
      CREATE INDEX IF NOT EXISTS idx_unit_runs_time ON unit_runs(finished_at DESC);
      CREATE INDEX IF NOT EXISTS idx_unit_runs_status ON unit_runs(status, finished_at DESC);
      CREATE INDEX IF NOT EXISTS idx_unit_runs_kind ON unit_runs(kind, finished_at DESC);
      CREATE INDEX IF NOT EXISTS idx_unit_runs_job_id ON unit_runs(job_id);
    `);
    try { this.#db.exec('ALTER TABLE unit_runs ADD COLUMN external_url TEXT'); } catch { /* 列已存在 */ }
  }

  /** 统一测试执行记录入库（物理机与 GA 同一张表、同一结构）。批量事务写入，幂等 upsert。 */
  recordUnitRuns(rows) {
    if (this.#closed || !Array.isArray(rows) || !rows.length) return 0;
    const stmt = this.#db.prepare(`
      INSERT INTO unit_runs (
        run_key, unit_id, job_id, attempt, machine_id, machine_kind, status, kind, file, files,
        branch, sha, started_at, finished_at, duration_ms, total_count, passed_count, failed_count, error, gpu_model, external_url
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_key) DO UPDATE SET
        job_id = excluded.job_id, status = excluded.status, machine_id = excluded.machine_id, finished_at = excluded.finished_at,
        duration_ms = excluded.duration_ms, total_count = excluded.total_count,
        passed_count = excluded.passed_count, failed_count = excluded.failed_count,
        error = excluded.error, gpu_model = excluded.gpu_model, external_url = excluded.external_url
    `);
    this.#db.exec('BEGIN');
    try {
      for (const r of rows) {
        stmt.run(
          r.runKey, r.unitId, r.jobId, r.attempt, r.machineId, r.machineKind, r.status, r.kind, r.file, JSON.stringify(r.files ?? [r.file]),
          r.branch ?? null, r.sha ?? null, r.startedAt ?? null, r.finishedAt, r.durationMs ?? null,
          r.totalCount ?? null, r.passedCount ?? null, r.failedCount ?? null, r.error ?? null, r.gpuModel ?? null,
          r.externalUrl && /^https:\/\/github\.com\//.test(String(r.externalUrl)) ? String(r.externalUrl).slice(0, 500) : null,
        );
      }
      this.#db.exec('COMMIT');
      return rows.length;
    } catch (error) {
      try { this.#db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }

  /** Hub 统一批次关联某个 GA run 后，把该 run 已落库记录的归属批次键改为统一批号（幂等）。 */
  reassignGaRunJob(runId, jobId) {
    if (this.#closed) return 0;
    const rid = Number(runId);
    if (!Number.isInteger(rid) || rid <= 0 || typeof jobId !== 'string' || !jobId) return 0;
    const fromBatch = `ghci:${rid}`;
    if (fromBatch === jobId) return 0;
    const res = this.#db.prepare('UPDATE unit_runs SET job_id = ? WHERE job_id = ? AND run_key LIKE ?')
      .run(String(jobId).slice(0, 200), fromBatch, `ghci:${rid}:%`);
    return Number(res?.changes ?? 0);
  }

  /** 统一搜索：支持机器 ID（物理机或 GA 槽位）、机器类别（physical/ga）、状态、测试类型与文件/单测关键字子串过滤。 */
  queryUnitRuns({ machineId = '', machineKind = '', status = '', kind = '', q = '', jobId = '', limit = 100, offset = 0 } = {}) {
    if (this.#closed) return { total: 0, items: [] };
    const where = [];
    const params = [];
    if (jobId) { where.push('job_id = ?'); params.push(String(jobId).slice(0, 200)); }
    if (machineId && machineId !== 'all') { where.push('machine_id = ?'); params.push(String(machineId)); }
    if (machineKind === 'physical' || machineKind === 'ga') { where.push('machine_kind = ?'); params.push(machineKind); }
    if (status && status !== 'all') { where.push('status = ?'); params.push(String(status)); }
    if (kind && kind !== 'all') { where.push('kind = ?'); params.push(String(kind)); }
    const kw = String(q ?? '').trim().slice(0, 200);
    if (kw) {
      const like = `%${kw.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')}%`;
      where.push("(file LIKE ? ESCAPE '\\' OR files LIKE ? ESCAPE '\\' OR unit_id LIKE ? ESCAPE '\\' OR job_id LIKE ? ESCAPE '\\' OR IFNULL(branch,'') LIKE ? ESCAPE '\\' OR IFNULL(sha,'') LIKE ? ESCAPE '\\' OR IFNULL(error,'') LIKE ? ESCAPE '\\' OR machine_id LIKE ? ESCAPE '\\')");
      for (let i = 0; i < 8; i++) params.push(like);
    }
    const cond = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const lim = Math.min(500, Math.max(1, Math.trunc(Number(limit) || 100)));
    const off = Math.max(0, Math.trunc(Number(offset) || 0));
    const total = Number(this.#db.prepare(`SELECT COUNT(*) AS n FROM unit_runs ${cond}`).get(...params)?.n ?? 0);
    const rows = this.#db.prepare(`
      SELECT run_key, unit_id, job_id, attempt, machine_id, machine_kind, status, kind, file, files,
             branch, sha, started_at, finished_at, duration_ms, total_count, passed_count, failed_count, error, gpu_model, external_url
      FROM unit_runs ${cond}
      ORDER BY finished_at DESC, attempt DESC
      LIMIT ? OFFSET ?
    `).all(...params, lim, off);
    return { total, items: rows.map(rowToRunItem) };
  }

  /** 估时采样：取每个文件最近最多 20 条通过样本的耗时（ms）与每类 kind 最近最多 200 条通过样本耗时。 */
  queryDurationSamples(files = [], kinds = []) {
    const fileSamples = new Map();
    const kindSamples = new Map();
    if (this.#closed) return { fileSamples, kindSamples };
    const cleanFiles = [...new Set((Array.isArray(files) ? files : []).filter((f) => typeof f === 'string' && f))];
    for (let i = 0; i < cleanFiles.length; i += 100) {
      const chunk = cleanFiles.slice(i, i + 100);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.#db.prepare(`
        SELECT file, duration_ms AS dur FROM unit_runs
        WHERE status = 'passed' AND duration_ms IS NOT NULL AND duration_ms > 0 AND file IN (${placeholders})
        ORDER BY finished_at DESC LIMIT 5000
      `).all(...chunk);
      for (const r of rows) {
        let arr = fileSamples.get(r.file);
        if (!arr) { arr = []; fileSamples.set(r.file, arr); }
        if (arr.length < 20) arr.push(Number(r.dur));
      }
    }
    const cleanKinds = [...new Set((Array.isArray(kinds) ? kinds : []).filter((k) => typeof k === 'string' && k))];
    if (cleanKinds.length) {
      const placeholders = cleanKinds.map(() => '?').join(',');
      const rows = this.#db.prepare(`
        SELECT kind, duration_ms AS dur FROM unit_runs
        WHERE status = 'passed' AND duration_ms IS NOT NULL AND duration_ms > 0 AND kind IN (${placeholders})
        ORDER BY finished_at DESC LIMIT 8000
      `).all(...cleanKinds);
      for (const r of rows) {
        let arr = kindSamples.get(r.kind);
        if (!arr) { arr = []; kindSamples.set(r.kind, arr); }
        if (arr.length < 200) arr.push(Number(r.dur));
      }
    }
    return { fileSamples, kindSamples };
  }

  /** 按批次键 job_id 聚合全部已落库批次（物理批号或 GA 的 ghci:<runId>），供统一批次列表使用（调用方做短时缓存）。 */
  queryUnitBatchSummaries() {
    if (this.#closed) return { items: [] };
    const batchRows = this.#db.prepare(`
      SELECT job_id AS jobId,
             COUNT(*) AS total,
             SUM(CASE WHEN status = 'passed' THEN 1 ELSE 0 END) AS passed,
             SUM(CASE WHEN status IN ('failed','blocked') THEN 1 ELSE 0 END) AS failed,
             SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled,
             SUM(CASE WHEN status NOT IN ('passed','failed','blocked','cancelled') THEN 1 ELSE 0 END) AS active,
             MIN(started_at) AS startedAt,
             MAX(COALESCE(finished_at, started_at)) AS finishedAt,
             MAX(CASE WHEN machine_kind = 'ga' THEN 1 ELSE 0 END) AS hasGa,
             MAX(external_url) AS externalUrl,
             MAX(branch) AS branch,
             MAX(sha) AS sha,
             MAX(kind) AS sampleKind
      FROM unit_runs
      WHERE job_id <> ''
      GROUP BY job_id
    `).all();
    const byJob = new Map(batchRows.map((r) => [String(r.jobId), { ...r, machines: [] }]));
    const mRows = this.#db.prepare(`
      SELECT job_id AS jobId, machine_id AS machineId, machine_kind AS machineKind, MAX(gpu_model) AS gpuModel, COUNT(*) AS count
      FROM unit_runs
      WHERE job_id <> ''
      GROUP BY job_id, machine_id
    `).all();
    for (const m of mRows) {
      const b = byJob.get(String(m.jobId));
      if (b) b.machines.push({ machineId: String(m.machineId), machineKind: String(m.machineKind), gpuModel: m.gpuModel ?? null, count: Number(m.count) || 0 });
    }
    return { items: [...byJob.values()] };
  }

  /** 按文件/错误关键字命中单元所在的批次 ID 集合（整合「测试执行记录搜索」到批次列表）。 */
  searchBatchIdsByKeyword(q) {
    if (this.#closed) return new Set();
    const kw = String(q ?? '').trim().slice(0, 120);
    if (!kw) return new Set();
    const like = `%${kw.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')}%`;
    const rows = this.#db.prepare(`
      SELECT DISTINCT job_id AS jobId FROM unit_runs
      WHERE job_id <> '' AND (file LIKE ? ESCAPE '\\' OR files LIKE ? ESCAPE '\\' OR IFNULL(error, '') LIKE ? ESCAPE '\\')
      LIMIT 2000
    `).all(like, like, like);
    return new Set(rows.map((r) => String(r.jobId)));
  }

  /** 主会话每 2 秒调用：采样限每机每分钟一次，日常清理按天一次，收口只处理到期的终态批次。 */
  tick() {
    if (this.#closed) throw new Error('HubHistory is closed');
    const now = this.#now();
    this.#sample(now);
    this.#purgeSamples(now);
    this.#drainCleanup();
    this.#reconcileTerminals(now);
  }

  /** 返回该机 sinceMs（含）以来最新的至多 1440 条样本，按分钟升序。 */
  samples(machineId, sinceMs = 0) {
    if (this.#closed) throw new Error('HubHistory is closed');
    const since = Number(sinceMs);
    const rows = this.#db.prepare(`
      SELECT minute, cpu, running FROM samples
      WHERE machine_id = ? AND minute >= ?
      ORDER BY minute DESC LIMIT ?
    `).all(String(machineId ?? ''), Number.isFinite(since) ? since : 0, MAX_SAMPLES);
    return rows.reverse().map((row) => ({ at: row.minute, cpuPercent: row.cpu, running: row.running }));
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }

  #sample(now) {
    const minute = Math.floor(now / MINUTE_MS) * MINUTE_MS;
    const staleMs = Number(this.#ledger.policy?.lease?.dispatchStaleMs) || 10_000;
    for (const machine of Object.values(this.#ledger.state.machines ?? {})) {
      const snapshot = machine?.snapshot;
      const machineId = machine?.machineId;
      if (typeof machineId !== 'string' || !machineId || !snapshot) continue;
      if (this.#sampleMinutes.get(machineId) === minute) continue;
      const at = Number(machine.snapshotAt ?? snapshot.receivedAt);
      const age = now - at;
      if (!Number.isFinite(at) || age < 0 || age > staleMs) continue;
      const raw = snapshot.cpuPercent ?? snapshot.cpu ?? snapshot.machineCpuPercent;
      if (raw === null || raw === undefined || raw === '') continue;
      const cpu = Number(raw);
      if (!Number.isFinite(cpu) || cpu < 0) continue;
      const running = Array.isArray(machine.running) ? machine.running.length : Math.max(0, Number(snapshot.activeCount) || 0);
      this.#db.prepare('INSERT OR IGNORE INTO samples(machine_id, minute, cpu, running) VALUES (?, ?, ?, ?)')
        .run(machineId, minute, cpu, Math.trunc(running));
      this.#sampleMinutes.set(machineId, minute);
    }
  }

  #purgeSamples(now) {
    const day = Math.floor(now / DAY_MS);
    const row = this.#db.prepare("SELECT value FROM meta WHERE key = 'samples_purge_day'").get();
    if (row && Number(row.value) === day) return;
    this.#db.prepare('DELETE FROM samples WHERE minute < ?').run(now - RETENTION_MS);
    this.#db.prepare('DELETE FROM unit_runs WHERE finished_at < ?').run(now - RETENTION_MS);
    this.#db.prepare(`INSERT INTO meta(key, value) VALUES ('samples_purge_day', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(String(day));
  }

  #drainCleanup() {
    const rows = this.#db.prepare('SELECT unit_id FROM cleanup').all();
    if (!rows.length) return;
    const units = this.#ledger.state.units ?? {};
    const unqueue = this.#db.prepare('DELETE FROM cleanup WHERE unit_id = ?');
    for (const { unit_id: unitId } of rows) {
      if (!units[unitId]) this.#removeResult(unitId);
      unqueue.run(unitId);
    }
  }

  #reconcileTerminals(now) {
    const { requests = {}, units = {} } = this.#ledger.state;
    const byRequest = new Map();
    for (const unit of Object.values(units)) {
      for (const requestId of unit.requests ?? []) {
        if (!Object.hasOwn(requests, requestId)) continue;
        if (!byRequest.has(requestId)) byRequest.set(requestId, []);
        byRequest.get(requestId).push(unit);
      }
    }
    const tracked = new Map(this.#db.prepare('SELECT request_id, terminal_at, retired_at FROM terminal').all()
      .map((row) => [row.request_id, row]));
    const insertTerminal = this.#db.prepare('INSERT OR IGNORE INTO terminal(request_id, terminal_at) VALUES (?, ?)');
    const eraseUnretired = this.#db.prepare('DELETE FROM terminal WHERE request_id = ? AND retired_at IS NULL');
    const closable = [];
    for (const requestId of Object.keys(requests)) {
      const list = byRequest.get(requestId) ?? [];
      let row = tracked.get(requestId);
      if (!list.every((unit) => TERMINAL.has(unit.state))) {
        if (row && row.retired_at == null) {
          eraseUnretired.run(requestId);
          tracked.delete(requestId);
        }
        continue;
      }
      if (!row) {
        insertTerminal.run(requestId, now);
        row = { request_id: requestId, terminal_at: now, retired_at: null };
        tracked.set(requestId, row);
      }
      // 首次发现终态时持久化 terminal_at；已收口墓碑（防 snapshot.prev 恢复）或满 30 天后才关闭。
      if (row.retired_at != null || now - row.terminal_at >= RETENTION_MS) {
        closable.push({ requestId, unitIds: list.map((unit) => unit.unitId) });
      }
    }
    let closedAny = false;
    for (const { requestId, unitIds } of closable) {
      if (this.#closeRequest(requestId, unitIds, now)) closedAny = true;
    }
    if (closedAny) {
      // 再写一份快照，把 snapshot.prev 换成已收口状态，避免旧快照把已清理批次带回来。
      try { this.#ledger.snapshot?.(); } catch { /* 下一拍继续收敛 */ }
    }
  }

  #closeRequest(requestId, unitIds, now) {
    try {
      this.#db.prepare(`INSERT INTO terminal(request_id, terminal_at, retired_at) VALUES (?, ?, ?)
        ON CONFLICT(request_id) DO UPDATE SET retired_at = COALESCE(terminal.retired_at, excluded.retired_at)`).run(requestId, now, now);
      const queue = this.#db.prepare('INSERT OR IGNORE INTO cleanup(unit_id) VALUES (?)');
      for (const unitId of unitIds) if (typeof unitId === 'string') queue.run(unitId);
    } catch { return false; }
    let closed = false;
    try { closed = this.#ledger.closeRequest(requestId)?.closed === true; } catch { return false; }
    const unqueue = this.#db.prepare('DELETE FROM cleanup WHERE unit_id = ?');
    for (const unitId of unitIds) {
      if (typeof unitId !== 'string') continue;
      if (!this.#ledger.state.units?.[unitId]) this.#removeResult(unitId);
      try { unqueue.run(unitId); } catch { /* 下一拍由 cleanup 表幂等续清 */ }
    }
    return closed;
  }

  #removeResult(unitId) {
    if (typeof unitId !== 'string' || !SAFE_UNIT_ID.test(unitId)) return false;
    const { resultsDir } = this.#ledger;
    if (typeof resultsDir !== 'string' || typeof this.#ledger.dir !== 'string') return false;
    const root = resolve(resultsDir);
    if (root !== resolve(this.#ledger.dir, 'results')) return false;
    const main = resolve(root, `${unitId}.json`);
    if (dirname(main) !== root) return false;
    let stat;
    try { stat = lstatSync(main); } catch (error) { return error?.code === 'ENOENT'; }
    if (!stat.isFile()) return false;
    let owner;
    try { owner = JSON.parse(readFileSync(main, 'utf8'))?.ledgerUnitId; } catch { return false; }
    if (owner !== unitId) return false;
    for (const file of [resolve(root, `${unitId}.samples.json`), main]) {
      if (dirname(file) !== root) return false;
      try {
        if (lstatSync(file).isFile()) unlinkSync(file);
      } catch (error) { if (error?.code !== 'ENOENT') return false; }
    }
    return true;
  }
}
