/**
 * 69 号补充进度意图 / 70 号 T1 商店分工：家具与主题直购（buy）及新家欢迎家具包（claimWelcomeFurniture）。
 *
 * 70 号 T1：家居生活馆（shop 地图）只卖家具与房间主题，旧 buy kind:'item' 直购服饰一律拒绝；
 * 服饰与发型统一由星光时尚馆 / 星光美容院通过权威 checkout_purchase 结算，不在此模块直购。
 * 其余与 game-client/src/core/rules.ts 同口径，只信任服务端内容目录与当前角色存档：
 * - 价格只取 gameContent 目录，绝不读取或相信客户端传入的金额字段；
 * - 主题直购仅限 shop 地图；家具来自 shop 地图或 home / bakery 房间布置目录（房间目录只卖 rooms 适配当前房间的家具）；欢迎包只限 home 地图；
 * - 家具/主题未拥有才可买；
 * - 扣款只用随身现金钱包（debitAmountFromWallet 容量感知找零），不动存钱罐或银行；钱包容量不足找零时整笔拒绝；
 * - 所有可预见的拒绝都在写入前完成，成功后才扣款、发货并推进购买事件与结算，不重复发包。
 * 不支持的 action.type 返回 false；非法请求抛 ProgressIntentError(INVALID_ACTION, 中文原因)。
 */
import { debitAmountFromWallet, sumCash, type CashBag, type WalletTierId } from '../../../../shared/economy/economy.ts';
import type { ProgressIntent } from '../../../../shared/save/progressIntents.ts';
import { WELCOME_FURNITURE, WELCOME_FURNITURE_FLAG } from '../starter/defaults.ts';
import { gameContent, type GameContent } from './content.ts';
import { INVALID_ACTION, ProgressIntentError } from './errors.ts';
import { applyEvent, settle } from './quests.ts';
import { assertSaveShape, ID_RE, isRecord, newEntityId, type AnyRecord } from './state.ts';
import { ensureCashWallet, syncCashFields } from './wallet.ts';

const THEME_BUY_MAPS = new Set(['shop']);
const FURNITURE_BUY_MAPS = new Set(['shop', 'home', 'bakery']);

function invalid(reason: string): never {
  throw new ProgressIntentError(INVALID_ACTION, reason);
}

function catalogPriceOf(entry: AnyRecord, label: string): number {
  const price: unknown = entry.price;
  if (typeof price !== 'number' || !Number.isSafeInteger(price) || price < 0) invalid(`${label}价格配置异常`);
  return price;
}

function walletTierOf(save: AnyRecord): WalletTierId {
  const raw: unknown = save.inventory.walletTier;
  return raw === 'medium' || raw === 'large' || raw === 'starter' ? raw : 'starter';
}

/** 汇总背包与已摆放家具里的实例 id，保证新发家具实例 id 绝不冲突。 */
function usedFurnitureInstanceIds(save: AnyRecord): Set<string> {
  const used = new Set<string>();
  for (const entry of save.inventory.furniture as AnyRecord[]) {
    if (isRecord(entry) && typeof entry.instanceId === 'string') used.add(entry.instanceId);
  }
  for (const room of save.rooms as AnyRecord[]) {
    if (!isRecord(room) || !Array.isArray(room.furniture)) continue;
    for (const placed of room.furniture) {
      if (isRecord(placed) && typeof placed.instanceId === 'string') used.add(placed.instanceId);
    }
  }
  return used;
}

function allocateInstanceId(preferred: string, used: Set<string>, now: number): string {
  if (!used.has(preferred)) {
    used.add(preferred);
    return preferred;
  }
  let candidate = newEntityId('f', now);
  let extra = 0;
  while (used.has(candidate)) {
    extra += 1;
    candidate = `${newEntityId('f', now)}_${extra}`;
  }
  used.add(candidate);
  return candidate;
}

/**
 * 在隔离的库存副本上试算随身钱包扣款与找零；失败抛 INVALID_ACTION，绝不改动真实 save。
 * 返回扣款后的 CashBag，供全部校验通过后的原子提交使用。
 */
function settleWalletOnDraft(save: AnyRecord, price: number): CashBag {
  if (price > 0 && save.inventory.coins < price) {
    invalid(`还差 ${price - save.inventory.coins} 个星星币`);
  }
  const tier = walletTierOf(save);
  const draftInventory: AnyRecord = { ...save.inventory, walletTier: tier };
  const draftSave: AnyRecord = { ...save, inventory: draftInventory };
  const curCash = ensureCashWallet(draftSave);
  const receiptsCount = Array.isArray(draftInventory.walletReceipts) ? draftInventory.walletReceipts.length : 0;
  const settled = debitAmountFromWallet(curCash, price, tier, receiptsCount);
  if (!settled.ok) {
    if (settled.reason === 'INSUFFICIENT_FUNDS' || settled.reason === 'INVALID_PAID') {
      invalid(`随身钱包里的星星币不够啦，还差 ${Math.max(1, price - sumCash(curCash))} 个星星币`);
    }
    invalid(settled.guidanceZh || '随身钱包装不下找零，请先整理钱包');
  }
  return settled.nextWallet;
}

function applyBuy(
  save: AnyRecord,
  action: Extract<ProgressIntent, { type: 'buy' }>,
  currentMap: string,
  now: number,
  content: GameContent,
): boolean {
  const rawKind: unknown = action.kind;
  if (rawKind !== 'item' && rawKind !== 'furniture' && rawKind !== 'theme') invalid('购买商品种类不合法');
  const rawId: unknown = action.id;
  if (typeof rawId !== 'string' || !ID_RE.test(rawId)) invalid('商品编号不合法');
  const id = rawId;
  // 70 号 T1：家居生活馆不再直售服饰；时尚馆/美容院的服饰与发型只走权威 checkout_purchase。
  if (rawKind === 'item') invalid('服饰请到星光时尚馆或星光美容院收银台结账购买');
  const kind = rawKind;

  if (kind === 'theme') {
    if (!THEME_BUY_MAPS.has(currentMap)) invalid('请到家居生活馆购买这套房间主题');
  } else if (!FURNITURE_BUY_MAPS.has(currentMap)) {
    invalid('请到家居生活馆或房间布置目录购买家具');
  }

  let price = 0;
  if (kind === 'furniture') {
    const def = content.furniture.get(id);
    if (!def) invalid('没有这件家具哦');
    price = catalogPriceOf(def, '家具');
    if (save.inventory.furniture.some((entry: AnyRecord) => isRecord(entry) && entry.furnitureId === id)) {
      invalid('已经拥有这件家具啦');
    }
    // 房间布置目录只提供 rooms 包含当前房间的家具；家居生活馆 shop 地图则陈列全部家具。
    if (currentMap !== 'shop' && (!Array.isArray(def.rooms) || !def.rooms.includes(currentMap))) {
      invalid('这件家具不属于当前房间');
    }
  } else {
    const theme = content.roomThemes.get(id);
    if (!theme) invalid('没有这个房间主题哦');
    price = catalogPriceOf(theme, '主题');
    if (save.inventory.ownedThemes.includes(id)) invalid('已经拥有这个主题啦');
  }

  // 钱包扣款与找零也在写入真实存档前试算，失败不留下任何部分修改。
  const nextWallet = settleWalletOnDraft(save, price);

  let furnitureInstanceId = '';
  if (kind === 'furniture') {
    furnitureInstanceId = allocateInstanceId(newEntityId('f', now), usedFurnitureInstanceIds(save), now);
  }

  // ── 原子提交：以下步骤均不再因业务校验失败而抛错（外层事务另有整体快照兜底）──
  ensureCashWallet(save);
  syncCashFields(save, nextWallet);
  if (kind === 'furniture') {
    save.inventory.furniture.push({ instanceId: furnitureInstanceId, furnitureId: id });
  } else {
    save.inventory.ownedThemes.push(id);
  }
  applyEvent(save, { type: 'buy', kind, id, price }, content, now);
  settle(save, content, now);
  return true;
}

function applyClaimWelcomeFurniture(
  save: AnyRecord,
  currentMap: string,
  now: number,
  content: GameContent,
): boolean {
  if (currentMap !== 'home') invalid('领取新家礼包仅限 home 地图');
  if (save.progress.storyFlags[WELCOME_FURNITURE_FLAG]) return true;

  const usedInstanceIds = usedFurnitureInstanceIds(save);
  const ownedFurnitureIds = new Set<string>(
    (save.inventory.furniture as AnyRecord[])
      .filter((entry) => isRecord(entry) && typeof entry.furnitureId === 'string')
      .map((entry) => entry.furnitureId as string),
  );
  const additions: Array<{ instanceId: string; furnitureId: string }> = [];
  for (const item of WELCOME_FURNITURE) {
    if (!content.furniture.has(item.furnitureId)) continue;
    if (ownedFurnitureIds.has(item.furnitureId)) continue;
    const instanceId = allocateInstanceId(item.instanceId, usedInstanceIds, now);
    additions.push({ instanceId, furnitureId: item.furnitureId });
    ownedFurnitureIds.add(item.furnitureId);
  }

  for (const entry of additions) save.inventory.furniture.push(entry);
  save.progress.storyFlags[WELCOME_FURNITURE_FLAG] = true;
  settle(save, content, now);
  return true;
}

export function applyPurchaseIntent(
  save: AnyRecord,
  action: ProgressIntent,
  currentMap: string,
  now: number,
): boolean {
  if (!action || typeof action !== 'object' || typeof (action as AnyRecord).type !== 'string') return false;
  switch (action.type) {
    case 'buy':
      assertSaveShape(save, now);
      return applyBuy(save, action, currentMap, now, gameContent());
    case 'claimWelcomeFurniture':
      assertSaveShape(save, now);
      return applyClaimWelcomeFurniture(save, currentMap, now, gameContent());
    default:
      return false;
  }
}
