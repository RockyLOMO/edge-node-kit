/**
 * 存档的线上格式（wire schema）与纯校验逻辑。
 *
 * 游戏端（game/src/storage/transfer.ts 的导入、云存档的上传和下载）和服务端（server/src/save/saves.ts）共用这一份：
 * 同一段 JSON 在两边得到同一个结论。这个文件只依赖零依赖的 `./home-geometry.ts`（共用小屋几何边界），
 * 可以同时被浏览器打包、Node 直接加载和服务端 `tsc` 构建。
 *
 * 约定：
 * - 存档包（bundle）里每个角色的照片不带二进制：要么带 `pngRef`（按 sha256 引用已上传的图片），要么带 `pngDataUrl`（内嵌，旧格式）；
 * - 任何多余字段、类型不对、长度超限、ID 格式不对都算错误，不会被悄悄忽略；
 * - 出现 `__proto__` / `constructor` / `prototype` 这类键一律拒绝（防止原型污染）。
 */
import {
  HOME_SAVE_PLACED_MAX_COL,
  HOME_SAVE_PLACED_MIN_COL,
  HOME_WORLD_MAX_X,
  HOME_WORLD_MIN_X,
} from '../home/home-geometry.ts';
import {
  FASHION_MATERIAL_STACK_MAX,
  HOME_DISH_MAP,
  KITCHEN_COUNT_MAX,
  KITCHEN_TRAY_MAX_SLOTS,
  KITCHEN_TRAY_MAX_UNITS,
  KITCHEN_WORKS_MAX,
  defaultKitchenState,
  isFashionMaterialStack,
  isHomeDishKey,
  sizeUnitsOfItem,
  type StackItemKind,
} from '../inventory/inventory.ts';
import {
  FASHION_CUT_IDS,
  FASHION_FABRIC_IDS,
  isFashionMaterialId,
} from '../actor/fashionDesign.ts';
import {
  FASHION_DRAFT_DESIGN_LIMITS,
  FASHION_DRAFT_ID_RE,
  FASHION_DRAFT_MAX_STEP,
  FASHION_DRAFT_MODES,
  isFashionDraft,
} from './fashionDraft.ts';

export const SAVE_FORMAT = 'dreamtown-save';
/** v2：每个角色多了 garden（魔法花园）。v1 的文件仍然可以导入 */
export const SAVE_FORMAT_VERSION = 2;
/** 存档结构版本（profile.schemaVersion）：v2 扩展 16 槽服饰与 MAX_OWNED_ITEMS=2048，兼容读取 v1 */
export const SAVE_SCHEMA_VERSION = 2;
/** 单个角色最多拥有的服饰/装扮物品数（55 号由 500 扩容至 2048） */
export const MAX_OWNED_ITEMS = 2048;
/** 一个存档包的最大体积（与游戏里导入文件的上限一致） */
export const MAX_SAVE_BYTES = 24 * 1024 * 1024;
/** 一张照片的 PNG 最大字节数（内嵌 dataURL 时最多 5 600 000 个字符，约 4.2 MB 二进制） */
export const MAX_PHOTO_BYTES = 4_200_000;
/** 单个账号最多多少个角色（与游戏内容 economy.maxProfiles 及服务端 MAX_CHARACTERS 默认值一致；game/tests/unit/save/saveSchema.test.ts 核对） */
export const MAX_PROFILES = 4;
/** 66 号 §6.1：作品名称/隐藏偏好最多 30 条（按 workId 关联在册作品，过期清理） */
export const KITCHEN_WORK_PREFS_MAX = 30;

/** 造型槽位：必须和 shared/actor/clothing.ts 的 CLOTHING_SLOTS 及 game/src/core/types.ts 的 SLOTS 相同（单测锁定） */
export const SAVE_SLOTS = [
  'hairStyle',
  'hairColor',
  'dress',
  'top',
  'bottom',
  'outerwear',
  'shoes',
  'socks',
  'gloves',
  'crown',
  'bag',
  'wings',
  'wand',
  'lips',
  'blush',
  'eyeshadow',
] as const;
/**
 * 后来才加的造型槽位：旧存档、旧版本客户端上传的存档里没有，服务端按「没穿」放行而不是判为非法存档。
 * 客户端读到没有这些槽位的造型时补成对应的「空」物品（见 game/src/core/save/default.ts）。
 */
export const SAVE_OPTIONAL_SLOTS = ['socks', 'gloves', 'top', 'bottom', 'outerwear'] as const;
/** 花的种类：必须和 game/src/core/types.ts 的 FLOWER_IDS 相同 */
export const SAVE_FLOWER_IDS = ['rose', 'tulip', 'sunflower', 'lily', 'daisy', 'lavender', 'carnation', 'bluebell'] as const;
/** 合法肤色与瞳色（与 shared/actor/appearance.ts / game/src/core/save/default.ts 同源，单测锁定等值） */
export const SAVE_SKIN_IDS = ['peach', 'cream', 'honey', 'cocoa'] as const;
export const SAVE_EYE_IDS = ['violet', 'brown', 'blue', 'green'] as const;

// ───────────────────── 小型结构校验 ─────────────────────
export type S =
  | { k: 'str'; max: number; match?: RegExp }
  | { k: 'num'; min: number; max: number; integer?: boolean }
  | { k: 'bool' }
  | { k: 'enum'; values: readonly string[] }
  | { k: 'union'; of: S[] }
  /** 可以是 null */
  | { k: 'nullable'; of: S }
  | { k: 'arr'; item: S; max: number }
  | { k: 'obj'; fields: Record<string, S>; opt?: readonly string[] }
  | { k: 'dict'; value: S; max: number; key?: RegExp };

export const str = (max: number, match?: RegExp): S => ({ k: 'str', max, match });
export const int = (min: number, max: number): S => ({ k: 'num', min, max, integer: true });
export const num = (min: number, max: number): S => ({ k: 'num', min, max });
export const bool: S = { k: 'bool' };
export const en = (...values: string[]): S => ({ k: 'enum', values });
export const nullable = (of: S): S => ({ k: 'nullable', of });
export const arr = (item: S, max: number): S => ({ k: 'arr', item, max });
export const obj = (fields: Record<string, S>, opt?: readonly string[]): S => ({ k: 'obj', fields, opt });
export const dict = (value: S, max: number, key?: RegExp): S => ({ k: 'dict', value, max, key });

export const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ID = str(64, ID_RE);
const TS = int(0, 4102444800000); // 到 2100 年
const OUTFIT = obj(Object.fromEntries(SAVE_SLOTS.map((s) => [s, str(40)])), SAVE_OPTIONAL_SLOTS);
const APPEARANCE = obj({ skin: en(...SAVE_SKIN_IDS), eyes: en(...SAVE_EYE_IDS), bodyType: en('girl', 'boy') }, ['bodyType']);
const LOOK = obj({ appearance: APPEARANCE, outfit: OUTFIT });
const NAME = str(24);
const SHA256_RE = /^[a-f0-9]{64}$/;

const PROFILE = obj({
  characterId: ID,
  nickname: NAME,
  appearance: APPEARANCE,
  outfit: OUTFIT,
  themeId: str(32),
  createdAt: TS,
  updatedAt: TS,
  lastScene: str(32),
  tutorialDone: bool,
  revision: int(0, 1_000_000_000),
  schemaVersion: int(1, 99),
});
const DIM_MASTERY = obj({
  level: int(1, 3),
  streak: int(0, 99),
  struggleStreak: int(0, 99),
  maxLevel: int(1, 3),
  clears: int(0, 1_000_000),
});
const MASTERY = obj({
  math_checkout: DIM_MASTERY,
  math_shop: DIM_MASTERY,
  english_listen: DIM_MASTERY,
  mini_games: DIM_MASTERY,
  math_restock: DIM_MASTERY,
}, ['math_restock']);
/** 43 号 H11：散客订单里的一份甜品 */
const ORDER_ITEM = obj({
  recipe: str(32),
  qty: int(1, 9),
  toppings: arr(str(32), 8),
});
/**
 * 43 号 H11：正在进行的那一张散客订单快照。先生成、落盘，再展示；刷新后恢复成同一单、同一题、同样的份数。
 * 可选字段（旧存档没有），不提升存档格式版本。
 */
const ACTIVE_ORDER = obj({
  orderId: ID,
  source: en('walkin'),
  npcId: str(32),
  items: arr(ORDER_ITEM, 3),
  mathTemplate: en('add20', 'change', 'mul', 'share', 'count', 'add100', 'shape', 'measure', 'compare', 'sub', 'pattern', 'time'),
  seed: int(0, 4_294_967_295),
  tier: int(1, 3),
  level: int(0, 2),
  phase: en('cook', 'choose', 'math'),
  completedSteps: int(0, 3),
  commandId: ID,
  createdAt: TS,
});
const PROGRESS = obj({
  characterId: ID,
  unlocks: arr(str(32), 50),
  storyFlags: dict(bool, 500),
  milestones: arr(str(32), 50),
  claimedEventIds: arr(str(96), 6000),
  stickers: arr(str(32), 100),
  discovered: arr(str(32), 100),
  visited: dict(int(0, 1_000_000_000), 30),
  wishCursor: int(0, 1_000_000_000),
  metrics: dict(int(0, 1_000_000_000), 100),
  compat: obj({ unknownItemIds: arr(str(64), 300), legacy: str(64) }, ['legacy']),
  mastery: MASTERY,
  // 43 号 H11：同一时间最多一张；最近做过的订单签名最多 5 条
  activeOrder: nullable(ACTIVE_ORDER),
  recentOrderSignatures: arr(str(96), 5),
}, ['mastery', 'activeOrder', 'recentOrderSignatures']);
const PLACED = obj({
  instanceId: str(64),
  furnitureId: str(40),
  x: int(HOME_SAVE_PLACED_MIN_COL, HOME_SAVE_PLACED_MAX_COL),
  y: int(-20, 20),
  rotation: int(0, 3),
  z: int(-9, 9),
  state: dict({ k: 'union', of: [bool, str(32)] }, 20, /^[a-z:]{1,24}$/),
  placedAt: TS,
});
const PET_SPOT = obj(
  { kind: en('floor', 'furniture'), x: num(0, 1), y: num(0, 1), instanceId: str(64), relation: en('on', 'under') },
  ['x', 'y', 'instanceId', 'relation'],
);
const LAYOUT = obj({ id: str(64), name: NAME, themeId: str(32), furniture: arr(PLACED, 200) });
const ZONE_STATE = obj(
  {
    curtainsOpen: bool,
    curtainRatio: num(0, 1),
    lightOn: bool,
    floorPattern: en('wood-staggered', 'tile-grid', 'legacy-lines'),
  },
  ['curtainsOpen', 'curtainRatio', 'lightOn', 'floorPattern'],
);
const OBJECT_REF = obj({
  kind: en('builtin', 'furniture', 'item', 'actor'),
  id: str(64),
});
const ITEM_LOCATION: S = {
  k: 'union',
  of: [
    obj({ kind: en('floor'), zoneId: en('bathroom', 'bedroom', 'living', 'entryway', 'kitchen', 'garden'), x: num(HOME_WORLD_MIN_X, HOME_WORLD_MAX_X), y: num(0, 400) }),
    obj({ kind: en('anchor'), owner: OBJECT_REF, anchorId: str(32) }),
    obj({ kind: en('container'), owner: OBJECT_REF, slotId: str(32) }),
    obj({ kind: en('hand'), actorId: en('player', 'pet'), slot: en('left', 'right') }),
    obj({ kind: en('storage') }),
  ],
};
const SCENE_ITEM = obj(
  {
    instanceId: ID,
    defId: ID,
    location: ITEM_LOCATION,
    state: dict({ k: 'union', of: [bool, num(-10000, 10000), str(32)] }, 12, /^[A-Za-z0-9_:-]{1,24}$/),
  },
  ['state'],
);
const HOME_ZONE_RE = /^(bathroom|bedroom|living|entryway|kitchen)$/;
const ROOM = obj({
  roomId: str(96),
  characterId: ID,
  themeId: str(32),
  zoneThemes: dict(str(32), 8, HOME_ZONE_RE),
  zoneStates: dict(ZONE_STATE, 8, HOME_ZONE_RE),
  sceneItems: arr(SCENE_ITEM, 48),
  furniture: arr(PLACED, 200),
  ambience: obj({ time: en('morning', 'day', 'evening', 'night'), weather: en('sunny', 'rainy', 'snowy') }),
  petSpot: PET_SPOT,
  layouts: arr(LAYOUT, 3),
  curtainsOpen: bool,
  // 43 号 H08：照片展示墙的相框引用（实例 id → 三个相框里的照片 id 或 null）。只引用相册里已有的照片
  photoWall: dict(arr(nullable(ID), 3), 8, ID_RE),
}, ['curtainsOpen', 'zoneThemes', 'zoneStates', 'sceneItems', 'photoWall']);
const WALLET = obj({
  '1': int(0, 10_000_000),
  '2': int(0, 10_000_000),
  '5': int(0, 10_000_000),
  '10': int(0, 10_000_000),
  '20': int(0, 10_000_000),
  '50': int(0, 10_000_000),
});
const CASH_BAG = obj({
  coin_1: int(0, 10_000_000),
  coin_2: int(0, 10_000_000),
  coin_5: int(0, 10_000_000),
  bill_5: int(0, 10_000_000),
  bill_10: int(0, 10_000_000),
  bill_20: int(0, 10_000_000),
  bill_50: int(0, 10_000_000),
});
const BANK_DEPOSIT_MIRROR = obj(
  {
    depositId: str(80),
    receiptId: str(80),
    principal: int(1, 10_000_000),
    openedAt: TS,
    lastAccruedAt: TS,
    status: en('active', 'redeemed'),
    redeemedAt: nullable(TS),
  },
  ['redeemedAt'],
);
const BANK_MIRROR = obj(
  {
    deposits: arr(BANK_DEPOSIT_MIRROR, 100),
    fractionalInterestCents: int(0, 10_000_000),
    lastSyncedAt: TS,
  },
  ['lastSyncedAt'],
);
const BAG_LOCATION: S = {
  k: 'union',
  of: [
    obj({ kind: en('equipped'), slot: en('left_hand', 'right_hand', 'back') }),
    obj(
      { kind: en('home_rack'), mapId: en('home'), rackId: str(64), hookIndex: int(0, 1), hungAt: num(0, 1e16) },
      ['hookIndex', 'hungAt'],
    ),
    obj({ kind: en('home_storage'), containerId: en('wardrobe', 'bag_rack') }),
    obj({ kind: en('world'), mapId: str(32), x: num(-2000, 6000), y: num(-2000, 6000) }),
    obj({ kind: en('anchor'), mapId: str(32), ownerId: str(64), anchorId: str(48) }),
    obj({ kind: en('locker'), mapId: str(32), lockerId: str(64) }),
    obj({ kind: en('cart_personal'), mapId: en('supermarket'), cartId: str(64) }),
  ],
};
const BAG_INSTANCE = obj(
  {
    instanceId: str(80),
    defId: en(
      'carry.handbag.small',
      'carry.handbag.large',
      'carry.canvas.tote',
      'carry.shopping_bag',
      'carry.basket',
      'carry.backpack.basic',
      'carry.backpack.large',
    ),
    skinId: str(48),
    ownerId: ID,
    location: BAG_LOCATION,
  },
  ['skinId'],
);
// ───────────────────── 66 号 §6.1：厨房会话、托盘与作品外观 ─────────────────────
const KITCHEN_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const KITCHEN_RECIPE_KEY_RE = /^home:[A-Za-z0-9_-]{1,64}$/;
const KITCHEN_WORK_PREF_NAME_RE = /^[^\u0000-\u001f\u007f<>]*$/;
const KITCHEN_ID = str(80, KITCHEN_ID_RE);
const KITCHEN_RECIPE_KEY = str(80, KITCHEN_RECIPE_KEY_RE);
const DISH_LOOK_POINT: S = {
  k: 'union',
  of: [
    obj({ x: int(0, 100), y: int(0, 100) }),
    arr(int(0, 100), 2),
  ],
};
const DISH_LOOK = obj({
  plate: int(0, 2),
  pieces: int(0, 6),
  mix: int(0, 1),
  browning: int(0, 1),
  water: int(0, 1),
  points: arr(DISH_LOOK_POINT, 6),
});
const STACK_DISH_LOOK = obj({
  workId: KITCHEN_ID,
  look: DISH_LOOK,
});
const KITCHEN_TRAY_ORIGIN: S = {
  k: 'union',
  of: [
    obj({ kind: en('home_container'), containerId: en('fridge', 'pantry_cabinet') }),
    obj({ kind: en('bag'), bagId: KITCHEN_ID }),
    obj({ kind: en('hand'), slot: en('left_hand', 'right_hand') }),
  ],
};
const KITCHEN_TRAY_LINE = obj({
  stackId: KITCHEN_ID,
  origin: KITCHEN_TRAY_ORIGIN,
  originalStackId: KITCHEN_ID,
});
const KITCHEN_SESSION = obj({
  id: KITCHEN_ID,
  rev: int(1, 1_000_000_000),
  mode: en('guide', 'solo', 'create'),
  recipeKey: nullable(KITCHEN_RECIPE_KEY),
  phase: en('collect', 'prepared', 'cooked'),
  anchor: en('fridge', 'hands', 'counter'),
  lines: arr(KITCHEN_TRAY_LINE, KITCHEN_TRAY_MAX_SLOTS),
  outputId: KITCHEN_ID,
  createdAt: TS,
}, ['outputId']);
const KITCHEN_WORK = obj({
  workId: KITCHEN_ID,
  recipeKey: KITCHEN_RECIPE_KEY,
  at: TS,
  look: DISH_LOOK,
});
const KITCHEN_COUNTS = dict(int(0, KITCHEN_COUNT_MAX), 21, KITCHEN_RECIPE_KEY_RE);
const KITCHEN_VISIT = obj({
  id: KITCHEN_ID,
  npcId: KITCHEN_ID,
  status: en('invited', 'seated', 'served'),
  expiresAt: TS,
});
const KITCHEN_V1 = obj({
  v: int(1, 1),
  session: nullable(KITCHEN_SESSION),
  counts: KITCHEN_COUNTS,
  works: arr(KITCHEN_WORK, KITCHEN_WORKS_MAX),
  visit: nullable(KITCHEN_VISIT),
}, ['visit']);
const KITCHEN_WORK_PREF = obj({
  name: str(12, KITCHEN_WORK_PREF_NAME_RE),
  hidden: bool,
}, ['name', 'hidden']);
const KITCHEN_WORK_PREFS = dict(KITCHEN_WORK_PREF, KITCHEN_WORK_PREFS_MAX, KITCHEN_ID_RE);
const STACK_LOCATION: S = {
  k: 'union',
  of: [
    obj({ kind: en('bag'), bagId: str(80) }),
    obj({ kind: en('hand'), slot: en('left_hand', 'right_hand') }),
    obj({ kind: en('home_container'), containerId: en('fridge', 'pantry_cabinet', 'toybox', 'bookshelf', 'dining_table') }),
    obj({ kind: en('pickup_counter'), mapId: str(32), orderId: str(80) }),
    obj({ kind: en('world'), mapId: str(32), x: num(-2000, 6000), y: num(-2000, 6000) }),
    obj({ kind: en('kitchen_tray'), sessionId: KITCHEN_ID }),
  ],
};
const STACK_ITEM_KINDS = [
  'pantry',
  'treat',
  'toy',
  'book',
  'tool',
  'material',
] as const satisfies readonly StackItemKind[];
const INVENTORY_STACK = obj({
  stackId: str(80),
  itemKind: en(...STACK_ITEM_KINDS),
  sku: str(64, ID_RE),
  quantity: int(1, 999),
  ownerId: ID,
  location: STACK_LOCATION,
  dishLook: STACK_DISH_LOOK,
}, ['dishLook']);
const HAND_HOLDING: S = {
  k: 'union',
  of: [
    obj({ kind: en('bag'), bagId: str(80) }),
    obj({ kind: en('stack'), stackId: str(80) }),
    obj({ kind: en('scene_item'), instanceId: str(80) }),
    obj({ kind: en('umbrella'), itemId: en('umbrella_basic'), open: bool }),
    obj({ kind: en('wand'), itemId: str(64) }),
  ],
};
const TWO_HAND_TOOL = obj({
  kind: en('cart', 'trolley', 'tray', 'box'),
  refId: str(80),
  mapId: str(32),
});
const HOME_DELIVERY = obj({
  orderId: str(80),
  kind: en('furniture', 'theme', 'item'),
  id: str(64),
  qty: int(1, 40),
  deliveredAt: TS,
});
const PHYSICAL_INVENTORY = obj({
  revision: int(0, 1_000_000_000),
  bags: arr(BAG_INSTANCE, 48),
  stacks: arr(INVENTORY_STACK, 120),
  hands: obj({
    left_hand: nullable(HAND_HOLDING),
    right_hand: nullable(HAND_HOLDING),
    twoHandTool: nullable(TWO_HAND_TOOL),
  }),
  backBagId: nullable(str(80)),
  completedHomeRecipes: arr(str(80), 60),
  selectedRecipeKey: nullable(str(80)),
  firstUseGuidesDone: arr(str(48), 32),
  deliveries: arr(HOME_DELIVERY, 30),
  kitchenV1: KITCHEN_V1,
}, ['kitchenV1']);
const FASHION_DRAFT_DESIGN = obj({
  cutId: en(...FASHION_CUT_IDS),
  fabric: en(...FASHION_FABRIC_IDS),
  colorIndex: int(0, FASHION_DRAFT_DESIGN_LIMITS.colorIndexMax),
  pattern: int(0, FASHION_DRAFT_DESIGN_LIMITS.patternMax),
  ornament: int(0, FASHION_DRAFT_DESIGN_LIMITS.ornamentMax),
  edge: int(0, FASHION_DRAFT_DESIGN_LIMITS.edgeMax),
});
const FASHION_DRAFT_SHAPE = obj({
  version: int(1, 1),
  id: str(80, FASHION_DRAFT_ID_RE),
  mode: en(...FASHION_DRAFT_MODES),
  design: FASHION_DRAFT_DESIGN,
  step: int(-1, FASHION_DRAFT_MAX_STEP),
  wrap: bool,
  assisted: arr(int(0, FASHION_DRAFT_MAX_STEP - 1), FASHION_DRAFT_MAX_STEP),
  revision: int(0, Number.MAX_SAFE_INTEGER),
});
const INVENTORY = obj({
  characterId: ID,
  coins: int(0, 10_000_000),
  stars: int(0, 10_000_000),
  wallet: WALLET,
  cashWallet: CASH_BAG,
  piggyBank: CASH_BAG,
  walletTier: en('starter', 'medium', 'large'),
  ownedWallets: arr(en('starter', 'medium', 'large'), 6),
  walletReceipts: arr(str(80), 40),
  piggyReceipts: arr(str(80), 100),
  bankMirror: BANK_MIRROR,
  walletMigratedV2: bool,
  pantry: dict(int(0, 999), 60, ID_RE),
  treats: dict(int(0, 999), 60, ID_RE),
  physical: PHYSICAL_INVENTORY,
  ownedItems: arr(str(40), MAX_OWNED_ITEMS),
  ownedThemes: arr(str(32), 40),
  furniture: arr(obj({ instanceId: str(64), furnitureId: str(40) }), 200),
  recipes: arr(str(32), 50),
  presets: arr(obj({ id: str(64), name: NAME, outfit: OUTFIT }), 20),
  /** 70 号 T7：单份无价值设计草稿；仅由 saveFashionDraft 动作写入，可空 */
  fashionDraft: nullable(FASHION_DRAFT_SHAPE),
  fashionDraftRevision: int(0, Number.MAX_SAFE_INTEGER),
  customRecipes: arr(obj({ id: str(64), name: NAME, recipe: str(32), toppings: arr(str(32), 8), createdAt: TS }), 30),
  /** 最近穿过的衣物（最新的在前）：只决定小屋衣柜先挂哪几件。旧存档可以没有 */
  recentOutfitItems: arr(str(40), 12),
  /** 66 号 §6.1：作品名称 / 隐藏偏好（纯本地偏好，最多 30 条；可选字段不使旧档失效） */
  kitchenWorkPrefs: KITCHEN_WORK_PREFS,
}, [
  'wallet',
  'cashWallet',
  'piggyBank',
  'walletTier',
  'ownedWallets',
  'walletReceipts',
  'piggyReceipts',
  'bankMirror',
  'walletMigratedV2',
  'pantry',
  'treats',
  'physical',
  'recentOutfitItems',
  'kitchenWorkPrefs',
  'fashionDraft',
  'fashionDraftRevision',
]);
const PET = obj(
  {
    characterId: ID,
    kind: en('cat', 'rabbit', 'dog', 'duck'),
    name: NAME,
    color: str(24),
    accessory: str(40),
    affinity: int(0, 1_000_000),
    mood: int(0, 100),
    firstActions: arr(str(16), 10),
    unlockedActions: arr(str(16), 10),
    favoriteFound: bool,
    sleeping: bool,
  },
  ['color'],
);
const NPC_BEAUTY_OVERRIDE = obj(
  {
    hairStyle: ID,
    hairColor: ID,
    eyes: ID,
    crown: ID,
    lips: ID,
    blush: ID,
    eyeshadow: ID,
    updatedAt: TS,
    makeupExpiresAt: TS,
    sourceTaskId: str(80, ID_RE),
  },
  ['hairStyle', 'hairColor', 'eyes', 'crown', 'lips', 'blush', 'eyeshadow', 'makeupExpiresAt', 'sourceTaskId'],
);
const NPCS = obj(
  {
    characterId: ID,
    outfits: dict(OUTFIT, 30, ID_RE),
    beautyOverrides: dict(NPC_BEAUTY_OVERRIDE, 30, ID_RE),
    friendship: dict(int(0, 1_000_000), 30, ID_RE),
    flags: dict(bool, 100),
  },
  ['beautyOverrides'],
);
const QUEST = obj({
  questId: str(80),
  characterId: ID,
  templateId: str(64),
  kind: en('story', 'wish', 'challenge'),
  title: str(160),
  scene: str(32),
  npc: str(32),
  params: dict(str(40), 20),
  seed: int(0, 4_294_967_295),
  stepIndex: int(0, 99),
  // 74 号 §2C：当前活动步骤的稳定 stepId（活动步携带，终态省略；旧档缺省由服务端读档按模板顺序映射一次）
  stepId: str(128, /^[A-Za-z0-9_.-]{1,128}$/),
  stepState: obj({ done: arr(str(40), 20), flag: bool }),
  cooked: arr(str(32), 20),
  status: en('active', 'completed', 'claimed', 'skipped'),
  createdAt: TS,
}, ['stepId']);
const PHOTO = obj(
  {
    photoId: str(80),
    characterId: ID,
    sceneId: str(32),
    createdAt: TS,
    background: str(32),
    expression: en('smile', 'happy', 'wink', 'surprised', 'sleepy'),
    pose: en('stand', 'wave', 'twirl', 'jump', 'sit'),
    look: LOOK,
    subjectName: NAME,
    stickers: arr(obj({ id: str(48), x: num(0, 1), y: num(0, 1), size: num(16, 200) }), 8),
    /** SVG 快照：新拍照片动作必带；持久域相册索引只存元数据与可选 pngRef，重载后不带 svg */
    svg: str(600_000),
    /** 旧格式：图片内嵌在存档里 */
    pngDataUrl: str(5_600_000, /^data:image\/png;base64,[A-Za-z0-9+/=]+$/),
    /** 云存档：图片已经单独上传，这里只记它的 sha256 和字节数 */
    pngRef: obj({ sha256: str(64, SHA256_RE), bytes: int(1, MAX_PHOTO_BYTES) }),
  },
  ['svg', 'pngDataUrl', 'pngRef'],
);
const LEARNING = obj({
  characterId: ID,
  // 技能 id 形如 math.add20 / en.word.pink / legacy.english：比普通 id 多了点，所以单独用一条规则
  skills: dict(obj({ independent: int(0, 1_000_000), hinted: int(0, 1_000_000), skipped: int(0, 1_000_000) }), 500, /^[A-Za-z0-9_.-]{1,64}$/),
  levels: dict(int(0, 9), 100),
  streaks: dict(int(0, 99), 100),
  recent: arr(obj({ at: TS, skillId: str(64), outcome: en('independent', 'hinted', 'skipped'), label: str(64) }), 80),
  // 43 号 H16：结构化学习证据，最多 300 条；超出后最旧的按 skillId 折叠成一条计数（activityId = summary）
  evidence: arr(
    obj(
      {
        instanceId: str(64, ID_RE),
        at: TS,
        activityId: en('sorting', 'sharing', 'pairs', 'puzzle', 'treasure', 'bouquet', 'route', 'find', 'clock', 'plates', 'outfit', 'english', 'summary'),
        skillId: str(64, /^[A-Za-z0-9_.-]{1,64}$/),
        questionIds: arr(str(64), 12),
        firstAttempt: bool,
        correctCount: int(0, 12),
        assisted: bool,
        summary: obj({ count: int(1, 1_000_000), correct: int(0, 1_000_000), firstAttempt: int(0, 1_000_000) }),
      },
      ['summary'],
    ),
    300,
  ),
}, ['evidence']);
const SETTINGS = obj(
  {
    characterId: ID,
    sound: bool,
    bgm: bool,
    motion: bool,
    voice: bool,
    restMinutes: int(0, 180),
    curriculum: en('g1', 'g2', 'both'),
    subjectRatio: en('even', 'math', 'english'),
    parentPin: str(8, /^\d{0,8}$/),
    // 英语单词的朗读声音。旧版本导出的文件里没有它；不认识的声音包在读取存档时会换成默认的那一套，所以这里只查格式
    languageMode: en('en-zh', 'en', 'zh-en'),
    actionVoice: bool,
    voiceEn: str(32, /^[A-Za-z0-9_-]{0,32}$/),
    // 系统语音兜底。旧版本导出的文件里没有它，读取存档时按开启处理
    sfxVolume:num(0,1), bgmVolume:num(0,1), voiceVolume:num(0,1),
    voiceFallback: bool,
    // 拖拽看其他房间后是否自动切回主角所在镜头（默认关闭）
    autoFollowCamera: bool,
  },
  ['sfxVolume','bgmVolume','voiceVolume','migrateLegacyAsked', 'voiceEn', 'languageMode', 'actionVoice', 'voiceFallback', 'autoFollowCamera'],
);
/** 魔法花园：4 块花圃、花篮里每种花的数量、包好的花束数 */
const GARDEN = obj({
  characterId: ID,
  plots: arr(obj({ id: int(0, 3), flower: nullable(en(...SAVE_FLOWER_IDS)), stage: int(0, 3) }), 4),
  flowers: dict(int(0, 999), SAVE_FLOWER_IDS.length, new RegExp(`^(?:${SAVE_FLOWER_IDS.join('|')})$`)),
  bouquets: int(0, 1_000_000_000),
});
export const PROFILE_BUNDLE = obj(
  {
    profile: PROFILE,
    progress: PROGRESS,
    inventory: INVENTORY,
    rooms: arr(ROOM, 4),
    pet: PET,
    npcs: NPCS,
    quests: arr(QUEST, 20),
    album: arr(PHOTO, 60),
    learning: LEARNING,
    settings: SETTINGS,
    // 魔法花园（P1）。v1 导出的文件里没有它
    garden: GARDEN,
  },
  ['garden'],
);
export const BUNDLE = obj(
  {
    format: en(SAVE_FORMAT),
    formatVersion: int(1, 99),
    exportedAt: str(40),
    app: obj({ schemaVersion: int(1, 99), contentVersion: str(32) }),
    profiles: arr(PROFILE_BUNDLE, MAX_PROFILES),
  },
  ['app'],
);

export function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 逐字段校验；errors 最多收集 30 条 */
export function checkShape(schema: S, value: unknown, path: string, errors: string[]): void {
  if (errors.length >= 30) return;
  const bad = (why: string) => errors.push(`${path || '根节点'} ${why}`);
  switch (schema.k) {
    case 'str':
      if (typeof value !== 'string') bad('应为文字');
      else if (value.length > schema.max) bad(`过长（最多 ${schema.max}）`);
      else if (schema.match && !schema.match.test(value)) bad('格式不正确');
      break;
    case 'num':
      if (typeof value !== 'number' || !Number.isFinite(value)) bad('应为数字');
      else if (value < schema.min || value > schema.max) bad(`超出范围 ${schema.min}–${schema.max}`);
      else if (schema.integer && !Number.isInteger(value)) bad('应为整数');
      break;
    case 'bool':
      if (typeof value !== 'boolean') bad('应为是 / 否');
      break;
    case 'enum':
      if (typeof value !== 'string' || !schema.values.includes(value)) bad('不在允许的取值里');
      break;
    case 'nullable':
      if (value !== null) checkShape(schema.of, value, path, errors);
      break;
    case 'union': {
      if (!schema.of.some((s) => {
        const probe: string[] = [];
        checkShape(s, value, '', probe);
        return probe.length === 0;
      })) {
        bad('类型不正确');
      }
      break;
    }
    case 'arr':
      if (!Array.isArray(value)) bad('应为列表');
      else if (value.length > schema.max) bad(`列表过长（最多 ${schema.max}）`);
      else value.forEach((x, i) => checkShape(schema.item, x, `${path}[${i}]`, errors));
      break;
    case 'obj': {
      if (!isObj(value)) {
        bad('应为对象');
        break;
      }
      const opt = schema.opt ?? [];
      for (const [key, field] of Object.entries(schema.fields)) {
        if (!Object.hasOwn(value, key)) {
          if (!opt.includes(key)) bad(`缺少 ${key}`);
          continue;
        }
        checkShape(field, value[key], path ? `${path}.${key}` : key, errors);
      }
      for (const key of Object.keys(value)) if (!Object.hasOwn(schema.fields, key)) bad(`含未知字段 ${key}`);
      break;
    }
    case 'dict': {
      if (!isObj(value)) {
        bad('应为对象');
        break;
      }
      const entries = Object.entries(value);
      if (entries.length > schema.max) bad(`条目过多（最多 ${schema.max}）`);
      for (const [key, v] of entries.slice(0, schema.max)) {
        if (key.length > 80 || (schema.key && !schema.key.test(key))) {
          bad(`键 ${key.slice(0, 20)} 格式不正确`);
          continue;
        }
        checkShape(schema.value, v, `${path}.${key}`, errors);
      }
      break;
    }
  }
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** 深度不超过 40 层；找到第一个危险的键就返回它的路径 */
export function findForbiddenKey(value: unknown, path = '', depth = 0): string | null {
  if (depth > 40) return path || '根节点';
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = findForbiddenKey(value[i], `${path}[${i}]`, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  if (!isObj(value)) return null;
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) return path ? `${path}.${key}` : key;
    const hit = findForbiddenKey(value[key], path ? `${path}.${key}` : key, depth + 1);
    if (hit) return hit;
  }
  return null;
}

export interface PhotoRef {
  sha256: string;
  bytes: number;
}

/** 照片记录里引用的图片（云存档格式）；没有图片时返回空数组 */
export function photoRefsOf(profile: Record<string, unknown>): PhotoRef[] {
  const album = profile.album;
  if (!Array.isArray(album)) return [];
  const refs: PhotoRef[] = [];
  for (const photo of album) {
    if (!isObj(photo) || !isObj(photo.pngRef)) continue;
    refs.push({ sha256: String(photo.pngRef.sha256), bytes: Number(photo.pngRef.bytes) });
  }
  return refs;
}

// ───────────────────── 66 号 §6.1：厨房存档语义校验 ─────────────────────

function isSafeIntInRange(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function validateDishLookSemantics(raw: unknown, path: string, errors: string[]): void {
  if (!isObj(raw)) {
    errors.push(`${path} 应为对象`);
    return;
  }
  if (raw.plate !== 0 && raw.plate !== 1 && raw.plate !== 2) errors.push(`${path}.plate 只能是 0–2`);
  if (raw.pieces !== 4 && raw.pieces !== 6) errors.push(`${path}.pieces 只能是 4 或 6`);
  for (const key of ['mix', 'browning', 'water'] as const) {
    if (raw[key] !== 0 && raw[key] !== 1) errors.push(`${path}.${key} 只能是 0 或 1`);
  }
  const points = raw.points;
  if (!Array.isArray(points) || points.length < 1 || points.length > 6) {
    errors.push(`${path}.points 需要 1–6 个坐标`);
    return;
  }
  points.forEach((point, index) => {
    let x: unknown;
    let y: unknown;
    if (Array.isArray(point)) {
      if (point.length !== 2) {
        errors.push(`${path}.points[${index}] 需要一对坐标`);
        return;
      }
      [x, y] = point;
    } else if (isObj(point)) {
      const extra = Object.keys(point).filter((k) => k !== 'x' && k !== 'y');
      if (extra.length) errors.push(`${path}.points[${index}] 含未知字段 ${extra[0]}`);
      x = point.x;
      y = point.y;
    } else {
      errors.push(`${path}.points[${index}] 坐标不合法`);
      return;
    }
    if (!isSafeIntInRange(x, 0, 100) || !isSafeIntInRange(y, 0, 100)) {
      errors.push(`${path}.points[${index}] 坐标必须是 0–100 的整数`);
    }
  });
}

function validateTrayOriginSemantics(origin: unknown, path: string, errors: string[]): void {
  if (!isObj(origin)) {
    errors.push(`${path} 不合法`);
    return;
  }
  if (origin.kind === 'home_container') {
    for (const key of Object.keys(origin)) {
      if (key !== 'kind' && key !== 'containerId') errors.push(`${path} 含未知字段 ${key}`);
    }
    if (origin.containerId !== 'fridge' && origin.containerId !== 'pantry_cabinet') {
      errors.push(`${path}.containerId 只能是 fridge 或 pantry_cabinet`);
    }
  } else if (origin.kind === 'bag') {
    for (const key of Object.keys(origin)) {
      if (key !== 'kind' && key !== 'bagId') errors.push(`${path} 含未知字段 ${key}`);
    }
    if (typeof origin.bagId !== 'string' || !KITCHEN_ID_RE.test(origin.bagId)) errors.push(`${path}.bagId 不合法`);
  } else if (origin.kind === 'hand') {
    for (const key of Object.keys(origin)) {
      if (key !== 'kind' && key !== 'slot') errors.push(`${path} 含未知字段 ${key}`);
    }
    if (origin.slot !== 'left_hand' && origin.slot !== 'right_hand') {
      errors.push(`${path}.slot 只能是 left_hand 或 right_hand`);
    }
  } else {
    errors.push(`${path} 只能是原 F/P/B/H（冰箱 / 食品柜 / 已装备包 / 手槽）`);
  }
}

/** 校验 inventory 根上的非权威作品偏好（可选；缺省或空对象不影响旧档） */
function validateKitchenWorkPrefs(inventory: Record<string, unknown>, errors: string[]): void {
  if (!Object.hasOwn(inventory, 'kitchenWorkPrefs')) return;
  const raw = inventory.kitchenWorkPrefs;
  if (!isObj(raw)) {
    errors.push('inventory.kitchenWorkPrefs 应为对象');
    return;
  }
  const entries = Object.entries(raw);
  if (entries.length > KITCHEN_WORK_PREFS_MAX) {
    errors.push(`inventory.kitchenWorkPrefs 条目过多（最多 ${KITCHEN_WORK_PREFS_MAX}）`);
  }
  for (const [workId, value] of entries) {
    if (!KITCHEN_ID_RE.test(workId)) {
      errors.push(`inventory.kitchenWorkPrefs 键 ${workId.slice(0, 20)} 格式不正确`);
      continue;
    }
    if (!isObj(value)) {
      errors.push(`inventory.kitchenWorkPrefs.${workId} 应为对象`);
      continue;
    }
    for (const key of Object.keys(value)) {
      if (key !== 'name' && key !== 'hidden') errors.push(`inventory.kitchenWorkPrefs.${workId} 含未知字段 ${key}`);
    }
    if (Object.hasOwn(value, 'name') && typeof value.name !== 'string') {
      errors.push(`inventory.kitchenWorkPrefs.${workId}.name 应为文字`);
    }
    if (Object.hasOwn(value, 'hidden') && typeof value.hidden !== 'boolean') {
      errors.push(`inventory.kitchenWorkPrefs.${workId}.hidden 应为是 / 否`);
    }
  }
}

/** 校验 66 号 §6.1 的 physical.kitchenV1、托盘栈、成品外观与双手托盘一致性 */
function validateKitchenPhysical(inventory: Record<string, unknown>, errors: string[]): void {
  const physical = isObj(inventory.physical) ? inventory.physical : null;
  if (!physical) return;
  const stacks = Array.isArray(physical.stacks) ? physical.stacks.filter(isObj) : [];
  const stackById = new Map<string, Record<string, unknown>>();
  const trayStacks: Record<string, unknown>[] = [];
  const seenLookWorkIds = new Set<string>();

  for (const stack of stacks) {
    if (typeof stack.stackId === 'string' && !stackById.has(stack.stackId)) stackById.set(stack.stackId, stack);
    if (Object.hasOwn(stack, 'dishLook')) {
      const dishLook = stack.dishLook;
      if (!isObj(dishLook)) {
        errors.push(`成品栈 ${String(stack.stackId ?? '').slice(0, 20)} 的 dishLook 不合法`);
      } else {
        if (stack.itemKind !== 'treat') errors.push(`成品栈 ${String(stack.stackId ?? '').slice(0, 20)} 带 dishLook 时必须是 treat`);
        if (stack.quantity !== 1) errors.push(`成品栈 ${String(stack.stackId ?? '').slice(0, 20)} 带 dishLook 时数量必须为 1`);
        if (typeof stack.sku !== 'string' || !HOME_DISH_MAP.has(stack.sku)) {
          errors.push(`成品栈 ${String(stack.stackId ?? '').slice(0, 20)} 的 dishLook 只能用于新家常菜`);
        }
        if (typeof dishLook.workId !== 'string' || !KITCHEN_ID_RE.test(dishLook.workId)) {
          errors.push(`成品栈 ${String(stack.stackId ?? '').slice(0, 20)} 的 dishLook.workId 不合法`);
        } else if (seenLookWorkIds.has(dishLook.workId)) {
          errors.push(`作品 ${dishLook.workId.slice(0, 20)} 出现多个成品栈`);
        } else {
          seenLookWorkIds.add(dishLook.workId);
        }
        validateDishLookSemantics(dishLook.look, `成品栈 ${String(stack.stackId ?? '').slice(0, 20)} 的 dishLook.look`, errors);
      }
    }
    if (isObj(stack.location) && stack.location.kind === 'kitchen_tray') trayStacks.push(stack);
  }

  let kitchen: Record<string, unknown> | null = null;
  if (Object.hasOwn(physical, 'kitchenV1')) {
    if (!isObj(physical.kitchenV1)) errors.push('physical.kitchenV1 不合法');
    else kitchen = physical.kitchenV1;
  }
  const session = kitchen && isObj(kitchen.session) ? kitchen.session : null;
  const sessionId = session && typeof session.id === 'string' ? session.id : null;

  const hands = isObj(physical.hands) ? physical.hands : null;
  const tool = hands && isObj(hands.twoHandTool) ? hands.twoHandTool : null;
  if (tool && tool.kind === 'tray') {
    if (tool.mapId !== 'home') errors.push('厨房托盘双手工具必须位于小屋（mapId=home）');
    if (typeof tool.refId !== 'string' || !KITCHEN_ID_RE.test(tool.refId)) errors.push('厨房托盘双手工具 refId 不合法');
    if (!session) {
      errors.push('厨房托盘双手工具缺少对应会话');
    } else {
      if (session.anchor !== 'hands') errors.push('端着托盘时会话 anchor 必须为 hands');
      if (tool.refId !== sessionId) errors.push('厨房托盘双手工具与会话 id 不一致');
    }
    if (hands && (hands.left_hand !== null || hands.right_hand !== null)) {
      errors.push('端着厨房托盘时不能同时写左右手槽引用');
    }
  }
  if (hands) {
    for (const side of ['left_hand', 'right_hand'] as const) {
      const holding = hands[side];
      if (isObj(holding) && holding.kind === 'stack' && typeof holding.stackId === 'string') {
        const stack = stackById.get(holding.stackId);
        if (stack && isObj(stack.location) && stack.location.kind === 'kitchen_tray') {
          errors.push('托盘栈不能同时记为手槽引用');
        }
      }
    }
  }

  for (const stack of trayStacks) {
    const location = stack.location as Record<string, unknown>;
    if (!session) errors.push(`托盘栈 ${String(stack.stackId ?? '').slice(0, 20)} 没有对应厨房会话`);
    else if (location.sessionId !== sessionId) errors.push(`托盘栈 ${String(stack.stackId ?? '').slice(0, 20)} 不属于当前厨房会话`);
  }

  if (kitchen) {
    const counts = isObj(kitchen.counts) ? kitchen.counts : {};
    for (const [key, value] of Object.entries(counts)) {
      if (!isHomeDishKey(key)) errors.push(`kitchenV1.counts 含非法食谱 key ${key.slice(0, 30)}`);
      else if (!isSafeIntInRange(value, 0, KITCHEN_COUNT_MAX)) errors.push(`kitchenV1.counts.${key} 超出范围`);
    }
    const completed = Array.isArray(physical.completedHomeRecipes) ? physical.completedHomeRecipes : [];
    for (const key of completed) {
      if (typeof key === 'string' && isHomeDishKey(key)) {
        const value = counts[key];
        if (typeof value !== 'number' || value < 1) errors.push(`旧完成记录 ${key} 未计入 kitchenV1.counts（至少 1）`);
      }
    }
    if (Array.isArray(kitchen.works)) {
      if (kitchen.works.length > KITCHEN_WORKS_MAX) errors.push(`kitchenV1.works 超过 ${KITCHEN_WORKS_MAX} 条`);
      const seenWorks = new Set<string>();
      kitchen.works.forEach((work, index) => {
        if (!isObj(work)) {
          errors.push(`kitchenV1.works[${index}] 不合法`);
          return;
        }
        if (typeof work.workId !== 'string' || !KITCHEN_ID_RE.test(work.workId)) {
          errors.push(`kitchenV1.works[${index}].workId 不合法`);
        } else if (seenWorks.has(work.workId)) {
          errors.push(`kitchenV1.works 的 workId ${work.workId.slice(0, 20)} 重复`);
        } else {
          seenWorks.add(work.workId);
        }
        if (typeof work.recipeKey !== 'string' || !isHomeDishKey(work.recipeKey)) {
          errors.push(`kitchenV1.works[${index}].recipeKey 不是合法家常菜`);
        }
        if (!isSafeIntInRange(work.at, 0, 4102444800000)) errors.push(`kitchenV1.works[${index}].at 不合法`);
        validateDishLookSemantics(work.look, `kitchenV1.works[${index}].look`, errors);
      });
    }
    if (Object.hasOwn(kitchen, 'visit') && kitchen.visit !== null && !isObj(kitchen.visit)) {
      errors.push('kitchenV1.visit 不合法');
    }
    if (kitchen.session !== null && !isObj(kitchen.session)) errors.push('kitchenV1.session 不合法');

    if (session) {
      if (session.recipeKey === null) {
        if (session.mode !== 'create') errors.push('只有 create 模式允许 session.recipeKey 为空');
      } else if (typeof session.recipeKey !== 'string' || !isHomeDishKey(session.recipeKey)) {
        errors.push('session.recipeKey 不是合法家常菜');
      }
      const lines = Array.isArray(session.lines) ? session.lines.filter(isObj) : [];
      if (session.lines !== undefined && !Array.isArray(session.lines)) errors.push('session.lines 不合法');
      if (session.phase === 'cooked') {
        if (lines.length > 0) errors.push('成品阶段 session.lines 必须为空');
        const outputId = session.outputId;
        if (typeof outputId !== 'string' || !KITCHEN_ID_RE.test(outputId)) {
          errors.push('成品阶段缺少合法的 outputId');
        } else {
          const output = stackById.get(outputId);
          if (!output) errors.push('成品 outputId 指向不存在的栈');
          else {
            if (output.itemKind !== 'treat') errors.push('成品 outputId 指向的栈必须是 treat');
            if (output.quantity !== 1) errors.push('成品 outputId 指向的栈数量必须为 1');
            if (typeof output.sku !== 'string' || !HOME_DISH_MAP.has(output.sku)) {
              errors.push('成品 outputId 指向的栈必须是合法家常菜');
            }
          }
        }
        for (const stack of trayStacks) {
          if (typeof stack.stackId === 'string' && stack.stackId !== outputId) {
            errors.push(`成品阶段不得残留其他托盘栈 ${stack.stackId.slice(0, 20)}`);
          }
        }
      } else {
        if (lines.length === 0) errors.push('备菜阶段 session.lines 至少需要一格托盘食材');
        if (lines.length > KITCHEN_TRAY_MAX_SLOTS) errors.push(`session.lines 超过 ${KITCHEN_TRAY_MAX_SLOTS} 格`);
        const lineIds = new Set<string>();
        let units = 0;
        lines.forEach((line, index) => {
          const stackId = line.stackId;
          if (typeof stackId !== 'string' || !KITCHEN_ID_RE.test(stackId)) {
            errors.push(`session.lines[${index}].stackId 不合法`);
            return;
          }
          if (lineIds.has(stackId)) {
            errors.push(`session.lines[${index}].stackId 重复`);
            return;
          }
          lineIds.add(stackId);
          const stack = stackById.get(stackId);
          if (!stack) {
            errors.push(`session.lines[${index}] 引用了不存在的托盘栈 ${stackId.slice(0, 20)}`);
            return;
          }
          const location = isObj(stack.location) ? stack.location : null;
          if (!location || location.kind !== 'kitchen_tray' || location.sessionId !== sessionId) {
            errors.push(`session.lines[${index}] 的栈 ${stackId.slice(0, 20)} 不是当前会话的托盘栈`);
            return;
          }
          if (stack.quantity !== 1) errors.push(`托盘栈 ${stackId.slice(0, 20)} 每格只能有一件（quantity=1）`);
          if (stack.itemKind !== 'pantry') errors.push(`托盘栈 ${stackId.slice(0, 20)} 必须是 pantry 原料`);
          validateTrayOriginSemantics(line.origin, `session.lines[${index}].origin`, errors);
          if (typeof line.originalStackId !== 'string' || !KITCHEN_ID_RE.test(line.originalStackId)) {
            errors.push(`session.lines[${index}].originalStackId 不合法`);
          }
          const sku = typeof stack.sku === 'string' ? stack.sku : '';
          units += sizeUnitsOfItem(stack.itemKind as Parameters<typeof sizeUnitsOfItem>[0], sku) * Math.max(1, Math.trunc(Number(stack.quantity) || 1));
        });
        if (units > KITCHEN_TRAY_MAX_UNITS) errors.push(`托盘容量超过 ${KITCHEN_TRAY_MAX_UNITS} 单位`);
        for (const stack of trayStacks) {
          if (typeof stack.stackId === 'string' && !lineIds.has(stack.stackId)) {
            errors.push(`托盘孤栈 ${stack.stackId.slice(0, 20)} 未在 session.lines 中登记`);
          }
        }
      }
    }
  } else if (trayStacks.length > 0) {
    errors.push('没有 kitchenV1 时不允许存在托盘栈');
  }
}

/** 70 号 T7：草稿与 revision 必须合法且版本一致（可空草稿；未写入时允许字段缺省） */
function validateFashionDraftState(inventory: Record<string, unknown>, errors: string[]): void {
  if (!Object.hasOwn(inventory, 'fashionDraft')) return;
  const draft = inventory.fashionDraft;
  if (draft === null) return;
  if (!isFashionDraft(draft)) {
    errors.push('inventory.fashionDraft 不合法');
    return;
  }
  if (!Object.hasOwn(inventory, 'fashionDraftRevision') || inventory.fashionDraftRevision !== draft.revision) {
    errors.push('inventory.fashionDraft.revision 与 fashionDraftRevision 不一致');
  }
}

/** 70 号 T7：材料栈必须使用共享目录里的材料 SKU、归属本角色且只能随身携带/领取台放置，每格最多 10 件 */
function validateMaterialStacks(inventory: Record<string, unknown>, characterId: string, errors: string[]): void {
  const physical = isObj(inventory.physical) ? inventory.physical : null;
  if (!physical) return;
  const stacks = Array.isArray(physical.stacks) ? physical.stacks : [];
  const bags = Array.isArray(physical.bags) ? physical.bags.filter(isObj) : [];
  const hands = isObj(physical.hands) ? physical.hands : null;
  stacks.forEach((stack, index) => {
    if (!isObj(stack)) return;
    const label = `inventory.physical.stacks[${index}]`;
    const sku = typeof stack.sku === 'string' ? stack.sku : '';
    if (stack.itemKind !== 'material') {
      if (isFashionMaterialId(sku)) errors.push(`${label}.sku 是缝纫材料但 itemKind 不是 material`);
      return;
    }
    if (!isFashionMaterialStack({ itemKind: 'material', sku })) {
      errors.push(`${label}.sku 不是共享目录里的缝纫材料`);
      return;
    }
    if (typeof stack.quantity === 'number' && stack.quantity > FASHION_MATERIAL_STACK_MAX) {
      errors.push(`${label}.quantity 超过每格 ${FASHION_MATERIAL_STACK_MAX} 件上限`);
    }
    if (stack.ownerId !== characterId) {
      errors.push(`${label}.ownerId 不属于该角色`);
    }
    const location = stack.location;
    if (!isObj(location)) return;
    if (location.kind === 'bag') {
      const bag = bags.find((entry) => entry.instanceId === location.bagId);
      if (!bag || bag.ownerId !== characterId) {
        errors.push(`${label}.location.bagId 不在该角色的背包里`);
      }
    } else if (location.kind === 'hand') {
      const slot = location.slot;
      const holding = hands && (slot === 'left_hand' || slot === 'right_hand') ? hands[slot] : null;
      if (!isObj(holding) || holding.kind !== 'stack' || holding.stackId !== stack.stackId) {
        errors.push(`${label}.location 与 hands.${String(slot)} 的持有引用不一致`);
      }
    } else if (location.kind !== 'pickup_counter') {
      errors.push(`${label}.location 不能放置缝纫材料`);
    }
  });
}

/** 一个角色内部的归属和内容检查（各集合的 characterId 必须一致、房间 id 必须属于该角色、照片快照不能有脚本） */
export function validateProfileBundle(p: Record<string, unknown>): string[] {
  const errors: string[] = [];
  const profile = p.profile;
  if (!isObj(profile)) return ['角色缺少 profile'];
  const id = String(profile.characterId ?? '');
  for (const key of ['progress', 'inventory', 'pet', 'npcs', 'learning', 'settings', 'garden'] as const) {
    const rec = p[key];
    if (isObj(rec) && rec.characterId !== id) errors.push(`角色 ${id}：各集合的 characterId 不一致`);
  }
  const rooms = Array.isArray(p.rooms) ? p.rooms : [];
  for (const room of rooms) {
    if (!isObj(room) || room.characterId !== id || (room.roomId !== `${id}:home` && room.roomId !== `${id}:bakery`)) {
      errors.push(`角色 ${id}：房间记录 ${String(isObj(room) ? room.roomId : '').slice(0, 30)} 不属于该角色`);
    }
  }
  for (const q of Array.isArray(p.quests) ? p.quests : []) if (isObj(q) && q.characterId !== id) errors.push(`角色 ${id}：任务记录归属不一致`);
  const album = Array.isArray(p.album) ? p.album : [];
  for (const a of album) {
    if (!isObj(a)) continue;
    if (a.characterId !== id) errors.push(`角色 ${id}：照片记录归属不一致`);
    if (typeof a.svg === 'string' && !isSafeSvg(a.svg)) errors.push(`角色 ${id}：照片 ${String(a.photoId).slice(0, 12)} 的快照含有不允许的内容`);
    if (a.pngDataUrl !== undefined && a.pngRef !== undefined) errors.push(`角色 ${id}：照片 ${String(a.photoId).slice(0, 12)} 同时带了内嵌图片和图片引用`);
  }
  if (typeof profile.nickname === 'string' && /[<>]/.test(profile.nickname)) errors.push(`角色 ${id}：昵称里有不允许的内容`);
  if (isObj(p.inventory)) {
    validateKitchenWorkPrefs(p.inventory, errors);
    validateKitchenPhysical(p.inventory, errors);
    validateFashionDraftState(p.inventory, errors);
    validateMaterialStacks(p.inventory, id, errors);
  }
  return errors;
}

export type SaveValidation =
  | { ok: true; profiles: Record<string, unknown>[] }
  | { ok: false; errors: string[]; tooNew: boolean };

/**
 * 66 号 §6.1：空厨房状态。新角色首存由服务端强制初始化成这一份；
 * 旧 completedHomeRecipes 里的合法历史 key 至少记 1 次（不重发首次效果）。
 */
export function createEmptyKitchenState(completedHomeRecipes: readonly unknown[] = []): ReturnType<typeof defaultKitchenState> {
  const kitchen = defaultKitchenState();
  for (const key of completedHomeRecipes) {
    if (typeof key === 'string' && isHomeDishKey(key)) kitchen.counts[key] = Math.max(1, kitchen.counts[key] ?? 0);
  }
  return kitchen;
}

/**
 * 66 号 §6.4：新角色首存时拒绝伪造的厨房资产（counts / works / 成品作品栈 / 托盘 / 熟食）。
 * 旧档（没有 kitchenV1、也没有作品栈）仍按兼容读取；历史 completedHomeRecipes 由服务端初始化 counts 至少 1。
 */
export function validateNewCharacterKitchen(profile: Record<string, unknown>): string[] {
  const errors: string[] = [];
  const inventory = isObj(profile.inventory) ? profile.inventory : null;
  const physical = inventory && isObj(inventory.physical) ? inventory.physical : null;
  if (!physical) return errors;

  const hasKitchenV1 = Object.hasOwn(physical, 'kitchenV1');
  if (hasKitchenV1) {
    const kitchen = physical.kitchenV1;
    if (isObj(kitchen)) {
      if (kitchen.session !== null && kitchen.session !== undefined) errors.push('新角色首存不能带厨房会话');
      if (Array.isArray(kitchen.works) && kitchen.works.length > 0) errors.push('新角色首存不能带厨房作品');
      if (isObj(kitchen.counts)) {
        for (const value of Object.values(kitchen.counts)) {
          if (typeof value === 'number' && value > 0) {
            errors.push('新角色首存不能带厨房完成计数');
            break;
          }
        }
      }
      if (Object.hasOwn(kitchen, 'visit') && kitchen.visit !== null && kitchen.visit !== undefined) {
        errors.push('新角色首存不能带来客访问');
      }
    }
  }

  const stacks = Array.isArray(physical.stacks) ? physical.stacks : [];
  for (const stack of stacks) {
    if (!isObj(stack)) continue;
    if (Object.hasOwn(stack, 'dishLook')) {
      errors.push('新角色首存不能带成品作品栈');
      break;
    }
  }
  for (const stack of stacks) {
    if (isObj(stack) && isObj(stack.location) && stack.location.kind === 'kitchen_tray') {
      errors.push('新角色首存不能带厨房托盘栈');
      break;
    }
  }
  if (hasKitchenV1) {
    for (const stack of stacks) {
      if (isObj(stack) && stack.itemKind === 'treat' && typeof stack.sku === 'string' && HOME_DISH_MAP.has(stack.sku)) {
        errors.push('新角色首存不能带伪造的熟食成品栈');
        break;
      }
    }
  }
  const hands = isObj(physical.hands) ? physical.hands : null;
  if (hands && isObj(hands.twoHandTool) && hands.twoHandTool.kind === 'tray') {
    errors.push('新角色首存不能带厨房托盘双手工具');
  }
  return errors;
}

/**
 * 校验整个存档包：格式、版本、逐字段结构、角色内部归属、角色 id 不重复。
 * tooNew = 存档来自更新的版本（不能悄悄截断，要让用户先更新）。
 */
export function validateSaveBundle(raw: unknown): SaveValidation {
  if (!isObj(raw)) return { ok: false, errors: ['存档内容不是对象'], tooNew: false };
  const forbidden = findForbiddenKey(raw);
  if (forbidden) return { ok: false, errors: [`存档里有不允许的键 ${forbidden}`], tooNew: false };
  const errors: string[] = [];
  checkShape(BUNDLE, raw, '', errors);
  if (raw.format !== SAVE_FORMAT) errors.push('不是《星语小镇》的存档文件');
  if (typeof raw.formatVersion === 'number' && raw.formatVersion > SAVE_FORMAT_VERSION) {
    return { ok: false, errors: [`存档来自更新的版本（v${raw.formatVersion}），当前只支持到 v${SAVE_FORMAT_VERSION}，请先更新游戏`], tooNew: true };
  }
  if (isObj(raw.app) && typeof raw.app.schemaVersion === 'number' && raw.app.schemaVersion > SAVE_SCHEMA_VERSION) {
    return { ok: false, errors: [`存档结构版本（${raw.app.schemaVersion}）比当前支持的（${SAVE_SCHEMA_VERSION}）新，请先更新游戏`], tooNew: true };
  }
  if (errors.length) return { ok: false, errors: [...new Set(errors)].slice(0, 30), tooNew: false };

  const profiles: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const p of raw.profiles as unknown[]) {
    const res = validateProfileBundle(p as Record<string, unknown>);
    errors.push(...res);
    if (!res.length) {
      const id = String((p as { profile: { characterId: string } }).profile.characterId);
      if (seen.has(id)) errors.push(`角色 ${id} 在同一个存档包里出现了两次`);
      else {
        seen.add(id);
        profiles.push(p as Record<string, unknown>);
      }
    }
  }
  if (!profiles.length && !errors.length) errors.push('存档里没有角色');
  if (errors.length) return { ok: false, errors: [...new Set(errors)].slice(0, 30), tooNew: false };
  return { ok: true, profiles };
}

// ───────────────────── SVG 快照 ─────────────────────
const FORBIDDEN_ELEMENTS = /<\s*(script|foreignObject|iframe|object|embed|meta|link|base|audio|video|use|animation)\b/i;
const FORBIDDEN_URL = /(?:javascript|vbscript|data)\s*:/i;
const FORBIDDEN_REF = /\b(?:xlink:)?href\s*=\s*["']\s*(?!#)[^"']*["']/i;
const EVENT_ATTR = /\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;

/** 没有脚本、没有外链、没有事件属性，只保留静态图形的 SVG 才允许进入页面 */
export function isSafeSvg(text: string): boolean {
  if (typeof text !== 'string' || !text.length) return false;
  if (FORBIDDEN_ELEMENTS.test(text) || FORBIDDEN_URL.test(text) || FORBIDDEN_REF.test(text)) return false;
  const withoutEvents = text.replace(EVENT_ATTR, '');
  return withoutEvents === text;
}
