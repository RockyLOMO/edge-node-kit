import { describe, expect, it } from 'vitest';
import { defaultBedroomItems } from '../../../src/core/interaction/location';
import { draftFor } from '../../../src/storage/save/actionPolicy';
import { PendingActions } from '../../../src/storage/save/pendingActions';
import { loadContent } from '../../helpers';
import { playFixture } from '../helpers/play';

const content = loadContent();

describe('按变更实例恢复当前房间', () => {
  it('两个不同物件的改变不互相撤销，同一件物品的拿起和收纳不可合并', () => {
    const { play } = playFixture(content);
    try {
      const room = play.model.rooms[0];
      room.sceneItems = defaultBedroomItems();
      const initial = room.sceneItems;
      const queue = new PendingActions();
      const first = structuredClone(initial);
      first[0].location = { kind: 'hand', actorId: 'player', slot: 'right' };
      const take = queue.add('home', draftFor({ type: 'setSceneItems', room: 'home', items: first }, play.model))!;
      expect(take.wire.action.items).toEqual([first[0]]);
      expect(take.wire.action).not.toHaveProperty('hands');
      room.sceneItems = first;
      const other = queue.add('home', draftFor({ type: 'updateSceneItemState', room: 'home', instanceId: first[1].instanceId, state: { open: true } }, play.model))!;
      expect(other.wire.dependsOn).toEqual([]);
      const put = queue.add('home', draftFor({ type: 'setSceneItems', room: 'home', items: initial }, play.model))!;
      expect(put.wire.dependsOn).toEqual([take.wire.opId]);
      expect(queue.settle([{ opId: take.wire.opId, status: 'rejected' }])).toEqual([take, put]);
      expect(queue.actions).toEqual([other]);
    } finally { play.dispose(); }
  });

  it('版本变化后重算手槽，保留服务端的无关物件状态，不回传整房间', async () => {
    const { play, api, opened } = playFixture(content);
    try {
      const initial = defaultBedroomItems();
      play.model.rooms[0].sceneItems = initial;
      play.pump.offline();
      const items = structuredClone(initial);
      items[0].location = { kind: 'hand', actorId: 'player', slot: 'left' };
      expect(await play.submit({ type: 'setSceneItems', room: 'home', items })).toBe(true);
      expect(play.model.inventory.physical!.hands.left_hand).toEqual({ kind: 'scene_item', instanceId: items[0].instanceId });
      const server = structuredClone(initial);
      server[1].state = { switchedOn: true };
      const meta = { characterId: play.id, mapId: 'home', version: 2, dataEpoch: 4 };
      api.changes.mockResolvedValue({ ...meta, changed: [{ domainKey: 'home', mapId: 'home', version: 1, deleted: false,
        view: { rooms: [{ ...opened.view.rooms![0], sceneItems: server }] } }] });
      api.sendActions.mockImplementation(async (_, body) => {
        expect(body.actions[0].action.items).toEqual([items[0]]);
        expect(play.model.rooms[0].sceneItems![1].state).toEqual({ switchedOn: true });
        expect(play.model.inventory.physical!.hands.left_hand?.kind).toBe('scene_item');
        return { ...meta, delta: { ...meta, domains: [] },
          results: [{ opId: body.actions[0].opId, status: 'rejected', reason: 'object_changed' }] };
      });
      expect(await play.pump.flush(true)).toBe(true);
      expect(api.sendActions).toHaveBeenCalledOnce();
      expect(play.model.rooms[0].sceneItems).toEqual(server);
      expect(play.model.inventory.physical!.hands.left_hand).toBeNull();
    } finally { play.dispose(); }
  });
});
