import type { Content } from '../content';
import { generateMathTask } from '../education/mathgen';
import { activityRng } from '../education/playActivities';
import { homeCheckoutPair } from '../../../../shared/service/homeCheckout';
import { resolveSupermarketOffer, type OfferDef } from '../scene/supermarket/marketCommerce';
import type { FurnitureDef, MathTask } from '../types';

type HomeOffer = Pick<OfferDef, 'id' | 'en' | 'zh' | 'unitPrice'> & { readonly assetId: string };
export type HomeGood = HomeOffer & (
  | { readonly kind: 'furniture'; readonly rooms: FurnitureDef['rooms'] }
  | { readonly kind: 'theme' }
);
export type HomeCatalog = Readonly<Record<HomeGood['kind'], readonly HomeGood[]>>;

/** Both stores use the same names and prices. Home & Living also displays
 * starter furniture so a child can find out where it can be placed. */
export function homeGoods(content: Content): HomeCatalog {
  const furniture: HomeGood[] = [], theme: HomeGood[] = [];
  for (const item of content.furniture.values()) {
    const offer = resolveSupermarketOffer('furniture', item.id, content);
    if (offer) furniture.push({ ...offer, kind: 'furniture', rooms: item.rooms, assetId: item.assetId });
  }
  for (const item of content.roomThemes.values()) {
    const offer = resolveSupermarketOffer('theme', item.id, content);
    if (offer && offer.unitPrice > 0) theme.push({ ...offer, kind: 'theme', assetId: item.assetId });
  }
  return { furniture, theme };
}

/** Use the same two catalog products the server will check for this round.
 * Never show generated practice prices under the names of real products. */
export function homeCheckoutPractice(stock: HomeCatalog, characterId: string, round: number, level: number): MathTask | undefined {
  const menu = [...stock.furniture, ...stock.theme];
  const pair = homeCheckoutPair(characterId, round, level, menu);
  if (!pair) return;
  const [first, second] = pair.map(id => menu.find(g => g.id === id));
  if (!first || !second) return;
  const task = generateMathTask('add100', activityRng(characterId, round), level, {
    names: [first.zh, second.zh], prices: [first.unitPrice, second.unitPrice],
  });
  if (task.hint.kind === 'add100' && task.hint.a === first.unitPrice && task.hint.b === second.unitPrice) return task;
}
