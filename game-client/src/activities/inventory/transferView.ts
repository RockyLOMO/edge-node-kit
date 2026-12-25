/**
 * 共享双容器交互面板（TransferView，Doc 38 §18.3 + 采纳建议 #3 儿童极简默认层）。
 *
 * 共用于：冰箱、食品柜、玩具箱、书架、包与包、领取台、员工储物柜等任意双容器场景。
 * - 儿童极简默认层：首屏突出 ① 点一下物品 = 转移 1 个；② 醒目 Store All / Take All 主按钮；
 * - 轻量「Multi / 多选与数量」切换与角标步进器展开完整 T80 能力（指定数量、多选批量、计划预览与跳过明细）；
 * - 档位 2 本地即时提交 + 后台角色级串行队列落盘，连续转移保持面板打开、保留选中包与滚动位置不跳顶！
 */
import type { Game } from '../../game';
import {
  bagLabel,
  displayNameOfItem,
  endpointCapacityInfo,
  getEquippedBags,
  normalizePhysicalInventory,
  planContainerTransfer,
  sizeUnitsOfItem,
  stacksInEndpoint,
  type ContainerEndpoint,
  type ContainerTransferPlan,
  type InventoryStack,
} from '../../core/inventory/inventory';
import { economyGateway, shouldUseServerEconomy } from '../../storage/economyGateway';
import { renderBagIconSVG } from '../../renderers/inventory/bagArt';
import { bilingual } from '../../ui/education/bilingual';
import { h, mount, svgNode } from '../../ui/dom';
import { candyBtn, openModal, toast, type ModalHandle } from '../../ui/feedback';

export interface TransferViewOptions {
  /** 右侧固定容器（如家中冰箱、食品柜、玩具箱）或第二个包 */
  readonly rightEndpoint: ContainerEndpoint;
  readonly rightTitleEn: string;
  readonly rightTitleZh: string;
  /** 可选指定左侧初始容器（默认自动选第一个已装备包或有货的随身包） */
  readonly initialLeftEndpoint?: ContainerEndpoint;
  readonly leftTitleEn?: string;
  readonly leftTitleZh?: string;
  /** 可选自定义来源列表（例如领取台→随身包） */
  readonly customLeftEndpoints?: readonly { endpoint: ContainerEndpoint; en: string; zh: string }[];
  readonly awaitAuthority?: boolean;
  readonly onChanged?: () => void;
}

export function openTransferView(game: Game, opts: TransferViewOptions): ModalHandle {
  const lang = game.s.settings.languageMode;
  let multiMode = false;
  let submitting = false;
  const selectedQty = new Map<string, number>();
  let pendingPlan: ContainerTransferPlan | null = null;
  let feedbackText = '';

  const getPhysical = () =>
    normalizePhysicalInventory(
      game.s.inventory.physical,
      game.s.profile.characterId,
      game.s.inventory.pantry,
      game.s.inventory.treats,
      game.s.inventory.ownedItems,
    );

  const resolveLeftOptions = () => {
    if (opts.customLeftEndpoints && opts.customLeftEndpoints.length > 0) {
      return [...opts.customLeftEndpoints];
    }
    const phys = getPhysical();
    const equipped = getEquippedBags(phys);
    return equipped.map((b) => {
      const lbl = bagLabel(b);
      return {
        endpoint: { kind: 'bag' as const, bagId: b.instanceId } as ContainerEndpoint,
        en: lbl.en,
        zh: lbl.zh,
        bag: b,
      };
    });
  };

  let leftOptions = resolveLeftOptions();
  let activeLeft: ContainerEndpoint | null =
    opts.initialLeftEndpoint ?? (leftOptions[0]?.endpoint ?? null);

  const body = h('div', { class: 'transfer-view', 'data-transfer-view': 'true' });

  const commitPlan = async (plan: ContainerTransferPlan): Promise<void> => {
    if (submitting || plan.items.length === 0) return;
    submitting = true;
    try {
      const items = plan.items.map((it) => ({ stackId: it.stackId, quantity: it.quantity }));
      // 采纳建议 #2：纯位置转移走本地即时动画 + 角色级串行权威队列（60fps 手感 + 权威落盘）
      const command = {
        kind: 'inventory_transfer' as const,
        source: plan.source,
        target: plan.target,
        expectedRevision: plan.expectedRevision,
        items,
      };
      if (opts.awaitAuthority && shouldUseServerEconomy(game)) {
        const outcome = await economyGateway.submit(game, command);
        if (!outcome.ok) {
          feedbackText = `${outcome.messageEn} ${outcome.messageZh}`;
          toast(feedbackText, 'info', 2200);
          return;
        }
      } else {
        const accepted = await game.do({
          type: 'transferInventory',
          source: plan.source,
          target: plan.target,
          expectedRevision: plan.expectedRevision,
          items,
        });
        if (!accepted) return;
      }
      game.audio.pop();
      selectedQty.clear();
      pendingPlan = null;
      const movedEn = `Moved ${plan.totalQuantity} item${plan.totalQuantity > 1 ? 's' : ''}!`;
      const movedZh = `已整理 ${plan.totalQuantity} 件物品！`;
      const skipNote =
        plan.skipped.length > 0
          ? ` (${plan.skipped.length} stayed / ${plan.skipped.length} 件保留原位)`
          : '';
      feedbackText = `${movedEn} ${movedZh}${skipNote}`;
      opts.onChanged?.();
    } catch (e) {
      const msg = e instanceof Error ? e.message : '转移失败，请重试';
      feedbackText = msg;
      toast(msg, 'info', 2200);
    } finally {
      submitting = false;
      renderPreserveScroll();
    }
  };

  const quickTransferOne = (source: ContainerEndpoint, target: ContainerEndpoint, stack: InventoryStack) => {
    const phys = getPhysical();
    const plan = planContainerTransfer(phys, {
      source,
      target,
      mode: 'single',
      selections: [{ stackId: stack.stackId, quantity: 1 }],
    });
    if (plan.items.length === 0) {
      const reason = plan.skipped[0];
      feedbackText = reason ? `${reason.reasonEn} ${reason.reasonZh}` : '装不下啦！';
      toast(feedbackText, 'info', 2200);
      renderPreserveScroll();
      return;
    }
    void commitPlan(plan);
  };

  const triggerBulkPreview = (source: ContainerEndpoint, target: ContainerEndpoint, mode: 'store_all' | 'take_all' | 'batch') => {
    const phys = getPhysical();
    const selections =
      mode === 'batch'
        ? [...selectedQty.entries()]
            .filter(([, q]) => q > 0)
            .map(([stackId, quantity]) => ({ stackId, quantity }))
        : undefined;
    const plan = planContainerTransfer(phys, { source, target, mode, selections });
    if (plan.items.length === 0) {
      const firstSkip = plan.skipped[0];
      feedbackText = firstSkip
        ? `${firstSkip.reasonEn} ${firstSkip.reasonZh}`
        : '没有可移动的物品哦 (Nothing to move).';
      toast(feedbackText, 'info', 2200);
      renderPreserveScroll();
      return;
    }
    // 若无跳过项且是儿童一键 Store All / Take All，直接原子提交；有跳过项或批量多选则先显示清晰预览让孩子确认
    if (plan.skipped.length === 0 && mode !== 'batch') {
      void commitPlan(plan);
    } else {
      pendingPlan = plan;
      renderPreserveScroll();
    }
  };

  const renderColumn = (
    side: 'left' | 'right',
    endpoint: ContainerEndpoint | null,
    otherEndpoint: ContainerEndpoint | null,
    titleEn: string,
    titleZh: string,
  ): HTMLElement => {
    const phys = getPhysical();
    if (!endpoint) {
      return h(
        'section',
        { class: `tv-col tv-col-${side}`, 'data-tv-side': side },
        h('div', { class: 'tv-col-head' }, bilingual(titleEn, titleZh, lang)),
        h(
          'div',
          { class: 'tv-empty-hint' },
          bilingual(
            'No bag equipped yet! Equip your Backpack from My Bags first.',
            '身上还没有背包哦！先从右上角「随身背包」背上双肩包吧。',
            lang,
          ),
        ),
      );
    }

    const cap = endpointCapacityInfo(phys, endpoint);
    const stacks = stacksInEndpoint(phys, endpoint);
    const pct = cap.capacity > 0 ? Math.min(100, Math.round((cap.used / cap.capacity) * 100)) : 0;

    return h(
      'section',
      { class: `tv-col tv-col-${side}`, 'data-tv-side': side },
      h(
        'div',
        { class: 'tv-col-head' },
        h('div', { class: 'tv-col-title' }, bilingual(titleEn, titleZh, lang)),
        cap.capacity < 900
          ? h(
              'div',
              { class: 'tv-cap-pill', 'data-tv-cap': `${cap.used}/${cap.capacity}` },
              `${cap.used}/${cap.capacity}`,
            )
          : null,
      ),
      cap.capacity < 900
        ? h(
            'div',
            { class: 'tv-cap-bar', role: 'progressbar', 'aria-valuenow': String(cap.used), 'aria-valuemax': String(cap.capacity) },
            h('div', { class: 'tv-cap-fill', style: `width:${pct}%` }),
          )
        : null,
      h(
        'div',
        { class: 'tv-grid', 'data-tv-scroll': side },
        stacks.length === 0
          ? h('div', { class: 'tv-empty' }, bilingual('Empty', '空空的', lang))
          : stacks.map((st) => {
              const meta = displayNameOfItem(st.itemKind, st.sku);
              const unitSz = sizeUnitsOfItem(st.itemKind, st.sku);
              const picked = selectedQty.get(st.stackId) ?? 0;
              return h(
                'div',
                {
                  class: `tv-item-card${picked > 0 ? ' is-selected' : ''}`,
                  'data-tv-stack-id': st.stackId,
                  'data-tv-sku': st.sku,
                },
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'tv-item-main',
                    disabled: submitting || !otherEndpoint,
                    'aria-label': `${meta.en} ${meta.zh} ×${st.quantity}`,
                    onclick: () => {
                      if (!otherEndpoint) return;
                      if (!multiMode) {
                        quickTransferOne(endpoint, otherEndpoint, st);
                      } else {
                        const nextQ = picked > 0 ? 0 : st.quantity;
                        if (nextQ > 0) selectedQty.set(st.stackId, nextQ);
                        else selectedQty.delete(st.stackId);
                        renderPreserveScroll();
                      }
                    },
                  },
                  h('span', { class: 'tv-item-ico', 'aria-hidden': 'true' }, meta.icon),
                  h('span', { class: 'tv-item-name' }, bilingual(meta.en, meta.zh, lang)),
                  h('span', { class: 'tv-item-qty' }, `×${st.quantity}`),
                  h('span', { class: 'tv-item-units' }, `${unitSz}u`),
                ),
                // 角标数量步进器（仅在 Multi / 数量模式显示，默认首屏保持儿童极简！）
                multiMode && side === 'left'
                  ? h(
                      'div',
                      { class: 'tv-stepper' },
                      h(
                        'button',
                        {
                          type: 'button',
                          class: 'tv-step-btn',
                          onclick: (e: Event) => {
                            e.stopPropagation();
                            const v = Math.max(0, (selectedQty.get(st.stackId) ?? 0) - 1);
                            if (v === 0) selectedQty.delete(st.stackId);
                            else selectedQty.set(st.stackId, v);
                            renderPreserveScroll();
                          },
                        },
                        '−',
                      ),
                      h('span', { class: 'tv-step-val' }, String(picked)),
                      h(
                        'button',
                        {
                          type: 'button',
                          class: 'tv-step-btn',
                          onclick: (e: Event) => {
                            e.stopPropagation();
                            const v = Math.min(st.quantity, (selectedQty.get(st.stackId) ?? 0) + 1);
                            selectedQty.set(st.stackId, v);
                            renderPreserveScroll();
                          },
                        },
                        '+',
                      ),
                    )
                  : null,
              );
            }),
      ),
      // 醒目的一键全部操作主按钮（极简默认层核心操作 ②）
      otherEndpoint && stacks.length > 0
        ? h(
            'div',
            { class: 'tv-col-foot' },
            candyBtn(
              side === 'left'
                ? bilingual('Store All →', '全部放进去 →', lang)
                : bilingual('← Take All', '← 全部放进包', lang),
              side === 'left' ? 'mint' : 'pink',
              () => triggerBulkPreview(endpoint, otherEndpoint, side === 'left' ? 'store_all' : 'take_all'),
              {
                class: 'btn-sm tv-bulk-btn',
                'data-tv-bulk': side === 'left' ? 'store_all' : 'take_all',
                disabled: submitting,
              },
            ),
          )
        : null,
    );
  };

  const renderPreserveScroll = () => {
    const scrollMap = new Map<string, number>();
    body.querySelectorAll<HTMLElement>('[data-tv-scroll]').forEach((el) => {
      scrollMap.set(el.dataset.tvScroll ?? '', el.scrollTop);
    });

    leftOptions = resolveLeftOptions();
    if (activeLeft && activeLeft.kind === 'bag') {
      const curBagId = activeLeft.bagId;
      if (!leftOptions.some((o) => o.endpoint.kind === 'bag' && o.endpoint.bagId === curBagId)) {
        activeLeft = leftOptions[0]?.endpoint ?? null;
      }
    } else if (!activeLeft && leftOptions.length > 0) {
      activeLeft = leftOptions[0].endpoint;
    }

    const activeLeftMeta = leftOptions.find((o) => JSON.stringify(o.endpoint) === JSON.stringify(activeLeft));
    const selectedCount = [...selectedQty.values()].reduce((a, b) => a + b, 0);

    mount(
      body,
      // 顶部：随身包选择条 + 轻量 Multi 开关（极简默认层默认关闭 Multi）
      h(
        'div',
        { class: 'tv-toolbar' },
        h(
          'div',
          { class: 'tv-bag-tabs' },
          leftOptions.map((opt) => {
            const isActive = JSON.stringify(opt.endpoint) === JSON.stringify(activeLeft);
            const bagRef = 'bag' in opt ? (opt.bag as { defId: import('../../core/inventory/inventory').BagDefId; skinId?: string } | undefined) : undefined;
            return h(
              'button',
              {
                type: 'button',
                class: `tv-bag-tab${isActive ? ' is-active' : ''}`,
                onclick: () => {
                  activeLeft = opt.endpoint;
                  selectedQty.clear();
                  pendingPlan = null;
                  renderPreserveScroll();
                },
              },
              bagRef ? svgNode(renderBagIconSVG(bagRef.defId, bagRef.skinId, 20), { class: 'tv-bag-ico' }) : null,
              bilingual(opt.en, opt.zh, lang),
            );
          }),
        ),
        h(
          'button',
          {
            type: 'button',
            class: `tv-multi-toggle${multiMode ? ' is-on' : ''}`,
            'data-tv-multi-toggle': 'true',
            'aria-pressed': multiMode ? 'true' : 'false',
            onclick: () => {
              multiMode = !multiMode;
              if (!multiMode) selectedQty.clear();
              renderPreserveScroll();
            },
          },
          bilingual(multiMode ? 'Simple Mode' : 'Multi / Qty', multiMode ? '极简点选' : '多选与数量', lang),
        ),
      ),
      h(
        'p',
        { class: 'tv-tip' },
        bilingual(
          multiMode
            ? 'Pick quantities or multiple items, then tap Move Selected.'
            : 'Tap an item to move 1, or tap Store All / Take All!',
          multiMode
            ? '勾选多件或用 +/− 选数量，再点「批量转移」哦！'
            : '点一下物品马上转移 1 个，或直接点「全部放进去 / 全部取出」！',
          lang,
        ),
      ),
      h(
        'div',
        { class: 'tv-columns' },
        renderColumn(
          'left',
          activeLeft,
          opts.rightEndpoint,
          opts.leftTitleEn ?? activeLeftMeta?.en ?? 'My Bag',
          opts.leftTitleZh ?? activeLeftMeta?.zh ?? '我的包',
        ),
        renderColumn('right', opts.rightEndpoint, activeLeft, opts.rightTitleEn, opts.rightTitleZh),
      ),
      multiMode && selectedCount > 0 && activeLeft
        ? h(
            'div',
            { class: 'tv-batch-bar' },
            candyBtn(
              bilingual(`Move Selected (${selectedCount})`, `批量转移 (${selectedCount}件)`, lang),
              'purple',
              () => triggerBulkPreview(activeLeft!, opts.rightEndpoint, 'batch'),
              { class: 'btn-sm', 'data-tv-batch-confirm': 'true', disabled: submitting },
            ),
          )
        : null,
      pendingPlan
        ? h(
            'div',
            { class: 'tv-plan-preview', 'data-tv-plan-preview': 'true' },
            h(
              'div',
              { class: 'tv-plan-summary' },
              bilingual(
                `Ready to move ${pendingPlan.totalQuantity} item(s). ${pendingPlan.skipped.length} item(s) will stay:`,
                `准备转移 ${pendingPlan.totalQuantity} 件物品，有 ${pendingPlan.skipped.length} 件会保留在原位：`,
                lang,
              ),
            ),
            pendingPlan.skipped.length > 0
              ? h(
                  'ul',
                  { class: 'tv-skip-list' },
                  pendingPlan.skipped.slice(0, 5).map((sk) =>
                    h('li', null, `${displayNameOfItem(sk.itemKind, sk.sku).zh} ×${sk.quantity} — ${sk.reasonZh}`),
                  ),
                )
              : null,
            h(
              'div',
              { class: 'tv-plan-actions' },
              candyBtn(bilingual('Confirm Move', '确认转移', lang), 'mint', () => void commitPlan(pendingPlan!), {
                class: 'btn-sm',
                'data-tv-plan-commit': 'true',
                disabled: submitting,
              }),
              candyBtn(bilingual('Cancel', '取消', lang), 'cream', () => {
                pendingPlan = null;
                renderPreserveScroll();
              }, { class: 'btn-sm' }),
            ),
          )
        : null,
      feedbackText ? h('div', { class: 'tv-feedback', role: 'status' }, feedbackText) : null,
    );

    body.querySelectorAll<HTMLElement>('[data-tv-scroll]').forEach((el) => {
      const prevTop = scrollMap.get(el.dataset.tvScroll ?? '');
      if (prevTop !== undefined) el.scrollTop = prevTop;
    });
  };

  renderPreserveScroll();
  const off = game.subscribe(() => renderPreserveScroll());
  window.dispatchEvent(new CustomEvent('xw:overlay-toggle', { detail: { open: true, source: 'transfer-view' } }));

  return openModal({
    title: `${opts.rightTitleEn} · ${opts.rightTitleZh}`,
    className: 'modal-transfer-view',
    closable: true,
    content: body,
    onClose: () => {
      off();
      window.dispatchEvent(new CustomEvent('xw:overlay-toggle', { detail: { open: false, source: 'transfer-view' } }));
    },
  });
}
