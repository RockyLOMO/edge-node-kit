/**
 * 69 号 T10/T13：补充进度意图的服务端权威执行入口。
 *
 * 只接入可由当前存档、服务端内容目录与确定性规则独立核实的意图。
 * 其余进度意图返回 false，由 actionService 按 unsupported_action 拒绝并在事务层回滚。
 */
import { normalizePhysicalInventory } from '../../../shared/inventory/inventory.ts';
import { isProgressIntentType, validateProgressIntent } from '../../../shared/save/progressIntents.ts';
import { DIFFICULTY_DIMENSIONS, EVIDENCE_PLAY_MODES, gameContent } from './progress/content.ts';
import { applyEquipmentIntent } from './progress/equipmentIntents.ts';
import { applyEventIntent, type ProgressIntentContext } from './progress/eventIntents.ts';
import { applyGuideIntent } from './progress/guideIntents.ts';
import { applyHomeCheckoutIntent } from './progress/homeCheckout.ts';
import { recommendHomeLayout, undoRecommendedHomeLayout } from './progress/home.ts';
import { applyLifeIntent } from './progress/lifeIntents.ts';
import { applyPurchaseIntent } from './progress/purchaseIntents.ts';
import { INVALID_ACTION, ProgressIntentError } from './progress/errors.ts';
import {
  adjustLevel,
  appendEvidence,
  levelCapFor,
  normalizeMastery,
  recordAdaptiveAttempt,
  recordLearning,
  resetMastery,
  setMasteryMaxLevel,
} from './progress/learning.ts';
import { buildActivityEvidence } from './progress/playActivities.ts';
import { applyQuestIntent } from './progress/questIntents.ts';
import { bump } from './progress/progress.ts';
import { isRecord, type AnyRecord } from './progress/state.ts';

export function applyProgressIntent(
  save: AnyRecord,
  input: unknown,
  currentMap: string,
  now: number,
  context?: ProgressIntentContext,
): boolean {
  if (!isRecord(input) || typeof input.type !== 'string' || !isProgressIntentType(input.type)) return false;
  const validated = validateProgressIntent(input);
  if (!validated.ok) throw new ProgressIntentError(INVALID_ACTION, validated.message);
  const action = validated.action;

  switch (action.type) {
    case 'event': {
      return applyEventIntent(save, action, currentMap, now, context);
    }
    case 'recommendHome': {
      if (currentMap !== 'home') throw new ProgressIntentError(INVALID_ACTION, '推荐布局仅限 home 地图');
      recommendHomeLayout(save, gameContent());
      return true;
    }
    case 'undoRecommendedHome': {
      if (currentMap !== 'home') throw new ProgressIntentError(INVALID_ACTION, '还原推荐布局仅限 home 地图');
      undoRecommendedHomeLayout(save, gameContent(), action.previous, now);
      return true;
    }

    case 'learning': {
      recordLearning(save.learning, action.skillIds, action.outcome, now, action.label);
      for (const id of action.skillIds) {
        if (id.startsWith('math.')) {
          adjustLevel(save.learning, id, action.outcome, levelCapFor(String(save.settings?.curriculum ?? ''), id.slice(5)));
        }
      }
      return true;
    }

    case 'activityEvidence': {
      // 服务端按实例 id 重新算题核对答案；同一局重复提交不重复累计，仍按已执行返回 true。
      const entry = buildActivityEvidence(action.evidence, gameContent(), now);
      if (!appendEvidence(save.learning, entry)) return true;
      if (!action.evidence.questBound && EVIDENCE_PLAY_MODES.includes(entry.activityId)) {
        bump(save.progress, `activity.${entry.activityId}`);
      }
      return true;
    }

    case 'questHint': {
      if (save.quests.some((q: AnyRecord) => q && q.questId === action.questId && q.status === 'active')) {
        save.progress.storyFlags[`questhint:${action.questId}`] = true;
      }
      return true;
    }

    case 'recordDifficulty': {
      if (!(DIFFICULTY_DIMENSIONS as readonly string[]).includes(action.dimension)) {
        throw new ProgressIntentError(INVALID_ACTION, 'dimension 不合法');
      }
      const mastery = normalizeMastery(save.progress.mastery);
      const res = recordAdaptiveAttempt(mastery, action.dimension, action.attempt);
      save.progress.mastery = res.next;
      return true;
    }

    case 'setMasteryControl': {
      const mastery = normalizeMastery(save.progress.mastery);
      if (action.op === 'maxLevel') {
        if (!(DIFFICULTY_DIMENSIONS as readonly string[]).includes(action.dimension)) {
          throw new ProgressIntentError(INVALID_ACTION, 'dimension 不合法');
        }
        save.progress.mastery = setMasteryMaxLevel(mastery, action.dimension, action.maxLevel);
      } else {
        save.progress.mastery = resetMastery(mastery, action.dimension);
      }
      return true;
    }

    case 'markStarPhoneWelcomed': {
      save.progress.storyFlags['star_phone_welcomed'] = true;
      return true;
    }

    case 'markFirstUseGuideDone': {
      const curPhys = normalizePhysicalInventory(
        save.inventory.physical,
        String(save.profile.characterId),
        save.inventory.pantry,
        save.inventory.treats,
        save.inventory.ownedItems,
      );
      if (!curPhys.firstUseGuidesDone.includes(action.guideId) && curPhys.firstUseGuidesDone.length < 32) {
        save.inventory.physical = {
          ...curPhys,
          firstUseGuidesDone: [...curPhys.firstUseGuidesDone, action.guideId],
        };
      }
      return true;
    }

    case 'shopHelp': {
      return applyHomeCheckoutIntent(save, action, currentMap, now);
    }

    default:
      if (applyPurchaseIntent(save, action, currentMap, now)) return true;
      if (applyLifeIntent(save, action, currentMap, now)) return true;
      if (applyGuideIntent(save, action, currentMap, now, context)) return true;
      if (applyQuestIntent(save, action, currentMap, now)) return true;
      if (applyEquipmentIntent(save, action, currentMap, now)) return true;
      return false;
  }
}
