import { HOME_DISHES } from '../../core/inventory/shopCatalog';
import { kitchenRecipeMeta } from '../../../../shared/kitchen/kitchenRecipes';
import type { Game } from '../../game';
import { deriveRecipeShoppingList, physicalOfSave, resolveSupermarketSku, type PhysicalInventoryState, type RecipeShoppingList } from '../../core/inventory/inventory';
import { artNode } from '../../ui/rendering/art';
import { bilingual } from '../../ui/education/bilingual';
import { h, type Child } from '../../ui/dom';
import '../../styles/kitchen/recipeBook.css';

type CartSource = () => Readonly<Record<string, number>>;
const cartSources = new WeakMap<Game, CartSource>();
const listCaches = new WeakMap<Game, {
  readonly characterId: string;
  readonly physical: PhysicalInventoryState | undefined;
  readonly cartKey: string;
  readonly lists: Map<string, RecipeShoppingList | null>;
}>();

/** The active market owns its cart. The phone only reads this projection. */
export function registerRecipeCartSource(game: Game, source: CartSource): () => void {
  const characterId = game.s.profile.characterId;
  const read: CartSource = () => game.s.profile.characterId === characterId ? source() : {};
  cartSources.set(game, read);
  return () => {
    if (cartSources.get(game) === read) cartSources.delete(game);
  };
}

export function recipeShoppingList(
  game: Game,
  recipeKey: string | null | undefined,
  state: PhysicalInventoryState = physicalOfSave(game.s),
): RecipeShoppingList | null {
  if (!recipeKey) return null;
  const characterId = game.s.profile.characterId;
  const physical = game.s.inventory.physical;
  const cart = cartSources.get(game)?.();
  // Every authorized store write supplies a new physical snapshot. A cart change
  // does not go through that store and invalidates via its own counts.
  const cartKey = JSON.stringify(cart ?? {});
  let cache = listCaches.get(game);
  if (!cache || !physical || cache.characterId !== characterId || cache.physical !== physical || cache.cartKey !== cartKey) {
    cache = { characterId, physical, cartKey, lists: new Map() };
    listCaches.set(game, cache);
  }
  if (!cache.lists.has(recipeKey)) cache.lists.set(recipeKey, deriveRecipeShoppingList(state, recipeKey, cart, characterId));
  return cache.lists.get(recipeKey) ?? null;
}

// Use the same ownership and paid/pickup distinctions as the phone's shopping list.
// Only the actual tray uses resolveKitchenSources to authorize a transfer.
export function homeRecipeChoices(game: Game, state = physicalOfSave(game.s)) {
  return HOME_DISHES.flatMap(item => {
    const meta = kitchenRecipeMeta(item.id);
    if (!meta || (meta.isCreation && !state.completedHomeRecipes.includes(item.key))) return [];
    const list = recipeShoppingList(game, item.key, state);
    return list ? [{ item, list, category: meta.mealCategory }] : [];
  }).sort((a, b) => Number(b.item.key === state.selectedRecipeKey) - Number(a.item.key === state.selectedRecipeKey)
    || a.list.totalMissing - b.list.totalMissing);
}

/** Both surfaces show the same totals. Each location keeps its own label. */
export function renderRecipeShoppingRows(game: Game, list: RecipeShoppingList): HTMLElement {
  const label = (en: string, zh: string) => bilingual(en, zh, game.s.settings.languageMode);
  return h('ul', { class: 'recipe-shopping-rows' }, ...list.lines.map((line) => {
    const sku = resolveSupermarketSku(line.sku);
    const states: Child[] = [];
    const add = (n: number, en: string, zh: string, tone = '') => {
      if (n > 0) states.push(h('li', { class: tone }, h('b', null, String(n)), label(en, zh)));
    };
    if (line.freeStaple) {
      states.push(h('li', { class: 'is-owned' }, label('Tap water · free', '自来水 · 免费')));
    } else {
      add(line.fridge, 'Fridge', '冰箱', 'is-owned');
      add(line.pantry, 'Cupboard', '食品柜', 'is-owned');
      add(line.bags, 'In bag', '随身包', 'is-owned');
      add(line.hands, 'In hand', '手里', 'is-owned');
      add(line.tray, 'On tray', '备菜托盘', 'is-owned');
      add(line.pay, 'In cart · Pay', '在购物车 · 待付款', 'is-pay');
      add(line.pick, 'Pick up', '取货台 · 待领取', 'is-pick');
      add(line.buy, 'To buy', '还要拿', 'is-buy');
    }
    return h('li', {
      class: 'recipe-shopping-item',
      'data-sp-shop-sku': line.sku,
      'data-recipe-need': line.need,
      'data-recipe-buy': line.buy,
      'data-recipe-pay': line.pay,
      'data-recipe-pick': line.pick,
    },
    h('div', { class: 'recipe-shopping-art', 'aria-hidden': 'true' },
      sku ? artNode(game.content, sku.assetId, { size: 46, fallbackEmoji: sku.icon }) : '🚰'),
    h('div', { class: 'recipe-shopping-name' },
      h('strong', null, label(line.en, line.zh)),
      line.freeStaple ? null : h('small', null, label(line.supermarketZoneEn, line.supermarketZoneZh)),
      h('ul', { class: 'recipe-shopping-locations' }, ...states),
    ),
    line.freeStaple ? null : h('div', { class: 'recipe-shopping-quantity' },
      h('b', null, `×${line.need}`),
      sku ? h('small', { 'aria-label': `${sku.price} Star Coins` }, `★${sku.price}`) : null,
    ));
  }));
}
