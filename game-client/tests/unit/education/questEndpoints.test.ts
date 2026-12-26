import { describe, expect, it } from 'vitest';
import { freshSave, loadContent, NOW } from '../../helpers';
import { instantiate, makeQuestRecord, resolveParams, subjectOf } from '../../../src/core/education/quests';
import { Rng } from '../../../src/core/rng';
import {
  advanceQuestRecord, resolveQuestNpcId,
  type QuestEventSpec, type QuestStepSpec,
} from '../../../../shared/education/questRules';

const content = loadContent();

/** Feed one valid fact per resolved step into the pure state machine. No assets or server saves here. */
describe('74 号 · 逐模板首步、相邻步和终态', () => {
  it('an invalid loaded cursor at the end is never a completion event', () => {
    const steps = [{ type: 'talk', npc: 'claire', stepId: 'sample.01' }];
    const quest = { status: 'active', stepIndex: steps.length, stepState: { done: [], flag: false }, cooked: [] };
    expect(advanceQuestRecord({ quest, steps })).toBe(false);
    expect(quest.status).toBe('active');
  });

  it.each([...content.templates.keys()])('%s has stable progress through every step', id => {
    const template = content.templates.get(id)!;
    const save = freshSave(content);
    const params = resolveParams(template, new Rng(id), save, content);
    expect(params).not.toBeNull();
    const draft = instantiate(template, params!, save, content);
    const quest = makeQuestRecord(draft, save, id, 0, NOW);
    const recipes = [...content.recipes.keys()];
    for (let i = 0; i < draft.steps.length; i++) {
      const step: QuestStepSpec = draft.steps[i];
      expect(quest).toMatchObject({ status: 'active', stepIndex: i, stepId: step.stepId });
      const entry = content.questCatalog.byStepId.get(quest.stepId!)!;
      expect(entry.templateId).toBe(id);
      expect(entry.stepIndex).toBe(i);
      expect(content.questCatalog.byEvent.get(step.type)).toContain(entry);
      const event: QuestEventSpec = {
        type: step.type, scene: step.scene, npc: step.npc && resolveQuestNpcId(step.npc),
        key: step.key, action: step.actions?.[0] ?? 'pet', flower: step.flower,
        room: step.room, furniture: step.furniture, relation: step.relation,
        mode: step.mode, shop: step.shop, discovery: step.discovery, background: step.background,
        recipe: step.recipe ?? recipes.find(key => !quest.cooked.includes(key)),
        toppings: step.toppings, templateId: step.templates?.[0] ?? 'add20',
        kind: step.kind, price: step.maxPrice ?? 1, theme: step.theme, subject: subjectOf(step, quest),
      };
      const facts = { quest, steps: draft.steps, currentMap: step.mapId ?? template.scene };
      expect(advanceQuestRecord({ ...facts, event: { type: 'unrelated' } })).toBe(false);
      expect(advanceQuestRecord({
        ...facts, event,
        evalStateStep: target => target === step && (target.items?.length || target.type === 'find') ? true : undefined,
      })).toBe(true);
      expect(quest.stepIndex).toBe(i + 1);
    }
    expect(quest.status).toBe('completed');
    expect(quest.stepId).toBeUndefined();
    expect(advanceQuestRecord({ quest, steps: draft.steps })).toBe(false);
  });
});
