import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Game } from '../../../src/game';
import { resolveActivation } from '../../../src/core/interaction/activation';
import { residentQuestActions } from '../../../src/ui/scene/interaction/residentQuestActions';
import { SceneScope } from '../../../src/ui/scope';
import * as epilogue from '../../../src/ui/scene/actor/residentEpilogue';
import * as feedback from '../../../src/ui/feedback';
import * as labels from '../../../src/ui/education/bilingual';
import { residentMemoriesOf } from '../../../src/core/actor/residentProfile';
import { freshSave, loadContent, NOW } from '../../helpers';
import { Content } from '../../../src/core/content';
import { advanceQuest, instantiate, makeQuestRecord, questStepScene, stepText } from '../../../src/core/education/quests';
import { hasObservation, hasResidentDelivery, residentQuestOffers } from '../../../src/core/education/residentOffers';
import type { SaveData } from '../../../src/core/types';

const content = loadContent();
afterEach(() => { vi.restoreAllMocks(); });

function storyScene() {
  return {
    runtime: { scope: new SceneScope(), onTick: () => () => {} },
    renderer: { getSnapshot: () => null, getNode: () => null },
  };
}
function accept(save: SaveData, id: string, source = content) {
  const template = source.templates.get(id)!;
  const record = makeQuestRecord(instantiate(template, {}, save, source), save, id, 0, NOW);
  save.quests.push(record);
  return record;
}

describe('居民故事与实际动作', () => {
  it('目录中 77 个原模板与 4 个新故事步骤有唯一稳定编号，附带的别名不新增动物对白', () => {
    const steps = [...content.templates.values()].flatMap(t => t.steps);
    expect(content.templates.size).toBe(81);
    expect(steps.every(step => !!step.stepId)).toBe(true);
    expect(new Set(steps.map(step => step.stepId)).size).toBe(steps.length);
    expect(content.residentMemories.size).toBe(4);
    expect(new Set(steps.flatMap(step => step.beatId ? [step.beatId] : [])).size).toBe(4);
    for (const template of content.templates.values()) if (template.chainId) {
      expect(template.reward).toEqual({});
      expect(template.repeat).toBe('once');
      expect(template.steps.every(step => !!step.mapId)).toBe(true);
      const beatId = template.steps.at(-1)?.beatId;
      expect(content.residentMemories.get(beatId!)).toMatchObject({ npcId: template.npc, beatId });
    }
  });

  it('同一个人从可接到待交付，只有对应地图上的实际观察有效', () => {
    const s = freshSave(content);
    s.profile.lastScene = 'town';
    const offers = () => residentQuestOffers(content, s, 'town', 'claire');
    expect(offers().map(o => o.kind)).toEqual(['accept']);
    const q = accept(s, 'story74_first_walk');
    const key = 'town:fountain:observe';
    expect(q.stepId).toBe(q.templateId + '.01');
    expect(questStepScene(q, s, content)).toBe('town');
    expect(hasObservation(content, s, 'home', key)).toBe(false);
    expect(hasObservation(content, s, 'town', key)).toBe(true);
    expect(advanceQuest(q, s, content, { type: 'talk', npc: 'claire' })).toBe(false);
    expect(offers()[0].kind).toBe('continue');
    expect(advanceQuest(q, s, content, { type: 'interact', key })).toBe(true);
    expect(hasObservation(content, s, 'town', key)).toBe(false);
    expect(hasResidentDelivery(content, s, 'claire')).toBe(true);
    expect(hasResidentDelivery(content, s, 'leo')).toBe(false);
    expect(offers()[0].kind).toBe('delivery');
    expect(q.stepId).toBe(q.templateId + '.02');
    expect(advanceQuest(q, s, content, { type: 'talk', npc: 'iris' })).toBe(false);
    expect(advanceQuest(q, s, content, { type: 'talk', npc: 'claire' })).toBe(true);
    expect(hasResidentDelivery(content, s, 'claire')).toBe(false);
  });

  it('开灯引导包括先关再开，末步按交付地点显示镇长', () => {
    const s = freshSave(content);
    const q = accept(s, 'story74_home_light');
    expect(stepText(q, s, content)).toContain('先关掉');
    expect(questStepScene(q, s, content)).toBe('home');
    expect(advanceQuest(q, s, content, { type: 'interact', key: 'light:on' })).toBe(true);
    expect(questStepScene(q, s, content)).toBe('town');
    s.profile.lastScene = 'town';
    expect(advanceQuest(q, s, content, { type: 'visit', scene: 'town' })).toBe(true);
    expect(questStepScene(q, s, content)).toBe('town');
    expect(residentQuestOffers(content, s, 'town', 'claire')[0].kind).toBe('delivery');
  });

  it('第五条复用同一个动作，只配目录即可把待交付排在新故事之前', () => {
    const raw = structuredClone(content.raw);
    const sample = structuredClone(content.templates.get('story74_first_walk')!);
    sample.id = 'story_test_fifth';
    const beatId = 'resident.claire.fifth_test';
    raw.npcs.npcs.find(n => n.id === sample.npc)!.memories!.push({ beatId, prop: 'routeMap', en: 'Look at the star!', zh: '看那颗星星！' });
    sample.steps.at(-1)!.beatId = beatId;
    sample.steps.forEach((step, i) => { step.stepId = sample.id + '.0' + (i + 1); });
    raw.quests.templates.push(sample);
    const extended = new Content(raw, content.manifest);
    const s = freshSave(extended);
    s.profile.lastScene = 'town';
    const q = accept(s, sample.id, extended);
    advanceQuest(q, s, extended, { type: 'interact', key: 'town:fountain:observe' });
    const offers = residentQuestOffers(extended, s, 'town', 'claire');
    expect(offers.map(o => o.kind)).toEqual(['delivery', 'accept']);
    expect(offers[0].template.id).toBe(sample.id);
    expect(residentMemoriesOf(extended, s.progress, 'claire')).toEqual([]);
    s.progress.storyFlags['done:' + sample.id] = true;
    expect(residentMemoriesOf(extended, s.progress, 'claire')).toMatchObject([{ beatId, prop: 'routeMap' }]);
    expect(residentMemoriesOf(extended, s.progress, 'iris')).toEqual([]);
  });

  it('重新打开同一角色只从完成标记还原每位居民各自的回忆，不能提前读到下一条', () => {
    const s = freshSave(content);
    const read = (id: string) => residentMemoriesOf(content, structuredClone(s.progress), id).map(m => m.en);
    expect(read('claire')).toEqual([]);
    s.progress.storyFlags['done:story74_first_walk'] = true;
    expect(read('claire')).toEqual(['Look at the star!']);
    expect(read('leo')).toEqual([]);
    expect(read('iris')).toEqual([]);
    s.progress.storyFlags['done:story74_apple'] = true;
    s.progress.storyFlags['done:story74_ribbon'] = true;
    expect(read('leo')).toEqual(['The apple is red.']);
    expect(read('iris')).toEqual(['I like this bow.']);
    expect(read('claire')).toEqual(['Look at the star!']);
    s.progress.storyFlags['done:story74_home_light'] = true;
    expect(read('claire')).toEqual(['Look at the star!', 'The light is on.']);
    expect(residentMemoriesOf(content, undefined, 'claire')).toEqual([]);
  });

  it.each(['offline', 'pending', 'rejected', 'leave', 'switch', 'confirmed'])('尾声只跟随真实交付回执 · %s', async outcome => {
    const s = freshSave(content);
    s.profile.lastScene = 'town';
    const q = accept(s, 'story74_first_walk');
    advanceQuest(q, s, content, { type: 'interact', key: 'town:fountain:observe' });
    const key = 'done:' + q.templateId;
    const scene = storyScene();
    const show = vi.spyOn(epilogue, 'showResidentEpilogue').mockReturnValue(true);
    vi.spyOn(feedback, 'toast').mockImplementation(() => {});
    vi.spyOn(labels, 'bilingual').mockReturnValue({} as HTMLElement);
    const confirmedProgress = structuredClone(s.progress);
    const flush = vi.fn(async () => {
      if (outcome === 'pending') return false;
      // Draining a rejected command also completes the batch, but with no done flag.
      if (outcome !== 'rejected') confirmedProgress.storyFlags[key] = true;
      if (outcome === 'leave') scene.runtime.scope.dispose();
      if (outcome === 'switch') session.sessionGeneration++;
      return true;
    });
    const session = {
      s, content, sessionGeneration: 1, hasProfile: true, speakPrompt: vi.fn(),
      play: { mapId: 'town', online: outcome !== 'offline', pump: { flush }, confirmedProgress },
      emit: vi.fn(async () => { s.progress.storyFlags[key] = true; return true; }),
    };
    const action = residentQuestActions(session as unknown as Game, 'town', 'claire', scene)[0];
    await action.onClick();
    await action.onClick();
    expect(session.emit).toHaveBeenCalledExactlyOnceWith({ type: 'talk', npc: 'claire' });
    expect(flush).toHaveBeenCalledTimes(outcome === 'offline' ? 0 : 1);
    expect(show).toHaveBeenCalledTimes(outcome === 'confirmed' ? 1 : 0);
    if (outcome === 'confirmed') {
      expect(show).toHaveBeenCalledWith(scene, 'claire', expect.objectContaining({ prop: 'routeMap' }));
      expect(session.speakPrompt).toHaveBeenCalledExactlyOnceWith('Look at the star!');
    } else expect(session.speakPrompt).not.toHaveBeenCalled();
    scene.runtime.scope.dispose();
  });

  it('居民菜单只有明确点交付才发送一次交谈，换图、换角色、过期选项均不能提交', () => {
    const s = freshSave(content);
    s.profile.lastScene = 'town';
    const session = {
      content, s, sessionGeneration: 1, hasProfile: true, play: { mapId: 'town', confirmedProgress: s.progress },
      do: vi.fn(async () => false), emit: vi.fn(async () => false),
    };
    const scene = storyScene();
    const choices = () => residentQuestActions(session as unknown as Game, 'town', 'claire', scene);
    const fresh = choices();
    const targetId = 'dialogue_claire';
    expect(resolveActivation({ targetId, actions: fresh }).outcome).toBe('panel');
    expect(fresh.map(a => a.id)).toEqual(['quest_accept_story74_first_walk']);
    expect(session.do).not.toHaveBeenCalled();
    expect(session.emit).not.toHaveBeenCalled();
    const expired = choices()[0];
    fresh[0].onClick();
    fresh[0].onClick();
    expect(session.do.mock.calls).toEqual([[{ type: 'startQuest', templateId: 'story74_first_walk' }]]);
    const q = accept(s, 'story74_first_walk');
    expired.onClick();
    expect(session.do).toHaveBeenCalledTimes(1);
    expect(advanceQuest(q, s, content, { type: 'interact', key: 'town:fountain:observe' })).toBe(true);
    const stale = choices()[0];
    session.sessionGeneration++;
    stale.onClick();
    const wrongMap = choices()[0];
    session.play.mapId = 'home';
    wrongMap.onClick();
    session.play.mapId = 'town';
    const replaced = choices()[0];
    q.questId += '_new';
    replaced.onClick();
    const delivery = choices();
    expect(resolveActivation({ targetId, actions: delivery }).outcome).toBe('panel');
    expect(delivery.map(a => a.id)).toEqual(['quest_delivery_story74_first_walk']);
    expect(session.emit).not.toHaveBeenCalled();
    delivery[0].onClick();
    delivery[0].onClick();
    expect(session.emit.mock.calls).toEqual([[{ type: 'talk', npc: 'claire' }]]);
    scene.runtime.scope.dispose();
  });
});
