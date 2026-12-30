/**
 * 66 号 §2 / §5 / §6：厨房食材来源核算、退料计划与纯规则 reducer。
 *
 * 约束：
 * - 零 DOM / 存储 / 网络 / 时钟副作用；相同 state + command 必得相同结果；
 * - 任何失败都返回 { ok: false, code }，原 state 对象完全不变，不写半截状态；
 * - 访问 ID、权限、consume_item 与幂等重放由服务端负责；本模块只接受已通过权限校验的命令，
 *   并在纯状态上重新校验会话 rev、所有权、真实位置/容量、来源、手槽、步骤顺序与作品外观；
 * - 托盘与厨房会话的权威结构、规范化与克隆复用 shared/inventory/inventory.ts，不另建库存数据库。
 */

import {
  HOME_CONTAINER_SPECS,
  HOME_DISH_CATALOG,
  HOME_DISH_MAP,
  KITCHEN_COUNT_MAX,
  KITCHEN_TRAY_MAX_SLOTS,
  KITCHEN_TRAY_MAX_UNITS,
  KITCHEN_WORKS_MAX,
  MAX_STACKS,
  bagFreeUnits,
  clonePhysicalInventory,
  containerAcceptsStack,
  defaultKitchenState,
  hasBothHandsFree,
  homeContainerFreeUnits,
  isHomeDishKey,
  kitchenSourceStacks,
  resolveSupermarketSku,
  sizeUnitsOfItem,
  type DishLook,
  type DishLookPoint,
  type HomeDishCatalogDef,
  type HomeStorageContainerId,
  type InventoryStack,
  type KitchenSession,
  type KitchenState,
  type KitchenTrayLine,
  type KitchenTrayOrigin,
  type KitchenVisit,
  type PhysicalInventoryState,
  type StackLocation,
} from '../inventory/inventory.ts';
import { HUMAN_NPC_IDS } from '../actor/residents.ts';
import { isBakeryTopping } from './bakeryFlour.ts';
import { bakeryFlourSources } from './bakerySources.ts';
import { validKitchenSteps } from './kitchenRecipes.ts';
import type { EconomyCommandPayload } from '../protocol.ts';

// ───────────────────── 小型校验与纯工具 ─────────────────────

const KITCHEN_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const VISIT_TTL_MS = 10 * 60 * 1000;

function isKitchenId(value: unknown): value is string {
  return typeof value === 'string' && KITCHEN_ID_RE.test(value);
}

/**
 * 合法用餐联系人（66 号 §6.5 机制，74 号 §2A–B / A12 名册收口）：权威实名人类居民名册 HUMAN_NPC_IDS
 * （25 人，含 chloe 与 6 位新邻居）。与手机普通短信联系人池、岗位与来客随机池相互独立；shared 不反向
 * 依赖 game，前后端共用同一份名册。旧动物别名（mimi / bear / kitty / fox / sheep 等）、宠物/动物 ID、
 * 未知与格式非法 ID 一律拒绝，不在本层做别名归一。
 */
const KITCHEN_MEAL_CONTACTS: ReadonlySet<string> = new Set<string>(HUMAN_NPC_IDS);

function isKitchenMealContact(value: unknown): value is string {
  return typeof value === 'string' && KITCHEN_MEAL_CONTACTS.has(value);
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function isNonNegSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function cloneLocation(loc: StackLocation): StackLocation {
  return { ...loc } as StackLocation;
}

function sameLocation(a: StackLocation, b: StackLocation): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'bag' && b.kind === 'bag') return a.bagId === b.bagId;
  if (a.kind === 'hand' && b.kind === 'hand') return a.slot === b.slot;
  if (a.kind === 'home_container' && b.kind === 'home_container') return a.containerId === b.containerId;
  if (a.kind === 'pickup_counter' && b.kind === 'pickup_counter') {
    return a.mapId === b.mapId && a.orderId === b.orderId;
  }
  if (a.kind === 'world' && b.kind === 'world') return a.mapId === b.mapId && a.x === b.x && a.y === b.y;
  if (a.kind === 'kitchen_tray' && b.kind === 'kitchen_tray') return a.sessionId === b.sessionId;
  return false;
}

function cloneDishLook(look: DishLook): DishLook {
  return {
    plate: look.plate,
    pieces: look.pieces,
    mix: look.mix,
    browning: look.browning,
    water: look.water,
    points: look.points.map((p) => ({ x: p.x, y: p.y })),
  };
}

/**
 * 解析家庭菜谱 key：接受 `home:<id>` 与裸 `<id>`（§5 kitchenRecipes 同口径），
 * 统一规范成 `home:<id>`；非法返回 null。
 */
function normalizeHomeDishKey(raw: unknown): `home:${string}` | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 80) return null;
  const local = raw.startsWith('home:') ? raw.slice('home:'.length) : raw;
  if (!local || !HOME_DISH_MAP.has(local)) return null;
  return `home:${local}`;
}

function dishOfKey(key: string | null | undefined): HomeDishCatalogDef | undefined {
  if (!key || !key.startsWith('home:')) return undefined;
  return HOME_DISH_MAP.get(key.slice('home:'.length));
}

function localDishIdOf(key: string): string {
  return key.startsWith('home:') ? key.slice('home:'.length) : key;
}

function positiveNeeds(dish: HomeDishCatalogDef): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [sku, raw] of Object.entries(dish.ingredients)) {
    const n = Math.trunc(Number(raw) || 0);
    if (n > 0) out[sku] = n;
  }
  return out;
}

function countsSubset(counts: Readonly<Record<string, number>>, needs: Readonly<Record<string, number>>): boolean {
  for (const [sku, raw] of Object.entries(counts)) {
    const n = Math.max(0, Math.trunc(Number(raw) || 0));
    if (n <= 0) continue;
    if (n > (needs[sku] ?? 0)) return false;
  }
  return true;
}

function countsEqual(counts: Readonly<Record<string, number>>, needs: Readonly<Record<string, number>>): boolean {
  for (const [sku, raw] of Object.entries(counts)) {
    const n = Math.max(0, Math.trunc(Number(raw) || 0));
    if (n <= 0) continue;
    if (n !== (needs[sku] ?? 0)) return false;
  }
  for (const [sku, raw] of Object.entries(needs)) {
    const n = Math.max(0, Math.trunc(Number(raw) || 0));
    if (n > 0 && Math.max(0, Math.trunc(Number(counts[sku]) || 0)) !== n) return false;
  }
  return true;
}

function addCount(counts: Record<string, number>, sku: string, delta = 1): Record<string, number> {
  return { ...counts, [sku]: (counts[sku] ?? 0) + delta };
}

function createCandidateKeys(tray: Readonly<Record<string, number>>): Array<`home:${string}`> {
  return HOME_DISH_CATALOG.filter((dish) => countsSubset(tray, positiveNeeds(dish))).map((dish) => dish.key);
}

function exactCreateKeys(tray: Readonly<Record<string, number>>): Array<`home:${string}`> {
  return HOME_DISH_CATALOG.filter((dish) => countsEqual(tray, positiveNeeds(dish))).map((dish) => dish.key);
}

/** 校验并克隆厨房状态内部的托盘一致性；绝不静默清理孤栈。 */
function checkTrayIntegrity(state: PhysicalInventoryState): string | null {
  const kitchen = state.kitchenV1;
  const trayStacks = state.stacks.filter((s) => s.location.kind === 'kitchen_tray');
  if (!kitchen) return trayStacks.length > 0 ? 'INVALID_STATE' : null;
  const session = kitchen.session;
  if (!session) return trayStacks.length > 0 ? 'INVALID_STATE' : null;
  if (!isKitchenId(session.id)) return 'INVALID_STATE';
  if (!isPositiveSafeInt(session.rev)) return 'INVALID_STATE';
  if (session.lines.length > KITCHEN_TRAY_MAX_SLOTS) return 'INVALID_STATE';
  if (session.phase === 'cooked' && session.lines.length > 0) return 'INVALID_STATE';
  const lineIds = new Set<string>();
  for (const line of session.lines) {
    if (!isKitchenId(line.stackId) || !isKitchenId(line.originalStackId) || lineIds.has(line.stackId)) {
      return 'INVALID_STATE';
    }
    lineIds.add(line.stackId);
    const stack = state.stacks.find((s) => s.stackId === line.stackId);
    if (!stack || stack.location.kind !== 'kitchen_tray' || stack.location.sessionId !== session.id) {
      return 'INVALID_STATE';
    }
  }
  for (const stack of trayStacks) {
    if (stack.location.kind !== 'kitchen_tray') continue;
    if (stack.location.sessionId !== session.id) return 'INVALID_STATE';
    if (session.phase !== 'cooked' && !lineIds.has(stack.stackId)) return 'INVALID_STATE';
  }
  return null;
}

interface TrayInfo {
  readonly counts: Record<string, number>;
  readonly lineCount: number;
  readonly units: number;
}

function trayInfoOf(state: PhysicalInventoryState, session: KitchenSession): TrayInfo | null {
  const counts: Record<string, number> = {};
  let units = 0;
  let lineCount = 0;
  for (const line of session.lines) {
    const stack = state.stacks.find((s) => s.stackId === line.stackId);
    if (!stack || stack.location.kind !== 'kitchen_tray' || stack.location.sessionId !== session.id) return null;
    if (stack.quantity <= 0) return null;
    counts[stack.sku] = (counts[stack.sku] ?? 0) + stack.quantity;
    units += stack.quantity * sizeUnitsOfItem(stack.itemKind, stack.sku);
    lineCount += 1;
  }
  return { counts, lineCount, units };
}

function trayOriginOf(loc: StackLocation): KitchenTrayOrigin | null {
  if (loc.kind === 'home_container' && (loc.containerId === 'fridge' || loc.containerId === 'pantry_cabinet')) {
    return { kind: 'home_container', containerId: loc.containerId };
  }
  if (loc.kind === 'bag') return { kind: 'bag', bagId: loc.bagId };
  if (loc.kind === 'hand') return { kind: 'hand', slot: loc.slot };
  return null;
}

function uniqueStackId(base: string, state: PhysicalInventoryState): string {
  const clean = base.slice(0, 72) || 'stk';
  let candidate = clean;
  let seq = 1;
  while (state.stacks.some((s) => s.stackId === candidate)) {
    const suffix = `_${seq++}`;
    candidate = `${clean.slice(0, 80 - suffix.length)}${suffix}`;
  }
  return candidate;
}

function secondaryId(base: string, suffix: string): string {
  const cleanBase = base.slice(0, Math.max(1, 80 - suffix.length));
  return `${cleanBase}${suffix}`;
}

// ───────────────────── §2.2 食材来源核算（只读） ─────────────────────

export type KitchenSourceCounts = Readonly<Record<string, number>>;

export interface KitchenSourceCandidate {
  readonly stackId: string;
  readonly sku: string;
  readonly quantity: number;
  /** 推荐顺序字母：T → H → F → P → B */
  readonly origin: 'T' | 'H' | 'F' | 'P' | 'B';
  readonly location: StackLocation;
}

export interface KitchenSourceLineResult {
  readonly sku: string;
  readonly en: string;
  readonly zh: string;
  readonly icon: string;
  readonly need: number;
  /** F+P+B+H+T */
  readonly owned: number;
  readonly missing: number;
  /** max(0, missing - L - C) */
  readonly buy: number;
  /** min(missing, L) 已付待领，去领取台 */
  readonly pick: number;
  /** min(max(0, missing - L), C) 在未付款车里，需结账 */
  readonly pay: number;
  readonly tray: number;
  readonly hand: number;
  readonly fridge: number;
  readonly pantry_cabinet: number;
  readonly bag: number;
  readonly inPickup: number;
  readonly inUnpaidCart: number;
  readonly pickupMaps: readonly string[];
  readonly freeStaple: boolean;
  readonly candidates: readonly KitchenSourceCandidate[];
  readonly supermarketZoneEn: string;
  readonly supermarketZoneZh: string;
}

export interface KitchenSourcesResult {
  readonly recipeKey: `home:${string}`;
  readonly recipeId: string;
  readonly en: string;
  readonly zh: string;
  readonly icon: string;
  readonly lines: readonly KitchenSourceLineResult[];
  readonly waterLine: KitchenSourceLineResult | null;
  readonly totalMissing: number;
  readonly totalBuy: number;
  readonly totalPick: number;
  readonly totalPay: number;
  /** 所有原料行 missing===0（免费自来水不计） */
  readonly canPrepare: boolean;
  /** 当前托盘多重集与配方精确相等 */
  readonly trayMatches: boolean;
  /** 双手空闲（未端托盘/推车且左右手均空） */
  readonly handsFree: boolean;
  /** 可备菜 + 托盘精确匹配 + 手可释放；人物在操作位由 runtime 检查 */
  readonly canStart: boolean;
  readonly readyToCook: boolean;
  readonly tray: Readonly<Record<string, number>>;
}

const ZONE_LABELS_LOCAL: Record<string, { en: string; zh: string }> = {
  produce: { en: 'Veggies & Fruit', zh: '蔬果区' },
  meat: { en: 'Meat & Eggs', zh: '肉蛋区' },
  seafood: { en: 'Seafood', zh: '海鲜水产区' },
  dairy: { en: 'Drinks & Dairy', zh: '乳品饮料区' },
  grocery: { en: 'Grocery & Dry Food', zh: '常温货架区' },
};

type CountsInput =
  | Readonly<Record<string, number>>
  | { readonly counts?: Readonly<Record<string, number>>; readonly characterId?: string; readonly ownerId?: string }
  | null
  | undefined;

function normalizeCountsInput(input: CountsInput, characterId: string): Record<string, number> {
  const out: Record<string, number> = {};
  if (!input || typeof input !== 'object') return out;
  const rec = input as Record<string, unknown>;
  const owner = typeof rec.characterId === 'string' ? rec.characterId : typeof rec.ownerId === 'string' ? rec.ownerId : null;
  if (owner !== null && owner !== characterId) return out;
  const source = rec.counts && typeof rec.counts === 'object' && !Array.isArray(rec.counts) ? rec.counts : rec;
  for (const [sku, raw] of Object.entries(source as Record<string, unknown>)) {
    if (sku === 'counts' || sku === 'characterId' || sku === 'ownerId') continue;
    const n = Math.max(0, Math.trunc(Number(raw) || 0));
    if (n > 0) out[sku] = n;
  }
  return out;
}

function actualTrayCounts(
  state: PhysicalInventoryState,
  characterId: string,
): { counts: Record<string, number>; stacks: InventoryStack[] } {
  const counts: Record<string, number> = {};
  const stacks: InventoryStack[] = [];
  const session = state.kitchenV1?.session;
  if (!session) return { counts, stacks };
  const lineIds = new Set(session.lines.map((l) => l.stackId));
  for (const stack of state.stacks) {
    if (stack.itemKind !== 'pantry' || stack.ownerId !== characterId || stack.quantity <= 0) continue;
    if (stack.location.kind !== 'kitchen_tray' || stack.location.sessionId !== session.id) continue;
    if (!lineIds.has(stack.stackId)) continue;
    stacks.push(stack);
    counts[stack.sku] = (counts[stack.sku] ?? 0) + stack.quantity;
  }
  stacks.sort((a, b) => compareIds(a.stackId, b.stackId));
  return { counts, stacks };
}

/**
 * §2.2 同一份采购与备菜计算：所有手机清单、灶台角标、冰箱与提交前检查使用同一判定。
 * 只计 F/P/B/H/T；L（已付待领）与 C（本人未付车）单列；自来水单独免费列出，不参与数量相加。
 */
export function resolveKitchenSources(
  state: PhysicalInventoryState,
  characterId: string,
  recipeKey: string | null | undefined,
  cart?: CountsInput,
  tray?: CountsInput,
): KitchenSourcesResult | null {
  const key = normalizeHomeDishKey(recipeKey);
  if (!key || !characterId) return null;
  const dish = dishOfKey(key)!;
  const needs = positiveNeeds(dish);
  const cartCounts = normalizeCountsInput(cart, characterId);
  const actualTray = actualTrayCounts(state, characterId);
  const trayCounts = tray === undefined ? actualTray.counts : normalizeCountsInput(tray, characterId);

  // 统一取料来源：共享库存筛选只含合法 HFPB（本人 pantry + 装备包/匹配手槽），分类用于逐行展示。
  const bySku = new Map<string, { hand: number; fridge: number; pantry_cabinet: number; bag: number; pickup: number; pickupMaps: Set<string>; candidates: KitchenSourceCandidate[] }>();
  const ensure = (sku: string) => {
    let entry = bySku.get(sku);
    if (!entry) {
      entry = {
        hand: 0,
        fridge: 0,
        pantry_cabinet: 0,
        bag: 0,
        pickup: 0,
        pickupMaps: new Set<string>(),
        candidates: [],
      };
      bySku.set(sku, entry);
    }
    return entry;
  };

  for (const stack of kitchenSourceStacks(state, characterId)) {
    const entry = ensure(stack.sku);
    const loc = stack.location;
    if (loc.kind === 'hand') {
      entry.hand += stack.quantity;
      entry.candidates.push({ stackId: stack.stackId, sku: stack.sku, quantity: stack.quantity, origin: 'H', location: cloneLocation(loc) });
    } else if (loc.kind === 'home_container' && loc.containerId === 'fridge') {
      entry.fridge += stack.quantity;
      entry.candidates.push({ stackId: stack.stackId, sku: stack.sku, quantity: stack.quantity, origin: 'F', location: cloneLocation(loc) });
    } else if (loc.kind === 'home_container' && loc.containerId === 'pantry_cabinet') {
      entry.pantry_cabinet += stack.quantity;
      entry.candidates.push({ stackId: stack.stackId, sku: stack.sku, quantity: stack.quantity, origin: 'P', location: cloneLocation(loc) });
    } else if (loc.kind === 'bag') {
      entry.bag += stack.quantity;
      entry.candidates.push({ stackId: stack.stackId, sku: stack.sku, quantity: stack.quantity, origin: 'B', location: cloneLocation(loc) });
    }
  }
  for (const stack of actualTray.stacks) {
    ensure(stack.sku).candidates.push({
      stackId: stack.stackId,
      sku: stack.sku,
      quantity: stack.quantity,
      origin: 'T',
      location: cloneLocation(stack.location),
    });
  }
  for (const stack of state.stacks) {
    if (
      stack.itemKind !== 'pantry' ||
      stack.ownerId !== characterId ||
      stack.quantity <= 0 ||
      stack.location.kind !== 'pickup_counter'
    ) {
      continue;
    }
    const entry = ensure(stack.sku);
    entry.pickup += stack.quantity;
    entry.pickupMaps.add(stack.location.mapId);
  }

  const order: Record<KitchenSourceCandidate['origin'], number> = { T: 0, H: 1, F: 2, P: 3, B: 4 };
  const sortCandidates = (list: KitchenSourceCandidate[]): KitchenSourceCandidate[] =>
    list.sort((a, b) => order[a.origin] - order[b.origin] || compareIds(a.stackId, b.stackId));

  const lines: KitchenSourceLineResult[] = [];
  let totalMissing = 0;
  let totalBuy = 0;
  let totalPick = 0;
  let totalPay = 0;

  for (const [sku, need] of Object.entries(needs)) {
    const def = resolveSupermarketSku(sku);
    const entry = ensure(sku);
    const trayN = Math.max(0, Math.trunc(trayCounts[sku] ?? 0));
    const owned = entry.fridge + entry.pantry_cabinet + entry.bag + entry.hand + trayN;
    const inPickup = entry.pickup;
    const inUnpaidCart = Math.max(0, Math.trunc(cartCounts[sku] ?? 0));
    const missing = Math.max(0, need - owned);
    const buy = Math.max(0, missing - inPickup - inUnpaidCart);
    const pick = Math.min(missing, inPickup);
    const pay = Math.min(Math.max(0, missing - inPickup), inUnpaidCart);
    const z = ZONE_LABELS_LOCAL[def?.zone ?? 'grocery'] ?? ZONE_LABELS_LOCAL.grocery;
    totalMissing += missing;
    totalBuy += buy;
    totalPick += pick;
    totalPay += pay;
    lines.push({
      sku,
      en: def?.en ?? sku,
      zh: def?.zh ?? sku,
      icon: def?.icon ?? '🧺',
      need,
      owned,
      missing,
      buy,
      pick,
      pay,
      tray: trayN,
      hand: entry.hand,
      fridge: entry.fridge,
      pantry_cabinet: entry.pantry_cabinet,
      bag: entry.bag,
      inPickup,
      inUnpaidCart,
      pickupMaps: [...entry.pickupMaps].sort(compareIds),
      freeStaple: false,
      candidates: sortCandidates([...entry.candidates]),
      supermarketZoneEn: z.en,
      supermarketZoneZh: z.zh,
    });
  }

  let waterLine: KitchenSourceLineResult | null = null;
  const waterCount = (dish.freeStaples ?? []).filter((s) => s === 'water').length;
  if (waterCount > 0) {
    waterLine = {
      sku: 'staple:water',
      en: 'Tap water',
      zh: '自来水',
      icon: '🚰',
      need: waterCount,
      owned: 0,
      missing: 0,
      buy: 0,
      pick: 0,
      pay: 0,
      tray: 0,
      hand: 0,
      fridge: 0,
      pantry_cabinet: 0,
      bag: 0,
      inPickup: 0,
      inUnpaidCart: 0,
      pickupMaps: [],
      freeStaple: true,
      candidates: [],
      supermarketZoneEn: 'Home Kitchen',
      supermarketZoneZh: '家中厨房',
    };
  }

  const canPrepare = lines.every((line) => line.freeStaple || line.missing === 0);
  const trayMatches = countsEqual(trayCounts, needs);
  const handsFree = hasBothHandsFree(state);
  return {
    recipeKey: key,
    recipeId: localDishIdOf(key),
    en: dish.en,
    zh: dish.zh,
    icon: dish.icon,
    lines,
    waterLine,
    totalMissing,
    totalBuy,
    totalPick,
    totalPay,
    canPrepare,
    trayMatches,
    handsFree,
    canStart: trayMatches && handsFree,
    readyToCook: canPrepare,
    tray: trayCounts,
  };
}

/**
 * 推荐下一份真实来源：手选真实来源优先，否则按 T → H → F → P → B、同处 stackId 字典序。
 */
export function recommendKitchenSource(
  state: PhysicalInventoryState,
  characterId: string,
  recipeKey: string | null | undefined,
  sku: string,
  preferredStackId?: string | null,
): KitchenSourceCandidate | null {
  const resolved = resolveKitchenSources(state, characterId, recipeKey);
  if (!resolved) return null;
  const line = resolved.lines.find((item) => item.sku === sku && !item.freeStaple);
  if (!line || line.candidates.length === 0) return null;
  if (preferredStackId) {
    const preferred = line.candidates.find((c) => c.stackId === preferredStackId);
    if (preferred) return { ...preferred, location: cloneLocation(preferred.location) };
  }
  return { ...line.candidates[0], location: cloneLocation(line.candidates[0].location) };
}

// ───────────────────── §6.2/6.3 退料计划（只读试算） ─────────────────────

export interface KitchenReturnPlanFailure {
  readonly ok: false;
  readonly code: string;
}

interface BuiltReturnPlan {
  readonly ok: true;
  readonly targets: StackLocation[];
  readonly next: PhysicalInventoryState;
}

function canPlaceInContainer(
  state: PhysicalInventoryState,
  containerId: HomeStorageContainerId,
  stack: InventoryStack,
  units: number,
): boolean {
  if (!(containerId in HOME_CONTAINER_SPECS)) return false;
  const acc = containerAcceptsStack({ kind: 'home_container', containerId }, stack.itemKind, stack.sku);
  if (!acc.ok) return false;
  return homeContainerFreeUnits(state, containerId) >= units;
}

function canPlaceInBag(state: PhysicalInventoryState, bagId: string, units: number): boolean {
  return bagFreeUnits(state, bagId) >= units;
}

function chooseReturnTarget(
  state: PhysicalInventoryState,
  characterId: string,
  stack: InventoryStack,
  origin: KitchenTrayOrigin,
  originalStackId: string,
  units: number,
): StackLocation | null {
  const skuDef = resolveSupermarketSku(stack.sku);
  const storageTarget: HomeStorageContainerId | null =
    stack.itemKind === 'pantry'
      ? (skuDef?.storageTarget ?? null)
      : stack.itemKind === 'treat'
        ? 'fridge'
        : null;

  // 1) 原位：原容器 / 原已装备包 / 原手槽（仅空闲且无双手工具）
  if (origin.kind === 'home_container') {
    if (canPlaceInContainer(state, origin.containerId, stack, units)) {
      return { kind: 'home_container', containerId: origin.containerId };
    }
  } else if (origin.kind === 'bag') {
    const bag = state.bags.find((b) => b.instanceId === origin.bagId);
    if (bag && bag.ownerId === characterId && bag.location.kind === 'equipped' && canPlaceInBag(state, bag.instanceId, units)) {
      return { kind: 'bag', bagId: bag.instanceId };
    }
  } else if (origin.kind === 'hand') {
    if (!state.hands.twoHandTool) {
      const holding = state.hands[origin.slot];
      if (holding === null) {
        return { kind: 'hand', slot: origin.slot };
      }
      if (holding.kind === 'stack' && holding.stackId === originalStackId) {
        const orig = state.stacks.find((s) => s.stackId === originalStackId);
        if (orig && orig.location.kind === 'hand' && orig.location.slot === origin.slot) {
          return { kind: 'hand', slot: origin.slot };
        }
      }
    }
  }

  // 2) 原料 storageTarget（另一合法家中容器同理）
  if (storageTarget && canPlaceInContainer(state, storageTarget, stack, units)) {
    if (!(origin.kind === 'home_container' && origin.containerId === storageTarget)) {
      return { kind: 'home_container', containerId: storageTarget };
    }
  }
  const containerOrder = Object.keys(HOME_CONTAINER_SPECS) as HomeStorageContainerId[];
  for (const containerId of containerOrder) {
    if (containerId === storageTarget) continue;
    if (origin.kind === 'home_container' && origin.containerId === containerId) continue;
    if (canPlaceInContainer(state, containerId, stack, units)) {
      return { kind: 'home_container', containerId };
    }
  }

  // 3) 仍装备且有空间的本人包（稳定 ID 顺序）
  const equippedBags = state.bags
    .filter((b) => b.ownerId === characterId && b.location.kind === 'equipped' && b.instanceId !== (origin.kind === 'bag' ? origin.bagId : ''))
    .map((b) => b.instanceId)
    .sort(compareIds);
  for (const bagId of equippedBags) {
    if (canPlaceInBag(state, bagId, units)) return { kind: 'bag', bagId };
  }
  return null;
}

function matchesReturnTarget(stack: InventoryStack, target: StackLocation, ownerId: string, itemKind: InventoryStack['itemKind'], sku: string): boolean {
  return (
    !stack.dishLook &&
    stack.ownerId === ownerId &&
    stack.itemKind === itemKind &&
    stack.sku === sku &&
    sameLocation(stack.location, target)
  );
}

function placeReturnedStack(
  state: PhysicalInventoryState,
  stackId: string,
  target: StackLocation,
  originalStackId: string,
): StackLocation {
  const idx = state.stacks.findIndex((s) => s.stackId === stackId);
  if (idx < 0) return cloneLocation(target);
  const cur = state.stacks[idx];
  const qty = cur.quantity;

  let mergeIdx = -1;
  if (cur.itemKind !== 'treat') {
    // 优先并回原栈（原位 / 原手槽），再并到目标处同 SKU 普通栈；作品造型栈永不合并
    mergeIdx = state.stacks.findIndex(
      (s, i) => i !== idx && s.stackId === originalStackId && matchesReturnTarget(s, target, cur.ownerId, cur.itemKind, cur.sku),
    );
    if (mergeIdx < 0) {
      mergeIdx = state.stacks.findIndex(
        (s, i) => i !== idx && matchesReturnTarget(s, target, cur.ownerId, cur.itemKind, cur.sku),
      );
    }
  }
  if (mergeIdx >= 0) {
    const base = state.stacks[mergeIdx];
    state.stacks[mergeIdx] = { ...base, quantity: base.quantity + qty };
    state.stacks.splice(idx, 1);
    if (target.kind === 'hand') {
      const holding = state.hands[target.slot];
      if (holding === null || holding.kind !== 'stack' || holding.stackId !== base.stackId) {
        state.hands[target.slot] = { kind: 'stack', stackId: base.stackId };
      }
    }
    return cloneLocation(target);
  }

  const movedLocation = cloneLocation(target);
  state.stacks[idx] = { ...cur, location: movedLocation };
  if (target.kind === 'hand') {
    state.hands[target.slot] = { kind: 'stack', stackId: cur.stackId };
  }
  return movedLocation;
}

function buildKitchenReturnPlan(
  state: PhysicalInventoryState,
  characterId: string,
  stackIds: readonly string[],
): BuiltReturnPlan | KitchenReturnPlanFailure {
  if (!Array.isArray(stackIds) || stackIds.length < 1 || stackIds.length > KITCHEN_TRAY_MAX_SLOTS) {
    return { ok: false, code: 'INVALID_COMMAND' };
  }
  const seen = new Set<string>();
  for (const id of stackIds) {
    if (!isKitchenId(id) || seen.has(id)) return { ok: false, code: 'INVALID_COMMAND' };
    seen.add(id);
  }
  const integrity = checkTrayIntegrity(state);
  if (integrity) return { ok: false, code: integrity };
  const kitchen = state.kitchenV1;
  const session = kitchen?.session ?? null;
  if (!session) return { ok: false, code: 'KITCHEN_STALE' };
  if (session.phase === 'cooked') return { ok: false, code: 'WRONG_PLACE' };
  if (session.anchor === 'hands' || state.hands.twoHandTool) return { ok: false, code: 'NEED_BOTH_HANDS' };

  const next = clonePhysicalInventory(state);
  const nextSession = next.kitchenV1!.session!;
  const targets: StackLocation[] = [];

  for (const stackId of stackIds) {
    const line = nextSession.lines.find((l) => l.stackId === stackId);
    if (!line) return { ok: false, code: 'WRONG_SOURCE' };
    const stack = next.stacks.find((s) => s.stackId === stackId);
    if (!stack || stack.ownerId !== characterId || stack.quantity <= 0) return { ok: false, code: 'WRONG_SOURCE' };
    if (stack.location.kind !== 'kitchen_tray' || stack.location.sessionId !== nextSession.id) {
      return { ok: false, code: 'WRONG_SOURCE' };
    }
    if (stack.itemKind !== 'pantry' && stack.itemKind !== 'treat') return { ok: false, code: 'WRONG_SOURCE' };
    const units = stack.quantity * sizeUnitsOfItem(stack.itemKind, stack.sku);
    const target = chooseReturnTarget(next, characterId, stack, line.origin, line.originalStackId, units);
    if (!target) return { ok: false, code: 'NO_SPACE' };
    targets.push(placeReturnedStack(next, stackId, target, line.originalStackId));
  }

  const remainingLines = nextSession.lines.filter((l) => !seen.has(l.stackId));
  if (remainingLines.length === 0) {
    next.kitchenV1!.session = null;
    if (next.hands.twoHandTool?.kind === 'tray' && next.hands.twoHandTool.refId === nextSession.id) {
      next.hands.twoHandTool = null;
    }
  } else {
    nextSession.lines = remainingLines;
    nextSession.rev += 1;
    if (nextSession.phase === 'prepared') nextSession.phase = 'collect';
  }
  return { ok: true, targets, next };
}

/**
 * §6.2 第 3 步退料计划：按 stackIds 顺序试算每个托盘栈的合法去向（原位 → storageTarget →
 * 另一合法家中容器 → 仍装备且有空间的包），任何一件无处可放整批返回 null；只读不改 state。
 */
export function planKitchenReturn(
  state: PhysicalInventoryState,
  characterId: string,
  stackIds: readonly string[],
): StackLocation[] | null {
  if (typeof characterId !== 'string' || !characterId) return null;
  const plan = buildKitchenReturnPlan(state, characterId, stackIds);
  return plan.ok ? plan.targets.map((t) => cloneLocation(t)) : null;
}

// ───────────────────── look 校验 ─────────────────────

function validateLook(raw: unknown, _dish?: HomeDishCatalogDef): DishLook | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const allowed = new Set(['plate', 'pieces', 'mix', 'browning', 'water', 'points']);
  for (const key of Object.keys(rec)) {
    if (!allowed.has(key)) return null;
  }
  // 与 server/src/economy/economy.ts::validateDishLookShape 同口径（0–100 整数、points 0–6 对）
  if (rec.plate !== 0 && rec.plate !== 1 && rec.plate !== 2) return null;
  if (rec.pieces !== 4 && rec.pieces !== 6) return null;
  if (rec.mix !== 0 && rec.mix !== 1) return null;
  if (rec.browning !== 0 && rec.browning !== 1) return null;
  if (rec.water !== 0 && rec.water !== 1) return null;
  if (!Array.isArray(rec.points) || rec.points.length > 6) return null;
  const points: DishLookPoint[] = [];
  for (const rawPoint of rec.points) {
    let x: unknown;
    let y: unknown;
    if (Array.isArray(rawPoint)) {
      if (rawPoint.length !== 2) return null;
      x = rawPoint[0];
      y = rawPoint[1];
    } else if (rawPoint && typeof rawPoint === 'object') {
      const p = rawPoint as Record<string, unknown>;
      for (const key of Object.keys(p)) {
        if (key !== 'x' && key !== 'y') return null;
      }
      x = p.x;
      y = p.y;
    } else {
      return null;
    }
    if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)) return null;
    if ((x as number) < 0 || (x as number) > 100 || (y as number) < 0 || (y as number) > 100) return null;
    points.push({ x: x as number, y: y as number });
  }
  return {
    plate: rec.plate as 0 | 1 | 2,
    pieces: rec.pieces as 4 | 6,
    mix: rec.mix as 0 | 1,
    browning: rec.browning as 0 | 1,
    water: rec.water as 0 | 1,
    points,
  };
}

// ───────────────────── §6.3 纯 reducer ─────────────────────

export interface KitchenCommandContext {
  readonly characterId: string;
  readonly commandId: string;
  readonly now: number;
  readonly newId: string;
  readonly petSpecies?: string;
}

export type KitchenCommandResult =
  | { readonly ok: true; readonly state: PhysicalInventoryState; readonly detail: Record<string, unknown> }
  | { readonly ok: false; readonly code: string };

function fail(code: string): KitchenCommandResult {
  return { ok: false, code };
}

function ensureEditableKitchen(state: PhysicalInventoryState): KitchenState | null {
  if (state.kitchenV1) return state.kitchenV1;
  if (state.stacks.some((s) => s.location.kind === 'kitchen_tray')) return null;
  const kitchen = defaultKitchenState();
  state.kitchenV1 = kitchen;
  return kitchen;
}

function validateMoveRecipeParam(raw: unknown): { ok: true; key: `home:${string}` | null } | { ok: false } {
  if (raw === undefined) return { ok: true, key: null };
  if (raw === null) return { ok: true, key: null };
  const key = normalizeHomeDishKey(raw);
  return key ? { ok: true, key } : { ok: false };
}

function trayReadyForSession(state: PhysicalInventoryState, session: KitchenSession): boolean {
  const info = trayInfoOf(state, session);
  if (!info) return false;
  if (session.mode !== 'create') {
    const dish = dishOfKey(session.recipeKey);
    return Boolean(dish && countsEqual(info.counts, positiveNeeds(dish)));
  }
  if (session.recipeKey) {
    const dish = dishOfKey(session.recipeKey);
    return Boolean(dish && countsEqual(info.counts, positiveNeeds(dish)));
  }
  return exactCreateKeys(info.counts).length > 0;
}

function parseReturnTarget(raw: unknown): StackLocation | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const keys = Object.keys(rec);
  if (rec.kind === 'home_container') {
    if (keys.some((k) => k !== 'kind' && k !== 'containerId')) return null;
    if (typeof rec.containerId !== 'string' || !(rec.containerId in HOME_CONTAINER_SPECS)) return null;
    return { kind: 'home_container', containerId: rec.containerId as HomeStorageContainerId };
  }
  if (rec.kind === 'bag') {
    if (keys.some((k) => k !== 'kind' && k !== 'bagId')) return null;
    if (!isKitchenId(rec.bagId)) return null;
    return { kind: 'bag', bagId: rec.bagId };
  }
  if (rec.kind === 'hand') {
    if (keys.some((k) => k !== 'kind' && k !== 'slot')) return null;
    if (rec.slot !== 'left_hand' && rec.slot !== 'right_hand') return null;
    return { kind: 'hand', slot: rec.slot };
  }
  return null;
}

/**
 * 纯 reducer：只接受经服务端权限/访问 ID 校验后的厨房命令；不处理 kitchen_access 与 consume_item。
 * 所有命令在克隆上完成全部校验后才提交，失败时返回原状态不变的错误码。
 */
export function applyKitchenCommand(
  state: PhysicalInventoryState,
  command: EconomyCommandPayload,
  ctx: KitchenCommandContext,
): KitchenCommandResult {
  if (!isKitchenId(ctx.characterId) || !isKitchenId(ctx.commandId) || !isNonNegSafeInt(ctx.now)) {
    return fail('INVALID_COMMAND');
  }
  const characterId = ctx.characterId;
  const cmdKind = (command as { kind?: unknown } | null)?.kind;
  if (typeof cmdKind !== 'string') return fail('INVALID_COMMAND');

  if (
    cmdKind === 'kitchen_take' ||
    cmdKind === 'kitchen_move' ||
    cmdKind === 'kitchen_return' ||
    cmdKind === 'cook_recipe' ||
    cmdKind === 'kitchen_deliver' ||
    cmdKind === 'kitchen_gift' ||
    cmdKind === 'kitchen_visit' ||
    cmdKind === 'bakery_personal_finish'
  ) {
    const integrity = checkTrayIntegrity(state);
    if (integrity) return fail(integrity);
  }

  switch (command.kind) {
    // ── 取一份原料入盘 ──
    case 'kitchen_take': {
      const cmd = command;
      if (!isKitchenId(cmd.sourceStackId)) return fail('INVALID_COMMAND');
      if (cmd.mode !== 'guide' && cmd.mode !== 'solo' && cmd.mode !== 'create') return fail('INVALID_COMMAND');
      const reqKeyRaw = cmd.recipeKey as unknown;
      let cmdKey: `home:${string}` | null = null;
      if (reqKeyRaw !== null) {
        const parsed = normalizeHomeDishKey(reqKeyRaw);
        if (!parsed) return fail('INVALID_COMMAND');
        cmdKey = parsed;
      }
      if (cmd.mode !== 'create' && cmdKey === null) return fail('INVALID_COMMAND');

      const session = state.kitchenV1?.session ?? null;
      if (!session) {
        if (cmd.sessionId !== undefined || cmd.rev !== undefined) return fail('KITCHEN_STALE');
      } else {
        if (cmd.sessionId === undefined || cmd.rev === undefined) return fail('KITCHEN_STALE');
        if (cmd.sessionId !== session.id || cmd.rev !== session.rev) return fail('KITCHEN_STALE');
        if (session.mode !== cmd.mode) return fail('WRONG_STEP');
        if (session.phase !== 'collect') return fail('WRONG_PLACE');
        if (session.anchor !== 'fridge') return fail('WRONG_PLACE');
        if (session.recipeKey !== cmdKey) return fail('WRONG_STEP');
      }

      const source = state.stacks.find((s) => s.stackId === cmd.sourceStackId);
      if (!source || source.ownerId !== characterId || source.itemKind !== 'pantry' || source.quantity <= 0) {
        return fail('WRONG_SOURCE');
      }
      const inLegalSource = kitchenSourceStacks(state, characterId).some((s) => s.stackId === source.stackId);
      if (!inLegalSource) return fail('WRONG_SOURCE');
      const skuDef = resolveSupermarketSku(source.sku);
      if (!skuDef) return fail('WRONG_SOURCE');
      const origin = trayOriginOf(source.location);
      if (!origin) return fail('WRONG_SOURCE');

      let trayCounts: Record<string, number> = {};
      let trayUnits = 0;
      let trayLines = 0;
      if (session) {
        const info = trayInfoOf(state, session);
        if (!info) return fail('INVALID_STATE');
        trayCounts = info.counts;
        trayUnits = info.units;
        trayLines = info.lineCount;
      }

      const newCounts = addCount(trayCounts, source.sku, 1);
      if (session && session.mode === 'create' && session.recipeKey) {
        const boundDish = dishOfKey(session.recipeKey);
        if (!boundDish || !countsSubset(newCounts, positiveNeeds(boundDish))) return fail('WRONG_SOURCE');
      } else if (session && session.mode !== 'create') {
        const dish = dishOfKey(session.recipeKey);
        if (!dish || !countsSubset(newCounts, positiveNeeds(dish))) return fail('WRONG_SOURCE');
      } else if (!session && cmd.mode !== 'create') {
        const dish = dishOfKey(cmdKey);
        if (!dish || !countsSubset(newCounts, positiveNeeds(dish))) return fail('WRONG_SOURCE');
      } else if (!session && cmd.mode === 'create' && cmdKey) {
        const boundDish = dishOfKey(cmdKey);
        if (!boundDish || !countsSubset(newCounts, positiveNeeds(boundDish))) return fail('WRONG_SOURCE');
      } else {
        // create / 自由模式：投料多重集必须仍是至少一道目录配方的子集（无候选则原物不动）
        if (!skuDef.tags.includes('cook_ingredient')) return fail('WRONG_SOURCE');
        if (createCandidateKeys(newCounts).length === 0) return fail('WRONG_SOURCE');
      }

      if (trayLines + 1 > KITCHEN_TRAY_MAX_SLOTS) return fail('NO_SPACE');
      const addUnits = sizeUnitsOfItem('pantry', source.sku);
      if (trayUnits + addUnits > KITCHEN_TRAY_MAX_UNITS) return fail('NO_SPACE');
      if (source.quantity > 1 && state.stacks.length >= MAX_STACKS) return fail('NO_SPACE');

      const next = clonePhysicalInventory(state);
      const kitchen = ensureEditableKitchen(next);
      if (!kitchen) return fail('INVALID_STATE');
      let nextSession: KitchenSession;
      if (session) {
        nextSession = kitchen.session!;
      } else {
        if (!isKitchenId(ctx.newId)) return fail('INVALID_COMMAND');
        nextSession = {
          id: ctx.newId,
          rev: 1,
          mode: cmd.mode,
          recipeKey: cmdKey,
          phase: 'collect',
          anchor: 'fridge',
          lines: [],
          createdAt: ctx.now,
        };
        kitchen.session = nextSession;
      }

      const nextSource = next.stacks.find((s) => s.stackId === source.stackId);
      if (!nextSource) return fail('WRONG_SOURCE');
      let trayStackId: string;
      let sourceRemaining: number;
      if (source.quantity <= 1) {
        trayStackId = source.stackId;
        sourceRemaining = 0;
        const moved: InventoryStack = {
          ...nextSource,
          location: { kind: 'kitchen_tray', sessionId: nextSession.id },
        };
        const idx = next.stacks.findIndex((s) => s.stackId === source.stackId);
        next.stacks[idx] = moved;
        if (source.location.kind === 'hand') {
          const slot = source.location.slot;
          const held = next.hands[slot];
          if (held?.kind === 'stack' && held.stackId === source.stackId) {
            next.hands[slot] = null;
          }
        }
      } else {
        const rawNewId = session ? ctx.newId : secondaryId(ctx.newId, '_stk');
        if (!isKitchenId(rawNewId)) return fail('INVALID_COMMAND');
        trayStackId = uniqueStackId(rawNewId, next);
        sourceRemaining = source.quantity - 1;
        const srcIdx = next.stacks.findIndex((s) => s.stackId === source.stackId);
        next.stacks[srcIdx] = { ...next.stacks[srcIdx], quantity: sourceRemaining };
        next.stacks.push({
          stackId: trayStackId,
          itemKind: 'pantry',
          sku: source.sku,
          quantity: 1,
          ownerId: characterId,
          location: { kind: 'kitchen_tray', sessionId: nextSession.id },
        });
      }

      const line: KitchenTrayLine = {
        stackId: trayStackId,
        origin: { ...origin } as KitchenTrayOrigin,
        originalStackId: source.stackId,
      };
      nextSession.lines = [...nextSession.lines, line];
      if (session) nextSession.rev += 1;
      next.revision += 1;
      return {
        ok: true,
        state: next,
        detail: {
          sessionId: nextSession.id,
          rev: nextSession.rev,
          trayStackId,
          sourceRemaining,
          mode: nextSession.mode,
          recipeKey: nextSession.recipeKey,
          phase: nextSession.phase,
          anchor: nextSession.anchor,
        },
      };
    }

    // ── 托盘移动：端起 / 放回备菜位 / 就位 ──
    case 'kitchen_move': {
      const cmd = command;
      if (!isKitchenId(cmd.sessionId) || !isPositiveSafeInt(cmd.rev)) return fail('INVALID_COMMAND');
      if (cmd.to !== 'hands' && cmd.to !== 'fridge' && cmd.to !== 'counter') return fail('INVALID_COMMAND');
      const recipeParam = validateMoveRecipeParam(cmd.recipeKey);
      if (!recipeParam.ok) return fail('INVALID_COMMAND');
      const session = state.kitchenV1?.session ?? null;
      if (!session || session.id !== cmd.sessionId || session.rev !== cmd.rev) return fail('KITCHEN_STALE');
      const info = trayInfoOf(state, session);
      if (!info) return fail('INVALID_STATE');

      const next = clonePhysicalInventory(state);
      const kitchen = ensureEditableKitchen(next);
      if (!kitchen) return fail('INVALID_STATE');
      const ns = kitchen.session!;

      if (cmd.to === 'hands') {
        if (ns.phase === 'prepared') return fail('WRONG_PLACE');
        if (ns.phase === 'collect') {
          if (ns.anchor !== 'hands' && ns.anchor !== 'fridge' && ns.anchor !== 'counter') return fail('WRONG_PLACE');
          if (ns.anchor !== 'hands' && !hasBothHandsFree(state)) return fail('NEED_BOTH_HANDS');
          if (!trayReadyForSession(state, ns)) return fail('NOT_ENOUGH_INGREDIENTS');
          if (recipeParam.key && ns.recipeKey && recipeParam.key !== ns.recipeKey) return fail('WRONG_STEP');
          if (recipeParam.key && !ns.recipeKey) return fail('WRONG_STEP');
          ns.anchor = 'hands';
          if (!state.hands.twoHandTool) {
            next.hands.left_hand = null;
            next.hands.right_hand = null;
          }
          next.hands.twoHandTool = { kind: 'tray', refId: ns.id, mapId: 'home' };
        } else if (ns.phase === 'cooked') {
          if (ns.anchor === 'hands') {
            next.hands.twoHandTool = { kind: 'tray', refId: ns.id, mapId: 'home' };
          } else {
            if (!hasBothHandsFree(state)) return fail('NEED_BOTH_HANDS');
            if (recipeParam.key && recipeParam.key !== ns.recipeKey) return fail('WRONG_STEP');
            next.hands.left_hand = null;
            next.hands.right_hand = null;
            next.hands.twoHandTool = { kind: 'tray', refId: ns.id, mapId: 'home' };
            ns.anchor = 'hands';
          }
        } else {
          return fail('WRONG_PLACE');
        }
        ns.rev += 1;
        next.revision += 1;
        return {
          ok: true,
          state: next,
          detail: {
            sessionId: ns.id,
            rev: ns.rev,
            anchor: ns.anchor,
            phase: ns.phase,
            mode: ns.mode,
            recipeKey: ns.recipeKey,
          },
        };
      }

      if (cmd.to === 'fridge') {
        if (recipeParam.key && recipeParam.key !== ns.recipeKey) return fail('WRONG_STEP');
        if (ns.phase === 'prepared' && ns.anchor === 'counter') {
          // 拿回备菜位：先撤销加工预览，再退回 collect
          ns.phase = 'collect';
        }
        if (next.hands.twoHandTool?.kind === 'tray' && next.hands.twoHandTool.refId === ns.id) {
          next.hands.twoHandTool = null;
        }
        ns.anchor = 'fridge';
        ns.rev += 1;
        next.revision += 1;
        return {
          ok: true,
          state: next,
          detail: {
            sessionId: ns.id,
            rev: ns.rev,
            anchor: ns.anchor,
            phase: ns.phase,
            mode: ns.mode,
            recipeKey: ns.recipeKey,
          },
        };
      }

      // cmd.to === 'counter'
      if (ns.phase === 'collect') {
        if (ns.anchor !== 'hands') return fail('WRONG_PLACE');
        let resolvedKey: `home:${string}` | null = null;
        if (ns.recipeKey !== null) {
          if (!isHomeDishKey(ns.recipeKey)) return fail('INVALID_STATE');
          resolvedKey = ns.recipeKey;
        }
        if (ns.mode === 'create') {
          const exact = exactCreateKeys(info.counts);
          if (recipeParam.key) {
            const dish = dishOfKey(recipeParam.key);
            if (!dish || !countsEqual(info.counts, positiveNeeds(dish))) return fail('NOT_ENOUGH_INGREDIENTS');
            if (!exact.includes(recipeParam.key)) return fail('WRONG_STEP');
            if (ns.recipeKey && recipeParam.key !== ns.recipeKey) return fail('WRONG_STEP');
            resolvedKey = recipeParam.key;
          } else if (ns.recipeKey) {
            const dish = dishOfKey(ns.recipeKey);
            if (!dish || !countsEqual(info.counts, positiveNeeds(dish))) return fail('NOT_ENOUGH_INGREDIENTS');
          } else {
            if (exact.length === 0) return fail('NOT_ENOUGH_INGREDIENTS');
            if (exact.length > 1) return fail('WRONG_STEP');
            resolvedKey = exact[0];
          }
        } else {
          if (!ns.recipeKey) return fail('WRONG_STEP');
          if (!isHomeDishKey(ns.recipeKey)) return fail('INVALID_STATE');
          if (recipeParam.key && recipeParam.key !== ns.recipeKey) return fail('WRONG_STEP');
          const dish = dishOfKey(ns.recipeKey);
          if (!dish || !countsEqual(info.counts, positiveNeeds(dish))) return fail('NOT_ENOUGH_INGREDIENTS');
          resolvedKey = ns.recipeKey;
        }
        if (next.hands.twoHandTool?.kind === 'tray' && next.hands.twoHandTool.refId === ns.id) {
          next.hands.twoHandTool = null;
        }
        ns.anchor = 'counter';
        ns.phase = 'prepared';
        ns.recipeKey = resolvedKey;
        ns.rev += 1;
        next.revision += 1;
        return {
          ok: true,
          state: next,
          detail: {
            sessionId: ns.id,
            rev: ns.rev,
            anchor: ns.anchor,
            phase: ns.phase,
            mode: ns.mode,
            recipeKey: ns.recipeKey,
          },
        };
      }
      if (ns.phase === 'prepared') {
        if (ns.anchor !== 'counter') return fail('WRONG_PLACE');
        if (recipeParam.key && recipeParam.key !== ns.recipeKey) return fail('WRONG_STEP');
        ns.rev += 1;
        next.revision += 1;
        return {
          ok: true,
          state: next,
          detail: {
            sessionId: ns.id,
            rev: ns.rev,
            anchor: ns.anchor,
            phase: ns.phase,
            mode: ns.mode,
            recipeKey: ns.recipeKey,
          },
        };
      }
      if (ns.phase === 'cooked') {
        if (recipeParam.key && recipeParam.key !== ns.recipeKey) return fail('WRONG_STEP');
        if (next.hands.twoHandTool?.kind === 'tray' && next.hands.twoHandTool.refId === ns.id) {
          next.hands.twoHandTool = null;
        }
        ns.anchor = 'counter';
        ns.rev += 1;
        next.revision += 1;
        return {
          ok: true,
          state: next,
          detail: {
            sessionId: ns.id,
            rev: ns.rev,
            anchor: ns.anchor,
            phase: ns.phase,
            mode: ns.mode,
            recipeKey: ns.recipeKey,
          },
        };
      }
      return fail('WRONG_PLACE');
    }

    // ── 退料 / 放回 ──
    case 'kitchen_return': {
      const cmd = command;
      if (!isKitchenId(cmd.sessionId) || !isPositiveSafeInt(cmd.rev)) return fail('INVALID_COMMAND');
      if (!Array.isArray(cmd.stackIds) || !Array.isArray(cmd.targets)) return fail('INVALID_COMMAND');
      if (cmd.stackIds.length < 1 || cmd.stackIds.length > KITCHEN_TRAY_MAX_SLOTS) return fail('INVALID_COMMAND');
      if (cmd.stackIds.length !== cmd.targets.length) return fail('INVALID_COMMAND');
      const session = state.kitchenV1?.session ?? null;
      if (!session || session.id !== cmd.sessionId || session.rev !== cmd.rev) return fail('KITCHEN_STALE');
      const parsedTargets: StackLocation[] = [];
      for (const raw of cmd.targets) {
        const target = parseReturnTarget(raw);
        if (!target) return fail('INVALID_COMMAND');
        parsedTargets.push(target);
      }
      const seen = new Set<string>();
      for (const id of cmd.stackIds) {
        if (!isKitchenId(id) || seen.has(id)) return fail('INVALID_COMMAND');
        seen.add(id);
      }
      const plan = buildKitchenReturnPlan(state, characterId, cmd.stackIds);
      if (!plan.ok) return fail(plan.code);
      for (let i = 0; i < parsedTargets.length; i++) {
        if (!sameLocation(parsedTargets[i], plan.targets[i])) return fail('WRONG_PLACE');
      }
      plan.next.revision = state.revision + 1;
      const remaining = plan.next.kitchenV1?.session ?? null;
      return {
        ok: true,
        state: plan.next,
        detail: {
          stackIds: [...cmd.stackIds],
          targets: plan.targets.map((t) => cloneLocation(t)),
          locations: plan.targets.map((t) => cloneLocation(t)),
          session: remaining ? { ...remaining, lines: remaining.lines.map((l) => ({ ...l, origin: { ...l.origin } })) } : null,
          rev: remaining ? remaining.rev : null,
        },
      };
    }

    // ── 成菜事务 ──
    case 'cook_recipe': {
      const rawCmd = command as unknown as Record<string, unknown>;
      if (
        rawCmd.sessionId === undefined ||
        rawCmd.rev === undefined ||
        rawCmd.look === undefined ||
        rawCmd.completedIds === undefined
      ) {
        return fail('UPDATE_REQUIRED');
      }
      const cmd = command as Extract<EconomyCommandPayload, { kind: 'cook_recipe' }>;
      if (!isKitchenId(cmd.sessionId) || !isPositiveSafeInt(cmd.rev) || typeof cmd.dishId !== 'string') {
        return fail('INVALID_COMMAND');
      }
      const dishKey = normalizeHomeDishKey(cmd.dishId);
      if (!dishKey) return fail('WRONG_STEP');
      const localDishId = localDishIdOf(dishKey);
      const dish = HOME_DISH_MAP.get(localDishId)!;
      const session = state.kitchenV1?.session ?? null;
      if (!session || session.id !== cmd.sessionId || session.rev !== cmd.rev) return fail('KITCHEN_STALE');
      if (session.phase !== 'prepared') return fail('WRONG_PLACE');
      if (session.anchor !== 'counter') return fail('WRONG_PLACE');
      if (!session.recipeKey || session.recipeKey !== dishKey) return fail('WRONG_STEP');
      const info = trayInfoOf(state, session);
      if (!info) return fail('INVALID_STATE');
      if (!countsEqual(info.counts, positiveNeeds(dish))) return fail('NOT_ENOUGH_INGREDIENTS');
      // 每格一件
      for (const line of session.lines) {
        const st = state.stacks.find((s) => s.stackId === line.stackId);
        if (!st || st.quantity !== 1) return fail('INVALID_STATE');
      }
      if (!Array.isArray(cmd.completedIds) || cmd.completedIds.length > 128) return fail('INVALID_COMMAND');
      for (const stepId of cmd.completedIds) {
        if (typeof stepId !== 'string' || stepId.length === 0 || stepId.length > 160) return fail('INVALID_COMMAND');
      }
      let stepsOk = false;
      try {
        stepsOk = validKitchenSteps(dishKey, cmd.completedIds);
      } catch {
        stepsOk = false;
      }
      if (!stepsOk) return fail('WRONG_STEP');
      const look = validateLook(cmd.look, dish);
      if (!look) return fail('INVALID_COMMAND');
      if (!isKitchenId(ctx.newId)) return fail('INVALID_COMMAND');
      if (state.stacks.some((s) => s.stackId === ctx.newId)) return fail('INVALID_COMMAND');
      if (state.kitchenV1?.works?.some((w) => w.workId === ctx.commandId)) return fail('REQUEST_ID_REUSED');

      const next = clonePhysicalInventory(state);
      const kitchen = ensureEditableKitchen(next);
      if (!kitchen) return fail('INVALID_STATE');
      const ns = kitchen.session!;
      const consumedIds = new Set(ns.lines.map((l) => l.stackId));
      next.stacks = next.stacks.filter((s) => !consumedIds.has(s.stackId));
      if (next.hands.twoHandTool?.kind === 'tray' && next.hands.twoHandTool.refId === ns.id) {
        next.hands.twoHandTool = null;
      }
      const outputId = ctx.newId;
      const workId = ctx.commandId;
      const storedLook = cloneDishLook(look);
      next.stacks.push({
        stackId: outputId,
        itemKind: 'treat',
        sku: localDishId,
        quantity: 1,
        ownerId: characterId,
        location: { kind: 'kitchen_tray', sessionId: ns.id },
        dishLook: { workId, look: cloneDishLook(look) },
      });
      ns.lines = [];
      ns.outputId = outputId;
      ns.phase = 'cooked';
      ns.anchor = 'counter';
      ns.rev += 1;

      if (!kitchen.counts || typeof kitchen.counts !== 'object') kitchen.counts = {};
      const prevCount = Math.max(
        Math.max(0, Math.trunc(Number(kitchen.counts[dishKey]) || 0)),
        next.completedHomeRecipes.includes(dishKey) ? 1 : 0,
      );
      const firstTime = prevCount === 0;
      kitchen.counts[dishKey] = Math.min(KITCHEN_COUNT_MAX, prevCount + 1);
      if (!next.completedHomeRecipes.includes(dishKey)) next.completedHomeRecipes.push(dishKey);
      const works = Array.isArray(kitchen.works) ? kitchen.works : [];
      kitchen.works = [...works, { workId, recipeKey: dishKey, at: ctx.now, look: cloneDishLook(storedLook) }].slice(-KITCHEN_WORKS_MAX);
      next.revision += 1;
      return {
        ok: true,
        state: next,
        detail: {
          dishId: localDishId,
          dishKey,
          recipeKey: dishKey,
          firstTime,
          outputId,
          workId,
          actualLocation: { kind: 'kitchen_tray', sessionId: ns.id },
          rev: ns.rev,
          domainEvent: {
            eventId: `ev:${ctx.commandId}:cook`,
            type: 'RecipeCompleted',
            recipeKey: dishKey,
            dishKey,
            dishId: localDishId,
            firstTime,
            workId,
            look: cloneDishLook(storedLook),
          },
        },
      };
    }

    // ── 成品落位（冰箱 / 餐桌 / 已装备包） ──
    case 'kitchen_deliver': {
      const cmd = command;
      if (!isKitchenId(cmd.sessionId) || !isPositiveSafeInt(cmd.rev) || !isKitchenId(cmd.outputId)) return fail('INVALID_COMMAND');
      const destRaw = cmd.dest as unknown;
      if (!destRaw || typeof destRaw !== 'object' || Array.isArray(destRaw)) return fail('INVALID_COMMAND');
      const destRec = destRaw as Record<string, unknown>;
      let targetLoc: StackLocation;
      if (destRec.kind === 'home_container') {
        if (destRec.containerId !== 'fridge' && destRec.containerId !== 'dining_table') return fail('INVALID_COMMAND');
        targetLoc = { kind: 'home_container', containerId: destRec.containerId };
      } else if (destRec.kind === 'bag') {
        if (!isKitchenId(destRec.bagId)) return fail('INVALID_COMMAND');
        targetLoc = { kind: 'bag', bagId: destRec.bagId };
      } else {
        return fail('INVALID_COMMAND');
      }
      const session = state.kitchenV1?.session ?? null;
      if (!session || session.id !== cmd.sessionId || session.rev !== cmd.rev) return fail('KITCHEN_STALE');
      if (session.phase !== 'cooked') return fail('WRONG_PLACE');
      if (!session.outputId || session.outputId !== cmd.outputId) return fail('WRONG_SOURCE');
      const output = state.stacks.find((s) => s.stackId === cmd.outputId);
      if (
        !output ||
        output.ownerId !== characterId ||
        output.itemKind !== 'treat' ||
        output.quantity !== 1 ||
        output.location.kind !== 'kitchen_tray' ||
        output.location.sessionId !== session.id
      ) {
        return fail('WRONG_SOURCE');
      }
      const units = sizeUnitsOfItem('treat', output.sku);
      if (targetLoc.kind === 'home_container') {
        const acc = containerAcceptsStack(targetLoc, output.itemKind, output.sku);
        if (!acc.ok) return fail('WRONG_PLACE');
        if (homeContainerFreeUnits(state, targetLoc.containerId) < units) return fail('NO_SPACE');
      } else if (targetLoc.kind === 'bag') {
        const bag = state.bags.find((b) => b.instanceId === targetLoc.bagId);
        if (!bag || bag.ownerId !== characterId || bag.location.kind !== 'equipped') return fail('WRONG_SOURCE');
        if (bagFreeUnits(state, targetLoc.bagId) < units) return fail('NO_SPACE');
      } else {
        return fail('WRONG_PLACE');
      }

      const next = clonePhysicalInventory(state);
      const outIdx = next.stacks.findIndex((s) => s.stackId === cmd.outputId);
      if (outIdx < 0) return fail('WRONG_SOURCE');
      const movedLocation = cloneLocation(targetLoc);
      next.stacks[outIdx] = { ...next.stacks[outIdx], location: movedLocation };
      if (next.hands.twoHandTool?.kind === 'tray' && next.hands.twoHandTool.refId === session.id) {
        next.hands.twoHandTool = null;
      }
      for (const slot of ['left_hand', 'right_hand'] as const) {
        const h = next.hands[slot];
        if (h?.kind === 'stack' && h.stackId === cmd.outputId) next.hands[slot] = null;
      }
      if (next.kitchenV1) next.kitchenV1.session = null;
      next.revision += 1;
      const remainingFree =
        targetLoc.kind === 'home_container'
          ? homeContainerFreeUnits(next, targetLoc.containerId)
          : bagFreeUnits(next, targetLoc.bagId);
      return {
        ok: true,
        state: next,
        detail: {
          outputId: cmd.outputId,
          actualLocation: cloneLocation(movedLocation),
          remainingFreeUnits: remainingFree,
          freeUnits: remainingFree,
          remainingCapacity: remainingFree,
          session: null,
        },
      };
    }

    // ── 赠餐（随身手交 / 到家用餐匹配邀请与餐桌） ──
    case 'kitchen_gift': {
      const cmd = command;
      if (!isKitchenId(cmd.stackId) || !isKitchenId(cmd.npcId)) return fail('INVALID_COMMAND');
      if (cmd.visitId !== undefined && !isKitchenId(cmd.visitId)) return fail('INVALID_COMMAND');
      if (!isKitchenMealContact(cmd.npcId)) return fail('WRONG_PLACE');
      const stack = state.stacks.find((s) => s.stackId === cmd.stackId);
      if (!stack || stack.ownerId !== characterId || stack.quantity <= 0) return fail('WRONG_SOURCE');
      if (stack.itemKind !== 'treat') return fail('WRONG_SOURCE');
      const dish = HOME_DISH_MAP.get(stack.sku);
      if (!dish || dish.category === 'pet') return fail('WRONG_SOURCE');

      let visitForPath: KitchenVisit | null = null;
      if (cmd.visitId !== undefined) {
        const visit = state.kitchenV1?.visit ?? null;
        if (!visit || visit.id !== cmd.visitId || visit.npcId !== cmd.npcId) return fail('WRONG_PLACE');
        if (visit.status !== 'seated' || visit.expiresAt <= ctx.now) return fail('WRONG_PLACE');
        if (stack.location.kind !== 'home_container' || stack.location.containerId !== 'dining_table') {
          return fail('WRONG_PLACE');
        }
        visitForPath = visit;
      } else {
        const loc = stack.location;
        if (loc.kind === 'hand') {
          if (state.hands.twoHandTool) return fail('WRONG_SOURCE');
          const holding = state.hands[loc.slot];
          if (holding?.kind !== 'stack' || holding.stackId !== stack.stackId) return fail('WRONG_SOURCE');
        } else if (loc.kind === 'bag') {
          const bag = state.bags.find((b) => b.instanceId === loc.bagId);
          if (!bag || bag.ownerId !== characterId || bag.location.kind !== 'equipped') return fail('WRONG_SOURCE');
        } else if (loc.kind === 'kitchen_tray') {
          const session = state.kitchenV1?.session;
          if (!session || loc.sessionId !== session.id) return fail('WRONG_SOURCE');
        } else {
          return fail('WRONG_SOURCE');
        }
      }

      const next = clonePhysicalInventory(state);
      const idx = next.stacks.findIndex((s) => s.stackId === cmd.stackId);
      if (idx < 0) return fail('WRONG_SOURCE');
      const cur = next.stacks[idx];
      let removed = false;
      if (cur.quantity <= 1) {
        next.stacks.splice(idx, 1);
        removed = true;
      } else {
        next.stacks[idx] = { ...cur, quantity: cur.quantity - 1 };
      }
      if (removed && cur.location.kind === 'hand') {
        const slot = cur.location.slot;
        const holding = next.hands[slot];
        if (holding?.kind === 'stack' && holding.stackId === cur.stackId) next.hands[slot] = null;
      }
      if (removed && cur.location.kind === 'kitchen_tray') {
        const session = next.kitchenV1?.session;
        if (session && session.id === cur.location.sessionId) {
          if (session.outputId === cur.stackId) {
            next.kitchenV1!.session = null;
            if (next.hands.twoHandTool?.kind === 'tray' && next.hands.twoHandTool.refId === session.id) {
              next.hands.twoHandTool = null;
            }
          } else {
            session.lines = session.lines.filter((l) => l.stackId !== cur.stackId);
          }
        }
      }
      let updatedVisit: KitchenVisit | null = next.kitchenV1?.visit ?? null;
      if (visitForPath) {
        const kitchen = ensureEditableKitchen(next);
        if (!kitchen) return fail('INVALID_STATE');
        updatedVisit = { ...visitForPath, status: 'served' };
        kitchen.visit = updatedVisit;
      }
      next.revision += 1;
      return {
        ok: true,
        state: next,
        detail: {
          consumed: 1,
          npcId: cmd.npcId,
          stackId: cmd.stackId,
          sku: cur.sku,
          visitId: cmd.visitId ?? null,
          visit: updatedVisit ? { ...updatedVisit } : null,
          domainEvent: {
            eventId: `ev:${ctx.commandId}:gift`,
            type: 'ItemGifted',
            npcId: cmd.npcId,
            stackId: cmd.stackId,
            sku: cur.sku,
            visitId: cmd.visitId ?? null,
          },
        },
      };
    }

    // ── 来客邀请（invite / cancel / arrive / leave） ──
    case 'kitchen_visit': {
      const cmd = command;
      if (cmd.op !== 'invite' && cmd.op !== 'cancel' && cmd.op !== 'arrive' && cmd.op !== 'leave') return fail('INVALID_COMMAND');
      if (!isKitchenId(cmd.npcId)) return fail('INVALID_COMMAND');
      if (cmd.op === 'invite') {
        if (cmd.visitId !== undefined) return fail('INVALID_COMMAND');
        if (!isKitchenMealContact(cmd.npcId)) return fail('WRONG_PLACE');
        const existing = state.kitchenV1?.visit ?? null;
        const active = existing && (existing.status !== 'invited' || existing.expiresAt > ctx.now);
        if (active) return fail('WRONG_PLACE');
        if (!isKitchenId(ctx.newId)) return fail('INVALID_COMMAND');
        const next = clonePhysicalInventory(state);
        const kitchen = ensureEditableKitchen(next);
        if (!kitchen) return fail('INVALID_STATE');
        const visit: KitchenVisit = {
          id: ctx.newId,
          npcId: cmd.npcId,
          status: 'invited',
          expiresAt: ctx.now + VISIT_TTL_MS,
        };
        kitchen.visit = visit;
        next.revision += 1;
        return {
          ok: true,
          state: next,
          detail: {
            visitId: visit.id,
            npcId: visit.npcId,
            status: visit.status,
            expiresAt: visit.expiresAt,
            visit: { ...visit },
          },
        };
      }
      if (!isKitchenId(cmd.visitId)) return fail('INVALID_COMMAND');
      const visit = state.kitchenV1?.visit ?? null;
      if (!visit || visit.id !== cmd.visitId || visit.npcId !== cmd.npcId) return fail('WRONG_PLACE');
      if (cmd.op === 'cancel') {
        // 已上桌（served）的来访只能 leave，不能当邀请取消；邀请中 / 已入座（含过期清理）可取消
        if (visit.status === 'served') return fail('WRONG_PLACE');
        const next = clonePhysicalInventory(state);
        const kitchen = ensureEditableKitchen(next);
        if (!kitchen) return fail('INVALID_STATE');
        kitchen.visit = null;
        next.revision += 1;
        return {
          ok: true,
          state: next,
          detail: {
            visitId: visit.id,
            npcId: visit.npcId,
            status: 'cancelled',
            expiresAt: visit.expiresAt,
            visit: null,
          },
        };
      }
      if (cmd.op === 'arrive') {
        if (!isKitchenMealContact(cmd.npcId)) return fail('WRONG_PLACE');
        if (visit.status !== 'invited') return fail('WRONG_PLACE');
        if (visit.expiresAt <= ctx.now) return fail('WRONG_PLACE');
        const next = clonePhysicalInventory(state);
        const kitchen = ensureEditableKitchen(next);
        if (!kitchen) return fail('INVALID_STATE');
        const seated: KitchenVisit = { ...visit, status: 'seated' };
        kitchen.visit = seated;
        next.revision += 1;
        return {
          ok: true,
          state: next,
          detail: {
            visitId: seated.id,
            npcId: seated.npcId,
            status: seated.status,
            expiresAt: seated.expiresAt,
            visit: { ...seated },
          },
        };
      }
      // leave
      if (visit.status !== 'seated' && visit.status !== 'served') return fail('WRONG_PLACE');
      const next = clonePhysicalInventory(state);
      const kitchen = ensureEditableKitchen(next);
      if (!kitchen) return fail('INVALID_STATE');
      kitchen.visit = null;
      next.revision += 1;
      return {
        ok: true,
        state: next,
        detail: {
          visitId: visit.id,
          npcId: visit.npcId,
          status: 'left',
          expiresAt: visit.expiresAt,
          visit: null,
        },
      };
    }

    // ── 个人烘焙普通面粉结算（只扣随身手持/装备包普通面粉） ──
    case 'bakery_personal_finish': {
      const cmd = command;
      if (typeof cmd.recipeId !== 'string') return fail('INVALID_COMMAND');
      // 用量与合法携带来源只取 shared/kitchen/bakerySources.ts 纯函数（与手机 / 面包房预检同源），不在这里重复库存筛选
      const flour = bakeryFlourSources(state, characterId, cmd.recipeId);
      if (flour.required < 0) return fail('WRONG_SOURCE');
      if (!Array.isArray(cmd.toppings) || cmd.toppings.length > 8) return fail('INVALID_COMMAND');
      for (const topping of cmd.toppings) {
        if (typeof topping !== 'string' || !isBakeryTopping(topping)) return fail('WRONG_SOURCE');
      }
      if (!Array.isArray(cmd.sourceLines) || cmd.sourceLines.length > 2) return fail('INVALID_COMMAND');
      const seenStacks = new Set<string>();
      const lines: Array<{ stackId: string; qty: 1 | 2 }> = [];
      let totalQty = 0;
      for (const rawLine of cmd.sourceLines) {
        if (!rawLine || typeof rawLine !== 'object' || Array.isArray(rawLine)) return fail('INVALID_COMMAND');
        const rec = rawLine as unknown as Record<string, unknown>;
        for (const k of Object.keys(rec)) {
          if (k !== 'stackId' && k !== 'qty') return fail('INVALID_COMMAND');
        }
        if (!isKitchenId(rec.stackId) || seenStacks.has(rec.stackId)) return fail('INVALID_COMMAND');
        if (rec.qty !== 1 && rec.qty !== 2) return fail('INVALID_COMMAND');
        const qty: 1 | 2 = rec.qty === 1 ? 1 : 2;
        seenStacks.add(rec.stackId);
        lines.push({ stackId: rec.stackId, qty });
        totalQty += qty;
      }
      if (flour.required === 0) {
        if (lines.length > 0 || totalQty > 0) return fail('WRONG_SOURCE');
      } else {
        if (lines.length === 0) return fail('NOT_ENOUGH_INGREDIENTS');
        if (totalQty < flour.required) return fail('NOT_ENOUGH_INGREDIENTS');
        if (totalQty > flour.required) return fail('WRONG_SOURCE');
      }
      // 逐行用同一纯函数做差量核对：只有真实计入 carried 的携带普通面粉栈（手槽与位置双向匹配、
      // 或本人已装备包）才会让 carried 减少；家中容器、未装备/他人包、假手位、托盘与非面粉栈差值均为 0。
      for (const line of lines) {
        const stack = state.stacks.find((s) => s.stackId === line.stackId);
        if (!stack) return fail('WRONG_SOURCE');
        const without = bakeryFlourSources(
          { ...state, stacks: state.stacks.filter((s) => s.stackId !== line.stackId) },
          characterId,
          cmd.recipeId,
        );
        if (flour.carried - without.carried <= 0) return fail('WRONG_SOURCE');
        if (stack.quantity < line.qty) return fail('NOT_ENOUGH_INGREDIENTS');
      }

      const next = clonePhysicalInventory(state);
      const consumed: Array<{ stackId: string; sku: string; qty: number }> = [];
      for (const line of lines) {
        const idx = next.stacks.findIndex((s) => s.stackId === line.stackId);
        if (idx < 0) return fail('WRONG_SOURCE');
        const cur = next.stacks[idx];
        const left = cur.quantity - line.qty;
        if (left <= 0) {
          next.stacks.splice(idx, 1);
          if (cur.location.kind === 'hand') {
            const slot = cur.location.slot;
            const holding = next.hands[slot];
            if (holding?.kind === 'stack' && holding.stackId === cur.stackId) next.hands[slot] = null;
          }
        } else {
          next.stacks[idx] = { ...cur, quantity: left };
        }
        consumed.push({ stackId: line.stackId, sku: 'flour', qty: line.qty });
      }
      next.revision += 1;
      return {
        ok: true,
        state: next,
        detail: {
          recipeId: cmd.recipeId,
          toppings: [...cmd.toppings],
          consumed,
          sourceLines: lines.map((l) => ({ stackId: l.stackId, qty: l.qty })),
          domainEvent: {
            eventId: `ev:${ctx.commandId}:bakery_personal`,
            type: 'RecipeCompleted',
            recipeKey: `bakery:${cmd.recipeId}`,
            recipeId: cmd.recipeId,
            toppings: [...cmd.toppings],
            firstTime: false,
            source: 'bakery_personal',
          },
        },
      };
    }

    // kitchen_access / consume_item 由服务端处理；这里明确拒绝，不产生“成功”假象
    default:
      return fail('INVALID_COMMAND');
  }
}
