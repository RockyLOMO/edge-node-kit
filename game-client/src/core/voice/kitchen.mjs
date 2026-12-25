/**
 * 66 号 §4 / §5 / §7.2：家庭厨房 21 道菜的逐步双语朗读。
 *
 * 数据唯一来源是 shared/kitchen/kitchenRecipes.ts 的步骤图（与 shared/inventory/inventory.ts 的 HOME_DISH_CATALOG 关联）：
 * - 每一步生成 a / b 两种说法：a = step.en（“{Verb} the {object}.”或特殊句），
 *   b = step.enAlt（“Let's {verb} the {object}.”或特殊句的 Let's 变体）；
 * - 物理片段 id 使用 `k66-<dish>-<stepIndex>-<a|b>`（仓库的音频文件名只允许 [a-z0-9_-]，故把计划里的点写成连字符）；
 * - 逻辑语音额外提供 `k66.<dish>.<stepIndex>.<a|b>`（0 起算的 stepIndex，和 cookStage.ts 的取法一致），
 *   由 voice-catalog.mjs 放进 speechById，供运行时按 k66.<dish>.<index>.<variant> 点播；
 * - 同一句英文在几步里重复时共用同一个物理片段（资源库既有规则：同一段英文只有一个片段 id），
 *   每条步骤自己的逻辑语音仍在（指向共用片段）；
 * - 登记到 home/kitchen 功能，沿用现有增量生成、双音色与本地包；不联网、不合成。
 */
import { KITCHEN_DISH_IDS, kitchenSteps } from '../../../../shared/kitchen/kitchenRecipes.ts';

const KITCHEN_CATEGORY = 'kitchen';
const KITCHEN_TIER = 2;

/** k66.<dish>.<stepIndex>.<a|b> 逻辑语音 id（stepIndex 从 0 起算，与步骤数组下标一致） */
export function kitchenSpeechId(dishId, stepIndex, variant = 'a') {
  const id = String(dishId ?? '').replace(/^home:/, '');
  return `k66.${id}.${stepIndex}.${variant}`;
}

/** 物理片段 id（音频文件名）：k66-<dish>-<stepIndex>-<a|b> */
export function kitchenClipId(dishId, stepIndex, variant = 'a') {
  const id = String(dishId ?? '').replace(/^home:/, '');
  return `k66-${id}-${stepIndex}-${variant}`;
}

/**
 * 把厨房步骤的 a/b 朗读登记进语音注册表，返回 `k66.<dish>.<index>.<variant>` 的补充语音表。
 * voice-catalog.mjs 在 freeze() 之后把补充语音放进 catalog.speechById（不进入 speeches 的
 * 场景-功能-语义 id 体系，避免破坏现有语音 id 规则与统计）。
 */
export function registerKitchen(r, _raw) {
  const aliases = new Map();
  const kitchen = r.scope('home', 'kitchen');
  /** 同一句英文只保留一个物理片段 id（首次登记的 id），其余步骤引用它 */
  const clipByText = new Map();

  for (const dishId of KITCHEN_DISH_IDS) {
    const steps = kitchenSteps(dishId);
    steps.forEach((step, index) => {
      const variants = [
        ['a', step.en],
        ['b', step.enAlt || step.en],
      ];
      for (const [variant, rawText] of variants) {
        const text = String(rawText ?? '').replace(/\s+/g, ' ').trim();
        if (!text) continue;
        const key = `${dishId}-${index}-${variant}`;
        let clipId = clipByText.get(text);
        if (clipId) {
          kitchen.sequence(key, text, [clipId], { category: KITCHEN_CATEGORY, tier: KITCHEN_TIER });
        } else {
          const speech = kitchen.say(key, text, {
            id: kitchenClipId(dishId, index, variant),
            category: KITCHEN_CATEGORY,
            tier: KITCHEN_TIER,
          });
          clipId = speech?.clips?.[0];
          if (!clipId) continue;
          clipByText.set(text, clipId);
        }
        const speechId = kitchenSpeechId(dishId, index, variant);
        aliases.set(speechId, Object.freeze({
          speechId,
          scene: 'home',
          feature: 'kitchen',
          text,
          category: KITCHEN_CATEGORY,
          tier: KITCHEN_TIER,
          kind: 'sentence',
          clips: [clipId],
        }));
      }
    });
  }
  return aliases;
}
