import { HOME_DISH_MAP, getEquippedBags, homeContainerStacks, type InventoryStack, type KitchenVisit } from '../../../../shared/inventory/inventory';
import { worldClock } from '../../core/scene/clock/worldClock';
import type { Game } from '../../game';
import { enterKitchen, hasPendingKitchen, leaveKitchen, submitKitchen } from '../../storage/kitchenGateway';
import { toast } from '../../ui/feedback';
import { parseHash } from '../../ui/router';
import type { SceneScope } from '../../ui/scope';
import { createServiceTimedEvents, watchVisibleDeadline, watchWallDeadline } from '../../ui/scene/service/serviceEvents';
import { RESIDENT_IDS, registerLeaseOwner, worldNpcs, type LeaseHandle } from '../../ui/scene/actor/worldNpcs';
import { STAR_PHONE_CONTACTS } from '../phone/starPhone';

const OWNER = 'home-meal';
const TABLE_ANCHOR = 'home_table_meal';
const SEAT = { benchId: TABLE_ANCHOR, seat: 2, fallback: TABLE_ANCHOR } as const;
const BUSY_ACTIVITIES = new Set(['work', 'serve', 'stock', 'food_service', 'queue', 'clean']);
const guests = new WeakMap<Game, MealVisitHost>();

interface MealVisitHost {
  invite(npcId: string): Promise<boolean>;
  seatedVisit(): KitchenVisit | null;
}

/** The physical table also accepts ready-to-eat groceries. Never show bag or fridge contents. */
export function tableFoodStacks(game: Game): readonly InventoryStack[] {
  const save = game.save;
  const physical = save?.inventory.physical;
  if (!save || !physical) return [];
  return homeContainerStacks(physical, 'dining_table').filter((stack) =>
    (stack.itemKind === 'treat' || stack.itemKind === 'pantry') &&
    stack.ownerId === save.profile.characterId && stack.quantity > 0);
}

export function tableMealStacks(game: Game): readonly InventoryStack[] {
  return tableFoodStacks(game).filter(stack => stack.itemKind === 'treat');
}

export function isHumanHomeMeal(stack: InventoryStack): boolean {
  const dish = stack.itemKind === 'treat' ? HOME_DISH_MAP.get(stack.sku) : undefined;
  return Boolean(dish && dish.category !== 'pet' && stack.quantity > 0);
}

export function carriedHumanMeals(game: Game): readonly InventoryStack[] {
  const save = game.save;
  const inventory = save?.inventory.physical;
  if (!save || !inventory) return [];
  const owner = save.profile.characterId;
  const bagIds = new Set(getEquippedBags(inventory).filter((bag) => bag.ownerId === owner).map((bag) => bag.instanceId));
  return inventory.stacks.filter((stack) => {
    if (stack.ownerId !== owner || !isHumanHomeMeal(stack)) return false;
    const place = stack.location;
    if (place.kind === 'bag') return bagIds.has(place.bagId);
    if (place.kind !== 'hand') return false;
    const hand = inventory.hands[place.slot];
    return hand?.kind === 'stack' && hand.stackId === stack.stackId;
  });
}

export function residentAcceptsMeal(npcId: string, mapId?: string): boolean {
  if (!RESIDENT_IDS.includes(npcId) || worldNpcs.hasLease(npcId)) return false;
  const placement = worldNpcs.placement(npcId);
  return Boolean(placement?.mapId && (!mapId || placement.mapId === mapId) &&
    placement.kind !== 'offstage' && placement.kind !== 'fade' &&
    (!placement.activity || !BUSY_ACTIVITIES.has(placement.activity)));
}

export async function giftCarriedMeal(game: Game, stackId: string, npcId: string): Promise<boolean> {
  const mapId = parseHash().parts[0] ?? '';
  if (!residentAcceptsMeal(npcId, mapId) || !carriedHumanMeals(game).some((stack) => stack.stackId === stackId)) return maybeLater();
  const result = await submitKitchen(game, { kind: 'kitchen_gift', npcId, stackId });
  if (!result.ok) toast(`${result.messageEn} · ${result.messageZh}`, 'info');
  return result.ok;
}

function visitOf(game: Game): KitchenVisit | null {
  return game.save?.inventory.physical?.kitchenV1?.visit ?? null;
}

function maybeLater(): false {
  toast('Maybe later · 现在不方便', 'info');
  return false;
}

export function inviteMeal(game: Game, npcId: string): Promise<boolean> {
  return guests.get(game)?.invite(npcId) ?? Promise.resolve(maybeLater());
}

export function seatedMealGuest(game: Game): KitchenVisit | null {
  return guests.get(game)?.seatedVisit() ?? null;
}

export async function giftTableMeal(game: Game, stackId: string): Promise<boolean> {
  const guest = seatedMealGuest(game);
  if (!guest || !tableMealStacks(game).some((stack) => stack.stackId === stackId && isHumanHomeMeal(stack))) return false;
  const result = await submitKitchen(game, { kind: 'kitchen_gift', npcId: guest.npcId, visitId: guest.id, stackId });
  if (!result.ok) toast(`${result.messageEn} · ${result.messageZh}`, 'info');
  return result.ok;
}

/** Home calls tick after its existing NPC layer has advanced. The host never simulates a second resident. */
export function bindMealVisits(game: Game, scope: SceneScope): (visibleDtMs: number) => void {
  registerLeaseOwner({
    id: OWNER,
    labelEn: 'Home meal',
    labelZh: '小屋用餐',
    staff: null,
    customer: { kind: 'residents' },
    participantPolicyId: OWNER,
  });
  const generation = game.sessionGeneration;
  let handle: LeaseHandle | null = null;
  let pending = false;
  let attempted = '';
  let visibleMs = 0;
  let mealEndsAt: number | null = null;
  let servedKey: string | null = null;
  let timedExit: 'cancel' | 'leave' | null = null;
  let enteredForInvitation = false;
  const active = () => scope.active && game.sessionGeneration === generation;

  const leaveWorldSeat = () => {
    const previous = handle;
    handle = null;
    if (!previous || worldNpcs.leaseHandle(previous.npcId)?.serial !== previous.serial) return;
    const departure = worldNpcs.extendLease(previous.npcId, {
      owner: OWNER,
      handle: previous,
      stops: [{ mapId: 'town', anchorId: 'door_home', activity: 'leave' }],
      final: 'leave',
    });
    if (!departure.ok) worldNpcs.endLease(previous.npcId, previous);
  };

  const endVisit = (op: 'cancel' | 'leave'): Promise<unknown> | undefined => {
    const visit = visitOf(game);
    if (!visit || pending || hasPendingKitchen(game) || attempted === `${visit.id}:${op}`) return;
    attempted = `${visit.id}:${op}`;
    pending = true;
    leaveWorldSeat();
    return submitKitchen(game, { kind: 'kitchen_visit', op, npcId: visit.npcId, visitId: visit.id })
      .then((result) => {
        if (active() && !result.ok) toast(`${result.messageEn} · ${result.messageZh}`, 'info');
      })
      .finally(() => { pending = false; });
  };

  const timed = createServiceTimedEvents(scope, {
    nowWallMs: () => worldClock.realNow(),
    nowWorldMs: () => worldClock.now(),
    nowVisibleMs: () => visibleMs,
  });
  scope.own(watchWallDeadline(timed, 'home:meal:invite', () => {
    const visit = visitOf(game);
    return visit?.status === 'invited' ? visit.expiresAt : null;
  }, () => { timedExit = 'cancel'; leaveWorldSeat(); }));
  scope.own(watchVisibleDeadline(timed, 'home:meal:served', () => mealEndsAt, () => {
    timedExit = 'leave';
    leaveWorldSeat();
  }));

  const host: MealVisitHost = {
    async invite(npcId) {
      const known = (game.save?.npcs.friendship[npcId] ?? 0) > 0;
      if (!active() || pending || parseHash().parts[0] !== 'home' || visitOf(game) || !known ||
        !STAR_PHONE_CONTACTS.some((contact) => contact.npcId === npcId) || !RESIDENT_IDS.includes(npcId) ||
        !tableMealStacks(game).some(isHumanHomeMeal)) return maybeLater();
      if (!residentAcceptsMeal(npcId)) return maybeLater();

      pending = true;
      let result: Awaited<ReturnType<typeof submitKitchen>>;
      try {
        enteredForInvitation = true;
        const access = await enterKitchen(game, 'home');
        if (!active()) return false;
        if (!access.ok) return maybeLater();
        result = await submitKitchen(game, { kind: 'kitchen_visit', op: 'invite', npcId });
      } finally {
        pending = false;
      }
      const visit = visitOf(game);
      if (!active()) return false;
      if (!result.ok || visit?.npcId !== npcId || visit.status !== 'invited') return maybeLater();
      const participant = worldNpcs.requestParticipant({
        venueId: OWNER,
        taskId: visit.id,
        candidates: [npcId],
        kind: 'resident_customer',
        roleId: 'meal_guest',
        eligiblePolicyId: OWNER,
        stops: [{ mapId: 'home', anchorId: TABLE_ANCHOR, activity: 'sit', facing: 'left', seat: SEAT }],
        final: 'stay',
      });
      if (!participant.ok) {
        void endVisit('cancel');
        return maybeLater();
      }
      handle = participant.handle;
      return true;
    },
    seatedVisit() {
      const visit = visitOf(game);
      return active() && handle && visit?.status === 'seated' && visit.id === handle.taskId &&
        worldNpcs.leaseSeated(handle.npcId, 'home', handle) ? visit : null;
    },
  };
  guests.set(game, host);
  scope.own(() => {
    if (guests.get(game) !== host) return;
    guests.delete(game);
    const visit = visitOf(game);
    if (game.sessionGeneration === generation) {
      const last = visit ? endVisit(visit.status === 'served' ? 'leave' : 'cancel') : undefined;
      if (enteredForInvitation) void Promise.resolve(last).finally(() => {
        if (!guests.has(game) && game.sessionGeneration === generation) return leaveKitchen(game, 'home');
      });
    }
    leaveWorldSeat();
  });

  return (visibleDtMs) => {
    if (!active()) return;
    visibleMs += Math.max(0, visibleDtMs);
    timed.tick();
    if (pending || hasPendingKitchen(game)) return;
    if (timedExit) {
      void endVisit(timedExit);
      timedExit = null;
      return;
    }
    const visit = visitOf(game);
    if (!visit) {
      if (handle) leaveWorldSeat();
      servedKey = null;
      mealEndsAt = null;
      return;
    }
    if (!handle || handle.taskId !== visit.id || worldNpcs.leaseHandle(visit.npcId)?.serial !== handle.serial) {
      void endVisit(visit.status === 'served' ? 'leave' : 'cancel');
      return;
    }
    if (visit.status === 'served') {
      if (servedKey !== visit.id) {
        servedKey = visit.id;
        mealEndsAt = visibleMs + 30_000;
      }
      return;
    }
    if (visit.status === 'invited' && worldNpcs.leaseSeated(visit.npcId, 'home', handle) && attempted !== `${visit.id}:arrive`) {
      attempted = `${visit.id}:arrive`;
      pending = true;
      void submitKitchen(game, { kind: 'kitchen_visit', op: 'arrive', npcId: visit.npcId, visitId: visit.id })
        .then((result) => {
          if (!result.ok && active()) {
            toast(`${result.messageEn} · ${result.messageZh}`, 'info');
            if (!hasPendingKitchen(game)) timedExit = 'cancel';
          }
        })
        .finally(() => { pending = false; });
    }
  };
}

