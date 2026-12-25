import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Content, AssetManifest } from '../src/core/content';
import { parseContent } from '../src/core/content';
import type { RuleContext, SaveData } from '../src/core/types';
import { applyAction, createNewSave, type NewProfileInput } from '../src/core/rules';
import { physicalOfSave } from '../src/core/inventory/inventory';

export const PUBLIC = fileURLToPath(new URL('../public/', import.meta.url));

export function readJson(path: string): any {
  return JSON.parse(readFileSync(`${PUBLIC}${path}`, 'utf8'));
}

let cached: Content | null = null;
export function loadContent(): Content {
  if (!cached) {
    const manifest = readJson('assets/manifest.json') as AssetManifest;
    cached = parseContent(
      {
        items: readJson('content/items.json'),
        skills: readJson('content/skills.json'),
        recipes: readJson('content/recipes.json'),
        npcs: readJson('content/npcs.json'),
        economy: readJson('content/economy.json'),
        scenes: readJson('content/scenes.json'),
        quests: readJson('content/quests.json'),
      },
      manifest,
    );
  }
  return cached;
}

/** 大小写敏感的文件存在性检查（Windows 文件系统本身不区分大小写，部署到 Linux 后路径大小写出错会 404） */
const directoryNames = new Map<string, Set<string>>();

export function fileExistsCaseSensitive(relative: string): boolean {
  const parts = relative.split('/').filter(Boolean);
  let dir = PUBLIC.replace(/[\\/]$/, '');
  for (let i = 0; i < parts.length; i++) {
    // 每个目录只读一次：清单里有几千个语音文件时，逐个文件都读一遍目录会慢到超时
    let names = directoryNames.get(dir);
    if (!names) {
      names = new Set(existsSync(dir) ? readdirSync(dir) : []);
      directoryNames.set(dir, names);
    }
    if (!names.has(parts[i])) return false;
    if (i < parts.length - 1) dir = `${dir}/${parts[i]}`;
  }
  return true;
}

export const NOW = 1_800_000_000_000;

export function freshSave(content: Content, id = 'char_test', patch: Partial<NewProfileInput> = {}): SaveData {
  const save = createNewSave(
    {
      characterId: id,
      nickname: '测试莓',
      appearance: { skin: 'peach', eyes: 'violet' },
      outfit: { dress: 'dress_pink' },
      themeId: 'strawberry',
      petKind: 'rabbit',
      petName: '棉花糖',
      ...patch,
    },
    content,
    NOW,
  );
  save.inventory.physical = physicalOfSave(save);
  return save;
}

export function apply(save: SaveData, action: Parameters<typeof applyAction>[1], content: Content, now = NOW) {
  const ctx: RuleContext = { now, journal: [] };
  applyAction(save, action, content, ctx);
  return ctx.journal;
}

// 规则单测只验证当前模型的序列化边界，进场、分页和回执由 PlaySession 专项覆盖。
export function reload(save: SaveData, _content: Content): SaveData {
  return JSON.parse(JSON.stringify(save)) as SaveData;
}

export function photoFixture(save: SaveData, background = 'castle') {
  return {
    sceneId: 'boutique',
    createdAt: NOW,
    background,
    expression: 'smile' as const,
    pose: 'stand' as const,
    look: { appearance: { ...save.profile.appearance }, outfit: { ...save.profile.outfit } },
    subjectName: save.profile.nickname,
    stickers: [],
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#ffc2df"/></svg>',
  };
}

/** 重新加载后不再需要校验的深比较辅助 */
export function snapshot(save: SaveData) {
  return JSON.stringify({
    profile: save.profile,
    progress: save.progress,
    inventory: save.inventory,
    rooms: save.rooms,
    pet: save.pet,
    npcs: save.npcs,
    quests: save.quests,
  });
}
