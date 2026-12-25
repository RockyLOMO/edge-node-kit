import type { Game } from '../../game';
import type { Content } from '../../core/content';
import { adaptiveLevelOf } from '../../core/education/difficulty';
import { FLOWERS, flowerOf, type FlowerSpec } from '../../core/home/garden';
import { activityRng, shuffledPieces, treasureTargets } from '../../core/education/playActivities';
import { Rng, makeId } from '../../core/rng';
import type { Tier } from '../../core/types';
import { renderFoodSVG } from '../../renderers/kitchen/food';
import { renderFlowerSVG } from '../../renderers/home/flowers';
import { artSvg } from '../../renderers/registry';
import { svgSpan } from '../../ui/rendering/art';
import { h } from '../../ui/dom';
import { availableActivity, playPanel } from './playPanel';

/** 43 号 H15：拼图的主题（自由玩时可以换；心愿挑战里固定是甜品图） */
export type PuzzleThemeId = 'food' | 'fruit' | 'furniture' | 'number';
export interface PuzzleTheme {
  id: PuzzleThemeId;
  en: string;
  zh: string;
  /** 主题里的三样东西：甜品取现有食谱，水果和家居用真实素材，数字是 1–5 */
  subjects: readonly string[];
  pick: (content: Content, subject: string) => { art: string; word: string; questionId: string };
}
/** 水果主题里的梨：词表里有 pear 这个词，但梨不是食谱食材，没有 ing.pear 素材（图见 pearArt） */
const PEAR = 'pear';
export const PUZZLE_THEMES: readonly PuzzleTheme[] = [
  {
    id: 'food', en: 'Desserts', zh: '甜品', subjects: ['toast', 'donut', 'macaron'],
    pick: (content, subject) => {
      const recipe = content.recipes.get(subject) ?? content.recipes.get('toast')!;
      return { art: renderFoodSVG(recipe, [], 152), word: recipe.en, questionId: 'math.shape' };
    },
  },
  {
    // 43 号 H15：苹果、梨、香蕉。三样在词表里都有单词；梨不是食谱食材、没有 ing.pear 素材，用下面单独画的 pearArt()
    id: 'fruit', en: 'Fruit', zh: '水果', subjects: ['apple', 'pear', 'banana'],
    pick: (content, subject) => ({
      art: wrapArt(subject === PEAR ? pearArt() : artSvg(content, `ing.${subject}`, { size: 128 })),
      word: content.word(subject)?.en ?? content.raw.recipes.ingredients.find((i) => i.id === subject)?.en ?? subject,
      questionId: subject,
    }),
  },
  {
    id: 'furniture', en: 'Home', zh: '家居', subjects: ['cloud_chair', 'table', 'lamp'],
    pick: (content, subject) => {
      const def = content.furniture.get(subject) ?? content.furniture.get('lamp')!;
      return { art: wrapArt(artSvg(content, def.assetId)), word: def.en, questionId: def.id };
    },
  },
  {
    id: 'number', en: 'Numbers', zh: '数字', subjects: ['1', '2', '3', '4', '5'],
    pick: (_content, subject) => ({ art: numberArt(Number(subject)), word: NUMBER_WORDS[Number(subject) - 1] ?? subject, questionId: NUMBER_WORDS[Number(subject) - 1] ?? subject }),
  },
];
const NUMBER_WORDS = ['one', 'two', 'three', 'four', 'five'];

/**
 * 梨的图：照新食材小画（renderers/foodExpansion.ts）的画法——以中心为原点的一颗小图形，
 * 放进和配料图标相同的 48×48 底图，和苹果、香蕉在拼图里一样大。
 */
function pearArt(): string {
  const pear =
    '<path d="M0 -8.5Q-3.2 -6.5 -3.6 -2.5Q-8 0.5 -7.2 4.5Q-6 9 0 9Q6 9 7.2 4.5Q8 0.5 3.6 -2.5Q3.2 -6.5 0 -8.5Z" fill="#A3E635" stroke="#65A30D"/>' +
    '<path d="M0 -8.5Q0 -10.5 1.2 -11.5" fill="none" stroke="#92400E" stroke-width="1.5"/>' +
    '<path d="M1 -9.5Q3 -13.5 7.5 -10.5Q5.5 -7 1 -9.5Z" fill="#34D399"/>' +
    '<path d="M-4.6 1.5Q-4.8 -0.5 -3.4 -1.8" fill="none" stroke="#ECFCCB" stroke-linecap="round"/>';
  return `<svg width="128" height="128" viewBox="0 0 48 48" role="img" aria-label="梨（pear）"><g transform="translate(24 24) scale(1.9)">${pear}</g></svg>`;
}

/** 把一件真实素材放进 152×152、viewBox 0 0 64 64 的底图里（和甜品图用同一种切图方式） */
function wrapArt(svg: string): string {
  const vb = /viewBox="([^"]+)"/.exec(svg)?.[1].split(/[\s,]+/).map(Number) ?? [0, 0, 64, 64];
  const [vx, vy, vw, vh] = vb.map((n) => (Number.isFinite(n) ? n : 0));
  const safeW = vw > 0 ? vw : 64;
  const safeH = vh > 0 ? vh : 64;
  const scale = Math.min(52 / safeW, 52 / safeH);
  const w = safeW * scale;
  const hgt = safeH * scale;
  const body = svg.replace(/^<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '');
  return `<svg width="152" height="152" viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg">${CARD_BG}<svg x="${((64 - w) / 2).toFixed(2)}" y="${((64 - hgt) / 2 + 2).toFixed(2)}" width="${w.toFixed(2)}" height="${hgt.toFixed(2)}" viewBox="${vx} ${vy} ${safeW} ${safeH}">${body}</svg></svg>`;
}
const CARD_BG = '<rect x="1" y="1" width="62" height="62" rx="10" fill="#FFF7FA" stroke="#F9A8D4" stroke-width="2"/>';
/** 数字图：大大的数字，下面一排同样数量的小圆点（1–5） */
function numberArt(value: number): string {
  const n = Math.max(1, Math.min(5, Math.trunc(value) || 1));
  const gap = 10;
  const start = 32 - ((n - 1) * gap) / 2;
  const dots = Array.from({ length: n }, (_, i) => `<circle cx="${start + i * gap}" cy="52" r="3.6" fill="#F472B6" stroke="#BE185D" stroke-width="1.2"/>`).join('');
  return `<svg width="152" height="152" viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg">${CARD_BG}<text x="32" y="40" text-anchor="middle" font-family="'Comic Sans MS','Microsoft YaHei',sans-serif" font-size="40" font-weight="900" fill="#BE185D">${n}</text>${dots}</svg>`;
}

export function openPuzzle(game: Game, resumePuzzle = false): void {
  const rng = new Rng(makeId('puzzle'));
  let tier: Tier = adaptiveLevelOf(game.s.progress.mastery, 'mini_games');
  let startedAt = Date.now();
  let treasure = false;
  let rows: number;
  let cols: number;
  let pieces: number[];
  let selected: number;
  let preview: boolean;
  let theme: PuzzleTheme = PUZZLE_THEMES[0];
  let subject: string;
  /** 这一局拼的是什么（点播用的词 / 数字） */
  let subjectArt = '';
  let subjectWord = '';
  let subjectQuestionId = 'shape';
  let stash: FlowerSpec[];
  let asked: FlowerSpec[];
  let found: number;
  let retry: boolean;
  /** 43 号 H16：这一局寻宝点错了几次（证据里的「是不是第一次就找对」按它算） */
  let treasureMisses = 0;
  let bound: ReturnType<typeof availableActivity>;
  /** 43 号 H15 / H16：这一局的实例 id——自由玩时初始拼块从它算出，规则核心按它核对这次完成是不是真的 */
  let roundId = '';
  let swaps: number[] = [];
  let pending = false;
  const reset = (quest?: typeof bound) => {
    bound = quest;
    roundId = makeId('puzzle');
    tier = quest ? quest.step.tier : adaptiveLevelOf(game.s.progress.mastery, 'mini_games');
    startedAt = Date.now();
    rows = tier === 1 ? 2 : 3;
    cols = tier === 1 ? 2 : tier === 2 ? 3 : 4;
    pieces = shuffledPieces(rows * cols, quest?.step.mode === 'puzzle' ? activityRng(quest.questId, quest.stepIndex) : activityRng(roundId, 0));
    swaps = [];
    selected = -1;
    preview = false;
    // 心愿挑战里固定拼甜品；自由玩按主题挑一张图
    const activeTheme = quest?.step.mode === 'puzzle' ? PUZZLE_THEMES[0] : theme;
    subject = rng.pick([...activeTheme.subjects]);
    const picked = activeTheme.pick(game.content, subject);
    subjectArt = picked.art;
    subjectWord = picked.word;
    // 证据里的题目 id 必须是内容里真实有的词 / 物品 / 家具；甜品和五个数字（five）没有词条，记在分类（shape）名下
    subjectQuestionId = game.content.word(picked.questionId) || game.content.item(picked.questionId) || game.content.furniture.has(picked.questionId) ? picked.questionId : 'shape';
    stash = rng.shuffle(FLOWERS);
    // 这一局要找的花：自由玩时也从 roundId 算出（规则核心按它核对答案）
    asked = treasureTargets(tier, activityRng(quest?.questId ?? roundId, quest?.stepIndex ?? 0)).map((id) => flowerOf(id)!);
    found = 0;
    retry = false;
    treasureMisses = 0;
  };
  const puzzleQuest = resumePuzzle ? availableActivity(game, 'puzzle') : undefined;
  if (puzzleQuest) tier = puzzleQuest.step.tier;
  reset(puzzleQuest);
  game.speakPrompt('Tap two pieces to swap them.');
  const treasurePrompt = () => `Find the ${asked[found].colorEn} ${asked[found].en}.`;
  playPanel(game, ['Magic Puzzle', '魔法拼图'], (panel) => {
    const offered = availableActivity(game, 'treasure');
    const fullArt = subjectArt;
    const done = treasure ? found === asked.length : pieces.every((piece, index) => piece === index);
    const next = asked[found];
    const pieceArt = (piece: number) => {
      const w = 64 / cols;
      const height = 64 / rows;
      const viewBox = [(piece % cols) * w, Math.floor(piece / cols) * height, w, height].join(' ');
      return svgSpan(fullArt.replace('viewBox="0 0 64 64"', `viewBox="${viewBox}"`).replace('width="152" height="152"', 'width="100%" height="100%"'));
    };
    return [
      // 模式、星级和「心愿挑战」排在同一行（放得下就一行），给下面的内容留出高度
      bound?.step.mode === 'puzzle' ? null : h('div', { class: 'row wrap play-modes' },
        panel.toggle('Puzzle', '拼图', () => { treasure = false; reset(); panel.draw(); game.speakPrompt('Tap two pieces to swap them.'); }, !treasure, pending),
        panel.toggle('Treasure Hunt', '寻宝', () => { treasure = true; reset(); panel.draw(); game.speakPrompt(treasurePrompt()); }, treasure, pending),
        offered && !bound ? panel.button('Wish Round', '心愿挑战', () => { treasure = true; tier = offered.step.tier; reset(offered); panel.draw(); game.speakPrompt(treasurePrompt()); }, pending) : null),
      // 43 号 H15：自由拼图的图片主题（甜品 / 水果 / 家居 / 数字）；拼好之后点播图里真实的那一样
      treasure || bound ? null : h('div', { class: 'row wrap play-themes', 'aria-label': '拼图图片 / Picture' },
        ...PUZZLE_THEMES.map((entry) => panel.toggle(entry.en, entry.zh, () => { theme = entry; reset(); panel.draw(); game.speakPrompt('Tap two pieces to swap them.'); }, theme.id === entry.id, pending))),
      treasure ? [
        done ? null : h('div', { class: 'row wrap' }, panel.label(`Find the ${next.colorEn} ${next.en}.`, `找一找${next.zh}。`), panel.button('Listen', '听一听', () => game.speakEn(`Find the ${next.colorEn} ${next.en}.`))),
        h('div', { class: 'play-tray row wrap' }, ...stash.map((flower) => h('button', {
          type: 'button', class: 'mini-tile memory-item', disabled: done || asked.slice(0, found).includes(flower),
          onclick: async () => {
            retry = flower !== next;
            if (!retry) found++;
            else treasureMisses += 1;
            if (bound && found === asked.length) {
              pending = true;
              panel.draw();
              const saved = await game.do({ type: 'completeActivity', questId: bound.questId, stepIndex: bound.stepIndex, mode: 'treasure', values: asked.map((item) => item.id) });
              pending = false;
              if (!saved) { found--; retry = true; }
            }
            // 43 号 H16：自由寻宝找齐了也记一次真实证据（按找到的顺序核对）
            if (!bound && retry === false && found === asked.length) {
              void game.do({
                type: 'activityEvidence',
                evidence: {
                  instanceId: roundId,
                  activityId: 'treasure',
                  level: tier - 1,
                  skillId: `en.word.${asked[0].colorEn}`,
                  questionIds: asked.map((item) => item.id),
                  answers: asked.map((item) => item.id),
                  misses: treasureMisses,
                  hints: 0,
                },
              });
            }
            if (panel.body.isConnected) panel.draw();
            if (panel.body.isConnected) game.speakPrompt(retry ? 'Look again.' : found === asked.length ? 'Treasure found!' : treasurePrompt());
          },
        }, svgSpan(renderFlowerSVG(flower.id, 44)), panel.label(flower.en, flower.zh)))),
        h('div', { class: 'row wrap', 'aria-label': 'Treasure collection / 寻宝收集' }, ...asked.slice(0, found).map(({ id }) => svgSpan(renderFlowerSVG(id, 44)))),
        panel.button('Play Again', '再玩一次', () => { reset(bound); panel.draw(); game.speakPrompt(treasurePrompt()); }, pending),
      ] : [
        h('div', { class: 'row wrap' }, panel.label('Tap two pieces to swap them.', '点两块拼图交换位置。'), panel.button('Listen', '听一听', () => game.speakEn('Tap two pieces to swap them.'))),
        // 参考图放在拼图旁边，不占额外的高度
        h('div', { class: 'row wrap puzzle-area' },
          h('div', { class: 'magic-puzzle-board', style: `grid-template-columns: repeat(${cols}, minmax(0, 1fr))` }, ...pieces.map((piece, index) => h('button', {
            type: 'button', class: 'mini-tile', 'data-piece': piece, disabled: done, 'aria-pressed': selected === index,
            'aria-label': `Piece at position ${index + 1} / 第 ${index + 1} 格的拼图`,
            onclick: async () => {
              if (selected === index) selected = -1;
              else if (selected === -1) {
                selected = index;
                const row = index < cols ? 'top' : index >= cols * (rows - 1) ? 'bottom' : 'middle';
                game.speakAction(`${row} row, piece ${index % cols + 1}.`);
              } else {
                swaps.push(selected, index);
                [pieces[selected], pieces[index]] = [pieces[index], pieces[selected]];
                selected = -1;
                const solved = pieces.every((piece, i) => piece === i);
                if (solved) {
                  const wasBound = bound?.step.mode === 'puzzle';
                  if (wasBound) {
                    pending = true;
                    panel.draw();
                    const saved = await game.do({ type: 'completeActivity', questId: bound!.questId, stepIndex: bound!.stepIndex, mode: 'puzzle', values: swaps });
                    pending = false;
                    if (saved) bound = undefined;
                    else { reset(bound); retry = true; }
                  }
                  if (!retry) {
                    void game.do({
                      type: 'recordDifficulty',
                      dimension: 'mini_games',
                      attempt: { independent: !preview, hintsUsed: preview ? 1 : 0, elapsedSec: Math.round((Date.now() - startedAt) / 1000) },
                    });
                    // 43 号 H15 / H16：自由拼图真的拼好了才算一次——记活动指标（贴纸 puzzle_first 按它解锁）和结构化证据，不发额外奖励
                    if (!wasBound) {
                      void game.do({
                        type: 'activityEvidence',
                        evidence: { instanceId: roundId, activityId: 'puzzle', level: tier - 1, skillId: 'math.shape', questionIds: [subjectQuestionId], answers: swaps, misses: 0, hints: preview ? 1 : 0 },
                      });
                    }
                    // 拼完之后点播图里真实的那一样（甜品名 / 水果 / 家具 / 数字），说完「拼好啦」再读
                    window.setTimeout(() => { if (panel.body.isConnected) game.speakAction(subjectWord); }, 1700);
                  }
                }
                if (panel.body.isConnected) game.speakPrompt(retry ? 'Try the picture again.' : solved ? `Puzzle complete! You matched ${pieces.length} pieces.` : 'Swap the pieces.');
              }
              if (!panel.body.isConnected) return;
              panel.draw();
            },
          }, pieceArt(piece)))),
          preview || done ? svgSpan(fullArt, 'puzzle-reference') : null),
        h('div', { class: 'row wrap' },
          panel.button(preview ? 'Hide Picture' : 'See Picture', preview ? '收起参考' : '查看参考', () => { preview = !preview; panel.draw(); }),
          panel.button('Play Again', '再玩一次', () => { reset(bound); panel.draw(); game.speakPrompt('Tap two pieces to swap them.'); }, pending)),
      ],
      !pending && (done || retry) ? h('p', { role: 'status' }, done ? panel.label(treasure ? 'Treasure found!' : 'Puzzle complete!', treasure ? '找齐宝物啦！' : '拼好啦！') : panel.label('Look again.', '再找一找。')) : null,
    ];
  });
}
