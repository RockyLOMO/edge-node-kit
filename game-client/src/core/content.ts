import { validResidentStyle } from './actor/residentStyle';
import { scheduleOf } from './scene/actor/npcSchedules';
import { buildQuestCatalog, buildResidentMemoryIndex } from '../../../shared/education/questCatalog';
/**
 * 静态内容加载与校验。
 * 内容来自 public/content/*.json 与 public/assets/manifest.json，启动时一次性读取；
 * 这里做结构校验与引用一致性检查，引用不通过时直接报错而不是带病运行。
 */
import type {
  EconomyContent,
  FurnitureDef,
  ItemCategory,
  ItemDef,
  NpcDef,
  QuestTemplate,
  RawContent,
  RecipeDef,
  RewardRange,
  RoomTheme,
  ScenesContent,
  Slot,
  StickerDef,
} from './types';
import spokenPhrases from './voice/spoken-phrases.mjs';
import { createCatalog, type Speech } from './voice/voice-catalog.mjs';
import { PUBLIC_BUILD } from './platform/release';
import { PieceProjection } from './interaction/fashionPieces';
import { FLOWER_IDS, FURNITURE_INTERACTIONS, HAIR_STYLES, CASHIER_MATH_TEMPLATE_IDS, PLAY_QUEST_SCENES, SLOTS, SCENE_IDS, TIERS } from './types';

export interface ManifestEntry {
  assetId: string;
  type: 'svg-inline' | 'image' | 'audio';
  path: string | null;
  renderer?: string;
  key?: string;
  width?: number;
  height?: number;
  anchor?: string;
  license: string;
  source: string;
  version: string;
  /** pending：计划中的素材（如待录制的语音），运行时走 fallback */
  status: 'ready' | 'pending';
  fallback?: string;
  /** 以下几项只有语音片段（type = 'audio'）有：哪套声音、语音目录里的分类和批次、字节数、朗读文本的哈希、生成参数签名 */
  voice?: string;
  category?: string;
  tier?: number;
  kind?: string;
  bytes?: number;
  hash?: string;
  gen?: string;
}
export interface AssetManifest {
  version: string;
  assets: ManifestEntry[];
  /** 英语朗读的声音包（见 scripts/voices.mjs） */
  voices?: ManifestVoice[];
}
/** 设置里「单个英语单词用哪个声音读」选了不用声音包、改用设备自带语音时的值 */
export const SYSTEM_VOICE = 'system';
export interface ManifestVoice {
  /** 声音包 id；设置里保存的就是它。对应清单里的 voice.<id>.<片段> 条目 */
  id: string;
  label: string;
  lang: string;
  /** 新角色的默认声音 */
  default: boolean;
  /** 家长中心里「试听」用的片段（文件名） */
  sample: string;
  /** ready：试听片段的音频已经入库 */
  status: 'ready' | 'pending';
  /** main 长期主声音 / optional 可选的第二套 / legacy 旧声音（不再补新片段）。旧清单没有这一项 */
  role?: 'main' | 'optional' | 'legacy';
  /** 公开构建是否包含这套声音；false 时公开构建的菜单和预加载都不带它。旧清单没有这一项，按 true 处理 */
  public?: boolean;
  /** 默认生成参数签名。单独调过语速、音高的词条使用自己的签名 */
  gen?: string;
  license: string;
  source: string;
}
/** 声音包里的文件名：空格、撇号等换成 -（"ice cream" → ice-cream），和 scripts/spoken-list.mjs 保持一致（单测会核对） */
export const voiceKeyOf = (id: string): string => id.replace(/[^a-z0-9_-]+/gi, '-');

export class ContentError extends Error {
  constructor(public readonly errors: string[]) {
    super(`内容校验失败：\n- ${errors.slice(0, 12).join('\n- ')}${errors.length > 12 ? `\n- …共 ${errors.length} 处` : ''}`);
    this.name = 'ContentError';
  }
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}
function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}
function strs(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

/** 引用一致性检查；返回错误列表（空数组表示通过） */
export function validateContent(raw: RawContent): string[] {
  const errors: string[] = [];
  const fail = (msg: string) => errors.push(msg);
  const dupe = (label: string, ids: string[]) => {
    const seen = new Set<string>();
    for (const id of ids) {
      if (!id) fail(`${label} 存在空 id`);
      else if (seen.has(id)) fail(`${label} id 重复：${id}`);
      seen.add(id);
    }
  };

  const items = arr(raw?.items?.items) as ItemDef[];
  const furniture = arr(raw?.items?.furniture) as FurnitureDef[];
  const themes = arr(raw?.items?.roomThemes) as RoomTheme[];
  const words = new Set(arr(raw?.skills?.words).map((w) => str(isObj(w) ? w.id : null)));
  const ingredients = new Set(arr(raw?.recipes?.ingredients).map((i) => str(isObj(i) ? i.id : null)));
  const recipes = arr(raw?.recipes?.recipes) as RecipeDef[];
  const toppings = new Set(arr(raw?.recipes?.toppings).map((t) => str(t)));
  const npcs = arr(raw?.npcs?.npcs) as NpcDef[];
  const scenes = raw?.scenes as ScenesContent | undefined;
  const templates = arr(raw?.quests?.templates) as QuestTemplate[];
  const itemIds = new Set(items.map((i) => i.id));
  const furnitureIds = new Set(furniture.map((f) => f.id));
  const recipeIds = new Set(recipes.map((r) => r.id));
  const npcIds = new Set(npcs.map((n) => n.id));
  const sceneUnlock = new Set((scenes?.scenes ?? []).filter((s) => s.unlock !== 'always').map((s) => s.unlock));
  const stickerIds = new Set((scenes?.stickers ?? []).map((s) => s.id));
  const discoveryIds = new Set((scenes?.discoveries ?? []).map((d) => d.id));
  const themeIds = new Set((scenes?.fashionThemes ?? []).map((t) => t.id));
  const bgIds = new Set((scenes?.photoBackgrounds ?? []).map((b) => b.id));
  const petActions = new Set<string>((scenes?.petActions ?? []).map((a) => a.id));
  const templateIds = new Set(templates.map((t) => t.id));
  const storyIds = new Set(templates.filter((t) => t.kind === 'story').map((t) => t.id));

  dupe('物品', [...itemIds]);
  dupe('家具', [...furnitureIds]);
  dupe('房间主题', themes.map((t) => t.id));
  dupe('英语单词', [...words]);
  dupe('配料', [...ingredients]);
  dupe('食谱', [...recipeIds]);
  dupe('NPC', [...npcIds]);
  dupe('场景', (scenes?.scenes ?? []).map((s) => s.id));
  dupe('贴纸', [...stickerIds]);
  dupe('发现', [...discoveryIds]);
  dupe('时装秀主题', [...themeIds]);
  dupe('拍照背景', [...bgIds]);
  dupe('任务模板', [...templateIds]);
  dupe('里程碑', (scenes?.milestones ?? []).map((m) => m.id));

  for (const s of scenes?.scenes ?? []) if (!SCENE_IDS.includes(s.id as never)) fail(`未知场景 id：${s.id}`);

  for (const it of items) {
    if (it.slot !== 'petAcc' && !SLOTS.includes(it.slot as Slot)) fail(`物品 ${it.id} 槽位无效：${it.slot}`);
    if (typeof it.price !== 'number' || it.price < 0) fail(`物品 ${it.id} 价格无效`);
    if (it.slot === 'hairStyle' && !HAIR_STYLES.some((style) => style === it.hairStyle)) fail(`发型 ${it.id} 的图层无效`);
    if (!it.assetId) fail(`物品 ${it.id} 缺少 assetId`);
    for (const w of strs(it.words)) if (!words.has(w)) fail(`物品 ${it.id} 引用了不存在的单词 ${w}`);
  }
  for (const f of furniture) {
    if (!(f.w > 0) || !(f.h > 0)) fail(`家具 ${f.id} 尺寸无效`);
    if (typeof f.price !== 'number' || f.price < 0) fail(`家具 ${f.id} 价格无效`);
    if (!f.assetId) fail(`家具 ${f.id} 缺少 assetId`);
    for (const w of strs(f.words)) if (!words.has(w)) fail(`家具 ${f.id} 引用了不存在的单词 ${w}`);
    for (const r of arr(f.rooms)) if (r !== 'home' && r !== 'bakery') fail(`家具 ${f.id} 房间无效：${r}`);
    // 互动的键名必须是代码里认识的：写错的家具点下去不会有任何反应
    for (const key of arr(f.interactive)) if (!FURNITURE_INTERACTIONS.includes(key as never)) fail(`家具 ${f.id} 的互动无效：${key}`);
  }
  if (!themes.some((t) => t.starter)) fail('至少要有一套建号时可以免费选的小屋主题（starter）');
  for (const r of recipes) {
    if (!r.assetId) fail(`食谱 ${r.id} 缺少 assetId`);
    if (!(r.price > 0)) fail(`食谱 ${r.id} 价格无效`);
    if (!['plate', 'cup', 'glass'].includes(r.vessel)) fail(`食谱 ${r.id} 的容器无效`);
    if (!Array.isArray(r.process) || r.process.length > 2 || r.process.some((step) => step !== 'stir' && step !== 'bake') ||
      (r.process.length === 2 && (r.process[0] !== 'stir' || r.process[1] !== 'bake'))) fail(`食谱 ${r.id} 的工序无效`);
    const usedIngredients = new Set<string>();
    for (const ing of arr(r.ingredients)) {
      if (!isObj(ing) || !ingredients.has(str(ing.id))) {
        fail(`食谱 ${r.id} 引用了不存在的配料 ${isObj(ing) ? str(ing.id) : '?'}`);
        continue;
      }
      const id = str(ing.id);
      if (typeof ing.count !== 'number' || !Number.isSafeInteger(ing.count) || ing.count < 1 || usedIngredients.has(id)) fail(`食谱 ${r.id} 的配料 ${id} 份量无效或重复`);
      usedIngredients.add(id);
    }
    for (const t of strs(r.toppings)) if (!toppings.has(t)) fail(`食谱 ${r.id} 引用了不存在的顶料 ${t}`);
  }
  for (const n of npcs) {
    const styling = n.look?.appearance?.styling;
    if (styling !== undefined && !validResidentStyle(styling)) fail(`NPC ${n.id} 的定妆细节无效`);
    const outfit = n.look?.outfit;
    if (!isObj(outfit)) {
      fail(`NPC ${n.id} 缺少造型`);
      continue;
    }
    for (const slot of SLOTS) {
      // 47 / 55 号新增的可选槽位：旧 NPC 造型没写时按「不穿」处理
      const isOptionalSlot = slot === 'socks' || slot === 'gloves' || slot === 'top' || slot === 'bottom' || slot === 'outerwear';
      const wanted = str(outfit[slot]) || (isOptionalSlot ? `${slot}_none` : '');
      if (isOptionalSlot && wanted === `${slot}_none` && !items.some((i) => i.id === wanted)) continue;
      const item = items.find((i) => i.id === wanted);
      if (!item) fail(`NPC ${n.id} 的 ${slot} 引用了不存在的物品 ${wanted}`);
      else if (item.slot !== slot) fail(`NPC ${n.id} 的 ${slot} 引用了槽位不符的物品 ${item.id}`);
      else if (!item.none && item.price > 0) fail(`NPC ${n.id} 的 ${slot} 只能使用免费物品（${item.id} 需要购买）`);
    }
  }
  if (!npcs.some((n) => n.role === 'guide')) fail('缺少向导 NPC（role = guide）');
  // 43 号 H17：中文对照要和英文一一对应；自我介绍、偏好都得中英文齐全
  for (const n of npcs) {
    const pairs: Array<[keyof NpcDef, readonly string[] | undefined, readonly string[] | undefined]> = [
      ['helloZh', n.hello, n.helloZh],
      ['byeZh', n.bye, n.byeZh],
      ['linesZh', n.lines, n.linesZh],
    ];
    for (const [key, en, zh] of pairs) {
      if (zh === undefined) continue;
      if (en === undefined || zh.length !== en.length || zh.some((line) => !line.trim())) fail(`NPC ${n.id} 的 ${key} 要和英文一一对应`);
    }
    for (const entry of n.story ?? []) {
      if (!isObj(entry) || !str(entry.en).trim() || !str(entry.zh).trim()) fail(`NPC ${n.id} 的自我介绍缺少英文或中文`);
    }
    const schedule = scheduleOf(n.id);
    if (schedule) {
      const habit = n.story?.[1];
      const stops = schedule.entries.flatMap(entry => entry.stops).concat(schedule.idleCircuit?.stops ?? []);
      if (n.story?.length !== 3 || !Array.isArray(habit?.activities) || !habit.activities.length
          || !habit.activities.every(activity => stops.some(stop => stop.activity === activity))
          || habit.at !== undefined && (!Array.isArray(habit.at) || !habit.at.length
            || !habit.at.every(anchor => stops.some(stop => stop.at === anchor && habit.activities?.includes(stop.activity))))) {
        fail(`NPC ${n.id} 的日常对白需要匹配本人实际活动和地点`);
      }
      const required = n.story?.[2]?.requiresBeatId;
      if (required !== undefined && (!str(required).trim() || !Array.isArray(n.memories)
          || !n.memories.some(memory => memory?.beatId === required) || !templates.some(template => {
            const last = template.steps?.at(-1);
            return last?.type === 'talk' && last.npc === n.id && last.beatId === required;
          }))) fail(`NPC ${n.id} 的收尾对白必须关联本人的任务回忆`);
    }
    if (n.preference && (!n.preference.en?.trim() || !n.preference.zh?.trim())) fail(`NPC ${n.id} 的偏好缺少英文或中文`);
  }

  for (const t of templates) {
    if (!SCENE_IDS.includes(t.scene as never)) fail(`任务 ${t.id} 场景无效：${t.scene}`);
    if (!arr(t.steps).length) fail(`任务 ${t.id} 没有步骤`);
    if (t.tier !== undefined && !TIERS.includes(t.tier)) fail(`任务 ${t.id} 难度星级无效：${t.tier}`);
    if (t.reward?.sticker && !stickerIds.has(t.reward.sticker)) fail(`任务 ${t.id} 奖励了不存在的贴纸 ${t.reward.sticker}`);
    for (const u of strs(t.reward?.unlock)) if (!sceneUnlock.has(u)) fail(`任务 ${t.id} 解锁了未知的场景条件 ${u}`);
    for (const c of arr(t.choiceOf)) if (!isObj(c) || !templateIds.has(str(c.template))) fail(`任务 ${t.id} 的分支指向不存在的模板 ${isObj(c) ? str(c.template) : '?'}`);
    for (const s of [...strs(t.prereq?.allStories), ...strs(t.prereq?.anyStories)]) {
      if (!storyIds.has(s)) fail(`任务 ${t.id} 的前置故事不存在 ${s}`);
    }
    if (t.prereq?.allStories?.includes(t.id) || t.prereq?.anyStories?.includes(t.id)) fail(`任务 ${t.id} 依赖自身`);
    const paramNames = new Set(arr(t.params).map((p) => str(isObj(p) ? p.name : null)));
    const ref = (v: string | undefined, what: string, exists: (id: string) => boolean) => {
      if (v === undefined) return;
      if (v.startsWith('$')) {
        if (!paramNames.has(v.slice(1))) fail(`任务 ${t.id} 引用了未声明的参数 ${v}`);
      } else if (!exists(v)) fail(`任务 ${t.id} 的${what}不存在：${v}`);
    };
    for (const s of arr(t.steps) as NonNullable<QuestTemplate['steps']>) {
      switch (s.type) {
        case 'talk':
          ref(s.npc, 'NPC', (id) => npcIds.has(id));
          break;
        case 'visit':
        case 'serve':
          ref(s.scene, '场景', (id) => (SCENE_IDS as readonly string[]).includes(id));
          break;
        case 'place':
          ref(s.furniture, '家具', (id) => furnitureIds.has(id));
          break;
        case 'dress':
          for (const i of strs(s.items)) ref(i, '物品', (id) => itemIds.has(id));
          break;
        case 'catwalk':
          ref(s.theme, '时装秀主题', (id) => themeIds.has(id));
          break;
        case 'cook':
          ref(s.recipe, '食谱', (id) => recipeIds.has(id));
          for (const tp of strs(s.toppings)) ref(tp, '顶料', (id) => toppings.has(id));
          break;
        case 'pay':
          for (const m of strs(s.templates)) if (!(CASHIER_MATH_TEMPLATE_IDS as readonly string[]).includes(m)) fail(`任务 ${t.id} 的数学模板无效 ${m}`);
          break;
        case 'photo':
          ref(s.background, '拍照背景', (id) => bgIds.has(id));
          break;
        case 'pet':
          for (const a of strs(s.actions)) ref(a, '宠物动作', (id) => petActions.has(id));
          break;
        case 'petPlace':
          ref(s.furniture, '家具', (id) => furnitureIds.has(id));
          break;
        case 'find':
          ref(s.discovery, '发现', (id) => discoveryIds.has(id));
          break;
        case 'harvest':
          ref(s.flower, '花', (id) => (FLOWER_IDS as readonly string[]).includes(id));
          break;
        case 'work':
          ref(s.shop, '场景', (id) => (SCENE_IDS as readonly string[]).includes(id));
          break;
        case 'activity':
          if (!Object.prototype.hasOwnProperty.call(PLAY_QUEST_SCENES, s.mode) || !TIERS.includes(s.tier)) fail(`任务 ${t.id} 的小游戏或难度无效`);
          if (s.flower !== undefined && (s.mode !== 'bouquet' || s.tier !== 1 || !FLOWER_IDS.includes(s.flower))) fail(`任务 ${t.id} 的同色花束要求无效`);
          break;
        case 'interact':
        case 'buy':
          break;
        default:
          fail(`任务 ${t.id} 的步骤不受支持`);
      }
    }
    if (!isObj(t.reward)) fail(`任务 ${t.id} 缺少奖励配置`);
  }
  for (const s of scenes?.stickers ?? []) {
    if (!s.art || !s.art.src) fail(`贴纸 ${s.id} 缺少画面`);
    const a = s.art as { src: string; id?: string; kind?: string };
    const ok =
      (a.src === 'icon' && !!a.id) ||
      (a.src === 'food' && recipeIds.has(a.id ?? '')) ||
      (a.src === 'item' && itemIds.has(a.id ?? '')) ||
      (a.src === 'npc' && npcIds.has(a.id ?? '')) ||
      (a.src === 'furn' && furnitureIds.has(a.id ?? '')) ||
      (a.src === 'pet' && ['cat', 'rabbit', 'dog'].includes(a.kind ?? ''));
    if (!ok) fail(`贴纸 ${s.id} 的画面引用无效`);
    if (s.unlock.type === 'story' && !storyIds.has(s.unlock.id)) fail(`贴纸 ${s.id} 引用了不存在的故事 ${s.unlock.id}`);
    if (s.unlock.type === 'friend' && !npcIds.has(s.unlock.npc)) fail(`贴纸 ${s.id} 引用了不存在的 NPC ${s.unlock.npc}`);
    if (s.unlock.type === 'route') {
      if (!s.unlock.scenes.length) fail(`贴纸 ${s.id} 的路线是空的`);
      for (const scene of s.unlock.scenes) if (!(SCENE_IDS as readonly string[]).includes(scene)) fail(`贴纸 ${s.id} 的路线里有未知场景 ${scene}`);
    }
  }
  for (const d of scenes?.discoveries ?? []) {
    if (!SCENE_IDS.includes(d.scene as never)) fail(`发现 ${d.id} 的场景无效 ${d.scene}`);
    if (!['town', 'home'].includes(d.scene)) fail(`发现 ${d.id} 只能放在 town / home 场景`);
  }
  for (const m of scenes?.milestones ?? []) {
    if (m.condition.type === 'story' && !storyIds.has(m.condition.id)) fail(`里程碑 ${m.id} 引用了不存在的故事 ${m.condition.id}`);
  }
  const eco = raw?.economy as EconomyContent | undefined;
  if (typeof eco?.startCoins !== 'number') fail('经济配置缺少 startCoins');
  // 奖励区间：星星币是 0 以上的整数区间（小的在前），星星数是 0 以上的整数
  const validRange = (range: RewardRange | undefined): boolean => {
    const [lo, hi] = range?.coins ?? [];
    return Number.isInteger(lo) && Number.isInteger(hi) && (lo as number) >= 0 && (hi as number) >= (lo as number) && Number.isInteger(range?.stars) && (range?.stars as number) >= 0;
  };
  // 难度星级的奖励：三档都要有，而且一档比一档多，进阶才划算
  const tiers = eco?.tierRewards as Partial<Record<string, RewardRange>> | undefined;
  let previous: RewardRange | undefined;
  for (const tier of TIERS) {
    const range = tiers?.[String(tier)];
    if (!validRange(range)) fail(`经济配置 tierRewards.${tier} 的星星币或星星数无效`);
    else if (previous && range && range.coins[0] <= previous.coins[1]) fail(`经济配置 tierRewards：${tier} 星的奖励应比 ${tier - 1} 星多`);
    previous = range;
  }
  // 心愿的奖励必须和它所在档位一致（卡片上标的是几星，拿到的就是几星的奖励）
  for (const t of templates) {
    if (t.kind !== 'wish') continue;
    const range = tiers?.[String(t.tier ?? 1)];
    const coins = arr(t.reward?.coins) as number[];
    if (range && (coins.length !== 2 || coins[0] !== range.coins[0] || coins[1] !== range.coins[1] || t.reward?.stars !== range.stars)) {
      fail(`心愿 ${t.id} 的奖励和它 ${t.tier ?? 1} 星的档位不一致`);
    }
  }
  const otherRanges: Array<[string, RewardRange | undefined]> = [
    ['listenBonus', eco?.listenBonus],
    ['englishRound.word', eco?.englishRound?.word],
    ['englishRound.sentence', eco?.englishRound?.sentence],
    ['gardenBouquet.tier1', eco?.gardenBouquet?.tier1],
    ['gardenBouquet.tier2', eco?.gardenBouquet?.tier2],
  ];
  for (const [key, range] of otherRanges) if (!validRange(range)) fail(`经济配置 ${key} 的星星币或星星数无效`);
  return errors;
}

const VIRTUAL_EMPTY_ITEMS: Readonly<Record<string, ItemDef>> = {
  dress_none: { id: 'dress_none', slot: 'dress', en: 'no dress', zh: '不穿裙子', price: 0, color: 'none', none: true, words: [], tags: [], assetId: 'item.dress_none' },
  top_none: { id: 'top_none', slot: 'top', en: 'no top', zh: '不穿上衣', price: 0, color: 'none', none: true, words: [], tags: [], assetId: 'item.top_none' },
  bottom_none: { id: 'bottom_none', slot: 'bottom', en: 'no bottom', zh: '不穿下装', price: 0, color: 'none', none: true, words: [], tags: [], assetId: 'item.bottom_none' },
  outerwear_none: { id: 'outerwear_none', slot: 'outerwear', en: 'no outerwear', zh: '不穿外套', price: 0, color: 'none', none: true, words: [], tags: [], assetId: 'item.outerwear_none' },
};

export class Content {
  readonly questCatalog;
  readonly residentMemories;
  private readonly pieces = new PieceProjection();
  bindFashionPieces(read: Parameters<PieceProjection['bind']>[0]) { this.pieces.bind(read); }
  fashionItems(): readonly ItemDef[] { return this.pieces.all(); }
  readonly items: Map<string, ItemDef>;
  readonly furniture: Map<string, FurnitureDef>;
  readonly roomThemes: Map<string, RoomTheme>;
  readonly recipes: Map<string, RecipeDef>;
  readonly ingredients: Map<string, { id: string; en: string; zh: string; color: string; icon: string }>;
  readonly npcs: Map<string, NpcDef>;
  readonly templates: Map<string, QuestTemplate>;
  readonly stickers: Map<string, StickerDef>;
  readonly assets: Map<string, ManifestEntry>;

  constructor(
    readonly raw: RawContent,
    readonly manifest: AssetManifest,
  ) {
    this.items = new Map(raw.items.items.map((i) => [i.id, i]));
    this.furniture = new Map(raw.items.furniture.map((f) => [f.id, f]));
    this.roomThemes = new Map(raw.items.roomThemes.map((t) => [t.id, t]));
    this.recipes = new Map(raw.recipes.recipes.map((r) => [r.id, r]));
    this.ingredients = new Map(raw.recipes.ingredients.map((i) => [i.id, i]));
    this.npcs = new Map(raw.npcs.npcs.map((n) => [n.id, n]));
    this.residentMemories = buildResidentMemoryIndex(raw.npcs.npcs);
    this.questCatalog = buildQuestCatalog(raw.quests.templates, this.npcs.keys(), {
      requireStepIds: true, residentMemories: this.residentMemories,
    });
    this.templates = this.questCatalog.byId;
    this.stickers = new Map(raw.scenes.stickers.map((s) => [s.id, s]));
    this.assets = new Map((manifest?.assets ?? []).map((a) => [a.assetId, a]));
  }

  item(id: string): ItemDef | undefined {
    if (id?.startsWith('fashion_') || id?.startsWith('resident-design:')) return this.pieces.item(id);
    return this.items.get(id) ?? VIRTUAL_EMPTY_ITEMS[id];
  }
  categoryOf(slot: string): ItemCategory {
    switch (slot) {
      case 'dress':
        return 'dress';
      case 'top':
        return 'top';
      case 'bottom':
        return 'bottom';
      case 'outerwear':
        return 'outerwear';
      case 'shoes':
      case 'socks':
        return 'shoes';
      case 'gloves':
        return 'gloves';
      case 'petAcc':
        return 'pet';
      case 'lips':
      case 'blush':
      case 'eyeshadow':
        return 'makeup';
      case 'crown':
      case 'bag':
      case 'wings':
      case 'wand':
        return 'accessory';
      default:
        return 'hair';
    }
  }
  itemsInCategory(category: ItemCategory): ItemDef[] {
    return this.raw.items.items.filter((i) => this.categoryOf(i.slot) === category);
  }
  scene(id: string) {
    return this.raw.scenes.scenes.find((s) => s.id === id);
  }
  background(id: string) {
    return this.raw.scenes.photoBackgrounds.find((b) => b.id === id);
  }
  fashionTheme(id: string) {
    return this.raw.scenes.fashionThemes.find((t) => t.id === id);
  }
  petDef(kind: string) {
    const def = this.raw.scenes.pets.find((p) => p.id === kind);
    const fashionAccessories = def && this.pieces.accessories(def.id);
    return def && fashionAccessories ? { ...def, fashionAccessories } : def;
  }
  petAction(id: string) {
    return this.raw.scenes.petActions.find((a) => a.id === id);
  }
  /** 建号时可以免费选的小屋主题；内容里一个都没标 starter 时退回到全部主题（老内容） */
  starterThemes(): RoomTheme[] {
    const starters = this.raw.items.roomThemes.filter((t) => t.starter);
    return starters.length ? starters : this.raw.items.roomThemes;
  }
  word(id: string) {
    return this.raw.skills.words.find((w) => w.id === id);
  }
  /** 能用的声音包：试听片段的音频已经入库；公开构建再排除清单里标了 public: false 的 */
  voices(): ManifestVoice[] {
    return (this.manifest.voices ?? []).filter((v) => v.status === 'ready' && (!PUBLIC_BUILD || v.public !== false));
  }
  voice(id: string): ManifestVoice | undefined {
    return this.voices().find((v) => v.id === id);
  }
  /** 新角色默认用哪套声音：清单里标了 default 的那一套，没有就第一套；一套都没有就退回设备自带语音 */
  defaultVoice(): string {
    return this.voices().find((v) => v.default)?.id ?? this.voices()[0]?.id ?? SYSTEM_VOICE;
  }
  /**
   * 一段英文是「会朗读的片段」时，返回它在声音包里的文件名：词表里的单词（"strawberry" → strawberry）、
   * 衣服饰品和家具的英文名（"ice cream" → ice-cream、"pink dress" → pink-dress）。
   * 句子等不是片段的返回 undefined，由设备自带的语音朗读。规则和 scripts/spoken-list.mjs 一致（单测会核对）。
   */
  clipKey(text: string): string | undefined {
    const wanted = text.trim().toLowerCase();
    const word = this.raw.skills.words.find((w) => w.en.trim().toLowerCase() === wanted);
    if (word) return voiceKeyOf(word.id);
    const named = [...this.raw.items.items, ...this.raw.items.furniture].find((entry) => entry.en.trim().toLowerCase() === wanted);
    if (named?.en) return voiceKeyOf(named.en);
    const phrase = spokenPhrases.find((entry) => entry.toLowerCase() === wanted);
    return phrase ? voiceKeyOf(wanted).replace(/-$/, '') : undefined;
  }
  /** 语音目录（全部会朗读的英文和拼句片段），第一次用到时才建 */
  private catalog: ReturnType<typeof createCatalog> | undefined;
  /**
   * 这段英文在声音包里要播放哪些片段（按顺序）：整句一句一段，动态句子由几段拼起来。
   * 语音目录里没有收录的（昵称等无界的文本）返回 undefined，由设备自带的语音朗读。
   */
  voicePlan(text: string): string[] | undefined {
    this.catalog ??= createCatalog(this.raw);
    return this.catalog.plan(text) ?? undefined;
  }
  /**
   * 按逻辑语音 id（场景-功能-语义-参数，例如 home-wall-clock-answer-01-10）取一条语音：它的英文和要播的片段。
   * 不经过「按文本查」，所以同一句话在两个功能里读法不同时（挂钟的 It is 1 10. 和茶会的 It is 1:10.）不会串音。
   * 目录里没有这个 id 时返回 undefined。
   */
  speech(speechId: string): Speech | undefined {
    this.catalog ??= createCatalog(this.raw);
    return this.catalog.speech(speechId);
  }
  pattern(id: string) {
    return this.raw.skills.patterns.find((p) => p.id === id);
  }
  guide(): NpcDef {
    const g = this.raw.npcs.npcs.find((n) => n.role === 'guide');
    if (!g) throw new Error('缺少向导');
    return g;
  }
  /** 场景是否已解锁（unlock = always 表示默认开放） */
  sceneUnlocked(sceneId: string, unlocks: readonly string[]): { ok: boolean; hint: string } {
    const scene = this.scene(sceneId);
    // 不在场景表里的（比如地图上「即将开放」的建筑）永远不算已开放，否则会导航到一个不存在的场景
    if (!scene) return { ok: false, hint: '还没有开放哦' };
    if (scene.unlock === 'always') return { ok: true, hint: '' };
    return unlocks.includes(scene.unlock)
      ? { ok: true, hint: '' }
      : { ok: false, hint: scene.unlockHint ?? '还没有开放哦' };
  }
}

/** 清单引用检查：内容里的每个 assetId 都必须在清单里；清单里 ready 的文件必须真实存在 */
export function checkManifest(content: Content, fileExists: (path: string) => boolean): string[] {
  const errors: string[] = [];
  const need = (assetId: string | undefined, owner: string) => {
    if (!assetId) errors.push(`${owner} 缺少 assetId`);
    else if (!content.assets.has(assetId)) errors.push(`${owner} 引用了清单中不存在的素材 ${assetId}`);
  };
  for (const i of content.raw.items.items) need(i.assetId, `物品 ${i.id}`);
  for (const f of content.raw.items.furniture) need(f.assetId, `家具 ${f.id}`);
  for (const t of content.raw.items.roomThemes) need(t.assetId, `房间主题 ${t.id}`);
  for (const r of content.raw.recipes.recipes) need(r.assetId, `食谱 ${r.id}`);
  for (const n of content.raw.npcs.npcs) need(`npc.${n.id}`, `NPC ${n.id}`);
  for (const b of content.raw.scenes.photoBackgrounds) need(b.assetId, `拍照背景 ${b.id}`);
  const seen = new Set<string>();
  for (const a of content.manifest.assets) {
    if (seen.has(a.assetId)) errors.push(`清单 assetId 重复：${a.assetId}`);
    seen.add(a.assetId);
    if (!a.license || !a.source) errors.push(`素材 ${a.assetId} 缺少 license / source`);
    if (!/^[a-z0-9]+(\.[a-z0-9_-]+)+$/i.test(a.assetId)) errors.push(`素材 id 格式无效：${a.assetId}`);
    if (a.type === 'svg-inline') {
      if (!a.renderer || !a.key) errors.push(`内联素材 ${a.assetId} 缺少 renderer / key`);
    } else if (!a.path) {
      errors.push(`素材 ${a.assetId} 缺少 path`);
    } else if (a.status === 'ready' && !fileExists(a.path)) {
      errors.push(`素材文件不存在（注意大小写）：${a.path}`);
    }
    if (a.type === 'image' && (a.width === undefined || a.height === undefined)) errors.push(`图像素材 ${a.assetId} 缺少宽高`);
  }
  return errors;
}

const CONTENT_FILES = ['items', 'skills', 'recipes', 'npcs', 'economy', 'scenes', 'quests'] as const;

export async function fetchJson(url: string): Promise<unknown> {
  const res = await fetch(url, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`加载失败 ${url}（HTTP ${res.status}）`);
  return res.json();
}

/**
 * 浏览器启动时加载全部静态内容；任何一步失败都抛出明确错误。
 * onProgress：每下载完一份就报告一次（done / total），给加载界面显示真实进度。
 */
export async function loadContentFromNetwork(base: string, onProgress?: (done: number, total: number) => void): Promise<Content> {
  const total = CONTENT_FILES.length + 1;
  let done = 0;
  const track = <T>(promise: Promise<T>): Promise<T> => promise.then((value) => { done += 1; onProgress?.(done, total); return value; });
  const [items, skills, recipes, npcs, economy, scenes, quests, manifest] = await Promise.all([
    ...CONTENT_FILES.map((name) => track(fetchJson(`${base}content/${name}.json`))),
    track(fetchJson(`${base}assets/manifest.json`)),
  ]);
  return parseContent({ items, skills, recipes, npcs, economy, scenes, quests } as unknown, manifest);
}

export function parseContent(raw: unknown, manifest: unknown): Content {
  if (!isObj(raw) || !isObj(manifest)) throw new ContentError(['内容或素材清单不是 JSON 对象']);
  const errors = validateContent(raw as unknown as RawContent);
  if (errors.length) throw new ContentError(errors);
  return new Content(raw as unknown as RawContent, manifest as unknown as AssetManifest);
}
