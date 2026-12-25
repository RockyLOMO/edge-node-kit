import { beginReceipt } from '../../../src/storage/economyReceipt';
/**
 * 权威经济投影的「读」不能动同步状态（48 号三机门禁实测查出的回归）。
 *
 * 2026-12-11 的门禁里 `32-parent-cloud`「冲突时家长中心给出两个选择」在测试服1 上失败：进小镇时读公交卡走的是
 * 「对齐本地镜像」的那条路，它把本地当前版本整个记成已上传——刚写进本地的「到访小镇」就再也没传，另一台设备看不到。
 * 这里钉住两件事：读票卡 / 乘车 / 任务是纯读；要刷新本地镜像时，先把没上传的进度传上去，传不上去就不动本地。
 */
import { describe, expect, it } from 'vitest';
import { NetworkError } from '../../../src/auth/api';
import { DEFAULT_FASHION_DESIGN } from '../../../../shared/actor/fashionDesign';
import type { EconomyProjectionDto } from '../../../../shared/protocol';
import type { SaveData } from '../../../src/core/types';
import { readActiveBusRide, readBusCard } from '../../../src/storage/busGateway';
import { economyGateway } from '../../../src/storage/economyGateway';
import { loadContent, NOW } from '../../helpers';
import { playFixture } from '../helpers/play';

const content = loadContent();

const NO_CASH = { coin_1: 0, coin_2: 0, coin_5: 0, bill_5: 0, bill_10: 0, bill_20: 0, bill_50: 0 };
/** 云端那一份钱包：和本地不一样（7 个 1 元币），用来分辨「本地钱包有没有被云端覆盖」 */
const CLOUD_CASH = { ...NO_CASH, coin_1: 7 };
const CLOUD_COINS = 7;

/** 一份和这个角色一致的权威投影；patch 里写云端不一样的地方 */
function projectionOf(save: SaveData, patch: Partial<EconomyProjectionDto> = {}): EconomyProjectionDto {
  const inv = save.inventory;
  return {
    serverRevision: 1,
    serverTimeMs: NOW,
    coins: inv.coins,
    cashWallet: { ...(inv.cashWallet ?? NO_CASH) },
    piggyBank: { ...(inv.piggyBank ?? NO_CASH) },
    walletTier: inv.walletTier ?? 'starter',
    ownedWallets: inv.ownedWallets ? [...inv.ownedWallets] : ['starter'],
    walletReceipts: inv.walletReceipts ? [...inv.walletReceipts] : [],
    piggyReceipts: inv.piggyReceipts ? [...inv.piggyReceipts] : [],
    bankDeposits: [],
    fractionalInterestCents: 0,
    claimableInterestCoins: 0,
    ownedItems: [...inv.ownedItems],
    ownedThemes: [...inv.ownedThemes],
    pantry: {},
    treats: {},
    busCard: null,
    busRide: null,
    busWork: null,
    ...patch,
  } as EconomyProjectionDto;
}

describe('权威交易与版本投影', () => {
  it('读公交卡和乘车不提交在途操作，也不覆盖钱包', async () => {
    const { api, play, game } = playFixture(content);
    try {
      await play.submit({ type: 'setCurtains', room: 'home', open: false });
      api.getEconomy.mockResolvedValue(projectionOf(game.s, { coins: CLOUD_COINS, cashWallet: CLOUD_CASH }));
      expect(await readBusCard(game)).toEqual({ ok: true, value: null });
      expect(await readActiveBusRide(game)).toEqual({ ok: true, value: null });
      expect(play.queue.size).toBe(1);
      expect(api.sendActions).not.toHaveBeenCalled();
      expect(game.s.inventory.coins).toBe(60);
      play.pump.offline();
      expect(await readBusCard(game)).toMatchObject({ ok: false, offline: true });
      expect(await economyGateway.refreshProjection(game)).toBeNull();
      expect(api.getEconomy).toHaveBeenCalledTimes(2);
    } finally { play.dispose(); }
  });

  it('权威投影更新与同时排队的窗帘操作都保留，旧版本不能回滚', async () => {
    const { play, game } = playFixture(content);
    try {
      const receipt = beginReceipt(game);
      const original = projectionOf(game.s);
      await play.submit({ type: 'setCurtains', room: 'home', open: false });
      expect(await receipt.apply({ ...original, serverRevision: 2, coins: CLOUD_COINS, cashWallet: CLOUD_CASH })).toBe(true);
      expect(game.s.inventory.coins).toBe(CLOUD_COINS);
      expect(game.s.rooms[0].curtainsOpen).toBe(false);
      expect(play.queue.size).toBe(1);
      await receipt.apply(original);
      expect(game.s.inventory.coins).toBe(CLOUD_COINS);
      expect(play.version).toBe(2);
      play.dispose();
      expect(await receipt.apply({ ...original, serverRevision: 3 })).toBe(false);
    } finally { play.dispose(); }
  });

  it('制衣回执同步清稿版本，旧回执和不完整投影不能复活草稿或覆盖下一件作品', async () => {
    const { play, game } = playFixture(content);
    try {
      const receipt = beginReceipt(game);
      const draft = {
        version: 1, id: 'design_check', mode: 'personal', step: 2, assisted: [0],
        wrap: false, revision: 5, design: { ...DEFAULT_FASHION_DESIGN },
      } as const;
      const previous = projectionOf(game.s, {
        serverRevision: 6, fashionDraftRevision: 5, fashionDraft: { ...draft, assisted: [0] },
      });
      expect(await receipt.apply(previous)).toBe(true);
      expect(game.s.inventory.fashionDraft).toEqual(draft);
      const completed = projectionOf(game.s, {
        serverRevision: 7, fashionDraftRevision: 6, fashionDraft: null,
      });
      expect(await receipt.apply(completed)).toBe(true);
      expect(game.s.inventory.fashionDraft).toBeNull();
      expect(game.s.inventory.fashionDraftRevision).toBe(6);
      expect(play.queue.size).toBe(0);
      await receipt.apply(previous);
      expect(game.s.inventory.fashionDraft).toBeNull();
      expect(await receipt.apply({ ...previous, serverRevision: 8, fashionDraftRevision: 7 })).toBe(false);
      expect(await receipt.apply({ ...completed, serverRevision: 8, fashionDraftRevision: undefined })).toBe(false);
      expect(game.s.inventory.fashionDraftRevision).toBe(6);
      const next = { ...draft, assisted: [], id: 'design_next', revision: 7 };
      expect(await play.submit({ type: 'saveFashionDraft', expectedRevision: 6, draft: next })).toBe(true);
      await receipt.apply(completed);
      expect(game.s.inventory.fashionDraft).toEqual(next);
      expect(play.queue.size).toBe(1);
    } finally { play.dispose(); }
  });

  it('付款先排空前置操作，未成功时不得向经济接口提交', async () => {
    const { play, game, api } = playFixture(content);
    try {
      await play.submit({ type: 'setCurtains', room: 'home', open: false });
      api.sendActions.mockRejectedValue(new NetworkError());
      const command = { kind: 'buy_bag', defId: 'shopping_bag' } as const;
      const result = await economyGateway.submit(game, command, { commandId: 'fixed-id' });
      expect(result).toMatchObject({ ok: false, commandId: 'fixed-id' });
      expect(api.postEconomyCommand).not.toHaveBeenCalled();
      expect(play.queue.size).toBe(1);
      expect(play.queue.actions[0].uncertain).toBe(true);
    } finally { play.dispose(); }
  });
});
