import { findPathDetailed, isPathClear, pathLengthFrom, type NavGrid, type NavMask, type Vec2 } from '../../home/roomNav';
import type { PetKind } from '../../types';
import { PET_SPECIES_ACTIONS, PET_SPECIES_GAIT, type PetActionDef } from './petSpecies';

type CompanionMode = 'pause' | 'observe' | 'roam' | 'action' | 'catch_up' | 'wait_door' | 'controlled';
const ROAM_WEIGHTS = { cat: [38, 24], dog: [48, 14], duck: [46, 22], rabbit: [42, 20] } as const;
const GROUND_IDS = {
  cat: ['cat_stretch', 'cat_groom'],
  dog: ['dog_sniff', 'dog_wag'],
  duck: ['duck_shake', 'duck_flap'],
  rabbit: ['rabbit_nose', 'rabbit_ears'],
} as const;

export interface PetCompanionState {
  readonly mode: CompanionMode;
  readonly remainingMs: number;
  readonly beyondMs: number;
  readonly cooldownMs: number;
  readonly idleCount: number;
  readonly player: Vec2 | null;
  readonly heading: Vec2;
  readonly chaseOrigin?: Vec2;
  readonly target: Vec2 | null;
  readonly action: string | null;
  readonly afterRoam?: PetActionDef;
  readonly ageMs: number;
  readonly actionAt: Readonly<Record<string, number>>;
}

export interface CompanionInput {
  readonly species: PetKind;
  readonly player: Vec2;
  readonly pet: Vec2;
  readonly distance: number;
  readonly dtMs: number;
  readonly random: () => number;
  readonly arrived?: boolean;
  readonly forceFollow?: boolean;
  readonly controlled?: boolean;
  readonly sameRegion?: boolean;
  readonly waitingAt?: Vec2;
  readonly candidates: (points: readonly Vec2[], maxPath: number, kind: 'roam' | 'catch_up') => Vec2 | null;
}

export const createPetCompanion = (): PetCompanionState => ({
  mode: 'pause', remainingMs: 800, beyondMs: 0, cooldownMs: 0, idleCount: 0,
  player: null, heading: { x: 1, y: 0 }, target: null, action: null, ageMs: 0, actionAt: {},
});

export const companionDistance = (a: Vec2, b: Vec2): number => Math.hypot(a.x - b.x, a.y - b.y);

export interface CompanionRouteProbe {
  readonly grid?: NavGrid;
  readonly player?: Vec2;
  readonly extra: number;
  readonly retryMs: number;
}

export const createCompanionRouteProbe = (): CompanionRouteProbe => ({ extra: 0, retryMs: 0 });

/** Evaluate sight every frame, but bound complete path probes even if geometry changes repeatedly. */
export function companionRouteDistance(
  previous: CompanionRouteProbe,
  input: { pet: Vec2; player: Vec2; grid: NavGrid; dtMs: number; mask?: NavMask;
    segmentAllowed?: (from: Vec2, to: Vec2) => boolean; waiting?: boolean; refresh?: boolean },
): { distance: number; sameRegion: boolean; probe: CompanionRouteProbe } {
  const { pet, player, grid, mask, segmentAllowed } = input;
  const direct = companionDistance(pet, player);
  const retryMs = Math.max(0, previous.retryMs - input.dtMs);
  if (!input.waiting && (!segmentAllowed || segmentAllowed(pet, player)) && isPathClear(grid, pet, [player], mask)) {
    return { distance: direct, sameRegion: true, probe: { extra: 0, retryMs } };
  }
  let probe = previous.retryMs !== retryMs ? { ...previous, retryMs } : previous;
  if (!retryMs && !input.waiting &&
    (previous.grid !== grid || !previous.player || companionDistance(player, previous.player) > 24 || input.refresh)) {
    const route = findPathDetailed(grid, pet, player, { mask, segmentAllowed });
    const extra = route.status === 'path' || route.status === 'reached'
      ? Math.max(0, pathLengthFrom(pet, route.path) + companionDistance(route.dest, player) - direct)
      : 0;
    probe = { grid, player: { ...player }, extra, retryMs: 250 };
  }
  return { distance: direct + (probe.grid === grid ? probe.extra : 0), sameRegion: false, probe };
}

export function companionSpeed(species: PetKind, distance: number, targetDistance: number, chasing: boolean): number {
  const gait = PET_SPECIES_GAIT[species];
  if (!chasing) return gait.walk;
  const run = distance >= 220 ? Math.min(184, Math.max(150, gait.run * 1.25)) : gait.run;
  return gait.walk + (run - gait.walk) * Math.max(0, Math.min(1, targetDistance / 24));
}

function chooseGroundAction(input: CompanionInput, state: PetCompanionState): PetActionDef | null {
  const allowed: readonly string[] = GROUND_IDS[input.species];
  const choices = PET_SPECIES_ACTIONS[input.species].filter(action => allowed.includes(action.id)
    && (action.when !== 'player_near' || input.distance <= 150)
    && state.ageMs - (state.actionAt[action.id] ?? -Infinity) >= action.cooldownMs);
  let roll = input.random() * choices.reduce((sum, action) => sum + action.weight, 0);
  for (const action of choices) {
    roll -= action.weight;
    if (roll < 0) return action;
  }
  return null;
}

function followTarget(input: CompanionInput, heading: Vec2): Vec2 | null {
  const behind = { x: input.player.x - heading.x * 56, y: input.player.y - heading.y * 56 };
  const lateral = { x: -heading.y * 32, y: heading.x * 32 };
  const points = [
    { x: behind.x + lateral.x, y: behind.y + lateral.y },
    { x: behind.x - lateral.x, y: behind.y - lateral.y },
  ].sort((a, b) => companionDistance(a, input.pet) - companionDistance(b, input.pet));
  if (input.forceFollow) {
    const a = { x: input.player.x + lateral.x, y: input.player.y + lateral.y };
    const b = { x: input.player.x - lateral.x, y: input.player.y - lateral.y };
    return input.candidates([input.player, a, b, ...points, behind], Infinity, 'catch_up');
  }
  return input.candidates([...points, behind, input.player], Infinity, 'catch_up');
}

function roamTarget(input: CompanionInput): Vec2 | null {
  const initial = input.random() * Math.PI * 2;
  const points: Vec2[] = [];
  for (let index = 0; index < 8; index++) {
    const angle = initial + index * Math.PI / 4;
    const radius = 48 + input.random() * 68;
    const point = { x: input.player.x + Math.cos(angle) * radius, y: input.player.y + Math.sin(angle) * radius };
    if (companionDistance(point, input.pet) >= 24
      && (input.distance < 120 || companionDistance(point, input.player) < input.distance)) points.push(point);
  }
  return input.candidates(points, 144, 'roam');
}

/** The controller chooses a destination and animation. Each host owns the only physical movement step. */
export function stepCompanion(prev: PetCompanionState, input: CompanionInput): PetCompanionState {
  const dt = Math.max(0, input.dtMs);
  const moved = prev.player ? companionDistance(input.player, prev.player) : 0;
  const heading = prev.player && moved > 1e-4
    ? { x: (input.player.x - prev.player.x) / moved, y: (input.player.y - prev.player.y) / moved }
    : prev.heading;
  const state = {
    ...prev, heading, player: { ...input.player }, ageMs: prev.ageMs + dt,
    remainingMs: Math.max(0, prev.remainingMs - dt),
    cooldownMs: Math.max(0, prev.cooldownMs - dt),
    beyondMs: input.distance >= 168 ? prev.beyondMs + dt : 0,
  };
  if (input.controlled) return { ...state, mode: 'controlled', target: null, action: null, afterRoam: undefined, beyondMs: 0 };
  if (input.waitingAt) return { ...state, mode: 'wait_door', target: input.waitingAt, action: null, beyondMs: 0 };
  if (state.mode === 'catch_up' && input.distance <= 84 && input.sameRegion !== false && !input.forceFollow) {
    return { ...state, mode: 'pause', remainingMs: 800, cooldownMs: 1500, target: null, action: null };
  }
  if (prev.mode === 'wait_door' && (input.distance > 90 || input.forceFollow)) {
    const target = followTarget(input, heading);
    return { ...state, mode: 'catch_up', remainingMs: target ? 250 : 500, target, action: null,
      chaseOrigin: { ...input.player }, afterRoam: undefined };
  }
  if (input.forceFollow || state.mode === 'catch_up' || input.distance >= 220 || (state.beyondMs >= 350 && !state.cooldownMs)) {
    if (state.mode === 'catch_up' && (state.remainingMs > 0
      || (!input.arrived && state.target && state.chaseOrigin && companionDistance(input.player, state.chaseOrigin) <= 40))) return state;
    const target = followTarget(input, heading);
    return { ...state, mode: 'catch_up', remainingMs: target ? 250 : 500, target, action: null,
      chaseOrigin: { ...input.player }, afterRoam: undefined };

  }
  if (state.mode === 'roam' && input.arrived && state.afterRoam && state.remainingMs > 0) {
    return beginGroundAction(state, state.afterRoam, input.random);
  }
  if (prev.mode === 'controlled' || prev.mode === 'wait_door'
    || ((state.mode === 'roam' && input.arrived) || (state.mode === 'action' && !state.remainingMs))) {
    return { ...state, mode: 'pause', remainingMs: 800 + input.random() * 1200, target: null, action: null, afterRoam: undefined };
  }
  if (state.remainingMs > 0) return state;
  const [roam, observe] = ROAM_WEIGHTS[input.species];
  const roll = input.random() * 100;
  if (state.idleCount >= 2 || input.distance < 32 || roll < roam) {
    const target = roamTarget(input);
    if (target) return { ...state, mode: 'roam', remainingMs: 3500, idleCount: 0, target, action: null, afterRoam: undefined };
  }
  if (roll >= roam + observe) {
    const action = chooseGroundAction(input, state);
    if (action?.id === 'dog_sniff') {
      const target = roamTarget(input);
      if (target) return { ...state, mode: 'roam', remainingMs: 3500, idleCount: 0, target, action: null, afterRoam: action };
    } else if (action) return beginGroundAction(state, action, input.random);
  }
  return { ...state, mode: 'observe', remainingMs: 1200 + input.random() * 1800, idleCount: prev.idleCount + 1, target: null, action: null, afterRoam: undefined };
}

function beginGroundAction(state: PetCompanionState, action: PetActionDef, random: () => number): PetCompanionState {
  const duration = action.hold[0] + random() * (action.hold[1] - action.hold[0]);
  return {
    ...state, mode: 'action', remainingMs: duration, idleCount: state.idleCount + 1,
    target: null, action: action.id, actionAt: { ...state.actionAt, [action.id]: state.ageMs }, afterRoam: undefined,
  };
}
