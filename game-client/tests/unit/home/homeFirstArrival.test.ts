/**
 * 53 号 §12.1 U06：首次入屋落点与普通回家/门户完全隔离、一次性消费不重播、12 组合出生点合法无阻。
 */
import { describe, expect, it } from 'vitest';
import { Game } from '../../../src/game';
import { HOME_FIRST_ARRIVAL, HOME_ENTRY_ARRIVAL, consumePortalArrival, preparePortalTransition } from '../../../src/core/scene/mapRegistry';
import { buildHomeStarterLayout } from '../../../src/core/home/homeStarterLayout';
import { HOME_MIN_COL, HOME_TOTAL_COLS } from '../../../src/core/home/room';
import { buildNavGrid, isPixelPassable } from '../../../src/core/home/roomNav';
import { openFixture } from '../helpers/play';
import { createNewSave } from '../../../src/core/rules';
import { loadContent } from '../../helpers';

const content = loadContent();

describe('53 号 U06（homeFirstArrival）：首次客厅出生契约与一次性消费', () => {
  it('HOME_FIRST_ARRIVAL 与 HOME_ENTRY_ARRIVAL 严格分离且 12 组合全部可通行、互不重占', () => {
    expect(HOME_FIRST_ARRIVAL.zoneId).toBe('living');
    expect(HOME_FIRST_ARRIVAL.facing).toBe('down');
    expect(HOME_ENTRY_ARRIVAL.zoneId).toBe('entryway');
    expect(HOME_FIRST_ARRIVAL.point).not.toEqual(HOME_ENTRY_ARRIVAL.point);
    expect(HOME_FIRST_ARRIVAL.point).not.toEqual(HOME_FIRST_ARRIVAL.petPoint);

    for (const themeId of ['strawberry', 'starry', 'garden']) {
      for (const petKind of ['cat', 'dog', 'rabbit', 'duck'] as const) {
        const save = createNewSave(
          {
            characterId: `c_${themeId}_${petKind}`,
            nickname: '星语',
            appearance: { skin: 'peach', eyes: 'violet' },
            outfit: { dress: 'dress_pink' },
            themeId,
            petKind,
            petName: '棉花糖',
          },
          content,
          1000,
        );
        const { placed } = buildHomeStarterLayout(content, petKind, 1000);
        expect(save.rooms[0].furniture.length).toBe(placed.length);
        const nav = buildNavGrid(content.furniture, save.rooms[0].furniture, { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
        expect(isPixelPassable(nav, HOME_FIRST_ARRIVAL.point.x, HOME_FIRST_ARRIVAL.point.y), `${themeId}/${petKind}`).toBe(true);
        expect(isPixelPassable(nav, HOME_FIRST_ARRIVAL.petPoint.x, HOME_FIRST_ARRIVAL.petPoint.y), `${themeId}/${petKind} pet`).toBe(true);
      }
    }
  });

  it('firstHomeId 仅绑定新创建角色且消费一次；重新打开、切换角色或从镇回屋不再重播', async () => {
    const g = globalThis as Record<string, unknown>;
    const prevDoc = g.document;
    const prevWin = g.window;
    g.document = { addEventListener: () => {}, removeEventListener: () => {}, documentElement: { dataset: {} as Record<string, string> } };
    g.window = { addEventListener: () => {}, removeEventListener: () => {}, localStorage: undefined, matchMedia: () => ({ matches: false }) };
    try {
      const game = new Game();
      game.content = content;
      game.account = {
        ready: true, canSync: true, user: { id: 'u1', username: 'test' },
        api: {
          createCharacter: async ({ characterId }: { characterId: string }) => ({ characterId }),
          closeCharacter: async () => undefined,
          openCharacter: async (id: string, { sessionId }: { sessionId: string }) => openFixture(content, id, sessionId),
        },
      } as unknown as Game['account'];
      game.weather = {
        open: async () => undefined,
        close: () => undefined,
      } as unknown as Game['weather'];

      // 创建 c1：首进消费一次，第二次即返回 false
      const r1 = await game.createProfile({
        characterId: 'c1',
        nickname: '一',
        appearance: { skin: 'peach', eyes: 'violet' },
        outfit: { dress: 'dress_pink' },
        petKind: 'cat',
        petName: '小橘',
        themeId: 'strawberry',
      });
      expect(r1?.ok).toBe(true);
      expect(game.consumeFirstHome()).toBe(true);
      expect(game.consumeFirstHome()).toBe(false);

      // 重新打开老角色 c1：不再触发首次入屋
      const reopen = await game.openProfile('c1');
      expect(reopen.ok).toBe(true);
      expect(game.consumeFirstHome()).toBe(false);

      // 创建 c2 后直接 openProfile 回到 c1：openProfile 清空 firstHomeId，不跨角错播
      expect(await game.closeProfile()).toBe(true);
      await game.createProfile({
        characterId: 'c2',
        nickname: '二',
        appearance: { skin: 'peach', eyes: 'violet' },
        outfit: { dress: 'dress_pink' },
        petKind: 'dog',
        petName: '豆豆',
        themeId: 'starry',
      });
      await game.openProfile('c1');
      expect(game.consumeFirstHome()).toBe(false);

      // 从小镇门户回小屋走 HOME_ENTRY_ARRIVAL，而不是 HOME_FIRST_ARRIVAL
      preparePortalTransition('c1', 'town', 'town_to_home');
      const arrival = consumePortalArrival('c1', 'home');
      expect(arrival?.zoneId).toBe(HOME_ENTRY_ARRIVAL.zoneId);
      expect(arrival?.point).toEqual(HOME_ENTRY_ARRIVAL.point);
    } finally {
      if (prevDoc === undefined) delete g.document;
      else g.document = prevDoc;
      if (prevWin === undefined) delete g.window;
      else g.window = prevWin;
    }
  });
});
