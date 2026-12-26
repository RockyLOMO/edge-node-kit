/**
 * 74 号 §2A–B / A12：共享权威厨房用餐联系人名册回归。
 * 直接验证前后端共用的 `applyKitchenCommand`（纯 reducer）：
 * - HUMAN_NPC_IDS 25 位实名人类（含 chloe 与 6 位新邻居）均可邀请、入座、受赠人类餐；
 * - 旧动物别名 / 动物 ID / 昵称 / 原型键 / 格式非法 ID 拒绝且不写半截状态；
 * - 邀请、入座、取消、离场本身不发餐也不扣餐；仅合法 `kitchen_gift` 按 1 份守恒扣减；
 * - 保留重复邀请、取消后到达、错人/错 visitId、已 served 不可 cancel、10 分钟超时与来源校验。
 */
import { describe, expect, it } from 'vitest';
import { HUMAN_NPC_IDS, type HumanNpcId } from '../../../../shared/actor/residents';
import {
  applyKitchenCommand,
  type KitchenCommandContext,
  type KitchenCommandResult,
} from '../../../../shared/kitchen/kitchen';
import {
  defaultPhysicalInventory,
  type InventoryStack,
  type PhysicalInventoryState,
} from '../../../../shared/inventory/inventory';
import type { EconomyCommandPayload } from '../../../../shared/protocol';

const OWNER = 'char_meal_contacts';
const ACCESS_ID = 'ka_meal_contacts';
const NOW = 1_760_000_000_000;
const VISIT_TTL_MS = 10 * 60 * 1000;

const EXPECTED_HUMAN_NPC_IDS = [
  'claire', 'leo', 'ethan', 'anna', 'lily', 'princess',
  'owen', 'grace', 'david', 'sam', 'mia',
  'brown', 'lin', 'lucas', 'chloe', 'timmy', 'nora', 'iris', 'zoe',
  'june', 'kai', 'rue', 'finn', 'tess', 'hugo',
] as const;

const NEW_RESIDENT_IDS = ['june', 'kai', 'rue', 'finn', 'tess', 'hugo'] as const;

function dish(stackId: string, location: InventoryStack['location'], quantity = 1, sku = 'tomato_egg'): InventoryStack {
  return { stackId, itemKind: 'treat', sku, quantity, ownerId: OWNER, location };
}

function baseState(stacks: InventoryStack[] = []): PhysicalInventoryState {
  const state = defaultPhysicalInventory(OWNER);
  state.stacks = stacks;
  for (const stack of stacks) {
    if (stack.location.kind === 'hand') {
      state.hands[stack.location.slot] = { kind: 'stack', stackId: stack.stackId };
    }
  }
  return state;
}

function mealFixture(): PhysicalInventoryState {
  return baseState([
    dish('table_meal', { kind: 'home_container', containerId: 'dining_table' }, 2, 'tomato_egg'),
    dish('hand_meal', { kind: 'hand', slot: 'left_hand' }, 2, 'tomato_egg'),
    dish('pet_table', { kind: 'home_container', containerId: 'dining_table' }, 1, 'pet_fish_feast'),
    {
      stackId: 'fridge_apple',
      itemKind: 'pantry',
      sku: 'apple',
      quantity: 3,
      ownerId: OWNER,
      location: { kind: 'home_container', containerId: 'fridge' },
    },
  ]);
}

function inviteCmd(npcId: string): EconomyCommandPayload {
  return { kind: 'kitchen_visit', accessId: ACCESS_ID, op: 'invite', npcId };
}

function visitOpCmd(op: 'arrive' | 'cancel' | 'leave', npcId: string, visitId: string): EconomyCommandPayload {
  return { kind: 'kitchen_visit', accessId: ACCESS_ID, op, npcId, visitId };
}

function giftCmd(stackId: string, npcId: string, visitId?: string): EconomyCommandPayload {
  return {
    kind: 'kitchen_gift',
    accessId: ACCESS_ID,
    stackId,
    npcId,
    ...(visitId !== undefined ? { visitId } : {}),
  };
}

function run(
  state: PhysicalInventoryState,
  command: EconomyCommandPayload,
  opts: { now?: number; newId?: string } = {},
): KitchenCommandResult {
  const newId = opts.newId ?? 'visit_default_1';
  const ctx: KitchenCommandContext = {
    characterId: OWNER,
    commandId: `cmd_${newId}`,
    now: opts.now ?? NOW,
    newId,
  };
  return applyKitchenCommand(state, command, ctx);
}

function expectOk(result: KitchenCommandResult) {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(`expected ok, got ${result.code}`);
  return result;
}

function runRejected(
  state: PhysicalInventoryState,
  command: EconomyCommandPayload,
  code: string,
  opts: { now?: number; newId?: string } = {},
): void {
  const snapshot = structuredClone(state);
  const result = run(state, command, opts);
  expect(result).toEqual({ ok: false, code });
  expect(state).toEqual(snapshot);
}

function totalQuantity(stacks: readonly InventoryStack[]): number {
  return stacks.reduce((sum, s) => sum + s.quantity, 0);
}

describe('74 A12：共享实名居民名册与权威厨房用餐联系人', () => {
  it('HUMAN_NPC_IDS 是按约定顺序排列的 25 人唯一元组，HumanNpcId 类型可用', () => {
    expect(HUMAN_NPC_IDS).toEqual(EXPECTED_HUMAN_NPC_IDS);
    expect(HUMAN_NPC_IDS).toHaveLength(25);
    expect(new Set<string>(HUMAN_NPC_IDS).size).toBe(25);
    expect(HUMAN_NPC_IDS[14]).toBe('chloe');
    expect(HUMAN_NPC_IDS.slice(19)).toEqual(NEW_RESIDENT_IDS);

    const chloe: HumanNpcId = 'chloe';
    const hugo: HumanNpcId = 'hugo';
    expect(HUMAN_NPC_IDS).toContain(chloe);
    expect(HUMAN_NPC_IDS).toContain(hugo);
  });

  it('全部 25 位实名居民（含 chloe 与 6 位新邻居）均可邀请与入座，邀请/入座/取消/离场不发餐也不扣餐', () => {
    for (const npcId of HUMAN_NPC_IDS) {
      const visitId = `visit_${npcId}`;
      const initial = mealFixture();
      const initialStacks = structuredClone(initial.stacks);
      const initialHands = structuredClone(initial.hands);
      const initialTotal = totalQuantity(initial.stacks);

      const invited = expectOk(run(initial, inviteCmd(npcId), { newId: visitId, now: NOW }));
      expect(invited.state.kitchenV1?.visit).toEqual({
        id: visitId,
        npcId,
        status: 'invited',
        expiresAt: NOW + VISIT_TTL_MS,
      });
      expect(invited.detail).toMatchObject({ visitId, npcId, status: 'invited' });
      // 原 state 不被原地改写；库存数量、手槽、烹饪计数与作品均不变化
      expect(initial.kitchenV1?.visit).toBeNull();
      expect(invited.state.stacks).toEqual(initialStacks);
      expect(invited.state.hands).toEqual(initialHands);
      expect(totalQuantity(invited.state.stacks)).toBe(initialTotal);
      expect(invited.state.kitchenV1?.counts).toEqual({});
      expect(invited.state.kitchenV1?.works).toEqual([]);
      expect(invited.state.completedHomeRecipes).toEqual([]);
      expect(invited.state.revision).toBe(initial.revision + 1);

      const seated = expectOk(run(invited.state, visitOpCmd('arrive', npcId, visitId), { now: NOW + 1_000 }));
      expect(seated.state.kitchenV1?.visit).toMatchObject({ id: visitId, npcId, status: 'seated' });
      expect(seated.state.stacks).toEqual(initialStacks);
      expect(seated.state.hands).toEqual(initialHands);
      expect(seated.state.kitchenV1?.counts).toEqual({});

      // 上桌前取消与入座后离场都不动食物
      const left = expectOk(run(seated.state, visitOpCmd('leave', npcId, visitId), { now: NOW + 2_000 }));
      expect(left.detail).toMatchObject({ status: 'left', visit: null });
      expect(left.state.kitchenV1?.visit).toBeNull();
      expect(left.state.stacks).toEqual(initialStacks);
      expect(left.state.hands).toEqual(initialHands);

      const cancelledVisit = expectOk(run(baseState(initialStacks), inviteCmd(npcId), { newId: visitId, now: NOW })).state;
      const cancelled = expectOk(run(cancelledVisit, visitOpCmd('cancel', npcId, visitId), { now: NOW + 500 }));
      expect(cancelled.detail).toMatchObject({ status: 'cancelled', visit: null });
      expect(cancelled.state.kitchenV1?.visit).toBeNull();
      expect(cancelled.state.stacks).toEqual(initialStacks);
      expect(totalQuantity(cancelled.state.stacks)).toBe(initialTotal);
    }
  });

  it('Chloe 与 6 位新邻居可入座后享用桌上人类餐，也可接收随身手交；每次只扣 1 份', () => {
    const targets = ['chloe', ...NEW_RESIDENT_IDS] as const;
    for (const npcId of targets) {
      const visitId = `visit_${npcId}`;
      const initial = mealFixture();
      const invited = expectOk(run(initial, inviteCmd(npcId), { newId: visitId, now: NOW })).state;
      const seated = expectOk(run(invited, visitOpCmd('arrive', npcId, visitId), { now: NOW + 100 })).state;

      // 未入座前不能凭 visitId 吃桌上菜
      const invitedOnly = expectOk(run(initial, inviteCmd(npcId), { newId: visitId, now: NOW })).state;
      runRejected(invitedOnly, giftCmd('table_meal', npcId, visitId), 'WRONG_PLACE', { now: NOW + 50 });

      const served = expectOk(run(seated, giftCmd('table_meal', npcId, visitId), { now: NOW + 200 }));
      expect(served.detail).toMatchObject({ consumed: 1, npcId, stackId: 'table_meal', visitId });
      expect(served.detail.domainEvent).toMatchObject({ type: 'ItemGifted', npcId, visitId, sku: 'tomato_egg' });
      expect(served.state.kitchenV1?.visit).toMatchObject({ id: visitId, npcId, status: 'served' });
      expect(served.state.stacks.find((s) => s.stackId === 'table_meal')).toMatchObject({ quantity: 1 });
      expect(served.state.stacks.find((s) => s.stackId === 'hand_meal')).toMatchObject({ quantity: 2 });
      expect(totalQuantity(served.state.stacks)).toBe(totalQuantity(initial.stacks) - 1);
      expect(served.state.kitchenV1?.counts).toEqual({});
    }

    // 随身手交（无 visitId）：堆叠 2 份逐份扣减，最后一份扣完清空手槽且不产生新栈
    let state = baseState([dish('hand_meal', { kind: 'hand', slot: 'right_hand' }, 2, 'tomato_egg')]);
    const g1 = expectOk(run(state, giftCmd('hand_meal', 'hugo'), { newId: 'cmd_g1' }));
    expect(g1.state.hands.right_hand).toEqual({ kind: 'stack', stackId: 'hand_meal' });
    expect(g1.state.stacks).toHaveLength(1);
    expect(g1.state.stacks[0]).toMatchObject({ stackId: 'hand_meal', quantity: 1, ownerId: OWNER });
    state = g1.state;

    const g2 = expectOk(run(state, giftCmd('hand_meal', 'chloe'), { newId: 'cmd_g2' }));
    expect(g2.state.stacks).toEqual([]);
    expect(g2.state.hands.right_hand).toBeNull();
    expect(totalQuantity(g2.state.stacks)).toBe(0);
  });

  it('旧动物/别名 ID、昵称、原型/禁用键与未知居民 ID 在邀请/入座/赠餐均被拒绝（WRONG_PLACE）且不改状态', () => {
    const forbiddenContacts = [
      // 旧动物与拟人动物别名（客户端对话可映射，权威用餐联系人绝不收别名）
      'mimi', 'bear', 'kitty', 'fox', 'sheep',
      // 昵称 / 大小写变体 / 非本名
      'coco', 'Chloe', 'CLAIRE', 'June',
      // 原型链与常见禁用键（白名单 Set 不得误判）
      '__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty',
      // 未知居民 / 非居民槽位 ID
      'unknown_npc', 'player_1', 'pet_cat', 'cat', 't_mayor', 'a'.repeat(80),
    ];

    for (const npcId of forbiddenContacts) {
      const initial = mealFixture();

      // 1) invite 直接拒绝
      runRejected(initial, inviteCmd(npcId), 'WRONG_PLACE', { newId: 'visit_bad_contact' });

      // 2) gift 随身菜直接拒绝（即便手上有合法人类餐也不扣）
      runRejected(initial, giftCmd('hand_meal', npcId), 'WRONG_PLACE');

      // 3) gift 桌上菜即使带 visitId 也不扣（先放一份该 npcId 的 seated 访问以隔离联系人校验）
      const seatedState = mealFixture();
      seatedState.kitchenV1!.visit = {
        id: 'visit_seeded',
        npcId,
        status: 'seated',
        expiresAt: NOW + VISIT_TTL_MS,
      };
      runRejected(seatedState, giftCmd('table_meal', npcId, 'visit_seeded'), 'WRONG_PLACE', { now: NOW + 1 });

      // 4) arrive 即使存量 visit 指向该 ID，也重新校验联系人白名单
      const invitedState = mealFixture();
      invitedState.kitchenV1!.visit = {
        id: 'visit_seeded',
        npcId,
        status: 'invited',
        expiresAt: NOW + VISIT_TTL_MS,
      };
      runRejected(invitedState, visitOpCmd('arrive', npcId, 'visit_seeded'), 'WRONG_PLACE', { now: NOW + 1 });
    }
  });

  it('空串、超长、空白/标点/非 ASCII 与非字符串 npcId 按格式非法拒绝（INVALID_COMMAND）', () => {
    const malformed: unknown[] = [
      '',
      'chloe ',
      ' chloe',
      'chloe\nkai',
      'chloe!',
      'npc.chloe',
      '星语',
      'a'.repeat(81),
      null,
      undefined,
      123,
      true,
      { npcId: 'chloe' },
      ['chloe'],
    ];

    for (const npcId of malformed) {
      const initial = mealFixture();
      const rawVisit = inviteCmd('chloe') as unknown as Record<string, unknown>;
      rawVisit.npcId = npcId;
      runRejected(initial, rawVisit as unknown as EconomyCommandPayload, 'INVALID_COMMAND', { newId: 'visit_malformed' });

      const rawGift = giftCmd('hand_meal', 'chloe') as unknown as Record<string, unknown>;
      rawGift.npcId = npcId;
      runRejected(initial, rawGift as unknown as EconomyCommandPayload, 'INVALID_COMMAND');
    }
  });

  it('重复邀请、并发第二人、错 visitId/错人操作、取消后到达与已 served 取消均保持原拒绝规则', () => {
    const invited = expectOk(run(mealFixture(), inviteCmd('chloe'), { newId: 'visit_chloe', now: NOW })).state;

    // 重复邀请本人 / 邀请另一合法居民（含新邻居）均拒绝且不覆盖原访问
    runRejected(invited, inviteCmd('chloe'), 'WRONG_PLACE', { newId: 'visit_chloe_again' });
    runRejected(invited, inviteCmd('june'), 'WRONG_PLACE', { newId: 'visit_june_busy' });
    runRejected(invited, { kind: 'kitchen_visit', accessId: ACCESS_ID, op: 'invite', npcId: 'kai', visitId: 'visit_x' }, 'INVALID_COMMAND');
    const badOp = { kind: 'kitchen_visit', accessId: ACCESS_ID, op: 'open', npcId: 'chloe' } as unknown as EconomyCommandPayload;
    runRejected(invited, badOp, 'INVALID_COMMAND');

    // 错人 / 错 visitId 的 arrive、cancel、leave 全部拒绝
    runRejected(invited, visitOpCmd('arrive', 'june', 'visit_chloe'), 'WRONG_PLACE', { now: NOW + 10 });
    runRejected(invited, visitOpCmd('arrive', 'chloe', 'visit_other'), 'WRONG_PLACE', { now: NOW + 10 });
    runRejected(invited, visitOpCmd('cancel', 'june', 'visit_chloe'), 'WRONG_PLACE', { now: NOW + 10 });
    runRejected(invited, visitOpCmd('leave', 'chloe', 'visit_chloe'), 'WRONG_PLACE', { now: NOW + 10 });

    // 取消后 visit 清空，再 arrive 同一 visitId 拒绝
    const cancelled = expectOk(run(invited, visitOpCmd('cancel', 'chloe', 'visit_chloe'), { now: NOW + 20 })).state;
    expect(cancelled.kitchenV1?.visit).toBeNull();
    runRejected(cancelled, visitOpCmd('arrive', 'chloe', 'visit_chloe'), 'WRONG_PLACE', { now: NOW + 30 });

    // served 后不可当邀请 cancel，只能 leave；leave 后不可再重复 leave
    const seated = expectOk(run(invited, visitOpCmd('arrive', 'chloe', 'visit_chloe'), { now: NOW + 40 })).state;
    const served = expectOk(run(seated, giftCmd('table_meal', 'chloe', 'visit_chloe'), { now: NOW + 50 })).state;
    expect(served.kitchenV1?.visit?.status).toBe('served');
    runRejected(served, visitOpCmd('cancel', 'chloe', 'visit_chloe'), 'WRONG_PLACE', { now: NOW + 60 });
    const left = expectOk(run(served, visitOpCmd('leave', 'chloe', 'visit_chloe'), { now: NOW + 70 })).state;
    expect(left.kitchenV1?.visit).toBeNull();
    runRejected(left, visitOpCmd('leave', 'chloe', 'visit_chloe'), 'WRONG_PLACE', { now: NOW + 80 });
  });

  it('10 分钟真实时间超时边界保持不变：到期时刻起不可入座或凭 visitId 赠餐', () => {
    const visitId = 'visit_timeout_chloe';
    const expiresAt = NOW + VISIT_TTL_MS;
    const invited = expectOk(run(mealFixture(), inviteCmd('chloe'), { newId: visitId, now: NOW })).state;
    expect(invited.kitchenV1?.visit?.expiresAt).toBe(expiresAt);

    // 到期前 1ms 可正常入座并上桌赠餐
    const beforeExpiry = expectOk(run(invited, visitOpCmd('arrive', 'chloe', visitId), { now: expiresAt - 1 })).state;
    const served = expectOk(run(beforeExpiry, giftCmd('table_meal', 'chloe', visitId), { now: expiresAt - 1 })).state;
    expect(served.kitchenV1?.visit?.status).toBe('served');

    // 到期时刻（expiresAt <= now）arrive 拒绝，访问仍为 invited 不被部分改写
    runRejected(invited, visitOpCmd('arrive', 'chloe', visitId), 'WRONG_PLACE', { now: expiresAt });
    runRejected(invited, visitOpCmd('arrive', 'chloe', visitId), 'WRONG_PLACE', { now: expiresAt + 1 });

    // 入座后超过 expiresAt 才尝试上桌赠餐同样拒绝，菜不扣
    const seatedLate = expectOk(run(invited, visitOpCmd('arrive', 'chloe', visitId), { now: NOW + 100 })).state;
    runRejected(seatedLate, giftCmd('table_meal', 'chloe', visitId), 'WRONG_PLACE', { now: expiresAt });
    expect(totalQuantity(seatedLate.stacks)).toBe(totalQuantity(mealFixture().stacks));

    // 原 invited 访问过期后允许重新邀请新客人（沿用既有 active 判定）
    const reinvited = expectOk(run(invited, inviteCmd('june'), { newId: 'visit_after_expiry', now: expiresAt })).state;
    expect(reinvited.kitchenV1?.visit).toMatchObject({ id: 'visit_after_expiry', npcId: 'june', status: 'invited' });
    expect(reinvited.stacks).toEqual(invited.stacks);
  });

  it('库存守恒与来源校验不因联系人扩员放宽：宠物餐、非 treat、冰箱/餐桌错来源与错人均拒绝', () => {
    const initial = baseState([
      dish('pet_hand', { kind: 'hand', slot: 'left_hand' }, 1, 'pet_fish_feast'),
      dish('table_pet', { kind: 'home_container', containerId: 'dining_table' }, 1, 'pet_fish_feast'),
      dish('table_human', { kind: 'home_container', containerId: 'dining_table' }, 1, 'tomato_egg'),
      dish('fridge_human', { kind: 'home_container', containerId: 'fridge' }, 1, 'tomato_egg'),
      { stackId: 'pantry_tomato', itemKind: 'pantry', sku: 'tomato', quantity: 2, ownerId: OWNER, location: { kind: 'hand', slot: 'right_hand' } },
      { ...dish('foreign_meal', { kind: 'home_container', containerId: 'dining_table' }, 1, 'tomato_egg'), ownerId: 'other_char' },
    ]);
    const initialHands = structuredClone(initial.hands);

    // 宠物餐无论手交还是入座上桌都不能赠给人
    runRejected(initial, giftCmd('pet_hand', 'chloe'), 'WRONG_SOURCE');
    const seated = expectOk(run(initial, inviteCmd('chloe'), { newId: 'visit_src', now: NOW })).state;
    const seatedOk = expectOk(run(seated, visitOpCmd('arrive', 'chloe', 'visit_src'), { now: NOW + 10 })).state;
    runRejected(seatedOk, giftCmd('table_pet', 'chloe', 'visit_src'), 'WRONG_SOURCE', { now: NOW + 20 });

    // 非 treat（pantry）不能作为赠餐
    runRejected(initial, giftCmd('pantry_tomato', 'chloe'), 'WRONG_SOURCE');

    // 无 visitId 手交时，冰箱 / 餐桌上的食物不可远程赠送；他人所有物不可赠送
    runRejected(initial, giftCmd('fridge_human', 'chloe'), 'WRONG_SOURCE');
    runRejected(initial, giftCmd('table_human', 'chloe'), 'WRONG_SOURCE');
    runRejected(initial, giftCmd('foreign_meal', 'chloe'), 'WRONG_SOURCE');

    // 有 seated 访问但错人 / 错 visitId 吃桌上菜仍拒绝，食物守恒
    runRejected(seatedOk, giftCmd('table_human', 'june', 'visit_src'), 'WRONG_PLACE', { now: NOW + 30 });
    runRejected(seatedOk, giftCmd('table_human', 'chloe', 'visit_wrong'), 'WRONG_PLACE', { now: NOW + 30 });

    expect(initial.hands).toEqual(initialHands);
  });
});
