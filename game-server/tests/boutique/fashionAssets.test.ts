/**
 * 70 号 T7 服务端权威测试：作品持久化、随身材料扣减、唯一草稿/余料、宠物配饰与容量上限。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_GAME_SETTINGS,
  type GameSettings,
} from '../../../shared/gm/gameSettings.ts';
import {
  defaultPhysicalInventory,
  equipBagInState,
  STARTER_BACKPACK_ID,
  type PhysicalInventoryState,
} from '../../../shared/inventory/inventory.ts';
import {
  accessoryReference,
  pieceReference,
  type FashionDesign,
  type FashionMaterialId,
  type FashionPiece,
} from '../../../shared/actor/fashionDesign.ts';
import type { FashionCommand } from '../../../shared/service/fashionWork.ts';
import { AppError } from '../../src/errors.ts';
import {
  FASHION_SCHEMA,
  executeFashionCommand,
  getFashionPiece,
  listFashionPieces,
  type FashionCommandContext,
} from '../../src/boutique/fashion.ts';

const dbs: DatabaseSync[] = [];
const USER = 'u1';
afterEach(() => {
  while (dbs.length) dbs.pop()!.close();
});

function makeDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(FASHION_SCHEMA);
  dbs.push(db);
  return db;
}

function settingsWithFashion(): GameSettings {
  return DEFAULT_GAME_SETTINGS;
}

function carriedPhysical(
  characterId: string,
  stacks: Array<{ stackId: string; sku: FashionMaterialId; quantity: number }>,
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

const STRAWBERRY_DESIGN: FashionDesign = {
  cutId: 'D01',
  fabric: 'cotton',
  colorIndex: 0,
  pattern: 9,
  ornament: 1,
  edge: 2,
};

const PLAIN_DESIGN: FashionDesign = {
  cutId: 'D01',
  fabric: 'cotton',
  colorIndex: 0,
  pattern: 0,
  ornament: 0,
  edge: 0,
};

function expectAppError(fn: () => unknown, code: string, status?: number): AppError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    const appError = error as AppError;
    expect(appError.code).toBe(code);
    if (status !== undefined) expect(appError.status).toBe(status);
    return appError;
  }
  throw new Error('Expected AppError to be thrown');
}

let seq = 0;
function nextId(prefix = 'cmd'): string {
  seq += 1;
  return `${prefix}_${seq.toString(36)}`;
}

function finish(
  db: DatabaseSync,
  characterId: string,
  physical: PhysicalInventoryState,
  design: FashionDesign,
  sources: Array<{ stackId: string; quantity: number }>,
  opts: { draftId?: string; commandId?: string; wrap?: boolean; nowMs?: number; credit?: (amount: number) => void; userId?: string } = {},
): Record<string, unknown> {
  const command: FashionCommand = {
    kind: 'fashion_finish',
    draftId: opts.draftId ?? nextId('draft'),
    design,
    sources,
    ...(opts.wrap !== undefined ? { wrap: opts.wrap } : {}),
  };
  return executeFashionCommand({
    db,
    userId: opts.userId ?? USER,
    characterId,
    commandId: opts.commandId ?? nextId('fin'),
    command,
    nowMs: opts.nowMs ?? 1_800_000_000_000,
    settings: settingsWithFashion(),
    physical,
    credit: opts.credit ?? (() => {}),
  });
}

function pet(
  db: DatabaseSync,
  characterId: string,
  pieceId: string,
  petKind: string,
  opts: { actualPetKind?: string | null; commandId?: string; userId?: string } = {},
): Record<string, unknown> {
  return executeFashionCommand({
    db,
    userId: opts.userId ?? USER,
    characterId,
    commandId: opts.commandId ?? nextId('pet'),
    command: { kind: 'fashion_pet', pieceId, petKind } as unknown as FashionCommand,
    nowMs: 1_800_000_000_000,
    settings: settingsWithFashion(),
    physical: defaultPhysicalInventory(characterId),
    credit: () => {},
    ...(opts.actualPetKind !== undefined ? { petKind: opts.actualPetKind } : {}),
  });
}

function pieceJsonFor(characterId: string, index: number): string {
  const piece: FashionPiece = {
    version: 1,
    pieceId: `seed_${index.toString(36)}`,
    ownerId: characterId,
    ...PLAIN_DESIGN,
    createdAt: 1000 + index,
    operationId: `op_${index.toString(36)}`,
    remnantStatus: 'unused',
    petVariant: null,
  };
  return JSON.stringify(piece);
}

describe('70 号 T7 作品与材料权威事务', () => {
  it('D01 草莓蝴蝶结蕾丝：精确扣 3 布片/1 线板/1 装饰包，作品恰增 1，重复 draftId 不多产不重复扣料', () => {
    const db = makeDb();
    const physical = carriedPhysical('c1', [
      { stackId: 'stk_cotton', sku: 'fabric_cotton', quantity: 5 },
      { stackId: 'stk_thread', sku: 'thread_card', quantity: 2 },
      { stackId: 'stk_trim', sku: 'trim_pack', quantity: 2 },
      { stackId: 'stk_wrap', sku: 'wrap_sheet', quantity: 1 },
    ]);
    const credits: number[] = [];
    const revisionBefore = physical.revision;
    const result = finish(db, 'c1', physical, STRAWBERRY_DESIGN, [
      { stackId: 'stk_cotton', quantity: 3 },
      { stackId: 'stk_thread', quantity: 1 },
      { stackId: 'stk_trim', quantity: 1 },
    ], { draftId: 'draft_strawberry', commandId: 'cmd_finish_1', credit: (n) => credits.push(n) });
    const revisionAfterFinish = physical.revision;

    expect(credits).toEqual([]);
    expect(result.reused).toBe(false);
    expect(result.clearedDraftId).toBe('draft_strawberry');
    expect(result.remnantStatus).toBe('unused');
    expect(result.petVariant).toBeNull();
    expect(result.requirements).toEqual({ fabric_cotton: 3, thread_card: 1, trim_pack: 1 });
    const piece = result.piece as FashionPiece;
    expect(piece).toMatchObject({
      version: 1,
      ownerId: 'c1',
      ...STRAWBERRY_DESIGN,
      operationId: 'cmd_finish_1',
      remnantStatus: 'unused',
      petVariant: null,
    });
    expect(result.reference).toBe(pieceReference(piece.pieceId));
    expect(pieceReference(piece.pieceId)).toBe(`fashion_${piece.pieceId}`);

    const byId = new Map(physical.stacks.map((s) => [s.stackId, s.quantity]));
    expect(byId.get('stk_cotton')).toBe(2);
    expect(byId.get('stk_thread')).toBe(1);
    expect(byId.get('stk_trim')).toBe(1);
    expect(byId.get('stk_wrap')).toBe(1);
    expect(physical.revision).toBe(revisionBefore + 1);

    const pieces = listFashionPieces(db, USER, 'c1');
    expect(pieces).toHaveLength(1);
    expect(pieces[0]).toEqual(piece);
    expect(getFashionPiece(db, USER, 'c1', piece.pieceId)).toEqual(piece);
    expect(getFashionPiece(db, USER, 'c2', piece.pieceId)).toBeNull();
    expect(getFashionPiece(db, 'u2', 'c1', piece.pieceId)).toBeNull();

    // 相同 draftId 换 commandId 重试：返回原作品，不扣料、不多产
    const replay = finish(db, 'c1', physical, STRAWBERRY_DESIGN, [
      { stackId: 'stk_cotton', quantity: 3 },
      { stackId: 'stk_thread', quantity: 1 },
      { stackId: 'stk_trim', quantity: 1 },
    ], { draftId: 'draft_strawberry', commandId: 'cmd_finish_2' });
    expect(replay.reused).toBe(true);
    expect((replay.piece as FashionPiece).pieceId).toBe(piece.pieceId);
    expect(listFashionPieces(db, USER, 'c1')).toHaveLength(1);
    expect(new Map(physical.stacks.map((s) => [s.stackId, s.quantity])).get('stk_cotton')).toBe(2);
    expect(physical.revision).toBe(revisionAfterFinish);

    // 相同 draftId 不同设计：拒绝且不扣料
    const conflict = expectAppError(() => finish(db, 'c1', physical, PLAIN_DESIGN, [
      { stackId: 'stk_cotton', quantity: 3 },
      { stackId: 'stk_thread', quantity: 1 },
    ], { draftId: 'draft_strawberry', commandId: 'cmd_finish_3' }), 'COMMAND_REJECTED', 409);
    expect(conflict.details?.reason).toBe('DRAFT_CONFLICT');
    expect(listFashionPieces(db, USER, 'c1')).toHaveLength(1);
    expect(new Map(physical.stacks.map((s) => [s.stackId, s.quantity])).get('stk_cotton')).toBe(2);
    expect(physical.revision).toBe(revisionAfterFinish);
  });

  it('wrap=true 额外消耗 1 张花纸；素面不耗装饰包；缺花纸拒绝且不落库', () => {
    const db = makeDb();
    const physical = carriedPhysical('c1', [
      { stackId: 'stk_cotton', sku: 'fabric_cotton', quantity: 6 },
      { stackId: 'stk_thread', sku: 'thread_card', quantity: 2 },
      { stackId: 'stk_wrap', sku: 'wrap_sheet', quantity: 1 },
    ]);
    const missingWrap = expectAppError(() => finish(db, 'c1', physical, PLAIN_DESIGN, [
      { stackId: 'stk_cotton', quantity: 3 },
      { stackId: 'stk_thread', quantity: 1 },
    ], { draftId: 'draft_wrap_fail', wrap: true }), 'COMMAND_REJECTED', 400);
    expect(missingWrap.details?.reason).toBe('FASHION_MATERIALS_INSUFFICIENT');
    expect(listFashionPieces(db, USER, 'c1')).toHaveLength(0);
    expect(physical.stacks.find((s) => s.stackId === 'stk_cotton')?.quantity).toBe(6);

    const wrapped = finish(db, 'c1', physical, PLAIN_DESIGN, [
      { stackId: 'stk_cotton', quantity: 3 },
      { stackId: 'stk_thread', quantity: 1 },
      { stackId: 'stk_wrap', quantity: 1 },
    ], { draftId: 'draft_wrap_ok', wrap: true });
    expect(wrapped.wrap).toBe(true);
    expect(wrapped.requirements).toEqual({ fabric_cotton: 3, thread_card: 1, wrap_sheet: 1 });
    expect(physical.stacks.find((s) => s.stackId === 'stk_cotton')?.quantity).toBe(3);
    expect(physical.stacks.find((s) => s.stackId === 'stk_thread')?.quantity).toBe(1);
    expect(physical.stacks.find((s) => s.stackId === 'stk_wrap')).toBeUndefined();
    expect(listFashionPieces(db, USER, 'c1')).toHaveLength(1);
  });

  it('只扣本人随身携带材料：家中/未装备包/他人栈/数量不足/多余来源全部在写入前拒绝', () => {
    const db = makeDb();
    const physical = carriedPhysical('c1', [
      { stackId: 'stk_cotton', sku: 'fabric_cotton', quantity: 3 },
      { stackId: 'stk_thread', sku: 'thread_card', quantity: 1 },
    ]);
    // 家中材料（不在随身包）
    physical.stacks.push({
      stackId: 'stk_home_cotton', itemKind: 'material', sku: 'fabric_cotton', quantity: 5,
      ownerId: 'c1', location: { kind: 'home_container', containerId: 'pantry_cabinet' },
    });
    // 未装备包里的材料
    physical.bags.push({
      instanceId: 'bag_home', defId: 'carry.backpack.basic', ownerId: 'c1',
      location: { kind: 'home_storage', containerId: 'wardrobe' },
    });
    physical.stacks.push({
      stackId: 'stk_unpacked', itemKind: 'material', sku: 'fabric_cotton', quantity: 5,
      ownerId: 'c1', location: { kind: 'bag', bagId: 'bag_home' },
    });
    // 他人材料
    physical.stacks.push({
      stackId: 'stk_other', itemKind: 'material', sku: 'fabric_cotton', quantity: 5,
      ownerId: 'c2', location: { kind: 'bag', bagId: STARTER_BACKPACK_ID },
    });
    const before = JSON.stringify(physical);

    for (const stackId of ['stk_home_cotton', 'stk_unpacked', 'stk_other']) {
      const err = expectAppError(() => finish(db, 'c1', physical, PLAIN_DESIGN, [
        { stackId, quantity: 3 },
        { stackId: 'stk_thread', quantity: 1 },
      ], { draftId: `draft_${stackId}` }), 'COMMAND_REJECTED', 400);
      expect(err.details?.reason).toBe('FASHION_SOURCE_NOT_CARRIED');
    }
    const tooMany = expectAppError(() => finish(db, 'c1', physical, PLAIN_DESIGN, [
      { stackId: 'stk_cotton', quantity: 4 },
      { stackId: 'stk_thread', quantity: 1 },
    ], { draftId: 'draft_too_many' }), 'COMMAND_REJECTED', 400);
    expect(tooMany.details?.reason).toBe('FASHION_MATERIALS_INSUFFICIENT');

    const extra = expectAppError(() => finish(db, 'c1', physical, PLAIN_DESIGN, [
      { stackId: 'stk_cotton', quantity: 3 },
      { stackId: 'stk_thread', quantity: 1 },
      { stackId: 'stk_cotton', quantity: 1 },
    ], { draftId: 'draft_dup_source' }), 'VALIDATION_FAILED', 400);
    expect(extra.code).toBe('VALIDATION_FAILED');

    const mismatch = expectAppError(() => finish(db, 'c1', physical, PLAIN_DESIGN, [
      { stackId: 'stk_cotton', quantity: 2 },
      { stackId: 'stk_thread', quantity: 1 },
    ], { draftId: 'draft_short' }), 'COMMAND_REJECTED', 400);
    expect(mismatch.details?.reason).toBe('FASHION_MATERIALS_INSUFFICIENT');

    expect(JSON.stringify(physical)).toBe(before);
    expect(listFashionPieces(db, USER, 'c1')).toHaveLength(0);
  });

  it('严格白名单：未知字段、非法枚举、禁配、数量与证据类型全部 400 拒绝', () => {
    const db = makeDb();
    const physical = carriedPhysical('c1', [
      { stackId: 'stk_cotton', sku: 'fabric_cotton', quantity: 5 },
      { stackId: 'stk_thread', sku: 'thread_card', quantity: 2 },
    ]);
    const base = {
      db, userId: USER, characterId: 'c1', commandId: 'cmd_bad', nowMs: 1_800_000_000_000,
      settings: settingsWithFashion(), physical, credit: () => {},
    };
    const badCommands: unknown[] = [
      { kind: 'fashion_finish', draftId: 'd1', design: PLAIN_DESIGN, sources: [{ stackId: 'stk_cotton', quantity: 3 }, { stackId: 'stk_thread', quantity: 1 }], extra: true },
      { kind: 'fashion_finish', draftId: 'd1', design: { ...PLAIN_DESIGN, cutId: 'D99' }, sources: [{ stackId: 'stk_cotton', quantity: 3 }] },
      { kind: 'fashion_finish', draftId: 'd1', design: { ...PLAIN_DESIGN, cutId: 'D02', fabric: 'denim' }, sources: [{ stackId: 'stk_cotton', quantity: 3 }] },
      { kind: 'fashion_finish', draftId: 'd1', design: { ...PLAIN_DESIGN, colorIndex: 24 }, sources: [{ stackId: 'stk_cotton', quantity: 3 }] },
      { kind: 'fashion_finish', draftId: 'd1', design: PLAIN_DESIGN, sources: [{ stackId: 'stk_cotton', quantity: 0 }] },
      { kind: 'fashion_finish', draftId: 'd1', design: PLAIN_DESIGN, sources: [{ stackId: 'stk_cotton', quantity: 3, extra: 1 }] },
      { kind: 'fashion_finish', draftId: 'd1', design: PLAIN_DESIGN, sources: [{ stackId: 'stk_cotton', quantity: 3 }], wrap: 'yes' },
      { kind: 'fashion_finish', draftId: 'bad draft!', design: PLAIN_DESIGN, sources: [{ stackId: 'stk_cotton', quantity: 3 }] },
      { kind: 'fashion_pet', pieceId: 'pet_bad', petKind: 'cat' },
      { kind: 'fashion_pet', pieceId: 'p_ok', petKind: 'dragon' },
      { kind: 'fashion_pet', pieceId: 'p_ok', petKind: 'cat', extra: 1 },
      { kind: 'unknown_kind' },
    ];
    for (const command of badCommands) {
      expectAppError(() => executeFashionCommand({ ...base, command: command as FashionCommand }), 'VALIDATION_FAILED', 400);
    }
    expect(listFashionPieces(db, USER, 'c1')).toHaveLength(0);
    expect(physical.stacks.find((s) => s.stackId === 'stk_cotton')?.quantity).toBe(5);
  });

  it('第 120/121 件：满 120 件在扣料前拒绝；损坏行忽略；列表按新到旧且隔离角色', () => {
    const db = makeDb();
    for (let i = 0; i < 120; i++) {
      db.prepare(
        'INSERT INTO fashion_pieces (piece_id, user_id, character_id, operation_id, draft_id, created_at, piece_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(`seed_${i.toString(36)}`, USER, 'c1', `op_${i.toString(36)}`, `draft_${i.toString(36)}`, 1000 + i, pieceJsonFor('c1', i));
    }
    const physical = carriedPhysical('c1', [
      { stackId: 'stk_cotton', sku: 'fabric_cotton', quantity: 3 },
      { stackId: 'stk_thread', sku: 'thread_card', quantity: 1 },
    ]);
    const before = JSON.stringify(physical);
    const full = expectAppError(() => finish(db, 'c1', physical, PLAIN_DESIGN, [
      { stackId: 'stk_cotton', quantity: 3 },
      { stackId: 'stk_thread', quantity: 1 },
    ], { draftId: 'draft_121' }), 'COMMAND_REJECTED', 400);
    expect(full.details?.reason).toBe('FASHION_PIECES_FULL');
    expect(JSON.stringify(physical)).toBe(before);
    expect(listFashionPieces(db, USER, 'c1')).toHaveLength(120);
    const listed = listFashionPieces(db, USER, 'c1');
    expect(listed[0].createdAt).toBe(1119);
    expect(listed[119].createdAt).toBe(1000);

    // 另一角色独立计数且看不到 c1 作品
    const c2Physical = carriedPhysical('c2', [
      { stackId: 'stk_cotton', sku: 'fabric_cotton', quantity: 3 },
      { stackId: 'stk_thread', sku: 'thread_card', quantity: 1 },
    ]);
    const c2 = finish(db, 'c2', c2Physical, PLAIN_DESIGN, [
      { stackId: 'stk_cotton', quantity: 3 },
      { stackId: 'stk_thread', quantity: 1 },
    ], { draftId: 'draft_c2' });
    expect(listFashionPieces(db, USER, 'c2')).toHaveLength(1);
    expect(listFashionPieces(db, USER, 'c2')[0].pieceId).toBe((c2.piece as FashionPiece).pieceId);
    expect(listFashionPieces(db, USER, 'c1')).toHaveLength(120);

    // 损坏行被忽略
    const db2 = makeDb();
    db2.prepare(
      'INSERT INTO fashion_pieces (piece_id, user_id, character_id, operation_id, draft_id, created_at, piece_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('bad_piece', USER, 'c1', 'op_bad', 'draft_bad', 1, '{"version":1,"pieceId":"bad_piece"}');
    expect(listFashionPieces(db2, USER, 'c1')).toEqual([]);
  });

  it('余料转宠物配饰：校验当前真实宠物、四物种变体、只可生成一次、跨角色拒绝', () => {
    const db = makeDb();
    const physical = carriedPhysical('c1', [
      { stackId: 'stk_cotton', sku: 'fabric_cotton', quantity: 12 },
      { stackId: 'stk_thread', sku: 'thread_card', quantity: 4 },
    ]);
    const pieceIds: string[] = [];
    for (let i = 0; i < 4; i++) {
      const res = finish(db, 'c1', physical, PLAIN_DESIGN, [
        { stackId: 'stk_cotton', quantity: 3 },
        { stackId: 'stk_thread', quantity: 1 },
      ], { draftId: `draft_pet_${i}` });
      pieceIds.push((res.piece as FashionPiece).pieceId);
    }
    expect(pieceIds).toHaveLength(4);

    // 实际宠物与命令不一致 / 缺失：拒绝且不改余料
    const mismatch = expectAppError(() => pet(db, 'c1', pieceIds[0], 'cat', { actualPetKind: 'dog' }), 'COMMAND_REJECTED', 400);
    expect(mismatch.details?.reason).toBe('PET_KIND_MISMATCH');
    expectAppError(() => pet(db, 'c1', pieceIds[0], 'cat', { actualPetKind: null }), 'COMMAND_REJECTED', 400);
    expect(getFashionPiece(db, USER, 'c1', pieceIds[0])?.remnantStatus).toBe('unused');

    const kinds = [
      ['cat', 'cat_bow'],
      ['dog', 'dog_scarf'],
      ['duck', 'duck_hat'],
      ['rabbit', 'bunny_ribbon'],
    ] as const;
    for (let i = 0; i < kinds.length; i++) {
      const [kind, variant] = kinds[i];
      const res = pet(db, 'c1', pieceIds[i], kind, { actualPetKind: kind });
      expect(res.remnantStatus).toBe('used');
      expect(res.petVariant).toBe(variant);
      expect(res.accessoryReference).toBe(accessoryReference(pieceIds[i]));
      expect(res.reference).toBe(pieceReference(pieceIds[i]));
      const stored = getFashionPiece(db, USER, 'c1', pieceIds[i]);
      expect(stored?.remnantStatus).toBe('used');
      expect(stored?.petVariant).toBe(variant);
    }

    // 同一份余料第二次生成（换 commandId）拒绝
    const used = expectAppError(() => pet(db, 'c1', pieceIds[0], 'cat', { actualPetKind: 'cat' }), 'COMMAND_REJECTED', 409);
    expect(used.details?.reason).toBe('REMNANT_USED');
    expect(getFashionPiece(db, USER, 'c1', pieceIds[0])?.petVariant).toBe('cat_bow');

    // 跨角色引用拒绝（404），他人作品不被改动
    const c2Physical = carriedPhysical('c2', [
      { stackId: 'stk_cotton', sku: 'fabric_cotton', quantity: 3 },
      { stackId: 'stk_thread', sku: 'thread_card', quantity: 1 },
    ]);
    const c2 = finish(db, 'c2', c2Physical, PLAIN_DESIGN, [
      { stackId: 'stk_cotton', quantity: 3 },
      { stackId: 'stk_thread', quantity: 1 },
    ], { draftId: 'draft_c2_pet' });
    const c2PieceId = (c2.piece as FashionPiece).pieceId;
    expectAppError(() => pet(db, 'c1', c2PieceId, 'cat', { actualPetKind: 'cat' }), 'NOT_FOUND', 404);
    expect(getFashionPiece(db, USER, 'c2', c2PieceId)?.remnantStatus).toBe('unused');
    expect(getFashionPiece(db, 'u2', 'c2', c2PieceId)).toBeNull();
  });

  it('通过 pet.kind 传入当前宠物也生效；未知作品 404；操作编号不可复用', () => {
    const db = makeDb();
    const physical = carriedPhysical('c1', [
      { stackId: 'stk_cotton', sku: 'fabric_cotton', quantity: 6 },
      { stackId: 'stk_thread', sku: 'thread_card', quantity: 2 },
    ]);
    const first = finish(db, 'c1', physical, PLAIN_DESIGN, [
      { stackId: 'stk_cotton', quantity: 3 },
      { stackId: 'stk_thread', quantity: 1 },
    ], { draftId: 'draft_a', commandId: 'cmd_same_op' });
    const pieceId = (first.piece as FashionPiece).pieceId;
    const ctx: FashionCommandContext = {
      db, userId: USER, characterId: 'c1', commandId: nextId('pet'), nowMs: 1_800_000_000_000,
      settings: settingsWithFashion(), physical, credit: () => {},
      pet: { kind: 'rabbit' },
      command: { kind: 'fashion_pet', pieceId, petKind: 'rabbit' },
    };
    const res = executeFashionCommand(ctx);
    expect(res.petVariant).toBe('bunny_ribbon');

    expectAppError(() => pet(db, 'c1', 'p_missing', 'cat', { actualPetKind: 'cat' }), 'NOT_FOUND', 404);

    // 相同 operationId 用于另一份作品：拒绝
    const reusedOp = expectAppError(() => finish(db, 'c1', physical, PLAIN_DESIGN, [
      { stackId: 'stk_cotton', quantity: 3 },
      { stackId: 'stk_thread', quantity: 1 },
    ], { draftId: 'draft_b', commandId: 'cmd_same_op' }), 'COMMAND_REJECTED', 409);
    expect(reusedOp.details?.reason).toBe('OPERATION_ID_REUSED');
    expect(listFashionPieces(db, USER, 'c1')).toHaveLength(1);
  });

  it('同角色编号不同账号完全隔离：同 draftId/operationId 不冲突，读取、余料转换与 120 件容量互不影响', () => {
    const db = makeDb();
    const carried = () => carriedPhysical('c1', [
      { stackId: 'stk_cotton', sku: 'fabric_cotton', quantity: 6 },
      { stackId: 'stk_thread', sku: 'thread_card', quantity: 2 },
      { stackId: 'stk_trim', sku: 'trim_pack', quantity: 1 },
    ]);
    const p1 = carried();
    const p2 = carried();
    const first = finish(db, 'c1', p1, STRAWBERRY_DESIGN, [
      { stackId: 'stk_cotton', quantity: 3 },
      { stackId: 'stk_thread', quantity: 1 },
      { stackId: 'stk_trim', quantity: 1 },
    ], { userId: 'u1', draftId: 'draft_shared', commandId: 'cmd_shared' });
    const second = finish(db, 'c1', p2, PLAIN_DESIGN, [
      { stackId: 'stk_cotton', quantity: 3 },
      { stackId: 'stk_thread', quantity: 1 },
    ], { userId: 'u2', draftId: 'draft_shared', commandId: 'cmd_shared' });
    expect(second.reused).toBe(false);
    const piece1 = first.piece as FashionPiece;
    const piece2 = second.piece as FashionPiece;
    expect(piece1.pieceId).not.toBe(piece2.pieceId);
    expect(piece1.ownerId).toBe('c1');
    expect(piece2.ownerId).toBe('c1');

    expect(listFashionPieces(db, 'u1', 'c1')).toEqual([piece1]);
    expect(listFashionPieces(db, 'u2', 'c1')).toEqual([piece2]);
    expect(getFashionPiece(db, 'u1', 'c1', piece1.pieceId)).toEqual(piece1);
    expect(getFashionPiece(db, 'u1', 'c1', piece2.pieceId)).toBeNull();
    expect(getFashionPiece(db, 'u2', 'c1', piece1.pieceId)).toBeNull();

    // 各自账号下相同 draftId 重放只返回自己的作品，不影响对方
    const replay = finish(db, 'c1', p1, STRAWBERRY_DESIGN, [
      { stackId: 'stk_cotton', quantity: 3 },
      { stackId: 'stk_thread', quantity: 1 },
      { stackId: 'stk_trim', quantity: 1 },
    ], { userId: 'u1', draftId: 'draft_shared', commandId: 'cmd_other' });
    expect(replay.reused).toBe(true);
    expect((replay.piece as FashionPiece).pieceId).toBe(piece1.pieceId);

    // 他人账号不能改写本账号作品余料
    expectAppError(() => pet(db, 'c1', piece1.pieceId, 'cat', { actualPetKind: 'cat', userId: 'u2' }), 'NOT_FOUND', 404);
    expect(piece2.remnantStatus).toBe('unused');
    expect(getFashionPiece(db, 'u1', 'c1', piece1.pieceId)?.remnantStatus).toBe('unused');

    // 容量按 (user_id, character_id) 隔离：u1 满 120 件不影响 u2 同角色编号
    const db2 = makeDb();
    for (let i = 0; i < 120; i++) {
      db2.prepare(
        'INSERT INTO fashion_pieces (piece_id, user_id, character_id, operation_id, draft_id, created_at, piece_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(`seed_${i.toString(36)}`, 'u1', 'c1', `op_${i.toString(36)}`, `draft_${i.toString(36)}`, 1000 + i, pieceJsonFor('c1', i));
    }
    const fullPhysical = carriedPhysical('c1', [
      { stackId: 'stk_cotton', sku: 'fabric_cotton', quantity: 3 },
      { stackId: 'stk_thread', sku: 'thread_card', quantity: 1 },
    ]);
    const full = expectAppError(() => finish(db2, 'c1', fullPhysical, PLAIN_DESIGN, [
      { stackId: 'stk_cotton', quantity: 3 },
      { stackId: 'stk_thread', quantity: 1 },
    ], { userId: 'u1', draftId: 'draft_full' }), 'COMMAND_REJECTED', 400);
    expect(full.details?.reason).toBe('FASHION_PIECES_FULL');
    const ok = finish(db2, 'c1', fullPhysical, PLAIN_DESIGN, [
      { stackId: 'stk_cotton', quantity: 3 },
      { stackId: 'stk_thread', quantity: 1 },
    ], { userId: 'u2', draftId: 'draft_full' });
    expect(ok.reused).toBe(false);
    expect(listFashionPieces(db2, 'u1', 'c1')).toHaveLength(120);
    expect(listFashionPieces(db2, 'u2', 'c1')).toHaveLength(1);
  });
});
