/**
 * 69 号 T10/T13/T14：装备类补充进度意图的服务端可信规则。
 *
 * 与 game-client/src/core/rules.ts 的 equipWallet（2141–2151）与 umbrella（2215–2220）同口径：
 * - equipWallet 只装备存档真实持有的钱包档位，并按当前现金面额与票据数量校验容量，不发放任何资产；
 * - umbrella 只通过共享 changeUmbrella 变更左右手伞具状态，拒绝无伞操作、目标手占用或重复拿伞。
 * 校验失败一律抛 ProgressIntentError(INVALID_ACTION)，由外层动作事务整体回滚；不支持的类型返回 false。
 */
import { canEquipWalletTier } from '../../../../shared/economy/economy.ts';
import { changeUmbrella } from '../../../../shared/inventory/inventory.ts';
import type { ProgressIntent } from '../../../../shared/save/progressIntents.ts';
import { INVALID_ACTION, ProgressIntentError } from './errors.ts';
import { physicalOfSave, type AnyRecord } from './state.ts';
import { ensureCashWallet } from './wallet.ts';

export function applyEquipmentIntent(
  save: AnyRecord,
  action: ProgressIntent,
  _currentMap: string,
  _now: number,
): boolean {
  switch (action.type) {
    case 'equipWallet': {
      if (action.tier !== 'starter' && action.tier !== 'medium' && action.tier !== 'large') {
        throw new ProgressIntentError(INVALID_ACTION, '钱包档位不合法');
      }
      const curCash = ensureCashWallet(save);
      const owned = save.inventory.ownedWallets ?? ['starter'];
      if (!Array.isArray(owned) || !owned.includes(action.tier)) {
        throw new ProgressIntentError(INVALID_ACTION, '还没有这个钱包哦');
      }
      const receipts = save.inventory.walletReceipts;
      const receiptsCount = Array.isArray(receipts) ? receipts.length : 0;
      const check = canEquipWalletTier(curCash, receiptsCount, action.tier);
      if (!check.ok) {
        throw new ProgressIntentError(INVALID_ACTION, check.guidanceZh || '当前钱包容量不足，无法更换这个钱包');
      }
      save.inventory.walletTier = action.tier;
      return true;
    }

    case 'umbrella': {
      if (action.slot !== 'left_hand' && action.slot !== 'right_hand') {
        throw new ProgressIntentError(INVALID_ACTION, '雨伞手部槽位不合法');
      }
      if (action.action !== 'take' && action.action !== 'open' && action.action !== 'close' && action.action !== 'return') {
        throw new ProgressIntentError(INVALID_ACTION, '雨伞操作不合法');
      }
      const res = changeUmbrella(physicalOfSave(save), action.slot, action.action);
      if (!res.ok) throw new ProgressIntentError(INVALID_ACTION, res.messageZh || '请检查手里的物品和伞架。');
      save.inventory.physical = res.next;
      return true;
    }

    default:
      return false;
  }
}
