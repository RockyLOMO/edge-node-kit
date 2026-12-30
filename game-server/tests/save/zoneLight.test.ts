/**
 * 74 号 §2C（A13/A14 关联）setZoneState 常设灯光动作服务端权威事件回归。
 *
 * 背景：小屋常设卧室床头灯在 roomEditor 走 setZoneState(room='home', patch.lightOn)，
 * 普通可搬家具灯具走 setFurnitureState 自己的动作。这里验证真实 applyPlayAction：
 * - 无任何可搬家具时，仅我的小屋本体房间灯光真实变化才发 interact light:on / light:off 并 settle；
 * - 同状态重复、窗帘/地板等无关 patch、甜品店房间、被拒绝写入均不发事件、不做部分修改。
 *
 * 用例自带临时测试模板并在 afterEach 清理，不依赖正在并行调整的 story74_* 或旧心愿模板签名。
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { PlayAction, PlayMapId } from '../../../shared/save/playProtocol.ts';
import { validateSaveBundle } from '../../../shared/save/save-schema.ts';
import { applyPlayAction, PlayActionRejected } from '../../src/save/actionService.ts';
import type { PlayBundleRoot } from '../../src/save/projection.ts';
import { buildNewCharacterBundle } from '../../src/save/newCharacter.ts';
import { gameContent } from '../../src/save/progress/content.ts';
import type { AnyRecord } from '../../src/save/progress/state.ts';
import { createBody } from '../characterFixture.ts';

const NOW = 1_800_000_000_000;
const CHAR_ID = 'c_zone_light';
const CLAIM_COINS = 5;

const registeredTemplateIds: string[] = [];

afterEach(() => {
  const templates = gameContent().templates;
  for (const id of registeredTemplateIds.splice(0)) templates.delete(id);
});

function profileOf(bundle: AnyRecord): AnyRecord {
  return bundle.profiles[0] as AnyRecord;
}

function roomOf(bundle: AnyRecord, kind: 'home' | 'bakery'): AnyRecord {
  const pb = profileOf(bundle);
  const charId = String(pb.profile.characterId);
  const room = (pb.rooms as AnyRecord[]).find((r) => r.roomId === `${charId}:${kind}`);
  if (!room) throw new Error(`测试存档缺少房间 ${kind}`);
  return room;
}

/** 真实服务端建角正文，但搬空全部可搬家具与小物品（常设灯不依赖任何家具实例）。 */
function makeBundleWithEmptyFurniture(): PlayBundleRoot {
  const bundle = buildNewCharacterBundle(createBody(CHAR_ID), NOW) as PlayBundleRoot;
  const pb = profileOf(bundle);
  for (const room of pb.rooms as AnyRecord[]) {
    room.furniture = [];
    room.sceneItems = [];
  }
  pb.inventory.furniture = [];
  pb.quests = [];
  return bundle;
}

function registerLightTemplate(id: string, keys: readonly ('light:on' | 'light:off')[]): string {
  const template: AnyRecord = {
    id,
    kind: 'story',
    scene: 'home',
    npc: 'claire',
    title: `灯光测试 ${id}`,
    repeat: 'once',
    steps: keys.map((key, index) => ({ stepId: `${id}.${index + 1}`, type: 'interact', key })),
    stepTexts: keys.map(() => 'Turn the light.'),
    reward: { coins: [CLAIM_COINS, CLAIM_COINS], stars: 0 },
  };
  gameContent().templates.set(id, template);
  registeredTemplateIds.push(id);
  return id;
}

function activeQuest(questId: string, templateId: string): AnyRecord {
  return {
    questId,
    characterId: CHAR_ID,
    templateId,
    kind: 'story',
    title: `灯光测试 ${templateId}`,
    scene: 'home',
    npc: 'claire',
    params: {},
    seed: 1,
    stepIndex: 0,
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

function expectQuestActiveAt(pb: AnyRecord, questId: string, stepIndex: number): void {
  const quest = questById(pb, questId);
  expect(quest).toBeDefined();
  expect(quest?.status).toBe('active');
  expect(quest?.stepIndex).toBe(stepIndex);
  expect(pb.progress.claimedEventIds).not.toContain(`quest:${questId}`);
}

function applyRaw(bundle: PlayBundleRoot, action: unknown, map: PlayMapId = 'home', now: number = NOW + 100): void {
  applyPlayAction(bundle, action as PlayAction, map, now);
}

function setZoneLight(bundle: PlayBundleRoot, lightOn: boolean, zone = 'bedroom'): void {
  applyRaw(bundle, { type: 'setZoneState', room: 'home', zone, patch: { lightOn } });
}

function expectRejected(run: () => void, reason: string): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(PlayActionRejected);
    expect((error as PlayActionRejected).reason).toBe(reason);
    return;
  }
  throw new Error(`预期动作被拒绝 (${reason})，但实际成功`);
}

describe('setZoneState 常设灯光 interact 事件与任务结算', () => {
  it('搬空无家具的小屋：常设卧室灯打开推进 light:on 并经 settle 完成、只记一次奖励', () => {
    const bundle = makeBundleWithEmptyFurniture();
    const pb = profileOf(bundle);
    const home = roomOf(bundle, 'home');
    expect(home.furniture).toEqual([]);
    expect(home.sceneItems).toEqual([]);
    expect(home.zoneStates.bedroom.lightOn).toBe(false);

    const templateId = registerLightTemplate('test_zone_light_on_a', ['light:on']);
    pb.quests = [activeQuest('q_light_on_a', templateId)];

    setZoneLight(bundle, true);

    expect(home.zoneStates.bedroom.lightOn).toBe(true);
    expect(home.furniture).toEqual([]);
    expectQuestSettled(pb, 'q_light_on_a', templateId);
    const validation = validateSaveBundle(bundle);
    expect(validation.ok, validation.ok ? '' : validation.errors.join('; ')).toBe(true);
  });

  it('灯已开先关再开：light:off 与 light:on 各自只在真实变化时发出', () => {
    const bundle = makeBundleWithEmptyFurniture();
    const pb = profileOf(bundle);
    const home = roomOf(bundle, 'home');
    home.zoneStates.bedroom.lightOn = true;

    const offTemplate = registerLightTemplate('test_zone_light_off_b', ['light:off']);
    const onTemplate = registerLightTemplate('test_zone_light_on_b', ['light:on']);
    pb.quests = [activeQuest('q_off_first', offTemplate), activeQuest('q_on_listener', onTemplate)];

    // 灯原本已开：先正常关 -> 发 light:off，不误发 light:on。
    setZoneLight(bundle, false);
    expect(home.zoneStates.bedroom.lightOn).toBe(false);
    expectQuestSettled(pb, 'q_off_first', offTemplate);
    expectQuestActiveAt(pb, 'q_on_listener', 0);

    // 灯已是关：重复写 lightOn=false 不发 light:off。
    pb.quests.push(activeQuest('q_off_listener', offTemplate));
    setZoneLight(bundle, false);
    expectQuestActiveAt(pb, 'q_off_listener', 0);
    expectQuestActiveAt(pb, 'q_on_listener', 0);

    // 再开 -> 发 light:on，不误发 light:off。
    setZoneLight(bundle, true);
    expect(home.zoneStates.bedroom.lightOn).toBe(true);
    expectQuestSettled(pb, 'q_on_listener', onTemplate);
    expectQuestActiveAt(pb, 'q_off_listener', 0);
  });

  it('同状态重复、窗帘/地板无关 patch 及混合同状态 patch 均不发灯光事件，且 patch 本身仍正常保存', () => {
    const bundle = makeBundleWithEmptyFurniture();
    const pb = profileOf(bundle);
    const home = roomOf(bundle, 'home');

    const seqTemplate = registerLightTemplate('test_zone_light_seq_c', ['light:on', 'light:off']);
    const onTemplate = registerLightTemplate('test_zone_light_on_c', ['light:on']);
    const offTemplate = registerLightTemplate('test_zone_light_off_c', ['light:off']);
    pb.quests = [activeQuest('q_seq', seqTemplate), activeQuest('q_on_first', onTemplate)];

    setZoneLight(bundle, true);
    expectQuestActiveAt(pb, 'q_seq', 1);
    expectQuestSettled(pb, 'q_on_first', onTemplate);

    // 重新挂监听任务探测后续一批动作是否误发 light:on / light:off。
    pb.quests.push(activeQuest('q_on_probe', onTemplate), activeQuest('q_off_probe', offTemplate));
    const coinsAfterFirst = pb.inventory.coins;

    setZoneLight(bundle, true);
    applyRaw(bundle, { type: 'setZoneState', room: 'home', zone: 'bedroom', patch: { curtainsOpen: false, curtainRatio: 0 } });
    applyRaw(bundle, { type: 'setZoneState', room: 'home', zone: 'bedroom', patch: { floorPattern: 'tile-grid' } });
    applyRaw(bundle, { type: 'setZoneState', room: 'home', zone: 'bedroom', patch: { lightOn: true, curtainsOpen: true } });

    expectQuestActiveAt(pb, 'q_seq', 1);
    expectQuestActiveAt(pb, 'q_on_probe', 0);
    expectQuestActiveAt(pb, 'q_off_probe', 0);
    expect(pb.inventory.coins).toBe(coinsAfterFirst);
    expect(home.zoneStates.bedroom).toEqual({
      curtainsOpen: true,
      curtainRatio: 0,
      lightOn: true,
      floorPattern: 'tile-grid',
    });

    // 真正关灯：多步任务第 2 步与 light:off 监听任务都各完成一次。
    setZoneLight(bundle, false);
    expectQuestSettled(pb, 'q_seq', seqTemplate);
    expectQuestSettled(pb, 'q_off_probe', offTemplate);
    expectQuestActiveAt(pb, 'q_on_probe', 0);
  });

  it('只有实际我的小屋本体房间发事件：room 传完整 home roomId 同样生效，甜品店房间不发', () => {
    const bundle = makeBundleWithEmptyFurniture();
    const pb = profileOf(bundle);
    const onTemplate = registerLightTemplate('test_zone_light_on_d', ['light:on']);

    pb.quests = [activeQuest('q_bakery_listener', onTemplate)];
    applyRaw(bundle, { type: 'setZoneState', room: 'bakery', zone: 'bedroom', patch: { lightOn: true } });
    expect(roomOf(bundle, 'bakery').zoneStates.bedroom.lightOn).toBe(true);
    expect(roomOf(bundle, 'home').zoneStates.bedroom.lightOn).toBe(false);
    expectQuestActiveAt(pb, 'q_bakery_listener', 0);

    pb.quests = [activeQuest('q_home_listener', onTemplate)];
    applyRaw(bundle, { type: 'setZoneState', room: `${CHAR_ID}:home`, zone: 'bedroom', patch: { lightOn: true } });
    expect(roomOf(bundle, 'home').zoneStates.bedroom.lightOn).toBe(true);
    expectQuestSettled(pb, 'q_home_listener', onTemplate);
  });

  it('zoneStates 缺省按灯灭处理：直接写 false 不发 light:off，随后写 true 发 light:on', () => {
    const bundle = makeBundleWithEmptyFurniture();
    const pb = profileOf(bundle);
    const home = roomOf(bundle, 'home');
    delete home.zoneStates;

    const onTemplate = registerLightTemplate('test_zone_light_on_e', ['light:on']);
    const offTemplate = registerLightTemplate('test_zone_light_off_e', ['light:off']);
    pb.quests = [activeQuest('q_off_default', offTemplate), activeQuest('q_on_default', onTemplate)];

    setZoneLight(bundle, false);
    expect(home.zoneStates.bedroom.lightOn).toBe(false);
    expectQuestActiveAt(pb, 'q_off_default', 0);
    expectQuestActiveAt(pb, 'q_on_default', 0);

    setZoneLight(bundle, true);
    expectQuestSettled(pb, 'q_on_default', onTemplate);
    expectQuestActiveAt(pb, 'q_off_default', 0);
  });

  it('被拒绝的写入整体回滚前即无副作用：错图、非本人房间、未知键或混合非法字段均不发事件也不改状态', () => {
    const bundle = makeBundleWithEmptyFurniture();
    const pb = profileOf(bundle);
    const onTemplate = registerLightTemplate('test_zone_light_on_f', ['light:on']);
    const offTemplate = registerLightTemplate('test_zone_light_off_f', ['light:off']);
    pb.quests = [activeQuest('q_rej_on', onTemplate), activeQuest('q_rej_off', offTemplate)];
    const before = structuredClone(bundle);

    const cases: Array<{ action: Record<string, unknown>; map: PlayMapId; reason: string }> = [
      {
        action: { type: 'setZoneState', room: 'home', zone: 'bedroom', patch: { lightOn: true } },
        map: 'town',
        reason: 'wrong_map',
      },
      {
        action: { type: 'setZoneState', room: 'home', zone: 'bedroom', patch: { lightOn: true } },
        map: 'bakery',
        reason: 'wrong_map',
      },
      {
        action: { type: 'setZoneState', room: 'other_char:home', zone: 'bedroom', patch: { lightOn: true } },
        map: 'home',
        reason: 'not_authorized',
      },
      {
        action: { type: 'setZoneState', room: 'home', zone: 'attic', patch: { lightOn: true } },
        map: 'home',
        reason: 'invalid_action',
      },
      {
        action: { type: 'setZoneState', room: 'home', zone: 'bedroom', patch: { lightOn: 'yes' } },
        map: 'home',
        reason: 'invalid_action',
      },
      {
        action: { type: 'setZoneState', room: 'home', zone: 'bedroom', patch: { lightOn: true, floorPattern: 'marble' } },
        map: 'home',
        reason: 'invalid_action',
      },
      {
        action: { type: 'setZoneState', room: 'home', zone: 'bedroom', patch: { lightOn: true, brightness: 80 } },
        map: 'home',
        reason: 'invalid_action',
      },
      {
        action: { type: 'setZoneState', room: 'home', zone: 'bedroom', patch: {} },
        map: 'home',
        reason: 'invalid_action',
      },
      {
        action: { type: 'setZoneState', room: 'home', zone: 'bedroom', patch: { lightOn: true }, force: true },
        map: 'home',
        reason: 'invalid_action',
      },
    ];

    for (const item of cases) {
      expectRejected(() => applyRaw(bundle, item.action, item.map, NOW + 999), item.reason);
    }

    expect(bundle).toEqual(before);
    expectQuestActiveAt(pb, 'q_rej_on', 0);
    expectQuestActiveAt(pb, 'q_rej_off', 0);
  });
});
