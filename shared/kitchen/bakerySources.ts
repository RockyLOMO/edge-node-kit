/**
 * 66 号 §2.3 / §6.3：面包房自选甜品普通面粉来源核算（纯只读函数，零 DOM / 存储 / 网络依赖）。
 *
 * 规则：
 * - 普通面粉用量只从同源运行表 `bakeryFlourCount(recipeId)` 取得（非法配方返回 -1），不手抄数量；
 * - 可提交来源仅限真实手持（H，手槽与栈位置双向匹配）与已装备包（B）：整段筛选复用
 *   `kitchenSourceStacks` 的统一库存选择逻辑（本人、pantry、合法 SKU、位置与所有权），
 *   本模块不重复实现库存选择；
 * - 家中已付冰箱 / 食品柜（F / P）只计入 `home`，用于“家中有但未携带”提示，不进入
 *   `carried` 与 `sourceLines`；未装备包、地面、领取台、托盘、他人栈一律不计；
 * - 合法且携带足量时按 `kitchenSourceStacks` 的稳定顺序（H → B，同处按 stackId 字典序）
 *   取足 `required`，单栈最多取 2 份且只取真正需要的数量；需 0 份的合法配方返回空 `sourceLines`；
 * - 非法配方或携带不足时 `sourceLines` 恒为空数组（无可提交行），任何情况下不修改 `state`。
 */

import { bakeryFlourCount } from './bakeryFlour.ts';
import { kitchenSourceStacks, type PhysicalInventoryState } from '../inventory/inventory.ts';

/** 普通面粉 SKU（糯米粉 rice_flour 等其它粉不替代） */
const BAKERY_FLOUR_SKU = 'flour';
/** §6.3：单条 sourceLine 的 qty 只能是 1 或 2，至多 2 行 */
const MAX_FLOUR_LINE_QTY = 2;

export interface BakeryFlourSourceLine {
  stackId: string;
  qty: 1 | 2;
}

export interface BakeryFlourSourcesResult {
  /** 每份成品需要的普通面粉份数；非法配方为 -1（与 bakeryFlourCount 同源） */
  required: number;
  /** 真实手持 + 已装备包内的普通面粉总数（可提交来源） */
  carried: number;
  /** 家中已付冰箱 / 食品柜内的普通面粉总数（仅展示，不可远程提交） */
  home: number;
  /** 合法且携带足量时按稳定顺序取足 required 的提交行；非法或不足时恒为 [] */
  sourceLines: BakeryFlourSourceLine[];
}

/**
 * 计算一份自选甜品的普通面粉需求、携带量、家中量与可提交来源行。
 * 只读、确定性：不修改 state，相同 state 必得相同 sourceLines 顺序。
 */
export function bakeryFlourSources(
  state: PhysicalInventoryState,
  characterId: string,
  recipeId: string,
): BakeryFlourSourcesResult {
  const required = bakeryFlourCount(recipeId);
  if (required < 0) {
    return { required: -1, carried: 0, home: 0, sourceLines: [] };
  }

  // 统一取料筛选：只含本人 pantry 的真实手槽 / 冰箱 / 食品柜 / 已装备包，顺序 H → F → P → B。
  // 在结果上按位置分类，避免复制所有权、装备状态、手槽匹配等库存选择逻辑。
  let carried = 0;
  let home = 0;
  let remaining = required;
  const sourceLines: BakeryFlourSourceLine[] = [];

  for (const stack of kitchenSourceStacks(state, characterId)) {
    if (stack.sku !== BAKERY_FLOUR_SKU || stack.quantity <= 0) continue;
    const loc = stack.location;
    if (loc.kind === 'hand' || loc.kind === 'bag') {
      carried += stack.quantity;
      if (remaining > 0) {
        const take = Math.min(remaining, stack.quantity, MAX_FLOUR_LINE_QTY);
        sourceLines.push({ stackId: stack.stackId, qty: take === 2 ? 2 : 1 });
        remaining -= take;
      }
    } else if (
      loc.kind === 'home_container' &&
      (loc.containerId === 'fridge' || loc.containerId === 'pantry_cabinet')
    ) {
      home += stack.quantity;
    }
  }

  // 携带不足（哪怕家里有）不得从别处补缺：无可提交行
  if (remaining > 0) {
    return { required, carried, home, sourceLines: [] };
  }
  return { required, carried, home, sourceLines };
}
