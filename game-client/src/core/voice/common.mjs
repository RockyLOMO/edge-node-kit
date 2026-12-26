/**
 * 各工程通用的语音：内容里的名字（词表、物品、家具、食谱、顶料、小伙伴、居民）、数字和句框、外壳的固定文案。
 * 只导出 registerCommon(registry, raw)；raw 是 public/content 的 7 个 JSON 解析后的对象。
 */
import phrases from './spoken-phrases.mjs';
import { numberWord } from './format.mjs';
import { NPC_LINES, SCENE_TITLES } from './tables.mjs';
import { arr, keyOf, obj, str, voiceKeyOf } from './util.mjs';

export function registerCommon(r, raw) {
  const source = obj(raw);
  const items = arr(obj(source.items).items);
  const furniture = arr(obj(source.items).furniture);
  const words = arr(obj(source.skills).words);
  const recipes = arr(obj(source.recipes).recipes);
  const ingredients = arr(obj(source.recipes).ingredients);
  const npcs = arr(obj(source.npcs).npcs);

  // ── 内容里的名字。词表的文件名用 word.id（"magic wand" → wand），物品和家具用英文名；这些是最早入库的 344 段，规则不能变 ──
  const word = r.scope('common', 'word');
  for (const w of words) word.name(keyOf(str(obj(w).id)), str(obj(w).en), { category: 'word', id: voiceKeyOf(str(obj(w).id)) });
  const item = r.scope('common', 'item');
  for (const it of items) {
    const en = str(obj(it).en);
    if (en.trim()) item.name(keyOf(str(obj(it).id)), en, { category: 'item', id: voiceKeyOf(en) });
  }
  const furnishing = r.scope('common', 'furniture');
  furnishing.name('television', 'Television', { category: 'furniture', id: 'television' });
  furnishing.line('Your home is ready!', { category: 'furniture' });
  furnishing.line('Tap a place to hear its name.', { category: 'furniture' });
  furnishing.line('Recommended Layout', { category: 'furniture' });
  for (const f of furniture) {
    const en = str(obj(f).en);
    if (en.trim()) furnishing.name(keyOf(str(obj(f).id)), en, { category: 'furniture', id: voiceKeyOf(en) });
  }
  const recipe = r.scope('common', 'recipe');
  for (const rec of recipes) recipe.name(keyOf(str(obj(rec).id)), str(obj(rec).en), { category: 'recipe' });
  const ingredient = r.scope('common', 'ingredient');
  for (const ing of ingredients) ingredient.name(keyOf(str(obj(ing).id)), str(obj(ing).en), { category: 'ingredient' });
  const pet = r.scope('common', 'pet');
  for (const p of arr(obj(source.scenes).pets)) pet.name(keyOf(str(obj(p).id)), str(obj(p).en), { category: 'pet' });
  const petAction = r.scope('common', 'pet-action');
  for (const a of arr(obj(source.scenes).petActions)) petAction.name(keyOf(str(obj(a).id)), str(obj(a).en), { category: 'pet-action' });
  const npc = r.scope('common', 'npc');
  const stories = r.scope('town74', 'resident');
  for (const n of npcs) {
    if (!['human', 'princess'].includes(obj(n).species)) continue;
    arr(obj(n).story).forEach((beat, i) => {
      const en = str(obj(beat).en);
      if (en) stories.say(keyOf(str(obj(n).id)) + '-' + (i + 1), en, { category: 'npc', tier: 2 });
    });
  }
  for (const n of npcs) npc.name(keyOf(str(obj(n).id)), str(obj(n).en), { category: 'npc' });

  // ── 14 句固定短语（core/spoken-phrases.mjs）：照顾小伙伴、开关灯、小伙伴待在地板上 ──
  const petCare = r.scope('common', 'phrase');
  for (const phrase of phrases) petCare.line(phrase, { category: 'phrase' });

  // ── 数字、运算词、句框（拼句片段） ──
  const number = r.scope('common', 'number');
  for (let n = 0; n <= 100; n++) {
    number.piece(String(n), `num-${n}`, numberWord(n), { category: 'number' });
    number.piece(`${n}-question`, `num-${n}-q`, `${numberWord(n)}?`, { category: 'number' });
  }
  const math = r.scope('common', 'math');
  math.piece('plus', 'op-plus', 'plus', { category: 'fragment' });
  math.piece('minus', 'op-minus', 'minus', { category: 'fragment' });
  math.piece('question', 'fr-what-is', 'What is', { category: 'fragment' });
  const reward = r.scope('common', 'reward');
  reward.piece('earned', 'fr-you-earned', 'You earned', { category: 'fragment' });
  reward.piece('coins', 'fr-coins', 'coins.', { category: 'fragment' });

  // ── 场景标题 ──
  const title = r.scope('common', 'scene-title');
  for (const [sceneId, text] of SCENE_TITLES) title.say(sceneId, text, { category: 'scene-title' });

  // ── 外壳的固定英文：回到小镇、通用按钮、奖励弹窗的标题、居民对话 ──
  const ui = r.scope('common', 'ui');
  for (const [text, category] of [
    ['Town', 'ui'],
    ['Listen', 'ui'], ['Listen Again', 'ui'], ['Close', 'ui'], ['Play Again', 'ui'], ['Free Play', 'ui'],
    ['Wish Round', 'ui'], ['Check', 'ui'], ['OK', 'ui'], ['Show Words', 'ui'], ['Next', 'ui'],
    ['Goodbye!', 'ui'], ['Later', 'ui'], ['Great!', 'ui'], ['Play Challenges', 'ui'],
    ['Task complete!', 'feedback'], ['New milestone!', 'feedback'], ['New sticker!', 'feedback'],
  ]) {
    ui.line(text, { category });
  }
  const npcLine = r.scope('common', 'npc-line');
  for (const n of npcs) {
    const id = str(obj(n).id);
    npcLine.say(keyOf(id), NPC_LINES[id] ?? `Hello, I am ${str(obj(n).en)}. Nice to meet you!`, { category: 'npc-line' });
  }

  // ── 句框：美妆间的多件心愿和甜品屋的点单共用 ──
  const frame = r.scope('common', 'frame');
  frame.piece('and', 'fr-and', 'and', { category: 'fragment', tier: 2 });
  frame.piece('can-i-have', 'fr-can-i-have', 'Can I have', { category: 'fragment', tier: 2 });
}
