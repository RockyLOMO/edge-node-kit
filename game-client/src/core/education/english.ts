/**
 * 英语愿望句生成：用真实的穿搭目标填入句型，顺便得到需要练习的词。
 * 中文提示始终可用；听不懂只会重复或缩小选项，不扣奖励。
 */
import type { Content } from '../content';
import type { Rng } from '../rng';
import type { EnglishPart, EnglishTarget, EnglishWish, PatternDef, PetKind } from '../types';
import { normalizeText } from '../voice/text.mjs';

/** Keep the exact requested articles. Only offer distractors distinguishable by ear. */
export function listeningChoices<T extends { en: string; slot: string }>(
  targets: readonly T[], available: readonly T[], rng: Pick<Rng, 'shuffle'>, limit = 6,
): T[] {
  const choices = [...targets];
  const slots = new Set(targets.map(item => item.slot));
  const spoken = new Set(targets.map(item => normalizeText(item.en)));
  for (const item of rng.shuffle(available.filter(item => slots.has(item.slot)))) {
    if (choices.length >= limit) break;
    const name = normalizeText(item.en);
    if (!name || spoken.has(name)) continue;
    spoken.add(name);
    choices.push(item);
  }
  return rng.shuffle(choices);
}

/**
 * 这些名词是不可数或复数，前面不加 a / an。
 * 55/66 号服饰里裤装（shorts / pants / jeans / joggers…）、背带裤、睡衣、鞋袜等只有复数形式，
 * 放在最后这个词时不加冠词；与 core/voice/format.mjs 的 NO_ARTICLE 保持同一份词表。
 */
const NO_ARTICLE = new Set([
  'wings', 'lips', 'cheeks', 'shoes', 'tails', 'buns', 'hair',
  'shorts', 'pants', 'trousers', 'jeans', 'leggings', 'joggers', 'chinos',
  'overalls', 'pajamas', 'tights', 'socks', 'boots', 'slippers', 'sandals',
  'flats', 'high-tops', 'janes', 'gloves', 'braids', 'curls',
]);

export function articleFor(phrase: string): '' | 'a' | 'an' {
  const words = phrase.trim().toLowerCase().split(/\s+/);
  if (NO_ARTICLE.has(words[words.length - 1])) return '';
  return /^[aeiou]/.test(words[0] ?? '') ? 'an' : 'a';
}

/** 把句型里的 {a} {b} {c}… {pet} {furniture} 换成真实内容，同时标出哪些片段是关键词 */
export function renderPattern(pattern: PatternDef, phrases: string[], extra: Record<string, string> = {}): { sentence: string; parts: EnglishPart[] } {
  const parts: EnglishPart[] = [];
  let buf = '';
  let slot = 0;
  const push = (text: string, key: boolean) => {
    if (!text) return;
    const last = parts[parts.length - 1];
    if (last && last.key === key) last.text += text;
    else parts.push({ text, key });
  };
  const template = pattern.en;
  for (let i = 0; i < template.length; ) {
    if (template[i] === '{') {
      const j = template.indexOf('}', i);
      const tok = template.slice(i + 1, j);
      i = j + 1;
      if (/^[a-h]$/.test(tok) || tok === 'pet' || tok === 'furniture') {
        push(buf, false);
        buf = '';
        push(phrases[slot] ?? '', true);
        slot++;
      } else if (tok === 'art' || tok === 'artA') {
        const art = articleFor(phrases[slot] ?? '');
        if (!art) {
          // 没有冠词时连同后面的空格一起省掉
          if (template[i] === ' ') i++;
          continue;
        }
        buf += tok === 'artA' ? art[0].toUpperCase() + art.slice(1) : art;
      } else if (typeof extra[tok] === 'string') {
        buf += extra[tok];
      } else {
        buf += tok;
      }
    } else {
      buf += template[i];
      i++;
    }
  }
  push(buf, false);
  return { sentence: parts.map((p) => p.text).join(''), parts };
}

export function fillZh(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (m, key: string) => values[key] ?? m);
}

const KIND_OF: Record<string, string> = {
  dress: 'dress',
  shoes: 'shoes',
  lips: 'makeup',
  blush: 'makeup',
  eyeshadow: 'makeup',
  crown: 'accessory',
  bag: 'accessory',
  wings: 'accessory',
  wand: 'accessory',
  hairStyle: 'hair',
  hairColor: 'hair',
};

export function englishSkillIds(itemId: string, content: Content): string[] {
  const item = content.item(itemId);
  if (!item) return [];
  return item.words.map((w) => `en.word.${w}`);
}

/** 中文提示里的占位符：第 1 件是 {a}，第 2 件是 {b}，第 3 件是 {c}…… */
const SLOT_LETTERS = 'abcdefgh';

/** 换装心愿会涉及的那几类东西：句型的 kinds 只要和它们对得上，就可能被心愿生成器抽到（内容审计按它统计句型是否真的被用到） */
export const WISH_KINDS: readonly string[] = [...new Set(Object.values(KIND_OF))];

/** 没有合适句型时（比如一次要四样东西）把目标并成一句话：I want {art} {a}, {art} {b} and {art} {c}! */
function joinAll(count: number): PatternDef {
  const slots = Array.from({ length: Math.min(count, SLOT_LETTERS.length) }, (_, i) => SLOT_LETTERS[i]);
  const list = slots.map((letter) => `{art} {${letter}}`);
  const en = count === 1 ? `I want ${list[0]}!` : `I want ${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}!`;
  return { id: 'wantall', en, zh: `我想要${slots.map((letter) => `{${letter}}`).join('、')}！`, slots: count };
}

/**
 * 根据目标物品生成一句英文愿望。几件东西就念全几件，中文提示和英文一一对应。
 * （以前句型最多只有两样，三件的心愿只念前两件，中文提示还和英文对不上。）
 */
export function makeEnglishWish(targets: EnglishTarget[], rng: { pick: <T>(a: readonly T[]) => T }, content: Content): EnglishWish {
  const patterns = content.raw.skills.patterns;
  let candidates = patterns.filter(
    (p) =>
      p.slots === targets.length &&
      p.id !== 'putpet' &&
      (!p.kinds || targets.every((t) => p.kinds!.includes(KIND_OF[t.slot] ?? 'dress'))) &&
      !(p.id === 'look' && targets.some((t) => !articleFor(t.en))),
  );
  if (!candidates.length) {
    // 这个数量下没有句型的类别限制能对上：退回到同样数量的所有句型；连这个数量的句型都没有就把目标并成一句
    const sameSize = patterns.filter((p) => p.slots === targets.length && p.id !== 'putpet' && p.id !== 'look' && !p.kinds?.includes('english-room'));
    candidates = sameSize.length ? sameSize : [joinAll(targets.length)];
  }
  const pattern = rng.pick(candidates);
  const { sentence, parts } = renderPattern(pattern, targets.map((t) => t.en));
  const zh = fillZh(
    pattern.zh,
    Object.fromEntries(targets.map((t, i) => [SLOT_LETTERS[i], t.zh])),
  );
  const skillIds = Array.from(new Set(targets.flatMap((t) => englishSkillIds(t.itemId, content))));
  return { patternId: pattern.id, sentence, parts, zh, targets, skillIds };
}

/**
 * 43 号 H12：主角自己的换装心愿要说的一句英文指令。
 * 一件用「Wear the …!」，两件用「Put on … and … for the party!」——句型和每件衣物的拼句片段都是语音目录里已有的，
 * 不另造新句式；中文提示和英文一一对应。
 */
export function selfDressLine(targets: EnglishTarget[], content: Content): EnglishWish {
  const wanted = targets.length === 1 ? ['wear'] : targets.length === 2 ? ['party'] : [];
  const pattern = content.raw.skills.patterns.find((p) => wanted.includes(p.id) && p.slots === targets.length) ?? joinAll(targets.length);
  const { sentence, parts } = renderPattern(pattern, targets.map((t) => t.en));
  const zh = fillZh(pattern.zh, Object.fromEntries(targets.map((t, i) => [SLOT_LETTERS[i], t.zh])));
  const skillIds = Array.from(new Set(targets.flatMap((t) => englishSkillIds(t.itemId, content))));
  return { patternId: pattern.id, sentence, parts, zh, targets, skillIds };
}

/** 方位介词小任务：Put the cat on the bed! */
export function prepositionLine(
  petKind: PetKind,
  petName: string,
  furnitureEn: string,
  furnitureZh: string,
  relation: 'on' | 'under',
  content: Content,
): EnglishWish {
  const petWord = content.word(petKind) ?? { en: petKind, zh: petName };
  const pattern: PatternDef = {
    id: 'putpet',
    en: 'Put the {pet} {prep} the {furniture}!',
    zh: '把{petZh}放到{furnitureZh}{prepZh}！',
    slots: 0,
  };
  const { sentence, parts } = renderPattern(pattern, [petWord.en, furnitureEn], { prep: relation });
  const zh = `把${petName}放到${furnitureZh}${relation === 'on' ? '上' : '下面'}！`;
  const furnitureWords = content.raw.items.furniture.find((f) => f.en === furnitureEn)?.words ?? [];
  const skillIds = [`en.word.${relation}`, `en.word.${petKind}`, ...furnitureWords.map((w) => `en.word.${w}`)];
  return {
    patternId: 'putpet',
    sentence,
    parts,
    zh,
    targets: [],
    skillIds: Array.from(new Set(skillIds.filter((id) => content.word(id.slice('en.word.'.length))))),
  };
}
