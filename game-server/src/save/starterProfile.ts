/**
 * 69 号：服务端可信建角初始化。
 *
 * 返回单个角色的当前完整可玩正文（profile / progress / inventory / rooms / pet / npcs /
 * quests / album / learning / settings / garden），不含存档包 shell。调用方负责按角色 ID
 * 幂等落库和返回摘要；本函数是纯同步、确定性的（同一输入与 now 产出相同正文）。
 *
 * 数据来源：
 * - 真实公共内容目录（starter/catalog.ts 只读 content/*.json 与 assets/manifest.json；
 *   不导入 game-client/src，不使用测试 fixture 或内置假商品表）；
 * - shared/ 的纯规则：服饰槽位与授予策略、钱包/现金包、共享实体库存初始化、存档白名单；
 * - starter/defaults.ts 的静态初始声明（默认穿搭、家具布局、卧室小物、默认设置/掌握度），
 *   其物品与家具 ID、槽位、免费属性和位置在建角前逐项对照真实目录校验。
 */
import type { CreateCharacterRequest } from '../../../shared/save/playProtocol.ts';
import { CLOTHING_SLOTS, EMPTY_SLOT_IDS, isPlayerGrantable, type ClothingSlot } from '../../../shared/actor/clothing.ts';
import {
  HOME_GEOMETRY_V2_FLAG,
  HOME_GEOMETRY_V3_FLAG,
  HOME_SAVE_PLACED_MAX_COL,
  HOME_SAVE_PLACED_MIN_COL,
} from '../../../shared/home/home-geometry.ts';
import {
  ID_RE,
  MAX_OWNED_ITEMS,
  SAVE_EYE_IDS,
  SAVE_FLOWER_IDS,
  SAVE_FORMAT,
  SAVE_FORMAT_VERSION,
  SAVE_SCHEMA_VERSION,
  SAVE_SKIN_IDS,
  findForbiddenKey,
  validateNewCharacterKitchen,
  validateSaveBundle,
} from '../../../shared/save/save-schema.ts';
import {
  cashBagToLegacyWallet,
  decomposeAmountGreedy,
  emptyCashBag,
  starterCashBag,
  sumCash,
} from '../../../shared/economy/economy.ts';
import {
  deriveHomePantryProjection,
  deriveHomeTreatsProjection,
  isWearableHandheldId,
  normalizePhysicalInventory,
} from '../../../shared/inventory/inventory.ts';
import { AppError, validationFailed } from '../errors.ts';
import { loadStarterCatalog, type StarterCatalog } from './starter/catalog.ts';
import {
  DEFAULT_OUTFIT,
  DEFAULT_THEME,
  HOME_LAYOUT_VERSION,
  NICKNAME_MAX,
  PET_COLOR_IDS,
  PET_KINDS,
  PET_NAME_MAX,
  WELCOME_FURNITURE_FLAG,
  buildStarterLayout,
  defaultBedroomItems,
  defaultMastery,
  defaultSettings,
  type StarterPetKind,
} from './starter/defaults.ts';

const MAX_TIMESTAMP = 4_102_444_800_000;
const SLOT_SET = new Set<string>(CLOTHING_SLOTS);
const SKIN_SET = new Set<string>(SAVE_SKIN_IDS);
const EYE_SET = new Set<string>(SAVE_EYE_IDS);
const BODY_TYPES = new Set<string>(['girl', 'boy']);
const PET_KIND_SET = new Set<string>(PET_KINDS);
const TOP_FIELDS = new Set<string>(['characterId', 'nickname', 'appearance', 'pet', 'outfit', 'themeId']);
const APPEARANCE_FIELDS = new Set<string>(['skin', 'eyes', 'bodyType']);
const PET_FIELDS = new Set<string>(['kind', 'name', 'color']);
const CONTROL_RE = /[\u0000-\u001f\u007f<>]/;

interface ValidatedCreate {
  characterId: string;
  nickname: string;
  appearance: Record<string, unknown>;
  pet: { kind: StarterPetKind; name: string; color?: string };
  outfit: Record<ClothingSlot, string>;
  themeId: string;
}

function reject(message: string): never {
  throw validationFailed(message);
}

function contentError(message: string): never {
  throw new Error(`starter content incompatible: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertNoUnknownFields(record: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) reject(`${label}含未知字段 ${key}`);
  }
}

function validateName(raw: unknown, max: number, label: string): string {
  if (typeof raw !== 'string') reject(`${label}应为文字`);
  if (CONTROL_RE.test(raw)) reject(`${label}里有不允许的内容`);
  const trimmed = raw.trim();
  if (trimmed.length < 1 || trimmed.length > max) reject(`${label}需要 1–${max} 个字符`);
  return trimmed;
}

function validateAppearance(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw)) reject('外观不合法');
  assertNoUnknownFields(raw, APPEARANCE_FIELDS, '外观');
  if (typeof raw.skin !== 'string' || !SKIN_SET.has(raw.skin)) reject('肤色不合法');
  if (typeof raw.eyes !== 'string' || !EYE_SET.has(raw.eyes)) reject('瞳色不合法');
  const appearance: Record<string, unknown> = { skin: raw.skin, eyes: raw.eyes };
  if (raw.bodyType !== undefined) {
    if (typeof raw.bodyType !== 'string' || !BODY_TYPES.has(raw.bodyType)) reject('身形不合法');
    appearance.bodyType = raw.bodyType;
  }
  return appearance;
}

function validatePet(raw: unknown, catalog: StarterCatalog): ValidatedCreate['pet'] {
  if (!isRecord(raw)) reject('宠物选择不合法');
  assertNoUnknownFields(raw, PET_FIELDS, '宠物选择');
  const kindRaw = raw.kind;
  if (typeof kindRaw !== 'string' || !PET_KIND_SET.has(kindRaw)) reject('宠物种类不合法');
  const kind = kindRaw as StarterPetKind;
  if (!catalog.pets.has(kind)) reject('宠物种类不在当前内容里');
  const name = validateName(raw.name, PET_NAME_MAX, '宠物名字');
  const colorRaw = raw.color;
  let color: string | undefined;
  if (colorRaw !== undefined) {
    if (typeof colorRaw !== 'string' || !PET_COLOR_IDS[kind].includes(colorRaw)) reject('宠物颜色不合法');
    color = colorRaw;
  }
  return { kind, name, ...(color !== undefined ? { color } : {}) };
}

function validateTheme(raw: unknown, catalog: StarterCatalog): string {
  const themeId = raw === undefined ? DEFAULT_THEME : raw;
  if (typeof themeId !== 'string') reject('小屋主题不合法');
  const theme = catalog.themes.get(themeId);
  if (!theme) reject('小屋主题不存在');
  if (!theme.starter) reject('初始只能选择免费的小屋主题');
  return themeId;
}

function validateOutfit(raw: unknown, catalog: StarterCatalog): Record<ClothingSlot, string> {
  const outfit: Record<ClothingSlot, string> = { ...DEFAULT_OUTFIT };
  if (raw === undefined) return outfit;
  if (!isRecord(raw)) reject('穿搭不合法');
  for (const [slot, value] of Object.entries(raw)) {
    if (!SLOT_SET.has(slot)) reject(`穿搭含未知槽位 ${slot}`);
    if (typeof value !== 'string' || value.length < 1 || value.length > 40) reject(`穿搭槽位 ${slot} 不合法`);
    const item = catalog.items.get(value);
    // 显式空槽 id（EMPTY_SLOT_IDS）与客户端 normalizeOutfit 同源，始终允许，即使目录里没有同名条目。
    const explicitEmpty = (EMPTY_SLOT_IDS as Readonly<Record<string, string>>)[slot] === value;
    if (explicitEmpty) {
      if (item && (item.slot !== slot || item.price !== 0 || !item.none)) reject(`穿搭槽位 ${slot} 的空槽物品不合法`);
    } else {
      if (!item || item.slot !== slot) reject(`穿搭槽位 ${slot} 的物品不存在或槽位不符`);
      if (item.price !== 0 || (!item.none && !isPlayerGrantable(item))) {
        reject(`初始穿搭不能使用收费或不可获得的物品 ${value}`);
      }
    }
    outfit[slot as ClothingSlot] = value;
  }
  return outfit;
}

/** 对照真实目录检查服务端静态初始声明；内容目录缺少/改名/变成收费时直接报错而不是带病建角。 */
function assertStarterCatalogCompatibility(catalog: StarterCatalog): void {
  for (const slot of CLOTHING_SLOTS) {
    const id = DEFAULT_OUTFIT[slot];
    const item = catalog.items.get(id);
    if (!item || item.slot !== slot) contentError(`默认穿搭 ${slot}=${id} 不在目录或槽位不符`);
    if (item.price !== 0 || (!item.none && !isPlayerGrantable(item))) contentError(`默认穿搭 ${slot}=${id} 不是免费可获得的初始物品`);
  }

  const defaultTheme = catalog.themes.get(DEFAULT_THEME);
  if (!defaultTheme?.starter) contentError(`默认小屋主题 ${DEFAULT_THEME} 不存在或不是初始主题`);

  const freeItems = catalog.itemList.filter((item) => item.price === 0 && (item.none || isPlayerGrantable(item)));
  if (freeItems.length > MAX_OWNED_ITEMS) contentError('免费物品数量超过 MAX_OWNED_ITEMS');
  for (const item of freeItems) if (item.id.length > 40) contentError(`免费物品 id 过长：${item.id}`);

  for (const petKind of PET_KINDS) {
    if (!catalog.pets.has(petKind)) contentError(`宠物 ${petKind} 不在当前内容里`);
    const layout = buildStarterLayout(petKind, 0);
    if (layout.inventory.length > 200 || layout.placed.length > 200) contentError(`${petKind} 初始家具超过存档上限`);
    const inventoryIds = new Set<string>();
    for (const item of layout.inventory) {
      if (item.instanceId.length > 64 || item.furnitureId.length > 40) contentError(`${petKind} 初始家具 ID 过长`);
      if (inventoryIds.has(item.instanceId)) contentError(`初始家具实例重复：${item.instanceId}`);
      inventoryIds.add(item.instanceId);
      if (!catalog.furnitureIds.has(item.furnitureId)) contentError(`初始家具不在目录里：${item.furnitureId}`);
    }
    const placedIds = new Set<string>();
    for (const item of layout.placed) {
      if (placedIds.has(item.instanceId)) contentError(`初始摆放实例重复：${item.instanceId}`);
      placedIds.add(item.instanceId);
      if (!inventoryIds.has(item.instanceId)) contentError(`初始摆放不在家具清单里：${item.instanceId}`);
      if (!catalog.furnitureIds.has(item.furnitureId)) contentError(`初始摆放家具不在目录里：${item.furnitureId}`);
      if (item.x < HOME_SAVE_PLACED_MIN_COL || item.x > HOME_SAVE_PLACED_MAX_COL) contentError(`${item.instanceId} 的初始 x 超出范围`);
      if (item.y < -20 || item.y > 20) contentError(`${item.instanceId} 的初始 y 超出范围`);
      if (!Number.isInteger(item.rotation) || item.rotation < 0 || item.rotation > 3) contentError(`${item.instanceId} 的初始朝向不合法`);
      if (!Number.isInteger(item.z) || item.z < -9 || item.z > 9) contentError(`${item.instanceId} 的初始层不合法`);
    }
  }

  const intro = catalog.introTemplate;
  if (intro.paramsCount > 0) contentError('开局模板带参数，服务端初始任务不支持参数解析');
  if (intro.id.length > 64 || intro.kind.length > 32 || intro.scene.length > 32 || intro.npc.length > 32 || intro.title.length > 160) {
    contentError('开局模板字段超出存档白名单');
  }
  if (!/^[A-Za-z0-9_.-]{1,128}$/.test(intro.firstStepId)) contentError('开局模板首步 stepId 超出存档白名单');
  if (catalog.knownRecipeIds.length > 50) contentError('开局已会食谱超过存档上限');
  for (const id of catalog.knownRecipeIds) if (id.length > 32) contentError(`食谱 id 过长：${id}`);
  if (!/^[A-Za-z0-9_-]{0,32}$/.test(catalog.defaultVoice)) contentError('默认声音 id 不合法');
}

function parseCreateCharacter(input: unknown, catalog: StarterCatalog): { errors: string[]; value?: ValidatedCreate } {
  if (!isRecord(input)) return { errors: ['建角请求必须是对象'] };
  const forbidden = findForbiddenKey(input);
  if (forbidden) return { errors: [`建角请求含不允许的键 ${forbidden}`] };
  const errors: string[] = [];
  for (const key of Object.keys(input)) {
    if (!TOP_FIELDS.has(key)) errors.push(`建角请求含未知字段 ${key}`);
  }
  const attempt = <T>(fn: () => T): T | undefined => {
    try {
      return fn();
    } catch (error) {
      if (error instanceof AppError) {
        errors.push(error.message);
        return undefined;
      }
      throw error;
    }
  };
  const characterId = attempt(() => {
    const raw = input.characterId;
    if (typeof raw !== 'string' || !ID_RE.test(raw)) reject('角色编号格式不对');
    return raw;
  });
  const nickname = attempt(() => validateName(input.nickname, NICKNAME_MAX, '昵称'));
  const appearance = attempt(() => validateAppearance(input.appearance));
  const pet = attempt(() => validatePet(input.pet, catalog));
  const themeId = attempt(() => validateTheme(input.themeId, catalog));
  const outfit = attempt(() => validateOutfit(input.outfit, catalog));
  const unique = [...new Set(errors)];
  if (
    unique.length > 0 ||
    characterId === undefined ||
    nickname === undefined ||
    appearance === undefined ||
    pet === undefined ||
    themeId === undefined ||
    outfit === undefined
  ) {
    return { errors: unique.length > 0 ? unique : ['建角请求不合法'] };
  }
  return { errors: [], value: { characterId, nickname, appearance, pet, outfit, themeId } };
}

/** 建角入参白名单校验：返回全部错误（空数组 = 合法），不抛校验异常。 */
export function validationErrorsOfCreate(input: unknown): string[] {
  const catalog = loadStarterCatalog();
  return parseCreateCharacter(input, catalog).errors;
}

/** 与客户端 hashSeed（FNV-1a 32 位）一致，用于 story_new_home 的稳定任务种子。 */
function fnv1a32(text: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function buildOpeningQuest(catalog: StarterCatalog, characterId: string, now: number): Record<string, unknown> {
  const template = catalog.introTemplate;
  return {
    questId: `q_${characterId}`,
    characterId,
    templateId: template.id,
    kind: template.kind,
    title: template.title,
    scene: template.scene,
    npc: template.npc,
    params: {},
    seed: fnv1a32(`${template.id}:${characterId}`),
    stepIndex: 0,
    stepId: template.firstStepId,
    stepState: { done: [], flag: false },
    cooked: [],
    status: 'active',
    createdAt: now,
  };
}

/**
 * 服务端建角入口。输入先经过白名单校验；输出与当前客户端 createNewSave 的首次合法角色状态一致，
 * 并补齐 shared 默认实体库存与空厨房，最后用 shared/save/save-schema.ts 的当前线上白名单自检。
 */
export function buildStarterProfile(input: CreateCharacterRequest, now: number): Record<string, any> {
  if (typeof now !== 'number' || !Number.isInteger(now) || now < 0 || now > MAX_TIMESTAMP) reject('创建时间不合法');
  const catalog = loadStarterCatalog();
  assertStarterCatalogCompatibility(catalog);
  const parsed = parseCreateCharacter(input, catalog);
  const request = parsed.value;
  if (!request) reject(parsed.errors[0] ?? '建角请求不合法');
  const { characterId, nickname, appearance, pet, outfit, themeId } = request;

  const layout = buildStarterLayout(pet.kind, now);
  if (layout.placed.length > 0 && now + layout.placed.length - 1 > MAX_TIMESTAMP) reject('创建时间超出允许范围');

  const ownedItems = catalog.itemList
    .filter((item) => item.price === 0 && (item.none || isPlayerGrantable(item)))
    .map((item) => item.id);
  const cashWallet = catalog.startCoins === 60 ? starterCashBag() : decomposeAmountGreedy(catalog.startCoins, true);
  if (sumCash(cashWallet) !== catalog.startCoins) {
    throw new Error('starter catalog: startCoins 与初始现金包不守恒');
  }
  const wallet = cashBagToLegacyWallet(cashWallet);

  // 与客户端存档读出时的默认实体库存一致：默认包架 2 只包 + 已拥有的免费包皮肤进衣柜 + 空厨房。
  const physical = normalizePhysicalInventory(undefined, characterId, {}, {}, ownedItems);
  if (isWearableHandheldId(outfit.wand) && ownedItems.includes(outfit.wand) && !physical.hands.right_hand) {
    physical.hands.right_hand = { kind: 'wand', itemId: outfit.wand };
  }
  const pantry = deriveHomePantryProjection(physical);
  const treats = deriveHomeTreatsProjection(physical);

  const recentOutfitItems = (['dress', 'shoes', 'crown'] as const)
    .map((slot) => outfit[slot])
    .filter((itemId) => {
      const item = catalog.items.get(itemId);
      return Boolean(item && !item.none);
    });

  const intro = catalog.introTemplate;
  const storyFlags: Record<string, boolean> = {
    [HOME_GEOMETRY_V2_FLAG]: true,
    [HOME_GEOMETRY_V3_FLAG]: true,
    [WELCOME_FURNITURE_FLAG]: true,
    [`layout:${HOME_LAYOUT_VERSION}`]: true,
    [`started:${intro.id}`]: true,
  };
  const milestones = catalog.milestones.filter((milestone) => milestone.conditionType === 'always').map((milestone) => milestone.id);

  const flowers: Record<string, number> = {};
  for (const flower of SAVE_FLOWER_IDS) flowers[flower] = 0;

  const homeRoom = {
    roomId: `${characterId}:home`,
    characterId,
    themeId,
    furniture: layout.placed,
    ambience: { time: 'day', weather: 'sunny' },
    petSpot: { kind: 'floor', x: 0.5, y: 0.86 },
    layouts: [],
    curtainsOpen: true,
    zoneStates: {
      bathroom: { floorPattern: 'tile-grid' },
      bedroom: { curtainsOpen: true, curtainRatio: 1, lightOn: false, floorPattern: 'wood-staggered' },
      living: { curtainsOpen: true, curtainRatio: 1, lightOn: false, floorPattern: 'wood-staggered' },
      entryway: { floorPattern: 'wood-staggered' },
      kitchen: { floorPattern: 'tile-grid' },
    },
    sceneItems: defaultBedroomItems(),
  };
  const bakeryRoom = {
    roomId: `${characterId}:bakery`,
    characterId,
    themeId: DEFAULT_THEME,
    furniture: [],
    ambience: { time: 'day', weather: 'sunny' },
    petSpot: { kind: 'floor', x: 0.5, y: 0.86 },
    layouts: [],
    curtainsOpen: true,
  };

  const profile: Record<string, any> = {
    profile: {
      characterId,
      nickname,
      appearance,
      outfit,
      themeId,
      createdAt: now,
      updatedAt: now,
      lastScene: 'home',
      tutorialDone: false,
      revision: 1,
      schemaVersion: SAVE_SCHEMA_VERSION,
    },
    progress: {
      characterId,
      unlocks: [],
      storyFlags,
      milestones,
      claimedEventIds: [],
      stickers: [],
      discovered: [],
      visited: {},
      wishCursor: 0,
      metrics: {},
      compat: { unknownItemIds: [] },
      mastery: defaultMastery(),
      activeOrder: null,
      recentOrderSignatures: [],
    },
    inventory: {
      characterId,
      coins: catalog.startCoins,
      stars: 0,
      wallet,
      cashWallet,
      piggyBank: emptyCashBag(),
      walletTier: 'starter',
      ownedWallets: ['starter'],
      walletReceipts: [],
      piggyReceipts: [],
      bankMirror: { deposits: [], fractionalInterestCents: 0, lastSyncedAt: now },
      walletMigratedV2: true,
      pantry,
      treats,
      physical,
      ownedItems: [...ownedItems],
      ownedThemes: [themeId],
      furniture: layout.inventory,
      recipes: [...catalog.knownRecipeIds],
      presets: [],
      customRecipes: [],
      recentOutfitItems,
    },
    rooms: [homeRoom, bakeryRoom],
    pet: {
      characterId,
      kind: pet.kind,
      name: pet.name,
      ...(pet.color !== undefined ? { color: pet.color } : {}),
      accessory: 'petacc_none',
      affinity: 0,
      mood: 80,
      firstActions: [],
      unlockedActions: ['feed', 'pet', 'play'],
      favoriteFound: false,
      sleeping: false,
    },
    npcs: { characterId, outfits: {}, friendship: {}, flags: {} },
    quests: [buildOpeningQuest(catalog, characterId, now)],
    album: [],
    learning: { characterId, skills: {}, levels: {}, streaks: {}, recent: [], evidence: [] },
    settings: defaultSettings(characterId, catalog.restDefaultMinutes, catalog.defaultVoice),
    garden: {
      characterId,
      plots: [0, 1, 2, 3].map((id) => ({ id, flower: null, stage: 0 })),
      flowers,
      bouquets: 0,
    },
  };

  const kitchenErrors = validateNewCharacterKitchen(profile);
  if (kitchenErrors.length) throw new Error(`starter profile kitchen invalid: ${kitchenErrors[0]}`);
  const validation = validateSaveBundle({
    format: SAVE_FORMAT,
    formatVersion: SAVE_FORMAT_VERSION,
    exportedAt: new Date(now).toISOString(),
    profiles: [profile],
  });
  if (!validation.ok) throw new Error(`starter profile failed save schema: ${validation.errors[0] ?? 'unknown error'}`);
  return profile;
}
