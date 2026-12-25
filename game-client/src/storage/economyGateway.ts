import { beginReceipt } from './economyReceipt';
// 专用权威交易与普通意图共用会话发送器。未知结果由原命令号核对。
import type { Game } from '../game';
import type {
  EconomyCommandPayload,
  EconomyCommandResult,
  EconomyProjectionDto,
} from '../../../shared/protocol';
import { ApiError, NetworkError } from '../auth/api';
import { domainEvents, type DomainEventType } from '../core/domainEvents';
import { makeId } from '../core/rng';
import type { LanguageMode } from '../ui/scene/interaction/objectActionMenu';
import { bilingual } from '../ui/education/bilingual';
import { h } from '../ui/dom';
import { candyBtn } from '../ui/feedback';

// 失败分类（结果未知 / 已是终态的拒绝）在内核契约里只有一份：这里再导出，调用方按网关拿（见文件头）
export { isSettledCommandRejection, isUnknownCommandResult, type CommandFailureLike } from '../core/service/contracts';

export const ECONOMY_REQUEST_TIMEOUT_MS = 7500;

export const OFFLINE_BANNER_EN = 'Connect to pay.';
export const OFFLINE_BANNER_ZH = '联网后付款';

export type EconomyGatewayResult =
  | {
      readonly ok: true;
      readonly commandId: string;
      readonly replayed: boolean;
      readonly projection: EconomyProjectionDto;
      readonly detail?: Record<string, unknown>;
    }
  | {
      readonly ok: false;
      readonly commandId: string;
      readonly retryable: boolean;
      readonly offline: boolean;
      readonly code: string;
      /**
       * 服务端拒绝时的 HTTP 状态（ApiError.status）；没有收到服务端答复的（本地挡下 / 断网 / 超时 / 结果未知）不带。
       * 同一个 code 靠它分情形：COMMAND_REJECTED 的 409 是「这笔已是终态」（已结算 / 已领过），400 是「请求内容不对、业务还在」。
       */
      readonly status?: number;
      readonly messageEn: string;
      readonly messageZh: string;
    };

/** 网关的失败结果（与 EconomyGatewayResult 的失败分支同一个类型；busGateway 等按它构造同形的结果） */
export type EconomyGatewayFailure = Extract<EconomyGatewayResult, { ok: false }>;

/** 判断当前会话是否接入了服务端账号体系（真实游玩始终为 true；无账号对象的纯单测为 false） */
export function shouldUseServerEconomy(game: Game): boolean {
  return Boolean(game.account || game.play);
}

/** 判断当前是否具备联网提交权威经济事务的条件 */
export function isEconomyOnline(game: Game): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
  if (!game.account?.canSync) return false;
  return Boolean(game.play?.online);
}

/** 渲染统一的温和离线前置提醒横幅（收银台 / 银行柜台 / 零花钱短信共用，P0 补充项 #2） */
export function renderOfflineEconomyBanner(lang: LanguageMode): HTMLElement {
  return h(
    'div',
    {
      class: 'offline-economy-banner',
      'data-offline-economy-banner': 'true',
      role: 'status',
      'aria-live': 'polite',
    },
    h('span', { class: 'oeb-ico', 'aria-hidden': 'true' }, '📡'),
    bilingual(OFFLINE_BANNER_EN, OFFLINE_BANNER_ZH, lang),
  );
}

/** 渲染带明确 Retry / 重试按钮的弱网错误条（重试时必须复用同一个 commandId） */
export function renderEconomyRetryBar(
  error: Extract<EconomyGatewayResult, { ok: false }>,
  lang: LanguageMode,
  onRetry: () => void,
  disabled = false,
): HTMLElement {
  return h(
    'div',
    {
      class: 'economy-retry-bar',
      'data-economy-error-code': error.code,
      'data-retry-command-id': error.commandId,
      role: 'alert',
    },
    h('div', { class: 'erb-text' }, bilingual(error.messageEn, error.messageZh, lang)),
    error.retryable
      ? candyBtn(bilingual('Retry', '重试', lang), 'pink', onRetry, {
          class: 'btn-sm erb-btn',
          'data-economy-retry': 'true',
          disabled,
        })
      : null,
  );
}

export class EconomyGateway {
  private readonly inFlightChars = new Set<string>();
  isBusy(characterId: string): boolean {
    return this.inFlightChars.has(characterId);
  }

  private emitCommittedDomainEvent(characterId: string, res: EconomyCommandResult): void {
    const ev = res.detail?.domainEvent as { eventId?: string; type?: DomainEventType; [k: string]: unknown } | undefined;
    if (!ev?.eventId || !ev?.type) return;
    domainEvents.publish({
      eventId: ev.eventId,
      actorId: characterId,
      commandId: res.commandId,
      type: ev.type,
      payload: ev,
      revision: res.serverRevision,
      at: Date.now(),
    });
  }

  /**
   * 档位 1（强在线权威确认）：提交权威经济/库存消费命令（支持复用 retryCommandId 保证弱网超时重试 100% 幂等）。
   */
  async submit(
    game: Game,
    command: EconomyCommandPayload,
    opts?: { commandId?: string; timeoutMs?: number; operationId?: string | null },
  ): Promise<EconomyGatewayResult> {
    const characterId = game.s.profile.characterId;
    const commandId = opts?.commandId ?? makeId('cmd');
    // 办的是哪一笔已开始的店铺业务（43 号 §11.5）：重试时沿用同一个编号，幂等键不变
    const operationId = opts?.operationId ?? null;

    if (this.inFlightChars.has(characterId)) {
      return {
        ok: false,
        commandId,
        retryable: true,
        offline: false,
        code: 'IN_FLIGHT',
        messageEn: 'Please wait a moment, finishing the last step…',
        messageZh: '正在处理上一笔确认，请稍等一下哦…',
      };
    }

    const play = game.play;
    if (!play || !isEconomyOnline(game)) {
      return {
        ok: false,
        commandId,
        retryable: true,
        offline: true,
        code: 'OFFLINE',
        messageEn: OFFLINE_BANNER_EN,
        messageZh: OFFLINE_BANNER_ZH,
      };
    }

    // 强在线权威命令发出前，必须先排空该角色所有未落盘的纯位置/装备队列
    const observedClock = game.account.api.observeEconomyCommand?.(command);
    const receipt = beginReceipt(game);
    this.inFlightChars.add(characterId);
    try {
      return await play.transaction(commandId, async (): Promise<EconomyGatewayResult> => {
      if (!receipt.current()) throw new NetworkError();
      const expectedServerRevision = play.version;
      // 2) 带明确超时（默认 7.5s）发送权威命令
      const res: EconomyCommandResult = await game.account.api.postEconomyCommand(
        characterId,
        { commandId, expectedServerRevision, command, operationId, observedClock },
        opts?.timeoutMs ?? ECONOMY_REQUEST_TIMEOUT_MS,
      );

      if (!receipt.current()) throw new NetworkError();
      if (res.commandId !== commandId || !await receipt.apply(res.projection)) throw new NetworkError();
      if (!res.replayed) this.emitCommittedDomainEvent(characterId, res);

      return {
        ok: true,
        commandId: res.commandId,
        replayed: res.replayed,
        projection: res.projection,
        detail: res.detail,
      };
      });
    } catch (e) {
      if (e instanceof NetworkError) {
        return {
          ok: false,
          commandId,
          retryable: true,
          offline: typeof navigator !== 'undefined' && navigator.onLine === false,
          code: 'NETWORK_TIMEOUT',
          messageEn: 'Connection timed out. Tap Retry to safely check your transaction.',
          messageZh: '网络有点慢，未收到服务器确认。点「重试」可安全重试，不会重复扣钱哦。',
        };
      }
      if (e instanceof ApiError) {
        if (e.isAuth || e.code === 'CHARACTER_KICKED') {
          void game.account.checkSession();
        }
        const retryable = e.code === 'VERSION_CONFLICT' || e.code === 'SAVE_CONFLICT' || e.code === 'TEMPORARY_UNAVAILABLE' ||
          e.code === 'CLOCK_CHANGED' || e.code === 'SETTINGS_CHANGED';
        const guidanceEn = typeof e.details?.guidanceEn === 'string' ? e.details.guidanceEn : e.message;
        // 带上服务端拒绝的 HTTP 状态：同一个 code 的 409（已是终态）与 400（内容不对、业务还在）靠它分（isSettledCommandRejection）
        return {
          ok: false,
          commandId,
          retryable,
          offline: false,
          code: e.code,
          status: e.status,
          messageEn: guidanceEn,
          messageZh: e.message,
        };
      }
      return {
        ok: false,
        commandId,
        retryable: true,
        offline: false,
        code: 'UNKNOWN',
        messageEn: 'Could not finish right now. Please try again.',
        messageZh: '刚才没能完成，请重试一次吧。',
      };
    } finally {
      this.inFlightChars.delete(characterId);
    }
  }

  async readProjection(game: Game): Promise<EconomyProjectionDto | null> {
    const play = game.play;
    if (!play || !isEconomyOnline(game)) return null;
    try {
      const projection = await game.account.api.getEconomy(play.id);
      return game.play === play && play.current && projection.serverRevision >= play.version ? projection : null;
    } catch { return null; }
  }

  async refreshProjection(game: Game): Promise<EconomyProjectionDto | null> {
    const play = game.play;
    if (!play || !isEconomyOnline(game)) return null;
    const receipt = beginReceipt(game);
    try {
      return await play.pump.exclusive(async () => {
        const projection = await this.readProjection(game);
        return projection && await receipt.apply(projection) ? projection : null;
      });
    } catch { return null; }
  }
}

export const economyGateway = new EconomyGateway();
