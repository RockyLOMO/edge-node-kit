import { describe, expect, it } from 'vitest';
import { HOME_DISH_CATALOG } from '../../../../shared/inventory/inventory';
import { kitchenSteps } from '../../../../shared/kitchen/kitchenRecipes';
import { createKitchenPresentation, eggTexture, kitchenControls, kitchenVisualSteps, splitTransfer } from '../../../src/core/interaction/kitchenPresentation';
import { createWorkbench } from '../../../src/core/interaction/workbench';
import { kitchenUtensil } from '../../../src/renderers/kitchen/utensils';

function model(id: string, inputs: string[]) {
  return createKitchenPresentation({
    id: 'a', recipeKey: 'home:' + id,
    lines: inputs.map(sku => ({ stackId: 'tray-' + sku, originalStackId: sku, origin: { kind: 'home_container', containerId: 'fridge' } })),
  }, inputs);
}

describe('Kitchen visual projection', () => {
  it('keeps burners and lids local to the active appliance and distinguishes steaming from stirring', () => {
    for (const dish of HOME_DISH_CATALOG) {
      const view = model(dish.id, Object.keys(dish.ingredients));
      const done: string[] = [];
      for (const step of kitchenSteps(dish.id)) {
        const { heated, lidClosed } = view.replay(done, 4, step.station);
        const controls = kitchenControls(step, heated, lidClosed);
        if (step.station === 'pot' && step.action === 'heat') {
          expect(controls.needsFire && controls.covered, step.id).toBe(true);
          expect(controls.lift, step.id).toBe(!step.variant?.startsWith('heat:steam-'));
        }
        if (step.action === 'heat' && step.station === 'pan') expect(controls.needsFire, step.id).toBe(true);
        if (controls.ignition) expect(heated, step.id).toBe(step.variant?.includes('-off-'));
        if (!controls.hob) expect(controls.needsFire || controls.ignition || controls.lift).toBe(false);
        done.push(step.id);
      }
      for (const station of ['pan','pot'] as const) expect(view.replay(done, 4, station).heated).toBe(false);
    }
  });
  it('binds all paid stacks, tools and stages by identity, independently of the order of the tray', () => {
    const tools = new Set<string>();
    let count = 0, introduced = 0;
    for (const dish of HOME_DISH_CATALOG) {
      const steps = kitchenSteps(dish.id);
      const inputs = Object.keys(dish.ingredients).reverse();
      const view = model(dish.id, inputs);
      const completed: string[] = [];
      for (const step of steps) {
        expect(view.bindings.get(step.id)?.stepId).toBe(step.id);
        expect(kitchenUtensil(step.tool, step.action).en).toBeTruthy();
        tools.add(step.tool);
        completed.push(step.id);
        const { batches } = view.replay(completed, 4);
        if (step.introduces) introduced++;
        expect(batches.filter(b => b.sku !== 'water').map(b => b.sku)).toEqual(inputs);
        expect(() => kitchenVisualSteps(dish.id, steps.filter(s => s !== step))).toThrow();
        expect(() => kitchenVisualSteps(dish.id, steps.map(s => s === step ? { ...step, requires: [step.id] } : s))).toThrow();
        count++;
      }
      expect(view.replay(completed, 4).batches.filter(b => b.sku !== 'water').every(b => b.surface === 'plate')).toBe(true);
    }
    expect([HOME_DISH_CATALOG.length, count, introduced, tools.size]).toEqual([21, 340, 43, 18]);
    expect(() => kitchenUtensil('fork')).toThrow();
    expect(() => model('tomato_egg', ['egg', 'egg'])).toThrow();
  });

  it('keeps the two branches and the aside plate through control actions, undo and reverse order', () => {
    const view = model('tomato_egg', ['egg', 'tomato']);
    const ids = kitchenSteps('tomato_egg').map(x => x.id);
    const at = (n: number) => view.replay(ids.slice(0, n), 6);
    expect(at(5).batches[0].form).toBe('cracked-egg');
    expect(at(7).heated).toBe(true);
    expect(at(7).batches.map(b => b.surface)).toEqual(['bowl', 'board']);
    expect(at(7).batches[1].parts.length).toBe(6);
    expect(at(9).batches[0].form).toBe('cooked-egg');
    expect(at(10).batches.map(b => b.surface)).toEqual(['aside', 'board']);
    expect(at(12).batches.map(b => b.surface)).toEqual(['aside', 'pan']);
    expect(at(13).batches.map(b => b.surface)).toEqual(['pan', 'pan']);
    expect(at(14).batches[0].origins.length).toBe(2);
    expect(at(15).heated).toBe(false);
    expect(view.replay([...ids.slice(3, 6), ...ids.slice(0, 3)], 6)).toEqual(at(6));
    expect(() => view.replay(ids.slice(1), 4)).toThrow();
    expect(() => view.replay([ids[0], ids[0]], 4)).toThrow();
    for (const p of [-1, 0, .02, .2, .5, .999, 1, 1.02]) {
      const split = splitTransfer(at(7).batches[0], 'pan', p, true);
      expect(split.reduce((sum, b) => sum + b.fraction, 0)).toBeCloseTo(1, 5);
    }
  });

  it('derives texture and extra bubbles from valid angles, including reverse movement', () => {
    const base = createWorkbench(kitchenSteps('tomato_egg')[5]);
    const at = (angle: number) => eggTexture({ angle, data: { ...base.data, dir: -1 } });
    expect([0, 134, 135, 350, 351, 539, 540].map(a => at(a).stage)).toEqual(['yolk', 'trail', 'ribbons', 'ribbons', 'golden', 'golden', 'golden']);
    expect(at(350).angle).toBe(-350);
    expect([540, 899, 900].map(a => at(a).bubbles)).toEqual([6, 12, 12]);
  });
});

