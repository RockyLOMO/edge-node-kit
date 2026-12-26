import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_OWNED_ITEMS,
  SAVE_SCHEMA_VERSION,
  SAVE_SLOTS,
  validateSaveBundle,
} from '../../../shared/save/save-schema.ts';
import {
  emptyCashBag,
  type CashBag,
  type DenomId,
} from '../../../shared/economy/economy.ts';
import type { EconomyCommandResult, EconomyProjectionDto } from '../../../shared/protocol.ts';
import type {
  CreateCharacterRequest,
  GetCharacterMapResult,
  SubmitActionsResult,
} from '../../../shared/save/playProtocol.ts';
import { buildNewCharacterBundle } from '../../src/save/newCharacter.ts';
import { registerAccount, createPlayCharacter, openPlaySession, seedCharacterState, setCashWallet } from '../playCharacterFixture.ts';
import {
  createTestApp,
  errorOf,
  sendWithObservedClock as send,
  type InjectResult,
  type TestApp,
} from '../helpers.ts';

const WIDE = {
  registerPerHour: 1000,
  loginPerQuarterHour: 1000,
  loginFailuresPerQuarterHour: 1000,
  takeoverPerQuarterHour: 1000,
};
/** 小镇当地 2026-12-10 12:00（Asia/Shanghai）：时尚馆 09:00–20:00、美容院 08:00–21:00 均营业。 */
const SHOP_OPEN_MS = Date.UTC(2026, 11, 10, 4, 0, 0);

let ctx: TestApp | null = null;
afterEach(async () => {
  await ctx?.cleanup();
  ctx = null;
});

let counter = 0;
const rid = (): string => `doc55_${(counter++).toString(36).padStart(8, '0')}`;

async function homeView(
  app: TestApp['app'],
  cookie: string,
  id: string,
  guard: Record<string, string>,
): Promise<GetCharacterMapResult> {
  const res = await send(app, 'GET', `/api/v1/characters/${id}/maps/home`, undefined, { cookie, headers: guard });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<GetCharacterMapResult>();
}

describe('55 号服务端存档：16 槽服饰与 MAX_OWNED_ITEMS=2048', () => {
  it('16 槽服饰（含 top/bottom/outerwear）经现行角色动作保存后原样读回', async () => {
    ctx = await createTestApp(WIDE);
    const app = ctx.app;
    const { cookie } = await registerAccount(app, 'doc55_v2');
    const id = 'doc55_v2_char';
    expect((await createPlayCharacter(app, cookie, id)).created).toBe(true);

    const outfit = {
      dress: 'dress_none',
      top: 'top_hoodie_star',
      bottom: 'bottom_academy_pleats',
      outerwear: 'outerwear_varsity',
      socks: 'socks_knee_ribbon',
      gloves: 'gloves_none',
    };
    const sessionId = 'sess_doc55_v2_a';
    const opened = await openPlaySession(app, cookie, id, sessionId);
    const guard = opened.headers;
    const submit = await send(
      app,
      'POST',
      `/api/v1/characters/${id}/actions`,
      {
        sessionId,
        writerEpoch: opened.writerEpoch,
        dataEpoch: opened.dataEpoch,
        version: opened.version,
        batchId: 'batch_doc55_v2',
        actions: [
          { opId: 'op_doc55_body', sequence: 1, mapId: 'home', dependsOn: [], action: { type: 'setAppearance', appearance: { bodyType: 'boy' } } },
          { opId: 'op_doc55_outfit', sequence: 2, mapId: 'home', dependsOn: [], action: { type: 'setOutfit', subject: 'self', outfit } },
        ],
      },
      { cookie, headers: guard },
    );
    expect(submit.statusCode, submit.body).toBe(200);
    const submitted = submit.json<SubmitActionsResult>();
    expect(submitted.results).toEqual([
      { opId: 'op_doc55_body', status: 'applied', version: opened.version + 1 },
      { opId: 'op_doc55_outfit', status: 'applied', version: opened.version + 2 },
    ]);
    expect(submitted.version).toBe(opened.version + 2);
    expect(SAVE_SCHEMA_VERSION).toBe(2);

    const loaded = await homeView(app, cookie, id, guard);
    const profile = loaded.view.profile as {
      schemaVersion?: number;
      appearance: Record<string, unknown>;
      outfit: Record<string, string>;
    };
    expect(profile.schemaVersion).toBe(SAVE_SCHEMA_VERSION);
    expect(profile.appearance).toMatchObject({ skin: 'peach', eyes: 'violet', bodyType: 'boy' });
    expect(Object.keys(profile.outfit).sort()).toEqual([...SAVE_SLOTS].sort());
    expect(profile.outfit).toMatchObject(outfit);
    expect(profile.outfit).toMatchObject({
      hairStyle: 'hair_long',
      hairColor: 'hairc_yellow',
      shoes: 'shoes_pink',
      crown: 'crown_gold',
      lips: 'lips_natural',
      blush: 'blush_pink',
    });

    const list = await send(app, 'GET', '/api/v1/characters', undefined, { cookie });
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json<{ characters: Array<Record<string, unknown>> }>().characters[0]).toMatchObject({
      characterId: id,
      appearance: { skin: 'peach', eyes: 'violet', bodyType: 'boy' },
      outfit,
    });
  });

  it('MAX_OWNED_ITEMS = 2048 边界校验：2048 件通过公开存档校验，2049 件拒绝', () => {
    expect(MAX_OWNED_ITEMS).toBe(2048);
    const request: CreateCharacterRequest = {
      characterId: 'doc55_items',
      nickname: '小莓',
      appearance: { skin: 'peach', eyes: 'violet' },
      pet: { kind: 'cat', name: '布丁' },
    };
    const bundle = buildNewCharacterBundle(request, SHOP_OPEN_MS);
    const inventory = bundle.profiles[0].inventory as { ownedItems: string[] };

    inventory.ownedItems = Array.from({ length: MAX_OWNED_ITEMS }, (_, i) => `item_55_${i.toString(36)}`);
    const exact = validateSaveBundle(bundle);
    expect(exact.ok, exact.ok ? '' : exact.errors.join('; ')).toBe(true);

    inventory.ownedItems = Array.from({ length: MAX_OWNED_ITEMS + 1 }, (_, i) => `item_55_${i.toString(36)}`);
    const overflow = validateSaveBundle(bundle);
    expect(overflow.ok).toBe(false);
    if (!overflow.ok) {
      expect(overflow.tooNew).toBe(false);
      expect(overflow.errors).toContain('profiles[0].inventory.ownedItems 列表过长（最多 2048）');
    }
  });
});

describe('55 号服务端经济：购买前的归属和衣柜容量校验、手持物的免费判定', () => {
  const catalog = JSON.parse(readFileSync(new URL('../../../game-client/public/content/items.json', import.meta.url), 'utf8')) as {
    items: Array<{ id: string; price: number; slot: string }>;
  };
  const priceOf = (id: string): number => {
    const item = catalog.items.find((it) => it.id === id);
    expect(item, id).toBeDefined();
    return item!.price;
  };
  type PaidBag = Partial<Record<DenomId, number>>;
  const PAID_DENOMS: ReadonlyArray<{ readonly id: DenomId; readonly value: number }> = [
    { id: 'bill_50', value: 50 },
    { id: 'bill_20', value: 20 },
    { id: 'bill_10', value: 10 },
    { id: 'bill_5', value: 5 },
    { id: 'coin_2', value: 2 },
    { id: 'coin_1', value: 1 },
  ];
  /** 恰好付出 total 的付款袋（面额从大到小凑，使用现行 CashBag 面额键） */
  const paidOf = (total: number): PaidBag => {
    const paid: PaidBag = {};
    let rem = Math.max(0, Math.floor(total));
    for (const denom of PAID_DENOMS) {
      const count = Math.floor(rem / denom.value);
      if (count > 0) paid[denom.id] = count;
      rem -= count * denom.value;
    }
    return paid;
  };
  /** 刚好付得起这几笔的随身钱包（现行 CashBag 格式），每笔都能照上面的付款袋正好付清、不用找零 */
  const walletFor = (totals: readonly number[]): CashBag => {
    const wallet = emptyCashBag();
    for (const total of totals) {
      for (const [denom, count] of Object.entries(paidOf(total))) {
        wallet[denom as DenomId] += count ?? 0;
      }
    }
    return wallet;
  };
  const fillerItems = (count: number): string[] =>
    Array.from({ length: count }, (_, i) => `filler_${i.toString(36).padStart(7, '0')}`);
  const seedCapacityState = (profile: Record<string, unknown>, ownedCount: number, totals: readonly number[]): void => {
    const inventory = profile.inventory as Record<string, unknown>;
    inventory.ownedItems = fillerItems(ownedCount);
    setCashWallet(profile, walletFor(totals));
  };

  const buy = (
    app: TestApp['app'],
    cookie: string,
    id: string,
    guard: Record<string, string>,
    rev: number,
    orderId: string,
    ids: readonly string[],
    total: number,
    scene = 'boutique',
  ): Promise<InjectResult> =>
    send(
      app,
      'POST',
      `/api/v1/saves/${id}/economy/commands`,
      {
        commandId: rid(),
        expectedServerRevision: rev,
        command: { kind: 'checkout_purchase', orderId, scene, paid: paidOf(total), goods: ids.map((itemId) => ({ kind: 'item', id: itemId, qty: 1 })) },
      },
      { cookie, headers: guard },
    );
  const projectionOf = async (app: TestApp['app'], cookie: string, id: string): Promise<EconomyProjectionDto> => {
    const res = await send(app, 'GET', `/api/v1/saves/${id}/economy`, undefined, { cookie });
    expect(res.statusCode, res.body).toBe(200);
    return res.json<EconomyProjectionDto>();
  };

  it('衣柜只剩最后两个位置：第 2047、2048 件能买，第 2049 件在扣款前被拒绝，钱包一分不少', async () => {
    ctx = await createTestApp({ ...WIDE, maxCharacters: 5 }, { nowMs: () => SHOP_OPEN_MS });
    const app = ctx.app;
    const id = 'char_cap_1';
    const { cookie, userId } = await registerAccount(app, 'doc55_cap_1');
    expect((await createPlayCharacter(app, cookie, id)).created).toBe(true);
    for (const itemId of ['dress_purple', 'dress_red', 'dress_green']) expect(priceOf(itemId), itemId).toBeGreaterThan(0);
    const last = priceOf('dress_green');
    const totals = [priceOf('dress_purple'), priceOf('dress_red'), last];
    seedCharacterState(ctx.config.dbFile, userId, id, (profile) => seedCapacityState(profile, MAX_OWNED_ITEMS - 2, totals));
    const opened = await openPlaySession(app, cookie, id, 'sess_cap_1_a');
    const guard = opened.headers;
    let rev = opened.version;

    const first = await buy(app, cookie, id, guard, rev, 'cap_1', ['dress_purple'], priceOf('dress_purple'));
    expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
    rev = first.json<EconomyCommandResult>().serverRevision;
    const second = await buy(app, cookie, id, guard, rev, 'cap_2', ['dress_red'], priceOf('dress_red'));
    expect(second.statusCode, JSON.stringify(second.json())).toBe(200);
    rev = second.json<EconomyCommandResult>().serverRevision;
    expect((await projectionOf(app, cookie, id)).coins).toBe(last);

    const third = await buy(app, cookie, id, guard, rev, 'cap_3', ['dress_green'], last);
    expect(third.statusCode).toBe(400);
    const error = errorOf(third.json());
    expect(error.code).toBe('COMMAND_REJECTED');
    expect(error.details).toMatchObject({
      reason: 'OWNED_ITEMS_FULL',
      maxOwnedItems: MAX_OWNED_ITEMS,
      currentOwnedItems: MAX_OWNED_ITEMS,
      adding: 1,
    });
    const after = await projectionOf(app, cookie, id);
    expect(after.coins, '被拒绝的订单不能扣钱').toBe(last);
    expect(after.ownedItems).toHaveLength(MAX_OWNED_ITEMS);
    expect(after.ownedItems).not.toContain('dress_green');
  });

  it('一单买两件但只剩一个位置：整单在扣款前拒绝；拆成一单一件就能买', async () => {
    ctx = await createTestApp({ ...WIDE, maxCharacters: 5 }, { nowMs: () => SHOP_OPEN_MS });
    const app = ctx.app;
    const id = 'char_cap_2';
    const { cookie, userId } = await registerAccount(app, 'doc55_cap_2');
    expect((await createPlayCharacter(app, cookie, id)).created).toBe(true);
    const purple = priceOf('dress_purple');
    const red = priceOf('dress_red');
    const both = purple + red;
    seedCharacterState(ctx.config.dbFile, userId, id, (profile) => seedCapacityState(profile, MAX_OWNED_ITEMS - 1, [purple, red]));
    const opened = await openPlaySession(app, cookie, id, 'sess_cap_2_a');
    const guard = opened.headers;
    const rev = opened.version;

    const two = await buy(app, cookie, id, guard, rev, 'cap_4', ['dress_purple', 'dress_red'], both);
    expect(two.statusCode).toBe(400);
    const error = errorOf(two.json());
    expect(error.code).toBe('COMMAND_REJECTED');
    expect(error.details).toMatchObject({
      reason: 'OWNED_ITEMS_FULL',
      currentOwnedItems: MAX_OWNED_ITEMS - 1,
      adding: 2,
    });
    const rejected = await projectionOf(app, cookie, id);
    expect(rejected.coins).toBe(both);
    expect(rejected.ownedItems).toHaveLength(MAX_OWNED_ITEMS - 1);

    const one = await buy(app, cookie, id, guard, rev, 'cap_5', ['dress_purple'], purple);
    expect(one.statusCode, JSON.stringify(one.json())).toBe(200);
    const after = await projectionOf(app, cookie, id);
    expect(after.ownedItems).toHaveLength(MAX_OWNED_ITEMS);
    expect(after.ownedItems).toContain('dress_purple');
    expect(after.coins).toBe(red);
  });

  it('空槽和只能由美容院服务解锁的发型不能靠结账进衣柜；公开的免费魔杖不拥有也能装备', async () => {
    ctx = await createTestApp({ ...WIDE, maxCharacters: 5 }, { nowMs: () => SHOP_OPEN_MS });
    const app = ctx.app;
    const id = 'char_grant_1';
    const { cookie, userId } = await registerAccount(app, 'doc55_grant');
    expect((await createPlayCharacter(app, cookie, id)).created).toBe(true);
    expect(priceOf('dress_none')).toBe(0);
    expect(priceOf('hair_bob')).toBe(0);
    expect(priceOf('wand_star')).toBe(0);
    expect(priceOf('hair_textured')).toBeGreaterThan(0);
    seedCharacterState(ctx.config.dbFile, userId, id, (profile) => {
      const inventory = profile.inventory as { ownedItems: string[] };
      inventory.ownedItems = inventory.ownedItems.filter(
        (itemId) => itemId !== 'wand_star' && itemId !== 'hair_bob' && itemId !== 'dress_none',
      );
    });
    const opened = await openPlaySession(app, cookie, id, 'sess_grant_1_a');
    const guard = opened.headers;
    let rev = opened.version;
    const seeded = await projectionOf(app, cookie, id);
    expect(seeded.ownedItems).not.toContain('wand_star');
    expect(seeded.ownedItems).not.toContain('hair_bob');
    expect(seeded.ownedItems).not.toContain('dress_none');

    // 只能由美容院服务解锁的发型（价格字段是服务价）也挡在付款之前：报的是「不能购买」而不是「钱不够」
    const attempts: Array<[string, 'boutique' | 'hair_salon', number]> = [
      ['dress_none', 'boutique', 0],
      ['hair_textured', 'hair_salon', priceOf('hair_textured')],
    ];
    for (const [index, [itemId, scene, total]] of attempts.entries()) {
      const res = await buy(app, cookie, id, guard, rev, `grant_${index}`, [itemId], total, scene);
      expect(res.statusCode, itemId).toBe(400);
      expect(errorOf(res.json()).code, itemId).toBe('COMMAND_REJECTED');
    }
    const owned = (await projectionOf(app, cookie, id)).ownedItems;
    expect(owned).not.toContain('dress_none');
    expect(owned).not.toContain('hair_textured');
    expect(owned).not.toContain('wand_star');

    // 公开的免费魔杖即使未收录在 ownedItems 里也能装备
    const equip = await send(
      app,
      'POST',
      `/api/v1/saves/${id}/economy/commands`,
      {
        commandId: rid(),
        expectedServerRevision: rev,
        command: { kind: 'equip_handheld', itemId: 'wand_star', slot: 'right_hand' },
      },
      { cookie, headers: guard },
    );
    expect(equip.statusCode, JSON.stringify(equip.json())).toBe(200);
    rev = equip.json<EconomyCommandResult>().serverRevision;
    expect(rev).toBeGreaterThan(opened.version);
    const held = await projectionOf(app, cookie, id);
    expect(held.ownedItems).not.toContain('wand_star');
    expect((held.physical as { hands: { right_hand: unknown } }).hands.right_hand).toEqual({
      kind: 'wand',
      itemId: 'wand_star',
    });

    // 发型不是手持物：即使用指令去装备也会被挡住（它不在手持目录里）
    const hairAsWand = await send(
      app,
      'POST',
      `/api/v1/saves/${id}/economy/commands`,
      {
        commandId: rid(),
        expectedServerRevision: rev,
        command: { kind: 'equip_handheld', itemId: 'hair_bob', slot: 'left_hand' },
      },
      { cookie, headers: guard },
    );
    expect(hairAsWand.statusCode).toBe(400);
    const hairError = errorOf(hairAsWand.json());
    expect(hairError.code).toBe('ITEM_ACTION_BLOCKED');
    expect(hairError.details).toMatchObject({ code: 'INVALID_HANDHELD' });
  });

  it('非法服饰 ID、非法外观数据与权威状态下未拥有的付费服饰一律拒收且不入库', async () => {
    ctx = await createTestApp(WIDE);
    const app = ctx.app;
    const id = 'char_invalid_outfit_1';
    const { cookie } = await registerAccount(app, 'doc55_invalid_outfit');
    expect((await createPlayCharacter(app, cookie, id)).created).toBe(true);
    const sessionId = 'sess_invalid_outfit_a';
    const opened = await openPlaySession(app, cookie, id, sessionId);
    const guard = opened.headers;
    const before = await homeView(app, cookie, id, guard);
    const beforeProfile = before.view.profile as { outfit: Record<string, string>; appearance: Record<string, unknown> };
    const beforeInventory = before.view.inventory as { ownedItems: string[]; walletMigratedV2?: boolean };
    expect(beforeInventory.walletMigratedV2).toBe(true);
    expect(beforeProfile.outfit).toMatchObject({ dress: 'dress_pink', top: 'top_none' });
    expect(beforeProfile.appearance).toMatchObject({ skin: 'peach', eyes: 'violet' });
    expect(beforeInventory.ownedItems).not.toContain('top_sweater_heart');

    const batch = await send(
      app,
      'POST',
      `/api/v1/characters/${id}/actions`,
      {
        sessionId,
        writerEpoch: opened.writerEpoch,
        dataEpoch: opened.dataEpoch,
        version: opened.version,
        batchId: 'batch_invalid_outfit',
        actions: [
          { opId: 'op_bad_item', sequence: 1, mapId: 'home', dependsOn: [], action: { type: 'setOutfit', subject: 'self', outfit: { top: 'illegal_fake_top_id' } } },
          { opId: 'op_bad_skin', sequence: 2, mapId: 'home', dependsOn: [], action: { type: 'setAppearance', appearance: { skin: 'alien' } } },
          { opId: 'op_bad_eyes', sequence: 3, mapId: 'home', dependsOn: [], action: { type: 'setAppearance', appearance: { eyes: 'laser' } } },
          { opId: 'op_bad_body', sequence: 4, mapId: 'home', dependsOn: [], action: { type: 'setAppearance', appearance: { bodyType: 'robot' } } },
          { opId: 'op_unowned_paid', sequence: 5, mapId: 'home', dependsOn: [], action: { type: 'setOutfit', subject: 'self', outfit: { dress: 'dress_none', top: 'top_sweater_heart' } } },
        ],
      },
      { cookie, headers: guard },
    );
    expect(batch.statusCode, batch.body).toBe(200);
    const result = batch.json<SubmitActionsResult>();
    expect(result.version).toBe(opened.version);
    expect(result.results).toEqual([
      { opId: 'op_bad_item', status: 'rejected', reason: 'invalid_action' },
      { opId: 'op_bad_skin', status: 'rejected', reason: 'invalid_action' },
      { opId: 'op_bad_eyes', status: 'rejected', reason: 'not_authorized' },
      { opId: 'op_bad_body', status: 'rejected', reason: 'invalid_action' },
      { opId: 'op_unowned_paid', status: 'rejected', reason: 'not_owned' },
    ]);

    // 读回确认仍保持原样
    const latest = await homeView(app, cookie, id, guard);
    const latestProfile = latest.view.profile as { outfit: Record<string, string>; appearance: Record<string, unknown> };
    const latestInventory = latest.view.inventory as { ownedItems: string[] };
    expect(latest.version).toBe(opened.version);
    expect(latestProfile.outfit).toMatchObject({ dress: 'dress_pink', top: 'top_none' });
    expect(latestProfile.appearance).toMatchObject({ skin: 'peach', eyes: 'violet' });
    expect(latestProfile.appearance.bodyType).toBeUndefined();
    expect(latestInventory.ownedItems).not.toContain('top_sweater_heart');
  });

  it('setOutfit 与 savePreset 与前端 isFreeToUse 口径一致：free_all 不在 ownedItems 时放行，未拥有付费与 service_only 仍拒收', async () => {
    ctx = await createTestApp(WIDE);
    const app = ctx.app;
    const id = 'char_free_policy_1';
    const { cookie, userId } = await registerAccount(app, 'doc55_free_policy');
    expect((await createPlayCharacter(app, cookie, id)).created).toBe(true);
    seedCharacterState(ctx.config.dbFile, userId, id, (profile) => {
      const inventory = profile.inventory as { ownedItems: string[] };
      inventory.ownedItems = inventory.ownedItems.filter(
        (itemId) => itemId !== 'shoes_high_canvas' && itemId !== 'hair_textured',
      );
    });
    const opened = await openPlaySession(app, cookie, id, 'sess_free_policy_a');
    const batch = await send(
      app,
      'POST',
      `/api/v1/characters/${id}/actions`,
      {
        sessionId: opened.sessionId,
        writerEpoch: opened.writerEpoch,
        dataEpoch: opened.dataEpoch,
        version: opened.version,
        batchId: 'batch_free_policy',
        actions: [
          { opId: 'op_free_shoes', sequence: 1, mapId: 'home', dependsOn: [], action: { type: 'setOutfit', subject: 'self', outfit: { shoes: 'shoes_high_canvas' } } },
          { opId: 'op_paid_top', sequence: 2, mapId: 'home', dependsOn: [], action: { type: 'setOutfit', subject: 'self', outfit: { dress: 'dress_none', top: 'top_sweater_heart' } } },
          { opId: 'op_service_hair_preset', sequence: 3, mapId: 'home', dependsOn: [], action: { type: 'savePreset', name: '未购发型', outfit: { hairStyle: 'hair_textured' } } },
        ],
      },
      { cookie, headers: opened.headers },
    );
    expect(batch.statusCode, batch.body).toBe(200);
    const result = batch.json<SubmitActionsResult>();
    expect(result.version).toBe(opened.version + 1);
    expect(result.results).toEqual([
      { opId: 'op_free_shoes', status: 'applied', version: opened.version + 1 },
      { opId: 'op_paid_top', status: 'rejected', reason: 'not_owned' },
      { opId: 'op_service_hair_preset', status: 'rejected', reason: 'not_owned' },
    ]);
  });
});
