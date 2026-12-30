import { TOILET } from '../interaction/toilet';
import { HOME_PROP_ORIGINS } from '../scene/home/homeLayout';
import { homeBuiltInRegistry, homeOwnerInstanceIds } from '../scene/home/homeEntities';
/**
 * 秘密小屋统一「物品功能属性」注册中心（纯逻辑，零 DOM 依赖）。
 *
 * 设计原则：
 * - 每个内置设施与每件可摆放家具都有明确的功能属性（HomeObjectFunction）、中英单词名与交互锚点；
 * - 点击某件物品，主角即前往「被点击的那一件具体物品」执行对应动作（例如：点哪张床睡哪张床并盖被子；
 *   点哪把椅子或马桶，就按该物品朝向坐上去；点冰箱只开冰箱、点灶台只开灶台、点高桌只做餐桌互动）。
 */
import type { FacingDir, FurnitureDef, PlacedFurniture } from '../types';
import type { ObjectInspection } from '../interaction/voiceBinding';
import { canonicalChairFacing } from '../scene/interaction/seatTypes';
import { CELL, GARDEN, WALL_ROWS, artTransform, sizeOf, type HomeZoneId } from './room';

export type HomeObjectFunction =
  | 'wash_hands'
  | 'wipe_face'
  | 'use_toilet'
  | 'take_bath'
  | 'sleep_bed'
  | 'sit_chair'
  | 'wardrobe'
  | 'mirror'
  | 'vanity'
  | 'dress_up'
  | 'open_fridge'
  | 'cook_stove'
  | 'dining_table'
  | 'exit_door'
  | 'umbrella_rack' | 'shoe_cabinet' | 'teddy'
  | 'bag_rack'
  | 'town_guide_book'
  | 'curtains'
  | 'piggy_bank'
  | 'star_phone'
  | 'toybox'
  | 'clock'
  | 'light'
  | 'music'
  | 'tea'
  | 'pet_tub'
  /** 43 号 H09：宠物饮水台（小伙伴走过去低头喝 3 秒） */
  | 'pet_fountain'
  | 'container'
  | 'tent'
  | 'flower_stand'
  | 'bookshelf'
  | 'pet_item'
  /** 50 号：院子的设施——自动门、泳池（下水 / 上岸）、宠物小屋、许愿池、只报单词的装饰 */
  | 'auto_door'
  | 'swim_pool'
  | 'pet_house'
  | 'wish_fountain'
  | 'use_swing'
  | 'garden_deco'
  | 'none';

export interface BuiltInHomeObject {
  id: string;
  zone: HomeZoneId;
  fn: HomeObjectFunction;
  wordEn: string;
  wordZh: string;
  x: number;
  y: number;
  sortY: number;
  /** 主角走到该物品互动时的停靠点 */
  standX: number;
  standY: number;
  /** 坐姿（椅子/马桶）或浴缸/睡觉时的锚点与朝向 */
  seatX?: number;
  seatY?: number;
  seatFacing?: FacingDir;
  /** 床的被子颜色与中心点（用于睡姿盖被子渲染） */
  quiltColor?: string;
  quiltStroke?: string;
  bedCenterX?: number;
  bedPillowY?: number;
  bedWidth?: number;
}

/** 固定物件的停靠与姿态直接读取实例。独立点按右餐椅时取它自己的镜像锚点。 */
function indoorProp(id: keyof typeof HOME_PROP_ORIGINS, approachId = 'approach') {
  const registry = homeBuiltInRegistry();
  const [instanceId] = homeOwnerInstanceIds(registry, id);
  const anchors = registry.getResolved(instanceId)?.anchors ?? [];
  const stand = anchors.find(anchor => anchor.kind === 'approach' && anchor.id === approachId);
  if (!stand) throw new Error(`Missing approach for home prop ${id}`);
  const seat = anchors.find(anchor => anchor.kind === 'seat' || anchor.kind === 'sleep');
  const at = HOME_PROP_ORIGINS[id];
  return {
    id, ...at, sortY: at.y, standX: stand.point.x, standY: stand.point.y,
    ...(seat ? { seatX: seat.point.x, seatY: seat.point.y, seatFacing: seat.facing } : {}),
  };
}

export const BUILT_IN_HOME_OBJECTS: readonly BuiltInHomeObject[] = [
  // ───────── 卫生间 Bathroom (-480..-240) ─────────
  {
    ...indoorProp('bath_sink'),
    zone: 'bathroom',
    fn: 'wash_hands',
    wordEn: 'Washbasin',
    wordZh: '镜子台盆',
  },
  {
    ...indoorProp('bath_towel'),
    seatFacing: 'up',
    zone: 'bathroom',
    fn: 'wipe_face',
    wordEn: 'Towel',
    wordZh: '毛巾架',
  },
  {
    ...indoorProp('bath_toilet'),
    zone: 'bathroom',
    fn: 'use_toilet',
    wordEn: TOILET.noun.en,
    wordZh: TOILET.noun.zh,
  },
  {
    ...indoorProp('bath_tub'),
    zone: 'bathroom',
    fn: 'take_bath',
    wordEn: 'Bathtub',
    wordZh: '浴缸',
  },
  // ───────── 卧室 Bedroom (-240..0) ─────────
  {
    ...indoorProp('wardrobe'),
    zone: 'bedroom',
    fn: 'wardrobe',
    wordEn: 'Wardrobe',
    wordZh: '大衣柜',
  },
  {
    ...indoorProp('bedroom_nightstand'),
    zone: 'bedroom',
    fn: 'light',
    wordEn: 'Lamp',
    wordZh: '床头灯',
  },
  {
    ...indoorProp('bedroom_bed'),
    zone: 'bedroom',
    fn: 'sleep_bed',
    wordEn: 'Bed',
    wordZh: '大床',
    bedCenterX: HOME_PROP_ORIGINS.bedroom_bed.x,
    bedPillowY: HOME_PROP_ORIGINS.bedroom_bed.y - 70,
    bedWidth: 78,
    quiltColor: '#C4B5FD',
    quiltStroke: '#7C3AED',
  },
  {
    ...indoorProp('mirror'),
    zone: 'bedroom',
    fn: 'mirror',
    wordEn: 'Mirror',
    wordZh: '穿衣镜',
  },
  {
    ...indoorProp('bedroom_toybox'),
    zone: 'bedroom',
    fn: 'toybox',
    wordEn: 'Toy Box',
    wordZh: '玩具箱',
  },
  // ───────── 玄关 Entryway (560..880，62 号 V3) ─────────
  {
    ...indoorProp('front-door'),
    zone: 'entryway',
    fn: 'exit_door',
    wordEn: 'Door',
    wordZh: '家门',
  },
  {
    ...indoorProp('entryway_mat'),
    sortY: WALL_ROWS * CELL + 1,
    zone: 'entryway',
    fn: 'none',
    wordEn: 'Doormat',
    wordZh: '欢迎地垫',
  },
  { ...indoorProp('entryway_umbrella_rack'), zone: 'entryway', fn: 'umbrella_rack', wordEn: 'Umbrella Rack', wordZh: '雨伞架' },
  { ...indoorProp('entryway_shoe_cabinet'), zone: 'entryway', fn: 'shoe_cabinet', wordEn: 'Shoe Cabinet', wordZh: '鞋柜' },
  {
    ...indoorProp('entryway_bag_rack'),
    zone: 'entryway',
    fn: 'bag_rack',
    wordEn: 'Bag Rack',
    wordZh: '玄关挂包架',
  },
  {
    ...indoorProp('town_guide_book'),
    zone: 'entryway',
    fn: 'town_guide_book',
    wordEn: 'Town Guide Book',
    wordZh: '小镇居民手册',
  },
  // ───────── 厨房 Kitchen (880..1240，62 号 V3) ─────────
  {
    ...indoorProp('fridge'),
    zone: 'kitchen',
    fn: 'open_fridge',
    wordEn: 'Fridge',
    wordZh: '冰箱',
  },
  {
    ...indoorProp('stove'),
    zone: 'kitchen',
    fn: 'cook_stove',
    wordEn: 'Stove',
    wordZh: '灶台',
  },
  {
    ...indoorProp('kitchen_chair'),
    zone: 'kitchen',
    fn: 'sit_chair',
    wordEn: 'Chair',
    wordZh: '餐椅',
  },
  {
    ...indoorProp('kitchen_chair_right'),
    zone: 'kitchen',
    fn: 'sit_chair',
    wordEn: 'Chair',
    wordZh: '右餐椅',
  },
  {
    ...indoorProp('dining', 'serve'),
    zone: 'kitchen',
    fn: 'dining_table',
    wordEn: 'Dining Table',
    wordZh: '高餐桌',
  },
  // ───────── 院子 Garden (1240..1960)：62 号 V3，几何取自 room.ts 的 GARDEN ─────────
  {
    id: 'garden_auto_door',
    zone: 'garden',
    fn: 'auto_door',
    wordEn: 'Automatic Door',
    wordZh: '自动门',
    x: GARDEN.door.x,
    y: 180,
    sortY: GARDEN.door.y2,
    standX: GARDEN.door.indoorWaitX,
    standY: 200,
  },
  {
    id: 'garden_pool',
    zone: 'garden',
    fn: 'swim_pool',
    wordEn: 'Swimming Pool',
    wordZh: '泳池',
    x: GARDEN.poolEntry.outside.x,
    y: 200,
    sortY: GARDEN.pool.maxY,
    standX: GARDEN.poolEntry.outside.x,
    standY: GARDEN.poolEntry.outside.y,
    seatX: GARDEN.poolEntry.inside.x,
    seatY: GARDEN.poolEntry.inside.y,
    seatFacing: 'up',
  },
  {
    id: 'garden_pet_house',
    zone: 'garden',
    fn: 'pet_house',
    wordEn: 'Pet House',
    wordZh: '宠物小屋',
    x: GARDEN.petHouse.door.x,
    y: 180,
    sortY: 201,
    standX: GARDEN.petHouse.door.x,
    standY: 250,
  },
  {
    id: 'garden_bench',
    zone: 'garden',
    fn: 'sit_chair',
    wordEn: 'Bench',
    wordZh: '长椅',
    x: GARDEN.bench.seats[0].x,
    y: GARDEN.bench.seats[0].y,
    sortY: GARDEN.bench.sortY,
    standX: GARDEN.bench.approach.x,
    standY: GARDEN.bench.approach.y,
    seatX: GARDEN.bench.seats[0].x,
    seatY: GARDEN.bench.seats[0].y,
    seatFacing: GARDEN.bench.facing,
  },
  {
    id: 'garden_wish_fountain',
    zone: 'garden',
    fn: 'wish_fountain',
    wordEn: 'Wish Fountain',
    wordZh: '许愿池',
    x: GARDEN.fountain.center.x,
    y: GARDEN.fountain.center.y,
    sortY: GARDEN.fountain.maxY + 2,
    standX: GARDEN.fountain.approach.x,
    standY: GARDEN.fountain.approach.y,
  },
  {
    id: 'garden_swing',
    zone: 'garden',
    fn: 'use_swing',
    wordEn: 'Swing',
    wordZh: '秋千',
    x: GARDEN.swing.x,
    y: GARDEN.swing.y,
    sortY: GARDEN.swing.y,
    standX: GARDEN.swing.approach.x,
    standY: GARDEN.swing.approach.y,
    seatX: GARDEN.swing.seatX,
    seatY: GARDEN.swing.seatY,
    seatFacing: GARDEN.swing.facing,
  },
  ...GARDEN.trees.map((t) => ({
    id: t.id,
    zone: 'garden' as HomeZoneId,
    fn: 'garden_deco' as HomeObjectFunction,
    wordEn: t.blossom ? 'Blossom Tree' : 'Shady Tree',
    wordZh: t.blossom ? '花树' : '大树',
    x: t.x,
    y: t.y,
    sortY: t.y,
    standX: t.stand.x,
    standY: t.stand.y,
  })),
  ...GARDEN.lamps.map((l) => ({
    id: l.id,
    zone: 'garden' as HomeZoneId,
    fn: 'garden_deco' as HomeObjectFunction,
    wordEn: 'Lamp',
    wordZh: '草坪灯',
    x: l.x,
    y: l.y,
    sortY: l.y,
    standX: l.stand.x,
    standY: l.stand.y,
  })),
  ...GARDEN.mats.map((m, i) => ({
    id: `garden_mat_${i + 1}`,
    zone: 'garden' as HomeZoneId,
    fn: 'garden_deco' as HomeObjectFunction,
    wordEn: 'Pet Mat',
    wordZh: '宠物垫',
    x: m.x,
    y: m.y,
    sortY: m.y,
    standX: m.x,
    standY: m.y,
  })),
];

export const BUILT_IN_HOME_OBJECT_MAP = new Map<string, BuiltInHomeObject>(
  BUILT_IN_HOME_OBJECTS.map((obj) => [obj.id, obj]),
);

/** 院子里的装饰（树、灯、垫子、花坛）：点了只报单词、冒个小星星，不用走过去 */
const GARDEN_WORDS: ReadonlyArray<readonly [id: string, en: string, zh: string]> = [
  ...GARDEN.flowers.map((bed): readonly [string, string, string] => [bed.id, 'Flower Bed', '花坛']),
];

export function gardenWordOf(id: string): { en: string; zh: string } | null {
  const hit = GARDEN_WORDS.find(([wordId]) => wordId === id);
  return hit ? { en: hit[1], zh: hit[2] } : null;
}

/**
 * 根据家具定义判断其统一功能属性（B11 修复 / §3）：
 * - wardrobe / mirror / vanity 语义分离：穿衣镜走照镜子，衣柜走统一实景开门/换装，梳妆台同时具备照镜子+换装+收纳；
 * - 不因皮肤、购买与否、位置或朝向而产生分叉能力。
 */
export function functionOfFurniture(def: FurnitureDef): HomeObjectFunction {
  if (def.id === 'bed' || def.interactive.includes('sleep')) return 'sleep_bed';
  if (def.id === 'pink_fridge') return 'open_fridge';
  if (def.id === 'toy_kitchen' || def.id === 'oven' || def.interactive.includes('bake')) return 'cook_stove';
  if (def.id === 'teddy') return 'teddy';
  if (def.id === 'wardrobe') return 'wardrobe';
  if (def.id === 'vanity') return 'vanity';
  if (def.id === 'mirror' || def.id === 'pet_mirror' || def.interactive.includes('mirror')) return 'mirror';
  if (def.id === 'toybox') return 'toybox';
  if (def.id === 'dresser' || def.id === 'gift_box' || def.id === 'rainbow_register') return 'container';
  if (def.id === 'star_tent') return 'tent';
  if (def.id === 'clock') return 'clock';
  if (def.id === 'pet_tub' || def.interactive.includes('bubbles')) return 'pet_tub';
  if (def.id === 'flower_stand' || def.id === 'bouquet_rack' || def.interactive.includes('bloom')) return 'flower_stand';
  if (def.id === 'bookshelf') return 'bookshelf';
  if (def.id === 'teaset' || def.interactive.includes('tea')) return 'tea';
  if (def.id === 'star_curtain') return 'curtains';
  // 43 号 H09：饮水台有自己的动作（drink），不再和食盆、毛线篮一样只翻一个开关
  if (def.id === 'pet_fountain' || def.interactive.includes('drink')) return 'pet_fountain';
  if (
    def.id === 'petbed' ||
    def.id === 'dog_cushion' || def.id === 'duck_nest' ||
    def.id === 'paw_bowl' ||
    def.id === 'yarn_basket' ||
    def.id === 'cat_tree' ||
    def.id === 'bunny_slide' ||
    def.id === 'toy_tunnel'
  ) {
    return 'pet_item';
  }
  if (def.interactive.includes('sit')) return 'sit_chair';
  if (def.interactive.includes('light')) return 'light';
  if (def.interactive.includes('music')) return 'music';
  return 'none';
}

/** 供鼠标悬停/点击弹出的可朗读英文名（首字母大写、干净可读） */
export function furnitureWordEn(def: FurnitureDef): string {
  const raw = (def.en || def.id).trim();
  if (!raw) return 'Furniture';
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

/** 构造内置设施的语境化点击朗读描述符（绑定 id + fn，消除重复 Look at my） */
export function builtInInspectionOf(
  obj: Pick<BuiltInHomeObject, 'id' | 'wordEn' | 'wordZh' | 'fn'>,
): ObjectInspection {
  return { en: obj.wordEn, zh: obj.wordZh, defId: obj.id, kind: obj.fn };
}

/** 计算一件已摆放床具的睡姿锚点与盖被参数（确保点哪张床就睡哪张床并准确盖上被子） */
export function bedSleepSpec(def: FurnitureDef, p: PlacedFurniture, quiltColor = '#F472B6', quiltStroke = '#DB2777') {
  const t = artTransform(def, p);
  const cx = t.x + def.artW * 0.5;
  const bottom = t.y + def.artH;
  return {
    id: `furn:${p.instanceId}`,
    centerX: cx,
    bottomY: bottom,
    pillowY: t.y + def.artH * 0.44,
    seatY: bottom - 22,
    width: Math.min(82, def.artW - 6),
    quiltColor,
    quiltStroke,
  };
}

/** 计算一件可坐家具（椅子 / 凳子 / 沙发）的坐姿锚点与朝向：有朝向按旋转方向，无朝向默认朝下面对玩家 */
export function chairSeatSpec(def: FurnitureDef, p: PlacedFurniture): { x: number; y: number; facing: FacingDir } {
  const { w, h } = sizeOf(def, p.rotation);
  const cx = p.x * CELL + (w * CELL) * 0.5;
  const bottom = (p.y + WALL_ROWS + h) * CELL;
  const facing = canonicalChairFacing(p.rotation === 2 ? 'left' : p.rotation === 1 ? 'right' : p.rotation === 3 ? 'up' : 'down');
  return { x: cx, y: facing === 'up' ? bottom - 12 : bottom - 4, facing };
}
