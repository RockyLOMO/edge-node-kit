/**
 * 69 号：服务端建角读取真实公共内容目录（只读 JSON，不导入 game-client/src，不使用测试 fixture）。
 *
 * 目录解析顺序：
 * 1. 显式 STATIC_DIR（部署环境指向 game-client/dist 时直接用它的 content/ 与 assets/manifest.json）；
 * 2. server 同级的 game-client/public（源码/测试环境的共同内容目录）；
 * 3. server 同级的 game-client/dist（发布包里只拷 game-client/dist 时仍可加载）。
 * 找不到完整目录就明确报错，不退回占位内容或内置假目录。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { GrantPolicy } from '../../../../shared/actor/clothing.ts';
import { SERVER_ROOT } from '../../config.ts';

export interface StarterItemDef {
  readonly id: string;
  readonly slot: string;
  readonly price: number;
  readonly none: boolean;
  readonly grantPolicy?: GrantPolicy;
}

export interface StarterThemeDef {
  readonly id: string;
  readonly price: number;
  readonly starter: boolean;
}

export interface StarterPetDef {
  readonly id: string;
  readonly defaultName: string;
}

export interface StarterQuestTemplateDef {
  readonly id: string;
  readonly kind: string;
  readonly scene: string;
  readonly npc: string;
  readonly title: string;
  readonly paramsCount: number;
  readonly firstStepId: string;
}

export interface StarterMilestoneDef {
  readonly id: string;
  readonly conditionType: string;
}

export interface StarterCatalog {
  readonly items: ReadonlyMap<string, StarterItemDef>;
  readonly itemList: readonly StarterItemDef[];
  readonly furnitureIds: ReadonlySet<string>;
  readonly themes: ReadonlyMap<string, StarterThemeDef>;
  readonly pets: ReadonlyMap<string, StarterPetDef>;
  readonly knownRecipeIds: readonly string[];
  readonly introTemplate: StarterQuestTemplateDef;
  readonly milestones: readonly StarterMilestoneDef[];
  readonly startCoins: number;
  readonly restDefaultMinutes: number;
  readonly defaultVoice: string;
  readonly contentVersion: string;
}

const REQUIRED_FILES = [
  'content/items.json',
  'content/economy.json',
  'content/scenes.json',
  'content/recipes.json',
  'content/quests.json',
  'assets/manifest.json',
] as const;

const GRANT_POLICIES = new Set<string>(['free_all', 'starter_choice', 'paid', 'service_only', 'npc_only', 'none']);
const INTRO_TEMPLATE_ID = 'story_new_home';
const STEP_ID_RE = /^[A-Za-z0-9_.-]{1,128}$/;
const SYSTEM_VOICE = 'system';
const MAX_COINS = 10_000_000;

function fail(message: string): never {
  throw new Error(`starter catalog: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asObject(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) fail(`${label} 不是对象`);
  return value;
}

function readJson(file: string, label: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as unknown;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return fail(`${label} 读取失败（${file}）：${detail}`);
  }
}

function contentRootCandidates(): string[] {
  const candidates: string[] = [];
  const configured = process.env.STATIC_DIR?.trim();
  if (configured && configured !== '0') candidates.push(resolve(process.cwd(), configured));
  candidates.push(
    resolve(SERVER_ROOT, '../game-client/public'),
    resolve(SERVER_ROOT, '../game-client/dist'),
    resolve(process.cwd(), 'game-client/public'),
    resolve(process.cwd(), '../game-client/public'),
    resolve(process.cwd(), 'game-client/dist'),
    resolve(process.cwd(), '../game-client/dist'),
  );
  const seen = new Set<string>();
  return candidates.filter((dir) => {
    const key = resolve(dir);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function findContentRoot(): string {
  const candidates = contentRootCandidates();
  for (const dir of candidates) {
    if (REQUIRED_FILES.every((file) => existsSync(join(dir, file)))) return dir;
  }
  return fail(`找不到真实内容目录（需要 ${REQUIRED_FILES.join(', ')}），已检查：${candidates.join(', ')}`);
}

function parseItems(root: string): Pick<StarterCatalog, 'items' | 'itemList' | 'furnitureIds' | 'themes' | 'contentVersion'> {
  const doc = asObject(readJson(join(root, 'content/items.json'), 'items.json'), 'items.json');
  if (doc.version !== undefined && (typeof doc.version !== 'string' || doc.version.length > 32)) {
    fail('items.json 的 version 不合法');
  }
  const contentVersion = typeof doc.version === 'string' ? doc.version : '';
  const rawItems = doc.items;
  const rawFurniture = doc.furniture;
  const rawThemes = doc.roomThemes;
  if (!Array.isArray(rawItems) || !Array.isArray(rawFurniture) || !Array.isArray(rawThemes)) {
    fail('items.json 缺少 items / furniture / roomThemes');
  }

  const items = new Map<string, StarterItemDef>();
  const itemList: StarterItemDef[] = [];
  for (const [index, raw] of rawItems.entries()) {
    const rec = asObject(raw, `items[${index}]`);
    if (typeof rec.id !== 'string' || rec.id.length < 1 || rec.id.length > 40) fail(`items[${index}].id 不合法`);
    if (items.has(rec.id)) fail(`物品 id 重复：${rec.id}`);
    if (typeof rec.slot !== 'string' || !rec.slot) fail(`物品 ${rec.id} 缺少槽位`);
    if (typeof rec.price !== 'number' || !Number.isInteger(rec.price) || rec.price < 0) fail(`物品 ${rec.id} 价格不合法`);
    if (rec.none !== undefined && typeof rec.none !== 'boolean') fail(`物品 ${rec.id} 的 none 字段不合法`);
    let grantPolicy: GrantPolicy | undefined;
    if (rec.grantPolicy !== undefined) {
      if (typeof rec.grantPolicy !== 'string' || !GRANT_POLICIES.has(rec.grantPolicy)) {
        fail(`物品 ${rec.id} 的 grantPolicy 不合法`);
      }
      grantPolicy = rec.grantPolicy as GrantPolicy;
    }
    const def: StarterItemDef = {
      id: rec.id,
      slot: rec.slot,
      price: rec.price,
      none: rec.none === true,
      ...(grantPolicy ? { grantPolicy } : {}),
    };
    items.set(def.id, def);
    itemList.push(def);
  }

  const furnitureIds = new Set<string>();
  for (const [index, raw] of rawFurniture.entries()) {
    const rec = asObject(raw, `furniture[${index}]`);
    if (typeof rec.id !== 'string' || rec.id.length < 1 || rec.id.length > 40) fail(`furniture[${index}].id 不合法`);
    if (furnitureIds.has(rec.id)) fail(`家具 id 重复：${rec.id}`);
    furnitureIds.add(rec.id);
  }

  const themes = new Map<string, StarterThemeDef>();
  for (const [index, raw] of rawThemes.entries()) {
    const rec = asObject(raw, `roomThemes[${index}]`);
    if (typeof rec.id !== 'string' || rec.id.length < 1 || rec.id.length > 32) fail(`roomThemes[${index}].id 不合法`);
    if (themes.has(rec.id)) fail(`房间主题 id 重复：${rec.id}`);
    if (typeof rec.price !== 'number' || !Number.isInteger(rec.price) || rec.price < 0) fail(`房间主题 ${rec.id} 价格不合法`);
    if (rec.starter !== undefined && typeof rec.starter !== 'boolean') fail(`房间主题 ${rec.id} 的 starter 字段不合法`);
    themes.set(rec.id, { id: rec.id, price: rec.price, starter: rec.starter === true });
  }

  return { items, itemList, furnitureIds, themes, contentVersion };
}

function parseScenes(root: string): Pick<StarterCatalog, 'pets' | 'milestones'> {
  const doc = asObject(readJson(join(root, 'content/scenes.json'), 'scenes.json'), 'scenes.json');
  const rawPets = doc.pets;
  const rawMilestones = doc.milestones;
  if (!Array.isArray(rawPets) || !Array.isArray(rawMilestones)) fail('scenes.json 缺少 pets / milestones');

  const pets = new Map<string, StarterPetDef>();
  for (const [index, raw] of rawPets.entries()) {
    const rec = asObject(raw, `pets[${index}]`);
    if (typeof rec.id !== 'string' || rec.id.length < 1 || rec.id.length > 32) fail(`pets[${index}].id 不合法`);
    if (pets.has(rec.id)) fail(`宠物 id 重复：${rec.id}`);
    if (typeof rec.defaultName !== 'string' || rec.defaultName.length < 1 || rec.defaultName.length > 24) {
      fail(`宠物 ${rec.id} 缺少合法 defaultName`);
    }
    pets.set(rec.id, { id: rec.id, defaultName: rec.defaultName });
  }

  const milestones: StarterMilestoneDef[] = [];
  const seen = new Set<string>();
  for (const [index, raw] of rawMilestones.entries()) {
    const rec = asObject(raw, `milestones[${index}]`);
    if (typeof rec.id !== 'string' || rec.id.length < 1 || rec.id.length > 32) fail(`milestones[${index}].id 不合法`);
    if (seen.has(rec.id)) fail(`里程碑 id 重复：${rec.id}`);
    seen.add(rec.id);
    const condition = asObject(rec.condition, `milestones[${index}].condition`);
    if (typeof condition.type !== 'string' || !condition.type) fail(`里程碑 ${rec.id} 缺少条件类型`);
    milestones.push({ id: rec.id, conditionType: condition.type });
  }

  return { pets, milestones };
}

function parseRecipes(root: string): Pick<StarterCatalog, 'knownRecipeIds'> {
  const doc = asObject(readJson(join(root, 'content/recipes.json'), 'recipes.json'), 'recipes.json');
  const rawRecipes = doc.recipes;
  if (!Array.isArray(rawRecipes)) fail('recipes.json 缺少 recipes');
  const seen = new Set<string>();
  const knownRecipeIds: string[] = [];
  for (const [index, raw] of rawRecipes.entries()) {
    const rec = asObject(raw, `recipes[${index}]`);
    if (typeof rec.id !== 'string' || rec.id.length < 1 || rec.id.length > 32) fail(`recipes[${index}].id 不合法`);
    if (seen.has(rec.id)) fail(`食谱 id 重复：${rec.id}`);
    seen.add(rec.id);
    if (rec.known !== undefined && typeof rec.known !== 'boolean') fail(`食谱 ${rec.id} 的 known 字段不合法`);
    if (rec.known === true) knownRecipeIds.push(rec.id);
  }
  if (knownRecipeIds.length > 50) fail('开局已知食谱超过存档上限 50');
  return { knownRecipeIds };
}

function parseIntroTemplate(root: string): Pick<StarterCatalog, 'introTemplate'> {
  const doc = asObject(readJson(join(root, 'content/quests.json'), 'quests.json'), 'quests.json');
  const rawTemplates = doc.templates;
  if (!Array.isArray(rawTemplates)) fail('quests.json 缺少 templates');
  let found: Record<string, unknown> | undefined;
  for (const [index, raw] of rawTemplates.entries()) {
    const rec = asObject(raw, `templates[${index}]`);
    if (typeof rec.id !== 'string' || !rec.id) fail(`templates[${index}].id 不合法`);
    if (rec.id === INTRO_TEMPLATE_ID) found = rec;
  }
  if (!found) return fail(`quests.json 缺少开局模板 ${INTRO_TEMPLATE_ID}`);

  if (typeof found.id !== 'string' || found.id.length > 64) fail('开局模板 id 不合法');
  if (typeof found.kind !== 'string' || !['story', 'wish', 'challenge'].includes(found.kind)) fail('开局模板 kind 不合法');
  if (typeof found.scene !== 'string' || !found.scene || found.scene.length > 32) fail('开局模板 scene 不合法');
  if (typeof found.title !== 'string' || !found.title || found.title.length > 160) fail('开局模板 title 不合法');
  if (found.npc !== undefined && (typeof found.npc !== 'string' || found.npc.length > 32)) fail('开局模板 npc 不合法');
  if (found.params !== undefined && !Array.isArray(found.params)) fail('开局模板 params 不合法');
  if (!Array.isArray(found.steps) || found.steps.length === 0) fail('开局模板缺少步骤');
  for (const [index, step] of found.steps.entries()) {
    const rec = asObject(step, `开局模板 steps[${index}]`);
    if (typeof rec.type !== 'string' || !rec.type) fail(`开局模板 steps[${index}].type 不合法`);
  }
  const firstStep = asObject(found.steps[0], '开局模板 steps[0]');
  const firstStepId = firstStep.stepId;
  if (typeof firstStepId !== 'string' || !STEP_ID_RE.test(firstStepId)) fail('开局模板首步缺少合法 stepId');

  return {
    introTemplate: {
      id: found.id,
      kind: found.kind,
      scene: found.scene,
      npc: typeof found.npc === 'string' ? found.npc : '',
      title: found.title,
      paramsCount: Array.isArray(found.params) ? found.params.length : 0,
      firstStepId,
    },
  };
}

function parseEconomy(root: string): Pick<StarterCatalog, 'startCoins' | 'restDefaultMinutes'> {
  const doc = asObject(readJson(join(root, 'content/economy.json'), 'economy.json'), 'economy.json');
  const startCoins = doc.startCoins;
  if (typeof startCoins !== 'number' || !Number.isInteger(startCoins) || startCoins < 0 || startCoins > MAX_COINS) {
    fail('economy.json 的 startCoins 不合法');
  }
  const restDefaultMinutes = doc.restDefaultMinutes;
  if (
    typeof restDefaultMinutes !== 'number' ||
    !Number.isInteger(restDefaultMinutes) ||
    restDefaultMinutes < 0 ||
    restDefaultMinutes > 180
  ) {
    fail('economy.json 的 restDefaultMinutes 不合法');
  }
  return { startCoins, restDefaultMinutes };
}

function parseDefaultVoice(root: string): Pick<StarterCatalog, 'defaultVoice'> {
  const doc = asObject(readJson(join(root, 'assets/manifest.json'), 'manifest.json'), 'manifest.json');
  const rawVoices = doc.voices;
  if (!Array.isArray(rawVoices)) return { defaultVoice: SYSTEM_VOICE };
  const ready: Array<{ id: string; isDefault: boolean }> = [];
  for (const raw of rawVoices) {
    if (!isRecord(raw)) continue;
    if (typeof raw.id !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(raw.id)) continue;
    if (raw.status !== 'ready' || raw.public === false) continue;
    ready.push({ id: raw.id, isDefault: raw.default === true });
  }
  return { defaultVoice: ready.find((voice) => voice.isDefault)?.id ?? ready[0]?.id ?? SYSTEM_VOICE };
}

function readStarterCatalog(): StarterCatalog {
  const root = findContentRoot();
  const items = parseItems(root);
  const scenes = parseScenes(root);
  const recipes = parseRecipes(root);
  const quest = parseIntroTemplate(root);
  const economy = parseEconomy(root);
  const voice = parseDefaultVoice(root);
  return { ...items, ...scenes, ...recipes, ...quest, ...economy, ...voice };
}

let cached: StarterCatalog | null = null;

/** 读取并缓存真实公共内容目录；缓存只读目录数据，不缓存角色库存。 */
export function loadStarterCatalog(): StarterCatalog {
  if (!cached) cached = readStarterCatalog();
  return cached;
}
