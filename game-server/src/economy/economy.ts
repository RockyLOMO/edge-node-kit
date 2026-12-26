/**
 * 服务端权威经济与星光银行事务引擎（Doc 37 §5 / §6 / §14）。
 *
 * 严格遵循单进程 Fastify + SQLite 短事务与共享纯规则（shared/economy/economy.ts）：
 * - 角色正式快照中的权威经济字段（coins/wallet/cashWallet/piggyBank/walletTier/ownedWallets/
 *   walletReceipts/piggyReceipts/bankMirror/walletMigratedV2）与独立账本表（bank_deposits、
 *   bank_interest_ledger、economy_operations、economy_claimed_events）在单笔 SQLite 事务内原子提交；
 * - 所有写命令强制校验 session 代际（assertCurrent）、commandId 幂等重放（payloadHash 校验）、
 *   CAS 版本与服务端商品价格/奖励上限，绝不信任客户端任意金额或价格；时间一律用服务端时钟，
 *   世界时间与已发布营业规则只用于场所准入，计息和业务期限按服务器真实时间。
 * - 银行单利（1%/满24h）使用服务端 UTC 时钟与整数定点 cents 惰性结算，单调防时钟回退；
 * - 钱包找零、银行赎回与工资入包统一走容量感知最优组合（computeCapacityAwarePayout）。
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { resolveContentDirectory, type ContentDirOptions } from '../save/progress/content.ts';
import type { FastifyInstance } from 'fastify';
import {
  BANK_BUSINESSES,
  canStartCommand,
  commandCompletesOperation,
  commandOperation,
  commandShopPolicy,
  formatMinuteOfDay,
  localDateTime,
  withinShopCloseGrace,
  isShopId,
  isShopOpenAtInstant,
  isShopVisitValid,
  operationAllowsCommand,
  shopOfOperationKind,
  type ShopCommandPolicy,
  type ShopId,
} from '../../../shared/clock/worldSchedule.ts';
import type { ShopOperationDto, ShopOperationKind, ShopVisitDto, ShopVisitRequest } from '../../../shared/protocol.ts';
import {
  accrueDepositInterest,
  addCashBags,
  canEquipWalletTier,
  cashBagToLegacyWallet,
  cloneCashBag,
  computeCapacityAwarePayout,
  creditWithCapacity,
  debitAmountFromWallet,
  executeBankExchange,
  migrateLegacyWalletV2,
  payCashFromWallet,
  splitInterestCents,
  subtractCashBags,
  sumCash,
  WALLET_TIERS,
  walletUsage,
  type CashBag,
  type WalletTierId,
} from '../../../shared/economy/economy.ts';
import {
  applyCheckoutPackingToState,
  BAG_CATALOG,
  BAG_DEF_MAP,
  BAKERY_TREAT_PRICES,
  buildCheckoutPackingPlan,
  commitContainerTransferPlan,
  consumeItemInState,
  countNewBagsForGoods,
  deriveHomePantryProjection,
  deriveHomeTreatsProjection,
  equipBagInState,
  changeUmbrella,
  equipHandheldInState,
  HAIR_SERVICE_PRICES,
  HOME_DISH_MAP,
  isPortableStackKind,
  materialUnitPrice,
  MAX_BAGS,
  moveBagInState,
  normalizePhysicalInventory,
  resolveFashionMaterial,
  resolveSupermarketSku,
  SUPERMARKET_SKU_CATALOG,
  swapHandItemInState,
  unequipHandheldInState,
  WEARABLE_BAG_SKIN_MAP,
  type BagDefId,
  type CheckoutGoodLine,
  type PhysicalInventoryState,
} from '../../../shared/inventory/inventory.ts';
import { applyKitchenCommand } from '../../../shared/kitchen/kitchen.ts';
import type {
  BankDepositDto,
  EconomyCommandPayload,
  EconomyCommandRequest,
  EconomyCommandResult,
  EconomyHistoryDto,
  EconomyProjectionDto,
  KitchenAccessMapId,
} from '../../../shared/protocol.ts';
import { SERVER_AUTHORITATIVE_INVENTORY_FIELDS } from '../../../shared/save/save-authority.ts';
import {
  EMPTY_SLOT_IDS,
  isFreeToUse,
  isPlayerGrantable,
  type GrantPolicy,
  type GrantSubject,
} from '../../../shared/actor/clothing.ts';
import {
  isFashionInstanceReference,
  resolveFashionReference,
} from '../../../shared/actor/fashionDesign.ts';
import {
  copyFashionDraft,
  isFashionDraft,
} from '../../../shared/save/fashionDraft.ts';
import {
  clearMatchingFashionDraft,
  FASHION_DRAFT_FIELD,
  FASHION_DRAFT_REVISION_FIELD,
} from '../save/fashionDraft.ts';
import { MAX_OWNED_ITEMS } from '../../../shared/save/save-schema.ts';
import type { Auth, Session } from '../auth/auth.ts';
import {
  BUS_ACTIVE_TASK_SOURCES,
  busOperationInProgress,
  driverShiftClosed,
  executeBusCommand,
  isBusCommand,
  readActiveBusRide,
  readBusCard,
  readOpenBusWork,
  type BusCommandContext,
} from '../bus_company/bus.ts';
import {
  BEAUTY_ACTIVE_TASK_SOURCES,
  activeServiceWorkTask,
  executeBeautyCommand,
  isBeautyCommand,
  serviceWorkInProgress,
  type BeautyCommandContext,
  type BeautySaveRoot,
} from '../hair_salon/beauty.ts';
// 70 号 §6–§8：时尚馆权威作品 / 工单与制作事务（本域表结构与状态转换在 ../boutique/fashion.ts；这里只接入统一经济事务）
import {
  activeFashionJob,
  executeFashionCommand,
  listFashionNpcProofs,
  listFashionPieces,
  readFashionDailyQuota,
} from '../boutique/fashion.ts';
import {
  FASHION_COMMAND_KINDS,
  validateFashionCommandShape,
  type FashionJob,
} from '../../../shared/service/fashionWork.ts';
import { fashionLearningDimension } from '../../../shared/service/service-contracts.ts';
// 70 号 T8：时尚馆 fashion_jobs 的 activeTasks 投影读取器（复用 activeFashionJob，只读）
import { BOUTIQUE_ACTIVE_TASK_SOURCES, fashionJobTaskInput } from '../boutique/activeTasks.ts';
// 59 号补充 1：进店 / 重连恢复用的只读投影——六张权威表的读取器由各域提供（超市 / 银行在 serviceLifecycle，美容院 beauty，公交 bus，时尚馆 boutique/activeTasks），这里只负责把它们交给投影
import {
  projectActiveTasksFor,
  SUPERMARKET_BANK_ACTIVE_TASK_SOURCES,
  type ActiveTaskProjection,
  type ActiveTaskSources,
} from '../service/serviceLifecycle.ts';
import type { Db } from '../db.ts';
import { AppError, notFound, validationFailed as badRequest } from '../errors.ts';
import { inheritedClock, observeClock, type ClockObservation, type WorldClockSnapshot } from '../../../shared/gm/gmClock.ts';
import { DEFAULT_GAME_SETTINGS } from '../../../shared/gm/gameSettings.ts';
import { KitchenAccessStore, type KitchenAccessRecord } from '../kitchen/kitchenAccess.ts';
import {
  loadBundle,
  mirrorExternalBundleWriteInTx,
  type CharacterHeadRow,
} from '../save/domainStore.ts';
import type { PlayBundleRoot } from '../save/projection.ts';
import {
  adaptiveLevelOf,
  normalizeMastery,
} from '../save/progress/learning.ts';
import {
  assertBusinessAccountInTx,
  assertBusinessNotCancelled,
  assertBusinessWriteAuthorityInTx,
  assertBusinessWriterForHead,
  parseBusinessHeaders,
  requireBusinessHead,
  type BusinessSessionHeaders,
  type HeaderSource,
} from '../save/businessSession.ts';

const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const RECIPE_KEY_RE = /^(?:home|bakery):[A-Za-z0-9_-]{1,64}$/;
const DISH_ID_RE = /^(?:home:)?[A-Za-z0-9_-]{1,64}$/;
/** 需要校验地点访问票据的厨房命令 → 票据必须绑定的地图（kitchen_gift 随身赠送另有 town 分支，见命令分派前校验） */
const KITCHEN_COMMAND_MAP: Readonly<Record<string, KitchenAccessMapId>> = {
  kitchen_take: 'home',
  kitchen_move: 'home',
  kitchen_return: 'home',
  cook_recipe: 'home',
  kitchen_deliver: 'home',
  kitchen_gift: 'home',
  kitchen_visit: 'home',
  bakery_personal_finish: 'bakery',
};
/** 66 号新增命令：入参必须带非空服务端版本（expectedServerRevision） */
const NEW_KITCHEN_COMMAND_KINDS: ReadonlySet<string> = new Set([
  'kitchen_access',
  ...Object.keys(KITCHEN_COMMAND_MAP),
]);

const KITCHEN_ERROR_TEXT: Readonly<Record<string, { en: string; zh: string }>> = {
  NEED_BOTH_HANDS: { en: 'I need both hands free for the tray.', zh: '端托盘需要两只手都空出来哦。' },
  WRONG_SOURCE: { en: 'That ingredient cannot be used from here.', zh: '这份食材现在不能从这里取用哦。' },
  NOT_ENOUGH_INGREDIENTS: { en: 'There are not enough ingredients.', zh: '食材还不够哦。' },
  NO_SPACE: { en: 'There is no space for that right now.', zh: '那里现在放不下啦。' },
  WRONG_STEP: { en: 'Let us follow the right order for this dish.', zh: '这一步的顺序还不对哦。' },
  WRONG_PLACE: { en: 'That cannot be done from this place.', zh: '当前位置不能完成这个动作哦。' },
  UPDATE_REQUIRED: { en: 'Please update the game first.', zh: '请先更新游戏再做菜哦。' },
  KITCHEN_STALE: { en: 'The kitchen changed. Please check again.', zh: '厨房状态已经变化，请核对后再试。' },
};

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const isId = (v: unknown): v is string => typeof v === 'string' && ID_RE.test(v);

const isPositiveInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 1;

function kitchenErrorText(code: string): { en: string; zh: string } {
  return KITCHEN_ERROR_TEXT[code] ?? { en: 'That kitchen step cannot be done right now.', zh: '这个厨房动作现在还不能完成哦。' };
}

/**
 * 66 号：town 票据只授权无 visitId 的随身赠送——菜必须真实在本人手里（未被双手工具占用且手槽引用一致）
 * 或本人已装备的包里（包属于本人且 location.kind === 'equipped'）。
 * 托盘、家中容器、地面、领取台、未装备包 / 他人包一律不算随身。
 */
function isTownCarriedGiftStack(physical: PhysicalInventoryState, characterId: string, stackId: string): boolean {
  const stack = physical.stacks.find((s) => s.stackId === stackId);
  if (!stack || stack.ownerId !== characterId) return false;
  const loc = stack.location;
  if (loc.kind === 'hand') {
    if (physical.hands.twoHandTool) return false;
    const holding = physical.hands[loc.slot];
    return holding?.kind === 'stack' && holding.stackId === stack.stackId;
  }
  if (loc.kind === 'bag') {
    const bag = physical.bags.find((b) => b.instanceId === loc.bagId);
    return Boolean(bag && bag.ownerId === characterId && bag.location.kind === 'equipped');
  }
  return false;
}

/** 66 号 §6.3：逐个命令严格校验字段名与类型，额外字段一律 400（不信任客户端提交的结构） */
function validateKitchenCommandShape(raw: unknown): void {
  if (!isPlainObject(raw)) throw badRequest('缺少合法的经济命令');
  const kind = raw.kind;
  if (typeof kind !== 'string') throw badRequest('缺少合法的经济命令');
  if (!NEW_KITCHEN_COMMAND_KINDS.has(kind) && kind !== 'consume_item') return;

  const fail: (msg: string) => never = (msg) => {
    throw badRequest(msg);
  };
  const checkKeys = (allowed: readonly string[], required: readonly string[], label = String(kind)) => {
    for (const key of Object.keys(raw)) {
      if (!allowed.includes(key)) fail(`${label} 包含未允许的字段：${key}`);
    }
    for (const key of required) {
      if (!(key in raw) || raw[key] === undefined) fail(`${label} 缺少字段：${key}`);
    }
  };
  const requireIdField = (key: string) => {
    if (!isId(raw[key])) fail(`${kind} 的 ${key} 不合法`);
  };
  const optionalIdField = (key: string) => {
    if (raw[key] !== undefined && !isId(raw[key])) fail(`${kind} 的 ${key} 不合法`);
  };
  const requireRecipeKey = (key: string, nullable: boolean) => {
    const v = raw[key];
    if (nullable && v === null) return;
    if (typeof v !== 'string' || !RECIPE_KEY_RE.test(v)) fail(`${kind} 的 ${key} 不合法`);
  };
  const optionalRecipeKey = (key: string) => {
    if (!(key in raw) || raw[key] === undefined) return;
    const v = raw[key];
    if (v === null) return;
    if (typeof v !== 'string' || !RECIPE_KEY_RE.test(v)) fail(`${kind} 的 ${key} 不合法`);
  };
  const requireMapId = (key: string) => {
    if (raw[key] !== 'home' && raw[key] !== 'bakery' && raw[key] !== 'town') fail(`${kind} 的 ${key} 不合法`);
  };
  const requireRev = () => {
    if (!isPositiveInt(raw.rev)) fail(`${kind} 的 rev 必须是 ≥1 的整数`);
  };
  const requireSessionId = () => requireIdField('sessionId');

  switch (kind) {
    case 'kitchen_access': {
      const op = raw.op;
      if (op === 'enter') {
        checkKeys(['kind', 'op', 'mapId'], ['kind', 'op', 'mapId']);
        requireMapId('mapId');
      } else if (op === 'leave') {
        checkKeys(['kind', 'op', 'mapId', 'accessId'], ['kind', 'op', 'mapId', 'accessId']);
        requireMapId('mapId');
        requireIdField('accessId');
      } else {
        fail('kitchen_access 的 op 只能是 enter 或 leave');
      }
      return;
    }
    case 'kitchen_take': {
      checkKeys(
        ['kind', 'accessId', 'sourceStackId', 'mode', 'recipeKey', 'sessionId', 'rev'],
        ['kind', 'accessId', 'sourceStackId', 'mode', 'recipeKey'],
      );
      requireIdField('accessId');
      requireIdField('sourceStackId');
      if (raw.mode !== 'guide' && raw.mode !== 'solo' && raw.mode !== 'create') {
        fail('kitchen_take 的 mode 不合法');
      }
      requireRecipeKey('recipeKey', raw.mode === 'create');
      if (raw.mode !== 'create' && raw.recipeKey === null) fail('只有 create 模式可以把 recipeKey 设为 null');
      const hasSession = raw.sessionId !== undefined;
      const hasRev = raw.rev !== undefined;
      if (hasSession !== hasRev) fail('kitchen_take 的 sessionId 与 rev 必须同时出现');
      if (hasSession) {
        requireSessionId();
        requireRev();
      }
      return;
    }
    case 'kitchen_move': {
      checkKeys(
        ['kind', 'accessId', 'sessionId', 'rev', 'to', 'recipeKey'],
        ['kind', 'accessId', 'sessionId', 'rev', 'to'],
      );
      requireIdField('accessId');
      requireSessionId();
      requireRev();
      if (raw.to !== 'hands' && raw.to !== 'fridge' && raw.to !== 'counter') {
        fail('kitchen_move 的 to 不合法');
      }
      optionalRecipeKey('recipeKey');
      return;
    }
    case 'kitchen_return': {
      checkKeys(
        ['kind', 'accessId', 'sessionId', 'rev', 'stackIds', 'targets'],
        ['kind', 'accessId', 'sessionId', 'rev', 'stackIds', 'targets'],
      );
      requireIdField('accessId');
      requireSessionId();
      requireRev();
      const stackIds = raw.stackIds;
      if (!Array.isArray(stackIds) || stackIds.length < 1 || stackIds.length > 6) {
        fail('kitchen_return 的 stackIds 需要 1–6 个互异编号');
      }
      const stackIdList = stackIds as unknown[];
      const seen = new Set<string>();
      for (const id of stackIdList) {
        if (!isId(id) || seen.has(id)) return fail('kitchen_return 的 stackIds 不合法');
        seen.add(id);
      }
      const targets = raw.targets;
      if (!Array.isArray(targets) || targets.length !== stackIdList.length) {
        fail('kitchen_return 的 targets 必须与 stackIds 一一对应');
      }
      for (const target of targets as unknown[]) {
        validateStackLocationShape(target, fail);
      }
      return;
    }
    case 'cook_recipe': {
      // 旧版只带 dishId 的裸请求：明确提示更新，不保留跳过面粉等新规则的旧入口
      const keys = Object.keys(raw);
      if (keys.every((k) => k === 'kind' || k === 'dishId') && typeof raw.dishId === 'string') {
        throw new AppError('ITEM_ACTION_BLOCKED', 400, '请更新游戏后再做菜：旧版做菜请求已停用', {
          code: 'UPDATE_REQUIRED',
          guidanceEn: 'Please update the game before cooking again.',
        });
      }
      checkKeys(
        ['kind', 'accessId', 'dishId', 'sessionId', 'rev', 'look', 'completedIds'],
        ['kind', 'accessId', 'dishId', 'sessionId', 'rev', 'look', 'completedIds'],
      );
      requireIdField('accessId');
      if (typeof raw.dishId !== 'string' || !DISH_ID_RE.test(raw.dishId)) fail('cook_recipe 的 dishId 不合法');
      requireSessionId();
      requireRev();
      validateDishLookShape(raw.look, fail);
      const completedIds = raw.completedIds;
      if (!Array.isArray(completedIds) || completedIds.length > 128) {
        fail('cook_recipe 的 completedIds 不合法');
      }
      for (const stepId of completedIds as unknown[]) {
        if (typeof stepId !== 'string' || stepId.length < 1 || stepId.length > 160) {
          fail('cook_recipe 的 completedIds 不合法');
        }
      }
      return;
    }
    case 'kitchen_deliver': {
      checkKeys(
        ['kind', 'accessId', 'sessionId', 'rev', 'outputId', 'dest'],
        ['kind', 'accessId', 'sessionId', 'rev', 'outputId', 'dest'],
      );
      requireIdField('accessId');
      requireSessionId();
      requireRev();
      requireIdField('outputId');
      validateDeliverDestShape(raw.dest, fail);
      return;
    }
    case 'consume_item': {
      checkKeys(
        ['kind', 'stackId', 'currentMapId', 'feedPet'],
        ['kind', 'stackId', 'currentMapId'],
      );
      requireIdField('stackId');
      if (typeof raw.currentMapId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(raw.currentMapId)) {
        fail('consume_item 的 currentMapId 不合法');
      }
      if (raw.feedPet !== undefined && typeof raw.feedPet !== 'boolean') fail('consume_item 的 feedPet 必须是布尔值');
      return;
    }
    case 'kitchen_gift': {
      checkKeys(
        ['kind', 'accessId', 'stackId', 'npcId', 'visitId'],
        ['kind', 'accessId', 'stackId', 'npcId'],
      );
      requireIdField('accessId');
      requireIdField('stackId');
      requireIdField('npcId');
      optionalIdField('visitId');
      return;
    }
    case 'bakery_personal_finish': {
      checkKeys(
        ['kind', 'accessId', 'recipeId', 'toppings', 'sourceLines'],
        ['kind', 'accessId', 'recipeId', 'toppings', 'sourceLines'],
      );
      requireIdField('accessId');
      requireIdField('recipeId');
      const toppings = raw.toppings;
      if (!Array.isArray(toppings) || toppings.length > 8) fail('bakery_personal_finish 的 toppings 最多 8 个');
      for (const t of toppings as unknown[]) {
        if (typeof t !== 'string' || !ID_RE.test(t)) fail('bakery_personal_finish 的 toppings 不合法');
      }
      const sourceLines = raw.sourceLines;
      if (!Array.isArray(sourceLines) || sourceLines.length > 2) fail('bakery_personal_finish 的 sourceLines 最多 2 行');
      const seenStacks = new Set<string>();
      for (const line of sourceLines as unknown[]) {
        if (!isPlainObject(line)) return fail('bakery_personal_finish 的 sourceLines 不合法');
        for (const k of Object.keys(line)) {
          if (k !== 'stackId' && k !== 'qty') fail('bakery_personal_finish 的 sourceLines 含未允许字段');
        }
        if (!isId(line.stackId) || seenStacks.has(line.stackId)) return fail('bakery_personal_finish 的 sourceLines.stackId 不合法');
        seenStacks.add(line.stackId);
        if (line.qty !== 1 && line.qty !== 2) fail('bakery_personal_finish 的 sourceLines.qty 只能是 1 或 2');
      }
      return;
    }
    case 'kitchen_visit': {
      checkKeys(['kind', 'accessId', 'op', 'npcId', 'visitId'], ['kind', 'accessId', 'op', 'npcId']);
      requireIdField('accessId');
      requireIdField('npcId');
      const op = raw.op;
      if (op !== 'invite' && op !== 'cancel' && op !== 'arrive' && op !== 'leave') {
        fail('kitchen_visit 的 op 不合法');
      }
      if (op === 'invite') {
        if ('visitId' in raw && raw.visitId !== undefined) fail('kitchen_visit invite 不传 visitId');
      } else {
        requireIdField('visitId');
      }
      return;
    }
    default:
      return;
  }
}

function validateStackLocationShape(raw: unknown, fail: (msg: string) => never): void {
  if (!isPlainObject(raw)) fail('目标位置不合法');
  const kind = raw.kind;
  const only = (keys: readonly string[]) => {
    for (const k of Object.keys(raw)) if (!keys.includes(k)) fail('目标位置包含未允许字段');
  };
  if (kind === 'bag') {
    only(['kind', 'bagId']);
    if (!isId(raw.bagId)) fail('目标 bag 不合法');
  } else if (kind === 'hand') {
    only(['kind', 'slot']);
    if (raw.slot !== 'left_hand' && raw.slot !== 'right_hand') fail('目标手槽不合法');
  } else if (kind === 'home_container') {
    only(['kind', 'containerId']);
    if (
      raw.containerId !== 'fridge' &&
      raw.containerId !== 'pantry_cabinet' &&
      raw.containerId !== 'toybox' &&
      raw.containerId !== 'bookshelf' &&
      raw.containerId !== 'dining_table'
    ) {
      fail('目标容器不合法');
    }
  } else if (kind === 'pickup_counter') {
    only(['kind', 'mapId', 'orderId']);
    if (typeof raw.mapId !== 'string' || typeof raw.orderId !== 'string') fail('目标领取台不合法');
  } else if (kind === 'world') {
    only(['kind', 'mapId', 'x', 'y']);
    if (typeof raw.mapId !== 'string' || typeof raw.x !== 'number' || typeof raw.y !== 'number') fail('目标世界位置不合法');
  } else if (kind === 'kitchen_tray') {
    only(['kind', 'sessionId']);
    if (!isId(raw.sessionId)) fail('目标托盘不合法');
  } else {
    fail('目标位置种类不支持');
  }
}

function validateDishLookShape(raw: unknown, fail: (msg: string) => never): void {
  if (!isPlainObject(raw)) fail('cook_recipe 的 look 不合法');
  for (const k of Object.keys(raw)) {
    if (!['plate', 'pieces', 'mix', 'browning', 'water', 'points'].includes(k)) fail('look 包含未允许字段');
  }
  if (!isPositiveOrZeroIntInRange(raw.plate, 0, 2)) fail('look.plate 必须在 0–2');
  if (raw.pieces !== 4 && raw.pieces !== 6) fail('look.pieces 只能是 4 或 6');
  if (raw.mix !== 0 && raw.mix !== 1) fail('look.mix 只能是 0 或 1');
  if (raw.browning !== 0 && raw.browning !== 1) fail('look.browning 只能是 0 或 1');
  if (raw.water !== 0 && raw.water !== 1) fail('look.water 只能是 0 或 1');
  const points = raw.points;
  if (!Array.isArray(points) || points.length > 6) {
    fail('look.points 最多 6 对坐标');
  }
  for (const p of points as unknown[]) {
    let x: unknown;
    let y: unknown;
    if (Array.isArray(p) && p.length === 2) {
      [x, y] = p;
    } else if (isPlainObject(p)) {
      for (const k of Object.keys(p)) if (k !== 'x' && k !== 'y') fail('look.points 含未允许字段');
      x = p.x;
      y = p.y;
    } else {
      fail('look.points 坐标不合法');
    }
    if (!isPositiveOrZeroIntInRange(x, 0, 100) || !isPositiveOrZeroIntInRange(y, 0, 100)) {
      fail('look.points 坐标必须是 0–100 的整数');
    }
  }
}

function isPositiveOrZeroIntInRange(v: unknown, min: number, max: number): boolean {
  return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
}

function validateDeliverDestShape(raw: unknown, fail: (msg: string) => never): void {
  if (!isPlainObject(raw)) fail('kitchen_deliver 的 dest 不合法');
  if (raw.kind === 'home_container') {
    for (const k of Object.keys(raw)) if (k !== 'kind' && k !== 'containerId') fail('dest 包含未允许字段');
    if (raw.containerId !== 'fridge' && raw.containerId !== 'dining_table') fail('dest.containerId 只能是 fridge 或 dining_table');
  } else if (raw.kind === 'bag') {
    for (const k of Object.keys(raw)) if (k !== 'kind' && k !== 'bagId') fail('dest 包含未允许字段');
    if (!isId(raw.bagId)) fail('dest.bagId 不合法');
  } else {
    fail('dest.kind 不合法');
  }
}

function isValidContainerEndpoint(raw: unknown): boolean {
  if (!isPlainObject(raw)) return false;
  if (raw.kind === 'bag') return isId(raw.bagId);
  if (raw.kind === 'home_container') {
    return (
      raw.containerId === 'fridge' ||
      raw.containerId === 'pantry_cabinet' ||
      raw.containerId === 'toybox' ||
      raw.containerId === 'bookshelf' ||
      raw.containerId === 'dining_table'
    );
  }
  if (raw.kind === 'pickup_counter') return typeof raw.mapId === 'string' && raw.mapId.length > 0;
  return false;
}

/** 打烊提示里用的店名（新增店铺只在这里加一行，老店铺的提示不变） */
const SHOP_NAME_ZH: Readonly<Record<ShopId, string>> = {
  supermarket: '超市',
  bank: '银行',
  bus_company: '公交公司',
  hair_salon: '美容院',
  boutique: '星光时尚馆',
};

/** 70 号 §8：打烊后凭仍在进行的时尚馆工单继续办理的工单命令（签发 / 制作成品 / 宠物配饰是新业务） */
const FASHION_WORK_STARTED_COMMANDS: ReadonlySet<string> = new Set([
  'advance_fashion_work',
  'complete_fashion_work',
  'cancel_fashion_work',
]);

/**
 * 70 号 §8：各营业场景在 checkout_purchase 里允许结算的商品类别。
 * 服装分店与归属：家居生活馆只卖家具与房间主题；美容院只卖可解锁的发型 / 发色（同目录价）；
 * 时尚馆卖服饰（不含发型 / 发色）与缝纫材料；超市卖食材 / 主题 / 家具 / 包具 / 缝纫材料；面包房只卖甜点。
 */
const CHECKOUT_SCENE_ALLOWED_KINDS: Readonly<Record<string, ReadonlySet<string>>> = {
  supermarket: new Set(['pantry', 'theme', 'furniture', 'bag', 'material']),
  bakery: new Set(['treat']),
  boutique: new Set(['item', 'bag', 'material']),
  hair_salon: new Set(['item']),
  shop: new Set(['furniture', 'theme']),
};

/** 已完结的店铺业务记录保留多少天（43 号 §14.3：只追加迁移；清理只删记录、不动资产） */
const OPERATION_RETENTION_DAYS = 30;

interface OperationRow {
  operation_id: string;
  shop_id: string;
  kind: string;
  business: string;
  status: string;
  started_at: number;
  ended_at: number | null;
  server_revision: number;
}

/** 服务端权威商品与服务价目表（不信任客户端提交的 price / total，与 shared/inventory/inventory.ts 同源） */
interface AuthoritativeCatalog {
  readonly pantry: ReadonlyMap<string, number>;
  readonly treats: ReadonlyMap<string, number>;
  readonly hairServices: ReadonlyMap<string, number>;
  readonly bags: ReadonlyMap<string, number>;
  readonly items: ReadonlyMap<string, number>;
  /** 55 号：每个服饰条目「能不能给玩家」要看的字段（槽位、空槽、归属策略）；价格仍在 items 里 */
  readonly itemGrants: ReadonlyMap<string, GrantSubject>;
  readonly themes: ReadonlyMap<string, number>;
  readonly furniture: ReadonlyMap<string, number>;
}

const DEFAULT_PANTRY_PRICES: Record<string, number> = Object.fromEntries(
  SUPERMARKET_SKU_CATALOG.map((s) => [s.id, s.price]),
);

const DEFAULT_TREAT_PRICES: Record<string, number> = { ...BAKERY_TREAT_PRICES };

const DEFAULT_HAIR_PRICES: Record<string, number> = { ...HAIR_SERVICE_PRICES };

const DEFAULT_BAG_PRICES: Record<string, number> = Object.fromEntries(
  BAG_CATALOG.map((b) => [b.id, b.price]),
);

/** 各类奖励服务端硬上限，防止恶意客户端提交任意金额 */
const REWARD_CAP: Record<string, number> = {
  work: 22,
  quest: 25,
  discovery: 5,
  pet_first: 4,
  english_round: 12,
  garden_bouquet: 18,
  shop_help: 6,
  order: 24,
};

export function loadAuthoritativeCatalog(opts?: ContentDirOptions): AuthoritativeCatalog {
  const items = new Map<string, number>();
  const itemGrants = new Map<string, GrantSubject>();
  const themes = new Map<string, number>();
  const furniture = new Map<string, number>();

  let file: string | undefined;
  try {
    const candidate = resolve(resolveContentDirectory(opts), 'items.json');
    if (existsSync(candidate)) file = candidate;
  } catch {
    /* 找不到内容目录时使用内置价格兜底 */
  }
  if (file) {
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as {
        items?: Array<{ id: string; price?: number; slot?: string; none?: boolean; grantPolicy?: GrantPolicy }>;
        roomThemes?: Array<{ id: string; price?: number }>;
        furniture?: Array<{ id: string; price?: number }>;
      };
      for (const it of raw.items ?? []) {
        const price = Math.max(0, Math.floor(it.price ?? 0));
        items.set(it.id, price);
        itemGrants.set(it.id, { price, slot: it.slot, none: it.none, grantPolicy: it.grantPolicy });
      }
      for (const th of raw.roomThemes ?? []) themes.set(th.id, Math.max(0, Math.floor(th.price ?? 0)));
      for (const f of raw.furniture ?? []) furniture.set(f.id, Math.max(0, Math.floor(f.price ?? 0)));
    } catch {
      /* 缺省使用内置价格表 */
    }
  }

  return {
    pantry: new Map(Object.entries(DEFAULT_PANTRY_PRICES)),
    treats: new Map(Object.entries(DEFAULT_TREAT_PRICES)),
    hairServices: new Map(Object.entries(DEFAULT_HAIR_PRICES)),
    bags: new Map(Object.entries(DEFAULT_BAG_PRICES)),
    items,
    itemGrants,
    themes,
    furniture,
  };
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

interface DepositRow {
  id: string;
  receipt_id: string;
  principal: number;
  opened_at: number;
  last_accrued_at: number;
  status: 'active' | 'redeemed';
  redeemed_at: number | null;
}

interface BundleProfile {
  profile: Record<string, unknown>;
  inventory: {
    characterId: string;
    coins: number;
    stars: number;
    wallet?: Record<string, number>;
    cashWallet?: CashBag;
    piggyBank?: CashBag;
    walletTier?: WalletTierId;
    ownedWallets?: WalletTierId[];
    walletReceipts?: string[];
    piggyReceipts?: string[];
    bankMirror?: {
      deposits: Array<{
        depositId: string;
        receiptId: string;
        principal: number;
        openedAt: number;
        lastAccruedAt: number;
        status: 'active' | 'redeemed';
      }>;
      fractionalInterestCents: number;
    };
    walletMigratedV2?: boolean;
    pantry?: Record<string, number>;
    treats?: Record<string, number>;
    physical?: PhysicalInventoryState;
    ownedItems: string[];
    ownedThemes: string[];
    furniture: Array<{ instanceId: string; furnitureId: string }>;
    recipes: string[];
    presets: unknown[];
    customRecipes: unknown[];
  };
  progress: {
    claimedEventIds?: string[];
    storyFlags?: Record<string, boolean>;
    [key: string]: unknown;
  };
  pet?: {
    kind?: string;
    affinity?: number;
    mood?: number;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface SaveBundleRoot {
  format: string;
  version: number;
  schemaVersion: number;
  contentVersion: string;
  profiles: BundleProfile[];
  [key: string]: unknown;
}

interface ShopVisitRow {
  entered_at: number;
  last_active_at: number;
  entered_world_at: number | null;
  clock_scope: string | null;
  clock_revision: number | null;
  hours_revision: number | null;
}

function defaultClock(realNowMs: number): WorldClockSnapshot {
  return {
    serverTimeMs: realNowMs, worldTimeMs: realNowMs, global: inheritedClock('global'), self: null,
    effectiveScope: 'real', settingsRevision: 0, settings: DEFAULT_GAME_SETTINGS, driverRevision: 0,
    hoursRevisions: { supermarket: 0, bank: 0, bus_company: 0, hair_salon: 0, boutique: 0 },
  };
}

function assertObservation(expected: ClockObservation | undefined, snapshot: WorldClockSnapshot): void {
  if (snapshot.settingsUnavailable) throw new AppError('TEMPORARY_UNAVAILABLE', 503, '营业规则暂时无法读取');
  const observedClock = observeClock(snapshot);
  if (!expected || expected.effectiveScope !== observedClock.effectiveScope || expected.revision !== observedClock.revision) {
    throw new AppError('CLOCK_CHANGED', 409, '小镇时间已变化，请刷新后重新确认', { observedClock });
  }
  if (expected.settingsRevision !== observedClock.settingsRevision) {
    throw new AppError('SETTINGS_CHANGED', 409, '营业规则已变化，请刷新后重新确认', { observedClock });
  }
}

/** Include the last revision of a potentially visible override to invalidate visits after a round trip back to real time. */
function visitClockRevision(snapshot: WorldClockSnapshot): number {
  return snapshot.effectiveScope === 'self' ? snapshot.self!.revision : observeClock(snapshot).revision;
}

function visitClockKey(snapshot: WorldClockSnapshot): string {
  const scope = snapshot.effectiveScope;
  return [scope, scope === 'self' ? 0 : snapshot.global.revision, snapshot.self?.revision ?? 0].join(':');
}

export class EconomyService {
  readonly db: Db;
  readonly nowMs: () => number;
  readonly kitchenAccess: KitchenAccessStore;
  private readonly catalog: AuthoritativeCatalog;
  private readonly readWorldClock: (userId: string, realNowMs: number) => WorldClockSnapshot;
  /** 上一次清理已完结业务记录的服务器时间 */
  private lastOperationCleanupMs = 0;

  constructor(db: Db, opts?: { nowMs?: () => number; kitchenAccess?: KitchenAccessStore; readWorldClock?: (userId: string, realNowMs: number) => WorldClockSnapshot }) {
    this.db = db;
    this.nowMs = opts?.nowMs ?? (() => Date.now());
    this.kitchenAccess = opts?.kitchenAccess ?? new KitchenAccessStore();
    this.catalog = loadAuthoritativeCatalog();
    this.readWorldClock = opts?.readWorldClock ?? ((_userId, realNowMs) => defaultClock(realNowMs));
  }

  /** 66 号：校验厨房访问票据（角色 / 登录代际 / writer 会话与代次 / 数据代次 / 地图全部匹配且未过期），返回命中的记录 */
  private verifyKitchenAccess(
    session: Session,
    characterId: string,
    accessId: string,
    mapIds: readonly KitchenAccessMapId[],
    nowMs: number,
    headers: BusinessSessionHeaders,
  ): KitchenAccessRecord | null {
    for (const mapId of mapIds) {
      const rec = this.kitchenAccess.verify({
        accessId,
        userId: session.userId,
        characterId,
        sessionTokenHash: session.tokenHash,
        generation: session.generation,
        playSessionId: headers.playSessionId,
        writerEpoch: headers.writerEpoch,
        dataEpoch: headers.dataEpoch,
        mapId,
        nowMs,
      });
      if (rec) return rec;
    }
    return null;
  }

  /** 校验单一地点票据；不匹配 / 过期一律 409 WRONG_PLACE */
  private assertKitchenAccess(
    session: Session,
    characterId: string,
    accessId: string,
    mapId: KitchenAccessMapId,
    nowMs: number,
    headers: BusinessSessionHeaders,
  ): KitchenAccessRecord {
    const rec = this.verifyKitchenAccess(session, characterId, accessId, [mapId], nowMs, headers);
    if (!rec) {
      throw new AppError('WRONG_PLACE', 409, '厨房访问已失效，请重新进入厨房再操作', {
        code: 'WRONG_PLACE',
        mapId,
      });
    }
    return rec;
  }

  private loadActiveSave(userId: string, characterId: string): { head: CharacterHeadRow; bundle: SaveBundleRoot; profile: BundleProfile } {
    if (!ID_RE.test(characterId)) throw badRequest('角色编号不正确');
    // 唯一存档由 domainStore 负责读取；旧版没有 character_heads 的同名 saves 行显式报错。
    const head = requireBusinessHead(this.db, userId, characterId);
    const bundle = loadBundle(this.db, userId, characterId) as unknown as SaveBundleRoot;
    const profile = bundle.profiles[0] as unknown as BundleProfile | undefined;
    if (!profile) throw notFound('角色存档为空');
    return { head, bundle, profile };
  }

  /** 确保角色已完成一次 V2 钱包迁移（幂等：绝不丢钱、绝不改面额、超容溢出进存钱罐） */
  ensureMigratedInMemory(profile: BundleProfile): {
    cashWallet: CashBag;
    piggyBank: CashBag;
    walletTier: WalletTierId;
    ownedWallets: WalletTierId[];
    walletReceipts: string[];
    piggyReceipts: string[];
    physical: PhysicalInventoryState;
  } {
    const inv = profile.inventory;
    const tier: WalletTierId =
      inv.walletTier === 'medium' || inv.walletTier === 'large' ? inv.walletTier : 'starter';
    const ownedWallets: WalletTierId[] = Array.isArray(inv.ownedWallets) && inv.ownedWallets.length > 0
      ? [...new Set<WalletTierId>(['starter', ...inv.ownedWallets])]
      : ['starter'];

    let cashWallet: CashBag;
    let piggyBank: CashBag;
    if (inv.walletMigratedV2 && inv.cashWallet) {
      cashWallet = cloneCashBag(inv.cashWallet);
      piggyBank = cloneCashBag(inv.piggyBank);
    } else {
      const migrated = migrateLegacyWalletV2(inv.wallet, inv.coins, tier);
      cashWallet = migrated.wallet;
      piggyBank = migrated.piggyBank;
    }

    const walletReceipts = Array.isArray(inv.walletReceipts) ? [...new Set(inv.walletReceipts)] : [];
    const piggyReceipts = Array.isArray(inv.piggyReceipts) ? [...new Set(inv.piggyReceipts)] : [];

    inv.cashWallet = cashWallet;
    inv.piggyBank = piggyBank;
    inv.wallet = cashBagToLegacyWallet(cashWallet) as unknown as Record<string, number>;
    inv.coins = sumCash(cashWallet);
    inv.walletTier = tier;
    inv.ownedWallets = ownedWallets;
    inv.walletReceipts = walletReceipts;
    inv.piggyReceipts = piggyReceipts;
    inv.walletMigratedV2 = true;
    const physical = normalizePhysicalInventory(
      inv.physical,
      inv.characterId,
      inv.pantry,
      inv.treats,
      inv.ownedItems,
    );
    inv.physical = physical;
    inv.pantry = deriveHomePantryProjection(physical);
    inv.treats = deriveHomeTreatsProjection(physical);

    return { cashWallet, piggyBank, walletTier: tier, ownedWallets, walletReceipts, piggyReceipts, physical };
  }

  private readDeposits(userId: string, characterId: string): DepositRow[] {
    return this.db.raw
      .prepare(
        `SELECT id, receipt_id, principal, opened_at, last_accrued_at, status, redeemed_at
         FROM bank_deposits WHERE user_id = ? AND character_id = ? ORDER BY opened_at DESC, id DESC`,
      )
      .all(userId, characterId) as unknown as DepositRow[];
  }

  private readFractionalCents(userId: string, characterId: string): number {
    const row = this.db.raw
      .prepare('SELECT fractional_cents FROM bank_interest_ledger WHERE user_id = ? AND character_id = ?')
      .get(userId, characterId) as { fractional_cents: number } | undefined;
    return row ? Math.max(0, Math.floor(row.fractional_cents)) : 0;
  }

  private writeFractionalCents(userId: string, characterId: string, cents: number, nowIso: string): void {
    this.db.raw
      .prepare(
        `INSERT INTO bank_interest_ledger (user_id, character_id, fractional_cents, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id, character_id) DO UPDATE SET fractional_cents = excluded.fractional_cents, updated_at = excluded.updated_at`,
      )
      .run(userId, characterId, Math.max(0, Math.floor(cents)), nowIso);
  }

  /** 只读预览：计算如果此刻结算，银行账本总可领整币与零头分（GET 不做无条件写盘） */
  private previewInterest(userId: string, characterId: string, deposits: DepositRow[], nowMs: number): {
    totalCents: number;
    claimableCoins: number;
    remainingCents: number;
  } {
    let totalCents = this.readFractionalCents(userId, characterId);
    for (const d of deposits) {
      if (d.status !== 'active') continue;
      const acc = accrueDepositInterest(d.principal, d.last_accrued_at, nowMs);
      totalCents += acc.addedCents;
    }
    const split = splitInterestCents(totalCents);
    return { totalCents, claimableCoins: split.wholeCoins, remainingCents: split.remainingCents };
  }

  /** 事务内惰性结算所有活跃存单的已满 24 小时利息并单调推进 last_accrued_at */
  private accrueAllInTx(userId: string, characterId: string, nowMs: number, nowIso: string): {
    deposits: DepositRow[];
    totalCents: number;
  } {
    const deposits = this.readDeposits(userId, characterId);
    let totalCents = this.readFractionalCents(userId, characterId);
    let changed = false;
    const upd = this.db.raw.prepare('UPDATE bank_deposits SET last_accrued_at = ? WHERE id = ?');
    for (const d of deposits) {
      if (d.status !== 'active') continue;
      const acc = accrueDepositInterest(d.principal, d.last_accrued_at, nowMs);
      if (acc.addedCents > 0) {
        totalCents += acc.addedCents;
        d.last_accrued_at = acc.nextAccruedAtMs;
        upd.run(acc.nextAccruedAtMs, d.id);
        changed = true;
      }
    }
    if (changed) {
      this.writeFractionalCents(userId, characterId, totalCents, nowIso);
    }
    return { deposits, totalCents };
  }

  buildProjection(
    userId: string,
    characterId: string,
    serverRevision: number,
    profile: BundleProfile,
    nowMs: number,
    depositsOverride?: DepositRow[],
    centsOverride?: number,
  ): EconomyProjectionDto {
    const state = this.ensureMigratedInMemory(profile);
    const deposits = depositsOverride ?? this.readDeposits(userId, characterId);
    const preview =
      centsOverride !== undefined
        ? {
            totalCents: centsOverride,
            claimableCoins: splitInterestCents(centsOverride).wholeCoins,
            remainingCents: splitInterestCents(centsOverride).remainingCents,
          }
        : this.previewInterest(userId, characterId, deposits, nowMs);

    const bankDeposits: BankDepositDto[] = deposits.map((d) => ({
      depositId: d.id,
      receiptId: d.receipt_id,
      principal: d.principal,
      openedAt: d.opened_at,
      lastAccruedAt: d.last_accrued_at,
      status: d.status,
      redeemedAt: d.redeemed_at,
    }));

    profile.inventory.bankMirror = {
      deposits: bankDeposits.map((d) => ({
        depositId: d.depositId,
        receiptId: d.receiptId,
        principal: d.principal,
        openedAt: d.openedAt,
        lastAccruedAt: d.lastAccruedAt,
        status: d.status,
      })),
      fractionalInterestCents: preview.totalCents,
    };

    // 70 号 T7：设计草稿与单调 CAS 版本只从本事务内最新的权威 profile.inventory 投影；
    // 校验同源 game-server/src/save/fashionDraft.ts + shared/save/fashionDraft.ts：缺省版本按 0，
    // 版本须为非负安全整数，草稿须通过共享白名单且 revision 与版本一致；清稿（显式 null + 递增版本）、
    // 失配或非法时不投影旧草稿而给出显式 null，绝不回写存档或触发第二次 CAS。
    const inventory = profile.inventory as unknown as Record<string, unknown>;
    const hasRevision = Object.hasOwn(inventory, FASHION_DRAFT_REVISION_FIELD);
    const rawRevision: unknown = hasRevision ? inventory[FASHION_DRAFT_REVISION_FIELD] : 0;
    const revision = typeof rawRevision === 'number'
      && Number.isSafeInteger(rawRevision)
      && rawRevision >= 0
      ? rawRevision
      : null;
    const fashionDraftRevision = revision ?? 0;
    const rawDraft: unknown = Object.hasOwn(inventory, FASHION_DRAFT_FIELD)
      ? inventory[FASHION_DRAFT_FIELD]
      : null;
    const fashionDraft = revision !== null && hasRevision
      && isFashionDraft(rawDraft)
      && rawDraft.revision === revision
      ? copyFashionDraft(rawDraft)
      : null;

    // 70 号 T8：同一服务器时钟只读一次未结时尚馆工单，fashionJob 字段与 activeTasks 的 fashion_jobs 投影共用这份权威结果
    const fashionJob = activeFashionJob(this.db.raw, userId, characterId, nowMs);

    return {
      serverRevision,
      serverTimeMs: nowMs,
      coins: sumCash(state.cashWallet),
      cashWallet: cloneCashBag(state.cashWallet),
      piggyBank: cloneCashBag(state.piggyBank),
      walletTier: state.walletTier,
      ownedWallets: [...state.ownedWallets],
      walletReceipts: [...state.walletReceipts],
      piggyReceipts: [...state.piggyReceipts],
      bankDeposits,
      fractionalInterestCents: preview.totalCents,
      claimableInterestCoins: preview.claimableCoins,
      ownedItems: [...profile.inventory.ownedItems],
      ownedThemes: [...profile.inventory.ownedThemes],
      furniture: profile.inventory.furniture.map((f) => ({ ...f })),
      pantry: { ...(profile.inventory.pantry ?? {}) },
      treats: { ...(profile.inventory.treats ?? {}) },
      physical: profile.inventory.physical,
      // 48 号：票卡 / 乘车 / 工作任务都是服务端的权威表，云存档只投影
      busCard: readBusCard(this.db, userId, characterId),
      busRide: readActiveBusRide(this.db, userId, characterId, nowMs),
      busWork: readOpenBusWork(this.db, userId, characterId, nowMs),
      // 52 号：美容院服务型工单与受保护的美容外观/NPC覆盖
      serviceWork: activeServiceWorkTask(this.db, userId, characterId, 'hair_salon', new Date(nowMs).toISOString()),
      beautyAppearance: (() => {
        const prof = (profile as unknown as BeautySaveRoot).profile;
        if (!prof?.appearance || !prof?.outfit) return undefined;
        return {
          hairStyle: prof.outfit.hairStyle ?? 'hair_long',
          hairColor: prof.outfit.hairColor ?? 'hairc_yellow',
          eyes: prof.appearance.eyes ?? 'violet',
          lips: prof.outfit.lips ?? 'lips_natural',
          blush: prof.outfit.blush ?? 'blush_pink',
          eyeshadow: prof.outfit.eyeshadow ?? 'eyes_none',
          crown: prof.outfit.crown ?? 'crown_none',
        };
      })(),
      npcBeautyOverrides: (() => {
        const ov = (profile as unknown as BeautySaveRoot).npcs?.beautyOverrides;
        return ov ? JSON.parse(JSON.stringify(ov)) : undefined;
      })(),
      // 59 号补充 1：这位角色此刻全部未结的工单（六张权威表投影成 59 公共生命周期），进店 / 重连时据此恢复；
      // 放在 serviceWork 之后读：美容院的读取器与它共用同一份「到点顺手标 expired」逻辑，两处结论一致
      activeTasks: this.activeTasks(userId, characterId, nowMs, fashionJob),
      // 70 号 §6–§8：时尚馆作品集与当前未结工单只从权威表投影，普通存档 PUT 无效
      fashionPieces: listFashionPieces(this.db.raw, userId, characterId),
      fashionJob,
      // 70 号 T7：当前无价值设计草稿与 CAS 版本（清稿后显式 null）；只读投影，普通存档 PUT 无效
      fashionDraft,
      fashionDraftRevision,
      // 70 号：跨场景居民穿搭样式只认服务端权威表里尚未过期的顾客穿搭证明
      fashionNpcProofs: listFashionNpcProofs(this.db.raw, userId, characterId, nowMs),
      // 70 号 §8：当日权威工资额度只读投影（共享 fashionDailyQuota 数学 + 服务器真实上海自然日）
      fashionDailyQuota: readFashionDailyQuota(this.db.raw, userId, characterId, nowMs),
    };
  }

  /**
   * 59 号补充 1 / 70 号 T8：activeTasks 的唯一来源——同一角色在 shop_operations / market_work_tasks /
   * service_work_tasks / bus_work_tasks / bus_rides / fashion_jobs 里的未结记录，由 projectActiveTasksFor 按固定顺序投影；
   * 已结 / 已取消 / 已过期（按服务端时钟）的都不出现，没有未结工单就是空数组（不是 undefined，DTO 里这个字段永远是数组）。
   * recordShopVisit 的响应与 buildProjection 都从这里取，保证进店响应和经济投影是同一份投影。
   * buildProjection 传入同一时钟已读出的 fashionJob（null 也是已读结论）：复用而不再查一次 fashion_jobs；
   * 省略表示由 BOUTIQUE_ACTIVE_TASK_SOURCES 读取器调用 activeFashionJob（recordShopVisit 走这条）。
   */
  private activeTasks(
    userId: string,
    characterId: string,
    nowMs: number,
    preloadedFashionJob?: FashionJob | null,
  ): ActiveTaskProjection[] {
    const preloaded = preloadedFashionJob;
    const boutiqueSources: ActiveTaskSources = preloaded !== undefined
      ? { fashion_jobs: () => (preloaded ? [fashionJobTaskInput(preloaded)] : []) }
      : BOUTIQUE_ACTIVE_TASK_SOURCES;
    const sources: ActiveTaskSources = {
      ...SUPERMARKET_BANK_ACTIVE_TASK_SOURCES,
      ...BEAUTY_ACTIVE_TASK_SOURCES,
      ...BUS_ACTIVE_TASK_SOURCES,
      ...boutiqueSources,
    };
    return projectActiveTasksFor(sources, this.db, userId, characterId, nowMs);
  }

  /** 将已修改的 bundle 同步到服务端唯一存档、head 与持久域，并递增 server_revision */
  persistSaveInTx(
    userId: string,
    characterId: string,
    bundle: SaveBundleRoot,
    nextRevision: number,
    nowIso: string,
  ): void {
    const profile = bundle.profiles[0];
    const inv = profile.inventory;
    inv.coins = sumCash(inv.cashWallet);
    inv.wallet = cashBagToLegacyWallet(inv.cashWallet!) as unknown as Record<string, number>;
    // 业务写入与 head/version 保持一致：角色正文里的版本与更新时间跟随同一事务推进。
    profile.profile.revision = nextRevision;
    profile.profile.updatedAt = Date.parse(nowIso) || profile.profile.updatedAt;
    mirrorExternalBundleWriteInTx(this.db, userId, characterId, bundle as unknown as PlayBundleRoot, nextRevision, nowIso);
  }

  /** GET /saves/:characterId/economy（纯读，投影、计息和到期均使用真实时间）。 */
  getProjection(userId: string, characterId: string): EconomyProjectionDto {
    const { head, profile } = this.loadActiveSave(userId, characterId);
    return this.buildProjection(userId, characterId, head.version, profile, this.nowMs());
  }

  /** GET /saves/:characterId/bank/deposits */
  listDeposits(userId: string, characterId: string): {
    serverTimeMs: number;
    deposits: BankDepositDto[];
    fractionalInterestCents: number;
    claimableInterestCoins: number;
  } {
    const proj = this.getProjection(userId, characterId);
    return {
      serverTimeMs: proj.serverTimeMs,
      deposits: proj.bankDeposits,
      fractionalInterestCents: proj.fractionalInterestCents,
      claimableInterestCoins: proj.claimableInterestCoins,
    };
  }

  /** GET /saves/:characterId/economy/history?cursor&limit */
  getHistory(userId: string, characterId: string, cursor?: string, limit = 20): EconomyHistoryDto {
    if (!ID_RE.test(characterId)) throw badRequest('角色编号不正确');
    const cleanLimit = Math.max(1, Math.min(50, Math.floor(limit || 20)));
    let rows: Array<{
      rowid: number;
      command_id: string;
      kind: string;
      status: string;
      result_json: string;
      server_revision: number;
      created_at: string;
    }>;

    if (cursor && /^\d+$/.test(cursor)) {
      rows = this.db.raw
        .prepare(
          `SELECT rowid, command_id, kind, status, result_json, server_revision, created_at
           FROM economy_operations
           WHERE user_id = ? AND character_id = ? AND rowid < ?
           ORDER BY rowid DESC LIMIT ?`,
        )
        .all(userId, characterId, Number(cursor), cleanLimit + 1) as typeof rows;
    } else {
      rows = this.db.raw
        .prepare(
          `SELECT rowid, command_id, kind, status, result_json, server_revision, created_at
           FROM economy_operations
           WHERE user_id = ? AND character_id = ?
           ORDER BY rowid DESC LIMIT ?`,
        )
        .all(userId, characterId, cleanLimit + 1) as typeof rows;
    }

    const hasMore = rows.length > cleanLimit;
    const page = hasMore ? rows.slice(0, cleanLimit) : rows;
    const nextCursor = hasMore ? String(page[page.length - 1].rowid) : null;
    return {
      items: page.map((r) => {
        let parsed: Record<string, unknown> = {};
        try {
          const obj = JSON.parse(r.result_json) as { detail?: Record<string, unknown> };
          parsed = obj.detail ?? {};
        } catch {
          parsed = {};
        }
        return {
          commandId: r.command_id,
          kind: r.kind,
          status: r.status,
          serverRevision: r.server_revision,
          createdAt: r.created_at,
          detail: parsed,
        };
      }),
      nextCursor,
    };
  }

  /** 检查该角色是否已启用权威经济边界（保护普通 PUT / 历史备份恢复不回滚资产） */
  hasAuthoritativeState(userId: string, characterId: string, existing: SaveBundleRoot): boolean {
    if (existing.profiles?.[0]?.inventory?.walletMigratedV2 === true) return true;
    const op = this.db.raw
      .prepare('SELECT 1 FROM economy_operations WHERE user_id = ? AND character_id = ? LIMIT 1')
      .get(userId, characterId);
    if (op) return true;
    const dep = this.db.raw
      .prepare('SELECT 1 FROM bank_deposits WHERE user_id = ? AND character_id = ? LIMIT 1')
      .get(userId, characterId);
    if (dep) return true;
    // 70 号：持有权威作品 / 工单的角色同样进入权威存档边界（普通 PUT 与旧快照恢复不得改写作品）
    const fashion = this.db.raw
      .prepare('SELECT 1 FROM fashion_pieces WHERE user_id = ? AND character_id = ? LIMIT 1')
      .get(userId, characterId)
      ?? this.db.raw.prepare('SELECT 1 FROM fashion_jobs WHERE user_id = ? AND character_id = ? LIMIT 1').get(userId, characterId);
    return Boolean(fashion);
  }

  /** 将服务端权威经济与实体库存/所有权字段覆盖回客户端普通 PUT 或备份恢复的存档包，防止改钱、刷物或回滚资产 */
  preserveAuthoritativeFields(existing: SaveBundleRoot, incomingBundle: unknown): unknown {
    const incoming = structuredClone(incomingBundle) as SaveBundleRoot;
    const srcInv = existing.profiles?.[0]?.inventory;
    const dstInv = incoming.profiles?.[0]?.inventory;
    if (!srcInv || !dstInv) return incoming;

    dstInv.coins = srcInv.coins;
    dstInv.wallet = srcInv.wallet;
    // 权威字段清单只维护一份（shared/save/save-merge.ts）：客户端的静默自动合并（58 号）按同一份清单取云端值
    const authority: Record<string, unknown> = srcInv as unknown as Record<string, unknown>;
    const target: Record<string, unknown> = dstInv as unknown as Record<string, unknown>;
    for (const key of SERVER_AUTHORITATIVE_INVENTORY_FIELDS) {
      if (key !== 'physical' && authority[key] !== undefined) target[key] = authority[key];
    }
    if (srcInv.physical !== undefined) {
      // 保留权威包/数量堆/已做菜谱/配送记录；允许客户端更新纯本地偏好 selectedRecipeKey / firstUseGuidesDone
      const nextSelected = dstInv.physical?.selectedRecipeKey ?? srcInv.physical.selectedRecipeKey ?? null;
      const nextGuides = Array.isArray(dstInv.physical?.firstUseGuidesDone)
        ? [...new Set([...(srcInv.physical.firstUseGuidesDone ?? []), ...dstInv.physical.firstUseGuidesDone])].slice(0, 32)
        : srcInv.physical.firstUseGuidesDone;
      dstInv.physical = {
        ...srcInv.physical,
        selectedRecipeKey: nextSelected,
        firstUseGuidesDone: nextGuides,
      };
    }
    // 70 号 §6–§7：权威作品只由交易写入（fashion_pieces），普通 PUT / 旧快照恢复不得新增、复活或修改；
    // 作品投影只在读取边界追加，不写入普通存档 inventory。
    // 52 号 §7：细粒度保护玩家权威美容服务外观（hairStyle/hairColor/eyes）与已结算 NPC 美容覆盖；
    // 仍允许普通 PUT 修改衣服、鞋子、已拥有发饰、家用妆容、免费肤色与历史 NPC 任务 outfits
    const srcRoot = existing.profiles?.[0] as unknown as BeautySaveRoot | undefined;
    const dstRoot = incoming.profiles?.[0] as unknown as BeautySaveRoot | undefined;
    if (srcRoot?.profile && dstRoot?.profile) {
      if (srcRoot.profile.appearance?.eyes && dstRoot.profile.appearance) {
        dstRoot.profile.appearance.eyes = srcRoot.profile.appearance.eyes;
      }
      if (srcRoot.profile.outfit && dstRoot.profile.outfit) {
        if (srcRoot.profile.outfit.hairStyle) dstRoot.profile.outfit.hairStyle = srcRoot.profile.outfit.hairStyle;
        if (srcRoot.profile.outfit.hairColor) dstRoot.profile.outfit.hairColor = srcRoot.profile.outfit.hairColor;
        // 55 号：16 槽（含 top / bottom / outerwear）允许普通 PUT 修改；但若来包缺失 v2 新槽（旧备份/旧结构），保留云端新槽防止被抹空
        for (const slot of ['top', 'bottom', 'outerwear'] as const) {
          if (dstRoot.profile.outfit[slot] === undefined && srcRoot.profile.outfit[slot] !== undefined) {
            dstRoot.profile.outfit[slot] = srcRoot.profile.outfit[slot];
          }
        }
      }
    }
    if (srcRoot?.npcs?.beautyOverrides && dstRoot?.npcs) {
      dstRoot.npcs.beautyOverrides = JSON.parse(JSON.stringify(srcRoot.npcs.beautyOverrides));
    }
    return incoming;
  }

  /** 55 号 E06：校验 v2 存档中的服饰槽 ID 均来自权威目录且槽位匹配，防止写入非法服饰 ID；70 号同时按认证 userId 校验自制作品引用 */
  assertValidOutfitCatalog(userId: string, profile: Record<string, any>): void {
    if (this.catalog.itemGrants.size === 0) return;
    const schemaVer = Number(profile?.profile?.schemaVersion ?? 1);
    if (!Number.isFinite(schemaVer) || schemaVer < 2) return;
    const characterId =
      typeof profile?.profile?.characterId === 'string' ? profile.profile.characterId
        : typeof profile?.inventory?.characterId === 'string' ? profile.inventory.characterId
          : '';
    const fashionPieces = characterId ? listFashionPieces(this.db.raw, userId, characterId) : [];

    const checkOutfit = (outfit: unknown, label: string, allowFashion: boolean) => {
      if (!outfit || typeof outfit !== 'object') return;
      for (const [slot, raw] of Object.entries(outfit as Record<string, unknown>)) {
        if (typeof raw !== 'string' || !raw) continue;
        if (EMPTY_SLOT_IDS[slot as keyof typeof EMPTY_SLOT_IDS] === raw) continue;
        // 70 号 §6–§7：fashion_<pieceId> / fashion_pet_<pieceId> 只认当前角色的权威作品与合法槽位、版本；
        // 居民穿搭只能穿真实目录服饰，不能引用玩家作品
        if (isFashionInstanceReference(raw)) {
          if (!allowFashion || !characterId || !resolveFashionReference(raw, fashionPieces, { ownerId: characterId, slot })) {
            throw new AppError('INVALID_SAVE', 422, `${label} 包含非法作品引用：${raw}`);
          }
          continue;
        }
        const grant = this.catalog.itemGrants.get(raw);
        if (!grant || grant.slot !== slot) {
          throw new AppError('INVALID_SAVE', 422, `${label} 包含非法服饰 ID：${raw}`);
        }
      }
    };

    checkOutfit(profile?.profile?.outfit, '角色穿搭', true);
    const npcOutfits = profile?.npcs?.outfits;
    if (npcOutfits && typeof npcOutfits === 'object') {
      for (const [npcId, ov] of Object.entries(npcOutfits as Record<string, unknown>)) {
        checkOutfit(ov, `居民 ${npcId} 穿搭`, false);
      }
    }
    const presets = profile?.inventory?.presets;
    if (Array.isArray(presets)) {
      for (const p of presets) {
        checkOutfit((p as { outfit?: unknown })?.outfit, '搭配方案', true);
      }
    }
  }

  /** 55 号 E06：在权威经济状态下拒绝普通 PUT 穿戴或保存未拥有的付费服饰 */
  assertOwnedOutfitSlots(existing: SaveBundleRoot, incomingProfile: Record<string, any>): void {
    if (this.catalog.itemGrants.size === 0) return;
    const srcProfile = existing.profiles?.[0];
    if (!srcProfile) return;
    const ownedSet = new Set(srcProfile.inventory?.ownedItems ?? []);
    const srcOutfit = (srcProfile.profile as unknown as { outfit?: Record<string, unknown> })?.outfit ?? {};

    const checkSlotItem = (slot: string, raw: unknown, existingVal: unknown, label: string) => {
      if (typeof raw !== 'string' || !raw) return;
      if (slot === 'hairStyle' || slot === 'hairColor') return;
      if (EMPTY_SLOT_IDS[slot as keyof typeof EMPTY_SLOT_IDS] === raw) return;
      // 70 号：自制作品引用已在 assertValidOutfitCatalog 按权威表、归属与槽位校验；不要求收录进 ownedItems
      if (isFashionInstanceReference(raw)) return;
      const grant = this.catalog.itemGrants.get(raw);
      if (!grant || isFreeToUse(grant)) return;
      if (ownedSet.has(raw) || existingVal === raw) return;
      throw new AppError('INVALID_SAVE', 422, `${label} 不能使用未拥有的服饰：${raw}`);
    };

    const incomingOutfit = incomingProfile?.profile?.outfit as Record<string, unknown> | undefined;
    if (incomingOutfit && typeof incomingOutfit === 'object') {
      for (const [slot, val] of Object.entries(incomingOutfit)) {
        checkSlotItem(slot, val, srcOutfit[slot], '角色穿搭');
      }
    }
    const incomingPresets = incomingProfile?.inventory?.presets;
    const existingPresetOutfits = Array.isArray((srcProfile.inventory as { presets?: Array<{ outfit?: Record<string, unknown> }> })?.presets)
      ? ((srcProfile.inventory as { presets?: Array<{ outfit?: Record<string, unknown> }> }).presets ?? [])
      : [];
    if (Array.isArray(incomingPresets)) {
      incomingPresets.forEach((p, idx) => {
        const po = (p as { outfit?: Record<string, unknown> })?.outfit;
        if (!po || typeof po !== 'object') return;
        const oldPo = existingPresetOutfits[idx]?.outfit ?? {};
        for (const [slot, val] of Object.entries(po)) {
          checkSlotItem(slot, val, oldPo[slot], '搭配方案');
        }
      });
    }
  }

  /**
   * 进店 / 出店 / 业务登记（POST /saves/:characterId/visit），43 号 §3 / §11.5：
   * - enter：营业时间内进店才登记为有效来访；离店（exit）即作废，并取消这家店还没办完的业务；
   * - start：开始一笔业务（借车 / 取号）。必须有营业时间内进店的有效来访，且此刻营业中
   *   （打烊后只给请求已在路上的宽限）；服务端确认后才有这笔业务；同店同类同时只进行一笔；
   * - cancel：取消一笔进行中的业务（只改记录，不动资产）；
   * - query：只读查询这家店进行中的业务（断网重连后据此恢复，不凭本地猜测）。
   * 响应带服务器时间和此刻进行中的业务，客户端顺带校准统一时钟。
   */
  recordShopVisit(
    auth: Auth,
    session: Session,
    characterId: string,
    req: ShopVisitRequest,
    rawHeaders: HeaderSource,
  ): ShopVisitDto {
    if (!ID_RE.test(characterId)) throw badRequest('角色编号不正确');
    if (!isShopId(req.mapId)) throw badRequest('未知的店铺');
    if (!['enter', 'exit', 'start', 'cancel', 'query'].includes(req.action)) throw badRequest('未知的来访动作');
    // 48 号：公交公司的乘车 / 工作业务由各自的命令直接开始（服务端在命令里记下那笔事），不单独登记业务
    if (req.mapId === 'bus_company' && (req.action === 'start' || req.action === 'cancel')) {
      throw badRequest('公交公司的乘车和工作业务由对应的命令直接开始，不需要单独登记');
    }
    const headers = parseBusinessHeaders(rawHeaders);
    interface VisitResult { nowMs: number; open: boolean; visitValid: boolean }
    const { nowMs, open, visitValid } = this.db.tx((): VisitResult => {
      // 写入资格在同一事务内先校验（登录身份 / 账号访问权 / writer 会话与代次 / 数据代次 / 非旧档）
      const head = assertBusinessWriteAuthorityInTx(this.db, auth, session, characterId, headers);
      const nowMs = this.nowMs();
      const timing = this.readWorldClock(session.userId, nowMs);
      const open = !timing.settingsUnavailable && isShopOpenAtInstant(req.mapId, timing.worldTimeMs, undefined, timing.settings.hours);
      const result = { nowMs, open, visitValid: false };
      this.cleanupFinishedOperations(nowMs);
      if (req.action === 'exit') {
        this.db.raw
          .prepare('DELETE FROM shop_visits WHERE user_id = ? AND character_id = ? AND map_id = ?')
          .run(session.userId, characterId, req.mapId);
        this.finishOpenOperations(session.userId, characterId, req.mapId, nowMs);
        return result;
      }
      const row = this.shopVisitRow(session.userId, characterId, req.mapId);
      const visit = this.validVisit(req.mapId, row, timing);
      result.visitValid = visit !== null;
      if (req.action === 'query' || req.action === 'enter') {
        if (req.action === 'enter') assertObservation(req.observedClock, timing);
        // 打烊后进店不算有效来访：已有有效来访保留（刷新页面不丢），否则不登记
        if (req.action === 'enter' && open && !visit) {
          this.db.raw
            .prepare(
              `INSERT INTO shop_visits (user_id, character_id, map_id, entered_at, last_active_at, started_at,
                entered_world_at, clock_scope, clock_revision, hours_revision) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)
                ON CONFLICT(user_id, character_id, map_id) DO UPDATE SET entered_at = excluded.entered_at,
                last_active_at = excluded.last_active_at, started_at = NULL, entered_world_at = excluded.entered_world_at,
                clock_scope = excluded.clock_scope, clock_revision = excluded.clock_revision, hours_revision = excluded.hours_revision`,
            )
            .run(session.userId, characterId, req.mapId, nowMs, nowMs,
              timing.worldTimeMs, visitClockKey(timing), visitClockRevision(timing), timing.hoursRevisions[req.mapId]);
          result.visitValid = true;
        } else if (visit) {
          this.touchVisit(session.userId, characterId, req.mapId, nowMs);
        }
        return result;
      }
      const op = req.operation;
      if (!op || typeof op.operationId !== 'string' || !ID_RE.test(op.operationId)) throw badRequest('缺少合法的业务编号');
      if (req.action === 'cancel') {
        const found = this.operationById(session.userId, characterId, op.operationId);
        if (!found || found.shop_id !== req.mapId) throw new AppError('OPERATION_MISMATCH', 409, '没有找到这家店里的这笔业务');
        if (found.status === 'started') {
          this.db.raw.prepare("UPDATE shop_operations SET status = 'cancelled', ended_at = ? WHERE operation_id = ? AND status = 'started'").run(nowMs, found.operation_id);
        }
        return result;
      }
      // start：先校验业务本身，再看此刻能不能开始
      if (op.kind !== 'shopping' && op.kind !== 'work_order' && op.kind !== 'bank_business') throw badRequest('未知的业务类型');
      if (typeof op.business !== 'string' || !/^[a-z_]{1,32}$/.test(op.business)) throw badRequest('缺少合法的业务细分');
      // 70 号：时尚馆的收银业务记在 shop_operations（kind = shopping，business = boutique_checkout）
      const operationShop = op.kind === 'shopping' && op.business === 'boutique_checkout' ? 'boutique' : shopOfOperationKind(op.kind);
      if (operationShop !== req.mapId) throw badRequest('这类业务不属于这家店');
      if (req.mapId === 'boutique' && (op.kind !== 'shopping' || op.business !== 'boutique_checkout')) {
        throw badRequest('时尚馆的业务细分只能是 boutique_checkout');
      }
      if (req.mapId === 'supermarket' && op.kind === 'shopping' && op.business !== 'shopping') {
        throw badRequest('超市购物的业务细分不合法');
      }
      if (op.kind === 'bank_business' && !BANK_BUSINESSES.includes(op.business)) throw badRequest('未知的银行业务');
      // 重试同一笔：内容一致就返回原记录，不一致拒绝
      const existing = this.operationById(session.userId, characterId, op.operationId);
      if (existing) {
        if (existing.shop_id !== req.mapId || existing.kind !== op.kind || existing.business !== op.business) {
          throw new AppError('OPERATION_MISMATCH', 409, '同一个业务编号携带了不同的业务内容');
        }
        return result;
      }
      // 已发送但尚未到达的业务若被撤销，后到的开始请求不得再生效
      assertBusinessNotCancelled(this.db, session.userId, characterId, op.operationId);
      assertObservation(req.observedClock, timing);
      const grace = withinShopCloseGrace(req.mapId, visit, nowMs, timing.worldTimeMs, timing.settings.hours);
      if (!visit || !(open || grace)) return result;
      // 同店同类同时只进行一笔：上一笔还没办完的记为取消（只改记录，不动资产）
      this.db.raw
        .prepare("UPDATE shop_operations SET status = 'cancelled', ended_at = ? WHERE user_id = ? AND character_id = ? AND shop_id = ? AND kind = ? AND status = 'started'")
        .run(nowMs, session.userId, characterId, req.mapId, op.kind);
      this.insertOperation(session.userId, characterId, req.mapId, op.kind, op.business, op.operationId, nowMs, head.version, op.operationId);
      this.touchVisit(session.userId, characterId, req.mapId, nowMs);
      return result;
    });
    return {
      serverTimeMs: nowMs,
      open,
      visitValid,
      operation: this.operationDto(this.activeOperation(session.userId, characterId, req.mapId)),
      // 59 号补充 1：全部未结工单随来访响应一起下发（场景挂载时顺手恢复）；事务已提交，离店 / 取消 / 顶替掉的业务不会再出现
      activeTasks: this.activeTasks(session.userId, characterId, nowMs),
    };
  }

  private touchVisit(userId: string, characterId: string, mapId: ShopId, nowMs: number): void {
    this.db.raw
      .prepare('UPDATE shop_visits SET last_active_at = ? WHERE user_id = ? AND character_id = ? AND map_id = ?')
      .run(nowMs, userId, characterId, mapId);
  }

  private insertOperation(
    userId: string,
    characterId: string,
    shopId: string,
    kind: ShopOperationKind,
    business: string,
    operationId: string,
    nowMs: number,
    serverRevision: number,
    commandId: string,
  ): void {
    this.db.raw
      .prepare(
        `INSERT INTO shop_operations
         (operation_id, user_id, character_id, shop_id, kind, business, status, started_at, ended_at, server_revision, start_command_id, finish_command_id)
         VALUES (?, ?, ?, ?, ?, ?, 'started', ?, NULL, ?, ?, NULL)`,
      )
      .run(operationId, userId, characterId, shopId, kind, business, nowMs, serverRevision, commandId);
  }

  private operationById(userId: string, characterId: string, operationId: string): OperationRow | undefined {
    return this.db.raw
      .prepare('SELECT operation_id, shop_id, kind, business, status, started_at, ended_at, server_revision FROM shop_operations WHERE operation_id = ? AND user_id = ? AND character_id = ?')
      .get(operationId, userId, characterId) as OperationRow | undefined;
  }

  /** 这家店此刻进行中的业务（最近开始的那一笔） */
  private activeOperation(userId: string, characterId: string, shopId: string): OperationRow | undefined {
    return this.db.raw
      .prepare(
        "SELECT operation_id, shop_id, kind, business, status, started_at, ended_at, server_revision FROM shop_operations WHERE user_id = ? AND character_id = ? AND shop_id = ? AND status = 'started' ORDER BY started_at DESC LIMIT 1",
      )
      .get(userId, characterId, shopId) as OperationRow | undefined;
  }

  /** 进行中、且能用来办这条命令的业务记录（没有则 undefined） */
  private operationForCommand(userId: string, characterId: string, command: { kind: string; scene?: string; taskId?: string; jobKind?: string }): OperationRow | undefined {
    const need = commandOperation(command.kind, command.scene);
    if (!need) return undefined;
    const rows = this.db.raw
      .prepare(
        "SELECT operation_id, shop_id, kind, business, status, started_at, ended_at, server_revision FROM shop_operations WHERE user_id = ? AND character_id = ? AND shop_id = ? AND kind = ? AND status = 'started' ORDER BY started_at DESC",
      )
      .all(userId, characterId, need.shop, need.kind) as unknown as OperationRow[];
    return rows.find((row) => operationAllowsCommand({ shopId: row.shop_id, kind: row.kind, business: row.business, operationId: row.operation_id }, command));
  }

  private operationDto(row: OperationRow | undefined): ShopOperationDto | null {
    if (!row) return null;
    return {
      operationId: row.operation_id,
      shopId: row.shop_id as ShopOperationDto['shopId'],
      kind: row.kind as ShopOperationKind,
      business: row.business,
      status: row.status as ShopOperationDto['status'],
      startedAt: row.started_at,
      endedAt: row.ended_at,
      serverRevision: row.server_revision,
    };
  }

  /** 离店 / 新业务顶替：把这家店还没办完的业务记为取消（只改记录） */
  private finishOpenOperations(userId: string, characterId: string, shopId: string, nowMs: number): void {
    this.db.raw
      .prepare("UPDATE shop_operations SET status = 'cancelled', ended_at = ? WHERE user_id = ? AND character_id = ? AND shop_id = ? AND status = 'started'")
      .run(nowMs, userId, characterId, shopId);
  }

  /** 已完结（completed / cancelled）的业务记录保留 30 天后清理：只删记录，不动任何资产 */
  private cleanupFinishedOperations(nowMs: number): void {
    if (nowMs - this.lastOperationCleanupMs < 10 * 60_000) return;
    this.lastOperationCleanupMs = nowMs;
    this.db.raw
      .prepare("DELETE FROM shop_operations WHERE status IN ('completed', 'cancelled') AND ended_at IS NOT NULL AND ended_at < ?")
      .run(nowMs - OPERATION_RETENTION_DAYS * 24 * 3600_000);
  }

  private shopVisitRow(userId: string, characterId: string, mapId: ShopId): ShopVisitRow | undefined {
    return this.db.raw.prepare(
      'SELECT entered_at, last_active_at, entered_world_at, clock_scope, clock_revision, hours_revision FROM shop_visits WHERE user_id = ? AND character_id = ? AND map_id = ?',
    ).get(userId, characterId, mapId) as ShopVisitRow | undefined;
  }

  private validVisit(shopId: ShopId, row: ShopVisitRow | undefined, timing: WorldClockSnapshot) {
    if (!row || row.entered_world_at === null || row.clock_scope !== visitClockKey(timing) ||
        row.clock_revision !== visitClockRevision(timing) || row.hours_revision !== timing.hoursRevisions[shopId]) return null;
    const visit = { enteredAtMs: row.entered_at, lastActiveAtMs: row.last_active_at, enteredWorldAtMs: row.entered_world_at };
    return isShopVisitValid(shopId, visit, timing.serverTimeMs, timing.worldTimeMs, timing.settings.hours) ? visit : null;
  }

  /**
   * 70 号 §8：打烊后判断时尚馆工单是否仍在进行中（未终结且属于这条命令的 jobId）。
   * 工单存在 fashion_jobs 权威表里，不进 shop_operations；签发 / 制作成品 / 宠物配饰是新业务（不在 STARTED 集合里）。
   */
  private fashionJobInProgress(userId: string, characterId: string, command: { jobId?: string }, nowMs: number): boolean {
    const job = activeFashionJob(this.db.raw, userId, characterId, nowMs);
    if (!job) return false;
    return command.jobId === undefined || job.jobId === command.jobId;
  }

  private checkShopCommand(
    userId: string,
    characterId: string,
    policy: ShopCommandPolicy,
    timing: WorldClockSnapshot,
    command: { kind: string; scene?: string; taskId?: string; jobKind?: string; jobId?: string },
    observation?: ClockObservation,
  ): boolean {
    const shopId = policy.shop;
    const nowMs = timing.serverTimeMs;
    const started = policy.afterClose === 'started' &&
      (isBusCommand(command)
        ? busOperationInProgress(this.db, userId, characterId, command, nowMs)
        : isBeautyCommand(command)
          ? serviceWorkInProgress(this.db, userId, characterId, { taskId: 'taskId' in command ? command.taskId : undefined }, nowMs)
          : FASHION_WORK_STARTED_COMMANDS.has(command.kind)
            ? this.fashionJobInProgress(userId, characterId, command, nowMs)
            : Boolean(this.operationForCommand(userId, characterId, command)));
    if (!started) assertObservation(observation, timing);
    const visit = this.validVisit(shopId, this.shopVisitRow(userId, characterId, shopId), timing);
    const withinCloseGrace = withinShopCloseGrace(shopId, visit, nowMs, timing.worldTimeMs, timing.settings.hours);
    const decision = canStartCommand({
      kind: command.kind, scene: command.scene, nowMs, worldNowMs: timing.worldTimeMs,
      shopHours: timing.settings.hours, withinCloseGrace, startedInProgress: started,
    });
    if (decision.allowed) {
      if (decision.reason !== 'open') this.touchVisit(userId, characterId, shopId, nowMs);
      return withinCloseGrace;
    }
    const hours = timing.settings.hours[shopId];
    throw new AppError('SHOP_CLOSED', 409, `${SHOP_NAME_ZH[shopId]}已打烊（营业时间 ${formatMinuteOfDay(hours.openMinute)}–${formatMinuteOfDay(hours.closeMinute)}），开门后再来办理吧`, { shopId });
  }

  /** POST /saves/:characterId/economy/commands — 所有经济事务统一原子入口 */
  executeCommand(
    auth: Auth,
    session: Session,
    characterId: string,
    req: EconomyCommandRequest,
    rawHeaders: HeaderSource,
  ): EconomyCommandResult {
    if (!ID_RE.test(characterId)) throw badRequest('角色编号不正确');
    if (typeof req.commandId !== 'string' || !ID_RE.test(req.commandId)) {
      throw badRequest('缺少合法的 commandId');
    }
    if (!req.command || typeof req.command !== 'object' || typeof req.command.kind !== 'string') {
      throw badRequest('缺少合法的经济命令');
    }
    const headers = parseBusinessHeaders(rawHeaders);
    const payloadHash = sha256(JSON.stringify(req.command));

    const outcome = this.db.tx((): EconomyCommandResult | AppError => {
      assertBusinessAccountInTx(auth, session, characterId);
      const head = requireBusinessHead(this.db, session.userId, characterId);

      // 1) commandId 幂等重放（同 payload 返回原结果；不同 payload 报 409 REQUEST_ID_REUSED）
      const prev = this.db.raw
        .prepare(
          'SELECT payload_hash, result_json FROM economy_operations WHERE user_id = ? AND character_id = ? AND command_id = ?',
        )
        .get(session.userId, characterId, req.commandId) as { payload_hash: string; result_json: string } | undefined;
      if (prev) {
        if (prev.payload_hash !== payloadHash) {
          throw new AppError('REQUEST_ID_REUSED', 409, '同一个 commandId 携带了不同的交易参数');
        }
        const saved = JSON.parse(prev.result_json) as EconomyCommandResult;
        return { ...saved, replayed: true };
      }

      // 2) 只有真正要执行的新命令才校验当前 writer / 数据代次 / 撤销标记
      assertBusinessWriterForHead(this.db, session.userId, characterId, head, headers);
      assertBusinessNotCancelled(this.db, session.userId, characterId, req.commandId);

      // 66 号 §6.3：新命令严格字段白名单 / 旧裸 cook_recipe 拒绝（只在无历史回执时到达这里）
      validateKitchenCommandShape(req.command);
      // 70 号 §8：时尚馆六条命令同样在触碰存档 / 营业规则之前做严格白名单校验（未知字段 / 越界枚举 → 400 VALIDATION_FAILED）
      if ((FASHION_COMMAND_KINDS as readonly string[]).includes(req.command.kind)) {
        const fashionShape = validateFashionCommandShape(req.command);
        if (!fashionShape.ok) throw badRequest(fashionShape.error);
      }
      const isNewKitchenCommand = NEW_KITCHEN_COMMAND_KINDS.has(req.command.kind);

      const { bundle, profile } = this.loadActiveSave(session.userId, characterId);
      if (
        isNewKitchenCommand &&
        (req.expectedServerRevision === null ||
          typeof req.expectedServerRevision !== 'number' ||
          !Number.isInteger(req.expectedServerRevision) ||
          req.expectedServerRevision < 0)
      ) {
        throw badRequest('厨房新动作必须带非空的服务端版本 expectedServerRevision');
      }
      if (req.expectedServerRevision !== null && req.expectedServerRevision !== head.version) {
        throw new AppError('SAVE_CONFLICT', 409, '云端资产版本已更新，请同步后再试', {
          serverRevision: head.version,
          deleted: false,
          savedAt: null,
        });
      }

      const nowMs = this.nowMs();
      const cmdView = req.command as EconomyCommandPayload & { scene?: string; taskId?: string; jobKind?: string; jobId?: string };
      // 66 号 §6.3：新厨房动作必须带与该角色 / 登录代际 / 地图绑定的有效访问票据（幂等重放在上面已先返回）
      // 小镇 town 票据只允许无 visitId 的 kitchen_gift（随身赠送）；其它厨房命令照旧只认 home / bakery 票据
      const requiredAccessMap = KITCHEN_COMMAND_MAP[req.command.kind];
      let kitchenAccessMap: KitchenAccessMapId | null = null;
      if (req.command.kind === 'kitchen_gift') {
        const giftCmd = req.command;
        if (giftCmd.visitId !== undefined) {
          // 到家用餐（带 visitId）必须匹配家中邀请，只认 home 票据
          kitchenAccessMap = this.assertKitchenAccess(session, characterId, giftCmd.accessId, 'home', nowMs, headers).mapId;
        } else {
          // 随身赠送：接受当前活动的 home 或 town 票据；town 票据对菜的实际位置在分派前再收紧
          const record = this.verifyKitchenAccess(session, characterId, giftCmd.accessId, ['home', 'town'], nowMs, headers);
          if (!record) {
            throw new AppError('WRONG_PLACE', 409, '厨房访问已失效，请重新进入厨房再操作', {
              code: 'WRONG_PLACE',
              mapId: 'home',
            });
          }
          kitchenAccessMap = record.mapId;
        }
      } else if (requiredAccessMap) {
        kitchenAccessMap = this.assertKitchenAccess(
          session,
          characterId,
          (req.command as { accessId: string }).accessId,
          requiredAccessMap,
          nowMs,
          headers,
        ).mapId;
      }
      // 打烊后只放行「服务端确认过、仍在进行中、类型对得上」的那一笔业务：新业务不能只靠界面隐藏入口（43 号 §11.5）
      const policy = commandShopPolicy(req.command.kind, cmdView.scene);
      // 请求指明了业务编号：必须是这个角色、进行中、且能用来办这条命令的那一笔
      if (req.operationId) {
        const bound = this.operationById(session.userId, characterId, req.operationId);
        const allows =
          bound?.status === 'started' && operationAllowsCommand({ shopId: bound.shop_id, kind: bound.kind, business: bound.business, operationId: bound.operation_id }, cmdView);
        if (!bound || !allows) {
          const why = !bound ? '没有找到这笔业务' : bound.status === 'completed' ? '这笔业务已经办完了' : bound.status === 'cancelled' ? '这笔业务已经取消了' : '这笔业务办不了这条命令';
          throw new AppError('OPERATION_MISMATCH', 409, why);
        }
      }
      const timing = policy ? this.readWorldClock(session.userId, nowMs) : defaultClock(nowMs);
      const withinCloseGrace = policy ? this.checkShopCommand(session.userId, characterId, policy, timing, cmdView, req.observedClock) : false;
      if (req.command.kind === 'issue_bus_work_task' && req.command.job === 'driver') {
        const active = readOpenBusWork(this.db, session.userId, characterId, nowMs);
        if (active?.job !== 'driver' || active.routeId !== req.command.routeId) {
          const { dateKey, minuteOfDay } = localDateTime(timing.worldTimeMs);
          const cutoff = timing.settings.driver.cutoff;
          if (minuteOfDay >= cutoff) {
            this.db.raw.prepare('INSERT OR IGNORE INTO bus_driver_shift_closures (user_id, character_id, shift_date) VALUES (?, ?, ?)')
              .run(session.userId, characterId, dateKey);
            // Commit only the cutoff observation. No economy operation or save mutation has run yet.
            return driverShiftClosed(cutoff);
          }
          const scope = 'user:' + session.userId;
          const closed = this.db.raw.prepare(
            'SELECT 1 FROM bus_driver_shift_closures WHERE user_id = ? AND character_id = ? AND shift_date = ?' +
            ' UNION ALL SELECT 1 FROM gm_driver_shift_closures WHERE shift_date = ? AND scope_key IN (?, ?) LIMIT 1',
          ).get(session.userId, characterId, dateKey, dateKey, scope, timing.effectiveScope === 'self' ? scope : 'global');
          if (closed) return driverShiftClosed(cutoff);
        }
      }
      const nowIso = new Date(nowMs).toISOString();
      const state = this.ensureMigratedInMemory(profile);
      const inv = profile.inventory;
      const cmd: EconomyCommandPayload = req.command;
      let detail: Record<string, unknown> = {};
      let depositsAfter: DepositRow[] | undefined;
      let centsAfter: number | undefined;

      switch (cmd.kind) {
        case 'piggy_deposit': {
          const bag = cloneCashBag(cmd.cash);
          if (sumCash(bag) <= 0) throw badRequest('请先选择要存入存钱罐的钱币');
          const nextWallet = subtractCashBags(state.cashWallet, bag);
          if (!nextWallet) throw new AppError('INSUFFICIENT_FUNDS', 400, '随身钱包里没有那么多对应面额的钱币');
          inv.cashWallet = nextWallet;
          inv.piggyBank = addCashBags(state.piggyBank, bag);
          detail = { deposited: sumCash(bag) };
          break;
        }

        case 'piggy_withdraw': {
          const bag = cloneCashBag(cmd.cash);
          if (sumCash(bag) <= 0) throw badRequest('请先选择要从存钱罐取出的钱币');
          const nextPiggy = subtractCashBags(state.piggyBank, bag);
          if (!nextPiggy) throw new AppError('INSUFFICIENT_FUNDS', 400, '存钱罐里没有那么多对应面额的钱币');
          const candidateWallet = addCashBags(state.cashWallet, bag);
          const usage = walletUsage(candidateWallet, state.walletReceipts.length, state.walletTier);
          if (!usage.fits) {
            throw new AppError(
              'WALLET_CAPACITY_EXCEEDED',
              400,
              usage.coins > usage.maxCoins
                ? '硬币袋装不下啦！可以换大钱包或去银行换成纸币。'
                : '纸币夹装不下啦！可以换大钱包或少取几张。',
              { usage },
            );
          }
          inv.cashWallet = candidateWallet;
          inv.piggyBank = nextPiggy;
          detail = { withdrawn: sumCash(bag) };
          break;
        }

        case 'piggy_transfer_receipt': {
          if (!cmd.receiptId || !ID_RE.test(cmd.receiptId)) throw badRequest('存单编号不合法');
          if (cmd.direction === 'to_piggy') {
            if (!state.walletReceipts.includes(cmd.receiptId)) {
              throw new AppError('RECEIPT_NOT_IN_WALLET', 400, '随身钱包里没有这张存单');
            }
            inv.walletReceipts = state.walletReceipts.filter((r) => r !== cmd.receiptId);
            inv.piggyReceipts = [...new Set([...state.piggyReceipts, cmd.receiptId])];
          } else {
            if (!state.piggyReceipts.includes(cmd.receiptId)) {
              throw new AppError('NOT_FOUND', 404, '存钱罐里没有这张存单');
            }
            const usage = walletUsage(state.cashWallet, state.walletReceipts.length + 1, state.walletTier);
            if (!usage.fits) {
              throw new AppError('WALLET_CAPACITY_EXCEEDED', 400, '随身钱包的存单夹装满啦！先放回一张再取吧。', {
                reason: 'RECEIPTS_FULL',
              });
            }
            inv.piggyReceipts = state.piggyReceipts.filter((r) => r !== cmd.receiptId);
            inv.walletReceipts = [...new Set([...state.walletReceipts, cmd.receiptId])];
          }
          detail = { receiptId: cmd.receiptId, direction: cmd.direction };
          break;
        }

        case 'bank_exchange': {
          const ex = executeBankExchange(
            state.cashWallet,
            cmd.give,
            cmd.receive,
            state.walletTier,
            state.walletReceipts.length,
          );
          if (!ex.ok) {
            const code =
              ex.reason === 'INSUFFICIENT_FUNDS'
                ? 'INSUFFICIENT_FUNDS'
                : ex.reason === 'UNEQUAL_VALUE' || ex.reason === 'ZERO_AMOUNT'
                  ? 'COMMAND_REJECTED'
                  : 'WALLET_CAPACITY_EXCEEDED';
            throw new AppError(code, 400, ex.guidanceZh, { reason: ex.reason, guidanceEn: ex.guidanceEn });
          }
          inv.cashWallet = ex.nextWallet;
          detail = { exchangedValue: sumCash(cmd.give) };
          break;
        }

        case 'bank_deposit': {
          const bag = cloneCashBag(cmd.cash);
          const principal = sumCash(bag);
          if (principal <= 0) throw badRequest('存入金额必须大于 0');
          const nextWallet = subtractCashBags(state.cashWallet, bag);
          if (!nextWallet) throw new AppError('INSUFFICIENT_FUNDS', 400, '随身钱包里没有那么多对应面额的钱币');
          const usage = walletUsage(nextWallet, state.walletReceipts.length + 1, state.walletTier);
          if (usage.receipts > usage.maxReceipts) {
            throw new AppError('WALLET_CAPACITY_EXCEEDED', 400, '存单夹装满啦！先回家把旧存单放进存钱罐吧。', {
              reason: 'RECEIPTS_FULL',
              guidanceEn: 'Receipt slot is full! Put a savings receipt into your piggy bank at home.',
            });
          }
          const depositId = `dep_${randomUUID().slice(0, 12)}`;
          const receiptId = `rcpt_${randomUUID().slice(0, 12)}`;
          this.db.raw
            .prepare(
              `INSERT INTO bank_deposits (id, user_id, character_id, receipt_id, principal, opened_at, last_accrued_at, status, redeemed_at, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?)`,
            )
            .run(depositId, session.userId, characterId, receiptId, principal, nowMs, nowMs, nowIso);
          inv.cashWallet = nextWallet;
          inv.walletReceipts = [...state.walletReceipts, receiptId];
          depositsAfter = this.readDeposits(session.userId, characterId);
          detail = { depositId, receiptId, principal };
          break;
        }

        case 'bank_withdraw_deposit': {
          if (!cmd.receiptId || !ID_RE.test(cmd.receiptId)) throw badRequest('存单编号不合法');
          if (!state.walletReceipts.includes(cmd.receiptId)) {
            const inPiggy = state.piggyReceipts.includes(cmd.receiptId);
            throw new AppError(
              'RECEIPT_NOT_IN_WALLET',
              400,
              inPiggy
                ? '这张存单还在家里的存钱罐里哦，先回家拿进随身钱包再来取款吧！'
                : '随身钱包里没有这张有效存单，无法办理赎回。',
              { inPiggy },
            );
          }
          const acc = this.accrueAllInTx(session.userId, characterId, nowMs, nowIso);
          const dep = acc.deposits.find((d) => d.receipt_id === cmd.receiptId && d.status === 'active');
          if (!dep) throw new AppError('NOT_FOUND', 404, '找不到对应的有效银行存单');

          const split = splitInterestCents(acc.totalCents);
          const totalPayout = dep.principal + split.wholeCoins;
          const usage = walletUsage(state.cashWallet, Math.max(0, state.walletReceipts.length - 1), state.walletTier);
          const payout = computeCapacityAwarePayout(totalPayout, usage.remBills, usage.remCoins, {
            preferHighBills: true,
          });
          if (!payout.ok) {
            throw new AppError('WALLET_CAPACITY_EXCEEDED', 400, payout.guidanceZh, {
              reason: payout.reason,
              guidanceEn: payout.guidanceEn,
              requiredAmount: totalPayout,
            });
          }

          this.db.raw
            .prepare(`UPDATE bank_deposits SET status = 'redeemed', redeemed_at = ? WHERE id = ?`)
            .run(nowMs, dep.id);
          this.writeFractionalCents(session.userId, characterId, split.remainingCents, nowIso);

          inv.cashWallet = addCashBags(state.cashWallet, payout.bag);
          inv.walletReceipts = state.walletReceipts.filter((r) => r !== cmd.receiptId);
          depositsAfter = this.readDeposits(session.userId, characterId);
          centsAfter = split.remainingCents;
          detail = {
            depositId: dep.id,
            receiptId: dep.receipt_id,
            principal: dep.principal,
            interestPaid: split.wholeCoins,
            remainingCents: split.remainingCents,
            payoutBag: payout.bag,
          };
          break;
        }

        case 'bank_claim_interest': {
          const acc = this.accrueAllInTx(session.userId, characterId, nowMs, nowIso);
          const split = splitInterestCents(acc.totalCents);
          if (split.wholeCoins <= 0) {
            throw new AppError('COMMAND_REJECTED', 400, '当前累计利息还不足 1 个星光币，明天再来领吧！', {
              fractionalInterestCents: acc.totalCents,
            });
          }
          const usage = walletUsage(state.cashWallet, state.walletReceipts.length, state.walletTier);
          const payout = computeCapacityAwarePayout(split.wholeCoins, usage.remBills, usage.remCoins, {
            preferHighBills: split.wholeCoins >= 10,
          });
          if (!payout.ok) {
            throw new AppError('WALLET_CAPACITY_EXCEEDED', 400, payout.guidanceZh, {
              reason: payout.reason,
              guidanceEn: payout.guidanceEn,
            });
          }
          this.writeFractionalCents(session.userId, characterId, split.remainingCents, nowIso);
          inv.cashWallet = addCashBags(state.cashWallet, payout.bag);
          depositsAfter = acc.deposits;
          centsAfter = split.remainingCents;
          detail = {
            interestPaid: split.wholeCoins,
            remainingCents: split.remainingCents,
            payoutBag: payout.bag,
          };
          break;
        }

        case 'equip_wallet': {
          if (!(cmd.tier in WALLET_TIERS)) throw badRequest('钱包型号不存在');
          if (!state.ownedWallets.includes(cmd.tier)) {
            throw new AppError('COMMAND_REJECTED', 400, '你还没有拥有这款钱包哦');
          }
          const check = canEquipWalletTier(state.cashWallet, state.walletReceipts.length, cmd.tier);
          if (!check.ok) {
            throw new AppError('WALLET_CAPACITY_EXCEEDED', 400, check.guidanceZh, {
              reason: check.reason,
              guidanceEn: check.guidanceEn,
            });
          }
          inv.walletTier = cmd.tier;
          detail = { tier: cmd.tier };
          break;
        }

        case 'buy_wallet': {
          if (!(cmd.tier in WALLET_TIERS)) throw badRequest('钱包型号不存在');
          if (state.ownedWallets.includes(cmd.tier)) {
            throw new AppError('COMMAND_REJECTED', 400, '已经拥有这款钱包啦');
          }
          const price = WALLET_TIERS[cmd.tier].price;
          const payRes = cmd.paid
            ? payCashFromWallet(state.cashWallet, price, cmd.paid, cmd.tier, state.walletReceipts.length)
            : debitAmountFromWallet(state.cashWallet, price, cmd.tier, state.walletReceipts.length);
          if (!payRes.ok) {
            throw new AppError(
              payRes.reason === 'INSUFFICIENT_FUNDS' || payRes.reason === 'INVALID_PAID'
                ? 'INSUFFICIENT_FUNDS'
                : 'WALLET_CAPACITY_EXCEEDED',
              400,
              payRes.guidanceZh,
              { reason: payRes.reason, guidanceEn: payRes.guidanceEn },
            );
          }
          inv.cashWallet = payRes.nextWallet;
          inv.ownedWallets = [...new Set<WalletTierId>([...state.ownedWallets, cmd.tier])];
          inv.walletTier = cmd.tier;
          detail = { tier: cmd.tier, price, changeAmount: payRes.changeAmount };
          break;
        }

        case 'checkout_purchase': {
          if (!cmd.orderId || !ID_RE.test(cmd.orderId)) throw badRequest('订单号不合法');
          if (!Array.isArray(cmd.goods) || cmd.goods.length === 0 || cmd.goods.length > 40) {
            throw badRequest('商品清单为空或过长');
          }
          const allowedKinds = CHECKOUT_SCENE_ALLOWED_KINDS[cmd.scene];
          if (!allowedKinds) throw badRequest('未知的结账场景');
          const orderEventId = `checkout:${cmd.orderId}`;
          const dupOrder = this.db.raw
            .prepare('SELECT 1 FROM economy_claimed_events WHERE user_id = ? AND character_id = ? AND event_id = ?')
            .get(session.userId, characterId, orderEventId);
          if (dupOrder) {
            throw new AppError('COMMAND_REJECTED', 409, '这笔订单已经结过账啦');
          }

          let subtotal = 0;
          const seenTheme = new Set<string>(inv.ownedThemes);
          const seenItem = new Set<string>(inv.ownedItems);
          const materialTotals = new Map<string, number>();
          const normalizedGoods: CheckoutGoodLine[] = [];
          const hasPortable = cmd.goods.some((g) => isPortableStackKind(g.kind));

          for (const g of cmd.goods) {
            if (!g || typeof g !== 'object' || typeof g.id !== 'string' || !g.id) throw badRequest('商品条目不合法');
            const qty = Math.floor(g.qty);
            if (!Number.isInteger(qty) || qty <= 0 || qty > 20) throw badRequest('商品数量不合法');
            if (!allowedKinds.has(g.kind)) {
              throw new AppError('COMMAND_REJECTED', 400, `${cmd.scene} 不出售这种商品（${String(g.kind)}）`, {
                reason: 'SCENE_KIND_NOT_ALLOWED',
                scene: cmd.scene,
                kind: g.kind,
              });
            }
            if (g.kind === 'pantry') {
              const skuDef = resolveSupermarketSku(g.id);
              const p = skuDef ? this.catalog.pantry.get(skuDef.id) : undefined;
              if (!skuDef || p === undefined) throw badRequest(`未知食材 ${g.id}`);
              subtotal += p * qty;
              normalizedGoods.push({ kind: 'pantry', id: skuDef.id, qty });
            } else if (g.kind === 'treat') {
              const p = this.catalog.treats.get(g.id);
              if (p === undefined) throw badRequest(`未知甜点 ${g.id}`);
              subtotal += p * qty;
              normalizedGoods.push({ kind: 'treat', id: g.id, qty });
            } else if (g.kind === 'service') {
              const p = this.catalog.hairServices.get(g.id);
              if (p === undefined) throw badRequest(`未知理发服务 ${g.id}`);
              subtotal += p * qty;
              normalizedGoods.push({ kind: 'service', id: g.id, qty });
            } else if (g.kind === 'bag') {
              const p = this.catalog.bags.get(g.id);
              if (p === undefined) throw badRequest(`未知包具 ${g.id}`);
              subtotal += p * qty;
              normalizedGoods.push({ kind: 'bag', id: g.id, qty });
            } else if (g.kind === 'material') {
              // 70 号 §6：缝纫材料只在时尚馆与超市按共享目录 + 当前 GM 合法单价结算；客户端不能给价
              if (cmd.scene !== 'boutique' && cmd.scene !== 'supermarket') throw badRequest('这里不出售缝纫材料');
              if (!Number.isInteger(g.qty) || qty > 10) throw badRequest('材料数量不合法');
              const material = resolveFashionMaterial(g.id);
              if (!material) throw badRequest(`未知材料 ${g.id}`);
              const accumulated = (materialTotals.get(material.id) ?? 0) + qty;
              if (accumulated > 10) throw badRequest('每种材料一次最多购买 10 件');
              materialTotals.set(material.id, accumulated);
              const unitPrice = materialUnitPrice(material.id, timing.settings.fashion.materialPrices);
              if (unitPrice === undefined) throw badRequest(`材料价格不可用 ${g.id}`);
              subtotal += unitPrice * qty;
              const existing = normalizedGoods.find((line) => line.kind === 'material' && line.id === material.id);
              if (existing) {
                normalizedGoods[normalizedGoods.indexOf(existing)] = { kind: 'material', id: material.id, qty: accumulated };
              } else {
                normalizedGoods.push({ kind: 'material', id: material.id, qty });
              }
            } else if (g.kind === 'item') {
              const p = this.catalog.items.get(g.id);
              if (p === undefined) throw badRequest(`未知服饰 ${g.id}`);
              const grant = this.catalog.itemGrants.get(g.id);
              // 空槽、只能由服务解锁的（发型 / 发色）、NPC 专属的不卖：它们不能靠一单 0 元结账进了玩家的衣柜
              if (!isPlayerGrantable(grant ?? { price: p })) {
                throw new AppError('COMMAND_REJECTED', 400, `${g.id} 不能购买`);
              }
              // 70 号 §2：发型 / 发色只在美容院按同目录价出售；时尚馆不出售任何发型或发色
              const slot = grant?.slot;
              if (cmd.scene === 'hair_salon' && slot !== 'hairStyle' && slot !== 'hairColor') {
                throw new AppError('COMMAND_REJECTED', 400, `${g.id} 不在美容院出售`, {
                  reason: 'SCENE_CATEGORY', scene: cmd.scene, slot: slot ?? null,
                });
              }
              if (cmd.scene === 'boutique' && (slot === 'hairStyle' || slot === 'hairColor')) {
                throw new AppError('COMMAND_REJECTED', 400, `${g.id} 请到星光美容院购买`, {
                  reason: 'SCENE_CATEGORY', scene: cmd.scene, slot,
                });
              }
              if (seenItem.has(g.id)) throw new AppError('COMMAND_REJECTED', 400, `已经拥有 ${g.id} 啦`);
              seenItem.add(g.id);
              subtotal += p;
              normalizedGoods.push({ kind: 'item', id: g.id, qty: 1 });
            } else if (g.kind === 'theme') {
              const p = this.catalog.themes.get(g.id);
              if (p === undefined) throw badRequest(`未知主题 ${g.id}`);
              if (seenTheme.has(g.id)) throw new AppError('COMMAND_REJECTED', 400, `已经拥有主题 ${g.id} 啦`);
              seenTheme.add(g.id);
              subtotal += p;
              normalizedGoods.push({ kind: 'theme', id: g.id, qty: 1 });
            } else if (g.kind === 'furniture') {
              const p = this.catalog.furniture.get(g.id);
              if (p === undefined) throw badRequest(`未知家具 ${g.id}`);
              subtotal += p * qty;
              normalizedGoods.push({ kind: 'furniture', id: g.id, qty });
            } else {
              throw badRequest('未知商品种类');
            }
          }

          // 购物袋附加费用（透明计入报价，在扣款前核算）
          const buyShoppingBags = Math.max(0, Math.min(2, Math.floor(cmd.packing?.buyShoppingBags ?? 0)));
          if (buyShoppingBags > 0) {
            const bagPrice = this.catalog.bags.get('carry.shopping_bag') ?? 1;
            subtotal += bagPrice * buyShoppingBags;
          }

          // 扣款前预检衣柜容量：已拥有 + 这一单新买的服饰不能超过 MAX_OWNED_ITEMS，超上限直接拒绝绝不扣钱
          const newItemCount = normalizedGoods.filter((g) => g.kind === 'item').length;
          if (inv.ownedItems.length + newItemCount > MAX_OWNED_ITEMS) {
            throw new AppError('COMMAND_REJECTED', 400, '衣柜已经装满啦，先整理一下吧！', {
              reason: 'OWNED_ITEMS_FULL',
              maxOwnedItems: MAX_OWNED_ITEMS,
              currentOwnedItems: inv.ownedItems.length,
              adding: newItemCount,
            });
          }

          // 扣款前预检包具总数上限（含 kind:'bag'、可穿戴包皮肤与加购购物袋），超上限直接拒绝绝不扣款
          const newBagsNeeded = countNewBagsForGoods(state.physical, normalizedGoods, buyShoppingBags);
          if (state.physical.bags.length + newBagsNeeded > MAX_BAGS) {
            throw new AppError('BAG_FULL', 400, '你已经拥有太多包啦，先整理一下吧！', {
              maxBags: MAX_BAGS,
              currentBags: state.physical.bags.length,
              adding: newBagsNeeded,
            });
          }

          // 便携商品必须有合法装包或领取台分配方案（扣款前全量预检，严禁扣钱后截断吞货）
          let effectivePacking = cmd.packing;
          if (hasPortable && !effectivePacking) {
            // 兼容旧调用方未显式传 packing：优先尝试装入已装备包，否则落到对应门店领取台，绝不静默直塞冰箱
            const autoPlan = buildCheckoutPackingPlan(state.physical, normalizedGoods, {
              mapId: cmd.scene,
              allowNewShoppingBags: 0,
            });
            effectivePacking = autoPlan.fits
              ? { buyShoppingBags: 0, allocations: [...autoPlan.allocations] }
              : {
                  buyShoppingBags: 0,
                  allocations: normalizedGoods
                    .filter((g) => isPortableStackKind(g.kind))
                    .map((g) => ({
                      itemKind: g.kind as 'pantry' | 'treat' | 'material',
                      sku: g.id,
                      qty: g.qty,
                      target: { kind: 'pickup_counter' as const, mapId: cmd.scene },
                    })),
                };
          }

          // 先试演装包（失败时 100% 不扣钱）
          let nextPhysical = state.physical;
          let packingMeta: { createdBagIds: string[]; deliveredToPickup: boolean } = {
            createdBagIds: [],
            deliveredToPickup: false,
          };
          if (effectivePacking || hasPortable || normalizedGoods.some((g) => g.kind === 'furniture' || g.kind === 'theme' || g.kind === 'item')) {
            const packRes = applyCheckoutPackingToState(
              state.physical,
              characterId,
              cmd.orderId,
              normalizedGoods,
              effectivePacking ?? { buyShoppingBags: 0, allocations: [] },
              () => `stk_${randomUUID().slice(0, 10)}`,
              nowMs,
            );
            if (!packRes.ok) {
              throw new AppError(packRes.code === 'BAG_FULL' ? 'BAG_FULL' : 'COMMAND_REJECTED', 400, packRes.messageZh, {
                code: packRes.code,
                guidanceEn: packRes.messageEn,
              });
            }
            nextPhysical = packRes.next;
            if (packRes.data) packingMeta = packRes.data;
          }

          // 美发店 Lv.3 满 20 减 5（服务端严格校验上限，不信任任意折扣）
          const maxDiscount = cmd.scene === 'hair_salon' && subtotal >= 20 ? 5 : 0;
          const cleanDiscount = Math.max(0, Math.min(maxDiscount, Math.floor(cmd.discount ?? 0)));
          const total = Math.max(0, subtotal - cleanDiscount);

          const payRes = payCashFromWallet(
            state.cashWallet,
            total,
            cmd.paid,
            state.walletTier,
            state.walletReceipts.length,
          );
          if (!payRes.ok) {
            throw new AppError(
              payRes.reason === 'INSUFFICIENT_FUNDS' || payRes.reason === 'INVALID_PAID'
                ? 'INSUFFICIENT_FUNDS'
                : 'WALLET_CAPACITY_EXCEEDED',
              400,
              payRes.guidanceZh,
              { reason: payRes.reason, guidanceEn: payRes.guidanceEn },
            );
          }

          // 原子写入：扣款找零 + 实体包/领取台交付 + 大件/主题/服饰/包具所有权 + 订单防重
          inv.cashWallet = payRes.nextWallet;
          const ownedItems = [...inv.ownedItems];
          const ownedThemes = [...inv.ownedThemes];
          const furniture = [...inv.furniture];

          for (const g of normalizedGoods) {
            if (g.kind === 'item' && !ownedItems.includes(g.id)) {
              ownedItems.push(g.id);
              const skin = WEARABLE_BAG_SKIN_MAP[g.id];
              if (skin && !nextPhysical.bags.some((b) => b.skinId === g.id)) {
                if (nextPhysical.bags.length >= MAX_BAGS) {
                  throw new AppError('BAG_FULL', 400, '你已经拥有太多包啦，先整理一下吧！');
                }
                nextPhysical.bags.push({
                  instanceId: `bag_skin_${g.id}`,
                  defId: skin.defId,
                  skinId: g.id,
                  ownerId: characterId,
                  location: { kind: 'home_storage', containerId: 'wardrobe' },
                });
              }
            } else if (g.kind === 'theme' && !ownedThemes.includes(g.id)) ownedThemes.push(g.id);
            else if (g.kind === 'furniture') {
              for (let i = 0; i < g.qty; i++) {
                furniture.push({ instanceId: `f_${randomUUID().slice(0, 10)}`, furnitureId: g.id });
              }
            } else if (g.kind === 'bag' && BAG_DEF_MAP.has(g.id as BagDefId)) {
              for (let i = 0; i < g.qty; i++) {
                if (nextPhysical.bags.length >= MAX_BAGS) {
                  throw new AppError('BAG_FULL', 400, '你已经拥有太多包啦，先整理一下吧！');
                }
                nextPhysical.bags.push({
                  instanceId: `bag_${randomUUID().slice(0, 10)}`,
                  defId: g.id as BagDefId,
                  ownerId: characterId,
                  location: { kind: 'home_storage', containerId: 'wardrobe' },
                });
              }
            }
          }
          inv.physical = nextPhysical;
          inv.pantry = deriveHomePantryProjection(nextPhysical);
          inv.treats = deriveHomeTreatsProjection(nextPhysical);
          inv.ownedItems = ownedItems;
          inv.ownedThemes = ownedThemes;
          inv.furniture = furniture;

          this.db.raw
            .prepare(
              `INSERT INTO economy_claimed_events (user_id, character_id, event_id, command_id, amount, created_at)
               VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run(session.userId, characterId, orderEventId, req.commandId, total, nowIso);

          detail = {
            orderId: cmd.orderId,
            total,
            changeAmount: payRes.changeAmount,
            changeBag: payRes.change,
            createdBagIds: packingMeta.createdBagIds,
            deliveredToPickup: packingMeta.deliveredToPickup,
            domainEvent: {
              eventId: `ev:${req.commandId}:purchase`,
              type: 'ItemPurchased',
              orderId: cmd.orderId,
              scene: cmd.scene,
              total,
            },
          };
          break;
        }

        case 'inventory_transfer': {
          if (!isValidContainerEndpoint(cmd.source) || !isValidContainerEndpoint(cmd.target)) {
            throw badRequest('不支持的转移容器（厨房托盘只能经厨房命令操作）');
          }
          const res = commitContainerTransferPlan(
            state.physical,
            {
              source: cmd.source,
              target: cmd.target,
              expectedRevision: cmd.expectedRevision,
              items: cmd.items,
            },
            () => `stk_${randomUUID().slice(0, 10)}`,
          );
          if (!res.ok) {
            const code =
              res.code === 'PLAN_STALE'
                ? 'PLAN_STALE'
                : res.code === 'CONTAINER_FULL'
                  ? 'BAG_FULL'
                  : 'ITEM_ACTION_BLOCKED';
            throw new AppError(code, res.code === 'PLAN_STALE' ? 409 : 400, res.messageZh, {
              code: res.code,
              guidanceEn: res.messageEn,
            });
          }
          inv.physical = res.next;
          inv.pantry = deriveHomePantryProjection(res.next);
          inv.treats = deriveHomeTreatsProjection(res.next);
          detail = {
            movedCount: res.data?.movedCount ?? 0,
            movedUnits: res.data?.movedUnits ?? 0,
            physicalRevision: res.next.revision,
            domainEvent: {
              eventId: `ev:${req.commandId}:transfer`,
              type: 'ItemTransferred',
              movedCount: res.data?.movedCount ?? 0,
              source: cmd.source,
              target: cmd.target,
            },
          };
          break;
        }

        case 'equip_bag': {
          const res = equipBagInState(
            state.physical,
            cmd.bagId,
            cmd.slot,
            cmd.allowedSourceLocations ? { allowedSourceLocations: cmd.allowedSourceLocations } : undefined,
          );
          if (!res.ok) {
            throw new AppError('ITEM_ACTION_BLOCKED', 400, res.messageZh, {
              code: res.code,
              guidanceEn: res.messageEn,
            });
          }
          inv.physical = res.next;
          detail = {
            bagId: cmd.bagId,
            slot: res.data?.slot,
            physicalRevision: res.next.revision,
            domainEvent: {
              eventId: `ev:${req.commandId}:equip`,
              type: 'ItemEquipped',
              bagId: cmd.bagId,
              slot: res.data?.slot,
            },
          };
          break;
        }

        case 'move_bag': {
          const res = moveBagInState(state.physical, cmd.bagId, cmd.location, nowMs);
          if (!res.ok) {
            throw new AppError('ITEM_ACTION_BLOCKED', 400, res.messageZh, {
              code: res.code,
              guidanceEn: res.messageEn,
            });
          }
          inv.physical = res.next;
          detail = {
            bagId: cmd.bagId,
            location: cmd.location,
            physicalRevision: res.next.revision,
          };
          break;
        }

        case 'umbrella': {
          const res = changeUmbrella(state.physical,cmd.slot,cmd.action);
          if (!res.ok) throw new AppError('ITEM_ACTION_BLOCKED',400,res.messageZh,{code:res.code,guidanceEn:res.messageEn});
          inv.physical=res.next;
          detail={itemId:'umbrella_basic',slot:cmd.slot,action:cmd.action,physicalRevision:res.next.revision};
          break;
        }

        case 'equip_handheld': {
          const itemPrice = this.catalog.items.get(cmd.itemId);
          // 价格 0 还得是公开的免费款才能不拥有就装备：只在创建时可选的、NPC 专属的不因为价格 0 白给
          const isFree =
            itemPrice !== undefined && isFreeToUse(this.catalog.itemGrants.get(cmd.itemId) ?? { price: itemPrice });
          const res = equipHandheldInState(state.physical, cmd.itemId, cmd.slot, {
            ownedItems: inv.ownedItems,
            allowUnowned: isFree,
          });
          if (!res.ok) {
            throw new AppError('ITEM_ACTION_BLOCKED', 400, res.messageZh, {
              code: res.code,
              guidanceEn: res.messageEn,
            });
          }
          inv.physical = res.next;
          detail = {
            itemId: cmd.itemId,
            slot: res.data?.slot,
            physicalRevision: res.next.revision,
          };
          break;
        }

        case 'unequip_handheld': {
          const res = unequipHandheldInState(state.physical, cmd.slot, cmd.itemId);
          if (!res.ok) {
            throw new AppError('ITEM_ACTION_BLOCKED', 400, res.messageZh, {
              code: res.code,
              guidanceEn: res.messageEn,
            });
          }
          inv.physical = res.next;
          detail = {
            itemId: res.data?.itemId,
            slot: cmd.slot,
            physicalRevision: res.next.revision,
          };
          break;
        }

        case 'swap_hand_slot': {
          const res = swapHandItemInState(state.physical, cmd.fromSlot);
          if (!res.ok) {
            throw new AppError('ITEM_ACTION_BLOCKED', 400, res.messageZh, {
              code: res.code,
              guidanceEn: res.messageEn,
            });
          }
          inv.physical = res.next;
          detail = {
            fromSlot: cmd.fromSlot,
            toSlot: res.data?.toSlot,
            physicalRevision: res.next.revision,
          };
          break;
        }

        case 'buy_bag': {
          const def = BAG_DEF_MAP.get(cmd.defId as BagDefId);
          if (!def) throw badRequest('未知包具类型');
          if (state.physical.bags.length >= MAX_BAGS) {
            throw new AppError('BAG_FULL', 400, '你的包架已经放满啦！');
          }
          const payRes = cmd.paid
            ? payCashFromWallet(state.cashWallet, def.price, cmd.paid, state.walletTier, state.walletReceipts.length)
            : debitAmountFromWallet(state.cashWallet, def.price, state.walletTier, state.walletReceipts.length);
          if (!payRes.ok) {
            throw new AppError(
              payRes.reason === 'INSUFFICIENT_FUNDS' || payRes.reason === 'INVALID_PAID'
                ? 'INSUFFICIENT_FUNDS'
                : 'WALLET_CAPACITY_EXCEEDED',
              400,
              payRes.guidanceZh,
              { reason: payRes.reason, guidanceEn: payRes.guidanceEn },
            );
          }
          const bagId = `bag_${randomUUID().slice(0, 10)}`;
          state.physical.bags.push({
            instanceId: bagId,
            defId: def.id,
            ...(cmd.skinId ? { skinId: cmd.skinId } : {}),
            ownerId: characterId,
            location: { kind: 'home_storage', containerId: 'wardrobe' },
          });
          state.physical.revision += 1;
          inv.cashWallet = payRes.nextWallet;
          inv.physical = state.physical;
          detail = { bagId, defId: def.id, price: def.price, changeAmount: payRes.changeAmount };
          break;
        }

        case 'kitchen_access': {
          if (cmd.op === 'enter') {
            const issued = this.kitchenAccess.issue({
              userId: session.userId,
              characterId,
              sessionTokenHash: session.tokenHash,
              generation: session.generation,
              playSessionId: headers.playSessionId,
              writerEpoch: headers.writerEpoch,
              dataEpoch: headers.dataEpoch,
              mapId: cmd.mapId,
              nowMs,
            });
            if (!issued.ok) {
              throw new AppError('TEMPORARY_UNAVAILABLE', 503, '进入厨房的访问签到太多了，请稍后再试', {
                code: issued.code,
              });
            }
            detail = {
              op: 'enter',
              mapId: cmd.mapId,
              accessId: issued.record.accessId,
              issuedAt: issued.record.issuedAtMs,
              expiresAt: issued.record.expiresAtMs,
            };
          } else {
            const released = this.kitchenAccess.release({
              accessId: cmd.accessId,
              userId: session.userId,
              characterId,
              sessionTokenHash: session.tokenHash,
              generation: session.generation,
              playSessionId: headers.playSessionId,
              writerEpoch: headers.writerEpoch,
              dataEpoch: headers.dataEpoch,
              mapId: cmd.mapId,
              nowMs,
            });
            detail = { op: 'leave', mapId: cmd.mapId, released };
          }
          break;
        }

        // 66 号 §6.3：所有厨房库存命令统一经共享纯函数 applyKitchenCommand 校验并产生新状态；
        // 这里只负责访问票据、保存、投影、事件与事务原子性（失败抛错即整笔回滚，绝不部分写入）
        case 'kitchen_take':
        case 'kitchen_move':
        case 'kitchen_return':
        case 'cook_recipe':
        case 'kitchen_deliver':
        case 'kitchen_gift':
        case 'bakery_personal_finish':
        case 'kitchen_visit': {
          // 66 号：town 票据只授权“无 visitId 的随身手交”——拒绝托盘 / 家中容器 / 地面 / 领取台 / 未装备包
          if (cmd.kind === 'kitchen_gift' && kitchenAccessMap === 'town') {
            if (cmd.visitId !== undefined || !isTownCarriedGiftStack(state.physical, characterId, cmd.stackId)) {
              const code = cmd.visitId !== undefined ? 'WRONG_PLACE' : 'WRONG_SOURCE';
              const text = kitchenErrorText(code);
              throw new AppError('ITEM_ACTION_BLOCKED', 400, text.zh, {
                code,
                guidanceEn: text.en,
                messageEn: text.en,
                messageZh: text.zh,
              });
            }
          }
          const petSpecies =
            profile.pet && typeof profile.pet.kind === 'string' && profile.pet.kind ? profile.pet.kind : undefined;
          const applied = applyKitchenCommand(state.physical, cmd, {
            characterId,
            commandId: req.commandId,
            now: nowMs,
            newId: `stk_${randomUUID().slice(0, 10)}`,
            ...(petSpecies ? { petSpecies } : {}),
          });
          if (applied.ok) {
            inv.physical = applied.state;
            inv.pantry = deriveHomePantryProjection(applied.state);
            inv.treats = deriveHomeTreatsProjection(applied.state);
            detail = isPlainObject(applied.detail) ? { ...applied.detail } : {};
            // 回执事件以共享内核返回为准；旧事件消费者需要的 domainEvent 缺失时按 commandId 稳定补一份（重放不改）
            if (cmd.kind === 'cook_recipe' && !isPlainObject(detail.domainEvent)) {
              const dishKey =
                typeof detail.dishKey === 'string'
                  ? detail.dishKey
                  : cmd.dishId.startsWith('home:')
                    ? cmd.dishId
                    : `home:${cmd.dishId}`;
              detail.domainEvent = {
                eventId: `ev:${req.commandId}:cook`,
                type: 'RecipeCompleted',
                recipeKey: dishKey,
                firstTime: detail.firstTime === true,
              };
            } else if (cmd.kind === 'kitchen_gift' && !isPlainObject(detail.domainEvent)) {
              detail.domainEvent = {
                eventId: `ev:${req.commandId}:gift`,
                type: 'ItemGifted',
                stackId: cmd.stackId,
                npcId: cmd.npcId,
              };
            }
            break;
          }
          if (applied.code === 'INVALID_COMMAND') {
            throw badRequest('厨房命令字段不合法');
          }
          const text = kitchenErrorText(applied.code);
          if (applied.code === 'KITCHEN_STALE') {
            throw new AppError('KITCHEN_STALE', 409, text.zh, {
              code: applied.code,
              guidanceEn: text.en,
              messageEn: text.en,
              messageZh: text.zh,
            });
          }
          throw new AppError('ITEM_ACTION_BLOCKED', 400, text.zh, {
            code: applied.code,
            guidanceEn: text.en,
            messageEn: text.en,
            messageZh: text.zh,
          });
        }

        // 66 号 §6.3：收紧后的旧 consume_item（保留不带 accessId 的兼容载荷）
        // - 真实位置：手 / 已装备包 / 家中当前可达实际容器；托盘、领取台、地面、异地图统统拒绝（由 consumeItemInState 判定）；
        // - 喂宠种类：服务端读角色宠物种类与目录白名单（宠物餐 petSpecies / 商店可喂 petEdible），并同事务结算原亲密变化；
        // - 宠物餐不得由人吃掉。
        case 'consume_item': {
          const stack = state.physical.stacks.find((s) => s.stackId === cmd.stackId);
          if (!stack) {
            throw new AppError('ITEM_ACTION_BLOCKED', 400, '找不到这份食物啦。', {
              code: 'NOT_FOUND',
              guidanceEn: 'Food not found.',
            });
          }
          const petSpecies =
            profile.pet && typeof profile.pet.kind === 'string' && profile.pet.kind ? profile.pet.kind : undefined;
          if (cmd.feedPet === true) {
            let allowed = false;
            if (stack.itemKind === 'treat') {
              const dish = HOME_DISH_MAP.get(stack.sku);
              allowed = Boolean(dish?.petSpecies?.includes(petSpecies as 'cat' | 'rabbit' | 'dog' | 'duck'));
            } else if (stack.itemKind === 'pantry') {
              const def = resolveSupermarketSku(stack.sku);
              allowed = Boolean(def?.petEdible);
            }
            if (!allowed) {
              throw new AppError('ITEM_ACTION_BLOCKED', 400, '这份食物不能喂给现在的宠物哦。', {
                code: 'WRONG_SOURCE',
                guidanceEn: 'That food is not for this pet.',
              });
            }
          } else if (stack.itemKind === 'treat' && HOME_DISH_MAP.get(stack.sku)?.category === 'pet') {
            throw new AppError('ITEM_ACTION_BLOCKED', 400, '这是专门给宠物准备的美味哦。', {
              code: 'NOT_EDIBLE',
              guidanceEn: 'That treat is for your pet.',
            });
          }
          const res = consumeItemInState(state.physical, {
            stackId: cmd.stackId,
            currentMapId: cmd.currentMapId,
            feedPet: cmd.feedPet === true,
          });
          if (!res.ok) {
            throw new AppError('ITEM_ACTION_BLOCKED', 400, res.messageZh, {
              code: res.code,
              guidanceEn: res.messageEn,
            });
          }
          inv.physical = res.next;
          inv.pantry = deriveHomePantryProjection(res.next);
          inv.treats = deriveHomeTreatsProjection(res.next);
          const remainingStack = res.next.stacks.find((s) => s.stackId === cmd.stackId);
          detail = {
            stackId: cmd.stackId,
            sku: res.data?.sku,
            itemKind: res.data?.itemKind,
            isDrink: res.data?.isDrink ?? false,
            consumed: 1,
            remaining: remainingStack ? remainingStack.quantity : 0,
            feedPet: cmd.feedPet === true,
            domainEvent: {
              eventId: `ev:${req.commandId}:consume`,
              type: 'ItemConsumed',
              sku: res.data?.sku,
              mapId: cmd.currentMapId,
              feedPet: cmd.feedPet === true,
            },
          };
          if (cmd.feedPet === true && profile.pet && typeof profile.pet === 'object') {
            const currentAffinity = Number(profile.pet.affinity);
            profile.pet.affinity = Math.min(
              999,
              (Number.isFinite(currentAffinity) ? Math.max(0, Math.floor(currentAffinity)) : 0) + 2,
            );
            profile.pet.mood = 100;
          }
          break;
        }

        case 'issue_market_work_task': {
          if (!cmd.shiftId || !ID_RE.test(cmd.shiftId)) throw badRequest('班次编号不合法');
          if (!['shopping_assistant', 'stock_clerk', 'cashier'].includes(cmd.jobKind)) {
            throw badRequest('未知超市工种');
          }
          const tier = cmd.difficultyTier === 3 ? 3 : cmd.difficultyTier === 2 ? 2 : 1;
          if (!Array.isArray(cmd.targets) || cmd.targets.length === 0 || cmd.targets.length > 6) {
            throw badRequest('工作目标清单不合法');
          }
          const cleanTargets: Array<{ sku: string; qty: number }> = [];
          for (const t of cmd.targets) {
            const skuDef = resolveSupermarketSku(t.sku);
            const qty = Math.trunc(Number(t.qty) || 0);
            if (!skuDef || qty < 1 || qty > 12) throw badRequest('工作目标商品不合法');
            cleanTargets.push({ sku: skuDef.id, qty });
          }
          const rewardByTier: Record<1 | 2 | 3, number> = { 1: 8, 2: 12, 3: 16 };
          const rewardAmount = rewardByTier[tier];
          const taskId = `mwt_${randomUUID().slice(0, 12)}`;
          const expiresAt = new Date(nowMs + 2 * 3600_000).toISOString();
          this.db.raw
            .prepare(
              `INSERT INTO market_work_tasks
               (task_id, user_id, character_id, shift_id, job_kind, difficulty_tier, targets_json, reward_amount, status, created_at, completed_at, expires_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, NULL, ?)`,
            )
            .run(taskId, session.userId, characterId, cmd.shiftId, cmd.jobKind, tier, JSON.stringify(cleanTargets), rewardAmount, nowIso, expiresAt);
          detail = { taskId, jobKind: cmd.jobKind, difficultyTier: tier, rewardAmount, targets: cleanTargets };
          break;
        }

        case 'complete_market_work': {
          if (!cmd.taskId || !ID_RE.test(cmd.taskId)) throw badRequest('工作任务编号不合法');
          const taskRow = this.db.raw
            .prepare(
              `SELECT task_id, job_kind, difficulty_tier, targets_json, reward_amount, status, expires_at
               FROM market_work_tasks WHERE task_id = ? AND user_id = ? AND character_id = ?`,
            )
            .get(cmd.taskId, session.userId, characterId) as
            | {
                task_id: string;
                job_kind: string;
                difficulty_tier: number;
                targets_json: string;
                reward_amount: number;
                status: string;
                expires_at: string;
              }
            | undefined;
          if (!taskRow) throw new AppError('NOT_FOUND', 404, '找不到对应的超市工作凭据');
          if (taskRow.status !== 'active') {
            throw new AppError('COMMAND_REJECTED', 409, '这项工作已经结算过啦');
          }
          if (taskRow.job_kind !== cmd.jobKind) {
            throw new AppError('COMMAND_REJECTED', 400, '工种与凭据不一致');
          }
          const expectedTargets = JSON.parse(taskRow.targets_json) as Array<{ sku: string; qty: number }>;
          const doneMap = new Map<string, number>();
          for (const t of cmd.completedTargets ?? []) {
            const sku = resolveSupermarketSku(t.sku)?.id ?? t.sku;
            doneMap.set(sku, (doneMap.get(sku) ?? 0) + Math.max(0, Math.floor(t.qty)));
          }
          for (const exp of expectedTargets) {
            if ((doneMap.get(exp.sku) ?? 0) < exp.qty) {
              throw new AppError('COMMAND_REJECTED', 400, '工作清单还没有全部完成哦，不能提前领工资！');
            }
          }
          const eventId = `market_work:${cmd.taskId}`;
          const dup = this.db.raw
            .prepare('SELECT 1 FROM economy_claimed_events WHERE user_id = ? AND character_id = ? AND event_id = ?')
            .get(session.userId, characterId, eventId);
          if (dup) throw new AppError('COMMAND_REJECTED', 409, '这份工作工资已经发过啦');

          const bonus = cmd.independent && cmd.hintsUsed === 0 ? 2 : 0;
          const totalPay = Math.min(REWARD_CAP.work, taskRow.reward_amount + bonus);
          const credit = creditWithCapacity(state.cashWallet, totalPay, state.walletTier, state.walletReceipts.length);
          if (credit.creditedAmount === 0) {
            throw new AppError(
              'WALLET_CAPACITY_EXCEEDED',
              400,
              credit.guidance?.guidanceZh ?? '随身钱包装满啦，先整理钱包再来领工资吧！',
              { reason: credit.guidance?.reason ?? 'WALLET_FULL', guidanceEn: credit.guidance?.guidanceEn },
            );
          }
          inv.cashWallet = credit.nextWallet;
          this.db.raw
            .prepare(`UPDATE market_work_tasks SET status = 'done', completed_at = ? WHERE task_id = ?`)
            .run(nowIso, cmd.taskId);
          this.db.raw
            .prepare(
              `INSERT INTO economy_claimed_events (user_id, character_id, event_id, command_id, amount, created_at)
               VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run(session.userId, characterId, eventId, req.commandId, credit.creditedAmount, nowIso);
          detail = {
            taskId: cmd.taskId,
            jobKind: cmd.jobKind,
            difficultyTier: taskRow.difficulty_tier,
            creditedAmount: credit.creditedAmount,
            uncreditedAmount: credit.uncreditedAmount,
            creditedBag: credit.creditedBag,
            guidanceEn: credit.guidance?.guidanceEn,
            guidanceZh: credit.guidance?.guidanceZh,
            domainEvent: {
              eventId: `ev:${req.commandId}:job`,
              type: 'JobCompleted',
              taskId: cmd.taskId,
              jobKind: cmd.jobKind,
              amount: credit.creditedAmount,
            },
          };
          break;
        }

        case 'claim_reward': {
          if (!cmd.eventId || cmd.eventId.length > 100) throw badRequest('缺少合法的奖励事件编号');
          // 52 号 §7：美容院打工工资必须通过受控的 complete_service_work 结算，禁止借通用 claim_reward 绕过
          if (/^(?:work:)?hair_salon[:_-]|^beauty_work[:_-]|^service_work[:_-]/i.test(cmd.eventId)) {
            throw new AppError('COMMAND_REJECTED', 400, '美容院打工工资必须通过工单收银结算，不能经通用奖励入口申领');
          }
          const cap = REWARD_CAP[cmd.rewardKind];
          if (!cap) throw badRequest('未知奖励类型');
          const cleanAmount = Math.floor(cmd.amount);
          if (!Number.isInteger(cleanAmount) || cleanAmount < 1 || cleanAmount > cap) {
            throw new AppError('COMMAND_REJECTED', 400, `奖励金额超出该活动允许范围（1–${cap}）`);
          }
          const dup = this.db.raw
            .prepare('SELECT 1 FROM economy_claimed_events WHERE user_id = ? AND character_id = ? AND event_id = ?')
            .get(session.userId, characterId, cmd.eventId);
          if (dup) {
            throw new AppError('COMMAND_REJECTED', 409, '这份奖励已经领过啦');
          }
          const credit = creditWithCapacity(
            state.cashWallet,
            cleanAmount,
            state.walletTier,
            state.walletReceipts.length,
          );
          if (credit.creditedAmount === 0) {
            throw new AppError(
              'WALLET_CAPACITY_EXCEEDED',
              400,
              credit.guidance?.guidanceZh ?? '随身钱包满啦，先整理钱包再来领奖吧！',
              { reason: credit.guidance?.reason ?? 'WALLET_FULL', guidanceEn: credit.guidance?.guidanceEn },
            );
          }
          inv.cashWallet = credit.nextWallet;
          this.db.raw
            .prepare(
              `INSERT INTO economy_claimed_events (user_id, character_id, event_id, command_id, amount, created_at)
               VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run(session.userId, characterId, cmd.eventId, req.commandId, credit.creditedAmount, nowIso);
          detail = {
            eventId: cmd.eventId,
            requested: credit.requested,
            creditedAmount: credit.creditedAmount,
            uncreditedAmount: credit.uncreditedAmount,
            creditedBag: credit.creditedBag,
            guidanceEn: credit.guidance?.guidanceEn,
            guidanceZh: credit.guidance?.guidanceZh,
          };
          break;
        }

        // 48 号：票卡、乘车与工作任务（处理器在 bus.ts；票卡余额 / 乘车状态 / 任务都在权威表里，这里只把钱包写回存档）
        case 'purchase_bus_pass':
        case 'reserve_bus_ride':
        case 'pay_bus_ride':
        case 'board_bus_ride':
        case 'finish_bus_ride':
        case 'cancel_bus_ride':
        case 'issue_bus_work_task':
        case 'complete_bus_work_task':
        case 'release_bus_work_task': {
          const bus: BusCommandContext = {
            db: this.db,
            userId: session.userId,
            characterId,
            commandId: req.commandId,
            nowMs,
            timing,
            withinCloseGrace,
            nowIso,
            wallet: state.cashWallet,
            walletTier: state.walletTier,
            receiptCount: state.walletReceipts.length,
            workRewardCap: REWARD_CAP.work,
          };
          detail = executeBusCommand(bus, cmd);
          inv.cashWallet = bus.wallet;
          break;
        }

        // 52 号：美容院顾客权威消费与三岗位服务型工单（处理器在 beauty.ts）
        case 'beauty_service_purchase':
        case 'issue_service_work':
        case 'advance_service_work':
        case 'complete_service_work':
        case 'cancel_service_work': {
          const beautyCtx: BeautyCommandContext = {
            db: this.db,
            userId: session.userId,
            characterId,
            commandId: req.commandId,
            nowMs,
            nowIso,
            cashWallet: state.cashWallet,
            walletTier: state.walletTier,
            walletReceipts: state.walletReceipts,
            saveProfile: profile as unknown as BeautySaveRoot,
            setCashWallet: (next) => {
              inv.cashWallet = next;
            },
          };
          detail = executeBeautyCommand(beautyCtx, cmd);
          break;
        }

        // 70 号 §6–§8：时尚馆制作（fashion_finish / fashion_pet）与七岗位工单（issue / advance / complete / cancel_fashion_work）。
        // 授权、状态转换、材料扣除、作品落库与工资日上限都在 ../boutique/fashion.ts 的同一事务处理器里完成；
        // 这里只提供统一的幂等 / CAS / 数据库事务、可变实体库存、当前规则快照与容量感知的钱包入账。
        case 'fashion_finish':
        case 'fashion_pet':
        case 'issue_fashion_work':
        case 'advance_fashion_work':
        case 'complete_fashion_work':
        case 'cancel_fashion_work': {
          const physical = state.physical;
          const settings = timing.settings;
          detail = executeFashionCommand({
            db: this.db.raw,
            userId: session.userId,
            characterId,
            commandId: req.commandId,
            command: cmd,
            nowMs,
            settings,
            physical,
            // fashion_pet 必须对照角色真实宠物种类，不信任客户端单独声明的 petKind
            petKind: typeof profile.pet?.kind === 'string' ? profile.pet.kind : null,
            pet: profile.pet ?? null,
            // 签发时尚馆工单按角色学习维度读取存档中的自适应难度；其它命令不传
            ...(cmd.kind === 'issue_fashion_work'
              ? {
                  level: adaptiveLevelOf(
                    normalizeMastery(profile.progress?.mastery as Parameters<typeof normalizeMastery>[0]),
                    fashionLearningDimension(cmd.role),
                  ),
                }
              : {}),
            credit: (amount: number) => {
              // 日上限用完时工资可为 0（无薪练习）；负数 / 非整数视为处理器错误
              if (amount === 0) return;
              if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 0) {
                throw new AppError('COMMAND_REJECTED', 400, '工资金额不合法');
              }
              const credited = creditWithCapacity(
                state.cashWallet,
                amount,
                state.walletTier,
                state.walletReceipts.length,
              );
              // 工资必须整笔入账；钱包容量不足保持 ready 可重试，绝不部分发薪或吞掉余额
              if (credited.creditedAmount !== amount) {
                throw new AppError(
                  'WALLET_CAPACITY_EXCEEDED',
                  400,
                  credited.guidance?.guidanceZh ?? '随身钱包满啦，先整理钱包再来领工资吧！',
                  {
                    reason: credited.guidance?.reason ?? 'WALLET_FULL',
                    guidanceEn: credited.guidance?.guidanceEn,
                  },
                );
              }
              state.cashWallet = credited.nextWallet;
              inv.cashWallet = credited.nextWallet;
            },
          });
          // 材料扣除 / 宠物配饰持有物写入直接落回同一份实体库存；食材与甜点投影保持一致
          inv.physical = physical;
          inv.pantry = deriveHomePantryProjection(physical);
          inv.treats = deriveHomeTreatsProjection(physical);
          // 70 号 T7：成衣完成在同一事务里只清当前匹配的草稿；已换新草稿/空草稿/重放都不递增版本
          if (
            cmd.kind === 'fashion_finish' &&
            typeof detail.clearedDraftId === 'string'
          ) {
            clearMatchingFashionDraft(profile, detail.clearedDraftId);
          }
          break;
        }

        default:
          throw badRequest('不支持的经济命令');
      }

      // 接了超市工单就是开始了一笔业务：工单编号即业务编号，打烊后凭它交回
      if (cmd.kind === 'issue_market_work_task') {
        const taskId = typeof detail.taskId === 'string' ? detail.taskId : '';
        if (taskId) {
          // 同店同类同时只进行一笔：上一张还没交回的工单记为取消（只改记录，不动资产）
          this.db.raw
            .prepare(
              "UPDATE shop_operations SET status = 'cancelled', ended_at = ? WHERE user_id = ? AND character_id = ? AND shop_id = 'supermarket' AND kind = 'work_order' AND status = 'started'",
            )
            .run(nowMs, session.userId, characterId);
          this.insertOperation(session.userId, characterId, 'supermarket', 'work_order', String(cmd.jobKind), taskId, nowMs, head.version + 1, req.commandId);
        }
      }
      // 办完了：对应的业务记录在同一事务里标为完成（重复的 commandId 在上面已经按原结果返回，不会再走到这里）
      if (policy?.afterClose === 'started' && commandCompletesOperation(cmd.kind)) {
        const finished =
          (req.operationId ? this.operationById(session.userId, characterId, req.operationId) : undefined) ?? this.operationForCommand(session.userId, characterId, cmdView);
        if (finished) {
          this.db.raw
            .prepare("UPDATE shop_operations SET status = 'completed', ended_at = ?, finish_command_id = ?, server_revision = ? WHERE operation_id = ? AND status = 'started'")
            .run(nowMs, req.commandId, head.version + 1, finished.operation_id);
        }
      }

      const nextRev = head.version + 1;
      const projection = this.buildProjection(
        session.userId,
        characterId,
        nextRev,
        profile,
        nowMs,
        depositsAfter,
        centsAfter,
      );
      this.persistSaveInTx(session.userId, characterId, bundle, nextRev, nowIso);

      const result: EconomyCommandResult = {
        ok: true,
        commandId: req.commandId,
        replayed: false,
        serverRevision: nextRev,
        projection,
        detail,
      };
      this.db.raw
        .prepare(
          `INSERT INTO economy_operations (user_id, character_id, command_id, payload_hash, kind, status, result_json, server_revision, created_at)
           VALUES (?, ?, ?, ?, ?, 'committed', ?, ?, ?)`,
        )
        .run(
          session.userId,
          characterId,
          req.commandId,
          payloadHash,
          cmd.kind,
          JSON.stringify(result),
          nextRev,
          nowIso,
        );
      return result;
    });
    if (outcome instanceof AppError) throw outcome;
    return outcome;
  }
}

/** 经济与店铺来访的路由。 */
export function economyRoutes(app: FastifyInstance, auth: Auth, economy: EconomyService): void {
  app.get('/saves/:characterId/economy', async (request) => {
    const session = auth.require(request);
    auth.assertCurrent(session);
    const { characterId } = request.params as { characterId: string };
    return economy.getProjection(session.userId, characterId);
  });

  app.post('/saves/:characterId/economy/commands', async (request) => {
    const session = auth.require(request);
    const { characterId } = request.params as { characterId: string };
    const body = request.body as EconomyCommandRequest;
    return economy.executeCommand(auth, session, characterId, body, request.headers);
  });

  app.post('/saves/:characterId/visit', async (request) => {
    const session = auth.require(request);
    const { characterId } = request.params as { characterId: string };
    return economy.recordShopVisit(auth, session, characterId, request.body as ShopVisitRequest, request.headers);
  });

  app.get('/saves/:characterId/economy/history', async (request) => {
    const session = auth.require(request);
    auth.assertCurrent(session);
    const { characterId } = request.params as { characterId: string };
    const q = request.query as { cursor?: string; limit?: string };
    return economy.getHistory(session.userId, characterId, q.cursor, q.limit ? Number(q.limit) : 20);
  });

  app.get('/saves/:characterId/bank/deposits', async (request) => {
    const session = auth.require(request);
    auth.assertCurrent(session);
    const { characterId } = request.params as { characterId: string };
    return economy.listDeposits(session.userId, characterId);
  });
}
