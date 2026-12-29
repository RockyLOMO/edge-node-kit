import { createBody } from '../characterFixture.ts';
/**
 * 69 号 §6–§12：服务端唯一存档游玩接口（/api/v1/characters）的真实 Fastify 测试。
 *
 * 每个用例使用独立临时数据目录与独立 Fastify 实例，走真实注册会话、CSRF、SQLite 迁移与事务；
 * 不连接真实数据库，也不直接读写存档表来伪造进度。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { CSRF_HEADER, CSRF_VALUE, DEVICE_ACTIVE_WINDOW_MS } from '../../../shared/protocol.ts';
import type {
  CloseCharacterResult,
  CreateCharacterResult,
  DeleteCharacterResult,
  GetCharacterAlbumResult,
  GetCharacterChangesResult,
  GetCharacterMapResult,
  ListCharactersResult,
  OpenCharacterResult,
  PlayReceiptCancelResult,
  PlayReceiptQueryResult,
  SubmitActionsResult,
  TransitionResult,
} from '../../../shared/save/playProtocol.ts';
import { PNG_1X1, sha256Hex } from '../fixtures.ts';
import { createTestApp, errorOf, send, sessionCookieOf, type TestApp } from '../helpers.ts';

const API = '/api/v1';
const WIDE = { registerPerHour: 1000, loginPerQuarterHour: 1000, loginFailuresPerQuarterHour: 1000, takeoverPerQuarterHour: 1000 };
const PASSWORD = 'correct horse battery';

let ctx: TestApp | null = null;
afterEach(async () => {
  await ctx?.cleanup();
  ctx = null;
});

async function register(app: TestApp['app'], username: string): Promise<string> {
  const res = await send(app, 'POST', `${API}/auth/register`, { username, password: PASSWORD });
  expect(res.statusCode, `注册 ${username}`).toBe(201);
  return sessionCookieOf(res.headers['set-cookie']);
}

/** 现有前端在角色请求上携带的标签页写入标识；服务端仍以请求体/会话为准，但必须容忍这些头。 */
function playHeaders(sessionId: string, writerEpoch: number, dataEpoch: number): Record<string, string> {
  return {
    'x-play-session': sessionId,
    'x-writer-epoch': String(writerEpoch),
    'x-data-epoch': String(dataEpoch),
  };
}

interface ActionEnvelopeLike {
  opId: string;
  sequence: number;
  mapId: string;
  dependsOn: string[];
  action: Record<string, unknown>;
}

function placeChair(opId: string, x: number, extraActionFields: Record<string, unknown> = {}, mapId = 'home'): ActionEnvelopeLike {
  return {
    opId,
    sequence: 1,
    mapId,
    dependsOn: [],
    action: {
      type: 'place',
      room: 'home',
      instanceId: 'welcome_cloud_chair',
      x,
      y: 2,
      rotation: 0,
      z: 0,
      ...extraActionFields,
    },
  };
}

async function open(
  app: TestApp['app'],
  cookie: string,
  characterId: string,
  sessionId: string,
  takeover?: boolean,
) {
  const body = takeover === undefined ? { sessionId } : { sessionId, takeover };
  return send(app, 'POST', `${API}/characters/${characterId}/open`, body, { cookie });
}

describe('69 号游玩接口：新建 → open → 移动椅子 → 重放 → 切图 → 关闭', () => {
  it('完整主链路走真实会话、SQLite 事务与幂等重放', async () => {
    ctx = await createTestApp(WIDE);
    const cookie = await register(ctx.app, 'play_flow_one');
    const id = 'char_play_flow_1';
    const sessionId = 'sess_play_flow_a';
    const guard = playHeaders(sessionId, 1, 1);

    // 未登录不能访问角色接口
    const anon = await send(ctx.app, 'GET', `${API}/characters`);
    expect(anon.statusCode).toBe(401);
    expect(errorOf(anon.body).code).toBe('AUTH_REQUIRED');

    const emptyList = await send(ctx.app, 'GET', `${API}/characters`, undefined, { cookie });
    expect(emptyList.statusCode).toBe(200);
    expect(emptyList.json<ListCharactersResult>().characters).toEqual([]);

    // 建角：服务端生成初始家、物品、宠物与任务；同内容重试返回同一角色
    const createRes = await send(ctx.app, 'POST', `${API}/characters`, createBody(id), { cookie });
    expect(createRes.statusCode).toBe(200);
    const created = createRes.json<CreateCharacterResult>();
    expect(created).toMatchObject({ characterId: id, created: true, version: 1, dataEpoch: 1, mapId: 'home' });
    expect(created.summary).toMatchObject({
      characterId: id,
      nickname: '小莓',
      coins: 60,
      version: 1,
      dataEpoch: 1,
      mapId: 'home',
    });

    const createRetry = await send(ctx.app, 'POST', `${API}/characters`, createBody(id), { cookie });
    expect(createRetry.statusCode).toBe(200);
    expect(createRetry.json<CreateCharacterResult>()).toMatchObject({ characterId: id, created: false, version: 1 });

    const createConflict = await send(ctx.app, 'POST', `${API}/characters`, createBody(id, '小桃'), { cookie });
    expect(createConflict.statusCode).toBe(409);
    expect(errorOf(createConflict.body).code).toBe('CHARACTER_ALREADY_EXISTS');

    const listRes = await send(ctx.app, 'GET', `${API}/characters`, undefined, { cookie });
    expect(listRes.statusCode).toBe(200);
    const listed = listRes.json<ListCharactersResult>();
    expect(listed.characters).toHaveLength(1);
    expect(listed.characters[0]).toMatchObject({ characterId: id, nickname: '小莓', version: 1, dataEpoch: 1, mapId: 'home' });

    // open：建立标签页写入会话，返回当前可玩投影与写入/数据代次
    const openRes = await open(ctx.app, cookie, id, sessionId);
    expect(openRes.statusCode).toBe(200);
    const opened = openRes.json<OpenCharacterResult>();
    expect(opened).toMatchObject({ sessionId, writerEpoch: 1, dataEpoch: 1, version: 1, mapId: 'home' });
    expect(opened.pendingReceipts).toEqual([]);
    expect(opened.view.characterId).toBe(id);
    expect(opened.view.mapId).toBe('home');
    expect(opened.view.rooms).toHaveLength(1);
    expect(opened.view.rooms?.[0]).toMatchObject({ roomId: `${id}:home` });
    expect(Array.isArray(opened.view.rooms?.[0]?.furniture)).toBe(true);

    // 第一批：把云朵椅放进小屋
    const placeRes = await send(
      ctx.app,
      'POST',
      `${API}/characters/${id}/actions`,
      {
        sessionId,
        writerEpoch: 1,
        dataEpoch: 1,
        version: 1,
        batchId: 'batch_flow_place',
        actions: [placeChair('op_chair_place_1', 6)],
      },
      { cookie, headers: guard },
    );
    expect(placeRes.statusCode).toBe(200);
    const placed = placeRes.json<SubmitActionsResult>();
    expect(placed).toMatchObject({ version: 2, dataEpoch: 1, mapId: 'home' });
    expect(placed.results).toEqual([{ opId: 'op_chair_place_1', status: 'applied', version: 2 }]);
    expect(placed.delta.version).toBe(2);
    expect(placed.delta.domains.map((d) => d.domainKey).sort()).toEqual(['core', 'home']);

    // 第二批：移动椅子到 x=7
    const moveBody = {
      sessionId,
      writerEpoch: 1,
      dataEpoch: 1,
      version: 2,
      batchId: 'batch_flow_move',
      actions: [placeChair('op_chair_move_2', 7)],
    };
    const moveRes = await send(ctx.app, 'POST', `${API}/characters/${id}/actions`, moveBody, { cookie, headers: playHeaders(sessionId, 1, 1) });
    expect(moveRes.statusCode).toBe(200);
    const moved = moveRes.json<SubmitActionsResult>();
    expect(moved).toMatchObject({ version: 3, dataEpoch: 1, mapId: 'home' });
    expect(moved.results).toEqual([{ opId: 'op_chair_move_2', status: 'applied', version: 3 }]);

    // 重放同一操作：返回原回执，不再推进版本、不重复改动
    const replayRes = await send(
      ctx.app,
      'POST',
      `${API}/characters/${id}/actions`,
      { ...moveBody, version: 3 },
      { cookie, headers: guard },
    );
    expect(replayRes.statusCode).toBe(200);
    const replayed = replayRes.json<SubmitActionsResult>();
    expect(replayed.version).toBe(3);
    expect(replayed.results).toEqual([{ opId: 'op_chair_move_2', status: 'applied', replayed: true, version: 3 }]);
    expect(replayed.delta.domains).toEqual([]);

    // 同 opId 不同内容：拒绝，不覆盖原结果
    const reuseRes = await send(
      ctx.app,
      'POST',
      `${API}/characters/${id}/actions`,
      { sessionId, writerEpoch: 1, dataEpoch: 1, version: 3, batchId: 'batch_flow_reuse', actions: [placeChair('op_chair_move_2', 8)] },
      { cookie, headers: guard },
    );
    expect(reuseRes.statusCode).toBe(409);
    expect(errorOf(reuseRes.body).code).toBe('OP_ID_REUSED');

    // 读当前地图与版本变化：椅子仍在 x=7，只增加一次
    const mapRes = await send(ctx.app, 'GET', `${API}/characters/${id}/maps/home`, undefined, { cookie, headers: guard });
    expect(mapRes.statusCode).toBe(200);
    const home = mapRes.json<GetCharacterMapResult>();
    expect(home).toMatchObject({ characterId: id, mapId: 'home', version: 3, dataEpoch: 1, deleted: false });
    expect(home.prepTicket).toMatch(/^pt_/);
    const furniture = home.view.rooms?.[0]?.furniture as Array<Record<string, unknown>>;
    expect(furniture.filter((item) => item.instanceId === 'welcome_cloud_chair')).toEqual([
      { instanceId: 'welcome_cloud_chair', furnitureId: 'cloud_chair', x: 7, y: 2, rotation: 0, z: 0, state: {}, placedAt: expect.any(Number) },
    ]);

    const changesRes = await send(ctx.app, 'GET', `${API}/characters/${id}/changes?knownVersion=1`, undefined, { cookie, headers: guard });
    expect(changesRes.statusCode).toBe(200);
    const changes = changesRes.json<GetCharacterChangesResult>();
    expect(changes).toMatchObject({ characterId: id, version: 3, dataEpoch: 1, mapId: 'home', deleted: false });
    expect(changes.changed.map((d) => d.domainKey).sort()).toEqual(['core', 'home']);
    const upToDate = await send(ctx.app, 'GET', `${API}/characters/${id}/changes?knownVersion=3`, undefined, { cookie, headers: guard });
    expect(upToDate.json<GetCharacterChangesResult>().changed).toEqual([]);

    // 准备目标地图票据并切图：home → town
    const townRes = await send(ctx.app, 'GET', `${API}/characters/${id}/maps/town`, undefined, { cookie, headers: guard });
    expect(townRes.statusCode).toBe(200);
    const town = townRes.json<GetCharacterMapResult>();
    expect(town).toMatchObject({ mapId: 'town', version: 3, dataEpoch: 1, view: { mapId: 'town', characterId: id } });
    expect(town.prepTicket).toMatch(/^pt_/);

    const transitionBody = {
      transitionId: 'tr_flow_home_town_1',
      sessionId,
      writerEpoch: 1,
      dataEpoch: 1,
      version: 3,
      fromMapId: 'home',
      toMapId: 'town',
      portalId: 'home_front_door',
      prepTicket: town.prepTicket,
    };
    const transitionRes = await send(ctx.app, 'POST', `${API}/characters/${id}/transition`, transitionBody, { cookie, headers: guard });
    expect(transitionRes.statusCode).toBe(200);
    const transitioned = transitionRes.json<TransitionResult>();
    expect(transitioned).toMatchObject({
      transitionId: 'tr_flow_home_town_1',
      replayed: false,
      applied: true,
      version: 4,
      dataEpoch: 1,
      mapId: 'town',
      fromMapId: 'home',
      view: { mapId: 'town', characterId: id },
    });
    expect(transitioned.delta.version).toBe(4);
    expect(transitioned.delta.domains.map((d) => d.domainKey).sort()).toEqual(['core', 'town']);

    // 切图重放：同一编号同一内容返回原结果；到访计数不重复累计
    const transitionReplay = await send(ctx.app, 'POST', `${API}/characters/${id}/transition`, transitionBody, { cookie, headers: guard });
    expect(transitionReplay.statusCode).toBe(200);
    const replayedTransition = transitionReplay.json<TransitionResult>();
    expect(replayedTransition).toMatchObject({ transitionId: 'tr_flow_home_town_1', replayed: true, applied: true, version: 4, mapId: 'town' });
    const townAgain = await send(ctx.app, 'GET', `${API}/characters/${id}/maps/town`, undefined, { cookie, headers: guard });
    const townView = townAgain.json<GetCharacterMapResult>().view;
    expect((townView.progress.visited as { town?: number } | undefined)?.town).toBe(1);

    // 回执查询与撤销：已执行操作不可撤销，未知 ID 原子登记撤销并阻止迟到请求
    const queryRes = await send(
      ctx.app,
      'POST',
      `${API}/characters/${id}/receipts/query`,
      { ids: ['op_chair_place_1', 'op_chair_move_2', 'tr_flow_home_town_1', 'op_missing_1'] },
      { cookie, headers: guard },
    );
    expect(queryRes.statusCode).toBe(200);
    const queried = queryRes.json<PlayReceiptQueryResult>();
    expect(queried).toMatchObject({ version: 4, dataEpoch: 1 });
    expect(queried.receipts).toEqual([
      expect.objectContaining({ id: 'op_chair_place_1', kind: 'action', status: 'applied', version: 2 }),
      expect.objectContaining({ id: 'op_chair_move_2', kind: 'action', status: 'applied', version: 3 }),
      expect.objectContaining({ id: 'tr_flow_home_town_1', kind: 'transition', status: 'applied', version: 4, dataEpoch: 1 }),
      expect.objectContaining({ id: 'op_missing_1', status: 'not_found' }),
    ]);

    const cancelAppliedRes = await send(
      ctx.app,
      'POST',
      `${API}/characters/${id}/receipts/cancel`,
      { id: 'op_chair_move_2', sessionId, writerEpoch: 1 },
      { cookie, headers: guard },
    );
    expect(cancelAppliedRes.statusCode).toBe(200);
    const cancelApplied = cancelAppliedRes.json<PlayReceiptCancelResult>();
    expect(cancelApplied).toMatchObject({
      id: 'op_chair_move_2',
      cancelled: false,
      alreadyExecuted: true,
      receipt: { id: 'op_chair_move_2', kind: 'action', status: 'applied', version: 3 },
    });

    const cancelLateRes = await send(
      ctx.app,
      'POST',
      `${API}/characters/${id}/receipts/cancel`,
      { id: 'op_cancel_later_1', sessionId, writerEpoch: 1, reason: 'lost response' },
      { cookie, headers: guard },
    );
    expect(cancelLateRes.statusCode).toBe(200);
    expect(cancelLateRes.json<PlayReceiptCancelResult>()).toMatchObject({
      id: 'op_cancel_later_1',
      cancelled: true,
      alreadyExecuted: false,
      receipt: { id: 'op_cancel_later_1', status: 'cancelled' },
    });

    const cancelledSubmit = await send(
      ctx.app,
      'POST',
      `${API}/characters/${id}/actions`,
      {
        sessionId,
        writerEpoch: 1,
        dataEpoch: 1,
        version: 4,
        batchId: 'batch_flow_cancelled',
        actions: [{ opId: 'op_cancel_later_1', sequence: 1, mapId: 'town', dependsOn: [], action: { type: 'finishTutorial' } }],
      },
      { cookie, headers: guard },
    );
    expect(cancelledSubmit.statusCode).toBe(200);
    const lateResult = cancelledSubmit.json<SubmitActionsResult>();
    expect(lateResult.version).toBe(4);
    expect(lateResult.results).toEqual([{ opId: 'op_cancel_later_1', status: 'rejected', reason: 'cancelled' }]);

    // 关闭当前写入会话：只释放本人这一代；重复关闭与旧会话写入都被拒绝
    const closeRes = await send(ctx.app, 'POST', `${API}/characters/${id}/close`, { sessionId, writerEpoch: 1 }, { cookie, headers: guard });
    expect(closeRes.statusCode).toBe(200);
    expect(closeRes.json<CloseCharacterResult>()).toEqual({ closed: true, sessionId });
    const closeAgain = await send(ctx.app, 'POST', `${API}/characters/${id}/close`, { sessionId, writerEpoch: 1 }, { cookie, headers: guard });
    expect(closeAgain.statusCode).toBe(200);
    expect(closeAgain.json<CloseCharacterResult>()).toEqual({ closed: false, sessionId });

    const afterClose = await send(
      ctx.app,
      'POST',
      `${API}/characters/${id}/actions`,
      {
        sessionId,
        writerEpoch: 1,
        dataEpoch: 1,
        version: 4,
        batchId: 'batch_flow_closed',
        actions: [{ opId: 'op_after_close_1', sequence: 1, mapId: 'town', dependsOn: [], action: { type: 'finishTutorial' } }],
      },
      { cookie, headers: guard },
    );
    expect(afterClose.statusCode).toBe(409);
    expect(errorOf(afterClose.body).code).toBe('WRITER_EPOCH_STALE');
  });

  it('建角、重试与列表摘要只投影真实宠物的种类和可选颜色', async () => {
    ctx = await createTestApp(WIDE);
    const cookie = await register(ctx.app, 'play_pet_summary');
    const catId = 'char_pet_cat_1';
    const rabbitId = 'char_pet_rabbit_1';
    const catBody = {
      ...createBody(catId, '小莓'),
      pet: { kind: 'cat' as const, name: '布丁', color: 'pink' },
    };

    const createdRes = await send(ctx.app, 'POST', `${API}/characters`, catBody, { cookie });
    expect(createdRes.statusCode).toBe(200);
    const created = createdRes.json<CreateCharacterResult>();
    expect(created.summary.pet).toEqual({ kind: 'cat', color: 'pink' });
    expect(Object.keys(created.summary.pet).sort()).toEqual(['color', 'kind']);

    const retryRes = await send(ctx.app, 'POST', `${API}/characters`, catBody, { cookie });
    expect(retryRes.statusCode).toBe(200);
    const retried = retryRes.json<CreateCharacterResult>();
    expect(retried).toMatchObject({ characterId: catId, created: false, version: 1 });
    expect(retried.summary.pet).toEqual({ kind: 'cat', color: 'pink' });
    expect(retried.summary.pet).not.toHaveProperty('name');
    expect(retried.summary.pet).not.toHaveProperty('accessory');
    expect(retried.summary.pet).not.toHaveProperty('mood');

    const rabbitBody = {
      ...createBody(rabbitId, '小桃'),
      pet: { kind: 'rabbit' as const, name: '团子' },
    };
    const rabbitRes = await send(ctx.app, 'POST', `${API}/characters`, rabbitBody, { cookie });
    expect(rabbitRes.statusCode).toBe(200);
    const rabbit = rabbitRes.json<CreateCharacterResult>();
    expect(rabbit.summary.pet).toEqual({ kind: 'rabbit' });
    expect(Object.keys(rabbit.summary.pet)).toEqual(['kind']);
    expect(rabbit.summary.pet).not.toHaveProperty('color');
    expect(rabbit.summary.pet).not.toHaveProperty('name');

    const listRes = await send(ctx.app, 'GET', `${API}/characters`, undefined, { cookie });
    expect(listRes.statusCode).toBe(200);
    const listed = listRes.json<ListCharactersResult>();
    expect(listed.characters).toHaveLength(2);
    const listedCat = listed.characters.find((c) => c.characterId === catId);
    const listedRabbit = listed.characters.find((c) => c.characterId === rabbitId);
    expect(listedCat?.pet).toEqual({ kind: 'cat', color: 'pink' });
    expect(Object.keys(listedCat?.pet ?? {}).sort()).toEqual(['color', 'kind']);
    expect(listedCat?.pet).not.toHaveProperty('name');
    expect(listedCat?.pet).not.toHaveProperty('accessory');
    expect(listedCat?.pet).not.toHaveProperty('mood');
    expect(listedRabbit?.pet).toEqual({ kind: 'rabbit' });
    expect(Object.keys(listedRabbit?.pet ?? {})).toEqual(['kind']);
    expect(listedRabbit?.pet).not.toHaveProperty('color');
  });
});

describe('69 号游玩接口：写入权、接管与身份隔离', () => {
  it('第二个标签页需明确接管；旧会话冻结，迟到关闭不释放新写入权', async () => {
    ctx = await createTestApp(WIDE);
    const cookie = await register(ctx.app, 'play_takeover_one');
    const id = 'char_takeover_1';
    await send(ctx.app, 'POST', `${API}/characters`, createBody(id), { cookie });

    const s1 = 'sess_takeover_first';
    const s2 = 'sess_takeover_second';
    const s3 = 'sess_takeover_third';
    const first = await open(ctx.app, cookie, id, s1);
    expect(first.statusCode).toBe(200);
    expect(first.json<OpenCharacterResult>().writerEpoch).toBe(1);

    const needTakeover = await open(ctx.app, cookie, id, s2);
    expect(needTakeover.statusCode).toBe(409);
    expect(errorOf(needTakeover.body).code).toBe('TAKEOVER_REQUIRED');

    const taken = await open(ctx.app, cookie, id, s2, true);
    expect(taken.statusCode).toBe(200);
    const takenBody = taken.json<OpenCharacterResult>();
    expect(takenBody).toMatchObject({ sessionId: s2, writerEpoch: 2, dataEpoch: 1, version: 1 });

    const staleAction = await send(
      ctx.app,
      'POST',
      `${API}/characters/${id}/actions`,
      {
        sessionId: s1,
        writerEpoch: 1,
        dataEpoch: 1,
        version: 1,
        batchId: 'batch_takeover_stale',
        actions: [{ opId: 'op_takeover_stale_1', sequence: 1, mapId: 'home', dependsOn: [], action: { type: 'finishTutorial' } }],
      },
      { cookie, headers: playHeaders(s1, 1, 1) },
    );
    expect(staleAction.statusCode).toBe(409);
    expect(errorOf(staleAction.body).code).toBe('WRITER_EPOCH_STALE');

    const staleClose = await send(ctx.app, 'POST', `${API}/characters/${id}/close`, { sessionId: s1, writerEpoch: 1 }, { cookie, headers: playHeaders(s1, 1, 1) });
    expect(staleClose.statusCode).toBe(200);
    expect(staleClose.json<CloseCharacterResult>()).toEqual({ closed: false, sessionId: s1 });

    const currentAction = await send(
      ctx.app,
      'POST',
      `${API}/characters/${id}/actions`,
      {
        sessionId: s2,
        writerEpoch: 2,
        dataEpoch: 1,
        version: 1,
        batchId: 'batch_takeover_current',
        actions: [{ opId: 'op_takeover_current_1', sequence: 1, mapId: 'home', dependsOn: [], action: { type: 'finishTutorial' } }],
      },
      { cookie, headers: playHeaders(s2, 2, 1) },
    );
    expect(currentAction.statusCode).toBe(200);
    expect(currentAction.json<SubmitActionsResult>()).toMatchObject({ version: 2, results: [{ opId: 'op_takeover_current_1', status: 'applied', version: 2 }] });

    const closeCurrent = await send(ctx.app, 'POST', `${API}/characters/${id}/close`, { sessionId: s2, writerEpoch: 2 }, { cookie, headers: playHeaders(s2, 2, 1) });
    expect(closeCurrent.statusCode).toBe(200);
    expect(closeCurrent.json<CloseCharacterResult>()).toEqual({ closed: true, sessionId: s2 });

    const third = await open(ctx.app, cookie, id, s3);
    expect(third.statusCode).toBe(200);
    expect(third.json<OpenCharacterResult>()).toMatchObject({ sessionId: s3, writerEpoch: 3, version: 2, mapId: 'home' });
  });

  it('活跃时间窗与同设备/跨设备区分：同设备活跃标签页标记 sameDevice=true；跨设备带真实设备名；超过活跃时间窗免弹接管自动回收；changes 心跳续期活跃时间', async () => {
    let now = Date.UTC(2026, 11, 26, 6, 0, 0);
    ctx = await createTestApp(WIDE, { nowMs: () => now });
    const regA = await send(ctx.app, 'POST', `${API}/auth/register`, { username: 'play_active_user', password: PASSWORD }, {
      headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0 Safari/537.36' },
    });
    const cookieA = sessionCookieOf(regA.headers['set-cookie']);
    const loginB = await send(ctx.app, 'POST', `${API}/auth/login`, { username: 'play_active_user', password: PASSWORD }, {
      headers: { 'user-agent': 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) Version/18.0 Mobile/15E148 Safari/604.1' },
    });
    const cookieB = sessionCookieOf(loginB.headers['set-cookie']);
    const id = 'char_active_1';
    await send(ctx.app, 'POST', `${API}/characters`, createBody(id), { cookie: cookieA });

    const s1 = 'sess_active_0001';
    const s2 = 'sess_active_0002';
    const s3 = 'sess_active_0003';
    expect((await open(ctx.app, cookieA, id, s1)).statusCode).toBe(200);

    // 同一设备打开第二个标签页（活跃窗内）：返回 sameDevice=true 与中文说明，不误报为另一台设备
    const sameDev = await open(ctx.app, cookieA, id, s2);
    expect(sameDev.statusCode).toBe(409);
    expect(errorOf(sameDev.body)).toMatchObject({
      code: 'TAKEOVER_REQUIRED',
      details: {
        sameDevice: true,
        otherDeviceLabel: '当前设备的另一个标签页',
        otherDeviceLastSeenAt: new Date(now).toISOString(),
      },
    });

    // 推进到接近超时，设备 A 发一次 changes 心跳续期；再推进半个窗口后设备 B 仍须看到跨设备占用（带真实 deviceLabel）
    now += DEVICE_ACTIVE_WINDOW_MS - 10_000;
    const heartbeat = await send(ctx.app, 'GET', `${API}/characters/${id}/changes?knownVersion=1`, undefined, {
      cookie: cookieA,
      headers: playHeaders(s1, 1, 1),
    });
    expect(heartbeat.statusCode).toBe(200);
    now += Math.floor(DEVICE_ACTIVE_WINDOW_MS / 2);
    const otherDev = await open(ctx.app, cookieB, id, s2);
    expect(otherDev.statusCode).toBe(409);
    expect(errorOf(otherDev.body)).toMatchObject({
      code: 'TAKEOVER_REQUIRED',
      details: {
        sameDevice: false,
        otherDeviceLabel: 'Windows · Chrome',
      },
    });

    // 超过活跃时间窗未活动：设备 B 或新标签页直接进入，不再弹接管；旧会话 s1 仍无法覆盖写
    now += DEVICE_ACTIVE_WINDOW_MS + 1;
    const autoReclaimed = await open(ctx.app, cookieB, id, s3);
    expect(autoReclaimed.statusCode).toBe(200);
    expect(autoReclaimed.json<OpenCharacterResult>()).toMatchObject({ sessionId: s3, writerEpoch: 2 });

    const staleWrite = await send(
      ctx.app,
      'POST',
      `${API}/characters/${id}/actions`,
      {
        sessionId: s1,
        writerEpoch: 1,
        dataEpoch: 1,
        version: 1,
        batchId: 'batch_after_reclaim',
        actions: [{ opId: 'op_after_reclaim_1', sequence: 1, mapId: 'home', dependsOn: [], action: { type: 'finishTutorial' } }],
      },
      { cookie: cookieA, headers: playHeaders(s1, 1, 1) },
    );
    expect(staleWrite.statusCode).toBe(409);
    expect(errorOf(staleWrite.body).code).toBe('WRITER_EPOCH_STALE');
  });

  it('只信任已有登录会话：跨账号看不到角色，缺少 CSRF 被拒绝', async () => {
    ctx = await createTestApp(WIDE);
    const alice = await register(ctx.app, 'play_owner_alice');
    const bob = await register(ctx.app, 'play_other_bob');
    const id = 'char_isolation_1';
    const sessionId = 'sess_isolation_a';
    await send(ctx.app, 'POST', `${API}/characters`, createBody(id), { cookie: alice });
    const opened = await open(ctx.app, alice, id, sessionId);
    expect(opened.statusCode).toBe(200);

    const bobOpen = await open(ctx.app, bob, id, 'sess_isolation_b');
    expect(bobOpen.statusCode).toBe(404);
    expect(errorOf(bobOpen.body).code).toBe('NOT_FOUND');
    const bobDelete = await send(ctx.app, 'DELETE', `${API}/characters/${id}`, { requestId: 'delete_bob_0001', expectedVersion: 1 }, { cookie: bob });
    expect(bobDelete.statusCode).toBe(404);

    const noCsrf = await ctx.app.inject({
      method: 'POST',
      url: `${API}/characters/${id}/actions`,
      headers: { cookie: alice, 'content-type': 'application/json', ...playHeaders(sessionId, 1, 1) },
      payload: JSON.stringify({
        sessionId,
        writerEpoch: 1,
        dataEpoch: 1,
        version: 1,
        batchId: 'batch_no_csrf',
        actions: [{ opId: 'op_no_csrf_1', sequence: 1, mapId: 'home', dependsOn: [], action: { type: 'finishTutorial' } }],
      }),
    });
    expect(noCsrf.statusCode).toBe(403);
    expect(errorOf(noCsrf.body).code).toBe('CSRF_FAILED');

    const wrongWriter = await send(
      ctx.app,
      'POST',
      `${API}/characters/${id}/actions`,
      {
        sessionId,
        writerEpoch: 9,
        dataEpoch: 1,
        version: 1,
        batchId: 'batch_wrong_writer',
        actions: [{ opId: 'op_wrong_writer_1', sequence: 1, mapId: 'home', dependsOn: [], action: { type: 'finishTutorial' } }],
      },
      { cookie: alice, headers: playHeaders(sessionId, 1, 1) },
    );
    expect(wrongWriter.statusCode).toBe(409);
    expect(errorOf(wrongWriter.body).code).toBe('WRITER_EPOCH_STALE');

    const wrongEpoch = await send(
      ctx.app,
      'POST',
      `${API}/characters/${id}/actions`,
      {
        sessionId,
        writerEpoch: 1,
        dataEpoch: 9,
        version: 1,
        batchId: 'batch_wrong_epoch',
        actions: [{ opId: 'op_wrong_epoch_1', sequence: 1, mapId: 'home', dependsOn: [], action: { type: 'finishTutorial' } }],
      },
      { cookie: alice, headers: playHeaders(sessionId, 1, 1) },
    );
    expect(wrongEpoch.statusCode).toBe(409);
    expect(errorOf(wrongEpoch.body).code).toBe('DATA_EPOCH_STALE');

    const wrongVersion = await send(
      ctx.app,
      'POST',
      `${API}/characters/${id}/actions`,
      {
        sessionId,
        writerEpoch: 1,
        dataEpoch: 1,
        version: 9,
        batchId: 'batch_wrong_version',
        actions: [{ opId: 'op_wrong_version_1', sequence: 1, mapId: 'home', dependsOn: [], action: { type: 'finishTutorial' } }],
      },
      { cookie: alice, headers: playHeaders(sessionId, 1, 1) },
    );
    expect(wrongVersion.statusCode).toBe(409);
    expect(errorOf(wrongVersion.body).code).toBe('VERSION_CONFLICT');

    // 任何整档/任意补丁字段都不会被接受，且逐项拒绝不推进版本
    const rejectRes = await send(
      ctx.app,
      'POST',
      `${API}/characters/${id}/actions`,
      {
        sessionId,
        writerEpoch: 1,
        dataEpoch: 1,
        version: 1,
        batchId: 'batch_reject_shapes',
        actions: [
          { opId: 'op_unknown_action_1', sequence: 1, mapId: 'home', dependsOn: [], action: { type: 'saveAll', bundle: { profiles: [] } } },
          placeChair('op_extra_field_1', 6, { bundle: { save_json: 'x' } }),
        ],
      },
      { cookie: alice, headers: playHeaders(sessionId, 1, 1) },
    );
    expect(rejectRes.statusCode).toBe(200);
    const rejected = rejectRes.json<SubmitActionsResult>();
    expect(rejected.version).toBe(1);
    expect(rejected.results).toEqual([
      { opId: 'op_unknown_action_1', status: 'rejected', reason: 'unsupported_action' },
      { opId: 'op_extra_field_1', status: 'rejected', reason: 'invalid_action' },
    ]);

    // 依赖失败只影响依赖项；本批失败不留部分修改
    const dependencyRes = await send(
      ctx.app,
      'POST',
      `${API}/characters/${id}/actions`,
      {
        sessionId,
        writerEpoch: 1,
        dataEpoch: 1,
        version: 1,
        batchId: 'batch_dependency_fail',
        actions: [
          placeChair('op_bad_place_1', 999),
          { opId: 'op_dependent_1', sequence: 2, mapId: 'home', dependsOn: ['op_bad_place_1'], action: { type: 'finishTutorial' } },
        ],
      },
      { cookie: alice, headers: playHeaders(sessionId, 1, 1) },
    );
    expect(dependencyRes.statusCode).toBe(200);
    const dependencyBody = dependencyRes.json<SubmitActionsResult>();
    expect(dependencyBody.version).toBe(1);
    expect(dependencyBody.results).toEqual([
      { opId: 'op_bad_place_1', status: 'rejected', reason: 'invalid_action' },
      { opId: 'op_dependent_1', status: 'rejected', reason: 'dependency_failed' },
    ]);

    // 正常批次仍能提交；错误地图上的动作被逐项拒绝
    const okRes = await send(
      ctx.app,
      'POST',
      `${API}/characters/${id}/actions`,
      {
        sessionId,
        writerEpoch: 1,
        dataEpoch: 1,
        version: 1,
        batchId: 'batch_isolation_ok',
        actions: [placeChair('op_isolation_ok_1', 6)],
      },
      { cookie: alice, headers: playHeaders(sessionId, 1, 1) },
    );
    expect(okRes.statusCode).toBe(200);
    expect(okRes.json<SubmitActionsResult>()).toMatchObject({ version: 2, results: [{ opId: 'op_isolation_ok_1', status: 'applied', version: 2 }] });

    const wrongMap = await send(
      ctx.app,
      'POST',
      `${API}/characters/${id}/actions`,
      {
        sessionId,
        writerEpoch: 1,
        dataEpoch: 1,
        version: 2,
        batchId: 'batch_wrong_map',
        actions: [{ opId: 'op_wrong_map_1', sequence: 1, mapId: 'town', dependsOn: [], action: { type: 'finishTutorial' } }],
      },
      { cookie: alice, headers: playHeaders(sessionId, 1, 1) },
    );
    expect(wrongMap.statusCode).toBe(200);
    expect(wrongMap.json<SubmitActionsResult>()).toMatchObject({
      version: 2,
      results: [{ opId: 'op_wrong_map_1', status: 'rejected', reason: 'wrong_map' }],
    });

    const unknownMap = await send(ctx.app, 'GET', `${API}/characters/${id}/maps/nowhere`, undefined, { cookie: alice, headers: playHeaders(sessionId, 1, 1) });
    expect(unknownMap.statusCode).toBe(404);
    expect(errorOf(unknownMap.body).code).toBe('MAP_NOT_FOUND');
  });
});

describe('69 号游玩接口：分页相册、照片、切图校验与删除', () => {
  it('相册只返回索引分页；照片按哈希单独读取；拒绝非法游标和限制', async () => {
    ctx = await createTestApp(WIDE);
    const cookie = await register(ctx.app, 'play_album_one');
    const id = 'char_album_1';
    const sessionId = 'sess_album_page_a';
    await send(ctx.app, 'POST', `${API}/characters`, createBody(id), { cookie });
    await open(ctx.app, cookie, id, sessionId);
    const guard = playHeaders(sessionId, 1, 1);

    const albumRes = await send(ctx.app, 'GET', `${API}/characters/${id}/album?limit=20`, undefined, { cookie, headers: guard });
    expect(albumRes.statusCode).toBe(200);
    expect(albumRes.json<GetCharacterAlbumResult>()).toEqual({ characterId: id, items: [], total: 0, nextCursor: null, version: 1 });

    const albumMap = await send(ctx.app, 'GET', `${API}/characters/${id}/maps/album?limit=50`, undefined, { cookie, headers: guard });
    expect(albumMap.statusCode).toBe(200);
    const albumMapBody = albumMap.json<GetCharacterMapResult>();
    expect(albumMapBody).toMatchObject({ mapId: 'album', version: 1, deleted: false, view: { mapId: 'album', album: { items: [], total: 0, nextCursor: null } } });
    expect(albumMapBody.prepTicket).toMatch(/^pt_/);

    const badLimit = await send(ctx.app, 'GET', `${API}/characters/${id}/album?limit=51`, undefined, { cookie, headers: guard });
    expect(badLimit.statusCode).toBe(400);
    expect(errorOf(badLimit.body).code).toBe('VALIDATION_FAILED');
    const badCursor = await send(ctx.app, 'GET', `${API}/characters/${id}/album?cursor=not-a-cursor`, undefined, { cookie, headers: guard });
    expect(badCursor.statusCode).toBe(400);
    const badMapCursor = await send(ctx.app, 'GET', `${API}/characters/${id}/maps/album?cursor=not-a-cursor`, undefined, { cookie, headers: guard });
    expect(badMapCursor.statusCode).toBe(400);

    const hash = sha256Hex(PNG_1X1);
    const upload = (targetHash: string) => ctx!.app.inject({
      method: 'PUT',
      url: `${API}/characters/${id}/photos/${targetHash}`,
      headers: { [CSRF_HEADER]: CSRF_VALUE, 'content-type': 'image/png', cookie, ...guard },
      payload: PNG_1X1,
    });
    const firstUpload = await upload(hash);
    expect(firstUpload.statusCode).toBe(201);
    expect(firstUpload.json()).toEqual({ sha256: hash, bytes: PNG_1X1.length });
    const secondUpload = await upload(hash);
    expect(secondUpload.statusCode).toBe(200);

    const getPhoto = await ctx.app.inject({
      method: 'GET',
      url: `${API}/characters/${id}/photos/${hash}`,
      headers: { cookie, ...guard },
    });
    expect(getPhoto.statusCode).toBe(200);
    expect(getPhoto.headers['content-type']).toContain('image/png');
    expect(Buffer.from(getPhoto.rawPayload).equals(PNG_1X1)).toBe(true);

    const mismatch = await upload('a'.repeat(64));
    expect(mismatch.statusCode).toBe(400);
    expect(errorOf(mismatch.body).code).toBe('INVALID_PHOTO');
    const missing = await ctx.app.inject({
      method: 'GET',
      url: `${API}/characters/${id}/photos/${'b'.repeat(64)}`,
      headers: { cookie, ...guard },
    });
    expect(missing.statusCode).toBe(404);
    // 单独上传不等于已入册。坏引用必须回滚，不能使同批有效动作失败。
    const photo = {
      photoId: 'p_home_one', sceneId: 'home', createdAt: 1, background: 'castle',
      expression: 'smile', pose: 'stand', subjectName: '小莓', stickers: [],
      look: { appearance: { skin: 'peach', eyes: 'violet' }, outfit: {} },
      svg: '<svg><rect width="1" height="1"/></svg>', pngRef: firstUpload.json(),
    };
    const applyBatch = async (version: number, actions: Record<string, unknown>[]) => {
      const batchId = 'batch_album_' + version;
      const result = await send(ctx!.app, 'POST', API + '/characters/' + id + '/actions', {
        sessionId, writerEpoch: 1, dataEpoch: 1, version, batchId,
        actions: actions.map((action, i) => ({
          opId: 'op_album_' + version + '_' + i, sequence: version === 1 ? i + 1 : 4 + i,
          mapId: 'home', dependsOn: [], action,
        })),
      }, { cookie, headers: guard });
      expect(result.statusCode).toBe(200);
      return result.json<SubmitActionsResult>();
    };
    const albumIndex = async () => (await send(ctx!.app, 'GET', API + '/characters/' + id + '/album?limit=20',
      undefined, { cookie, headers: guard })).json<GetCharacterAlbumResult>();
    const saved = await applyBatch(1, [
      { type: 'savePhoto', photo: { ...photo, pngRef: { sha256: hash, bytes: PNG_1X1.length + 1 } } },
      { type: 'savePhoto', photo },
      { type: 'savePhoto', photo },
    ]);
    expect(saved.results.map(r => r.status)).toEqual(['rejected', 'applied', 'rejected']);
    expect(saved.version).toBe(2);
    expect((await albumIndex()).items).toMatchObject([{ photoId: photo.photoId, pngRef: photo.pngRef }]);
    expect((await applyBatch(2, [{ type: 'deletePhoto', photoId: photo.photoId }])).version).toBe(3);
    expect((await albumIndex()).items).toHaveLength(0);

  });

  it('拍照入册后持久域只存索引（无 svg），后续跨批开关床头灯、捡球、再拍照不被整档校验误拒', async () => {
    ctx = await createTestApp(WIDE);
    const cookie = await register(ctx.app, 'play_album_keep_svg');
    const id = 'char_album_keep_svg';
    const sessionId = 'sess_album_keep_svg';
    await send(ctx.app, 'POST', `${API}/characters`, createBody(id), { cookie });
    const opened = (await open(ctx.app, cookie, id, sessionId)).json<OpenCharacterResult>();
    const guard = playHeaders(sessionId, opened.writerEpoch, opened.dataEpoch);

    const hash = sha256Hex(PNG_1X1);
    const upload = await ctx.app.inject({
      method: 'PUT',
      url: `${API}/characters/${id}/photos/${hash}`,
      headers: { [CSRF_HEADER]: CSRF_VALUE, 'content-type': 'image/png', cookie, ...guard },
      payload: PNG_1X1,
    });
    expect(upload.statusCode).toBe(201);
    const pngRef = upload.json() as { sha256: string; bytes: number };

    let version = opened.version;
    let seq = 0;
    const submitOne = async (action: Record<string, unknown>, suffix: string): Promise<SubmitActionsResult> => {
      const res = await send(ctx!.app, 'POST', `${API}/characters/${id}/actions`, {
        sessionId,
        writerEpoch: opened.writerEpoch,
        dataEpoch: opened.dataEpoch,
        version,
        batchId: `batch_album_keep_${suffix}`,
        actions: [{ opId: `op_album_keep_${suffix}`, sequence: ++seq, mapId: 'home', dependsOn: [], action }],
      }, { cookie, headers: guard });
      expect(res.statusCode).toBe(200);
      const body = res.json<SubmitActionsResult>();
      if (body.results[0]?.status === 'applied') version = body.version;
      return body;
    };

    const makePhoto = (photoId: string) => ({
      photoId, sceneId: 'boutique', createdAt: 1, background: 'castle',
      expression: 'smile', pose: 'wave', subjectName: 'OOTD · 今日穿搭', stickers: [],
      look: { appearance: { skin: 'peach', eyes: 'blue' }, outfit: {} },
      svg: '<svg><rect width="1" height="1"/></svg>', pngRef,
    });

    // 第一批：拍照成功，落盘后 album 域只存索引（无 svg）
    const firstPhoto = await submitOne({ type: 'savePhoto', photo: makePhoto('p_keep_1') }, 'photo1');
    expect(firstPhoto.results).toMatchObject([{ status: 'applied' }]);
    const albumPage = (await send(ctx.app, 'GET', `${API}/characters/${id}/album?limit=20`, undefined, { cookie, headers: guard }))
      .json<GetCharacterAlbumResult>();
    expect(albumPage.items).toHaveLength(1);
    expect(albumPage.items[0]).toMatchObject({ photoId: 'p_keep_1', pngRef });
    expect(albumPage.items[0]).not.toHaveProperty('svg');

    // 后续每个动作都是独立 HTTP 批次，服务端重新 loadBundle（相册索引无 svg），均须 applied
    const lampOn = await submitOne({ type: 'setZoneState', room: 'home', zone: 'bedroom', patch: { lightOn: true } }, 'lamp_on');
    expect(lampOn.results).toEqual([expect.objectContaining({ status: 'applied' })]);

    const pickBall = await submitOne({
      type: 'setSceneItems',
      room: 'home',
      items: [{ instanceId: 'bi_ball_1', defId: 'bouncy_ball', location: { kind: 'hand', actorId: 'player', slot: 'right' }, state: {} }],
    }, 'pick_ball');
    expect(pickBall.results).toEqual([expect.objectContaining({ status: 'applied' })]);

    // 已有相册索引项时，再拍第二张也必须成功（不能只删光照片才成功）
    const secondPhoto = await submitOne({ type: 'savePhoto', photo: makePhoto('p_keep_2') }, 'photo2');
    expect(secondPhoto.results).toEqual([expect.objectContaining({ status: 'applied' })]);

    // 持久化核对：床头灯保持亮着、球在右手、两张照片都在相册索引里
    const homeMap = (await send(ctx.app, 'GET', `${API}/characters/${id}/maps/home`, undefined, { cookie, headers: guard }))
      .json<GetCharacterMapResult>();
    expect(homeMap.version).toBe(version);
    const homeRoom = (homeMap.view.rooms ?? []).find((r) => r.roomId === `${id}:home`) as Record<string, any> | undefined;
    expect(homeRoom?.zoneStates?.bedroom?.lightOn).toBe(true);
    const ball = (homeRoom?.sceneItems ?? []).find((it: Record<string, any>) => it.instanceId === 'bi_ball_1') as Record<string, any> | undefined;
    expect(ball?.location).toEqual({ kind: 'hand', actorId: 'player', slot: 'right' });

    const finalAlbum = (await send(ctx.app, 'GET', `${API}/characters/${id}/album?limit=20`, undefined, { cookie, headers: guard }))
      .json<GetCharacterAlbumResult>();
    expect(finalAlbum.items.map((p) => p.photoId).sort()).toEqual(['p_keep_1', 'p_keep_2']);
  });

  it('心愿板只接受合法选择，不接受先填好的完成进度，重试不会重复轮换', async () => {
    ctx = await createTestApp(WIDE);
    const cookie = await register(ctx.app, 'play_wishes_one');
    const id = 'char_wishes_one';
    const sessionId = 'sess_wishes_one';
    await send(ctx.app, 'POST', API + '/characters', createBody(id), { cookie });
    const start = (await open(ctx.app, cookie, id, sessionId)).json<OpenCharacterResult>();
    const body = {
      sessionId, writerEpoch: start.writerEpoch, dataEpoch: start.dataEpoch, version: start.version,
      batchId: 'batch_wishes_one',
      actions: [
        { type: 'startQuest', templateId: 'story_new_home', doneSteps: 2 },
        { type: 'skipQuestStep', questId: 'not_my_quest' },
        { type: 'rotateWishes' },
      ].map((action, i) => ({ opId: 'op_wishes_' + i, sequence: i + 1, mapId: 'home', dependsOn: [], action })),
    };
    const options = { cookie, headers: playHeaders(sessionId, start.writerEpoch, start.dataEpoch) };
    const url = API + '/characters/' + id + '/actions';
    const result = await send(ctx.app, 'POST', url, body, options);
    expect(result.statusCode).toBe(200);
    expect(result.json<SubmitActionsResult>().results.map(r => r.status)).toEqual(['rejected', 'rejected', 'applied']);
    const replay = await send(ctx.app, 'POST', url, body, options);
    expect(replay.json<SubmitActionsResult>().version).toBe(start.version + 1);
    const list = await send(ctx.app, 'GET', API + '/characters', undefined, { cookie });
    expect(list.json<ListCharactersResult>().characters[0]).toMatchObject({ coins: 60, version: start.version + 1 });
  });

  it('切图校验门票、门户与撤销标记；删除按版本原子生效', async () => {
    ctx = await createTestApp(WIDE);
    const cookie = await register(ctx.app, 'play_transition_one');
    const id = 'char_transition_1';
    const sessionId = 'sess_transition_a';
    await send(ctx.app, 'POST', `${API}/characters`, createBody(id), { cookie });
    await open(ctx.app, cookie, id, sessionId);
    const guard = playHeaders(sessionId, 1, 1);

    const town = (await send(ctx.app, 'GET', `${API}/characters/${id}/maps/town`, undefined, { cookie, headers: guard })).json<GetCharacterMapResult>();
    const base = {
      sessionId,
      writerEpoch: 1,
      dataEpoch: 1,
      version: 1,
      fromMapId: 'home',
      toMapId: 'town',
      portalId: 'home_front_door',
      prepTicket: town.prepTicket,
    };

    const badPortal = await send(ctx.app, 'POST', `${API}/characters/${id}/transition`, { ...base, transitionId: 'tr_bad_portal_1', portalId: 'no_such_door' }, { cookie, headers: guard });
    expect(badPortal.statusCode).toBe(409);
    expect(errorOf(badPortal.body).code).toBe('TRANSITION_INVALID');

    const badTicket = await send(ctx.app, 'POST', `${API}/characters/${id}/transition`, { ...base, transitionId: 'tr_bad_ticket_1', prepTicket: 'pt_not_a_real_ticket' }, { cookie, headers: guard });
    expect(badTicket.statusCode).toBe(409);
    expect(errorOf(badTicket.body).code).toBe('TRANSITION_INVALID');

    const cancelRes = await send(
      ctx.app,
      'POST',
      `${API}/characters/${id}/receipts/cancel`,
      { id: 'tr_cancel_me_1', sessionId, writerEpoch: 1 },
      { cookie, headers: guard },
    );
    expect(cancelRes.statusCode).toBe(200);
    expect(cancelRes.json<PlayReceiptCancelResult>()).toMatchObject({ id: 'tr_cancel_me_1', cancelled: true, alreadyExecuted: false });

    const cancelled = await send(ctx.app, 'POST', `${API}/characters/${id}/transition`, { ...base, transitionId: 'tr_cancel_me_1' }, { cookie, headers: guard });
    expect(cancelled.statusCode).toBe(409);
    expect(errorOf(cancelled.body).code).toBe('TRANSITION_CANCELLED');

    const okTransition = await send(ctx.app, 'POST', `${API}/characters/${id}/transition`, { ...base, transitionId: 'tr_ok_1' }, { cookie, headers: guard });
    expect(okTransition.statusCode).toBe(200);
    expect(okTransition.json<TransitionResult>()).toMatchObject({ transitionId: 'tr_ok_1', applied: true, version: 2, mapId: 'town' });

    // 已使用的门票不能再用（即使来自目标图/非法门户都拒绝）
    const reusedTicket = await send(
      ctx.app,
      'POST',
      `${API}/characters/${id}/transition`,
      {
        transitionId: 'tr_reuse_ticket_1',
        sessionId,
        writerEpoch: 1,
        dataEpoch: 1,
        version: 2,
        fromMapId: 'town',
        toMapId: 'home',
        portalId: 'town_to_home',
        prepTicket: town.prepTicket,
      },
      { cookie, headers: guard },
    );
    expect(reusedTicket.statusCode).toBe(409);
    expect(errorOf(reusedTicket.body).code).toBe('TRANSITION_INVALID');

    const badDelete = await send(ctx.app, 'DELETE', `${API}/characters/${id}`, { requestId: 'delete_wrong_ver_1', expectedVersion: 1 }, { cookie, headers: guard });
    expect(badDelete.statusCode).toBe(409);
    expect(errorOf(badDelete.body).code).toBe('VERSION_CONFLICT');

    const deletion = await send(ctx.app, 'DELETE', `${API}/characters/${id}`, { requestId: 'delete_final_req_1', expectedVersion: 2 }, { cookie, headers: guard });
    expect(deletion.statusCode).toBe(200);
    expect(deletion.json<DeleteCharacterResult>()).toEqual({ deleted: true, version: 3, dataEpoch: 2 });

    const listAfter = await send(ctx.app, 'GET', `${API}/characters`, undefined, { cookie });
    expect(listAfter.json<ListCharactersResult>().characters).toEqual([]);
    const openAfter = await open(ctx.app, cookie, id, 'sess_after_delete');
    expect(openAfter.statusCode).toBe(404);
    const mapAfter = await send(ctx.app, 'GET', `${API}/characters/${id}/maps/home`, undefined, { cookie });
    expect(mapAfter.statusCode).toBe(404);
  });
});

describe('69 号游玩接口：changes 重连会话头校验与只读兼容（T11）', () => {
  it('错代/旧标签页/残缺头拒绝且不发票据；当前会话与无头只读查询正常；已删除角色返回墓碑', async () => {
    ctx = await createTestApp(WIDE);
    const cookie = await register(ctx.app, 'play_changes_guard');
    const id = 'char_changes_guard';
    const s1 = 'sess_changes_first';
    const s2 = 'sess_changes_second';
    await send(ctx.app, 'POST', `${API}/characters`, createBody(id), { cookie });
    const opened = await open(ctx.app, cookie, id, s1);
    expect(opened.statusCode).toBe(200);
    expect(opened.json<OpenCharacterResult>()).toMatchObject({ sessionId: s1, writerEpoch: 1, dataEpoch: 1, version: 1 });

    // 三头均不存在：已鉴权用户正常只读查询（含核对指令/只读页/测试读取与原有预备票行为）
    const readonlyRes = await send(ctx.app, 'GET', `${API}/characters/${id}/changes?knownVersion=0`, undefined, { cookie });
    expect(readonlyRes.statusCode).toBe(200);
    expect(readonlyRes.json<GetCharacterChangesResult>()).toMatchObject({
      characterId: id,
      version: 1,
      dataEpoch: 1,
      deleted: false,
    });
    const readonlyPrep = await send(
      ctx.app,
      'GET',
      `${API}/characters/${id}/changes?knownVersion=0&prepareMapId=town`,
      undefined,
      { cookie },
    );
    expect(readonlyPrep.statusCode).toBe(200);
    expect(readonlyPrep.json<GetCharacterChangesResult>().prepTicket).toMatch(/^pt_/);

    // 未登录即使携带会话头也拒绝
    const anonWithHeaders = await send(ctx.app, 'GET', `${API}/characters/${id}/changes`, undefined, {
      headers: playHeaders(s1, 1, 1),
    });
    expect(anonWithHeaders.statusCode).toBe(401);
    expect(errorOf(anonWithHeaders.body).code).toBe('AUTH_REQUIRED');

    // 当前会话三头匹配：正常返回变化与预备票
    const currentOk = await send(
      ctx.app,
      'GET',
      `${API}/characters/${id}/changes?knownVersion=0&prepareMapId=town`,
      undefined,
      { cookie, headers: playHeaders(s1, 1, 1) },
    );
    expect(currentOk.statusCode).toBe(200);
    const currentBody = currentOk.json<GetCharacterChangesResult>();
    expect(currentBody).toMatchObject({ characterId: id, version: 1, dataEpoch: 1, deleted: false });
    expect(currentBody.prepTicket).toMatch(/^pt_/);

    // 错 writerEpoch / 错 dataEpoch / 非当前会话：409 拒绝，不签发预备票
    const wrongWriter = await send(ctx.app, 'GET', `${API}/characters/${id}/changes?prepareMapId=town`, undefined, {
      cookie,
      headers: playHeaders(s1, 2, 1),
    });
    expect(wrongWriter.statusCode).toBe(409);
    expect(errorOf(wrongWriter.body).code).toBe('WRITER_EPOCH_STALE');
    expect(wrongWriter.json<Record<string, unknown>>()).not.toHaveProperty('prepTicket');

    const wrongData = await send(ctx.app, 'GET', `${API}/characters/${id}/changes?prepareMapId=town`, undefined, {
      cookie,
      headers: playHeaders(s1, 1, 2),
    });
    expect(wrongData.statusCode).toBe(409);
    expect(errorOf(wrongData.body).code).toBe('DATA_EPOCH_STALE');

    const otherSession = await send(ctx.app, 'GET', `${API}/characters/${id}/changes`, undefined, {
      cookie,
      headers: playHeaders('sess_other_tab_x', 1, 1),
    });
    expect(otherSession.statusCode).toBe(409);
    expect(errorOf(otherSession.body).code).toBe('WRITER_EPOCH_STALE');

    // 任一存在但三头不全或格式非法：400 严格拒绝
    const partialCases: Array<Record<string, string>> = [
      { 'x-play-session': s1 },
      { 'x-writer-epoch': '1' },
      { 'x-data-epoch': '1' },
      { 'x-play-session': s1, 'x-writer-epoch': '1' },
      { ...playHeaders(s1, 1, 1), 'x-writer-epoch': 'abc' },
      { ...playHeaders(s1, 1, 1), 'x-data-epoch': '0' },
      { ...playHeaders(s1, 1, 1), 'x-play-session': '' },
    ];
    for (const headers of partialCases) {
      const partial = await send(ctx.app, 'GET', `${API}/characters/${id}/changes`, undefined, { cookie, headers });
      expect(partial.statusCode, JSON.stringify(headers)).toBe(400);
      expect(errorOf(partial.body).code).toBe('VALIDATION_FAILED');
    }

    // 第二个标签页接管后：旧标签页与旧 writerEpoch 重连 changes 一律拒绝；新会话和无头只读正常
    const taken = await open(ctx.app, cookie, id, s2, true);
    expect(taken.statusCode).toBe(200);
    expect(taken.json<OpenCharacterResult>()).toMatchObject({ sessionId: s2, writerEpoch: 2, dataEpoch: 1, version: 1 });

    const oldTab = await send(ctx.app, 'GET', `${API}/characters/${id}/changes?knownVersion=0&prepareMapId=town`, undefined, {
      cookie,
      headers: playHeaders(s1, 1, 1),
    });
    expect(oldTab.statusCode).toBe(409);
    expect(errorOf(oldTab.body).code).toBe('WRITER_EPOCH_STALE');

    const staleEpochOfCurrent = await send(ctx.app, 'GET', `${API}/characters/${id}/changes`, undefined, {
      cookie,
      headers: playHeaders(s2, 1, 1),
    });
    expect(staleEpochOfCurrent.statusCode).toBe(409);
    expect(errorOf(staleEpochOfCurrent.body).code).toBe('WRITER_EPOCH_STALE');

    const newTabOk = await send(ctx.app, 'GET', `${API}/characters/${id}/changes?knownVersion=0`, undefined, {
      cookie,
      headers: playHeaders(s2, 2, 1),
    });
    expect(newTabOk.statusCode).toBe(200);
    expect(newTabOk.json<GetCharacterChangesResult>()).toMatchObject({ version: 1, dataEpoch: 1, deleted: false });

    const readonlyAfterTakeover = await send(ctx.app, 'GET', `${API}/characters/${id}/changes?knownVersion=1`, undefined, { cookie });
    expect(readonlyAfterTakeover.statusCode).toBe(200);
    expect(readonlyAfterTakeover.json<GetCharacterChangesResult>()).toMatchObject({ version: 1, deleted: false, changed: [] });

    // 已删除角色：即使携带旧会话/旧 dataEpoch 头也不按写入会话拒绝，返回 deleted 墓碑供客户端清理
    const deletion = await send(
      ctx.app,
      'DELETE',
      `${API}/characters/${id}`,
      { requestId: 'delete_changes_req1', expectedVersion: 1 },
      { cookie, headers: playHeaders(s2, 2, 1) },
    );
    expect(deletion.statusCode).toBe(200);
    expect(deletion.json<DeleteCharacterResult>()).toMatchObject({ deleted: true, dataEpoch: 2 });

    const changesAfterDelete = await send(ctx.app, 'GET', `${API}/characters/${id}/changes?knownVersion=0`, undefined, {
      cookie,
      headers: playHeaders(s1, 1, 1),
    });
    expect(changesAfterDelete.statusCode).toBe(200);
    expect(changesAfterDelete.json<GetCharacterChangesResult>()).toMatchObject({
      characterId: id,
      deleted: true,
      dataEpoch: 2,
      changed: [],
    });
  });
});
