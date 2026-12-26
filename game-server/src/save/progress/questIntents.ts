/**
 * 心愿/任务类补充进度意图（startQuest / completeActivity / skipQuest / skipQuestStep / rotateWishes）。
 *
 * 参照 game-client/src/core/rules.ts 同口径，但只信任服务端内容目录与当前角色存档：
 * - startQuest 必须命中服务端目录模板并通过 canStart 校验，步骤进度只由服务端按
 *   已完成父模板 choiceOf 的相同步骤语义前缀推导（默认 0，忽略各模板各自 stepId/beatId 元数据），
 *   绝不信任客户端事件、完成标志、stepId 或任意 doneSteps；
 * - completeActivity 按 questId + stepIndex + mode + 当前权威地图核对当前活动步骤实例，
 *   并用服务端 playActivities.validActivityProof 重算活动答案；过期 stepIndex、已结算实例、
 *   错图、跨角色实例与重复 opId 一律拒绝且不重复推进/记账/发奖；
 * - completeActivity / skipQuestStep 在推进前校验已存在的 stepId 与当前步一致，冲突一律拒绝，绝不靠无条件同步掩盖冲突；
 * - skipQuest / skipQuestStep 只作用于当前已接取且状态为 active 的合法任务，
 *   跳步额外要求 template.skippable 并严格校验 stepIndex 边界；
 * - rotateWishes 只递增心愿板轮换游标 wishCursor。
 * 校验失败一律抛 ProgressIntentError(INVALID_ACTION, 中文原因)；不支持的类型返回 false。
 */
import {
  commitQuestCursor,
  completedBranchPrefixSteps,
  storyDoneInFlags,
  type BranchPrefixTemplateLike,
} from '../../../../shared/education/questRules.ts';
import type { ProgressIntent } from '../../../../shared/save/progressIntents.ts';
import { PLAY_QUEST_SCENES, gameContent, type GameContent } from './content.ts';
import { INVALID_ACTION, ProgressIntentError } from './errors.ts';
import { bump } from './progress.ts';
import { validActivityProof, type PlayQuestMode } from './playActivities.ts';
import { advanceQuest, canStart, draftOf, settle, startQuestInternal } from './quests.ts';
import { assertSaveShape, isRecord, newEntityId, type AnyRecord } from './state.ts';

function invalid(reason: string): never {
  throw new ProgressIntentError(INVALID_ACTION, reason);
}

/**
 * 分支故事接取时，只从服务端目录推导"父故事已完成且模板以 choiceOf 指向本故事"的相同步骤前缀。
 * 前缀比较忽略 stepId / beatId 元数据（各模板 stepId 不同不影响共同步骤前缀识别）；
 * 候选父模板只走目录 choiceParents 反向索引（生产目录恒存在），不回退全量扫描模板。
 */
function completedBranchPrefix(save: AnyRecord, template: AnyRecord, content: GameContent): number {
  const targetId = String(template.id);
  const candidateParents: BranchPrefixTemplateLike[] = [];
  for (const id of content.questCatalog.choiceParents.get(targetId) ?? []) {
    const parent = content.templates.get(id);
    if (!parent) continue;
    candidateParents.push({
      id: String(parent.id),
      kind: typeof parent.kind === 'string' ? parent.kind : undefined,
      steps: parent.steps,
      choiceOf: parent.choiceOf,
    });
  }
  const target: { id: string; kind?: string; steps?: unknown } = {
    id: targetId,
    kind: typeof template.kind === 'string' ? template.kind : undefined,
    steps: template.steps,
  };
  return completedBranchPrefixSteps(
    target,
    candidateParents,
    (id) => storyDoneInFlags(isRecord(save.progress) ? save.progress.storyFlags : undefined, id),
  );
}

function findActiveQuest(save: AnyRecord, questId: unknown, templateCatalog: Map<string, AnyRecord>): {
  quest: AnyRecord;
  template: AnyRecord;
} {
  if (typeof questId !== 'string' || !questId) invalid('任务编号不合法');
  if (!Array.isArray(save.quests)) invalid('存档任务列表不完整');
  const quest = (save.quests as AnyRecord[]).find((item) => item && item.questId === questId);
  if (!quest || quest.status !== 'active') invalid('这个任务不在进行中，无法操作');
  const template = templateCatalog.get(String(quest.templateId));
  if (!template) invalid('未知的任务模板，无法操作');
  return { quest, template };
}

function applyCompleteActivity(
  save: AnyRecord,
  action: Extract<ProgressIntent, { type: 'completeActivity' }>,
  currentMap: string,
  now: number,
): boolean {
  assertSaveShape(save, now);
  if (typeof action.questId !== 'string' || !action.questId || !Number.isInteger(action.stepIndex) || typeof action.mode !== 'string' || !Array.isArray(action.values)) {
    invalid('活动提交参数不合法');
  }
  const characterId = save.profile.characterId as string;
  const quest = (save.quests as AnyRecord[]).find(
    (item) =>
      item &&
      item.questId === action.questId &&
      item.status === 'active' &&
      (!Object.hasOwn(item, 'characterId') || item.characterId === characterId),
  );
  if (!quest) invalid('这局心愿已换了或不在进行中，请重新开始。');
  const content = gameContent();
  const draft = draftOf(quest, save, content);
  const steps = draft?.steps ?? [];
  const stepIndex = quest.stepIndex;
  if (typeof stepIndex !== 'number' || stepIndex !== action.stepIndex) {
    invalid('这局心愿已换了，请重新开始。');
  }
  const step = steps[stepIndex];
  if (!step || step.type !== 'activity' || step.mode !== action.mode) {
    invalid('这局心愿已换了，请重新开始。');
  }
  const rawStepId = step.stepId;
  const stepId = typeof rawStepId === 'string' && rawStepId ? rawStepId : undefined;
  if (quest.stepId !== undefined && quest.stepId !== stepId) {
    invalid('这局心愿已换了，请重新开始。');
  }
  const expectedScene = PLAY_QUEST_SCENES[action.mode];
  if (!expectedScene || currentMap !== expectedScene) {
    invalid('只能在对应场景完成这个活动');
  }
  if (typeof step.mapId === 'string' && step.mapId && step.mapId !== currentMap) {
    invalid('只能在对应场景完成这个活动');
  }
  const tier: 1 | 2 | 3 = step.tier === 2 ? 2 : step.tier === 3 ? 3 : 1;
  const flower = typeof step.flower === 'string' ? step.flower : undefined;
  if (!validActivityProof(action.mode as PlayQuestMode, tier, String(quest.questId), stepIndex, action.values, flower)) {
    invalid('再看看心愿要求。');
  }

  advanceQuest(quest, save, content, { type: 'activity', mode: action.mode }, currentMap);
  bump(save.progress, `activity.${action.mode}`);
  settle(save, content, now, undefined, currentMap);
  return true;
}

export function applyQuestIntent(
  save: AnyRecord,
  action: ProgressIntent,
  currentMap: string,
  now: number,
): boolean {
  switch (action.type) {
    case 'startQuest': {
      if (!isRecord(save.progress) || !isRecord(save.progress.storyFlags) || !isRecord(save.progress.metrics)) {
        invalid('存档进度数据不完整');
      }
      if (typeof action.templateId !== 'string' || !action.templateId) invalid('任务模板编号不合法');
      if (
        action.doneSteps !== undefined &&
        (typeof action.doneSteps !== 'number' || !Number.isInteger(action.doneSteps) || action.doneSteps < 0 || action.doneSteps > 99)
      ) {
        invalid('接取任务时不能跳过初始步骤');
      }
      if (action.seed !== undefined && (typeof action.seed !== 'string' || !action.seed || action.seed.length > 128)) {
        invalid('任务随机种子不合法');
      }
      const content = gameContent();
      const template = content.templates.get(action.templateId);
      if (!template) invalid('没有这个任务或心愿哦');
      const check = canStart(template, save, content);
      if (!check.ok) invalid(check.reason || '当前还不能接取这个任务哦');
      const derivedDoneSteps = completedBranchPrefix(save, template, content);
      // 客户端 doneSteps 不参与推进：只允许 0/缺省或与目录推导的前缀一致，其余任意进度一律拒绝。
      if (action.doneSteps !== undefined && action.doneSteps !== 0 && action.doneSteps !== derivedDoneSteps) {
        invalid('接取任务时不能跳过初始步骤');
      }
      const seed = action.seed ?? newEntityId('s', now);
      try {
        startQuestInternal(save, template, seed, derivedDoneSteps, content, now);
      } catch (err) {
        if (err instanceof ProgressIntentError) {
          throw new ProgressIntentError(INVALID_ACTION, err.message || '这个心愿暂时生成不了，换一个试试吧');
        }
        throw err;
      }
      settle(save, content, now, undefined, currentMap);
      return true;
    }

    case 'completeActivity':
      return applyCompleteActivity(save, action, currentMap, now);

    case 'skipQuest': {
      if (!isRecord(save.progress)) invalid('存档进度数据不完整');
      const content = gameContent();
      const { quest } = findActiveQuest(save, action.questId, content.templates);
      quest.status = 'skipped';
      delete quest.stepId;
      settle(save, content, now, undefined, currentMap);
      return true;
    }

    case 'skipQuestStep': {
      if (!isRecord(save.progress) || !isRecord(save.progress.metrics)) invalid('存档进度数据不完整');
      const content = gameContent();
      const { quest, template } = findActiveQuest(save, action.questId, content.templates);
      if (!template.skippable) invalid('这一步不能跳过哦');
      const steps = Array.isArray(template.steps) ? template.steps : [];
      const stepIndex = quest.stepIndex;
      if (typeof stepIndex !== 'number' || !Number.isInteger(stepIndex) || stepIndex < 0 || stepIndex >= steps.length) {
        invalid('当前任务步骤已经越过边界，无法跳过');
      }
      const currentStep: unknown = steps[stepIndex];
      const rawStepId = isRecord(currentStep) ? currentStep.stepId : undefined;
      const stepId = typeof rawStepId === 'string' && rawStepId ? rawStepId : undefined;
      if (quest.stepId !== undefined && quest.stepId !== stepId) {
        invalid('当前任务步骤与进度不一致，无法跳过');
      }
      quest.stepIndex = stepIndex + 1;
      quest.stepState = { done: [], flag: false };
      commitQuestCursor(quest, steps);
      bump(save.progress, 'skippedSteps');
      settle(save, content, now, undefined, currentMap);
      return true;
    }

    case 'rotateWishes': {
      if (!isRecord(save.progress)) invalid('存档进度数据不完整');
      save.progress.wishCursor = (Number(save.progress.wishCursor) || 0) + 1;
      return true;
    }

    default:
      return false;
  }
}
