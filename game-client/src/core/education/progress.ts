/**
 * 成长与收集：指标、贴纸、里程碑、场景解锁条件。全部由真实游玩数据推导，不要求连续登录。
 */
import type { Content } from '../content';
import type { FashionTheme, JournalEntry, Look, MilestoneDef, ProgressRecord, SaveData, StickerDef, StickerUnlock } from '../types';

export const METRIC_LABELS: Record<string, string> = {
  cooks: '做过的甜品',
  orders: '完成的订单',
  customersServed: '接待的客人',
  dressChanges: '换装次数',
  photos: '拍过的照片',
  petActions: '照顾宠物',
  bought: '买过的东西',
  placed: '摆放家具',
  wishes: '完成的心愿',
  discoveries: '找到的隐藏星星',
  catwalks: '时装秀',
  rainPlayed: '雨天场景',
  nightPlayed: '夜晚场景',
  harvests: '采摘的鲜花',
  bouquets: '包好的花束',
  englishSets: '英语屋独立完成的组数',
  'activity.sharing': '完成朋友分餐心愿',
  'activity.bouquet': '完成规律花束心愿',
  'activity.sorting': '完成玩具整理挑战',
  'activity.pairs': '完成宠物配对挑战',
  'activity.treasure': '完成寻宝心愿',
  // 43 号 H15 / H20：自由拼图、走路线第一次真实完成也各记一次（贴纸按它解锁，不发额外奖励）
  'activity.puzzle': '完成拼图',
  'activity.route': '带小伙伴走完路线',
};

/** 魔法花园的开放条件：去过美妆间，也去过甜品魔法屋（两种活动都体验过） */
export function gardenReady(visited: Record<string, number>): boolean {
  return (visited.boutique ?? 0) > 0 && (visited.bakery ?? 0) > 0;
}

export function bump(progress: ProgressRecord, key: string, n = 1): void {
  progress.metrics[key] = (progress.metrics[key] ?? 0) + n;
}

export function metricOf(progress: ProgressRecord, key: string): number {
  return progress.metrics[key] ?? 0;
}

export function storyDone(progress: ProgressRecord, templateId: string): boolean {
  return !!progress.storyFlags[`done:${templateId}`];
}

export function recipesKnown(save: SaveData): number {
  return save.inventory.recipes.length;
}

/** 时装秀匹配：身上有多少个槽位命中了主题标签 */
export function fashionMatch(look: Look, theme: FashionTheme, content: Content): { count: number; matched: string[] } {
  const matched: string[] = [];
  for (const [slot, itemId] of Object.entries(look.outfit)) {
    const item = content.item(itemId);
    if (!item || item.none) continue;
    if (item.tags.some((t) => theme.tags.includes(t))) matched.push(`${slot}:${item.zh}`);
  }
  return { count: matched.length, matched };
}

/** 某个主题在当前衣柜里能不能凑出足够的搭配 */
export function fashionReachable(theme: FashionTheme, save: SaveData, content: Content): boolean {
  const bySlot = new Map<string, boolean>();
  for (const id of save.inventory.ownedItems) {
    const item = content.item(id);
    if (!item || item.none || !item.tags.some((t) => theme.tags.includes(t))) continue;
    bySlot.set(item.slot, true);
  }
  return bySlot.size >= theme.need;
}

function sumIndependent(save: SaveData, subject: 'english' | 'math'): number {
  let n = 0;
  for (const [id, stat] of Object.entries(save.learning.skills)) {
    if (id.startsWith(`${subject}.`)) n += stat.independent;
  }
  return n;
}

export function stickerEarned(sticker: StickerDef, save: SaveData, content: Content): boolean {
  const u = sticker.unlock;
  const m = save.progress.metrics;
  switch (u.type) {
    case 'story':
      return storyDone(save.progress, u.id);
    case 'metric':
      return (m[u.id] ?? 0) >= u.count;
    case 'recipes':
      return recipesKnown(save) >= u.count;
    case 'learning':
      return sumIndependent(save, u.subject) >= u.count;
    case 'friends':
      return Object.keys(save.npcs.friendship).length >= u.count;
    case 'friend':
      return (save.npcs.friendship[u.npc] ?? 0) >= u.count;
    case 'petFavorite':
      return save.pet.favoriteFound;
    case 'wishes':
      return (m.wishes ?? 0) >= u.count;
    case 'discoveries': {
      const total = content.raw.scenes.discoveries.length;
      return save.progress.discovered.length >= (u.all ? total : (u.count ?? total));
    }
    case 'route':
      // 路线上的每个地方都真的走进去过（没有传送，只能步行经过门户，先后顺序由地图保证）
      return u.scenes.every((scene) => (save.progress.visited[scene] ?? 0) > 0);
  }
}

/** 这枚贴纸怎么才能得到（中文一句）：贴纸图鉴和星光手机的贴纸 App 共用这一份 */
export function stickerUnlockHint(content: Content, u: StickerUnlock): string {
  switch (u.type) {
    case 'story':
      return `完成故事「${content.templates.get(u.id)?.title ?? u.id}」`;
    case 'metric':
      return `${METRIC_LABELS[u.id] ?? '游玩'}达到 ${u.count} 次`;
    case 'recipes':
      return `学会 ${u.count} 种甜品`;
    case 'learning':
      return `独立完成 ${u.count} 次${u.subject === 'math' ? '数学' : '英语'}练习`;
    case 'friends':
      return `认识全部 ${u.count} 位小镇居民`;
    case 'friend':
      return `和${content.npcs.get(u.npc)?.name ?? '居民'}聊 ${u.count} 次天`;
    case 'petFavorite':
      return '发现小伙伴最喜欢的动作';
    case 'wishes':
      return `完成 ${u.count} 个居民心愿`;
    case 'discoveries':
      return u.all ? '找到全部隐藏星星' : `找到 ${u.count ?? content.raw.scenes.discoveries.length} 颗隐藏星星`;
    case 'route':
      return `自己走一遍这条路线：${u.scenes.map((scene) => content.scene(scene)?.name ?? scene).join(' → ')}`;
  }
}

/** 评估全部贴纸，返回本次新获得的 */
export function evaluateStickers(save: SaveData, content: Content, journal: JournalEntry[]): string[] {
  const fresh: string[] = [];
  for (const sticker of content.raw.scenes.stickers) {
    if (save.progress.stickers.includes(sticker.id)) continue;
    if (stickerEarned(sticker, save, content)) {
      save.progress.stickers.push(sticker.id);
      fresh.push(sticker.id);
      journal.push({ kind: 'sticker', id: sticker.id });
    }
  }
  return fresh;
}

export function milestoneEarned(m: MilestoneDef, save: SaveData): boolean {
  const c = m.condition;
  switch (c.type) {
    case 'always':
      return true;
    case 'story':
      return storyDone(save.progress, c.id);
    case 'wishes':
      return (save.progress.metrics.wishes ?? 0) >= c.count;
    case 'recipes':
      return recipesKnown(save) >= c.count;
  }
}

export function evaluateMilestones(save: SaveData, content: Content, journal: JournalEntry[]): string[] {
  const fresh: string[] = [];
  for (const m of content.raw.scenes.milestones) {
    if (save.progress.milestones.includes(m.id)) continue;
    if (milestoneEarned(m, save)) {
      save.progress.milestones.push(m.id);
      fresh.push(m.id);
      journal.push({ kind: 'milestone', id: m.id });
    }
  }
  return fresh;
}

/** 「即将开放」建筑的解锁条件是否已达成（达成后仍显示为装修中，不误导为孩子做错了什么） */
export function featureUnlocked(id: string, save: SaveData): boolean {
  const visited = save.progress.visited;
  switch (id) {
    case 'petpark':
      return gardenReady(visited);
    case 'party':
      return recipesKnown(save) >= 6 && (save.progress.metrics.wishes ?? 0) >= 3;
    case 'adventure':
      return storyDone(save.progress, 'story_bunny_birthday');
    default:
      return false;
  }
}
