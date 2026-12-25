/**
 * 玩具箱「益智小游戏角」（Mini-Games Hub）：
 * 1180×820 横屏 2×2 卡片中心，统一收纳四大独立益智小游戏，全部由自适应难度（mini_games）控制：
 * 1. Match Pairs（找配对）— 保留 pairs 心愿任务兼容，翻错 0.8s 自动翻回
 * 2. Follow the Path（走路线）— 4×4 平滑滑步带宠物找玩具
 * 3. Toy Sorting（整理玩具）— 按主题分类整理
 * 4. Find Objects（场景找物）— 英语寻宝找物
 */
import type { Game } from '../../game';
import { adaptiveLevelOf } from '../../core/education/difficulty';
import { bilingual } from '../../ui/education/bilingual';
import { h } from '../../ui/dom';
import { openModal, type ModalHandle } from '../../ui/feedback';
import { availableActivity } from './playPanel';
import { openPetPlay } from '../home/petPlay';
import { openSorting } from './sorting';

export interface MiniGameCardDef {
  id: 'pairs' | 'route' | 'sorting' | 'find';
  icon: string;
  en: string;
  zh: string;
  descEn: string;
  descZh: string;
  accent: string;
}

export const MINI_GAME_CARDS: readonly MiniGameCardDef[] = [
  {
    id: 'pairs',
    icon: '🃏',
    en: 'Match Pairs',
    zh: '找配对',
    descEn: 'Flip two cards to find matching toys!',
    descZh: '翻开两张卡片，找到一样的玩具。',
    accent: '#F472B6',
  },
  {
    id: 'route',
    icon: '🧭',
    en: 'Follow the Path',
    zh: '走路线',
    descEn: 'Guide your pet step by step to the toy!',
    descZh: '一步一步绕开障碍，带小伙伴拿到玩具。',
    accent: '#38BDF8',
  },
  {
    id: 'sorting',
    icon: '🧺',
    en: 'Toy Sorting',
    zh: '整理玩具',
    descEn: 'Sort toys into the right baskets!',
    descZh: '把不同种类的玩具放进对应收纳篮。',
    accent: '#34D399',
  },
  {
    id: 'find',
    icon: '🔍',
    en: 'Find Objects',
    zh: '场景找物',
    descEn: 'Listen to English words and spot the item!',
    descZh: '听英语单词，找出对应的可爱物件。',
    accent: '#A855F7',
  },
];

export function openMiniGamesHub(game: Game): ModalHandle {
  const lang = game.s.settings.languageMode;
  const label = (en: string, zh: string) => bilingual(en, zh, lang);
  const lv = adaptiveLevelOf(game.s.progress.mastery, 'mini_games');
  const pairsWish = availableActivity(game, 'pairs');
  const sortWish = availableActivity(game, 'sorting');

  const launch = (id: MiniGameCardDef['id']) => {
    game.audio.sparkle();
    handle.close();
    if (id === 'pairs') {
      openPetPlay(game, undefined, 'pairs');
    } else if (id === 'route') {
      openPetPlay(game, undefined, 'route');
    } else if (id === 'sorting') {
      openSorting(game, 'sort');
    } else {
      openSorting(game, 'find');
    }
  };

  const grid = h(
    'div',
    { class: 'mini-hub-grid', 'data-mini-games-hub': 'true' },
    MINI_GAME_CARDS.map((card) => {
      const hasWish = (card.id === 'pairs' && Boolean(pairsWish)) || (card.id === 'sorting' && Boolean(sortWish));
      const lockedPetPlay = (card.id === 'pairs' || card.id === 'route') && !game.s.pet.unlockedActions.includes('play');
      return h(
        'button',
        {
          type: 'button',
          class: `mini-hub-card${hasWish ? ' has-wish' : ''}`,
          'data-mini-game': card.id,
          disabled: lockedPetPlay,
          style: { '--hub-accent': card.accent } as unknown as Record<string, string>,
          onclick: () => launch(card.id),
        },
        h('span', { class: 'mini-hub-ico', 'aria-hidden': 'true' }, card.icon),
        h(
          'div',
          { class: 'mini-hub-copy' },
          h('strong', { class: 'mini-hub-title' }, label(card.en, card.zh)),
          h('p', { class: 'mini-hub-desc' }, label(card.descEn, card.descZh)),
        ),
        hasWish ? h('span', { class: 'mini-hub-wish-pill' }, label('Wish!', '心愿')) : null,
      );
    }),
  );

  const body = h(
    'div',
    { class: 'mini-hub-shell' },
    h(
      'div',
      { class: 'mini-hub-bar' },
      h('span', { class: 'mini-hub-level-pill' }, label(`Adaptive Lv.${lv}`, `智能难度 Lv.${lv}`)),
      h('span', { class: 'muted' }, label('Pick a brain game from your Toy Box!', '从玩具箱挑一个小游戏玩吧！')),
    ),
    grid,
  );

  const handle = openModal({
    title: 'Toy Box Games 益智小游戏角',
    titleContent: label('Toy Box Games', '益智小游戏角'),
    closeContent: label('Close', '关闭'),
    className: 'modal-mini-hub',
    content: body,
  });

  game.speakAction('Toy Box');
  return handle;
}
