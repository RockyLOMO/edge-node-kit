/**
 * 69 号 T10/T13/T14：生活类补充进度意图的服务端可信规则。
 *
 * 当前仅接入可服务端验证的 petAction（与 game-client/src/core/rules.ts 1171–1210 同口径）：
 * 宠物种类、动作目录、已解锁动作与首奖金额全部取自服务端内容目录和当前角色存档，
 * 首次奖励由 firstActions 与永久幂等键 pet:<characterId>:first:<action> 双重去重。
 *
 * englishSet 与 gardenBouquet 暂无可信答题凭证或服务端发单，无法验证，返回 false 且无副作用，
 * 绝不凭客户端自报 independent 或随机 orderId 发放金币。
 *
 * 校验失败一律抛 ProgressIntentError(INVALID_ACTION, 中文原因) 且不留下部分修改；不支持的类型返回 false。
 */
import type { ProgressIntent } from '../../../../shared/save/progressIntents.ts';
import { contentPetAction, contentPetDef, gameContent } from './content.ts';
import { INVALID_ACTION, ProgressIntentError } from './errors.ts';
import { recordLearning } from './learning.ts';
import { applyEvent, settle } from './quests.ts';
import { isRecord, type AnyRecord } from './state.ts';
import { grantReward } from './wallet.ts';

// 使用函数声明返回 never，确保 TS 在 invalid(...) 调用后进行控制流缩窄。
function invalid(reason: string): never {
  throw new ProgressIntentError(INVALID_ACTION, reason);
}

function assertLearningShape(save: AnyRecord): void {
  if (
    !isRecord(save.learning) ||
    !isRecord(save.learning.skills) ||
    !isRecord(save.learning.levels) ||
    !isRecord(save.learning.streaks) ||
    !Array.isArray(save.learning.recent)
  ) {
    invalid('存档学习字段不完整');
  }
}

/** 校验 petAction 后续 grantReward / applyEvent / settle 会读写的存档字段，保证失败时不产生部分修改。 */
function assertPetSaveShape(save: AnyRecord, pet: AnyRecord): void {
  if (
    !isRecord(save.progress) ||
    !Array.isArray(save.progress.claimedEventIds) ||
    !isRecord(save.progress.metrics) ||
    !isRecord(save.progress.storyFlags) ||
    !Array.isArray(save.progress.unlocks) ||
    !Array.isArray(save.progress.stickers) ||
    !Array.isArray(save.progress.milestones) ||
    !Array.isArray(save.progress.discovered) ||
    !isRecord(save.progress.visited)
  ) {
    invalid('存档进度字段不完整');
  }
  if (!Array.isArray(save.quests)) invalid('存档任务字段不完整');
  if (!isRecord(save.profile) || typeof save.profile.characterId !== 'string' || !save.profile.characterId) {
    invalid('存档角色信息缺失');
  }
  if (!isRecord(save.inventory)) invalid('存档库存字段不完整');
  if (!isRecord(save.npcs) || !isRecord(save.npcs.friendship)) invalid('存档居民字段不完整');
  if (!Array.isArray(pet.unlockedActions) || !Array.isArray(pet.firstActions)) {
    invalid('存档宠物动作字段不完整');
  }
  assertLearningShape(save);
}

export function applyLifeIntent(
  save: AnyRecord,
  action: ProgressIntent,
  currentMap: string,
  now: number,
): boolean {
  switch (action.type) {
    case 'petAction': {
      // 宠物照顾与陪玩交互只发生在小屋（roomEditor 的 isLiveHome；其它房间只提示回小屋）。
      if (currentMap !== 'home') invalid('宠物互动仅限 home 地图');
      if (typeof action.action !== 'string' || !action.action) invalid('宠物动作不合法');
      const practice = action.practice;
      if (practice !== undefined && practice !== 'independent' && practice !== 'hinted') {
        invalid('宠物练习结果不合法');
      }
      if (!isRecord(save.pet)) invalid('存档宠物信息缺失');
      const pet = save.pet;
      assertPetSaveShape(save, pet);

      const content = gameContent();
      const kind = typeof pet.kind === 'string' ? pet.kind : '';
      const def = contentPetDef(content, kind);
      if (!def || !Array.isArray(def.actions)) invalid('未知的宠物种类');
      if (!contentPetAction(content, action.action)) invalid('未知的宠物互动动作');
      if (!def.actions.includes(action.action)) invalid('这种宠物不会做这个动作');
      if (!pet.unlockedActions.includes(action.action)) invalid('还没有解锁这个动作');

      const petEco = content.economy?.petFirstAction;
      if (!isRecord(petEco) || typeof petEco.coins !== 'number' || !Number.isFinite(petEco.coins) || petEco.coins < 0) {
        invalid('宠物互动奖励配置缺失');
      }
      const firstCoins = petEco.coins;
      const firstStars = typeof petEco.stars === 'number' && Number.isFinite(petEco.stars) ? petEco.stars : 0;

      const actionId = action.action;
      const firstActions: unknown[] = pet.firstActions;
      const unlockedActions: unknown[] = pet.unlockedActions;
      const isFirst = !firstActions.includes(actionId);
      const characterId = save.profile.characterId as string;

      if (practice !== undefined) {
        recordLearning(save.learning, [`en.pet.${actionId}`], practice, now, '宠物心愿');
      }
      if (actionId === 'sleep') pet.sleeping = !pet.sleeping;
      pet.affinity = Math.min(999, Math.max(0, Number(pet.affinity) || 0) + 1);
      pet.mood = 100;
      if (isFirst) {
        firstActions.push(actionId);
        // 首次奖励由服务端 firstActions 与永久幂等键共同去重，金额只取 economy.petFirstAction。
        grantReward(
          save,
          content,
          `pet:${characterId}:first:${actionId}`,
          { coins: [firstCoins, firstCoins], stars: firstStars },
          '和小伙伴互动',
        );
      }
      if (actionId === def.favorite && !pet.favoriteFound) {
        pet.favoriteFound = true;
        if (!unlockedActions.includes('wash')) unlockedActions.push('wash');
      }
      if (pet.affinity >= 5 && !unlockedActions.includes('brush')) unlockedActions.push('brush');
      if (pet.affinity >= 2 && !unlockedActions.includes('sleep')) unlockedActions.push('sleep');
      applyEvent(save, { type: 'pet', action: actionId }, content, now);
      settle(save, content, now);
      return true;
    }

    // englishSet / gardenBouquet 等其余意图待补齐可信凭证或服务端发单后再接入，当前一律返回 false。
    default:
      return false;
  }
}
