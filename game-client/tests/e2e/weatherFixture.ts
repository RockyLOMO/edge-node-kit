import type { Page } from '@playwright/test';

export function weatherDto(phenomenon: string, intensity: number, temperatureC: number | null, city: string) {
  const text = ({ clear: '晴', cloudy: '阴', rain: ['', '小雨', '中雨', '大雨'][intensity], snow: ['', '小雪', '中雪', '大雪'][intensity], sleet: '雨夹雪', fog: '雾', unknown: '未知' } as Record<string, string>)[phenomenon] ?? '未知';
  return {
    city,
    updatedAt: new Date().toISOString(),
    source: 'fixture',
    stale: false,
    locationMode: 'auto',
    normalizedCurrent: { phenomenon, intensity, temperatureC, precipMm: null, validAt: Date.now(), confidence: 'observed', provider: 'fixture' },
    current: { temperature: temperatureC, weatherText: text, weatherEn: text, temperatureMin: 0, temperatureMax: 10, precipitationProbability: null, precipitationSummary: null, pm25: null, pm25Level: null },
    forecast: [],
    hourly: [],
  };
}

interface SurfaceSeed { snow: number; wet: number; puddle: number; ageMin: number }

export async function injectWeather(page: Page, dto: ReturnType<typeof weatherDto>, surface?: SurfaceSeed, time?: number): Promise<void> {
  await page.unroute('**/api/v1/saves/*/weather-world*').catch(() => undefined);
  await page.route('**/api/v1/saves/*/weather-world*', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const real = await route.fetch();
    const body = (await real.json()) as Record<string, unknown>;
    const serverTime = time ?? (body.serverTimeMs as number);
    await route.fulfill({
      response: real,
      json: {
        ...body,
        serverTimeMs: serverTime,
        real: { ...dto, updatedAt: new Date(serverTime).toISOString() },
        realUnavailable: false,
        ...(surface
          ? {
              environments: [
                {
                  version: 1,
                  cityKey: dto.city,
                  updatedAt: serverTime - surface.ageMin * 60_000,
                  snow: surface.snow,
                  wet: surface.wet,
                  puddle: surface.puddle,
                  lastCondition: { phenomenon: dto.normalizedCurrent.phenomenon, intensity: dto.normalizedCurrent.intensity },
                  lastTemperatureC: dto.normalizedCurrent.temperatureC,
                },
              ],
            }
          : {}),
      },
    });
  });
  if (time === undefined) await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
}
