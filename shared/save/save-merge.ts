/**
 * 58 号：存档三方静默自动合并（纯函数）。
 *
 * 输入是同一角色的三份快照：base（双方最后一次共同确认的版本，没有就传 null）、local（本机待上传）、
 * remote（云端最新）。输出合并结果和逐条决策，给客户端自动合并、诊断和测试用。
 *
 * 约定：
 * - 不依赖 DOM、存储、网络和素材内容，浏览器包和 Node 都能直接加载；
 * - 确定性、幂等：同样的输入永远得到同样的输出。没有可信时间时，双方都改过的字段按确定性顺序取远端；
 * - 只有一方改过的字段 100% 保留；字段缺失、显式删除、空值是三种不同的状态；
 * - 权威字段（服务端 preserveAuthoritativeFields 保护的那一份）一律取远端：不相加、不取最大、不按时间覆盖；
 * - 没有共同基线时（旧版本升级上来、从未上传过的本地档）：云端有值的字段以云端为准，只有本机才有的记录保留，
 *   单调 / 可去重的字段照常合并。调用方必须先在本机留一份冲突前快照；
 * - 不认识的新存档结构版本不合并（返回 tooNew）；不认识的字段整组取远端，不默认丢弃。
 */
// 这里只有浏览器包在运行时加载（服务端只做类型检查），按 Vite 的写法用 .js 后缀引用 TS 文件
import { MAX_OWNED_ITEMS, SAVE_SCHEMA_VERSION } from './save-schema.js';
// 55 号 §3.1「禁止多份独立实现」：互斥槽组（dress / top / bottom）的三方合并只有 clothing.ts 里那一份——以前这里另抄了一份，
// mergeSave 走的是抄本、doc55Clothing 测的是正本，两份可以各改各的。clothing.ts 零依赖，这里引它不成环。
import { mergeClothingGroup, type ClothingGroupState } from '../actor/clothing.js';
import {
  SERVER_AUTHORITATIVE_INVENTORY_FIELDS,
  SERVER_LOCAL_INVENTORY_PREF_FIELDS,
  SERVER_LOCAL_PHYSICAL_PREF_FIELDS,
  type ServerAuthoritativeInventoryField,
} from './save-authority.js';
import { migrateHomeGeometryInPlace, readHomeGeometryFlags, type HomeGeometryVersionFlags } from '../home/home-geometry.js';

const CLOTHING_MUTEX_SLOTS = ['dress', 'top', 'bottom'] as const;

/** 权威库存字段，清单在 save-authority.ts（服务端运行时也直接加载那一份） */
export { SERVER_AUTHORITATIVE_INVENTORY_FIELDS };
export type { ServerAuthoritativeInventoryField };

export type MergeGroupId =
  | 'profile.identity'
  | 'profile.appearance'
  | 'profile.outfit'
  | 'profile.scene'
  | 'rooms.environment'
  | 'rooms.furniture'
  | 'rooms.sceneItems'
  | 'rooms.petSpot'
  | 'rooms.layouts'
  | 'rooms.photoWall'
  | 'pet.identity'
  | 'pet.accessory'
  | 'pet.stats'
  | 'pet.actions'
  | 'progress.unlocks'
  | 'progress.flags'
  | 'progress.counters'
  | 'progress.mastery'
  | 'progress.order'
  | 'progress.compat'
  | 'learning.skills'
  | 'learning.history'
  | 'quests'
  | 'npcs'
  | 'garden'
  | 'settings'
  | 'album'
  | 'inventory.authoritative'
  | 'inventory.cosmetic';

export type MergeResolution = 'kept' | 'local' | 'remote' | 'authoritative_remote' | 'fallback_remote' | 'fallback_safe' | 'schema_too_new';

export interface MergeDecision {
  group: MergeGroupId;
  path: string;
  resolution: MergeResolution;
  reason: string;
}

export interface MergeMetadata {
  baseRevision?: number | null;
  localRevision?: number;
  remoteRevision?: number;
  /** 这一组本地 / 远端的修改时间；只有 clockTrusted 时才参与新旧判断 */
  localTimestamp?: number | null;
  remoteTimestamp?: number | null;
  /** 设备时钟是否可信。回拨、超前或缺元数据时为 false：双方都改过的字段按确定性顺序取远端 */
  clockTrusted?: boolean;
}

export interface MergeSaveResult<T = Record<string, unknown>> {
  ok: boolean;
  /** 远端或本地来自客户端不认识的更高存档结构版本：不合并，原样返回远端 */
  tooNew?: boolean;
  merged: T;
  decisions: MergeDecision[];
  /** 合并结果相对远端发生变化的字段组。为空说明本机的改动云端已经有了，不需要再上传 */
  changedGroups: MergeGroupId[];
  /** 双方都改过、只能取一边的字段数 */
  conflictsResolved: number;
  /** 因为不合法而回退的数量：未拥有的穿戴、已不在背包里的摆放、失效的附着点 */
  fallbacks: number;
  remoteRevision: number;
}

// ───────────────────── 基础工具 ─────────────────────

type Save = Record<string, unknown>;
const isRecord = (v: unknown): v is Save => typeof v === 'object' && v !== null && !Array.isArray(v);
const isList = (v: unknown): v is Save[] => Array.isArray(v) && v.every(isRecord);
const pickRecord = (v: unknown): Save => (isRecord(v) ? v : {});
const numOf = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function deepClone<T>(v: T): T {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((item) => deepClone(item)) as unknown as T;
  const out: Save = {};
  for (const [k, val] of Object.entries(v as Save)) {
    if (UNSAFE_KEYS.has(k)) continue;
    out[k] = deepClone(val);
  }
  return out as T;
}

/** 规范化深比较：忽略对象键顺序；undefined 与缺键视为相同，与 null 不同；数组按顺序 */
export function canonicalEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!canonicalEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === 'object') {
    const x = a as Save;
    const y = b as Save;
    for (const k of Object.keys(x)) {
      if (x[k] !== undefined && (!Object.prototype.hasOwnProperty.call(y, k) || !canonicalEqual(x[k], y[k]))) return false;
    }
    for (const k of Object.keys(y)) {
      if (y[k] !== undefined && !Object.prototype.hasOwnProperty.call(x, k)) return false;
    }
    return true;
  }
  return false;
}

/** 稳定的文本摘要（两路 FNV-1a，非加密）：给存储快照里的照片 svg 用，只用于比较 */
export function hashText(text: string): string {
  let a = 0x811c9dc5;
  let b = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ ((c + i) | 0), 0x85ebca6b) >>> 0;
  }
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0');
}

/** 合并用的快照：去掉照片图片二进制，其余原样（svg 还要参与上传和落盘，保留） */
export function toMergeSnapshot<T extends Save>(save: T): T {
  if (!Array.isArray(save.album)) return save;
  return {
    ...save,
    album: save.album.map((photo) => {
      if (!isRecord(photo)) return photo;
      const { png: _png, ...rest } = photo;
      return rest;
    }),
  } as T;
}

/**
 * 存储用的快照（共同基线、冲突备份里云端的那一份）：再去掉照片 svg 大文本，换成内容摘要。
 * 只用于比较，永远不会被写回存档——合并时相册条目的比较本来就不看 svg。
 */
export function toStorageSnapshot<T extends Save>(save: T): T {
  const merged = toMergeSnapshot(save);
  if (!Array.isArray(merged.album)) return merged;
  return {
    ...merged,
    album: merged.album.map((photo) => (isRecord(photo) && typeof photo.svg === 'string' ? { ...photo, svg: `hash:${hashText(photo.svg)}` } : photo)),
  } as T;
}

type Side = 'local' | 'remote';
interface ThreeWay<T> {
  value: T | undefined;
  outcome: 'same' | Side | 'conflict';
  winner?: Side;
  reason: string;
}

/** 双方都改过时取哪一边：只有时钟可信且时间确实不同才按时间，否则服务端版本优先（确定性） */
function pickWinner(meta: MergeMetadata, localTs?: number, remoteTs?: number): Side {
  if (meta.clockTrusted) {
    const lt = localTs ?? meta.localTimestamp;
    const rt = remoteTs ?? meta.remoteTimestamp;
    if (typeof lt === 'number' && typeof rt === 'number' && Number.isFinite(lt) && Number.isFinite(rt) && lt !== rt) return lt > rt ? 'local' : 'remote';
  }
  return 'remote';
}

/**
 * 一个原子值的三方合并。只有一方改过就取那一方；双方都没改取本机的；双方都改过才比较新旧。
 * 本机有、云端没有，且没有共同基线：说不清是本机新增还是云端删除，保留本机（宁可多留一条，不丢用户新内容）。
 */
function threeWay<T>(base: T | undefined, local: T | undefined, remote: T | undefined, meta: MergeMetadata, ts?: [number?, number?]): ThreeWay<T> {
  if (canonicalEqual(local, remote)) return { value: local, outcome: 'same', reason: 'identical' };
  if (local === undefined) {
    if (base !== undefined && canonicalEqual(remote, base)) return { value: undefined, outcome: 'local', reason: 'local_deleted' };
    return { value: remote, outcome: 'remote', reason: base === undefined ? 'remote_only' : 'remote_added' };
  }
  if (remote === undefined) {
    if (base !== undefined) {
      if (canonicalEqual(local, base)) return { value: undefined, outcome: 'remote', reason: 'remote_deleted' };
      const winner = pickWinner(meta, ts?.[0], undefined);
      return { value: winner === 'local' ? local : undefined, outcome: 'conflict', winner, reason: 'remote_deleted_local_modified' };
    }
    return { value: local, outcome: 'local', reason: 'local_only' };
  }
  if (base !== undefined) {
    const localChanged = !canonicalEqual(local, base);
    const remoteChanged = !canonicalEqual(remote, base);
    if (!localChanged || !remoteChanged) {
      return localChanged ? { value: local, outcome: 'local', reason: 'only_local_changed' } : { value: remote, outcome: 'remote', reason: 'only_remote_changed' };
    }
  }
  const winner = pickWinner(meta, ts?.[0], ts?.[1]);
  return { value: winner === 'local' ? local : remote, outcome: 'conflict', winner, reason: base === undefined ? 'no_common_base' : 'both_changed' };
}

interface Ctx {
  meta: MergeMetadata;
  decisions: MergeDecision[];
  conflicts: number;
  fallbacks: number;
}

const note = (ctx: Ctx, group: MergeGroupId, path: string, resolution: MergeResolution, reason: string): void => {
  ctx.decisions.push({ group, path, resolution, reason });
};

function mergeValue<T>(ctx: Ctx, group: MergeGroupId, path: string, base: T | undefined, local: T | undefined, remote: T | undefined, ts?: [number?, number?]): T | undefined {
  const r = threeWay(base, local, remote, ctx.meta, ts);
  if (r.outcome === 'conflict') {
    ctx.conflicts++;
    note(ctx, group, path, r.winner!, r.reason);
  } else if (r.outcome === 'remote') {
    note(ctx, group, path, 'remote', r.reason);
  } else if (r.reason !== 'identical') {
    note(ctx, group, path, 'local', r.reason);
  }
  return deepClone(r.value);
}

/** 权威字段：一律取远端 */
function takeRemote<T>(ctx: Ctx, group: MergeGroupId, path: string, local: T | undefined, remote: T | undefined, reason: string): T | undefined {
  if (!canonicalEqual(local, remote)) note(ctx, group, path, 'authoritative_remote', reason);
  return deepClone(remote);
}

/** 每个键独立三方合并的字典：缺键就是「没有 / 已删除」 */
function mergeDict(ctx: Ctx, group: MergeGroupId, path: string, base: unknown, local: unknown, remote: unknown): Save {
  const b = pickRecord(base);
  const l = pickRecord(local);
  const r = pickRecord(remote);
  const has = (o: Save, k: string) => Object.prototype.hasOwnProperty.call(o, k);
  const out: Save = {};
  for (const k of new Set([...Object.keys(r), ...Object.keys(l), ...Object.keys(b)])) {
    const v = mergeValue(ctx, group, `${path}.${k}`, has(b, k) ? b[k] : undefined, has(l, k) ? l[k] : undefined, has(r, k) ? r[k] : undefined);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/** 布尔标记字典（剧情标记、居民标记）：缺键等同 false，结果里只留 true */
function mergeFlags(ctx: Ctx, group: MergeGroupId, path: string, base: unknown, local: unknown, remote: unknown): Record<string, true> {
  const b = pickRecord(base);
  const l = pickRecord(local);
  const r = pickRecord(remote);
  const out: Record<string, true> = {};
  for (const k of new Set([...Object.keys(r), ...Object.keys(l), ...Object.keys(b)])) {
    if (mergeValue(ctx, group, `${path}.${k}`, Boolean(b[k]), Boolean(l[k]), Boolean(r[k])) === true) out[k] = true;
  }
  return out;
}

/** 单调计数字典：每个键取双方较大的那个，绝不相加（同一次成就在两台设备上各记一次时不会翻倍） */
function maxDict(ctx: Ctx, group: MergeGroupId, path: string, local: unknown, remote: unknown): Record<string, number> {
  const l = pickRecord(local);
  const r = pickRecord(remote);
  const out: Record<string, number> = {};
  let localAhead = false;
  for (const k of new Set([...Object.keys(r), ...Object.keys(l)])) {
    const lv = numOf(l[k]) ?? 0;
    const rv = numOf(r[k]) ?? 0;
    out[k] = Math.max(lv, rv);
    if (lv > rv) localAhead = true;
  }
  if (localAhead) note(ctx, group, path, 'local', 'monotonic_max');
  return out;
}

function unionStrings(a: unknown, b: unknown, max: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const list of [a, b]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item !== 'string' || seen.has(item)) continue;
      seen.add(item);
      out.push(item);
      if (out.length >= max) return out;
    }
  }
  return out;
}

/**
 * 按唯一键合并一组记录（家具、照片、任务……）。每条记录是一个原子组：
 * - 一方新增、另一方没有：保留；
 * - 一方删掉、另一方没动：保持删除，不复活；
 * - 一方删掉、另一方改过，或者双方都改过：没有可信时间就取远端；
 * - timeKey 指出记录里真实的发生时间（placedAt、createdAt），时钟可信时才用它判断新旧。
 * 远端已有的记录排在前面并保持远端顺序，本机新增的接在后面：布局撞车时，加载期的最小迁移会挪动后到的本机摆放。
 */
function mergeKeyed<T extends Save>(
  ctx: Ctx,
  group: MergeGroupId,
  path: string,
  keyOf: (item: Save) => string,
  base: unknown,
  local: unknown,
  remote: unknown,
  options: { timeKey?: string; compare?: (item: T) => unknown; chooseBoth?: (base: T | undefined, local: T, remote: T, id: string) => T } = {},
): T[] {
  const toMap = (list: unknown) => {
    const map = new Map<string, T>();
    for (const item of isList(list) ? list : []) {
      const key = keyOf(item);
      if (key && !map.has(key)) map.set(key, item as T);
    }
    return map;
  };
  const b = toMap(base);
  const l = toMap(local);
  const r = toMap(remote);
  const eq = options.compare ? (x: T, y: T) => canonicalEqual(options.compare!(x), options.compare!(y)) : (x: T, y: T) => canonicalEqual(x, y);
  const time = options.timeKey ? (item: T) => numOf(item[options.timeKey!]) : undefined;
  const pick = (bv: T | undefined, lv: T | undefined, rv: T | undefined, id: string): T | undefined => {
    const where = `${path}[${id}]`;
    if (lv && rv) {
      if (eq(lv, rv)) return lv;
      if (options.chooseBoth) return options.chooseBoth(bv, lv, rv, id);
      if (bv) {
        const localChanged = !eq(lv, bv);
        const remoteChanged = !eq(rv, bv);
        if (localChanged && !remoteChanged) {
          note(ctx, group, where, 'local', 'only_local_changed');
          return lv;
        }
        if (remoteChanged && !localChanged) {
          note(ctx, group, where, 'remote', 'only_remote_changed');
          return rv;
        }
        if (!localChanged) return lv;
      }
      const winner = pickWinner(ctx.meta, time?.(lv), time?.(rv));
      ctx.conflicts++;
      note(ctx, group, where, winner, bv ? 'both_changed' : 'no_common_base');
      return winner === 'local' ? lv : rv;
    }
    if (lv) {
      if (!bv) {
        note(ctx, group, where, 'local', 'local_only');
        return lv;
      }
      if (eq(lv, bv)) {
        note(ctx, group, where, 'remote', 'remote_deleted');
        return undefined;
      }
      const winner = pickWinner(ctx.meta, time?.(lv), undefined);
      ctx.conflicts++;
      note(ctx, group, where, winner, 'remote_deleted_local_modified');
      return winner === 'local' ? lv : undefined;
    }
    if (rv) {
      if (!bv) {
        note(ctx, group, where, 'remote', 'remote_only');
        return rv;
      }
      if (eq(rv, bv)) {
        note(ctx, group, where, 'local', 'local_deleted');
        return undefined;
      }
      const winner = pickWinner(ctx.meta, undefined, time?.(rv));
      ctx.conflicts++;
      note(ctx, group, where, winner, 'local_deleted_remote_modified');
      return winner === 'remote' ? rv : undefined;
    }
    return undefined;
  };
  const out: T[] = [];
  for (const [id, rv] of r) {
    const v = pick(b.get(id), l.get(id), rv, id);
    if (v) out.push(deepClone(v));
  }
  for (const [id, lv] of l) {
    if (r.has(id)) continue;
    const v = pick(b.get(id), lv, undefined, id);
    if (v) out.push(deepClone(v));
  }
  return out;
}

/**「没穿 / 没戴」的物品 id（bag_none、petacc_none……）不需要所有权 */
const isNoneId = (id: unknown): boolean => typeof id === 'string' && /(^|_)none$/.test(id);

// ───────────────────── 分组（diffGroups 和合并共用同一份划分） ─────────────────────

const roomsOf = (save: Save): Save[] => (isList(save.rooms) ? save.rooms : []);
const profileOf = (save: Save) => pickRecord(save.profile);
const petOf = (save: Save) => pickRecord(save.pet);
const progressOf = (save: Save) => pickRecord(save.progress);
const learningOf = (save: Save) => pickRecord(save.learning);
const inventoryOf = (save: Save) => pickRecord(save.inventory);
const physicalOf = (inv: Save) => pickRecord(inv.physical);
const without = <T extends Save>(obj: T, keys: readonly string[]): Save => Object.fromEntries(Object.entries(obj).filter(([k]) => !keys.includes(k)));
/** physical 里允许客户端更新的纯本地偏好，不属于权威部分（66 号：kitchenV1 / 托盘栈 / dishLook 都在权威部分） */
const authoritativePhysical = (inv: Save) => without(physicalOf(inv), [...SERVER_LOCAL_PHYSICAL_PREF_FIELDS]);
/** 非权威库存偏好：kitchenWorkPrefs（作品名称/隐藏）与星星/食谱等一起走本地偏好合并，不进入 inventory.authoritative */
const COSMETIC_INVENTORY_KEYS = ['stars', 'recipes', 'presets', 'customRecipes', 'recentOutfitItems', ...SERVER_LOCAL_INVENTORY_PREF_FIELDS] as const;
const ROOM_PARTS = ['furniture', 'sceneItems', 'petSpot', 'layouts', 'photoWall'] as const;

export const MERGE_GROUPS: Record<MergeGroupId, (save: Save) => unknown> = {
  'profile.identity': (s) => without(profileOf(s), ['appearance', 'outfit', 'lastScene', 'revision', 'updatedAt']),
  'profile.appearance': (s) => pickRecord(profileOf(s).appearance),
  'profile.outfit': (s) => pickRecord(profileOf(s).outfit),
  'profile.scene': (s) => profileOf(s).lastScene,
  'rooms.environment': (s) => roomsOf(s).map((r) => without(r, ROOM_PARTS)),
  'rooms.furniture': (s) => roomsOf(s).map((r) => [r.roomId, r.furniture]),
  'rooms.sceneItems': (s) => roomsOf(s).map((r) => [r.roomId, r.sceneItems]),
  'rooms.petSpot': (s) => roomsOf(s).map((r) => [r.roomId, r.petSpot]),
  'rooms.layouts': (s) => roomsOf(s).map((r) => [r.roomId, r.layouts]),
  'rooms.photoWall': (s) => roomsOf(s).map((r) => [r.roomId, r.photoWall]),
  'pet.identity': (s) => without(petOf(s), ['accessory', 'affinity', 'mood', 'firstActions', 'unlockedActions', 'favoriteFound', 'sleeping']),
  'pet.accessory': (s) => petOf(s).accessory,
  'pet.stats': (s) => ({ affinity: petOf(s).affinity, mood: petOf(s).mood }),
  'pet.actions': (s) => {
    const { firstActions, unlockedActions, favoriteFound, sleeping } = petOf(s);
    return { firstActions, unlockedActions, favoriteFound, sleeping };
  },
  'progress.unlocks': (s) => {
    const { unlocks, milestones, stickers, discovered, claimedEventIds } = progressOf(s);
    return { unlocks, milestones, stickers, discovered, claimedEventIds };
  },
  'progress.flags': (s) => progressOf(s).storyFlags,
  'progress.counters': (s) => {
    const { visited, metrics, wishCursor } = progressOf(s);
    return { visited, metrics, wishCursor };
  },
  'progress.mastery': (s) => progressOf(s).mastery,
  'progress.order': (s) => {
    const { activeOrder, recentOrderSignatures } = progressOf(s);
    return { activeOrder, recentOrderSignatures };
  },
  'progress.compat': (s) => progressOf(s).compat,
  'learning.skills': (s) => {
    const { skills, levels, streaks } = learningOf(s);
    return { skills, levels, streaks };
  },
  'learning.history': (s) => {
    const { recent, evidence } = learningOf(s);
    return { recent, evidence };
  },
  // 照片条目比较时忽略 svg：它只是 look / 贴纸的渲染快照，跟着所属记录走
  album: (s) => (isList(s.album) ? s.album.map((p) => without(p, ['svg'])) : s.album),
  quests: (s) => s.quests,
  npcs: (s) => s.npcs,
  garden: (s) => s.garden,
  settings: (s) => pickRecord(s.settings),
  'inventory.authoritative': (s) => {
    const inv = inventoryOf(s);
    return { coins: inv.coins, wallet: inv.wallet, physical: authoritativePhysical(inv), ...without(inv, ['coins', 'wallet', 'physical', ...COSMETIC_INVENTORY_KEYS, 'characterId']) };
  },
  'inventory.cosmetic': (s) => Object.fromEntries(COSMETIC_INVENTORY_KEYS.map((k) => [k, inventoryOf(s)[k]])),
};

/** 两份快照在哪些字段组上不同。profile.revision / updatedAt 是元数据，不参与比较 */
export function diffGroups(a: Save, b: Save): MergeGroupId[] {
  const out: MergeGroupId[] = [];
  for (const [group, read] of Object.entries(MERGE_GROUPS) as Array<[MergeGroupId, (save: Save) => unknown]>) {
    if (!canonicalEqual(read(a), read(b))) out.push(group);
  }
  return out;
}

// ───────────────────── 合并 ─────────────────────

const QUEST_STATUS_RANK: Record<string, number> = { active: 1, skipped: 2, completed: 3, claimed: 4 };

export function mergeSave<T extends Save>(base: T | null, local: T, remote: T, metadata: MergeMetadata = {}): MergeSaveResult<T> {
  const remoteRevision = metadata.remoteRevision ?? 0;
  const rawLocal = local as unknown as Save;
  const rawRemote = remote as unknown as Save;
  const schemaOf = (s: Save) => numOf(profileOf(s).schemaVersion) ?? SAVE_SCHEMA_VERSION;
  if (schemaOf(rawRemote) > SAVE_SCHEMA_VERSION || schemaOf(rawLocal) > SAVE_SCHEMA_VERSION) {
    return {
      ok: false,
      tooNew: true,
      merged: deepClone(remote),
      decisions: [{ group: 'profile.identity', path: 'profile.schemaVersion', resolution: 'schema_too_new', reason: 'newer_schema_not_understood' }],
      changedGroups: [],
      conflictsResolved: 0,
      fallbacks: 0,
      remoteRevision,
    };
  }

  // 62 号：跨设备合并前先将三方快照的小屋几何版本对齐到共同最高版本（v2 / v3 各自判定），
  // 避免「一端升级几何 + 另一端在旧几何中编辑」被误判为双方同时修改而丢掉偏移或产生混合坐标。
  const rawBase = base as unknown as Save | null;
  const baseGeo = readHomeGeometryFlags(rawBase);
  const localGeo = readHomeGeometryFlags(rawLocal);
  const remoteGeo = readHomeGeometryFlags(rawRemote);
  const targetGeo: HomeGeometryVersionFlags = {
    v2: baseGeo.v2 || localGeo.v2 || remoteGeo.v2,
    v3: baseGeo.v3 || localGeo.v3 || remoteGeo.v3,
  };
  const sharedCharId = [rawRemote, rawLocal, rawBase]
    .map((s) => (s ? profileOf(s).characterId : undefined))
    .find((id): id is string => typeof id === 'string' && id.length > 0);
  const alignGeometry = (snap: Save, current: HomeGeometryVersionFlags): Save => {
    if (!((targetGeo.v2 && !current.v2) || (targetGeo.v3 && !current.v3))) return snap;
    const cloned = deepClone(snap);
    return migrateHomeGeometryInPlace(cloned, targetGeo, sharedCharId) ? cloned : snap;
  };
  const L = alignGeometry(rawLocal, localGeo);
  const R = alignGeometry(rawRemote, remoteGeo);
  // 没有共同基线时 B 是空对象：所有 base 查找自然得到 undefined
  const B = rawBase ? alignGeometry(rawBase, baseGeo) : ({} as Save);

  const ctx: Ctx = { meta: metadata, decisions: [], conflicts: 0, fallbacks: 0 };
  const mv = <V>(group: MergeGroupId, path: string, b: V | undefined, l: V | undefined, r: V | undefined): V | undefined => mergeValue(ctx, group, path, b, l, r);

  // 1. 库存：权威字段整份取远端
  const lInv = inventoryOf(L);
  const rInv = inventoryOf(R);
  const bInv = inventoryOf(B);
  const inv: Save = deepClone(rInv);
  inv.coins = takeRemote(ctx, 'inventory.authoritative', 'inventory.coins', lInv.coins, rInv.coins, 'server_authoritative');
  inv.wallet = takeRemote(ctx, 'inventory.authoritative', 'inventory.wallet', lInv.wallet, rInv.wallet, 'server_authoritative');
  for (const key of SERVER_AUTHORITATIVE_INVENTORY_FIELDS) {
    if (key === 'physical') continue;
    // 云端这份还没有该字段（更旧的存档）时服务端也不会拦，沿用本机的
    inv[key] = key in rInv ? takeRemote(ctx, 'inventory.authoritative', `inventory.${key}`, lInv[key], rInv[key], 'server_authoritative') : deepClone(lInv[key]);
  }
  if (isRecord(rInv.physical)) {
    const lPhys = physicalOf(lInv);
    const bPhys = physicalOf(bInv);
    takeRemote(ctx, 'inventory.authoritative', 'inventory.physical', authoritativePhysical(lInv), authoritativePhysical(rInv), 'server_authoritative');
    const mergedPhysical: Save = {
      ...deepClone(rInv.physical),
      selectedRecipeKey: lPhys.selectedRecipeKey ?? rInv.physical.selectedRecipeKey ?? null,
      firstUseGuidesDone: unionStrings(rInv.physical.firstUseGuidesDone, lPhys.firstUseGuidesDone, 32),
    };
    // 66 号 §6.1：云端是更旧的结构、双方共同基线也没有 kitchenV1 时，不用缺省抹掉本机新增的厨房状态
    if (
      !Object.hasOwn(rInv.physical, 'kitchenV1') &&
      !Object.hasOwn(bPhys, 'kitchenV1') &&
      Object.hasOwn(lPhys, 'kitchenV1')
    ) {
      mergedPhysical.kitchenV1 = deepClone(lPhys.kitchenV1);
      note(ctx, 'inventory.authoritative', 'inventory.physical.kitchenV1', 'local', 'remote_legacy_missing_kitchen');
    }
    inv.physical = mergedPhysical;
  } else if (isRecord(lInv.physical)) {
    // 云端整份 physical 缺失（很旧的快照）：本机有厨房状态且基线也没有时保留，不让旧快照合并抹掉厨房资产
    const lPhys = lInv.physical;
    const bPhys = physicalOf(bInv);
    if (!Object.hasOwn(bPhys, 'kitchenV1') && Object.hasOwn(lPhys, 'kitchenV1')) {
      inv.physical = {
        ...deepClone(lPhys),
        selectedRecipeKey: lPhys.selectedRecipeKey ?? null,
        firstUseGuidesDone: unionStrings([], lPhys.firstUseGuidesDone, 32),
      };
      note(ctx, 'inventory.authoritative', 'inventory.physical', 'local', 'remote_legacy_missing_physical');
    }
  }
  inv.stars = mv('inventory.cosmetic', 'inventory.stars', bInv.stars, lInv.stars, rInv.stars);
  inv.recipes = unionStrings(rInv.recipes, lInv.recipes, 50);
  inv.presets = mergeKeyed(ctx, 'inventory.cosmetic', 'inventory.presets', (i) => String(i.id), bInv.presets, lInv.presets, rInv.presets).slice(0, 20);
  inv.customRecipes = mergeKeyed(ctx, 'inventory.cosmetic', 'inventory.customRecipes', (i) => String(i.id), bInv.customRecipes, lInv.customRecipes, rInv.customRecipes, { timeKey: 'createdAt' }).slice(0, 30);
  if (lInv.recentOutfitItems !== undefined || rInv.recentOutfitItems !== undefined) inv.recentOutfitItems = unionStrings(rInv.recentOutfitItems, lInv.recentOutfitItems, 12);
  // 66 号 §6.1：作品名称/隐藏是非权威本地偏好，按 workId 逐条三方合并，最多 30 条；缺字段不使旧档失效
  if (bInv.kitchenWorkPrefs !== undefined || lInv.kitchenWorkPrefs !== undefined || rInv.kitchenWorkPrefs !== undefined) {
    const prefs = mergeDict(ctx, 'inventory.cosmetic', 'inventory.kitchenWorkPrefs', bInv.kitchenWorkPrefs, lInv.kitchenWorkPrefs, rInv.kitchenWorkPrefs);
    const keys = Object.keys(prefs).slice(0, 30);
    if (keys.length) inv.kitchenWorkPrefs = Object.fromEntries(keys.map((key) => [key, prefs[key]]));
    else if (Object.hasOwn(rInv, 'kitchenWorkPrefs')) inv.kitchenWorkPrefs = {};
    else delete inv.kitchenWorkPrefs;
  }

  const ownedItems = new Set(unionStrings(rInv.ownedItems, [], MAX_OWNED_ITEMS));
  const ownedThemes = new Set(unionStrings(rInv.ownedThemes, [], 100));
  const ownedFurniture = new Set((isList(rInv.furniture) ? rInv.furniture : []).map((f) => String(f.instanceId)));

  // 2. 角色：姓名 / 主题 / 场景三方；眼睛、发型发色是美容服务的权威外观
  const lProfile = profileOf(L);
  const rProfile = profileOf(R);
  const bProfile = profileOf(B);
  const profile: Save = deepClone(rProfile);
  profile.nickname = mv('profile.identity', 'profile.nickname', bProfile.nickname, lProfile.nickname, rProfile.nickname);
  const themeId = mv('profile.identity', 'profile.themeId', bProfile.themeId, lProfile.themeId, rProfile.themeId);
  if (ownedThemes.size > 0 && themeId !== undefined && !ownedThemes.has(String(themeId))) {
    // 主题所有权是权威的：本机选了云端没有的主题就退回云端那个
    ctx.fallbacks++;
    note(ctx, 'profile.identity', 'profile.themeId', 'fallback_remote', 'unowned_theme');
    profile.themeId = rProfile.themeId;
  } else {
    profile.themeId = themeId;
  }
  profile.tutorialDone = Boolean(lProfile.tutorialDone) || Boolean(rProfile.tutorialDone);
  if (profile.tutorialDone !== Boolean(rProfile.tutorialDone)) note(ctx, 'profile.identity', 'profile.tutorialDone', 'local', 'monotonic_true');
  const createdAt = [numOf(lProfile.createdAt), numOf(rProfile.createdAt)].filter((v): v is number => v !== undefined);
  if (createdAt.length) profile.createdAt = Math.min(...createdAt);
  profile.lastScene = mv('profile.scene', 'profile.lastScene', bProfile.lastScene, lProfile.lastScene, rProfile.lastScene);
  profile.schemaVersion = Math.max(schemaOf(L), schemaOf(R));
  // 本地版本号可能已经走在云端前面（上传途中又有新改动）：取大的再前进一位，不让本地 revision 倒退
  profile.revision = Math.max(numOf(lProfile.revision) ?? 0, numOf(rProfile.revision) ?? 0) + 1;
  profile.updatedAt = Math.max(numOf(lProfile.updatedAt) ?? 0, numOf(rProfile.updatedAt) ?? 0);

  const lApp = pickRecord(lProfile.appearance);
  const rApp = pickRecord(rProfile.appearance);
  const bApp = pickRecord(bProfile.appearance);
  const appearance: Save = {};
  for (const k of new Set([...Object.keys(rApp), ...Object.keys(lApp)])) {
    appearance[k] =
      k === 'eyes'
        ? takeRemote(ctx, 'profile.appearance', 'profile.appearance.eyes', lApp[k], rApp[k], 'server_authoritative')
        : mv('profile.appearance', `profile.appearance.${k}`, bApp[k], lApp[k], rApp[k]);
  }
  profile.appearance = appearance;

  const lOut = pickRecord(lProfile.outfit);
  const rOut = pickRecord(rProfile.outfit);
  const bOut = pickRecord(bProfile.outfit);
  const outfit: Save = {};
  const MUTEX_SET = new Set<string>(CLOTHING_MUTEX_SLOTS);
  const pickClothingGroup = (o: Save): ClothingGroupState => ({
    ...(typeof o.dress === 'string' ? { dress: o.dress } : {}),
    ...(typeof o.top === 'string' ? { top: o.top } : {}),
    ...(typeof o.bottom === 'string' ? { bottom: o.bottom } : {}),
  });
  const hasMutexKeys = CLOTHING_MUTEX_SLOTS.some((k) => k in lOut || k in rOut);
  if (hasMutexKeys) {
    const groupRes = mergeClothingGroup(
      base ? pickClothingGroup(bOut) : null,
      pickClothingGroup(lOut),
      pickClothingGroup(rOut),
      () => pickWinner(ctx.meta),
    );
    if (groupRes.outcome === 'conflict') {
      ctx.conflicts++;
      note(ctx, 'profile.outfit', 'profile.outfit.clothingGroup', groupRes.winner!, groupRes.reason);
    } else if (groupRes.outcome === 'remote') {
      note(ctx, 'profile.outfit', 'profile.outfit.clothingGroup', 'remote', groupRes.reason);
    } else if (groupRes.reason !== 'identical') {
      note(ctx, 'profile.outfit', 'profile.outfit.clothingGroup', 'local', groupRes.reason);
    }
    const chosenGroup = groupRes.value;
    const unownedInGroup =
      ownedItems.size > 0 &&
      CLOTHING_MUTEX_SLOTS.some((k) => {
        const val = chosenGroup[k];
        return val !== undefined && !isNoneId(val) && !ownedItems.has(String(val)) && !canonicalEqual(val, rOut[k]);
      });
    if (unownedInGroup) {
      ctx.fallbacks++;
      note(ctx, 'profile.outfit', 'profile.outfit.clothingGroup', 'fallback_remote', 'unowned_outfit');
      for (const k of CLOTHING_MUTEX_SLOTS) {
        if (k in rOut) outfit[k] = deepClone(rOut[k]);
      }
    } else {
      for (const k of CLOTHING_MUTEX_SLOTS) {
        if (chosenGroup[k] !== undefined) outfit[k] = chosenGroup[k];
      }
    }
  }
  for (const k of new Set([...Object.keys(rOut), ...Object.keys(lOut)])) {
    if (MUTEX_SET.has(k)) continue;
    if (k === 'hairStyle' || k === 'hairColor' || k === 'bag' || k === 'wand') {
      // 发型发色是美容服务外观；包和手持魔杖是真实装备（权威 physical）在造型上的镜像，加载时也会按 physical 重新同步
      outfit[k] = takeRemote(ctx, 'profile.outfit', `profile.outfit.${k}`, lOut[k], rOut[k], k === 'bag' || k === 'wand' ? 'mirror_of_authoritative_equipment' : 'server_authoritative');
      continue;
    }
    let value = mv('profile.outfit', `profile.outfit.${k}`, bOut[k], lOut[k], rOut[k]);
    if (ownedItems.size > 0 && !isNoneId(value) && value !== undefined && !ownedItems.has(String(value)) && !canonicalEqual(value, rOut[k])) {
      // 穿戴必须和权威库存一致：本机穿的这一件云端并不拥有，退回云端这一格
      ctx.fallbacks++;
      note(ctx, 'profile.outfit', `profile.outfit.${k}`, 'fallback_remote', 'unowned_outfit');
      value = deepClone(rOut[k]);
    }
    outfit[k] = value;
  }
  profile.outfit = outfit;

  // 3. 相册：按 photoId，照片条目是原子组
  const album = mergeKeyed(ctx, 'album', 'album', (p) => String(p.photoId), B.album, L.album, R.album, { timeKey: 'createdAt', compare: (p) => without(p, ['svg']) });
  const photoIds = new Set(album.map((p) => String(p.photoId)));

  // 4. 房间：房间是结构性的，按 roomId 取并集（标准房间缺了加载时也会补回来），房间内各组分别合并
  const lRooms = roomsOf(L);
  const rRooms = roomsOf(R);
  const bRooms = roomsOf(B);
  const roomOf = (rooms: Save[], id: unknown) => rooms.find((r) => r.roomId === id);
  const roomIds = [...new Set([...rRooms, ...lRooms].map((r) => String(r.roomId)))];
  const handHeld = (item: Save) => isRecord(item.location) && item.location.kind === 'hand';
  const remoteHands = physicalOf(rInv).hands;
  const rooms: Save[] = roomIds.map((id) => {
    const lr = roomOf(lRooms, id);
    const rr = roomOf(rRooms, id);
    if (!lr || !rr) {
      note(ctx, 'rooms.environment', `rooms[${id}]`, lr ? 'local' : 'remote', 'room_only_on_one_side');
      return deepClone((lr ?? rr) as Save);
    }
    const br = roomOf(bRooms, id);
    const out: Save = deepClone(rr);
    for (const k of Object.keys(lr)) if (!(k in rr)) out[k] = deepClone(lr[k]); // 只有本机才有的字段原样带上

    const roomTheme = mv('rooms.environment', `rooms[${id}].themeId`, br?.themeId, lr.themeId, rr.themeId);
    if (ownedThemes.size > 0 && roomTheme !== undefined && !ownedThemes.has(String(roomTheme))) {
      ctx.fallbacks++;
      note(ctx, 'rooms.environment', `rooms[${id}].themeId`, 'fallback_remote', 'unowned_theme');
      out.themeId = rr.themeId;
    } else {
      out.themeId = roomTheme;
    }
    if ('curtainsOpen' in lr || 'curtainsOpen' in rr) out.curtainsOpen = mv('rooms.environment', `rooms[${id}].curtainsOpen`, br?.curtainsOpen, lr.curtainsOpen, rr.curtainsOpen);
    out.ambience = mv('rooms.environment', `rooms[${id}].ambience`, br?.ambience, lr.ambience, rr.ambience);
    for (const dictKey of ['zoneThemes', 'zoneStates'] as const) {
      if (dictKey in lr || dictKey in rr) {
        const dict = mergeDict(ctx, 'rooms.environment', `rooms[${id}].${dictKey}`, br?.[dictKey], lr[dictKey], rr[dictKey]);
        if (Object.keys(dict).length) out[dictKey] = dict;
        else delete out[dictKey];
      }
    }

    // 家具摆放：按实例三方。摆放的实例必须还在权威背包里，否则加载时会被当成新拥有的家具补进背包
    let furniture = mergeKeyed(ctx, 'rooms.furniture', `rooms[${id}].furniture`, (f) => String(f.instanceId), br?.furniture, lr.furniture, rr.furniture, { timeKey: 'placedAt' });
    if (ownedFurniture.size > 0) {
      const kept = furniture.filter((f) => ownedFurniture.has(String(f.instanceId)));
      if (kept.length !== furniture.length) {
        ctx.fallbacks += furniture.length - kept.length;
        note(ctx, 'rooms.furniture', `rooms[${id}].furniture`, 'fallback_safe', 'placed_instance_not_owned_removed');
      }
      furniture = kept;
    }
    out.furniture = furniture;

    // 小物品：在手里（或云端权威的手槽引用着）的跟随云端；其余按实例三方
    if ('sceneItems' in lr || 'sceneItems' in rr) {
      const lItems = isList(lr.sceneItems) ? lr.sceneItems : [];
      const rItems = isList(rr.sceneItems) ? rr.sceneItems : [];
      const handIds = new Set([
        ...(isRecord(remoteHands) ? Object.values(remoteHands).map((h) => (isRecord(h) && h.kind === 'scene_item' ? String(h.instanceId) : '')) : []),
        ...lItems.filter(handHeld).map((i) => String(i.instanceId)),
        ...rItems.filter(handHeld).map((i) => String(i.instanceId)),
      ].filter(Boolean));
      const remoteItem = new Map(rItems.map((i) => [String(i.instanceId), i]));
      // floor 的 zoneId 是由 x 坐标推导出来的派生字段：几何版本迁移后重载会按新坐标重算 zoneId，
      // 比较时忽略它，避免仅因迁移补齐/更新 zoneId 就被误判为双方同时改动。
      const compareSceneItem = (item: Save): Save => {
        if (!isRecord(item.location) || item.location.kind !== 'floor' || !('zoneId' in item.location)) return item;
        return { ...item, location: without(item.location, ['zoneId']) };
      };
      out.sceneItems = mergeKeyed(ctx, 'rooms.sceneItems', `rooms[${id}].sceneItems`, (i) => String(i.instanceId), br?.sceneItems, lr.sceneItems, rr.sceneItems, { compare: compareSceneItem }).map((item) => {
        const ri = remoteItem.get(String(item.instanceId));
        if (ri && handIds.has(String(item.instanceId)) && !canonicalEqual(item, ri)) {
          note(ctx, 'rooms.sceneItems', `rooms[${id}].sceneItems[${String(item.instanceId)}]`, 'authoritative_remote', 'hand_held_follows_authoritative_equipment');
          return deepClone(ri);
        }
        return item;
      });
    }

    // 宠物附着点：原子组。附着的家具已经不在了就安全回落到地面
    let petSpot = mv('rooms.petSpot', `rooms[${id}].petSpot`, br?.petSpot, lr.petSpot, rr.petSpot);
    const spot = petSpot;
    if (isRecord(spot) && spot.kind === 'furniture' && !furniture.some((f) => String(f.instanceId) === String(spot.instanceId))) {
      ctx.fallbacks++;
      note(ctx, 'rooms.petSpot', `rooms[${id}].petSpot`, 'fallback_safe', 'attached_furniture_removed');
      petSpot = { kind: 'floor', x: 0.5, y: 0.86 };
    }
    out.petSpot = petSpot;

    out.layouts = mergeKeyed(ctx, 'rooms.layouts', `rooms[${id}].layouts`, (x) => String(x.id), br?.layouts, lr.layouts, rr.layouts).slice(0, 3);

    if ('photoWall' in lr || 'photoWall' in rr) {
      const wall = mergeDict(ctx, 'rooms.photoWall', `rooms[${id}].photoWall`, br?.photoWall, lr.photoWall, rr.photoWall);
      // 只引用相册里还存在的照片
      out.photoWall = Object.fromEntries(Object.entries(wall).map(([k, frames]) => [k, (Array.isArray(frames) ? frames : []).map((pid) => (typeof pid === 'string' && photoIds.has(pid) ? pid : null))]));
    }
    return out;
  });

  // 5. 宠物：外观 / 饰品 / 数值 / 动作分开处理
  const lPet = petOf(L);
  const rPet = petOf(R);
  const bPet = petOf(B);
  const PET_PARTS = ['accessory', 'affinity', 'mood', 'firstActions', 'unlockedActions', 'favoriteFound', 'sleeping'];
  const pet: Save = {};
  for (const k of new Set([...Object.keys(rPet), ...Object.keys(lPet)])) {
    if (PET_PARTS.includes(k)) continue;
    pet[k] = mv('pet.identity', `pet.${k}`, bPet[k], lPet[k], rPet[k]);
  }
  let accessory = mv('pet.accessory', 'pet.accessory', bPet.accessory, lPet.accessory, rPet.accessory);
  if (ownedItems.size > 0 && !isNoneId(accessory) && accessory !== undefined && !ownedItems.has(String(accessory)) && !canonicalEqual(accessory, rPet.accessory)) {
    ctx.fallbacks++;
    note(ctx, 'pet.accessory', 'pet.accessory', 'fallback_remote', 'unowned_pet_accessory');
    accessory = deepClone(rPet.accessory);
  }
  pet.accessory = accessory;
  // 亲密度和心情只增不减：另一台设备上的衰减不能抵消这一台刚完成的互动
  pet.affinity = Math.max(numOf(lPet.affinity) ?? 0, numOf(rPet.affinity) ?? 0);
  pet.mood = Math.max(0, Math.min(100, Math.max(numOf(lPet.mood) ?? 0, numOf(rPet.mood) ?? 0)));
  if (pet.affinity !== rPet.affinity || pet.mood !== rPet.mood) note(ctx, 'pet.stats', 'pet', 'local', 'monotonic_max');
  pet.firstActions = unionStrings(rPet.firstActions, lPet.firstActions, 10);
  pet.unlockedActions = unionStrings(rPet.unlockedActions, lPet.unlockedActions, 10);
  pet.favoriteFound = Boolean(lPet.favoriteFound) || Boolean(rPet.favoriteFound);
  if (pet.favoriteFound !== Boolean(rPet.favoriteFound)) note(ctx, 'pet.actions', 'pet.favoriteFound', 'local', 'monotonic_true');
  pet.sleeping = mv('pet.actions', 'pet.sleeping', bPet.sleeping, lPet.sleeping, rPet.sleeping);

  // 6. 进度
  const lProg = progressOf(L);
  const rProg = progressOf(R);
  const bProg = progressOf(B);
  const progress: Save = deepClone(rProg);
  const UNLOCKS: Array<[string, number]> = [['unlocks', 50], ['milestones', 50], ['claimedEventIds', 6000], ['stickers', 100], ['discovered', 100]];
  for (const [key, max] of UNLOCKS) progress[key] = unionStrings(rProg[key], lProg[key], max);
  progress.storyFlags = mergeFlags(ctx, 'progress.flags', 'progress.storyFlags', bProg.storyFlags, lProg.storyFlags, rProg.storyFlags);
  progress.visited = maxDict(ctx, 'progress.counters', 'progress.visited', lProg.visited, rProg.visited);
  progress.metrics = maxDict(ctx, 'progress.counters', 'progress.metrics', lProg.metrics, rProg.metrics);
  progress.wishCursor = Math.max(numOf(lProg.wishCursor) ?? 0, numOf(rProg.wishCursor) ?? 0);
  if (lProg.mastery !== undefined || rProg.mastery !== undefined) progress.mastery = mergeDict(ctx, 'progress.mastery', 'progress.mastery', bProg.mastery, lProg.mastery, rProg.mastery);
  if ('activeOrder' in lProg || 'activeOrder' in rProg) progress.activeOrder = mv('progress.order', 'progress.activeOrder', bProg.activeOrder, lProg.activeOrder, rProg.activeOrder);
  if ('recentOrderSignatures' in lProg || 'recentOrderSignatures' in rProg) progress.recentOrderSignatures = unionStrings(rProg.recentOrderSignatures, lProg.recentOrderSignatures, 10).slice(-5);
  if (lProg.compat !== undefined || rProg.compat !== undefined) {
    const compat = mergeDict(ctx, 'progress.compat', 'progress.compat', bProg.compat, lProg.compat, rProg.compat);
    if (compat.unknownItemIds !== undefined) compat.unknownItemIds = unionStrings(pickRecord(rProg.compat).unknownItemIds, pickRecord(lProg.compat).unknownItemIds, 300);
    progress.compat = compat;
  }

  // 7. 学习：累计次数和等级单调取大；连续天数会被清零，逐项三方；记录按 id 去重
  const lLearn = learningOf(L);
  const rLearn = learningOf(R);
  const bLearn = learningOf(B);
  const learning: Save = deepClone(rLearn);
  const lSkills = pickRecord(lLearn.skills);
  const rSkills = pickRecord(rLearn.skills);
  if (lLearn.skills !== undefined || rLearn.skills !== undefined) {
    const skills: Save = {};
    let localAhead = false;
    for (const sid of new Set([...Object.keys(rSkills), ...Object.keys(lSkills)])) {
      const ls = pickRecord(lSkills[sid]);
      const rs = pickRecord(rSkills[sid]);
      skills[sid] = {
        independent: Math.max(numOf(ls.independent) ?? 0, numOf(rs.independent) ?? 0),
        hinted: Math.max(numOf(ls.hinted) ?? 0, numOf(rs.hinted) ?? 0),
        skipped: Math.max(numOf(ls.skipped) ?? 0, numOf(rs.skipped) ?? 0),
      };
      if ((numOf(ls.independent) ?? 0) > (numOf(rs.independent) ?? 0)) localAhead = true;
    }
    if (localAhead) note(ctx, 'learning.skills', 'learning.skills', 'local', 'monotonic_max');
    learning.skills = skills;
  }
  if (lLearn.levels !== undefined || rLearn.levels !== undefined) learning.levels = maxDict(ctx, 'learning.skills', 'learning.levels', lLearn.levels, rLearn.levels);
  if (lLearn.streaks !== undefined || rLearn.streaks !== undefined) learning.streaks = mergeDict(ctx, 'learning.skills', 'learning.streaks', bLearn.streaks, lLearn.streaks, rLearn.streaks);
  if (lLearn.recent !== undefined || rLearn.recent !== undefined) {
    const seen = new Set<string>();
    learning.recent = [...(Array.isArray(lLearn.recent) ? lLearn.recent : []), ...(Array.isArray(rLearn.recent) ? rLearn.recent : [])]
      .filter((item): item is Save => isRecord(item))
      .map((item) => {
        const key = `${String(item.at)}|${String(item.skillId)}|${String(item.outcome)}|${String(item.label)}`;
        return seen.has(key) ? null : (seen.add(key), deepClone(item));
      })
      .filter((item): item is Save => item !== null)
      .sort((a, b) => (numOf(b.at) ?? 0) - (numOf(a.at) ?? 0))
      .slice(0, 80);
  }
  if (lLearn.evidence !== undefined || rLearn.evidence !== undefined) {
    const byInstance = new Map<string, Save>();
    // 同一局两边都有且内容不同：取云端的（和「双方都改过取远端」一致）
    for (const item of [...(Array.isArray(lLearn.evidence) ? lLearn.evidence : []), ...(Array.isArray(rLearn.evidence) ? rLearn.evidence : [])]) {
      if (isRecord(item) && typeof item.instanceId === 'string') byInstance.set(item.instanceId, item);
    }
    learning.evidence = [...byInstance.values()]
      .map(deepClone)
      .sort((a, b) => (numOf(a.at) ?? 0) - (numOf(b.at) ?? 0))
      .slice(-300);
  }

  // 8. 任务：整条记录是一个状态机，只前进不后退（已领取 > 已完成 > 已跳过 > 进行中）
  const quests = mergeKeyed(
    ctx,
    'quests',
    'quests',
    (q) => String(q.questId),
    B.quests,
    L.quests,
    R.quests,
    {
      timeKey: 'createdAt',
      chooseBoth: (bq, lq, rq, id) => {
        const localRank = QUEST_STATUS_RANK[String(lq.status)] ?? 0;
        const remoteRank = QUEST_STATUS_RANK[String(rq.status)] ?? 0;
        if (localRank !== remoteRank) {
          note(ctx, 'quests', `quests[${id}]`, localRank > remoteRank ? 'local' : 'remote', 'state_machine_ahead');
          return localRank > remoteRank ? lq : rq;
        }
        return mergeValue(ctx, 'quests', `quests[${id}]`, bq, lq, rq) as Save;
      },
    },
  );

  // 9. 居民：美容服务的外观覆盖是权威的
  const lNpcs = pickRecord(L.npcs);
  const rNpcs = pickRecord(R.npcs);
  const bNpcs = pickRecord(B.npcs);
  const npcs: Save = deepClone(rNpcs);
  if ('outfits' in lNpcs || 'outfits' in rNpcs) npcs.outfits = mergeDict(ctx, 'npcs', 'npcs.outfits', bNpcs.outfits, lNpcs.outfits, rNpcs.outfits);
  if ('beautyOverrides' in lNpcs || 'beautyOverrides' in rNpcs) {
    npcs.beautyOverrides = takeRemote(ctx, 'npcs', 'npcs.beautyOverrides', lNpcs.beautyOverrides, rNpcs.beautyOverrides, 'server_authoritative');
  }
  if ('friendship' in lNpcs || 'friendship' in rNpcs) npcs.friendship = maxDict(ctx, 'npcs', 'npcs.friendship', lNpcs.friendship, rNpcs.friendship);
  if ('flags' in lNpcs || 'flags' in rNpcs) npcs.flags = mergeFlags(ctx, 'npcs', 'npcs.flags', bNpcs.flags, lNpcs.flags, rNpcs.flags);

  // 10. 设置：逐项三方（家长在一台设备上改了哪一项就保留哪一项）
  const lSet = pickRecord(L.settings);
  const rSet = pickRecord(R.settings);
  const bSet = pickRecord(B.settings);
  const settings: Save = deepClone(rSet);
  for (const k of new Set([...Object.keys(rSet), ...Object.keys(lSet)])) {
    if (k === 'characterId') continue;
    settings[k] = mv('settings', `settings.${k}`, bSet[k], lSet[k], rSet[k]);
  }

  // 11. 花园：每块地是一个原子组；花篮和花束数一起走（包花束会消耗花）
  let garden: Save | undefined = isRecord(R.garden) ? deepClone(R.garden) : undefined;
  const lGarden = pickRecord(L.garden);
  const rGarden = pickRecord(R.garden);
  if (L.garden !== undefined || R.garden !== undefined) {
    const bGarden = pickRecord(B.garden);
    garden = (isRecord(L.garden) ? deepClone(L.garden) : undefined) ?? (isRecord(R.garden) ? deepClone(R.garden) : undefined) ?? {};
    if (L.garden !== undefined && R.garden !== undefined) {
      garden.plots = mergeKeyed(ctx, 'garden', 'garden.plots', (p) => String(p.id), bGarden.plots, lGarden.plots, rGarden.plots);
      const basket = mv('garden', 'garden.basket', [bGarden.flowers, bGarden.bouquets], [lGarden.flowers, lGarden.bouquets], [rGarden.flowers, rGarden.bouquets]);
      garden.flowers = basket?.[0];
      garden.bouquets = basket?.[1];
    }
  }

  const merged = {
    ...deepClone(R),
    profile,
    progress,
    inventory: inv,
    rooms,
    pet,
    npcs,
    quests,
    album,
    learning,
    settings,
    garden,
  } as unknown as T;

  return {
    ok: true,
    merged,
    decisions: ctx.decisions,
    // 相对原始云端快照计算变化组，确保云端从旧几何迁移到对齐后的版本时客户端仍会上传。
    changedGroups: diffGroups(merged as unknown as Save, rawRemote),
    conflictsResolved: ctx.conflicts,
    fallbacks: ctx.fallbacks,
    remoteRevision,
  };
}
