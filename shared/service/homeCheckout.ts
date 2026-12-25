/**
 * 70 号 T1：家居生活馆「帮忙收银」的确定性题面与奖励键。
 *
 * 前后端共用同一份纯规则，输入只由服务端/客户端各自的权威目录映射成真实商品价格；
 * 不在此处保存金额、奖励或存档状态，答案与奖励仍由服务端核对和发放。
 */
import { hashSeed, Rng } from '../rng.ts';

const MIN_PRICE = 10;
const MAX_PRICE = 49;
const MAX_KEY_LENGTH = 64;

function seedOf(characterId: string, round: number): string {
  return `${characterId}:${round}`;
}

function isEligible(item: {
  readonly kind: 'furniture' | 'theme';
  readonly id: string;
  readonly unitPrice: number;
}): boolean {
  return (
    (item.kind === 'furniture' || item.kind === 'theme') &&
    typeof item.id === 'string' &&
    item.id.length > 0 &&
    typeof item.unitPrice === 'number' &&
    Number.isFinite(item.unitPrice) &&
    item.unitPrice >= MIN_PRICE &&
    item.unitPrice <= MAX_PRICE
  );
}

function compareGoods(
  a: { readonly kind: 'furniture' | 'theme'; readonly id: string; readonly unitPrice: number },
  b: { readonly kind: 'furniture' | 'theme'; readonly id: string; readonly unitPrice: number },
): number {
  if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

/**
 * 从在售家具/主题中确定性选出两道收银题的商品 ID：
 * 先筛真实价格 10..49 的商品，按 kind/id 排序，再以共享 Rng（characterId + round）洗牌；
 * 第一档（level 0）第二件必须是整十价格，保证不进位；两件必须是不同商品。
 */
export function homeCheckoutPair(
  characterId: string,
  round: number,
  level: number,
  goods: readonly { kind: 'furniture' | 'theme'; id: string; unitPrice: number }[],
): readonly [string, string] | null {
  const sorted = goods.filter(isEligible).slice().sort(compareGoods);
  const distinct: (typeof goods)[number][] = [];
  const seenIds = new Set<string>();
  for (const item of sorted) {
    if (seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    distinct.push(item);
  }
  const menu = new Rng(seedOf(characterId, round)).shuffle(distinct);
  const first = menu[0];
  if (!first) return null;
  const second = menu.find(
    (item, index) =>
      index > 0 &&
      item.id !== first.id &&
      (level !== 0 || item.unitPrice % 10 === 0),
  );
  if (!second) return null;
  return [first.id, second.id] as const;
}

/** 稳定且有界的奖励幂等键片段；完整事件键为 `shophelp:${homeCheckoutId(...)}`。 */
export function homeCheckoutId(characterId: string, round: number): string {
  const raw = seedOf(characterId, round);
  if (raw.length <= MAX_KEY_LENGTH) return raw;
  const hash = hashSeed(raw).toString(36);
  return `${raw.slice(0, MAX_KEY_LENGTH - hash.length - 1)}_${hash}`;
}
