import { describe, expect, it, vi } from 'vitest';
import { NetworkError } from '../../../src/auth/api';
import { loadContent } from '../../helpers';
import { playFixture } from '../helpers/play';

const content = loadContent();
const id = 'command-1';
const lost = () => vi.fn().mockRejectedValue(new NetworkError());
const receipt = (status: string, dataEpoch = 4) => ({ version: 2, dataEpoch, receipts: [{ id, kind: 'business', status }] });

describe('同一交易编号丢失回包后的恢复', () => {
  it('交易已执行只拉取变化，读取变化失联时仍保护页面且不自动重发', async () => {
    const { play, api, opened } = playFixture(content);
    const send = lost();
    try {
      await expect(play.transaction(id, send)).rejects.toBeInstanceOf(NetworkError);
      expect(play.pending).toBe(true);
      api.queryReceipts.mockResolvedValue(receipt('applied'));
      const meta = { characterId: 'c1', mapId: 'home', dataEpoch: 4, version: 2 };
      api.changes.mockResolvedValueOnce(meta).mockRejectedValueOnce(new NetworkError());
      expect(await play.pump.flush(true)).toBe(false);
      expect(play.pending).toBe(true);
      api.changes.mockResolvedValue({ ...meta, changed: [{ domainKey: 'profile', mapId: '*', version: 2, deleted: false,
        view: { profile: { ...opened.view.profile, nickname: '确认之后' } } }] });
      expect(await play.pump.flush(true)).toBe(true);
      expect(api.queryReceipts).toHaveBeenCalledTimes(2);
      expect(api.queryReceipts).toHaveBeenCalledWith(play.id, [id]);
      expect(api.cancelReceipt).not.toHaveBeenCalled();
      expect(play.pending).toBe(false);
      expect(play.model.profile.nickname).toBe('确认之后');
      expect(send).toHaveBeenCalledOnce();
    } finally { play.dispose(); }
  });
  it('等待中的命令阻止后续交易，未送达的编号必须先确认撤销', async () => {
    const { play, api } = playFixture(content);
    const send = lost();
    const later = vi.fn();
    try {
      await expect(play.transaction(id, send)).rejects.toBeInstanceOf(NetworkError);
      api.queryReceipts.mockResolvedValueOnce(receipt('pending')).mockResolvedValue(receipt('not_found'));
      expect(await play.pump.flush(true)).toBe(false);
      await expect(play.transaction('other', later)).rejects.toBeInstanceOf(NetworkError);
      expect(later).not.toHaveBeenCalled();
      expect(api.cancelReceipt).not.toHaveBeenCalled();
      api.cancelReceipt.mockResolvedValueOnce({ id, cancelled: false, alreadyExecuted: false })
        .mockResolvedValueOnce({ id, cancelled: true, alreadyExecuted: false });
      expect(await play.pump.flush(true)).toBe(false);
      expect(play.pending).toBe(true);
      expect(await play.pump.flush(true)).toBe(true);
      expect(api.cancelReceipt).toHaveBeenCalledWith('c1', { id, sessionId: 'page-1', writerEpoch: 3 });
      expect(play.pending).toBe(false);
      expect(send).toHaveBeenCalledOnce();
      expect(later).not.toHaveBeenCalled();
    } finally { play.dispose(); }
  });
  it('数据代次变更后冻结，不能套用同名角色回执或继续写入', async () => {
    const { play, api } = playFixture(content);
    try {
      await expect(play.transaction(id, lost())).rejects.toBeInstanceOf(NetworkError);
      api.queryReceipts.mockResolvedValue(receipt('applied', 5));
      expect(await play.pump.flush(true)).toBe(false);
      expect(play.pump.connection).toBe('revoked');
      expect(play.pending).toBe(true);
      expect(await play.submit({ type: 'setNickname', nickname: '替换' })).toBe(false);
      expect(api.sendActions).not.toHaveBeenCalled();
    } finally { play.dispose(); }
  });
});
