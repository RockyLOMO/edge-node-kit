/**
 * 甜甜圈魔法屋（bakery）的语音：厨房、客人点单、收银台、朋友分餐、数一数盘子。
 * 只导出 registerBakery(registry, raw)。
 */
import { numberWord } from './format.mjs';
import { SHAPES, VESSELS } from './tables.mjs';
import { arr, keyOf, obj, str } from './util.mjs';

export function registerBakery(r, raw) {
  const source = obj(raw);
  const recipes = arr(obj(source.recipes).recipes);
  const ingredients = arr(obj(source.recipes).ingredients);
  const toppingIds = arr(obj(source.recipes).toppings);
  const quests = arr(obj(source.quests).templates);
  const recipeEn = new Map(recipes.map((rec) => [str(obj(rec).id), str(obj(rec).en)]));
  const ingredientEn = new Map(ingredients.map((ing) => [str(obj(ing).id), str(obj(ing).en)]));
  /** 「2 servings of strawberry cake with cream and a candle」 */
  const orderItem = (recipeId, qty, tops) => {
    const food = recipeEn.get(recipeId) || recipeId;
    const topping = tops.map((id) => ingredientEn.get(id)).filter(Boolean).join(' and ');
    return `${qty} ${qty === 1 ? 'serving' : 'servings'} of ${food}${topping ? ` with ${topping}` : ''}`;
  };
  const orderLine = (parts) => `Can I have ${parts.join(' and ')}, please?`;

  // ── 厨房：拿容器、搅拌、进烤箱 ──
  const kitchen = r.scope('bakery', 'kitchen');
  for (const vessel of VESSELS) {
    kitchen.say(`take-${vessel}`, `Take a ${vessel}.`, { category: 'kitchen' });
    kitchen.say(`take-${vessel}-label`, `Take a ${vessel}`, { category: 'ui' });
  }
  kitchen.say('stir-mixture', 'Stir the mixture.', { category: 'kitchen' });
  kitchen.say('oven', 'Put it in the oven.', { category: 'kitchen' });
  for (const text of ['Plate', 'Add', 'Mix', 'Bake', 'Decorate', 'Stir', 'Add the Decorations', 'Ready to Serve']) kitchen.line(text, { category: 'ui' });

  // ── 客人点单：单份 / 多份 / 加顶料（第一批），两份甜品（第二批） ──
  const order = r.scope('bakery', 'order');
  for (const rec of recipes) {
    const id = str(obj(rec).id);
    order.say(`${keyOf(id)}-1`, orderLine([orderItem(id, 1, [])]), { category: 'bakery-order' });
    for (let qty = 2; qty <= 9; qty++) order.say(`${keyOf(id)}-${qty}`, orderLine([orderItem(id, qty, [])]), { category: 'bakery-order' });
  }
  // 任务里写死了顶料的订单（生日蛋糕、玫瑰果冻、星星饼干……）
  for (const t of quests) {
    for (const step of arr(obj(t).steps)) {
      if (obj(step).type !== 'cook') continue;
      const tops = arr(obj(step).toppings);
      if (!tops.length) continue;
      const recipeRef = obj(step).recipe;
      const recipePool = typeof recipeRef === 'string' && !recipeRef.startsWith('$')
        ? [recipeRef]
        : recipes.map((rec) => str(obj(rec).id));
      const toppingSets = tops.every((x) => typeof x === 'string' && !x.startsWith('$'))
        ? [tops]
        : toppingIds.map((id) => [id]);
      for (const recipeId of recipePool) {
        for (const set of toppingSets) {
          order.say(`${keyOf(recipeId)}-1-with-${set.map(keyOf).join('-and-')}`, orderLine([orderItem(recipeId, 1, set)]), { category: 'bakery-order' });
        }
      }
    }
  }
  // 两份甜品（顺序不同句子也不同）：散客和心愿都会点到
  for (const a of recipes) {
    for (const b of recipes) {
      if (str(obj(a).id) === str(obj(b).id)) continue;
      order.say(`${keyOf(str(obj(a).id))}-1-and-${keyOf(str(obj(b).id))}-1`, orderLine([orderItem(str(obj(a).id), 1, []), orderItem(str(obj(b).id), 1, [])]), {
        category: 'bakery-order',
        tier: 2,
      });
    }
  }
  // 三份、或者其中一份要好几份的订单穷举整句会爆炸，用片段拼（planner.mjs）
  const servings = new Map();
  for (let n = 1; n <= 9; n++) {
    servings.set(String(n), order.piece(`frame-servings-${n}`, `fr-servings-${n}`, `${numberWord(n)} ${n === 1 ? 'serving' : 'servings'} of`, { category: 'fragment', tier: 2 }).clips[0]);
  }
  const with_ = order.piece('frame-with', 'fr-with', 'with', { category: 'fragment', tier: 2 }).clips[0];
  const please = order.piece('frame-please', 'fr-order-please', ', please?', { category: 'fragment', tier: 2 }).clips[0];
  r.shared.order = {
    foods: recipes.map((rec) => str(obj(rec).en)),
    toppings: toppingIds.map((id) => ingredientEn.get(id)).filter(Boolean),
    qty: servings,
    with: with_,
    please,
  };

  // ── 收银台：题干（加法 / 减法用片段拼）+ 结果句 ──
  const cashier = r.scope('bakery', 'cashier');
  // 找零：总价 4–9 / 11–18 / 21–45，付的钱由总价决定（10 / 20 / 50）
  for (const [lo, hi] of [[4, 9], [11, 18], [21, 45]]) {
    for (let total = lo; total <= hi; total++) {
      const paid = total <= 9 ? 10 : total <= 19 ? 20 : 50;
      cashier.say(`change-${paid}-${total}`, `The customer paid ${paid}. The price is ${total}. How much change?`, { category: 'cashier' });
    }
  }
  // 平均分：每只分到 1–9 颗、分给 2–6 只
  for (const [kmin, kmax, qmin, qmax] of [[2, 3, 1, 3], [2, 4, 2, 5], [3, 6, 3, 9]]) {
    for (let groups = kmin; groups <= kmax; groups++) {
      for (let each = qmin; each <= qmax; each++) {
        cashier.say(`share-${groups}-${each}`, `Share ${groups * each} treats among ${groups} friends. How many does each friend get?`, { category: 'cashier' });
      }
    }
  }
  // 数一数：盘子里 5–9 颗、需要 11–18 颗
  for (const hi of [12, 15, 18]) {
    for (let have = 5; have <= 9; have++) {
      for (let need = Math.max(have + 3, 11); need <= hi; need++) {
        cashier.say(`count-${have}-${need}`, `You have ${have} treats. You need ${need}. How many more?`, { category: 'cashier' });
      }
    }
  }
  // 表内乘法：2–9 份 × 2–9 元
  for (let qty = 2; qty <= 9; qty++) {
    for (let unit = 2; unit <= 9; unit++) {
      cashier.say(`multiply-${qty}-${unit}`, `There are ${qty} treats. Each costs ${unit} coins. How much altogether?`, { category: 'cashier' });
    }
  }
  // 图形：数一种，或数两种（两种时顺序也读得出来）
  for (const a of SHAPES) {
    cashier.say(`shape-${a}`, `Count the ${a} shapes.`, { category: 'cashier' });
    for (const b of SHAPES) if (b !== a) cashier.say(`shape-${a}-and-${b}`, `Count the ${a} and ${b} shapes.`, { category: 'cashier' });
  }
  cashier.say('measure', 'How many centimeters long is the ribbon?', { category: 'cashier' });
  cashier.say('more', 'Which plate has more treats?', { category: 'cashier' });
  cashier.say('pattern', 'Look at the flower pattern. What comes next?', { category: 'cashier' });
  cashier.say('time', 'What time is it?', { category: 'cashier' });
  cashier.line('Nearly there. Try again.', { category: 'feedback' });
  // 答对之后读答案：0..98
  const result = r.scope('bakery', 'math-result');
  for (let answer = 0; answer <= 98; answer++) result.say(`answer-${answer}`, `Well done! The answer is ${answer}.`, { category: 'math-result' });

  // ── 朋友分餐 ──
  const sharing = r.scope('bakery', 'sharing');
  for (const friend of ['Mimi', 'Bear', 'Kitty']) sharing.say(`one-for-${friend.toLowerCase()}`, `One for ${friend}.`, { category: 'sharing' });
  sharing.say('take-one-back', 'Take one back.', { category: 'sharing' });
  for (const want of [2, 3, 4]) sharing.say(`want-${want}`, `I want ${want}.`, { category: 'sharing' });
  for (let left = 0; left <= 12; left++) sharing.say(`left-${left}`, `${left} left`, { category: 'sharing' });
  for (const [text, category] of [
    ['Share with Friends', 'ui'], ['Give One', 'ui'],
    ['Share any way you like.', 'tutorial'], ['Give each friend what they ask for.', 'tutorial'],
    ['Give everyone the same amount.', 'tutorial'],
    ['Thank you for sharing!', 'feedback'], ['Count the plates again.', 'feedback'],
  ]) {
    sharing.line(text, { category });
  }

  // ── 数一数盘子 ──
  const plates = r.scope('bakery', 'plate-math');
  plates.say('compare-question', 'Which plate has more, or are they the same?', { category: 'plates' });
  plates.say('give-away-one', 'Give away one portion. How many are left?', { category: 'plates' });
  for (let n = 2; n <= 99; n++) plates.say(`give-away-${n}`, `Give away ${n} portions. How many are left?`, { category: 'plates' });
  for (let n = 0; n <= 98; n++) plates.say(`left-${n}`, `${n} left.`, { category: 'plates' });
  plates.say('give-ten', 'Give ten.', { category: 'plates' });
  plates.say('give-one', 'Give one.', { category: 'plates' });
  for (let n = 1; n <= 9; n++) plates.say(`give-${n}`, `Give ${n}.`, { category: 'plates' });
  for (const [text, category] of [
    ['Count the Plates', 'ui'], ['Compare', 'ui'], ['Take Away', 'ui'], ['Same', 'ui'], ['Split Ten', 'ui'],
    ['Left', 'ui'], ['Right', 'ui'], ['On the tray', 'ui'], ['Shared', 'ui'], ['10 portions', 'ui'],
    ['That is right!', 'feedback'], ['Count again.', 'feedback'],
  ]) {
    plates.line(text, { category });
  }

  // ── 营业页 ──
  const serve = r.scope('bakery', 'serve');
  for (const [text, category] of [
    ['Serve', 'ui'], ['Checkout', 'ui'],
    ['Delicious! Thank you!', 'feedback'], ['Delicious! Thank you for the treats.', 'feedback'],
  ]) {
    serve.line(text, { category });
  }
  const tab = r.scope('bakery', 'tab');
  for (const text of ['Orders', 'Free Kitchen', 'Decorate the Bakery']) tab.line(text, { category: 'tab' });
}
