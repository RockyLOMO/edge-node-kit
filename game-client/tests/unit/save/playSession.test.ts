import { describe, expect, it } from 'vitest';
import type { SubmitActionsRequest, SubmitActionsResult } from '../../../../shared/save/playProtocol';
import { NetworkError } from '../../../src/auth/api';
import { loadContent } from '../../helpers';
import { playFixture } from '../helpers/play';

const content = loadContent();
function result(input: SubmitActionsRequest, version = 2): SubmitActionsResult {
  const meta = { mapId: 'home' as const, dataEpoch: 4, version };
  return { ...meta, delta: { ...meta, domains: [] },
    results: input.actions.map(item => ({ opId: item.opId, status: 'applied' as const })) };
}
describe('页面级玩家会话', () => {
  it('网络中断时普通操作保持可见，不在点击时探测；恢复只发一次最终位置', async () => {
    const { play, api, hooks, opened } = playFixture(content);
    try {
      play.pump.offline();
      for (let i = 0; i < 100; i++) {
        expect(await play.submit({ type: 'setCurtains', room: 'home', open: i % 2 === 0 })).toBe(true);
      }
      expect(play.queue.size).toBe(1);
      expect(play.model.rooms[0].curtainsOpen).toBe(false);
      expect(api.sendActions).not.toHaveBeenCalled();
      expect(hooks.verify).not.toHaveBeenCalled();
      api.sendActions.mockImplementation(async body => {
        expect(body).toBe(play.id);
        const request = api.sendActions.mock.lastCall![1] as SubmitActionsRequest;
        const response = result(request);
        response.delta.domains.push({ domainKey: 'home', mapId: 'home', version: 2, deleted: false,
          view: { rooms: [{ ...opened.view.rooms![0], curtainsOpen: false }] } });
        return response;
      });
      expect(await play.pump.flush(true)).toBe(true);
      expect(api.sendActions).toHaveBeenCalledOnce();
      const [, request] = api.sendActions.mock.calls[0];
      expect(request).toMatchObject({ sessionId: play.sessionId, writerEpoch: 3, dataEpoch: 4, version: 1 });
      expect(request.actions).toHaveLength(1);
      expect(request.actions[0].action).toEqual({ type: 'setCurtains', room: 'home', open: false });
      expect(play.model.rooms[0].curtainsOpen).toBe(false);
      expect(play.queue.size).toBe(0);
    } finally { play.dispose(); }
  });
  it('回包丢失按原 opId 核对，写入已经生效时不再发请求', async () => {
    const { play, api, opened } = playFixture(content);
    try {
      api.sendActions.mockRejectedValueOnce(new NetworkError());
      await play.submit({ type: 'setNickname', nickname: '开心' });
      const opId = play.queue.actions[0].wire.opId;
      expect(await play.pump.flush()).toBe(false);
      api.queryReceipts.mockResolvedValue({ receipts: [{ id: opId, status: 'applied' }], dataEpoch: 4, version: 2 });
      api.changes.mockResolvedValue({ characterId: play.id, dataEpoch: 4, version: 2, mapId: 'home',
        changed: [{ domainKey: 'core', mapId: '*', version: 2, view: { profile: { ...opened.view.profile, nickname: '开心' } } }] });
      expect(await play.pump.flush(true)).toBe(true);
      expect(api.queryReceipts).toHaveBeenCalledWith(play.id, [opId]);
      expect(api.sendActions).toHaveBeenCalledOnce();
      expect(play.model.profile.nickname).toBe('开心');
      expect(play.pending).toBe(false);
    } finally { play.dispose(); }
  });
  it('拒绝时只还原相关操作，不能撤销同批其他操作', async () => {
    const { play, api, hooks, opened } = playFixture(content);
    try {
      const pet = play.model.pet.name;
      await play.submit({ type: 'renamePet', name: '毛毛' });
      await play.submit({ type: 'setNickname', nickname: '开心' });
      api.sendActions.mockImplementation(async (_id, request) => {
        const ack = result(request);
        ack.results[0].status = 'rejected';
        ack.delta.domains.push({ domainKey: 'core', mapId: '*', version: 2, deleted: false,
          view: { profile: { ...opened.view.profile, nickname: '开心' } } });
        return ack;
      });
      expect(await play.pump.flush()).toBe(true);
      expect(play.model.pet.name).toBe(pet);
      expect(play.model.profile.nickname).toBe('开心');
      expect(hooks.rejected).toHaveBeenCalledOnce();
    } finally { play.dispose(); }
  });
  it('角色数据代次变化时冻结，不把旧页面操作重放到新档', async () => {
    const { play, api } = playFixture(content);
    try {
      play.pump.offline();
      await play.submit({ type: 'setNickname', nickname: '开心' });
      api.changes.mockResolvedValue({ characterId: play.id, dataEpoch: 5, version: 2, mapId: 'home', changed: [] });
      expect(await play.pump.flush(true)).toBe(false);
      expect(play.pump.connection).toBe('revoked');
      expect(play.queue.size).toBe(1);
      expect(api.sendActions).not.toHaveBeenCalled();
      expect(await play.submit({ type: 'renamePet', name: '毛毛' })).toBe(false);
    } finally { play.dispose(); }
  });
});
