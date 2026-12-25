/**
 * 69 号 §7 / §10：把当前存档正文拆成按地图/域的投影，并按需拼出可玩视图。
 *
 * - 持久域只在服务端存在；客户端拿到的是可玩投影和域差量；
 * - 相册域只存索引（没有 svg / pngDataUrl 正文），图片按 sha256 单独读取；
 * - 核心域保存角色核心、随身库存、任务、宠物、NPC、设置与进度；
 * - 地图域只保存该地图的布局/进度，不复制钱包或物品实例；
 * - home 与 bakery 的房间分开保存，投影只返回目标地图需要的字段；
 * - 所有地图都带受控的 learning 摘要（english 地图带目标域完整受控字段）；
 * - 缺失、格式不符、哈希不符或 JSON 损坏的域一律安全报错，绝不悄悄换成空档。
 */
import { createHash } from 'node:crypto';
import { AppError } from '../errors.ts';
import {
  PLAY_ALBUM_PAGE_DEFAULT,
  PLAY_ALBUM_PAGE_MAX,
  PLAY_DOMAIN_KEYS,
  PLAY_GLOBAL_DOMAIN_MAP,
  type PlayAlbumIndexDto,
  type PlayAlbumPhotoIndexDto,
  type PlayDomainKey,
  type PlayMapId,
  type PlayViewDto,
} from '../../../shared/save/playProtocol.ts';
import { SAVE_FORMAT, SAVE_FORMAT_VERSION, SAVE_SCHEMA_VERSION } from '../../../shared/save/save-schema.ts';
import { isPlayDomainKey, isPlayMapId, mapRegistration, type PlayMapRegistration } from './mapRegistry.ts';

export const DOMAIN_FORMAT_VERSION = 1 as const;

export interface PlayBundleRoot {
  format: string;
  formatVersion?: number;
  exportedAt?: string;
  app?: { schemaVersion?: number; contentVersion?: string };
  profiles: Array<Record<string, any>>;
  [key: string]: unknown;
}

export interface DomainSlice {
  domainKey: PlayDomainKey;
  mapId: PlayMapId | typeof PLAY_GLOBAL_DOMAIN_MAP;
  content: Record<string, unknown>;
  contentJson: string;
  contentHash: string;
}

export interface DomainRow {
  domain_key: string;
  map_id: string;
  format_version: number;
  domain_version: number;
  content_json: string;
  content_hash: string;
  last_changed_version: number;
  updated_at: string;
}

export interface ParsedDomainRow {
  domainKey: PlayDomainKey;
  mapId: PlayMapId | typeof PLAY_GLOBAL_DOMAIN_MAP;
  domainVersion: number;
  lastChangedVersion: number;
  content: Record<string, unknown>;
}

export type PlayDomainContents = Partial<Record<PlayDomainKey, Record<string, unknown>>>;

const CHARACTER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const ALBUM_FIELDS: readonly string[] = [
  'photoId',
  'characterId',
  'sceneId',
  'createdAt',
  'background',
  'expression',
  'pose',
  'look',
  'subjectName',
  'stickers',
];
const CORE_RECORD_FIELDS = ['progress', 'inventory', 'pet', 'npcs', 'settings'] as const;

const isRecord = (value: unknown): value is Record<string, any> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function corruptError(message = '角色存档暂时无法读取'): AppError {
  return new AppError('TEMPORARY_UNAVAILABLE', 500, message);
}

function invalidSave(message: string): AppError {
  return new AppError('INVALID_SAVE', 422, message);
}

function hashContent(json: string): string {
  return createHash('sha256').update(json).digest('hex');
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function mapIdOfDomain(domainKey: PlayDomainKey): PlayMapId | typeof PLAY_GLOBAL_DOMAIN_MAP {
  return domainKey === 'core' ? PLAY_GLOBAL_DOMAIN_MAP : (domainKey as PlayMapId);
}

// ───────────────────── 存档包（信封/核心/归属）校验 ─────────────────────

function validateBundleEnvelope(raw: unknown): PlayBundleRoot {
  if (!isRecord(raw)) throw invalidSave('存档内容不正确');
  if (raw.format !== SAVE_FORMAT) throw invalidSave('不是《星语小镇》的存档');
  const formatVersion = raw.formatVersion;
  if (typeof formatVersion !== 'number' || !Number.isInteger(formatVersion) || formatVersion < 1) {
    throw invalidSave('存档格式版本不正确');
  }
  if (formatVersion > SAVE_FORMAT_VERSION) {
    throw new AppError('SAVE_TOO_NEW', 422, `存档来自更新的版本（v${formatVersion}），请先更新游戏`);
  }
  if (raw.app !== undefined) {
    if (!isRecord(raw.app)) throw invalidSave('存档应用信息不正确');
    const schemaVersion = raw.app.schemaVersion;
    if (schemaVersion !== undefined) {
      if (typeof schemaVersion !== 'number' || !Number.isInteger(schemaVersion) || schemaVersion < 1) {
        throw invalidSave('存档结构版本不正确');
      }
      if (schemaVersion > SAVE_SCHEMA_VERSION) {
        throw new AppError('SAVE_TOO_NEW', 422, `存档结构版本（${schemaVersion}）比当前支持的（${SAVE_SCHEMA_VERSION}）新，请先更新游戏`);
      }
    }
    if (raw.app.contentVersion !== undefined && typeof raw.app.contentVersion !== 'string') {
      throw invalidSave('存档内容版本不正确');
    }
  }
  if (!Array.isArray(raw.profiles) || raw.profiles.length !== 1) throw invalidSave('一次只能保存一个角色');
  const profileBundle = raw.profiles[0];
  if (!isRecord(profileBundle)) throw invalidSave('存档缺少角色');
  const profile = profileBundle.profile;
  if (!isRecord(profile)) throw invalidSave('角色缺少 profile');
  if (typeof profile.characterId !== 'string' || !CHARACTER_ID_RE.test(profile.characterId)) {
    throw invalidSave('角色编号不正确');
  }
  return raw as unknown as PlayBundleRoot;
}

/**
 * 校验待写入/已存储的完整存档包：格式、版本、角色 ID 和内部归属。
 * 这里只检查结构归属与核心容器，不替代 saves.put 的完整字段白名单校验。
 */
export function assertPlayBundle(raw: unknown, expectedCharacterId?: string): PlayBundleRoot {
  const root = validateBundleEnvelope(raw);
  const pb = root.profiles[0];
  const profile = pb.profile as Record<string, any>;
  const characterId = String(profile.characterId);
  if (expectedCharacterId !== undefined && characterId !== expectedCharacterId) {
    throw invalidSave('存档里的角色 id 和地址不一致');
  }
  for (const key of CORE_RECORD_FIELDS) {
    const rec = pb[key];
    if (!isRecord(rec)) throw invalidSave(`角色缺少 ${key}`);
    if (rec.characterId !== undefined && rec.characterId !== characterId) {
      throw invalidSave(`角色 ${characterId}：${key} 归属不一致`);
    }
  }
  if (!Array.isArray(pb.quests)) throw invalidSave('角色任务列表不正确');
  for (const quest of pb.quests) {
    if (!isRecord(quest)) throw invalidSave('任务记录不正确');
    if (quest.characterId !== undefined && quest.characterId !== characterId) {
      throw invalidSave(`角色 ${characterId}：任务记录归属不一致`);
    }
  }
  if (!isRecord(pb.learning)) throw invalidSave('角色学习记录不正确');
  if (typeof pb.learning.characterId !== 'string' || pb.learning.characterId !== characterId) {
    throw invalidSave(`角色 ${characterId}：学习记录归属不一致`);
  }
  if (!isRecord(pb.learning.skills) || !isRecord(pb.learning.levels) || !isRecord(pb.learning.streaks) || !Array.isArray(pb.learning.recent)) {
    throw invalidSave('角色学习记录格式不正确');
  }
  if (Object.hasOwn(pb.learning, 'evidence') && !Array.isArray(pb.learning.evidence)) {
    throw invalidSave('角色学习记录格式不正确');
  }
  if (Object.hasOwn(pb, 'garden')) {
    if (!isRecord(pb.garden)) throw invalidSave('角色花园记录不正确');
    if (pb.garden.characterId !== undefined && pb.garden.characterId !== characterId) {
      throw invalidSave(`角色 ${characterId}：花园记录归属不一致`);
    }
  }
  if (!Array.isArray(pb.rooms)) throw invalidSave('角色房间列表不正确');
  for (const room of pb.rooms) {
    if (!isRecord(room) || room.characterId !== characterId || (room.roomId !== `${characterId}:home` && room.roomId !== `${characterId}:bakery`)) {
      throw invalidSave(`角色 ${characterId}：房间记录不属于该角色`);
    }
  }
  if (!Array.isArray(pb.album)) throw invalidSave('角色相册记录不正确');
  for (const photo of pb.album) {
    if (!isRecord(photo)) throw invalidSave('角色相册记录不正确');
    if (photo.characterId !== undefined && photo.characterId !== characterId) {
      throw invalidSave(`角色 ${characterId}：照片记录归属不一致`);
    }
  }
  return root;
}

// ───────────────────── 相册索引与稳定分页 ─────────────────────

function sanitizeLook(look: unknown): Record<string, unknown> | undefined {
  if (!isRecord(look)) return undefined;
  const out: Record<string, unknown> = {};
  if (isRecord(look.appearance)) {
    const appearance: Record<string, unknown> = {};
    for (const key of ['skin', 'eyes', 'bodyType']) {
      if (typeof look.appearance[key] === 'string') appearance[key] = look.appearance[key];
    }
    if (Object.keys(appearance).length) out.appearance = appearance;
  }
  if (isRecord(look.outfit)) {
    const outfit: Record<string, string> = {};
    for (const [key, value] of Object.entries(look.outfit)) {
      if (typeof value === 'string') outfit[key] = value;
    }
    out.outfit = outfit;
  }
  return Object.keys(out).length ? out : undefined;
}

function sanitizeStickers(stickers: unknown): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(stickers)) return undefined;
  const out: Array<Record<string, unknown>> = [];
  for (const sticker of stickers) {
    if (!isRecord(sticker)) continue;
    const item: Record<string, unknown> = {};
    if (typeof sticker.id === 'string') item.id = sticker.id;
    for (const key of ['x', 'y', 'size']) {
      if (typeof sticker[key] === 'number' && Number.isFinite(sticker[key])) item[key] = sticker[key];
    }
    out.push(item);
  }
  return out;
}

/** 把相册条目变成不含正文的索引项；未知字段和 svg / pngDataUrl 不会带出去。 */
export function albumIndexOf(album: unknown): PlayAlbumPhotoIndexDto[] {
  if (!Array.isArray(album)) return [];
  const out: PlayAlbumPhotoIndexDto[] = [];
  for (const entry of album) {
    if (!isRecord(entry)) continue;
    const item: Record<string, unknown> = {};
    for (const key of ALBUM_FIELDS) {
      if (!Object.hasOwn(entry, key) || entry[key] === undefined) continue;
      if (key === 'look') {
        const look = sanitizeLook(entry.look);
        if (look) item.look = look;
      } else if (key === 'stickers') {
        const stickers = sanitizeStickers(entry.stickers);
        if (stickers) item.stickers = stickers;
      } else {
        item[key] = clone(entry[key]);
      }
    }
    if (isRecord(entry.pngRef) && typeof entry.pngRef.sha256 === 'string' && SHA256_RE.test(entry.pngRef.sha256)) {
      const bytes = Number(entry.pngRef.bytes);
      item.pngRef = { sha256: entry.pngRef.sha256, bytes: Number.isFinite(bytes) && bytes >= 0 ? bytes : 0 };
    }
    if (typeof item.photoId !== 'string') continue;
    out.push(item as unknown as PlayAlbumPhotoIndexDto);
  }
  return out;
}

export function encodeAlbumCursor(item: PlayAlbumPhotoIndexDto): string {
  const createdAt = Number(item.createdAt);
  const safeCreatedAt = Number.isFinite(createdAt) ? createdAt : 0;
  return Buffer.from(JSON.stringify([safeCreatedAt, item.photoId]), 'utf8').toString('base64url');
}

export function decodeAlbumCursor(cursor: string): { createdAt: number; photoId: string } | null {
  try {
    const raw = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (!Array.isArray(raw) || raw.length !== 2) return null;
    if (typeof raw[0] !== 'number' || !Number.isFinite(raw[0]) || typeof raw[1] !== 'string') return null;
    return { createdAt: raw[0], photoId: raw[1] };
  } catch {
    return null;
  }
}

/**
 * 相册稳定分页：按 (createdAt DESC, photoId DESC) 排序，游标是上一页最后一条；
 * 最多 50 条，默认 20 条；没有重复、没有遗漏。
 */
export function pageAlbumIndex(
  album: unknown,
  cursor: string | null | undefined,
  limitInput: number | undefined,
): PlayAlbumIndexDto {
  const limit = Number.isFinite(limitInput)
    ? Math.max(1, Math.min(PLAY_ALBUM_PAGE_MAX, Math.floor(limitInput as number)))
    : PLAY_ALBUM_PAGE_DEFAULT;
  const all = albumIndexOf(album).sort((a, b) => {
    const byTime = (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0);
    if (byTime !== 0) return byTime;
    const aId = String(a.photoId);
    const bId = String(b.photoId);
    return aId < bId ? 1 : aId > bId ? -1 : 0;
  });
  let start = 0;
  if (cursor) {
    const after = decodeAlbumCursor(cursor);
    if (!after) {
      // 非法游标不静默从头返回，调用方会在路由层拒绝；这里返回空页避免被误当第一页。
      return { items: [], total: all.length, nextCursor: null };
    }
    start = all.findIndex((item) => {
      const time = Number(item.createdAt) || 0;
      const id = String(item.photoId);
      return time < after.createdAt || (time === after.createdAt && id < after.photoId);
    });
    if (start < 0) start = all.length;
  }
  const items = all.slice(start, start + limit);
  const hasMore = start + items.length < all.length;
  return {
    items,
    total: all.length,
    nextCursor: hasMore && items.length ? encodeAlbumCursor(items[items.length - 1]) : null,
  };
}

// ───────────────────── 域内容校验 ─────────────────────

function requireDomainContent(domains: PlayDomainContents, domainKey: PlayDomainKey): Record<string, unknown> {
  const content = domains[domainKey];
  if (!isRecord(content)) throw corruptError('角色地图数据暂时无法读取');
  return content;
}

function requireRequiredData(registration: PlayMapRegistration, content: Record<string, unknown>): void {
  for (const field of registration.requiredData) {
    if (!Object.hasOwn(content, field)) throw corruptError('角色地图数据不完整');
  }
}

function validateCoreContent(content: Record<string, unknown>, expectedCharacterId?: string): {
  characterId: string;
  profile: Record<string, unknown>;
  progress: Record<string, unknown>;
  inventory: Record<string, unknown>;
  pet: Record<string, unknown>;
  npcs: Record<string, unknown>;
  quests: Array<Record<string, unknown>>;
  settings: Record<string, unknown>;
} {
  if (!isRecord(content)) throw corruptError();
  const profile = content.profile;
  if (!isRecord(profile)) throw corruptError();
  const characterId = profile.characterId;
  if (typeof characterId !== 'string' || !CHARACTER_ID_RE.test(characterId)) throw corruptError();
  if (expectedCharacterId !== undefined && characterId !== expectedCharacterId) throw corruptError();
  for (const key of CORE_RECORD_FIELDS) {
    const rec = content[key];
    if (!isRecord(rec)) throw corruptError();
    if (rec.characterId !== undefined && rec.characterId !== characterId) throw corruptError();
  }
  const quests = content.quests;
  if (!Array.isArray(quests)) throw corruptError();
  for (const quest of quests) {
    if (!isRecord(quest)) throw corruptError();
    if (quest.characterId !== undefined && quest.characterId !== characterId) throw corruptError();
  }
  return {
    characterId,
    profile: clone(profile),
    progress: clone(content.progress as Record<string, unknown>),
    inventory: clone(content.inventory as Record<string, unknown>),
    pet: clone(content.pet as Record<string, unknown>),
    npcs: clone(content.npcs as Record<string, unknown>),
    quests: clone(quests as Array<Record<string, unknown>>),
    settings: clone(content.settings as Record<string, unknown>),
  };
}

function requireLearningContent(content: Record<string, unknown>, characterId: string): Record<string, any> {
  if (!Object.hasOwn(content, 'learning') || !isRecord(content.learning)) throw corruptError();
  const learning = content.learning;
  if (typeof learning.characterId === 'string' && learning.characterId !== characterId) throw corruptError();
  if (!isRecord(learning.skills) || !isRecord(learning.levels) || !isRecord(learning.streaks) || !Array.isArray(learning.recent)) {
    throw corruptError();
  }
  if (Object.hasOwn(learning, 'evidence') && !Array.isArray(learning.evidence)) throw corruptError();
  return learning;
}

function learningSummaryOf(learning: Record<string, any>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (typeof learning.characterId === 'string') out.characterId = learning.characterId;
  out.skills = clone(learning.skills);
  out.levels = clone(learning.levels);
  out.streaks = clone(learning.streaks);
  return out;
}

function learningDetailOf(learning: Record<string, any>): Record<string, unknown> {
  const out = learningSummaryOf(learning);
  out.recent = clone(learning.recent);
  if (Array.isArray(learning.evidence)) out.evidence = clone(learning.evidence);
  return out;
}

function requireRoomsContent(content: Record<string, unknown>, kind: 'home' | 'bakery', characterId: string): Array<Record<string, unknown>> {
  if (!Object.hasOwn(content, 'rooms') || !Array.isArray(content.rooms)) throw corruptError();
  const out: Array<Record<string, unknown>> = [];
  for (const room of content.rooms) {
    if (!isRecord(room) || room.characterId !== characterId || room.roomId !== `${characterId}:${kind}`) {
      throw corruptError();
    }
    out.push(clone(room));
  }
  return out;
}

function requireGardenContent(content: Record<string, unknown>, characterId: string): Record<string, unknown> {
  if (!Object.hasOwn(content, 'garden') || !isRecord(content.garden)) throw corruptError();
  if (typeof content.garden.characterId === 'string' && content.garden.characterId !== characterId) throw corruptError();
  return clone(content.garden);
}

function albumItemsContent(content: Record<string, unknown>): unknown[] {
  if (!Object.hasOwn(content, 'items') || !Array.isArray(content.items)) throw corruptError();
  return content.items;
}

function validateDomainContentShape(domainKey: PlayDomainKey, content: Record<string, unknown>): void {
  if (domainKey === 'core') {
    if (!isRecord(content.profile)) throw corruptError();
    for (const key of CORE_RECORD_FIELDS) if (!isRecord(content[key])) throw corruptError();
    if (!Array.isArray(content.quests)) throw corruptError();
  } else if (domainKey === 'home' || domainKey === 'bakery') {
    if (!Array.isArray(content.rooms) || content.rooms.some((room) => !isRecord(room))) throw corruptError();
  } else if (domainKey === 'garden') {
    if (Object.hasOwn(content, 'garden') && !isRecord(content.garden)) throw corruptError();
  } else if (domainKey === 'english') {
    if (!isRecord(content.learning)) throw corruptError();
  } else if (domainKey === 'album') {
    if (!Array.isArray(content.items)) throw corruptError();
  }
}

/** 解析并校验单条持久域行：格式版本、域键/地图键、版本号、内容哈希和 JSON。 */
export function parseDomainRow(row: DomainRow, expectedDomainKey?: PlayDomainKey, expectedMapId?: string): ParsedDomainRow {
  if (!isRecord(row)) throw corruptError();
  const rawKey = row.domain_key;
  if (!isPlayDomainKey(rawKey)) throw corruptError();
  if (expectedDomainKey !== undefined && rawKey !== expectedDomainKey) throw corruptError();
  const expectedMap = expectedMapId ?? mapIdOfDomain(rawKey);
  if (row.map_id !== expectedMap) throw corruptError();
  if (row.format_version !== DOMAIN_FORMAT_VERSION) throw corruptError('角色存档格式版本不一致');
  if (!Number.isSafeInteger(row.domain_version) || row.domain_version < 0) throw corruptError();
  if (!Number.isSafeInteger(row.last_changed_version) || row.last_changed_version < 0) throw corruptError();
  if (typeof row.content_json !== 'string') throw corruptError();
  if (typeof row.content_hash !== 'string' || !SHA256_RE.test(row.content_hash)) throw corruptError();
  if (hashContent(row.content_json) !== row.content_hash) throw corruptError();
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.content_json);
  } catch {
    throw corruptError();
  }
  if (!isRecord(parsed)) throw corruptError();
  validateDomainContentShape(rawKey, parsed);
  return {
    domainKey: rawKey,
    mapId: row.map_id as PlayMapId | typeof PLAY_GLOBAL_DOMAIN_MAP,
    domainVersion: row.domain_version,
    lastChangedVersion: row.last_changed_version,
    content: parsed,
  };
}

// ───────────────────── 存档包 ↔ 持久域 ─────────────────────

/** 拆分当前存档为持久域切片。所有地图都在注册表中声明；album 只存索引；home/bakery 房间分开存。 */
export function splitBundleToDomains(bundle: PlayBundleRoot): DomainSlice[] {
  const root = assertPlayBundle(bundle);
  const pb = root.profiles[0];
  const inner = pb.profile as Record<string, any>;
  const characterId = String(inner.characterId);
  const core: Record<string, unknown> = {
    profile: clone(inner),
    progress: clone(pb.progress),
    inventory: clone(pb.inventory),
    pet: clone(pb.pet),
    npcs: clone(pb.npcs),
    quests: clone(pb.quests),
    settings: clone(pb.settings),
  };
  const envelope: Record<string, unknown> = {};
  if (typeof root.format === 'string') envelope.format = root.format;
  if (typeof root.formatVersion === 'number') envelope.formatVersion = root.formatVersion;
  if (typeof root.exportedAt === 'string') envelope.exportedAt = root.exportedAt;
  if (isRecord(root.app)) envelope.app = clone(root.app);
  if (Object.keys(envelope).length) core.bundle = envelope;

  const rooms = pb.rooms as Array<Record<string, any>>;
  const home = { rooms: clone(rooms.filter((room) => room.roomId === `${characterId}:home`)) };
  const bakery = { rooms: clone(rooms.filter((room) => room.roomId === `${characterId}:bakery`)) };
  const garden: Record<string, unknown> = {};
  if (Object.hasOwn(pb, 'garden')) garden.garden = clone(pb.garden);
  const english = { learning: clone(pb.learning) };
  const albumItems = albumIndexOf(pb.album);
  const album = { items: albumItems, total: albumItems.length };

  const contentByDomain: Record<PlayDomainKey, Record<string, unknown>> = {
    core,
    home,
    town: {},
    garden,
    supermarket: {},
    shop: {},
    bakery,
    hair_salon: {},
    boutique: {},
    bank: {},
    bus_company: {},
    english,
    album,
  };
  return PLAY_DOMAIN_KEYS.map((domainKey) => {
    const content = contentByDomain[domainKey];
    const contentJson = JSON.stringify(content);
    return {
      domainKey,
      mapId: mapIdOfDomain(domainKey),
      content,
      contentJson,
      contentHash: hashContent(contentJson),
    };
  });
}

/**
 * 从持久域拼回内部完整存档（供经济/厨房等仍按角色快照运算的权威业务使用）。
 * 相册正文本来就不在域里；调用方如需保留照片正文，应从服务端副本合入而不是从客户端。
 * 缺失域、坏行、格式/哈希不符都会安全报错，不会用空档或零值替代。
 */
export function mergeDomainsToBundle(
  characterId: string,
  rows: DomainRow[],
  meta?: { exportedAt?: string; contentVersion?: string; appSchemaVersion?: number },
): PlayBundleRoot {
  if (typeof characterId !== 'string' || !CHARACTER_ID_RE.test(characterId)) {
    throw new AppError('VALIDATION_FAILED', 400, '角色编号不正确');
  }
  if (!Array.isArray(rows)) throw corruptError();
  const parsed = new Map<PlayDomainKey, ParsedDomainRow>();
  for (const row of rows) {
    const item = parseDomainRow(row);
    if (parsed.has(item.domainKey)) {
      throw corruptError('角色存档包含重复的持久域');
    }
    parsed.set(item.domainKey, item);
  }
  for (const key of PLAY_DOMAIN_KEYS) {
    if (!parsed.has(key)) throw corruptError('角色存档缺少必需的持久域');
  }
  const coreContent = parsed.get('core')!.content;
  validateCoreContent(coreContent, characterId);
  const homeRooms = requireRoomsContent(parsed.get('home')!.content, 'home', characterId);
  const bakeryRooms = requireRoomsContent(parsed.get('bakery')!.content, 'bakery', characterId);
  const englishContent = parsed.get('english')!.content;
  const learning = requireLearningContent(englishContent, characterId);
  const albumContent = parsed.get('album')!.content;
  const albumItems = albumItemsContent(albumContent);
  const gardenContent = parsed.get('garden')!.content;
  let garden: Record<string, unknown> | undefined;
  if (Object.hasOwn(gardenContent, 'garden')) {
    garden = requireGardenContent(gardenContent, characterId);
  }

  const profileOut: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(coreContent)) {
    if (key === 'bundle') continue;
    profileOut[key] = clone(value);
  }
  profileOut.rooms = [...homeRooms, ...bakeryRooms];
  profileOut.album = clone(albumItems);
  profileOut.learning = clone(learning);
  if (garden !== undefined) profileOut.garden = garden;
  else delete profileOut.garden;

  const envelope: Record<string, any> = isRecord(coreContent.bundle) ? coreContent.bundle : {};
  const envelopeApp: Record<string, any> = isRecord(envelope.app) ? envelope.app : {};
  const formatVersion = typeof envelope.formatVersion === 'number' && Number.isInteger(envelope.formatVersion)
    ? envelope.formatVersion
    : SAVE_FORMAT_VERSION;
  const exportedAt = meta?.exportedAt
    ?? (typeof envelope.exportedAt === 'string' ? envelope.exportedAt : new Date(0).toISOString());
  const appSchemaVersion = meta?.appSchemaVersion
    ?? (typeof envelopeApp.schemaVersion === 'number' ? envelopeApp.schemaVersion : 2);
  const contentVersion = meta?.contentVersion
    ?? (typeof envelopeApp.contentVersion === 'string' ? envelopeApp.contentVersion : '');
  return {
    format: SAVE_FORMAT,
    formatVersion,
    exportedAt,
    app: { schemaVersion: appSchemaVersion, contentVersion },
    profiles: [profileOut],
  };
}

// ───────────────────── 可玩投影与差量 ─────────────────────

function domainContentsFromBundle(root: PlayBundleRoot): Record<PlayDomainKey, Record<string, unknown>> {
  const pb = root.profiles[0];
  const inner = pb.profile as Record<string, any>;
  const characterId = String(inner.characterId);
  const rooms = pb.rooms as Array<Record<string, any>>;
  const albumItems = albumIndexOf(pb.album);
  const garden: Record<string, unknown> = Object.hasOwn(pb, 'garden') ? { garden: clone(pb.garden) } : {};
  return {
    core: {
      profile: clone(inner),
      progress: clone(pb.progress),
      inventory: clone(pb.inventory),
      pet: clone(pb.pet),
      npcs: clone(pb.npcs),
      quests: clone(pb.quests),
      settings: clone(pb.settings),
    },
    home: { rooms: clone(rooms.filter((room) => room.roomId === `${characterId}:home`)) },
    town: {},
    garden,
    supermarket: {},
    shop: {},
    bakery: { rooms: clone(rooms.filter((room) => room.roomId === `${characterId}:bakery`)) },
    hair_salon: {},
    boutique: {},
    bank: {},
    bus_company: {},
    english: { learning: clone(pb.learning) },
    album: { items: albumItems, total: albumItems.length },
  };
}

/** 从已按需读取的域内容构造某个地图的当前可玩投影（只含目标图字段与受控核心/学习摘要）。 */
export function buildPlayViewFromDomains(
  domains: PlayDomainContents,
  mapId: PlayMapId,
  albumPage?: { cursor?: string | null; limit?: number },
  expectedCharacterId?: string,
): PlayViewDto {
  if (!isPlayMapId(mapId)) throw new AppError('MAP_NOT_FOUND', 404, '找不到这个地图', { mapId: String(mapId) });
  const registration = mapRegistration(mapId);
  if (!registration) throw new AppError('MAP_NOT_FOUND', 404, '找不到这个地图', { mapId });
  const coreContent = domains.core;
  if (!isRecord(coreContent)) throw corruptError();
  const core = validateCoreContent(coreContent, expectedCharacterId);
  const englishContent = requireDomainContent(domains, 'english');
  const learning = requireLearningContent(englishContent, core.characterId);
  const view: PlayViewDto = {
    characterId: core.characterId,
    mapId,
    profile: core.profile,
    progress: core.progress,
    inventory: core.inventory,
    pet: core.pet,
    npcs: core.npcs,
    quests: core.quests as Array<Record<string, unknown>>,
    settings: core.settings,
    learning: mapId === 'english' ? learningDetailOf(learning) : learningSummaryOf(learning),
  };
  const targetContent = requireDomainContent(domains, registration.domainKey);
  requireRequiredData(registration, targetContent);
  if (mapId === 'home' || mapId === 'bakery') {
    view.rooms = requireRoomsContent(targetContent, mapId, core.characterId);
  } else if (mapId === 'garden') {
    view.garden = requireGardenContent(targetContent, core.characterId);
  } else if (mapId === 'album') {
    const items = albumItemsContent(targetContent);
    if (albumPage?.cursor) {
      if (!decodeAlbumCursor(albumPage.cursor)) throw new AppError('VALIDATION_FAILED', 400, '相册游标不合法');
    }
    view.album = pageAlbumIndex(items, albumPage?.cursor, albumPage?.limit);
  }
  return view;
}

/** 构造某个地图的当前可玩投影（不包含其他地图明细与相册正文）。 */
export function buildPlayView(
  bundle: PlayBundleRoot,
  mapId: PlayMapId,
  albumPage?: { cursor?: string | null; limit?: number },
): PlayViewDto {
  const root = assertPlayBundle(bundle);
  const characterId = String(root.profiles[0].profile.characterId);
  return buildPlayViewFromDomains(domainContentsFromBundle(root), mapId, albumPage, characterId);
}

/** 域变化后的有界差量切片：与地图投影同一套字段/学习摘要/目标图规则。 */
export function buildDomainDeltaView(
  bundle: PlayBundleRoot,
  domainKey: PlayDomainKey,
  currentMapId: PlayMapId,
  albumPage?: { cursor?: string | null; limit?: number },
): Partial<PlayViewDto> {
  if (!isPlayDomainKey(domainKey)) throw new AppError('VALIDATION_FAILED', 400, '未知的持久域');
  if (!isPlayMapId(currentMapId) || !mapRegistration(currentMapId)) {
    throw new AppError('MAP_NOT_FOUND', 404, '找不到这个地图', { mapId: String(currentMapId) });
  }
  const root = assertPlayBundle(bundle);
  const domains = domainContentsFromBundle(root);
  const core = validateCoreContent(domains.core);
  const learning = requireLearningContent(domains.english, core.characterId);
  const base = {
    characterId: core.characterId,
    mapId: currentMapId,
    learning: currentMapId === 'english' ? learningDetailOf(learning) : learningSummaryOf(learning),
  };
  switch (domainKey) {
    case 'core':
      return {
        ...base,
        profile: core.profile,
        progress: core.progress,
        inventory: core.inventory,
        pet: core.pet,
        npcs: core.npcs,
        quests: core.quests,
        settings: core.settings,
      };
    case 'home':
      if (currentMapId !== 'home') return { ...base };
      return { ...base, rooms: requireRoomsContent(domains.home, 'home', core.characterId) };
    case 'bakery':
      if (currentMapId !== 'bakery') return { ...base };
      return { ...base, rooms: requireRoomsContent(domains.bakery, 'bakery', core.characterId) };
    case 'garden':
      if (currentMapId !== 'garden') return { ...base };
      return { ...base, garden: requireGardenContent(domains.garden, core.characterId) };
    case 'english':
      return { ...base };
    case 'album': {
      const items = albumItemsContent(domains.album);
      if (albumPage?.cursor) {
        if (!decodeAlbumCursor(albumPage.cursor)) throw new AppError('VALIDATION_FAILED', 400, '相册游标不合法');
      }
      return { ...base, album: pageAlbumIndex(items, albumPage?.cursor, albumPage?.limit) };
    }
    default:
      return { ...base };
  }
}

/** 核心域没有变化时也允许给客户端一个稳定的最小当前地图标识。 */
export function publicCharacterView(view: PlayViewDto): PlayViewDto {
  return view;
}
