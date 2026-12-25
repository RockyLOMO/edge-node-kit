import { kitchenSteps, type KitchenStation, type KitchenStep } from '../../../../shared/kitchen/kitchenRecipes';
import type { KitchenSession } from '../../../../shared/inventory/inventory';
import type { WorkbenchState } from './workbench';

export type Surface = KitchenStation | 'source' | 'aside' | 'hand';
export interface VisualBatch {
  readonly id: string;
  readonly sku: string;
  readonly surface: Surface;
  readonly form: string;
  readonly fraction: number;
  readonly parts: readonly string[];
  readonly origins: readonly string[];
}

export interface VisualStep {
  readonly stepId: string;
  readonly skus: readonly string[];
  readonly to: Surface;
  readonly effect: 'move' | 'split' | 'mix' | 'heat' | 'control';
  readonly result?: string;
}

/** Physical controls belong to their station, even when two branches can be
 * prepared in either order. Steaming keeps the lid seated. Stirring needs room. */
export function kitchenControls(step: KitchenStep, heated: boolean, lidClosed: boolean) {
  const hob = step.station === 'pot' || step.station === 'pan';
  const ignition = hob && step.variant?.startsWith('rotate:stove-') === true;
  const lid = step.station === 'pot' && step.variant?.startsWith('rotate:lid-') === true;
  const covered = step.station === 'pot' && lidClosed && step.action === 'heat';
  const lift = covered && !step.variant?.startsWith('heat:steam-');
  return { hob, ignition, lid, covered, lift, needsFire: hob && heated && !ignition };
}

// Only material participation is specified here. Movement order, introductions,
// dependencies, action thresholds and final forms come from the shared graph.
// + marks a mixture. A control never takes ownership of its vessel's contents.
const rice = 'rice rice rice water rice drain water rice drain water rice - - rice -';
const materialRoutes: Readonly<Record<string, string>> = {
  tomato_egg: 'tomato tomato tomato egg egg egg - egg egg egg tomato tomato egg tomato+egg - *',
  fruit_salad: 'apple strawberry apple strawberry apple strawberry strawberry * * *',
  banana_milkshake: 'banana banana banana milk milk - * - * *',
  carrot_soup: 'carrot carrot carrot carrot carrot water - - carrot - - carrot carrot *',
  pet_fish_feast: 'dried_fish dried_fish dried_fish dried_fish dried_fish *',
  sausage_pancake: 'sausage sausage flour flour flour egg egg flour+egg - flour+egg flour+egg sausage * * * - *',
  crispy_chicken: 'chicken chicken cheese cheese cheese cheese - * - - * *',
  seafood_noodles: 'fish fish shrimp flour flour flour water flour flour flour flour flour - water fish+shrimp - fish+shrimp - flour - flour - - flour fish+shrimp *',
  pear_grape_salad: 'pear grape pear grape pear pear grape * * *',
  cucumber_salad: 'cucumber cucumber cucumber cucumber cucumber *',
  potato_broccoli_soup: 'potato potato potato potato broccoli broccoli broccoli potato water - - potato - broccoli - * - - * *',
  pork_rice: rice + ' pork pork pork - pork - rice pork *',
  beef_noodles: 'beef beef beef water - - beef - noodles noodles noodles - noodles - - noodles beef *',
  salmon_broccoli: 'broccoli broccoli broccoli broccoli water - - broccoli - - broccoli salmon salmon - salmon salmon salmon - *',
  crab_rice: rice + ' crab water - - crab - - crab crab rice crab *',
  yogurt_fruit_bowl: 'grape grape grape yogurt yogurt yogurt grape * *',
  bread_cheese_sandwich: 'bread bread bread cheese cheese cheese bread * * *',
  steamed_rice: rice + ' rice rice *',
  berry_banana_shake: 'strawberry strawberry strawberry strawberry banana banana banana strawberry+banana milk milk - * - * *',
  egg_cheese_sandwich: 'bread bread egg egg egg - egg egg egg - bread cheese cheese cheese egg bread * * *',
  carrot_egg_rice: rice + ' carrot carrot carrot carrot egg egg egg - egg egg egg carrot carrot rice rice egg * - *',
};

function destination(step: KitchenStep): Surface {
  if (step.variant === 'take:mitts-overlay') return 'aside';
  if (step.action === 'scoop' && step.variant !== 'scoop:fluff') return step.target === 'bowl' ? 'bowl' : 'aside';
  if (step.action === 'pour' && step.target === 'bowl') return 'bowl';
  return step.station;
}

function resultOf(step: KitchenStep): string | undefined {
  if (step.materialTo) return step.materialTo;
  if (step.introduces) return 'whole';
  switch (step.action) {
    case 'crack': return 'cracked-egg';
    case 'peel': return 'opened';
    case 'wash': return 'clean';
    case 'heat': return 'seared';
    case 'flip': return 'flipped';
    case 'pour': return 'poured';
    case 'spread': return 'spread';
    default: return undefined;
  }
}

export function kitchenVisualSteps(id: string, steps = kitchenSteps(id)): Map<string, VisualStep> {
  const canonical = kitchenSteps(id);
  const route = materialRoutes[id]?.split(' ');
  if (!route || route.length !== steps.length || steps.length !== canonical.length) throw new Error('Incomplete visual graph: ' + id);
  const paid = steps.flatMap(step => step.introduces ?? []);
  const result = new Map<string, VisualStep>();
  steps.forEach((step, index) => {
    const declared = canonical[index];
    const token = route[index];
    const skus = token === '*' ? paid : token === '-' ? [] : token.split('+');
    if (step.id !== declared.id || step.requires.join() !== declared.requires.join() || step.action !== declared.action
      || step.station !== declared.station || step.target !== declared.target || step.variant !== declared.variant || step.tool !== declared.tool
      || step.materialFrom !== declared.materialFrom || step.materialTo !== declared.materialTo
      || step.introduces !== declared.introduces || (step.introduces && step.introduces !== token)
      || skus.some(sku => sku !== 'water' && sku !== 'drain' && !paid.includes(sku))
      || step.requires.some(key => !result.has(key)) || result.has(step.id)) {
      throw new Error('Invalid input binding: ' + step.id);
    }
    const effect = !skus.length ? 'control' : step.action === 'crack' || step.action === 'cut' ? 'split'
      : step.action === 'heat' || step.action === 'flip' ? 'heat'
      : step.action === 'stir' || step.action === 'blend' || step.action === 'knead' ? 'mix' : 'move';
    result.set(step.id, { stepId: step.id, skus, to: destination(step), effect, result: resultOf(step) });
  });
  return result;
}

export function createKitchenPresentation(session: Pick<KitchenSession, 'id' | 'lines' | 'recipeKey'>, ingredientIds: readonly string[]) {
  const id = session.recipeKey?.replace(/^home:/, '') ?? '';
  const steps = kitchenSteps(id);
  const bindings = kitchenVisualSteps(id, steps);
  const initial = session.lines.map((line, i): VisualBatch => {
    const key = session.id + '/' + line.stackId + '/1';
    return { id: key, origins: [key], sku: ingredientIds[i], surface: 'source', form: 'whole', fraction: 1, parts: [key] };
  });
  const byId = new Map(steps.map(step => [step.id, step]));
  const expected = steps.flatMap(step => step.introduces ?? []);
  if (new Set(initial.map(item => item.id)).size !== initial.length || initial.length !== expected.length
    || expected.some(sku => initial.filter(item => item.sku === sku).length !== 1)) throw new Error('Unbound kitchen tray');

  function replay(completed: readonly string[], pieces: number, station?: KitchenStation) {
    const done = new Set<string>();
    let batches = initial.slice();
    let heated = false, lidClosed = false;
    for (const key of completed) {
      const step = byId.get(key);
      const visual = bindings.get(key);
      if (!step || !visual || done.has(key) || !step.requires.every(required => done.has(required))) throw new Error('Invalid kitchen history: ' + key);
      done.add(key);
      if (visual.effect === 'control') {
        if (station && step.station !== station) continue;
        if (step.variant?.includes('stove-') || step.variant?.includes('oven-off')) heated = step.variant.includes('-on-');
        if (step.variant?.includes('lid-') || step.variant?.includes('door-')) lidClosed = step.variant.includes('-close-');
        continue;
      }
      if (visual.skus.includes('water')) {
        const water = session.id + '/' + step.id;
        batches.push({ id: water, sku: 'water', origins: [water], surface: step.station, form: step.variant ?? 'water', fraction: 1, parts: [water] });
        continue;
      }
      if (visual.skus.includes('drain')) {
        batches = batches.filter(item => item.sku !== 'water' || item.surface !== 'riceCooker');
        continue;
      }
      const inputs = batches.filter(item => visual.skus.includes(item.sku));
      if (inputs.length !== visual.skus.length || inputs.some(item => (item.surface === 'source') !== !!step.introduces)) {
        throw new Error('Missing or repeated input: ' + key);
      }
      const mixed = visual.effect === 'mix' || visual.effect === 'heat' && inputs.length > 1;
      const origins = [...new Set(inputs.flatMap(item => item.origins))];
      batches = batches.map(item => {
        if (!inputs.includes(item)) return item;
        const parts = step.action === 'cut' ? Array.from({ length: step.variant?.includes('single-cut') ? 2 : pieces },
          (_, n) => item.id + '/' + key + '/' + (n + 1)) : item.parts;
        // Transferring a mixture keeps the input material's identity.
        const form = step.action === 'pour' && item.form !== 'whole' && item.form !== 'opened' && !step.materialTo
          ? item.form : visual.result ?? item.form;
        return { ...item, parts, surface: visual.to, form, origins: mixed ? origins : item.origins };
      });
    }
    return { batches, heated, lidClosed };
  }
  return { bindings, replay };
}

/** Mutually exclusive source/hand/target portions. No displayed copy becomes inventory. */
export function splitTransfer(batch: VisualBatch, to: Surface, progress: number, inHand: boolean): readonly VisualBatch[] {
  const p = Math.min(1, Math.max(0, progress));
  const moving = inHand ? Math.min(p, 1 - p, .1) : 0;
  const portions: VisualBatch[] = [];
  if (p < 1) portions.push({ ...batch, fraction: 1 - p });
  if (moving) portions.push({ ...batch, surface: 'hand', fraction: moving });
  if (p > moving) portions.push({ ...batch, surface: to, fraction: p - moving });
  return portions;
}

export function eggTexture(state: Pick<WorkbenchState, 'angle' | 'data'>) {
  const angle = Math.min(900, Math.max(0, state.angle));
  const p = Math.min(1, angle / 540);
  return {
    stage: p === 0 ? 'yolk' : p < .25 ? 'trail' : p < .65 ? 'ribbons' : 'golden',
    angle: angle * (state.data.dir || 1),
    bubbles: 6 + Math.round(Math.max(0, angle - 540) / 60),
    p,
  };
}

