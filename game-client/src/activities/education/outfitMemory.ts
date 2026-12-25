import type { Game } from '../../game';
import type { ItemDef, Look, Slot } from '../../core/types';
import { activityRng, outfitMatches, outfitMemoryRound, type PlayLevel } from '../../core/education/playActivities';
import { makeId } from '../../core/rng';
import { adaptiveLevelOf } from '../../core/education/difficulty';
import { SceneScope } from '../../ui/scope';
import { renderCharacterSVG } from '../../renderers/actor/character';
import { renderItemIconSVG } from '../../renderers/inventory/items';
import { h } from '../../ui/dom';
import { svgSpan } from '../../ui/rendering/art';
import { playPanel } from './playPanel';

export function openOutfitMemory(game: Game, parent?: SceneScope): void {
  const scope = new SceneScope();
  const close = parent ? parent.own(() => scope.dispose()) : () => scope.dispose();
  const difficulty = () => adaptiveLevelOf(game.s.progress.mastery, 'mini_games');
  let cancelTick: (() => void) | undefined;
  let seconds = 5;
  let misses = 0;
  const npc = game.content.npcs.get('princess') ?? game.content.guide();
  const base = npc.look;
  let level: PlayLevel = 1;
  let slots: Slot[];
  let choices: ItemDef[];
  let target: Look;
  let actual: Look;
  let showing: boolean;
  let hinted: boolean;
  let result = '';
  let presetSaved = false;
  /** 43 号 H16：这一局的实例 id——要记住的搭配从它算出，规则核心按它重新出题核对答案 */
  let roundId = '';
  const reset = (value: PlayLevel) => {
    roundId = makeId('outfit');
    level = value;
    // 题目由 core/playActivities.ts 的 outfitMemoryRound 生成（规则核心用它重新算出同一套搭配）
    const round = outfitMemoryRound(base.outfit, game.content.raw.items.items, value, activityRng(roundId, 0), game.s.inventory.ownedItems);
    slots = round.slots;
    actual = { ...base, outfit: { ...base.outfit } };
    target = { ...base, outfit: round.target };
    choices = round.choices;
    showing = level !== 'free';
    seconds = 5;
    misses = 0;
    hinted = false;
    result = '';
    presetSaved = false;
  };
  reset(difficulty());
  playPanel(game, ['Outfit Memory', '搭配记忆'], (panel) => {
    cancelTick?.();
    const hide = () => {
      showing = false;
      game.speakAction('Dress your friend.');
      panel.draw();
    };
    if (showing) {
      const tick = () => {
        if (!panel.body.isConnected || !showing) return;
        if (document.hidden) { cancelTick = scope.after(1000, tick); return; }
        if (--seconds <= 0) hide();
        else panel.draw();
      };
      cancelTick = scope.after(1000, tick);
    }
    const done = result === 'match' || result === 'hinted';
    const shown = showing ? target : actual;
    const picked = slots.filter((slot) => actual.outfit[slot] !== base.outfit[slot]);
    const ownsChoices = picked.every((slot) => game.s.inventory.ownedItems.includes(actual.outfit[slot]!));
    return [
      panel.levels((next) => { reset(next); panel.draw(); }, level, difficulty()),
      h('p', null, showing ? panel.label(`Remember ${slots.length} pieces · ${seconds}s`, `记住这 ${slots.length} 件搭配`) : panel.label('Dress your friend.', '给朋友搭配。')),
      h('div', { class: 'memory-preview', 'data-phase': showing ? 'reference' : 'dress' }, svgSpan(renderCharacterSVG(shown, game.content, { still: true, species: npc.species }))),
      showing ? h('div', { class: 'row wrap memory-hangers' },
        ...slots.map(slot => svgSpan(renderItemIconSVG(game.content.item(target.outfit[slot])!, 54))),
        panel.button('I Remember', '我记好啦', hide),
      ) : h('div', { class: 'row wrap memory-hangers' }, ...choices.map((item) => h('button', {
        type: 'button', class: 'mini-tile memory-item', disabled: done,
        'aria-pressed': actual.outfit[item.slot as Slot] === item.id,
        onclick: () => {
          actual.outfit[item.slot as Slot] = item.id;
          result = '';
          presetSaved = false;
          game.speakAction(item.en);
          panel.draw();
        },
      }, svgSpan(renderItemIconSVG(item, 48)), panel.label(item.en, item.zh)))),
      h('div', { class: 'row wrap' },
        !showing && level !== 'free' ? panel.button('See Again', '再看一眼', () => { showing = true; seconds = 5; hinted = true; panel.draw(); }, done) : null,
        !showing && level !== 'free' ? panel.button('Check Outfit', '确认搭配', () => {
          result = outfitMatches(actual.outfit, target.outfit, slots) ? (hinted ? 'hinted' : 'match') : 'retry';
          if (result === 'retry') misses++;
          if (result !== 'retry') {
            game.speakAction('The outfits match!');
            // 43 号 H16：记住的搭配真的摆对了才记证据（规则核心按这一局的实例 id 重新出题，逐个槽位核对）
            // 考点取这件衣服挂着的第一个真实存在的词；没挂词的先记在分类名下
            const word = game.content.item(target.outfit[slots[0]])?.words.find((w) => !!game.content.word(w));
            void game.do({
              type: 'activityEvidence',
              evidence: {
                instanceId: roundId,
                activityId: 'outfit',
                level: (level === 'free' ? 1 : level) - 1,
                skillId: word ? `en.word.${word}` : 'math.shape',
                questionIds: slots.map((slot) => target.outfit[slot]),
                answers: slots.map((slot) => actual.outfit[slot]),
                misses,
                hints: hinted ? 1 : 0,
              },
            });
          }
          panel.draw();
        }, done) : null,
        panel.button('Play Again', '再玩一次', () => { reset(level === 'free' ? level : difficulty()); panel.draw(); }),
      ),
      level === 'free' && picked.length > 0 ? (ownsChoices ? panel.button('Save Outfit', '保存搭配', async () => {
        const outfit = { ...game.s.profile.outfit };
        for (const slot of picked) outfit[slot] = actual.outfit[slot];
        presetSaved = true;
        panel.draw();
        if (await game.do({ type: 'savePreset', name: 'Guest Look', outfit })) game.speakAction('Outfit saved.');
        else { presetSaved = false; panel.draw(); }
      }, presetSaved) : h('p', null, panel.label('Choose items you own to save an outfit.', '选择已拥有的衣物后就能保存搭配。'))) : null,
      result ? h('p', { role: 'status' }, result === 'retry' ? panel.label('Try another item.', '再换一件试试。') : panel.label('The outfits match!', result === 'hinted' ? '参考后搭配成功！' : '搭配成功！')) : null,
    ];
  }, { onClose: close });
}
