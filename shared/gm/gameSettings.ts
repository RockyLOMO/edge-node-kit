import {
  BUS_DRIVER_SHIFT_CUTOFF, SHOP_IDS, VENUE_HOURS, type ShopHours, type ShopId,
} from '../clock/worldSchedule.ts';
import {
  FASHION_MATERIAL_PRICES, FASHION_MATERIAL_PRICE_MAX, FASHION_MATERIAL_PRICE_MIN,
  isFashionMaterialPrice, type FashionMaterialId,
} from '../actor/fashionDesign.ts';
import { FASHION_ROLE_IDS, type FashionRoleId } from '../service/service-contracts.ts';

const FASHION_MATERIAL_KEYS = Object.keys(FASHION_MATERIAL_PRICES) as FashionMaterialId[];

export const FASHION_THEME_IDS = [
  'forest', 'starry', 'birthday', 'rainy', 'ocean', 'dessert', 'ice', 'rainbow', 'pets', 'tea_garden',
  'school', 'sport', 'pajama', 'ball', 'free',
] as const;
export type FashionThemeId = typeof FASHION_THEME_IDS[number];

/** Monday-first recurring calendar from plan 70 §9. */
export const DEFAULT_FASHION_WEEKLY_THEMES: readonly FashionThemeId[] = Object.freeze([
  'school', 'forest', 'rainbow', 'sport', 'pajama', 'ball', 'free',
]);

export const DEFAULT_FASHION_WAGES: Readonly<Record<FashionRoleId, number>> = Object.freeze({
  boutique_guide: 3,
  boutique_stylist: 5,
  boutique_cashier: 4,
  boutique_stock: 3,
  boutique_pack: 3,
  boutique_photographer: 4,
  boutique_designer: 7,
});

export interface FashionSettings {
  readonly wages: Readonly<Record<FashionRoleId, number>>;
  readonly materialPrices: Readonly<Record<FashionMaterialId, number>>;
  readonly weeklyThemes: readonly FashionThemeId[];
  readonly weekendShowMinute: number;
}

export const DEFAULT_FASHION_SETTINGS: FashionSettings = Object.freeze({
  wages: DEFAULT_FASHION_WAGES,
  materialPrices: FASHION_MATERIAL_PRICES,
  weeklyThemes: DEFAULT_FASHION_WEEKLY_THEMES,
  weekendShowMinute: 18 * 60 + 30,
});

export interface GameSettings {
  readonly hours: Readonly<Record<ShopId, ShopHours>>;
  readonly driver: { readonly cutoff: number };
  readonly diagnostics: {
    readonly press: boolean;
    readonly collision: boolean;
    readonly fps: boolean;
    readonly lowFpsReport: boolean;
    readonly lowFpsThreshold: number;
  };
  readonly fashion: FashionSettings;
}

export const LOW_FPS_SCENES = [
  'home', 'town', 'supermarket', 'bank', 'bus_company',
  'hair_salon', 'bakery', 'garden', 'shop', 'boutique',
  'english', 'kitchen', 'phone', 'other',
] as const;

export interface LowFpsReport {
  scene: typeof LOW_FPS_SCENES[number];
  avgFps: number;
  minFps: number;
  durationMs: number;
  threshold: number;
  /** 浏览器实际加载的构建版本（40 位小写 hex 或 unknown）；旧客户端五字段请求可不带。 */
  release?: string;
}

const DEFAULT_DIAGNOSTICS = Object.freeze({ press: true, collision: true, fps: true, lowFpsReport: true, lowFpsThreshold: 40 });

export const DEFAULT_GAME_SETTINGS: GameSettings = Object.freeze({
  hours: VENUE_HOURS,
  driver: Object.freeze({ cutoff: BUS_DRIVER_SHIFT_CUTOFF }),
  diagnostics: DEFAULT_DIAGNOSTICS,
  fashion: DEFAULT_FASHION_SETTINGS,
});

/**
 * Group defaults applied only when reading a stored snapshot written before the group or key existed.
 * Writes always submit every group in full; any present stored group is validated strictly apart from omitted defaults.
 */
const STORED_GROUP_DEFAULTS = Object.freeze({ diagnostics: DEFAULT_DIAGNOSTICS, fashion: DEFAULT_FASHION_SETTINGS });
const STORED_OPTIONAL_GROUPS = Object.keys(STORED_GROUP_DEFAULTS) as (keyof typeof STORED_GROUP_DEFAULTS)[];
const STORED_OPTIONAL_SHOPS = ['boutique'] as const;
const STORED_REQUIRED_SHOPS = SHOP_IDS.filter(shop => !(STORED_OPTIONAL_SHOPS as readonly string[]).includes(shop));

const TOP_LEVEL_KEYS = ['hours', 'driver', 'diagnostics', 'fashion'] as const;
const FASHION_KEYS = ['wages', 'materialPrices', 'weeklyThemes', 'weekendShowMinute'] as const;

export const GAME_SETTINGS_CONSTRAINTS = {
  minMinute: 0,
  maxMinute: 1439,
  minOpenMinutes: 30,
  minFps: 10,
  maxFps: 60,
  minWage: 1,
  maxWage: 10,
  minMaterialPrice: FASHION_MATERIAL_PRICE_MIN,
  maxMaterialPrice: FASHION_MATERIAL_PRICE_MAX,
  weeklyThemeCount: 7,
  minShowMinute: 0,
  maxShowMinute: 1439,
  lowFpsDurationMs: 3000,
  lowFpsCooldownMs: 60000,
} as const;

export function hasKeys(value: unknown, required: readonly string[], optional: readonly string[] = []): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && required.every(k => Object.hasOwn(value, k))
    && Object.keys(value).every(k => required.includes(k) || optional.includes(k));
}

function isMinute(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= GAME_SETTINGS_CONSTRAINTS.maxMinute;
}

export function isLowFpsThreshold(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value)
    && value >= GAME_SETTINGS_CONSTRAINTS.minFps && value <= GAME_SETTINGS_CONSTRAINTS.maxFps;
}

export function isFashionThemeId(value: unknown): value is FashionThemeId {
  return typeof value === 'string' && (FASHION_THEME_IDS as readonly string[]).includes(value);
}

function isWage(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value)
    && value >= GAME_SETTINGS_CONSTRAINTS.minWage && value <= GAME_SETTINGS_CONSTRAINTS.maxWage;
}

function parseFashionSettings(value: unknown): FashionSettings | null {
  if (!hasKeys(value, FASHION_KEYS) || !hasKeys(value.wages, FASHION_ROLE_IDS)
      || !hasKeys(value.materialPrices, FASHION_MATERIAL_KEYS)) return null;
  const weeklyThemeInput: unknown = value.weeklyThemes;
  const weekendShowMinute = value.weekendShowMinute;
  if (!Array.isArray(weeklyThemeInput) || weeklyThemeInput.length !== GAME_SETTINGS_CONSTRAINTS.weeklyThemeCount
      || !isMinute(weekendShowMinute)) return null;

  const wages = {} as Record<FashionRoleId, number>;
  for (const role of FASHION_ROLE_IDS) {
    const wage = value.wages[role];
    if (!isWage(wage)) return null;
    wages[role] = wage;
  }
  const materialPrices = {} as Record<FashionMaterialId, number>;
  for (const material of FASHION_MATERIAL_KEYS) {
    const price = value.materialPrices[material];
    if (!isFashionMaterialPrice(price)) return null;
    materialPrices[material] = price;
  }
  const weeklyThemes: FashionThemeId[] = [];
  for (let i = 0; i < GAME_SETTINGS_CONSTRAINTS.weeklyThemeCount; i++) {
    const theme: unknown = weeklyThemeInput[i];
    if (!Object.hasOwn(weeklyThemeInput, i) || !isFashionThemeId(theme)) return null;
    weeklyThemes.push(theme);
  }
  return { wages, materialPrices, weeklyThemes, weekendShowMinute };
}

function parseGameSettings(value: unknown, stored: boolean): GameSettings | null {
  const required = stored ? ['hours', 'driver'] : TOP_LEVEL_KEYS;
  if (!hasKeys(value, required, stored ? STORED_OPTIONAL_GROUPS : [])
      || !hasKeys(value.hours, stored ? STORED_REQUIRED_SHOPS : SHOP_IDS, stored ? STORED_OPTIONAL_SHOPS : [])
      || !hasKeys(value.driver, ['cutoff'])) return null;
  const entries: [ShopId, ShopHours][] = [];
  for (const shop of SHOP_IDS) {
    const range = stored && !Object.hasOwn(value.hours, shop) ? VENUE_HOURS[shop] : value.hours[shop];
    if (!hasKeys(range, ['openMinute', 'closeMinute']) || !isMinute(range.openMinute) || !isMinute(range.closeMinute)
        || range.closeMinute - range.openMinute < GAME_SETTINGS_CONSTRAINTS.minOpenMinutes) return null;
    entries.push([shop, { openMinute: range.openMinute, closeMinute: range.closeMinute }]);
  }
  const hours = Object.fromEntries(entries) as Record<ShopId, ShopHours>;
  const cutoff = value.driver.cutoff;
  if (!isMinute(cutoff) || cutoff <= hours.bus_company.openMinute || cutoff > hours.bus_company.closeMinute) return null;
  const diagnostics = Object.hasOwn(value, 'diagnostics')
    ? value.diagnostics
    : stored ? STORED_GROUP_DEFAULTS.diagnostics : null;
  if (!hasKeys(
    diagnostics,
    stored ? ['press', 'collision'] : ['press', 'collision', 'fps', 'lowFpsReport', 'lowFpsThreshold'],
    stored ? ['fps', 'lowFpsReport', 'lowFpsThreshold'] : [],
  ) || typeof diagnostics.press !== 'boolean' || typeof diagnostics.collision !== 'boolean') return null;
  const fps = stored && !Object.hasOwn(diagnostics, 'fps') ? DEFAULT_DIAGNOSTICS.fps : diagnostics.fps;
  if (typeof fps !== 'boolean') return null;
  const lowFpsReport = stored && !Object.hasOwn(diagnostics, 'lowFpsReport')
    ? DEFAULT_DIAGNOSTICS.lowFpsReport : diagnostics.lowFpsReport;
  if (typeof lowFpsReport !== 'boolean') return null;
  const lowFpsThreshold = stored && !Object.hasOwn(diagnostics, 'lowFpsThreshold')
    ? DEFAULT_DIAGNOSTICS.lowFpsThreshold : diagnostics.lowFpsThreshold;
  if (!isLowFpsThreshold(lowFpsThreshold)) return null;
  const rawFashion = Object.hasOwn(value, 'fashion')
    ? value.fashion
    : stored ? STORED_GROUP_DEFAULTS.fashion : null;
  const fashion = parseFashionSettings(rawFashion);
  if (!fashion) return null;
  return {
    hours,
    driver: { cutoff },
    diagnostics: { press: diagnostics.press, collision: diagnostics.collision, fps, lowFpsReport, lowFpsThreshold },
    fashion,
  };
}

/** Validate a write payload: every group, including full diagnostics and fashion objects, must be present and exact. */
export function validateGameSettings(value: unknown): GameSettings | null {
  return parseGameSettings(value, false);
}

/**
 * Validate a persisted snapshot; omitted groups (fashion/diagnostics), omitted boutique hours, and omitted stored
 * diagnostics keys that predate them default, while every present group is otherwise strict.
 */
export function validateStoredGameSettings(value: unknown): GameSettings | null {
  return parseGameSettings(value, true);
}
