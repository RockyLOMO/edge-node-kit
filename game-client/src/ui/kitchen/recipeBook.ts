import type { HomeDishDef } from '../../core/inventory/shopCatalog';
import type { RecipeShoppingList } from '../../core/inventory/inventory';
import { renderDishSVG } from '../../renderers/kitchen/foodStages';
import { h, mount, svgNode } from '../dom';
import { candyBtn } from '../feedback';

type Label = (en: string, zh: string) => HTMLElement;
export interface RecipeChoice {
  readonly item: HomeDishDef;
  readonly list: RecipeShoppingList;
  readonly category: string;
}

export const RECIPE_FILTERS = [
  ['all', 'All', '全部'],
  ['ready', 'Cook now', '可备菜'],
  ['almost', 'Almost ready', '差一份'],
  ['breakfast', 'Breakfast', '早餐'],
  ['meals', 'Meals', '正餐'],
  ['drinks', 'Drinks', '饮品'],
  ['pet', 'Pet', '宠物'],
] as const;
export type RecipeFilter = typeof RECIPE_FILTERS[number][0];

export function filterRecipes(choices: readonly RecipeChoice[], filter: RecipeFilter) {
  return choices.filter(({ category, list }) => filter === 'all' || category === filter
    || (filter === 'ready' && list.readyToCook) || (filter === 'almost' && list.totalMissing === 1));
}

export function recipeFilters(label: Label, filter: RecipeFilter, change: (filter: RecipeFilter) => void) {
  return h('div', { class: 'recipe-book-filters', role: 'group', 'aria-label': 'Filter home dishes / 筛选家常菜' },
    RECIPE_FILTERS.map(([key, en, zh]) => candyBtn(label(en, zh), filter === key ? 'pink' : 'cream',
      () => change(key), { 'aria-pressed': String(filter === key), 'data-recipe-filter': key })));
}

interface RecipeCards {
  readonly choices: readonly RecipeChoice[];
  readonly label: Label;
  readonly pick: (key: `home:${string}`) => void;
  readonly showAll: () => void;
  readonly mastery?: (key: string) => Node | null;
  readonly selected?: string | null;
}

/** Phone and full spread use the very same illustrated, accessible choice. */
export function recipeCards({ choices, label, pick, showAll, mastery, selected }: RecipeCards) {
  if (!choices.length) return h('div', { class: 'recipe-book-empty' },
    h('p', null, label('No recipes in this group yet.', '这一组还没有食谱。')),
    candyBtn(label('Show all', '查看全部'), 'cream', showAll, { 'data-recipe-show-all': 'true' }));
  return h('div', { class: 'recipe-book-grid' }, choices.map(({ item, list, category }, index) => {
    const completed = mastery?.(item.key);
    return h('button', {
      class: 'recipe-book-card', type: 'button', 'data-sp-home-dish': item.id,
      'data-recipe-category': category, 'data-pick-dish': item.key,
      'aria-pressed': selected === undefined ? undefined : String(item.key === selected),
      style: `--column:${index % 2 + 1 + Math.floor(index / 4) * 3};--row:${1 + Math.floor(index % 4 / 2)}`,
      onclick: () => pick(item.key),
    },
    h('span', { class: 'recipe-book-card-art' }, svgNode(renderDishSVG(item.id), { 'aria-hidden': 'true' })),
    h('strong', null, label(item.en, item.zh)),
    h('span', { class: `recipe-book-state${list.readyToCook ? ' is-ready' : ''}` },
      list.readyToCook ? label('Ready to prep', '食材齐啦') : label(`${list.totalMissing} to get`, `还需 ${list.totalMissing} 份`)),
    completed ? h('small', { class: 'recipe-book-completed' }, completed) : null);
  }));
}

export interface RecipeBookmark { page: number; filter: RecipeFilter; focus?: string }

export function openRecipeBook(options: {
  readonly parent: HTMLElement;
  readonly choices: readonly RecipeChoice[];
  readonly selected: string | null;
  readonly bookmark: RecipeBookmark;
  readonly pick: RecipeCards['pick'];
  readonly close: () => void;
  readonly label: Label;
  readonly turnPage: (node: HTMLElement) => void;
}) {
  const { parent, bookmark, label, choices } = options;
  const sheet = h('section', { class: 'recipe-spread', role: 'dialog', 'aria-modal': 'true',
    'aria-label': 'Pick a dish / 选一道菜', 'data-recipe-book': 'true' });
  const pages = h('div', { class: 'recipe-spread-paper' });
  sheet.append(pages);
  parent.append(sheet);
  const finish = (key?: `home:${string}`) => {
    sheet.remove();
    if (key) options.pick(key);
    options.close();
  };
  function draw(focus?: string, turn = false) {
    const items = filterRecipes(choices, bookmark.filter);
    const maxPage = Math.max(0, Math.ceil(items.length / 8) - 1);
    bookmark.page = Math.max(0, Math.min(bookmark.page, maxPage));
    const setFilter = (filter: RecipeFilter) => {
      bookmark.filter = filter;
      bookmark.page = 0;
      bookmark.focus = undefined;
      draw(`[data-recipe-filter="${filter}"]`, true);
    };
    const cards = recipeCards({ choices: items.slice(bookmark.page * 8, bookmark.page * 8 + 8),
      label, selected: options.selected, showAll: () => setFilter('all'),
      pick: key => { bookmark.focus = key; finish(key); } });
    const controls = h('nav', { class: 'recipe-spread-bottom' },
      candyBtn(label('‹ Previous', '上一页'), 'cream', () => flip(-1),
        { 'data-recipe-previous': 'true', disabled: bookmark.page === 0 }),
      h('strong', { role: 'status' }, `${bookmark.page + 1} / ${maxPage + 1}`),
      candyBtn(label('Next ›', '下一页'), 'cream', () => flip(1),
        { 'data-recipe-next': 'true', disabled: bookmark.page === maxPage }),
      candyBtn(label('Close', '合上书'), 'pink', () => finish(), { 'data-close-book': 'true' }));
    mount(pages, recipeFilters(label, bookmark.filter, setFilter), cards, controls);
    if (turn) options.turnPage(cards);
    const target = focus ? pages.querySelector<HTMLElement>(focus) : null;
    (target ?? pages.querySelector<HTMLElement>('[data-pick-dish], [data-recipe-show-all]'))?.focus({ preventScroll: true });
  }
  function flip(direction: number) {
    const page = bookmark.page + direction;
    if (page < 0 || page * 8 >= filterRecipes(choices, bookmark.filter).length) return;
    bookmark.page = page;
    bookmark.focus = undefined;
    draw(undefined, true);
  }
  sheet.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish(); return; }
    if (event.key === 'PageDown' || event.key === 'PageUp') {
      event.preventDefault();
      flip(event.key === 'PageDown' ? 1 : -1);
      return;
    }
    const all = [...pages.querySelectorAll<HTMLButtonElement>('button:enabled')];
    const index = all.indexOf(document.activeElement as HTMLButtonElement);
    const step = event.key === 'Tab' ? (event.shiftKey ? -1 : 1) :
      ({ ArrowLeft: -1, ArrowRight: 1, ArrowUp: -2, ArrowDown: 2 } as Record<string, number>)[event.key];
    if (!step || index < 0) return;
    event.preventDefault();
    all[(index + step + all.length) % all.length].focus({ preventScroll: true });
  });
  draw(bookmark.focus ? `[data-pick-dish="${CSS.escape(bookmark.focus)}"]` : '[aria-pressed="true"][data-pick-dish]');
  return { flip };
}
