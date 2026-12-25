import type { Game } from '../../game';
import { adaptiveLevelOf } from '../../core/education/difficulty';
import { FLOWERS, flowerEn, flowerOf } from '../../core/home/garden';
import { makeId } from '../../core/rng';
import type { FlowerId } from '../../core/types';
import { activityRng, matchesSequence, type PlayLevel } from '../../core/education/playActivities';
import { generateMathTask } from '../../core/education/mathgen';
import { renderFlowerSVG } from '../../renderers/home/flowers';
import { svgSpan } from '../../ui/rendering/art';
import { h } from '../../ui/dom';
import { availableActivity, playPanel } from './playPanel';

export function openBouquetPattern(game: Game): void {
  let level: PlayLevel = 'free';
  let target: FlowerId[] = [];
  let cue = 0;
  let slots: (FlowerId | null)[] = Array(5).fill(null);
  let selected: FlowerId | null = null;
  let status = '';
  let retried = false;
  let bound: ReturnType<typeof availableActivity>;
  let pending = false;
  /** 43 号 H16：这一局的实例 id——规律从它算出，规则核心按它重新出题核对摆出来的花 */
  let roundId = '';
  const reset = (next: PlayLevel, quest?: typeof bound) => {
    bound = quest;
    level = next;
    roundId = makeId('bouquet');
    const hint = level === 'free' ? null : generateMathTask('pattern', activityRng(quest?.questId ?? roundId, quest?.stepIndex ?? 0), level - 1).hint;
    target = hint?.kind === 'pattern' ? hint.flowers.map((id) => quest?.step.flower ?? id) : [];
    cue = hint?.kind === 'pattern' ? hint.cue : 0;
    slots = Array(target.length || 5).fill(null);
    selected = null;
    status = '';
    retried = false;
  };

  playPanel(game, ['Rainbow Bouquet', '彩虹规律花束'], (panel) => {
    const done = status === 'done' || pending;
    const offered = availableActivity(game, 'bouquet');
    const useSlot = (index: number) => {
      if (slots[index]) {
        slots[index] = null;
        game.speakAction('Take out the flower.');
      } else if (selected) {
        slots[index] = selected;
        game.speakAction('Add ' + flowerEn(flowerOf(selected)!, 1) + '.');
      }
      status = '';
      panel.draw();
    };
    return [
      !bound && game.s.settings.curriculum === 'both' ? panel.levels((next) => { reset(next); panel.draw(); }, level, adaptiveLevelOf(game.s.progress.mastery, 'mini_games')) : null,
      offered && !bound ? panel.button('Wish Round', '心愿挑战', () => { reset(offered.step.tier, offered); panel.draw(); }) : null,
      h('p', null, level === 'free' ? panel.label('Make any bouquet you like.', '插一束你喜欢的花。') : panel.label('Look at the first flowers. Continue the pattern.', '观察开头几朵花，接着摆出同样的规律。')),
      level === 'free' ? null : h('div', { class: 'play-tray row wrap', role: 'group', 'aria-label': 'Pattern / 规律示范' }, ...target.slice(0, cue).map((id) => svgSpan(renderFlowerSVG(id, 44)))),
      h('div', { class: 'row wrap', role: 'group', 'aria-label': 'Flowers / 选花' }, ...FLOWERS.map((f) => h('button', {
        type: 'button', class: 'mini-tile memory-item', 'aria-pressed': f.id === selected, disabled: done,
        onclick: () => { selected = f.id; game.speakAction(f.en); panel.draw(); },
      }, svgSpan(renderFlowerSVG(f.id, 40)), panel.label(f.en, f.zh)))),
      h('div', { class: 'play-tray row wrap', role: 'group', 'aria-label': 'Bouquet / 花束' }, ...slots.map((id, index) => {
        const f = flowerOf(id);
        return h('button', {
          type: 'button', class: 'mini-tile memory-item', disabled: done || (!id && !selected),
          'aria-label': `Slot ${index + 1} ${f?.en ?? 'empty'} / 第 ${index + 1} 位${f?.zh ?? '空位'}`, onclick: () => useSlot(index),
        }, f ? svgSpan(renderFlowerSVG(f.id, 48)) : h('span', { 'aria-hidden': 'true' }, '＋'), h('span', null, String(index + 1)));
      })),
      h('div', { class: 'row wrap' },
        panel.button('Wrap Bouquet', '包好花束', async () => {
          status = level === 'free' || matchesSequence(slots, target) ? 'done' : 'retry';
          if (status === 'done' && bound) {
            pending = true;
            panel.draw();
            const saved = await game.do({ type: 'completeActivity', questId: bound.questId, stepIndex: bound.stepIndex, mode: 'bouquet', values: slots.filter((id) => id !== null) });
            pending = false;
            status = saved ? 'done' : 'retry';
          }
          if (status === 'done') {
            if (level !== 'free' && game.s.settings.curriculum === 'both') void game.do({ type: 'learning', skillIds: ['math.pattern'], outcome: retried ? 'hinted' : 'independent', label: '花束规律' });
            // 43 号 H16：按规律真的摆对了才记结构化证据（规则核心按实例 id 重新出题核对）
            if (level !== 'free' && !bound) {
              void game.do({
                type: 'activityEvidence',
                evidence: {
                  instanceId: roundId,
                  activityId: 'bouquet',
                  level: level - 1,
                  skillId: 'math.pattern',
                  questionIds: [...new Set(target)],
                  answers: slots.filter((id): id is FlowerId => id !== null),
                  misses: retried ? 1 : 0,
                  hints: 0,
                },
              });
            }
            if (panel.body.isConnected) game.speakAction('Your bouquet is ready!');
          } else retried = true;
          if (panel.body.isConnected) panel.draw();
        }, done || (level === 'free' ? slots.every((id) => id === null) : slots.some((id) => id === null))),
        panel.button(bound ? 'Free Play' : 'Play Again', bound ? '返回自由玩' : '再玩一次', () => { reset(bound ? 'free' : level); panel.draw(); }, pending)),
      status ? h('p', { role: 'status' }, status === 'done' ? panel.label('Your bouquet is ready!', '花束做好啦！') : panel.label('Look at the pattern again.', '再看一看开头的规律。')) : null,
    ];
  });
}
