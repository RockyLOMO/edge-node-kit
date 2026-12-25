/**
 * 短信里的居民聊天：把孩子的消息转给家庭中枢的大模型对话接口，再把流式回答原样转给游戏。
 *
 * 约束：
 * - 一个角色的一位居民对应上游的一个 chatId（映射存在 `phone_chats` 表），上下文由上游保存；
 *   聊天内容不进游戏存档，也不在本服务落盘；日志里只有长度和编号，没有原文；
 * - 上游接口没有 system 角色：人设和输出格式随每条消息一起发（`shared/phone/phoneChat.ts` 的 `wrapForHub`）；
 * - 不向上游发送孩子的昵称、账号或任何身份信息，只发消息原文和居民设定；
 * - 上游没配置 / 登录失效 / 连不上时如实报错（CHAT_UNAVAILABLE），客户端不会假装能聊；
 * - 同一个会话同一时刻只有一个进行中的回答；每个账号每分钟条数有限流。
 */
import type { FastifyInstance } from 'fastify';
import {
  CHAT_MESSAGE_MAX_CHARS,
  sanitizeChatText,
  splitBilingualReply,
  stripPromptWrapper,
  wrapForHub,
} from '../../../shared/phone/phoneChat.ts';
import type { PhoneChatHistoryDto, PhoneChatMessageDto } from '../../../shared/protocol.ts';
import type { Auth } from '../auth/auth.ts';
import type { Db } from '../db.ts';
import { AppError, validationFailed } from '../errors.ts';
import { readHubConfig, type HubConfig } from './hub.ts';
import type { PhoneService } from './phone.ts';
import { PHONE_PERSONAS } from './phonePersonas.ts';
import { RateLimiter } from '../auth/security.ts';

export { readHubConfig, type HubConfig } from './hub.ts';

export interface ChatServiceOptions {
  nowMs?: () => number;
  hub?: Partial<HubConfig>;
  /** 注入 fetch（测试用） */
  fetchImpl?: typeof fetch;
  /** 每个账号每分钟最多发几条 */
  maxMessagesPerMinute?: number;
}

interface HubHistoryItem {
  role?: string;
  content?: string;
  createdAt?: string;
}

type RelayResult = 'done' | 'missing-chat' | 'error';

function toMessageDto(item: HubHistoryItem, index: number): PhoneChatMessageDto {
  const content = typeof item.content === 'string' ? item.content : '';
  const createdAt = typeof item.createdAt === 'string' ? item.createdAt : '';
  if (item.role === 'user') {
    return { id: `u${index}`, role: 'user', en: stripPromptWrapper(content), zh: '', createdAt };
  }
  const { en, zh } = splitBilingualReply(content);
  return { id: `a${index}`, role: 'assistant', en, zh, createdAt };
}

/** 上游在流开始之前返回的失败原因 → 给孩子看的话（不把上游内部信息透出去） */
function friendlyUpstreamError(msg: string): string {
  if (msg.includes('正在回复中')) return '对方正在回复上一条，请稍等一下再发吧';
  if (msg.includes('消息过长')) return '这条消息太长啦，分成几条发吧';
  if (msg.includes('消息不能为空')) return '先写点内容再发送哦';
  if (msg.includes('未配置')) return '聊天服务暂时不可用，请稍后再试';
  return '聊天服务暂时连不上，请稍后再试';
}

/** 家庭中枢的登录与对话接口（token 只在内存里，不写日志） */
class HubClient {
  private readonly cfg: HubConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly nowMs: () => number;
  private token: string | null;
  private expiresAtMs = 0;

  constructor(cfg: HubConfig, fetchImpl: typeof fetch, nowMs: () => number) {
    this.cfg = cfg;
    this.fetchImpl = fetchImpl;
    this.nowMs = nowMs;
    this.token = cfg.token;
  }

  get configured(): boolean {
    return Boolean(this.token || (this.cfg.username && this.cfg.password));
  }

  async chat(body: { chatId?: string; text: string }, signal: AbortSignal): Promise<Response> {
    return await this.request('/api/llm/chat', { method: 'POST', body: JSON.stringify({ ...body, thinking: false }), signal });
  }

  async history(chatId: string): Promise<{ ok: boolean; notFound: boolean; items: HubHistoryItem[] }> {
    const res = await this.request(`/api/llm/chats/${encodeURIComponent(chatId)}`, { method: 'GET', signal: AbortSignal.timeout(10_000) });
    const body = (await res.json().catch(() => null)) as { code?: number; msg?: string | null; data?: HubHistoryItem[] } | null;
    if (res.ok && body?.code === 1 && Array.isArray(body.data)) return { ok: true, notFound: false, items: body.data };
    const msg = `${body?.msg ?? ''}`;
    return { ok: false, notFound: res.status === 404 || msg.includes('会话不存在'), items: [] };
  }

  async deleteChat(chatId: string): Promise<void> {
    await this.request(`/api/llm/chats/${encodeURIComponent(chatId)}`, { method: 'DELETE', signal: AbortSignal.timeout(5_000) }).catch(() => null);
  }

  private async authToken(refresh: boolean): Promise<string> {
    if (this.token && !refresh && (this.expiresAtMs === 0 || this.expiresAtMs - this.nowMs() > 60_000)) return this.token;
    if (!this.cfg.username || !this.cfg.password) throw new AppError('CHAT_UNAVAILABLE', 503, '聊天服务的登录已失效，请重新配置');
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.cfg.baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: this.cfg.username, password: this.cfg.password, deviceId: 'dreamtown-server', deviceName: 'Dream Town Server' }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new AppError('CHAT_UNAVAILABLE', 503, '连不上聊天服务，请稍后再试');
    }
    const body = (await res.json().catch(() => null)) as { code?: number; msg?: string | null; data?: { token?: string; expiresAt?: string } } | null;
    if (!res.ok || body?.code !== 1 || !body.data?.token) {
      throw new AppError('CHAT_UNAVAILABLE', 503, '聊天服务登录失败，请检查账号配置');
    }
    this.token = body.data.token;
    this.expiresAtMs = Date.parse(body.data.expiresAt ?? '') || 0;
    return this.token;
  }

  /** 带 token 请求；401 时（账号密码模式）重新登录一次再试 */
  private async request(path: string, init: { method: string; body?: string; signal?: AbortSignal }): Promise<Response> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.authToken(attempt > 0);
      const res = await this.fetchImpl(`${this.cfg.baseUrl}${path}`, {
        method: init.method,
        headers: { authorization: `Bearer ${token}`, ...(init.body ? { 'content-type': 'application/json' } : {}) },
        body: init.body,
        signal: init.signal,
      });
      if (res.status !== 401 || attempt > 0 || !(this.cfg.username && this.cfg.password)) return res;
    }
    throw new AppError('CHAT_UNAVAILABLE', 503, '聊天服务的登录已失效，请重新配置');
  }
}

export class ChatService {
  private readonly db: Db;
  private readonly phone: PhoneService;
  private readonly hub: HubClient;
  private readonly limiter: RateLimiter;
  private readonly nowMs: () => number;
  private readonly inFlight = new Set<string>();

  constructor(db: Db, phone: PhoneService, opts: ChatServiceOptions = {}) {
    this.db = db;
    this.phone = phone;
    this.nowMs = opts.nowMs ?? (() => Date.now());
    this.hub = new HubClient({ ...readHubConfig(), ...opts.hub }, opts.fetchImpl ?? ((...args) => fetch(...args)), this.nowMs);
    this.limiter = new RateLimiter(60_000, opts.maxMessagesPerMinute ?? 20);
  }

  /** 有没有配置聊天服务（没配就如实告诉客户端） */
  get available(): boolean {
    return this.hub.configured;
  }

  private mapping(userId: string, characterId: string, npcId: string): string | null {
    const row = this.db.raw
      .prepare('SELECT chat_id FROM phone_chats WHERE user_id = ? AND character_id = ? AND npc_id = ?')
      .get(userId, characterId, npcId) as { chat_id: string } | undefined;
    return row?.chat_id ?? null;
  }

  private remember(userId: string, characterId: string, npcId: string, chatId: string): void {
    const now = new Date(this.nowMs()).toISOString();
    this.db.raw
      .prepare(
        `INSERT INTO phone_chats (user_id, character_id, npc_id, chat_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id, character_id, npc_id) DO UPDATE SET chat_id = excluded.chat_id, updated_at = excluded.updated_at`,
      )
      .run(userId, characterId, npcId, chatId, now, now);
  }

  private forget(userId: string, characterId: string, npcId: string): void {
    this.db.raw.prepare('DELETE FROM phone_chats WHERE user_id = ? AND character_id = ? AND npc_id = ?').run(userId, characterId, npcId);
  }

  /** 角色删除时调用：清掉映射，并尽力让上游删掉对应会话（失败不影响删除角色） */
  async forgetCharacter(userId: string, characterId: string): Promise<void> {
    const rows = this.db.raw
      .prepare('SELECT chat_id FROM phone_chats WHERE user_id = ? AND character_id = ?')
      .all(userId, characterId) as Array<{ chat_id: string }>;
    this.db.raw.prepare('DELETE FROM phone_chats WHERE user_id = ? AND character_id = ?').run(userId, characterId);
    if (!this.hub.configured) return;
    for (const row of rows) await this.hub.deleteChat(row.chat_id);
  }

  /** 流开始前就能确定的失败：角色、居民、内容、限流、是否配置。抛 AppError，按普通接口错误返回 */
  assertReady(userId: string, characterId: string, npcId: string, rawText: string): string {
    this.phone.assertChar(userId, characterId);
    if (!PHONE_PERSONAS[npcId]) throw validationFailed('没有这位居民');
    if (!this.hub.configured) throw new AppError('CHAT_UNAVAILABLE', 503, '聊天服务还没有配置');
    const text = sanitizeChatText(rawText);
    if (!text) throw validationFailed('先写点内容再发送哦');
    if (text.length > CHAT_MESSAGE_MAX_CHARS) throw validationFailed('这条消息太长啦，分成几条发吧');
    if (!this.limiter.hit(userId, this.nowMs())) throw new AppError('RATE_LIMITED', 429, '发得太快啦，歇一会儿再聊吧');
    if (this.inFlight.has(`${userId}:${characterId}:${npcId}`)) {
      throw new AppError('RATE_LIMITED', 429, '对方正在回复上一条，请稍等一下再发吧');
    }
    return text;
  }

  async history(userId: string, characterId: string, npcId: string): Promise<PhoneChatHistoryDto> {
    this.phone.assertChar(userId, characterId);
    if (!PHONE_PERSONAS[npcId]) throw validationFailed('没有这位居民');
    const chatId = this.mapping(userId, characterId, npcId);
    if (!chatId || !this.hub.configured) return { npcId, chatId, available: this.hub.configured, messages: [] };
    const result = await this.hub.history(chatId);
    if (!result.ok) {
      if (!result.notFound) throw new AppError('CHAT_UNAVAILABLE', 503, '聊天记录暂时取不回来，请稍后再试');
      this.forget(userId, characterId, npcId);
      return { npcId, chatId: null, available: true, messages: [] };
    }
    return { npcId, chatId, available: true, messages: result.items.map((item, i) => toMessageDto(item, i)) };
  }

  /**
   * 发一条消息并把上游事件逐个转出来（meta → delta… → done，或 error）。
   * 客户端断开时 signal 取消，上游也随之取消，本轮不入库。
   */
  async stream(
    userId: string,
    characterId: string,
    npcId: string,
    text: string,
    emit: (event: string, data: unknown) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const key = `${userId}:${characterId}:${npcId}`;
    this.inFlight.add(key);
    try {
      const wrapped = wrapForHub(PHONE_PERSONAS[npcId], text);
      let chatId = this.mapping(userId, characterId, npcId) ?? undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await this.relay(userId, characterId, npcId, chatId, wrapped, emit, signal);
        if (result === 'missing-chat' && chatId) {
          // 上游那边的会话没了（比如中枢重置过）：丢掉旧映射，当作新会话重发一次
          this.forget(userId, characterId, npcId);
          chatId = undefined;
          continue;
        }
        return;
      }
    } finally {
      this.inFlight.delete(key);
    }
  }

  private async relay(
    userId: string,
    characterId: string,
    npcId: string,
    chatId: string | undefined,
    text: string,
    emit: (event: string, data: unknown) => void,
    signal: AbortSignal,
  ): Promise<RelayResult> {
    let res: Response;
    try {
      res = await this.hub.chat({ chatId, text }, signal);
    } catch (error) {
      if (signal.aborted) return 'error';
      if (error instanceof AppError) throw error;
      throw new AppError('CHAT_UNAVAILABLE', 503, '连不上聊天服务，请稍后再试');
    }
    if (res.status === 401) throw new AppError('CHAT_UNAVAILABLE', 503, '聊天服务的登录已失效，请重新配置');
    if (!(res.headers.get('content-type') ?? '').includes('text/event-stream')) {
      const body = (await res.json().catch(() => null)) as { code?: number; msg?: string | null } | null;
      const msg = `${body?.msg ?? ''}`;
      if (msg.includes('会话不存在')) return 'missing-chat';
      emit('error', { msg: friendlyUpstreamError(msg) });
      return 'error';
    }
    if (!res.body) throw new AppError('CHAT_UNAVAILABLE', 503, '聊天服务没有返回内容');

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let finished = false;
    const handle = (block: string): void => {
      const event = /^event:(.*)$/m.exec(block)?.[1]?.trim();
      const dataLine = /^data:(.*)$/m.exec(block)?.[1];
      if (!event || dataLine === undefined) return;
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(dataLine) as Record<string, unknown>;
      } catch {
        return;
      }
      if (event === 'meta') {
        // 会话在流的第一个事件就确定了：立刻记下映射，后面哪怕回答失败也能接着聊
        if (typeof data.chatId === 'string' && data.chatId) this.remember(userId, characterId, npcId, data.chatId);
        emit('meta', { chatId: data.chatId });
      } else if (event === 'delta') {
        if (typeof data.text === 'string' && data.text) emit('delta', { text: data.text });
      } else if (event === 'done') {
        finished = true;
        emit('done', {
          reply: typeof data.reply === 'string' ? data.reply : '',
          model: typeof data.model === 'string' ? data.model : null,
          truncated: data.truncated === true,
        });
      } else if (event === 'error') {
        finished = true;
        emit('error', { msg: friendlyUpstreamError(`${data.msg ?? ''}`) });
      }
      // thinking 事件不转发：聊天关掉了思考，不该有
    };

    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let sep: number;
        while ((sep = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          handle(block);
        }
      }
    } catch {
      if (!signal.aborted && !finished) emit('error', { msg: '聊天服务中途断开了，请重试一下' });
      return 'error';
    }
    if (signal.aborted) return 'error';
    if (!finished) {
      emit('error', { msg: '聊天服务没有把话说完，请重试一下' });
      return 'error';
    }
    return 'done';
  }
}

export function chatRoutes(app: FastifyInstance, auth: Auth, chat: ChatService): void {
  app.get('/saves/:characterId/phone/chat/:npcId', async (request) => {
    const session = auth.require(request);
    const { characterId, npcId } = request.params as { characterId: string; npcId: string };
    return chat.history(session.userId, characterId, npcId);
  });

  app.post('/saves/:characterId/phone/chat/:npcId', async (request, reply) => {
    const session = auth.require(request);
    const { characterId, npcId } = request.params as { characterId: string; npcId: string };
    const body = (request.body ?? {}) as { text?: unknown };
    const text = chat.assertReady(session.userId, characterId, npcId, typeof body.text === 'string' ? body.text : '');

    // 之后的失败都走 SSE 的 error 事件，所以这里自己接管连接
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'x-content-type-options': 'nosniff',
    });
    raw.flushHeaders();
    const controller = new AbortController();
    raw.on('close', () => controller.abort());
    const send = (event: string, data: unknown): void => {
      if (!raw.writableEnded) raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    try {
      await chat.stream(session.userId, characterId, npcId, text, send, controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) send('error', { msg: error instanceof AppError ? error.message : '聊天服务暂时连不上，请稍后再试' });
    } finally {
      if (!raw.writableEnded) raw.end();
    }
  });
}
