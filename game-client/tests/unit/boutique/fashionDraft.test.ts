import { describe, expect, it } from 'vitest';
import { DEFAULT_FASHION_DESIGN } from '../../../../shared/actor/fashionDesign';
import type { FashionDraft } from '../../../../shared/save/fashionDraft';
import { fashionSteps, validStudioDraft } from '../../../src/core/interaction/fashionSteps';
import { draftFor } from '../../../src/storage/save/actionPolicy';
import { PendingActions } from '../../../src/storage/save/pendingActions';
import { readModel } from '../../../src/storage/save/playSession';
import { apply, freshSave, loadContent } from '../../helpers';
import { openFixture } from '../helpers/play';

const content = loadContent();
const draft = (revision: number, step: number): FashionDraft => ({
  version: 1, id: 'design_70', mode: 'personal', design: { ...DEFAULT_FASHION_DESIGN },
  step, wrap: true, assisted: step > 0 ? [0] : [], revision,
});
const saveDraft = (expectedRevision: number, value: FashionDraft | null) =>
  ({ type: 'saveFashionDraft', draft: value, expectedRevision }) as const;

describe('Design studio checkpoints', () => {
  it('admits only a whole step of this cut and binds it to the inventory revision', () => {
    const opened = openFixture(content);
    const restore = () => readModel(opened.view, 'c1', 'home', opened.version);
    const end = fashionSteps(DEFAULT_FASHION_DESIGN).length;
    const finished = draft(6, end);
    Object.assign(opened.view.inventory, { fashionDraft: finished, fashionDraftRevision: 6 });
    expect(restore().inventory.fashionDraft).toEqual(finished);
    expect(validStudioDraft({ ...draft(1, -1), mode: 'practice' }, 1)).toBe(true);
    for (const change of [{ assisted: [end] }, { step: end + 1 }, { step: -2 }, { step: .5 },
      { revision: 5 }, { mode: 'order' }, { mode: 'pet' }, { id: '' }, { receipt: 'forged' }]) {
      opened.view.inventory.fashionDraft = { ...finished, ...change };
      expect(restore).toThrow();
    }
    expect(() => readModel(opened.view, 'anotherOwner', 'home', opened.version)).toThrow();
  });

  it('replays non-mergeable revisions in order and clears only the current draft without granting assets', () => {
    const queue = new PendingActions();
    const state = freshSave(content);
    const inventory = structuredClone(state.inventory);
    const add = (revision: number, value: FashionDraft | null) => {
      const action = saveDraft(revision, value);
      return queue.add('boutique', draftFor(action, state), () => apply(state, action, content))!;
    };
    const first = add(0, draft(1, -1));
    const next = add(1, draft(2, 0));
    const last = add(2, draft(3, 2));
    expect(queue.size).toBe(3);
    expect(next.wire.dependsOn).toEqual([first.wire.opId]);
    expect(last.wire.dependsOn).toEqual([next.wire.opId]);
    expect(last.wire.action).toEqual(saveDraft(2, draft(3, 2)));
    expect(state.inventory.fashionDraft).toEqual(draft(3, 2));
    expect(() => add(1, null)).toThrow();
    expect(() => add(3, draft(4, 30))).toThrow();
    expect(() => add(4, draft(5, 2))).toThrow();
    expect(queue.size).toBe(3);
    expect(add(3, null).wire.dependsOn).toEqual([last.wire.opId]);
    expect(state.inventory).toEqual({ ...inventory, fashionDraft: null, fashionDraftRevision: 4 });
    expect(() => add(3, null)).toThrow();
  });
});

