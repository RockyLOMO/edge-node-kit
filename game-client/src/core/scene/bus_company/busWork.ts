import { worldClock } from '../clock/worldClock';
/**
 * 48 号 §7：公交工作岗位的会话状态（售票员 / 司机）。公交公司室内和小镇司机运行时共用这一份纯状态。
 *
 * - 只记「现在是什么岗位、手上是哪一张服务端任务」：任务由服务端签发、工资和对错全部由服务端判定，
 *   这里不碰 DOM、存档、网络，也不记任何资产——顾客的钱从不经过玩家钱包；
 * - 一个角色同时只有一张没交回的任务：当售票员时接不了司机任务（服务端同样只允许一张）；
 * - 制服由状态派生（busUniformFor）：岗位开始穿上、结束自动换回，从不写进存档里的穿搭；
 * - clerkDone 只是这一班的进度显示（「每班 3 单」由服务端把关），换班从 0 重新数。
 */
import { BUS_CLERK_TASKS, BUS_CLERK_TASKS_PER_SHIFT, type BusClerkTaskDef } from '../../../../../shared/bus_company/bus';
import type { BusClerkOrderDto, BusProductIdDto, BusRouteIdDto, BusWorkTaskDto } from '../../../../../shared/protocol';
import { isShopOpenAt } from '../../../../../shared/clock/worldSchedule';
import { BUS_FLEET_SEEDS, type BusId } from './busContracts';

export type BusWorkRole = 'none' | 'clerk' | 'driver';

export interface BusClerkTaskState {
  readonly taskId: string;
  /** C01–C05 */
  readonly taskKey: string;
  /** 顾客的订单：想买什么、递来多少钱、应收多少。找零多少由玩家算，这里不存答案 */
  readonly order: BusClerkOrderDto;
}

export interface BusDriverTaskState {
  readonly taskId: string;
  readonly routeId: BusRouteIdDto;
  readonly wage: number;
  /** 跑这一圈的车；接单时服务端没指定就是 null，由司机运行时 bindDriverBus 绑定 */
  readonly busId: string | null;
}

export interface BusWorkState {
  readonly role: BusWorkRole;
  readonly clerkTask: BusClerkTaskState | null;
  /** 这一班已经交回的售票单数（0..3，只用于显示进度） */
  readonly clerkDone: number;
  readonly driverTask: BusDriverTaskState | null;
}

const IDLE: BusWorkState = Object.freeze({ role: 'none', clerkTask: null, clerkDone: 0, driverTask: null });

class BusWorkStore {
  private state: BusWorkState = IDLE;
  /** clerkDone 属于哪一班（日期#am/pm）；换了班从 0 重新数 */
  private clerkShift = '';
  private readonly listeners = new Set<() => void>();

  get(): BusWorkState {
    return this.state;
  }

  /** 状态变化时通知；返回取消函数 */
  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private set(next: BusWorkState): void {
    this.state = Object.freeze(next);
    for (const fn of [...this.listeners]) fn();
  }

  /** 当售票员：穿上售票员制服，手上是服务端签发的那张任务。shiftKey 是这单属于哪一班（busClerkShiftKey） */
  startClerk(task: BusWorkTaskDto, shiftKey?: string): boolean {
    if (task.job !== 'clerk' || !task.order) return false;
    const sameShift = Boolean(this.clerkShift) && (shiftKey === undefined || shiftKey === this.clerkShift);
    if (!sameShift) this.clerkShift = shiftKey ?? '';
    this.set({
      role: 'clerk',
      clerkTask: { taskId: task.taskId, taskKey: task.taskKey, order: { productId: task.order.productId, tender: task.order.tender, price: task.order.price } },
      clerkDone: sameShift ? this.state.clerkDone : 0,
      driverTask: null,
    });
    return true;
  }

  /** 一单售票交回成功（服务端已发工资）：进度 +1，手上不再有任务，岗位不变 */
  completeClerkOrder(): void {
    if (this.state.role !== 'clerk') return;
    this.set({
      ...this.state,
      clerkTask: null,
      clerkDone: Math.min(BUS_CLERK_TASKS_PER_SHIFT, this.state.clerkDone + 1),
    });
  }

  /** 任务作废或过期：手上不再有任务，岗位不变（可以再接下一单或下班） */
  clearClerkTask(): void {
    if (this.state.role !== 'clerk' || !this.state.clerkTask) return;
    this.set({ ...this.state, clerkTask: null });
  }

  /** 下班：换回自己的穿搭。这一班的进度留着，同一班再入职接着数 */
  endClerk(): void {
    if (this.state.role !== 'clerk') return;
    this.set({ ...this.state, role: 'none', clerkTask: null });
  }

  /** 当司机：穿上司机制服，手上是服务端签发的那一圈任务 */
  startDriver(task: BusWorkTaskDto): boolean {
    if (task.job !== 'driver' || !task.routeId) return false;
    this.set({
      role: 'driver',
      clerkTask: null,
      clerkDone: this.state.clerkDone,
      driverTask: { taskId: task.taskId, routeId: task.routeId, wage: task.wage, busId: task.busId ?? null },
    });
    return true;
  }

  /** 司机运行时把任务绑到一辆真实的车上 */
  bindDriverBus(busId: string): void {
    const task = this.state.driverTask;
    if (this.state.role !== 'driver' || !task || task.busId === busId) return;
    this.set({ ...this.state, driverTask: { ...task, busId } });
  }

  /** 这一圈跑完交回（服务端已发工资），或任务作废：换回自己的穿搭 */
  endDriver(): void {
    if (this.state.role !== 'driver') return;
    this.set({ ...this.state, role: 'none', driverTask: null });
  }

  /** 换角色、退出登录时清空 */
  reset(): void {
    this.clerkShift = '';
    if (this.state === IDLE) return;
    this.set(IDLE);
  }
}

/** 全局唯一的一份（同一时刻只有一个角色在玩） */
export const busWork = new BusWorkStore();

export type BusWorkUniform = 'bus_clerk' | 'bus_driver';

/** 岗位对应的制服；不在岗时返回 undefined（人物节点照常画存档里的穿搭） */
export function busUniformFor(state: BusWorkState): BusWorkUniform | undefined {
  if (state.role === 'clerk') return 'bus_clerk';
  if (state.role === 'driver') return 'bus_driver';
  return undefined;
}

/** 一张售票任务在目录里的定义（C01–C05）；不认识的 taskKey 返回 null */
export function clerkTaskDefOf(taskKey: string): BusClerkTaskDef | null {
  return BUS_CLERK_TASKS.find((t) => t.id === taskKey) ?? null;
}

/**
 * 一单售票应找多少：tender − price，并和 BUS_CLERK_TASKS 交叉核对。
 * 目录里没有这样的订单（递来的钱、应收、商品对不上任何一单）时返回 null——这样的订单不该交给玩家去做。
 * 界面只用它判断服务端的拒绝是不是「找错了」，绝不把它显示给玩家。
 */
export function clerkChangeOf(order: { readonly productId: BusProductIdDto | null; readonly tender: number; readonly price: number }): number | null {
  const def = BUS_CLERK_TASKS.find((t) => t.productId === order.productId && t.tender === order.tender && t.price === order.price);
  return def ? def.change : null;
}

/** 现在能不能新接一个司机班次：公交公司在营业，而且还没到末班接单截止（21:45） */
export function busDriverSignUpOpen(minuteOfDay: number): boolean {
  return isShopOpenAt('bus_company', minuteOfDay, worldClock.settings.hours) && minuteOfDay < worldClock.settings.driver.cutoff;
}

export interface BusFleetDisplay {
  readonly busId: BusId;
  readonly routeId: BusDriverTaskState['routeId'];
  /** 按营业表推算：营业时段里、过了自己的发车时刻 = 在路上；其余在车库 */
  readonly onRoad: boolean;
}

/**
 * 调度板上 4 辆车的状态。室内只知道营业表，不知道车实际开到哪（车辆位置在小镇运行时里），
 * 所以这里只按服务时段给「在路上 / 在车库」，不假装是实时位置。
 */
export function busFleetDisplay(minuteOfDay: number): readonly BusFleetDisplay[] {
  const open = isShopOpenAt('bus_company', minuteOfDay, worldClock.settings.hours);
  return BUS_FLEET_SEEDS.map((b) => ({ busId: b.id, routeId: b.route, onRoad: open && minuteOfDay >= b.departMinute }));
}
