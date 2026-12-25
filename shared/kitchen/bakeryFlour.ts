/**
 * 66 号 §2.3 / §6.3：甜品普通面粉用量与合法顶料同源运行表。
 * 由 game-client/scripts/gen-bakery-flour.mjs 从 game-client/public/content/recipes.json 生成，请勿手改。
 * 重新生成：node game-client/scripts/gen-bakery-flour.mjs --write
 * 一致性核对：node game-client/scripts/gen-bakery-flour.mjs --check
 */

/** 28 道甜品配方 ID → 每份成品需要的普通面粉份数（0/1/2；rice_flour 不算普通面粉） */
const BAKERY_FLOUR_BY_RECIPE: ReadonlyMap<string, number> = new Map([
  ['apple_juice', 0],
  ['banana_shake', 0],
  ['brownie', 1],
  ['cake', 2],
  ['cocoa', 0],
  ['cookie', 2],
  ['cupcake', 1],
  ['donut', 2],
  ['fruit_salad', 0],
  ['ice_pop', 0],
  ['jelly', 0],
  ['juice', 0],
  ['lemonade', 0],
  ['macaron', 0],
  ['mango_yogurt', 0],
  ['milktea', 0],
  ['mochi', 0],
  ['pancake', 2],
  ['parfait', 0],
  ['pretzel', 2],
  ['pudding', 0],
  ['roll', 1],
  ['shortcake', 2],
  ['smoothie', 0],
  ['sundae', 0],
  ['tart', 1],
  ['toast', 0],
  ['waffle', 2],
]);

/** recipes.json 的合法顶料 ID */
const BAKERY_TOPPINGS: ReadonlySet<string> = new Set([
  'apple',
  'banana',
  'blueberry',
  'candle',
  'cherry',
  'choco',
  'cream',
  'honey',
  'jam',
  'lemon',
  'mango',
  'mint',
  'oats',
  'peach',
  'pearl',
  'powdered_sugar',
  'rose_petal',
  'sprinkle',
  'star_candy',
  'strawberry',
]);

/** 合法甜品返回每份普通面粉份数（0/1/2）；未知 recipeId 或非字符串返回 -1 */
export function bakeryFlourCount(recipeId: string): number {
  return typeof recipeId === 'string' ? (BAKERY_FLOUR_BY_RECIPE.get(recipeId) ?? -1) : -1;
}

/** 是否是 recipes.json 允许的甜品顶料 ID */
export function isBakeryTopping(id: string): boolean {
  return typeof id === 'string' && BAKERY_TOPPINGS.has(id);
}
