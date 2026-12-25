import { renderToiletSVG } from '../../../src/renderers/fixtures/toilet';
import { describe, expect, it } from 'vitest';
import { loadContent } from '../../helpers';
import {
  ALL_HUMAN_BODY_PROFILES,
  HUMAN_PRESETS,
  SIX_CITIZEN_PRESET_IDS,
  renderHumanPreset4Dir,
  renderHumanPresetSVG,
} from '../../../src/renderers/actor/humanPresets';
import { SUPERMARKET_SKU_CATALOG } from '../../../src/core/inventory/inventory';
import { bakeryFlourCount, isBakeryTopping } from '../../../../shared/kitchen/bakeryFlour';
import {
  renderCartRackSVG,
  renderCheckoutLaneSVG,
  renderChillerCabinetSVG,
  renderDiningTableSetSVG,
  renderGroceryShelfSVG,
  renderHandTruckSVG,
  renderLockerBankSVG,
  renderMarketDoubleDoorSVG,
  renderNoPurchaseExitSignSVG,
  renderOneWayGateSVG,
  renderProduceIslandSVG,
  renderRestroomFixtureSVG,
  renderSkuThumbnailSVG,
  renderTrashBinSVG,
  renderWarehouseRackSVG,
  renderWaterDispenserSVG,
} from '../../../src/renderers/fixtures/marketFixtures';
import {
  renderBankDoubleDoorSVG,
  renderBankVaultDecorSVG,
  renderQueueLedDisplaySVG,
  renderTellerCounterSVG,
  renderTicketKioskSVG,
  renderWaitingBenchSVG,
} from '../../../src/renderers/fixtures/bankFixtures';

describe('Doc 38 M4: Shared Human Presets (6 profiles + uniforms) & Procedural Market/Bank SVG Library', () => {
  const content = loadContent();

  it('covers all 6 human body profiles with 4-direction SVG rendering via shared character pipeline', () => {
    const coveredProfiles = new Set(SIX_CITIZEN_PRESET_IDS.map((id) => HUMAN_PRESETS[id].bodyProfile));
    for (const p of ALL_HUMAN_BODY_PROFILES) {
      expect(coveredProfiles.has(p)).toBe(true);
    }
    for (const id of SIX_CITIZEN_PRESET_IDS) {
      const inner = renderHumanPreset4Dir(content, id);
      expect(inner).toContain('dir-view dir-down');
      expect(inner).toContain('dir-view dir-up');
      expect(inner).toContain('dir-view dir-side');
    }
  });

  it('renders bank security guard, male/female tellers, supermarket boss/stock/food staff uniforms', () => {
    const roles = ['bank_guard', 'bank_teller_f', 'bank_teller_m', 'boss_leo', 'market_stock_staff', 'market_food_staff'];
    for (const r of roles) {
      const svg = renderHumanPresetSVG(content, r, { facing: 'down' });
      expect(svg).toContain('<svg');
      expect(svg).toContain('</svg>');
    }
  });

  it('renders procedural SVG fixtures for Supermarket & Bank and thumbnails for all 29 SKUs', () => {
    const flushing = renderToiletSVG(true);
    expect(flushing).toContain('data-toilet-flushing="true"');
    expect(flushing).toMatch(/<g transform="translate\(0 -32\)">\s*<g class="toilet-flush-swirl">/);
    const marketParts = [
      renderMarketDoubleDoorSVG({ labelEn: 'ENTRANCE', open: true }),
      renderCartRackSVG({ count: 3 }),
      renderOneWayGateSVG({ open: false, labelEn: 'IN' }),
      renderLockerBankSVG({ occupiedCount: 1 }),
      renderProduceIslandSVG({ width: 248, height: 116, titleEn: 'PRODUCE' }),
      renderChillerCabinetSVG({ assetId: 'market.fixture.chiller', titleEn: 'MEAT', accent: '#EF4444', width: 248, height: 128, rowY: [-66, -24] }),
      renderGroceryShelfSVG({ width: 248, height: 116, titleEn: 'GROCERY' }),
      renderCheckoutLaneSVG({ scannerActive: true }),
      renderWarehouseRackSVG({ boxCount: 4 }),
      renderHandTruckSVG(),
      renderDiningTableSetSVG({ foodIcon: '🍎' }),
      renderWaterDispenserSVG({ pouring: true }),
      renderTrashBinSVG(),
      renderNoPurchaseExitSignSVG(),
      renderRestroomFixtureSVG({ kind: 'sink', active: true }),
      renderRestroomFixtureSVG({ kind: 'dryer', active: true }),
    ];
    for (const m of marketParts) {
      expect(m).toContain('data-asset-id="market.fixture.');
    }

    const bankParts = [
      renderBankDoubleDoorSVG({ open: true }),
      renderTicketKioskSVG({ nextTicket: 'A03', blinking: true }),
      renderQueueLedDisplaySVG({ currentTicket: 'A03', counterNum: 1 }),
      renderWaitingBenchSVG({ seats: 3 }),
      renderTellerCounterSVG({ counterNum: 1, open: true, active: true }),
      renderBankVaultDecorSVG(),
    ];
    for (const b of bankParts) {
      expect(b).toContain('data-asset-id="bank.fixture.');
    }

    expect(SUPERMARKET_SKU_CATALOG.length).toBe(29);
    expect(SUPERMARKET_SKU_CATALOG.some((sku) => sku.id === 'flour')).toBe(true);
    for (const sku of SUPERMARKET_SKU_CATALOG) {
      const thumb = renderSkuThumbnailSVG(sku.id, sku.icon, 36);
      expect(thumb).toContain(`data-asset-id="market.sku.${sku.id}"`);
    }
  });

  it('keeps the bakery flour counts and legal toppings in sync with recipes.json', () => {
    const recipes = content.raw.recipes;
    expect(recipes.recipes).toHaveLength(28);

    const flourOf = (recipe: (typeof recipes.recipes)[number]) =>
      recipe.ingredients.filter((ing) => ing.id === 'flour').reduce((sum, ing) => sum + ing.count, 0);

    for (const recipe of recipes.recipes) {
      expect(bakeryFlourCount(recipe.id), recipe.id).toBe(flourOf(recipe));
    }
    expect(recipes.recipes.filter((r) => flourOf(r) === 2).map((r) => r.id).sort()).toEqual([
      'cake', 'cookie', 'donut', 'pancake', 'pretzel', 'shortcake', 'waffle',
    ]);
    expect(recipes.recipes.filter((r) => flourOf(r) === 1).map((r) => r.id).sort()).toEqual([
      'brownie', 'cupcake', 'roll', 'tart',
    ]);
    expect(recipes.recipes.filter((r) => flourOf(r) === 0)).toHaveLength(17);
    // 糯米粉 rice_flour 是另一道配方原料，不能顶替普通面粉
    expect(bakeryFlourCount('mochi')).toBe(0);
    for (const invalid of ['', 'unknown_recipe', 'flour', '__proto__', 'constructor', 'toString']) {
      expect(bakeryFlourCount(invalid), invalid).toBe(-1);
    }

    const legalToppings = new Set(recipes.toppings);
    for (const topping of recipes.toppings) {
      expect(isBakeryTopping(topping), topping).toBe(true);
    }
    for (const recipe of recipes.recipes) {
      for (const topping of recipe.toppings) {
        expect(legalToppings.has(topping) && isBakeryTopping(topping), `${recipe.id}:${topping}`).toBe(true);
      }
    }
    for (const invalid of ['', 'flour', 'rice_flour', 'unknown_topping', '__proto__', 'constructor', 'toString']) {
      expect(isBakeryTopping(invalid), invalid).toBe(false);
    }
  });
});
