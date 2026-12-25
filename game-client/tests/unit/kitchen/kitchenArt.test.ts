import { describe, expect, it } from 'vitest';
import { HOME_DISH_CATALOG } from '../../../../shared/inventory/inventory';
import { kitchenSteps } from '../../../../shared/kitchen/kitchenRecipes';
import { createKitchenPresentation } from '../../../src/core/interaction/kitchenPresentation';
import { createWorkbench, advanceWorkbench } from '../../../src/core/interaction/workbench';
import { renderFirstPersonHand } from '../../../src/renderers/kitchen/hands';
import { drawMaterial, eggLiquid } from '../../../src/renderers/kitchen/materials';
import { renderKitchenStation } from '../../../src/renderers/kitchen/stations';
import { jugLiquid, kitchenUtensil } from '../../../src/renderers/kitchen/utensils';

describe('Kitchen workbench materials', () => {
  it('seats both edges of the turner neck inside the rounded handle cap', () => {
    const { tip, handle } = kitchenUtensil('spatula');
    const cap = /d="M(\d+) (\d+)L[^"]+"[^>]*stroke-width="(\d+)"/.exec(handle)!;
    const blade = /<path d="([^"]+)"/.exec(tip)![1];
    const overlap = [...blade.matchAll(/L(\d+) (\d+)/g)].filter(([, x, y]) =>
      Math.hypot(Number(x) - Number(cap[1]), Number(y) - Number(cap[2])) < Number(cap[3]) / 2);
    expect(overlap.length).toBeGreaterThanOrEqual(2);
  });

  it('uses the same working burner for pots and pans, with no idle flame or second knob', () => {
    for (const station of ['pot', 'pan', 'bowl', 'riceCooker', 'sink', 'oven'] as const) {
      for (const heated of [false, true]) {
        const art = renderKitchenStation(station, heated);
        const hob = station === 'pot' || station === 'pan';
        expect(art.back.match(/data-k67-knob/g)?.length ?? 0).toBe(hob ? 1 : 0);
        expect(art.back.includes('data-kitchen-flames')).toBe(heated && hob);
      }
    }
    const jug = kitchenUtensil('measuringCup');
    expect(jug.grip).toBe('handle');
    expect(jug.handle).toContain('data-kitchen-fill');
    expect(jugLiquid(0, 0)).not.toMatch(/NaN|Infinity/);
    expect(jugLiquid(50, .5)).not.toBe(jugLiquid(0, 0));
    expect(jugLiquid(50, 1)).toBe('');
    expect(jug.handle).toContain('data-kitchen-jug-handle');
    expect(jug.tip).not.toContain('data-kitchen-jug-handle');
  });
  it('keeps curled fingers behind the vessel and only the thumb over its rim on either hand', () => {
    const skin = { skin: '#bd7851', edge: '#70432b', light: '#d89870' };
    const glove = { fill: '#90bfaf', edge: '#508676', cuff: '#f6d499' };
    for (const side of ['left', 'right'] as const) {
      const mirror = `scale(${side === 'left' ? -1 : 1} 1)`;
      for (const pose of ['cup', 'support', 'grip'] as const) {
        const bare = renderFirstPersonHand(pose, side, skin);
        const covered = renderFirstPersonHand(pose, side, { ...skin, glove });
        for (const hand of [bare, covered]) {
          expect(hand.gripDepth).toBe(11);
          expect(hand.back).toContain(mirror);
          expect(hand.front).toContain(mirror);
          if (pose !== 'grip') {
            expect(hand.back).toContain('data-k67-cup="palm"');
            expect(hand.front).toContain('data-k67-cup="thumb"');
            expect(hand.front).not.toContain('data-k67-cup="palm"');
          }
        }
        expect(bare.back).not.toContain('data-k67-nail');
        expect(bare.front.match(/data-k67-nail/g)).toHaveLength(pose === 'grip' ? 4 : 1);
        expect(covered.back).toContain(glove.cuff);
        expect(covered.front).toContain(glove.fill);
        expect(covered.back + covered.front).not.toContain('data-k67-nail');
        expect(covered.back + covered.front).not.toContain(skin.skin);
      }
    }
  });

  it('renders the before/contact/after states of every recipe without unresolved shapes', () => {
    let count = 0;
    for (const dish of HOME_DISH_CATALOG) {
      const paid = Object.keys(dish.ingredients);
      const projection = createKitchenPresentation({
        id: 'view', recipeKey: dish.key,
        lines: paid.map(sku => ({ stackId: sku, originalStackId: sku, origin: { kind: 'hand', slot: 'left_hand' } })),
      }, paid);
      const done: string[] = [];
      for (const step of kitchenSteps(dish.id)) {
        const vis = projection.bindings.get(step.id)!;
        const before = projection.replay(done, 4);
        const bench = advanceWorkbench(createWorkbench(step), { type: 'assist', at: 0 });
        const station = renderKitchenStation(step.station, before.heated, 1, true, before.lidClosed);
        const tool = kitchenUtensil(step.tool, step.action);
        const content = before.batches.filter(b => vis.skus.includes(b.sku));
        const contact = content.map(b => drawMaterial(b, 4, bench));
        done.push(step.id);
        const after = projection.replay(done, 4).batches.map(b => drawMaterial(b, 4));
        expect([station.back, station.front, tool.svg, ...contact, ...after].join(''), step.id).not.toMatch(/NaN|undefined|Infinity|art-missing/);
        expect([...after,...contact].every(svg => svg.length > 0), step.id).toBe(true);
        count++;
      }
    }
    expect(count).toBe(340);
  });

  it('exposes net angle, inverse movement, release and hold without faking a later texture', () => {
    const initial = createWorkbench(kitchenSteps('tomato_egg')[5]);
    const movement = (r: number, angles: number[]) => angles.reduce((state, angle, i) => advanceWorkbench(state, {
      type: i ? 'move' : 'down', x: r * Math.cos(angle*Math.PI/180), y: r * Math.sin(angle*Math.PI/180), at: i * 25,
    }), initial);
    for (const r of [35, 36, 152, 153]) {
      expect(movement(r, [0,75]).angle).toBeCloseTo(r === 35 || r === 153 ? 0 : 75);
      expect(movement(r, [0,76]).angle).toBe(0);
    }
    expect(movement(90, [0,45,90,45]).angle).toBeCloseTo(45);
    for (const degrees of [539,540,541,899,900,901]) {
      const angles = Array.from({ length: Math.ceil(degrees/30) }, (_, i) => i * 30).concat(degrees);
      const state = movement(96, angles);
      expect(state.angle).toBeCloseTo(Math.min(900,degrees));
      expect(state.done).toBe(false);
      expect(advanceWorkbench(state, { type: 'up', at: 1000 }).done).toBe(degrees >= 540);
      expect(advanceWorkbench(state, { type: 'cancel', at: 1000 }).angle).toBe(0);
    }
    expect(eggLiquid(initial)).toContain('data-k67-yolk');
    expect(eggLiquid(movement(96, [0,60,120,180,240,270]))).toContain('data-k67-liquid="ribbons"');
    expect(eggLiquid(initial)).not.toContain('data-k67-pieces');
  });
});

