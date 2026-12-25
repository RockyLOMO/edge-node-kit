/**
 * 50 号 §7：把「天气环境」接进一次游戏会话。
 *
 * - 一个角色一份：进角色时打开（worldEnvironment），换角色 / 退出时关掉；
 * - 5 分钟对一次服务器（真实天气、次数、祈愿、各城市环境是同一个接口，永远 200；上游连不上时只是 real 为空），
 *   真实天气在服务端 20 分钟缓存一份、和手机天气共用；许愿后立刻对；
 * - 每 60 秒把雪 / 湿 / 积水推进到现在；每 5 分钟、页面隐藏、退出时存一次检查点（本机缓存 + 服务端，服务端只收更新的那份）；
 * - 网络失败不报错：下次再试，界面看到「暂时连不上」；天气超过 60 分钟没有新的就当不知道，不伪造；
 * - 家长可以指定城市（本机设置）：不指定就按访问者的网络定位。
 * 纯逻辑都在 core/scene/worldEnvironment.ts；这里只有定时器、网络和存取。
 */
import { ApiError } from './auth/api';
import type { Game } from './game';
import { REAL_WEATHER_VALID_MS, worldEnvironment, type ActiveWish, type EnvironmentCheckpoint, type RealWeather } from './core/scene/weather/worldEnvironment';
import { worldClock } from './core/scene/clock/worldClock';
import type { WeatherDto, WeatherEnvironmentDto, WeatherWishDto, WeatherWorldStateDto } from '../../shared/protocol';
import type { WeatherCondition } from '../../shared/weather/weather';
import { weatherCityKey, weatherWishOption, type WeatherWishOption } from '../../shared/weather/weatherWish';

/** 本机设置：家长指定的天气城市（空 = 按网络定位） */
const WORLD_CITY_KEY = 'xw:weather-world-city';
/** 本机缓存的环境检查点：dreamtown.weatherEnv.<角色>.<城市> */
const ADVANCE_MS = 60_000;
const FETCH_MS = 20 * 60_000;
const QUOTA_MS = 5 * 60_000;
const CHECKPOINT_MS = 5 * 60_000;
/** 拉不到的时候多久再试 */
const RETRY_MS = 60_000;
/** 角色的存档还没传到云端（刚创建）：多久再对一次次数和祈愿 */
const PENDING_RETRY_MS = 20_000;
/** 时钟要走到下一分钟的哪一点才拉（每个账号错开，别都挤在第 20 分钟整） */
const jitterOf = (seed: string): number => {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return h % 120_000;
};

const isCondition = (value: unknown): value is WeatherCondition => {
  if (!value || typeof value !== 'object') return false;
  const c = value as { phenomenon?: unknown; intensity?: unknown };
  return typeof c.phenomenon === 'string' && typeof c.intensity === 'number' && Number.isInteger(c.intensity) && c.intensity >= 0 && c.intensity <= 3;
};

/** 服务端的天气 → 游戏环境用的一份实况 */
export function realWeatherOf(dto: WeatherDto, nowMs: number): RealWeather {
  const n = dto.normalizedCurrent;
  const valid = isCondition(n) ? n : null;
  const condition: WeatherCondition = valid ? { phenomenon: valid.phenomenon, intensity: valid.intensity } : { phenomenon: 'unknown', intensity: 0 };
  const observedAt = valid && typeof valid.validAt === 'number' && valid.validAt > 0 ? valid.validAt : nowMs;
  // 这份数据在服务端取到的时刻：从它起 60 分钟内算数；取不到就按收到它的时刻算
  const fetchedAt = Number.isFinite(Date.parse(dto.updatedAt)) ? Date.parse(dto.updatedAt) : nowMs;
  let validUntil = fetchedAt + REAL_WEATHER_VALID_MS;
  // 只有当前这一小时的预报时，这个小时过完就不再算数
  if (valid?.confidence === 'hourlyForecast') {
    const hourEnd = Math.floor(observedAt / 3_600_000) * 3_600_000 + 3_600_000 + 5 * 60_000;
    validUntil = Math.min(validUntil, Math.max(nowMs + 10 * 60_000, hourEnd));
  }
  // 太旧的（服务端已经标了过期，又超过了 60 分钟）不当实况用
  if (validUntil <= nowMs) validUntil = nowMs;
  const mode = dto.locationMode === 'auto' || dto.locationMode === 'fallback' ? dto.locationMode : 'manual';
  return {
    condition,
    temperatureC: valid && typeof valid.temperatureC === 'number' && Number.isFinite(valid.temperatureC) ? valid.temperatureC : null,
    city: dto.city,
    cityKey: weatherCityKey(dto.city),
    locationMode: mode,
    confidence: valid?.confidence ?? 'unknown',
    observedAt,
    fetchedAt: nowMs,
    stale: dto.stale === true,
    validUntil,
  };
}

export function wishOf(dto: WeatherWishDto | null | undefined): ActiveWish | null {
  // 只认 9 项里的一项（雨夹雪、乱传的强度都不接）
  if (!dto || !weatherWishOption(dto.phenomenon, dto.intensity)) return null;
  return { wishId: dto.wishId, condition: { phenomenon: dto.phenomenon, intensity: dto.intensity }, startedAt: dto.startedAt, expiresAt: dto.expiresAt };
}

const checkpointOf = (dto: WeatherEnvironmentDto): EnvironmentCheckpoint => ({
  cityKey: dto.cityKey,
  updatedAt: dto.updatedAt,
  snow: dto.snow,
  wet: dto.wet,
  puddle: dto.puddle,
  lastCondition: isCondition(dto.lastCondition) ? dto.lastCondition : null,
  lastTemperatureC: typeof dto.lastTemperatureC === 'number' && Number.isFinite(dto.lastTemperatureC) ? dto.lastTemperatureC : null,
});


export type WishOutcome =
  | { readonly ok: true; readonly state: WeatherWorldStateDto }
  | { readonly ok: false; readonly reason: 'active' | 'limit' | 'offline' | 'invalid'; readonly wish?: ActiveWish | null };

export class WeatherEnvironmentRuntime {
  private characterId: string | null = null;
  private sessionGeneration = 0;
  private cityChangeGeneration = 0;
  private timer = 0;
  private busy: Promise<void> | null = null;
  private nextFetchAt = 0;
  private nextQuotaAt = 0;
  private lastCheckpointAt = 0;
  private pendingWishAttempt: { key: string; commandId: string; inFlight: boolean } | null = null;
  private pendingEndAttempt: { commandId: string; inFlight: boolean } | null = null;
  /** 最近一次拉取有没有成功（世界状态或天气任一个） */
  online = false;

  constructor(private readonly game: Game) {
    if (typeof window === 'undefined') return;
    window.addEventListener('online', () => void this.refresh(true));
    window.addEventListener('pagehide', () => void this.checkpoint());
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') void this.checkpoint();
      else void this.refresh(true);
    });
  }

  /** 现在有没有打开的角色 */
  get opened(): boolean {
    return this.characterId !== null;
  }

  /** 家长指定的城市；没指定返回 null（按网络定位）。这次会话里改过就以改过的为准（存不进本机设置也生效） */
  city(): string | null {
    if (this.cityOverride !== undefined) return this.cityOverride || null;
    try {
      return window.localStorage.getItem(WORLD_CITY_KEY) || null;
    } catch {
      return null;
    }
  }

  private cityOverride: string | null | undefined;

  setCity(city: string | null): void {
    this.cityOverride = city;
    this.cityChangeGeneration += 1;
    try {
      if (city) window.localStorage.setItem(WORLD_CITY_KEY, city);
      else window.localStorage.removeItem(WORLD_CITY_KEY);
    } catch {
      /* 存不了：这一次会话里仍然生效 */
    }
    void this.refresh(true, true);
  }

  /** 进入一个角色 */
  async open(characterId: string): Promise<void> {
    this.close();
    this.sessionGeneration++;
    this.characterId = characterId;
    worldEnvironment.open([]);
    this.timer = window.setInterval(() => this.tick(), ADVANCE_MS);
    await this.refresh(true);
  }

  /** 离开角色：先把该存的存了，再停 */
  close(): void {
    void this.checkpoint();
    this.sessionGeneration += 1;
    if (this.timer) window.clearInterval(this.timer);
    this.timer = 0;
    this.characterId = null;
    this.busy = null;
    this.online = false;
    this.nextFetchAt = 0;
    this.nextQuotaAt = 0;
    this.lastCheckpointAt = 0;
    this.pendingWishAttempt = null;
    this.pendingEndAttempt = null;
    worldEnvironment.close();
  }

  /**
   * 对一次服务器：次数、祈愿、各城市环境、真实天气一起拿回来（同一个接口，手机天气共用服务端那一份缓存）。
   * force = 不管下次该什么时候拉；supersede = 城市切换时发新请求，覆盖尚未返回的旧请求。
   */
  async refresh(force = false, supersede = false): Promise<void> {
    const id = this.characterId;
    if (!id) return;
    if (this.busy && !supersede) return this.busy;
    const gen = this.sessionGeneration;
    const cityGen = this.cityChangeGeneration;
    const task = this.run(id, gen, cityGen, force).finally(() => {
      if (this.busy === task) this.busy = null;
    });
    this.busy = task;
    return task;
  }

  private async run(id: string, gen: number, cityGen: number, force: boolean): Promise<void> {
    const now = worldClock.realNow();
    if (!force && now < this.nextFetchAt && now < this.nextQuotaAt) return;
    const city = this.city();
    const state = await this.game.account.api.getWeatherWorld(id, city).catch(() => null);
    if (this.sessionGeneration !== gen || this.characterId !== id || this.cityChangeGeneration !== cityGen) return;
    const at = worldClock.realNow();
    this.nextFetchAt = at + (state?.real ? FETCH_MS + jitterOf(id) : RETRY_MS);
    this.nextQuotaAt = at + QUOTA_MS;
    this.online = Boolean(state);
    if (!state) return;
    // 存档还没传到云端：次数和祈愿还没有，过一会儿再看；真实天气等传上来一起拿
    if (state.pending) {
      this.nextFetchAt = at + PENDING_RETRY_MS;
      this.nextQuotaAt = at + PENDING_RETRY_MS;
      return;
    }
    this.applyState(state);
    if (state.real) worldEnvironment.setReal(realWeatherOf(state.real, at), at);
    else this.nextFetchAt = at + RETRY_MS;
  }

  private applyState(state: WeatherWorldStateDto): void {
    if (Array.isArray(state.environments)) worldEnvironment.merge(state.environments.map(checkpointOf));
    worldEnvironment.setQuota({ usedToday: state.usedToday, perDay: state.perDay, wish: wishOf(state.wish) });
  }

  /** 每分钟：推进；到了点就拉新数据、存检查点 */
  private tick(): void {
    if (!this.characterId) return;
    worldEnvironment.advanceTo();
    const now = worldClock.realNow();
    if (now >= this.nextFetchAt || now >= this.nextQuotaAt) void this.refresh();
    if (now - this.lastCheckpointAt >= CHECKPOINT_MS) void this.checkpoint();
  }

  /** 存检查点：仅向服务端报告较新的记录 */
  async checkpoint(): Promise<void> {
    const id = this.characterId;
    const gen = this.sessionGeneration;
    if (!id) return;
    this.lastCheckpointAt = worldClock.realNow();
    const dirty = worldEnvironment.dirtyCheckpoints();
    if (!dirty.length) return;
    if (!this.game.play?.online) return;
    const api = this.game.account.api;
    for (const cp of dirty) {
      try {
        await api.saveWeatherEnvironment(id, {
          cityKey: cp.cityKey,
          snow: cp.snow,
          wet: cp.wet,
          puddle: cp.puddle,
          updatedAt: cp.updatedAt,
          lastCondition: cp.lastCondition,
          lastTemperatureC: cp.lastTemperatureC,
        });
        if (this.sessionGeneration === gen && this.characterId === id) {
          worldEnvironment.saved(cp.cityKey, cp.updatedAt);
        }
      } catch {
        /* 失败保留当前页面的脏标记 */
      }
    }
  }

  /** 向天气仙女祈愿。replace：上一次还在生效时明确替换（再消耗 1 次）；同参数超时重试复用同一 commandId */
  async wish(option: WeatherWishOption, replace: boolean): Promise<WishOutcome> {
    const id = this.characterId;
    const gen = this.sessionGeneration;
    if (!id) return { ok: false, reason: 'offline' };
    const key = `${id}|${option.phenomenon}|${option.intensity}|${replace ? '1' : '0'}`;
    if (this.pendingWishAttempt?.inFlight) return { ok: false, reason: 'offline' };
    const attempt =
      this.pendingWishAttempt && this.pendingWishAttempt.key === key
        ? this.pendingWishAttempt
        : { key, commandId: crypto.randomUUID(), inFlight: false };
    attempt.inFlight = true;
    this.pendingWishAttempt = attempt;
    try {
      const state = await this.game.account.api.wishWeather(id, {
        commandId: attempt.commandId,
        phenomenon: option.phenomenon,
        intensity: option.intensity,
        replace,
      });
      attempt.inFlight = false;
      if (this.pendingWishAttempt === attempt) this.pendingWishAttempt = null;
      if (this.sessionGeneration !== gen || this.characterId !== id) return { ok: false, reason: 'offline' };
      this.applyState(state);
      this.nextQuotaAt = worldClock.realNow() + QUOTA_MS;
      this.online = true;
      return { ok: true, state };
    } catch (e) {
      attempt.inFlight = false;
      if (e instanceof ApiError) {
        if (this.pendingWishAttempt === attempt) this.pendingWishAttempt = null;
        if (e.code === 'WEATHER_WISH_ACTIVE') return { ok: false, reason: 'active', wish: wishOf(e.details?.wish as WeatherWishDto | undefined) };
        if (e.code === 'WEATHER_WISH_LIMIT') return { ok: false, reason: 'limit' };
        if (e.code === 'VALIDATION_FAILED') return { ok: false, reason: 'invalid' };
      }
      // 网络超时或连接中断：保留同一个 commandId，下次同参数重试直接幂等重放
      return { ok: false, reason: 'offline' };
    }
  }

  /** 提前结束魔法天气（不退次数）；超时重试复用同一 commandId */
  async endWish(): Promise<WishOutcome> {
    const id = this.characterId;
    const gen = this.sessionGeneration;
    if (!id) return { ok: false, reason: 'offline' };
    if (this.pendingEndAttempt?.inFlight) return { ok: false, reason: 'offline' };
    const attempt = this.pendingEndAttempt ?? { commandId: crypto.randomUUID(), inFlight: false };
    attempt.inFlight = true;
    this.pendingEndAttempt = attempt;
    try {
      const state = await this.game.account.api.endWeatherWish(id, attempt.commandId);
      attempt.inFlight = false;
      if (this.pendingEndAttempt === attempt) this.pendingEndAttempt = null;
      if (this.sessionGeneration !== gen || this.characterId !== id) return { ok: false, reason: 'offline' };
      this.applyState(state);
      this.online = true;
      return { ok: true, state };
    } catch (e) {
      attempt.inFlight = false;
      if (e instanceof ApiError) {
        if (this.pendingEndAttempt === attempt) this.pendingEndAttempt = null;
        return { ok: false, reason: e.code === 'VALIDATION_FAILED' ? 'invalid' : 'offline' };
      }
      return { ok: false, reason: 'offline' };
    }
  }
}
