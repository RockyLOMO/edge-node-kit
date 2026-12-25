import { expect, it } from 'vitest';
import { playFixture } from '../helpers/play';
import { loadContent, photoFixture } from '../../helpers';

it('60 张历史照片分三页按需读取，改设置不拉图片，不重复请求已读页', async () => {
  const { api, play, game } = playFixture(loadContent());
  try {
    expect(play.albumState).toBe('notLoaded');
    const { svg: _svg, ...metadata } = photoFixture(game.s);
    for (let page = 0; page < 3; page++) {
      const items = Array.from({ length: 20 }, (_, i) => ({
        ...metadata, photoId: 'photo-' + (page * 20 + i), characterId: play.id,
        pngRef: { sha256: 'a'.repeat(64), bytes: 8 }, createdAt: 60 - page * 20 - i,
      }));
      api.album.mockResolvedValueOnce({ characterId: play.id, items, total: 60, nextCursor: page === 2 ? null : String(page + 1) });
      await Promise.all([play.loadAlbum(page > 0), play.loadAlbum(page > 0)]);
      expect(game.s.album.length).toBe((page + 1) * 20);
    }
    expect(play.albumState).toBe('ready');
    await play.loadAlbum(true);
    await play.submit({ type: 'setSettings', patch: { restMinutes: 37 } });
    expect(api.album).toHaveBeenCalledTimes(3);
    expect(game.s.settings.restMinutes).toBe(37);
    expect(game.s.album.every(item => !item.png && !item.svg)).toBe(true);
    expect(JSON.stringify(play.queue.actions[0].wire)).not.toContain('photo-');
  } finally { play.dispose(); }
});
