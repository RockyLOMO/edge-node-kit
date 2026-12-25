/**
 * 造句用的小函数：数字读法、冠词、句型渲染、花束的说法。照抄 core/english.ts 和 core/garden.ts（纯 ESM，不 import 任何东西）。
 */
const ONES = [
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen',
];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

/** 0..100 的自然英语读法（twenty-one、one hundred） */
export function numberWord(n) {
  if (n < 20) return ONES[n];
  if (n === 100) return 'one hundred';
  const unit = n % 10;
  return unit ? `${TENS[Math.floor(n / 10)]}-${ONES[unit]}` : TENS[Math.floor(n / 10)];
}

/**
 * 这些名词是不可数或复数，前面不加 a / an。
 * 55/66 号服饰里裤装（shorts / pants / jeans / joggers…）、背带裤、睡衣、鞋袜等只有复数形式，
 * 放在最后这个词时不加冠词；与 core/english.ts 的 NO_ARTICLE 保持同一份词表。
 */
export const NO_ARTICLE = new Set([
  'wings', 'lips', 'cheeks', 'shoes', 'tails', 'buns', 'hair',
  'shorts', 'pants', 'trousers', 'jeans', 'leggings', 'joggers', 'chinos',
  'overalls', 'pajamas', 'tights', 'socks', 'boots', 'slippers', 'sandals',
  'flats', 'high-tops', 'janes', 'gloves', 'braids', 'curls',
]);

export function articleFor(phrase) {
  const words = phrase.trim().toLowerCase().split(/\s+/);
  if (NO_ARTICLE.has(words[words.length - 1])) return '';
  return /^[aeiou]/.test(words[0] ?? '') ? 'an' : 'a';
}

/** 把句型里的 {a} {b} {c}… {pet} {furniture} {art} {artA} 换成真实内容，返回整句 */
export function renderPattern(template, phrases, extra = {}) {
  let out = '';
  let buf = '';
  let slot = 0;
  for (let i = 0; i < template.length; ) {
    if (template[i] === '{') {
      const j = template.indexOf('}', i);
      const tok = template.slice(i + 1, j);
      i = j + 1;
      if (/^[a-h]$/.test(tok) || tok === 'pet' || tok === 'furniture') {
        out += buf;
        buf = '';
        out += phrases[slot] ?? '';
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
  return out + buf;
}

export const KIND_OF = {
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
export const kindOfSlot = (slot) => KIND_OF[slot] ?? 'dress';

/** 「N 朵红玫瑰」的英文说法（core/garden.ts 的 flowerEn） */
export const flowerEn = (spec, count) => `${count} ${spec.colorEn} ${count > 1 ? spec.plural : spec.en}`;

/** 「冠词 + 物品名」：a pink dress；没有冠词的就是物品名本身（long hair） */
export const unitOf = (en) => {
  const art = articleFor(en);
  return art ? `${art} ${en}` : en;
};
