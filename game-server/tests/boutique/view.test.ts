/**
 * 70 号 T7 / T8 服务端返回投影测试：
 * - 唯一共享入口只在带 inventory 的视图/域差量上补出权威作品集与有效顾客穿搭证明；
 * - open、读当前地图、变更差量、动作差量、切图结果都使用同一来源与服务器时间；
 * - 不修改也不把这两个投影字段写进普通存档/持久域，不信任客户端同名字段；
 * - 读操作不推进版本/代次，写入代次、会话与版本冲突仍严格生效。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.ts';
import { loadConfig, type ServerConfig } from '../../src/config.ts';
import { openDb, type Db } from '../../src/db.ts';
import {
  buildMapView,
  readHead,
  type CharacterHeadRow,
} from '../../src/save/domainStore.ts';
import {
  listFashionNpcProofs,
  listFashionPieces,
} from '../../src/boutique/fashion.ts';
import {
  readFashionInventoryProjection,
  withFashionInventoryProjection,
} from '../../src/boutique/view.ts';
import type { FashionPiece } from '../../../shared/actor/fashionDesign.ts';
import type {
  GetCharacterChangesResult,
  GetCharacterMapResult,
  OpenCharacterResult,
  PlayViewDto,
  SubmitActionsResult,
  TransitionResult,
} from '../../../shared/save/playProtocol.ts';
import { makeBundle } from '../fixtures.ts';
import { errorOf, send, sessionCookieOf } from '../helpers.ts';

const WIDE = {
  registerPerHour: 1000,
  loginPerQuarterHour: 1000,
  loginFailuresPerQuarterHour: 1000,
  takeoverPerQuarterHour: 1000,
};
const PASSWORD = 'correct horse battery';
const NOW_MS = 1_800_000_000_000;
// 纯隔离样例（不经过注册/建角）固定归属的样例账号，避免任何默认 owner。
const FIXTURE_OWNER = 'user_fixture_other';
const SAME_CHAR_OTHER_OWNER = 'user_fixture_same_char';
const EMPTY_OWNER = 'user_fixture_empty';
const DESIGNER_DESIGN = {
  cutId: 'D01',
  fabric: 'cotton',
  colorIndex: 0,
  pattern: 0,
  ornament: 0,
  edge: 0,
} as const;

interface Harness {
  app: FastifyInstance;
  db: Db;
  dir: string;
  setNow(ms: number): void;
  cleanup(): Promise<void>;
}

let ctx: Harness | null = null;
afterEach(async () => {
  await ctx?.cleanup();
  ctx = null;
});

async function makeHarness(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'dreamtown-boutique-view-'));
  const base = loadConfig({ PORT: '0', DATA_DIR: dir, STATIC_DIR: '0', LOG_LEVEL: 'silent' });
  const config: ServerConfig = { ...base, ...WIDE };
  const db = openDb(config.dbFile);
  let now = NOW_MS;
  const app = await buildApp({ config, db, nowMs: () => now });
  await app.ready();
  return {
    app,
    db,
    dir,
    setNow(ms: number) {
      now = ms;
    },
    async cleanup() {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function register(app: FastifyInstance, username: string): Promise<string> {
  const res = await send(app, 'POST', '/api/v1/auth/register', { username, password: PASSWORD });
  expect(res.statusCode, `注册 ${username}`).toBe(201);
  return sessionCookieOf(res.headers['set-cookie']);
}

async function createCharacter(app: FastifyInstance, cookie: string, characterId: string): Promise<void> {
  const res = await send(app, 'POST', '/api/v1/characters', {
    characterId,
    nickname: '小莓',
    appearance: { skin: 'peach', eyes: 'violet' },
    pet: { kind: 'cat', name: '布丁' },
  }, { cookie });
  expect(res.statusCode).toBe(200);
}

function businessHeaders(sessionId: string, writerEpoch: number, dataEpoch: number): Record<string, string> {
  return {
    'x-play-session': sessionId,
    'x-writer-epoch': String(writerEpoch),
    'x-data-epoch': String(dataEpoch),
  };
}

function userIdOf(db: Db, characterId: string): string {
  const row = db.raw
    .prepare('SELECT user_id FROM character_heads WHERE character_id = ? ORDER BY created_at ASC LIMIT 1')
    .get(characterId) as { user_id: string } | undefined;
  if (!row) throw new Error(`missing character head for ${characterId}`);
  return row.user_id;
}

function userIdByUsername(db: Db, username: string): string {
  const row = db.raw
    .prepare('SELECT id FROM users WHERE username_normalized = ?')
    .get(username) as { id: string } | undefined;
  if (!row) throw new Error(`missing user for ${username}`);
  return row.id;
}

function makePiece(
  ownerId: string,
  pieceId: string,
  opts: { createdAt?: number; operationId?: string } = {},
): FashionPiece {
  return {
    version: 1,
    pieceId,
    ownerId,
    cutId: 'D01',
    fabric: 'cotton',
    colorIndex: 0,
    pattern: 9,
    ornament: 1,
    edge: 2,
    createdAt: opts.createdAt ?? NOW_MS - 1000,
    operationId: opts.operationId ?? `op_${pieceId}`,
    remnantStatus: 'unused',
    petVariant: null,
  };
}

function seedPiece(db: Db, userId: string, piece: FashionPiece): FashionPiece {
  db.raw
    .prepare(
      `INSERT INTO fashion_pieces (piece_id, user_id, character_id, operation_id, draft_id, created_at, piece_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(piece.pieceId, userId, piece.ownerId, piece.operationId, `draft_${piece.pieceId}`, piece.createdAt, JSON.stringify(piece));
  return piece;
}

function seedProof(
  db: Db,
  userId: string,
  characterId: string,
  opts: { npcId: string; jobId: string; createdAtMs: number; expiresAtMs: number },
): void {
  const look = { kind: 'designer', design: { ...DESIGNER_DESIGN }, summary: '粉色草莓裙' };
  db.raw
    .prepare(
      `INSERT INTO fashion_npc_proofs (user_id, character_id, npc_id, role, job_id, look_json, created_at_ms, expires_at_ms)
       VALUES (?, ?, ?, 'boutique_designer', ?, ?, ?, ?)`,
    )
    .run(userId, characterId, opts.npcId, opts.jobId, JSON.stringify(look), opts.createdAtMs, opts.expiresAtMs);
}

function domainVersions(db: Db, characterId: string): Record<string, number> {
  const rows = db.raw
    .prepare('SELECT domain_key, domain_version FROM character_domains WHERE character_id = ? ORDER BY domain_key')
    .all(characterId) as Array<{ domain_key: string; domain_version: number }>;
  return Object.fromEntries(rows.map((row) => [row.domain_key, row.domain_version]));
}

function storedBundleJson(db: Db, characterId: string): { core: string; mirror: string | null; allDomains: string[] } {
  const coreRow = db.raw
    .prepare("SELECT content_json FROM character_domains WHERE character_id = ? AND domain_key = 'core'")
    .get(characterId) as { content_json: string } | undefined;
  const mirrorRow = db.raw
    .prepare('SELECT save_json FROM saves WHERE character_id = ?')
    .get(characterId) as { save_json: string | null } | undefined;
  const allDomains = (
    db.raw
      .prepare('SELECT content_json FROM character_domains WHERE character_id = ? ORDER BY domain_key')
      .all(characterId) as Array<{ content_json: string }>
  ).map((row) => row.content_json);
  return {
    core: coreRow?.content_json ?? '',
    mirror: mirrorRow?.save_json ?? null,
    allDomains,
  };
}

function headFields(head: CharacterHeadRow): Pick<CharacterHeadRow, 'map_id' | 'version' | 'data_epoch' | 'writer_epoch' | 'writer_session_id'> {
  return {
    map_id: head.map_id,
    version: head.version,
    data_epoch: head.data_epoch,
    writer_epoch: head.writer_epoch,
    writer_session_id: head.writer_session_id,
  };
}

describe('70 号返回边界共享投影：作品集与顾客穿搭证明', () => {
  it('只在带 inventory 的投影上补全；以当前角色权威表覆盖同名字段，不改入参也不落盘', async () => {
    ctx = await makeHarness();
    const cookie = await register(ctx.app, 'view_helper_user');
    const id = 'char_view_helper';
    await createCharacter(ctx.app, cookie, id);
    const userId = userIdOf(ctx.db, id);

    const oldPiece = seedPiece(ctx.db, userId, makePiece(id, 'p_view_old', { createdAt: NOW_MS - 2000 }));
    const newPiece = seedPiece(ctx.db, userId, makePiece(id, 'p_view_new', { createdAt: NOW_MS - 1000 }));
    seedPiece(ctx.db, FIXTURE_OWNER, makePiece('char_other_view', 'p_view_other', { createdAt: NOW_MS }));
    // 相同 character_id 但属于另一账号的作品/证明，不能进入首个账号的投影
    const sameCharOtherPiece = seedPiece(ctx.db, SAME_CHAR_OTHER_OWNER, makePiece(id, 'p_view_same_char_other', { createdAt: NOW_MS }));
    seedProof(ctx.db, userId, id, { npcId: 'chloe', jobId: 'btj_view_1', createdAtMs: NOW_MS - 1000, expiresAtMs: NOW_MS + 5000 });
    // 恰好到期（expires_at_ms <= now）不再投影
    seedProof(ctx.db, userId, id, { npcId: 'lin', jobId: 'btj_view_2', createdAtMs: NOW_MS - 5000, expiresAtMs: NOW_MS });
    seedProof(ctx.db, FIXTURE_OWNER, 'char_other_view', {
      npcId: 'chloe', jobId: 'btj_view_other', createdAtMs: NOW_MS - 1000, expiresAtMs: NOW_MS + 5000,
    });
    seedProof(ctx.db, SAME_CHAR_OTHER_OWNER, id, {
      npcId: 'lin', jobId: 'btj_view_same_char_other', createdAtMs: NOW_MS - 1000, expiresAtMs: NOW_MS + 5000,
    });

    const expectedPieces = listFashionPieces(ctx.db.raw, userId, id);
    const expectedProofs = listFashionNpcProofs(ctx.db.raw, userId, id, NOW_MS);
    expect(expectedPieces.map((piece) => piece.pieceId)).toEqual(['p_view_new', 'p_view_old']);
    expect(expectedPieces[0]).toEqual(newPiece);
    expect(expectedPieces[1]).toEqual(oldPiece);
    expect(expectedProofs.map((proof) => proof.npcId)).toEqual(['chloe']);
    expect(expectedProofs.every((proof) => proof.characterId === id)).toBe(true);

    // 相同 character_id 的第二账号只看到自己的作品/证明，看不到首个账号的投影
    const sameCharOther = readFashionInventoryProjection(ctx.db, SAME_CHAR_OTHER_OWNER, id, NOW_MS);
    expect(sameCharOther.fashionPieces).toEqual([sameCharOtherPiece]);
    expect(sameCharOther.fashionNpcProofs.map((proof) => proof.npcId)).toEqual(['lin']);
    expect(sameCharOther.fashionPieces.some((piece) => piece.pieceId === 'p_view_new' || piece.pieceId === 'p_view_old')).toBe(false);
    expect(sameCharOther.fashionNpcProofs.every((proof) => proof.jobId !== 'btj_view_1')).toBe(true);

    const projection = readFashionInventoryProjection(ctx.db, userId, id, NOW_MS);
    expect(projection).toEqual({ fashionPieces: expectedPieces, fashionNpcProofs: expectedProofs });
    const emptyProjection = { fashionPieces: [], fashionNpcProofs: [] };
    expect(readFashionInventoryProjection(ctx.db, EMPTY_OWNER, id, NOW_MS)).toEqual(emptyProjection);
    expect(readFashionInventoryProjection(ctx.db, '', id, NOW_MS)).toEqual(emptyProjection);
    expect(readFashionInventoryProjection(ctx.db, userId, '', NOW_MS)).toEqual(emptyProjection);
    expect(readFashionInventoryProjection(ctx.db, userId, id, -1)).toEqual(emptyProjection);
    expect(readFashionInventoryProjection(ctx.db, userId, id, Number.NaN)).toEqual(emptyProjection);
    expect(readFashionInventoryProjection(ctx.db, userId, id, 1.5)).toEqual(emptyProjection);

    const forgedPiece = makePiece(id, 'p_forged', { createdAt: NOW_MS });
    const forgedProofs = [{ characterId: id, npcId: 'chloe', fake: true }];
    const baseView = {
      characterId: id,
      mapId: 'home',
      profile: { characterId: id },
      progress: {},
      inventory: {
        characterId: id,
        coins: 60,
        ownedItems: [],
        fashionPieces: [forgedPiece],
        fashionNpcProofs: forgedProofs,
      },
      pet: {},
      npcs: {},
      quests: [],
      settings: {},
    } as unknown as PlayViewDto;
    const enriched = withFashionInventoryProjection(ctx.db, userId, id, NOW_MS, baseView);
    expect(enriched).not.toBe(baseView);
    expect(enriched.inventory).not.toBe(baseView.inventory);
    expect(enriched.inventory.coins).toBe(60);
    expect(enriched.inventory.fashionPieces).toEqual(expectedPieces);
    expect(enriched.inventory.fashionNpcProofs).toEqual(expectedProofs);
    // 入参未被就地改写
    expect(baseView.inventory.fashionPieces).toEqual([forgedPiece]);
    expect(baseView.inventory.fashionNpcProofs).toEqual(forgedProofs);

    // 相同 character_id 的另一账号经同一入口也只能得到自己的空投影
    const otherEnriched = withFashionInventoryProjection(ctx.db, EMPTY_OWNER, id, NOW_MS, baseView);
    expect(otherEnriched.inventory.fashionPieces).toEqual([]);
    expect(otherEnriched.inventory.fashionNpcProofs).toEqual([]);

    // 非核心域切片（没有 inventory）不增加字段
    const withoutInventory = { characterId: id, mapId: 'town' } as Partial<PlayViewDto>;
    expect(withFashionInventoryProjection(ctx.db, userId, id, NOW_MS, withoutInventory)).toBe(withoutInventory);

    // 直接按图投影也经同一入口；证明严格按服务器时间过滤 24 小时有效期
    const atNow = buildMapView(ctx.db, userId, id, 'home', undefined, NOW_MS);
    expect(atNow.view.inventory.fashionPieces).toEqual(expectedPieces);
    expect(atNow.view.inventory.fashionNpcProofs).toEqual(expectedProofs);
    const atExpiry = buildMapView(ctx.db, userId, id, 'home', undefined, NOW_MS + 5000);
    expect(atExpiry.view.inventory.fashionPieces).toEqual(expectedPieces);
    expect(atExpiry.view.inventory.fashionNpcProofs).toEqual([]);

    // 投影字段不写入普通存档、镜像或任何持久域
    const stored = storedBundleJson(ctx.db, id);
    expect(stored.core).not.toContain('fashionPieces');
    expect(stored.core).not.toContain('fashionNpcProofs');
    expect(stored.mirror ?? '').not.toContain('fashionPieces');
    expect(stored.mirror ?? '').not.toContain('fashionNpcProofs');
    for (const json of stored.allDomains) {
      expect(json).not.toContain('fashionPieces');
      expect(json).not.toContain('fashionNpcProofs');
    }
  });

  it('open / 当前地图 / 变更差量 / 动作差量 / 切图与重放都返回同一权威投影，且读写不混改版本', async () => {
    ctx = await makeHarness();
    const cookie = await register(ctx.app, 'view_route_user');
    const id = 'char_view_route';
    await createCharacter(ctx.app, cookie, id);
    const s1 = 'sess_view_route_a';
    const guard = businessHeaders(s1, 1, 1);

    const openRes = await send(ctx.app, 'POST', `/api/v1/characters/${id}/open`, { sessionId: s1 }, { cookie });
    expect(openRes.statusCode).toBe(200);
    const opened = openRes.json<OpenCharacterResult>();
    expect(opened).toMatchObject({ sessionId: s1, writerEpoch: 1, dataEpoch: 1, version: 1, mapId: 'home' });
    expect(opened.view.inventory.fashionPieces).toEqual([]);
    expect(opened.view.inventory.fashionNpcProofs).toEqual([]);

    const userId = userIdOf(ctx.db, id);
    const beforeHead = readHead(ctx.db, userId, id)!;
    const beforeDomains = domainVersions(ctx.db, id);

    seedPiece(ctx.db, userId, makePiece(id, 'p_route_old', { createdAt: NOW_MS - 2000 }));
    const newestPiece = seedPiece(ctx.db, userId, makePiece(id, 'p_route_new', { createdAt: NOW_MS - 1000 }));
    seedPiece(ctx.db, FIXTURE_OWNER, makePiece('char_view_route_other', 'p_route_other', { createdAt: NOW_MS }));
    seedProof(ctx.db, userId, id, { npcId: 'chloe', jobId: 'btj_route_1', createdAtMs: NOW_MS - 1000, expiresAtMs: NOW_MS + 5000 });
    seedProof(ctx.db, userId, id, { npcId: 'lin', jobId: 'btj_route_2', createdAtMs: NOW_MS - 5000, expiresAtMs: NOW_MS });
    seedProof(ctx.db, FIXTURE_OWNER, 'char_view_route_other', {
      npcId: 'chloe', jobId: 'btj_route_other', createdAtMs: NOW_MS - 1000, expiresAtMs: NOW_MS + 5000,
    });
    const expectedPieces = listFashionPieces(ctx.db.raw, userId, id);
    const expectedProofs = listFashionNpcProofs(ctx.db.raw, userId, id, NOW_MS);
    expect(expectedPieces[0]).toEqual(newestPiece);
    expect(expectedProofs.map((proof) => proof.npcId)).toEqual(['chloe']);

    // 读当前地图：带写入会话头验证通过；投影完整且只读
    const mapRes = await send(ctx.app, 'GET', `/api/v1/characters/${id}/maps/home`, undefined, { cookie, headers: guard });
    expect(mapRes.statusCode).toBe(200);
    const map = mapRes.json<GetCharacterMapResult>();
    expect(map).toMatchObject({ characterId: id, mapId: 'home', version: 1, dataEpoch: 1, deleted: false, serverTimeMs: NOW_MS });
    expect(map.view.inventory.fashionPieces).toEqual(expectedPieces);
    expect(map.view.inventory.fashionNpcProofs).toEqual(expectedProofs);

    // 同一会话重新 open：版本、写入代次、数据代次都不变
    const reopenRes = await send(ctx.app, 'POST', `/api/v1/characters/${id}/open`, { sessionId: s1 }, { cookie });
    expect(reopenRes.statusCode).toBe(200);
    const reopened = reopenRes.json<OpenCharacterResult>();
    expect(reopened).toMatchObject({ sessionId: s1, writerEpoch: 1, dataEpoch: 1, version: 1, mapId: 'home' });
    expect(reopened.view.inventory.fashionPieces).toEqual(expectedPieces);
    expect(reopened.view.inventory.fashionNpcProofs).toEqual(expectedProofs);
    expect(headFields(readHead(ctx.db, userId, id)!)).toEqual(headFields(beforeHead));
    expect(domainVersions(ctx.db, id)).toEqual(beforeDomains);

    // 变更差量：核心域带紧凑 inventory 与权威时尚字段；其他域不凭空出现 inventory
    const changesRes = await send(
      ctx.app,
      'GET',
      `/api/v1/characters/${id}/changes?knownVersion=0`,
      undefined,
      { cookie, headers: guard },
    );
    expect(changesRes.statusCode).toBe(200);
    const changes = changesRes.json<GetCharacterChangesResult>();
    expect(changes).toMatchObject({ characterId: id, version: 1, dataEpoch: 1, mapId: 'home', deleted: false });
    expect(changes.changed).toHaveLength(13);
    const coreChange = changes.changed.find((part) => part.domainKey === 'core')!;
    expect(coreChange.mapId).toBe('*');
    expect(coreChange.view.inventory?.fashionPieces).toEqual(expectedPieces);
    expect(coreChange.view.inventory?.fashionNpcProofs).toEqual(expectedProofs);
    for (const part of changes.changed) {
      if (part.domainKey === 'core') continue;
      expect(Object.hasOwn(part.view, 'inventory'), part.domainKey).toBe(false);
    }
    const homeOnly = await send(
      ctx.app,
      'GET',
      `/api/v1/characters/${id}/changes?knownVersion=0&domains=home`,
      undefined,
      { cookie, headers: guard },
    );
    expect(homeOnly.statusCode).toBe(200);
    const homeChanges = homeOnly.json<GetCharacterChangesResult>();
    expect(homeChanges.changed.map((part) => part.domainKey)).toEqual(['home']);
    expect(Object.hasOwn(homeChanges.changed[0].view, 'inventory')).toBe(false);
    const upToDate = await send(
      ctx.app,
      'GET',
      `/api/v1/characters/${id}/changes?knownVersion=1`,
      undefined,
      { cookie, headers: guard },
    );
    expect(upToDate.statusCode).toBe(200);
    expect(upToDate.json<GetCharacterChangesResult>().changed).toEqual([]);
    expect(headFields(readHead(ctx.db, userId, id)!)).toEqual(headFields(beforeHead));
    expect(domainVersions(ctx.db, id)).toEqual(beforeDomains);

    // 动作差量：版本 +1、代次不变，核心域差量里的 inventory 仍带同一权威时尚投影
    const actionRes = await send(
      ctx.app,
      'POST',
      `/api/v1/characters/${id}/actions`,
      {
        sessionId: s1,
        writerEpoch: 1,
        dataEpoch: 1,
        version: 1,
        batchId: 'batch_view_flow_1',
        actions: [{ opId: 'op_view_finish_1', sequence: 1, mapId: 'home', dependsOn: [], action: { type: 'finishTutorial' } }],
      },
      { cookie, headers: guard },
    );
    expect(actionRes.statusCode).toBe(200);
    const acted = actionRes.json<SubmitActionsResult>();
    expect(acted).toMatchObject({ version: 2, dataEpoch: 1, mapId: 'home' });
    expect(acted.results).toEqual([{ opId: 'op_view_finish_1', status: 'applied', version: 2 }]);
    const coreActionDelta = acted.delta.domains.find((part) => part.domainKey === 'core')!;
    expect(coreActionDelta.view.inventory?.fashionPieces).toEqual(expectedPieces);
    expect(coreActionDelta.view.inventory?.fashionNpcProofs).toEqual(expectedProofs);
    expect(headFields(readHead(ctx.db, userId, id)!)).toEqual({
      ...headFields(beforeHead),
      version: 2,
    });

    // 切图：返回视图与核心域差量都带权威投影，目标域差量没有 inventory
    const townRes = await send(ctx.app, 'GET', `/api/v1/characters/${id}/maps/town`, undefined, { cookie, headers: guard });
    expect(townRes.statusCode).toBe(200);
    const town = townRes.json<GetCharacterMapResult>();
    const transitionBody = {
      transitionId: 'tr_view_home_town_1',
      sessionId: s1,
      writerEpoch: 1,
      dataEpoch: 1,
      version: 2,
      fromMapId: 'home',
      toMapId: 'town',
      portalId: 'home_front_door',
      prepTicket: town.prepTicket,
    };
    const transitionRes = await send(ctx.app, 'POST', `/api/v1/characters/${id}/transition`, transitionBody, { cookie, headers: guard });
    expect(transitionRes.statusCode).toBe(200);
    const transitioned = transitionRes.json<TransitionResult>();
    expect(transitioned).toMatchObject({
      transitionId: 'tr_view_home_town_1', replayed: false, applied: true, version: 3, dataEpoch: 1, mapId: 'town', fromMapId: 'home',
    });
    expect(transitioned.view.inventory.fashionPieces).toEqual(expectedPieces);
    expect(transitioned.view.inventory.fashionNpcProofs).toEqual(expectedProofs);
    const coreTransitionDelta = transitioned.delta.domains.find((part) => part.domainKey === 'core')!;
    expect(coreTransitionDelta.view.inventory?.fashionPieces).toEqual(expectedPieces);
    expect(coreTransitionDelta.view.inventory?.fashionNpcProofs).toEqual(expectedProofs);
    const townDelta = transitioned.delta.domains.find((part) => part.domainKey === 'town')!;
    expect(Object.hasOwn(townDelta.view, 'inventory')).toBe(false);

    // 切图重放：返回原结果（含当时服务器时间生成的投影），不再推进版本
    const replayRes = await send(ctx.app, 'POST', `/api/v1/characters/${id}/transition`, transitionBody, { cookie, headers: guard });
    expect(replayRes.statusCode).toBe(200);
    const replayed = replayRes.json<TransitionResult>();
    expect(replayed).toMatchObject({ transitionId: 'tr_view_home_town_1', replayed: true, applied: true, version: 3, dataEpoch: 1, mapId: 'town' });
    expect(replayed.view.inventory.fashionPieces).toEqual(expectedPieces);
    expect(replayed.view.inventory.fashionNpcProofs).toEqual(expectedProofs);

    const homeAfter = await send(ctx.app, 'GET', `/api/v1/characters/${id}/maps/home`, undefined, { cookie, headers: guard });
    expect(homeAfter.statusCode).toBe(200);
    const homeAfterBody = homeAfter.json<GetCharacterMapResult>();
    expect(homeAfterBody).toMatchObject({ version: 3, dataEpoch: 1 });
    expect(homeAfterBody.view.inventory.fashionPieces).toEqual(expectedPieces);
    expect(homeAfterBody.view.inventory.fashionNpcProofs).toEqual(expectedProofs);

    const finalHead = readHead(ctx.db, userId, id)!;
    expect(headFields(finalHead)).toEqual({
      map_id: 'town',
      version: 3,
      data_epoch: 1,
      writer_epoch: 1,
      writer_session_id: s1,
    });
    const stored = storedBundleJson(ctx.db, id);
    expect(stored.core).not.toContain('fashionPieces');
    expect(stored.core).not.toContain('fashionNpcProofs');
    expect(stored.mirror ?? '').not.toContain('fashionPieces');
    expect(stored.mirror ?? '').not.toContain('fashionNpcProofs');
    for (const json of stored.allDomains) {
      expect(json).not.toContain('fashionPieces');
      expect(json).not.toContain('fashionNpcProofs');
    }
    const transitionRecord = ctx.db.raw
      .prepare('SELECT result_json FROM character_transitions WHERE character_id = ? AND transition_id = ?')
      .get(id, 'tr_view_home_town_1') as { result_json: string } | undefined;
    expect(transitionRecord?.result_json).toBeTruthy();
    expect(transitionRecord?.result_json ?? '').not.toContain('fashionPieces');
    expect(transitionRecord?.result_json ?? '').not.toContain('fashionNpcProofs');
  });

  it('证明按服务器时间过期；写入会话、写入代次、数据代次、版本与跨账号隔离保持不变', async () => {
    ctx = await makeHarness();
    const alice = await register(ctx.app, 'view_session_alice');
    const id = 'char_view_session';
    await createCharacter(ctx.app, alice, id);
    const s1 = 'sess_view_session_a';
    const s2 = 'sess_view_session_b';
    const guard1 = businessHeaders(s1, 1, 1);

    const opened = await send(ctx.app, 'POST', `/api/v1/characters/${id}/open`, { sessionId: s1 }, { cookie: alice });
    expect(opened.statusCode).toBe(200);
    expect(opened.json<OpenCharacterResult>()).toMatchObject({ writerEpoch: 1, dataEpoch: 1, version: 1 });

    const userId = userIdOf(ctx.db, id);
    seedPiece(ctx.db, userId, makePiece(id, 'p_sess_1', { createdAt: NOW_MS - 1000 }));
    seedProof(ctx.db, userId, id, { npcId: 'chloe', jobId: 'btj_sess_1', createdAtMs: NOW_MS - 1000, expiresAtMs: NOW_MS + 1000 });
    const expectedPieces = listFashionPieces(ctx.db.raw, userId, id);

    ctx.setNow(NOW_MS + 999);
    const beforeExpiryRes = await send(ctx.app, 'GET', `/api/v1/characters/${id}/maps/home`, undefined, { cookie: alice, headers: guard1 });
    expect(beforeExpiryRes.statusCode).toBe(200);
    const beforeExpiry = beforeExpiryRes.json<GetCharacterMapResult>();
    expect(beforeExpiry.view.inventory.fashionPieces).toEqual(expectedPieces);
    expect(beforeExpiry.view.inventory.fashionNpcProofs).toHaveLength(1);

    // 到点即过期：当前地图、变更、动作差量、切图与重开都不再返回证明，但作品集仍在
    ctx.setNow(NOW_MS + 1000);
    const afterExpiryMap = await send(ctx.app, 'GET', `/api/v1/characters/${id}/maps/home`, undefined, { cookie: alice, headers: guard1 });
    expect(afterExpiryMap.statusCode).toBe(200);
    const mapExpired = afterExpiryMap.json<GetCharacterMapResult>();
    expect(mapExpired.view.inventory.fashionPieces).toEqual(expectedPieces);
    expect(mapExpired.view.inventory.fashionNpcProofs).toEqual([]);

    const changesRes = await send(
      ctx.app,
      'GET',
      `/api/v1/characters/${id}/changes?knownVersion=0&domains=core`,
      undefined,
      { cookie: alice, headers: guard1 },
    );
    expect(changesRes.statusCode).toBe(200);
    const coreChange = changesRes.json<GetCharacterChangesResult>().changed.find((part) => part.domainKey === 'core')!;
    expect(coreChange.view.inventory?.fashionPieces).toEqual(expectedPieces);
    expect(coreChange.view.inventory?.fashionNpcProofs).toEqual([]);

    const actionRes = await send(
      ctx.app,
      'POST',
      `/api/v1/characters/${id}/actions`,
      {
        sessionId: s1,
        writerEpoch: 1,
        dataEpoch: 1,
        version: 1,
        batchId: 'batch_view_expired_1',
        actions: [{ opId: 'op_view_expired_1', sequence: 1, mapId: 'home', dependsOn: [], action: { type: 'finishTutorial' } }],
      },
      { cookie: alice, headers: guard1 },
    );
    expect(actionRes.statusCode).toBe(200);
    const acted = actionRes.json<SubmitActionsResult>();
    expect(acted).toMatchObject({ version: 2, dataEpoch: 1 });
    const coreActionDelta = acted.delta.domains.find((part) => part.domainKey === 'core')!;
    expect(coreActionDelta.view.inventory?.fashionPieces).toEqual(expectedPieces);
    expect(coreActionDelta.view.inventory?.fashionNpcProofs).toEqual([]);

    const townRes = await send(ctx.app, 'GET', `/api/v1/characters/${id}/maps/town`, undefined, { cookie: alice, headers: guard1 });
    expect(townRes.statusCode).toBe(200);
    const town = townRes.json<GetCharacterMapResult>();
    const transitionBody = {
      transitionId: 'tr_view_expired_1',
      sessionId: s1,
      writerEpoch: 1,
      dataEpoch: 1,
      version: 2,
      fromMapId: 'home',
      toMapId: 'town',
      portalId: 'home_front_door',
      prepTicket: town.prepTicket,
    };
    const transitionRes = await send(ctx.app, 'POST', `/api/v1/characters/${id}/transition`, transitionBody, { cookie: alice, headers: guard1 });
    expect(transitionRes.statusCode).toBe(200);
    const transitioned = transitionRes.json<TransitionResult>();
    expect(transitioned).toMatchObject({ version: 3, dataEpoch: 1, mapId: 'town', replayed: false });
    expect(transitioned.view.inventory.fashionPieces).toEqual(expectedPieces);
    expect(transitioned.view.inventory.fashionNpcProofs).toEqual([]);
    const coreTransitionDelta = transitioned.delta.domains.find((part) => part.domainKey === 'core')!;
    expect(coreTransitionDelta.view.inventory?.fashionPieces).toEqual(expectedPieces);
    expect(coreTransitionDelta.view.inventory?.fashionNpcProofs).toEqual([]);

    // 切图重放也按当前服务器时间补全，不返回已过期证明
    const replayRes = await send(ctx.app, 'POST', `/api/v1/characters/${id}/transition`, transitionBody, { cookie: alice, headers: guard1 });
    expect(replayRes.statusCode).toBe(200);
    const replayed = replayRes.json<TransitionResult>();
    expect(replayed).toMatchObject({ version: 3, dataEpoch: 1, mapId: 'town', replayed: true });
    expect(replayed.view.inventory.fashionPieces).toEqual(expectedPieces);
    expect(replayed.view.inventory.fashionNpcProofs).toEqual([]);
    const coreReplayDelta = replayed.delta.domains.find((part) => part.domainKey === 'core')!;
    expect(coreReplayDelta.view.inventory?.fashionPieces).toEqual(expectedPieces);
    expect(coreReplayDelta.view.inventory?.fashionNpcProofs).toEqual([]);

    const reopenedExpired = await send(ctx.app, 'POST', `/api/v1/characters/${id}/open`, { sessionId: s1 }, { cookie: alice });
    expect(reopenedExpired.statusCode).toBe(200);
    const reopenedBody = reopenedExpired.json<OpenCharacterResult>();
    expect(reopenedBody).toMatchObject({ writerEpoch: 1, dataEpoch: 1, version: 3 });
    expect(reopenedBody.view.inventory.fashionPieces).toEqual(expectedPieces);
    expect(reopenedBody.view.inventory.fashionNpcProofs).toEqual([]);

    const settledHead = headFields(readHead(ctx.db, userId, id)!);
    expect(settledHead).toEqual({
      map_id: 'town', version: 3, data_epoch: 1, writer_epoch: 1, writer_session_id: s1,
    });

    // 第二标签页必须明确接管；未接管不改变任何版本/代次/会话
    const needTakeover = await send(ctx.app, 'POST', `/api/v1/characters/${id}/open`, { sessionId: s2 }, { cookie: alice });
    expect(needTakeover.statusCode).toBe(409);
    expect(errorOf(needTakeover.body).code).toBe('TAKEOVER_REQUIRED');
    expect(headFields(readHead(ctx.db, userId, id)!)).toEqual(settledHead);

    const taken = await send(
      ctx.app,
      'POST',
      `/api/v1/characters/${id}/open`,
      { sessionId: s2, takeover: true },
      { cookie: alice },
    );
    expect(taken.statusCode).toBe(200);
    const takenBody = taken.json<OpenCharacterResult>();
    expect(takenBody).toMatchObject({ sessionId: s2, writerEpoch: 2, dataEpoch: 1, version: 3, mapId: 'town' });
    expect(takenBody.view.inventory.fashionPieces).toEqual(expectedPieces);
    expect(takenBody.view.inventory.fashionNpcProofs).toEqual([]);
    expect(headFields(readHead(ctx.db, userId, id)!)).toEqual({
      map_id: 'town', version: 3, data_epoch: 1, writer_epoch: 2, writer_session_id: s2,
    });

    // 旧写入会话头/主体读取与写入都被拒绝，不泄出投影
    const staleChanges = await send(
      ctx.app,
      'GET',
      `/api/v1/characters/${id}/changes?knownVersion=0`,
      undefined,
      { cookie: alice, headers: guard1 },
    );
    expect(staleChanges.statusCode).toBe(409);
    expect(errorOf(staleChanges.body).code).toBe('WRITER_EPOCH_STALE');
    expect(staleChanges.body).not.toContain('p_sess_1');
    expect(staleChanges.body).not.toContain('fashionPieces');

    const staleAction = await send(
      ctx.app,
      'POST',
      `/api/v1/characters/${id}/actions`,
      {
        sessionId: s1,
        writerEpoch: 1,
        dataEpoch: 1,
        version: 3,
        batchId: 'batch_view_stale_1',
        actions: [{ opId: 'op_view_stale_1', sequence: 1, mapId: 'town', dependsOn: [], action: { type: 'finishTutorial' } }],
      },
      { cookie: alice, headers: guard1 },
    );
    expect(staleAction.statusCode).toBe(409);
    expect(errorOf(staleAction.body).code).toBe('WRITER_EPOCH_STALE');
    expect(staleAction.body).not.toContain('fashionPieces');

    // 当前会话也严格校验版本 / 数据代次 / 写入代次
    const wrongVersion = await send(
      ctx.app,
      'POST',
      `/api/v1/characters/${id}/actions`,
      {
        sessionId: s2,
        writerEpoch: 2,
        dataEpoch: 1,
        version: 1,
        batchId: 'batch_view_wrong_version',
        actions: [{ opId: 'op_view_wrong_version_1', sequence: 1, mapId: 'town', dependsOn: [], action: { type: 'finishTutorial' } }],
      },
      { cookie: alice, headers: businessHeaders(s2, 2, 1) },
    );
    expect(wrongVersion.statusCode).toBe(409);
    expect(errorOf(wrongVersion.body).code).toBe('VERSION_CONFLICT');

    const wrongEpoch = await send(
      ctx.app,
      'POST',
      `/api/v1/characters/${id}/actions`,
      {
        sessionId: s2,
        writerEpoch: 2,
        dataEpoch: 9,
        version: 3,
        batchId: 'batch_view_wrong_epoch',
        actions: [{ opId: 'op_view_wrong_epoch_1', sequence: 1, mapId: 'town', dependsOn: [], action: { type: 'finishTutorial' } }],
      },
      { cookie: alice, headers: businessHeaders(s2, 2, 9) },
    );
    expect(wrongEpoch.statusCode).toBe(409);
    expect(errorOf(wrongEpoch.body).code).toBe('DATA_EPOCH_STALE');

    const wrongWriter = await send(
      ctx.app,
      'POST',
      `/api/v1/characters/${id}/actions`,
      {
        sessionId: s2,
        writerEpoch: 9,
        dataEpoch: 1,
        version: 3,
        batchId: 'batch_view_wrong_writer',
        actions: [{ opId: 'op_view_wrong_writer_1', sequence: 1, mapId: 'town', dependsOn: [], action: { type: 'finishTutorial' } }],
      },
      { cookie: alice, headers: businessHeaders(s2, 9, 1) },
    );
    expect(wrongWriter.statusCode).toBe(409);
    expect(errorOf(wrongWriter.body).code).toBe('WRITER_EPOCH_STALE');
    expect(headFields(readHead(ctx.db, userId, id)!)).toEqual({
      map_id: 'town', version: 3, data_epoch: 1, writer_epoch: 2, writer_session_id: s2,
    });

    // 其他账号看不到该角色的任何投影
    const bob = await register(ctx.app, 'view_session_bob');
    const bobOpen = await send(ctx.app, 'POST', `/api/v1/characters/${id}/open`, { sessionId: 'sess_view_bob_a' }, { cookie: bob });
    expect(bobOpen.statusCode).toBe(404);
    expect(errorOf(bobOpen.body).code).toBe('NOT_FOUND');
    const bobMap = await send(ctx.app, 'GET', `/api/v1/characters/${id}/maps/home`, undefined, { cookie: bob });
    expect(bobMap.statusCode).toBe(404);
    expect(bobMap.body).not.toContain('p_sess_1');
    const bobChanges = await send(ctx.app, 'GET', `/api/v1/characters/${id}/changes?knownVersion=0`, undefined, { cookie: bob });
    expect(bobChanges.statusCode).toBe(404);
    expect(bobChanges.body).not.toContain('p_sess_1');

    // 关闭只释放当前代次；关闭后旧代次不可写，重开同一标签页推进写入代次但不动版本/数据代次
    const closed = await send(ctx.app, 'POST', `/api/v1/characters/${id}/close`, { sessionId: s2, writerEpoch: 2 }, { cookie: alice, headers: businessHeaders(s2, 2, 1) });
    expect(closed.statusCode).toBe(200);
    expect(closed.json()).toEqual({ closed: true, sessionId: s2 });
    expect(headFields(readHead(ctx.db, userId, id)!)).toEqual({
      map_id: 'town', version: 3, data_epoch: 1, writer_epoch: 2, writer_session_id: null,
    });
    const afterClose = await send(
      ctx.app,
      'POST',
      `/api/v1/characters/${id}/actions`,
      {
        sessionId: s2,
        writerEpoch: 2,
        dataEpoch: 1,
        version: 3,
        batchId: 'batch_view_after_close',
        actions: [{ opId: 'op_view_after_close_1', sequence: 1, mapId: 'town', dependsOn: [], action: { type: 'finishTutorial' } }],
      },
      { cookie: alice, headers: businessHeaders(s2, 2, 1) },
    );
    expect(afterClose.statusCode).toBe(409);
    expect(errorOf(afterClose.body).code).toBe('WRITER_EPOCH_STALE');
    const reopenSameTab = await send(ctx.app, 'POST', `/api/v1/characters/${id}/open`, { sessionId: s2 }, { cookie: alice });
    expect(reopenSameTab.statusCode).toBe(200);
    const reopened = reopenSameTab.json<OpenCharacterResult>();
    expect(reopened).toMatchObject({ sessionId: s2, writerEpoch: 3, dataEpoch: 1, version: 3, mapId: 'town' });
    expect(reopened.view.inventory.fashionPieces).toEqual(expectedPieces);
    expect(reopened.view.inventory.fashionNpcProofs).toEqual([]);
  });

  it('Plan69 已移除普通整档上传：PUT /saves 为 404 NOT_FOUND；当前动作接口拒绝注入时尚投影字段且不改权威状态', async () => {
    ctx = await makeHarness();
    const cookie = await register(ctx.app, 'view_put_user');
    const id = 'char_view_put';
    await createCharacter(ctx.app, cookie, id);
    const userId = userIdByUsername(ctx.db, 'view_put_user');
    const s1 = 'sess_view_inject_a';
    const guard = businessHeaders(s1, 1, 1);
    const openedRes = await send(ctx.app, 'POST', `/api/v1/characters/${id}/open`, { sessionId: s1 }, { cookie });
    expect(openedRes.statusCode).toBe(200);
    expect(openedRes.json<OpenCharacterResult>()).toMatchObject({
      sessionId: s1, writerEpoch: 1, dataEpoch: 1, version: 1, mapId: 'home',
    });

    const beforeHead = headFields(readHead(ctx.db, userId, id)!);
    const beforeDomains = domainVersions(ctx.db, id);
    const beforeStored = storedBundleJson(ctx.db, id);
    const countFashionRows = () => {
      const pieces = ctx!.db.raw
        .prepare('SELECT COUNT(*) AS n FROM fashion_pieces WHERE user_id = ? AND character_id = ?')
        .get(userId, id) as { n: number } | undefined;
      const proofs = ctx!.db.raw
        .prepare('SELECT COUNT(*) AS n FROM fashion_npc_proofs WHERE user_id = ? AND character_id = ?')
        .get(userId, id) as { n: number } | undefined;
      return { pieces: Number(pieces?.n ?? 0), proofs: Number(proofs?.n ?? 0) };
    };
    expect(countFashionRows()).toEqual({ pieces: 0, proofs: 0 });

    // 旧普通整档上传路由已不在当前应用中：伪造投影字段和合法整档都按当前实际响应 404 NOT_FOUND 拒绝
    const forgedPiece = makePiece(id, 'p_forged_put', { createdAt: NOW_MS });
    const forgedProof = {
      characterId: id,
      npcId: 'chloe',
      role: 'boutique_designer',
      jobId: 'btj_forged_put',
      look: { kind: 'designer', design: { ...DESIGNER_DESIGN }, summary: '伪造' },
      createdAtMs: NOW_MS,
      expiresAtMs: NOW_MS + 24 * 3600_000,
    };
    const forgedBundle = makeBundle(id, (profile: any) => {
      profile.inventory.fashionPieces = [forgedPiece];
      profile.inventory.fashionNpcProofs = [forgedProof];
    });
    const uploads = [
      ['伪造投影字段', forgedBundle, 'req_view_put_0001'],
      ['合法整档', makeBundle(id), 'req_view_put_0002'],
    ] as const;
    for (const [label, bundle, requestId] of uploads) {
      const rejected = await send(
        ctx.app,
        'PUT',
        `/api/v1/saves/${id}`,
        { requestId, expectedServerRevision: null, bundle },
        { cookie },
      );
      expect(rejected.statusCode, label).toBe(404);
      expect(rejected.json(), label).toEqual({ error: { code: 'NOT_FOUND', message: '接口不存在' } });
    }
    const saveRequests = ctx.db.raw
      .prepare("SELECT COUNT(*) AS n FROM save_requests WHERE user_id = ? AND character_id = ? AND request_id IN ('req_view_put_0001', 'req_view_put_0002')")
      .get(userId, id) as { n: number } | undefined;
    expect(Number(saveRequests?.n ?? 0)).toBe(0);
    expect(headFields(readHead(ctx.db, userId, id)!)).toEqual(beforeHead);
    expect(domainVersions(ctx.db, id)).toEqual(beforeDomains);
    expect(storedBundleJson(ctx.db, id)).toEqual(beforeStored);
    expect(countFashionRows()).toEqual({ pieces: 0, proofs: 0 });

    // 普通注册账号的当前写入会话（非 GM/管理接口）提交真实动作：顶层注入投影集合作为禁止字段逐项拒绝
    const injectRes = await send(
      ctx.app,
      'POST',
      `/api/v1/characters/${id}/actions`,
      {
        sessionId: s1,
        writerEpoch: 1,
        dataEpoch: 1,
        version: 1,
        batchId: 'batch_view_inject_1',
        actions: [
          {
            opId: 'op_view_inject_pieces_1', sequence: 1, mapId: 'home', dependsOn: [],
            action: { type: 'setOutfit', subject: 'self', outfit: {}, fashionPieces: [forgedPiece] },
          },
          {
            opId: 'op_view_inject_proofs_1', sequence: 2, mapId: 'home', dependsOn: [],
            action: { type: 'finishTutorial', fashionNpcProofs: [forgedProof] },
          },
          {
            opId: 'op_view_inject_both_1', sequence: 3, mapId: 'home', dependsOn: [],
            action: { type: 'finishTutorial', fashionPieces: [forgedPiece], fashionNpcProofs: [forgedProof] },
          },
        ],
      },
      { cookie, headers: guard },
    );
    expect(injectRes.statusCode).toBe(200);
    const injected = injectRes.json<SubmitActionsResult>();
    expect(injected).toMatchObject({ version: 1, dataEpoch: 1, mapId: 'home' });
    expect(injected.results).toEqual([
      { opId: 'op_view_inject_pieces_1', status: 'rejected', reason: 'invalid_action' },
      { opId: 'op_view_inject_proofs_1', status: 'rejected', reason: 'invalid_action' },
      { opId: 'op_view_inject_both_1', status: 'rejected', reason: 'invalid_action' },
    ]);
    expect(injected.delta).toEqual({ version: 1, dataEpoch: 1, mapId: 'home', domains: [] });
    const receipts = ctx.db.raw
      .prepare('SELECT op_id, status, reason FROM action_receipts WHERE user_id = ? AND character_id = ? AND data_epoch = 1 ORDER BY op_id')
      .all(userId, id);
    expect(receipts).toEqual([
      { op_id: 'op_view_inject_both_1', status: 'rejected', reason: 'invalid_action' },
      { op_id: 'op_view_inject_pieces_1', status: 'rejected', reason: 'invalid_action' },
      { op_id: 'op_view_inject_proofs_1', status: 'rejected', reason: 'invalid_action' },
    ]);
    expect(headFields(readHead(ctx.db, userId, id)!)).toEqual(beforeHead);
    expect(domainVersions(ctx.db, id)).toEqual(beforeDomains);
    expect(storedBundleJson(ctx.db, id)).toEqual(beforeStored);
    expect(countFashionRows()).toEqual({ pieces: 0, proofs: 0 });
  });

  it('真实动作接口按当前账号权威作品表校验 setOutfit：合法本人作品可穿，错槽/外账号/伪造引用被拒绝且不改档', async () => {
    ctx = await makeHarness();
    const cookie = await register(ctx.app, 'view_outfit_user');
    const id = 'char_view_outfit';
    await createCharacter(ctx.app, cookie, id);
    const userId = userIdByUsername(ctx.db, 'view_outfit_user');
    const otherUserId = 'user_view_outfit_other';
    const s1 = 'sess_view_outfit_a';
    const guard = businessHeaders(s1, 1, 1);
    const openedRes = await send(ctx.app, 'POST', `/api/v1/characters/${id}/open`, { sessionId: s1 }, { cookie });
    expect(openedRes.statusCode).toBe(200);
    expect(openedRes.json<OpenCharacterResult>()).toMatchObject({
      sessionId: s1, writerEpoch: 1, dataEpoch: 1, version: 1, mapId: 'home',
    });

    // 权威表：本人合法 D01 裙；另一账号下同 character_id 的裙子不属于本人；ownerId 不匹配的损坏行应被忽略
    const ownedPiece = seedPiece(ctx.db, userId, makePiece(id, 'p_outfit_owned', { createdAt: NOW_MS - 2000 }));
    const foreignPiece = seedPiece(ctx.db, otherUserId, makePiece(id, 'p_outfit_foreign', { createdAt: NOW_MS - 1000 }));
    const counterfeitPiece = makePiece('char_outfit_not_owner', 'p_outfit_counterfeit', { createdAt: NOW_MS });
    ctx.db.raw
      .prepare(
        `INSERT INTO fashion_pieces (piece_id, user_id, character_id, operation_id, draft_id, created_at, piece_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        counterfeitPiece.pieceId,
        userId,
        id,
        counterfeitPiece.operationId,
        `draft_${counterfeitPiece.pieceId}`,
        counterfeitPiece.createdAt,
        JSON.stringify(counterfeitPiece),
      );
    const ownedRef = `fashion_${ownedPiece.pieceId}`;
    const foreignRef = `fashion_${foreignPiece.pieceId}`;
    const counterfeitRef = `fashion_${counterfeitPiece.pieceId}`;

    // 合法本人作品经真实 /actions 端点换上：派生投影只含当前账号有效作品
    const okRes = await send(
      ctx.app,
      'POST',
      `/api/v1/characters/${id}/actions`,
      {
        sessionId: s1,
        writerEpoch: 1,
        dataEpoch: 1,
        version: 1,
        batchId: 'batch_view_outfit_ok_1',
        actions: [{
          opId: 'op_view_outfit_ok_1', sequence: 1, mapId: 'home', dependsOn: [],
          action: { type: 'setOutfit', subject: 'self', outfit: { dress: ownedRef } },
        }],
      },
      { cookie, headers: guard },
    );
    expect(okRes.statusCode).toBe(200);
    const acted = okRes.json<SubmitActionsResult>();
    expect(acted).toMatchObject({ version: 2, dataEpoch: 1, mapId: 'home' });
    expect(acted.results).toEqual([{ opId: 'op_view_outfit_ok_1', status: 'applied', version: 2 }]);
    const coreDelta = acted.delta.domains.find((part) => part.domainKey === 'core')!;
    expect(coreDelta.view.inventory?.fashionPieces).toEqual([ownedPiece]);
    expect(coreDelta.view.inventory?.fashionNpcProofs).toEqual([]);
    expect(((coreDelta.view.profile as Record<string, unknown>).outfit as Record<string, string>).dress).toBe(ownedRef);

    const mapRes = await send(ctx.app, 'GET', `/api/v1/characters/${id}/maps/home`, undefined, { cookie, headers: guard });
    expect(mapRes.statusCode).toBe(200);
    const map = mapRes.json<GetCharacterMapResult>();
    expect(map).toMatchObject({ version: 2, dataEpoch: 1 });
    expect((map.view.profile.outfit as Record<string, string>).dress).toBe(ownedRef);
    expect(map.view.inventory.fashionPieces).toEqual([ownedPiece]);
    expect(map.view.inventory.fashionNpcProofs).toEqual([]);

    const settledHead = headFields(readHead(ctx.db, userId, id)!);
    const settledDomains = domainVersions(ctx.db, id);
    const settledStored = storedBundleJson(ctx.db, id);
    const countFashionRows = () => {
      const pieces = ctx!.db.raw
        .prepare('SELECT COUNT(*) AS n FROM fashion_pieces WHERE user_id = ? AND character_id = ?')
        .get(userId, id) as { n: number } | undefined;
      const proofs = ctx!.db.raw
        .prepare('SELECT COUNT(*) AS n FROM fashion_npc_proofs WHERE user_id = ? AND character_id = ?')
        .get(userId, id) as { n: number } | undefined;
      return { pieces: Number(pieces?.n ?? 0), proofs: Number(proofs?.n ?? 0) };
    };
    const settledFashionRows = countFashionRows();
    expect(settledFashionRows).toEqual({ pieces: 2, proofs: 0 });
    expect(settledStored.core).toContain(ownedRef);
    expect(settledStored.core).not.toContain('fashionPieces');
    expect(settledStored.core).not.toContain('fashionNpcProofs');
    expect(settledStored.mirror ?? '').not.toContain('fashionPieces');
    expect(settledStored.mirror ?? '').not.toContain('fashionNpcProofs');
    for (const json of settledStored.allDomains) {
      expect(json).not.toContain('fashionPieces');
      expect(json).not.toContain('fashionNpcProofs');
    }

    // 错槽、外账号、伪造作品行与从未签发的引用均被真实动作端点拒绝，不推进版本也不改任何存档/权威表
    const badRes = await send(
      ctx.app,
      'POST',
      `/api/v1/characters/${id}/actions`,
      {
        sessionId: s1,
        writerEpoch: 1,
        dataEpoch: 1,
        version: 2,
        batchId: 'batch_view_outfit_bad_1',
        actions: [
          {
            opId: 'op_view_outfit_wrong_slot', sequence: 1, mapId: 'home', dependsOn: [],
            action: { type: 'setOutfit', subject: 'self', outfit: { top: ownedRef } },
          },
          {
            opId: 'op_view_outfit_foreign', sequence: 2, mapId: 'home', dependsOn: [],
            action: { type: 'setOutfit', subject: 'self', outfit: { dress: foreignRef } },
          },
          {
            opId: 'op_view_outfit_counterfeit', sequence: 3, mapId: 'home', dependsOn: [],
            action: { type: 'setOutfit', subject: 'self', outfit: { dress: counterfeitRef } },
          },
          {
            opId: 'op_view_outfit_missing', sequence: 4, mapId: 'home', dependsOn: [],
            action: { type: 'setOutfit', subject: 'self', outfit: { dress: 'fashion_p_never_issued' } },
          },
        ],
      },
      { cookie, headers: guard },
    );
    expect(badRes.statusCode).toBe(200);
    const rejected = badRes.json<SubmitActionsResult>();
    expect(rejected).toMatchObject({ version: 2, dataEpoch: 1, mapId: 'home' });
    expect(rejected.results).toEqual([
      { opId: 'op_view_outfit_wrong_slot', status: 'rejected', reason: 'invalid_action' },
      { opId: 'op_view_outfit_foreign', status: 'rejected', reason: 'not_owned' },
      { opId: 'op_view_outfit_counterfeit', status: 'rejected', reason: 'not_owned' },
      { opId: 'op_view_outfit_missing', status: 'rejected', reason: 'not_owned' },
    ]);
    expect(rejected.delta).toEqual({ version: 2, dataEpoch: 1, mapId: 'home', domains: [] });
    expect(headFields(readHead(ctx.db, userId, id)!)).toEqual(settledHead);
    expect(domainVersions(ctx.db, id)).toEqual(settledDomains);
    expect(storedBundleJson(ctx.db, id)).toEqual(settledStored);
    expect(countFashionRows()).toEqual(settledFashionRows);
  });
});
