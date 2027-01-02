/**
 * 69 号：服务端建角的静态初始声明（与当前客户端建角内容一致，不导入 game-client/src）。
 *
 * 这里只放「初始角色长什么样」的数据和纯数据拼装：
 * - 默认穿搭 16 槽、可选初始宠物毛色、初始小屋家具清单与摆放；
 * - 初始卧室小物品、默认掌握度、默认设置、默认花园；
 * - 家具布局与客户端 homeStarterLayout.ts / save/default.ts 的静态种子逐项相同，
 *   物品与家具是否存在由 starterProfile.ts 对照真实公共内容目录核对。
 */
import { EMPTY_SLOT_IDS, type ClothingSlot } from '../../../../shared/actor/clothing.ts';

export const NICKNAME_MAX = 12;
export const PET_NAME_MAX = 8;
export const DEFAULT_NICKNAME = '苏小莓';
export const DEFAULT_THEME = 'strawberry';
export const HOME_LAYOUT_VERSION = 'home-starter-v4';
export const WELCOME_FURNITURE_FLAG = 'grant:welcome-furniture-v1';

export const PET_KINDS = ['cat', 'rabbit', 'dog', 'duck'] as const;
export type StarterPetKind = (typeof PET_KINDS)[number];

/** 建号时可选的宠物毛色（与 create.ts / save/default.ts 的 PET_COLORS 相同） */
export const PET_COLOR_IDS: Readonly<Record<StarterPetKind, readonly string[]>> = {
  cat: ['cream', 'white', 'pink', 'grey'],
  rabbit: ['white', 'pink', 'cream', 'lilac'],
  dog: ['caramel', 'white', 'cream', 'cocoa'],
  duck: ['yellow', 'white', 'pink', 'mint'],
};

/** 新角色的完整 16 槽默认穿搭（与客户端 DEFAULT_OUTFIT 相同） */
export const DEFAULT_OUTFIT: Readonly<Record<ClothingSlot, string>> = {
  hairStyle: 'hair_long',
  hairColor: 'hairc_yellow',
  dress: 'dress_pink',
  top: EMPTY_SLOT_IDS.top,
  bottom: EMPTY_SLOT_IDS.bottom,
  outerwear: EMPTY_SLOT_IDS.outerwear,
  shoes: 'shoes_pink',
  socks: EMPTY_SLOT_IDS.socks,
  gloves: EMPTY_SLOT_IDS.gloves,
  crown: 'crown_gold',
  bag: EMPTY_SLOT_IDS.bag,
  wings: EMPTY_SLOT_IDS.wings,
  wand: EMPTY_SLOT_IDS.wand,
  lips: 'lips_natural',
  blush: 'blush_pink',
  eyeshadow: EMPTY_SLOT_IDS.eyeshadow,
};

export interface StarterFurnitureInventoryEntry {
  readonly instanceId: string;
  readonly furnitureId: string;
}

interface StarterLayoutSeed extends StarterFurnitureInventoryEntry {
  readonly x: number;
  readonly y: number;
  readonly rotation?: number;
}

export interface StarterPlacedFurniture extends StarterFurnitureInventoryEntry {
  readonly x: number;
  readonly y: number;
  readonly rotation: number;
  readonly z: number;
  readonly state: Record<string, boolean | string>;
  readonly placedAt: number;
}

/** 新家自带、永远保留的免费基础家具（与 homeStarterFurniture() 顺序一致） */
export const HOME_STARTER_FURNITURE: readonly StarterFurnitureInventoryEntry[] = [
  { instanceId: 'f_bed', furnitureId: 'bed' },
  { instanceId: 'f_table', furnitureId: 'table' },
  { instanceId: 'f_rug', furnitureId: 'rug' },
  { instanceId: 'f_lamp', furnitureId: 'lamp' },
];

/** 新家欢迎家具包（与 welcomeFurniture() 顺序一致；开局已拥有，避免重复领取） */
export const WELCOME_FURNITURE: readonly StarterFurnitureInventoryEntry[] = [
  { instanceId: 'welcome_wardrobe', furnitureId: 'wardrobe' },
  { instanceId: 'welcome_sofa', furnitureId: 'sofa' },
  { instanceId: 'welcome_bookshelf', furnitureId: 'bookshelf' },
  { instanceId: 'welcome_clock', furnitureId: 'clock' },
  { instanceId: 'welcome_teddy', furnitureId: 'teddy' },
  { instanceId: 'welcome_plant', furnitureId: 'plant' },
  { instanceId: 'welcome_toybox', furnitureId: 'toybox' },
  { instanceId: 'welcome_petbed', furnitureId: 'petbed' },
  { instanceId: 'welcome_cushion', furnitureId: 'cushion' },
  { instanceId: 'welcome_cloud_chair', furnitureId: 'cloud_chair' },
];

/** 所有宠物共用的初始摆放（与 homeStarterLayout.ts 的 common 种子、顺序一致） */
export const COMMON_STARTER_SEEDS: readonly StarterLayoutSeed[] = [
  { instanceId: 'welcome_clock', furnitureId: 'clock', x: 12, y: -2 },
  { instanceId: 'starter_living_art', furnitureId: 'painting', x: 1, y: -2 },
  { instanceId: 'starter_bedroom_art', furnitureId: 'painting', x: 28, y: -2 },
  { instanceId: 'f_rug', furnitureId: 'rug', x: 1, y: 2 },
  { instanceId: 'welcome_sofa', furnitureId: 'sofa', x: 1, y: 4, rotation: 3 },
  { instanceId: 'starter_tv_console', furnitureId: 'tv_console', x: 1, y: 0 },
  { instanceId: 'f_table', furnitureId: 'table', x: 1, y: 2 },
  { instanceId: 'starter_floor_lamp', furnitureId: 'floor_lamp', x: 0, y: 0 },
  { instanceId: 'welcome_bookshelf', furnitureId: 'bookshelf', x: 6, y: 0 },
  { instanceId: 'welcome_plant', furnitureId: 'plant', x: 16, y: 0 },
  { instanceId: 'welcome_teddy', furnitureId: 'teddy', x: 7, y: 4 },
  { instanceId: 'welcome_cloud_chair', furnitureId: 'cloud_chair', x: 6, y: 2 },
  { instanceId: 'starter_bedroom_vanity', furnitureId: 'vanity', x: -2, y: 0 },
  { instanceId: 'starter_bedroom_stool', furnitureId: 'vanity_stool', x: -2, y: 1 },
  { instanceId: 'f_lamp', furnitureId: 'lamp', x: -3, y: 0 },
  { instanceId: 'starter_paw_bowl', furnitureId: 'paw_bowl', x: 12, y: 0 },
  { instanceId: 'starter_pet_fountain', furnitureId: 'pet_fountain', x: 13, y: 0 },
];

/** 各宠物专属的初始家具（与 homeStarterLayout.ts 的 pets 表一致） */
export const PET_STARTER_SEEDS: Readonly<Record<StarterPetKind, readonly StarterLayoutSeed[]>> = {
  cat: [
    { instanceId: 'starter_cat_tree', furnitureId: 'cat_tree', x: 9, y: 0 },
    { instanceId: 'welcome_petbed', furnitureId: 'petbed', x: 9, y: 3 },
    { instanceId: 'starter_yarn', furnitureId: 'yarn_basket', x: 12, y: 2 },
  ],
  dog: [
    { instanceId: 'starter_dog_cushion', furnitureId: 'dog_cushion', x: 9, y: 3 },
    { instanceId: 'starter_dog_toys', furnitureId: 'dog_toy_basket', x: 9, y: 0 },
  ],
  rabbit: [
    { instanceId: 'starter_bunny_slide', furnitureId: 'bunny_slide', x: 9, y: 0 },
    { instanceId: 'starter_tunnel', furnitureId: 'toy_tunnel', x: 9, y: 3 },
    { instanceId: 'welcome_petbed', furnitureId: 'petbed', x: 12, y: 2 },
  ],
  duck: [
    { instanceId: 'starter_duck_nest', furnitureId: 'duck_nest', x: 9, y: 3 },
    { instanceId: 'starter_duck_tub', furnitureId: 'pet_tub', x: 9, y: 0 },
  ],
};

/**
 * 生成初始背包家具清单和已摆放家具（不共享可变对象）。
 * 顺序和坐标与客户端 buildHomeStarterLayout 相同：先基础 + 欢迎家具，再按种子补入未在清单里的实例；
 * 已摆放列表只含种子，小床 f_bed 在背包里等待玩家摆放。
 */
export function buildStarterLayout(
  petKind: StarterPetKind,
  now: number,
): { inventory: StarterFurnitureInventoryEntry[]; placed: StarterPlacedFurniture[] } {
  const inventory: StarterFurnitureInventoryEntry[] = [...HOME_STARTER_FURNITURE, ...WELCOME_FURNITURE].map((item) => ({ ...item }));
  const seeds = [...COMMON_STARTER_SEEDS, ...PET_STARTER_SEEDS[petKind]];
  const placed: StarterPlacedFurniture[] = [];
  for (const seed of seeds) {
    if (!inventory.some((item) => item.instanceId === seed.instanceId)) {
      inventory.push({ instanceId: seed.instanceId, furnitureId: seed.furnitureId });
    }
    const rotation = seed.rotation ?? (seed.furnitureId === 'sofa' ? 3 : 0);
    placed.push({
      instanceId: seed.instanceId,
      furnitureId: seed.furnitureId,
      x: seed.x,
      y: seed.y,
      rotation,
      z: 0,
      state: {},
      placedAt: now + placed.length,
    });
  }
  return { inventory, placed };
}

/**
 * 卧室初始小物品（与 game-client/src/core/interaction/location.ts::defaultBedroomItems 相同）。
 * 每次返回新对象，避免多个角色共享可变状态。
 */
export function defaultBedroomItems(): Array<Record<string, unknown>> {
  return [
    {
      instanceId: 'bi_teddy_1',
      defId: 'teddy_bear',
      location: { kind: 'anchor', owner: { kind: 'builtin', id: 'bedroom_bed' }, anchorId: 'bed_top' },
      state: {},
    },
    {
      instanceId: 'bi_bunny_1',
      defId: 'white_bunny',
      location: { kind: 'anchor', owner: { kind: 'builtin', id: 'bedroom_bed' }, anchorId: 'bed_top' },
      state: {},
    },
    {
      instanceId: 'bi_ball_1',
      defId: 'bouncy_ball',
      location: { kind: 'floor', zoneId: 'bedroom', x: -288, y: 318 },
      state: {},
    },
    {
      instanceId: 'bi_book_1',
      defId: 'story_book',
      location: { kind: 'anchor', owner: { kind: 'builtin', id: 'bedroom_nightstand' }, anchorId: 'top' },
      state: { page: 0 },
    },
    {
      instanceId: 'bi_music_1',
      defId: 'music_box',
      location: { kind: 'anchor', owner: { kind: 'builtin', id: 'bedroom_nightstand' }, anchorId: 'top' },
      state: { playing: false },
    },
    {
      instanceId: 'bi_block_1',
      defId: 'block_red',
      location: { kind: 'floor', zoneId: 'bedroom', x: -202, y: 322 },
      state: {},
    },
    {
      instanceId: 'bi_block_2',
      defId: 'block_blue',
      location: { kind: 'floor', zoneId: 'bedroom', x: -184, y: 322 },
      state: {},
    },
    {
      instanceId: 'bi_block_3',
      defId: 'block_yellow',
      location: { kind: 'container', owner: { kind: 'builtin', id: 'bedroom_toybox' }, slotId: 'slot_0' },
      state: {},
    },
    {
      instanceId: 'bi_block_4',
      defId: 'block_pink',
      location: { kind: 'container', owner: { kind: 'builtin', id: 'bedroom_toybox' }, slotId: 'slot_1' },
      state: {},
    },
  ];
}

export interface StarterMastery {
  level: number;
  streak: number;
  struggleStreak: number;
  maxLevel: number;
  clears: number;
}

export function defaultMastery(): Record<string, StarterMastery> {
  const one = (): StarterMastery => ({ level: 1, streak: 0, struggleStreak: 0, maxLevel: 3, clears: 0 });
  return {
    math_checkout: one(),
    math_shop: one(),
    english_listen: one(),
    mini_games: one(),
    math_restock: one(),
  };
}

export function defaultSettings(characterId: string, restMinutes: number, voiceEn: string): Record<string, unknown> {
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
