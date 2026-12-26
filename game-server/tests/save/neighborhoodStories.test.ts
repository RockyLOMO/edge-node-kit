/**
 * 74 号 §2C A13/A14：首批四条居民故事的服务端权威推进回归。
 *
 * 使用真实内容目录与 buildNewCharacterBundle 生成的合法角色正文，不注册替身模板。
 * startQuest / 观察 / 交谈均走 applyPlayAction 的现有进度意图；visit 与真实切图服务
 * 使用同一 applyEvent + settle。四条正式模板奖励均为空，完成只落 done 与唯一领取幂等键。
 */
import { describe, expect, it } from 'vitest';
import type { PlayAction, PlayMapId } from '../../../shared/save/playProtocol.ts';
import { validateSaveBundle } from '../../../shared/save/save-schema.ts';
import { normalizeLoadedQuestRecords } from '../../../shared/education/questRules.ts';
import { applyPlayAction, PlayActionRejected } from '../../src/save/actionService.ts';
import type { PlayBundleRoot } from '../../src/save/projection.ts';
import { buildNewCharacterBundle } from '../../src/save/newCharacter.ts';
import { gameContent } from '../../src/save/progress/content.ts';
import { applyEvent, settle } from '../../src/save/progress/quests.ts';
import type { AnyRecord } from '../../src/save/progress/state.ts';
import { createBody } from '../characterFixture.ts';

const NOW = 1_800_000_000_000;
const CHAR_ID = 'c_neighborhood_stories';
const FIRST_WALK = 'story74_first_walk';
const HOME_LIGHT = 'story74_home_light';
const BRANCHES = {
  story74_apple: {
    map: 'supermarket',
    key: 'supermarket:apple:observe',
    npc: 'leo',
    interactStepId: 'story74_apple.01',
    talkStepId: 'story74_apple.02',
  },
  story74_ribbon: {
    map: 'boutique',
    key: 'boutique:ribbon:observe',
    npc: 'iris',
    interactStepId: 'story74_ribbon.01',
    talkStepId: 'story74_ribbon.02',
  },
} as const;
type BranchId = keyof typeof BRANCHES;

const bundleRoots = new WeakMap<AnyRecord, PlayBundleRoot>();

function apply(pb: AnyRecord, action: unknown, map: PlayMapId): void {
  const bundle = bundleRoots.get(pb);
  if (!bundle) throw new Error('角色正文未关联合法存档根节点');
  applyPlayAction(bundle, action as PlayAction, map, NOW);
}

function rejectionOf(run: () => void): PlayActionRejected {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(PlayActionRejected);
    return error as PlayActionRejected;
  }
  throw new Error('预期 PlayActionRejected，但动作实际成功');
}

/** 保留服务端生成的全部资产、房间与进度，仅移除与本组无关的开局引导任务。 */
function makeBundle(): { bundle: PlayBundleRoot; pb: AnyRecord } {
  const bundle = buildNewCharacterBundle(createBody(CHAR_ID), NOW) as PlayBundleRoot;
  const pb = bundle.profiles[0] as AnyRecord;
  pb.quests = [];
  expectValid(bundle);
  bundleRoots.set(pb, bundle);
  return { bundle, pb };
}

function expectValid(bundle: AnyRecord): void {
  const validation = validateSaveBundle(bundle);
  expect(validation.ok, validation.ok ? '' : validation.errors.join('; ')).toBe(true);
}

function activeQuest(pb: AnyRecord, templateId: string): AnyRecord {
  const quests = (pb.quests as AnyRecord[]).filter((quest) => quest.templateId === templateId && quest.status === 'active');
  expect(quests, `${templateId} 应恰有一个进行中实例`).toHaveLength(1);
  return quests[0];
}

function questClaims(pb: AnyRecord): string[] {
  return (pb.progress.claimedEventIds as string[]).filter((id) => id.startsWith('quest:'));
}

function rewardState(pb: AnyRecord): AnyRecord {
  return structuredClone({
    coins: pb.inventory.coins,
    stars: pb.inventory.stars,
    cashWallet: pb.inventory.cashWallet,
    wallet: pb.inventory.wallet,
    walletReceipts: pb.inventory.walletReceipts,
    ownedItems: pb.inventory.ownedItems,
    ownedThemes: pb.inventory.ownedThemes,
    unlocks: pb.progress.unlocks,
    stickers: pb.progress.stickers,
  });
}

function expectActiveAt(pb: AnyRecord, questId: string, templateId: string, stepIndex: number, stepId: string): void {
  expect(activeQuest(pb, templateId)).toMatchObject({ questId, status: 'active', stepIndex, stepId });
  expect(pb.progress.storyFlags[`done:${templateId}`]).not.toBe(true);
  expect(questClaims(pb).filter((id) => id === `quest:${questId}`)).toHaveLength(0);
}

function expectDone(pb: AnyRecord, questId: string, templateId: string): void {
  expect((pb.quests as AnyRecord[]).some((quest) => quest.templateId === templateId)).toBe(false);
  expect(pb.progress.storyFlags[`done:${templateId}`]).toBe(true);
  expect(questClaims(pb).filter((id) => id === `quest:${questId}`)).toHaveLength(1);
}

function startStory(pb: AnyRecord, templateId: string, map: PlayMapId): string {
  apply(pb, { type: 'startQuest', templateId }, map);
  const quest = activeQuest(pb, templateId);
  expect(quest.stepIndex).toBe(0);
  return String(quest.questId);
}

function interact(pb: AnyRecord, key: string, map: PlayMapId): void {
  apply(pb, { type: 'event', event: { type: 'interact', key } }, map);
}

function talk(pb: AnyRecord, npc: string, map: PlayMapId): void {
  apply(pb, { type: 'event', event: { type: 'talk', npc } }, map);
}

/** 与 playService 成功切图到小镇时的事实结算完全一致。 */
function visitTown(pb: AnyRecord): void {
  const content = gameContent();
  applyEvent(pb, { type: 'visit', scene: 'town' }, content, NOW);
  settle(pb, content, NOW);
}

function setBedroomLight(pb: AnyRecord, lightOn: boolean): void {
  apply(
    pb,
    { type: 'setZoneState', room: 'home', zone: 'bedroom', patch: { lightOn } },
    'home',
  );
}

function completeFirstWalk(pb: AnyRecord): string {
  const questId = startStory(pb, FIRST_WALK, 'town');
  expectActiveAt(pb, questId, FIRST_WALK, 0, 'story74_first_walk.01');
  interact(pb, 'town:fountain:observe', 'town');
  expectActiveAt(pb, questId, FIRST_WALK, 1, 'story74_first_walk.02');
  talk(pb, 'claire', 'town');
  expectDone(pb, questId, FIRST_WALK);
  return questId;
}

function completeBranch(pb: AnyRecord, branchId: BranchId): string {
  const branch = BRANCHES[branchId];
  const questId = startStory(pb, branchId, branch.map);
  expectActiveAt(pb, questId, branchId, 0, branch.interactStepId);
  interact(pb, branch.key, branch.map);
  expectActiveAt(pb, questId, branchId, 1, branch.talkStepId);
  talk(pb, branch.npc, branch.map);
  expectDone(pb, questId, branchId);
  return questId;
}

describe('story74 邻里故事服务端权威推进', () => {
  for (const order of [['story74_apple', 'story74_ribbon'], ['story74_ribbon', 'story74_apple']] as const) {
    it(`${order[0]} → ${order[1]}：两种分支顺序都能经真实常设灯光、到访与交付完成四条故事`, () => {
      const { bundle, pb } = makeBundle();
      const initialRewards = rewardState(pb);
      const firstWalkId = completeFirstWalk(pb);

      const firstBranchId = completeBranch(pb, order[0]);
      // allStories 是合流条件：只完成第一条分支时仍不能接取回家灯光。
      const beforeEarlyLight = structuredClone(bundle);
      expect(rejectionOf(() => apply(pb, { type: 'startQuest', templateId: HOME_LIGHT }, 'town')).reason).toBe('invalid_action');
      expect(bundle).toEqual(beforeEarlyLight);

      const secondBranchId = completeBranch(pb, order[1]);
      const homeLightId = startStory(pb, HOME_LIGHT, BRANCHES[order[1]].map);
      expectActiveAt(pb, homeLightId, HOME_LIGHT, 0, 'story74_home_light.01');

      // 真实 setZoneState：初始卧室灯为关，首次打开必须携带权威 home 地图推进 mapId 步骤。
      const home = (pb.rooms as AnyRecord[]).find((room) => room.roomId === `${CHAR_ID}:home`);
      expect(home?.zoneStates.bedroom.lightOn).toBe(false);
      setBedroomLight(pb, true);
      expect(home?.zoneStates.bedroom.lightOn).toBe(true);
      expectActiveAt(pb, homeLightId, HOME_LIGHT, 1, 'story74_home_light.02');

      visitTown(pb);
      expectActiveAt(pb, homeLightId, HOME_LIGHT, 2, 'story74_home_light.03');
      talk(pb, 'claire', 'town');
      expectDone(pb, homeLightId, HOME_LIGHT);

      const expectedClaims = [firstWalkId, firstBranchId, secondBranchId, homeLightId]
        .map((questId) => `quest:${questId}`)
        .sort();
      expect(questClaims(pb).sort()).toEqual(expectedClaims);
      expect(rewardState(pb)).toEqual(initialRewards);
      expectValid(bundle);

      // once 故障完成后不可再接；重放旧事实与再次真实开灯均不新增完成记录或领取键。
      for (const templateId of [FIRST_WALK, 'story74_apple', 'story74_ribbon', HOME_LIGHT]) {
        const beforeRestart = structuredClone(bundle);
        expect(rejectionOf(() => apply(pb, { type: 'startQuest', templateId }, 'home')).reason).toBe('invalid_action');
        expect(bundle).toEqual(beforeRestart);
      }
      interact(pb, 'town:fountain:observe', 'town');
      talk(pb, 'claire', 'town');
      for (const branchId of Object.keys(BRANCHES) as BranchId[]) {
        interact(pb, BRANCHES[branchId].key, BRANCHES[branchId].map);
        talk(pb, BRANCHES[branchId].npc, BRANCHES[branchId].map);
      }
      setBedroomLight(pb, false);
      setBedroomLight(pb, true);
      visitTown(pb);
      talk(pb, 'claire', 'town');

      expect(questClaims(pb).sort()).toEqual(expectedClaims);
      expect(rewardState(pb)).toEqual(initialRewards);
      expect((pb.quests as AnyRecord[]).filter((quest) => String(quest.templateId).startsWith('story74_'))).toEqual([]);
      expectValid(bundle);
    });
  }

  it('前置故事与任意 doneSteps 均不能伪造接取或跳步，拒绝后正文完全不变', () => {
    const { bundle, pb } = makeBundle();
    for (const templateId of ['story74_apple', 'story74_ribbon', HOME_LIGHT]) {
      const before = structuredClone(bundle);
      expect(rejectionOf(() => apply(pb, { type: 'startQuest', templateId }, 'home')).reason).toBe('invalid_action');
      expect(bundle).toEqual(before);
    }

    for (const doneSteps of [1, 2]) {
      const before = structuredClone(bundle);
      expect(rejectionOf(() =>
        apply(pb, { type: 'startQuest', templateId: FIRST_WALK, doneSteps }, 'town'),
      ).reason).toBe('invalid_action');
      expect(bundle).toEqual(before);
    }

    // 显式 0 可接取，但只能从第一步开始，不能自填已完成步数。
    apply(pb, { type: 'startQuest', templateId: FIRST_WALK, doneSteps: 0 }, 'town');
    const quest = activeQuest(pb, FIRST_WALK);
    expect(quest).toMatchObject({ stepIndex: 0, stepId: 'story74_first_walk.01', status: 'active' });
    expect(questClaims(pb)).toEqual([]);
    expectValid(bundle);
  });

  it('错地图、错误目标与未登记观察键不推进第一步或交付，合法事实仍按顺序完成', () => {
    const { bundle, pb } = makeBundle();
    const initialRewards = rewardState(pb);
    const questId = startStory(pb, FIRST_WALK, 'town');
    const questBefore = structuredClone(activeQuest(pb, FIRST_WALK));

    const beforeWrongMap = structuredClone(bundle);
    expect(rejectionOf(() => interact(pb, 'town:fountain:observe', 'home')).reason).toBe('invalid_action');
    expect(bundle).toEqual(beforeWrongMap);

    // 合法居民但不是当前观察步骤：交谈可记好感，不能跳过喷泉观察，也不能产生完成/领取。
    talk(pb, 'leo', 'town');
    expect(activeQuest(pb, FIRST_WALK)).toEqual(questBefore);
    expect(questClaims(pb)).toEqual([]);

    const beforeUnknownTarget = structuredClone(bundle);
    expect(rejectionOf(() => interact(pb, 'town:fountain:touch', 'town')).reason).toBe('invalid_action');
    expect(bundle).toEqual(beforeUnknownTarget);

    interact(pb, 'town:fountain:observe', 'town');
    expectActiveAt(pb, questId, FIRST_WALK, 1, 'story74_first_walk.02');
    const beforeWrongDelivery = structuredClone(activeQuest(pb, FIRST_WALK));
    talk(pb, 'leo', 'town');
    expect(activeQuest(pb, FIRST_WALK)).toEqual(beforeWrongDelivery);
    expect(pb.progress.storyFlags[`done:${FIRST_WALK}`]).not.toBe(true);
    expect(questClaims(pb)).toEqual([]);

    talk(pb, 'claire', 'town');
    expectDone(pb, questId, FIRST_WALK);
    expect(rewardState(pb)).toEqual(initialRewards);
    expectValid(bundle);
  });

  it('有效旧 stepIndex 缺少 stepId 时经既有读档规范化补回当前步，再正常交付且不重发进度或奖励', () => {
    const { bundle, pb } = makeBundle();
    const initialRewards = rewardState(pb);
    const questId = startStory(pb, FIRST_WALK, 'town');
    interact(pb, 'town:fountain:observe', 'town');
    const quest = activeQuest(pb, FIRST_WALK);
    expect(quest.stepIndex).toBe(1);
    delete quest.stepId;

    const beforeNormalize = structuredClone(quest);
    delete beforeNormalize.stepId;
    const progressBeforeNormalize = structuredClone(pb.progress);

    expect(normalizeLoadedQuestRecords(pb.quests, gameContent().templates)).toBe(1);
    expect(quest).toMatchObject({ stepIndex: 1, stepId: 'story74_first_walk.02', status: 'active' });
    expect(quest).toEqual({ ...beforeNormalize, stepId: 'story74_first_walk.02' });
    const progressAfterNormalize = structuredClone(pb.progress);
    expect(progressAfterNormalize).toEqual(progressBeforeNormalize);
    expect(normalizeLoadedQuestRecords(pb.quests, gameContent().templates)).toBe(0);

    talk(pb, 'claire', 'town');
    expectDone(pb, questId, FIRST_WALK);
    expect(rewardState(pb)).toEqual(initialRewards);
    expectValid(bundle);
  });

  it('四条故事的末步 talk 交付 beatId 均指向交付居民本人 memories 的真实记录（服务端索引与原始数据一致）', () => {
    const content = gameContent();
    const rows = content.raw.npcs.npcs as AnyRecord[];
    for (const templateId of [FIRST_WALK, 'story74_apple', 'story74_ribbon', HOME_LIGHT]) {
      const template = content.templates.get(templateId)!;
      const steps = template.steps as AnyRecord[];
      const delivery = steps[steps.length - 1]!;
      expect(delivery.type).toBe('talk');
      expect(typeof delivery.beatId).toBe('string');
      const memory = content.residentMemories.get(String(delivery.beatId));
      expect(memory).toBeDefined();
      expect(memory?.npcId).toBe(delivery.npc);
      const ownerRow = rows.find((row) => row.id === delivery.npc)!;
      const rawMemory = (ownerRow.memories as AnyRecord[]).find((m) => m.beatId === delivery.beatId);
      expect(rawMemory).toMatchObject({ en: memory?.en, zh: memory?.zh, prop: memory?.prop });
    }
  });
});
