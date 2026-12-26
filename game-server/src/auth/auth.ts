/**
 * 账号：注册、登录、多设备在线、按角色互踢/接管、设备列表查看与注销、会话校验。
 *
 * - 密码用 Node 内置异步 scrypt（随机盐）哈希，不存明文，也不可逆；
 * - 会话是随机的高熵 token：浏览器拿 HttpOnly Cookie，数据库只存它的 SHA-256；
 * - 同一账号允许多个设备同时登录在线，各自游玩不同的角色；
 * - 同一个角色同一时刻只允许一个设备游玩：另一台设备打开同一角色时提示接管，确认后踢出旧设备的该角色（旧设备退回角色选择页，记住 30 天时账号不断线）；
 * - 只有主动退出登录、在设备列表注销该设备、或管理员重置密码时，设备会话才会被吊销。
 */
import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  DEVICE_ACTIVE_WINDOW_MS,
  type CharacterClaimResult,
  type DeviceListDto,
  type DeviceSessionDto,
  type LoginResult,
  type RevokeDeviceResult,
  type SessionDto,
} from '../../../shared/protocol.ts';
import type { ServerConfig } from '../config.ts';
import type { Db } from '../db.ts';
import { AppError, authRequired, characterKicked, notFound, sessionRevoked, validationFailed } from '../errors.ts';
import { RateLimiter } from './security.ts';

function deriveKey(password: string, salt: Buffer, keyLength: number, options: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, keyLength, options, (error, key) => (error ? reject(error) : resolve(key)));
  });
}
/** 本机实测约 110 ms（Node 24.22.2）。maxmem 要够 128 × N × r ≈ 33.5 MB */
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const KEY_LEN = 64;
const CHARACTER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
const USERNAME_RE = /^[a-z0-9][a-z0-9_.-]{2,23}$/;

export interface Session {
  tokenHash: string;
  deviceId: string;
  deviceLabel: string;
  userId: string;
  username: string;
  createdAt: string;
  generation: number;
  remember: boolean;
  expiresAt: string;
}

interface UserRow {
  id: string;
  username_display: string;
  password_hash: string;
  created_at: string;
  session_version: number;
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const newToken = (): string => randomBytes(32).toString('base64url');
const newDeviceId = (): string => `dev_${randomBytes(12).toString('hex')}`;
const nowIso = (): string => new Date().toISOString();
const isFreshIso = (iso: string | null | undefined, nowMs = Date.now()): boolean => {
  if (!iso) return false;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) && nowMs - parsed <= DEVICE_ACTIVE_WINDOW_MS;
};
const rateLimited = (): AppError => new AppError('RATE_LIMITED', 429, '尝试太多次了，请过一会儿再试');
const invalidCredentials = (): AppError => new AppError('INVALID_CREDENTIALS', 401, '用户名或密码不对');

/** 从 User-Agent 提取脱敏的设备名称（不保存完整 UA），供家长在设备列表识别 */
function deviceLabelFrom(request: FastifyRequest): string {
  const raw = request.headers['user-agent'];
  if (typeof raw !== 'string' || !raw.trim()) return '未知设备';
  const ua = raw.slice(0, 512);
  const os =
    /iPad/i.test(ua) ? 'iPad'
    : /iPhone/i.test(ua) ? 'iPhone'
    : /Android/i.test(ua) ? 'Android'
    : /Macintosh|Mac OS X/i.test(ua) ? 'Mac'
    : /Windows/i.test(ua) ? 'Windows'
    : /Linux/i.test(ua) ? 'Linux'
    : '设备';
  const browser =
    /Edg\/|EdgA\/|EdgiOS\//i.test(ua) ? 'Edge'
    : /Chrome\/|CriOS\//i.test(ua) ? 'Chrome'
    : /Firefox\/|FxiOS\//i.test(ua) ? 'Firefox'
    : /Safari\//i.test(ua) && !/Chrome|Chromium/i.test(ua) ? 'Safari'
    : '浏览器';
  return `${os} · ${browser}`.slice(0, 48);
}

/** 用户名标准化后唯一：NFKC、去首尾空白、转小写；只允许字母、数字、下划线、点、减号，3–24 个字符 */
export function normalizeUsername(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const normalized = input.normalize('NFKC').trim().toLowerCase();
  return USERNAME_RE.test(normalized) ? normalized : null;
}

export function passwordProblem(input: unknown): string | null {
  if (typeof input !== 'string' || !input.length) return '请输入密码';
  if (input.length < 8) return '密码至少 8 个字符';
  if (input.length > 128) return '密码最多 128 个字符';
  if (/[\u0000-\u001f\u007f]/.test(input)) return '密码里不能有控制字符';
  if (!input.trim()) return '密码不能只有空格';
  return null;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await deriveKey(password, salt, KEY_LEN, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('hex')}$${key.toString('hex')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p) || N > 1 << 20 || r > 32 || p > 16) return false;
  const salt = Buffer.from(parts[4], 'hex');
  const expected = Buffer.from(parts[5], 'hex');
  if (salt.length < 8 || expected.length < 32) return false;
  const key = await deriveKey(password, salt, expected.length, { N, r, p, maxmem: 256 * 1024 * 1024 });
  return key.length === expected.length && timingSafeEqual(key, expected);
}

export class Auth {
  private readonly db: Db;
  private readonly config: ServerConfig;
  private readonly loginByIp: RateLimiter;
  private readonly loginByUser: RateLimiter;
  private readonly registerByIp: RateLimiter;

  constructor(db: Db, config: ServerConfig) {
    this.db = db;
    this.config = config;
    this.loginByIp = new RateLimiter(15 * 60_000, config.loginPerQuarterHour);
    this.loginByUser = new RateLimiter(15 * 60_000, config.loginFailuresPerQuarterHour);
    this.registerByIp = new RateLimiter(60 * 60_000, config.registerPerHour);
  }

  sessionToken(request: FastifyRequest): string | undefined {
    return request.cookies[this.config.sessionCookieName];
  }

  /** 当前请求的会话；没有 Cookie、查不到或已过期返回 null；被吊销 / 重置密码抛 SESSION_REVOKED */
  sessionOf(request: FastifyRequest): Session | null {
    const token = this.sessionToken(request);
    if (typeof token !== 'string' || token.length < 16 || token.length > 200) return null;
    const row = this.db.raw
      .prepare(
        `SELECT s.token_hash, s.device_id, s.device_label, s.user_id, s.generation, s.remember, s.expires_at, s.revoked_at,
                u.session_version, u.username_display, u.created_at
         FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`,
      )
      .get(sha256(token)) as
      | {
          token_hash: string;
          device_id: string | null;
          device_label: string | null;
          user_id: string;
          generation: number;
          remember: number;
          expires_at: string;
          revoked_at: string | null;
          session_version: number;
          username_display: string;
          created_at: string;
        }
      | undefined;
    if (!row) return null;
    if (row.revoked_at || row.generation !== row.session_version) throw sessionRevoked();
    if (row.expires_at <= nowIso()) return null;
    return {
      tokenHash: row.token_hash,
      deviceId: row.device_id ?? `dev_${row.token_hash.slice(0, 16)}`,
      deviceLabel: row.device_label || '未知设备',
      userId: row.user_id,
      username: row.username_display,
      createdAt: row.created_at,
      generation: row.generation,
      remember: row.remember === 1,
      expiresAt: row.expires_at,
    };
  }

  require(request: FastifyRequest): Session {
    const session = this.sessionOf(request);
    if (!session) throw authRequired();
    return session;
  }

  /** 在写事务里再确认一次：当前设备会话没有被注销、没有过期、没有因重置密码失效 */
  assertCurrent(session: Session): void {
    const user = this.db.raw.prepare('SELECT session_version FROM users WHERE id = ?').get(session.userId) as { session_version: number } | undefined;
    if (!user || user.session_version !== session.generation) throw sessionRevoked();
    const live = this.db.raw
      .prepare('SELECT 1 AS ok FROM sessions WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?')
      .get(session.tokenHash, nowIso());
    if (!live) throw sessionRevoked();
  }

  /** 确认当前设备对某个角色仍拥有使用权（未被另一台设备接管该角色） */
  assertCharacterAccess(session: Session, characterId: string): void {
    if (!CHARACTER_ID_RE.test(characterId)) return;
    const kicked = this.db.raw
      .prepare('SELECT 1 AS ok FROM character_kicks WHERE user_id = ? AND character_id = ? AND session_token_hash = ?')
      .get(session.userId, characterId, session.tokenHash);
    if (kicked) throw characterKicked();
    const holder = this.db.raw
      .prepare(
        `SELECT cs.session_token_hash, cs.last_seen_at, s.revoked_at, s.expires_at, s.generation, u.session_version
         FROM character_sessions cs
         JOIN sessions s ON s.token_hash = cs.session_token_hash
         JOIN users u ON u.id = s.user_id
         WHERE cs.user_id = ? AND cs.character_id = ?`,
      )
      .get(session.userId, characterId) as
      | { session_token_hash: string; last_seen_at: string; revoked_at: string | null; expires_at: string; generation: number; session_version: number }
      | undefined;
    const nowMs = Date.now();
    if (
      holder &&
      holder.session_token_hash !== session.tokenHash &&
      !holder.revoked_at &&
      holder.generation === holder.session_version &&
      holder.expires_at > new Date(nowMs).toISOString() &&
      isFreshIso(holder.last_seen_at, nowMs)
    ) {
      throw characterKicked();
    }
  }

  /** 吊销这个账号的全部会话（重置密码） */
  revokeAll(userId: string): number {
    const now = nowIso();
    const result = this.db.raw.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(now, userId);
    this.db.raw.prepare('DELETE FROM character_sessions WHERE user_id = ?').run(userId);
    this.db.raw.prepare('DELETE FROM character_kicks WHERE user_id = ?').run(userId);
    this.db.raw.prepare('DELETE FROM takeovers WHERE user_id = ?').run(userId);
    this.db.raw.prepare('UPDATE character_writer_sessions SET active = 0, closed_at = ? WHERE user_id = ? AND active = 1').run(now, userId);
    this.db.raw.prepare('UPDATE character_heads SET writer_session_id = NULL, updated_at = ? WHERE user_id = ? AND writer_session_id IS NOT NULL').run(now, userId);
    return Number(result.changes);
  }

  /** 吊销单个设备会话（同一浏览器重新登录时替换旧 Cookie，或设备列表里主动注销），同时释放该设备持有的活跃角色写入权 */
  private revokeSessionToken(tokenHash: string, now: string): void {
    const row = this.db.raw
      .prepare('SELECT user_id, device_id FROM sessions WHERE token_hash = ?')
      .get(tokenHash) as { user_id: string; device_id: string | null } | undefined;
    this.db.raw.prepare('UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL').run(now, tokenHash);
    this.db.raw.prepare('DELETE FROM character_sessions WHERE session_token_hash = ?').run(tokenHash);
    this.db.raw.prepare('DELETE FROM character_kicks WHERE session_token_hash = ?').run(tokenHash);
    if (row?.device_id) {
      const held = this.db.raw
        .prepare('SELECT character_id, session_id, writer_epoch FROM character_writer_sessions WHERE user_id = ? AND device_id = ? AND active = 1')
        .all(row.user_id, row.device_id) as Array<{ character_id: string; session_id: string; writer_epoch: number }>;
      if (held.length) {
        this.db.raw
          .prepare('UPDATE character_writer_sessions SET active = 0, closed_at = ? WHERE user_id = ? AND device_id = ? AND active = 1')
          .run(now, row.user_id, row.device_id);
        const clearHead = this.db.raw.prepare(
          'UPDATE character_heads SET writer_session_id = NULL, updated_at = ? WHERE user_id = ? AND character_id = ? AND writer_session_id = ? AND writer_epoch = ?',
        );
        for (const h of held) clearHead.run(now, row.user_id, h.character_id, h.session_id, h.writer_epoch);
      }
    }
  }

  /** 为当前设备建立新会话；不吊销同一账号下的其他在线设备。只能在事务里调用 */
  startSession(userId: string, remember: boolean, now: string, deviceLabel = '未知设备'): { token: string; dto: SessionDto } {
    const user = this.db.raw.prepare('SELECT id, username_display, created_at, session_version FROM users WHERE id = ?').get(userId) as Omit<UserRow, 'password_hash'>;
    const token = newToken();
    const deviceId = newDeviceId();
    const ttl = remember ? this.config.rememberTtlMs : this.config.sessionTtlMs;
    const expiresAt = new Date(Date.now() + ttl).toISOString();
    this.db.raw
      .prepare(
        'INSERT INTO sessions (token_hash, device_id, device_label, user_id, generation, remember, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(sha256(token), deviceId, deviceLabel, userId, user.session_version, remember ? 1 : 0, now, now, expiresAt);
    return {
      token,
      dto: { user: { id: user.id, username: user.username_display, createdAt: user.created_at }, deviceId, expiresAt, remember },
    };
  }

  setSessionCookie(request: FastifyRequest, reply: FastifyReply, token: string, remember: boolean): void {
    const ttl = remember ? this.config.rememberTtlMs : this.config.sessionTtlMs;
    reply.setCookie(this.config.sessionCookieName, token, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: this.config.cookieSecure === 'auto' ? request.protocol === 'https' : this.config.cookieSecure,
      maxAge: Math.floor(ttl / 1000),
    });
  }

  clearSessionCookie(reply: FastifyReply): void {
    reply.clearCookie(this.config.sessionCookieName, { path: '/' });
  }

  /** 注册是开放的：不需要邀请码，只受每个 IP 的注册限流约束 */
  async register(request: FastifyRequest, body: { username?: unknown; password?: unknown }): Promise<{ dto: SessionDto; token: string }> {
    if (!this.registerByIp.hit(`ip:${request.ip}`)) throw rateLimited();
    const username = normalizeUsername(body.username);
    if (!username) throw validationFailed('用户名需要 3–24 个字母、数字、下划线、点或减号');
    const problem = passwordProblem(body.password);
    if (problem) throw validationFailed(problem);
    const display = (body.username as string).normalize('NFKC').trim().slice(0, 24);
    const hash = await hashPassword(body.password as string);
    const id = `u_${randomBytes(16).toString('hex')}`;
    const label = deviceLabelFrom(request);
    try {
      return this.db.tx(() => {
        const now = nowIso();
        this.db.raw
          .prepare('INSERT INTO users (id, username_normalized, username_display, password_hash, session_version, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)')
          .run(id, username, display, hash, now, now);
        const started = this.startSession(id, false, now, label);
        return { dto: started.dto, token: started.token };
      });
    } catch (e) {
      if (e instanceof Error && /UNIQUE constraint failed: users\.username_normalized/.test(e.message)) {
        throw new AppError('USERNAME_TAKEN', 409, '这个用户名已经被用了，换一个吧');
      }
      throw e;
    }
  }

  async login(request: FastifyRequest, body: { username?: unknown; password?: unknown; remember?: unknown }): Promise<{ result: LoginResult; token?: string }> {
    if (!this.loginByIp.hit(`ip:${request.ip}`)) throw rateLimited();
    const username = normalizeUsername(body.username);
    if (!username || typeof body.password !== 'string' || !body.password || body.password.length > 256) throw invalidCredentials();
    if (!this.loginByUser.hit(`user:${username}`)) throw rateLimited();
    const user = this.db.raw.prepare('SELECT id, username_display, password_hash, created_at, session_version FROM users WHERE username_normalized = ?').get(username) as UserRow | undefined;
    // 账号不存在时也做一次哈希，避免通过响应时间猜出账号是否存在
    const ok = user ? await verifyPassword(body.password, user.password_hash) : (await hashPassword(body.password), false);
    if (!user || !ok) throw invalidCredentials();
    this.loginByUser.reset(`user:${username}`);
    let current: Session | null = null;
    try {
      current = this.sessionOf(request);
    } catch {
      current = null; // 自己手里的旧会话已经失效：当作没有
    }
    const remember = body.remember === true;
    const label = deviceLabelFrom(request);
    return this.db.tx(() => {
      const now = nowIso();
      if (current) this.revokeSessionToken(current.tokenHash, now);
      const started = this.startSession(user.id, remember, now, label);
      return { result: { status: 'ok', session: started.dto } as LoginResult, token: started.token };
    });
  }

  /**
   * 认领 / 接管一个角色：
   * - 没有别的活跃设备在玩这个角色时，直接登记到当前设备；
   * - 另一台活跃设备正在玩且 takeover !== true 时，返回 takeover_required；
   * - takeover === true 时接管角色，旧设备下次检查会退回角色选择页（不吊销旧设备账号）。
   */
  claimCharacter(session: Session, characterId: string, takeover: boolean): CharacterClaimResult {
    if (!CHARACTER_ID_RE.test(characterId)) throw validationFailed('角色编号格式不对');
    return this.db.tx(() => {
      this.assertCurrent(session);
      const now = nowIso();
      const holder = this.db.raw
        .prepare(
          `SELECT cs.session_token_hash, cs.last_seen_at, s.device_label, s.revoked_at, s.expires_at, s.generation, u.session_version
           FROM character_sessions cs
           JOIN sessions s ON s.token_hash = cs.session_token_hash
           JOIN users u ON u.id = s.user_id
           WHERE cs.user_id = ? AND cs.character_id = ?`,
        )
        .get(session.userId, characterId) as
        | {
            session_token_hash: string;
            last_seen_at: string;
            device_label: string | null;
            revoked_at: string | null;
            expires_at: string;
            generation: number;
            session_version: number;
          }
        | undefined;
      const nowMs = Date.now();
      const holderAlive = Boolean(
        holder &&
          !holder.revoked_at &&
          holder.generation === holder.session_version &&
          holder.expires_at > now &&
          isFreshIso(holder.last_seen_at, nowMs),
      );
      if (holderAlive && holder!.session_token_hash !== session.tokenHash) {
        if (!takeover) {
          return {
            status: 'takeover_required',
            characterId,
            otherDeviceLabel: holder!.device_label || '另一台设备',
            otherDeviceLastSeenAt: holder!.last_seen_at,
            sameDevice: false,
          };
        }
        this.db.raw
          .prepare('INSERT OR REPLACE INTO character_kicks (user_id, character_id, session_token_hash, kicked_at) VALUES (?, ?, ?, ?)')
          .run(session.userId, characterId, holder!.session_token_hash, now);
      }
      this.db.raw
        .prepare(
          `INSERT INTO character_sessions (user_id, character_id, session_token_hash, last_seen_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (user_id, character_id) DO UPDATE SET
             session_token_hash = excluded.session_token_hash,
             last_seen_at = excluded.last_seen_at`,
        )
        .run(session.userId, characterId, session.tokenHash, now);
      this.db.raw
        .prepare('DELETE FROM character_kicks WHERE user_id = ? AND character_id = ? AND session_token_hash = ?')
        .run(session.userId, characterId, session.tokenHash);
      return { status: 'ok', characterId };
    });
  }

  /** 当前设备退出某个角色时释放占用（只释放自己持有的，不影响新接管的设备） */
  releaseCharacter(session: Session, characterId: string): void {
    if (!CHARACTER_ID_RE.test(characterId)) return;
    this.db.tx(() => {
      this.db.raw
        .prepare('DELETE FROM character_sessions WHERE user_id = ? AND character_id = ? AND session_token_hash = ?')
        .run(session.userId, characterId, session.tokenHash);
      this.db.raw
        .prepare('DELETE FROM character_kicks WHERE user_id = ? AND character_id = ? AND session_token_hash = ?')
        .run(session.userId, characterId, session.tokenHash);
    });
  }

  /** 检查当前设备玩着的这个角色是否已被其他设备踢出；还在持有时顺带刷新活跃时间 */
  checkCharacterSession(session: Session, characterId: string): boolean {
    if (!CHARACTER_ID_RE.test(characterId)) return false;
    const kicked = this.db.raw
      .prepare('SELECT 1 AS ok FROM character_kicks WHERE user_id = ? AND character_id = ? AND session_token_hash = ?')
      .get(session.userId, characterId, session.tokenHash);
    if (kicked) return true;
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const holder = this.db.raw
      .prepare(
        `SELECT cs.session_token_hash, cs.last_seen_at, s.revoked_at, s.expires_at, s.generation, u.session_version
         FROM character_sessions cs
         JOIN sessions s ON s.token_hash = cs.session_token_hash
         JOIN users u ON u.id = s.user_id
         WHERE cs.user_id = ? AND cs.character_id = ?`,
      )
      .get(session.userId, characterId) as
      | { session_token_hash: string; last_seen_at: string; revoked_at: string | null; expires_at: string; generation: number; session_version: number }
      | undefined;
    if (!holder) return false;
    if (holder.session_token_hash === session.tokenHash) {
      this.db.raw
        .prepare('UPDATE character_sessions SET last_seen_at = ? WHERE user_id = ? AND character_id = ? AND session_token_hash = ?')
        .run(now, session.userId, characterId, session.tokenHash);
      return false;
    }
    return !holder.revoked_at && holder.generation === holder.session_version && holder.expires_at > now && isFreshIso(holder.last_seen_at, nowMs);
  }

  /** 列出这个账号当前所有活跃的登录设备及其正在游玩的角色 */
  listDevices(session: Session): DeviceListDto {
    this.assertCurrent(session);
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const rows = this.db.raw
      .prepare(
        `SELECT token_hash, device_id, device_label, remember, created_at, last_seen_at, expires_at
         FROM sessions
         WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?
         ORDER BY last_seen_at DESC, created_at DESC`,
      )
      .all(session.userId, now) as Array<{
      token_hash: string;
      device_id: string | null;
      device_label: string | null;
      remember: number;
      created_at: string;
      last_seen_at: string;
      expires_at: string;
    }>;
    const charRows = this.db.raw
      .prepare(
        `SELECT cs.session_token_hash, cs.character_id, cs.last_seen_at, sv.summary_json
         FROM character_sessions cs
         LEFT JOIN saves sv ON sv.user_id = cs.user_id AND sv.character_id = cs.character_id AND sv.deleted_at IS NULL
         WHERE cs.user_id = ?`,
      )
      .all(session.userId) as Array<{ session_token_hash: string; character_id: string; last_seen_at: string; summary_json: string | null }>;
    const writerRows = this.db.raw
      .prepare(
        `SELECT ws.device_id, ws.character_id, ws.last_seen_at, sv.summary_json
         FROM character_writer_sessions ws
         JOIN character_heads h ON h.user_id = ws.user_id AND h.character_id = ws.character_id
           AND h.writer_session_id = ws.session_id AND h.writer_epoch = ws.writer_epoch AND h.deleted_at IS NULL
         LEFT JOIN saves sv ON sv.user_id = ws.user_id AND sv.character_id = ws.character_id AND sv.deleted_at IS NULL
         WHERE ws.user_id = ? AND ws.active = 1 AND ws.device_id IS NOT NULL`,
      )
      .all(session.userId) as Array<{ device_id: string; character_id: string; last_seen_at: string; summary_json: string | null }>;
    const nicknameOf = (characterId: string, summaryJson: string | null): string => {
      if (summaryJson) {
        try {
          const parsed = JSON.parse(summaryJson) as { nickname?: unknown };
          if (typeof parsed.nickname === 'string' && parsed.nickname) return parsed.nickname;
        } catch {
          /* ignore */
        }
      }
      return characterId;
    };
    const charsByToken = new Map<string, Array<{ characterId: string; nickname: string }>>();
    for (const c of charRows) {
      if (!isFreshIso(c.last_seen_at, nowMs)) continue;
      const list = charsByToken.get(c.session_token_hash) ?? [];
      list.push({ characterId: c.character_id, nickname: nicknameOf(c.character_id, c.summary_json) });
      charsByToken.set(c.session_token_hash, list);
    }
    const charsByDevice = new Map<string, Array<{ characterId: string; nickname: string }>>();
    for (const w of writerRows) {
      if (!isFreshIso(w.last_seen_at, nowMs)) continue;
      const list = charsByDevice.get(w.device_id) ?? [];
      list.push({ characterId: w.character_id, nickname: nicknameOf(w.character_id, w.summary_json) });
      charsByDevice.set(w.device_id, list);
    }
    const devices: DeviceSessionDto[] = rows.map((row) => {
      const deviceId = row.device_id ?? `dev_${row.token_hash.slice(0, 16)}`;
      const merged = new Map<string, { characterId: string; nickname: string }>();
      for (const c of charsByToken.get(row.token_hash) ?? []) merged.set(c.characterId, c);
      for (const c of charsByDevice.get(deviceId) ?? []) merged.set(c.characterId, c);
      const activeChars = [...merged.values()];
      return {
        deviceId,
        deviceLabel: row.device_label || '未知设备',
        current: row.token_hash === session.tokenHash,
        active: isFreshIso(row.last_seen_at, nowMs) || activeChars.length > 0,
        remember: row.remember === 1,
        createdAt: row.created_at,
        lastSeenAt: row.last_seen_at,
        expiresAt: row.expires_at,
        activeCharacters: activeChars,
      };
    });
    return { devices, serverTimeMs: nowMs };
  }

  /** 在设备列表里注销指定设备（可以是其他设备，也可以是本机） */
  revokeDevice(session: Session, deviceId: string): RevokeDeviceResult {
    if (!DEVICE_ID_RE.test(deviceId)) throw validationFailed('设备编号格式不对');
    return this.db.tx(() => {
      this.assertCurrent(session);
      const now = nowIso();
      const target = this.db.raw
        .prepare(
          `SELECT token_hash, device_id
           FROM sessions
           WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?
             AND (device_id = ? OR (device_id IS NULL AND ('dev_' || substr(token_hash, 1, 16)) = ?))`,
        )
        .get(session.userId, now, deviceId, deviceId) as { token_hash: string; device_id: string | null } | undefined;
      if (!target) throw notFound('找不到这个在线设备');
      this.revokeSessionToken(target.token_hash, now);
      return { revoked: true as const, isCurrent: target.token_hash === session.tokenHash };
    });
  }

  /** 续期：记录活动；剩余时间不到一半时把到期时间往后推 */
  touch(session: Session): Session {
    const now = Date.now();
    const remaining = new Date(session.expiresAt).getTime() - now;
    const ttl = session.remember ? this.config.rememberTtlMs : this.config.sessionTtlMs;
    if (remaining < ttl / 2) {
      const expiresAt = new Date(now + ttl).toISOString();
      this.db.raw.prepare('UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE token_hash = ?').run(new Date(now).toISOString(), expiresAt, session.tokenHash);
      return { ...session, expiresAt };
    }
    this.db.raw.prepare('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?').run(new Date(now).toISOString(), session.tokenHash);
    return session;
  }

  logout(request: FastifyRequest): void {
    const token = this.sessionToken(request);
    if (typeof token !== 'string' || token.length < 16 || token.length > 200) return;
    this.db.tx(() => {
      this.revokeSessionToken(sha256(token), nowIso());
    });
  }
}

const credentialsSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['username', 'password'],
  properties: {
    username: { type: 'string', maxLength: 64 },
    password: { type: 'string', maxLength: 256 },
    remember: { type: 'boolean' },
  },
} as const;

const characterClaimSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['characterId'],
  properties: {
    characterId: { type: 'string', maxLength: 64 },
    takeover: { type: 'boolean' },
  },
} as const;

const characterReleaseSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['characterId'],
  properties: { characterId: { type: 'string', maxLength: 64 } },
} as const;

/** 账号与设备接口。 */
export function authRoutes(app: FastifyInstance, auth: Auth): void {
  app.post<{ Body: { username: string; password: string } }>(
    '/auth/register',
    { schema: { body: credentialsSchema } },
    async (request, reply) => {
      // 注册成功就直接是登录状态
      const { dto, token } = await auth.register(request, request.body);
      auth.setSessionCookie(request, reply, token, false);
      return reply.status(201).send({ session: dto });
    },
  );

  app.post<{ Body: { username: string; password: string; remember?: boolean } }>(
    '/auth/login',
    { schema: { body: credentialsSchema } },
    async (request, reply) => {
      const { result, token } = await auth.login(request, request.body);
      if (result.status === 'ok' && token) auth.setSessionCookie(request, reply, token, result.session.remember);
      return reply.send(result);
    },
  );

  // 启动时用来确认「这台设备上有没有登录」：没有会话也是 200（session: null），不会在浏览器控制台留下 401
  app.get<{ Querystring: { characterId?: string } }>('/auth/session', async (request, reply) => {
    let session: Session | null = null;
    let revoked = false;
    try {
      session = auth.sessionOf(request);
    } catch (e) {
      if (e instanceof AppError && e.code === 'SESSION_REVOKED') revoked = true;
      else throw e;
    }
    if (!session) return { session: null, revoked, serverTimeMs: Date.now() };
    const touched = auth.touch(session);
    const token = auth.sessionToken(request);
    if (touched.expiresAt !== session.expiresAt && token) {
      auth.setSessionCookie(request, reply, token, touched.remember);
    }
    const characterId = typeof request.query?.characterId === 'string' ? request.query.characterId : undefined;
    const characterKickedFlag = characterId ? auth.checkCharacterSession(touched, characterId) : undefined;
    return {
      session: {
        user: { id: touched.userId, username: touched.username, createdAt: touched.createdAt },
        deviceId: touched.deviceId,
        expiresAt: touched.expiresAt,
        remember: touched.remember,
      },
      revoked: false,
      ...(characterKickedFlag !== undefined ? { characterKicked: characterKickedFlag } : {}),
      // 统一现实时钟的可信时间锚点（41 号 §5.2）：会话状态本来就会在恢复网络、回到前台时被查询
      serverTimeMs: Date.now(),
    };
  });

  app.post<{ Body: { characterId: string; takeover?: boolean } }>(
    '/auth/character/claim',
    { schema: { body: characterClaimSchema } },
    async (request) => {
      const session = auth.require(request);
      return auth.claimCharacter(session, request.body.characterId, request.body.takeover === true);
    },
  );

  app.post<{ Body: { characterId: string } }>(
    '/auth/character/release',
    { schema: { body: characterReleaseSchema } },
    async (request) => {
      const session = auth.require(request);
      auth.releaseCharacter(session, request.body.characterId);
      return { released: true };
    },
  );

  app.get('/auth/devices', async (request) => {
    const session = auth.require(request);
    return auth.listDevices(session);
  });

  app.delete<{ Params: { deviceId: string } }>('/auth/devices/:deviceId', async (request, reply) => {
    const session = auth.require(request);
    const res = auth.revokeDevice(session, request.params.deviceId);
    if (res.isCurrent) auth.clearSessionCookie(reply);
    return res;
  });

  app.post('/auth/logout', async (request, reply) => {
    auth.logout(request);
    auth.clearSessionCookie(reply);
    return reply.status(204).send();
  });
}
