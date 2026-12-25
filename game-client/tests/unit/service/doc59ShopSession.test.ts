/**
 * 59 号 F09 / U59-05 / U59-09：四个营业地点统一的营业会话（shopOperation / shopVisit）。
 * 不连真实服务：把账号 API 与同步状态换成假的，验证「什么情况下发请求、带什么参数、缓存怎么隔离、会话结束后哪些回调必须失效」。
 * 夹具沿用 doc43ShopOperation.test.ts 的 fakeGame 做法，补上账号、同步订阅和真实 SceneScope。
 */
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { Game } from '../../../src/game';
import type { ActiveTaskProjection } from '../../../../shared/service/service-contracts';
import type { ShopOperationDto, ShopVisitDto, ShopVisitRequest } from '../../../../shared/protocol';
import { SHOP_IDS } from '../../../../shared/clock/worldSchedule';
import { ApiError, NetworkError } from '../../../src/auth/api';
import type { ServiceSettlementAdapter } from '../../../src/core/service/contracts';
import { ServiceRegistry } from '../../../src/core/service/serviceRuntime';
import { registerFourCoreVenues, type FourCoreVenueAdapters } from '../../../src/core/service/fourVenuesAdapter';
import type { Connection as SyncState } from '../../../src/storage/save/syncPump';
import { SceneScope } from '../../../src/ui/scope';
import {
  activeOperation,
  activeShopSession,
  bindServiceHost,
  cancelShopOperation,
  endShopSession,
  forgetOperations,
  isShopSessionCurrent,
  onShopSessionEnd,
  operationIdFor,
  queryShopOperation,
  recordsOperations,
  rememberOperation,
  serviceHostOf,
  shopSessionCacheKey,
  shopSessionOf,
  startShopOperation,
  SHOP_SESSION_ADAPTERS,
  type ShopId,
  type ShopServiceHost,
} from '../../../src/ui/scene/service/shopOperation';
import { registerShopVisit } from '../../../src/ui/scene/service/shopVisit';
import { createSceneServiceHost, type RehydrateVisitResult } from '../../../src/ui/scene/service/serviceRuntime';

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
const dto = (operation: ShopOperationDto | null): ShopVisitDto => ({ serverTimeMs: 1, open: true, visitValid: true, operation });
const enterWith = (operation: ShopOperationDto | null) => async (): Promise<ShopVisitDto> => dto(operation);

type Responder = (characterId: string, body: ShopVisitRequest) => Promise<ShopVisitDto>;

interface Fake {
  readonly game: Game;
  readonly calls: Array<{ characterId: string; body: ShopVisitRequest }>;
  /** 改同步状态并通知订阅者（模拟 game.play 的 emit） */
  setSyncState(state: SyncState): void;
  /** 此刻还挂着的同步订阅数 */
  readonly syncSubscriptions: number;
}

function fakeGame(opts: { accountId?: string; characterId: string; canSync?: boolean; respond?: Responder }): Fake {
  const calls: Array<{ characterId: string; body: ShopVisitRequest }> = [];
  let state: SyncState = 'online';
  const listeners = new Set<() => void>();
  const respond: Responder = opts.respond ?? (async () => dto(null));
  const game = {
    hasProfile: true,
    s: { profile: { characterId: opts.characterId } },
    account: {
      canSync: opts.canSync ?? true,
      user: opts.accountId ? { id: opts.accountId, username: 'someone', createdAt: '' } : null,
      api: {
        recordShopVisit: (characterId: string, body: ShopVisitRequest): Promise<ShopVisitDto> => {
          calls.push({ characterId, body });
          return respond(characterId, body);
        },
      },
    },
    play: {
      get online() { return state === 'online' && (opts.canSync ?? true); },
      subscribe: (fn: () => void): (() => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      pump: { get connection() { return state; } },
    },
  };
  return {
    game: game as unknown as Game,
    calls,
    setSyncState(next: SyncState): void {
      state = next;
      for (const fn of [...listeners]) fn();
    },
    get syncSubscriptions(): number {
      return listeners.size;
    },
  };
}

/** 让已经发出的登记请求的答复落地 */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const actions = (fake: Fake, action: ShopVisitRequest['action']): Array<{ characterId: string; mapId: string }> =>
  fake.calls.filter((c) => c.body.action === action).map((c) => ({ characterId: c.characterId, mapId: c.body.mapId }));

/** 每个用例用到的角色：用完结束会话，不留给下一个用例 */
const used = new Set<string>();
const track = (fake: Fake, characterId: string): Fake => {
  used.add(characterId);
  expect(fake.game.s.profile.characterId).toBe(characterId);
  return fake;
};

afterEach(() => {
  for (const id of used) endShopSession(id, 'superseded');
  used.clear();
});

describe('59 会话：四个营业地点统一走会话模块', () => {
  it('59 会话: 适配表登记了四个营业地点（与 shared 的营业目录同一份）；超市和银行的业务记在 shop_operations，公交和美容院记在自己的任务表里', () => {
    expect(Object.keys(SHOP_SESSION_ADAPTERS).sort()).toEqual([...SHOP_IDS].sort());
    const expected: Readonly<Record<ShopId, boolean>> = { supermarket: true, bank: true, bus_company: false, hair_salon: false, boutique: true };
    for (const shop of SHOP_IDS) expect(recordsOperations(shop), shop).toBe(expected[shop]);
  });

  it('59 会话: 业务记在自己任务表里的店不从 startShopOperation 发起业务、不查询、不取消（不发请求），如实告诉调用方', async () => {
    const bus = fakeGame({ characterId: 'bus_1' });
    expect(await startShopOperation(bus.game, 'bus_company', 'shopping', 'ticket'), 'bus_company start').toEqual({
      ok: false,
      offline: false,
      code: 'NOT_RECORDED',
      messageEn: 'This venue starts its business through its own tasks.',
      messageZh: '这家店的业务由对应的任务直接开始，不需要单独登记',
    });
    const salon = fakeGame({ characterId: 'salon_1' });
    expect(await startShopOperation(salon.game, 'hair_salon', 'work_order', 'wash_assistant')).toMatchObject({ ok: false, offline: false, code: 'NOT_RECORDED' });
    expect(await queryShopOperation(bus.game, 'bus_company')).toBeNull();
    expect(await cancelShopOperation(salon.game, 'hair_salon', 'op_x')).toBe(false);
    expect(bus.calls).toEqual([]);
    expect(salon.calls).toEqual([]);
    used.add('bus_1');
    used.add('salon_1');
  });

  it('59 会话: 四家店的进店 / 出店登记都发给服务端（美容院也在内），带对角色和地点', async () => {
    for (const shop of SHOP_IDS) {
      const characterId = `visit_${shop}`;
      used.add(characterId);
      const fake = fakeGame({ characterId });
      const scope = new SceneScope();
      registerShopVisit(fake.game, scope, shop);
      await flush();
      scope.dispose();
      expect(fake.calls.map((c) => ({ characterId: c.characterId, body: c.body })), shop).toEqual([
        { characterId, body: { mapId: shop, action: 'enter' } },
        { characterId, body: { mapId: shop, action: 'exit' } },
      ]);
    }
  });

  it('59 会话: 超市和银行的原有流程不变：开始业务等服务端确认、带业务编号的命令、收银台办完自己清掉、银行取号业务与取消', async () => {
    const fake = track(fakeGame({ characterId: 'legacy_1', respond: async (_id, body) => dto(body.action === 'start' || body.action === 'query' ? op({ shopId: body.mapId as 'supermarket' | 'bank', kind: body.operation?.kind ?? 'shopping', business: body.operation?.business ?? '' }) : null) }), 'legacy_1');
    const started = await startShopOperation(fake.game, 'supermarket', 'shopping', 'shopping');
    expect(started).toMatchObject({ ok: true, operation: { operationId: 'op_server_1', shopId: 'supermarket', kind: 'shopping', business: 'shopping' } });
    expect(fake.calls[0]!.body).toEqual({ mapId: 'supermarket', action: 'start', operation: { operationId: expect.any(String), kind: 'shopping', business: 'shopping' } });
    expect(operationIdFor(fake.game, 'supermarket', { kind: 'checkout_purchase', scene: 'supermarket' })).toBe('op_server_1');
    // 别家店的命令不带这家店的业务编号
    expect(operationIdFor(fake.game, 'bank', { kind: 'bank_deposit' })).toBeNull();
    // 收银台办完（checkoutCounter 的调用方式）：场景自己清掉
    rememberOperation('legacy_1', 'supermarket', null);
    expect(activeOperation(fake.game, 'supermarket')).toBeNull();
    // 银行：取号开始一笔兑换业务；存款命令不认这张号
    expect(await startShopOperation(fake.game, 'bank', 'bank_business', 'exchange')).toMatchObject({ ok: true });
    expect(activeOperation(fake.game, 'bank')).toMatchObject({ operationId: 'op_server_1', business: 'exchange' });
    expect(operationIdFor(fake.game, 'bank', { kind: 'bank_exchange' })).toBe('op_server_1');
    expect(operationIdFor(fake.game, 'bank', { kind: 'bank_deposit' })).toBeNull();
    expect(await cancelShopOperation(fake.game, 'bank', 'op_server_1')).toBe(true);
    expect(fake.calls.at(-1)!.body).toMatchObject({ mapId: 'bank', action: 'cancel', operation: { operationId: 'op_server_1' } });
    // 服务端明确拒绝（4xx）：这笔作废，原因如实带回
    const rejected = fakeGame({ characterId: 'legacy_2', respond: async () => { throw new ApiError('FORBIDDEN', 403, 'nope'); } });
    expect(await startShopOperation(rejected.game, 'bank', 'bank_business', 'deposit')).toEqual({ ok: false, offline: false, code: 'FORBIDDEN', messageEn: 'nope', messageZh: 'nope' });
    used.add('legacy_2');
  });

  it('59 会话: 断网时不发起新业务、不留本地标记；重连（offline → idle）后补登记并取回真实状态', async () => {
    const offline = track(fakeGame({ characterId: 'offline_1', canSync: false }), 'offline_1');
    expect(await startShopOperation(offline.game, 'bank', 'bank_business', 'deposit')).toMatchObject({ ok: false, offline: true, code: 'OFFLINE' });
    expect(offline.calls).toEqual([]);
    expect(activeOperation(offline.game, 'bank')).toBeNull();
    // 进店登记之后的重连：同步状态从 offline 回到 idle 时补一次登记，场景的 onOperation 再收到一次真实状态
    const re = track(fakeGame({ characterId: 'reconnect_1', respond: enterWith(op({ operationId: 'op_real' })) }), 'reconnect_1');
    const scope = new SceneScope();
    const hook = vi.fn();
    registerShopVisit(re.game, scope, 'bank', { onOperation: hook });
    await flush();
    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook).toHaveBeenLastCalledWith(op({ operationId: 'op_real' }));
    re.setSyncState('offline');
    re.setSyncState('offline');
    await flush();
    expect(actions(re, 'enter')).toHaveLength(1);
    re.setSyncState('online');
    await flush();
    expect(actions(re, 'enter')).toEqual([{ characterId: 'reconnect_1', mapId: 'bank' }, { characterId: 'reconnect_1', mapId: 'bank' }]);
    expect(hook).toHaveBeenCalledTimes(2);
    scope.dispose();
  });
});

describe('59 会话：缓存按 账号 | 角色 | 会话实例 | 地点 隔离', () => {
  it('59 会话: 缓存键四个部分都在；不同角色、不同地点互相看不到对方的业务；换了账号同一位角色的缓存也是另一份', async () => {
    const a = track(fakeGame({ accountId: 'acct_a', characterId: 'iso_1', respond: enterWith(op({ operationId: 'op_a' })) }), 'iso_1');
    const ref = shopSessionOf(a.game);
    expect(shopSessionCacheKey(ref, 'bank')).toBe(`acct_a|iso_1|${ref.instance}|bank`);
    expect(await queryShopOperation(a.game, 'bank')).toMatchObject({ operationId: 'op_a' });
    // 同一角色、另一家店：没有记录
    expect(activeOperation(a.game, 'supermarket')).toBeNull();
    // 另一位角色（同一账号）：看不到 iso_1 的业务
    const other = track(fakeGame({ accountId: 'acct_a', characterId: 'iso_2' }), 'iso_2');
    expect(activeOperation(other.game, 'bank')).toBeNull();
    expect(activeOperation(a.game, 'bank')).toMatchObject({ operationId: 'op_a' });
    // 同一位角色、换了账号：再进店就结束旧账号那次的会话，另开一个实例，缓存是另一份（空的）；
    // 旧账号那边的读取也认不出新会话
    const b = track(fakeGame({ accountId: 'acct_b', characterId: 'iso_1' }), 'iso_1');
    expect(isShopSessionCurrent(ref)).toBe(true);
    expect(shopSessionOf(b.game).instance).toBe(ref.instance + 1);
    expect(isShopSessionCurrent(ref)).toBe(false);
    expect(activeOperation(b.game, 'bank')).toBeNull();
    expect(activeOperation(a.game, 'bank')).toBeNull();
  });

  it('59 会话: 切换角色（forgetOperations / endShopSession）清掉旧角色的缓存和待确认编号，不动新角色的记录', async () => {
    let attempt = 0;
    const old = track(
      fakeGame({
        characterId: 'switch_1',
        respond: async () => {
          attempt++;
          if (attempt === 1) throw new NetworkError('timeout');
          return dto(op({ operationId: 'op_retry' }));
        },
      }),
      'switch_1',
    );
    // 请求没收到答复：待确认的业务编号留着，同一会话里重试沿用同一个编号
    expect(await startShopOperation(old.game, 'bank', 'bank_business', 'deposit')).toMatchObject({ ok: false, offline: true });
    const pendingId = old.calls[0]!.body.operation!.operationId;
    const reasons: string[] = [];
    onShopSessionEnd(shopSessionOf(old.game), (reason) => reasons.push(reason));
    // 切换角色：会话结束（game.ts 走的就是 forgetOperations），缓存和待确认编号一起清掉
    expect(endShopSession('switch_1', 'switch')).toBe(true);
    expect(reasons).toEqual(['switch']);
    expect(activeShopSession('switch_1')).toBeNull();
    expect(endShopSession('switch_1', 'switch')).toBe(false);
    // 新角色有自己的一笔业务，不受影响
    const next = track(fakeGame({ characterId: 'switch_2', respond: enterWith(op({ operationId: 'op_next' })) }), 'switch_2');
    await queryShopOperation(next.game, 'bank');
    expect(activeOperation(next.game, 'bank')).toMatchObject({ operationId: 'op_next' });
    // 旧角色回来（新会话实例）：待确认的编号不跨会话沿用，重新生成一个
    expect(await startShopOperation(old.game, 'bank', 'bank_business', 'deposit')).toMatchObject({ ok: true });
    expect(old.calls[1]!.body.operation!.operationId).not.toBe(pendingId);
    forgetOperations('switch_1');
    expect(activeOperation(next.game, 'bank')).toMatchObject({ operationId: 'op_next' });
    expect(activeOperation(old.game, 'bank')).toBeNull();
  });
});

describe('59 会话：退出 / 被接管 / 旧回调', () => {
  it('59 会话: 被接管（同步状态 revoked）结束这位角色的会话：缓存清掉、回调收到 revoked、来访登记留着的监听立刻撤掉、之后不再补登记', async () => {
    const fake = track(fakeGame({ characterId: 'revoke_1', respond: enterWith(op({ operationId: 'op_rev' })) }), 'revoke_1');
    const scope = new SceneScope();
    const hook = vi.fn();
    registerShopVisit(fake.game, scope, 'bank', { onOperation: hook });
    const reasons: string[] = [];
    onShopSessionEnd(shopSessionOf(fake.game), (reason) => reasons.push(reason));
    await flush();
    expect(hook).toHaveBeenCalledTimes(1);
    expect(activeOperation(fake.game, 'bank')).toMatchObject({ operationId: 'op_rev' });
    expect(fake.syncSubscriptions).toBe(1);
    fake.setSyncState('revoked');
    expect(reasons).toEqual(['revoked']);
    expect(activeShopSession('revoke_1')).toBeNull();
    expect(fake.syncSubscriptions).toBe(0);
    expect(activeOperation(fake.game, 'bank')).toBeNull();
    // 之后同步状态恢复也不补登记（这台设备上的会话已经结束）
    fake.setSyncState('online');
    await flush();
    expect(actions(fake, 'enter')).toHaveLength(1);
    scope.dispose();
    // 会话已经结束、这位角色没有更新的会话：场景卸载时照旧替她注销来访
    expect(actions(fake, 'exit')).toEqual([{ characterId: 'revoke_1', mapId: 'bank' }]);
  });

  it('59 会话: 旧会话迟到的答复不会记到新角色头上，也不会回调旧场景的 onOperation；迟到的 start 答复返回 SESSION_ENDED', async () => {
    let resolveEnter: (value: ShopVisitDto) => void = () => undefined;
    const late = new Promise<ShopVisitDto>((resolve) => {
      resolveEnter = resolve;
    });
    const old = track(fakeGame({ characterId: 'late_1', respond: () => late }), 'late_1');
    const oldScope = new SceneScope();
    const oldHook = vi.fn();
    registerShopVisit(old.game, oldScope, 'supermarket', { onOperation: oldHook });
    // 答复还在路上：切换到了另一位角色，她也在超市，拿到了自己的业务
    forgetOperations('late_1');
    const cur = track(fakeGame({ characterId: 'late_2', respond: enterWith(op({ shopId: 'supermarket', kind: 'shopping', business: 'shopping', operationId: 'op_new' })) }), 'late_2');
    registerShopVisit(cur.game, new SceneScope(), 'supermarket');
    await flush();
    expect(activeOperation(cur.game, 'supermarket')).toMatchObject({ operationId: 'op_new' });
    resolveEnter(dto(op({ shopId: 'supermarket', kind: 'shopping', business: 'shopping', operationId: 'op_late' })));
    await flush();
    expect(oldHook).not.toHaveBeenCalled();
    expect(activeShopSession('late_1')).toBeNull();
    expect(activeOperation(cur.game, 'supermarket')).toMatchObject({ operationId: 'op_new' });
    // 迟到的 start 答复：会话已经结束，这笔不记到任何人头上
    let resolveStart: (value: ShopVisitDto) => void = () => undefined;
    const lateStart = new Promise<ShopVisitDto>((resolve) => {
      resolveStart = resolve;
    });
    const starter = track(fakeGame({ characterId: 'late_3', respond: (_id, body) => (body.action === 'start' ? lateStart : Promise.resolve(dto(null))) }), 'late_3');
    const inFlight = startShopOperation(starter.game, 'bank', 'bank_business', 'deposit');
    endShopSession('late_3', 'logout');
    resolveStart(dto(op({ operationId: 'op_late_start' })));
    expect(await inFlight).toEqual({ ok: false, offline: false, code: 'SESSION_ENDED', messageEn: "This character's session has ended. Please visit the shop again.", messageZh: '这位角色的会话已经结束了，请重新进店办理' });
    // 在已经结束的会话上登记结束回调：不登记、不补发
    let fired = false;
    onShopSessionEnd({ accountId: '', characterId: 'late_3', instance: 1 }, () => {
      fired = true;
    });
    endShopSession('late_3', 'switch');
    expect(fired).toBe(false);
    oldScope.dispose();
  });

  it('59 会话: 旧场景卸载时的离店登记：换了角色照旧替旧角色注销、不碰新角色；同一位角色已重新进店时不注销、不清新会话的缓存', async () => {
    // (1) 切换到另一位角色
    const oldChar = track(fakeGame({ characterId: 'exit_1' }), 'exit_1');
    const oldScope = new SceneScope();
    registerShopVisit(oldChar.game, oldScope, 'bank');
    await flush();
    forgetOperations('exit_1');
    const newChar = track(fakeGame({ characterId: 'exit_2', respond: enterWith(op({ operationId: 'op_new' })) }), 'exit_2');
    const newScope = new SceneScope();
    registerShopVisit(newChar.game, newScope, 'bank');
    await flush();
    oldScope.dispose();
    expect([...oldChar.calls, ...newChar.calls].filter((c) => c.body.action === 'exit').map((c) => c.characterId)).toEqual(['exit_1']);
    expect(activeOperation(newChar.game, 'bank')).toMatchObject({ operationId: 'op_new' });
    newScope.dispose();

    // (2) 同一位角色被接管后重新进店：旧场景晚一步才卸载
    const first = track(fakeGame({ characterId: 'exit_3', respond: enterWith(op({ operationId: 'op_old' })) }), 'exit_3');
    const firstScope = new SceneScope();
    registerShopVisit(first.game, firstScope, 'bank');
    await flush();
    expect(activeOperation(first.game, 'bank')).toMatchObject({ operationId: 'op_old' });
    first.setSyncState('revoked');
    const second = track(fakeGame({ characterId: 'exit_3', respond: enterWith(op({ operationId: 'op_fresh' })) }), 'exit_3');
    const secondScope = new SceneScope();
    registerShopVisit(second.game, secondScope, 'bank');
    await flush();
    expect(activeOperation(second.game, 'bank')).toMatchObject({ operationId: 'op_fresh' });
    firstScope.dispose();
    // 旧场景的离店不发给服务端（会注销掉新会话的来访），也没有清掉新会话的缓存
    expect([...first.calls, ...second.calls].filter((c) => c.body.action === 'exit')).toEqual([]);
    expect(activeOperation(second.game, 'bank')).toMatchObject({ operationId: 'op_fresh' });
    secondScope.dispose();
    expect([...first.calls, ...second.calls].filter((c) => c.body.action === 'exit').map((c) => c.characterId)).toEqual(['exit_3']);
  });
});

// ───────────────────── 59 号补充 1：营业会话把答复交给服务宿主 ─────────────────────

/** 2026-12-14 10:00 北京时间 */
const OPEN_AT = Date.UTC(2026, 11, 14, 2, 0, 0);
const salonTask = (over: Partial<ActiveTaskProjection> = {}): ActiveTaskProjection => ({
  taskId: 'svc_live',
  venueId: 'hair_salon',
  serviceId: 'hair_stylist',
  stage: 'active',
  source: 'service_work_tasks',
  rawStatus: 'servicing',
  roleId: 'hair_stylist',
  customerId: 'npc_mia',
  issuedAtMs: OPEN_AT - 60_000,
  ...over,
});
const visitWith = (activeTasks: ActiveTaskProjection[] | undefined, serverTimeMs = OPEN_AT + 5000): ShopVisitDto => ({ serverTimeMs, open: true, visitValid: true, operation: null, ...(activeTasks ? { activeTasks } : {}) });

function createRegistry(): ServiceRegistry {
  const registry = new ServiceRegistry('production');
  const make = (venueId: keyof FourCoreVenueAdapters): ServiceSettlementAdapter => ({
    adapterId: `auth:${venueId}`,
    venueId,
    isAuthoritative: true,
    async issue(input) {
      return { taskId: input.taskId, stage: 'issued' };
    },
    async settle(input) {
      return { taskId: input.taskId, authoritative: true, stage: 'settled', settledAtMs: OPEN_AT, rewardCoins: 20 };
    },
    async cancel(input) {
      return { taskId: input.taskId, stage: input.reason === 'expired' ? 'expired' : 'cancelled', cancelledAtMs: OPEN_AT, reason: input.reason };
    },
  });
  registerFourCoreVenues(registry, { supermarket: make('supermarket'), bank: make('bank'), hair_salon: make('hair_salon'), bus_company: make('bus_company'), boutique: make('boutique') });
  return registry;
}

/** 真实的 SceneServiceHost 外面包一层 spy：断言的是「会话层什么时候把什么交给它」 */
interface HostSink extends ShopServiceHost {
  rehydrateFromVisit: Mock<(visit: ShopVisitDto) => RehydrateVisitResult>;
  close: Mock<(reason: 'takeover') => void>;
}
function createServiceHost(venueId: 'bank' | 'hair_salon', scope: SceneScope): { sink: HostSink; host: ReturnType<typeof createSceneServiceHost> } {
  const host = createSceneServiceHost({ venueId, scope, registry: createRegistry(), actorId: 'c1', initialServerMs: OPEN_AT, domainEventBus: { publish: () => true }, documentTarget: null });
  const sink: HostSink = {
    rehydrateFromVisit: vi.fn((visit: ShopVisitDto) => host.rehydrateFromVisit(visit)),
    close: vi.fn((reason: 'takeover') => host.close(reason)),
  };
  return { sink, host };
}

describe('59 会话：答复交给服务宿主（补充 1）', () => {
  it('59 会话: registerShopVisit 带 serviceHost：每份进店答复（含重连补登记）都交给宿主——校准服务端时刻、恢复本店未结的工单；美容院也一样', async () => {
    const fake = track(fakeGame({ characterId: 'host_salon', respond: async () => visitWith([salonTask()]) }), 'host_salon');
    const scope = new SceneScope();
    const { sink, host } = createServiceHost('hair_salon', scope);
    registerShopVisit(fake.game, scope, 'hair_salon', { serviceHost: sink });
    await flush();
    expect(fake.calls.map((c) => c.body)).toEqual([{ mapId: 'hair_salon', action: 'enter' }]);
    expect(sink.rehydrateFromVisit).toHaveBeenCalledTimes(1);
    expect(sink.rehydrateFromVisit.mock.calls[0]![0]).toMatchObject({ serverTimeMs: OPEN_AT + 5000, activeTasks: [salonTask()] });
    expect(host.serverClock.nowMs()).toBe(OPEN_AT + 5000);
    expect(host.getWorkOrder('svc_live')).toMatchObject({ authoritativeStage: 'active', rehydrated: true, customerId: 'npc_mia', roleId: 'hair_stylist' });
    expect(serviceHostOf('host_salon', 'hair_salon')).toBe(sink);
    // 重连补登记的答复也交给它（只有一份工单：原样复用，不重复）
    fake.setSyncState('offline');
    fake.setSyncState('online');
    await flush();
    expect(sink.rehydrateFromVisit).toHaveBeenCalledTimes(2);
    expect(host.listWorkOrders()).toHaveLength(1);
    scope.dispose();
    // 场景卸载即解绑：之后的答复不再交给旧宿主
    expect(serviceHostOf('host_salon', 'hair_salon')).toBeNull();
    expect(sink.close).not.toHaveBeenCalled();
  });

  it('59 会话: 会话结束（被接管 / 切换角色 / 退出 / 换账号）通知宿主按 takeover 释放本地的租约与预览，不取消服务端任务；迟到的进店答复不再交给它', async () => {
    // (1) 被接管
    const revoked = track(fakeGame({ characterId: 'host_revoke', respond: async () => visitWith([salonTask()]) }), 'host_revoke');
    const scope = new SceneScope();
    const { sink, host } = createServiceHost('hair_salon', scope);
    registerShopVisit(revoked.game, scope, 'hair_salon', { serviceHost: sink });
    await flush();
    const order: string[] = [];
    await host.startWorkOrder({
      taskId: 'local-1',
      serviceId: 'hair_stylist',
      customerId: 'npc_sam',
      onReleaseLease: () => order.push('participantLease'),
      onReleaseQueueSlot: () => order.push('queueSlot'),
      onReleaseStation: () => order.push('stationOccupancy'),
      onReleaseActionLock: () => order.push('actionLock'),
    });
    host.resources.acquirePreviewAppearanceOverride('local-1', 'preview:npc_sam', 'npc_sam', ['hair_style_bob'], () => order.push('previewAppearanceOverride'));
    revoked.setSyncState('revoked');
    expect(sink.close).toHaveBeenCalledTimes(1);
    expect(sink.close.mock.calls[0]![0]).toBe('takeover');
    expect(host.closedReason).toBe('takeover');
    expect(order).toEqual(['previewAppearanceOverride', 'actionLock', 'stationOccupancy', 'queueSlot', 'participantLease']);
    expect(host.listWorkOrders()).toEqual([]);
    expect(serviceHostOf('host_revoke', 'hair_salon')).toBeNull();
    scope.dispose();

    // (2) 迟到的进店答复：会话已经结束，不交给任何宿主
    let resolveEnter: (value: ShopVisitDto) => void = () => undefined;
    const late = track(fakeGame({ characterId: 'host_late', respond: () => new Promise<ShopVisitDto>((resolve) => {
      resolveEnter = resolve;
    }) }), 'host_late');
    const lateScope = new SceneScope();
    const lateHost = createServiceHost('hair_salon', lateScope);
    registerShopVisit(late.game, lateScope, 'hair_salon', { serviceHost: lateHost.sink });
    forgetOperations('host_late');
    resolveEnter(visitWith([salonTask()]));
    await flush();
    // 会话结束那一刻宿主已经按 takeover 关掉；迟到的答复不再交给它
    expect(lateHost.sink.close.mock.calls).toEqual([['takeover']]);
    expect(lateHost.sink.rehydrateFromVisit).not.toHaveBeenCalled();
    lateScope.dispose();

    // (3) 切换角色 / 退出 / 换账号：同样是 takeover
    for (const [characterId, end] of [
      ['host_switch', () => endShopSession('host_switch', 'switch')],
      ['host_logout', () => endShopSession('host_logout', 'logout')],
      ['host_super', () => forgetOperations('host_super')],
    ] as const) {
      const fake = track(fakeGame({ characterId }), characterId);
      const s = new SceneScope();
      const h = createServiceHost('bank', s);
      registerShopVisit(fake.game, s, 'bank', { serviceHost: h.sink });
      await flush();
      expect(h.sink.close).not.toHaveBeenCalled();
      end();
      expect(h.sink.close.mock.calls).toEqual([['takeover']]);
      expect(h.host.closedReason).toBe('takeover');
      s.dispose();
    }
  });

  it('59 会话: 开始业务 / 查询 / 取消的答复也交给绑定的宿主（服务端时刻 + 此刻未结的工单）；没绑宿主的店什么都不发生', async () => {
    const openBankTask = salonTask({ taskId: 'op_bank_x', venueId: 'bank', serviceId: 'deposit', stage: 'active', source: 'shop_operations', rawStatus: 'started' });
    delete (openBankTask as { roleId?: string }).roleId;
    delete (openBankTask as { customerId?: string }).customerId;
    const fake = track(fakeGame({ characterId: 'host_ops', respond: async (_id, body) => ({ ...visitWith(body.action === 'exit' ? undefined : [openBankTask], OPEN_AT + 9000), operation: body.action === 'exit' ? null : op({ shopId: 'bank' }) }) }), 'host_ops');
    // 没有绑定：原有的超市 / 银行调用方照旧，不报错
    expect(await startShopOperation(fake.game, 'bank', 'bank_business', 'deposit')).toMatchObject({ ok: true });
    const scope = new SceneScope();
    const { sink, host } = createServiceHost('bank', scope);
    expect(bindServiceHost({ accountId: '', characterId: 'host_ops', instance: 999 }, 'bank', sink)()).toBeUndefined();
    expect(serviceHostOf('host_ops', 'bank')).toBeNull();
    scope.own(bindServiceHost(shopSessionOf(fake.game), 'bank', sink));
    expect(await queryShopOperation(fake.game, 'bank')).toMatchObject({ operationId: 'op_server_1' });
    expect(sink.rehydrateFromVisit).toHaveBeenCalledTimes(1);
    expect(sink.rehydrateFromVisit.mock.calls[0]![0]).toMatchObject({ serverTimeMs: OPEN_AT + 9000, activeTasks: [expect.objectContaining({ taskId: 'op_bank_x' })] });
    // 顾客业务的投影不带顾客：顾客就是这位角色（c1），工单在银行的宿主里恢复
    expect(host.getWorkOrder('op_bank_x')).toMatchObject({ authoritativeStage: 'active', customerId: 'c1' });
    expect(await startShopOperation(fake.game, 'bank', 'bank_business', 'deposit')).toMatchObject({ ok: true });
    expect(await cancelShopOperation(fake.game, 'bank', 'op_server_1')).toBe(true);
    expect(sink.rehydrateFromVisit).toHaveBeenCalledTimes(3);
    expect(host.serverClock.nowMs()).toBe(OPEN_AT + 9000);
    // 场景卸载解绑：之后的答复不再交给它
    scope.dispose();
    expect(serviceHostOf('host_ops', 'bank')).toBeNull();
    await queryShopOperation(fake.game, 'bank');
    expect(sink.rehydrateFromVisit).toHaveBeenCalledTimes(3);
  });

  it('59 会话: 宿主是消费者：它抛错也不改变会话层自己的结果（开始业务照样算开始、查询照样返回记录、取消照样成功）', async () => {
    const fake = track(fakeGame({ characterId: 'host_throw', respond: async (_id, body) => ({ ...visitWith(undefined), operation: body.action === 'start' || body.action === 'query' ? op() : null }) }), 'host_throw');
    bindServiceHost(shopSessionOf(fake.game), 'bank', {
      rehydrateFromVisit: () => {
        throw new Error('host bug');
      },
      close: () => undefined,
    });
    expect(await startShopOperation(fake.game, 'bank', 'bank_business', 'deposit')).toMatchObject({ ok: true, operation: { operationId: 'op_server_1' } });
    expect(await queryShopOperation(fake.game, 'bank')).toMatchObject({ operationId: 'op_server_1' });
    expect(activeOperation(fake.game, 'bank')).toMatchObject({ operationId: 'op_server_1' });
    expect(await cancelShopOperation(fake.game, 'bank', 'op_server_1')).toBe(true);
    expect(activeOperation(fake.game, 'bank')).toBeNull();
  });
});
