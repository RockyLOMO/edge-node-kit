import type { ScenarioDef } from '../core/registry.js';
import { VISUAL_REVIEW_ASSERTION_ID, type CaseDef } from '../core/types.js';

export const MARKET_LIFE_SPEC = 'game-client/tests/e2e/supermarket/supermarket.dynamic-visual-life.spec.ts';
export const MARKET_LIFE_ADAPTER = 'adapter-market-live-page';
export const MARKET_LIFE_DEPENDENCIES = [
  MARKET_LIFE_SPEC,
  'game-client/tests/dynamic-visual/scenarios/doc65MarketLife.ts',
  'game-client/tests/e2e/domains/dynamicVisualVerdict.ts',
  'game-client/tests/e2e/domains/shopping.ts',
  'game-client/src/activities/supermarket/marketSimulation.ts',
  'game-client/src/scenes/supermarket/supermarket.ts',
  'game-client/src/core/scene/supermarket/marketLayout.ts',
  'game-client/src/core/scene/supermarket/marketCatalog.ts',
  'game-client/src/core/scene/supermarket/marketDoors.ts',
  'game-client/src/renderers/supermarket/marketScene.ts',
  'game-client/src/renderers/supermarket/marketInterior.ts',
  'game-client/src/renderers/fixtures/marketFixtures.ts',
] as const;
const events = ['push_started', 'passed_entry', 'stopped'] as const;

const cartEntry: CaseDef = {
  id: 'doc65.cart-enters-market',
  subject: { kind: 'human', id: 'player', geometryKey: 'market-player-with-cart' },
  adapterId: MARKET_LIFE_ADAPTER,
  actionId: 'push_cart_through_entry',
  view: { id: 'market-entry', zoom: 1, sceneId: 'supermarket' },
  timeline: { kind: 'path', sampleMode: 'continuous', frameRate: 30, durationMs: 3600, minFrames: 16, events },
  seed: 65,
  dependencies: MARKET_LIFE_DEPENDENCIES,
  assertionIds: ['D04_CollisionCheck', 'D11_StateTransitionCheck', VISUAL_REVIEW_ASSERTION_ID],
  parameters: { expectedEvents: events },
};

export const MARKET_LIFE_SCENARIO: ScenarioDef = {
  id: 'doc65.market-life',
  domain: 'supermarket',
  dependencies: MARKET_LIFE_DEPENDENCIES,
  cases: [cartEntry],
};
