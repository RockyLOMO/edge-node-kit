import type { Game } from '../../game';
import { adaptiveLevelOf } from '../../core/education/difficulty';
import { generateMathTask } from '../../core/education/mathgen';
import { activityRng } from '../../core/education/playActivities';
import { makeId } from '../../core/rng';
import { type Tier } from '../../core/types';
import { clockFaceText, teaClockKey, teaClockQuestion } from '../../core/voice/clock.mjs';
import { h, svgNode } from '../../ui/dom';
import { renderClockFaceSVG } from '../../renderers/clock/clockFace';
import { playPanel } from './playPanel';

// 钟面画法和收银台的钟面题共用一份（renderers/clockFace.ts）
const clockFace = (minutes: number): Element => svgNode(renderClockFaceSVG(minutes));

export function openTeaClock(game: Game): void {
  if (game.s.settings.curriculum !== 'both') return;
  let tier: Tier = adaptiveLevelOf(game.s.progress.mastery, 'mini_games');
  let startedAt = Date.now();
  /** 43 号 H16：这一局的实例 id——题目和选项都从它重新算出，规则核心按它核对答案 */
  let roundId = '';
  let target: number;
  let options: number[];
  let done: boolean;
  let retried: boolean;
  const reset = () => {
    tier = adaptiveLevelOf(game.s.progress.mastery, 'mini_games');
    startedAt = Date.now();
    roundId = makeId('clock');
    const roundRng = activityRng(roundId, 0);
    target = generateMathTask('time', roundRng, tier - 1).answer;
    options = roundRng.shuffle([target, (target + 60) % 720, (target + (tier === 1 ? 120 : tier === 2 ? 30 : 15)) % 720]);
    done = false;
    retried = false;
  };
  reset();
  // 钟面上的时间、题干和答句的英文、它们的逻辑语音 id 都在 core/voice/clock.mjs 里，和语音目录共用一份。
  // 题干和答句按逻辑语音 id 点播（garden-tea-clock-question-01-10 / garden-tea-clock-answer-01-10），不按文本查，
  // 免得和小屋挂钟的 It is 1 10. 串音（两句话按文本生成的片段 id 是同一个）
  const speechId = (part: 'question' | 'answer') => `garden-tea-clock-${teaClockKey(part, target)}`;
  playPanel(game, ['Tea Time', '茶会时间'], (panel) => {
    const time = clockFaceText(target);
    const question = teaClockQuestion(target);
    return [
      h('div', { class: 'row wrap' }, panel.label(question, `哪张钟面显示 ${time}？`), panel.button('Listen', '听一听', () => game.speakSpeech(speechId('question')))),
      h('div', { class: 'row wrap' }, ...options.map((minutes, index) => h('button', {
        type: 'button', class: 'mini-tile memory-item', 'data-time': clockFaceText(minutes),
        'aria-label': `Clock ${index + 1}, ${clockFaceText(minutes)} / 钟面 ${index + 1}`, disabled: done,
        onclick: () => {
          done = minutes === target;
          if (done) {
            game.speakActionSpeech(speechId('answer'));
            void game.do({ type: 'learning', skillIds: ['math.time'], outcome: retried ? 'hinted' : 'independent', label: '认识钟面' });
            void game.do({
              type: 'recordDifficulty',
              dimension: 'mini_games',
              attempt: { independent: !retried, hintsUsed: retried ? 1 : 0, elapsedSec: Math.round((Date.now() - startedAt) / 1000) },
            });
            // 43 号 H16：结构化学习证据——题目 math.time，答案是孩子选中的那张钟面
            void game.do({
              type: 'activityEvidence',
              evidence: { instanceId: roundId, activityId: 'clock', level: tier - 1, skillId: 'math.time', questionIds: ['time'], answers: [minutes], misses: retried ? 1 : 0, hints: 0 },
            });
          } else retried = true;
          panel.draw();
        },
      }, clockFace(minutes)))),
      panel.button('Play Again', '再玩一次', () => { reset(); panel.draw(); }),
      done || retried ? h('p', { role: 'status' }, done ? panel.label('It is tea time!', '到茶会时间啦！') : panel.label('Try again.', '再看一看钟面。')) : null,
    ];
  });
}
