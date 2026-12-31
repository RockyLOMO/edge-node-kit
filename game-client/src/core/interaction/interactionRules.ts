/**
 * 秘密小屋统一交互规则引擎（纯逻辑，零 DOM 依赖）。
 *
 * 原则：
 * - canDropItem / resolveDropItem 与真正提交共用一套校验，绝不让预览和提交分叉；
 * - 点击拿起后再点目标，与拖拽释放走同一条校验与提交路径；
 * - 未拥有服饰绝不可通过拖拽或快捷操作穿戴解锁；
 * - 积木自动堆叠计数用于自然英语数数。
 */
import { isFreeToUse } from '../../../../shared/actor/clothing';
import type { ItemDef } from '../types';
import {
  clampWorldFloor,
  isContainerFull,
  itemInHand,
  itemsAtAnchor,
  itemsInContainer,
  nextContainerSlot,
  TOYBOX_MAX_CAPACITY,
} from './location';
import {
  isFreelyPlaceableSmallItem,
  SCENE_ITEM_DEF_MAP,
  sameObjectRef,
  type AnchorSpec,
  type ItemLocation,
  type ObjectRef,
  type SceneItemInstance,
} from './object';

export type DropTarget =
  | { kind: 'actor'; actorId: 'player' | 'pet'; slot?: 'left' | 'right' }
  | { kind: 'container'; owner: ObjectRef; capacity?: number }
  | { kind: 'surface'; owner: ObjectRef; anchorId: string; capacity?: number }
  | { kind: 'floor'; x: number; y: number };

export type DropFailureReason =
  | 'not_found'
  | 'not_pickable'
  | 'container_full'
  | 'surface_full'
  | 'invalid_target';

export type DropValidation =
  | { ok: true; nextLocation: ItemLocation }
  | { ok: false; reason: DropFailureReason };

export interface DropCommitResult {
  ok: boolean;
  reason?: DropFailureReason;
  items: SceneItemInstance[];
  /** 若主角手中原本拿着另一件物品，自动交换放回原位或地板 */
  swappedOutId?: string;
  /** 放入容器后该容器的总物品数 */
  containerCount?: number;
  /** 若放的是积木，统计当前堆叠/同组积木总数（自然英语数数） */
  blockGroupCount?: number;
  /** 是否触发了宠物互动，并按物品类型明确区分投球（ball）与送毛绒熊/玩具（toy） */
  petPlayed?: boolean;
  petInteractionKind?: 'ball' | 'plush' | 'toy';
}

/**
 * 校验某件小物品是否可放置到目标（预览高亮与提交共用）。
 */
export function canDropItem(
  items: readonly SceneItemInstance[],
  instanceId: string,
  target: DropTarget,
): DropValidation {
  const item = items.find((it) => it.instanceId === instanceId);
  if (!item) return { ok: false, reason: 'not_found' };
  const def = SCENE_ITEM_DEF_MAP.get(item.defId);
  if (!def || !def.capabilities.includes('pickable')) return { ok: false, reason: 'not_pickable' };

  if (target.kind === 'actor') {
    const slot = target.slot ?? 'right';
    return { ok: true, nextLocation: { kind: 'hand', actorId: target.actorId, slot } };
  }

  if (target.kind === 'container') {
    if (target.owner.kind === 'item') return { ok: false, reason: 'invalid_target' };
    const cap = target.capacity ?? TOYBOX_MAX_CAPACITY;
    if (isContainerFull(items, target.owner, cap, instanceId)) {
      return { ok: false, reason: 'container_full' };
    }
    const slotId = nextContainerSlot(items, target.owner, cap, instanceId);
    if (!slotId) return { ok: false, reason: 'container_full' };
    return { ok: true, nextLocation: { kind: 'container', owner: target.owner, slotId } };
  }

  if (target.kind === 'surface') {
    if (target.owner.kind === 'item') return { ok: false, reason: 'invalid_target' };
    if (!isFreelyPlaceableSmallItem(def)) return { ok: false, reason: 'invalid_target' };
    const cap = target.capacity ?? 2;
    const existing = itemsAtAnchor(items, target.owner, target.anchorId).filter((it) => it.instanceId !== instanceId);
    // 积木可垂直轻度堆叠至多 4 块，不挤占毛绒玩具/书本的表面槽位
    if (item.defId.startsWith('block_')) {
      const existingBlocks = existing.filter((it) => it.defId.startsWith('block_')).length;
      if (existingBlocks >= 4) return { ok: false, reason: 'surface_full' };
    } else if (existing.length >= cap) {
      return { ok: false, reason: 'surface_full' };
    }
    return { ok: true, nextLocation: { kind: 'anchor', owner: target.owner, anchorId: target.anchorId } };
  }

  if (target.kind === 'floor') {
    if (!isFreelyPlaceableSmallItem(def)) return { ok: false, reason: 'invalid_target' };
    const clamped = clampWorldFloor(target.x, target.y);
    return {
      ok: true,
      nextLocation: { kind: 'floor', zoneId: clamped.zoneId, x: clamped.x, y: clamped.y },
    };
  }

  return { ok: false, reason: 'invalid_target' };
}

/**
 * 纯函数提交放置：返回新的不可变物品数组与组合反馈元数据。
 */
export function applyItemDrop(
  items: readonly SceneItemInstance[],
  instanceId: string,
  target: DropTarget,
  fallbackFloor: { x: number; y: number } = { x: -260, y: 318 },
): DropCommitResult {
  const check = canDropItem(items, instanceId, target);
  if (!check.ok) {
    return { ok: false, reason: check.reason, items: [...items] };
  }

  const moving = items.find((it) => it.instanceId === instanceId)!;
  let swappedOutId: string | undefined;
  let petPlayed = false;

  // 特殊组合：按物品类型区分球、毛绒熊与其他玩具交给宠物（绝不把所有物品一律当成皮球）
  if (target.kind === 'actor' && target.actorId === 'pet') {
    const def = SCENE_ITEM_DEF_MAP.get(moving.defId);
    const petInteractionKind: 'ball' | 'plush' | 'toy' =
      def?.kind === 'ball' ? 'ball' : def?.kind === 'plush' ? 'plush' : 'toy';
    petPlayed = true;
    const floorNearPet = clampWorldFloor(fallbackFloor.x, fallbackFloor.y);
    const next = items.map((it) =>
      it.instanceId === instanceId
        ? { ...it, location: { kind: 'floor' as const, zoneId: floorNearPet.zoneId, x: floorNearPet.x, y: floorNearPet.y } }
        : it,
    );
    return { ok: true, items: next, petPlayed, petInteractionKind };
  }

  let next = items.map((it) => ({ ...it }));
  if (check.nextLocation.kind === 'hand') {
    const curHeld = itemInHand(next, check.nextLocation.actorId, check.nextLocation.slot);
    if (curHeld && curHeld.instanceId !== instanceId) {
      swappedOutId = curHeld.instanceId;
      // 把原本手里的物品安全放回新物品原位或卧室地面
      const swapLoc: ItemLocation =
        moving.location.kind === 'hand'
          ? { kind: 'floor', ...clampWorldFloor(fallbackFloor.x, fallbackFloor.y) }
          : moving.location;
      next = next.map((it) => (it.instanceId === curHeld.instanceId ? { ...it, location: swapLoc } : it));
    }
  }

  next = next.map((it) => (it.instanceId === instanceId ? { ...it, location: check.nextLocation } : it));

  let containerCount: number | undefined;
  if (check.nextLocation.kind === 'container') {
    containerCount = itemsInContainer(next, check.nextLocation.owner).length;
  }

  let blockGroupCount: number | undefined;
  if (moving.defId.startsWith('block_')) {
    blockGroupCount = countBlockGroup(next, instanceId);
  }

  return {
    ok: true,
    items: next,
    swappedOutId,
    containerCount,
    blockGroupCount,
    petPlayed,
  };
}

/** 统计一块积木所在位置（同锚点/同容器/邻近地板）的积木数量（1..4），供自然数数反馈 */
export function countBlockGroup(items: readonly SceneItemInstance[], instanceId: string): number {
  const self = items.find((it) => it.instanceId === instanceId);
  if (!self || !self.defId.startsWith('block_')) return 0;
  const loc = self.location;
  if (loc.kind === 'container') {
    return items.filter(
      (it) =>
        it.defId.startsWith('block_') &&
        it.location.kind === 'container' &&
        sameObjectRef(it.location.owner, loc.owner),
    ).length;
  }
  if (loc.kind === 'anchor') {
    return items.filter(
      (it) =>
        it.defId.startsWith('block_') &&
        it.location.kind === 'anchor' &&
        sameObjectRef(it.location.owner, loc.owner) &&
        it.location.anchorId === loc.anchorId,
    ).length;
  }
  if (loc.kind === 'floor') {
    return items.filter(
      (it) =>
        it.defId.startsWith('block_') &&
        it.location.kind === 'floor' &&
        Math.hypot(it.location.x - loc.x, it.location.y - loc.y) <= 28,
    ).length;
  }
  return 1;
}

/** 严格服饰所有权检查：衣柜直接穿戴 / 拖拽穿戴绝不能绕过购买解锁（与 rules.ts::assertOwnedItem / actionService 统一） */
export function canEquipWardrobeItem(item: ItemDef | undefined, ownedItems: readonly string[]): boolean {
  if (!item) return false;
  if (item.none || isFreeToUse(item)) return true;
  return ownedItems.includes(item.id);
}

/** 按释放点查找最近的合法吸附目标（人物 / 宠物 / 容器 / 表面锚点 / 地板） */
export function findBestDropTarget(
  worldPt: { x: number; y: number },
  anchors: readonly AnchorSpec[],
  playerPos: { x: number; y: number },
  petPos: { x: number; y: number },
  opts: { allowPet?: boolean; allowPlayer?: boolean } = {},
): DropTarget {
  if (opts.allowPlayer !== false && Math.hypot(worldPt.x - playerPos.x, worldPt.y - (playerPos.y - 42)) <= 44) {
    return { kind: 'actor', actorId: 'player', slot: 'right' };
  }
  if (opts.allowPet !== false && Math.hypot(worldPt.x - petPos.x, worldPt.y - (petPos.y - 20)) <= 40) {
    return { kind: 'actor', actorId: 'pet' };
  }

  let bestAnchor: AnchorSpec | null = null;
  let bestDist = 54;
  for (const a of anchors) {
    const d = Math.hypot(worldPt.x - a.x, worldPt.y - a.y);
    if (d < bestDist) {
      bestDist = d;
      bestAnchor = a;
    }
  }
  if (bestAnchor) {
    if (bestAnchor.kind === 'container') {
      return { kind: 'container', owner: bestAnchor.owner, capacity: bestAnchor.capacity };
    }
    return { kind: 'surface', owner: bestAnchor.owner, anchorId: bestAnchor.anchorId, capacity: bestAnchor.capacity };
  }

  return { kind: 'floor', x: worldPt.x, y: worldPt.y };
}
