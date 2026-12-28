/**
 * 领域类型定义。
 * 规则核心（src/core）只依赖这里的内容类型与存档类型，不接触存储或 DOM。
 */

import {
  QUEST_SCENE_IDS, QUEST_FLOWER_IDS, CASHIER_MATH_TEMPLATES, PLAY_QUEST_MODE_SCENES,
} from '../../../shared/education/questRules';
import type { BreakVariant, CashBag, Denom, DenomId, Wallet, WalletTierId } from './economy/currency';
import type {
  BagLocation,
  CheckoutPackingAllocation,
  ContainerEndpoint,
  EquipmentSlot,
  HandSlot,
  PhysicalInventoryState,
} from './inventory/inventory';
import type { EconomyProjectionDto } from '../../../shared/protocol';
import {
  CLOTHING_SLOTS,
  type ClothingCoverage,
  type ClothingSlot,
  type GarmentKind,
  type GrantPolicy,
  type ShoeCut,
  type SockHeight,
} from '../../../shared/actor/clothing';
import type { AdaptiveLevel, DifficultyDimension, MasteryState } from './education/difficulty';
import type { RoomZoneState, SceneItemInstance } from './interaction/object';

// ───────────────────── 场景 ─────────────────────
/**
 * 场景 id。43 号 H21：星光英语屋原来只是路由里的特例（main.ts / shell.ts 另行放行），
 * 现在进入统一的场景类型，保留旧 id `english`（地址 #/english 不变），不另造路由。
 */
export type SceneId = (typeof QUEST_SCENE_IDS)[number];
export const SCENE_IDS: readonly SceneId[] = QUEST_SCENE_IDS;
export type RoomId = 'home' | 'bakery';

/** 人物 / 宠物四向朝向 */
export type FacingDir = 'down' | 'up' | 'left' | 'right';

/** 难度星级：1 轻松单 / 2 进阶单 / 3 派对大单。星级越高，要听和算的越多，星星币也越多 */
export type Tier = 1 | 2 | 3;
export const TIERS: readonly Tier[] = [1, 2, 3];

// ───────────────────── 角色外观 ─────────────────────
/** 造型槽位（16 槽）：统一引用 shared/actor/clothing.ts 的 CLOTHING_SLOTS */
export const SLOTS = CLOTHING_SLOTS;
export type Slot = ClothingSlot;
export type Outfit = Record<Slot, string>;

export type BodyType = 'girl' | 'boy';

export interface Appearance {
  skin: string;
  eyes: string;
  /** 只取自居民内容，角色存档的 normalizeAppearance 不含此字段。 */
  readonly styling?: import('./actor/residentStyle').ResidentStyle;
  /** 角色身形与风格：旧档默认 'girl'，新增 'boy' 支持男生与男老板模型 */
  bodyType?: BodyType;
}
export interface Look {
  appearance: Appearance;
  outfit: Outfit;
}
export type Expression = 'smile' | 'happy' | 'wink' | 'surprised' | 'sleepy';
export type Pose = 'stand' | 'wave' | 'twirl' | 'jump' | 'sit';
export type Species = 'human' | 'rabbit' | 'bear' | 'kitty' | 'fox' | 'sheep';
export type PetKind = 'cat' | 'rabbit' | 'dog' | 'duck';
export type PetActionId = 'feed' | 'pet' | 'play' | 'brush' | 'wash' | 'sleep';

// ───────────────────── 静态内容 ─────────────────────
export type ItemCategory = 'hair' | 'dress' | 'top' | 'bottom' | 'outerwear' | 'makeup' | 'accessory' | 'shoes' | 'gloves' | 'pet';
/** 合法发型样式（渲染器按这个 id 出图）。55 号新增 24 款：男孩推荐 12、女孩推荐 12，男女都可选 */
export const HAIR_STYLES = [
  'long', 'twin', 'bob', 'buns', 'curly', 'pony', 'side_pony', 'braids', 'half_up', 'short_curls', 'princess_waves', 'cat_ears', 'boy_short', 'boy_curly', 'boy_cap',
  // 55 号 §5.12：男孩推荐 12
  'crop', 'side_part', 'fluffy', 'tight_curls', 'bowl', 'spiky', 'textured', 'middle_part', 'sport_fade', 'wavy_mid', 'mini_braid', 'asym_short',
  // 55 号 §5.12：女孩推荐 12
  'straight_bangs', 'low_twin', 'high_side_pony', 'ribbon_braids', 'crown_braid', 'single_bun', 'flower_buns', 'loose_waves', 'bubble_pony', 'angled_bob', 'double_bow_braid', 'galaxy_flow',
] as const;
export interface ItemDef {
  /** Owner-scoped dressmaking parameters. Never added to the static SKU list. */
  fashionDesign?: import('../../../shared/actor/fashionDesign').FashionDesign;
  fashionPet?: PetKind;
  id: string;
  slot: Slot | 'petAcc';
  en: string;
  zh: string;
  price: number;
  color?: string;
  accent?: string;
  shade?: string;
  hairStyle?: (typeof HAIR_STYLES)[number];
  trim?: 'none' | 'starry' | 'ruffle' | 'lace' | 'polka' | 'bows' | 'hearts';
  /** 渐变：裙子是 aurora；发色是 55 号的 4 款双色渐变（sunset / ocean / berry / aurora_hair），从 color 渐变到 accent */
  gradient?: string;
  glass?: boolean;
  /** 57 号 R3：物品定义绑定的几何引用（按定义挂名词 / 动作、锚点和碰撞形状），缺省时按 id 推断 */
  geometryRef?: string;
  variant?: string;
  /** 55 号：配色的英文名（Star T-shirt 的 _p02 是 Starry）；同一基础款的所有配色共用一句英文名和同一段语音 */
  paletteEn?: string;
  /** 55 号：配色的中文名（星空） */
  paletteZh?: string;
  /** 47 号 §4.2 / 55 号：鞋的渲染层级——low 露出袜口，mid/high 按袜长露出，boot 完全盖住，open（凉鞋 / 水晶鞋）透出袜色或裸足 */
  footwearCut?: ShoeCut;
  /** 47 号 §4.2 / 55 号：袜长——no_show/ankle/crew/knee/over_knee/tights */
  sockHeight?: SockHeight;
  /** 55 号：服饰品类细分 */
  garmentKind?: GarmentKind;
  /** 55 号：基础几何款式 ID（用于衣柜/商店按款聚合与配色切换） */
  geometryId?: string;
  /** 55 号：服饰遮挡范围与长袖外套隐藏内层袖标记 */
  coverage?: ClothingCoverage;
  /** 55 号：推荐身形 */
  recommendedFor?: BodyType[];
  /** 55 号：色板 ID（如 P01–P12） */
  paletteId?: string;
  /** 55 号：花纹/图案 ID */
  patternId?: string;
  /** 55 号：角色创建初始可选标记 */
  starterAvailable?: boolean;
  /** 55 号：穿搭风格标签 */
  outfitTags?: string[];
  /** 55 号：发放策略 */
  grantPolicy?: GrantPolicy;
  /** 55 号：长裤与长靴层序（束脚/直筒/打底裤为 true 塞进靴筒内，阔腿裤为 false 盖在靴筒外） */
  tuckInBoot?: boolean;
  /** 「不戴 / 卸掉」这类空槽位物品 */
  none?: boolean;
  /** 关联的英语词 id（skills.json words[].id） */
  words: string[];
  /** 时装秀主题标签 */
  tags: string[];
  assetId: string;
}
export interface FurnitureDef {
  id: string;
  name: string;
  en: string;
  zh: string;
  w: number;
  h: number;
  artW: number;
  artH: number;
  price: number;
  rooms: RoomId[];
  wall?: boolean;
  layer?: 'rug';
  rotatable?: boolean;
  /** 能做的互动，第一个是点一下家具时的动作；键名只能是 FURNITURE_INTERACTIONS 里的 */
  interactive: string[];
  canHoldPet?: boolean;
  words: string[];
  assetId: string;
}
/** 家具互动的全部键名：睡觉、开灯、打开、坐下、摆茶点、去时尚馆、听音乐、烤一烤；P1 新增：鲜花开放（bloom）、搓泡泡（bubbles）；43 号 H09 新增：宠物饮水（drink） */
export const FURNITURE_INTERACTIONS = ['sleep', 'light', 'open', 'sit', 'tea', 'mirror', 'music', 'bake', 'bloom', 'bubbles', 'drink'] as const;
export interface RoomTheme {
  id: string;
  name: string;
  price: number;
  /** 建号时可以免费选的主题（只能从这几套里选；后面新加的主题都要在精品店买） */
  starter?: boolean;
  wall: string;
  wallPattern: string;
  floor: string;
  floorLine: string;
  curtain: string;
  accent: string;
  assetId: string;
}
export interface ItemsContent {
  version: string;
  /** en：品类的英文名（43 号 H18：和中文 label 同在内容里维护一份，界面不再各自硬编码第二套词表） */
  categories: { id: ItemCategory; label: string; en?: string; slots: string[] }[];
  items: ItemDef[];
  furniture: FurnitureDef[];
  roomThemes: RoomTheme[];
}

export interface WordDef {
  id: string;
  en: string;
  zh: string;
  theme: string;
  gradeHint: string;
}
export interface PatternDef {
  id: string;
  en: string;
  zh: string;
  slots: number;
  kinds?: string[];
}
export interface SkillsContent {
  version: string;
  verified: boolean;
  note: string;
  words: WordDef[];
  patterns: PatternDef[];
}

export interface IngredientDef {
  id: string;
  en: string;
  zh: string;
  color: string;
  icon: string;
}
export interface RecipeDef {
  id: string;
  name: string;
  en: string;
  price: number;
  vessel: 'plate' | 'cup' | 'glass';
  process: string[];
  toppings: string[];
  known: boolean;
  ingredients: { id: string; count: number }[];
  assetId: string;
}
export interface RecipesContent {
  version: string;
  ingredients: IngredientDef[];
  toppings: string[];
  recipes: RecipeDef[];
}

export type NpcUniform =
  | 'mayor'
  | 'supermarket'
  | 'supermarket_staff'
  | 'food_staff'
  | 'bakery'
  | 'hair_salon'
  | 'boutique'
  | 'security_guard'
  | 'bank_teller_f'
  | 'bank_teller_m'
  /** 48 号：公交售票员 / 公交司机——只在岗时覆盖在人物身上，不是玩家拥有的衣服 */
  | 'bus_clerk'
  | 'bus_driver';

export type HumanBodyProfileId =
  | 'adult_man'
  | 'adult_woman'
  | 'young_man'
  | 'young_woman'
  | 'young_boy'
  | 'young_girl';

export interface NpcDef {
  id: string;
  name: string;
  en: string;
  species: Species;
  role?: string;
  uniform?: NpcUniform;
  likes: string[];
  home: string;
  look: Look;
  hello: string[];
  bye: string[];
  lines: string[];
  /** 43 号 H17：hello / lines / bye 的中文对照（下标一一对应；缺的那一句只显示英文） */
  helloZh?: string[];
  byeZh?: string[];
  linesZh?: string[];
  /** Intro, habit and after are selected from the resident's current story facts. */
  story?: {
    en: string; zh: string;
    activities?: import('./scene/actor/npcSchedules').NpcActivityId[];
    at?: string[];
    requiresBeatId?: string;
  }[];
  memories?: import('../../../shared/education/questCatalog').ResidentMemory[];
  /** 43 号 H17：一句偏好（英文 + 中文） */
  preference?: { en: string; zh: string };
  /** 41 号：六种人体体型（成年 / 年轻 / 儿童），未填写按标准身形 */
  bodyProfile?: HumanBodyProfileId;
  /** 41 号：职业 / 身份（联系人、居民手册、日程投影共用这一份） */
  titleEn?: string;
  titleZh?: string;
  /** 41 号：是否进入随机心愿的 NPC 池；日程型居民默认 false（它们按时刻出现在固定地点） */
  questPool?: boolean;
}
export interface NpcsContent {
  version: string;
  npcs: NpcDef[];
}

export interface EconomyContent {
  version: string;
  note: string;
  startCoins: number;
  maxProfiles: number;
  maxActiveWishes: number;
  maxPresets: number;
  maxPhotos: number;
  restDefaultMinutes: number;
  discovery: { coins: number; stars: number };
  petFirstAction: { coins: number; stars: number };
  shopHelp: { coins: [number, number]; stars: number };
  /** 三档难度星级的奖励：散客订单按接单时选的档位发；心愿模板的 reward 和它所在档位一致（单测核对） */
  tierRewards: Record<'1' | '2' | '3', RewardRange>;
  /** 三星单里没看中文提示、没听错就答对的「听音辨词」额外奖励 */
  listenBonus: RewardRange;
  /** 星光英语屋：一组题全部独立完成（没听错、没看提示）时的奖励 */
  englishRound: { word: RewardRange; sentence: RewardRange };
  /** 魔法花园的花束订单 */
  gardenBouquet: { tier1: RewardRange; tier2: RewardRange };
}

/** 一段星星币区间（按事件 id 确定，同一事件金额固定）和星星数 */
export interface RewardRange {
  coins: [number, number];
  stars: number;
}

export interface SceneDef {
  id: SceneId;
  name: string;
  icon: string;
  unlock: string;
  unlockHint?: string;
}
export interface ComingSoonDef {
  id: string;
  name: string;
  icon: string;
  unlock: string;
  hint: string;
}
export interface PhotoBackground {
  id: string;
  name: string;
  assetId: string;
}
export interface FashionTheme {
  id: string;
  name: string;
  icon: string;
  tags: string[];
  hint: string;
  need: number;
}
export type StickerUnlock =
  | { type: 'story'; id: string }
  | { type: 'metric'; id: string; count: number }
  | { type: 'recipes'; count: number }
  | { type: 'learning'; subject: 'english' | 'math'; count: number }
  | { type: 'friends'; count: number }
  | { type: 'friend'; npc: string; count: number }
  | { type: 'petFavorite' }
  | { type: 'wishes'; count: number }
  | { type: 'discoveries'; count?: number; all?: boolean }
  /** 43 号 H20：按指定生活路线真实到达过（路线上的每个场景都真的走进去过；只能步行经过门户，顺序由地图保证） */
  | { type: 'route'; scenes: string[] };
export interface StickerDef {
  id: string;
  name: string;
  art: { src: 'icon' | 'food' | 'item' | 'npc' | 'pet' | 'furn'; id?: string; kind?: PetKind };
  unlock: StickerUnlock;
}
export interface DiscoveryDef {
  id: string;
  scene: string;
  x: number;
  y: number;
  hint: string;
}
export type MilestoneCondition =
  | { type: 'always' }
  | { type: 'story'; id: string }
  | { type: 'wishes'; count: number }
  | { type: 'recipes'; count: number };
export interface MilestoneDef {
  id: string;
  name: string;
  desc: string;
  condition: MilestoneCondition;
  goals: { label: string }[];
}
export interface PetDef {
  /** Accessories resolved from the current character's pieces for this species only. */
  fashionAccessories?: ReadonlyMap<string, ItemDef>;
  id: PetKind;
  name: string;
  en: string;
  defaultName: string;
  favorite: PetActionId;
  actions: PetActionId[];
  color: string;
  stroke: string;
  sound: string;
}
export interface PetActionDef {
  id: PetActionId;
  label: string;
  en: string;
}
export interface ScenesContent {
  version: string;
  scenes: SceneDef[];
  comingSoon: ComingSoonDef[];
  photoBackgrounds: PhotoBackground[];
  fashionThemes: FashionTheme[];
  stickers: StickerDef[];
  discoveries: DiscoveryDef[];
  milestones: MilestoneDef[];
  pets: PetDef[];
  petActions: PetActionDef[];
}

// ───────────────────── 任务 ─────────────────────
export const PLAY_QUEST_SCENES = PLAY_QUEST_MODE_SCENES;
export type PlayQuestMode = keyof typeof PLAY_QUEST_SCENES;
/** 运行时允许执行的白名单步骤类型；不从 JSON 执行任意脚本 */
export type StepDef = { stepId?: string; mapId?: SceneId; beatId?: string } & (
  | { type: 'talk'; npc: string }
  | { type: 'visit'; scene: string }
  | { type: 'place'; furniture?: string; room?: string }
  | { type: 'dress'; subject?: string; items?: string[]; anyChange?: boolean }
  | { type: 'catwalk'; theme: string }
  | { type: 'cook'; recipe?: string; toppings?: string[]; any?: boolean; distinct?: boolean }
  | { type: 'pay'; templates?: string[]; optional?: boolean }
  | { type: 'serve'; scene: string }
  | { type: 'buy'; kind: 'item' | 'furniture' | 'theme'; maxPrice?: number }
  | { type: 'photo'; background?: string }
  | { type: 'pet'; actions?: string[] }
  | { type: 'petPlace'; furniture: string; relation: string }
  | { type: 'find'; discovery: string }
  | { type: 'interact'; key: string }
  /** 在魔法花园采摘某种花（跨场景故事用） */
  | { type: 'harvest'; flower: FlowerId }
  /** 43 号 H17：在这家店真实完成一次打工（收银台打工结算成功后发出 work 事件） */
  | { type: 'work'; shop?: string }
  | { type: 'activity'; mode: PlayQuestMode; tier: Tier; flower?: FlowerId });

export type QuestKind = 'story' | 'wish' | 'challenge';
export interface Reward {
  coins?: [number, number];
  stars?: number;
  sticker?: string;
  items?: string[];
  unlock?: string[];
}
export interface ParamPick {
  pool: 'npc' | 'item' | 'recipe' | 'topping' | 'furniture' | 'list' | 'petAction' | 'background';
  slot?: string;
  /** 43 号 H12：只在这几个槽位里挑（一件衣物 = 一个槽位） */
  slots?: string[];
  /** 43 号 H12：只挑带颜色词的物品（「颜色 + 衣物」指令） */
  withColor?: boolean;
  /** 43 号 H12：这些参数（$名字）已经挑走的槽位不再重复，保证两件东西能同时穿在身上 */
  distinctSlots?: string[];
  /** 43 号 H12：excludeWorn 比的是谁身上的造型——'self' 主角自己（主角的换装心愿），默认是任务里的居民 */
  wornBy?: 'self' | 'npc';
  category?: string;
  owned?: boolean;
  excludeWorn?: boolean;
  known?: boolean;
  priceMax?: number;
  priceMin?: number;
  paid?: boolean;
  placed?: boolean;
  flag?: string;
  rooms?: string[];
  values?: string[];
  distinct?: string[];
}
export interface QuestTemplate {
  chainId?: string;
  id: string;
  kind: QuestKind;
  scene: SceneId;
  npc?: string;
  npcPool?: string[];
  title: string;
  summary?: string;
  prereq?: { allStories?: string[]; anyStories?: string[] };
  autoStart?: boolean;
  skippable?: boolean;
  repeat: 'once' | 'refill';
  /** 难度星级；不写按 1 算 */
  tier?: Tier;
  params?: { name: string; pick: ParamPick }[];
  steps: StepDef[];
  stepTexts?: string[];
  choiceOf?: { label: string; template: string }[];
  reward: Reward;
  learning?: { subject: 'english' | 'math'; from?: 'targets' | 'preposition' };
}
export interface QuestsContent {
  version: string;
  note: string;
  templates: QuestTemplate[];
}

export interface RawContent {
  items: ItemsContent;
  skills: SkillsContent;
  recipes: RecipesContent;
  npcs: NpcsContent;
  economy: EconomyContent;
  scenes: ScenesContent;
  quests: QuestsContent;
}

// ───────────────────── 数学与英语题目 ─────────────────────
export type MathTemplateId = 'add20' | 'change' | 'mul' | 'share' | 'count' | 'add100' | 'shape' | 'measure' | 'compare' | 'sub' | 'pattern' | 'time';
export const CASHIER_MATH_TEMPLATE_IDS: readonly MathTemplateId[] = CASHIER_MATH_TEMPLATES;
export const MATH_TEMPLATE_IDS: readonly MathTemplateId[] = [...CASHIER_MATH_TEMPLATE_IDS, 'compare', 'sub', 'pattern', 'time'];
export type MathTopic = 'add' | 'sub' | 'mul' | 'div' | 'count' | 'shape' | 'measure' | 'compare' | 'pattern' | 'time';
/**
 * 作答方式。43 号 H21 新增三种教具：
 * plates（两盘点心：比一比 / 分走几份看还剩多少）、flowers（照着规律补花）、clocks（从几张钟面里选出正确的一张）
 */
export type MathInput = 'money' | 'keypad' | 'objects' | 'shapes' | 'ruler' | 'plates' | 'flowers' | 'clocks';
/** 图形题里的四种图形（苏教版一年级下「认识图形」） */
export type ShapeKind = 'rectangle' | 'square' | 'triangle' | 'circle';
export const SHAPE_KINDS: readonly ShapeKind[] = ['rectangle', 'square', 'triangle', 'circle'];
export type MathHint =
  | { kind: 'make10'; a: number; b: number; need: number; rem: number }
  | { kind: 'change'; paid: number; total: number; change: number }
  | { kind: 'mul'; qty: number; unit: number }
  | { kind: 'share'; total: number; groups: number; each: number }
  | { kind: 'count'; have: number; need: number; add: number }
  | { kind: 'add100'; a: number; b: number }
  /** 图形分类：shapes 是打乱后的排列，ask 是要数的图形（一种，或两种求和），counts 是每种图形的数量 */
  | { kind: 'shape'; shapes: ShapeKind[]; ask: ShapeKind[]; counts: Record<ShapeKind, number> }
  /** 厘米测量：物体从直尺的 start 刻度到 end 刻度 */
  | { kind: 'measure'; start: number; end: number; length: number }
  | { kind: 'compare' | 'sub'; counts: [number, number] }
  | { kind: 'pattern'; flowers: FlowerId[]; cue: number }
  | { kind: 'time'; hour: number; minute: number };
export interface MathTask {
  templateId: MathTemplateId;
  level: number;
  topic: MathTopic;
  label: string;
  question: string;
  speech: string;
  answer: number;
  answerLabel: string;
  input: MathInput[];
  hint: MathHint;
  /** 答案后面的单位；不写时按知识点是「元」还是「颗」 */
  unit?: string;
}
export type Outcome = 'independent' | 'hinted' | 'skipped';

export interface EnglishPart {
  text: string;
  key: boolean;
}
export interface EnglishTarget {
  slot: string;
  itemId: string;
  en: string;
  zh: string;
}
export interface EnglishWish {
  patternId: string;
  sentence: string;
  parts: EnglishPart[];
  zh: string;
  targets: EnglishTarget[];
  skillIds: string[];
}

// ───────────────────── 存档记录 ─────────────────────

export interface ProfileRecord {
  characterId: string;
  nickname: string;
  appearance: Appearance;
  outfit: Outfit;
  themeId: string;
  createdAt: number;
  updatedAt: number;
  lastScene: string;
  tutorialDone: boolean;
  revision: number;
}
export interface ProgressRecord {
  characterId: string;
  unlocks: string[];
  storyFlags: Record<string, boolean>;
  milestones: string[];
  claimedEventIds: string[];
  stickers: string[];
  discovered: string[];
  visited: Record<string, number>;
  wishCursor: number;
  metrics: Record<string, number>;
  compat: { unknownItemIds: string[]; legacy?: string };
  /** 全镇统一自适应动态难度（四维度独立追踪，旧档自动补默认 Lv.1） */
  mastery?: MasteryState;
  /** 43 号 H11：正在进行的那一张散客订单（同一时间最多一张）；没有时为空 */
  activeOrder?: ActiveOrder | null;
  /** 43 号 H11：最近做过的散客订单签名（最新的在最后，最多 5 条），生成新单时避开最近 3 条 */
  recentOrderSignatures?: string[];
}
export interface WardrobePreset {
  id: string;
  name: string;
  outfit: Outfit;
}
export interface CustomRecipe {
  id: string;
  name: string;
  recipe: string;
  toppings: string[];
  createdAt: number;
}
export interface BankDepositMirror {
  depositId: string;
  receiptId: string;
  principal: number;
  openedAt: number;
  lastAccruedAt: number;
  status: 'active' | 'redeemed';
}

export interface BankMirrorRecord {
  deposits: BankDepositMirror[];
  fractionalInterestCents: number;
  lastSyncedAt?: number;
}

export interface InventoryRecord {
  fashionDraft?: import('../../../shared/save/fashionDraft').FashionDraft | null;
  fashionDraftRevision?: number;
  /** 只读的居民穿搭回执，不属于玩家衣柜。 */
  fashionNpcProofs?: import('../../../shared/service/fashionWork').FashionNpcProof[];
  fashionPieces?: import('../../../shared/actor/fashionDesign').FashionPiece[];
  characterId: string;
  coins: number;
  stars: number;
  /** 兼容旧版 6 键钱包镜像，始终保持 sumWallet(wallet) === coins */
  wallet?: Wallet;
  /** V2 随身钱包（区分 coin_5 与 bill_5 材质，按张/枚限容） */
  cashWallet?: CashBag;
  /** 家中存钱罐现金（不计入随身可花余额） */
  piggyBank?: CashBag;
  /** 当前装备的钱包档位（starter / medium / large） */
  walletTier?: WalletTierId;
  /** 已拥有的钱包档位 */
  ownedWallets?: WalletTierId[];
  /** 随身钱包携带的有效银行储蓄存单 ID */
  walletReceipts?: string[];
  /** 收纳在家中存钱罐的银行储蓄存单 ID（在家时不能直接去银行赎回） */
  piggyReceipts?: string[];
  /** 银行账本服务端权威镜像（只读派生，不计入可花现金） */
  bankMirror?: BankMirrorRecord;
  /** 旧档一次性 V2 钱包迁移完成标记 */
  walletMigratedV2?: boolean;
  /** 家庭冰箱食材库存（从实体库存家庭容器只读派生，严禁远程消费） */
  pantry?: Record<string, number>;
  /** 带回家的甜品与做好的家常菜（从实体库存只读派生） */
  treats?: Record<string, number>;
  /** Doc 38 M0b：权威实体随身背包、双手与家庭容器库存唯一真相 */
  physical?: PhysicalInventoryState;
  ownedItems: string[];
  ownedThemes: string[];
  /** 最近穿过的衣物 ID（最新的在前，最多 12 件）：只决定小屋衣柜先挂哪几件，不影响所有权 */
  recentOutfitItems?: string[];
  /** 每个实例只出现一次；未摆放在房间里的实例视为「收纳中」 */
  furniture: { instanceId: string; furnitureId: string }[];
  recipes: string[];
  presets: WardrobePreset[];
  customRecipes: CustomRecipe[];
  /**
   * 66 号 §6.1：玩家对在册家常菜作品（physical.kitchenV1.works）的名称 / 隐藏偏好。
   * 可选字段；只允许关联当前在册作品，作品被替换后过期清理。
   */
  kitchenWorkPrefs?: Record<string, KitchenWorkPreference>;
}

/** 66 号作品偏好：名称默认双语菜名，自定义名 1–12 字符；hidden 仅隐藏回看卡片 */
export interface KitchenWorkPreference {
  name?: string;
  hidden?: boolean;
}
export interface PlacedFurniture {
  instanceId: string;
  furnitureId: string;
  x: number;
  y: number;
  /** 0/1/2/3：地毯可四向旋转；其它家具 0=正向 2=镜像 */
  rotation: number;
  z: number;
  state: Record<string, string | boolean>;
  placedAt: number;
}
export type PetSpot =
  | { kind: 'floor'; x: number; y: number }
  | { kind: 'furniture'; instanceId: string; relation: 'on' | 'under' };
export type RoomTime = 'morning' | 'day' | 'evening' | 'night';
export type RoomWeather = 'sunny' | 'rainy' | 'snowy';

export interface RoomRecord {
  roomId: string;
  characterId: string;
  themeId: string;
  furniture: PlacedFurniture[];
  ambience: { time: RoomTime; weather: RoomWeather };
  petSpot: PetSpot;
  layouts: { id: string; name: string; themeId: string; furniture: PlacedFurniture[] }[];
  /** 客厅窗帘开关状态（旧档默认 true 打开） */
  curtainsOpen?: boolean;
  /** 5 区域各自选用的墙面/地面主题（未设置时继承房间默认或区域风格） */
  zoneThemes?: Record<string, string>;
  /** 5 区域各自独立的窗帘与局部灯具状态（不相互覆盖） */
  zoneStates?: Record<string, RoomZoneState>;
  /** 场景内可拿取/放置/收纳的小物品实例列表 */
  sceneItems?: SceneItemInstance[];
  /**
   * 43 号 H08：照片展示墙三个相框各自挂的照片（实例 id → [左, 中, 右]）。
   * 只引用相册里已有的游戏照片 id；照片被删除或淘汰时引用自动清空。
   */
  photoWall?: Record<string, [string | null, string | null, string | null]>;
}
export interface PetRecord {
  characterId: string;
  kind: PetKind;
  name: string;
  color?: string;
  accessory: string;
  affinity: number;
  mood: number;
  firstActions: string[];
  unlockedActions: string[];
  favoriteFound: boolean;
  sleeping: boolean;
}
/** 52 号 §7 / R02：美容院结算后落盘的实名居民外观覆盖（发型/发色/瞳色/发饰持久，妆容当日 24:00 过期） */
export interface NpcBeautyOverride {
  hairStyle?: string;
  hairColor?: string;
  eyes?: string;
  crown?: string;
  lips?: string;
  blush?: string;
  eyeshadow?: string;
  updatedAt: number;
  makeupExpiresAt?: number;
  sourceTaskId?: string;
}

export interface NpcRecord {
  characterId: string;
  outfits: Record<string, Outfit>;
  beautyOverrides?: Record<string, NpcBeautyOverride>;
  friendship: Record<string, number>;
  flags: Record<string, boolean>;
}
export type QuestStatus = 'active' | 'completed' | 'claimed' | 'skipped';
export interface StepState {
  done: string[];
  flag: boolean;
}
export interface QuestRecord {
  questId: string;
  characterId: string;
  templateId: string;
  kind: QuestKind;
  title: string;
  scene: string;
  npc: string;
  params: Record<string, string>;
  seed: number;
  stepIndex: number;
  stepId?: string;
  stepState: StepState;
  cooked: string[];
  status: QuestStatus;
  createdAt: number;
}
export interface StickerPlacement {
  id: string;
  x: number;
  y: number;
  size: number;
}
export interface AlbumRecord {
  photoId: string;
  characterId: string;
  sceneId: string;
  createdAt: number;
  background: string;
  expression: Expression;
  pose: Pose;
  look: Look;
  subjectName: string;
  stickers: StickerPlacement[];
  /** 渲染所需的完整快照（导出图片失败时仍可显示） */
  svg: string;
  png?: Blob;
  pngRef?: { sha256: string; bytes: number };
}
export interface SkillStat {
  independent: number;
  hinted: number;
  skipped: number;
}
export interface LearningRecord {
  characterId: string;
  skills: Record<string, SkillStat>;
  levels: Record<string, number>;
  streaks: Record<string, number>;
  recent: { at: number; skillId: string; outcome: Outcome; label: string }[];
  /** 43 号 H16：结构化学习证据（实际完成的题目与尝试情况），最多 300 条，超出后按 skillId 折叠最旧的 */
  evidence?: ActivityEvidence[];
}

// ───────────────────── 43 号：散客订单快照 / 学习证据 ─────────────────────
/** 散客订单里的一份甜品 */
export interface WalkInOrderItem {
  recipe: string;
  qty: number;
  toppings: string[];
}
export type WalkInPhase = 'cook' | 'choose' | 'math';
/** 正在进行的那一张散客订单：先生成、落盘，再展示；刷新后恢复成同一单、同一题、同样的份数 */
export interface ActiveOrder {
  /** 这一单的稳定 id：接单后不变，也是完成时的 commandId（同一单只发一次奖励） */
  orderId: string;
  source: 'walkin';
  npcId: string;
  items: WalkInOrderItem[];
  mathTemplate: MathTemplateId;
  /** 生成这一单用的随机种子（hashSeed 之后的数值） */
  seed: number;
  tier: Tier;
  /** 结账题目的难度档 0–2 */
  level: number;
  phase: WalkInPhase;
  /** 已经做好的甜品份数（刷新后从这一份接着做） */
  completedSteps: number;
  /** 完成这一单时提交用的稳定命令 id（和 orderId 相同） */
  commandId: string;
  createdAt: number;
}

export type EvidenceActivityId =
  | 'sorting'
  | 'sharing'
  | 'pairs'
  | 'puzzle'
  | 'treasure'
  | 'bouquet'
  | 'route'
  | 'find'
  | 'clock'
  | 'plates'
  | 'outfit'
  | 'english';
export const EVIDENCE_ACTIVITY_IDS: readonly EvidenceActivityId[] = [
  'sorting', 'sharing', 'pairs', 'puzzle', 'treasure', 'bouquet', 'route', 'find', 'clock', 'plates', 'outfit', 'english',
];

/** 一条结构化学习证据：这一局练了什么、题目是哪些、第一次就做对没有、用没用提示 */
export interface ActivityEvidence {
  /** 这一局的实例 id：同一局重复提交不累计 */
  instanceId: string;
  at: number;
  /** 'summary'：被折叠进来的最旧记录（按 skillId 聚合成的计数） */
  activityId: EvidenceActivityId | 'summary';
  skillId: string;
  /** 这一局练到的题目 / 目标 id（单词、物品、数学模板） */
  questionIds: string[];
  firstAttempt: boolean;
  correctCount: number;
  assisted: boolean;
  /** activityId 为 'summary' 时的累计计数 */
  summary?: { count: number; correct: number; firstAttempt: number };
}

/** 活动结束时提交给规则核心的原始证据；firstAttempt / assisted 由规则核心按 misses / hints 推导，不听界面自报 */
export interface ActivityEvidenceInput {
  instanceId: string;
  activityId: EvidenceActivityId;
  /** 难度档 0–2（星级 - 1） */
  level: number;
  skillId: string;
  questionIds: string[];
  /** 这一局的最终答案序列 / 实际完成的动作；规则核心按它重新核对 */
  answers: (string | number)[];
  /** 这一局点错了几次 */
  misses: number;
  /** 这一局用了几次提示（看文字、再看一眼等） */
  hints: number;
  /** 这一局是通过心愿步骤完成的（指标已经由 completeActivity 记过，不再重复 bump） */
  questBound?: boolean;
}
export interface SettingsRecord {
  characterId: string;
  sound: boolean;
  bgm: boolean;
  sfxVolume?: number;
  bgmVolume?: number;
  voiceVolume?: number;
  motion: boolean;
  voice: boolean;
  restMinutes: number;
  curriculum: 'g1' | 'g2' | 'both';
  subjectRatio: 'even' | 'math' | 'english';
  parentPin: string;
  /** 单个英语单词和物品名用哪套声音朗读：素材清单里的声音包 id，或 'system'（设备自带语音） */
  voiceEn: string;
  /** 声音包里没有这一段、或播放失败时，是否自动改用设备自带的语音（旧存档没有这一项，按 true 处理） */
  voiceFallback: boolean;
  languageMode: 'en-zh' | 'en' | 'zh-en';
  actionVoice: boolean;
  /** 是否在拖拽查看其他房间后自动拉回主角镜头（默认 false 关闭） */
  autoFollowCamera?: boolean;
  migrateLegacyAsked?: boolean;
}

// ───────────────────── 魔法花园 ─────────────────────
export const FLOWER_IDS = QUEST_FLOWER_IDS;
export type FlowerId = (typeof FLOWER_IDS)[number];
/** 花圃里一块地的阶段：0 空地 / 1 刚播种 / 2 发芽 / 3 开花，可以采摘 */
export type PlantStage = 0 | 1 | 2 | 3;
export interface GardenPlot {
  id: number;
  flower: FlowerId | null;
  stage: PlantStage;
}
/** 花园里每个角色一份的记录：花圃、花篮里已有的花、包好的花束数 */
export interface GardenRecord {
  characterId: string;
  plots: GardenPlot[];
  flowers: Record<FlowerId, number>;
  bouquets: number;
}

/** 当前角色与活动地图的可玩视图 */
export interface SaveData {
  profile: ProfileRecord;
  progress: ProgressRecord;
  inventory: InventoryRecord;
  rooms: RoomRecord[];
  pet: PetRecord;
  npcs: NpcRecord;
  quests: QuestRecord[];
  album: AlbumRecord[];
  learning: LearningRecord;
  settings: SettingsRecord;
  /** 仅加载花园时提供 */
  garden?: GardenRecord;
}

// ───────────────────── 事件与动作 ─────────────────────
/** 场景提交的游戏事件，由规则核心推进任务、累计指标 */
export type GameEvent =
  | { type: 'talk'; npc: string }
  | { type: 'visit'; scene: string }
  | { type: 'place'; room: string; furniture: string }
  | { type: 'dress'; subject: string; slot: string; itemId: string }
  | { type: 'catwalk'; theme: string }
  | { type: 'cook'; recipe: string; toppings: string[] }
  | { type: 'pay'; templateId: MathTemplateId; outcome: Outcome }
  | { type: 'serve'; scene: string; recipe?: string }
  | { type: 'buy'; kind: string; id: string; price: number }
  | { type: 'photo'; background: string }
  | { type: 'pet'; action: string }
  | { type: 'petPlace'; furniture: string; relation: string }
  | { type: 'find'; discovery: string }
  | { type: 'interact'; key: string }
  | { type: 'harvest'; flower: FlowerId }
  /** 43 号 H17：在 shop 这家店完成了一次打工（orderId = 这一单的稳定订单号，同一单只算一次） */
  | { type: 'work'; shop: string; orderId?: string }
  | { type: 'activity'; mode: PlayQuestMode };

export type Action =
  | { type: 'claimWelcomeFurniture' }
  | { type: 'completeActivity'; questId: string; stepIndex: number; mode: PlayQuestMode; values: (string | number)[] }
  | { type: 'event'; event: GameEvent }
  | { type: 'visit'; scene: string }
  | { type: 'setOutfit'; subject: string; outfit: Outfit }
  | { type: 'setAppearance'; appearance: Appearance }
  | {
      type: 'applyBeautyService';
      patch: {
        hairStyle?: string;
        hairColor?: string;
        eyes?: string;
        lips?: string;
        blush?: string;
        eyeshadow?: string;
        crown?: string;
      };
    }
  | { type: 'applyNpcBeauty'; npcId: string; override: NpcBeautyOverride }
  | { type: 'startQuest'; templateId: string; seed?: string; doneSteps?: number }
  | { type: 'skipQuest'; questId: string }
  | { type: 'skipQuestStep'; questId: string }
  | { type: 'rotateWishes' }
  | { type: 'buy'; kind: 'item' | 'furniture' | 'theme'; id: string }
  | { type: 'place'; room: RoomId; instanceId: string; x: number; y: number; rotation: number; z: number }
  | { type: 'storeFurniture'; room: RoomId; instanceId: string }
  | { type: 'setFurnitureState'; room: RoomId; instanceId: string; state: Record<string, string | boolean> }
  | { type: 'setRoomTheme'; room: RoomId; themeId: string }
  | { type: 'setAmbience'; room: RoomId; time?: RoomTime; weather?: RoomWeather }
  | { type: 'saveLayout'; room: RoomId; name: string; layoutId?: string }
  | { type: 'recommendHome' }
  | { type: 'undoRecommendedHome'; previous: PlacedFurniture[] }
  | { type: 'applyLayout'; room: RoomId; layoutId: string }
  | { type: 'deleteLayout'; room: RoomId; layoutId: string }
  | { type: 'setPetSpot'; spot: PetSpot }
  | { type: 'petAction'; action: PetActionId; practice?: 'independent' | 'hinted' }
  | { type: 'petAccessory'; itemId: string }
  | { type: 'renamePet'; name: string }
  | { type: 'savePreset'; name: string; outfit: Outfit; presetId?: string }
  | { type: 'saveFashionDraft'; draft: import('../../../shared/save/fashionDraft').FashionDraft | null; expectedRevision: number }
  | { type: 'deletePreset'; presetId: string }
  | { type: 'savePhoto'; photo: Omit<AlbumRecord, 'photoId' | 'characterId'> & { photoId?: string } }
  | { type: 'deletePhoto'; photoId: string }
  /** 43 号 H08：把相册里的一张照片挂到照片展示墙的某个相框（null = 取下） */
  | { type: 'setPhotoFrame'; room: RoomId; instanceId: string; frame: number; photoId: string | null }
  | { type: 'saveCustomRecipe'; recipe: Omit<CustomRecipe, 'id' | 'createdAt'> }
  | { type: 'deleteCustomRecipe'; id: string }
  | { type: 'learning'; skillIds: string[]; outcome: Outcome; label?: string }
  /** 43 号 H16：提交一局活动的结构化学习证据（规则核心重新核对答案，同一局重复提交不累计） */
  | { type: 'activityEvidence'; evidence: ActivityEvidenceInput }
  /** 43 号 H12：这一条心愿里看过中文提示；之后完成时按「提示后完成」记录，不算独立完成 */
  | { type: 'questHint'; questId: string }
  /** 43 号 H11：散客订单接单——先生成快照并落盘，再展示给玩家 */
  | { type: 'startWalkInOrder'; order: ActiveOrder }
  /** 43 号 H11：散客订单做好一份 / 进入下一阶段时更新快照（刷新后从这一份接着做） */
  | { type: 'advanceWalkInOrder'; orderId: string; completedSteps: number; phase: WalkInPhase }
  /** 43 号 H11：完成这一张散客订单（原子：核对快照、奖励只发一次、清 active、记签名） */
  | { type: 'serveWalkInOrder'; orderId: string; items: { recipe: string; toppings: string[] }[]; math?: { templateId: MathTemplateId; outcome: Outcome } }
  /** 43 号 H11：放弃这一张散客订单（清 active、记签名，不发奖励） */
  | { type: 'cancelWalkInOrder'; orderId: string }
  /** tier：散客订单接单时选的难度星级（不写按 1），决定这单的奖励 */
  | { type: 'orderServed'; orderId: string; source: 'walkin' | 'quest'; recipe: string; toppings: string[]; math?: { templateId: MathTemplateId; outcome: Outcome }; tier?: Tier }
  /** 时尚馆里不在心愿板上的临时客人：按难度星级发一次奖励；三星单独立听对时另有额外奖励 */
  | { type: 'localOrder'; orderId: string; tier: Tier; outcome: Outcome; skillIds: string[] }
  /** 心愿里的三星单：没看中文提示、没听错就完成时的「听音辨词」额外奖励（同一单只发一次） */
  | { type: 'orderBonus'; key: string; outcome: Outcome }
  /** 星光英语屋做完一组题：整组都独立完成才发奖励；第几组记在指标里，同一组只发一次 */
  | { type: 'englishSet'; topic: string; mode: 'word' | 'sentence'; independent: boolean }
  | { type: 'shopHelp'; round: number; answer: number; outcome: 'independent' | 'hinted' }
  // 魔法花园：播种 → 浇水 / 晒太阳 → 采摘 → 包花束
  | { type: 'gardenPlant'; plot: number; flower: FlowerId }
  | { type: 'gardenCare'; plot: number }
  | { type: 'gardenHarvest'; plot: number }
  | { type: 'gardenBouquet'; orderId: string; tier: 1 | 2; used: Partial<Record<FlowerId, number>>; outcome: Outcome; skillIds?: string[] }
  | { type: 'setSettings'; patch: Partial<SettingsRecord> }
  | { type: 'setNickname'; nickname: string }
  | { type: 'finishTutorial' }
  /** 存钱罐换零钱 / 合并整钱（总额严格守恒） */
  | { type: 'exchangeWallet'; op: 'break'; denom: Denom; variant?: BreakVariant }
  | { type: 'exchangeWallet'; op: 'merge'; ruleId?: string }
  | { type: 'exchangeWallet'; op: 'consolidate' }
  /** 全镇统一自主收银台：顾客模式原子结算（扣钱包+找零+发商品/食材/甜品+记录自适应难度） */
  | {
      type: 'checkoutPurchase';
      orderId: string;
      total: number;
      paid: Partial<Wallet>;
      /** V2 材质精确付款（区分 coin_5 与 bill_5；提供时优先于 legacy paid） */
      paidCash?: Partial<Record<DenomId, number>>;
      goods: Array<{ kind: 'item' | 'furniture' | 'theme' | 'pantry' | 'treat' | 'service' | 'bag' | 'material'; id: string; qty?: number }>;
      /** Doc 38 V5：结账装包分配方案（便携品进随身包/领取台，绝不自动入冰箱） */
      packing?: { buyShoppingBags?: number; allocations: CheckoutPackingAllocation[] };
      scene?: string;
      attempt?: { independent: boolean; hintsUsed: number; usedFinalFallback?: boolean; elapsedSec: number };
    }
  /** 全镇统一自主收银台：打工收银/理货/造型/烘焙发薪（按自适应等级发工资入钱包） */
  | {
      type: 'checkoutWork';
      orderId: string;
      shop: 'supermarket' | 'hair_salon' | 'boutique' | 'bakery' | 'shop';
      dimension: DifficultyDimension;
      attempt: { independent: boolean; hintsUsed: number; usedFinalFallback?: boolean; skipped?: boolean; elapsedSec: number };
      mathTemplateId?: MathTemplateId;
      skillIds?: string[];
      label?: string;
    }
  /** 独立玩法记录自适应难度（小游戏角、听音采购等） */
  | {
      type: 'recordDifficulty';
      dimension: DifficultyDimension;
      attempt: { independent: boolean; hintsUsed: number; usedFinalFallback?: boolean; skipped?: boolean; elapsedSec: number };
    }
  /** 家长中心：调整某维度最高等级上限或重置为 Lv.1 */
  | { type: 'setMasteryControl'; op: 'maxLevel'; dimension: DifficultyDimension; maxLevel: AdaptiveLevel }
  | { type: 'setMasteryControl'; op: 'reset'; dimension?: DifficultyDimension }
  /** 客厅窗帘开关持久化 */
  | { type: 'setCurtains'; room: RoomId; open: boolean }
  /** 家庭厨房做菜：原子消耗冰箱食材并产出成品 */
  | { type: 'cookHomeDish'; dishId: string; ingredients: Array<{ id: string; count: number }> }
  /** 吃掉或喂宠物一份成品食物（家庭厨房 / 甜品店打包） */
  | { type: 'consumeTreat'; treatId: string; feedPet?: boolean }
  /** 标记已接听克莱尔镇长首次来电 */
  | { type: 'markStarPhoneWelcomed' }
  /** 星光手机领取克莱尔镇长每日零花钱（+15 币，按日幂等） */
  | { type: 'claimDailyPocketMoney'; dayKey: string }
  /** 设置某分区（卫生间/卧室/客厅/玄关/厨房）的墙面地面装饰主题 */
  | { type: 'setZoneTheme'; room: RoomId; zone: string; themeId: string }
  /** 设置某分区的独立环境状态（窗帘开关/开合度、局部灯具） */
  | { type: 'setZoneState'; room: RoomId; zone: string; patch: RoomZoneState }
  /** 原子提交场景小物品列表（放置、入箱、出箱、持物）；hands 一起给 = 连权威手槽引用一起写（57 号 §6.1） */
  | { type: 'setSceneItems'; room: RoomId; items: SceneItemInstance[]; opId?: string; hands?: PhysicalInventoryState['hands'] }
  /** 更新单件场景小物品的状态（如八音盒播放、故事书翻页） */
  | { type: 'updateSceneItemState'; room: RoomId; instanceId: string; state: Record<string, boolean | number | string> }
  /** 应用服务端权威经济投影快照（由 EconomyGateway 事务确认后提交） */
  | { type: 'applyEconomyProjection'; projection: EconomyProjectionDto }
  /** 家中存钱罐存入/取出（按真实面额守恒转移，绝不换币） */
  | { type: 'piggyDeposit'; cash: Partial<Record<DenomId, number>> }
  | { type: 'piggyWithdraw'; cash: Partial<Record<DenomId, number>> }
  | { type: 'piggyTransferReceipt'; receiptId: string; direction: 'to_piggy' | 'to_wallet' }
  /** 星光银行等额兑换（本地规则与服务端共享同一套校验） */
  | { type: 'bankExchange'; give: Partial<Record<DenomId, number>>; receive: Partial<Record<DenomId, number>> }
  /** 装备已拥有的钱包档位 */
  | { type: 'equipWallet'; tier: WalletTierId }
  /** 服务端校验通过的新手引导短信已读凭据（推进 story_new_home 等步骤） */
  | { type: 'messageRead'; messageId: string; guideStepKey: string }
  /** Doc 38 M0b / Doc 40：背上/手持物理收纳包（支持位置门禁） */
  | { type: 'equipBag'; bagId: string; slot?: EquipmentSlot; allowedSourceLocations?: readonly BagLocation['kind'][] }
  /** Doc 38 M0b / Doc 40：放下/收纳物理收纳包（保留包内物品） */
  | { type: 'moveBag'; bagId: string; location: Exclude<BagLocation, { kind: 'equipped' }> }
  /** Doc 40：拿起可握持手持物（魔杖/花束/玩偶/泡泡棒/扇子/灯笼/风车）到指定手槽 */
  | { type:'umbrella'; action:import('./inventory/inventory').UmbrellaAction; slot:HandSlot }
  | { type: 'equipHandheld'; itemId: string; slot: HandSlot }
  /** Doc 40：放下指定手槽中的手持物 */
  | { type: 'unequipHandheld'; slot: HandSlot; itemId?: string }
  /** Doc 40：左右手原子换手（手提包内容守恒 / 手持物同步转移） */
  | { type: 'swapHandItem'; fromSlot: HandSlot }
  /** Doc 38 M0b：双容器原子转移（单件 / 指定数量 / 批量 / Store All / Take All） */
  | {
      type: 'transferInventory';
      source: ContainerEndpoint;
      target: ContainerEndpoint;
      expectedRevision?: number;
      items: Array<{ stackId: string; quantity: number }>;
    }
  /** Doc 38 M0b：消费位于当前可达真实位置的即食食品或成品菜 */
  | { type: 'consumePhysicalItem'; stackId: string; currentMapId: string; feedPet?: boolean }
  /** Doc 38 V5：记录食谱 App 中选中想做的菜（驱动轻量购物清单） */
  | { type: 'setSelectedRecipeKey'; recipeKey: string | null }
  /** 66 号 §3.4：给在册作品命名 / 隐藏（仅 kitchenV1.works 里的 workId；空名称恢复默认） */
  | { type: 'kitchenWorkPreference'; workId: string; name?: string; hidden?: boolean }
  /** Doc 38 V5：记录已完成或跳过的儿童首次操作引导 */
  | { type: 'markFirstUseGuideDone'; guideId: string };

export type JournalEntry =
  | { kind: 'reward'; coins: number; stars: number; label: string; questId?: string }
  | { kind: 'sticker'; id: string }
  | { kind: 'milestone'; id: string }
  | { kind: 'unlock'; id: string }
  | { kind: 'learned'; recipeId: string }
  | { kind: 'purchase'; id: string; price: number }
  | { kind: 'petFavorite' }
  | { kind: 'levelUp'; dimension: DifficultyDimension; level: AdaptiveLevel }
  | { kind: 'questDone'; templateId: string; title: string; choiceOf?: { label: string; template: string }[] };

export interface RuleContext {
  /** 本页临时试算不发奖、不对外派发事件。 */
  preview?: boolean;
  settledChanges?: boolean;
  now: number;
  journal: JournalEntry[];
}

export class RuleError extends Error {
  constructor(public readonly code: string, message?: string) {
    super(message ?? code);
    this.name = 'RuleError';
  }
}
