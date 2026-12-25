/**
 * 卧室衣柜 / 魔镜自由换装面板（1180×820 横屏左右分栏，Doc 40 §3 & §7 升级）：
 * - 统一 7 分类：裙子 / 鞋子 / 配饰（仅头饰与翅膀）/ 包包 / 手持物 / 发型 / 美妆；
 * - 'wardrobe' 模式：与卧室实体衣柜共享同一套真源（包包与手持物走真实 physical 装备/换手/放回衣柜命令，绝不远程装备玄关挂架的包，也不出现假 none 卡或内嵌卸下按钮）；
 * - 'tryon' 魔镜试穿模式：严格纯预览（只更新局部 previewLook，不创建假包、不修改物理库存、不写回存档）。
 */
import type { Game } from '../../game';
import type { ItemDef, Look, Slot } from '../../core/types';
import { applyClothingSelection, resolveVisibleOutfit } from '../../../../shared/actor/clothing';
import { trialLook } from '../../core/interaction/tryOn';
import { wardrobeRemovalId } from '../../core/save/default';
import {
  bagCapacityUnits,
  bagLabel,
  bagUsedUnits,
  equippedBagsViewOfSave,
  physicalOfSave,
  type BagInstance,
  type EquipmentSlot,
  type HandSlot,
} from '../../core/inventory/inventory';
import { renderBagIconSVG, renderHandheldIconSVG } from '../../renderers/inventory/bagArt';
import { renderCharacterSVG } from '../../renderers/actor/character';
import { artSvg } from '../../renderers/registry';
import { artNode } from '../../ui/rendering/art';
import { bilingual } from '../../ui/education/bilingual';
import { h, mount, svgNode } from '../../ui/dom';
import { candyBtn, celebrate, openModal, toast, type ModalHandle } from '../../ui/feedback';
import { openOutfitPresetsModal } from '../../ui/actor/outfitPresets';
import {
  groupCatalogByGeometry, itemsForWardrobeTab, PaginatedThumbnailCache, WARDROBE_CATS, type WardrobeTabId,
} from '../../ui/actor/wardrobeCatalogView';

export interface WardrobeModalOptions {
  /** 'wardrobe': 卧室免费换已拥有服饰与实体装备；'tryon': 星光时尚馆魔镜免费纯预览并可加入购物篮 */
  mode?: 'wardrobe' | 'tryon';
  initialTab?: WardrobeTabId;
  /** 试穿模式下点「放进购物篮」的回调 */
  onAddToBasket?: (item: ItemDef) => void;
  /** 魔镜模式可直达拍照留念 */
  onPhoto?: (previewLook: Look) => void;
  /** 标题覆盖 */
  titleEn?: string;
  titleZh?: string;
}

const PAGE_SIZE = 12;

export function openWardrobeModal(game: Game, opts: WardrobeModalOptions = {}): ModalHandle {
  const mode = opts.mode ?? 'wardrobe';
  const isWardrobeActionMode = mode === 'wardrobe';
  const lang = game.s.settings.languageMode;
  const label = (en: string, zh: string) => bilingual(en, zh, lang);
  let activeCat: WardrobeTabId = opts.initialTab ?? 'dress';
  let currentPage = 0;
  let selectedKey: string | null = null;
  const selectedSwatchByGeo = new Map<string, string>();
  const thumbnailCache = new PaginatedThumbnailCache(240);
  let twirling = false;
  let previewLook: Look = {
    appearance: { ...game.s.profile.appearance },
    outfit: { ...game.s.profile.outfit },
  };
  let lastPicked: ItemDef | null = null;

  const root = h('div', { class: 'wardrobe-shell', 'data-wardrobe-modal': 'true', 'data-mode': mode });

  const equipBag = async (bag: BagInstance, slot: EquipmentSlot) => {
    try {
      if (!await game.do({ type: 'equipBag', bagId: bag.instanceId, slot, allowedSourceLocations: ['home_storage'] })) return;
      game.audio.sparkle();
      game.speakAction(bagLabel(bag).en);
      render();
    } catch (e) {
      toast(e instanceof Error ? e.message : '无法装备这个包', 'info', 2200);
    }
  };

  const storeBag = async (bag: BagInstance) => {
    const loc = { kind: 'home_storage' as const, containerId: 'wardrobe' as const };
    try {
      if (!await game.do({ type: 'moveBag', bagId: bag.instanceId, location: loc })) return;
      game.audio.click();
      render();
    } catch (e) {
      toast(e instanceof Error ? e.message : '无法放回衣柜', 'info', 2200);
    }
  };

  const swapHand = async (fromSlot: HandSlot) => {
    try {
      if (!await game.do({ type: 'swapHandItem', fromSlot })) return;
      game.audio.pop();
      render();
    } catch (e) {
      toast(e instanceof Error ? e.message : '另一只手正忙着呢', 'info', 2200);
    }
  };

  const equipHandheld = async (item: ItemDef, slot: HandSlot) => {
    try {
      if (!await game.do({ type: 'equipHandheld', itemId: item.id, slot })) return;
      game.audio.sparkle();
      game.speakAction(item.en);
      render();
    } catch (e) {
      toast(e instanceof Error ? e.message : '这只手已经拿着东西啦', 'info', 2200);
    }
  };

  const unequipHandheld = async (slot: HandSlot, item: ItemDef) => {
    try {
      if (!await game.do({ type: 'unequipHandheld', slot, itemId: item.id })) return;
      game.audio.click();
      render();
    } catch (e) {
      toast(e instanceof Error ? e.message : '无法放下手持物', 'info', 2200);
    }
  };

  const renderWardrobeSubmenu = (): HTMLElement | null => {
    if (!isWardrobeActionMode || !selectedKey) return null;
    const phys = physicalOfSave(game.s);
    const twoHandBusy = Boolean(phys.hands.twoHandTool);
    const leftBusy = Boolean(phys.hands.left_hand);
    const rightBusy = Boolean(phys.hands.right_hand);

    if (activeCat === 'bags' && selectedKey.startsWith('bag:')) {
      const bagId = selectedKey.slice(4);
      const bag = phys.bags.find((b) => b.instanceId === bagId);
      if (!bag) return null;
      const lbl = bagLabel(bag);
      const used = bagUsedUnits(phys, bag.instanceId);
      const cap = bagCapacityUnits(phys, bag.instanceId);
      const isBackpack = lbl.grip === 'back';
      const btns: Array<HTMLElement | null> = [];
      let statusZh = `衣柜收纳中 · ${used}/${cap}`;
      if (bag.location.kind === 'equipped') {
        if (bag.location.slot === 'back') {
          statusZh = `背部已装备 · ${used}/${cap}`;
          btns.push(candyBtn(label('Take Off Backpack', '取下放回衣柜'), 'cream', () => void storeBag(bag)));
        } else if (bag.location.slot === 'left_hand') {
          statusZh = `左手已装备 · ${used}/${cap}`;
          btns.push(candyBtn(label('Take Off Left', '左手脱下'), 'cream', () => void storeBag(bag)));
          btns.push(
            candyBtn(label('Carry in Right Hand', '换到右手带上'), 'mint', () => void swapHand('left_hand'), {
              disabled: twoHandBusy || rightBusy,
            }),
          );
        } else {
          statusZh = `右手已装备 · ${used}/${cap}`;
          btns.push(candyBtn(label('Take Off Right', '右手脱下'), 'cream', () => void storeBag(bag)));
          btns.push(
            candyBtn(label('Carry in Left Hand', '换到左手带上'), 'mint', () => void swapHand('right_hand'), {
              disabled: twoHandBusy || leftBusy,
            }),
          );
        }
      } else if (bag.location.kind === 'home_storage') {
        if (isBackpack) {
          btns.push(
            candyBtn(label('Wear Backpack', '背上双肩包'), 'pink', () => void equipBag(bag, 'back'), {
              disabled: Boolean(phys.backBagId),
            }),
          );
        } else {
          btns.push(
            candyBtn(label('Carry in Left Hand', '左手带上'), 'pink', () => void equipBag(bag, 'left_hand'), {
              disabled: twoHandBusy || leftBusy,
            }),
          );
          btns.push(
            candyBtn(label('Carry in Right Hand', '右手带上'), 'mint', () => void equipBag(bag, 'right_hand'), {
              disabled: twoHandBusy || rightBusy,
            }),
          );
        }
      } else if (bag.location.kind === 'home_rack') {
        statusZh = `挂在玄关挂包架 · ${used}/${cap}（请走去玄关拿取）`;
      } else {
        statusZh = `位于其他地点 · ${used}/${cap}`;
      }
      return h(
        'div',
        { class: 'oam-item-submenu', 'data-wb-submenu': selectedKey },
        h(
          'div',
          { class: 'oam-sub-head' },
          h('span', { class: 'oam-sub-art' }, svgNode(renderBagIconSVG(bag.defId, bag.skinId, 34))),
          h('div', { class: 'oam-sub-meta' }, h('span', { class: 'oam-sub-title' }, label(lbl.en, lbl.zh)), h('span', { class: 'oam-sub-status' }, statusZh)),
        ),
        btns.length ? h('div', { class: 'oam-sub-actions' }, ...btns) : null,
      );
    }

    if (activeCat === 'handhelds') {
      const item = game.content.item(selectedKey);
      if (!item || item.slot !== 'wand') return null;
      const inLeft = phys.hands.left_hand?.kind === 'wand' && phys.hands.left_hand.itemId === item.id;
      const inRight = phys.hands.right_hand?.kind === 'wand' && phys.hands.right_hand.itemId === item.id;
      const btns: HTMLElement[] = [];
      let statusZh = '衣柜收纳中';
      if (inLeft) {
        statusZh = '左手已拿持';
        btns.push(candyBtn(label('Put Down Left', '左手放下'), 'cream', () => void unequipHandheld('left_hand', item)));
        btns.push(
          candyBtn(label('Hold in Right Hand', '换到右手拿'), 'mint', () => void swapHand('left_hand'), {
            disabled: twoHandBusy || rightBusy,
          }),
        );
      } else if (inRight) {
        statusZh = '右手已拿持';
        btns.push(candyBtn(label('Put Down Right', '右手放下'), 'cream', () => void unequipHandheld('right_hand', item)));
        btns.push(
          candyBtn(label('Hold in Left Hand', '换到左手拿'), 'mint', () => void swapHand('right_hand'), {
            disabled: twoHandBusy || leftBusy,
          }),
        );
      } else {
        btns.push(
          candyBtn(label('Hold in Left Hand', '左手拿起'), 'pink', () => void equipHandheld(item, 'left_hand'), {
            disabled: twoHandBusy || leftBusy,
          }),
        );
        btns.push(
          candyBtn(label('Hold in Right Hand', '右手拿起'), 'mint', () => void equipHandheld(item, 'right_hand'), {
            disabled: twoHandBusy || rightBusy,
          }),
        );
      }
      return h(
        'div',
        { class: 'oam-item-submenu', 'data-wb-submenu': item.id },
        h(
          'div',
          { class: 'oam-sub-head' },
          h('span', { class: 'oam-sub-art' }, svgNode(renderHandheldIconSVG(item.id, 34, item.zh))),
          h('div', { class: 'oam-sub-meta' }, h('span', { class: 'oam-sub-title' }, label(item.en, item.zh)), h('span', { class: 'oam-sub-status' }, statusZh)),
        ),
        h('div', { class: 'oam-sub-actions' }, ...btns),
      );
    }

    const item = game.content.item(selectedKey);
    if (!item || item.slot === 'petAcc') return null;
    const slot = item.slot as Slot;
    const isWorn = resolveVisibleOutfit(game.s.profile.outfit)[slot] === item.id;
    const fallbackId = wardrobeRemovalId(slot);
    const btns: HTMLElement[] = [];
    if (!isWorn) {
      btns.push(
        candyBtn(label('Wear', '穿上/戴上'), 'pink', () => {
          const nextOutfit = applyClothingSelection(game.s.profile.outfit, slot, item.id);
          void game
            .do({ type: 'setOutfit', subject: 'self', outfit: nextOutfit })
            .then((ok) => {
              if (!ok) return;
              previewLook = { appearance: { ...game.s.profile.appearance }, outfit: { ...game.s.profile.outfit } };
              game.audio.sparkle();
              game.speakAction(item.en);
              render();
            });
        }),
      );
    } else if (fallbackId && item.id !== fallbackId) {
      btns.push(
        candyBtn(label('Take Off', '脱下'), 'cream', () => {
          const nextOutfit = applyClothingSelection(game.s.profile.outfit, slot, fallbackId);
          void game
            .do({ type: 'setOutfit', subject: 'self', outfit: nextOutfit })
            .then((ok) => {
              if (!ok) return;
              previewLook = { appearance: { ...game.s.profile.appearance }, outfit: { ...game.s.profile.outfit } };
              game.audio.click();
              render();
            });
        }),
      );
    }
    return h(
      'div',
      { class: 'oam-item-submenu', 'data-wb-submenu': item.id },
      h(
        'div',
        { class: 'oam-sub-head' },
        h('span', { class: 'oam-sub-art' }, artNode(game.content, item.assetId, { size: 34 })),
        h(
          'div',
          { class: 'oam-sub-meta' },
          h('span', { class: 'oam-sub-title' }, label(item.en, item.zh)),
          h('span', { class: 'oam-sub-status' }, isWorn ? '已穿戴' : '衣柜收纳中'),
        ),
      ),
      btns.length ? h('div', { class: 'oam-sub-actions' }, ...btns) : null,
    );
  };

  const render = () => {
    const pieces = game.content.fashionItems();
    const owned = new Set([...game.s.inventory.ownedItems, ...pieces.map(p => p.id)]);
    const phys = physicalOfSave(game.s);
    const visibleOutfit = resolveVisibleOutfit(game.s.profile.outfit);
    const stageLook: Look =
      isWardrobeActionMode
        ? { appearance: { ...game.s.profile.appearance }, outfit: { ...game.s.profile.outfit } }
        : previewLook;

    const stage = h('div', { class: `wardrobe-stage${twirling ? ' is-twirling' : ''}` });
    stage.innerHTML = renderCharacterSVG(stageLook, game.content, {
      pose: twirling ? 'twirl' : 'stand',
      expression: twirling ? 'happy' : 'smile',
      label: game.s.profile.nickname,
      ...(isWardrobeActionMode ? { equippedBags: equippedBagsViewOfSave(game.s) } : {}),
    });

    const canBuyLast =
      mode === 'tryon' &&
      lastPicked &&
      !lastPicked.none &&
      lastPicked.price > 0 &&
      !owned.has(lastPicked.id) &&
      Boolean(opts.onAddToBasket);

    const leftPane = h(
      'div',
      { class: 'wardrobe-left' },
      stage,
      h(
        'div',
        { class: 'wardrobe-left-actions' },
        candyBtn(label('Twirl!', '转圈展示'), 'pink', () => {
          game.audio.sparkle();
          twirling = true;
          celebrate();
          game.speakAction('Ta-da!');
          render();
          window.setTimeout(() => {
            twirling = false;
            if (root.isConnected) render();
          }, 900);
        }),
        canBuyLast && lastPicked
          ? candyBtn(label(`Add to Basket (${lastPicked.price})`, `放入购物篮 (${lastPicked.price}币)`), 'gold', () => {
              game.audio.coin();
              opts.onAddToBasket?.(lastPicked!);
            })
          : null,
        opts.onPhoto
          ? candyBtn(label('Take Photo', '魔镜留念'), 'purple', () => {
              game.audio.sparkle();
              opts.onPhoto?.(stageLook);
            })
          : null,
        // 55 号 §7：衣柜 / 美容院共用同一套搭配方案入口；魔镜纯试穿与鞋柜不保存整身方案
        mode === 'wardrobe'
          ? candyBtn(label('Outfit Presets', '搭配方案'), 'cream', () => {
              openOutfitPresetsModal(game, {
                getOutfit: () => ({ ...game.s.profile.outfit }),
                applyOutfit: async (outfit) => {
                  const ok = await game.do({ type: 'setOutfit', subject: 'self', outfit });
                  if (ok) {
                    previewLook = { ...previewLook, outfit: { ...game.s.profile.outfit } };
                    render();
                  }
                  return ok;
                },
                onApplied: () => render(),
              });
            }, { 'data-wardrobe-presets': 'true' })
          : null,
      ),
    );

    const tabs = h(
      'div',
      { class: 'wardrobe-tabs', role: 'tablist' },
      WARDROBE_CATS.map((c) =>
        h(
          'button',
          {
            type: 'button',
            role: 'tab',
            class: `wb-tab${activeCat === c.id ? ' active' : ''}`,
            'data-wb-cat': c.id,
            'aria-selected': activeCat === c.id ? 'true' : 'false',
            onclick: () => {
              game.audio.click();
              activeCat = c.id;
              currentPage = 0;
              selectedKey = null;
              render();
            },
          },
          h('span', { 'aria-hidden': 'true' }, c.icon),
          label(c.en, c.zh),
        ),
      ),
    );

    let tiles: HTMLElement[];
    let pager: HTMLElement | null = null;
    if (isWardrobeActionMode && activeCat === 'bags') {
      tiles = phys.bags.map((bag) => {
        const key = `bag:${bag.instanceId}`;
        const lbl = bagLabel(bag);
        const eq = bag.location.kind === 'equipped';
        const badge =
          bag.location.kind === 'equipped'
            ? bag.location.slot === 'back'
              ? '✓ 背部'
              : bag.location.slot === 'left_hand'
                ? '✓ 左手'
                : '✓ 右手'
            : bag.location.kind === 'home_rack'
              ? '玄关'
              : null;
        return h(
          'button',
          {
            type: 'button',
            class: `wb-item${selectedKey === key || eq ? ' active' : ''}`,
            'data-wb-bag': bag.instanceId,
            ...(bag.skinId ? { 'data-wb-item': bag.skinId } : {}),
            'aria-pressed': selectedKey === key || eq ? 'true' : 'false',
            onclick: () => {
              game.audio.click();
              selectedKey = selectedKey === key ? null : key;
              game.speakAction(lbl.en);
              render();
            },
          },
          h('span', { class: 'wb-item-art' }, svgNode(renderBagIconSVG(bag.defId, bag.skinId, 46))),
          h('span', { class: 'wb-item-name' }, label(lbl.en, lbl.zh)),
          badge ? h('span', { class: 'wb-price-pill' }, badge) : null,
        );
      });
    } else {
      const items = itemsForWardrobeTab([...pieces, ...game.content.raw.items.items], activeCat, mode === 'tryon' ? 'tryon' : owned);
      const itemById = new Map(items.map((it) => [it.id, it]));
      const ownedOrFree = new Set<string>(owned);
      for (const it of items) {
        if (it.price === 0) ownedOrFree.add(it.id);
      }
      const cards = groupCatalogByGeometry(items, ownedOrFree);
      const activeIds = cards.map((card) => {
        const pickedId = selectedSwatchByGeo.get(card.geometryId);
        return pickedId && itemById.has(pickedId) ? pickedId : card.defaultItemId;
      });
      const pageRes = thumbnailCache.renderVisiblePage(activeIds, currentPage, PAGE_SIZE, (id) => {
        const it = itemById.get(id);
        return it ? artSvg(game.content, it.assetId, { size: 46 }) : '';
      });
      currentPage = pageRes.page;
      const startIdx = pageRes.page * pageRes.pageSize;
      const visibleCards = cards.slice(startIdx, startIdx + pageRes.pageSize);

      const pickItem = (it: ItemDef, geoId: string) => {
        selectedSwatchByGeo.set(geoId, it.id);
        game.audio.pop();
        lastPicked = it;
        if (mode === 'tryon') {
          previewLook = trialLook(previewLook, it);
        } else {
          selectedKey = selectedKey === it.id ? null : it.id;
        }
        game.speakAction(it.en);
        render();
      };

      tiles = visibleCards.map((card, idx) => {
        const activeItemId = pageRes.visibleIds[idx] ?? card.defaultItemId;
        const it = itemById.get(activeItemId) ?? itemById.get(card.defaultItemId)!;
        const slot = it.slot as Slot;
        const isOwned = it.price === 0 || owned.has(it.id);
        const active =
          mode === 'tryon'
            ? previewLook.outfit[slot] === it.id
            : activeCat === 'handhelds'
              ? selectedKey === it.id ||
                (phys.hands.left_hand?.kind === 'wand' && phys.hands.left_hand.itemId === it.id) ||
                (phys.hands.right_hand?.kind === 'wand' && phys.hands.right_hand.itemId === it.id)
              : selectedKey === it.id || visibleOutfit[slot] === it.id;
        const handBadge =
          isWardrobeActionMode && activeCat === 'handhelds'
            ? phys.hands.left_hand?.kind === 'wand' && phys.hands.left_hand.itemId === it.id
              ? '✓ 左手'
              : phys.hands.right_hand?.kind === 'wand' && phys.hands.right_hand.itemId === it.id
                ? '✓ 右手'
                : null
            : null;
        const cachedSvg = pageRes.svgs.get(it.id);
        const artEl = cachedSvg ? svgNode(cachedSvg) : artNode(game.content, it.assetId, { size: 46 });
        const swatchBar =
          card.swatches.length > 1
            ? h(
                'div',
                { class: 'wb-swatch-row', 'data-wb-swatches': card.geometryId },
                card.swatches.map((sw) => {
                  const swItem = itemById.get(sw.itemId);
                  return h('button', {
                    type: 'button',
                    class: `wb-swatch-dot${sw.itemId === it.id ? ' is-selected' : ''}${sw.owned ? ' is-owned' : ''}`,
                    style: `background:${sw.color}`,
                    title: `${sw.paletteId}${sw.owned ? ' ✓' : ''}`,
                    'data-wb-swatch': sw.itemId,
                    'data-owned': sw.owned ? 'true' : 'false',
                    onclick: (ev: MouseEvent) => {
                      ev.stopPropagation();
                      if (swItem) pickItem(swItem, card.geometryId);
                    },
                  });
                }),
              )
            : null;

        return h(
          'div',
          { class: 'wb-item-wrap', 'data-wb-geo': card.geometryId },
          h(
            'button',
            {
              type: 'button',
              class: `wb-item${active ? ' active' : ''}${!isOwned ? ' is-tryon' : ''}`,
              'data-wb-item': it.id,
              'aria-pressed': active ? 'true' : 'false',
              onclick: () => pickItem(it, card.geometryId),
            },
            h('span', { class: 'wb-item-art' }, artEl),
            h('span', { class: 'wb-item-name' }, label(it.en, it.zh)),
            handBadge ? h('span', { class: 'wb-price-pill' }, handBadge) : null,
            !isOwned ? h('span', { class: 'wb-price-pill' }, `${it.price}`) : null,
          ),
          swatchBar,
        );
      });

      if (pageRes.totalPages > 1) {
        pager = h(
          'div',
          { class: 'wb-pager', 'data-wb-pager': 'true' },
          candyBtn(label('Prev', '上一页'), 'cream', () => {
            if (currentPage > 0) {
              currentPage -= 1;
              render();
            }
          }, { disabled: currentPage <= 0 }),
          h('span', { class: 'wb-pager-info' }, `${pageRes.page + 1} / ${pageRes.totalPages}`),
          candyBtn(label('Next', '下一页'), 'cream', () => {
            if (currentPage < pageRes.totalPages - 1) {
              currentPage += 1;
              render();
            }
          }, { disabled: currentPage >= pageRes.totalPages - 1 }),
        );
      }
    }

    const grid = h('div', { class: 'wardrobe-grid' }, tiles);
    const submenu = renderWardrobeSubmenu();
    const rightPane = h('div', { class: 'wardrobe-right' }, tabs, grid, pager, submenu);
    mount(root, leftPane, rightPane);
  };

  render();

  const handle = openModal({
    title: `${opts.titleEn ?? 'My Wardrobe'} ${opts.titleZh ?? '我的衣柜'}`,
    titleContent: label(opts.titleEn ?? 'My Wardrobe', opts.titleZh ?? '我的衣柜'),
    closeContent: label('Done', '换好啦'),
    className: 'modal-wardrobe',
    content: root,
    onClose: () => game.voice.stop(),
  });

  game.speakAction(opts.titleEn ?? 'Wardrobe');
  return handle;
}
