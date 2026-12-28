/**
 * 任务/故事/心愿引擎（与 game-client/src/core/education/quests.ts、progress.ts 和 rules.ts 的
 * settle/applyEvent/completeQuest 同口径；仅使用服务端可信内容目录与角色存档）。
 *
 * 74 号 §2C T00e：前置 canStart、$参数替换、步骤事件匹配、状态转移主循环、subjectOf、列表排序与 stepId 同步
 * 统一复用 shared/education/questRules.ts 纯规则；本文件只保留服务端边界的随机参数池、居民造型、学习记录与奖励发放。
 */
import { getEquippedBags } from '../../../../shared/inventory/inventory.ts';
import {
  advanceQuestRecord,
  canStartQuest,
  commitQuestCursor,
  orderQuestRecords,
  questSubjectOf,
  substituteParams,
  syncQuestStepId,
  type MutableQuestProgress,
  type QuestEventSpec,
  type QuestStepSpec,
  type QuestTemplateSpec,
} from '../../../../shared/education/questRules.ts';
import {
  contentCategoryOf,
  contentItem,
  contentPetAction,
  contentPetDef,
  contentSceneUnlocked,
  englishSkillIds,
  type GameContent,
} from './content.ts';
import { ProgressIntentError } from './errors.ts';
import { recordLearning } from './learning.ts';
import { bump, evaluateMilestones, evaluateStickers, gardenReady } from './progress.ts';
import { hashSeed, Rng } from './rng.ts';
import { physicalOfSave, newEntityId, type AnyRecord } from './state.ts';
import { grantReward } from './wallet.ts';

export interface QuestDraft {
  template: AnyRecord;
  npc: string;
  params: Record<string, string>;
  steps: (AnyRecord & QuestStepSpec)[];
  title: string;
}

export function subjectOutfit(save: AnyRecord, subject: string, content: GameContent): Record<string, string> {
  if (subject !== 'self') {
    const npc = content.npcs.get(subject);
    if (npc) {
      const saved = save.npcs.outfits?.[subject];
      const base = npc.look?.outfit;
      return (saved ?? base ?? {}) as Record<string, string>;
    }
  }
  return (save.profile.outfit ?? {}) as Record<string, string>;
}

export function displayOf(value: string, key: string, content: GameContent): string {
  switch (key) {
    case 'npc':
      return content.npcs.get(value)?.name ?? value;
    case 'action':
      return contentPetAction(content, value)?.label ?? value;
    case 'recipe':
    case 'recipe2':
      return content.recipes.get(value)?.name ?? value;
    case 'topping':
      return content.ingredients.get(value)?.zh ?? value;
    case 'furniture':
      return content.furniture.get(value)?.name ?? value;
    case 'background':
      return content.photoBackgrounds.find((item) => item.id === value)?.name ?? value;
    default:
      return contentItem(content, value)?.zh ?? value;
  }
}

export function resolveText(text: string, params: Record<string, string>, save: AnyRecord, content: GameContent): string {
  return text.replace(/\{(\w+)\}/g, (match, token: string) => {
    if (token === 'petName') return String(save.pet?.name ?? '');
    const base = token.replace(/(Name|Label)$/, '');
    const value = params[token] ?? params[base];
    if (value === undefined) return match;
    return displayOf(value, base, content);
  });
}

export function npcPoolOf(template: AnyRecord, content: GameContent): string[] {
  if (Array.isArray(template.npcPool)) return template.npcPool.map(String);
  const list = Array.isArray(content.raw.npcs.npcs) ? content.raw.npcs.npcs : [];
  return list.filter((npc: AnyRecord) => npc.role !== 'guide' && npc.questPool !== false).map((npc: AnyRecord) => String(npc.id));
}

function candidates(
  pick: AnyRecord,
  template: AnyRecord,
  save: AnyRecord,
  content: GameContent,
  sofar: Record<string, string>,
): string[] {
  switch (pick.pool) {
    case 'npc':
      return npcPoolOf(template, content);
    case 'item': {
      let list: AnyRecord[] = (content.raw.items.items ?? []).filter((item: AnyRecord) => item.slot !== 'petAcc' && !item.none);
      if (pick.slot) list = list.filter((item) => item.slot === pick.slot);
      if (Array.isArray(pick.slots) && pick.slots.length) list = list.filter((item) => pick.slots.includes(item.slot));
      if (pick.withColor) {
        const colorWords = new Set<string>(
          (content.raw.skills.words ?? []).filter((word: AnyRecord) => word.theme === 'color').map((word: AnyRecord) => String(word.id)),
        );
        list = list.filter((item) => Array.isArray(item.words) && item.words.some((word: string) => colorWords.has(word)));
      }
      if (pick.category) list = list.filter((item) => contentCategoryOf(String(item.slot)) === pick.category);
      if (pick.owned) list = list.filter((item) => save.inventory.ownedItems.includes(item.id));
      if (pick.priceMax !== undefined) list = list.filter((item) => Number(item.price) <= Number(pick.priceMax));
      if (pick.excludeWorn) {
        const worn = subjectOutfit(save, pick.wornBy === 'self' ? 'self' : sofar.npc ?? template.npc ?? 'self', content);
        list = list.filter((item) => worn[item.slot as string] !== item.id);
      }
      return list.map((item) => String(item.id));
    }
    case 'recipe': {
      let list: AnyRecord[] = content.raw.recipes.recipes ?? [];
      if (pick.known !== undefined) list = list.filter((recipe) => save.inventory.recipes.includes(recipe.id) === pick.known);
      if (pick.priceMax !== undefined) list = list.filter((recipe) => Number(recipe.price) <= Number(pick.priceMax));
      if (pick.priceMin !== undefined) list = list.filter((recipe) => Number(recipe.price) >= Number(pick.priceMin));
      return list.map((recipe) => String(recipe.id));
    }
    case 'topping':
      return [...content.toppings];
    case 'furniture': {
      const rooms: string[] = Array.isArray(pick.rooms) ? pick.rooms.map(String) : ['home'];
      let list: AnyRecord[] = (content.raw.items.furniture ?? []).filter(
        (item: AnyRecord) => Array.isArray(item.rooms) && item.rooms.some((room: string) => rooms.includes(room)),
      );
      if (pick.flag === 'canHoldPet') list = list.filter((item) => Boolean(item.canHoldPet));
      if (pick.paid) list = list.filter((item) => Number(item.price) > 0);
      const owned = new Set((save.inventory.furniture as AnyRecord[]).map((item) => item.furnitureId));
      list = list.filter((item) => owned.has(item.id));
      if (pick.placed) {
        const keys = rooms.map((room) => `${save.profile.characterId}:${room}`);
        const placedIds = new Set(
          (save.rooms as AnyRecord[])
            .filter((room) => keys.includes(room.roomId))
            .flatMap((room) => (room.furniture as AnyRecord[]).map((item) => item.furnitureId)),
        );
        list = list.filter((item) => placedIds.has(item.id));
      }
      return list.map((item) => String(item.id));
    }
    case 'list':
      return Array.isArray(pick.values) ? pick.values.map(String) : [];
    case 'petAction': {
      const allowed = contentPetDef(content, String(save.pet.kind))?.actions ?? [];
      return (Array.isArray(pick.values) ? pick.values : []).filter(
        (action: string) => allowed.includes(action) && save.pet.unlockedActions.includes(action),
      );
    }
    case 'background':
      return content.photoBackgrounds.map((item) => String(item.id));
    default:
      return [];
  }
}

export function resolveParams(template: AnyRecord, rng: Rng, save: AnyRecord, content: GameContent): Record<string, string> | null {
  const params: Record<string, string> = {};
  for (const param of template.params ?? []) {
    const pick = param.pick ?? {};
    const exclude = new Set<string>(
      (Array.isArray(pick.distinct) ? pick.distinct : [])
        .map((entry: string) => (entry.startsWith('$') ? params[entry.slice(1)] : entry))
        .filter((entry: unknown): entry is string => typeof entry === 'string' && entry.length > 0),
    );
    const takenSlots = new Set<string>();
    for (const name of pick.distinctSlots ?? []) {
      const id = typeof name === 'string' && name.startsWith('$') ? params[name.slice(1)] : '';
      const slot = id ? contentItem(content, id)?.slot : undefined;
      if (slot) takenSlots.add(String(slot));
    }
    const list = candidates(pick, template, save, content, params).filter((candidate) => {
      if (exclude.has(candidate)) return false;
      const slot = contentItem(content, candidate)?.slot;
      return !(slot && takenSlots.has(String(slot)));
    });
    if (!list.length) return null;
    params[param.name] = list[Math.floor(rng.next() * list.length)];
  }
  return params;
}

export function instantiate(template: AnyRecord, params: Record<string, string>, save: AnyRecord, content: GameContent): QuestDraft {
  const npc = String(template.npc ?? params.npc ?? '');
  const textParams = params.npc === undefined && npc ? { ...params, npc } : params;
  const steps = substituteParams(Array.isArray(template.steps) ? template.steps : [], params) as (AnyRecord & QuestStepSpec)[];
  const title = resolveText(String(template.title ?? ''), textParams, save, content);
  return { template, npc, params, steps, title };
}

export function draftOf(quest: AnyRecord, save: AnyRecord, content: GameContent): QuestDraft | null {
  const template = content.templates.get(String(quest.templateId));
  if (!template) return null;
  return instantiate(template, (quest.params ?? {}) as Record<string, string>, save, content);
}

export function makeQuestRecord(
  draft: QuestDraft,
  save: AnyRecord,
  seed: string,
  doneSteps: number,
  now: number,
  questId: string,
): AnyRecord {
  const steps = Array.isArray(draft.steps) ? draft.steps : [];
  const record: AnyRecord = {
    questId,
    characterId: String(save.profile.characterId),
    templateId: String(draft.template.id),
    kind: draft.template.kind,
    title: String(draft.title ?? '').slice(0, 160),
    scene: String(draft.template.scene ?? ''),
    npc: draft.npc,
    params: { ...draft.params },
    seed: hashSeed(seed),
    stepIndex: Math.max(0, Math.min(doneSteps, steps.length)),
    stepState: { done: [], flag: false },
    cooked: [],
    status: 'active',
    createdAt: now,
  };
  syncQuestStepId(record, steps);
  return record;
}

export function canStart(template: AnyRecord, save: AnyRecord, content: GameContent): { ok: boolean; reason?: string } {
  return canStartQuest({
    template: template as AnyRecord & QuestTemplateSpec,
    quests: Array.isArray(save.quests) ? save.quests : [],
    storyFlags: isStoryFlags(save.progress?.storyFlags) ? save.progress.storyFlags : {},
    maxActiveWishes: Number(content.economy?.maxActiveWishes) || 3,
    sceneUnlocked: (sceneId) => contentSceneUnlocked(content, sceneId, save.progress.unlocks),
  });
}

function isStoryFlags(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function subjectOf(step: AnyRecord, quest: AnyRecord): string {
  return questSubjectOf(step, quest);
}

function evalDressItems(step: AnyRecord, quest: AnyRecord, state: AnyRecord, save: AnyRecord, content: GameContent): boolean {
  const subject = subjectOf(step, quest);
  const outfit = subjectOutfit(save, subject, content);
  const items: string[] = Array.isArray(step.items) ? step.items.map(String) : [];
  state.done = items.filter((id) => {
    const item = contentItem(content, id);
    if (!item || item.slot === 'petAcc' || outfit[item.slot] !== id) return false;
    if (item.slot !== 'bag' || subject !== 'self') return true;
    return getEquippedBags(physicalOfSave(save)).some((bag) => bag.skinId === id);
  });
  return state.done.length === items.length;
}

/**
 * 推进一个任务记录。不给 event 时只按持久化状态检查（换装、发现）；
 * 一个事件对同一任务最多推进一步，活动 stepId 始终与权威 stepIndex 同步。
 * currentMap 仅由掌握权威地图的调用方传入（eventIntents / 切图），未传时不把 mapId 步骤当成已在该地图完成。
 */
export function advanceQuest(quest: AnyRecord, save: AnyRecord, content: GameContent, event?: AnyRecord, currentMap?: string): boolean {
  if (quest.status !== 'active') {
    syncQuestStepId(quest, []);
    return false;
  }
  const draft = draftOf(quest, save, content);
  if (!draft) {
    quest.status = 'skipped';
    delete quest.stepId;
    return true;
  }
  return advanceQuestRecord({
    quest: quest as AnyRecord & MutableQuestProgress,
    steps: draft.steps,
    event: event as (AnyRecord & QuestEventSpec) | undefined,
    currentMap,
    evalStateStep: (step, state) => {
      if (step.type === 'dress' && Array.isArray(step.items) && step.items.length) {
        return evalDressItems(step, quest, state, save, content);
      }
      if (step.type === 'find') {
        state.flag = save.progress.discovered.includes(step.discovery);
        return state.flag;
      }
      return undefined;
    },
  });
}

function completeQuest(save: AnyRecord, quest: AnyRecord, content: GameContent, now: number): void {
  const template = content.templates.get(String(quest.templateId));
  quest.status = 'claimed';
  delete quest.stepId;
  if (!template) return;
  if (quest.kind !== 'wish') save.progress.storyFlags[`done:${template.id}`] = true;
  else bump(save.progress, 'wishes');
  if (template.learning?.from === 'preposition') {
    const step = draftOf(quest, save, content)?.steps.find((entry) => entry.type === 'petPlace');
    if (step && step.type === 'petPlace' && typeof step.furniture === 'string' && typeof step.relation === 'string') {
      const furniture = content.furniture.get(step.furniture);
      const words: string[] = furniture && Array.isArray(furniture.words) ? furniture.words : [];
      recordLearning(
        save.learning,
        [`en.word.${step.relation}`, `en.word.${save.pet.kind}`, ...words.map((word) => `en.word.${word}`)],
        'independent',
        now,
        '方位小游戏',
      );
    }
  }
  if (template.learning?.from === 'targets') {
    const step = draftOf(quest, save, content)?.steps.find(
      (entry) => entry.type === 'dress' && Array.isArray(entry.items) && entry.items.length && subjectOf(entry, quest) === 'self',
    );
    if (step && step.type === 'dress' && Array.isArray(step.items)) {
      const hinted = save.progress.storyFlags[`questhint:${quest.questId}`] === true;
      delete save.progress.storyFlags[`questhint:${quest.questId}`];
      recordLearning(
        save.learning,
        step.items.flatMap((id: string) => englishSkillIds(content, id)),
        hinted ? 'hinted' : 'independent',
        now,
        String(quest.title ?? ''),
      );
    }
  }
  grantReward(save, content, `quest:${quest.questId}`, template.reward, String(quest.title ?? ''), String(quest.questId));
}

export function startQuestInternal(
  save: AnyRecord,
  template: AnyRecord,
  seed: string,
  doneSteps: number,
  content: GameContent,
  now: number,
): AnyRecord {
  const params = resolveParams(template, new Rng(seed), save, content);
  if (!params) throw new ProgressIntentError('QUEST_PARAMS', '这个心愿暂时生成不了，换一个试试吧');
  const draft = instantiate(template, params, save, content);
  const quest = makeQuestRecord(draft, save, seed, doneSteps, now, newEntityId('q', now));
  if (template.kind !== 'story') save.progress.wishCursor = (Number(save.progress.wishCursor) || 0) + 1;
  save.progress.storyFlags[`started:${template.id}`] = true;
  (save.quests as AnyRecord[]).push(quest);
  for (const step of draft.steps.slice(quest.stepIndex)) {
    if (step.type !== 'buy') break;
    let allOwned = true;
    const ownedItem = (id: string): boolean => {
      const item = contentItem(content, id);
      return Boolean(item && (item.none || save.inventory.ownedItems.includes(id)));
    };
    if (step.kind === 'item') {
      allOwned = (content.raw.items.items ?? []).every((item: AnyRecord) => Number(item.price) > Number(step.maxPrice ?? 0) || ownedItem(item.id));
    } else if (step.kind === 'furniture') {
      const owned = new Set((save.inventory.furniture as AnyRecord[]).map((item) => item.furnitureId));
      allOwned = (content.raw.items.furniture ?? []).every((item: AnyRecord) => Number(item.price) > Number(step.maxPrice ?? 0) || owned.has(item.id));
    } else {
      allOwned = (content.raw.items.roomThemes ?? []).every(
        (theme: AnyRecord) => Number(theme.price) > Number(step.maxPrice ?? 0) || save.inventory.ownedThemes.includes(theme.id),
      );
    }
    if (!allOwned) break;
    if (quest.stepIndex < draft.steps.length) quest.stepIndex += 1;
  }
  commitQuestCursor(quest, draft.steps);
  advanceQuest(quest, save, content);
  return quest;
}

function syncUnlocks(save: AnyRecord): boolean {
  if (save.progress.unlocks.includes('garden') || !gardenReady(save.progress.visited)) return false;
  save.progress.unlocks.push('garden');
  return true;
}

export function orderQuests(quests: AnyRecord[]): AnyRecord[] {
  return orderQuestRecords(quests);
}

/** 可选作用域：只对满足条件的任务记录执行推进/完成；缺省等价于全部任务。 */
export type QuestScope = (quest: AnyRecord) => boolean;

export function settle(save: AnyRecord, content: GameContent, now: number, scope?: QuestScope, currentMap?: string): void {
  const eligible = (quest: AnyRecord): boolean => !scope || scope(quest);
  for (let guard = 0; guard < 24; guard++) {
    let changed = false;
    if (syncUnlocks(save)) changed = true;
    for (const quest of save.quests as AnyRecord[]) {
      if (!eligible(quest)) continue;
      if (advanceQuest(quest, save, content, undefined, currentMap)) changed = true;
    }
    for (const quest of save.quests as AnyRecord[]) {
      if (!eligible(quest)) continue;
      if (quest.status === 'completed') {
        completeQuest(save, quest, content, now);
        changed = true;
      }
    }
    if (scope) {
      // 作用域模式只移除本次实际结算的已非 active 记录，其他任务保持原状态。
      save.quests = (save.quests as AnyRecord[]).filter((quest) => !eligible(quest) || quest.status === 'active');
    } else {
      save.quests = (save.quests as AnyRecord[]).filter((quest) => quest.status === 'active');
    }
    for (const template of content.raw.quests.templates ?? []) {
      if (!template.autoStart || save.progress.storyFlags[`started:${template.id}`]) continue;
      if (!canStart(template, save, content).ok) continue;
      startQuestInternal(save, template, `${template.id}:${save.profile.characterId}`, 0, content, now);
      changed = true;
    }
    orderQuests(save.quests as AnyRecord[]);
    if (evaluateStickers(save, content).length) changed = true;
    if (evaluateMilestones(save, content).length) changed = true;
    if (!changed) break;
  }
}

export function applyEvent(
  save: AnyRecord,
  event: AnyRecord,
  content: GameContent,
  _now: number,
  scope?: QuestScope,
  currentMap?: string,
): void {
  const progress = save.progress;
  let consumed = false;
  switch (event.type) {
    case 'visit':
      progress.visited[event.scene] = (Number(progress.visited[event.scene]) || 0) + 1;
      break;
    case 'dress':
      bump(progress, 'dressChanges');
      break;
    case 'place':
      bump(progress, 'placed');
      break;
    case 'cook':
      bump(progress, 'cooks');
      if (content.recipes.has(event.recipe) && !save.inventory.recipes.includes(event.recipe)) {
        save.inventory.recipes.push(event.recipe);
      }
      break;
    case 'serve':
      if (event.scene === 'boutique') bump(progress, 'customersServed');
      break;
    case 'buy':
      if (event.kind === 'item') bump(progress, 'bought');
      break;
    case 'photo':
      bump(progress, 'photos');
      break;
    case 'pet':
      bump(progress, 'petActions');
      break;
    case 'catwalk':
      bump(progress, 'catwalks');
      break;
    case 'talk':
      if (content.npcs.has(event.npc)) {
        save.npcs.friendship[event.npc] = (Number(save.npcs.friendship[event.npc]) || 0) + 1;
      }
      break;
    case 'interact':
      if (event.key === 'weather:rainy') bump(progress, 'rainPlayed');
      else if (event.key === 'time:night') bump(progress, 'nightPlayed');
      break;
    case 'find': {
      const def = content.discoveries.find((item) => item.id === event.discovery);
      if (def && !progress.discovered.includes(def.id)) {
        progress.discovered.push(def.id);
        bump(progress, 'discoveries');
        const discovery = content.economy?.discovery;
        const coins = Number(discovery?.coins) || 0;
        grantReward(
          save,
          content,
          `find:${def.id}`,
          { coins: [coins, coins], stars: Number(discovery?.stars) || 0 },
          '隐藏星星',
        );
      }
      break;
    }
    case 'harvest':
      bump(progress, 'harvests');
      break;
    case 'work':
      if (event.orderId) {
        const key = `workev:${event.shop}:${event.orderId}`;
        if (progress.claimedEventIds.includes(key)) consumed = true;
        else progress.claimedEventIds.push(key);
      }
      break;
    case 'pay':
    case 'petPlace':
      break;
    default:
      break;
  }
  if (!consumed) {
    for (const quest of save.quests as AnyRecord[]) {
      if (scope && !scope(quest)) continue;
      advanceQuest(quest, save, content, event, currentMap);
    }
  }
}

export function questHasCookStepFor(
  save: AnyRecord,
  quest: AnyRecord,
  content: GameContent,
  recipe: string,
  toppings: readonly string[],
): boolean {
  const draft = draftOf(quest, save, content);
  if (!draft) return false;
  for (const step of draft.steps.slice(Number(quest.stepIndex) || 0)) {
    if (step.type !== 'cook') continue;
    if (!step.any && step.recipe !== undefined && step.recipe !== recipe) continue;
    if (Array.isArray(step.toppings) && step.toppings.some((t: string) => !toppings.includes(t))) continue;
    if (step.distinct && Array.isArray(quest.cooked) && quest.cooked.includes(recipe)) continue;
    return true;
  }
  return false;
}
