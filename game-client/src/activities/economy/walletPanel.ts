/**
 * 随身钱包展开浮层（Doc 37 §5.2 & §11.2）。
 *
 * 原则：
 * - 点击顶部栏「随身钱包图标」展开查看当前随身纸币、硬币、存单、三项容量进度条及资产分布总览；
 * - 明确区分 5 币硬币（coin_5）与 5 币纸币（bill_5），绝不私自合币；
 * - 只展示家中存钱罐与银行的只读总览，绝不允许从这里远程存取存钱罐；
 * - 支持购买与切换随身钱包档位（starter / medium / large），接入 EconomyGateway（含离线提醒与同 commandId 重试）。
 */
import type { Game } from '../../game';
import {
  BILL_DENOM_IDS,
  COIN_DENOM_IDS,
  DENOM_SPEC_MAP,
  WALLET_TIERS,
  canEquipWalletTier,
  cloneCashBag,
  emptyCashBag,
  sumCash,
  walletUsage,
  type DenomId,
  type WalletTierId,
} from '../../core/economy/currency';
import { makeId } from '../../core/rng';
import { renderDenomSVG, renderWalletIconSVG } from '../../renderers/economy/currency';
import {
  economyGateway,
  isEconomyOnline,
  renderEconomyRetryBar,
  renderOfflineEconomyBanner,
  shouldUseServerEconomy,
  type EconomyGatewayResult,
} from '../../storage/economyGateway';
import { bilingual } from '../../ui/education/bilingual';
import { h, mount, svgNode } from '../../ui/dom';
import { candyBtn, openModal, toast, type ModalHandle } from '../../ui/feedback';

export function openWalletSidePanel(game: Game, opts: { onClose?: () => void } = {}): ModalHandle {
  const mode = () => game.s.settings.languageMode;
  const label = (en: string, zh: string) => bilingual(en, zh, mode());

  let activeTab: 'cash' | 'overview' | 'tiers' = 'cash';
  let busy = false;
  let lastError: Extract<EconomyGatewayResult, { ok: false }> | null = null;
  let pendingRetryAction: (() => void) | null = null;

  const body = h('div', { class: 'wallet-side-panel', 'data-wallet-panel': 'true' });
  let handle: ModalHandle;

  // 通知沉浸场景临时隐藏被遮挡的边缘导航按钮（P1 补充项 #4）
  const dispatchOverlay = (open: boolean) => {
    window.dispatchEvent(new CustomEvent('xw:overlay-toggle', { detail: { open, source: 'wallet' } }));
  };
  dispatchOverlay(true);

  const runTierCommand = async (
    kind: 'buy_wallet' | 'equip_wallet',
    tier: WalletTierId,
    reuseCommandId?: string,
  ): Promise<void> => {
    if (busy) return;
    lastError = null;
    pendingRetryAction = null;

    if (!shouldUseServerEconomy(game)) {
      if (kind === 'equip_wallet') {
        const ok = await game.do({ type: 'equipWallet', tier });
        if (ok) {
          game.audio.sparkle();
          toast(`已换上${WALLET_TIERS[tier].zh}！`, 'success');
        }
      } else {
        toast('购买新钱包需要连接账号服务器哦。', 'gentle');
      }
      render();
      return;
    }

    busy = true;
    render();
    const cmdId = reuseCommandId ?? makeId('cmd');
    const res = await economyGateway.submit(
      game,
      kind === 'buy_wallet' ? { kind: 'buy_wallet', tier } : { kind: 'equip_wallet', tier },
      { commandId: cmdId },
    );
    busy = false;
    if (!res.ok) {
      lastError = res;
      if (res.retryable) {
        pendingRetryAction = () => void runTierCommand(kind, tier, cmdId);
      }
      game.audio.gentle();
      render();
      return;
    }
    game.audio.fanfare();
    toast(
      kind === 'buy_wallet'
        ? `🎉 买下并装备了 ${WALLET_TIERS[tier].zh}！`
        : `✨ 已换上 ${WALLET_TIERS[tier].zh}！`,
      'success',
    );
    render();
  };

  const renderCapacityBar = (en: string, zh: string, used: number, max: number): HTMLElement => {
    const pct = max > 0 ? Math.min(100, Math.round((used / max) * 100)) : 0;
    const state = used >= max ? 'is-full' : used >= Math.ceil(max * 0.8) ? 'is-warn' : '';
    return h(
      'div',
      { class: `wallet-cap-row ${state}` },
      h('div', { class: 'wallet-cap-head' }, label(en, zh), h('strong', null, `${used} / ${max}`)),
      h(
        'div',
        { class: 'wallet-cap-track', role: 'progressbar', 'aria-valuenow': String(used), 'aria-valuemax': String(max) },
        h('div', { class: 'wallet-cap-fill', style: { width: `${pct}%` } }),
      ),
    );
  };

  const renderDenomTile = (id: DenomId, count: number): HTMLElement => {
    const spec = DENOM_SPEC_MAP[id];
    return h(
      'div',
      {
        class: `wallet-denom-tile${count === 0 ? ' is-empty' : ''}`,
        dataset: { denomId: id, count: String(count) },
      },
      svgNode(renderDenomSVG(id, true)),
      h(
        'div',
        { class: 'wallet-denom-meta' },
        h('span', { class: 'wallet-denom-name' }, label(spec.en, spec.zh)),
        h('strong', { class: 'wallet-denom-cnt' }, `× ${count}`),
      ),
    );
  };

  const render = (): void => {
    if (!game.hasProfile) return;
    const inv = game.s.inventory;
    const cash = cloneCashBag(inv.cashWallet);
    const piggy = cloneCashBag(inv.piggyBank ?? emptyCashBag());
    const tier: WalletTierId = inv.walletTier && inv.walletTier in WALLET_TIERS ? inv.walletTier : 'starter';
    const ownedWallets = inv.ownedWallets ?? ['starter'];
    const walletReceipts = inv.walletReceipts ?? [];
    const piggyReceipts = inv.piggyReceipts ?? [];
    const deposits = inv.bankMirror?.deposits ?? [];
    const activeDeposits = deposits.filter((d) => d.status === 'active');
    const bankPrincipal = activeDeposits.reduce((s, d) => s + d.principal, 0);
    const interestCoins = Math.floor((inv.bankMirror?.fractionalInterestCents ?? 0) / 100);
    const interestCentsRem = (inv.bankMirror?.fractionalInterestCents ?? 0) % 100;

    const usage = walletUsage(cash, walletReceipts.length, tier);
    const walletTotal = sumCash(cash);
    const piggyTotal = sumCash(piggy);
    const offline = shouldUseServerEconomy(game) && !isEconomyOnline(game);

    const tabs = h(
      'div',
      { class: 'wallet-tabs', role: 'tablist' },
      candyBtn(label('Carried Cash', '随身现金'), activeTab === 'cash' ? 'pink' : 'cream', () => {
        activeTab = 'cash';
        render();
      }, { class: 'btn-sm', 'aria-selected': activeTab === 'cash' ? 'true' : 'false' }),
      candyBtn(label('Assets', '资产分布'), activeTab === 'overview' ? 'pink' : 'cream', () => {
        activeTab = 'overview';
        render();
      }, { class: 'btn-sm', 'aria-selected': activeTab === 'overview' ? 'true' : 'false' }),
      candyBtn(label('Wallets', '钱包档位'), activeTab === 'tiers' ? 'pink' : 'cream', () => {
        activeTab = 'tiers';
        render();
      }, { class: 'btn-sm', 'aria-selected': activeTab === 'tiers' ? 'true' : 'false' }),
    );

    let panelContent: HTMLElement;
    if (activeTab === 'cash') {
      panelContent = h(
        'div',
        { class: 'wallet-tab-body' },
        h(
          'div',
          { class: 'wallet-hero-strip glass-card' },
          h(
            'div',
            { class: 'wallet-hero-left' },
            svgNode(renderWalletIconSVG(tier, 42)),
            h(
              'div',
              null,
              h('div', { class: 'wallet-tier-name' }, label(WALLET_TIERS[tier].en, WALLET_TIERS[tier].zh)),
              h('div', { class: 'wallet-balance-big', 'data-wallet-balance': String(walletTotal) }, `${walletTotal} ★`),
            ),
          ),
          h(
            'div',
            { class: 'wallet-cap-grid' },
            renderCapacityBar('Banknotes', '纸币', usage.bills, usage.maxBills),
            renderCapacityBar('Coins', '硬币', usage.coins, usage.maxCoins),
            renderCapacityBar('Receipts', '存单', usage.receipts, usage.maxReceipts),
          ),
        ),
        h(
          'div',
          { class: 'wallet-section' },
          h('div', { class: 'wallet-sec-title' }, label('Banknotes (50 / 20 / 10 / 5)', '纸币夹（50 / 20 / 10 / 5 纸币）')),
          h(
            'div',
            { class: 'wallet-denom-grid' },
            ...([...BILL_DENOM_IDS].reverse() as DenomId[]).map((id) => renderDenomTile(id, cash[id])),
          ),
        ),
        h(
          'div',
          { class: 'wallet-section' },
          h('div', { class: 'wallet-sec-title' }, label('Coins (5 / 2 / 1)', '硬币袋（5 / 2 / 1 硬币）')),
          h(
            'div',
            { class: 'wallet-denom-grid' },
            ...([...COIN_DENOM_IDS].reverse() as DenomId[]).map((id) => renderDenomTile(id, cash[id])),
          ),
        ),
        h(
          'div',
          { class: 'wallet-section' },
          h('div', { class: 'wallet-sec-title' }, label('Savings Receipts', '随身携带的银行存单')),
          walletReceipts.length
            ? h(
                'div',
                { class: 'wallet-receipt-list' },
                ...walletReceipts.map((rid) => {
                  const dep = deposits.find((d) => d.receiptId === rid);
                  return h(
                    'div',
                    { class: 'wallet-receipt-chip', 'data-receipt-id': rid },
                    h('span', null, '🧾'),
                    h('strong', null, dep ? `${dep.principal} ★` : rid),
                    h('span', { class: 'muted small' }, label('Redeem at Starlight Bank', '带去星光银行取款')),
                  );
                }),
              )
            : h('p', { class: 'muted small' }, label('No savings receipts in wallet.', '随身钱包里还没有银行存单。')),
        ),
      );
    } else if (activeTab === 'overview') {
      panelContent = h(
        'div',
        { class: 'wallet-tab-body wallet-overview-grid' },
        h(
          'div',
          { class: 'wallet-asset-card glass-card' },
          h('div', { class: 'wac-head' }, '👛 ', label('Carried Wallet', '随身钱包')),
          h('strong', { class: 'wac-val' }, `${walletTotal} ★`),
          h('p', { class: 'muted small' }, label('Used for shopping, banking, and daily life.', '逛店购物、银行办理业务都直接用随身钱包付款。')),
        ),
        h(
          'div',
          { class: 'wallet-asset-card glass-card' },
          h('div', { class: 'wac-head' }, '🐷 ', label('Home Piggy Bank', '家中存钱罐')),
          h('strong', { class: 'wac-val' }, `${piggyTotal} ★`),
          h(
            'p',
            { class: 'muted small' },
            label(
              `${piggyReceipts.length} receipt(s) at home. Walk home to open your Piggy Bank!`,
              `家里存着 ${piggyReceipts.length} 张存单。想存钱或取钱需要回到小屋点击存钱罐哦。`,
            ),
          ),
        ),
        h(
          'div',
          { class: 'wallet-asset-card glass-card' },
          h('div', { class: 'wac-head' }, '🏦 ', label('Starlight Bank', '星光银行账本')),
          h('strong', { class: 'wac-val' }, `${bankPrincipal} ★`),
          h(
            'p',
            { class: 'muted small' },
            label(
              `${activeDeposits.length} active deposit(s) · Interest: ${interestCoins}.${String(interestCentsRem).padStart(2, '0')} ★`,
              `${activeDeposits.length} 笔在存存单 · 累计待领利息 ${interestCoins}.${String(interestCentsRem).padStart(2, '0')} ★`,
            ),
          ),
        ),
      );
    } else {
      const tiersList: WalletTierId[] = ['starter', 'medium', 'large'];
      panelContent = h(
        'div',
        { class: 'wallet-tab-body wallet-tiers-grid' },
        ...tiersList.map((tid) => {
          const def = WALLET_TIERS[tid];
          const isOwned = ownedWallets.includes(tid);
          const isEquipped = tier === tid;
          const fitCheck = canEquipWalletTier(cash, walletReceipts.length, tid);
          return h(
            'div',
            { class: `wallet-tier-card glass-card${isEquipped ? ' is-equipped' : ''}`, 'data-wallet-tier-card': tid },
            h('div', { class: 'wtc-top' }, svgNode(renderWalletIconSVG(tid, 36)), label(def.en, def.zh)),
            h(
              'div',
              { class: 'wtc-specs' },
              h('span', null, `${def.maxBills} bills · ${def.maxCoins} coins · ${def.maxReceipts} receipts`),
            ),
            isEquipped
              ? h('span', { class: 'chip chip-ok' }, label('Equipped', '当前使用中'))
              : isOwned
                ? candyBtn(
                    fitCheck.ok ? label('Equip', '换上使用') : label('Wallet Too Full', '当前钱物超出容量'),
                    fitCheck.ok ? 'mint' : 'cream',
                    () => {
                      if (!fitCheck.ok) {
                        toast(fitCheck.guidanceZh, 'gentle');
                        return;
                      }
                      void runTierCommand('equip_wallet', tid);
                    },
                    { class: 'btn-sm', disabled: busy || !fitCheck.ok },
                  )
                : candyBtn(
                    label(`Buy (${def.price} ★)`, `购买（${def.price} 币）`),
                    'gold',
                    () => void runTierCommand('buy_wallet', tid),
                    { class: 'btn-sm', disabled: busy || offline || walletTotal < def.price },
                  ),
          );
        }),
      );
    }

    mount(
      body,
      offline ? renderOfflineEconomyBanner(mode()) : null,
      lastError ? renderEconomyRetryBar(lastError, mode(), () => pendingRetryAction?.(), busy) : null,
      tabs,
      panelContent,
    );
  };

  handle = openModal({
    title: 'My Wallet / 随身钱包',
    titleContent: label('My Wallet', '我的随身钱包'),
    closeContent: label('Close', '关闭'),
    kind: 'catalog',
    className: 'modal-wide modal-wallet-panel',
    content: body,
    actions: [{ label: label('Done', '收起钱包'), variant: 'pink' }],
    onClose: () => {
      off();
      dispatchOverlay(false);
      opts.onClose?.();
    },
  });

  const off = game.subscribe(() => {
    if (document.body.contains(body)) render();
  });

  render();
  if (isEconomyOnline(game)) {
    void economyGateway.refreshProjection(game);
  }
  return handle;
}
