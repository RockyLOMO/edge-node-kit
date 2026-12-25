/**
 * 70 号 T1：星光时尚馆真实客人的换装与服务事件推进（setOutfit 后唯一实现）。
 *
 * guestWish 用 game.do({ type: 'setOutfit', subject: guest, outfit: preview.outfit })
 * 提交正在进行的精品馆 dress 心愿。调用方（actionService）必须保证只在权威
 * currentMap === 'boutique' 时调用；服务端写入真实穿搭后，按与
 * game-client/src/core/rules.ts::applyOutfit 同口径走中央任务引擎：
 * - 仅对实际变化的槽位发 dress 事件（progress.metrics.dressChanges）；
 * - 只推进服务端存档中 active、模板/场景/类型一致、当前步为 dress 的精品馆心愿，
 *   且心愿目标就是本次实际换装的人类 NPC（species human / princess），
 *   请求物品均存在于服务端目录、非空槽、非 petAcc、当前角色真实持有、
 *   已匹配到对应槽位，并且本次确实换上了至少一件请求物品；
 * - 事件与结算都带任务作用域：dress 只作用于本次匹配变化的心愿，serve/settle 只作用于
 *   这些心愿及权威内容确认为 STORY 类型且当前停在 boutique serve 步骤的 active 故事，
 *   其他 NPC/自身/预先匹配的任务、已完成待结算任务均保持原状态；
 * - 存在任何与本次换装对象对应的匹配 dress 任务却不满足上述合法性时，
 *   不推进、不发奖也不产生部分事件；
 * - 奖励、故事旗标、解锁、贴纸/里程碑只由 quests.ts 的 grantReward / completeQuest /
 *   settle 按 quest:<questId> 幂等键发放一次；不读取客户端金额/结果。
 */
import { CLOTHING_SLOTS } from '../../../../shared/actor/clothing.ts';
import { getEquippedBags } from '../../../../shared/inventory/inventory.ts';
import { contentItem, gameContent, type GameContent } from './content.ts';
import { applyEvent, draftOf, settle, subjectOf, subjectOutfit } from './quests.ts';
import { isRecord, physicalOfSave, type AnyRecord } from './state.ts';

const CLOTHING_SLOT_SET: ReadonlySet<string> = new Set<string>(CLOTHING_SLOTS);
const HUMAN_NPC_SPECIES: ReadonlySet<string> = new Set(['human', 'princess']);

interface MatchedDressStep {
  readonly quest: AnyRecord;
  readonly template: AnyRecord;
  readonly subject: string;
  readonly items: readonly string[];
  readonly outfit: AnyRecord;
}

function isHumanNpcDef(npc: unknown): boolean {
  return isRecord(npc) && typeof npc.species === 'string' && HUMAN_NPC_SPECIES.has(npc.species);
}

function ownedItemIds(save: AnyRecord): ReadonlySet<string> {
  const inv = save.inventory;
  if (!isRecord(inv) || !Array.isArray(inv.ownedItems)) return new Set();
  return new Set(inv.ownedItems.filter((id): id is string => typeof id === 'string' && id.length > 0));
}

function changedClothingSlots(
  previousOutfit: Readonly<Record<string, unknown>> | null | undefined,
  currentOutfit: AnyRecord,
): string[] {
  const previous: AnyRecord = isRecord(previousOutfit) ? previousOutfit : {};
  const slots: string[] = [];
  for (const slot of CLOTHING_SLOTS) {
    const after = currentOutfit[slot];
    if (typeof after !== 'string' || !after) continue;
    const before = previous[slot];
    if (typeof before === 'string' && before === after) continue;
    slots.push(slot);
  }
  return slots;
}

/**
 * 与 quests.ts::advanceQuest 的 evalDressItems 同口径判断当前 dress 步骤是否已被
 * 目标此刻真实穿着的造型满足。只计算，不修改存档。
 */
function matchedDressStep(
  save: AnyRecord,
  quest: AnyRecord,
  content: GameContent,
): MatchedDressStep | null {
  if (!isRecord(quest) || quest.status !== 'active') return null;
  const draft = draftOf(quest, save, content);
  if (!draft) return null;
  const stepIndex = quest.stepIndex;
  if (
    typeof stepIndex !== 'number' ||
    !Number.isInteger(stepIndex) ||
    stepIndex < 0 ||
    stepIndex >= draft.steps.length
  ) {
    return null;
  }
  const step = draft.steps[stepIndex];
  if (!isRecord(step) || step.type !== 'dress' || !Array.isArray(step.items) || step.items.length === 0) return null;
  const subject = subjectOf(step, quest);
  if (typeof subject !== 'string' || !subject) return null;
  const rawOutfit = subjectOutfit(save, subject, content);
  if (!isRecord(rawOutfit)) return null;
  const outfit = rawOutfit as AnyRecord;
  const items: string[] = [];
  for (const raw of step.items) {
    if (typeof raw !== 'string' || !raw) return null;
    const item = contentItem(content, raw);
    if (!item || item.slot === 'petAcc' || outfit[item.slot] !== raw) return null;
    if (item.slot === 'bag' && subject === 'self') {
      if (!getEquippedBags(physicalOfSave(save)).some((bag) => bag.skinId === raw)) return null;
    }
    items.push(raw);
  }
  return { quest, template: draft.template, subject, items, outfit };
}

/** 心愿请求物品必须是服务端目录中的真实非空服饰，且当前角色真实持有。 */
function requestedOwnedItem(id: string, content: GameContent, owned: ReadonlySet<string>): AnyRecord | null {
  const item = contentItem(content, id);
  if (!item || item.none === true || item.slot === 'petAcc') return null;
  if (typeof item.slot !== 'string' || !CLOTHING_SLOT_SET.has(item.slot)) return null;
  if (!owned.has(id)) return null;
  return item;
}

/** 匹配中的 dress 心愿是否合法：模板/任务元数据一致、真人类目标、请求物品均被真实持有。 */
function isLegalMatchedDress(
  match: MatchedDressStep,
  characterId: string,
  content: GameContent,
  owned: ReadonlySet<string>,
): boolean {
  const { quest, template, subject, items, outfit } = match;
  if (!isRecord(quest) || !isRecord(template)) return false;
  if (typeof quest.questId !== 'string' || !quest.questId) return false;
  if (typeof template.kind !== 'string' || typeof template.scene !== 'string') return false;
  if (quest.kind !== template.kind || quest.scene !== template.scene) return false;
  if (typeof quest.characterId === 'string' && quest.characterId !== characterId) return false;
  if (subject === 'self') {
    // 主角自身的心愿换装由同一 progress 模型评估，不参与客人 serve。
  } else {
    if (!isHumanNpcDef(content.npcs.get(subject))) return false;
    if (quest.npc !== subject) return false;
  }
  for (const id of items) {
    const item = requestedOwnedItem(id, content, owned);
    if (!item || outfit[item.slot] !== id) return false;
  }
  return true;
}

/** 真实精品馆心愿：wish + boutique + 真实人类 NPC + 本次确实换上了至少一件请求物品。 */
function isBoutiqueWishTarget(
  match: MatchedDressStep,
  content: GameContent,
  changedSlots: ReadonlySet<string>,
): boolean {
  if (match.subject === 'self') return false;
  if (match.template.kind !== 'wish' || match.template.scene !== 'boutique') return false;
  if (match.quest.kind !== 'wish' || match.quest.scene !== 'boutique') return false;
  if (match.quest.npc !== match.subject) return false;
  if (!isHumanNpcDef(content.npcs.get(match.subject))) return false;
  return match.items.some((id) => {
    const item = contentItem(content, id);
    return Boolean(
      item &&
        typeof item.slot === 'string' &&
        changedSlots.has(item.slot) &&
        match.outfit[item.slot] === id,
    );
  });
}

/**
 * 当前存档中停在 boutique serve 步骤的 active 故事任务。
 * 只信任权威内容模板：template.kind 必须为 story，记录类型/场景与模板一致，
 * 当前步骤索引合法且实例化后的当前步骤就是 serve(boutique)。不按故事 ID 硬编码。
 */
function boutiqueServeStoryQuests(save: AnyRecord, content: GameContent, characterId: string): AnyRecord[] {
  const result: AnyRecord[] = [];
  for (const raw of save.quests as unknown[]) {
    if (!isRecord(raw) || raw.status !== 'active') continue;
    if (typeof raw.questId !== 'string' || !raw.questId) continue;
    if (typeof raw.characterId === 'string' && raw.characterId !== characterId) continue;
    const template = content.templates.get(String(raw.templateId));
    if (!template || template.kind !== 'story') continue;
    if (raw.kind !== template.kind) continue;
    if (typeof template.scene === 'string' && raw.scene !== template.scene) continue;
    const draft = draftOf(raw, save, content);
    if (!draft) continue;
    const stepIndex = raw.stepIndex;
    if (
      typeof stepIndex !== 'number' ||
      !Number.isInteger(stepIndex) ||
      stepIndex < 0 ||
      stepIndex >= draft.steps.length
    ) {
      continue;
    }
    const step = draft.steps[stepIndex];
    if (!isRecord(step) || step.type !== 'serve' || step.scene !== 'boutique') continue;
    result.push(raw);
  }
  return result;
}

export function applyFashionIntent(
  save: AnyRecord,
  subject: string,
  previousOutfit: Readonly<Record<string, unknown>> | null | undefined,
  now: number,
): boolean {
  if (!isRecord(save) || subject === 'self' || typeof subject !== 'string' || !subject) return false;
  if (!isRecord(save.profile) || !isRecord(save.inventory) || !isRecord(save.progress)) return false;
  if (!Array.isArray(save.quests) || !isRecord(save.npcs) || !isRecord(save.npcs.outfits)) return false;
  if (typeof save.profile.characterId !== 'string' || !save.profile.characterId) return false;

  const content = gameContent();
  if (!isHumanNpcDef(content.npcs.get(subject))) return false;
  const rawCurrent = subjectOutfit(save, subject, content);
  if (!isRecord(rawCurrent)) return false;
  const currentOutfit = rawCurrent as AnyRecord;
  const changed = changedClothingSlots(previousOutfit, currentOutfit);
  if (changed.length === 0) return false;

  const changedSet: ReadonlySet<string> = new Set(changed);
  const owned = ownedItemIds(save);
  const characterId = save.profile.characterId;
  const targets: MatchedDressStep[] = [];
  for (const raw of save.quests as unknown[]) {
    if (!isRecord(raw) || raw.status !== 'active') continue;
    const match = matchedDressStep(save, raw, content);
    if (!match) continue;
    // 只处理本次真实换装对象匹配的 active dress 步骤；其他 NPC 的同槽位/预先匹配
    // 任务不参与本次服务判定，也不会被全局推进。
    if (match.subject !== subject) continue;
    if (!isLegalMatchedDress(match, characterId, content, owned)) return false;
    if (!isBoutiqueWishTarget(match, content, changedSet)) continue;
    targets.push(match);
  }
  if (targets.length === 0) return false;

  const targetQuests = new Set<AnyRecord>(targets.map((target) => target.quest));
  const targetScope = (quest: AnyRecord): boolean => targetQuests.has(quest);
  const eligible = new Set<AnyRecord>(targetQuests);
  for (const story of boutiqueServeStoryQuests(save, content, characterId)) eligible.add(story);
  const scope = (quest: AnyRecord): boolean => eligible.has(quest);

  for (const slot of changed) {
    const event = { type: 'dress', subject, slot, itemId: String(currentOutfit[slot] ?? '') };
    applyEvent(save, event, content, now, targetScope);
  }
  applyEvent(save, { type: 'serve', scene: 'boutique' }, content, now, scope);
  settle(save, content, now, scope);
  return true;
}
