/** 卧室与鞋柜共用物品菜单，装备与拖放仍按实际库存、手持槽和存放位置校验。 */
import type { Game } from '../../game';
import type { ItemDef, Slot } from '../../core/types';
import { wardrobeRemovalId } from '../../core/save/default';
import { resolveVisibleOutfit } from '../../../../shared/actor/clothing';
import {
  catalogItemId, catalogSwatches, groupCatalogByGeometry, itemsForWardrobeTab,
  WARDROBE_CATS, WARDROBE_MENU_TOOLS, type WardrobeTabId,
} from '../../ui/actor/wardrobeCatalogView';
import {
  bagCapacityUnits,
  bagLabel,
  bagUsedUnits,
  physicalOfSave,
  type BagInstance,
  type EquipmentSlot,
  type HandSlot,
} from '../../core/inventory/inventory';
import { renderBagIconSVG, renderHandheldIconSVG } from '../../renderers/inventory/bagArt';
import { artNode } from '../../ui/rendering/art';
import { svgNode } from '../../ui/dom';
import type {
  EntityPanelItem,
  EntityPanelItemSubmenu,
  ObjectMenuAction,
  ObjectMenuConfig,
} from '../../ui/scene/interaction/objectActionMenu';
import { openWardrobeModal } from '../home/wardrobeModal';

export interface WardrobePanelHandlers {
  onSelectCat: (cat: WardrobeTabId) => void;
  onSelectItem: (selectionKey: string | null) => void;
  onEquipStandardItem: (item: ItemDef) => void;
  onUnequipStandardSlot: (slot: Slot, fallbackId: string, item: ItemDef) => void;
  onEquipBag: (bag: BagInstance, slot: EquipmentSlot) => void;
  onUnequipBagToWardrobe: (bag: BagInstance) => void;
  onSwapHand: (fromSlot: HandSlot) => void;
  onEquipHandheld: (item: ItemDef, slot: HandSlot) => void;
  onUnequipHandheld: (slot: HandSlot, item: ItemDef) => void;
  onListenItem?: (en: string, zh: string) => void;
  onStartGarmentDrag: (item: ItemDef, e: PointerEvent) => void;
  onStartBagDrag?: (bag: BagInstance, e: PointerEvent) => void;
  onListenNoun: () => void;
  onClose?: () => void;
}

function buildStandardSubmenu(
  game: Game,
  item: ItemDef,
  handlers: WardrobePanelHandlers,
): EntityPanelItemSubmenu {
  const slot = item.slot as Slot;
  const isWorn = resolveVisibleOutfit(game.s.profile.outfit)[slot] === item.id;
  const fallbackId = wardrobeRemovalId(slot);
  const isRemovableAcc = slot === 'crown' || slot === 'wings';
  const isMakeup = slot === 'lips' || slot === 'blush' || slot === 'eyeshadow';

  const actions: ObjectMenuAction[] = [];
  if (!isWorn) {
    actions.push({
      id: `wear_${item.id}`,
      icon: isMakeup ? '💄' : isRemovableAcc ? '🎀' : '✨',
      en: isMakeup ? 'Apply' : isRemovableAcc ? 'Put On' : 'Wear',
      zh: isMakeup ? '涂上' : isRemovableAcc ? '戴上' : '穿上',
      variant: 'pink',
      kind: 'edit',
      onClick: () => handlers.onEquipStandardItem(item),
    });
  } else if (fallbackId && item.id !== fallbackId) {
    actions.push({
      id: `takeoff_${item.id}`,
      icon: '🧺',
      en: isMakeup ? 'Remove' : 'Take Off',
      zh: isMakeup ? '卸掉' : '脱下',
      variant: 'cream',
      kind: 'edit',
      onClick: () => handlers.onUnequipStandardSlot(slot, fallbackId, item),
    });
  }

  return {
    itemId: item.id,
    icon: artNode(game.content, item.assetId, { size: 34 }),
    titleEn: item.en,
    titleZh: item.zh,
    statusEn: isWorn ? 'Currently Wearing' : 'In Wardrobe',
    statusZh: isWorn ? '已穿戴' : '衣柜收纳中',
    onListenTitle: () => handlers.onListenItem?.(item.en, item.zh),
    actions,
  };
}

function buildBagSubmenu(
  game: Game,
  bag: BagInstance,
  handlers: WardrobePanelHandlers,
): EntityPanelItemSubmenu {
  const phys = physicalOfSave(game.s);
  const lbl = bagLabel(bag);
  const used = bagUsedUnits(phys, bag.instanceId);
  const cap = bagCapacityUnits(phys, bag.instanceId);
  const twoHandBusy = Boolean(phys.hands.twoHandTool);
  const leftBusy = Boolean(phys.hands.left_hand);
  const rightBusy = Boolean(phys.hands.right_hand);
  const backBusy = Boolean(phys.backBagId && phys.backBagId !== bag.instanceId);
  const isBackpack = lbl.grip === 'back';

  let statusEn = `In Wardrobe · ${used}/${cap}`;
  let statusZh = `衣柜收纳中 · ${used}/${cap} 格`;
  let hintEn: string | undefined;
  let hintZh: string | undefined;
  const actions: ObjectMenuAction[] = [];

  if (bag.location.kind === 'equipped') {
    const slot = bag.location.slot;
    if (slot === 'back') {
      statusEn = `Worn on Back · ${used}/${cap}`;
      statusZh = `已背在背上 · ${used}/${cap} 格`;
      actions.push({
        id: 'take_off_back',
        icon: '🎒',
        en: 'Take Off Backpack',
        zh: '取下放回衣柜',
        variant: 'cream',
        kind: 'edit',
        onClick: () => handlers.onUnequipBagToWardrobe(bag),
      });
    } else if (slot === 'left_hand') {
      statusEn = `Equipped in Left Hand · ${used}/${cap}`;
      statusZh = `左手已装备 · ${used}/${cap} 格`;
      actions.push({
        id: 'take_off_left',
        icon: '🤚',
        en: 'Take Off Left',
        zh: '左手脱下',
        variant: 'cream',
        kind: 'edit',
        onClick: () => handlers.onUnequipBagToWardrobe(bag),
      });
      actions.push({
        id: 'swap_to_right',
        icon: '🤚',
        en: 'Carry in Right Hand',
        zh: '换到右手带上',
        variant: 'mint',
        kind: 'edit',
        disabled: twoHandBusy || rightBusy,
        onClick: () => handlers.onSwapHand('left_hand'),
      });
      if (rightBusy) {
        hintEn = 'Your right hand is busy. Put that item down first to switch hands.';
        hintZh = '右手正拿着东西哦，先放下再换手吧！';
      }
    } else {
      statusEn = `Equipped in Right Hand · ${used}/${cap}`;
      statusZh = `右手已装备 · ${used}/${cap} 格`;
      actions.push({
        id: 'take_off_right',
        icon: '🤚',
        en: 'Take Off Right',
        zh: '右手脱下',
        variant: 'cream',
        kind: 'edit',
        onClick: () => handlers.onUnequipBagToWardrobe(bag),
      });
      actions.push({
        id: 'swap_to_left',
        icon: '🤚',
        en: 'Carry in Left Hand',
        zh: '换到左手带上',
        variant: 'mint',
        kind: 'edit',
        disabled: twoHandBusy || leftBusy,
        onClick: () => handlers.onSwapHand('right_hand'),
      });
      if (leftBusy) {
        hintEn = 'Your left hand is busy. Put that item down first to switch hands.';
        hintZh = '左手正拿着东西哦，先放下再换手吧！';
      }
    }
  } else if (bag.location.kind === 'home_storage') {
    if (isBackpack) {
      actions.push({
        id: 'wear_backpack',
        icon: '🎒',
        en: 'Wear Backpack',
        zh: '背上双肩包',
        variant: 'pink',
        kind: 'edit',
        disabled: backBusy,
        onClick: () => handlers.onEquipBag(bag, 'back'),
      });
      if (backBusy) {
        hintEn = 'Take off your current backpack first before switching.';
        hintZh = '背上已经背着双肩包啦，先取下再换吧！';
      }
    } else {
      actions.push({
        id: 'carry_left',
        icon: '🤚',
        en: 'Carry in Left Hand',
        zh: '左手带上',
        variant: 'pink',
        kind: 'edit',
        disabled: twoHandBusy || leftBusy,
        onClick: () => handlers.onEquipBag(bag, 'left_hand'),
      });
      actions.push({
        id: 'carry_right',
        icon: '🤚',
        en: 'Carry in Right Hand',
        zh: '右手带上',
        variant: 'mint',
        kind: 'edit',
        disabled: twoHandBusy || rightBusy,
        onClick: () => handlers.onEquipBag(bag, 'right_hand'),
      });
      if (twoHandBusy) {
        hintEn = 'Park your cart first to free your hands.';
        hintZh = '双手正在推车哦，先停好车再拿包！';
      } else if (leftBusy && rightBusy) {
        hintEn = 'Both hands are full! Put one item down first.';
        hintZh = '两只手都拿满啦，先放下一件再拿吧！';
      }
    }
  } else if (bag.location.kind === 'home_rack') {
    statusEn = `At Entryway Rack · ${used}/${cap}`;
    statusZh = `挂在玄关挂架 · ${used}/${cap} 格`;
    hintEn = 'This bag is hanging on the Entryway Bag Rack. Walk to the entryway to pick it up!';
    hintZh = '这只包正挂在玄关挂包架上哦，走去玄关点击就能带上它！';
  } else {
    statusEn = `Elsewhere · ${used}/${cap}`;
    statusZh = `在其他地点 · ${used}/${cap} 格`;
    hintEn = 'This bag is placed in another location right now.';
    hintZh = '这只包目前放在其他场景，请到现场拿取！';
  }

  return {
    itemId: `bag:${bag.instanceId}`,
    icon: svgNode(renderBagIconSVG(bag.defId, bag.skinId, 34, cap > 0 ? used / cap : 0)),
    titleEn: lbl.en,
    titleZh: lbl.zh,
    statusEn,
    statusZh,
    hintEn,
    hintZh,
    onListenTitle: () => handlers.onListenItem?.(lbl.en, lbl.zh),
    actions,
  };
}

function buildHandheldSubmenu(
  game: Game,
  item: ItemDef,
  handlers: WardrobePanelHandlers,
): EntityPanelItemSubmenu {
  const phys = physicalOfSave(game.s);
  const twoHandBusy = Boolean(phys.hands.twoHandTool);
  const inLeft = phys.hands.left_hand?.kind === 'wand' && phys.hands.left_hand.itemId === item.id;
  const inRight = phys.hands.right_hand?.kind === 'wand' && phys.hands.right_hand.itemId === item.id;
  const leftBusy = Boolean(phys.hands.left_hand);
  const rightBusy = Boolean(phys.hands.right_hand);

  let statusEn = 'In Wardrobe';
  let statusZh = '衣柜收纳中';
  let hintEn: string | undefined;
  let hintZh: string | undefined;
  const actions: ObjectMenuAction[] = [];

  if (inLeft) {
    statusEn = 'Held in Left Hand';
    statusZh = '左手已拿持';
    actions.push({
      id: 'put_down_left',
      icon: '🤚',
      en: 'Put Down Left',
      zh: '左手放下',
      variant: 'cream',
      kind: 'edit',
      onClick: () => handlers.onUnequipHandheld('left_hand', item),
    });
    actions.push({
      id: 'swap_to_right',
      icon: '🤚',
      en: 'Hold in Right Hand',
      zh: '换到右手拿',
      variant: 'mint',
      kind: 'edit',
      disabled: twoHandBusy || rightBusy,
      onClick: () => handlers.onSwapHand('left_hand'),
    });
    if (rightBusy) {
      hintEn = 'Your right hand is busy. Put that item down first.';
      hintZh = '右手正拿着其他物品哦，先放下再换手！';
    }
  } else if (inRight) {
    statusEn = 'Held in Right Hand';
    statusZh = '右手已拿持';
    actions.push({
      id: 'put_down_right',
      icon: '🤚',
      en: 'Put Down Right',
      zh: '右手放下',
      variant: 'cream',
      kind: 'edit',
      onClick: () => handlers.onUnequipHandheld('right_hand', item),
    });
    actions.push({
      id: 'swap_to_left',
      icon: '🤚',
      en: 'Hold in Left Hand',
      zh: '换到左手拿',
      variant: 'mint',
      kind: 'edit',
      disabled: twoHandBusy || leftBusy,
      onClick: () => handlers.onSwapHand('right_hand'),
    });
    if (leftBusy) {
      hintEn = 'Your left hand is busy. Put that item down first.';
      hintZh = '左手正拿着其他物品哦，先放下再换手！';
    }
  } else {
    actions.push({
      id: 'hold_left',
      icon: '🤚',
      en: 'Hold in Left Hand',
      zh: '左手拿起',
      variant: 'pink',
      kind: 'edit',
      disabled: twoHandBusy || leftBusy,
      onClick: () => handlers.onEquipHandheld(item, 'left_hand'),
    });
    actions.push({
      id: 'hold_right',
      icon: '🤚',
      en: 'Hold in Right Hand',
      zh: '右手拿起',
      variant: 'mint',
      kind: 'edit',
      disabled: twoHandBusy || rightBusy,
      onClick: () => handlers.onEquipHandheld(item, 'right_hand'),
    });
    if (twoHandBusy) {
      hintEn = 'Park your cart first to free your hands.';
      hintZh = '双手正在推车哦，先停好车再拿手持物！';
    } else if (leftBusy && rightBusy) {
      hintEn = 'Both hands are full! Put one item down first.';
      hintZh = '两只手都拿满啦，先放下一件再拿吧！';
    }
  }

  return {
    itemId: item.id,
    icon: svgNode(renderHandheldIconSVG(item.id, 34, item.zh)),
    titleEn: item.en,
    titleZh: item.zh,
    statusEn,
    statusZh,
    hintEn,
    hintZh,
    onListenTitle: () => handlers.onListenItem?.(item.en, item.zh),
    actions,
  };
}

/** 将衣柜面板构建为公共 EntityInteractionPanel 配置（分类 + 物品级二级菜单，保持分类与页码） */
export function buildWardrobePanelConfig(
  opts: {
    game: Game;
    targetId: string;
    titleEn: string;
    titleZh: string;
    activeCat: WardrobeTabId;
    selectedItemKey?: string | null;
    worldX: number;
    worldY: number;
  } & WardrobePanelHandlers,
): ObjectMenuConfig {
  const { game, activeCat } = opts;
  const lang = game.s.settings.languageMode;
  const compact = document.documentElement.dataset.homeCompact === 'true';
  const shoesOnly = opts.targetId === 'builtin:entryway_shoe_cabinet';
  const phys = activeCat === 'bags' || activeCat === 'handhelds' ? physicalOfSave(game.s) : null;
  const ownedItems = activeCat === 'bags'
    ? []
    : itemsForWardrobeTab(game.content.raw.items.items, activeCat, new Set(game.s.inventory.ownedItems));

  let items: EntityPanelItem[] = [];
  let itemSubmenu: EntityPanelItemSubmenu | null = null;
  let bodyAdapter: ObjectMenuConfig['bodyAdapter'];

  if (activeCat === 'bags' && phys) {
    const bags = phys.bags;
    items = bags.map((bag) => {
      const key = `bag:${bag.instanceId}`;
      const lbl = bagLabel(bag);
      const used = bagUsedUnits(phys, bag.instanceId);
      const cap = bagCapacityUnits(phys, bag.instanceId);
      const isSelected = opts.selectedItemKey === key;
      const isEquipped = bag.location.kind === 'equipped';
      let badge: string | undefined;
      if (bag.location.kind === 'equipped') {
        badge = bag.location.slot === 'back' ? '背部' : bag.location.slot === 'left_hand' ? '左手' : '右手';
      } else if (bag.location.kind === 'home_rack') {
        badge = '玄关';
      } else if (bag.location.kind !== 'home_storage') {
        badge = '外地';
      }
      return {
        id: key,
        en: lbl.en,
        zh: lbl.zh,
        icon: () => svgNode(renderBagIconSVG(bag.defId, bag.skinId, compact ? 32 : 40, cap > 0 ? used / cap : 0)),
        worn: isEquipped,
        active: isSelected || isEquipped,
        badge,
        kind: 'navigate' as const,
        draggable: bag.location.kind === 'home_storage',
        dataAttrs: {
          'data-bw-bag': bag.instanceId,
          ...(bag.skinId ? { 'data-bw-item': bag.skinId } : {}),
          'data-item-slot': 'bag',
          'data-bag-loc': bag.location.kind,
        },
        onClick: () => {
          opts.onSelectItem(isSelected ? null : key);
        },
        onDragStart:
          bag.location.kind === 'home_storage' && opts.onStartBagDrag
            ? (e) => opts.onStartBagDrag?.(bag, e)
            : undefined,
      };
    });
    const selectedBag = opts.selectedItemKey?.startsWith('bag:')
      ? bags.find((b) => `bag:${b.instanceId}` === opts.selectedItemKey)
      : undefined;
    if (selectedBag) {
      itemSubmenu = buildBagSubmenu(game, selectedBag, opts);
    }
  } else if (activeCat === 'handhelds' && phys) {
    items = ownedItems.map((item) => {
      const inLeft = phys.hands.left_hand?.kind === 'wand' && phys.hands.left_hand.itemId === item.id;
      const inRight = phys.hands.right_hand?.kind === 'wand' && phys.hands.right_hand.itemId === item.id;
      const isSelected = opts.selectedItemKey === item.id;
      return {
        id: item.id,
        en: item.en,
        zh: item.zh,
        icon: () => svgNode(renderHandheldIconSVG(item.id, compact ? 32 : 40, item.zh)),
        worn: inLeft || inRight,
        active: isSelected || inLeft || inRight,
        badge: inLeft ? '左手' : inRight ? '右手' : undefined,
        kind: 'navigate' as const,
        draggable: true,
        dataAttrs: {
          'data-bw-item': item.id,
          'data-item-slot': 'wand',
        },
        onClick: () => {
          opts.onSelectItem(isSelected ? null : item.id);
        },
        onDragStart: (e) => opts.onStartGarmentDrag(item, e),
      };
    });
    const selectedItem = opts.selectedItemKey
      ? ownedItems.find((it) => it.id === opts.selectedItemKey)
      : undefined;
    if (selectedItem) {
      itemSubmenu = buildHandheldSubmenu(game, selectedItem, opts);
    }
  } else {
    const visibleOutfit = resolveVisibleOutfit(game.s.profile.outfit);
    const byId = new Map(ownedItems.map(item => [item.id, item]));
    const cards = groupCatalogByGeometry(ownedItems, game.s.inventory.ownedItems);
    items = cards.map(card => {
      const item = byId.get(catalogItemId(card, opts.selectedItemKey, visibleOutfit[card.slot as Slot]))!;
      const slot = item.slot as Slot;
      const isWorn = visibleOutfit[slot] === item.id;
      const isSelected = opts.selectedItemKey === item.id;
      if (isSelected && card.swatches.length > 1) {
        bodyAdapter = container => container.appendChild(catalogSwatches(card, item.id, id => {
          if (id !== item.id) opts.onSelectItem(id);
        }, 'wardrobe'));
      }
      return {
        id: item.id,
        en: item.en,
        zh: item.zh,
        icon: () => artNode(game.content, item.assetId, { size: compact ? 32 : 40 }),
        worn: isWorn,
        active: isSelected || isWorn,
        kind: 'navigate' as const,
        draggable: true,
        dataAttrs: {
          'data-bw-item': item.id,
          'data-bw-geo': card.geometryId,
          'data-item-slot': item.slot,
        },
        onClick: () => {
          opts.onSelectItem(isSelected ? null : item.id);
        },
        onDragStart: (e) => opts.onStartGarmentDrag(item, e),
      };
    });
    const selectedItem = opts.selectedItemKey
      ? ownedItems.find((it) => it.id === opts.selectedItemKey)
      : undefined;
    if (selectedItem) {
      itemSubmenu = buildStandardSubmenu(game, selectedItem, opts);
    }
  }

  return {
    targetId: opts.targetId,
    titleEn: opts.titleEn,
    titleZh: opts.titleZh,
    icon: shoesOnly ? '👟' : '👗',
    languageMode: lang,
    worldX: opts.worldX,
    worldY: opts.worldY,
    worldWidth: 76,
    worldHeight: 118,
    largeCatalog: !shoesOnly,
    preferredWidth: compact ? 268 : 348,
    tabs: shoesOnly ? undefined : WARDROBE_CATS,
    activeTabId: shoesOnly ? undefined : activeCat,
    onSelectTab: (tabId) => opts.onSelectCat(tabId as WardrobeTabId),
    items,
    itemsPerPage: compact ? 4 : shoesOnly ? 8 : 16,
    itemsEmptyEn: 'No owned items in this category yet.',
    itemsEmptyZh: '这个分类暂时还没有拥有的服饰',
    itemSubmenu,
    bodyAdapter,
    actions: [],
    ...WARDROBE_MENU_TOOLS,
    onMore: () => {
      opts.onClose?.();
      openWardrobeModal(game, { initialTab: activeCat });
    },
    moreKind: 'execute',
    onListenNoun: opts.onListenNoun,
    onClose: opts.onClose,
  };
}
