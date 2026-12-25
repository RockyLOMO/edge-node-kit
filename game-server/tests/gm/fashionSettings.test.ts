import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { FASHION_MATERIAL_IDS, FASHION_MATERIAL_PRICES } from '../../../shared/actor/fashionDesign.ts';
import { GM_CONFIRMATION, type GmAuditPage, type GmSettingsView, type GmSettingsWrite, type GmWriteReceipt } from '../../../shared/gm/adminProtocol.ts';
import {
  DEFAULT_FASHION_SETTINGS, DEFAULT_GAME_SETTINGS, GAME_SETTINGS_CONSTRAINTS,
  FASHION_THEME_IDS, validateGameSettings, validateStoredGameSettings, type FashionSettings, type GameSettings,
} from '../../../shared/gm/gameSettings.ts';
import type { WorldClockSnapshot } from '../../../shared/gm/gmClock.ts';
import { FASHION_ROLE_IDS } from '../../../shared/service/service-contracts.ts';
import { loadConfig } from '../../src/config.ts';
import { openDb } from '../../src/db.ts';
import { createTestApp, errorOf, send } from '../helpers.ts';

const api = '/api/v1';
const nowMs = Date.UTC(2026, 11, 9, 4);

function withFashion(patch: Partial<FashionSettings>): GameSettings {
  return {
    ...DEFAULT_GAME_SETTINGS,
    fashion: { ...DEFAULT_FASHION_SETTINGS, ...patch },
  };
}

function omit<T extends object, K extends keyof T>(value: T, key: K): Omit<T, K> {
  const target = String(key);
  return Object.fromEntries(Object.entries(value).filter(([name]) => name !== target)) as Omit<T, K>;
}

describe('70 号 GM 时尚馆设置', () => {
  it('默认值按方案：时尚馆 09:00–20:00、七岗工资、六种材料价、周一至周日主题与 18:30 演出', () => {
    expect(DEFAULT_GAME_SETTINGS.hours.boutique).toEqual({ openMinute: 540, closeMinute: 1200 });
    expect(DEFAULT_FASHION_SETTINGS.wages).toEqual({
      boutique_guide: 3,
      boutique_stylist: 5,
      boutique_cashier: 4,
      boutique_stock: 3,
      boutique_pack: 3,
      boutique_photographer: 4,
      boutique_designer: 7,
    });
    expect(Object.keys(DEFAULT_FASHION_SETTINGS.wages).sort()).toEqual([...FASHION_ROLE_IDS].sort());
    expect(DEFAULT_FASHION_SETTINGS.materialPrices).toEqual(FASHION_MATERIAL_PRICES);
    expect(Object.keys(DEFAULT_FASHION_SETTINGS.materialPrices).sort()).toEqual([...FASHION_MATERIAL_IDS].sort());
    expect(DEFAULT_FASHION_SETTINGS.weeklyThemes).toEqual(['school', 'forest', 'rainbow', 'sport', 'pajama', 'ball', 'free']);
    expect(DEFAULT_FASHION_SETTINGS.weekendShowMinute).toBe(1110);
    expect(GAME_SETTINGS_CONSTRAINTS).toMatchObject({
      minWage: 1, maxWage: 10, minMaterialPrice: 1, maxMaterialPrice: 10, weeklyThemeCount: 7, minShowMinute: 0, maxShowMinute: 1439,
    });
  });

  it('写入必须完整且严格：覆盖工资/材料价/周主题/演出分钟/时尚馆营业，拒绝缺组、缺键、越界和未知主题', () => {
    const fashion = DEFAULT_FASHION_SETTINGS;
    const valid = withFashion({
      wages: { ...fashion.wages, boutique_guide: 10, boutique_designer: 1 },
      materialPrices: { ...fashion.materialPrices, fabric_cotton: 10, wrap_sheet: 1 },
      weeklyThemes: ['starry', 'forest', 'rainbow', 'pets', 'tea_garden', 'school', 'free'],
      weekendShowMinute: 1439,
    });
    expect(validateGameSettings(valid)).toEqual(valid);
    expect(validateGameSettings(withFashion({ weekendShowMinute: 0 }))?.fashion.weekendShowMinute).toBe(0);

    const withoutFashion = omit(valid, 'fashion');
    const withoutWages = omit(fashion, 'wages');
    const missingRole = omit(fashion.wages, 'boutique_photographer');
    const missingMaterial = omit(fashion.materialPrices, 'wrap_sheet');
    const invalid: unknown[] = [
      withoutFashion,
      { ...valid, fashion: undefined },
      { ...valid, fashion: { ...fashion, extra: true } },
      { ...valid, fashion: withoutWages },
      { ...valid, fashion: { ...fashion, wages: missingRole } },
      { ...valid, fashion: { ...fashion, wages: { ...fashion.wages, extra_role: 3 } } },
      { ...valid, fashion: { ...fashion, wages: { ...fashion.wages, boutique_guide: 0 } } },
      { ...valid, fashion: { ...fashion, wages: { ...fashion.wages, boutique_guide: 11 } } },
      { ...valid, fashion: { ...fashion, wages: { ...fashion.wages, boutique_guide: 3.5 } } },
      { ...valid, fashion: { ...fashion, wages: { ...fashion.wages, boutique_guide: '3' } } },
      { ...valid, fashion: { ...fashion, materialPrices: missingMaterial } },
      { ...valid, fashion: { ...fashion, materialPrices: { ...fashion.materialPrices, sugar: 1 } } },
      { ...valid, fashion: { ...fashion, materialPrices: { ...fashion.materialPrices, fabric_denim: 0 } } },
      { ...valid, fashion: { ...fashion, materialPrices: { ...fashion.materialPrices, fabric_denim: 11 } } },
      { ...valid, fashion: { ...fashion, materialPrices: { ...fashion.materialPrices, fabric_denim: 2.5 } } },
      { ...valid, fashion: { ...fashion, materialPrices: { ...fashion.materialPrices, fabric_denim: '2' } } },
      { ...valid, fashion: { ...fashion, weeklyThemes: fashion.weeklyThemes.slice(0, 6) } },
      { ...valid, fashion: { ...fashion, weeklyThemes: [...fashion.weeklyThemes, 'free'] } },
      { ...valid, fashion: { ...fashion, weeklyThemes: 'school' } },
      { ...valid, fashion: { ...fashion, weeklyThemes: ['school', 'forest', 'rainbow', 'sport', 'pajama', 'ball', 'salon'] } },
      { ...valid, fashion: { ...fashion, weeklyThemes: ['school', 'forest', 'rainbow', 'sport', 'pajama', 'ball', null] } },
      { ...valid, fashion: { ...fashion, weeklyThemes: ['school', 'forest', 'rainbow', 'sport', 'pajama', 'ball'] } },
      { ...valid, fashion: { ...fashion, weekendShowMinute: -1 } },
      { ...valid, fashion: { ...fashion, weekendShowMinute: 1440 } },
      { ...valid, fashion: { ...fashion, weekendShowMinute: 1110.5 } },
      { ...valid, fashion: { ...fashion, weekendShowMinute: '1110' } },
    ];
    for (const payload of invalid) {
      expect(validateGameSettings(payload), JSON.stringify(payload)).toBeNull();
    }

    for (const hours of [
      { ...DEFAULT_GAME_SETTINGS.hours, boutique: undefined },
      { ...DEFAULT_GAME_SETTINGS.hours, boutique: { openMinute: 540, closeMinute: 569 } },
      { ...DEFAULT_GAME_SETTINGS.hours, boutique: { openMinute: 540, closeMinute: 1200, extra: true } },
      { ...DEFAULT_GAME_SETTINGS.hours, boutique: { openMinute: 540.5, closeMinute: 1200 } },
    ]) expect(validateGameSettings({ ...valid, hours })).toBeNull();
    for (const theme of FASHION_THEME_IDS) {
      expect(validateGameSettings(withFashion({ weeklyThemes: [theme, theme, theme, theme, theme, theme, theme] }))).not.toBeNull();
    }
  });

  it('已存合法设置缺时尚馆整组、第五店营业与旧版诊断键时默认补全；部分时尚馆或非法新增店仍拒绝', () => {
    const fourShops = omit(DEFAULT_GAME_SETTINGS.hours, 'boutique');
    const legacy = { hours: fourShops, driver: DEFAULT_GAME_SETTINGS.driver };
    expect(validateStoredGameSettings(legacy)).toEqual(DEFAULT_GAME_SETTINGS);
    expect(validateStoredGameSettings({ ...legacy, fashion: DEFAULT_FASHION_SETTINGS })).toEqual(DEFAULT_GAME_SETTINGS);
    expect(validateStoredGameSettings({
      hours: { ...fourShops, supermarket: { openMinute: 510, closeMinute: 1230 } },
      driver: { cutoff: 1290 },
      diagnostics: { press: false, collision: true },
    })).toEqual({
      ...DEFAULT_GAME_SETTINGS,
      hours: { ...DEFAULT_GAME_SETTINGS.hours, supermarket: { openMinute: 510, closeMinute: 1230 } },
      driver: { cutoff: 1290 },
      diagnostics: { ...DEFAULT_GAME_SETTINGS.diagnostics, press: false },
    });
    expect(validateStoredGameSettings({
      ...legacy,
      fashion: {
        ...DEFAULT_FASHION_SETTINGS,
        wages: { ...DEFAULT_FASHION_SETTINGS.wages, boutique_guide: 9 },
        weeklyThemes: ['starry', 'forest', 'rainbow', 'pets', 'tea_garden', 'dessert', 'free'],
        weekendShowMinute: 1000,
      },
    })?.fashion).toMatchObject({
      wages: { boutique_guide: 9 },
      weeklyThemes: ['starry', 'forest', 'rainbow', 'pets', 'tea_garden', 'dessert', 'free'],
      weekendShowMinute: 1000,
    });

    const partialFashion = omit(DEFAULT_FASHION_SETTINGS, 'wages');
    for (const bad of [
      { ...legacy, fashion: partialFashion },
      { ...legacy, fashion: null },
      { ...legacy, hours: { ...fourShops, boutique: { openMinute: 540, closeMinute: 569 } } },
      { ...legacy, hours: { ...fourShops, salon: { openMinute: 540, closeMinute: 1200 } } },
      { ...legacy, hours: { ...fourShops, supermarket: undefined } },
      { ...legacy, unknown: true },
    ]) expect(validateStoredGameSettings(bad), JSON.stringify(bad)).toBeNull();
  });
});

async function setup() {
  const roles = new Map<string, 'viewer' | 'operator' | 'admin'>();
  const { sessionCookieName } = loadConfig({ SESSION_COOKIE_NAME: 'fixture_fashion_session' });
  let ctx = await createTestApp({ gmRoles: roles, sessionCookieName, registerPerHour: 20 }, { nowMs: () => nowMs });
  async function player(username: string, role?: 'viewer' | 'operator' | 'admin') {
    const response = await send(ctx.app, 'POST', api + '/auth/register', { username, password: 'correct horse battery' });
    expect(response.statusCode, response.body).toBe(201);
    const id = response.json<{ session: { user: { id: string } } }>().session.user.id;
    if (role) roles.set(id, role);
    const raw = response.headers['set-cookie'];
    const set = (Array.isArray(raw) ? raw : [raw]).find(value => value?.startsWith(sessionCookieName + '='));
    expect(set).toBeDefined();
    return { id, cookie: set!.split(';', 1)[0] };
  }
  const get = (path: string, cookie: string) => send(ctx.app, 'GET', api + path, undefined, { cookie });
  const put = (path: string, cookie: string, payload: unknown) => send(ctx.app, 'PUT', api + path, payload, { cookie });
  const settings = (expectedRevision: number, values: GameSettings): GmSettingsWrite => ({
    requestId: randomUUID(), expectedRevision, reason: '核对时尚馆设置', confirmation: GM_CONFIRMATION, schemaVersion: 1, values,
  });
  return {
    app: () => ctx.app,
    dbFile: () => ctx.config.dbFile,
    player, get, put, settings,
    reopen: async () => { ctx = await ctx.reopen(); },
  };
}

describe('70 号 GM 时尚馆设置接口、版本与审计', () => {
  it('仅管理员可写全服：严格校验、店版本仅递增时尚馆、审计记录前后值、重放/冲突与重启持久化', async () => {
    const w = await setup();
    const admin = await w.player('fashion_admin', 'admin');
    const operator = await w.player('fashion_operator', 'operator');
    const viewer = await w.player('fashion_viewer', 'viewer');
    const ordinary = await w.player('fashion_ordinary');

    const initial = (await w.get('/gm/settings', viewer.cookie)).json<GmSettingsView>();
    expect(initial).toMatchObject({
      role: 'viewer', revision: 0, schemaVersion: 1,
      values: DEFAULT_GAME_SETTINGS, defaults: DEFAULT_GAME_SETTINGS,
    });
    expect(initial.values.fashion).toEqual(DEFAULT_FASHION_SETTINGS);

    const boutiqueHours = { ...DEFAULT_GAME_SETTINGS.hours.boutique, closeMinute: 21 * 60 };
    const firstValues = withFashion({
      wages: { ...DEFAULT_FASHION_SETTINGS.wages, boutique_guide: 10, boutique_designer: 1 },
      materialPrices: { ...DEFAULT_FASHION_SETTINGS.materialPrices, fabric_cotton: 10, fabric_denim: 1 },
      weeklyThemes: ['starry', 'forest', 'rainbow', 'pets', 'tea_garden', 'school', 'free'],
      weekendShowMinute: 1200,
    });
    const firstValuesWithHours: GameSettings = {
      ...firstValues,
      hours: { ...firstValues.hours, boutique: boutiqueHours },
    };
    const first = w.settings(0, firstValuesWithHours);

    // Malformed groups and unauthorized roles never write settings or audit entries.
    const withoutFashion = omit(firstValuesWithHours, 'fashion');
    const withoutBoutique = omit(firstValuesWithHours.hours, 'boutique');
    const invalidThemeValues: unknown = {
      ...firstValuesWithHours,
      fashion: {
        ...firstValuesWithHours.fashion,
        weeklyThemes: ['school', 'forest', 'rainbow', 'sport', 'pajama', 'ball', 'salon'],
      },
    };
    for (const payload of [
      { ...first, requestId: randomUUID(), values: withoutFashion },
      { ...first, requestId: randomUUID(), values: { ...firstValuesWithHours, hours: withoutBoutique } },
      { ...first, requestId: randomUUID(), values: invalidThemeValues },
      { ...first, requestId: randomUUID(), values: withFashion({ weekendShowMinute: 1440 }) },
      { ...first, requestId: randomUUID(), confirmation: '不是确认词' },
    ]) {
      const denied = await w.put('/gm/settings', admin.cookie, payload);
      expect(denied.statusCode, denied.body).toBe(400);
    }
    expect((await send(w.app(), 'PUT', api + '/gm/settings', first)).statusCode).toBe(401);
    for (const cookie of [operator.cookie, viewer.cookie, ordinary.cookie]) {
      const denied = await w.put('/gm/settings', cookie, first);
      expect(denied.statusCode).toBe(403);
    }
    expect((await w.get('/gm/overview', admin.cookie)).json<WorldClockSnapshot>().settingsRevision).toBe(0);
    expect((await w.get('/gm/audit?kind=settings', admin.cookie)).json<GmAuditPage>().items).toHaveLength(0);

    const published = await w.put('/gm/settings', admin.cookie, first);
    expect(published.statusCode, published.body).toBe(200);
    const receipt = published.json<GmWriteReceipt>();
    expect(receipt.revision).toBe(1);
    expect(receipt.overview).toMatchObject({
      settingsRevision: 1,
      settings: firstValuesWithHours,
      hoursRevisions: { supermarket: 0, bank: 0, bus_company: 0, hair_salon: 0, boutique: 1 },
      driverRevision: 0,
    });
    expect((await w.get('/world-clock', ordinary.cookie)).json<WorldClockSnapshot>()).toMatchObject({
      settingsRevision: 1, settings: firstValuesWithHours,
      hoursRevisions: { supermarket: 0, bank: 0, bus_company: 0, hair_salon: 0, boutique: 1 }, driverRevision: 0,
    });

    // Replaying the same requestId returns the original audit operation without creating another revision.
    const replay = await w.put('/gm/settings', admin.cookie, first);
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json<GmWriteReceipt>()).toMatchObject({ operationId: receipt.operationId, revision: 1, overview: { settingsRevision: 1 } });
    expect((await w.put('/gm/settings', admin.cookie, { ...first, values: withFashion({ weekendShowMinute: 1100 }) })).statusCode).toBe(409);

    // Fashion-only change keeps boutique hours and all other venue/driver revisions untouched.
    const secondValues: GameSettings = {
      ...firstValuesWithHours,
      fashion: {
        ...firstValuesWithHours.fashion,
        wages: { ...firstValuesWithHours.fashion.wages, boutique_designer: 9 },
        weekendShowMinute: 1115,
      },
    };
    expect(secondValues.hours).toEqual(firstValuesWithHours.hours);
    const second = w.settings(1, secondValues);
    const updated = await w.put('/gm/settings', admin.cookie, second);
    expect(updated.statusCode, updated.body).toBe(200);
    expect(updated.json<GmWriteReceipt>().overview).toMatchObject({
      settingsRevision: 2,
      settings: secondValues,
      hoursRevisions: { supermarket: 0, bank: 0, bus_company: 0, hair_salon: 0, boutique: 1 },
      driverRevision: 0,
    });
    expect((await w.put('/gm/settings', admin.cookie, w.settings(1, secondValues))).statusCode).toBe(409);
    expect(errorOf((await w.put('/gm/settings', viewer.cookie, w.settings(2, withFashion({ weekendShowMinute: 1100 })))).body).code).toBe('GM_FORBIDDEN');

    const audit = (await w.get('/gm/audit?kind=settings', admin.cookie)).json<GmAuditPage>();
    expect(audit.items).toHaveLength(2);
    expect(audit.items[1]).toMatchObject({
      kind: 'settings', actorId: admin.id, requestId: first.requestId,
      before: { revision: 0, values: DEFAULT_GAME_SETTINGS },
      after: { revision: 1, values: firstValuesWithHours },
    });
    expect(audit.items[0]).toMatchObject({
      kind: 'settings', actorId: admin.id, requestId: second.requestId,
      before: { revision: 1, values: firstValuesWithHours },
      after: { revision: 2, values: secondValues },
    });

    await w.reopen();
    expect((await w.get('/gm/settings', viewer.cookie)).json<GmSettingsView>()).toMatchObject({
      revision: 2, values: secondValues, defaults: DEFAULT_GAME_SETTINGS,
    });
    expect((await w.get('/world-clock', ordinary.cookie)).json<WorldClockSnapshot>()).toMatchObject({
      settingsRevision: 2, settings: secondValues,
      hoursRevisions: { boutique: 1, supermarket: 0, bank: 0, bus_company: 0, hair_salon: 0 }, driverRevision: 0,
    });
  });

  it('旧库存设置首次正式发布保留合法字段并补齐新默认，写入落库为完整新协议', async () => {
    const w = await setup();
    const storedHours = {
      supermarket: { openMinute: 8 * 60 + 15, closeMinute: 20 * 60 + 45 },
      bank: { openMinute: 9 * 60 + 30, closeMinute: 18 * 60 + 30 },
      bus_company: { openMinute: 7 * 60, closeMinute: 22 * 60 },
      hair_salon: { openMinute: 9 * 60, closeMinute: 20 * 60 },
    };
    const storedRevisions = { supermarket: 3, bank: 2, bus_company: 4, hair_salon: 1 };
    const db = openDb(w.dbFile());
    try {
      db.raw.prepare(`INSERT INTO game_settings
        (id, revision, schema_version, values_json, venue_revisions_json, driver_revision, updated_by, updated_real_ms)
        VALUES (1, 5, 1, ?, ?, 2, 'legacy', ?)`)
        .run(JSON.stringify({ hours: storedHours, driver: { cutoff: 1290 } }), JSON.stringify(storedRevisions), nowMs);
    } finally { db.close(); }
    await w.reopen();

    const admin = await w.player('fashion_legacy_admin', 'admin');
    const viewer = await w.player('fashion_legacy_viewer', 'viewer');
    const view = (await w.get('/gm/settings', viewer.cookie)).json<GmSettingsView>();
    expect(view.revision).toBe(5);
    expect(view.values).toEqual({
      hours: { ...storedHours, boutique: DEFAULT_GAME_SETTINGS.hours.boutique },
      driver: { cutoff: 1290 },
      diagnostics: DEFAULT_GAME_SETTINGS.diagnostics,
      fashion: DEFAULT_FASHION_SETTINGS,
    });
    expect((await w.get('/world-clock', viewer.cookie)).json<WorldClockSnapshot>()).toMatchObject({
      settingsRevision: 5, hoursRevisions: { ...storedRevisions, boutique: 0 }, driverRevision: 2,
      settings: {
        hours: { ...storedHours, boutique: DEFAULT_GAME_SETTINGS.hours.boutique },
        driver: { cutoff: 1290 }, diagnostics: DEFAULT_GAME_SETTINGS.diagnostics, fashion: DEFAULT_FASHION_SETTINGS,
      },
    });

    // A client still sending the old shape is rejected without touching the stored row.
    const oldShape = omit(view.values, 'fashion');
    const rejected = await w.put('/gm/settings', admin.cookie, { ...w.settings(5, view.values), values: oldShape });
    expect(rejected.statusCode).toBe(400);

    const nextValues: GameSettings = {
      ...view.values,
      hours: { ...view.values.hours, boutique: { openMinute: 10 * 60, closeMinute: 19 * 60 } },
      fashion: { ...DEFAULT_FASHION_SETTINGS, weekendShowMinute: 1140 },
    };
    const published = await w.put('/gm/settings', admin.cookie, w.settings(5, nextValues));
    expect(published.statusCode, published.body).toBe(200);
    expect(published.json<GmWriteReceipt>().overview).toMatchObject({
      settingsRevision: 6, settings: nextValues,
      hoursRevisions: { ...storedRevisions, boutique: 6 }, driverRevision: 2,
    });
    const verify = openDb(w.dbFile());
    try {
      const row = verify.raw.prepare('SELECT values_json, venue_revisions_json FROM game_settings WHERE id = 1').get() as {
        values_json: string; venue_revisions_json: string;
      };
      expect(JSON.parse(row.values_json)).toEqual(nextValues);
      expect(JSON.parse(row.venue_revisions_json)).toEqual({ ...storedRevisions, boutique: 6 });
    } finally { verify.close(); }
  });
});
