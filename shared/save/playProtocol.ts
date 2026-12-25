/**
 * 69 号：服务端唯一存档的游玩协议（/api/v1/characters 与同源业务接口）。
 *
 * 只包含两端共用的类型、常量和纯白名单声明，不依赖浏览器或 Node 模块。
 * 客户端不识别持久化格式；这里公开的只是当前角色可玩投影、按业务意图提交的动作、
 * 写入代次/数据代次/版本和逐项回执。
 */
import {
  PROGRESS_INTENT_FIELDS,
  PROGRESS_INTENT_TYPES,
  type ProgressIntent,
} from './progressIntents.ts';
import type { FashionDraft } from './fashionDraft.ts';

/** 协议版本：不兼容的旧客户端应提示更新，不降级为整档上传。 */
export const PLAY_PROTOCOL_VERSION = 1 as const;

/** 当前 SceneId 的 12 个值，与游戏地图注册表保持一致（原 salon 已退役，保留 hair_salon）。 */
export const PLAY_MAP_IDS = [
  'town',
  'home',
  'bakery',
  'shop',
  'album',
  'garden',
  'supermarket',
  'hair_salon',
  'boutique',
  'bank',
  'english',
  'bus_company',
] as const;
export type PlayMapId = (typeof PLAY_MAP_IDS)[number];

/** 已退役的旧地图键：旧客户端/旧地址必须得到“请更新游戏”的安全拒绝，不能命中任何新地图。 */
export const RETIRED_PLAY_MAP_IDS = ['salon'] as const;
export type RetiredPlayMapId = (typeof RETIRED_PLAY_MAP_IDS)[number];
export const PLAY_UPDATE_REQUIRED_MESSAGE = '请更新游戏后重新进入小镇。';
export function isRetiredPlayMapId(value: unknown): value is RetiredPlayMapId {
  return typeof value === 'string' && (RETIRED_PLAY_MAP_IDS as readonly string[]).includes(value);
}

/** 持久域：每个独立进入并承担进度的地图一个域；全局域使用保留键。 */
export const PLAY_DOMAIN_KEYS = [
  'core',
  'home',
  'town',
  'garden',
  'supermarket',
  'shop',
  'bakery',
  'hair_salon',
  'boutique',
  'bank',
  'bus_company',
  'english',
  'album',
] as const;
export type PlayDomainKey = (typeof PLAY_DOMAIN_KEYS)[number];

/** 全局域在 character_domains 里的地图键占位。 */
export const PLAY_GLOBAL_DOMAIN_MAP = '*' as const;

export type PlayActionRejectReason =
  | 'invalid_action'
  | 'unsupported_action'
  | 'dependency_failed'
  | 'wrong_map'
  | 'not_authorized'
  | 'not_owned'
  | 'conflict'
  | 'business_conflict'
  | 'invalid_state'
  | 'limit_exceeded'
  | 'cancelled'
  | 'op_id_reused';

export type PlayReceiptStatus = 'applied' | 'rejected' | 'pending' | 'cancelled' | 'not_found';

export type PlayReceiptKind = 'action' | 'transition' | 'business';

/** 建角时的外观输入（与现有 NewProfileInput 的 appearance 相同语义）。 */
export interface PlayAppearanceInput {
  skin: 'peach' | 'cream' | 'honey' | 'cocoa';
  eyes: 'violet' | 'brown' | 'blue' | 'green';
  bodyType?: 'girl' | 'boy';
}

/** 建角时的宠物选择（与现有 NewProfileInput 的 petKind/petName/petColor 相同语义）。 */
export interface PlayPetChoiceInput {
  kind: 'cat' | 'rabbit' | 'dog' | 'duck';
  name: string;
  color?: string;
}

/** 建角输入：角色 ID 由客户端生成并用于幂等重试；昵称、外观、宠物选择由服务端校验。 */
export interface CreateCharacterRequest {
  characterId: string;
  nickname: string;
  appearance: PlayAppearanceInput;
  pet: PlayPetChoiceInput;
  /** 与现有建角向导相同的可选初始穿搭；省略时服务端使用合法默认穿搭。 */
  outfit?: Partial<Record<PlayClothingSlot, string>>;
  /** 可选初始房间主题；省略时使用服务端合法默认主题。 */
  themeId?: string;
}

export type PlayClothingSlot =
  | 'hairStyle'
  | 'hairColor'
  | 'dress'
  | 'top'
  | 'bottom'
  | 'outerwear'
  | 'shoes'
  | 'socks'
  | 'gloves'
  | 'crown'
  | 'bag'
  | 'wings'
  | 'wand'
  | 'lips'
  | 'blush'
  | 'eyeshadow';

export interface CharacterSummaryDto {
  characterId: string;
  nickname: string;
  appearance: PlayAppearanceInput;
  outfit: Record<string, string>;
  /** 角色卡只展示真实宠物种类与可选颜色，不含名字或状态。 */
  pet: Pick<PlayPetChoiceInput, 'kind' | 'color'>;
  createdAt: number;
  updatedAt: number;
  mapId: PlayMapId;
  lastScene: PlayMapId;
  coins: number;
  version: number;
  dataEpoch: number;
}

export interface CreateCharacterResult {
  characterId: string;
  created: boolean;
  version: number;
  dataEpoch: number;
  mapId: PlayMapId;
  summary: CharacterSummaryDto;
}

export interface ListCharactersResult {
  characters: CharacterSummaryDto[];
  serverTimeMs: number;
}

/** 标签页独立的打开/写入会话。 */
export interface OpenCharacterRequest {
  sessionId: string;
  takeover?: boolean;
}

/** 只读相册索引：没有 SVG/PNG 正文，图片按 sha256 单独读取。 */
export interface PlayAlbumPhotoIndexDto {
  photoId: string;
  characterId: string;
  sceneId: string;
  createdAt: number;
  background: string;
  expression: string;
  pose: string;
  look: {
    appearance: PlayAppearanceInput;
    outfit: Record<string, string>;
  };
  subjectName: string;
  stickers: Array<{ id: string; x: number; y: number; size: number }>;
  pngRef?: { sha256: string; bytes: number };
}

export interface PlayAlbumIndexDto {
  items: PlayAlbumPhotoIndexDto[];
  total: number;
  nextCursor: string | null;
}

/**
 * 当前角色可玩投影。
 * 核心字段保持现有存档读模型语义（profile/progress/inventory/pet/npcs/quests/settings），
 * 地图相关字段只在对应地图出现：home 带 home 房间，bakery 带 bakery 房间，garden 带花园，
 * english 带学习记录，album 只带相册索引（绝不带历史照片 svg/pngDataUrl 正文）。
 */
export interface PlayViewDto {
  characterId: string;
  mapId: PlayMapId;
  profile: Record<string, unknown>;
  progress: Record<string, unknown>;
  inventory: Record<string, unknown>;
  pet: Record<string, unknown>;
  npcs: Record<string, unknown>;
  quests: Array<Record<string, unknown>>;
  settings: Record<string, unknown>;
  /** 仅 home / bakery 地图投影携带对应房间。 */
  rooms?: Array<Record<string, unknown>>;
  /** 仅 garden 地图携带。 */
  garden?: Record<string, unknown>;
  /** 仅 english 地图携带。 */
  learning?: Record<string, unknown>;
  /** 仅 album 地图携带；默认 20 条，最多 50 条，没有正文。 */
  album?: PlayAlbumIndexDto;
}

export interface OpenCharacterResult {
  sessionId: string;
  writerEpoch: number;
  dataEpoch: number;
  version: number;
  mapId: PlayMapId;
  view: PlayViewDto;
  /** 该角色尚未过期的已发操作/交易回执摘要，供恢复时对账。 */
  pendingReceipts: PlayReceiptDto[];
  serverTimeMs: number;
}

export interface PlayDomainDeltaDto {
  domainKey: PlayDomainKey;
  /** 全局域为 '*'；地图域为对应地图 ID。 */
  mapId: PlayMapId | typeof PLAY_GLOBAL_DOMAIN_MAP;
  version: number;
  deleted: false;
  /** 该域变化后的当前投影切片；不包含其他地图明细或照片正文。 */
  view: Partial<PlayViewDto>;
}

export interface PlayDeltaDto {
  version: number;
  dataEpoch: number;
  mapId: PlayMapId;
  domains: PlayDomainDeltaDto[];
}

export interface GetCharacterMapResult {
  characterId: string;
  mapId: PlayMapId;
  version: number;
  dataEpoch: number;
  domainVersion: number;
  view: PlayViewDto;
  deleted: false;
  /** 目标图准备就绪票据，供随后 POST /transition 使用。 */
  prepTicket: string;
  serverTimeMs: number;
}

export interface GetCharacterChangesQuery {
  /** 客户端已知的总版本；缺省 0。 */
  knownVersion?: number;
  /** 可选只取这些域；逗号分隔。 */
  domains?: string;
  /** 可选同时为准备进入的目标图签发准备票据。 */
  prepareMapId?: PlayMapId;
}

export interface GetCharacterChangesResult {
  characterId: string;
  version: number;
  dataEpoch: number;
  mapId: PlayMapId;
  deleted: boolean;
  changed: PlayDomainDeltaDto[];
  /** 请求 prepareMapId 且目标合法时返回。 */
  prepTicket?: string;
  serverTimeMs: number;
}

export interface GetCharacterAlbumQuery {
  cursor?: string;
  /** 默认 20，最多 50。 */
  limit?: number;
}

export interface GetCharacterAlbumResult {
  characterId: string;
  items: PlayAlbumPhotoIndexDto[];
  total: number;
  nextCursor: string | null;
  version: number;
}

export interface PhotoUploadResultDto {
  sha256: string;
  bytes: number;
}

// ───────────────────── 动作白名单（最小业务意图） ─────────────────────

export interface PlaySettingsPatch {
  sound?: boolean;
  bgm?: boolean;
  sfxVolume?: number;
  bgmVolume?: number;
  voiceVolume?: number;
  motion?: boolean;
  voice?: boolean;
  restMinutes?: number;
  curriculum?: 'g1' | 'g2' | 'both';
  subjectRatio?: 'even' | 'math' | 'english';
  parentPin?: string;
  languageMode?: 'en-zh' | 'en' | 'zh-en';
  actionVoice?: boolean;
  voiceEn?: string;
  voiceFallback?: boolean;
  autoFollowCamera?: boolean;
}

export type PlayHomeZoneId = 'bathroom' | 'bedroom' | 'living' | 'entryway' | 'kitchen';
export type PlayRoomTime = 'morning' | 'day' | 'evening' | 'night';
export type PlayRoomWeather = 'sunny' | 'rainy' | 'snowy';
export type PlayFlowerId = 'rose' | 'tulip' | 'sunflower' | 'lily' | 'daisy' | 'lavender' | 'carnation' | 'bluebell';
export type PlayPhotoExpression = 'smile' | 'happy' | 'wink' | 'surprised' | 'sleepy';
export type PlayPhotoPose = 'stand' | 'wave' | 'twirl' | 'jump' | 'sit';

export interface PlayZoneStatePatch {
  curtainsOpen?: boolean;
  curtainRatio?: number;
  lightOn?: boolean;
  floorPattern?: 'wood-staggered' | 'tile-grid' | 'legacy-lines';
}

export interface PlayPlacedFurnitureInput {
  instanceId: string;
  furnitureId: string;
  x: number;
  y: number;
  rotation: number;
  z: number;
  state?: Record<string, string | boolean>;
  placedAt?: number;
}

export interface PlaySceneItemLocationOwner {
  kind: 'builtin' | 'furniture' | 'item' | 'actor';
  id: string;
}

export type PlaySceneItemLocation =
  | { kind: 'floor'; zoneId: PlayHomeZoneId | 'garden'; x: number; y: number }
  | { kind: 'anchor'; owner: PlaySceneItemLocationOwner; anchorId: string }
  | { kind: 'container'; owner: PlaySceneItemLocationOwner; slotId: string }
  | { kind: 'hand'; actorId: 'player' | 'pet'; slot: 'left' | 'right' }
  | { kind: 'storage' };

export interface PlaySceneItemInput {
  instanceId: string;
  defId: string;
  location: PlaySceneItemLocation;
  state?: Record<string, boolean | number | string>;
}

export type PlayPetSpotInput =
  | { kind: 'floor'; x: number; y: number }
  | { kind: 'furniture'; instanceId: string; relation: 'on' | 'under' };

export interface PlayPhotoSticker {
  id: string;
  x: number;
  y: number;
  size: number;
}

export interface PlayPhotoInput {
  /** 客户端可在草稿阶段生成，必须在角色相册内唯一；省略时由服务端生成。 */
  photoId?: string;
  sceneId: string;
  /** 客户端拍摄时间；服务端最终以权威服务器时间落库。 */
  createdAt?: number;
  background: string;
  expression: PlayPhotoExpression;
  pose: PlayPhotoPose;
  look: {
    appearance: { skin: string; eyes: string; bodyType?: 'girl' | 'boy' };
    outfit: Partial<Record<PlayClothingSlot, string>>;
  };
  subjectName: string;
  stickers: PlayPhotoSticker[];
  svg: string;
  pngRef?: { sha256: string; bytes: number };
}

/** 本链直接承载的存档意图（其余成长/业务意图见 shared/save/progressIntents.ts）。 */
export type PlayOwnAction =
  | { type: 'setOutfit'; subject: string; outfit: Partial<Record<PlayClothingSlot, string>> }
  | { type: 'setAppearance'; appearance: { skin?: string; eyes?: string; bodyType?: 'girl' | 'boy' } }
  | { type: 'setNickname'; nickname: string }
  | { type: 'renamePet'; name: string }
  | { type: 'petAccessory'; itemId: string }
  | { type: 'setPetSpot'; spot: PlayPetSpotInput }
  | { type: 'setSettings'; patch: PlaySettingsPatch }
  | { type: 'setRoomTheme'; room: string; themeId: string }
  | { type: 'setAmbience'; room: string; time?: PlayRoomTime; weather?: PlayRoomWeather }
  | { type: 'setCurtains'; room: string; open: boolean }
  | { type: 'setZoneTheme'; room: string; zone: string; themeId: string }
  | { type: 'setZoneState'; room: string; zone: string; patch: PlayZoneStatePatch }
  | { type: 'place'; room: string; instanceId: string; x: number; y: number; rotation: number; z: number }
  | { type: 'storeFurniture'; room: string; instanceId: string }
  | { type: 'setFurnitureState'; room: string; instanceId: string; state: Record<string, string | boolean> }
  | { type: 'saveLayout'; room: string; name: string; layoutId?: string }
  | { type: 'applyLayout'; room: string; layoutId: string }
  | { type: 'deleteLayout'; room: string; layoutId: string }
  | { type: 'savePreset'; name: string; outfit: Partial<Record<PlayClothingSlot, string>>; presetId?: string }
  | { type: 'saveFashionDraft'; draft: FashionDraft | null; expectedRevision: number }
  | { type: 'deletePreset'; presetId: string }
  | { type: 'setSceneItems'; room: string; items: PlaySceneItemInput[] }
  | { type: 'updateSceneItemState'; room: string; instanceId: string; state: Record<string, boolean | number | string> }
  | { type: 'setSelectedRecipeKey'; recipeKey: string | null }
  | { type: 'kitchenWorkPreference'; workId: string; name?: string; hidden?: boolean }
  | { type: 'setPhotoFrame'; room: string; instanceId: string; frame: number; photoId: string | null }
  | { type: 'savePhoto'; photo: PlayPhotoInput }
  | { type: 'deletePhoto'; photoId: string }
  | { type: 'saveCustomRecipe'; recipe: { name: string; recipe: string; toppings: string[] } }
  | { type: 'deleteCustomRecipe'; id: string }
  | { type: 'gardenPlant'; plot: number; flower: PlayFlowerId }
  | { type: 'gardenCare'; plot: number }
  | { type: 'gardenHarvest'; plot: number }
  | { type: 'finishTutorial' };

/**
 * 逐项提交给服务端的业务意图。只允许这里声明的 type 与字段；
 * 未知 type、未知字段、整档字段和金额/奖励字段一律拒绝。
 */
export type PlayAction = PlayOwnAction | ProgressIntent;

export interface PlayActionEnvelope {
  /** 全角色幂等操作 ID（UUID/短 ID，1–80 字符）。 */
  opId: string;
  /** 单调本地顺序；服务端不要求跨批次连续。 */
  sequence: number;
  /** 来源地图：必须等于当前地图。 */
  mapId: PlayMapId;
  /** 依赖的同批或历史 opId；依赖未成功时本项不执行。 */
  dependsOn: string[];
  action: PlayAction;
}

export interface SubmitActionsRequest {
  sessionId: string;
  writerEpoch: number;
  dataEpoch: number;
  version: number;
  batchId: string;
  actions: PlayActionEnvelope[];
}

export interface PlayActionResultDto {
  opId: string;
  status: 'applied' | 'rejected';
  reason?: PlayActionRejectReason;
  /** 重复提交时服务端返回的原回执版本。 */
  replayed?: boolean;
  version?: number;
}

export interface SubmitActionsResult {
  version: number;
  dataEpoch: number;
  mapId: PlayMapId;
  results: PlayActionResultDto[];
  delta: PlayDeltaDto;
}

// ───────────────────── 回执、取消、切图与关闭 ─────────────────────

export interface PlayReceiptQueryRequest {
  /** 最多 32 个操作/交易/切图 ID。 */
  ids: string[];
}

export interface PlayReceiptDto {
  id: string;
  kind: PlayReceiptKind;
  status: PlayReceiptStatus;
  reason?: string;
  version?: number;
  dataEpoch?: number;
  createdAt?: string;
}

export interface PlayReceiptQueryResult {
  receipts: PlayReceiptDto[];
  version: number;
  dataEpoch: number;
}

export interface PlayReceiptCancelRequest {
  /** 无法确认结果的已发送交易或切图 ID。 */
  id: string;
  /** 建议携带当前写入会话，核对写入权。 */
  sessionId?: string;
  writerEpoch?: number;
  reason?: string;
}

export interface PlayReceiptCancelResult {
  id: string;
  /** true = 已登记撤销（后到请求不会生效）。 */
  cancelled: boolean;
  /** true = 原操作/切图已执行，撤销未改变结果。 */
  alreadyExecuted: boolean;
  receipt: PlayReceiptDto;
}

export interface TransitionRequest {
  transitionId: string;
  sessionId: string;
  writerEpoch: number;
  dataEpoch: number;
  version: number;
  fromMapId: PlayMapId;
  toMapId: PlayMapId;
  portalId: string;
  /** GET C/maps/:mapId 或 GET C/changes?prepareMapId= 返回的目标图准备票据。 */
  prepTicket: string;
}

export interface TransitionResult {
  transitionId: string;
  replayed: boolean;
  applied: true;
  version: number;
  dataEpoch: number;
  mapId: PlayMapId;
  fromMapId: PlayMapId;
  view: PlayViewDto;
  delta: PlayDeltaDto;
}

export interface CloseCharacterRequest {
  sessionId: string;
  writerEpoch: number;
}

export interface CloseCharacterResult {
  closed: boolean;
  sessionId: string;
}

export interface DeleteCharacterRequest {
  requestId: string;
  expectedVersion: number;
}

export interface DeleteCharacterResult {
  deleted: true;
  version: number;
  dataEpoch: number;
}

// ───────────────────── 导入导出辅助类型 ─────────────────────

const OWN_ACTION_TYPES = [
  'setOutfit',
  'setAppearance',
  'setNickname',
  'renamePet',
  'petAccessory',
  'setPetSpot',
  'setSettings',
  'setRoomTheme',
  'setAmbience',
  'setCurtains',
  'setZoneTheme',
  'setZoneState',
  'place',
  'storeFurniture',
  'setFurnitureState',
  'saveLayout',
  'applyLayout',
  'deleteLayout',
  'savePreset',
  'saveFashionDraft',
  'deletePreset',
  'setSceneItems',
  'updateSceneItemState',
  'setSelectedRecipeKey',
  'kitchenWorkPreference',
  'setPhotoFrame',
  'savePhoto',
  'deletePhoto',
  'saveCustomRecipe',
  'deleteCustomRecipe',
  'gardenPlant',
  'gardenCare',
  'gardenHarvest',
  'finishTutorial',
] as const;

/** 唯一动作类型清单：本链自有意图 + shared/save/progressIntents.ts 的补充意图。 */
export const PLAY_ACTION_TYPES = [...OWN_ACTION_TYPES, ...PROGRESS_INTENT_TYPES] as const;
export type PlayActionType = (typeof PLAY_ACTION_TYPES)[number];

/** 每种动作允许的顶层字段（不含 `type`），与前端实际编码共用一份白名单。 */
const OWN_ACTION_FIELDS = {
  setOutfit: ['subject', 'outfit'],
  setAppearance: ['appearance'],
  setNickname: ['nickname'],
  renamePet: ['name'],
  petAccessory: ['itemId'],
  setPetSpot: ['spot'],
  setSettings: ['patch'],
  setRoomTheme: ['room', 'themeId'],
  setAmbience: ['room', 'time', 'weather'],
  setCurtains: ['room', 'open'],
  setZoneTheme: ['room', 'zone', 'themeId'],
  setZoneState: ['room', 'zone', 'patch'],
  place: ['room', 'instanceId', 'x', 'y', 'rotation', 'z'],
  storeFurniture: ['room', 'instanceId'],
  setFurnitureState: ['room', 'instanceId', 'state'],
  saveLayout: ['room', 'name', 'layoutId'],
  applyLayout: ['room', 'layoutId'],
  deleteLayout: ['room', 'layoutId'],
  savePreset: ['name', 'outfit', 'presetId'],
  saveFashionDraft: ['draft', 'expectedRevision'],
  deletePreset: ['presetId'],
  setSceneItems: ['room', 'items'],
  updateSceneItemState: ['room', 'instanceId', 'state'],
  setSelectedRecipeKey: ['recipeKey'],
  kitchenWorkPreference: ['workId', 'name', 'hidden'],
  setPhotoFrame: ['room', 'instanceId', 'frame', 'photoId'],
  savePhoto: ['photo'],
  deletePhoto: ['photoId'],
  saveCustomRecipe: ['recipe'],
  deleteCustomRecipe: ['id'],
  gardenPlant: ['plot', 'flower'],
  gardenCare: ['plot'],
  gardenHarvest: ['plot'],
  finishTutorial: [],
} as const satisfies Record<(typeof OWN_ACTION_TYPES)[number], readonly string[]>;

export const PLAY_ACTION_FIELDS: Readonly<Record<PlayActionType, readonly string[]>> = {
  ...OWN_ACTION_FIELDS,
  ...PROGRESS_INTENT_FIELDS,
};

/** 动作涉及的持久域（用于差量投影和依赖核对）；未登记的类型返回空集。 */
export const PLAY_ACTION_DOMAINS: Readonly<Record<PlayActionType, readonly PlayDomainKey[]>> = {
  setOutfit: ['core'],
  setAppearance: ['core'],
  setNickname: ['core'],
  renamePet: ['core'],
  petAccessory: ['core'],
  setPetSpot: ['core', 'home'],
  setSettings: ['core'],
  setRoomTheme: ['home'],
  setAmbience: ['home'],
  setCurtains: ['home'],
  setZoneTheme: ['home'],
  setZoneState: ['home'],
  place: ['core', 'home'],
  storeFurniture: ['core', 'home'],
  setFurnitureState: ['home'],
  saveLayout: ['home'],
  applyLayout: ['core', 'home'],
  deleteLayout: ['home'],
  savePreset: ['core'],
  saveFashionDraft: ['core'],
  deletePreset: ['core'],
  setSceneItems: ['core', 'home'],
  updateSceneItemState: ['home'],
  setSelectedRecipeKey: ['core'],
  kitchenWorkPreference: ['core'],
  setPhotoFrame: ['home'],
  savePhoto: ['album', 'core', 'home'],
  deletePhoto: ['album', 'home'],
  saveCustomRecipe: ['core'],
  deleteCustomRecipe: ['core'],
  gardenPlant: ['garden'],
  gardenCare: ['garden'],
  gardenHarvest: ['garden'],
  finishTutorial: ['core'],
  // 补充业务意图：均由服务端进度/经济规则处理，明细落核心域；花束同时改花园。
  recommendHome: ['home'],
  undoRecommendedHome: ['home'],
  completeActivity: ['core'],
  event: ['core'],
  startQuest: ['core'],
  skipQuest: ['core'],
  skipQuestStep: ['core'],
  rotateWishes: ['core'],
  petAction: ['core'],
  learning: ['core'],
  activityEvidence: ['core'],
  questHint: ['core'],
  englishSet: ['core'],
  shopHelp: ['core'],
  setMasteryControl: ['core'],
  recordDifficulty: ['core'],
  markStarPhoneWelcomed: ['core'],
  markFirstUseGuideDone: ['core'],
  gardenBouquet: ['garden', 'core'],
  startWalkInOrder: ['core'],
  advanceWalkInOrder: ['core'],
  serveWalkInOrder: ['core'],
  cancelWalkInOrder: ['core'],
  orderServed: ['core'],
  localOrder: ['core'],
  orderBonus: ['core'],
  claimWelcomeFurniture: ['core'],
  buy: ['core'],
  equipWallet: ['core'],
  messageRead: ['core'],
  umbrella: ['core'],
};

/** 协议错误码（与 shared/protocol.ts 的 ApiErrorCode 保持同名）。 */
export type PlayApiErrorCode =
  | 'PROTOCOL_OUTDATED'
  | 'TAKEOVER_REQUIRED'
  | 'WRITER_EPOCH_STALE'
  | 'DATA_EPOCH_STALE'
  | 'VERSION_CONFLICT'
  | 'OP_ID_REUSED'
  | 'BATCH_TOO_LARGE'
  | 'INVALID_ACTION'
  | 'TRANSITION_INVALID'
  | 'TRANSITION_CANCELLED'
  | 'CHARACTER_ALREADY_EXISTS'
  | 'MAP_FORBIDDEN'
  | 'MAP_NOT_FOUND'
  | 'VALIDATION_FAILED'
  | 'NOT_FOUND'
  | 'AUTH_REQUIRED'
  | 'SESSION_REVOKED'
  | 'CHARACTER_KICKED'
  | 'CSRF_FAILED'
  | 'RATE_LIMITED'
  | 'SAVE_LIMIT'
  | 'REQUEST_ID_REUSED'
  | 'SAVE_CONFLICT';

/** 动作批次硬限制，客户端与服务端共用。 */
export const PLAY_BATCH_MAX_ACTIONS = 32 as const;
export const PLAY_BATCH_MAX_BYTES = 64 * 1024;
export const PLAY_RECEIPT_QUERY_MAX_IDS = 32 as const;
export const PLAY_ALBUM_PAGE_DEFAULT = 20 as const;
export const PLAY_ALBUM_PAGE_MAX = 50 as const;
