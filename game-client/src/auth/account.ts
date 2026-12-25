/** 登录状态仅来自服务器。断网时保留现有页面的会话，冷启动必须联网。 */
import type { DeviceListDto, RevokeDeviceResult, SessionDto, UserDto } from '../../../shared/protocol';
import type { Game } from '../game';
import { ApiClient, ApiError, NetworkError } from './api';

export type AccountStatus =
  /** 启动时正在确认会话 */
  | 'loading'
  /** 没有登录：显示登录 / 注册页 */
  | 'signed-out'
  /** 已登录，服务器可达 */
  | 'online'
  /** 当前在线进入过的会话暂时无法提交 */
  | 'offline'
  /** Cookie 已过期、被清理，或服务器上已找不到会话 */
  | 'expired'
  /** 服务端确认会话已被接管或吊销 */
  | 'revoked';

export type SignInResult = { status: 'ok' } | { status: 'takeover'; takeoverToken: string; otherDeviceLastSeenAt: string | null };

export class AccountManager {
  readonly api: ApiClient;
  status: AccountStatus = 'loading';
  user: UserDto | null = null;
  deviceId: string | null = null;
  remember = false;
  /** 最近一次因为「另一台设备打开了当前角色」而被退回角色选择页的提示 */
  kickedCharacterNotice: string | null = null;
  /** 启动时连不上服务器（登录页要说明原因） */
  serverUnreachable = false;
  signingOut = false;
  private generation = 0;
  private readonly game: Game;
  private readonly listeners = new Set<() => void>();

  constructor(game: Game) {
    this.game = game;
    this.api = new ApiClient(game.base);
    this.api.playHeaders = id => game.play?.id === id ? game.play.headers() : {};
    this.api.orderWrite = (id, send) => {
      const play = game.play;
      if (!play || play.id !== id || !play.online) return Promise.reject(new NetworkError());
      return play.pump.exclusive(() => {
        if (game.play !== play || !play.online) throw new NetworkError();
        return send();
      });
    };
  }

  /** 可以进入游戏（已获得当前页面的有效会话） */
  get ready(): boolean {
    return this.status === 'online' || this.status === 'offline';
  }

  /** 允许和服务器同步 */
  get canSync(): boolean {
    return this.status === 'online';
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private notify(): void {
    for (const fn of [...this.listeners]) fn();
  }

  private endSession(status: 'expired' | 'revoked'): void {
    this.generation += 1;
    this.serverUnreachable = false;
    this.deviceId = null;
    this.remember = false;
    this.status = status;
    this.game.play?.pump.freeze(status);
    if (status === 'revoked') {
      this.user = null;
      if (this.game.hasProfile) this.game.discardProfile();
    }
    this.notify();
  }

  consumeKickedNotice(): string | null {
    const notice = this.kickedCharacterNotice;
    this.kickedCharacterNotice = null;
    return notice;
  }

  async restore(): Promise<void> {
    const token = ++this.generation;
    try {
      const state = await this.api.session();
      if (token !== this.generation) return;
      if (state.session) await this.enter(state.session);
      else if (state.revoked) this.endSession('revoked');
      else { this.status = 'signed-out'; this.notify(); }
    } catch {
      if (token !== this.generation) return;
      this.serverUnreachable = true;
      this.status = 'signed-out';
      this.notify();
    }
  }

  private async enter(session: SessionDto): Promise<void> {
    this.generation++;
    if (this.game.hasProfile && this.user?.id !== session.user.id) this.game.discardProfile();
    this.user = session.user;
    this.deviceId = session.deviceId ?? null;
    this.remember = Boolean(session.remember);
    this.status = 'online';
    this.serverUnreachable = false;
    this.game.play?.pump.reauthorize();
    this.notify();
  }

  async signIn(username: string, password: string, remember: boolean): Promise<SignInResult> {
    const result = await this.api.login({ username, password, remember });
    if (result.status === 'takeover_required') {
      return { status: 'takeover', takeoverToken: result.takeoverToken, otherDeviceLastSeenAt: result.otherDeviceLastSeenAt };
    }
    this.serverUnreachable = false;
    await this.enter(result.session);
    return { status: 'ok' };
  }

  /** 家长确认「切换到这台设备」：顶掉另一台设备的会话 */
  async takeover(takeoverToken: string, remember: boolean): Promise<void> {
    const result = await this.api.takeover({ takeoverToken, remember });
    if (result.status !== 'ok') throw new ApiError('TAKEOVER_INVALID', 409, '接管确认已经过期，请重新登录');
    this.serverUnreachable = false;
    await this.enter(result.session);
  }

  /** 注册是开放的：不需要邀请码 */
  async register(username: string, password: string): Promise<void> {
    const { session } = await this.api.register({ username, password });
    this.serverUnreachable = false;
    await this.enter(session);
  }

  /** 浏览器说自己断网了（offline 事件）：立刻进入离线状态，不等下一次请求失败才发现 */
  noteOffline(): void {
    if (this.status !== 'online') return;
    this.status = 'offline';
    this.serverUnreachable = true;
    this.notify();
  }

  /**
   * 再探一次服务器（登录页在「连不上服务器」时每隔几秒调用一次）。连上了就撤掉「连不上服务器」的标记并通知界面，
   * 登录状态不变；还是连不上返回 false，调用方过一会儿再试。
   */
  async probeServer(): Promise<boolean> {
    try {
      await this.api.session();
    } catch {
      return false;
    }
    if (this.serverUnreachable) {
      this.serverUnreachable = false;
      this.notify();
    }
    return true;
  }

  listDevices(): Promise<DeviceListDto> {
    return this.api.listDevices();
  }

  async revokeDevice(deviceId: string): Promise<RevokeDeviceResult> {
    const res = await this.api.revokeDevice(deviceId);
    if (res.isCurrent) {
      await this.clearLocalSession();
    }
    return res;
  }

  /**
   * 重新确认会话（回到前台、恢复联网、定时保存前）。
   * 返回当前账号的会话是否还有效；被接管的页面失去写入资格，留在当前画面。
   */
  async checkSession(): Promise<boolean> {
    if (!this.ready || this.signingOut) return false;
    const generation = this.generation;
    const activeCharId = this.game.save?.profile.characterId;
    try {
      const state = await this.api.session(activeCharId);
      if (generation !== this.generation || this.signingOut) return false;
      if (!state.session || state.session.user.id !== this.user?.id) {
        this.endSession(state.revoked || state.session ? 'revoked' : 'expired');
        return false;
      }
      this.serverUnreachable = false;
      this.deviceId = state.session.deviceId ?? this.deviceId;
      this.remember = Boolean(state.session.remember);
      if (this.status !== 'online') {
        this.status = 'online';
        this.user = state.session.user;
        this.notify();
      }
      if (state.characterKicked && activeCharId && this.game.save?.profile.characterId === activeCharId) {
        this.game.play?.pump.freeze('revoked');
        return false;
      }
      return true;
    } catch {
      if (generation === this.generation) this.noteOffline();
      return false;
    }
  }

  private async clearLocalSession(): Promise<void> {
    this.generation += 1;
    this.game.discardProfile();
    this.user = null;
    this.deviceId = null;
    this.remember = false;
    this.kickedCharacterNotice = null;
    this.status = 'signed-out';
    this.serverUnreachable = false;
    this.notify();
  }

  /**
   * 退出登录。必须能连上服务器（否则服务器上的会话吊销不掉，共享设备上别人就能直接进来），
   * 连不上时抛 NetworkError，界面提示家长联网后再退出。
   */
  async signOut(): Promise<void> {
    this.signingOut = true;
    this.generation += 1;
    try {
      const play = this.game.play;
      if (play && (!await play.pump.flush() || play.pending)) throw new ApiError('TEMPORARY_UNAVAILABLE', 503, '还有操作未确认，请联网后再退出。');
      await this.api.logout();
    } finally {
      this.signingOut = false;
    }
    await this.clearLocalSession();
  }
}
