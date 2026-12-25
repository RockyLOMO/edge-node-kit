import type { ScenarioDef } from '../core/registry';
import { VISUAL_REVIEW_ASSERTION_ID, type CaseDef } from '../core/types';

export const KITCHEN_HANDS_SPEC = 'game-client/tests/e2e/kitchen/home.dynamic-visual-kitchen.spec.ts';
export const KITCHEN_HANDS_ADAPTER = 'adapter-live-workbench-hands';
const KITCHEN_HANDS_EVENTS = ['grabbed', 'grip_contact', 'released', 'step_complete'] as const;
export const KITCHEN_HANDS_DEPENDENCIES = [
  KITCHEN_HANDS_SPEC, 'game-client/tests/dynamic-visual/adapters/kitchenHands.ts',
  'game-client/tests/dynamic-visual/scenarios/doc66KitchenHands.ts',
  'game-client/tests/e2e/domains/dynamicVisualVerdict.ts',
  'game-client/tests/e2e/domains/kitchen66Fixture.ts',
  'game-client/src/activities/home/cookStage.ts', 'game-client/src/activities/home/kitchenHost.ts',
  'game-client/src/core/interaction/workbench.ts', 'game-client/src/ui/interaction/workbenchPointer.ts',
  'game-client/src/ui/interaction/firstPersonHands.ts', 'game-client/src/ui/motion/workbenchMotion.ts',
  'game-client/src/renderers/kitchen/hands.ts', 'game-client/src/renderers/kitchen/utensils.ts',
  'game-client/src/renderers/kitchen/stations.ts', 'game-client/src/renderers/kitchen/foodStages.ts',
  'game-client/src/renderers/actor/character.ts', 'game-client/src/renderers/actor/limbs.ts', 'game-client/src/renderers/actor/clothing.ts', 'game-client/src/styles/kitchen/kitchen66.css',
  'shared/kitchen/kitchenRecipes.ts', 'game-client/src/activities/home/fridgeStage.ts',
  'game-client/src/core/interaction/kitchenPresentation.ts', 'game-client/src/core/interaction/handGeometry.ts',
  'game-client/src/renderers/kitchen/materials.ts', 'game-client/src/renderers/kitchen/rawSku.ts',
  'game-client/src/renderers/kitchen/storage.ts', 'game-client/src/styles/kitchen/kitchen66-fridge.css',
  'game-client/src/ui/kitchen/recipeBook.ts', 'game-client/src/activities/kitchen/recipeShoppingView.ts',
  'game-client/src/styles/kitchen/recipeBook.css', 'game-client/src/renderers/fixtures/marketFixtures.ts',
] as const;

// The action alone is ambiguous (e.g. the second rice rinse).
type Task = readonly [key: string, stepId: string, action: string, durationMs: number, degrees?: number];
function handScenario(id: string, tasks: readonly Task[]): ScenarioDef {
  return {
    id, domain: 'home', dependencies: KITCHEN_HANDS_DEPENDENCIES,
    cases: tasks.flatMap(([key, stepId, action, durationMs, degrees]) =>
      (['right', 'left'] as const).flatMap(side =>
        (['short', 'long', 'gloved'] as const).flatMap(costume =>
          (['normal', 'reduced'] as const).map((motion): CaseDef => ({
            id: [id, key, side, costume, motion].join('.'),
            subject: { kind: 'human', id: 'player-hands', geometryKey: 'first-person-kitchen-hands', profile: costume },
            adapterId: KITCHEN_HANDS_ADAPTER, actionId: action,
            view: { id: 'kitchen-first-person', zoom: 1, sceneId: 'home' },
            timeline: { kind: 'transition', sampleMode: 'continuous', frameRate: 30, minFrames: 28,
              durationMs, events: KITCHEN_HANDS_EVENTS, speeds: [1, .25] },
            seed: 66, dependencies: KITCHEN_HANDS_DEPENDENCIES,
            assertionIds: ['D11_StateTransitionCheck', VISUAL_REVIEW_ASSERTION_ID],
            parameters: { dish: stepId.split('/')[0], stepId, degrees: degrees ?? 0, side, costume, motion,
              expectedEvents: KITCHEN_HANDS_EVENTS },
          }))))),
  };
}
export const KITCHEN_HANDS_SCENARIO = handScenario('doc66.kitchen-hands', [
  ['tomato_egg', 'tomato_egg/03/0', 'cut', 1710],
  ['banana_milkshake', 'banana_milkshake/05/0', 'pour', 2140],
  ['steamed_rice', 'steamed_rice/05/1', 'stir', 1240, 270],
  ['sausage_pancake', 'sausage_pancake/08/0', 'stir', 1910, 540],
]);
export const KITCHEN_CONTACT_SCENARIO = handScenario('doc67.kitchen-contact', [
  ['fridge', 'tomato_egg/fridge/egg', 'fridge', 1410],
  ['crack', 'tomato_egg/05/0', 'crack', 1750],
  ['whisk', 'tomato_egg/06/0', 'stir', 1910, 540],
  ['scoop', 'tomato_egg/10/0', 'scoop', 1410],
]);
export const KITCHEN_CASES = [...KITCHEN_HANDS_SCENARIO.cases, ...KITCHEN_CONTACT_SCENARIO.cases];
