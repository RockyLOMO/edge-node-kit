/**
 * 70 号 T7 / T8 / T9：星光时尚馆作品、七个岗位工单与服务器权威规则的共享纯逻辑。
 *
 * 零 DOM / 存储 / 网络 / Node 依赖：浏览器与服务端引用同一份命令白名单、岗位步骤、
 * 可满足的派单要求、步骤证据校验、每日工资上限与 GM fashion 设置解析。
 *
 * 六条权威命令（`8）：
 * - fashion_finish：成衣完成（扣随身材料、唯一 draftId、唯一余料）
 * - fashion_pet：余料转宠物配饰（校验当前真实宠物与未使用余料）
 * - issue_fashion_work：签发工单（唯一未结工单、服务端生成 jobId/seed/要求快照）
 * - advance_fashion_work：按步骤顺序推进（fromStage / stepId / sequence / evidence）
 * - complete_fashion_work：结算（仅 ready，一次工资，可写顾客穿搭证明）
 * - cancel_fashion_work：取消未结算工单（幂等读取终态）
 */

import {
  FASHION_COLOR_TAGS,
  FASHION_COLORS,
  FASHION_CUT_IDS,
  FASHION_EDGES,
  FASHION_FABRIC_IDS,
  FASHION_MATERIAL_IDS,
  FASHION_ORNAMENTS,
  FASHION_PATTERNS,
  designOf,
  fashionMaterialPrice,
  isFashionDesign,
  isFashionEdgeAllowed,
  isFashionFabricAllowed,
  isFashionMaterialPrice,
  isFashionPetKind,
  isFashionPieceId,
  type FashionDesign,
  type FashionMaterialId,
  type FashionPetKind,
} from '../actor/fashionDesign.ts';
import { Rng } from '../rng.ts';
import { FASHION_CUSTOMERS, FASHION_ROLE_IDS, type FashionRoleId } from './service-contracts.ts';
import {
  DEFAULT_FASHION_SETTINGS,
  DEFAULT_FASHION_WAGES,
  DEFAULT_FASHION_WEEKLY_THEMES,
  FASHION_THEME_IDS,
  GAME_SETTINGS_CONSTRAINTS,
  hasKeys,
  isFashionThemeId,
  type FashionSettings,
  type FashionThemeId,
  type GameSettings,
} from '../gm/gameSettings.ts';
import { TOWN_TIME_ZONE, VENUE_HOURS, localDateTime, type ShopHours } from '../clock/worldSchedule.ts';

// ───────────────────── 共享常量与设置 ─────────────────────

export const FASHION_COMMAND_KINDS = [
  'fashion_finish',
  'fashion_pet',
  'issue_fashion_work',
  'advance_fashion_work',
  'complete_fashion_work',
  'cancel_fashion_work',
] as const;
export type FashionCommandKind = (typeof FASHION_COMMAND_KINDS)[number];

export const FASHION_JOB_STAGES = [
  'issued',
  'active',
  'ready',
  'settling',
  'settled',
  'cancelled',
  'expired',
] as const;
export type FashionJobStage = (typeof FASHION_JOB_STAGES)[number];

export const FASHION_OPEN_JOB_STAGES = ['issued', 'active', 'ready'] as const;

export function isOpenFashionJobStage(stage: unknown): stage is 'issued' | 'active' | 'ready' {
  return stage === 'issued' || stage === 'active' || stage === 'ready';
}

export function isFashionJobStage(value: unknown): value is FashionJobStage {
  return typeof value === 'string' && (FASHION_JOB_STAGES as readonly string[]).includes(value);
}

/** 签发后 30 个服务器真实分钟超时 */
export const FASHION_JOB_TTL_MS = 30 * 60_000;
/** 搭配/设计顾客穿搭证明持续 24 个服务器小时 */
export const FASHION_PROOF_TTL_MS = 24 * 60 * 60_000;
/** 每角色每个上海自然日前 10 笔有工资 */
export const FASHION_DAILY_PAID_LIMIT = 10;
/** 每角色每个上海自然日工资总额封顶 50 币 */
export const FASHION_DAILY_WAGE_CAP = 50;
export const FASHION_WAGE_MIN = GAME_SETTINGS_CONSTRAINTS.minWage;
export const FASHION_WAGE_MAX = GAME_SETTINGS_CONSTRAINTS.maxWage;

/** 兼容旧导入名：默认值唯一来源 shared/gm/gameSettings.ts */
export const FASHION_DEFAULT_WAGES = DEFAULT_FASHION_WAGES;
export const FASHION_DEFAULT_MATERIAL_PRICES = DEFAULT_FASHION_SETTINGS.materialPrices;
/** 原十个挑战主题（共享主题表前 10 项） */
export const FASHION_ORIGINAL_THEME_IDS: readonly FashionThemeId[] = FASHION_THEME_IDS.slice(0, 10);
/** 全部可选用主题（共享主题表别名） */
export const FASHION_WEEKLY_THEME_IDS: readonly FashionThemeId[] = FASHION_THEME_IDS;
export const FASHION_DEFAULT_WEEKLY_THEMES: readonly FashionThemeId[] = DEFAULT_FASHION_WEEKLY_THEMES;
export const FASHION_DEFAULT_WEEKEND_SHOW_MINUTE = DEFAULT_FASHION_SETTINGS.weekendShowMinute;

export type { FashionSettings };
export { isFashionThemeId };

export function isFashionRoleId(value: unknown): value is FashionRoleId {
  return typeof value === 'string' && (FASHION_ROLE_IDS as readonly string[]).includes(value);
}

export type FashionCustomerId = (typeof FASHION_CUSTOMERS)[number];

export function isFashionCustomerId(value: unknown): value is FashionCustomerId {
  return typeof value === 'string' && (FASHION_CUSTOMERS as readonly string[]).includes(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isIntInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/** 直接读取已由 shared/gm/gameSettings.ts 严格校验的 FashionSettings；仅缺省时用共享默认值。 */
export function resolveFashionSettings(settings: GameSettings | null | undefined): FashionSettings {
  return settings?.fashion ?? DEFAULT_FASHION_SETTINGS;
}

export function isFashionMaterialPriceOverrideValid(overrides: unknown): boolean {
  if (!hasKeys(overrides, FASHION_MATERIAL_IDS)) return false;
  const values = overrides;
  return FASHION_MATERIAL_IDS.every((id) => isFashionMaterialPrice(values[id]));
}

export function fashionMaterialPriceWithSettings(
  id: FashionMaterialId,
  settings: FashionSettings,
): number {
  return fashionMaterialPrice(id, settings.materialPrices);
}

/** 每日工资纯规则：前 10 笔有工资、总额封顶 50、取 min(岗位工资, 剩余额度) */
export function fashionPayableWage(baseWage: number, dailyPaidCount: number, dailyPaidTotal: number): number {
  const wage = typeof baseWage === 'number' && Number.isFinite(baseWage) && baseWage > 0
    ? Math.min(FASHION_WAGE_MAX, Math.floor(baseWage))
    : 0;
  const count = typeof dailyPaidCount === 'number' && Number.isFinite(dailyPaidCount)
    ? Math.max(0, Math.trunc(dailyPaidCount))
    : 0;
  const total = typeof dailyPaidTotal === 'number' && Number.isFinite(dailyPaidTotal)
    ? Math.max(0, Math.trunc(dailyPaidTotal))
    : 0;
  if (count >= FASHION_DAILY_PAID_LIMIT) return 0;
  const remaining = Math.max(0, FASHION_DAILY_WAGE_CAP - total);
  return Math.min(wage, remaining);
}

export interface FashionDailyQuota {
  readonly paidCount: number;
  readonly paidTotal: number;
  readonly remainingPaidJobs: number;
  readonly remainingWage: number;
}

export function fashionDailyQuota(dailyPaidCount: number, dailyPaidTotal: number): FashionDailyQuota {
  const count = typeof dailyPaidCount === 'number' && Number.isFinite(dailyPaidCount)
    ? Math.max(0, Math.trunc(dailyPaidCount))
    : 0;
  const total = typeof dailyPaidTotal === 'number' && Number.isFinite(dailyPaidTotal)
    ? Math.max(0, Math.trunc(dailyPaidTotal))
    : 0;
  return {
    paidCount: count,
    paidTotal: total,
    remainingPaidJobs: Math.max(0, FASHION_DAILY_PAID_LIMIT - count),
    remainingWage: Math.max(0, FASHION_DAILY_WAGE_CAP - total),
  };
}

function fashionSettingsFrom(settings: GameSettings | FashionSettings | null | undefined): FashionSettings {
  if (!settings) return DEFAULT_FASHION_SETTINGS;
  return 'fashion' in settings ? settings.fashion : settings;
}

/** 周一索引 0 的当前周主题（来自实际 settings.fashion.weeklyThemes） */
export function fashionWeeklyTheme(nowMs: number, settings: GameSettings | FashionSettings | null | undefined): string {
  const resolved = fashionSettingsFrom(settings);
  const { weekday } = localDateTime(nowMs, TOWN_TIME_ZONE);
  return resolved.weeklyThemes[(weekday + 6) % 7];
}

export function fashionShowWindow(hours: ShopHours, start: number) {
  const end = start + 15;
  return { end, fits: start >= hours.openMinute && end <= hours.closeMinute };
}

export interface FashionStageProgramme {
  readonly theme: string;
  readonly session: string;
  readonly weekend: boolean;
  readonly playable: boolean;
  readonly cancelled: boolean;
  readonly audience: boolean;
  readonly performing: boolean;
  readonly startMinute: number;
  readonly endMinute: number;
}

/** 周末演出窗口：周六日 startMinute 开场、+15 分钟结束，整场必须落在营业时间内 */
export function fashionStageProgramme(nowMs: number, settings: GameSettings | null | undefined): FashionStageProgramme {
  const resolved = resolveFashionSettings(settings);
  const hours: ShopHours = settings?.hours?.boutique ?? VENUE_HOURS.boutique;
  const { weekday, minuteOfDay, dateKey } = localDateTime(nowMs, TOWN_TIME_ZONE);
  const start = resolved.weekendShowMinute;
  const { end, fits } = fashionShowWindow(hours, start);
  const weekend = weekday === 6 || weekday === 0;
  const playable = weekend && fits;
  return {
    theme: resolved.weeklyThemes[(weekday + 6) % 7],
    session: `${dateKey}/${start}`,
    weekend,
    playable,
    cancelled: weekend && !playable,
    audience: playable && minuteOfDay >= start - 10 && minuteOfDay < end,
    performing: playable && minuteOfDay >= start && minuteOfDay < end,
    startMinute: start,
    endMinute: end,
  };
}

// ───────────────────── 权威店内目录（真实 game/public/content/items.json 子集） ─────────────────────

export interface FashionCatalogItem {
  readonly id: string;
  readonly slot: string;
  readonly price: number;
  readonly tags: readonly string[];
}

/** 经过核对的在售/样衣真实物品目录；确定性排序，不生成全量参数目录 */
export const FASHION_BOUTIQUE_CATALOG: readonly FashionCatalogItem[] = Object.freeze([
  { id: 'bottom_academy_pleats', slot: 'bottom', price: 0, tags: ['pink'] },
  { id: 'bottom_plaid_kilt', slot: 'bottom', price: 12, tags: ['pink'] },
  { id: 'bottom_plaid_kilt_p02', slot: 'bottom', price: 12, tags: ['purple'] },
  { id: 'crown_bow', slot: 'crown', price: 0, tags: ['pink'] },
  { id: 'crown_gold', slot: 'crown', price: 0, tags: ['gold'] },
  { id: 'dress_berry', slot: 'dress', price: 28, tags: ['red'] },
  { id: 'dress_blue', slot: 'dress', price: 0, tags: ['blue', 'star'] },
  { id: 'dress_green', slot: 'dress', price: 15, tags: ['green'] },
  { id: 'dress_orange', slot: 'dress', price: 18, tags: ['orange'] },
  { id: 'dress_pink', slot: 'dress', price: 0, tags: ['pink'] },
  { id: 'dress_purple', slot: 'dress', price: 15, tags: ['purple'] },
  { id: 'dress_red', slot: 'dress', price: 15, tags: ['red'] },
  { id: 'dress_white', slot: 'dress', price: 25, tags: ['white'] },
  { id: 'shoes_glass', slot: 'shoes', price: 12, tags: ['blue', 'white', 'ocean'] },
  { id: 'shoes_pink', slot: 'shoes', price: 0, tags: ['pink'] },
  { id: 'shoes_ribbon', slot: 'shoes', price: 16, tags: ['pink', 'birthday'] },
  { id: 'shoes_white', slot: 'shoes', price: 0, tags: ['white'] },
  { id: 'socks_pink', slot: 'socks', price: 4, tags: ['pink'] },
  { id: 'socks_white', slot: 'socks', price: 3, tags: ['white'] },
  { id: 'top_plain_star', slot: 'top', price: 0, tags: ['pink', 'star'] },
  { id: 'top_plain_star_p02', slot: 'top', price: 10, tags: ['purple', 'star'] },
  { id: 'top_plain_star_p03', slot: 'top', price: 10, tags: ['blue', 'star'] },
  { id: 'top_plain_star_p04', slot: 'top', price: 10, tags: ['green', 'star'] },
].map((item) => Object.freeze({ ...item, tags: Object.freeze([...item.tags]) })));

export const FASHION_BOUTIQUE_ITEM_MAP: ReadonlyMap<string, FashionCatalogItem> = new Map(
  FASHION_BOUTIQUE_CATALOG.map((item) => [item.id, item]),
);

export function fashionBoutiqueItem(id: unknown): FashionCatalogItem | undefined {
  return typeof id === 'string' ? FASHION_BOUTIQUE_ITEM_MAP.get(id) : undefined;
}

export const FASHION_PHOTO_BACKGROUNDS: readonly string[] = Object.freeze([
  'bakery', 'candy_shop', 'castle', 'garden', 'gift_room', 'moon_garden',
  'pet_meadow', 'rainbow', 'rainbow_park', 'seaside', 'snow_castle', 'starry',
]);
export const FASHION_PHOTO_PROPS: readonly string[] = Object.freeze(['balloons', 'bouquet', 'chair']);
export const FASHION_STYLIST_BUDGET = 90;
export const FASHION_CONFIRM_ACTION_INDEX = 0;

const COLOR_TAG_SET = new Set<string>(FASHION_COLOR_TAGS);
const SORTED_CUSTOMERS: readonly FashionCustomerId[] = Object.freeze(
  [...FASHION_CUSTOMERS].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
);

export function fashionStylistPriceCap(slot: string): number {
  if (slot === 'dress' || slot === 'top' || slot === 'bottom') return 30;
  if (slot === 'bag' || slot === 'wand') return 26;
  return 24;
}

function itemColorTags(item: FashionCatalogItem): string[] {
  return item.tags.filter((tag) => COLOR_TAG_SET.has(tag));
}

export function fashionStylistOutfitValid(ids: readonly string[]): boolean {
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 3) return false;
  const seen = new Set<string>();
  const slots = new Set<string>();
  let hasDress = false;
  let hasSeparate = false;
  for (const id of ids) {
    if (seen.has(id)) return false;
    const item = fashionBoutiqueItem(id);
    if (!item) return false;
    seen.add(id);
    if (item.slot === 'dress') hasDress = true;
    if (item.slot === 'top' || item.slot === 'bottom') hasSeparate = true;
    if (slots.has(item.slot)) return false;
    slots.add(item.slot);
    if (item.price > fashionStylistPriceCap(item.slot)) return false;
  }
  return !(hasDress && hasSeparate);
}

// ───────────────────── 共享要求、进度与结果类型 ─────────────────────

export type FashionRoleKind = 'guide' | 'stylist' | 'cashier' | 'stock' | 'pack' | 'photographer' | 'designer';

export const FASHION_ROLE_KINDS: Readonly<Record<FashionRoleId, FashionRoleKind>> = Object.freeze({
  boutique_guide: 'guide',
  boutique_stylist: 'stylist',
  boutique_cashier: 'cashier',
  boutique_stock: 'stock',
  boutique_pack: 'pack',
  boutique_photographer: 'photographer',
  boutique_designer: 'designer',
});

export const FASHION_ROLE_BY_KIND: Readonly<Record<FashionRoleKind, FashionRoleId>> = Object.freeze({
  guide: 'boutique_guide',
  stylist: 'boutique_stylist',
  cashier: 'boutique_cashier',
  stock: 'boutique_stock',
  pack: 'boutique_pack',
  photographer: 'boutique_photographer',
  designer: 'boutique_designer',
});

export function fashionRoleKind(role: FashionRoleId): FashionRoleKind {
  return FASHION_ROLE_KINDS[role];
}

export interface FashionCondition {
  readonly slot: string;
  readonly color: string;
}

export interface FashionGuideRequirements {
  readonly kind: 'guide';
  readonly level: 1 | 2 | 3;
  readonly customerId: FashionCustomerId;
  readonly condition: FashionCondition;
  readonly roomIndex: number;
}

export interface FashionStylistRequirements {
  readonly kind: 'stylist';
  readonly level: 1 | 2 | 3;
  readonly customerId: FashionCustomerId;
  readonly conditions: readonly FashionCondition[];
  readonly itemCount: number;
  readonly budget: number;
  readonly roomIndex: number;
}

export interface FashionCashierGoodsLine {
  readonly itemId: string;
  readonly price: number;
  readonly qty: number;
}

export interface FashionCashierRequirements {
  readonly kind: 'cashier';
  readonly level: 1 | 2 | 3;
  readonly customerId: FashionCustomerId;
  readonly goods: readonly FashionCashierGoodsLine[];
  readonly total: number;
  readonly paid: number;
  readonly change: number;
}

export interface FashionStockHook {
  readonly hook: 0 | 1 | 2;
  readonly itemId: string;
}

export interface FashionStockRequirements {
  readonly kind: 'stock';
  readonly level: 1 | 2 | 3;
  readonly customerId: FashionCustomerId;
  readonly hooks: readonly FashionStockHook[];
}

export interface FashionPackRequirements {
  readonly kind: 'pack';
  readonly level: 1 | 2 | 3;
  readonly customerId: FashionCustomerId;
  readonly itemId: string;
  readonly actions: readonly string[];
}

export interface FashionPhotographerRequirements {
  readonly kind: 'photographer';
  readonly level: 1 | 2 | 3;
  readonly customerId: FashionCustomerId;
  readonly theme: string;
  readonly backgroundId: string;
  readonly backgroundIndex: number;
  readonly propId: string;
  readonly propIndex: number;
  readonly markerIndex: number;
}

export interface FashionDesignerRequirements {
  readonly kind: 'designer';
  readonly level: 1 | 2 | 3;
  readonly customerId: FashionCustomerId;
  readonly design: FashionDesign;
  readonly roomIndex: number;
}

export type FashionJobRequirements =
  | FashionGuideRequirements
  | FashionStylistRequirements
  | FashionCashierRequirements
  | FashionStockRequirements
  | FashionPackRequirements
  | FashionPhotographerRequirements
  | FashionDesignerRequirements;

export type FashionCustomerLook =
  | { readonly kind: 'stylist'; readonly itemIds: string[]; readonly summary: string }
  | { readonly kind: 'designer'; readonly design: FashionDesign; readonly summary: string };

export interface FashionCompletedStep {
  readonly stepId: string;
  readonly sequence: number;
}

export interface FashionJobProgress {
  readonly completed: readonly FashionCompletedStep[];
  readonly selectedItemIds?: readonly string[];
  readonly design?: FashionDesign;
  readonly customerLook?: FashionCustomerLook;
}

export interface FashionJobResult {
  readonly settled: true;
  readonly wage: number;
  readonly requestedWage: number;
  readonly dayKey: string;
  readonly customerLook: FashionCustomerLook | null;
  readonly proof: { readonly npcId: string; readonly role: FashionRoleId; readonly expiresAtMs: number } | null;
  readonly evidenceKey: string;
  readonly settledAtMs: number;
  readonly operationId: string;
}

export interface FashionJob {
  readonly jobId: string;
  readonly role: FashionRoleId;
  readonly customerId: FashionCustomerId;
  readonly stage: FashionJobStage;
  readonly sequence: number;
  readonly steps: string[];
  readonly requirements: FashionJobRequirements;
  readonly expiresAtMs: number;
  readonly wage: number;
  readonly seed: string;
  readonly requestId: string;
  readonly level: 1 | 2 | 3;
  readonly issuedAtMs: number;
  readonly updatedAtMs: number;
  readonly completedAtMs: number | null;
  readonly progress: FashionJobProgress;
  readonly result: FashionJobResult | null;
  readonly paidWage: number;
  readonly settledCommandId: string | null;
}

export interface FashionNpcProof {
  readonly characterId: string;
  readonly npcId: string;
  readonly role: FashionRoleId;
  readonly jobId: string;
  readonly look: FashionCustomerLook;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
}

export interface FashionFinishSource {
  readonly stackId: string;
  readonly quantity: number;
}

export interface FashionFinishCommand {
  readonly kind: 'fashion_finish';
  readonly draftId: string;
  readonly design: FashionDesign;
  readonly sources: readonly FashionFinishSource[];
  readonly wrap?: boolean;
}

export interface FashionPetCommand {
  readonly kind: 'fashion_pet';
  readonly pieceId: string;
  readonly petKind: FashionPetKind;
}

export interface IssueFashionWorkCommand {
  readonly kind: 'issue_fashion_work';
  readonly role: FashionRoleId;
  readonly requestId: string;
}

/** 证据：当前角色允许的真实商品 ID 数组、答案/动作索引数字、或版型六项参数 */
export type FashionEvidence = readonly string[] | number | FashionDesign;

export interface AdvanceFashionWorkCommand {
  readonly kind: 'advance_fashion_work';
  readonly jobId: string;
  readonly fromStage: FashionJobStage;
  readonly stepId: string;
  readonly sequence: number;
  readonly evidence: FashionEvidence;
}

export interface CompleteFashionWorkCommand {
  readonly kind: 'complete_fashion_work';
  readonly jobId: string;
}

export interface CancelFashionWorkCommand {
  readonly kind: 'cancel_fashion_work';
  readonly jobId: string;
}

export type FashionCommand =
  | FashionFinishCommand
  | FashionPetCommand
  | IssueFashionWorkCommand
  | AdvanceFashionWorkCommand
  | CompleteFashionWorkCommand
  | CancelFashionWorkCommand;

// ───────────────────── 数据驱动的七个岗位步骤 ─────────────────────

export type FashionStepEvidenceKind = 'item_ids' | 'answer' | 'design' | 'action';
export type FashionWorkStepKind = 'move' | 'pick' | 'operate' | 'verify' | 'deliver';

export interface FashionWorkStepDef {
  readonly id: string;
  readonly kind: FashionWorkStepKind;
  readonly evidenceKind: FashionStepEvidenceKind;
  readonly labelEn: string;
  readonly labelZh: string;
  /** 设计稿分区 / 站位提示（真实场景再映射到具体锚点） */
  readonly station: string;
  /** 固定动作步骤要求的动作索引；动态动作步骤（按要求的房间/背景）由要求快照校验 */
  readonly actionIndex?: number;
}

export interface FashionRoleWorkDef {
  readonly role: FashionRoleId;
  readonly kind: FashionRoleKind;
  readonly labelEn: string;
  readonly labelZh: string;
  readonly defaultWage: number;
  readonly steps: readonly FashionWorkStepDef[];
}

function step(
  id: string,
  kind: FashionWorkStepKind,
  evidenceKind: FashionStepEvidenceKind,
  labelEn: string,
  labelZh: string,
  station: string,
  actionIndex?: number,
): FashionWorkStepDef {
  return Object.freeze({
    id, kind, evidenceKind, labelEn, labelZh, station,
    ...(actionIndex !== undefined ? { actionIndex } : {}),
  });
}

export const FASHION_ROLE_WORK_DEFS: Readonly<Record<FashionRoleId, FashionRoleWorkDef>> = Object.freeze({
  boutique_guide: Object.freeze({
    role: 'boutique_guide',
    kind: 'guide',
    labelEn: 'Guide',
    labelZh: '导购',
    defaultWage: FASHION_DEFAULT_WAGES.boutique_guide,
    steps: Object.freeze([
      step('choose_item', 'pick', 'item_ids', 'Find the right piece', '找到合适的衣服', 'Z02/Z03'),
      step('hang_in_room', 'deliver', 'action', 'Hang it in the fitting room', '挂进指定试衣间', 'Z07'),
    ]),
  }),
  boutique_stylist: Object.freeze({
    role: 'boutique_stylist',
    kind: 'stylist',
    labelEn: 'Stylist',
    labelZh: '搭配',
    defaultWage: FASHION_DEFAULT_WAGES.boutique_stylist,
    steps: Object.freeze([
      step('choose_outfit', 'pick', 'item_ids', 'Find the outfit', '挑选搭配', 'Z02–Z06'),
      step('try_on_customer', 'operate', 'action', 'Try it on with the customer', '请顾客试穿', 'Z07'),
      step('confirm_look', 'verify', 'action', 'Confirm the look', '确认搭配', 'Z07', FASHION_CONFIRM_ACTION_INDEX),
    ]),
  }),
  boutique_cashier: Object.freeze({
    role: 'boutique_cashier',
    kind: 'cashier',
    labelEn: 'Cashier',
    labelZh: '收银',
    defaultWage: FASHION_DEFAULT_WAGES.boutique_cashier,
    steps: Object.freeze([
      step('scan_items', 'operate', 'item_ids', 'Scan each item', '逐件扫码', 'Z12'),
      step('quote_total', 'verify', 'answer', 'Say the total', '报总价', 'Z12'),
      step('collect_payment', 'operate', 'answer', 'Take the payment', '收款', 'Z12'),
      step('make_change', 'deliver', 'answer', 'Give change and receipt', '找零并递票', 'Z12'),
    ]),
  }),
  boutique_stock: Object.freeze({
    role: 'boutique_stock',
    kind: 'stock',
    labelEn: 'Stock clerk',
    labelZh: '理货',
    defaultWage: FASHION_DEFAULT_WAGES.boutique_stock,
    steps: Object.freeze([
      step('receive_cart', 'move', 'action', 'Take the cart', '接车', 'Z13', 0),
      step('hang_hooks', 'operate', 'item_ids', 'Hang three icons on the hooks', '按图标挂好三个空钩', 'Z13 rack'),
      step('return_cart', 'deliver', 'action', 'Push the cart back', '推回仓库', 'Z13', 1),
    ]),
  }),
  boutique_pack: Object.freeze({
    role: 'boutique_pack',
    kind: 'pack',
    labelEn: 'Gift wrapper',
    labelZh: '包装',
    defaultWage: FASHION_DEFAULT_WAGES.boutique_pack,
    steps: Object.freeze([
      step('fold_left_sleeve', 'operate', 'action', 'Fold the left sleeve', '折左袖', 'Z12', 0),
      step('fold_right_sleeve', 'operate', 'action', 'Fold the right sleeve', '折右袖', 'Z12', 1),
      step('fold_hem', 'operate', 'action', 'Fold the hem', '折下摆', 'Z12', 2),
      step('wrap_tissue', 'operate', 'action', 'Wrap it in tissue paper', '覆上包装纸', 'Z12', 3),
      step('bag_item', 'operate', 'action', 'Put it in the bag', '装袋', 'Z12', 4),
      step('tie_ribbon', 'operate', 'action', 'Tie the ribbon', '拉紧丝带', 'Z12', 5),
      step('hand_to_customer', 'deliver', 'action', 'Hand it to the customer', '递给顾客', 'Z12', 6),
    ]),
  }),
  boutique_photographer: Object.freeze({
    role: 'boutique_photographer',
    kind: 'photographer',
    labelEn: 'Photographer',
    labelZh: '摄影',
    defaultWage: FASHION_DEFAULT_WAGES.boutique_photographer,
    steps: Object.freeze([
      step('choose_background', 'pick', 'action', 'Choose the background', '选择背景', 'Z10'),
      step('place_prop', 'operate', 'action', 'Place the prop', '摆放道具', 'Z10'),
      step('align_marker', 'operate', 'action', 'Align on the marker', '对准站位标记', 'Z10'),
      step('take_photo', 'deliver', 'action', 'Take and deliver one photo', '倒计时拍摄并交付', 'Z10', 0),
    ]),
  }),
  boutique_designer: Object.freeze({
    role: 'boutique_designer',
    kind: 'designer',
    labelEn: 'Designer',
    labelZh: '设计',
    defaultWage: FASHION_DEFAULT_WAGES.boutique_designer,
    steps: Object.freeze([
      step('make_design', 'operate', 'design', 'Make the design with shop materials', '用店料完成指定设计', 'Z09'),
      step('fit_customer', 'operate', 'action', 'Try it on the customer', '请顾客试穿', 'Z07'),
      step('hand_to_customer', 'deliver', 'action', 'Hand it to the customer', '交给顾客', 'Z07', FASHION_CONFIRM_ACTION_INDEX),
    ]),
  }),
});

export function fashionRoleSteps(role: FashionRoleId): readonly FashionWorkStepDef[] {
  return FASHION_ROLE_WORK_DEFS[role]?.steps ?? [];
}

export function fashionRoleStepIds(role: FashionRoleId): string[] {
  return fashionRoleSteps(role).map((s) => s.id);
}

export function fashionRoleDefaultWage(role: FashionRoleId): number {
  return FASHION_DEFAULT_WAGES[role];
}

// ───────────────────── 命令与要求严格白名单校验 ─────────────────────

const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const STEP_ID_RE = /^[a-z][a-z0-9_]{0,39}$/;

function isIdString(value: unknown): value is string {
  return typeof value === 'string' && ID_RE.test(value);
}

function hasExactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  if (!required.every((k) => Object.hasOwn(value, k))) return false;
  return Object.keys(value).every((k) => required.includes(k) || optional.includes(k));
}

function validEvidenceShape(value: unknown): value is FashionEvidence {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 && value <= 100_000;
  if (Array.isArray(value)) {
    return value.length >= 1 && value.length <= 10
      && value.every((v) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(v));
  }
  return isFashionDesign(value);
}

export type FashionCommandValidation =
  | { readonly ok: true; readonly command: FashionCommand }
  | { readonly ok: false; readonly error: string };

/** 严格字段白名单：未知字段、越界枚举、非法数量与非法证据类型一律拒绝 */
export function validateFashionCommandShape(raw: unknown): FashionCommandValidation {
  if (!isPlainRecord(raw)) return { ok: false, error: '缺少合法的时尚馆命令' };
  const kind = raw.kind;
  if (typeof kind !== 'string' || !(FASHION_COMMAND_KINDS as readonly string[]).includes(kind)) {
    return { ok: false, error: '未知的时尚馆命令' };
  }
  switch (kind) {
    case 'fashion_finish': {
      if (!hasExactKeys(raw, ['kind', 'draftId', 'design', 'sources'], ['wrap'])) {
        return { ok: false, error: 'fashion_finish 字段不合法' };
      }
      if (!isIdString(raw.draftId)) return { ok: false, error: 'draftId 不合法' };
      if (!isFashionDesign(raw.design)) return { ok: false, error: 'design 不合法或违反面料/边缘禁配' };
      if (raw.wrap !== undefined && typeof raw.wrap !== 'boolean') return { ok: false, error: 'wrap 必须是布尔值' };
      const sources = raw.sources;
      if (!Array.isArray(sources) || sources.length === 0 || sources.length > 12) {
        return { ok: false, error: 'sources 必须是 1–12 项材料来源' };
      }
      const seen = new Set<string>();
      const cleaned: FashionFinishSource[] = [];
      for (const entry of sources) {
        if (!isPlainRecord(entry) || !hasExactKeys(entry, ['stackId', 'quantity'])) {
          return { ok: false, error: 'sources 每项必须且只能包含 stackId 与 quantity' };
        }
        if (!isIdString(entry.stackId) || seen.has(entry.stackId)) {
          return { ok: false, error: 'sources.stackId 不合法或重复' };
        }
        if (!Number.isSafeInteger(entry.quantity) || (entry.quantity as number) <= 0 || (entry.quantity as number) > 10) {
          return { ok: false, error: 'sources.quantity 必须是 1–10 的正整数' };
        }
        seen.add(entry.stackId);
        cleaned.push({ stackId: entry.stackId, quantity: entry.quantity as number });
      }
      return {
        ok: true,
        command: {
          kind: 'fashion_finish',
          draftId: raw.draftId,
          design: designOf(raw.design),
          sources: cleaned,
          ...(raw.wrap !== undefined ? { wrap: raw.wrap } : {}),
        },
      };
    }
    case 'fashion_pet': {
      if (!hasExactKeys(raw, ['kind', 'pieceId', 'petKind'])) return { ok: false, error: 'fashion_pet 字段不合法' };
      if (!isFashionPieceId(raw.pieceId)) return { ok: false, error: 'pieceId 不合法' };
      if (!isFashionPetKind(raw.petKind)) return { ok: false, error: 'petKind 不合法' };
      return { ok: true, command: { kind: 'fashion_pet', pieceId: raw.pieceId, petKind: raw.petKind } };
    }
    case 'issue_fashion_work': {
      if (!hasExactKeys(raw, ['kind', 'role', 'requestId'])) return { ok: false, error: 'issue_fashion_work 字段不合法' };
      if (!isFashionRoleId(raw.role)) return { ok: false, error: 'role 不合法' };
      if (!isIdString(raw.requestId)) return { ok: false, error: 'requestId 不合法' };
      return { ok: true, command: { kind: 'issue_fashion_work', role: raw.role, requestId: raw.requestId } };
    }
    case 'advance_fashion_work': {
      if (!hasExactKeys(raw, ['kind', 'jobId', 'fromStage', 'stepId', 'sequence', 'evidence'])) {
        return { ok: false, error: 'advance_fashion_work 字段不合法' };
      }
      if (!isIdString(raw.jobId)) return { ok: false, error: 'jobId 不合法' };
      if (!isFashionJobStage(raw.fromStage)) return { ok: false, error: 'fromStage 不合法' };
      if (typeof raw.stepId !== 'string' || !STEP_ID_RE.test(raw.stepId)) return { ok: false, error: 'stepId 不合法' };
      if (!Number.isSafeInteger(raw.sequence) || (raw.sequence as number) < 1 || (raw.sequence as number) > 16) {
        return { ok: false, error: 'sequence 必须是从 1 开始的整数' };
      }
      if (!validEvidenceShape(raw.evidence)) return { ok: false, error: 'evidence 必须是商品 ID 数组、整数或合法版型参数' };
      const evidence: FashionEvidence = Array.isArray(raw.evidence)
        ? [...raw.evidence]
        : typeof raw.evidence === 'object' && raw.evidence !== null
          ? designOf(raw.evidence as unknown as FashionDesign)
          : (raw.evidence as number);
      return {
        ok: true,
        command: {
          kind: 'advance_fashion_work',
          jobId: raw.jobId,
          fromStage: raw.fromStage,
          stepId: raw.stepId,
          sequence: raw.sequence as number,
          evidence,
        },
      };
    }
    case 'complete_fashion_work': {
      if (!hasExactKeys(raw, ['kind', 'jobId'])) return { ok: false, error: 'complete_fashion_work 字段不合法' };
      if (!isIdString(raw.jobId)) return { ok: false, error: 'jobId 不合法' };
      return { ok: true, command: { kind: 'complete_fashion_work', jobId: raw.jobId } };
    }
    case 'cancel_fashion_work': {
      if (!hasExactKeys(raw, ['kind', 'jobId'])) return { ok: false, error: 'cancel_fashion_work 字段不合法' };
      if (!isIdString(raw.jobId)) return { ok: false, error: 'jobId 不合法' };
      return { ok: true, command: { kind: 'cancel_fashion_work', jobId: raw.jobId } };
    }
    default:
      return { ok: false, error: '未知的时尚馆命令' };
  }
}

export function isFashionCommand(value: unknown): value is FashionCommand {
  return validateFashionCommandShape(value).ok;
}

// ───────────────────── 要求结构校验与可解性 ─────────────────────

function isCondition(value: unknown): value is FashionCondition {
  return isPlainRecord(value)
    && hasExactKeys(value, ['slot', 'color'])
    && typeof value.slot === 'string'
    && typeof value.color === 'string'
    && COLOR_TAG_SET.has(value.color);
}

function isCustomerAndLevel(value: Record<string, unknown>): boolean {
  return isFashionCustomerId(value.customerId)
    && (value.level === 1 || value.level === 2 || value.level === 3);
}

function isRoomIndex(value: unknown): value is number {
  return isIntInRange(value, 0, 2);
}

export function isFashionJobRequirements(role: FashionRoleId, value: unknown): value is FashionJobRequirements {
  if (!isFashionRoleId(role) || !isPlainRecord(value)) return false;
  if (typeof value.kind !== 'string' || value.kind !== FASHION_ROLE_KINDS[role] || !isCustomerAndLevel(value)) return false;
  const kind = value.kind;
  switch (kind) {
    case 'guide':
      return hasExactKeys(value, ['kind', 'level', 'customerId', 'condition', 'roomIndex'])
        && isCondition(value.condition)
        && isRoomIndex(value.roomIndex);
    case 'stylist': {
      if (!hasExactKeys(value, ['kind', 'level', 'customerId', 'conditions', 'itemCount', 'budget', 'roomIndex'])) return false;
      if (!Array.isArray(value.conditions) || value.conditions.length < 1 || value.conditions.length > 3) return false;
      if (!value.conditions.every(isCondition)) return false;
      if (value.itemCount !== 2 && value.itemCount !== 3) return false;
      if (!isIntInRange(value.budget, 1, FASHION_STYLIST_BUDGET)) return false;
      return isRoomIndex(value.roomIndex);
    }
    case 'cashier': {
      if (!hasExactKeys(value, ['kind', 'level', 'customerId', 'goods', 'total', 'paid', 'change'])) return false;
      if (!Array.isArray(value.goods) || value.goods.length < 1 || value.goods.length > 3) return false;
      let sum = 0;
      for (const g of value.goods) {
        if (!isPlainRecord(g) || !hasExactKeys(g, ['itemId', 'price', 'qty'])) return false;
        const item = fashionBoutiqueItem(g.itemId);
        if (!item || item.price <= 0 || g.price !== item.price || g.qty !== 1) return false;
        sum += item.price;
      }
      const total = value.total;
      const paid = value.paid;
      const change = value.change;
      if (!isIntInRange(total, 1, 100) || total !== sum) return false;
      if (!isIntInRange(paid, 1, 100) || !isIntInRange(change, 0, 100)) return false;
      return paid === fashionCashierPayment(sum) && change === paid - total;
    }
    case 'stock': {
      if (!hasExactKeys(value, ['kind', 'level', 'customerId', 'hooks'])) return false;
      if (!Array.isArray(value.hooks) || value.hooks.length !== 3) return false;
      const seenHooks = new Set<number>();
      const seenItems = new Set<string>();
      for (const h of value.hooks) {
        if (!isPlainRecord(h) || !hasExactKeys(h, ['hook', 'itemId'])) return false;
        if (h.hook !== 0 && h.hook !== 1 && h.hook !== 2) return false;
        if (seenHooks.has(h.hook)) return false;
        seenHooks.add(h.hook);
        if (!fashionBoutiqueItem(h.itemId) || seenItems.has(h.itemId as string)) return false;
        seenItems.add(h.itemId as string);
      }
      return seenHooks.size === 3;
    }
    case 'pack': {
      if (!hasExactKeys(value, ['kind', 'level', 'customerId', 'itemId', 'actions'])) return false;
      if (!fashionBoutiqueItem(value.itemId)) return false;
      if (!Array.isArray(value.actions) || value.actions.length !== 7) return false;
      const packed = fashionRoleStepIds('boutique_pack');
      return value.actions.every((a, i) => a === packed[i]);
    }
    case 'photographer': {
      if (!hasExactKeys(value, [
        'kind', 'level', 'customerId', 'theme', 'backgroundId', 'backgroundIndex', 'propId', 'propIndex', 'markerIndex',
      ])) return false;
      if (typeof value.theme !== 'string' || value.theme !== value.backgroundId) return false;
      const backgroundIndex = value.backgroundIndex;
      const propIndex = value.propIndex;
      if (!isIntInRange(backgroundIndex, 0, FASHION_PHOTO_BACKGROUNDS.length - 1)) return false;
      if (FASHION_PHOTO_BACKGROUNDS[backgroundIndex] !== value.backgroundId) return false;
      if (!isIntInRange(propIndex, 0, FASHION_PHOTO_PROPS.length - 1)) return false;
      if (FASHION_PHOTO_PROPS[propIndex] !== value.propId) return false;
      return isRoomIndex(value.markerIndex);
    }
    case 'designer':
      return hasExactKeys(value, ['kind', 'level', 'customerId', 'design', 'roomIndex'])
        && isFashionDesign(value.design)
        && isRoomIndex(value.roomIndex);
    default:
      return false;
  }
}

function isOutfitMatchingConditions(
  ids: readonly string[],
  conditions: readonly FashionCondition[],
  budget: number,
): boolean {
  if (!fashionStylistOutfitValid(ids)) return false;
  if (ids.length !== new Set(ids).size) return false;
  let total = 0;
  for (const id of ids) {
    const item = fashionBoutiqueItem(id);
    if (!item) return false;
    total += item.price;
  }
  if (total > budget) return false;
  return conditions.every((cond) => ids.some((id) => {
    const item = fashionBoutiqueItem(id);
    return Boolean(item && item.slot === cond.slot && item.tags.includes(cond.color));
  }));
}

/** A sample only belongs on the work rail if a complete, compatible look remains within budget. */
export function canCompleteFashionOutfit(requirements: FashionStylistRequirements, selected: readonly string[] = []): boolean {
  if (requirements.itemCount !== 2 && requirements.itemCount !== 3) return false;
  if (selected.length > requirements.itemCount || new Set(selected).size !== selected.length) return false;
  return stylistOutfitCombos(requirements.itemCount).some(ids =>
    selected.every(id => ids.includes(id)) &&
    isOutfitMatchingConditions(ids, requirements.conditions, requirements.budget));
}

export function isFashionRequirementSolvable(requirements: FashionJobRequirements): boolean {
  if (!isPlainRecord(requirements)) return false;
  switch (requirements.kind) {
    case 'guide': {
      if (!isCondition(requirements.condition)) return false;
      return FASHION_BOUTIQUE_CATALOG.some((item) => item.slot === requirements.condition.slot
        && item.tags.includes(requirements.condition.color));
    }
    case 'stylist': {
      if (!Array.isArray(requirements.conditions) || requirements.conditions.length < 1) return false;
      if (!requirements.conditions.every(isCondition)) return false;
      if (!isIntInRange(requirements.budget, 1, FASHION_STYLIST_BUDGET)) return false;
      return canCompleteFashionOutfit(requirements);
    }
    case 'cashier': {
      if (!Array.isArray(requirements.goods) || requirements.goods.length < 1 || requirements.goods.length > 3) return false;
      if (!requirements.goods.every((g) => {
        const item = fashionBoutiqueItem(g.itemId);
        return Boolean(item && item.price > 0 && g.price === item.price && g.qty === 1);
      })) return false;
      const total = requirements.goods.reduce((sum, g) => sum + g.price, 0);
      return total >= 1 && total <= 100
        && requirements.total === total
        && requirements.paid === fashionCashierPayment(total)
        && requirements.change === requirements.paid - total;
    }
    case 'stock':
      return Array.isArray(requirements.hooks) && requirements.hooks.length === 3
        && new Set(requirements.hooks.map((h) => h.hook)).size === 3
        && new Set(requirements.hooks.map((h) => h.itemId)).size === 3
        && requirements.hooks.every((h) => Boolean(fashionBoutiqueItem(h.itemId)));
    case 'pack':
      return Boolean(fashionBoutiqueItem(requirements.itemId))
        && Array.isArray(requirements.actions)
        && requirements.actions.length === 7;
    case 'photographer':
      return isIntInRange(requirements.backgroundIndex, 0, FASHION_PHOTO_BACKGROUNDS.length - 1)
        && FASHION_PHOTO_BACKGROUNDS[requirements.backgroundIndex] === requirements.backgroundId
        && isIntInRange(requirements.propIndex, 0, FASHION_PHOTO_PROPS.length - 1)
        && FASHION_PHOTO_PROPS[requirements.propIndex] === requirements.propId
        && isRoomIndex(requirements.markerIndex)
        && requirements.theme === requirements.backgroundId;
    case 'designer':
      return isFashionDesign(requirements.design) && isRoomIndex(requirements.roomIndex);
    default:
      return false;
  }
}

// ───────────────────── 可解派单：确定性 RNG、要求生成与去重签名 ─────────────────────

/** 稳定可复现 RNG（共享 FNV-1a 种子 + mulberry32） */
export function createFashionRng(seed: string): () => number {
  const rng = new Rng(seed);
  return () => rng.next();
}

function rngInt(rng: () => number, maxExclusive: number): number {
  return Math.min(maxExclusive - 1, Math.floor(rng() * maxExclusive));
}

function rngPick<T>(rng: () => number, items: readonly T[]): T {
  return items[rngInt(rng, items.length)];
}

function sortedUnique<T extends string>(items: readonly T[]): T[] {
  return [...new Set(items)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

const SORTED_CATALOG: readonly FashionCatalogItem[] = Object.freeze(
  [...FASHION_BOUTIQUE_CATALOG].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
);
const PRICED_CATALOG: readonly FashionCatalogItem[] = Object.freeze(
  SORTED_CATALOG.filter((item) => item.price > 0),
);
const CATALOG_CONDITIONS: readonly FashionCondition[] = Object.freeze((() => {
  const seen = new Set<string>();
  const out: FashionCondition[] = [];
  for (const item of SORTED_CATALOG) {
    for (const color of itemColorTags(item)) {
      const key = `${item.slot}|${color}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(Object.freeze({ slot: item.slot, color }));
    }
  }
  return out.sort((a, b) => {
    const ka = `${a.slot}|${a.color}`;
    const kb = `${b.slot}|${b.color}`;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
})());

const STYLIST_COMBO_CACHE = new Map<number, readonly string[][]>();

function stylistOutfitCombos(count: 2 | 3): readonly string[][] {
  const cached = STYLIST_COMBO_CACHE.get(count);
  if (cached) return cached;
  const out: string[][] = [];
  const ids = SORTED_CATALOG.map((item) => item.id);
  const choose = (start: number, picked: string[]) => {
    if (picked.length === count) {
      if (fashionStylistOutfitValid(picked)) out.push([...picked]);
      return;
    }
    for (let i = start; i <= ids.length - (count - picked.length); i++) {
      picked.push(ids[i]);
      choose(i + 1, picked);
      picked.pop();
    }
  };
  choose(0, []);
  out.sort((a, b) => (a.join('+') < b.join('+') ? -1 : a.join('+') > b.join('+') ? 1 : 0));
  STYLIST_COMBO_CACHE.set(count, out);
  return out;
}

export function fashionCashierPayment(total: number): number {
  if (!Number.isSafeInteger(total) || total < 1 || total > 100) return 0;
  if (total % 10 === 0) return total;
  return Math.min(100, Math.ceil(total / 10) * 10);
}

export function fashionTargetSignature(role: FashionRoleId, requirements: FashionJobRequirements): string {
  const kind = FASHION_ROLE_KINDS[role];
  switch (requirements.kind) {
    case 'guide':
      return `${kind}|${requirements.condition.slot}:${requirements.condition.color}|room${requirements.roomIndex}`;
    case 'stylist':
      return `${kind}|${requirements.conditions.map((c) => `${c.slot}:${c.color}`).sort().join(',')}|count${requirements.itemCount}|room${requirements.roomIndex}`;
    case 'cashier':
      return `${kind}|${requirements.goods.map((g) => g.itemId).sort().join('+')}|${requirements.total}/${requirements.paid}/${requirements.change}`;
    case 'stock':
      return `${kind}|${requirements.hooks.map((h) => `${h.hook}:${h.itemId}`).join(',')}`;
    case 'pack':
      return `${kind}|${requirements.itemId}`;
    case 'photographer':
      return `${kind}|${requirements.backgroundId}|${requirements.propId}|marker${requirements.markerIndex}`;
    case 'designer':
      return `${kind}|${requirements.design.cutId}/${requirements.design.fabric}/${requirements.design.colorIndex}/${requirements.design.pattern}/${requirements.design.ornament}/${requirements.design.edge}|room${requirements.roomIndex}`;
    default:
      return kind;
  }
}

function customerFor(rng: () => number): FashionCustomerId {
  return rngPick(rng, SORTED_CUSTOMERS);
}

function randomGuide(level: 1 | 2 | 3, rng: () => number): FashionGuideRequirements {
  return {
    kind: 'guide',
    level,
    customerId: customerFor(rng),
    condition: rngPick(rng, CATALOG_CONDITIONS),
    roomIndex: rngInt(rng, 3),
  };
}

function randomStylist(level: 1 | 2 | 3, rng: () => number): FashionStylistRequirements {
  const itemCount: 2 | 3 = level === 3 ? 3 : 2;
  const combo = rngPick(rng, stylistOutfitCombos(itemCount));
  const conditionCount = Math.min(level, itemCount);
  const conditions: FashionCondition[] = [];
  for (let i = 0; i < conditionCount; i++) {
    const item = fashionBoutiqueItem(combo[i])!;
    const colors = sortedUnique(itemColorTags(item));
    conditions.push({ slot: item.slot, color: rngPick(rng, colors) });
  }
  return {
    kind: 'stylist',
    level,
    customerId: customerFor(rng),
    conditions,
    itemCount,
    budget: FASHION_STYLIST_BUDGET,
    roomIndex: rngInt(rng, 3),
  };
}

function randomSubset<T>(rng: () => number, pool: readonly T[], count: number): T[] {
  const copy = [...pool];
  const out: T[] = [];
  for (let i = 0; i < count && copy.length > 0; i++) {
    out.push(copy.splice(rngInt(rng, copy.length), 1)[0]);
  }
  return out;
}

function cashierRequirements(
  level: 1 | 2 | 3,
  customerId: FashionCustomerId,
  goods: readonly FashionCashierGoodsLine[],
): FashionCashierRequirements {
  const sorted = [...goods].sort((a, b) => (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0));
  const total = sorted.reduce((sum, g) => sum + g.price, 0);
  const paid = fashionCashierPayment(total);
  return {
    kind: 'cashier',
    level,
    customerId,
    goods: sorted,
    total,
    paid,
    change: paid - total,
  };
}

function randomCashier(level: 1 | 2 | 3, rng: () => number): FashionCashierRequirements {
  const count = 1 + rngInt(rng, 3);
  const picked = randomSubset(rng, PRICED_CATALOG, count);
  const goods = picked.map((item) => ({ itemId: item.id, price: item.price, qty: 1 }));
  return cashierRequirements(level, customerFor(rng), goods);
}

function stockRequirements(
  level: 1 | 2 | 3,
  customerId: FashionCustomerId,
  itemIds: readonly string[],
): FashionStockRequirements {
  return {
    kind: 'stock',
    level,
    customerId,
    hooks: [
      { hook: 0, itemId: itemIds[0] },
      { hook: 1, itemId: itemIds[1] },
      { hook: 2, itemId: itemIds[2] },
    ],
  };
}

function randomStock(level: 1 | 2 | 3, rng: () => number): FashionStockRequirements {
  const picked = randomSubset(rng, SORTED_CATALOG, 3).map((item) => item.id);
  return stockRequirements(level, customerFor(rng), picked);
}

function randomPack(level: 1 | 2 | 3, rng: () => number): FashionPackRequirements {
  const item = rngPick(rng, SORTED_CATALOG);
  return {
    kind: 'pack',
    level,
    customerId: customerFor(rng),
    itemId: item.id,
    actions: fashionRoleStepIds('boutique_pack'),
  };
}

function randomPhotographer(level: 1 | 2 | 3, rng: () => number): FashionPhotographerRequirements {
  const backgroundId = rngPick(rng, FASHION_PHOTO_BACKGROUNDS);
  const propId = rngPick(rng, FASHION_PHOTO_PROPS);
  return {
    kind: 'photographer',
    level,
    customerId: customerFor(rng),
    theme: backgroundId,
    backgroundId,
    backgroundIndex: FASHION_PHOTO_BACKGROUNDS.indexOf(backgroundId),
    propId,
    propIndex: FASHION_PHOTO_PROPS.indexOf(propId),
    markerIndex: rngInt(rng, 3),
  };
}

function allowedFabricIdsForCut(cutId: (typeof FASHION_CUT_IDS)[number]): string[] {
  return FASHION_FABRIC_IDS.filter((fabric) => isFashionFabricAllowed(cutId, fabric)).sort();
}

function allowedEdgeIndicesForCut(cutId: (typeof FASHION_CUT_IDS)[number]): number[] {
  const out: number[] = [];
  for (let edge = 0; edge < FASHION_EDGES.length; edge++) {
    if (isFashionEdgeAllowed(cutId, edge)) out.push(edge);
  }
  return out;
}

function makeDesign(
  cutId: (typeof FASHION_CUT_IDS)[number],
  fabric: (typeof FASHION_FABRIC_IDS)[number],
  colorIndex: number,
  pattern: number,
  ornament: number,
  edge: number,
): FashionDesign {
  return { cutId, fabric, colorIndex, pattern, ornament, edge };
}

function randomDesigner(level: 1 | 2 | 3, rng: () => number): FashionDesignerRequirements {
  const cutId = rngPick(rng, [...FASHION_CUT_IDS].sort());
  const fabrics = allowedFabricIdsForCut(cutId);
  const fabric = rngPick(rng, fabrics) as (typeof FASHION_FABRIC_IDS)[number];
  const edges = allowedEdgeIndicesForCut(cutId);
  const design = makeDesign(
    cutId,
    fabric,
    rngInt(rng, FASHION_COLORS.length),
    rngInt(rng, FASHION_PATTERNS.length),
    rngInt(rng, FASHION_ORNAMENTS.length),
    rngPick(rng, edges),
  );
  return {
    kind: 'designer',
    level,
    customerId: customerFor(rng),
    design,
    roomIndex: rngInt(rng, 3),
  };
}

function randomFashionRequirements(role: FashionRoleId, level: 1 | 2 | 3, rng: () => number): FashionJobRequirements {
  switch (role) {
    case 'boutique_guide': return randomGuide(level, rng);
    case 'boutique_stylist': return randomStylist(level, rng);
    case 'boutique_cashier': return randomCashier(level, rng);
    case 'boutique_stock': return randomStock(level, rng);
    case 'boutique_pack': return randomPack(level, rng);
    case 'boutique_photographer': return randomPhotographer(level, rng);
    case 'boutique_designer': return randomDesigner(level, rng);
    default: throw new Error('Unknown fashion role');
  }
}

/** 8 次随机重试全部撞上最近两单后，按确定性字典序遍历合法集合取首个未重复目标 */
function lexicographicFashionRequirements(
  role: FashionRoleId,
  level: 1 | 2 | 3,
  excluded: ReadonlySet<string>,
): FashionJobRequirements | null {
  const customerId = SORTED_CUSTOMERS[0];
  const firstAvailable = (make: (index: number) => FashionJobRequirements, limit: number): FashionJobRequirements | null => {
    for (let i = 0; i < limit; i++) {
      const req = make(i);
      if (isFashionRequirementSolvable(req) && !excluded.has(fashionTargetSignature(role, req))) return req;
    }
    return null;
  };
  switch (role) {
    case 'boutique_guide':
      return firstAvailable((i) => {
        const cond = CATALOG_CONDITIONS[i % CATALOG_CONDITIONS.length];
        return { kind: 'guide', level, customerId, condition: cond, roomIndex: Math.floor(i / CATALOG_CONDITIONS.length) % 3 };
      }, CATALOG_CONDITIONS.length * 3);
    case 'boutique_stylist': {
      const itemCount: 2 | 3 = level === 3 ? 3 : 2;
      const combos = stylistOutfitCombos(itemCount);
      return firstAvailable((i) => {
        const combo = combos[Math.floor(i / 3) % combos.length];
        const conditions: FashionCondition[] = combo.slice(0, Math.min(level, itemCount)).map((id) => {
          const item = fashionBoutiqueItem(id)!;
          return { slot: item.slot, color: sortedUnique(itemColorTags(item))[0] };
        });
        return {
          kind: 'stylist', level, customerId, conditions, itemCount,
          budget: FASHION_STYLIST_BUDGET, roomIndex: i % 3,
        };
      }, combos.length * 3);
    }
    case 'boutique_cashier': {
      const combos: string[][] = [];
      for (const a of PRICED_CATALOG) {
        combos.push([a.id]);
        for (const b of PRICED_CATALOG) {
          if (b.id <= a.id) continue;
          combos.push([a.id, b.id]);
          for (const c of PRICED_CATALOG) {
            if (c.id <= b.id) continue;
            combos.push([a.id, b.id, c.id]);
          }
        }
      }
      combos.sort((x, y) => (x.join('+') < y.join('+') ? -1 : x.join('+') > y.join('+') ? 1 : 0));
      return firstAvailable((i) => {
        const goods = combos[i].map((id) => {
          const item = fashionBoutiqueItem(id)!;
          return { itemId: id, price: item.price, qty: 1 };
        });
        return cashierRequirements(level, customerId, goods);
      }, combos.length);
    }
    case 'boutique_stock': {
      const combos: string[][] = [];
      for (let a = 0; a < SORTED_CATALOG.length; a++) {
        for (let b = a + 1; b < SORTED_CATALOG.length; b++) {
          for (let c = b + 1; c < SORTED_CATALOG.length; c++) {
            combos.push([SORTED_CATALOG[a].id, SORTED_CATALOG[b].id, SORTED_CATALOG[c].id]);
          }
        }
      }
      return firstAvailable((i) => stockRequirements(level, customerId, combos[i]), combos.length);
    }
    case 'boutique_pack':
      return firstAvailable((i) => ({
        kind: 'pack', level, customerId, itemId: SORTED_CATALOG[i].id, actions: fashionRoleStepIds('boutique_pack'),
      }), SORTED_CATALOG.length);
    case 'boutique_photographer': {
      const limit = FASHION_PHOTO_BACKGROUNDS.length * FASHION_PHOTO_PROPS.length * 3;
      return firstAvailable((i) => {
        const markerIndex = i % 3;
        const propIndex = Math.floor(i / 3) % FASHION_PHOTO_PROPS.length;
        const backgroundIndex = Math.floor(i / (3 * FASHION_PHOTO_PROPS.length)) % FASHION_PHOTO_BACKGROUNDS.length;
        return {
          kind: 'photographer', level, customerId,
          theme: FASHION_PHOTO_BACKGROUNDS[backgroundIndex],
          backgroundId: FASHION_PHOTO_BACKGROUNDS[backgroundIndex],
          backgroundIndex,
          propId: FASHION_PHOTO_PROPS[propIndex],
          propIndex,
          markerIndex,
        };
      }, limit);
    }
    case 'boutique_designer': {
      // 嵌套按 版型 → 面料 → 色 → 图案 → 装饰 → 边缘 字典序；最近最多排除两单，很快命中
      const cuts = [...FASHION_CUT_IDS].sort();
      let checked = 0;
      for (const cutId of cuts) {
        for (const fabric of allowedFabricIdsForCut(cutId)) {
          for (let colorIndex = 0; colorIndex < FASHION_COLORS.length; colorIndex++) {
            for (let pattern = 0; pattern < FASHION_PATTERNS.length; pattern++) {
              for (let ornament = 0; ornament < FASHION_ORNAMENTS.length; ornament++) {
                for (const edge of allowedEdgeIndicesForCut(cutId)) {
                  for (let roomIndex = 0; roomIndex < 3; roomIndex++) {
                    checked += 1;
                    if (checked > 200_000) return null;
                    const design = makeDesign(
                      cutId,
                      fabric as (typeof FASHION_FABRIC_IDS)[number],
                      colorIndex, pattern, ornament, edge,
                    );
                    if (!isFashionDesign(design)) continue;
                    const req: FashionDesignerRequirements = { kind: 'designer', level, customerId, design, roomIndex };
                    if (!excluded.has(fashionTargetSignature(role, req))) return req;
                  }
                }
              }
            }
          }
        }
      }
      return null;
    }
    default:
      return null;
  }
}

export interface GenerateFashionOptions {
  readonly level?: 1 | 2 | 3;
  readonly recentTargets?: readonly string[];
}

/**
 * 生成可满足、可复现的工单要求快照：
 * - 以 seed（服务器记录的 jobId）派生稳定 RNG；
 * - 候选先按 ID 排序后等权抽取；
 * - 8 次重试排除最近两单完全相同的目标，空池恢复全集；仍不行取合法集合字典序首个，无解返回 null。
 */
export function generateFashionRequirements(
  role: FashionRoleId,
  seed: string,
  options: GenerateFashionOptions = {},
): FashionJobRequirements | null {
  if (!isFashionRoleId(role) || typeof seed !== 'string' || seed.length === 0 || seed.length > 128) return null;
  const excluded = new Set<string>(Array.isArray(options.recentTargets) ? options.recentTargets : []);
  const level = options.level === 1 || options.level === 2 || options.level === 3
    ? options.level
    : (1 + rngInt(createFashionRng(`${seed}:level`), 3)) as 1 | 2 | 3;
  for (let attempt = 0; attempt < 8; attempt++) {
    const rng = createFashionRng(attempt === 0 ? seed : `${seed}:${attempt}`);
    const req = randomFashionRequirements(role, level, rng);
    if (isFashionJobRequirements(role, req) && isFashionRequirementSolvable(req)
        && !excluded.has(fashionTargetSignature(role, req))) {
      return req;
    }
  }
  const fallback = lexicographicFashionRequirements(role, level, excluded);
  if (fallback && isFashionJobRequirements(role, fallback) && isFashionRequirementSolvable(fallback)) return fallback;
  return null;
}

// ───────────────────── 步骤证据校验（浏览器预览与服务端权威共用） ─────────────────────

export interface FashionAdvanceInput {
  readonly role: FashionRoleId;
  readonly requirements: FashionJobRequirements;
  readonly stepId: string;
  readonly sequence: number;
  readonly progress: FashionJobProgress;
  readonly evidence: unknown;
}

export type FashionAdvanceResult =
  | {
      readonly ok: true;
      readonly progress: FashionJobProgress;
      readonly customerLook?: FashionCustomerLook;
    }
  | {
      readonly ok: false;
      readonly code: 'WRONG_STEP' | 'OUT_OF_ORDER' | 'INVALID_EVIDENCE';
      readonly error: string;
    };

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

function sameDesign(a: FashionDesign, b: FashionDesign): boolean {
  return a.cutId === b.cutId
    && a.fabric === b.fabric
    && a.colorIndex === b.colorIndex
    && a.pattern === b.pattern
    && a.ornament === b.ornament
    && a.edge === b.edge;
}

function nextProgress(progress: FashionJobProgress, stepId: string, sequence: number): FashionJobProgress {
  return {
    ...progress,
    completed: [
      ...(Array.isArray(progress.completed) ? progress.completed : []),
      { stepId, sequence },
    ],
  };
}

export function fashionStylistLook(requirements: FashionStylistRequirements, itemIds: readonly string[]): FashionCustomerLook {
  return {
    kind: 'stylist',
    itemIds: [...itemIds],
    summary: `${requirements.customerId}:${requirements.conditions.map((c) => `${c.slot}:${c.color}`).join('+')}:${itemIds.join('+')}`,
  };
}

export function fashionDesignerLook(design: FashionDesign): FashionCustomerLook {
  const clean = designOf(design);
  return {
    kind: 'designer',
    design: clean,
    summary: `${clean.cutId}/${clean.fabric}/${clean.colorIndex}/${clean.pattern}/${clean.ornament}/${clean.edge}`,
  };
}

export function validateFashionAdvance(input: FashionAdvanceInput): FashionAdvanceResult {
  const { role, requirements, stepId, sequence, progress, evidence } = input;
  if (!isFashionRoleId(role) || !isFashionJobRequirements(role, requirements)) {
    return { ok: false, code: 'WRONG_STEP', error: '工单要求与岗位不匹配' };
  }
  const defs = fashionRoleSteps(role);
  const stepIndex = defs.findIndex((s) => s.id === stepId);
  if (stepIndex < 0) return { ok: false, code: 'WRONG_STEP', error: '未知的岗位步骤' };
  const completed = Array.isArray(progress?.completed) ? progress.completed : [];
  if (completed.length > defs.length) return { ok: false, code: 'OUT_OF_ORDER', error: '工单进度记录不合法' };
  for (let i = 0; i < completed.length; i++) {
    if (completed[i].stepId !== defs[i].id || completed[i].sequence !== i + 1) {
      return { ok: false, code: 'OUT_OF_ORDER', error: '工单进度顺序不合法' };
    }
  }
  if (stepIndex !== completed.length || sequence !== stepIndex + 1) {
    return { ok: false, code: 'OUT_OF_ORDER', error: '请按顺序完成当前步骤' };
  }
  const base = nextProgress(progress, stepId, sequence);
  const action = (expected: number): boolean =>
    typeof evidence === 'number' && Number.isSafeInteger(evidence) && evidence === expected;
  const invalid = (error: string): FashionAdvanceResult => ({ ok: false, code: 'INVALID_EVIDENCE', error });

  switch (requirements.kind) {
    case 'guide': {
      if (stepId === 'choose_item') {
        if (!isStringArray(evidence) || evidence.length !== 1) return invalid('请选择一件衣服');
        const item = fashionBoutiqueItem(evidence[0]);
        if (!item || item.slot !== requirements.condition.slot || !item.tags.includes(requirements.condition.color)) {
          return invalid('这件衣服不符合顾客的颜色和品类要求');
        }
        return { ok: true, progress: { ...base, selectedItemIds: [evidence[0]] } };
      }
      if (stepId === 'hang_in_room') {
        const picked = progress.selectedItemIds;
        if (!Array.isArray(picked) || picked.length !== 1) return invalid('缺少已选好的衣服');
        const item = fashionBoutiqueItem(picked[0]);
        if (!item || item.slot !== requirements.condition.slot || !item.tags.includes(requirements.condition.color)) {
          return invalid('缺少已选好的衣服');
        }
        if (!action(requirements.roomIndex)) return invalid('请挂进指定的试衣间');
        return { ok: true, progress: base };
      }
      break;
    }
    case 'stylist': {
      if (stepId === 'choose_outfit') {
        if (!isStringArray(evidence) || evidence.length !== requirements.itemCount) {
          return invalid('请选择规定件数的搭配');
        }
        if (!isOutfitMatchingConditions(evidence, requirements.conditions, requirements.budget)) {
          return invalid('这套搭配不符合顾客要求或存在服装冲突');
        }
        return { ok: true, progress: { ...base, selectedItemIds: [...evidence] } };
      }
      if (stepId === 'try_on_customer') {
        const picked = progress.selectedItemIds;
        if (!isStringArray(picked) || !isOutfitMatchingConditions(picked, requirements.conditions, requirements.budget)) {
          return invalid('缺少有效的搭配');
        }
        if (!action(requirements.roomIndex)) return invalid('请顾客到指定试衣间试穿');
        return { ok: true, progress: base };
      }
      if (stepId === 'confirm_look') {
        const picked = progress.selectedItemIds;
        if (!isStringArray(picked) || !isOutfitMatchingConditions(picked, requirements.conditions, requirements.budget)) {
          return invalid('缺少有效的搭配');
        }
        if (!action(FASHION_CONFIRM_ACTION_INDEX)) return invalid('请确认顾客的搭配');
        const look = fashionStylistLook(requirements, picked);
        return { ok: true, progress: { ...base, customerLook: look }, customerLook: look };
      }
      break;
    }
    case 'cashier': {
      if (stepId === 'scan_items') {
        if (!isStringArray(evidence) || evidence.length !== requirements.goods.length) return invalid('请逐件扫描全部商品');
        const expected = requirements.goods.map((g) => g.itemId).sort();
        const actual = [...evidence].sort();
        if (actual.length !== expected.length || actual.some((id, i) => id !== expected[i])) {
          return invalid('扫描的商品与顾客所选不一致');
        }
        return { ok: true, progress: { ...base, selectedItemIds: [...evidence] } };
      }
      if (stepId === 'quote_total') {
        if (!action(requirements.total)) return invalid('总价不正确');
        return { ok: true, progress: base };
      }
      if (stepId === 'collect_payment') {
        if (!action(requirements.paid)) return invalid('收款金额不正确');
        return { ok: true, progress: base };
      }
      if (stepId === 'make_change') {
        if (!action(requirements.change)) return invalid('找零金额不正确');
        return { ok: true, progress: base };
      }
      break;
    }
    case 'stock': {
      if (stepId === 'receive_cart') {
        if (!action(0)) return invalid('先接下挂车');
        return { ok: true, progress: base };
      }
      if (stepId === 'hang_hooks') {
        if (!isStringArray(evidence) || evidence.length !== 3) return invalid('请按三个挂钩顺序挂好商品');
        const expected = ([0, 1, 2] as const).map((hook) =>
          requirements.hooks.find((entry) => entry.hook === hook)?.itemId ?? '');
        if (expected.some((id, i) => id !== evidence[i])) return invalid('挂钩上的商品图标不正确');
        return { ok: true, progress: { ...base, selectedItemIds: [...evidence] } };
      }
      if (stepId === 'return_cart') {
        if (!action(1)) return invalid('最后把挂车推回仓库');
        return { ok: true, progress: base };
      }
      break;
    }
    case 'pack': {
      const def = defs[stepIndex];
      if (!action(def.actionIndex ?? stepIndex)) return invalid('当前折叠/包装动作不正确');
      return { ok: true, progress: base };
    }
    case 'photographer': {
      if (stepId === 'choose_background') {
        if (!action(requirements.backgroundIndex)) return invalid('请选择顾客主题的背景');
        return { ok: true, progress: base };
      }
      if (stepId === 'place_prop') {
        if (!action(requirements.propIndex)) return invalid('请摆放指定道具');
        return { ok: true, progress: base };
      }
      if (stepId === 'align_marker') {
        if (!action(requirements.markerIndex)) return invalid('请对准人物站位标记');
        return { ok: true, progress: base };
      }
      if (stepId === 'take_photo') {
        if (!action(0)) return invalid('请按下快门交付一张照片');
        return { ok: true, progress: base };
      }
      break;
    }
    case 'designer': {
      if (stepId === 'make_design') {
        if (!isFashionDesign(evidence) || !sameDesign(evidence, requirements.design)) {
          return invalid('成品版型参数与工单要求不一致');
        }
        return { ok: true, progress: { ...base, design: designOf(evidence) } };
      }
      if (stepId === 'fit_customer') {
        const design = progress.design;
        if (!design || !isFashionDesign(design) || !sameDesign(design, requirements.design)) {
          return invalid('缺少符合条件的成衣');
        }
        if (!action(requirements.roomIndex)) return invalid('请顾客到指定试衣间试穿');
        return { ok: true, progress: base };
      }
      if (stepId === 'hand_to_customer') {
        const design = progress.design;
        if (!design || !isFashionDesign(design) || !sameDesign(design, requirements.design)) {
          return invalid('缺少符合条件的成衣');
        }
        if (!action(FASHION_CONFIRM_ACTION_INDEX)) return invalid('请把成衣交给顾客');
        const look = fashionDesignerLook(design);
        return { ok: true, progress: { ...base, customerLook: look }, customerLook: look };
      }
      break;
    }
  }
  return invalid('当前步骤暂不支持该证据');
}

export function isFashionCustomerLook(role: FashionRoleId, value: unknown): value is FashionCustomerLook {
  if (!isPlainRecord(value) || typeof value.summary !== 'string' || value.summary.length === 0 || value.summary.length > 256) {
    return false;
  }
  if (role === 'boutique_stylist') {
    return hasExactKeys(value, ['kind', 'itemIds', 'summary'])
      && value.kind === 'stylist'
      && Array.isArray(value.itemIds)
      && value.itemIds.length >= 2
      && value.itemIds.length <= 3
      && value.itemIds.every((id) => typeof id === 'string' && Boolean(fashionBoutiqueItem(id)));
  }
  if (role === 'boutique_designer') {
    return hasExactKeys(value, ['kind', 'design', 'summary'])
      && value.kind === 'designer'
      && isFashionDesign(value.design);
  }
  return false;
}

/** 持久化进度结构白名单（服务端读取工单行时使用） */
export function isFashionJobProgress(value: unknown): value is FashionJobProgress {
  if (!isPlainRecord(value)) return false;
  const allowed = ['completed', 'selectedItemIds', 'design', 'customerLook'];
  if (!Object.hasOwn(value, 'completed') || !Object.keys(value).every((k) => allowed.includes(k))) return false;
  if (!Array.isArray(value.completed) || value.completed.length > 8) return false;
  let prevSeq = 0;
  for (const entry of value.completed) {
    if (!isPlainRecord(entry) || !hasExactKeys(entry, ['stepId', 'sequence'])) return false;
    if (typeof entry.stepId !== 'string' || !STEP_ID_RE.test(entry.stepId)) return false;
    if (!Number.isSafeInteger(entry.sequence) || (entry.sequence as number) !== prevSeq + 1) return false;
    prevSeq = entry.sequence as number;
  }
  if (value.selectedItemIds !== undefined) {
    if (!Array.isArray(value.selectedItemIds) || value.selectedItemIds.length > 3
        || !value.selectedItemIds.every((id) => typeof id === 'string' && Boolean(fashionBoutiqueItem(id)))) {
      return false;
    }
  }
  if (value.design !== undefined && !isFashionDesign(value.design)) return false;
  if (value.customerLook !== undefined) {
    if (!isPlainRecord(value.customerLook)) return false;
    if (value.customerLook.kind === 'stylist') {
      if (!isFashionCustomerLook('boutique_stylist', value.customerLook)) return false;
    } else if (value.customerLook.kind === 'designer') {
      if (!isFashionCustomerLook('boutique_designer', value.customerLook)) return false;
    } else {
      return false;
    }
  }
  return true;
}
