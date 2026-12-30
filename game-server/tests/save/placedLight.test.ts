/**
 * 74 号 A13：可搬家具灯具 setFurnitureState 灯光任务事件与 plain interact 防伪造回归。
 *
 * 使用真实 buildNewCharacterBundle 角色正文与真实 items.json 目录：
 * - 仅我的小屋本体房间内、目录 interactive 含 light 的已摆放家具（含 star_tent，不硬编码名单），
 *   其灯光布尔 state.on 真实变化才发 interact light:on / light:off 并按权威 currentMap 结算；
 * - 重复同值、无关字段 patch、非布尔 on、任意非灯具家具（即使带 on 字段）、甜品店房间均不发事件；
 * - 客户端直接提交 plain {type:'interact',key:'light:on'/'light:off'} 事件经 eventIntents 一律拒绝且无副作用，
 *   其它已登记互动（sleep/wake/观察键）保持原有地图与目标规则不变。
 *
 * 用例自带临时测试模板并在 afterEach 清理，不依赖并行调整的 story74_* 或心愿模板签名。
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { PlayAction, PlayMapId } from '../../../shared/save/playProtocol.ts';
import { validateSaveBundle } from '../../../shared/save/save-schema.ts';
import { applyPlayAction, PlayActionRejected } from '../../src/save/actionService.ts';
import type { PlayBundleRoot } from '../../src/save/projection.ts';
import { buildNewCharacterBundle } from '../../src/save/newCharacter.ts';
import { gameContent } from '../../src/save/progress/content.ts';
import { INVALID_ACTION, ProgressIntentError } from '../../src/save/progress/errors.ts';
import { applyEventIntent } from '../../src/save/progress/eventIntents.ts';
import type { AnyRecord } from '../../src/save/progress/state.ts';
import { createBody } from '../characterFixture.ts';

const NOW = 1_800_000_000_000;
const CHAR_ID = 'c_placed_light';
const CLAIM_COINS = 5;

const registeredTemplateIds: string[] = [];

afterEach(() => {
  const templates = gameContent().templates;
  for (const id of registeredTemplateIds.splice(0)) templates.delete(id);
});

function profileOf(bundle: AnyRecord): AnyRecord {
  return (bundle.profiles as AnyRecord[])[0];
}

function roomOf(bundle: AnyRecord, kind: 'home' | 'bakery'): AnyRecord {
  const rooms = profileOf(bundle).rooms as AnyRecord[];
  const room = rooms.find((entry) => entry.roomId === `${CHAR_ID}:${kind}`);
  if (!room) throw new Error(`测试存档缺少房间 ${kind}`);
  return room;
}

/** 在真实建角正文上确保一个已摆放家具实例存在且 state 已知；同步登记到家具库存保持正文自洽。 */
function ensurePlaced(
  bundle: AnyRecord,
  kind: 'home' | 'bakery',
  instanceId: string,
  furnitureId: string,
  state: Record<string, boolean | string> = {},
): AnyRecord {
  const pb = profileOf(bundle);
  const room = roomOf(bundle, kind);
  if (!Array.isArray(room.furniture)) room.furniture = [];
  const furniture = room.furniture as AnyRecord[];
  let item = furniture.find((entry) => entry.instanceId === instanceId);
  if (!item) {
    item = { instanceId, furnitureId, x: 4, y: 2, rotation: 0, z: 0, state: {}, placedAt: NOW };
    furniture.push(item);
  }
  item.furnitureId = furnitureId;
  item.state = { ...state };
  const inventory = pb.inventory.furniture as AnyRecord[];
  if (!inventory.some((entry) => entry.instanceId === instanceId)) {
    inventory.push({ instanceId, furnitureId });
  }
  return item;
}

function makeRealBundle(): PlayBundleRoot {
  const bundle = buildNewCharacterBundle(createBody(CHAR_ID), NOW) as PlayBundleRoot;
  const pb = profileOf(bundle);
  pb.quests = [];
  return bundle;
}

function registerInteractTemplate(
  id: string,
  specs: ReadonlyArray<{ key: string; mapId?: string }>,
  scene = 'home',
): string {
  const template: AnyRecord = {
    id,
    kind: 'story',
    scene,
    npc: 'claire',
    title: `灯光测试 ${id}`,
    repeat: 'once',
    steps: specs.map((spec, index) => ({
      stepId: `${id}.${index + 1}`,
      type: 'interact',
      key: spec.key,
      ...(spec.mapId ? { mapId: spec.mapId } : {}),
    })),
    stepTexts: specs.map(() => 'Interact.'),
    reward: { coins: [CLAIM_COINS, CLAIM_COINS], stars: 0 },
  };
  gameContent().templates.set(id, template);
  registeredTemplateIds.push(id);
  return id;
}

function registerLightTemplate(id: string, keys: ReadonlyArray<'light:on' | 'light:off'>): string {
  return registerInteractTemplate(
    id,
    keys.map((key) => ({ key, mapId: 'home' })),
    'home',
  );
}

function activeQuest(questId: string, templateId: string, scene = 'home'): AnyRecord {
  return {
    questId,
    characterId: CHAR_ID,
    templateId,
    kind: 'story',
    title: `灯光测试 ${templateId}`,
    scene,
    npc: 'claire',
    params: {},
    seed: 1,
    stepIndex: 0,
    stepId: `${templateId}.1`,
    stepState: { done: [], flag: false },
    cooked: [],
    status: 'active',
    createdAt: NOW,
  };
}

function questById(pb: AnyRecord, questId: string): AnyRecord | undefined {
  return (pb.quests as AnyRecord[]).find((q) => q.questId === questId);
}

function expectQuestSettled(pb: AnyRecord, questId: string, templateId: string): void {
  expect(questById(pb, questId)).toBeUndefined();
  expect(pb.progress.storyFlags[`done:${templateId}`]).toBe(true);
  expect(pb.progress.claimedEventIds.filter((id: string) => id === `quest:${questId}`)).toHaveLength(1);
}

function expectQuestActiveAt(pb: AnyRecord, questId: string, stepIndex: number, stepId?: string): void {
  const quest = questById(pb, questId);
  expect(quest).toBeDefined();
  expect(quest?.status).toBe('active');
  expect(quest?.stepIndex).toBe(stepIndex);
  if (stepId !== undefined) expect(quest?.stepId).toBe(stepId);
  expect(pb.progress.claimedEventIds).not.toContain(`quest:${questId}`);
}

function expectValid(bundle: AnyRecord): void {
  const validation = validateSaveBundle(bundle);
  expect(validation.ok, validation.ok ? '' : validation.errors.join('; ')).toBe(true);
}

function applyRaw(bundle: PlayBundleRoot, action: unknown, map: PlayMapId = 'home', now = NOW + 100): void {
  applyPlayAction(bundle, action as PlayAction, map, now);
}

function setFurnitureState(
  bundle: PlayBundleRoot,
  instanceId: string,
  state: Record<string, boolean | string>,
  room: 'home' | 'bakery' = 'home',
  map: PlayMapId = 'home',
): void {
  applyRaw(bundle, { type: 'setFurnitureState', room, instanceId, state }, map);
}

function expectActionRejected(run: () => void, reason: string): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(PlayActionRejected);
    expect((error as PlayActionRejected).reason).toBe(reason);
    return;
  }
  throw new Error(`预期动作被拒绝 (${reason})，但实际成功`);
}

function expectEventIntentRejected(run: () => void): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ProgressIntentError);
    expect((error as ProgressIntentError).code).toBe(INVALID_ACTION);
    return;
  }
  throw new Error('预期 ProgressIntentError(INVALID_ACTION)，但事件意图实际成功');
}

describe('可搬家具灯具 setFurnitureState 灯光事件与 plain event 防伪造', () => {
  it('真实建角正文里已摆放台灯：state.on 真实变化推进 light:on/light:off 并带 currentMap 结算，重复/无关写入不推进', () => {
    const bundle = makeRealBundle();
    const pb = profileOf(bundle);
    const home = roomOf(bundle, 'home');
    const starterLamp = (home.furniture as AnyRecord[]).find((entry) => entry.furnitureId === 'lamp');
    if (!starterLamp) throw new Error('真实初始小屋应已摆放台灯');
    expect(gameContent().furniture.get('lamp')?.interactive).toContain('light');
    starterLamp.state = {};

    const seqTemplate = registerLightTemplate('test_placed_seq_a', ['light:on', 'light:off', 'light:on']);
    const onTemplate = registerLightTemplate('test_placed_on_a', ['light:on']);
    const offTemplate = registerLightTemplate('test_placed_off_a', ['light:off']);
    pb.quests = [
      activeQuest('q_seq_a', seqTemplate),
      activeQuest('q_on_first', onTemplate),
    ];

    setFurnitureState(bundle, starterLamp.instanceId, { on: true });
    expect(starterLamp.state).toEqual({ on: true });
    expectQuestSettled(pb, 'q_on_first', onTemplate);
    expectQuestActiveAt(pb, 'q_seq_a', 1, `${seqTemplate}.2`);
    // 可搬台灯开关不改常设卧室灯状态，两者互不串扰。
    expect(home.zoneStates.bedroom.lightOn).toBe(false);

    pb.quests.push(
      activeQuest('q_on_repeat_probe', onTemplate),
      activeQuest('q_off_repeat_probe', offTemplate),
    );
    const coinsAfterOn = pb.inventory.coins;

    // 同值重复、只写非灯字段、混入同值 on、非布尔 on：均不产生 light:on / light:off。
    setFurnitureState(bundle, starterLamp.instanceId, { on: true });
    setFurnitureState(bundle, starterLamp.instanceId, { open: true });
    setFurnitureState(bundle, starterLamp.instanceId, { on: true, open: false });
    setFurnitureState(bundle, starterLamp.instanceId, { on: 'yes' });

    expect(starterLamp.state).toMatchObject({ open: false, on: 'yes' });
    expectQuestActiveAt(pb, 'q_seq_a', 1, `${seqTemplate}.2`);
    expectQuestActiveAt(pb, 'q_on_repeat_probe', 0);
    expectQuestActiveAt(pb, 'q_off_repeat_probe', 0);
    expect(pb.progress.claimedEventIds).not.toContain('quest:q_on_repeat_probe');
    expect(pb.progress.claimedEventIds).not.toContain('quest:q_off_repeat_probe');
    expect(pb.inventory.coins).toBe(coinsAfterOn);

    // 真实关灯：多步任务第 2 步与 light:off 监听任务各推进一次，on 监听不误推进。
    starterLamp.state = { on: true };
    pb.quests.push(activeQuest('q_off_real', offTemplate), activeQuest('q_on_listener', onTemplate));
    setFurnitureState(bundle, starterLamp.instanceId, { on: false });
    expect(starterLamp.state).toEqual({ on: false });
    expectQuestSettled(pb, 'q_off_real', offTemplate);
    expectQuestSettled(pb, 'q_off_repeat_probe', offTemplate);
    expectQuestActiveAt(pb, 'q_seq_a', 2, `${seqTemplate}.3`);
    expectQuestActiveAt(pb, 'q_on_listener', 0);
    const coinsAfterOff = pb.inventory.coins;
    expect(coinsAfterOff).toBe(coinsAfterOn + CLAIM_COINS * 2);

    // 再开灯：多步任务最后一步与 light:on 监听任务完成并各结算一次奖励（此前未触发的探针也只在此刻结算一次）。
    setFurnitureState(bundle, starterLamp.instanceId, { on: true });
    expectQuestSettled(pb, 'q_seq_a', seqTemplate);
    expectQuestSettled(pb, 'q_on_listener', onTemplate);
    expectQuestSettled(pb, 'q_on_repeat_probe', onTemplate);
    expect(pb.inventory.coins).toBe(coinsAfterOff + CLAIM_COINS * 3);
    expectValid(bundle);
  });

  it('星星帐篷等目录 interactive 含 light 的家具（非硬编码名单）真实开关也计入；非灯字段变化不计', () => {
    const bundle = makeRealBundle();
    const pb = profileOf(bundle);
    const content = gameContent();
    expect(content.furniture.get('star_tent')?.interactive).toContain('light');
    // 目录里互动不止 light 一个的灯具同样按 interactive 判定。
    const multiLightDef = [...content.furniture.values()].find(
      (def) => Array.isArray(def.interactive) && def.interactive.includes('light') && def.interactive.length > 1,
    );
    if (!multiLightDef) throw new Error('目录应存在多互动灯具');

    const tent = ensurePlaced(bundle, 'home', 'test_star_tent_1', 'star_tent', { on: false, sitting: false });
    const extraLight = ensurePlaced(
      bundle,
      'home',
      'test_extra_light_1',
      String(multiLightDef.id),
      { on: false },
    );

    const onTemplate = registerLightTemplate('test_placed_on_tent', ['light:on']);
    const offTemplate = registerLightTemplate('test_placed_off_tent', ['light:off']);
    pb.quests = [
      activeQuest('q_tent_on', onTemplate),
      activeQuest('q_tent_off', offTemplate),
    ];

    setFurnitureState(bundle, tent.instanceId, { on: true });
    expectQuestSettled(pb, 'q_tent_on', onTemplate);
    expectQuestActiveAt(pb, 'q_tent_off', 0);

    // star_tent 的非灯互动字段（坐下等）不携带布尔 state.on，不得伪造 light:off 或 light:on。
    pb.quests.push(activeQuest('q_tent_off_probe', offTemplate), activeQuest('q_tent_on_probe', onTemplate));
    setFurnitureState(bundle, tent.instanceId, { sitting: true });
    expectQuestActiveAt(pb, 'q_tent_off_probe', 0);
    expectQuestActiveAt(pb, 'q_tent_on_probe', 0);

    // 另一件目录多互动灯具真实关灯推进 light:off。
    extraLight.state = { on: true };
    setFurnitureState(bundle, extraLight.instanceId, { on: false });
    expectQuestSettled(pb, 'q_tent_off', offTemplate);
    expectQuestSettled(pb, 'q_tent_off_probe', offTemplate);
    expectQuestActiveAt(pb, 'q_tent_on_probe', 0);
    expectValid(bundle);
  });

  it('任意非灯具家具即使写布尔 on 也不发灯光事件；非我的小屋房间（甜品店）里的灯具同样不发', () => {
    const bundle = makeRealBundle();
    const pb = profileOf(bundle);
    const content = gameContent();

    // 从真实目录挑不含 light 的家具：既含带其它互动的（睡眠/茶点/音乐等，state.on 另有含义），也含无互动的普通家具。
    const nonLightDefs = [...content.furniture.values()].filter(
      (def) => !Array.isArray(def.interactive) || !def.interactive.includes('light'),
    );
    expect(nonLightDefs.length).toBeGreaterThan(0);
    const interactiveNonLight = nonLightDefs.filter((def) => Array.isArray(def.interactive) && def.interactive.length > 0).slice(0, 6);
    const plainNonLight = nonLightDefs.filter((def) => !Array.isArray(def.interactive) || def.interactive.length === 0).slice(0, 2);
    const sample = [...interactiveNonLight, ...plainNonLight];
    expect(sample.length).toBeGreaterThanOrEqual(2);

    const onTemplate = registerLightTemplate('test_placed_on_nl', ['light:on']);
    const offTemplate = registerLightTemplate('test_placed_off_nl', ['light:off']);
    pb.quests = [activeQuest('q_nl_on', onTemplate), activeQuest('q_nl_off', offTemplate)];
    const coinsBefore = pb.inventory.coins;

    for (const [index, def] of sample.entries()) {
      const instanceId = `test_nonlight_${index}`;
      const placed = ensurePlaced(bundle, 'home', instanceId, String(def.id), {});
      setFurnitureState(bundle, instanceId, { on: true });
      expect(placed.state).toEqual({ on: true });
      setFurnitureState(bundle, instanceId, { on: false });
      expect(placed.state).toEqual({ on: false });
    }

    expectQuestActiveAt(pb, 'q_nl_on', 0);
    expectQuestActiveAt(pb, 'q_nl_off', 0);
    expect(pb.inventory.coins).toBe(coinsBefore);

    // 同一张地图 home 下，甜品店房间里的台灯状态会保存，但只有我的小屋本体房间才发任务事件。
    const bakeryLamp = ensurePlaced(bundle, 'bakery', 'test_bakery_lamp_1', 'lamp', { on: false });
    setFurnitureState(bundle, bakeryLamp.instanceId, { on: true }, 'bakery', 'home');
    expect(bakeryLamp.state).toEqual({ on: true });
    setFurnitureState(bundle, bakeryLamp.instanceId, { on: false }, 'bakery', 'home');
    expect(bakeryLamp.state).toEqual({ on: false });

    expectQuestActiveAt(pb, 'q_nl_on', 0);
    expectQuestActiveAt(pb, 'q_nl_off', 0);
    expect(pb.inventory.coins).toBe(coinsBefore);
    expectValid(bundle);
  });

  it('错地图或未摆放实例的 setFurnitureState 拒绝且整体无副作用、不发灯光事件', () => {
    const bundle = makeRealBundle();
    const pb = profileOf(bundle);
    const onTemplate = registerLightTemplate('test_placed_on_rej', ['light:on']);
    pb.quests = [activeQuest('q_rej_on', onTemplate)];
    const starterLamp = (roomOf(bundle, 'home').furniture as AnyRecord[]).find(
      (entry) => entry.furnitureId === 'lamp',
    );
    if (!starterLamp) throw new Error('真实初始小屋应已摆放台灯');

    const beforeWrongMap = structuredClone(bundle);
    expectActionRejected(
      () => setFurnitureState(bundle, starterLamp.instanceId, { on: true }, 'home', 'town'),
      'wrong_map',
    );
    expect(bundle).toEqual(beforeWrongMap);

    const beforeMissing = structuredClone(bundle);
    expectActionRejected(
      () => setFurnitureState(bundle, 'not_placed_lamp_id', { on: true }, 'home', 'home'),
      'invalid_state',
    );
    expect(bundle).toEqual(beforeMissing);
    expectQuestActiveAt(pb, 'q_rej_on', 0);
  });

  it('直接伪造 plain interact light:on / light:off 经 eventIntents 一律拒绝且无部分写入；其它登记互动不变', () => {
    const bundle = makeRealBundle();
    const pb = profileOf(bundle);
    const onTemplate = registerLightTemplate('test_direct_on_blocked', ['light:on']);
    const offTemplate = registerLightTemplate('test_direct_off_blocked', ['light:off']);
    pb.quests = [activeQuest('q_direct_on', onTemplate), activeQuest('q_direct_off', offTemplate)];

    const before = structuredClone(bundle);
    for (const key of ['light:on', 'light:off'] as const) {
      for (const map of ['home', 'town', 'bakery'] as const) {
        expectActionRejected(
          () => applyRaw(bundle, { type: 'event', event: { type: 'interact', key } }, map, NOW + 500),
          'invalid_action',
        );
        expect(bundle).toEqual(before);
      }
      expectEventIntentRejected(() =>
        applyEventIntent(pb, { type: 'event', event: { type: 'interact', key } }, 'home', NOW + 500),
      );
      expect(bundle).toEqual(before);
    }

    expectQuestActiveAt(pb, 'q_direct_on', 0);
    expectQuestActiveAt(pb, 'q_direct_off', 0);
    expect(pb.progress.storyFlags[`done:${onTemplate}`]).toBeUndefined();
    expect(pb.progress.storyFlags[`done:${offTemplate}`]).toBeUndefined();

    // 其它已登记互动保持原规则：sleep 仅 home 可用且仍可通过 event 意图推进对应任务。
    const sleepTemplate = registerInteractTemplate('test_sleep_still_ok', [{ key: 'sleep', mapId: 'home' }], 'home');
    pb.quests.push(activeQuest('q_sleep_ok', sleepTemplate));
    applyRaw(bundle, { type: 'event', event: { type: 'interact', key: 'sleep' } }, 'home', NOW + 600);
    expectQuestSettled(pb, 'q_sleep_ok', sleepTemplate);

    // sleep 的同目标邻居 wake 在非 home 地图仍按原地图白名单拒绝（证明只屏蔽了 target==='light'）。
    const wakeTemplate = registerInteractTemplate('test_wake_map_guard', [{ key: 'wake', mapId: 'home' }], 'home');
    pb.quests.push(activeQuest('q_wake_guard', wakeTemplate));
    expectActionRejected(
      () => applyRaw(bundle, { type: 'event', event: { type: 'interact', key: 'wake' } }, 'town', NOW + 610),
      'invalid_action',
    );
    expectQuestActiveAt(pb, 'q_wake_guard', 0);

    // 观察类互动键（target !== 'light'）在登记地图内照旧接受并推进。
    const fountainTemplate = registerInteractTemplate(
      'test_fountain_still_ok',
      [{ key: 'town:fountain:observe', mapId: 'town' }],
      'town',
    );
    pb.quests.push(activeQuest('q_fountain_ok', fountainTemplate, 'town'));
    applyRaw(bundle, { type: 'event', event: { type: 'interact', key: 'town:fountain:observe' } }, 'town', NOW + 700);
    expectQuestSettled(pb, 'q_fountain_ok', fountainTemplate);
    expectValid(bundle);
  });
});
