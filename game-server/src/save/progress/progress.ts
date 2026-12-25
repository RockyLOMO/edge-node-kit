/**
 * 进度指标、贴纸与里程碑推导（与 game-client/src/core/education/progress.ts 同口径）。
 */
import type { AnyRecord } from './state.ts';
import type { GameContent } from './content.ts';
import { contentItem } from './content.ts';

export function bump(progress: AnyRecord, key: string, n = 1): void {
  progress.metrics[key] = (Number(progress.metrics[key]) || 0) + n;
}

export function metricOf(progress: AnyRecord, key: string): number {
  return Number(progress.metrics[key]) || 0;
}

export function storyDone(progress: AnyRecord, templateId: string): boolean {
  return !!progress.storyFlags[`done:${templateId}`];
}

export function gardenReady(visited: Record<string, number>): boolean {
  return (Number(visited.boutique) || 0) > 0 && (Number(visited.bakery) || 0) > 0;
}

export function recipesKnown(save: AnyRecord): number {
  return Array.isArray(save.inventory.recipes) ? save.inventory.recipes.length : 0;
}

export function fashionMatchCount(content: GameContent, outfit: Record<string, unknown>, theme: AnyRecord): number {
  let count = 0;
  const tags: string[] = Array.isArray(theme.tags) ? theme.tags : [];
  for (const itemId of Object.values(outfit)) {
    if (typeof itemId !== 'string') continue;
    const item = contentItem(content, itemId);
    if (!item || item.none) continue;
    const itemTags: string[] = Array.isArray(item.tags) ? item.tags : [];
    if (itemTags.some((tag) => tags.includes(tag))) count += 1;
  }
  return count;
}

function sumIndependent(save: AnyRecord, subject: 'english' | 'math'): number {
  let n = 0;
  for (const [id, stat] of Object.entries(save.learning.skills as Record<string, AnyRecord>)) {
    if (id.startsWith(`${subject}.`)) n += Number(stat?.independent) || 0;
  }
  return n;
}

export function stickerEarned(sticker: AnyRecord, save: AnyRecord, content: GameContent): boolean {
  const unlock = sticker?.unlock;
  if (!unlock) return false;
  const metrics = save.progress.metrics as Record<string, number>;
  switch (unlock.type) {
    case 'story':
      return storyDone(save.progress, unlock.id);
    case 'metric':
      return (Number(metrics[unlock.id]) || 0) >= Number(unlock.count);
    case 'recipes':
      return recipesKnown(save) >= Number(unlock.count);
    case 'learning':
      return sumIndependent(save, unlock.subject) >= Number(unlock.count);
    case 'friends':
      return Object.keys(save.npcs.friendship).length >= Number(unlock.count);
    case 'friend':
      return (Number(save.npcs.friendship[unlock.npc]) || 0) >= Number(unlock.count);
    case 'petFavorite':
      return Boolean(save.pet.favoriteFound);
    case 'wishes':
      return (Number(metrics.wishes) || 0) >= Number(unlock.count);
    case 'discoveries': {
      const total = content.discoveries.length;
      const count = unlock.all ? total : Number(unlock.count ?? total);
      return (Array.isArray(save.progress.discovered) ? save.progress.discovered.length : 0) >= count;
    }
    case 'route':
      return Array.isArray(unlock.scenes) && unlock.scenes.every((scene: string) => (Number(save.progress.visited[scene]) || 0) > 0);
    default:
      return false;
  }
}

export function evaluateStickers(save: AnyRecord, content: GameContent): string[] {
  const fresh: string[] = [];
  for (const sticker of content.stickers) {
    if (!sticker || typeof sticker.id !== 'string') continue;
    if (save.progress.stickers.includes(sticker.id)) continue;
    if (stickerEarned(sticker, save, content)) {
      save.progress.stickers.push(sticker.id);
      fresh.push(sticker.id);
    }
  }
  return fresh;
}

export function milestoneEarned(milestone: AnyRecord, save: AnyRecord): boolean {
  const condition = milestone?.condition;
  if (!condition) return false;
  switch (condition.type) {
    case 'always':
      return true;
    case 'story':
      return storyDone(save.progress, condition.id);
    case 'wishes':
      return (Number(save.progress.metrics.wishes) || 0) >= Number(condition.count);
    case 'recipes':
      return recipesKnown(save) >= Number(condition.count);
    default:
      return false;
  }
}

export function evaluateMilestones(save: AnyRecord, content: GameContent): string[] {
  const fresh: string[] = [];
  for (const milestone of content.milestones) {
    if (!milestone || typeof milestone.id !== 'string') continue;
    if (save.progress.milestones.includes(milestone.id)) continue;
    if (milestoneEarned(milestone, save)) {
      save.progress.milestones.push(milestone.id);
      fresh.push(milestone.id);
    }
  }
  return fresh;
}
