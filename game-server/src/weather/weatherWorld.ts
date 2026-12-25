/**
 * 50 号 §7.3、§8：一个角色的「天气世界」——天气仙女的祈愿（权威次数、进行中的祈愿）和户外环境记录（雪 / 湿 / 积水）。
 *
 * - 祈愿：每天（小镇日界 Asia/Shanghai）最多 2 次、免费、真实时间 30 分钟；次数和有效期以服务端时钟为准，
 *   云存档覆盖不了（这些不在存档 JSON 里）；提前结束不退次数；同一个 commandId 重试返回同一结果、不重复扣次数；
 *   上一次还在生效时必须明确 `replace` 才替换并再消耗 1 次；不写钱包、不发奖励。
 * - 环境记录：每个角色每座城市一行，客户端每 5 分钟报一次，更新时刻只往前（时钟回拨、旧设备、重复上报都不回滚），
 *   最近 4 座城市以外的从最久没更新的开始扔；服务端不逐帧推进环境，只保管检查点。
 * - 没有任何位置信息：这里不存 IP，城市键只是城市名。
 */
import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Auth, Session } from '../auth/auth.ts';
import type { WeatherService } from './weather.ts';
import type { Db } from '../db.ts';
import { AppError, notFound, validationFailed as badRequest } from '../errors.ts';
import type {
  WeatherEnvironmentRequest,
  WeatherEnvironmentResult,
  WeatherWishDto,
  WeatherWishEndRequest,
  WeatherWishRequest,
  WeatherWorldStateDto,
} from '../../../shared/protocol.ts';
import type { WeatherCondition, WeatherIntensity, WeatherPhenomenon } from '../../../shared/weather/weather.ts';
import {
  WEATHER_ENVIRONMENT_CITY_LIMIT,
  WEATHER_WISH_DURATION_MS,
  WEATHER_WISH_PER_DAY,
  WEATHER_WISH_RETENTION_MS,
  townDayKey,
  weatherWishOption,
} from '../../../shared/weather/weatherWish.ts';

const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const COMMAND_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const CITY_KEY_MAX = 64;
/** 客户端的时钟最多允许比服务端快多少（超出就按服务端的现在算） */
const CLOCK_SKEW_MS = 5 * 60_000;
const CLEANUP_INTERVAL_MS = 10 * 60_000;

interface WishRow {
  wish_id: string;
  phenomenon: WeatherPhenomenon;
  intensity: number;
  started_at: number;
  expires_at: number;
  ended_at: number | null;
}

interface EnvironmentRow {
  city_key: string;
  snow: number;
  wet: number;
  puddle: number;
  updated_at: number;
  condition_json: string | null;
  temperature_c: number | null;
}

const WISH_COLUMNS = 'wish_id, phenomenon, intensity, started_at, expires_at, ended_at';
const ENV_COLUMNS = 'city_key, snow, wet, puddle, updated_at, condition_json, temperature_c';

const hashOf = (payload: unknown): string => createHash('sha256').update(JSON.stringify(payload)).digest('hex');

const clamp100 = (v: number): number => (v < 0 ? 0 : v > 100 ? 100 : v);

const finiteOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** 请求体里的天气条件：现象合法、强度是 0..3 的整数才收，其它一律当 null（不猜） */
function conditionOf(value: unknown): WeatherCondition | null {
  if (!value || typeof value !== 'object') return null;
  const phenomenon = (value as { phenomenon?: unknown }).phenomenon;
  const intensity = (value as { intensity?: unknown }).intensity;
  const phenomena: readonly string[] = ['clear', 'cloudy', 'rain', 'snow', 'sleet', 'fog', 'unknown'];
  if (typeof phenomenon !== 'string' || !phenomena.includes(phenomenon)) return null;
  if (typeof intensity !== 'number' || !Number.isInteger(intensity) || intensity < 0 || intensity > 3) return null;
  return { phenomenon: phenomenon as WeatherPhenomenon, intensity: intensity as WeatherIntensity };
}

const conditionJson = (c: WeatherCondition | null): string | null => (c ? JSON.stringify(c) : null);

export class WeatherWorldService {
  private readonly db: Db;
  private readonly nowMs: () => number;
  private lastCleanupMs = 0;

  constructor(db: Db, nowMs: () => number = () => Date.now()) {
    this.db = db;
    this.nowMs = nowMs;
  }

  /** 云端有没有这位用户的这个角色（存档在不在、没被删） */
  private hasCharacter(userId: string, characterId: string): boolean {
    const row = this.db.raw.prepare('SELECT deleted_at FROM saves WHERE user_id = ? AND character_id = ?').get(userId, characterId) as { deleted_at: string | null } | undefined;
    return Boolean(row && !row.deleted_at);
  }

  /** 这个角色是不是这位用户的（看云存档在不在）；不是就 404，不透露别人有没有这个角色 */
  private assertCharacter(userId: string, characterId: string): void {
    if (!ID_RE.test(characterId)) throw badRequest('角色编号不正确');
    if (!this.hasCharacter(userId, characterId)) throw notFound('云端找不到这个角色');
  }

  /** 没结束、也还没到期的那一条 */
  private openWish(userId: string, characterId: string): WishRow | undefined {
    return this.db.raw
      .prepare(`SELECT ${WISH_COLUMNS} FROM weather_wishes WHERE user_id = ? AND character_id = ? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1`)
      .get(userId, characterId) as WishRow | undefined;
  }

  private usedToday(userId: string, characterId: string, dayKey: string): number {
    const row = this.db.raw.prepare('SELECT used FROM weather_wish_days WHERE user_id = ? AND character_id = ? AND day_key = ?').get(userId, characterId, dayKey) as { used: number } | undefined;
    return row?.used ?? 0;
  }

  /** 到期了的祈愿记成「已结束」（结束时记它的到期时刻），这样进行中的那一条始终唯一 */
  private settleExpired(userId: string, characterId: string, now: number): void {
    this.db.raw
      .prepare('UPDATE weather_wishes SET ended_at = expires_at WHERE user_id = ? AND character_id = ? AND ended_at IS NULL AND expires_at <= ?')
      .run(userId, characterId, now);
  }

  private wishDto(row: WishRow | undefined, now: number): WeatherWishDto | null {
    if (!row || (row.ended_at !== null && row.ended_at <= now) || row.expires_at <= now) return null;
    return { wishId: row.wish_id, phenomenon: row.phenomenon as WeatherWishDto['phenomenon'], intensity: row.intensity as WeatherIntensity, startedAt: row.started_at, expiresAt: row.expires_at };
  }

  /**
   * 读状态。存档还没传到云端的角色（刚创建）也正常回 200：次数和环境都还没有，标 pending；
   * 别人的角色和不存在的一样（都是 pending），不透露它存不存在。
   */
  state(userId: string, characterId: string): WeatherWorldStateDto {
    if (!ID_RE.test(characterId)) throw badRequest('角色编号不正确');
    const now = this.nowMs();
    const dayKey = townDayKey(now);
    if (!this.hasCharacter(userId, characterId)) {
      return { serverTimeMs: now, dayKey, usedToday: 0, perDay: WEATHER_WISH_PER_DAY, wishDurationMs: WEATHER_WISH_DURATION_MS, wish: null, environments: [], real: null, realUnavailable: true, pending: true };
    }
    this.settleExpired(userId, characterId, now);
    const rows = this.db.raw.prepare(`SELECT ${ENV_COLUMNS} FROM weather_environments WHERE user_id = ? AND character_id = ? ORDER BY updated_at DESC`).all(userId, characterId) as unknown as EnvironmentRow[];
    return {
      serverTimeMs: now,
      dayKey,
      real: null,
      realUnavailable: true,
      pending: false,
      usedToday: this.usedToday(userId, characterId, dayKey),
      perDay: WEATHER_WISH_PER_DAY,
      wishDurationMs: WEATHER_WISH_DURATION_MS,
      wish: this.wishDto(this.openWish(userId, characterId), now),
      environments: rows.map((r) => {
        let lastCondition: WeatherCondition | null = null;
        try {
          lastCondition = conditionOf(JSON.parse(r.condition_json ?? 'null'));
        } catch {
          lastCondition = null;
        }
        return { cityKey: r.city_key, snow: r.snow, wet: r.wet, puddle: r.puddle, updatedAt: r.updated_at, lastCondition, lastTemperatureC: r.temperature_c };
      }),
    };
  }

  /** 同一个 commandId 以前处理过：参数一样就原样重放（不再扣次数），参数不一样报 409 */
  private replayOrAssertNew(userId: string, characterId: string, commandId: string, payloadHash: string): boolean {
    const prev = this.db.raw
      .prepare('SELECT payload_hash FROM weather_wish_receipts WHERE user_id = ? AND character_id = ? AND command_id = ?')
      .get(userId, characterId, commandId) as { payload_hash: string } | undefined;
    if (!prev) return false;
    if (prev.payload_hash !== payloadHash) throw new AppError('REQUEST_ID_REUSED', 409, '同一个 commandId 携带了不同的祈愿内容');
    return true;
  }

  private saveReceipt(userId: string, characterId: string, commandId: string, payloadHash: string, now: number): void {
    this.db.raw
      .prepare('INSERT INTO weather_wish_receipts (command_id, user_id, character_id, payload_hash, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(commandId, userId, characterId, payloadHash, now);
  }

  /** 记录只留最近 7 天（次数按日、回执、已结束的祈愿）；进行中的那一条永远不会被清 */
  private cleanup(now: number): void {
    if (now - this.lastCleanupMs < CLEANUP_INTERVAL_MS && this.lastCleanupMs <= now) return;
    this.lastCleanupMs = now;
    const cutoff = now - WEATHER_WISH_RETENTION_MS;
    this.db.raw.prepare('DELETE FROM weather_wish_receipts WHERE created_at < ?').run(cutoff);
    this.db.raw.prepare('DELETE FROM weather_wishes WHERE ended_at IS NOT NULL AND ended_at < ?').run(cutoff);
    // 当日次数：按日键比，不用时间戳（日键就是小镇当地日期）
    const keepFromKey = townDayKey(cutoff);
    this.db.raw.prepare('DELETE FROM weather_wish_days WHERE day_key < ?').run(keepFromKey);
  }

  /** 开始一次祈愿（替换进行中的那次要带 replace）。整个事务串行执行：两台设备同时点也只会扣它该扣的次数 */
  startWish(auth: Auth, session: Session, userId: string, characterId: string, req: WeatherWishRequest): WeatherWorldStateDto {
    if (typeof req.commandId !== 'string' || !COMMAND_ID_RE.test(req.commandId)) throw badRequest('缺少合法的 commandId');
    const option = weatherWishOption(req.phenomenon, req.intensity);
    if (!option) throw badRequest('这不在可以祈愿的天气里');
    const payloadHash = hashOf({ kind: 'wish', phenomenon: option.phenomenon, intensity: option.intensity, replace: req.replace === true });
    return this.db.tx(() => {
      auth.assertCurrent(session);
      auth.assertCharacterAccess(session, characterId);
      this.assertCharacter(userId, characterId);
      const now = this.nowMs();
      this.cleanup(now);
      this.settleExpired(userId, characterId, now);
      if (!this.replayOrAssertNew(userId, characterId, req.commandId, payloadHash)) {
        const open = this.openWish(userId, characterId);
        if (open && !req.replace) {
          throw new AppError('WEATHER_WISH_ACTIVE', 409, '上一次的魔法天气还在生效，要先结束它，或者换成新的', { wish: this.wishDto(open, now) });
        }
        const dayKey = townDayKey(now);
        const used = this.usedToday(userId, characterId, dayKey);
        if (used >= WEATHER_WISH_PER_DAY) {
          throw new AppError('WEATHER_WISH_LIMIT', 409, '今天的两次魔法天气都用完啦，明天再来找天气仙女吧', { usedToday: used, perDay: WEATHER_WISH_PER_DAY, dayKey });
        }
        if (open) this.db.raw.prepare('UPDATE weather_wishes SET ended_at = ?, end_command_id = ? WHERE wish_id = ?').run(now, req.commandId, open.wish_id);
        this.db.raw
          .prepare('INSERT INTO weather_wishes (wish_id, user_id, character_id, phenomenon, intensity, started_at, expires_at, start_command_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(`ww_${randomUUID().replaceAll('-', '').slice(0, 20)}`, userId, characterId, option.phenomenon, option.intensity, now, now + WEATHER_WISH_DURATION_MS, req.commandId);
        this.db.raw
          .prepare('INSERT INTO weather_wish_days (user_id, character_id, day_key, used) VALUES (?, ?, ?, 1) ON CONFLICT(user_id, character_id, day_key) DO UPDATE SET used = used + 1')
          .run(userId, characterId, dayKey);
        this.saveReceipt(userId, characterId, req.commandId, payloadHash, now);
      }
      return this.state(userId, characterId);
    });
  }

  /** 提前结束进行中的祈愿（不退次数）；没有进行中的也不报错（重复点、两台设备各点一次都一样） */
  endWish(auth: Auth, session: Session, userId: string, characterId: string, req: WeatherWishEndRequest): WeatherWorldStateDto {
    if (typeof req.commandId !== 'string' || !COMMAND_ID_RE.test(req.commandId)) throw badRequest('缺少合法的 commandId');
    const payloadHash = hashOf({ kind: 'end' });
    return this.db.tx(() => {
      auth.assertCurrent(session);
      auth.assertCharacterAccess(session, characterId);
      this.assertCharacter(userId, characterId);
      const now = this.nowMs();
      this.settleExpired(userId, characterId, now);
      if (!this.replayOrAssertNew(userId, characterId, req.commandId, payloadHash)) {
        this.db.raw.prepare('UPDATE weather_wishes SET ended_at = ?, end_command_id = ? WHERE user_id = ? AND character_id = ? AND ended_at IS NULL').run(now, req.commandId, userId, characterId);
        this.saveReceipt(userId, characterId, req.commandId, payloadHash, now);
      }
      return this.state(userId, characterId);
    });
  }

  /** 客户端报上来的一份环境记录：只有比服务端记的更新才收 */
  saveEnvironment(auth: Auth, session: Session, userId: string, characterId: string, req: WeatherEnvironmentRequest): WeatherEnvironmentResult {
    const now = this.nowMs();
    const cityKey = typeof req.cityKey === 'string' ? req.cityKey.trim() : '';
    if (!cityKey) throw badRequest('不知道是哪座城市，先不记环境');
    if (cityKey.length > CITY_KEY_MAX) throw badRequest('城市名太长了');
    const snow = clamp100(finiteOrNull(req.snow) ?? 0);
    const wet = clamp100(finiteOrNull(req.wet) ?? 0);
    const puddle = Math.min(wet, clamp100(finiteOrNull(req.puddle) ?? 0));
    const askedAt = finiteOrNull(req.updatedAt);
    if (askedAt === null) throw badRequest('缺少更新时刻');
    // 客户端的钟快了就按服务端的现在算；往回拨的上报直接不收
    const updatedAt = Math.min(Math.round(askedAt), now + CLOCK_SKEW_MS);
    const lastTemperatureC = finiteOrNull(req.lastTemperatureC);
    return this.db.tx(() => {
      auth.assertCurrent(session);
      auth.assertCharacterAccess(session, characterId);
      this.assertCharacter(userId, characterId);
      const prev = this.db.raw
        .prepare('SELECT updated_at FROM weather_environments WHERE user_id = ? AND character_id = ? AND city_key = ?')
        .get(userId, characterId, cityKey) as { updated_at: number } | undefined;
      if (prev && prev.updated_at >= updatedAt) return { accepted: false, updatedAt: prev.updated_at, serverTimeMs: now };
      this.db.raw
        .prepare(
          `INSERT INTO weather_environments (user_id, character_id, city_key, snow, wet, puddle, updated_at, condition_json, temperature_c) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(user_id, character_id, city_key) DO UPDATE SET snow = excluded.snow, wet = excluded.wet, puddle = excluded.puddle, updated_at = excluded.updated_at, condition_json = excluded.condition_json, temperature_c = excluded.temperature_c`,
        )
        .run(userId, characterId, cityKey, snow, wet, puddle, updatedAt, conditionJson(conditionOf(req.lastCondition)), lastTemperatureC);
      // 只留最近几座城市：最久没更新的先扔
      const stale = this.db.raw
        .prepare('SELECT city_key FROM weather_environments WHERE user_id = ? AND character_id = ? ORDER BY updated_at DESC, city_key LIMIT -1 OFFSET ?')
        .all(userId, characterId, WEATHER_ENVIRONMENT_CITY_LIMIT) as { city_key: string }[];
      for (const row of stale) this.db.raw.prepare('DELETE FROM weather_environments WHERE user_id = ? AND character_id = ? AND city_key = ?').run(userId, characterId, row.city_key);
      return { accepted: true, updatedAt, serverTimeMs: now };
    });
  }

  /** 角色被删除：它的祈愿、次数和环境记录一起清掉 */
  forgetCharacter(userId: string, characterId: string): void {
    const db = this.db.raw;
    db.prepare('DELETE FROM weather_wishes WHERE user_id = ? AND character_id = ?').run(userId, characterId);
    db.prepare('DELETE FROM weather_wish_days WHERE user_id = ? AND character_id = ?').run(userId, characterId);
    db.prepare('DELETE FROM weather_wish_receipts WHERE user_id = ? AND character_id = ?').run(userId, characterId);
    db.prepare('DELETE FROM weather_environments WHERE user_id = ? AND character_id = ?').run(userId, characterId);
  }
}

/** 角色被删除时调用（不依赖服务实例，存档模块直接用） */
export function forgetWeatherWorld(db: Db, userId: string, characterId: string): void {
  new WeatherWorldService(db).forgetCharacter(userId, characterId);
}

/** 一次读状态带上真实天气：手机天气和游戏环境共用服务端同一份缓存；上游关着 / 连不上时 real 为 null，接口照样 200 */
export async function weatherWorldOf(
  world: WeatherWorldService,
  weather: WeatherService,
  userId: string,
  characterId: string,
  city: string | undefined,
  clientIp: string | undefined,
): Promise<WeatherWorldStateDto> {
  const state = world.state(userId, characterId);
  // 存档还没传上来：不去问上游（问了也没有这座城市归属的角色），等传上来再对
  if (state.pending) return { ...state, real: null, realUnavailable: true };
  try {
    return { ...state, real: await weather.getWeather(userId, city, clientIp), realUnavailable: false };
  } catch (e) {
    if (e instanceof AppError && e.code === 'WEATHER_UNAVAILABLE') return { ...state, real: null, realUnavailable: true };
    throw e;
  }
}

const ID_PARAMS = { type: 'object', required: ['characterId'], properties: { characterId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$' } } } as const;

/** GET /saves/:characterId/weather-world[?city=]、POST …/wish、POST …/wish/end、PUT …/environment */
export function weatherWorldRoutes(app: FastifyInstance, auth: Auth, world: WeatherWorldService, weather: WeatherService): void {
  app.get('/saves/:characterId/weather-world', { schema: { params: ID_PARAMS } }, async (request: FastifyRequest) => {
    const session = auth.require(request);
    const { characterId } = request.params as { characterId: string };
    auth.assertCurrent(session);
    auth.assertCharacterAccess(session, characterId);
    const q = request.query as { city?: string };
    // request.ip 只有在配了 TRUST_PROXY 时才采信 X-Forwarded-For（和手机天气是同一条规矩）
    return weatherWorldOf(world, weather, session.userId, characterId, typeof q.city === 'string' && q.city.trim() ? q.city : undefined, request.ip);
  });
  app.post('/saves/:characterId/weather-world/wish', { schema: { params: ID_PARAMS } }, async (request: FastifyRequest) => {
    const session = auth.require(request);
    const { characterId } = request.params as { characterId: string };
    return world.startWish(auth, session, session.userId, characterId, (request.body ?? {}) as WeatherWishRequest);
  });
  app.post('/saves/:characterId/weather-world/wish/end', { schema: { params: ID_PARAMS } }, async (request: FastifyRequest) => {
    const session = auth.require(request);
    const { characterId } = request.params as { characterId: string };
    return world.endWish(auth, session, session.userId, characterId, (request.body ?? {}) as WeatherWishEndRequest);
  });
  app.put('/saves/:characterId/weather-world/environment', { schema: { params: ID_PARAMS } }, async (request: FastifyRequest) => {
    const session = auth.require(request);
    const { characterId } = request.params as { characterId: string };
    return world.saveEnvironment(auth, session, session.userId, characterId, (request.body ?? {}) as WeatherEnvironmentRequest);
  });
}
