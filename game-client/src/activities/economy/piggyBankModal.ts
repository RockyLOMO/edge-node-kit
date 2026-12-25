/**
 * 「家中存钱罐（Home Piggy Bank）」— Doc 37 §5.2 & §6.1。
 *
 * 严格职责：
 * - 只能在家中点击存钱罐家具打开，绝不允许从 HUD 或其他场景远程打开；
 * - 只做「存入存钱罐（随身钱包 → 存钱罐）」与「取出到随身钱包（存钱罐 → 随身钱包）」的真实面额转移，
 *   以及银行存单在「随身钱包 ↔ 存钱罐」间的存放转移；
 * - 绝不私自合币、绝不提供拆零钱或合并整钱功能（等额兑换与储蓄生息请前往小镇星光银行）；
 * - 取出时实时校验随身钱包纸币/硬币/存单上限，超容时给出清晰引导语；
 * - 接入 EconomyGateway（离线前置提醒 + 弱网同 commandId 重试）。
 */
import type { Game } from '../../game';
import {
  BILL_DENOM_IDS,
  COIN_DENOM_IDS,
  DENOM_IDS,
  DENOM_SPEC_MAP,
  WALLET_TIERS,
  addCashBags,
  capacityGuidanceFor,
  cloneCashBag,
  emptyCashBag,
  sumCash,
  walletUsage,
  type CashBag,
  type DenomId,
  type WalletTierId,
} from '../../core/economy/currency';
import { makeId } from '../../core/rng';
import { renderDenomSVG, renderPiggyBankSVG } from '../../renderers/economy/currency';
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

export function openPiggyBankModal(game: Game, opts: { onClose?: () => void } = {}): ModalHandle {
  const mode = () => game.s.settings.languageMode;
  const label = (en: string, zh: string) => bilingual(en, zh, mode());

  let tab: 'deposit' | 'withdraw' | 'receipts' = 'deposit';
  let draft: CashBag = emptyCashBag();
  let busy = false;
  let lastNotice = '';
  let lastError: Extract<EconomyGatewayResult, { ok: false }> | null = null;
  let pendingRetry: (() => void) | null = null;
  let handle: ModalHandle;

  const body = h('div', { class: 'piggy-bank-modal', 'data-piggy-modal': 'true' });

  const dispatchOverlay = (open: boolean) => {
    window.dispatchEvent(new CustomEvent('xw:overlay-toggle', { detail: { open, source: 'piggy' } }));
  };
  dispatchOverlay(true);

  const commitCashMove = async (direction: 'deposit' | 'withdraw', cash: CashBag, reuseCommandId?: string): Promise<void> => {
    if (busy || sumCash(cash) <= 0) return;
    lastError = null;
    pendingRetry = null;

    if (!shouldUseServerEconomy(game)) {
      const ok = await game.do(
        direction === 'deposit' ? { type: 'piggyDeposit', cash } : { type: 'piggyWithdraw', cash },
      );
      if (ok) {
        game.audio.coin();
        draft = emptyCashBag();
        lastNotice =
          direction === 'deposit'
            ? `🐷 已放进存钱罐 ${sumCash(cash)} 星光币！`
            : `👛 已取出 ${sumCash(cash)} 星光币到随身钱包！`;
        game.speakAction(direction === 'deposit' ? 'Put in piggy bank.' : 'Take from piggy bank.');
      }
      render();
      return;
    }

    busy = true;
    render();
    const cmdId = reuseCommandId ?? makeId('cmd');
    const res = await economyGateway.submit(
      game,
      direction === 'deposit' ? { kind: 'piggy_deposit', cash } : { kind: 'piggy_withdraw', cash },
      { commandId: cmdId },
    );
    busy = false;
    if (!res.ok) {
      lastError = res;
      if (res.retryable) pendingRetry = () => void commitCashMove(direction, cloneCashBag(cash), cmdId);
      game.audio.gentle();
      render();
      return;
    }
    game.audio.coin();
    draft = emptyCashBag();
    lastNotice =
      direction === 'deposit'
        ? `🐷 已放进存钱罐 ${sumCash(cash)} 星光币！`
        : `👛 已取出 ${sumCash(cash)} 星光币到随身钱包！`;
    game.speakAction(direction === 'deposit' ? 'Put in piggy bank.' : 'Take from piggy bank.');
    render();
  };

  const commitReceiptMove = async (
    receiptId: string,
    direction: 'to_piggy' | 'to_wallet',
    reuseCommandId?: string,
  ): Promise<void> => {
    if (busy) return;
    lastError = null;
    pendingRetry = null;

    if (!shouldUseServerEconomy(game)) {
      const ok = await game.do({ type: 'piggyTransferReceipt', receiptId, direction });
      if (ok) {
        game.audio.sparkle();
        lastNotice =
          direction === 'to_piggy'
            ? '🧾 存单已放进存钱罐妥善保管！'
            : '🧾 存单已放进随身钱包，可以带去银行啦！';
      }
      render();
      return;
    }

    busy = true;
    render();
    const cmdId = reuseCommandId ?? makeId('cmd');
    const res = await economyGateway.submit(
      game,
      { kind: 'piggy_transfer_receipt', receiptId, direction },
      { commandId: cmdId },
    );
    busy = false;
    if (!res.ok) {
      lastError = res;
      if (res.retryable) pendingRetry = () => void commitReceiptMove(receiptId, direction, cmdId);
      game.audio.gentle();
      render();
      return;
    }
    game.audio.sparkle();
    lastNotice =
      direction === 'to_piggy'
        ? '🧾 存单已放进存钱罐妥善保管！'
        : '🧾 存单已放进随身钱包，可以带去银行啦！';
    render();
  };

  const render = (): void => {
    if (!game.hasProfile) return;
    const inv = game.s.inventory;
    const wallet = cloneCashBag(inv.cashWallet);
    const piggy = cloneCashBag(inv.piggyBank ?? emptyCashBag());
    const tier: WalletTierId = inv.walletTier && inv.walletTier in WALLET_TIERS ? inv.walletTier : 'starter';
    const walletReceipts = inv.walletReceipts ?? [];
    const piggyReceipts = inv.piggyReceipts ?? [];
    const deposits = inv.bankMirror?.deposits ?? [];

    const walletTotal = sumCash(wallet);
    const piggyTotal = sumCash(piggy);
    const sourceBag = tab === 'deposit' ? wallet : piggy;
    const offline = shouldUseServerEconomy(game) && !isEconomyOnline(game);

    // 清理草稿中超过当前来源持有量的面额
    for (const id of DENOM_IDS) {
      if (draft[id] > sourceBag[id]) draft[id] = sourceBag[id];
    }
    const draftTotal = sumCash(draft);

    // 取出模式实时校验随身钱包容量
    let withdrawOverMsg: { en: string; zh: string } | null = null;
    if (tab === 'withdraw' && draftTotal > 0) {
      const candidate = addCashBags(wallet, draft);
      const u = walletUsage(candidate, walletReceipts.length, tier);
      if (!u.fits) {
        const g =
          u.coins > u.maxCoins
            ? capacityGuidanceFor('COINS_FULL')
            : u.bills > u.maxBills
              ? capacityGuidanceFor('BILLS_FULL')
              : capacityGuidanceFor('WALLET_FULL');
        withdrawOverMsg = { en: g.guidanceEn, zh: g.guidanceZh };
      }
    }

    const usageNow = walletUsage(wallet, walletReceipts.length, tier);

    const denomRow = (ids: readonly DenomId[]): HTMLElement =>
      h(
        'div',
        { class: 'piggy-denom-row' },
        ...ids.map((id) => {
          const spec = DENOM_SPEC_MAP[id];
          const avail = sourceBag[id];
          const picked = draft[id];
          return h(
            'div',
            {
              class: `piggy-denom-card${spec.kind === 'bill' ? ' is-bill' : ' is-coin'}${picked > 0 ? ' is-selected' : ''}${avail === 0 ? ' is-empty' : ''}`,
              dataset: { denomId: id, avail: String(avail), picked: String(picked) },
            },
            svgNode(renderDenomSVG(id, true)),
            h(
              'div',
              { class: 'piggy-denom-meta' },
              h('span', { class: 'piggy-denom-val' }, label(spec.en, spec.zh)),
              h('span', { class: 'piggy-denom-count' }, `${avail - picked} / ${avail}`),
            ),
            h(
              'div',
              { class: 'piggy-qty-controls' },
              h(
                'button',
                {
                  type: 'button',
                  class: 'piggy-qty-btn',
                  disabled: busy || picked <= 0,
                  'aria-label': `Less ${spec.en}`,
                  onclick: () => {
                    draft[id] = Math.max(0, draft[id] - 1);
                    game.audio.click();
                    render();
                  },
                },
                '−',
              ),
              h('strong', { class: 'piggy-qty-num' }, String(picked)),
              h(
                'button',
                {
                  type: 'button',
                  class: 'piggy-qty-btn',
                  disabled: busy || picked >= avail,
                  'aria-label': `More ${spec.en}`,
                  onclick: () => {
                    draft[id] = Math.min(avail, draft[id] + 1);
                    game.audio.coin();
                    render();
                  },
                },
                '+',
              ),
            ),
          );
        }),
      );

    const rightPanel = (): HTMLElement => {
      if (tab === 'receipts') {
        const canMoveToWallet = usageNow.remReceipts > 0;
        return h(
          'section',
          { class: 'piggy-right' },
          h(
            'div',
            { class: 'piggy-shelf glass-card' },
            h('div', { class: 'piggy-shelf-title' }, label('In Piggy Bank (Safe at Home)', '存在存钱罐里的银行存单')),
            piggyReceipts.length
              ? h(
                  'div',
                  { class: 'piggy-receipt-list' },
                  ...piggyReceipts.map((rid) => {
                    const dep = deposits.find((d) => d.receiptId === rid);
                    return h(
                      'div',
                      { class: 'piggy-receipt-row', 'data-piggy-receipt': rid },
                      h('span', null, `🧾 ${dep ? `${dep.principal} ★` : rid}`),
                      candyBtn(
                        label('Put in Wallet', '放进随身钱包'),
                        'mint',
                        () => {
                          if (!canMoveToWallet) {
                            toast(capacityGuidanceFor('RECEIPTS_FULL').guidanceZh, 'gentle');
                            return;
                          }
                          void commitReceiptMove(rid, 'to_wallet');
                        },
                        { class: 'btn-sm', disabled: busy || offline || !canMoveToWallet },
                      ),
                    );
                  }),
                )
              : h('p', { class: 'muted small' }, label('No receipts stored in piggy bank.', '存钱罐里还没有银行存单。')),
          ),
          h(
            'div',
            { class: 'piggy-shelf glass-card' },
            h(
              'div',
              { class: 'piggy-shelf-title' },
              label(`In Carried Wallet (${usageNow.receipts}/${usageNow.maxReceipts})`, `随身钱包里的存单（${usageNow.receipts}/${usageNow.maxReceipts}）`),
            ),
            walletReceipts.length
              ? h(
                  'div',
                  { class: 'piggy-receipt-list' },
                  ...walletReceipts.map((rid) => {
                    const dep = deposits.find((d) => d.receiptId === rid);
                    return h(
                      'div',
                      { class: 'piggy-receipt-row', 'data-wallet-receipt': rid },
                      h('span', null, `🧾 ${dep ? `${dep.principal} ★` : rid}`),
                      candyBtn(
                        label('Store in Piggy Bank', '收进存钱罐'),
                        'cream',
                        () => void commitReceiptMove(rid, 'to_piggy'),
                        { class: 'btn-sm', disabled: busy || offline },
                      ),
                    );
                  }),
                )
              : h('p', { class: 'muted small' }, label('No receipts in your wallet right now.', '随身钱包里暂时没有存单。')),
          ),
        );
      }

      return h(
        'section',
        { class: 'piggy-right' },
        h(
          'div',
          { class: 'piggy-shelf glass-card' },
          h('div', { class: 'piggy-shelf-title' }, label('Banknotes · 50 / 20 / 10 / 5', '纸币（50 / 20 / 10 / 5 纸币）')),
          denomRow([...BILL_DENOM_IDS].reverse()),
        ),
        h(
          'div',
          { class: 'piggy-shelf glass-card' },
          h('div', { class: 'piggy-shelf-title' }, label('Coins · 5 / 2 / 1', '硬币（5 / 2 / 1 硬币）')),
          denomRow([...COIN_DENOM_IDS].reverse()),
        ),
        withdrawOverMsg
          ? h('div', { class: 'piggy-warn-box', role: 'alert' }, label(withdrawOverMsg.en, withdrawOverMsg.zh))
          : null,
        h(
          'div',
          { class: 'piggy-commit-bar' },
          h(
            'strong',
            null,
            tab === 'deposit'
              ? label(`Put In: ${draftTotal} ★`, `准备存进存钱罐：${draftTotal} 币`)
              : label(`Take Out: ${draftTotal} ★`, `准备取出到钱包：${draftTotal} 币`),
          ),
          draftTotal > 0
            ? candyBtn(label('Clear', '重选'), 'cream', () => {
                draft = emptyCashBag();
                render();
              }, { class: 'btn-sm', disabled: busy })
            : null,
          candyBtn(
            tab === 'deposit' ? label('Put In Piggy Bank', '确认存入') : label('Take Out to Wallet', '确认取出'),
            'pink',
            () => void commitCashMove(tab === 'deposit' ? 'deposit' : 'withdraw', cloneCashBag(draft)),
            {
              class: 'btn-sm',
              'data-piggy-commit': tab,
              disabled: busy || offline || draftTotal <= 0 || Boolean(withdrawOverMsg),
            },
          ),
        ),
      );
    };

    mount(
      body,
      offline ? renderOfflineEconomyBanner(mode()) : null,
      lastError ? renderEconomyRetryBar(lastError, mode(), () => pendingRetry?.(), busy) : null,
      h(
        'div',
        { class: 'piggy-grid' },
        h(
          'section',
          { class: 'piggy-left glass-card' },
          h('div', { class: 'piggy-hero-art' }, svgNode(renderPiggyBankSVG(110))),
          h(
            'div',
            { class: 'piggy-total-box' },
            h('span', { class: 'piggy-total-label' }, label('Piggy Bank Total', '家中存钱罐余额')),
            h('strong', { class: 'piggy-total-num', 'data-piggy-total': String(piggyTotal) }, `${piggyTotal} ★`),
          ),
          h(
            'div',
            { class: 'piggy-wallet-mini' },
            h('span', null, label(`Wallet: ${walletTotal} ★`, `随身钱包：${walletTotal} 币`)),
            h('span', { class: 'muted small' }, `Bills ${usageNow.bills}/${usageNow.maxBills} · Coins ${usageNow.coins}/${usageNow.maxCoins}`),
          ),
          h(
            'div',
            { class: 'piggy-mode-tabs', role: 'tablist' },
            candyBtn(label('Put In', '存入'), tab === 'deposit' ? 'pink' : 'cream', () => {
              tab = 'deposit';
              draft = emptyCashBag();
              render();
            }, { class: 'btn-sm', 'data-piggy-tab': 'deposit' }),
            candyBtn(label('Take Out', '取出'), tab === 'withdraw' ? 'pink' : 'cream', () => {
              tab = 'withdraw';
              draft = emptyCashBag();
              render();
            }, { class: 'btn-sm', 'data-piggy-tab': 'withdraw' }),
            candyBtn(
              label(`Receipts (${piggyReceipts.length})`, `存单(${piggyReceipts.length})`),
              tab === 'receipts' ? 'pink' : 'cream',
              () => {
                tab = 'receipts';
                draft = emptyCashBag();
                render();
              },
              { class: 'btn-sm', 'data-piggy-tab': 'receipts' },
            ),
          ),
          lastNotice ? h('p', { class: 'piggy-notice', role: 'status' }, lastNotice) : null,
          h(
            'div',
            { class: 'piggy-bank-tip' },
            '🏦 ',
            label(
              'Need to exchange coins or earn interest? Visit Starlight Bank in Town!',
              '想换零钱、合整钱或存定期生息？去小镇星光银行柜台办理哦～',
            ),
          ),
        ),
        rightPanel(),
      ),
    );
  };

  handle = openModal({
    title: 'My Piggy Bank / 家中存钱罐',
    titleContent: label('My Piggy Bank', '家中存钱罐'),
    closeContent: label('Close', '关闭'),
    kind: 'catalog',
    className: 'modal-wide modal-piggy',
    content: body,
    actions: [{ label: label('Done', '收好存钱罐'), variant: 'pink' }],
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
  game.audio.coin();
  game.speakAction('My Piggy Bank');
  return handle;
}
