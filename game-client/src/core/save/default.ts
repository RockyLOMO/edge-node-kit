/* 当前外观、角色创建选项和场景规则使用的常量。 */
import { SYSTEM_VOICE, type Content } from '../content';
import { EMPTY_SLOT_IDS } from '../../../../shared/actor/clothing';
import { localMinuteOfDay } from '../../../../shared/clock/worldSchedule';
import type {
  Appearance,
  Look,
  Outfit,
  PetKind,
  PlacedFurniture,
  RoomRecord,
  RoomTheme,
  RoomTime,
  RoomWeather,
  SettingsRecord,
} from '../types';
import { SLOTS } from '../types';
import { defaultBedroomItems } from '../interaction/location';
export const DEFAULT_OUTFIT: Outfit = {
  hairStyle: 'hair_long',
  hairColor: 'hairc_yellow',
  dress: 'dress_pink',
  top: EMPTY_SLOT_IDS.top,
  bottom: EMPTY_SLOT_IDS.bottom,
  outerwear: EMPTY_SLOT_IDS.outerwear,
  shoes: 'shoes_pink',
  socks: 'socks_none',
  gloves: 'gloves_none',
  crown: 'crown_gold',
  bag: 'bag_none',
  wings: 'wings_none',
  wand: 'wand_none',
  lips: 'lips_natural',
  blush: 'blush_pink',
  eyeshadow: 'eyes_none',
};

// 新建角色穿粉裙。脱下服饰要清空该层，卸唇妆则恢复目录里的自然唇色。
export function wardrobeRemovalId(slot: keyof Outfit): string | undefined {
  if (slot === 'hairStyle' || slot === 'hairColor') return undefined;
  return slot === 'lips' ? DEFAULT_OUTFIT.lips : EMPTY_SLOT_IDS[slot];
}

export const DEFAULT_APPEARANCE: Appearance = { skin: 'peach', eyes: 'violet', bodyType: 'girl' };
export const SKIN_IDS = ['peach', 'cream', 'honey', 'cocoa'] as const;
export const EYE_IDS = ['violet', 'brown', 'blue', 'green'] as const;
export const BODY_TYPES = ['girl', 'boy'] as const;
export const DEFAULT_THEME = 'strawberry';
export const FAIRY_NAMES = [
  '苏小莓', '小星莓', '草莓酱', '甜甜', '朵朵', '小彩虹', '桃桃', '布丁', '月亮', '花花', '奶糖', '小云朵',
];

/** 角色创建时可选的免费初始穿搭：6 套衣服、4 种鞋、头饰 / 包包 / 翅膀 / 魔杖 */
export const STARTER_DRESS_IDS = [
  'dress_pink', 'dress_blue', 'dress_yellow',
  'dress_starlight_lavender', 'dress_mint_ribbon', 'dress_cherry_blossom',
];
export const STARTER_SHOE_IDS = ['shoes_pink', 'shoes_white', 'shoes_lavender', 'shoes_golden'];

export function newOutfit(patch?: Partial<Record<string, string>>): Outfit {
  return { ...DEFAULT_OUTFIT, ...(patch ?? {}) };
}

export function normalizeAppearance(input?: Partial<Appearance> | null): Appearance {
  const skin = input?.skin;
  const eyes = input?.eyes;
  const bodyType = input?.bodyType;
  return {
    skin: skin && (SKIN_IDS as readonly string[]).includes(skin) ? skin : DEFAULT_APPEARANCE.skin,
    eyes: eyes && (EYE_IDS as readonly string[]).includes(eyes) ? eyes : DEFAULT_APPEARANCE.eyes,
    ...(bodyType && (BODY_TYPES as readonly string[]).includes(bodyType) ? { bodyType } : {}),
  };
}

export function normalizeOutfit(
  input: Partial<Record<string, string>> | null | undefined,
  content: Content,
): { outfit: Outfit; unknownIds: string[] } {
  const outfit = { ...DEFAULT_OUTFIT };
  const unknownIds: string[] = [];
  if (input) {
    for (const slot of SLOTS) {
      const id = input[slot];
      if (typeof id !== 'string' || !id) continue;
      if (slot in EMPTY_SLOT_IDS && EMPTY_SLOT_IDS[slot as keyof typeof EMPTY_SLOT_IDS] === id) {
        outfit[slot] = id;
        continue;
      }
      const item = content.item(id);
      if (item && item.slot === slot) outfit[slot] = id;
      else unknownIds.push(id);
    }
  }
  return { outfit, unknownIds };
}

export function normalizeLook(
  look: Partial<Look> | null | undefined,
  content: Content,
): { look: Look; unknownIds: string[] } {
  const { outfit, unknownIds } = normalizeOutfit(look?.outfit, content);
  const appearance = normalizeAppearance(look?.appearance);
  return { look: { appearance, outfit }, unknownIds };
}

// 入口偏好和角色设置复用当前可用的声音包。只解析播放值，不覆盖云端原始偏好。
export function resolveSpeechPreferences(
  content: Content | undefined,
  settings: { voiceEn?: string; voiceFallback?: boolean },
) {
  const id = settings.voiceEn;
  return {
    voiceEn: typeof id === 'string' && (id === SYSTEM_VOICE || content?.voice(id))
      ? id : content?.defaultVoice() ?? 'maisie',
    voiceFallback: settings.voiceFallback !== false,
  };
}

export function defaultSettings(characterId: string, restMinutes: number, voiceEn: string = SYSTEM_VOICE): SettingsRecord {
  return {
    characterId,
    sound: true,
    bgm: true,
    sfxVolume: 0.85,
    bgmVolume: 0.55,
    voiceVolume: 1,
    motion: true,
    voice: true,
    restMinutes,
    curriculum: 'both',
    subjectRatio: 'even',
    parentPin: '',
    voiceEn,
    voiceFallback: true,
    languageMode: 'en-zh',
    actionVoice: true,
    autoFollowCamera: false,
  };
}

export function themeOf(content: Content, themeId: string): RoomTheme {
  return content.roomThemes.get(themeId) ?? content.raw.items.roomThemes[0];
}

export function makeRoom(
  characterId: string,
  room: 'home' | 'bakery',
  themeId: string,
  furniture: PlacedFurniture[] = [],
): RoomRecord {
  const base: RoomRecord = {
    roomId: `${characterId}:${room}`,
    characterId,
    themeId,
    furniture,
    ambience: { time: 'day', weather: 'sunny' },
    petSpot: { kind: 'floor', x: 0.5, y: 0.86 },
    layouts: [],
    curtainsOpen: true,
  };
  if (room === 'home') {
    base.zoneStates = {
      bathroom: { floorPattern: 'tile-grid' },
      bedroom: { curtainsOpen: true, curtainRatio: 1, lightOn: false, floorPattern: 'wood-staggered' },
      living: { curtainsOpen: true, curtainRatio: 1, lightOn: false, floorPattern: 'wood-staggered' },
      entryway: { floorPattern: 'wood-staggered' },
      kitchen: { floorPattern: 'tile-grid' },
    };
    base.sceneItems = defaultBedroomItems();
  }
  return base;
}

/** 新家自带的免费基础家具（永远保留，不消耗金币） */
export function homeStarterFurniture(): { instanceId: string; furnitureId: string }[] {
  return [
    { instanceId: 'f_bed', furnitureId: 'bed' },
    { instanceId: 'f_table', furnitureId: 'table' },
    { instanceId: 'f_rug', furnitureId: 'rug' },
    { instanceId: 'f_lamp', furnitureId: 'lamp' },
  ];
}

export const WELCOME_FURNITURE_FLAG = 'grant:welcome-furniture-v1';
const WELCOME_FURNITURE = ['wardrobe', 'sofa', 'bookshelf', 'clock', 'teddy', 'plant', 'toybox', 'petbed', 'cushion', 'cloud_chair'];

export function welcomeFurniture() {
  return WELCOME_FURNITURE.map((id) => ({ instanceId: 'welcome_' + id, furnitureId: id }));
}

export function homeStarterPlacement(now: number): PlacedFurniture[] {
  const base = [
    { instanceId: 'f_bed', furnitureId: 'bed', x: 0, y: 2, rotation: 0 },
    { instanceId: 'f_table', furnitureId: 'table', x: 7, y: 3, rotation: 0 },
    { instanceId: 'f_rug', furnitureId: 'rug', x: 3, y: 3, rotation: 0 },
    { instanceId: 'f_lamp', furnitureId: 'lamp', x: 9, y: 1, rotation: 0 },
  ];
  return base.map((p, i) => ({ ...p, z: 0, state: {}, placedAt: now + i }));
}

export interface PetColorOption {
  id: string;
  zh: string;
  en: string;
  color: string;
  stroke: string;
}

export const PET_COLORS: Record<PetKind, readonly PetColorOption[]> = {
  cat: [
    { id: 'cream', zh: '奶油金', en: 'Cream', color: '#FEF3C7', stroke: '#D97706' },
    { id: 'white', zh: '雪白色', en: 'White', color: '#FFFFFF', stroke: '#94A3B8' },
    { id: 'pink', zh: '粉樱色', en: 'Pink', color: '#FCE7F3', stroke: '#EC4899' },
    { id: 'grey', zh: '蓝灰色', en: 'Grey', color: '#CBD5E1', stroke: '#475569' },
  ],
  rabbit: [
    { id: 'white', zh: '雪白色', en: 'White', color: '#FFFFFF', stroke: '#F472B6' },
    { id: 'pink', zh: '草莓粉', en: 'Pink', color: '#FFE4E6', stroke: '#E11D48' },
    { id: 'cream', zh: '奶糖色', en: 'Cream', color: '#FEF3C7', stroke: '#D97706' },
    { id: 'lilac', zh: '香芋紫', en: 'Lilac', color: '#EDE9FE', stroke: '#8B5CF6' },
  ],
  dog: [
    { id: 'caramel', zh: '焦糖棕', en: 'Caramel', color: '#E5AE78', stroke: '#92400E' },
    { id: 'white', zh: '棉花白', en: 'White', color: '#FFFFFF', stroke: '#94A3B8' },
    { id: 'cream', zh: '奶酪黄', en: 'Cream', color: '#FEF3C7', stroke: '#B45309' },
    { id: 'cocoa', zh: '可可棕', en: 'Cocoa', color: '#A16244', stroke: '#5B2C0F' },
  ],
  duck: [
    { id: 'yellow', zh: '明黄色', en: 'Yellow', color: '#FDE047', stroke: '#B45309' },
    { id: 'white', zh: '小白鸭', en: 'White', color: '#FFFFFF', stroke: '#94A3B8' },
    { id: 'pink', zh: '粉嘟嘟', en: 'Pink', color: '#FBCFE8', stroke: '#DB2777' },
    { id: 'mint', zh: '薄荷绿', en: 'Mint', color: '#A7F3D0', stroke: '#059669' },
  ],
};

export function petColorOption(kind: PetKind, colorId?: string): PetColorOption {
  const list = PET_COLORS[kind];
  return list.find((c) => c.id === colorId) ?? list[0];
}

export const PET_KINDS: readonly PetKind[] = ['cat', 'rabbit', 'dog', 'duck'];

export const ROOM_TIMES: readonly RoomTime[] = ['morning', 'day', 'evening', 'night'];
export const ROOM_WEATHERS: readonly RoomWeather[] = ['sunny', 'rainy', 'snowy'];

/** 一天里的第几分钟属于哪个时段：早晨 / 白天 / 傍晚 / 夜晚 */
export function roomTimeOfMinute(mins: number): RoomTime {
  if (mins >= 5 * 60 && mins < 9 * 60) return 'morning';
  if (mins >= 9 * 60 && mins < 17 * 60) return 'day';
  if (mins >= 17 * 60 && mins < 19 * 60 + 30) return 'evening';
  return 'night';
}

/** 根据设备本机的本地时间判断时段（只用在没有统一时钟的地方；小屋里请用 autoRoomTimeAt） */
export function autoRoomTime(date = new Date()): RoomTime {
  return roomTimeOfMinute(date.getHours() * 60 + date.getMinutes());
}

/**
 * 50 号 §7.1：按统一现实时钟（在线时校准到服务器时间，小镇时区）算时段。
 * 小屋的自动时段和窗外看到的天色都用这一份：端到端测试把测试服务进程的钟拨到 10:30，窗外就是白天，不看跑测试那台机器的钟点。
 */
export function autoRoomTimeAt(nowMs: number): RoomTime {
  return roomTimeOfMinute(localMinuteOfDay(nowMs));
}

export const NICKNAME_MAX = 12;
export const PET_NAME_MAX = 8;
export const PRESET_NAME_MAX = 8;

/**
 * 43 号 H08：整理照片展示墙的相框引用。只保留还摆在房间里的照片墙实例，
 * 相框里引用的照片必须还在相册里（被删除 / 淘汰的照片自动变成空相框）。
 */
export function cleanText(text: unknown, max: number): string {
  if (typeof text !== 'string') return '';
  return text.replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, max);
}
