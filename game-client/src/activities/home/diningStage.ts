import { HOME_DISH_MAP, bagStacks, displayNameOfItem, getEquippedBags, type InventoryStack } from '../../../../shared/inventory/inventory';
import type { Game } from '../../game';
import type { PetKind } from '../../core/types';
import { renderServedFoodSVG } from '../../renderers/inventory/servedFood';
import { economyGateway } from '../../storage/economyGateway';
import { hasPendingKitchen, retryKitchen } from '../../storage/kitchenGateway';
import { bilingual } from '../../ui/education/bilingual';
import { h, mount, svgNode } from '../../ui/dom';
import { candyBtn, motionOn, openModal, toast, type ModalHandle } from '../../ui/feedback';
import { createWorkbenchMotion } from '../../ui/motion/workbenchMotion';
import { SceneScope } from '../../ui/scope';
import { giftTableMeal, isHumanHomeMeal, seatedMealGuest, tableFoodStacks } from './mealVisit';
import './diningStage.css';

const PAGE_SIZE = 3;
const BITE_DURATION_MS = 300;
const PLACE_SETTING = '🍽️';

type TickSubscription = (tick: (dtMs: number) => void) => () => void;
type MealAction = 'eat' | 'feed' | 'gift';

export interface DiningStageOptions {
  readonly sitAtTable: (onSeated: () => void) => boolean | void;
  readonly bringPet?: (onReady: () => void) => void;
  readonly onPetFed?: () => void;
  readonly onTick?: TickSubscription;
}

interface MealPresentation {
  readonly stack: InventoryStack;
  readonly at: number;
}

interface MealStageOptions {
  readonly mapId: string;
  readonly readStacks: () => readonly InventoryStack[];
  readonly dining?: DiningStageOptions;
  readonly canContinue?: () => boolean;
  readonly onTick?: TickSubscription;
  readonly onClose?: () => void;
  readonly initiallySeatedAt?: string;
  readonly petIsReady?: boolean;
}

export function picnicMeals(game: Game, bagId: string): readonly InventoryStack[] {
  const save = game.save;
  const inventory = save?.inventory.physical;
  if (!save || !inventory || !getEquippedBags(inventory).some((bag) => bag.instanceId === bagId && bag.ownerId === save.profile.characterId)) return [];
  return bagStacks(inventory, bagId).filter((stack) =>
    stack.itemKind === 'treat' && stack.ownerId === save.profile.characterId &&
    stack.quantity > 0 && HOME_DISH_MAP.get(stack.sku)?.category !== 'pet');
}

export function petCanEatMeal(stack: InventoryStack, species: PetKind): boolean {
  return Boolean(stack.itemKind === 'treat' && HOME_DISH_MAP.get(stack.sku)?.petSpecies?.includes(species));
}

export async function consumeMeal(game: Game, stackId: string, currentMapId: string, feedPet: boolean): Promise<boolean> {
  const result = await economyGateway.submit(game, { kind: 'consume_item', stackId, currentMapId, feedPet });
  if (!result.ok) toast(`${result.messageEn} · ${result.messageZh}`, 'info');
  return result.ok;
}

function plateArt(game: Game, stack: InventoryStack, bite: number): HTMLElement {
  return h('span', { class: 'meal-plate-food', 'data-meal-bite': String(bite) },
    svgNode(renderServedFoodSVG(game.content, stack, 128, bite), { 'aria-hidden': 'true' }));
}

function openMealStage(game: Game, hostScope: SceneScope, opts: MealStageOptions): ModalHandle {
  const scope = new SceneScope();
  const root = h('section', { class: 'meal-stage', 'data-home-kitchen': 'true', 'data-kitchen-view': opts.dining ? 'dining' : 'picnic' });
  const generation = game.sessionGeneration;
  const label = (en: string, zh: string) => bilingual(en, zh, game.s.settings.languageMode);
  const title = opts.dining ? ['Dining Table', '温馨餐桌'] : ['Picnic', '野餐'];
  let handle: ModalHandle;
  let visibleMs = 0;
  let busy = false;
  let bite = 0;
  let presentation: MealPresentation | null = null;
  let platePage = 0;
  let selectedId = opts.initiallySeatedAt;
  let seatedId = opts.initiallySeatedAt;
  const active = () => scope.active && game.sessionGeneration === generation;
  const motion = createWorkbenchMotion(root, scope, () => visibleMs);

  const finishAction = async (stack: InventoryStack, action: MealAction) => {
    if (!active() || !opts.readStacks().some((item) => item.stackId === stack.stackId) || opts.canContinue?.() === false) {
      busy = false;
      if (active()) render();
      return;
    }
    try {
      const success = action === 'gift'
        ? await giftTableMeal(game, stack.stackId)
        : await consumeMeal(game, stack.stackId, opts.mapId, action === 'feed');
      if (!active()) return;
      if (!success) {
        busy = false;
        render();
        return;
      }
      game.audio.pop();
      // The guest eats in the room. Show that actual person as soon as the gift is confirmed.
      if (action === 'gift') {
        handle.close();
        return;
      }
      game.speakAction('Yummy!');
      if (action === 'feed') opts.dining?.onPetFed?.();
      if (opts.onTick && motionOn()) {
        bite = 0;
        presentation = { stack, at: visibleMs };
        render();
        animateSelectedPlate();
      } else {
        busy = false;
        selectedId = undefined;
        render();
      }
    } catch {
      if (active()) {
        busy = false;
        render();
        toast('Food could not be served · 这份餐还不能享用', 'info');
      }
    }
  };

  const requestAction = (stack: InventoryStack, action: MealAction) => {
    if (!active() || busy) return;
    if (opts.dining && seatedId !== stack.stackId) return;
    busy = true;
    render();
    if (action === 'feed' && opts.dining?.bringPet) {
      const bringPet = opts.dining.bringPet;
      handle.close();
      bringPet(() => {
        if (!hostScope.active || game.sessionGeneration !== generation) return;
        openMealStage(game, hostScope, { ...opts, initiallySeatedAt: stack.stackId, petIsReady: true });
      });
      return;
    }
    void finishAction(stack, action);
  };

  function animateSelectedPlate(): void {
    const dish = root.querySelector('.meal-place.is-selected .meal-plate-food');
    if (dish) motion.serve(dish);
  }

  const selectPlate = (stackId: string) => {
    if (busy) return;
    if (!opts.dining || seatedId === stackId) {
      selectedId = stackId;
      render();
      return;
    }
    handle.close();
    const started = opts.dining.sitAtTable(() => {
      if (hostScope.active && game.sessionGeneration === generation) openMealStage(game, hostScope, {
        ...opts, initiallySeatedAt: stackId, petIsReady: false,
      });
    });
    if (started === false) toast('There is no open seat here · 这个座位现在到不了', 'info');
  };

  function render(): void {
    const stacks = opts.readStacks();
    const items = presentation && !stacks.some((stack) => stack.stackId === presentation?.stack.stackId)
      ? [...stacks, presentation.stack] : stacks;
    const pages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
    const displayId = presentation?.stack.stackId ?? selectedId;
    if (presentation) platePage = Math.floor(Math.max(0, items.findIndex((it) => it.stackId === presentation?.stack.stackId)) / PAGE_SIZE);
    platePage = Math.min(platePage, pages - 1);
    const visible = items.slice(platePage * PAGE_SIZE, (platePage + 1) * PAGE_SIZE);
    const selected = items.find((stack) => stack.stackId === displayId);
    const mayEat = Boolean(selected && HOME_DISH_MAP.get(selected.sku)?.category !== 'pet');
    const petType = game.s.pet.kind;
    const mayFeed = Boolean(selected && opts.dining && petCanEatMeal(selected, petType));
    const invite = opts.dining ? seatedMealGuest(game) : null;
    const mayGift = Boolean(selected && invite && isHumanHomeMeal(selected));
    const selectedReady = selected && (!opts.dining || seatedId === selected.stackId);
    const checkPending = Boolean(opts.dining && hasPendingKitchen(game));
    mount(root,
      h('div', { class: 'meal-tabletop' },
        h('div', { class: 'meal-table-runner', 'aria-hidden': 'true' }),
        ...Array.from({ length: PAGE_SIZE }, (_, i) => {
          const stack = visible[i];
          if (!stack) return h('div', { class: 'meal-place is-empty', 'aria-hidden': 'true' },
            h('span', { class: 'meal-place-empty' }, PLACE_SETTING));
          const meta = displayNameOfItem(stack.itemKind, stack.sku);
          const current = displayId === stack.stackId;
          return h('button', {
            type: 'button',
            class: `meal-place${current ? ' is-selected' : ''}`,
            'aria-pressed': current,
            'data-meal-plate': stack.stackId,
            disabled: busy,
            onclick: () => selectPlate(stack.stackId),
          },
          h('span', { class: 'meal-placemat', 'aria-hidden': 'true' }),
          h('span', { class: 'meal-place-dish' }, plateArt(game, stack, current ? bite : 0)),
          h('span', { class: 'meal-place-title' }, label(meta.en, meta.zh), stack.quantity > 1 ? h('small', null, `×${stack.quantity}`) : null));
        }),
      ),
      h('div', { class: 'meal-controls' },
        pages > 1 ? h('nav', { class: 'meal-pager', 'aria-label': 'Plates · 餐盘' },
          candyBtn('‹', 'cream', () => { platePage = Math.max(0, platePage - 1); render(); }, { 'aria-label': 'Previous plates · 上一页', disabled: busy || platePage === 0 }),
          h('span', null, `${platePage + 1} / ${pages}`),
          candyBtn('›', 'cream', () => { platePage = Math.min(pages - 1, platePage + 1); render(); }, { 'aria-label': 'Next plates · 下一页', disabled: busy || platePage >= pages - 1 }),
        ) : null,
        !items.length ? h('p', { role: 'status' }, opts.dining
          ? label('Bring food to the table first.', '先把做好的菜端到桌上。')
          : label('The picnic bag is empty.', '这个包里没有便当。')) : null,
        selectedReady && mayEat ? candyBtn(label('Eat', '吃一份'), 'pink', () => requestAction(selected!, 'eat'), { disabled: busy, 'data-meal-action': 'eat' }) : null,
        selectedReady && mayFeed ? candyBtn(label('Feed pet', '喂一份'), 'mint', () => requestAction(selected!, 'feed'), { disabled: busy, 'data-meal-action': 'feed' }) : null,
        selectedReady && mayGift ? candyBtn(label('Offer a plate', '给客人一份'), 'cream', () => requestAction(selected!, 'gift'), { disabled: busy || checkPending, 'data-meal-action': 'gift' }) : null,
        checkPending ? candyBtn(label('Check result', '核对结果'), 'cream', () => {
          if (busy) return;
          busy = true;
          render();
          void retryKitchen(game).then((result) => {
            if (active() && !result.ok) toast(`${result.messageEn} · ${result.messageZh}`, 'info');
          }).finally(() => {
            busy = false;
            if (active()) render();
          });
        }, { disabled: busy }) : null,
      ),
    );
  }

  handle = openModal({
    title: title.join(' · '),
    titleContent: label(title[0], title[1]),
    kind: 'activity',
    className: 'modal-meal-stage',
    content: root,
    onClose: () => {
      detach();
      scope.dispose();
      opts.onClose?.();
    },
  });
  const detach = hostScope.own(() => handle.close());
  scope.own(game.subscribe(() => { if (active() && !busy) render(); }));
  if (opts.onTick) scope.own(opts.onTick((dtMs) => {
    visibleMs += dtMs;
    motion.seek();
    if (!presentation) return;
    const step = Math.floor((visibleMs - presentation.at) / BITE_DURATION_MS);
    if (step <= bite) return;
    if (step >= 3) {
      presentation = null;
      busy = false;
      selectedId = undefined;
      bite = 0;
    } else {
      bite = step;
    }
    render();
    animateSelectedPlate();
  }));
  render();
  if (opts.petIsReady) {
    const stack = opts.readStacks().find((item) => item.stackId === selectedId && petCanEatMeal(item, game.s.pet.kind));
    if (stack) {
      busy = true;
      render();
      void finishAction(stack, 'feed');
    }
  }
  return handle;
}

export function openDiningStage(game: Game, scope: SceneScope, options: DiningStageOptions): ModalHandle {
  return openMealStage(game, scope, {
    dining: options,
    mapId: 'home',
    readStacks: () => tableFoodStacks(game),
    onTick: options.onTick,
  });
}

export function openPicnicStage(game: Game, scope: SceneScope, options: {
  readonly bagId: string;
  readonly canContinue: () => boolean;
  readonly onTick?: TickSubscription;
  readonly onClose: () => void;
}): ModalHandle {
  return openMealStage(game, scope, {
    readStacks: () => picnicMeals(game, options.bagId),
    mapId: 'town',
    canContinue: options.canContinue,
    onTick: options.onTick,
    onClose: options.onClose,
  });
}

