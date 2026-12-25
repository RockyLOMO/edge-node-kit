import { vi } from 'vitest';
import type { Content } from '../../../src/core/content';
import type { Game } from '../../../src/game';
import type { ApiClient } from '../../../src/auth/api';
import type { OpenCharacterResult, PlayViewDto } from '../../../../shared/save/playProtocol';
import { PlaySession } from '../../../src/storage/save/playSession';
import { freshSave, NOW } from '../../helpers';

export function openFixture(content: Content, id = 'c1', sessionId = 'page-1'): OpenCharacterResult {
  const save = freshSave(content, id);
  const { profile, progress, inventory, pet, npcs, quests, settings, rooms } = save;
  return {
    sessionId, version: 1, writerEpoch: 3, dataEpoch: 4, mapId: 'home', serverTimeMs: NOW, pendingReceipts: [],
    view: { characterId: id, mapId: 'home', profile, progress, inventory, pet, npcs, quests, settings,
      rooms: rooms.filter(room => room.roomId === id + ':home') } as unknown as PlayViewDto,
  };
}

export function playFixture(content: Content) {
  const opened = openFixture(content);
  const api = {
    getEconomy: vi.fn(), postEconomyCommand: vi.fn(), sendActions: vi.fn(), queryReceipts: vi.fn(), cancelReceipt: vi.fn(), album: vi.fn(),
    changes: vi.fn().mockResolvedValue({ characterId: 'c1', dataEpoch: 4, version: 1, mapId: 'home', changed: [] }),
  };
  const hooks = { changed: vi.fn(), verify: vi.fn().mockResolvedValue(true), rejected: vi.fn(), status: vi.fn() };
  const play = new PlaySession('c1', opened, api as unknown as ApiClient, content, hooks);
  const game = { play, account: { user: { id: 'user1' }, canSync: true, ready: true, api },
    get s() { return play.model; }, hasProfile: true } as unknown as Game;
  return { game, play, api, hooks, opened };
}
