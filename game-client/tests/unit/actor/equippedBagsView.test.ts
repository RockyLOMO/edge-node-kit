import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { freshSave, loadContent } from '../../helpers';
import * as inventory from '../../../src/core/inventory/inventory';
import type { Game } from '../../../src/game';
import { SceneScope } from '../../../src/ui/scope';
import { createEquippedBagsView } from '../../../src/ui/scene/actor/equippedBagsView';
import { humanActorArtKey } from '../../../src/ui/scene/actor/worldActorNode';

function fixture(scope: SceneScope) {
  const listeners = new Set<Parameters<Game['subscribe']>[0]>();
  const game = {
    s: freshSave(loadContent()),
    sessionGeneration: 1,
    subscribe(fn) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
  } satisfies Pick<Game, 's' | 'sessionGeneration' | 'subscribe'>;
  const notify = () => { for (const fn of listeners) fn(); };
  const resolve = vi.spyOn(inventory, 'equippedBagsViewOfSave');
  const read = createEquippedBagsView(game, scope);
  return { game, listeners, notify, resolve, read };
}

describe('shared equipment view for one mounted scene', () => {
  let scope: SceneScope;
  beforeEach(() => { scope = new SceneScope(); });
  afterEach(() => { scope.dispose(); vi.restoreAllMocks(); });

  it('resolves once for 600 unchanged frames with two readers while pose and gesture remain live', () => {
    const { game, read, resolve } = fixture(scope);
    const equipped = inventory.equipBagInState(game.s.inventory.physical!, inventory.STARTER_BACKPACK_ID, 'back');
    if (!equipped.ok) throw new Error(equipped.code);
    game.s.inventory.physical = equipped.next;
    const snapshots = new Set<ReturnType<typeof read>>();
    for (let frame = 0; frame < 600; frame++) {
      snapshots.add(read());
      snapshots.add(read());
    }
    expect(snapshots.size).toBe(1);
    expect(read().backBag?.instanceId).toBe(inventory.STARTER_BACKPACK_ID);
    const key = (seated: boolean, gesture?: 'tap_card') => humanActorArtKey({
      look: game.s.profile, equippedBags: read(), seated, seatedFacing: 'right', gesture,
    });
    const walking = key(false);
    expect(key(false, 'tap_card')).not.toBe(walking);
    expect(key(true)).not.toBe(walking);
    expect(key(false)).toBe(walking);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('coalesces in-place notifications, keeps both hands current and releases its subscription on disposal', () => {
    const { game, listeners, notify, read, resolve } = fixture(scope);
    const equip = inventory.equipBagInState(game.s.inventory.physical!, inventory.STARTER_TOTE_ID, 'left_hand');
    if (!equip.ok) throw new Error(equip.code);
    const physical = game.s.inventory.physical = equip.next;
    physical.hands.right_hand = { kind: 'umbrella', itemId: 'umbrella_basic', open: false };
    const before = read();
    expect(before.leftHandBag?.instanceId).toBe(inventory.STARTER_TOTE_ID);
    expect(before.rightHandheldId).toBe('umbrella_folded');
    physical.hands.right_hand = { ...physical.hands.right_hand, open: true };
    notify();
    notify();
    expect(resolve).toHaveBeenCalledTimes(1);
    const after = read();
    expect(after.leftHandBag).toEqual(before.leftHandBag);
    expect(after.rightHandheldId).toBe('umbrella_basic');
    expect(before.rightHandheldId).toBe('umbrella_folded');
    expect(read()).toBe(after);
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(listeners.size).toBe(1);
    scope.dispose();
    expect(listeners.size).toBe(0);
    physical.hands.right_hand = null;
    expect(read().rightHandheldId).toBeNull();
  });

  it('never reuses a snapshot across a replaced save, profile generation, physical state or revision', () => {
    const { game, read, resolve } = fixture(scope);
    const first = read();
    game.s = { ...game.s };
    const replaced = read();
    expect(replaced).not.toBe(first);
    game.sessionGeneration++;
    const nextSession = read();
    expect(nextSession).not.toBe(replaced);
    const physical = game.s.inventory.physical = inventory.defaultPhysicalInventory(game.s.profile.characterId);
    physical.hands.left_hand = { kind: 'umbrella', itemId: 'umbrella_basic', open: true };
    expect(read().leftHandheldId).toBe('umbrella_basic');
    physical.hands.left_hand = null;
    physical.revision++;
    expect(read().leftHandheldId).toBeNull();
    expect(resolve).toHaveBeenCalledTimes(5);
  });
});
