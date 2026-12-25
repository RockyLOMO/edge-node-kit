import type { Game } from '../../game';
import type { Tier } from '../../core/types';
import { adaptiveLevelOf } from '../../core/education/difficulty';
import { activityRng, pairDeck, petRoute, routeNeighbors } from '../../core/education/playActivities';
import { makeId } from '../../core/rng';
import { renderPetSVG } from '../../renderers/actor/pets';
import { artNode, svgSpan } from '../../ui/rendering/art';
import { h } from '../../ui/dom';
import { availableActivity, playPanel } from '../education/playPanel';

const TOYS = [
  ['furn.teddy', 'Teddy Bear', '小熊玩偶'], ['item.petacc_bow', 'Bow', '蝴蝶结'],
  ['furn.toy_phone', 'Toy Phone', '玩具电话'], ['furn.flower', 'Flower', '花朵'],
  ['furn.toy_kitchen', 'Toy Kitchen', '玩具厨房'], ['furn.plant', 'Plant', '盆栽'],
] as const;
export type PetPlayMode = 'pairs' | 'give' | 'route';

export function openPetPlay(game: Game, onClose?: () => void, initialMode: PetPlayMode = 'pairs'): void {
  const def = game.content.petDef(game.s.pet.kind);
  if (!def || !game.s.pet.unlockedActions.includes('play')) return;
  let mode: PetPlayMode = initialMode;
  let tier: Tier = adaptiveLevelOf(game.s.progress.mastery, 'mini_games');
  let startedAt = Date.now();
  let flipTimer: number | null = null;
  let retries = 0;
  let order: number[];
  let deck: number[];
  let shown: number[];
  let matched: Set<number>;
  let given: number[];
  let cell: number;
  /** 43 号 H16：走路线时依次走过的格子（证据里按它核对每一步都相邻、没踩障碍） */
  let routeCells: number[];
  /** 43 号 H16：这一局的实例 id——配对的牌和路线的障碍都从它算出，规则核心按它核对完成 */
  let roundId = '';
  let blocked: Set<number>;
  let done: boolean;
  let bound: ReturnType<typeof availableActivity>;
  let pending = false;
  let message: 'match' | 'retry' | '';
  const reset = (quest?: typeof bound) => {
    if (flipTimer !== null) { window.clearTimeout(flipTimer); flipTimer = null; }
    bound = quest;
    roundId = makeId('petplay');
    tier = quest ? quest.step.tier : adaptiveLevelOf(game.s.progress.mastery, 'mini_games');
    startedAt = Date.now();
    retries = 0;
    // 心愿里按任务 id 取牌；自由玩按这一局的实例 id 取（同一局可以重新算出同一副牌）
    const roundRng = activityRng(quest?.questId ?? roundId, quest?.stepIndex ?? 0);
    if (quest) deck = pairDeck(quest.step.tier, roundRng);
    else deck = pairDeck(tier, roundRng);
    order = [...new Set(deck)];
    shown = [];
    matched = new Set();
    given = [];
    cell = 0;
    routeCells = [];
    // 路线的障碍单独用「实例 id + _r」取随机数（配对的牌先取过一次，两者互不影响）
    blocked = petRoute(tier, activityRng(`${roundId}_r`, 0));
    done = false;
    message = '';
  };
  reset();
  const art = (index: number, size = 42) => artNode(game.content, TOYS[index][0], { size });
  const pet = (size: number) => svgSpan(renderPetSVG(game.s.pet.kind, def, { accessory: game.s.pet.accessory, color: game.s.pet.color, happy: true, size }));
  playPanel(game, ['Play with Your Pet', '陪小伙伴玩'], (panel) => {
    const offered = availableActivity(game, 'pairs');
    const finish = async () => {
      done = true;
      pending = true;
      if (bound) {
        const saved = await game.do({ type: 'completeActivity', questId: bound.questId, stepIndex: bound.stepIndex, mode: 'pairs', values: [...matched] });
        if (!saved) { done = false; message = 'retry'; }
      }
      if (done) {
        await game.do({ type: 'petAction', action: 'play' });
        await game.do({
          type: 'recordDifficulty',
          dimension: 'mini_games',
          attempt: { independent: retries === 0, hintsUsed: retries, elapsedSec: Math.round((Date.now() - startedAt) / 1000) },
        });
        // 43 号 H16 / H20：自由玩的配对、走路线真的完成了也记结构化证据（规则核心按实例 id 重新发牌 / 摆障碍后核对）。
        // 贴纸 town_route_first 走的是「家 → 小镇 → 超市」的真实生活路线（见 scenes.json），和这里的小游戏不是一回事
        if (!bound && (mode === 'pairs' || mode === 'route')) {
          void game.do({
            type: 'activityEvidence',
            evidence: mode === 'route'
              ? { instanceId: `${roundId}_r`, activityId: 'route', level: tier - 1, skillId: 'en.word.left', questionIds: ['left', 'right'], answers: routeCells, misses: 0, hints: 0 }
              : {
                  instanceId: roundId,
                  activityId: 'pairs',
                  level: tier - 1,
                  skillId: 'math.shape',
                  questionIds: order.map((index) => TOYS[index][0].replace(/^(furn|item)\./, '')),
                  answers: [...matched],
                  misses: retries,
                  hints: 0,
                },
          });
        }
      }
      pending = false;
      if (panel.body.isConnected) {
        if (done) game.speakAction('Well done!');
        panel.draw();
      }
    };
    const next = order[given.length];
    const direction = (from: number, to: number) => ({ '-4': 'Up', '4': 'Down', '-1': 'Left', '1': 'Right' })[String(to - from)];
    return [
      h('div', { class: 'row wrap play-modes' },
        ...([['pairs', 'Match Pairs', '找配对'], ['give', 'Give Toys', '送玩具'], ['route', 'Follow the Path', '走路线']] as const).map(([id, en, zh]) =>
          panel.toggle(en, zh, () => { mode = id; reset(); panel.draw(); }, mode === id, pending)),
        offered && !bound ? panel.button('Wish Round', '心愿挑战', () => { mode = 'pairs'; tier = offered.step.tier; reset(offered); panel.draw(); }, pending) : null,
      ),
      mode === 'pairs' ? [h('p', null, panel.label('Turn over two cards.', '翻开两张卡，找一样的图案。')),
        h('div', { class: 'play-tray row wrap' }, ...deck.map((toy, index) => {
          const open = matched.has(index) || shown.includes(index);
          return h('button', { type: 'button', class: `mini-tile memory-item${matched.has(index) ? ' is-matched' : ''}`, disabled: done || open || flipTimer !== null,
            'aria-label': open ? TOYS[toy][1] : `Card ${index + 1} / 第 ${index + 1} 张卡`, onclick: () => {
              if (flipTimer !== null) return;
              if (shown.length === 2) shown = [];
              shown.push(index);
              message = '';
              game.speakAction(TOYS[toy][1]);
              if (shown.length === 2) {
                if (deck[shown[0]] === deck[shown[1]]) {
                  shown.forEach((card) => matched.add(card));
                  shown = [];
                  message = 'match';
                  if (matched.size === deck.length) void finish();
                } else {
                  retries += 1;
                  message = 'retry';
                  // 翻错 0.8s 后自动翻回，彻底删掉「翻回去」按钮
                  flipTimer = window.setTimeout(() => {
                    flipTimer = null;
                    shown = [];
                    message = '';
                    if (panel.body.isConnected) panel.draw();
                  }, 800);
                }
              }
              panel.draw();
            },
          }, open ? art(toy) : '★');
        })),
      ] : mode === 'give' ? [
        // 小伙伴和它说的话并排，不再单独占一大块留白
        h('div', { class: 'row wrap pet-ask' }, pet(72),
          done ? panel.label('All toys delivered!', '玩具都送出去啦！') : h('div', { class: 'pet-ask-text' },
            panel.label(`Your pet wants the ${TOYS[next][1].toLowerCase()}. Pass it over!`, `小伙伴想玩${TOYS[next][2]}，快拿给它吧！`),
            panel.button('Listen', '听一听', () => game.speakEn(`Pass the ${TOYS[next][1].toLowerCase()}!`)))),
        h('div', { class: 'row wrap' }, ...order.map((toy) => h('button', {
          type: 'button', class: 'mini-tile memory-item', disabled: done || given.includes(toy), onclick: () => {
            if (toy !== next) message = 'retry';
            else {
              given.push(toy);
              message = 'match';
              game.speakAction(TOYS[toy][1]);
              if (given.length === tier) void finish();
            }
            panel.draw();
          },
        }, art(toy, 36), panel.label(TOYS[toy][1], TOYS[toy][2])))),
        h('div', { class: 'play-tray row wrap pet-given', 'aria-label': 'Toys delivered / 已送玩具' }, ...given.map((toy) => art(toy, 30))),
      ] : [h('p', null, panel.label('Help your pet reach the toy.', '点相邻格，带小伙伴找到玩具。')),
        h(
          'div',
          { class: 'pet-play-path-stage' },
          h(
            'div',
            { class: 'pet-play-path', role: 'group', 'aria-label': 'Path / 路线' },
            ...Array.from({ length: 16 }, (_, index) => {
              const canMove = routeNeighbors(cell).includes(index) && !blocked.has(index);
              return h(
                'button',
                {
                  type: 'button',
                  class: `mini-tile route-cell${cell === index ? ' is-here' : ''}${canMove ? ' is-next' : ''}`,
                  disabled: done || !canMove,
                  'aria-label': canMove ? direction(cell, index) : `Space ${index + 1}`,
                  onclick: () => {
                    const label = direction(cell, index);
                    routeCells.push(index);
                    cell = index;
                    game.speakAction(label ?? 'Move');
                    if (cell === 15) void finish();
                    panel.draw();
                  },
                },
                index === 15 ? art(next, 34) : blocked.has(index) ? artNode(game.content, 'furn.plant', { size: 30 }) : cell === index ? '' : '·',
              );
            }),
            h(
              'div',
              {
                class: 'pet-route-sprite',
                'data-cell': String(cell),
                style: {
                  '--col': String(cell % 4),
                  '--row': String(Math.floor(cell / 4)),
                } as unknown as Record<string, string>,
                'aria-hidden': 'true',
              },
              pet(42),
            ),
          ),
        ),
      ],
      panel.button('Play Again', '再玩一次', () => { reset(); panel.draw(); }, pending),
      !pending && (done || message) ? h('p', { role: 'status' }, done ? panel.label('Well done!', '完成啦！') : message === 'match' ? panel.label('You got it!', '找对啦！') : panel.label('Try again.', '再试一次。')) : null,
    ];
  }, { onClose });
}
