/**
 * 短信里的居民聊天（直连 relay-hub 大模型对话）、居民回复的在线朗读（微软 Edge 语音）和天气选城市（仍走家庭中枢）。
 * 上游全部用注入的假实现，不连真实网络。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CHILD_MESSAGE_MARKER,
  SpeechChunker,
  splitBilingualReply,
  stripPromptWrapper,
  wrapForHub,
} from '../../../shared/phone/phoneChat.ts';
import type { PhoneChatHistoryDto, WeatherDto } from '../../../shared/protocol.ts';
import { hourlyValidAtMs } from '../../../shared/weather/weather.ts';
import type { ChatServiceOptions } from '../../src/phone/chat.ts';
import { readHubConfig } from '../../src/phone/hub.ts';
import { readChatRelayConfig } from '../../src/phone/chatRelay.ts';
import type { TtsServiceOptions } from '../../src/phone/tts.ts';
import { secMsGecV2 } from '../../src/phone/tts.ts';
import type { WeatherFetcher, WeatherServiceOptions } from '../../src/weather/weather.ts';
import { createBody } from '../characterFixture.ts';
import { createTestApp, errorOf, send, sessionCookieOf, type TestApp } from '../helpers.ts';

const apps: TestApp[] = [];

afterEach(async () => {
  while (apps.length) await apps.pop()!.cleanup();
});

interface RelayCall {
  url: string;
  method: string;
  auth: string | null;
  body: Record<string, unknown> | null;
}

function stubRelay(handler: (call: RelayCall) => Response | Promise<Response>): { calls: RelayCall[]; fetchImpl: typeof fetch } {
  const calls: RelayCall[] = [];
  const fetchImpl = (async (input: unknown, init?: RequestInit): Promise<Response> => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const call: RelayCall = {
      url: String(input),
      method: init?.method ?? 'GET',
      auth: headers.authorization ?? null,
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null,
    };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const sse = (events: Array<[string, unknown]>): Response =>
  new Response(events.map(([event, data]) => `event:${event}\ndata:${JSON.stringify(data)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream;charset=UTF-8' },
  });
const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const replyEvents = (chatId: string): Array<[string, unknown]> => [
  ['meta', { chatId }],
  ['thinking', { text: '不该转发' }],
  ['delta', { text: 'Hello, ' }],
  ['delta', { text: 'friend!' }],
  ['delta', { text: '\n你好，朋友！' }],
  ['done', { chatId, reply: 'Hello, friend!\n你好，朋友！', model: 'relay/glm', truncated: false, messageCount: 2 }],
];

async function setup(
  opts: { chat?: ChatServiceOptions; tts?: TtsServiceOptions; weather?: WeatherServiceOptions } = {},
): Promise<TestApp & { cookie: string }> {
  // 不读机器上的真实配置：没传就明确是「没配置」，传了就只覆盖给出的那几项
  const chat: ChatServiceOptions = { ...opts.chat, relay: { baseUrl: 'https://relay.test', token: null, ...(opts.chat?.relay ?? {}) } };
  const weather: WeatherServiceOptions = { upstreamEnabled: false, ...opts.weather };
  const t = await createTestApp({}, { chat, tts: opts.tts, weather });
  apps.push(t);
  const reg = await send(t.app, 'POST', '/api/v1/auth/register', { username: `chat_kid_${apps.length}`, password: 'password123' });
  expect(reg.statusCode).toBe(201);
  const cookie = sessionCookieOf(reg.headers['set-cookie']);
  const created = await send(t.app, 'POST', '/api/v1/characters', createBody('c1'), { cookie });
  expect(created.statusCode).toBe(200);
  return { ...t, cookie };
}

describe('shared/phoneChat 纯规则', () => {
  it('人设包装能原样还原孩子原文，且不夹带昵称', () => {
    const wrapped = wrapForHub({ id: 'claire', name: 'Mayor Claire', role: 'the mayor of Dream Town', trait: 'Kind.' }, '  Hi! 你好  ');
    expect(wrapped).toContain('Mayor Claire');
    expect(wrapped.endsWith(`${CHILD_MESSAGE_MARKER}\nHi! 你好`)).toBe(true);
    expect(stripPromptWrapper(wrapped)).toBe('Hi! 你好');
    expect(stripPromptWrapper('没有包装的原文')).toBe('没有包装的原文');
  });

  it('回答拆成英文正文和中文译文；纯中文、纯英文、同一行都能拆', () => {
    expect(splitBilingualReply('Hello, friend!\n你好，朋友！')).toEqual({ en: 'Hello, friend!', zh: '你好，朋友！' });
    expect(splitBilingualReply('Hello! 你好！')).toEqual({ en: 'Hello!', zh: '你好！' });
    expect(splitBilingualReply('**Hello!**\n译：你好！')).toEqual({ en: 'Hello!', zh: '你好！' });
    expect(splitBilingualReply('你好呀！')).toEqual({ en: '', zh: '你好呀！' });
    expect(splitBilingualReply('Just English.')).toEqual({ en: 'Just English.', zh: '' });
  });

  it('断句器：逐段喂入只吐说完的句子，短的并到后一句，结束时吐干净', () => {
    const c = new SpeechChunker();
    expect(c.feed('Hi! ')).toEqual([]);
    expect(c.feed('I am Mayor Claire. Wel')).toEqual(['Hi! I am Mayor Claire.']);
    expect(c.feed('come to Dream Town! How are')).toEqual(['Welcome to Dream Town!']);
    expect(c.flush()).toEqual(['How are']);
    expect(c.flush()).toEqual([]);
    expect(c.feed('It is 3.5 degrees')).toEqual([]);
    expect(c.flush()).toEqual(['It is 3.5 degrees']);
  });
});

describe('Sec-MS-GEC v2', () => {
  it('与 edge-tts 7.4.2 的固定对照值逐字一致（同一个 5 分钟窗口内令牌不变）', () => {
    expect(secMsGecV2(1700000000)).toBe('2CD23A2CA0B2595A-F3C846C370E05F9CC83ACC5F995C5F5D87A4D0F14CE8936A0F902E64099E38A2');
    expect(secMsGecV2(1794000000)).toBe('6EA6AF6A0550F520-17E5A544A1EFE811EA5248AFBD9780637964201A6D3A15ADE53A30AB9D066A4F');
    expect(secMsGecV2(1794000299)).toBe(secMsGecV2(1794000000));
    expect(secMsGecV2(1794000300)).toBe('A505F84E676D6B42-A00A7D7A97CD500B2AB5E83C82B9523CD40375ABE5D44320C04F19C119C9DAC8');
    expect(secMsGecV2(2000000000)).toBe('2D62557F1142BC5D-FD9C30C68FF194A5EE6B45FEFC5E2BA1D1239F88A90569AB55CFFFAA7799F40E');
    expect(secMsGecV2(1234567890.5)).toBe('BA405D1577B8E0CE-61F01E88539977A1A1E969572D82EECFA45FB1E5DEBD122D6ACBAF0054F959E5');
  });
});

describe('居民聊天', () => {
  it('没配置聊天服务：发消息 503，历史如实标成不可用', async () => {
    const { app, cookie } = await setup();
    const post = await send(app, 'POST', '/api/v1/saves/c1/phone/chat/claire', { text: 'Hi!' }, { cookie });
    expect(post.statusCode).toBe(503);
    expect(errorOf(post.body).code).toBe('CHAT_UNAVAILABLE');
    const hist = await send(app, 'GET', '/api/v1/saves/c1/phone/chat/claire', undefined, { cookie });
    expect(hist.statusCode).toBe(200);
    expect((hist.json() as PhoneChatHistoryDto).available).toBe(false);
  });

  it('流式转发 meta / delta / done，记住会话，第二条消息带同一个 chatId；不转发 thinking，不带昵称', async () => {
    const { calls, fetchImpl } = stubRelay((call) => (call.url.endsWith('/api/llm/chat') ? sse(replyEvents('chat-1')) : json({ code: 1, data: [] })));
    const { app, cookie } = await setup({ chat: { relay: { baseUrl: 'https://relay.test', token: 'relay-token' }, fetchImpl } });

    const res = await send(app, 'POST', '/api/v1/saves/c1/phone/chat/claire', { text: 'Hi!' }, { cookie });
    expect(res.statusCode).toBe(200);
    expect(String(res.headers['content-type'])).toContain('text/event-stream');
    expect(res.body).toContain('event: meta\ndata: {"chatId":"chat-1"}');
    expect(res.body).toContain('event: delta\ndata: {"text":"Hello, "}');
    expect(res.body).toContain('event: done');
    expect(res.body).not.toContain('thinking');
    expect(calls[0].auth).toBe('Bearer relay-token');
    expect(calls[0].body?.chatId).toBeUndefined();
    expect(calls[0].body?.thinking).toBe(false);
    expect(String(calls[0].body?.text)).toContain('Mayor Claire');
    expect(String(calls[0].body?.text).endsWith(`${CHILD_MESSAGE_MARKER}\nHi!`)).toBe(true);
    expect(String(calls[0].body?.text)).not.toContain('小莓');
    expect(calls.every((c) => c.url.startsWith('https://relay.test/') && !c.url.includes('/api/auth/login'))).toBe(true);

    const again = await send(app, 'POST', '/api/v1/saves/c1/phone/chat/claire', { text: 'How are you?' }, { cookie });
    expect(again.statusCode).toBe(200);
    expect(calls[1].body?.chatId).toBe('chat-1');
  });

  it('历史：孩子原文去掉包装，对方回答拆成英文 + 中文', async () => {
    const wrapped = wrapForHub({ id: 'claire', name: 'Mayor Claire', role: 'the mayor', trait: 'Kind.' }, 'Hi!');
    const { fetchImpl } = stubRelay((call) =>
      call.url.includes('/api/llm/chats/')
        ? json({
            code: 1,
            data: [
              { role: 'user', content: wrapped, createdAt: '2026-12-10T01:00:00.000Z' },
              { role: 'assistant', content: 'Hello, friend!\n你好，朋友！', model: 'relay/glm', createdAt: '2026-12-10T01:00:02.000Z' },
            ],
          })
        : sse(replyEvents('chat-1')),
    );
    const { app, cookie } = await setup({ chat: { relay: { baseUrl: 'https://relay.test', token: 'relay-token' }, fetchImpl } });
    await send(app, 'POST', '/api/v1/saves/c1/phone/chat/claire', { text: 'Hi!' }, { cookie });

    const hist = await send(app, 'GET', '/api/v1/saves/c1/phone/chat/claire', undefined, { cookie });
    expect(hist.statusCode).toBe(200);
    const dto = hist.json() as PhoneChatHistoryDto;
    expect(dto.available).toBe(true);
    expect(dto.chatId).toBe('chat-1');
    expect(dto.messages).toEqual([
      { id: 'u0', role: 'user', en: 'Hi!', zh: '', createdAt: '2026-12-10T01:00:00.000Z' },
      { id: 'a1', role: 'assistant', en: 'Hello, friend!', zh: '你好，朋友！', createdAt: '2026-12-10T01:00:02.000Z' },
    ]);
  });

  it('上游在流开始前拒绝：转成给孩子看的 error 事件，不透出上游原文', async () => {
    const { fetchImpl } = stubRelay(() => json({ code: 2, msg: '会话正在回复中，请稍后再试: chat-9' }));
    const { app, cookie } = await setup({ chat: { relay: { baseUrl: 'https://relay.test', token: 'relay-token' }, fetchImpl } });
    const res = await send(app, 'POST', '/api/v1/saves/c1/phone/chat/claire', { text: 'Hi!' }, { cookie });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('event: error');
    expect(res.body).toContain('对方正在回复上一条');
    expect(res.body).not.toContain('chat-9');
  });

  it('上游会话没了：丢掉旧映射，当作新会话重发一次', async () => {
    let missing = false;
    const { calls, fetchImpl } = stubRelay((call) => {
      if (!call.url.endsWith('/api/llm/chat')) return json({ code: 1, data: [] });
      if (missing && call.body?.chatId) return json({ code: 2, msg: '会话不存在: chat-1' });
      return sse(replyEvents(missing ? 'chat-2' : 'chat-1'));
    });
    const { app, cookie } = await setup({ chat: { relay: { baseUrl: 'https://relay.test', token: 'relay-token' }, fetchImpl } });
    await send(app, 'POST', '/api/v1/saves/c1/phone/chat/claire', { text: 'Hi!' }, { cookie });
    missing = true;
    const res = await send(app, 'POST', '/api/v1/saves/c1/phone/chat/claire', { text: 'Again' }, { cookie });
    expect(res.body).toContain('event: meta\ndata: {"chatId":"chat-2"}');
    expect(calls[1].body?.chatId).toBe('chat-1');
    expect(calls[2].body?.chatId).toBeUndefined();
  });

  it('内容校验、限流、账号隔离', async () => {
    const { calls, fetchImpl } = stubRelay(() => sse(replyEvents('chat-1')));
    const { app, cookie } = await setup({ chat: { relay: { baseUrl: 'https://relay.test', token: 'relay-token' }, fetchImpl, maxMessagesPerMinute: 1 } });
    expect((await send(app, 'POST', '/api/v1/saves/c1/phone/chat/claire', { text: '   ' }, { cookie })).statusCode).toBe(400);
    expect((await send(app, 'POST', '/api/v1/saves/c1/phone/chat/mimi', { text: 'Hi' }, { cookie })).statusCode).toBe(400);
    expect((await send(app, 'POST', '/api/v1/saves/c1/phone/chat/claire', { text: 'x'.repeat(501) }, { cookie })).statusCode).toBe(400);
    expect((await send(app, 'POST', '/api/v1/saves/c1/phone/chat/claire', { text: 'Hi' })).statusCode).toBe(401);
    expect((await send(app, 'POST', '/api/v1/saves/c1/phone/chat/claire', { text: 'Hi' }, { cookie })).statusCode).toBe(200);
    const limited = await send(app, 'POST', '/api/v1/saves/c1/phone/chat/claire', { text: 'Hi again' }, { cookie });
    expect(limited.statusCode).toBe(429);
    expect(errorOf(limited.body).code).toBe('RATE_LIMITED');

    // 另一个账号自己的 c1：看不到、也用不了前一个账号的会话
    const other = await send(app, 'POST', '/api/v1/auth/register', { username: 'chat_other', password: 'password123' });
    const otherCookie = sessionCookieOf(other.headers['set-cookie']);
    const created = await send(app, 'POST', '/api/v1/characters', createBody('c1'), { cookie: otherCookie });
    expect(created.statusCode).toBe(200);
    const before = calls.length;
    const hist = await send(app, 'GET', '/api/v1/saves/c1/phone/chat/claire', undefined, { cookie: otherCookie });
    expect((hist.json() as PhoneChatHistoryDto).messages).toEqual([]);
    expect(calls.length).toBe(before);
  });
});

describe('居民回复的在线朗读', () => {
  const audio = Buffer.alloc(2048, 7);

  it('按居民选声音、同一句走缓存；没登录 / 没内容 / 没这位居民都拒绝', async () => {
    const seen: Array<{ text: string; voice: string }> = [];
    const { app, cookie } = await setup({ tts: { synthesizer: async (r) => { seen.push(r); return audio; } } });
    const first = await send(app, 'GET', '/api/v1/tts?npc=claire&text=Hello%20friend', undefined, { cookie });
    expect(first.statusCode).toBe(200);
    expect(String(first.headers['content-type'])).toContain('audio/mpeg');
    expect(first.headers['x-tts-engine']).toBe('microsoft-edge');
    expect(first.headers['x-tts-cached']).toBe('0');
    expect(Buffer.byteLength(first.body)).toBe(audio.length);
    expect(seen).toEqual([{ text: 'Hello friend', voice: 'en-GB-SoniaNeural', rate: '-8%' }]);

    const second = await send(app, 'GET', '/api/v1/tts?npc=claire&text=Hello%20friend', undefined, { cookie });
    expect(second.headers['x-tts-cached']).toBe('1');
    expect(seen).toHaveLength(1);

    expect((await send(app, 'GET', '/api/v1/tts?npc=claire&text=Hello')).statusCode).toBe(401);
    expect((await send(app, 'GET', '/api/v1/tts?npc=mimi&text=Hello', undefined, { cookie })).statusCode).toBe(400);
    expect((await send(app, 'GET', '/api/v1/tts?npc=claire&text=%20%20', undefined, { cookie })).statusCode).toBe(400);
    expect((await send(app, 'GET', `/api/v1/tts?npc=claire&text=${'x'.repeat(601)}`, undefined, { cookie })).statusCode).toBe(400);
  });

  it('在线语音连不上：503 TTS_UNAVAILABLE（客户端据此退回设备语音），半成品音频不返回', async () => {
    const fail = await setup({ tts: { synthesizer: async () => { throw new Error('upstream down'); } } });
    const res = await send(fail.app, 'GET', '/api/v1/tts?npc=leo&text=Hello', undefined, { cookie: fail.cookie });
    expect(res.statusCode).toBe(503);
    expect(errorOf(res.body).code).toBe('TTS_UNAVAILABLE');

    const tiny = await setup({ tts: { synthesizer: async () => Buffer.alloc(10) } });
    const short = await send(tiny.app, 'GET', '/api/v1/tts?npc=leo&text=Hello', undefined, { cookie: tiny.cookie });
    expect(short.statusCode).toBe(503);
  });
});

describe('天气按城市名查', () => {
  const fetcher: WeatherFetcher = async (url) => {
    const offset = Number(new URL(url).searchParams.get('dayOffset') ?? '0');
    return {
      ok: true,
      status: 200,
      json: async () => ({
        code: 1,
        msg: null,
        data: {
          city: new URL(url).searchParams.get('city') ?? '苏州',
          date: `2026-12-${10 + offset}`,
          weatherCode: 104,
          weatherText: '阴转晴',
          currentTemperature: 7,
          currentWeatherText: '多云',
          temperatureMin: 2,
          temperatureMax: 9,
          precipitationProbability: 30,
          precipitationSummary: '未来两小时基本不下雨',
          pm25: 38,
          pm25Level: '良',
          source: 'qweather',
          hourly: offset === 0 ? [{ hourLabel: '18', temperature: 7, precipProbability: 0, weatherText: '阴', precip: false }] : [],
        },
      }),
    };
  };

  it('城市名原样交给中枢；格式不对的拒绝；不带城市就用中枢默认城市；上游关掉时 503', async () => {
    const { app, cookie } = await setup({ weather: { fetcher, upstreamEnabled: true } });
    const withCity = await send(app, 'GET', `/api/v1/weather?city=${encodeURIComponent('上海')}`, undefined, { cookie });
    expect(withCity.statusCode).toBe(200);
    const dto = withCity.json() as WeatherDto;
    expect(dto.city).toBe('上海');
    expect(dto.current.temperatureMin).toBe(2);
    expect(dto.current.temperatureMax).toBe(9);
    expect(dto.current.precipitationProbability).toBe(30);
    // 50 号 §3.3：每个小时多带一份归一化（现象 / 强度）和绝对时刻 validAt（Asia/Shanghai 的 18:00），旧字段原样保留
    expect(dto.hourly).toHaveLength(1);
    expect(dto.hourly[0]).toMatchObject({ hourLabel: '18', temperature: 7, precipProbability: 0, weatherText: '阴', weatherEn: 'Cloudy', precip: false });
    expect(dto.hourly[0].normalized).toEqual({ phenomenon: 'cloudy', intensity: 0 });
    expect(dto.hourly[0].validAt).toBe(hourlyValidAtMs(dto.forecast[0].date, '18'));

    // 内置 10 城之外的也照传：解析是中枢的事
    expect((await send(app, 'GET', `/api/v1/weather?city=${encodeURIComponent('乌鲁木齐')}`, undefined, { cookie })).statusCode).toBe(200);
    // 不带城市：什么都不传，中枢用它自己的默认城市
    const none = await send(app, 'GET', '/api/v1/weather', undefined, { cookie });
    expect(none.statusCode).toBe(200);
    expect((none.json() as WeatherDto).city).toBe('苏州');

    for (const bad of ['火星???', 'x'.repeat(25), '<script>']) {
      const res = await send(app, 'GET', `/api/v1/weather?city=${encodeURIComponent(bad)}`, undefined, { cookie });
      expect(res.statusCode).toBe(400);
    }

    // 测试默认就关着上游：不发任何请求，直接 503
    const off = await setup();
    const res = await send(off.app, 'GET', '/api/v1/weather', undefined, { cookie: off.cookie });
    expect(res.statusCode).toBe(503);
    expect(errorOf(res.body).code).toBe('WEATHER_UNAVAILABLE');
  });
});

describe('中枢凭据文件（天气仍用）', () => {
  it('按「服务 → 项目」读 services.json；环境变量优先；文件不在就退回内置默认', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hub-creds-'));
    const file = join(dir, 'services.json');
    writeFileSync(
      file,
      JSON.stringify({
        'xiaofan-home-hub': {
          defaults: { baseUrl: 'https://hub.example' },
          projects: { xiaowang: { username: 'xw', password: 'pw' }, other: { token: 'tok' }, legacy: { HUB_USERNAME: 'old', HUB_PASSWORD: 'style' } },
        },
      }),
    );
    expect(readHubConfig({ HUB_CREDENTIALS_FILE: file })).toEqual({ baseUrl: 'https://hub.example', token: null, username: 'xw', password: 'pw' });
    expect(readHubConfig({ HUB_CREDENTIALS_FILE: file, HUB_PROJECT: 'other' })).toEqual({ baseUrl: 'https://hub.example', token: 'tok', username: null, password: null });
    expect(readHubConfig({ HUB_CREDENTIALS_FILE: file, HUB_PROJECT: 'legacy' }).username).toBe('old');
    expect(readHubConfig({ HUB_CREDENTIALS_FILE: file, HUB_USERNAME: 'env-user' }).username).toBe('env-user');
    expect(readHubConfig({ HUB_CREDENTIALS_FILE: join(dir, 'missing.json') })).toEqual({
      baseUrl: 'https://git.example.invalid:6410',
      token: null,
      username: null,
      password: null,
    });
    rmSync(dir, { recursive: true, force: true });
  });
});

const RELAY_DEFAULT = 'https://git.example.invalid:6015';

describe('relay-hub 聊天凭据配置', () => {
  it('读 services.json 的 relay-hub 段，不读 xiaofan-home-hub；环境变量优先；缺文件退回 6015 默认地址', () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-creds-'));
    const file = join(dir, 'services.json');
    writeFileSync(
      file,
      JSON.stringify({
        'xiaofan-home-hub': {
          defaults: { baseUrl: 'https://hub.example:6410' },
          projects: { xiaowang: { username: 'xw', password: 'hub-pw', token: 'hub-only-token' } },
        },
        'relay-hub': {
          defaults: { baseUrl: 'https://relay.example:6015' },
          projects: { xiaowang: { token: 'relay-proj-token' }, other: { apiKey: 'relay-other-key' } },
        },
      }),
    );
    try {
      expect(readChatRelayConfig({ HUB_CREDENTIALS_FILE: file })).toEqual({ baseUrl: 'https://relay.example:6015', token: 'relay-proj-token' });
      expect(readChatRelayConfig({ HUB_CREDENTIALS_FILE: file, CHAT_RELAY_PROJECT: 'other' })).toEqual({ baseUrl: 'https://relay.example:6015', token: 'relay-other-key' });
      expect(readChatRelayConfig({ HUB_CREDENTIALS_FILE: file, LLM_RELAY_API_KEY: 'env-llm-key' }).token).toBe('env-llm-key');
      expect(
        readChatRelayConfig({
          CHAT_RELAY_CREDENTIALS_FILE: file,
          CHAT_RELAY_BASE_URL: 'http://127.0.0.1:6015/',
          CHAT_RELAY_TOKEN: 'explicit-token',
        }),
      ).toEqual({ baseUrl: 'http://127.0.0.1:6015', token: 'explicit-token' });
      // 只有家庭中枢凭据、没配 relay-hub 凭据时，绝不拿 hub 的 token/账号去假装能用
      writeFileSync(file, JSON.stringify({ 'xiaofan-home-hub': { projects: { xiaowang: { username: 'xw', password: 'hub-pw' } } } }));
      expect(readChatRelayConfig({ HUB_CREDENTIALS_FILE: file })).toEqual({ baseUrl: RELAY_DEFAULT, token: null });
      expect(readChatRelayConfig({ CHAT_RELAY_CREDENTIALS_FILE: join(dir, 'missing.json') })).toEqual({ baseUrl: RELAY_DEFAULT, token: null });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
