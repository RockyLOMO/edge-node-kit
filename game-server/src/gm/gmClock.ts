import { createHash, randomUUID } from 'node:crypto';
import { localDateTime } from '../../../shared/clock/worldSchedule.ts';
import {
  clockAnchorOnRealDay, inheritedClock, resolveClock,
  type ClockState, type WorldClockSnapshot,
} from '../../../shared/gm/gmClock.ts';
import { DEFAULT_GAME_SETTINGS, GAME_SETTINGS_CONSTRAINTS } from '../../../shared/gm/gameSettings.ts';
import {
  GM_CONFIRMATION, type GmAuditClock, type GmAuditEntry, type GmAuditPage, type GmAuditSettings, type GmClockWrite,
  type GmOverview, type GmRole, type GmSettingsView, type GmSettingsWrite, type GmWriteReceipt,
} from '../../../shared/gm/adminProtocol.ts';
import type { ServerConfig } from '../config.ts';
import type { Db } from '../db.ts';
import { AppError, validationFailed } from '../errors.ts';
import { SettingsStore, settingsUnavailable, type SettingsRow } from './gameSettings.ts';

interface ClockRow {
  scope_key: string;
  revision: number;
  mode: ClockState['mode'];
  anchor_real_ms: number | null;
  anchor_world_ms: number | null;
  expires_real_ms: number | null;
}

interface AuditRow {
  id: number;
  actor_id: string;
  request_id: string;
  payload_hash: string;
  kind: 'clock' | 'settings';
  scope_key: string;
  before_json: string;
  after_json: string;
  reason: string;
  committed_real_ms: number;
  replaced_at?: number | null;
}

type AuditFilter = { scope?: 'self' | 'global'; actorId?: string; kind?: AuditRow['kind']; beforeId?: number };
type StoredReceipt = Pick<GmWriteReceipt, 'operationId' | 'revision' | 'expiresRealMs'>;
const clockColumns = 'scope_key, revision, mode, anchor_real_ms, anchor_world_ms, expires_real_ms';
const operator = 'local-cli';
const personal = (id: string): string => 'user:' + id;
const forbidden = (): AppError => new AppError('GM_FORBIDDEN', 403, '此账号没有所需的 GM 权限');
const conflict = (message: string, details?: Record<string, unknown>): AppError => new AppError('GM_CONFLICT', 409, message, details);

function fromRow(scope: string, row?: ClockRow): ClockState {
  if (!row) return inheritedClock(scope);
  return { scopeKey: row.scope_key, revision: row.revision, mode: row.mode, anchorRealMs: row.anchor_real_ms, anchorWorldMs: row.anchor_world_ms, expiresRealMs: row.expires_real_ms };
}

export class GmClock {
  private readonly settings: SettingsStore;
  private readonly db: Db;
  private readonly config: Pick<ServerConfig, 'gmRoles'>;
  private readonly nowMs: () => number;

  constructor(
    db: Db,
    config: Pick<ServerConfig, 'gmRoles'>,
    nowMs: () => number = Date.now,
    warn: () => void = () => {},
  ) {
    this.db = db;
    this.config = config;
    this.nowMs = nowMs;
    this.settings = new SettingsStore(db, warn);
  }

  private access(userId: string): GmRole {
    const role = this.config.gmRoles.get(userId);
    if (!role) throw forbidden();
    return role;
  }

  requireAdmin(userId: string): void {
    if (this.access(userId) !== 'admin') throw forbidden();
  }

  read(userId: string, realNowMs: number): WorldClockSnapshot {
    // One SQLite statement gives both layers and the complete settings snapshot from one read.
    const enabled = this.config.gmRoles.size > 0;
    const role = this.config.gmRoles.get(userId);
    const rows = this.db.raw.prepare(`
      SELECT (SELECT json_group_array(json_array(scope_key, revision, mode, anchor_real_ms, anchor_world_ms, expires_real_ms))
        FROM gm_clock_state WHERE scope_key IN (?, ?)) AS clocks,
        g.schema_version, g.revision, g.values_json, g.venue_revisions_json, g.driver_revision
      FROM (SELECT 1 AS id) s LEFT JOIN game_settings g USING (id)
    `).get(enabled ? 'global' : '', enabled && (role === 'operator' || role === 'admin') ? personal(userId) : '') as unknown as
      SettingsRow & { clocks: string; revision: number | null };
    const clocks = (JSON.parse(rows.clocks) as [string, number, ClockState['mode'], number | null, number | null, number | null][])
      .map(([scopeKey, revision, mode, anchorRealMs, anchorWorldMs, expiresRealMs]) => ({ scopeKey, revision, mode, anchorRealMs, anchorWorldMs, expiresRealMs }));
    const global = clocks.find(c => c.scopeKey === 'global') ?? inheritedClock('global');
    const self = enabled && (role === 'operator' || role === 'admin')
      ? clocks.find(c => c.scopeKey === personal(userId)) ?? inheritedClock(personal(userId)) : null;
    const { worldTimeMs, effectiveScope } = resolveClock(realNowMs, global, self);
    const rules = this.settings.read(rows.revision === null ? undefined : rows);
    return {
      serverTimeMs: realNowMs, worldTimeMs, global, self, effectiveScope,
      settingsRevision: rules.revision, settings: rules.values, hoursRevisions: rules.hoursRevisions,
      driverRevision: rules.driverRevision, ...(rules.settingsUnavailable ? { settingsUnavailable: true } : {}),
    };
  }

  playerSnapshot(userId: string): WorldClockSnapshot {
    const snapshot = this.read(userId, this.nowMs());
    if (snapshot.settingsUnavailable) throw settingsUnavailable();
    return snapshot;
  }

  private makeOverview(userId: string, role: GmRole, now: number): GmOverview {
    const snapshot = this.read(userId, now);
    if (snapshot.settingsUnavailable) throw settingsUnavailable();
    return { ...snapshot, role, userId, canWriteSelf: role !== 'viewer', canWriteGlobal: role === 'admin' };
  }

  overview(userId: string): GmOverview {
    return this.makeOverview(userId, this.access(userId), this.nowMs());
  }

  gameSettings(userId: string): GmSettingsView {
    const role = this.access(userId);
    const state = this.settings.current();
    if (state.corrupt || state.settingsUnavailable) throw settingsUnavailable();
    return { role, revision: state.revision, values: state.values, defaults: DEFAULT_GAME_SETTINGS, schemaVersion: 1, constraints: GAME_SETTINGS_CONSTRAINTS };
  }

  private checkGlobal(reason: string, confirmation: string): void {
    if (reason.length < 4 || reason.length > 120 || confirmation !== GM_CONFIRMATION) throw validationFailed('请填写原因和全服确认词');
  }

  private rateLimit(actor: string, now: number): void {
    // The bounded window is shared by both API prefixes and all processes sharing this database.
    this.transact(() => {
      const row = this.db.raw.prepare('SELECT samples_json FROM gm_write_budget WHERE actor_id = ?').get(actor) as { samples_json: string } | undefined;
      const samples = (row ? JSON.parse(row.samples_json) as number[] : []).filter(instant => instant > now - 60_000);
      if (samples.length >= 10) throw new AppError('RATE_LIMITED', 429, '管理写入次数过多，请稍后重试');
      samples.push(now);
      this.db.raw.prepare(`INSERT INTO gm_write_budget VALUES (?, ?)
        ON CONFLICT(actor_id) DO UPDATE SET samples_json=excluded.samples_json`).run(actor, JSON.stringify(samples));
    });
  }

  private transact<T>(callback: () => T): T {
    try {
      return this.db.tx(callback);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError('TEMPORARY_UNAVAILABLE', 503, '管理写入失败，请检查服务状态后重试');
    }
  }

  private replay(actor: string, requestId: string, hash: string): StoredReceipt | null {
    const row = this.db.raw.prepare('SELECT * FROM gm_audit WHERE actor_id = ? AND request_id = ?').get(actor, requestId) as unknown as AuditRow | undefined;
    if (!row) return null;
    if (row.payload_hash !== hash) throw conflict('请求 ID 已用于其他操作');
    const after = JSON.parse(row.after_json) as GmAuditClock | GmAuditSettings;
    return { operationId: row.id, revision: after.revision, expiresRealMs: 'expiresRealMs' in after ? after.expiresRealMs : null };
  }

  private insertAudit(actor: string, requestId: string, hash: string, scope: string, reason: string, now: number,
    states: { kind: 'clock'; before: GmAuditClock; after: GmAuditClock } | { kind: 'settings'; before: GmAuditSettings; after: GmAuditSettings },
  ): StoredReceipt {
    const { kind, before, after } = states;
    const result = this.db.raw.prepare(`
      INSERT INTO gm_audit (actor_id, request_id, payload_hash, kind, scope_key, before_json, after_json, reason, committed_real_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(actor, requestId, hash, kind, scope, JSON.stringify(before), JSON.stringify(after), reason, now);
    return { operationId: Number(result.lastInsertRowid), revision: after.revision, expiresRealMs: 'expiresRealMs' in after ? after.expiresRealMs : null };
  }

  private readClock(scopeKey: string): ClockState {
    const row = this.db.raw.prepare('SELECT ' + clockColumns + ' FROM gm_clock_state WHERE scope_key = ?').get(scopeKey) as unknown as ClockRow | undefined;
    return fromRow(scopeKey, row);
  }

  private writeClock(state: ClockState, expected: number, actor: string): void {
    const result = this.db.raw.prepare(`
      INSERT INTO gm_clock_state (${clockColumns}, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope_key) DO UPDATE SET revision=excluded.revision, mode=excluded.mode, anchor_real_ms=excluded.anchor_real_ms,
        anchor_world_ms=excluded.anchor_world_ms, expires_real_ms=excluded.expires_real_ms, updated_by=excluded.updated_by
      WHERE gm_clock_state.revision = ?
    `).run(state.scopeKey, state.revision, state.mode, state.anchorRealMs, state.anchorWorldMs, state.expiresRealMs, actor, expected);
    if (result.changes !== 1) throw conflict('时间版本已改变，请重新确认');
  }

  private closeDriverShift(scope: string, worldTimeMs: number, cutoff: number): void {
    const { dateKey, minuteOfDay } = localDateTime(worldTimeMs);
    if (minuteOfDay >= cutoff) this.db.raw.prepare('INSERT OR IGNORE INTO gm_driver_shift_closures (scope_key, shift_date) VALUES (?, ?)').run(scope, dateKey);
  }

  private closeDriverShiftsForSettings(now: number, beforeCutoff: number, afterCutoff: number): void {
    const global = this.readClock('global');
    const cutoff = Math.min(beforeCutoff, afterCutoff);
    this.closeDriverShift('global', resolveClock(now, global, null).worldTimeMs, cutoff);
    const rows = this.db.raw.prepare("SELECT " + clockColumns + " FROM gm_clock_state WHERE scope_key <> 'global' AND expires_real_ms > ?").all(now) as unknown as ClockRow[];
    for (const row of rows) {
      const role = this.config.gmRoles.get(row.scope_key.slice('user:'.length));
      if (role === 'admin' || role === 'operator') this.closeDriverShift(row.scope_key, resolveClock(now, global, fromRow(row.scope_key, row)).worldTimeMs, cutoff);
    }
  }

  private auditClock(state: ClockState, global: ClockState, now: number): GmAuditClock {
    return { ...state, worldTimeMs: resolveClock(now, global, state.scopeKey === 'global' ? null : state).worldTimeMs };
  }

  changeClock(userId: string, input: GmClockWrite): GmWriteReceipt {
    const role = this.access(userId);
    if (role === 'viewer' || (input.scope === 'global' && role !== 'admin')) throw forbidden();
    if (input.scope === 'global') this.checkGlobal(input.reason, input.confirmation);
    this.rateLimit(userId, this.nowMs());
    const hash = digest('clock', input);
    return this.transact(() => {
      const now = this.nowMs();
      const replay = this.replay(userId, input.requestId, hash);
      if (replay) return { ...replay, overview: this.makeOverview(userId, role, now) };
      const scope = input.scope === 'global' ? 'global' : personal(userId);
      const state = this.readClock(scope);
      const currentDate = localDateTime(now).dateKey;
      if (input.expectedLocalDate !== currentDate || input.expectedRevision !== state.revision) {
        throw conflict('日期或时间版本已改变，请重新确认', { overview: this.makeOverview(userId, role, now) });
      }
      const revision = state.revision + 1;
      let after = inheritedClock(scope, revision);
      if (input.mode !== 'inherit') {
        const anchor = input.time === null ? null : clockAnchorOnRealDay(now, input.time);
        if (anchor === null || input.ttlMinutes === null) throw validationFailed();
        after = { scopeKey: scope, revision, mode: input.mode, anchorRealMs: now, anchorWorldMs: anchor, expiresRealMs: now + input.ttlMinutes * 60_000 };
      }
      const global = input.scope === 'global' ? state : this.readClock('global');
      this.writeClock(after, state.revision, userId);
      const beforeAudit = this.auditClock(state, global, now);
      const afterAudit = this.auditClock(after, input.scope === 'global' ? after : global, now);
      const rule = this.settings.current();
      if (!rule.settingsUnavailable) {
        this.closeDriverShift(scope, beforeAudit.worldTimeMs, rule.values.driver.cutoff);
        this.closeDriverShift(scope, afterAudit.worldTimeMs, rule.values.driver.cutoff);
      }
      const receipt = this.insertAudit(userId, input.requestId, hash, scope, input.reason, now, {
        kind: 'clock', before: beforeAudit, after: afterAudit,
      });
      return { ...receipt, overview: this.makeOverview(userId, role, now) };
    });
  }

  private changeSettingsInTransaction(actor: string, input: GmSettingsWrite, now: number, recover = false): StoredReceipt {
    const hash = digest('settings', input);
    const replay = this.replay(actor, input.requestId, hash);
    if (replay) return replay;
    const before = this.settings.current();
    if (before.corrupt && !recover) throw settingsUnavailable();
    if (input.expectedRevision !== before.revision) throw conflict('设置版本已改变，请重新确认', { revision: before.revision, values: before.values });
    if (!recover && JSON.stringify(before.values) === JSON.stringify(input.values)) throw validationFailed('没有设置差异可发布');
    const after = this.settings.write(before, input.values, actor, now);
    if (before.driverRevision !== after.driverRevision) this.closeDriverShiftsForSettings(now, before.values.driver.cutoff, after.values.driver.cutoff);
    return this.insertAudit(actor, input.requestId, hash, 'global', input.reason, now, {
      kind: 'settings', before: { revision: before.revision, values: before.values }, after: { revision: after.revision, values: after.values },
    });
  }

  changeSettings(userId: string, input: GmSettingsWrite): GmWriteReceipt {
    const role = this.access(userId);
    if (role !== 'admin') throw forbidden();
    this.checkGlobal(input.reason, input.confirmation);
    this.rateLimit(userId, this.nowMs());
    return this.transact(() => {
      const now = this.nowMs();
      const receipt = this.changeSettingsInTransaction(userId, input, now);
      return { ...receipt, overview: this.makeOverview(userId, role, now) };
    });
  }

  audit(userId: string, filter: AuditFilter): GmAuditPage {
    const role = this.access(userId);
    if (role !== 'admin' && (filter.scope === 'global' || (filter.actorId && filter.actorId !== userId))) throw forbidden();
    const clauses: string[] = [];
    const args: (string | number)[] = [];
    if (filter.actorId || role !== 'admin') {
      clauses.push('a.actor_id = ?');
      args.push(role === 'admin' ? filter.actorId! : userId);
    }
    if (role !== 'admin') {
      clauses.push('a.scope_key = ?');
      args.push(personal(userId));
    } else if (filter.scope) clauses.push(filter.scope === 'global' ? "a.scope_key = 'global'" : "a.scope_key LIKE 'user:%'");
    if (filter.kind) {
      clauses.push('a.kind = ?');
      args.push(filter.kind);
    }
    if (filter.beforeId) {
      clauses.push('a.id < ?');
      args.push(filter.beforeId);
    }
    const rows = this.db.raw.prepare(`
      SELECT a.*, (SELECT b.committed_real_ms FROM gm_audit b
       WHERE b.kind = a.kind AND b.scope_key = a.scope_key AND b.id > a.id
       ORDER BY b.id LIMIT 1) AS replaced_at
      FROM gm_audit a ${clauses.length ? 'WHERE ' + clauses.join(' AND ') : ''} ORDER BY a.id DESC LIMIT 21
    `).all(...args) as unknown as AuditRow[];
    const now = this.nowMs();
    const items = rows.slice(0, 20).map((row): GmAuditEntry => {
      const common = { id: row.id, actorId: row.actor_id, requestId: row.request_id,
        scopeKey: row.scope_key, committedRealMs: row.committed_real_ms, reason: row.reason };
      if (row.kind === 'settings') {
        return { ...common, kind: row.kind, before: JSON.parse(row.before_json) as GmAuditSettings, after: JSON.parse(row.after_json) as GmAuditSettings };
      }
      const after = JSON.parse(row.after_json) as GmAuditClock;
      return { ...common, kind: row.kind, before: JSON.parse(row.before_json) as GmAuditClock, after,
        naturallyExpired: after.expiresRealMs !== null && Math.min(now, row.replaced_at ?? now) >= after.expiresRealMs };
    });
    return { items, nextBeforeId: rows.length > 20 ? items[items.length - 1].id : null };
  }

  resetClocks(reason: string): number {
    this.checkGlobal(reason, GM_CONFIRMATION);
    return this.transact(() => {
      const now = this.nowMs();
      const global = this.readClock('global');
      const rows = this.db.raw.prepare("SELECT " + clockColumns + " FROM gm_clock_state WHERE mode <> 'inherit'").all() as unknown as ClockRow[];
      for (const row of rows) {
        const before = fromRow(row.scope_key, row);
        const after = inheritedClock(before.scopeKey, before.revision + 1);
        this.writeClock(after, before.revision, operator);
        const beforeAudit = this.auditClock(before, global, now);
        const afterAudit = this.auditClock(after, inheritedClock('global'), now);
        const rule = this.settings.current();
        if (!rule.settingsUnavailable) {
          this.closeDriverShift(after.scopeKey, beforeAudit.worldTimeMs, rule.values.driver.cutoff);
          this.closeDriverShift(after.scopeKey, afterAudit.worldTimeMs, rule.values.driver.cutoff);
        }
        this.insertAudit(operator, randomUUID(), '', after.scopeKey, reason, now, {
          kind: 'clock', before: beforeAudit, after: afterAudit,
        });
      }
      return rows.length;
    });
  }

  resetSettings(revision: number, reason: string): number {
    this.checkGlobal(reason, GM_CONFIRMATION);
    return this.transact(() => this.changeSettingsInTransaction(operator, {
      expectedRevision: revision, reason, requestId: randomUUID(),
      confirmation: GM_CONFIRMATION, schemaVersion: 1, values: DEFAULT_GAME_SETTINGS,
    }, this.nowMs(), true).revision);
  }
}

function digest(kind: string, input: object): string {
  return createHash('sha256').update(kind).update('\0').update(JSON.stringify(input)).digest('hex');
}
