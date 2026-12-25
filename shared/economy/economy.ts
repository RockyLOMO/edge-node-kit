/**
 * 统一星光币经济底层（纯逻辑，零 DOM / 存储 / 网络依赖，前后端共同引用）。
 *
 * 严格遵循 Doc 37 §5 / §6.1 / §6.2 + 用户批准 P0 补充项 #1（容量感知最优组合）：
 * - 面额按材质严格分离：coin_1, coin_2, coin_5, bill_5, bill_10, bill_20, bill_50
 *   （5 元硬币与 5 元纸币同值但独立存储，严禁私自合币或隐式换材质）；
 * - 三大资产位置分离：随身钱包（cashWallet + walletReceipts）、家中存钱罐（piggyBank + piggyReceipts）、
 *   星光银行账本（bankDeposits + fractionalInterestCents）；
 * - 随身钱包按纸币张数、硬币枚数、存单张数分别限容；支持 3 级可购可装备钱包；
 * - 容量感知最优组合（computeCapacityAwarePayout）：找零、银行赎回、工资/奖励发放时，
 *   在不改变总金额、不私自换玩家既有钱币的前提下，优先选择适配当前剩余纸币/硬币空位的面额组合；
 *   真正撞上限时返回明确下一步引导语，绝不吞钱或静默丢币；
 * - 银行单利计息：每天 1%，按满 24 小时惰性结算，1/100 整数定点（cents），单调防时钟回退。
 */

export type DenomId = 'coin_1' | 'coin_2' | 'coin_5' | 'bill_5' | 'bill_10' | 'bill_20' | 'bill_50';
export type DenomKind = 'coin' | 'bill';

export interface DenomSpec {
  readonly id: DenomId;
  readonly value: number;
  readonly kind: DenomKind;
  readonly en: string;
  readonly zh: string;
  readonly shortLabel: string;
}

export const DENOM_SPECS: readonly DenomSpec[] = [
  { id: 'coin_1', value: 1, kind: 'coin', en: '1-Star Coin', zh: '1 币硬币', shortLabel: '1' },
  { id: 'coin_2', value: 2, kind: 'coin', en: '2-Star Coin', zh: '2 币硬币', shortLabel: '2' },
  { id: 'coin_5', value: 5, kind: 'coin', en: '5-Star Coin', zh: '5 币硬币', shortLabel: '5' },
  { id: 'bill_5', value: 5, kind: 'bill', en: '5-Star Banknote', zh: '5 币纸币', shortLabel: '5' },
  { id: 'bill_10', value: 10, kind: 'bill', en: '10-Star Banknote', zh: '10 币纸币', shortLabel: '10' },
  { id: 'bill_20', value: 20, kind: 'bill', en: '20-Star Banknote', zh: '20 币纸币', shortLabel: '20' },
  { id: 'bill_50', value: 50, kind: 'bill', en: '50-Star Banknote', zh: '50 币纸币', shortLabel: '50' },
];

export const DENOM_IDS: readonly DenomId[] = DENOM_SPECS.map((d) => d.id);
export const DENOM_SPEC_MAP: Readonly<Record<DenomId, DenomSpec>> = {
  coin_1: DENOM_SPECS[0],
  coin_2: DENOM_SPECS[1],
  coin_5: DENOM_SPECS[2],
  bill_5: DENOM_SPECS[3],
  bill_10: DENOM_SPECS[4],
  bill_20: DENOM_SPECS[5],
  bill_50: DENOM_SPECS[6],
};

export const COIN_DENOM_IDS: readonly DenomId[] = ['coin_1', 'coin_2', 'coin_5'];
export const BILL_DENOM_IDS: readonly DenomId[] = ['bill_5', 'bill_10', 'bill_20', 'bill_50'];

export type CashBag = Record<DenomId, number>;
export type LegacyWallet = Record<1 | 2 | 5 | 10 | 20 | 50, number>;

export type WalletTierId = 'starter' | 'medium' | 'large';

export interface WalletTierDef {
  readonly id: WalletTierId;
  readonly en: string;
  readonly zh: string;
  readonly icon: string;
  readonly maxBills: number;
  readonly maxCoins: number;
  readonly maxReceipts: number;
  readonly price: number;
}

export const WALLET_TIERS: Readonly<Record<WalletTierId, WalletTierDef>> = {
  starter: {
    id: 'starter',
    en: 'Starter Wallet',
    zh: '基础小钱包',
    icon: '👛',
    maxBills: 12,
    maxCoins: 30,
    maxReceipts: 4,
    price: 0,
  },
  medium: {
    id: 'medium',
    en: 'Star Medium Wallet',
    zh: '星光中钱包',
    icon: '👝',
    maxBills: 24,
    maxCoins: 60,
    maxReceipts: 8,
    price: 45,
  },
  large: {
    id: 'large',
    en: 'Dream Big Wallet',
    zh: '梦幻大钱包',
    icon: '💼',
    maxBills: 40,
    maxCoins: 100,
    maxReceipts: 12,
    price: 95,
  },
};

export const MAX_SAFE_COUNT = 10_000_000;
export const MS_PER_DAY = 86_400_000;
/** 每日默认单利 1%（100 bps；本金 50 每天计 50 分即 0.50 币，2 天满 1.00 币） */
export const BANK_DAILY_INTEREST_BPS = 100;

export type CapacityFailureReason = 'COINS_FULL' | 'BILLS_FULL' | 'RECEIPTS_FULL' | 'WALLET_FULL';

export interface CapacityGuidance {
  readonly reason: CapacityFailureReason;
  readonly guidanceEn: string;
  readonly guidanceZh: string;
}

export function capacityGuidanceFor(reason: CapacityFailureReason): CapacityGuidance {
  switch (reason) {
    case 'COINS_FULL':
      return {
        reason,
        guidanceEn: 'Coins pocket is full! Put coins in your piggy bank or visit the bank.',
        guidanceZh: '硬币袋装满啦！先把硬币放进家里的存钱罐，或者去银行换成纸币吧。',
      };
    case 'BILLS_FULL':
      return {
        reason,
        guidanceEn: 'Banknote pocket is full! Put banknotes in your piggy bank or deposit them at the bank.',
        guidanceZh: '纸币夹装满啦！先把纸币放进家里的存钱罐，或者去银行存起来吧。',
      };
    case 'RECEIPTS_FULL':
      return {
        reason,
        guidanceEn: 'Receipt slot is full! Put a savings receipt into your piggy bank at home.',
        guidanceZh: '存单夹装满啦！先回家把存单收进存钱罐，腾出空位吧。',
      };
    default:
      return {
        reason: 'WALLET_FULL',
        guidanceEn: 'Your wallet is full! Put some money in your piggy bank or visit the bank.',
        guidanceZh: '随身钱包装满啦！先把一部分钱放进家里的存钱罐，或者去银行办理业务吧。',
      };
  }
}

export function emptyCashBag(): CashBag {
  return {
    coin_1: 0,
    coin_2: 0,
    coin_5: 0,
    bill_5: 0,
    bill_10: 0,
    bill_20: 0,
    bill_50: 0,
  };
}

export function cloneCashBag(bag: Partial<Record<DenomId, number>> | null | undefined): CashBag {
  const out = emptyCashBag();
  if (!bag) return out;
  for (const id of DENOM_IDS) {
    const n = bag[id];
    if (typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= MAX_SAFE_COUNT) {
      out[id] = n;
    }
  }
  return out;
}

/** 开局默认 60 星光币：含 5 元硬币与 5 元纸币，总张数 4 张纸币 + 9 枚硬币（稳稳装进基础钱包） */
export function starterCashBag(): CashBag {
  return {
    coin_1: 6,
    coin_2: 2,
    coin_5: 1,
    bill_5: 1,
    bill_10: 2,
    bill_20: 1,
    bill_50: 0,
  };
}

/** 每日零花钱固定 15 星光币默认面额（1 张 10 币纸币 + 1 枚 5 币硬币） */
export function dailyAllowanceCashBag(): CashBag {
  return {
    coin_1: 0,
    coin_2: 0,
    coin_5: 1,
    bill_5: 0,
    bill_10: 1,
    bill_20: 0,
    bill_50: 0,
  };
}

export function sumCash(bag: Partial<Record<DenomId, number>> | null | undefined): number {
  if (!bag) return 0;
  let total = 0;
  for (const spec of DENOM_SPECS) {
    const n = bag[spec.id] ?? 0;
    if (typeof n === 'number' && Number.isInteger(n) && n > 0) {
      total += n * spec.value;
    }
  }
  return total;
}

export function isValidCashBag(bag: unknown): bag is CashBag {
  if (!bag || typeof bag !== 'object' || Array.isArray(bag)) return false;
  const obj = bag as Record<string, unknown>;
  for (const id of DENOM_IDS) {
    const v = obj[id];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > MAX_SAFE_COUNT) return false;
  }
  return true;
}

export function countCashPieces(bag: Partial<Record<DenomId, number>> | null | undefined): { bills: number; coins: number } {
  let bills = 0;
  let coins = 0;
  if (!bag) return { bills, coins };
  for (const spec of DENOM_SPECS) {
    const n = Math.max(0, Math.floor(bag[spec.id] ?? 0));
    if (spec.kind === 'bill') bills += n;
    else coins += n;
  }
  return { bills, coins };
}

export interface WalletCapacityUsage {
  readonly tier: WalletTierId;
  readonly bills: number;
  readonly coins: number;
  readonly receipts: number;
  readonly maxBills: number;
  readonly maxCoins: number;
  readonly maxReceipts: number;
  readonly remBills: number;
  readonly remCoins: number;
  readonly remReceipts: number;
  readonly fits: boolean;
}

export function walletUsage(
  bag: Partial<Record<DenomId, number>> | null | undefined,
  receiptCount: number,
  tier: WalletTierId = 'starter',
): WalletCapacityUsage {
  const def = WALLET_TIERS[tier] ?? WALLET_TIERS.starter;
  const { bills, coins } = countCashPieces(bag);
  const receipts = Math.max(0, Math.floor(receiptCount));
  return {
    tier: def.id,
    bills,
    coins,
    receipts,
    maxBills: def.maxBills,
    maxCoins: def.maxCoins,
    maxReceipts: def.maxReceipts,
    remBills: Math.max(0, def.maxBills - bills),
    remCoins: Math.max(0, def.maxCoins - coins),
    remReceipts: Math.max(0, def.maxReceipts - receipts),
    fits: bills <= def.maxBills && coins <= def.maxCoins && receipts <= def.maxReceipts,
  };
}

export function addCashBags(a: CashBag, b: Partial<Record<DenomId, number>>): CashBag {
  const out = cloneCashBag(a);
  for (const id of DENOM_IDS) {
    out[id] = Math.min(MAX_SAFE_COUNT, out[id] + Math.max(0, Math.floor(b[id] ?? 0)));
  }
  return out;
}

export function canSubtractCash(wallet: CashBag, sub: Partial<Record<DenomId, number>>): boolean {
  for (const id of DENOM_IDS) {
    const need = sub[id] ?? 0;
    if (!Number.isInteger(need) || need < 0) return false;
    if ((wallet[id] ?? 0) < need) return false;
  }
  return true;
}

export function subtractCashBags(wallet: CashBag, sub: Partial<Record<DenomId, number>>): CashBag | null {
  if (!canSubtractCash(wallet, sub)) return null;
  const out = cloneCashBag(wallet);
  for (const id of DENOM_IDS) {
    out[id] -= sub[id] ?? 0;
  }
  return out;
}

/** CashBag 投影为兼容旧版 6 键 Wallet（coin_5 与 bill_5 数值聚合到键 5，仅用于兼容视图/旧存档镜像） */
export function cashBagToLegacyWallet(bag: CashBag): LegacyWallet {
  return {
    1: bag.coin_1,
    2: bag.coin_2,
    5: bag.coin_5 + bag.bill_5,
    10: bag.bill_10,
    20: bag.bill_20,
    50: bag.bill_50,
  };
}

/** 旧版 6 键 Wallet 严格迁移为 CashBag：旧 5 键统一迁为 coin_5，不改面额、不丢钱 */
export function legacyWalletToCashBag(raw: Partial<Record<number | string, number>> | null | undefined): CashBag {
  const out = emptyCashBag();
  if (!raw) return out;
  const get = (k: number): number => {
    const v = raw[k] ?? raw[String(k)];
    return typeof v === 'number' && Number.isInteger(v) && v > 0 ? Math.min(MAX_SAFE_COUNT, v) : 0;
  };
  out.coin_1 = get(1);
  out.coin_2 = get(2);
  out.coin_5 = get(5);
  out.bill_10 = get(10);
  out.bill_20 = get(20);
  out.bill_50 = get(50);
  return out;
}

/**
 * 旧档一次性迁移守恒（§5.3）：
 * - 按原面额装入随身钱包（优先保大额纸币与可用硬币，绝不改变面额）；
 * - 超出随身钱包纸币/硬币上限的溢出部分原样转入家中存钱罐；
 * - 守恒断言：sumCash(wallet) + sumCash(piggyBank) === oldTotal。
 */
export function migrateLegacyWalletV2(
  legacyWallet: Partial<Record<number | string, number>> | null | undefined,
  fallbackCoins: number,
  tier: WalletTierId = 'starter',
): { wallet: CashBag; piggyBank: CashBag; spilledToPiggy: boolean } {
  const rawBag = legacyWallet && sumCash(legacyWalletToCashBag(legacyWallet)) > 0
    ? legacyWalletToCashBag(legacyWallet)
    : decomposeAmountGreedy(Math.max(0, Math.floor(fallbackCoins)), false);

  const def = WALLET_TIERS[tier] ?? WALLET_TIERS.starter;
  const wallet = emptyCashBag();
  const piggyBank = emptyCashBag();
  let remBills = def.maxBills;
  let remCoins = def.maxCoins;
  let spilled = false;

  // 先装纸币（大到小）
  for (const id of ['bill_50', 'bill_20', 'bill_10', 'bill_5'] as const) {
    const n = rawBag[id];
    const take = Math.min(n, remBills);
    wallet[id] = take;
    remBills -= take;
    if (n > take) {
      piggyBank[id] = n - take;
      spilled = true;
    }
  }
  // 再装硬币（大到小）
  for (const id of ['coin_5', 'coin_2', 'coin_1'] as const) {
    const n = rawBag[id];
    const take = Math.min(n, remCoins);
    wallet[id] = take;
    remCoins -= take;
    if (n > take) {
      piggyBank[id] = n - take;
      spilled = true;
    }
  }

  return { wallet, piggyBank, spilledToPiggy: spilled };
}

/** 标准贪心拆额（无容量约束时用于初始化/兜底） */
export function decomposeAmountGreedy(amount: number, preferBill5 = true): CashBag {
  const out = emptyCashBag();
  let rem = Math.max(0, Math.floor(amount));
  const order: DenomId[] = preferBill5
    ? ['bill_50', 'bill_20', 'bill_10', 'bill_5', 'coin_2', 'coin_1']
    : ['bill_50', 'bill_20', 'bill_10', 'coin_5', 'coin_2', 'coin_1'];
  for (const id of order) {
    const v = DENOM_SPEC_MAP[id].value;
    if (rem >= v) {
      const cnt = Math.floor(rem / v);
      out[id] = cnt;
      rem -= cnt * v;
    }
  }
  return out;
}

export type PayoutResult =
  | { readonly ok: true; readonly bag: CashBag; readonly billsUsed: number; readonly coinsUsed: number }
  | ({ readonly ok: false } & CapacityGuidance);

/**
 * P0 补充项 #1 — 容量感知最优出钞/找零组合（Capacity-Aware Payout）：
 *
 * 在绝不改变总金额、绝不私自替玩家换掉已有钱币的前提下，寻找一组恰好等于 amount 的面额组合，
 * 同时满足 billsUsed <= remBills 且 coinsUsed <= remCoins：
 * - 例如钱包已有 28/30 枚硬币时找零 9：常规 coin_5 + coin_2 + coin_2 需要 3 枚硬币会撞上限，
 *   容量感知策略自动优先出 bill_5 + coin_2 + coin_2（1 纸 + 2 硬币）顺利完成结账！
 * - 例如银行大额赎回 125：自动优先 bill_50 / bill_20 / bill_5 尽量节省槽位；
 * - 真正无法装下时明确区分 COINS_FULL / BILLS_FULL / WALLET_FULL 并给出下一步引导。
 */
export function computeCapacityAwarePayout(
  amount: number,
  remBills: number,
  remCoins: number,
  opts?: { preferHighBills?: boolean },
): PayoutResult {
  const target = Math.floor(amount);
  if (target < 0) return { ok: false, ...capacityGuidanceFor('WALLET_FULL') };
  if (target === 0) return { ok: true, bag: emptyCashBag(), billsUsed: 0, coinsUsed: 0 };

  const maxB = Math.max(0, Math.floor(remBills));
  const maxC = Math.max(0, Math.floor(remCoins));

  // 快速计算 0..4 零头所需的最小硬币组合（任何非 5 倍数尾数只能由 coin_2 / coin_1 凑出）
  const solveCoinsExact = (coinTotal: number, coinLimit: number, allowCoin5: boolean): { c5: number; c2: number; c1: number } | null => {
    if (coinTotal === 0) return { c5: 0, c2: 0, c1: 0 };
    if (coinLimit <= 0) return null;
    const max5 = allowCoin5 ? Math.min(coinLimit, Math.floor(coinTotal / 5)) : 0;
    for (let c5 = max5; c5 >= 0; c5--) {
      const remAfter5 = coinTotal - c5 * 5;
      const c2 = Math.floor(remAfter5 / 2);
      const c1 = remAfter5 % 2;
      if (c5 + c2 + c1 <= coinLimit) {
        return { c5, c2, c1 };
      }
    }
    return null;
  };

  // 将 5 的倍数拆分给纸币（最小张数，优先 50/20/10/5）
  const solveBillsExact = (billTotal: number, billLimit: number): { b50: number; b20: number; b10: number; b5: number } | null => {
    if (billTotal === 0) return { b50: 0, b20: 0, b10: 0, b5: 0 };
    if (billLimit <= 0 || billTotal % 5 !== 0) return null;
    let rem = billTotal;
    const b50 = Math.floor(rem / 50);
    rem -= b50 * 50;
    const b20 = Math.floor(rem / 20);
    rem -= b20 * 20;
    const b10 = Math.floor(rem / 10);
    rem -= b10 * 10;
    const b5 = Math.floor(rem / 5);
    const totalBills = b50 + b20 + b10 + b5;
    if (totalBills <= billLimit) return { b50, b20, b10, b5 };
    return null;
  };

  // 枚举分配给纸币的 5 元倍数部分 billPart（最大可达 floor(target/5)*5，步长 5）
  // 只需枚举 billPart 从最大可用纸币额向下递减，覆盖“全纸币+最小硬币零头”到“纸币满时用 coin_5 补位”的完整空间
  const maxFivePart = Math.floor(target / 5) * 5;
  const maxPossibleBillValue = Math.min(maxFivePart, maxB * 50);
  // 若硬币空间极少或大额赎回，优先多用纸币（尤其是 bill_5 替代 coin_5）；若纸币紧而硬币宽裕则自动回落用 coin_5
  const preferBillsMore = Boolean(opts?.preferHighBills) || maxC <= 8 || maxB >= maxC;

  let best: { bag: CashBag; billsUsed: number; coinsUsed: number; score: number } | null = null;

  // 只需检查有限候选（最大从 maxPossibleBillValue 往下试，步长 5，最多试到 coin_5 上限）
  const minBillPart = Math.max(0, maxFivePart - maxC * 5);
  for (let billPart = maxPossibleBillValue; billPart >= minBillPart; billPart -= 5) {
    const billsRes = solveBillsExact(billPart, maxB);
    if (!billsRes) continue;
    const coinPart = target - billPart;
    const coinsRes = solveCoinsExact(coinPart, maxC, true);
    if (!coinsRes) continue;

    const billsUsed = billsRes.b50 + billsRes.b20 + billsRes.b10 + billsRes.b5;
    const coinsUsed = coinsRes.c5 + coinsRes.c2 + coinsRes.c1;
    const bag: CashBag = {
      coin_1: coinsRes.c1,
      coin_2: coinsRes.c2,
      coin_5: coinsRes.c5,
      bill_5: billsRes.b5,
      bill_10: billsRes.b10,
      bill_20: billsRes.b20,
      bill_50: billsRes.b50,
    };

    // 评分：总件数越少越好；同时保留稀缺口袋的余量，大额/硬币紧时偏好纸币
    const totalPieces = billsUsed + coinsUsed;
    const remAfterB = maxB - billsUsed;
    const remAfterC = maxC - coinsUsed;
    let score = -totalPieces * 10 + Math.min(remAfterB, remAfterC) * 1.5;
    if (preferBillsMore) {
      score += billsUsed * 2 - coinsUsed * 3;
    } else {
      // 普通小找零且硬币充足时，优先自然找零（硬币少件数）
      score -= billsUsed * 0.5;
    }

    if (!best || score > best.score) {
      best = { bag, billsUsed, coinsUsed, score };
    }
    // 当已经找到总件数极优且不耗尽硬币的解，适当提前收敛（避免超大金额循环过久）
    if (maxPossibleBillValue - billPart >= 200 && best) break;
  }

  if (best) {
    return { ok: true, bag: best.bag, billsUsed: best.billsUsed, coinsUsed: best.coinsUsed };
  }

  // 精确诊断卡死原因以给出最贴心的引导语
  const tailCoinsNeeded = (target % 5) === 0 ? 0 : Math.floor((target % 5) / 2) + ((target % 5) % 2);
  if (tailCoinsNeeded > maxC || (maxC === 0 && target % 5 !== 0)) {
    return { ok: false, ...capacityGuidanceFor('COINS_FULL') };
  }
  if (maxB === 0 && target >= 5 && maxC * 5 < target) {
    return { ok: false, ...capacityGuidanceFor('BILLS_FULL') };
  }
  if (maxC <= 3 && maxB > 0) {
    return { ok: false, ...capacityGuidanceFor('COINS_FULL') };
  }
  if (maxB <= 2 && maxC > 0) {
    return { ok: false, ...capacityGuidanceFor('BILLS_FULL') };
  }
  return { ok: false, ...capacityGuidanceFor('WALLET_FULL') };
}

export interface CreditCapacityResult {
  readonly requested: number;
  readonly creditedAmount: number;
  readonly uncreditedAmount: number;
  readonly creditedBag: CashBag;
  readonly nextWallet: CashBag;
  readonly full: boolean;
  readonly guidance?: CapacityGuidance;
}

/**
 * 统一收入入包（工资 / 任务奖励 / 打工 / 发现等，§5.3）：
 * - 优先使用容量感知策略装入全额；
 * - 若全额装不下，仅装入能合法放下的最大金额，绝不私自转入存钱罐/银行或静默换既有钱币，
 *   并明确返回应得/实得/未到账与引导语。
 */
export function creditWithCapacity(
  wallet: CashBag,
  amount: number,
  tier: WalletTierId = 'starter',
  receiptCount = 0,
): CreditCapacityResult {
  const requested = Math.max(0, Math.floor(amount));
  if (requested === 0) {
    return {
      requested: 0,
      creditedAmount: 0,
      uncreditedAmount: 0,
      creditedBag: emptyCashBag(),
      nextWallet: cloneCashBag(wallet),
      full: true,
    };
  }
  const usage = walletUsage(wallet, receiptCount, tier);
  const fullTry = computeCapacityAwarePayout(requested, usage.remBills, usage.remCoins, {
    preferHighBills: requested >= 20,
  });
  if (fullTry.ok) {
    return {
      requested,
      creditedAmount: requested,
      uncreditedAmount: 0,
      creditedBag: fullTry.bag,
      nextWallet: addCashBags(wallet, fullTry.bag),
      full: true,
    };
  }

  // 退而求其次：找当前剩余纸币/硬币容量内能合法装下的最大金额
  const maxCapValue = usage.remBills * 50 + usage.remCoins * 5;
  const searchTop = Math.min(requested - 1, maxCapValue);
  for (let amt = searchTop; amt >= 1; amt--) {
    const attempt = computeCapacityAwarePayout(amt, usage.remBills, usage.remCoins, {
      preferHighBills: true,
    });
    if (attempt.ok) {
      return {
        requested,
        creditedAmount: amt,
        uncreditedAmount: requested - amt,
        creditedBag: attempt.bag,
        nextWallet: addCashBags(wallet, attempt.bag),
        full: false,
        guidance: {
          reason: fullTry.reason,
          guidanceEn: fullTry.guidanceEn,
          guidanceZh: fullTry.guidanceZh,
        },
      };
    }
  }

  return {
    requested,
    creditedAmount: 0,
    uncreditedAmount: requested,
    creditedBag: emptyCashBag(),
    nextWallet: cloneCashBag(wallet),
    full: false,
    guidance: {
      reason: fullTry.reason,
      guidanceEn: fullTry.guidanceEn,
      guidanceZh: fullTry.guidanceZh,
    },
  };
}

/**
 * 固定面额零花钱领取（§13.3）：
 * - 按消息剩余面额逐件放入钱包，不改变面额骗容量；
 * - 装不下的部分原样保留在 remaining 中，等待腾出空位后再领！
 */
export function claimFixedCashWithCapacity(
  wallet: CashBag,
  remainingBag: CashBag,
  tier: WalletTierId = 'starter',
  receiptCount = 0,
): {
  readonly credited: CashBag;
  readonly remaining: CashBag;
  readonly nextWallet: CashBag;
  readonly creditedAmount: number;
  readonly remainingAmount: number;
  readonly fullyClaimed: boolean;
  readonly guidance?: CapacityGuidance;
} {
  const usage = walletUsage(wallet, receiptCount, tier);
  let remB = usage.remBills;
  let remC = usage.remCoins;
  const credited = emptyCashBag();
  const remaining = cloneCashBag(remainingBag);

  // 先领大额纸币，再领硬币
  for (const id of ['bill_50', 'bill_20', 'bill_10', 'bill_5'] as const) {
    const take = Math.min(remaining[id], remB);
    credited[id] = take;
    remaining[id] -= take;
    remB -= take;
  }
  for (const id of ['coin_5', 'coin_2', 'coin_1'] as const) {
    const take = Math.min(remaining[id], remC);
    credited[id] = take;
    remaining[id] -= take;
    remC -= take;
  }

  const creditedAmount = sumCash(credited);
  const remainingAmount = sumCash(remaining);
  let guidance: CapacityGuidance | undefined;
  if (remainingAmount > 0) {
    const remPieces = countCashPieces(remaining);
    if (remPieces.coins > 0 && remPieces.bills === 0) guidance = capacityGuidanceFor('COINS_FULL');
    else if (remPieces.bills > 0 && remPieces.coins === 0) guidance = capacityGuidanceFor('BILLS_FULL');
    else guidance = capacityGuidanceFor('WALLET_FULL');
  }

  return {
    credited,
    remaining,
    nextWallet: addCashBags(wallet, credited),
    creditedAmount,
    remainingAmount,
    fullyClaimed: remainingAmount === 0,
    guidance,
  };
}

export type PayCashResult =
  | { readonly ok: true; readonly nextWallet: CashBag; readonly change: CashBag; readonly changeAmount: number }
  | { readonly ok: false; readonly reason: 'INSUFFICIENT_FUNDS' | 'INVALID_PAID' | CapacityFailureReason; readonly guidanceEn: string; readonly guidanceZh: string };

/**
 * 统一现金付款与容量感知找零（原子校验，绝不扣掉钱却装不下找零）。
 */
export function payCashFromWallet(
  wallet: CashBag,
  total: number,
  paid: Partial<Record<DenomId, number>>,
  tier: WalletTierId = 'starter',
  receiptCount = 0,
): PayCashResult {
  const cleanTotal = Math.max(0, Math.floor(total));
  if (!canSubtractCash(wallet, paid)) {
    return {
      ok: false,
      reason: 'INVALID_PAID',
      guidanceEn: 'Not enough of those coins or banknotes in your wallet.',
      guidanceZh: '随身钱包里没有那么多对应面额的纸币或硬币哦。',
    };
  }
  const paidSum = sumCash(paid);
  if (paidSum < cleanTotal) {
    return {
      ok: false,
      reason: 'INSUFFICIENT_FUNDS',
      guidanceEn: 'That is not enough coins yet.',
      guidanceZh: '付出的星光币还不够哦。',
    };
  }
  const afterPay = subtractCashBags(wallet, paid)!;
  const changeAmount = paidSum - cleanTotal;
  if (changeAmount === 0) {
    return { ok: true, nextWallet: afterPay, change: emptyCashBag(), changeAmount: 0 };
  }
  const usageAfterPay = walletUsage(afterPay, receiptCount, tier);
  const changePlan = computeCapacityAwarePayout(changeAmount, usageAfterPay.remBills, usageAfterPay.remCoins);
  if (!changePlan.ok) {
    return {
      ok: false,
      reason: changePlan.reason,
      guidanceEn: changePlan.guidanceEn,
      guidanceZh: changePlan.guidanceZh,
    };
  }
  return {
    ok: true,
    nextWallet: addCashBags(afterPay, changePlan.bag),
    change: changePlan.bag,
    changeAmount,
  };
}

/** 从随身钱包快速扣除指定金额（供旧店铺 buy 等未手动选币的入口兼容使用，守恒 + 容量感知找零） */
export function debitAmountFromWallet(
  wallet: CashBag,
  amount: number,
  tier: WalletTierId = 'starter',
  receiptCount = 0,
): PayCashResult {
  const target = Math.max(0, Math.floor(amount));
  if (sumCash(wallet) < target) {
    return {
      ok: false,
      reason: 'INSUFFICIENT_FUNDS',
      guidanceEn: 'Not enough Star Coins in your wallet. Check your piggy bank or bank!',
      guidanceZh: '随身钱包里的星光币不够啦，去看看存钱罐或银行吧！',
    };
  }
  if (target === 0) {
    return { ok: true, nextWallet: cloneCashBag(wallet), change: emptyCashBag(), changeAmount: 0 };
  }

  // 1) 优先尝试恰好凑齐 target（不产生找零）
  const exact = pickExactPayment(wallet, target);
  if (exact) {
    return payCashFromWallet(wallet, target, exact, tier, receiptCount);
  }

  // 2) 找最小超额付款组合，再用容量感知找零
  const over = pickMinimalOverpayment(wallet, target);
  if (!over) {
    return {
      ok: false,
      reason: 'INSUFFICIENT_FUNDS',
      guidanceEn: 'Not enough Star Coins in your wallet.',
      guidanceZh: '随身钱包星光币不足。',
    };
  }
  return payCashFromWallet(wallet, target, over, tier, receiptCount);
}

function pickExactPayment(wallet: CashBag, target: number): CashBag | null {
  const order: DenomId[] = ['bill_50', 'bill_20', 'bill_10', 'bill_5', 'coin_5', 'coin_2', 'coin_1'];
  const picked = emptyCashBag();
  const dfs = (idx: number, rem: number): boolean => {
    if (rem === 0) return true;
    if (idx >= order.length) return false;
    const id = order[idx];
    const val = DENOM_SPEC_MAP[id].value;
    const maxTake = Math.min(wallet[id], Math.floor(rem / val));
    for (let take = maxTake; take >= 0; take--) {
      picked[id] = take;
      if (dfs(idx + 1, rem - take * val)) return true;
    }
    picked[id] = 0;
    return false;
  };
  return dfs(0, target) ? picked : null;
}

function pickMinimalOverpayment(wallet: CashBag, target: number): CashBag | null {
  const order: DenomId[] = ['bill_50', 'bill_20', 'bill_10', 'bill_5', 'coin_5', 'coin_2', 'coin_1'];
  const paid = emptyCashBag();
  let rem = target;
  for (const id of order) {
    const val = DENOM_SPEC_MAP[id].value;
    const take = Math.min(wallet[id], Math.floor(rem / val));
    if (take > 0) {
      paid[id] = take;
      rem -= take * val;
    }
  }
  if (rem <= 0) return paid;
  // 补最小一张/枚可覆盖余数的面额
  const asc: DenomId[] = ['coin_1', 'coin_2', 'coin_5', 'bill_5', 'bill_10', 'bill_20', 'bill_50'];
  for (const id of asc) {
    const avail = wallet[id] - paid[id];
    if (avail > 0 && DENOM_SPEC_MAP[id].value >= rem) {
      paid[id] += 1;
      return paid;
    }
  }
  // 若需要多张小面额叠加覆盖余数
  for (const id of order) {
    while (wallet[id] - paid[id] > 0 && rem > 0) {
      paid[id] += 1;
      rem -= DENOM_SPEC_MAP[id].value;
    }
  }
  return sumCash(paid) >= target ? paid : null;
}

export type BankExchangeResult =
  | { readonly ok: true; readonly nextWallet: CashBag }
  | { readonly ok: false; readonly reason: 'UNEQUAL_VALUE' | 'ZERO_AMOUNT' | 'INSUFFICIENT_FUNDS' | CapacityFailureReason; readonly guidanceEn: string; readonly guidanceZh: string };

/**
 * 星光银行柜台等额兑换（§6.1）：
 * - 严格校验交出与换入总值相等且 > 0；
 * - 校验玩家确实持有交出面额；
 * - 校验兑换后钱包纸币/硬币数量均不超过当前钱包上限。
 */
export function executeBankExchange(
  wallet: CashBag,
  give: Partial<Record<DenomId, number>>,
  receive: Partial<Record<DenomId, number>>,
  tier: WalletTierId = 'starter',
  receiptCount = 0,
): BankExchangeResult {
  const giveBag = cloneCashBag(give);
  const recvBag = cloneCashBag(receive);
  const giveVal = sumCash(giveBag);
  const recvVal = sumCash(recvBag);
  if (giveVal <= 0 || recvVal <= 0) {
    return {
      ok: false,
      reason: 'ZERO_AMOUNT',
      guidanceEn: 'Choose some coins or banknotes to exchange first.',
      guidanceZh: '请先选择要兑换的纸币或硬币。',
    };
  }
  if (giveVal !== recvVal) {
    return {
      ok: false,
      reason: 'UNEQUAL_VALUE',
      guidanceEn: 'Both sides must have the exact same total value.',
      guidanceZh: '交出和换得的星光币总金额必须完全相等哦。',
    };
  }
  const afterGive = subtractCashBags(wallet, giveBag);
  if (!afterGive) {
    return {
      ok: false,
      reason: 'INSUFFICIENT_FUNDS',
      guidanceEn: 'You do not have enough of those coins or banknotes in your wallet.',
      guidanceZh: '随身钱包里没有那么多对应面额的纸币或硬币。',
    };
  }
  const candidate = addCashBags(afterGive, recvBag);
  const usage = walletUsage(candidate, receiptCount, tier);
  if (!usage.fits) {
    if (usage.coins > usage.maxCoins) return { ok: false, ...capacityGuidanceFor('COINS_FULL') };
    if (usage.bills > usage.maxBills) return { ok: false, ...capacityGuidanceFor('BILLS_FULL') };
    return { ok: false, ...capacityGuidanceFor('WALLET_FULL') };
  }
  return { ok: true, nextWallet: candidate };
}

/**
 * 银行储蓄存单单利惰性结算（§6.2）：
 * - 每天单利 1%，按满 24 小时计算；
 * - 整数定点（1/100 星光币 = 1 cent）：principal * daysElapsed cents；
 * - 单调防时钟回退：nowMs <= lastAccruedAtMs 时新增 0 天 0 分。
 */
export function accrueDepositInterest(
  principal: number,
  lastAccruedAtMs: number,
  nowMs: number,
): { readonly daysElapsed: number; readonly addedCents: number; readonly nextAccruedAtMs: number } {
  const cleanPrincipal = Math.max(0, Math.floor(principal));
  if (cleanPrincipal === 0 || nowMs <= lastAccruedAtMs) {
    return { daysElapsed: 0, addedCents: 0, nextAccruedAtMs: lastAccruedAtMs };
  }
  const daysElapsed = Math.floor((nowMs - lastAccruedAtMs) / MS_PER_DAY);
  if (daysElapsed <= 0) {
    return { daysElapsed: 0, addedCents: 0, nextAccruedAtMs: lastAccruedAtMs };
  }
  // 1% per day = principal * 100 / 10000 coins = principal cents per day
  const addedCents = Math.floor((cleanPrincipal * BANK_DAILY_INTEREST_BPS * daysElapsed) / 100);
  return {
    daysElapsed,
    addedCents,
    nextAccruedAtMs: lastAccruedAtMs + daysElapsed * MS_PER_DAY,
  };
}

/** 将总定点分（cents）拆分为可立即领取的整币与留存在银行账本的零头分 */
export function splitInterestCents(totalCents: number): { readonly wholeCoins: number; readonly remainingCents: number } {
  const clean = Math.max(0, Math.floor(totalCents));
  return {
    wholeCoins: Math.floor(clean / 100),
    remainingCents: clean % 100,
  };
}

/** 检查更换小钱包时当前随身纸币/硬币/存单是否装得下（禁止静默丢钱或自动换币） */
export function canEquipWalletTier(
  wallet: CashBag,
  receiptCount: number,
  targetTier: WalletTierId,
): { readonly ok: true } | ({ readonly ok: false } & CapacityGuidance) {
  const usage = walletUsage(wallet, receiptCount, targetTier);
  if (usage.fits) return { ok: true };
  if (usage.receipts > usage.maxReceipts) return { ok: false, ...capacityGuidanceFor('RECEIPTS_FULL') };
  if (usage.coins > usage.maxCoins) return { ok: false, ...capacityGuidanceFor('COINS_FULL') };
  if (usage.bills > usage.maxBills) return { ok: false, ...capacityGuidanceFor('BILLS_FULL') };
  return { ok: false, ...capacityGuidanceFor('WALLET_FULL') };
}
