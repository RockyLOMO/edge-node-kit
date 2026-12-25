/**
 * 统一语音目录（src/core/voice-catalog.mjs）的手写类型声明。
 * 这个模块是纯 ESM 的：浏览器运行时和 Node 生成脚本共用同一份；实现拆在 src/core/voice/ 目录里（场景模块没有单独的类型声明，只从这里进出）。
 */

export interface CatalogEntry {
  /**
   * 物理片段 id = 声音包里 mp3 的文件名（不含 .mp3）：/^[a-z0-9_-]+$/，全目录唯一。
   * 已入库片段的 id 不变，也不随登记顺序变；两个不同的内容要同一个 id 时目录直接报错，不会给谁改名。
   */
  id: string;
  /** 展示并朗读的英文（已去掉首尾空白、空白统一成单个空格；不含 {petName} 之类的占位符）。同一句英文在几处只差大小写时，以 voice/legacy-ids.mjs 登记的写法为准 */
  text: string;
  /** 实际送去合成的文本；和 text 不同时才有（默认朗读的就是 text）。生成账本里的文本指纹按它算 */
  speak?: string;
  /** 来源类别：word / item / furniture / phrase / recipe / ingredient / pet / pet-action / npc / number / fragment / ui / feedback / tutorial / scene-title / tab / room / pet-play / town / npc-line / quest / english-room / find / puzzle / clock / plates / sharing / bouquet / garden / kitchen / bakery-order / cashier / math-result / salon-wish / shop */
  category: string;
  /** 1 = 第一批（单词、宠物、找物、动态题干、固定界面 / 反馈 / 教程、核心场景台词）；2 = 其余 */
  tier: 1 | 2;
  /**
   * sentence = 一段完整的音频；fragment = 用来拼动态句子的片段。
   * 第二批（tier 2）的片段有两种：多件心愿的句框和「冠词 + 物品名」（fr-wish-*，结尾标点跟着最后一件物品走），
   * 以及甜品屋点单的「N serving(s) of」和句框（fr-servings-* / fr-with / fr-order-please / fr-and / fr-can-i-have）。
   * 片段的文本不能只有标点：生成脚本要求每段至少 0.25 秒。
   */
  kind: 'sentence' | 'fragment';
}

/** 逻辑语音：某个场景的某个功能要说的一句话。一条语音播放一个或几个物理片段；几条语音可以共用同一个片段 */
export interface Speech {
  /** 场景-功能-语义-参数，例如 home-wall-clock-answer-01-10；全目录唯一 */
  speechId: string;
  /** home / town / salon / bakery / garden / english / shop / album / quest / common（各处通用的词、数字、界面文案） */
  scene: string;
  /** 场景里的功能，例如 wall-clock、tea-clock、order、wish */
  feature: string;
  /** 这句话的英文（别名语音取它指向的那一条） */
  text: string;
  /** 实际合成的文本；和 text 不同时才有 */
  speak?: string;
  category: string;
  tier: 1 | 2;
  kind: 'sentence' | 'fragment';
  /** 要播的物理片段 id（按顺序）：整句和拼句片段只有一个 */
  clips: string[];
  /** 别名：这条语音就是另一条（值是那条的 speechId），两边播同一组片段 */
  aliasOf?: string;
}

/** 按场景 + 功能取出的范围 */
export interface VoiceScope {
  scene: string;
  feature: string;
  /** 这一处（或这几处）功能用到的逻辑语音 id，已排序 */
  speechIds: string[];
  /** 它们播放的物理片段 id，去重、排序：被几处共用的片段只算一次 */
  clips: string[];
}

/** 去首尾空白、空白统一成单个空格、转小写（查表和算哈希都用它） */
export function normalizeText(text: string): string;

/** 片段 id：normalizeText 后把 /[^a-z0-9_-]+/g 换成 -，再去掉结尾的 - */
export function clipId(text: string): string;

/** 朗读文本的哈希：FNV-1a 32 位，8 位小写十六进制，对 normalizeText(text) 计算。素材清单的 hash 字段用它 */
export function textHash(text: string): string;

/**
 * 目录里的全部物理片段，按 id 排序。
 * raw = public/content 的 7 个 JSON 解析后的对象（{ items, skills, recipes, npcs, economy, scenes, quests }）。
 * 两个不同的内容撞同一个 id、同一段英文被安了两个不同的 id、或者同一句英文有两种只差大小写的写法时抛 Error。
 */
export function catalogEntries(raw: unknown): CatalogEntry[];

export interface VoiceCatalog {
  entries: CatalogEntry[];
  byId: Map<string, CatalogEntry>;
  /**
   * 这段展示文本要播哪些片段（按顺序）；没有计划时返回 null，调用方退回系统 TTS。
   * 整句优先；否则按锚定在整段规范化文本上的规则拼片段：
   * 加减法题干、奖励金额、多件心愿（两件 / 三件）、甜品屋点单（1–3 份、每份 1–9 份、可加顶料）。
   * 片段规则只引用目录里真实存在的 id；有一个对不上就整句放弃，不会播一半。
   */
  plan(text: string): string[] | null;
  /** 全部逻辑语音，按 speechId 排序 */
  speeches: Speech[];
  speechById: Map<string, Speech>;
  /** 按逻辑语音 id 取一条语音；没有就返回 undefined */
  speech(speechId: string): Speech | undefined;
  /** 这条逻辑语音要播的物理片段（按顺序）；没有这条语音就返回 null */
  planById(speechId: string): string[] | null;
  /**
   * 按场景 + 功能取范围：这一处功能用到的逻辑语音，和它们播放的物理片段（去重）。
   * 只给 scene 就是这个场景的全部功能；都不给就是整份目录。指定了不存在的场景 / 功能，或者只给 feature 不给 scene 时抛 RangeError。
   */
  scope(filter?: { scene?: string; feature?: string }): VoiceScope;
  /** 有哪些场景、每个场景下有哪些功能，按场景名排序 */
  scenes: Array<{ scene: string; features: string[] }>;
}

export function createCatalog(raw: unknown): VoiceCatalog;
