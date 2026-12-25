import { describe, expect, it } from 'vitest';
import { defaultPhysicalInventory, SUPERMARKET_SKU_CATALOG } from '../../../../shared/inventory/inventory';
import type { Game } from '../../../src/game';
import { homeRecipeChoices, registerRecipeCartSource } from '../../../src/activities/kitchen/recipeShoppingView';
import { filterRecipes } from '../../../src/ui/kitchen/recipeBook';
import { renderKitchenSku, renderShelfSku } from '../../../src/renderers/kitchen/rawSku';
import { storageCabinet, storagePage, storageShelf } from '../../../src/renderers/kitchen/storage';

function pantry() {
  const characterId = 'test-chef';
  const physical = defaultPhysicalInventory(characterId);
  const game = { s: { profile: { characterId }, inventory: { physical } } } as unknown as Game;
  return { game, physical, characterId };
}

describe('Three kitchen recipe entrances', () => {
  it('hides creations until discovered and gives each its real meal filter', () => {
    const { game, physical } = pantry();
    physical.selectedRecipeKey = 'home:berry_banana_shake';
    const initial = homeRecipeChoices(game, physical);
    expect(initial).toHaveLength(18);
    expect(initial.some(({ item }) => item.key === physical.selectedRecipeKey)).toBe(false);
    physical.completedHomeRecipes.push('home:berry_banana_shake', 'home:egg_cheese_sandwich', 'home:carrot_egg_rice');
    const discovered = homeRecipeChoices(game, physical);
    expect(discovered).toHaveLength(21);
    expect(discovered[0].item.key).toBe(physical.selectedRecipeKey);
    expect(filterRecipes(discovered, 'drinks').map(c => c.item.id)).toContain('berry_banana_shake');
    expect(filterRecipes(discovered, 'meals').map(c => c.item.id)).toContain('carrot_egg_rice');
    expect(filterRecipes(discovered, 'breakfast').map(c => c.item.id)).toContain('egg_cheese_sandwich');
  });
  it('counts owned stock, excludes unpaid cart, and keeps pin then missing then catalog order', () => {
    const { game, physical, characterId } = pantry();
    physical.selectedRecipeKey = 'home:seafood_noodles';
    physical.stacks.push({ stackId: 'test-egg', ownerId: characterId, quantity: 1, itemKind: 'pantry', sku: 'egg',
      location: { kind: 'home_container', containerId: 'fridge' } });
    const dispose = registerRecipeCartSource(game, () => ({ tomato: 1 }));
    const dishes = homeRecipeChoices(game, physical);
    expect(dishes[0].item.key).toBe(physical.selectedRecipeKey);
    expect(dishes[1].item.id).toBe('tomato_egg');
    expect(dishes[1].list.lines.find(line => line.sku === 'tomato')?.pay).toBe(1);
    expect(filterRecipes(dishes, 'almost')).toContain(dishes[1]);
    expect(filterRecipes(dishes, 'ready')).toHaveLength(0);
    dispose();
    expect(homeRecipeChoices(game, physical)[1].list.lines.find(line => line.sku === 'tomato')?.pay).toBe(0);
  });
});

describe('Shelf / held / tray rendering', () => {
  it('uses distinct products for all 29 SKUs, without thumbnail frames or unknown fallback', () => {
    const art = SUPERMARKET_SKU_CATALOG.map(({ id }) => {
      const raw = renderKitchenSku(id);
      expect(raw).toContain(`data-kitchen-sku="${id}"`);
      expect(raw).not.toMatch(/<svg|<rect x="3" y="3" width="42"|undefined|NaN/);
      expect(raw).toMatch(/<path/);
      return raw.replace(/data-[^=]+="[^"]*"/g, '');
    });
    expect(new Set(art).size).toBe(29);
    expect(renderKitchenSku('unknown')).toBe('');
  });
  it('displays at most six eggs, with no duplicate shell after a single egg is lifted', () => {
    for (const count of [0, 1, 2, 6, 7]) {
      expect(renderShelfSku('egg', count, false).match(/data-egg-shell/g) ?? []).toHaveLength(Math.min(6, count));
    }
    expect(renderKitchenSku('egg')).not.toContain('data-egg-carton');
    const emptyPackage = renderShelfSku('salmon', 0, true);
    expect(emptyPackage).not.toContain('data-kitchen-sku');
    expect(emptyPackage).toContain('fill-opacity=".18"');
  });
  it('clamps a vacated last page and keeps shelf capacity independent from the door', () => {
    const shelf = storageShelf('fridge', 3);
    const door = storageShelf('fridge', 4);
    expect(storagePage(7, 1, shelf.capacity)).toMatchObject({ current: 1, last: 1, start: 6 });
    expect(storagePage(6, 1, shelf.capacity)).toMatchObject({ current: 0, last: 0, start: 0 });
    expect(storagePage(4, 1, door.capacity)).toMatchObject({ current: 1, last: 1, start: 3 });
    expect(storagePage(0, 3, door.capacity)).toMatchObject({ current: 0, last: 0 });
    const first = storageCabinet('fridge', []);
    const second = storageCabinet('fridge', []);
    expect(first).not.toEqual(second);
    for (const [, id] of first.matchAll(/ id="([^"]+)"/g)) expect(second).not.toContain(` id="${id}"`);
  });
});
