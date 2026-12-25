/**
 * 59 号方案（补充 3）：双时钟严格分离。
 *
 * - VisibleScopeClock：儿童友好可见累计时间，页面隐藏/锁屏时自动冻结，恢复后不产生重复触发；
 *   用于银行 2200ms 叫号、35000ms 过号、公交 500ms 离场缓冲等交互计时（QueueManager 的叫号 / 过号截止都约在它上面）。
 * - ServerWallClock：真实服务端时间和工单有效期使用单调校准；营业与班次查询使用世界时间。
 */
import {
  formatMinuteOfDay,
  isHoursOpenAt,
  venueMinuteOfDay,
} from '../../../../shared/clock/worldSchedule';
import { worldClock } from '../scene/clock/worldClock';
import type { CoreVenueId, VenueOperatingHours } from './contracts';

export interface ScheduledTimerHandle {
  readonly id: number;
  readonly dueAtMs: number;
  cancel(): void;
  isFired(): boolean;
  isCancelled(): boolean;
}

interface InternalTimer {
  readonly id: number;
  readonly dueAtMs: number;
  readonly cb: () => void;
  fired: boolean;
  cancelled: boolean;
}

/**
 * 常用儿童交互可见计时常量（ms）：银行取号后 2.2 秒叫号、叫号后 35 秒没去柜台算过号；公交前一位顾客离场 0.5 秒后再接待下一位；
 * 超市入职后老板菜单重开的那一下（59 号 M5， MARKET_WORK_TIMING 引用的就是这一条）
 */
export const VISIBLE_TIMING_PRESETS = {
  BANK_CALL_DELAY_MS: 2200,
  BANK_MISS_TIMEOUT_MS: 35000,
  BUS_DEPARTURE_BUFFER_MS: 500,
  MARKET_HIRE_MENU_REOPEN_MS: 120,
} as const;

export function venueOperatingHours(venue: CoreVenueId): VenueOperatingHours {
  const hours = worldClock.settings.hours[venue];
  return venue === 'bus_company'
    ? { ...hours, shiftCutoffMinute: worldClock.settings.driver.cutoff, shiftCutoffRoleIds: ['driver'] }
    : hours;
}

export function venueHoursLabel(venue: CoreVenueId): string {
  const hours = worldClock.settings.hours[venue];
  return `${formatMinuteOfDay(hours.openMinute)}–${formatMinuteOfDay(hours.closeMinute)}`;
}

export class VisibleScopeClock {
  private visible = true;
  private accumulatedMs = 0;
  private nextTimerId = 1;
  private readonly timers: InternalTimer[] = [];

  constructor(initialVisible = true) {
    this.visible = initialVisible;
  }

  isVisible(): boolean {
    return this.visible;
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
  }

  elapsedMs(): number {
    return this.accumulatedMs;
  }

  /**
   * 推进可见累计时间。
   * 当页面隐藏/锁屏（visible === false）或 dtMs <= 0 时，累计时间冻结且不触发任何定时回调。
   * 已触发的回调会被标记为 fired 并移除，恢复可见后绝不会重复触发。
   * 回调里再约的定时器从推进之后的时刻算起（一次大步跳变里叫号之后，过号窗口从叫号那一刻重新开始，不会当场过号）。
   */
  advanceVisible(dtMs: number): number {
    if (!this.visible || !Number.isFinite(dtMs) || dtMs <= 0) {
      return this.accumulatedMs;
    }

    this.accumulatedMs += dtMs;

    const due: InternalTimer[] = [];
    for (const timer of this.timers) {
      if (!timer.cancelled && !timer.fired && timer.dueAtMs <= this.accumulatedMs) {
        timer.fired = true;
        due.push(timer);
      }
    }

    // 清理已触发或已取消的定时器，避免内存堆积与重复触发
    if (due.length > 0) {
      for (let i = this.timers.length - 1; i >= 0; i -= 1) {
        if (this.timers[i].fired || this.timers[i].cancelled) {
          this.timers.splice(i, 1);
        }
      }
      due.sort((a, b) => a.dueAtMs - b.dueAtMs || a.id - b.id);
      for (const timer of due) {
        if (!timer.cancelled) {
          timer.cb();
        }
      }
    }

    return this.accumulatedMs;
  }

  /**
   * 预约在可见时间再推进 delayMs 后执行一次 cb。
   */
  scheduleAfter(delayMs: number, cb: () => void): ScheduledTimerHandle {
    const safeDelay = Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0;
    const timer: InternalTimer = {
      id: this.nextTimerId++,
      dueAtMs: this.accumulatedMs + safeDelay,
      cb,
      fired: false,
      cancelled: false,
    };

    if (safeDelay === 0 && this.visible) {
      timer.fired = true;
      cb();
    } else {
      this.timers.push(timer);
    }

    return {
      id: timer.id,
      dueAtMs: timer.dueAtMs,
      cancel: () => {
        timer.cancelled = true;
      },
      isFired: () => timer.fired,
      isCancelled: () => timer.cancelled,
    };
  }

  pendingCount(): number {
    return this.timers.filter((t) => !t.cancelled && !t.fired).length;
  }

  clearAll(): void {
    for (const timer of this.timers) {
      timer.cancelled = true;
    }
    this.timers.length = 0;
  }
}

/** 一次服务端时间校准的结果 */
export interface ServerTimeSyncResult {
  readonly accepted: boolean;
  /** 不收的原因：not_finite = 不是有限数；stale = 比上一次收下的服务端时刻还早（乱序 / 迟到的响应） */
  readonly reason?: 'not_finite' | 'stale';
  readonly serverNowMs: number;
}

export class ServerWallClock {
  private serverNowMs: number;
  /** 上一次收下的服务端样本：单调守卫的基准（本地按帧推进不改动它） */
  private lastServerSampleMs: number;

  /**
   * @param initialServerMs 服务端权威时间戳（ms）。小镇时区固定为 Asia/Shanghai，当日分钟数由 shared/clock/worldSchedule.ts 投影，
   *   不需要时区偏移参数（旧版那个从未参与计算的参数已删除）。
   */
  constructor(initialServerMs: number, private readonly worldNow?: () => number) {
    if (!Number.isFinite(initialServerMs)) throw new Error('ServerWallClock needs a finite initial server timestamp');
    this.serverNowMs = initialServerMs;
    this.lastServerSampleMs = initialServerMs;
  }

  nowMs(): number {
    // 对外时刻一律整数毫秒：按帧推进的 dtMs（performance 时间戳之差）带亚毫秒小数，直接落到存档字段会让
    // learning.recent[].at 之类的整数校验失败（422 INVALID_SAVE）；内部保留小数累计，避免逐帧取整造成漂移
    return Math.floor(this.serverNowMs);
  }

  /**
   * 用服务端时刻校准（单调守卫）：只收不早于上一次服务端样本的时刻。
   * 比本地按帧推进的估计值小是正常的（估计跑快了），照收——这是纠偏；比上一次样本还早的是迟到 / 乱序的响应，不收，
   * 服务端时钟绝不倒退。返回是否收下，调用方据此决定要不要刷新依赖时间的界面。
   */
  syncServerTime(serverMs: number): ServerTimeSyncResult {
    if (!Number.isFinite(serverMs)) return { accepted: false, reason: 'not_finite', serverNowMs: this.serverNowMs };
    if (serverMs < this.lastServerSampleMs) return { accepted: false, reason: 'stale', serverNowMs: this.serverNowMs };
    this.serverNowMs = serverMs;
    this.lastServerSampleMs = serverMs;
    return { accepted: true, serverNowMs: this.serverNowMs };
  }

  /** 场景收到进店登记 / 经济投影的答复时调用：答复里的 serverTimeMs 就是服务端此刻 */
  syncFromVisit(visit: { readonly serverTimeMs: number }): ServerTimeSyncResult {
    return this.syncServerTime(visit.serverTimeMs);
  }

  /** 本地按帧推进（两次校准之间用）；不改变单调守卫的基准 */
  advanceWallMs(dtMs: number): number {
    if (Number.isFinite(dtMs) && dtMs > 0) {
      this.serverNowMs += dtMs;
    }
    return this.serverNowMs;
  }

  /** 返回当前小镇墙钟的当日分钟数 [0, 1440) */
  minuteOfDay(): number {
    return venueMinuteOfDay(this.worldNow?.() ?? this.serverNowMs);
  }

  /** 判定场所当前是否已打烊（未开门或已过闭店时间）；规则是 shared 的 [open, close) */
  isShopClosed(hours: VenueOperatingHours): boolean {
    return !isHoursOpenAt(hours, this.minuteOfDay());
  }

  /**
   * 判定某个岗位是否已过了班次截止时间（例如公交司机 21:45）。
   * 不带岗位 = 问「这家店的班次截止过了吗」；带了岗位则只约束 hours.shiftCutoffRoleIds 里的岗位（售票不受司机截止限制）；
   * 没有班次截止的场所按打烊算。
   */
  isPastShiftCutoff(hours: VenueOperatingHours, roleId?: string): boolean {
    if (hours.shiftCutoffMinute === undefined) {
      return this.isShopClosed(hours);
    }
    if (roleId !== undefined && hours.shiftCutoffRoleIds !== undefined && !hours.shiftCutoffRoleIds.includes(roleId)) {
      return this.isShopClosed(hours);
    }
    const minute = this.minuteOfDay();
    return minute < hours.openMinute || minute >= hours.shiftCutoffMinute;
  }

  /** 判定服务端工单是否已过期（时刻已到 = 过期） */
  isTaskExpired(expiresAtServerMs?: number): boolean {
    if (expiresAtServerMs === undefined || !Number.isFinite(expiresAtServerMs)) {
      return false;
    }
    return this.serverNowMs >= expiresAtServerMs;
  }
}
