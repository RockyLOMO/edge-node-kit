/**
 * 70 号 T1：真实切图经共享任务引擎记录到访并结算（Fastify + SQLite 临时库）。
 *
 * - 唯一到访入口在切图事务内调用 applyEvent('visit') 与 settle：只计一次、保留 1e9 上限；
 * - 访问星光时尚馆推进 story_new_home_dress 的到访步骤；面包店与时尚馆都访问后解锁花园；
 * - 待结算奖励只在真实生效的切图发一次，重放、被拒切图与客户端伪造字段不改存档。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  GetCharacterMapResult,
  OpenCharacterResult,
  TransitionResult,
} from '../../../shared/save/playProtocol.ts';
import { validateSaveBundle } from '../../../shared/save/save-schema.ts';
import { buildApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';
import { openDb, type Db } from '../../src/db.ts';
import { loadBundle, readHead, writeCharacterBundleInTx } from '../../src/save/domainStore.ts';
import type { PlayBundleRoot } from '../../src/save/projection.ts';
import { gameContent, type GameContent } from '../../src/save/progress/content.ts';
import { startQuestInternal } from '../../src/save/progress/quests.ts';
import { errorOf, send, sessionCookieOf } from '../helpers.ts';

const API = '/api/v1';
const WIDE = {
  registerPerHour: 1000,
  loginPerQuarterHour: 1000,
  loginFailuresPerQuarterHour: 1000,
  takeoverPerQuarterHour: 1000,
};
const PASSWORD = 'correct horse battery';
const NOW_MS = 1_800_000_000_000;

interface Harness {
  app: FastifyInstance;
  db: Db;
  dir: string;
  cleanup(): Promise<void>;
}

interface Seeded {
  cookie: string;
  userId: string;
  id: string;
  sessionId: string;
  writerEpoch: number;
  dataEpoch: number;
  guard: Record<string, string>;
  version: number;
}

interface TransitionOpts {
  version: number;
  transitionId: string;
  fromMapId: string;
  toMapId: string;
  portalId: string;
  prepTicket: string;
  extra?: Record<string, unknown>;
}

let ctx: Harness | null = null;
let seq = 0;

afterEach(async () => {
  await ctx?.cleanup();
  ctx = null;
});

async function makeHarness(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'dreamtown-boutique-visit-'));
  const base = loadConfig({ PORT: '0', DATA_DIR: dir, STATIC_DIR: '0', LOG_LEVEL: 'silent' });
  const config = { ...base, ...WIDE };
  const db = openDb(config.dbFile);
  const app = await buildApp({ config, db, nowMs: () => NOW_MS });
  await app.ready();
  return {
    app,
    db,
    dir,
    async cleanup() {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function pbOf(h: Harness, s: Seeded): Record<string, any> {
  return loadBundle(h.db, s.userId, s.id).profiles[0] as Record<string, any>;
}

async function seedCharacter(
  h: Harness,
  opts: { lastScene?: string; mutate?: (pb: Record<string, any>, content: GameContent) => void } = {},
): Promise<Seeded> {
  const index = ++seq;
  const username = `visit_user_${index}`;
  const id = `char_visit_${index}`;
  const reg = await send(h.app, 'POST', `${API}/auth/register`, { username, password: PASSWORD });
  expect(reg.statusCode, reg.body).toBe(201);
  const cookie = sessionCookieOf(reg.headers['set-cookie']);
  const created = await send(
    h.app,
    'POST',
    `${API}/characters`,
    {
      characterId: id,
      nickname: '小莓',
      appearance: { skin: 'peach', eyes: 'violet' },
      pet: { kind: 'cat', name: '布丁' },
    },
    { cookie },
  );
  expect(created.statusCode, created.body).toBe(200);
  const owner = h.db.raw
    .prepare('SELECT id FROM users WHERE username_normalized = ?')
    .get(username) as { id: string } | undefined;
  if (!owner) throw new Error('missing seeded user');
  const userId = owner.id;

  const bundle = loadBundle(h.db, userId, id) as PlayBundleRoot;
  const pb = bundle.profiles[0] as Record<string, any>;
  if (opts.lastScene) pb.profile.lastScene = opts.lastScene;
  opts.mutate?.(pb, gameContent());
  const validation = validateSaveBundle(bundle);
  expect(validation.ok, validation.ok ? '' : validation.errors.join('; ')).toBe(true);

  const head = readHead(h.db, userId, id);
  if (!head) throw new Error('missing seeded head');
  h.db.tx(() =>
    writeCharacterBundleInTx(h.db, userId, id, bundle, {
      version: head.version + 1,
      dataEpoch: head.data_epoch,
      nowIso: new Date(NOW_MS).toISOString(),
    }),
  );

  const sessionId = `sess_visit_${index}_a`;
  const openRes = await send(h.app, 'POST', `${API}/characters/${id}/open`, { sessionId }, { cookie });
  expect(openRes.statusCode, openRes.body).toBe(200);
  const opened = openRes.json<OpenCharacterResult>();
  expect(opened.mapId).toBe(opts.lastScene ?? 'home');
  return {
    cookie,
    userId,
    id,
    sessionId,
    writerEpoch: opened.writerEpoch,
    dataEpoch: opened.dataEpoch,
    guard: {
      'x-play-session': sessionId,
      'x-writer-epoch': String(opened.writerEpoch),
      'x-data-epoch': String(opened.dataEpoch),
    },
    version: opened.version,
  };
}

async function ticketFor(h: Harness, s: Seeded, mapId: string): Promise<string> {
  const res = await send(h.app, 'GET', `${API}/characters/${s.id}/maps/${mapId}`, undefined, {
    cookie: s.cookie,
    headers: s.guard,
  });
  expect(res.statusCode, res.body).toBe(200);
  const ticket = res.json<GetCharacterMapResult>().prepTicket;
  expect(ticket).toMatch(/^pt_/);
  return ticket!;
}

function transitionPayload(s: Seeded, opts: TransitionOpts): Record<string, unknown> {
  return {
    transitionId: opts.transitionId,
    sessionId: s.sessionId,
    writerEpoch: s.writerEpoch,
    dataEpoch: s.dataEpoch,
    version: opts.version,
    fromMapId: opts.fromMapId,
    toMapId: opts.toMapId,
    portalId: opts.portalId,
    prepTicket: opts.prepTicket,
    ...(opts.extra ?? {}),
  };
}

async function postTransition(h: Harness, s: Seeded, payload: Record<string, unknown>) {
  return send(h.app, 'POST', `${API}/characters/${s.id}/transition`, payload, {
    cookie: s.cookie,
    headers: s.guard,
  });
}

async function travel(
  h: Harness,
  s: Seeded,
  opts: { transitionId: string; fromMapId: string; toMapId: string; portalId: string },
): Promise<TransitionResult> {
  const prepTicket = await ticketFor(h, s, opts.toMapId);
  const res = await postTransition(
    h,
    s,
    transitionPayload(s, { ...opts, version: s.version, prepTicket }),
  );
  expect(res.statusCode, res.body).toBe(200);
  const body = res.json<TransitionResult>();
  expect(body).toMatchObject({
    applied: true,
    replayed: false,
    fromMapId: opts.fromMapId,
    mapId: opts.toMapId,
    version: s.version + 1,
  });
  s.version = body.version;
  return body;
}

describe('70 号 T1 切图到访与任务结算', () => {
  it('访问时尚馆只计一次到访并推进 story_new_home_dress，不提前发奖也不改库存', async () => {
    ctx = await makeHarness();
    let questId = '';
    const s = await seedCharacter(ctx, {
      lastScene: 'town',
      mutate: (pb, content) => {
        const template = content.templates.get('story_new_home_dress');
        expect(template).toBeDefined();
        const quest = startQuestInternal(pb, template!, 'seed_visit_dress_1', 3, content, NOW_MS);
        expect(quest).toMatchObject({ status: 'active', stepIndex: 3 });
        questId = String(quest.questId);
      },
    });
    const before = pbOf(ctx, s);
    const inventoryBefore = structuredClone(before.inventory);

    const res = await travel(ctx, s, {
      transitionId: 'tr_visit_dress_1',
      fromMapId: 'town',
      toMapId: 'boutique',
      portalId: 'town_to_boutique',
    });
    expect((res.view.progress.visited as Record<string, number>).boutique).toBe(1);
    expect(res.view.quests.find((q) => q.questId === questId)).toMatchObject({
      templateId: 'story_new_home_dress',
      stepIndex: 4,
      status: 'active',
    });

    const after = pbOf(ctx, s);
    expect(after.progress.visited.boutique).toBe(1);
    expect(after.quests.find((q: Record<string, any>) => q.questId === questId)).toMatchObject({
      templateId: 'story_new_home_dress',
      stepIndex: 4,
      status: 'active',
    });
    expect(after.progress.claimedEventIds).not.toContain(`quest:${questId}`);
    expect(after.inventory).toEqual(inventoryBefore);
  });

  it('面包店与时尚馆都访问后才解锁花园，且只解锁一次', async () => {
    ctx = await makeHarness();
    const s = await seedCharacter(ctx, { lastScene: 'town' });

    const bakery = await travel(ctx, s, {
      transitionId: 'tr_visit_bakery_1',
      fromMapId: 'town',
      toMapId: 'bakery',
      portalId: 'town_to_bakery',
    });
    expect((bakery.view.progress.visited as Record<string, number>).bakery).toBe(1);
    expect(bakery.view.progress.unlocks as string[]).not.toContain('garden');

    await travel(ctx, s, {
      transitionId: 'tr_visit_bakery_back_town_1',
      fromMapId: 'bakery',
      toMapId: 'town',
      portalId: 'bakery_exit_door',
    });
    const boutique = await travel(ctx, s, {
      transitionId: 'tr_visit_boutique_after_bakery_1',
      fromMapId: 'town',
      toMapId: 'boutique',
      portalId: 'town_to_boutique',
    });
    const visited = boutique.view.progress.visited as Record<string, number>;
    expect(visited).toMatchObject({ bakery: 1, town: 1, boutique: 1 });
    const unlocks = boutique.view.progress.unlocks as string[];
    expect(unlocks.filter((id) => id === 'garden')).toHaveLength(1);
    expect(pbOf(ctx, s).progress.unlocks).toContain('garden');
  });

  it('到访计数保留 1e9 上限；伪造字段、被拒切图与重放都不再累加', async () => {
    ctx = await makeHarness();
    const s = await seedCharacter(ctx, {
      lastScene: 'town',
      mutate: (pb) => {
        pb.progress.visited = { boutique: 1_000_000_000 };
      },
    });
    const originalVersion = s.version;
    const ticket = await ticketFor(ctx, s, 'boutique');

    const forged = await postTransition(
      ctx,
      s,
      transitionPayload(s, {
        version: originalVersion,
        transitionId: 'tr_visit_cap_forged_1',
        fromMapId: 'town',
        toMapId: 'boutique',
        portalId: 'town_to_boutique',
        prepTicket: ticket,
        extra: {
          event: { type: 'visit', scene: 'boutique' },
          progress: { visited: { boutique: 0 } },
          inventory: { coins: 999_999 },
        },
      }),
    );
    expect(forged.statusCode).toBe(400);
    expect(errorOf(forged.body).code).toBe('VALIDATION_FAILED');
    expect(readHead(ctx.db, s.userId, s.id)!.version).toBe(originalVersion);
    expect(pbOf(ctx, s).progress.visited.boutique).toBe(1_000_000_000);

    const badPortal = await postTransition(
      ctx,
      s,
      transitionPayload(s, {
        version: originalVersion,
        transitionId: 'tr_visit_cap_bad_1',
        fromMapId: 'town',
        toMapId: 'boutique',
        portalId: 'boutique_exit_door',
        prepTicket: ticket,
      }),
    );
    expect(badPortal.statusCode).toBe(409);
    expect(errorOf(badPortal.body).code).toBe('TRANSITION_INVALID');
    expect(readHead(ctx.db, s.userId, s.id)!.version).toBe(originalVersion);
    expect(pbOf(ctx, s).progress.visited.boutique).toBe(1_000_000_000);

    const successBody = transitionPayload(s, {
      version: originalVersion,
      transitionId: 'tr_visit_cap_ok_1',
      fromMapId: 'town',
      toMapId: 'boutique',
      portalId: 'town_to_boutique',
      prepTicket: ticket,
    });
    const okRes = await postTransition(ctx, s, successBody);
    expect(okRes.statusCode, okRes.body).toBe(200);
    const ok = okRes.json<TransitionResult>();
    expect(ok).toMatchObject({ replayed: false, applied: true, version: originalVersion + 1, mapId: 'boutique' });
    expect((ok.view.progress.visited as Record<string, number>).boutique).toBe(1_000_000_000);
    expect(ok.view.progress.unlocks as string[]).not.toContain('garden');
    s.version = ok.version;
    const headAfterOk = readHead(ctx.db, s.userId, s.id)!;
    const storedAfterOk = JSON.stringify(pbOf(ctx, s));

    const replayRes = await postTransition(ctx, s, successBody);
    expect(replayRes.statusCode, replayRes.body).toBe(200);
    const replay = replayRes.json<TransitionResult>();
    expect(replay).toMatchObject({ replayed: true, applied: true, version: ok.version, mapId: 'boutique' });
    expect((replay.view.progress.visited as Record<string, number>).boutique).toBe(1_000_000_000);
    expect(readHead(ctx.db, s.userId, s.id)!.version).toBe(headAfterOk.version);
    expect(JSON.stringify(pbOf(ctx, s))).toBe(storedAfterOk);
  });

  it('待结算心愿只在真实生效切图发一次奖励；被拒切图与重放都不发奖', async () => {
    ctx = await makeHarness();
    let wishQuestId = '';
    const s = await seedCharacter(ctx, {
      lastScene: 'town',
      mutate: (pb, content) => {
        pb.npcs.outfits.anna = { ...structuredClone(pb.profile.outfit), crown: 'crown_bow' };
        const template = content.templates.get('wish_p2_rainy_accessory');
        expect(template).toBeDefined();
        const quest = startQuestInternal(pb, template!, 'seed_visit_reward_1', 0, content, NOW_MS);
        expect(quest.status).toBe('completed');
        wishQuestId = String(quest.questId);
      },
    });
    const before = pbOf(ctx, s);
    const coinsBefore = Number(before.inventory.coins);
    const claimKey = `quest:${wishQuestId}`;
    expect(before.progress.claimedEventIds).not.toContain(claimKey);
    expect(before.quests.find((q: Record<string, any>) => q.questId === wishQuestId)?.status).toBe('completed');

    const originalVersion = s.version;
    const ticket = await ticketFor(ctx, s, 'boutique');
    const rejected = await postTransition(
      ctx,
      s,
      transitionPayload(s, {
        version: originalVersion,
        transitionId: 'tr_visit_reward_bad_1',
        fromMapId: 'town',
        toMapId: 'boutique',
        portalId: 'town_to_boutique',
        prepTicket: 'pt_not_a_real_ticket',
      }),
    );
    expect(rejected.statusCode).toBe(409);
    expect(errorOf(rejected.body).code).toBe('TRANSITION_INVALID');
    const afterRejected = pbOf(ctx, s);
    expect(Number(afterRejected.inventory.coins)).toBe(coinsBefore);
    expect(afterRejected.progress.claimedEventIds).not.toContain(claimKey);
    expect(afterRejected.progress.visited.boutique ?? 0).toBe(0);
    expect(afterRejected.quests.find((q: Record<string, any>) => q.questId === wishQuestId)?.status).toBe('completed');
    expect(readHead(ctx.db, s.userId, s.id)!.version).toBe(originalVersion);

    const successBody = transitionPayload(s, {
      version: originalVersion,
      transitionId: 'tr_visit_reward_ok_1',
      fromMapId: 'town',
      toMapId: 'boutique',
      portalId: 'town_to_boutique',
      prepTicket: ticket,
    });
    const okRes = await postTransition(ctx, s, successBody);
    expect(okRes.statusCode, okRes.body).toBe(200);
    const ok = okRes.json<TransitionResult>();
    expect(ok).toMatchObject({ replayed: false, applied: true, version: originalVersion + 1, mapId: 'boutique' });
    s.version = ok.version;
    const afterOk = pbOf(ctx, s);
    const reward = Number(afterOk.inventory.coins) - coinsBefore;
    expect(reward).toBeGreaterThanOrEqual(5);
    expect(reward).toBeLessThanOrEqual(8);
    expect(afterOk.progress.claimedEventIds).toContain(claimKey);
    expect(afterOk.quests.some((q: Record<string, any>) => q.questId === wishQuestId)).toBe(false);
    expect(afterOk.progress.visited.boutique).toBe(1);
    const headAfterOk = readHead(ctx.db, s.userId, s.id);
    const storedAfterOk = JSON.stringify(afterOk);

    const replayRes = await postTransition(ctx, s, successBody);
    expect(replayRes.statusCode, replayRes.body).toBe(200);
    const replay = replayRes.json<TransitionResult>();
    expect(replay).toMatchObject({ replayed: true, applied: true, version: ok.version, mapId: 'boutique' });
    expect((replay.view.progress.visited as Record<string, number>).boutique).toBe(1);
    expect(Number(replay.view.inventory.coins)).toBe(coinsBefore + reward);
    expect(readHead(ctx.db, s.userId, s.id)).toEqual(headAfterOk);
    expect(JSON.stringify(pbOf(ctx, s))).toBe(storedAfterOk);

    // 离开再回镇也不重复发奖
    await travel(ctx, s, {
      transitionId: 'tr_visit_reward_leave_1',
      fromMapId: 'boutique',
      toMapId: 'town',
      portalId: 'boutique_exit_door',
    });
    expect(Number(pbOf(ctx, s).inventory.coins)).toBe(coinsBefore + reward);
  });
});
