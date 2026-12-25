/**
 * 70 号 T7：单份无价值设计草稿（inventory.fashionDraft / fashionDraftRevision）。
 * 覆盖共享白名单、保存/清空/单调 revision、冲突拒绝、存档 schema 与真实动作会话/重放。
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_FASHION_DESIGN,
  FASHION_CUTS,
  fashionSeamPlan,
  type FashionDesign,
} from '../../../shared/actor/fashionDesign.ts';
import {
  FASHION_DRAFT_MAX_STEP,
  copyFashionDraft,
  fashionOperations,
  isFashionDraft,
  type FashionDraft,
} from '../../../shared/save/fashionDraft.ts';
import { validateSaveBundle } from '../../../shared/save/save-schema.ts';
import {
  applyPlayAction,
  PlayActionRejected,
} from '../../src/save/actionService.ts';
import { applySaveFashionDraft } from '../../src/save/fashionDraft.ts';
import type {
  CreateCharacterResult,
  GetCharacterMapResult,
  OpenCharacterResult,
  SubmitActionsResult,
} from '../../../shared/save/playProtocol.ts';
import { createTestApp, errorOf, send, sessionCookieOf, type TestApp } from '../helpers.ts';
import { makeBundle } from '../fixtures.ts';

const API = '/api/v1';
const WIDE = { registerPerHour: 1000, loginPerQuarterHour: 1000, loginFailuresPerQuarterHour: 1000, takeoverPerQuarterHour: 1000 };
const PASSWORD = 'correct horse battery';

let ctx: TestApp | null = null;
afterEach(async () => {
  await ctx?.cleanup();
  ctx = null;
});

const PLAIN_DESIGN: FashionDesign = { ...DEFAULT_FASHION_DESIGN };
const PLAIN_STEPS = fashionOperations(PLAIN_DESIGN).length;

function draft(patch: Partial<FashionDraft> = {}): FashionDraft {
  return {
    version: 1,
    id: 'design_test_1',
    mode: 'practice',
    design: { ...PLAIN_DESIGN },
    step: -1,
    wrap: false,
    assisted: [],
    revision: 1,
    ...patch,
  };
}

function bundleWith(mutate: (profile: any) => void = () => {}): any {
  return makeBundle('c1', (p) => {
    p.inventory.fashionDraftRevision = 0;
    mutate(p);
  });
}

function apply(bundle: any, action: unknown): void {
  applyPlayAction(bundle, action as any, 'home', 1_800_000_000_000);
}

function expectRejected(bundle: any, action: unknown, reason: string): void {
  const before = JSON.stringify(bundle);
  try {
    apply(bundle, action);
  } catch (error) {
    expect(error).toBeInstanceOf(PlayActionRejected);
    expect((error as PlayActionRejected).reason).toBe(reason);
    expect(JSON.stringify(bundle)).toBe(before);
    return;
  }
  throw new Error('Expected PlayActionRejected');
}

describe('70 号 T7 共享草稿白名单', () => {
  it('按版型生成完整有序工序：布、可选压花、逐片裁剪、逐缝缝合、可选装饰、压边/熨烫/翻面', () => {
    for (const cutId of Object.keys(FASHION_CUTS) as (keyof typeof FASHION_CUTS)[]) {
      for (const pattern of [0, 9]) {
        for (const ornament of [0, 1]) {
          const ops = fashionOperations({ ...PLAIN_DESIGN, cutId, pattern, ornament });
          expect(ops).toEqual([
            { action: 'cloth' },
            ...(pattern ? [{ action: 'print' }] : []),
            ...FASHION_CUTS[cutId].pieces.map((panel, index) => ({ action: 'cut', panel, index })),
            ...fashionSeamPlan(cutId).map(({ panel, index }) => ({ action: 'sew', panel, index })),
            ...(ornament ? [{ action: 'pin' }] : []),
            { action: 'edge' },
            { action: 'iron' },
            { action: 'flip' },
          ]);
          expect(new Set(ops.map((op) => JSON.stringify(op))).size).toBe(ops.length);
        }
      }
    }
  });

  it('只接受 8 个精确字段、合法设计、step -1..实际工序数、不重复的已完成步序号', () => {
    const rich: FashionDesign = { ...PLAIN_DESIGN, pattern: 9, ornament: 1 };
    expect(PLAIN_STEPS).toBeGreaterThan(1);
    expect(fashionOperations(rich)).toHaveLength(PLAIN_STEPS + 2);
    expect(isFashionDraft(draft())).toBe(true);
    expect(isFashionDraft(draft({ step: 0 }))).toBe(true);
    expect(isFashionDraft(draft({ step: PLAIN_STEPS, assisted: [0, 1, PLAIN_STEPS - 1] }))).toBe(true);
    expect(isFashionDraft(draft({ mode: 'personal', wrap: true, step: 4, assisted: [0, 2, 3], revision: 9 }))).toBe(true);
    expect(isFashionDraft(draft({ design: { ...PLAIN_DESIGN, pattern: 9 }, step: PLAIN_STEPS + 1 }))).toBe(true);
    expect(isFashionDraft(draft({ design: { ...PLAIN_DESIGN, ornament: 1 }, step: PLAIN_STEPS + 1 }))).toBe(true);
    expect(isFashionDraft(draft({ design: rich, step: PLAIN_STEPS + 2, assisted: [0, 2, PLAIN_STEPS + 1] }))).toBe(true);
    expect(isFashionDraft(copyFashionDraft(draft({ design: { ...PLAIN_DESIGN, pattern: 9 } })))).toBe(true);

    // 超过该设计实际工序数但小于 32：浏览器无法投影，服务端必须拒绝
    expect(PLAIN_STEPS + 1).toBeLessThan(FASHION_DRAFT_MAX_STEP);
    const bad: unknown[] = [
      null,
      [],
      { ...draft(), extra: true },
      (() => { const d = draft() as any; delete d.wrap; return d; })(),
      draft({ version: 2 as any }),
      draft({ id: '' }),
      draft({ id: 'bad id!' }),
      draft({ mode: 'order' as any }),
      draft({ mode: 'pet' as any }),
      draft({ step: -2 }),
      draft({ step: FASHION_DRAFT_MAX_STEP }),
      draft({ step: FASHION_DRAFT_MAX_STEP + 1 }),
      draft({ step: PLAIN_STEPS + 1 }),
      draft({ design: { ...PLAIN_DESIGN, pattern: 9 }, step: PLAIN_STEPS + 2 }),
      draft({ design: { ...PLAIN_DESIGN, ornament: 1 }, step: PLAIN_STEPS + 2 }),
      draft({ design: rich, step: PLAIN_STEPS + 3 }),
      draft({ step: 1.5 }),
      draft({ wrap: 'yes' as any }),
      draft({ revision: -1 }),
      draft({ revision: 1.5 }),
      draft({ step: 0, assisted: [0] }),
      draft({ step: 2, assisted: [-1] }),
      draft({ step: 2, assisted: [2] }),
      draft({ step: 2, assisted: [0.5] }),
      draft({ step: 2, assisted: [Number.MAX_SAFE_INTEGER] }),
      draft({ step: 2, assisted: '0' as any }),
      draft({ step: 2, assisted: [0, 0] }),
      draft({ step: PLAIN_STEPS, assisted: [1, 1] }),
      draft({ design: { ...PLAIN_DESIGN, cutId: 'D99' as any } }),
      draft({ design: { ...PLAIN_DESIGN, colorIndex: 24 } }),
      draft({ design: { ...PLAIN_DESIGN, pattern: 16 } }),
      draft({ design: { ...PLAIN_DESIGN, ornament: 12 } }),
      draft({ design: { ...PLAIN_DESIGN, edge: 6 } }),
      // 禁配矩阵：D02 禁牛仔、B03 禁缎面、裤子禁蕾丝/褶边、外套禁褶边
      draft({ design: { ...PLAIN_DESIGN, cutId: 'D02', fabric: 'denim' } }),
      draft({ design: { ...PLAIN_DESIGN, cutId: 'B03', fabric: 'satin' } }),
      draft({ design: { ...PLAIN_DESIGN, cutId: 'B02', edge: 2 } }),
      draft({ design: { ...PLAIN_DESIGN, cutId: 'O01', edge: 4 } }),
      draft({ design: { ...PLAIN_DESIGN, extra: 1 } as any }),
    ];
    for (const value of bad) expect(isFashionDraft(value), JSON.stringify(value)).toBe(false);
  });
});

describe('70 号 T7 服务端草稿动作', () => {
  it('首次保存把缺失的 revision 视为 0 并写为 1；保存/清空每次成功 +1，只动草稿字段', () => {
    const bundle = makeBundle('c1');
    const coinsBefore = bundle.profiles[0].inventory.coins;
    const physicalBefore = JSON.stringify(bundle.profiles[0].inventory.physical);
    apply(bundle, { type: 'saveFashionDraft', draft: draft({ step: 2, assisted: [1], revision: 1 }), expectedRevision: 0 });
    const inv = bundle.profiles[0].inventory;
    expect(inv.fashionDraftRevision).toBe(1);
    expect(inv.fashionDraft).toEqual({
      version: 1, id: 'design_test_1', mode: 'practice', design: { ...PLAIN_DESIGN },
      step: 2, wrap: false, assisted: [1], revision: 1,
    });
    expect(inv.coins).toBe(coinsBefore);
    expect(JSON.stringify(inv.physical)).toBe(physicalBefore);
    expect(validateSaveBundle(bundle).ok).toBe(true);

    apply(bundle, { type: 'saveFashionDraft', draft: draft({ mode: 'personal', wrap: true, step: 3, assisted: [0, 2], revision: 2 }), expectedRevision: 1 });
    expect(inv.fashionDraftRevision).toBe(2);
    expect(inv.fashionDraft).toMatchObject({ mode: 'personal', wrap: true, step: 3, assisted: [0, 2], revision: 2 });
    expect(validateSaveBundle(bundle).ok).toBe(true);

    apply(bundle, { type: 'saveFashionDraft', draft: null, expectedRevision: 2 });
    expect(inv.fashionDraftRevision).toBe(3);
    expect(inv.fashionDraft).toBeNull();
    expect(validateSaveBundle(bundle).ok).toBe(true);
  });

  it('只接受 expectedRevision 等于当前版本且 draft.revision === expectedRevision + 1', () => {
    const bundle = bundleWith();
    expectRejected(bundle, { type: 'saveFashionDraft', draft: draft({ revision: 1 }), expectedRevision: 3 }, 'conflict');
    expectRejected(bundle, { type: 'saveFashionDraft', draft: null, expectedRevision: 1 }, 'conflict');
    expectRejected(bundle, { type: 'saveFashionDraft', draft: draft({ revision: 0 }), expectedRevision: 0 }, 'invalid_action');
    expectRejected(bundle, { type: 'saveFashionDraft', draft: draft({ revision: 2 }), expectedRevision: 0 }, 'invalid_action');

    apply(bundle, { type: 'saveFashionDraft', draft: draft({ revision: 1 }), expectedRevision: 0 });
    expectRejected(bundle, { type: 'saveFashionDraft', draft: draft({ revision: 1 }), expectedRevision: 0 }, 'conflict');
    expectRejected(bundle, { type: 'saveFashionDraft', draft: draft({ revision: 1 }), expectedRevision: 1 }, 'invalid_action');
    expectRejected(bundle, { type: 'saveFashionDraft', draft: null, expectedRevision: 0 }, 'conflict');
    apply(bundle, { type: 'saveFashionDraft', draft: draft({ revision: 2, step: 1 }), expectedRevision: 1 });
    expect(bundle.profiles[0].inventory.fashionDraftRevision).toBe(2);
  });

  it('严格拒绝未知字段、非法草稿、坏 expectedRevision 且不留下部分修改', () => {
    const bundle = bundleWith();
    const stale = bundleWith((p: any) => {
      p.inventory.fashionDraft = draft({ revision: 1 });
      p.inventory.fashionDraftRevision = 1;
    });
    const badActions: unknown[] = [
      { type: 'saveFashionDraft', draft: draft(), expectedRevision: 0, reward: 99 },
      { type: 'saveFashionDraft', draft: draft(), expectedRevision: 0, playerId: 'other' },
      { type: 'saveFashionDraft', draft: draft(), expectedRevision: -1 },
      { type: 'saveFashionDraft', draft: draft(), expectedRevision: 0.5 },
      { type: 'saveFashionDraft', draft: draft(), expectedRevision: '0' },
      { type: 'saveFashionDraft', draft: undefined, expectedRevision: 0 },
      { type: 'saveFashionDraft', draft: draft({ extra: 1 } as any), expectedRevision: 0 },
      { type: 'saveFashionDraft', draft: draft({ step: 33 }), expectedRevision: 0 },
      { type: 'saveFashionDraft', draft: draft({ assisted: [0], step: 0 }), expectedRevision: 0 },
      { type: 'saveFashionDraft', draft: draft({ design: { ...PLAIN_DESIGN, cutId: 'D02', fabric: 'denim' } }), expectedRevision: 0 },
      { type: 'saveFashionDraft', draft: draft({ mode: 'order' as any }), expectedRevision: 0 },
    ];
    for (const action of badActions) expectRejected(bundle, action, 'invalid_action');

    // 当前版本本身损坏时不覆盖
    const corrupted = bundleWith((p: any) => { p.inventory.fashionDraftRevision = -5; });
    expectRejected(corrupted, { type: 'saveFashionDraft', draft: null, expectedRevision: 0 }, 'invalid_state');
    expect(stale.profiles[0].inventory.fashionDraftRevision).toBe(1);
  });

  it('存档 schema 接受合法草稿并拒绝伪造字段/禁配/版本不一致', () => {
    const good = bundleWith((p: any) => {
      p.inventory.fashionDraft = draft({ revision: 1, step: 2, assisted: [0] });
      p.inventory.fashionDraftRevision = 1;
    });
    expect(validateSaveBundle(good).ok).toBe(true);
    const cleared = bundleWith((p: any) => {
      p.inventory.fashionDraft = null;
      p.inventory.fashionDraftRevision = 4;
    });
    expect(validateSaveBundle(cleared).ok).toBe(true);

    const extra = bundleWith((p: any) => {
      p.inventory.fashionDraft = { ...draft({ revision: 1 }), coins: 999 };
      p.inventory.fashionDraftRevision = 1;
    });
    expect(validateSaveBundle(extra).ok).toBe(false);

    const banned = bundleWith((p: any) => {
      p.inventory.fashionDraft = draft({ revision: 1, design: { ...PLAIN_DESIGN, cutId: 'D02', fabric: 'denim' } });
      p.inventory.fashionDraftRevision = 1;
    });
    expect(validateSaveBundle(banned).ok).toBe(false);

    const mismatch = bundleWith((p: any) => {
      p.inventory.fashionDraft = draft({ revision: 2 });
      p.inventory.fashionDraftRevision = 1;
    });
    expect(validateSaveBundle(mismatch).ok).toBe(false);

    const badRevision = bundleWith((p: any) => {
      p.inventory.fashionDraftRevision = -1;
    });
    expect(validateSaveBundle(badRevision).ok).toBe(false);
  });

  it('直接调用执行器时拒绝非对象存档与未知动作键', () => {
    const reject = (reason: string): never => { throw new Error(reason); };
    expect(() => applySaveFashionDraft({}, { type: 'saveFashionDraft', draft: null, expectedRevision: 0 }, reject)).toThrow('invalid_state');
    expect(() => applySaveFashionDraft({ inventory: {} }, { type: 'saveFashionDraft', draft: null, expectedRevision: 0, extra: 1 }, reject)).toThrow('invalid_action');
  });
});

describe('70 号 T7 真实动作会话、重放与冲突', () => {
  it('新角色经 /actions 保存草稿、replay 不重复递增、过期 expectedRevision 走 conflict、清空后为 null', async () => {
    ctx = await createTestApp(WIDE);
    const reg = await send(ctx.app, 'POST', `${API}/auth/register`, { username: 'draft_owner', password: PASSWORD });
    expect(reg.statusCode).toBe(201);
    const cookie = sessionCookieOf(reg.headers['set-cookie']);
    const id = 'char_draft_1';
    const sessionId = 'sess_draft_a';
    const guard = {
      'x-play-session': sessionId,
      'x-writer-epoch': '1',
      'x-data-epoch': '1',
    };
    const created = await send(ctx.app, 'POST', `${API}/characters`, {
      characterId: id, nickname: '小莓', appearance: { skin: 'peach', eyes: 'violet' }, pet: { kind: 'cat', name: '布丁' },
    }, { cookie });
    expect(created.statusCode).toBe(200);
    expect(created.json<CreateCharacterResult>().characterId).toBe(id);

    const opened = await send(ctx.app, 'POST', `${API}/characters/${id}/open`, { sessionId }, { cookie });
    expect(opened.statusCode).toBe(200);
    const openView = opened.json<OpenCharacterResult>();
    expect(openView.writerEpoch).toBe(1);
    expect(openView.dataEpoch).toBe(1);
    expect(openView.version).toBe(1);

    const app = ctx.app;
    const submit = (body: Record<string, unknown>, headers: Record<string, string> = guard) =>
      send(app, 'POST', `${API}/characters/${id}/actions`, {
        sessionId, writerEpoch: 1, dataEpoch: 1, ...body,
      }, { cookie, headers });

    // 普通写入会话/版本保护仍生效：错误会话或过期版本不进入动作执行
    const wrongSession = await submit({
      sessionId: 'sess_draft_other', version: 1, batchId: 'batch_draft_wrong',
      actions: [{ opId: 'op_draft_wrong', sequence: 1, mapId: 'home', dependsOn: [], action: { type: 'saveFashionDraft', draft: draft(), expectedRevision: 0 } }],
    }, { ...guard, 'x-play-session': 'sess_draft_other' });
    expect(wrongSession.statusCode).toBe(409);
    expect(errorOf(wrongSession.body).code).toBe('WRITER_EPOCH_STALE');

    const wrongVersion = await submit({
      version: 99, batchId: 'batch_draft_ver', actions: [{ opId: 'op_draft_ver', sequence: 1, mapId: 'home', dependsOn: [], action: { type: 'saveFashionDraft', draft: draft(), expectedRevision: 0 } }],
    });
    expect(wrongVersion.statusCode).toBe(409);
    expect(errorOf(wrongVersion.body).code).toBe('VERSION_CONFLICT');

    const firstBody = {
      version: 1,
      batchId: 'batch_draft_save_1',
      actions: [{ opId: 'op_draft_save_1', sequence: 1, mapId: 'home', dependsOn: [], action: { type: 'saveFashionDraft', draft: draft({ revision: 1, step: 0 }), expectedRevision: 0 } }],
    };
    const first = await submit(firstBody);
    expect(first.statusCode).toBe(200);
    const firstResult = first.json<SubmitActionsResult>();
    expect(firstResult).toMatchObject({ version: 2 });
    expect(firstResult.results).toEqual([{ opId: 'op_draft_save_1', status: 'applied', version: 2 }]);
    expect(firstResult.delta.domains.map((d) => d.domainKey)).toContain('core');

    const view1 = await send(ctx.app, 'GET', `${API}/characters/${id}/maps/home`, undefined, { cookie, headers: guard });
    expect(view1.statusCode).toBe(200);
    const inv1 = view1.json<GetCharacterMapResult>().view.inventory as Record<string, any>;
    expect(inv1.fashionDraftRevision).toBe(1);
    expect(inv1.fashionDraft).toEqual(draft({ revision: 1, step: 0 }));

    // 同一 opId/同一内容重放：返回原回执，不重复保存/递增
    const replay = await submit({ ...firstBody, version: 2 });
    expect(replay.statusCode).toBe(200);
    const replayed = replay.json<SubmitActionsResult>();
    expect(replayed.version).toBe(2);
    expect(replayed.results).toEqual([{ opId: 'op_draft_save_1', status: 'applied', replayed: true, version: 2 }]);
    expect(replayed.delta.domains).toEqual([]);

    // 同一 opId 换内容：409 OP_ID_REUSED
    const reuse = await submit({
      version: 2,
      batchId: 'batch_draft_reuse',
      actions: [{ opId: 'op_draft_save_1', sequence: 1, mapId: 'home', dependsOn: [], action: { type: 'saveFashionDraft', draft: draft({ revision: 1, step: 1 }), expectedRevision: 0 } }],
    });
    expect(reuse.statusCode).toBe(409);
    expect(errorOf(reuse.body).code).toBe('OP_ID_REUSED');

    // 过期 expectedRevision：动作被拒绝为 conflict，版本与云端草稿保持原样
    const stale = await submit({
      version: 2,
      batchId: 'batch_draft_stale',
      actions: [
        { opId: 'op_draft_save_old', sequence: 1, mapId: 'home', dependsOn: [], action: { type: 'saveFashionDraft', draft: draft({ revision: 1, step: 5 }), expectedRevision: 0 } },
        { opId: 'op_draft_save_new', sequence: 2, mapId: 'home', dependsOn: ['op_draft_save_old'], action: { type: 'saveFashionDraft', draft: draft({ revision: 2, step: 1 }), expectedRevision: 1 } },
      ],
    });
    expect(stale.statusCode).toBe(200);
    const staleResult = stale.json<SubmitActionsResult>();
    expect(staleResult.version).toBe(2);
    expect(staleResult.results).toEqual([
      { opId: 'op_draft_save_old', status: 'rejected', reason: 'conflict' },
      { opId: 'op_draft_save_new', status: 'rejected', reason: 'dependency_failed' },
    ]);

    const next = await submit({
      version: 2,
      batchId: 'batch_draft_save_2',
      actions: [{ opId: 'op_draft_save_2', sequence: 1, mapId: 'home', dependsOn: [], action: { type: 'saveFashionDraft', draft: draft({ revision: 2, step: 2, assisted: [0] }), expectedRevision: 1 } }],
    });
    expect(next.statusCode).toBe(200);
    expect(next.json<SubmitActionsResult>()).toMatchObject({
      version: 3,
      results: [{ opId: 'op_draft_save_2', status: 'applied', version: 3 }],
    });

    const cleared = await submit({
      version: 3,
      batchId: 'batch_draft_clear',
      actions: [{ opId: 'op_draft_clear', sequence: 1, mapId: 'home', dependsOn: [], action: { type: 'saveFashionDraft', draft: null, expectedRevision: 2 } }],
    });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json<SubmitActionsResult>()).toMatchObject({
      version: 4,
      results: [{ opId: 'op_draft_clear', status: 'applied', version: 4 }],
    });

    const view2 = await send(ctx.app, 'GET', `${API}/characters/${id}/maps/home`, undefined, { cookie, headers: guard });
    const inv2 = view2.json<GetCharacterMapResult>().view.inventory as Record<string, any>;
    expect(inv2.fashionDraftRevision).toBe(3);
    expect(inv2.fashionDraft).toBeNull();

    // 打开投影写回读取：重新 open 仍看到清空后的最新版本
    const reopened = await send(ctx.app, 'POST', `${API}/characters/${id}/open`, { sessionId: 'sess_draft_b', takeover: true }, { cookie });
    expect(reopened.statusCode).toBe(200);
    const reopenedView = reopened.json<OpenCharacterResult>();
    expect(reopenedView.version).toBe(4);
    expect((reopenedView.view.inventory as Record<string, any>).fashionDraftRevision).toBe(3);
    expect((reopenedView.view.inventory as Record<string, any>).fashionDraft).toBeNull();
  });
});
