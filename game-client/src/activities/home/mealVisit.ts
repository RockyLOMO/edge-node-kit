import { HOME_DISH_MAP, getEquippedBags, homeContainerStacks, type InventoryStack, type KitchenVisit } from '../../../../shared/inventory/inventory';
import { worldClock } from '../../core/scene/clock/worldClock';
import type { Vec2 } from '../../core/home/roomNav';
import { chairIsCurrent, chooseChair, seatedFacingToward } from '../../core/interaction/seats';
import type { EntityGeometryRegistry } from '../../core/scene/entityRegistry';
import { planAnchorWalk } from '../../core/scene/actor/npcRuntime';
import { HOME_DINING_SEATS } from '../../core/scene/navigation/worldAnchors';
import type { SceneNpcLayerOptions } from '../../ui/scene/actor/npcProjection';
import type { Game } from '../../game';
import { enterKitchen, hasPendingKitchen, leaveKitchen, submitKitchen } from '../../storage/kitchenGateway';
import { toast } from '../../ui/feedback';
import { parseHash } from '../../ui/router';
import type { SceneScope } from '../../ui/scope';
import { createServiceTimedEvents, watchVisibleDeadline, watchWallDeadline } from '../../ui/scene/service/serviceEvents';
import { RESIDENT_IDS, registerLeaseOwner, worldNpcs, type LeaseHandle, type LeaseStop, type VisitAvailability } from '../../ui/scene/actor/worldNpcs';
import { residentLocation } from '../../ui/scene/actor/residentStatus';

const OWNER = 'home-meal';
const MEAL_SECONDS = 30;
const FAREWELL_MS = 2400;
type DiningChair = typeof HOME_DINING_SEATS[number];
export interface MealRoom {
  registry(): EntityGeometryRegistry;
  hostPosition(): Vec2;
  hostChair(): string | undefined;
  onMoment(npcId: string, moment: 'eating' | 'farewell'): void;
}

export function diningStop(chair: DiningChair): LeaseStop {
  return { mapId: 'home', anchorId: chair.approachId, activity: 'sit', facing: chair.seat.facing,
    seat: chair.reservation, dwell: MEAL_SECONDS };
}

/** The real round trip and duty window apply separately to each chair's own approach. */
export function guestChair(room: MealRoom, npcId: string): { state: VisitAvailability; chair?: DiningChair } {
  let state: VisitAvailability = 'seat';
  const chair = chooseChair(HOME_DINING_SEATS, room.registry(), room.hostPosition(), 'host', candidate => {
    const result = worldNpcs.visitAvailability(npcId, diningStop(candidate), MEAL_SECONDS);
    if (result === 'ready' && candidate.owner === room.hostChair()) return false;
    if (result !== 'seat') state = result;
    return result === 'ready';
  });
  return { state, chair };
}
const BUSY_ACTIVITIES = new Set(['work', 'serve', 'stock', 'food_service', 'queue', 'clean']);
const guests = new WeakMap<Game, MealVisitHost>();

interface MealVisitHost {
  readonly room: MealRoom;
  invite(npcId: string): Promise<boolean>;
  cancel(npcId: string): Promise<boolean>;
  seatedVisit(): KitchenVisit | null;
  give(stackId: string): Promise<boolean>;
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
  if (!RESIDENT_IDS.includes(npcId) || worldNpcs.hasLease(npcId) || worldNpcs.presence(npcId)?.transit) return false;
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

type MealState = VisitAvailability | 'unknown' | 'empty' | 'coming' | 'seated' | 'served';
const MEAL_LABELS: Readonly<Record<MealState, readonly [string, string]>> = {
  ready: ['Free for a meal', '现在有空'],
  working: ['At work', '正在上班'],
  shift: ['Work starts soon', '快到上班时间了'],
  busy: ['Busy right now', '这会儿有事'],
  waiting: ['Waiting for the bus', '正在等公交'],
  riding: ['On the bus', '正在坐公交'],
  route: ['The path is blocked', '路上暂时走不通'],
  seat: ['The chair is taken', '餐椅有人坐了'],
  unknown: ['Say hello first', '先见面打个招呼吧'],
  empty: ['Put a meal on the table first', '先在餐桌上摆好饭菜吧'],
  coming: ['On my way', '正在赶来'],
  seated: ['At the table', '已经坐好啦'],
  served: ['Enjoying the meal', '正在用餐'],
};

export function mealInvitationStatus(game: Game, npcId: string): { state: MealState; en: string; zh: string } {
  const visit = visitOf(game);
  let state: MealState;
  if (visit) {
    state = visit.npcId !== npcId ? 'seat' : visit.status === 'invited' ? 'coming' : visit.status;
  } else {
    const host = guests.get(game);
    const availability = host ? guestChair(host.room, npcId).state : 'busy';
    state = availability !== 'ready' ? availability :
      (game.save?.npcs.friendship[npcId] ?? 0) <= 0 ? 'unknown' :
      !tableMealStacks(game).some(isHumanHomeMeal) ? 'empty' : 'ready';
  }
  const [en, zh] = MEAL_LABELS[state];
  const area = state === 'coming' ? residentLocation(npcId) : null;
  return area?.en ? { state, en: `${en} · ${area.en}`, zh: `${zh} · ${area.zh}` } : { state, en, zh };
}

export function cancelMealInvitation(game: Game, npcId: string): Promise<boolean> {
  return guests.get(game)?.cancel(npcId) ?? Promise.resolve(false);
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
  return guests.get(game)?.give(stackId) ?? false;
}

/** Home calls tick after its existing NPC layer has advanced. The host never simulates a second resident. */
export function bindMealVisits(game: Game, scope: SceneScope, room: MealRoom) {
  registerLeaseOwner({
    id: OWNER,
    labelEn: 'Home meal',
    labelZh: '小屋用餐',
    staff: null,
    customer: { kind: 'residents', includeNeighbours: true },
    normalCommute: true,
    participantPolicyId: OWNER,
  });
  const generation = game.sessionGeneration;
  let handle: LeaseHandle | null = null;
  let chair: DiningChair | undefined;
  let chairRegistry: EntityGeometryRegistry | undefined;
  let chairRevision = -1;
  let farewell = false;
  let pending = false;
  let attempted = '';
  let visibleMs = 0;
  let mealEndsAt: number | null = null;
  let servedKey: string | null = null;
  let timedExit: 'cancel' | 'leave' | null = null;
  let enteredForInvitation = false;
  let finalized = false;
  const active = () => scope.active && game.sessionGeneration === generation;

  const chairReady = () => {
    if (!chair || room.hostChair() === chair.owner) return false;
    const registry = room.registry();
    const revision = registry.geometryRevision('home');
    if (registry === chairRegistry && revision === chairRevision) return true;
    if (!chairIsCurrent(registry, chair) || !planAnchorWalk('home', 'home_entry_meal', chair.approachId)
      || !planAnchorWalk('home', chair.approachId, 'home_entry_meal')) return false;
    chairRegistry = registry;
    chairRevision = revision;
    return true;
  };

  const leaveWorldSeat = () => {
    const previous = handle;
    handle = null;
    chair = undefined;
    chairRegistry = undefined;
    servedKey = null;
    mealEndsAt = null;
    farewell = false;
    if (!previous || worldNpcs.leaseHandle(previous.npcId)?.serial !== previous.serial) return;
    // A cancelled commute resumes at its current foot position. A seated guest rises and walks
    // out via the same paired portal before continuing the current schedule.
    worldNpcs.endLease(previous.npcId, previous);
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
      .finally(releasePending);
  };

  // A leave during enter / invite / arrive keeps a single teardown pending until the receipt.
  // A replacement host or session must retain its own kitchen access.
  async function finalize(): Promise<void> {
    if (scope.active || pending || finalized || guests.has(game) || game.sessionGeneration !== generation) return;
    finalized = true;
    const visit = visitOf(game);
    if (visit) await endVisit(visit.status === 'served' ? 'leave' : 'cancel');
    if (enteredForInvitation && !guests.has(game) && game.sessionGeneration === generation) {
      await leaveKitchen(game, 'home');
    }
  }

  function releasePending(): void {
    pending = false;
    if (!scope.active) void finalize();
  }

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
    room,
    async invite(npcId) {
      if (!active() || pending || parseHash().parts[0] !== 'home' || !RESIDENT_IDS.includes(npcId) ||
          mealInvitationStatus(game, npcId).state !== 'ready') return maybeLater();

      pending = true;
      let result: Awaited<ReturnType<typeof submitKitchen>>;
      try {
        enteredForInvitation = true;
        const access = await enterKitchen(game, 'home');
        if (!active()) return false;
        if (!access.ok || mealInvitationStatus(game, npcId).state !== 'ready') return maybeLater();
        result = await submitKitchen(game, { kind: 'kitchen_visit', op: 'invite', npcId });
      } finally {
        pending = false;
        if (!scope.active) await finalize();
      }
      const visit = visitOf(game);
      if (!active()) return false;
      if (!result.ok || visit?.npcId !== npcId || visit.status !== 'invited') return maybeLater();
      // The player, furniture, next shift or a different lease could change while awaiting the receipt.
      chair = guestChair(room, npcId).chair;
      if (!chair || !chairReady()) {
        void endVisit('cancel');
        return maybeLater();
      }
      const participant = worldNpcs.requestParticipant({
        venueId: OWNER,
        taskId: visit.id,
        candidates: [npcId],
        kind: 'resident_customer',
        roleId: 'meal_guest',
        eligiblePolicyId: OWNER,
        stops: [diningStop(chair)],
        final: 'stay',
      });
      if (!participant.ok) {
        void endVisit('cancel');
        return maybeLater();
      }
      handle = participant.handle;
      return true;
    },
    async cancel(npcId) {
      const visit = visitOf(game);
      if (!active() || pending || visit?.npcId !== npcId || visit.status !== 'invited') return false;
      await endVisit('cancel');
      return !visitOf(game);
    },
    seatedVisit() {
      const visit = visitOf(game);
      return active() && !pending && handle && visit?.status === 'seated' && visit.id === handle.taskId &&
        visit.npcId === handle.npcId && chairReady() &&
        worldNpcs.leaseSeated(handle.npcId, 'home', handle) ? visit : null;
    },
    async give(stackId) {
      const guest = host.seatedVisit();
      if (pending || hasPendingKitchen(game) || !guest ||
          !tableMealStacks(game).some(stack => stack.stackId === stackId && isHumanHomeMeal(stack))) return false;
      pending = true;
      try {
        const result = await submitKitchen(game, { kind: 'kitchen_gift', npcId: guest.npcId, visitId: guest.id, stackId });
        if (active() && !result.ok) toast(`${result.messageEn} · ${result.messageZh}`, 'info');
        return result.ok;
      } finally {
        releasePending();
      }
    },
  };
  guests.set(game, host);
  scope.own(() => {
    if (guests.get(game) !== host) return;
    guests.delete(game);
    leaveWorldSeat();
    void finalize();
  });

  const tick = (visibleDtMs: number) => {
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
    if (!handle || handle.taskId !== visit.id || visit.npcId !== handle.npcId || !chairReady()
        || worldNpcs.leaseHandle(visit.npcId)?.serial !== handle.serial
        || (visit.status !== 'invited' && !worldNpcs.leaseSeated(visit.npcId, 'home', handle))) {
      void endVisit(visit.status === 'served' ? 'leave' : 'cancel');
      return;
    }
    if (visit.status === 'served') {
      if (servedKey !== visit.id) {
        servedKey = visit.id;
        mealEndsAt = visibleMs + MEAL_SECONDS * 1000;
        room.onMoment(visit.npcId, 'eating');
      } else if (!farewell && mealEndsAt !== null && mealEndsAt - visibleMs <= FAREWELL_MS) {
        farewell = true;
        room.onMoment(visit.npcId, 'farewell');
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
        .finally(releasePending);
    }
  };

  const seatContact: NonNullable<SceneNpcLayerOptions['seatContact']> = (seat, id) => {
    if (!chair || handle?.npcId !== id || seat.benchId !== chair.instanceId || seat.seat !== chair.reservation.seat) return;
    const facing = seatedFacingToward(chair.seat, room.hostPosition());
    if (mealEndsAt === null) return { kind: 'chair', facing };
    const elapsed = MEAL_SECONDS * 1000 - (mealEndsAt - visibleMs);
    // A bite is visible only after the authoritative gift receipt. Timing follows the home scene.
    const gesture = farewell ? 'wave' : elapsed % 4400 < 1600 ? 'taste' : 'scoop';
    return { kind: 'chair', facing, gesture };
  };
  return {
    tick, seatContact,
    reserved: (owner: string) => !!handle && chair?.owner === owner,
    seatTaken: (benchId: string, seat: number) => HOME_DINING_SEATS.some(c =>
      c.owner === room.hostChair() && c.instanceId === benchId && c.reservation.seat === seat),
    attrsFor: (id: string): Readonly<Record<string, string>> => handle?.npcId === id && chair ? {
      'data-meal-chair': chair.owner,
      'data-meal-visit': farewell ? 'farewell' : servedKey ? 'eating' : visitOf(game)?.status ?? 'leaving',
    } : {},
  };
}

