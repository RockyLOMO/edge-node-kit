/**
 * 41 号 §5.2 / §14.3 + 43 号 §3 / §11.5：营业时间的服务端权威校验。
 * 打烊后「把已开始的事办完」与「新开业务」必须能区分：前者要有服务端确认过、仍在进行中、
 * 类型对得上的业务记录（shop_operations），且不受固定时限阻断；后者只在营业时间内办理。
 * 旧的 shop_visits.started_at 只是一个时间戳，不再作为授权依据。全部用注入时钟，不等真实时间。
 */
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { STARTER_BACKPACK_ID } from '../../../shared/inventory/inventory.ts';
import { GM_CONFIRMATION, type GmClockWrite, type GmRole, type GmSettingsWrite, type GmWriteReceipt } from '../../../shared/gm/adminProtocol.ts';
import { DEFAULT_GAME_SETTINGS } from '../../../shared/gm/gameSettings.ts';
import { observeClock, type WorldClockSnapshot } from '../../../shared/gm/gmClock.ts';
import type { EconomyCommandResult, EconomyProjectionDto, PhoneClaimResultDto, PhoneSyncResultDto, PhoneThreadPageDto, SessionDto, ShopOperationDto, ShopOperationKind as ProtocolOperationKind, ShopVisitDto } from '../../../shared/protocol.ts';
import type { OpenCharacterResult } from '../../../shared/save/playProtocol.ts';
import type { Db } from '../../src/db.ts';
import {
  commandOperation,
  commandShopPolicy,
  isShopId,
  operationAllowsCommand,
  SHOP_CLOSE_GRACE_MINUTES,
  SHOP_IDS,
  VENUE_HOURS,
  type ShopId,
  type ShopOperationKind as RuleOperationKind,
} from '../../../shared/clock/worldSchedule.ts';
import { buildApp } from '../../src/app.ts';
import { openDb } from '../../src/db.ts';
import { createTestApp, errorOf, send as sendRaw, sendWithObservedClock as send, sessionCookieOf, type TestApp } from '../helpers.ts';

let ctx: TestApp | null = null;
afterEach(async () => {
  await ctx?.cleanup();
  ctx = null;
});

let seq = 0;
let openSeq = 0;
const rid = (): string => `shop_${(++seq).toString(36).padStart(8, '0')}`;

/** 小镇当地 2026-12-09（Asia/Shanghai）HH:mm[:ss.mmm] 的 UTC 毫秒（dayOffset 往后数天） */
const local = (h: number, m: number, dayOffset = 0, sec = 0, ms = 0): number => Date.UTC(2026, 11, 9 + dayOffset, h - 8, m, sec, ms);

type ShopOperationSpec = { operationId: string; kind: 'shopping' | 'work_order' | 'bank_business'; business: string };

/** 70 号：协议 ShopVisitRequest.mapId 的五个营业地点（含星光时尚馆 boutique） */
type VisitMapId = ShopId;

/** 69 号：角色当前标签页的写入会话；经济/来访/手机写接口都携带三个请求头，不再整档 PUT。 */
interface PlayWriter {
  sessionId: string;
  writerEpoch: number;
  dataEpoch: number;
}

const playHeadersOf = (writer: PlayWriter): Record<string, string> => ({
  'x-play-session': writer.sessionId,
  'x-writer-epoch': String(writer.writerEpoch),
  'x-data-epoch': String(writer.dataEpoch),
});

const createCharacterBody = (characterId: string) => ({
  characterId,
  nickname: '小莓',
  appearance: { skin: 'peach', eyes: 'violet' },
  pet: { kind: 'cat', name: '布丁' },
});

interface World {
  app: TestApp['app'];
  cookie: string;
  db: Db;
  addAdmin(username: string): Promise<string>;
  addCharacter(characterId: string): Promise<void>;
  headers(characterId?: string): Record<string, string>;
  setClock(h: number, m: number, dayOffset?: number, sec?: number, ms?: number): void;
  visit(
    mapId: VisitMapId,
    action: 'enter' | 'exit' | 'start' | 'cancel' | 'query',
    operation?: Partial<ShopOperationSpec>,
    characterId?: string,
  ): Promise<{ status: number; body: ShopVisitDto; code?: string }>;
  command(command: Record<string, unknown>, expectedServerRevision?: number | null, operationId?: string | null, characterId?: string): Promise<{ status: number; body: EconomyCommandResult; code?: string }>;
  wallet(): Promise<Record<string, number>>;
}

async function setup(gm = false): Promise<World> {
  const gmRoles = new Map<string, GmRole>();
  const base = await createTestApp({ maxCharacters: 5, registerPerHour: 1000, gmRoles });
  await base.app.close();
  let clockMs = local(10, 0);
  const db = openDb(base.config.dbFile);
  const app = await buildApp({ config: base.config, db, nowMs: () => clockMs });
  await app.ready();
  ctx = { ...base, app, cleanup: async () => app.close() };

  const reg = await send(app, 'POST', '/api/v1/auth/register', { username: 'shop_hours', password: 'correct horse battery' });
  expect(reg.statusCode).toBe(201);
  const cookie = sessionCookieOf(reg.headers['set-cookie']);
  if (gm) gmRoles.set(reg.json<{ session: SessionDto }>().session.user.id, 'admin');

  const writers = new Map<string, PlayWriter>();
  const headers = (characterId = 'c1'): Record<string, string> => {
    const writer = writers.get(characterId);
    if (!writer) throw new Error(`角色 ${characterId} 没有打开的写入会话`);
    return playHeadersOf(writer);
  };
  /** 69 号：真实建角（服务端初始化合法初始角色）+ open 取得当前标签页写入会话 */
  const addCharacter = async (characterId: string): Promise<void> => {
    const created = await sendRaw(app, 'POST', '/api/v1/characters', createCharacterBody(characterId), { cookie });
    expect(created.statusCode, created.body).toBe(200);
    const sessionId = `sess_hours_${(++openSeq).toString(36)}_${characterId}`;
    const openedRes = await sendRaw(app, 'POST', `/api/v1/characters/${characterId}/open`, { sessionId }, { cookie });
    expect(openedRes.statusCode, openedRes.body).toBe(200);
    const opened = openedRes.json<OpenCharacterResult>();
    expect(opened).toMatchObject({ sessionId, writerEpoch: 1, dataEpoch: 1, version: 1 });
    writers.set(characterId, { sessionId: opened.sessionId, writerEpoch: opened.writerEpoch, dataEpoch: opened.dataEpoch });
  };
  await addCharacter('c1');
  return {
    app,
    cookie,
    db,
    addAdmin: async username => {
      const result = await send(app, 'POST', '/api/v1/auth/register', { username, password: 'correct horse battery' });
      expect(result.statusCode).toBe(201);
      gmRoles.set(result.json<{ session: SessionDto }>().session.user.id, 'admin');
      return sessionCookieOf(result.headers['set-cookie']);
    },
    addCharacter,
    headers,
    setClock: (h, m, dayOffset = 0, sec = 0, ms = 0) => {
      clockMs = local(h, m, dayOffset, sec, ms);
    },
    visit: async (mapId, action, operation, characterId = 'c1') => {
      const res = await send(
        app,
        'POST',
        `/api/v1/saves/${characterId}/visit`,
        { mapId, action, ...(operation ? { operation } : {}) },
        { cookie, headers: headers(characterId) },
      );
      if (res.statusCode === 200) return { status: 200, body: res.json<ShopVisitDto>() };
      return { status: res.statusCode, body: undefined as unknown as ShopVisitDto, code: errorOf(res.json()).code };
    },
    command: async (command, expectedServerRevision = null, operationId = null, characterId = 'c1') => {
      const res = await send(
        app,
        'POST',
        `/api/v1/saves/${characterId}/economy/commands`,
        { commandId: rid(), expectedServerRevision, command, operationId },
        { cookie, headers: headers(characterId) },
      );
      if (res.statusCode === 200) return { status: 200, body: res.json<EconomyCommandResult>() };
      return { status: res.statusCode, body: undefined as unknown as EconomyCommandResult, code: errorOf(res.json()).code };
    },
    wallet: async () => (await send(app, 'GET', '/api/v1/saves/c1/economy', undefined, { cookie })).json<{ cashWallet: Record<string, number> }>().cashWallet,
  };
}

// 69 号建角初始钱包：coin_1×6、coin_2×2、coin_5×1、bill_5×1、bill_10×2、bill_20×1（共 60 币）
// 测试里的每笔合法命令都从这份真实初始钱包里出，不再用旧整档 PUT 预置资产。
const exchange = (): Record<string, unknown> => ({ kind: 'bank_exchange', give: { coin_1: 2 }, receive: { coin_2: 1 } });
const deposit = (): Record<string, unknown> => ({ kind: 'bank_deposit', cash: { bill_10: 1 } });
const checkout = (scene: string): Record<string, unknown> => ({
  kind: 'checkout_purchase',
  orderId: rid(),
  scene,
  paid: { coin_5: 1 }, // 1 个番茄 3 币，付 5 找 2
  goods: [{ kind: 'pantry', id: 'tomato', qty: 1 }],
  packing: { buyShoppingBags: 0, allocations: [{ itemKind: 'pantry', sku: 'tomato', qty: 1, target: { kind: 'bag', bagId: STARTER_BACKPACK_ID } }] },
});
/** 70 号时尚馆结账：紫色薰衣草裙 15 币，用初始钱包里的 10 元纸币 + 5 元纸币正好付清 */
const boutiqueCheckout = (): Record<string, unknown> => ({
  kind: 'checkout_purchase',
  orderId: rid(),
  scene: 'boutique',
  paid: { bill_10: 1, bill_5: 1 },
  goods: [{ kind: 'item', id: 'dress_purple', qty: 1 }],
});
const issueWork = (): Record<string, unknown> => ({
  kind: 'issue_market_work_task',
  shiftId: 'shift_01',
  jobKind: 'stock_clerk',
  difficultyTier: 2,
  targets: [{ sku: 'milk', qty: 3 }],
});
const completeWork = (taskId: string): Record<string, unknown> => ({
  kind: 'complete_market_work',
  taskId,
  jobKind: 'stock_clerk',
  completedTargets: [{ sku: 'milk', qty: 3 }],
  independent: true,
  hintsUsed: 0,
});

describe('41 号 + 43 号：打烊后的权威业务校验（按业务记录，不按时间戳）', () => {
  it('shared 两处的店铺业务类型是同一组值；业务记录形状符合协议', () => {
    // shared 模块互不 import：协议里的 ShopOperationKind 与规则里的 ShopOperationKind 在这里做编译期比对
    const rules: Record<RuleOperationKind, ProtocolOperationKind> = { shopping: 'shopping', work_order: 'work_order', bank_business: 'bank_business' };
    const protocol: Record<ProtocolOperationKind, RuleOperationKind> = rules;
    expect(Object.keys(protocol).sort()).toEqual(['bank_business', 'shopping', 'work_order']);
    const sample: ShopOperationDto = {
      operationId: 'op_x', shopId: 'bank', kind: 'bank_business', business: 'exchange', status: 'started', startedAt: 1, endedAt: null, serverRevision: 2,
    };
    expect(operationAllowsCommand(sample, { kind: 'bank_exchange' })).toBe(true);
    const boutiqueSample: ShopOperationDto = {
      operationId: 'op_btq_x', shopId: 'boutique', kind: 'shopping', business: 'boutique_checkout', status: 'started', startedAt: 1, endedAt: null, serverRevision: 2,
    };
    expect(operationAllowsCommand(boutiqueSample, { kind: 'checkout_purchase', scene: 'boutique' })).toBe(true);
    expect(operationAllowsCommand(boutiqueSample, { kind: 'checkout_purchase', scene: 'supermarket' })).toBe(false);
  });

  it('共享规则：完成业务 / 新开业务分得清；一条命令只认类型对得上的业务记录', () => {
    expect(commandShopPolicy('checkout_purchase', 'supermarket')).toEqual({ shop: 'supermarket', afterClose: 'started' });
    expect(commandShopPolicy('checkout_purchase', 'boutique')).toEqual({ shop: 'boutique', afterClose: 'started' });
    expect(commandShopPolicy('checkout_purchase', 'bakery')).toBeNull();
    expect(commandShopPolicy('complete_market_work')).toEqual({ shop: 'supermarket', afterClose: 'started' });
    for (const kind of ['bank_exchange', 'bank_deposit', 'bank_withdraw_deposit', 'bank_claim_interest']) {
      expect(commandShopPolicy(kind)).toEqual({ shop: 'bank', afterClose: 'started' });
    }
    for (const kind of ['issue_market_work_task', 'buy_bag']) expect(commandShopPolicy(kind)).toEqual({ shop: 'supermarket', afterClose: 'open' });
    for (const kind of ['issue_fashion_work', 'fashion_finish', 'fashion_pet']) expect(commandShopPolicy(kind)).toEqual({ shop: 'boutique', afterClose: 'open' });
    for (const kind of ['advance_fashion_work', 'complete_fashion_work', 'cancel_fashion_work']) {
      expect(commandShopPolicy(kind)).toEqual({ shop: 'boutique', afterClose: 'started' });
    }
    for (const kind of ['equip_bag', 'move_bag', 'inventory_transfer', 'consume_item', 'piggy_deposit']) expect(commandShopPolicy(kind)).toBeNull();
    expect(commandOperation('checkout_purchase', 'supermarket')).toEqual({ shop: 'supermarket', kind: 'shopping' });
    expect(commandOperation('checkout_purchase', 'boutique')).toEqual({ shop: 'boutique', kind: 'shopping' });
    expect(commandOperation('complete_market_work')).toEqual({ shop: 'supermarket', kind: 'work_order' });
    expect(commandOperation('bank_deposit')).toEqual({ shop: 'bank', kind: 'bank_business' });
    expect(commandOperation('buy_bag')).toBeNull();
    // 兑换号不能拿去办新存款；查账号可以领利息；别家的店、别类的业务一律不对
    const exchangeTicket = { shopId: 'bank', kind: 'bank_business', business: 'exchange', operationId: 'op_x' };
    expect(operationAllowsCommand(exchangeTicket, { kind: 'bank_exchange' })).toBe(true);
    expect(operationAllowsCommand(exchangeTicket, { kind: 'bank_deposit' })).toBe(false);
    expect(operationAllowsCommand({ ...exchangeTicket, business: 'inquiry' }, { kind: 'bank_claim_interest' })).toBe(true);
    expect(operationAllowsCommand(exchangeTicket, { kind: 'checkout_purchase', scene: 'supermarket' })).toBe(false);
    const workOrder = { shopId: 'supermarket', kind: 'work_order', business: 'stock_clerk', operationId: 'mwt_a' };
    expect(operationAllowsCommand(workOrder, { kind: 'complete_market_work', taskId: 'mwt_a', jobKind: 'stock_clerk' })).toBe(true);
    expect(operationAllowsCommand(workOrder, { kind: 'complete_market_work', taskId: 'mwt_b', jobKind: 'stock_clerk' })).toBe(false);
    expect(operationAllowsCommand(workOrder, { kind: 'checkout_purchase', scene: 'supermarket' })).toBe(false);
    expect(operationAllowsCommand(workOrder, { kind: 'checkout_purchase', scene: 'boutique' })).toBe(false);
    // 70 号：时尚馆收银业务记在 shop_operations（shopping / boutique_checkout），别的店的 shopping 记录不能给时尚馆结账
    const boutiqueTicket = { shopId: 'boutique', kind: 'shopping', business: 'boutique_checkout', operationId: 'op_btq' };
    expect(operationAllowsCommand(boutiqueTicket, { kind: 'checkout_purchase', scene: 'boutique' })).toBe(true);
    expect(operationAllowsCommand(boutiqueTicket, { kind: 'checkout_purchase', scene: 'supermarket' })).toBe(false);
    expect(operationAllowsCommand({ ...boutiqueTicket, shopId: 'supermarket', business: 'shopping' }, { kind: 'checkout_purchase', scene: 'boutique' })).toBe(false);
    expect(operationAllowsCommand(boutiqueTicket, { kind: 'issue_fashion_work' })).toBe(false);
  });

  it('营业中不需要任何业务记录；打烊后没有有效来访一律 409 SHOP_CLOSED 且不动资产', async () => {
    const w = await setup();
    w.setClock(10, 0);
    expect((await w.command(exchange())).status).toBe(200);
    const before = await w.wallet();
    w.setClock(20, 0);
    const closed = await w.command(exchange());
    expect(closed.status).toBe(409);
    expect(closed.code).toBe('SHOP_CLOSED');
    expect(await w.wallet()).toEqual(before);
    // 被拒绝的命令不占用 commandId 的资产：开门后同一类命令可以正常用
    w.setClock(10, 0);
    const again = await w.command(exchange());
    expect(again.status).toBe(200);
    expect(again.body.replayed).toBe(false);
  });

  it('打烊后进店不算有效来访；打烊后也不能再「开始」一笔业务；参数不合法直接 400', async () => {
    const w = await setup();
    w.setClock(20, 0);
    const enter = await w.visit('bank', 'enter');
    expect(enter.status).toBe(200);
    expect(enter.body).toMatchObject({ open: false, visitValid: false, operation: null });
    expect((await w.visit('bank', 'start', { operationId: 'op_closed', kind: 'bank_business', business: 'exchange' })).body).toMatchObject({
      open: false,
      visitValid: false,
      operation: null,
    });
    expect((await w.command(exchange())).code).toBe('SHOP_CLOSED');
    // 超市 21:00 才打烊：22:00 进店同样不算有效来访
    w.setClock(22, 0);
    expect((await w.visit('supermarket', 'enter')).body.visitValid).toBe(false);
    expect((await w.command(checkout('supermarket'))).code).toBe('SHOP_CLOSED');
    // 参数校验（真实写入会话请求头由夹具自动带上）
    const bad = await send(w.app, 'POST', '/api/v1/saves/c1/visit', { mapId: 'bakery', action: 'enter' }, { cookie: w.cookie, headers: w.headers() });
    expect(bad.statusCode).toBe(400);
    const bad2 = await send(w.app, 'POST', '/api/v1/saves/c1/visit', { mapId: 'bank', action: 'walk' }, { cookie: w.cookie, headers: w.headers() });
    expect(bad2.statusCode).toBe(400);
    // 开始业务必须说明是哪一笔
    const bad3 = await send(w.app, 'POST', '/api/v1/saves/c1/visit', { mapId: 'bank', action: 'start' }, { cookie: w.cookie, headers: w.headers() });
    expect(bad3.statusCode).toBe(400);
    // 银行业务的细分必须是已知的
    const bad4 = await send(
      w.app,
      'POST',
      '/api/v1/saves/c1/visit',
      { mapId: 'bank', action: 'start', operation: { operationId: 'op_bad', kind: 'bank_business', business: 'lottery' } },
      { cookie: w.cookie, headers: w.headers() },
    );
    expect(bad4.statusCode).toBe(400);
  });

  it('银行：营业时间内进店并取号 → 打烊后可以办完这一笔；没取号、换了业务、离店后都不行；开始后不再有 30 分钟时限', async () => {
    const w = await setup();
    w.setClock(18, 50);
    expect((await w.visit('bank', 'enter')).body).toMatchObject({ open: true, visitValid: true, operation: null });
    // 还在营业：有没有取号都能办
    w.setClock(18, 55);
    expect((await w.command(exchange())).status).toBe(200);
    // 打烊后、没有取号：纯新业务被拒绝
    w.setClock(19, 10);
    expect((await w.command(deposit())).code).toBe('SHOP_CLOSED');
    // 营业时间内取号（18:59）：服务端确认后才有这笔业务
    w.setClock(18, 59);
    const started = await w.visit('bank', 'start', { operationId: 'op_deposit_1', kind: 'bank_business', business: 'deposit' });
    expect(started.status).toBe(200);
    expect(started.body).toMatchObject({ open: true, visitValid: true, operation: { operationId: 'op_deposit_1', kind: 'bank_business', business: 'deposit', status: 'started' } });
    // 重试登记同一笔：内容一致返回原记录；内容不一致拒绝
    expect((await w.visit('bank', 'start', { operationId: 'op_deposit_1', kind: 'bank_business', business: 'deposit' })).body.operation).toMatchObject({ status: 'started' });
    const mismatch = await w.visit('bank', 'start', { operationId: 'op_deposit_1', kind: 'bank_business', business: 'exchange' });
    expect(mismatch.status).toBe(409);
    expect(mismatch.code).toBe('OPERATION_MISMATCH');
    // 打烊 20 分钟后办完这笔：可以
    w.setClock(19, 20);
    expect((await w.command(deposit(), null, 'op_deposit_1')).status).toBe(200);
    // 拿存款号办兑换：不对（带了业务编号就明确拒绝）；不带编号则是新业务 → 打烊
    const wrong = await w.command(exchange(), null, 'op_deposit_1');
    expect(wrong.status).toBe(409);
    expect(wrong.code).toBe('OPERATION_MISMATCH');
    expect((await w.command(exchange())).code).toBe('SHOP_CLOSED');
    // 另取一张兑换号（开门后）→ 关门后 2 个半小时仍能办：已开始的事不受固定时限阻断
    w.setClock(18, 59, 1);
    expect((await w.visit('bank', 'enter')).body.visitValid).toBe(true);
    expect((await w.visit('bank', 'start', { operationId: 'op_exchange_2', kind: 'bank_business', business: 'exchange' })).body.operation).toMatchObject({ status: 'started' });
    w.setClock(21, 30, 1);
    expect((await w.command(exchange(), null, 'op_exchange_2')).status).toBe(200);
    // 查询：重连后据此知道这笔业务还在
    expect((await w.visit('bank', 'query')).body.operation).toMatchObject({ operationId: 'op_exchange_2', status: 'started' });
    // 离店登记后作废：业务记录取消，不再能凭它办事
    w.setClock(21, 31, 1);
    expect((await w.visit('bank', 'exit')).status).toBe(200);
    expect((await w.visit('bank', 'query')).body.operation).toBeNull();
    expect((await w.command(exchange(), null, 'op_exchange_2')).code).toBe('OPERATION_MISMATCH');
  });

  it('取消一笔进行中的业务：只改记录、不动资产；之后再拿它办事被拒绝', async () => {
    const w = await setup();
    w.setClock(18, 50);
    await w.visit('bank', 'enter');
    await w.visit('bank', 'start', { operationId: 'op_cancel', kind: 'bank_business', business: 'exchange' });
    const before = await w.wallet();
    expect((await w.visit('bank', 'cancel', { operationId: 'op_cancel' })).body.operation).toBeNull();
    expect(await w.wallet()).toEqual(before);
    w.setClock(19, 30);
    expect((await w.command(exchange(), null, 'op_cancel')).code).toBe('OPERATION_MISMATCH');
    // 取消不存在的业务：409
    expect((await w.visit('bank', 'cancel', { operationId: 'op_none' })).code).toBe('OPERATION_MISMATCH');
  });

  it('打烊后的宽限只覆盖请求在打烊前已发出的情况；超过宽限的新业务被拒绝', async () => {
    const w = await setup();
    w.setClock(18, 50);
    await w.visit('bank', 'enter');
    w.setClock(19, SHOP_CLOSE_GRACE_MINUTES - 1);
    expect((await w.command(exchange())).status).toBe(200);
    w.setClock(19, SHOP_CLOSE_GRACE_MINUTES + 1);
    expect((await w.command(exchange())).code).toBe('SHOP_CLOSED');
  });

  it('在店里但 60 分钟没有任何活动、也没有业务记录：来访失效', async () => {
    const w = await setup();
    w.setClock(18, 50);
    await w.visit('bank', 'enter');
    w.setClock(20, 0);
    expect((await w.command(exchange())).code).toBe('SHOP_CLOSED');
  });

  it('超市：打烊前借了车就能结账；打烊后新开工单、买包都不行；已接的工单可以交回（工单编号即业务编号）', async () => {
    const w = await setup();
    // 背上免费双肩包（不受营业表限制）
    expect((await w.command({ kind: 'equip_bag', bagId: STARTER_BACKPACK_ID, slot: 'back' })).status).toBe(200);
    w.setClock(20, 50);
    expect((await w.visit('supermarket', 'enter')).body.visitValid).toBe(true);
    // 没借车：打烊后结账被拒绝（不能空手在打烊后新买）
    w.setClock(21, 10);
    expect((await w.command(checkout('supermarket'))).code).toBe('SHOP_CLOSED');
    // 打烊后借车无效
    expect((await w.visit('supermarket', 'start', { operationId: 'op_cart_late', kind: 'shopping', business: 'shopping' })).body.operation).toBeNull();
    expect((await w.command(checkout('supermarket'))).code).toBe('SHOP_CLOSED');
    // 营业时间内借车（20:55）→ 打烊后结账可以；结账后这笔业务完成
    w.setClock(20, 55);
    expect((await w.visit('supermarket', 'start', { operationId: 'op_cart_1', kind: 'shopping', business: 'shopping' })).body).toMatchObject({
      visitValid: true,
      operation: { kind: 'shopping', status: 'started' },
    });
    w.setClock(21, 20);
    expect((await w.command(checkout('supermarket'), null, 'op_cart_1')).status).toBe(200);
    expect((await w.visit('supermarket', 'query')).body.operation).toBeNull();
    // 打烊后新开工单、买包：纯新业务，被拒绝
    expect((await w.command(issueWork())).code).toBe('SHOP_CLOSED');
    expect((await w.command({ kind: 'buy_bag', bagId: 'bag_tote' })).code).toBe('SHOP_CLOSED');
    // 其它店铺的结账不受超市营业表限制
    const other = await w.command(checkout('bakery'));
    expect(other.status).not.toBe(409);
    // 营业时间内接了工单 → 服务端同时记下这笔业务 → 打烊后 2 个多小时仍能交回
    w.setClock(20, 56);
    const issued = await w.command(issueWork());
    expect(issued.status).toBe(200);
    const taskId = String(issued.body.detail?.taskId);
    expect((await w.visit('supermarket', 'query')).body.operation).toMatchObject({ operationId: taskId, kind: 'work_order', business: 'stock_clerk', status: 'started' });
    w.setClock(23, 20);
    const done = await w.command(completeWork(taskId), null, taskId);
    expect(done.status).toBe(200);
    expect(done.body.detail?.creditedAmount).toBeGreaterThan(0);
    expect((await w.visit('supermarket', 'query')).body.operation).toBeNull();
  });

  it('已完结的业务记录保留 30 天后清理：只删记录，不动资产', async () => {
    const w = await setup();
    w.setClock(20, 55);
    await w.visit('supermarket', 'enter');
    await w.visit('supermarket', 'start', { operationId: 'op_keep', kind: 'shopping', business: 'shopping' });
    await w.visit('supermarket', 'cancel', { operationId: 'op_keep' });
    const count = (): number => (w.db.raw.prepare('SELECT COUNT(*) AS n FROM shop_operations').get() as { n: number }).n;
    expect(count()).toBe(1);
    const before = await w.wallet();
    // 29 天后还在
    w.setClock(12, 0, 29);
    await w.visit('supermarket', 'query');
    expect(count()).toBe(1);
    // 31 天后清掉
    w.setClock(12, 0, 31);
    await w.visit('supermarket', 'query');
    expect(count()).toBe(0);
    expect(await w.wallet()).toEqual(before);
  });

  it('打烊不阻挡查看余额、资产恢复与安全离场：非营业类命令照常', async () => {
    const w = await setup();
    w.setClock(23, 30);
    const piggy = await w.command({ kind: 'piggy_deposit', cash: { coin_1: 3 } });
    expect(piggy.status).toBe(200);
    const proj = await send(w.app, 'GET', '/api/v1/saves/c1/economy', undefined, { cookie: w.cookie });
    expect(proj.statusCode).toBe(200);
    const equip = await w.command({ kind: 'equip_bag', bagId: STARTER_BACKPACK_ID, slot: 'back' });
    expect(equip.status).toBe(200);
    // 不是店铺业务的命令带了业务编号：不认
    const odd = await w.command({ kind: 'piggy_deposit', cash: { coin_1: 1 } }, null, 'op_none');
    expect(odd.code).toBe('OPERATION_MISMATCH');
  });

  it('59 号 U59-05 / 70 号：五家营业时间一张表（含美容院 08:00–21:00 与星光时尚馆 09:00–20:00）；美容院的来访登记走同一扇门，开门 / 打烊那一刻前后 1ms', async () => {
    // 规则本体：五个地点齐全，美容院的新开业务仅营业时间可开始（含 2 分钟宽限）、已签发的工单打烊后可办完
    expect([...Object.keys(VENUE_HOURS)].sort()).toEqual(['bank', 'boutique', 'bus_company', 'hair_salon', 'supermarket']);
    expect([...SHOP_IDS].sort()).toEqual(['bank', 'boutique', 'bus_company', 'hair_salon', 'supermarket']);
    expect(VENUE_HOURS.hair_salon).toEqual({ openMinute: 8 * 60, closeMinute: 21 * 60 });
    expect(VENUE_HOURS.boutique).toEqual({ openMinute: 9 * 60, closeMinute: 20 * 60 });
    expect(isShopId('hair_salon')).toBe(true);
    expect(isShopId('boutique')).toBe(true);
    expect(commandShopPolicy('issue_service_work')).toEqual({ shop: 'hair_salon', afterClose: 'open' });
    expect(commandShopPolicy('beauty_service_purchase')).toEqual({ shop: 'hair_salon', afterClose: 'open' });
    for (const kind of ['advance_service_work', 'complete_service_work', 'cancel_service_work']) {
      expect(commandShopPolicy(kind), kind).toEqual({ shop: 'hair_salon', afterClose: 'started' });
      // 「已开始的事」记在 service_work_tasks，不进 shop_operations：shop_operations 的记录办不了美容院的命令
      expect(commandOperation(kind)?.record, kind).toBe('service_work_tasks');
      expect(operationAllowsCommand({ shopId: 'supermarket', kind: 'work_order', business: 'cashier', operationId: 'mwt_x' }, { kind, taskId: 'mwt_x' })).toBe(false);
    }

    const w = await setup();
    // 开门前 1ms 进店：不算有效来访；开门那一刻进店算
    w.setClock(8, 0, 0, 0, -1);
    expect((await w.visit('hair_salon', 'enter')).body).toMatchObject({ open: false, visitValid: false, operation: null });
    w.setClock(8, 0);
    expect((await w.visit('hair_salon', 'enter')).body).toMatchObject({ open: true, visitValid: true, operation: null });
    // 美容院工单记在自己的任务表：不能在这扇门里登记 shop_operations 的任何一类业务
    expect((await w.visit('hair_salon', 'start', { operationId: 'op_salon', kind: 'work_order', business: 'hair_stylist' })).status).toBe(400);
    expect((await w.visit('hair_salon', 'start', { operationId: 'op_salon', kind: 'bank_business', business: 'exchange' })).status).toBe(400);
    // 真实接口：美容院工单开门那一刻能接、打烊前 1ms 还能接、打烊那一刻（没有宽限：没进过店的 c2）被拒
    const issueSalon = (npcId: string): Record<string, unknown> => ({ kind: 'issue_service_work', shop: 'hair_salon', role: 'wash_assistant', npcId, level: 1, serviceIds: ['wash_bubble'] });
    w.setClock(8, 0, 0, 0, -1);
    expect((await w.command(issueSalon('claire'))).code).toBe('SHOP_CLOSED');
    w.setClock(8, 0);
    const opened = await w.command(issueSalon('claire'));
    expect(opened.status).toBe(200);
    const morningTaskId = String((opened.body.detail?.task as { taskId: string }).taskId);
    w.setClock(21, 0, 0, 0, -1);
    // 打烊前 1ms：早上那张工单早已超时（20 分钟），所以这是新开一张（reused: false、新编号），打烊前仍能新开
    const evening = await w.command(issueSalon('lily'));
    expect(evening.status).toBe(200);
    expect(evening.body.detail).toMatchObject({ reused: false });
    const taskId = String((evening.body.detail?.task as { taskId: string }).taskId);
    expect(taskId).not.toBe(morningTaskId);
    w.setClock(21, 0);
    // 已签发的工单打烊后仍能取消（已开始的事办完为止）
    const cancelled = await w.command({ kind: 'cancel_service_work', taskId });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.detail).toMatchObject({ taskId, status: 'cancelled' });
    // 打烊那一刻：打烊前进店（visitValid 仍为真）的角色在 2 分钟宽限内还能再接一张；没进过店的角色被拒
    expect((await w.visit('hair_salon', 'query')).body).toMatchObject({ open: false, visitValid: true, operation: null });
    expect((await w.command(issueSalon('lily'))).status).toBe(200);
    await w.addCharacter('c2');
    const stranger = await send(
      w.app,
      'POST',
      '/api/v1/saves/c2/economy/commands',
      { commandId: rid(), expectedServerRevision: null, command: issueSalon('claire') },
      { cookie: w.cookie, headers: w.headers('c2') },
    );
    expect(stranger.statusCode).toBe(409);
    expect(errorOf(stranger.body).code).toBe('SHOP_CLOSED');
    // 离店登记作废来访：之后再取就是 visitValid false；美容院的 start 仍然 400
    expect((await w.visit('hair_salon', 'exit')).status).toBe(200);
    expect((await w.visit('hair_salon', 'query')).body).toMatchObject({ open: false, visitValid: false, operation: null });
    w.setClock(22, 30);
    expect((await w.command(issueSalon('grace'))).code).toBe('SHOP_CLOSED');
    expect(SHOP_CLOSE_GRACE_MINUTES).toBe(2);
  });

  it('70 号：星光时尚馆 09:00–20:00；收银业务登记为 boutique_checkout，打烊后凭匹配的业务办完，宽限只认打烊前已进店的人', async () => {
    const w = await setup();
    await w.addCharacter('c2');
    await w.addCharacter('c3');

    // 开门前 1ms：进店不算有效来访，新结账被拒且不动资产
    w.setClock(8, 59, 0, 59, 999);
    expect((await w.visit('boutique', 'enter')).body).toMatchObject({ open: false, visitValid: false, operation: null });
    const beforeOpen = await w.wallet();
    expect((await w.command(boutiqueCheckout())).code).toBe('SHOP_CLOSED');
    expect(await w.wallet()).toEqual(beforeOpen);

    // 开门那一刻可进店；时尚馆的收银业务只能是 kind=shopping、business=boutique_checkout
    w.setClock(9, 0);
    expect((await w.visit('boutique', 'enter')).body).toMatchObject({ open: true, visitValid: true, operation: null });
    const wrongBusiness = await send(
      w.app,
      'POST',
      '/api/v1/saves/c1/visit',
      { mapId: 'boutique', action: 'start', operation: { operationId: 'op_btq_wrong_biz', kind: 'shopping', business: 'shopping' } },
      { cookie: w.cookie, headers: w.headers() },
    );
    expect(wrongBusiness.statusCode).toBe(400);

    // 打烊前：c1、c2、c3 都在营业时间内进店
    w.setClock(19, 55);
    expect((await w.visit('boutique', 'enter')).body).toMatchObject({ open: true, visitValid: true });
    expect((await w.visit('boutique', 'enter', undefined, 'c2')).body).toMatchObject({ open: true, visitValid: true });
    expect((await w.visit('boutique', 'enter', undefined, 'c3')).body).toMatchObject({ open: true, visitValid: true });
    w.setClock(19, 56);
    const started = await w.visit('boutique', 'start', { operationId: 'op_btq_1', kind: 'shopping', business: 'boutique_checkout' });
    expect(started.status).toBe(200);
    expect(started.body).toMatchObject({
      open: true,
      visitValid: true,
      operation: { operationId: 'op_btq_1', shopId: 'boutique', kind: 'shopping', business: 'boutique_checkout', status: 'started' },
    });
    // 同编号同内容重试登记返回原记录
    expect((await w.visit('boutique', 'start', { operationId: 'op_btq_1', kind: 'shopping', business: 'boutique_checkout' })).body.operation).toMatchObject({
      operationId: 'op_btq_1',
      status: 'started',
    });

    // 打烊前 1ms 仍营业；打烊那一刻门店关闭，但来访仍有效、已开始的业务仍在
    w.setClock(19, 59, 0, 59, 999);
    expect((await w.visit('boutique', 'query')).body).toMatchObject({ open: true, visitValid: true, operation: { operationId: 'op_btq_1', status: 'started' } });
    w.setClock(20, 0);
    expect((await w.visit('boutique', 'query')).body).toMatchObject({ open: false, visitValid: true, operation: { operationId: 'op_btq_1', status: 'started' } });

    // 宽限只覆盖打烊前已进店的人：c2 在打烊后 119999ms 还能新结账，120001ms 起 SHOP_CLOSED
    w.setClock(20, 1, 0, 30);
    // c3 在宽限内新取一笔 boutique_checkout 业务：之后宽限结束，仍凭这笔匹配业务办完
    const lateStarted = await w.visit('boutique', 'start', { operationId: 'op_btq_c3', kind: 'shopping', business: 'boutique_checkout' }, 'c3');
    expect(lateStarted.status).toBe(200);
    expect(lateStarted.body).toMatchObject({
      open: false,
      visitValid: true,
      operation: { operationId: 'op_btq_c3', shopId: 'boutique', kind: 'shopping', business: 'boutique_checkout', status: 'started' },
    });
    w.setClock(20, 1, 0, 59, 999);
    const grace = await w.command(boutiqueCheckout(), null, null, 'c2');
    expect(grace.status, JSON.stringify(grace)).toBe(200);
    w.setClock(20, 2, 0, 1);
    expect((await w.command(boutiqueCheckout(), null, null, 'c2')).code).toBe('SHOP_CLOSED');

    // 超过宽限后：没有匹配业务的新结账被拒；凭已开始的 boutique_checkout 业务（同一 operationId）可办完
    w.setClock(20, 5);
    const c3Done = await w.command(boutiqueCheckout(), null, 'op_btq_c3', 'c3');
    expect(c3Done.status, JSON.stringify(c3Done)).toBe(200);
    expect((await w.visit('boutique', 'query', undefined, 'c3')).body.operation).toBeNull();
    w.setClock(20, 10);
    const unmatched = await w.command(boutiqueCheckout(), null, 'op_not_btq');
    expect(unmatched.status).toBe(409);
    expect(unmatched.code).toBe('OPERATION_MISMATCH');
    const done = await w.command(boutiqueCheckout(), null, 'op_btq_1');
    expect(done.status, JSON.stringify(done)).toBe(200);
    expect(done.body.detail).toMatchObject({ total: 15, changeAmount: 0 });
    expect((await w.visit('boutique', 'query')).body).toMatchObject({ open: false, operation: null });
    expect((await w.command(boutiqueCheckout(), null, 'op_btq_1')).code).toBe('OPERATION_MISMATCH');
    expect((await w.command(boutiqueCheckout())).code).toBe('SHOP_CLOSED');
  });
});

describe('68 号：时钟和营业发布对真实事务的影响', () => {
  it('跳时使旧来访失效，已登记存款可完成且利息按现实满 24 小时计', async () => {
    const w = await setup(true);
    const { app, cookie } = w;
    const clock = (expectedRevision: number, time: string | null, actor = cookie, expectedLocalDate = '2026-12-09') => {
      const body: GmClockWrite = {
        requestId: randomUUID(), expectedRevision, expectedLocalDate,
        reason: '验证营业边界', confirmation: GM_CONFIRMATION, scope: 'global',
        mode: time ? 'fixed' : 'inherit', time, ttlMinutes: time ? 60 : null,
      };
      return send(app, 'PUT', '/api/v1/gm/clock', body, { cookie: actor });
    };
    w.setClock(18, 59);
    const observed = await sendRaw(app, 'GET', '/api/v1/world-clock', undefined, { cookie });
    expect(observed.statusCode).toBe(200);
    const original = observeClock(observed.json<WorldClockSnapshot>());
    const missing = await sendRaw(app, 'POST', '/api/v1/saves/c1/visit', { action: 'enter', mapId: 'bank' }, { cookie, headers: w.headers() });
    expect(errorOf(missing.json()).code).toBe('CLOCK_CHANGED');
    expect((await w.visit('bank', 'enter')).body.visitValid).toBe(true);
    expect((await w.visit('bank', 'start', { operationId: 'op_68_deposit', kind: 'bank_business', business: 'deposit' })).body.operation?.status).toBe('started');
    expect((await clock(0, '19:01')).statusCode).toBe(200);
    const stale = await sendRaw(app, 'POST', '/api/v1/saves/c1/economy/commands', {
      commandId: rid(), expectedServerRevision: null, command: exchange(), observedClock: original,
    }, { cookie, headers: w.headers() });
    expect(errorOf(stale.json()).code).toBe('CLOCK_CHANGED');
    expect((await w.visit('bank', 'query')).body).toMatchObject({ open: false, visitValid: false });
    expect((await w.command(exchange())).code).toBe('SHOP_CLOSED');
    const finish = await sendRaw(app, 'POST', '/api/v1/saves/c1/economy/commands', {
      commandId: rid(), expectedServerRevision: null, command: deposit(), operationId: 'op_68_deposit', observedClock: original,
    }, { cookie, headers: w.headers() });
    expect(finish.statusCode, finish.body).toBe(200);
    expect(finish.json<EconomyCommandResult>().projection.serverTimeMs).toBe(local(18, 59));
    expect((await clock(1, null)).statusCode).toBe(200);
    w.setClock(19, 1);
    expect((await w.visit('bank', 'query')).body.visitValid).toBe(false);
    expect((await w.command(exchange())).code).toBe('SHOP_CLOSED');

    const projection = async (): Promise<EconomyProjectionDto> =>
      (await send(app, 'GET', '/api/v1/saves/c1/economy', undefined, { cookie })).json<EconomyProjectionDto>();
    w.setClock(18, 58, 1, 59, 999);
    expect((await projection()).fractionalInterestCents).toBe(0);
    w.setClock(18, 59, 1);
    expect((await projection()).fractionalInterestCents).toBeGreaterThan(0);

    const syncPhone = () => send(app, 'POST', '/api/v1/saves/c1/phone/sync', {}, { cookie, headers: w.headers() });
    expect((await syncPhone()).statusCode).toBe(200);
    const page = await send(app, 'GET', '/api/v1/saves/c1/phone/threads/claire', undefined, { cookie });
    const allowance = page.json<PhoneThreadPageDto>().messages.find(message => message.kind === 'allowance');
    expect(allowance).toBeDefined();
    const message = '/api/v1/saves/c1/phone/messages/' + allowance!.id;
    expect((await send(app, 'POST', message + '/read', {}, { cookie, headers: w.headers() })).statusCode).toBe(200);
    const commandId = rid();
    const claimAllowance = () => send(app, 'POST', message + '/claim', { commandId }, { cookie, headers: w.headers() });
    const initialClaim = await claimAllowance();
    expect(initialClaim.statusCode).toBe(200);
    expect(initialClaim.json<PhoneClaimResultDto>()).toMatchObject({ fullyClaimed: true, replayed: false });

    const baseline = await projection();
    const saveStamp = () => w.db.raw.prepare("SELECT updated_at, server_revision FROM saves WHERE character_id = 'c1'").get();
    const claimRows = () => w.db.raw.prepare("SELECT command_id, amount, created_at FROM economy_claimed_events WHERE character_id = 'c1' ORDER BY event_id").all();
    const saveAt = saveStamp();
    const claimsAt = claimRows();
    // 两位管理员各提交十次。两段世界时刻来回变化，真正的服务器时间固定。
    const actors = [await w.addAdmin('clock_shift_a'), await w.addAdmin('clock_shift_b')];
    for (let cycle = 0; cycle < 10; cycle += 1) {
      const actor = actors[Math.floor(cycle / 5)];
      for (const [step, time] of ['23:59', '00:00'].entries()) {
        const applied = await clock(2 + cycle * 2 + step, time, actor, '2026-12-10');
        expect(applied.statusCode, applied.body).toBe(200);
        expect(applied.json<GmWriteReceipt>().overview).toMatchObject({
          worldTimeMs: step === 0 ? local(23, 59, 1) : local(0, 0, 1),
          serverTimeMs: local(18, 59, 1),
        });
        expect(await projection()).toEqual(baseline);
        const synced = await syncPhone();
        expect(synced.statusCode).toBe(200);
        expect(synced.json<PhoneSyncResultDto>().createdMessageIds).toEqual([]);
        const replay = await claimAllowance();
        expect(replay.statusCode).toBe(200);
        expect(replay.json<PhoneClaimResultDto>().replayed).toBe(true);
        expect(claimRows()).toEqual(claimsAt);
        expect(saveStamp()).toEqual(saveAt);
      }
    }
  });

  it.each(SHOP_IDS)('%s 在发布延时后于旧关门点可办新业务，恢复后按原时间关闭', async shop => {
    const w = await setup(true);
    const { app, cookie } = w;
    const defaults = DEFAULT_GAME_SETTINGS.hours[shop];
    const close = defaults.closeMinute;
    const enterBeforeClose = close - 5;
    const setMinute = (minute: number) => w.setClock(Math.floor(minute / 60), minute % 60);
    const commands: Record<VisitMapId, () => Record<string, unknown>> = {
      bank: exchange,
      supermarket: issueWork,
      bus_company: () => ({ kind: 'issue_bus_work_task', job: 'clerk' }),
      hair_salon: () => ({ kind: 'issue_service_work', shop: 'hair_salon', role: 'wash_assistant', npcId: 'claire', level: 1, serviceIds: ['wash_bubble'] }),
      boutique: boutiqueCheckout,
    };
    const newBusiness = () => commands[shop]();
    setMinute(enterBeforeClose);
    expect((await w.visit(shop, 'enter')).body.visitValid).toBe(true);
    if (shop === 'bank') await w.visit('supermarket', 'enter');
    const observed = await sendRaw(app, 'GET', '/api/v1/world-clock', undefined, { cookie });
    const original = observeClock(observed.json<WorldClockSnapshot>());
    setMinute(close);
    expect((await w.visit(shop, 'query')).body.open).toBe(false);
    setMinute(close + 3);
    expect((await w.command(newBusiness())).code).toBe('SHOP_CLOSED');
    const publish = (expectedRevision: number, closeMinute: number) => {
      const body: GmSettingsWrite = {
        requestId: randomUUID(), expectedRevision, confirmation: GM_CONFIRMATION, reason: '验证营业规则',
        schemaVersion: 1, values: { ...DEFAULT_GAME_SETTINGS, hours: { ...DEFAULT_GAME_SETTINGS.hours, [shop]: { ...defaults, closeMinute } } },
      };
      return send(app, 'PUT', '/api/v1/gm/settings', body, { cookie });
    };
    expect((await publish(0, close + 30)).statusCode).toBe(200);
    const stale = await sendRaw(app, 'POST', '/api/v1/saves/c1/economy/commands', {
      commandId: rid(), expectedServerRevision: null, command: newBusiness(), observedClock: original,
    }, { cookie, headers: w.headers() });
    expect(errorOf(stale.json()).code).toBe('SETTINGS_CHANGED');
    expect((await w.visit(shop, 'query')).body).toMatchObject({ open: true, visitValid: false });
    if (shop === 'bank') expect((await w.visit('supermarket', 'query')).body).toMatchObject({ open: true, visitValid: true });
    expect((await w.visit(shop, 'enter')).body.visitValid).toBe(true);
    expect((await w.command(newBusiness())).status).toBe(200);
    expect((await publish(1, close)).statusCode).toBe(200);
    expect((await w.visit(shop, 'query')).body).toMatchObject({ open: false, visitValid: false });
    expect((await w.command(newBusiness())).code).toBe('SHOP_CLOSED');
  });

  it('司机班次规则提前后，恢复默认也不会再开同一天的已截止班次', async () => {
    const w = await setup(true);
    const { app, cookie } = w;
    w.setClock(20, 50);
    const rule = (expectedRevision: number, cutoff: number) => {
      const body: GmSettingsWrite = {
        requestId: randomUUID(), expectedRevision, confirmation: GM_CONFIRMATION, reason: '验证司机班次恢复',
        schemaVersion: 1, values: { ...DEFAULT_GAME_SETTINGS, driver: { cutoff } },
      };
      return send(app, 'PUT', '/api/v1/gm/settings', body, { cookie });
    };
    const driver = { kind: 'issue_bus_work_task', job: 'driver', routeId: 'bus_1' };
    expect((await w.command(driver)).status).toBe(200);
    const started = (await w.command(driver)).body.detail?.task as { taskId: string };
    expect((await rule(0, 20 * 60 + 45)).statusCode).toBe(200);
    // 仍处于同一工单时只能取回原单。归还原单后，恢复默认不能再开始一笔。
    expect((await w.command(driver)).body.detail?.task).toMatchObject({ taskId: started.taskId });
    expect((await w.command({ kind: 'release_bus_work_task', taskId: started.taskId })).status).toBe(200);
    expect((await rule(1, DEFAULT_GAME_SETTINGS.driver.cutoff)).statusCode).toBe(200);
    expect((await w.command(driver)).code).toBe('COMMAND_REJECTED');
    w.setClock(10, 0, 1);
    expect((await w.command(driver)).status).toBe(200);
  });

});
