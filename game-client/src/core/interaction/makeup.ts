import { applyClothingSelection } from '../../../../shared/actor/clothing';
import { wardrobeRemovalId } from '../save/default';
import type { ItemDef, Outfit } from '../types';
import {
  angleDelta, contactTransition, createContact, strokeSpan,
  type ContactPoint, type ContactState, type WorkbenchInput,
} from './workbenchContact';

export const MAKEUP_SLOTS = ['blush', 'lips', 'eyeshadow', 'crown'] as const;
export type MakeupSlot = typeof MAKEUP_SLOTS[number];
export type MakeupTool = MakeupSlot | 'powder' | 'stars' | 'wipe';
export type MakeupZone = 'left' | 'right' | 'eyeLeft' | 'eyeRight' | 'mouth' | 'hair' | 'cap' | 'sheet';
export const MAKEUP_PORTRAIT = { x: 590, y: 448, scale: 2.61, cx: 160, cy: 140 };
const portrait = (x: number, y: number, width: number, height: number) => {
  const p = MAKEUP_PORTRAIT;
  return { x: p.x + (x - p.cx) * p.scale, y: p.y + (y - p.cy) * p.scale, width, height };
};

/** Face points in the front character's own 320 × 400 coordinates, projected
 * once for interaction, drawing and the accessible click targets. */
export const MAKEUP_TARGETS = {
  left: portrait(120, 163, 98, 58), right: portrait(200, 163, 98, 58),
  eyeLeft: portrait(134, 141, 100, 54), eyeRight: portrait(186, 141, 100, 54),
  mouth: portrait(160, 172, 84, 48), hair: portrait(198, 97, 124, 98),
  cap: { x: 590, y: 603, width: 126, height: 112 },
  sheet: { x: 1034, y: 346, width: 138, height: 138 },
} as const;

const cheeks = ['left', 'right'] as const, lids = ['eyeLeft', 'eyeRight'] as const;
const bit = (zone: MakeupZone) => zone === 'right' || zone === 'eyeRight' ? 2 : 1;
const slotAt = (zone: MakeupZone): MakeupSlot => zone === 'hair' ? 'crown' : zone === 'mouth' ? 'lips'
  : zone === 'eyeLeft' || zone === 'eyeRight' ? 'eyeshadow' : 'blush';

export interface MakeupLook {
  readonly outfit: Outfit;
  /** Local decorations only. Neither stars nor powder are an inventory slot. */
  readonly stars: number;
  readonly powder: number;
}
export interface MakeupStep {
  readonly tool: MakeupTool;
  readonly item?: ItemDef;
  readonly prepared: boolean;
  readonly sides: number;
  readonly completed: boolean;
  readonly look: MakeupLook;
  readonly misses: number;
  readonly hint: 0 | 1 | 2;
  readonly zone?: MakeupZone;
  readonly progress: number;
  readonly minX: number;
  readonly maxX: number;
  readonly angle: number;
}

export function beginMakeup(look: MakeupLook, tool: MakeupTool, item?: ItemDef, dipped = false): ContactState<MakeupStep> {
  const selected = item && item.slot === tool ? item : undefined;
  const completed = tool === 'stars' && look.stars === 3;
  return createContact<MakeupStep>({
    tool, item: selected, look, prepared: tool === 'blush' ? !!selected && dipped : completed || (tool !== 'lips' && tool !== 'stars'),
    sides: 0, completed, misses: 0, hint: 0, progress: 0, minX: 0, maxX: 0, angle: 0,
  });
}

export function makeupZones(step: MakeupStep): readonly MakeupZone[] {
  if (!step.prepared) return step.tool === 'lips' ? ['cap'] : step.tool === 'stars' ? ['sheet'] : [];
  if (step.tool === 'wipe') {
    const { outfit, stars, powder } = step.look;
    return [
      ...cheeks.filter(side => outfit.blush !== wardrobeRemovalId('blush') || ((stars | powder) & bit(side)) !== 0),
      ...(outfit.lips !== wardrobeRemovalId('lips') ? ['mouth'] as const : []),
      ...(outfit.eyeshadow !== wardrobeRemovalId('eyeshadow') ? lids : []),
      ...(outfit.crown !== wardrobeRemovalId('crown') ? ['hair'] as const : []),
    ];
  }
  if (step.completed) return [];
  if (step.tool === 'lips') return ['mouth'];
  if (step.tool === 'crown') return ['hair'];
  if (step.tool === 'stars') return cheeks.filter(z => !(step.look.stars & bit(z)));
  return (step.tool === 'eyeshadow' ? lids : cheeks).filter(z => !(step.sides & bit(z)));
}

function contains(zone: MakeupZone, point: ContactPoint, tolerance = 0) {
  const target = MAKEUP_TARGETS[zone];
  return Math.abs(point.x - target.x) <= target.width / 2 + tolerance && Math.abs(point.y - target.y) <= target.height / 2 + tolerance;
}

/** Only completed gestures change the preview. A one-sided application is shown
 * in the mirror while waiting for its pair. It never changes a real slot. */
function commit(step: MakeupStep, zone: MakeupZone): MakeupStep {
  const { tool, item, look } = step;
  const next = { ...step, hint: Math.max(step.hint, step.misses >= 2 ? 1 : 0) as 0 | 1 | 2,
    progress: 0, misses: 0, zone: undefined, angle: 0 };
  if (zone === 'cap' || zone === 'sheet') return { ...next, prepared: true };
  const side = bit(zone);
  const sides = step.sides | side;
  if (tool === 'wipe') {
    const slot = slotAt(zone);
    return { ...next, look: {
      outfit: applyClothingSelection(look.outfit, slot, wardrobeRemovalId(slot)!),
      stars: slot === 'blush' ? look.stars & ~side : look.stars,
      powder: slot === 'blush' ? look.powder & ~side : look.powder,
    } };
  }
  if (tool === 'stars') {
    const stars = look.stars | side;
    return { ...next, look: { ...look, stars }, prepared: stars === 3, completed: stars === 3 };
  }
  if (tool === 'powder') return { ...next, sides, look: { ...look, powder: look.powder | side }, completed: sides === 3 };
  if (!item || item.slot !== tool) return step;
  if ((tool === 'blush' || tool === 'eyeshadow') && sides !== 3) return { ...next, sides };
  return { ...next, sides, completed: true, look: { ...look, outfit: applyClothingSelection(look.outfit, tool, item.id) } };
}

const missed = (step: MakeupStep): MakeupStep => ({
  ...step, zone: undefined, progress: 0, angle: 0,
  misses: step.misses + 1, hint: step.hint || (step.misses >= 1 ? 1 : 0),
});

function sampleMakeup(state: ContactState<MakeupStep>, input: WorkbenchInput & ContactPoint): MakeupStep {
  const s = state.data, zones = makeupZones(s);
  if (input.type === 'assist') {
    if (s.misses < 3) return s;
    if (s.tool === 'blush' && !s.prepared && s.item) return { ...s, prepared: true, misses: 0, hint: 2 };
    return zones[0] ? commit({ ...s, hint: 2 }, zones[0]) : s;
  }
  if (input.type === 'hold' || s.completed || (s.tool === 'wipe' && !zones.length)) return s;
  const here = zones.find(z => contains(z, input));
  if (input.type === 'down') return { ...s, zone: here, minX: input.x, maxX: input.x, progress: 0, angle: 0 };
  if (input.type === 'tap') return here && (!state.active || s.zone === here) ? commit(s, here) : missed(s);
  if (s.prepared && (s.tool === 'wipe' || s.tool === 'blush' || s.tool === 'eyeshadow' || s.tool === 'lips')) {
    // Allow a brush to start just outside the marked area and travel a little
    // past it. Only distance actually inside a single patch counts.
    const patch = s.zone ?? zones.find(z => strokeSpan(state.point, input, MAKEUP_TARGETS[z]));
    if (!patch || !contains(patch, input, 28)) return input.type === 'up'
      ? missed(s) : { ...s, zone: undefined, progress: 0 };
    const target = MAKEUP_TARGETS[patch];
    const span = strokeSpan(state.point, input, target);
    if (!span && !s.zone) return s;
    const minX = Math.min(s.zone ? s.minX : Infinity, span?.minX ?? Infinity);
    const maxX = Math.max(s.zone ? s.maxX : -Infinity, span?.maxX ?? -Infinity);
    const required = s.tool === 'wipe' ? target.width * .6 : s.tool === 'blush' ? 36 : s.tool === 'lips' ? 32 : 24;
    const progress = Math.min(1, (maxX - minX) / required);
    if (input.type === 'up') return progress >= 1 - 1e-6 ? commit(s, patch) : missed(s);
    return { ...s, zone: patch, minX, maxX, progress };
  }
  const zone = s.zone;
  if (!zone || here !== zone) {
    // A peeled sticker can travel from its backing all the way to the cheek in one gesture.
    if (zone === 'sheet' && (state.origin.y - input.y >= 30 || s.progress === 1)) {
      if (input.type !== 'up') return { ...s, progress: 1 };
      const cheek = cheeks.find(z => !(s.look.stars & bit(z)) && contains(z, input));
      if (cheek) return commit(commit(s, 'sheet'), cheek);
      return missed(s);
    }
    if (s.tool === 'crown' && here === 'hair') return input.type === 'up' ? commit(s, here) : { ...s, zone: here, progress: 1 };
    if (input.type === 'up') return missed(s);
    return { ...s, zone: undefined, progress: 0 };
  }
  const target = MAKEUP_TARGETS[zone];
  let { progress, angle } = s;
  if (zone === 'cap') {
    const relative = (p: ContactPoint) => Math.atan2(p.y - target.y, p.x - target.x);
    if (Math.hypot(input.y - target.y, input.x - target.x) >= 12
        && Math.hypot(state.point.y - target.y, state.point.x - target.x) >= 12) {
      angle += angleDelta(relative(state.point), relative(input));
    }
    progress = Math.abs(angle) / 60;
  } else if (zone === 'sheet') {
    progress = Math.max(progress, (state.origin.y - input.y) / 30);
  } else if (s.tool === 'powder') {
    progress = Math.hypot(input.x - state.origin.x, input.y - state.origin.y) <= 16 ? 1 : 0;
  } else if (s.tool === 'stars' || s.tool === 'crown') {
    progress = 1;
  }
  if (input.type === 'up') return progress >= 1 - 1e-6 ? commit(s, zone) : missed(s);
  return { ...s, angle, progress: Math.min(1, progress) };
}

export function advanceMakeup(state: ContactState<MakeupStep>, input: WorkbenchInput): ContactState<MakeupStep> {
  return contactTransition(state, input, sampleMakeup);
}

/** Start from the latest real outfit, never from a trial holding borrowed clothes.
 * An unchanged store preview is not a request to equip an item. */
export function ownedMakeupOutfit(
  actual: Outfit, initial: Outfit, preview: Outfit, owned: (id: string, slot: MakeupSlot) => boolean,
): Outfit {
  let next = actual;
  for (const slot of MAKEUP_SLOTS) {
    const id = preview[slot];
    if (id !== initial[slot] && id !== actual[slot] && owned(id, slot)) next = applyClothingSelection(next, slot, id);
  }
  return next;
}
