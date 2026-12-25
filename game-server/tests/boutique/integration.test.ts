/**
 * 70 号 T7 / T8 与 69 号会话、版本、投影的真实 HTTP 集成测试。
 *
 * 全程使用真实账号注册 / 建角 / open 写入会话与 /api/v1/saves/:characterId/economy/commands：
 * - 官方缝纫材料经 checkout_purchase 用真实钱包购买并落入真实背包，再制作 D01；
 * - 同 commandId 重放、同 draftId 换 commandId 重试、重新读取地图投影与余料转宠物配饰都只生效一次；
 * - 真实工单经 HTTP 签发、按共享规则步骤推进、结算一次工资、取消与终态重读；
 * - 过期版本、旧写入会话、打烊时段、跨账号（含相同 characterId 不同账号）均安全拒绝且不污染资产。
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  accessoryReference,
  fashionRequirements,
  fashionRequirementsCost,
  petVariantForKind,
  pieceReference,
  type FashionDesign,
  type FashionPiece,
} from '../../../shared/actor/fashionDesign.ts';
import { starterCashBag, sumCash } from '../../../shared/economy/economy.ts';
import { DEFAULT_FASHION_WAGES } from '../../../shared/gm/gameSettings.ts';
import {
  STARTER_BACKPACK_ID,
  carriedStacks,
  type PhysicalInventoryState,
} from '../../../shared/inventory/inventory.ts';
import type {
  CashBagDto,
  EconomyCommandResult,
  EconomyProjectionDto,
  ShopVisitDto,
} from '../../../shared/protocol.ts';
import type { GetCharacterMapResult, OpenCharacterResult } from '../../../shared/save/playProtocol.ts';
import {
  FASHION_BOUTIQUE_CATALOG,
  FASHION_JOB_TTL_MS,
  fashionRoleStepIds,
  isFashionJobRequirements,
  isFashionRequirementSolvable,
  validateFashionAdvance,
  type FashionEvidence,
  type FashionJob,
  type FashionJobRequirements,
} from '../../../shared/service/fashionWork.ts';
import type { FashionRoleId } from '../../../shared/service/service-contracts.ts';
import {
  createTestApp,
  errorOf,
  send,
  sendWithObservedClock,
  sessionCookieOf,
  type TestApp,
} from '../helpers.ts';

const WIDE = {
  registerPerHour: 1000,
  loginPerQuarterHour: 1000,
  loginFailuresPerQuarterHour: 1000,
  takeoverPerQuarterHour: 1000,
};
const PASSWORD = 'correct horse battery';
/** 小镇当地 2026-12-12（Asia/Shanghai）10:00，星光时尚馆营业时段 09:00–20:00 内。 */
const OPEN_MS = Date.UTC(2026, 11, 12, 2, 0, 0);
/** 同一天 20:05，星光时尚馆已打烊 5 分钟。 */
const CLOSED_MS = Date.UTC(2026, 11, 12, 12, 5, 0);
/** 方案 D01 示例：粉棉、草莓花纹、蝴蝶结、蕾丝。 */
const D01_EXAMPLE: FashionDesign = {
  cutId: 'D01',
  fabric: 'cotton',
  colorIndex: 0,
  pattern: 9,
  ornament: 1,
  edge: 2,
};

let ctx: TestApp | null = null;
afterEach(async () => {
  const current = ctx;
  ctx = null;
  if (current) await current.cleanup().catch(() => {});
});

let seq = 0;
function nextCommandId(prefix = 'cmd'): string {
  seq += 1;
  return `${prefix}_btq_${seq.toString(36)}`;
}

interface CommandRequest {
  commandId: string;
  expectedServerRevision: number | null;
  command: Record<string, unknown>;
  operationId?: string | null;
}

type CommandOutcome =
  | { readonly ok: true; readonly body: EconomyCommandResult }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: string;
      readonly message: string;
      readonly details?: Record<string, unknown>;
    };

async function runCommand(
  app: TestApp['app'],
  characterId: string,
  request: CommandRequest,
  opts: { cookie?: string; headers?: Record<string, string> } = {},
): Promise<CommandOutcome> {
  const extra: { cookie?: string; headers?: Record<string, string> } = {};
  if (opts.cookie !== undefined) extra.cookie = opts.cookie;
  if (opts.headers !== undefined) extra.headers = opts.headers;
  const res = await sendWithObservedClock(
    app,
    'POST',
    `/api/v1/saves/${characterId}/economy/commands`,
    request,
    extra,
  );
  if (res.statusCode === 200) return { ok: true, body: res.json<EconomyCommandResult>() };
  const error = errorOf(res.json());
  return {
    ok: false,
    status: res.statusCode,
    code: error.code,
    message: error.message,
    details: error.details,
  };
}

function okBody(result: CommandOutcome, label: string): EconomyCommandResult {
  if (!result.ok) {
    throw new Error(
      `${label} failed: HTTP ${result.status} ${result.code} ${result.message} ${JSON.stringify(result.details ?? {})}`,
    );
  }
  return result.body;
}

function expectFailed(result: CommandOutcome, status: number, code: string, reason?: string): void {
  if (result.ok) throw new Error(`expected HTTP ${status} ${code}, got 200`);
  expect(result.status).toBe(status);
  expect(result.code).toBe(code);
  if (reason !== undefined) expect(result.details?.reason).toBe(reason);
}

async function registerUser(app: TestApp['app'], username: string): Promise<string> {
  const res = await send(app, 'POST', '/api/v1/auth/register', { username, password: PASSWORD });
  expect(res.statusCode, `register ${username}: ${res.body}`).toBe(201);
  return sessionCookieOf(res.headers['set-cookie']);
}

async function createCharacter(app: TestApp['app'], cookie: string, characterId: string): Promise<void> {
  const res = await send(
    app,
    'POST',
    '/api/v1/characters',
    {
      characterId,
      nickname: '小莓',
      appearance: { skin: 'peach', eyes: 'violet' },
      pet: { kind: 'cat', name: '布丁' },
    },
    { cookie },
  );
  expect(res.statusCode, res.body).toBe(200);
}

function playHeaders(sessionId: string, writerEpoch: number, dataEpoch: number): Record<string, string> {
  return {
    'x-play-session': sessionId,
    'x-writer-epoch': String(writerEpoch),
    'x-data-epoch': String(dataEpoch),
  };
}

function headersOf(opened: Pick<OpenCharacterResult, 'sessionId' | 'writerEpoch' | 'dataEpoch'>): Record<string, string> {
  return playHeaders(opened.sessionId, opened.writerEpoch, opened.dataEpoch);
}

async function economyOf(
  app: TestApp['app'],
  cookie: string,
  characterId: string,
): Promise<EconomyProjectionDto> {
  const res = await send(app, 'GET', `/api/v1/saves/${characterId}/economy`, undefined, { cookie });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<EconomyProjectionDto>();
}

async function mapOf(
  app: TestApp['app'],
  cookie: string,
  characterId: string,
  headers: Record<string, string>,
): Promise<GetCharacterMapResult> {
  const res = await send(app, 'GET', `/api/v1/characters/${characterId}/maps/home`, undefined, { cookie, headers });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<GetCharacterMapResult>();
}

function asPhysical(value: unknown): PhysicalInventoryState {
  if (!value || typeof value !== 'object') throw new Error('missing physical inventory');
  return value as PhysicalInventoryState;
}

function firstPiece(projection: { fashionPieces?: FashionPiece[] }): FashionPiece {
  const pieces = projection.fashionPieces ?? [];
  expect(pieces).toHaveLength(1);
  return pieces[0];
}

async function enterBoutique(
  app: TestApp['app'],
  cookie: string,
  characterId: string,
  headers: Record<string, string>,
): Promise<void> {
  const res = await sendWithObservedClock(
    app,
    'POST',
    `/api/v1/saves/${characterId}/visit`,
    { mapId: 'boutique', action: 'enter' },
    { cookie, headers },
  );
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json<ShopVisitDto>()).toMatchObject({ open: true, visitValid: true });
}

/** 按共享目录与要求快照为导购工单构造当前步骤的合法证据。 */
function guideEvidence(requirements: FashionJobRequirements, stepId: string): FashionEvidence {
  if (requirements.kind !== 'guide') {
    throw new Error(`expected guide requirements, got ${requirements.kind}`);
  }
  if (stepId === 'choose_item') {
    const item = FASHION_BOUTIQUE_CATALOG.find(
      (entry) => entry.slot === requirements.condition.slot && entry.tags.includes(requirements.condition.color),
    );
    if (!item) throw new Error('catalogue has no guide item matching condition');
    return [item.id];
  }
  if (stepId === 'hang_in_room') return requirements.roomIndex;
  throw new Error(`unexpected guide step ${stepId}`);
}

describe('70 号 T7 / T8 服务端真实 HTTP 集成', () => {
  it('官方材料购买 → D01 制作 → 重放/重读/余料转宠物配饰只生效一次', async () => {
    ctx = await createTestApp(WIDE, { nowMs: () => OPEN_MS });
    const app = ctx.app;
    const cookie = await registerUser(app, 'boutique_t7_owner');
    const characterId = 'char_btq_t7';
    await createCharacter(app, cookie, characterId);

    const sessionId = 'sess_btq_t7_owner_a';
    const openedRes = await send(app, 'POST', `/api/v1/characters/${characterId}/open`, { sessionId }, { cookie });
    expect(openedRes.statusCode, openedRes.body).toBe(200);
    const opened = openedRes.json<OpenCharacterResult>();
    expect(opened).toMatchObject({ sessionId, writerEpoch: 1, dataEpoch: 1, version: 1, mapId: 'home' });
    const guard = headersOf(opened);
    let revision = opened.version;
    await enterBoutique(app, cookie, characterId, guard);

    // 背上真实初始双肩包，材料才会通过装包分配进入随身携带范围
    const equip = okBody(
      await runCommand(
        app,
        characterId,
        {
          commandId: nextCommandId('equip'),
          expectedServerRevision: revision,
          command: { kind: 'equip_bag', bagId: STARTER_BACKPACK_ID, slot: 'back' },
        },
        { cookie, headers: guard },
      ),
      'equip starter backpack',
    );
    expect(equip.replayed).toBe(false);
    expect(equip.serverRevision).toBe(revision + 1);
    revision = equip.serverRevision;
    expect(asPhysical(equip.projection.physical).backBagId).toBe(STARTER_BACKPACK_ID);

    const initial = await economyOf(app, cookie, characterId);
    expect(initial.serverRevision).toBe(revision);
    expect(initial.cashWallet).toEqual(starterCashBag());
    expect(initial.coins).toBe(sumCash(starterCashBag()));
    expect(initial.fashionPieces).toEqual([]);
    expect(initial.fashionJob).toBeNull();
    expect(initial.fashionNpcProofs).toEqual([]);

    // 共享耗材公式与目录给出 D01 示例的 3 布片 / 1 线板 / 1 装饰包，共 9 币
    const required = fashionRequirements(D01_EXAMPLE);
    const total = fashionRequirementsCost(required);
    expect(total).toBe(9);
    const goods = Object.entries(required).map(([id, qty]) => ({
      kind: 'material',
      id,
      qty: qty as number,
    }));
    const purchaseRequest: CommandRequest = {
      commandId: nextCommandId('buy'),
      expectedServerRevision: revision,
      command: {
        kind: 'checkout_purchase',
        orderId: 'ord_btq_mats_1',
        scene: 'boutique',
        paid: { bill_10: 1 },
        goods,
        packing: {
          buyShoppingBags: 0,
          allocations: goods.map((good) => ({
            itemKind: 'material',
            sku: good.id,
            qty: good.qty,
            target: { kind: 'bag', bagId: STARTER_BACKPACK_ID },
          })),
        },
      },
    };
    const purchase = okBody(
      await runCommand(app, characterId, purchaseRequest, { cookie, headers: guard }),
      'official material purchase',
    );
    expect(purchase.replayed).toBe(false);
    expect(purchase.serverRevision).toBe(revision + 1);
    expect(purchase.detail).toMatchObject({ orderId: 'ord_btq_mats_1', total, changeAmount: 1 });
    expect(purchase.projection.coins).toBe(initial.coins - total);
    expect(sumCash(purchase.projection.cashWallet)).toBe(initial.coins - total);
    expect(purchase.projection.cashWallet.bill_10).toBe(initial.cashWallet.bill_10 - 1);
    expect(purchase.projection.cashWallet.coin_1).toBe(initial.cashWallet.coin_1 + 1);
    expect(purchase.projection.fashionPieces).toEqual([]);
    revision = purchase.serverRevision;

    const boughtStacks = carriedStacks(asPhysical(purchase.projection.physical), 'material');
    expect(boughtStacks).toHaveLength(3);
    for (const stack of boughtStacks) {
      expect(stack.ownerId).toBe(characterId);
      expect(stack.location).toEqual({ kind: 'bag', bagId: STARTER_BACKPACK_ID });
    }
    const boughtQuantities = Object.fromEntries(
      boughtStacks.map((stack): [string, number] => [stack.sku, stack.quantity]),
    );
    expect(boughtQuantities).toEqual(required);
    const stackIdBySku = Object.fromEntries(
      boughtStacks.map((stack): [string, string] => [stack.sku, stack.stackId]),
    );

    // 同 commandId、同参数重放：返回原回执，不再扣钱也不再多出材料栈
    const purchaseReplay = okBody(
      await runCommand(app, characterId, purchaseRequest, { cookie, headers: guard }),
      'material purchase replay',
    );
    expect(purchaseReplay.replayed).toBe(true);
    expect(purchaseReplay.serverRevision).toBe(revision);
    expect(purchaseReplay.projection.coins).toBe(initial.coins - total);
    expect(purchaseReplay.projection.fashionPieces).toEqual([]);
    expect(carriedStacks(asPhysical(purchaseReplay.projection.physical), 'material')).toHaveLength(3);

    const sources = Object.entries(required).map(([sku, quantity]) => ({
      stackId: stackIdBySku[sku],
      quantity: quantity as number,
    }));
    const staleFinish = await runCommand(
      app,
      characterId,
      {
        commandId: nextCommandId('finish_stale'),
        expectedServerRevision: revision - 1,
        command: { kind: 'fashion_finish', draftId: 'draft_d01_http_1', design: D01_EXAMPLE, sources },
      },
      { cookie, headers: guard },
    );
    expectFailed(staleFinish, 409, 'SAVE_CONFLICT');
    const afterStale = await economyOf(app, cookie, characterId);
    expect(afterStale.serverRevision).toBe(revision);
    expect(afterStale.fashionPieces).toEqual([]);
    expect(afterStale.coins).toBe(initial.coins - total);
    expect(carriedStacks(asPhysical(afterStale.physical), 'material')).toHaveLength(3);

    // D01 制作：精确扣掉随身 3/1/1 材料、不再次扣钱、作品恰增 1
    const finishRequest: CommandRequest = {
      commandId: nextCommandId('finish'),
      expectedServerRevision: revision,
      command: { kind: 'fashion_finish', draftId: 'draft_d01_http_1', design: D01_EXAMPLE, sources },
    };
    const finished = okBody(
      await runCommand(app, characterId, finishRequest, { cookie, headers: guard }),
      'D01 manufacture',
    );
    expect(finished.replayed).toBe(false);
    expect(finished.serverRevision).toBe(revision + 1);
    const finishDetail: Record<string, unknown> = finished.detail ?? {};
    expect(finishDetail).toMatchObject({
      reused: false,
      draftId: 'draft_d01_http_1',
      clearedDraftId: 'draft_d01_http_1',
      remnantStatus: 'unused',
      petVariant: null,
      requirements: required,
    });
    const pieceId = String(finishDetail.pieceId);
    expect(pieceId).toMatch(/^p_[a-z0-9]+$/);
    expect(finishDetail.reference).toBe(pieceReference(pieceId));
    const piece = firstPiece(finished.projection);
    expect(piece).toMatchObject({
      version: 1,
      pieceId,
      ownerId: characterId,
      ...D01_EXAMPLE,
      operationId: finishRequest.commandId,
      remnantStatus: 'unused',
      petVariant: null,
      createdAt: OPEN_MS,
    });
    expect(finished.projection.fashionPieces).toEqual([piece]);
    expect(finished.projection.coins).toBe(initial.coins - total);
    expect(carriedStacks(asPhysical(finished.projection.physical), 'material')).toHaveLength(0);
    revision = finished.serverRevision;

    // 同 commandId 重放制作：返回原回执，不重复落库/扣料
    const finishReplay = okBody(
      await runCommand(app, characterId, finishRequest, { cookie, headers: guard }),
      'D01 replay',
    );
    expect(finishReplay.replayed).toBe(true);
    expect(finishReplay.serverRevision).toBe(revision);
    expect(finishReplay.detail).toEqual(finished.detail);
    expect(finishReplay.projection.fashionPieces).toEqual([piece]);
    expect(carriedStacks(asPhysical(finishReplay.projection.physical), 'material')).toHaveLength(0);
    expect(finishReplay.projection.coins).toBe(initial.coins - total);

    // 同 draftId 换 commandId 重试：返回原作品（reused），不第二次扣料也不多产
    const retryFinish = okBody(
      await runCommand(
        app,
        characterId,
        {
          commandId: nextCommandId('finish_retry'),
          expectedServerRevision: revision,
          command: { kind: 'fashion_finish', draftId: 'draft_d01_http_1', design: D01_EXAMPLE, sources },
        },
        { cookie, headers: guard },
      ),
      'same draft retry',
    );
    expect(retryFinish.replayed).toBe(false);
    expect(retryFinish.serverRevision).toBe(revision + 1);
    expect(retryFinish.detail).toMatchObject({ reused: true, pieceId, remnantStatus: 'unused' });
    expect(retryFinish.projection.fashionPieces).toEqual([piece]);
    expect(carriedStacks(asPhysical(retryFinish.projection.physical), 'material')).toHaveLength(0);
    expect(retryFinish.projection.coins).toBe(initial.coins - total);
    revision = retryFinish.serverRevision;

    // 重新读取 69 地图投影与经济投影：作品集/空材料/钱包余额一致，且读写不改变版本
    const map = await mapOf(app, cookie, characterId, guard);
    expect(map.version).toBe(revision);
    const inv = map.view.inventory;
    expect(inv.fashionPieces).toEqual([piece]);
    expect(inv.fashionNpcProofs).toEqual([]);
    expect(carriedStacks(asPhysical(inv.physical), 'material')).toHaveLength(0);
    expect(inv.coins).toBe(initial.coins - total);
    expect(sumCash(inv.cashWallet as CashBagDto)).toBe(initial.coins - total);

    const afterReload = await economyOf(app, cookie, characterId);
    expect(afterReload.serverRevision).toBe(revision);
    expect(afterReload.fashionPieces).toEqual([piece]);
    expect(afterReload.fashionJob).toBeNull();
    expect(afterReload.coins).toBe(initial.coins - total);
    expect(afterReload.fashionDailyQuota).toMatchObject({ paidCount: 0, paidTotal: 0 });

    // 宠物种类必须匹配角色真实宠物（cat），错报 dog 被拒且余料保持 unused
    const wrongPet = await runCommand(
      app,
      characterId,
      {
        commandId: nextCommandId('pet_wrong'),
        expectedServerRevision: revision,
        command: { kind: 'fashion_pet', pieceId, petKind: 'dog' },
      },
      { cookie, headers: guard },
    );
    expectFailed(wrongPet, 400, 'COMMAND_REJECTED', 'PET_KIND_MISMATCH');
    const stillUnused = await economyOf(app, cookie, characterId);
    expect(stillUnused.serverRevision).toBe(revision);
    expect(stillUnused.fashionPieces?.[0]?.remnantStatus).toBe('unused');

    // 余料转宠物领结：unused → used，生成可解析引用；不偷扣钱包
    const expectedPetVariant = petVariantForKind('cat');
    const petRequest: CommandRequest = {
      commandId: nextCommandId('pet'),
      expectedServerRevision: revision,
      command: { kind: 'fashion_pet', pieceId, petKind: 'cat' },
    };
    const petted = okBody(
      await runCommand(app, characterId, petRequest, { cookie, headers: guard }),
      'pet remnant conversion',
    );
    expect(petted.replayed).toBe(false);
    expect(petted.serverRevision).toBe(revision + 1);
    expect(petted.detail).toMatchObject({
      reused: false,
      pieceId,
      remnantStatus: 'used',
      petVariant: expectedPetVariant,
      reference: pieceReference(pieceId),
      accessoryReference: accessoryReference(pieceId),
    });
    const usedPiece = firstPiece(petted.projection);
    expect(usedPiece).toMatchObject({ pieceId, remnantStatus: 'used', petVariant: expectedPetVariant });
    expect(petted.projection.fashionPieces).toHaveLength(1);
    expect(petted.projection.coins).toBe(initial.coins - total);
    revision = petted.serverRevision;

    const petReplay = okBody(
      await runCommand(app, characterId, petRequest, { cookie, headers: guard }),
      'pet replay',
    );
    expect(petReplay.replayed).toBe(true);
    expect(petReplay.serverRevision).toBe(revision);
    expect(petReplay.detail).toEqual(petted.detail);
    expect(petReplay.projection.fashionPieces).toEqual([usedPiece]);

    // 同一份余料换新 commandId 再用一次：拒绝，作品/钱包/版本都不变
    const petAgain = await runCommand(
      app,
      characterId,
      {
        commandId: nextCommandId('pet_again'),
        expectedServerRevision: revision,
        command: { kind: 'fashion_pet', pieceId, petKind: 'cat' },
      },
      { cookie, headers: guard },
    );
    expectFailed(petAgain, 409, 'COMMAND_REJECTED', 'REMNANT_USED');
    const afterPet = await economyOf(app, cookie, characterId);
    expect(afterPet.serverRevision).toBe(revision);
    expect(afterPet.fashionPieces).toEqual([usedPiece]);
    expect(afterPet.coins).toBe(initial.coins - total);
    expect((await mapOf(app, cookie, characterId, guard)).view.inventory.fashionPieces).toEqual([usedPiece]);

    // 相同 characterId 的另一个账号：作品/余料/钱包按 userId+characterId 隔离，不能读取或消耗首个账号的作品
    const otherCookie = await registerUser(app, 'boutique_t7_other');
    await createCharacter(app, otherCookie, characterId);
    const otherSession = 'sess_btq_t7_other_a';
    const otherOpenedRes = await send(
      app,
      'POST',
      `/api/v1/characters/${characterId}/open`,
      { sessionId: otherSession },
      { cookie: otherCookie },
    );
    expect(otherOpenedRes.statusCode, otherOpenedRes.body).toBe(200);
    const otherOpened = otherOpenedRes.json<OpenCharacterResult>();
    expect(otherOpened).toMatchObject({ sessionId: otherSession, writerEpoch: 1, dataEpoch: 1, version: 1 });
    const otherProjection = await economyOf(app, otherCookie, characterId);
    expect(otherProjection.coins).toBe(sumCash(starterCashBag()));
    expect(otherProjection.fashionPieces).toEqual([]);
    expect(otherProjection.fashionJob).toBeNull();
    const crossAccountPet = await runCommand(
      app,
      characterId,
      {
        commandId: nextCommandId('pet_cross'),
        expectedServerRevision: null,
        command: { kind: 'fashion_pet', pieceId, petKind: 'cat' },
      },
      { cookie: otherCookie, headers: headersOf(otherOpened) },
    );
    expectFailed(crossAccountPet, 404, 'NOT_FOUND');
    expect((await economyOf(app, cookie, characterId)).fashionPieces).toEqual([usedPiece]);
  });

  it('真实工单 HTTP 流程：签发→步骤→一次结算/取消；过期版本、旧会话、打烊与跨账号被拒', async () => {
    let clockMs = OPEN_MS;
    ctx = await createTestApp(WIDE, { nowMs: () => clockMs });
    const app = ctx.app;
    const cookie = await registerUser(app, 'boutique_t8_owner');
    const characterId = 'char_btq_t8';
    await createCharacter(app, cookie, characterId);

    const sessionId = 'sess_btq_t8_owner_a';
    const openedRes = await send(app, 'POST', `/api/v1/characters/${characterId}/open`, { sessionId }, { cookie });
    expect(openedRes.statusCode, openedRes.body).toBe(200);
    const opened = openedRes.json<OpenCharacterResult>();
    expect(opened).toMatchObject({ sessionId, writerEpoch: 1, dataEpoch: 1, version: 1, mapId: 'home' });
    const guard = headersOf(opened);
    let revision = opened.version;
    await enterBoutique(app, cookie, characterId, guard);

    const role: FashionRoleId = 'boutique_guide';
    const wage = DEFAULT_FASHION_WAGES[role];
    const initial = await economyOf(app, cookie, characterId);
    expect(initial.serverRevision).toBe(revision);
    expect(initial.coins).toBe(sumCash(starterCashBag()));

    const issued = okBody(
      await runCommand(
        app,
        characterId,
        {
          commandId: nextCommandId('issue'),
          expectedServerRevision: revision,
          command: { kind: 'issue_fashion_work', role, requestId: 'req_btq_http_1' },
        },
        { cookie, headers: guard },
      ),
      'issue fashion work',
    );
    expect(issued.replayed).toBe(false);
    expect(issued.serverRevision).toBe(revision + 1);
    const job = issued.projection.fashionJob as FashionJob;
    const jobId = job.jobId;
    expect(job).toMatchObject({
      role,
      stage: 'issued',
      sequence: 0,
      requestId: 'req_btq_http_1',
      wage,
      expiresAtMs: OPEN_MS + FASHION_JOB_TTL_MS,
    });
    expect(job.steps).toEqual(fashionRoleStepIds(role));
    expect(isFashionJobRequirements(role, job.requirements)).toBe(true);
    expect(isFashionRequirementSolvable(job.requirements)).toBe(true);
    expect(issued.detail).toMatchObject({
      reused: false,
      jobId,
      wage,
      estimatedWage: wage,
      expiresAtMs: OPEN_MS + FASHION_JOB_TTL_MS,
    });
    revision = issued.serverRevision;

    // 旧阶段（阶段已不是 issued 的指令）被拒且不推进工单
    const firstStepId = job.steps[0];
    const firstEvidence = guideEvidence(job.requirements, firstStepId);
    const wrongStage = await runCommand(
      app,
      characterId,
      {
        commandId: nextCommandId('adv_bad_stage'),
        expectedServerRevision: revision,
        command: {
          kind: 'advance_fashion_work',
          jobId,
          fromStage: 'active',
          stepId: firstStepId,
          sequence: 1,
          evidence: firstEvidence,
        },
      },
      { cookie, headers: guard },
    );
    expectFailed(wrongStage, 409, 'COMMAND_REJECTED', 'FASHION_STAGE_MISMATCH');
    const afterWrongStage = await economyOf(app, cookie, characterId);
    expect(afterWrongStage.serverRevision).toBe(revision);
    expect(afterWrongStage.fashionJob).toMatchObject({ jobId, stage: 'issued', sequence: 0 });

    // 按共享岗位步骤依次推进：每步证据先经共享纯规则校验，再经真实 HTTP 提交
    let current = job;
    for (let index = 0; index < job.steps.length; index += 1) {
      const stepId = current.steps[current.sequence];
      const evidence = guideEvidence(current.requirements, stepId);
      const probe = validateFashionAdvance({
        role: current.role,
        requirements: current.requirements,
        stepId,
        sequence: current.sequence + 1,
        progress: current.progress,
        evidence,
      });
      expect(probe.ok, stepId).toBe(true);
      const advanced = okBody(
        await runCommand(
          app,
          characterId,
          {
            commandId: nextCommandId('adv'),
            expectedServerRevision: revision,
            command: {
              kind: 'advance_fashion_work',
              jobId,
              fromStage: current.stage,
              stepId,
              sequence: current.sequence + 1,
              evidence,
            },
          },
          { cookie, headers: guard },
        ),
        `advance ${stepId}`,
      );
      expect(advanced.replayed).toBe(false);
      expect(advanced.serverRevision).toBe(revision + 1);
      const expectedStage = index + 1 === job.steps.length ? 'ready' : 'active';
      const nextJob = advanced.projection.fashionJob as FashionJob;
      expect(nextJob).toMatchObject({ jobId, sequence: index + 1, stage: expectedStage });
      expect(advanced.detail).toMatchObject({
        jobId,
        stage: expectedStage,
        sequence: index + 1,
        stepId,
        ready: expectedStage === 'ready',
        reused: false,
      });
      current = nextJob;
      revision = advanced.serverRevision;
    }
    expect(current.stage).toBe('ready');

    // 结算：服务端记一次工资、写入每日额度、清空未结工单
    const beforeSettle = await economyOf(app, cookie, characterId);
    expect(beforeSettle.coins).toBe(initial.coins);
    const completeRequest: CommandRequest = {
      commandId: nextCommandId('settle'),
      expectedServerRevision: revision,
      command: { kind: 'complete_fashion_work', jobId },
    };
    const settled = okBody(
      await runCommand(app, characterId, completeRequest, { cookie, headers: guard }),
      'settle fashion work',
    );
    expect(settled.replayed).toBe(false);
    expect(settled.serverRevision).toBe(revision + 1);
    expect(settled.detail).toMatchObject({
      jobId,
      stage: 'settled',
      wage,
      paidWage: wage,
      requestedWage: wage,
      creditedAmount: wage,
      reused: false,
      evidenceKey: `fashion_work:${jobId}`,
    });
    expect(settled.detail?.job).toMatchObject({ jobId, stage: 'settled', paidWage: wage });
    expect(settled.projection.fashionJob).toBeNull();
    expect(settled.projection.fashionNpcProofs).toEqual([]);
    expect(settled.projection.coins).toBe(beforeSettle.coins + wage);
    expect(sumCash(settled.projection.cashWallet)).toBe(beforeSettle.coins + wage);
    expect(settled.projection.fashionDailyQuota).toMatchObject({
      paidCount: 1,
      paidTotal: wage,
      remainingPaidJobs: 9,
      remainingWage: 50 - wage,
    });
    revision = settled.serverRevision;

    const settleReplay = okBody(
      await runCommand(app, characterId, completeRequest, { cookie, headers: guard }),
      'settle replay',
    );
    expect(settleReplay.replayed).toBe(true);
    expect(settleReplay.serverRevision).toBe(revision);
    expect(settleReplay.detail).toEqual(settled.detail);
    expect(settleReplay.projection.coins).toBe(beforeSettle.coins + wage);
    expect(settleReplay.projection.fashionDailyQuota).toMatchObject({ paidCount: 1, paidTotal: wage });
    expect(settleReplay.projection.fashionJob).toBeNull();

    // 换 commandId 再请求已完成工单：读到 settled 终态、不重复发工资
    const settleAgain = okBody(
      await runCommand(
        app,
        characterId,
        {
          commandId: nextCommandId('settle_again'),
          expectedServerRevision: revision,
          command: { kind: 'complete_fashion_work', jobId },
        },
        { cookie, headers: guard },
      ),
      'settled terminal reread',
    );
    expect(settleAgain.replayed).toBe(false);
    expect(settleAgain.serverRevision).toBe(revision + 1);
    expect(settleAgain.detail).toMatchObject({ reused: true, stage: 'settled', paidWage: wage, creditedAmount: 0 });
    expect(settleAgain.projection.coins).toBe(beforeSettle.coins + wage);
    expect(settleAgain.projection.fashionDailyQuota).toMatchObject({ paidCount: 1, paidTotal: wage });
    revision = settleAgain.serverRevision;

    // 取消未结工单：无工资、幂等终态、之后不能再结算
    const issued2 = okBody(
      await runCommand(
        app,
        characterId,
        {
          commandId: nextCommandId('issue2'),
          expectedServerRevision: revision,
          command: { kind: 'issue_fashion_work', role, requestId: 'req_btq_http_2' },
        },
        { cookie, headers: guard },
      ),
      'issue second job',
    );
    const job2 = issued2.projection.fashionJob as FashionJob;
    expect(job2.jobId).not.toBe(jobId);
    expect(job2.stage).toBe('issued');
    expect(issued2.detail).toMatchObject({ reused: false, jobId: job2.jobId });
    revision = issued2.serverRevision;

    const cancelRequest: CommandRequest = {
      commandId: nextCommandId('cancel'),
      expectedServerRevision: revision,
      command: { kind: 'cancel_fashion_work', jobId: job2.jobId },
    };
    const cancelled = okBody(
      await runCommand(app, characterId, cancelRequest, { cookie, headers: guard }),
      'cancel job',
    );
    expect(cancelled.replayed).toBe(false);
    expect(cancelled.serverRevision).toBe(revision + 1);
    expect(cancelled.detail).toMatchObject({
      jobId: job2.jobId,
      stage: 'cancelled',
      cancelled: true,
      expired: false,
      reused: false,
    });
    expect(cancelled.projection.fashionJob).toBeNull();
    expect(cancelled.projection.coins).toBe(beforeSettle.coins + wage);
    revision = cancelled.serverRevision;

    const cancelReplay = okBody(
      await runCommand(app, characterId, cancelRequest, { cookie, headers: guard }),
      'cancel replay',
    );
    expect(cancelReplay.replayed).toBe(true);
    expect(cancelReplay.serverRevision).toBe(revision);
    expect(cancelReplay.detail).toEqual(cancelled.detail);

    const cancelAgain = okBody(
      await runCommand(
        app,
        characterId,
        {
          commandId: nextCommandId('cancel_again'),
          expectedServerRevision: revision,
          command: { kind: 'cancel_fashion_work', jobId: job2.jobId },
        },
        { cookie, headers: guard },
      ),
      'cancel terminal reread',
    );
    expect(cancelAgain.replayed).toBe(false);
    expect(cancelAgain.serverRevision).toBe(revision + 1);
    expect(cancelAgain.detail).toMatchObject({ reused: true, stage: 'cancelled', cancelled: true, expired: false });
    expect(cancelAgain.projection.coins).toBe(beforeSettle.coins + wage);
    revision = cancelAgain.serverRevision;

    const completeCancelled = await runCommand(
      app,
      characterId,
      {
        commandId: nextCommandId('complete_cancelled'),
        expectedServerRevision: revision,
        command: { kind: 'complete_fashion_work', jobId: job2.jobId },
      },
      { cookie, headers: guard },
    );
    expectFailed(completeCancelled, 409, 'COMMAND_REJECTED', 'FASHION_JOB_TERMINAL');
    const afterCancelled = await economyOf(app, cookie, characterId);
    expect(afterCancelled.serverRevision).toBe(revision);
    expect(afterCancelled.coins).toBe(beforeSettle.coins + wage);
    expect(afterCancelled.fashionJob).toBeNull();

    // 过期 expectedServerRevision：拒绝，不开新单也不改版本
    const staleIssue = await runCommand(
      app,
      characterId,
      {
        commandId: nextCommandId('issue_stale_rev'),
        expectedServerRevision: revision - 1,
        command: { kind: 'issue_fashion_work', role, requestId: 'req_btq_http_stale' },
      },
      { cookie, headers: guard },
    );
    expectFailed(staleIssue, 409, 'SAVE_CONFLICT');
    const afterStaleIssue = await economyOf(app, cookie, characterId);
    expect(afterStaleIssue.fashionJob).toBeNull();
    expect(afterStaleIssue.serverRevision).toBe(revision);

    // 新标签页接管后，旧写入会话的新命令被拒；新会话可读取同一权威状态
    const session2 = 'sess_btq_t8_owner_b';
    const takenRes = await send(
      app,
      'POST',
      `/api/v1/characters/${characterId}/open`,
      { sessionId: session2, takeover: true },
      { cookie },
    );
    expect(takenRes.statusCode, takenRes.body).toBe(200);
    const taken = takenRes.json<OpenCharacterResult>();
    expect(taken).toMatchObject({ sessionId: session2, writerEpoch: 2, dataEpoch: 1, version: revision, mapId: 'home' });
    const newGuard = headersOf(taken);
    const staleWriter = await runCommand(
      app,
      characterId,
      {
        commandId: nextCommandId('issue_stale_writer'),
        expectedServerRevision: revision,
        command: { kind: 'issue_fashion_work', role, requestId: 'req_btq_http_stale_writer' },
      },
      { cookie, headers: guard },
    );
    expectFailed(staleWriter, 409, 'WRITER_EPOCH_STALE');
    const afterStaleWriter = await economyOf(app, cookie, characterId);
    expect(afterStaleWriter.fashionJob).toBeNull();
    expect(afterStaleWriter.serverRevision).toBe(revision);

    // 打烊后新签发工单属于新业务：SHOP_CLOSED，资产不变
    clockMs = CLOSED_MS;
    const closedIssue = await runCommand(
      app,
      characterId,
      {
        commandId: nextCommandId('issue_closed'),
        expectedServerRevision: revision,
        command: { kind: 'issue_fashion_work', role, requestId: 'req_btq_http_closed' },
      },
      { cookie, headers: newGuard },
    );
    expectFailed(closedIssue, 409, 'SHOP_CLOSED');
    const afterClosed = await economyOf(app, cookie, characterId);
    expect(afterClosed.fashionJob).toBeNull();
    expect(afterClosed.serverRevision).toBe(revision);
    expect(afterClosed.coins).toBe(beforeSettle.coins + wage);

    // 未登录 401；另一账号对首个账号的角色发命令与读取均为 404，且不改首个账号状态
    const noAuth = await send(app, 'POST', `/api/v1/saves/${characterId}/economy/commands`, {
      commandId: nextCommandId('issue_noauth'),
      expectedServerRevision: null,
      command: { kind: 'issue_fashion_work', role, requestId: 'req_btq_http_noauth' },
    });
    expect(noAuth.statusCode).toBe(401);
    expect(errorOf(noAuth.json()).code).toBe('AUTH_REQUIRED');

    const otherCookie = await registerUser(app, 'boutique_t8_other');
    const foreign = await runCommand(
      app,
      characterId,
      {
        commandId: nextCommandId('issue_foreign'),
        expectedServerRevision: null,
        command: { kind: 'issue_fashion_work', role, requestId: 'req_btq_http_foreign' },
      },
      { cookie: otherCookie, headers: playHeaders('sess_btq_t8_other_a', 1, 1) },
    );
    expectFailed(foreign, 404, 'NOT_FOUND');
    const foreignRead = await send(app, 'GET', `/api/v1/saves/${characterId}/economy`, undefined, { cookie: otherCookie });
    expect(foreignRead.statusCode).toBe(404);
    expect(errorOf(foreignRead.json()).code).toBe('NOT_FOUND');
    const finalProjection = await economyOf(app, cookie, characterId);
    expect(finalProjection.fashionJob).toBeNull();
    expect(finalProjection.serverRevision).toBe(revision);
    expect(finalProjection.coins).toBe(beforeSettle.coins + wage);
  });
});
