/**
 * 50 号 §7.1–§7.3、§8：一个角色的天气环境（WorldEnvironmentService）——真实天气、祈愿、雪 / 湿 / 积水怎么一起推进。
 * 时钟注入，不等真实时间。对得上公式的地方都用 advanceSurfaceMemory 另算一遍来比。
 */
import { describe, expect, it } from 'vitest';
import { WEATHER_WISH_OPTIONS, isSameWeatherWish, townDayKey, weatherWishOption } from '../../../../shared/weather/weatherWish';
import {
  ENV_RATES,
  REAL_WEATHER_VALID_MS,
  UNKNOWN_TEMPERATURE_WINDOW_MS,
  WorldEnvironmentService,
  advanceSurfaceMemory,
  type ActiveWish,
  type EnvironmentSegment,
  type RealWeather,
  type WorldEnvironmentService as ServiceType,
} from '../../../src/core/scene/weather/worldEnvironment';
import type { WeatherCondition } from '../../../../shared/weather/weather';
import type { WeatherDto, WeatherWishDto } from '../../../../shared/protocol';
import { realWeatherOf, wishOf } from '../../../src/weatherEnvironment';
import { roomTimeOfMinute, autoRoomTimeAt } from '../../../src/core/save/default';
import { weatherKindOf } from '../../../src/core/scene/weather/weatherWords';
import { renderRoomSVG } from '../../../src/renderers/home/roomScene';
import { roomOf } from '../../../src/core/rules';
import { loadContent, freshSave } from '../../helpers';

/**
 * 两次结果对得上。积分每一步都保留 4 位小数，一分钟一推和一次推完小时会差在 0.01 以内（不是公式差），
 * 公式本身由 doc50SurfaceWeather 逐条钉死；这里 eps 默认给 0.01。
 */
const near = (a: number, b: number, eps = 0.01): void => expect(Math.abs(a - b)).toBeLessThan(eps);

/** 小镇当地 2026-12-10 10:00:00（Asia/Shanghai，白天）的 UTC 毫秒 */
const T = Date.UTC(2026, 11, 10, 2, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;

const cond = (phenomenon: WeatherCondition['phenomenon'], intensity = 1): WeatherCondition => ({ phenomenon, intensity } as WeatherCondition);

function world(startMs = T): { svc: ServiceType; now: () => number; set: (ms: number) => void } {
  let now = startMs;
  const svc = new WorldEnvironmentService(() => now);
  return { svc, now: () => now, set: (ms) => (now = ms) };
}

function real(condition: WeatherCondition, temperatureC: number | null, city = '上海', over: Partial<RealWeather> = {}): RealWeather {
  return {
    condition,
    temperatureC,
    city,
    cityKey: city,
    locationMode: 'auto',
    confidence: 'observed',
    observedAt: T,
    fetchedAt: T,
    stale: false,
    validUntil: T + REAL_WEATHER_VALID_MS,
    ...over,
  };
}

/** 把 real 的时刻整体挪到 at */
const at = (r: RealWeather, ms: number): RealWeather => ({ ...r, observedAt: ms, fetchedAt: ms, validUntil: ms + REAL_WEATHER_VALID_MS });

describe('50 号 §8：祈愿的 9 个选项和日界（shared/weatherWish）', () => {
  it('9 项：晴、阴、小 / 中 / 大雨、小 / 中 / 大雪、雾；不在表里的组合不算', () => {
    expect(WEATHER_WISH_OPTIONS.map((o) => `${o.phenomenon}${o.intensity}`)).toEqual(['clear0', 'cloudy0', 'rain1', 'rain2', 'rain3', 'snow1', 'snow2', 'snow3', 'fog1']);
    expect(weatherWishOption('rain', 2)?.en).toBe('Moderate Rain');
    expect(weatherWishOption('rain', 0)).toBeNull();
    expect(weatherWishOption('sleet', 1)).toBeNull();
    expect(weatherWishOption('snow', 4)).toBeNull();
    expect(weatherWishOption('clear', '0')).toBeNull();
    // 英文都不重复（语音目录按文本登记）
    expect(new Set(WEATHER_WISH_OPTIONS.map((o) => o.en)).size).toBe(9);
  });

  it('「现在已经是这个天气」：雨雪要强度一样，晴阴雾只看现象；没有天气就不算', () => {
    const rain2 = weatherWishOption('rain', 2)!;
    const snow1 = weatherWishOption('snow', 1)!;
    const fog = weatherWishOption('fog', 1)!;
    expect(isSameWeatherWish(rain2, cond('rain', 2))).toBe(true);
    expect(isSameWeatherWish(rain2, cond('rain', 3))).toBe(false);
    expect(isSameWeatherWish(rain2, cond('sleet', 2))).toBe(false);
    expect(isSameWeatherWish(snow1, cond('rain', 1))).toBe(false);
    expect(isSameWeatherWish(fog, cond('fog', 3))).toBe(true);
    expect(isSameWeatherWish(weatherWishOption('clear', 0)!, cond('clear', 0))).toBe(true);
    expect(isSameWeatherWish(fog, null)).toBe(false);
    expect(isSameWeatherWish(fog, cond('unknown', 0))).toBe(false);
  });

  it('日界按小镇时区：当地 23:59 和 00:01 分属两天', () => {
    expect(townDayKey(Date.UTC(2026, 11, 10, 15, 59))).toBe('2026-12-10');
    expect(townDayKey(Date.UTC(2026, 11, 10, 16, 0))).toBe('2026-12-11');
    expect(townDayKey(T)).toBe('2026-12-10');
  });
});

describe('50 号 §7.1：真实天气、祈愿、一个环境', () => {
  it('还不知道天气时不猜：有效天气 unknown、城市记忆为空、什么都没积', () => {
    const w = world();
    w.svc.open([]);
    const s = w.svc.snapshot;
    expect(s).toMatchObject({ real: null, realKnown: false, wish: null, magic: false, effective: { phenomenon: 'unknown', intensity: 0 }, memory: { snow: 0, wet: 0, puddle: 0 } });
    expect(w.svc.checkpoint()).toBeNull();
    expect(w.svc.advanceTo(w.now() + HOUR)).toBe(false);
  });

  it('拿到真实天气才有第一份城市记忆；之后每分钟推进，湿润按雨的强度累加', () => {
    const w = world();
    w.svc.open([]);
    w.svc.setReal(real(cond('rain', 2), 12));
    expect(w.svc.snapshot).toMatchObject({ realKnown: true, magic: false, effective: { phenomenon: 'rain', intensity: 2 }, effectiveTemperatureC: 12 });
    expect(w.svc.checkpoint()).toMatchObject({ cityKey: '上海', updatedAt: T, snow: 0, wet: 0, puddle: 0 });

    for (let i = 0; i < 60; i++) {
      w.set(T + (i + 1) * MIN);
      w.svc.advanceTo();
    }
    const s = w.svc.snapshot;
    const want = advanceSurfaceMemory({ snow: 0, wet: 0, puddle: 0 }, { condition: cond('rain', 2), temperatureC: 12, hours: 1, daylight: true, known: true });
    near(s.memory.wet, want.wet);
    near(s.memory.wet, ENV_RATES.rainGain[2], 1.5);
    expect(s.memory.snow).toBe(0);
    expect(s.memory.puddle, '地面湿到 60 才开始积水：二十几还不够').toBe(0);
    expect(w.svc.checkpoint()!.updatedAt).toBe(T + HOUR);
    expect(w.svc.dirtyCheckpoints().map((c) => c.cityKey)).toEqual(['上海']);
  });

  it('祈愿盖过真实天气：下雪的祈愿在 5℃ 也积得起来（按 0℃ 算），到期的那一刻换回真实天气', () => {
    const w = world();
    w.svc.open([]);
    w.svc.setReal(real(cond('rain', 1), 5, '上海', { validUntil: T + 2 * HOUR }));
    w.set(T + 10 * MIN);
    w.svc.advanceTo();
    const wish: ActiveWish = { wishId: 'ww_1', condition: cond('snow', 3), startedAt: T + 10 * MIN, expiresAt: T + 40 * MIN };
    w.svc.setWish(wish);
    const s = w.svc.snapshot;
    expect(s).toMatchObject({ magic: true, wish, effective: { phenomenon: 'snow', intensity: 3 }, effectiveTemperatureC: 0 });
    expect(s.real!.condition, '真实天气不被祈愿改写').toEqual(cond('rain', 1));

    w.set(T + 70 * MIN);
    w.svc.advanceTo();
    // [10, 40] 分钟：大雪 3，气温按 0℃（融雪 0.2/h，雨夹着不算）；[40, 70] 分钟：小雨 1、5℃
    const want = advanceSurfaceMemory({ snow: 0, wet: 0, puddle: 0 }, { condition: cond('rain', 1), temperatureC: 5, hours: 10 / 60, daylight: true, known: true });
    const afterWish = advanceSurfaceMemory(want, { condition: cond('snow', 3), temperatureC: 0, hours: 0.5, daylight: true, known: true });
    const done = advanceSurfaceMemory(afterWish, { condition: cond('rain', 1), temperatureC: 5, hours: 0.5, daylight: true, known: true });
    const m = w.svc.snapshot.memory;
    near(m.snow, done.snow);
    near(m.wet, done.wet);
    near(m.puddle, done.puddle);
    // 大雪半小时积了 16、化掉 0.1，随后半小时的雨在 5℃ 里按 2.5 × 1.35 化掉 1.69
    near(m.snow, ENV_RATES.snowGain[3] * 0.5 - 0.1 - 2.5 * ENV_RATES.rainMeltFactor * 0.5);
    expect(w.svc.snapshot.magic).toBe(false);
    expect(w.svc.snapshot.effective).toEqual(cond('rain', 1));
  });

  it('一次推进 4 小时和一分钟一分钟推 240 次，结果一样（确定性，和切法无关）', () => {
    const wish: ActiveWish = { wishId: 'ww_2', condition: cond('rain', 3), startedAt: T, expiresAt: T + 30 * MIN };
    const one = world();
    one.svc.open([]);
    one.svc.setReal(real(cond('snow', 2), -2));
    one.svc.setWish(wish);
    one.set(T + 4 * HOUR);
    one.svc.advanceTo();

    const many = world();
    many.svc.open([]);
    many.svc.setReal(real(cond('snow', 2), -2));
    many.svc.setWish(wish);
    for (let i = 0; i < 240; i++) {
      many.set(T + (i + 1) * MIN);
      many.svc.advanceTo();
    }
    near(one.svc.snapshot.memory.snow, many.svc.snapshot.memory.snow);
    near(one.svc.snapshot.memory.wet, many.svc.snapshot.memory.wet);
    near(one.svc.snapshot.memory.puddle, many.svc.snapshot.memory.puddle);
    // 祈愿的中雨 30 分钟，然后真实的中雪（−2℃）只算到实况过期的第 60 分钟，再往后不知道天气：地是湿的，也积了雪
    expect(one.svc.snapshot.memory.wet).toBeGreaterThan(8);
    near(one.svc.snapshot.memory.snow, ENV_RATES.snowGain[2] * 0.5 - 0.2 * 3.5);
  });

  it('同一个时刻重复推进结果不变；时钟往回拨不动', () => {
    const w = world();
    w.svc.open([]);
    w.svc.setReal(real(cond('rain', 1), 10));
    w.set(T + 30 * MIN);
    w.svc.advanceTo();
    const once = { ...w.svc.snapshot.memory };
    expect(w.svc.advanceTo()).toBe(false);
    w.set(T + 10 * MIN);
    expect(w.svc.advanceTo()).toBe(false);
    expect(w.svc.snapshot.memory).toEqual(once);
    expect(w.svc.checkpoint()!.updatedAt).toBe(T + 30 * MIN);
  });

  it('实况只在 60 分钟内算数：之后的 4 小时按「不知道」推进——不新增雨，按最后一次的温度保守变干', () => {
    const w = world();
    w.svc.open([]);
    w.svc.setReal(real(cond('rain', 2), 5));
    w.set(T + 5 * HOUR);
    w.svc.advanceTo();
    const m = w.svc.snapshot.memory;
    // 第一小时：中雨 5℃（白天）；之后：天气不知道、温度还是 5℃、不新增雨，蒸发按「不知道」2/h
    const first = advanceSurfaceMemory({ snow: 0, wet: 0, puddle: 0 }, { condition: cond('rain', 2), temperatureC: 5, hours: 1, daylight: true, known: true });
    const want = advanceSurfaceMemory(first, { condition: cond('unknown', 0), temperatureC: 5, hours: 4, daylight: true, known: false });
    near(m.wet, want.wet);
    near(m.puddle, want.puddle);
    expect(m.wet).toBeLessThan(ENV_RATES.rainGain[2]);
    expect(w.svc.snapshot.realKnown).toBe(false);
    expect(w.svc.snapshot.effective).toEqual(cond('unknown', 0));
    // 拿到新的一份实况：又是下雨了，城市记忆接得上
    w.svc.setReal(at(real(cond('rain', 2), 5), T + 5 * HOUR));
    expect(w.svc.snapshot.effective).toEqual(cond('rain', 2));
    expect(w.svc.snapshot.memory).toEqual(m);
  });

  it('离线回来时路上已经换过一次天气：先按旧的推到新数据到的时刻，再按新的推', () => {
    const w = world();
    w.svc.open([]);
    w.svc.setReal(real(cond('rain', 1), 10));
    w.set(T + 10 * MIN);
    w.svc.advanceTo();
    // 10..30 分钟设备离线，这期间服务端已经有新数据（30 分钟时拿到的）
    w.svc.setReal(at(real(cond('rain', 3), 10), T + 30 * MIN), T + 30 * MIN);
    w.set(T + HOUR);
    w.svc.advanceTo();
    // 整个小时：前 30 分钟小雨、后 30 分钟大雨
    const first = advanceSurfaceMemory({ snow: 0, wet: 0, puddle: 0 }, { condition: cond('rain', 1), temperatureC: 10, hours: 0.5, daylight: true, known: true });
    const want = advanceSurfaceMemory(first, { condition: cond('rain', 3), temperatureC: 10, hours: 0.5, daylight: true, known: true });
    near(w.svc.snapshot.memory.wet, want.wet);
    near(w.svc.snapshot.memory.puddle, want.puddle);
    // 如果一直没拿到新数据，这一个小时都是小雨；所以后 30 分钟确实按大雨算的
    const noNews = advanceSurfaceMemory({ snow: 0, wet: 0, puddle: 0 }, { condition: cond('rain', 1), temperatureC: 10, hours: 1, daylight: true, known: true });
    expect(Math.abs(w.svc.snapshot.memory.wet - noNews.wet)).toBeGreaterThan(10);
  });

  it('换城市换一份记忆：上海的雪留在上海，广州从自己那份开始；切回上海雪还在', () => {
    const w = world();
    w.svc.open([{ cityKey: '广州', updatedAt: T - HOUR, snow: 0, wet: 30, puddle: 0, lastCondition: cond('rain', 1), lastTemperatureC: 20 }]);
    w.svc.setReal(real(cond('snow', 3), -3, '上海'));
    w.set(T + HOUR);
    w.svc.advanceTo();
    const shanghaiSnow = w.svc.snapshot.memory.snow;
    expect(shanghaiSnow).toBeGreaterThan(20);

    w.svc.setReal(real(cond('rain', 1), 20, '广州'), T + HOUR);
    expect(w.svc.snapshot.memory).toEqual({ snow: 0, wet: 30, puddle: 0 });
    expect(w.svc.checkpoint()!.cityKey).toBe('广州');
    expect(w.svc.dirtyCheckpoints().map((c) => c.cityKey).sort()).toEqual(['上海', '广州']);

    w.svc.setReal(real(cond('snow', 3), -3, '上海'), T + HOUR);
    expect(w.svc.snapshot.memory.snow).toBe(shanghaiSnow);
    expect(w.svc.checkpoint()!.cityKey).toBe('上海');
    w.svc.saved('上海');
    expect(w.svc.dirtyCheckpoints().map((c) => c.cityKey)).toEqual(['广州']);
  });

  it('白天化得快、夜里化得慢；跨过 18:00 的一次推进会自动切开', () => {
    const snow = (startMs: number): number => {
      const w = world(startMs);
      w.svc.open([{ cityKey: '上海', updatedAt: startMs, snow: 80, wet: 10, puddle: 0, lastCondition: cond('snow', 2), lastTemperatureC: 5 }]);
      w.svc.setReal(at(real(cond('clear', 0), 5), startMs), startMs);
      w.set(startMs + HOUR);
      w.svc.advanceTo();
      return w.svc.snapshot.memory.snow;
    };
    const day = snow(Date.UTC(2026, 11, 10, 2, 0)); // 10:00–11:00 当地
    const night = snow(Date.UTC(2026, 11, 10, 14, 0)); // 22:00–23:00 当地
    near(80 - day, ENV_RATES.meltByTemp[2] * ENV_RATES.clearMeltFactor);
    near(80 - night, ENV_RATES.meltByTemp[2]);

    // 17:30–18:30：前一半按白天化、后一半按夜里化
    const duskStart = Date.UTC(2026, 11, 10, 9, 30);
    const w = world(duskStart);
    w.svc.open([{ cityKey: '上海', updatedAt: duskStart, snow: 80, wet: 10, puddle: 0, lastCondition: cond('snow', 2), lastTemperatureC: 5 }]);
    w.svc.setReal(at(real(cond('clear', 0), 5, '上海', { validUntil: duskStart + 2 * HOUR }), duskStart), duskStart);
    w.set(duskStart + HOUR);
    w.svc.advanceTo();
    near(80 - w.svc.snapshot.memory.snow, ENV_RATES.meltByTemp[2] * ENV_RATES.clearMeltFactor * 0.5 + ENV_RATES.meltByTemp[2] * 0.5);
  });

  it('天气不知道超过 72 小时以后连温度也不猜了（融雪按 0.6/h）', () => {
    // 上次存档在 10 分钟前、雪 100、最后一次可信的温度 −10℃；现在拿到一份晴天 −10℃（1 小时内有效），然后离线 100 小时
    const w = world();
    w.svc.open([{ cityKey: '上海', updatedAt: T - 10 * MIN, snow: 100, wet: 0, puddle: 0, lastCondition: cond('snow', 3), lastTemperatureC: -10 }]);
    w.svc.setReal(real(cond('clear', 0), -10));
    w.set(T + 100 * HOUR);
    w.svc.advanceTo();
    const seg = (c: WeatherCondition, temperatureC: number | null, hours: number): EnvironmentSegment => ({ condition: c, temperatureC, hours, daylight: true, known: c.phenomenon !== 'unknown' });
    let m = { snow: 100, wet: 0, puddle: 0 };
    // 零下的融雪不看白天黑夜（0.2/h），所以这里不用按昼夜切
    m = advanceSurfaceMemory(m, seg(cond('unknown', 0), -10, 10 / 60));
    m = advanceSurfaceMemory(m, seg(cond('clear', 0), -10, 1));
    m = advanceSurfaceMemory(m, seg(cond('unknown', 0), -10, UNKNOWN_TEMPERATURE_WINDOW_MS / 3_600_000));
    m = advanceSurfaceMemory(m, seg(cond('unknown', 0), null, 99 - UNKNOWN_TEMPERATURE_WINDOW_MS / 3_600_000));
    near(w.svc.snapshot.memory.snow, m.snow);
    near(w.svc.snapshot.memory.snow, 100 - 0.2 * (10 / 60) - 0.2 - 0.2 * 72 - 0.6 * 27, 0.001);
    expect(w.svc.snapshot.memory.snow).toBeGreaterThan(60);
  });

  it('离线很久（30 天）：一次推进就到底，有上限，雪和湿气早就没了', () => {
    const w = world();
    w.svc.open([{ cityKey: '上海', updatedAt: T - 30 * 24 * HOUR, snow: 100, wet: 100, puddle: 60, lastCondition: cond('snow', 3), lastTemperatureC: -5 }]);
    w.svc.setReal(real(cond('clear', 0), 15));
    w.svc.advanceTo();
    const m = w.svc.snapshot.memory;
    expect(m.snow).toBe(0);
    expect(m.wet).toBeLessThan(0.5);
    expect(m.puddle).toBe(0);
    expect(w.svc.checkpoint()!.updatedAt).toBe(T);
  });
});

describe('50 号 §7.1 / §8：界面读到的状态', () => {
  it('次数和祈愿来自服务端（setQuota）；到期的祈愿不显示；画面只在跨档时通知', () => {
    const w = world();
    w.svc.open([]);
    w.svc.setReal(real(cond('rain', 1), 10));
    w.svc.setQuota({ usedToday: 1, perDay: 2, wish: null });
    expect(w.svc.snapshot).toMatchObject({ usedToday: 1, perDay: 2, wish: null, magic: false });

    let notified = 0;
    const off = w.svc.subscribe(() => (notified += 1));
    w.svc.setWish({ wishId: 'ww_9', condition: cond('snow', 1), startedAt: T, expiresAt: T + 30 * MIN });
    expect(notified, '换天气要通知').toBe(1);
    expect(w.svc.snapshot).toMatchObject({ magic: true, usedToday: 1 });

    w.set(T + 1 * MIN);
    w.svc.advanceTo();
    expect(notified, '小雪一分钟：雪 0.13，没过 5% 的一格，不用重画').toBe(1);
    w.set(T + 40 * MIN);
    w.svc.advanceTo();
    expect(notified, '祈愿到期 + 雪过了档').toBe(2);
    expect(w.svc.snapshot).toMatchObject({ magic: false, wish: null, effective: { phenomenon: 'rain', intensity: 1 }, usedToday: 1 });
    expect(w.svc.snapshot.memory.snow).toBeGreaterThan(1);
    off();
    w.set(T + 41 * MIN);
    w.svc.advanceTo();
    expect(notified).toBe(2);
  });

  it('关闭角色以后什么都不剩；没有打开的角色不推进', () => {
    const w = world();
    w.svc.open([]);
    w.svc.setReal(real(cond('rain', 1), 10));
    w.svc.advanceTo(T + HOUR);
    expect(w.svc.active).toBe(true);
    w.svc.close();
    expect(w.svc.active).toBe(false);
    expect(w.svc.checkpoint()).toBeNull();
    expect(w.svc.advanceTo(T + 2 * HOUR)).toBe(false);
    expect(w.svc.snapshot.memory).toEqual({ snow: 0, wet: 0, puddle: 0 });
    expect(w.svc.snapshot.real).toBeNull();
  });
});

describe('50 号 §7：服务端的天气 → 游戏环境用的实况', () => {
  const base = (over: Partial<WeatherDto> = {}): WeatherDto => ({
    city: '上海',
    updatedAt: new Date(T).toISOString(),
    source: 'qweather',
    stale: false,
    current: { temperature: 7, weatherText: '阴', weatherEn: 'Cloudy', temperatureMin: 2, temperatureMax: 9, precipitationProbability: 30, precipitationSummary: null, pm25: null, pm25Level: null },
    forecast: [],
    hourly: [],
    normalizedCurrent: { phenomenon: 'cloudy', intensity: 0, temperatureC: 7, precipMm: 0, validAt: T, confidence: 'observed', provider: 'qweather' },
    ...over,
  });

  it('实况：从服务端取到的时刻起 60 分钟内算数；城市和来源照抄', () => {
    const r = realWeatherOf(base({ locationMode: 'auto' }), T + 5 * MIN);
    expect(r).toMatchObject({
      condition: { phenomenon: 'cloudy', intensity: 0 },
      temperatureC: 7,
      city: '上海',
      cityKey: '上海',
      locationMode: 'auto',
      confidence: 'observed',
      fetchedAt: T + 5 * MIN,
      validUntil: T + 60 * MIN,
      stale: false,
    });
    expect(realWeatherOf(base({ locationMode: 'fallback' }), T).locationMode).toBe('fallback');
    expect(realWeatherOf(base(), T).locationMode, '旧服务端没说来源：当手动').toBe('manual');
  });

  it('只有当前这一小时的预报：这个小时过完就不再算数（至少再算 10 分钟）', () => {
    const hourStart = Date.UTC(2026, 11, 10, 1, 0); // 当地 09:00
    const forecastAt = (nowMs: number): number =>
      realWeatherOf(
        base({
          updatedAt: new Date(nowMs).toISOString(),
          normalizedCurrent: { phenomenon: 'rain', intensity: 2, temperatureC: 5, precipMm: null, validAt: hourStart, confidence: 'hourlyForecast', provider: 'x' },
        }),
        nowMs,
      ).validUntil;
    // 09:50 拿到 09 点这一小时的预报：到 09:55 为止（小时过完再留 5 分钟）
    expect(forecastAt(hourStart + 50 * MIN)).toBe(hourStart + 65 * MIN);
    // 09:02 拿到：最晚到取到之后的 60 分钟（10:02），和「小时过完 + 5 分钟」取早的那个 → 10:02
    expect(forecastAt(hourStart + 2 * MIN)).toBe(hourStart + 62 * MIN);
    // 10:04 才拿到（小时已经过完）：至少再算 10 分钟，不至于一拿到就过期
    expect(forecastAt(hourStart + 64 * MIN)).toBe(hourStart + 74 * MIN);
  });

  it('太旧的（超过 60 分钟）和旧服务端（没有归一化字段）都不当实况：不知道就是不知道', () => {
    const old = realWeatherOf(base({ stale: true }), T + 90 * MIN);
    expect(old.stale).toBe(true);
    expect(old.validUntil).toBeLessThanOrEqual(T + 90 * MIN);
    const legacy = realWeatherOf(base({ normalizedCurrent: undefined }), T);
    expect(legacy.condition).toEqual({ phenomenon: 'unknown', intensity: 0 });
    expect(legacy.temperatureC).toBeNull();
    const broken = realWeatherOf(base({ normalizedCurrent: { phenomenon: 'hail', intensity: 9, temperatureC: 1, precipMm: null, validAt: null, confidence: 'observed', provider: 'x' } as never }), T);
    expect(broken.condition).toEqual({ phenomenon: 'unknown', intensity: 0 });
    expect(broken.temperatureC).toBeNull();
  });

  it('祈愿：服务端的那一条原样接过来；缺字段或乱传的不接', () => {
    const dto: WeatherWishDto = { wishId: 'ww_a', phenomenon: 'snow', intensity: 3, startedAt: T, expiresAt: T + 30 * MIN };
    expect(wishOf(dto)).toEqual({ wishId: 'ww_a', condition: { phenomenon: 'snow', intensity: 3 }, startedAt: T, expiresAt: T + 30 * MIN });
    expect(wishOf(null)).toBeNull();
    expect(wishOf({ ...dto, intensity: 9 } as never)).toBeNull();
    expect(wishOf({ ...dto, phenomenon: 'sleet' } as never)).toBeNull();
  });
});

describe('50 号 §7：时段和画面上的天气种类', () => {
  it('时段按统一现实时钟（小镇时区）算：测试服务进程的钟拨到 10:30，窗外就是白天', () => {
    expect(roomTimeOfMinute(4 * 60 + 59)).toBe('night');
    expect(roomTimeOfMinute(5 * 60)).toBe('morning');
    expect(roomTimeOfMinute(8 * 60 + 59)).toBe('morning');
    expect(roomTimeOfMinute(9 * 60)).toBe('day');
    expect(roomTimeOfMinute(17 * 60)).toBe('evening');
    expect(roomTimeOfMinute(19 * 60 + 29)).toBe('evening');
    expect(roomTimeOfMinute(19 * 60 + 30)).toBe('night');
    // 当地 10:30 = UTC 02:30；跑测试那台机器的钟点无关
    expect(autoRoomTimeAt(Date.UTC(2026, 11, 10, 2, 30))).toBe('day');
    expect(autoRoomTimeAt(Date.UTC(2026, 11, 10, 16, 0))).toBe('night');
  });

  it('窗外：按真实时钟的时段和有效天气画；窗帘拉上就不画雨雪雾；不知道天气时是灰白的阴天（不伪造晴天）', () => {
    const rain3: WeatherCondition = { phenomenon: 'rain', intensity: 3 };
    const content = loadContent();
    const render = (outdoor: { time: 'day' | 'night'; weather: WeatherCondition | null } | undefined, mutate?: (room: ReturnType<typeof roomOf>) => void): string => {
      const room = roomOf(freshSave(content), 'home');
      mutate?.(room);
      return renderRoomSVG(content, room, { liveSim: true, ...(outdoor ? { outdoor } : {}) });
    };
    const rainy = render({ time: 'day', weather: rain3 });
    expect(rainy).toContain('is-day is-rainy');
    expect(rainy).not.toContain('is-sunny');
    expect(rainy.match(/class="window-rain/g), '客厅、卧室两扇窗都在下雨').toHaveLength(2);
    expect(rainy.match(/class="rain-drop/g)!.length).toBeGreaterThanOrEqual(32);
    expect(rainy).toContain('data-window-weather="rainy"');
    // 两扇窗（客厅、卧室）的窗帘都拉上：雨滴一组都不画
    const closed = render({ time: 'day', weather: rain3 }, (room) => {
      room.zoneStates = { living: { curtainsOpen: false, curtainRatio: 0 }, bedroom: { curtainsOpen: false, curtainRatio: 0 } } as never;
    });
    expect(closed).not.toContain('window-rain');
    expect(closed).toContain('is-rainy');

    // 室内还是房间的 is-day（室内光线另算），窗外是夜里的雪天：深色的天 + 雪花（62 号起院子月亮/星星在独立节点，按窗内区域校验）
    const snow = render({ time: 'night', weather: { phenomenon: 'snow', intensity: 2 } });
    expect(snow).toContain(' is-snowy');
    expect(snow).toContain('data-window-weather="snowy"');
    expect(snow.match(/class="window-snow/g)).toHaveLength(2);
    const windowOnly = snow
      .replace(/<g class="garden-moon"[\s\S]*?<\/g>/g, '')
      .replace(/<g class="garden-stars"[\s\S]*?<\/g>/g, '');
    expect(windowOnly).not.toContain('FEF9C3');
    const sleet = render({ time: 'day', weather: { phenomenon: 'sleet', intensity: 1 } });
    expect(sleet).toContain('window-sleet');
    expect(sleet).toContain('is-sleet');
    const fog = render({ time: 'day', weather: { phenomenon: 'fog', intensity: 2 } });
    expect(fog).toContain('is-foggy');
    expect(fog).toContain('window-fog');
    const unknown = render({ time: 'day', weather: null });
    expect(unknown).toContain('is-unknown');
    expect(unknown).toContain('data-window-weather="unknown"');
    expect(unknown).not.toContain('window-rain');
    const sunnyNight = render({ time: 'night', weather: { phenomenon: 'clear', intensity: 0 } });
    expect(sunnyNight).toContain('is-sunny');
    expect(sunnyNight).toContain('FEF9C3');
    // 预览（没有窗外世界）：还是房间自己带的时段和天气，class 和以前一样
    const legacy = render(undefined, (room) => {
      room.ambience = { time: 'day', weather: 'rainy' } as never;
    });
    expect(legacy).toContain('is-day is-rainy');
    expect(legacy).toContain('window-rain');
    const legacySunny = render(undefined);
    expect(legacySunny).toContain('class="room-svg room-strawberry is-day');
    expect(legacySunny).not.toContain('is-sunny');
    expect(weatherKindOf({ phenomenon: 'rain', intensity: 1 })).toBe('rainy');
  });
});
