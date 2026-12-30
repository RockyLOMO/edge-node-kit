/**
 * 57 号 R4：把「名词 / 动作语句 / 音效」绑定到 definition 或 action 能力上（纯逻辑，零 DOM）。
 *
 * 以前这三份数据各活各的：`speechGroups.mjs` 的动作语句组与家具动作表、`object.ts` 的
 * `SceneItemDef`（名词 + capabilities）、各场景自己写的 `speakActionGroup(...)` 调用没有任何绑定关系——
 * 结果是点一下就可能先读动作句（走不到 / 取消也误报），或者给一件根本没声明这个动作的物件读动作句。
 *
 * 这里的规则只有一条：**动作语句组必须同时满足「语音目录里有这个组」和「definition 声明了这个动作」**，
 * 否则不绑定（调用方拿不到 actionGroupId，生命周期就不会读动作句）。名词优先用 definition 自己的
 * 中英文名，没有 definition 时才退到附加热点名词表。
 */
import { ACTION_SPEECH_GROUPS, EXTRA_OBJECT_NOUNS, HOME_FURNITURE_ACTION_MAP } from '../scene/voice/speechGroups.mjs';
import type { SpeechVariant } from '../scene/voice/speechGroups.mjs';
import type { InteractionVoiceRefs } from './lifecycle';

type SpokenLine = Pick<SpeechVariant, 'en' | 'zh'>;

const groupLines = (groupId: string): readonly SpokenLine[] => {
  const row = (ACTION_SPEECH_GROUPS as Record<string, { readonly variants: readonly SpeechVariant[] } | undefined>)[groupId];
  return row ? row.variants.map(({ en, zh }) => ({ en, zh })) : [];
};

const pickLines = (...groups: readonly (string | SpokenLine)[]): readonly SpokenLine[] => {
  const seen = new Set<string>();
  const out: SpokenLine[] = [];
  for (const entry of groups) {
    const items = typeof entry === 'string' ? groupLines(entry) : [entry];
    for (const item of items) {
      if (seen.has(item.en)) continue;
      seen.add(item.en);
      out.push(item);
    }
  }
  return out;
};

/**
 * 底层对象点击语境句列表（单一事实来源）：
 * 全部复用已入库双音色 ready 音频（ACTION_SPEECH_GROUPS 与 home.mjs bd-*），
 * 按对象定义 id 或能力语义轮换播放，替代千篇一律的 "Look at my ..."。
 */
export const OBJECT_TAP_SPEECH_LISTS: Readonly<Record<string, readonly SpokenLine[]>> = {
  // ───────── 卫浴 ─────────
  bath_sink: pickLines('wash_hands', 'wash_face'),
  bath_toilet: pickLines({ en: 'I need to use the bathroom.', zh: '我需要去卫生间。' }, { en: 'I want to go to the bathroom.', zh: '我想去卫生间。' }),
  bath_tub: pickLines('bath', 'bubbles_on'),
  // ───────── 卧室 ─────────
  bedroom_bed: pickLines('sleep', { en: 'Pull up the blanket.', zh: '拉上小被子。' }, { en: 'Fluff the pillow!', zh: '拍拍软软的枕头！' }),
  wardrobe: pickLines({ en: 'Open the wardrobe.', zh: '打开衣柜。' }, { en: 'Try on a dress!', zh: '试穿一条小裙子吧！' }, 'try_on'),
  bedroom_nightstand: pickLines('light_on', 'light_off'),
  mirror: pickLines('mirror', 'twirl'),
  bedroom_toybox: pickLines({ en: 'Open the toy box.', zh: '打开玩具箱。' }, 'take_out', 'games'),
  // ───────── 客厅 / 公共家具 ─────────
  tv_console: pickLines('games', 'sing', 'music_play'),
  star_curtain: pickLines('curtain_open', 'curtain_close'),
  window: pickLines('weather'),
  piggy_bank: pickLines('count_money', 'pocket_money', 'tidy_wallet'),
  star_phone: pickLines('phone_message', 'phone_call'),
  sofa: pickLines('sit', 'tea_time'),
  clock: pickLines('tell_time'),
  photo_wall: pickLines('view_photo', 'album'),
  bookshelf: pickLines('read_book', 'read'),
  // ───────── 玄关 ─────────
  'front-door': pickLines('exit', 'welcome_mat'),
  entryway_mat: pickLines('welcome_mat'),
  entryway_umbrella_rack: pickLines('weather', 'exit'),
  entryway_shoe_cabinet: pickLines('try_on', 'exit'),
  entryway_bag_rack: pickLines('try_on', 'exit'),
  town_guide_book: pickLines('checklist', 'read_book'),
  // ───────── 厨房 ─────────
  fridge: pickLines('take_food'),
  stove: pickLines('cook', 'select_recipe'),
  kitchen_chair: pickLines('sit', 'eat'),
  kitchen_chair_right: pickLines('sit', 'eat'),
  dining: pickLines('serve', 'eat'),
  // ───────── 院子 ─────────
  garden_auto_door: pickLines('auto_door', 'exit'),
  garden_pool: pickLines('pool', 'splash'),
  garden_pet_house: pickLines('pet_house_in', 'pet_play'),
  garden_bench: pickLines('sit', 'weather'),
  garden_swing: pickLines('swing', 'sit'),
  white_bunny: pickLines({ en: 'A soft white bunny!', zh: '一只软软的小白兔玩偶！' }, { en: 'Hug the white bunny!', zh: '抱抱小白兔玩偶！' }),
  garden_wish_fountain: pickLines({ en: 'Tell me your weather wish!', zh: '告诉我你的天气心愿吧！' }, 'weather'),
  garden_flower: pickLines('bloom', 'weather'),
  garden_tree: pickLines('weather', 'bloom'),
  garden_lamp: pickLines('light_on', 'light_off'),
  garden_mat: pickLines('pet_play', 'sit'),
  // ───────── 动作 / 语义兜底（按 fn / slot / kind 匹配） ─────────
  sleep_bed: pickLines('sleep', { en: 'Pull up the blanket.', zh: '拉上小被子。' }),
  sit_chair: pickLines('sit'),
  use_toilet: pickLines({ en: 'I need to use the bathroom.', zh: '我需要去卫生间。' }, { en: 'I want to go to the bathroom.', zh: '我想去卫生间。' }),
  take_bath: pickLines('bath', 'bubbles_on'),
  wash_hands: pickLines('wash_hands', 'wash_face'),
  open_fridge: pickLines('take_food'),
  cook_stove: pickLines('cook', 'select_recipe'),
  dining_table: pickLines('serve', 'eat'),
  exit_door: pickLines('exit', 'welcome_mat'),
  swim_pool: pickLines('pool', 'splash'),
  pet_house: pickLines('pet_house_in', 'pet_play'),
  wish_fountain: pickLines({ en: 'Tell me your weather wish!', zh: '告诉我你的天气心愿吧！' }, 'weather'),
  garden_deco: pickLines('bloom', 'weather'),
  shoe_cabinet: pickLines('try_on'),
  bag_rack: pickLines('try_on'),
  umbrella_rack: pickLines('weather'),
  light: pickLines('light_on', 'light_off'),
  music: pickLines('music_play'),
  curtains: pickLines('curtain_open', 'curtain_close'),
  pet_item: pickLines('pet_play', { en: "Let's play a game.", zh: '我们来玩个小游戏吧。' }),
  pet_fountain: pickLines('pet_drink'),
  tea: pickLines('tea_time'),
  dress: pickLines('try_on', { en: 'Try on a dress!', zh: '试穿一条小裙子吧！' }),
  top: pickLines('try_on'),
  bottom: pickLines('try_on'),
  outerwear: pickLines('try_on'),
  shoes: pickLines('try_on'),
  socks: pickLines('try_on'),
  gloves: pickLines('try_on'),
  crown: pickLines('try_on', 'twirl'),
  bag: pickLines('try_on', 'exit'),
  wings: pickLines('try_on', 'twirl'),
  wand: pickLines('try_on', 'games'),
  lips: pickLines('mirror', 'twirl'),
  blush: pickLines('mirror', 'twirl'),
  eyeshadow: pickLines('mirror', 'twirl'),
  plush: pickLines({ en: 'A soft teddy bear!', zh: '一只软软的毛绒熊！' }, { en: 'Hug the teddy bear!', zh: '抱抱毛绒熊！' }, 'hug'),
  ball: pickLines({ en: 'Here is the blue ball!', zh: '蓝色皮球在这里！' }, 'bounce', 'throw'),
  book: pickLines({ en: 'Open the storybook.', zh: '打开故事书。' }, 'read_book', 'read'),
  block: pickLines({ en: 'Stack the blocks!', zh: '我们来搭积木吧！' }, 'stack'),
  bed: pickLines('sleep', { en: 'Pull up the blanket.', zh: '拉上小被子。' }),
  chair: pickLines('sit'),
  table: pickLines('tea_time', 'serve'),
  lamp: pickLines('light_on', 'light_off'),
  rug: pickLines('sit', 'dance'),
  plant: pickLines('bloom', 'weather'),
  decor: pickLines('bloom', 'weather'),
  wall: pickLines('view_photo', 'album'),
  toy: pickLines('games', 'pet_play'),
};

/** 允许从家具声明动作自动派生点击句的安全意图组（排除通用 more/move/place） */
const SAFE_FURNITURE_TAP_GROUPS = new Set([
  'sleep', 'sit', 'light_on', 'light_off', 'music_play', 'read_book', 'tell_time',
  'mirror', 'twirl', 'tea_time', 'curtain_open', 'curtain_close', 'take_food', 'cook',
  'view_photo', 'album', 'bloom', 'pet_play', 'games', 'open', 'try_on', 'bath',
  'wash_hands', 'serve', 'eat', 'pool', 'exit',
]);

export interface ObjectInspection {
  readonly en: string;
  readonly zh: string;
  /** 只描述当前所见或意图，不能在按下时宣告交易或动作成功。 */
  readonly line?: Pick<SpeechVariant, 'en' | 'zh'>;
  /** 底层对象显式声明的点击语句列表（优先于注册表映射）。 */
  readonly lines?: readonly Pick<SpeechVariant, 'en' | 'zh'>[];
  /** 底层对象定义 id（内置设施 / 家具 defId / 小物品 defId / 服饰 id）。 */
  readonly defId?: string;
  /** 语义类型或槽位（如 built-in fn、furniture category、item kind/slot）。 */
  readonly kind?: string;
  readonly ownership?: 'personal' | 'public';
}

function registryTapLines(target: ObjectInspection): readonly SpokenLine[] | null {
  const defId = target.defId;
  if (defId) {
    if (OBJECT_TAP_SPEECH_LISTS[defId]) return OBJECT_TAP_SPEECH_LISTS[defId];
    if (defId.startsWith('garden_flower_')) return OBJECT_TAP_SPEECH_LISTS.garden_flower;
    if (defId.startsWith('garden_tree_')) return OBJECT_TAP_SPEECH_LISTS.garden_tree;
    if (defId.startsWith('garden_lamp_')) return OBJECT_TAP_SPEECH_LISTS.garden_lamp;
    if (defId.startsWith('garden_mat_')) return OBJECT_TAP_SPEECH_LISTS.garden_mat;
    const actions = declaredActionsOf(defId);
    if (actions?.length) {
      const safe = actions.filter((id) => SAFE_FURNITURE_TAP_GROUPS.has(id));
      if (safe.length) {
        const derived = pickLines(...safe.slice(0, 2));
        if (derived.length) return derived;
      }
    }
  }
  if (target.kind && OBJECT_TAP_SPEECH_LISTS[target.kind]) {
    return OBJECT_TAP_SPEECH_LISTS[target.kind];
  }
  return null;
}

export function inspectionLinesFor(target: ObjectInspection): readonly Pick<SpeechVariant, 'en' | 'zh'>[] {
  if (target.line) return [target.line];
  if (target.lines?.length) return target.lines;
  const fromRegistry = registryTapLines(target);
  if (fromRegistry?.length) return fromRegistry;
  return [
    target.ownership === 'public'
      ? { en: `You found it! ${target.en}.`, zh: `找到了！这是${target.zh}。` }
      : { en: `Look at my ${target.en.toLowerCase()}!`, zh: `看，这是我的${target.zh}！` },
  ];
}

export function inspectionLine(target: ObjectInspection): Pick<SpeechVariant, 'en' | 'zh'> {
  return inspectionLinesFor(target)[0];
}

export interface InteractionVoiceSource {
  /** definition id：家具种类 id / 内置设施 id / 小物品 defId；没有 definition 传 null */
  readonly defId?: string | null;
  /** definition 自己的名词（优先于附加热点名词表） */
  readonly noun?: { readonly en: string; readonly zh?: string } | null;
  /** 这次真正要执行的动作 id（= 语音组 id） */
  readonly actionId: string;
  /**
   * definition 显式声明的动作 id 列表。家具种类走 HOME_FURNITURE_ACTION_MAP，不用传；
   * 小物品 / 内置设施 / 场景专属对象没有登记在家具表里，必须由调用方显式声明，否则不绑定动作句。
   */
  readonly declaredActions?: readonly string[];
  /** 绑定在 definition / action 上的音效 id */
  readonly soundId?: string;
}

/** 语音目录里是否真的登记了这个动作语句组 */
export function hasActionSpeechGroup(groupId: string): boolean {
  return Object.prototype.hasOwnProperty.call(ACTION_SPEECH_GROUPS, groupId);
}

/** 家具动作表里这个 definition 声明了哪些动作；没登记返回 null（表示「这张表管不着它」） */
export function declaredActionsOf(defId: string): readonly string[] | null {
  const row = (HOME_FURNITURE_ACTION_MAP as Record<string, { readonly actions: readonly string[] } | undefined>)[defId];
  return row ? row.actions : null;
}

function nounOf(source: InteractionVoiceSource): { readonly en: string; readonly zh?: string } | undefined {
  if (source.noun?.en) return source.noun.zh ? { en: source.noun.en, zh: source.noun.zh } : { en: source.noun.en };
  if (!source.defId) return undefined;
  const extra = EXTRA_OBJECT_NOUNS.find((row) => row.key === source.defId);
  return extra ? { en: extra.en, zh: extra.zh } : undefined;
}

export function bindInteractionVoice(source: InteractionVoiceSource): InteractionVoiceRefs {
  const noun = nounOf(source);
  const tableActions = source.defId ? declaredActionsOf(source.defId) : null;
  const declared = tableActions ?? source.declaredActions ?? null;
  const allowed = declared !== null && declared.includes(source.actionId) && hasActionSpeechGroup(source.actionId);
  return {
    ...(noun ? { noun } : {}),
    ...(allowed ? { actionGroupId: source.actionId } : {}),
    ...(source.soundId ? { soundId: source.soundId } : {}),
  };
}
