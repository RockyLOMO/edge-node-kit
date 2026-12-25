/**
 * 69 号现行协议：服务端权威字段与厨房/库存安全边界回归。
 *
 * 旧的整档 PUT 与客户端静默自动合并协议已退役；这里把仍有效的业务断言迁到
 * POST /api/v1/characters + open + actions 接口，并保留厨房存档 schema 的完整校验覆盖。
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  createEmptyKitchenState,
  validateNewCharacterKitchen,
  validateSaveBundle,
} from '../../../shared/save/save-schema.ts';
import type { GetCharacterMapResult, OpenCharacterResult, SubmitActionsResult } from '../../../shared/save/playProtocol.ts';
import { applyPlayAction } from '../../src/save/actionService.ts';
import { createBody } from '../characterFixture.ts';
import { makeBundle } from '../fixtures.ts';
import { createTestApp, errorOf, send, sessionCookieOf, type TestApp } from '../helpers.ts';

const API = '/api/v1';
const WIDE = { registerPerHour: 1000, loginPerQuarterHour: 1000, loginFailuresPerQuarterHour: 1000, takeoverPerQuarterHour: 1000 };
const PASSWORD = 'correct horse battery';
let ctx: TestApp | null = null;
afterEach(async () => {
  await ctx?.cleanup();
  ctx = null;
});

let seq = 0;
const uid = (prefix: string): string => `${prefix}_${(++seq).toString(36).padStart(8, '0')}`;

async function register(app: TestApp['app'], username: string): Promise<string> {
  const res = await send(app, 'POST', `${API}/auth/register`, { username, password: PASSWORD });
  expect(res.statusCode, `注册 ${username}`).toBe(201);
  return sessionCookieOf(res.headers['set-cookie']);
}

async function createCharacter(app: TestApp['app'], cookie: string, id = 'c1'): Promise<void> {
  const res = await send(app, 'POST', `${API}/characters`, createBody(id), { cookie });
  expect(res.statusCode, `建角 ${id}: ${res.body}`).toBe(200);
}

async function openCharacter(app: TestApp['app'], cookie: string, id: string, sessionId: string): Promise<OpenCharacterResult> {
  const res = await send(app, 'POST', `${API}/characters/${id}/open`, { sessionId }, { cookie });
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

const actionOf = (opId: string, action: Record<string, unknown>): ActionEnvelopeLike => ({
  opId,
  sequence: 1,
  mapId: 'home',
  dependsOn: [],
  action,
});

async function submitActions(
  app: TestApp['app'],
  cookie: string,
  opened: OpenCharacterResult,
  version: number,
  actions: ActionEnvelopeLike[],
  batchId = uid('batch'),
) {
  return send(
    app,
    'POST',
    `${API}/characters/c1/actions`,
    {
      sessionId: opened.sessionId,
      writerEpoch: opened.writerEpoch,
      dataEpoch: opened.dataEpoch,
      version,
      batchId,
      actions,
    },
    { cookie },
  );
}

async function homeView(app: TestApp['app'], cookie: string): Promise<GetCharacterMapResult> {
  const res = await send(app, 'GET', `${API}/characters/c1/maps/home`, undefined, { cookie });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<GetCharacterMapResult>();
}

const look = () => ({
  plate: 0,
  pieces: 4,
  mix: 0,
  browning: 0,
  water: 0,
  points: [{ x: 40, y: 50 }, { x: 60, y: 45 }, { x: 50, y: 60 }, { x: 70, y: 55 }],
});

const physical = (extra: Record<string, unknown> = {}): Record<string, any> => ({
  revision: 1,
  bags: [],
  stacks: [],
  hands: { left_hand: null, right_hand: null, twoHandTool: null },
  backBagId: null,
  completedHomeRecipes: [],
  selectedRecipeKey: null,
  firstUseGuidesDone: [],
  deliveries: [],
  ...extra,
});

const collectSession = () => ({
  id: 'ks_1',
  rev: 1,
  mode: 'guide',
  recipeKey: 'home:tomato_egg',
  phase: 'collect',
  anchor: 'fridge',
  lines: [{ stackId: 'stk_tray1', origin: { kind: 'home_container', containerId: 'fridge' }, originalStackId: 'stk_src1' }],
  createdAt: 100,
});
const trayStack = (id = 'stk_tray1', sessionId = 'ks_1') => ({
  stackId: id,
  itemKind: 'pantry',
  sku: 'egg',
  quantity: 1,
  ownerId: 'c1',
  location: { kind: 'kitchen_tray', sessionId },
});
const dishStack = (extra: Record<string, unknown> = {}) => ({
  stackId: 'stk_dish1',
  itemKind: 'treat',
  sku: 'tomato_egg',
  quantity: 1,
  ownerId: 'c1',
  location: { kind: 'home_container', containerId: 'fridge' },
  dishLook: { workId: 'cmd_work0001', look: look() },
  ...extra,
});
const validCollectPhysical = () =>
  physical({
    completedHomeRecipes: ['home:tomato_egg'],
    kitchenV1: {
      ...createEmptyKitchenState(['home:tomato_egg']),
      session: collectSession(),
      works: [{ workId: 'cmd_work0001', recipeKey: 'home:tomato_egg', at: 100, look: look() }],
    },
    stacks: [
      { stackId: 'stk_src1', itemKind: 'pantry', sku: 'egg', quantity: 1, ownerId: 'c1', location: { kind: 'home_container', containerId: 'fridge' } },
      trayStack(),
      dishStack(),
    ],
  });
const validCookedPhysical = () =>
  physical({
    completedHomeRecipes: ['home:tomato_egg'],
    kitchenV1: {
      ...createEmptyKitchenState(['home:tomato_egg']),
      session: {
        id: 'ks_2', rev: 3, mode: 'solo', recipeKey: 'home:tomato_egg', phase: 'cooked', anchor: 'counter',
        lines: [], outputId: 'stk_out', createdAt: 100,
      },
      works: [{ workId: 'cmd_work0001', recipeKey: 'home:tomato_egg', at: 100, look: look() }],
    },
    stacks: [
      {
        ...trayStack('stk_out', 'ks_2'),
        itemKind: 'treat', sku: 'tomato_egg', dishLook: { workId: 'cmd_work0001', look: look() },
      },
    ],
  });
const validTrayHandsPhysical = () =>
  physical({
    hands: { left_hand: null, right_hand: null, twoHandTool: { kind: 'tray', refId: 'ks_1', mapId: 'home' } },
    kitchenV1: { ...createEmptyKitchenState(), session: { ...collectSession(), phase: 'prepared', anchor: 'hands' } },
    stacks: [trayStack()],
  });
const bundleWithPhysical = (phys: Record<string, unknown>) =>
  makeBundle('c1', (p) => {
    p.inventory.physical = phys;
  });
const stackById = (p: Record<string, any>, stackId: unknown): Record<string, any> => {
  const stack = (p.stacks as Array<Record<string, any>>).find((s) => s.stackId === stackId);
  if (!stack) throw new Error(`测试夹具缺少栈 ${String(stackId)}`);
  return stack;
};
const dishWorkStack = (p: Record<string, any>): Record<string, any> => {
  const stack = (p.stacks as Array<Record<string, any>>).find((s) => Object.hasOwn(s, 'dishLook'));
  if (!stack) throw new Error('测试夹具缺少成品作品栈');
  return stack;
};
const workById = (p: Record<string, any>, workId = 'cmd_work0001'): Record<string, any> => {
  const works = Array.isArray(p.kitchenV1?.works) ? (p.kitchenV1.works as Array<Record<string, any>>) : [];
  const work = works.find((w) => w.workId === workId);
  if (!work) throw new Error(`测试夹具缺少作品 ${workId}`);
  return work;
};

describe('69 号：建角与服务端权威初始化', () => {
  it('只接受公开建角字段：伪造余额/库存/厨房、未知字段、旧整档请求体一律 400 且不建角', async () => {
    ctx = await createTestApp(WIDE);
    const app = ctx.app;
    const cookie = await register(app, 'auth_create');

    const invalidBodies: Array<[string, unknown]> = [
      ['伪造余额', { ...createBody('c1'), coins: 999 }],
      ['伪造库存', { ...createBody('c1'), inventory: { coins: 999, ownedItems: ['socks_pink'], physical: {} } }],
      ['伪造厨房', { ...createBody('c1'), physical: { kitchenV1: { counts: { 'home:tomato_egg': 2 } } } }],
      ['嵌套未知字段', { ...createBody('c1'), appearance: { skin: 'peach', eyes: 'violet', extra: true } }],
      ['角色 id 非法', { ...createBody('c1'), characterId: 'bad id' }],
      ['旧整档请求体', { format: 'dreamtown-save', formatVersion: 2, profiles: [makeBundle('c1').profiles[0]] }],
    ];
    for (const [label, body] of invalidBodies) {
      const res = await send(app, 'POST', `${API}/characters`, body, { cookie });
      expect(res.statusCode, label).toBe(400);
      expect(errorOf(res.body).code, label).toBe('VALIDATION_FAILED');
    }
    expect((await send(app, 'GET', `${API}/characters`, undefined, { cookie })).json<{ characters: unknown[] }>().characters).toEqual([]);

    const created = await send(app, 'POST', `${API}/characters`, createBody('c1'), { cookie });
    expect(created.statusCode, created.body).toBe(200);
    expect(created.json<{ summary: { coins: number } }>().summary.coins).toBe(60);
    const opened = await openCharacter(app, cookie, 'c1', 'sess_authority_1');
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

  it('新角色厨房校验：拒绝伪造的 counts / works / 成品栈 / 托盘栈 / 熟食 / 托盘双手工具', () => {
    const forged: Array<[string, Record<string, unknown>]> = [
      ['counts', physical({ kitchenV1: { ...createEmptyKitchenState(), counts: { 'home:tomato_egg': 2 } } })],
      ['works', physical({ kitchenV1: { ...createEmptyKitchenState(), works: [{ workId: 'cmd_work0001', recipeKey: 'home:tomato_egg', at: 10, look: look() }] } })],
      ['dishLook', physical({ stacks: [dishStack()] })],
      ['tray', physical({ kitchenV1: createEmptyKitchenState(), stacks: [trayStack()] })],
      ['homeTreat', physical({
        kitchenV1: createEmptyKitchenState(),
        stacks: [{ stackId: 'stk_treat', itemKind: 'treat', sku: 'tomato_egg', quantity: 1, ownerId: 'c1', location: { kind: 'home_container', containerId: 'fridge' } }],
      })],
      ['trayHands', physical({
        kitchenV1: createEmptyKitchenState(),
        hands: { left_hand: null, right_hand: null, twoHandTool: { kind: 'tray', refId: 'ks_1', mapId: 'home' } },
      })],
    ];
    for (const [label, phys] of forged) {
      const errors = validateNewCharacterKitchen(bundleWithPhysical(structuredClone(phys)).profiles[0]);
      expect(errors.length, label).toBeGreaterThan(0);
    }
    expect(validateNewCharacterKitchen(bundleWithPhysical(physical({ kitchenV1: createEmptyKitchenState() })).profiles[0])).toEqual([]);
  });
});

describe('69 号：外观、穿搭与库存权威边界', () => {
  it('瞳孔不可改、发型发色不可经换装覆盖、未拥有服饰拒绝；免费肤色、已拥有换装、预设与自定义食谱照常保存', async () => {
    ctx = await createTestApp(WIDE);
    const app = ctx.app;
    const cookie = await register(app, 'auth_authority');
    await createCharacter(app, cookie, 'c1');
    const opened = await openCharacter(app, cookie, 'c1', 'sess_authority_1');
    const starterOutfit = opened.view.profile.outfit as Record<string, string>;

    const eyes = await submitActions(app, cookie, opened, 1, [
      actionOf('op_eyes_1', { type: 'setAppearance', appearance: { eyes: 'green' } }),
    ]);
    expect(eyes.statusCode, eyes.body).toBe(200);
    const eyesBody = eyes.json<SubmitActionsResult>();
    expect(eyesBody.version).toBe(1);
    expect(eyesBody.results).toEqual([{ opId: 'op_eyes_1', status: 'rejected', reason: 'not_authorized' }]);

    const outfit = await submitActions(app, cookie, opened, 1, [
      actionOf('op_outfit_1', {
        type: 'setOutfit',
        subject: 'self',
        outfit: { hairStyle: 'hair_bob', hairColor: 'hairc_pink', dress: 'dress_blue' },
      }),
    ]);
    expect(outfit.statusCode, outfit.body).toBe(200);
    expect(outfit.json<SubmitActionsResult>()).toMatchObject({
      version: 2,
      results: [{ opId: 'op_outfit_1', status: 'applied', version: 2 }],
    });
    let home = await homeView(app, cookie);
    expect(home.view.profile).toMatchObject({
      appearance: { skin: 'peach', eyes: 'violet' },
      outfit: { hairStyle: 'hair_long', hairColor: 'hairc_yellow', dress: 'dress_blue' },
    });
    expect((home.view.inventory as { coins: number }).coins).toBe(60);

    const unowned = await submitActions(app, cookie, opened, 2, [
      actionOf('op_outfit_unowned_1', { type: 'setOutfit', subject: 'self', outfit: { socks: 'socks_pink' } }),
    ]);
    expect(unowned.statusCode, unowned.body).toBe(200);
    expect(unowned.json<SubmitActionsResult>()).toMatchObject({
      version: 2,
      results: [{ opId: 'op_outfit_unowned_1', status: 'rejected', reason: 'not_owned' }],
    });
    home = await homeView(app, cookie);
    expect((home.view.profile.outfit as Record<string, string>).socks).toBe('socks_none');

    const skin = await submitActions(app, cookie, opened, 2, [
      actionOf('op_skin_1', { type: 'setAppearance', appearance: { skin: 'honey' } }),
    ]);
    expect(skin.statusCode, skin.body).toBe(200);
    expect(skin.json<SubmitActionsResult>()).toMatchObject({
      version: 3,
      results: [{ opId: 'op_skin_1', status: 'applied', version: 3 }],
    });
    home = await homeView(app, cookie);
    expect(home.view.profile).toMatchObject({ appearance: { skin: 'honey', eyes: 'violet' } });

    const preset = await submitActions(app, cookie, opened, 3, [
      actionOf('op_preset_1', {
        type: 'savePreset',
        name: '日常',
        presetId: 'preset_1',
        outfit: { ...starterOutfit, dress: 'dress_blue', socks: 'socks_none', gloves: 'gloves_none' },
      }),
    ]);
    expect(preset.statusCode, preset.body).toBe(200);
    expect(preset.json<SubmitActionsResult>()).toMatchObject({
      version: 4,
      results: [{ opId: 'op_preset_1', status: 'applied', version: 4 }],
    });
    home = await homeView(app, cookie);
    let inventory = home.view.inventory as {
      coins: number;
      presets: Array<Record<string, unknown>>;
      customRecipes: Array<Record<string, unknown>>;
    };
    expect(inventory.presets).toHaveLength(1);
    expect(inventory.presets[0]).toMatchObject({
      id: 'preset_1',
      name: '日常',
      outfit: { dress: 'dress_blue', socks: 'socks_none', gloves: 'gloves_none' },
    });

    const badPreset = await submitActions(app, cookie, opened, 4, [
      actionOf('op_preset_2', { type: 'savePreset', name: '贵袜子', presetId: 'preset_2', outfit: { socks: 'socks_pink' } }),
    ]);
    expect(badPreset.statusCode, badPreset.body).toBe(200);
    expect(badPreset.json<SubmitActionsResult>()).toMatchObject({
      version: 4,
      results: [{ opId: 'op_preset_2', status: 'rejected', reason: 'not_owned' }],
    });
    home = await homeView(app, cookie);
    inventory = home.view.inventory as typeof inventory;
    expect(inventory.presets).toHaveLength(1);

    const custom = await submitActions(app, cookie, opened, 4, [
      actionOf('op_recipe_1', { type: 'saveCustomRecipe', recipe: { name: '自定义', recipe: 'cake', toppings: [] } }),
    ]);
    expect(custom.statusCode, custom.body).toBe(200);
    expect(custom.json<SubmitActionsResult>()).toMatchObject({
      version: 5,
      results: [{ opId: 'op_recipe_1', status: 'applied', version: 5 }],
    });
    home = await homeView(app, cookie);
    inventory = home.view.inventory as typeof inventory;
    expect(inventory.customRecipes).toHaveLength(1);
    expect(inventory.customRecipes[0]).toMatchObject({ name: '自定义', recipe: 'cake', toppings: [] });
    expect(inventory.coins).toBe(60);
    expect((home.view.profile.outfit as Record<string, string>)).toMatchObject({
      hairStyle: 'hair_long',
      hairColor: 'hairc_yellow',
      dress: 'dress_blue',
    });
  });
});

describe('69 号：厨房动作与事务边界', () => {
  it('新角色厨房为空；伪造作品偏好/非法结构逐项拒绝不推进版本；合法本地偏好更新但 kitchenV1 不变', async () => {
    ctx = await createTestApp(WIDE);
    const app = ctx.app;
    const cookie = await register(app, 'auth_kitchen');
    await createCharacter(app, cookie, 'c1');
    const opened = await openCharacter(app, cookie, 'c1', 'sess_kitchen_1');

    const initial = await homeView(app, cookie);
    let phys = (initial.view.inventory as { physical: { kitchenV1: unknown; stacks: unknown[]; selectedRecipeKey: string | null } }).physical;
    expect(phys.kitchenV1).toEqual(createEmptyKitchenState());
    expect(phys.stacks).toEqual([]);
    expect(phys.selectedRecipeKey).toBeNull();

    const rejected = await submitActions(app, cookie, opened, 1, [
      actionOf('op_pref_missing_1', { type: 'kitchenWorkPreference', workId: 'cmd_work0001', name: '番茄炒蛋' }),
      actionOf('op_pref_long_1', { type: 'kitchenWorkPreference', workId: 'cmd_work0001', name: '这是一个超过十二个字的作品名称' }),
      actionOf('op_recipe_bad_1', { type: 'setSelectedRecipeKey', recipeKey: 'not valid key' }),
    ]);
    expect(rejected.statusCode, rejected.body).toBe(200);
    const rejectedBody = rejected.json<SubmitActionsResult>();
    expect(rejectedBody.version).toBe(1);
    expect(rejectedBody.results).toEqual([
      { opId: 'op_pref_missing_1', status: 'rejected', reason: 'not_owned' },
      { opId: 'op_pref_long_1', status: 'rejected', reason: 'invalid_action' },
      { opId: 'op_recipe_bad_1', status: 'rejected', reason: 'invalid_action' },
    ]);
    expect(rejectedBody.delta.domains).toEqual([]);
    const afterRejected = await homeView(app, cookie);
    expect(afterRejected.version).toBe(1);
    phys = (afterRejected.view.inventory as { physical: typeof phys }).physical;
    expect(phys.kitchenV1).toEqual(createEmptyKitchenState());
    expect(phys.selectedRecipeKey).toBeNull();
    expect(phys.stacks).toEqual([]);

    const selected = await submitActions(app, cookie, opened, 1, [
      actionOf('op_recipe_ok_1', { type: 'setSelectedRecipeKey', recipeKey: 'home:tomato_egg' }),
    ]);
    expect(selected.statusCode, selected.body).toBe(200);
    expect(selected.json<SubmitActionsResult>()).toMatchObject({
      version: 2,
      results: [{ opId: 'op_recipe_ok_1', status: 'applied', version: 2 }],
    });
    const afterSelected = await homeView(app, cookie);
    phys = (afterSelected.view.inventory as { physical: typeof phys }).physical;
    expect(phys.selectedRecipeKey).toBe('home:tomato_egg');
    expect(phys.kitchenV1).toEqual(createEmptyKitchenState());
    expect((afterSelected.view.inventory as { kitchenWorkPrefs?: unknown }).kitchenWorkPrefs).toBeUndefined();

    const badAgain = await submitActions(app, cookie, opened, 2, [
      actionOf('op_recipe_bad_2', { type: 'setSelectedRecipeKey', recipeKey: 'bad key' }),
    ]);
    expect(badAgain.statusCode, badAgain.body).toBe(200);
    expect(badAgain.json<SubmitActionsResult>()).toMatchObject({
      version: 2,
      results: [{ opId: 'op_recipe_bad_2', status: 'rejected', reason: 'invalid_action' }],
    });
    const afterBad = await homeView(app, cookie);
    expect(afterBad.version).toBe(2);
    expect((afterBad.view.inventory as { physical: { selectedRecipeKey: string | null } }).physical.selectedRecipeKey).toBe('home:tomato_egg');
  });

  it('kitchenWorkPreference 走现行动作服务：在册作品可更新/清空偏好且不改写 kitchenV1', () => {
    const phys = physical({
      kitchenV1: {
        ...createEmptyKitchenState(['home:tomato_egg']),
        works: [{ workId: 'cmd_work0001', recipeKey: 'home:tomato_egg', at: 100, look: look() }],
      },
    });
    const bundle = bundleWithPhysical(structuredClone(phys) as Record<string, unknown>);
    applyPlayAction(
      bundle as any,
      { type: 'kitchenWorkPreference', workId: 'cmd_work0001', name: '番茄炒蛋', hidden: true } as any,
      'home',
      1000,
    );
    expect(bundle.profiles[0].inventory.kitchenWorkPrefs).toEqual({ cmd_work0001: { name: '番茄炒蛋', hidden: true } });
    expect(bundle.profiles[0].inventory.physical.kitchenV1).toEqual(phys.kitchenV1);

    applyPlayAction(bundle as any, { type: 'kitchenWorkPreference', workId: 'cmd_work0001' } as any, 'home', 1001);
    expect(bundle.profiles[0].inventory.kitchenWorkPrefs).toEqual({});
    expect(bundle.profiles[0].inventory.physical.kitchenV1).toEqual(phys.kitchenV1);
  });
});

describe('69 号：厨房存档 schema 校验', () => {
  it('厨房 schema：合法备菜/成品/双手托盘通过；非法计数、会话、托盘、孤栈、作品外观和偏好全部拒绝', () => {
    for (const [label, phys] of [
      ['空厨房', physical({ kitchenV1: createEmptyKitchenState() })],
      ['合法备菜', validCollectPhysical()],
      ['合法成品', validCookedPhysical()],
      ['合法双手托盘', validTrayHandsPhysical()],
    ] as const) {
      const res = validateSaveBundle(bundleWithPhysical(structuredClone(phys) as Record<string, unknown>));
      expect(res.ok, `${label}: ${res.ok ? '' : res.errors.join(' ')}`).toBe(true);
    }

    const cases: Array<[string, () => Record<string, any>]> = [
      ['非法计数 key', () => { const p = validCollectPhysical(); p.kitchenV1!.counts = { 'home:unknown_dish': 1 }; return p; }],
      ['计数超上限', () => { const p = validCollectPhysical(); p.kitchenV1!.counts = { 'home:tomato_egg': 1_000_000 }; return p; }],
      ['旧完成未计入 counts', () => { const p = validCollectPhysical(); p.kitchenV1!.counts = {}; return p; }],
      ['非 create 空 recipeKey', () => { const p = validCollectPhysical(); p.kitchenV1!.session!.recipeKey = null; return p; }],
      ['line 指向非托盘栈', () => { const p = validCollectPhysical(); stackById(p, 'stk_tray1').location = { kind: 'home_container', containerId: 'fridge' }; return p; }],
      ['托盘孤栈', () => { const p = validCollectPhysical(); p.stacks.push(trayStack('stk_extra', 'ks_1')); return p; }],
      ['托盘栈数量不是 1', () => { const p = validCollectPhysical(); stackById(p, 'stk_tray1').quantity = 2; return p; }],
      ['托盘容量超过 8', () => {
        const p = physical({
          kitchenV1: {
            ...createEmptyKitchenState(),
            session: {
              id: 'ks_1', rev: 1, mode: 'guide', recipeKey: 'home:tomato_egg', phase: 'collect', anchor: 'fridge', createdAt: 1,
              lines: [1, 2, 3, 4, 5].map((n) => ({ stackId: `stk_t${n}`, origin: { kind: 'home_container', containerId: 'fridge' }, originalStackId: `stk_s${n}` })),
            },
          },
          stacks: [1, 2, 3, 4, 5].map((n) => ({ stackId: `stk_t${n}`, itemKind: 'pantry', sku: 'chicken', quantity: 1, ownerId: 'c1', location: { kind: 'kitchen_tray', sessionId: 'ks_1' } })),
        });
        return p as Record<string, any>;
      }],
      ['origin 混用背包和手槽', () => { const p = validCollectPhysical(); (p.kitchenV1!.session!.lines[0] as any).origin = { kind: 'bag', bagId: 'bag_1', slot: 'left_hand' }; return p; }],
      ['成品阶段还有 lines', () => { const p = validCookedPhysical(); p.kitchenV1!.session!.lines = [collectSession().lines[0]]; return p; }],
      ['成品阶段缺 outputId', () => { const p = validCookedPhysical(); delete p.kitchenV1!.session!.outputId; return p; }],
      ['成品 outputId 指向非 treat', () => { const p = validCookedPhysical(); stackById(p, p.kitchenV1!.session!.outputId).itemKind = 'pantry'; return p; }],
      ['成品阶段残留其他托盘栈', () => { const p = validCookedPhysical(); p.stacks.push(trayStack('stk_extra', 'ks_2')); return p; }],
      ['dishLook 用在非 treat', () => { const p = validCollectPhysical(); dishWorkStack(p).itemKind = 'pantry'; return p; }],
      ['dishLook 数量不是 1', () => { const p = validCollectPhysical(); dishWorkStack(p).quantity = 2; return p; }],
      ['dishLook 用在甜点', () => { const p = validCollectPhysical(); dishWorkStack(p).sku = 'pink_donut'; return p; }],
      ['同一作品多个成品栈', () => { const p = validCollectPhysical(); p.stacks.push(dishStack({ stackId: 'stk_dish2', sku: 'fruit_salad' })); return p; }],
      ['works recipeKey 非法', () => { const p = validCollectPhysical(); workById(p).recipeKey = 'home:nope'; return p; }],
      ['works 重复 workId', () => { const p = validCollectPhysical(); p.kitchenV1!.works.push({ ...workById(p), at: 101 }); return p; }],
      ['look.pieces 非法', () => { const p = validCollectPhysical(); workById(p).look.pieces = 5; return p; }],
      ['look.points 为空', () => { const p = validCollectPhysical(); workById(p).look.points = []; return p; }],
      ['look 坐标越界', () => { const p = validCollectPhysical(); workById(p).look.points[0] = { x: 101, y: 50 }; return p; }],
      ['双手托盘会话 anchor 不是 hands', () => { const p = validTrayHandsPhysical(); p.kitchenV1!.session!.anchor = 'counter'; return p; }],
      ['双手托盘 refId 不匹配', () => { const p = validTrayHandsPhysical(); (p.hands.twoHandTool as any).refId = 'ks_other'; return p; }],
      ['双手托盘同时写手槽', () => { const p = validTrayHandsPhysical(); p.hands.left_hand = { kind: 'stack', stackId: 'stk_tray1' }; return p; }],
      ['kitchenWorkPrefs 超过 30 条', () => {
        const p = physical({ kitchenV1: createEmptyKitchenState() });
        const prefs: Record<string, { name: string }> = {};
        for (let i = 0; i < 31; i++) prefs[`cmd_w_${i}`] = { name: '菜' };
        return makeBundle('c1', (b) => { b.inventory.physical = p; b.inventory.kitchenWorkPrefs = prefs; }).profiles[0];
      }],
      ['kitchenWorkPrefs 名称过长', () => {
        const p = physical({ kitchenV1: createEmptyKitchenState() });
        return makeBundle('c1', (b) => { b.inventory.physical = p; b.inventory.kitchenWorkPrefs = { cmd_w1: { name: '这是一个超过十二个字的作品名称' } }; }).profiles[0];
      }],
      ['kitchenWorkPrefs 键非法', () => {
        const p = physical({ kitchenV1: createEmptyKitchenState() });
        return makeBundle('c1', (b) => { b.inventory.physical = p; b.inventory.kitchenWorkPrefs = { 'bad key': { hidden: true } }; }).profiles[0];
      }],
    ];
    for (const [label, make] of cases) {
      const profile = make();
      // 前两类直接测 physical，偏好类测试 built profile；都转成标准 bundle 校验
      const bundle = profile.profile && profile.inventory
        ? { ...makeBundle('c1'), profiles: [profile] }
        : bundleWithPhysical(profile);
      const res = validateSaveBundle(bundle);
      expect(res.ok, label).toBe(false);
    }
  });
});
