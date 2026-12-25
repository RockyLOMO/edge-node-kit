/**
 * 提交后领域事件总线（Committed Domain Events，Doc 38 §18.5，零 DOM 依赖）。
 *
 * 原则：
 * - 仅在权威事务或真实动作提交后发布，绝不将浏览面板、动画或取消操作当成成功事件；
 * - 按 characterId + eventId 严格幂等消费，重复响应、刷新或重放同一 commandId 不会重复记分或发贴纸；
 * - 切图自动清理 scene-scoped 订阅；character-scoped 消费者负责持久学习/贴纸/居民手册进度。
 * - 57 号 R5：ItemLocationChanged 是小物品位置变化（地面 → 手 → 表面 → 容器 → 收纳）的唯一事件，
 *   由 core/scene/containerTransfer.ts 的 ItemLocationSync 在几何落地之后发布，每次合法位置变化恰好一条。
 */
import type { EntityPhysicalLocation } from './scene/navigation/entityGeometry';
import type { ItemLocation } from './interaction/object';

export type DomainEventType =
  | 'ItemPurchased'
  | 'ItemTransferred'
  | 'ItemEquipped'
  | 'ItemConsumed'
  | 'ItemUsed'
  | 'ItemGifted'
  | 'RecipeCompleted'
  | 'JobCompleted'
  | 'MapEntered'
  | 'LearningCompleted'
  | 'ItemLocationChanged';

/**
 * 57 号 R5：小物品位置为什么变了。
 * transfer = 玩家 / 小伙伴的拿起、放下、收纳（动作事务提交）；authority = 权威 physical 手槽和 sceneItems 不一致，按 physical 归一化；
 * merge = 云端合并（commitMerge）后的最终合法快照；rollback = 存档回退；repair = 读档修复（失效锚点 / 重复手槽 / 超容量）；
 * relocate = 承载它的家具被收起 / 删除。
 */
export type ItemLocationChangeReason = 'transfer' | 'authority' | 'merge' | 'rollback' | 'repair' | 'relocate';

/** ItemLocationChanged 的 payload：同一 instanceId、同一权威所有者（ownerId = 角色的 characterId），from / to 是归一化后的完整位置 */
export interface ItemLocationChangedPayload {
  readonly instanceId: string;
  readonly defId: string;
  readonly from: ItemLocation;
  readonly to: ItemLocation;
  /** 新状态的物理位置：实体几何按它激活 / 停用地面碰撞 */
  readonly physical: EntityPhysicalLocation;
  readonly ownerId: string;
  readonly mapId: string;
  readonly reason: ItemLocationChangeReason;
}

/** 一次位置变化的提交戳：同一条变化、同一个戳只发一条事件（重试 / 重放同一次提交不会重复） */
export interface ItemLocationEventStamp {
  readonly ownerId: string;
  readonly mapId: string;
  readonly reason: ItemLocationChangeReason;
  /** 存档版本号（profile.revision）；没有版本号（例如纯内存场景）时传 0，事件 id 只按 reason 去重 */
  readonly revision: number;
  readonly at: number;
}

/** 事件 id：`item-location:<实例>:<原落点>><新落点>@<reason>@<revision>`，一条合法变化在同一提交戳下只有一个 id */
export function itemLocationEventId(change: { readonly instanceId: string; readonly key: string }, stamp: Pick<ItemLocationEventStamp, 'reason' | 'revision'>): string {
  return `item-location:${change.key}@${stamp.reason}@${stamp.revision}`;
}

export function isItemLocationChanged(ev: CommittedDomainEvent): ev is CommittedDomainEvent & { readonly payload: ItemLocationChangedPayload } {
  return ev.type === 'ItemLocationChanged' && typeof ev.payload === 'object' && ev.payload !== null && 'instanceId' in ev.payload && 'to' in ev.payload;
}

export interface CommittedDomainEvent {
  readonly eventId: string;
  readonly actorId: string;
  readonly commandId?: string;
  readonly type: DomainEventType;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly revision: number;
  readonly at: number;
  /** 59 号 §6.2（L-59K）：事件来源（service_runtime / learning_orchestrator 等）；旧事件可省略 */
  readonly source?: string;
}

export type DomainEventListener = (ev: CommittedDomainEvent) => void;

export class DomainEventBus {
  private readonly charListeners = new Set<DomainEventListener>();
  private readonly sceneListeners = new Map<string, Set<DomainEventListener>>();
  private readonly processedKeys = new Set<string>();
  private readonly history: CommittedDomainEvent[] = [];

  /** 注册角色级持久消费者（跨地图保持，直到切角色） */
  subscribeCharacter(listener: DomainEventListener): () => void {
    this.charListeners.add(listener);
    return () => this.charListeners.delete(listener);
  }

  /** 注册场景级消费者（切地图卸载时由 clearScene 统一回收） */
  subscribeScene(sceneId: string, listener: DomainEventListener): () => void {
    let set = this.sceneListeners.get(sceneId);
    if (!set) {
      set = new Set();
      this.sceneListeners.set(sceneId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.sceneListeners.delete(sceneId);
    };
  }

  clearScene(sceneId: string): void {
    this.sceneListeners.delete(sceneId);
  }

  /** 发布已提交的领域事件（相同 actorId + eventId 自动幂等去重） */
  publish(ev: CommittedDomainEvent): boolean {
    const key = `${ev.actorId}:${ev.eventId}`;
    if (this.processedKeys.has(key)) return false;
    this.processedKeys.add(key);
    if (this.processedKeys.size > 4000) {
      const first = this.processedKeys.values().next().value;
      if (first) this.processedKeys.delete(first);
    }
    this.history.push(ev);
    if (this.history.length > 200) this.history.shift();

    for (const fn of [...this.charListeners]) {
      try {
        fn(ev);
      } catch {
        /* 单个消费者异常不中断其它已提交监听 */
      }
    }
    for (const set of [...this.sceneListeners.values()]) {
      for (const fn of [...set]) {
        try {
          fn(ev);
        } catch {
          /* ignore */
        }
      }
    }
    return true;
  }

  hasProcessed(actorId: string, eventId: string): boolean {
    return this.processedKeys.has(`${actorId}:${eventId}`);
  }

  recent(limit = 30): readonly CommittedDomainEvent[] {
    return this.history.slice(-limit);
  }

  resetForCharacter(): void {
    this.sceneListeners.clear();
    this.processedKeys.clear();
    this.history.length = 0;
  }
}

export const domainEvents = new DomainEventBus();

// ───────────────────── 57 号 R5：小物品位置变化事件 ─────────────────────

/**
 * 发布一条小物品位置变化（ItemLocationSync 在几何落地之后调用）。返回 false = 同一条变化在同一个提交戳下已经发过（幂等）。
 * actorId 用权威所有者的 characterId：总线的幂等键是 `<actorId>:<eventId>`，同一角色的同一条变化只落一次。
 */
export function publishItemLocationChange(
  bus: DomainEventBus,
  change: { readonly instanceId: string; readonly defId: string; readonly from: ItemLocation; readonly to: ItemLocation; readonly physical: EntityPhysicalLocation; readonly key: string },
  stamp: ItemLocationEventStamp,
): boolean {
  return bus.publish({
    eventId: itemLocationEventId(change, stamp),
    actorId: stamp.ownerId,
    type: 'ItemLocationChanged',
    payload: {
      instanceId: change.instanceId,
      defId: change.defId,
      from: change.from,
      to: change.to,
      physical: change.physical,
      ownerId: stamp.ownerId,
      mapId: stamp.mapId,
      reason: stamp.reason,
    } satisfies ItemLocationChangedPayload,
    revision: stamp.revision,
    at: stamp.at,
  });
}

/**
 * 订阅一张地图上的小物品位置变化（语音 / 反馈 / 物品动画消费）。只收这张地图（payload.mapId）的 ItemLocationChanged，
 * 切图时 clearScene 回收。总线的场景订阅会收到所有场景的事件，这里按 mapId 过滤，订阅方不用再自己判断。
 */
export function subscribeItemLocationChanges(
  bus: DomainEventBus,
  mapId: string,
  listener: (payload: ItemLocationChangedPayload, ev: CommittedDomainEvent) => void,
): () => void {
  return bus.subscribeScene(mapId, (ev) => {
    if (!isItemLocationChanged(ev)) return;
    if (ev.payload.mapId !== mapId) return;
    listener(ev.payload, ev);
  });
}
