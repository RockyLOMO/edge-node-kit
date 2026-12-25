/**
 * 服务端奖励发放与随身钱包镜像（与 game-client/src/core/rules.ts 的 ensureCashWallet /
 * syncCashFields / grantReward 同口径，复用 shared/economy/economy.ts 的纯规则）。
 * 奖励金额只由内容区间和稳定事件 id 派生，不接受客户端传入金额/结果。
 */
import {
  addCashBags,
  cashBagToLegacyWallet,
  cloneCashBag,
  creditWithCapacity,
  decomposeAmountGreedy,
  emptyCashBag,
  isValidCashBag,
  legacyWalletToCashBag,
  migrateLegacyWalletV2,
  sumCash,
  WALLET_TIERS,
  type CashBag,
  type WalletTierId,
} from '../../../../shared/economy/economy.ts';
import type { GameContent } from './content.ts';
import { hashSeed } from './rng.ts';
import type { AnyRecord } from './state.ts';

export const MAX_CLAIMED_EVENTS = 3000;

export function ensureCashWallet(save: AnyRecord): CashBag {
  const inv = save.inventory;
  const tier: WalletTierId = inv.walletTier && inv.walletTier in WALLET_TIERS ? inv.walletTier : 'starter';
  if (!inv.walletTier) inv.walletTier = tier;
  if (!Array.isArray(inv.ownedWallets) || !inv.ownedWallets.length) inv.ownedWallets = ['starter'];
  if (!Array.isArray(inv.walletReceipts)) inv.walletReceipts = [];
  if (!Array.isArray(inv.piggyReceipts)) inv.piggyReceipts = [];
  if (!isValidCashBag(inv.piggyBank)) inv.piggyBank = emptyCashBag();

  const safeCoins = Math.max(0, Math.trunc(Number(inv.coins) || 0));
  if (isValidCashBag(inv.cashWallet) && sumCash(inv.cashWallet) === safeCoins) {
    return cloneCashBag(inv.cashWallet);
  }
  if (inv.walletMigratedV2) {
    const rebuilt = decomposeAmountGreedy(safeCoins, false);
    inv.cashWallet = rebuilt;
    inv.wallet = cashBagToLegacyWallet(rebuilt);
    inv.coins = sumCash(rebuilt);
    return cloneCashBag(rebuilt);
  }
  const legacyMatch = inv.wallet && sumCash(legacyWalletToCashBag(inv.wallet)) === safeCoins ? inv.wallet : undefined;
  const migrated = migrateLegacyWalletV2(legacyMatch, safeCoins, tier);
  inv.cashWallet = migrated.wallet;
  if (sumCash(migrated.piggyBank) > 0) {
    inv.piggyBank = addCashBags(inv.piggyBank, migrated.piggyBank);
  }
  inv.wallet = cashBagToLegacyWallet(migrated.wallet);
  inv.coins = sumCash(migrated.wallet);
  inv.walletMigratedV2 = true;
  return cloneCashBag(inv.cashWallet);
}

export function syncCashFields(save: AnyRecord, nextWallet: CashBag): void {
  const clean = cloneCashBag(nextWallet);
  save.inventory.cashWallet = clean;
  save.inventory.wallet = cashBagToLegacyWallet(clean);
  save.inventory.coins = sumCash(clean);
  save.inventory.walletMigratedV2 = true;
}

export function rewardCoins(range: [number, number] | undefined, eventId: string): number {
  if (!range) return 0;
  const lo = Math.min(range[0], range[1]);
  const hi = Math.max(range[0], range[1]);
  return lo + (hashSeed(eventId) % (hi - lo + 1));
}

export function tierReward(content: GameContent, tier: 1 | 2 | 3): { coins: [number, number]; stars: number } {
  const raw = content.economy?.tierRewards?.[String(tier)];
  if (!raw || !Array.isArray(raw.coins) || raw.coins.length < 2) return { coins: [0, 0], stars: 0 };
  return { coins: [Number(raw.coins[0]) || 0, Number(raw.coins[1]) || 0], stars: Number(raw.stars) || 0 };
}

export function rewardRange(content: GameContent, key: string): { coins?: [number, number]; stars?: number } | undefined {
  const source = key === 'listenBonus'
    ? content.economy?.listenBonus
    : key === 'englishRound.word' || key === 'englishRound.sentence'
      ? content.economy?.englishRound?.[key === 'englishRound.word' ? 'word' : 'sentence']
      : key === 'gardenBouquet.tier1' || key === 'gardenBouquet.tier2'
        ? content.economy?.gardenBouquet?.[key === 'gardenBouquet.tier1' ? 'tier1' : 'tier2']
        : undefined;
  if (!source) return undefined;
  const coins = Array.isArray(source.coins) && source.coins.length >= 2
    ? [Number(source.coins[0]) || 0, Number(source.coins[1]) || 0] as [number, number]
    : undefined;
  return { coins, stars: Number(source.stars) || 0 };
}

export function grantReward(
  save: AnyRecord,
  _content: GameContent,
  eventId: string,
  reward: { coins?: [number, number]; stars?: number; sticker?: string; items?: string[]; unlock?: string[] } | undefined,
  _label = '',
  _questId?: string,
): boolean {
  if (!reward) return false;
  const progress = save.progress;
  if (progress.claimedEventIds.includes(eventId)) return false;
  const coins = rewardCoins(reward.coins, eventId);
  if (coins > 0) {
    const curCash = ensureCashWallet(save);
    const tier: WalletTierId = save.inventory.walletTier ?? 'starter';
    const receiptCount = Array.isArray(save.inventory.walletReceipts) ? save.inventory.walletReceipts.length : 0;
    const credited = creditWithCapacity(curCash, coins, tier, receiptCount);
    if (credited.full) {
      syncCashFields(save, credited.nextWallet);
    } else {
      syncCashFields(save, addCashBags(curCash, decomposeAmountGreedy(coins, true)));
    }
  }
  if (reward.sticker && !progress.stickers.includes(reward.sticker)) {
    progress.stickers.push(reward.sticker);
  }
  for (const id of reward.items ?? []) {
    if (!save.inventory.ownedItems.includes(id)) save.inventory.ownedItems.push(id);
  }
  for (const id of reward.unlock ?? []) {
    if (!progress.unlocks.includes(id)) progress.unlocks.push(id);
  }
  progress.claimedEventIds.push(eventId);
  if (progress.claimedEventIds.length > MAX_CLAIMED_EVENTS) {
    const permanent = progress.claimedEventIds.filter((id: string) => id.startsWith('pet:') || id.startsWith('find:'));
    const recent = progress.claimedEventIds.filter((id: string) => !id.startsWith('pet:') && !id.startsWith('find:'));
    progress.claimedEventIds = [...permanent, ...recent.slice(-MAX_CLAIMED_EVENTS / 2)];
  }
  return true;
}
