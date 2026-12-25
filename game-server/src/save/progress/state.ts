import { randomUUID } from 'node:crypto';
import { normalizePhysicalInventory, type PhysicalInventoryState } from '../../../../shared/inventory/inventory.ts';
import { INVALID_ACTION, INVALID_SAVE, ProgressIntentError } from './errors.ts';

export type AnyRecord = Record<string, any>;

export const isRecord = (value: unknown): value is AnyRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const isString = (value: unknown, min = 1, max = 128): value is string =>
  typeof value === 'string' && value.length >= min && value.length <= max;

export const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function requireString(value: unknown, field: string, max = 128): string {
  if (!isString(value, 1, max)) throw new ProgressIntentError(INVALID_ACTION, `${field} 不合法`);
  return value;
}

export function requireId(value: unknown, field: string, max = 80): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > max) {
    throw new ProgressIntentError(INVALID_ACTION, `${field} 不合法`);
  }
  return value;
}

export function requireInt(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new ProgressIntentError(INVALID_ACTION, `${field} 不合法`);
  }
  return value;
}

export function isOutcome(value: unknown): value is 'independent' | 'hinted' | 'skipped' {
  return value === 'independent' || value === 'hinted' || value === 'skipped';
}

export function isTier(value: unknown): value is 1 | 2 | 3 {
  return value === 1 || value === 2 || value === 3;
}

export function isFlower(value: unknown): value is string {
  return typeof value === 'string' && FLOWER_ID_SET.has(value);
}

export const FLOWER_ID_SET = new Set(['rose', 'tulip', 'sunflower', 'lily', 'daisy', 'lavender', 'carnation', 'bluebell']);

export function assertSaveShape(save: unknown, now: unknown): asserts save is AnyRecord {
  if (!isRecord(save)) throw new ProgressIntentError(INVALID_SAVE, '存档必须是对象');
  if (typeof now !== 'number' || !Number.isFinite(now) || now < 0) {
    throw new ProgressIntentError(INVALID_ACTION, 'now 不合法');
  }
  for (const key of ['profile', 'progress', 'inventory', 'pet', 'npcs', 'learning', 'settings'] as const) {
    if (!isRecord(save[key])) throw new ProgressIntentError(INVALID_SAVE, `存档缺少 ${key}`);
  }
  for (const key of ['rooms', 'quests', 'album'] as const) {
    if (!Array.isArray(save[key])) throw new ProgressIntentError(INVALID_SAVE, `存档 ${key} 必须是数组`);
  }
  if (!isString(save.profile.characterId, 1, 64)) throw new ProgressIntentError(INVALID_SAVE, '存档角色 id 不合法');
  if (!isRecord(save.progress.metrics) || !isRecord(save.progress.storyFlags) || !Array.isArray(save.progress.claimedEventIds)) {
    throw new ProgressIntentError(INVALID_SAVE, '存档进度字段不完整');
  }
  if (!Array.isArray(save.progress.unlocks) || !Array.isArray(save.progress.stickers) || !Array.isArray(save.progress.milestones)) {
    throw new ProgressIntentError(INVALID_SAVE, '存档进度数组不完整');
  }
  if (!Array.isArray(save.progress.discovered) || !isRecord(save.progress.visited)) {
    throw new ProgressIntentError(INVALID_SAVE, '存档探索字段不完整');
  }
  if (!Array.isArray(save.inventory.ownedItems) || !Array.isArray(save.inventory.ownedThemes) || !Array.isArray(save.inventory.furniture)) {
    throw new ProgressIntentError(INVALID_SAVE, '存档库存字段不完整');
  }
  if (!Array.isArray(save.inventory.recipes) || !Array.isArray(save.inventory.presets) || !Array.isArray(save.inventory.customRecipes)) {
    throw new ProgressIntentError(INVALID_SAVE, '存档配方/方案字段不完整');
  }
  if (!isRecord(save.inventory) || typeof save.inventory.coins !== 'number' || !Number.isFinite(save.inventory.coins)) {
    throw new ProgressIntentError(INVALID_SAVE, '存档钱包字段不完整');
  }
  if (!isRecord(save.npcs.friendship) || !isRecord(save.npcs.outfits)) {
    throw new ProgressIntentError(INVALID_SAVE, '存档居民字段不完整');
  }
  if (!isRecord(save.pet) || !Array.isArray(save.pet.firstActions) || !Array.isArray(save.pet.unlockedActions)) {
    throw new ProgressIntentError(INVALID_SAVE, '存档宠物字段不完整');
  }
  if (!isRecord(save.learning.skills) || !isRecord(save.learning.levels) || !isRecord(save.learning.streaks) || !Array.isArray(save.learning.recent)) {
    throw new ProgressIntentError(INVALID_SAVE, '存档学习字段不完整');
  }
}

export function newEntityId(prefix: string, now: number): string {
  return `${prefix}_${Math.max(0, Math.trunc(now)).toString(36)}_${randomUUID().slice(0, 8)}`;
}

export function makeCharacterId(save: AnyRecord): string {
  return String(save.profile.characterId);
}

export function physicalOfSave(save: AnyRecord): PhysicalInventoryState {
  const inv = save.inventory;
  return normalizePhysicalInventory(
    inv.physical,
    makeCharacterId(save),
    inv.pantry,
    inv.treats,
    inv.ownedItems,
  );
}

export function assertCharacterOwned(save: AnyRecord, record: unknown): void {
  if (!isRecord(record)) return;
  if (record.characterId !== undefined && record.characterId !== save.profile.characterId) {
    throw new ProgressIntentError(INVALID_SAVE, '记录不属于当前角色');
  }
}

export function findRoomById(roomKeyValue: string, save: AnyRecord): AnyRecord | undefined {
  return (save.rooms as AnyRecord[]).find((room) => room && room.roomId === roomKeyValue);
}

export function removeOwnKeys(target: AnyRecord, keys: readonly string[]): void {
  for (const key of keys) delete target[key];
}
