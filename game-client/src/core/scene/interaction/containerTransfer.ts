/**
 * 统一容器、持有与物品流转协议（纯逻辑，零 DOM 依赖）。
 *
 * 共用于小屋与超市（§18.4）：
 * - 实体型（entity）：毛绒熊、蓝球、积木、故事书、八音盒——唯一 instanceId，严格单位置守恒；
 * - 数量型（counted）：超市生鲜食材——sku + quantity，支持货架→手→购物车→扫码台→还货数量守恒；
 * - 样品/服务型（sample）：家居/主题订单卡——不搬走永久展示品，不写入 home.sceneItems；
 * - 预检 plan 与提交 commit 共用校验；动画进行中锁定 source item 防并发拿取。
 *
 * 57 号 R5 / §6.1（文件后半部分）：地面 → 手 → 表面 → 容器 → 收纳 → 地面是同一条位置变更路径。
 * - planEntityResync 是纯函数：两份几何快照 → 一组增量（登记 / 更新 / 反注册），云端合并、存档回退、读档都用它按最终合法快照一次重建；
 * - ItemLocationSync 把「权威归一化 → 几何落地 → 附着簿 → 领域事件」放进同一个 runtime commit（SceneGeometry.batch），
 *   提交失败 / 取消 / 冲突时几何和事件一个字都不写；手里 / 表面 / 容器 / 收纳的小物品永远没有地面碰撞。
 */
import type { SceneEntityRef, TypedActionResult } from '../contracts';
import { entityRefKey } from '../contracts';
import {
  applyItemDrop,
  canDropItem,
  type DropTarget,
} from '../../interaction/interactionRules';
import { objectRefKey, type AnchorSpec, type SceneItemInstance } from '../../interaction/object';
import {
  defaultItemGeometryDefId,
  diffItemLocations,
  itemInHand,
  itemsAtAnchor,
  itemsInContainer,
  physicalLocationOf,
  reconcileSceneItemsWithHands,
  sceneItemsSnapshot,
  type ItemLocationChange,
  type ItemPlacementResolver,
} from '../../interaction/location';
import { domainEvents, publishItemLocationChange, type DomainEventBus, type ItemLocationChangeReason } from '../../domainEvents';
import type { ActionTransactionController } from './actionTransaction';
import type { ActorFootprint } from '../navigation/collision';
import { canOccupy, resolvePenetration } from '../navigation/collision';
import type { GeometryDef, GeometryInstance } from '../navigation/entityGeometry';
import type { EntityGeometryRegistry } from '../entityRegistry';
import type { SceneGeometry } from './entityState';
import {
  homeRackAttachmentPoints,
  itemAttachmentOfHook,
  itemAttachmentsOfAnchors,
  type ItemAttachmentDef,
  type SurfaceBoard,
} from '../actor/surfaceAttachment';
import { ITEM_GEOMETRY_DEF_PREFIX } from '../navigation/itemGeometryRef';
import { HOME_MAP_ID, homeFurnitureInstance } from '../home/homeEntities';
import type { FurnitureDef, RoomRecord } from '../../types';
import { handSlotsAfterSceneItemTransfer, type BagInstance, type PhysicalInventoryState } from '../../../../../shared/inventory/inventory';
import type { Vec2 } from '../../home/roomNav';

export type ContainerMode = 'slotted' | 'counted' | 'order_cards';

export interface ContainerSpec {
  readonly owner: SceneEntityRef;
  readonly mode: ContainerMode;
  readonly capacity: number;
  readonly maxPerSku?: number;
  readonly acceptsKinds?: readonly string[];
}

export interface CountedCartLine {
  readonly key: string;
  readonly sku: string;
  readonly kind: 'pantry' | 'material' | 'theme' | 'furniture';
  readonly qty: number;
  readonly unitPrice: number;
  readonly en: string;
  readonly zh: string;
  readonly icon: string;
  readonly color: string;
}

export interface EntityTransferPlan {
  readonly kind: 'entity';
  readonly instanceId: string;
  readonly target: DropTarget;
  readonly requiresEmptyHand?: boolean;
}

export interface CountedTransferPlan {
  readonly kind: 'counted';
  readonly direction: 'shelf_to_cart' | 'cart_to_shelf';
  readonly line: Omit<CountedCartLine, 'qty'>;
  readonly deltaQty: number;
  readonly maxPerSku: number;
  readonly maxTotalItems: number;
}

/**
 * 校验小屋实体型物品转移计划（绝不无声把手中旧物瞬移回远处来源）。
 */
export function validateEntityTransfer(
  items: readonly SceneItemInstance[],
  plan: EntityTransferPlan,
  inFlightIds?: ReadonlySet<string>,
): TypedActionResult<{ heldConflictId?: string }> {
  if (inFlightIds?.has(plan.instanceId)) {
    return {
      ok: false,
      reason: 'busy',
      messageEn: 'Wait a moment!',
      messageZh: '正在拿取中，请等一下哦～',
    };
  }
  const check = canDropItem(items, plan.instanceId, plan.target);
  if (!check.ok) {
    if (check.reason === 'container_full') {
      return {
        ok: false,
        reason: 'full',
        messageEn: 'The box is full.',
        messageZh: '箱子装满啦，先拿出一件吧～',
      };
    }
    if (check.reason === 'surface_full') {
      return {
        ok: false,
        reason: 'full',
        messageEn: "Let's try another spot.",
        messageZh: '这里放不下啦，换个地方试试吧～',
      };
    }
    return {
      ok: false,
      reason: 'invalid',
      messageEn: "Let's try another spot.",
      messageZh: '这里不能放哦～',
    };
  }

  // 手满校验：手满时显式回报 conflict，禁止把手里物品瞬移到远处来源位置
  if (plan.target.kind === 'actor' && plan.target.actorId === 'player' && plan.requiresEmptyHand) {
    const slot = plan.target.slot ?? 'right';
    const curHeld = itemInHand(items, 'player', slot);
    if (curHeld && curHeld.instanceId !== plan.instanceId) {
      return {
        ok: false,
        reason: 'conflict',
        messageEn: 'Put down what you are holding first.',
        messageZh: '手里已经拿着东西啦，先把它放下再拿吧～',
      };
    }
  }

  return { ok: true, data: {} };
}

/**
 * 原子提交小屋实体型转移（基于最新 items 列表重新校验，绝不使用过期快照覆盖）。
 */
export function commitEntityTransfer(
  latestItems: readonly SceneItemInstance[],
  plan: EntityTransferPlan,
  fallbackFloor: { x: number; y: number },
  inFlightIds?: ReadonlySet<string>,
): TypedActionResult<{
  items: SceneItemInstance[];
  containerCount?: number;
  blockGroupCount?: number;
  petPlayed?: boolean;
  /** 手里原来拿着另一件时被换下的那一件（57 号 R5：手槽引用要跟着它一起改） */
  swappedOutId?: string;
}> {
  const pre = validateEntityTransfer(latestItems, plan, inFlightIds);
  if (!pre.ok) return pre;

  const res = applyItemDrop(latestItems, plan.instanceId, plan.target, fallbackFloor);
  if (!res.ok) {
    return {
      ok: false,
      reason: res.reason === 'container_full' || res.reason === 'surface_full' ? 'full' : 'invalid',
      messageEn: res.reason === 'container_full' ? 'The box is full.' : "Let's try another spot.",
    };
  }
  return {
    ok: true,
    data: {
      items: res.items,
      containerCount: res.containerCount,
      blockGroupCount: res.blockGroupCount,
      petPlayed: res.petPlayed,
      swappedOutId: res.swappedOutId,
    },
  };
}

/**
 * 数量型 / 样品订单卡容器转移（供星光超市购物车加货与退货共用，严格守恒、不为负）。
 */
export function applyCountedTransfer(
  lines: ReadonlyMap<string, CountedCartLine>,
  plan: CountedTransferPlan,
): TypedActionResult<{ lines: Map<string, CountedCartLine>; newQty: number; totalCount: number }> {
  if (!Number.isInteger(plan.deltaQty) || plan.deltaQty <= 0) {
    return { ok: false, reason: 'invalid', messageEn: 'Invalid quantity.' };
  }

  const next = new Map(lines);
  const existing = next.get(plan.line.key);
  const currentTotal = [...next.values()].reduce((sum, l) => sum + l.qty, 0);

  if (plan.direction === 'shelf_to_cart') {
    const curQty = existing?.qty ?? 0;
    const repeatable = plan.line.kind === 'pantry' || plan.line.kind === 'material';
    const maxForThis = repeatable ? plan.maxPerSku : 1;
    if (curQty + plan.deltaQty > maxForThis) {
      return {
        ok: false,
        reason: 'full',
        messageEn: repeatable ? 'Your cart has enough of this.' : 'Already in your cart.',
        messageZh: repeatable ? `购物车里这种商品最多拿 ${maxForThis} 份哦～` : '这件家居已经在购物车里啦～',
      };
    }
    if (currentTotal + plan.deltaQty > plan.maxTotalItems) {
      return {
        ok: false,
        reason: 'full',
        messageEn: 'The cart is full.',
        messageZh: '购物车装满啦，先去结账或放回几件吧～',
      };
    }
    const newQty = curQty + plan.deltaQty;
    next.set(plan.line.key, { ...plan.line, qty: newQty });
    return {
      ok: true,
      data: { lines: next, newQty, totalCount: currentTotal + plan.deltaQty },
    };
  }

  // cart_to_shelf（退货）
  if (!existing || existing.qty < plan.deltaQty) {
    return { ok: false, reason: 'insufficient', messageEn: 'Not in the cart.' };
  }
  const newQty = existing.qty - plan.deltaQty;
  if (newQty <= 0) next.delete(plan.line.key);
  else next.set(plan.line.key, { ...existing, qty: newQty });

  return {
    ok: true,
    data: { lines: next, newQty, totalCount: currentTotal - plan.deltaQty },
  };
}

/** 容器运行中正在播放动画的物品锁定表，防止动画中途被重复拿取或双实例 */
export class InFlightItemGuard {
  private readonly locked = new Map<string, number>();

  acquire(itemKey: string, token: number): boolean {
    const cur = this.locked.get(itemKey);
    if (cur !== undefined && cur !== token) return false;
    this.locked.set(itemKey, token);
    return true;
  }

  isLocked(itemKey: string): boolean {
    return this.locked.has(itemKey);
  }

  release(itemKey: string, token?: number): void {
    const cur = this.locked.get(itemKey);
    if (cur === undefined) return;
    if (token !== undefined && cur !== token) return;
    this.locked.delete(itemKey);
  }

  releaseToken(token: number): void {
    for (const [k, v] of [...this.locked.entries()]) {
      if (v === token) this.locked.delete(k);
    }
  }

  lockedKeys(): ReadonlySet<string> {
    return new Set(this.locked.keys());
  }

  clear(): void {
    this.locked.clear();
  }
}

export function containerKey(owner: SceneEntityRef): string {
  return entityRefKey(owner);
}

// ───────────────────── 57 号 R5 / §6.1：小物品位置 → 实体几何（同一条路径） ─────────────────────

/**
 * 小物品共用的几何定义：小物品（玩具 / 书 / 积木）落地不独立占地——mode 是 none 并写明理由（57 号 §3.2「物理 none 必须有理由」），
 * 所以登记之后审计能看到每一件，但不会多挡出新的窄口。真正落地才按明确 mode 的道具（55 号 8 款手持）由它们自己的定义声明。
 */
export function sceneItemGeometryDef(defId: string, assetId = defId): GeometryDef {
  return {
    defId,
    assetId,
    origin: 'ground-anchor',
    colliders: [{ id: 'item', mode: 'none', group: 'scene_item', blocks: [] }],
    placement: [],
    anchors: [],
    depthOffset: 0,
    nonSolidReason: 'small-item: 小物品落地不独立占地，和 40 布局格一样不阻挡行走（57 号 §3.3）',
  };
}

/** 一份几何快照：一张地图上「应该存在」的全部实例（由存档推导，不持久化） */
export interface EntityGeometrySnapshot {
  readonly mapId: string;
  readonly instances: readonly GeometryInstance[];
}

export type EntityResyncChange = 'added' | 'moved' | 'relocated' | 'state' | 'map';

export type EntityResyncOp =
  | { readonly op: 'upsert'; readonly instance: GeometryInstance; readonly change: EntityResyncChange }
  | { readonly op: 'remove'; readonly instanceId: string; readonly mapId: string };

export interface EntityResyncPlan {
  /** 先反注册、后登记 / 更新：同一个 batch 里落地，中间没有任何读者看到半批 */
  readonly ops: readonly EntityResyncOp[];
  readonly upserts: number;
  readonly removes: number;
  readonly empty: boolean;
}

/** 两个实例的物理差别；没写的 location 按 floor、没写的 state 按空（和注册表落地后的归一化形态一致，不然「重新登记一份一模一样的」会被当成变化） */
function classifyChange(old: GeometryInstance, next: GeometryInstance): EntityResyncChange | null {
  if (old.defId !== next.defId) return 'added';
  if (old.mapId !== next.mapId) return 'map';
  if ((old.location ?? 'floor') !== (next.location ?? 'floor')) return 'relocated';
  const a = old.transform;
  const b = next.transform;
  if (a.x !== b.x || a.y !== b.y || a.rotation !== b.rotation || a.scaleX !== b.scaleX || a.scaleY !== b.scaleY) return 'moved';
  const sa = old.state ?? {};
  const sb = next.state ?? {};
  if (sa === sb) return null;
  const ka = Object.keys(sa);
  const kb = Object.keys(sb);
  if (ka.length !== kb.length) return 'state';
  for (const k of ka) if (sa[k] !== sb[k]) return 'state';
  return null;
}

/** 同一份快照里同一个 id 出现两次是数据错误：以最后一次为准（注册表不允许重复 id，这里不替它炸） */
function lastByKey(instances: readonly GeometryInstance[]): GeometryInstance[] {
  const out = new Map<string, GeometryInstance>();
  for (const inst of instances) out.set(inst.instanceId, inst);
  return [...out.values()];
}

/**
 * 纯函数：两份几何快照 → 一组增量。`after` 是唯一的真相：
 * - after 里有、before 里没有 → 登记（added）；两边都有但变了 → 更新（跨地图 map / 换了物理位置 relocated / 挪了 moved / 状态 state）；
 * - before 里有、after 里没有 → 反注册——被挪走 / 删掉的实体不会因为一份旧快照再回来；
 * - 同一个 id 换了定义 = 删掉旧的 + 登记新的。
 * 不碰注册表，不产生事件；调用方用一个 batch 落地（applyEntityResync）。
 */
export function planEntityResync(before: EntityGeometrySnapshot | null, after: EntityGeometrySnapshot): EntityResyncPlan {
  const prev = new Map<string, GeometryInstance>();
  if (before) for (const inst of lastByKey(before.instances)) prev.set(inst.instanceId, inst);
  const removes: Array<{ readonly instanceId: string; readonly mapId: string }> = [];
  const upserts: EntityResyncOp[] = [];
  const seen = new Set<string>();
  for (const inst of lastByKey(after.instances)) {
    seen.add(inst.instanceId);
    const old = prev.get(inst.instanceId);
    const change = old ? classifyChange(old, inst) : 'added';
    if (change === null) continue;
    if (old && change === 'added') removes.push({ instanceId: old.instanceId, mapId: old.mapId });
    upserts.push({ op: 'upsert', instance: inst, change });
  }
  for (const [id, old] of prev) {
    if (!seen.has(id)) removes.push({ instanceId: id, mapId: old.mapId });
  }
  const ops: EntityResyncOp[] = [...removes.map((r) => ({ op: 'remove' as const, ...r })), ...upserts];
  return { ops, upserts: upserts.length, removes: removes.length, empty: ops.length === 0 };
}

/** 把一份重建计划落地：一个 batch、一次提交；返回真正写进注册表的条数（注册表里已经一模一样的实例不算） */
export function applyEntityResync(geometry: SceneGeometry, plan: EntityResyncPlan): number {
  return geometry.batch(() => {
    let applied = 0;
    for (const op of plan.ops) {
      if (op.op === 'remove') {
        if (geometry.unregisterEntity(op.instanceId)) applied += 1;
        continue;
      }
      const inst = op.instance;
      const current = geometry.entityOf(inst.instanceId);
      if (current && classifyChange(current, inst) === null) continue;
      if (current) {
        // 整份替换：updateEntity 按字段合并，所以 location 没写时也要显式写回 floor，不能让上一处的 hand 留下来
        if (geometry.updateEntity(inst.instanceId, { mapId: inst.mapId, transform: { ...inst.transform }, state: inst.state ?? {}, location: inst.location ?? 'floor' })) applied += 1;
      } else if (geometry.registerEntity(inst)) {
        applied += 1;
      }
    }
    return applied;
  });
}

/**
 * 小屋一个房间此刻应该有的全部实体实例（纯函数，给 planEntityResync 当 before / after）：摆放家具 + 小物品。
 * 家具的实例 id / 定义 id / 世界变换和 core/scene/homeEntities.ts 的 buildHomeEntityRegistry 登记的一模一样
 * （占地矩形、home_furniture_<id>、2 号朝向水平镜像），这样合并前后两份快照的差异就是注册表要做的事；
 * 小物品按 ItemLocation 落点（sceneItemsSnapshot）。墙面家具和地毯不阻挡行走，不在快照里（和注册表一致）。
 */
export function homeRoomGeometrySnapshot(
  room: RoomRecord,
  defs: Map<string, FurnitureDef>,
  resolver: ItemPlacementResolver,
  hands: PhysicalInventoryState['hands'],
): EntityGeometrySnapshot {
  const instances: GeometryInstance[] = [];
  for (const p of room.furniture) {
    const def = defs.get(p.furnitureId);
    if (!def || def.wall || def.layer === 'rug') continue;
    instances.push(homeFurnitureInstance(def, p));
  }
  const items = reconcileSceneItemsWithHands(room.sceneItems ?? [], hands).items;
  instances.push(...sceneItemsSnapshot(items, { ...resolver, mapId: HOME_MAP_ID }).instances);
  return { mapId: HOME_MAP_ID, instances };
}

// ───────────────────── 家具挪到角色脚下：最近合法脚点 ─────────────────────

export interface ResettleActor {
  readonly id: string;
  readonly pos: Vec2;
  readonly footprint: ActorFootprint;
}

export interface ResettleResult {
  readonly actorId: string;
  readonly from: Vec2;
  /** 最近合法脚点；null = 周围没有合法位置（调用方用已校验的出生点，不瞬移穿墙、不卡死） */
  readonly to: Vec2 | null;
  /** 压着它的实体（诊断用） */
  readonly hitInstanceIds: readonly string[];
}

/**
 * 云端把家具挪到了角色脚下（57 号 §4.4）：按注册表此刻的碰撞体，复用 resolvePenetration 的螺旋搜索找最近的合法脚点。
 * 本来就合法的角色原样返回（to = pos）。ignoreInstanceIds 给「有许可的附着」用（趴在床上的宠物不算被床压住）。
 * 纯查询：不写角色坐标，由场景层走受控姿态 / setPose 的白名单入口落位。
 */
export function resettleActors(
  registry: EntityGeometryRegistry,
  mapId: string,
  actors: readonly ResettleActor[],
  opts: { readonly ignoreInstanceIds?: ReadonlySet<string>; readonly maxRadius?: number } = {},
): ResettleResult[] {
  const maxRadius = opts.maxRadius ?? 120;
  const ignore = opts.ignoreInstanceIds;
  return actors.map((actor) => {
    const reach = actor.footprint.radius + maxRadius + 2;
    const colliders = registry.queryMapColliders(mapId, {
      minX: actor.pos.x - reach,
      minY: actor.pos.y - reach,
      maxX: actor.pos.x + reach,
      maxY: actor.pos.y + reach,
    });
    const blocking = colliders.filter((c) => ignore?.has(c.instanceId) !== true);
    const hitInstanceIds = blocking.filter((c) => !canOccupy(actor.pos, actor.footprint, [c])).map((c) => c.instanceId);
    if (hitInstanceIds.length === 0) return { actorId: actor.id, from: actor.pos, to: actor.pos, hitInstanceIds };
    const to = resolvePenetration(actor.pos, actor.footprint, blocking, maxRadius) ?? null;
    return { actorId: actor.id, from: actor.pos, to, hitInstanceIds };
  });
}

// ───────────────────── ItemLocationSync：位置变化 → 几何 + 附着 + 事件，一个 runtime commit ─────────────────────

/** 此刻的小物品世界状态：sceneItems（权威位置）+ physical 的两只手槽（权威引用）+ 可选的背包（挂架上的包也走附着簿） */
export interface ItemWorldState {
  readonly items: readonly SceneItemInstance[];
  readonly hands: PhysicalInventoryState['hands'];
  readonly bags?: readonly BagInstance[];
}

export interface ItemLocationSyncOptions {
  readonly geometry: SceneGeometry;
  /** 权威所有者：这个角色的 characterId（事件里的 ownerId，也是事件幂等键的 actorId） */
  readonly ownerId: string;
  readonly events?: DomainEventBus;
  /** 附着簿（SceneRuntime 那一本 SurfaceBoard）；不传就不记小物品附着 */
  readonly attachments?: SurfaceBoard;
  readonly now?: () => number;
}

/** 登记时怎么解析落点、要不要重建附着点 */
export interface ItemApplyOptions {
  /** 这张图上放东西的锚点（collectRoomAnchors 的结果）：给了就重建小物品附着点（家具增删后整套换掉） */
  readonly anchors?: readonly AnchorSpec[];
  /** 直接给附着点（一般不传，用 anchors） */
  readonly points?: readonly ItemAttachmentDef[];
}

export interface ItemResyncOptions extends ItemApplyOptions {
  readonly resolver: ItemPlacementResolver;
  readonly reason: ItemLocationChangeReason;
  /** 存档版本号（profile.revision）；merge 只往前应用，比上一次应用过的旧的版本不会把挪走 / 删掉的实体带回来 */
  readonly revision: number;
}

export interface ItemSyncResult {
  /** 真正写进注册表的条数（登记 + 更新 + 反注册） */
  readonly applied: number;
  /** 发了 ItemLocationChanged 的位置变化：从运行时上一次看到的快照到这一次 */
  readonly changes: readonly ItemLocationChange[];
  /** 其中因为权威 physical 手槽归一化而改掉的 */
  readonly repairs: readonly ItemLocationChange[];
  /** 落点没解析到的实例（锚点 / 容器找不到、手的位置未知）：记录仍在，沿用上一次的变换 */
  readonly unresolved: readonly string[];
}

/** 比上一次应用过的版本旧的合并结果：什么都没做 */
export interface StaleResyncResult {
  readonly skipped: 'stale_revision';
  readonly appliedRevision: number;
  readonly offeredRevision: number;
}

export interface ItemGeometryAudit {
  /** 注册表里还有、快照里已经没有的小物品（删除 / 卸载 / 回退之后的幽灵） */
  readonly ghosts: readonly string[];
  /** 注册表里的物理位置和存档不一致（手里 / 表面 / 容器 / 收纳的小物品被登记成了 floor） */
  readonly misplaced: readonly string[];
  /** 不在地面上却有地面碰撞体的小物品 */
  readonly colliding: readonly string[];
  /** 同一个小物品同时出现在两张地图上 */
  readonly doubled: readonly string[];
  readonly ok: boolean;
}

export interface ItemPlanOptions {
  readonly fallbackFloor?: { x: number; y: number };
  readonly inFlightIds?: ReadonlySet<string>;
  readonly requiresEmptyHand?: boolean;
  /**
   * 严格手槽：目标手槽拿着包 / 魔杖 / 伞，或者双手被推车 / 托盘占着时不允许再拿。
   * 默认 false = 和现有 validateEntityTransfer 一致，只看小物品之间冲不冲突（旧档里「右手魔法棒 + 手里的毛绒熊」是合法的既有状态）。
   */
  readonly strictHands?: boolean;
}

export interface ItemTransferPlan {
  readonly instanceId: string;
  readonly target: DropTarget;
  readonly options: ItemPlanOptions;
  /** 规划那一刻算出的下一份状态（提交时会按 latest 重新规划，不用这一份） */
  readonly next: ItemWorldState;
  readonly changes: readonly ItemLocationChange[];
  readonly swappedOutId?: string;
  readonly containerCount?: number;
  readonly blockGroupCount?: number;
  readonly petPlayed?: boolean;
}

/** 这只手槽能不能再拿一件小物品：空槽，或者拿的是别的小物品（会被换下）；双手被推车 / 托盘占着就不行 */
function handAcceptsSceneItem(hands: PhysicalInventoryState['hands'], slot: 'left' | 'right'): boolean {
  if (hands.twoHandTool) return false;
  const held = slot === 'left' ? hands.left_hand : hands.right_hand;
  return held === null || held.kind === 'scene_item';
}

/**
 * 权威版的小物品转移规划（纯函数，不碰几何）：在 commitEntityTransfer 之上把手槽也一起算出来，
 * 让 sceneItems 的位置和 physical.hands 的引用永远一致（57 号 §6.1「同 instanceId、同权威所有者」）：
 * - 拿到手里 → 空手槽写成 { kind: 'scene_item', instanceId }；放下 / 收纳 → 引用清空；换手 → 旧的那件让出；
 * - 目标就是它现在所在的地方（比如云端已经把它收进了同一个箱子）→ ok 但 changes 为空，提交时什么都不动；
 * - 校验不过（busy / full / invalid / conflict）原样返回失败原因，调用方什么都不用回滚。
 */
export function planItemTransfer(
  current: ItemWorldState,
  instanceId: string,
  target: DropTarget,
  opts: ItemPlanOptions = {},
): TypedActionResult<ItemTransferPlan> {
  if (opts.strictHands && target.kind === 'actor' && target.actorId === 'player') {
    const slot = target.slot ?? 'right';
    if (!handAcceptsSceneItem(current.hands, slot)) {
      return {
        ok: false,
        reason: 'conflict',
        messageEn: 'Put down what you are holding first.',
        messageZh: '手里已经拿着东西啦，先把它放下再拿吧～',
      };
    }
  }
  const res = commitEntityTransfer(current.items, { kind: 'entity', instanceId, target, requiresEmptyHand: opts.requiresEmptyHand }, opts.fallbackFloor ?? { x: -260, y: 318 }, opts.inFlightIds);
  if (!res.ok || !res.data) return res.ok ? { ok: false, reason: 'invalid' } : res;
  const items = res.data.items;
  const hands = handSlotsAfterSceneItemTransfer(current.hands, items);
  const settled = reconcileSceneItemsWithHands(items, hands);
  const next: ItemWorldState = { ...current, items: settled.items, hands };
  return {
    ok: true,
    data: {
      instanceId,
      target,
      options: opts,
      next,
      changes: diffItemLocations(current.items, settled.items),
      swappedOutId: res.data.swappedOutId,
      containerCount: res.data.containerCount,
      blockGroupCount: res.data.blockGroupCount,
      petPlayed: res.data.petPlayed,
    },
  };
}

export interface ItemCommitInput extends ItemApplyOptions {
  readonly mapId: string;
  readonly resolver: ItemPlacementResolver;
  /** 提交时刻的最新状态：预检到提交之间可能被别的动作改过，按它重新规划（绝不用过期快照覆盖） */
  readonly latest: ItemWorldState;
  readonly plan: ItemTransferPlan;
  /** 把下一份状态写进存档；返回 ok 之后几何、附着、事件才落地 */
  readonly persist: (next: ItemWorldState) => Promise<TypedActionResult<unknown>> | TypedActionResult<unknown>;
  readonly revision: number;
  readonly reason?: ItemLocationChangeReason;
  /** 走场景的动作事务：同一 token 只提交一次（连点 / 双击不会重复拿放），失败时控制器按 token 释放预约 */
  readonly tx?: { readonly controller: ActionTransactionController; readonly actorId: string; readonly token: number; readonly commandId?: string };
}

/**
 * 小物品位置的运行时同步（57 号 R5）。一个场景（一张地图）一个实例，挂在 SceneRuntime 上：
 * - load：进图时一次登记全部小物品（不发事件）；
 * - commit：planItemTransfer → persist（写存档）→ 几何 + 附着 + 事件。persist 没成功 / 校验失败 / 取消 = 一个字不写，
 *   所以未提交、取消、冲突的转移在碰撞和库存上都看不到；同一个 token 只提交一次；
 * - resync：云端合并（commitMerge）/ 存档回退 / 读档之后，按最终合法快照一次增量重建（planEntityResync → 一个 batch），
 *   比上一次应用过的旧的 merge 版本被拒绝，挪走 / 删掉的东西不会回来；
 * - unload：清掉这张图的索引和附着，不碰存档。
 * 几何只经 SceneGeometry（registerEntity / updateEntity / unregisterEntity 在同一个 batch 里），事件只发 ItemLocationChanged。
 */
export class ItemLocationSync {
  private readonly geometry: SceneGeometry;
  private readonly events: DomainEventBus;
  private readonly now: () => number;
  /** 上一次落进几何的小物品实例（按 instanceId）——planEntityResync 的 before 只取这些，不会误删场景自己登记的家具 */
  private readonly committed = new Map<string, GeometryInstance>();
  /** 见过的小物品 id：audit 只审这些（家具 / 设施不归这里） */
  private readonly known = new Set<string>();
  /** 此刻挂在附着簿上的（小物品 + 挂架上的包） */
  private readonly attached = new Set<string>();
  private lastItems: readonly SceneItemInstance[] = [];
  /** 上一次应用的存档版本（任何原因）；-1 = 还没应用过 */
  private revision = -1;
  /** 上一次应用的云端合并版本：只拿它拦旧 merge（本机自己的提交也会推进 revision，不能拿来比） */
  private mergeRevision = -1;

  constructor(private readonly opts: ItemLocationSyncOptions) {
    this.geometry = opts.geometry;
    this.events = opts.events ?? domainEvents;
    this.now = opts.now ?? (() => Date.now());
  }

  /** 上一次落进几何的实例；没有 = undefined */
  placementOf(instanceId: string): GeometryInstance | undefined {
    return this.committed.get(instanceId);
  }

  /** 上一次应用的存档版本；-1 = 还没应用过 */
  get currentRevision(): number {
    return this.revision;
  }

  /** 上一次落地的、经过权威归一化的小物品列表（场景层提交时把它当 latest.items） */
  get currentItems(): readonly SceneItemInstance[] {
    return this.lastItems;
  }

  /** 这件小物品此刻挂在附着簿的哪一格（没有 = null） */
  attachmentOf(instanceId: string): { readonly pointId: string; readonly index: number } | null {
    return this.opts.attachments?.attachmentOf(instanceId) ?? null;
  }

  /** 进图 / 换图：一次登记全部小物品。第一次出现不是位置变化，不发事件 */
  load(mapId: string, state: ItemWorldState, opts: ItemResyncOptions): ItemSyncResult | StaleResyncResult {
    this.geometry.adoptMap(mapId);
    // 注册表里已经有同名的小物品实例（场景自己直接登记过）：当作「上一次」，这次按更新走，不会撞重复 id。
    // 只认快照里的小物品 id——场景登记的家具不归这里管，绝不能把它们当成「不见了」摘掉
    const itemIds = new Set(reconcileSceneItemsWithHands(state.items, state.hands).items.map((it) => it.instanceId));
    for (const inst of this.geometry.entitiesOf(mapId)) {
      if (itemIds.has(inst.instanceId) && !this.committed.has(inst.instanceId)) this.committed.set(inst.instanceId, inst);
    }
    return this.resync(mapId, null, state, opts);
  }

  /**
   * 提交一次转移：按 latest 重新规划 → persist → 落地。persist 失败、校验失败、token 已提交 / 已取消都不碰几何；
   * 走了动作事务（tx）时由 ActionTransactionController.commitAsync 守住「同一 token 只提交一次」。
   */
  async commit(input: ItemCommitInput): Promise<TypedActionResult<ItemSyncResult>> {
    const replanned = planItemTransfer(input.latest, input.plan.instanceId, input.plan.target, input.plan.options);
    if (!replanned.ok || !replanned.data) return replanned.ok ? { ok: false, reason: 'invalid' } : replanned;
    const plan = replanned.data;
    const run = async (): Promise<TypedActionResult<ItemSyncResult>> => {
      let persisted: TypedActionResult<unknown>;
      try {
        persisted = await input.persist({ items: plan.next.items, hands: plan.next.hands, ...(input.latest.bags ? { bags: input.latest.bags } : {}) });
      } catch (error) {
        // 存档写入抛错 = 这次提交失败（控制器按 token 释放预约），几何和事件一个字不写
        persisted = { ok: false, reason: 'invalid', messageEn: error instanceof Error ? error.message : String(error) };
      }
      if (!persisted.ok) return { ok: false, reason: persisted.reason, messageEn: persisted.messageEn, messageZh: persisted.messageZh };
      try {
        return { ok: true, data: this.apply(input.mapId, input.latest.items, plan.next, input.resolver, input, input.reason ?? 'transfer', input.revision, input.tx?.token ?? 0) };
      } catch (error) {
        // 走到这里是程序错误（定义没登记 / 实例不合法），不是玩家路径：几何 batch 已经整批作废，事件没发
        return { ok: false, reason: 'invalid', messageEn: error instanceof Error ? error.message : String(error) };
      }
    };
    const tx = input.tx;
    if (!tx) return run();
    return tx.controller.commitAsync(tx.actorId, tx.token, tx.commandId ?? `item-transfer:${tx.token}`, run);
  }

  /**
   * 云端合并 / 存档回退 / 读档之后：按最终合法快照一次增量重建（几何 + 附着 + 事件都在一个 batch 里）。
   * reason = 'merge' 时比上一次应用过的 merge 版本旧的结果直接拒绝（旧 revision 不能把挪走 / 删掉的实体带回来）；
   * rollback / repair 本来就可能回到更旧的版本号，不设这道闸。同样的快照再应用一次是空操作（幂等）。
   */
  resync(mapId: string, before: ItemWorldState | null, after: ItemWorldState, opts: ItemResyncOptions): ItemSyncResult | StaleResyncResult {
    if (this.isStaleMerge(opts.reason, opts.revision)) {
      return { skipped: 'stale_revision', appliedRevision: this.mergeRevision, offeredRevision: opts.revision };
    }
    return this.apply(mapId, before?.items ?? null, after, opts.resolver, opts, opts.reason, opts.revision, 0);
  }

  /**
   * 云端合并 / 回退之后整间房一次重建（57 号 §6.1「合并完成按最终合法快照一次增量重建」）：
   * before / after 是 homeRoomGeometrySnapshot 的两份结果（家具 + 小物品），和 afterState 的小物品附着、事件在同一个 batch 里落地。
   * 比上一次应用过的旧的 merge 版本直接拒绝；同样的两份快照再来一次是空操作。
   */
  resyncRoom(
    before: EntityGeometrySnapshot | null,
    after: EntityGeometrySnapshot,
    beforeState: ItemWorldState | null,
    afterState: ItemWorldState,
    opts: ItemResyncOptions,
  ): ItemSyncResult | StaleResyncResult {
    if (this.isStaleMerge(opts.reason, opts.revision)) {
      return { skipped: 'stale_revision', appliedRevision: this.mergeRevision, offeredRevision: opts.revision };
    }
    return this.apply(after.mapId, beforeState?.items ?? null, afterState, opts.resolver, opts, opts.reason, opts.revision, 0, { before, after });
  }

  /** 旧 merge 的闸：只和上一次应用过的 merge 版本比（rollback / repair 本来就可能回到更旧的版本号，不设闸） */
  private isStaleMerge(reason: ItemLocationChangeReason, revision: number): boolean {
    return reason === 'merge' && this.mergeRevision >= 0 && revision < this.mergeRevision;
  }

  /** 卸载这张图：注册表里的小物品实例和附着全部清掉，之后不再有它们的碰撞体；存档一个字不动 */
  unload(mapId: string): { readonly removed: number; readonly evicted: readonly string[] } {
    const ids = [...this.committed.values()].filter((inst) => inst.mapId === mapId).map((inst) => inst.instanceId);
    const removed = this.geometry.batch(() => {
      let n = 0;
      for (const id of ids) if (this.geometry.unregisterEntity(id)) n += 1;
      return n;
    });
    const evicted = this.opts.attachments?.clear() ?? [];
    for (const id of ids) this.committed.delete(id);
    this.attached.clear();
    this.lastItems = [];
    this.revision = -1;
    this.mergeRevision = -1;
    return { removed, evicted };
  }

  /**
   * 不变量检查（测试 / 诊断，只读）：注册表里这张图上的小物品必须和存档一致——
   * 快照里没有的不能有（幽灵），不在地面上的不能有地面碰撞体，物理位置要和存档一样，同一件不能出现在两张地图上。
   */
  audit(mapId: string, state: ItemWorldState): ItemGeometryAudit {
    const registry = this.geometry.registry;
    const expected = new Map<string, ReturnType<typeof physicalLocationOf>>();
    for (const item of reconcileSceneItemsWithHands(state.items, state.hands).items) {
      if (defaultHasGeometry(item)) expected.set(item.instanceId, physicalLocationOf(item.location));
    }
    const ghosts: string[] = [];
    const misplaced: string[] = [];
    const colliding: string[] = [];
    const doubled: string[] = [];
    const seen = new Set<string>();
    for (const inst of registry.listInstances(mapId)) {
      if (!this.known.has(inst.instanceId)) continue;
      if (seen.has(inst.instanceId)) doubled.push(inst.instanceId);
      seen.add(inst.instanceId);
      const want = expected.get(inst.instanceId);
      if (want === undefined) {
        ghosts.push(inst.instanceId);
        continue;
      }
      const resolved = registry.getResolved(inst.instanceId);
      if (!resolved) continue;
      if (resolved.location !== want) misplaced.push(inst.instanceId);
      if (want !== 'floor' && resolved.colliders.length > 0) colliding.push(inst.instanceId);
    }
    for (const id of expected.keys()) {
      const resolved = registry.getResolved(id);
      if (resolved && resolved.mapId !== mapId) doubled.push(id);
    }
    return { ghosts, misplaced, colliding, doubled, ok: ghosts.length + misplaced.length + colliding.length + doubled.length === 0 };
  }

  private apply(
    mapId: string,
    beforeItems: readonly SceneItemInstance[] | null,
    after: ItemWorldState,
    resolver: ItemPlacementResolver,
    applyOpts: ItemApplyOptions,
    reason: ItemLocationChangeReason,
    revision: number,
    token: number,
    room?: { readonly before: EntityGeometrySnapshot | null; readonly after: EntityGeometrySnapshot },
  ): ItemSyncResult {
    const repaired = reconcileSceneItemsWithHands(after.items, after.hands);
    const items = repaired.items;
    for (const item of items) this.known.add(item.instanceId);
    const snapshot = sceneItemsSnapshot(items, {
      ...resolver,
      mapId,
      previousOf: (id) => this.committed.get(id)?.transform,
    });
    // 按 id 推断出来的小物品定义（item_<id>）第一次见到就地登记成 none；显式指向的定义必须已经存在，缺了就在调用方自己的栈里报错
    for (const inst of snapshot.instances) {
      if (this.geometry.registry.resolveDefinition(inst.defId)) continue;
      if (inst.defId.startsWith(ITEM_GEOMETRY_DEF_PREFIX)) this.geometry.registerDefinition(sceneItemGeometryDef(inst.defId));
      else throw new Error(`ItemLocationSync: GeometryDef "${inst.defId}" for item "${inst.instanceId}" is not registered`);
    }
    // 整间房（家具 + 小物品）和小物品自己都在这一个 batch 里落地：一个 runtime commit，中间没有任何读者看到半批
    const applied = this.geometry.batch(() => {
      let count = 0;
      if (room) {
        count += applyEntityResync(this.geometry, planEntityResync(room.before, room.after));
        // 家具那一批已经把小物品实例写过一次：以它为准（删掉的摘掉、其余换成新实例），下面只补它没写的
        const live = new Set(room.after.instances.map((inst) => inst.instanceId));
        for (const id of [...this.committed.keys()]) {
          if (this.known.has(id) && !live.has(id)) this.committed.delete(id);
        }
        for (const inst of room.after.instances) {
          if (this.known.has(inst.instanceId)) this.committed.set(inst.instanceId, inst);
        }
      }
      // before 只取这个同步器经手的小物品（known），场景自己登记的家具不在它的管辖范围里
      const mine = [...this.committed.values()].filter(
        (inst) => this.known.has(inst.instanceId) && (inst.mapId === mapId || snapshot.instances.some((s) => s.instanceId === inst.instanceId)),
      );
      const plan = planEntityResync({ mapId, instances: mine }, { mapId, instances: snapshot.instances });
      count += applyEntityResync(this.geometry, plan);
      for (const op of plan.ops) {
        if (op.op === 'remove') this.committed.delete(op.instanceId);
        else this.committed.set(op.instance.instanceId, op.instance);
      }
      return count;
    });
    // 没有变化的小物品也要进 committed（它们就是这份快照里的实例），卸载 / 下一次重建才知道要摘哪些
    for (const inst of snapshot.instances) if (!this.committed.has(inst.instanceId)) this.committed.set(inst.instanceId, inst);
    this.syncAttachments(mapId, items, after.bags, applyOpts, token);
    const changes = beforeItems ? diffItemLocations(beforeItems, items) : [];
    const stamp = { ownerId: this.opts.ownerId, mapId, reason, revision, at: this.now() };
    for (const change of changes) publishItemLocationChange(this.events, change, stamp);
    this.lastItems = items;
    if (revision >= 0) this.revision = revision;
    if (reason === 'merge' && revision >= 0) this.mergeRevision = revision;
    return { applied, changes, repairs: repaired.repairs, unresolved: snapshot.unresolved };
  }

  /** 附着簿是快照的投影：全部摘掉再按快照重挂（件数很少，不做增量猜测） */
  private syncAttachments(mapId: string, items: readonly SceneItemInstance[], bags: readonly BagInstance[] | undefined, opts: ItemApplyOptions, token: number): void {
    const board = this.opts.attachments;
    if (!board) return;
    const points = opts.points ?? (opts.anchors ? [...itemAttachmentsOfAnchors(opts.anchors, mapId), ...homeRackAttachmentPoints(mapId)] : undefined);
    if (points) board.rebuildItemPoints(points);
    for (const id of this.attached) {
      const at = board.attachmentOf(id);
      if (at) board.detachItem(at.pointId, at.index, id);
    }
    this.attached.clear();
    for (const item of items) {
      const loc = item.location;
      if (loc.kind !== 'anchor' && loc.kind !== 'container') continue;
      const pointId = loc.kind === 'anchor' ? `${objectRefKey(loc.owner)}#${loc.anchorId}` : `${objectRefKey(loc.owner)}#inside`;
      if (!board.itemPoint(pointId)) continue;
      const siblings = loc.kind === 'anchor' ? itemsAtAnchor(items, loc.owner, loc.anchorId) : itemsInContainer(items, loc.owner);
      const index = siblings.findIndex((s) => s.instanceId === item.instanceId);
      if (index >= 0 && board.attachItem(pointId, index, item.instanceId, token)) this.attached.add(item.instanceId);
    }
    for (const bag of bags ?? []) {
      if (bag.location.kind !== 'home_rack') continue;
      const hook = itemAttachmentOfHook(bag.location.hookIndex ?? 0, bag.location.rackId, mapId);
      if (board.itemPoint(hook.id) && board.attachItem(hook.id, 0, bag.instanceId, token)) this.attached.add(bag.instanceId);
    }
  }
}

function defaultHasGeometry(item: SceneItemInstance): boolean {
  return defaultItemGeometryDefId(item) !== undefined;
}
