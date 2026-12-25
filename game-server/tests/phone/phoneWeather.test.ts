import { openPlaySession } from '../playCharacterFixture.ts';
import { afterEach, describe, expect, it } from 'vitest';
import { CSRF_HEADER, CSRF_VALUE, type PhoneClaimResultDto, type PhoneInboxDto, type PhoneReadResultDto, type PhoneSyncResultDto, type PhoneThreadPageDto, type WeatherDto } from '../../../shared/protocol.ts';
import { buildApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';
import { openDb } from '../../src/db.ts';
import type { WeatherFetcher } from '../../src/weather/weather.ts';
import { createBody } from '../characterFixture.ts';
import { sendWithObservedClock } from '../helpers.ts';
import type { FastifyInstance } from 'fastify';

const apps: FastifyInstance[] = [];

afterEach(async () => {
  while (apps.length) {
    await apps.pop()!.close();
  }
});

async function setupUser(opts?: {
  nowMs?: () => number;
  fetcher?: WeatherFetcher;
  defaultCity?: string | null;
  upstreamEnabled?: boolean;
}) {
  const db = openDb(':memory:');
  const app = await buildApp({
    config: { ...loadConfig(), trustProxy: 'loopback' },
    db,
    nowMs: opts?.nowMs,
    weatherOptions: {
      fetcher: opts?.fetcher,
      defaultCity: opts?.defaultCity,
      upstreamEnabled: opts?.upstreamEnabled ?? true,
    },
  });
  apps.push(app);

  const reg = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    headers: { [CSRF_HEADER]: CSRF_VALUE },
    payload: { username: 'm8_kid', password: 'password123' },
  });
  expect(reg.statusCode).toBe(201);
  const cookie = reg.cookies[0];
  const headers = { cookie: `${cookie.name}=${cookie.value}`, [CSRF_HEADER]: CSRF_VALUE };

  const created = await app.inject({
    method: 'POST',
    url: '/api/v1/characters',
    headers,
    payload: createBody('c1'),
  });
  expect(created.statusCode).toBe(200);
  const writer = await openPlaySession(app, headers.cookie, 'c1', 'phone_test_tab_01');
  return { app, headers: { ...headers, ...writer.headers } };
}

describe('Doc 37 M8 Server: 星光手机服务端短信、零花钱门禁与天气代理', () => {
  it('镇长克莱尔新手引导短信、键集分页、已读凭据、满钱包部分领取与次日零花钱严格门禁', async () => {
    let clock = Date.parse('2026-12-07T04:00:00.000Z'); // 2026-12-07 12:00 Asia/Shanghai
    const { app, headers } = await setupUser({ nowMs: () => clock });

    // 1) sync 创建欢迎引导 + 银行贴士 + 当日 15 币零花钱
    const sync1 = await app.inject({ method: 'POST', url: '/api/v1/saves/c1/phone/sync', headers, payload: {} });
    expect(sync1.statusCode, sync1.body).toBe(200);
    const s1 = sync1.json() as PhoneSyncResultDto;
    expect(s1.createdMessageIds.length).toBe(3);
    expect(s1.unreadTotal).toBe(3);
    expect(s1.unclaimedTotal).toBe(1);

    // 幂等再 sync 不重复发消息
    const sync2 = await app.inject({ method: 'POST', url: '/api/v1/saves/c1/phone/sync', headers, payload: {} });
    expect((sync2.json() as PhoneSyncResultDto).createdMessageIds).toHaveLength(0);

    // 2) 收件箱 + 键集分页（limit=2）
    const inboxRes = await app.inject({ method: 'GET', url: '/api/v1/saves/c1/phone/inbox', headers });
    const inbox = inboxRes.json() as PhoneInboxDto;
    expect(inbox.threads).toHaveLength(1);
    expect(inbox.threads[0].senderId).toBe('claire');

    const p1Res = await app.inject({ method: 'GET', url: '/api/v1/saves/c1/phone/threads/claire?limit=2', headers });
    const p1 = p1Res.json() as PhoneThreadPageDto;
    expect(p1.messages).toHaveLength(2);
    expect(p1.nextCursor).toBeTruthy();

    const p2Res = await app.inject({
      method: 'GET',
      url: `/api/v1/saves/c1/phone/threads/claire?limit=2&cursor=${p1.nextCursor}`,
      headers,
    });
    const p2 = p2Res.json() as PhoneThreadPageDto;
    expect(p2.messages).toHaveLength(1);
    expect(p2.nextCursor).toBeNull();

    const allMsgs = [...p1.messages, ...p2.messages];
    const welcomeMsg = allMsgs.find((m) => m.guideStepKey === 'welcome')!;
    const allowanceMsg = allMsgs.find((m) => m.kind === 'allowance')!;

    // 3) 阅读引导短信返回服务端 guideReceipt
    const readWelcome = await app.inject({
      method: 'POST',
      url: `/api/v1/saves/c1/phone/messages/${welcomeMsg.id}/read`,
      headers,
      payload: {},
    });
    expect(readWelcome.statusCode).toBe(200);
    expect((readWelcome.json() as PhoneReadResultDto).guideReceipt?.guideStepKey).toBe('welcome');

    // 4) 未读零花钱短信不能直接领取
    const claimUnread = await app.inject({
      method: 'POST',
      url: `/api/v1/saves/c1/phone/messages/${allowanceMsg.id}/claim`,
      headers,
      payload: { commandId: 'cmd_claim_unread' },
    });
    expect(claimUnread.statusCode).toBe(400);

    // 5) 推进到次日，由于昨日零花钱未读未领，绝不下发新零花钱！
    clock += 24 * 3600_000;
    const syncNextDayBlocked = await app.inject({ method: 'POST', url: '/api/v1/saves/c1/phone/sync', headers, payload: {} });
    expect((syncNextDayBlocked.json() as PhoneSyncResultDto).createdMessageIds).toHaveLength(0);

    // 6) 阅读零花钱并把硬币塞满（先通过银行兑换塞满硬币到 30/30），触发部分领取（只领 10 纸，留 5 币在 remaining）
    await app.inject({ method: 'POST', url: `/api/v1/saves/c1/phone/messages/${allowanceMsg.id}/read`, headers, payload: {} });
    // 新角色有 9 枚硬币。换出一张 20 和一枚 2，换回 22 枚 1，硬币刚好 30 枚。
    const fillCoins = await sendWithObservedClock(
      app,
      'POST',
      '/api/v1/saves/c1/economy/commands',
      {
        commandId: 'cmd_fill_coins',
        expectedServerRevision: 1,
        command: {
          kind: 'bank_exchange',
          give: { bill_20: 1, coin_2: 1 },
          receive: { coin_1: 22 },
        },
      },
      { cookie: headers.cookie, headers },
    );
    expect(fillCoins.statusCode, fillCoins.body).toBe(200);

    // 领取零花钱：硬币已 30/30 满，纸币有空位 → 只领 10 币纸币，5 币硬币原样保留在 claimRemaining！
    const partialRes = await app.inject({
      method: 'POST',
      url: `/api/v1/saves/c1/phone/messages/${allowanceMsg.id}/claim`,
      headers,
      payload: { commandId: 'cmd_claim_part1' },
    });
    expect(partialRes.statusCode).toBe(200);
    const part1 = partialRes.json() as PhoneClaimResultDto;
    expect(part1.creditedAmount).toBe(10);
    expect(part1.remainingAmount).toBe(5);
    expect(part1.fullyClaimed).toBe(false);
    expect(part1.message.claimRemaining?.coin_5).toBe(1);

    // 同 commandId 重放幂等
    const replayRes = await app.inject({
      method: 'POST',
      url: `/api/v1/saves/c1/phone/messages/${allowanceMsg.id}/claim`,
      headers,
      payload: { commandId: 'cmd_claim_part1' },
    });
    expect((replayRes.json() as PhoneClaimResultDto).replayed).toBe(true);

    // 仍有 5 币未领，次日 sync 依然不发新零花钱
    const syncStillBlocked = await app.inject({ method: 'POST', url: '/api/v1/saves/c1/phone/sync', headers, payload: {} });
    expect((syncStillBlocked.json() as PhoneSyncResultDto).createdMessageIds).toHaveLength(0);

    // 存 5 枚硬币进存钱罐腾出空位 → 领完剩下 5 币！
    await app.inject({
      method: 'POST',
      url: '/api/v1/saves/c1/economy/commands',
      headers,
      payload: {
        commandId: 'cmd_make_room',
        expectedServerRevision: null,
        command: { kind: 'piggy_deposit', cash: { coin_1: 5 } },
      },
    });
    const part2Res = await app.inject({
      method: 'POST',
      url: `/api/v1/saves/c1/phone/messages/${allowanceMsg.id}/claim`,
      headers,
      payload: { commandId: 'cmd_claim_part2' },
    });
    const part2 = part2Res.json() as PhoneClaimResultDto;
    expect(part2.creditedAmount).toBe(5);
    expect(part2.remainingAmount).toBe(0);
    expect(part2.fullyClaimed).toBe(true);

    // 现在昨日已读且全领完 → 当天 sync 立刻下发新一天的零花钱！
    const syncAllowed = await app.inject({ method: 'POST', url: '/api/v1/saves/c1/phone/sync', headers, payload: {} });
    expect((syncAllowed.json() as PhoneSyncResultDto).createdMessageIds).toHaveLength(1);
  });

  it('天气代理：按城市名原样交给中枢（不带经纬度）、默认城市、20 分钟缓存、并发合并、同时校验 HTTP 状态与 body.code === 1', async () => {
    let clock = Date.parse('2026-12-07T04:00:00.000Z');
    const seen: Array<{ city: string | null; hasCoords: boolean; dayOffset: string }> = [];

    const mockFetcher: WeatherFetcher = async (url) => {
      const u = new URL(url);
      seen.push({
        city: u.searchParams.get('city'),
        hasCoords: u.searchParams.has('latitude') || u.searchParams.has('longitude'),
        dayOffset: u.searchParams.get('dayOffset') ?? '',
      });
      const offset = Number(u.searchParams.get('dayOffset') ?? '0');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          code: 1,
          msg: null,
          data: {
            city: u.searchParams.get('city') ?? '苏州',
            date: `2026-12-0${7 + offset}`,
            weatherCode: 305,
            weatherText: offset === 0 ? '小雨' : '多云',
            currentTemperature: 11.5,
            currentWeatherText: '小雨',
            temperatureMin: 8,
            temperatureMax: 16,
            precipitationProbability: 40,
            precipitationSummary: '未来两小时有小雨',
            pm25: 15,
            pm25Level: '优',
            source: 'qweather',
          },
        }),
      };
    };

    const { app, headers } = await setupUser({ nowMs: () => clock, fetcher: mockFetcher, defaultCity: '苏州' });

    // 4 并发请求合并为 1 轮上游查询（0..3 共 4 次 fetch，不是 16 次！）
    const [r1, r2, r3, r4] = await Promise.all([
      app.inject({ method: 'GET', url: '/api/v1/weather', headers }),
      app.inject({ method: 'GET', url: '/api/v1/weather', headers }),
      app.inject({ method: 'GET', url: '/api/v1/weather', headers }),
      app.inject({ method: 'GET', url: '/api/v1/weather', headers }),
    ]);
    expect(r1.statusCode).toBe(200);
    expect(seen).toHaveLength(4);
    expect(seen.every((q) => q.city === '苏州' && !q.hasCoords)).toBe(true);
    const dto = r1.json() as WeatherDto;
    expect(dto.city).toBe('苏州');
    expect(dto.current.weatherEn).toBe('Light Rain');
    expect(dto.forecast).toHaveLength(4);
    expect((r2.json() as WeatherDto).city).toBe('苏州');
    expect((r3.json() as WeatherDto).city).toBe('苏州');
    expect((r4.json() as WeatherDto).city).toBe('苏州');

    // 10 分钟内再次请求走缓存，上游调用次数不变
    clock += 10 * 60_000;
    const cachedRes = await app.inject({ method: 'GET', url: '/api/v1/weather', headers });
    expect(cachedRes.statusCode).toBe(200);
    expect(seen).toHaveLength(4);

    // 玩家自己选的城市原样传下去（内置 10 城之外的也交给中枢解析），和默认城市分开缓存
    const picked = await app.inject({ method: 'GET', url: `/api/v1/weather?city=${encodeURIComponent('乌鲁木齐')}`, headers });
    expect(picked.statusCode).toBe(200);
    expect((picked.json() as WeatherDto).city).toBe('乌鲁木齐');
    expect(seen.slice(4).every((q) => q.city === '乌鲁木齐' && !q.hasCoords)).toBe(true);

    // 城市名格式不对：400，不往上游送
    for (const bad of ['火星???', 'x'.repeat(25), '<script>']) {
      const res = await app.inject({ method: 'GET', url: `/api/v1/weather?city=${encodeURIComponent(bad)}`, headers });
      expect(res.statusCode).toBe(400);
    }
    expect(seen).toHaveLength(8);

    // 没配默认城市：什么都不带，交给中枢自己的默认城市
    const hubDefault = await setupUser({ nowMs: () => clock, fetcher: mockFetcher, defaultCity: null });
    const noCity = await hubDefault.app.inject({ method: 'GET', url: '/api/v1/weather', headers: hubDefault.headers });
    expect(noCity.statusCode).toBe(200);
    expect(seen.slice(8).every((q) => q.city === null)).toBe(true);

    // 上游返回 200 但 body.code === 2、或 HTTP 500：都判定失败，绝不伪造
    const badCodeEnv = await setupUser({
      nowMs: () => clock,
      fetcher: async () => ({ ok: true, status: 200, json: async () => ({ code: 2, msg: 'upstream error', data: null }) }),
    });
    const badRes = await badCodeEnv.app.inject({ method: 'GET', url: '/api/v1/weather', headers: badCodeEnv.headers });
    expect(badRes.statusCode).toBe(503);
    const http500Env = await setupUser({ nowMs: () => clock, fetcher: async () => ({ ok: false, status: 500, json: async () => ({}) }) });
    const http500 = await http500Env.app.inject({ method: 'GET', url: '/api/v1/weather', headers: http500Env.headers });
    expect(http500.statusCode).toBe(503);
  });

  it('天气上游关掉（WEATHER_UPSTREAM=off）：直接 503，一次上游请求都不发', async () => {
    let calls = 0;
    const { app, headers } = await setupUser({
      upstreamEnabled: false,
      fetcher: async () => {
        calls += 1;
        return { ok: true, status: 200, json: async () => ({ code: 1, data: {} }) };
      },
    });
    const res = await app.inject({ method: 'GET', url: '/api/v1/weather', headers });
    expect(res.statusCode).toBe(503);
    expect((res.json() as { error: { code: string } }).error.code).toBe('WEATHER_UNAVAILABLE');
    expect(calls).toBe(0);
  });
});
