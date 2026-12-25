/**
 * 星光英语屋（english）的语音：主题标题、每张卡片的整句、和金额有关的文案。
 * 只导出 registerEnglish(registry, raw)。
 */
import { renderPattern } from './format.mjs';
import { ENGLISH_CARDS, TOPIC_TITLES } from './tables.mjs';
import { arr, keyOf, obj, str } from './util.mjs';

export function registerEnglish(r, raw) {
  const source = obj(raw);
  const wordById = new Map(arr(obj(source.skills).words).map((w) => [str(obj(w).id), str(obj(w).en)]));
  const patternById = new Map(arr(obj(source.skills).patterns).map((p) => [str(obj(p).id), obj(p)]));

  const topic = r.scope('english', 'topic');
  for (const [id, text] of TOPIC_TITLES) topic.say(keyOf(id), text, { category: 'ui' });

  // 每张卡片的整句（句型渲染或卡片自带的 line）。逻辑 id = 主题 id + 单词 id（english-card-food-cake）
  const card = r.scope('english', 'card');
  for (const [topicId, wordId, patternId, line] of ENGLISH_CARDS) {
    const en = wordById.get(wordId);
    if (en === undefined) continue;
    const pattern = patternId ? patternById.get(patternId) : undefined;
    card.say(`${keyOf(topicId)}-${keyOf(wordId)}`, pattern ? renderPattern(str(obj(pattern).en), [en]) : line, { category: 'english-room' });
  }
  // 奖励文案：金额来自 economy.json 的 englishRound（单词模式 / 短句模式各一个值）
  const round = r.scope('english', 'round');
  for (const mode of ['word', 'sentence']) {
    const coins = obj(obj(obj(source.economy).englishRound)[mode]).coins;
    const amount = Array.isArray(coins) ? coins[0] : undefined;
    if (typeof amount !== 'number') continue;
    round.say(`${mode}-did-it-yourself`, `You did it yourself! You earned ${amount} star coins.`, { category: 'feedback' });
    round.say(`${mode}-hints-used`, `Hints used. Earn ${amount} coins next round by listening without hints.`, { category: 'feedback' });
    round.say(`${mode}-earn-next`, `Earn ${amount} star coins by listening without hints.`, { category: 'ui' });
  }

  const ui = r.scope('english', 'ui');
  for (const [text, category] of [
    ['Phrases', 'ui'], ['Words', 'ui'], ['Show English', 'ui'], ['Chinese Hint', 'ui'],
    ['Listen, choose, and say it with us.', 'tutorial'], ['Listen and choose.', 'tutorial'],
    ['Listen and choose a picture.', 'tutorial'], ['Tap Listen to hear the question.', 'tutorial'],
    ['Listen first, or show the English words.', 'feedback'], ['Try again. You can listen or ask for a hint.', 'feedback'],
    ['Well done! Say it with us.', 'feedback'],
    ['The sound did not play. Read the words and choose.', 'feedback'],
    ['Round complete! Listen without hints next time to earn star coins.', 'feedback'],
    ['Progress could not be saved. Choose again to retry.', 'feedback'],
  ]) {
    ui.line(text, { category });
  }
}
