/**
 * 规则核心入口：所有会改变存档的动作都从这里进入，场景不能自己改金币或发奖励。
 * applyAction 是同步纯函数——存储层在同一个事务里调用它，成功才落盘，抛错整体回滚。
 */
import { SYSTEM_VOICE, type Content } from './content';
import { isFreeToUse, isPlayerGrantable } from '../../../shared/actor/clothing';
import { resolveFashionReference } from '../../../shared/actor/fashionDesign';
import { MAX_OWNED_ITEMS } from '../../../shared/save/save-schema';
import { validStudioDraft } from './interaction/fashionSteps';
import {
  addCashBags,
  applyMergeRule,
  breakDenom,
  canEquipWalletTier,
  capacityGuidanceFor,
  cashBagToLegacyWallet,
  cloneCashBag,
  consolidateWallet,
  creditWithCapacity,
  debitAmountFromWallet,
  decomposeAmountGreedy,
  decomposeCoinsToWallet,
  emptyCashBag,
  executeBankExchange,
  isDenom,
  isValidCashBag,
  legacyWalletToCashBag,
  migrateLegacyWalletV2,
  normalizeWallet,
  payCashFromWallet,
  starterCashBag,
  subtractCashBags,
  sumCash,
  WALLET_TIERS,
  walletUsage,
  type CashBag,
  type Wallet,
  type WalletTierId,
} from './economy/currency';
import { computeSupermarketQuote, type CartLine } from './scene/supermarket/marketCommerce';
import { worldClock } from './scene/clock/worldClock';
import { isPortableStackKind, resolveFashionMaterial } from './inventory/inventory';
import { pushRecentlyWorn } from './actor/recentOutfit';
import {
  applyCheckoutPackingToState,
  BAG_DEF_MAP,
  buildCheckoutPackingPlan,
  checkoutShoppingBagFee,
  commitContainerTransferPlan,
  consumeItemInState,
  countNewBagsForGoods,
  deriveHomePantryProjection,
  deriveHomeTreatsProjection,
  equipBagInState,
  changeUmbrella, physicalOfSave,
  equipHandheldInState,
  MAX_BAGS,
  moveBagInState,
  normalizePhysicalInventory,
  swapHandItemInState,
  syncPhysicalOutfitMirror,
  unequipHandheldInState,
  WEARABLE_BAG_SKIN_MAP,
  type BagDefId,
  type CheckoutGoodLine,
  type PhysicalInventoryState,
} from './inventory/inventory';
import { domainEvents } from './domainEvents';
import {
  DIFFICULTY_DIMENSIONS,
  adaptiveLevelOf,
  defaultMastery,
  normalizeMastery,
  recordAdaptiveAttempt,
  resetMastery,
  salaryRangeForLevel,
  setMasteryMaxLevel,
} from './education/difficulty';
import type { FlowerId, MathTemplateId, Outcome, PlantStage, Tier } from './types';
import type {
  Action,
  ActivityEvidence,
  ActivityEvidenceInput,
  Appearance,
  GameEvent,
  KitchenWorkPreference,
  Look,
  PetKind,
  RoomId,
  RoomRecord,
  RuleContext,
  SaveData,
  Slot,
  StickerPlacement,
  QuestTemplate,
} from './types';
import { EVIDENCE_ACTIVITY_IDS, FLOWER_IDS, MATH_TEMPLATE_IDS, PLAY_QUEST_SCENES, RuleError, SLOTS, SCENE_IDS } from './types';
import { homeCheckoutId, homeCheckoutPair } from '../../../shared/service/homeCheckout';
import { homeGoods } from './interaction/homeGoods';
import { Rng, clone, hashSeed, makeId } from './rng';
import { bump, evaluateMilestones, evaluateStickers, gardenReady } from './education/progress';
import { adjustLevel, appendEvidence, levelCapFor, recordLearning } from './education/learning';
import { buildHomeStarterLayout, recommendHome, validateHomeStarterLayout } from './home/homeStarterLayout';
import { HOME_MAX_COL, HOME_MIN_COL, canPlace, normalizeRotation, roomKey } from './home/room';
import { reconcileSceneItemsWithHands, relocateItemsOnFurnitureRemoved, validateAndRepairSceneItems } from './interaction/location';
import { isSafeSvg } from './save/sanitize';
import { commitQuestCursor, completedBranchPrefixSteps, interactFactRegistration, storyDoneInFlags } from '../../../shared/education/questRules';
import { advanceQuest, canStart, draftOf, instantiate, makeQuestRecord, orderQuests, resolveParams, subjectOf, subjectOutfit } from './education/quests';
import { defaultGarden, flowerCounts, HARVEST_YIELD, MAX_FLOWERS } from './home/garden';
import { englishTopic } from './education/englishTopics';
import { englishSkillIds } from './education/english';
import { legacyAliasIdsForHuman } from './actor/humanNpcs';
import { activityRng, findQuestionLine, outfitMemoryRound, validActivityProof, validFindAnswer, validFreeActivityProof, validRoute } from './education/playActivities';
import { generateMathTask } from './education/mathgen';
import { appendOrderSignature, cleanWalkInOrder, orderSignature, walkInOrderProblem } from './service/walkInOrders';
import { isTier, tierReward } from './education/tiers';
import {
  DEFAULT_THEME,
  NICKNAME_MAX,
  PET_NAME_MAX,
  EYE_IDS,
  PRESET_NAME_MAX,
  STARTER_DRESS_IDS,
  STARTER_SHOE_IDS,
  cleanText,
  defaultSettings,
  WELCOME_FURNITURE_FLAG,
  welcomeFurniture,
  makeRoom,
  normalizeAppearance,
  normalizeOutfit,
} from './save/default';

const MAX_CLAIMED_EVENTS = 3000;
const MAX_CUSTOM_RECIPES = 30;
const MAX_LAYOUTS = 3;
const MAX_SVG_LENGTH = 600_000;
const MAX_PNG_BYTES = 4 * 1024 * 1024;

/** 奖励里的星星币按事件 id 确定，同一事件重复触发时金额也一致、且只发一次 */
function rewardCoins(range: [number, number] | undefined, eventId: string): number {
  if (!range) return 0;
  const lo = Math.min(range[0], range[1]);
  const hi = Math.max(range[0], range[1]);
  return lo + (hashSeed(eventId) % (hi - lo + 1));
}

/** 66 号 §3.4 / §6.1：作品偏好只允许关联当前在册作品（kitchenV1.works），名称先 trim/cleanText 至 12 字符 */
const KITCHEN_WORK_PREF_NAME_MAX = 12;
const KITCHEN_WORK_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

function registeredKitchenWorkIds(physical: unknown): Set<string> {
  const works = (physical as { kitchenV1?: { works?: unknown } } | null | undefined)?.kitchenV1?.works;
  const ids = new Set<string>();
  if (!Array.isArray(works)) return ids;
  for (const work of works) {
    const id = work && typeof work === 'object' ? (work as { workId?: unknown }).workId : undefined;
    if (typeof id === 'string' && KITCHEN_WORK_ID_RE.test(id)) ids.add(id);
  }
  return ids;
}

function cleanKitchenWorkPrefs(
  raw: unknown,
  workIds: ReadonlySet<string>,
): Record<string, KitchenWorkPreference> {
  const out: Record<string, KitchenWorkPreference> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [workId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!workIds.has(workId) || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    const src = value as { name?: unknown; hidden?: unknown };
    const entry: KitchenWorkPreference = {};
    const name = cleanText(src.name, KITCHEN_WORK_PREF_NAME_MAX);
    if (name) entry.name = name;
    if (src.hidden === true) entry.hidden = true;
    if (entry.name !== undefined || entry.hidden !== undefined) out[workId] = entry;
  }
  return out;
}

function setKitchenWorkPrefs(save: SaveData, prefs: Record<string, KitchenWorkPreference>): void {
  if (Object.keys(prefs).length > 0) save.inventory.kitchenWorkPrefs = prefs;
  else delete save.inventory.kitchenWorkPrefs;
}

/** 作品被顶替 / 过期后清掉不再在册的偏好条目 */
function pruneKitchenWorkPrefs(save: SaveData, physical?: unknown): void {
  if (save.inventory.kitchenWorkPrefs === undefined) return;
  const workIds = registeredKitchenWorkIds(physical ?? save.inventory.physical);
  setKitchenWorkPrefs(save, cleanKitchenWorkPrefs(save.inventory.kitchenWorkPrefs, workIds));
}

/** 读取或按需初始化当前随身现金包（与 coins / legacy wallet 严格对齐） */
function ensureCashWallet(save: SaveData): CashBag {
  const inv = save.inventory;
  const tier: WalletTierId = inv.walletTier && inv.walletTier in WALLET_TIERS ? inv.walletTier : 'starter';
  if (!inv.walletTier) inv.walletTier = tier;
  if (!inv.ownedWallets?.length) inv.ownedWallets = ['starter'];
  if (!inv.walletReceipts) inv.walletReceipts = [];
  if (!inv.piggyReceipts) inv.piggyReceipts = [];
  if (!isValidCashBag(inv.piggyBank)) inv.piggyBank = emptyCashBag();

  const safeCoins = Math.max(0, Math.trunc(Number(inv.coins) || 0));
  if (isValidCashBag(inv.cashWallet) && sumCash(inv.cashWallet) === safeCoins) {
    return cloneCashBag(inv.cashWallet);
  }
  if (inv.walletMigratedV2) {
    const rebuilt = decomposeAmountGreedy(safeCoins, false);
    inv.cashWallet = rebuilt;
    inv.wallet = cashBagToLegacyWallet(rebuilt);
    inv.coins = sumCash(rebuilt);
    return cloneCashBag(rebuilt);
  }
  const legacyMatch = inv.wallet && sumCash(legacyWalletToCashBag(inv.wallet)) === safeCoins ? inv.wallet : undefined;
  const migrated = migrateLegacyWalletV2(legacyMatch, safeCoins, tier);
  inv.cashWallet = migrated.wallet;
  if (sumCash(migrated.piggyBank) > 0) {
    inv.piggyBank = addCashBags(inv.piggyBank, migrated.piggyBank);
  }
  inv.wallet = cashBagToLegacyWallet(migrated.wallet);
  inv.coins = sumCash(migrated.wallet);
  inv.walletMigratedV2 = true;
  return cloneCashBag(inv.cashWallet);
}

/** 将随身现金包原子同步回 cashWallet / legacy wallet / coins 三个镜像字段 */
function syncCashFields(save: SaveData, nextWallet: CashBag): void {
  const clean = cloneCashBag(nextWallet);
  save.inventory.cashWallet = clean;
  save.inventory.wallet = cashBagToLegacyWallet(clean);
  save.inventory.coins = sumCash(clean);
  save.inventory.walletMigratedV2 = true;
}

/** 将 legacy 6 键付款映射为精确材质 CashBag（面额 5 优先消耗 coin_5，不足再补 bill_5） */
function legacyPaidToCashBag(wallet: CashBag, paid: Partial<Wallet>): CashBag {
  const out = emptyCashBag();
  out.coin_1 = Math.max(0, Math.trunc(Number(paid[1]) || 0));
  out.coin_2 = Math.max(0, Math.trunc(Number(paid[2]) || 0));
  const fives = Math.max(0, Math.trunc(Number(paid[5]) || 0));
  if (fives > 0) {
    const takeCoin5 = Math.min(wallet.coin_5, fives);
    out.coin_5 = takeCoin5;
    out.bill_5 = fives - takeCoin5;
  }
  out.bill_10 = Math.max(0, Math.trunc(Number(paid[10]) || 0));
  out.bill_20 = Math.max(0, Math.trunc(Number(paid[20]) || 0));
  out.bill_50 = Math.max(0, Math.trunc(Number(paid[50]) || 0));
  return out;
}

function grantReward(
  save: SaveData,
  ctx: RuleContext,
  eventId: string,
  reward: { coins?: [number, number]; stars?: number; sticker?: string; items?: string[]; unlock?: string[] },
  label: string,
  questId?: string,
): boolean {
  if (ctx.preview || save.progress.claimedEventIds.includes(eventId)) return false;
  const coins = rewardCoins(reward.coins, eventId);
  // Doc 37 §12.2：星光币为唯一消费货币，停止发放新增独立星星数值（旧档历史 stars 只保留不递增）
  const stars = 0;
  let actualCoins = 0;
  if (coins > 0) {
    const curCash = ensureCashWallet(save);
    const tier: WalletTierId = save.inventory.walletTier ?? 'starter';
    const receiptCount = save.inventory.walletReceipts?.length ?? 0;
    const credited = creditWithCapacity(curCash, coins, tier, receiptCount);
    if (credited.full) {
      syncCashFields(save, credited.nextWallet);
    } else {
      // 本地纯规则兜底：若连续非交互循环装满基础纸币位，保证奖励总额 100% 守恒不静默丢失（服务端权威网关另行强校验容量）
      syncCashFields(save, addCashBags(curCash, decomposeAmountGreedy(coins, true)));
    }
    actualCoins = coins;
  }
  if (reward.sticker && !save.progress.stickers.includes(reward.sticker)) {
    save.progress.stickers.push(reward.sticker);
    ctx.journal.push({ kind: 'sticker', id: reward.sticker });
  }
  for (const id of reward.items ?? []) {
    if (save.inventory.ownedItems.includes(id)) continue;
    save.inventory.ownedItems.push(id);
  }
  for (const u of reward.unlock ?? []) {
    if (save.progress.unlocks.includes(u)) continue;
    save.progress.unlocks.push(u);
    ctx.journal.push({ kind: 'unlock', id: u });
  }
  save.progress.claimedEventIds.push(eventId);
  // 永久性的幂等键（宠物首次互动、发现）一直保留；订单 / 任务键只留最近的
  if (save.progress.claimedEventIds.length > MAX_CLAIMED_EVENTS) {
    const permanent = save.progress.claimedEventIds.filter((id) => id.startsWith('pet:') || id.startsWith('find:'));
    const recent = save.progress.claimedEventIds.filter((id) => !id.startsWith('pet:') && !id.startsWith('find:'));
    save.progress.claimedEventIds = [...permanent, ...recent.slice(-MAX_CLAIMED_EVENTS / 2)];
  }
  if (actualCoins > 0) ctx.journal.push({ kind: 'reward', coins: actualCoins, stars, label, questId });
  return true;
}

export function roomOf(save: SaveData, room: RoomId): RoomRecord {
  const rec = save.rooms.find(r => r.roomId === roomKey(save.profile.characterId, room));
  if (!rec) throw new RuleError('MAP_NOT_READY', '还没有打开这个房间。');
  return rec;
}

function assertOwnedItem(save: SaveData, content: Content, itemId: string, slot: Slot | 'petAcc'): void {
  const item = content.item(itemId);
  if (!item || item.slot !== slot) throw new RuleError('UNKNOWN_ITEM', '这个物品不存在');
  if (item.fashionPet && item.fashionPet !== save.pet.kind) throw new RuleError('UNKNOWN_ITEM');
  const owned = item.fashionDesign
    ? resolveFashionReference(itemId, save.inventory.fashionPieces ?? [], { ownerId: save.profile.characterId, slot })
    : item.none || isFreeToUse(item) || save.inventory.ownedItems.includes(itemId);
  if (!owned) throw new RuleError('NOT_OWNED', '还没有这件物品哦');
}

/** 43 号 H08：照片被删除或被挤出去时，把挂过它的相框清空（不留指向不存在照片的引用） */
function clearPhotoRefs(save: SaveData, photoId: string): void {
  for (const room of save.rooms) {
    if (!room.photoWall) continue;
    for (const [instanceId, frames] of Object.entries(room.photoWall)) {
      if (!Array.isArray(frames) || !frames.includes(photoId)) continue;
      room.photoWall = { ...room.photoWall, [instanceId]: frames.map((id) => (id === photoId ? null : id)) as [string | null, string | null, string | null] };
    }
  }
}

const EVIDENCE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** 这些活动同时是心愿里的玩法：自由玩的一局真实完成后记一次活动指标 */
const EVIDENCE_PLAY_MODES: readonly string[] = ['sorting', 'sharing', 'pairs', 'puzzle', 'treasure', 'bouquet', 'route'];

/**
 * 43 号 H16：按这一局的实例 id 重新算出题目，核对玩家真实的答案和动作；核对不过就拒绝。
 * firstAttempt / assisted 由规则核心按点错次数和提示次数推导，不听界面自报。
 * 单元测试和内容审计（learningAudit.ts）也直接调它：每类活动、每一档难度都要「真答案能过、假答案被拒」。
 */
export function buildActivityEvidence(input: ActivityEvidenceInput, content: Content, now: number): ActivityEvidence {
  if (!input || typeof input !== 'object') throw new RuleError('EVIDENCE_INPUT');
  const { activityId, instanceId } = input;
  if (typeof instanceId !== 'string' || !EVIDENCE_ID_RE.test(instanceId)) throw new RuleError('EVIDENCE_ID');
  if (!(EVIDENCE_ACTIVITY_IDS as readonly string[]).includes(activityId)) throw new RuleError('EVIDENCE_ACTIVITY');
  if (!Number.isInteger(input.level) || input.level < 0 || input.level > 2) throw new RuleError('EVIDENCE_LEVEL');
  const answers = input.answers;
  if (!Array.isArray(answers) || answers.length > 200 || answers.some((a) => typeof a !== 'string' && typeof a !== 'number')) {
    throw new RuleError('EVIDENCE_ANSWERS');
  }
  let skillId = input.skillId;
  let questionIds = [...new Set(Array.isArray(input.questionIds) ? input.questionIds : [])];
  const tier = (input.level + 1) as Tier;
  const rng = activityRng(instanceId, 0);
  const wrong = new RuleError('EVIDENCE_ANSWER', '这一局还没有真的完成');
  /** 这一局做对了几道题（多目标的一局按正确完成的目标数算，最多 12） */
  let units = 1;
  switch (activityId) {
    case 'sorting':
    case 'sharing':
    case 'pairs':
    case 'puzzle':
    case 'treasure':
    case 'bouquet': {
      if (!validFreeActivityProof(activityId, tier, instanceId, answers)) throw wrong;
      units =
        activityId === 'sharing'
          ? answers.reduce<number>((n, a) => n + (typeof a === 'number' ? a : 0), 0)
          : activityId === 'pairs'
            ? answers.length / 2
            : activityId === 'puzzle'
              ? [4, 9, 12][input.level]
              : answers.length;
      break;
    }
    case 'route':
      if (answers.some((a) => typeof a !== 'number') || !validRoute(tier, instanceId, answers as number[])) throw wrong;
      break;
    case 'find': {
      if (!validFindAnswer(tier, instanceId, answers)) throw wrong;
      // 找物练的是哪个词、题目涉及哪几件东西，由规则核心按这一局自己算出来，不听界面自报
      const line = findQuestionLine(content, tier, instanceId);
      skillId = line.skillId;
      questionIds = line.questionIds;
      break;
    }
    case 'clock': {
      const task = generateMathTask('time', rng, input.level);
      if (skillId !== 'math.time' || answers.length !== 1 || answers[0] !== task.answer) throw wrong;
      break;
    }
    case 'plates': {
      const kind = skillId === 'math.compare' ? 'compare' : skillId === 'math.sub' ? 'sub' : null;
      if (!kind) throw new RuleError('EVIDENCE_SKILL');
      const task = generateMathTask(kind, rng, input.level);
      if (answers.length !== 1 || answers[0] !== task.answer) throw wrong;
      break;
    }
    case 'outfit': {
      const npc = content.npcs.get('princess') ?? content.guide();
      const round = outfitMemoryRound(npc.look.outfit, content.raw.items.items, tier, rng);
      if (answers.length !== round.slots.length || round.slots.some((slot, i) => answers[i] !== round.target[slot])) throw wrong;
      units = round.slots.length;
      break;
    }
    case 'english':
      // 一道听选题：题目是这一题的目标词 / 句型，答案只有「做对了」
      if (questionIds.length < 1 || questionIds.length > 4 || answers.length !== 1 || answers[0] !== 1) throw wrong;
      break;
  }
  const count = (value: unknown): number => Math.max(0, Math.min(99, Math.trunc(Number(value) || 0)));
  // 考点和题目 id 必须是内容里真实存在的词 / 物品 / 家具 / 数学模板
  const skillOk =
    typeof skillId === 'string' &&
    (skillId.startsWith('en.word.')
      ? !!content.word(skillId.slice('en.word.'.length))
      : skillId.startsWith('math.')
        ? (MATH_TEMPLATE_IDS as readonly string[]).includes(skillId.slice('math.'.length))
        : false);
  if (!skillOk) throw new RuleError('EVIDENCE_SKILL');
  if (
    questionIds.length > 12 ||
    questionIds.some((q) => typeof q !== 'string' || !(content.word(q) || content.item(q) || content.furniture.has(q) || (MATH_TEMPLATE_IDS as readonly string[]).includes(q)))
  ) {
    throw new RuleError('EVIDENCE_QUESTION');
  }
  const firstAttempt = count(input.misses) === 0 && count(input.hints) === 0;
  return {
    instanceId,
    at: now,
    activityId,
    skillId,
    questionIds,
    firstAttempt,
    correctCount: Math.max(0, Math.min(12, Math.round(units))),
    assisted: !firstAttempt,
  };
}

function applyEvent(save: SaveData, event: GameEvent, content: Content, ctx: RuleContext): void {
  const p = save.progress;
  /** 这个事件已经被处理过（同一单打工重复上报）：不再往下推进任务 */
  let consumed = false;
  switch (event.type) {
    case 'visit':
      p.visited[event.scene] = (p.visited[event.scene] ?? 0) + 1;
      break;
    case 'dress':
      bump(p, 'dressChanges');
      break;
    case 'place':
      bump(p, 'placed');
      break;
    case 'cook':
      bump(p, 'cooks');
      if (content.recipes.has(event.recipe) && !save.inventory.recipes.includes(event.recipe)) {
        save.inventory.recipes.push(event.recipe);
        ctx.journal.push({ kind: 'learned', recipeId: event.recipe });
      }
      break;
    case 'serve':
      if (event.scene === 'boutique') bump(p, 'customersServed');
      break;
    case 'buy':
      if (event.kind === 'item') bump(p, 'bought');
      break;
    case 'photo':
      bump(p, 'photos');
      break;
    case 'pet':
      bump(p, 'petActions');
      break;
    case 'catwalk':
      bump(p, 'catwalks');
      break;
    case 'talk':
      if (content.npcs.has(event.npc)) {
        save.npcs.friendship[event.npc] = (save.npcs.friendship[event.npc] ?? 0) + 1;
        // Doc 37 §12.1：与真实人类对话时，同步推进旧档里可能仍在等待旧别名的历史任务步骤与好感
        for (const alias of legacyAliasIdsForHuman(event.npc)) {
          if (alias !== event.npc && content.npcs.has(alias)) {
            save.npcs.friendship[alias] = (save.npcs.friendship[alias] ?? 0) + 1;
            for (const q of save.quests) advanceQuest(q, save, content, { type: 'talk', npc: alias });
          }
        }
      }
      break;
    case 'interact':
      if (event.key === 'weather:rainy') bump(p, 'rainPlayed');
      else if (event.key === 'time:night') bump(p, 'nightPlayed');
      break;
    case 'find': {
      const def = content.raw.scenes.discoveries.find((d) => d.id === event.discovery);
      if (def && !p.discovered.includes(def.id)) {
        p.discovered.push(def.id);
        bump(p, 'discoveries');
        const d = content.raw.economy.discovery;
        grantReward(save, ctx, `find:${def.id}`, { coins: [d.coins, d.coins], stars: d.stars }, '隐藏星星');
      }
      break;
    }
    case 'harvest':
      bump(p, 'harvests');
      break;
    case 'work':
      // 43 号 H17：打工完成只用来推进居民的任务（工资在 checkoutWork / 权威网关里发，这里不重复发）；
      // 同一个订单号重复上报时只算第一次
      if (event.orderId) {
        const key = `workev:${event.shop}:${event.orderId}`;
        if (p.claimedEventIds.includes(key)) consumed = true;
        else p.claimedEventIds.push(key);
      }
      break;
    case 'pay':
    case 'petPlace':
      break;
  }
  if (!consumed) for (const q of save.quests) advanceQuest(q, save, content, event);
}

/**
 * 魔法花园：去过时尚馆和甜品魔法屋之后自动开放。
 * 每次操作收尾时都查一遍，所以花园上线之前就已经两个店都去过的存档，下一次操作时就会开放。
 */
function syncUnlocks(save: SaveData, ctx: RuleContext): boolean {
  const p = save.progress;
  if (p.unlocks.includes('garden') || !gardenReady(p.visited)) return false;
  p.unlocks.push('garden');
  ctx.journal.push({ kind: 'unlock', id: 'garden' });
  return true;
}

/** 这个角色的花园记录；读不到时（更早的存档）补成 4 块空花圃 */
function gardenOf(save: SaveData): NonNullable<SaveData['garden']> {
  if (!save.garden) save.garden = defaultGarden(save.profile.characterId);
  return save.garden;
}

const isOutcome = (value: unknown): value is Outcome => value === 'independent' || value === 'hinted' || value === 'skipped';
const isFlower = (value: unknown): value is FlowerId => (FLOWER_IDS as readonly unknown[]).includes(value);

/** 场景报上来的技能 id 里只留下真实存在的英语单词，别把不认识的东西写进练习记录 */
function wordSkills(skillIds: readonly string[], content: Content): string[] {
  return skillIds.filter((id) => id.startsWith('en.word.') && !!content.word(id.slice('en.word.'.length)));
}

/** 动作里的难度星级：不写按 fallback 算，写错了这次操作不算 */
function tierArg(value: unknown, fallback: Tier): Tier {
  if (value === undefined) return fallback;
  if (!isTier(value)) throw new RuleError('INVALID_TIER');
  return value;
}

/** 重复提交同一单时直接拒绝：奖励本来就只发一次，但花不能扣两次、练习记录不能记两次 */
function assertFresh(save: SaveData, eventId: string): void {
  if (save.progress.claimedEventIds.includes(eventId)) throw new RuleError('ORDER_DONE', '这一单已经完成啦');
}

/** 三星单的「听音辨词」额外奖励：没看中文提示、没听错就答对才有，同一单只发一次 */
function grantBonus(save: SaveData, ctx: RuleContext, key: string, content: Content): void {
  grantReward(save, ctx, `bonus:${key}`, content.raw.economy.listenBonus, '听音辨词奖励');
}

function completeQuest(save: SaveData, q: SaveData['quests'][number], content: Content, ctx: RuleContext): void {
  const template = content.templates.get(q.templateId);
  q.status = 'claimed';
  if (!template) return;
  if (q.kind !== 'wish') save.progress.storyFlags[`done:${template.id}`] = true;
  else bump(save.progress, 'wishes');
  // 方位小游戏（Put the cat on the bed!）：完成即记录一次独立的方位词练习
  if (template.learning?.from === 'preposition') {
    const step = draftOf(q, save, content)?.steps.find((x) => x.type === 'petPlace');
    if (step && step.type === 'petPlace') {
      const words = content.furniture.get(step.furniture)?.words ?? [];
      recordLearning(
        save.learning,
        [`en.word.${step.relation}`, `en.word.${save.pet.kind}`, ...words.map((w) => `en.word.${w}`)],
        'independent',
        ctx.now,
        '方位小游戏',
      );
    }
  }
  // 43 号 H12：主角自己的换装心愿——按此刻真实穿在身上的衣物记练习；看过中文提示的记成「提示后完成」
  if (template.learning?.from === 'targets') {
    const step = draftOf(q, save, content)?.steps.find((x) => x.type === 'dress' && !!x.items?.length && subjectOf(x, q) === 'self');
    if (step && step.type === 'dress' && step.items) {
      const hinted = save.progress.storyFlags[`questhint:${q.questId}`] === true;
      delete save.progress.storyFlags[`questhint:${q.questId}`];
      recordLearning(save.learning, step.items.flatMap((id) => englishSkillIds(id, content)), hinted ? 'hinted' : 'independent', ctx.now, q.title);
    }
  }
  grantReward(save, ctx, `quest:${q.questId}`, template.reward, q.title, q.questId);
  ctx.journal.push({ kind: 'questDone', templateId: template.id, title: q.title, choiceOf: template.choiceOf });
}

function startQuestInternal(
  save: SaveData,
  template: QuestTemplate,
  seed: string,
  doneSteps: number,
  content: Content,
  ctx: RuleContext,
): void {
  const params = resolveParams(template, new Rng(seed), save, content);
  if (!params) throw new RuleError('QUEST_PARAMS', '这个心愿暂时生成不了，换一个试试吧');
  const draft = instantiate(template, params, save, content);
  const q = makeQuestRecord(draft, save, seed, doneSteps, ctx.now);
  if (template.kind !== 'story') save.progress.wishCursor += 1;
  save.progress.storyFlags[`started:${template.id}`] = true;
  save.quests.push(q);
  // 已经全部拥有的东西不用再买：购买步骤自动跳过
  for (const step of draft.steps.slice(q.stepIndex)) {
    if (step.type !== 'buy') break;
    let allOwned = true;
    const ownedItem = (id: string) => {
      const item = content.item(id);
      return !!item && (!!item.none || save.inventory.ownedItems.includes(id));
    };
    if (step.kind === 'item') allOwned = content.raw.items.items.every((i) => i.price > (step.maxPrice ?? 0) || ownedItem(i.id));
    else if (step.kind === 'furniture') {
      const owned = new Set(save.inventory.furniture.map((f) => f.furnitureId));
      allOwned = content.raw.items.furniture.every((f) => f.price > (step.maxPrice ?? 0) || owned.has(f.id));
    } else allOwned = content.raw.items.roomThemes.every((t) => t.price > (step.maxPrice ?? 0) || save.inventory.ownedThemes.includes(t.id));
    if (!allOwned) break;
    if (q.stepIndex < draft.steps.length) q.stepIndex++;
  }
  commitQuestCursor(q, draft.steps);
  advanceQuest(q, save, content);
}

/**
 * 收尾：推进任务、给完成的任务发奖（完成与发奖同一次提交）、自动开始后续故事、
 * 评估贴纸与里程碑。循环到不再变化为止。
 */
function settle(save: SaveData, content: Content, ctx: RuleContext): void {
  for (let guard = 0; guard < 24; guard++) {
    let changed = false;
    if (syncUnlocks(save, ctx)) changed = true;
    for (const q of save.quests) {
      if (advanceQuest(q, save, content)) changed = true;
    }
    for (const q of save.quests) {
      if (q.status === 'completed') {
        completeQuest(save, q, content, ctx);
        changed = true;
      }
    }
    save.quests = save.quests.filter((q) => q.status === 'active');
    for (const t of content.raw.quests.templates) {
      if (!t.autoStart || save.progress.storyFlags[`started:${t.id}`]) continue;
      if (!canStart(t, save, content).ok) continue;
      startQuestInternal(save, t, `${t.id}:${save.profile.characterId}`, 0, content, ctx);
      changed = true;
    }
    // 自动开始的故事排到心愿前面，和重新读取存档后的顺序一致
    orderQuests(save.quests);
    if (evaluateStickers(save, content, ctx.journal).length) changed = true;
    if (evaluateMilestones(save, content, ctx.journal).length) changed = true;
    if (!changed) break;
    ctx.settledChanges = true;
  }
}

export interface NewProfileInput {
  characterId: string;
  nickname: string;
  appearance: Appearance;
  outfit: Partial<Record<string, string>>;
  themeId: string;
  petKind: PetKind;
  petName: string;
  petColor?: string;
}

/** 创建正式角色：确认后才会调用，得到一份完整的新存档 */
export function createNewSave(input: NewProfileInput, content: Content, now = Date.now()): SaveData {
  const id = input.characterId;
  const { outfit } = normalizeOutfit(input.outfit, content);
  const themeId = content.roomThemes.has(input.themeId) ? input.themeId : DEFAULT_THEME;
  const petDef = content.petDef(input.petKind) ?? content.raw.scenes.pets[0];
  const layout = buildHomeStarterLayout(content, petDef.id, now);
  const eco = content.raw.economy;
  const save: SaveData = {
    profile: {
      characterId: id,
      nickname: cleanText(input.nickname, NICKNAME_MAX) || '苏小莓',
      appearance: normalizeAppearance(input.appearance),
      outfit,
      themeId,
      createdAt: now,
      updatedAt: now,
      lastScene: 'home',
      tutorialDone: false,
      revision: 0,
    },
    progress: {
      characterId: id,
      unlocks: [],
      storyFlags: { 'home-geometry-v2': true, 'home-geometry-v3': true, [WELCOME_FURNITURE_FLAG]: true, ['layout:' + layout.version]: true },
      milestones: [],
      claimedEventIds: [],
      stickers: [],
      discovered: [],
      visited: {},
      wishCursor: 0,
      metrics: {},
      compat: { unknownItemIds: [] },
      mastery: defaultMastery(),
    },
    inventory: {
      characterId: id,
      coins: eco.startCoins,
      stars: 0,
      wallet: decomposeCoinsToWallet(eco.startCoins, true),
      cashWallet: eco.startCoins === 60 ? starterCashBag() : decomposeAmountGreedy(eco.startCoins, true),
      piggyBank: emptyCashBag(),
      walletTier: 'starter',
      ownedWallets: ['starter'],
      walletReceipts: [],
      piggyReceipts: [],
      bankMirror: { deposits: [], fractionalInterestCents: 0, lastSyncedAt: now },
      walletMigratedV2: true,
      pantry: {},
      treats: {},
      ownedItems: content.raw.items.items.filter((i) => i.price === 0).map((i) => i.id),
      // 新角色：把建号时穿的连衣裙、鞋、头饰当作「最近穿过」
      recentOutfitItems: (['dress', 'shoes', 'crown'] as const)
        .map((slot) => outfit[slot])
        .filter((id) => {
          const item = content.item(id);
          return Boolean(item && !item.none);
        }),
      ownedThemes: [themeId],
      furniture: layout.inventory,
      recipes: content.raw.recipes.recipes.filter((r) => r.known).map((r) => r.id),
      presets: [],
      customRecipes: [],
    },
    rooms: [makeRoom(id, 'home', themeId, layout.placed), makeRoom(id, 'bakery', DEFAULT_THEME)],
    pet: {
      characterId: id,
      kind: petDef.id,
      name: cleanText(input.petName, PET_NAME_MAX) || petDef.defaultName,
      ...(input.petColor ? { color: input.petColor } : {}),
      accessory: 'petacc_none',
      affinity: 0,
      mood: 80,
      firstActions: [],
      unlockedActions: ['feed', 'pet', 'play'],
      favoriteFound: false,
      sleeping: false,
    },
    npcs: { characterId: id, outfits: {}, friendship: {}, flags: {} },
    quests: [],
    album: [],
    learning: { characterId: id, skills: {}, levels: {}, streaks: {}, recent: [] },
    settings: defaultSettings(id, eco.restDefaultMinutes, content.defaultVoice()),
    garden: defaultGarden(id),
  };
  const ctx: RuleContext = { now, journal: [] };
  const intro = content.templates.get('story_new_home');
  if (intro) startQuestInternal(save, intro, `${intro.id}:${id}`, 0, content, ctx);
  settle(save, content, ctx);
  save.profile.revision = 1;
  return save;
}

/** 角色创建向导里可选的初始穿搭范围 */
export function starterChoices(content: Content): { dresses: string[]; shoes: string[] } {
  const all = new Set(content.raw.items.items.filter((i) => i.price === 0).map((i) => i.id));
  return {
    dresses: STARTER_DRESS_IDS.filter((id) => all.has(id)),
    shoes: STARTER_SHOE_IDS.filter((id) => all.has(id)),
  };
}

/** 应用一个动作；失败时抛 RuleError，调用方不得保存 */
export function applyAction(save: SaveData, action: Action, content: Content, ctx: RuleContext): void {
  switch (action.type) {
    case 'event':
      if (action.event.type === 'activity') throw new RuleError('ACTIVITY_PROOF_REQUIRED');
      if (action.event.type === 'interact' && interactFactRegistration(action.event.key)?.target === 'light') {
        throw new RuleError('LIGHT_SWITCH_REQUIRED');
      }
      applyEvent(save, action.event, content, ctx);
      break;

    case 'completeActivity': {
      const quest = save.quests.find((entry) => entry.questId === action.questId && entry.status === 'active');
      const step = quest && draftOf(quest, save, content)?.steps[quest.stepIndex];
      if (!quest || quest.stepIndex !== action.stepIndex || step?.type !== 'activity' || step.mode !== action.mode ||
        save.profile.lastScene !== PLAY_QUEST_SCENES[step.mode]) throw new RuleError('ACTIVITY_EXPIRED', '这局心愿已换了，请重新开始。');
      if (!Array.isArray(action.values) || !validActivityProof(step.mode, step.tier, quest.questId, quest.stepIndex, action.values, step.flower)) {
        throw new RuleError('ACTIVITY_INCOMPLETE', '再看看心愿要求。');
      }
      advanceQuest(quest, save, content, { type: 'activity', mode: step.mode });
      bump(save.progress, `activity.${step.mode}`);
      break;
    }

    case 'visit': {
      if (!(SCENE_IDS as readonly string[]).includes(action.scene)) throw new RuleError('UNKNOWN_SCENE');
      save.profile.lastScene = action.scene;
      applyEvent(save, { type: 'visit', scene: action.scene }, content, ctx);
      break;
    }

    case 'setOutfit': {
      const subject = action.subject === 'self' ? 'self' : action.subject;
      if (subject !== 'self' && !content.npcs.has(subject)) throw new RuleError('UNKNOWN_NPC');
      const next = normalizeOutfit(action.outfit, content);
      if (next.unknownIds.length) throw new RuleError('UNKNOWN_ITEM', '有不认识的物品');
      const prev = subjectOutfit(save, subject, content);
      if (subject === 'self') {
        // 52 号 §4.3：主角的包包/手持物以 physical 为唯一真源；发型与发色为美容院权威服务字段，普通衣柜/换装不得绕过改写
        next.outfit.bag = prev.bag;
        next.outfit.wand = prev.wand;
        next.outfit.hairStyle = prev.hairStyle;
        next.outfit.hairColor = prev.hairColor;
      }
      for (const slot of SLOTS) {
        if (subject === 'self' && (slot === 'bag' || slot === 'wand' || slot === 'hairStyle' || slot === 'hairColor')) continue;
        // 美容院权威服务可写入非owned的妆容/发饰，保持原槽不变时允许换穿其它衣物，改穿其它条目仍严格校验拥有权
        if (subject === 'self' && next.outfit[slot] === prev[slot]) {
          const curItem = content.item(next.outfit[slot]);
          if (curItem && curItem.slot === slot) continue;
        }
        assertOwnedItem(save, content, next.outfit[slot], slot);
      }
      // 客人的愿望即将全部满足：换好后由客人道谢（serve 事件），顺便推进「接待客人」类的故事步骤
      const satisfied = subject !== 'self' && save.quests.some((q) => {
        const template = content.templates.get(q.templateId);
        if (!template || template.scene !== 'boutique' || q.status !== 'active') return false;
        const draft = draftOf(q, save, content);
        const step = draft?.steps[q.stepIndex];
        if (!step || step.type !== 'dress' || !step.items || subjectOf(step, q) !== subject) return false;
        return step.items.every((id) => {
          const item = content.item(id);
          return !!item && item.slot !== 'petAcc' && next.outfit[item.slot] === id;
        });
      });
      if (subject === 'self') {
        save.profile.outfit = next.outfit;
      } else {
        save.npcs.outfits[subject] = next.outfit;
      }
      for (const slot of SLOTS) {
        if (prev[slot] !== next.outfit[slot]) {
          applyEvent(save, { type: 'dress', subject, slot, itemId: next.outfit[slot] }, content, ctx);
          // 自己换上的衣物记进「最近穿过」，小屋衣柜优先挂出它们（空槽位 *_none 不记）
          if (subject === 'self') {
            const worn = content.item(next.outfit[slot]);
            if (worn && !worn.none) save.inventory.recentOutfitItems = pushRecentlyWorn(save.inventory.recentOutfitItems, worn.id);
          }
        }
      }
      if (satisfied) applyEvent(save, { type: 'serve', scene: 'boutique' }, content, ctx);
      break;
    }

    case 'setAppearance': {
      // 52 号 §4.1/4.3：肤色免费可调，瞳色仅初建角色或美容院权威付费服务可改，普通 setAppearance 不得绕过改瞳色
      const normalized = normalizeAppearance(action.appearance);
      save.profile.appearance = {
        ...normalized,
        eyes: save.profile.appearance.eyes,
      };
      break;
    }

    case 'applyBeautyService': {
      // 仅由权威美容院消费确认后写入玩家服务外观（发型/发色/瞳色/妆容/合法发饰）
      const p = action.patch;
      if (p.eyes && (EYE_IDS as readonly string[]).includes(p.eyes)) {
        save.profile.appearance = { ...save.profile.appearance, eyes: p.eyes };
      }
      const next = { ...save.profile.outfit };
      if (p.hairStyle && content.item(p.hairStyle)?.slot === 'hairStyle') next.hairStyle = p.hairStyle;
      if (p.hairColor && content.item(p.hairColor)?.slot === 'hairColor') next.hairColor = p.hairColor;
      if (p.lips && content.item(p.lips)?.slot === 'lips') next.lips = p.lips;
      if (p.blush && content.item(p.blush)?.slot === 'blush') next.blush = p.blush;
      if (p.eyeshadow && content.item(p.eyeshadow)?.slot === 'eyeshadow') next.eyeshadow = p.eyeshadow;
      if (p.crown && content.item(p.crown)?.slot === 'crown') next.crown = p.crown;
      save.profile.outfit = next;
      break;
    }

    case 'applyNpcBeauty': {
      if (!content.npcs.has(action.npcId)) throw new RuleError('UNKNOWN_NPC');
      save.npcs.beautyOverrides = {
        ...(save.npcs.beautyOverrides ?? {}),
        [action.npcId]: {
          ...(save.npcs.beautyOverrides?.[action.npcId] ?? { updatedAt: ctx.now }),
          ...action.override,
        },
      };
      break;
    }

    case 'startQuest': {
      const template = content.templates.get(action.templateId);
      if (!template) throw new RuleError('UNKNOWN_QUEST');
      const check = canStart(template, save, content);
      if (!check.ok) throw new RuleError('QUEST_BLOCKED', check.reason);
      const parents = content.questCatalog.choiceParents.get(template.id) ?? [];
      const prefix = completedBranchPrefixSteps(
        template, parents.map(id => content.templates.get(id)!),
        id => storyDoneInFlags(save.progress.storyFlags, id),
      );
      if (action.doneSteps !== undefined && action.doneSteps !== 0 && action.doneSteps !== prefix) {
        throw new RuleError('INVALID_QUEST_STEP');
      }
      startQuestInternal(save, template, action.seed ?? makeId('s', ctx.now), prefix, content, ctx);
      break;
    }

    case 'skipQuest': {
      const q = save.quests.find((x) => x.questId === action.questId);
      if (!q) throw new RuleError('UNKNOWN_QUEST');
      q.status = 'skipped';
      break;
    }

    case 'skipQuestStep': {
      const q = save.quests.find((x) => x.questId === action.questId);
      const template = q ? content.templates.get(q.templateId) : undefined;
      if (!q || !template) throw new RuleError('UNKNOWN_QUEST');
      if (!template.skippable) throw new RuleError('NOT_SKIPPABLE', '这一步不能跳过哦');
      if (q.stepIndex < template.steps.length) {
        if (q.stepId !== template.steps[q.stepIndex]?.stepId) throw new RuleError('INVALID_QUEST_STEP');
        q.stepIndex++;
        commitQuestCursor(q, template.steps);
        q.stepState = { done: [], flag: false };
        bump(save.progress, 'skippedSteps');
      }
      break;
    }

    case 'rotateWishes':
      save.progress.wishCursor += 1;
      break;

    case 'claimWelcomeFurniture': {
      if (save.progress.storyFlags[WELCOME_FURNITURE_FLAG]) break;
      for (const item of welcomeFurniture()) {
        if (content.furniture.has(item.furnitureId) && !save.inventory.furniture.some((f) => f.furnitureId === item.furnitureId)) {
          save.inventory.furniture.push(item);
        }
      }
      save.progress.storyFlags[WELCOME_FURNITURE_FLAG] = true;
      break;
    }

    case 'buy': {
      const id = action.id;
      let price = -1;
      let owned = false;
      if (action.kind === 'item') {
        const item = content.item(id);
        if (!item) throw new RuleError('UNKNOWN_ITEM');
        price = item.price;
        owned = !!item.none || save.inventory.ownedItems.includes(id);
      } else if (action.kind === 'furniture') {
        const def = content.furniture.get(id);
        if (!def) throw new RuleError('UNKNOWN_ITEM');
        price = def.price;
        owned = save.inventory.furniture.some((f) => f.furnitureId === id);
      } else {
        const theme = content.roomThemes.get(id);
        if (!theme) throw new RuleError('UNKNOWN_ITEM');
        price = theme.price;
        owned = save.inventory.ownedThemes.includes(id);
      }
      if (owned) throw new RuleError('ALREADY_OWNED', '已经拥有啦');
      // 空槽、只能由服务解锁的（发型 / 发色）、NPC 专属的不卖（和服务端同一判定）
      if (action.kind === 'item' && !isPlayerGrantable(content.item(id)!)) throw new RuleError('CANNOT_BUY', '这件不能购买');
      // 衣柜容量：已拥有数到了 MAX_OWNED_ITEMS 就不能再买，在扣钱之前拒绝
      if (action.kind === 'item' && save.inventory.ownedItems.length >= MAX_OWNED_ITEMS) {
        throw new RuleError('WARDROBE_FULL', '衣柜已经装满啦，先整理一下吧！');
      }
      if (save.inventory.coins < price) {
        throw new RuleError('INSUFFICIENT', `还差 ${price - save.inventory.coins} 个星星币`);
      }
      // 买包前置检查 MAX_BAGS（绝不扣钱后因达到包上限而丢包）
      const buyingBagSkin = action.kind === 'item' ? WEARABLE_BAG_SKIN_MAP[id] : undefined;
      const curPhysForBuy = buyingBagSkin
        ? normalizePhysicalInventory(
            save.inventory.physical,
            save.profile.characterId,
            save.inventory.pantry,
            save.inventory.treats,
            save.inventory.ownedItems,
          )
        : null;
      if (buyingBagSkin && curPhysForBuy && !curPhysForBuy.bags.some((b) => b.skinId === id) && curPhysForBuy.bags.length >= MAX_BAGS) {
        throw new RuleError('BAG_FULL', '你的衣柜包包已经放满啦，先整理一下吧！');
      }
      // 交易原子提交：扣随身钱包（容量感知找零，严禁越权花存钱罐/银行）与发货原子完成
      const curCash = ensureCashWallet(save);
      const tier: WalletTierId = save.inventory.walletTier ?? 'starter';
      const receiptsCount = save.inventory.walletReceipts?.length ?? 0;
      const settled = debitAmountFromWallet(curCash, price, tier, receiptsCount);
      if (!settled.ok) {
        if (settled.reason === 'INSUFFICIENT_FUNDS' || settled.reason === 'INVALID_PAID') {
          throw new RuleError('INSUFFICIENT', `还差 ${Math.max(1, price - sumCash(curCash))} 个星星币`);
        }
        throw new RuleError('WALLET_FULL', settled.guidanceZh);
      }
      syncCashFields(save, settled.nextWallet);
      if (action.kind === 'item') {
        save.inventory.ownedItems.push(id);
        if (buyingBagSkin && curPhysForBuy && !curPhysForBuy.bags.some((b) => b.skinId === id)) {
          curPhysForBuy.bags.push({
            instanceId: `bag_skin_${id}`,
            defId: buyingBagSkin.defId,
            skinId: id,
            ownerId: save.profile.characterId,
            location: { kind: 'home_storage', containerId: 'wardrobe' },
          });
          curPhysForBuy.revision += 1;
          save.inventory.physical = curPhysForBuy;
        }
      } else if (action.kind === 'furniture') save.inventory.furniture.push({ instanceId: makeId('f', ctx.now), furnitureId: id });
      else save.inventory.ownedThemes.push(id);
      ctx.journal.push({ kind: 'purchase', id, price });
      applyEvent(save, { type: 'buy', kind: action.kind, id, price }, content, ctx);
      break;
    }

    case 'place': {
      const room = roomOf(save, action.room);
      const inst = save.inventory.furniture.find((f) => f.instanceId === action.instanceId);
      const def = inst ? content.furniture.get(inst.furnitureId) : undefined;
      if (!inst || !def) throw new RuleError('UNKNOWN_ITEM');
      if (action.room !== 'home' && !def.rooms.includes(action.room)) throw new RuleError('CANNOT_PLACE', '这件家具不属于这个房间');
      if (save.rooms.some((other) => other.roomId !== room.roomId && other.furniture.some((p) => p.instanceId === inst.instanceId))) {
        throw new RuleError('CANNOT_PLACE', '请先从另一个房间收纳这件家具');
      }
      const rotation = normalizeRotation(def, action.rotation);
      const bounds = action.room === 'home' ? { minCol: HOME_MIN_COL, maxCol: HOME_MAX_COL } : undefined;
      if (!canPlace(content.furniture, room.furniture, def, action.x, action.y, rotation, inst.instanceId, bounds)) {
        throw new RuleError('CANNOT_PLACE', '这里放不下哦');
      }
      const z = Math.max(-5, Math.min(5, Math.trunc(action.z) || 0));
      const moving = room.furniture.find((p) => p.instanceId === inst.instanceId);
      if (moving) {
        Object.assign(moving, { x: action.x, y: action.y, rotation, z, placedAt: ctx.now });
      } else {
        room.furniture.push({
          instanceId: inst.instanceId,
          furnitureId: inst.furnitureId,
          x: action.x,
          y: action.y,
          rotation,
          z,
          state: {},
          placedAt: ctx.now,
        });
      }
      applyEvent(save, { type: 'place', room: action.room, furniture: def.id }, content, ctx);
      break;
    }

    case 'storeFurniture': {
      const room = roomOf(save, action.room);
      const before = room.furniture.length;
      room.furniture = room.furniture.filter((p) => p.instanceId !== action.instanceId);
      if (room.furniture.length === before) throw new RuleError('NOT_FOUND', '这件家具不在这里');
      if (room.sceneItems?.length) {
        room.sceneItems = relocateItemsOnFurnitureRemoved(room.sceneItems, action.instanceId);
      }
      break;
    }

    case 'setFurnitureState': {
      const room = roomOf(save, action.room);
      const placed = room.furniture.find((p) => p.instanceId === action.instanceId);
      if (!placed) throw new RuleError('NOT_FOUND', '这件家具不在这里');
      const wasOn = placed.state.on === true;
      for (const [key, value] of Object.entries(action.state)) {
        if (key.length > 24) continue;
        if (typeof value === 'boolean') placed.state[key] = value;
        else if (typeof value === 'string') placed.state[key] = value.slice(0, 24);
      }
      const on = action.state.on;
      if (action.room === 'home' && typeof on === 'boolean' && wasOn !== on &&
          content.furniture.get(placed.furnitureId)?.interactive?.includes('light')) {
        applyEvent(save, { type: 'interact', key: on ? 'light:on' : 'light:off' }, content, ctx);
      }
      break;
    }

    case 'setRoomTheme': {
      if (!content.roomThemes.has(action.themeId)) throw new RuleError('UNKNOWN_ITEM');
      if (!save.inventory.ownedThemes.includes(action.themeId)) throw new RuleError('NOT_OWNED', '还没有这个主题哦');
      roomOf(save, action.room).themeId = action.themeId;
      break;
    }

    case 'setAmbience': {
      const room = roomOf(save, action.room);
      if (action.time) {
        room.ambience.time = action.time;
        applyEvent(save, { type: 'interact', key: `time:${action.time}` }, content, ctx);
      }
      if (action.weather) {
        room.ambience.weather = action.weather;
        applyEvent(save, { type: 'interact', key: `weather:${action.weather}` }, content, ctx);
      }
      break;
    }

    case 'saveLayout': {
      const room = roomOf(save, action.room);
      const name = cleanText(action.name, PRESET_NAME_MAX) || '我的方案';
      const layout = { id: action.layoutId ?? makeId('l', ctx.now), name, themeId: room.themeId, furniture: clone(room.furniture) };
      const idx = room.layouts.findIndex((l) => l.id === layout.id);
      if (idx >= 0) room.layouts[idx] = layout;
      else {
        if (room.layouts.length >= MAX_LAYOUTS) room.layouts.shift();
        room.layouts.push(layout);
      }
      break;
    }

    case 'undoRecommendedHome': {
      const home = roomOf(save, 'home');
      const bounds = { minCol: HOME_MIN_COL, maxCol: HOME_MAX_COL };
      const used = new Set(save.rooms.filter(r => r !== home).flatMap(r => r.furniture.map(p => p.instanceId)));
      const previous = clone(action.previous);
      for (const p of previous) {
        const def = content.furniture.get(p.furnitureId);
        if (!def || used.has(p.instanceId) ||
            !save.inventory.furniture.some(f => f.instanceId === p.instanceId && f.furnitureId === p.furnitureId) ||
            !canPlace(content.furniture, previous, def, p.x, p.y, p.rotation, p.instanceId, bounds)) {
          throw new RuleError('CANNOT_PLACE');
        }
        used.add(p.instanceId);
        p.state = home.furniture.find(f => f.instanceId === p.instanceId)?.state ?? p.state;
      }
      for (const p of home.furniture) {
        if (used.has(p.instanceId)) continue;
        if (home.sceneItems?.length) home.sceneItems = relocateItemsOnFurnitureRemoved(home.sceneItems, p.instanceId);
        if (home.petSpot.kind === 'furniture' && home.petSpot.instanceId === p.instanceId) {
          home.petSpot = { kind: 'floor', x: 0.5, y: 0.86 };
        }
      }
      home.furniture = previous;
      break;
    }

    case 'recommendHome': {
      const home = roomOf(save, 'home');
      const { placed, stored } = recommendHome(content, save);
      if (!placed.length || validateHomeStarterLayout(content, placed).length) throw new RuleError('CANNOT_PLACE');
      for (const item of stored) {
        if (home.sceneItems?.length) home.sceneItems = relocateItemsOnFurnitureRemoved(home.sceneItems, item.instanceId);
        if (home.petSpot.kind === 'furniture' && home.petSpot.instanceId === item.instanceId) {
          home.petSpot = { kind: 'floor', x: 0.5, y: 0.86 };
        }
      }
      home.furniture = placed;
      break;
    }

    case 'applyLayout': {
      const room = roomOf(save, action.room);
      const layout = room.layouts.find((l) => l.id === action.layoutId);
      if (!layout) throw new RuleError('NOT_FOUND', '找不到这个方案');
      const away = new Set(save.rooms.filter((other) => other.roomId !== room.roomId).flatMap((other) => other.furniture.map((p) => p.instanceId)));
      if (layout.furniture.some((p) => away.has(p.instanceId))) throw new RuleError('CANNOT_PLACE', '请先收纳方案中摆在另一个房间的家具');
      room.furniture = clone(layout.furniture);
      if (save.inventory.ownedThemes.includes(layout.themeId)) room.themeId = layout.themeId;
      break;
    }

    case 'deleteLayout': {
      const room = roomOf(save, action.room);
      room.layouts = room.layouts.filter((l) => l.id !== action.layoutId);
      break;
    }

    case 'setPetSpot': {
      const home = roomOf(save, 'home');
      const spot = action.spot;
      if (spot.kind === 'floor') {
        const { x, y } = spot;
        if (!(Number.isFinite(x) && Number.isFinite(y)) || x < 0 || x > 1 || y < 0 || y > 1) {
          throw new RuleError('INVALID_SPOT');
        }
        home.petSpot = { kind: 'floor', x, y };
      } else {
        const placed = home.furniture.find((p) => p.instanceId === spot.instanceId);
        const def = placed ? content.furniture.get(placed.furnitureId) : undefined;
        if (!placed || !def?.canHoldPet) throw new RuleError('INVALID_SPOT', '这里不能待哦');
        home.petSpot = { kind: 'furniture', instanceId: placed.instanceId, relation: spot.relation };
        applyEvent(save, { type: 'petPlace', furniture: def.id, relation: spot.relation }, content, ctx);
      }
      break;
    }

    case 'petAction': {
      const def = content.petDef(save.pet.kind);
      if (!def || !def.actions.includes(action.action)) throw new RuleError('INVALID_PET_ACTION');
      if (!save.pet.unlockedActions.includes(action.action)) throw new RuleError('INVALID_PET_ACTION', '还没有解锁这个动作');
      if (action.practice) {
        recordLearning(save.learning, [`en.pet.${action.action}`], action.practice, ctx.now, '宠物心愿');
      }
      if (action.action === 'sleep') save.pet.sleeping = !save.pet.sleeping;
      save.pet.affinity = Math.min(999, save.pet.affinity + 1);
      save.pet.mood = 100;
      const eco = content.raw.economy;
      if (!save.pet.firstActions.includes(action.action)) {
        save.pet.firstActions.push(action.action);
        grantReward(
          save,
          ctx,
          `pet:${save.profile.characterId}:first:${action.action}`,
          { coins: [eco.petFirstAction.coins, eco.petFirstAction.coins], stars: eco.petFirstAction.stars },
          '和小伙伴互动',
        );
      }
      if (action.action === def.favorite && !save.pet.favoriteFound) {
        save.pet.favoriteFound = true;
        ctx.journal.push({ kind: 'petFavorite' });
        if (!save.pet.unlockedActions.includes('wash')) {
          save.pet.unlockedActions.push('wash');
          ctx.journal.push({ kind: 'unlock', id: 'pet.wash' });
        }
      }
      if (save.pet.affinity >= 5 && !save.pet.unlockedActions.includes('brush')) {
        save.pet.unlockedActions.push('brush');
        ctx.journal.push({ kind: 'unlock', id: 'pet.brush' });
      }
      if (save.pet.affinity >= 2 && !save.pet.unlockedActions.includes('sleep')) {
        save.pet.unlockedActions.push('sleep');
        ctx.journal.push({ kind: 'unlock', id: 'pet.sleep' });
      }
      applyEvent(save, { type: 'pet', action: action.action }, content, ctx);
      break;
    }

    case 'petAccessory': {
      assertOwnedItem(save, content, action.itemId, 'petAcc');
      save.pet.accessory = action.itemId;
      break;
    }

    case 'renamePet':
      save.pet.name = cleanText(action.name, PET_NAME_MAX) || save.pet.name;
      break;

    case 'saveFashionDraft': {
      const revision = save.inventory.fashionDraftRevision ?? 0;
      if (revision !== action.expectedRevision) throw new RuleError('SAVE_CONFLICT', '草稿已更新，继续最新一步吧。');
      if (!Number.isSafeInteger(revision + 1) || (action.draft !== null && !validStudioDraft(action.draft, revision + 1))) {
        throw new RuleError('INVALID_ACTION', '这份纸样暂时打不开。');
      }
      save.inventory.fashionDraft = action.draft === null ? null : clone(action.draft);
      save.inventory.fashionDraftRevision = revision + 1;
      break;
    }

    case 'savePreset': {
      const outfit = normalizeOutfit(action.outfit, content);
      if (outfit.unknownIds.length) throw new RuleError('UNKNOWN_ITEM');
      // 55 号 §7：保存搭配时核对全部 16 槽（含隐藏槽）的拥有权，不能借预设保存绕过衣柜/购买
      for (const slot of SLOTS) assertOwnedItem(save, content, outfit.outfit[slot], slot);
      const name = cleanText(action.name, PRESET_NAME_MAX) || '我的搭配';
      const presets = save.inventory.presets;
      const idx = action.presetId ? presets.findIndex((p) => p.id === action.presetId) : -1;
      if (idx >= 0) presets[idx] = { ...presets[idx], name, outfit: outfit.outfit };
      else {
        // 55 号 §7：重复点保存（同名同搭配）不增加条数；改名或改搭配才是新方案
        const duplicate = presets.find((p) => p.name === name && SLOTS.every((slot) => p.outfit[slot] === outfit.outfit[slot]));
        if (duplicate) break;
        if (presets.length >= content.raw.economy.maxPresets) throw new RuleError('PRESET_FULL', '搭配方案存满啦');
        presets.push({ id: action.presetId ?? makeId('w', ctx.now), name, outfit: outfit.outfit });
      }
      break;
    }

    case 'deletePreset':
      save.inventory.presets = save.inventory.presets.filter((p) => p.id !== action.presetId);
      break;

    case 'savePhoto': {
      const bg = content.background(action.photo.background);
      if (!bg) throw new RuleError('INVALID_PHOTO');
      if (typeof action.photo.svg !== 'string' || !action.photo.svg.length || action.photo.svg.length > MAX_SVG_LENGTH) {
        throw new RuleError('INVALID_PHOTO', '照片数据不正确');
      }
      if (!isSafeSvg(action.photo.svg)) throw new RuleError('INVALID_PHOTO', '照片数据不正确');
      const look = normalizeLookSafe(action.photo.look, content);
      const stickers: StickerPlacement[] = (action.photo.stickers ?? [])
        .filter((s) => s && typeof s.id === 'string')
        .slice(0, 8)
        .map((s) => ({
          id: s.id.slice(0, 48),
          x: clamp01(s.x),
          y: clamp01(s.y),
          size: Math.max(16, Math.min(200, Number(s.size) || 48)),
        }));
      const png = action.photo.png && action.photo.png.size <= MAX_PNG_BYTES ? action.photo.png : undefined;
      // 相册满了：删掉最早拍的一张（按拍摄时间找，不依赖数组顺序）
      if (save.album.length >= content.raw.economy.maxPhotos) {
        let oldest = save.album[0];
        for (const photo of save.album) if ((Number(photo.createdAt) || 0) < (Number(oldest.createdAt) || 0)) oldest = photo;
        save.album = save.album.filter((a) => a !== oldest);
        // 43 号 H08：被挤出去的照片如果挂在相框里，相框同步清空
        clearPhotoRefs(save, oldest.photoId);
      }
      const now = ctx.now;
      save.album.push({
        photoId: action.photo.photoId ?? makeId('p', now),
        characterId: save.profile.characterId,
        sceneId: action.photo.sceneId,
        createdAt: now,
        background: bg.id,
        expression: action.photo.expression,
        pose: action.photo.pose,
        look: look.look,
        subjectName: cleanText(action.photo.subjectName, NICKNAME_MAX),
        stickers,
        svg: action.photo.svg,
        ...(png ? { png } : {}),
      });
      applyEvent(save, { type: 'photo', background: bg.id }, content, ctx);
      break;
    }

    case 'deletePhoto':
      save.album = save.album.filter((a) => a.photoId !== action.photoId);
      clearPhotoRefs(save, action.photoId);
      break;

    case 'setPhotoFrame': {
      // 43 号 H08：相框里只能挂相册里已有的游戏照片；取下用 null。不拍照、不生成图片
      const room = roomOf(save, action.room);
      const placed = room.furniture.find((p) => p.instanceId === action.instanceId);
      const def = placed ? content.furniture.get(placed.furnitureId) : undefined;
      if (!placed || def?.id !== 'photo_wall') throw new RuleError('NOT_FOUND', '这里没有照片展示墙');
      if (!Number.isInteger(action.frame) || action.frame < 0 || action.frame > 2) throw new RuleError('INVALID_FRAME', '没有这个相框');
      if (action.photoId !== null && typeof action.photoId !== 'string') throw new RuleError('INVALID_PHOTO');
      if (action.photoId !== null && !save.album.some((a) => a.photoId === action.photoId)) throw new RuleError('NOT_FOUND', '相册里没有这张照片');
      const current = room.photoWall?.[action.instanceId] ?? [null, null, null];
      const frames: [string | null, string | null, string | null] = [current[0] ?? null, current[1] ?? null, current[2] ?? null];
      frames[action.frame] = action.photoId;
      room.photoWall = { ...(room.photoWall ?? {}), [action.instanceId]: frames };
      break;
    }

    case 'saveCustomRecipe': {
      const def = content.recipes.get(action.recipe.recipe);
      if (!def) throw new RuleError('UNKNOWN_RECIPE');
      const toppings = action.recipe.toppings.filter((t) => content.raw.recipes.toppings.includes(t)).slice(0, 8);
      if (save.inventory.customRecipes.length >= MAX_CUSTOM_RECIPES) save.inventory.customRecipes.shift();
      save.inventory.customRecipes.push({
        id: makeId('r', ctx.now),
        name: cleanText(action.recipe.name, 12) || def.name,
        recipe: def.id,
        toppings,
        createdAt: ctx.now,
      });
      break;
    }

    case 'deleteCustomRecipe':
      save.inventory.customRecipes = save.inventory.customRecipes.filter((r) => r.id !== action.id);
      break;

    case 'learning':
      recordLearning(save.learning, action.skillIds, action.outcome, ctx.now, action.label);
      for (const id of action.skillIds) {
        if (id.startsWith('math.')) {
          adjustLevel(save.learning, id, action.outcome, levelCapFor(save.settings.curriculum, id.slice(5) as MathTemplateId));
        }
      }
      break;

    case 'activityEvidence': {
      // 43 号 H16：一局活动的结构化证据。规则核心按实例 id 重新算题核对答案；同一局重复提交不累计
      const entry = buildActivityEvidence(action.evidence, content, ctx.now);
      if (!appendEvidence(save.learning, entry)) break;
      if (!action.evidence.questBound && EVIDENCE_PLAY_MODES.includes(entry.activityId)) bump(save.progress, `activity.${entry.activityId}`);
      break;
    }

    case 'questHint': {
      // 43 号 H12：心愿里看过中文提示，完成时按「提示后完成」记录
      if (save.quests.some((q) => q.questId === action.questId && q.status === 'active')) {
        save.progress.storyFlags[`questhint:${action.questId}`] = true;
      }
      break;
    }

    case 'orderServed': {
      const def = content.recipes.get(action.recipe);
      if (!def) throw new RuleError('UNKNOWN_RECIPE');
      const tier = tierArg(action.tier, 1);
      // 心愿 / 故事订单的奖励来自任务本身；散客订单按接单时选的难度星级，按订单号只发一次奖励、只计一次「完成订单」
      const eventId = `order:${action.orderId}`;
      const first = action.source === 'walkin' && !save.progress.claimedEventIds.includes(eventId);
      if (action.source === 'walkin') grantReward(save, ctx, eventId, tierReward(content, tier), `${def.name}订单`);
      if (first) bump(save.progress, 'orders');
      applyEvent(save, { type: 'cook', recipe: def.id, toppings: [...action.toppings] }, content, ctx);
      if (action.math) {
        applyEvent(save, { type: 'pay', templateId: action.math.templateId, outcome: action.math.outcome }, content, ctx);
        recordLearning(save.learning, [`math.${action.math.templateId}`], action.math.outcome, ctx.now, def.name);
        adjustLevel(
          save.learning,
          `math.${action.math.templateId}`,
          action.math.outcome,
          levelCapFor(save.settings.curriculum, action.math.templateId),
        );
      } else {
        applyEvent(save, { type: 'serve', scene: 'bakery', recipe: def.id }, content, ctx);
      }
      break;
    }

    // ───────────────────── 43 号 H11：散客订单快照（先生成落盘，再展示） ─────────────────────
    case 'startWalkInOrder': {
      const problem = walkInOrderProblem(action.order, content);
      if (problem) throw new RuleError(problem, '这一单现在生成不了');
      if (save.progress.activeOrder) throw new RuleError('ORDER_ACTIVE', '已经有一张散客订单在做了');
      save.progress.activeOrder = cleanWalkInOrder(action.order);
      bump(save.progress, 'walkinOrders');
      break;
    }

    case 'advanceWalkInOrder': {
      const active = save.progress.activeOrder;
      if (!active || active.orderId !== action.orderId) throw new RuleError('ORDER_EXPIRED', '这一单已经换了');
      if (!Number.isInteger(action.completedSteps) || action.completedSteps < active.completedSteps || action.completedSteps > active.items.length) {
        throw new RuleError('ORDER_STEPS');
      }
      if (action.phase !== 'cook' && action.phase !== 'choose' && action.phase !== 'math') throw new RuleError('ORDER_PHASE');
      active.completedSteps = action.completedSteps;
      active.phase = action.phase;
      break;
    }

    case 'serveWalkInOrder': {
      const active = save.progress.activeOrder;
      const eventId = `order:${action.orderId}`;
      // 同一张单重复提交（连点、重试）：上一笔已经发过奖励，这次什么都不做
      if (save.progress.claimedEventIds.includes(eventId)) break;
      if (!active || active.orderId !== action.orderId) throw new RuleError('ORDER_EXPIRED', '这一单已经换了');
      const served = Array.isArray(action.items) ? action.items : [];
      // 端上来的必须就是这一单里点的东西（食谱和顺序都一致）
      if (served.length !== active.items.length || served.some((it, i) => !it || it.recipe !== active.items[i].recipe)) {
        throw new RuleError('ORDER_MISMATCH', '端上来的和客人点的不一样');
      }
      for (const it of served) {
        if (!content.recipes.has(it.recipe)) throw new RuleError('UNKNOWN_RECIPE');
        for (const topping of it.toppings ?? []) if (!content.raw.recipes.toppings.includes(topping)) throw new RuleError('UNKNOWN_ITEM', '不认识这种顶料');
      }
      const math = action.math;
      if (math && (math.templateId !== active.mathTemplate || !isOutcome(math.outcome))) throw new RuleError('ORDER_MISMATCH', '这道结账题和这一单对不上');
      const firstName = content.recipes.get(active.items[0].recipe)!.name;
      const first = !save.progress.claimedEventIds.includes(eventId);
      grantReward(save, ctx, eventId, tierReward(content, active.tier), `${firstName}订单`);
      if (first) bump(save.progress, 'orders');
      for (const it of served) applyEvent(save, { type: 'cook', recipe: it.recipe, toppings: [...(it.toppings ?? [])] }, content, ctx);
      if (math) {
        applyEvent(save, { type: 'pay', templateId: math.templateId, outcome: math.outcome }, content, ctx);
        recordLearning(save.learning, [`math.${math.templateId}`], math.outcome, ctx.now, firstName);
        adjustLevel(save.learning, `math.${math.templateId}`, math.outcome, levelCapFor(save.settings.curriculum, math.templateId));
      } else {
        applyEvent(save, { type: 'serve', scene: 'bakery', recipe: active.items[0].recipe }, content, ctx);
      }
      save.progress.activeOrder = null;
      save.progress.recentOrderSignatures = appendOrderSignature(save.progress.recentOrderSignatures, orderSignature(active.items, active.mathTemplate));
      break;
    }

    case 'cancelWalkInOrder': {
      const active = save.progress.activeOrder;
      // 已经完成或已经放弃过：什么都不做
      if (!active || active.orderId !== action.orderId) break;
      save.progress.activeOrder = null;
      save.progress.recentOrderSignatures = appendOrderSignature(save.progress.recentOrderSignatures, orderSignature(active.items, active.mathTemplate));
      break;
    }

    case 'shopHelp': {
      const { characterId } = save.profile;
      const round = save.progress.metrics.shopHelp ?? 0;
      const stock = homeGoods(content);
      const goods = [...stock.furniture, ...stock.theme];
      const ids = homeCheckoutPair(characterId, round, save.learning.levels['math.add100'] ?? 0, goods);
      if (!ids || action.round !== round || !['independent', 'hinted'].includes(action.outcome)) {
        throw new RuleError('INVALID_ORDER', '请查看当前的收银单');
      }
      const total = ids.reduce((sum, id) => sum + (goods.find(item => item.id === id)?.unitPrice ?? NaN), 0);
      if (total !== action.answer) throw new RuleError('ORDER_MISMATCH', '再算算两件商品的总价');
      const eco = content.raw.economy;
      grantReward(save, ctx, `shophelp:${homeCheckoutId(characterId, round)}`, { coins: eco.shopHelp.coins, stars: eco.shopHelp.stars }, '帮忙收银');
      bump(save.progress, 'shopHelp');
      recordLearning(save.learning, ['math.add100'], action.outcome, ctx.now, '帮忙收银');
      adjustLevel(save.learning, 'math.add100', action.outcome, levelCapFor(save.settings.curriculum, 'add100'));
      applyEvent(save, { type: 'pay', templateId: 'add100', outcome: action.outcome }, content, ctx);
      break;
    }

    // ───────────────────── P1：难度星级、英语屋、魔法花园 ─────────────────────
    case 'localOrder': {
      // 时尚馆里不在心愿板上的临时客人：按难度星级发一次奖励，记一次英语练习
      if (typeof action.orderId !== 'string' || !action.orderId) throw new RuleError('INVALID_ORDER');
      if (!isOutcome(action.outcome)) throw new RuleError('INVALID_OUTCOME');
      const tier = tierArg(action.tier, 1);
      const key = `local:${action.orderId}`;
      assertFresh(save, key);
      const skillIds = wordSkills(action.skillIds, content);
      recordLearning(save.learning, skillIds, action.outcome, ctx.now, '客人的愿望');
      grantReward(save, ctx, key, tierReward(content, tier), '客人的愿望');
      if (tier === 3 && action.outcome === 'independent') grantBonus(save, ctx, key, content);
      applyEvent(save, { type: 'serve', scene: 'boutique' }, content, ctx);
      break;
    }

    case 'orderBonus': {
      // 心愿里的三星单：没看中文提示、没听错就完成时的「听音辨词」额外奖励。用了提示就什么都不发，也不提示
      if (typeof action.key === 'string' && action.key && action.outcome === 'independent') grantBonus(save, ctx, action.key, content);
      break;
    }

    case 'englishSet': {
      // 星光英语屋做完一组题。整组都独立完成才发奖励；第几组记在指标里，所以同一组不会发两次。
      const topic = englishTopic(action.topic);
      if (!topic) throw new RuleError('UNKNOWN_TOPIC');
      if (!action.independent) break;
      const key = `en:${topic.id}`;
      const round = (save.progress.metrics[key] ?? 0) + 1;
      const mode = action.mode === 'sentence' ? 'sentence' : 'word';
      if (grantReward(save, ctx, `en-set:${topic.id}:${round}`, content.raw.economy.englishRound[mode], `英语屋 · ${topic.title}`)) {
        bump(save.progress, key);
        bump(save.progress, 'englishSets');
      }
      break;
    }

    case 'gardenPlant': {
      const plot = gardenOf(save).plots[action.plot];
      if (!plot) throw new RuleError('NO_SUCH_PLOT');
      if (!isFlower(action.flower)) throw new RuleError('UNKNOWN_FLOWER');
      if (plot.stage !== 0) throw new RuleError('PLOT_BUSY', '这块花圃已经种上花啦');
      plot.flower = action.flower;
      plot.stage = 1;
      break;
    }

    case 'gardenCare': {
      const plot = gardenOf(save).plots[action.plot];
      if (!plot) throw new RuleError('NO_SUCH_PLOT');
      if (!plot.flower || plot.stage < 1 || plot.stage > 2) throw new RuleError('PLOT_NOT_READY', plot.stage === 3 ? '花已经开啦，快来采摘' : '这块花圃还没有种花哦');
      plot.stage = (plot.stage + 1) as PlantStage;
      break;
    }

    case 'gardenHarvest': {
      const garden = gardenOf(save);
      const plot = garden.plots[action.plot];
      if (!plot) throw new RuleError('NO_SUCH_PLOT');
      if (!plot.flower || plot.stage !== 3) throw new RuleError('PLOT_NOT_READY', '花还没开呢，再浇浇水、晒晒太阳吧');
      const flower = plot.flower;
      plot.flower = null;
      plot.stage = 0;
      garden.flowers[flower] = Math.min(MAX_FLOWERS, garden.flowers[flower] + HARVEST_YIELD);
      applyEvent(save, { type: 'harvest', flower }, content, ctx);
      break;
    }

    case 'gardenBouquet': {
      const garden = gardenOf(save);
      if (typeof action.orderId !== 'string' || !action.orderId) throw new RuleError('INVALID_ORDER');
      if (!isOutcome(action.outcome)) throw new RuleError('INVALID_OUTCOME');
      const tier = tierArg(action.tier, 1);
      if (tier === 3) throw new RuleError('INVALID_TIER');
      const key = `bouquet:${action.orderId}`;
      assertFresh(save, key);
      // 花篮里的花才拿得出来：每一种都不能超过现有的，花束里至少要有一朵
      const used = flowerCounts();
      for (const id of FLOWER_IDS) {
        const count = action.used?.[id];
        if (count === undefined) continue;
        if (!Number.isInteger(count) || count < 0) throw new RuleError('INVALID_BOUQUET');
        used[id] = count;
        if (count > garden.flowers[id]) throw new RuleError('NOT_ENOUGH_FLOWERS', '花篮里的花还不够，去苗圃再种一些吧');
      }
      if (!FLOWER_IDS.some((id) => used[id] > 0)) throw new RuleError('EMPTY_BOUQUET', '花束里还没有花哦');
      for (const id of FLOWER_IDS) garden.flowers[id] -= used[id];
      garden.bouquets += 1;
      bump(save.progress, 'bouquets');
      const skillIds = wordSkills(action.skillIds ?? [], content);
      if (action.skillIds?.includes('math.count')) skillIds.push('math.count');
      recordLearning(save.learning, skillIds, action.outcome, ctx.now, '花束订单');
      for (const id of skillIds) {
        if (id.startsWith('math.')) adjustLevel(save.learning, id, action.outcome, levelCapFor(save.settings.curriculum, id.slice(5) as MathTemplateId));
      }
      grantReward(save, ctx, key, content.raw.economy.gardenBouquet[`tier${tier}`], '花束订单');
      break;
    }

    case 'setSettings': {
      const patch: Record<string, unknown> = { ...action.patch };
      delete patch.characterId;
      if ('parentPin' in patch) patch.parentPin = cleanText(String(patch.parentPin ?? ''), 8).replace(/\D/g, '');
      if ('restMinutes' in patch) patch.restMinutes = Math.max(0, Math.min(180, Math.trunc(Number(patch.restMinutes) || 0)));
      // 英语朗读的声音包：只接受「设备自带」或清单里能用的声音包，别的值当作没有改这一项
      if ('voiceEn' in patch) {
        const id = typeof patch.voiceEn === 'string' ? patch.voiceEn : '';
        if (id === SYSTEM_VOICE || content.voice(id)) patch.voiceEn = id;
        else delete patch.voiceEn;
      }
      if ('languageMode' in patch && !['en-zh', 'en', 'zh-en'].some((mode) => mode === patch.languageMode)) delete patch.languageMode;
      for (const key of ['actionVoice', 'voiceFallback']) if (key in patch && typeof patch[key] !== 'boolean') delete patch[key];
      Object.assign(save.settings, patch);
      break;
    }

    case 'setNickname':
      save.profile.nickname = cleanText(action.nickname, NICKNAME_MAX) || save.profile.nickname;
      break;

    case 'finishTutorial':
      save.profile.tutorialDone = true;
      break;

    case 'exchangeWallet': {
      const cur = normalizeWallet(save.inventory.wallet, save.inventory.coins);
      if (action.op === 'break') {
        if (!isDenom(action.denom) || action.denom === 1) throw new RuleError('INVALID_EXCHANGE', '这枚硬币已经是最小面额啦');
        const next = breakDenom(cur, action.denom, action.variant ?? 'default');
        if (!next) throw new RuleError('INVALID_EXCHANGE', '钱包里没有这张面额哦');
        syncCashFields(save, legacyWalletToCashBag(next));
      } else if (action.op === 'merge') {
        const res = applyMergeRule(cur, action.ruleId);
        if (!res) throw new RuleError('INVALID_EXCHANGE', '暂时没有可以合并的零钱哦');
        syncCashFields(save, legacyWalletToCashBag(res.next));
      } else {
        const next = consolidateWallet(cur);
        syncCashFields(save, legacyWalletToCashBag(next));
      }
      break;
    }

    case 'checkoutPurchase': {
      if (typeof action.orderId !== 'string' || !action.orderId) throw new RuleError('INVALID_ORDER');
      const key = `checkout:${action.orderId}`;
      assertFresh(save, key);
      let total = Math.trunc(Number(action.total));
      if (!Number.isInteger(total) || total < 0) throw new RuleError('INVALID_AMOUNT');
      // 星光超市走权威本地报价校验（§16.3 / M9）：按目录单价重算总价，拒收未知 SKU / 非法数量 / 篡改金额 / 重复主题
      if (action.scene === 'supermarket') {
        const goods = action.goods ?? [];
        const marketLines: CartLine[] = [];
        for (const g of goods) {
          if (g.kind !== 'pantry' && g.kind !== 'material' && g.kind !== 'theme' && g.kind !== 'furniture') {
            throw new RuleError('UNKNOWN_ITEM', '商品不在超市目录中');
          }
          const q = Number(g.qty ?? 1);
          if (!Number.isInteger(q) || q <= 0) throw new RuleError('INVALID_AMOUNT', '商品数量必须为正整数');
          marketLines.push({ id: g.id, kind: g.kind, qty: q });
        }
        const quote = computeSupermarketQuote(marketLines, {
          content,
          materialPrices: worldClock.settings.fashion.materialPrices,
          ownedThemes: save.inventory.ownedThemes,
        });
        if (!quote.ok) {
          if (quote.error === 'ALREADY_OWNED') throw new RuleError('ALREADY_OWNED', '这套主题已经拥有啦');
          if (quote.error === 'INVALID_QTY' || quote.error === 'EMPTY_CART') throw new RuleError('INVALID_AMOUNT', '购物车数量不合法');
          throw new RuleError('UNKNOWN_ITEM', '商品不在星光超市目录中');
        }
        const bagFee = checkoutShoppingBagFee(action.packing?.buyShoppingBags);
        const expectedTotal = quote.total + bagFee;
        if (total !== expectedTotal) {
          throw new RuleError('INVALID_AMOUNT', '结账总价与超市价签不一致');
        }
        total = expectedTotal;
      }
      const physicalBefore = normalizePhysicalInventory(
        save.inventory.physical,
        save.profile.characterId,
        save.inventory.pantry,
        save.inventory.treats,
        save.inventory.ownedItems,
      );
      const normalizedGoods: CheckoutGoodLine[] = (action.goods ?? []).map((g) => ({
        kind: g.kind,
        id: g.id,
        qty: Math.max(1, Math.min(99, Math.trunc(Number(g.qty) || 1))),
      }));
      // 扣款前预检包具上限（含可穿戴包皮肤、实体包、加购环保袋），满容绝不扣钱
      const addingBags = countNewBagsForGoods(physicalBefore, normalizedGoods, action.packing?.buyShoppingBags ?? 0);
      if (physicalBefore.bags.length + addingBags > MAX_BAGS) {
        throw new RuleError('BAG_FULL', '你的包包已经达到上限啦，先整理一下吧！');
      }
      const curCash = ensureCashWallet(save);
      const tier: WalletTierId = save.inventory.walletTier ?? 'starter';
      const receiptsCount = save.inventory.walletReceipts?.length ?? 0;
      const paidBag = action.paidCash ? cloneCashBag(action.paidCash) : legacyPaidToCashBag(curCash, action.paid);
      const settled = payCashFromWallet(curCash, total, paidBag, tier, receiptsCount);
      if (!settled.ok) {
        if (settled.reason === 'INSUFFICIENT_FUNDS' || settled.reason === 'INVALID_PAID') {
          throw new RuleError('INSUFFICIENT', settled.guidanceZh);
        }
        throw new RuleError('WALLET_FULL', settled.guidanceZh);
      }
      // 校验商品并原子入库（优先遵循显式装包方案，便携商品不静默截断）
      const hasPortable = normalizedGoods.some((g) => isPortableStackKind(g.kind));
      const hasMaterials = normalizedGoods.some(g => g.kind === 'material');
      if (hasMaterials && (action.scene !== 'supermarket' && action.scene !== 'boutique'
          || normalizedGoods.some(g => g.kind === 'material' && !resolveFashionMaterial(g.id)))) throw new RuleError('UNKNOWN_ITEM');
      let nextPhysical = physicalBefore;
      if (action.packing) {
        const packRes = applyCheckoutPackingToState(
          physicalBefore,
          save.profile.characterId,
          action.orderId,
          normalizedGoods,
          action.packing,
          () => makeId('stk', ctx.now),
          ctx.now,
        );
        if (!packRes.ok) throw new RuleError(packRes.code, packRes.messageZh);
        nextPhysical = packRes.next;
      } else if (hasPortable) {
        const autoPlan = buildCheckoutPackingPlan(physicalBefore, normalizedGoods, {
          mapId: action.scene ?? 'supermarket',
          allowNewShoppingBags: 0,
        });
        if (autoPlan.fits) {
          const packRes = applyCheckoutPackingToState(
            physicalBefore,
            save.profile.characterId,
            action.orderId,
            normalizedGoods,
            { buyShoppingBags: 0, allocations: [...autoPlan.allocations] },
            () => makeId('stk', ctx.now),
            ctx.now,
          );
          if (!packRes.ok) throw new RuleError(packRes.code, packRes.messageZh);
          nextPhysical = packRes.next;
        } else {
          if (hasMaterials) throw new RuleError('BAG_FULL', '请先为所有材料选择随身包或领取台。');
          // 离线/历史单测未传 packing 时的回落（真实超市结账强制走显式 packing）
          const fallback = normalizePhysicalInventory(physicalBefore, save.profile.characterId);
          for (const g of normalizedGoods) {
            if (g.kind === 'pantry' || g.kind === 'treat') {
              fallback.stacks.push({
                stackId: makeId('stk', ctx.now),
                itemKind: g.kind,
                sku: g.id,
                quantity: g.qty,
                ownerId: save.profile.characterId,
                location: { kind: 'home_container', containerId: 'fridge' },
              });
            }
          }
          fallback.revision += 1;
          nextPhysical = fallback;
        }
      }

      for (const g of action.goods ?? []) {
        const qty = Math.max(1, Math.min(99, Math.trunc(Number(g.qty) || 1)));
        if (g.kind === 'item') {
          const item = content.item(g.id);
          if (!item) throw new RuleError('UNKNOWN_ITEM');
          if (!item.none && !save.inventory.ownedItems.includes(g.id)) {
            save.inventory.ownedItems.push(g.id);
            const skin = WEARABLE_BAG_SKIN_MAP[g.id];
            if (skin && !nextPhysical.bags.some((b) => b.skinId === g.id) && nextPhysical.bags.length < MAX_BAGS) {
              nextPhysical.bags.push({
                instanceId: `bag_skin_${g.id}`,
                defId: skin.defId,
                skinId: g.id,
                ownerId: save.profile.characterId,
                location: { kind: 'home_storage', containerId: 'wardrobe' },
              });
              nextPhysical.revision += 1;
            }
            applyEvent(save, { type: 'buy', kind: 'item', id: g.id, price: item.price }, content, ctx);
          }
        } else if (g.kind === 'furniture') {
          const def = content.furniture.get(g.id);
          if (!def) throw new RuleError('UNKNOWN_ITEM');
          if (!save.inventory.furniture.some((f) => f.furnitureId === g.id)) {
            save.inventory.furniture.push({ instanceId: makeId('f', ctx.now), furnitureId: g.id });
            applyEvent(save, { type: 'buy', kind: 'furniture', id: g.id, price: def.price }, content, ctx);
          }
        } else if (g.kind === 'theme') {
          const theme = content.roomThemes.get(g.id);
          if (!theme) throw new RuleError('UNKNOWN_ITEM');
          if (!save.inventory.ownedThemes.includes(g.id)) {
            save.inventory.ownedThemes.push(g.id);
            applyEvent(save, { type: 'buy', kind: 'theme', id: g.id, price: theme.price }, content, ctx);
          }
        } else if (g.kind === 'bag' && BAG_DEF_MAP.has(g.id as BagDefId)) {
          for (let i = 0; i < qty; i++) {
            if (nextPhysical.bags.length < MAX_BAGS) {
              nextPhysical.bags.push({
                instanceId: makeId('bag', ctx.now),
                defId: g.id as BagDefId,
                ownerId: save.profile.characterId,
                location: { kind: 'home_storage', containerId: 'wardrobe' },
              });
            }
          }
        } else if (g.kind === 'pantry' || g.kind === 'treat') {
          if (!/^[A-Za-z0-9_-]{1,64}$/.test(g.id)) throw new RuleError('UNKNOWN_ITEM');
        }
      }
      save.inventory.physical = nextPhysical;
      save.inventory.pantry = deriveHomePantryProjection(nextPhysical);
      save.inventory.treats = deriveHomeTreatsProjection(nextPhysical);
      syncCashFields(save, settled.nextWallet);
      save.progress.claimedEventIds.push(key);
      bump(save.progress, 'checkouts');
      if (action.scene) bump(save.progress, `checkout.${action.scene}`);
      if (!ctx.preview) domainEvents.publish({
        eventId: `purchase:${action.orderId}`,
        actorId: save.profile.characterId,
        type: 'ItemPurchased',
        payload: { orderId: action.orderId, scene: action.scene ?? 'shop', total, count: normalizedGoods.length },
        revision: save.profile.revision + 1,
        at: ctx.now,
      });
      if (action.attempt) {
        const mastery = normalizeMastery(save.progress.mastery);
        const res = recordAdaptiveAttempt(mastery, 'math_checkout', action.attempt);
        save.progress.mastery = res.next;
        const outcome: Outcome = action.attempt.independent && action.attempt.hintsUsed === 0 ? 'independent' : 'hinted';
        recordLearning(save.learning, ['math.change'], outcome, ctx.now, '自主收银');
        if (res.leveledUp) ctx.journal.push({ kind: 'levelUp', dimension: 'math_checkout', level: res.newLevel });
      }
      ctx.journal.push({ kind: 'purchase', id: action.orderId, price: total });
      break;
    }

    case 'checkoutWork': {
      if (typeof action.orderId !== 'string' || !action.orderId) throw new RuleError('INVALID_ORDER');
      if (!DIFFICULTY_DIMENSIONS.includes(action.dimension)) throw new RuleError('INVALID_DIMENSION');
      const key = `work:${action.shop}:${action.orderId}`;
      assertFresh(save, key);
      const mastery = normalizeMastery(save.progress.mastery);
      const currentLv = adaptiveLevelOf(mastery, action.dimension);
      const range = salaryRangeForLevel(currentLv);
      const outcome: Outcome = action.attempt.skipped
        ? 'skipped'
        : action.attempt.independent && !action.attempt.usedFinalFallback && action.attempt.hintsUsed === 0
          ? 'independent'
          : 'hinted';
      if (!action.attempt.skipped) {
        grantReward(save, ctx, key, { coins: range, stars: currentLv }, action.label ?? '店长打工工资');
        bump(save.progress, `work.${action.shop}`);
      }
      const res = recordAdaptiveAttempt(mastery, action.dimension, action.attempt);
      save.progress.mastery = res.next;
      if (action.mathTemplateId) {
        recordLearning(save.learning, [`math.${action.mathTemplateId}`], outcome, ctx.now, action.label ?? '打工收银');
      }
      if (action.skillIds?.length) {
        const skills = wordSkills(action.skillIds, content);
        if (skills.length) recordLearning(save.learning, skills, outcome, ctx.now, action.label ?? '打工英语');
      }
      if (res.leveledUp) ctx.journal.push({ kind: 'levelUp', dimension: action.dimension, level: res.newLevel });
      break;
    }

    case 'recordDifficulty': {
      if (!DIFFICULTY_DIMENSIONS.includes(action.dimension)) throw new RuleError('INVALID_DIMENSION');
      const mastery = normalizeMastery(save.progress.mastery);
      const res = recordAdaptiveAttempt(mastery, action.dimension, action.attempt);
      save.progress.mastery = res.next;
      if (res.leveledUp) ctx.journal.push({ kind: 'levelUp', dimension: action.dimension, level: res.newLevel });
      break;
    }

    case 'setMasteryControl': {
      const mastery = normalizeMastery(save.progress.mastery);
      if (action.op === 'maxLevel') {
        if (!DIFFICULTY_DIMENSIONS.includes(action.dimension)) throw new RuleError('INVALID_DIMENSION');
        save.progress.mastery = setMasteryMaxLevel(mastery, action.dimension, action.maxLevel);
      } else {
        save.progress.mastery = resetMastery(mastery, action.dimension);
      }
      break;
    }

    case 'setCurtains': {
      const room = roomOf(save, action.room);
      const open = Boolean(action.open);
      room.curtainsOpen = open;
      const ratio = open ? 1 : 0;
      const prev = room.zoneStates ?? {};
      room.zoneStates = {
        ...prev,
        living: { ...(prev.living ?? {}), curtainsOpen: open, curtainRatio: ratio },
        bedroom: { ...(prev.bedroom ?? {}), curtainsOpen: open, curtainRatio: ratio },
      };
      applyEvent(save, { type: 'interact', key: open ? 'curtains:open' : 'curtains:close' }, content, ctx);
      break;
    }

    case 'cookHomeDish': {
      // 66 号 §6.4：旧裸做菜入口关闭；做菜必须先备料入托盘，再由权威 cook_recipe 提交
      throw new RuleError('UPDATE_REQUIRED', '做菜流程已升级，请到厨房里亲手制作这道菜吧');
    }

    case 'consumeTreat': {
      // 66 号 §6.3：成品菜只能经权威 consume_item 消耗，不再允许本地直接扣 treats
      throw new RuleError('UPDATE_REQUIRED', '请在餐桌或背包里通过权威库存享用这份食物哦');
    }

    case 'markStarPhoneWelcomed':
      save.progress.storyFlags['star_phone_welcomed'] = true;
      break;

    case 'claimDailyPocketMoney': {
      const cleanDay = String(action.dayKey ?? '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDay)) throw new RuleError('INVALID_DAY', '无效日期');
      const flag = `pocket_money:${cleanDay}`;
      if (save.progress.storyFlags[flag]) throw new RuleError('ALREADY_CLAIMED', '今天的零花钱已经领过啦！');
      save.progress.storyFlags[flag] = true;
      grantReward(save, ctx, flag, { coins: [15, 15], stars: 0 }, '克莱尔镇长每日零花钱');
      break;
    }

    case 'setZoneTheme': {
      const theme = content.roomThemes.get(action.themeId);
      if (!theme) throw new RuleError('UNKNOWN_THEME');
      if (!save.inventory.ownedThemes.includes(theme.id) && theme.price > 0) {
        throw new RuleError('NOT_OWNED', '请先去星光超市家居展台购买这套主题');
      }
      const room = roomOf(save, action.room);
      if (!['bathroom', 'bedroom', 'living', 'entryway', 'kitchen'].includes(action.zone)) {
        throw new RuleError('UNKNOWN_ZONE');
      }
      room.zoneThemes = { ...(room.zoneThemes ?? {}), [action.zone]: theme.id };
      if (action.zone === 'living') room.themeId = theme.id;
      break;
    }

    case 'setZoneState': {
      if (!['bathroom', 'bedroom', 'living', 'entryway', 'kitchen'].includes(action.zone)) {
        throw new RuleError('UNKNOWN_ZONE');
      }
      const room = roomOf(save, action.room);
      const prevAll = room.zoneStates ?? {};
      const fallbackOpen = room.curtainsOpen !== false;
      const cur = prevAll[action.zone] ?? {
        curtainsOpen: fallbackOpen,
        curtainRatio: fallbackOpen ? 1 : 0,
        lightOn: false,
      };
      const next = { ...cur };
      if (typeof action.patch.curtainsOpen === 'boolean') {
        next.curtainsOpen = action.patch.curtainsOpen;
        if (action.patch.curtainRatio === undefined) {
          next.curtainRatio = action.patch.curtainsOpen ? 1 : 0;
        }
      }
      if (typeof action.patch.curtainRatio === 'number' && Number.isFinite(action.patch.curtainRatio)) {
        const ratio = Math.max(0, Math.min(1, action.patch.curtainRatio));
        next.curtainRatio = Math.round(ratio * 100) / 100;
        next.curtainsOpen = ratio > 0.15;
      }
      if (typeof action.patch.lightOn === 'boolean') {
        next.lightOn = action.patch.lightOn;
      }
      if (
        action.patch.floorPattern === 'wood-staggered' ||
        action.patch.floorPattern === 'tile-grid' ||
        action.patch.floorPattern === 'legacy-lines'
      ) {
        next.floorPattern = action.patch.floorPattern;
      }
      const nextAll = { ...prevAll, [action.zone]: next };
      if (!nextAll.living) nextAll.living = { curtainsOpen: fallbackOpen, curtainRatio: fallbackOpen ? 1 : 0, lightOn: false };
      if (!nextAll.bedroom) nextAll.bedroom = { curtainsOpen: fallbackOpen, curtainRatio: fallbackOpen ? 1 : 0, lightOn: false };
      room.zoneStates = nextAll;
      if (action.zone === 'living' && typeof next.curtainsOpen === 'boolean') {
        room.curtainsOpen = next.curtainsOpen;
      }
      if (typeof action.patch.curtainsOpen === 'boolean' || typeof action.patch.curtainRatio === 'number') {
        applyEvent(save, { type: 'interact', key: next.curtainsOpen ? 'curtains:open' : 'curtains:close' }, content, ctx);
      }
      if (action.room === 'home' && typeof action.patch.lightOn === 'boolean' && Boolean(cur.lightOn) !== next.lightOn) {
        applyEvent(save, { type: 'interact', key: next.lightOn ? 'light:on' : 'light:off' }, content, ctx);
      }
      break;
    }

    case 'setSceneItems': {
      const room = roomOf(save, action.room);
      const validIds = new Set(room.furniture.map((p) => p.instanceId));
      room.sceneItems = validateAndRepairSceneItems(action.items, validIds);
      if (action.hands) {
        // 57 号 §6.1：手槽引用和 sceneItems 一起原子写，写完再按权威手槽归一一次，
        // 保证「同一 instanceId、同一权威所有者」——存档里永远不会出现手槽指着一件不在手里的小物品。
        const phys = normalizePhysicalInventory(
          save.inventory.physical,
          save.profile.characterId,
          save.inventory.pantry,
          save.inventory.treats,
          save.inventory.ownedItems,
        );
        const itemIds = new Set(room.sceneItems.map((it) => it.instanceId));
        const held = (h: PhysicalInventoryState['hands']['left_hand']): PhysicalInventoryState['hands']['left_hand'] =>
          h && h.kind === 'scene_item' && !itemIds.has(h.instanceId) ? null : (h ?? null);
        const nextHands: PhysicalInventoryState['hands'] = {
          left_hand: held(action.hands.left_hand),
          right_hand: held(action.hands.right_hand),
          twoHandTool: phys.hands.twoHandTool,
        };
        const settled = reconcileSceneItemsWithHands(room.sceneItems, nextHands);
        room.sceneItems = [...settled.items];
        save.inventory.physical = normalizePhysicalInventory(
          { ...phys, hands: nextHands },
          save.profile.characterId,
          save.inventory.pantry,
          save.inventory.treats,
          save.inventory.ownedItems,
        );
        syncPhysicalOutfitMirror(save);
      }
      break;
    }

    case 'updateSceneItemState': {
      const room = roomOf(save, action.room);
      const validIds = new Set(room.furniture.map((p) => p.instanceId));
      const items = validateAndRepairSceneItems(room.sceneItems, validIds);
      const target = items.find((it) => it.instanceId === action.instanceId);
      if (!target) throw new RuleError('NOT_FOUND', '找不到这件小物品');
      const merged: Record<string, boolean | number | string> = { ...(target.state ?? {}) };
      for (const [k, v] of Object.entries(action.state)) {
        if (k.length > 24) continue;
        if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) merged[k] = v;
        else if (typeof v === 'string') merged[k] = v.slice(0, 32);
      }
      target.state = merged;
      room.sceneItems = items;
      break;
    }

    case 'applyEconomyProjection': {
      const p = action.projection;
      if (Array.isArray(p.fashionPieces)) save.inventory.fashionPieces = p.fashionPieces.map(piece => ({ ...piece }));
      if (p.fashionDraftRevision !== undefined && p.fashionDraft !== undefined) {
        save.inventory.fashionDraft = p.fashionDraft === null ? null : clone(p.fashionDraft);
        save.inventory.fashionDraftRevision = p.fashionDraftRevision;
      }
      const nextCash = cloneCashBag(p.cashWallet);
      const nextPiggy = cloneCashBag(p.piggyBank);
      syncCashFields(save, nextCash);
      save.inventory.piggyBank = nextPiggy;
      save.inventory.walletTier = p.walletTier in WALLET_TIERS ? p.walletTier : 'starter';
      save.inventory.ownedWallets = p.ownedWallets.length ? [...new Set(p.ownedWallets)] : ['starter'];
      save.inventory.walletReceipts = [...p.walletReceipts];
      save.inventory.piggyReceipts = [...p.piggyReceipts];
      save.inventory.bankMirror = {
        deposits: p.bankDeposits.map((d) => ({ ...d })),
        fractionalInterestCents: Math.max(0, Math.floor(p.fractionalInterestCents)),
        lastSyncedAt: p.serverTimeMs,
      };
      if (Array.isArray(p.ownedItems)) {
        for (const id of p.ownedItems) {
          if (!save.inventory.ownedItems.includes(id)) save.inventory.ownedItems.push(id);
        }
      }
      if (Array.isArray(p.ownedThemes)) {
        for (const id of p.ownedThemes) {
          if (!save.inventory.ownedThemes.includes(id)) save.inventory.ownedThemes.push(id);
        }
      }
      if (Array.isArray(p.furniture)) {
        save.inventory.furniture = p.furniture.map((f) => ({ ...f }));
      }
      if (p.physical && typeof p.physical === 'object') {
        const normPhys = normalizePhysicalInventory(
          p.physical as Partial<PhysicalInventoryState>,
          save.profile.characterId,
          p.pantry,
          p.treats,
          save.inventory.ownedItems,
        );
        save.inventory.physical = normPhys;
        save.inventory.pantry = deriveHomePantryProjection(normPhys);
        save.inventory.treats = deriveHomeTreatsProjection(normPhys);
        syncPhysicalOutfitMirror(save);
      } else {
        if (p.pantry && typeof p.pantry === 'object') {
          save.inventory.pantry = { ...p.pantry };
        }
        if (p.treats && typeof p.treats === 'object') {
          save.inventory.treats = { ...p.treats };
        }
      }
      // 52 号：同步服务端权威美容外观与已结算实名 NPC 美容覆盖
      if (p.beautyAppearance) {
        const b = p.beautyAppearance;
        if (b.eyes && (EYE_IDS as readonly string[]).includes(b.eyes)) {
          save.profile.appearance = { ...save.profile.appearance, eyes: b.eyes };
        }
        const nextOutfit = { ...save.profile.outfit };
        if (b.hairStyle && content.item(b.hairStyle)?.slot === 'hairStyle') nextOutfit.hairStyle = b.hairStyle;
        if (b.hairColor && content.item(b.hairColor)?.slot === 'hairColor') nextOutfit.hairColor = b.hairColor;
        if (b.lips && content.item(b.lips)?.slot === 'lips') nextOutfit.lips = b.lips;
        if (b.blush && content.item(b.blush)?.slot === 'blush') nextOutfit.blush = b.blush;
        if (b.eyeshadow && content.item(b.eyeshadow)?.slot === 'eyeshadow') nextOutfit.eyeshadow = b.eyeshadow;
        if (b.crown && content.item(b.crown)?.slot === 'crown') nextOutfit.crown = b.crown;
        save.profile.outfit = nextOutfit;
      }
      if (p.fashionNpcProofs) save.inventory.fashionNpcProofs = p.fashionNpcProofs.filter(
        proof => proof.characterId === save.profile.characterId,
      );
      if (p.npcBeautyOverrides && typeof p.npcBeautyOverrides === 'object') {
        save.npcs.beautyOverrides = JSON.parse(JSON.stringify(p.npcBeautyOverrides));
      }
      // 66 号：服务端作品列表更新后清理已不在册的本地偏好
      pruneKitchenWorkPrefs(save);
      break;
    }

    case 'piggyDeposit': {
      const curCash = ensureCashWallet(save);
      const move = cloneCashBag(action.cash);
      if (sumCash(move) <= 0) throw new RuleError('INVALID_AMOUNT', '请先选择要放进存钱罐的钱币');
      const nextWallet = subtractCashBags(curCash, move);
      if (!nextWallet) throw new RuleError('INSUFFICIENT', '随身钱包里没有那么多对应面额的钱币哦');
      syncCashFields(save, nextWallet);
      save.inventory.piggyBank = addCashBags(save.inventory.piggyBank ?? emptyCashBag(), move);
      break;
    }

    case 'piggyWithdraw': {
      const curCash = ensureCashWallet(save);
      const piggy = cloneCashBag(save.inventory.piggyBank);
      const move = cloneCashBag(action.cash);
      if (sumCash(move) <= 0) throw new RuleError('INVALID_AMOUNT', '请先选择要取出的钱币');
      const nextPiggy = subtractCashBags(piggy, move);
      if (!nextPiggy) throw new RuleError('INSUFFICIENT', '存钱罐里没有那么多对应面额的钱币哦');
      const candidate = addCashBags(curCash, move);
      const tier: WalletTierId = save.inventory.walletTier ?? 'starter';
      const receiptsCount = save.inventory.walletReceipts?.length ?? 0;
      const usage = walletUsage(candidate, receiptsCount, tier);
      if (!usage.fits) {
        const g = usage.coins > usage.maxCoins
          ? capacityGuidanceFor('COINS_FULL')
          : usage.bills > usage.maxBills
            ? capacityGuidanceFor('BILLS_FULL')
            : capacityGuidanceFor('WALLET_FULL');
        throw new RuleError('WALLET_FULL', g.guidanceZh);
      }
      syncCashFields(save, candidate);
      save.inventory.piggyBank = nextPiggy;
      break;
    }

    case 'piggyTransferReceipt': {
      ensureCashWallet(save);
      const wRec = [...(save.inventory.walletReceipts ?? [])];
      const pRec = [...(save.inventory.piggyReceipts ?? [])];
      if (action.direction === 'to_piggy') {
        const idx = wRec.indexOf(action.receiptId);
        if (idx < 0) throw new RuleError('NOT_FOUND', '随身钱包里没有这张存单');
        wRec.splice(idx, 1);
        if (!pRec.includes(action.receiptId)) pRec.push(action.receiptId);
      } else {
        const idx = pRec.indexOf(action.receiptId);
        if (idx < 0) throw new RuleError('NOT_FOUND', '存钱罐里没有这张存单');
        const tier: WalletTierId = save.inventory.walletTier ?? 'starter';
        const usage = walletUsage(save.inventory.cashWallet, wRec.length + 1, tier);
        if (!usage.fits) {
          throw new RuleError('WALLET_FULL', capacityGuidanceFor('RECEIPTS_FULL').guidanceZh);
        }
        pRec.splice(idx, 1);
        if (!wRec.includes(action.receiptId)) wRec.push(action.receiptId);
      }
      save.inventory.walletReceipts = wRec;
      save.inventory.piggyReceipts = pRec;
      break;
    }

    case 'bankExchange': {
      const curCash = ensureCashWallet(save);
      const tier: WalletTierId = save.inventory.walletTier ?? 'starter';
      const receiptsCount = save.inventory.walletReceipts?.length ?? 0;
      const res = executeBankExchange(curCash, action.give, action.receive, tier, receiptsCount);
      if (!res.ok) {
        throw new RuleError(
          res.reason === 'UNEQUAL_VALUE' || res.reason === 'ZERO_AMOUNT' ? 'INVALID_EXCHANGE' : res.reason,
          res.guidanceZh,
        );
      }
      syncCashFields(save, res.nextWallet);
      break;
    }

    case 'equipWallet': {
      const curCash = ensureCashWallet(save);
      const owned = save.inventory.ownedWallets ?? ['starter'];
      if (!owned.includes(action.tier)) throw new RuleError('NOT_OWNED', '还没有这个钱包哦');
      const receiptsCount = save.inventory.walletReceipts?.length ?? 0;
      const check = canEquipWalletTier(curCash, receiptsCount, action.tier);
      if (!check.ok) throw new RuleError('WALLET_FULL', check.guidanceZh);
      save.inventory.walletTier = action.tier;
      break;
    }

    case 'messageRead': {
      if (!action.messageId || !['welcome', 'bank_intro'].includes(action.guideStepKey)) break;
      const readKey = `msg_read:${action.messageId}`;
      if (save.progress.storyFlags[readKey]) break;
      save.progress.storyFlags[readKey] = true;
      save.progress.storyFlags[`guide_step:${action.guideStepKey}`] = true;
      if (action.guideStepKey === 'welcome') {
        save.progress.storyFlags['star_phone_welcomed'] = true;
        applyEvent(save, { type: 'talk', npc: 'claire' }, content, ctx);
      }
      break;
    }

    case 'equipBag': {
      const curPhys = normalizePhysicalInventory(
        save.inventory.physical,
        save.profile.characterId,
        save.inventory.pantry,
        save.inventory.treats,
        save.inventory.ownedItems,
      );
      const res = equipBagInState(
        curPhys,
        action.bagId,
        action.slot,
        action.allowedSourceLocations ? { allowedSourceLocations: action.allowedSourceLocations } : undefined,
      );
      if (!res.ok) throw new RuleError(res.code, res.messageZh);
      save.inventory.physical = res.next;
      syncPhysicalOutfitMirror(save);
      const equippedBag = res.next.bags.find((b) => b.instanceId === action.bagId);
      if (equippedBag?.skinId && content.item(equippedBag.skinId)?.slot === 'bag') {
        applyEvent(save, { type: 'dress', subject: 'self', slot: 'bag', itemId: equippedBag.skinId }, content, ctx);
      }
      bump(save.progress, 'bagEquips');
      if (!ctx.preview) domainEvents.publish({
        eventId: `equip:${action.bagId}:${res.next.revision}`,
        actorId: save.profile.characterId,
        type: 'ItemEquipped',
        payload: { bagId: action.bagId, slot: res.data?.slot },
        revision: save.profile.revision + 1,
        at: ctx.now,
      });
      break;
    }

    case 'moveBag': {
      const curPhys = normalizePhysicalInventory(
        save.inventory.physical,
        save.profile.characterId,
        save.inventory.pantry,
        save.inventory.treats,
        save.inventory.ownedItems,
      );
      const res = moveBagInState(curPhys, action.bagId, action.location, ctx.now);
      if (!res.ok) throw new RuleError(res.code, res.messageZh);
      save.inventory.physical = res.next;
      syncPhysicalOutfitMirror(save);
      break;
    }

    case 'umbrella': {
      const res=changeUmbrella(physicalOfSave(save),action.slot,action.action);
      if (!res.ok) throw new RuleError(res.code,res.messageZh);
      save.inventory.physical=res.next;
      break;
    }
    case 'equipHandheld': {
      const itemDef = content.item(action.itemId);
      if (!itemDef || itemDef.slot !== 'wand' || itemDef.none) {
        throw new RuleError('UNKNOWN_ITEM', '不认识这件手持物哦');
      }
      assertOwnedItem(save, content, action.itemId, 'wand');
      const curPhys = normalizePhysicalInventory(
        save.inventory.physical,
        save.profile.characterId,
        save.inventory.pantry,
        save.inventory.treats,
        save.inventory.ownedItems,
      );
      const res = equipHandheldInState(curPhys, action.itemId, action.slot, {
        ownedItems: save.inventory.ownedItems,
        allowUnowned: isFreeToUse(itemDef),
      });
      if (!res.ok) throw new RuleError(res.code, res.messageZh);
      save.inventory.physical = res.next;
      syncPhysicalOutfitMirror(save);
      applyEvent(save, { type: 'dress', subject: 'self', slot: 'wand', itemId: action.itemId }, content, ctx);
      break;
    }

    case 'unequipHandheld': {
      const curPhys = normalizePhysicalInventory(
        save.inventory.physical,
        save.profile.characterId,
        save.inventory.pantry,
        save.inventory.treats,
        save.inventory.ownedItems,
      );
      const res = unequipHandheldInState(curPhys, action.slot, action.itemId);
      if (!res.ok) throw new RuleError(res.code, res.messageZh);
      save.inventory.physical = res.next;
      syncPhysicalOutfitMirror(save);
      break;
    }

    case 'swapHandItem': {
      const curPhys = normalizePhysicalInventory(
        save.inventory.physical,
        save.profile.characterId,
        save.inventory.pantry,
        save.inventory.treats,
        save.inventory.ownedItems,
      );
      const res = swapHandItemInState(curPhys, action.fromSlot);
      if (!res.ok) throw new RuleError(res.code, res.messageZh);
      save.inventory.physical = res.next;
      syncPhysicalOutfitMirror(save);
      break;
    }

    case 'transferInventory': {
      const curPhys = normalizePhysicalInventory(
        save.inventory.physical,
        save.profile.characterId,
        save.inventory.pantry,
        save.inventory.treats,
        save.inventory.ownedItems,
      );
      const res = commitContainerTransferPlan(
        curPhys,
        {
          source: action.source,
          target: action.target,
          expectedRevision: action.expectedRevision,
          items: action.items,
        },
        () => makeId('stk', ctx.now),
      );
      if (!res.ok) throw new RuleError(res.code, res.messageZh);
      save.inventory.physical = res.next;
      save.inventory.pantry = deriveHomePantryProjection(res.next);
      save.inventory.treats = deriveHomeTreatsProjection(res.next);
      bump(save.progress, 'inventoryTransfers');
      if (!ctx.preview) domainEvents.publish({
        eventId: `transfer:${res.next.revision}`,
        actorId: save.profile.characterId,
        type: 'ItemTransferred',
        payload: { movedCount: res.data?.movedCount ?? 0, source: action.source, target: action.target },
        revision: save.profile.revision + 1,
        at: ctx.now,
      });
      break;
    }

    case 'consumePhysicalItem': {
      const curPhys = normalizePhysicalInventory(
        save.inventory.physical,
        save.profile.characterId,
        save.inventory.pantry,
        save.inventory.treats,
        save.inventory.ownedItems,
      );
      const res = consumeItemInState(curPhys, {
        stackId: action.stackId,
        currentMapId: action.currentMapId,
        feedPet: action.feedPet,
      });
      if (!res.ok) throw new RuleError(res.code, res.messageZh);
      save.inventory.physical = res.next;
      save.inventory.pantry = deriveHomePantryProjection(res.next);
      save.inventory.treats = deriveHomeTreatsProjection(res.next);
      if (action.feedPet) {
        save.pet.affinity = Math.min(999, save.pet.affinity + 2);
        save.pet.mood = 100;
        applyEvent(save, { type: 'pet', action: 'feed' }, content, ctx);
      }
      if (!ctx.preview) domainEvents.publish({
        eventId: `consume:${action.stackId}:${res.next.revision}`,
        actorId: save.profile.characterId,
        type: 'ItemConsumed',
        payload: { sku: res.data?.sku, mapId: action.currentMapId, feedPet: Boolean(action.feedPet) },
        revision: save.profile.revision + 1,
        at: ctx.now,
      });
      break;
    }

    case 'setSelectedRecipeKey': {
      const curPhys = normalizePhysicalInventory(
        save.inventory.physical,
        save.profile.characterId,
        save.inventory.pantry,
        save.inventory.treats,
        save.inventory.ownedItems,
      );
      save.inventory.physical = {
        ...curPhys,
        selectedRecipeKey:
          action.recipeKey && /^(home|bakery):[A-Za-z0-9_-]{1,64}$/.test(action.recipeKey)
            ? action.recipeKey
            : null,
      };
      break;
    }

    case 'kitchenWorkPreference': {
      const curPhys = normalizePhysicalInventory(
        save.inventory.physical,
        save.profile.characterId,
        save.inventory.pantry,
        save.inventory.treats,
        save.inventory.ownedItems,
      );
      const workIds = registeredKitchenWorkIds(curPhys);
      if (typeof action.workId !== 'string' || !workIds.has(action.workId)) {
        throw new RuleError('UNKNOWN_WORK', '找不到这件作品哦');
      }
      const prefs = cleanKitchenWorkPrefs(save.inventory.kitchenWorkPrefs, workIds);
      const entry: KitchenWorkPreference = { ...(prefs[action.workId] ?? {}) };
      if (action.name !== undefined) {
        const name = cleanText(action.name, KITCHEN_WORK_PREF_NAME_MAX);
        if (name) entry.name = name;
        else delete entry.name;
      }
      if (typeof action.hidden === 'boolean') {
        if (action.hidden) entry.hidden = true;
        else delete entry.hidden;
      }
      if (entry.name !== undefined || entry.hidden !== undefined) prefs[action.workId] = entry;
      else delete prefs[action.workId];
      setKitchenWorkPrefs(save, prefs);
      break;
    }

    case 'markFirstUseGuideDone': {
      const curPhys = normalizePhysicalInventory(
        save.inventory.physical,
        save.profile.characterId,
        save.inventory.pantry,
        save.inventory.treats,
        save.inventory.ownedItems,
      );
      if (!curPhys.firstUseGuidesDone.includes(action.guideId) && curPhys.firstUseGuidesDone.length < 32) {
        save.inventory.physical = {
          ...curPhys,
          firstUseGuidesDone: [...curPhys.firstUseGuidesDone, action.guideId],
        };
      }
      break;
    }
  }
  settle(save, content, ctx);
  save.profile.updatedAt = ctx.now;
}

function clamp01(v: number): number {
  return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0.5;
}

function normalizeLookSafe(look: Look, content: Content): { look: Look } {
  const outfit = normalizeOutfit(look?.outfit, content).outfit;
  return { look: { appearance: normalizeAppearance(look?.appearance), outfit } };
}
