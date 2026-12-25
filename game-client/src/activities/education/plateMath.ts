import type { Game } from '../../game';
import { adaptiveLevelOf } from '../../core/education/difficulty';
import { type PlateMathKind, activityRng } from '../../core/education/playActivities';
import { generateMathTask } from '../../core/education/mathgen';
import { makeId } from '../../core/rng';
import type { RecipeDef, Tier } from '../../core/types';
import { renderFoodSVG } from '../../renderers/kitchen/food';
import { svgSpan } from '../../ui/rendering/art';
import { h } from '../../ui/dom';
import { playPanel } from './playPanel';

export function openPlateMath(game: Game, recipe: RecipeDef, toppings: string[]): void {
  let kind: PlateMathKind = 'compare';
  let tier: Tier = adaptiveLevelOf(game.s.progress.mastery, 'math_shop');
  let startedAt = Date.now();
  /** 43 号 H16：这一局的实例 id——题目从它算出，规则核心按它重新出题核对答案 */
  let roundId = '';
  const generate = () => {
    tier = adaptiveLevelOf(game.s.progress.mastery, 'math_shop');
    roundId = makeId('plates');
    const task = generateMathTask(kind, activityRng(roundId, 0), tier - 1);
    if (task.hint.kind !== 'compare' && task.hint.kind !== 'sub') throw new Error('PLATE_MATH_HINT');
    return { ...task, counts: task.hint.counts };
  };
  let task = generate();
  let remaining = task.counts[0];
  let result = '';
  const reset = () => {
    startedAt = Date.now();
    task = generate();
    remaining = task.counts[0];
    result = '';
  };
  playPanel(game, ['Count the Plates', '数一数盘子'], (panel) => {
    const compare = kind === 'compare';
    const { counts } = task;
    const question = compare ? 'Which plate has more, or are they the same?' : counts[1] === 1 ?
      'Give away one portion. How many are left?' : `Give away ${counts[1]} portions. How many are left?`;
    const check = (answer: number) => {
      const correct = (compare ? answer + 1 : answer) === task.answer;
      const outcome = result === 'retry' ? 'hinted' : 'independent';
      result = correct ? 'done' : 'retry';
      if (correct) {
        void game.do({ type: 'learning', skillIds: ['math.' + kind], outcome, label: task.label });
        void game.do({
          type: 'recordDifficulty',
          dimension: 'math_shop',
          attempt: { independent: outcome === 'independent', hintsUsed: outcome === 'independent' ? 0 : 1, elapsedSec: Math.round((Date.now() - startedAt) / 1000) },
        });
        // 43 号 H16：答对了才记结构化证据（同一局重复提交不累计）
        void game.do({
          type: 'activityEvidence',
          evidence: { instanceId: roundId, activityId: 'plates', level: tier - 1, skillId: 'math.' + kind, questionIds: [kind], answers: [task.answer], misses: outcome === 'independent' ? 0 : 1, hints: 0 },
        });
        game.speakAction(compare ? 'That is right!' : `${remaining} left.`);
      }
      panel.draw();
    };
    const plate = (count: number, en: string, zh: string, move?: (size: number) => void, limit = 0) => {
      const icon = (size: number) => {
        const art = svgSpan(renderFoodSVG(recipe, toppings, 32));
        const label = size === 10 ? panel.label('10 portions', '10 份') : null;
        return move ? h('button', {
          type: 'button', class: 'mini-tile', disabled: result === 'done' || limit < size,
          'aria-label': size === 10 ? 'Give ten / 分走十份' : 'Give one / 分走一份', onclick: () => move(size),
        }, art, label) : h('span', { class: 'mini-tile' }, art, label);
      };
      return h('section', { class: 'glass-card play-card', 'data-count': count }, panel.label(en, zh),
        h('div', { class: 'row wrap' }, ...Array.from({ length: Math.floor(count / 10) }, () => icon(10)), ...Array.from({ length: count % 10 }, () => icon(1))));
    };
    const leftToGive = counts[1] - (counts[0] - remaining);
    return [
      h('div', { class: 'row wrap play-modes' },
        panel.toggle('Compare', '比一比', () => { kind = 'compare'; reset(); panel.draw(); }, compare),
        panel.toggle('Take Away', '减一减', () => { kind = 'sub'; reset(); panel.draw(); }, !compare)),
      h('div', { class: 'row wrap' }, panel.label(question, compare ? '哪一盘更多，还是一样多？' : `分走 ${counts[1]} 份。还剩多少？`), panel.button('Listen', '听一听', () => game.speakEn(question))),
      h('div', { class: 'play-grid' }, compare ? plate(counts[0], 'Left', '左边') : plate(remaining, 'On the tray', '托盘上', (size) => {
        remaining -= size;
        game.speakAction(size === 10 ? 'Give ten.' : 'Give one.');
        panel.draw();
      }, leftToGive), compare ? plate(counts[1], 'Right', '右边') : plate(counts[0] - remaining, 'Shared', '分出去的')),
      h('div', { class: 'row wrap' }, ...(compare ? [
        panel.button('Left', '左边多', () => check(1), result === 'done'),
        panel.button('Same', '一样多', () => check(0), result === 'done'),
        panel.button('Right', '右边多', () => check(-1), result === 'done'),
      ] : [
        panel.button('Split Ten', '拆开十份', () => {
          // Move only the requested remainder from a bundle. The other portions stay on the tray.
          remaining -= leftToGive;
          game.speakAction('Give ' + leftToGive + '.');
          panel.draw();
        }, leftToGive <= 0 || leftToGive >= 10 || remaining % 10 > 0),
        ...[Math.max(0, remaining - 1), Math.max(1, remaining), remaining + 2].map((answer) => panel.button(String(answer), answer + ' 份', () => check(answer), leftToGive !== 0 || result === 'done')),
      ]), panel.button('Play Again', '再玩一次', () => { reset(); panel.draw(); })),
      result ? h('p', { role: 'status' }, result === 'done' ? panel.label('That is right!', '答对啦！') : panel.label('Count again.', '再数一数。')) : null,
    ];
  });
}
