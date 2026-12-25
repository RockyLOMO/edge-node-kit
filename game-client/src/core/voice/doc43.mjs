/**
 * 43 号新增语音（连续小镇扩展与历史方案收口）：只追加，不改任何已入库片段的 id 和文本。
 *
 * - 小镇（A3 / A4）：四个新分区、住宅和预留地块的名字、可互动景物的名字、门牌上的称呼；
 * - 居民（A4）：内容文件里登记的第一句英文问候——敲门和当面打招呼读的就是它；
 * - 找物（H13 / H22）：颜色、圆形、数椅子、摆玩具（含先示范的那一句）、五种方位，以及云朵椅和红裙子的找物句；
 * - 分餐用语（H19）。
 *
 * 句型类句子的文本和运行时同源：都按 skills.json 里的句型渲染（core/playActivities.ts 的 findQuestionLine）。
 * 词表、物品、家具、任务步骤这些内容里的名字由 common / salon / quest 模块按内容自动登记，这里不重复。
 * 只导出 registerDoc43(registry, raw)；raw 是 public/content 的 7 个 JSON 解析后的对象。
 */
import { renderPattern } from './format.mjs';
import { clipId } from './text.mjs';
import {
  APARTMENT_ENTRANCE, FIND_RELATIONS, FIND_THINGS, HOME_RESIDENTS_43, TOWN_LOTS_43, TOWN_PROPS_43, TOWN_RESIDENCES_43, TOWN_ZONES_43,
} from './tables.mjs';
import { arr, keyOf, obj, str } from './util.mjs';

/** 找物房间里「在哪一侧」的三种说法（core/playActivities.ts 的 FIND_SIDE_EN） */
const FIND_SIDES = [['left', 'on the left'], ['middle', 'in the middle'], ['right', 'on the right']];
/** 摆玩具：左 / 右 */
const PLACE_SIDES = [['left', 'left'], ['right', 'right']];
/** 数椅子：答案 1–10 */
const COUNT_MAX = 10;

/** 英文句子（中文问候不进声音包，交给设备语音） */
const isEnglish = (text) => /[A-Za-z]{2,}/.test(text) && !/[⺀-鿿]/.test(text);

export function registerDoc43(r, raw) {
  const source = obj(raw);
  const patternEn = new Map(arr(obj(source.skills).patterns).map((p) => [str(obj(p).id), str(obj(p).en)]));
  const furnitureEn = new Map(arr(obj(source.items).furniture).map((f) => [str(obj(f).id), str(obj(f).en)]));
  const itemEn = new Map(arr(obj(source.items).items).map((it) => [str(obj(it).id), str(obj(it).en)]));
  /** 句型在词表里就按它渲染；不在就用运行时同样的兜底写法（两边的文本必须一样） */
  const say = (patternId, phrases, fallback) => renderPattern(patternEn.get(patternId) || fallback, phrases);

  // ── 小镇：分区导航、建筑、门牌、景物 ──
  // 旧的四个分区在 bankAndDoc37.mjs（tw-zone-…），新的沿用同一个功能、同一种 id 写法
  const districts = r.scope('town', 'districts');
  for (const [id, text] of TOWN_ZONES_43) districts.say(`tw-zone-${id}`, text, { category: 'town', id: `tw-zone-${id}` });

  const building = r.scope('town', 'building');
  for (const [id, text] of TOWN_LOTS_43) building.say(keyOf(id), text, { category: 'town' });
  const residence = r.scope('town', 'residence');
  for (const [id, text] of TOWN_RESIDENCES_43) residence.say(keyOf(id), text, { category: 'town' });
  // 公寓六户共用一块门牌；独栋 / 双户每户一块
  residence.say('entrance', APARTMENT_ENTRANCE, { category: 'town' });
  for (const name of HOME_RESIDENTS_43) residence.say(`home-${keyOf(name)}`, `${name}'s Home`, { category: 'town' });

  const prop = r.scope('town', 'prop');
  for (const text of TOWN_PROPS_43) prop.say(clipId(text), text, { category: 'town' });

  // ── 居民的第一句英文问候（common.mjs 登记的是 ui/kit.ts 的台词，和内容里的问候不是同一句） ──
  const npcLine = r.scope('common', 'npc-line');
  for (const n of arr(obj(source.npcs).npcs)) {
    const hello = arr(obj(n).hello).map(str).find(isEnglish);
    if (hello) npcLine.say(`hello-${keyOf(str(obj(n).id))}`, hello, { category: 'npc-line' });
  }

  // ── 找物房间（H13 / H22） ──
  const sorting = r.scope('home', 'toy-sorting');
  const lower = (text) => text.toLowerCase();
  const colorWords = arr(obj(source.skills).words).filter((w) => obj(w).theme === 'color').map((w) => str(obj(w).en));
  // 颜色题只问「整间屋子里独一无二」的那种颜色：九件东西 + 云朵椅 + 红裙子里出现过的都要有
  const colors = [...new Set([...FIND_THINGS.map(([name, color]) => color), ...colorWords])];
  for (const color of colors) sorting.say(`find-color-${keyOf(color)}`, say('find_color', [color], 'Find the {a} item.'), { category: 'find' });
  sorting.say('find-round-object', say('find_round', [], 'Find the round object.'), { category: 'find' });
  sorting.say('count-chairs', say('how_many', ['chairs'], 'How many {a} are there?'), { category: 'find' });
  for (let count = 1; count <= COUNT_MAX; count++) {
    sorting.say(`count-chairs-found-${count}`, `You found ${count} ${count === 1 ? 'chair' : 'chairs'}!`, { category: 'feedback' });
  }
  // 云朵椅和红裙子是找物房间固定多放的两件（core/playActivities.ts 的 FIND_EXTRA_PROPS）
  const things = [
    ...FIND_THINGS.map(([name, color, toy]) => ({ name, color, toy })),
    { name: furnitureEn.get('cloud_chair') ?? 'Cloud Chair', toy: false },
    { name: itemEn.get('dress_red') ?? 'Red Dress', toy: false },
  ];
  for (const [side] of PLACE_SIDES) {
    // 运行时的兜底写法是 Put two toys on the left. / Put the teddy bear on the right.，这里用同一个句框渲染
    const frame = ['Put {a} on the ', side, '.'].join('');
    sorting.say(`place-two-toys-${side}`, say(`put_on_${side}`, ['two toys'], frame), { category: 'find' });
    // 先示范的那一句：把一件玩具真的摆上去，同时读这一句
    for (const { name, toy } of things) {
      if (toy) sorting.say(`place-demo-${keyOf(name)}-${side}`, say(`put_on_${side}`, [`the ${lower(name)}`], frame), { category: 'find' });
    }
  }
  for (const [relation, phrase] of FIND_RELATIONS) {
    for (const { name } of things) {
      sorting.say(`find-relation-${relation}-${clipId(name)}`, `Find the object ${phrase} the ${lower(name)}.`, { category: 'find' });
    }
  }
  // 按名字找、说在哪一侧、找到了：九件东西的句子 home.mjs 已经登记（共用同一条片段），这里补云朵椅和红裙子
  for (const { name } of things) {
    const key = clipId(name);
    const text = lower(name);
    sorting.name(`find-${key}`, `Find the ${text}.`, { category: 'find' });
    for (const [where, spot] of FIND_SIDES) sorting.name(`find-${key}-${where}`, `Find the ${text} ${spot}.`, { category: 'find' });
    sorting.name(`found-${key}`, `You found the ${text}!`, { category: 'feedback' });
  }

  // ── 分餐用语（H19）：「一个给你，一个给我」 ──
  r.scope('bakery', 'sharing').say('one-for-you-and-me', say('one_for_you_and_me', [], 'One for you and one for me.'), { category: 'sharing' });
}
