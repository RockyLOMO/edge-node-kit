/**
 * 69 号心愿/任务类补充进度意图（startQuest / skipQuest / skipQuestStep / rotateWishes）。
 *
 * 参照 game-client/src/core/rules.ts:883–916 同口径，但只信任服务端内容目录与当前角色存档：
 * - startQuest 必须命中服务端目录模板并通过 canStart 校验，步骤进度只由服务端按
 *   已完成父模板 choiceOf 的相同步骤前缀推导（默认 0），绝不信任客户端事件、完成标志或额外金额；
 * - skipQuest / skipQuestStep 只作用于当前已接取且状态为 active 的合法任务，
 *   跳步额外要求 template.skippable 并严格校验 stepIndex 边界；
 * - rotateWishes 只递增心愿板轮换游标 wishCursor。
 * 校验失败一律抛 ProgressIntentError(INVALID_ACTION, 中文原因)；不支持的类型返回 false。
 */
import type { ProgressIntent } from '../../../../shared/save/progressIntents.ts';
import { gameContent, type GameContent } from './content.ts';
import { INVALID_ACTION, ProgressIntentError } from './errors.ts';
import { bump, storyDone } from './progress.ts';
import { canStart, settle, startQuestInternal } from './quests.ts';
import { isRecord, newEntityId, type AnyRecord } from './state.ts';

function invalid(reason: string): never {
  throw new ProgressIntentError(INVALID_ACTION, reason);
}

function sameStep(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) if (!sameStep(a[i], b[i])) return false;
    return true;
  }
  if (typeof a !== 'object') return false;
  const left = a as AnyRecord;
  const right = b as AnyRecord;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(right, key) || !sameStep(left[key], right[key])) return false;
  }
  return true;
}

/**
 * 分支故事接取时，只从服务端目录推导"父故事已完成且模板以 choiceOf 指向本故事"的相同步骤前缀。
 * 前缀必须逐步与父模板相同，最多到子模板步骤数；无已完成父分支或步骤不同一律从 0 开始。
 */
function completedBranchPrefix(save: AnyRecord, template: AnyRecord, content: GameContent): number {
  if (template.kind !== 'story') return 0;
  const targetId = String(template.id);
  const targetSteps = Array.isArray(template.steps) ? template.steps : [];
  if (!targetSteps.length) return 0;
  let best = 0;
  for (const parent of content.templates.values()) {
    if (!parent || parent.id === targetId) continue;
    if (!storyDone(save.progress, String(parent.id))) continue;
    const choices: unknown[] = Array.isArray(parent.choiceOf) ? parent.choiceOf : [];
    const references = choices.some(
      (choice) => choice === targetId || (isRecord(choice) && choice.template === targetId),
    );
    if (!references) continue;
    const parentSteps = Array.isArray(parent.steps) ? parent.steps : [];
    let prefix = 0;
    while (
      prefix < parentSteps.length &&
      prefix < targetSteps.length &&
      sameStep(parentSteps[prefix], targetSteps[prefix])
    ) {
      prefix += 1;
    }
    if (prefix > best) best = prefix;
  }
  return best;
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

export function applyQuestIntent(
  save: AnyRecord,
  action: ProgressIntent,
  _currentMap: string,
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
      settle(save, content, now);
      return true;
    }

    case 'skipQuest': {
      if (!isRecord(save.progress)) invalid('存档进度数据不完整');
      const content = gameContent();
      const { quest } = findActiveQuest(save, action.questId, content.templates);
      quest.status = 'skipped';
      settle(save, content, now);
      return true;
    }

    case 'skipQuestStep': {
      if (!isRecord(save.progress) || !isRecord(save.progress.metrics)) invalid('存档进度数据不完整');
      const content = gameContent();
      const { quest, template } = findActiveQuest(save, action.questId, content.templates);
      if (!template.skippable) invalid('这一步不能跳过哦');
      const steps = Array.isArray(template.steps) ? template.steps : [];
      const stepIndex = Number(quest.stepIndex);
      if (!Number.isInteger(stepIndex) || stepIndex < 0 || stepIndex >= steps.length) {
        invalid('当前任务步骤已经越过边界，无法跳过');
      }
      quest.stepIndex = stepIndex + 1;
      quest.stepState = { done: [], flag: false };
      bump(save.progress, 'skippedSteps');
      settle(save, content, now);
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
