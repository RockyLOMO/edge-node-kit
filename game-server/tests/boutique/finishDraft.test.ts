/**
 * 70 号 T7：fashion_finish 原子清除匹配设计草稿的专项测试。
 *
 * 覆盖：真实经济命令在同一事务内按 draftId 清除并递增草稿版本、重放不重复递增/扣料、
 * 不同项目草稿保留、撤销/拒绝回执不改草稿，以及服务端草稿清理辅助函数的严格边界。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import type { FashionDesign, FashionMaterialId } from '../../../shared/actor/fashionDesign.ts';
import {
  defaultPhysicalInventory,
  deriveHomePantryProjection,
  deriveHomeTreatsProjection,
  equipBagInState,
  STARTER_BACKPACK_ID,
  type PhysicalInventoryState,
} from '../../../shared/inventory/inventory.ts';
import type { FashionDraft } from '../../../shared/save/fashionDraft.ts';
import type {
  GetCharacterMapResult,
  OpenCharacterResult,
  PlayReceiptCancelResult,
} from '../../../shared/save/playProtocol.ts';
import { validateSaveBundle } from '../../../shared/save/save-schema.ts';
import type { EconomyCommandResult } from '../../../shared/protocol.ts';
import { buildApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';
import { openDb, type Db } from '../../src/db.ts';
import {
  loadBundle,
  readHead,
  writeCharacterBundleInTx,
} from '../../src/save/domainStore.ts';
import { clearMatchingFashionDraft } from '../../src/save/fashionDraft.ts';
import type { PlayBundleRoot } from '../../src/save/projection.ts';
import {
  errorOf,
  send,
  sendWithObservedClock,
  sessionCookieOf,
} from '../helpers.ts';

const WIDE = {
  registerPerHour: 1000,
  loginPerQuarterHour: 1000,
  loginFailuresPerQuarterHour: 1000,
  takeoverPerQuarterHour: 1000,
};
const PASSWORD = 'correct horse battery';
// 上海时间 12:00，处于时尚馆默认营业时段内。
const NOW_MS = Date.UTC(2026, 11, 24, 4, 0, 0);
const PLAIN_DESIGN: FashionDesign = {
  cutId: 'D01',
  fabric: 'cotton',
  colorIndex: 0,
  pattern: 0,
  ornament: 0,
  edge: 0,
};
const DEFAULT_SOURCES = [
  { stackId: 'stk_cotton', quantity: 3 },
  { stackId: 'stk_thread', quantity: 1 },
];

interface Harness {
  app: FastifyInstance;
  db: Db;
  dir: string;
  cleanup(): Promise<void>;
}

interface SeededCharacter {
  cookie: string;
  id: string;
  userId: string;
  sessionId: string;
  writerEpoch: number;
  guard: Record<string, string>;
  version: number;
}

interface MaterialSeed {
  stackId: string;
  sku: FashionMaterialId;
  quantity: number;
}

let ctx: Harness | null = null;
let seq = 0;

afterEach(async () => {
  await ctx?.cleanup();
  ctx = null;
});

async function makeHarness(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'dreamtown-finish-draft-'));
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

function makeDraft(id: string, revision: number): FashionDraft {
  return {
    version: 1,
    id,
    mode: 'personal',
    design: { ...PLAIN_DESIGN },
    step: 4,
    wrap: false,
    assisted: [],
    revision,
  };
}

function carriedPhysical(
  characterId: string,
  stacks: readonly MaterialSeed[] = [
    { stackId: 'stk_cotton', sku: 'fabric_cotton', quantity: 6 },
    { stackId: 'stk_thread', sku: 'thread_card', quantity: 2 },
  ],
): PhysicalInventoryState {
  const base = defaultPhysicalInventory(characterId);
  const equipped = equipBagInState(base, STARTER_BACKPACK_ID, 'back');
  if (!equipped.ok) throw new Error('failed to equip starter backpack');
  const next = equipped.next;
  for (const stack of stacks) {
    next.stacks.push({
      stackId: stack.stackId,
      itemKind: 'material',
      sku: stack.sku,
      quantity: stack.quantity,
      ownerId: characterId,
      location: { kind: 'bag', bagId: STARTER_BACKPACK_ID },
    });
  }
  return next;
}

async function seedCharacter(
  h: Harness,
  opts: { draft?: FashionDraft | null; draftRevision?: number; stacks?: readonly MaterialSeed[] } = {},
): Promise<SeededCharacter> {
  const index = ++seq;
  const username = `finish_draft_${index}`;
  const reg = await send(h.app, 'POST', '/api/v1/auth/register', {
    username,
    password: PASSWORD,
  });
  expect(reg.statusCode, reg.body).toBe(201);
  const cookie = sessionCookieOf(reg.headers['set-cookie']);

  const id = `char_finish_${index}`;
  const created = await send(h.app, 'POST', '/api/v1/characters', {
    characterId: id,
    nickname: '小莓',
    appearance: { skin: 'peach', eyes: 'violet' },
    pet: { kind: 'cat', name: '布丁' },
  }, { cookie });
  expect(created.statusCode, created.body).toBe(200);

  const ownerRow = h.db.raw
    .prepare('SELECT user_id FROM character_heads WHERE character_id = ?')
    .get(id) as { user_id: string } | undefined;
  if (!ownerRow) throw new Error('missing seeded character owner');
  const userId = ownerRow.user_id;

  const bundle = loadBundle(h.db, userId, id) as unknown as PlayBundleRoot;
  const profile = bundle.profiles[0] as { inventory: Record<string, any> };
  const physical = carriedPhysical(id, opts.stacks);
  profile.inventory.physical = physical;
  profile.inventory.pantry = deriveHomePantryProjection(physical);
  profile.inventory.treats = deriveHomeTreatsProjection(physical);
  if (opts.draft !== undefined) {
    profile.inventory.fashionDraft = opts.draft;
    if (opts.draftRevision !== undefined) {
      profile.inventory.fashionDraftRevision = opts.draftRevision;
    } else if (opts.draft !== null) {
      profile.inventory.fashionDraftRevision = opts.draft.revision;
    }
  } else if (opts.draftRevision !== undefined) {
    profile.inventory.fashionDraftRevision = opts.draftRevision;
  }
  const validation = validateSaveBundle(bundle);
  expect(validation.ok, validation.ok ? '' : validation.errors.join('; ')).toBe(true);

  const head = readHead(h.db, userId, id);
  if (!head) throw new Error('missing seeded character head');
  h.db.tx(() => writeCharacterBundleInTx(h.db, userId, id, bundle, {
    version: head.version + 1,
    dataEpoch: head.data_epoch,
  }));

  const sessionId = `sess_finish_${index}`;
  const openedRes = await send(h.app, 'POST', `/api/v1/characters/${id}/open`, { sessionId }, { cookie });
  expect(openedRes.statusCode, openedRes.body).toBe(200);
  const opened = openedRes.json<OpenCharacterResult>();
  return {
    cookie,
    id,
    userId,
    sessionId,
    writerEpoch: opened.writerEpoch,
    guard: {
      'x-play-session': sessionId,
      'x-writer-epoch': String(opened.writerEpoch),
      'x-data-epoch': String(opened.dataEpoch),
    },
    version: opened.version,
  };
}

function storedInventory(h: Harness, seeded: SeededCharacter): Record<string, any> {
  const bundle = loadBundle(h.db, seeded.userId, seeded.id) as unknown as PlayBundleRoot;
  return bundle.profiles[0].inventory as Record<string, any>;
}

function finishRequest(
  h: Harness,
  seeded: SeededCharacter,
  opts: {
    commandId: string;
    draftId: string;
    expectedServerRevision?: number;
    sources?: ReadonlyArray<{ stackId: string; quantity: number }>;
  },
) {
  return sendWithObservedClock(h.app, 'POST', `/api/v1/saves/${seeded.id}/economy/commands`, {
    commandId: opts.commandId,
    expectedServerRevision: opts.expectedServerRevision ?? seeded.version,
    command: {
      kind: 'fashion_finish',
      draftId: opts.draftId,
      design: { ...PLAIN_DESIGN },
      sources: opts.sources ?? DEFAULT_SOURCES,
    },
  }, { cookie: seeded.cookie, headers: seeded.guard });
}

async function mapInventory(h: Harness, seeded: SeededCharacter): Promise<Record<string, any>> {
  const res = await send(
    h.app,
    'GET',
    `/api/v1/characters/${seeded.id}/maps/home`,
    undefined,
    { cookie: seeded.cookie, headers: seeded.guard },
  );
  expect(res.statusCode, res.body).toBe(200);
  return res.json<GetCharacterMapResult>().view.inventory as Record<string, any>;
}

function quantityOf(inventory: Record<string, any>, stackId: string): number {
  const stack = (inventory.physical?.stacks as Array<{ stackId: string; quantity: number }> | undefined)
    ?.find((entry) => entry.stackId === stackId);
  return stack?.quantity ?? 0;
}

describe('70 号 T7 草稿匹配清理辅助函数', () => {
  it('只清合法且 revision 一致的匹配项目；不同项目、损坏草稿和溢出版本一律不改', () => {
    const matching = { inventory: { fashionDraft: makeDraft('draft_a', 3), fashionDraftRevision: 3 } };
    expect(clearMatchingFashionDraft(matching, 'draft_a')).toBe(true);
    expect(matching.inventory).toEqual({ fashionDraft: null, fashionDraftRevision: 4 });

    const different = { inventory: { fashionDraft: makeDraft('draft_b', 4), fashionDraftRevision: 4 } };
    const differentBefore = structuredClone(different);
    expect(clearMatchingFashionDraft(different, 'draft_a')).toBe(false);
    expect(different).toEqual(differentBefore);

    const corrupt = {
      inventory: {
        fashionDraft: { ...makeDraft('draft_a', 3), design: { ...PLAIN_DESIGN, cutId: 'D99' } },
        fashionDraftRevision: 3,
      },
    };
    const corruptBefore = structuredClone(corrupt);
    expect(clearMatchingFashionDraft(corrupt, 'draft_a')).toBe(false);
    expect(corrupt).toEqual(corruptBefore);

    const mismatched = { inventory: { fashionDraft: makeDraft('draft_a', 2), fashionDraftRevision: 3 } };
    const mismatchedBefore = structuredClone(mismatched);
    expect(clearMatchingFashionDraft(mismatched, 'draft_a')).toBe(false);
    expect(mismatched).toEqual(mismatchedBefore);

    const overflow = {
      inventory: {
        fashionDraft: makeDraft('draft_a', Number.MAX_SAFE_INTEGER),
        fashionDraftRevision: Number.MAX_SAFE_INTEGER,
      },
    };
    const overflowBefore = structuredClone(overflow);
    expect(clearMatchingFashionDraft(overflow, 'draft_a')).toBe(false);
    expect(overflow).toEqual(overflowBefore);
  });
});

describe('70 号 T7 材料栈存档校验', () => {
  it('合法随身材料通过；伪造 SKU、错 kind、超量、异主、家中位置和缺引用背包一律拒绝', async () => {
    ctx = await makeHarness();
    const seeded = await seedCharacter(ctx);
    const bundle = structuredClone(loadBundle(ctx.db, seeded.userId, seeded.id)) as unknown as Record<string, any>;
    expect(validateSaveBundle(bundle).ok).toBe(true);

    const accept = (label: string, mutate: (stack: Record<string, any>, physical: Record<string, any>) => void) => {
      const candidate = structuredClone(bundle);
      const physical = candidate.profiles[0].inventory.physical;
      mutate(physical.stacks[0], physical);
      const result = validateSaveBundle(candidate);
      expect(result.ok, `${label}: ${result.ok ? '' : result.errors.join('; ')}`).toBe(true);
    };
    const reject = (label: string, mutate: (stack: Record<string, any>, physical: Record<string, any>) => void) => {
      const candidate = structuredClone(bundle);
      const physical = candidate.profiles[0].inventory.physical;
      mutate(physical.stacks[0], physical);
      const result = validateSaveBundle(candidate);
      expect(result.ok, label).toBe(false);
    };

    accept('手持合法材料', (stack, physical) => {
      stack.location = { kind: 'hand', slot: 'left_hand' };
      physical.hands.left_hand = { kind: 'stack', stackId: stack.stackId };
    });
    accept('领取台合法材料', (stack) => {
      stack.location = { kind: 'pickup_counter', mapId: 'boutique', orderId: 'ord_paid_1' };
    });

    reject('伪造材料 SKU', (stack) => { stack.sku = 'fabric_gold'; });
    reject('材料 SKU 配错 kind', (stack) => { stack.itemKind = 'pantry'; });
    reject('未知 itemKind', (stack) => { stack.itemKind = 'pasta'; });
    reject('超过每格 10 件', (stack) => { stack.quantity = 11; });
    reject('非本人所有', (stack) => { stack.ownerId = 'char_other'; });
    reject('放进家中容器', (stack) => { stack.location = { kind: 'home_container', containerId: 'fridge' }; });
    reject('背包 id 不存在', (stack) => { stack.location = { kind: 'bag', bagId: 'bag_missing' }; });
    reject('手槽缺引用', (stack, physical) => {
      stack.location = { kind: 'hand', slot: 'left_hand' };
      physical.hands.left_hand = null;
    });
    reject('材料带 dishLook', (stack) => {
      stack.dishLook = { workId: 'work_1', look: { plate: 0, pieces: 4, mix: 0, browning: 0, water: 0, points: [{ x: 0, y: 0 }] } };
    });
  });
});

describe('70 号 T7 fashion_finish 原子清草稿', () => {
  it('匹配草稿在同一次成衣事务中清空并仅递增一次；重放不重复递增、扣料或多产', async () => {
    ctx = await makeHarness();
    const seeded = await seedCharacter(ctx, {
      draft: makeDraft('draft_match', 3),
      draftRevision: 3,
    });
    const commandId = 'finish_match_cmd_1';

    const first = await finishRequest(ctx, seeded, { commandId, draftId: 'draft_match' });
    expect(first.statusCode, first.body).toBe(200);
    const body = first.json<EconomyCommandResult>();
    const detail = body.detail as { pieceId?: string; clearedDraftId?: string; reused?: boolean } | undefined;
    expect(body).toMatchObject({ ok: true, replayed: false, commandId });
    expect(detail).toMatchObject({ clearedDraftId: 'draft_match', reused: false });
    expect(body.projection.fashionPieces?.map((piece) => piece.pieceId)).toContain(detail?.pieceId);
    expect(body.projection.fashionDraft).toBeNull();
    expect(body.projection.fashionDraftRevision).toBe(4);

    const afterFirst = storedInventory(ctx, seeded);
    expect(afterFirst.fashionDraft).toBeNull();
    expect(afterFirst.fashionDraftRevision).toBe(4);
    expect(quantityOf(afterFirst, 'stk_cotton')).toBe(3);
    expect(quantityOf(afterFirst, 'stk_thread')).toBe(1);
    expect(validateSaveBundle(loadBundle(ctx.db, seeded.userId, seeded.id)).ok).toBe(true);

    const map = await mapInventory(ctx, seeded);
    expect(map.fashionDraft).toBeNull();
    expect(map.fashionDraftRevision).toBe(4);
    expect(map.fashionPieces).toHaveLength(1);

    // 同一 commandId 重放：返回原回执与投影，不再清草稿、递增 version 或扣料。
    const replay = await finishRequest(ctx, seeded, { commandId, draftId: 'draft_match' });
    expect(replay.statusCode, replay.body).toBe(200);
    const replayBody = replay.json<EconomyCommandResult>();
    expect(replayBody).toMatchObject({
      ok: true,
      replayed: true,
      commandId,
      serverRevision: body.serverRevision,
    });
    expect((replayBody.detail as { pieceId?: string } | undefined)?.pieceId).toBe(detail?.pieceId);
    expect(replayBody.projection.fashionDraft).toBeNull();
    expect(replayBody.projection.fashionDraftRevision).toBe(4);
    expect(storedInventory(ctx, seeded)).toEqual(afterFirst);
    expect((await mapInventory(ctx, seeded)).fashionPieces).toHaveLength(1);
  });

  it('当前保存的是另一个更新项目时只完成成衣，不清新草稿也不递增它的版本', async () => {
    ctx = await makeHarness();
    const newer = makeDraft('draft_newer', 5);
    const seeded = await seedCharacter(ctx, { draft: newer, draftRevision: 5 });

    const res = await finishRequest(ctx, seeded, {
      commandId: 'finish_old_cmd_1',
      draftId: 'draft_old',
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json<EconomyCommandResult>();
    expect((body.detail as { clearedDraftId?: string }).clearedDraftId).toBe('draft_old');
    expect(body.projection.fashionPieces).toHaveLength(1);
    expect(body.projection.fashionDraft).toEqual(newer);
    expect(body.projection.fashionDraftRevision).toBe(5);

    const after = storedInventory(ctx, seeded);
    expect(after.fashionDraft).toEqual(newer);
    expect(after.fashionDraftRevision).toBe(5);
    expect(quantityOf(after, 'stk_cotton')).toBe(3);
    expect(quantityOf(after, 'stk_thread')).toBe(1);
  });

  it('撤销或拒绝的 fashion_finish 回执不触碰草稿、不递增版本，也不扣料', async () => {
    ctx = await makeHarness();
    const seeded = await seedCharacter(ctx, {
      draft: makeDraft('draft_keep', 2),
      draftRevision: 2,
    });
    const before = storedInventory(ctx, seeded);

    const cancelledId = 'finish_cancelled_cmd_1';
    const cancelled = await send(
      ctx.app,
      'POST',
      `/api/v1/characters/${seeded.id}/receipts/cancel`,
      { id: cancelledId, sessionId: seeded.sessionId, writerEpoch: seeded.writerEpoch, reason: 'aborted' },
      { cookie: seeded.cookie },
    );
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    expect(cancelled.json<PlayReceiptCancelResult>()).toMatchObject({ cancelled: true, alreadyExecuted: false });

    const aborted = await finishRequest(ctx, seeded, { commandId: cancelledId, draftId: 'draft_keep' });
    expect(aborted.statusCode, aborted.body).toBe(409);
    expect(errorOf(aborted.body).code).toBe('COMMAND_REJECTED');
    expect(storedInventory(ctx, seeded)).toEqual(before);

    // 缺线板：处理器在写入前拒绝，草稿和材料都保持原样。
    const rejected = await finishRequest(ctx, seeded, {
      commandId: 'finish_rejected_cmd_1',
      draftId: 'draft_keep',
      sources: [{ stackId: 'stk_cotton', quantity: 3 }],
    });
    expect(rejected.statusCode, rejected.body).toBe(400);
    expect(errorOf(rejected.body).code).toBe('COMMAND_REJECTED');
    expect(storedInventory(ctx, seeded)).toEqual(before);
  });
});
