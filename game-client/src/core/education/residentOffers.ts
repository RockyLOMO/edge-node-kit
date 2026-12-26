import { sameQuestNpc } from '../../../../shared/education/questRules';
import type { Content } from '../content';
import type { QuestRecord, QuestTemplate, SaveData, SceneId } from '../types';
import { canStart, draftOf, questStepScene, stepText } from './quests';

/** 原 5 位居民在小镇上的主题活动（句子已在语音目录登记） */
export const residentTownLines: Readonly<Record<string, { en: string; zh: string; activity?: 'puzzle' | 'sorting' | 'bakery' | 'garden' }>> = {
  claire: { en: 'My magic picture fell apart. Can you help me put it back together?', zh: '我的魔法小镇拼图散啦！能帮我拼好吗？', activity: 'puzzle' },
  ethan: { en: 'Fresh donuts are ready! Walk over to Magic Bakery anytime.', zh: '香甜的甜甜圈出炉啦！随时走进魔法屋一起做点心吧。', activity: 'bakery' },
  anna: { en: 'My hair clips are all mixed up. Can you help me tidy up?', zh: '我的发卡和小玩具混在一起啦，能帮我整理吗？', activity: 'sorting' },
  lily: { en: 'The flowers look lovely today! Let’s make a bouquet pattern.', zh: '今天花园里的花开得好美！一起来排规律花束吧。', activity: 'garden' },
  princess: { en: 'Starlight Bank is right here! You can exchange coins and save for interest.', zh: '星光银行就在旁边！可以在这里等额换币或存钱生息哦。' },
};

export interface ResidentQuestOffer {
  kind: 'delivery' | 'continue' | 'accept';
  template: QuestTemplate;
  en: string;
  zh: string;
}

function isDelivery(content: Content, save: SaveData, q: QuestRecord, npcId: string): boolean {
  if (q.status !== 'active') return false;
  const t = content.templates.get(q.templateId);
  if (!t || q.stepIndex !== t.steps.length - 1 || t.steps[q.stepIndex]?.type !== 'talk') return false;
  const step = draftOf(q, save, content)?.steps[q.stepIndex];
  return step?.type === 'talk' && step.stepId === q.stepId && sameQuestNpc(step.npc, npcId);
}

export function hasResidentDelivery(content: Content, save: SaveData, npcId: string): boolean {
  return save.quests.some(q => isDelivery(content, save, q, npcId));
}

export function hasObservation(content: Content, save: SaveData, mapId: SceneId, key: string): boolean {
  return save.quests.some(q => {
    if (q.status !== 'active') return false;
    const step = content.templates.get(q.templateId)?.steps[q.stepIndex];
    return step?.type === 'interact' && step.stepId === q.stepId && step.mapId === mapId && step.key === key;
  });
}

/** 先交付，再给当前步骤的提示，最后给可接任务。工作和聊天入口由调用方接在后面。 */
export function residentQuestOffers(
  content: Content, save: SaveData, mapId: SceneId, npcId: string,
): ResidentQuestOffer[] {
  const result: ResidentQuestOffer[] = [];
  const templates = content.questCatalog.byNpc.get(npcId);
  if (!templates) return result;
  for (const template of templates) {
    if (!template.chainId || template.kind !== 'story') continue;
    const q = save.quests.find(q => q.status === 'active' && q.templateId === template.id);
    if (q) {
      const delivery = isDelivery(content, save, q, npcId);
      if (delivery && questStepScene(q, save, content) !== mapId) continue;
      const [en, zh] = stepText(q, save, content).split(' / ');
      result.push({ kind: delivery ? 'delivery' : 'continue', template, en: en || 'Next step', zh: zh || template.title });
    } else if (template.steps.some(step => step.type === 'talk' && sameQuestNpc(step.npc, npcId) && step.mapId === mapId)
        && canStart(template, save, content).ok) {
      result.push({ kind: 'accept', template, en: template.stepTexts?.[0]?.split(' / ')[0] || 'Start Story', zh: template.title });
    }
  }
  const rank = { delivery: 0, continue: 1, accept: 2 };
  return result.sort((a, b) => rank[a.kind] - rank[b.kind]);
}
