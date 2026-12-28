/**
 * 69 号：现行 /api/v1/characters 存档接口的认证、校验、事务、边界、所有权与设备接管回归。
 *
 * 旧的整档读写/备份/回执/内嵌照片接口已经退役；这里保留对旧请求的拒绝断言，
 * 并把仍有效的业务断言迁到建角、open、按图投影、动作、回执、删除与照片接口。
 */
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { CSRF_HEADER, CSRF_VALUE } from '../../../shared/protocol.ts';
import { createEmptyKitchenState } from '../../../shared/save/save-schema.ts';
import type {
  CreateCharacterResult,
  GetCharacterAlbumResult,
  GetCharacterMapResult,
  ListCharactersResult,
  OpenCharacterResult,
  PlayReceiptQueryResult,
  SubmitActionsResult,
} from '../../../shared/save/playProtocol.ts';
import { createBody } from '../characterFixture.ts';
import { openDb } from '../../src/db.ts';
import { PNG_1X1, sha256Hex } from '../fixtures.ts';
import { createTestApp, errorOf, send, sessionCookieOf, type InjectResult, type TestApp } from '../helpers.ts';

const API = '/api/v1';
const WIDE = { registerPerHour: 1000, loginPerQuarterHour: 1000, loginFailuresPerQuarterHour: 1000, takeoverPerQuarterHour: 1000 };
const PASSWORD = 'correct horse battery';

let ctx: TestApp | null = null;
afterEach(async () => {
  await ctx?.cleanup();
  ctx = null;
});

let counter = 0;
const uid = (prefix: string): string => `${prefix}_${(counter++).toString(36).padStart(8, '0')}`;

async function account(app: TestApp['app'], username: string): Promise<string> {
  const res = await send(app, 'POST', `${API}/auth/register`, { username, password: PASSWORD });
  expect(res.statusCode, `注册 ${username}`).toBe(201);
  return sessionCookieOf(res.headers['set-cookie']);
}

async function createCharacter(
  app: TestApp['app'],
  cookie: string,
  id: string,
  body: unknown = createBody(id),
): Promise<CreateCharacterResult> {
  const res = await send(app, 'POST', `${API}/characters`, body, { cookie });
  expect(res.statusCode, `建角 ${id}: ${res.body}`).toBe(200);
  return res.json<CreateCharacterResult>();
}

async function openCharacter(
  app: TestApp['app'],
  cookie: string,
  id: string,
  sessionId: string,
  takeover?: boolean,
): Promise<OpenCharacterResult> {
  const body = takeover === undefined ? { sessionId } : { sessionId, takeover };
  const res = await send(app, 'POST', `${API}/characters/${id}/open`, body, { cookie });
  expect(res.statusCode, `open ${id}: ${res.body}`).toBe(200);
  return res.json<OpenCharacterResult>();
}

interface ActionEnvelopeLike {
  opId: string;
  sequence: number;
  mapId: string;
  dependsOn: string[];
  action: Record<string, unknown>;
}

const actionOf = (opId: string, action: Record<string, unknown>, mapId = 'home'): ActionEnvelopeLike => ({
  opId,
  sequence: 1,
  mapId,
  dependsOn: [],
  action,
});

function actionBatch(
  opened: OpenCharacterResult,
  version: number,
  batchId: string,
  actions: ActionEnvelopeLike[],
): Record<string, unknown> {
  return {
    sessionId: opened.sessionId,
    writerEpoch: opened.writerEpoch,
    dataEpoch: opened.dataEpoch,
    version,
    batchId,
    actions,
  };
}

async function submitActions(
  app: TestApp['app'],
  cookie: string,
  id: string,
  opened: OpenCharacterResult,
  version: number,
  actions: ActionEnvelopeLike[],
  batchId = uid('batch'),
): Promise<InjectResult> {
  return send(app, 'POST', `${API}/characters/${id}/actions`, actionBatch(opened, version, batchId, actions), { cookie });
}

async function homeView(app: TestApp['app'], cookie: string, id = 'c1'): Promise<GetCharacterMapResult> {
  const res = await send(app, 'GET', `${API}/characters/${id}/maps/home`, undefined, { cookie });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<GetCharacterMapResult>();
}

const photoOf = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  photoId: 'p_home_1',
  sceneId: 'home',
  createdAt: 1,
  background: 'castle',
  expression: 'smile',
  pose: 'stand',
  look: { appearance: { skin: 'peach', eyes: 'violet' }, outfit: {} },
  subjectName: '小莓',
  stickers: [],
  svg: '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>',
  ...extra,
});

async function uploadPhoto(
  app: TestApp['app'],
  cookie: string,
  id: string,
  data: Buffer = PNG_1X1,
  hash = sha256Hex(data),
): Promise<InjectResult> {
  return app.inject({
    method: 'PUT',
    url: `${API}/characters/${id}/photos/${hash}`,
    headers: { [CSRF_HEADER]: CSRF_VALUE, 'content-type': 'image/png', cookie },
    payload: data,
  }) as unknown as Promise<InjectResult>;
}

const placeChairAt = (opId: string, x: number): ActionEnvelopeLike =>
  actionOf(opId, {
    type: 'place',
    room: 'home',
    instanceId: 'welcome_cloud_chair',
    x,
    y: 2,
    rotation: 0,
    z: 0,
  });

describe('69 号角色接口：认证、旧协议退役与公开请求校验', () => {
  it('未登录与缺少 CSRF 被拒绝；旧整档读写接口已下线且不建角，/saves/:id/ 业务子路由仍在线', async () => {
    ctx = await createTestApp(WIDE);
    const app = ctx.app;
    const cookie = await account(app, 'alice');

    expect(errorOf((await send(app, 'GET', `${API}/characters`)).body).code).toBe('AUTH_REQUIRED');
    expect((await send(app, 'POST', `${API}/characters`, createBody('c1'))).statusCode).toBe(401);
    const noCsrf = await app.inject({
      method: 'POST',
      url: `${API}/characters`,
      headers: { cookie, 'content-type': 'application/json' },
      payload: JSON.stringify(createBody('c1')),
    });
    expect(noCsrf.statusCode).toBe(403);
    expect(errorOf(noCsrf.body).code).toBe('CSRF_FAILED');

    const oldRequests: Array<{ method: 'GET' | 'POST' | 'PUT' | 'DELETE'; url: string; payload?: unknown }> = [
      { method: 'GET', url: `${API}/saves` },
      { method: 'GET', url: `${API}/saves/c1` },
      {
        method: 'PUT',
        url: `${API}/saves/c1`,
        payload: { requestId: uid('req'), expectedServerRevision: null, bundle: { format: 'dreamtown-save', formatVersion: 2, profiles: [] } },
      },
      { method: 'DELETE', url: `${API}/saves/c1` },
      { method: 'GET', url: `${API}/saves/c1/backups` },
      { method: 'GET', url: `${API}/saves/c1/requests/${uid('req')}` },
      { method: 'POST', url: `${API}/saves/c1/restore`, payload: { backupId: 'b_none', requestId: uid('req'), expectedServerRevision: 0 } },
      { method: 'GET', url: `${API}/saves/c1/photos/${'a'.repeat(64)}` },
    ];
    for (const request of oldRequests) {
      const res = await send(app, request.method, request.url, request.payload, { cookie });
      expect(res.statusCode, `${request.method} ${request.url}`).toBe(404);
      expect(errorOf(res.body).code, `${request.method} ${request.url}`).toBe('NOT_FOUND');
    }
    expect((await send(app, 'GET', `${API}/characters`, undefined, { cookie })).json<ListCharactersResult>().characters).toEqual([]);

    // /saves/:characterId/ 下仍在线的业务子路由不受整档接口退役影响。
    await createCharacter(app, cookie, 'c1');
    const economy = await send(app, 'GET', `${API}/saves/c1/economy`, undefined, { cookie });
    expect(economy.statusCode, economy.body).toBe(200);
  });
});

describe('69 号角色接口：当前存档读取、校验、边界与持久化', () => {
  it('角色列表与按图投影不缓存，返回服务端生成的初始资产', async () => {
    ctx = await createTestApp(WIDE);
    const app = ctx.app;
    const cookie = await account(app, 'alice');
    await createCharacter(app, cookie, 'c1');

    const list = await send(app, 'GET', `${API}/characters`, undefined, { cookie });
    expect(list.statusCode, list.body).toBe(200);
    expect(list.headers['cache-control']).toBe('no-store');
    expect(list.json<ListCharactersResult>().characters).toEqual([
      expect.objectContaining({ characterId: 'c1', nickname: '小莓', coins: 60, version: 1, dataEpoch: 1, mapId: 'home' }),
    ]);

    const mapRes = await send(app, 'GET', `${API}/characters/c1/maps/home`, undefined, { cookie });
    expect(mapRes.statusCode, mapRes.body).toBe(200);
    expect(mapRes.headers['cache-control']).toBe('no-store');
    const home = mapRes.json<GetCharacterMapResult>();
    expect(home).toMatchObject({ characterId: 'c1', mapId: 'home', version: 1, dataEpoch: 1, deleted: false });
    expect((home.view.inventory as { coins: number }).coins).toBe(60);
    expect((home.view.rooms ?? [])[0]).toMatchObject({ roomId: 'c1:home' });
  });

  it('版本不一致（CAS）返回 409 VERSION_CONFLICT 且云端进度不变；被拒绝的动作不推进版本', async () => {
    ctx = await createTestApp(WIDE);
    const app = ctx.app;
    const cookie = await account(app, 'alice');
    await createCharacter(app, cookie, 'c1');
    const opened = await openCharacter(app, cookie, 'c1', 'sess_cas_0001');

    const first = await submitActions(app, cookie, 'c1', opened, 1, [actionOf('op_cas_first_1', { type: 'finishTutorial' })]);
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json<SubmitActionsResult>()).toMatchObject({
      version: 2,
      results: [{ opId: 'op_cas_first_1', status: 'applied', version: 2 }],
    });

    // 旧版本写入被拒绝，不改动云端数据。
    const stale = await submitActions(app, cookie, 'c1', opened, 1, [placeChairAt('op_cas_stale_1', 7)]);
    expect(stale.statusCode).toBe(409);
    expect(errorOf(stale.body)).toMatchObject({ code: 'VERSION_CONFLICT', details: { version: 2, dataEpoch: 1, mapId: 'home' } });
    let home = await homeView(app, cookie);
    expect(home.version).toBe(2);
    expect((home.view.profile as { tutorialDone: boolean }).tutorialDone).toBe(true);
    const chair = (home.view.rooms?.[0]?.furniture as Array<Record<string, unknown>> | undefined)?.find(
      (item) => item.instanceId === 'welcome_cloud_chair',
    );
    expect(chair).toMatchObject({ x: 6, y: 2 });

    // 同一版本下的非法动作逐项拒绝且不推进版本。
    const invalid = await submitActions(app, cookie, 'c1', opened, 2, [placeChairAt('op_cas_bad_1', 999)]);
    expect(invalid.statusCode, invalid.body).toBe(200);
    expect(invalid.json<SubmitActionsResult>()).toMatchObject({
      version: 2,
      results: [{ opId: 'op_cas_bad_1', status: 'rejected', reason: 'invalid_action' }],
    });
    home = await homeView(app, cookie);
    expect(home.version).toBe(2);
  });

  it('建角校验：多余字段、伪造余额/库存/厨房、危险键、非对象一律拒绝且不建角', async () => {
    ctx = await createTestApp(WIDE);
    const app = ctx.app;
    const cookie = await account(app, 'alice');

    const invalidBodies: Array<[string, unknown]> = [
      ['伪造余额', { ...createBody('c1'), coins: 999 }],
      ['伪造库存', { ...createBody('c1'), inventory: { coins: 999, ownedItems: ['socks_pink'], physical: {} } }],
      ['伪造厨房', { ...createBody('c1'), physical: { kitchenV1: { counts: { 'home:tomato_egg': 2 } } } }],
      ['嵌套未知字段', { ...createBody('c1'), appearance: { skin: 'peach', eyes: 'violet', sneaky: true } }],
      ['角色 id 非法', { ...createBody('c1'), characterId: 'bad id' }],
      ['旧整档请求体', { format: 'dreamtown-save', formatVersion: 2, profiles: [] }],
      ['不是对象', 'hello'],
    ];
    for (const [label, body] of invalidBodies) {
      const res = await send(app, 'POST', `${API}/characters`, body, { cookie });
      expect(res.statusCode, label).toBe(400);
      expect(errorOf(res.body).code, label).toBe('VALIDATION_FAILED');
    }
    const proto = await app.inject({
      method: 'POST',
      url: `${API}/characters`,
      headers: { [CSRF_HEADER]: CSRF_VALUE, cookie, 'content-type': 'application/json' },
      payload:
        '{"characterId":"c1","nickname":"小莓","appearance":{"skin":"peach","eyes":"violet"},"pet":{"kind":"cat","name":"布丁"},"__proto__":{"polluted":true}}',
    });
    expect(proto.statusCode).toBe(400);
    expect(errorOf(proto.body).code).toBe('VALIDATION_FAILED');
    expect((await send(app, 'GET', `${API}/characters`, undefined, { cookie })).json<ListCharactersResult>().characters).toEqual([]);

    const created = await createCharacter(app, cookie, 'c1');
    expect(created.summary).toMatchObject({ characterId: 'c1', coins: 60, version: 1 });
    const opened = await openCharacter(app, cookie, 'c1', 'sess_init_0001');
    const inventory = opened.view.inventory as {
      coins: number;
      ownedItems: string[];
      physical: { kitchenV1: unknown; stacks: unknown[] };
    };
    expect(inventory.coins).toBe(60);
    expect(inventory.ownedItems).not.toContain('socks_pink');
    expect(inventory.physical.kitchenV1).toEqual(createEmptyKitchenState());
    expect(inventory.physical.stacks).toEqual([]);
  });

  it('袜子 / 手套槽位：合法 NPC 穿搭原样读回；非字符串与未拥有付费服饰被逐项拒绝', async () => {
    ctx = await createTestApp(WIDE);
    const app = ctx.app;
    const cookie = await account(app, 'alice');
    await createCharacter(app, cookie, 'c1');
    const opened = await openCharacter(app, cookie, 'c1', 'sess_socks_0001');
    const starterOutfit = opened.view.profile.outfit as Record<string, string>;

    const applied = await submitActions(app, cookie, 'c1', opened, 1, [
      actionOf('op_socks_ok_1', {
        type: 'setOutfit',
        subject: 'claire',
        outfit: { ...starterOutfit, socks: 'socks_pink', gloves: 'gloves_white' },
      }),
    ]);
    expect(applied.statusCode, applied.body).toBe(200);
    expect(applied.json<SubmitActionsResult>()).toMatchObject({
      version: 2,
      results: [{ opId: 'op_socks_ok_1', status: 'applied', version: 2 }],
    });
    let home = await homeView(app, cookie);
    expect((home.view.npcs as { outfits: Record<string, Record<string, string>> }).outfits.claire).toMatchObject({
      socks: 'socks_pink',
      gloves: 'gloves_white',
    });

    const rejected = await submitActions(app, cookie, 'c1', opened, 2, [
      actionOf('op_socks_bad_1', { type: 'setOutfit', subject: 'claire', outfit: { socks: 5 } }),
      actionOf('op_socks_bad_2', { type: 'setOutfit', subject: 'self', outfit: { socks: 'socks_pink' } }),
    ]);
    expect(rejected.statusCode, rejected.body).toBe(200);
    const rejectedBody = rejected.json<SubmitActionsResult>();
    expect(rejectedBody.version).toBe(2);
    expect(rejectedBody.results).toEqual([
      { opId: 'op_socks_bad_1', status: 'rejected', reason: 'invalid_action' },
      { opId: 'op_socks_bad_2', status: 'rejected', reason: 'not_owned' },
    ]);
    home = await homeView(app, cookie);
    expect(home.version).toBe(2);
    expect((home.view.profile.outfit as Record<string, string>).socks).toBe('socks_none');
  });

  it('请求格式边界：非法路径角色 id、非法 sessionId、动作批次多余字段都返回 400', async () => {
    ctx = await createTestApp(WIDE);
    const app = ctx.app;
    const cookie = await account(app, 'alice');
    await createCharacter(app, cookie, 'c1');
    const opened = await openCharacter(app, cookie, 'c1', 'sess_format_01');

    const badId = await send(app, 'GET', `${API}/characters/not%20an%20id/maps/home`, undefined, { cookie });
    expect(badId.statusCode).toBe(400);
    expect(errorOf(badId.body).code).toBe('VALIDATION_FAILED');

    const badOpen = await send(app, 'POST', `${API}/characters/c1/open`, { sessionId: 'short' }, { cookie });
    expect(badOpen.statusCode).toBe(400);
    expect(errorOf(badOpen.body).code).toBe('VALIDATION_FAILED');

    const extraBatch = await send(
      app,
      'POST',
      `${API}/characters/c1/actions`,
      {
        ...actionBatch(opened, 1, 'batch_format_1', [actionOf('op_format_1', { type: 'finishTutorial' })]),
        sneaky: true,
      },
      { cookie },
    );
    expect(extraBatch.statusCode).toBe(400);
    expect(errorOf(extraBatch.body).code).toBe('VALIDATION_FAILED');
    expect((await homeView(app, cookie)).version).toBe(1);
  });

  it('体积边界：超大照片返回 413 SAVE_TOO_LARGE，超过 64 KiB 的动作批次返回 413 BATCH_TOO_LARGE', async () => {
    ctx = await createTestApp(WIDE);
    const app = ctx.app;
    const cookie = await account(app, 'alice');
    await createCharacter(app, cookie, 'c1');
    const opened = await openCharacter(app, cookie, 'c1', 'sess_limits_001');

    const big = Buffer.concat([PNG_1X1, Buffer.alloc(5 * 1024 * 1024)]);
    const bigPhoto = await uploadPhoto(app, cookie, 'c1', big);
    expect(bigPhoto.statusCode).toBe(413);
    expect(errorOf(bigPhoto.body).code).toBe('SAVE_TOO_LARGE');

    const bigBatch = await send(
      app,
      'POST',
      `${API}/characters/c1/actions`,
      {
        sessionId: opened.sessionId,
        writerEpoch: opened.writerEpoch,
        dataEpoch: opened.dataEpoch,
        version: 1,
        batchId: 'batch_big_0001',
        actions: [
          {
            opId: 'op_big_0001',
            sequence: 1,
            mapId: 'home',
            dependsOn: [],
            action: { type: 'setNickname', nickname: 'x', pad: 'x'.repeat(66_000) },
          },
        ],
      },
      { cookie },
    );
    expect(bigBatch.statusCode).toBe(413);
    expect(errorOf(bigBatch.body).code).toBe('BATCH_TOO_LARGE');
    expect((await homeView(app, cookie)).version).toBe(1);
  });

  it('角色数量有上限：超过 maxCharacters 返回 409 SAVE_LIMIT 且不落库', async () => {
    ctx = await createTestApp({ ...WIDE, maxCharacters: 2 });
    const app = ctx.app;
    const cookie = await account(app, 'alice');
    await createCharacter(app, cookie, 'c1');
    await createCharacter(app, cookie, 'c2');

    const third = await send(app, 'POST', `${API}/characters`, createBody('c3'), { cookie });
    expect(third.statusCode).toBe(409);
    expect(errorOf(third.body).code).toBe('SAVE_LIMIT');
    const list = await send(app, 'GET', `${API}/characters`, undefined, { cookie });
    expect(list.json<ListCharactersResult>().characters).toHaveLength(2);
    expect((await send(app, 'GET', `${API}/characters/c3/maps/home`, undefined, { cookie })).statusCode).toBe(404);
  });

  it('服务器重启后角色与版本仍在', async () => {
    ctx = await createTestApp(WIDE);
    const cookie = await account(ctx.app, 'alice');
    await createCharacter(ctx.app, cookie, 'c1');
    const opened = await openCharacter(ctx.app, cookie, 'c1', 'sess_restart_01');
    const first = await submitActions(ctx.app, cookie, 'c1', opened, 1, [actionOf('op_restart_1', { type: 'finishTutorial' })]);
    expect(first.statusCode, first.body).toBe(200);

    ctx = await ctx.reopen();
    const list = await send(ctx.app, 'GET', `${API}/characters`, undefined, { cookie });
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json<ListCharactersResult>().characters).toEqual([
      expect.objectContaining({ characterId: 'c1', version: 2, dataEpoch: 1 }),
    ]);
    const home = await homeView(ctx.app, cookie);
    expect(home).toMatchObject({ version: 2, dataEpoch: 1 });
    expect((home.view.profile as { tutorialDone: boolean }).tutorialDone).toBe(true);
  });

  it('62 号 V3 小屋坐标：动作接口接受边界 (48 / 1960)，越界 (49 / -21 / 1961 / -601) 逐项拒绝且不改档', async () => {
    ctx = await createTestApp(WIDE);
    const app = ctx.app;
    const cookie = await account(app, 'alice');
    await createCharacter(app, cookie, 'c1');
    const opened = await openCharacter(app, cookie, 'c1', 'sess_bounds_001');
    const moveBall = (opId: string, x: number): ActionEnvelopeLike =>
      actionOf(opId, {
        type: 'setSceneItems',
        room: 'home',
        items: [
          {
            instanceId: 'bi_ball_1',
            defId: 'bouncy_ball',
            location: { kind: 'floor', zoneId: 'bedroom', x, y: 260 },
            state: {},
          },
        ],
      });

    const badFurniture = await submitActions(app, cookie, 'c1', opened, 1, [
      placeChairAt('op_bounds_f_49', 49),
      placeChairAt('op_bounds_f_n21', -21),
    ]);
    expect(badFurniture.statusCode, badFurniture.body).toBe(200);
    const badFurnitureBody = badFurniture.json<SubmitActionsResult>();
    expect(badFurnitureBody.version).toBe(1);
    expect(badFurnitureBody.results).toEqual([
      { opId: 'op_bounds_f_49', status: 'rejected', reason: 'invalid_action' },
      { opId: 'op_bounds_f_n21', status: 'rejected', reason: 'invalid_action' },
    ]);

    const edgeFurniture = await submitActions(app, cookie, 'c1', opened, 1, [placeChairAt('op_bounds_f_48', 48)]);
    expect(edgeFurniture.statusCode, edgeFurniture.body).toBe(200);
    expect(edgeFurniture.json<SubmitActionsResult>()).toMatchObject({
      version: 2,
      results: [{ opId: 'op_bounds_f_48', status: 'applied', version: 2 }],
    });

    const badFloor = await submitActions(app, cookie, 'c1', opened, 2, [
      moveBall('op_bounds_s_1961', 1961),
      moveBall('op_bounds_s_n601', -601),
    ]);
    expect(badFloor.statusCode, badFloor.body).toBe(200);
    const badFloorBody = badFloor.json<SubmitActionsResult>();
    expect(badFloorBody.version).toBe(2);
    expect(badFloorBody.results).toEqual([
      { opId: 'op_bounds_s_1961', status: 'rejected', reason: 'invalid_state' },
      { opId: 'op_bounds_s_n601', status: 'rejected', reason: 'invalid_state' },
    ]);

    const edgeFloor = await submitActions(app, cookie, 'c1', opened, 2, [moveBall('op_bounds_s_1960', 1960)]);
    expect(edgeFloor.statusCode, edgeFloor.body).toBe(200);
    expect(edgeFloor.json<SubmitActionsResult>()).toMatchObject({
      version: 3,
      results: [{ opId: 'op_bounds_s_1960', status: 'applied', version: 3 }],
    });

    const home = await homeView(app, cookie);
    expect(home.version).toBe(3);
    const chair = (home.view.rooms?.[0]?.furniture as Array<Record<string, unknown>> | undefined)?.find(
      (item) => item.instanceId === 'welcome_cloud_chair',
    );
    expect(chair).toMatchObject({ x: 48 });
    const ball = (home.view.rooms?.[0]?.sceneItems as Array<Record<string, unknown>> | undefined)?.find(
      (item) => item.instanceId === 'bi_ball_1',
    );
    expect(ball).toMatchObject({ location: { kind: 'floor', zoneId: 'bedroom', x: 1960, y: 260 } });
  });

  it('小屋 light:off、garden 落物、省略 state 与 hand 同步均按新权威规则生效', async () => {
    ctx = await createTestApp(WIDE);
    const app = ctx.app;
    const cookie = await account(app, 'alice');
    await createCharacter(app, cookie, 'c_fix');
    const opened = await openCharacter(app, cookie, 'c_fix', 'sess_home_fixes_001');

    // (a) 74 号 A13：裸 event interact light:off 必须被拒绝，真实关灯走 setZoneState
    const lightOffRaw = await submitActions(app, cookie, 'c_fix', opened, 1, [
      actionOf('op_light_off_raw', { type: 'event', event: { type: 'interact', key: 'light:off' } }),
    ]);
    expect(lightOffRaw.json<SubmitActionsResult>()).toMatchObject({
      version: 1,
      results: [{ opId: 'op_light_off_raw', status: 'rejected', reason: 'invalid_action' }],
    });
    const lightOffOk = await submitActions(app, cookie, 'c_fix', opened, 1, [
      actionOf('op_light_off_home', { type: 'setZoneState', room: 'home', zone: 'bedroom', patch: { lightOn: false } }),
    ]);
    expect(lightOffOk.json<SubmitActionsResult>()).toMatchObject({
      version: 2,
      results: [{ opId: 'op_light_off_home', status: 'applied', version: 2 }],
    });

    // (b) setSceneItems 允许放到 garden 地面，且省略 state 的既有物品不会触发 invalid_state
    const dropGarden = await submitActions(app, cookie, 'c_fix', opened, 2, [
      actionOf('op_drop_garden', {
        type: 'setSceneItems',
        room: 'home',
        items: [
          {
            instanceId: 'bi_ball_1',
            defId: 'bouncy_ball',
            location: { kind: 'floor', zoneId: 'garden', x: 1500, y: 310 },
          },
        ],
      }),
    ]);
    expect(dropGarden.json<SubmitActionsResult>()).toMatchObject({
      version: 3,
      results: [{ opId: 'op_drop_garden', status: 'applied', version: 3 }],
    });

    // (c) 拿到右手时同步 inventory.physical.hands.right_hand，放下后清空
    const pickRight = await submitActions(app, cookie, 'c_fix', opened, 3, [
      actionOf('op_pick_right', {
        type: 'setSceneItems',
        room: 'home',
        items: [
          {
            instanceId: 'bi_teddy_1',
            defId: 'teddy_bear',
            location: { kind: 'hand', actorId: 'player', slot: 'right' },
            state: {},
          },
        ],
      }),
    ]);
    expect(pickRight.json<SubmitActionsResult>()).toMatchObject({
      version: 4,
      results: [{ opId: 'op_pick_right', status: 'applied', version: 4 }],
    });
    const afterPick = await homeView(app, cookie, 'c_fix');
    expect((afterPick.view.inventory as { physical?: { hands?: { right_hand?: unknown } } })?.physical?.hands?.right_hand).toEqual({
      kind: 'scene_item',
      instanceId: 'bi_teddy_1',
    });

    const putBack = await submitActions(app, cookie, 'c_fix', opened, 4, [
      actionOf('op_put_back', {
        type: 'setSceneItems',
        room: 'home',
        items: [
          {
            instanceId: 'bi_teddy_1',
            defId: 'teddy_bear',
            location: { kind: 'container', owner: { kind: 'builtin', id: 'bedroom_toybox' }, slotId: 'slot_2' },
            state: {},
          },
        ],
      }),
    ]);
    expect(putBack.json<SubmitActionsResult>()).toMatchObject({
      version: 5,
      results: [{ opId: 'op_put_back', status: 'applied', version: 5 }],
    });
    const afterPut = await homeView(app, cookie, 'c_fix');
    expect((afterPut.view.inventory as { physical?: { hands?: { right_hand?: unknown } } })?.physical?.hands?.right_hand).toBeNull();

    // (d) 模拟旧档缺失 bi_bunny_1 时，setSceneItems 自动补齐并允许将其摆放到 dining:top
    const rawDb = openDb(ctx.config.dbFile);
    try {
      const rawRow = rawDb.raw
        .prepare("SELECT content_json FROM character_domains WHERE character_id = ? AND domain_key = 'home'")
        .get('c_fix') as { content_json: string } | undefined;
      expect(rawRow).toBeDefined();
      const parsed = JSON.parse(rawRow!.content_json);
      const homeRoom = parsed.rooms.find((r: any) => String(r.roomId).endsWith(':home'));
      homeRoom.sceneItems = homeRoom.sceneItems.filter((it: any) => it.instanceId !== 'bi_bunny_1');
      const nextJson = JSON.stringify(parsed);
      const nextHash = createHash('sha256').update(nextJson).digest('hex');
      rawDb.raw
        .prepare("UPDATE character_domains SET content_json = ?, content_hash = ? WHERE character_id = ? AND domain_key = 'home'")
        .run(nextJson, nextHash, 'c_fix');
    } finally {
      rawDb.close();
    }
    const moveBunny = await submitActions(app, cookie, 'c_fix', opened, 5, [
      actionOf('op_move_bunny', {
        type: 'setSceneItems',
        room: 'home',
        items: [
          {
            instanceId: 'bi_bunny_1',
            defId: 'white_bunny',
            location: { kind: 'anchor', owner: { kind: 'builtin', id: 'dining' }, anchorId: 'top' },
            state: {},
          },
        ],
      }),
    ]);
    expect(moveBunny.json<SubmitActionsResult>()).toMatchObject({
      version: 6,
      results: [{ opId: 'op_move_bunny', status: 'applied', version: 6 }],
    });
    const afterBunny = await homeView(app, cookie, 'c_fix');
    const homeItems = ((afterBunny.view.rooms as any[])[0]?.sceneItems ?? []) as Array<{ instanceId: string; location: unknown }>;
    expect(homeItems.find((it) => it.instanceId === 'bi_bunny_1')?.location).toEqual({
      kind: 'anchor',
      owner: { kind: 'builtin', id: 'dining' },
      anchorId: 'top',
    });
  });
});

describe('69 号角色接口：删除、幂等与防复活', () => {
  it('删除按版本原子生效；重复删除幂等、同编号换内容被拒；墓碑不能通过重新建角复活', async () => {
    ctx = await createTestApp(WIDE);
    const app = ctx.app;
    const cookie = await account(app, 'alice');
    await createCharacter(app, cookie, 'c1');
    const opened = await openCharacter(app, cookie, 'c1', 'sess_delete_001');
    const first = await submitActions(app, cookie, 'c1', opened, 1, [actionOf('op_delete_prep_1', { type: 'finishTutorial' })]);
    expect(first.statusCode, first.body).toBe(200);

    const stale = await send(app, 'DELETE', `${API}/characters/c1`, { requestId: uid('req'), expectedVersion: 1 }, { cookie });
    expect(stale.statusCode).toBe(409);
    expect(errorOf(stale.body).code).toBe('VERSION_CONFLICT');

    const requestId = uid('req');
    const deleted = await send(app, 'DELETE', `${API}/characters/c1`, { requestId, expectedVersion: 2 }, { cookie });
    expect(deleted.statusCode, deleted.body).toBe(200);
    expect(deleted.json()).toEqual({ deleted: true, version: 3, dataEpoch: 2 });

    const replay = await send(app, 'DELETE', `${API}/characters/c1`, { requestId, expectedVersion: 2 }, { cookie });
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json()).toEqual({ deleted: true, version: 3, dataEpoch: 2 });

    const reused = await send(app, 'DELETE', `${API}/characters/c1`, { requestId, expectedVersion: 1 }, { cookie });
    expect(reused.statusCode).toBe(409);
    expect(errorOf(reused.body).code).toBe('REQUEST_ID_REUSED');

    const deletedAgain = await send(app, 'DELETE', `${API}/characters/c1`, { requestId: uid('req'), expectedVersion: 3 }, { cookie });
    expect(deletedAgain.statusCode).toBe(404);

    expect((await send(app, 'GET', `${API}/characters`, undefined, { cookie })).json<ListCharactersResult>().characters).toEqual([]);
    expect((await send(app, 'GET', `${API}/characters/c1/maps/home`, undefined, { cookie })).statusCode).toBe(404);
    expect((await send(app, 'POST', `${API}/characters/c1/open`, { sessionId: 'sess_after_del' }, { cookie })).statusCode).toBe(404);

    // 已删除角色保留墓碑，重新建同一个角色 id 不能复活它。
    const recreate = await send(app, 'POST', `${API}/characters`, createBody('c1'), { cookie });
    expect(recreate.statusCode).toBe(409);
    expect(errorOf(recreate.body).code).toBe('CHARACTER_ALREADY_EXISTS');
  });
});

describe('69 号角色接口：照片、所有权与设备接管', () => {
  it('照片接口：非 PNG 400 INVALID_PHOTO；引用未上传图片的保存被逐项拒绝且不改档，上传后可保存并读回', async () => {
    ctx = await createTestApp(WIDE);
    const app = ctx.app;
    const cookie = await account(app, 'alice');
    await createCharacter(app, cookie, 'c1');
    const opened = await openCharacter(app, cookie, 'c1', 'sess_photo_0001');

    const notPng = await uploadPhoto(app, cookie, 'c1', Buffer.from('<html>not a png</html>'));
    expect(notPng.statusCode).toBe(400);
    expect(errorOf(notPng.body).code).toBe('INVALID_PHOTO');

    const hash = sha256Hex(PNG_1X1);
    const photo = photoOf({ pngRef: { sha256: hash, bytes: PNG_1X1.length } });
    const missing = await submitActions(app, cookie, 'c1', opened, 1, [
      actionOf('op_photo_missing_1', { type: 'savePhoto', photo }),
    ]);
    expect(missing.statusCode, missing.body).toBe(200);
    const missingBody = missing.json<SubmitActionsResult>();
    expect(missingBody.version).toBe(1);
    expect(missingBody.results).toEqual([{ opId: 'op_photo_missing_1', status: 'rejected', reason: 'not_owned' }]);
    const albumBefore = await send(app, 'GET', `${API}/characters/c1/album?limit=20`, undefined, { cookie });
    expect(albumBefore.statusCode, albumBefore.body).toBe(200);
    expect(albumBefore.json<GetCharacterAlbumResult>()).toMatchObject({ characterId: 'c1', items: [], total: 0, version: 1 });

    const uploaded = await uploadPhoto(app, cookie, 'c1');
    expect(uploaded.statusCode, uploaded.body).toBe(201);
    expect(uploaded.json()).toEqual({ sha256: hash, bytes: PNG_1X1.length });

    const saved = await submitActions(app, cookie, 'c1', opened, 1, [
      actionOf('op_photo_saved_1', { type: 'savePhoto', photo }),
    ]);
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json<SubmitActionsResult>()).toMatchObject({
      version: 2,
      results: [{ opId: 'op_photo_saved_1', status: 'applied', version: 2 }],
    });
    const album = (await send(app, 'GET', `${API}/characters/c1/album?limit=20`, undefined, { cookie })).json<GetCharacterAlbumResult>();
    expect(album).toMatchObject({ characterId: 'c1', total: 1, version: 2 });
    expect(album.items[0]).toMatchObject({ photoId: 'p_home_1', pngRef: { sha256: hash, bytes: PNG_1X1.length } });
    expect(album.items[0]).not.toHaveProperty('svg');
    const getPhoto = await app.inject({ method: 'GET', url: `${API}/characters/c1/photos/${hash}`, headers: { cookie } });
    expect(getPhoto.statusCode).toBe(200);
    expect(getPhoto.headers['content-type']).toContain('image/png');
    expect(Buffer.from(getPhoto.rawPayload).equals(PNG_1X1)).toBe(true);

    // 旧的整档内嵌图片字段不再属于现行动作白名单。
    const inline = await submitActions(app, cookie, 'c1', opened, 2, [
      actionOf('op_photo_inline_1', {
        type: 'savePhoto',
        photo: {
          ...photo,
          photoId: 'p_inline_1',
          pngDataUrl: `data:image/png;base64,${PNG_1X1.toString('base64')}`,
        },
      }),
    ]);
    expect(inline.statusCode, inline.body).toBe(200);
    expect(inline.json<SubmitActionsResult>()).toMatchObject({
      version: 2,
      results: [{ opId: 'op_photo_inline_1', status: 'rejected', reason: 'invalid_action' }],
    });
    expect((await send(app, 'GET', `${API}/characters/c1/album?limit=20`, undefined, { cookie })).json<GetCharacterAlbumResult>().items).toHaveLength(1);
  });

  it('跨账号隔离：另一个账号读不到、改不了、删不掉，也查不到回执；原账号数据不变', async () => {
    ctx = await createTestApp(WIDE);
    const app = ctx.app;
    const alice = await account(app, 'alice');
    const bob = await account(app, 'bob');
    await createCharacter(app, alice, 'c1');
    const opened = await openCharacter(app, alice, 'c1', 'sess_owner_0001');
    const opId = 'op_owner_tutorial_1';
    const first = await submitActions(app, alice, 'c1', opened, 1, [actionOf(opId, { type: 'finishTutorial' })]);
    expect(first.statusCode, first.body).toBe(200);
    const hash = sha256Hex(PNG_1X1);
    expect((await uploadPhoto(app, alice, 'c1')).statusCode).toBe(201);

    expect((await send(app, 'GET', `${API}/characters`, undefined, { cookie: bob })).json<ListCharactersResult>().characters).toEqual([]);
    const target = `${API}/characters/c1`;
    const denied: Array<{ method: 'GET' | 'POST' | 'PUT' | 'DELETE'; url: string; payload?: unknown }> = [
      { method: 'POST', url: `${target}/open`, payload: { sessionId: 'sess_bob_0001' } },
      { method: 'GET', url: `${target}/maps/home` },
      { method: 'GET', url: `${target}/changes` },
      { method: 'GET', url: `${target}/album?limit=20` },
      { method: 'GET', url: `${target}/photos/${hash}` },
      {
        method: 'POST',
        url: `${target}/actions`,
        payload: actionBatch(opened, 2, 'batch_bob_0001', [actionOf('op_bob_0001', { type: 'finishTutorial' })]),
      },
      { method: 'POST', url: `${target}/receipts/query`, payload: { ids: [opId] } },
      { method: 'POST', url: `${target}/receipts/cancel`, payload: { id: 'op_bob_cancel_1' } },
      { method: 'DELETE', url: target, payload: { requestId: 'req_bob_delete_1', expectedVersion: 2 } },
    ];
    for (const request of denied) {
      const res = await send(app, request.method, request.url, request.payload, { cookie: bob });
      expect(res.statusCode, `${request.method} ${request.url}`).toBe(404);
      expect(errorOf(res.body).code, `${request.method} ${request.url}`).toBe('NOT_FOUND');
    }
    const anonReceipt = await send(app, 'POST', `${target}/receipts/query`, { ids: [opId] });
    expect(anonReceipt.statusCode).toBe(401);
    expect(errorOf(anonReceipt.body).code).toBe('AUTH_REQUIRED');

    // 原账号的数据和照片都未被动过。
    const home = await homeView(app, alice);
    expect(home.version).toBe(2);
    expect((home.view.profile as { tutorialDone: boolean }).tutorialDone).toBe(true);
    const ownPhoto = await app.inject({ method: 'GET', url: `${target}/photos/${hash}`, headers: { cookie: alice } });
    expect(ownPhoto.statusCode).toBe(200);
    expect(Buffer.from(ownPhoto.rawPayload).equals(PNG_1X1)).toBe(true);
    const ownReceipt = await send(app, 'POST', `${target}/receipts/query`, { ids: [opId] }, { cookie: alice });
    expect(ownReceipt.statusCode, ownReceipt.body).toBe(200);
    expect(ownReceipt.headers['cache-control']).toBe('no-store');
    expect(ownReceipt.body).not.toContain('"bundle"');
    const receiptBody = ownReceipt.json<PlayReceiptQueryResult>();
    expect(receiptBody.receipts).toEqual([expect.objectContaining({ id: opId, kind: 'action', status: 'applied', version: 2 })]);
  });

  it('角色被另一台设备接管后：旧设备角色接口 409 CHARACTER_KICKED，注销设备后 401 SESSION_REVOKED；新设备继续保存', async () => {
    ctx = await createTestApp(WIDE);
    const app = ctx.app;
    const deviceA = await account(app, 'alice');
    const claimA = await send(app, 'POST', `${API}/auth/character/claim`, { characterId: 'c1' }, { cookie: deviceA });
    expect(claimA.statusCode).toBe(200);
    expect(claimA.json()).toEqual({ status: 'ok', characterId: 'c1' });
    await createCharacter(app, deviceA, 'c1');
    const openedA = await openCharacter(app, deviceA, 'c1', 'sess_device_a_1');
    const first = await submitActions(app, deviceA, 'c1', openedA, 1, [actionOf('op_device_a_1', { type: 'finishTutorial' })]);
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json<SubmitActionsResult>()).toMatchObject({ version: 2 });

    const loginB = await send(app, 'POST', `${API}/auth/login`, { username: 'alice', password: PASSWORD, remember: true });
    expect(loginB.statusCode, loginB.body).toBe(200);
    expect(loginB.json<{ status: string }>().status).toBe('ok');
    const deviceB = sessionCookieOf(loginB.headers['set-cookie']);
    const claimB = await send(app, 'POST', `${API}/auth/character/claim`, { characterId: 'c1', takeover: true }, { cookie: deviceB });
    expect(claimB.statusCode).toBe(200);
    expect(claimB.json()).toEqual({ status: 'ok', characterId: 'c1' });

    const blocked: Array<{ method: 'GET' | 'POST' | 'PUT' | 'DELETE'; url: string; payload?: unknown }> = [
      { method: 'POST', url: `${API}/characters/c1/open`, payload: { sessionId: 'sess_device_a_2' } },
      { method: 'GET', url: `${API}/characters/c1/maps/home` },
      { method: 'GET', url: `${API}/characters/c1/changes` },
      // 旧设备对已成功操作的重试也被拒绝。
      {
        method: 'POST',
        url: `${API}/characters/c1/actions`,
        payload: actionBatch(openedA, 1, 'batch_device_a_retry', [actionOf('op_device_a_1', { type: 'finishTutorial' })]),
      },
      { method: 'DELETE', url: `${API}/characters/c1`, payload: { requestId: 'req_device_a_del_1', expectedVersion: 2 } },
    ];
    for (const request of blocked) {
      const res = await send(app, request.method, request.url, request.payload, { cookie: deviceA });
      expect(res.statusCode, `${request.method} ${request.url}`).toBe(409);
      expect(errorOf(res.body).code, `${request.method} ${request.url}`).toBe('CHARACTER_KICKED');
    }
    const blockedPhoto = await uploadPhoto(app, deviceA, 'c1');
    expect(blockedPhoto.statusCode).toBe(409);
    expect(errorOf(blockedPhoto.body).code).toBe('CHARACTER_KICKED');

    // 旧设备的账号登录仍在，注销后才返回 SESSION_REVOKED。
    const sessionA = await send(app, 'GET', `${API}/auth/session`, undefined, { cookie: deviceA });
    expect(sessionA.statusCode).toBe(200);
    expect(sessionA.json<{ session: unknown }>().session).not.toBeNull();
    const devicesB = await send(app, 'GET', `${API}/auth/devices`, undefined, { cookie: deviceB });
    expect(devicesB.statusCode).toBe(200);
    const remoteA = devicesB.json<{ devices: Array<{ deviceId: string; current: boolean }> }>().devices.find((device) => !device.current);
    expect(remoteA).toBeDefined();
    const revoked = await send(app, 'DELETE', `${API}/auth/devices/${remoteA!.deviceId}`, undefined, { cookie: deviceB });
    expect(revoked.statusCode).toBe(200);
    const afterRevoke = await send(app, 'GET', `${API}/characters/c1/maps/home`, undefined, { cookie: deviceA });
    expect(afterRevoke.statusCode).toBe(401);
    expect(errorOf(afterRevoke.body).code).toBe('SESSION_REVOKED');

    // 新设备看到旧设备最后一次成功上传的进度，并可以继续保存。
    const openedB = await openCharacter(app, deviceB, 'c1', 'sess_device_b_1', true);
    expect(openedB).toMatchObject({ sessionId: 'sess_device_b_1', writerEpoch: 2, dataEpoch: 1, version: 2, mapId: 'home' });
    expect((openedB.view.profile as { tutorialDone: boolean }).tutorialDone).toBe(true);
    const next = await submitActions(app, deviceB, 'c1', openedB, 2, [placeChairAt('op_device_b_1', 7)]);
    expect(next.statusCode, next.body).toBe(200);
    expect(next.json<SubmitActionsResult>()).toMatchObject({
      version: 3,
      results: [{ opId: 'op_device_b_1', status: 'applied', version: 3 }],
    });
  });
});
