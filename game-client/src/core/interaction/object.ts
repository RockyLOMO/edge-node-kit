/**
 * 秘密小屋 V3 统一场景对象模型（纯逻辑，零 DOM / 存储 / 网络依赖）。
 *
 * 采用「能力组合」而非深继承：
 * - 家具、小物品、人物、宠物统一用 ObjectRef 引用；
 * - 能力标签（Capability）与交互锚点（AnchorSpec）为渲染、命中和拖放提供单一事实来源。
 */
import type { FacingDir, FurnitureDef, PlacedFurniture } from '../types';
import { CELL, WALL_ROWS, artTransform, sizeOf, zoneForX, type HomeZoneId } from '../home/room';
import { GARDEN, HOME_PROP_ORIGINS } from '../scene/home/homeLayout';
import { isSmallPlaceableVolume } from '../scene/navigation/placementVolume';

export type ObjectRef = {
  kind: 'builtin' | 'furniture' | 'item' | 'actor';
  id: string;
};

export type Capability =
  | 'openable'
  | 'pickable'
  | 'wearable'
  | 'surface'
  | 'container'
  | 'sittable'
  | 'sleepable'
  | 'toggleable'
  | 'readable'
  | 'usable'
  | 'speakable';

export type ItemLocation =
  | { kind: 'floor'; zoneId: HomeZoneId; x: number; y: number }
  | { kind: 'anchor'; owner: ObjectRef; anchorId: string }
  | { kind: 'container'; owner: ObjectRef; slotId: string }
  | { kind: 'hand'; actorId: 'player' | 'pet'; slot: 'left' | 'right' }
  | { kind: 'storage' };

export interface SceneItemInstance {
  instanceId: string;
  defId: string;
  location: ItemLocation;
  state?: Record<string, boolean | number | string>;
}

export type FloorPattern = 'wood-staggered' | 'tile-grid' | 'legacy-lines';

/** 单个房间分区的独立环境状态（窗帘开关、开合度、局部灯具、地板材质） */
export interface RoomZoneState {
  curtainsOpen?: boolean;
  /** 0 = 完全拉上，1 = 完全拉开 */
  curtainRatio?: number;
  /** 局部灯具开关（如卧室床头灯） */
  lightOn?: boolean;
  /** 地板纹理材质（独立于配色主题；旧档缺省时不覆写已选主题） */
  floorPattern?: FloorPattern;
}

export interface SceneItemDef {
  id: string;
  en: string;
  zh: string;
  kind: 'plush' | 'ball' | 'book' | 'block' | 'music';
  color: string;
  accent: string;
  /** 地面/桌面占地体积（供 placementVolume.isSmallPlaceableVolume 统一判定是否可自由摆放） */
  readonly footprint: { readonly width: number; readonly depth: number };
  capabilities: readonly Capability[];
  pickLineEn: string;
  useLineEn: string;
  /** 底层对象点击语境句轮换列表（全部复用已入库双音色 ready 音频） */
  tapLines?: readonly { readonly en: string; readonly zh: string }[];
  /**
   * 57 号 §3.1：这件小物品的实体几何定义 id。没写 = core/scene/itemGeometryRef.ts 按 id 推断（item_<id>）；
   * 注册表里没有这个定义时这件物品没有世界几何（小物品落地本来就不独立占地，57 号 §3.3）。
   */
  geometryRef?: string;
}

/** 卧室第一批可交互小物品定义（G1 验收标配） */
export const SCENE_ITEM_DEFS: readonly SceneItemDef[] = [
  {
    id: 'teddy_bear',
    en: 'Teddy Bear',
    zh: '毛绒熊',
    kind: 'plush',
    color: '#D97706',
    accent: '#FEF3C7',
    footprint: { width: 22, depth: 14 },
    capabilities: ['pickable', 'usable', 'speakable'],
    pickLineEn: 'A soft teddy bear!',
    useLineEn: 'Hug the teddy bear!',
    tapLines: [
      { en: 'A soft teddy bear!', zh: '一只软软的毛绒熊！' },
      { en: 'Hug the teddy bear!', zh: '抱抱毛绒熊！' },
      { en: "I'd like to hug the teddy bear.", zh: '我想抱抱毛绒熊。' },
    ],
  },
  {
    id: 'white_bunny',
    en: 'White Bunny',
    zh: '小白兔玩偶',
    kind: 'plush',
    color: '#FFFFFF',
    accent: '#FBCFE8',
    footprint: { width: 22, depth: 14 },
    capabilities: ['pickable', 'usable', 'speakable'],
    pickLineEn: 'A soft white bunny!',
    useLineEn: 'Hug the white bunny!',
    tapLines: [
      { en: 'A soft white bunny!', zh: '一只软软的小白兔玩偶！' },
      { en: 'Hug the white bunny!', zh: '抱抱小白兔玩偶！' },
      { en: "I'd like to hug the white bunny.", zh: '我想抱抱小白兔玩偶。' },
    ],
  },
  {
    id: 'bouncy_ball',
    en: 'Blue Ball',
    zh: '蓝色皮球',
    kind: 'ball',
    color: '#38BDF8',
    accent: '#FEF08A',
    footprint: { width: 22, depth: 16 },
    capabilities: ['pickable', 'usable', 'speakable'],
    pickLineEn: 'Here is the blue ball!',
    useLineEn: 'Bounce the ball!',
    tapLines: [
      { en: 'Here is the blue ball!', zh: '蓝色皮球在这里！' },
      { en: 'Bounce the ball!', zh: '拍拍皮球吧！' },
      { en: "Let's toss the ball.", zh: '我们来抛皮球吧！' },
    ],
  },
  {
    id: 'story_book',
    en: 'Storybook',
    zh: '故事书',
    kind: 'book',
    color: '#F472B6',
    accent: '#FEF08A',
    footprint: { width: 24, depth: 16 },
    capabilities: ['pickable', 'readable', 'speakable'],
    pickLineEn: 'Open the storybook.',
    useLineEn: 'Read a story!',
    tapLines: [
      { en: 'Open the storybook.', zh: '打开故事书。' },
      { en: "Let's read a story.", zh: '我们一起读故事吧。' },
      { en: "I'd like to read a book.", zh: '我想读一本书。' },
    ],
  },
  {
    id: 'block_red',
    en: 'Red Block',
    zh: '红色积木',
    kind: 'block',
    color: '#FB7185',
    accent: '#FFE4E6',
    footprint: { width: 18, depth: 14 },
    capabilities: ['pickable', 'usable', 'speakable'],
    pickLineEn: 'A red block.',
    useLineEn: 'Stack the blocks!',
    tapLines: [
      { en: 'A red block.', zh: '一块红色积木。' },
      { en: 'Stack the blocks!', zh: '我们来搭积木吧！' },
      { en: "Let's count the blocks.", zh: '我们来数一数积木吧。' },
    ],
  },
  {
    id: 'block_blue',
    en: 'Blue Block',
    zh: '蓝色积木',
    kind: 'block',
    color: '#60A5FA',
    accent: '#DBEAFE',
    footprint: { width: 18, depth: 14 },
    capabilities: ['pickable', 'usable', 'speakable'],
    pickLineEn: 'A blue block.',
    useLineEn: 'Stack the blocks!',
    tapLines: [
      { en: 'A blue block.', zh: '一块蓝色积木。' },
      { en: 'Stack the blocks!', zh: '我们来搭积木吧！' },
      { en: "Let's count the blocks.", zh: '我们来数一数积木吧。' },
    ],
  },
  {
    id: 'block_yellow',
    en: 'Yellow Block',
    zh: '黄色积木',
    kind: 'block',
    color: '#FBBF24',
    accent: '#FEF9C3',
    footprint: { width: 18, depth: 14 },
    capabilities: ['pickable', 'usable', 'speakable'],
    pickLineEn: 'A yellow block.',
    useLineEn: 'Stack the blocks!',
    tapLines: [
      { en: 'A yellow block.', zh: '一块黄色积木。' },
      { en: 'Stack the blocks!', zh: '我们来搭积木吧！' },
      { en: "Let's count the blocks.", zh: '我们来数一数积木吧。' },
    ],
  },
  {
    id: 'block_pink',
    en: 'Pink Block',
    zh: '粉色积木',
    kind: 'block',
    color: '#F472B6',
    accent: '#FCE7F3',
    footprint: { width: 18, depth: 14 },
    capabilities: ['pickable', 'usable', 'speakable'],
    pickLineEn: 'A pink block.',
    useLineEn: 'Stack the blocks!',
    tapLines: [
      { en: 'A pink block.', zh: '一块粉色积木。' },
      { en: 'Stack the blocks!', zh: '我们来搭积木吧！' },
      { en: "Let's count the blocks.", zh: '我们来数一数积木吧。' },
    ],
  },
  {
    id: 'music_box',
    en: 'Music Box',
    zh: '八音盒',
    kind: 'music',
    color: '#C084FC',
    accent: '#FDE047',
    footprint: { width: 22, depth: 14 },
    capabilities: ['pickable', 'toggleable', 'usable', 'speakable'],
    pickLineEn: 'Play the music box.',
    useLineEn: 'Play the music box.',
    tapLines: [
      { en: 'Play the music box.', zh: '播放八音盒吧。' },
      { en: "Let's play some music.", zh: '我们来放一首音乐吧。' },
      { en: "I'd like to hear a song.", zh: '我想听一首歌。' },
    ],
  },
];

export const SCENE_ITEM_DEF_MAP = new Map<string, SceneItemDef>(
  SCENE_ITEM_DEFS.map((d) => [d.id, d]),
);

/** 按统一碰撞体积阈值判定该小物品能否在家中任意合法表面/地板自由摆放 */
export function isFreelyPlaceableSmallItem(def: SceneItemDef | undefined): boolean {
  return Boolean(def && isSmallPlaceableVolume(def.footprint));
}

export interface AnchorSpec {
  owner: ObjectRef;
  anchorId: string;
  zone: HomeZoneId;
  x: number;
  y: number;
  /** 停放在此表面/容器上的小物品统一 depth-sort 基准（严格高于宿主家具，防遮挡） */
  readonly sortY?: number;
  kind: 'surface' | 'container';
  capacity: number;
  labelEn: string;
  labelZh: string;
  facing?: FacingDir;
}

/** 全屋内置设施常量锚点（统一从 HOME_PROP_ORIGINS 与 GARDEN 派生，渲染/排序/拖放共用同一事实来源） */
export const HOME_BUILT_IN_ANCHORS: readonly AnchorSpec[] = [
  {
    owner: { kind: 'builtin', id: 'bedroom_nightstand' },
    anchorId: 'top',
    zone: 'bedroom',
    x: HOME_PROP_ORIGINS.bedroom_nightstand.x,
    y: 236,
    sortY: 274,
    kind: 'surface',
    capacity: 2,
    labelEn: 'Nightstand',
    labelZh: '床头柜',
  },
  {
    owner: { kind: 'builtin', id: 'bedroom_bed' },
    anchorId: 'bed_top',
    zone: 'bedroom',
    x: HOME_PROP_ORIGINS.bedroom_bed.x,
    y: 248,
    sortY: 286,
    kind: 'surface',
    capacity: 3,
    labelEn: 'Bed',
    labelZh: '大床',
  },
  {
    owner: { kind: 'builtin', id: 'bedroom_toybox' },
    anchorId: 'inside',
    zone: 'bedroom',
    x: HOME_PROP_ORIGINS.bedroom_toybox.x,
    y: 282,
    sortY: 294,
    kind: 'container',
    capacity: 6,
    labelEn: 'Toy Box',
    labelZh: '玩具箱',
  },
  {
    owner: { kind: 'builtin', id: 'dining' },
    anchorId: 'top',
    zone: 'kitchen',
    x: HOME_PROP_ORIGINS.dining.x,
    y: 226,
    sortY: 284,
    kind: 'surface',
    capacity: 4,
    labelEn: 'Dining Table',
    labelZh: '餐桌',
  },
  {
    owner: { kind: 'builtin', id: 'entryway_shoe_cabinet' },
    anchorId: 'top',
    zone: 'entryway',
    x: HOME_PROP_ORIGINS.entryway_shoe_cabinet.x,
    y: 94,
    sortY: 124,
    kind: 'surface',
    capacity: 2,
    labelEn: 'Shoe Cabinet',
    labelZh: '鞋柜',
  },
  {
    owner: { kind: 'builtin', id: 'garden_bench' },
    anchorId: 'top',
    zone: 'garden',
    x: Math.round((GARDEN.bench.minX + GARDEN.bench.maxX) / 2),
    y: 286,
    sortY: GARDEN.bench.sortY + 2,
    kind: 'surface',
    capacity: 2,
    labelEn: 'Garden Bench',
    labelZh: '院子长椅',
  },
];

/** 兼容既有单测导出名（指向全屋统一表） */
export const BEDROOM_BUILT_IN_ANCHORS = HOME_BUILT_IN_ANCHORS;

/** 故事书绘本短页（自然英语输入，不强制答题） */
export const BEDROOM_STORY_PAGES: ReadonlyArray<{ en: string; zh: string; icon: string }> = [
  {
    en: 'A little star fell into the bedroom.',
    zh: '一颗小星星落进了卧室里。',
    icon: '🌟',
  },
  {
    en: 'The teddy bear found the little star.',
    zh: '毛绒熊发现了这颗小星星。',
    icon: '🧸',
  },
  {
    en: 'They played with four colorful blocks.',
    zh: '它们一起搭了四块彩色积木。',
    icon: '🧱',
  },
  {
    en: 'Good night, little star!',
    zh: '晚安，小星星！',
    icon: '🌙',
  },
];

/** 卧室可选生活心愿（温和、可忽略、不阻断自由过家家） */
export interface BedroomGentleWish {
  id: string;
  en: string;
  zh: string;
  check: (items: readonly SceneItemInstance[]) => boolean;
}

export const BEDROOM_GENTLE_WISHES: readonly BedroomGentleWish[] = [
  {
    id: 'wish_three_blocks_box',
    en: 'Put three blocks in the box.',
    zh: '把三块积木放进玩具箱里吧。',
    check: (items) =>
      items.filter(
        (it) =>
          it.defId.startsWith('block_') &&
          it.location.kind === 'container' &&
          it.location.owner.id === 'bedroom_toybox',
      ).length >= 3,
  },
  {
    id: 'wish_teddy_on_bed',
    en: 'Put the teddy bear on the bed.',
    zh: '把毛绒熊放到大床上吧。',
    check: (items) =>
      items.some(
        (it) =>
          it.defId === 'teddy_bear' &&
          it.location.kind === 'anchor' &&
          it.location.owner.id === 'bedroom_bed',
      ),
  },
  {
    id: 'wish_find_blue_ball',
    en: 'Where is the blue ball?',
    zh: '蓝色皮球在哪里呢？拿起来玩玩吧。',
    check: (items) =>
      items.some(
        (it) => it.defId === 'bouncy_ball' && it.location.kind === 'hand',
      ),
  },
];

const SURFACE_FURNITURE_IDS = new Set([
  'table',
  'btable',
  'berry_table',
  'rainbow_desk',
  'bookshelf',
  'dresser',
  'vanity',
  'tv_console',
  'counter',
  'displayshelf',
  'sofa',
  'moon_sofa',
  'cloud_chair',
  'vanity_stool',
  'cushion',
  'petbed',
  'dog_cushion',
  'duck_nest',
]);

/**
 * 汇总当前房间内所有可供小物品放置的合法表面/容器锚点（全屋内置 + 已摆放家具）。
 */
export function collectRoomAnchors(
  defs: Map<string, FurnitureDef>,
  placed: readonly PlacedFurniture[],
): AnchorSpec[] {
  const out: AnchorSpec[] = [...HOME_BUILT_IN_ANCHORS];
  for (const p of placed) {
    const def = defs.get(p.furnitureId);
    if (!def || def.wall || def.layer === 'rug') continue;
    const t = artTransform(def, p);
    const { w, h } = sizeOf(def, p.rotation);
    const cx = p.x * CELL + (w * CELL) * 0.5;
    const bottom = (p.y + WALL_ROWS + h) * CELL;
    const zone = zoneForX(cx);

    if (def.id === 'toybox') {
      out.push({
        owner: { kind: 'furniture', id: p.instanceId },
        anchorId: 'inside',
        zone,
        x: cx,
        y: bottom - 18,
        sortY: bottom + 2,
        kind: 'container',
        capacity: 6,
        labelEn: def.en || 'Toy Box',
        labelZh: def.name,
      });
    } else if (def.id === 'bed') {
      out.push({
        owner: { kind: 'furniture', id: p.instanceId },
        anchorId: 'bed_top',
        zone,
        x: cx,
        y: t.y + def.artH * 0.52,
        sortY: bottom + 2,
        kind: 'surface',
        capacity: 3,
        labelEn: def.en || 'Bed',
        labelZh: def.name,
      });
    } else if (SURFACE_FURNITURE_IDS.has(def.id)) {
      out.push({
        owner: { kind: 'furniture', id: p.instanceId },
        anchorId: 'top',
        zone,
        x: cx,
        y: t.y + def.artH * 0.42,
        sortY: bottom + 2,
        kind: 'surface',
        capacity: 3,
        labelEn: def.en || def.name,
        labelZh: def.name,
      });
    }
  }
  return out;
}

export function sameObjectRef(a: ObjectRef, b: ObjectRef): boolean {
  return a.kind === b.kind && a.id === b.id;
}

/** ObjectRef 的稳定字符串键（事件幂等键、附着簿、诊断都用它）：`<kind>:<id>`，和 SurfaceOwner 里内置设施的写法一致 */
export function objectRefKey(ref: ObjectRef): string {
  return `${ref.kind}:${ref.id}`;
}

/**
 * 57 号 R5：ObjectRef（小屋内部的对象引用）→ 场景实体引用（附着簿 / 占用簿的键用的那一套）。
 * sceneId 就是这张地图的 id（小屋小物品只在 home），kind 原样带过去。
 */
export function toSceneEntityRef(
  ref: ObjectRef,
  sceneId = 'home',
): { readonly sceneId: string; readonly kind: ObjectRef['kind']; readonly id: string } {
  return { sceneId, kind: ref.kind, id: ref.id };
}
