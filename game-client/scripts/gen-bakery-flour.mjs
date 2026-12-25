#!/usr/bin/env node
/**
 * 66 号 §2.3 / §6.3：从 game-client/public/content/recipes.json 生成甜品普通面粉用量与合法顶料运行表 shared/kitchen/bakeryFlour.ts。
 *
 * - 运行数量一律从 recipes.json 的 recipes[].ingredients[].id / count 读出（只认普通面粉 id === 'flour'，rice_flour 不算），
 *   再按 §2.3 已核实的 28 道甜品边界校验 JSON，不手抄第二份运行时数量。
 * - 重复运行结果一致；内容没变时 --write 不改写文件。
 *
 *   node game-client/scripts/gen-bakery-flour.mjs            # 打印统计
 *   node game-client/scripts/gen-bakery-flour.mjs --write    # 写入 shared/kitchen/bakeryFlour.ts
 *   node game-client/scripts/gen-bakery-flour.mjs --check    # 核对磁盘上的 shared/kitchen/bakeryFlour.ts 与 JSON 一致，不一致退出码 1
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const GAME_DIR = resolve(HERE, '..');
const REPO_DIR = resolve(GAME_DIR, '..');

export const RECIPES_FILE = resolve(GAME_DIR, 'public', 'content', 'recipes.json');
export const TARGET_FILE = resolve(REPO_DIR, 'shared/kitchen/bakeryFlour.ts');

/** 66 号 §2.3 已核实的 11 道用普通面粉甜品及用量（0/1/2），只用于构建期校验 JSON；运行表仍从 JSON 生成 */
export const PLAN_BAKERY_FLOUR = Object.freeze({
  cake: 2,
  cookie: 2,
  donut: 2,
  waffle: 2,
  pancake: 2,
  pretzel: 2,
  shortcake: 2,
  cupcake: 1,
  roll: 1,
  tart: 1,
  brownie: 1,
});

export const EXPECTED_BAKERY_RECIPE_COUNT = 28;
export const EXPECTED_FLOUR_RECIPE_COUNT = 11;

const SAFE_ID = /^[a-z0-9_]+$/;
const byCodePoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function fail(message) {
  throw new Error(message);
}

function assertId(value, label) {
  if (typeof value !== 'string' || !SAFE_ID.test(value)) fail(`${label} 必须是合法 ID（小写字母/数字/下划线）`);
  return value;
}

/** 校验 recipes.json 并按稳定顺序整理出运行表数据；任何与 §2.3 不符的情况直接抛错 */
export function buildBakeryFlourTable(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('recipes.json 顶层必须是对象');
  const recipes = raw.recipes;
  if (!Array.isArray(recipes)) fail('recipes.json 缺少 recipes 数组');
  if (recipes.length !== EXPECTED_BAKERY_RECIPE_COUNT) {
    fail(`recipes.json 应有 ${EXPECTED_BAKERY_RECIPE_COUNT} 道甜品，实际 ${recipes.length}`);
  }
  if (!Array.isArray(raw.toppings)) fail('recipes.json 缺少 toppings 数组');
  const toppings = [];
  const seenToppings = new Set();
  for (let i = 0; i < raw.toppings.length; i++) {
    const id = assertId(raw.toppings[i], `recipes.json toppings[${i}]`);
    if (seenToppings.has(id)) fail(`recipes.json toppings 重复：${id}`);
    seenToppings.add(id);
    toppings.push(id);
  }
  if (!toppings.length) fail('recipes.json toppings 不能为空');

  const flourByRecipe = new Map();
  const flourRecipeIds = [];
  for (let i = 0; i < recipes.length; i++) {
    const recipe = recipes[i];
    if (!recipe || typeof recipe !== 'object' || Array.isArray(recipe)) fail(`recipes.json recipes[${i}] 必须是对象`);
    const id = assertId(recipe.id, `recipes.json recipes[${i}].id`);
    if (flourByRecipe.has(id)) fail(`recipes.json 甜品 ID 重复：${id}`);
    if (!Array.isArray(recipe.ingredients)) fail(`recipes.json ${id} 缺少 ingredients 数组`);
    if (!Array.isArray(recipe.toppings)) fail(`recipes.json ${id} 缺少 toppings 数组`);
    for (const topping of recipe.toppings) {
      const t = assertId(topping, `recipes.json ${id} toppings`);
      if (!seenToppings.has(t)) fail(`recipes.json ${id} 引用了未登记的顶料 ${t}`);
    }
    let flour = 0;
    for (let j = 0; j < recipe.ingredients.length; j++) {
      const ingredient = recipe.ingredients[j];
      if (!ingredient || typeof ingredient !== 'object' || Array.isArray(ingredient)) {
        fail(`recipes.json ${id} ingredients[${j}] 必须是对象`);
      }
      const ingredientId = assertId(ingredient.id, `recipes.json ${id} ingredients[${j}].id`);
      if (ingredientId === 'flour') {
        if (!Number.isSafeInteger(ingredient.count) || ingredient.count <= 0) {
          fail(`recipes.json ${id} 的 flour 数量必须是正整数`);
        }
        flour += ingredient.count;
      }
    }
    flourByRecipe.set(id, flour);
    if (flour > 0) flourRecipeIds.push(id);
  }

  for (const [id, expected] of Object.entries(PLAN_BAKERY_FLOUR)) {
    if (!flourByRecipe.has(id)) fail(`recipes.json 缺少 §2.3 指定的甜品 ${id}`);
    if (flourByRecipe.get(id) !== expected) {
      fail(`recipes.json ${id} 普通面粉用量是 ${flourByRecipe.get(id)}，§2.3 要求 ${expected}`);
    }
  }
  for (const [id, flour] of flourByRecipe) {
    const expected = Object.hasOwn(PLAN_BAKERY_FLOUR, id) ? PLAN_BAKERY_FLOUR[id] : 0;
    if (flour !== expected) {
      fail(`recipes.json ${id} 普通面粉用量是 ${flour}，§2.3 要求 ${expected}（rice_flour 不能当普通面粉）`);
    }
  }
  if (flourRecipeIds.length !== EXPECTED_FLOUR_RECIPE_COUNT) {
    fail(`用普通面粉的甜品应有 ${EXPECTED_FLOUR_RECIPE_COUNT} 道，实际 ${flourRecipeIds.length}`);
  }

  return {
    recipeCount: recipes.length,
    flourRecipeIds: [...flourRecipeIds].sort(byCodePoint),
    flourByRecipe: [...flourByRecipe.entries()].sort(([a], [b]) => byCodePoint(a, b)),
    toppings: [...toppings].sort(byCodePoint),
  };
}

/** 生成 shared/kitchen/bakeryFlour.ts 的完整源码；输出只依赖 table，顺序和内容稳定可重复 */
export function renderBakeryFlourModule(table) {
  const lines = [];
  lines.push('/**');
  lines.push(' * 66 号 §2.3 / §6.3：甜品普通面粉用量与合法顶料同源运行表。');
  lines.push(' * 由 game-client/scripts/gen-bakery-flour.mjs 从 game-client/public/content/recipes.json 生成，请勿手改。');
  lines.push(' * 重新生成：node game-client/scripts/gen-bakery-flour.mjs --write');
  lines.push(' * 一致性核对：node game-client/scripts/gen-bakery-flour.mjs --check');
  lines.push(' */');
  lines.push('');
  lines.push('/** 28 道甜品配方 ID → 每份成品需要的普通面粉份数（0/1/2；rice_flour 不算普通面粉） */');
  lines.push('const BAKERY_FLOUR_BY_RECIPE: ReadonlyMap<string, number> = new Map([');
  for (const [id, count] of table.flourByRecipe) lines.push(`  ['${id}', ${count}],`);
  lines.push(']);');
  lines.push('');
  lines.push('/** recipes.json 的合法顶料 ID */');
  lines.push('const BAKERY_TOPPINGS: ReadonlySet<string> = new Set([');
  for (const id of table.toppings) lines.push(`  '${id}',`);
  lines.push(']);');
  lines.push('');
  lines.push('/** 合法甜品返回每份普通面粉份数（0/1/2）；未知 recipeId 或非字符串返回 -1 */');
  lines.push('export function bakeryFlourCount(recipeId: string): number {');
  lines.push("  return typeof recipeId === 'string' ? (BAKERY_FLOUR_BY_RECIPE.get(recipeId) ?? -1) : -1;");
  lines.push('}');
  lines.push('');
  lines.push('/** 是否是 recipes.json 允许的甜品顶料 ID */');
  lines.push('export function isBakeryTopping(id: string): boolean {');
  lines.push("  return typeof id === 'string' && BAKERY_TOPPINGS.has(id);");
  lines.push('}');
  return `${lines.join('\n')}\n`;
}

const normalizeEol = (text) => text.replace(/\r\n/g, '\n');

/** 磁盘上的 shared/kitchen/bakeryFlour.ts 是否与当前 recipes.json 生成的源码一致；一致返回 null */
export function diffAgainstDisk(table) {
  if (!existsSync(TARGET_FILE)) return 'shared/kitchen/bakeryFlour.ts 不存在，请运行 --write 生成';
  const current = readFileSync(TARGET_FILE, 'utf8');
  if (normalizeEol(current) !== renderBakeryFlourModule(table)) {
    return 'shared/kitchen/bakeryFlour.ts 与 recipes.json 生成的运行表不一致，请重新运行 --write';
  }
  return null;
}

function main(argv) {
  let table;
  try {
    const raw = JSON.parse(readFileSync(RECIPES_FILE, 'utf8'));
    table = buildBakeryFlourTable(raw);
  } catch (error) {
    console.error(`甜品面粉运行表校验失败：${error.message}`);
    return 1;
  }
  const summary = `${table.recipeCount} 道甜品，${table.flourRecipeIds.length} 道用普通面粉，${table.toppings.length} 个合法顶料`;
  if (argv.includes('--write')) {
    const rendered = renderBakeryFlourModule(table);
    const current = existsSync(TARGET_FILE) ? normalizeEol(readFileSync(TARGET_FILE, 'utf8')) : null;
    if (current === rendered) {
      console.log(`shared/kitchen/bakeryFlour.ts 已是最新（${summary}）`);
      return 0;
    }
    writeFileSync(TARGET_FILE, rendered, 'utf8');
    console.log(`已写入 shared/kitchen/bakeryFlour.ts（${summary}）`);
    return 0;
  }
  if (argv.includes('--check')) {
    const problem = diffAgainstDisk(table);
    if (problem) {
      console.error(problem);
      return 1;
    }
    console.log(`shared/kitchen/bakeryFlour.ts 与 recipes.json 一致（${summary}）`);
    return 0;
  }
  console.log(JSON.stringify({
    recipeCount: table.recipeCount,
    flourRecipeIds: table.flourRecipeIds,
    flourByRecipe: Object.fromEntries(table.flourByRecipe),
    toppings: table.toppings,
  }, null, 2));
  return 0;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = main(process.argv.slice(2));
}
