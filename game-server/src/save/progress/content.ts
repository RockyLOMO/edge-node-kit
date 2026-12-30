/**
 * 服务端只读可信目录：从仓库内同源内容 JSON 读取物品、家具、主题、食谱、居民、
 * 任务模板、贴图/探索/场景与经济参数。服务端不导入 game-client/ 的 TypeScript 模块，
 * 只消费这些静态数据文件，并在这里按与游戏内容一致的规则做索引与校验辅助。
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  buildQuestCatalog,
  buildResidentMemoryIndex,
  type QuestCatalog,
  type QuestCatalogTemplate,
  type ResidentMemoryIndex,
} from '../../../../shared/education/questCatalog.ts';
import { SERVER_ROOT } from '../../config.ts';
import type { AnyRecord } from './state.ts';

type CatalogEntry = AnyRecord & QuestCatalogTemplate;

export interface GameContent {
  raw: AnyRecord;
  items: Map<string, AnyRecord>;
  furniture: Map<string, AnyRecord>;
  roomThemes: Map<string, AnyRecord>;
  recipes: Map<string, AnyRecord>;
  ingredients: Map<string, AnyRecord>;
  toppings: string[];
  npcs: Map<string, AnyRecord>;
  templates: Map<string, AnyRecord>;
  /** 74 号 §2C：加载时一次构建并校验的共享任务目录索引（不在事件热路径反复扫描模板） */
  questCatalog: QuestCatalog<CatalogEntry>;
  /** 74 号 P1：从 npcs.json 各居民 memories 一次校验构建的 beatId → 回忆索引（任务尾声 beatId 引用唯一数据源） */
  residentMemories: ResidentMemoryIndex;
  stickers: AnyRecord[];
  discoveries: AnyRecord[];
  milestones: AnyRecord[];
  scenes: AnyRecord[];
  pets: AnyRecord[];
  petActions: AnyRecord[];
  fashionThemes: AnyRecord[];
  photoBackgrounds: AnyRecord[];
  words: Map<string, AnyRecord>;
  patterns: Map<string, AnyRecord>;
  economy: AnyRecord;
}

export const MATH_TEMPLATE_IDS = [
  'add20', 'change', 'mul', 'share', 'count', 'add100', 'shape', 'measure', 'compare', 'sub', 'pattern', 'time',
] as const;

export const CASHIER_MATH_TEMPLATE_IDS = ['add20', 'change', 'mul', 'share', 'count', 'add100', 'shape', 'measure'] as const;

export const FLOWER_IDS = ['rose', 'tulip', 'sunflower', 'lily', 'daisy', 'lavender', 'carnation', 'bluebell'] as const;

export const PLAY_QUEST_SCENES: Readonly<Record<string, string>> = {
  sharing: 'bakery',
  bouquet: 'garden',
  sorting: 'home',
  pairs: 'home',
  treasure: 'town',
  puzzle: 'town',
};

export const EVIDENCE_ACTIVITY_IDS = [
  'sorting', 'sharing', 'pairs', 'puzzle', 'treasure', 'bouquet', 'route', 'find', 'clock', 'plates', 'outfit', 'english',
] as const;

export const EVIDENCE_PLAY_MODES: readonly string[] = ['sorting', 'sharing', 'pairs', 'puzzle', 'treasure', 'bouquet', 'route'];

export const OUTCOMES = ['independent', 'hinted', 'skipped'] as const;

export const DIFFICULTY_DIMENSIONS = [
  'math_checkout', 'math_shop', 'english_listen', 'mini_games', 'math_restock',
] as const;

export const isMathTemplateId = (value: unknown): value is (typeof MATH_TEMPLATE_IDS)[number] =>
  typeof value === 'string' && (MATH_TEMPLATE_IDS as readonly string[]).includes(value);

export const isFlowerId = (value: unknown): value is (typeof FLOWER_IDS)[number] =>
  typeof value === 'string' && (FLOWER_IDS as readonly string[]).includes(value);

export const isEvidenceActivityId = (value: unknown): value is (typeof EVIDENCE_ACTIVITY_IDS)[number] =>
  typeof value === 'string' && (EVIDENCE_ACTIVITY_IDS as readonly string[]).includes(value);

export const isOutcomeValue = (value: unknown): value is 'independent' | 'hinted' | 'skipped' =>
  typeof value === 'string' && (OUTCOMES as readonly string[]).includes(value);

export const VIRTUAL_EMPTY_ITEMS: Readonly<Record<string, AnyRecord>> = {
  dress_none: { id: 'dress_none', slot: 'dress', en: 'no dress', zh: '不穿裙子', price: 0, color: 'none', none: true, words: [], tags: [], assetId: 'item.dress_none' },
  top_none: { id: 'top_none', slot: 'top', en: 'no top', zh: '不穿上衣', price: 0, color: 'none', none: true, words: [], tags: [], assetId: 'item.top_none' },
  bottom_none: { id: 'bottom_none', slot: 'bottom', en: 'no bottom', zh: '不穿下装', price: 0, color: 'none', none: true, words: [], tags: [], assetId: 'item.bottom_none' },
  outerwear_none: { id: 'outerwear_none', slot: 'outerwear', en: 'no outerwear', zh: '不穿外套', price: 0, color: 'none', none: true, words: [], tags: [], assetId: 'item.outerwear_none' },
};

const CONTENT_FILES = ['items', 'skills', 'recipes', 'npcs', 'economy', 'scenes', 'quests'] as const;

export interface ContentDirOptions {
  env?: NodeJS.ProcessEnv;
  serverRoot?: string;
  cwd?: string;
}

/**
 * 候选内容目录（直接指向 content/ 目录）：
 * 1. 显式 STATIC_DIR（非 '0'）下的 content/（与 config.ts 一样相对 cwd 解析）；
 * 2. SERVER_ROOT 同级的 game-client/public/content（源码/测试优先读源目录，避免读到旧 dist）；
 * 3. SERVER_ROOT 同级的 game-client/dist/content（发布包只带 game-client/dist 时的线上布局）；
 * 4. cwd 及其上级的 game-client/{public,dist}/content（兼容从不同工作目录启动）。
 * 不完整的目录会被跳过并继续找下一个候选。
 */
export function contentDirectoryCandidates(opts?: ContentDirOptions): string[] {
  const env = opts?.env ?? process.env;
  const serverRoot = opts?.serverRoot ?? SERVER_ROOT;
  const cwd = opts?.cwd ?? process.cwd();
  const candidates: string[] = [];
  const configured = env.STATIC_DIR?.trim();
  if (configured && configured !== '0') candidates.push(resolve(cwd, configured, 'content'));
  candidates.push(
    resolve(serverRoot, '../game-client/public/content'),
    resolve(serverRoot, '../game-client/dist/content'),
  );
  for (const base of [cwd, resolve(cwd, '..')]) {
    candidates.push(resolve(base, 'game-client/public/content'), resolve(base, 'game-client/dist/content'));
  }
  return [...new Set(candidates)];
}

export function resolveContentDirectory(opts?: ContentDirOptions): string {
  const candidates = contentDirectoryCandidates(opts);
  for (const dir of candidates) {
    if (CONTENT_FILES.every((name) => existsSync(resolve(dir, `${name}.json`)))) return dir;
  }
  throw new Error(`无法定位游戏内容目录 content（已检查：${candidates.join(', ')}）`);
}

function readJson(dir: string, name: string): AnyRecord {
  const parsed = JSON.parse(readFileSync(resolve(dir, `${name}.json`), 'utf8')) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`内容文件 ${name}.json 不是对象`);
  return parsed as AnyRecord;
}

let cached: GameContent | undefined;

export function gameContent(): GameContent {
  if (cached) return cached;
  cached = loadGameContentFrom(resolveContentDirectory());
  return cached;
}

export function loadGameContentFrom(dir: string): GameContent {
  const items = readJson(dir, 'items');
  const skills = readJson(dir, 'skills');
  const recipes = readJson(dir, 'recipes');
  const npcs = readJson(dir, 'npcs');
  const economy = readJson(dir, 'economy');
  const scenes = readJson(dir, 'scenes');
  const quests = readJson(dir, 'quests');
  const questTemplates = Array.isArray(quests.templates) ? quests.templates as CatalogEntry[] : [];
  const npcRows = Array.isArray(npcs.npcs) ? (npcs.npcs as AnyRecord[]) : [];
  const npcIds = npcRows.map((item) => String(item.id));
  const residentMemories = buildResidentMemoryIndex(npcRows);
  const questCatalog = buildQuestCatalog<CatalogEntry>(questTemplates, npcIds, { requireStepIds: true, residentMemories });
  const content: GameContent = {
    raw: { items, skills, recipes, npcs, economy, scenes, quests },
    items: new Map<string, AnyRecord>((items.items ?? []).map((item: AnyRecord): [string, AnyRecord] => [String(item.id), item])),
    furniture: new Map<string, AnyRecord>((items.furniture ?? []).map((item: AnyRecord): [string, AnyRecord] => [String(item.id), item])),
    roomThemes: new Map<string, AnyRecord>((items.roomThemes ?? []).map((item: AnyRecord): [string, AnyRecord] => [String(item.id), item])),
    recipes: new Map<string, AnyRecord>((recipes.recipes ?? []).map((item: AnyRecord): [string, AnyRecord] => [String(item.id), item])),
    ingredients: new Map<string, AnyRecord>((recipes.ingredients ?? []).map((item: AnyRecord): [string, AnyRecord] => [String(item.id), item])),
    toppings: Array.isArray(recipes.toppings) ? recipes.toppings.filter((t: unknown): t is string => typeof t === 'string') : [],
    npcs: new Map<string, AnyRecord>((npcs.npcs ?? []).map((item: AnyRecord): [string, AnyRecord] => [String(item.id), item])),
    templates: questCatalog.byId,
    questCatalog,
    residentMemories,
    stickers: Array.isArray(scenes.stickers) ? scenes.stickers : [],
    discoveries: Array.isArray(scenes.discoveries) ? scenes.discoveries : [],
    milestones: Array.isArray(scenes.milestones) ? scenes.milestones : [],
    scenes: Array.isArray(scenes.scenes) ? scenes.scenes : [],
    pets: Array.isArray(scenes.pets) ? scenes.pets : [],
    petActions: Array.isArray(scenes.petActions) ? scenes.petActions : [],
    fashionThemes: Array.isArray(scenes.fashionThemes) ? scenes.fashionThemes : [],
    photoBackgrounds: Array.isArray(scenes.photoBackgrounds) ? scenes.photoBackgrounds : [],
    words: new Map<string, AnyRecord>((skills.words ?? []).map((item: AnyRecord): [string, AnyRecord] => [String(item.id), item])),
    patterns: new Map<string, AnyRecord>((skills.patterns ?? []).map((item: AnyRecord): [string, AnyRecord] => [String(item.id), item])),
    economy,
  };
  return content;
}

export function contentItem(content: GameContent, id: string): AnyRecord | undefined {
  return content.items.get(id) ?? VIRTUAL_EMPTY_ITEMS[id];
}

export function contentPetDef(content: GameContent, kind: string): AnyRecord | undefined {
  return content.pets.find((pet) => pet.id === kind);
}

export function contentPetAction(content: GameContent, id: string): AnyRecord | undefined {
  return content.petActions.find((action) => action.id === id);
}

export function contentFashionTheme(content: GameContent, id: string): AnyRecord | undefined {
  return content.fashionThemes.find((theme) => theme.id === id);
}

export function contentBackground(content: GameContent, id: string): AnyRecord | undefined {
  return content.photoBackgrounds.find((item) => item.id === id);
}

export function contentWord(content: GameContent, id: string): AnyRecord | undefined {
  return content.words.get(id);
}

export function contentPattern(content: GameContent, id: string): AnyRecord | undefined {
  return content.patterns.get(id);
}

export function contentCategoryOf(slot: string): string {
  switch (slot) {
    case 'dress':
      return 'dress';
    case 'top':
      return 'top';
    case 'bottom':
      return 'bottom';
    case 'outerwear':
      return 'outerwear';
    case 'shoes':
    case 'socks':
      return 'shoes';
    case 'gloves':
      return 'gloves';
    case 'petAcc':
      return 'pet';
    case 'lips':
    case 'blush':
    case 'eyeshadow':
      return 'makeup';
    case 'crown':
    case 'bag':
    case 'wings':
    case 'wand':
      return 'accessory';
    default:
      return 'hair';
  }
}

export function contentSceneUnlocked(content: GameContent, sceneId: string, unlocks: readonly string[]): { ok: boolean; hint: string } {
  const scene = content.scenes.find((item) => item.id === sceneId);
  if (!scene) return { ok: false, hint: '还没有开放哦' };
  if (scene.unlock === 'always') return { ok: true, hint: '' };
  return unlocks.includes(scene.unlock)
    ? { ok: true, hint: '' }
    : { ok: false, hint: scene.unlockHint ?? '还没有开放哦' };
}

export function englishSkillIds(content: GameContent, itemId: string): string[] {
  const item = contentItem(content, itemId);
  if (!item) return [];
  const words = Array.isArray(item.words) ? item.words : [];
  return words.filter((word: unknown): word is string => typeof word === 'string').map((word: string) => `en.word.${word}`);
}

export function petActionIds(content: GameContent): string[] {
  return content.petActions.map((action) => String(action.id));
}
