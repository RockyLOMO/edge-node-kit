import type { Game } from '../../game';
import { adaptiveLevelOf } from '../../core/education/difficulty';
import {
  FIND_CHAIR_ASSET,
  SORT_THINGS,
  activityRng,
  findCountOptions,
  findPropName,
  findQuestionLine,
  findRoom,
  sortingComplete,
  sortingRound,
  type FindProp,
  type FindQuestion,
  type FindQuestionLine,
  type PlayLevel,
} from '../../core/education/playActivities';
import { makeId } from '../../core/rng';
import { artNode } from '../../ui/rendering/art';
import { h } from '../../ui/dom';
import { openModal } from '../../ui/feedback';
import { triggerCelebration } from '../../ui/motion/celebration';
import { availableActivity, playPanel } from './playPanel';

let sortingDemonstrated = false;

const PLACE_ZONES: readonly (readonly [number, string, string])[] = [[0, 'Left', '左边'], [1, 'Middle', '中间'], [2, 'Right', '右边']];
/** 整理玩具模式下没有找物的题目行（界面用它判空；证据由规则核心自己算考点） */
const NO_QUESTION: FindQuestionLine = { en: '', zh: '', skillId: 'math.shape', questionIds: [] };
const titleCase = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

interface Placed {
  index: number;
  side: number;
  /** 先示范的那一次摆放（不算孩子自己摆的） */
  demo: boolean;
}

export function openSorting(game: Game, mode: 'sort' | 'find' = 'sort', allowQuest = true): void {
  const finding = mode === 'find';
  let level: PlayLevel = adaptiveLevelOf(game.s.progress.mastery, 'mini_games');
  let startedAt = Date.now();
  let retries = 0;
  /** 43 号 H16：这一局的实例 id——题目从它算出，规则核心按它重新出题核对孩子的操作 */
  let roundId = '';
  let bound: ReturnType<typeof availableActivity>;
  let pending = false;
  let done = false;
  // 整理玩具
  let things: (typeof SORT_THINGS)[number][] = [];
  let boxes: readonly (readonly [string, string])[] = [];
  let positions: number[] = [];
  let targets: number[] = [];
  let selected = -1;
  // 找物（43 号 H13 / H22：颜色、形状、方位、数椅子、摆玩具）
  let props: FindProp[] = [];
  let question: FindQuestion = { kind: 'name', answer: 0 };
  /** 做对的答案：点到的那件的序号 / 数出来的数 / 自己摆到要求那一侧的玩具序号 */
  let answers: (string | number)[] = [];
  let showWords = false;
  let placed: Placed[] = [];

  /** 这一局题目的中英两行和考点：题目文字只从规则核心拿，界面不另拼一份 */
  const line = (): FindQuestionLine => (finding && roundId ? findQuestionLine(game.content, level, roundId) : NO_QUESTION);
  const nameOf = (prop: FindProp): { en: string; zh: string } => {
    const name = findPropName(game.content, prop);
    return { en: titleCase(name.en), zh: name.zh };
  };

  const reset = (next: PlayLevel, quest?: typeof bound) => {
    bound = quest;
    level = next;
    startedAt = Date.now();
    retries = 0;
    roundId = makeId('sort');
    done = false;
    showWords = false;
    answers = [];
    selected = -1;
    placed = [];
    if (!finding) {
      // 心愿里按任务 id 摆东西；自由玩按这一局的实例 id（规则核心按它核对摆放结果）
      const round = quest ? sortingRound(next, activityRng(quest.questId, quest.stepIndex)) : sortingRound(next, activityRng(roundId, 0), next === 1);
      things = round.things;
      targets = round.targets;
      positions = things.map(() => -1);
      boxes = level === 2 ? [['Tall', '高'], ['Short', '矮']] : level === 3 ? [['Tall Toys', '高的玩具'], ['Other Tall Objects', '其他高的物品'], ['Short Objects', '矮的物品']] :
        [['Toys', '玩具'], ['Reading Corner', '读书角'], ['Plants', '花草']];
    } else {
      const room = findRoom(next, roundId);
      props = room.props;
      question = room.question;
      // 摆一摆：先把一件玩具真的摆到要求的那一侧做示范（43 号 H13），再让孩子自己摆两个
      const demo = line().demo;
      placed = demo ? [{ index: demo.index, side: question.kind === 'place' ? question.side : 0, demo: true }] : [];
    }
  };
  let cancelDemoTimer: (() => void) | null = null;
  let narrate: () => void = () => undefined;
  reset(adaptiveLevelOf(game.s.progress.mastery, 'mini_games'));
  let narratedInit = false;
  playPanel(game, finding ? ['Find Objects', '场景找物'] : ['Toy Sorting', '整理玩具'], (panel) => {
    narrate = (): void => {
      cancelDemoTimer?.();
      cancelDemoTimer = null;
      if (!finding) {
        game.speakPrompt('Pick a toy, then put it in a box.');
        return;
      }
      const current = line();
      game.speakPrompt(current.en);
      // 示范那一句等题目读完再说
      if (current.demo) {
        const demoEn = current.demo.en;
        cancelDemoTimer = panel.scope.after(1300, () => {
          cancelDemoTimer = null;
          if (game.s.settings.actionVoice) game.speakAction(demoEn);
        });
      }
    };
    if (!narratedInit) {
      narratedInit = true;
      narrate();
    }
    const offered = allowQuest && !finding ? availableActivity(game, 'sorting') : undefined;
    const result = (en: string, zh: string, success = false) => {
      const label = success ? panel.label('Well Done!', '太棒啦！') : panel.label('Try Again', '再试一次');
      openModal({ title: success ? 'Well Done! / 太棒啦！' : 'Try Again / 再试一次', titleContent: label, kind: success ? 'reward' : 'notice', className: 'modal-notice',
        content: h('p', { class: 'activity-result' }, panel.label(en, zh)),
        actions: [{ label: panel.label('OK', '知道啦'), variant: success ? 'pink' : 'cream' }] });
      if (success) triggerCelebration();
    };
    /** 43 号 H16：这一局真实做对了，才记结构化证据（规则核心按实例 id 重新出题核对答案） */
    const submitEvidence = (): void => {
      if (finding) {
        const current = line();
        void game.do({
          type: 'activityEvidence',
          evidence: { instanceId: roundId, activityId: 'find', level: level === 'free' ? 0 : level - 1, skillId: current.skillId, questionIds: current.questionIds, answers, misses: retries, hints: showWords ? 1 : 0 },
        });
        return;
      }
      void game.do({
        type: 'activityEvidence',
        evidence: {
          instanceId: roundId,
          activityId: 'sorting',
          level: level === 'free' ? 0 : level - 1,
          // 一星按类别整理记在分类名下；二、三星按高矮整理，练的是 tall / short
          skillId: level === 1 ? 'math.shape' : 'en.word.short',
          questionIds: things.map((thing) => thing.art.replace(/^furn\./, '')),
          answers: positions,
          misses: retries,
          hints: 0,
        },
      });
    };
    const finishFind = (): void => {
      done = true;
      void game.do({
        type: 'recordDifficulty',
        dimension: 'mini_games',
        attempt: { independent: retries === 0 && !showWords, hintsUsed: retries + (showWords ? 1 : 0), elapsedSec: Math.round((Date.now() - startedAt) / 1000) },
      });
      submitEvidence();
    };

    // ───────── 整理玩具 ─────────
    const sortTiles = (position: number) => things.flatMap((thing, index) => positions[index] !== position ? [] : [
      h('button', {
        type: 'button', class: `mini-tile memory-item${position >= 0 && (level === 'free' || targets[index] === position) ? ' sorted' : ''}`,
        disabled: done || (position >= 0), 'aria-label': `${thing.en} / ${thing.zh}`,
        draggable: !done ? 'true' : 'false',
        ondragstart: (event: DragEvent) => event.dataTransfer?.setData('application/x-town-sort', String(index)),
        'aria-pressed': index === selected, onclick: () => {
          if (done) return;
          if (positions[index] !== -1) positions[index] = -1;
          selected = selected === index ? -1 : index;
          game.speakAction(thing.en);
          panel.draw();
        },
      }, artNode(game.content, thing.art, { size: thing.tall ? 48 : 32 }), panel.label(thing.en, thing.zh),
        level === 2 || level === 3 ? panel.label(thing.tall ? 'Tall' : 'Short', thing.tall ? '高' : '矮') : null),
    ]);
    const place = (index: number, box: number) => {
      if (!things[index] || done || pending) return;
      const correct = level === 'free' || targets[index] === box;
      if (correct) positions[index] = box;
      selected = -1;
      sortingDemonstrated = true;
      game.speakPrompt(correct ? `Put the ${things[index].en.toLowerCase()} here. Well done!` : 'Try a different place.');
      panel.draw();
      if (!correct) result('Try a different place.', '试试放到别的地方。');
    };

    // ───────── 找物 ─────────
    const current = line();
    const canHear = finding && game.s.settings.voice && game.s.settings.actionVoice && game.voice.canSpeakEnglish(game.content, current.en);
    /** 地上那一层在这一侧排第几排（窄屏一列放不下，按「后 → 前」一排一件） */
    const floorRows = new Map<number, number>();
    const roomProps = (): HTMLElement => h(
      'div',
      { class: 'find-room' },
      h('div', { class: 'find-table', 'aria-hidden': 'true' }),
      ...props.map((prop, index) => {
        const row = prop.spot.layer === 'floor' ? floorRows.get(prop.spot.side) ?? 0 : 0;
        if (prop.spot.layer === 'floor') floorRows.set(prop.spot.side, row + 1);
        return h('button', {
          type: 'button', class: `find-prop${answers.includes(index) ? ' found' : ''}`,
          dataset: { side: String(prop.spot.side), offset: String(prop.spot.offset), layer: prop.spot.layer, front: String(prop.spot.front), row: String(row) },
          disabled: done || answers.includes(index), 'aria-label': `${nameOf(prop).en} / ${nameOf(prop).zh}`, onclick: () => tapProp(index),
        }, artNode(game.content, prop.art, { size: 66 }));
      }),
    );
    /** 数椅子：一排真实的椅子 + 三个数字（选项的先后按这一局固定，正确答案不会总排在第一个） */
    const countBoard = (): HTMLElement => {
      if (question.kind !== 'count') return h('div');
      const right = question.answer;
      return h(
        'div',
        { class: 'find-count', 'data-count': right },
        h('div', { class: 'find-count-row', 'aria-hidden': 'true' }, ...Array.from({ length: right }, () => artNode(game.content, FIND_CHAIR_ASSET, { size: 54 }))),
        h('div', { class: 'row wrap center' }, ...findCountOptions(level, roundId).map((value) => panel.button(String(value), `${value} 把`, () => {
          if (done || question.kind !== 'count') return;
          if (value === right) {
            answers = [value];
            game.speakPrompt(`You found ${value} ${value === 1 ? 'chair' : 'chairs'}!`);
            finishFind();
            panel.draw();
            result('You counted them!', '数对啦！', true);
          } else {
            retries += 1;
            game.speakPrompt('Look again.');
            panel.draw();
            result('Look again.', '再数一数。');
          }
        }, done))),
      );
    };
    /** 摆一摆：左 / 中 / 右三个格子。示范的那件已经摆在要求的那一侧，孩子从托盘里再摆两个 */
    const placeBoard = (): HTMLElement => {
      if (question.kind !== 'place') return h('div');
      const demo = current.demo;
      const target = question.side;
      const zone = ([side, en, zh]: readonly [number, string, string]): HTMLElement => h(
        'button',
        {
          type: 'button', class: `place-zone${target === side ? ' is-target' : ''}`, 'data-place-side': side,
          disabled: done || selected < 0, 'aria-label': `${en} / ${zh}`, onclick: () => {
            if (done || placed.some((p) => p.index === selected)) return;
            placed = [...placed, { index: selected, side, demo: false }];
            game.speakAction(nameOf(props[selected]).en);
            selected = -1;
            panel.draw();
          },
        },
        panel.label(en, zh),
        h('div', { class: 'place-zone-items' }, ...placed.filter((p) => p.side === side).map((p) => h('span', { class: `place-item${p.demo ? ' is-demo' : ''}` }, artNode(game.content, props[p.index].art, { size: 44 })))),
      );
      return h(
        'div',
        { class: 'place-board' },
        demo ? h('p', { class: 'place-demo', 'data-place-demo': 'true' }, panel.label(demo.en, demo.zh)) : null,
        h('div', { class: 'place-zones' }, ...PLACE_ZONES.map(zone)),
        h('div', { class: 'play-tray row wrap' }, ...props.map((prop, index) => !prop.toy ? null : h('button', {
          type: 'button', class: 'mini-tile memory-item', disabled: done || placed.some((p) => p.index === index), 'aria-pressed': selected === index,
          'aria-label': `${nameOf(prop).en} / ${nameOf(prop).zh}`, onclick: () => { selected = selected === index ? -1 : index; game.speakAction(nameOf(prop).en); panel.draw(); },
        }, artNode(game.content, prop.art, { size: 40 }), panel.label(nameOf(prop).en, nameOf(prop).zh)))),
      );
    };
    function tapProp(index: number): void {
      if (done) return;
      const q = question;
      if (q.kind === 'plants') {
        if (!props[index].plant || answers.includes(index)) return;
        // 两件花草按先点后点记没法核对，统一按东西在房间里的次序排好再交给规则核心
        answers = [...answers, index].sort((a, b) => Number(a) - Number(b));
        const complete = answers.length === q.answers.length;
        game.speakPrompt(complete ? 'You found two plants!' : 'One more plant.');
        if (complete) {
          finishFind();
          panel.draw();
          result('You found it!', '找到啦！', true);
        } else panel.draw();
        return;
      }
      if (q.kind === 'name' || q.kind === 'side' || q.kind === 'color' || q.kind === 'shape' || q.kind === 'relation') {
        const correct = index === q.answer;
        game.speakPrompt(correct ? `You found the ${nameOf(props[index]).en.toLowerCase()}!` : 'Look again.');
        if (correct) {
          answers = [index];
          finishFind();
          panel.draw();
          result('You found it!', '找到啦！', true);
        } else {
          retries += 1;
          panel.draw();
          result('Look again.', '再仔细找一找。');
        }
      }
    }

    if (!finding) {
      return [
        offered && !bound ? panel.button('Wish Round', '心愿挑战', () => { reset(offered.step.tier, offered); panel.draw(); narrate(); }) : null,
        !bound ? panel.levels((next) => { reset(next); panel.draw(); narrate(); }, level, adaptiveLevelOf(game.s.progress.mastery, 'mini_games')) : null,
        !sortingDemonstrated ? h('p', { class: 'sort-demo' }, artNode(game.content, 'furn.teddy', { size: 32 }), h('span', { 'aria-hidden': 'true' }, '→'), artNode(game.content, 'furn.toybox', { size: 38 }), panel.label('Pick a toy, then tap its box, or drag it.', '点玩具再点箱子，也可以拖进去。')) : null,
        h('div', { class: 'play-tray row wrap' }, ...sortTiles(-1)),
        h('div', { class: 'play-grid sort-boxes' }, ...boxes.map(([en, zh], i) => h('section', {
          class: 'glass-card play-card',
          ondragover: (event: DragEvent) => { if (event.dataTransfer?.types.includes('application/x-town-sort')) event.preventDefault(); },
          ondrop: (event: DragEvent) => {
            const item = event.dataTransfer?.getData('application/x-town-sort');
            if (item) { event.preventDefault(); place(Number(item), i); }
          },
        },
          // 盒子标题和「放这里」排在同一行：三个盒子不用各占三层高度
          h('div', { class: 'row between wrap sort-box-head' }, artNode(game.content, ['furn.toybox', 'furn.bookshelf', 'furn.plant'][i], { size: 40 }), panel.label(en, zh), panel.button('Put Here', '放这里', () => place(selected, i), selected < 0 || done)),
          h('div', { class: 'row wrap' }, ...sortTiles(i)),
        ))),
        h('div', { class: 'row wrap' },
          panel.button('Check', '确认', async () => {
            done = level === 'free' || sortingComplete(positions, targets);
            if (done && bound) {
              pending = true;
              panel.draw();
              done = await game.do({ type: 'completeActivity', questId: bound.questId, stepIndex: bound.stepIndex, mode: 'sorting', values: positions });
              pending = false;
            }
            if (panel.body.isConnected) {
              game.speakPrompt(done ? 'All tidy!' : 'Some toys need a different place.');
              panel.draw();
              if (done && !bound) {
                if (level !== 'free') {
                  void game.do({
                    type: 'recordDifficulty',
                    dimension: 'mini_games',
                    attempt: { independent: retries === 0, hintsUsed: retries, elapsedSec: Math.round((Date.now() - startedAt) / 1000) },
                  });
                  // 43 号 H16：真的整理好了才记结构化证据（自由玩怎么放都算对，不算证据）
                  submitEvidence();
                }
                result('All tidy!', '整理好啦！', true);
              }
              if (!done) {
                retries += 1;
                result('Some toys still need a place.', '还有物品需要整理。');
              }
            }
          }, pending || done || positions.every((position) => position < 0)),
          panel.button('Play Again', '再玩一次', () => { reset(bound ? 'free' : level); panel.draw(); narrate(); }, pending),
        ),
      ];
    }

    return [
      !bound ? panel.levels((next) => { reset(next); panel.draw(); narrate(); }, level, adaptiveLevelOf(game.s.progress.mastery, 'mini_games')) : null,
      h('div', { class: 'row wrap' },
        h('p', null, question.kind === 'plants' && answers.length === 1 && !done ? panel.label('One more plant.', '再找一件花草物品。') :
          showWords || !canHear || done ? panel.label(current.en, current.zh) : panel.label('Listen, then tap the object.', '听一听，再点物品。')),
        panel.button('Listen', '听一听', () => game.speakEn(current.en)),
        canHear && !showWords && !done ? panel.button('Show Words', '看文字', () => { showWords = true; panel.draw(); }) : null,
      ),
      question.kind === 'count' ? countBoard() : question.kind === 'place' ? placeBoard() : roomProps(),
      h('div', { class: 'row wrap' },
        question.kind === 'place' ? panel.button('Check', '确认', () => {
          if (done || question.kind !== 'place') return;
          const own = placed.filter((p) => !p.demo);
          const side = question.side;
          // 只有自己摆的两个都在要求的那一侧才算摆好
          const onSide = own.filter((p) => p.side === side).map((p) => p.index).sort((a, b) => a - b);
          if (onSide.length === question.count && own.length === question.count) {
            answers = onSide;
            game.speakPrompt('All tidy!');
            finishFind();
            panel.draw();
            result('All tidy!', '摆好啦！', true);
          } else {
            retries += 1;
            placed = placed.filter((p) => p.demo);
            selected = -1;
            game.speakPrompt('Some toys need a different place.');
            panel.draw();
            result('Put the toys on the correct side.', `把两个玩具都放到${question.side === 0 ? '左边' : '右边'}再确认哦。`);
          }
        }, done || placed.filter((p) => !p.demo).length < (question.kind === 'place' ? question.count : 1)) : null,
        panel.button('Next Round', '下一轮', () => { reset(level); panel.draw(); narrate(); }, pending),
      ),
      done ? h('p', { role: 'status' }, panel.label(question.kind === 'count' ? 'You counted them!' : question.kind === 'place' ? 'All tidy!' : 'You found it!', question.kind === 'count' ? '数对啦！' : question.kind === 'place' ? '摆好啦！' : '找到啦！')) : null,
    ];
  });
}
