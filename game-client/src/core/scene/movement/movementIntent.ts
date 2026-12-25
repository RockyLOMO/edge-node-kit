/**
 * 49 号 §3–4：地面移动意图——双击识别、移动风格、体力。纯逻辑，零 DOM 依赖。
 *
 * - GroundTapRecognizer：五张地图的地面入口共用同一个「双击」判定（同一地图、同一类指针、间隔与逻辑像素距离）；
 *   拖拽 / 多指 / 滚轮 / 镜头移动 / 点到人物物件菜单，都由场景调 clear()。
 * - MoveSession：一个角色会话一份（跨场景保留，换角色 / 重新登录重置）：移动风格、体力、耗尽锁。
 *   体力只在真的跑出位移时扣；恢复按单调时钟惰性结算（谁读谁结算，重复读不重复加），所以坐着、乘车、
 *   页面藏起来的时候都在恢复，也不会把没走路的时间补扣成跑步。
 * - runWanted / forceRunBrakeAt：走 ⇄ 跑的迟滞规则，PlayerWalker 每帧拿剩余路径长度来问。
 */
import { JOG_DISTANCE_THRESHOLD } from '../navigation/spatialAnchors';

export type MoveStyle = 'normal' | 'skip';
/** auto = 按剩余路径自动走 / 跑；forceRun = 双击要求跑；walkOnly = 双击时体力不够，这一程只走 */
export type MoveIntent = 'auto' | 'forceRun' | 'walkOnly';
export type Clock = () => number;

/** 双击：两次有效空地点按的间隔上限（毫秒）与视口逻辑像素距离上限（触摸与鼠标统一） */
export const DOUBLE_TAP_MS = 460;
export const DOUBLE_TAP_PX = 24;

/** 已经在跑时剩余路径降到它以下改走；双击强跑的减速阈值不超过它 */
export const RUN_END_AT = 80;
export const FORCE_RUN_BRAKE_MIN = 12;
export const FORCE_RUN_BRAKE_RATIO = 0.25;
/** 步行途中走 → 跑 / 跑 → 走的速度渐变时长（毫秒）；起步和到达不渐变 */
export const RAMP_UP_MS = 180;
export const RAMP_DOWN_MS = 120;

export const STAMINA_MAX = 100;
/** 实际跑动时每秒扣的体力 */
export const STAMINA_DRAIN_PER_S = 10;
/** 最后一次跑动结束后多久开始恢复（毫秒） */
export const STAMINA_COOLDOWN_MS = 3000;
export const STAMINA_RECOVER_PER_S = 12.5;
/** 体力见底后要恢复到这么多才解锁跑步 */
export const STAMINA_UNLOCK = 40;

const monotonicNow: Clock = () =>
  typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();

/** 双击强跑的减速阈值：剩余路径降到它以下就改走，短距离不会冲过目标 */
export function forceRunBrakeAt(initialLength: number): number {
  return Math.min(RUN_END_AT, Math.max(FORCE_RUN_BRAKE_MIN, initialLength * FORCE_RUN_BRAKE_RATIO));
}

/** 这一步想不想跑（体力够不够由调用方另问）：auto 有迟滞，forceRun 只看自己的减速阈值 */
export function runWanted(
  intent: MoveIntent,
  remaining: number,
  running: boolean,
  brakeAt: number,
  jogThreshold = JOG_DISTANCE_THRESHOLD,
): boolean {
  if (intent === 'walkOnly') return false;
  if (intent === 'forceRun') return remaining > brakeAt;
  return running ? remaining > RUN_END_AT : remaining > jogThreshold;
}

export interface GroundTap {
  /** 视口逻辑像素 */
  readonly x: number;
  readonly y: number;
  /** 单调时钟（毫秒） */
  readonly at: number;
  /** 当前地图 id：换图后第一击不算 */
  readonly map: string;
  /** 指针类别（mouse / touch / pen）：换了一种输入不算 */
  readonly pointer: string;
}

export class GroundTapRecognizer {
  private candidate: GroundTap | null = null;

  /** 一次有效空地点按：返回它是单击（开始一次新的候选）还是双击 */
  tap(tap: GroundTap): 'single' | 'double' {
    const first = this.candidate;
    this.candidate = tap;
    if (!first || first.map !== tap.map || first.pointer !== tap.pointer || !Number.isFinite(tap.at)) return 'single';
    const gap = tap.at - first.at;
    if (gap < 0 || gap > DOUBLE_TAP_MS) return 'single';
    if (Math.hypot(tap.x - first.x, tap.y - first.y) > DOUBLE_TAP_PX) return 'single';
    // 第三下重新从单击算起，不会连成一串双击
    this.candidate = null;
    return 'double';
  }

  /** 任何让「下一击可能是双击」不成立的事：拖拽、多指、滚轮、镜头移动、pointercancel、换场景、点到别的对象 */
  clear(): void {
    this.candidate = null;
  }
}

/** 体力小条要显示的状态 */
export type StaminaTone = 'run' | 'low' | 'empty' | 'ok';

export class MoveSession {
  /** 移动风格：normal 远跑近走；skip 一直蹦跳（步行速度、不耗体力） */
  style: MoveStyle = 'normal';
  private value = STAMINA_MAX;
  private locked = false;
  private running = false;
  private syncAt: number | null = null;
  private runEndAt: number | null = null;
  private readonly clock: Clock;

  constructor(clock: Clock = monotonicNow) {
    this.clock = clock;
  }

  now(): number {
    return this.clock();
  }

  /** 换角色 / 重新登录：风格和体力都回到初始 */
  reset(): void {
    this.style = 'normal';
    this.value = STAMINA_MAX;
    this.locked = false;
    this.running = false;
    this.syncAt = null;
    this.runEndAt = null;
  }

  get exhausted(): boolean {
    return this.locked;
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** 当前体力 0..100（精确值，先结算到 now） */
  stamina(now: number): number {
    this.settle(now);
    return this.value;
  }

  canRun(now: number): boolean {
    this.settle(now);
    return !this.locked && this.value > 0;
  }

  /** 开始跑；体力不允许时不开始 */
  beginRun(now: number): boolean {
    this.settle(now);
    this.syncAt = now;
    if (this.locked || this.value <= 0) {
      this.running = false;
      return false;
    }
    this.running = true;
    return true;
  }

  /** 不跑了（降走、到达、取消、被打断）：冷却从这一刻算 */
  endRun(now: number): void {
    if (!this.running) return;
    this.running = false;
    this.runEndAt = now;
    this.syncAt = now;
  }

  /** 这一帧真的跑动了 seconds 秒：按时间扣，扣到 0 就上耗尽锁。返回还能不能继续跑 */
  drain(seconds: number, now: number): boolean {
    this.syncAt = now;
    if (seconds > 0) this.value = Math.max(0, this.value - STAMINA_DRAIN_PER_S * seconds);
    // 扣到最后一点时浮点误差会剩个 1e-15：这点体力不算数，见底就是 0
    if (this.value < 1e-9) this.value = 0;
    if (this.value <= 0) this.locked = true;
    return !this.locked;
  }

  /** 小条的显示状态：整数显示值、要不要显示、色调 */
  view(now: number): { value: number; shown: boolean; tone: StaminaTone; exhausted: boolean } {
    this.settle(now);
    const value = Math.round(this.value);
    const exhausted = this.locked;
    const tone: StaminaTone = exhausted ? 'empty' : value <= 20 ? 'low' : this.running ? 'run' : 'ok';
    return { value, shown: this.running || value < STAMINA_MAX, tone, exhausted };
  }

  /** 把到 now 为止的恢复结算进来。只在没跑步时加：跑步的扣除全在 drain 里，按真实位移算 */
  private settle(now: number): void {
    const at = this.syncAt;
    if (at === null || !Number.isFinite(now) || now < at) {
      // 第一次读，或者时钟往回走（换了几种时钟来源）：从这里重新计时，不让恢复时间凭空变长
      if (at !== null && this.runEndAt !== null) this.runEndAt = now - Math.max(0, at - this.runEndAt);
      this.syncAt = now;
      return;
    }
    if (this.running) {
      this.syncAt = now;
      return;
    }
    const from = Math.max(at, this.runEndAt === null ? at : this.runEndAt + STAMINA_COOLDOWN_MS);
    const idle = now - from;
    if (idle > 0 && this.value < STAMINA_MAX) {
      this.value = Math.min(STAMINA_MAX, this.value + (STAMINA_RECOVER_PER_S * idle) / 1000);
      if (this.locked && this.value >= STAMINA_UNLOCK) this.locked = false;
    }
    this.syncAt = now;
  }
}

/** 全局唯一的一份（style 与体力跨场景保留；Game 在换角色 / 关闭角色时 reset） */
export const moveSession = new MoveSession();
