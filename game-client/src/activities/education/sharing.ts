import type { Game } from '../../game';
import { adaptiveLevelOf } from '../../core/education/difficulty';
import { SHARING_PATTERN_ID, activityRng, givePortion, sharingComplete, sharingTargets, type PlayLevel } from '../../core/education/playActivities';
import { makeId } from '../../core/rng';
import { renderFoodSVG } from '../../renderers/kitchen/food';
import { renderNpcAvatarSVG } from '../../renderers/actor/npcs';
import { h } from '../../ui/dom';
import { svgSpan } from '../../ui/rendering/art';
import { availableActivity, playPanel } from './playPanel';
import { openPlateMath } from './plateMath';

export function openSharing(game: Game, recipeId = 'cookie', toppings: string[] = []): void {
  const recipe = game.content.recipes.get(recipeId);
  if (!recipe) return;
  let level: PlayLevel = adaptiveLevelOf(game.s.progress.mastery, 'math_shop');
  let startedAt = Date.now();
  let retries = 0;
  let alternate = false;
  let targets = sharingTargets(level, alternate);
  let plates = targets.map(() => 0);
  let status = '';
  let finished = false;
  let bound: ReturnType<typeof availableActivity>;
  let pending = false;
  /** 43 号 H16：这一局的实例 id——这一局怎么分由它决定，规则核心按它核对答案 */
  let roundId = '';
  /** 43 号 H19：这一局里两个盘子各有一份时说过「One for you and one for me.」 */
  let saidPair = false;
  const friends = ['claire', 'ethan', 'anna'].map((id) => game.content.npcs.get(id)!);
  const names = ['Claire', 'Ethan', 'Anna'];
  const reset = (next: PlayLevel, quest?: typeof bound) => {
    bound = quest;
    level = next;
    startedAt = Date.now();
    retries = 0;
    roundId = makeId('share');
    // 心愿里按任务 id 决定这一局是不是「按各自的心愿分」；自由玩按这一局的实例 id 决定
    alternate = activityRng(quest?.questId ?? roundId, quest?.stepIndex ?? 0).chance(0.5);
    targets = sharingTargets(level, alternate);
    plates = targets.map(() => 0);
    status = '';
    finished = false;
    saidPair = false;
  };
  const art = () => svgSpan(renderFoodSVG(recipe, toppings, 42));
  playPanel(game, ['Share with Friends', '朋友分餐'], (panel) => {
    const total = targets.reduce((sum, count) => sum + count, 0);
    const left = total - plates.reduce((sum, count) => sum + count, 0);
    const change = (plate: number, delta: 1 | -1) => {
      if (finished || pending) return;
      const next = givePortion(plates, total, plate, delta);
      if (next[plate] === plates[plate]) return;
      plates = next;
      status = '';
      game.speakAction(delta > 0 ? 'One for ' + names[plate] + '.' : 'Take one back.');
      // 43 号 H19：两个盘子各分到一份时，说一句真实的生活用语「One for you and one for me.」（一局只说一次）
      if (!saidPair && plates.length === 2 && plates[0] === 1 && plates[1] === 1) {
        const pattern = game.content.pattern(SHARING_PATTERN_ID);
        if (pattern) {
          saidPair = true;
          window.setTimeout(() => { if (panel.body.isConnected) game.speakAction(pattern.en); }, 700);
        }
      }
      panel.draw();
    };
    const offered = availableActivity(game, 'sharing');
    return [
      !bound ? panel.levels((next) => { reset(next); panel.draw(); }, level, adaptiveLevelOf(game.s.progress.mastery, 'math_shop')) : null,
      offered && !bound ? panel.button('Wish Round', '心愿挑战', () => { reset(offered.step.tier, offered); panel.draw(); }) : null,
      h('p', null, panel.label(level === 'free' ? 'Share any way you like.' : level === 3 ? 'Give each friend what they ask for.' : 'Give everyone the same amount.', level === 'free' ? '按自己喜欢的方式分。' : level === 3 ? '按每位朋友的心愿分点心。' : '给每位朋友一样多。')),
      h('div', { class: 'play-tray', 'data-left': left }, panel.label(left + ' left', '还剩 ' + left + ' 份'), h('div', { class: 'row wrap' }, ...Array.from({ length: left }, art))),
      h('div', { class: 'play-grid' }, ...plates.map((count, index) => h('section', { class: 'glass-card play-card', 'data-count': count },
        svgSpan(renderNpcAvatarSVG(friends[index].species, true, 48, friends[index].id)), panel.label(names[index], friends[index].name),
        level === 3 ? panel.label('I want ' + targets[index], '我想要 ' + targets[index] + ' 份') : null,
        panel.button('Give One', '分一份', () => change(index, 1), finished || left === 0),
        h('div', { class: 'row wrap' }, ...Array.from({ length: count }, () => h('button', {
          type: 'button', class: 'mini-tile', disabled: finished, 'aria-label': 'Take back / 取回一份', onclick: () => change(index, -1),
        }, art()))),
      ))),
      h('div', { class: 'row wrap' },
        panel.button('Check', '确认', async () => {
          finished = level === 'free' || sharingComplete(plates, targets);
          if (finished && bound) {
            pending = true;
            panel.draw();
            finished = await game.do({ type: 'completeActivity', questId: bound.questId, stepIndex: bound.stepIndex, mode: 'sharing', values: plates });
            pending = false;
          }
          status = finished ? 'done' : 'retry';
          if (!finished) retries += 1;
          else if (level !== 'free') {
            void game.do({
              type: 'recordDifficulty',
              dimension: 'math_shop',
              attempt: { independent: retries === 0, hintsUsed: retries, elapsedSec: Math.round((Date.now() - startedAt) / 1000) },
            });
            // 43 号 H16：按「一样多 / 各自的心愿」真实分对了，才记一条结构化证据（规则核心按这一局的实例 id 重新算目标再核对）
            if (!bound) {
              void game.do({
                type: 'activityEvidence',
                evidence: { instanceId: roundId, activityId: 'sharing', level: level - 1, skillId: 'math.share', questionIds: ['share'], answers: plates, misses: retries, hints: 0 },
              });
            }
          }
          if (panel.body.isConnected) {
            if (finished) game.speakAction('Thank you for sharing!');
            panel.draw();
          }
        }, pending || finished || left === total),
        panel.button(bound ? 'Free Play' : 'Play Again', bound ? '返回自由玩' : '再玩一次', () => { reset(bound ? 'free' : level); panel.draw(); }, pending),
        !bound && game.s.settings.curriculum === 'both' ? panel.button('Count the Plates', '数一数盘子', () => openPlateMath(game, recipe, toppings)) : null,
      ),
      status ? h('p', { role: 'status' }, status === 'done' ? panel.label('Thank you for sharing!', '谢谢你分享！') : panel.label('Count the plates again.', '再数数每个盘子。')) : null,
    ];
  });
}
