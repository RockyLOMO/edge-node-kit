/**
 * 54 号 T16：35 项宠物专属行为动态视觉场景（26 室内 + 9 户外，直接读取 PET_ALL_ACTIONS，禁止增删数量）。
 *
 * 每个行为均建立可追踪合同（behaviorId -> species -> trigger -> facility -> startPose -> phases -> realContact -> exitCondition -> callers），
 * 并通过同一 PetLabAdapter（Node）与 LabPetPageAdapter（Chromium 实验室）驱动真实 AnimalSolver / AnimalRig 输出。
 */
import type { PetKind } from '../../../src/core/types';
import { PET_ALL_ACTIONS, type PetActionDef } from '../../../src/core/scene/actor/petSpecies';
import { PET_ADAPTER_ID, petViewOf } from '../adapters/pet.js';
import type { ScenarioDef } from '../core/registry.js';
import { VISUAL_REVIEW_ASSERTION_ID, type CaseDef } from '../core/types.js';
import {
  PET_FRAMES_PER_CASE,
  PET_MAX_DELTA_DEG,
  PET_MAX_SEAM_DEG,
  PET_PHASES,
  PET_PRODUCTION_DEPENDENCIES,
  petAngleKeys,
  petBones,
  petConnections,
  petRigTable,
} from './doc57Pets.js';

export const DOC54_PET_ACTIONS_SCENARIO_ID = 'doc54.pet_actions';

export interface PetBehaviorContract {
  readonly behaviorId: string;
  readonly species: PetKind;
  readonly domain: 'indoor' | 'outdoor';
  readonly trigger: string;
  readonly facility: string;
  readonly startPose: string;
  readonly phases: readonly string[];
  readonly realContact: 'ground' | 'water' | 'surface' | 'airborne_arc';
  readonly exitCondition: string;
  readonly productionCallers: readonly string[];
}

function triggerOf(def: PetActionDef): string {
  if (def.when === 'live_ball') return 'player_throw_ball_or_live_ball';
  if (def.when === 'player_in_bedroom') return 'autonomy_decision(player_in_bedroom)';
  if (def.when === 'player_near_door') return 'autonomy_decision(player_near_door)';
  if (def.when === 'player_near') return 'autonomy_decision(player_near)';
  if (def.when === 'player_still') return 'autonomy_decision(player_still)';
  return def.owners?.some((o) => o.startsWith('builtin:garden_') || o === 'builtin:garden_pool') || def.walkTo === 'garden'
    ? 'outdoor_autonomy_decision(weather_ok)'
    : 'autonomy_decision';
}

function facilityOf(def: PetActionDef): string {
  if (def.surface?.length) return def.owners?.join('|') ?? def.surface.join('|');
  if (def.walkTo === 'garden') return 'home_garden_walkable_ground';
  if (Array.isArray(def.walkTo)) return def.walkTo.join('|');
  if (def.walkTo === 'any') return 'any_grounded_furniture';
  if (def.when === 'live_ball') return 'pet_ball';
  return 'clear_floor';
}

function phasesOf(def: PetActionDef): readonly string[] {
  if (def.anim === 'binky') return ['crouch_preload', 'airborne_kick_arc', 'landing_cushion', 'exit_idle'];
  if (def.surface?.length) return ['approach', 'mount', 'attached', 'dismount', 'ground'];
  if (def.walkTo) return ['walk', 'free', 'exit_idle'];
  if (def.anim === 'run') return ['chase_ball_run', 'kick_bounce', 'exit_idle'];
  return ['free', 'exit_idle'];
}

function contactOf(def: PetActionDef): PetBehaviorContract['realContact'] {
  if (def.anim === 'swim' || def.anim === 'splash') return 'water';
  if (def.anim === 'binky') return 'airborne_arc';
  if (def.surface?.length) return 'surface';
  return 'ground';
}

export const PET_BEHAVIOR_CONTRACTS: readonly PetBehaviorContract[] = PET_ALL_ACTIONS.map((def) => {
  const isOutdoor = def.id.includes('_garden_');
  const isFetch = def.id === 'dog_fetch';
  return {
    behaviorId: def.id,
    species: def.species,
    domain: isOutdoor ? 'outdoor' : 'indoor',
    trigger: triggerOf(def),
    facility: facilityOf(def),
    startPose: def.walkTo || def.surface ? 'walk_upright' : 'idle_upright',
    phases: phasesOf(def),
    realContact: contactOf(def),
    exitCondition: isFetch ? 'timer_expired_or_4_bounces' : 'hold_complete_or_interrupted_dismount',
    productionCallers: [
      'game-client/src/core/actor/petAi.ts',
      'game-client/src/activities/home/roomSimulation.ts',
      'game-client/src/core/scene/movement/actorMotion.ts',
      'game-client/src/core/scene/movement/animalSolver.ts',
      'game-client/src/ui/scene/actor/animalRig.ts',
    ],
  };
});

export const PET_ACTION_DEPENDENCIES: readonly string[] = [
  ...PET_PRODUCTION_DEPENDENCIES,
  'game-client/tests/dynamic-visual/adapters/pet.ts',
  'game-client/tests/dynamic-visual/scenarios/doc54PetActions.ts',
  'game-client/tests/e2e/domains/labPetAdapter.ts',
  'game-client/tests/e2e/home/home.dynamic-visual-pet-actions.spec.ts',
];

const FACING = 'right' as const;

export const DOC54_PET_ACTIONS_CASES: readonly CaseDef[] = PET_ALL_ACTIONS.map((def, index) => {
  const table = petRigTable(def.species, FACING);
  const contract = PET_BEHAVIOR_CONTRACTS.find((c) => c.behaviorId === def.id)!;
  return {
    id: `doc54.pet_action.${def.id}`,
    subject: { kind: 'animal', id: def.species, profile: def.id, geometryKey: 'pet-art-100-jointedfeet-v1', tags: [def.species, 'motion-lab', def.id] },
    actionId: def.id,
    view: petViewOf(FACING),
    timeline: {
      kind: 'cycle',
      phases: PET_PHASES,
      minFrames: PET_FRAMES_PER_CASE,
      seamCheck: true,
      sampleMode: 'fixed-phase',
    },
    seed: 1000 + index,
    adapterId: PET_ADAPTER_ID,
    assertionIds: [
      'D01_ConnectionCheck',
      'D06_BoneLengthCheck',
      'D07_MotionContinuityCheck',
      'D08_CycleSeamCheck',
      VISUAL_REVIEW_ASSERTION_ID,
    ],
    dependencies: [...PET_ACTION_DEPENDENCIES],
    parameters: {
      gait: def.anim === 'run' ? 'run' : 'walk',
      actionAnim: def.anim,
      swimming: def.anim === 'swim' || def.anim === 'splash',
      maxDeltaDeg: PET_MAX_DELTA_DEG,
      maxSeamDeg: PET_MAX_SEAM_DEG,
      contract,
      connections: petConnections(table),
      bones: petBones(table),
      angleKeys: petAngleKeys(table),
    },
  };
});

export const DOC54_PET_ACTIONS_SCENARIO: ScenarioDef = {
  id: DOC54_PET_ACTIONS_SCENARIO_ID,
  domain: 'home',
  cases: DOC54_PET_ACTIONS_CASES,
  dependencies: [...PET_ACTION_DEPENDENCIES],
};
