import { buildHomeSurfaces } from '../../../src/core/scene/actor/surfaceAttachment';
import { expect, it } from 'vitest';
import { apply, freshSave, reload, loadContent } from '../../helpers';
import { buildHomeStarterLayout, validateHomeStarterLayout, recommendHome } from '../../../src/core/home/homeStarterLayout';
import { HOME_MIN_COL, HOME_TOTAL_COLS, HOME_MAX_COL, artTransform, canPlace } from '../../../src/core/home/room';
import { HOME_FIRST_ARRIVAL as start } from '../../../src/core/scene/mapRegistry';
import { buildNavGrid, findFurnitureApproach, isPixelPassable, findPathDetailed } from '../../../src/core/home/roomNav';

const content = loadContent();
for (const kind of ['cat', 'dog', 'rabbit', 'duck']) {
  it('furnishes a connected home for ' + kind, () => {
    const { inventory, placed } = buildHomeStarterLayout(content, kind, 100);
    expect(new Set(inventory.map(f => f.instanceId)).size).toBe(inventory.length);
    expect(placed).toHaveLength(kind === 'cat' || kind === 'rabbit' ? 20 : 19);
    const grid = buildNavGrid(content.furniture, placed, { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
    for (const point of [start.point, start.petPoint]) expect(isPixelPassable(grid, point.x, point.y)).toBe(true);
    expect(content.furniture.get('tv_console')!.artH).toBeLessThanOrEqual(60);
    for (let y = 140; y < 360; y += 40) expect(isPixelPassable(grid, 220, y)).toBe(true);
    expect(isPixelPassable(grid, 180, 140)).toBe(true);
    const obstructed = placed.map(p => p.furnitureId === 'cloud_chair' ? { ...p, x: 12, y: 4 } : p);
    expect(validateHomeStarterLayout(content, obstructed, kind)).toContainEqual({ code: 'clearance', instanceId: 'petPoint' });
    for (const p of placed) {
      const def = content.furniture.get(p.furnitureId)!;
      expect(inventory).toContainEqual({ instanceId: p.instanceId, furnitureId: p.furnitureId });
      expect(canPlace(content.furniture, placed, def, p.x, p.y, p.rotation, p.instanceId,
        { minCol: HOME_MIN_COL, maxCol: HOME_MAX_COL }), p.instanceId).toBe(true);
      if (def.wall || def.layer === 'rug') continue;
      const target = findFurnitureApproach(grid, content.furniture, p, start.point);
      expect(target, p.instanceId).toBeTruthy();
      expect(findPathDetailed(grid, start.point, target!.point).status, p.instanceId).not.toBe('unreachable');
    }
  });
}

for (const themeId of ['strawberry', 'starry', 'garden']) {
  for (const petKind of ['cat', 'dog', 'rabbit', 'duck'] as const) {
    it(themeId + ' / ' + petKind + ' keeps its layout and ownership on reload', () => {
      const save = freshSave(content, 'starter', { themeId, petKind });
      const restored = reload(save, content);
      expect(restored.rooms[0].themeId).toBe(themeId);
      expect(restored.rooms[0].furniture).toEqual(save.rooms[0].furniture);
      expect(restored.inventory.furniture).toEqual(save.inventory.furniture);
      apply(restored, { type: 'recommendHome' }, content);
      expect(restored.inventory.furniture).toEqual(save.inventory.furniture);
      expect(restored.rooms[0].furniture).toEqual(save.rooms[0].furniture);
      expect(restored.inventory.coins).toBe(save.inventory.coins);
    });
  }
}

it('diagnoses duplicate, missing, misplaced, obstructing and unknown furniture', () => {
  const { placed } = buildHomeStarterLayout(content, 'cat', 1);
  placed.pop();
  placed.push({ ...placed[0] }, { ...placed[1], instanceId: 'invalid', furnitureId: 'invalid' });
  Object.assign(placed.find(p => p.furnitureId === 'sofa')!, {x:30,y:0});
  placed.find(p => p.furnitureId === 'plant')!.x = 1;
  placed.find(p => p.furnitureId === 'plant')!.y = 2;
  const codes = validateHomeStarterLayout(content, placed, 'cat').map(e => e.code);
  expect(codes).toEqual(expect.arrayContaining(['duplicate_instance', 'missing_required', 'wrong_zone', 'keep_clear', 'overlap', 'unknown_def']));
});

it('previews an older inventory without granting, spending or moving anything until confirmed', () => {
  const save = freshSave(content);
  save.inventory.furniture = save.inventory.furniture.filter(f => !f.instanceId.startsWith('starter_'));
  save.rooms[0].furniture = [];
  const before = structuredClone(save);
  const preview = recommendHome(content, save);
  expect(preview.missing).toContain('tv_console');
  expect(save).toEqual(before);
  apply(save, { type: 'recommendHome' }, content);
  expect(save.rooms[0].furniture).toEqual(preview.placed);
  expect(save.inventory).toEqual(before.inventory);
  apply(save, { type: 'undoRecommendedHome', previous: before.rooms[0].furniture }, content);
  expect(save.rooms[0].furniture).toEqual(before.rooms[0].furniture);
  expect(save.inventory).toEqual(before.inventory);
});

it('keeps the hanging clock clear of the cat tree', () => {
  const { placed } = buildHomeStarterLayout(content, 'cat', 0);
  function bounds(id: string) {
    const p = placed.find(f => f.furnitureId === id)!;
    const def = content.furniture.get(id)!;
    return { ...artTransform(def, p), width: def.artW, height: def.artH };
  }
  const clock = bounds('clock'), tree = bounds('cat_tree');
  expect(
    clock.x + clock.width <= tree.x ||
    tree.x + tree.width <= clock.x ||
    clock.y + clock.height <= tree.y ||
    tree.y + tree.height <= clock.y,
  ).toBe(true);
});

it('keeps wall decor clear of row-0 floor furniture art and aligns vanity stool in front of vanity', () => {
  for (const kind of ['cat', 'dog', 'rabbit', 'duck'] as const) {
    const { placed } = buildHomeStarterLayout(content, kind, 0);
    const box = (p: (typeof placed)[number]) => {
      const def = content.furniture.get(p.furnitureId)!;
      const t = artTransform(def, p);
      return { x1: t.x, y1: t.y, x2: t.x + def.artW, y2: t.y + def.artH };
    };
    const walls = placed.filter((p) => content.furniture.get(p.furnitureId)?.wall);
    const row0Floors = placed.filter((p) => {
      const def = content.furniture.get(p.furnitureId)!;
      return !def.wall && def.layer !== 'rug' && p.y === 0;
    });
    for (const w of walls) {
      const wb = box(w);
      for (const f of row0Floors) {
        const fb = box(f);
        const overlaps = wb.x1 < fb.x2 && wb.x2 > fb.x1 && wb.y1 < fb.y2 && wb.y2 > fb.y1;
        expect(overlaps, `${kind}: wall ${w.instanceId} overlaps floor ${f.instanceId}`).toBe(false);
      }
    }
    const vanity = placed.find((p) => p.instanceId === 'starter_bedroom_vanity')!;
    const vanityDef = content.furniture.get(vanity.furnitureId)!;
    const stool = placed.find((p) => p.instanceId === 'starter_bedroom_stool')!;
    expect(stool.x, `${kind}: stool x`).toBeGreaterThanOrEqual(vanity.x);
    expect(stool.x, `${kind}: stool x within vanity`).toBeLessThan(vanity.x + vanityDef.w);
    expect(stool.y, `${kind}: stool directly in front of vanity`).toBe(vanity.y + vanityDef.h);

    // 固定存钱罐 (col 7, row 2) 与星光手机 (col 8, row 2) 上不得摆放地面家具
    for (const p of placed) {
      const def = content.furniture.get(p.furnitureId)!;
      if (def.wall || def.layer === 'rug') continue;
      for (const [cx, cy] of [[7, 2], [8, 2]] as const) {
        const hitsBuiltinProp = cx >= p.x && cx < p.x + def.w && cy >= p.y && cy < p.y + def.h;
        expect(hitsBuiltinProp, `${kind}: ${p.instanceId} overlaps builtin prop at (${cx},${cy})`).toBe(false);
      }
    }
    // 落地台灯置于 (-3,0)，避开卧室穿衣镜 (col -4, row 0)
    const lamp = placed.find((p) => p.instanceId === 'f_lamp')!;
    expect(lamp).toMatchObject({ x: -3, y: 0 });
  }
});

it('keeps the shallow tub available indoors without a pool or running bath', () => {
  const { placed } = buildHomeStarterLayout(content, 'duck', 0);
  const defs = content.furniture;
  const nav = buildNavGrid(defs, placed, { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
  const surfaces = buildHomeSurfaces({ nav, placed, defs, garden: false, builtins: { bath_tub: false } });
  expect(surfaces.some(s => s.kind === 'water' && s.ownerRef.id === 'starter_duck_tub')).toBe(true);
});

it('isolates each new save from mutations to a previous layout', () => {
  const a = buildHomeStarterLayout(content, 'cat', 1);
  a.placed[0].x = 99;
  a.placed[0].state.on = true;
  a.inventory.length = 0;
  const b = buildHomeStarterLayout(content, 'cat', 5);
  expect(b.placed[0]).toMatchObject({ x: 12, placedAt: 5, state: {} });
  expect(b.placed[0].state).not.toBe(a.placed[0].state);
  expect(b.inventory.length).toBeGreaterThan(0);
});

it('lets older inventories buy all four pieces at the regular catalog price', () => {
  const save = freshSave(content);
  save.rooms[0].furniture = [];
  save.inventory.furniture = save.inventory.furniture.filter(f => !f.instanceId.startsWith('starter_'));
  save.inventory.coins = 100;
  for (const [id, price] of Object.entries({ tv_console: 32, floor_lamp: 18, dog_toy_basket: 15, duck_nest: 19 })) {
    const before = save.inventory.coins;
    apply(save, { type: 'buy', kind: 'furniture', id }, content);
    expect(save.inventory.coins).toBe(before - price);
    expect(save.inventory.furniture.filter(f => f.furnitureId === id)).toHaveLength(1);
  }
});
