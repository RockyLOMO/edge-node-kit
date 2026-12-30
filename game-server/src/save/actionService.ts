/**
 * 69 号 §8 / §10：动作白名单与逐项权威执行。
 *
 * 客户端只提交最小业务意图（type + 业务字段）；这里逐项校验字段白名单、
 * 来源地图、所有权、边界与前置条件，再在单事务里对完整当前角色正文应用。
 * 拒绝项不得留下任何部分修改。
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Db } from '../db.ts';
import { listFashionPieces } from '../boutique/fashion.ts';
import { mergeSceneMoves } from './mergeSceneMoves.ts';
import { defaultBedroomItems } from './starter/defaults.ts';
import { handSlotsAfterSceneItemTransfer, normalizePhysicalInventory } from '../../../shared/inventory/inventory.ts';
import { isFreeToUse, type GrantSubject } from '../../../shared/actor/clothing.ts';
import { isFashionInstanceReference, type FashionPiece } from '../../../shared/actor/fashionDesign.ts';
import {
  HOME_SAVE_PLACED_MAX_COL,
  HOME_SAVE_PLACED_MIN_COL,
  HOME_WORLD_MAX_X,
  HOME_WORLD_MIN_X,
} from '../../../shared/home/home-geometry.ts';
import {
  PLAY_ACTION_DOMAINS,
  PLAY_ACTION_TYPES,
  type PlayAction,
  type PlayActionType,
  type PlayDomainKey,
  type PlayMapId,
  type PlaySettingsPatch,
} from '../../../shared/save/playProtocol.ts';
import type { PlayBundleRoot } from './projection.ts';
import { applyProgressIntent } from './progressIntents.ts';
import { applySaveFashionDraft } from './fashionDraft.ts';
import { applyFashionIntent } from './progress/fashionIntents.ts';
import { ProgressIntentError } from './progress/errors.ts';
import { contentBackground, contentItem, gameContent } from './progress/content.ts';
import { checkOwnedGarmentReference, checkOwnedPetAccessoryReference } from './progress/fashionAuth.ts';
import { applyEvent, settle } from './progress/quests.ts';
import {
  MAX_PHOTO_BYTES,
  SAVE_EYE_IDS,
  SAVE_OPTIONAL_SLOTS,
  SAVE_SKIN_IDS,
  SAVE_SLOTS,
} from '../../../shared/save/save-schema.ts';

const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const ROOM_RE = /^[A-Za-z0-9_:-]{1,96}$/;
const ZONE_IDS = new Set(['bathroom', 'bedroom', 'living', 'entryway', 'kitchen', 'garden']);
const ROOM_TIMES = new Set(['morning', 'day', 'evening', 'night']);
const ROOM_WEATHERS = new Set(['sunny', 'rainy', 'snowy']);
const FLOOR_PATTERNS = new Set(['wood-staggered', 'tile-grid', 'legacy-lines']);
const FLOWER_IDS = new Set(['rose', 'tulip', 'sunflower', 'lily', 'daisy', 'lavender', 'carnation', 'bluebell']);
const PHOTO_EXPRESSIONS = new Set(['smile', 'happy', 'wink', 'surprised', 'sleepy']);
const PHOTO_POSES = new Set(['stand', 'wave', 'twirl', 'jump', 'sit']);
const CLOTHING_SLOTS = new Set([
  'hairStyle', 'hairColor', 'dress', 'top', 'bottom', 'outerwear', 'shoes', 'socks', 'gloves',
  'crown', 'bag', 'wings', 'wand', 'lips', 'blush', 'eyeshadow',
]);
const CONTROL_OR_TAG = /[\u0000-\u001f\u007f<>]/;
const SETTINGS_KEYS = new Set([
  'sound', 'bgm', 'sfxVolume', 'bgmVolume', 'voiceVolume', 'motion', 'voice', 'restMinutes',
  'curriculum', 'subjectRatio', 'parentPin', 'languageMode', 'actionVoice', 'voiceEn',
  'voiceFallback', 'autoFollowCamera',
]);

export class PlayActionRejected extends Error {
  readonly reason: import('../../../shared/save/playProtocol.ts').PlayActionRejectReason;

  constructor(reason: import('../../../shared/save/playProtocol.ts').PlayActionRejectReason, message?: string) {
    super(message ?? reason);
    this.name = 'PlayActionRejected';
    this.reason = reason;
  }
}

const isRecord = (value: unknown): value is Record<string, any> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function reject(reason: import('../../../shared/save/playProtocol.ts').PlayActionRejectReason, message?: string): never {
  throw new PlayActionRejected(reason, message);
}

function assertObject(value: unknown, label: string): Record<string, any> {
  if (!isRecord(value)) reject('invalid_action', `${label} must be an object`);
  return value as Record<string, any>;
}

function assertKeys(value: Record<string, any>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) reject('invalid_action', `${label} contains unknown field ${key}`);
  }
}

function assertString(value: unknown, max: number, label: string, pattern?: RegExp): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > max) reject('invalid_action', `${label} is invalid`);
  if (pattern && !pattern.test(value as string)) reject('invalid_action', `${label} is invalid`);
  if (CONTROL_OR_TAG.test(value as string)) reject('invalid_action', `${label} contains forbidden characters`);
  return value as string;
}

function assertInt(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    reject('invalid_action', `${label} must be an integer in ${min}..${max}`);
  }
  return value as number;
}

function assertNumber(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    reject('invalid_action', `${label} must be a number in ${min}..${max}`);
  }
  return value as number;
}

function assertBool(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') reject('invalid_action', `${label} must be boolean`);
  return value as boolean;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function profileBundleOf(bundle: PlayBundleRoot): Record<string, any> {
  const profile = bundle.profiles[0];
  if (!isRecord(profile)) reject('invalid_state', 'character bundle is missing');
  return profile as Record<string, any>;
}

function characterIdOf(bundle: PlayBundleRoot): string {
  const pb = profileBundleOf(bundle);
  return String(pb.profile?.characterId ?? '');
}

function resolveRoom(bundle: PlayBundleRoot, roomRef: unknown): Record<string, any> {
  const ref = assertString(roomRef, 96, 'room', ROOM_RE);
  const charId = characterIdOf(bundle);
  const kind = ref === 'home' || ref === `${charId}:home` ? 'home' : ref === 'bakery' || ref === `${charId}:bakery` ? 'bakery' : null;
  if (!kind) reject('not_authorized', 'room is not owned by this character');
  const pb = profileBundleOf(bundle);
  const rooms = Array.isArray(pb.rooms) ? pb.rooms : [];
  const room = rooms.find((r: any) => isRecord(r) && r.roomId === `${charId}:${kind}`);
  if (!room) reject('invalid_state', 'room is missing');
  return room as Record<string, any>;
}

function requireHomeMap(currentMap: PlayMapId): void {
  if (currentMap !== 'home') reject('wrong_map', 'home room action must be submitted from home');
}

function requireGardenMap(currentMap: PlayMapId): void {
  if (currentMap !== 'garden') reject('wrong_map', 'garden action must be submitted from garden');
}

function assertOutfitShape(outfit: unknown, label: string): Record<string, string> {
  const obj = assertObject(outfit, label);
  for (const [slot, id] of Object.entries(obj)) {
    if (!CLOTHING_SLOTS.has(slot)) reject('invalid_action', `unknown outfit slot ${slot}`);
    // 70 号：自制作品引用为 fashion_<pieceId> / fashion_pet_<pieceId>，最长 12 + 64 字符。
    assertString(id, 80, `${label}.${slot}`);
  }
  return obj as Record<string, string>;
}

export interface PlayActionContext {
  /** 当前请求使用的服务端数据库连接；用于按权威表核对自制作品归属/物种/槽位。 */
  readonly db: Db;
  /** 已鉴权的服务端账号编号；时尚权威表按 (user_id, character_id) 归属查询。 */
  readonly userId: string;
}

function validateOutfitValue(
  value: string,
  slot: string,
  options: {
    owned: ReadonlySet<string>;
    label: string;
    charId: string;
    loadPieces: () => readonly FashionPiece[] | null;
    requireOwned: boolean;
    allowUnownedStaticIfSameAs?: string;
    allowFashionReferences?: boolean;
  },
): void {
  if (isFashionInstanceReference(value)) {
    if (options.allowFashionReferences === false) {
      reject('invalid_action', `${options.label}: self-made fashion is not allowed here`);
    }
    const result = checkOwnedGarmentReference(value, slot, options.loadPieces(), options.charId);
    if (!result.ok) reject(result.reason, `${options.label}: ${result.message}`);
    return;
  }
  const item = contentItem(gameContent(), value);
  if (!item || item.slot !== slot) {
    reject('invalid_action', `${options.label}: ${value} is not a valid ${slot} item`);
  }
  if (item.fashionPet !== undefined) reject('invalid_action', `${options.label}: ${value} is not a garment`);
  if (!options.requireOwned || item.none) return;
  if (options.allowUnownedStaticIfSameAs !== undefined && value === options.allowUnownedStaticIfSameAs) return;
  if (!options.owned.has(value) && !isFreeToUse(item as GrantSubject)) reject('not_owned', `${options.label}: item ${value} is not owned`);
}

function validateSettingsPatch(patch: unknown): PlaySettingsPatch {
  const obj = assertObject(patch, 'settings patch');
  if (!Object.keys(obj).length) reject('invalid_action', 'settings patch is empty');
  assertKeys(
    obj,
    [...SETTINGS_KEYS],
    'settings patch',
  );
  for (const [key, value] of Object.entries(obj)) {
    switch (key) {
      case 'sound': case 'bgm': case 'motion': case 'voice': case 'actionVoice': case 'voiceFallback': case 'autoFollowCamera':
        assertBool(value, `settings.${key}`);
        break;
      case 'sfxVolume': case 'bgmVolume': case 'voiceVolume':
        assertNumber(value, 0, 1, `settings.${key}`);
        break;
      case 'restMinutes':
        assertInt(value, 0, 180, 'settings.restMinutes');
        break;
      case 'curriculum':
        if (value !== 'g1' && value !== 'g2' && value !== 'both') reject('invalid_action', 'settings.curriculum is invalid');
        break;
      case 'subjectRatio':
        if (value !== 'even' && value !== 'math' && value !== 'english') reject('invalid_action', 'settings.subjectRatio is invalid');
        break;
      case 'parentPin':
        if (typeof value !== 'string' || !/^\d{0,8}$/.test(value)) reject('invalid_action', 'settings.parentPin is invalid');
        break;
      case 'languageMode':
        if (value !== 'en-zh' && value !== 'en' && value !== 'zh-en') reject('invalid_action', 'settings.languageMode is invalid');
        break;
      case 'voiceEn':
        if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{0,32}$/.test(value)) reject('invalid_action', 'settings.voiceEn is invalid');
        break;
    }
  }
  return obj as PlaySettingsPatch;
}

function assertPlacedBounds(x: number, y: number, rotation: number, z: number): void {
  if (x < HOME_SAVE_PLACED_MIN_COL || x > HOME_SAVE_PLACED_MAX_COL) reject('invalid_state', 'furniture column is out of bounds');
  if (y < -20 || y > 20) reject('invalid_state', 'furniture row is out of bounds');
  if (rotation < 0 || rotation > 3) reject('invalid_state', 'furniture rotation is out of bounds');
  if (z < -9 || z > 9) reject('invalid_state', 'furniture depth is out of bounds');
}

function validateSceneState(state: unknown, maxKeys: number, label: string): Record<string, string | boolean> {
  const obj = assertObject(state, label);
  if (Object.keys(obj).length > maxKeys) reject('invalid_action', `${label} has too many fields`);
  for (const [key, value] of Object.entries(obj)) {
    if (!/^[a-z:]{1,24}$/.test(key)) reject('invalid_action', `${label} has an invalid key`);
    if (typeof value !== 'boolean' && (typeof value !== 'string' || value.length > 32 || CONTROL_OR_TAG.test(value))) {
      reject('invalid_action', `${label}.${key} is invalid`);
    }
  }
  return obj as Record<string, string | boolean>;
}

function validateSceneItemState(state: unknown, label: string): Record<string, boolean | number | string> {
  const obj = assertObject(state, label);
  if (Object.keys(obj).length > 12) reject('invalid_action', `${label} has too many fields`);
  for (const [key, value] of Object.entries(obj)) {
    if (!/^[A-Za-z0-9_:-]{1,24}$/.test(key)) reject('invalid_action', `${label} has an invalid key`);
    if (typeof value === 'boolean') continue;
    if (typeof value === 'number' && Number.isFinite(value) && value >= -10000 && value <= 10000) continue;
    if (typeof value === 'string' && value.length <= 32 && !CONTROL_OR_TAG.test(value)) continue;
    reject('invalid_action', `${label}.${key} is invalid`);
  }
  return obj as Record<string, boolean | number | string>;
}

function validatePhotoIdInAlbum(bundle: PlayBundleRoot, photoId: string | null): void {
  if (photoId === null) return;
  const pb = profileBundleOf(bundle);
  const album = Array.isArray(pb.album) ? pb.album : [];
  if (!album.some((p: any) => isRecord(p) && p.photoId === photoId && p.characterId === characterIdOf(bundle))) {
    reject('not_owned', 'photo is not in this character album');
  }
}

/** 43 号 H08 同款：照片删除或被淘汰时，清空当前角色各房间照片墙里引用它的相框槽位。 */
function clearPhotoWallRefs(pb: Record<string, any>, photoId: string): void {
  if (!Array.isArray(pb.rooms)) return;
  for (const room of pb.rooms) {
    if (!isRecord(room) || !isRecord(room.photoWall)) continue;
    for (const [instanceId, frames] of Object.entries(room.photoWall)) {
      if (!Array.isArray(frames) || !frames.includes(photoId)) continue;
      room.photoWall = {
        ...room.photoWall,
        [instanceId]: frames.map((id: unknown) => (id === photoId ? null : id)),
      };
    }
  }
}

/**
 * 74 号 A13：我的小屋灯光真实布尔变化（常设灯 setZoneState 的 lightOn 或可搬灯具 setFurnitureState 的 state.on）
 * 才内部记录 interact light:on / light:off，并按权威 currentMap 结算。
 * 非我的小屋本体房间（如甜品店房间）、非布尔值或同值重复写入均不产生事件；
 * 客户端直接提交的 plain interact 灯光事实由 eventIntents 拒绝，不会走到这里。
 */
function applyHomeLightChange(
  pb: Record<string, any>,
  room: Record<string, any>,
  charId: string,
  prevLightOn: boolean,
  nextLightOn: unknown,
  now: number,
  currentMap: PlayMapId,
): void {
  if (room.roomId !== `${charId}:home` || typeof nextLightOn !== 'boolean' || prevLightOn === nextLightOn) return;
  const content = gameContent();
  applyEvent(pb, { type: 'interact', key: nextLightOn ? 'light:on' : 'light:off' }, content, now, undefined, currentMap);
  settle(pb, content, now, undefined, currentMap);
}

/**
 * 对当前角色正文应用一个合法动作。成功后就地修改 bundle；
 * 任何拒绝都抛 PlayActionRejected，调用方用副本/保存点回滚。
 */
export function applyPlayAction(
  bundle: PlayBundleRoot,
  action: PlayAction,
  currentMap: PlayMapId,
  now: number,
  context?: PlayActionContext,
): void {
  if (!isRecord(action) || typeof action.type !== 'string') reject('invalid_action', 'action is missing type');
  if (!(PLAY_ACTION_TYPES as readonly string[]).includes(action.type)) {
    reject('unsupported_action', `action type ${action.type} is not allowed`);
  }
  const pb = profileBundleOf(bundle);
  const charId = characterIdOf(bundle);
  const profile = pb.profile;
  const progress = pb.progress;
  const inventory = pb.inventory;
  let fashionPiecesLoaded = false;
  let fashionPiecesCache: readonly FashionPiece[] | null = null;
  const loadFashionPieces = (): readonly FashionPiece[] | null => {
    if (!fashionPiecesLoaded) {
      fashionPiecesLoaded = true;
      fashionPiecesCache = context && typeof context.userId === 'string' && context.userId
        ? listFashionPieces(context.db.raw, context.userId, charId)
        : null;
    }
    return fashionPiecesCache;
  };

  switch (action.type) {
    case 'setOutfit': {
      const a = action as Extract<PlayAction, { type: 'setOutfit' }>;
      assertKeys(a as any, ['type', 'subject', 'outfit'], 'setOutfit');
      const subject = assertString(a.subject, 64, 'subject', ID_RE);
      const outfit = assertOutfitShape(a.outfit, 'outfit');
      if (subject === 'self') {
        const prev = isRecord(profile.outfit) ? profile.outfit : {};
        const owned = new Set<string>(Array.isArray(inventory.ownedItems) ? inventory.ownedItems.map(String) : []);
        const next: Record<string, string> = { ...prev };
        for (const [slot, id] of Object.entries(outfit)) {
          if (slot === 'bag' || slot === 'wand' || slot === 'hairStyle' || slot === 'hairColor') continue;
          validateOutfitValue(id, slot, {
            owned,
            label: `outfit.${slot}`,
            charId,
            loadPieces: loadFashionPieces,
            requireOwned: true,
            ...(typeof prev[slot] === 'string' ? { allowUnownedStaticIfSameAs: prev[slot] } : {}),
          });
          next[slot] = id;
        }
        // 保持服务端权威槽位语义
        for (const slot of ['bag', 'wand', 'hairStyle', 'hairColor']) if (prev[slot] !== undefined) next[slot] = prev[slot];
        profile.outfit = next;
      } else {
        if (!isRecord(pb.npcs)) pb.npcs = { characterId: charId, outfits: {}, friendship: {}, flags: {} };
        if (!isRecord(pb.npcs.outfits)) pb.npcs.outfits = {};
        const savedOutfit = isRecord(pb.npcs.outfits[subject]) ? (pb.npcs.outfits[subject] as Record<string, string>) : null;
        const prev: Record<string, string> = savedOutfit ?? {};
        const owned = new Set<string>(Array.isArray(inventory.ownedItems) ? inventory.ownedItems.map(String) : []);
        const next: Record<string, string> = { ...prev };
        for (const [slot, id] of Object.entries(outfit)) {
          validateOutfitValue(id, slot, {
            owned,
            label: `npcOutfit.${slot}`,
            charId,
            loadPieces: loadFashionPieces,
            requireOwned: false,
            allowFashionReferences: false,
          });
          next[slot] = id;
        }
        pb.npcs.outfits[subject] = next;
        // 70 号：客人换装的服务/心愿推进只在权威当前地图为 boutique 时计入；
        // 其他地图仍正常保存 setOutfit 穿搭，但不产生 serve 或任务推进。
        if (currentMap === 'boutique') {
          const npcLook = gameContent().npcs.get(subject)?.look;
          const baseOutfit: Record<string, string> =
            isRecord(npcLook) && isRecord(npcLook.outfit) ? (npcLook.outfit as Record<string, string>) : {};
          applyFashionIntent(pb, subject, savedOutfit ?? baseOutfit, now);
        }
      }
      break;
    }
    case 'setAppearance': {
      const a = action as Extract<PlayAction, { type: 'setAppearance' }>;
      assertKeys(a as any, ['type', 'appearance'], 'setAppearance');
      const appearance = assertObject(a.appearance, 'appearance');
      assertKeys(appearance, ['skin', 'eyes', 'bodyType'], 'appearance');
      const current = isRecord(profile.appearance) ? profile.appearance : {};
      if (appearance.eyes !== undefined && appearance.eyes !== current.eyes) reject('not_authorized', 'eye color is a beauty-service field');
      if (appearance.skin !== undefined && !['peach', 'cream', 'honey', 'cocoa'].includes(appearance.skin)) reject('invalid_action', 'skin is invalid');
      if (appearance.bodyType !== undefined && appearance.bodyType !== 'girl' && appearance.bodyType !== 'boy') reject('invalid_action', 'bodyType is invalid');
      const next = { ...current };
      if (appearance.skin !== undefined) next.skin = appearance.skin;
      if (appearance.bodyType !== undefined) next.bodyType = appearance.bodyType;
      profile.appearance = next;
      break;
    }
    case 'setNickname': {
      const a = action as Extract<PlayAction, { type: 'setNickname' }>;
      assertKeys(a as any, ['type', 'nickname'], 'setNickname');
      const nickname = assertString(a.nickname, 24, 'nickname').trim();
      if (!nickname || nickname.length > 12) reject('invalid_action', 'nickname must be 1–12 characters');
      profile.nickname = nickname;
      break;
    }
    case 'renamePet': {
      const a = action as Extract<PlayAction, { type: 'renamePet' }>;
      assertKeys(a as any, ['type', 'name'], 'renamePet');
      const name = assertString(a.name, 24, 'pet name').trim();
      if (!name || name.length > 8) reject('invalid_action', 'pet name must be 1–8 characters');
      if (!isRecord(pb.pet)) reject('invalid_state', 'pet is missing');
      pb.pet.name = name;
      break;
    }
    case 'petAccessory': {
      const a = action as Extract<PlayAction, { type: 'petAccessory' }>;
      assertKeys(a as any, ['type', 'itemId'], 'petAccessory');
      const itemId = assertString(a.itemId, 40, 'itemId', ID_RE);
      if (!isRecord(pb.pet)) reject('invalid_state', 'pet is missing');
      const petKind = pb.pet.kind;
      if (isFashionInstanceReference(itemId)) {
        const result = checkOwnedPetAccessoryReference(itemId, petKind, loadFashionPieces(), charId);
        if (!result.ok) reject(result.reason, `petAccessory: ${result.message}`);
      } else {
        const item = contentItem(gameContent(), itemId);
        if (!item || item.slot !== 'petAcc') reject('invalid_action', 'itemId is not a pet accessory');
        if (item.fashionPet !== undefined && item.fashionPet !== petKind) {
          reject('invalid_action', 'pet accessory does not match pet kind');
        }
        const owned = new Set(Array.isArray(inventory.ownedItems) ? inventory.ownedItems.map(String) : []);
        if (!item.none && !isFreeToUse(item as GrantSubject) && !owned.has(itemId)) reject('not_owned', 'pet accessory is not owned');
      }
      pb.pet.accessory = itemId;
      break;
    }
    case 'setPetSpot': {
      const a = action as Extract<PlayAction, { type: 'setPetSpot' }>;
      assertKeys(a as any, ['type', 'spot'], 'setPetSpot');
      requireHomeMap(currentMap);
      const spot = assertObject(a.spot, 'spot');
      if (spot.kind === 'floor') {
        assertKeys(spot, ['kind', 'x', 'y'], 'spot');
        const x = assertNumber(spot.x, 0, 1, 'spot.x');
        const y = assertNumber(spot.y, 0, 1, 'spot.y');
        const room = resolveRoom(bundle, 'home');
        room.petSpot = { kind: 'floor', x, y };
      } else if (spot.kind === 'furniture') {
        assertKeys(spot, ['kind', 'instanceId', 'relation', 'x', 'y'], 'spot');
        const instanceId = assertString(spot.instanceId, 64, 'spot.instanceId', ID_RE);
        if (spot.relation !== 'on' && spot.relation !== 'under') reject('invalid_action', 'spot.relation is invalid');
        const room = resolveRoom(bundle, 'home');
        const furniture = Array.isArray(room.furniture) ? room.furniture : [];
        const placed = furniture.find((f: any) => f?.instanceId === instanceId);
        if (!isRecord(placed)) reject('invalid_state', 'furniture instance is not placed');
        const content = gameContent();
        const def = typeof placed.furnitureId === 'string' ? content.furniture.get(placed.furnitureId) : undefined;
        if (!def?.canHoldPet) reject('invalid_action', '这里不能待哦');
        room.petSpot = { kind: 'furniture', instanceId, relation: spot.relation };
        applyEvent(pb, { type: 'petPlace', furniture: String(def.id), relation: spot.relation }, content, now);
        settle(pb, content, now);
      } else {
        reject('invalid_action', 'spot.kind is invalid');
      }
      break;
    }
    case 'setSettings': {
      const a = action as Extract<PlayAction, { type: 'setSettings' }>;
      assertKeys(a as any, ['type', 'patch'], 'setSettings');
      const patch = validateSettingsPatch(a.patch);
      pb.settings = { ...(isRecord(pb.settings) ? pb.settings : {}), ...clone(patch), characterId: charId };
      break;
    }
    case 'setRoomTheme': {
      const a = action as Extract<PlayAction, { type: 'setRoomTheme' }>;
      assertKeys(a as any, ['type', 'room', 'themeId'], 'setRoomTheme');
      requireHomeMap(currentMap);
      const room = resolveRoom(bundle, a.room);
      const themeId = assertString(a.themeId, 32, 'themeId', /^[A-Za-z0-9_-]+$/);
      const ownedThemes = new Set(Array.isArray(inventory.ownedThemes) ? inventory.ownedThemes.map(String) : []);
      if (!ownedThemes.has(themeId) && themeId !== 'strawberry') reject('not_owned', 'theme is not owned');
      room.themeId = themeId;
      if (room.roomId === `${charId}:home`) profile.themeId = themeId;
      break;
    }
    case 'setAmbience': {
      const a = action as Extract<PlayAction, { type: 'setAmbience' }>;
      assertKeys(a as any, ['type', 'room', 'time', 'weather'], 'setAmbience');
      requireHomeMap(currentMap);
      if (a.time === undefined && a.weather === undefined) reject('invalid_action', 'ambience needs time or weather');
      if (a.time !== undefined && !ROOM_TIMES.has(a.time)) reject('invalid_action', 'time is invalid');
      if (a.weather !== undefined && !ROOM_WEATHERS.has(a.weather)) reject('invalid_action', 'weather is invalid');
      const room = resolveRoom(bundle, a.room);
      const ambience = isRecord(room.ambience) ? room.ambience : { time: 'day', weather: 'sunny' };
      room.ambience = {
        time: a.time ?? ambience.time ?? 'day',
        weather: a.weather ?? ambience.weather ?? 'sunny',
      };
      break;
    }
    case 'setCurtains': {
      const a = action as Extract<PlayAction, { type: 'setCurtains' }>;
      assertKeys(a as any, ['type', 'room', 'open'], 'setCurtains');
      requireHomeMap(currentMap);
      const open = assertBool(a.open, 'open');
      const room = resolveRoom(bundle, a.room);
      room.curtainsOpen = open;
      break;
    }
    case 'setZoneTheme': {
      const a = action as Extract<PlayAction, { type: 'setZoneTheme' }>;
      assertKeys(a as any, ['type', 'room', 'zone', 'themeId'], 'setZoneTheme');
      requireHomeMap(currentMap);
      if (typeof a.zone !== 'string' || !ZONE_IDS.has(a.zone)) reject('invalid_action', 'zone is invalid');
      const themeId = assertString(a.themeId, 32, 'themeId', /^[A-Za-z0-9_-]+$/);
      const room = resolveRoom(bundle, a.room);
      if (!isRecord(room.zoneThemes)) room.zoneThemes = {};
      room.zoneThemes[a.zone] = themeId;
      break;
    }
    case 'setZoneState': {
      const a = action as Extract<PlayAction, { type: 'setZoneState' }>;
      assertKeys(a as any, ['type', 'room', 'zone', 'patch'], 'setZoneState');
      requireHomeMap(currentMap);
      if (typeof a.zone !== 'string' || !ZONE_IDS.has(a.zone)) reject('invalid_action', 'zone is invalid');
      const patch = assertObject(a.patch, 'patch');
      assertKeys(patch, ['curtainsOpen', 'curtainRatio', 'lightOn', 'floorPattern'], 'zone patch');
      if (!Object.keys(patch).length) reject('invalid_action', 'zone patch is empty');
      if (patch.curtainsOpen !== undefined) assertBool(patch.curtainsOpen, 'curtainsOpen');
      if (patch.lightOn !== undefined) assertBool(patch.lightOn, 'lightOn');
      if (patch.curtainRatio !== undefined) assertNumber(patch.curtainRatio, 0, 1, 'curtainRatio');
      if (patch.floorPattern !== undefined && !FLOOR_PATTERNS.has(patch.floorPattern)) reject('invalid_action', 'floorPattern is invalid');
      const room = resolveRoom(bundle, a.room);
      const prevZoneState: Record<string, any> = isRecord(room.zoneStates) && isRecord(room.zoneStates[a.zone]) ? room.zoneStates[a.zone] : {};
      const prevLightOn = Boolean(prevZoneState.lightOn);
      if (!isRecord(room.zoneStates)) room.zoneStates = {};
      room.zoneStates[a.zone] = { ...prevZoneState, ...clone(patch) };
      // 常设灯具（如卧室床头灯）走 setZoneState：仅我的小屋灯光真实变化时推进 interact 事件并按 currentMap 结算。
      applyHomeLightChange(pb, room, charId, prevLightOn, patch.lightOn, now, currentMap);
      break;
    }
    case 'place': {
      const a = action as Extract<PlayAction, { type: 'place' }>;
      assertKeys(a as any, ['type', 'room', 'instanceId', 'x', 'y', 'rotation', 'z'], 'place');
      requireHomeMap(currentMap);
      const instanceId = assertString(a.instanceId, 64, 'instanceId', ID_RE);
      const x = assertInt(a.x, HOME_SAVE_PLACED_MIN_COL, HOME_SAVE_PLACED_MAX_COL, 'x');
      const y = assertInt(a.y, -20, 20, 'y');
      const rotation = assertInt(a.rotation, 0, 3, 'rotation');
      const z = assertInt(a.z, -9, 9, 'z');
      assertPlacedBounds(x, y, rotation, z);
      const owned = Array.isArray(inventory.furniture) ? inventory.furniture : [];
      const ownedItem = owned.find((f: any) => isRecord(f) && f.instanceId === instanceId);
      if (!ownedItem) reject('not_owned', 'furniture instance is not owned');
      const room = resolveRoom(bundle, a.room);
      if (!Array.isArray(room.furniture)) room.furniture = [];
      const idx = room.furniture.findIndex((f: any) => f?.instanceId === instanceId);
      const prev = idx >= 0 ? room.furniture[idx] : null;
      if (idx < 0 && room.furniture.length >= 200) reject('limit_exceeded', 'room furniture limit reached');
      const placed = {
        instanceId,
        furnitureId: String(ownedItem.furnitureId),
        x,
        y,
        rotation,
        z,
        state: isRecord(prev?.state) ? prev.state : {},
        placedAt: prev?.placedAt ?? now,
      };
      if (idx >= 0) room.furniture[idx] = placed;
      else room.furniture.push(placed);
      const roomKind = room.roomId === `${charId}:home` ? 'home' : 'bakery';
      const content = gameContent();
      applyEvent(pb, { type: 'place', room: roomKind, furniture: placed.furnitureId }, content, now);
      settle(pb, content, now);
      break;
    }
    case 'storeFurniture': {
      const a = action as Extract<PlayAction, { type: 'storeFurniture' }>;
      assertKeys(a as any, ['type', 'room', 'instanceId'], 'storeFurniture');
      requireHomeMap(currentMap);
      const instanceId = assertString(a.instanceId, 64, 'instanceId', ID_RE);
      const room = resolveRoom(bundle, a.room);
      if (!Array.isArray(room.furniture)) room.furniture = [];
      const idx = room.furniture.findIndex((f: any) => f?.instanceId === instanceId);
      if (idx < 0) reject('invalid_state', 'furniture instance is not placed');
      room.furniture.splice(idx, 1);
      break;
    }
    case 'setFurnitureState': {
      const a = action as Extract<PlayAction, { type: 'setFurnitureState' }>;
      assertKeys(a as any, ['type', 'room', 'instanceId', 'state'], 'setFurnitureState');
      requireHomeMap(currentMap);
      const instanceId = assertString(a.instanceId, 64, 'instanceId', ID_RE);
      const state = validateSceneState(a.state, 20, 'state');
      const room = resolveRoom(bundle, a.room);
      const item = (Array.isArray(room.furniture) ? room.furniture : []).find((f: any) => f?.instanceId === instanceId);
      if (!item) reject('invalid_state', 'furniture instance is not placed');
      // 与客户端 rules.ts setFurnitureState 一致按键合并（state 本就是局部补丁），避免无关字段 patch 把 on 清掉；
      // 合并后仍须满足存档单实例 state 最多 20 键的约束，且在改状态与发事件前完成拒绝。
      const prevState: Record<string, string | boolean> = isRecord(item.state) ? item.state : {};
      const prevLightOn = Boolean(prevState.on);
      const mergedState = { ...prevState, ...state };
      if (Object.keys(mergedState).length > 20) reject('invalid_action', 'state has too many fields');
      item.state = mergedState;
      // 74 号 A13：仅内容目录 interactive 含 light 的家具（台灯/小夜灯/star_tent 等，不硬编码家具名）
      // 在其灯光布尔 state.on 真实变化时计灯光事件；普通非灯具或无关字段 patch 不触发。
      const def = typeof item.furnitureId === 'string' ? gameContent().furniture.get(item.furnitureId) : undefined;
      if (Array.isArray(def?.interactive) && def.interactive.includes('light')) {
        applyHomeLightChange(pb, room, charId, prevLightOn, state.on, now, currentMap);
      }
      break;
    }
    case 'saveLayout': {
      const a = action as Extract<PlayAction, { type: 'saveLayout' }>;
      assertKeys(a as any, ['type', 'room', 'name', 'layoutId'], 'saveLayout');
      requireHomeMap(currentMap);
      const name = assertString(a.name, 24, 'name').trim();
      if (!name || name.length > 12) reject('invalid_action', 'layout name must be 1–12 characters');
      const room = resolveRoom(bundle, a.room);
      if (!Array.isArray(room.layouts)) room.layouts = [];
      const layoutId = a.layoutId !== undefined ? assertString(a.layoutId, 64, 'layoutId', ID_RE) : `layout_${randomBytes(6).toString('hex')}`;
      const snapshot = { id: layoutId, name, themeId: String(room.themeId ?? 'strawberry'), furniture: clone(Array.isArray(room.furniture) ? room.furniture : []) };
      const idx = room.layouts.findIndex((l: any) => l?.id === layoutId);
      if (idx >= 0) room.layouts[idx] = snapshot;
      else {
        if (room.layouts.length >= 3) reject('limit_exceeded', 'layout limit reached');
        room.layouts.push(snapshot);
      }
      break;
    }
    case 'applyLayout': {
      const a = action as Extract<PlayAction, { type: 'applyLayout' }>;
      assertKeys(a as any, ['type', 'room', 'layoutId'], 'applyLayout');
      requireHomeMap(currentMap);
      const layoutId = assertString(a.layoutId, 64, 'layoutId', ID_RE);
      const room = resolveRoom(bundle, a.room);
      const layout = (Array.isArray(room.layouts) ? room.layouts : []).find((l: any) => l?.id === layoutId);
      if (!layout) reject('invalid_state', 'layout not found');
      const owned = new Set((Array.isArray(inventory.furniture) ? inventory.furniture : []).map((f: any) => f?.instanceId));
      const furniture = Array.isArray(layout.furniture) ? layout.furniture : [];
      if (furniture.length > 200 || furniture.some((f: any) => !isRecord(f) || !owned.has(f.instanceId))) {
        reject('conflict', 'layout references furniture no longer owned');
      }
      room.furniture = clone(furniture);
      if (typeof layout.themeId === 'string' && layout.themeId) room.themeId = layout.themeId;
      if (room.roomId === `${charId}:home` && typeof layout.themeId === 'string') profile.themeId = layout.themeId;
      break;
    }
    case 'deleteLayout': {
      const a = action as Extract<PlayAction, { type: 'deleteLayout' }>;
      assertKeys(a as any, ['type', 'room', 'layoutId'], 'deleteLayout');
      requireHomeMap(currentMap);
      const layoutId = assertString(a.layoutId, 64, 'layoutId', ID_RE);
      const room = resolveRoom(bundle, a.room);
      if (!Array.isArray(room.layouts)) room.layouts = [];
      const idx = room.layouts.findIndex((l: any) => l?.id === layoutId);
      if (idx < 0) reject('invalid_state', 'layout not found');
      room.layouts.splice(idx, 1);
      break;
    }
    case 'savePreset': {
      const a = action as Extract<PlayAction, { type: 'savePreset' }>;
      assertKeys(a as any, ['type', 'name', 'outfit', 'presetId'], 'savePreset');
      const name = assertString(a.name, 24, 'name').trim();
      if (!name || name.length > 8) reject('invalid_action', 'preset name must be 1–8 characters');
      const outfit = assertOutfitShape(a.outfit, 'outfit');
      const owned = new Set<string>(Array.isArray(inventory.ownedItems) ? inventory.ownedItems.map(String) : []);
      for (const [slot, id] of Object.entries(outfit)) {
        validateOutfitValue(id, slot, {
          owned,
          label: `preset.outfit.${slot}`,
          charId,
          loadPieces: loadFashionPieces,
          requireOwned: true,
        });
      }
      const presetId = a.presetId !== undefined ? assertString(a.presetId, 64, 'presetId', ID_RE) : `preset_${randomBytes(6).toString('hex')}`;
      if (!Array.isArray(inventory.presets)) inventory.presets = [];
      const idx = inventory.presets.findIndex((p: any) => p?.id === presetId);
      const preset = { id: presetId, name, outfit };
      if (idx >= 0) inventory.presets[idx] = preset;
      else {
        if (inventory.presets.length >= 20) reject('limit_exceeded', 'preset limit reached');
        inventory.presets.push(preset);
      }
      break;
    }
    case 'saveFashionDraft': {
      const a = action as Extract<PlayAction, { type: 'saveFashionDraft' }>;
      applySaveFashionDraft(pb, a, reject);
      break;
    }
    case 'deletePreset': {
      const a = action as Extract<PlayAction, { type: 'deletePreset' }>;
      assertKeys(a as any, ['type', 'presetId'], 'deletePreset');
      const presetId = assertString(a.presetId, 64, 'presetId', ID_RE);
      if (!Array.isArray(inventory.presets)) inventory.presets = [];
      const idx = inventory.presets.findIndex((p: any) => p?.id === presetId);
      if (idx < 0) reject('invalid_state', 'preset not found');
      inventory.presets.splice(idx, 1);
      break;
    }
    case 'setSceneItems': {
      const a = action as Extract<PlayAction, { type: 'setSceneItems' }>;
      assertKeys(a as any, ['type', 'room', 'items'], 'setSceneItems');
      requireHomeMap(currentMap);
      if (!Array.isArray(a.items) || a.items.length > 48) reject('invalid_action', 'items is invalid');
      const room = resolveRoom(bundle, a.room);
      const items = a.items.map((raw) => {
        const item = assertObject(raw, 'scene item');
        assertKeys(item, ['instanceId', 'defId', 'location', 'state'], 'scene item');
        const instanceId = assertString(item.instanceId, 64, 'sceneItem.instanceId', ID_RE);
        const defId = assertString(item.defId, 64, 'sceneItem.defId', ID_RE);
        const location = assertObject(item.location, 'sceneItem.location');
        validateSceneItemLocation(location);
        const state = validateSceneItemState(item.state ?? {}, 'sceneItem.state');
        return { instanceId, defId, location, state };
      });
      const isHomeRoom = String(room.roomId ?? '').endsWith(':home');
      const existingBase =
        Array.isArray(room.sceneItems) && room.sceneItems.length > 0
          ? [...room.sceneItems]
          : isHomeRoom
            ? defaultBedroomItems()
            : [];
      if (isHomeRoom && existingBase.length > 0) {
        const seenIds = new Set(existingBase.map((it: any) => String(it?.instanceId ?? '')));
        for (const seed of defaultBedroomItems()) {
          if (!seenIds.has(String(seed.instanceId))) {
            existingBase.push(seed);
            seenIds.add(String(seed.instanceId));
          }
        }
      }
      room.sceneItems = mergeSceneMoves(existingBase, items, reject);
      const pantry = isRecord(inventory.pantry) ? inventory.pantry : {};
      const treats = isRecord(inventory.treats) ? inventory.treats : {};
      const ownedItems = Array.isArray(inventory.ownedItems) ? inventory.ownedItems : [];
      const phys = normalizePhysicalInventory(inventory.physical, charId, pantry, treats, ownedItems);
      const nextHands = handSlotsAfterSceneItemTransfer(phys.hands, room.sceneItems as any);
      if (nextHands !== phys.hands) {
        inventory.physical = normalizePhysicalInventory({ ...phys, hands: nextHands }, charId, pantry, treats, ownedItems);
      }
      break;
    }
    case 'updateSceneItemState': {
      const a = action as Extract<PlayAction, { type: 'updateSceneItemState' }>;
      assertKeys(a as any, ['type', 'room', 'instanceId', 'state'], 'updateSceneItemState');
      requireHomeMap(currentMap);
      const instanceId = assertString(a.instanceId, 64, 'instanceId', ID_RE);
      const patch = validateSceneItemState(a.state, 'state');
      const room = resolveRoom(bundle, a.room);
      const item = (Array.isArray(room.sceneItems) ? room.sceneItems : []).find((it: any) => it?.instanceId === instanceId);
      if (!item) reject('invalid_state', 'scene item not found');
      item.state = { ...(isRecord(item.state) ? item.state : {}), ...patch };
      break;
    }
    case 'setSelectedRecipeKey': {
      const a = action as Extract<PlayAction, { type: 'setSelectedRecipeKey' }>;
      assertKeys(a as any, ['type', 'recipeKey'], 'setSelectedRecipeKey');
      if (a.recipeKey !== null) assertString(a.recipeKey, 80, 'recipeKey', /^[A-Za-z0-9_:-]+$/);
      if (!isRecord(inventory.physical)) inventory.physical = {};
      inventory.physical.selectedRecipeKey = a.recipeKey;
      break;
    }
    case 'kitchenWorkPreference': {
      const a = action as Extract<PlayAction, { type: 'kitchenWorkPreference' }>;
      assertKeys(a as any, ['type', 'workId', 'name', 'hidden'], 'kitchenWorkPreference');
      const workId = assertString(a.workId, 80, 'workId', ID_RE);
      if (a.name !== undefined && (typeof a.name !== 'string' || a.name.length > 12 || CONTROL_OR_TAG.test(a.name))) reject('invalid_action', 'name is invalid');
      if (a.hidden !== undefined) assertBool(a.hidden, 'hidden');
      const works = Array.isArray(inventory.physical?.kitchenV1?.works) ? inventory.physical.kitchenV1.works : [];
      if (!works.some((w: any) => w?.workId === workId)) reject('not_owned', 'work is not in kitchen history');
      if (!isRecord(inventory.kitchenWorkPrefs)) inventory.kitchenWorkPrefs = {};
      if (!inventory.kitchenWorkPrefs[workId] && Object.keys(inventory.kitchenWorkPrefs).length >= 30) reject('limit_exceeded', 'kitchen work preference limit reached');
      const next: Record<string, unknown> = {};
      if (a.name !== undefined && a.name !== '') next.name = a.name;
      if (a.hidden !== undefined) next.hidden = a.hidden;
      if (Object.keys(next).length) inventory.kitchenWorkPrefs[workId] = next;
      else delete inventory.kitchenWorkPrefs[workId];
      break;
    }
    case 'savePhoto': {
      const a = action as Extract<PlayAction, { type: 'savePhoto' }>;
      assertKeys(a as any, ['type', 'photo'], 'savePhoto');
      const input = assertObject(a.photo, 'photo');
      assertKeys(
        input,
        ['photoId', 'sceneId', 'createdAt', 'background', 'expression', 'pose', 'look', 'subjectName', 'stickers', 'svg', 'pngRef'],
        'photo',
      );
      const content = gameContent();
      const background = assertString(input.background, 32, 'photo.background');
      const bg = contentBackground(content, background);
      if (!bg) reject('invalid_action', 'photo.background is invalid');
      const sceneId = assertString(input.sceneId, 32, 'photo.sceneId');
      if (input.createdAt !== undefined) assertInt(input.createdAt, 0, 4_102_444_800_000, 'photo.createdAt');
      if (typeof input.expression !== 'string' || !PHOTO_EXPRESSIONS.has(input.expression)) {
        reject('invalid_action', 'photo.expression is invalid');
      }
      if (typeof input.pose !== 'string' || !PHOTO_POSES.has(input.pose)) {
        reject('invalid_action', 'photo.pose is invalid');
      }

      const lookInput = assertObject(input.look, 'photo.look');
      assertKeys(lookInput, ['appearance', 'outfit'], 'photo.look');
      const appearanceInput = assertObject(lookInput.appearance, 'photo.look.appearance');
      assertKeys(appearanceInput, ['skin', 'eyes', 'bodyType'], 'photo.look.appearance');
      if (typeof appearanceInput.skin !== 'string' || !(SAVE_SKIN_IDS as readonly string[]).includes(appearanceInput.skin)) {
        reject('invalid_action', 'photo.look.appearance.skin is invalid');
      }
      if (typeof appearanceInput.eyes !== 'string' || !(SAVE_EYE_IDS as readonly string[]).includes(appearanceInput.eyes)) {
        reject('invalid_action', 'photo.look.appearance.eyes is invalid');
      }
      if (appearanceInput.bodyType !== undefined && appearanceInput.bodyType !== 'girl' && appearanceInput.bodyType !== 'boy') {
        reject('invalid_action', 'photo.look.appearance.bodyType is invalid');
      }
      const cleanAppearance: Record<string, string> = { skin: appearanceInput.skin, eyes: appearanceInput.eyes };
      if (appearanceInput.bodyType !== undefined) cleanAppearance.bodyType = appearanceInput.bodyType;
      const outfitInput = assertObject(lookInput.outfit, 'photo.look.outfit');
      const cleanOutfit: Record<string, string> = { ...(isRecord(profile?.outfit) ? profile.outfit : {}) };
      for (const [slot, value] of Object.entries(outfitInput)) {
        if (!(SAVE_SLOTS as readonly string[]).includes(slot)) reject('invalid_action', `photo.look.outfit has unknown slot ${slot}`);
        cleanOutfit[slot] = assertString(value, 40, `photo.look.outfit.${slot}`);
      }
      for (const slot of SAVE_SLOTS) {
        if ((SAVE_OPTIONAL_SLOTS as readonly string[]).includes(slot)) continue;
        if (typeof cleanOutfit[slot] !== 'string' || !cleanOutfit[slot]) reject('invalid_action', `photo.look.outfit.${slot} is missing`);
      }

      if (typeof input.subjectName !== 'string' || input.subjectName.length > 24 || CONTROL_OR_TAG.test(input.subjectName)) {
        reject('invalid_action', 'photo.subjectName is invalid');
      }
      const rawStickers: unknown = input.stickers === undefined ? [] : input.stickers;
      if (!Array.isArray(rawStickers) || rawStickers.length > 8) reject('invalid_action', 'photo.stickers is invalid');
      const stickers = rawStickers.map((raw, index) => {
        const st = assertObject(raw, `photo.stickers[${index}]`);
        assertKeys(st, ['id', 'x', 'y', 'size'], `photo.stickers[${index}]`);
        return {
          id: assertString(st.id, 48, `photo.stickers[${index}].id`),
          x: assertNumber(st.x, 0, 1, `photo.stickers[${index}].x`),
          y: assertNumber(st.y, 0, 1, `photo.stickers[${index}].y`),
          size: assertNumber(st.size, 16, 200, `photo.stickers[${index}].size`),
        };
      });
      if (typeof input.svg !== 'string' || input.svg.length < 1 || input.svg.length > 600_000) {
        reject('invalid_action', 'photo.svg is invalid');
      }
      let pngRef: { sha256: string; bytes: number } | undefined;
      if (input.pngRef !== undefined) {
        const ref = assertObject(input.pngRef, 'photo.pngRef');
        assertKeys(ref, ['sha256', 'bytes'], 'photo.pngRef');
        pngRef = {
          sha256: assertString(ref.sha256, 64, 'photo.pngRef.sha256', /^[a-f0-9]{64}$/),
          bytes: assertInt(ref.bytes, 1, MAX_PHOTO_BYTES, 'photo.pngRef.bytes'),
        };
      }

      if (!Array.isArray(pb.album)) pb.album = [];
      const album = pb.album as any[];
      let photoId: string;
      if (input.photoId !== undefined) {
        photoId = assertString(input.photoId, 80, 'photo.photoId', ID_RE);
        if (album.some((p) => isRecord(p) && p.photoId === photoId)) reject('conflict', 'photoId already exists in this album');
      } else {
        do {
          photoId = `p_${randomBytes(8).toString('hex')}`;
        } while (album.some((p) => isRecord(p) && p.photoId === photoId));
      }

      // 相册满了：按 createdAt 找最早的一张淘汰（不依赖数组顺序），相框引用同步清空
      const maxPhotos = Number(content.economy.maxPhotos) || 60;
      while (album.length >= maxPhotos && album.length > 0) {
        let oldestIndex = 0;
        for (let i = 1; i < album.length; i++) {
          if ((Number(album[i]?.createdAt) || 0) < (Number(album[oldestIndex]?.createdAt) || 0)) oldestIndex = i;
        }
        const [evicted] = album.splice(oldestIndex, 1);
        if (evicted && typeof evicted.photoId === 'string') clearPhotoWallRefs(pb, evicted.photoId);
      }

      album.push({
        photoId,
        characterId: charId,
        sceneId,
        createdAt: now,
        background: String(bg.id ?? background),
        expression: input.expression,
        pose: input.pose,
        look: { appearance: cleanAppearance, outfit: cleanOutfit },
        subjectName: input.subjectName,
        stickers,
        svg: input.svg,
        ...(pngRef ? { pngRef } : {}),
      });
      break;
    }
    case 'deletePhoto': {
      const a = action as Extract<PlayAction, { type: 'deletePhoto' }>;
      assertKeys(a as any, ['type', 'photoId'], 'deletePhoto');
      const photoId = assertString(a.photoId, 80, 'photoId', ID_RE);
      validatePhotoIdInAlbum(bundle, photoId);
      const album = Array.isArray(pb.album) ? pb.album : [];
      pb.album = album.filter((p: any) => !(isRecord(p) && p.photoId === photoId));
      clearPhotoWallRefs(pb, photoId);
      break;
    }
    case 'setPhotoFrame': {
      const a = action as Extract<PlayAction, { type: 'setPhotoFrame' }>;
      assertKeys(a as any, ['type', 'room', 'instanceId', 'frame', 'photoId'], 'setPhotoFrame');
      requireHomeMap(currentMap);
      const instanceId = assertString(a.instanceId, 64, 'instanceId', ID_RE);
      const frame = assertInt(a.frame, 0, 2, 'frame');
      const photoId = a.photoId === null ? null : assertString(a.photoId, 80, 'photoId', ID_RE);
      validatePhotoIdInAlbum(bundle, photoId);
      const room = resolveRoom(bundle, a.room);
      if (!Array.isArray(room.furniture) || !room.furniture.some((f: any) => f?.instanceId === instanceId)) reject('invalid_state', 'frame furniture is not placed');
      if (!isRecord(room.photoWall)) room.photoWall = {};
      const frames = Array.isArray(room.photoWall[instanceId]) && room.photoWall[instanceId].length === 3
        ? [...room.photoWall[instanceId]]
        : [null, null, null];
      frames[frame] = photoId;
      room.photoWall[instanceId] = frames;
      break;
    }
    case 'saveCustomRecipe': {
      const a = action as Extract<PlayAction, { type: 'saveCustomRecipe' }>;
      assertKeys(a as any, ['type', 'recipe'], 'saveCustomRecipe');
      const recipe = assertObject(a.recipe, 'recipe');
      assertKeys(recipe, ['name', 'recipe', 'toppings'], 'recipe');
      const name = assertString(recipe.name, 24, 'name').trim();
      if (!name || name.length > 12) reject('invalid_action', 'recipe name must be 1–12 characters');
      const base = assertString(recipe.recipe, 32, 'recipe', /^[A-Za-z0-9_-]+$/);
      if (!Array.isArray(recipe.toppings) || recipe.toppings.length > 8) reject('invalid_action', 'toppings is invalid');
      const toppings = recipe.toppings.map((t: unknown) => assertString(t, 32, 'topping'));
      if (!Array.isArray(inventory.customRecipes)) inventory.customRecipes = [];
      if (inventory.customRecipes.length >= 30) reject('limit_exceeded', 'custom recipe limit reached');
      const id = `cr_${randomBytes(6).toString('hex')}`;
      inventory.customRecipes.push({ id, name, recipe: base, toppings, createdAt: now });
      break;
    }
    case 'deleteCustomRecipe': {
      const a = action as Extract<PlayAction, { type: 'deleteCustomRecipe' }>;
      assertKeys(a as any, ['type', 'id'], 'deleteCustomRecipe');
      const id = assertString(a.id, 64, 'id', ID_RE);
      if (!Array.isArray(inventory.customRecipes)) inventory.customRecipes = [];
      const idx = inventory.customRecipes.findIndex((r: any) => r?.id === id);
      if (idx < 0) reject('invalid_state', 'custom recipe not found');
      inventory.customRecipes.splice(idx, 1);
      break;
    }
    case 'gardenPlant': {
      const a = action as Extract<PlayAction, { type: 'gardenPlant' }>;
      assertKeys(a as any, ['type', 'plot', 'flower'], 'gardenPlant');
      requireGardenMap(currentMap);
      const plot = assertInt(a.plot, 0, 3, 'plot');
      const flower = assertString(a.flower, 16, 'flower');
      if (!FLOWER_IDS.has(flower)) reject('invalid_action', 'flower is invalid');
      const garden = ensureGarden(pb, charId);
      const slot = garden.plots[plot];
      if (!slot) reject('invalid_state', 'plot is missing');
      if (slot.stage !== 0) reject('conflict', 'plot is busy');
      slot.flower = flower;
      slot.stage = 1;
      break;
    }
    case 'gardenCare': {
      const a = action as Extract<PlayAction, { type: 'gardenCare' }>;
      assertKeys(a as any, ['type', 'plot'], 'gardenCare');
      requireGardenMap(currentMap);
      const plot = assertInt(a.plot, 0, 3, 'plot');
      const garden = ensureGarden(pb, charId);
      const slot = garden.plots[plot];
      if (!slot || !slot.flower || slot.stage < 1 || slot.stage > 2) reject('invalid_state', 'plot is not ready');
      slot.stage += 1;
      break;
    }
    case 'gardenHarvest': {
      const a = action as Extract<PlayAction, { type: 'gardenHarvest' }>;
      assertKeys(a as any, ['type', 'plot'], 'gardenHarvest');
      requireGardenMap(currentMap);
      const plot = assertInt(a.plot, 0, 3, 'plot');
      const garden = ensureGarden(pb, charId);
      const slot = garden.plots[plot];
      if (!slot || !slot.flower || slot.stage !== 3) reject('invalid_state', 'flower is not ready');
      const flower = slot.flower;
      slot.flower = null;
      slot.stage = 0;
      if (!isRecord(garden.flowers)) garden.flowers = {};
      garden.flowers[flower] = Math.min(999, Number(garden.flowers[flower] ?? 0) + 2);
      break;
    }
    case 'finishTutorial': {
      assertKeys(action as any, ['type'], 'finishTutorial');
      if (typeof profile.tutorialDone !== 'boolean') profile.tutorialDone = false;
      profile.tutorialDone = true;
      break;
    }
    default: {
      let handled = false;
      try {
        handled = applyProgressIntent(
          pb,
          action,
          currentMap,
          now,
          context
            ? {
                loadFashionPieces,
                loadReadGuideMessage: (messageId: string) => readTrustedGuideMessage(context, charId, messageId),
              }
            : undefined,
        );
      } catch (e) {
        if (e instanceof ProgressIntentError) reject('invalid_action', e.message);
        throw e;
      }
      if (!handled) reject('unsupported_action', 'action type is not supported');
      break;
    }
  }

  if (isRecord(profile)) profile.updatedAt = now;
  if (isRecord(progress)) progress.characterId = charId;
  if (isRecord(inventory)) inventory.characterId = charId;
}

/** 只按当前认证账号 + 当前角色读取 phone_messages 的已读引导回执；未读/他人/不存在都返回 null。 */
function readTrustedGuideMessage(
  context: PlayActionContext,
  characterId: string,
  messageId: string,
): { id: string; senderId: string; guideStepKey: string | null; readAt: string | null } | null {
  if (typeof context.userId !== 'string' || !context.userId || !messageId) return null;
  const row = context.db.raw
    .prepare(
      `SELECT id, sender_id, guide_step_key, read_at
       FROM phone_messages
       WHERE id = ? AND user_id = ? AND character_id = ? AND read_at IS NOT NULL
       LIMIT 1`,
    )
    .get(messageId, context.userId, characterId) as
    | { id: string; sender_id: string; guide_step_key: string | null; read_at: string | null }
    | undefined;
  if (!row || typeof row.read_at !== 'string' || !row.read_at) return null;
  return { id: row.id, senderId: row.sender_id, guideStepKey: row.guide_step_key, readAt: row.read_at };
}

function ensureGarden(pb: Record<string, any>, charId: string): Record<string, any> {
  if (!isRecord(pb.garden)) {
    pb.garden = {
      characterId: charId,
      plots: [0, 1, 2, 3].map((plot) => ({ id: plot, flower: null, stage: 0 })),
      flowers: {},
      bouquets: 0,
    };
  }
  if (!Array.isArray(pb.garden.plots) || pb.garden.plots.length !== 4) {
    pb.garden.plots = [0, 1, 2, 3].map((plot) => ({ id: plot, flower: null, stage: 0 }));
  }
  return pb.garden;
}

function validateSceneItemLocation(location: Record<string, any>): void {
  if (location.kind === 'floor') {
    assertKeys(location, ['kind', 'zoneId', 'x', 'y'], 'sceneItem.location');
    if (!ZONE_IDS.has(location.zoneId)) reject('invalid_action', 'sceneItem zone is invalid');
    if (typeof location.x !== 'number' || !Number.isFinite(location.x) || location.x < HOME_WORLD_MIN_X || location.x > HOME_WORLD_MAX_X) {
      reject('invalid_state', 'sceneItem x is out of bounds');
    }
    const y = assertNumber(location.y, 0, 400, 'sceneItem.location.y');
    void y;
  } else if (location.kind === 'anchor') {
    assertKeys(location, ['kind', 'owner', 'anchorId'], 'sceneItem.location');
    const owner = assertObject(location.owner, 'location.owner');
    assertKeys(owner, ['kind', 'id'], 'location.owner');
    if (!['builtin', 'furniture', 'item', 'actor'].includes(owner.kind)) reject('invalid_action', 'owner kind is invalid');
    assertString(owner.id, 64, 'owner.id');
    assertString(location.anchorId, 32, 'anchorId');
  } else if (location.kind === 'container') {
    assertKeys(location, ['kind', 'owner', 'slotId'], 'sceneItem.location');
    const owner = assertObject(location.owner, 'location.owner');
    assertKeys(owner, ['kind', 'id'], 'location.owner');
    if (!['builtin', 'furniture', 'item', 'actor'].includes(owner.kind)) reject('invalid_action', 'owner kind is invalid');
    assertString(owner.id, 64, 'owner.id');
    assertString(location.slotId, 32, 'slotId');
  } else if (location.kind === 'hand') {
    assertKeys(location, ['kind', 'actorId', 'slot'], 'sceneItem.location');
    if (location.actorId !== 'player' && location.actorId !== 'pet') reject('invalid_action', 'actorId is invalid');
    if (location.slot !== 'left' && location.slot !== 'right') reject('invalid_action', 'hand slot is invalid');
  } else if (location.kind === 'storage') {
    assertKeys(location, ['kind'], 'sceneItem.location');
  } else {
    reject('invalid_action', 'scene item location is invalid');
  }
}

// ───────────────────── 规范化摘要与白名单元数据 ─────────────────────

/** 键排序的稳定 JSON，用来生成规范化业务参数摘要（同内容不同字段顺序摘要一致）。 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return String(JSON.stringify(value));
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(',')}}`;
}

export function actionPayloadHash(item: { mapId: string; dependsOn: readonly string[]; action: unknown }): string {
  return createHash('sha256')
    .update(stableStringify({ mapId: item.mapId, dependsOn: item.dependsOn, action: item.action }))
    .digest('hex');
}

export function domainsForAction(type: PlayActionType): readonly PlayDomainKey[] {
  return PLAY_ACTION_DOMAINS[type] ?? [];
}

/** 动作信封本身的字段白名单（action 内部由 applyPlayAction 逐类型校验）。 */
export function assertEnvelopeShape(raw: unknown, index: number): PlayActionEnvelopeShape {
  const obj = assertObject(raw, `actions[${index}]`);
  assertKeys(obj, ['opId', 'sequence', 'mapId', 'dependsOn', 'action'], `actions[${index}]`);
  const opId = assertString(obj.opId, 80, `actions[${index}].opId`, ID_RE);
  const sequence = assertInt(obj.sequence, 1, Number.MAX_SAFE_INTEGER, `actions[${index}].sequence`);
  const mapId = assertString(obj.mapId, 32, `actions[${index}].mapId`, /^[a-z_]+$/);
  if (!Array.isArray(obj.dependsOn) || obj.dependsOn.length > 32) reject('invalid_action', `actions[${index}].dependsOn is invalid`);
  const dependsOn = obj.dependsOn.map((dep: unknown) => assertString(dep, 80, `actions[${index}].dependsOn`, ID_RE));
  const action = assertObject(obj.action, `actions[${index}].action`);
  return { opId, sequence, mapId: mapId as PlayActionEnvelopeShape['mapId'], dependsOn, action: action as PlayAction };
}

export interface PlayActionEnvelopeShape {
  opId: string;
  sequence: number;
  mapId: PlayMapId;
  dependsOn: string[];
  action: PlayAction;
}
