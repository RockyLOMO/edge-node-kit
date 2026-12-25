/**
 * 任务引擎：参数解析 → 实例化 → 白名单步骤校验 → 完成。
 * 运行时只认识下面这些步骤类型，内容 JSON 里写不了可执行代码。
 */
import type { Content } from '../content';
import { resolveEffectiveNpcLook } from '../actor/humanLooks';
import { physicalOfSave } from '../inventory/inventory';
import { worldClock } from '../scene/clock/worldClock';
import { getEquippedBags } from '../../../../shared/inventory/inventory';
import type {
  EnglishTarget,
  GameEvent,
  Look,
  Outfit,
  ParamPick,
  PetActionId,
  QuestRecord,
  QuestTemplate,
  SaveData,
  Slot,
  StepDef,
  StepState,
} from '../types';
import { FLOWER_IDS, PLAY_QUEST_SCENES } from '../types';
import { Rng, hashSeed, makeId } from '../rng';
import { roomKey, findFreeSpot, HOME_MIN_COL, HOME_MAX_COL } from '../home/room';
import { storyDone } from './progress';

type Json = string | number | boolean | null | Json[] | { [k: string]: Json };

/** 把步骤 / 文案里的 $参数 替换成具体值 */
function substitute<T>(value: T, params: Record<string, string>): T {
  if (typeof value === 'string') {
    return (value.startsWith('$') ? (params[value.slice(1)] ?? value) : value) as unknown as T;
  }
  if (Array.isArray(value)) return value.map((v) => substitute(v, params)) as unknown as T;
  if (value !== null && typeof value === 'object') {
    const out: Record<string, Json> = {};
    for (const [k, v] of Object.entries(value as Record<string, Json>)) out[k] = substitute(v, params);
    return out as unknown as T;
  }
  return value;
}

export function subjectOutfit(save: SaveData, subject: string, content: Content, nowMs: number = worldClock.now()): Outfit {
  if (subject !== 'self') {
    const npc = content.npcs.get(subject);
    if (npc) {
      if (npc.species === 'human') {
        const resolved = resolveEffectiveNpcLook(content, subject, save, nowMs);
        if (resolved) return resolved.look.outfit;
      }
      return save.npcs.outfits[subject] ?? npc.look.outfit;
    }
  }
  return save.profile.outfit;
}

export function subjectLook(save: SaveData, subject: string, content: Content, nowMs: number = worldClock.now()): Look {
  if (subject === 'self') return { appearance: save.profile.appearance, outfit: save.profile.outfit };
  const npc = content.npcs.get(subject);
  if (!npc) return { appearance: save.profile.appearance, outfit: save.profile.outfit };
  if (npc.species === 'human') {
    const resolved = resolveEffectiveNpcLook(content, subject, save, nowMs);
    if (resolved) return resolved.look;
  }
  return { appearance: npc.look.appearance, outfit: save.npcs.outfits[subject] ?? npc.look.outfit };
}

export function displayOf(value: string, key: string, content: Content): string {
  switch (key) {
    case 'npc':
      return content.npcs.get(value)?.name ?? value;
    case 'action':
      return content.petAction(value)?.label ?? value;
    case 'recipe':
    case 'recipe2':
      return content.recipes.get(value)?.name ?? value;
    case 'topping':
      return content.ingredients.get(value)?.zh ?? value;
    case 'furniture':
      return content.furniture.get(value)?.name ?? value;
    case 'background':
      return content.background(value)?.name ?? value;
    default:
      return content.item(value)?.zh ?? value;
  }
}

/** 文案里的 {npc} {recipeName} {petName} 等占位符替换为可读名称 */
export function resolveText(text: string, params: Record<string, string>, save: SaveData, content: Content): string {
  return text.replace(/\{(\w+)\}/g, (m, token: string) => {
    if (token === 'petName') return save.pet.name;
    const base = token.replace(/(Name|Label)$/, '');
    const value = params[token] ?? params[base];
    if (value === undefined) return m;
    return displayOf(value, base, content);
  });
}

/** 模板的居民池：模板自己给了 npcPool 就用它，否则是进随机心愿的全部居民 */
export function npcPoolOf(template: QuestTemplate, content: Content): string[] {
  // 41 号：日程型居民（questPool: false）按时刻出现在固定地点，不进随机心愿池
  return template.npcPool ?? content.raw.npcs.npcs.filter((n) => n.role !== 'guide' && n.questPool !== false).map((n) => n.id);
}

function candidates(
  pick: ParamPick,
  template: QuestTemplate,
  save: SaveData,
  content: Content,
  sofar: Record<string, string>,
): string[] {
  switch (pick.pool) {
    case 'npc':
      return npcPoolOf(template, content);
    case 'item': {
      let list = content.raw.items.items.filter((i) => i.slot !== 'petAcc' && !i.none);
      if (pick.slot) list = list.filter((i) => i.slot === pick.slot);
      // 43 号 H12：只在这几个槽位里挑；只挑带颜色词的（「颜色 + 衣物」指令）
      if (pick.slots?.length) list = list.filter((i) => pick.slots!.includes(i.slot));
      if (pick.withColor) {
        const colorWords = new Set(content.raw.skills.words.filter((w) => w.theme === 'color').map((w) => w.id));
        list = list.filter((i) => i.words.some((w) => colorWords.has(w)));
      }
      if (pick.category) list = list.filter((i) => content.categoryOf(i.slot) === pick.category);
      if (pick.owned) list = list.filter((i) => save.inventory.ownedItems.includes(i.id));
      const priceMax = pick.priceMax;
      if (priceMax !== undefined) list = list.filter((i) => i.price <= priceMax);
      if (pick.excludeWorn) {
        // 目标不能是对方身上已经穿着的，否则任务一出现就已经完成
        // （43 号 H12：主角自己的换装心愿比的是主角身上的造型，不是任务里那位居民）
        const worn = subjectOutfit(save, pick.wornBy === 'self' ? 'self' : sofar.npc ?? template.npc ?? 'self', content);
        list = list.filter((i) => worn[i.slot as Slot] !== i.id);
      }
      return list.map((i) => i.id);
    }
    case 'recipe': {
      let list = content.raw.recipes.recipes;
      if (pick.known !== undefined) {
        list = list.filter((r) => save.inventory.recipes.includes(r.id) === pick.known);
      }
      const priceMax = pick.priceMax;
      const priceMin = pick.priceMin;
      if (priceMax !== undefined) list = list.filter((r) => r.price <= priceMax);
      if (priceMin !== undefined) list = list.filter((r) => r.price >= priceMin);
      return list.map((r) => r.id);
    }
    case 'topping':
      return [...content.raw.recipes.toppings];
    case 'furniture': {
      const rooms = pick.rooms ?? ['home'];
      let list = content.raw.items.furniture.filter((f) => f.rooms.some((r) => rooms.includes(r)));
      if (pick.flag === 'canHoldPet') list = list.filter((f) => f.canHoldPet);
      if (pick.paid) list = list.filter((f) => f.price > 0);
      const owned = new Set(save.inventory.furniture.map((f) => f.furnitureId));
      list = list.filter((f) => owned.has(f.id));
      if (pick.placed) {
        const keys = rooms.map((r) => roomKey(save.profile.characterId, r));
        const placedIds = new Set(
          save.rooms.filter((r) => keys.includes(r.roomId)).flatMap((r) => r.furniture.map((p) => p.furnitureId)),
        );
        list = list.filter((f) => placedIds.has(f.id));
      }
      return list.map((f) => f.id);
    }
    case 'list':
      return [...(pick.values ?? [])];
    case 'petAction': {
      const allowed = content.petDef(save.pet.kind)?.actions ?? [];
      return (pick.values ?? []).filter((a) => allowed.includes(a as PetActionId) && save.pet.unlockedActions.includes(a));
    }
    case 'background':
      return content.raw.scenes.photoBackgrounds.map((b) => b.id);
  }
}

/** 解析模板参数；任何一个参数没有可选值就返回 null（这个模板现在不适用） */
export function resolveParams(
  template: QuestTemplate,
  rng: Rng,
  save: SaveData,
  content: Content,
): Record<string, string> | null {
  const params: Record<string, string> = {};
  for (const p of template.params ?? []) {
    const exclude = new Set(
      (p.pick.distinct ?? [])
        .map((d) => (d.startsWith('$') ? params[d.slice(1)] : d))
        .filter((d): d is string => !!d),
    );
    // 43 号 H12：别的参数已经挑走的槽位不再重复（两件东西要能同时穿在身上）
    const takenSlots = new Set<string>();
    for (const name of p.pick.distinctSlots ?? []) {
      const id = name.startsWith('$') ? params[name.slice(1)] : '';
      const slot = id ? content.item(id)?.slot : undefined;
      if (slot) takenSlots.add(slot);
    }
    const list = candidates(p.pick, template, save, content, params).filter((c) => {
      if (exclude.has(c)) return false;
      const slot = content.item(c)?.slot;
      return !(slot && takenSlots.has(slot));
    });
    if (!list.length) return null;
    params[p.name] = list[Math.floor(rng.next() * list.length)];
  }
  return params;
}

export interface QuestDraft {
  template: QuestTemplate;
  npc: string;
  params: Record<string, string>;
  steps: StepDef[];
  texts: string[];
  title: string;
}

export function instantiate(template: QuestTemplate, params: Record<string, string>, save: SaveData, content: Content): QuestDraft {
  const npc = template.npc ?? params.npc ?? '';
  // 文案里的 {npc}：模板写死了居民、又没有 npc 参数时（43 号 H17 的 wish_bake_any / wish_market_work）
  // 也要换成这位居民的名字，不能把没替换的占位符显示给孩子
  const textParams = params.npc === undefined && npc ? { ...params, npc } : params;
  return {
    template,
    npc,
    params,
    steps: substitute(template.steps, params),
    texts: (template.stepTexts ?? []).map((t) => resolveText(t, textParams, save, content)),
    title: resolveText(template.title, textParams, save, content),
  };
}

export function draftOf(q: QuestRecord, save: SaveData, content: Content): QuestDraft | null {
  const template = content.templates.get(q.templateId);
  if (!template) return null;
  return instantiate(template, q.params, save, content);
}

function recordFrom(draft: QuestDraft, save: SaveData, seed: string, doneSteps: number, questId: string, now: number): QuestRecord {
  return {
    questId,
    characterId: save.profile.characterId,
    templateId: draft.template.id,
    kind: draft.template.kind,
    title: draft.title,
    scene: draft.template.scene,
    npc: draft.npc,
    params: { ...draft.params },
    seed: hashSeed(seed),
    stepIndex: Math.max(0, Math.min(doneSteps, draft.steps.length)),
    stepState: { done: [], flag: false },
    cooked: [],
    status: 'active',
    createdAt: now,
  };
}

export interface StartCheck {
  ok: boolean;
  reason?: string;
}

/** 这个模板现在能不能开始（前置、重复规则、同时进行的心愿数量） */
export function canStart(template: QuestTemplate, save: SaveData, content: Content): StartCheck {
  const no = (reason: string): StartCheck => ({ ok: false, reason });
  if (template.kind === 'wish') {
    const wishes = save.quests.filter((q) => q.kind === 'wish' && q.status === 'active');
    if (wishes.length >= content.raw.economy.maxActiveWishes) return no('心愿板满了，先完成或换掉一个心愿吧');
    if (wishes.some((q) => q.templateId === template.id)) return no('这个心愿已经在心愿板上啦');
  } else if (template.repeat === 'once') {
    if (storyDone(save.progress, template.id)) return no('这个故事已经完成啦');
    if (save.quests.some((q) => q.templateId === template.id && q.status === 'active')) return no('这个故事正在进行中');
  }
  const scene = content.sceneUnlocked(template.scene, save.progress.unlocks);
  if (!scene.ok) return no(scene.hint);
  for (const step of template.steps) if (step.type === 'activity') {
    const activityScene = content.sceneUnlocked(PLAY_QUEST_SCENES[step.mode], save.progress.unlocks);
    if (!activityScene.ok) return no(activityScene.hint);
  }
  const pre = template.prereq;
  if (pre?.allStories?.some((id) => !storyDone(save.progress, id))) return no('前面的故事还没完成');
  if (pre?.anyStories?.length && !pre.anyStories.some((id) => storyDone(save.progress, id))) return no('前面的故事还没完成');
  return { ok: true };
}

function cheapestUnowned(save: SaveData, content: Content, kind: 'item' | 'furniture' | 'theme', maxPrice: number): number | null {
  let best: number | null = null;
  const consider = (price: number, owned: boolean) => {
    if (!owned && price <= maxPrice && (best === null || price < best)) best = price;
  };
  if (kind === 'item') {
    for (const i of content.raw.items.items) consider(i.price, !!i.none || save.inventory.ownedItems.includes(i.id));
  } else if (kind === 'furniture') {
    const owned = new Set(save.inventory.furniture.map((f) => f.furnitureId));
    for (const f of content.raw.items.furniture) consider(f.price, owned.has(f.id));
  } else {
    for (const t of content.raw.items.roomThemes) consider(t.price, save.inventory.ownedThemes.includes(t.id));
  }
  return best;
}

/**
 * 任务可解性检查：每一步要用的物品 / 食谱 / 家具 / 场景现在都拿得到。
 * 「购买」步骤只要求存在可买的商品——星星币可以通过接单赚到，不会卡死。
 */
export function isQuestSolvable(q: QuestRecord, save: SaveData, content: Content): boolean {
  const draft = draftOf(q, save, content);
  if (!draft) return false;
  for (let i = q.stepIndex; i < draft.steps.length; i++) {
    const step = draft.steps[i];
    switch (step.type) {
      case 'talk':
        if (!content.npcs.has(step.npc)) return false;
        break;
      case 'visit':
      case 'serve': {
        const scene = content.sceneUnlocked(step.scene, save.progress.unlocks);
        if (!scene.ok) return false;
        break;
      }
      case 'place': {
        if (step.furniture) {
          const keys = [roomKey(save.profile.characterId, step.room ?? 'home')];
          if (step.room === undefined) keys.push(roomKey(save.profile.characterId, 'bakery'));
          const placed = save.rooms.filter((r) => keys.includes(r.roomId)).some((r) => r.furniture.some((p) => p.furnitureId === step.furniture));
          const stored = save.inventory.furniture.some((f) => f.furnitureId === step.furniture);
          if (!placed && !stored) return false;
        }
        break;
      }
      case 'dress': {
        if (step.items) {
          for (const id of step.items) {
            const item = content.item(id);
            if (!item || (!item.none && !save.inventory.ownedItems.includes(id))) return false;
          }
        }
        break;
      }
      case 'catwalk': {
        const theme = content.fashionTheme(step.theme);
        if (!theme) return false;
        const bySlot = new Set<string>();
        for (const id of save.inventory.ownedItems) {
          const item = content.item(id);
          if (item && !item.none && item.tags.some((t) => theme.tags.includes(t))) bySlot.add(item.slot);
        }
        if (bySlot.size < theme.need) return false;
        break;
      }
      case 'cook':
        // 食谱不需要提前学会：做一次就学会了
        if (step.recipe ? !content.recipes.has(step.recipe) : !content.raw.recipes.recipes.length) return false;
        break;
      case 'buy':
        if (cheapestUnowned(save, content, step.kind, step.maxPrice ?? Number.MAX_SAFE_INTEGER) === null) return false;
        break;
      case 'pet':
        if (step.actions?.some((a) => !save.pet.unlockedActions.includes(a))) return false;
        break;
      case 'petPlace': {
        const home = save.rooms.find(r => r.roomId === roomKey(save.profile.characterId, 'home'));
        const def = content.furniture.get(step.furniture);
        if (!home || !def?.canHoldPet) return false;
        if (home.furniture.some(p => p.furnitureId === def.id)) break;
        const stored = save.inventory.furniture.some(f => f.furnitureId === def.id &&
          !save.rooms.some(r => r.furniture.some(p => p.instanceId === f.instanceId)));
        if (!stored || !findFreeSpot(content.furniture, home.furniture, def, 0,
          { minCol: HOME_MIN_COL, maxCol: HOME_MAX_COL })) return false;
        break;
      }
      case 'pay':
        break;
      case 'work': {
        const scene = content.sceneUnlocked(step.shop ?? 'supermarket', save.progress.unlocks);
        if (!scene.ok) return false;
        break;
      }
      case 'activity':
      // 花种是免费的，想采就能采到
      case 'harvest':
      case 'photo':
      case 'find':
      case 'interact':
        break;
    }
  }
  return true;
}

/** 步骤里的 subject："npc" 指这个任务自己的居民，"self" 指玩家，其它值是具体居民 id */
export function subjectOf(step: { subject?: string }, q: QuestRecord): string {
  if (step.subject === 'npc') return q.npc || 'self';
  return step.subject ?? 'self';
}

/**
 * 换装步骤是否完成：按「此刻实际穿着的造型」逐件核对，不累加历史。
 * 43 号 H12：主角的包必须真的拿在手上 / 背在背上（真实装备），不能只看造型里跟着变的镜像。
 */
function evalDressItems(step: Extract<StepDef, { type: 'dress' }>, q: QuestRecord, st: StepState, save: SaveData, content: Content): boolean {
  const subject = subjectOf(step, q);
  const outfit = subjectOutfit(save, subject, content);
  const items = step.items ?? [];
  st.done = items.filter((id) => {
    const item = content.item(id);
    if (!item || item.slot === 'petAcc' || outfit[item.slot] !== id) return false;
    if (item.slot !== 'bag' || subject !== 'self') return true;
    return getEquippedBags(physicalOfSave(save)).some((bag) => bag.skinId === id);
  });
  return st.done.length === items.length;
}

/** 43 号 H12：主角自己的换装心愿这一步要穿的目标（生成英文指令、衣柜提示用）；不是主角的换装步骤返回空 */
export function selfDressTargets(q: QuestRecord, save: SaveData, content: Content): EnglishTarget[] {
  const step = draftOf(q, save, content)?.steps[q.stepIndex];
  if (!step || step.type !== 'dress' || subjectOf(step, q) !== 'self' || !step.items?.length) return [];
  return step.items.flatMap((id) => {
    const item = content.item(id);
    return item ? [{ slot: item.slot, itemId: item.id, en: item.en, zh: item.zh }] : [];
  });
}

/** 事件能否满足当前步骤；满足后把进度写进 stepState */
function evalEvent(step: StepDef, q: QuestRecord, event: GameEvent): boolean {
  switch (step.type) {
    case 'talk':
      return event.type === 'talk' && event.npc === step.npc;
    case 'visit':
      return event.type === 'visit' && event.scene === step.scene;
    case 'place':
      return event.type === 'place' && (!step.furniture || event.furniture === step.furniture) && (!step.room || event.room === step.room);
    case 'dress':
      return !!step.anyChange && event.type === 'dress' && event.subject === subjectOf(step, q);
    case 'catwalk':
      return event.type === 'catwalk' && event.theme === step.theme;
    case 'cook': {
      if (event.type !== 'cook') return false;
      if (!step.any && step.recipe !== undefined && step.recipe !== event.recipe) return false;
      if (step.toppings?.some((t) => !event.toppings.includes(t))) return false;
      if (step.distinct && q.cooked.includes(event.recipe)) return false;
      if (step.distinct) q.cooked.push(event.recipe);
      return true;
    }
    case 'pay': {
      if (event.type === 'pay') return !step.templates || step.templates.includes(event.templateId);
      return !!step.optional && event.type === 'serve' && event.scene === 'bakery';
    }
    case 'serve':
      return event.type === 'serve' && event.scene === step.scene;
    case 'buy':
      return event.type === 'buy' && event.kind === step.kind && (step.maxPrice === undefined || event.price <= step.maxPrice);
    case 'photo':
      return event.type === 'photo' && (step.background === undefined || event.background === step.background);
    case 'pet':
      return event.type === 'pet' && (!step.actions || step.actions.includes(event.action));
    case 'petPlace':
      return event.type === 'petPlace' && event.furniture === step.furniture && event.relation === step.relation;
    case 'interact':
      return event.type === 'interact' && event.key === step.key;
    case 'find':
      return event.type === 'find' && event.discovery === step.discovery;
    case 'harvest':
      return event.type === 'harvest' && event.flower === step.flower;
    case 'work':
      return event.type === 'work' && (!step.shop || event.shop === step.shop);
    case 'activity':
      return event.type === 'activity' && event.mode === step.mode;
  }
}

/**
 * 推进一个任务。不给 event 时只按持久化状态检查（换装、发现），
 * 所以刷新页面后进度能恢复；一个事件最多满足一步。
 */
export function advanceQuest(q: QuestRecord, save: SaveData, content: Content, event?: GameEvent): boolean {
  if (q.status !== 'active') return false;
  const draft = draftOf(q, save, content);
  if (!draft) {
    q.status = 'skipped';
    return true;
  }
  let changed = false;
  let evt = event;
  for (let guard = 0; q.stepIndex < draft.steps.length && guard < 64; guard++) {
    const step = draft.steps[q.stepIndex];
    const st = q.stepState;
    let satisfied = false;
    if (step.type === 'dress' && step.items?.length) {
      satisfied = evalDressItems(step, q, st, save, content);
    } else if (step.type === 'find') {
      st.flag = save.progress.discovered.includes(step.discovery);
      satisfied = st.flag;
    }
    if (!satisfied && evt && evalEvent(step, q, evt)) {
      evt = undefined;
      satisfied = true;
    }
    if (!satisfied) break;
    q.stepIndex++;
    q.stepState = { done: [], flag: false };
    changed = true;
  }
  if (q.stepIndex >= draft.steps.length) {
    q.status = 'completed';
    changed = true;
  }
  return changed;
}

/** 当前步骤的说明文案 */
export function stepText(q: QuestRecord, save: SaveData, content: Content): string {
  const draft = draftOf(q, save, content);
  if (!draft) return '';
  return draft.texts[Math.min(q.stepIndex, draft.texts.length - 1)] ?? '';
}

/**
 * 当前这一步要在哪个场景里做。
 * 故事会跨场景（去精品店买 → 回家摆出来 → 去美妆间拍照），场景提示、地图上的感叹号和「去这里」都要跟着当前步骤走，
 * 不能只看任务开始时的那个场景。
 */
export function questStepScene(q: QuestRecord, save: SaveData, content: Content): string {
  const draft = draftOf(q, save, content);
  const step = draft?.steps[Math.min(q.stepIndex, draft.steps.length - 1)];
  if (!step) return q.scene;
  switch (step.type) {
    case 'visit':
    case 'serve':
      return step.scene;
    case 'place':
      return step.room ?? 'home';
    case 'cook':
    case 'pay':
      return 'bakery';
    case 'buy':
      return 'shop';
    case 'work':
      return step.shop ?? 'supermarket';
    case 'catwalk':
    case 'photo':
      return 'boutique';
    case 'pet':
    case 'petPlace':
    case 'interact':
      return 'home';
    case 'harvest':
      return 'garden';
    case 'activity':
      return PLAY_QUEST_SCENES[step.mode];
    case 'find':
      return content.raw.scenes.discoveries.find((d) => d.id === step.discovery)?.scene ?? q.scene;
    default:
      // 打招呼、换装等：按任务自己的场景
      return q.scene;
  }
}

export interface WishOffer {
  templateId: string;
  seed: string;
  title: string;
  npc: string;
  scene: string;
}

/**
 * 心愿板上的可接心愿：从所有可用模板里按游标轮换挑出最多 count 个。
 * 同一个 (角色, 游标) 总是给出同一批，所以「换一个」才会真正变化。
 */
export function offerWishes(
  save: SaveData,
  content: Content,
  count = content.raw.economy.maxActiveWishes,
  prefer: 'even' | 'math' | 'english' = 'even',
): WishOffer[] {
  const active = new Set(save.quests.filter((q) => q.status === 'active').map((q) => q.templateId));
  const pool = content.raw.quests.templates.filter((t) => t.kind === 'wish' && !active.has(t.id));
  if (!pool.length) return [];
  if (prefer !== 'even') {
    // 家长设置的「数学 / 英语比例」：把对应学科的心愿排到前面，游标照常轮换
    const rotated = pool.map((_, i) => pool[(save.progress.wishCursor + i) % pool.length]);
    const ordered = [...rotated.filter((t) => t.learning?.subject === prefer), ...rotated.filter((t) => t.learning?.subject !== prefer)];
    return collectOffers(ordered, save, content, count);
  }
  const rotated = pool.map((_, i) => pool[(save.progress.wishCursor + i) % pool.length]);
  return collectOffers(rotated, save, content, count);
}

function collectOffers(ordered: QuestTemplate[], save: SaveData, content: Content, count: number): WishOffer[] {
  const out: WishOffer[] = [];
  const cursor = save.progress.wishCursor;
  for (const t of ordered) {
    if (out.length >= count) break;
    if (!canStart(t, save, content).ok) continue;
    const seed = `${save.profile.characterId}:${cursor}:${t.id}`;
    const params = resolveParams(t, new Rng(seed), save, content);
    if (!params) continue;
    const draft = instantiate(t, params, save, content);
    const preview = recordFrom(draft, save, seed, 0, 'preview', 0);
    if (!isQuestSolvable(preview, save, content)) continue;
    out.push({ templateId: t.id, seed, title: draft.title, npc: draft.npc, scene: t.scene });
  }
  return out;
}

export function makeQuestRecord(draft: QuestDraft, save: SaveData, seed: string, doneSteps: number, now: number): QuestRecord {
  return recordFrom(draft, save, seed, doneSteps, makeId('q', now), now);
}

/**
 * 任务的固定顺序：故事在前、心愿其次、挑战最后，同类按开始时间先后。
 * 任务记录是按主键（带随机后缀的 id）从 IndexedDB 读回来的，不排的话每次打开顺序都会变，
 * 场景提示、心愿板的显示也会跟着变。
 */
export function orderQuests(quests: QuestRecord[]): QuestRecord[] {
  const rank: Record<string, number> = { story: 0, wish: 1, challenge: 2 };
  const started = (q: QuestRecord) => Number(q.createdAt) || 0;
  return quests.sort(
    (a, b) =>
      (rank[a.kind] ?? 9) - (rank[b.kind] ?? 9) ||
      started(a) - started(b) ||
      (a.questId < b.questId ? -1 : a.questId > b.questId ? 1 : 0),
  );
}

/** 导入 / 旧档迁移后，丢弃引用了不存在内容的任务并重新校验其余任务 */
export function pruneQuests(save: SaveData, content: Content): void {
  save.quests = save.quests.filter((q) => q.status === 'active' && content.templates.has(q.templateId));
  for (const q of save.quests) {
    const draft = draftOf(q, save, content);
    if (!draft) {
      q.status = 'skipped';
      continue;
    }
    // 步骤引用的物品可能已不在内容里：参数值不存在时直接放弃这个任务
    const valid = draft.steps.every((s) => {
      switch (s.type) {
        case 'dress':
          return (s.items ?? []).every((id) => !!content.item(id));
        case 'cook':
          return !s.recipe || !!content.recipes.get(s.recipe);
        case 'place':
        case 'petPlace':
          return !('furniture' in s && s.furniture) || !!content.furniture.get(s.furniture as string);
        case 'catwalk':
          return !!content.fashionTheme(s.theme);
        case 'talk':
          return !!content.npcs.get(s.npc);
        case 'harvest':
          return (FLOWER_IDS as readonly string[]).includes(s.flower);
        default:
          return true;
      }
    });
    if (!valid) q.status = 'skipped';
    else if (q.stepIndex > draft.steps.length) q.stepIndex = draft.steps.length;
  }
  save.quests = save.quests.filter((q) => q.status === 'active');
}

/**
 * 还没开始、现在就可以开始的故事里，不会自动开始的那几段。
 * 新手故事的两个分支由向导让孩子选，不算在这里。心愿板和魔法花园会把它们列出来请孩子接。
 */
export function offeredStories(content: Content, save: SaveData): QuestTemplate[] {
  const branches = new Set(content.raw.quests.templates.flatMap((t) => t.choiceOf?.map((c) => c.template) ?? []));
  return content.raw.quests.templates.filter(
    (t) =>
      t.kind === 'story' &&
      !t.autoStart &&
      !branches.has(t.id) &&
      !storyDone(save.progress, t.id) &&
      canStart(t, save, content).ok,
  );
}
