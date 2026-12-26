/**
 * 梦幻小镇（town）的语音：居民的名字和台词、魔法拼图 / 寻宝、小镇地图上的按钮。
 * 只导出 registerTown(registry)。
 */
import { FLOWERS, TOWN_MIMI_DONE, TOWN_RESIDENTS } from './tables.mjs';
import { registerStreetDialogue } from './streetDialogue.mjs';

export function registerTown(r) {
  registerStreetDialogue(r);
  const resident = r.scope('town', 'resident');
  for (const [key, en, line] of TOWN_RESIDENTS) {
    resident.name(key, en, { category: 'town' });
    resident.say(`line-${key}`, line, { category: 'town' });
  }
  // 米米兔拼好图之后的台词
  resident.say('mimi-picture-done', TOWN_MIMI_DONE, { category: 'town' });

  const puzzle = r.scope('town', 'puzzle');
  // 寻宝提示
  for (const f of FLOWERS) puzzle.say(`find-${f.id}`, `Find the ${f.colorEn} ${f.en}.`, { category: 'puzzle' });
  // 点一块拼图时读它在第几行、第几块
  for (const row of ['top', 'middle', 'bottom']) {
    for (let piece = 1; piece <= 4; piece++) puzzle.say(`hint-${row}-${piece}`, `${row} row, piece ${piece}.`, { category: 'puzzle' });
  }
  for (const count of [4, 9, 12]) puzzle.say(`complete-${count}`, `Puzzle complete! You matched ${count} pieces.`, { category: 'feedback' });
  for (const [text, category] of [
    ['Magic Puzzle', 'ui'], ['Puzzle', 'ui'], ['Treasure Hunt', 'ui'], ['See Picture', 'ui'], ['Hide Picture', 'ui'],
    ['Tap two pieces to swap them.', 'tutorial'],
    ['Swap the pieces.', 'feedback'], ['Try the picture again.', 'feedback'], ['Treasure found!', 'feedback'],
    ['Puzzle complete!', 'feedback'],
  ]) {
    puzzle.line(text, { category });
  }

  // 47 号 §3.2：一次直达被「点空地」取消时的轻提示
  const travel = r.scope('town', 'travel');
  travel.say('cancel-walk', 'Okay, maybe later.', { category: 'feedback' });

  const map = r.scope('town', 'map');
  for (const text of ['Continue Puzzle', 'Help Mimi', 'Let’s Play', 'Free Puzzle']) map.line(text, { category: 'ui' });
}
