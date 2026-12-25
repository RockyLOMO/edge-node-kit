export * from '../../../../shared/economy/economy';

/**
 * 拟真虚拟货币与「存钱罐钱包」纯规则模块（src/core/ 零 DOM / 存储 / 网络依赖）。
 *
 * 面额体系：
 * - 硬币（Coins）：1（铜粉）、2（银蓝）、5（暖金）
 * - 纸币（Bills）：10（薄荷绿）、20（蜜桃粉）、50（星光紫）
 *
 * 核心不变量：
 * - 所有面额张数/枚数均为非负整数；
 * - 任意读写操作结束后始终保持 sumWallet(wallet) === inventory.coins；
 * - 换零钱、合并整钱严格守恒总额；付款找零严格守恒总额且余额永不为负。
 */

export const COIN_DENOMS = [1, 2, 5] as const;
export const BILL_DENOMS = [10, 20, 50] as const;
export const CURRENCY_DENOMS = [1, 2, 5, 10, 20, 50] as const;
export const CURRENCY_DENOMS_DESC = [50, 20, 10, 5, 2, 1] as const;

export type CoinDenom = (typeof COIN_DENOMS)[number];
export type BillDenom = (typeof BILL_DENOMS)[number];
export type Denom = (typeof CURRENCY_DENOMS)[number];
export type Wallet = Record<Denom, number>;

/** 新角色开局存钱罐预置 60 币：20×1 + 10×2 + 5×2 + 2×2 + 1×6 = 60 */
export const STARTER_COINS = 60;
export const STARTER_WALLET: Readonly<Wallet> = Object.freeze({
  1: 6,
  2: 2,
  5: 2,
  10: 2,
  20: 1,
  50: 0,
});

export function isBillDenom(d: Denom): d is BillDenom {
  return d === 10 || d === 20 || d === 50;
}

export function isDenom(value: number): value is Denom {
  return value === 1 || value === 2 || value === 5 || value === 10 || value === 20 || value === 50;
}

export function emptyWallet(): Wallet {
  return { 1: 0, 2: 0, 5: 0, 10: 0, 20: 0, 50: 0 };
}

export function cloneWallet(wallet: Readonly<Partial<Wallet>>): Wallet {
  const out = emptyWallet();
  for (const d of CURRENCY_DENOMS) {
    const n = Number(wallet[d]);
    out[d] = Number.isInteger(n) && n > 0 ? n : 0;
  }
  return out;
}

export function starterWallet(): Wallet {
  return cloneWallet(STARTER_WALLET);
}

export function sumWallet(wallet: Readonly<Partial<Wallet>> | null | undefined): number {
  if (!wallet) return 0;
  let total = 0;
  for (const d of CURRENCY_DENOMS) {
    const count = Number(wallet[d]);
    if (Number.isInteger(count) && count > 0) total += d * count;
  }
  return total;
}

export function isValidWallet(wallet: unknown): wallet is Wallet {
  if (!wallet || typeof wallet !== 'object' || Array.isArray(wallet)) return false;
  const rec = wallet as Record<string, unknown>;
  for (const d of CURRENCY_DENOMS) {
    const v = rec[String(d)];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) return false;
  }
  return true;
}

/**
 * 将任意非负整数星光币无损拆分为纸币 + 硬币组合（贪心最大面额优先，同时保证总金额严格守恒）。
 * 当金额正好是 60 且 preferStarter=true 时，可返回教学友好的开局组合（20+10×2+5×2+2×2+1×6）。
 */
export function decomposeCoinsToWallet(coins: number, preferStarter = false): Wallet {
  const safe = Math.max(0, Math.trunc(Number(coins) || 0));
  if (preferStarter && safe === STARTER_COINS) return starterWallet();
  const out = emptyWallet();
  let rem = safe;
  for (const d of CURRENCY_DENOMS_DESC) {
    if (rem >= d) {
      out[d] = Math.floor(rem / d);
      rem -= out[d] * d;
    }
  }
  return out;
}

/**
 * 读取或修复存档钱包：
 * - 若钱包合法且总额等于 coins，直接保留玩家现有的零整结构；
 * - 若旧存档缺失钱包或余额不一致，则无损重新拆分 coins，保证 sumWallet === coins。
 */
export function normalizeWallet(wallet: unknown, coins: number): Wallet {
  const safeCoins = Math.max(0, Math.trunc(Number(coins) || 0));
  if (isValidWallet(wallet) && sumWallet(wallet) === safeCoins) {
    return cloneWallet(wallet);
  }
  return decomposeCoinsToWallet(safeCoins);
}

export function addWallets(a: Readonly<Partial<Wallet>>, b: Readonly<Partial<Wallet>>): Wallet {
  const out = emptyWallet();
  for (const d of CURRENCY_DENOMS) {
    out[d] = Math.max(0, Math.trunc(Number(a[d]) || 0)) + Math.max(0, Math.trunc(Number(b[d]) || 0));
  }
  return out;
}

/**
 * 给钱包入账一笔星光币（如打工薪资、任务奖励、找零入账）。
 * 若提供指定面额组合且总额相等则按该组合入账，否则自动拆分为自然面额。
 */
export function creditCoinsToWallet(wallet: Readonly<Wallet>, amount: number, explicit?: Readonly<Partial<Wallet>>): Wallet {
  const safe = Math.max(0, Math.trunc(Number(amount) || 0));
  if (safe === 0) return cloneWallet(wallet);
  if (explicit) {
    const clean = cloneWallet(explicit);
    if (sumWallet(clean) === safe) return addWallets(wallet, clean);
  }
  return addWallets(wallet, decomposeCoinsToWallet(safe));
}

/**
 * 从钱包扣减指定金额（用于普通购买入口；优先直接扣除对应小面额，零钱不足时自动拆大额找零）。
 * 若总额不足返回 null（调用方抛出 INSUFFICIENT）。
 */
export function debitCoinsFromWallet(wallet: Readonly<Wallet>, amount: number): Wallet | null {
  const safe = Math.max(0, Math.trunc(Number(amount) || 0));
  const total = sumWallet(wallet);
  if (safe > total) return null;
  if (safe === 0) return cloneWallet(wallet);

  const next = cloneWallet(wallet);
  let rem = safe;

  // 第一步：优先从大到小扣除不超过剩余金额的现有面额
  for (const d of CURRENCY_DENOMS_DESC) {
    if (rem <= 0) break;
    const take = Math.min(next[d], Math.floor(rem / d));
    if (take > 0) {
      next[d] -= take;
      rem -= take * d;
    }
  }

  // 第二步：若仍有余数，取手里最小的一张大于 rem 的大面额支付并把找零拆回钱包
  if (rem > 0) {
    let paidDenom: Denom | null = null;
    for (const d of CURRENCY_DENOMS) {
      if (d > rem && next[d] > 0) {
        paidDenom = d;
        break;
      }
    }
    if (!paidDenom) return null;
    next[paidDenom] -= 1;
    const change = paidDenom - rem;
    return addWallets(next, decomposeCoinsToWallet(change));
  }

  return next;
}

export type BreakVariant = 'default' | 'coins';

export interface BreakRecipe {
  from: Denom;
  variant: BreakVariant;
  labelEn: string;
  labelZh: string;
  into: Partial<Wallet>;
}

/** 所有可用的「换零钱 / 拆大钞」配方 */
export const BREAK_RECIPES: readonly BreakRecipe[] = [
  { from: 50, variant: 'default', labelEn: '50 → 20+20+10', labelZh: '50 换 20+20+10', into: { 20: 2, 10: 1 } },
  { from: 20, variant: 'default', labelEn: '20 → 10+10', labelZh: '20 换 10+10', into: { 10: 2 } },
  { from: 10, variant: 'default', labelEn: '10 → 5+5', labelZh: '10 换 5+5', into: { 5: 2 } },
  { from: 10, variant: 'coins', labelEn: '10 → 5+2+2+1', labelZh: '10 换 5+2+2+1', into: { 5: 1, 2: 2, 1: 1 } },
  { from: 5, variant: 'default', labelEn: '5 → 2+2+1', labelZh: '5 换 2+2+1', into: { 2: 2, 1: 1 } },
  { from: 5, variant: 'coins', labelEn: '5 → 1×5', labelZh: '5 换 5 枚 1 币', into: { 1: 5 } },
  { from: 2, variant: 'default', labelEn: '2 → 1+1', labelZh: '2 换 1+1', into: { 1: 2 } },
];

export function breakRecipeFor(denom: Denom, variant: BreakVariant = 'default'): BreakRecipe | undefined {
  return BREAK_RECIPES.find((r) => r.from === denom && r.variant === variant)
    ?? BREAK_RECIPES.find((r) => r.from === denom);
}

/** 把 1 张/枚大面额拆成零钱，严格守恒总金额 */
export function breakDenom(wallet: Readonly<Wallet>, denom: Denom, variant: BreakVariant = 'default'): Wallet | null {
  if (wallet[denom] <= 0) return null;
  const recipe = breakRecipeFor(denom, variant);
  if (!recipe || sumWallet(recipe.into) !== denom) return null;
  const next = cloneWallet(wallet);
  next[denom] -= 1;
  return addWallets(next, recipe.into);
}

export interface MergeRule {
  id: string;
  labelEn: string;
  labelZh: string;
  consume: Partial<Wallet>;
  produce: Denom;
}

/** 合并整钱规则（从十进制重点 10×1→10 / 2×5→10 / 2×10→20 开始） */
export const MERGE_RULES: readonly MergeRule[] = [
  { id: '1_to_10', labelEn: '10 × 1 → 10', labelZh: '10 枚 1 币合 10 元纸币', consume: { 1: 10 }, produce: 10 },
  { id: '5_to_10', labelEn: '2 × 5 → 10', labelZh: '2 枚 5 币合 10 元纸币', consume: { 5: 2 }, produce: 10 },
  { id: '2_to_10', labelEn: '5 × 2 → 10', labelZh: '5 枚 2 币合 10 元纸币', consume: { 2: 5 }, produce: 10 },
  { id: '10_to_20', labelEn: '2 × 10 → 20', labelZh: '2 张 10 元合 20 元', consume: { 10: 2 }, produce: 20 },
  { id: '20_10_to_50', labelEn: '20+20+10 → 50', labelZh: '20+20+10 合 50 元', consume: { 20: 2, 10: 1 }, produce: 50 },
  { id: '1_to_5', labelEn: '5 × 1 → 5', labelZh: '5 枚 1 币合 5 币', consume: { 1: 5 }, produce: 5 },
  { id: '1_to_2', labelEn: '2 × 1 → 2', labelZh: '2 枚 1 币合 2 币', consume: { 1: 2 }, produce: 2 },
];

export function canApplyMerge(wallet: Readonly<Wallet>, rule: MergeRule): boolean {
  for (const d of CURRENCY_DENOMS) {
    const need = rule.consume[d] ?? 0;
    if (need > 0 && wallet[d] < need) return false;
  }
  return true;
}

export function applyMergeRule(wallet: Readonly<Wallet>, ruleId?: string): { next: Wallet; rule: MergeRule } | null {
  const rule = ruleId
    ? MERGE_RULES.find((r) => r.id === ruleId)
    : MERGE_RULES.find((r) => canApplyMerge(wallet, r));
  if (!rule || !canApplyMerge(wallet, rule)) return null;
  const next = cloneWallet(wallet);
  for (const d of CURRENCY_DENOMS) {
    const need = rule.consume[d] ?? 0;
    if (need > 0) next[d] -= need;
  }
  next[rule.produce] += 1;
  return { next, rule };
}

/** 一键整钱化（把当前钱包总额重新规整为最少张数/枚数的标准组合，严格守恒总金额） */
export function consolidateWallet(wallet: Readonly<Wallet>): Wallet {
  return decomposeCoinsToWallet(sumWallet(wallet));
}

export interface PaymentSettlement {
  nextWallet: Wallet;
  paidAmount: number;
  change: number;
  changeWallet: Wallet;
}

/**
 * 自主收银台顾客付款结算：
 * 1. 校验 paid 里的每一张纸币/硬币都确实存在于 wallet 中；
 * 2. 校验 paidAmount >= totalPrice（totalPrice >= 0）；
 * 3. 从 wallet 扣除 paid，将 change = paidAmount - totalPrice 拆为找零纸币/硬币放回 wallet；
 * 4. 严格保持 sumWallet(nextWallet) === sumWallet(wallet) - totalPrice。
 */
export function payFromWallet(
  wallet: Readonly<Wallet>,
  paidInput: Readonly<Partial<Wallet>>,
  totalPrice: number,
): PaymentSettlement | null {
  if (!Number.isInteger(totalPrice) || totalPrice < 0) return null;
  const paid = cloneWallet(paidInput);
  for (const d of CURRENCY_DENOMS) {
    if (paid[d] > wallet[d]) return null;
  }
  const paidAmount = sumWallet(paid);
  if (paidAmount < totalPrice) return null;

  const afterPay = cloneWallet(wallet);
  for (const d of CURRENCY_DENOMS) afterPay[d] -= paid[d];
  const change = paidAmount - totalPrice;
  const changeWallet = decomposeCoinsToWallet(change);
  const nextWallet = addWallets(afterPay, changeWallet);

  return { nextWallet, paidAmount, change, changeWallet };
}

/** 计算给定总价时，收银场景里顾客常用的自然付款面额（用于打工找零模式） */
export function naturalCustomerPayment(totalPrice: number): Wallet {
  if (totalPrice <= 10) return { ...emptyWallet(), 10: 1 };
  if (totalPrice <= 20) return { ...emptyWallet(), 20: 1 };
  if (totalPrice <= 30) return { ...emptyWallet(), 20: 1, 10: 1 };
  if (totalPrice <= 40) return { ...emptyWallet(), 20: 2 };
  if (totalPrice <= 50) return { ...emptyWallet(), 50: 1 };
  const bills50 = Math.ceil(totalPrice / 50);
  return { ...emptyWallet(), 50: bills50 };
}
