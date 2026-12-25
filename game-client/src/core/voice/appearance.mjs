/**
 * 52 号 §4：统一外观语义语音目录（4 肤色 / 4 瞳色 + 规范化的发型/发色/妆容/发饰 canonical English）。
 * 保持 items.json 与历史 cori 344 基线完全兼容，所有新规范化英文均在此显式登记并复用既有同文本片段。
 */
export function registerAppearance(r) {
  const skin = r.scope('appearance', 'skin');
  for (const [key, text] of [
    ['peach', 'Peach skin tone.'],
    ['cream', 'Cream skin tone.'],
    ['honey', 'Honey skin tone.'],
    ['cocoa', 'Cocoa skin tone.'],
  ]) {
    skin.say(key, text, { category: 'item', tier: 1 });
  }

  const eyes = r.scope('appearance', 'eyes');
  for (const [key, text, id] of [
    ['violet', 'Violet eyes.'],
    ['brown', 'Brown eyes.'],
    ['blue', 'Blue eyes.', 'app-blue-eyes'],
    ['green', 'Green eyes.', 'app-green-eyes'],
  ]) {
    eyes.say(key, text, { category: 'item', tier: 1, ...(id ? { id } : {}) });
  }

  const canonical = r.scope('appearance', 'canonical');
  for (const [key, text] of [
    ['hair-bob', 'bob hair'],
    ['hair-cat-ears', 'cat-ear buns'],
    ['hair-boy-curly', 'curly short hair'],
    ['hair-boy-cap', 'cap-style short hair'],
    ['hair-short-curls', 'short curls'],
    ['hairc-silver', 'silver hair'],
    ['hairc-strawberry', 'strawberry red hair'],
    ['lips-coral', 'coral lips'],
    ['blush-pink', 'pink blush'],
    ['blush-peach', 'peach blush'],
    ['blush-lavender', 'lavender blush'],
    ['eyes-blue', 'blue eyeshadow'],
    ['eyes-purple', 'purple eyeshadow'],
    ['eyes-pink', 'pink eyeshadow'],
    ['eyes-green', 'green eyeshadow'],
    ['crown-crystal-tiara', 'crystal tiara'],
    ['crown-bunny-ears', 'bunny ears'],
  ]) {
    canonical.say(key, text, { category: 'item', tier: 1 });
  }
}
