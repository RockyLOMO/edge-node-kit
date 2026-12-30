/**
 * 花间蝴蝶 / 蜜蜂点击朗读（观察旁白视角，不让昆虫拟人开口说话）：
 * 小屋院子与星光小镇共用同一份句子、逻辑语音 id 与物理片段 id；由 garden.mjs 登记进统一语音目录（场景 garden / 功能 pollinator）。
 */
export const POLLINATOR_VOICE_SCENE = 'garden';
export const POLLINATOR_VOICE_FEATURE = 'pollinator';

export const POLLINATOR_LINES = {
  bee: [
    { id: 'bee-a', clipId: 'pollinator-bee-busy', en: 'Look at the busy bee!', zh: '看这只忙碌的小蜜蜂！' },
    { id: 'bee-b', clipId: 'pollinator-bee-nectar', en: 'The bee is collecting nectar.', zh: '小蜜蜂正在采花蜜。' },
    { id: 'bee-c', clipId: 'pollinator-bee-flower-to-flower', en: 'The bee flies from flower to flower.', zh: '小蜜蜂在花间飞来飞去。' },
  ],
  butterfly: [
    { id: 'butterfly-a', clipId: 'pollinator-butterfly-pretty', en: 'Look at the pretty butterfly!', zh: '看这只漂亮的蝴蝶！' },
    { id: 'butterfly-b', clipId: 'pollinator-butterfly-colorful-wings', en: 'Its wings are so colorful.', zh: '它的翅膀颜色真鲜艳。' },
    { id: 'butterfly-c', clipId: 'pollinator-butterfly-rests', en: 'The butterfly rests on a flower.', zh: '蝴蝶停在花朵上休息。' },
  ],
};

/** 变体 id（如 bee-a）→ 逻辑语音 id（garden-pollinator-bee-a） */
export function pollinatorSpeechId(variantId) {
  return `${POLLINATOR_VOICE_SCENE}-${POLLINATOR_VOICE_FEATURE}-${variantId}`;
}
