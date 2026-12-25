/**
 * 70 号 T1：家居生活馆「帮忙收银」服务端权威处理。
 *
 * 与 game-client/src/core/rules.ts::shopHelp 同口径，但不再相信客户端随机单号或自报题面：
 * - 仅允许已解锁的 shop 地图；按当前角色存档里的当前轮次（metrics.shopHelp，首轮 0）核对 round，
 *   拒绝伪造、过期或其他地图的提交；
 * - 按权威商品目录（家具 + 房间主题的真实价格）与共享 homeCheckoutPair 重新生成 10..49 两件商品，
 *   核对客户端提交的合计；level 取存档 math.add100 等级（缺省 0）；
 * - 奖励金额只取 economy.shopHelp，稳定幂等键 `shophelp:${homeCheckoutId(characterId, round)}`；
 *   独立/提示都发奖，但学习记录与难度调整保留真实 outcome；
 * - 校验失败抛 ProgressIntentError(INVALID_ACTION, 中文原因)，在写入前完成全部前置检查。
 */
import { contentSceneUnlocked, gameContent, type GameContent } from './content.ts';
import { INVALID_ACTION, ProgressIntentError } from './errors.ts';
import { adjustLevel, levelCapFor, recordLearning } from './learning.ts';
import { bump, metricOf } from './progress.ts';
import { applyEvent, settle } from './quests.ts';
import { homeCheckoutId, homeCheckoutPair } from '../../../../shared/service/homeCheckout.ts';
import type { ProgressIntent } from '../../../../shared/save/progressIntents.ts';
import { assertSaveShape, isRecord, type AnyRecord } from './state.ts';
import { grantReward } from './wallet.ts';

const MAX_ROUND = 1_000_000_000;
const MAX_ANSWER = 99;

interface CheckoutGood {
  readonly kind: 'furniture' | 'theme';
  readonly id: string;
  readonly unitPrice: number;
}

function invalid(reason: string): never {
  throw new ProgressIntentError(INVALID_ACTION, reason);
}

/** 权威目录映射：只读取服务端内容表的真实价格，不接收客户端价格字段。 */
function homeCheckoutGoods(content: GameContent): CheckoutGood[] {
  const goods: CheckoutGood[] = [];
  const add = (kind: CheckoutGood['kind'], id: string, def: unknown): void => {
    if (!isRecord(def) || typeof def.price !== 'number' || !Number.isFinite(def.price)) return;
    goods.push({ kind, id, unitPrice: def.price });
  };
  for (const [id, def] of content.furniture) add('furniture', id, def);
  for (const [id, def] of content.roomThemes) add('theme', id, def);
  return goods;
}

function priceOfGoods(goods: readonly CheckoutGood[], id: string): number | undefined {
  let found: number | undefined;
  for (const good of goods) {
    if (good.id !== id) continue;
    // 与共享规则按 kind/id 排序后的首项一致：家具排在主题前。
    if (good.kind === 'furniture') return good.unitPrice;
    if (found === undefined) found = good.unitPrice;
  }
  return found;
}

export function applyHomeCheckoutIntent(
  save: AnyRecord,
  action: Extract<ProgressIntent, { type: 'shopHelp' }>,
  currentMap: string,
  now: number,
): boolean {
  if (action.type !== 'shopHelp') return false;
  assertSaveShape(save, now);

  const content = gameContent();
  if (currentMap !== 'shop') invalid('帮忙收银只在家居生活馆进行');
  const unlocked = contentSceneUnlocked(content, 'shop', save.progress.unlocks);
  if (!unlocked.ok) invalid(`家居生活馆尚未开放${unlocked.hint ? `：${unlocked.hint}` : ''}`);

  if (action.outcome !== 'independent' && action.outcome !== 'hinted') {
    invalid('收银练习结果不合法');
  }
  if (!Number.isInteger(action.round) || action.round < 0 || action.round > MAX_ROUND) {
    invalid('练习轮次不合法');
  }
  if (!Number.isInteger(action.answer) || action.answer < 0 || action.answer > MAX_ANSWER) {
    invalid('答案不合法');
  }

  const currentRound = metricOf(save.progress, 'shopHelp');
  if (!Number.isSafeInteger(currentRound) || currentRound < 0 || currentRound > MAX_ROUND) {
    invalid('存档收银进度异常');
  }
  if (action.round !== currentRound) {
    invalid('练习轮次已过期或无效，请重新开始');
  }

  const characterId = String(save.profile.characterId);
  const rawLevel = save.learning.levels['math.add100'];
  const level = typeof rawLevel === 'number' && Number.isFinite(rawLevel) ? rawLevel : 0;
  const goods = homeCheckoutGoods(content);
  const pair = homeCheckoutPair(characterId, action.round, level, goods);
  if (!pair) invalid('暂时没有合适的收银订单，休息一下吧');

  const firstPrice = priceOfGoods(goods, pair[0]);
  const secondPrice = priceOfGoods(goods, pair[1]);
  if (firstPrice === undefined || secondPrice === undefined) invalid('收银商品价格异常');
  if (action.answer !== firstPrice + secondPrice) invalid('总价算错啦，再仔细算一算吧');

  const shopHelpEco = isRecord(content.economy?.shopHelp) ? content.economy.shopHelp : undefined;
  const coinsRange: unknown = shopHelpEco?.coins;
  if (
    !Array.isArray(coinsRange) ||
    coinsRange.length !== 2 ||
    !coinsRange.every((value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 1_000_000)
  ) {
    invalid('帮忙收银奖励配置异常');
  }
  const coins: [number, number] = [Number(coinsRange[0]), Number(coinsRange[1])];
  const starsValue = shopHelpEco?.stars;
  const stars = typeof starsValue === 'number' && Number.isFinite(starsValue) ? starsValue : 0;

  const rewardKey = `shophelp:${homeCheckoutId(characterId, action.round)}`;
  if (save.progress.claimedEventIds.includes(rewardKey)) return true;
  if (!grantReward(save, content, rewardKey, { coins, stars }, '帮忙收银')) return true;

  recordLearning(save.learning, ['math.add100'], action.outcome, now, '帮忙收银');
  adjustLevel(
    save.learning,
    'math.add100',
    action.outcome,
    levelCapFor(String(save.settings?.curriculum ?? ''), 'add100'),
  );
  applyEvent(save, { type: 'pay', templateId: 'add100', outcome: action.outcome }, content, now);
  bump(save.progress, 'shopHelp');
  settle(save, content, now);
  return true;
}

/** 与 applyHomeCheckoutIntent 同一实现，按意图名引用时使用。 */
export const applyShopHelpIntent = applyHomeCheckoutIntent;
