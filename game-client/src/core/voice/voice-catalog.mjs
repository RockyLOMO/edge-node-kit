/**
 * 统一语音目录：游戏里孩子能听到的每一段英文 → 一个稳定的片段 id（= 声音包里 mp3 的文件名）。
 *
 * 这是公共入口，浏览器（运行时按文本查片段）和 Node 脚本（生成 / 清单 / 检查）共用同一份。
 * 目录本身在 voice/ 目录里按场景拆开（纯 ESM 模块之间静态相对 import，不依赖 DOM、文件、网络）：
 * - voice/registry.mjs    两层标识的规则：物理片段（clip）+ 逻辑语音（speech，场景-功能-语义-参数）
 * - voice/planner.mjs     整句优先；不在目录里的动态句子按锚定的规则拼片段
 * - voice/common.mjs …    各场景的登记：common / home / town / salon / bakery / garden / english / shop / album / quest
 * - voice/doc43.mjs       43 号新增：小镇分区 / 住宅 / 门牌 / 景物的名字、居民问候、找物新句、分餐用语
 * - voice/legacyGaps.mjs  43 号 H24 补缺：旧界面里一直在读、但没登记过的英文（收银台、超市、向导、居民手册、门禁提示……）
 * - voice/legacy-ids.mjs  历史片段的冻结决定（基线导出）
 * - voice/clock.mjs       挂钟 / 茶会的读法和逻辑 id，运行时也用它
 * - voice/movement.mjs   49 号：移动英语（Walk / Run / Skip / Out of breath / Let's walk a little.）
 * - voice/weather.mjs    50 号：天气英语（窗外的天气、天气仙女的话、9 种可以祈愿的天气）
 *
 * 规则：
 * - 目录来自 public/content/*.json（raw）+ 运行时写死的表；文本和展示、朗读同源。
 * - 已入库片段的 id、文本都不变，也不随登记顺序变（voice/registry.mjs）。新片段要显式给语义化的 id；
 *   两个不同的内容撞到同一个 id 会直接报错，不会给谁改名。
 * - plan(text)：整句优先；否则按规则拼片段（数字、运算词、句框、多件心愿、点单）；都没有就返回 null，交给系统 TTS。
 *   运行时也可以按逻辑语音 id 点播（speech / planById），挂钟和茶会时间走这条路。
 * - 拼句片段里不能只有标点：生成脚本会判「太短」失败（要求 ≥ 0.25 秒），所以结尾的 ! / ? 和列表中间的逗号都跟着相邻的物品走。
 */
import { registerAlbum } from './album.mjs';
import { registerBakery } from './bakery.mjs';
import { registerCommon } from './common.mjs';
import { registerEnglish } from './english.mjs';
import { registerGarden } from './garden.mjs';
import { registerHome } from './home.mjs';
import { createPlanner } from './planner.mjs';
import { registerQuest } from './quest.mjs';
import { createRegistry } from './registry.mjs';
import { registerSalon } from './salon.mjs';
import { registerShop } from './shop.mjs';
import { registerTown } from './town.mjs';
import { registerTownShops } from './townShops.mjs';
import { registerBankAndDoc37 } from './bankAndDoc37.mjs';
import { registerDoc43 } from './doc43.mjs';
import { registerLegacyGaps } from './legacyGaps.mjs';
import { registerBus } from './bus.mjs';
import { registerMovement } from './movement.mjs';
import { registerWeather } from './weather.mjs';
import { registerEntry } from './entry.mjs';
import { registerAppearance } from './appearance.mjs';
import { registerBeauty } from './beauty.mjs';
import { registerBoutique } from './boutique.mjs';
import { registerKitchen } from './kitchen.mjs';

export { clipId, normalizeText, textHash } from './text.mjs';

/**
 * 建出整份目录。raw = public/content 的 7 个 JSON 解析后的对象（{ items, skills, recipes, npcs, economy, scenes, quests }）。
 * 场景模块按固定顺序登记；结果不依赖这个顺序（见 voice/registry.mjs），tests/unit/voiceCatalog.test.ts 会打乱顺序核对。
 */
function build(raw) {
  const registry = createRegistry();
  registerCommon(registry, raw);
  registerQuest(registry, raw);
  registerEnglish(registry, raw);
  registerHome(registry, raw);
  registerTown(registry);
  registerSalon(registry, raw);
  registerBakery(registry, raw);
  registerGarden(registry, raw);
  registerShop(registry, raw);
  registerAlbum(registry);
  registerTownShops(registry);
  registerBankAndDoc37(registry);
  registerDoc43(registry, raw);
  registerBus(registry);
  registerMovement(registry);
  registerWeather(registry);
  registerEntry(registry);
  registerAppearance(registry);
  registerBeauty(registry, raw);
  registerBoutique(registry);
  registerLegacyGaps(registry);
  const kitchenSpeech = registerKitchen(registry, raw);
  const frozen = registry.freeze();
  // 66 号：厨房逐步朗读的 k66.<dish>.<index>.<a|b> 逻辑语音只进 speechById（运行时按 id 点播），
  // 不进入 speeches 的场景-功能 id 体系；其物理片段与 home/kitchen 正常逻辑语音仍由 registry 校验和统计。
  for (const [speechId, speech] of kitchenSpeech) frozen.speechById.set(speechId, speech);
  frozen.plan = createPlanner(frozen);
  return frozen;
}

/** 目录里的全部物理片段，按 id 排序。id 重复、两个内容撞同一个 id、或者同一段英文被安了两个不同的 id 时抛 Error */
export function catalogEntries(raw) {
  return build(raw).entries;
}

/**
 * 按场景 + 功能取范围：这一处功能用到的逻辑语音，和它们播放的物理片段（去重、排序）。
 * 同一个片段被几处共用时只算一次——生成、预加载、统计覆盖都以物理片段为准。
 * 指定了不存在的场景 / 功能时报错。
 */
function scopeOf(features, filter = {}) {
  const scene = filter.scene ?? '';
  const feature = filter.feature ?? '';
  if (feature && !scene) throw new RangeError('voice-catalog: 按功能取范围时要同时给场景（{ scene, feature }）');
  const picked = [...features.values()].filter((f) => (!scene || f.scene === scene) && (!feature || f.feature === feature));
  if ((scene || feature) && !picked.length) {
    throw new RangeError(`voice-catalog: 没有这样的场景 / 功能：${scene || '*'}/${feature || '*'}（可用：${[...features.values()].map((f) => `${f.scene}/${f.feature}`).join('、')}）`);
  }
  const clips = new Set();
  const speechIds = [];
  for (const f of picked) {
    speechIds.push(...f.speechIds);
    for (const id of f.clips) clips.add(id);
  }
  return { scene, feature, speechIds: speechIds.sort(), clips: [...clips].sort() };
}

export function createCatalog(raw) {
  const catalog = build(raw);
  const { entries, byId, plan, speeches, speechById, features } = catalog;
  /** 有哪些场景、每个场景下有哪些功能 */
  const scenes = new Map();
  for (const f of features.values()) scenes.set(f.scene, [...(scenes.get(f.scene) ?? []), f.feature]);
  return {
    /** 物理片段（兼容原来的接口）：按 id 排序 */
    entries,
    byId,
    /**
     * 这段文本要播哪些片段（按顺序）；没有计划就返回 null，调用方退回系统 TTS。
     * 整句优先；否则按锚定在整段规范化文本上的规则拼片段：加减法题干、奖励金额、多件心愿（两件 / 三件）、甜品屋点单（1–3 份、每份 1–9 份、可加顶料）。
     * 片段规则只引用目录里真实存在的 id；有一个对不上就整句放弃，不会播一半。
     */
    plan,
    /** 逻辑语音，按 speechId 排序 */
    speeches,
    speechById,
    /** 按逻辑语音 id 取一条语音；没有就返回 undefined */
    speech: (speechId) => speechById.get(speechId),
    /** 这条逻辑语音要播的物理片段（按顺序）；没有这条语音就返回 null */
    planById: (speechId) => speechById.get(speechId)?.clips ?? null,
    /** 按场景 + 功能取范围（见 scopeOf） */
    scope: (filter = {}) => scopeOf(features, filter),
    /** [{ scene, features }]，按场景名排序 */
    scenes: [...scenes].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([scene, list]) => ({ scene, features: list.sort() })),
  };
}
