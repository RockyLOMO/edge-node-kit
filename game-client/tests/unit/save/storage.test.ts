import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PLAY_MAP_IDS } from '../../../../shared/save/playProtocol';
import { PLAIN_TOWN_MAP_IDS } from '../../../../shared/save/portals';
import { portalForDeparture, clearPortalTransition } from '../../../src/core/scene/mapRegistry';
import { recordLearning } from '../../../src/core/education/learning';
import { readModel } from '../../../src/storage/save/playSession';
import { loadContent } from '../../helpers';
import { openFixture, playFixture } from '../helpers/play';

const content = loadContent();
const file = (path: string) => new URL('../../../src/' + path, import.meta.url);

describe('当前会话读模型', () => {
  it('不打开旧档、不恢复本地身份、不写角色快照或持久待办', () => {
    for (const name of ['db', 'sync', 'transfer', 'legacy', 'lock', 'repository'])
      expect(existsSync(file('storage/' + name + '.ts'))).toBe(false);
    for (const path of ['auth/account.ts', 'storage/save/playSession.ts', 'storage/save/pendingActions.ts', 'storage/save/syncPump.ts',
      'storage/economyGateway.ts', 'storage/kitchenGateway.ts', 'storage/busGateway.ts', 'activities/home/kitchenHost.ts']) {
      expect(readFileSync(file(path), 'utf8'), path).not.toMatch(/indexedDB|localStorage|sessionStorage|dreamtown\.currentProfile|save-merge/);
    }
  });
  it('房间缺失、角色错位和版本不合法时拒绝进入，不生成空房间覆盖服务端', () => {
    const opened = openFixture(content);
    const view = opened.view;
    expect(() => readModel({ ...view, rooms: [] }, 'c1', 'home', 1)).toThrow();
    expect(() => readModel(view, 'other', 'home', 1)).toThrow();
    expect(() => readModel(view, 'c1', 'home', 0)).toThrow();
    expect(() => readModel({ ...view, mapId: 'garden' }, 'c1', 'garden', 1)).toThrow();
    const town = readModel({ ...view, rooms: undefined, mapId: 'town' }, 'c1', 'town', 2);
    expect(town.rooms).toEqual([]);
    expect(town.garden).toBeUndefined();
    expect(town.profile.lastScene).toBe('town');
  });
  it('店铺的学习摘要可预演听选，不篡改投影，也不覆盖英语屋的历史', () => {
    const { view } = openFixture(content);
    const summary = { characterId: 'c1', skills: {}, levels: {}, streaks: {} };
    const model = readModel({ ...view, mapId: 'boutique', learning: summary }, 'c1', 'boutique', 2);
    const preview = structuredClone(model.learning);
    recordLearning(preview, ['en.word.dress'], 'hinted', 123, '客人的愿望');
    expect(preview.recent).toEqual([{ at: 123, skillId: 'en.word.dress', outcome: 'hinted', label: '客人的愿望' }]);
    expect(preview.skills['en.word.dress'].hinted).toBe(1);
    expect(summary).not.toHaveProperty('recent');
    expect(model.learning.recent).toEqual([]);
    const detail = { ...summary, recent: preview.recent };
    expect(readModel({ ...view, mapId: 'english', learning: detail }, 'c1', 'english', 3).learning.recent).toEqual(preview.recent);
  });
  it('相册区分未下载、失败、已取得空页与稳定分页', async () => {
    const { play, api } = playFixture(content);
    try {
      expect(play.albumState).toBe('notLoaded');
      api.album.mockRejectedValueOnce(new Error('timeout'));
      await play.loadAlbum();
      expect(play.albumState).toBe('failed');
      const page = { characterId: play.id, version: 1, total: 51 };
      const photos = Array.from({ length: 51 }, (_, i) => ({ characterId: play.id, photoId: 'p' + i, createdAt: 100 - i }));
      api.album.mockResolvedValueOnce({ ...page, items: photos.slice(0, 20), nextCursor: '20' })
        .mockResolvedValueOnce({ ...page, items: photos.slice(20, 50), nextCursor: '50' })
        .mockResolvedValueOnce({ ...page, items: photos.slice(50), nextCursor: null });
      await Promise.all([play.loadAlbum(), play.loadAlbum()]);
      expect(play.albumState).toBe('ready');
      expect(play.model.album).toHaveLength(20);
      await play.loadAlbum(true);
      expect(play.model.album).toHaveLength(50);
      await play.loadAlbum(true);
      expect(play.albumCursor).toBeUndefined();
      expect(play.model.album.map(item => item.photoId)).toEqual(photos.map(item => item.photoId).reverse());
      expect(api.album.mock.calls.map(([, cursor]) => cursor)).toEqual([undefined, undefined, '20', '50']);
      const second = playFixture(content);
      try {
        second.api.album.mockResolvedValue({ ...page, total: 0, items: [], nextCursor: null });
        await second.play.loadAlbum();
        expect(second.play.albumState).toBe('ready');
        expect(second.play.model.album).toEqual([]);
      } finally { second.play.dispose(); }
    } finally { play.dispose(); }
  });
  it('恢复相册按域版本接收索引，旧分页晚到不能复活已删除照片', async () => {
    const { play, api } = playFixture(content);
    try {
      let finish!: (page: unknown) => void;
      api.album.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
      const previous = play.loadAlbum();
      play.pump.offline();
      api.changes.mockResolvedValue({
        characterId: play.id, dataEpoch: 4, version: 9, mapId: 'home',
        changed: [{ domainKey: 'album', mapId: 'album', version: 2, deleted: false,
          view: { characterId: play.id, mapId: 'home', album: { items: [], total: 0, nextCursor: null } } }],
      });
      expect(await play.pump.flush(true)).toBe(true);
      expect(play.albumState).toBe('ready');
      finish({ characterId: play.id, version: 1, items: [{ characterId: play.id, photoId: 'deleted' }], nextCursor: 'older' });
      await previous;
      expect(play.version).toBe(9);
      expect(play.model.album).toEqual([]);
      expect(play.albumCursor).toBeUndefined();
    } finally { play.dispose(); }
  });
  it('跨角色的相册页拒绝显示，不把权限错误当作空列表', async () => {
    const { play, api } = playFixture(content);
    try {
      api.album.mockResolvedValue({ characterId: 'another', items: [], nextCursor: null });
      await play.loadAlbum();
      expect(play.albumState).toBe('failed');
      expect(play.model.album).toEqual([]);
      api.album.mockResolvedValue({ characterId: 'c1', items: [{ characterId: 'another', photoId: 'private' }] });
      await play.loadAlbum();
      expect(play.albumState).toBe('failed');
      expect(play.model.album).toEqual([]);
    } finally { play.dispose(); }
  });
  it('12 个在用标识逐对核对，无实体门户的地点不能拼出任意出口', () => {
    clearPortalTransition();
    expect(PLAY_MAP_IDS).toHaveLength(12);
    expect(PLAY_MAP_IDS).toContain('boutique');
    expect(PLAY_MAP_IDS).not.toContain('salon');
    expect(portalForDeparture('c1', 'town', 'salon')).toBeUndefined();
    expect(PLAIN_TOWN_MAP_IDS).not.toContain('boutique');
    const plain: readonly string[] = PLAIN_TOWN_MAP_IDS;
    for (const from of PLAY_MAP_IDS) for (const to of PLAY_MAP_IDS) {
      const expected = from === 'town' && plain.includes(to) ? 'town_to_' + to :
        to === 'town' && plain.includes(from) ? from + '_exit_door' : undefined;
      expect(portalForDeparture('c1', from, to)).toBe(expected);
    }
    expect(portalForDeparture('c1', 'town', 'unregistered')).toBeUndefined();
  });
});
