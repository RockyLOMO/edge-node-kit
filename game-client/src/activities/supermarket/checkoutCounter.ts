/**
 * 全镇统一「自主收银结算台」（Doc 37 V3 + 用户批准 P0 补充项 #1 & #2）。
 *
 * 两种模式：
 * 1. customer（顾客结账三步）：
 *    - Step 1：自己算总价（三级温柔提示：凑十高亮 → 视觉数点 → 老板帮忙，无红叉不扣币）
 *    - Step 2：从随身钱包挑出精确纸币与硬币（区分 coin_5 硬币与 bill_5 纸币，严禁远程打开存钱罐）
 *    - Step 3：多付钱时计算找零；找零走「容量感知最优组合（Capacity-Aware Payout）」，
 *              若真的撞满容量上限给出明确下一步引导；联网时经 EconomyGateway 权威提交（带同 commandId 重试）
 * 2. work（帮老板打工当小收银员）：
 *    - 算总价 → 从收银机钱箱挑出正确纸币/硬币找零 → 发工资入随身钱包（支持离线前置提醒与弱网重试）
 */
import type { Game } from '../../game';
import {
  CURRENCY_DENOMS_DESC,
  DENOM_SPEC_MAP,
  WALLET_TIERS,
  addWallets,
  cloneCashBag,
  decomposeAmountGreedy,
  emptyCashBag,
  emptyWallet,
  naturalCustomerPayment,
  payCashFromWallet,
  sumCash,
  sumWallet,
  walletUsage,
  type CashBag,
  type Denom,
  type DenomId,
  type Wallet,
  type WalletTierId,
} from '../../core/economy/currency';
import { adaptiveLevelOf, salaryRangeForLevel, type DifficultyDimension } from '../../core/education/difficulty';
import { checkoutShoppingBagFee, type CheckoutPackingPlan } from '../../core/inventory/inventory';
import { hashSeed, makeId } from '../../core/rng';
import { renderCurrencySVG, renderDenomSVG } from '../../renderers/economy/currency';
import {
  economyGateway,
  isEconomyOnline,
  renderEconomyRetryBar,
  renderOfflineEconomyBanner,
  shouldUseServerEconomy,
  type EconomyGatewayFailure,
  type EconomyGatewayResult,
} from '../../storage/economyGateway';
import { bilingual } from '../../ui/education/bilingual';
import { h, mount, svgNode } from '../../ui/dom';
import { candyBtn, closeModal, flyCoinsFrom, openModal, type ModalHandle } from '../../ui/feedback';
import { triggerCelebration } from '../../ui/motion/celebration';
import { SceneScope, type Disposer } from '../../ui/scope';
import { operationIdFor, rememberOperation } from '../../ui/scene/service/shopOperation';

export interface CheckoutItem {
  id: string;
  en: string;
  zh: string;
  price: number;
  qty: number;
  kind: 'item' | 'furniture' | 'theme' | 'pantry' | 'treat' | 'service' | 'material';
  icon?: string;
}

export interface CustomerCheckoutOptions {
  mode: 'customer';
  shopNameEn: string;
  shopNameZh: string;
  bossNameEn: string;
  bossNameZh: string;
  items: CheckoutItem[];
  discount?: number;
  scene?: string;
  /** 使用收银小票短反馈，避免庆祝效果覆盖实际装包与离场。 */
  receiptOnly?: boolean;
  /** 稳定订单会话 ID（由调用方订单会话创建，重试或重开收银台复用不重复扣款） */
  orderId?: string;
  /** M0b/M6 真实结账装包方案（便携商品入随身包/新购环保袋/领取台，大件走配送，绝不静默截断） */
  packing?: CheckoutPackingPlan;
  /** 52 号：美容院等需要受控服务端命令（beauty_service_purchase）时注入的权威提交适配器 */
  customCustomerSubmit?: (ctx: {
    orderId: string;
    commandId: string;
    paidCash: CashBag;
    total: number;
    change: number;
  }) => Promise<EconomyGatewayResult>;
  onComplete: (result: { total: number; paid: number; change: number; orderId: string }) => void;
  onCancel?: () => void;
}

export interface WorkCheckoutOptions {
  mode: 'work';
  shop: 'supermarket' | 'hair_salon' | 'boutique' | 'bakery' | 'shop';
  shopNameEn: string;
  shopNameZh: string;
  bossNameEn: string;
  bossNameZh: string;
  customerNameEn: string;
  customerNameZh: string;
  items: CheckoutItem[];
  /** 顾客付出的纸币/硬币；不传时按总价自动生成自然付款面额 */
  customerPaid?: Partial<Wallet>;
  dimension?: DifficultyDimension;
  discount?: number;
  skillIds?: string[];
  /** 由权威工单显示实际到账，收银台只出小票。 */
  receiptOnly?: boolean;
  /** 稳定打工订单会话 ID（重试复用不重复发工资） */
  orderId?: string;
  /** 52 号：美容院等需要受控服务工单结算（complete_service_work）时注入的权威提交适配器 */
  customWorkSubmit?: (ctx: {
    orderId: string;
    commandId: string;
    changeGiven: number;
    independent: boolean;
    hintsUsed: number;
  }) => Promise<{ readonly ok: true; readonly commandId?: string } | EconomyGatewayFailure>;
  onComplete: (result: { orderId: string; total: number; change: number }) => void;
  onCancel?: () => void;
}

export type CheckoutOptions = CustomerCheckoutOptions | WorkCheckoutOptions;

const PAY_DENOM_ORDER: readonly DenomId[] = ['bill_50', 'bill_20', 'bill_10', 'bill_5', 'coin_5', 'coin_2', 'coin_1'];

function makeTenVisual(items: CheckoutItem[]): HTMLElement {
  const prices = items.flatMap((it) => Array.from({ length: it.qty }, () => it.price));
  let makeTenHint = '';
  for (let i = 0; i < prices.length; i++) {
    for (let j = i + 1; j < prices.length; j++) {
      if (prices[i] + prices[j] === 10) {
        makeTenHint = `✨ 凑十小发现：${prices[i]} + ${prices[j]} = 10！`;
        break;
      }
    }
    if (makeTenHint) break;
  }
  const expr = items.map((it) => (it.qty > 1 ? `${it.qty} × ${it.price}` : String(it.price))).join(' + ');
  return h(
    'div',
    { class: 'checkout-hint-card stage-1' },
    h('strong', null, makeTenHint || '✨ 小秘诀：先凑成 10，再加剩下的！'),
    h('p', { class: 'muted small' }, `算式：${expr}`),
  );
}

function countingDotsVisual(total: number): HTMLElement {
  const tens = Math.floor(total / 10);
  const ones = total % 10;
  return h(
    'div',
    { class: 'checkout-hint-card stage-2' },
    h('strong', null, '🌟 视觉数点点（每组 10 颗星）'),
    h(
      'div',
      { class: 'checkout-dots-grid' },
      ...Array.from({ length: tens }, (_, g) =>
        h(
          'div',
          { class: 'checkout-ten-group', 'aria-label': `第 ${g + 1} 组 10 颗` },
          h('span', { class: 'ten-badge' }, '10'),
          h('span', { class: 'ten-stars' }, '★★★★★ ★★★★★'),
        ),
      ),
      ones > 0
        ? h(
            'div',
            { class: 'checkout-ten-group is-ones' },
            h('span', { class: 'ten-badge' }, String(ones)),
            h('span', { class: 'ten-stars' }, '★'.repeat(ones)),
          )
        : null,
    ),
  );
}

function bossHelpVisual(bossNameZh: string, answer: number, label: string): HTMLElement {
  return h(
    'div',
    { class: 'checkout-hint-card stage-3' },
    h('strong', null, `💛 ${bossNameZh}来帮忙啦！`),
    h('p', null, `${label}正好是 `, h('b', { class: 'checkout-help-ans' }, String(answer)), ' 星光币，点键盘输入它就可以啦！'),
  );
}

/** 收银弹窗商品小计：真实商品合计 + packing.buyShoppingBags 对应的加购购物袋费（goods 内不再混入 eco_bag service 行） */
export function checkoutPayableSubtotal(
  items: readonly { price: number; qty: number }[],
  packing?: { readonly buyShoppingBags?: number },
): number {
  const goodsSum = items.reduce((sum, it) => sum + it.price * it.qty, 0);
  return goodsSum + (packing ? checkoutShoppingBagFee(packing.buyShoppingBags) : 0);
}

export function openCheckoutCounter(game: Game, opts: CheckoutOptions): ModalHandle {
  const startedAt = Date.now();
  const stableOrderId = opts.orderId ?? makeId(opts.mode === 'work' ? 'wk' : 'co');
  const stableCommandId = `cmd_${stableOrderId}`;
  const mode = () => game.s.settings.languageMode;
  const label = (en: string, zh: string) => bilingual(en, zh, mode());

  const subtotal = checkoutPayableSubtotal(opts.items, 'packing' in opts ? opts.packing : undefined);
  const discount = Math.max(0, Math.min(subtotal, Math.trunc(opts.discount ?? 0)));
  const total = Math.max(0, subtotal - discount);

  type Step = 'calc_total' | 'pay_wallet' | 'calc_change' | 'give_change_drawer' | 'done';
  let step: Step = 'calc_total';
  let digits = '';
  let wrongCount = 0;
  let hintsUsed = 0;
  let usedFinalFallback = false;
  let submitting = false;
  let feedbackText = '';
  let gatewayError: Extract<EconomyGatewayResult, { ok: false }> | null = null;
  let actualChangeBag: CashBag = emptyCashBag();
  const modalScope = new SceneScope();
  let cancelCompleteTimer: Disposer | null = null;
  let notifiedDone = false;
  let completedCustomerPayload: { total: number; paid: number; change: number; orderId: string } | null = null;
  let completedWorkPayload: { orderId: string; total: number; change: number } | null = null;

  const notifyCompleteOnce = () => {
    if (notifiedDone) return;
    notifiedDone = true;
    if (opts.mode === 'customer' && completedCustomerPayload) {
      opts.onComplete(completedCustomerPayload);
    } else if (opts.mode === 'work' && completedWorkPayload) {
      opts.onComplete(completedWorkPayload);
    }
  };

  // Customer mode 7-denomination payment tray (distinguishing coin_5 vs bill_5)
  let paidCash: CashBag = emptyCashBag();
  // Work mode customer payment & cashier change tray
  const workCustomerPaid: Wallet =
    opts.mode === 'work'
      ? opts.customerPaid
        ? addWallets(emptyWallet(), opts.customerPaid)
        : naturalCustomerPayment(total)
      : emptyWallet();
  const workPaidAmount = sumWallet(workCustomerPaid);
  let changeTray: Wallet = emptyWallet();

  const body = h('div', { class: 'checkout-counter' });
  let handle: ModalHandle;

  const getCurrentCashWallet = (): CashBag => {
    const inv = game.s.inventory;
    if (inv.cashWallet) return cloneCashBag(inv.cashWallet);
    return decomposeAmountGreedy(inv.coins, false);
  };

  const keypad = (onConfirm: () => void, maxLen = 3): HTMLElement =>
    h(
      'div',
      { class: 'checkout-keypad' },
      ...['1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', '0', '⌫'].map((k) =>
        h(
          'button',
          {
            type: 'button',
            class: `checkout-key${/^[0-9]$/.test(k) ? '' : ' is-fn'}`,
            disabled: submitting,
            onclick: () => {
              game.audio.click();
              if (k === 'C') digits = '';
              else if (k === '⌫') digits = digits.slice(0, -1);
              else if (digits.length < maxLen) digits = digits === '0' ? k : digits + k;
              render();
            },
          },
          k,
        ),
      ),
      candyBtn(label('Confirm', '确认'), 'mint', onConfirm, { class: 'checkout-confirm-btn', disabled: submitting }),
    );

  const checkTotalAnswer = () => {
    const val = digits ? Number(digits) : NaN;
    if (!Number.isFinite(val)) {
      game.audio.gentle();
      feedbackText = '🌸 先用数字键盘点出总价哦～';
      render();
      return;
    }
    if (val === total) {
      game.audio.coin();
      digits = '';
      wrongCount = 0;
      feedbackText = '';
      if (opts.mode === 'customer') {
        step = 'pay_wallet';
        game.speakPrompt('Here is the money.');
      } else {
        const expectedChange = workPaidAmount - total;
        if (expectedChange <= 0) {
          void finishWork();
          return;
        }
        step = 'give_change_drawer';
        game.speakPrompt('How much change should I give?');
      }
      render();
      return;
    }
    wrongCount += 1;
    hintsUsed += 1;
    if (wrongCount >= 3) usedFinalFallback = true;
    game.audio.gentle();
    game.speakPrompt('Nearly there. Try again.');
    feedbackText =
      wrongCount === 1
        ? '💛 差一点点，试试凑十小秘诀再算一次～'
        : wrongCount === 2
          ? '💛 我们一起数一数星星点点吧！'
          : `💛 ${opts.bossNameZh}来帮你一起算好啦！`;
    digits = '';
    render();
  };

  const confirmWalletPayment = () => {
    if (opts.mode !== 'customer') return;
    const paidAmount = sumCash(paidCash);
    if (paidAmount < total) {
      game.audio.gentle();
      feedbackText = `💛 托盘里有 ${paidAmount} 币，还差 ${total - paidAmount} 币哦。`;
      render();
      return;
    }
    // P0 补充项 #1：提前预演容量感知找零，撞上限时立刻给出明确引导语
    const wallet = getCurrentCashWallet();
    const tier: WalletTierId = game.s.inventory.walletTier ?? 'starter';
    const receiptsCount = game.s.inventory.walletReceipts?.length ?? 0;
    const preview = payCashFromWallet(wallet, total, paidCash, tier, receiptsCount);
    if (!preview.ok) {
      game.audio.gentle();
      feedbackText = `💛 ${preview.guidanceZh} (${preview.guidanceEn})`;
      render();
      return;
    }
    actualChangeBag = preview.change;
    game.audio.coin();
    feedbackText = '';
    gatewayError = null;
    wrongCount = 0;
    digits = '';
    if (paidAmount === total) {
      void finishCustomer();
    } else {
      step = 'calc_change';
      game.speakPrompt('How much change should I give?');
      render();
    }
  };

  const checkCustomerChange = () => {
    const paidAmount = sumCash(paidCash);
    const expectedChange = paidAmount - total;
    const val = digits ? Number(digits) : NaN;
    if (!Number.isFinite(val)) {
      game.audio.gentle();
      feedbackText = '🌸 算一算应该找回多少币哦～';
      render();
      return;
    }
    if (val === expectedChange) {
      game.audio.fanfare();
      void finishCustomer();
      return;
    }
    wrongCount += 1;
    hintsUsed += 1;
    if (wrongCount >= 3) usedFinalFallback = true;
    game.audio.gentle();
    game.speakPrompt('Nearly there. Try again.');
    feedbackText = `💛 付了 ${paidAmount} 币，商品一共 ${total} 币，算算 ${paidAmount} − ${total} = ?`;
    digits = '';
    render();
  };

  const checkWorkChangeDrawer = () => {
    if (opts.mode !== 'work') return;
    const expectedChange = Math.max(0, workPaidAmount - total);
    const given = sumWallet(changeTray);
    if (given === expectedChange) {
      game.audio.fanfare();
      void finishWork();
      return;
    }
    wrongCount += 1;
    hintsUsed += 1;
    if (wrongCount >= 3) usedFinalFallback = true;
    game.audio.gentle();
    game.speakPrompt('Nearly there. Try again.');
    feedbackText =
      given < expectedChange
        ? `💛 托盘里现在是 ${given} 币，找零还差一点点（${workPaidAmount} − ${total} = ?）`
        : `💛 托盘里现在是 ${given} 币，多放了一点点，点托盘里的钱可以拿回来哦～`;
    render();
  };

  const finishCustomer = async () => {
    if (opts.mode !== 'customer' || submitting) return;
    submitting = true;
    gatewayError = null;
    render();

    const orderId = stableOrderId;
    const paidAmount = sumCash(paidCash);
    const change = paidAmount - total;
    const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
    const attempt = {
      independent: hintsUsed === 0 && !usedFinalFallback,
      hintsUsed,
      usedFinalFallback,
      elapsedSec,
    };

    const allowedScenes = ['supermarket', 'bakery', 'boutique', 'hair_salon', 'shop'] as const;
    const serverScene = allowedScenes.find((s) => s === opts.scene) ?? 'supermarket';

    // 超市结账办的是「借车时开始的那一笔购物」：带上业务编号，打烊后凭它把账结完（43 号 §11.5）
    const shop = serverScene === 'supermarket' || serverScene === 'boutique' ? serverScene : null;
    const shoppingOperation = shop ? operationIdFor(game, shop, { kind: 'checkout_purchase', scene: shop }) : null;
    if (opts.customCustomerSubmit) {
      const res = await opts.customCustomerSubmit({
        orderId,
        commandId: stableCommandId,
        paidCash: cloneCashBag(paidCash),
        total,
        change,
      });
      submitting = false;
      if (!res.ok) {
        gatewayError = res;
        game.audio.gentle();
        render();
        return;
      }
      if (res.detail?.changeBag && typeof res.detail.changeBag === 'object') {
        actualChangeBag = cloneCashBag(res.detail.changeBag as Partial<Record<DenomId, number>>);
      }
      await game.do({ type: 'recordDifficulty', dimension: 'math_checkout', attempt });
    } else {
      const res = await economyGateway.submit(
        game,
        {
          kind: 'checkout_purchase',
          orderId,
          scene: serverScene,
          paid: cloneCashBag(paidCash),
          goods: opts.items.map((it) => ({ kind: it.kind, id: it.id, qty: it.qty })),
          ...(discount > 0 ? { discount } : {}),
          ...(opts.packing
            ? {
                packing: {
                  buyShoppingBags: opts.packing.buyShoppingBags,
                  allocations: opts.packing.allocations.map((a) => ({
                    itemKind: a.itemKind,
                    sku: a.sku,
                    qty: a.qty,
                    target: { ...a.target },
                  })),
                },
              }
            : {}),
        },
        { commandId: stableCommandId, operationId: shoppingOperation },
      );
      submitting = false;
      if (!res.ok) {
        gatewayError = res;
        game.audio.gentle();
        render();
        return;
      }
      // 结完账这笔购物就在服务端完结了：本地不再把它当作进行中的业务
      if (shop && shoppingOperation) rememberOperation(game.s.profile.characterId, shop, null);
      if (res.detail?.change && typeof res.detail.change === 'object') {
        actualChangeBag = cloneCashBag(res.detail.change as Partial<Record<DenomId, number>>);
      }
      // 同步记录本地数学学习与自适应难度（不改动权威资金）
      await game.do({ type: 'recordDifficulty', dimension: 'math_checkout', attempt });
    }

    step = 'done';
    completedCustomerPayload = { total, paid: paidAmount, change, orderId };
    if (!opts.receiptOnly) triggerCelebration();
    if (change > 0) {
      if (!opts.receiptOnly) flyCoinsFrom(body, Math.min(8, Math.max(3, Math.ceil(change / 5))));
      game.speakPrompt('Here is your change! Thank you! See you next time!');
    } else {
      game.speakPrompt('Thank you! See you next time!');
    }
    render();
    cancelCompleteTimer?.();
    cancelCompleteTimer = modalScope.after(opts.receiptOnly ? 450 : 1150, () => {
      cancelCompleteTimer = null;
      closeModal(handle);
      notifyCompleteOnce();
    });
  };

  const finishWork = async () => {
    if (opts.mode !== 'work' || submitting) return;
    submitting = true;
    gatewayError = null;
    render();
    const orderId = stableOrderId;
    const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
    const dim: DifficultyDimension = opts.dimension ?? 'math_checkout';
    const attempt = {
      independent: hintsUsed === 0 && !usedFinalFallback,
      hintsUsed,
      usedFinalFallback,
      elapsedSec,
    };

    if (opts.customWorkSubmit) {
      const res = await opts.customWorkSubmit({
        orderId,
        commandId: stableCommandId,
        changeGiven: Math.max(0, workPaidAmount - total),
        independent: attempt.independent,
        hintsUsed: attempt.hintsUsed,
      });
      submitting = false;
      if (!res.ok) {
        gatewayError = res;
        game.audio.gentle();
        render();
        return;
      }
      await game.do({ type: 'recordDifficulty', dimension: dim, attempt });
    } else {
      const lv = adaptiveLevelOf(game.s.progress.mastery, dim);
      const [lo, hi] = salaryRangeForLevel(lv);
      const eventId = `work:${opts.shop}:${orderId}`;
      const amount = lo + (hashSeed(eventId) % (hi - lo + 1));
      const res = await economyGateway.submit(
        game,
        { kind: 'claim_reward', eventId, rewardKind: 'work', amount },
        { commandId: stableCommandId },
      );
      submitting = false;
      if (!res.ok) {
        gatewayError = res;
        game.audio.gentle();
        render();
        return;
      }
      await game.do({ type: 'recordDifficulty', dimension: dim, attempt });
    }

    step = 'done';
    completedWorkPayload = { orderId, total, change: Math.max(0, workPaidAmount - total) };
    // 打工进度只由服务端结算派生。
    if (!opts.receiptOnly) {
      triggerCelebration();
      flyCoinsFrom(body, 6);
      game.speakPrompt('Great job! Here is your pay!');
    }
    render();
    cancelCompleteTimer?.();
    cancelCompleteTimer = modalScope.after(1150, () => {
      cancelCompleteTimer = null;
      closeModal(handle);
      notifyCompleteOnce();
    });
  };

  const renderReceipt = (): HTMLElement =>
    h(
      'section',
      { class: 'checkout-receipt glass-card' },
      h(
        'div',
        { class: 'checkout-receipt-head' },
        h('strong', null, label(opts.shopNameEn, opts.shopNameZh)),
        h(
          'span',
          { class: 'chip' },
          opts.mode === 'customer' ? label('Customer Checkout', '顾客自主结账') : label('Cashier Work', '打工当小收银员'),
        ),
      ),
      h(
        'ul',
        { class: 'checkout-items-list' },
        ...opts.items.map((it) =>
          h(
            'li',
            null,
            h(
              'button',
              {
                type: 'button',
                class: 'checkout-item-row',
                onclick: () => {
                  game.audio.click();
                  game.speakEn(it.en);
                },
              },
              h('span', { class: 'checkout-item-name' }, `${it.icon ?? '✨'} `, label(it.en, it.zh)),
              h('span', { class: 'checkout-item-price' }, it.qty > 1 ? `${it.qty} × ${it.price}` : `${it.price} 币`),
            ),
          ),
        ),
      ),
      discount > 0 ? h('div', { class: 'checkout-discount-row' }, label(`Discount -${discount}`, `满减优惠 −${discount} 币`)) : null,
      h(
        'div',
        { class: 'checkout-receipt-foot' },
        step === 'calc_total'
          ? h('span', { class: 'checkout-total-mystery' }, label('Total: ?', '总价：? 币'))
          : h('span', { class: 'checkout-total-revealed' }, label(`Total: ${total} coins`, `总价：${total} 币`)),
        opts.mode === 'work'
          ? h('span', { class: 'checkout-paid-chip' }, label(`Customer Paid: ${workPaidAmount}`, `顾客实付：${workPaidAmount} 币`))
          : null,
      ),
      opts.mode === 'work'
        ? h(
            'div',
            { class: 'checkout-customer-bills' },
            ...CURRENCY_DENOMS_DESC.flatMap((d) =>
              Array.from({ length: workCustomerPaid[d] }, () => svgNode(renderCurrencySVG(d, true))),
            ),
          )
        : null,
    );

  const renderRightWorkspace = (): HTMLElement => {
    const cashWallet = getCurrentCashWallet();
    const tier: WalletTierId = game.s.inventory.walletTier ?? 'starter';
    const usage = walletUsage(cashWallet, game.s.inventory.walletReceipts?.length ?? 0, tier);

    if (step === 'done') {
      const doneChange =
        opts.mode === 'customer'
          ? sumCash(actualChangeBag) > 0
            ? actualChangeBag
            : decomposeAmountGreedy(Math.max(0, sumCash(paidCash) - total), true)
          : decomposeAmountGreedy(Math.max(0, workPaidAmount - total), true);
      return h(
        'section',
        { class: 'checkout-work glass-card checkout-done-box' },
        h('div', { class: 'checkout-done-emoji' }, '🎉'),
        h(
          'h3',
          null,
          opts.mode === 'customer'
            ? label('Thank you! See you next time!', '结账完成！欢迎下次再来！')
            : label('Great job! Here is your pay!', '收银成功！工资已放进随身钱包！'),
        ),
        sumCash(doneChange) > 0
          ? h(
              'div',
              { class: 'checkout-change-fly' },
              h('span', { class: 'muted small' }, label(`Change: ${sumCash(doneChange)}`, `找零：${sumCash(doneChange)} 币`)),
              h(
                'div',
                { class: 'checkout-tray-bills' },
                ...PAY_DENOM_ORDER.flatMap((id) =>
                  Array.from({ length: doneChange[id] }, () => svgNode(renderDenomSVG(id, true))),
                ),
              ),
            )
          : null,
      );
    }

    if (step === 'calc_total') {
      return h(
        'section',
        { class: 'checkout-work glass-card' },
        h(
          'div',
          { class: 'checkout-step-head' },
          h('span', { class: 'checkout-step-badge' }, 'Step 1'),
          h('strong', null, label('How much is it? Let’s add them up!', '算一算一共多少钱？')),
          candyBtn('🔊', 'cream', () => game.speakEn('How much is it?'), { class: 'btn-sm', 'aria-label': 'Listen' }),
        ),
        h(
          'div',
          { class: 'checkout-answer-bar' },
          h('span', null, label('Total =', '总价 =')),
          h('strong', { class: 'checkout-answer-val', 'data-checkout-input': digits || '?' }, digits || '?'),
          h('span', null, label('coins', '币')),
        ),
        wrongCount >= 1 ? makeTenVisual(opts.items) : null,
        wrongCount >= 2 ? countingDotsVisual(total) : null,
        wrongCount >= 3 ? bossHelpVisual(opts.bossNameZh, total, '商品总价') : null,
        feedbackText ? h('p', { class: 'checkout-feedback', role: 'status' }, feedbackText) : null,
        keypad(checkTotalAnswer),
      );
    }

    if (step === 'pay_wallet') {
      const paidNow = sumCash(paidCash);
      const remaining = cloneCashBag(cashWallet);
      for (const id of PAY_DENOM_ORDER) remaining[id] = Math.max(0, remaining[id] - paidCash[id]);

      return h(
        'section',
        { class: 'checkout-work glass-card' },
        h(
          'div',
          { class: 'checkout-step-head' },
          h('span', { class: 'checkout-step-badge' }, 'Step 2'),
          h('strong', null, label('Pay from your wallet!', '从随身钱包挑出纸币和硬币付款')),
          h(
            'span',
            { class: 'chip checkout-cap-chip', title: WALLET_TIERS[tier].zh },
            `💵 ${usage.bills}/${usage.maxBills} · ★ ${usage.coins}/${usage.maxCoins}`,
          ),
        ),
        h(
          'div',
          { class: 'checkout-tray-box' },
          h(
            'div',
            { class: 'checkout-tray-head' },
            h('span', null, label(`Need: ${total}`, `应付：${total} 币`)),
            h('strong', { class: paidNow >= total ? 'is-ready' : '' }, label(`In Tray: ${paidNow}`, `托盘已放：${paidNow} 币`)),
            paidNow > 0
              ? candyBtn(label('Clear', '拿回'), 'cream', () => {
                  paidCash = emptyCashBag();
                  gatewayError = null;
                  render();
                }, { class: 'btn-sm' })
              : null,
          ),
          h(
            'div',
            { class: 'checkout-tray-bills' },
            paidNow > 0
              ? PAY_DENOM_ORDER.flatMap((id) =>
                  Array.from({ length: paidCash[id] }, () =>
                    h(
                      'button',
                      {
                        type: 'button',
                        class: 'checkout-tray-chip',
                        'aria-label': `Remove ${DENOM_SPEC_MAP[id].en}`,
                        onclick: () => {
                          paidCash[id] -= 1;
                          game.audio.click();
                          render();
                        },
                      },
                      svgNode(renderDenomSVG(id, true)),
                    ),
                  ),
                )
              : h('span', { class: 'muted small' }, label('Tap banknotes or coins from your wallet below.', '点下面随身钱包里的纸币或硬币放到托盘里（想换币可去小镇星光银行）')),
          ),
        ),
        feedbackText ? h('p', { class: 'checkout-feedback', role: 'status' }, feedbackText) : null,
        h(
          'div',
          { class: 'checkout-wallet-picker' },
          ...PAY_DENOM_ORDER.map((id: DenomId) => {
            const spec = DENOM_SPEC_MAP[id];
            return h(
              'button',
              {
                type: 'button',
                class: `checkout-wallet-btn${remaining[id] <= 0 ? ' is-empty' : ''}`,
                disabled: submitting || remaining[id] <= 0,
                dataset: { walletDenom: String(spec.value), walletDenomId: id },
                'aria-label': `Add ${spec.en}, left ${remaining[id]}`,
                onclick: () => {
                  paidCash[id] += 1;
                  game.audio.coin();
                  feedbackText = '';
                  gatewayError = null;
                  render();
                },
              },
              svgNode(renderDenomSVG(id, true)),
              h('span', { class: 'checkout-wallet-cnt' }, `${spec.kind === 'bill' ? '纸' : '币'} ×${remaining[id]}`),
            );
          }),
        ),
        candyBtn(
          paidNow > total
            ? label(`Pay ${paidNow} (Get Change)`, `付 ${paidNow} 币（等老板找零）`)
            : label(`Pay ${paidNow} Coins`, `确认付款（${paidNow} 币）`),
          'pink',
          confirmWalletPayment,
          { class: 'checkout-pay-btn', disabled: submitting || paidNow < total },
        ),
      );
    }

    if (step === 'calc_change') {
      const paidNow = sumCash(paidCash);
      const expected = paidNow - total;
      return h(
        'section',
        { class: 'checkout-work glass-card' },
        h(
          'div',
          { class: 'checkout-step-head' },
          h('span', { class: 'checkout-step-badge' }, 'Step 3'),
          h('strong', null, label('How much change?', '算一算应该找零多少？')),
          candyBtn('🔊', 'cream', () => game.speakEn('How much change should I give?'), { class: 'btn-sm', 'aria-label': 'Listen' }),
        ),
        h('p', { class: 'checkout-eq-line' }, `${paidNow} − ${total} = ?`),
        h(
          'div',
          { class: 'checkout-answer-bar' },
          h('span', null, label('Change =', '找零 =')),
          h('strong', { class: 'checkout-answer-val', 'data-checkout-input': digits || '?' }, digits || '?'),
          h('span', null, label('coins', '币')),
        ),
        wrongCount >= 1
          ? h('div', { class: 'checkout-hint-card stage-1' }, h('strong', null, `✨ 从 ${total} 往上数到 ${paidNow}，数了几步就是找零！`))
          : null,
        wrongCount >= 2 ? countingDotsVisual(expected) : null,
        wrongCount >= 3 ? bossHelpVisual(opts.bossNameZh, expected, '应该找零') : null,
        feedbackText ? h('p', { class: 'checkout-feedback', role: 'status' }, feedbackText) : null,
        keypad(checkCustomerChange),
      );
    }

    // Work mode Step 2: pick change bills/coins from cash register drawer
    const expectedChange = Math.max(0, workPaidAmount - total);
    const givenNow = sumWallet(changeTray);
    return h(
      'section',
      { class: 'checkout-work glass-card' },
      h(
        'div',
        { class: 'checkout-step-head' },
        h('span', { class: 'checkout-step-badge' }, 'Step 2'),
        h('strong', null, label('Pick change from cash drawer!', '从收银机钱箱挑出正确纸币和硬币找零')),
        candyBtn('🔊', 'cream', () => game.speakEn('How much change should I give?'), { class: 'btn-sm', 'aria-label': 'Listen' }),
      ),
      h('p', { class: 'checkout-eq-line' }, `${workPaidAmount} − ${total} = ?`),
      h(
        'div',
        { class: 'checkout-tray-box' },
        h(
          'div',
          { class: 'checkout-tray-head' },
          h('span', null, label('Change Tray', '找零托盘')),
          h('strong', null, `${givenNow} 币`),
          givenNow > 0
            ? candyBtn(label('Clear', '重挑'), 'cream', () => {
                changeTray = emptyWallet();
                render();
              }, { class: 'btn-sm' })
            : null,
        ),
        h(
          'div',
          { class: 'checkout-tray-bills' },
          givenNow > 0
            ? CURRENCY_DENOMS_DESC.flatMap((d) =>
                Array.from({ length: changeTray[d] }, () =>
                  h(
                    'button',
                    {
                      type: 'button',
                      class: 'checkout-tray-chip',
                      'aria-label': `Remove ${d}`,
                      onclick: () => {
                        changeTray[d] -= 1;
                        game.audio.click();
                        render();
                      },
                    },
                    svgNode(renderCurrencySVG(d, true)),
                  ),
                ),
              )
            : h('span', { class: 'muted small' }, label('Tap bills & coins in the cash register.', '点下面收银机里的纸币和硬币凑出找零')),
        ),
      ),
      wrongCount >= 1
        ? h('div', { class: 'checkout-hint-card stage-1' }, h('strong', null, `✨ 顾客付了 ${workPaidAmount}，总价 ${total}，从 ${total} 数到 ${workPaidAmount}！`))
        : null,
      wrongCount >= 2 ? countingDotsVisual(expectedChange) : null,
      wrongCount >= 3 ? bossHelpVisual(opts.bossNameZh, expectedChange, '应该找零') : null,
      feedbackText ? h('p', { class: 'checkout-feedback', role: 'status' }, feedbackText) : null,
      h(
        'div',
        { class: 'checkout-wallet-picker' },
        ...CURRENCY_DENOMS_DESC.map((d: Denom) =>
          h(
            'button',
            {
              type: 'button',
              class: 'checkout-wallet-btn',
              disabled: submitting || givenNow + d > 150,
              dataset: { drawerDenom: String(d) },
              'aria-label': `Give ${d}`,
              onclick: () => {
                changeTray[d] += 1;
                game.audio.coin();
                feedbackText = '';
                render();
              },
            },
            svgNode(renderCurrencySVG(d, true)),
            h('span', { class: 'checkout-wallet-cnt' }, `+${d}`),
          ),
        ),
      ),
      candyBtn(label('Give Change & Finish', '确认找零领工资'), 'mint', checkWorkChangeDrawer, {
        class: 'checkout-pay-btn',
        disabled: submitting,
      }),
    );
  };

  const render = (): void => {
    const lv = adaptiveLevelOf(game.s.progress.mastery, opts.mode === 'work' ? (opts.dimension ?? 'math_checkout') : 'math_checkout');
    const offline = shouldUseServerEconomy(game) && !isEconomyOnline(game);
    mount(
      body,
      offline ? renderOfflineEconomyBanner(mode()) : null,
      gatewayError
        ? renderEconomyRetryBar(
            gatewayError,
            mode(),
            () => {
              if (opts.mode === 'customer') void finishCustomer();
              else void finishWork();
            },
            submitting,
          )
        : null,
      h(
        'div',
        { class: 'checkout-layout', dataset: { step, level: String(lv) } },
        renderReceipt(),
        renderRightWorkspace(),
      ),
    );
  };

  handle = openModal({
    title: `${opts.shopNameEn} Checkout / 收银台`,
    titleContent: label(`${opts.shopNameEn} Checkout`, `${opts.shopNameZh}收银台`),
    closeContent: label('Back', '返回'),
    kind: 'activity',
    className: 'modal-wide modal-checkout',
    content: body,
    actions: [],
    onClose: () => {
      cancelCompleteTimer?.();
      cancelCompleteTimer = null;
      modalScope.dispose();
      game.voice.stop();
      if (step === 'done') notifyCompleteOnce();
      else opts.onCancel?.();
    },
  });

  render();
  game.speakPrompt('How much is it?');
  return handle;
}
