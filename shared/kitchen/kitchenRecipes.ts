/**
 * 66 号 §4 / §5 / §7.2：21 道家庭结果（原 17 道 + 白米饭 + 3 种创作组合）的真实步骤图。
 *
 * 纯数据 + 纯函数，不依赖 DOM、存储、网络或浏览器时钟：
 * - 唯一关联 `HOME_DISH_CATALOG`（`home:<id>`），配方成本只在 shared/inventory/inventory.ts 维护；
 * - 每个 step 绑定 §4 的动作原语（whisk 统一用 stir）、工位、工具、对象、目标、依赖、双语朗读与工序阈值；
 * - 依赖图按 §5 的从左到右与「＋」独立分支编译：`requires` 指向已完成的前置节点，
 *   独立分支的步骤只需等待共同前置，汇合节点同时依赖所有分支末端；
 * - 每个 stepId = `${dishId}/${两位序号}/${循环号}`：非循环步骤循环号为 0，循环迭代从 1 开始；
 * - 免费自来水不引入库存（无 `introduces`），其余每种原料恰好由一次 `take` 步骤引入；
 * - 每道菜最后一个节点固定为 §3.4 装盘与目的地确认（`station=plate`，`variant` 写入盘型与去向范围）。
 */

import { HOME_DISH_MAP } from '../inventory/inventory.ts';
import type { DishLookPoint } from '../inventory/inventory.ts';

export const KITCHEN_ACTIONS = [
  'take',
  'wash',
  'cut',
  'crack',
  'stir',
  'pour',
  'peel',
  'spread',
  'rotate',
  'squeeze',
  'knead',
  'flip',
  'place',
  'heat',
  'blend',
  'scoop',
] as const;

export type KitchenAction = (typeof KITCHEN_ACTIONS)[number];

export const KITCHEN_STATIONS = [
  'sink',
  'board',
  'bowl',
  'pan',
  'pot',
  'riceCooker',
  'blender',
  'oven',
  'plate',
] as const;

export type KitchenStation = (typeof KITCHEN_STATIONS)[number];

export type KitchenPhase = 'prep' | 'mix' | 'heat' | 'plate';

export type KitchenCategory = 'breakfast' | 'meals' | 'drinks' | 'pet' | 'creation';

export type KitchenMealCategory = Exclude<KitchenCategory, 'creation'>;

/** 与 shared/inventory/inventory.ts 的 DishLook 同维度，只声明本工序改变的维度 */
export interface KitchenLookDelta {
  readonly plate?: 0 | 1 | 2;
  readonly pieces?: 4 | 6;
  readonly mix?: 0 | 1;
  readonly browning?: 0 | 1;
  readonly water?: 0 | 1;
  readonly points?: readonly DishLookPoint[];
}

export interface KitchenLoopInfo {
  readonly key: string;
  readonly index: number;
  readonly count: number;
}

export interface KitchenStep {
  readonly id: string;
  readonly action: KitchenAction;
  readonly station: KitchenStation;
  readonly tool: string;
  readonly object: string;
  readonly target: string;
  readonly requires: readonly string[];
  readonly en: string;
  readonly zh: string;
  readonly variant?: string;
  readonly durationMs?: number;
  /** “Let's …” 轮换句（与 en 成对；点听可重播） */
  readonly enAlt?: string;
  /** “一起…吧。” 轮换句（与 zh 成对） */
  readonly zhAlt?: string;
  /** 备料 / 混合 / 加热 / 出品图标分组（空组略过） */
  readonly phase?: KitchenPhase;
  /** 方括号内的独立分支名；汇合后为空 */
  readonly branch?: string;
  /** 循环组：同一 key 的 1..count 号迭代 */
  readonly loop?: KitchenLoopInfo;
  /** 该工序可写入的外观参数 */
  readonly look?: KitchenLookDelta;
  /** 该步骤首次引入的付费原料 SKU（水为免费工序，不写） */
  readonly introduces?: string;
  /** 材质前后态（供食品层按状态重绘） */
  readonly materialFrom?: string;
  readonly materialTo?: string;
}

export interface KitchenRecipeMeta {
  readonly id: string;
  readonly key: `home:${string}`;
  readonly en: string;
  readonly zh: string;
  readonly category: KitchenCategory;
  readonly mealCategory: KitchenMealCategory;
  readonly isCreation: boolean;
  readonly sizeUnits: 1 | 2;
}

// ───────────────────── 文本与构建工具 ─────────────────────

interface StepSpeech {
  readonly en: string;
  readonly zh: string;
  readonly enAlt: string;
  readonly zhAlt: string;
}

function say(verbEn: string, restEn: string, verbZh: string, restZh: string, punct: '.' | '!' = '.'): StepSpeech {
  const endZh = punct === '!' ? '！' : '。';
  const lowerVerb = verbEn.charAt(0).toLowerCase() + verbEn.slice(1);
  return {
    en: `${verbEn} ${restEn}${punct}`,
    zh: `${verbZh}${restZh}${endZh}`,
    enAlt: `Let's ${lowerVerb} ${restEn}${punct}`,
    zhAlt: `一起${verbZh}${restZh}吧${endZh}`,
  };
}

function special(en: string, zh: string, enAlt: string, zhAlt: string): StepSpeech {
  return { en, zh, enAlt, zhAlt };
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function normalizeDishId(dishId: string): string {
  const raw = String(dishId ?? '').trim();
  return raw.startsWith('home:') ? raw.slice('home:'.length) : raw;
}

interface StepInput {
  readonly action: KitchenAction;
  readonly station: KitchenStation;
  readonly tool: string;
  readonly object: string;
  readonly target: string;
  readonly after?: string | readonly string[];
  readonly speech: StepSpeech;
  readonly variant?: string;
  readonly durationMs?: number;
  readonly phase: KitchenPhase;
  readonly branch?: string;
  readonly loop?: KitchenLoopInfo;
  readonly look?: KitchenLookDelta;
  readonly introduces?: string;
  readonly materialFrom?: string;
  readonly materialTo?: string;
}

interface DishBuilder {
  readonly dishId: string;
  add(input: StepInput): string;
  snapshot(): readonly KitchenStep[];
}

function createDishBuilder(dishId: string): DishBuilder {
  const steps: KitchenStep[] = [];
  const known = new Set<string>();
  let serial = 0;

  const add = (input: StepInput): string => {
    const requiresList: string[] = [];
    if (typeof input.after === 'string') requiresList.push(input.after);
    else if (Array.isArray(input.after)) requiresList.push(...input.after);
    const requires = [...new Set(requiresList)];
    for (const dep of requires) {
      if (!known.has(dep)) {
        throw new Error(`kitchenRecipes: ${dishId} 的步骤依赖了不存在或次序更晚的节点：${dep}`);
      }
    }
    if (!input.speech.en.trim() || !input.speech.zh.trim() || !input.speech.enAlt.trim() || !input.speech.zhAlt.trim()) {
      throw new Error(`kitchenRecipes: ${dishId} 的步骤朗读文本为空`);
    }
    serial += 1;
    const loopIndex = input.loop ? input.loop.index : 0;
    const id = `${dishId}/${pad2(serial)}/${loopIndex}`;
    const step: KitchenStep = Object.freeze({
      id,
      action: input.action,
      station: input.station,
      tool: input.tool,
      object: input.object,
      target: input.target,
      requires: Object.freeze(requires),
      en: input.speech.en,
      zh: input.speech.zh,
      ...(input.variant ? { variant: input.variant } : {}),
      ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
      enAlt: input.speech.enAlt,
      zhAlt: input.speech.zhAlt,
      phase: input.phase,
      ...(input.branch ? { branch: input.branch } : {}),
      ...(input.loop ? { loop: Object.freeze({ ...input.loop }) } : {}),
      ...(input.look ? { look: Object.freeze({ ...input.look }) } : {}),
      ...(input.introduces ? { introduces: input.introduces } : {}),
      ...(input.materialFrom ? { materialFrom: input.materialFrom } : {}),
      ...(input.materialTo ? { materialTo: input.materialTo } : {}),
    });
    steps.push(step);
    known.add(id);
    return id;
  };

  return { dishId, add, snapshot: () => Object.freeze([...steps]) };
}

// ───────────────────── 菜名与分类（关联 HOME_DISH_CATALOG）─────────────────────

interface RecipeDef {
  readonly id: string;
  readonly category: KitchenCategory;
  readonly mealCategory: KitchenMealCategory;
  readonly build: (b: DishBuilder) => string;
}

const RECIPE_DEFS: readonly RecipeDef[] = [
  { id: 'tomato_egg', category: 'meals', mealCategory: 'meals', build: buildTomatoEgg },
  { id: 'fruit_salad', category: 'breakfast', mealCategory: 'breakfast', build: buildFruitSalad },
  { id: 'banana_milkshake', category: 'drinks', mealCategory: 'drinks', build: buildBananaMilkshake },
  { id: 'carrot_soup', category: 'meals', mealCategory: 'meals', build: buildCarrotSoup },
  { id: 'pet_fish_feast', category: 'pet', mealCategory: 'pet', build: buildPetFishFeast },
  { id: 'sausage_pancake', category: 'breakfast', mealCategory: 'breakfast', build: buildSausagePancake },
  { id: 'crispy_chicken', category: 'meals', mealCategory: 'meals', build: buildCrispyChicken },
  { id: 'seafood_noodles', category: 'meals', mealCategory: 'meals', build: buildSeafoodNoodles },
  { id: 'pear_grape_salad', category: 'breakfast', mealCategory: 'breakfast', build: buildPearGrapeSalad },
  { id: 'cucumber_salad', category: 'meals', mealCategory: 'meals', build: buildCucumberSalad },
  { id: 'potato_broccoli_soup', category: 'meals', mealCategory: 'meals', build: buildPotatoBroccoliSoup },
  { id: 'pork_rice', category: 'meals', mealCategory: 'meals', build: buildPorkRice },
  { id: 'beef_noodles', category: 'meals', mealCategory: 'meals', build: buildBeefNoodles },
  { id: 'salmon_broccoli', category: 'meals', mealCategory: 'meals', build: buildSalmonBroccoli },
  { id: 'crab_rice', category: 'meals', mealCategory: 'meals', build: buildCrabRice },
  { id: 'yogurt_fruit_bowl', category: 'breakfast', mealCategory: 'breakfast', build: buildYogurtFruitBowl },
  { id: 'bread_cheese_sandwich', category: 'breakfast', mealCategory: 'breakfast', build: buildBreadCheeseSandwich },
  { id: 'steamed_rice', category: 'meals', mealCategory: 'meals', build: buildSteamedRice },
  { id: 'berry_banana_shake', category: 'creation', mealCategory: 'drinks', build: buildBerryBananaShake },
  { id: 'egg_cheese_sandwich', category: 'creation', mealCategory: 'breakfast', build: buildEggCheeseSandwich },
  { id: 'carrot_egg_rice', category: 'creation', mealCategory: 'meals', build: buildCarrotEggRice },
];

function catalogDef(dishId: string) {
  const def = HOME_DISH_MAP.get(dishId);
  if (!def) throw new Error(`kitchenRecipes: HOME_DISH_CATALOG 缺少 ${dishId}`);
  return def;
}

const META_BY_ID = new Map<string, KitchenRecipeMeta>(
  RECIPE_DEFS.map((def) => {
    const dish = catalogDef(def.id);
    const meta: KitchenRecipeMeta = Object.freeze({
      id: def.id,
      key: dish.key,
      en: dish.en,
      zh: dish.zh,
      category: def.category,
      mealCategory: def.mealCategory,
      isCreation: def.category === 'creation',
      sizeUnits: dish.sizeUnits,
    });
    return [def.id, meta];
  }),
);

export const KITCHEN_DISH_IDS: readonly string[] = Object.freeze(RECIPE_DEFS.map((def) => def.id));

// ───────────────────── 共用工序与装盘 ─────────────────────

function addPlateStep(b: DishBuilder, after: string | readonly string[], dishId: string, extraLook?: KitchenLookDelta): string {
  const meta = META_BY_ID.get(dishId)!;
  const spokenEn = meta.en.replace(/&/g, 'and').replace(/\s+/g, ' ');
  return b.add({
    action: 'place',
    station: 'plate',
    tool: 'hand',
    object: spokenEn.toLowerCase(),
    target: 'servingPlate',
    after,
    speech: say('Plate', `the ${spokenEn.toLowerCase()}`, '装盘', meta.zh),
    variant: 'plate:0-2;points-1-6;destination=serve|chill|pack',
    phase: 'plate',
    look: { plate: 0, ...(extraLook ?? {}) },
  });
}

function addStoveOn(b: DishBuilder, after: string | readonly string[], station: KitchenStation, branch?: string): string {
  return b.add({
    action: 'rotate',
    station,
    tool: 'hand',
    object: 'stove',
    target: station,
    after,
    speech: say('Turn on', 'the stove', '打开', '灶火'),
    variant: 'rotate:stove-on-55',
    phase: 'heat',
    branch,
  });
}

function addStoveOff(b: DishBuilder, after: string | readonly string[], station: KitchenStation, branch?: string): string {
  return b.add({
    action: 'rotate',
    station,
    tool: 'hand',
    object: 'stove',
    target: station,
    after,
    speech: special('Turn off the stove.', '关掉灶台。', "Let's turn off the stove.", '一起关掉灶台吧。'),
    variant: 'rotate:stove-off-55',
    phase: 'heat',
    branch,
  });
}

function addLidClose(
  b: DishBuilder,
  after: string | readonly string[],
  station: KitchenStation,
  options: { readonly again?: boolean; readonly branch?: string } = {},
): string {
  return b.add({
    action: 'rotate',
    station,
    tool: 'hand',
    object: 'lid',
    target: station,
    after,
    speech: options.again
      ? special('Close the lid again.', '再盖好盖子。', "Let's close the lid again.", '一起再盖好盖子吧。')
      : special('Close the lid.', '盖好盖子。', "Let's close the lid.", '一起盖好盖子吧。'),
    variant: 'rotate:lid-close-64',
    phase: 'heat',
    ...(options.branch ? { branch: options.branch } : {}),
  });
}

function addLidOpen(
  b: DishBuilder,
  after: string | readonly string[],
  station: KitchenStation,
  options: { readonly ventSteam?: boolean; readonly branch?: string } = {},
): string {
  return b.add({
    action: 'rotate',
    station,
    tool: 'hand',
    object: 'lid',
    target: station,
    after,
    speech: options.ventSteam
      ? special('Open the lid to let the steam out.', '打开盖子散散汽。', "Let's open the lid to let the steam out.", '一起打开盖子散散汽吧。')
      : special('Open the lid.', '打开盖子。', "Let's open the lid.", '一起打开盖子吧。'),
    variant: options.ventSteam ? 'rotate:lid-open-64;vent-steam' : 'rotate:lid-open-64',
    phase: 'heat',
    ...(options.branch ? { branch: options.branch } : {}),
  });
}

/** §5 固定煮饭流程；混合饭配方复用本轮米，只调用一次（只扣一次 rice） */
function addRiceFlow(b: DishBuilder, branch?: string): { readonly cookedRice: string; readonly firstStep: string } {
  const opt = () => (branch ? { branch } : {});
  const take = b.add({
    action: 'take',
    station: 'riceCooker',
    tool: 'hand',
    object: 'rice',
    target: 'riceCooker',
    after: [],
    speech: say('Take', 'the rice', '拿', '大米'),
    variant: 'take:fetch',
    phase: 'prep',
    introduces: 'rice',
    ...opt(),
  });
  const tear = b.add({
    action: 'peel',
    station: 'riceCooker',
    tool: 'hand',
    object: 'rice bag',
    target: 'riceCooker',
    after: take,
    speech: say('Tear open', 'the rice bag', '撕开', '米袋'),
    variant: 'peel:single-84px',
    phase: 'prep',
    ...opt(),
  });
  const pourRice = b.add({
    action: 'pour',
    station: 'riceCooker',
    tool: 'hand',
    object: 'rice',
    target: 'innerPot',
    after: tear,
    speech: say('Pour', 'the rice into the inner pot', '把大米倒进', '内胆'),
    variant: 'pour:rice-into-inner-pot',
    phase: 'prep',
    materialFrom: 'bagged-rice',
    materialTo: 'rinsing-rice',
    ...opt(),
  });
  const water1 = b.add({
    action: 'pour',
    station: 'riceCooker',
    tool: 'measuringCup',
    object: 'water',
    target: 'innerPot',
    after: pourRice,
    speech: say('Pour', 'water in for the first rinse', '第一次加水', '淘米'),
    variant: 'pour:water;rinse-1;turbidity-100',
    phase: 'prep',
    look: { water: 1 },
    loop: { key: 'rinse', index: 1, count: 2 },
    ...opt(),
  });
  const swirl1 = b.add({
    action: 'stir',
    station: 'riceCooker',
    tool: 'hand',
    object: 'rice',
    target: 'innerPot',
    after: water1,
    speech: say('Swirl', 'the rice for the first rinse', '绕圈淘洗', '大米第一遍'),
    variant: 'stir:270;rinse-1;turbidity-100',
    phase: 'prep',
    loop: { key: 'rinse', index: 1, count: 2 },
    ...opt(),
  });
  const drain1 = b.add({
    action: 'pour',
    station: 'sink',
    tool: 'hand',
    object: 'water',
    target: 'sink',
    after: swirl1,
    speech: say('Pour out', 'the cloudy water', '倒掉', '浑水'),
    variant: 'pour:drain;rinse-1;turbidity-100',
    phase: 'prep',
    loop: { key: 'rinse', index: 1, count: 2 },
    ...opt(),
  });
  const water2 = b.add({
    action: 'pour',
    station: 'riceCooker',
    tool: 'measuringCup',
    object: 'water',
    target: 'innerPot',
    after: drain1,
    speech: say('Pour', 'water in for the second rinse', '第二次加水', '淘米'),
    variant: 'pour:water;rinse-2;turbidity-55',
    phase: 'prep',
    loop: { key: 'rinse', index: 2, count: 2 },
    ...opt(),
  });
  const swirl2 = b.add({
    action: 'stir',
    station: 'riceCooker',
    tool: 'hand',
    object: 'rice',
    target: 'innerPot',
    after: water2,
    speech: say('Swirl', 'the rice for the second rinse', '绕圈淘洗', '大米第二遍'),
    variant: 'stir:270;rinse-2;turbidity-55',
    phase: 'prep',
    loop: { key: 'rinse', index: 2, count: 2 },
    ...opt(),
  });
  const drain2 = b.add({
    action: 'pour',
    station: 'sink',
    tool: 'hand',
    object: 'water',
    target: 'sink',
    after: swirl2,
    speech: say('Pour out', 'the second cloudy water', '倒掉第二遍', '浑水'),
    variant: 'pour:drain;rinse-2;turbidity-55',
    phase: 'prep',
    loop: { key: 'rinse', index: 2, count: 2 },
    ...opt(),
  });
  const waterLine = b.add({
    action: 'pour',
    station: 'riceCooker',
    tool: 'measuringCup',
    object: 'water',
    target: 'innerPot',
    after: drain2,
    speech: say('Pour', 'water up to the line', '加水到', '刻线'),
    variant: 'pour:water;line-80-100;dry-80-89;soft-90-100;excess-drain;turbidity-15',
    phase: 'prep',
    look: { water: 1 },
    ...opt(),
  });
  const placePot = b.add({
    action: 'place',
    station: 'riceCooker',
    tool: 'hand',
    object: 'inner pot',
    target: 'riceCooker',
    after: waterLine,
    speech: say('Put', 'the inner pot into the rice cooker', '把内胆放进', '电饭煲'),
    variant: 'place:inner-pot',
    phase: 'prep',
    ...opt(),
  });
  const close = addLidClose(b, placePot, 'riceCooker', branch ? { branch } : {});
  const press = b.add({
    action: 'squeeze',
    station: 'riceCooker',
    tool: 'hand',
    object: 'rice button',
    target: 'riceCooker',
    after: close,
    speech: say('Press', 'the Rice button', '按下', '煮饭键'),
    variant: 'squeeze:press-600ms;select-rice',
    durationMs: 600,
    phase: 'heat',
    ...opt(),
  });
  const steam = b.add({
    action: 'heat',
    station: 'riceCooker',
    tool: 'riceCooker',
    object: 'rice',
    target: 'riceCooker',
    after: press,
    speech: say('Cook', 'the rice', '煮', '米饭'),
    variant: 'heat:steam-5000ms;keep-warm',
    durationMs: 5000,
    phase: 'heat',
    materialFrom: 'rinsed-rice',
    materialTo: 'cooked-rice',
    ...opt(),
  });
  const open = addLidOpen(b, steam, 'riceCooker', { ventSteam: true, ...(branch ? { branch } : {}) });
  return { cookedRice: open, firstStep: take };
}

// ───────────────────── 21 道菜的步骤图 ─────────────────────

/** 1. 番茄炒蛋： [洗切番茄 ＋ 敲蛋打散] → 开锅倒蛋液 → 炒凝 → 盛蛋到小盘 → 倒番茄炒出汁 → 鸡蛋回锅合炒 → 关火 */
function buildTomatoEgg(b: DishBuilder): string {
  const takeTomato = b.add({
    action: 'take', station: 'sink', tool: 'hand', object: 'tomato', target: 'sink', after: [],
    speech: say('Take', 'the tomato', '拿', '番茄'), variant: 'take:fetch', phase: 'prep', introduces: 'tomato', branch: 'tomato',
  });
  const washTomato = b.add({
    action: 'wash', station: 'sink', tool: 'hand', object: 'tomato', target: 'tomato', after: takeTomato,
    speech: say('Wash', 'the tomato', '洗', '番茄'), variant: 'wash:900ms-60px-3spots', phase: 'prep', branch: 'tomato',
  });
  const cutTomato = b.add({
    action: 'cut', station: 'board', tool: 'knife', object: 'tomato', target: 'tomato pieces', after: washTomato,
    speech: say('Cut', 'the tomato', '切', '番茄'), variant: 'cut:3cuts-4pieces-or-5cuts-6pieces', phase: 'prep', branch: 'tomato',
    look: { pieces: 4 }, materialTo: 'tomato-pieces',
  });
  const takeEgg = b.add({
    action: 'take', station: 'bowl', tool: 'hand', object: 'egg', target: 'bowl', after: [],
    speech: say('Take', 'the egg', '拿', '鸡蛋'), variant: 'take:fetch', phase: 'prep', introduces: 'egg', branch: 'egg',
  });
  const crackEgg = b.add({
    action: 'crack', station: 'bowl', tool: 'hand', object: 'egg', target: 'bowl', after: takeEgg,
    speech: say('Crack', 'the egg into the bowl', '把鸡蛋敲进', '碗里'), variant: 'crack:2rim-taps-64px', phase: 'prep', branch: 'egg',
  });
  const whiskEgg = b.add({
    action: 'stir', station: 'bowl', tool: 'whisk', object: 'egg', target: 'beaten egg', after: crackEgg,
    speech: special('Whisk the egg!', '搅一搅蛋液！', "Let's whisk the egg!", '一起搅一搅蛋液吧！'),
    variant: 'whisk:540-900', phase: 'mix', branch: 'egg', materialFrom: 'cracked-egg', materialTo: 'beaten-egg',
  });
  const stoveOn = addStoveOn(b, [cutTomato, whiskEgg], 'pan');
  const pourEgg = b.add({
    action: 'pour', station: 'pan', tool: 'hand', object: 'beaten egg', target: 'pan', after: stoveOn,
    speech: say('Pour', 'the beaten egg into the pan', '把蛋液倒进', '锅里'), variant: 'pour:35-80-1200ms', phase: 'mix',
  });
  const cookEgg = b.add({
    action: 'heat', station: 'pan', tool: 'spatula', object: 'beaten egg', target: 'pan', after: pourEgg,
    speech: say('Cook', 'the egg until set', '炒', '蛋液至凝固'), variant: 'heat:fry-3x90px;set', phase: 'heat',
    materialFrom: 'beaten-egg', materialTo: 'cooked-egg',
  });
  const scoopEgg = b.add({
    action: 'scoop', station: 'pan', tool: 'spatula', object: 'cooked egg', target: 'small plate', after: cookEgg,
    speech: say('Scoop', 'the egg onto the small plate', '把鸡蛋盛到', '小盘里'), variant: 'scoop:set-aside', phase: 'heat',
  });
  const addTomato = b.add({
    action: 'place', station: 'pan', tool: 'spatula', object: 'tomato pieces', target: 'pan', after: scoopEgg,
    speech: say('Add', 'the tomato pieces to the pan', '把番茄小块放进', '锅里'), variant: 'place:into-pan', phase: 'heat',
  });
  const cookTomato = b.add({
    action: 'heat', station: 'pan', tool: 'spatula', object: 'tomato', target: 'pan', after: addTomato,
    speech: say('Cook', 'the tomato until juicy', '炒', '番茄出汁'), variant: 'heat:fry-3x90px;juicy', phase: 'heat',
    materialFrom: 'tomato-pieces', materialTo: 'juicy-tomato',
  });
  const returnEgg = b.add({
    action: 'place', station: 'pan', tool: 'spatula', object: 'cooked egg', target: 'pan', after: cookTomato,
    speech: special('Put the egg back in.', '鸡蛋放回锅里。', "Let's put the egg back in.", '一起把鸡蛋放回锅里吧。'),
    variant: 'place:return-egg', phase: 'heat',
  });
  const combine = b.add({
    action: 'heat', station: 'pan', tool: 'spatula', object: 'tomato and egg', target: 'pan', after: returnEgg,
    speech: say('Cook', 'the tomato and egg together', '合炒', '番茄和鸡蛋'), variant: 'heat:fry-3x90px;combined', phase: 'heat',
    materialFrom: 'juicy-tomato-and-egg', materialTo: 'tomato-egg',
  });
  const stoveOff = addStoveOff(b, combine, 'pan');
  return addPlateStep(b, stoveOff, 'tomato_egg');
}

/** 2. 鲜果沙拉： 洗两果 → 切苹果 → 摘莓蒂 → 切草莓 → 入碗轻拌，保留块数 */
function buildFruitSalad(b: DishBuilder): string {
  const takeApple = b.add({
    action: 'take', station: 'sink', tool: 'hand', object: 'apple', target: 'sink', after: [],
    speech: say('Take', 'the apple', '拿', '苹果'), variant: 'take:fetch', phase: 'prep', introduces: 'apple',
  });
  const takeStrawberry = b.add({
    action: 'take', station: 'sink', tool: 'hand', object: 'strawberry', target: 'sink', after: takeApple,
    speech: say('Take', 'the strawberry', '拿', '草莓'), variant: 'take:fetch', phase: 'prep', introduces: 'strawberry',
  });
  const washApple = b.add({
    action: 'wash', station: 'sink', tool: 'hand', object: 'apple', target: 'apple', after: takeStrawberry,
    speech: say('Wash', 'the apple', '洗', '苹果'), variant: 'wash:900ms-60px-3spots', phase: 'prep',
  });
  const washStrawberry = b.add({
    action: 'wash', station: 'sink', tool: 'hand', object: 'strawberry', target: 'strawberry', after: washApple,
    speech: say('Wash', 'the strawberry', '洗', '草莓'), variant: 'wash:900ms-60px-3spots', phase: 'prep',
  });
  const cutApple = b.add({
    action: 'cut', station: 'board', tool: 'knife', object: 'apple', target: 'apple pieces', after: washStrawberry,
    speech: say('Cut', 'the apple', '切', '苹果'), variant: 'cut:slices', phase: 'prep', look: { pieces: 4 }, materialTo: 'apple-pieces',
  });
  const pluckStrawberry = b.add({
    action: 'take', station: 'bowl', tool: 'hand', object: 'strawberry', target: 'stem dish', after: cutApple,
    speech: say('Pluck', 'the strawberry stem', '摘掉', '草莓蒂'), variant: 'take:pluck-2x56px', phase: 'prep',
  });
  const cutStrawberry = b.add({
    action: 'cut', station: 'board', tool: 'knife', object: 'strawberry', target: 'strawberry pieces', after: pluckStrawberry,
    speech: say('Cut', 'the strawberry', '切', '草莓'), variant: 'cut:slices', phase: 'prep', look: { pieces: 4 }, materialTo: 'strawberry-pieces',
  });
  const placeFruit = b.add({
    action: 'place', station: 'bowl', tool: 'hand', object: 'fruit pieces', target: 'bowl', after: cutStrawberry,
    speech: say('Put', 'the fruit into the bowl', '把水果放进', '碗里'), variant: 'place:into-bowl', phase: 'mix',
  });
  const toss = b.add({
    action: 'stir', station: 'bowl', tool: 'spoon', object: 'fruit salad', target: 'bowl', after: placeFruit,
    speech: say('Toss', 'the fruit salad gently', '轻轻拌匀', '水果沙拉'), variant: 'toss:270;3-targets;keep-pieces', phase: 'mix',
    look: { mix: 0 }, materialFrom: 'fruit-pieces', materialTo: 'fruit-salad',
  });
  return addPlateStep(b, toss, 'fruit_salad', { pieces: 4, mix: 0 });
}

/** 3. 香蕉奶昔： 剥香蕉 → 掰段入杯 → 倒奶 → 盖盖搅打 → 开盖倒杯，泡沫随搅打增加 */
function buildBananaMilkshake(b: DishBuilder): string {
  const takeBanana = b.add({
    action: 'take', station: 'board', tool: 'hand', object: 'banana', target: 'board', after: [],
    speech: say('Take', 'the banana', '拿', '香蕉'), variant: 'take:fetch', phase: 'prep', introduces: 'banana',
  });
  const peelBanana = b.add({
    action: 'peel', station: 'board', tool: 'hand', object: 'banana', target: 'peeled banana', after: takeBanana,
    speech: say('Peel', 'the banana', '剥', '香蕉'), variant: 'peel:3strips-84px', phase: 'prep', materialTo: 'peeled-banana',
  });
  const breakBanana = b.add({
    action: 'take', station: 'blender', tool: 'hand', object: 'banana', target: 'blender cup', after: peelBanana,
    speech: say('Break', 'the banana into the cup', '把香蕉掰成段放进', '杯子'), variant: 'take:break-2x56px', phase: 'prep',
    look: { pieces: 4 }, materialTo: 'banana-pieces',
  });
  const takeMilk = b.add({
    action: 'take', station: 'blender', tool: 'hand', object: 'milk', target: 'blender cup', after: breakBanana,
    speech: say('Take', 'the milk', '拿', '牛奶'), variant: 'take:fetch', phase: 'prep', introduces: 'milk',
  });
  const pourMilk = b.add({
    action: 'pour', station: 'blender', tool: 'hand', object: 'milk', target: 'blender cup', after: takeMilk,
    speech: say('Pour', 'the milk into the cup', '倒入', '牛奶'), variant: 'pour:35-80-1200ms', phase: 'mix',
  });
  const closeLid = addLidClose(b, pourMilk, 'blender');
  const blend = b.add({
    action: 'blend', station: 'blender', tool: 'blender', object: 'milkshake', target: 'blender', after: closeLid,
    speech: say('Blend', 'the milkshake until smooth', '搅打', '奶昔至顺滑'), variant: 'blend:1500ms;foam', durationMs: 1500,
    phase: 'mix', look: { mix: 1 }, materialFrom: 'banana-and-milk', materialTo: 'foamy-milkshake',
  });
  const openLid = addLidOpen(b, blend, 'blender');
  const pourCup = b.add({
    action: 'pour', station: 'plate', tool: 'hand', object: 'milkshake', target: 'cup', after: openLid,
    speech: say('Pour', 'the milkshake into the cup', '把奶昔倒进', '杯子'), variant: 'pour:35-80-1200ms;foam', phase: 'plate',
    look: { mix: 1 }, materialTo: 'milkshake-in-cup',
  });
  return addPlateStep(b, pourCup, 'banana_milkshake', { mix: 1 });
}

/** 4. 胡萝卜浓汤： 洗 → 削皮 → 切块 → 入锅加水 → 炖 → 压泥搅匀，橙色渐浓 */
function buildCarrotSoup(b: DishBuilder): string {
  const takeCarrot = b.add({
    action: 'take', station: 'sink', tool: 'hand', object: 'carrot', target: 'sink', after: [],
    speech: say('Take', 'the carrot', '拿', '胡萝卜'), variant: 'take:fetch', phase: 'prep', introduces: 'carrot',
  });
  const washCarrot = b.add({
    action: 'wash', station: 'sink', tool: 'hand', object: 'carrot', target: 'carrot', after: takeCarrot,
    speech: say('Wash', 'the carrot', '洗', '胡萝卜'), variant: 'wash:900ms-60px-3spots', phase: 'prep',
  });
  const peelCarrot = b.add({
    action: 'peel', station: 'board', tool: 'peeler', object: 'carrot', target: 'peeled carrot', after: washCarrot,
    speech: say('Peel', 'the carrot', '削', '胡萝卜'), variant: 'peel:3strips-84px', phase: 'prep', materialTo: 'peeled-carrot',
  });
  const cutCarrot = b.add({
    action: 'cut', station: 'board', tool: 'knife', object: 'carrot', target: 'carrot chunks', after: peelCarrot,
    speech: say('Cut', 'the carrot into chunks', '把胡萝卜切', '成块'), variant: 'cut:chunks-4-or-6-pieces', phase: 'prep',
    look: { pieces: 4 }, materialTo: 'carrot-chunks',
  });
  const placeCarrot = b.add({
    action: 'place', station: 'pot', tool: 'hand', object: 'carrot chunks', target: 'pot', after: cutCarrot,
    speech: say('Place', 'the carrot chunks in the pot', '把胡萝卜块放进', '锅里'), variant: 'place:into-pot', phase: 'mix',
  });
  const pourWater = b.add({
    action: 'pour', station: 'pot', tool: 'measuringCup', object: 'water', target: 'pot', after: placeCarrot,
    speech: say('Pour', 'the water into the pot', '往锅里加', '水'), variant: 'pour:free-water', phase: 'mix', look: { water: 1 },
  });
  const closeLid = addLidClose(b, pourWater, 'pot');
  const stoveOn = addStoveOn(b, closeLid, 'pot');
  const simmer = b.add({
    action: 'heat', station: 'pot', tool: 'ladle', object: 'soup', target: 'pot', after: stoveOn,
    speech: say('Simmer', 'the soup', '炖', '汤'), variant: 'heat:simmer-4000ms', durationMs: 4000, phase: 'heat',
    materialFrom: 'carrot-and-water', materialTo: 'carrot-soup',
  });
  const stoveOff = addStoveOff(b, simmer, 'pot');
  const openLid = addLidOpen(b, stoveOff, 'pot');
  const mash = b.add({
    action: 'squeeze', station: 'pot', tool: 'spoon', object: 'carrot', target: 'pot', after: openLid,
    speech: say('Mash', 'the carrot', '把胡萝卜压成', '泥'), variant: 'squeeze:mash-600ms-or-44px', phase: 'mix',
    materialFrom: 'soft-carrot', materialTo: 'mashed-carrot',
  });
  const stirSoup = b.add({
    action: 'stir', station: 'pot', tool: 'spoon', object: 'soup', target: 'pot', after: mash,
    speech: say('Stir', 'the soup until smooth', '搅匀', '浓汤'), variant: 'stir:540-900;orange', phase: 'mix',
    look: { mix: 1 }, materialFrom: 'mashed-carrot', materialTo: 'orange-carrot-soup',
  });
  return addPlateStep(b, stirSoup, 'carrot_soup', { mix: 1 });
}

/** 5. 宠物鲜鱼餐： 撕袋 → 量勺取一份 → 倒进宠物碗 → 摆成鱼形 */
function buildPetFishFeast(b: DishBuilder): string {
  const takeFish = b.add({
    action: 'take', station: 'bowl', tool: 'hand', object: 'dried fish', target: 'bowl', after: [],
    speech: say('Take', 'the dried fish', '拿', '小鱼干'), variant: 'take:fetch', phase: 'prep', introduces: 'dried_fish',
  });
  const tearBag = b.add({
    action: 'peel', station: 'bowl', tool: 'hand', object: 'dried fish bag', target: 'bowl', after: takeFish,
    speech: say('Tear open', 'the dried fish bag', '撕开', '小鱼干袋子'), variant: 'peel:single-84px', phase: 'prep',
  });
  const scoopPortion = b.add({
    action: 'scoop', station: 'bowl', tool: 'spoon', object: 'dried fish', target: 'measuring spoon', after: tearBag,
    speech: say('Scoop', 'one portion of the dried fish', '量一勺', '小鱼干'), variant: 'scoop:one-portion', phase: 'prep',
  });
  const pourBowl = b.add({
    action: 'place', station: 'bowl', tool: 'spoon', object: 'dried fish portion', target: 'pet bowl', after: scoopPortion,
    speech: say('Put', 'the dried fish into the pet bowl', '把小鱼干倒进', '宠物碗'), variant: 'place:into-pet-bowl', phase: 'plate',
  });
  const shapeFish = b.add({
    action: 'place', station: 'plate', tool: 'spoon', object: 'dried fish', target: 'pet bowl', after: pourBowl,
    speech: say('Arrange', 'the dried fish like a fish', '把小鱼干摆成', '鱼形'), variant: 'place:fish-shape', phase: 'plate',
    look: { points: [{ x: 40, y: 45 }, { x: 55, y: 38 }, { x: 60, y: 55 }, { x: 45, y: 60 }] },
    materialTo: 'pet-fish-feast',
  });
  return addPlateStep(b, shapeFish, 'pet_fish_feast');
}

/** 6. 香肠松饼： [切香肠 ＋ 撕面粉袋倒粉、敲蛋搅糊] → 倒糊摊圆 → 摆香肠片 → 煎面 → 翻面煎熟，保留煎色 */
function buildSausagePancake(b: DishBuilder): string {
  const takeSausage = b.add({
    action: 'take', station: 'board', tool: 'hand', object: 'sausage', target: 'board', after: [],
    speech: say('Take', 'the sausage', '拿', '香肠'), variant: 'take:fetch', phase: 'prep', introduces: 'sausage', branch: 'sausage',
  });
  const cutSausage = b.add({
    action: 'cut', station: 'board', tool: 'knife', object: 'sausage', target: 'sausage slices', after: takeSausage,
    speech: say('Cut', 'the sausage', '切', '香肠'), variant: 'cut:slices', phase: 'prep', branch: 'sausage', look: { pieces: 4 },
    materialTo: 'sausage-slices',
  });
  const takeFlour = b.add({
    action: 'take', station: 'bowl', tool: 'hand', object: 'flour', target: 'bowl', after: [],
    speech: say('Take', 'the flour', '拿', '面粉'), variant: 'take:fetch', phase: 'prep', introduces: 'flour', branch: 'batter',
  });
  const tearFlour = b.add({
    action: 'peel', station: 'bowl', tool: 'hand', object: 'flour bag', target: 'bowl', after: takeFlour,
    speech: say('Tear open', 'the flour bag', '撕开', '面粉袋'), variant: 'peel:single-84px', phase: 'prep', branch: 'batter',
  });
  const pourFlour = b.add({
    action: 'pour', station: 'bowl', tool: 'flourBag', object: 'flour', target: 'bowl', after: tearFlour,
    speech: say('Pour', 'the flour into the bowl', '把面粉倒进', '碗里'), variant: 'pour:flour-from-bag', phase: 'mix', branch: 'batter',
  });
  const takeEgg = b.add({
    action: 'take', station: 'bowl', tool: 'hand', object: 'egg', target: 'bowl', after: pourFlour,
    speech: say('Take', 'the egg', '拿', '鸡蛋'), variant: 'take:fetch', phase: 'prep', introduces: 'egg', branch: 'batter',
  });
  const crackEgg = b.add({
    action: 'crack', station: 'bowl', tool: 'hand', object: 'egg', target: 'bowl', after: takeEgg,
    speech: say('Crack', 'the egg into the bowl', '把鸡蛋敲进', '碗里'), variant: 'crack:2rim-taps-64px', phase: 'prep', branch: 'batter',
  });
  const whiskBatter = b.add({
    action: 'stir', station: 'bowl', tool: 'whisk', object: 'batter', target: 'bowl', after: crackEgg,
    speech: say('Whisk', 'the batter', '搅匀', '面糊'), variant: 'whisk:540-900', phase: 'mix', branch: 'batter',
    materialFrom: 'flour-and-egg', materialTo: 'batter',
  });
  const stoveOn = addStoveOn(b, [cutSausage, whiskBatter], 'pan');
  const pourBatter = b.add({
    action: 'pour', station: 'pan', tool: 'hand', object: 'batter', target: 'pan', after: stoveOn,
    speech: say('Pour', 'the batter into the pan', '把面糊倒进', '锅里'), variant: 'pour:35-80-1200ms', phase: 'mix',
  });
  const spreadRound = b.add({
    action: 'spread', station: 'pan', tool: 'offsetSpatula', object: 'batter', target: 'pan', after: pourBatter,
    speech: say('Spread', 'the batter into a round pancake', '把面糊摊成', '圆饼'), variant: 'spread:6of9;round', phase: 'mix',
    materialFrom: 'batter', materialTo: 'raw-pancake',
  });
  const placeSausage = b.add({
    action: 'place', station: 'pan', tool: 'tongs', object: 'sausage slices', target: 'pancake', after: spreadRound,
    speech: say('Place', 'the sausage slices on the pancake', '把香肠片摆到', '松饼上'), variant: 'place:arrange', phase: 'heat',
  });
  const searSide1 = b.add({
    action: 'heat', station: 'pan', tool: 'spatula', object: 'pancake', target: 'pan', after: placeSausage,
    speech: say('Fry', 'the first side of the pancake', '煎', '松饼第一面'), variant: 'heat:sear-2000ms-light', durationMs: 2000,
    phase: 'heat', look: { browning: 0 },
  });
  const flip = b.add({
    action: 'flip', station: 'pan', tool: 'spatula', object: 'pancake', target: 'pan', after: searSide1,
    speech: say('Flip', 'the pancake', '翻', '松饼'), variant: 'flip:80px', phase: 'heat',
  });
  const searSide2 = b.add({
    action: 'heat', station: 'pan', tool: 'spatula', object: 'pancake', target: 'pan', after: flip,
    speech: say('Fry', 'the second side until golden', '煎', '松饼第二面至金黄'), variant: 'heat:sear-3000ms-deep', durationMs: 3000,
    phase: 'heat', look: { browning: 1 }, materialFrom: 'raw-pancake', materialTo: 'golden-pancake',
  });
  const stoveOff = addStoveOff(b, searSide2, 'pan');
  return addPlateStep(b, stoveOff, 'sausage_pancake', { pieces: 4, browning: 1 });
}

/** 7. 芝士烤鸡： 鸡肉放烤盘 → 分芝士 → 铺开压匀 → 合门烘烤 → 戴隔热手套取出，芝士融化 */
function buildCrispyChicken(b: DishBuilder): string {
  const takeChicken = b.add({
    action: 'take', station: 'oven', tool: 'hand', object: 'chicken', target: 'baking tray', after: [],
    speech: say('Take', 'the chicken', '拿', '鸡肉'), variant: 'take:fetch', phase: 'prep', introduces: 'chicken',
  });
  const placeChicken = b.add({
    action: 'place', station: 'oven', tool: 'hand', object: 'chicken', target: 'baking tray', after: takeChicken,
    speech: say('Place', 'the chicken on the baking tray', '把鸡肉放上', '烤盘'), variant: 'place:on-tray', phase: 'prep',
  });
  const takeCheese = b.add({
    action: 'take', station: 'board', tool: 'hand', object: 'cheese', target: 'board', after: placeChicken,
    speech: say('Take', 'the cheese', '拿', '奶酪'), variant: 'take:fetch', phase: 'prep', introduces: 'cheese',
  });
  const separateCheese = b.add({
    action: 'take', station: 'board', tool: 'hand', object: 'cheese', target: 'cheese slices', after: takeCheese,
    speech: say('Separate', 'the cheese slices', '分开', '芝士片'), variant: 'take:separate-2x56px', phase: 'prep',
    materialFrom: 'cheese-pack', materialTo: 'cheese-slices',
  });
  const spreadCheese = b.add({
    action: 'spread', station: 'oven', tool: 'offsetSpatula', object: 'cheese', target: 'baking tray', after: separateCheese,
    speech: say('Spread', 'the cheese over the chicken', '把芝士铺在', '鸡肉上'), variant: 'spread:6of9', phase: 'mix',
  });
  const pressCheese = b.add({
    action: 'squeeze', station: 'oven', tool: 'hand', object: 'cheese', target: 'baking tray', after: spreadCheese,
    speech: say('Press', 'the cheese flat', '把芝士压', '匀'), variant: 'squeeze:press-600ms-or-44px', durationMs: 600, phase: 'mix',
  });
  const closeDoor = b.add({
    action: 'rotate', station: 'oven', tool: 'hand', object: 'oven door', target: 'oven', after: pressCheese,
    speech: say('Close', 'the oven door', '关上', '烤箱门'), variant: 'rotate:oven-door-close-64', phase: 'heat',
  });
  const bake = b.add({
    action: 'heat', station: 'oven', tool: 'oven', object: 'chicken', target: 'baking tray', after: closeDoor,
    speech: say('Bake', 'the chicken until the cheese melts', '烤', '鸡肉至芝士融化'), variant: 'heat:bake-6000ms;cheese-melts',
    durationMs: 6000, phase: 'heat', look: { browning: 1 }, materialFrom: 'raw-cheesy-chicken', materialTo: 'baked-cheesy-chicken',
  });
  const ovenOff = b.add({
    action: 'rotate', station: 'oven', tool: 'hand', object: 'oven', target: 'oven', after: bake,
    speech: say('Turn off', 'the oven', '关掉', '烤箱'), variant: 'rotate:oven-off-55', phase: 'heat',
  });
  const openDoor = b.add({
    action: 'rotate', station: 'oven', tool: 'hand', object: 'oven door', target: 'oven', after: ovenOff,
    speech: say('Open', 'the oven door', '打开', '烤箱门'), variant: 'rotate:oven-door-open-64', phase: 'heat',
  });
  const takeOut = b.add({
    action: 'take', station: 'oven', tool: 'mitts', object: 'baking tray', target: 'counter', after: openDoor,
    speech: say('Take out', 'the tray with the oven mitts', '戴上隔热手套取出', '烤盘'), variant: 'take:mitts-overlay', phase: 'heat',
  });
  return addPlateStep(b, takeOut, 'crispy_chicken', { browning: 1 });
}

/** 8. 海鲜面： [切鱼、备虾 ＋ 撕袋倒粉、加水揉面、擀面切条] → 锅加水 → 下海鲜煮汤 → 下面煮 → 捞面浇汤 */
function buildSeafoodNoodles(b: DishBuilder): string {
  const takeFish = b.add({
    action: 'take', station: 'board', tool: 'hand', object: 'fish', target: 'board', after: [],
    speech: say('Take', 'the fish', '拿', '鲜鱼'), variant: 'take:fetch', phase: 'prep', introduces: 'fish', branch: 'seafood',
  });
  const cutFish = b.add({
    action: 'cut', station: 'board', tool: 'knife', object: 'fish', target: 'fish pieces', after: takeFish,
    speech: say('Cut', 'the fish into fillets', '把鲜鱼切', '成鱼片'), variant: 'cut:fillet', phase: 'prep', branch: 'seafood',
    look: { pieces: 4 }, materialTo: 'fish-pieces',
  });
  const takeShrimp = b.add({
    action: 'take', station: 'board', tool: 'hand', object: 'shrimp', target: 'prep dish', after: cutFish,
    speech: say('Put', 'the shrimp in the prep dish', '把大虾放进', '备料碟'), variant: 'take:prep-dish', phase: 'prep',
    introduces: 'shrimp', branch: 'seafood',
  });
  const takeFlour = b.add({
    action: 'take', station: 'board', tool: 'hand', object: 'flour', target: 'dough mat', after: [],
    speech: say('Take', 'the flour', '拿', '面粉'), variant: 'take:fetch', phase: 'prep', introduces: 'flour', branch: 'dough',
  });
  const tearFlour = b.add({
    action: 'peel', station: 'board', tool: 'hand', object: 'flour bag', target: 'dough mat', after: takeFlour,
    speech: say('Tear open', 'the flour bag', '撕开', '面粉袋'), variant: 'peel:single-84px', phase: 'prep', branch: 'dough',
  });
  const pourFlour = b.add({
    action: 'pour', station: 'board', tool: 'flourBag', object: 'flour', target: 'dough mat', after: tearFlour,
    speech: say('Pour', 'the flour onto the mat', '把面粉倒在', '垫子上'), variant: 'pour:flour-from-bag', phase: 'prep', branch: 'dough',
  });
  const pourWater = b.add({
    action: 'pour', station: 'board', tool: 'measuringCup', object: 'water', target: 'dough mat', after: pourFlour,
    speech: say('Pour', 'the water onto the flour', '往面粉里加', '水'), variant: 'pour:free-water', phase: 'mix', branch: 'dough',
    look: { water: 1 },
  });
  const knead1 = b.add({
    action: 'knead', station: 'board', tool: 'rollingPin', object: 'dough', target: 'board', after: pourWater,
    speech: say('Knead', 'the dough', '揉', '面团'), variant: 'knead:70-50;3rounds', phase: 'mix', branch: 'dough',
    loop: { key: 'knead', index: 1, count: 3 }, materialFrom: 'flour-and-water', materialTo: 'dough',
  });
  const knead2 = b.add({
    action: 'knead', station: 'board', tool: 'rollingPin', object: 'dough', target: 'board', after: knead1,
    speech: say('Knead', 'the dough again', '再揉', '面团'), variant: 'knead:70-50;3rounds', phase: 'mix', branch: 'dough',
    loop: { key: 'knead', index: 2, count: 3 },
  });
  const knead3 = b.add({
    action: 'knead', station: 'board', tool: 'rollingPin', object: 'dough', target: 'board', after: knead2,
    speech: say('Knead', 'the dough until smooth', '把面团揉到', '光滑'), variant: 'knead:70-50;3rounds', phase: 'mix', branch: 'dough',
    loop: { key: 'knead', index: 3, count: 3 }, materialTo: 'smooth-dough',
  });
  const rollDough = b.add({
    action: 'knead', station: 'board', tool: 'rollingPin', object: 'dough', target: 'rolled dough', after: knead3,
    speech: say('Roll', 'the dough flat', '把面团擀', '平'), variant: 'knead:roll-flat', phase: 'mix', branch: 'dough',
    materialFrom: 'smooth-dough', materialTo: 'rolled-dough',
  });
  const cutNoodles = b.add({
    action: 'cut', station: 'board', tool: 'knife', object: 'dough', target: 'noodle strips', after: rollDough,
    speech: say('Cut', 'the dough into noodles', '把面团切', '成面条'), variant: 'cut:strips', phase: 'prep', branch: 'dough',
    look: { pieces: 4 }, materialTo: 'fresh-noodles',
  });
  const stoveOn = addStoveOn(b, [takeShrimp, cutNoodles], 'pot');
  const pourBrothWater = b.add({
    action: 'pour', station: 'pot', tool: 'measuringCup', object: 'water', target: 'pot', after: stoveOn,
    speech: say('Pour', 'the water into the pot', '往锅里加', '水'), variant: 'pour:free-water', phase: 'mix', look: { water: 1 },
  });
  const addSeafood = b.add({
    action: 'place', station: 'pot', tool: 'hand', object: 'fish pieces and shrimp', target: 'pot', after: pourBrothWater,
    speech: say('Add', 'the fish and shrimp to the pot', '把鱼肉和大虾放进', '锅里'), variant: 'place:into-pot', phase: 'heat',
  });
  const closeLid = addLidClose(b, addSeafood, 'pot');
  const simmerSoup = b.add({
    action: 'heat', station: 'pot', tool: 'ladle', object: 'soup', target: 'pot', after: closeLid,
    speech: say('Simmer', 'the seafood soup', '煮', '海鲜汤'), variant: 'heat:simmer-4000ms;seafood-soup', durationMs: 4000,
    phase: 'heat', materialFrom: 'seafood-and-water', materialTo: 'seafood-soup',
  });
  const openLid = addLidOpen(b, simmerSoup, 'pot');
  const placeNoodles = b.add({
    action: 'place', station: 'pot', tool: 'hand', object: 'fresh noodles', target: 'pot', after: openLid,
    speech: say('Add', 'the fresh noodles to the pot', '把新鲜面条放进', '锅里'), variant: 'place:into-pot', phase: 'heat',
    materialFrom: 'fresh-noodles', materialTo: 'noodles-in-broth',
  });
  const closeLid2 = addLidClose(b, placeNoodles, 'pot', { again: true });
  const boilNoodles = b.add({
    action: 'heat', station: 'pot', tool: 'ladle', object: 'noodles', target: 'pot', after: closeLid2,
    speech: say('Boil', 'the noodles', '煮', '面条'), variant: 'heat:boil-4000ms', durationMs: 4000, phase: 'heat',
    materialFrom: 'fresh-noodles', materialTo: 'cooked-noodles',
  });
  const stoveOff = addStoveOff(b, boilNoodles, 'pot');
  const openLid2 = addLidOpen(b, stoveOff, 'pot');
  const scoopNoodles = b.add({
    action: 'scoop', station: 'pot', tool: 'slottedSpoon', object: 'noodles', target: 'bowl', after: openLid2,
    speech: say('Lift', 'the noodles into the bowl', '把面条捞进', '碗里'), variant: 'scoop:slotted-spoon', phase: 'plate',
  });
  const pourSoup = b.add({
    action: 'pour', station: 'pot', tool: 'ladle', object: 'soup', target: 'bowl', after: scoopNoodles,
    speech: say('Pour', 'the soup over the noodles', '把汤浇在', '面条上'), variant: 'pour:35-80-1200ms;soup-over-noodles', phase: 'plate',
    look: { mix: 1 }, materialTo: 'seafood-noodles',
  });
  return addPlateStep(b, pourSoup, 'seafood_noodles', { mix: 1 });
}

/** 9. 梨葡萄沙拉： 洗两果 → 削梨切片 → 摘葡萄 → 入碗轻拌 */
function buildPearGrapeSalad(b: DishBuilder): string {
  const takePear = b.add({
    action: 'take', station: 'sink', tool: 'hand', object: 'pear', target: 'sink', after: [],
    speech: say('Take', 'the pear', '拿', '梨'), variant: 'take:fetch', phase: 'prep', introduces: 'pear',
  });
  const takeGrape = b.add({
    action: 'take', station: 'sink', tool: 'hand', object: 'grapes', target: 'sink', after: takePear,
    speech: say('Take', 'the grapes', '拿', '葡萄'), variant: 'take:fetch', phase: 'prep', introduces: 'grape',
  });
  const washPear = b.add({
    action: 'wash', station: 'sink', tool: 'hand', object: 'pear', target: 'pear', after: takeGrape,
    speech: say('Wash', 'the pear', '洗', '梨'), variant: 'wash:900ms-60px-3spots', phase: 'prep',
  });
  const washGrape = b.add({
    action: 'wash', station: 'sink', tool: 'hand', object: 'grapes', target: 'grapes', after: washPear,
    speech: say('Wash', 'the grapes', '洗', '葡萄'), variant: 'wash:900ms-60px-3spots', phase: 'prep',
  });
  const peelPear = b.add({
    action: 'peel', station: 'board', tool: 'peeler', object: 'pear', target: 'peeled pear', after: washGrape,
    speech: say('Peel', 'the pear', '削', '梨皮'), variant: 'peel:3strips-84px', phase: 'prep', materialTo: 'peeled-pear',
  });
  const cutPear = b.add({
    action: 'cut', station: 'board', tool: 'knife', object: 'pear', target: 'pear slices', after: peelPear,
    speech: say('Cut', 'the pear into slices', '把梨切', '成片'), variant: 'cut:slices', phase: 'prep', look: { pieces: 4 },
    materialTo: 'pear-slices',
  });
  const pluckGrape = b.add({
    action: 'take', station: 'bowl', tool: 'hand', object: 'grapes', target: 'bowl', after: cutPear,
    speech: say('Pluck', 'the grapes', '摘下', '葡萄'), variant: 'take:pluck-2x56px', phase: 'prep',
  });
  const placeFruit = b.add({
    action: 'place', station: 'bowl', tool: 'hand', object: 'pear slices and grapes', target: 'bowl', after: pluckGrape,
    speech: say('Put', 'the fruit into the bowl', '把水果放进', '碗里'), variant: 'place:into-bowl', phase: 'mix',
  });
  const toss = b.add({
    action: 'stir', station: 'bowl', tool: 'spoon', object: 'fruit salad', target: 'bowl', after: placeFruit,
    speech: say('Toss', 'the fruit salad gently', '轻轻拌匀', '水果沙拉'), variant: 'toss:270;3-targets;keep-pieces', phase: 'mix',
    look: { mix: 0 }, materialFrom: 'pear-and-grapes', materialTo: 'pear-grape-salad',
  });
  return addPlateStep(b, toss, 'pear_grape_salad', { pieces: 4, mix: 0 });
}

/** 10. 黄瓜沙拉： 洗 → 切片 → 逐片叠放 → 翻拌 */
function buildCucumberSalad(b: DishBuilder): string {
  const takeCucumber = b.add({
    action: 'take', station: 'sink', tool: 'hand', object: 'cucumber', target: 'sink', after: [],
    speech: say('Take', 'the cucumber', '拿', '黄瓜'), variant: 'take:fetch', phase: 'prep', introduces: 'cucumber',
  });
  const washCucumber = b.add({
    action: 'wash', station: 'sink', tool: 'hand', object: 'cucumber', target: 'cucumber', after: takeCucumber,
    speech: say('Wash', 'the cucumber', '洗', '黄瓜'), variant: 'wash:900ms-60px-3spots', phase: 'prep',
  });
  const cutCucumber = b.add({
    action: 'cut', station: 'board', tool: 'knife', object: 'cucumber', target: 'cucumber slices', after: washCucumber,
    speech: say('Cut', 'the cucumber into slices', '把黄瓜切', '成片'), variant: 'cut:slices', phase: 'prep', look: { pieces: 4 },
    materialTo: 'cucumber-slices',
  });
  const stackSlices = b.add({
    action: 'place', station: 'bowl', tool: 'hand', object: 'cucumber slices', target: 'bowl', after: cutCucumber,
    speech: say('Stack', 'the cucumber slices one by one', '把黄瓜片逐片', '叠放'), variant: 'place:stack-one-by-one', phase: 'mix',
  });
  const tossSalad = b.add({
    action: 'stir', station: 'bowl', tool: 'spoon', object: 'cucumber salad', target: 'bowl', after: stackSlices,
    speech: say('Toss', 'the cucumber salad', '翻拌', '黄瓜沙拉'), variant: 'stir:270;3-targets', phase: 'mix',
    look: { mix: 0 }, materialFrom: 'cucumber-slices', materialTo: 'cucumber-salad',
  });
  return addPlateStep(b, tossSalad, 'cucumber_salad', { pieces: 4, mix: 0 });
}

/** 11. 土豆西兰花汤： [洗削切土豆 ＋ 洗掰西兰花] → 倒水先炖土豆 → 后放西兰花 → 再炖 → 盛汤 */
function buildPotatoBroccoliSoup(b: DishBuilder): string {
  const takePotato = b.add({
    action: 'take', station: 'sink', tool: 'hand', object: 'potato', target: 'sink', after: [],
    speech: say('Take', 'the potato', '拿', '土豆'), variant: 'take:fetch', phase: 'prep', introduces: 'potato', branch: 'potato',
  });
  const washPotato = b.add({
    action: 'wash', station: 'sink', tool: 'hand', object: 'potato', target: 'potato', after: takePotato,
    speech: say('Wash', 'the potato', '洗', '土豆'), variant: 'wash:900ms-60px-3spots', phase: 'prep', branch: 'potato',
  });
  const peelPotato = b.add({
    action: 'peel', station: 'board', tool: 'peeler', object: 'potato', target: 'peeled potato', after: washPotato,
    speech: say('Peel', 'the potato', '削', '土豆皮'), variant: 'peel:3strips-84px', phase: 'prep', branch: 'potato',
    materialTo: 'peeled-potato',
  });
  const cutPotato = b.add({
    action: 'cut', station: 'board', tool: 'knife', object: 'potato', target: 'potato chunks', after: peelPotato,
    speech: say('Cut', 'the potato into chunks', '把土豆切', '成块'), variant: 'cut:chunks-4-or-6-pieces', phase: 'prep',
    branch: 'potato', look: { pieces: 4 }, materialTo: 'potato-chunks',
  });
  const takeBroccoli = b.add({
    action: 'take', station: 'sink', tool: 'hand', object: 'broccoli', target: 'sink', after: [],
    speech: say('Take', 'the broccoli', '拿', '西兰花'), variant: 'take:fetch', phase: 'prep', introduces: 'broccoli', branch: 'broccoli',
  });
  const washBroccoli = b.add({
    action: 'wash', station: 'sink', tool: 'hand', object: 'broccoli', target: 'broccoli', after: takeBroccoli,
    speech: say('Wash', 'the broccoli', '洗', '西兰花'), variant: 'wash:900ms-60px-3spots', phase: 'prep', branch: 'broccoli',
  });
  const breakBroccoli = b.add({
    action: 'take', station: 'board', tool: 'hand', object: 'broccoli', target: 'broccoli florets', after: washBroccoli,
    speech: say('Break', 'the broccoli into florets', '把西兰花掰', '成小朵'), variant: 'take:break-2x56px', phase: 'prep',
    branch: 'broccoli', materialTo: 'broccoli-florets',
  });
  const placePotato = b.add({
    action: 'place', station: 'pot', tool: 'hand', object: 'potato chunks', target: 'pot', after: cutPotato,
    speech: say('Place', 'the potato chunks in the pot', '把土豆块放进', '锅里'), variant: 'place:into-pot', phase: 'mix',
  });
  const pourWater = b.add({
    action: 'pour', station: 'pot', tool: 'measuringCup', object: 'water', target: 'pot', after: [placePotato, breakBroccoli],
    speech: say('Pour', 'the water into the pot', '往锅里加', '水'), variant: 'pour:free-water', phase: 'mix', look: { water: 1 },
  });
  const closeLid = addLidClose(b, pourWater, 'pot');
  const stoveOn = addStoveOn(b, closeLid, 'pot');
  const simmerPotato = b.add({
    action: 'heat', station: 'pot', tool: 'ladle', object: 'potato', target: 'pot', after: stoveOn,
    speech: say('Simmer', 'the potato first', '先炖', '土豆'), variant: 'heat:simmer-4000ms', durationMs: 4000, phase: 'heat',
  });
  const openLid = addLidOpen(b, simmerPotato, 'pot');
  const addBroccoli = b.add({
    action: 'place', station: 'pot', tool: 'hand', object: 'broccoli florets', target: 'pot', after: openLid,
    speech: say('Add', 'the broccoli to the pot', '后放', '西兰花'), variant: 'place:into-pot', phase: 'heat',
  });
  const closeLid2 = addLidClose(b, addBroccoli, 'pot', { again: true });
  const simmerAgain = b.add({
    action: 'heat', station: 'pot', tool: 'ladle', object: 'soup', target: 'pot', after: closeLid2,
    speech: say('Simmer', 'the soup again', '再炖', '汤'), variant: 'heat:simmer-4000ms;potato-broccoli', durationMs: 4000, phase: 'heat',
    materialFrom: 'potato-and-broccoli', materialTo: 'potato-broccoli-soup',
  });
  const stoveOff = addStoveOff(b, simmerAgain, 'pot');
  const openLid2 = addLidOpen(b, stoveOff, 'pot');
  const scoopSoup = b.add({
    action: 'scoop', station: 'pot', tool: 'ladle', object: 'soup', target: 'bowl', after: openLid2,
    speech: say('Scoop', 'the soup into the bowl', '把汤盛进', '碗里'), variant: 'scoop:soup', phase: 'plate', look: { mix: 1 },
  });
  return addPlateStep(b, scoopSoup, 'potato_broccoli_soup', { mix: 1 });
}

/** 12. 猪肉饭： [煮饭流程 ＋ 切猪肉、下锅翻炒] → 盛饭 → 铺肉 */
function buildPorkRice(b: DishBuilder): string {
  const rice = addRiceFlow(b, 'rice');
  const takePork = b.add({
    action: 'take', station: 'board', tool: 'hand', object: 'pork', target: 'board', after: [],
    speech: say('Take', 'the pork', '拿', '猪肉'), variant: 'take:fetch', phase: 'prep', introduces: 'pork', branch: 'pork',
  });
  const cutPork = b.add({
    action: 'cut', station: 'board', tool: 'knife', object: 'pork', target: 'pork pieces', after: takePork,
    speech: say('Cut', 'the pork into slices', '把猪肉切', '成片'), variant: 'cut:slices', phase: 'prep', branch: 'pork',
    look: { pieces: 4 }, materialTo: 'pork-pieces',
  });
  const placePork = b.add({
    action: 'place', station: 'pan', tool: 'hand', object: 'pork pieces', target: 'pan', after: cutPork,
    speech: say('Put', 'the pork into the pan', '把猪肉放进', '锅里'), variant: 'place:into-pan', phase: 'heat', branch: 'pork',
  });
  const stoveOn = addStoveOn(b, placePork, 'pan', 'pork');
  const stirFryPork = b.add({
    action: 'heat', station: 'pan', tool: 'spatula', object: 'pork', target: 'pan', after: stoveOn,
    speech: say('Stir-fry', 'the pork', '翻炒', '猪肉'), variant: 'heat:fry-3x90px', phase: 'heat', branch: 'pork',
    materialFrom: 'raw-pork', materialTo: 'cooked-pork',
  });
  const stoveOff = addStoveOff(b, stirFryPork, 'pan', 'pork');
  const scoopRice = b.add({
    action: 'scoop', station: 'riceCooker', tool: 'ricePaddle', object: 'rice', target: 'bowl', after: [rice.cookedRice, stoveOff],
    speech: say('Scoop', 'the rice into the bowl', '把米饭盛进', '碗里'), variant: 'scoop:serve', phase: 'plate',
  });
  const placePorkOver = b.add({
    action: 'place', station: 'bowl', tool: 'tongs', object: 'cooked pork', target: 'bowl', after: scoopRice,
    speech: say('Place', 'the cooked pork over the rice', '把猪肉铺在', '米饭上'), variant: 'place:over-rice', phase: 'plate',
    materialTo: 'pork-rice',
  });
  return addPlateStep(b, placePorkOver, 'pork_rice');
}

/** 13. 牛肉面： 切牛肉 → 加水煮汤 → 拆包下面 → 煮面 → 捞面 → 浇汤 */
function buildBeefNoodles(b: DishBuilder): string {
  const takeBeef = b.add({
    action: 'take', station: 'board', tool: 'hand', object: 'beef', target: 'board', after: [],
    speech: say('Take', 'the beef', '拿', '牛肉'), variant: 'take:fetch', phase: 'prep', introduces: 'beef',
  });
  const cutBeef = b.add({
    action: 'cut', station: 'board', tool: 'knife', object: 'beef', target: 'beef slices', after: takeBeef,
    speech: say('Cut', 'the beef into slices', '把牛肉切', '成片'), variant: 'cut:slices', phase: 'prep', look: { pieces: 4 },
    materialTo: 'beef-slices',
  });
  const placeBeef = b.add({
    action: 'place', station: 'pot', tool: 'hand', object: 'beef slices', target: 'pot', after: cutBeef,
    speech: say('Put', 'the beef into the pot', '把牛肉放进', '锅里'), variant: 'place:into-pot', phase: 'mix',
  });
  const pourWater = b.add({
    action: 'pour', station: 'pot', tool: 'measuringCup', object: 'water', target: 'pot', after: placeBeef,
    speech: say('Pour', 'the water into the pot', '往锅里加', '水'), variant: 'pour:free-water', phase: 'mix', look: { water: 1 },
  });
  const closeLid = addLidClose(b, pourWater, 'pot');
  const stoveOn = addStoveOn(b, closeLid, 'pot');
  const simmer = b.add({
    action: 'heat', station: 'pot', tool: 'ladle', object: 'soup', target: 'pot', after: stoveOn,
    speech: say('Simmer', 'the beef soup', '炖', '牛肉汤'), variant: 'heat:simmer-4000ms;beef-soup', durationMs: 4000,
    phase: 'heat', materialFrom: 'beef-and-water', materialTo: 'beef-soup',
  });
  const openLid = addLidOpen(b, simmer, 'pot');
  const takeNoodles = b.add({
    action: 'take', station: 'board', tool: 'hand', object: 'noodles', target: 'noodle bowl', after: openLid,
    speech: say('Take', 'the noodles', '拿', '面条'), variant: 'take:fetch', phase: 'prep', introduces: 'noodles',
  });
  const tearNoodles = b.add({
    action: 'peel', station: 'board', tool: 'hand', object: 'noodle bag', target: 'noodle bowl', after: takeNoodles,
    speech: say('Tear open', 'the noodle bag', '撕开', '面条袋'), variant: 'peel:single-84px', phase: 'prep',
  });
  const addNoodles = b.add({
    action: 'place', station: 'pot', tool: 'hand', object: 'noodles', target: 'pot', after: tearNoodles,
    speech: say('Add', 'the noodles to the pot', '把面条放进', '锅里'), variant: 'place:into-pot', phase: 'heat',
  });
  const closeLid2 = addLidClose(b, addNoodles, 'pot', { again: true });
  const boilNoodles = b.add({
    action: 'heat', station: 'pot', tool: 'slottedSpoon', object: 'noodles', target: 'pot', after: closeLid2,
    speech: say('Boil', 'the noodles', '煮', '面条'), variant: 'heat:boil-4000ms', durationMs: 4000, phase: 'heat',
    materialFrom: 'raw-noodles', materialTo: 'cooked-noodles',
  });
  const stoveOff = addStoveOff(b, boilNoodles, 'pot');
  const openLid2 = addLidOpen(b, stoveOff, 'pot');
  const scoopNoodles = b.add({
    action: 'scoop', station: 'pot', tool: 'slottedSpoon', object: 'noodles', target: 'bowl', after: openLid2,
    speech: say('Lift', 'the noodles into the bowl', '把面条捞进', '碗里'), variant: 'scoop:slotted-spoon', phase: 'plate',
  });
  const pourSoup = b.add({
    action: 'pour', station: 'pot', tool: 'ladle', object: 'soup', target: 'bowl', after: scoopNoodles,
    speech: say('Pour', 'the soup over the noodles', '把汤浇在', '面条上'), variant: 'pour:35-80-1200ms;soup-over-noodles', phase: 'plate',
    look: { mix: 1 }, materialTo: 'beef-noodles',
  });
  return addPlateStep(b, pourSoup, 'beef_noodles', { mix: 1 });
}

/** 14. 三文鱼西兰花： 洗掰西兰花 → 加水蒸 → 鱼排下锅 → 煎面翻面再煎 → 两样分区摆盘 */
function buildSalmonBroccoli(b: DishBuilder): string {
  const takeBroccoli = b.add({
    action: 'take', station: 'sink', tool: 'hand', object: 'broccoli', target: 'sink', after: [],
    speech: say('Take', 'the broccoli', '拿', '西兰花'), variant: 'take:fetch', phase: 'prep', introduces: 'broccoli',
  });
  const washBroccoli = b.add({
    action: 'wash', station: 'sink', tool: 'hand', object: 'broccoli', target: 'broccoli', after: takeBroccoli,
    speech: say('Wash', 'the broccoli', '洗', '西兰花'), variant: 'wash:900ms-60px-3spots', phase: 'prep',
  });
  const breakBroccoli = b.add({
    action: 'take', station: 'board', tool: 'hand', object: 'broccoli', target: 'broccoli florets', after: washBroccoli,
    speech: say('Break', 'the broccoli into florets', '把西兰花掰', '成小朵'), variant: 'take:break-2x56px', phase: 'prep',
    materialTo: 'broccoli-florets',
  });
  const placeBroccoli = b.add({
    action: 'place', station: 'pot', tool: 'hand', object: 'broccoli florets', target: 'pot', after: breakBroccoli,
    speech: say('Put', 'the broccoli in the pot', '把西兰花放进', '锅里'), variant: 'place:into-steamer', phase: 'mix',
  });
  const pourWater = b.add({
    action: 'pour', station: 'pot', tool: 'measuringCup', object: 'water', target: 'pot', after: placeBroccoli,
    speech: say('Pour', 'the water into the pot', '往锅里加', '水'), variant: 'pour:free-water', phase: 'mix', look: { water: 1 },
  });
  const closeLid = addLidClose(b, pourWater, 'pot');
  const stoveOn = addStoveOn(b, closeLid, 'pot');
  const steamBroccoli = b.add({
    action: 'heat', station: 'pot', tool: 'ladle', object: 'broccoli', target: 'pot', after: stoveOn,
    speech: say('Steam', 'the broccoli', '蒸', '西兰花'), variant: 'heat:steam-5000ms', durationMs: 5000, phase: 'heat',
    materialFrom: 'raw-broccoli', materialTo: 'steamed-broccoli',
  });
  const stoveOff = addStoveOff(b, steamBroccoli, 'pot');
  const openLid = addLidOpen(b, stoveOff, 'pot');
  const scoopBroccoli = b.add({
    action: 'scoop', station: 'pot', tool: 'slottedSpoon', object: 'broccoli', target: 'prep plate', after: openLid,
    speech: say('Scoop', 'the broccoli onto a plate', '把西兰花盛到', '盘子里'), variant: 'scoop:hold', phase: 'plate',
  });
  const takeSalmon = b.add({
    action: 'take', station: 'board', tool: 'hand', object: 'salmon', target: 'board', after: scoopBroccoli,
    speech: say('Take', 'the salmon', '拿', '三文鱼'), variant: 'take:fetch', phase: 'prep', introduces: 'salmon',
  });
  const placeSalmon = b.add({
    action: 'place', station: 'pan', tool: 'hand', object: 'salmon', target: 'pan', after: takeSalmon,
    speech: say('Put', 'the salmon in the pan', '把三文鱼放进', '锅里'), variant: 'place:into-pan', phase: 'heat',
  });
  const stoveOnPan = addStoveOn(b, placeSalmon, 'pan');
  const searSide1 = b.add({
    action: 'heat', station: 'pan', tool: 'spatula', object: 'salmon', target: 'pan', after: stoveOnPan,
    speech: say('Fry', 'the first side of the salmon', '煎', '三文鱼第一面'), variant: 'heat:sear-2000ms-light', durationMs: 2000,
    phase: 'heat', look: { browning: 0 },
  });
  const flip = b.add({
    action: 'flip', station: 'pan', tool: 'spatula', object: 'salmon', target: 'pan', after: searSide1,
    speech: say('Flip', 'the salmon', '翻面', '三文鱼'), variant: 'flip:80px', phase: 'heat',
  });
  const searSide2 = b.add({
    action: 'heat', station: 'pan', tool: 'spatula', object: 'salmon', target: 'pan', after: flip,
    speech: say('Fry', 'the second side of the salmon until golden', '煎', '三文鱼第二面至金黄'),
    variant: 'heat:sear-3000ms-deep', durationMs: 3000, phase: 'heat', look: { browning: 1 }, materialTo: 'seared-salmon',
  });
  const stoveOffPan = addStoveOff(b, searSide2, 'pan');
  return b.add({
    action: 'place', station: 'plate', tool: 'tongs', object: 'salmon and broccoli', target: 'servingPlate', after: stoveOffPan,
    speech: say('Arrange', 'the salmon and broccoli on the plate', '把三文鱼和西兰花分区摆', '盘'),
    variant: 'plate:0-2;two-zones;points-1-6;destination=serve|chill|pack', phase: 'plate',
    look: { plate: 0, pieces: 4, browning: 1 },
  });
}

/** 15. 螃蟹饭： [煮饭流程 ＋ 加水蒸蟹、拆壳取肉] → 盛饭 → 铺蟹肉 */
function buildCrabRice(b: DishBuilder): string {
  const rice = addRiceFlow(b, 'rice');
  const takeCrab = b.add({
    action: 'take', station: 'pot', tool: 'hand', object: 'crab', target: 'pot', after: [],
    speech: say('Take', 'the crab', '拿', '螃蟹'), variant: 'take:fetch', phase: 'prep', introduces: 'crab', branch: 'crab',
  });
  const pourWater = b.add({
    action: 'pour', station: 'pot', tool: 'measuringCup', object: 'water', target: 'pot', after: takeCrab,
    speech: say('Pour', 'the water into the pot', '往锅里加', '水'), variant: 'pour:free-water', phase: 'mix', branch: 'crab',
    look: { water: 1 },
  });
  const closeLid = addLidClose(b, pourWater, 'pot', { branch: 'crab' });
  const stoveOn = addStoveOn(b, closeLid, 'pot', 'crab');
  const steamCrab = b.add({
    action: 'heat', station: 'pot', tool: 'ladle', object: 'crab', target: 'pot', after: stoveOn,
    speech: say('Steam', 'the crab', '蒸', '螃蟹'), variant: 'heat:steam-5000ms', durationMs: 5000, phase: 'heat', branch: 'crab',
    materialFrom: 'raw-crab', materialTo: 'steamed-crab',
  });
  const stoveOff = addStoveOff(b, steamCrab, 'pot', 'crab');
  const openLid = addLidOpen(b, stoveOff, 'pot', { branch: 'crab' });
  const breakShell = b.add({
    action: 'take', station: 'bowl', tool: 'hand', object: 'crab', target: 'crab shell', after: openLid,
    speech: say('Crack', 'the crab shell', '拆开', '蟹壳'), variant: 'take:break-2x56px', phase: 'mix', branch: 'crab',
  });
  const scoopMeat = b.add({
    action: 'scoop', station: 'bowl', tool: 'spoon', object: 'crab', target: 'crab meat', after: breakShell,
    speech: say('Scoop out', 'the crab meat', '取出', '蟹肉'), variant: 'scoop:meat', phase: 'prep', branch: 'crab',
    materialFrom: 'steamed-crab', materialTo: 'crab-meat',
  });
  const scoopRice = b.add({
    action: 'scoop', station: 'riceCooker', tool: 'ricePaddle', object: 'rice', target: 'bowl', after: [rice.cookedRice, scoopMeat],
    speech: say('Scoop', 'the rice into the bowl', '把米饭盛进', '碗里'), variant: 'scoop:serve', phase: 'plate',
  });
  const placeCrab = b.add({
    action: 'place', station: 'bowl', tool: 'tongs', object: 'crab meat', target: 'bowl', after: scoopRice,
    speech: say('Spread', 'the crab meat over the rice', '把蟹肉铺在', '米饭上'), variant: 'place:over-rice', phase: 'plate',
    materialTo: 'crab-rice',
  });
  return addPlateStep(b, placeCrab, 'crab_rice');
}

/** 16. 酸奶水果碗： 洗摘葡萄 → 撕盖倒酸奶 → 放入葡萄 → 轻拌留纹 */
function buildYogurtFruitBowl(b: DishBuilder): string {
  const takeGrape = b.add({
    action: 'take', station: 'sink', tool: 'hand', object: 'grapes', target: 'sink', after: [],
    speech: say('Take', 'the grapes', '拿', '葡萄'), variant: 'take:fetch', phase: 'prep', introduces: 'grape',
  });
  const washGrape = b.add({
    action: 'wash', station: 'sink', tool: 'hand', object: 'grapes', target: 'grapes', after: takeGrape,
    speech: say('Wash', 'the grapes', '洗', '葡萄'), variant: 'wash:900ms-60px-3spots', phase: 'prep',
  });
  const pluckGrape = b.add({
    action: 'take', station: 'bowl', tool: 'hand', object: 'grapes', target: 'bowl', after: washGrape,
    speech: say('Pluck', 'the grapes', '摘下', '葡萄'), variant: 'take:pluck-2x56px', phase: 'prep',
  });
  const takeYogurt = b.add({
    action: 'take', station: 'bowl', tool: 'hand', object: 'yogurt', target: 'bowl', after: pluckGrape,
    speech: say('Take', 'the yogurt', '拿', '酸奶'), variant: 'take:fetch', phase: 'prep', introduces: 'yogurt',
  });
  const peelLid = b.add({
    action: 'peel', station: 'bowl', tool: 'hand', object: 'yogurt lid', target: 'bowl', after: takeYogurt,
    speech: say('Peel off', 'the yogurt lid', '撕开', '酸奶盖'), variant: 'peel:single-84px', phase: 'prep',
  });
  const pourYogurt = b.add({
    action: 'pour', station: 'bowl', tool: 'hand', object: 'yogurt', target: 'bowl', after: peelLid,
    speech: say('Pour', 'the yogurt into the bowl', '把酸奶倒进', '碗里'), variant: 'pour:yogurt', phase: 'mix',
    materialTo: 'yogurt-base',
  });
  const addGrapes = b.add({
    action: 'place', station: 'bowl', tool: 'hand', object: 'grapes', target: 'bowl', after: pourYogurt,
    speech: say('Add', 'the grapes to the bowl', '把葡萄放进', '碗里'), variant: 'place:into-bowl', phase: 'mix',
  });
  const mixBowl = b.add({
    action: 'stir', station: 'bowl', tool: 'spoon', object: 'yogurt and grapes', target: 'bowl', after: addGrapes,
    speech: say('Stir', 'the yogurt and grapes gently', '轻轻拌匀', '酸奶和葡萄'), variant: 'stir:270-light;swirl-marks', phase: 'mix',
    look: { mix: 0 }, materialFrom: 'yogurt-and-grapes', materialTo: 'yogurt-fruit-bowl',
  });
  return addPlateStep(b, mixBowl, 'yogurt_fruit_bowl', { mix: 0 });
}

/** 17. 面包芝士三明治： 切面包 → 放底片 → 铺芝士 → 盖片压合 → 对角切开 */
function buildBreadCheeseSandwich(b: DishBuilder): string {
  const takeBread = b.add({
    action: 'take', station: 'board', tool: 'hand', object: 'bread', target: 'board', after: [],
    speech: say('Take', 'the bread', '拿', '面包'), variant: 'take:fetch', phase: 'prep', introduces: 'bread',
  });
  const cutBread = b.add({
    action: 'cut', station: 'board', tool: 'knife', object: 'bread', target: 'bread slices', after: takeBread,
    speech: say('Cut', 'the bread into slices', '把面包切', '成片'), variant: 'cut:slices', phase: 'prep', look: { pieces: 4 },
    materialTo: 'bread-slices',
  });
  const placeBottom = b.add({
    action: 'place', station: 'board', tool: 'hand', object: 'bread slice', target: 'board', after: cutBread,
    speech: say('Place', 'one bread slice on the board', '放一片面包在', '案板上'), variant: 'place:bottom-slice', phase: 'mix',
  });
  const takeCheese = b.add({
    action: 'take', station: 'board', tool: 'hand', object: 'cheese', target: 'board', after: placeBottom,
    speech: say('Take', 'the cheese', '拿', '奶酪'), variant: 'take:fetch', phase: 'prep', introduces: 'cheese',
  });
  const separateCheese = b.add({
    action: 'take', station: 'board', tool: 'hand', object: 'cheese', target: 'cheese slices', after: takeCheese,
    speech: say('Separate', 'the cheese slices', '分开', '芝士片'), variant: 'take:separate-2x56px', phase: 'prep',
    materialFrom: 'cheese-pack', materialTo: 'cheese-slices',
  });
  const addCheese = b.add({
    action: 'place', station: 'board', tool: 'hand', object: 'cheese', target: 'bread slice', after: separateCheese,
    speech: say('Place', 'the cheese on the bread', '把芝士铺在', '面包上'), variant: 'place:cheese', phase: 'mix',
  });
  const topSlice = b.add({
    action: 'place', station: 'board', tool: 'hand', object: 'bread slice', target: 'sandwich', after: addCheese,
    speech: say('Cover', 'the sandwich with the top slice', '盖上另一片', '面包'), variant: 'place:top-slice', phase: 'mix',
  });
  const pressSandwich = b.add({
    action: 'squeeze', station: 'board', tool: 'hand', object: 'sandwich', target: 'board', after: topSlice,
    speech: say('Press', 'the sandwich together', '压合', '三明治'), variant: 'squeeze:press-600ms-or-44px', durationMs: 600,
    phase: 'mix',
  });
  const cutDiagonal = b.add({
    action: 'cut', station: 'board', tool: 'knife', object: 'sandwich', target: 'sandwich halves', after: pressSandwich,
    speech: say('Cut', 'the sandwich diagonally', '沿对角线切开', '三明治'), variant: 'cut:diagonal-45deg;single-cut', phase: 'prep',
    look: { pieces: 4 }, materialTo: 'sandwich-halves',
  });
  return addPlateStep(b, cutDiagonal, 'bread_cheese_sandwich', { pieces: 4 });
}

/** 18. 白米饭： 煮饭流程 → 饭勺翻松 → 盛饭，粒粒可见 */
function buildSteamedRice(b: DishBuilder): string {
  const rice = addRiceFlow(b);
  const fluff = b.add({
    action: 'scoop', station: 'riceCooker', tool: 'ricePaddle', object: 'rice', target: 'riceCooker', after: rice.cookedRice,
    speech: say('Fluff', 'the rice with the rice paddle', '用饭勺翻松', '米饭'), variant: 'scoop:fluff', phase: 'plate',
  });
  const serve = b.add({
    action: 'scoop', station: 'riceCooker', tool: 'ricePaddle', object: 'rice', target: 'bowl', after: fluff,
    speech: say('Scoop', 'the rice into the bowl', '把米饭盛进', '碗里'), variant: 'scoop:serve;grains-visible', phase: 'plate',
    materialTo: 'steamed-rice-bowl',
  });
  return addPlateStep(b, serve, 'steamed_rice');
}

/** 19. 草莓香蕉奶昔： [洗切草莓 ＋ 剥香蕉掰段] → 双果入杯 → 倒奶 → 盖盖搅打 → 开盖倒杯，淡粉色 */
function buildBerryBananaShake(b: DishBuilder): string {
  const takeStrawberry = b.add({
    action: 'take', station: 'sink', tool: 'hand', object: 'strawberry', target: 'sink', after: [],
    speech: say('Take', 'the strawberry', '拿', '草莓'), variant: 'take:fetch', phase: 'prep', introduces: 'strawberry', branch: 'strawberry',
  });
  const washStrawberry = b.add({
    action: 'wash', station: 'sink', tool: 'hand', object: 'strawberry', target: 'strawberry', after: takeStrawberry,
    speech: say('Wash', 'the strawberry', '洗', '草莓'), variant: 'wash:900ms-60px-3spots', phase: 'prep', branch: 'strawberry',
  });
  const pluckStrawberry = b.add({
    action: 'take', station: 'bowl', tool: 'hand', object: 'strawberry', target: 'stem dish', after: washStrawberry,
    speech: say('Pluck', 'the strawberry stem', '摘掉', '草莓蒂'), variant: 'take:pluck-2x56px', phase: 'prep', branch: 'strawberry',
  });
  const cutStrawberry = b.add({
    action: 'cut', station: 'board', tool: 'knife', object: 'strawberry', target: 'strawberry pieces', after: pluckStrawberry,
    speech: say('Cut', 'the strawberry into pieces', '把草莓切', '成小块'), variant: 'cut:slices', phase: 'prep', branch: 'strawberry',
    look: { pieces: 4 }, materialTo: 'strawberry-pieces',
  });
  const takeBanana = b.add({
    action: 'take', station: 'board', tool: 'hand', object: 'banana', target: 'board', after: [],
    speech: say('Take', 'the banana', '拿', '香蕉'), variant: 'take:fetch', phase: 'prep', introduces: 'banana', branch: 'banana',
  });
  const peelBanana = b.add({
    action: 'peel', station: 'board', tool: 'hand', object: 'banana', target: 'peeled banana', after: takeBanana,
    speech: say('Peel', 'the banana', '剥', '香蕉'), variant: 'peel:3strips-84px', phase: 'prep', branch: 'banana',
    materialTo: 'peeled-banana',
  });
  const breakBanana = b.add({
    action: 'take', station: 'board', tool: 'hand', object: 'banana', target: 'banana pieces', after: peelBanana,
    speech: say('Break', 'the banana into pieces', '把香蕉掰', '成段'), variant: 'take:break-2x56px', phase: 'prep', branch: 'banana',
    materialTo: 'banana-pieces',
  });
  const addFruits = b.add({
    action: 'place', station: 'blender', tool: 'hand', object: 'strawberry pieces and banana pieces', target: 'blender cup',
    after: [cutStrawberry, breakBanana],
    speech: say('Put', 'both fruits into the cup', '把两种水果放进', '杯子'), variant: 'place:into-blender', phase: 'mix',
  });
  const takeMilk = b.add({
    action: 'take', station: 'blender', tool: 'hand', object: 'milk', target: 'blender cup', after: addFruits,
    speech: say('Take', 'the milk', '拿', '牛奶'), variant: 'take:fetch', phase: 'prep', introduces: 'milk',
  });
  const pourMilk = b.add({
    action: 'pour', station: 'blender', tool: 'hand', object: 'milk', target: 'blender cup', after: takeMilk,
    speech: say('Pour', 'the milk into the cup', '倒入', '牛奶'), variant: 'pour:35-80-1200ms', phase: 'mix',
  });
  const closeLid = addLidClose(b, pourMilk, 'blender');
  const blend = b.add({
    action: 'blend', station: 'blender', tool: 'blender', object: 'berry banana shake', target: 'blender', after: closeLid,
    speech: say('Blend', 'the shake until pink', '搅打', '奶昔至淡粉色'), variant: 'blend:1500ms;pink', durationMs: 1500, phase: 'mix',
    look: { mix: 1 }, materialFrom: 'fruit-and-milk', materialTo: 'pink-shake',
  });
  const openLid = addLidOpen(b, blend, 'blender');
  const pourCup = b.add({
    action: 'pour', station: 'plate', tool: 'hand', object: 'pink shake', target: 'cup', after: openLid,
    speech: say('Pour', 'the pink shake into the cup', '把淡粉色奶昔倒进', '杯子'), variant: 'pour:35-80-1200ms;pink', phase: 'plate',
    look: { mix: 1 }, materialTo: 'pink-shake-in-cup',
  });
  return addPlateStep(b, pourCup, 'berry_banana_shake', { mix: 1 });
}

/** 20. 鸡蛋芝士三明治： [切面包 ＋ 敲蛋入锅煎熟] → 放底片 → 铺芝士 → 放蛋 → 盖片压合 → 对角切 */
function buildEggCheeseSandwich(b: DishBuilder): string {
  const takeBread = b.add({
    action: 'take', station: 'board', tool: 'hand', object: 'bread', target: 'board', after: [],
    speech: say('Take', 'the bread', '拿', '面包'), variant: 'take:fetch', phase: 'prep', introduces: 'bread', branch: 'bread',
  });
  const cutBread = b.add({
    action: 'cut', station: 'board', tool: 'knife', object: 'bread', target: 'bread slices', after: takeBread,
    speech: say('Cut', 'the bread into slices', '把面包切', '成片'), variant: 'cut:slices', phase: 'prep', branch: 'bread',
    look: { pieces: 4 }, materialTo: 'bread-slices',
  });
  const takeEgg = b.add({
    action: 'take', station: 'bowl', tool: 'hand', object: 'egg', target: 'bowl', after: [],
    speech: say('Take', 'the egg', '拿', '鸡蛋'), variant: 'take:fetch', phase: 'prep', introduces: 'egg', branch: 'egg',
  });
  const crackEgg = b.add({
    action: 'crack', station: 'bowl', tool: 'hand', object: 'egg', target: 'bowl', after: takeEgg,
    speech: say('Crack', 'the egg into the bowl', '把鸡蛋敲进', '碗里'), variant: 'crack:2rim-taps-64px', phase: 'prep', branch: 'egg',
  });
  const pourEgg = b.add({
    action: 'pour', station: 'pan', tool: 'hand', object: 'egg', target: 'pan', after: crackEgg,
    speech: say('Pour', 'the egg into the pan', '把鸡蛋倒进', '锅里'), variant: 'pour:35-80-1200ms', phase: 'mix', branch: 'egg',
  });
  const stoveOn = addStoveOn(b, pourEgg, 'pan', 'egg');
  const searSide1 = b.add({
    action: 'heat', station: 'pan', tool: 'spatula', object: 'egg', target: 'pan', after: stoveOn,
    speech: say('Fry', 'the first side of the egg', '煎', '鸡蛋第一面'), variant: 'heat:sear-2000ms-light', durationMs: 2000,
    phase: 'heat', branch: 'egg', look: { browning: 0 },
  });
  const flip = b.add({
    action: 'flip', station: 'pan', tool: 'spatula', object: 'egg', target: 'pan', after: searSide1,
    speech: say('Flip', 'the egg', '翻', '鸡蛋'), variant: 'flip:80px', phase: 'heat', branch: 'egg',
  });
  const searSide2 = b.add({
    action: 'heat', station: 'pan', tool: 'spatula', object: 'egg', target: 'pan', after: flip,
    speech: say('Fry', 'the second side of the egg until done', '煎', '鸡蛋第二面至熟'),
    variant: 'heat:sear-3000ms-deep', durationMs: 3000, phase: 'heat', branch: 'egg', look: { browning: 1 },
    materialFrom: 'raw-egg', materialTo: 'fried-egg',
  });
  const stoveOff = addStoveOff(b, searSide2, 'pan', 'egg');
  const placeBottom = b.add({
    action: 'place', station: 'board', tool: 'hand', object: 'bread slice', target: 'board', after: [cutBread, stoveOff],
    speech: say('Place', 'one bread slice on the board', '放一片面包在', '案板上'), variant: 'place:bottom-slice', phase: 'mix',
  });
  const takeCheese = b.add({
    action: 'take', station: 'board', tool: 'hand', object: 'cheese', target: 'board', after: placeBottom,
    speech: say('Take', 'the cheese', '拿', '奶酪'), variant: 'take:fetch', phase: 'prep', introduces: 'cheese',
  });
  const separateCheese = b.add({
    action: 'take', station: 'board', tool: 'hand', object: 'cheese', target: 'cheese slices', after: takeCheese,
    speech: say('Separate', 'the cheese slices', '分开', '芝士片'), variant: 'take:separate-2x56px', phase: 'prep',
    materialFrom: 'cheese-pack', materialTo: 'cheese-slices',
  });
  const addCheese = b.add({
    action: 'place', station: 'board', tool: 'hand', object: 'cheese', target: 'bread slice', after: separateCheese,
    speech: say('Place', 'the cheese on the bread', '把芝士铺在', '面包上'), variant: 'place:cheese', phase: 'mix',
  });
  const addEgg = b.add({
    action: 'place', station: 'board', tool: 'tongs', object: 'fried egg', target: 'sandwich', after: addCheese,
    speech: say('Place', 'the fried egg on the cheese', '把煎蛋放在', '芝士上'), variant: 'place:egg', phase: 'mix',
  });
  const topSlice = b.add({
    action: 'place', station: 'board', tool: 'hand', object: 'bread slice', target: 'sandwich', after: addEgg,
    speech: say('Cover', 'the sandwich with the top slice', '盖上另一片', '面包'), variant: 'place:top-slice', phase: 'mix',
  });
  const pressSandwich = b.add({
    action: 'squeeze', station: 'board', tool: 'hand', object: 'sandwich', target: 'board', after: topSlice,
    speech: say('Press', 'the sandwich together', '压合', '三明治'), variant: 'squeeze:press-600ms-or-44px', durationMs: 600,
    phase: 'mix',
  });
  const cutDiagonal = b.add({
    action: 'cut', station: 'board', tool: 'knife', object: 'sandwich', target: 'sandwich halves', after: pressSandwich,
    speech: say('Cut', 'the sandwich diagonally', '沿对角线切开', '三明治'), variant: 'cut:diagonal-45deg;single-cut', phase: 'prep',
    look: { pieces: 4 }, materialTo: 'egg-cheese-sandwich',
  });
  return addPlateStep(b, cutDiagonal, 'egg_cheese_sandwich', { pieces: 4 });
}

/** 21. 胡萝卜蛋炒饭： [煮饭流程 ＋ 洗削切胡萝卜 ＋ 敲蛋打散] → 先炒蛋盛出 → 炒胡萝卜 → 倒饭翻松 → 回蛋合炒 */
function buildCarrotEggRice(b: DishBuilder): string {
  const rice = addRiceFlow(b, 'rice');
  const takeCarrot = b.add({
    action: 'take', station: 'sink', tool: 'hand', object: 'carrot', target: 'sink', after: [],
    speech: say('Take', 'the carrot', '拿', '胡萝卜'), variant: 'take:fetch', phase: 'prep', introduces: 'carrot', branch: 'carrot',
  });
  const washCarrot = b.add({
    action: 'wash', station: 'sink', tool: 'hand', object: 'carrot', target: 'carrot', after: takeCarrot,
    speech: say('Wash', 'the carrot', '洗', '胡萝卜'), variant: 'wash:900ms-60px-3spots', phase: 'prep', branch: 'carrot',
  });
  const peelCarrot = b.add({
    action: 'peel', station: 'board', tool: 'peeler', object: 'carrot', target: 'peeled carrot', after: washCarrot,
    speech: say('Peel', 'the carrot', '削', '胡萝卜皮'), variant: 'peel:3strips-84px', phase: 'prep', branch: 'carrot',
    materialTo: 'peeled-carrot',
  });
  const cutCarrot = b.add({
    action: 'cut', station: 'board', tool: 'knife', object: 'carrot', target: 'carrot pieces', after: peelCarrot,
    speech: say('Cut', 'the carrot into small pieces', '把胡萝卜切', '成小块'), variant: 'cut:dice-4-or-6-pieces', phase: 'prep',
    branch: 'carrot', look: { pieces: 4 }, materialTo: 'carrot-pieces',
  });
  const takeEgg = b.add({
    action: 'take', station: 'bowl', tool: 'hand', object: 'egg', target: 'bowl', after: [],
    speech: say('Take', 'the egg', '拿', '鸡蛋'), variant: 'take:fetch', phase: 'prep', introduces: 'egg', branch: 'egg',
  });
  const crackEgg = b.add({
    action: 'crack', station: 'bowl', tool: 'hand', object: 'egg', target: 'bowl', after: takeEgg,
    speech: say('Crack', 'the egg into the bowl', '把鸡蛋敲进', '碗里'), variant: 'crack:2rim-taps-64px', phase: 'prep', branch: 'egg',
  });
  const whiskEgg = b.add({
    action: 'stir', station: 'bowl', tool: 'whisk', object: 'egg', target: 'beaten egg', after: crackEgg,
    speech: special('Whisk the egg!', '搅一搅蛋液！', "Let's whisk the egg!", '一起搅一搅蛋液吧！'),
    variant: 'whisk:540-900', phase: 'mix', branch: 'egg', materialFrom: 'cracked-egg', materialTo: 'beaten-egg',
  });
  const stoveOn = addStoveOn(b, [rice.cookedRice, cutCarrot, whiskEgg], 'pan');
  const pourEgg = b.add({
    action: 'pour', station: 'pan', tool: 'hand', object: 'beaten egg', target: 'pan', after: stoveOn,
    speech: say('Pour', 'the beaten egg into the pan', '把蛋液倒进', '锅里'), variant: 'pour:35-80-1200ms', phase: 'mix',
  });
  const fryEgg = b.add({
    action: 'heat', station: 'pan', tool: 'spatula', object: 'egg', target: 'pan', after: pourEgg,
    speech: say('Fry', 'the egg until set', '炒', '蛋液至凝固'), variant: 'heat:fry-3x90px;set', phase: 'heat',
    materialFrom: 'beaten-egg', materialTo: 'cooked-egg',
  });
  const scoopEgg = b.add({
    action: 'scoop', station: 'pan', tool: 'spatula', object: 'cooked egg', target: 'small plate', after: fryEgg,
    speech: say('Scoop', 'the egg onto a small plate', '把鸡蛋盛到', '小盘里'), variant: 'scoop:set-aside', phase: 'heat',
  });
  const addCarrot = b.add({
    action: 'place', station: 'pan', tool: 'spatula', object: 'carrot pieces', target: 'pan', after: scoopEgg,
    speech: say('Add', 'the carrot pieces to the pan', '把胡萝卜小块放进', '锅里'), variant: 'place:into-pan', phase: 'heat',
  });
  const fryCarrot = b.add({
    action: 'heat', station: 'pan', tool: 'spatula', object: 'carrot', target: 'pan', after: addCarrot,
    speech: say('Fry', 'the carrot pieces', '炒', '胡萝卜小块'), variant: 'heat:fry-3x90px;carrot', phase: 'heat',
    materialFrom: 'carrot-pieces', materialTo: 'cooked-carrot',
  });
  const addRice = b.add({
    action: 'place', station: 'pan', tool: 'ricePaddle', object: 'rice', target: 'pan', after: fryCarrot,
    speech: say('Add', 'the rice to the pan', '把米饭倒进', '锅里'), variant: 'place:rice-into-pan', phase: 'heat',
  });
  const fluffRice = b.add({
    action: 'scoop', station: 'pan', tool: 'ricePaddle', object: 'rice', target: 'pan', after: addRice,
    speech: say('Fluff', 'the rice in the pan', '把米饭翻', '松'), variant: 'scoop:fluff', phase: 'heat',
  });
  const returnEgg = b.add({
    action: 'place', station: 'pan', tool: 'spatula', object: 'cooked egg', target: 'pan', after: fluffRice,
    speech: special('Put the egg back in.', '鸡蛋放回锅里。', "Let's put the egg back in.", '一起把鸡蛋放回锅里吧。'),
    variant: 'place:return-egg', phase: 'heat',
  });
  const combine = b.add({
    action: 'heat', station: 'pan', tool: 'spatula', object: 'carrot egg fried rice', target: 'pan', after: returnEgg,
    speech: say('Stir-fry', 'the carrot egg fried rice', '合炒', '胡萝卜蛋炒饭'),
    variant: 'heat:fry-3x90px;combined', phase: 'heat', look: { mix: 1 },
    materialFrom: 'rice-carrot-and-egg', materialTo: 'carrot-egg-fried-rice',
  });
  const stoveOff = addStoveOff(b, combine, 'pan');
  return addPlateStep(b, stoveOff, 'carrot_egg_rice', { pieces: 4, mix: 1 });
}

// ───────────────────── 构建与首次自检 ─────────────────────

function validateRecipe(def: RecipeDef, steps: readonly KitchenStep[]): readonly KitchenStep[] {
  if (!steps.length) throw new Error(`kitchenRecipes: ${def.id} 没有步骤`);
  const byId = new Map<string, { step: KitchenStep; index: number }>();
  const loopGroups = new Map<string, { count: number; indices: Set<number> }>();
  const introduced: string[] = [];
  for (const [index, step] of steps.entries()) {
    if (byId.has(step.id)) throw new Error(`kitchenRecipes: ${def.id} 的步骤 id 重复：${step.id}`);
    if (!(KITCHEN_ACTIONS as readonly string[]).includes(step.action)) {
      throw new Error(`kitchenRecipes: ${def.id} 的步骤 ${step.id} 动作不合法：${step.action}`);
    }
    if (!(KITCHEN_STATIONS as readonly string[]).includes(step.station)) {
      throw new Error(`kitchenRecipes: ${def.id} 的步骤 ${step.id} 工位不合法：${step.station}`);
    }
    if (!step.tool || !step.object || !step.target || !step.en || !step.zh || !step.enAlt || !step.zhAlt) {
      throw new Error(`kitchenRecipes: ${def.id} 的步骤 ${step.id} 缺少必要字段`);
    }
    if (step.durationMs !== undefined && !(Number.isFinite(step.durationMs) && step.durationMs > 0)) {
      throw new Error(`kitchenRecipes: ${def.id} 的步骤 ${step.id} durationMs 不合法`);
    }
    for (const dep of step.requires) {
      const target = byId.get(dep);
      if (!target) throw new Error(`kitchenRecipes: ${def.id} 的步骤 ${step.id} 依赖了不存在或更晚的节点：${dep}`);
      if (target.index >= index) throw new Error(`kitchenRecipes: ${def.id} 的步骤 ${step.id} 依赖不是拓扑前置：${dep}`);
    }
    if (new Set(step.requires).size !== step.requires.length) {
      throw new Error(`kitchenRecipes: ${def.id} 的步骤 ${step.id} 依赖重复`);
    }
    if (step.introduces) {
      if (step.action !== 'take') throw new Error(`kitchenRecipes: ${def.id} 的原料引入步骤 ${step.id} 必须用 take`);
      introduced.push(step.introduces);
    }
    if (step.loop) {
      const { key, index: loopIndex, count } = step.loop;
      const idLoop = Number(step.id.split('/')[2]);
      if (!key || !Number.isInteger(count) || count < 2 || !Number.isInteger(loopIndex) || loopIndex < 1 || loopIndex > count) {
        throw new Error(`kitchenRecipes: ${def.id} 的步骤 ${step.id} 循环信息不合法`);
      }
      if (idLoop !== loopIndex) throw new Error(`kitchenRecipes: ${def.id} 的步骤 ${step.id} 循环号与循环信息不一致`);
      const group = loopGroups.get(key) ?? { count, indices: new Set<number>() };
      if (group.count !== count) throw new Error(`kitchenRecipes: ${def.id} 的循环 ${key} 次数不一致`);
      group.indices.add(loopIndex);
      loopGroups.set(key, group);
    }
    byId.set(step.id, { step, index });
  }
  for (const [key, group] of loopGroups) {
    for (let i = 1; i <= group.count; i += 1) {
      if (!group.indices.has(i)) throw new Error(`kitchenRecipes: ${def.id} 的循环 ${key} 缺少第 ${i} 次迭代`);
    }
  }
  // 无孤点：每个节点都必须能沿 requires 链到达最后一个装盘节点
  const finalId = steps[steps.length - 1].id;
  const reaching = new Set<string>([finalId]);
  const stack = [finalId];
  while (stack.length) {
    const current = byId.get(stack.pop()!)!.step;
    for (const dep of current.requires) {
      if (!reaching.has(dep)) {
        reaching.add(dep);
        stack.push(dep);
      }
    }
  }
  if (reaching.size !== steps.length) {
    const orphans = steps.filter((step) => !reaching.has(step.id)).map((step) => step.id);
    throw new Error(`kitchenRecipes: ${def.id} 有孤点步骤不会进入装盘：${orphans.join(', ')}`);
  }
  if (steps[steps.length - 1].station !== 'plate') {
    throw new Error(`kitchenRecipes: ${def.id} 最后一步必须是装盘`);
  }
  // 每种付费原料恰好引入一次；水是免费工序，不产生库存引入
  const dish = catalogDef(def.id);
  const expected = Object.keys(dish.ingredients).sort();
  const introCount = new Map<string, number>();
  for (const sku of introduced) introCount.set(sku, (introCount.get(sku) ?? 0) + 1);
  for (const sku of expected) {
    if (introCount.get(sku) !== 1) {
      throw new Error(`kitchenRecipes: ${def.id} 的原料 ${sku} 需要恰好引入一次，实际 ${introCount.get(sku) ?? 0} 次`);
    }
  }
  for (const sku of introCount.keys()) {
    if (!expected.includes(sku)) throw new Error(`kitchenRecipes: ${def.id} 引入了目录外原料 ${sku}`);
  }
  return Object.freeze(steps);
}

const STEPS_BY_DISH = new Map<string, readonly KitchenStep[]>();
for (const def of RECIPE_DEFS) {
  const builder = createDishBuilder(def.id);
  const finalId = def.build(builder);
  const steps = builder.snapshot();
  if (steps[steps.length - 1]?.id !== finalId) {
    throw new Error(`kitchenRecipes: ${def.id} 的收尾节点不是最后一步`);
  }
  STEPS_BY_DISH.set(def.id, validateRecipe(def, steps));
}

const EMPTY_STEPS: readonly KitchenStep[] = Object.freeze([]);

// ───────────────────── 对外接口 ─────────────────────

function resolveRecipe(dishId: string): { readonly id: string; readonly steps: readonly KitchenStep[]; readonly meta: KitchenRecipeMeta } | null {
  const id = normalizeDishId(dishId);
  const steps = STEPS_BY_DISH.get(id);
  const meta = META_BY_ID.get(id);
  if (!steps || !meta) return null;
  return { id, steps, meta };
}

/** 取一道菜的真实步骤图；支持 `home:` 前缀，未知菜返回空数组 */
export function kitchenSteps(dishId: string): readonly KitchenStep[] {
  return STEPS_BY_DISH.get(normalizeDishId(dishId)) ?? EMPTY_STEPS;
}

/**
 * 检查完成节点序列是否完整且拓扑合法：
 * - 每个 id 都属于该菜、互不重复、无未知节点；
 * - 序列顺序满足所有 requires（依赖必须先完成；独立分支可任意换序）；
 * - 全部步骤恰好各完成一次。
 */
export function validKitchenSteps(dishId: string, completedIds: readonly string[]): boolean {
  const resolved = resolveRecipe(dishId);
  if (!resolved) return false;
  if (!Array.isArray(completedIds)) return false;
  const steps = resolved.steps;
  const stepById = new Map(steps.map((step) => [step.id, step]));
  const seen = new Set<string>();
  for (const rawId of completedIds) {
    if (typeof rawId !== 'string' || seen.has(rawId)) return false;
    const step = stepById.get(rawId);
    if (!step) return false;
    for (const dep of step.requires) {
      if (!seen.has(dep)) return false;
    }
    seen.add(rawId);
  }
  return seen.size === steps.length && steps.every((step) => seen.has(step.id));
}

/** 菜的展示/筛选分类：3 种创作组合只在首次成功后进入已发现区（creation） */
export function kitchenCategory(dishId: string): KitchenCategory {
  const resolved = resolveRecipe(dishId);
  if (!resolved) throw new RangeError(`kitchenRecipes: 未知菜谱 ${dishId}`);
  return resolved.meta.category;
}

/** 菜谱元信息（名称以 HOME_DISH_CATALOG 为唯一来源） */
export function kitchenRecipeMeta(dishId: string): KitchenRecipeMeta | undefined {
  return resolveRecipe(dishId)?.meta;
}

/** 按首次使用顺序列出这道菜需要从侧槽拿起的工具（手不计工具，空槽可放回） */
export function kitchenTools(dishId: string): readonly string[] {
  const resolved = resolveRecipe(dishId);
  if (!resolved) return Object.freeze([]);
  const seen = new Set<string>();
  const tools: string[] = [];
  for (const step of resolved.steps) {
    if (step.tool === 'hand' || seen.has(step.tool)) continue;
    seen.add(step.tool);
    tools.push(step.tool);
  }
  return Object.freeze(tools);
}
