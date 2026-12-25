import { describe, expect, it } from 'vitest';
import { mergeSceneMoves } from '../../src/save/mergeSceneMoves.ts';
import { defaultBedroomItems } from '../../src/save/starter/defaults.ts';

interface SceneItem {
  instanceId: string;
  defId: string;
  location: Record<string, any>;
  state: Record<string, any>;
}

type RejectCode = 'invalid_action' | 'invalid_state';

class SceneMoveRejected extends Error {
  readonly code: RejectCode;
  constructor(code: RejectCode, message: string) {
    super(message);
    this.code = code;
    this.name = 'SceneMoveRejected';
  }
}

const reject = (code: RejectCode, message: string): never => {
  throw new SceneMoveRejected(code, message);
};

const bedroom = (): SceneItem[] => defaultBedroomItems() as unknown as SceneItem[];

const byId = (items: SceneItem[], instanceId: string): SceneItem => {
  const item = items.find((entry) => entry.instanceId === instanceId);
  if (!item) throw new Error(`测试数据缺少物品 ${instanceId}`);
  return item;
};

const moveTo = (items: SceneItem[], instanceId: string, location: Record<string, any>): SceneItem => ({
  ...byId(items, instanceId),
  location,
});

const toyboxSlot = (slotId: string): Record<string, any> => ({
  kind: 'container',
  owner: { kind: 'builtin', id: 'bedroom_toybox' },
  slotId,
});

const rightHand = (): Record<string, any> => ({ kind: 'hand', actorId: 'player', slot: 'right' });

const expectReject = (run: () => unknown, code: RejectCode, messagePart?: RegExp): SceneMoveRejected => {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(SceneMoveRejected);
    const rejection = error as SceneMoveRejected;
    expect(rejection.code).toBe(code);
    if (messagePart) expect(rejection.message).toMatch(messagePart);
    return rejection;
  }
  throw new Error('预期 mergeSceneMoves 抛出拒绝错误，但实际成功返回');
};

const NIGHTSTAND_TOP = {
  kind: 'anchor',
  owner: { kind: 'builtin', id: 'bedroom_nightstand' },
  anchorId: 'top',
};

describe('mergeSceneMoves', () => {
  it('bi_teddy_1 从床→右手→玩具箱 slot_2 依次合并成功，保留其余 7 项且不修改任何输入', () => {
    const existing = bedroom();
    const existingBefore = structuredClone(existing);

    const toHand = moveTo(existing, 'bi_teddy_1', rightHand());
    const toHandBefore = structuredClone(toHand);
    const afterHand = mergeSceneMoves(existing, [toHand], reject);

    expect(existing).toEqual(existingBefore);
    expect(toHand).toEqual(toHandBefore);
    expect(afterHand).toHaveLength(8);
    expect(byId(afterHand, 'bi_teddy_1').location).toEqual(rightHand());
    expect(byId(afterHand, 'bi_teddy_1').location).not.toBe(toHand.location);
    for (const item of existing) {
      if (item.instanceId === 'bi_teddy_1') continue;
      expect(byId(afterHand, item.instanceId)).toEqual(item);
    }

    const afterHandBefore = structuredClone(afterHand);
    const toBox = moveTo(afterHand, 'bi_teddy_1', toyboxSlot('slot_2'));
    const toBoxBefore = structuredClone(toBox);
    const afterBox = mergeSceneMoves(afterHand, [toBox], reject);

    expect(afterHand).toEqual(afterHandBefore);
    expect(toBox).toEqual(toBoxBefore);
    expect(afterBox).toHaveLength(8);
    expect(byId(afterBox, 'bi_teddy_1').location).toEqual(toyboxSlot('slot_2'));
    expect(byId(afterBox, 'bi_teddy_1').location).not.toBe(toBox.location);
    for (const item of afterHand) {
      if (item.instanceId === 'bi_teddy_1') continue;
      expect(byId(afterBox, item.instanceId)).toEqual(item);
    }

    // 返回结果是独立副本，改结果不会污染提交的 location 或原存档
    byId(afterBox, 'bi_teddy_1').location.slotId = 'slot_mutated';
    expect(toBox.location.slotId).toBe('slot_2');
    expect(existing).toEqual(existingBefore);
  });

  it('普通 anchor 是可共享表面：床头柜 top 可同时容纳书、音乐盒与新移入的泰迪熊', () => {
    const existing = bedroom();
    // defaultBedroomItems 本身就让 bi_book_1 与 bi_music_1 共享 nightstand/top
    expect(byId(existing, 'bi_book_1').location).toEqual(NIGHTSTAND_TOP);
    expect(byId(existing, 'bi_music_1').location).toEqual(NIGHTSTAND_TOP);

    const result = mergeSceneMoves(
      existing,
      [moveTo(existing, 'bi_teddy_1', structuredClone(NIGHTSTAND_TOP))],
      reject,
    );

    expect(result).toHaveLength(8);
    expect(byId(result, 'bi_teddy_1').location).toEqual(NIGHTSTAND_TOP);
    expect(byId(result, 'bi_book_1').location).toEqual(NIGHTSTAND_TOP);
    expect(byId(result, 'bi_music_1').location).toEqual(NIGHTSTAND_TOP);
  });

  it('同一容器 slot_2 仍独占：同批重复占槽、与未移动物品冲突、与已有物品冲突均被拒绝', () => {
    const existing = bedroom();
    const existingBefore = structuredClone(existing);

    // 默认 slot_0 已被 bi_block_3 占用（它不在 changed 里也必须检查）
    const clashUnchanged = [moveTo(existing, 'bi_teddy_1', toyboxSlot('slot_0'))];
    expectReject(() => mergeSceneMoves(existing, clashUnchanged, reject), 'invalid_action', /位置冲突/);

    // 同一批次里两个物品同时申请 slot_2
    const clashBatch = [
      moveTo(existing, 'bi_teddy_1', toyboxSlot('slot_2')),
      moveTo(existing, 'bi_ball_1', toyboxSlot('slot_2')),
    ];
    const clashBatchBefore = structuredClone(clashBatch);
    expectReject(() => mergeSceneMoves(existing, clashBatch, reject), 'invalid_action', /位置冲突/);
    expect(clashBatch).toEqual(clashBatchBefore);

    // 先把泰迪熊放进 slot_2，再试图把皮球塞进同一个 slot_2
    const teddyInBox = mergeSceneMoves(existing, [moveTo(existing, 'bi_teddy_1', toyboxSlot('slot_2'))], reject);
    expect(byId(teddyInBox, 'bi_teddy_1').location).toEqual(toyboxSlot('slot_2'));
    expectReject(
      () => mergeSceneMoves(teddyInBox, [moveTo(teddyInBox, 'bi_ball_1', toyboxSlot('slot_2'))], reject),
      'invalid_action',
      /位置冲突/,
    );

    // 泰迪熊腾出 slot_2 回到地板后，slot_2 可以复用
    const teddyOnFloor = mergeSceneMoves(
      teddyInBox,
      [moveTo(teddyInBox, 'bi_teddy_1', { kind: 'floor', zoneId: 'bedroom', x: 0, y: 200 })],
      reject,
    );
    const ballInSlot2 = mergeSceneMoves(
      teddyOnFloor,
      [moveTo(teddyOnFloor, 'bi_ball_1', toyboxSlot('slot_2'))],
      reject,
    );
    expect(byId(ballInSlot2, 'bi_ball_1').location).toEqual(toyboxSlot('slot_2'));
    expect(existing).toEqual(existingBefore);
  });

  it('同一只手（actorId + slot）仍独占：同手冲突拒绝，腾出后可复用，左右手互不冲突', () => {
    const existing = bedroom();
    const leftHand = { kind: 'hand', actorId: 'player', slot: 'left' };

    // 同一批次两只手同时拿不同物品：成功
    const bothHands = mergeSceneMoves(
      existing,
      [
        moveTo(existing, 'bi_teddy_1', rightHand()),
        moveTo(existing, 'bi_ball_1', leftHand),
      ],
      reject,
    );
    expect(byId(bothHands, 'bi_teddy_1').location).toEqual(rightHand());
    expect(byId(bothHands, 'bi_ball_1').location).toEqual(leftHand);

    // 同一批次两件物品抢同一只右手：拒绝
    expectReject(
      () =>
        mergeSceneMoves(
          existing,
          [moveTo(existing, 'bi_teddy_1', rightHand()), moveTo(existing, 'bi_ball_1', rightHand())],
          reject,
        ),
      'invalid_action',
      /位置冲突/,
    );

    // 泰迪熊占着右手时再塞皮球：拒绝；泰迪熊放进 slot_2 腾出右手后再给皮球：成功
    const teddyInHand = mergeSceneMoves(existing, [moveTo(existing, 'bi_teddy_1', rightHand())], reject);
    expectReject(
      () => mergeSceneMoves(teddyInHand, [moveTo(teddyInHand, 'bi_ball_1', rightHand())], reject),
      'invalid_action',
      /位置冲突/,
    );
    const teddyMovedOut = mergeSceneMoves(
      teddyInHand,
      [moveTo(teddyInHand, 'bi_teddy_1', toyboxSlot('slot_2'))],
      reject,
    );
    const ballInRightHand = mergeSceneMoves(
      teddyMovedOut,
      [moveTo(teddyMovedOut, 'bi_ball_1', rightHand())],
      reject,
    );
    expect(byId(ballInRightHand, 'bi_ball_1').location).toEqual(rightHand());
  });

  it('移动列表包含重复 instanceId 时拒绝，且原有列表 instanceId 重复也拒绝', () => {
    const existing = bedroom();
    const duplicateMoves = [
      moveTo(existing, 'bi_teddy_1', rightHand()),
      moveTo(existing, 'bi_teddy_1', toyboxSlot('slot_2')),
    ];
    expectReject(() => mergeSceneMoves(existing, duplicateMoves, reject), 'invalid_action', /重复 instanceId/);

    const duplicateExisting = [...existing, structuredClone(byId(existing, 'bi_teddy_1'))];
    expectReject(
      () => mergeSceneMoves(duplicateExisting, [moveTo(existing, 'bi_teddy_1', rightHand())], reject),
      'invalid_state',
      /重复/,
    );
  });

  it('伪造不存在的新物品 instanceId 拒绝', () => {
    const existing = bedroom();
    const forged: SceneItem = {
      instanceId: 'bi_forged_1',
      defId: 'teddy_bear',
      location: rightHand(),
      state: {},
    };
    expectReject(() => mergeSceneMoves(existing, [forged], reject), 'invalid_action', /凭空新增/);
  });

  it('偷换 defId 或篡改 state 拒绝（保持原 location/state 的正常移动不受影响）', () => {
    const existing = bedroom();
    const existingBefore = structuredClone(existing);
    const swappedDef: SceneItem = {
      ...moveTo(existing, 'bi_teddy_1', rightHand()),
      defId: 'story_book',
    };
    expectReject(() => mergeSceneMoves(existing, [swappedDef], reject), 'invalid_action', /defId 不可变更/);

    const book = byId(existing, 'bi_book_1');
    const tamperedTopLevelState: SceneItem = {
      ...moveTo(existing, 'bi_book_1', rightHand()),
      state: { ...book.state, page: 1 },
    };
    expectReject(
      () => mergeSceneMoves(existing, [tamperedTopLevelState], reject),
      'invalid_state',
      /state 不能通过移动变更/,
    );

    const addedStateKey: SceneItem = {
      ...moveTo(existing, 'bi_teddy_1', toyboxSlot('slot_2')),
      state: { playing: false },
    };
    expectReject(() => mergeSceneMoves(existing, [addedStateKey], reject), 'invalid_state', /state/);
    expect(existing).toEqual(existingBefore);
  });

  it('物品宿主引用成环或自引用、引用不存在的宿主物品均拒绝，合法非环宿主链允许', () => {
    const existing = bedroom();
    const containerOnItem = (hostId: string, slotId: string): Record<string, any> => ({
      kind: 'container',
      owner: { kind: 'item', id: hostId },
      slotId,
    });

    const twoCycle = [
      moveTo(existing, 'bi_teddy_1', containerOnItem('bi_ball_1', 'inside')),
      moveTo(existing, 'bi_ball_1', containerOnItem('bi_teddy_1', 'inside')),
    ];
    expectReject(() => mergeSceneMoves(existing, twoCycle, reject), 'invalid_action', /循环/);

    const selfCycle = [moveTo(existing, 'bi_teddy_1', containerOnItem('bi_teddy_1', 'inside'))];
    expectReject(() => mergeSceneMoves(existing, selfCycle, reject), 'invalid_action', /循环/);

    const missingHost = [moveTo(existing, 'bi_teddy_1', containerOnItem('bi_not_exist', 'inside'))];
    expectReject(() => mergeSceneMoves(existing, missingHost, reject), 'invalid_action', /宿主物品不存在/);

    // 单向宿主链：泰迪熊放进皮球，皮球留在地板，不构成循环
    const acyclic = mergeSceneMoves(
      existing,
      [moveTo(existing, 'bi_teddy_1', containerOnItem('bi_ball_1', 'inside'))],
      reject,
    );
    expect(byId(acyclic, 'bi_teddy_1').location).toEqual(containerOnItem('bi_ball_1', 'inside'));
    expect(byId(acyclic, 'bi_ball_1').location.kind).toBe('floor');
  });
});
