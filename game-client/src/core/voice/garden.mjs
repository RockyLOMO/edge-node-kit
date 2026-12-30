/**
 * 魔法花园（garden）的语音：花、花束订单、彩虹规律花束、茶会时间。
 * 只导出 registerGarden(registry, raw)。
 */
import { teaClockAnswer, teaClockKey, teaClockQuestion } from './clock.mjs';
import { flowerEn, renderPattern } from './format.mjs';
import { POLLINATOR_LINES } from './pollinator.mjs';
import { FLOWERS } from './tables.mjs';
import { arr, obj, str } from './util.mjs';

export function registerGarden(r, raw) {
  const source = obj(raw);
  const gardenPick = arr(obj(source.skills).patterns).find((p) => str(obj(p).id) === 'garden_pick');

  const flower = r.scope('garden', 'flower');
  for (const f of FLOWERS) flower.name(f.id, f.en, { category: 'garden' });

  // ── 花束订单：单色花束（第一批）+ 双色花束（第二批） ──
  const bouquet = r.scope('garden', 'bouquet');
  for (const f of FLOWERS) {
    for (let count = 2; count <= 4; count++) bouquet.say(`${f.id}-${count}`, `I want ${flowerEn(f, count)}, please!`, { category: 'garden' });
  }
  for (const a of FLOWERS) {
    for (let countA = 2; countA <= 6; countA++) {
      for (const b of FLOWERS) {
        if (b.id === a.id) continue;
        for (let countB = 2; countB <= 5; countB++) {
          const first = flowerEn(a, countA);
          const second = flowerEn(b, countB);
          bouquet.say(
            `${a.id}-${countA}-and-${b.id}-${countB}`,
            gardenPick ? renderPattern(str(obj(gardenPick).en), [first, second]) : `I want ${first} and ${second}, please!`,
            { category: 'garden', tier: 2 },
          );
        }
      }
    }
  }

  // ── 彩虹规律花束 ──
  const pattern = r.scope('garden', 'bouquet-pattern');
  pattern.say('take-out', 'Take out the flower.', { category: 'bouquet' });
  for (const f of FLOWERS) pattern.say(`add-${f.id}`, `Add ${flowerEn(f, 1)}.`, { category: 'bouquet' });
  for (const [text, category] of [
    ['Rainbow Bouquet', 'ui'], ['Wrap Bouquet', 'ui'],
    ['Make any bouquet you like.', 'tutorial'], ['Look at the first flowers. Continue the pattern.', 'tutorial'],
    ['Your bouquet is ready!', 'feedback'], ['Look at the pattern again.', 'feedback'],
  ]) {
    pattern.line(text, { category });
  }

  // ── 茶会时间：钟面时间 = 1..12 点 × 0/5/10/…/55 分。题干和答句的逻辑 id 各自独立 ──
  // garden-tea-clock-question-01-10 → which-clock-shows-1-10；garden-tea-clock-answer-01-10 → it-is-1-10
  const tea = r.scope('garden', 'tea-clock');
  for (let hour = 1; hour <= 12; hour++) {
    for (const minute of [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55]) {
      const minutes = (hour - 1) * 60 + minute;
      tea.say(teaClockKey('question', minutes), teaClockQuestion(minutes), { category: 'clock' });
      tea.say(teaClockKey('answer', minutes), teaClockAnswer(minutes), { category: 'clock' });
    }
  }
  for (const [text, category] of [['Tea Time', 'ui'], ['It is tea time!', 'feedback'], ['Try again.', 'feedback']]) tea.line(text, { category });

  // ── 种花、页签 ──
  const planting = r.scope('garden', 'planting');
  planting.line('Pick seeds and tap a flower bed.', { category: 'tutorial' });
  const tab = r.scope('garden', 'tab');
  for (const text of ['Flower Beds', 'Bouquet Stand']) tab.line(text, { category: 'tab' });

  // ── 花间蜜蜂 / 蝴蝶点选朗读（小屋院子与小镇共用，按逻辑语音 id 点播） ──
  const pollinator = r.scope('garden', 'pollinator');
  for (const lines of Object.values(POLLINATOR_LINES)) {
    for (const line of lines) pollinator.say(line.id, line.en, { id: line.clipId, category: 'garden' });
  }
}
