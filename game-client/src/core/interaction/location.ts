/**
 * 小物品唯一位置与容器不变量（纯逻辑，零 DOM 依赖）。
 *
 * 不变量：
 * 1. 每件小物品实例有唯一 instanceId，且任意时刻只处于一个 ItemLocation；
 * 2. 容器内容完全由 location 推导，不维护第二套容易分叉的库存列表；
 * 3. 禁止自包含、循环嵌套、容量超限与悬空锚点；
 * 4. 移动/移除承载小物品的家具时，子物品跟随锚点或转入安全位置，永不丢失。
 */
import { HOME_WORLD_MAX_X, HOME_WORLD_MIN_X, ROOM_H, WALL_ROWS, CELL, zoneForX, type HomeZoneId } from '../home/room';
import type { EntityPhysicalLocation, EntityTransform, GeometryInstance } from '../scene/navigation/entityGeometry';
import { itemGeometryRef } from '../scene/navigation/itemGeometryRef';
import type { Vec2 } from '../home/roomNav';
import type { PhysicalInventoryState } from '../../../../shared/inventory/inventory';
import { sceneItemInHandSlot } from '../../../../shared/inventory/inventory';
import {
  HOME_BUILT_IN_ANCHORS,
  SCENE_ITEM_DEF_MAP,
  objectRefKey,
  sameObjectRef,
  type AnchorSpec,
  type ItemLocation,
  type ObjectRef,
  type SceneItemInstance,
} from './object';

export const TOYBOX_OWNER: ObjectRef = { kind: 'builtin', id: 'bedroom_toybox' };
export const TOYBOX_MAX_CAPACITY = 6;

const FLOOR_Y_MIN = WALL_ROWS * CELL + 18;
const FLOOR_Y_MAX = ROOM_H - 12;

export function clampWorldFloor(x: number, y: number): { x: number; y: number; zoneId: HomeZoneId } {
  const cx = Math.round(Math.max(HOME_WORLD_MIN_X + 20, Math.min(HOME_WORLD_MAX_X - 20, Number.isFinite(x) ? x : -240)));
  const cy = Math.round(Math.max(FLOOR_Y_MIN, Math.min(FLOOR_Y_MAX, Number.isFinite(y) ? y : 306)));
  return { x: cx, y: cy, zoneId: zoneForX(cx) };
}

/** 卧室初始小物品实例（首次进入或旧档补齐时使用，幂等且 ID 稳定） */
export function defaultBedroomItems(): SceneItemInstance[] {
  return [
    {
      instanceId: 'bi_teddy_1',
      defId: 'teddy_bear',
      location: { kind: 'anchor', owner: { kind: 'builtin', id: 'bedroom_bed' }, anchorId: 'bed_top' },
      state: {},
    },
    {
      instanceId: 'bi_bunny_1',
      defId: 'white_bunny',
      location: { kind: 'anchor', owner: { kind: 'builtin', id: 'bedroom_bed' }, anchorId: 'bed_top' },
      state: {},
    },
    {
      instanceId: 'bi_ball_1',
      defId: 'bouncy_ball',
      location: { kind: 'floor', zoneId: 'bedroom', x: -288, y: 318 },
      state: {},
    },
    {
      instanceId: 'bi_book_1',
      defId: 'story_book',
      location: { kind: 'anchor', owner: { kind: 'builtin', id: 'bedroom_nightstand' }, anchorId: 'top' },
      state: { page: 0 },
    },
    {
      instanceId: 'bi_music_1',
      defId: 'music_box',
      location: { kind: 'anchor', owner: { kind: 'builtin', id: 'bedroom_nightstand' }, anchorId: 'top' },
      state: { playing: false },
    },
    {
      instanceId: 'bi_block_1',
      defId: 'block_red',
      location: { kind: 'floor', zoneId: 'bedroom', x: -202, y: 322 },
      state: {},
    },
    {
      instanceId: 'bi_block_2',
      defId: 'block_blue',
      location: { kind: 'floor', zoneId: 'bedroom', x: -184, y: 322 },
      state: {},
    },
    {
      instanceId: 'bi_block_3',
      defId: 'block_yellow',
      location: { kind: 'container', owner: { kind: 'builtin', id: 'bedroom_toybox' }, slotId: 'slot_0' },
      state: {},
    },
    {
      instanceId: 'bi_block_4',
      defId: 'block_pink',
      location: { kind: 'container', owner: { kind: 'builtin', id: 'bedroom_toybox' }, slotId: 'slot_1' },
      state: {},
    },
  ];
}

/** 单一事实来源：从 location 推导某个容器当前包含的小物品 */
export function itemsInContainer(items: readonly SceneItemInstance[], owner: ObjectRef): SceneItemInstance[] {
  return items.filter((it) => it.location.kind === 'container' && sameObjectRef(it.location.owner, owner));
}

export function itemsAtAnchor(
  items: readonly SceneItemInstance[],
  owner: ObjectRef,
  anchorId: string,
): SceneItemInstance[] {
  return items.filter(
    (it) =>
      it.location.kind === 'anchor' &&
      sameObjectRef(it.location.owner, owner) &&
      it.location.anchorId === anchorId,
  );
}

export function itemInHand(
  items: readonly SceneItemInstance[],
  actorId: 'player' | 'pet',
  slot: 'left' | 'right' = 'right',
): SceneItemInstance | undefined {
  return items.find(
    (it) => it.location.kind === 'hand' && it.location.actorId === actorId && it.location.slot === slot,
  );
}

export function isContainerFull(
  items: readonly SceneItemInstance[],
  owner: ObjectRef,
  capacity = TOYBOX_MAX_CAPACITY,
  excludeInstanceId?: string,
): boolean {
  const count = items.filter(
    (it) =>
      it.instanceId !== excludeInstanceId &&
      it.location.kind === 'container' &&
      sameObjectRef(it.location.owner, owner),
  ).length;
  return count >= capacity;
}

export function nextContainerSlot(
  items: readonly SceneItemInstance[],
  owner: ObjectRef,
  capacity = TOYBOX_MAX_CAPACITY,
  excludeInstanceId?: string,
): string | null {
  const used = new Set(
    items
      .filter(
        (it) =>
          it.instanceId !== excludeInstanceId &&
          it.location.kind === 'container' &&
          sameObjectRef(it.location.owner, owner),
      )
      .map((it) => (it.location.kind === 'container' ? it.location.slotId : '')),
  );
  for (let i = 0; i < capacity; i++) {
    const slot = `slot_${i}`;
    if (!used.has(slot)) return slot;
  }
  return null;
}

/**
 * 校验并修复小物品列表：
 * - 去重 instanceId，过滤未知 defId；
 * - 禁止指向自身或其它小物品嵌套；
 * - 校验容量上限；
 * - 失效的家具锚点安全修复到卧室地板，防止物品消失。
 */
export function validateAndRepairSceneItems(
  raw: readonly SceneItemInstance[] | null | undefined,
  validFurnitureIds: ReadonlySet<string>,
): SceneItemInstance[] {
  if (!Array.isArray(raw) || raw.length === 0) return defaultBedroomItems();

  const validBuiltins = new Set(HOME_BUILT_IN_ANCHORS.map((a) => a.owner.id));
  const seen = new Set<string>();
  const containerCounts = new Map<string, number>();
  const handUsed = new Set<string>();
  const out: SceneItemInstance[] = [];

  const safeFloorFallback = (idx: number): ItemLocation => ({
    kind: 'floor',
    zoneId: 'bedroom',
    x: -292 + (idx % 5) * 28,
    y: 318 - Math.floor(idx / 5) * 14,
  });

  for (const entry of raw) {
    if (!entry || typeof entry.instanceId !== 'string' || !entry.instanceId) continue;
    if (seen.has(entry.instanceId)) continue;
    if (!SCENE_ITEM_DEF_MAP.has(entry.defId)) continue;
    seen.add(entry.instanceId);

    let loc = entry.location;
    let repaired: ItemLocation | null = null;

    if (!loc || typeof loc !== 'object') {
      repaired = safeFloorFallback(out.length);
    } else if (loc.kind === 'floor') {
      const clamped = clampWorldFloor(loc.x, loc.y);
      repaired = { kind: 'floor', zoneId: clamped.zoneId, x: clamped.x, y: clamped.y };
    } else if (loc.kind === 'anchor') {
      const owner = loc.owner;
      const validOwner =
        owner &&
        ((owner.kind === 'builtin' && validBuiltins.has(owner.id)) ||
          (owner.kind === 'furniture' && validFurnitureIds.has(owner.id)));
      repaired = validOwner
        ? { kind: 'anchor', owner: { kind: owner.kind, id: owner.id }, anchorId: String(loc.anchorId || 'top') }
        : safeFloorFallback(out.length);
    } else if (loc.kind === 'container') {
      const owner = loc.owner;
      const validOwner =
        owner &&
        owner.kind !== 'item' &&
        ((owner.kind === 'builtin' && owner.id === 'bedroom_toybox') ||
          (owner.kind === 'furniture' && validFurnitureIds.has(owner.id)));
      if (validOwner) {
        const key = `${owner.kind}:${owner.id}`;
        const cur = containerCounts.get(key) ?? 0;
        if (cur < TOYBOX_MAX_CAPACITY) {
          containerCounts.set(key, cur + 1);
          repaired = {
            kind: 'container',
            owner: { kind: owner.kind, id: owner.id },
            slotId: typeof loc.slotId === 'string' && loc.slotId ? loc.slotId : `slot_${cur}`,
          };
        } else {
          repaired = safeFloorFallback(out.length);
        }
      } else {
        repaired = safeFloorFallback(out.length);
      }
    } else if (loc.kind === 'hand') {
      const actorId = loc.actorId === 'pet' ? 'pet' : 'player';
      const slot = loc.slot === 'left' ? 'left' : 'right';
      const hKey = `${actorId}:${slot}`;
      if (!handUsed.has(hKey)) {
        handUsed.add(hKey);
        repaired = { kind: 'hand', actorId, slot };
      } else {
        repaired = safeFloorFallback(out.length);
      }
    } else if (loc.kind === 'storage') {
      repaired = { kind: 'storage' };
    } else {
      repaired = safeFloorFallback(out.length);
    }

    const cleanState: Record<string, boolean | number | string> = {};
    if (entry.state && typeof entry.state === 'object') {
      for (const [k, v] of Object.entries(entry.state)) {
        if (k.length > 24) continue;
        if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) cleanState[k] = v;
        else if (typeof v === 'string') cleanState[k] = v.slice(0, 32);
      }
    }

    out.push({
      instanceId: entry.instanceId,
      defId: entry.defId,
      location: repaired,
      state: cleanState,
    });
  }

  // 补齐缺失的默认卧室小物品（不覆盖已存在的任何实例，并严格遵守容器 6 件容量上限）
  for (const defItem of defaultBedroomItems()) {
    if (!seen.has(defItem.instanceId)) {
      let nextLoc = defItem.location;
      if (nextLoc.kind === 'container') {
        const key = `${nextLoc.owner.kind}:${nextLoc.owner.id}`;
        const cur = containerCounts.get(key) ?? 0;
        if (cur < TOYBOX_MAX_CAPACITY) {
          containerCounts.set(key, cur + 1);
          nextLoc = { ...nextLoc, slotId: `slot_${cur}` };
        } else {
          nextLoc = safeFloorFallback(out.length);
        }
      }
      out.push({ ...defItem, location: nextLoc });
      seen.add(defItem.instanceId);
    }
  }

  return out;
}

/** 移除一件家具前，将停放在它上面或里面的小物品安全迁移到卧室地板，绝不丢失 */
export function relocateItemsOnFurnitureRemoved(
  items: readonly SceneItemInstance[],
  furnitureInstanceId: string,
): SceneItemInstance[] {
  let movedIdx = 0;
  return items.map((it) => {
    const onRemoved =
      (it.location.kind === 'anchor' || it.location.kind === 'container') &&
      it.location.owner.kind === 'furniture' &&
      it.location.owner.id === furnitureInstanceId;
    if (!onRemoved) return it;
    const x = -288 + (movedIdx % 4) * 26;
    const y = 316 - Math.floor(movedIdx / 4) * 14;
    movedIdx += 1;
    return {
      ...it,
      location: { kind: 'floor', zoneId: 'bedroom', x, y },
    };
  });
}

export interface ResolvedItemPose {
  x: number;
  y: number;
  visible: boolean;
  inContainer: boolean;
  inHand: boolean;
  stackIndex: number;
}

/**
 * 统一解析小物品在 SVG 世界中的绘制与命中坐标（渲染层和命中检测共用）。
 * 支持按容器实例（isContainerOpen）独立判定开合可见性，多箱子互不串态（§18.3 / T43）。
 */
export function resolveItemWorldPose(
  item: SceneItemInstance,
  allItems: readonly SceneItemInstance[],
  anchors: readonly AnchorSpec[],
  playerPos: { x: number; y: number; facing: 1 | -1 },
  petPos: { x: number; y: number },
  toyboxOpen: boolean | ((owner: ObjectRef) => boolean),
): ResolvedItemPose {
  const loc = item.location;
  if (loc.kind === 'storage') {
    return { x: -156, y: 280, visible: false, inContainer: true, inHand: false, stackIndex: 0 };
  }
  if (loc.kind === 'hand') {
    if (loc.actorId === 'pet') {
      return { x: petPos.x + 14, y: petPos.y - 16, visible: true, inContainer: false, inHand: true, stackIndex: 0 };
    }
    const dir = playerPos.facing;
    const handOffsetX = loc.slot === 'left' ? -18 * dir : 18 * dir;
    return {
      x: playerPos.x + handOffsetX,
      y: playerPos.y - 34,
      visible: true,
      inContainer: false,
      inHand: true,
      stackIndex: 0,
    };
  }
  if (loc.kind === 'container') {
    const anchor = anchors.find((a) => sameObjectRef(a.owner, loc.owner) && a.kind === 'container');
    const siblings = itemsInContainer(allItems, loc.owner);
    const idx = Math.max(0, siblings.findIndex((s) => s.instanceId === item.instanceId));
    const bx = anchor?.x ?? -156;
    const by = anchor?.y ?? 282;
    const isOpen = typeof toyboxOpen === 'function' ? toyboxOpen(loc.owner) : toyboxOpen;
    // 打开箱盖时露出箱内小物品便于直接点拿/拖出
    const ox = ((idx % 3) - 1) * 16;
    const oy = -16 - Math.floor(idx / 3) * 12;
    return {
      x: bx + ox,
      y: by + oy,
      visible: isOpen,
      inContainer: true,
      inHand: false,
      stackIndex: idx,
    };
  }
  if (loc.kind === 'anchor') {
    const anchor = anchors.find((a) => sameObjectRef(a.owner, loc.owner) && a.anchorId === loc.anchorId);
    const siblings = itemsAtAnchor(allItems, loc.owner, loc.anchorId);
    const idx = Math.max(0, siblings.findIndex((s) => s.instanceId === item.instanceId));
    const bx = anchor?.x ?? -232;
    const by = anchor?.y ?? 250;
    const isBlock = item.defId.startsWith('block_');
    if (isBlock) {
      const priorBlocks = siblings.slice(0, idx).filter((s) => s.defId.startsWith('block_')).length;
      return {
        x: bx + (siblings.length > 1 && priorBlocks === 0 ? -10 : 0),
        y: by - priorBlocks * 13,
        visible: true,
        inContainer: false,
        inHand: false,
        stackIndex: priorBlocks,
      };
    }
    const spread = siblings.length <= 1 ? 0 : (idx - (siblings.length - 1) * 0.5) * 30;
    return {
      x: bx + spread,
      y: by,
      visible: true,
      inContainer: false,
      inHand: false,
      stackIndex: idx,
    };
  }
  // floor：邻近积木自动轻度堆叠（简易堆叠反馈）
  const isBlock = item.defId.startsWith('block_');
  if (isBlock) {
    const nearby = allItems.filter(
      (other) =>
        other.defId.startsWith('block_') &&
        other.location.kind === 'floor' &&
        Math.hypot(other.location.x - loc.x, other.location.y - loc.y) <= 18,
    );
    const stackIndex = Math.max(0, nearby.findIndex((n) => n.instanceId === item.instanceId));
    return {
      x: loc.x,
      y: loc.y - stackIndex * 13,
      visible: true,
      inContainer: false,
      inHand: false,
      stackIndex,
    };
  }
  return {
    x: loc.x,
    y: loc.y,
    visible: true,
    inContainer: false,
    inHand: false,
    stackIndex: 0,
  };
}

// ───────────────────── 57 号 R5 / §6.1：位置变化、权威归一化、几何落点 ─────────────────────
// 地面 → 手 → 表面 → 容器 → 收纳 → 地面是同一条位置变更路径：这里只放和存档形状无关的纯逻辑
// （怎么比较、怎么按权威 physical 归一化、怎么把 ItemLocation 翻译成实体几何的落点）；
// 真正把几何和事件落地的事务在 core/scene/containerTransfer.ts。

/** ItemLocation 的位置类型 → 实体几何的物理位置：家具表面上的锚点算 surface，其余同名（storage = 收起来了，不在世界里） */
export function physicalLocationOf(loc: ItemLocation): EntityPhysicalLocation {
  switch (loc.kind) {
    case 'floor':
      return 'floor';
    case 'anchor':
      return 'surface';
    case 'container':
      return 'container';
    case 'hand':
      return 'hand';
    default:
      return 'storage';
  }
}

/**
 * 一件小物品「落在世界的哪儿」的身份：同类型、同归属、同锚点 / 同手槽 / 同地面坐标。
 * 容器里的格号（slotId）不算——在同一个箱子里换格不是搬动，几何和事件都不该为它动；
 * 地板的 zoneId 由 x 推导（zoneForX），也不单独算。
 */
export function itemPlacementKey(loc: ItemLocation): string {
  switch (loc.kind) {
    case 'floor':
      return `floor:${loc.x},${loc.y}`;
    case 'anchor':
      return `anchor:${objectRefKey(loc.owner)}:${loc.anchorId}`;
    case 'container':
      return `container:${objectRefKey(loc.owner)}`;
    case 'hand':
      return `hand:${loc.actorId}:${loc.slot}`;
    default:
      return 'storage';
  }
}

/** 两份位置是不是同一个落点（见 itemPlacementKey） */
export function sameItemPlacement(a: ItemLocation, b: ItemLocation): boolean {
  return itemPlacementKey(a) === itemPlacementKey(b);
}

/** 这个位置归谁「拿着」：表面 / 容器的拥有者、手的主人；地面和收纳没有拿着的人（null） */
export function holderOf(loc: ItemLocation): ObjectRef | null {
  switch (loc.kind) {
    case 'anchor':
    case 'container':
      return loc.owner;
    case 'hand':
      return { kind: 'actor', id: loc.actorId };
    default:
      return null;
  }
}

/** 一次合法的位置变化：同一个实例（instanceId / defId 都不变），落点变了 */
export interface ItemLocationChange {
  readonly instanceId: string;
  readonly defId: string;
  readonly from: ItemLocation;
  readonly to: ItemLocation;
  /** 变化后的物理位置：实体几何按它激活 / 停用地面碰撞 */
  readonly physical: EntityPhysicalLocation;
  /** 幂等键的主体 `<实例>:<原落点>><新落点>`；领域事件 id 再拼上提交戳（reason@revision） */
  readonly key: string;
}

export function itemLocationChange(instanceId: string, defId: string, from: ItemLocation, to: ItemLocation): ItemLocationChange {
  return {
    instanceId,
    defId,
    from,
    to,
    physical: physicalLocationOf(to),
    key: `${instanceId}:${itemPlacementKey(from)}>${itemPlacementKey(to)}`,
  };
}

function isObjectRefLike(v: unknown): v is ObjectRef {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return (o.kind === 'builtin' || o.kind === 'furniture' || o.kind === 'item' || o.kind === 'actor') && typeof o.id === 'string' && o.id.length > 0;
}

/** 位置是否结构完整（进同步之前的一道闸：缺字段的位置不是合法落点，先按 validateAndRepairSceneItems 修，不在这里猜） */
export function isWellFormedLocation(loc: unknown): loc is ItemLocation {
  if (!loc || typeof loc !== 'object') return false;
  const l = loc as Record<string, unknown>;
  switch (l.kind) {
    case 'floor':
      return typeof l.x === 'number' && Number.isFinite(l.x) && typeof l.y === 'number' && Number.isFinite(l.y);
    case 'anchor':
      return isObjectRefLike(l.owner) && typeof l.anchorId === 'string' && l.anchorId.length > 0;
    case 'container':
      return isObjectRefLike(l.owner) && typeof l.slotId === 'string';
    case 'hand':
      return (l.actorId === 'player' || l.actorId === 'pet') && (l.slot === 'left' || l.slot === 'right');
    case 'storage':
      return true;
    default:
      return false;
  }
}

/**
 * 两份快照之间的位置变化：只列「两边都在、落点不一样」的实例，按 after 的顺序。
 * 新增 / 删除不是位置变化（由 planEntityResync 的 upsert / remove 表达）；
 * 同一个 id 换了 defId 也不是位置变化（那是另一个东西占了同一个 id，按删除 + 新增处理）。
 */
export function diffItemLocations(
  before: readonly SceneItemInstance[],
  after: readonly SceneItemInstance[],
): ItemLocationChange[] {
  const prev = new Map(before.map((it) => [it.instanceId, it] as const));
  const out: ItemLocationChange[] = [];
  for (const item of after) {
    const old = prev.get(item.instanceId);
    if (!old || old.defId !== item.defId) continue;
    if (sameItemPlacement(old.location, item.location)) continue;
    out.push(itemLocationChange(item.instanceId, item.defId, old.location, item.location));
  }
  return out;
}

/** 房间 id（`<characterId>:home`）→ 这张地图的 id（home）：小物品在哪张地图由它所在的场景容器推导，不另存字段 */
export function mapIdOfRoomId(roomId: string): string {
  const i = roomId.lastIndexOf(':');
  return i >= 0 ? roomId.slice(i + 1) : roomId;
}

/** 权威归一化的结果：修复后的列表（没有不一致时就是传入的数组）+ 逐条修复 */
export interface HandsReconcile {
  readonly items: readonly SceneItemInstance[];
  readonly repairs: readonly ItemLocationChange[];
}

/**
 * 57 号 §6.1「权威 physical 决定真实唯一位置」：physical 的手槽引用着哪件小物品，那它就只能在那只手里。
 * - 手槽引用 scene_item X → X 的位置改成 hand(player, 槽)，不管 sceneItems 里写的是什么（在箱子里 / 在地上 / 在另一只手）；
 * - sceneItems 里声称在这只手里、但这只手引用的是另一件 scene_item → 它让位，安全落回卧室地板
 *   （和 validateAndRepairSceneItems / relocateItemsOnFurnitureRemoved 同一套回落地，绝不丢）；
 * - 手槽空着，或者拿着包 / 魔杖 / 伞：sceneItems 的 hand 位置照旧成立——旧客户端从没写过手槽引用，不能把玩家手里的东西当成幽灵。
 *   「手里有魔法棒还能不能再拿玩具」是拿取时的前置条件（containerTransfer.planItemTransfer），不是位置不变量；
 * - 宠物手没有实体槽，不参与。
 * 不改输入；没有要修的返回原来的数组引用（调用方按引用判断要不要重写存档）。
 */
export function reconcileSceneItemsWithHands(
  items: readonly SceneItemInstance[],
  hands: PhysicalInventoryState['hands'],
): HandsReconcile {
  const claimed = new Map<'left' | 'right', string>();
  for (const slot of ['left', 'right'] as const) {
    const held = sceneItemInHandSlot(slot === 'left' ? hands.left_hand : hands.right_hand);
    if (held) claimed.set(slot, held);
  }
  let movedIdx = 0;
  const repairs: ItemLocationChange[] = [];
  const next = items.map((it): SceneItemInstance => {
    const loc = it.location;
    if (loc.kind === 'hand' && loc.actorId === 'player') {
      const holder = claimed.get(loc.slot);
      if (holder === undefined || holder === it.instanceId) return it;
      // 这只手是别的 scene_item 的：它让位
      const x = -288 + (movedIdx % 4) * 26;
      const y = 316 - Math.floor(movedIdx / 4) * 14;
      movedIdx += 1;
      const to: ItemLocation = { kind: 'floor', zoneId: 'bedroom', x, y };
      repairs.push(itemLocationChange(it.instanceId, it.defId, loc, to));
      return { ...it, location: to };
    }
    if (loc.kind === 'hand') return it;
    for (const slot of ['left', 'right'] as const) {
      if (claimed.get(slot) !== it.instanceId) continue;
      const to: ItemLocation = { kind: 'hand', actorId: 'player', slot };
      repairs.push(itemLocationChange(it.instanceId, it.defId, loc, to));
      return { ...it, location: to };
    }
    return it;
  });
  return repairs.length > 0 ? { items: next, repairs } : { items, repairs };
}

/** 收起来的小物品在实体几何里的记录点（画面外）：和 resolveItemWorldPose 画收纳物用的是同一个点 */
export const ITEM_STORAGE_ORIGIN: Vec2 = { x: -156, y: 280 };

/** 解析小物品落点时要问外界的几件事（都是只读查询；不传就沿用上一次的变换） */
export interface ItemPlacementResolver {
  readonly mapId: string;
  /** 小物品的几何定义 id；默认 itemGeometryRef(SceneItemDef)，不认识的 defId 没有几何；返回 undefined = 这件没有世界几何 */
  readonly defIdOf?: (item: SceneItemInstance) => string | undefined;
  /** 表面锚点 / 容器在世界里的点（collectRoomAnchors 的结果）；找不到返回 undefined */
  readonly anchorAt?: (owner: ObjectRef, anchorId: string, kind: 'surface' | 'container') => Vec2 | undefined;
  /** 手的主人此刻的脚点：只给手里的记录一个「最后已知位置」（手里的小物品没有地面碰撞，不随每帧移动重写注册表） */
  readonly holderAt?: (actorId: 'player' | 'pet', slot: 'left' | 'right') => Vec2 | undefined;
  /** 这件物品上一次落进几何的变换（锚点 / 手的位置解析不到时沿用它的位置、旋转、缩放） */
  readonly previousOf?: (instanceId: string) => EntityTransform | undefined;
}

/** 默认的几何定义 id：SceneItemDef 上显式写的 geometryRef，没有就 item_<defId>；不在 SCENE_ITEM_DEF_MAP 里的 defId 没有几何 */
export function defaultItemGeometryDefId(item: SceneItemInstance): string | undefined {
  const def = SCENE_ITEM_DEF_MAP.get(item.defId);
  return def ? itemGeometryRef(def) : undefined;
}

export interface ItemPlacement {
  readonly instance: GeometryInstance;
  /** 落点是否解析到了明确的点；false = 锚点 / 容器找不到或手的位置未知，沿用了上一次的变换（物理位置仍然是对的，照样没有地面碰撞） */
  readonly resolved: boolean;
}

/**
 * 一件小物品在实体几何里的记录：实例 id 就是它的 instanceId（同一个小物品永远只有这一条），
 * location 是 ItemLocation 翻译过来的物理位置——只有 floor 才有地面碰撞，手 / 表面 / 容器 / 收纳都是零地面碰撞；
 * state 原样带上（页码、播放中）。没有几何定义的物品返回 null（不登记）。
 */
export function sceneItemPlacement(item: SceneItemInstance, r: ItemPlacementResolver): ItemPlacement | null {
  const defId = (r.defIdOf ?? defaultItemGeometryDefId)(item);
  if (!defId) return null;
  const loc = item.location;
  const previous = r.previousOf?.(item.instanceId);
  let point: Vec2 | undefined;
  let resolved = true;
  switch (loc.kind) {
    case 'floor':
      point = { x: loc.x, y: loc.y };
      break;
    case 'anchor':
      point = r.anchorAt?.(loc.owner, loc.anchorId, 'surface');
      resolved = point !== undefined;
      break;
    case 'container':
      point = r.anchorAt?.(loc.owner, 'inside', 'container');
      resolved = point !== undefined;
      break;
    case 'hand':
      point = r.holderAt?.(loc.actorId, loc.slot);
      resolved = point !== undefined;
      break;
    default:
      point = ITEM_STORAGE_ORIGIN;
  }
  const at = point ?? (previous ? { x: previous.x, y: previous.y } : ITEM_STORAGE_ORIGIN);
  return {
    instance: {
      instanceId: item.instanceId,
      defId,
      mapId: r.mapId,
      transform: {
        x: at.x,
        y: at.y,
        rotation: previous?.rotation ?? 0,
        scaleX: previous?.scaleX ?? 1,
        scaleY: previous?.scaleY ?? 1,
      },
      location: physicalLocationOf(loc),
      state: item.state,
    },
    resolved,
  };
}

export interface ItemSnapshot {
  readonly instances: readonly GeometryInstance[];
  /** 落点没解析到的实例 id（锚点 / 容器找不到、手的位置未知）：记录仍然登记，只是沿用了上一次的变换 */
  readonly unresolved: readonly string[];
}

/** 一份小物品快照 → 实体几何实例（每件一条：地面 / 表面 / 容器 / 手 / 收纳都有记录，物理位置跟着 ItemLocation） */
export function sceneItemsSnapshot(items: readonly SceneItemInstance[], r: ItemPlacementResolver): ItemSnapshot {
  const instances: GeometryInstance[] = [];
  const unresolved: string[] = [];
  for (const item of items) {
    const placement = sceneItemPlacement(item, r);
    if (!placement) continue;
    instances.push(placement.instance);
    if (!placement.resolved) unresolved.push(item.instanceId);
  }
  return { instances, unresolved };
}
