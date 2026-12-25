/**
 * 角色随身装备 / 物品快捷栏纯配置与能力解析（src/core/ 零 DOM 依赖）。
 *
 * Doc 38 V4/V5 §17.4 & §18.1 硬约定：
 * - 四张物理地图顶部固定顺序：Wallet → Phone → Bags → Map → 其他必要入口 → Settings；
 * - Bags（随身物品/背包）始终可见（即使空手无包也显示 Empty 状态与首次拿包引导）；
 * - 绝不以 owned=false / implemented=false 隐藏 Bags 入口，也绝不显示家庭总库存充当随身物品。
 */
import type { SaveData } from '../types';
import { WALLET_TIERS, type WalletTierId } from '../economy/currency';
import { deriveCarriedItemCounts, getEquippedBags } from './inventory';

export type CarrySlotId = 'wallet' | 'phone' | 'backpack';

export interface CarrySlotDef {
  readonly id: CarrySlotId;
  readonly en: string;
  readonly zh: string;
  readonly order: number;
  readonly owned: boolean;
  readonly implemented: boolean;
  readonly walletTier?: WalletTierId;
  readonly equippedBagCount?: number;
  readonly carriedItemCount?: number;
}

/** 根据当前角色存档解析顶部快捷栏应当展示的随身装备列表（固定顺序：wallet → phone → backpack） */
export function resolveCarrySlots(save: SaveData): CarrySlotDef[] {
  const walletTier: WalletTierId =
    save.inventory.walletTier && save.inventory.walletTier in WALLET_TIERS
      ? save.inventory.walletTier
      : 'starter';
  const walletDef = WALLET_TIERS[walletTier];
  const physical = save.inventory.physical;
  const equippedBagCount = physical ? getEquippedBags(physical).length : 0;
  const carriedItemCount = physical
    ? Object.values(deriveCarriedItemCounts(physical)).reduce((a, b) => a + b, 0)
    : 0;

  const all: CarrySlotDef[] = [
    {
      id: 'wallet',
      en: walletDef.en,
      zh: walletDef.zh,
      order: 1,
      owned: true,
      implemented: true,
      walletTier,
    },
    {
      id: 'phone',
      en: 'Star Phone',
      zh: '星光手机',
      order: 2,
      owned: true,
      implemented: true,
    },
    {
      id: 'backpack',
      en: 'My Bags',
      zh: '随身背包',
      order: 3,
      owned: true,
      implemented: true,
      equippedBagCount,
      carriedItemCount,
    },
  ];

  return all
    .filter((slot) => slot.owned && slot.implemented)
    .sort((a, b) => a.order - b.order);
}
