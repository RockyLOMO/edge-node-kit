/**
 * 43 号 §3 / §11.5 / §14.3：店铺业务记录的客户端规则（开始要等服务端确认；断网不发起新业务；重试沿用同一编号）。
 * 这里不连真实服务：把账号 API 换成假的，只验证「什么情况下发请求、带什么参数、失败时怎么记」。
 */
import { describe, expect, it, vi } from 'vitest';
import type { Game } from '../../../src/game';
import type { ActiveTaskProjection } from '../../../../shared/service/service-contracts';
import type { ShopOperationDto, ShopVisitDto, ShopVisitRequest } from '../../../../shared/protocol';
import { SHOP_IDS } from '../../../../shared/clock/worldSchedule';
import { NetworkError } from '../../../src/auth/api';
import {
  activeOperation,
  bindServiceHost,
  forgetOperations,
  operationIdFor,
  queryShopOperation,
  rememberOperation,
  serviceHostOf,
  shopSessionOf,
  shopVisitRequest,
  startShopOperation,
  endShopSession,
} from '../../../src/ui/scene/service/shopOperation';

const op = (over: Partial<ShopOperationDto> = {}): ShopOperationDto => ({
  operationId: 'op_server_1',
  shopId: 'bank',
  kind: 'bank_business',
  business: 'deposit',
  status: 'started',
  startedAt: 1,
  endedAt: null,
  serverRevision: 7,
  ...over,
});

function fakeGame(recordShopVisit: (body: unknown) => Promise<ShopVisitDto>, canSync = true): { game: Game; calls: unknown[] } {
  const calls: unknown[] = [];
  const game = {
    hasProfile: true,
    s: { profile: { characterId: 'c1' } },
    account: {
      canSync,
      api: {
        recordShopVisit: (_characterId: string, body: unknown) => {
          calls.push(body);
          return recordShopVisit(body);
        },
      },
    },
    play: { online: canSync },
  };
  return { game: game as unknown as Game, calls };
}

describe('43 号：店铺业务记录（客户端）', () => {
  it('断网时不发起新业务：不发请求、不留本地标记', async () => {
    const { game, calls } = fakeGame(async () => ({ serverTimeMs: 1, open: true, visitValid: true, operation: op() }), false);
    const started = await startShopOperation(game, 'bank', 'bank_business', 'deposit');
    expect(started).toMatchObject({ ok: false, offline: true, code: 'OFFLINE' });
    expect(calls).toEqual([]);
    expect(activeOperation(game, 'bank')).toBeNull();
  });

  it('开始一笔业务要等服务端确认；确认后才知道业务编号，且只给对得上的命令用', async () => {
    const { game, calls } = fakeGame(async () => ({ serverTimeMs: 1, open: true, visitValid: true, operation: op() }));
    const started = await startShopOperation(game, 'bank', 'bank_business', 'deposit');
    expect(started.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ mapId: 'bank', action: 'start', operation: { kind: 'bank_business', business: 'deposit' } });
    expect(activeOperation(game, 'bank')).toMatchObject({ operationId: 'op_server_1' });
    // 存款号能办存款和领利息，不能办兑换
    expect(operationIdFor(game, 'bank', { kind: 'bank_deposit' })).toBe('op_server_1');
    expect(operationIdFor(game, 'bank', { kind: 'bank_claim_interest' })).toBe('op_server_1');
    expect(operationIdFor(game, 'bank', { kind: 'bank_exchange' })).toBeNull();
    // 别家店的命令不带这家店的业务编号
    expect(operationIdFor(game, 'supermarket', { kind: 'checkout_purchase', scene: 'supermarket' })).toBeNull();
  });

  it('服务端没有确认（已打烊 / 没有有效来访）：不算开始，不留记录', async () => {
    const { game } = fakeGame(async () => ({ serverTimeMs: 1, open: false, visitValid: true, operation: null }));
    const started = await startShopOperation(game, 'bank', 'bank_business', 'exchange');
    expect(started).toMatchObject({ ok: false, offline: false, code: 'NOT_STARTED' });
    expect(activeOperation(game, 'bank')).toBeNull();
  });

  it('请求超时后重试同一笔：沿用同一个业务编号，不多开一笔', async () => {
    let attempt = 0;
    const { game, calls } = fakeGame(async () => {
      attempt++;
      if (attempt === 1) throw new NetworkError('timeout');
      return { serverTimeMs: 1, open: true, visitValid: true, operation: op({ operationId: 'op_server_2', business: 'exchange' }) };
    });
    const first = await startShopOperation(game, 'bank', 'bank_business', 'exchange');
    expect(first).toMatchObject({ ok: false, offline: true, code: 'OFFLINE' });
    const second = await startShopOperation(game, 'bank', 'bank_business', 'exchange');
    expect(second.ok).toBe(true);
    const ids = calls.map((c) => (c as { operation: { operationId: string } }).operation.operationId);
    expect(ids[0]).toBe(ids[1]);
    expect(operationIdFor(game, 'bank', { kind: 'bank_exchange' })).toBe('op_server_2');
  });

  it('重连后先查真实状态；切换角色时清掉本地缓存', async () => {
    const { game, calls } = fakeGame(async () => ({ serverTimeMs: 1, open: true, visitValid: true, operation: op({ operationId: 'op_real' }) }));
    expect(await queryShopOperation(game, 'bank')).toMatchObject({ operationId: 'op_real' });
    expect(calls[0]).toMatchObject({ mapId: 'bank', action: 'query' });
    // 服务端说已经没有了：本地也清掉
    rememberOperation('c1', 'bank', op({ status: 'completed' }));
    expect(activeOperation(game, 'bank')).toBeNull();
    rememberOperation('c1', 'bank', op({ operationId: 'op_again' }));
    forgetOperations('c1');
    expect(activeOperation(game, 'bank')).toBeNull();
  });
});

describe('43 号 + 59 号 F09：来访请求体是协议登记过的类型，五个营业地点（含美容院）都不再需要类型断言', () => {
  it('shopVisitRequest 对五个营业地点都返回 ShopVisitRequest（hair_salon 已在协议里），动作与业务编号原样带上', () => {
    // 编译期：返回值就是协议类型本身，没有 as；五个地点都在 mapId 的联合类型里
    const mapIds: readonly ShopVisitRequest['mapId'][] = ['supermarket', 'bank', 'bus_company', 'hair_salon', 'boutique'];
    expect([...mapIds].sort()).toEqual([...SHOP_IDS].sort());
    for (const mapId of mapIds) {
      const enter: ShopVisitRequest = shopVisitRequest(mapId, 'enter');
      expect(enter).toEqual({ mapId, action: 'enter' });
      expect(shopVisitRequest(mapId, 'query')).toEqual({ mapId, action: 'query' });
      expect(shopVisitRequest(mapId, 'exit')).toEqual({ mapId, action: 'exit' });
      expect(shopVisitRequest(mapId, 'start', { operationId: 'op_1', kind: 'bank_business', business: 'deposit' })).toEqual({
        mapId,
        action: 'start',
        operation: { operationId: 'op_1', kind: 'bank_business', business: 'deposit' },
      });
    }
    expect(shopVisitRequest('hair_salon', 'cancel', { operationId: 'op_2', kind: 'work_order', business: 'wash_assistant' })).toEqual({
      mapId: 'hair_salon',
      action: 'cancel',
      operation: { operationId: 'op_2', kind: 'work_order', business: 'wash_assistant' },
    });
  });

  it('开始业务 / 查询的答复（服务端时刻 + 此刻未结的工单）交给这家店绑定的服务宿主；会话结束后解绑', async () => {
    const serverTimeMs = Date.UTC(2026, 11, 14, 2, 0, 0);
    const activeTasks: ActiveTaskProjection[] = [{ taskId: 'op_server_1', venueId: 'bank', serviceId: 'deposit', stage: 'active', source: 'shop_operations', rawStatus: 'started', issuedAtMs: serverTimeMs - 1000, serverRevision: 7 }];
    const { game } = fakeGame(async () => ({ serverTimeMs, open: true, visitValid: true, operation: op(), activeTasks }));
    const sink = { rehydrateFromVisit: vi.fn(), close: vi.fn() };
    // 没有绑定：43 号的流程原样
    expect(await startShopOperation(game, 'bank', 'bank_business', 'deposit')).toMatchObject({ ok: true });
    expect(sink.rehydrateFromVisit).not.toHaveBeenCalled();
    bindServiceHost(shopSessionOf(game), 'bank', sink);
    expect(serviceHostOf('c1', 'bank')).toBe(sink);
    expect(await startShopOperation(game, 'bank', 'bank_business', 'deposit')).toMatchObject({ ok: true });
    expect(await queryShopOperation(game, 'bank')).toMatchObject({ operationId: 'op_server_1' });
    expect(sink.rehydrateFromVisit).toHaveBeenCalledTimes(2);
    expect(sink.rehydrateFromVisit.mock.calls[0]![0]).toMatchObject({ serverTimeMs, activeTasks });
    // 会话结束（切换角色）：宿主收到 takeover 并解绑
    expect(activeOperation(game, 'bank')).toMatchObject({ operationId: 'op_server_1' });
    endShopSession('c1', 'switch');
    expect(sink.close.mock.calls).toEqual([['takeover']]);
    expect(serviceHostOf('c1', 'bank')).toBeNull();
  });
});
