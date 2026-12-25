/**
 * 统一角色级手机未读与提醒状态库（PhoneNotificationStore，Doc 38 §6.4 / T21）。
 *
 * 解决 Doc 37 遗留分叉（shell 另存 hudPhoneUnreadCount、roomEditor 只读 isStarPhoneRinging）：
 * - HUD 手机图标与小屋内实体电话订阅同一份角色级状态；
 * - 未读 > 0 时两处同步播放完全相同的轻柔摇动/角标，已读归零立刻双处停止；
 * - 硬件震动仅在同一角色出现更大 latestSeq 新消息时触发一次（尊重 motion/sound/设备能力）；
 * - 切换角色自动清空，绝不跨角色串未读。
 */

export interface PhoneNotificationState {
  readonly characterId: string | null;
  readonly unreadTotal: number;
  readonly latestSeq: number;
  readonly welcomeUnread: boolean;
}

type Listener = (st: PhoneNotificationState) => void;

class PhoneNotificationStore {
  private state: PhoneNotificationState = {
    characterId: null,
    unreadTotal: 0,
    latestSeq: 0,
    welcomeUnread: false,
  };
  private lastVibratedSeqByChar = new Map<string, number>();
  private readonly listeners = new Set<Listener>();

  get current(): PhoneNotificationState {
    return this.state;
  }

  effectiveUnreadCount(): number {
    if (this.state.unreadTotal > 0) return this.state.unreadTotal;
    return this.state.welcomeUnread ? 1 : 0;
  }

  isRinging(): boolean {
    return this.effectiveUnreadCount() > 0;
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** 切换角色或注销时清空旧状态，防止跨角色串未读 */
  setActiveCharacter(characterId: string | null, welcomeUnread = false): void {
    if (this.state.characterId === characterId && this.state.welcomeUnread === welcomeUnread) return;
    this.state = {
      characterId,
      unreadTotal: 0,
      latestSeq: 0,
      welcomeUnread,
    };
    this.emit();
  }

  /** 同步服务端收件箱未读数与最大消息序号；仅当新消息 seq 增长时触发一次硬件震动 */
  updateInbox(
    characterId: string,
    unreadTotal: number,
    latestSeq: number,
    opts?: { welcomeUnread?: boolean; allowVibrate?: boolean },
  ): void {
    if (this.state.characterId && this.state.characterId !== characterId) return;
    const cleanUnread = Math.max(0, Math.floor(unreadTotal));
    const cleanSeq = Math.max(0, Math.floor(latestSeq));
    const prevSeq = this.lastVibratedSeqByChar.get(characterId) ?? 0;

    if (cleanUnread > 0 && cleanSeq > prevSeq) {
      this.lastVibratedSeqByChar.set(characterId, cleanSeq);
      if (opts?.allowVibrate !== false && typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        try {
          navigator.vibrate([45, 35, 45]);
        } catch {
          /* 部分设备/浏览器拒绝震动时静默降级为纯视觉角标 */
        }
      }
    } else if (cleanSeq > prevSeq) {
      this.lastVibratedSeqByChar.set(characterId, cleanSeq);
    }

    const nextWelcome = opts?.welcomeUnread ?? this.state.welcomeUnread;
    if (
      this.state.characterId === characterId &&
      this.state.unreadTotal === cleanUnread &&
      this.state.latestSeq === cleanSeq &&
      this.state.welcomeUnread === nextWelcome
    ) {
      return;
    }

    this.state = {
      characterId,
      unreadTotal: cleanUnread,
      latestSeq: cleanSeq,
      welcomeUnread: nextWelcome,
    };
    this.emit();
  }

  setWelcomeUnread(characterId: string, unread: boolean): void {
    if (this.state.characterId && this.state.characterId !== characterId) return;
    if (this.state.characterId === characterId && this.state.welcomeUnread === unread) return;
    this.state = { ...this.state, characterId, welcomeUnread: unread };
    this.emit();
  }

  private emit(): void {
    for (const fn of [...this.listeners]) fn(this.state);
  }
}

export const phoneNotificationStore = new PhoneNotificationStore();
