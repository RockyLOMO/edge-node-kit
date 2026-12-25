import type { Locator, Page } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { isFreeToUse } from '../../../../shared/actor/clothing';
import { rackOf } from '../../../src/core/interaction/tryOn';
import type { ItemDef } from '../../../src/core/types';
import { groupCatalogByGeometry, WARDROBE_TAB_BY_SLOT } from '../../../src/ui/actor/wardrobeCatalogView';
import { BOUTIQUE_BY_ID, BOUTIQUE_ZONES } from '../../../src/core/scene/boutique/boutiqueMap';
import { content, expect, ownedItemsOf, readSave } from '../helpers';
import { payFashionBasket, viewFashionArea } from './fixture';

const arrival = scaledTimeout('ACTOR_ARRIVED', 75_000);
const neighbors = new Map(BOUTIQUE_ZONES.map(zone =>
  [zone.id, Object.values(zone.neighbors ?? {}).filter((id): id is string => Boolean(id))]));

function shortestZonePath(from: string, to: string): string[] {
  const queue: string[][] = [[from]];
  const seen = new Set([from]);
  while (queue.length) {
    const path = queue.shift()!;
    if (path[path.length - 1] === to) return path;
    for (const next of neighbors.get(path[path.length - 1]) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push([...path, next]);
    }
  }
  throw new Error(`Boutique zone ${from} cannot reach ${to}`);
}

/** Resolve the active zone from the rendered neighbor buttons so multi-hop paths start on real neighbors. */
async function zonePathFromCurrent(room: Locator, targetZone: string): Promise<string[]> {
  const rendered = (await room.locator('[data-zone-nav-target][aria-hidden="false"]').evaluateAll((nodes) =>
    nodes.map((node) => node.getAttribute('data-zone-nav-target')).filter((id): id is string => Boolean(id)),
  ));
  const actual = [...new Set(rendered)].sort();
  const current = [...neighbors.keys()].find((id) => {
    const expected = [...neighbors.get(id)!].sort();
    return expected.length === actual.length && expected.every((id2, i) => id2 === actual[i]);
  });
  if (!current) throw new Error(`Cannot identify boutique current zone from neighbor buttons: ${actual.join(', ')}`);
  return shortestZonePath(current, targetZone);
}

async function reachStation(page: Page, room: Locator, id: string) {
  const station = BOUTIQUE_BY_ID.get(id);
  if (!station) throw new Error('Unknown fashion station ' + id);
  const { x, y } = station.stand;
  const zone = BOUTIQUE_ZONES.find(z => x >= z.minX && x < z.maxX && y >= z.minY! && y < z.maxY!);
  if (!zone) throw new Error('No zone for fashion station ' + id);
  const path = await zonePathFromCurrent(room, zone.id);
  await viewFashionArea(page, path.slice(1), id);
  await room.locator('[data-boutique-station="' + id + '"]').tap({ timeout: arrival });
}

async function addRackItem(
  rack: Locator,
  id: string,
  def: ItemDef,
  row: string,
  owned: ReadonlySet<string>,
): Promise<void> {
  const drawer = rack.locator('[data-grab="drawer"]');
  if (await drawer.count()) {
    await expect(drawer).toBeVisible();
    await drawer.tap();
    await expect(drawer).toHaveCount(0);
  }

  // Same catalog pipeline as openRack: row -> (owns/price filter) -> geometry cards -> optional slot tab.
  const catalog = content.raw.items.items.filter((item) =>
    !item.none && rackOf(item) === row && (item.price > 0 || isFreeToUse(item) || owned.has(item.id)));
  const groups = groupCatalogByGeometry(catalog, owned);
  const tabId = WARDROBE_TAB_BY_SLOT[def.slot];
  const cards = tabId ? groups.filter((card) => WARDROBE_TAB_BY_SLOT[card.slot] === tabId) : groups;

  if (tabId) {
    const tabButton = rack.locator(`[data-boutique-filter="${tabId}"]`);
    await expect(tabButton).toBeVisible();
    await tabButton.tap();
    await expect(tabButton).toHaveClass(/btn-pink/);
  }

  const cardIndex = cards.findIndex((card) => card.swatches.some((sw) => sw.itemId === id));
  if (cardIndex < 0) throw new Error(`Item ${id} not found in rack ${def.slot} catalog (${cards.length} cards)`);
  const hanger = rack.locator('button.btq-hanger[data-grab="tag:' + cardIndex + '"]');
  const next = rack.getByRole('button', { name: 'Next 下一页' });
  for (let page = 0; page < cards.length && !(await hanger.count()) && await next.isEnabled(); page++) {
    const first = rack.locator('[data-boutique-item]').first();
    const before = await first.getAttribute('data-grab');
    await next.tap();
    await expect(first).not.toHaveAttribute('data-grab', before!);
  }
  await expect(hanger).toBeVisible();
  await hanger.tap();
  await expect(hanger).toHaveAttribute('aria-pressed', 'true');

  const swatch = rack.locator(`[data-boutique-color="${id}"]`);
  await expect(swatch).toBeVisible();
  await swatch.tap();
  await expect(swatch).toHaveAttribute('aria-pressed', 'true');

  const add = rack.locator(`[data-boutique-add="${id}"]`);
  if (owned.has(id)) {
    await expect(rack.locator('.btq-rack-note')).toContainText(/Yours|已拥有/);
    await expect(add).toHaveCount(0);
  } else {
    await expect(add).toBeVisible();
    await add.tap();
    await expect(add).toBeDisabled();
  }
}

/** Start inside the shop. Buy real unowned pieces, leaving the outfit unchanged for wardrobe tests. */
export async function purchaseFashionItems(page: Page, itemIds: string[]): Promise<number> {
  const room = page.locator('.immersive-scene-root[data-map-id="boutique"]');
  await expect(room).toBeVisible();
  const owned = new Set(ownedItemsOf((await readSave(page))!));
  const added: string[] = [];
  for (const id of new Set(itemIds)) {
    const def = content.item(id);
    const row = def && rackOf(def);
    if (!def || !row || isFreeToUse(def)) throw new Error('Expected a purchasable clothing item: ' + id);
    await reachStation(page, room, row === 'gowns' ? 'gown1' : row);
    const rack = room.locator('[data-boutique-view="rack"]');
    await expect(rack).toBeVisible({ timeout: arrival });
    await addRackItem(rack, id, def, row, owned);
    if (!owned.has(id)) added.push(id);
    await rack.locator('[data-boutique-close]').tap();
    await expect(rack).toBeHidden();
  }
  if (!added.length) return 0;
  await reachStation(page, room, 'checkout');
  await page.locator('[data-oam-action="checkout-0"]').tap({ timeout: arrival });
  const receipt = page.locator('.modal-box').filter({ has: page.locator('[data-boutique-order]') });
  await expect(receipt).toBeVisible({ timeout: arrival });
  await expect(receipt.locator('[data-boutique-line]')).toHaveCount(added.length);
  for (const id of added) {
    await expect(receipt.locator(`[data-boutique-line="${id}"]`)).toHaveCount(1);
  }

  const paid = await payFashionBasket(page, receipt);
  const thanks = page.locator('.modal-box').filter({ has: page.locator('.btq-gift') });
  await expect(thanks).toBeVisible({ timeout: scaledTimeout('SAVE_CLOUD') });
  await thanks.getByRole('button', { name: /Keep it|收好/ }).tap();
  await expect(page.locator('.modal-backdrop.open')).toHaveCount(0);
  return paid;
}
