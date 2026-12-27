/**
 * 全局「My Bags / 随身物品」面板（Doc 38 §17.4 / §18.1 + Doc 40 §4 收口）。
 *
 * - 顶部 HUD 固定顺序 Wallet → Phone → Bags → Map，Bags 始终可见（空手无包也显示 Empty 状态与走去玄关/衣柜引导）；
 * - 专注展示当前随身携带的背部双肩包、左手、右手状态（含手持物示意）以及包内真实物品网格；
 * - 绝不提供家中挂包架远程装备、绝不提供远程卸包按钮、绝不从 HUD 远程取家中冰箱食材；
 * - 支持随身即食吃/喝（档位 1 强在线权威）、两包之间打开共享 TransferView 互相整理，以及门店领取台未领取提醒。
 */
import type { Game } from '../../game';
import {
  bagCapacityUnits,
  bagLabel,
  bagStacks,
  bagUsedUnits,
  displayNameOfItem,
  getEquippedBags,
  HOME_DISH_MAP,
  normalizePhysicalInventory,
  resolveSupermarketSku,
  stacksAtPickupCounter,
  WEARABLE_HANDHELD_MAP,
  type BagInstance,
  type InventoryStack,
} from '../../core/inventory/inventory';
import { economyGateway } from '../../storage/economyGateway';
import { renderBagIconSVG, renderHandheldIconSVG } from '../../renderers/inventory/bagArt';
import { bilingual } from '../../ui/education/bilingual';
import { h, mount, svgNode } from '../../ui/dom';
import { candyBtn, openModal, toast, type ModalHandle } from '../../ui/feedback';
import { openTransferView } from './transferView';

interface PicnicHost {
  canOpen(): boolean;
  open(bagId: string): void;
}

const picnicHosts = new WeakMap<Game, PicnicHost>();

export function bindTownPicnic(game: Game, host: PicnicHost): () => void {
  picnicHosts.set(game, host);
  return () => {
    if (picnicHosts.get(game) === host) picnicHosts.delete(game);
  };
}

export function openMyBagsPanel(game: Game, currentMapId = 'home'): ModalHandle {
  const lang = game.s.settings.languageMode;
  let selectedBagId: string | null = null;
  let selectedStackId: string | null = null;
  let busy = false;

  const root = h('div', { class: 'my-bags-panel', 'data-my-bags-panel': 'true' });

  const getPhysical = () =>
    normalizePhysicalInventory(
      game.s.inventory.physical,
      game.s.profile.characterId,
      game.s.inventory.pantry,
      game.s.inventory.treats,
      game.s.inventory.ownedItems,
    );

  const consumeCarried = async (stack: InventoryStack, feedPet = false) => {
    if (busy) return;
    busy = true;
    try {
      const res = await economyGateway.submit(game, { kind: 'consume_item', stackId: stack.stackId, currentMapId, feedPet });
      if (!res.ok) {
        toast(`${res.messageEn} ${res.messageZh}`, 'info', 2400);
        return;
      }
      game.audio.sparkle();
      const meta = displayNameOfItem(stack.itemKind, stack.sku);
      toast(feedPet ? `喂给宠物啦：${meta.zh}！` : `享用完毕：${meta.zh}！`, 'success', 1800);
    } catch (e) {
      toast(e instanceof Error ? e.message : '现在不能食用这件物品哦', 'info', 2200);
    } finally {
      busy = false;
      render();
    }
  };

  const renderSlotCard = (
    slotKey: 'back' | 'left_hand' | 'right_hand',
    titleEn: string,
    titleZh: string,
    bag: BagInstance | undefined,
    handheldId: string | null,
    twoHandBusy: boolean,
  ): HTMLElement => {
    const phys = getPhysical();
    const used = bag ? bagUsedUnits(phys, bag.instanceId) : 0;
    const cap = bag ? bagCapacityUnits(phys, bag.instanceId) : 0;
    const lbl = bag ? bagLabel(bag) : null;
    const handheldDef = handheldId ? WEARABLE_HANDHELD_MAP[handheldId] : undefined;
    const isSel = Boolean(bag && selectedBagId === bag.instanceId);
    return h(
      'div',
      {
        class: `mb-slot-card mb-equip-card${isSel ? ' is-selected' : ''}${bag || handheldDef ? ' is-filled' : ' is-empty'}`,
        'data-mb-slot': slotKey,
        role: bag ? 'button' : undefined,
        tabindex: bag ? 0 : undefined,
        'aria-pressed': bag ? String(isSel) : undefined,
        onclick: () => {
          if (bag) {
            selectedBagId = bag.instanceId;
            selectedStackId = null;
            render();
          }
        },
      },
      h('div', { class: 'mb-slot-label' }, bilingual(titleEn, titleZh, lang)),
      bag
        ? h(
            'div',
            { class: 'mb-slot-body' },
            svgNode(renderBagIconSVG(bag.defId, bag.skinId, 38, cap > 0 ? used / cap : 0), { class: 'mb-slot-svg' }),
            h('div', { class: 'mb-slot-name' }, bilingual(lbl!.en, lbl!.zh, lang)),
            h('div', { class: 'mb-slot-cap' }, `${used}/${cap}`),
          )
        : handheldDef
          ? h(
              'div',
              { class: 'mb-slot-body', 'data-mb-handheld': handheldDef.id },
              svgNode(renderHandheldIconSVG(handheldDef.id, 38, handheldDef.zh), { class: 'mb-slot-svg' }),
              h('div', { class: 'mb-slot-name' }, bilingual(handheldDef.en, handheldDef.zh, lang)),
              h('div', { class: 'mb-slot-cap' }, bilingual('Handheld', '手持物', lang)),
            )
          : h(
              'div',
              { class: 'mb-slot-empty' },
              twoHandBusy && slotKey !== 'back'
                ? bilingual('Holding Cart', '双手推车中', lang)
                : bilingual('Empty', '空着', lang),
            ),
    );
  };

  const renderInspector = (stack: InventoryStack | null, emptyBag: boolean): HTMLElement => {
    if (!stack) {
      return h(
        'div',
        { class: 'mb-inspector is-empty' },
        h(
          'div',
          { class: 'mb-empty-box' },
          emptyBag
            ? bilingual('This bag is empty.', '这个包目前空空的。', lang)
            : bilingual('Tap an item slot to inspect it.', '点选左侧格子查看物品详情。', lang),
        ),
      );
    }
    const meta = displayNameOfItem(stack.itemKind, stack.sku);
    const skuDef = stack.itemKind === 'pantry' ? resolveSupermarketSku(stack.sku) : undefined;
    const isPetTreat = stack.itemKind === 'treat' && HOME_DISH_MAP.get(stack.sku)?.category === 'pet';
    const canEat = stack.itemKind === 'treat' ? !isPetTreat : Boolean(skuDef?.readyToEat);
    const isDrink = Boolean(skuDef?.isDrink);
    return h(
      'div',
      { class: 'mb-inspector', 'data-mb-inspector': stack.stackId },
      h(
        'div',
        { class: 'mb-inspector-meta' },
        h('span', { class: 'mb-inspector-ico' }, meta.icon),
        h(
          'div',
          { class: 'mb-inspector-text' },
          h('div', { class: 'mb-inspector-name' }, bilingual(meta.en, meta.zh, lang)),
          h('span', { class: 'mb-inspector-qty' }, `×${stack.quantity}`),
        ),
      ),
      h(
        'div',
        { class: 'mb-inspector-actions' },
        canEat
          ? candyBtn(
              bilingual(isDrink ? 'Drink' : 'Eat', isDrink ? '喝一口' : '吃一口', lang),
              'pink',
              () => void consumeCarried(stack, false),
              { class: 'btn-sm', disabled: busy },
            )
          : null,
        isPetTreat
          ? candyBtn(
              bilingual('Feed Pet', '喂宠物', lang),
              'gold',
              () => void consumeCarried(stack, true),
              { class: 'btn-sm', disabled: busy },
            )
          : null,
      ),
    );
  };

  const render = () => {
    const phys = getPhysical();
    const equipped = getEquippedBags(phys);
    const backBag = equipped.find((b) => b.location.kind === 'equipped' && b.location.slot === 'back');
    const leftBag = equipped.find((b) => b.location.kind === 'equipped' && b.location.slot === 'left_hand');
    const rightBag = equipped.find((b) => b.location.kind === 'equipped' && b.location.slot === 'right_hand');
    const leftHandheld = phys.hands.left_hand?.kind === 'wand' ? phys.hands.left_hand.itemId : null;
    const rightHandheld = phys.hands.right_hand?.kind === 'wand' ? phys.hands.right_hand.itemId : null;
    const twoHandBusy = Boolean(phys.hands.twoHandTool);

    if (!selectedBagId || !equipped.some((b) => b.instanceId === selectedBagId)) {
      selectedBagId = equipped[0]?.instanceId ?? null;
      selectedStackId = null;
    }
    const activeBag = equipped.find((b) => b.instanceId === selectedBagId) ?? null;
    const activeStacks = activeBag ? bagStacks(phys, activeBag.instanceId) : [];
    if (!selectedStackId || !activeStacks.some((st) => st.stackId === selectedStackId)) {
      selectedStackId = activeStacks[0]?.stackId ?? null;
    }
    const selectedStack = activeStacks.find((st) => st.stackId === selectedStackId) ?? null;
    const activeUsed = activeBag ? bagUsedUnits(phys, activeBag.instanceId) : 0;
    const activeCap = activeBag ? bagCapacityUnits(phys, activeBag.instanceId) : 0;
    const slotCount = activeBag ? Math.max(activeCap, activeStacks.length) : 0;
    const fillPct = activeCap > 0 ? Math.min(100, Math.round((activeUsed / activeCap) * 100)) : 0;
    const pickupItems = stacksAtPickupCounter(phys);
    const picnic = currentMapId === 'town' ? picnicHosts.get(game) : undefined;
    const showPicnic = activeBag && picnic?.canOpen() && activeStacks.some((stack) =>
      stack.itemKind === 'treat' && HOME_DISH_MAP.get(stack.sku)?.category !== 'pet');
    const showBackpackTip =
      !backBag && !phys.firstUseGuidesDone.includes('equip_bag') && currentMapId === 'home';

    const slotCells: HTMLElement[] = [];
    if (activeBag) {
      for (let i = 0; i < slotCount; i++) {
        const st = activeStacks[i];
        if (st) {
          const meta = displayNameOfItem(st.itemKind, st.sku);
          const isSel = selectedStackId === st.stackId;
          slotCells.push(
            h(
              'button',
              {
                type: 'button',
                class: `mb-wow-slot is-filled${isSel ? ' is-selected' : ''}`,
                'data-mb-stack': st.stackId,
                'aria-pressed': String(isSel),
                title: `${meta.en} ${meta.zh} ×${st.quantity}`,
                onclick: () => {
                  selectedStackId = st.stackId;
                  render();
                },
              },
              h('span', { class: 'mb-wow-ico' }, meta.icon),
              h('span', { class: 'mb-wow-name' }, meta.en),
              h('span', { class: 'mb-wow-qty' }, `×${st.quantity}`),
            ),
          );
        } else {
          slotCells.push(h('div', { class: 'mb-wow-slot is-empty', 'aria-hidden': 'true' }));
        }
      }
    }

    mount(
      root,
      // 温和文字引导：不提供远程穿戴按钮，引导走到玄关挂架或卧室衣柜亲自背上双肩包
      showBackpackTip
        ? h(
            'div',
            { class: 'mb-guide-banner', 'data-backpack-guide': 'true' },
            h(
              'div',
              { class: 'mb-guide-text' },
              bilingual(
                'Tip: Walk to the Entryway Bag Rack or Bedroom Wardrobe to wear your Backpack and keep both hands free!',
                '小提示：走到玄关挂包架或卧室大衣柜，就能亲自背上双肩包，解放双手超顺手！',
                lang,
              ),
            ),
            h(
              'div',
              { class: 'mb-guide-actions' },
              candyBtn(
                bilingual('Got it', '知道了', lang),
                'cream',
                () => void game.do({ type: 'markFirstUseGuideDone', guideId: 'equip_bag' }).then(() => render()),
                { class: 'btn-xs' },
              ),
            ),
          )
        : null,
      // 领取台未领取提醒（防止买完忘拿）
      pickupItems.length > 0
        ? h(
            'div',
            { class: 'mb-pickup-alert', role: 'status' },
            bilingual(
              `You have ${pickupItems.reduce((s, i) => s + i.quantity, 0)} paid item(s) waiting at the store pickup counter!`,
              `你有 ${pickupItems.reduce((s, i) => s + i.quantity, 0)} 件已付款商品还在门店领取台等你拿走哦！`,
              lang,
            ),
          )
        : null,
      // WoW 风格双栏布局：左侧主背包格子 + 底部详情栏；右侧竖排背部/左手/右手随身槽位
      h(
        'div',
        { class: 'mb-wow-layout' },
        h(
          'section',
          { class: 'mb-vault-pane' },
          activeBag
            ? [
                h(
                  'div',
                  { class: 'mb-vault-head' },
                  h(
                    'div',
                    { class: 'mb-vault-title' },
                    svgNode(renderBagIconSVG(activeBag.defId, activeBag.skinId, 32, activeCap > 0 ? activeUsed / activeCap : 0)),
                    h(
                      'div',
                      { class: 'mb-vault-title-text' },
                      bilingual(bagLabel(activeBag).en, bagLabel(activeBag).zh, lang),
                      h('span', { class: 'mb-cap-pill' }, `${activeUsed}/${activeCap}`),
                    ),
                  ),
                  h(
                    'div',
                    { class: 'mb-vault-actions' },
                    showPicnic ? candyBtn(bilingual('Picnic', '野餐', lang), 'mint', () => {
                      handle.close();
                      picnic!.open(activeBag.instanceId);
                    }, { class: 'btn-xs', 'data-town-picnic': 'true' }) : null,
                    equipped.length >= 2
                      ? candyBtn(
                          bilingual('Move Between Bags', '包之间整理', lang),
                          'cream',
                          () => {
                            const other = equipped.find((b) => b.instanceId !== activeBag.instanceId)!;
                            const otherLbl = bagLabel(other);
                            openTransferView(game, {
                              initialLeftEndpoint: { kind: 'bag', bagId: activeBag.instanceId },
                              rightEndpoint: { kind: 'bag', bagId: other.instanceId },
                              rightTitleEn: otherLbl.en,
                              rightTitleZh: otherLbl.zh,
                              onChanged: () => render(),
                            });
                          },
                          { class: 'btn-xs' },
                        )
                      : null,
                  ),
                ),
                h(
                  'div',
                  { class: 'mb-cap-bar', role: 'progressbar', 'aria-valuenow': activeUsed, 'aria-valuemin': 0, 'aria-valuemax': activeCap },
                  h('div', { class: 'mb-cap-fill', style: `width:${fillPct}%` }),
                ),
                h('div', { class: 'mb-wow-grid' }, ...slotCells),
                renderInspector(selectedStack, activeStacks.length === 0),
              ]
            : h(
                'div',
                { class: 'mb-empty-box', 'data-mb-empty-state': 'true' },
                bilingual(
                  currentMapId === 'home'
                    ? 'Empty — Walk to the Entryway Bag Rack or Bedroom Wardrobe to pick up a bag.'
                    : 'Empty — You are not carrying any bags right now. Pick up a bag at home!',
                  currentMapId === 'home'
                    ? '空手状态 — 走到玄关挂包架或卧室衣柜，就可以拿起或背上包包哦。'
                    : '空手状态 — 你现在身上没有背包或手提包，回家在玄关或衣柜就能拿包哦。',
                  lang,
                ),
              ),
        ),
        h(
          'aside',
          { class: 'mb-equip-sidebar', 'aria-label': 'Carried slots 随身槽位' },
          h('div', { class: 'mb-sidebar-head' }, bilingual('Carried', '随身槽位', lang)),
          renderSlotCard('back', 'Back', '背部双肩包', backBag, null, twoHandBusy),
          renderSlotCard('left_hand', 'Left Hand', '左手', leftBag, leftHandheld, twoHandBusy),
          renderSlotCard('right_hand', 'Right Hand', '右手', rightBag, rightHandheld, twoHandBusy),
        ),
      ),
    );
  };

  render();
  const off = game.subscribe(() => render());
  window.dispatchEvent(new CustomEvent('xw:overlay-toggle', { detail: { open: true, source: 'my-bags' } }));

  const handle = openModal({
    title: 'My Bags · 随身物品',
    className: 'modal-my-bags',
    closable: true,
    content: root,
    onClose: () => {
      off();
      window.dispatchEvent(new CustomEvent('xw:overlay-toggle', { detail: { open: false, source: 'my-bags' } }));
    },
  });
  return handle;
}
