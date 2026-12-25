/**
 * 59 号方案（补充 2）：统一资源申请与回滚链。
 *
 * 固定申请顺序（RESOURCE_ACQUIRE_ORDER）：
 *   participantLease → queueSlot → stationOccupancy → actionLock → inventoryPreview → moneyPreview → previewAppearanceOverride
 * 前四项是占用（人员租约、队列位、工位、动作锁），后三项是预览效果（库存、金钱、外观）——结账前先把商品装进包、
 * 再把钱递出去，外观是服务完成时最后才看得见的变化，所以排在最后。
 *
 * 释放顺序严格逆序：
 *   previewAppearanceOverride → moneyPreview → inventoryPreview → actionLock → stationOccupancy → queueSlot → participantLease
 *
 * 铁律：
 * - 仅在服务端权威 `settled` 回执后调用 `commitSettled(taskId)`，把三类预览效果按申请顺序逐个 `promoted: true` 转正
 *   （钱花了就是花了、东西拿了就是拿了），再逆序释放临时锁与租约；
 * - 任何非结算终态（cancelled / expired / scene_exit / shop_closed / takeover）均调用
 *   `rollbackTaskResources(taskId, reason)`：先逆序还原未结算的预览效果（外观先还原——绝不让居民顶着半成品妆发回小镇——
 *   再退钱、再取出商品），再逆序释放占用；
 * - 每一步都记进操作日志（getLogs），场景 / 测试据此核对顺序；结算后的包再回滚是空操作，不会把已转正的效果撤回。
 */
import type { ManagedResourceKind, ManagedResourceRef } from './contracts';

export type RollbackReason =
  | 'cancelled'
  | 'expired'
  | 'scene_exit'
  | 'shop_closed'
  | 'takeover';

/** 占用类资源（按申请顺序） */
const LOCK_AND_LEASE_KINDS = ['participantLease', 'queueSlot', 'stationOccupancy', 'actionLock'] as const satisfies readonly ManagedResourceKind[];
/** 预览效果类资源（按申请顺序） */
const PREVIEW_KINDS = ['inventoryPreview', 'moneyPreview', 'previewAppearanceOverride'] as const satisfies readonly ManagedResourceKind[];

/** 完整申请顺序：占用在前、预览在后 */
export const RESOURCE_ACQUIRE_ORDER = [...LOCK_AND_LEASE_KINDS, ...PREVIEW_KINDS] as const satisfies readonly ManagedResourceKind[];

export type LockOrLeaseKind = (typeof LOCK_AND_LEASE_KINDS)[number];
export type PreviewKind = (typeof PREVIEW_KINDS)[number];

export interface ManagedResourceEntry {
  readonly ref: ManagedResourceRef;
  released: boolean;
  release: () => void;
}

/**
 * 一项预览效果（库存 / 金钱 / 外观共用的形状）：还没转正前随时可以按原因还原。
 * 场景把自己的临时表现绑在这里：revert 里撤掉 HUD 上的临时钱包数、取出临时放进包里的东西、换回顾客原来的外观。
 */
export interface PreviewEffectEntry {
  readonly ref: ManagedResourceRef;
  readonly ownerId: string;
  /** 这项预览改了什么：外观键、商品 ID、金额描述……由场景自己定义 */
  readonly appliedKeys: readonly string[];
  promoted: boolean;
  reverted: boolean;
  readonly revert: (reason: RollbackReason) => void;
}

/** 美容院这类有临时外观的服务用的那一种预览效果（appliedKeys = 外观键） */
export type PreviewAppearanceOverrideEntry = PreviewEffectEntry;
export type InventoryPreviewEntry = PreviewEffectEntry;
export type MoneyPreviewEntry = PreviewEffectEntry;

export interface TaskResourceBundle {
  readonly taskId: string;
  participantLease?: ManagedResourceEntry;
  queueSlot?: ManagedResourceEntry;
  stationOccupancy?: ManagedResourceEntry;
  actionLock?: ManagedResourceEntry;
  inventoryPreview?: InventoryPreviewEntry;
  moneyPreview?: MoneyPreviewEntry;
  previewAppearanceOverride?: PreviewAppearanceOverrideEntry;
  readonly acquiredOrder: ManagedResourceKind[];
  finalized: boolean;
  finalizedBy?: 'settled' | RollbackReason;
}

export interface ResourceOperationLog {
  readonly taskId: string;
  readonly action: 'promote' | 'revert' | 'release';
  readonly kind: ManagedResourceKind;
  readonly id: string;
  readonly reason: 'settled' | RollbackReason;
}

export class ServiceResourceCoordinator {
  private readonly bundles = new Map<string, TaskResourceBundle>();
  private readonly logs: ResourceOperationLog[] = [];

  createBundle(taskId: string): TaskResourceBundle {
    const existing = this.bundles.get(taskId);
    if (existing && !existing.finalized) {
      return existing;
    }
    const bundle: TaskResourceBundle = {
      taskId,
      acquiredOrder: [],
      finalized: false,
    };
    this.bundles.set(taskId, bundle);
    return bundle;
  }

  getBundle(taskId: string): TaskResourceBundle | undefined {
    return this.bundles.get(taskId);
  }

  /** 还没到终态（没结算、没回滚）的包：切图 / 卸载后应为 0 */
  listOpenBundles(): readonly TaskResourceBundle[] {
    return [...this.bundles.values()].filter((bundle) => !bundle.finalized);
  }

  getLogs(): readonly ResourceOperationLog[] {
    return this.logs;
  }

  private assertAcquireOrder(bundle: TaskResourceBundle, kind: ManagedResourceKind): void {
    const targetRank = RESOURCE_ACQUIRE_ORDER.indexOf(kind);
    for (const acquired of bundle.acquiredOrder) {
      const acquiredRank = RESOURCE_ACQUIRE_ORDER.indexOf(acquired);
      if (acquiredRank > targetRank) {
        throw new Error(
          `Resource acquire order violation for task ${bundle.taskId}: cannot acquire ${kind} after ${acquired}`,
        );
      }
    }
    if (!bundle.acquiredOrder.includes(kind)) {
      bundle.acquiredOrder.push(kind);
    }
  }

  private acquireLock(
    taskId: string,
    kind: LockOrLeaseKind,
    id: string,
    release: () => void,
    ownerId?: string,
  ): ManagedResourceEntry {
    const bundle = this.createBundle(taskId);
    this.assertAcquireOrder(bundle, kind);
    const entry: ManagedResourceEntry = {
      ref: { kind, id, ...(ownerId !== undefined ? { ownerId } : {}) },
      released: false,
      release,
    };
    bundle[kind] = entry;
    return entry;
  }

  private acquirePreview(
    taskId: string,
    kind: PreviewKind,
    id: string,
    ownerId: string,
    appliedKeys: readonly string[],
    revert: (reason: RollbackReason) => void,
  ): PreviewEffectEntry {
    const bundle = this.createBundle(taskId);
    this.assertAcquireOrder(bundle, kind);
    const entry: PreviewEffectEntry = {
      ref: { kind, id, ownerId },
      ownerId,
      appliedKeys: [...appliedKeys],
      promoted: false,
      reverted: false,
      revert,
    };
    bundle[kind] = entry;
    return entry;
  }

  acquireParticipantLease(taskId: string, id: string, release: () => void, ownerId?: string): ManagedResourceEntry {
    return this.acquireLock(taskId, 'participantLease', id, release, ownerId);
  }

  acquireQueueSlot(taskId: string, id: string, release: () => void, ownerId?: string): ManagedResourceEntry {
    return this.acquireLock(taskId, 'queueSlot', id, release, ownerId);
  }

  acquireStationOccupancy(taskId: string, id: string, release: () => void, ownerId?: string): ManagedResourceEntry {
    return this.acquireLock(taskId, 'stationOccupancy', id, release, ownerId);
  }

  acquireActionLock(taskId: string, id: string, release: () => void, ownerId?: string): ManagedResourceEntry {
    return this.acquireLock(taskId, 'actionLock', id, release, ownerId);
  }

  /**
   * 库存预览：结账前先把要买 / 要交付的东西临时放进包里（场景的临时表现）。
   * appliedKeys = 涉及的商品 / SKU；revert 把它们取出来。只有权威结算回执后才转正。
   */
  acquireInventoryPreview(
    taskId: string,
    id: string,
    ownerId: string,
    appliedKeys: readonly string[],
    revert: (reason: RollbackReason) => void,
  ): InventoryPreviewEntry {
    return this.acquirePreview(taskId, 'inventoryPreview', id, ownerId, appliedKeys, revert);
  }

  /**
   * 金钱预览：结账前在 HUD / 收银台上临时显示的付款或工资（场景的临时表现）。
   * appliedKeys = 涉及的面额 / 金额描述；revert 把显示撤回。真实钱包只认服务端回执。
   */
  acquireMoneyPreview(
    taskId: string,
    id: string,
    ownerId: string,
    appliedKeys: readonly string[],
    revert: (reason: RollbackReason) => void,
  ): MoneyPreviewEntry {
    return this.acquirePreview(taskId, 'moneyPreview', id, ownerId, appliedKeys, revert);
  }

  /** 外观预览：美容院服务过程中顾客顶着的半成品妆发（appliedKeys = 外观键）；不结算就还原 */
  acquirePreviewAppearanceOverride(
    taskId: string,
    id: string,
    customerId: string,
    appliedKeys: readonly string[],
    revert: (reason: RollbackReason) => void,
  ): PreviewAppearanceOverrideEntry {
    return this.acquirePreview(taskId, 'previewAppearanceOverride', id, customerId, appliedKeys, revert);
  }

  /**
   * 仅在服务端权威 `settled` 回执后调用：
   * 把还没还原的预览效果按申请顺序逐个标记 `promoted: true` 转正，并逆序释放临时锁与租约。
   */
  commitSettled(taskId: string): TaskResourceBundle | undefined {
    const bundle = this.bundles.get(taskId);
    if (!bundle || bundle.finalized) {
      return bundle;
    }
    for (const kind of PREVIEW_KINDS) {
      const preview = bundle[kind];
      if (preview && !preview.reverted && !preview.promoted) {
        preview.promoted = true;
        this.logs.push({ taskId, action: 'promote', kind, id: preview.ref.id, reason: 'settled' });
      }
    }
    this.releaseLocksInReverse(bundle, 'settled');
    bundle.finalized = true;
    bundle.finalizedBy = 'settled';
    return bundle;
  }

  /**
   * 在任何非结算终态下逆序还原全部未转正的预览效果，再逆序释放占用。
   */
  rollbackTaskResources(taskId: string, reason: RollbackReason): TaskResourceBundle | undefined {
    const bundle = this.bundles.get(taskId);
    if (!bundle || bundle.finalized) {
      return bundle;
    }
    for (const kind of [...PREVIEW_KINDS].reverse()) {
      const preview = bundle[kind];
      if (preview && !preview.promoted && !preview.reverted) {
        preview.reverted = true;
        preview.revert(reason);
        this.logs.push({ taskId, action: 'revert', kind, id: preview.ref.id, reason });
      }
    }
    this.releaseLocksInReverse(bundle, reason);
    bundle.finalized = true;
    bundle.finalizedBy = reason;
    return bundle;
  }

  private releaseLocksInReverse(bundle: TaskResourceBundle, reason: 'settled' | RollbackReason): void {
    for (const kind of [...LOCK_AND_LEASE_KINDS].reverse()) {
      const entry = bundle[kind] as ManagedResourceEntry | undefined;
      if (entry && !entry.released) {
        entry.released = true;
        entry.release();
        this.logs.push({ taskId: bundle.taskId, action: 'release', kind, id: entry.ref.id, reason });
      }
    }
  }
}

export function commitSettled(
  coordinator: ServiceResourceCoordinator,
  taskId: string,
): TaskResourceBundle | undefined {
  return coordinator.commitSettled(taskId);
}

export function rollbackTaskResources(
  coordinator: ServiceResourceCoordinator,
  taskId: string,
  reason: RollbackReason,
): TaskResourceBundle | undefined {
  return coordinator.rollbackTaskResources(taskId, reason);
}
