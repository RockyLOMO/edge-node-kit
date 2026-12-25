/**
 * 历史片段的冻结决定。由基线导出（2026-12-06，main dd404f3cffba321bdd8b93403bebf788c91cafb3，语音目录 6725 段），不要手改。
 *
 * 语音目录以前按注册顺序定两件事，这里把当时的结果固定下来，之后不再受登记顺序影响：
 * - LEGACY_IDS：按文本生成的 id 被另一段只差标点的英文占了，后来登记的那一段拿到带后缀的 id
 *   （"0 left" → 0-left-plain，因为 "0 left." 已经用了 0-left）。共 22 条；
 * - LEGACY_TEXT：同一段英文在几处的写法只差大小写（bear / Bear），音频是按先登记的那一条合成的。共 22 条，
 *   合成文本（目录里的 text）以这里的写法为准。
 * 键：kind + '|' + normalizeText(文本)。
 *
 * 以后新增的片段不要往这里加：需要固定 id 就在登记时显式给 id，几种写法要统一。
 */
export const LEGACY_IDS = {
  'sentence|0 left': '0-left-plain',
  'sentence|1 left': '1-left-plain',
  'sentence|10 left': '10-left-plain',
  'sentence|11 left': '11-left-plain',
  'sentence|12 left': '12-left-plain',
  'sentence|2 left': '2-left-plain',
  'sentence|3 left': '3-left-plain',
  'sentence|4 left': '4-left-plain',
  'sentence|5 left': '5-left-plain',
  'sentence|6 left': '6-left-plain',
  'sentence|7 left': '7-left-plain',
  'sentence|8 left': '8-left-plain',
  'sentence|9 left': '9-left-plain',
  'sentence|give one.': 'give-one-dot',
  'sentence|i want a pink dress!': 'i-want-a-pink-dress-bang',
  'sentence|it is sunny today!': 'it-is-sunny-today-bang',
  'sentence|place the bookshelf': 'place-the-bookshelf-plain',
  'sentence|sit on the sofa': 'sit-on-the-sofa-plain',
  'sentence|take a cup': 'take-a-cup-plain',
  'sentence|take a glass': 'take-a-glass-plain',
  'sentence|take a plate': 'take-a-plate-plain',
  'sentence|try again.': 'try-again-dot',
};

export const LEGACY_TEXT = {
  'sentence|bear': 'bear',
  'sentence|bookshelf': 'bookshelf',
  'sentence|bow': 'bow',
  'sentence|brush': 'brush',
  'sentence|feed': 'feed',
  'sentence|flower': 'flower',
  'sentence|fox': 'fox',
  'sentence|hair': 'hair',
  'sentence|left': 'left',
  'sentence|pat': 'pat',
  'sentence|plant': 'plant',
  'sentence|plate': 'plate',
  'sentence|play': 'play',
  'sentence|right': 'right',
  'sentence|sheep': 'sheep',
  'sentence|shoes': 'shoes',
  'sentence|short': 'short',
  'sentence|sleep': 'sleep',
  'sentence|sunny': 'sunny',
  'sentence|teddy bear': 'teddy bear',
  'sentence|toy kitchen': 'toy kitchen',
  'sentence|well done!': 'Well Done!',
};
