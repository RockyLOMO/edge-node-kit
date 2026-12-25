import { rmSync } from 'node:fs';
import { afterEach, expect } from 'vitest';
import { BUS_CLERK_TASKS } from '../../../shared/bus_company/bus.ts';
import type { EconomyCommandResult, ShopVisitDto } from '../../../shared/protocol.ts';
import type { OpenCharacterResult } from '../../../shared/save/playProtocol.ts';
import type { ShopVisitTimes } from '../../../shared/clock/worldSchedule.ts';
import { buildApp } from '../../src/app.ts';
import { openDb, type Db } from '../../src/db.ts';
import { createTestApp, errorOf, sendWithObservedClock as send, sessionCookieOf, type InjectResult, type TestApp } from '../helpers.ts';
import { local } from '../clock/serviceClockFixture.ts';

/** 每个用例可能起好几套独立的服务（一个用例里要对比不同时刻 / 不同来访状态）：用例结束时全部关掉并删掉临时目录 */
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

let seq = 0;
const rid = (prefix = 'lc'): string => `${prefix}_${(++seq).toString(36).padStart(8, '0')}`;

interface Outcome {
  readonly status: number;
  readonly body: EconomyCommandResult | null;
  readonly code: string | null;
  readonly details: Record<string, unknown> | null;
}

type VisitAction = 'enter' | 'exit' | 'start' | 'cancel' | 'query';
type VisitMapId = 'supermarket' | 'bank' | 'bus_company' | 'hair_salon';

interface World {
  readonly app: TestApp['app'];
  readonly db: Db;
  readonly cookie: string;
  now(): number;
  setClock(ms: number): void;
  userId(characterId?: string): string;
  /** 69 号：这个角色当前标签页的写入会话请求头（x-play-session / x-writer-epoch / x-data-epoch） */
  headers(characterId?: string): Record<string, string>;
  command(command: Record<string, unknown>, operationId?: string | null, characterId?: string): Promise<Outcome>;
  addCharacter(characterId: string): Promise<void>;
  visit(
    mapId: VisitMapId,
    action: VisitAction,
    operation?: { operationId: string; kind: string; business: string },
  ): Promise<{ status: number; body: ShopVisitDto | null; code: string | null }>;
  /** 服务端自己记下的来访时刻（shop_visits）：把真实输入喂给纯函数用 */
  visitRow(mapId: VisitMapId, characterId?: string): ShopVisitTimes | null;
}

interface PlayWriter {
  readonly sessionId: string;
  readonly writerEpoch: number;
  readonly dataEpoch: number;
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

let openSeq = 0;

async function setup(opts: { hour?: number; minute?: number; sec?: number; ms?: number } = {}): Promise<World> {
  const base = await createTestApp({ maxCharacters: 5, registerPerHour: 1000, loginPerQuarterHour: 1000, takeoverPerQuarterHour: 1000 });
  await base.app.close();
  let clockMs = local(opts.hour ?? 10, opts.minute ?? 0, opts.sec ?? 0, opts.ms ?? 0);
  const db = openDb(base.config.dbFile);
  const app = await buildApp({ config: base.config, db, nowMs: () => clockMs, weatherOptions: { upstreamEnabled: false } });
  await app.ready();
  cleanups.push(async () => {
    await app.close(); // onClose 里会关数据库
    rmSync(base.dir, { recursive: true, force: true });
  });

  const reg = await send(app, 'POST', '/api/v1/auth/register', { username: `life_${(++seq).toString(36)}`, password: 'correct horse battery' });
  expect(reg.statusCode).toBe(201);
  const cookie = sessionCookieOf(reg.headers['set-cookie']);

  // 69 号：真实建角（服务端初始化合法初始角色）+ open 取得当前标签页写入会话；不再整档 PUT 预置资产
  const writers = new Map<string, PlayWriter>();
  const headers = (characterId = 'c1'): Record<string, string> => {
    const writer = writers.get(characterId);
    if (!writer) throw new Error(`角色 ${characterId} 没有打开的写入会话`);
    return playHeadersOf(writer);
  };
  const addCharacter = async (characterId: string): Promise<void> => {
    const created = await send(app, 'POST', '/api/v1/characters', createCharacterBody(characterId), { cookie });
    expect(created.statusCode, created.body).toBe(200);
    const sessionId = `sess_life_${(++openSeq).toString(36)}_${characterId}`;
    const openedRes = await send(app, 'POST', `/api/v1/characters/${characterId}/open`, { sessionId }, { cookie });
    expect(openedRes.statusCode, openedRes.body).toBe(200);
    const opened = openedRes.json<OpenCharacterResult>();
    expect(opened).toMatchObject({ sessionId, writerEpoch: 1, dataEpoch: 1, version: 1 });
    writers.set(characterId, { sessionId: opened.sessionId, writerEpoch: opened.writerEpoch, dataEpoch: opened.dataEpoch });
  };
  await addCharacter('c1');

  const userIdOf = (characterId = 'c1'): string =>
    (db.raw.prepare('SELECT user_id FROM saves WHERE character_id = ?').get(characterId) as { user_id: string }).user_id;
  const parse = (res: InjectResult): Outcome => {
    if (res.statusCode === 200) return { status: 200, body: res.json<EconomyCommandResult>(), code: null, details: null };
    const err = errorOf(res.json());
    return { status: res.statusCode, body: null, code: err.code, details: err.details ?? null };
  };
  return {
    app,
    db,
    cookie,
    now: () => clockMs,
    setClock: (ms) => {
      clockMs = ms;
    },
    userId: userIdOf,
    headers,
    command: async (command, operationId = null, characterId = 'c1') =>
      parse(
        await send(
          app,
          'POST',
          `/api/v1/saves/${characterId}/economy/commands`,
          { commandId: rid(), expectedServerRevision: null, command, operationId },
          { cookie, headers: headers(characterId) },
        ),
      ),
    addCharacter,
    visit: async (mapId, action, operation) => {
      const res = await send(
        app,
        'POST',
        '/api/v1/saves/c1/visit',
        { mapId, action, ...(operation ? { operation } : {}) },
        { cookie, headers: headers('c1') },
      );
      if (res.statusCode === 200) return { status: 200, body: res.json<ShopVisitDto>(), code: null };
      return { status: res.statusCode, body: null, code: errorOf(res.json()).code };
    },
    visitRow: (mapId, characterId = 'c1') => {
      const row = db.raw
        .prepare('SELECT entered_at, last_active_at FROM shop_visits WHERE user_id = ? AND character_id = ? AND map_id = ?')
        .get(userIdOf(characterId), characterId, mapId) as { entered_at: number; last_active_at: number } | undefined;
      return row ? { enteredAtMs: row.entered_at, lastActiveAtMs: row.last_active_at } : null;
    },
  };
}

const detailOf = (out: Outcome): Record<string, unknown> => (out.body?.detail ?? {}) as Record<string, unknown>;
const expectOk = (out: Outcome, what: string): void => {
  expect(out.status, `${what}：${out.code ?? ''} ${JSON.stringify(out.details ?? '')}`).toBe(200);
};
const column = (db: Db, sql: string, ...params: string[]): unknown => {
  const row = db.raw.prepare(sql).get(...params) as Record<string, unknown> | undefined;
  return Object.values(row ?? {})[0];
};

// ── 命令（面额都从 69 号建角初始钱包里出：coin_1×6、coin_2×2、coin_5×1、bill_5×1、bill_10×2、bill_20×1，共 60 币）──
const exchange = (): Record<string, unknown> => ({ kind: 'bank_exchange', give: { coin_1: 2 }, receive: { coin_2: 1 } });
const deposit = (): Record<string, unknown> => ({ kind: 'bank_deposit', cash: { bill_10: 1 } });
const buyPass = (): Record<string, unknown> => ({ kind: 'purchase_bus_pass', productId: 'bus_pass_4' });
const issueWork = (jobKind = 'stock_clerk'): Record<string, unknown> => ({
  kind: 'issue_market_work_task',
  shiftId: 'shift_01',
  jobKind,
  difficultyTier: 2,
  targets: [{ sku: 'milk', qty: 3 }],
});
const completeWork = (taskId: string, jobKind = 'stock_clerk'): Record<string, unknown> => ({
  kind: 'complete_market_work',
  taskId,
  jobKind,
  completedTargets: [{ sku: 'milk', qty: 3 }],
  independent: true,
  hintsUsed: 0,
});
const issueClerk = (): Record<string, unknown> => ({ kind: 'issue_bus_work_task', job: 'clerk' });
const issueDriver = (routeId: string): Record<string, unknown> => ({ kind: 'issue_bus_work_task', job: 'driver', routeId });
/** 这个角色第 n 张（从 0 数）售票任务的交回命令：服务端按 C01→C05 轮流派，找零要给对 */
const completeClerkNo = (n: number, taskId: string): Record<string, unknown> => {
  const def = BUS_CLERK_TASKS[n % BUS_CLERK_TASKS.length];
  return { kind: 'complete_bus_work_task', job: 'clerk', taskId, changeGiven: def.change, productIdGiven: def.productId };
};
const releaseTask = (taskId: string): Record<string, unknown> => ({ kind: 'release_bus_work_task', taskId });
const reserve = (): Record<string, unknown> => ({ kind: 'reserve_bus_ride', busId: 'bus_101', routeId: 'bus_1', fromStop: 'bus_magic', toStop: 'bus_market' });
const payCash = (rideId: string): Record<string, unknown> => ({ kind: 'pay_bus_ride', rideId, paymentMode: 'cash' });
const board = (rideId: string): Record<string, unknown> => ({ kind: 'board_bus_ride', rideId });
const finish = (rideId: string): Record<string, unknown> => ({ kind: 'finish_bus_ride', rideId, stopId: 'bus_market' });
const cancelRide = (rideId: string): Record<string, unknown> => ({ kind: 'cancel_bus_ride', rideId });
const rideIdOf = (out: Outcome): string => (detailOf(out).ride as { rideId: string }).rideId;
const taskIdOf = (out: Outcome): string => (detailOf(out).task as { taskId: string }).taskId;

interface BeautyTask {
  readonly taskId: string;
  readonly status: string;
  readonly expectedChange: number;
  readonly steps: ReadonlyArray<{ readonly serviceId: string; readonly done: boolean }>;
}
const beautyTaskOf = (out: Outcome): BeautyTask => detailOf(out).task as BeautyTask;
const issueBeauty = (role: string, serviceIds: string[], npcId = 'claire'): Record<string, unknown> => ({
  kind: 'issue_service_work',
  shop: 'hair_salon',
  role,
  npcId,
  level: 2,
  serviceIds,
});
const advanceBeauty = (task: BeautyTask, index: number): Record<string, unknown> => ({
  kind: 'advance_service_work',
  taskId: task.taskId,
  stepIndex: index,
  serviceId: task.steps[index].serviceId,
});
export {
  setup,
  detailOf,
  expectOk,
  column,
  exchange,
  deposit,
  buyPass,
  issueWork,
  completeWork,
  issueClerk,
  issueDriver,
  completeClerkNo,
  releaseTask,
  reserve,
  payCash,
  board,
  finish,
  cancelRide,
  rideIdOf,
  taskIdOf,
  beautyTaskOf,
  issueBeauty,
  advanceBeauty,
  type VisitAction,
  type VisitMapId,
  type World,
};
