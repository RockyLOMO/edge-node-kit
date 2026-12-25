/**
 * 50 号 §7.2：户外环境记忆（积雪 / 湿润 / 积水）的确定性积分——逐公式、分段、跨日、暖雪、离线长时、时钟回拨、阈值。
 */
import { describe, expect, it } from 'vitest';
import { isPrecipitation, normalizeWeatherText } from '../../../../shared/weather/weather';
import {
  ENV_RATES,
  advanceEnvironment,
  advanceSurfaceMemory,
  drainRate,
  emptyEnvironment,
  evapRate,
  isDaylight,
  isOutdoorTime,
  isWeatherWelcoming,
  meltRate,
  minuteOfDayShanghai,
  stepSurfaceMemory,
  surfaceLevels,
  surfaceVisualKey,
  type EnvironmentSegment,
  type SurfaceMemory,
} from '../../../src/core/scene/weather/worldEnvironment';

const H = (text: string, hours: number, temperatureC: number | null, daylight = true, known = true): EnvironmentSegment => ({
  condition: normalizeWeatherText(text),
  temperatureC,
  hours,
  daylight,
  known,
});
const dry: SurfaceMemory = { snow: 0, wet: 0, puddle: 0 };
const near = (value: number, expected: number, tolerance = 0.3) => expect(Math.abs(value - expected)).toBeLessThanOrEqual(tolerance);

describe('50 号 §7.2：速率表', () => {
  it('融雪按气温分四档；晴天白天 ×1.15、下雨 ×1.35（气温 > 0）；没有气温固定 0.6', () => {
    expect(meltRate(H('阴', 1, -3))).toBe(0.2);
    expect(meltRate(H('阴', 1, 3))).toBe(1.5);
    expect(meltRate(H('阴', 1, 8))).toBe(2.5);
    expect(meltRate(H('阴', 1, 10))).toBe(4);
    near(meltRate(H('晴', 1, 10, true)), 4.6, 1e-9);
    expect(meltRate(H('晴', 1, 10, false)), '夜里不乘晴天系数').toBe(4);
    near(meltRate(H('中雨', 1, 5)), 2.5 * 1.35, 1e-9);
    expect(meltRate(H('暴雨', 1, -1)), '气温 ≤ 0 时下雨也不加速').toBe(0.2);
    expect(meltRate(H('阴', 1, null))).toBe(0.6);
    expect(meltRate(H('晴', 1, null, true))).toBe(0.6);
  });

  it('蒸发：晴白天 >8° 是 8、其余晴白天 5、阴 / 雾 / 雪的白天 3、夜里 2、≤0° 是 0.5；一直下雨再 ×0.35；天气或气温未知保守 2', () => {
    expect(evapRate(H('晴', 1, 10))).toBe(8);
    expect(evapRate(H('晴', 1, 5))).toBe(5);
    expect(evapRate(H('阴', 1, 5))).toBe(3);
    expect(evapRate(H('浓雾', 1, 5))).toBe(3);
    expect(evapRate(H('小雪', 1, 2))).toBe(3);
    expect(evapRate(H('晴', 1, 10, false))).toBe(2);
    expect(evapRate(H('晴', 1, -1))).toBe(0.5);
    near(evapRate(H('小雨', 1, 12)), 3 * 0.35, 1e-9);
    near(evapRate(H('小雨', 1, 12, false)), 2 * 0.35, 1e-9);
    expect(evapRate(H('晴', 1, null))).toBe(2);
    expect(evapRate(H('未知', 1, 12))).toBe(2);
  });

  it('排水：≤0° 是 0.5、下雨 1、晴天白天 6、阴 / 雾的白天 3、夜里 2', () => {
    expect(drainRate(H('晴', 1, -1))).toBe(0.5);
    expect(drainRate(H('小雨', 1, 12))).toBe(1);
    expect(drainRate(H('晴', 1, 12))).toBe(6);
    expect(drainRate(H('阴', 1, 12))).toBe(3);
    expect(drainRate(H('晴', 1, 12, false))).toBe(2);
  });
});

describe('50 号 §7.2：方案里的算例', () => {
  it('−3°C 中雪 6 小时：积雪约 99；停雪 12 小时后还有约 96.6', () => {
    const afterSnow = advanceSurfaceMemory(dry, H('中雪', 6, -3));
    near(afterSnow.snow, 99.9, 0.2); // 封顶到 100 以后每步只化掉 0.2/小时
    const later = advanceSurfaceMemory(afterSnow, H('阴', 12, -3, false));
    near(afterSnow.snow - later.snow, 2.4, 0.05); // 0.2 × 12 小时
    // 融掉的雪变成一点湿（3.1），但冷天蒸发更快（6），最多不积负，也不积水
    expect(later.wet).toBeGreaterThanOrEqual(0);
    expect(later.wet).toBeLessThan(10);
    expect(later.puddle).toBe(0);
  });

  it('3°C 阴天 24 小时雪少 36；10°C 晴天白天 12 小时雪少 55.2', () => {
    near(advanceSurfaceMemory({ ...dry, snow: 100 }, H('阴', 24, 3)).snow, 64, 0.6);
    near(advanceSurfaceMemory({ ...dry, snow: 100 }, H('晴', 12, 10)).snow, 44.8, 0.2);
  });

  it('中雨 4 小时地面接近 100；停雨后阴天 24 小时约减 72；短时小雨也留下看得见的湿痕', () => {
    const soaked = advanceSurfaceMemory(dry, H('中雨', 4, 12));
    near(soaked.wet, 96, 1);
    expect(soaked.puddle).toBeGreaterThan(5);
    const drying = advanceSurfaceMemory(soaked, H('阴', 24, 12));
    near(soaked.wet - drying.wet, 72, 1);
    const drizzle = advanceSurfaceMemory(dry, H('小雨', 0.5, 12));
    expect(drizzle.wet).toBeGreaterThan(2);
    expect(drizzle.puddle, '地面还不够湿，不积水').toBe(0);
  });

  it('30 分钟祈愿大雪增加约 16 点（暖天祈雪按 0°C 算，保证看得见）', () => {
    const wished = advanceSurfaceMemory(dry, H('大雪', 0.5, Math.min(18, 0)));
    near(wished.snow, 15.9, 0.2);
    // 真的 18°C 下大雪：一边下一边化，剩得少；祈愿结束后的暖天再逐步化掉
    const warm = advanceSurfaceMemory(dry, H('大雪', 0.5, 18));
    expect(warm.snow).toBeGreaterThan(10);
    expect(warm.snow).toBeLessThan(wished.snow);
    // 化雪让干燥变慢：同样晴热的一小时，有雪的地比没雪的地更湿（化掉的雪进了湿度）
    const withSnow = advanceSurfaceMemory({ ...dry, snow: 16, wet: 40 }, H('晴', 1, 18));
    const noSnow = advanceSurfaceMemory({ ...dry, wet: 40 }, H('晴', 1, 18));
    expect(withSnow.wet).toBeGreaterThan(noSnow.wet);
    expect(withSnow.snow).toBeLessThan(16);
    const nextDay = advanceSurfaceMemory(wished, H('晴', 12, 18));
    expect(nextDay.snow).toBe(0);
    expect(nextDay.wet, '晴天白天 12 小时早就晒干了').toBe(0);
  });

  it('雨夹雪一半算雪一半算雨；雪本身不直接弄湿地面', () => {
    const sleet = advanceSurfaceMemory(dry, H('雨夹雪', 1, -2));
    near(sleet.snow, 4 - 0.2, 0.05);
    near(sleet.wet, 6 + 0.65 * 0.2 - 0.5, 0.05); // 6 点雨 + 化雪带的一点湿 − 冷天 0.5 的蒸发
    const snowOnly = advanceSurfaceMemory(dry, H('小雪', 1, -2));
    expect(snowOnly.wet, '−2°C 只化 0.2 点，带一点点湿').toBeLessThan(0.2);
  });
});

describe('50 号 §7.2：积分的性质', () => {
  it('三个数都在 0..100；积水不超过湿润；干地上不会凭空积水', () => {
    for (const text of ['晴', '阴', '小雨', '大雨', '小雪', '暴雪', '雨夹雪', '浓雾', '未知']) {
      for (const t of [-12, -1, 0, 3, 8, 15, 30, null]) {
        const m = advanceSurfaceMemory({ snow: 37, wet: 91, puddle: 44 }, H(text, 5, t, true));
        expect(m.snow, text).toBeGreaterThanOrEqual(0);
        expect(m.snow, text).toBeLessThanOrEqual(100);
        expect(m.wet, text).toBeGreaterThanOrEqual(0);
        expect(m.wet, text).toBeLessThanOrEqual(100);
        expect(m.puddle, text).toBeGreaterThanOrEqual(0);
        expect(m.puddle, text).toBeLessThanOrEqual(m.wet + 1e-9);
      }
    }
  });

  it('切法不影响结论：一次推 6 小时和分 24 次各推 15 分钟、在线一分钟一次，结果几乎一样', () => {
    const once = advanceSurfaceMemory(dry, H('中雪', 6, -1));
    let piecewise: SurfaceMemory = dry;
    for (let i = 0; i < 24; i++) piecewise = advanceSurfaceMemory(piecewise, H('中雪', 0.25, -1));
    let online: SurfaceMemory = dry;
    for (let i = 0; i < 360; i++) online = stepSurfaceMemory(online, H('中雪', 1 / 60, -1));
    near(once.snow, piecewise.snow, 0.01);
    near(once.snow, online.snow, 0.2);
  });

  it('估算段（离线太久）不新增雨雪，只融化和变干；时钟回拨不动，重复推进同一时刻幂等', () => {
    const guessed = advanceSurfaceMemory({ ...dry, snow: 40, wet: 50 }, H('大雪', 6, -5, true, false));
    expect(guessed.snow).toBeLessThan(40);
    expect(guessed.wet).toBeLessThan(50);
    const start = emptyEnvironment('上海', Date.UTC(2026, 11, 10, 22, 0));
    const back = advanceEnvironment(start, [H('小雪', -3, -2)]);
    expect(back).toBe(start);
    const once = advanceEnvironment(start, [H('小雪', 2, -2), H('阴', 1, -2)]);
    const again = advanceEnvironment(start, [H('小雪', 2, -2), H('阴', 1, -2)]);
    expect(again).toEqual(once);
    expect(once.updatedAt).toBe(start.updatedAt + 3 * 3_600_000);
    expect(once).toMatchObject({ lastCondition: { phenomenon: 'cloudy', intensity: 0 }, lastTemperatureC: -2, version: 1, cityKey: '上海' });
  });

  it('离线 8 / 24 / 72 小时和 30 天：雪、湿、积水最后都归零，不会算不完，也不会变成负数', () => {
    // 估算段按「未知天气 + 最后可信的温度 5°C」：融雪 2.5/小时、蒸发 2/小时，不新增雨雪
    let previous = { snow: 100, wet: 100, puddle: 80 };
    for (const hours of [8, 24, 72]) {
      const after = advanceSurfaceMemory({ snow: 100, wet: 100, puddle: 80 }, H('未知', hours, 5, true, false));
      for (const v of [after.snow, after.wet, after.puddle]) {
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(100);
      }
      expect(after.snow, `${hours}h`).toBeLessThan(previous.snow);
      expect(after.wet, `${hours}h`).toBeLessThan(previous.wet);
      previous = after;
    }
    expect(previous.snow, '72 小时雪化完').toBe(0);
    expect(advanceSurfaceMemory({ snow: 100, wet: 100, puddle: 80 }, H('未知', 720, 5, true, false)).wet, '30 天全干').toBe(0);
    // 超过 30 天的间隔也只按 30 天算
    expect(advanceSurfaceMemory({ ...dry, snow: 10 }, H('未知', 100_000, 5, true, false)).snow).toBe(0);
  });
});

describe('50 号 §7.2：视觉阈值和出门条件', () => {
  it('雪 0..4 档：>1 零星、≥15 薄层、≥45 明显、≥75 厚层；湿 0..3 档；积水 0..2 档', () => {
    expect(surfaceLevels({ snow: 1, wet: 2, puddle: 5 })).toEqual({ snow: 0, wet: 0, puddle: 0 });
    expect(surfaceLevels({ snow: 1.01, wet: 2.01, puddle: 5.01 })).toEqual({ snow: 1, wet: 1, puddle: 1 });
    expect(surfaceLevels({ snow: 15, wet: 20, puddle: 35 })).toEqual({ snow: 2, wet: 2, puddle: 2 });
    expect(surfaceLevels({ snow: 45, wet: 60, puddle: 60 })).toEqual({ snow: 3, wet: 3, puddle: 2 });
    expect(surfaceLevels({ snow: 75, wet: 100, puddle: 100 })).toEqual({ snow: 4, wet: 3, puddle: 2 });
  });

  it('渲染数值量化到 5%：没跨过那一格就不换 key', () => {
    expect(surfaceVisualKey({ snow: 11, wet: 30, puddle: 6 })).toBe(surfaceVisualKey({ snow: 12.4, wet: 32, puddle: 6.9 }));
    expect(surfaceVisualKey({ snow: 12.6, wet: 30, puddle: 6 })).not.toBe(surfaceVisualKey({ snow: 12.4, wet: 30, puddle: 6 }));
    // 49↔50 联动：户外积雪 ≥ 15 时脚印换雪地色
    expect(surfaceLevels({ snow: 14.9, wet: 0, puddle: 0 }).snow).toBe(1);
    expect(surfaceLevels({ snow: 15, wet: 0, puddle: 0 }).snow).toBe(2);
  });

  it('白天 = 41 号世界时钟的 day 段（小镇时区 07:00–18:00）；宠物出门时段也是 07:00–18:00', () => {
    expect(minuteOfDayShanghai(Date.UTC(2026, 11, 11, 23, 30))).toBe(7 * 60 + 30);
    expect(isDaylight(Date.UTC(2026, 11, 11, 22, 59))).toBe(false); // 北京 06:59：晨光
    expect(isDaylight(Date.UTC(2026, 11, 11, 23, 0))).toBe(true); // 北京 07:00
    expect(isDaylight(Date.UTC(2026, 11, 12, 9, 59))).toBe(true); // 北京 17:59
    expect(isDaylight(Date.UTC(2026, 11, 12, 10, 0))).toBe(false); // 北京 18:00：黄昏
    expect(isOutdoorTime(Date.UTC(2026, 11, 12, 9, 59))).toBe(true);
    expect(isOutdoorTime(Date.UTC(2026, 11, 12, 10, 0))).toBe(false);
    expect(isOutdoorTime(Date.UTC(2026, 11, 11, 22, 59))).toBe(false);
  });

  it('适合出门：雨雪雨夹雪任何等级都不适合；浓雾不适合；未知不适合；< 0°C 不适合', () => {
    for (const text of ['晴', '多云', '阴', '雾', '小雨', '毛毛雨', '雨夹雪', '小雪', '浓雾', '未知']) {
      const c = normalizeWeatherText(text);
      const want = ['晴', '多云', '阴', '雾'].includes(text);
      expect(isWeatherWelcoming(c, 20), text).toBe(want);
    }
    expect(isWeatherWelcoming(normalizeWeatherText('晴'), -0.5)).toBe(false);
    expect(isWeatherWelcoming(normalizeWeatherText('晴'), 0)).toBe(true);
    expect(isWeatherWelcoming(normalizeWeatherText('晴'), null), '没有气温就不拿温度卡').toBe(true);
    expect(isWeatherWelcoming(null, 20)).toBe(false);
    expect(isPrecipitation(normalizeWeatherText('阵雨'))).toBe(true);
  });

  it('速率表的默认值和方案一致', () => {
    expect(ENV_RATES.snowGain).toEqual({ 1: 8, 2: 18, 3: 32 });
    expect(ENV_RATES.rainGain).toEqual({ 1: 12, 2: 25, 3: 45 });
    expect(ENV_RATES.puddleGain).toEqual({ 1: 2, 2: 8, 3: 18 });
    expect(ENV_RATES.meltByTemp).toEqual([0.2, 1.5, 2.5, 4.0]);
    expect(ENV_RATES.meltToWet + ENV_RATES.meltToPuddle).toBeLessThan(1);
    expect(ENV_RATES.maxStepHours).toBe(0.25);
  });
});
