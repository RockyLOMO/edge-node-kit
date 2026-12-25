export * from '../../../../shared/inventory/inventory';
import {
  getEquippedBags,
  homeRackHookSlots,
  normalizePhysicalInventory,
  sceneItemInHandSlot,
  WEARABLE_BAG_SKIN_MAP,
  WEARABLE_HANDHELD_MAP,
  type BagInstance,
  type HandSlot,
  type PhysicalInventoryState,
} from '../../../../shared/inventory/inventory';
import type { SaveData } from '../types';
import { mapIdOfRoomId } from '../interaction/location';
import type { ItemWorldState } from '../scene/interaction/containerTransfer';

export function physicalOfSave(save: SaveData): PhysicalInventoryState {
  return normalizePhysicalInventory(
    save.inventory.physical,
    save.profile.characterId,
    save.inventory.pantry,
    save.inventory.treats,
    save.inventory.ownedItems,
  );
}

export function equippedBagsViewOfSave(save: SaveData): {
  backBag?: BagInstance;
  leftHandBag?: BagInstance;
  rightHandBag?: BagInstance;
  leftHandheldId?: string | null;
  rightHandheldId?: string | null;
} {
  const phys = physicalOfSave(save);
  const eq = getEquippedBags(phys);
  return {
    backBag: eq.find((b) => b.location.kind === 'equipped' && b.location.slot === 'back'),
    leftHandBag: eq.find((b) => b.location.kind === 'equipped' && b.location.slot === 'left_hand'),
    rightHandBag: eq.find((b) => b.location.kind === 'equipped' && b.location.slot === 'right_hand'),
    leftHandheldId: phys.hands.left_hand?.kind==='umbrella' ? (phys.hands.left_hand.open ? 'umbrella_basic' : 'umbrella_folded') : phys.hands.left_hand?.kind === 'wand' ? phys.hands.left_hand.itemId : null,
    rightHandheldId: phys.hands.right_hand?.kind==='umbrella' ? (phys.hands.right_hand.open ? 'umbrella_basic' : 'umbrella_folded') : phys.hands.right_hand?.kind === 'wand' ? phys.hands.right_hand.itemId : null,
  };
}

export function homeRackBagsOfSave(save: SaveData): BagInstance[] {
  const phys = physicalOfSave(save);
  return homeRackHookSlots(phys).filter((b): b is BagInstance => b !== null);
}

export function homeRackHookSlotsOfSave(save: SaveData): [BagInstance | null, BagInstance | null] {
  return homeRackHookSlots(physicalOfSave(save));
}

/** 将真实 physical 装备状态单向投影到 profile.outfit.bag / outfit.wand 只读镜像（单真源，绝不反向改写 physical） */
export function syncPhysicalOutfitMirror(save: SaveData): void {
  const phys = physicalOfSave(save);
  const eq = getEquippedBags(phys);
  const skinned = eq.find((b) => b.skinId && b.skinId in WEARABLE_BAG_SKIN_MAP);
  save.profile.outfit.bag = skinned?.skinId ?? 'bag_none';
  const wandId =
    phys.hands.right_hand?.kind === 'wand' && phys.hands.right_hand.itemId in WEARABLE_HANDHELD_MAP
      ? phys.hands.right_hand.itemId
      : phys.hands.left_hand?.kind === 'wand' && phys.hands.left_hand.itemId in WEARABLE_HANDHELD_MAP
        ? phys.hands.left_hand.itemId
        : 'wand_none';
  save.profile.outfit.wand = wandId;
}

// ───────────────────── 57 号 R5 / §6.1：存档 → 小物品世界状态（给 ItemLocationSync 当输入） ─────────────────────

/** 57 号 R5：这件小物品此刻被角色的哪只手槽引用着（权威 physical）；没有 = null */
export function sceneItemHandSlotOf(save: SaveData, instanceId: string): HandSlot | null {
  const { hands } = physicalOfSave(save);
  if (sceneItemInHandSlot(hands.left_hand) === instanceId) return 'left_hand';
  if (sceneItemInHandSlot(hands.right_hand) === instanceId) return 'right_hand';
  return null;
}

/** 一个房间此刻的小物品世界状态：sceneItems + 角色的两只手槽 + 背包（挂架上的包走附着簿）。存档里没有 sceneItems 就是空 */
export function itemWorldStateOfRoom(save: SaveData, roomId: string): ItemWorldState | null {
  const room = save.rooms.find((r) => r.roomId === roomId);
  if (!room) return null;
  const phys = physicalOfSave(save);
  return { items: room.sceneItems ?? [], hands: phys.hands, bags: phys.bags };
}

export interface RoomItemStates {
  readonly roomId: string;
  readonly mapId: string;
  readonly before: ItemWorldState | null;
  readonly after: ItemWorldState;
}

/**
 * 两份存档里每个房间的小物品状态（commitMerge 前后 / 回退前后）：逐行交给 ItemLocationSync.resync。
 * after 里有、before 里没有的房间 before 为 null（第一次登记，不发事件）。
 */
export function itemWorldStatesOfSaves(before: SaveData | null, after: SaveData): RoomItemStates[] {
  const out: RoomItemStates[] = [];
  for (const room of after.rooms) {
    const state = itemWorldStateOfRoom(after, room.roomId);
    if (!state) continue;
    out.push({ roomId: room.roomId, mapId: mapIdOfRoomId(room.roomId), before: before ? itemWorldStateOfRoom(before, room.roomId) : null, after: state });
  }
  return out;
}
