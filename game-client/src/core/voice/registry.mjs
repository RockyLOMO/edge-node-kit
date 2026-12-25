/**
 * 语音注册表（src/core/voice/registry.mjs）。纯 ESM，只 import 同目录的纯模块；不依赖 DOM、文件、网络。
 *
 * 两层标识：
 * - clip（物理片段）：声音包里的一个 mp3，id 就是文件名；素材清单里是 voice.<声音>.<clipId>。
 * - speech（逻辑语音）：某个场景的某个功能要说的一句话，speechId = 场景-功能-语义-参数（home-wall-clock-answer-01-10）。
 *   一条 speech 播放一个或多个 clip；多条 speech 可以共用同一个 clip（同一句鼓励语在几个场景里用，音频只有一份）。
 *
 * 下面的结果都不受登记顺序影响（打乱场景模块的顺序、以后往中间加东西，已有片段的 id 和文本都不变）：
 * - 一条 clip 由合成内容决定：kind + 朗读文本（speakText，默认就是 text）。同样的内容再登记一次得到同一条 clip。
 * - id 只有三个来源：登记时显式给、legacy-ids.mjs 里冻结的历史 id、clipId(text)。两个不同的内容要同一个 id 时直接报错，
 *   不给后来者加后缀（以前「谁先登记谁用原名、后来者加后缀」的规则，会让已有的音频被改名）。
 * - 同一段英文只差大小写时，合成文本以 legacy-ids.mjs 里登记的写法为准；没登记就报错，要统一写法。
 * - clip 的 category 取登记方里优先级最高的那个（CATEGORY_RANK，沿用历史的登记顺序），tier 取最小的。
 * - 哪条 speech 用哪个 clip 在 freeze() 里按内容解析，所以场景模块之间没有先后要求。
 */
import { LEGACY_IDS, LEGACY_TEXT } from './legacy-ids.mjs';
import { checkClipId, clipId, normalizeText } from './text.mjs';

const WS = /\s+/g;
/** 占位符（{petName}、$param）不能进目录：它们在运行时才填，填完的文本没法穷举 */
const PLACEHOLDER_RE = /[{}]/;
const cleanText = (text) => String(text ?? '').replace(WS, ' ').trim();

/** 逻辑语音 id 的三段：场景、功能、语义 / 参数（参数用业务上的稳定键：物品 id、食谱 id、时分……） */
const SCENE_RE = /^[a-z][a-z0-9]*$/;
const FEATURE_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const KEY_RE = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;
const MAX_SPEECH_ID = 120;

/**
 * 一条 clip 被几处登记时 category 取谁：按这个表里的先后，排在前面的优先。
 * 表是从拆分前的登记顺序推出来的（基线里每一处「同一句英文被两处登记」都是先登记的那一方胜出），
 * 所以按它取出来的 category 和历史清单完全一致。不在表里的 category 排在最后，同名时按字母序。
 */
const CATEGORY_RANK = new Map([
  'word', 'item', 'furniture', 'phrase', 'recipe', 'ingredient', 'pet-action', 'pet', 'npc', 'find', 'pet-play', 'garden',
  'number', 'fragment', 'scene-title', 'ui', 'tab', 'tutorial', 'feedback', 'npc-line', 'town', 'quest', 'english-room',
  'room', 'clock', 'puzzle', 'plates', 'sharing', 'bouquet', 'kitchen', 'cashier', 'math-result', 'bakery-order', 'shop', 'salon-wish',
].map((category, index) => [category, index]));
const rankOf = (category) => CATEGORY_RANK.get(category) ?? CATEGORY_RANK.size;

export function createRegistry() {
  /** 全部物理片段（登记顺序）；freeze() 时按 id 排序 */
  const clips = [];
  const byId = new Map();
  /** 合成内容 → clip。键：kind|朗读文本，或 kind|朗读文本|展示文本（speakText 和 text 不同时） */
  const byContent = new Map();
  /** 逻辑语音：speechId → speech */
  const speeches = new Map();
  /** 场景模块留给拼句规则用的表（美妆间多件心愿、甜品屋点单），freeze() 之后由 planner 解析成片段 id */
  const shared = {};
  /** id 是显式给的（或历史冻结的）片段：别的登记不能再给它换 id */
  const explicitIds = new Set();

  /** 两个不同的内容要同一个 id：建目录时就报错，列出两边 */
  const conflict = (clash, id, text, opts) => {
    const owners = [...speeches.values()].filter((speech) => speech.clips.includes(clash.id)).map((speech) => speech.speechId).sort();
    throw new Error(
      [
        `voice-catalog: 两个不同的内容要用同一个片段 id：${id}`,
        `  已有：${JSON.stringify(clash.text)}（${clash.kind} / ${clash.category}；${owners.join('、') || '来自内容里的名字'}）`,
        `  新的：${JSON.stringify(text)}（${opts.scene ?? '?'}/${opts.feature ?? '?'}）`,
        '文件名是已经入库的音频，不能改名。给新的这一段显式指定一个语义化的 id，或者把英文改成不同的句子。',
      ].join('\n'),
    );
  };

  /**
   * 这一段英文之前登记过，当时没有显式 id、按文本生成了一个；现在有一处带着显式 id 来登记（词表的词用 word.id）。
   * 以显式的为准：建目录时还在内存里，把这条片段的 id 改过来，引用它的语音一起改——
   * 这样谁先谁后结果都一样（词表的 lavender 不会因为花园先登记了 lavender sprig 而变成 lavender-sprig）。
   */
  const rekey = (clip, id, text, opts) => {
    checkClipId(id, text);
    const clash = byId.get(id);
    if (clash) throw conflict(clash, id, text, opts);
    const previous = clip.id;
    byId.delete(previous);
    clip.id = id;
    byId.set(id, clip);
    explicitIds.delete(previous);
    explicitIds.add(id);
    for (const speech of speeches.values()) {
      const at = speech.clips.indexOf(previous);
      if (at >= 0) speech.clips[at] = id;
    }
  };

  /**
   * 登记一个物理片段（或复用内容相同的那一个）。返回片段；文本为空时返回 null。
   * opts：id（显式 id）、kind（'fragment'）、strict（同一段英文已经用了别的 id 时报错，默认不报、直接共用）。
   */
  const add = (text, category, tier = 1, opts = {}) => {
    const kind = opts.kind === 'fragment' ? 'fragment' : 'sentence';
    const clean = cleanText(text);
    const norm = normalizeText(clean);
    if (!norm) return null;
    if (PLACEHOLDER_RE.test(clean) || clean.includes('$')) {
      throw new Error(`voice-catalog: 占位符不能进目录：${clean}`);
    }
    // 历史的冻结决定只针对「朗读文本 = 展示文本」的片段
    const legacy = opts.speak ? undefined : LEGACY_IDS[`${kind}|${norm}`];
    const legacyText = opts.speak ? undefined : LEGACY_TEXT[`${kind}|${norm}`];
    const speak = opts.speak ? cleanText(opts.speak) : clean;
    const contentKey = speak === clean ? `${kind}|${norm}` : `${kind}|${normalizeText(speak)}|${norm}`;
    let clip = byContent.get(contentKey);
    if (clip) {
      if (clip.text !== clean && !legacyText) {
        throw new Error(
          `voice-catalog: 同一段英文有两种写法（只差大小写）：${JSON.stringify(clip.text)}（${clip.category}） / ${JSON.stringify(clean)}（${category}）。` +
          '合成以哪一条为准必须明确：统一写法，或在 voice/legacy-ids.mjs 的 LEGACY_TEXT 里登记。',
        );
      }
      if (opts.id && opts.id !== clip.id && opts.strict && explicitIds.has(clip.id)) {
        throw new Error(`voice-catalog: 同一段英文有两个 id：${clean}（${clip.id} / ${opts.id}）`);
      }
      if (opts.id && opts.id !== clip.id && !explicitIds.has(clip.id)) rekey(clip, opts.id, clean, opts);
    } else {
      // 按文本生成的 id：norm 已经是「统一空白、转小写」的文本，这里直接把其余字符换成 -
      const id = opts.id ?? legacy ?? norm.replace(/[^a-z0-9_-]+/g, '-').replace(/-$/, '');
      checkClipId(id, clean);
      if (legacy && id !== legacy) {
        throw new Error(`voice-catalog: 历史片段的 id 不能改：${JSON.stringify(clean)} 已经是 ${legacy}，现在要登记成 ${id}`);
      }
      const clash = byId.get(id);
      if (clash) throw conflict(clash, id, clean, opts);
      clip = { id, text: legacyText ?? clean, category: String(category ?? ''), tier, kind };
      // 调用方明确给了另一段合成文本（speakText）时才带着 speak；生成账本的文本指纹、合成器都按它算。
      // 只差大小写的重复登记不算：合成文本以冻结的那一条为准
      if (opts.speak && speak !== clip.text) clip.speak = speak;
      clips.push(clip);
      byId.set(id, clip);
      byContent.set(contentKey, clip);
      if (opts.id || legacy) explicitIds.add(id);
      return clip;
    }
    // 内容相同的片段已经有了：几处登记里优先级最高的 category、最小的 tier 算在它头上
    const rank = rankOf(category);
    const current = rankOf(clip.category);
    if (rank < current || (rank === current && category < clip.category)) clip.category = category;
    clip.tier = Math.min(clip.tier, tier);
    return clip;
  };

  /** 一个场景的一个功能。key 用业务上的稳定键（物品 id、食谱 id、时分），固定文案用这句话的关键词 */
  const scope = (scene, feature) => {
    if (!SCENE_RE.test(scene)) throw new Error(`voice-catalog: 场景名不合法：${scene}（小写字母、数字）`);
    if (!FEATURE_RE.test(feature)) throw new Error(`voice-catalog: 功能名不合法：${feature}（小写字母、数字、-）`);
    const register = (key, text, opts) => {
      const speechId = `${scene}-${feature}-${key}`;
      if (!KEY_RE.test(key)) throw new Error(`voice-catalog: 逻辑语音的语义 / 参数不合法：${speechId}`);
      if (speechId.length > MAX_SPEECH_ID) throw new Error(`voice-catalog: 逻辑语音 id 太长（超过 ${MAX_SPEECH_ID} 个字符）：${speechId}`);
      const clean = cleanText(text);
      const kind = opts.kind === 'fragment' ? 'fragment' : 'sentence';
      const prior = speeches.get(speechId);
      if (prior) {
        // 重复登记：内容一样就是同一条；不一样说明同一个 id 被安了两种意思
        if (prior.aliasOf || opts.clips || prior.text !== clean || prior.kind !== kind || normalizeText(prior.speak ?? prior.text) !== normalizeText(opts.speak ?? clean)) {
          throw new Error(`voice-catalog: 逻辑语音 id 重复，但内容不一样：${speechId}（${JSON.stringify(prior.text)} / ${JSON.stringify(clean)}）`);
        }
        return prior;
      }
      const speech = { speechId, scene, feature, kind, text: clean, category: opts.category ?? '', tier: opts.tier ?? 1, clips: [] };
      if (opts.speak) speech.speak = cleanText(opts.speak);
      if (opts.clips) {
        speech.clips = [...opts.clips];
      } else {
        const clip = add(text, opts.category, opts.tier, { ...opts, scene, feature });
        if (!clip) return null;
        speech.clips = [clip.id];
      }
      speeches.set(speechId, speech);
      return speech;
    };
    return {
      scene,
      feature,
      /** 整句：内容相同的片段已经有了就共用；这一句给了显式 id 却和已有的不同，报错 */
      say: (key, text, opts = {}) => register(key, text, { strict: true, ...opts }),
      /** 内容里的名字（单词、物品、食谱……）：和别的条目重名时一律共用已有的那条片段 */
      name: (key, text, opts = {}) => register(key, text, { strict: false, ...opts }),
      /** 拼句用的片段：必须给显式 id */
      piece: (key, id, text, opts = {}) => register(key, text, { ...opts, id, kind: 'fragment', strict: true }),
      /** 由几个片段按顺序拼成的一句（片段由别处登记，freeze() 时核对都存在） */
      sequence: (key, text, clips, opts = {}) => register(key, text, { ...opts, clips }),
      /** 固定文案（按钮、提示、反馈……）：语义部分取这句话的关键词 */
      line: (text, opts = {}) => register(clipId(text), text, { strict: true, ...opts }),
      /** 别名：这条语音就是另一条（target 写完整的逻辑语音 id），播放的是同一组片段 */
      alias: (key, target) => {
        const speechId = `${scene}-${feature}-${key}`;
        const prior = speeches.get(speechId);
        if (prior) {
          if (prior.aliasOf !== target) throw new Error(`voice-catalog: 逻辑语音 id 重复，但内容不一样：${speechId}`);
          return prior;
        }
        const speech = { speechId, scene, feature, aliasOf: target, kind: 'sentence', text: '', category: '', tier: 1, clips: [] };
        speeches.set(speechId, speech);
        return speech;
      },
    };
  };

  /** 登记完以后调用：解析别名、核对引用、排序、建索引。之后不能再登记 */
  const freeze = () => {
    const entries = [...clips].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const frozenById = new Map(entries.map((entry) => [entry.id, entry]));
    /** 顺着别名链走到头（目标可以登记在本条之后）。chain 记走过的地方，不能成环 */
    const resolveAlias = (speech) => {
      const chain = [speech.speechId];
      let target = speech;
      while (target.aliasOf) {
        const next = speeches.get(target.aliasOf);
        if (!next) throw new Error(`voice-catalog: 别名指向不存在的语音：${target.speechId} → ${target.aliasOf}`);
        if (chain.includes(next.speechId)) throw new Error(`voice-catalog: 逻辑语音的别名成了环：${[...chain, next.speechId].join(' → ')}`);
        chain.push(next.speechId);
        target = next;
      }
      const { speechId, scene, feature, aliasOf, ...resolved } = target;
      Object.assign(speech, resolved);
    };
    const list = [];
    for (const speech of speeches.values()) {
      if (speech.aliasOf) resolveAlias(speech);
      const [first, ...more] = speech.clips;
      if (!first) throw new Error(`voice-catalog: 语音没有可播放的片段：${speech.speechId}`);
      const clip = frozenById.get(first);
      if (!clip || more.some((id) => !frozenById.has(id))) throw new Error(`voice-catalog: 语音 ${speech.speechId} 引用了不存在的片段：${!clip ? first : more.find((id) => !frozenById.has(id))}`);
      // 单片段的语音跟着片段走：片段被几处共用时，category / tier 以片段上的为准
      if (!speech.aliasOf && !more.length) {
        speech.category = clip.category;
        speech.tier = clip.tier;
      }
      list.push(speech);
    }
    list.sort((a, b) => (a.speechId < b.speechId ? -1 : a.speechId > b.speechId ? 1 : 0));
    const speechById = new Map(list.map((speech) => [speech.speechId, speech]));
    /** 场景|功能 → 这一处功能用到的语音和（去重后的）物理片段 */
    const features = new Map();
    for (const speech of list) {
      const key = `${speech.scene}|${speech.feature}`;
      const feature = features.get(key) ?? { scene: speech.scene, feature: speech.feature, speechIds: [], clips: new Set() };
      feature.speechIds.push(speech.speechId);
      for (const id of speech.clips) feature.clips.add(id);
      features.set(key, feature);
    }
    const sentenceByText = new Map();
    const fragmentByText = new Map();
    for (const entry of entries) (entry.kind === 'sentence' ? sentenceByText : fragmentByText).set(normalizeText(entry.text), entry);
    return { entries, byId: frozenById, sentenceByText, fragmentByText, speeches: list, speechById, features, shared };
  };

  return { scope, freeze, shared };
}
