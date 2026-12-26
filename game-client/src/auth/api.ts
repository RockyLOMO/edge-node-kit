/**
 * 账号与存档接口的客户端：同源 /api/v1，Cookie 会话，写请求带安全标记。
 *
 * - 接口地址从页面所在的部署根目录解析（站点根目录或 /xiaowang/ 都一样），不写死域名；
 * - 服务端返回的错误统一成 ApiError（带稳定的错误码）；连不上服务器是 NetworkError；
 * - 不在 localStorage 里存任何密码或 token：会话只在 HttpOnly Cookie 里。
 */
import {
  API_ROOT,
  CSRF_HEADER,
  CSRF_VALUE,
  type ApiErrorBody,
  type ApiErrorCode,
  type BankDepositDto,
  type DeviceListDto,
  type EconomyCommandRequest,
  type EconomyCommandResult,
  type EconomyHistoryDto,
  type EconomyProjectionDto,
  type LoginRequest,
  type LoginResult,
  type PhoneClaimResultDto,
  type PhoneChatHistoryDto,
  type PhoneInboxDto,
  type PhoneReadResultDto,
  type PhoneSyncResultDto,
  type PhoneThreadPageDto,
  type PhotoUploadResult,
  type RegisterRequest,
  type RevokeDeviceResult,
  type SessionDto,
  type SessionStateDto,
  type TakeoverRequest,
  type WeatherDto,
  type WeatherEnvironmentRequest,
  type WeatherEnvironmentResult,
  type WeatherWishEndRequest,
  type WeatherWishRequest,
  type WeatherWorldStateDto,
} from '../../../shared/protocol';
import type {
  CreateCharacterRequest, CreateCharacterResult, ListCharactersResult, OpenCharacterRequest, OpenCharacterResult,
  GetCharacterMapResult, PlayMapId, GetCharacterAlbumResult, GetCharacterChangesResult, SubmitActionsRequest, SubmitActionsResult,
  PlayReceiptQueryResult, PlayReceiptCancelRequest, PlayReceiptCancelResult, TransitionRequest, TransitionResult,
  CloseCharacterRequest, CloseCharacterResult, DeleteCharacterRequest, DeleteCharacterResult,
} from '../../../shared/save/playProtocol';
import type { ClockObservation, WorldClockSnapshot } from '../../../shared/gm/gmClock';
import type { GmAuditPage, GmClockWrite, GmOverview, GmSettingsView, GmSettingsWrite, GmWriteReceipt } from '../../../shared/gm/adminProtocol';
import { commandShopPolicy } from '../../../shared/clock/worldSchedule';
import type { ShopVisitDto, ShopVisitRequest } from '../../../shared/protocol';
import { apiGroupForPath, recordClientErrorLog, reportApiStatus, reportApiTimeout } from '../ui/scene/platform/clientErrors';
import { normalizeTraceIdValue } from '../../../shared/gm/clientError';

export class ApiError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number;
  readonly details: Record<string, unknown> | undefined;
  readonly traceId: string | undefined;

  constructor(code: ApiErrorCode, status: number, message: string, details?: Record<string, unknown>, traceId?: string) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.details = details;
    this.traceId = normalizeTraceIdValue(traceId);
  }

  /** 会话没了：没登录、过期，或者被别的设备接管 */
  get isAuth(): boolean {
    return this.code === 'AUTH_REQUIRED' || this.code === 'SESSION_REVOKED';
  }
}

/** 连不上服务器（断网、服务器没开、超时） */
export class NetworkError extends Error {
  constructor(message = '连不上存档服务器') {
    super(message);
    this.name = 'NetworkError';
  }
}

export interface ApiOptions {
  /** 普通请求的超时（毫秒） */
  timeoutMs?: number;
  /** 上传 / 下载照片的超时（毫秒） */
  largeTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** 任何响应里带 serverTimeMs 时回调：统一现实时钟用它校准（不额外发请求） */
  onServerTime?: (serverTimeMs: number) => void;
  clockObservation?: () => ClockObservation | undefined;
  refreshWorldClock?: () => void;
  clockOwner?: () => string | null;
}

export class ApiClient {
  /** 以 / 结尾的绝对地址 */
  readonly root: string;
  /** 仅用于角色所属的业务请求，绑定本页写入资格。 */
  playHeaders?: (characterId: string) => Record<string, string>;
  orderWrite?: <T>(characterId: string, send: () => Promise<T>) => Promise<T>;
  private readonly timeoutMs: number;
  private readonly largeTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  /** 任何响应里带 serverTimeMs 时回调：统一现实时钟用它校准（不额外发请求） */
  onServerTime?: (serverTimeMs: number) => void;
  clockObservation?: () => ClockObservation | undefined;
  refreshWorldClock?: () => void;
  clockOwner?: () => string | null;

  constructor(base: string, options: ApiOptions = {}) {
    this.root = new URL(API_ROOT, base).href;
    this.timeoutMs = options.timeoutMs ?? 8_000;
    this.largeTimeoutMs = options.largeTimeoutMs ?? this.timeoutMs;
    this.fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
    this.onServerTime = options.onServerTime;
    this.clockObservation = options.clockObservation;
    this.refreshWorldClock = options.refreshWorldClock;
    this.clockOwner = options.clockOwner;
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: unknown,
    large = false,
    customTimeoutMs?: number,
    ordered = false,
  ): Promise<T> {
    // 到店、短信和天气共用同一写入顺序。资产、领取和照片由上层事务持有发送权，避免重复排队。
    const auxiliary = /^saves\/([^/?]+)\/(?:visit|phone\/sync|phone\/messages\/[^/]+\/read|weather-world\/.+)$/.exec(path);
    if (!ordered && this.orderWrite && method !== 'GET' && auxiliary) {
      return this.orderWrite(decodeURIComponent(auxiliary[1]), () => this.request<T>(method, path, body, large, customTimeoutMs, true));
    }
    const controller = new AbortController();
    const timeout = customTimeoutMs ?? (large ? this.largeTimeoutMs : this.timeoutMs);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeout);
    const owner = this.clockOwner?.();
    let response: Response;
    let text: string;
    const id = /^(?:characters|saves)\/([^/?]+)/.exec(path)?.[1];
    try {
      response = await this.fetchImpl(new URL(path, this.root).href, {
        method,
        credentials: 'same-origin',
        headers: {
          [CSRF_HEADER]: CSRF_VALUE,
          ...(id ? this.playHeaders?.(decodeURIComponent(id)) : undefined),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
        cache: 'no-store',
      });
      text = await response.text();
    } catch (err) {
      // 明确由本请求超时计时器触发的中止记 timeout（无响应不编造 sourceTraceId）；普通断网/网络错误静默为 NetworkError
      if (timedOut) reportApiTimeout(apiGroupForPath(path), err);
      throw new NetworkError();
    } finally {
      clearTimeout(timer);
    }
    if (response.status === 204) return undefined as T;
    if (!response.ok) {
      const traceId = normalizeTraceIdValue(response.headers.get('x-b3-traceid'));
      const group = apiGroupForPath(path);
      if (response.status >= 500) reportApiStatus(response.status, traceId, group);
      let parsed: ApiErrorBody | undefined;
      try {
        parsed = JSON.parse(text) as ApiErrorBody;
      } catch {
        parsed = undefined;
      }
      const code = parsed?.error?.code ?? 'TEMPORARY_UNAVAILABLE';
      const message = parsed?.error?.message ?? `服务器返回了 ${response.status}`;
      recordClientErrorLog({ kind: 'api', group, status: response.status, code, traceId, message });
      if (code === 'CLOCK_CHANGED' || code === 'SETTINGS_CHANGED') this.refreshWorldClock?.();
      const after = response.headers.get('retry-after');
      const retryAfterMs = after ? (Number.isFinite(Number(after)) ? Number(after) * 1000 : Date.parse(after) - Date.now()) : 0;
      const details = retryAfterMs > 0 ? { ...parsed?.error?.details, retryAfterMs } : parsed?.error?.details;
      throw new ApiError(code, response.status, message, details, traceId);
    }
    const result = (text ? JSON.parse(text) : undefined) as T;
    if (method === 'POST' && /^characters\/[^/?]+\/actions$/.test(path)) {
      const actionResults = (result as { results?: Array<{ opId?: string; status?: string; reason?: string }> } | undefined)?.results;
      if (Array.isArray(actionResults)) {
        const traceId = normalizeTraceIdValue(response.headers.get('x-b3-traceid'));
        for (const item of actionResults) {
          if (item?.status === 'rejected') {
            recordClientErrorLog({
              kind: 'action',
              group: 'save',
              status: response.status,
              reason: item.reason,
              opId: item.opId,
              traceId,
              message: '这一步没有完成',
            });
          }
        }
      }
    }
    const serverTimeMs = (result as { serverTimeMs?: unknown } | undefined)?.serverTimeMs;
    if (typeof serverTimeMs === 'number' && serverTimeMs > 0 && owner === this.clockOwner?.() && path !== 'world-clock') this.onServerTime?.(serverTimeMs);
    return result;
  }

  worldClock(): Promise<WorldClockSnapshot> {
    return this.request('GET', 'world-clock', undefined, false, 5_000);
  }

  gmOverview(): Promise<GmOverview> {
    return this.request('GET', 'gm/overview');
  }

  gmSettings(): Promise<GmSettingsView> {
    return this.request('GET', 'gm/settings');
  }

  putGmClock(input: GmClockWrite): Promise<GmWriteReceipt> {
    return this.request('PUT', 'gm/clock', input);
  }

  putGmSettings(input: GmSettingsWrite): Promise<GmWriteReceipt> {
    return this.request('PUT', 'gm/settings', input);
  }

  gmAudit(filters: { scope?: 'self' | 'global'; actorId?: string; beforeId?: number; kind?: 'clock' | 'settings' } = {}): Promise<GmAuditPage> {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(filters)) if (value !== undefined) query.set(key, String(value));
    return this.request('GET', 'gm/audit?' + query);
  }

  register(body: RegisterRequest): Promise<{ session: SessionDto }> {
    return this.request('POST', 'auth/register', body);
  }

  login(body: LoginRequest): Promise<LoginResult> {
    return this.request('POST', 'auth/login', body);
  }

  takeover(body: TakeoverRequest): Promise<LoginResult> {
    return this.request('POST', 'auth/takeover', body);
  }

  async session(characterId?: string): Promise<SessionStateDto> {
    const path = characterId ? `auth/session?characterId=${encodeURIComponent(characterId)}` : 'auth/session';
    const state = await this.request<SessionStateDto>('GET', path);
    if (state && typeof state.serverTimeMs === 'number') this.onServerTime?.(state.serverTimeMs);
    if (!state || typeof state.revoked !== 'boolean' ||
        (state.session !== null && typeof state.session?.user?.id !== 'string')) {
      throw new NetworkError('存档服务器没有返回有效的登录状态');
    }
    return state;
  }

  listDevices(): Promise<DeviceListDto> {
    return this.request('GET', 'auth/devices');
  }

  revokeDevice(deviceId: string): Promise<RevokeDeviceResult> {
    return this.request('DELETE', `auth/devices/${encodeURIComponent(deviceId)}`);
  }

  logout(): Promise<void> {
    return this.request('POST', 'auth/logout', {});
  }

  listCharacters(): Promise<ListCharactersResult> {
    return this.request('GET', 'characters');
  }
  createCharacter(input: CreateCharacterRequest): Promise<CreateCharacterResult> {
    return this.request('POST', 'characters', input);
  }
  openCharacter(id: string, input: OpenCharacterRequest): Promise<OpenCharacterResult> {
    return this.request('POST', `characters/${encodeURIComponent(id)}/open`, input);
  }
  prepareMap(id: string, map: PlayMapId): Promise<GetCharacterMapResult> {
    return this.request('GET', `characters/${encodeURIComponent(id)}/maps/${encodeURIComponent(map)}`);
  }
  changes(id: string, knownVersion: number): Promise<GetCharacterChangesResult> {
    return this.request('GET', `characters/${encodeURIComponent(id)}/changes?knownVersion=${knownVersion}`);
  }
  album(id: string, cursor?: string): Promise<GetCharacterAlbumResult> {
    const query = new URLSearchParams({ limit: '20' });
    if (cursor) query.set('cursor', cursor);
    return this.request('GET', `characters/${encodeURIComponent(id)}/album?${query}`);
  }
  sendActions(id: string, body: SubmitActionsRequest): Promise<SubmitActionsResult> {
    return this.request('POST', `characters/${encodeURIComponent(id)}/actions`, body);
  }
  queryReceipts(id: string, ids: string[]): Promise<PlayReceiptQueryResult> {
    return this.request('POST', `characters/${encodeURIComponent(id)}/receipts/query`, { ids });
  }
  cancelReceipt(id: string, body: PlayReceiptCancelRequest): Promise<PlayReceiptCancelResult> {
    return this.request('POST', `characters/${encodeURIComponent(id)}/receipts/cancel`, body);
  }
  transition(id: string, input: TransitionRequest): Promise<TransitionResult> {
    return this.request('POST', `characters/${encodeURIComponent(id)}/transition`, input);
  }
  closeCharacter(id: string, input: CloseCharacterRequest): Promise<CloseCharacterResult> {
    return this.request('POST', `characters/${encodeURIComponent(id)}/close`, input);
  }
  /** 页面卸载/刷新时的尽力释放：带 keepalive 与 CSRF 头，不阻塞关闭也不弹错 */
  closeCharacterKeepalive(id: string, input: CloseCharacterRequest): void {
    try {
      void this.fetchImpl(new URL(`characters/${encodeURIComponent(id)}/close`, this.root).href, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { [CSRF_HEADER]: CSRF_VALUE, 'content-type': 'application/json' },
        body: JSON.stringify(input),
        keepalive: true,
        cache: 'no-store',
      }).catch(() => undefined);
    } catch {
      /* 卸载期尽力发送，失败交给服务端活跃时间窗自动回收 */
    }
  }
  deleteCharacter(id: string, input: DeleteCharacterRequest): Promise<DeleteCharacterResult> {
    return this.request('DELETE', `characters/${encodeURIComponent(id)}`, input);
  }

  // ───────────────────── Doc 37 V3 权威经济 / 银行 / 手机短信 / 天气接口 ─────────────────────

  getEconomy(characterId: string, timeoutMs?: number): Promise<EconomyProjectionDto> {
    return this.request('GET', `saves/${encodeURIComponent(characterId)}/economy`, undefined, false, timeoutMs);
  }

  postEconomyCommand(
    characterId: string,
    body: EconomyCommandRequest,
    timeoutMs?: number,
  ): Promise<EconomyCommandResult> {
    const observedClock = Object.hasOwn(body, 'observedClock') ? body.observedClock : this.observeEconomyCommand(body.command);
    return this.request('POST', `saves/${encodeURIComponent(characterId)}/economy/commands`,
      observedClock === undefined ? body : { ...body, observedClock }, false, timeoutMs);
  }

  observeEconomyCommand(command: EconomyCommandRequest['command']): ClockObservation | undefined {
    const scene = 'scene' in command ? command.scene : undefined;
    return commandShopPolicy(command.kind, scene) ? this.clockObservation?.() : undefined;
  }

  private withObservedClock<T extends { observedClock?: ClockObservation }>(body: T): T {
    const observedClock = body.observedClock ?? this.clockObservation?.();
    return observedClock ? { ...body, observedClock } : body;
  }

  /** 进店 / 出店登记：服务端据此判断打烊后还在店里的人能不能办完手上的业务（顺带校准统一时钟） */
  recordShopVisit(characterId: string, body: ShopVisitRequest): Promise<ShopVisitDto> {
    return this.request('POST', `saves/${encodeURIComponent(characterId)}/visit`, body.action === 'enter' || body.action === 'start' ? this.withObservedClock(body) : body);
  }

  getEconomyHistory(characterId: string, cursor?: string, limit = 20): Promise<EconomyHistoryDto> {
    const qs = new URLSearchParams({ limit: String(limit) });
    if (cursor) qs.set('cursor', cursor);
    return this.request('GET', `saves/${encodeURIComponent(characterId)}/economy/history?${qs.toString()}`);
  }

  getBankDeposits(characterId: string): Promise<{ deposits: BankDepositDto[]; fractionalInterestCents: number; claimableInterestCoins: number; serverTimeMs: number }> {
    return this.request('GET', `saves/${encodeURIComponent(characterId)}/bank/deposits`);
  }

  getPhoneInbox(characterId: string, cursor?: string, limit = 20): Promise<PhoneInboxDto> {
    const qs = new URLSearchParams({ limit: String(limit) });
    if (cursor) qs.set('cursor', cursor);
    return this.request('GET', `saves/${encodeURIComponent(characterId)}/phone/inbox?${qs.toString()}`);
  }

  getPhoneThread(characterId: string, senderId: string, cursor?: string, limit = 20): Promise<PhoneThreadPageDto> {
    const qs = new URLSearchParams({ limit: String(limit) });
    if (cursor) qs.set('cursor', cursor);
    return this.request('GET', `saves/${encodeURIComponent(characterId)}/phone/threads/${encodeURIComponent(senderId)}?${qs.toString()}`);
  }

  syncPhone(characterId: string, body: { guideState?: Record<string, unknown> } = {}): Promise<PhoneSyncResultDto> {
    return this.request('POST', `saves/${encodeURIComponent(characterId)}/phone/sync`, body);
  }

  markPhoneMessageRead(characterId: string, msgId: string): Promise<PhoneReadResultDto> {
    return this.request('POST', `saves/${encodeURIComponent(characterId)}/phone/messages/${encodeURIComponent(msgId)}/read`, {});
  }

  claimPhoneMessage(characterId: string, msgId: string, commandId: string, timeoutMs?: number): Promise<PhoneClaimResultDto> {
    return this.request(
      'POST',
      `saves/${encodeURIComponent(characterId)}/phone/messages/${encodeURIComponent(msgId)}/claim`,
      { commandId },
      false,
      timeoutMs,
    );
  }

  getWeather(city?: string, timeoutMs = 12_000): Promise<WeatherDto> {
    const qs = city ? `?city=${encodeURIComponent(city)}` : '';
    return this.request('GET', `weather${qs}`, undefined, false, timeoutMs);
  }

  /**
   * 50 号 §7–§8：一个角色的天气世界——真实天气（和手机天气共用服务端缓存）、权威的祈愿状态、各城市的雪 / 湿 / 积水记录。
   * 永远 200：上游关着 / 连不上时 real 是 null（realUnavailable），角色还没传到云端时 pending。
   * city：家长手动选的城市；不传 = 按访问者的网络定位。
   */
  getWeatherWorld(characterId: string, city?: string | null, timeoutMs = 12_000): Promise<WeatherWorldStateDto> {
    const qs = city ? `?city=${encodeURIComponent(city)}` : '';
    return this.request('GET', `saves/${encodeURIComponent(characterId)}/weather-world${qs}`, undefined, false, timeoutMs);
  }

  /** 向天气仙女祈愿（同一个 commandId 重试不会重复扣次数） */
  wishWeather(characterId: string, body: WeatherWishRequest): Promise<WeatherWorldStateDto> {
    return this.request('POST', `saves/${encodeURIComponent(characterId)}/weather-world/wish`, body);
  }

  /** 提前结束魔法天气 */
  endWeatherWish(characterId: string, commandId: string): Promise<WeatherWorldStateDto> {
    const body: WeatherWishEndRequest = { commandId };
    return this.request('POST', `saves/${encodeURIComponent(characterId)}/weather-world/wish/end`, body);
  }

  /** 报一份环境检查点；服务端只收比它记的新的 */
  saveWeatherEnvironment(characterId: string, body: WeatherEnvironmentRequest): Promise<WeatherEnvironmentResult> {
    return this.request('PUT', `saves/${encodeURIComponent(characterId)}/weather-world/environment`, body);
  }

  /** 某位居民的聊天记录（内容在上游，游戏这边不存） */
  getPhoneChatHistory(characterId: string, npcId: string, timeoutMs = 12_000): Promise<PhoneChatHistoryDto> {
    return this.request('GET', `saves/${encodeURIComponent(characterId)}/phone/chat/${encodeURIComponent(npcId)}`, undefined, false, timeoutMs);
  }

  /**
   * 给居民发一条消息并读回流式回答：SSE 事件原样交给 onEvent（meta / delta / done / error）。
   * 连接阶段最多等 20 秒；之后不设超时（回答可能很久），要停就 abort。
   */
  async streamPhoneChat(
    characterId: string,
    npcId: string,
    text: string,
    onEvent: (event: string, data: Record<string, unknown>) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    signal?.addEventListener('abort', onAbort);
    let connectTimedOut = false;
    const connectTimer = setTimeout(() => { connectTimedOut = true; controller.abort(); }, 20_000);
    let response: Response;
    try {
      response = await this.fetchImpl(new URL(`saves/${encodeURIComponent(characterId)}/phone/chat/${encodeURIComponent(npcId)}`, this.root).href, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { [CSRF_HEADER]: CSRF_VALUE, 'content-type': 'application/json', accept: 'text/event-stream' },
        body: JSON.stringify({ text }),
        signal: controller.signal,
        cache: 'no-store',
      });
    } catch {
      signal?.removeEventListener('abort', onAbort);
      if (connectTimedOut && !signal?.aborted) reportApiTimeout('phone');
      throw signal?.aborted ? new DOMException('Aborted', 'AbortError') : new NetworkError();
    }
    // 连接阶段结束就不计时了；之后的 abort 要一直传到读流结束，否则「停止」按不下去
    clearTimeout(connectTimer);
    try {
      if (!response.ok) {
        const traceId = normalizeTraceIdValue(response.headers.get('x-b3-traceid'));
        if (response.status >= 500) reportApiStatus(response.status, traceId, 'phone');
        const body = await response.text().catch(() => '');
        let parsed: ApiErrorBody | undefined;
        try {
          parsed = JSON.parse(body) as ApiErrorBody;
        } catch {
          parsed = undefined;
        }
        const code = parsed?.error?.code ?? 'TEMPORARY_UNAVAILABLE';
        const message = parsed?.error?.message ?? `服务器返回了 ${response.status}`;
        recordClientErrorLog({ kind: 'api', group: 'phone', status: response.status, code, traceId, message });
        throw new ApiError(code, response.status, message, parsed?.error?.details, traceId);
      }
      const reader = response.body?.getReader();
      if (!reader) throw new NetworkError('服务器没有返回回答');
      const decoder = new TextDecoder();
      let buf = '';
      const handle = (block: string): void => {
        const event = /^event:(.*)$/m.exec(block)?.[1]?.trim();
        const dataLine = /^data:(.*)$/m.exec(block)?.[1];
        if (!event || dataLine === undefined) return;
        try {
          onEvent(event, JSON.parse(dataLine) as Record<string, unknown>);
        } catch {
          /* 解析不了的事件直接忽略，不影响后面的回答 */
        }
      };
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
      buf += decoder.decode();
      if (buf.trim()) handle(buf);
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /** 居民回复的朗读地址（微软在线语音；连不上时由 PhoneSpeech 退回设备语音） */
  ttsUrl(npcId: string, text: string): string {
    const qs = new URLSearchParams({ npc: npcId, text });
    return new URL(`tts?${qs.toString()}`, this.root).href;
  }

  photoUrl(characterId: string, sha256: string): string {
    if (!/^[a-f0-9]{64}$/.test(sha256)) throw new ApiError('VALIDATION_FAILED', 400, '照片引用格式不正确。');
    return new URL(`characters/${encodeURIComponent(characterId)}/photos/${sha256}`, this.root).href;
  }

  /** 上传一张照片的 PNG（按内容哈希去重：同一张图传多少次都只存一份） */
  async putPhoto(characterId: string, sha256: string, blob: Blob): Promise<PhotoUploadResult> {
    const url = this.photoUrl(characterId, sha256);
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, this.largeTimeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { [CSRF_HEADER]: CSRF_VALUE, 'content-type': 'image/png', ...this.playHeaders?.(characterId) },
        cache: 'no-store',
        body: blob,
        signal: controller.signal,
      });
    } catch (err) {
      if (timedOut) reportApiTimeout('photo', err);
      throw new NetworkError();
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) {
      const traceId = normalizeTraceIdValue(response.headers.get('x-b3-traceid'));
      if (response.status >= 500) reportApiStatus(response.status, traceId, 'photo');
      const text = await response.text().catch(() => '');
      let parsed: ApiErrorBody | undefined;
      try {
        parsed = JSON.parse(text) as ApiErrorBody;
      } catch {
        parsed = undefined;
      }
      const code = parsed?.error?.code ?? 'TEMPORARY_UNAVAILABLE';
      const message = parsed?.error?.message ?? `服务器返回了 ${response.status}`;
      recordClientErrorLog({ kind: 'api', group: 'photo', status: response.status, code, traceId, message });
      throw new ApiError(code, response.status, message, parsed?.error?.details, traceId);
    }
    return (await response.json()) as PhotoUploadResult;
  }

  async getPhoto(characterId: string, sha256: string): Promise<Blob> {
    const url = this.photoUrl(characterId, sha256);
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, this.largeTimeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        headers: { [CSRF_HEADER]: CSRF_VALUE, ...this.playHeaders?.(characterId) },
        credentials: 'same-origin',
        signal: controller.signal,
        cache: 'no-store',
      });
    } catch (err) {
      if (timedOut) reportApiTimeout('photo', err);
      throw new NetworkError();
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) {
      const traceId = normalizeTraceIdValue(response.headers.get('x-b3-traceid'));
      if (response.status >= 500) reportApiStatus(response.status, traceId, 'photo');
      recordClientErrorLog({ kind: 'api', group: 'photo', status: response.status, code: 'NOT_FOUND', traceId, message: '照片图片取不回来' });
      throw new ApiError('NOT_FOUND', response.status, '照片图片取不回来', undefined, traceId);
    }
    return response.blob();
  }
}
