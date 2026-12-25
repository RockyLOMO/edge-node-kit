/**
 * 任务（quest）的语音：每个任务步骤的英文半句（stepTexts 里「 / 」前面的那一段）。
 * 只导出 registerQuest(registry, raw)；raw 是 public/content 的 7 个 JSON 解析后的对象，这里用 quests.json。
 */
import { clipId } from './text.mjs';
import { arr, obj, str } from './util.mjs';

export function registerQuest(r, raw) {
  const step = r.scope('quest', 'step');
  for (const t of arr(obj(obj(raw).quests).templates)) {
    for (const text of arr(obj(t).stepTexts)) {
      const cut = str(text).indexOf(' / ');
      if (cut > 0) step.say(clipId(text.slice(0, cut)), str(text).slice(0, cut), { category: 'quest' });
    }
  }
}
