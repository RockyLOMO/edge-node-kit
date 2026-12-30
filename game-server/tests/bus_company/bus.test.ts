/**
 * 48 号 §5–§7：公交票卡、乘车、售票 / 司机工作的服务端权威规则。
 * 全部走真实的 /economy/commands 接口（app.inject），时钟注入，不等真实时间。
 * 断言的都是资产与状态：钱包整数守恒、从不为负、次数只减 1、退款只退一次、工资只发一次。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { sumCash } from '../../../shared/economy/economy.ts';
import {
  BUS_CASH_FARE,
  BUS_CARD_MAX_RIDES,
  BUS_CLERK_TASKS,
  BUS_CLERK_TASKS_PER_SHIFT,
  BUS_CLERK_TASK_TTL_MS,
  BUS_DRIVER_MIN_LOOP_MS,
  BUS_DRIVER_TASK_TTL_MS,
  BUS_LAST_DRIVER_TASK_MINUTE,
  BUS_PRODUCTS,
  BUS_RIDE_RESERVE_TTL_MS,
  busClerkShiftKey,
  busRouteOfVehicle,
  busStopsAfter,
  isBusDriverLoopValid,
  isBusRideLegValid,
} from '../../../shared/bus_company/bus.ts';
import type {
  BusCommandDetailMap,
  BusCommandKind,
  BusRideDto,
  BusWorkTaskDto,
  CashBagDto,
  EconomyCommandResult,
  EconomyProjectionDto,
  ShopVisitDto,
} from '../../../shared/protocol.ts';
import {
  BUS_COMMAND_KINDS as RULE_BUS_COMMAND_KINDS,
  BUS_DRIVER_SHIFT_CUTOFF,
  commandOperation,
  commandShopPolicy,
  isShopOpenAt,
  SHOP_HOURS,
  SHOP_IDS,
} from '../../../shared/clock/worldSchedule.ts';
import { buildApp } from '../../src/app.ts';
import { LATEST_DB_VERSION, openDb, type Db } from '../../src/db.ts';
import { createTestApp, errorOf, sendWithObservedClock as send, type InjectResult, type TestApp } from '../helpers.ts';
import {
  setCashWallet,
  createSeededPlaySession,
  registerAccount,
  type PlaySession,
} from '../playCharacterFixture.ts';

let ctx: TestApp | null = null;
afterEach(async () => {
  await ctx?.cleanup();
  ctx = null;
});

let seq = 0;
const rid = (): string => `bus_${(++seq).toString(36).padStart(8, '0')}`;

/** 小镇当地 2026-12-09（Asia/Shanghai，UTC+8，无夏令时）HH:mm:ss 的 UTC 毫秒 */
const local = (h: number, m: number, dayOffset = 0, sec = 0): number => Date.UTC(2026, 11, 9 + dayOffset, h - 8, m, sec);
const MINUTE = 60_000;

interface Outcome {
  readonly status: number;
  readonly body: EconomyCommandResult | null;
  readonly code: string | null;
  readonly details: Record<string, unknown> | null;
}

interface World {
  readonly app: TestApp['app'];
  readonly cookie: string;
  readonly db: Db;
  clock(): number;
  setClock(ms: number): void;
  advance(ms: number): void;
  /** 关掉服务再用同一个数据库文件和同一个时钟重新启动（权威状态必须还在） */
  restart(): Promise<void>;
  /** 给角色 c1 发一条经济命令（expectedServerRevision 传 null，不走 CAS） */
  command(command: Record<string, unknown>, commandId?: string): Promise<Outcome>;
  commandAs(characterId: string, command: Record<string, unknown>, commandId?: string): Promise<Outcome>;
  detail<K extends BusCommandKind>(out: Outcome, kind: K): BusCommandDetailMap[K];
  projection(characterId?: string): Promise<EconomyProjectionDto>;
  addCharacter(characterId: string): Promise<void>;
  visit(mapId: string, action: 'enter' | 'exit' | 'start' | 'cancel' | 'query'): Promise<{ status: number; body: ShopVisitDto | null; code: string | null }>;
}

async function setup(opts?: { wallet?: Partial<CashBagDto>; username?: string }): Promise<World> {
  const base = await createTestApp({ maxCharacters: 5, registerPerHour: 1000 });
  await base.app.close();
  let clockMs = local(10, 0);
  let db = openDb(base.config.dbFile);
  let app = await buildApp({ config: base.config, db, nowMs: () => clockMs });
  await app.ready();
  ctx = {
    ...base,
    get app() {
      return app;
    },
    cleanup: async () => app.close(),
  };

  // 69 号：真实注册、建角（POST /api/v1/characters）与 open；经济命令 / 来访都带当前标签页写入会话请求头。
  const account = await registerAccount(app, opts?.username ?? `bus_user_${(++seq).toString(36)}`);
  const cookie = account.cookie;
  const writers = new Map<string, PlaySession>();
  const headers = (characterId = 'c1'): Record<string, string> => {
    const writer = writers.get(characterId);
    if (!writer) throw new Error(`角色 ${characterId} 没有打开的写入会话`);
    return writer.headers;
  };
  const wallet = opts?.wallet ?? { coin_1: 10, coin_5: 2, bill_10: 4, bill_20: 1, bill_50: 1 }; // 130 星光币
  writers.set('c1', await createSeededPlaySession(app, db, account, 'c1', {
    sessionId: rid(),
    mutate: (p) => {
      setCashWallet(p, wallet);
    },
  }));

  const parse = (res: InjectResult): Outcome => {
    if (res.statusCode === 200) return { status: 200, body: res.json<EconomyCommandResult>(), code: null, details: null };
    const err = errorOf(res.json());
    return { status: res.statusCode, body: null, code: err.code, details: err.details ?? null };
  };
  const commandAs = async (characterId: string, command: Record<string, unknown>, commandId = rid()): Promise<Outcome> =>
    parse(await send(
      app,
      'POST',
      `/api/v1/saves/${characterId}/economy/commands`,
      { commandId, expectedServerRevision: null, command },
      { cookie, headers: headers(characterId) },
    ));
  const projection = async (characterId = 'c1'): Promise<EconomyProjectionDto> =>
    (await send(app, 'GET', `/api/v1/saves/${characterId}/economy`, undefined, { cookie })).json<EconomyProjectionDto>();
  return {
    get app() {
      return app;
    },
    cookie,
    get db() {
      return db;
    },
    clock: () => clockMs,
    setClock: (ms) => {
      clockMs = ms;
    },
    advance: (ms) => {
      clockMs += ms;
    },
    restart: async () => {
      await app.close();
      db = openDb(base.config.dbFile);
      app = await buildApp({ config: base.config, db, nowMs: () => clockMs });
      await app.ready();
    },
    command: (command, commandId) => commandAs('c1', command, commandId),
    commandAs,
    detail: (out, kind) => {
      expect(out.status, `${kind} 应该成功，实际 ${out.code}`).toBe(200);
      return out.body!.detail as unknown as BusCommandDetailMap[typeof kind];
    },
    projection,
    addCharacter: async (characterId) => {
      writers.set(characterId, await createSeededPlaySession(app, db, account, characterId, {
        sessionId: rid(),
      }));
    },
    visit: async (mapId, action) => {
      const res = await send(app, 'POST', '/api/v1/saves/c1/visit', { mapId, action }, { cookie, headers: headers('c1') });
      return res.statusCode === 200
        ? { status: 200, body: res.json<ShopVisitDto>(), code: null }
        : { status: res.statusCode, body: null, code: errorOf(res.json()).code };
    },
  };
}

const BUS_1 = ['bus_magic', 'bus_market', 'bus_park', 'bus_bank', 'bus_plaza'];
const BUS_2 = ['bus_home_s', 'bus_company', 'bus_home_e', 'bus_plaza', 'bus_market'];

const reserve = (fromStop = 'bus_magic', toStop = 'bus_market', extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  kind: 'reserve_bus_ride',
  busId: 'bus_101',
  routeId: 'bus_1',
  fromStop,
  toStop,
  ...extra,
});
const payCash = (rideId: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ kind: 'pay_bus_ride', rideId, paymentMode: 'cash', ...extra });
const payCard = (rideId: string): Record<string, unknown> => ({ kind: 'pay_bus_ride', rideId, paymentMode: 'card' });
const board = (rideId: string): Record<string, unknown> => ({ kind: 'board_bus_ride', rideId });
const finish = (rideId: string, stopId = 'bus_market'): Record<string, unknown> => ({ kind: 'finish_bus_ride', rideId, stopId });
const cancel = (rideId: string): Record<string, unknown> => ({ kind: 'cancel_bus_ride', rideId });
const buy = (productId: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ kind: 'purchase_bus_pass', productId, ...extra });
const issueClerk = (): Record<string, unknown> => ({ kind: 'issue_bus_work_task', job: 'clerk' });
const issueDriver = (routeId?: string, busId?: string): Record<string, unknown> => ({
  kind: 'issue_bus_work_task',
  job: 'driver',
  ...(routeId === undefined ? {} : { routeId }),
  ...(busId === undefined ? {} : { busId }),
});
const completeClerk = (taskId: string, change: number | Partial<CashBagDto>, productId?: string): Record<string, unknown> => ({
  kind: 'complete_bus_work_task',
  job: 'clerk',
  taskId,
  changeGiven: change,
  ...(productId === undefined ? {} : { productIdGiven: productId }),
});
const completeDriver = (taskId: string, stops?: readonly string[], busId?: string): Record<string, unknown> => ({
  kind: 'complete_bus_work_task',
  job: 'driver',
  taskId,
  ...(stops === undefined ? {} : { stopsServed: [...stops] }),
  ...(busId === undefined ? {} : { busId }),
});

const releaseTask = (taskId: string): Record<string, unknown> => ({ kind: 'release_bus_work_task', taskId });

const rideOf = (out: Outcome): BusRideDto => (out.body!.detail!.ride as BusRideDto);
const taskOf = (out: Outcome): BusWorkTaskDto => (out.body!.detail!.task as BusWorkTaskDto);
const expectOk = (out: Outcome, what: string): Outcome => {
  expect(out.status, `${what} 应该成功，实际 ${out.code}`).toBe(200);
  return out;
};
const expectRejected = (out: Outcome, code: string, reason: string, what: string): void => {
  expect(out.code, what).toBe(code);
  expect(out.details, what).toMatchObject({ reason });
  // 客户端把 guidanceEn 当英文提示用：每条业务拒绝都要带一句真正的英文
  expect(out.details?.guidanceEn, `${what}（英文引导）`).toBeTypeOf('string');
  expect(out.details?.guidanceEn, `${what}（英文引导）`).not.toMatch(/[一-鿿]/);
};

/** 钱包里每一格都是非负整数，coins 就是各面额之和 */
function expectWalletSound(projection: EconomyProjectionDto): void {
  for (const [id, count] of Object.entries(projection.cashWallet)) {
    expect(Number.isSafeInteger(count), id).toBe(true);
    expect(count, id).toBeGreaterThanOrEqual(0);
  }
  expect(sumCash(projection.cashWallet)).toBe(projection.coins);
  expect(projection.coins).toBeGreaterThanOrEqual(0);
  if (projection.busCard) expect(projection.busCard.rides).toBeGreaterThanOrEqual(0);
}

describe('48 号：共享规则（线路、站序、整圈判定、营业表与命令归类）', () => {
  it('公交公司 07:00–22:00 逐分钟穷举；核对五个营业场所及银行、超市时段', () => {
    for (let minute = 0; minute < 1440; minute++) {
      expect(isShopOpenAt('bus_company', minute)).toBe(minute >= 7 * 60 && minute < 22 * 60);
    }
    expect([...SHOP_IDS]).toEqual(['supermarket', 'bank', 'bus_company', 'hair_salon', 'boutique']);
    expect(SHOP_HOURS.supermarket).toEqual({ openMinute: 8 * 60, closeMinute: 21 * 60 });
    expect(SHOP_HOURS.bank).toEqual({ openMinute: 9 * 60, closeMinute: 19 * 60 });
    expect(SHOP_HOURS.bus_company).toEqual({ openMinute: 7 * 60, closeMinute: 22 * 60 });
  });

  it('公交命令都归公交公司：售卡 / 接任务 / 预约 / 付款是打烊后不再开始的新业务，上车 / 下车 / 交任务是办完已开始的事，取消不受限', () => {
    for (const kind of ['purchase_bus_pass', 'issue_bus_work_task', 'reserve_bus_ride', 'pay_bus_ride']) {
      expect(commandShopPolicy(kind)).toEqual({ shop: 'bus_company', afterClose: 'open' });
    }
    for (const kind of ['board_bus_ride', 'finish_bus_ride', 'complete_bus_work_task']) {
      expect(commandShopPolicy(kind)).toEqual({ shop: 'bus_company', afterClose: 'started' });
    }
    expect(commandShopPolicy('cancel_bus_ride')).toBeNull();
    // 公交的「已开始」记在乘车 / 任务表里，不是店铺业务记录：归公交公司并标明各自的表（59 号），绝不归超市 / 银行
    for (const kind of RULE_BUS_COMMAND_KINDS) {
      const operation = commandOperation(kind);
      if (operation) {
        expect(operation.shop).toBe('bus_company');
        expect(operation.record).toMatch(/^(bus_rides|bus_work_tasks)$/);
      }
    }
    // 办已开始的事：乘车记在 bus_rides，工作任务记在 bus_work_tasks
    expect(commandOperation('board_bus_ride')).toEqual({ shop: 'bus_company', kind: 'bus_ride', record: 'bus_rides' });
    expect(commandOperation('complete_bus_work_task')).toEqual({ shop: 'bus_company', kind: 'bus_work', record: 'bus_work_tasks' });
    // 纯新开一笔（售卡 / 接任务 / 预约 / 付款）和买包一样不需要业务记录
    for (const kind of ['purchase_bus_pass', 'issue_bus_work_task', 'reserve_bus_ride', 'pay_bus_ride']) expect(commandOperation(kind)).toBeNull();
    // 老两家的归类原样不变
    expect(commandShopPolicy('complete_market_work')).toEqual({ shop: 'supermarket', afterClose: 'started' });
    expect(commandShopPolicy('bank_deposit')).toEqual({ shop: 'bank', afterClose: 'started' });
    expect(commandOperation('complete_market_work')).toEqual({ shop: 'supermarket', kind: 'work_order' });
    expect(commandOperation('bank_claim_interest')).toEqual({ shop: 'bank', kind: 'bank_business' });
  });

  it('站序：从上车站之后按行驶顺序列出其余站（循环），每站都能到其它每一站，唯独不能到上车站本身', () => {
    expect(busStopsAfter('bus_1', 'bus_magic')).toEqual(['bus_market', 'bus_park', 'bus_bank', 'bus_plaza']);
    expect(busStopsAfter('bus_1', 'bus_plaza')).toEqual(['bus_magic', 'bus_market', 'bus_park', 'bus_bank']);
    expect(busStopsAfter('bus_1', 'bus_home_s')).toEqual([]);
    expect(busStopsAfter('bus_9', 'bus_magic')).toEqual([]);
    expect(isBusRideLegValid('bus_2', 'bus_company', 'bus_home_e')).toBe(true);
    expect(isBusRideLegValid('bus_2', 'bus_company', 'bus_home_s')).toBe(true);
    expect(isBusRideLegValid('bus_2', 'bus_company', 'bus_company')).toBe(false);
    expect(isBusRideLegValid('bus_2', 'bus_company', 'bus_bank')).toBe(false);
    expect(busRouteOfVehicle('bus_101')?.id).toBe('bus_1');
    expect(busRouteOfVehicle('bus_202')?.id).toBe('bus_2');
    expect(busRouteOfVehicle('bus_999')).toBeNull();
    expect(busRouteOfVehicle(undefined)).toBeNull();
  });

  it('司机整圈：每站按顺序恰好一次；接受从任意一站开始的循环移位，跳站 / 重复 / 乱序 / 不在线路上的站都不通过', () => {
    expect(isBusDriverLoopValid('bus_1', BUS_1)).toBe(true);
    expect(isBusDriverLoopValid('bus_1', ['bus_park', 'bus_bank', 'bus_plaza', 'bus_magic', 'bus_market'])).toBe(true);
    expect(isBusDriverLoopValid('bus_2', ['bus_company', ...BUS_2.slice(2), BUS_2[0]])).toBe(true);
    expect(isBusDriverLoopValid('bus_1', BUS_1.slice(0, 4))).toBe(false);
    expect(isBusDriverLoopValid('bus_1', [BUS_1[0], BUS_1[2], BUS_1[1], BUS_1[3], BUS_1[4]])).toBe(false);
    expect(isBusDriverLoopValid('bus_1', [BUS_1[0], BUS_1[1], BUS_1[1], BUS_1[2], BUS_1[3]])).toBe(false);
    expect(isBusDriverLoopValid('bus_1', [...BUS_1, 'bus_market'])).toBe(false);
    expect(isBusDriverLoopValid('bus_1', [BUS_1[0], BUS_1[1], BUS_1[2], BUS_1[3], 'bus_home_e'])).toBe(false);
    expect(isBusDriverLoopValid('bus_1', [])).toBe(false);
    expect(isBusDriverLoopValid('bus_9', BUS_1)).toBe(false);
  });

  it('司机整圈最短用时按线路里程 ÷ 最高车速 + 每站最短停站派生；售票班次与任务时长是确定的', () => {
    // 里程取路线编译器按真实车道编译出的环线长度（busRoutes.ts）：bus_1 26543 → 103s + 40s；bus_2 29898 → 115s + 40s
    expect(BUS_DRIVER_MIN_LOOP_MS.bus_1).toBe(143_000);
    expect(BUS_DRIVER_MIN_LOOP_MS.bus_2).toBe(155_000);
    expect(BUS_RIDE_RESERVE_TTL_MS).toBe(30_000);
    expect(busClerkShiftKey('2026-12-09', 7 * 60)).toBe('2026-12-09#am');
    expect(busClerkShiftKey('2026-12-09', 14 * 60 + 29)).toBe('2026-12-09#am');
    expect(busClerkShiftKey('2026-12-09', 14 * 60 + 30)).toBe('2026-12-09#pm');
    expect(busClerkShiftKey('2026-12-09', 21 * 60 + 59)).toBe('2026-12-09#pm');
    expect(BUS_LAST_DRIVER_TASK_MINUTE).toBe(21 * 60 + 45);
    expect(BUS_CLERK_TASKS_PER_SHIFT).toBe(3);
    expect(BUS_CARD_MAX_RIDES).toBe(100);
    expect(BUS_CASH_FARE).toBe(3);
    expect(BUS_CLERK_TASKS.map((t) => [t.id, t.tender, t.price, t.change, t.wage])).toEqual([
      ['C01', 5, 3, 2, 2],
      ['C02', 20, 10, 10, 3],
      ['C03', 50, 22, 28, 4],
      ['C04', 50, 40, 10, 4],
      ['C05', 10, 10, 0, 2],
    ]);
    for (const product of BUS_PRODUCTS) expect(product.savedVsCash).toBe(product.rides * BUS_CASH_FARE - product.price);
    expect(BUS_CLERK_TASK_TTL_MS).toBe(15 * MINUTE);
    expect(BUS_DRIVER_TASK_TTL_MS).toBe(2 * 3600_000);
  });
});

describe('48 号 §6：次数卡（一角色一张、整数、最多 100 次）', () => {
  it('老账号没有卡：投影 busCard / busRide / busWork 都是 null，存档包里不存任何公交状态', async () => {
    const w = await setup();
    const projection = await w.projection();
    expect(projection.busCard).toBeNull();
    expect(projection.busRide).toBeNull();
    expect(projection.busWork).toBeNull();
    expect(projection.coins).toBe(130);
    expectWalletSound(projection);
    const save = w.db.raw.prepare('SELECT save_json FROM saves WHERE character_id = ?').get('c1') as { save_json: string };
    expect(save.save_json).not.toContain('busCard');
    expect(w.db.version).toBe(LATEST_DB_VERSION);
  });

  it('4 / 10 / 20 次套餐都按目录整数扣款、只充次数不复制卡，立省金额由服务端算', async () => {
    const w = await setup();
    const first = w.detail(await w.command(buy('bus_pass_4')), 'purchase_bus_pass');
    expect(first).toMatchObject({ productId: 'bus_pass_4', ridesAdded: 4, price: 10, savedVsCash: 2, changeAmount: 0, card: { rides: 4 } });
    expect(first.card.cardId).toMatch(/^bcard_[0-9a-f]{12}$/);
    const second = w.detail(await w.command(buy('bus_pass_10')), 'purchase_bus_pass');
    expect(second).toMatchObject({ ridesAdded: 10, price: 22, savedVsCash: 8, card: { cardId: first.card.cardId, rides: 14 } });
    const third = w.detail(await w.command(buy('bus_pass_20')), 'purchase_bus_pass');
    expect(third).toMatchObject({ ridesAdded: 20, price: 40, savedVsCash: 20, card: { cardId: first.card.cardId, rides: 34 } });
    const projection = await w.projection();
    expect(projection.coins).toBe(130 - 10 - 22 - 40);
    expect(projection.busCard).toEqual({ cardId: first.card.cardId, rides: 34 });
    expectWalletSound(projection);
    expect(w.db.raw.prepare('SELECT COUNT(*) AS n FROM bus_cards').get()).toEqual({ n: 1 });
  });

  it('钱包不够就拒绝，不扣钱也不发卡；现金单程票和未知套餐不能当次数卡买', async () => {
    const w = await setup({ wallet: { coin_2: 1 } }); // 2 币
    expectRejected(await w.command(buy('bus_pass_4')), 'INSUFFICIENT_FUNDS', 'INSUFFICIENT_FUNDS', '钱不够');
    expect((await w.projection()).busCard).toBeNull();
    expect((await w.projection()).coins).toBe(2);
    expectRejected(await w.command(buy('bus_cash_single')), 'COMMAND_REJECTED', 'NOT_A_PASS', '单程票');
    expectRejected(await w.command(buy('bus_pass_9999')), 'COMMAND_REJECTED', 'UNKNOWN_PRODUCT', '未知套餐');
    expect((await w.command({ kind: 'purchase_bus_pass', productId: { id: 'bus_pass_20' }, price: 0 })).status).toBe(400);
    expect((await w.projection()).coins).toBe(2);
    expect((await w.projection()).busCard).toBeNull();
  });

  it('客户端篡改价格 / 次数 / 立省一律无视：仍按目录扣 10 币、加 4 次', async () => {
    const w = await setup();
    const out = w.detail(await w.command(buy('bus_pass_4', { price: 1, rides: 999, savedVsCash: 0, free: true })), 'purchase_bus_pass');
    expect(out).toMatchObject({ price: 10, ridesAdded: 4, savedVsCash: 2, card: { rides: 4 } });
    expect((await w.projection()).coins).toBe(120);
  });

  it('可以指定递过去的面额，找零按既有规则回钱包；没带的面额不能当钱付', async () => {
    const w = await setup({ wallet: { bill_50: 1 } }); // 1 张 50 币纸币
    const out = w.detail(await w.command(buy('bus_pass_10', { paid: { bill_50: 1 } })), 'purchase_bus_pass');
    expect(out.price).toBe(22);
    expect(out.changeAmount).toBe(28);
    expect(sumCash(out.changeBag)).toBe(28);
    expectWalletSound(await w.projection());
    expect((await w.projection()).coins).toBe(28);
    expectRejected(await w.command(buy('bus_pass_4', { paid: { bill_5: 1 } })), 'INSUFFICIENT_FUNDS', 'INVALID_PAID', '没带的面额');
    expect((await w.projection()).busCard?.rides).toBe(10);
    expect((await w.projection()).coins).toBe(28);
  });

  it('最多 100 次：可以刚好停在上限，再充就拒绝且不扣钱', async () => {
    const w = await setup({ wallet: { bill_50: 5 } }); // 250 币
    for (let i = 0; i < 5; i++) expectOk(await w.command(buy('bus_pass_20')), `第 ${i + 1} 次买 20 次卡`);
    const atMax = await w.projection();
    expect(atMax.busCard?.rides).toBe(100);
    expect(atMax.coins).toBe(50);
    expectRejected(await w.command(buy('bus_pass_4')), 'COMMAND_REJECTED', 'CARD_CAPACITY', '超过上限');
    const after = await w.projection();
    expect(after.cashWallet).toEqual(atMax.cashWallet);
    expect(after.busCard?.rides).toBe(100);
    // 用掉 4 次降到 96：10 次卡（106）仍然拒绝，4 次卡刚好到 100
    for (let i = 0; i < 4; i++) {
      const rideId = rideOf(await w.command(reserve())).rideId;
      expectOk(await w.command(payCard(rideId)), '刷卡');
      expectOk(await w.command(board(rideId)), '上车');
      expectOk(await w.command(finish(rideId)), '下车');
    }
    const used = await w.projection();
    expect(used.busCard?.rides).toBe(96);
    expect(used.coins).toBe(50);
    expectRejected(await w.command(buy('bus_pass_10')), 'COMMAND_REJECTED', 'CARD_CAPACITY', '96 + 10');
    expectOk(await w.command(buy('bus_pass_4')), '96 + 4 刚好到上限');
    const recharged = await w.projection();
    expect(recharged.busCard?.rides).toBe(100);
    expect(recharged.coins).toBe(40);
    expectWalletSound(recharged);
  });
});

describe('48 号 §5：乘车 reserved → paid → aboard → alighted | cancelled', () => {
  it('完整走一遍：预约 → 现金付款 → 上车 → 到站下车；状态不对的每一步都被拒绝且不动资产', async () => {
    const w = await setup();
    const reserved = w.detail(await w.command(reserve('bus_magic', 'bus_plaza')), 'reserve_bus_ride');
    const rideId = reserved.ride.rideId;
    expect(reserved).toMatchObject({
      reused: false,
      ride: { busId: 'bus_101', routeId: 'bus_1', fromStop: 'bus_magic', toStop: 'bus_plaza', status: 'reserved', paymentMode: null, paidAt: null, aboardAt: null },
    });
    expect(reserved.ride.expiresAt).toBe(w.clock() + BUS_RIDE_RESERVE_TTL_MS);
    expect(reserved.ride.rideId).toMatch(/^ride_[0-9a-f]{12}$/);
    expect((await w.projection()).busRide).toEqual(reserved.ride);

    // 没付款不能上车，也不能下车
    expectRejected(await w.command(board(rideId)), 'COMMAND_REJECTED', 'RIDE_NOT_PAID', '没付款上车');
    expectRejected(await w.command(finish(rideId, 'bus_market')), 'COMMAND_REJECTED', 'RIDE_NOT_ABOARD', '没上车下车');

    const paid = w.detail(await w.command(payCash(rideId)), 'pay_bus_ride');
    expect(paid).toMatchObject({ paymentMode: 'cash', fare: 3, cardRides: null, ride: { status: 'paid', paymentMode: 'cash' } });
    expect((await w.projection()).coins).toBe(127);
    expect((await w.projection()).busRide?.status).toBe('paid');
    // 同一笔乘车换个 commandId 再付一次：拒绝，不再扣钱
    expectRejected(await w.command(payCash(rideId)), 'COMMAND_REJECTED', 'RIDE_NOT_RESERVED', '重复付款');
    expectRejected(await w.command(payCard(rideId)), 'COMMAND_REJECTED', 'RIDE_NOT_RESERVED', '换方式重复付款');
    expect((await w.projection()).coins).toBe(127);
    // 付过了还没上车：不能下车
    expectRejected(await w.command(finish(rideId, 'bus_market')), 'COMMAND_REJECTED', 'RIDE_NOT_ABOARD', '已付未上车下车');

    const aboard = w.detail(await w.command(board(rideId)), 'board_bus_ride');
    expect(aboard.ride.status).toBe('aboard');
    expect(aboard.ride.aboardAt).toBe(w.clock());
    expectRejected(await w.command(board(rideId)), 'COMMAND_REJECTED', 'RIDE_NOT_PAID', '重复上车');
    // 上车后不能取消、不退钱
    expectRejected(await w.command(cancel(rideId)), 'COMMAND_REJECTED', 'RIDE_NOT_CANCELLABLE', '上车后取消');
    expect((await w.projection()).coins).toBe(127);
    // 下车站必须是上车站之后的停靠站
    expect((await w.command(finish(rideId, 'bus_magic'))).status).toBe(400);
    expect((await w.command(finish(rideId, 'bus_home_s'))).status).toBe(400);
    expect((await w.command(finish(rideId, ''))).status).toBe(400);
    expect((await w.projection()).busRide?.status).toBe('aboard');

    const done = w.detail(await w.command(finish(rideId, 'bus_plaza')), 'finish_bus_ride');
    expect(done.ride.status).toBe('alighted');
    const end = await w.projection();
    expect(end.busRide).toBeNull();
    // 已经结束：不能再取消、不能再付
    expectRejected(await w.command(cancel(rideId)), 'COMMAND_REJECTED', 'RIDE_NOT_CANCELLABLE', '结束后取消');
    expectRejected(await w.command(payCash(rideId)), 'COMMAND_REJECTED', 'RIDE_NOT_RESERVED', '结束后付款');
    expect(end.coins).toBe(127);
    expectWalletSound(end);
  });

  it('预约时校验线路、车辆归属、站序和目的站；服务端生成乘车编号', async () => {
    const w = await setup();
    for (const [what, bad] of [
      ['未知线路', reserve('bus_magic', 'bus_market', { routeId: 'bus_9' })],
      ['车辆不跑这条线', reserve('bus_magic', 'bus_market', { busId: 'bus_201' })],
      ['未知车辆', reserve('bus_magic', 'bus_market', { busId: 'bus_999' })],
      ['上车站不在线路上', reserve('bus_home_s', 'bus_market')],
      ['目的站是上车站', reserve('bus_magic', 'bus_magic')],
      ['目的站不在这条线上', reserve('bus_magic', 'bus_home_s')],
      ['乘车编号不合法', { ...reserve(), rideId: 'not a valid id!' }],
    ] as Array<[string, Record<string, unknown>]>) {
      expect((await w.command(bad)).status, what).toBe(400);
    }
    expect((await w.projection()).busRide).toBeNull();
    // 循环线路：终点站之后回到首站也算「上车之后能到的站」
    expectOk(await w.command(reserve('bus_plaza', 'bus_magic')), '末站到首站');
    expect((await w.projection()).busRide).toMatchObject({ fromStop: 'bus_plaza', toStop: 'bus_magic', busId: 'bus_101', routeId: 'bus_1' });
  });

  it('预约 30 秒有效：过期后付款被拒（不扣钱）、投影里不再有这笔，再预约会把它释放', async () => {
    const w = await setup();
    const rideId = rideOf(await w.command(reserve())).rideId;
    w.advance(BUS_RIDE_RESERVE_TTL_MS - 1000);
    // 还没过期：一人只有一个进行中的乘车
    expectRejected(await w.command(reserve('bus_market', 'bus_park', { busId: 'bus_102' })), 'COMMAND_REJECTED', 'RIDE_ACTIVE', '预约未过期时再约');
    w.advance(2000);
    expect((await w.projection()).busRide).toBeNull();
    expectRejected(await w.command(payCash(rideId)), 'COMMAND_REJECTED', 'RESERVATION_EXPIRED', '过期付款');
    expect((await w.projection()).coins).toBe(130);
    // 重新预约：过期的那笔被记为取消，新预约成功
    const next = rideOf(await w.command(reserve('bus_market', 'bus_park', { busId: 'bus_102' }))).rideId;
    expect(next).not.toBe(rideId);
    expect(w.db.raw.prepare('SELECT status, refunded FROM bus_rides WHERE ride_id = ?').get(rideId)).toEqual({ status: 'cancelled', refunded: 0 });
    // 取消没付钱的预约：不涉及退款
    const dropped = w.detail(await w.command(cancel(next)), 'cancel_bus_ride');
    expect(dropped).toMatchObject({ refunded: false, refundMode: null, refundAmount: 0, cardRides: null, ride: { status: 'cancelled' } });
    expect((await w.projection()).coins).toBe(130);
    expect((await w.projection()).busRide).toBeNull();
  });

  it('一人同时只有一个进行中的乘车：预约、已付、在车上都占着名额', async () => {
    const w = await setup();
    const rideId = rideOf(await w.command(reserve())).rideId;
    // 同编号、同一行程的重复预约：原样返回同一笔，不新占座位
    const same = w.detail(await w.command(reserve('bus_magic', 'bus_market', { rideId })), 'reserve_bus_ride');
    expect(same).toMatchObject({ reused: true, ride: { rideId, status: 'reserved' } });
    expect(w.db.raw.prepare('SELECT COUNT(*) AS n FROM bus_rides').get()).toEqual({ n: 1 });
    expectRejected(await w.command(reserve('bus_market', 'bus_park', { busId: 'bus_102' })), 'COMMAND_REJECTED', 'RIDE_ACTIVE', '预约时再约');
    expectOk(await w.command(payCash(rideId)), '付款');
    expectRejected(await w.command(reserve('bus_market', 'bus_park', { busId: 'bus_102' })), 'COMMAND_REJECTED', 'RIDE_ACTIVE', '已付时再约');
    expectOk(await w.command(board(rideId)), '上车');
    expectRejected(await w.command(reserve('bus_market', 'bus_park', { busId: 'bus_102' })), 'COMMAND_REJECTED', 'RIDE_ACTIVE', '在车上再约');
    expectOk(await w.command(finish(rideId)), '下车');
    // 下车之后就能再约；同编号换行程不行（那一笔还在）
    const secondRide = rideOf(await w.command(reserve('bus_market', 'bus_park', { busId: 'bus_102' }))).rideId;
    expectRejected(await w.command(reserve('bus_magic', 'bus_market', { rideId })), 'COMMAND_REJECTED', 'RIDE_ACTIVE', '同编号换行程');
    expectOk(await w.command(cancel(secondRide)), '取消第二笔预约');
    // 客户端先定好的编号：已结束、没有动过钱的旧预约可以原样重新预约
    const again = w.detail(await w.command(reserve('bus_magic', 'bus_market', { rideId: 'ride_free000000' })), 'reserve_bus_ride');
    expect(again.ride.rideId).toBe('ride_free000000');
    expect(w.detail(await w.command(cancel(again.ride.rideId)), 'cancel_bus_ride').refunded).toBe(false);
    const revived = w.detail(await w.command(reserve('bus_magic', 'bus_park', { rideId: 'ride_free000000' })), 'reserve_bus_ride');
    expect(revived).toMatchObject({ reused: false, ride: { rideId: 'ride_free000000', toStop: 'bus_park', status: 'reserved' } });
    expect(w.db.raw.prepare('SELECT COUNT(*) AS n FROM bus_rides').get()).toEqual({ n: 3 });
  });

  it('现金票价 3 币，找零按既有面额规则：只有 5 币硬币时付 5 找 1 枚 2 币硬币；钱不够就拒绝', async () => {
    const w = await setup({ wallet: { coin_5: 1 } }); // 1 枚 5 币硬币
    const rideId = rideOf(await w.command(reserve())).rideId;
    const paid = w.detail(await w.command(payCash(rideId)), 'pay_bus_ride');
    expect(paid.fare).toBe(3);
    expect(paid.changeAmount).toBe(2);
    expect(paid.changeBag).toEqual({ coin_1: 0, coin_2: 1, coin_5: 0, bill_5: 0, bill_10: 0, bill_20: 0, bill_50: 0 });
    const wallet = (await w.projection()).cashWallet;
    expect(wallet.coin_5).toBe(0);
    expect(wallet.coin_2).toBe(1);
    expect((await w.projection()).coins).toBe(2);
    // 钱不够 3 币：拒绝，预约保留、钱包不动
    const poor = await setup({ wallet: { coin_2: 1 }, username: 'bus_poor_cash' });
    const poorRide = rideOf(await poor.command(reserve())).rideId;
    expectRejected(await poor.command(payCash(poorRide)), 'INSUFFICIENT_FUNDS', 'INSUFFICIENT_FUNDS', '现金不够');
    expect((await poor.projection()).coins).toBe(2);
    expect((await poor.projection()).busRide?.status).toBe('reserved');
  });

  it('可以指定递过去的具体面额：正好 3 币不找零；递多了按面额找零；没带的面额不能付', async () => {
    const w = await setup({ wallet: { coin_1: 1, coin_2: 2, coin_5: 1 } }); // 1 + 4 + 5 = 10 币
    const rideId = rideOf(await w.command(reserve())).rideId;
    const exact = w.detail(await w.command(payCash(rideId, { paid: { coin_1: 1, coin_2: 1 } })), 'pay_bus_ride');
    expect(exact).toMatchObject({ fare: 3, changeAmount: 0, cardRides: null });
    expect((await w.projection()).coins).toBe(7);
    expectOk(await w.command(board(rideId)), '上车');
    expectOk(await w.command(finish(rideId)), '下车');
    // 钱包里没有 5 币纸币，却声称付了 1 张：拒绝
    const second = rideOf(await w.command(reserve())).rideId;
    expectRejected(await w.command(payCash(second, { paid: { bill_5: 1 } })), 'INSUFFICIENT_FUNDS', 'INVALID_PAID', '没带的面额');
    expect((await w.projection()).coins).toBe(7);
    // 递 1 枚 5 币硬币：找 2 币
    const over = w.detail(await w.command(payCash(second, { paid: { coin_5: 1 } })), 'pay_bus_ride');
    expect(over.changeAmount).toBe(2);
    expect(sumCash(over.changeBag)).toBe(2);
    expect((await w.projection()).coins).toBe(4);
    // 递了个空袋子 = 没指定面额：按服务端挑的面额付款
    expectOk(await w.command(board(second)), '上车');
    expectOk(await w.command(finish(second)), '下车');
    const third = rideOf(await w.command(reserve())).rideId;
    const auto = w.detail(await w.command(payCash(third, { paid: {} })), 'pay_bus_ride');
    expect(auto.fare).toBe(3);
    expect((await w.projection()).coins).toBe(1);
    expectWalletSound(await w.projection());
  });

  it('刷卡每次恰好扣 1 次、不动现金；没有卡 / 没次数时拒绝；剩 0 次仍保留卡并可以充值', async () => {
    const w = await setup();
    const rideId0 = rideOf(await w.command(reserve())).rideId;
    expectRejected(await w.command(payCard(rideId0)), 'COMMAND_REJECTED', 'NO_CARD', '没有卡');
    expectOk(await w.command(cancel(rideId0)), '取消没付的预约');
    expectOk(await w.command(buy('bus_pass_4')), '买卡');
    const cardId = (await w.projection()).busCard!.cardId;
    for (let i = 0; i < 4; i++) {
      const rideId = rideOf(await w.command(reserve())).rideId;
      const paid = w.detail(await w.command(payCard(rideId)), 'pay_bus_ride');
      expect(paid).toMatchObject({ paymentMode: 'card', fare: 0, changeAmount: 0, cardRides: 3 - i, ride: { status: 'paid', paymentMode: 'card' } });
      expect((await w.projection()).coins).toBe(120);
      expect((await w.projection()).busCard).toEqual({ cardId, rides: 3 - i });
      expectOk(await w.command(board(rideId)), '上车');
      expectOk(await w.command(finish(rideId)), '下车');
    }
    expect((await w.projection()).busCard).toEqual({ cardId, rides: 0 });
    const empty = rideOf(await w.command(reserve())).rideId;
    expectRejected(await w.command(payCard(empty)), 'COMMAND_REJECTED', 'CARD_EMPTY', '卡里没次数');
    expect((await w.projection()).busCard?.rides).toBe(0);
    expect((await w.projection()).coins).toBe(120);
    expect((await w.projection()).busRide?.status).toBe('reserved');
    expectOk(await w.command(cancel(empty)), '取消没付的预约');
    expectOk(await w.command(buy('bus_pass_10')), '0 次时充值');
    expect((await w.projection()).busCard).toEqual({ cardId, rides: 10 });
    expect((await w.projection()).coins).toBe(98);
    expect(w.db.raw.prepare('SELECT COUNT(*) AS n FROM bus_cards').get()).toEqual({ n: 1 });
  });

  it('退款只退一次、原路退回：现金退回钱包、刷卡退回 1 次；上车之后永远不能退', async () => {
    const w = await setup();
    // 现金
    const cashRide = rideOf(await w.command(reserve())).rideId;
    expectOk(await w.command(payCash(cashRide)), '现金付款');
    expect((await w.projection()).coins).toBe(127);
    const refunded = w.detail(await w.command(cancel(cashRide)), 'cancel_bus_ride');
    expect(refunded).toMatchObject({ refunded: true, refundMode: 'cash', refundAmount: 3, cardRides: null, ride: { status: 'cancelled', paymentMode: 'cash' } });
    expect(sumCash(refunded.refundBag)).toBe(3);
    const back = await w.projection();
    expect(back.coins).toBe(130);
    expect(back.busRide).toBeNull();
    expectWalletSound(back);
    // 再取消一次：拒绝，钱不会再退
    expectRejected(await w.command(cancel(cashRide)), 'COMMAND_REJECTED', 'RIDE_NOT_CANCELLABLE', '第二次取消');
    expect((await w.projection()).coins).toBe(130);
    expect(w.db.raw.prepare('SELECT status, refunded FROM bus_rides WHERE ride_id = ?').get(cashRide)).toEqual({ status: 'cancelled', refunded: 1 });
    expect(w.db.raw.prepare('SELECT COUNT(*) AS n FROM economy_claimed_events WHERE event_id = ?').get(`bus_refund:${cashRide}`)).toEqual({ n: 1 });

    // 刷卡
    expectOk(await w.command(buy('bus_pass_4')), '买卡');
    const cardRide = rideOf(await w.command(reserve())).rideId;
    expectOk(await w.command(payCard(cardRide)), '刷卡');
    expect((await w.projection()).busCard?.rides).toBe(3);
    const cardBack = w.detail(await w.command(cancel(cardRide)), 'cancel_bus_ride');
    expect(cardBack).toMatchObject({ refunded: true, refundMode: 'card', refundAmount: 0, cardRides: 4 });
    expect((await w.projection()).busCard?.rides).toBe(4);
    expect((await w.projection()).coins).toBe(120);
    expectRejected(await w.command(cancel(cardRide)), 'COMMAND_REJECTED', 'RIDE_NOT_CANCELLABLE', '卡退款后第二次取消');
    expect((await w.projection()).busCard?.rides).toBe(4);

    // 上车之后：不能取消、不退
    const aboardRide = rideOf(await w.command(reserve())).rideId;
    expectOk(await w.command(payCard(aboardRide)), '刷卡');
    expectOk(await w.command(board(aboardRide)), '上车');
    expectRejected(await w.command(cancel(aboardRide)), 'COMMAND_REJECTED', 'RIDE_NOT_CANCELLABLE', '上车后取消');
    expect((await w.projection()).busCard?.rides).toBe(3);
    expectOk(await w.command(finish(aboardRide)), '下车');
    expectRejected(await w.command(cancel(aboardRide)), 'COMMAND_REJECTED', 'RIDE_NOT_CANCELLABLE', '下车后取消');
    expect((await w.projection()).busCard?.rides).toBe(3);
    expect((await w.projection()).coins).toBe(120);
  });

  it('钱包装不下退款时整笔拒绝（不只退一部分）：乘车保持已付、一分不少，腾出空位后再退', async () => {
    // 29 枚 1 币硬币 + 1 枚 5 币硬币 = 34 币，30 枚硬币（基础钱包上限）
    const w = await setup({ wallet: { coin_1: 29, coin_5: 1 }, username: 'bus_refund_full' });
    const rideId = rideOf(await w.command(reserve())).rideId;
    // 递 5 币硬币：付后 29 枚硬币，找零 1 枚 2 币硬币 → 30 枚（满了），共 31 币
    expect(sumCash(w.detail(await w.command(payCash(rideId, { paid: { coin_5: 1 } })), 'pay_bus_ride').changeBag)).toBe(2);
    const full = (await w.projection()).cashWallet;
    expect(Object.values(full).reduce((a, b) => a + b, 0)).toBe(30);
    expect(sumCash(full)).toBe(31);
    const blocked = await w.command(cancel(rideId));
    expect(blocked.status).toBe(400);
    expect(blocked.code).toBe('WALLET_CAPACITY_EXCEEDED');
    expect((await w.projection()).cashWallet).toEqual(full);
    expect((await w.projection()).busRide?.status).toBe('paid');
    // 往存钱罐放 5 枚硬币，腾出空位，再退：全额 3 币回到钱包
    expectOk(await w.command({ kind: 'piggy_deposit', cash: { coin_1: 5 } }), '存钱罐');
    const afterDeposit = (await w.projection()).cashWallet;
    const ok = w.detail(await w.command(cancel(rideId)), 'cancel_bus_ride');
    expect(ok).toMatchObject({ refunded: true, refundMode: 'cash', refundAmount: 3 });
    const end = await w.projection();
    expect(end.coins).toBe(sumCash(afterDeposit) + 3);
    expect(end.piggyBank.coin_1).toBe(5);
    expectWalletSound(end);
  });

  it('服务端重启后票卡、进行中的乘车和手上的任务都还在：权威状态在数据库里，不靠存档包', async () => {
    const w = await setup();
    const card = w.detail(await w.command(buy('bus_pass_4')), 'purchase_bus_pass').card;
    const rideId = rideOf(await w.command(reserve('bus_magic', 'bus_plaza'))).rideId;
    const task = taskOf(await w.command(issueClerk()));
    await w.restart();
    const projection = await w.projection();
    expect(projection.busCard).toEqual(card);
    expect(projection.busRide).toMatchObject({ rideId, status: 'reserved', fromStop: 'bus_magic', toStop: 'bus_plaza' });
    expect(projection.busWork).toEqual(task);
    expect(projection.coins).toBe(120);
    // 重启之后接着走完，状态机照常
    expectOk(await w.command(payCash(rideId)), '重启后付款');
    expectOk(await w.command(board(rideId)), '重启后上车');
    expectOk(await w.command(finish(rideId, 'bus_plaza')), '重启后下车');
    expect(w.detail(await w.command(completeClerk(task.taskId, 2, 'bus_cash_single')), 'complete_bus_work_task').creditedAmount).toBe(2);
    const end = await w.projection();
    expect(end.busCard?.rides).toBe(4);
    expect(end.busRide).toBeNull();
    expect(end.busWork).toBeNull();
    expect(end.coins).toBe(119);
    expectWalletSound(end);
  });

  it('坐过站：目的站没下车，之后任意一个实际停靠站都能下车；不二次扣费', async () => {
    const w = await setup({ wallet: { coin_1: 3 } });
    const rideId = rideOf(await w.command(reserve('bus_magic', 'bus_market'))).rideId;
    expectOk(await w.command(payCash(rideId)), '付款');
    expectOk(await w.command(board(rideId)), '上车');
    w.advance(5 * MINUTE);
    const later = w.detail(await w.command(finish(rideId, 'bus_bank')), 'finish_bus_ride');
    expect(later.ride).toMatchObject({ status: 'alighted', toStop: 'bus_market' });
    expect((await w.projection()).coins).toBe(0);
    expectWalletSound(await w.projection());
  });

  it('丢包后用同一个 commandId 重试：返回同一笔乘车、不再扣钱；同一个 commandId 换内容 → 409 REQUEST_ID_REUSED', async () => {
    const w = await setup();
    const rideId = rideOf(await w.command(reserve())).rideId;
    const commandId = rid();
    const first = expectOk(await w.command(payCash(rideId), commandId), '首次付款');
    const replay = await w.command(payCash(rideId), commandId);
    expect(replay.status).toBe(200);
    expect(replay.body!.replayed).toBe(true);
    expect(rideOf(replay)).toEqual(rideOf(first));
    expect(replay.body!.serverRevision).toBe(first.body!.serverRevision);
    expect((await w.projection()).coins).toBe(127);
    const mismatch = await w.command(payCard(rideId), commandId);
    expect(mismatch.status).toBe(409);
    expect(mismatch.code).toBe('REQUEST_ID_REUSED');
    expect((await w.projection()).coins).toBe(127);
    // 被拒绝的命令不占编号：同一个 commandId 改发别的内容照样能用
    const rejectedId = rid();
    expect((await w.command({ kind: 'no_such_command' }, rejectedId)).status).toBe(400);
    expectRejected(await w.command(payCash(rideId), rejectedId), 'COMMAND_REJECTED', 'RIDE_NOT_RESERVED', '已付再付');
    expectOk(await w.command(board(rideId), rejectedId), '用被拒绝过的编号上车');
  });

  it('并发重复购买：不同 commandId 各算一笔（次数和扣款都累加），同一个 commandId 只成交一笔', async () => {
    const w = await setup({ wallet: { bill_50: 3 } }); // 150 币
    const distinct = await Promise.all([0, 1, 2, 3, 4].map(() => w.command(buy('bus_pass_4'))));
    for (const out of distinct) expectOk(out, '并发买 4 次卡');
    expect((await w.projection()).busCard?.rides).toBe(20);
    expect((await w.projection()).coins).toBe(100);
    // 丢包重试造成的并发重复：5 个同编号请求，只有一笔成交
    const sameId = rid();
    const duplicates = await Promise.all([0, 1, 2, 3, 4].map(() => w.command(buy('bus_pass_20'), sameId)));
    for (const out of duplicates) expectOk(out, '并发同编号');
    expect(duplicates.filter((out) => !out.body!.replayed)).toHaveLength(1);
    const end = await w.projection();
    expect(end.busCard?.rides).toBe(40);
    expect(end.coins).toBe(60);
    expectWalletSound(end);
  });

  it('别人的乘车不能付款、上车、下车或取消（不泄露它存不存在）', async () => {
    const w = await setup();
    await w.addCharacter('c2');
    const c1Ride = rideOf(await w.command(reserve())).rideId;
    for (const command of [payCash(c1Ride), board(c1Ride), finish(c1Ride), cancel(c1Ride)]) {
      const out = await w.commandAs('c2', command);
      expect(out.status).toBe(404);
      expect(out.code).toBe('NOT_FOUND');
    }
    const c2 = await w.projection('c2');
    expect(c2.busRide).toBeNull();
    // 69 号建角初始钱包 60 币，别人的乘车操作不影响它
    expect(c2.coins).toBe(60);
    expect((await w.projection()).busRide?.status).toBe('reserved');
    expect((await w.projection()).coins).toBe(130);
    // 别人用过的乘车编号不能再用
    expectRejected(await w.commandAs('c2', reserve('bus_magic', 'bus_market', { rideId: c1Ride })), 'COMMAND_REJECTED', 'RIDE_ID_USED', '别人的编号');
  });
});

describe('48 号 §7：公交公司工作（售票 C01–C05、司机 D01 / D02）', () => {
  it('售票任务由服务端按 C01→C05 派：订单只给顾客要什么、递来多少、应收多少，不给找零答案', async () => {
    const w = await setup();
    const first = w.detail(await w.command(issueClerk()), 'issue_bus_work_task');
    expect(first).toMatchObject({
      reused: false,
      task: { job: 'clerk', taskKey: 'C01', wage: 2, routeId: null, busId: null, order: { productId: 'bus_cash_single', tender: 5, price: 3 } },
    });
    expect(first.task.taskId).toMatch(/^bwt_[0-9a-f]{12}$/);
    expect(first.task.order).not.toHaveProperty('change');
    expect((await w.projection()).busWork).toEqual(first.task);
    expect((await w.projection()).busWork).not.toHaveProperty('change');
  });

  it('C01–C05：找零和商品都对就按目录发工资；这一班最多 3 单，下一班接着派', async () => {
    const w = await setup();
    const expected: Array<[key: string, wage: number, tender: number, productId: string, change: number]> = [
      ['C01', 2, 5, 'bus_cash_single', 2],
      ['C02', 3, 20, 'bus_pass_4', 10],
      ['C03', 4, 50, 'bus_pass_10', 28],
      ['C04', 4, 50, 'bus_pass_20', 10],
      ['C05', 2, 10, 'bus_pass_4', 0],
    ];
    let coins = 130;
    // 早班 07:00–14:30：C01、C02、C03
    for (const [key, wage, tender, productId, change] of expected.slice(0, 3)) {
      const task = taskOf(await w.command(issueClerk()));
      expect(task).toMatchObject({ taskKey: key, wage, order: { tender, productId } });
      expect(task.expiresAt).toBe(w.clock() + BUS_CLERK_TASK_TTL_MS);
      const done = w.detail(await w.command(completeClerk(task.taskId, change, productId)), 'complete_bus_work_task');
      coins += wage;
      expect(done).toMatchObject({ taskId: task.taskId, job: 'clerk', taskKey: key, wage, creditedAmount: wage, uncreditedAmount: 0, routeId: null });
      expect((await w.projection()).coins).toBe(coins);
      expect((await w.projection()).busWork).toBeNull();
    }
    // 第 4 单：这一班满了
    expectRejected(await w.command(issueClerk()), 'COMMAND_REJECTED', 'SHIFT_FULL', '第 4 单');
    expect((await w.projection()).coins).toBe(coins);
    // 晚班 14:30：接着派 C04、C05，然后轮到 C01
    w.setClock(local(14, 30));
    for (const [key, wage, , productId, change] of expected.slice(3)) {
      const task = taskOf(await w.command(issueClerk()));
      expect(task.taskKey).toBe(key);
      expectOk(await w.command(completeClerk(task.taskId, change, productId)), key);
      coins += wage;
    }
    const again = taskOf(await w.command(issueClerk()));
    expect(again.taskKey).toBe('C01');
    expectOk(await w.command(completeClerk(again.taskId, 2, 'bus_cash_single')), 'C01');
    coins += 2;
    expectRejected(await w.command(issueClerk()), 'COMMAND_REJECTED', 'SHIFT_FULL', '晚班第 4 单');
    // 顾客递来的钱从来没有进过玩家的钱包：只多了工资
    expect(coins).toBe(130 + 2 + 3 + 4 + 4 + 2 + 2);
    expect((await w.projection()).coins).toBe(coins);
    // 第二天早班重新开始派
    w.setClock(local(9, 0, 1));
    expect(taskOf(await w.command(issueClerk())).taskKey).toBe('C02');
  });

  it('找零或商品不对：不发工资、不扣东西，任务留着重试；重试正确才发工资', async () => {
    const w = await setup();
    const task = taskOf(await w.command(issueClerk()));
    expectRejected(await w.command(completeClerk(task.taskId, 3, 'bus_cash_single')), 'COMMAND_REJECTED', 'WRONG_CHANGE', '找零不对');
    expectRejected(await w.command(completeClerk(task.taskId, 2, 'bus_pass_4')), 'COMMAND_REJECTED', 'WRONG_PRODUCT', '商品不对');
    expect((await w.command(completeClerk(task.taskId, -1, 'bus_cash_single'))).status).toBe(400);
    expect((await w.command(completeClerk(task.taskId, 1.5, 'bus_cash_single'))).status).toBe(400);
    expectRejected(await w.command(completeClerk(task.taskId, 2)), 'COMMAND_REJECTED', 'WRONG_PRODUCT', '没报告递了什么');
    expect((await w.projection()).coins).toBe(130);
    expect((await w.projection()).busWork?.taskId).toBe(task.taskId);
    // 手上这张没交回时再接单：原样返回同一张，不新开
    expect(w.detail(await w.command(issueClerk()), 'issue_bus_work_task')).toMatchObject({ reused: true, task: { taskId: task.taskId, taskKey: 'C01' } });
    // 工种对不上
    expectRejected(await w.command({ kind: 'complete_bus_work_task', job: 'driver', taskId: task.taskId, stopsServed: BUS_1 }), 'COMMAND_REJECTED', 'JOB_MISMATCH', '工种不符');
    // 找零也可以按面额给（2 枚 1 币硬币）
    const ok = w.detail(await w.command(completeClerk(task.taskId, { coin_1: 2 }, 'bus_cash_single')), 'complete_bus_work_task');
    expect(ok).toMatchObject({ wage: 2, creditedAmount: 2, uncreditedAmount: 0 });
    expect((await w.projection()).coins).toBe(132);
    expect((await w.projection()).busWork).toBeNull();
    // 交回过的任务不能再交
    expectRejected(await w.command(completeClerk(task.taskId, 2, 'bus_cash_single')), 'COMMAND_REJECTED', 'TASK_NOT_OPEN', '重复交回');
    expect((await w.projection()).coins).toBe(132);
  });

  it('售票任务 15 分钟没交回就作废：没有工资、不再占着手上的名额', async () => {
    const w = await setup();
    const task = taskOf(await w.command(issueClerk()));
    w.advance(BUS_CLERK_TASK_TTL_MS + 1000);
    expect((await w.projection()).busWork).toBeNull();
    expectRejected(await w.command(completeClerk(task.taskId, 2, 'bus_cash_single')), 'COMMAND_REJECTED', 'TASK_EXPIRED', '过期交回');
    expect((await w.projection()).coins).toBe(130);
    const next = taskOf(await w.command(issueClerk()));
    expect(next.taskId).not.toBe(task.taskId);
    expect(next.taskKey).toBe('C02');
  });

  it('下班 / 离开公司：把手上的售票任务放回去（作废、不发工资），名额立刻让出来，可以接司机班；重复放回原样成功', async () => {
    const w = await setup();
    const task = taskOf(await w.command(issueClerk()));
    // 手上有售票任务时接不了司机班
    expectRejected(await w.command(issueDriver('bus_1')), 'COMMAND_REJECTED', 'TASK_ACTIVE', '带着售票任务接司机班');
    const first = w.detail(await w.command(releaseTask(task.taskId)), 'release_bus_work_task');
    expect(first).toEqual({ taskId: task.taskId, job: 'clerk', status: 'expired', reused: false });
    expect((await w.projection()).busWork).toBeNull();
    expect((await w.projection()).coins).toBe(130);
    // 重复放回（丢包后换 commandId 重试）：什么也不改，原样成功
    const again = w.detail(await w.command(releaseTask(task.taskId)), 'release_bus_work_task');
    expect(again.reused).toBe(true);
    // 放回去的这张不能再交：没有工资
    expectRejected(await w.command(completeClerk(task.taskId, 2, 'bus_cash_single')), 'COMMAND_REJECTED', 'TASK_NOT_OPEN', '放回后交回');
    expect((await w.projection()).coins).toBe(130);
    // 名额让出来了：可以接司机班；司机任务也能放回去
    const d01 = taskOf(await w.command(issueDriver('bus_1')));
    expect(d01.job).toBe('driver');
    expect(w.detail(await w.command(releaseTask(d01.taskId)), 'release_bus_work_task')).toMatchObject({ taskId: d01.taskId, job: 'driver', status: 'expired' });
    expect((await w.projection()).busWork).toBeNull();
    // 放回去不等于没接过：这一班的接单数照算，再接售票是下一单
    const next = taskOf(await w.command(issueClerk()));
    expect(next.taskKey).toBe('C02');
  });

  it('放回任务：别人的任务、不存在的任务都不行；打烊后照样能放回（下班不该被营业时间拦住）；结算过的任务不能改成作废', async () => {
    const w = await setup();
    await w.addCharacter('c2');
    const task = taskOf(await w.command(issueClerk()));
    const stranger = await w.commandAs('c2', releaseTask(task.taskId));
    expect(stranger.status).toBe(404);
    expect((await w.projection()).busWork?.taskId, '别人的放回不生效').toBe(task.taskId);
    expect((await w.command(releaseTask('bwt_nope'))).status).toBe(404);
    const malformed = await w.command(releaseTask('../x'));
    expect(malformed.status).toBe(400);
    // 打烊后（22:30）下班：照常放回
    w.setClock(local(22, 30));
    expect(w.detail(await w.command(releaseTask(task.taskId)), 'release_bus_work_task').reused).toBe(false);
    expect((await w.projection()).busWork).toBeNull();
    // 结算过的任务不能放回
    w.setClock(local(10, 0));
    const done = taskOf(await w.command(issueClerk()));
    const def = BUS_CLERK_TASKS.find((t) => t.id === done.taskKey)!;
    expectOk(await w.command(completeClerk(done.taskId, def.change, def.productId ?? undefined)), `交回 ${def.id}`);
    expectRejected(await w.command(releaseTask(done.taskId)), 'COMMAND_REJECTED', 'TASK_NOT_OPEN', '放回已结算的任务');
    expect((await w.projection()).coins).toBe(130 + def.wage);
  });

  it('司机任务：按顺序停靠每一站、用时不少于线路最短圈时才发工资；bus_1 8 币、bus_2 12 币', async () => {
    const w = await setup();
    const d01 = w.detail(await w.command(issueDriver('bus_1')), 'issue_bus_work_task');
    expect(d01).toMatchObject({ reused: false, task: { job: 'driver', taskKey: 'D01', routeId: 'bus_1', busId: null, wage: 8, order: null } });
    expect(d01.task.expiresAt).toBe(w.clock() + BUS_DRIVER_TASK_TTL_MS);
    // 才过了 1 分钟：太短
    w.advance(60_000);
    const tooShort = await w.command(completeDriver(d01.task.taskId, BUS_1));
    expect(tooShort.status).toBe(400);
    expect(tooShort.details).toMatchObject({ reason: 'TOO_SHORT', elapsedMs: 60_000, minLoopMs: BUS_DRIVER_MIN_LOOP_MS.bus_1 });
    expect((await w.projection()).coins).toBe(130);
    // 站序不对：跳站、乱序、重复、多站、不在这条环上、没报告
    w.advance(BUS_DRIVER_MIN_LOOP_MS.bus_1);
    const wrongStops = [
      BUS_1.slice(0, 4),
      [BUS_1[0], BUS_1[2], BUS_1[1], BUS_1[3], BUS_1[4]],
      [BUS_1[0], BUS_1[1], BUS_1[1], BUS_1[2], BUS_1[3]],
      [...BUS_1, BUS_1[0]],
      [...BUS_2.slice(0, 4), BUS_1[4]],
      [],
    ];
    for (const stops of wrongStops) {
      expectRejected(await w.command(completeDriver(d01.task.taskId, stops)), 'COMMAND_REJECTED', 'STOPS_INVALID', stops.join('>'));
    }
    expectRejected(await w.command(completeDriver(d01.task.taskId)), 'COMMAND_REJECTED', 'STOPS_INVALID', '没报告站点');
    // 报的车不跑这条线
    expect((await w.command(completeDriver(d01.task.taskId, BUS_1, 'bus_201'))).status).toBe(400);
    expect((await w.projection()).coins).toBe(130);
    expect((await w.projection()).busWork?.taskId).toBe(d01.task.taskId);
    // 正确的一圈
    const done = w.detail(await w.command(completeDriver(d01.task.taskId, BUS_1)), 'complete_bus_work_task');
    expect(done).toMatchObject({ taskId: d01.task.taskId, job: 'driver', taskKey: 'D01', routeId: 'bus_1', wage: 8, creditedAmount: 8, uncreditedAmount: 0 });
    expect((await w.projection()).coins).toBe(138);
    expect((await w.projection()).busWork).toBeNull();
    // 重复交回：拒绝，工资只发一次
    expectRejected(await w.command(completeDriver(d01.task.taskId, BUS_1)), 'COMMAND_REJECTED', 'TASK_NOT_OPEN', '重复交回');
    expect((await w.projection()).coins).toBe(138);
    expect(w.db.raw.prepare('SELECT COUNT(*) AS n FROM economy_claimed_events WHERE event_id = ?').get(`bus_work:${d01.task.taskId}`)).toEqual({ n: 1 });

    // bus_2：从公司站交接（循环移位）也算完整一圈，工资 12
    const d02 = taskOf(await w.command(issueDriver('bus_2')));
    expect(d02).toMatchObject({ taskKey: 'D02', routeId: 'bus_2', wage: 12 });
    w.advance(BUS_DRIVER_MIN_LOOP_MS.bus_2 - 1000);
    expectRejected(await w.command(completeDriver(d02.taskId, BUS_2)), 'COMMAND_REJECTED', 'TOO_SHORT', '差 1 秒');
    w.advance(1000);
    expectOk(await w.command(completeDriver(d02.taskId, ['bus_company', ...BUS_2.slice(2), BUS_2[0]])), 'bus_2 循环移位');
    expect((await w.projection()).coins).toBe(150);
  });

  it('司机任务：别人的任务、不存在的任务都不能交；手上有司机任务时不能接售票任务', async () => {
    const w = await setup();
    await w.addCharacter('c2');
    const mine = taskOf(await w.command(issueDriver('bus_1'))).taskId;
    w.advance(BUS_DRIVER_MIN_LOOP_MS.bus_1);
    const other = await w.commandAs('c2', completeDriver(mine, BUS_1));
    expect(other.status).toBe(404);
    expect(other.code).toBe('NOT_FOUND');
    expect((await w.command(completeDriver('bwt_doesnotexist', BUS_1))).status).toBe(404);
    expect((await w.command(completeDriver('bad id!', BUS_1))).status).toBe(400);
    expect((await w.projection('c2')).coins).toBe(60);
    expect((await w.projection()).busWork?.taskId).toBe(mine);
    expectRejected(await w.command(issueClerk()), 'COMMAND_REJECTED', 'TASK_ACTIVE', '有司机任务时接售票');
    expect(w.detail(await w.command(issueDriver('bus_1')), 'issue_bus_work_task')).toMatchObject({ reused: true, task: { taskId: mine } });
    // 参数不合法直接 400（即使手上已经有一张）；想换线路：先把手上这张跑完
    expect((await w.command(issueDriver('bus_9'))).status).toBe(400);
    expect((await w.command(issueDriver())).status).toBe(400);
    expect((await w.command(issueDriver('bus_1', 'bus_201'))).status).toBe(400);
    expect((await w.command({ kind: 'issue_bus_work_task', job: 'chef' })).status).toBe(400);
    expectRejected(await w.command(issueDriver('bus_2')), 'COMMAND_REJECTED', 'TASK_ACTIVE', '换线路');
  });

  it('司机任务 2 小时没跑完就作废，没有工资', async () => {
    const w = await setup();
    const task = taskOf(await w.command(issueDriver('bus_1'))).taskId;
    w.advance(BUS_DRIVER_TASK_TTL_MS + 1000);
    expect((await w.projection()).busWork).toBeNull();
    expectRejected(await w.command(completeDriver(task, BUS_1)), 'COMMAND_REJECTED', 'TASK_EXPIRED', '过期交回');
    expect((await w.projection()).coins).toBe(130);
    expect(taskOf(await w.command(issueDriver('bus_1'))).taskId).not.toBe(task);
  });
});

describe('48 号：营业时间与跨午夜（公交公司 07:00–22:00，末班司机任务 21:45）', () => {
  it('来访登记：营业中进店算有效来访，打烊后不算；公交公司不单独登记业务', async () => {
    const w = await setup();
    w.setClock(local(9, 0));
    expect(await w.visit('bus_company', 'enter')).toMatchObject({ status: 200, body: { open: true, visitValid: true, operation: null } });
    expect((await w.visit('bus_company', 'start')).status).toBe(400);
    expect((await w.visit('bus_company', 'cancel')).status).toBe(400);
    expect((await w.visit('nowhere', 'enter')).status).toBe(400);
    expect((await w.visit('bus_company', 'exit')).status).toBe(200);
    w.setClock(local(6, 59));
    expect((await w.visit('bus_company', 'enter')).body).toMatchObject({ open: false, visitValid: false });
    w.setClock(local(22, 0));
    expect((await w.visit('bus_company', 'query')).body).toMatchObject({ open: false, visitValid: false, operation: null });
    // 在店里、打烊前已发出的请求：沿用既有的 2 分钟宽限
    w.setClock(local(21, 59));
    expect((await w.visit('bus_company', 'enter')).body).toMatchObject({ open: true, visitValid: true });
    w.setClock(local(21, 59, 0, 50));
    expectOk(await w.command(buy('bus_pass_4')), '营业中买卡');
    w.setClock(local(22, 0, 0, 30));
    expectOk(await w.command(buy('bus_pass_4')), '打烊后 30 秒的宽限');
    w.setClock(local(22, 3));
    const graceOver = await w.command(buy('bus_pass_4'));
    expect(graceOver.status).toBe(409);
    expect(graceOver.code).toBe('SHOP_CLOSED');
    expect(graceOver.details).toMatchObject({ shopId: 'bus_company' });
    expect((await w.projection()).busCard?.rides).toBe(8);
    // 离店后再来：没有有效来访
    expect((await w.visit('bus_company', 'exit')).status).toBe(200);
    expect((await w.command(buy('bus_pass_4'))).code).toBe('SHOP_CLOSED');
    expect((await w.projection()).busCard?.rides).toBe(8);
  });

  it('22:00 打烊：不卖卡、不接任务、不新预约、不给没付的预约付款（一个子儿不扣）；已经付钱的乘车照常上车、坐到站', async () => {
    const w = await setup();
    await w.addCharacter('c2');
    // 21:50：约好并付钱的一趟 + 手上的一张售票任务
    w.setClock(local(21, 50));
    const paidRide = rideOf(await w.command(reserve('bus_magic', 'bus_plaza'))).rideId;
    expectOk(await w.command(payCash(paidRide)), '21:50 付款');
    const task = taskOf(await w.command(issueClerk()));
    expect(task.taskKey).toBe('C01');
    // 21:59:50：另一个角色约了还没付的一趟
    w.setClock(local(21, 59, 0, 50));
    const unpaid = rideOf(await w.commandAs('c2', reserve())).rideId;
    const before = await w.projection();
    expect(before.coins).toBe(127);

    w.setClock(local(22, 0, 0, 5));
    for (const [name, out] of [
      ['买卡', await w.command(buy('bus_pass_4'))],
      ['接售票任务', await w.command(issueClerk())],
      ['接司机任务', await w.command(issueDriver('bus_1'))],
      ['新预约', await w.command(reserve('bus_market', 'bus_park', { busId: 'bus_102' }))],
      ['给没付的预约付款', await w.commandAs('c2', payCash(unpaid))],
    ] as Array<[string, Outcome]>) {
      expect(out.status, name).toBe(409);
      expect(out.code, name).toBe('SHOP_CLOSED');
    }
    const after = await w.projection();
    expect(after.cashWallet).toEqual(before.cashWallet);
    expect(after.busCard).toBeNull();
    expect((await w.projection('c2')).coins).toBe(60);
    // 已付的乘车：上车、到站下车都不受打烊影响；已接的任务可以交回并领工资
    expectOk(await w.command(board(paidRide)), '打烊后上车');
    expectOk(await w.command(finish(paidRide, 'bus_plaza')), '打烊后下车');
    expect(w.detail(await w.command(completeClerk(task.taskId, 2, 'bus_cash_single')), 'complete_bus_work_task').creditedAmount).toBe(2);
    // 没付的预约可以取消（安全离场），不涉及钱
    expectOk(await w.commandAs('c2', cancel(unpaid)), '取消没付的预约');
    expect((await w.projection('c2')).busRide).toBeNull();
    const end = await w.projection();
    expect(end.busRide).toBeNull();
    expect(end.coins).toBe(129);
    expectWalletSound(end);
    // 07:00 之前同样是打烊
    w.setClock(local(6, 59, 1));
    expect((await w.command(buy('bus_pass_4'))).code).toBe('SHOP_CLOSED');
    expect((await w.command(issueClerk())).code).toBe('SHOP_CLOSED');
    expect((await w.command(reserve())).code).toBe('SHOP_CLOSED');
    expect((await w.projection()).coins).toBe(129);
    w.setClock(local(7, 0, 1));
    expectOk(await w.command(buy('bus_pass_4')), '07:00 开门后买卡');
  });

  it('21:45 之后不再新接司机任务；已经接的可以跑完最后一圈，打烊后交回也照发工资', async () => {
    const w = await setup();
    await w.addCharacter('c2');
    w.setClock(local(21, 44));
    const held = taskOf(await w.command(issueDriver('bus_1', 'bus_102')));
    expect(held).toMatchObject({ taskKey: 'D01', busId: 'bus_102' });
    w.setClock(local(21, 46));
    // 已接的那张：原样返回，不算新接
    expect(w.detail(await w.command(issueDriver('bus_1')), 'issue_bus_work_task')).toMatchObject({ reused: true, task: { taskId: held.taskId } });
    // 换一个角色：截止之后新接不了
    const other = await w.commandAs('c2', issueDriver('bus_2'));
    expect(other.status).toBe(409);
    expect(other.details).toMatchObject({ reason: 'LAST_DRIVER_TASK_PASSED', lastMinute: BUS_LAST_DRIVER_TASK_MINUTE });
    // 已经截止的班次回拨不复活。
    w.setClock(local(21, 44, 0, 59));
    expectRejected(await w.commandAs('c2', issueDriver('bus_2')), 'COMMAND_REJECTED', 'LAST_DRIVER_TASK_PASSED', '回拨并尝试重复开放已截止班次');
    // 最后一圈：22:05 交回，工资照发
    w.setClock(local(22, 5));
    const done = w.detail(await w.command(completeDriver(held.taskId, BUS_1, 'bus_102')), 'complete_bus_work_task');
    expect(done).toMatchObject({ wage: 8, creditedAmount: 8 });
    expect((await w.projection()).coins).toBe(138);
  });

  it('59 号：司机末班截止读发布规则；接任务走公共准入——打烊宽限内凭来访记录仍能接售票，宽限不越过司机截止', async () => {
    // 截止时刻只有一份：与 shared/bus_company/bus.ts 司机任务自己的那个常量同值；服务端 bus.ts 不再读旧常量
    expect(BUS_DRIVER_SHIFT_CUTOFF).toBe(BUS_LAST_DRIVER_TASK_MINUTE);
    const busSrc = readFileSync(fileURLToPath(new URL('../../src/bus_company/bus.ts', import.meta.url)), 'utf8');
    expect(busSrc).not.toMatch(/BUS_LAST_DRIVER_TASK_MINUTE/);
    expect(busSrc).toContain('ctx.timing.settings.driver.cutoff');
    expect(busSrc).toContain('canAcceptNewVenueTask(');

    const w = await setup();
    w.setClock(local(21, 59));
    expect(await w.visit('bus_company', 'enter')).toMatchObject({ status: 200, body: { open: true, visitValid: true } });
    // 22:01：打烊后 1 分钟，仍在 2 分钟宽限内——空手接司机被班次截止拦（截止比互斥先判），接售票照常
    w.setClock(local(22, 1));
    expectRejected(await w.command(issueDriver('bus_1')), 'COMMAND_REJECTED', 'LAST_DRIVER_TASK_PASSED', '宽限内接司机');
    expect((await w.command(issueDriver('bus_1'))).details).toMatchObject({ lastMinute: BUS_DRIVER_SHIFT_CUTOFF });
    const clerkIssued = await w.command(issueClerk());
    expectOk(clerkIssued, '打烊宽限内接售票任务');
    const clerk = taskOf(clerkIssued);
    // 手上有售票任务、又过了截止：仍是截止优先（公共层先查班次截止，再交单店规则判互斥）
    expectRejected(await w.command(issueDriver('bus_1')), 'COMMAND_REJECTED', 'LAST_DRIVER_TASK_PASSED', '售票任务在手 + 过了截止');
    // 22:03：已超过 2 分钟宽限
    w.setClock(local(22, 3));
    const late = await w.command(issueClerk());
    expect(late.status).toBe(409);
    expect(late.code).toBe('SHOP_CLOSED');
    // 第二天营业时间里：放回售票任务后接司机，互斥规则照常生效
    w.setClock(local(10, 0, 1));
    expectOk(await w.command(releaseTask(clerk.taskId)), '放回');
    const driver = taskOf(await w.command(issueDriver('bus_1')));
    expectRejected(await w.command(issueClerk()), 'COMMAND_REJECTED', 'TASK_ACTIVE', '有司机任务时接售票');
    expect((await w.command(issueClerk())).details).toMatchObject({ taskId: driver.taskId, job: 'driver' });
  });

  it('跨午夜 23:59 → 00:05：夜里不卖卡、不接任务、不新乘车；已付的乘车能坐到站，凌晨取消能原路退款，从不出现负数', async () => {
    const w = await setup();
    await w.addCharacter('c2');
    w.setClock(local(21, 0));
    // c1：现金付好的一趟（21:00）；c2：刷卡付好但还没上车的一趟
    const cashRide = rideOf(await w.command(reserve('bus_market', 'bus_park', { busId: 'bus_102' }))).rideId;
    expectOk(await w.command(payCash(cashRide)), 'c1 现金付款');
    expectOk(await w.commandAs('c2', buy('bus_pass_4')), 'c2 买卡');
    const cardRide = rideOf(await w.commandAs('c2', reserve('bus_magic', 'bus_bank'))).rideId;
    expectOk(await w.commandAs('c2', payCard(cardRide)), 'c2 刷卡');
    const c2Before = await w.projection('c2');
    expect(c2Before.busCard?.rides).toBe(3);

    const night = async (dayOffset: number, h: number, m: number): Promise<void> => {
      w.setClock(local(h, m, dayOffset));
      for (const [name, out] of [
        ['买卡', await w.command(buy('bus_pass_10'))],
        ['接售票任务', await w.command(issueClerk())],
        ['接司机任务', await w.command(issueDriver('bus_1'))],
        ['新预约', await w.command(reserve())],
      ] as Array<[string, Outcome]>) {
        expect(out.code, `${name} @${h}:${m}`).toBe('SHOP_CLOSED');
      }
      const projection = await w.projection();
      expectWalletSound(projection);
      expectWalletSound(await w.projection('c2'));
      expect(projection.coins).toBe(127);
    };
    await night(0, 23, 59);
    // 已付的乘车：23:59 上车，00:05（第二天）下车，车费不变
    expectOk(await w.command(board(cashRide)), '23:59 上车');
    await night(1, 0, 5);
    expectOk(await w.command(finish(cashRide, 'bus_park')), '00:05 下车');
    expect((await w.projection()).busRide).toBeNull();
    // 另一趟刷卡付了没上车的：第二天凌晨取消，退回 1 次次数；不会退第二次
    expect(w.detail(await w.commandAs('c2', cancel(cardRide)), 'cancel_bus_ride')).toMatchObject({ refunded: true, refundMode: 'card', cardRides: 4 });
    expectRejected(await w.commandAs('c2', cancel(cardRide)), 'COMMAND_REJECTED', 'RIDE_NOT_CANCELLABLE', '第二次取消');
    const c2After = await w.projection('c2');
    expect(c2After.busCard?.rides).toBe(4);
    expect(c2After.coins).toBe(c2Before.coins);
    // 第二天 07:00 开门：新的早班
    w.setClock(local(7, 0, 1));
    expect(taskOf(await w.command(issueClerk())).taskKey).toBe('C01');
    expectOk(await w.command(buy('bus_pass_4')), '第二天买卡');
    const end = await w.projection();
    expect(end.coins).toBe(127 - 10);
    expectWalletSound(end);
  });
});
