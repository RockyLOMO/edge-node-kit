/**
 * 闪耀美妆衣帽间（salon）的语音：客人的英文心愿（单件、任务里写死的两件）、多件心愿的拼句片段、搭配记忆。
 * 只导出 registerSalon(registry, raw)。
 */
import { articleFor, kindOfSlot, renderPattern, unitOf } from './format.mjs';
import { ITEM_CATEGORIES } from './tables.mjs';
import { clipId } from './text.mjs';
import { arr, keyOf, obj, str } from './util.mjs';

export function registerSalon(r, raw) {
  const source = obj(raw);
  const items = arr(obj(source.items).items);
  const patterns = arr(obj(source.skills).patterns);
  const quests = arr(obj(source.quests).templates);
  const wish = r.scope('salon', 'wish');

  /** 这个数量的目标能用哪些句型（core/english.ts 的 makeEnglishWish 挑句型的规则） */
  const candidatePatterns = (targets) => {
    const list = patterns.filter(
      (p) =>
        obj(p).slots === targets.length &&
        str(obj(p).id) !== 'putpet' &&
        (!obj(p).kinds || targets.every((t) => arr(obj(p).kinds).includes(kindOfSlot(t.slot)))) &&
        !(str(obj(p).id) === 'look' && targets.some((t) => !articleFor(t.en))),
    );
    if (list.length) return list;
    const sameSize = patterns.filter(
      (p) => obj(p).slots === targets.length && str(obj(p).id) !== 'putpet' && str(obj(p).id) !== 'look' && !arr(obj(p).kinds).includes('english-room'),
    );
    if (sameSize.length) return sameSize;
    // 连这个数量的句型都没有：把目标并成一句（I want {art} {a}, {art} {b} and {art} {c}!）
    const letters = 'abcdefgh';
    const slots = Array.from({ length: Math.min(targets.length, letters.length) }, (_, i) => `{art} {${letters[i]}}`);
    return [{
      id: 'wantall',
      en: targets.length === 1 ? `I want ${slots[0]}!` : `I want ${slots.slice(0, -1).join(', ')} and ${slots[slots.length - 1]}!`,
    }];
  };

  // 单件：任何一件非「无」物品（临时客人和心愿板都能点到），按它所属的类别挑句型。
  // 逻辑 id = 句型 id + 物品 id（salon-wish-want-dress_pink）；参数用的是业务上的稳定键，不是数组下标。
  const wishPool = [];
  const seenWish = new Set();
  for (const it of items) {
    const slot = str(obj(it).slot);
    const en = str(obj(it).en);
    if (!en || obj(it).none || slot === 'petAcc' || seenWish.has(en.toLowerCase())) continue;
    seenWish.add(en.toLowerCase());
    wishPool.push({ id: str(obj(it).id), slot, en });
  }
  for (const target of wishPool) {
    for (const p of candidatePatterns([{ slot: target.slot, en: target.en }])) {
      wish.say(`${str(obj(p).id)}-${keyOf(target.id)}`, renderPattern(str(obj(p).en), [target.en]), { category: 'salon-wish', tier: 1 });
    }
  }
  // 任务里写死了两件东西的心愿（wish_p2_pet_outfit / wish_p2_color_outfit）
  const itemById = new Map(items.map((it) => [str(obj(it).id), obj(it)]));
  for (const t of quests) {
    for (const step of arr(obj(t).steps)) {
      if (obj(step).type !== 'dress') continue;
      const refs = arr(obj(step).items);
      if (refs.length < 2 || refs.some((ref) => typeof ref !== 'string' || ref.startsWith('$'))) continue;
      const targets = refs.map((ref) => itemById.get(ref)).filter(Boolean).map((it) => ({ slot: str(obj(it).slot), en: str(obj(it).en) }));
      if (targets.length !== refs.length) continue;
      const ids = refs.map((ref) => keyOf(String(ref)));
      for (const p of candidatePatterns(targets)) {
        wish.say(`${str(obj(p).id)}-${ids.join('-and-')}`, renderPattern(str(obj(p).en), targets.map((t) => t.en)), { category: 'salon-wish', tier: 2 });
      }
    }
  }

  // ── 多件心愿（两件 / 三件）：句框 + 「冠词 + 物品名」片段 ──
  // 106 件物品 × 6 个两件句型、× 2 个三件句型，穷举整句会爆炸，所以拆成「句型里写死的那几个词」+「冠词 + 物品名」两种片段。
  // 结尾的 ! / ? 和列表中间的逗号不能单独做片段（合成出来太短，生成脚本会判失败），
  // 所以它们跟着相邻的那件物品走：这样几段拼起来正好就是原句，一个字都不多、一个字都不少。
  const piece = (key, id, text) => wish.piece(key, id, text, { category: 'salon-wish', tier: 2 }).clips[0];
  r.shared.wish = {
    frames: {
      giveMe: piece('frame-please-give-me', 'fr-wish-please-give-me', 'Please give me'),
      lookAtMy: piece('frame-look-at-my', 'fr-wish-look-at-my', 'Look at my'),
      wouldLike: piece('frame-i-would-like', 'fr-wish-i-would-like', 'I would like'),
      putOn: piece('frame-put-on', 'fr-wish-put-on', 'Put on'),
      iWant: piece('frame-i-want', 'fr-wish-i-want', 'I want'),
      partyIWant: piece('frame-for-the-party-i-want', 'fr-wish-for-the-party-i-want', 'For the party I want'),
      andMy: piece('frame-and-my', 'fr-wish-and-my', 'and my'),
      pleaseDot: piece('frame-please', 'fr-wish-please-dot', 'please.'),
      forTheParty: piece('frame-for-the-party', 'fr-wish-for-the-party', 'for the party!'),
      forTheGardenParty: piece('frame-for-the-garden-party', 'fr-wish-for-the-garden-party', 'for the garden party!'),
      // 句框和点单共用的 and / Can I have 在 common.mjs 里登记
      and: 'fr-and',
      canIHave: 'fr-can-i-have',
    },
    items: [],
  };
  for (const { slot, en } of wishPool) {
    const key = clipId(en);
    const hasArticle = articleFor(en) !== '';
    const unit = unitOf(en);
    // 没有冠词的物品（头发、翅膀、鞋子……）直接用物品那一条，不另外做片段：plain / bang 留空，拼句规则按物品名去找
    const item = { en, unit, comma: piece(`unit-comma-${key}`, `fr-wish-comma-${key}`, `${unit},`) };
    if (hasArticle) item.plain = piece(`unit-${key}`, `fr-wish-a-${key}`, unit);
    // 最后一位：临时客人的池子里没有发型（scenes/salon.ts makeLocalCustomer），wish_full_look 里发型也永远排第一，
    // 所以发型用不到结尾标点这两组片段
    if (slot !== 'hairStyle') {
      item.bangBare = piece(`unit-bare-bang-${key}`, `fr-wish-bang-${key}`, `${en}!`);
      item.ask = piece(`unit-ask-${key}`, `fr-wish-ask-${key}`, `${en}?`);
      if (hasArticle) item.bang = piece(`unit-bang-${key}`, `fr-wish-a-bang-${key}`, `${unit}!`);
    }
    r.shared.wish.items.push(item);
  }

  // ── 搭配记忆、衣帽间里的固定文案 ──
  const memory = r.scope('salon', 'outfit-memory');
  for (const [text, category] of [
    ['Outfit Memory', 'ui'], ['I Remember', 'ui'], ['See Again', 'ui'], ['Check Outfit', 'ui'], ['Save Outfit', 'ui'],
    ['Remember this outfit.', 'tutorial'], ['Dress your friend.', 'tutorial'],
    ['Choose items you own to save an outfit.', 'tutorial'],
    ['Try another item.', 'feedback'], ['The outfits match!', 'feedback'], ['Outfit saved.', 'feedback'],
  ]) {
    memory.line(text, { category });
  }
  const ui = r.scope('salon', 'ui');
  for (const [text, category] of [['Me', 'ui'], ['Pet', 'ui'], ['Click an item to dress up!', 'ui'], ['Thank you! I love it!', 'feedback']]) ui.line(text, { category });
  const tab = r.scope('salon', 'tab');
  for (const text of ITEM_CATEGORIES) tab.line(text, { category: 'tab' });
  for (const text of ['Dress Up', 'Help a Guest', 'Fashion Show', 'Take a Photo']) tab.line(text, { category: 'tab' });
}
