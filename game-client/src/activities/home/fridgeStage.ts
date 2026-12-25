import type { Game } from '../../game';
import { resolveKitchenSources } from '../../../../shared/kitchen/kitchen';
import { kitchenSteps } from '../../../../shared/kitchen/kitchenRecipes';
import { KITCHEN_TRAY_MAX_SLOTS, formatSkuQuantityEn, getEquippedBags, hasBothHandsFree, physicalOfSave, type InventoryStack, type KitchenMode } from '../../core/inventory/inventory';
import { HOME_DISHES, SUPERMARKET_ITEMS } from '../../core/inventory/shopCatalog';
import { roomOf } from '../../core/rules';
import { renderHudBagsIconSVG } from '../../renderers/inventory/bagArt';
import { renderIconSVG } from '../../renderers/icons';
import { renderHomeFridgeInnerSVG } from '../../renderers/home/roomScene';
import { renderDishSVG } from '../../renderers/kitchen/foodStages';
import { renderKitchenSku, renderShelfSku } from '../../renderers/kitchen/rawSku';
import {
  STORAGE_ROWS, storageCabinet, storageDoor, storageGlass, storagePage, storageRoom, storageShelf,
  storageSvg, storageTray, type StorageSource as Source,
} from '../../renderers/kitchen/storage';
import { bilingual } from '../../ui/education/bilingual';
import { h, mount, svgNode, svgPoint, withKeptFocus } from '../../ui/dom';
import { candyBtn, motionOn } from '../../ui/feedback';
import { computeDesignViewport } from '../../ui/interaction/designViewport';
import { createFirstPersonHands } from '../../ui/interaction/firstPersonHands';
import { bindWorkbenchPointer, nearestWorkbenchTarget, type WorkbenchPoint } from '../../ui/interaction/workbenchPointer';
import { openRecipeBook, type RecipeBookmark } from '../../ui/kitchen/recipeBook';
import { createWorkbenchMotion, preloadWorkbenchMotion } from '../../ui/motion/workbenchMotion';
import { ORIENTATION_PAUSE_EVENT } from '../../ui/platform/orientationGuard';
import type { SceneRuntime } from '../../ui/scene/sceneRuntime';
import type { SceneScope } from '../../ui/scope';
import { homeRecipeChoices } from '../kitchen/recipeShoppingView';
import '../../styles/kitchen/kitchen66-fridge.css';

type Destination = 'table' | 'fridge' | 'bag';

export interface StoredFridgeFood {
  readonly sku: string;
  readonly stackId: string;
  readonly quantity: number;
}

export interface FridgeStageOptions {
  readonly game: Game;
  readonly scope: SceneScope;
  readonly parent: HTMLElement;
  readonly runtime: Pick<SceneRuntime, 'onTick' | 'onCommit'>;
  readonly atStove: boolean;
  readonly intent: { recipeKey: string | null; mode: KitchenMode };
  readonly leftHanded: boolean;
  readonly onHandChange: (left: boolean) => void;
  readonly busy: () => boolean;
  readonly pending: () => boolean;
  readonly message: () => string;
  readonly take: (stackId: string, mode: KitchenMode, recipeKey: string | null) => Promise<void>;
  readonly putBack: (stackIds: string[]) => Promise<void>;
  readonly carry: () => Promise<void>;
  readonly setDown: () => Promise<void>;
  readonly cook: (recipeKey: string) => Promise<void>;
  readonly deliver: (dest: Destination) => Promise<void>;
  readonly organize: (source: 'fridge' | 'pantry_cabinet') => void;
  readonly storeCarried: () => Promise<readonly StoredFridgeFood[]>;
  readonly goToFridge: () => void;
  readonly leave: () => void;
  readonly retry: () => Promise<void>;
}

const skuIndex = new Map(SUPERMARKET_ITEMS.map((item, index) => [item.id, { item, index }]));
const labels = {
  fridge: ['Fridge', '冰箱'],
  pantry_cabinet: ['Pantry', '食品柜'],
  carried: ['Bags & hands', '随身包和手'],
} as const;
const RECEIPT_FOOD_LIMIT = 6;

function centerOf(box: DOMRectReadOnly) {
  return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
}

function shelfOf(stack: InventoryStack, source: Source): number {
  if (source === 'carried') return stack.location.kind === 'hand' ? 0 : 1;
  const sku = skuIndex.get(stack.sku)?.item;
  if (source === 'pantry_cabinet') {
    if (stack.itemKind === 'treat') return 2;
    if (stack.itemKind !== 'pantry') return 3;
    return sku?.zone === 'grocery' ? 0 : 1;
  }
  if (['milk', 'yogurt', 'cheese'].includes(stack.sku)) return 0;
  if (stack.itemKind === 'treat' || stack.sku === 'egg') return 1;
  if (sku?.zone === 'meat' || sku?.zone === 'seafood') return 2;
  if (sku?.zone === 'produce') return 3;
  return sku?.isDrink ? 4 : 1;
}

export function mountFridgeStage(options: FridgeStageOptions): { refresh(): void } {
  const { game, scope, parent, atStove, intent } = options;
  const generation = game.sessionGeneration;
  const lang = game.s.settings.languageMode;
  const label = (en: string, zh: string) => bilingual(en, zh, lang);
  const root = h('section', { class: 'fridge66', 'data-home-kitchen': 'true', 'data-kitchen-view': atStove ? 'cook' : 'fridge' });
  const body = h('div', { class: 'fridge66-content' });
  const overlay = svgNode(storageSvg(''), { class: 'fridge66-gesture' });
  const receiving = h('div', { class: 'fridge66-receiving', 'aria-hidden': 'true' });
  const hand = createFirstPersonHands(overlay, game.s.profile, game.content);
  hand.release();
  const heldFood = document.createElementNS('http://www.w3.org/2000/svg', 'g');
  heldFood.dataset.kitchenHeld = 'true';
  overlay.insertBefore(heldFood, hand.frontLayer);
  root.append(svgNode(storageRoom(roomOf(game.s, 'home').ambience.time === 'night', atStove), { class: 'storage-room' }), body, overlay, receiving);
  parent.append(root);
  const resize = () => {
    const viewport = computeDesignViewport(parent.clientWidth, parent.clientHeight);
    root.style.transform = `translate(${viewport.offsetX}px, ${viewport.offsetY}px) scale(${viewport.scale})`;
  };
  const observer = new ResizeObserver(resize);
  observer.observe(parent);
  scope.own(() => observer.disconnect());
  resize();

  const bookmark: RecipeBookmark = { page: 0, filter: 'all' };
  let book: ReturnType<typeof openRecipeBook> | undefined;
  let clock = 0;
  let closingAt: number | undefined;
  let dragPosition: WorkbenchPoint | undefined;
  let left = options.leftHanded;
  let source: Source = 'fridge';
  let selectedStackId: string | null = null;
  let receiptEffectEpoch = 0;
  let selectedOutput: Destination = 'table';
  let drawerOpen = true;
  let notice: HTMLElement | null = null;
  let dragged: HTMLButtonElement | undefined;
  let captured: HTMLButtonElement | undefined;
  let deferredRefresh = false;
  let lastView: readonly unknown[] = [];
  const pages = new Map<number, number>();
  const motion = createWorkbenchMotion(root, scope, () => clock);
  const valid = () => scope.active && game.hasProfile && generation === game.sessionGeneration;
  const active = () => valid() && !options.busy() && !options.pending() && closingAt === undefined;
  const art = (sku: string, shelf = false, quantity = 1, chilled = false) =>
    svgNode(storageSvg(shelf ? renderShelfSku(sku, quantity, chilled) : renderKitchenSku(sku), '-48 -48 96 96'));
  const drawArt = (stack: InventoryStack, shelf = false) => stack.itemKind === 'treat'
    ? svgNode(renderDishSVG(stack.sku, stack.dishLook?.look))
    : art(stack.sku, shelf, stack.quantity, source === 'fridge' && shelfOf(stack, source) === 2);
  const run = (action: () => Promise<void>, taken?: string) => {
    if (!valid() || options.busy()) return;
    const rev = physicalOfSave(game.s).revision;
    notice = null;
    const pending = action();
    refresh();
    void pending.then(() => {
      if (!valid()) return;
      refresh();
      if (taken && physicalOfSave(game.s).revision !== rev) {
        const food = root.querySelector(`[data-tray-stack][data-sku="${CSS.escape(taken)}"] svg`);
        if (food) motion.transition(food);
      }
    }, () => { if (valid()) refresh(); });
  };
  const pickRecipe = () => {
    if (!active() || book || pointer.active || physicalOfSave(game.s).kitchenV1?.session) return;
    const trigger = document.activeElement instanceof HTMLElement && root.contains(document.activeElement)
      ? document.activeElement : root.querySelector<HTMLElement>('[data-kitchen-recipe]');
    body.inert = true;
    book = openRecipeBook({
      parent: root, label, choices: homeRecipeChoices(game),
      selected: root.dataset.recipe || null, bookmark, turnPage: motion.turnPage,
      pick: key => {
        intent.recipeKey = key;
        if (intent.mode === 'create') intent.mode = 'guide';
        selectedStackId = null;
        notice = null;
      },
      close: () => {
        book = undefined;
        body.inert = false;
        const top = trigger?.matches('[data-kitchen-book]');
        refresh();
        root.querySelector<HTMLElement>(top ? '[data-kitchen-book]' : '[data-kitchen-recipe]')?.focus({ preventScroll: true });
      },
    });
  };
  const turnShelf = (row: number, direction: number) => {
    const panel = root.querySelector<HTMLElement>(`[data-fridge-shelf="${row}"]`);
    const next = (pages.get(row) ?? 0) + direction;
    if (!panel || next < 0 || next > Number(panel.dataset.lastPage)) return;
    pages.set(row, next);
    selectedStackId = null;
    refresh();
    const items = root.querySelector(`[data-fridge-shelf="${row}"] .fridge66-shelf-items`);
    if (items) motion.turnPage(items);
  };
  const take = (id: string) => {
    if (!active()) return;
    const sku = physicalOfSave(game.s).stacks.find(stack => stack.stackId === id)?.sku;
    const mode = root.dataset.mode as KitchenMode;
    const key = root.dataset.recipe || null;
    if (!sku || (!key && mode !== 'create')) return;
    selectedStackId = null;
    run(() => options.take(id, mode, key), sku);
  };
  const leave = () => {
    if (closingAt !== undefined || options.busy()) return;
    const door = body.querySelector('.storage-door');
    if (!door || !motionOn() || atStove || source !== 'fridge' || !root.dataset.k66Gsap) {
      options.leave();
      return;
    }
    motion.openStorage(door, false);
    closingAt = clock + 240;
    body.inert = true;
  };
  async function storeFromBags(): Promise<void> {
    if (!active()) return;
    const bag = root.querySelector('[data-kitchen-source="carried"]');
    if (!bag) return;
    const epoch = receiptEffectEpoch;
    const origin = centerOf(bag.getBoundingClientRect());
    const oldTiles = new Map<string, { x: number; y: number }>();
    for (const tile of root.querySelectorAll<HTMLElement>('[data-kitchen-source-view="carried"] [data-source-stack]')) {
      const stackId = tile.dataset.sourceStack;
      const box = tile.getBoundingClientRect();
      if (stackId && box.width && box.height) oldTiles.set(stackId, centerOf(box));
    }
    const result = options.storeCarried();
    refresh();
    const items = await result;
    if (!scope.active || game.sessionGeneration !== generation) return;
    if (items.length > 0) {
      source = 'fridge';
      drawerOpen = true;
      pages.clear();
      selectedStackId = null;
    }
    refresh();
    if (!items.length || epoch !== receiptEffectEpoch || document.hidden || !motionOn()) return;
    const cabinet = root.querySelector<HTMLElement>('[data-kitchen-source-view="fridge"]');
    if (!cabinet) return;
    const cabinetRect = cabinet.getBoundingClientRect();
    const hostRect = root.getBoundingClientRect();
    if (!hostRect.width || !hostRect.height || !cabinetRect.width || !cabinetRect.height) return;
    const scaleX = root.clientWidth / hostRect.width;
    const scaleY = root.clientHeight / hostRect.height;
    const user = game.s.profile.characterId;
    const inventory = physicalOfSave(game.s);
    receiving.replaceChildren();
    items.slice(0, RECEIPT_FOOD_LIMIT).forEach((item, index) => {
      const stack = inventory.stacks.find(stack => stack.sku === item.sku && stack.ownerId === user
        && stack.location.kind === 'home_container' && stack.location.containerId === 'fridge');
      if (!stack) return;
      const row = shelfOf(stack, 'fridge');
      const shelf = root.querySelector<HTMLElement>(`[data-fridge-shelf="${row}"]`);
      const visibleTile = shelf?.querySelector<HTMLElement>(`[data-sku="${CSS.escape(item.sku)}"]`);
      const receptacle = visibleTile ?? shelf ?? cabinet;
      const box = receptacle.getBoundingClientRect();
      const boundingRect = shelf?.getBoundingClientRect() ?? cabinetRect;
      const toX = Math.max(boundingRect.left + 28, Math.min(boundingRect.right - 28, box.left + box.width / 2));
      const toY = Math.max(boundingRect.top + 28, Math.min(boundingRect.bottom - 28, box.top + box.height / 2));
      const from = oldTiles.get(item.stackId) ?? { x: origin.x + 6 * index, y: origin.y };
      const food = h('div', { class: 'fridge66-flying-food', 'data-kitchen-stored-sku': item.sku },
        art(item.sku),
        item.quantity > 1 ? h('span', { class: 'fridge66-qty' }, `×${item.quantity}`) : null,
      );
      food.style.left = `${(toX - hostRect.left) * scaleX - 26}px`;
      food.style.top = `${(toY - hostRect.top) * scaleY - 26}px`;
      receiving.append(food);
      if (!motion.receiveFood(food, (from.x - toX) * scaleX, (from.y - toY) * scaleY, index * 32)) food.remove();
    });
  }

  function refresh(): void {
    if (!valid() || closingAt !== undefined) return;
    if (pointer.active || book) { deferredRefresh = true; return; }
    deferredRefresh = false;
    // Store subscriptions include unrelated clock and profile events. Keep the active
    // shelf and gesture controls mounted until the kitchen projection changes.
    const view = [game.s.inventory.physical?.revision, game.s.inventory.physical?.selectedRecipeKey, options.busy(), options.pending(), options.message(),
      intent.recipeKey, intent.mode, source, selectedStackId, selectedOutput, drawerOpen, left, notice,
      ...STORAGE_ROWS[source].map((_, row) => pages.get(row) ?? 0), pages.get(4) ?? 0];
    if (view.length === lastView.length && view.every((part, index) => part === lastView[index])) return;
    lastView = view;
    const phys = physicalOfSave(game.s);
    const session = phys.kitchenV1?.session;
    const choices = homeRecipeChoices(game, phys);
    const mode = session?.mode ?? intent.mode;
    const recipeKey = session ? session.recipeKey : mode === 'create' ? null
      : choices.find(({ item }) => item.key === intent.recipeKey)?.item.key
        ?? choices.find(({ item }) => item.key === phys.selectedRecipeKey)?.item.key ?? null;
    root.dataset.mode = mode;
    root.dataset.recipe = recipeKey ?? '';
    const dish = HOME_DISHES.find(item => item.key === recipeKey);
    const characterId = game.s.profile.characterId;
    const bags = getEquippedBags(phys).filter(bag => bag.ownerId === characterId);
    const equipped = new Set(bags.map(bag => bag.instanceId));
    const list = resolveKitchenSources(phys, characterId, recipeKey);
    const eligibleStacks = phys.stacks.filter(stack => stack.ownerId === characterId && stack.quantity > 0);
    const displayed = eligibleStacks.filter(stack => {
      if (stack.itemKind !== 'pantry' && stack.itemKind !== 'treat') return false;
      const location = stack.location;
      if (source !== 'carried') return location.kind === 'home_container' && location.containerId === source;
      if (location.kind === 'bag') return equipped.has(location.bagId);
      if (location.kind !== 'hand' || phys.hands.twoHandTool) return false;
      const held = phys.hands[location.slot];
      return held?.kind === 'stack' && held.stackId === stack.stackId;
    }).sort((a, b) => (skuIndex.get(a.sku)?.index ?? 100) - (skuIndex.get(b.sku)?.index ?? 100) || a.stackId.localeCompare(b.stackId));
    const onTray = session?.lines.flatMap(line => eligibleStacks.find(stack => stack.stackId === line.stackId) ?? []) ?? [];
    const ingredientCandidates = new Set(list?.lines.flatMap(line => line.tray < line.need
      ? line.candidates.filter(candidate => candidate.origin !== 'T').map(candidate => candidate.stackId) : []) ?? []);
    const canTake = (stack: InventoryStack) => stack.itemKind === 'pantry'
      && (!session || (session.phase === 'collect' && session.anchor === 'fridge'))
      && (mode === 'create' && !dish || ingredientCandidates.has(stack.stackId));
    const selected = displayed.find(stack => stack.stackId === selectedStackId && canTake(stack));
    const prepared = Boolean(list?.trayMatches);
    const output = session?.outputId ? eligibleStacks.find(stack => stack.stackId === session.outputId) : undefined;
    const canStore = source === 'carried' && displayed.some(stack => stack.itemKind === 'pantry' && stack.location.kind === 'bag');
    const tile = (stack: InventoryStack) => {
      const item = skuIndex.get(stack.sku)?.item ?? HOME_DISHES.find(entry => entry.id === stack.sku);
      const usable = canTake(stack);
      const name = item ? `${item.en} · ${item.zh}` : stack.sku;
      return h('button', {
        type: 'button', class: 'fridge66-tile', disabled: !active(),
        'data-source-stack': stack.stackId, 'data-sku': stack.sku, 'data-can-take': String(usable),
        'aria-label': `${name} ×${stack.quantity}`, 'aria-pressed': String(selected === stack),
        onclick: () => {
          if (item) game.speakEn(item.en);
          if (!recipeKey && mode !== 'create') { pickRecipe(); return; }
          selectedStackId = usable && selected !== stack ? stack.stackId : null;
          notice = usable ? null : label('Choose an ingredient from the recipe.', '选食谱里需要的食材。');
          refresh();
        },
      }, drawArt(stack, true), h('span', { class: 'fridge66-qty' }, `×${stack.quantity}`));
    };
    const shelf = (row: number, en: string, zh: string) => {
      const { x, y, width, height, capacity } = storageShelf(source, row);
      const stacks = displayed.filter(stack => shelfOf(stack, source) === row);
      const page = storagePage(stacks.length, pages.get(row) ?? 0, capacity);
      pages.set(row, page.current);
      const drawer = source === 'fridge' && row === 3;
      const rack = row === 4;
      const visible = !drawer || drawerOpen;
      const pageControl = (direction: number) => candyBtn(direction < 0 ? '‹' : '›', 'cream', () => turnShelf(row, direction), {
        'aria-label': direction < 0 ? 'Previous shelf page 上一页' : 'Next shelf page 下一页',
        class: direction < 0 ? 'shelf-prev' : 'shelf-next', disabled: !active() || (direction < 0 ? !page.current : page.current >= page.last),
      });
      return h('section', { class: 'fridge66-shelf', 'data-fridge-shelf': row, 'data-last-page': page.last,
        'aria-label': `${en} · ${zh}`,
        style: { left: `${x - (rack ? 776 : 0)}px`, top: `${y - (rack ? 108 : 0)}px`, width: `${width}px`, height: `${height}px` },
      },
      visible ? h('div', { class: 'fridge66-shelf-items' }, stacks.slice(page.start, page.end).map(tile)) : null,
      drawer ? svgNode(storageGlass(drawerOpen), { class: 'fridge66-glass' }) : null,
      rack ? h('div', { class: 'fridge66-rail', 'aria-hidden': 'true' }) : null,
      visible && page.last > 0 ? [pageControl(-1), pageControl(1)] : null,
      drawer ? h('button', { type: 'button', class: 'fridge66-drawer-toggle', 'aria-expanded': String(drawerOpen),
        disabled: !active(), 'aria-label': 'Vegetable drawer 蔬菜抽屉', onclick: () => {
          drawerOpen = !drawerOpen; selectedStackId = null; refresh();
        },
      }, h('span', null, drawerOpen ? '⌃' : '⌄')) : null);
    };

    // Put each paid portion in the corresponding silhouette. Free tap water has no stack or slot.
    const waiting = [...onTray];
    const slots: { sku: string; stack?: InventoryStack }[] = [];
    if (!output) {
      for (const line of list?.lines ?? []) {
        for (let i = 0; i < line.need; i++) {
          const index = waiting.findIndex(stack => stack.sku === line.sku);
          slots.push({ sku: line.sku, stack: index < 0 ? undefined : waiting.splice(index, 1)[0] });
        }
      }
      for (const stack of waiting) slots.push({ sku: stack.sku, stack });
      if (mode === 'create' && !recipeKey && slots.length < KITCHEN_TRAY_MAX_SLOTS) slots.push({ sku: selected?.sku ?? 'any' });
    }
    const tray = h('section', { class: 'fridge66-tray', 'data-kitchen-tray': 'true', 'aria-label': 'Prep tray 备菜托盘' },
      svgNode(storageTray(), { class: 'tray-body' }),
      output ? h('div', { class: 'fridge66-plated', 'data-tray-output': output.stackId }, drawArt(output), dish ? label(dish.en, dish.zh) : null)
        : h('div', { class: 'fridge66-tray-items' }, slots.map(({ sku, stack }) => {
          const item = skuIndex.get(sku)?.item;
          const target = selected && (sku === 'any' || selected.sku === sku);
          if (stack) return h('button', {
            type: 'button', class: 'tray-portion', 'data-tray-stack': stack.stackId, 'data-sku': stack.sku, disabled: !active(),
            'aria-label': `Put back ${item?.en} · 放回${item?.zh}`, onclick: () => run(() => options.putBack([stack.stackId])),
          }, drawArt(stack), h('small', null, label('Put back', '放回')));
          return h('button', {
            type: 'button', class: 'tray-slot', 'data-tray-slot': sku, 'data-put-on-tray': target ? 'true' : undefined,
            'aria-label': `Put on tray ${item?.en ?? ''} · 放进托盘${item?.zh ?? ''}`,
            disabled: !active() || !target, onclick: () => { if (selected) take(selected.stackId); },
          }, sku === 'any' ? '+' : art(sku), target ? h('b', null, '↓') : null);
        })));
    const preview = dish ?? (mode !== 'create' ? choices[0]?.item : undefined);
    const modes = !session ? h('div', { class: 'fridge66-modes', role: 'group', 'aria-label': 'Mode 模式' },
      ...([['guide', 'Guide', '跟着做'], ['solo', 'Independent', '自己做'], ['create', 'Create', '自由创作']] as const).map(([id, en, zh]) =>
        h('button', { type: 'button', 'aria-pressed': String(mode === id), disabled: !active(), 'data-kitchen-mode': id,
          onclick: () => {
            intent.mode = id;
            if (id === 'create') intent.recipeKey = null;
            selectedStackId = null;
            notice = null;
            refresh();
          },
        }, label(en, zh)))) : null;
    const detail = h('aside', { class: 'storage-door' },
      svgNode(storageDoor(source === 'fridge' && !atStove), { class: 'door-frame' }),
      h('section', { class: 'fridge66-phone' },
        h('button', { type: 'button', 'data-kitchen-recipe': 'true', disabled: !active() || Boolean(session), onclick: pickRecipe },
          preview ? svgNode(renderDishSVG(preview.id)) : null,
          h('strong', null, dish ? label(dish.en, dish.zh) : label('Pick a dish', '选一道菜'))),
        list ? h('ul', { class: 'fridge66-checklist' }, list.lines.map(row => {
          const ready = row.tray === row.need;
          const place = row.fridge ? labels.fridge : row.pantry_cabinet ? labels.pantry_cabinet : labels.carried;
          return h('li', { 'data-ingredient': row.sku, 'data-ready': String(ready) },
            art(row.sku), label(row.en, row.zh),
            h('strong', null, ready ? '✓' : row.missing ? label(`Need ${row.missing}`, `缺 ${row.missing} 份`) : label(place[0], place[1])));
        })) : h('p', null, mode === 'create'
          ? label('Choose ingredients for a new dish.', '拿食材，试试新的搭配。')
          : label('Open the book and choose a dish.', '打开绘本，选一道菜。')),
        list?.waterLine ? h('span', { class: 'water-source', 'aria-label': 'Tap water 自来水' },
          svgNode(storageSvg('<path d="M9 10H33V20H38Q44 20 44 30H33L30 25H8Z" fill="#83b6ba" stroke="#516b75" stroke-width="2"/><path d="M17 5H28M22 5V11" stroke="#516b75" stroke-width="4"/><path d="M39 31Q29 45 39 45Q49 45 39 31" fill="#4ca7ea"/>', '0 0 48 48'))) : null,
      ),
      source === 'fridge' && !atStove ? shelf(4, 'Drinks', '饮品') : null,
    );
    const next = list?.lines.find(row => row.tray < row.need);
    const instruction = dish && next && kitchenSteps(dish.id).find(step => step.action === 'take' && step.introduces === next.sku);
    const hint = atStove && session?.anchor === 'fridge' ? label('Your tray is at the fridge.', '托盘在冰箱旁。')
      : selected ? label('Tap the tray to put it down.', '点托盘放下这份食材。')
      : output ? label('Where should it go?', '这盘菜放在哪里？')
      : atStove ? label('Kitchen counter', '厨房操作台')
      : instruction ? label(instruction.en, instruction.zh)
      : next ? label(`Take ${formatSkuQuantityEn(next.sku, 1)}.`, `拿一份${next.zh}。`)
      : prepared ? label('Your tray is ready!', '备菜托盘准备好了！')
      : label('Get ingredients', '准备食材');
    const header = h('header', { class: 'fridge66-header' },
      h('button', { type: 'button', class: 'fridge66-back', 'aria-label': 'Back 返回', onclick: leave, 'data-kitchen-back': 'true', disabled: options.busy() }, '←'),
      h('button', { type: 'button', class: 'fridge66-book', 'aria-label': 'Recipe book 食谱', 'data-kitchen-book': 'true',
        disabled: Boolean(session) || !active(), onclick: pickRecipe },
        preview ? svgNode(renderDishSVG(preview.id)) : label('Book', '食谱')),
      h('p', { role: 'status' }, !atStove && instruction && !selected && !notice && !options.message()
        ? h('button', { type: 'button', class: 'storage-repeat', 'aria-label': 'Listen 听一听', onclick: () => game.speakPrompt(instruction.en) },
          svgNode(renderIconSVG('sound', 34))) : null, notice || (selected ? hint : options.message() || hint)),
      options.pending() ? candyBtn(label('Check result', '核对结果'), 'gold', () => run(options.retry), { disabled: options.busy() })
        : modes ?? h('strong', { class: 'prep-count' }, output ? label('Ready!', '完成！') : label(`${onTray.length} on tray`, `托盘里有 ${onTray.length} 份`)),
    );
    const free = hasBothHandsFree(phys);
    const action = output ? h('div', { class: 'fridge66-output' },
      ...([['table', 'Serve', '端上桌'], ['fridge', 'Chill', '存冰箱'], ['bag', 'Pack', '装便当']] as const).map(([dest, en, zh]) =>
        candyBtn(label(en, zh), selectedOutput === dest ? 'mint' : 'cream', () => { selectedOutput = dest; refresh(); },
          { 'aria-pressed': String(selectedOutput === dest), disabled: !active() })),
      candyBtn(label('Carry dish', '端起成品'), 'pink', () => run(() => options.deliver(selectedOutput)), { disabled: !active() }))
      : atStove ? (session && session.anchor !== 'fridge' && (prepared || mode === 'create')
        ? candyBtn(label('Start cooking', '开始动手做'), 'mint', () => run(() => options.cook(recipeKey ?? '')), { disabled: !active() })
        : candyBtn(label('Get ingredients', '去取料'), 'cream', options.goToFridge, { disabled: !active() }))
      : session?.anchor === 'hands' ? candyBtn(label('Set down tray', '放下托盘'), 'mint', () => run(options.setDown), { disabled: !active() })
      : session?.anchor === 'counter' ? label('Continue at the stove.', '在灶台继续。')
      : candyBtn(!free && session ? label('Free your hands', '先腾出双手') : label('Carry tray', '端起托盘'), 'mint', () => run(options.carry), {
        'data-carry-kitchen-tray': 'true', disabled: !free || !session || (!prepared && mode !== 'create') || !active(),
      });
    const sourceArt = (id: Source) => id === 'fridge'
      ? svgNode(storageSvg(renderHomeFridgeInnerSVG(0), '-42 -112 84 118'))
      : id === 'carried' ? svgNode(renderHudBagsIconSVG(bags.length)) : art('flour');
    const sources = atStove ? null : h('div', { class: 'fridge66-sources' },
      (Object.keys(labels) as Source[]).map(id => candyBtn([sourceArt(id), label(labels[id][0], labels[id][1])], id === source ? 'pink' : 'cream', () => {
        source = id;
        selectedStackId = null;
        notice = null;
        pages.clear();
        refresh();
        if (id === 'fridge') motion.openStorage(body.querySelector('.storage-door')!, true);
      }, { disabled: !active(), 'aria-pressed': String(source === id), 'data-kitchen-source': id })),
      candyBtn([svgNode(renderIconSVG('sparkle', 24)), label('Organize', '整理')], 'cream', () => options.organize(source === 'pantry_cabinet' ? source : 'fridge'), {
        disabled: !active(),
        ...(source === 'pantry_cabinet' ? { 'data-open-pantry-transfer': 'true' } : { 'data-open-fridge-transfer': 'true' }),
      }),
    );
    const controls = h('div', { class: 'fridge66-actions' }, action,
      output && !atStove && session?.anchor === 'hands'
        ? candyBtn(label('Set down serving tray', '放下出餐托盘'), 'cream', () => run(options.setDown), { disabled: !active() }) : null,
      onTray.length ? candyBtn(label('Put everything back', '全部放回'), 'cream',
        () => run(() => options.putBack(onTray.map(stack => stack.stackId))), { disabled: !active() }) : null);
    const handed = candyBtn(left ? label('Left hand', '左手') : label('Right hand', '右手'), 'cream', () => {
      left = !left; options.onHandChange(left); refresh();
    }, { class: 'fridge66-handed', disabled: !active(), 'aria-pressed': String(left), 'data-kitchen-handedness': left ? 'left' : 'right' });
    const cabinet = atStove ? null : h('div', { class: 'fridge66-shelves', 'data-kitchen-source-view': source },
      svgNode(storageCabinet(source, bags), { class: 'cabinet-frame' }),
      STORAGE_ROWS[source].map(([en, zh], row) => shelf(row, en, zh)),
      !displayed.length ? h('p', { class: 'storage-empty' }, label('Nothing here yet.', '这里还没有食材。')) : null,
      canStore ? candyBtn(label('Store groceries', '一键收进冰箱'), 'mint', () => void storeFromBags(), {
        disabled: !active(), class: 'fridge66-store', 'data-kitchen-store-carried': 'true',
      }) : null);
    withKeptFocus(() => mount(body, header, cabinet, detail, handed, sources, tray, controls));
  }
  const poseGrip = (point: WorkbenchPoint) => {
    hand.pose({ ...point, pose: 'pinch' }, undefined, left);
    heldFood.setAttribute('transform', `translate(${point.x} ${point.y})`);
  };
  const clearGrip = () => {
    dragPosition = undefined;
    heldFood.replaceChildren();
    hand.release();
    root.dataset.grab = 'false';
    if (dragged) {
      dragged.classList.remove('is-held');
      dragged.querySelector('.reserved-portion')?.remove();
    }
    dragged = undefined;
    root.querySelector('.slot-lit')?.classList.remove('slot-lit');
  };
  const pointer = bindWorkbenchPointer(overlay, scope, {
    inputRoot: root,
    clock: () => clock,
    enabled: active,
    resolveSource: target => {
      const button = target?.closest<HTMLButtonElement>('button');
      if (button?.disabled) return;
      captured = button ?? undefined;
      if (target?.closest('.recipe-book-grid')) return 'pages';
      if (button?.matches('.fridge66-drawer-toggle')) return 'drawer';
      if (button?.dataset.sourceStack || button?.dataset.trayStack) return 'food';
      // Own tap-only controls too. A browser may suppress the next compatibility
      // click after a captured swipe, even when the new tap hits another control.
      if (button) return 'control';
      const shelf = target?.closest<HTMLElement>('[data-fridge-shelf]');
      return shelf ? `shelf:${shelf.dataset.fridgeShelf}` : undefined;
    },
    allowLongPress: kind => kind === 'food',
    onLongPress: () => {
      const sku = captured?.dataset.sku;
      const name = sku && (skuIndex.get(sku)?.item ?? HOME_DISHES.find(item => item.id === sku));
      if (name) game.speakEn(name.en);
    },
    onSample: sample => {
      const { phase, point, origin, source: kind } = sample;
      if (phase === 'down' || phase === 'hold') return;
      const dx = point.x - origin.x, dy = point.y - origin.y;
      const button = captured;
      if (phase === 'move') {
        if (kind !== 'food' || !button || button.dataset.canTake === 'false') return;
        if (!dragged) {
          const id = button.dataset.sourceStack ?? button.dataset.trayStack;
          const stack = physicalOfSave(game.s).stacks.find(item => item.stackId === id);
          if (!stack) return;
          dragged = button;
          dragged.classList.add('is-held');
          const chilled = source === 'fridge' && shelfOf(stack, source) === 2;
          if (button.dataset.sourceStack && (stack.quantity > 1 || stack.sku === 'egg' || chilled)) {
            const reserved = art(stack.sku, true, stack.quantity - 1, chilled);
            reserved.classList.add('reserved-portion');
            dragged.append(reserved);
          }
          const slot = root.querySelector(`[data-tray-slot="${CSS.escape(stack.sku)}"], [data-tray-slot="any"]`);
          slot?.classList.add('slot-lit');
          heldFood.innerHTML = `${renderKitchenSku(stack.sku)}<circle data-k67-held-anchor="" r="1" fill="transparent" cx="0" cy="0"/>`;
          motion.bindGrip(heldFood.firstElementChild!);
          // 首次抓取时让手与食材同时出现，后续移动仍合并到世界帧。
          poseGrip(point);
          root.dataset.grab = 'true';
          return;
        }
        dragPosition = point;
        return;
      }
      captured = undefined;
      const wasHeld = dragged;
      clearGrip();
      if (phase === 'tap') button?.click();
      if (phase === 'up') {
        if (kind === 'drawer' && Math.abs(dy) >= 48) {
          drawerOpen = dy > 0;
          selectedStackId = null;
          refresh();
        } else if (kind === 'food' && wasHeld) {
          const { sourceStack, trayStack, sku } = wasHeld.dataset;
          const targets = sourceStack
            ? root.querySelectorAll<HTMLElement>(`[data-tray-slot="${CSS.escape(sku!)}"], [data-tray-slot="any"]`)
            : root.querySelectorAll<HTMLElement>('[data-fridge-shelf], [data-kitchen-source]');
          const target = nearestWorkbenchTarget(point, [...targets].map((node, i) => {
            const box = node.getBoundingClientRect();
            const center = centerOf(box);
            return { ...svgPoint(overlay, center.x, center.y), id: String(i), width: node.offsetWidth, height: node.offsetHeight };
          }));
          if (target && sourceStack) take(sourceStack);
          else if (target && trayStack) run(() => options.putBack([trayStack]));
          else motion.returnFood(wasHeld, dx, dy);
        } else if (Math.abs(dx) >= 56 && Math.abs(dx) >= Math.abs(dy) * 1.5) {
          const direction = dx < 0 ? 1 : -1;
          if (kind === 'pages') book?.flip(direction);
          else if (kind.startsWith('shelf:')) turnShelf(Number(kind.slice(6)), direction);
        }
      }
      if (deferredRefresh && !book) refresh();
    },
  });
  scope.listen(root, 'keydown', event => {
    if (book) return;
    if (event.key === 'Escape' && (pointer.active || selectedStackId)) {
      event.preventDefault(); event.stopPropagation();
      pointer.cancel(); selectedStackId = null; refresh(); return;
    }
    const offset = ({ ArrowLeft: -1, ArrowRight: 1, ArrowUp: -1, ArrowDown: 1 } as Record<string, number>)[event.key];
    if (!offset || pointer.active) return;
    const controls = [...body.querySelectorAll<HTMLButtonElement>('button:enabled')];
    const i = controls.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0) return;
    event.preventDefault();
    controls[(i + offset + controls.length) % controls.length].focus({ preventScroll: true });
  });
  scope.own(options.runtime.onTick(dt => {
    clock += dt;
    pointer.tick();
    if (closingAt !== undefined && clock >= closingAt) options.leave();
  }));
  scope.own(options.runtime.onCommit(() => {
    if (dragPosition) {
      const point = dragPosition;
      dragPosition = undefined;
      poseGrip(point);
    }
    motion.seek();
  }));
  const interrupt = () => {
    receiptEffectEpoch += 1;
    pointer.cancel();
    motion.stop();
    if (closingAt !== undefined) options.leave();
  };
  scope.listen(window, ORIENTATION_PAUSE_EVENT, interrupt);
  scope.listen(window, 'blur', interrupt);
  scope.listen(document, 'visibilitychange', () => { if (document.hidden) interrupt(); });
  scope.own(() => { pointer.cancel(); hand.dispose(); root.remove(); });
  refresh();
  if (!atStove) void preloadWorkbenchMotion().then(() => {
    if (!valid() || book || source !== 'fridge' || pointer.active || closingAt !== undefined) return;
    const door = body.querySelector('.storage-door');
    if (door) motion.openStorage(door, true);
  });
  root.querySelector<HTMLButtonElement>('button[data-kitchen-back]')?.focus({ preventScroll: true });
  return { refresh };
}
