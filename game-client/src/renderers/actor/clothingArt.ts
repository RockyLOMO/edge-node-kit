/**
 * 55 号 §5：146 款基础设计里「衣装」部分的款式特征表和共用的服饰美术原语。
 *
 * 每个基础设计（geometryId = 首配色物品 ID）在这里声明自己的款式特征：袖型、领口、门襟、下摆、
 * 织纹 / 拼色、胸前图案、口袋、识别特征、裤装部分、裙型与裙长。渲染器只按这些特征出图，
 * 不再按 ID 子串猜款式；同一组里任意两款至少有两处「不是换颜色」的设计区别。
 * 颜色来自目录（color / accent / shade），所有款式男女通用。
 *
 * 画布 320×400：肩线 y≈196、腰 y≈272–282、髋 y=300、膝 y=339、脚底 y=378；正 / 背面躯干 x 127–193，
 * 侧面躯干 x 130–191（面朝右，x 大的一侧是身体前面）。袖子和裤管不在这里：它们是绑在骨骼上的描边 / 裤筒。
 */
import { FASHION_CUTS, fashionButtonLayout, type FashionDesign } from '../../../../shared/actor/fashionDesign.ts';
import type { ClothingSlot, GarmentKind, ShoeCut, SockHeight } from '../../../../shared/actor/clothing';
import type { ClothingPaletteId } from './clothingPalettes';

export type GarmentView = 'front' | 'back' | 'left' | 'right';
export const isSideView = (view: GarmentView): boolean => view === 'left' || view === 'right';

export const WHITE = '#FFFFFF';
/** 金属色纽扣 / 拉链 / 徽章，不随配色变 */
export const GOLD = '#FDE047';
export const GOLD_DARK = '#B45309';

export type SleeveStyle =
  | 'none' // 无袖（背心、斗篷、背带裙的内搭另算）
  | 'short'
  | 'short_cuffed'
  | 'cap'
  | 'puff'
  | 'puff_long'
  | 'petal'
  | 'raglan_short'
  | 'raglan_long'
  | 'long'
  | 'long_cuffed'
  | 'long_ribbed'
  | 'outer'
  | 'outer_cuffed'
  | 'outer_ribbed'
  | 'outer_puff';

export type NeckStyle =
  | 'round'
  | 'crew'
  | 'v'
  | 'square'
  | 'polo'
  | 'collar'
  | 'sailor'
  | 'bow'
  | 'turtle'
  | 'hood'
  | 'stand'
  | 'rib_collar'
  | 'lapel'
  | 'shawl'
  | 'petal_collar'
  | 'clasp'
  | 'scallop'
  | 'bunny_hood'
  | 'dino_hood';

export type ClosureStyle = 'none' | 'buttons' | 'buttons2' | 'zip' | 'snap' | 'double_breasted' | 'open_buttons';

export type HemStyle = 'flat' | 'ribbed' | 'band' | 'peplum' | 'piping' | 'asymmetric';

export type PatternStyle =
  | 'none'
  | 'stripes'
  | 'check'
  | 'argyle'
  | 'cable'
  | 'rib'
  | 'hearts'
  | 'quilt'
  | 'denim'
  | 'yoke'
  | 'colorblock'
  | 'jersey'
  | 'vest'
  | 'apron'
  | 'gradient'
  | 'snowflake';

export type PrintStyle = 'none' | 'star' | 'dino' | 'rocket' | 'flower' | 'cloud' | 'moon' | 'strawberry';

export type PocketStyle = 'none' | 'kangaroo' | 'chest' | 'bear' | 'double_flap' | 'vest' | 'hip';

export type GarmentExtra =
  | 'constellation'
  | 'waist_ribbon'
  | 'flower_belt'
  | 'waist_bow_back'
  | 'straps'
  | 'heart_pocket'
  | 'lace'
  | 'sash'
  | 'bow_side'
  | 'sunflower_belt'
  | 'ribbon'
  | 'star_trail'
  | 'kilt_pin'
  | 'sport_lines'
  | 'spikes'
  | 'chest_badge'
  | 'wrap_panel'
  | 'wheel_badge'
  | 'large_buttons'
  | 'raindrops'
  | 'belt'
  | 'flower_badge'
  | 'train_badge'
  | 'tail'
  | 'joint_rings'
  | 'number23'
  | 'number10';

export type LegStyle = 'none' | 'skirt' | 'shorts' | 'long_shorts' | 'briefs' | 'pants';
export type PantsFit = 'straight' | 'slim' | 'wide' | 'bubble' | 'cuffed' | 'jogger' | 'relaxed';
export type LegPattern = 'none' | 'check' | 'star' | 'patch' | 'stripe' | 'crease' | 'denim' | 'cargo';
export type SkirtStyle = 'none' | 'a' | 'circle' | 'pleat' | 'kilt' | 'tier' | 'ruffle' | 'ball' | 'petal' | 'pouf' | 'tulle' | 'train' | 'pinafore';
export type SkirtLength = 'mini' | 'knee' | 'long' | 'floor';
export type OutfitTag = 'princess' | 'rainbow' | 'school' | 'street' | 'sport' | 'explorer' | 'rainy' | 'pajama' | 'party' | 'everyday';

export type GarmentFamily =
  | 'dress'
  | 'skirt'
  | 'tee'
  | 'shirt'
  | 'blouse'
  | 'hoodie'
  | 'sweater'
  | 'jacket'
  | 'coat'
  | 'cape'
  | 'shorts'
  | 'pants'
  | 'overalls'
  | 'pajamas'
  | 'onesie'
  | 'astronaut'
  | 'explorer'
  | 'chef'
  | 'swim'
  | 'sport';

export interface GarmentDesign {
  /** 街区系列仅这一色免费，其余八色走普通定价。 */
  readonly neighborhoodStarter?: ClothingPaletteId;
  readonly fashion?: FashionDesign;
  readonly geometryId: string;
  /** 55 号 §5 的英文名 / 中文名：目录、语音、界面都用这一份，配色变体共用同一个名字 */
  readonly en: string;
  readonly zh: string;
  readonly slot: ClothingSlot;
  readonly garmentKind: GarmentKind;
  readonly family: GarmentFamily;
  readonly sleeve: SleeveStyle;
  readonly neck: NeckStyle;
  readonly closure: ClosureStyle;
  readonly hem: HemStyle;
  readonly pattern: PatternStyle;
  readonly print: PrintStyle;
  readonly pocket: PocketStyle;
  readonly extras: readonly GarmentExtra[];
  /** 连体（dress 槽）的裤装部分；上下装各自声明 shorts / pants / skirt */
  readonly legs: LegStyle;
  readonly fit: PantsFit;
  readonly legPattern: LegPattern;
  /** 短裤的长短 */
  readonly length: 'short' | 'mid' | 'long';
  /** 腰头样式：口袋、抽绳、搭襻；none = 打底裤那样没有腰头 */
  readonly hip: 'plain' | 'five_pocket' | 'slant' | 'drawstring' | 'tab' | 'patch' | 'none';
  readonly skirt: SkirtStyle;
  readonly skirtLen: SkirtLength;
  /** 袖子用哪种颜色（拼色袖） */
  readonly sleeveColor: 'primary' | 'accent' | 'shade';
  /** 衣身下摆 y（正面 / 背面视角） */
  readonly hemY: number;
  readonly tuckInBoot: boolean;
  /** 穿它时是否隐藏内层上衣的袖片（长袖外套） */
  readonly hidesInnerSleeves: boolean;
  readonly recommendedFor: readonly ('boy' | 'girl')[];
  readonly outfitTags: readonly OutfitTag[];
}

type DesignInput = Partial<Omit<GarmentDesign, 'geometryId' | 'en' | 'zh' | 'slot' | 'garmentKind' | 'sleeveLength'>> &
  Pick<GarmentDesign, 'geometryId' | 'slot' | 'garmentKind'>;

const BASE: Omit<GarmentDesign, 'geometryId' | 'en' | 'zh' | 'slot' | 'garmentKind'> = {
  family: 'tee',
  sleeve: 'short',
  neck: 'round',
  closure: 'none',
  hem: 'flat',
  pattern: 'none',
  print: 'none',
  pocket: 'none',
  extras: [],
  legs: 'none',
  fit: 'straight',
  legPattern: 'none',
  length: 'mid',
  hip: 'plain',
  skirt: 'none',
  skirtLen: 'mini',
  sleeveColor: 'primary',
  hemY: 282,
  tuckInBoot: true,
  hidesInnerSleeves: false,
  recommendedFor: ['boy', 'girl'],
  outfitTags: ['everyday'],
};

export interface GarmentDesignEntry extends GarmentDesign {
  /** 服装有效覆盖（互斥与遮挡判定用） */
  readonly sleeveLength: 'none' | 'short' | 'mid' | 'long';
}

const SLEEVE_LENGTH_OF: Record<SleeveStyle, 'none' | 'short' | 'mid' | 'long'> = {
  none: 'none',
  short: 'short',
  short_cuffed: 'short',
  cap: 'short',
  puff: 'short',
  puff_long: 'long',
  petal: 'short',
  raglan_short: 'mid',
  raglan_long: 'long',
  long: 'long',
  long_cuffed: 'long',
  long_ribbed: 'long',
  outer: 'long',
  outer_cuffed: 'long',
  outer_ribbed: 'long',
  outer_puff: 'long',
};

/**
 * 55 号 §5.1–5.11 每个基础款的英文名 / 中文名（和方案表格逐字一致）。
 * 款式表只在这里写一次：目录生成器（scripts/gen-clothing-catalog.mjs）读它生成 items.json 的 en / zh，
 * 同一个基础款的所有配色共用这一句英文名，也就共用同一段语音。
 */
const NAMES: Readonly<Record<string, readonly [en: string, zh: string]>> = {
  top_petal_collar: ['Petal collar blouse', '花瓣翻领衫'],
  top_baker_double: ['Baker shirt', '双排扣烘焙衫'],
  top_box_polo: ['Boxy polo shirt', '方肩翻领衫'],
  top_bow_shirt: ['Bow tie shirt', '收袖领结衫'],
  top_picnic: ['Gingham blouse', '格纹泡袖衫'],
  top_smock: ['Gathered smock', '褶口罩衫'],
  bottom_cargo: ['Pocket trousers', '立体侧袋裤'],
  bottom_turnup: ['Turn-up trousers', '卷边直裤'],
  dress_leaf_wrap: ['Leaf wrap dress', '叶片围裹裙'],
  dress_moon_tier: ['Moon dress', '月牙层裙'],
  dress_split_bow: ['Two-tone bow dress', '撞色偏襟裙'],
  outerwear_pond: ['Pond raincoat', '湖畔兜帽风衣'],
  outerwear_star_lapel: ['Star blazer', '星章西装'],
  outerwear_mint_crop: ['Cropped jacket', '短款翻领外套'],
  outerwear_ribbon: ['Ribbon cardigan', '丝带开衫'],
  outerwear_stand: ['High collar jacket', '立领夹克'],
  outerwear_shawl: ['Shawl collar coat', '披肩领外搭'],
  outerwear_orchard: ['Orchard cardigan', '果园长款开衫'],
  dress_bloom_bell: ['Flower bell dress', '花苞裙'],
  outerwear_sketch: ['Sketching vest', '多袋画画马甲'],
  outerwear_route: ['Raglan track jacket', '插肩运动衣'],
  dress_button_a: ['Button dress', '大扣 A 字裙'],
  outerwear_kite: ['Kite coat', '风筝斜摆风衣'],
  dress_picnic_check: ['Picnic dress', '方领野餐裙'],
  // 5.1 连衣裙 13
  dress_galaxy_ball: ['Galaxy ball gown', '星河舞会裙'],
  dress_rainbow_ribbons: ['Rainbow ribbon dress', '彩虹丝带裙'],
  dress_petal_sprite: ['Petal sprite dress', '花瓣精灵裙'],
  dress_bow_gala: ['Bow gala dress', '大蝴蝶结礼裙'],
  dress_denim_heart: ['Denim heart pinafore', '爱心牛仔背带裙'],
  dress_strawberry_ruffles: ['Strawberry ruffle dress', '草莓荷叶边裙'],
  dress_crystal_snow: ['Crystal snow gown', '水晶冰雪裙'],
  dress_lace_tea: ['Lace tea dress', '蕾丝茶会裙'],
  dress_cloud_tulle: ['Cloud tulle dress', '云朵薄纱裙'],
  dress_sailor_bow: ['Sailor bow dress', '水手蝴蝶结裙'],
  dress_sunflower_twirl: ['Sunflower twirl dress', '向日葵旋转裙'],
  dress_puff_ribbon: ['Puff sleeve dress', '缎带泡泡袖裙'],
  dress_midnight_comet: ['Comet evening gown', '彗星晚礼裙'],
  // 5.1 半身裙 3
  bottom_academy_pleats: ['Pleated school skirt', '学院百褶裙'],
  bottom_plaid_kilt: ['Plaid skirt', '彩格短裙'],
  bottom_tennis_pleats: ['Tennis skirt', '网球运动裙'],
  // 5.2 短袖衬衫 12
  top_plain_star: ['Star T-shirt', '星星短袖'],
  top_rainbow_stripe: ['Rainbow T-shirt', '彩虹条纹短袖'],
  top_dino_print: ['Dinosaur T-shirt', '恐龙短袖'],
  top_rocket_print: ['Rocket T-shirt', '火箭短袖'],
  top_bear_pocket: ['Bear pocket tee', '小熊口袋短袖'],
  top_sailor_tee: ['Sailor shirt', '海军短袖'],
  top_polo: ['Polo shirt', '翻领Polo'],
  top_check_shirt: ['Checked shirt', '格子衬衫'],
  top_bow_blouse: ['Bow blouse', '蝴蝶结衬衣'],
  top_denim_shirt: ['Denim shirt', '牛仔衬衫'],
  top_flower_tee: ['Flower T-shirt', '花朵短袖'],
  top_raglan: ['Raglan shirt', '拼色插肩袖'],
  // 5.3 卫衣 / 毛衣 8
  top_hoodie_star: ['Star hoodie', '星星连帽卫衣'],
  top_hoodie_dino: ['Dinosaur hoodie', '恐龙卫衣'],
  top_hoodie_rainbow: ['Rainbow hoodie', '彩虹卫衣'],
  top_sweatshirt_cloud: ['Cloud sweatshirt', '云朵圆领卫衣'],
  top_sweater_cable: ['Cable sweater', '麻花毛衣'],
  top_sweater_argyle: ['Argyle sweater', '菱格毛衣'],
  top_sweater_turtle: ['Turtleneck', '高领毛衣'],
  top_sweater_heart: ['Heart sweater', '爱心毛衣'],
  // 5.4 外套 8
  outerwear_varsity: ['Varsity jacket', '棒球外套'],
  outerwear_denim: ['Denim jacket', '牛仔夹克'],
  outerwear_windbreaker: ['Windbreaker', '防风外套'],
  outerwear_raincoat: ['Raincoat', '雨衣'],
  outerwear_cardigan: ['Cardigan', '针织开衫'],
  outerwear_puffer: ['Puffer jacket', '羽绒外套'],
  outerwear_trench: ['Trench coat', '风衣'],
  outerwear_cape_star: ['Star cape', '星星斗篷'],
  // 5.5 短裤 8
  bottom_denim_shorts: ['Fitted denim shorts', '紧身牛仔短裤'],
  bottom_cargo_shorts: ['Fitted cargo shorts', '紧身工装短裤'],
  bottom_sport_shorts: ['Fitted sports shorts', '紧身运动短裤'],
  bottom_chino_shorts: ['Fitted chino shorts', '紧身休闲短裤'],
  bottom_plaid_shorts: ['Fitted plaid shorts', '紧身格纹短裤'],
  bottom_sailor_shorts: ['Fitted sailor shorts', '紧身水手短裤'],
  bottom_bubble_shorts: ['Fitted bubble shorts', '紧身泡泡短裤'],
  bottom_patch_shorts: ['Fitted patchwork shorts', '紧身拼布短裤'],
  bottom_relaxed_denim_shorts: ['Relaxed denim shorts', '宽松牛仔短裤'],
  bottom_relaxed_cargo_shorts: ['Relaxed cargo shorts', '宽松工装短裤'],
  bottom_bermuda_straight: ['Straight Bermuda shorts', '直筒4分裤'],
  bottom_bermuda_cuff: ['Cuffed Bermuda shorts', '卷边4分裤'],
  // 5.6 长裤 8
  bottom_jeans_straight: ['Fitted straight jeans', '紧身直筒牛仔长裤'],
  bottom_jeans_cuffed: ['Fitted cuffed jeans', '紧身卷边牛仔长裤'],
  bottom_joggers: ['Fitted joggers', '紧身束脚运动长裤'],
  bottom_cargo_pants: ['Fitted cargo pants', '紧身工装长裤'],
  bottom_chinos: ['Fitted chinos', '紧身休闲长裤'],
  bottom_wide_leg: ['Fitted flared pants', '紧身微喇长裤'],
  bottom_leggings_star: ['Fitted star leggings', '紧身星星打底长裤'],
  bottom_check_pants: ['Fitted checked trousers', '紧身格纹长裤'],
  bottom_relaxed_chinos: ['Relaxed chinos', '宽松休闲长裤'],
  bottom_relaxed_cargo_pants: ['Relaxed cargo pants', '宽松工装长裤'],
  bottom_straight_cargo: ['Straight cargo trousers', '直筒工装裤'],
  bottom_straight_plaid: ['Straight plaid trousers', '直筒格纹裤'],
  // 5.7 背带裤 4
  dress_overalls_denim: ['Denim overalls', '牛仔长背带裤'],
  dress_overalls_short: ['Short overalls', '短背带裤'],
  dress_overalls_garden: ['Garden overalls', '园艺背带裤'],
  dress_overalls_train: ['Train overalls', '小火车背带裤'],
  // 5.8 睡衣及特色套装 8
  dress_pajama_moon: ['Moon pajamas', '月亮睡衣'],
  dress_pajama_bunny: ['Bunny pajamas', '兔兔睡衣'],
  dress_pajama_cloud: ['Cloud pajamas', '云朵睡衣'],
  dress_dino_onesie: ['Dinosaur onesie', '恐龙连体服'],
  dress_astronaut: ['Astronaut suit', '小宇航员服'],
  dress_explorer: ['Explorer outfit', '探险家套装'],
  dress_chef_play: ['Little chef outfit', '小厨师套装'],
  dress_swim_star: ['Star swim outfit', '星星泳装'],
  // 5.9 运动套装 6
  dress_basketball_set: ['Basketball kit', '篮球套装'],
  dress_football_set: ['Football kit', '足球套装'],
  dress_running_set: ['Running kit', '跑步套装'],
  dress_tennis_set: ['Tennis kit', '网球套装'],
  dress_track_set: ['Tracksuit', '田径套装'],
  dress_dance_set: ['Dance outfit', '舞蹈套装'],
  // 5.10 鞋 14
  shoes_high_canvas: ['High-top canvas shoes', '高帮帆布鞋'],
  shoes_high_basket: ['Basketball shoes', '高帮篮球鞋'],
  shoes_high_star: ['Star high-tops', '星星高帮鞋'],
  shoes_low_runner: ['Running shoes', '跑步鞋'],
  shoes_low_skate: ['Skate shoes', '滑板鞋'],
  shoes_low_velcro: ['Velcro shoes', '魔术贴鞋'],
  shoes_mary_jane: ['Mary Janes', '玛丽珍鞋'],
  shoes_bow_flat: ['Bow flats', '蝴蝶结平底鞋'],
  shoes_sparkle_flat: ['Sparkle flats', '闪光公主鞋'],
  shoes_ankle_boot: ['Ankle boots', '短靴'],
  shoes_rainbow_boot: ['Rainbow boots', '彩虹雨靴'],
  shoes_sport_sandal: ['Sports sandals', '运动凉鞋'],
  shoes_bear_slipper: ['Bear slippers', '小熊拖鞋'],
  shoes_bunny_slipper: ['Bunny slippers', '兔兔拖鞋'],
  // 5.11 袜 6
  socks_invisible: ['No-show socks', '船袜'],
  socks_ankle_confetti: ['Confetti ankle socks', '彩点低筒袜'],
  socks_crew_stripes: ['Striped crew socks', '条纹中筒袜'],
  socks_knee_ribbon: ['Ribbon knee socks', '缎带高筒袜'],
  socks_over_knee_star: ['Over-the-knee socks', '星星过膝袜'],
  socks_tights_cloud: ['Cloud tights', '云朵连裤袜'],
};

/** 给一条款式补上英文名和中文名；款式表里新增了设计却忘了写名字时在这里直接报错 */
const named = <T extends { readonly geometryId: string }>(design: T): T & { readonly en: string; readonly zh: string } => {
  const name = NAMES[design.geometryId];
  if (!name) throw new Error(`Plan 55 design ${design.geometryId} has no English / Chinese name`);
  return { ...design, en: name[0], zh: name[1] };
};

const D = (input: DesignInput): GarmentDesignEntry => {
  const sleeve = input.sleeve ?? BASE.sleeve;
  const hidesInnerSleeves = input.slot === 'outerwear' && sleeve !== 'none';
  return named({ ...BASE, ...input, sleeve, hidesInnerSleeves, sleeveLength: SLEEVE_LENGTH_OF[sleeve] } as GarmentDesignEntry);
};

const top = (geometryId: string, input: Partial<DesignInput>): GarmentDesignEntry =>
  D({ geometryId, slot: 'top', garmentKind: 'top', ...input });
const outer = (geometryId: string, input: Partial<DesignInput>): GarmentDesignEntry =>
  D({ geometryId, slot: 'outerwear', garmentKind: 'outerwear', sleeve: 'outer', ...input });
const bottom = (geometryId: string, input: Partial<DesignInput>): GarmentDesignEntry =>
  D({ geometryId, slot: 'bottom', garmentKind: 'bottom', ...input });
const dress = (geometryId: string, input: Partial<DesignInput>): GarmentDesignEntry =>
  D({ geometryId, slot: 'dress', garmentKind: 'dress', skirt: 'none', skirtLen: 'mini', ...input });

/** 5.1 连衣裙 13（半身裙 3 见 SKIRT 下装组） */
const DRESS_DESIGNS: readonly GarmentDesignEntry[] = [
  dress('dress_galaxy_ball', { family: 'dress', sleeve: 'puff', skirt: 'ball', skirtLen: 'long', pattern: 'gradient', extras: ['constellation'], outfitTags: ['princess', 'party'] }),
  dress('dress_rainbow_ribbons', { family: 'dress', sleeve: 'cap', skirt: 'tier', skirtLen: 'knee', extras: ['waist_ribbon'], outfitTags: ['rainbow', 'party'] }),
  dress('dress_petal_sprite', { family: 'dress', sleeve: 'petal', skirt: 'petal', skirtLen: 'knee', extras: ['flower_belt'], outfitTags: ['party', 'everyday'] }),
  dress('dress_bow_gala', { family: 'dress', sleeve: 'puff_long', skirt: 'pouf', skirtLen: 'long', extras: ['waist_bow_back'], outfitTags: ['princess', 'party'] }),
  dress('dress_denim_heart', { family: 'dress', sleeve: 'short', sleeveColor: 'accent', skirt: 'pinafore', skirtLen: 'knee', pattern: 'denim', extras: ['straps', 'heart_pocket'], outfitTags: ['everyday', 'street'] }),
  dress('dress_strawberry_ruffles', { family: 'dress', sleeve: 'short', skirt: 'ruffle', skirtLen: 'knee', print: 'strawberry', outfitTags: ['party', 'everyday'] }),
  dress('dress_crystal_snow', { family: 'dress', sleeve: 'puff_long', skirt: 'tulle', skirtLen: 'long', pattern: 'snowflake', extras: ['lace'], outfitTags: ['princess', 'party'] }),
  dress('dress_lace_tea', { family: 'dress', sleeve: 'puff', neck: 'square', skirt: 'pouf', skirtLen: 'mini', extras: ['lace'], outfitTags: ['party', 'everyday'] }),
  dress('dress_cloud_tulle', { family: 'dress', sleeve: 'short', skirt: 'tulle', skirtLen: 'knee', print: 'cloud', extras: ['lace'], outfitTags: ['everyday', 'rainbow'] }),
  dress('dress_sailor_bow', { family: 'dress', sleeve: 'short_cuffed', neck: 'sailor', skirt: 'a', extras: ['sash', 'bow_side'], outfitTags: ['school', 'everyday'] }),
  dress('dress_sunflower_twirl', { family: 'dress', sleeve: 'cap', skirt: 'circle', skirtLen: 'knee', extras: ['sunflower_belt'], outfitTags: ['everyday', 'party'] }),
  dress('dress_puff_ribbon', { family: 'dress', sleeve: 'puff', neck: 'round', skirt: 'a', hem: 'band', extras: ['ribbon'], outfitTags: ['party', 'everyday'] }),
  dress('dress_midnight_comet', { family: 'dress', sleeve: 'puff_long', skirt: 'train', skirtLen: 'floor', pattern: 'gradient', extras: ['star_trail'], outfitTags: ['princess', 'party'] }),
];

/** 5.1 半身裙 3（bottom 槽） */
const SKIRT_DESIGNS: readonly GarmentDesignEntry[] = [
  bottom('bottom_academy_pleats', { family: 'skirt', legs: 'skirt', skirt: 'pleat', skirtLen: 'knee', hem: 'band', outfitTags: ['school'] }),
  bottom('bottom_plaid_kilt', { family: 'skirt', legs: 'skirt', skirt: 'kilt', skirtLen: 'mini', pattern: 'check', extras: ['kilt_pin'], outfitTags: ['school'] }),
  bottom('bottom_tennis_pleats', { family: 'skirt', legs: 'skirt', skirt: 'pleat', skirtLen: 'mini', extras: ['sport_lines'], outfitTags: ['sport'] }),
];

/** 5.2 上衣 12 */
const TOP_DESIGNS: readonly GarmentDesignEntry[] = [
  top('top_plain_star', { family: 'tee', print: 'star', outfitTags: ['everyday', 'sport'] }),
  top('top_rainbow_stripe', { family: 'tee', pattern: 'stripes', outfitTags: ['rainbow', 'everyday'] }),
  top('top_dino_print', { family: 'tee', neck: 'crew', print: 'dino', outfitTags: ['everyday'] }),
  top('top_rocket_print', { family: 'tee', sleeve: 'short_cuffed', print: 'rocket', outfitTags: ['everyday'] }),
  top('top_bear_pocket', { family: 'tee', pocket: 'bear', outfitTags: ['everyday'] }),
  top('top_sailor_tee', { family: 'tee', neck: 'sailor', sleeve: 'short_cuffed', outfitTags: ['school', 'everyday'] }),
  top('top_polo', { family: 'shirt', neck: 'polo', closure: 'buttons2', sleeve: 'short_cuffed', outfitTags: ['school', 'sport'] }),
  top('top_check_shirt', { family: 'shirt', neck: 'collar', closure: 'buttons', pattern: 'check', pocket: 'chest', sleeve: 'long_cuffed', outfitTags: ['school', 'everyday'] }),
  top('top_bow_blouse', { family: 'blouse', neck: 'bow', sleeve: 'puff', hem: 'peplum', outfitTags: ['party', 'school'] }),
  top('top_denim_shirt', { family: 'shirt', neck: 'collar', closure: 'buttons', pocket: 'double_flap', pattern: 'denim', sleeve: 'long_cuffed', outfitTags: ['street', 'everyday'] }),
  top('top_flower_tee', { family: 'tee', neck: 'scallop', print: 'flower', outfitTags: ['everyday'] }),
  top('top_raglan', { family: 'tee', sleeve: 'raglan_short', sleeveColor: 'accent', pattern: 'yoke', outfitTags: ['sport', 'everyday'] }),
];

/** 5.3 卫衣 / 毛衣 8 */
const SWEATER_DESIGNS: readonly GarmentDesignEntry[] = [
  top('top_hoodie_star', { family: 'hoodie', sleeve: 'long_ribbed', neck: 'hood', pocket: 'kangaroo', print: 'star', hem: 'ribbed', hemY: 288, outfitTags: ['street', 'sport'] }),
  top('top_hoodie_dino', { family: 'hoodie', sleeve: 'long_ribbed', neck: 'hood', pocket: 'kangaroo', print: 'dino', hem: 'ribbed', hemY: 288, extras: ['spikes'], outfitTags: ['street', 'everyday'] }),
  top('top_hoodie_rainbow', { family: 'hoodie', sleeve: 'long_ribbed', neck: 'hood', pocket: 'kangaroo', pattern: 'stripes', sleeveColor: 'accent', hem: 'ribbed', hemY: 288, outfitTags: ['rainbow', 'street'] }),
  top('top_sweatshirt_cloud', { family: 'hoodie', sleeve: 'raglan_long', neck: 'crew', print: 'cloud', hem: 'ribbed', hemY: 288, outfitTags: ['everyday', 'sport'] }),
  top('top_sweater_cable', { family: 'sweater', sleeve: 'long_ribbed', neck: 'crew', pattern: 'cable', hem: 'ribbed', hemY: 288, outfitTags: ['everyday', 'school'] }),
  top('top_sweater_argyle', { family: 'sweater', sleeve: 'long_ribbed', neck: 'v', pattern: 'argyle', hem: 'ribbed', hemY: 288, outfitTags: ['school'] }),
  top('top_sweater_turtle', { family: 'sweater', sleeve: 'long_ribbed', neck: 'turtle', pattern: 'rib', hem: 'ribbed', hemY: 288, outfitTags: ['everyday', 'rainy'] }),
  top('top_sweater_heart', { family: 'sweater', sleeve: 'long', neck: 'crew', pattern: 'hearts', hem: 'ribbed', hemY: 288, outfitTags: ['everyday', 'party'] }),
];

/** 5.4 外套 8 */
const OUTERWEAR_DESIGNS: readonly GarmentDesignEntry[] = [
  outer('outerwear_varsity', { family: 'jacket', sleeve: 'outer_ribbed', neck: 'rib_collar', closure: 'snap', hem: 'ribbed', sleeveColor: 'accent', extras: ['chest_badge'], outfitTags: ['street', 'sport'] }),
  outer('outerwear_denim', { family: 'jacket', sleeve: 'outer_cuffed', neck: 'collar', closure: 'buttons', pocket: 'double_flap', pattern: 'denim', hem: 'band', outfitTags: ['street', 'everyday'] }),
  outer('outerwear_windbreaker', { family: 'jacket', sleeve: 'outer', neck: 'stand', closure: 'zip', pattern: 'colorblock', hem: 'band', outfitTags: ['sport', 'rainy'] }),
  outer('outerwear_raincoat', { family: 'coat', sleeve: 'outer', neck: 'hood', closure: 'snap', hem: 'piping', hemY: 300, extras: ['raindrops'], outfitTags: ['rainy'] }),
  outer('outerwear_cardigan', { family: 'jacket', sleeve: 'outer_ribbed', neck: 'v', closure: 'open_buttons', pocket: 'double_flap', hem: 'ribbed', outfitTags: ['school', 'everyday'] }),
  outer('outerwear_puffer', { family: 'coat', sleeve: 'outer_puff', neck: 'stand', closure: 'zip', pattern: 'quilt', hem: 'band', hemY: 310, outfitTags: ['rainy', 'everyday'] }),
  outer('outerwear_trench', { family: 'coat', sleeve: 'outer_cuffed', neck: 'lapel', closure: 'double_breasted', hemY: 308, extras: ['belt'], outfitTags: ['rainy', 'street'] }),
  outer('outerwear_cape_star', { family: 'cape', sleeve: 'none', neck: 'clasp', hemY: 304, extras: [], pattern: 'none', outfitTags: ['party', 'princess'] }),
];

/** 短裤（55 号八款与宽松外穿款） */
const SHORTS_DESIGNS: readonly GarmentDesignEntry[] = [
  bottom('bottom_denim_shorts', { family: 'shorts', legs: 'shorts', legPattern: 'denim', fit: 'cuffed', length: 'mid', hip: 'five_pocket', outfitTags: ['street', 'everyday'] }),
  bottom('bottom_cargo_shorts', { family: 'shorts', legs: 'shorts', legPattern: 'cargo', length: 'long', outfitTags: ['explorer', 'everyday'] }),
  bottom('bottom_sport_shorts', { family: 'shorts', legs: 'shorts', legPattern: 'stripe', length: 'short', outfitTags: ['sport'] }),
  bottom('bottom_chino_shorts', { family: 'shorts', legs: 'shorts', legPattern: 'crease', length: 'long', hip: 'slant', outfitTags: ['everyday', 'school'] }),
  bottom('bottom_plaid_shorts', { family: 'shorts', legs: 'shorts', fit: 'wide', legPattern: 'check', length: 'mid', outfitTags: ['school'] }),
  bottom('bottom_sailor_shorts', { family: 'shorts', legs: 'long_shorts', fit: 'wide', length: 'long', hip: 'tab', outfitTags: ['school', 'everyday'] }),
  bottom('bottom_bubble_shorts', { family: 'shorts', legs: 'shorts', fit: 'bubble', length: 'short', outfitTags: ['everyday'] }),
  bottom('bottom_patch_shorts', { family: 'shorts', legs: 'shorts', legPattern: 'patch', length: 'mid', outfitTags: ['street', 'rainbow'] }),
  bottom('bottom_relaxed_denim_shorts', { family: 'shorts', legs: 'shorts', legPattern: 'denim', fit: 'relaxed', length: 'long', hip: 'five_pocket', outfitTags: ['street', 'everyday'] }),
  bottom('bottom_relaxed_cargo_shorts', { family: 'shorts', legs: 'long_shorts', legPattern: 'cargo', fit: 'relaxed', length: 'long', hip: 'patch', outfitTags: ['explorer', 'everyday'] }),
  bottom('bottom_bermuda_straight', { family: 'shorts', legs: 'long_shorts', legPattern: 'crease', fit: 'straight', hip: 'slant', outfitTags: ['everyday', 'school'] }),
  bottom('bottom_bermuda_cuff', { family: 'shorts', legs: 'long_shorts', fit: 'cuffed', hip: 'tab', outfitTags: ['street', 'everyday'] }),
];

/** 长裤（55 号八款与宽松外穿款） */
const PANTS_DESIGNS: readonly GarmentDesignEntry[] = [
  bottom('bottom_jeans_straight', { family: 'pants', legs: 'pants', legPattern: 'denim', hip: 'five_pocket', outfitTags: ['street', 'everyday'] }),
  bottom('bottom_jeans_cuffed', { family: 'pants', legs: 'pants', legPattern: 'denim', fit: 'cuffed', hip: 'patch', outfitTags: ['street', 'everyday'] }),
  bottom('bottom_joggers', { family: 'pants', legs: 'pants', fit: 'jogger', hip: 'drawstring', outfitTags: ['sport'] }),
  bottom('bottom_cargo_pants', { family: 'pants', legs: 'pants', fit: 'wide', legPattern: 'cargo', hip: 'patch', outfitTags: ['explorer', 'street'] }),
  bottom('bottom_chinos', { family: 'pants', legs: 'pants', legPattern: 'crease', hip: 'slant', outfitTags: ['school', 'everyday'] }),
  bottom('bottom_wide_leg', { family: 'pants', legs: 'pants', fit: 'wide', tuckInBoot: false, outfitTags: ['street', 'party'] }),
  bottom('bottom_leggings_star', { family: 'pants', legs: 'pants', fit: 'slim', legPattern: 'star', hip: 'none', outfitTags: ['sport', 'party'] }),
  bottom('bottom_check_pants', { family: 'pants', legs: 'pants', fit: 'slim', legPattern: 'check', outfitTags: ['school'] }),
  bottom('bottom_relaxed_chinos', { family: 'pants', legs: 'pants', fit: 'relaxed', legPattern: 'crease', hip: 'slant', tuckInBoot: false, outfitTags: ['school', 'everyday'] }),
  bottom('bottom_relaxed_cargo_pants', { family: 'pants', legs: 'pants', fit: 'relaxed', legPattern: 'cargo', hip: 'drawstring', tuckInBoot: false, outfitTags: ['explorer', 'street'] }),
  bottom('bottom_straight_cargo', { family: 'pants', legs: 'pants', legPattern: 'cargo', fit: 'straight', hip: 'tab', outfitTags: ['street', 'explorer'] }),
  bottom('bottom_straight_plaid', { family: 'pants', legs: 'pants', legPattern: 'check', fit: 'straight', hip: 'patch', outfitTags: ['school', 'everyday'] }),
];

/** 5.7 背带裤 4（dress 槽，自带内搭） */
const OVERALLS_DESIGNS: readonly GarmentDesignEntry[] = [
  dress('dress_overalls_denim', { family: 'overalls', garmentKind: 'overalls', sleeve: 'short', sleeveColor: 'accent', legs: 'pants', legPattern: 'denim', extras: ['straps'], outfitTags: ['street', 'everyday'] }),
  dress('dress_overalls_short', { family: 'overalls', garmentKind: 'overalls', sleeve: 'short', sleeveColor: 'accent', legs: 'shorts', extras: ['straps'], outfitTags: ['everyday', 'explorer'] }),
  dress('dress_overalls_garden', { family: 'overalls', garmentKind: 'overalls', sleeve: 'short', sleeveColor: 'accent', legs: 'pants', legPattern: 'cargo', extras: ['straps', 'flower_badge'], outfitTags: ['explorer'] }),
  dress('dress_overalls_train', { family: 'overalls', garmentKind: 'overalls', sleeve: 'short', sleeveColor: 'accent', legs: 'pants', pattern: 'stripes', extras: ['straps', 'train_badge'], outfitTags: ['everyday'] }),
];

/** 5.8 睡衣及特色套装 8（dress 槽） */
const ONEPIECE_DESIGNS: readonly GarmentDesignEntry[] = [
  dress('dress_pajama_moon', { family: 'pajamas', garmentKind: 'onepiece', sleeve: 'long_cuffed', neck: 'collar', print: 'moon', legs: 'pants', outfitTags: ['pajama'] }),
  dress('dress_pajama_bunny', { family: 'pajamas', garmentKind: 'onepiece', sleeve: 'short', neck: 'bunny_hood', legs: 'shorts', outfitTags: ['pajama'] }),
  dress('dress_pajama_cloud', { family: 'pajamas', garmentKind: 'onepiece', sleeve: 'long_cuffed', neck: 'collar', print: 'cloud', legs: 'shorts', outfitTags: ['pajama'] }),
  dress('dress_dino_onesie', { family: 'onesie', garmentKind: 'onepiece', sleeve: 'long', neck: 'dino_hood', legs: 'pants', extras: ['tail', 'spikes'], outfitTags: ['pajama'] }),
  dress('dress_astronaut', { family: 'astronaut', garmentKind: 'onepiece', sleeve: 'long', neck: 'stand', legs: 'pants', extras: ['chest_badge', 'joint_rings', 'belt'], outfitTags: ['explorer', 'party'] }),
  dress('dress_explorer', { family: 'explorer', garmentKind: 'onepiece', sleeve: 'short', sleeveColor: 'accent', neck: 'collar', pattern: 'vest', pocket: 'vest', legs: 'shorts', extras: ['belt'], outfitTags: ['explorer'] }),
  dress('dress_chef_play', { family: 'chef', garmentKind: 'onepiece', sleeve: 'long_cuffed', neck: 'collar', pattern: 'apron', legs: 'pants', outfitTags: ['everyday'] }),
  dress('dress_swim_star', { family: 'swim', garmentKind: 'onepiece', sleeve: 'short', print: 'star', legs: 'briefs', outfitTags: ['sport'] }),
];

/** 5.9 运动套装 6（dress 槽） */
const SPORT_SET_DESIGNS: readonly GarmentDesignEntry[] = [
  dress('dress_basketball_set', { family: 'sport', garmentKind: 'sport_set', sleeve: 'none', pattern: 'jersey', extras: ['number23'], legs: 'long_shorts', legPattern: 'stripe', outfitTags: ['sport'] }),
  dress('dress_football_set', { family: 'sport', garmentKind: 'sport_set', sleeve: 'short', extras: ['number10'], legs: 'long_shorts', outfitTags: ['sport'] }),
  dress('dress_running_set', { family: 'sport', garmentKind: 'sport_set', sleeve: 'raglan_short', sleeveColor: 'accent', pattern: 'yoke', legs: 'shorts', legPattern: 'stripe', outfitTags: ['sport'] }),
  dress('dress_tennis_set', { family: 'sport', garmentKind: 'sport_set', neck: 'polo', closure: 'buttons2', sleeve: 'short_cuffed', legs: 'long_shorts', legPattern: 'crease', outfitTags: ['sport', 'school'] }),
  dress('dress_track_set', { family: 'sport', garmentKind: 'sport_set', sleeve: 'outer', neck: 'stand', closure: 'zip', legs: 'pants', legPattern: 'stripe', outfitTags: ['sport'] }),
  dress('dress_dance_set', { family: 'sport', garmentKind: 'sport_set', sleeve: 'short', legs: 'pants', fit: 'slim', outfitTags: ['sport', 'party'] }),
];

/** 与原款共用裁片、衣袖与裤管骨骼；版型特征同时用于上身和缩略图。 */
const NEIGHBORHOOD_DESIGNS: readonly GarmentDesignEntry[] = [
  top('top_petal_collar', { neighborhoodStarter:'P19', family:'blouse', neck:'petal_collar', sleeve:'petal', closure:'buttons', hem:'piping' }),
  top('top_baker_double', { neighborhoodStarter:'P01', family:'shirt', neck:'stand', sleeve:'short_cuffed', closure:'double_breasted', sleeveColor:'accent', hemY:288 }),
  top('top_box_polo', { neighborhoodStarter:'P14', family:'shirt', neck:'polo', sleeve:'raglan_short', pattern:'yoke', pocket:'chest', hem:'band', hemY:285, outfitTags:['school','street'] }),
  top('top_bow_shirt', { neighborhoodStarter:'P15', family:'shirt', neck:'bow', sleeve:'long_cuffed', closure:'buttons', pocket:'chest', hemY:278, outfitTags:['school','party'] }),
  top('top_picnic', { neighborhoodStarter:'P16', family:'blouse', neck:'square', sleeve:'puff', pattern:'check', hem:'band', hemY:276 }),
  top('top_smock', { neighborhoodStarter:'P15', family:'blouse', neck:'scallop', sleeve:'puff_long', hem:'peplum', hemY:270, pattern:'rib', extras:['flower_badge'] }),
  bottom('bottom_cargo', { neighborhoodStarter:'P20', family:'pants', legs:'pants', legPattern:'cargo', fit:'jogger', hip:'slant', outfitTags:['street','explorer'] }),
  bottom('bottom_turnup', { neighborhoodStarter:'P17', family:'pants', legs:'pants', legPattern:'crease', fit:'cuffed', hip:'tab', outfitTags:['everyday','school'] }),
  dress('dress_leaf_wrap', { neighborhoodStarter:'P17', family:'dress', neck:'v', sleeve:'petal', skirt:'petal', skirtLen:'long', extras:['wrap_panel','flower_belt'] }),
  dress('dress_moon_tier', { neighborhoodStarter:'P01', family:'dress', neck:'scallop', sleeve:'puff_long', skirt:'tier', skirtLen:'long', print:'moon', extras:['lace'], outfitTags:['party','princess'] }),
  dress('dress_split_bow', { neighborhoodStarter:'P19', family:'dress', neck:'bow', sleeve:'cap', sleeveColor:'accent', skirt:'circle', skirtLen:'knee', extras:['wrap_panel','bow_side','sash'], outfitTags:['party','everyday'] }),
  outer('outerwear_pond', { neighborhoodStarter:'P19', family:'coat', neck:'hood', sleeve:'outer_cuffed', closure:'zip', pocket:'kangaroo', hem:'band', hemY:302, extras:['raindrops'], outfitTags:['rainy','explorer'] }),
  outer('outerwear_star_lapel', { neighborhoodStarter:'P13', family:'jacket', neck:'lapel', sleeve:'outer_cuffed', closure:'buttons2', pocket:'hip', extras:['chest_badge'], hemY:290, outfitTags:['school','party'] }),
  outer('outerwear_mint_crop', { neighborhoodStarter:'P13', family:'jacket', neck:'collar', sleeve:'outer_puff', closure:'snap', hem:'band', hemY:260, pattern:'yoke', outfitTags:['street','everyday'] }),
  outer('outerwear_ribbon', { neighborhoodStarter:'P18', family:'jacket', neck:'bow', sleeve:'outer_cuffed', closure:'open_buttons', hem:'piping', hemY:284, pattern:'cable' }),
  outer('outerwear_stand', { neighborhoodStarter:'P14', family:'jacket', neck:'stand', sleeve:'outer_ribbed', closure:'zip', hem:'ribbed', pocket:'double_flap', hemY:286, outfitTags:['street','everyday'] }),
  outer('outerwear_shawl', { neighborhoodStarter:'P20', family:'coat', neck:'shawl', sleeve:'outer', closure:'buttons', hemY:308, pocket:'hip', hem:'piping' }),
  outer('outerwear_orchard', { neighborhoodStarter:'P17', family:'coat', neck:'v', sleeve:'outer_ribbed', closure:'open_buttons', hemY:312, pocket:'hip', hem:'ribbed' }),
  dress('dress_bloom_bell', { neighborhoodStarter:'P15', family:'dress', neck:'petal_collar', sleeve:'puff', skirt:'pouf', skirtLen:'knee', extras:['flower_belt','lace'], outfitTags:['party','everyday'] }),
  outer('outerwear_sketch', { neighborhoodStarter:'P16', family:'jacket', neck:'v', sleeve:'none', pocket:'double_flap', pattern:'vest', hemY:288, outfitTags:['explorer','everyday'] }),
  outer('outerwear_route', { neighborhoodStarter:'P13', family:'jacket', neck:'rib_collar', sleeve:'raglan_long', sleeveColor:'accent', closure:'zip', hem:'band', pattern:'yoke', extras:['wheel_badge'], outfitTags:['sport','street'] }),
  dress('dress_button_a', { neighborhoodStarter:'P18', family:'dress', neck:'collar', sleeve:'short_cuffed', skirt:'a', skirtLen:'knee', extras:['large_buttons','waist_bow_back'] }),
  outer('outerwear_kite', { neighborhoodStarter:'P19', family:'coat', neck:'stand', sleeve:'outer_cuffed', sleeveColor:'accent', closure:'snap', hem:'asymmetric', hemY:292, pattern:'colorblock', outfitTags:['rainy','street'] }),
  dress('dress_picnic_check', { neighborhoodStarter:'P15', family:'dress', neck:'square', sleeve:'petal', skirt:'kilt', skirtLen:'knee', pattern:'check', extras:['sash','bow_side'], outfitTags:['everyday','party'] }),
];

export const GARMENT_DESIGNS: readonly GarmentDesignEntry[] = [
  ...DRESS_DESIGNS,
  ...SKIRT_DESIGNS,
  ...TOP_DESIGNS,
  ...SWEATER_DESIGNS,
  ...OUTERWEAR_DESIGNS,
  ...SHORTS_DESIGNS,
  ...PANTS_DESIGNS,
  ...OVERALLS_DESIGNS,
  ...ONEPIECE_DESIGNS,
  ...SPORT_SET_DESIGNS,
  ...NEIGHBORHOOD_DESIGNS,
];

const DESIGN_BY_ID: ReadonlyMap<string, GarmentDesignEntry> = new Map(GARMENT_DESIGNS.map((d) => [d.geometryId, d]));

/** Cut geometry is shared with the existing wardrobe rig. Only the selected parameters are materialized. */
export function cutGeometry(fashion: FashionDesign): GarmentDesignEntry {
  const cut = FASHION_CUTS[fashion.cutId];
  const original = DESIGN_BY_ID.get(cut.baseGeometryId)!;
  const sleeve = cut.slot==='outerwear' ? original.sleeve : cut.sleeve;
  return { ...original, fashion, geometryId:cut.geometryId, en:cut.en, zh:cut.zh, sleeve, sleeveLength:SLEEVE_LENGTH_OF[sleeve],
    skirt:cut.skirt ?? original.skirt, skirtLen:cut.skirtLength ?? original.skirtLen, neck:cut.neckline ?? original.neck,
    legs:cut.legCut ?? original.legs, fit:cut.fit ?? original.fit,
    closure:cut.closure==='open' ? 'open_buttons' : cut.closure ?? original.closure,
    pattern: 'none', print: 'none', extras: [], legPattern: 'none', sleeveColor: 'primary',
    hem: fashion.edge === 5 ? 'ribbed' : fashion.edge === 1 ? 'piping' : 'flat' };
}

export function garmentDesignOf(geometryId: string | null | undefined): GarmentDesignEntry | undefined {
  return geometryId ? DESIGN_BY_ID.get(geometryId) : undefined;
}

/** 一件衣服用到的颜色 */
export interface GarmentColors {
  readonly primary: string;
  readonly accent: string;
  readonly shade: string;
  /** 亮色点缀（滚边、纽扣旁的撞色），默认金黄 */
  readonly trim: string;
}

/** 两个 #RRGGBB 颜色按比例混合（纯函数；远侧裤腿阴影、柔和折边等同色系过渡共用） */
export function mixGarmentHex(a: string, b: string, t: number): string {
  const pa = /^#?([0-9a-f]{6})$/i.exec(a.trim());
  const pb = /^#?([0-9a-f]{6})$/i.exec(b.trim());
  if (!pa || !pb) return a;
  const na = parseInt(pa[1]!, 16);
  const nb = parseInt(pb[1]!, 16);
  const k = Math.max(0, Math.min(1, t));
  const ch = (shift: number): number => Math.round(((na >> shift) & 255) * (1 - k) + ((nb >> shift) & 255) * k);
  return `#${((1 << 24) | (ch(16) << 16) | (ch(8) << 8) | ch(0)).toString(16).slice(1)}`;
}

/** 保持面料本色，向温润的深棕收暗外轮廓；白线只用于内衬、蕾丝及反光。 */
export function garmentInk(c: Pick<GarmentColors, 'shade'>): string {
  return mixGarmentHex(c.shade, '#4A3142', 0.48);
}

/** 单条矢量投影，贴在上层衣片下方，不为角色创建滤镜。 */
function contactShadow(d: string, ink: string, dy = 3): string {
  return `<path d="${d}" transform="translate(0 ${dy})" fill="${ink}" opacity=".19"/>`;
}

const f1 = (v: number): string => (Math.round(v * 10) / 10).toString();
const at = (x: number, y: number, s: number, inner: string): string => `<g transform="translate(${f1(x)} ${f1(y)}) scale(${f1(s)})">${inner}</g>`;

// ───────────────────── 图案原语（以原点为中心） ─────────────────────

export function starPath(r: number): string {
  const s = r * 0.42;
  return `M0 ${f1(-r)}L${f1(s)} ${f1(-s)}L${f1(r)} 0L${f1(s)} ${f1(s)}L0 ${f1(r)}L${f1(-s)} ${f1(s)}L${f1(-r)} 0L${f1(-s)} ${f1(-s)}Z`;
}
export const starMark = (cx: number, cy: number, r: number, fill: string, stroke = 'none'): string =>
  `<path d="${starPath(r)}" transform="translate(${f1(cx)} ${f1(cy)})" fill="${fill}" stroke="${stroke}" stroke-width="${stroke === 'none' ? 0 : 1}" stroke-linejoin="round"/>`;

export function heartPath(r: number): string {
  const k = r / 10;
  return `M0 ${f1(9 * k)} C${f1(-15 * k)} ${f1(1 * k)}, ${f1(-12 * k)} ${f1(-10 * k)}, ${f1(-4.5 * k)} ${f1(-6 * k)} C${f1(-2 * k)} ${f1(-8.5 * k)}, 0 ${f1(-7 * k)}, 0 ${f1(-5 * k)} C0 ${f1(-7 * k)}, ${f1(2 * k)} ${f1(-8.5 * k)}, ${f1(4.5 * k)} ${f1(-6 * k)} C${f1(12 * k)} ${f1(-10 * k)}, ${f1(15 * k)} ${f1(1 * k)}, 0 ${f1(9 * k)} Z`;
}
export const heartMark = (cx: number, cy: number, r: number, fill: string, stroke = 'none'): string =>
  `<path d="${heartPath(r)}" transform="translate(${f1(cx)} ${f1(cy)})" fill="${fill}" stroke="${stroke}" stroke-width="${stroke === 'none' ? 0 : 1.2}" stroke-linejoin="round"/>`;

/** 五瓣花：petal 花瓣色、core 花心 */
export const flowerMark = (cx: number, cy: number, r: number, petal: string, core: string): string => {
  const pr = r * 0.52;
  const petals = [0, 1, 2, 3, 4].map((i) => {
    const a = (i * 72 - 90) * (Math.PI / 180);
    return `<circle cx="${f1(Math.cos(a) * r * 0.62)}" cy="${f1(Math.sin(a) * r * 0.62)}" r="${f1(pr)}" fill="${petal}"/>`;
  }).join('');
  return `<g transform="translate(${f1(cx)} ${f1(cy)})">${petals}<circle r="${f1(r * 0.34)}" fill="${core}"/></g>`;
};

/** 云朵：w 总宽 */
export function cloudPath(w: number): string {
  const h = w * 0.5;
  return `M${f1(-w * 0.42)} ${f1(h * 0.5)} C${f1(-w * 0.56)} ${f1(h * 0.5)}, ${f1(-w * 0.56)} ${f1(-h * 0.1)}, ${f1(-w * 0.3)} ${f1(-h * 0.05)} C${f1(-w * 0.24)} ${f1(-h * 0.75)}, ${f1(-w * 0.02)} ${f1(-h * 0.8)}, ${f1(w * 0.04)} ${f1(-h * 0.3)} C${f1(w * 0.28)} ${f1(-h * 0.5)}, ${f1(w * 0.5)} ${f1(h * 0.1)}, ${f1(w * 0.36)} ${f1(h * 0.5)} Z`;
}
export const cloudMark = (cx: number, cy: number, w: number, fill: string, stroke = 'none'): string =>
  `<path d="${cloudPath(w)}" transform="translate(${f1(cx)} ${f1(cy)})" fill="${fill}" stroke="${stroke}" stroke-width="${stroke === 'none' ? 0 : 1.3}" stroke-linejoin="round"/>`;

/** 月牙 */
export const moonMark = (cx: number, cy: number, r: number, fill: string): string =>
  `<path d="M0 ${f1(-r)} A${f1(r)} ${f1(r)} 0 1 0 0 ${f1(r)} A${f1(r * 0.74)} ${f1(r * 0.74)} 0 1 1 0 ${f1(-r)} Z" transform="translate(${f1(cx)} ${f1(cy)})" fill="${fill}"/>`;

/** 六角雪花 */
export function snowflakeMark(cx: number, cy: number, r: number, color: string, width = 1.6): string {
  const arms = [0, 60, 120].map((deg) => {
    const a = (deg * Math.PI) / 180;
    const x = f1(Math.cos(a) * r);
    const y = f1(Math.sin(a) * r);
    return `M${f1(-Math.cos(a) * r)} ${f1(-Math.sin(a) * r)}L${x} ${y}`;
  }).join('');
  return `<path d="${arms}" transform="translate(${f1(cx)} ${f1(cy)})" stroke="${color}" stroke-width="${width}" stroke-linecap="round" fill="none"/>`;
}

export function dinoPath(): string {
  return 'M-18 6 C-14 -8, 2 -10, 8 -2 C16 -8, 24 -4, 20 4 C26 6, 24 12, 18 12 L-10 12 C-16 12, -20 10, -18 6 Z';
}
export function rocketPath(): string {
  return 'M0 -18 C8 -10, 10 4, 6 14 L-6 14 C-10 4, -8 -10, 0 -18 Z';
}

/** 小熊头（耳朵 + 脸 + 口鼻） */
export const bearFace = (r: number, fill: string, stroke: string, nose: string): string =>
  `<circle cx="${f1(-r * 0.72)}" cy="${f1(-r * 0.72)}" r="${f1(r * 0.42)}" fill="${fill}" stroke="${stroke}" stroke-width="1.2"/><circle cx="${f1(r * 0.72)}" cy="${f1(-r * 0.72)}" r="${f1(r * 0.42)}" fill="${fill}" stroke="${stroke}" stroke-width="1.2"/><circle r="${f1(r)}" fill="${fill}" stroke="${stroke}" stroke-width="1.2"/><circle cx="${f1(-r * 0.36)}" cy="${f1(-r * 0.15)}" r="${f1(r * 0.12)}" fill="${nose}"/><circle cx="${f1(r * 0.36)}" cy="${f1(-r * 0.15)}" r="${f1(r * 0.12)}" fill="${nose}"/><ellipse cx="0" cy="${f1(r * 0.36)}" rx="${f1(r * 0.34)}" ry="${f1(r * 0.26)}" fill="${WHITE}"/><ellipse cx="0" cy="${f1(r * 0.26)}" rx="${f1(r * 0.14)}" ry="${f1(r * 0.1)}" fill="${nose}"/>`;

/** 蝴蝶结：w 整宽 */
export function bowMark(cx: number, cy: number, w: number, fill: string, stroke: string, knot: string): string {
  const k = w / 2;
  return `<g transform="translate(${f1(cx)} ${f1(cy)})"><path d="M0 0 C${f1(-k * 0.5)} ${f1(-k * 0.9)}, ${f1(-k * 1.2)} ${f1(-k * 0.7)}, ${f1(-k * 1.05)} ${f1(k * 0.05)} C${f1(-k)} ${f1(k * 0.7)}, ${f1(-k * 0.4)} ${f1(k * 0.7)}, 0 0 Z" fill="${fill}" stroke="${stroke}" stroke-width="1.4" stroke-linejoin="round"/><path d="M0 0 C${f1(k * 0.5)} ${f1(-k * 0.9)}, ${f1(k * 1.2)} ${f1(-k * 0.7)}, ${f1(k * 1.05)} ${f1(k * 0.05)} C${f1(k)} ${f1(k * 0.7)}, ${f1(k * 0.4)} ${f1(k * 0.7)}, 0 0 Z" fill="${fill}" stroke="${stroke}" stroke-width="1.4" stroke-linejoin="round"/><ellipse rx="${f1(k * 0.3)}" ry="${f1(k * 0.36)}" fill="${knot}" stroke="${stroke}" stroke-width="1.2"/></g>`;
}

/** 向日葵 */
export const sunflowerMark = (cx: number, cy: number, r: number): string => {
  const petals = Array.from({ length: 10 }, (_, i) => {
    const a = (i * 36) * (Math.PI / 180);
    return `<ellipse cx="${f1(Math.cos(a) * r * 0.68)}" cy="${f1(Math.sin(a) * r * 0.68)}" rx="${f1(r * 0.4)}" ry="${f1(r * 0.2)}" transform="rotate(${i * 36} ${f1(Math.cos(a) * r * 0.68)} ${f1(Math.sin(a) * r * 0.68)})" fill="${GOLD}"/>`;
  }).join('');
  return `<g transform="translate(${f1(cx)} ${f1(cy)})">${petals}<circle r="${f1(r * 0.42)}" fill="#92400E"/><circle r="${f1(r * 0.2)}" fill="#78350F"/></g>`;
};

/** 草莓（红果 + 籽 + 绿叶） */
export const strawberryMark = (cx: number, cy: number, r: number): string =>
  at(cx, cy, r / 10, `<path d="M-7 -3 C-8 -9, 8 -9, 7 -3 C8 3, 2 9, 0 10 C-2 9, -8 3, -7 -3 Z" fill="#EF4444"/><path d="M-5 -6 L0 -2 L5 -6 L3 -9 L0 -7 L-3 -9 Z" fill="#22C55E"/><circle cx="-3" cy="-1" r="0.8" fill="#FEF08A"/><circle cx="3" cy="-1" r="0.8" fill="#FEF08A"/><circle cx="0" cy="3" r="0.8" fill="#FEF08A"/><circle cx="-2.4" cy="5.4" r="0.7" fill="#FEF08A"/><circle cx="2.4" cy="5.4" r="0.7" fill="#FEF08A"/>`);

type Dressmaking = NonNullable<GarmentDesign['fashion']>;
const pawMark = () => '<path d="M-6 3Q-3-5 0-3Q3-5 6 3Q8 9 0 6Q-8 9-6 3" fill="#714559"/><g fill="#714559"><circle cx="-6" cy="-3" r="1.9"/><circle cx="-2" cy="-7" r="2.1"/><circle cx="2" cy="-7" r="2.1"/><circle cx="6" cy="-3" r="1.9"/></g>';

export function fabricMark(index: number): string {
  switch (index) {
    case 1: return '<path d="M-12 0H12" stroke="#fff" stroke-width="6" opacity=".62"/>';
    case 2: return '<path d="M0-12V12" stroke="#fff" stroke-width="6" opacity=".62"/>';
    case 3: return '<path d="M-12 0H12 M0-12V12" stroke="#fff" stroke-width="6" opacity=".57"/><path d="M-12-6H12M-6-12V12" stroke="#592c58" opacity=".28"/>';
    case 4: return '<path d="M0-10L8 0L0 10L-8 0Z" fill="#fff" opacity=".72"/>';
    case 5: return '<circle r="4" fill="#fffcf1"/>';
    case 6: return heartMark(0, 0, 7, '#DF3760', WHITE);
    case 7: return starMark(0, 0, 8, GOLD, WHITE);
    case 8: return flowerMark(0, 0, 6, WHITE, '#F8B244');
    case 9: return strawberryMark(0, 0, 8);
    case 10: return cloudMark(0, 0, 18, WHITE, '#90bbdc');
    case 11: return moonMark(2, 0, 7, '#FFF697') + starMark(5,-4,2, WHITE);
    case 12: return snowflakeMark(0, 0, 7, WHITE);
    case 13: return ['#ee4e6c','#ffd355','#5bbfa4','#9789df'].map((color,i) =>
      `<path d="M${-9+2*i} 4a${9-2*i} ${9-2*i} 0 0 1 ${18-4*i} 0" stroke="${color}" stroke-width="2.2" fill="none"/>`).join('');
    case 14: return pawMark();
    default: return '';
  }
}

/** Use the fabric as the actual part fill, including moving sleeves and trousers. No blanket overlay. */
export function fabricPaint(d: Dressmaking, color: string, uid: string): { defs: string; fill: string } {
  const id = 'weave_' + uid;
  const texture = d.fabric === 'cotton'
    ? '<circle cx="1" cy="1" r=".72" opacity=".25" fill="#fff"/><circle cx="4" cy="4" r=".6" fill="#724769" opacity=".16"/>'
    : d.fabric === 'denim' ? '<path d="M-1 5L5-1M1 7L7 1" stroke="#fff" stroke-width="1.4" opacity=".35"/>'
    : '<path d="M-12 24L12 0M12 24L36 0" stroke="#fff" stroke-width="8" opacity=".27"/><path d="M-6 24L18 0M18 24L42 0" stroke="#fff" stroke-width="2" opacity=".24"/>';
  const pitch = d.fabric === 'satin' ? 24 : 6;
  const mark = fabricMark(d.pattern);
  const tile = `<pattern id="${id}_thread" width="${pitch}" height="${pitch}" patternUnits="userSpaceOnUse">${texture}</pattern>`;
  const canvas = `<rect width="24" height="48" fill="url(#${id}_thread)"/>`;
  const split = d.pattern === 15;
  const splitColor = d.colorIndex === 18 ? '#87cdd3' : '#fff2df';
  const emblem = d.pattern >= 4 && d.pattern <= 14
    ? `<g transform="translate(6 12)">${mark}</g><g transform="translate(30 12)">${mark}</g><g transform="translate(18 36)">${mark}</g><g transform="translate(-6 36)">${mark}</g>`
    : `<g transform="translate(12 12)">${mark}</g><g transform="translate(12 36)">${mark}</g>`;
  const surface = split
    ? `<pattern id="${id}" width="1" height="1" patternContentUnits="objectBoundingBox" data-fabric="${d.fabric}" data-pattern="${d.pattern}"><rect width="1" height=".4" fill="${color}"/><rect y=".4" width="1" height=".6" fill="${splitColor}"/><g transform="scale(.01)"><rect width="100" height="100" fill="url(#${id}_thread)"/></g></pattern>`
    : `<pattern id="${id}" width="24" height="48" patternUnits="userSpaceOnUse" data-fabric="${d.fabric}" data-pattern="${d.pattern}"><rect width="24" height="48" fill="${color}"/>${canvas}${emblem}</pattern>`;
  return { defs: tile + surface, fill: `url(#${id})` };
}

/** Ornaments are mounted inside the torso, skirt pivot or pelvis, never in world coordinates. */
export function fashionOrnament(d: Dressmaking, x = 0, y = 0) {
  const buttons = fashionButtonLayout(FASHION_CUTS[d.cutId].slot).count === 1 ? [0] : [-9, 0, 9];
  const mark = (): string => {
    switch (d.ornament) {
      case 1: return bowMark(0,0,22,'#fff2d0','#b6535c', GOLD);
      case 2: return buttons.map(cy => `<circle cy="${cy}" r="3" fill="${GOLD}" stroke="#9E5547"/><path d="M-1 ${cy}H1" stroke="#AF725C"/>`).join('');
      case 3: return '<path d="M-7-6H7V4L0 8L-7 4Z" fill="#fff0e7" stroke="#b45663"/><path d="M-6-3H6" stroke="#B26F69" stroke-dasharray="2 1"/>';
      case 4: return [-6,0,6].map(cx => `<circle cx="${cx}" r="3" fill="#fffdfa" stroke="#c48e84"/>`).join('');
      case 5: return '<path d="M-7-6L2-8L6 9L1 6L-3 11Z" fill="#FF618A" stroke="#fff"/>' + flowerMark(-3,-5,4,WHITE,GOLD);
      case 6: return fabricMark(7);
      case 7: return fabricMark(8);
      case 8: return fabricMark(9);
      case 9: return fabricMark(11);
      case 10: return pawMark();
      case 11: return fabricMark(6);
      default: return '';
    }
  };
  return d.ornament ? `<g data-ornament="${d.ornament}" transform="translate(${x} ${y})">${mark()}</g>` : '';
}

export function fashionEdge(edge: number, x: number, y: number, width: number, curve = 0) {
  if (!edge) return '';
  const span = Math.max(2, Math.round(width / 7));
  const p = (i: number) => `${f1(x+width*i/span)} ${f1(y+4*curve*i/span*(1-i/span))}`;
  const seam = edge === 3 || edge === 4
    ? Array.from({ length:span }, (_, i) => `Q${f1(x+width*(i+.5)/span)} ${f1(y+4*curve*(i+.5)/span*(1-(i+.5)/span)+(edge===3 && i%2?-4:4))} ${p(i+1)}`).join('')
    : `Q${f1(x+width/2)} ${f1(y+2*curve)} ${p(span)}`;
  const dash = edge===2 ? ' stroke-dasharray=".1 4"' : edge===5 ? ' stroke-dasharray="1 2"' : '';
  return `<path data-fashion-edge="${edge}" d="M${p(0)}${seam}" fill="none" stroke="#fff5de" stroke-width="${edge===2 || edge===4 ? 3.6 : 2.6}" stroke-linecap="round"${dash}/>`;
}

// ───────────────────── 躯干 ─────────────────────

/** 开衫、闭襟衣身和印花裁片共用下摆放量。 */
function torsoFlare(d: GarmentDesign): number {
  if (d.slot === 'outerwear') return 3.5;
  if (d.family === 'hoodie' || d.family === 'sweater') return 3;
  return d.family === 'tee' || raisedHood(d) ? 2.5 : 0;
}

/** 躯干轮廓路径（不含填充属性）。widen 加宽整件，flare 只把下摆放宽。 */
export function torsoPath(view: GarmentView, hemY: number, widen = 0, flare = 0): string {
  const h = f1(hemY);
  const waist = f1(212 + (hemY - 212) * .44);
  const sideSeam = (x: number) => flare ? `Q${f1(x)} ${waist} ` : 'L';
  if (isSideView(view)) {
    return `M${f1(144 - widen)} 197 Q160 192 ${f1(177 + widen)} 197 Q${f1(188 + widen)} 201 ${f1(188.5 + widen)} 212 ${sideSeam(188.5 + widen - flare * .7)}${f1(190 + widen + flare)} ${f1(hemY - 8)} Q${f1(191 + widen + flare)} ${h} ${f1(183 + widen + flare)} ${f1(hemY + 1)} Q160 ${f1(hemY + 6)} ${f1(137 - widen - flare)} ${f1(hemY + 1)} Q${f1(129 - widen - flare)} ${h} ${f1(130 - widen - flare)} ${f1(hemY - 8)} ${sideSeam(131.5 - widen + flare * .7)}${f1(131.5 - widen)} 212 Q${f1(132 - widen)} 201 ${f1(144 - widen)} 197 Z`;
  }
  return `M${f1(138 - widen)} 196 Q160 190 ${f1(182 + widen)} 196 Q${f1(192.5 + widen)} 201 ${f1(193 + widen)} 212 ${sideSeam(193 + widen - flare * .7)}${f1(194.5 + widen + flare)} ${f1(hemY - 8)} Q${f1(195 + widen + flare)} ${h} ${f1(188 + widen + flare)} ${f1(hemY + 1)} Q160 ${f1(hemY + 6)} ${f1(132 - widen - flare)} ${f1(hemY + 1)} Q${f1(125 - widen - flare)} ${h} ${f1(125.5 - widen - flare)} ${f1(hemY - 8)} ${sideSeam(127 - widen + flare * .7)}${f1(127 - widen)} 212 Q${f1(127.5 - widen)} 201 ${f1(138 - widen)} 196 Z`;
}

const bodyFill = (d: string, fill: string, ink: string, width = 2.2, extra = ''): string =>
  `<path d="${d}" fill="${fill}" stroke="${ink}" stroke-width="${width}" stroke-linejoin="round"${extra}/>`;

/** 当前视角躯干的左右边界和「正面」位置 */
function torsoBounds(view: GarmentView): { x0: number; x1: number; front: number; center: number } {
  return isSideView(view) ? { x0: 131, x1: 190, front: 186, center: 168 } : { x0: 126, x1: 194, front: 160, center: 160 };
}

const clipIdOf = (uid: string, geometryId: string, view: GarmentView): string => `tc_${uid}_${geometryId}_${view}`;

const clipWrap = (id: string, d: string, inner: string): string =>
  `<clipPath id="${id}"><path d="${d}"/></clipPath><g clip-path="url(#${id})">${inner}</g>`;

/** 衣身织纹 / 拼色（裁在躯干轮廓里） */
function torsoPattern(d: GarmentDesign, c: GarmentColors, view: GarmentView, hemY: number): string {
  const { x0, x1 } = torsoBounds(view);
  const wide = (d.pattern === 'quilt' ? 3 : 0) + torsoFlare(d) + 2;
  const L = x0 - wide;
  const R = x1 + wide;
  switch (d.pattern) {
    case 'stripes': {
      const cols = [c.primary, c.accent, c.trim, c.shade];
      let out = '';
      for (let y = 200, i = 0; y < hemY + 2; y += 14, i += 1) out += `<rect x="${L}" y="${y}" width="${R - L}" height="14" fill="${cols[i % cols.length]}"/>`;
      return out;
    }
    case 'check': {
      let out = '';
      for (let x = L + 6; x < R; x += 14) out += `<rect x="${x}" y="196" width="6" height="${hemY}" fill="${c.accent}" opacity=".55"/>`;
      for (let y = 204; y < hemY; y += 14) out += `<rect x="${L}" y="${y}" width="${R - L}" height="6" fill="${c.accent}" opacity=".45"/>`;
      return out;
    }
    case 'argyle': {
      let diamonds = '';
      for (let row = 0; row < 4; row += 1) {
        for (let col = 0; col < 4; col += 1) {
          const cx = 132 + col * 18 + (row % 2 ? 9 : 0);
          const cy = 222 + row * 18;
          diamonds += `<path d="M${cx} ${cy - 11} L${cx + 10} ${cy} L${cx} ${cy + 11} L${cx - 10} ${cy} Z" fill="${(row + col) % 2 ? c.accent : c.shade}" opacity="${(row + col) % 2 ? 0.7 : 0.35}"/>`;
        }
      }
      return diamonds;
    }
    case 'cable': {
      let out = '';
      for (const x of [140, 160, 180]) {
        out += `<path d="M${x} 204 C${x + 6} 214, ${x - 6} 224, ${x} 234 C${x + 6} 244, ${x - 6} 254, ${x} 264 C${x + 6} 274, ${x - 6} 284, ${x} ${f1(hemY - 2)}" fill="none" stroke="${c.accent}" stroke-width="2.4" opacity=".8"/>`;
      }
      return out;
    }
    case 'rib': {
      let out = '';
      for (let x = L + 8; x < R; x += 7) out += `M${x} 204 V${f1(hemY - 2)} `;
      return `<path d="${out}" stroke="${c.shade}" stroke-width="1.2" opacity=".45" fill="none"/>`;
    }
    case 'hearts':
      return [146, 174].map((x) => [226, 252].map((y) => heartMark(x, y, 5.5, c.accent)).join('')).join('');
    case 'quilt': {
      let out = '';
      for (let y = 214; y < hemY - 2; y += 16) out += `<path d="M${L} ${y} Q160 ${y + 5} ${R} ${y}" fill="none" stroke="${c.shade}" stroke-width="1.2" opacity=".6"/><path d="M${L} ${y + 8} Q160 ${y + 14} ${R} ${y + 8}" fill="none" stroke="${WHITE}" stroke-width="1" opacity=".35"/>`;
      return out;
    }
    case 'denim': {
      const seam = `<path d="M${x0 + 7} 214 V${f1(hemY - 6)} M${x1 - 7} 214 V${f1(hemY - 6)}" stroke="${c.accent}" stroke-width="1.15" stroke-dasharray="3 2.4" fill="none" opacity=".9"/>`;
      return seam;
    }
    case 'yoke': {
      const split = view === 'back' ? 232 : 214;
      return `<path d="M${L} 196 H${R} V${split} L160 ${split + 8} L${L} ${split} Z" fill="${c.accent}"/><path d="M${L} ${split} L160 ${split + 8} L${R} ${split}" fill="none" stroke="${WHITE}" stroke-width="1.2" opacity=".7"/>`;
    }
    case 'colorblock':
      return `<path d="M${L} 196 H${R} V212 H${L} Z" fill="${c.accent}"/><path d="M${L} 244 H${R} V262 H${L} Z" fill="${c.accent}" opacity=".9"/><path d="M${L} 212 H${R} M${L} 244 H${R} M${L} 262 H${R}" stroke="${WHITE}" stroke-width="1.2" opacity=".7" fill="none"/>`;
    case 'jersey':
      return `<path d="M${L} 196 H${x0 + 14} V${hemY} H${L} Z M${x1 - 14} 196 H${R} V${hemY} H${x1 - 14} Z" fill="${c.accent}"/><path d="M${x0 + 14} 198 V${f1(hemY - 2)} M${x1 - 14} 198 V${f1(hemY - 2)}" stroke="${WHITE}" stroke-width="1.2" fill="none"/>`;
    case 'snowflake':
      return snowflakeMark(148, 236, 6, WHITE, 1.2) + snowflakeMark(174, 262, 5, WHITE, 1.1) + snowflakeMark(138, 266, 4, WHITE, 1) + snowflakeMark(184, 228, 4, WHITE, 1);
    case 'vest':
    case 'apron':
    case 'gradient':
      // 背心 / 围裙 / 渐变在躯干层之后单独画（需要盖住底色）
      return '';
    default:
      return '';
  }
}

export const raisedHood = (d: GarmentDesign): boolean => d.neck === 'bunny_hood' || d.neck === 'dino_hood';

/** 领口 / 领子 / 帽兜（按视角出图） */
function neckArt(d: GarmentDesign, c: GarmentColors, view: GarmentView): string {
  const side = isSideView(view);
  const nx = side ? 175 : 160;
  const shoulder = side ? [154, 188] : [140, 180];
  const ink = garmentInk(c);
  switch (d.neck) {
    case 'shawl':
      return view === 'back'
        ? `<path d="M131 201Q160 190 189 201Q187 225 160 230Q133 225 131 201Z" fill="${c.accent}" stroke="${ink}" stroke-width="2"/>`
        : `<path d="M${shoulder[0] - 2} 200 Q${nx - 17} 189 ${nx} 225 Q${nx + 17} 189 ${shoulder[1] + 2} 200 Q${nx + 22} 215 ${nx} 239 Q${nx - 22} 215 ${shoulder[0] - 2} 200Z" fill="${c.accent}" stroke="${ink}" stroke-width="2"/>`;
    case 'petal_collar':
      return `<path d="M${nx} 205Q${nx - 24} 189 ${nx - 23} 205Q${nx - 20} 222 ${nx - 9} 212Q${nx - 3} 223 ${nx} 208Q${nx + 3} 223 ${nx + 9} 212Q${nx + 20} 222 ${nx + 23} 205Q${nx + 24} 189 ${nx} 205Z" fill="${c.accent}" stroke="${ink}" stroke-width="1.8"/>`;
    case 'round':
      return view === 'back' ? '' : `<path d="M${shoulder[0] + 4} 198 Q${nx} 210 ${shoulder[1] - (side ? 6 : 4)} 198" fill="none" stroke="${c.shade}" stroke-width="2.2" stroke-linecap="round"/>`;
    case 'scallop':
      // 花瓣领口：一排小圆弧
      return view === 'back'
        ? ''
        : `<path d="M${shoulder[0] + 4} 198 Q${shoulder[0] + 10} 207 ${side ? 158 : 148} 201 Q${side ? 162 : 154} 209 ${side ? 166 : 160} 202 Q${side ? 170 : 166} 209 ${side ? 170 : 172} 201 Q${shoulder[1] - 10} 207 ${shoulder[1] - 4} 198" fill="none" stroke="${c.shade}" stroke-width="2.4" stroke-linecap="round"/>`;
    case 'crew':
      return view === 'back' ? '' : `<path d="M${shoulder[0] + 3} 198 Q${nx} 211 ${shoulder[1] - 3} 198" fill="none" stroke="${c.shade}" stroke-width="3.4" stroke-linecap="round"/><path d="M${shoulder[0] + 6} 200 Q${nx} 210 ${shoulder[1] - 6} 200" fill="none" stroke="${c.accent}" stroke-width="1.2" opacity=".6"/>`;
    case 'v':
      return view === 'back' ? '' : `<path d="M${shoulder[0] + 4} 198 L${nx} ${side ? 212 : 216} ${shoulder[1] - 4} 198" fill="none" stroke="${c.shade}" stroke-width="2.8" stroke-linejoin="round"/>`;
    case 'square':
      return view === 'back' ? '' : `<path d="M${shoulder[0] + 6} 198 V210 Q${nx} 214 ${shoulder[1] - 6} 210 V198" fill="${c.accent}" stroke="${ink}" stroke-width="1.6" stroke-linejoin="round"/>`;
    case 'polo':
      return view === 'back'
        ? ''
        : `<path d="M${shoulder[0] + 8} 197 L${nx} 209 L${shoulder[1] - 8} 197 L${shoulder[1] - 2} 201 L${nx + 2} 214 L${nx} 214 L${nx - 2} 214 L${shoulder[0] + 2} 201 Z" fill="${c.accent}" stroke="${ink}" stroke-width="1.4" stroke-linejoin="round"/><path d="M${nx} 214 V236" stroke="${c.shade}" stroke-width="2.2"/><circle cx="${nx + 4}" cy="219" r="1.7" fill="${GOLD}"/><circle cx="${nx + 4}" cy="227" r="1.7" fill="${GOLD}"/>`;
    case 'collar':
      return view === 'back'
        ? `<path d="M${shoulder[0] + 6} 198 Q${nx} 204 ${shoulder[1] - 6} 198" fill="none" stroke="${c.accent}" stroke-width="3"/>`
        : `<path d="M${shoulder[0] + 8} 197 L${nx} 210 L${shoulder[1] - 8} 197 L${shoulder[1] - 1} 202 L${nx + 3} 216 L${nx} 213 L${nx - 3} 216 L${shoulder[0] + 1} 202 Z" fill="${c.accent}" stroke="${ink}" stroke-width="1.4" stroke-linejoin="round"/>`;
    case 'sailor':
      return view === 'back'
        ? `<path d="M134 198 L186 198 L180 240 Q160 246 140 240 Z" fill="${c.accent}" stroke="${ink}" stroke-width="1.8" stroke-linejoin="round"/><path d="M140 226 Q160 232 180 226" fill="none" stroke="${c.shade}" stroke-width="2.2"/><path d="M141 232 Q160 238 179 232" fill="none" stroke="${c.shade}" stroke-width="2.2"/>`
        : `<path d="M${shoulder[0] + 2} 198 L${nx} 224 ${side ? 'L' : ''}${shoulder[1] - 2} 198" fill="${c.accent}" stroke="${ink}" stroke-width="2" stroke-linejoin="round"/><path d="M${nx - 4} 220 L${nx} 234 L${nx + 4} 220" fill="none" stroke="${c.shade}" stroke-width="2.2" stroke-linejoin="round"/>`;
    case 'bow':
      return view === 'back' ? '' : `${bowMark(nx, 210, 24, c.shade, ink, c.accent)}<path d="M${shoulder[0] + 5} 198 Q${nx} 207 ${shoulder[1] - 5} 198" fill="none" stroke="${c.shade}" stroke-width="2"/>`;
    case 'turtle':
      return view === 'back'
        ? `<rect x="${side ? 148 : 142}" y="189" width="${side ? 30 : 36}" height="11" rx="4" fill="${c.primary}" stroke="${c.shade}" stroke-width="1.6"/>`
        : `<rect x="${side ? 148 : 140}" y="188" width="${side ? 32 : 40}" height="13" rx="5" fill="${c.primary}" stroke="${c.shade}" stroke-width="1.6"/><path d="M${side ? 152 : 145} 194 H${side ? 176 : 175}" stroke="${c.shade}" stroke-width="1.2" opacity=".55"/>`;
    case 'stand':
    case 'rib_collar':
      return `<path d="M${shoulder[0] + 4} 196 Q${nx} 203 ${shoulder[1] - 4} 196 L${shoulder[1] - 6} 205 Q${nx} 211 ${shoulder[0] + 6} 205 Z" fill="${d.neck === 'rib_collar' ? c.trim : c.shade}" stroke="${ink}" stroke-width="1.4" stroke-linejoin="round"/>`;
    case 'lapel':
      return view === 'back'
        ? `<path d="M${shoulder[0] + 6} 198 Q${nx} 204 ${shoulder[1] - 6} 198" fill="none" stroke="${c.shade}" stroke-width="3"/>`
        : `<path d="M${shoulder[0] + 6} 197 L${nx - 2} 222 L${nx - 14} 216 L${shoulder[0] + 2} 203 Z M${shoulder[1] - 6} 197 L${nx + 2} 222 L${nx + 14} 216 L${shoulder[1] - 2} 203 Z" fill="${c.accent}" stroke="${ink}" stroke-width="1.4" stroke-linejoin="round"/>`;
    case 'clasp':
      return view === 'back' ? '' : `<circle cx="${shoulder[0] + 10}" cy="203" r="3.2" fill="${GOLD}" stroke="${GOLD_DARK}" stroke-width="1"/><circle cx="${shoulder[1] - 10}" cy="203" r="3.2" fill="${GOLD}" stroke="${GOLD_DARK}" stroke-width="1"/><path d="M${shoulder[0] + 13} 203 H${shoulder[1] - 13}" stroke="${GOLD}" stroke-width="2"/>`;
    case 'hood':
    case 'bunny_hood':
    case 'dino_hood':
      return hoodArt(d, c, view);
    default:
      return '';
  }
}

/** 戴起时绘制贴颈收口，放下时按视角绘制抽绳、垂帽或后颈折边。 */
function hoodArt(d: GarmentDesign, c: GarmentColors, view: GarmentView): string {
  const side = isSideView(view);
  const ink = garmentInk(c);
  if (raisedHood(d)) {
    // 戴起帽子时后颈只剩收口，避免同时叠一只垂帽。
    const edge = side ? 'M138 196 Q159 200 184 203 L184 212 Q158 208 138 202Z'
      : view === 'back' ? 'M135 195 Q160 201 185 195 L184 201 Q160 212 136 201Z'
        : 'M136 195 Q148 196 160 205 Q172 196 184 195 L184 202 Q172 204 160 214 Q148 204 136 202Z';
    return bodyFill(edge, c.primary, ink, 1.6);
  }
  const rib = `<path d="M${side ? 146 : 142} 199 Q160 207 ${side ? 176 : 178} 199" fill="none" stroke="${c.accent}" stroke-width="1.6" opacity=".7"/>`;
  if (view === 'back') {
    const spikes = d.extras.includes('spikes')
      ? [142, 152, 162, 172].map((x) => `<path d="M${x} 206 L${x + 4} 196 L${x + 8} 206 Z" fill="${c.accent}" stroke="${ink}" stroke-width="1.2"/>`).join('')
      : '';
    // 从背后看到垂下来的帽子里侧（帽口）
    return `<path d="M134 198 C136 236, 184 236, 186 198 L190 212 Q160 226 130 212 Z" fill="${c.primary}" stroke="${ink}" stroke-width="2" stroke-linejoin="round"/><path d="M140 203 C142 230, 178 230, 180 203 Q160 213 140 203 Z" fill="${c.shade}"/>${spikes}${rib}`;
  }
  const drawstrings = `<path d="M150 204 L148 228 M170 204 L172 228" stroke="${ink}" stroke-width="4" stroke-linecap="round"/><path d="M150 204 L148 228 M170 204 L172 228" stroke="${WHITE}" stroke-width="2" stroke-linecap="round"/><circle cx="148" cy="229" r="1.8" fill="${c.trim}"/><circle cx="172" cy="229" r="1.8" fill="${c.trim}"/>`;
  if (side) {
    // 后颈的鼓包：帽身 + 一道深色折边
    return `<path d="M144 195 C122 202, 118 228, 146 226 L152 206 Z" fill="${c.primary}" stroke="${ink}" stroke-width="1.8" stroke-linejoin="round"/><path d="M141 201 C127 206, 125 221, 142 221" fill="none" stroke="${c.shade}" stroke-width="2.2" stroke-linecap="round"/>${rib}`;
  }
  return `<path d="M133 202 Q138 189 147 193 L160 205 L174 193 Q186 190 188 203 Q176 201 160 215 Q144 201 133 202Z" fill="${c.shade}" stroke="${ink}" stroke-width="1.6" stroke-linejoin="round"/><path d="M139 197 L160 211 L181 197" fill="none" stroke="${c.accent}" stroke-width="1.8" stroke-linecap="round"/>${rib}${drawstrings}`;
}

/** 门襟 / 开合 */
function closureArt(d: GarmentDesign, c: GarmentColors, view: GarmentView, hemY: number): string {
  if (view === 'back') return '';
  const side = isSideView(view);
  const x = side ? 184 : 160;
  const top = 214;
  const bottom = hemY - 6;
  const ink = garmentInk(c);
  const line = (color: string, width: number): string => `<path d="M${x} ${top} V${bottom}" stroke="${color}" stroke-width="${width}" stroke-linecap="round"/>`;
  const buttons = (ys: number[], color = GOLD): string => ys.map((y) => `<circle cx="${x}" cy="${y}" r="2.4" fill="${color}" stroke="${GOLD_DARK}" stroke-width="1"/>`).join('');
  switch (raisedHood(d) ? 'zip' : d.closure) {
    case 'buttons':
      return `${line(ink, 1.2)}<path d="M${x - 3} ${top} H${x + 3} V${bottom} H${x - 3} Z" fill="${c.accent}" opacity=".55" stroke="${ink}" stroke-width="1.2"/>${[226, 242, 258, 274].filter((y) => y < bottom).map((y) => `<circle cx="${x}" cy="${y}" r="2.2" fill="${c.accent}" stroke="${ink}" stroke-width="1.1"/>`).join('')}`;
    case 'buttons2':
      return d.neck === 'polo' ? '' : buttons([232, 255], c.accent);
    case 'zip':
      return `${line(ink, 3.2)}${line(WHITE, 1)}<rect x="${x - 2.4}" y="${top + 6}" width="4.8" height="7" rx="1.4" fill="${GOLD}" stroke="${GOLD_DARK}" stroke-width="1"/>`;
    case 'snap':
      return `${line(c.trim, 1.2)}${[226, 244, 262, 280].filter((y) => y < bottom).map((y) => `<circle cx="${x}" cy="${y}" r="2.6" fill="${GOLD}" stroke="${GOLD_DARK}" stroke-width="1"/>`).join('')}`;
    case 'double_breasted':
      return side
        ? buttons([228, 250, 272])
        : `${[228, 250, 272].map((y) => `<circle cx="150" cy="${y}" r="2.6" fill="${GOLD}" stroke="${GOLD_DARK}" stroke-width="1"/><circle cx="170" cy="${y}" r="2.6" fill="${GOLD}" stroke="${GOLD_DARK}" stroke-width="1"/>`).join('')}`;
    default:
      return '';
  }
}

/** 口袋 */
function pocketArt(d: GarmentDesign, c: GarmentColors, view: GarmentView): string {
  const side = isSideView(view);
  const ink = garmentInk(c);
  if (view !== 'back' && raisedHood(d)) {
    return (side ? [172] : [139, 181]).map(x => `<path d="M${x - 10} 250 q10 2 20 0 v10 q0 10 -10 10 t-10 -10 Z" fill="${c.accent}" stroke="${ink}" stroke-width="1.2"/>`).join('');
  }
  switch (d.pocket) {
    case 'kangaroo': {
      if (view === 'back') return '';
      const pouch = side ? 'M168 255 H183 Q183 264 189 270 V278 Q172 281 154 278 V270 Q164 268 168 255 Z'
        : 'M143 255 H177 Q181 268 187 270 V278 Q160 282 133 278 V270 Q139 268 143 255Z';
      const binding = side ? 'M168 256 Q165 267 155 270' : 'M143 256 Q140 266 134 270 M177 256 Q180 266 186 270';
      return `<path d="${pouch}" stroke="${ink}" fill="${c.shade}" fill-opacity=".16" stroke-width="1.2" stroke-linejoin="round"/>
        <path d="${binding}" stroke="${c.shade}" stroke-width="3.6" fill="none" stroke-linecap="round"/>`;
    }
    case 'chest':
    case 'double_flap': {
      if (view === 'back') return '';
      const open = d.closure === 'open_buttons';
      const xs = side ? [168] : d.pocket === 'double_flap' ? open ? [134, 186] : [139, 181] : [144];
      const flap = open ? mixGarmentHex(c.primary, c.accent, .36) : c.accent;
      return xs.map(x => `<g transform="translate(${x} 222)${open ? ' scale(.78 .92)' : ''}">
        <path d="M-9 0H9V16L0 20L-9 16Z" fill="${c.primary}" stroke="${ink}" stroke-width="1.2" stroke-linejoin="round"/>
        <path d="M-9 5L0 8L9 5V8L0 11L-9 8Z" fill="${ink}" opacity=".19"/>
        <path d="M-9 0H9V5L0 8L-9 5Z" fill="${flap}" stroke="${ink}" stroke-width="1.2" stroke-linejoin="round"/>
        <circle cy="4.5" r="1.6" fill="${GOLD}" stroke="${ink}" stroke-width="1"/></g>`).join('');
    }
    case 'bear': {
      const x = side ? 166 : 140;
      return view === 'back'
        ? ''
        : `<rect x="${x}" y="236" width="26" height="14" rx="3" fill="${c.shade}" opacity=".32" stroke="${c.shade}" stroke-width="1.2"/>${at(x + 13, 231, 0.82, bearFace(8, c.accent, c.shade, GOLD_DARK))}`;
    }
    case 'hip': {
      if (view === 'back') return '';
      const y = d.hemY - 24;
      const xs = side ? [166] : [137, 183];
      return xs.map(x => `<path d="M${x - 8} ${y} l16 -5 v14 q-8 6 -16 2Z" fill="${c.shade}" fill-opacity=".19" stroke="${ink}" stroke-width="1.25" stroke-linejoin="round"/>`).join('');
    }
    case 'vest':
      return view === 'back'
        ? ''
        : side
          ? `<rect x="152" y="250" width="26" height="20" rx="2.5" fill="${c.shade}" opacity=".5" stroke="${c.shade}" stroke-width="1.2"/>`
          : `<rect x="132" y="250" width="24" height="20" rx="2.5" fill="${c.shade}" opacity=".5" stroke="${c.shade}" stroke-width="1.2"/><rect x="164" y="250" width="24" height="20" rx="2.5" fill="${c.shade}" opacity=".5" stroke="${c.shade}" stroke-width="1.2"/>`;
    default:
      return '';
  }
}

/** 胸前主图案（只在正面；侧面是身体前侧的小一号图案） */
function printArt(d: GarmentDesign, c: GarmentColors, view: GarmentView): string {
  if (d.print === 'none' || view === 'back') return '';
  const side = isSideView(view);
  const s = side ? 0.7 : 1;
  const x = side ? 170 : 160;
  const y = 240;
  switch (d.print) {
    case 'star':
      return starMark(x, y - 2, 10 * s, c.trim, WHITE);
    case 'dino':
      return at(x, y + 4, s, `<path d="${dinoPath()}" fill="${c.accent}" stroke="${c.shade}" stroke-width="1.4" stroke-linejoin="round"/><circle cx="16" cy="-1" r="1.5" fill="${c.shade}"/><path d="M-6 -6 L-4 -12 M2 -8 L4 -14 M10 -5 L14 -10" stroke="${c.accent}" stroke-width="3" stroke-linecap="round"/>`);
    case 'rocket':
      return at(x, y, s, `<path d="M0 -18 C8 -10, 10 4, 6 14 L-6 14 C-10 4, -8 -10, 0 -18 Z" fill="${c.accent}" stroke="${c.trim}" stroke-width="1.4"/><circle cy="-2" r="3.4" fill="${WHITE}" stroke="${c.trim}" stroke-width="1.2"/><path d="M-6 14 L-10 22 L-2 16 M6 14 L10 22 L2 16" fill="${c.trim}"/><path d="M-2 15 Q0 22 2 15" fill="${GOLD}"/>`);
    case 'flower':
      return flowerMark(x, y, 9 * s, c.trim, c.accent);
    case 'cloud':
      return `${cloudMark(x, y, 34 * s, c.trim, c.shade)}${at(x, y, s, `<circle cx="-6" cy="2" r="1.2" fill="${c.shade}"/><circle cx="6" cy="2" r="1.2" fill="${c.shade}"/>`)}`;
    case 'moon':
      return `${moonMark(x - 4, y - 2, 10 * s, c.trim)}${starMark(x + 12, y - 12, 3.4 * s, WHITE)}${starMark(x + 15, y + 8, 2.6 * s, WHITE)}`;
    case 'strawberry':
      return strawberryMark(x, y, 10 * s) + strawberryMark(x - 14, y + 18, 6 * s) + strawberryMark(x + 15, y + 20, 5 * s);
    default:
      return '';
  }
}

/** 识别特征（腰带、背带、胸兜、徽章、号码、蕾丝等） */
function extraArt(d: GarmentDesign, c: GarmentColors, view: GarmentView, hemY: number): string {
  const side = isSideView(view);
  const ink = garmentInk(c);
  const out: string[] = [];
  const has = (e: GarmentExtra): boolean => d.extras.includes(e);
  const flare = torsoFlare(d);
  const x0 = (side ? 132 : 128) - flare;
  const x1 = (side ? 189 : 192) + flare;
  if (d.hem === 'asymmetric') {
    const high = view === 'back' ? x1 : x0, low = view === 'back' ? x0 : x1;
    out.push(`<path d="M${high} ${hemY - 4} H${low} V${hemY + 19} Q160 ${hemY + 16} ${high} ${hemY - 4}Z" fill="${c.primary}"/><path d="M${low} ${hemY + 19} Q160 ${hemY + 16} ${high} ${hemY - 4}" fill="none" stroke="${c.trim}" stroke-width="3"/>`);
  }
  if (has('wheel_badge') && view !== 'back') {
    out.push(`<g transform="translate(${side ? 177 : 145} 227)"><circle r="8" fill="${c.trim}" stroke="${c.shade}" stroke-width="2"/><path d="M-7 0H7M0-7V7M-5-5L5 5M-5 5L5-5" stroke="${c.shade}" stroke-width="1.4"/><circle r="3" fill="${GOLD}"/></g>`);
  }
  if (has('large_buttons') && view !== 'back') {
    for (const y of [226,245,264]) out.push(`<circle cx="${side ? 181 : 160}" cy="${y}" r="6.5" fill="${c.trim}" stroke="${c.shade}" stroke-width="1.15"/><path d="M${side ? 179 : 158} ${y}h4" stroke="${c.shade}" stroke-width="1.15" stroke-linecap="round"/>`);
  }
  if (d.hem === 'ribbed' && view !== 'back' && d.closure !== 'open_buttons') {
    // 罗纹下摆：一排竖向细线，越靠中间越长一点，跟着下摆的弧度
    const ribs = Array.from({ length: 11 }, (_, i) => {
      const x = x0 + ((x1 - x0) * i) / 10;
      const drop = 1 + 2 * Math.sin((Math.PI * i) / 10);
      return `M${f1(x)} ${f1(hemY - 10)} V${f1(hemY + drop)}`;
    }).join('');
    out.push(`<path d="M${x0} ${hemY - 9} Q160 ${hemY - 5} ${x1} ${hemY - 9} L${x1 - 1} ${hemY - 1} Q160 ${hemY + 6} ${x0 + 1} ${hemY - 1}Z" fill="${mixGarmentHex(c.primary, c.shade, .52)}" stroke="${ink}" stroke-width="1.2"/>
      <path d="${ribs}" stroke="${ink}" stroke-width="1" opacity=".48" fill="none"/>`);
  }
  if (d.hem === 'band' && view !== 'back') {
    out.push(`<path d="M${side ? 131 : 126} ${f1(hemY - 7)} Q160 ${f1(hemY - 2)} ${side ? 190 : 194} ${f1(hemY - 7)} L${side ? 190 : 194} ${f1(hemY)} Q160 ${f1(hemY + 4)} ${side ? 131 : 126} ${f1(hemY)} Z" fill="${c.accent}" opacity=".9" stroke="${ink}" stroke-width="1.2"/>`);
  }
  if (d.hem === 'piping' && view !== 'back' && d.closure !== 'open_buttons') {
    out.push(`<path d="M${side ? 130 : 125} ${f1(hemY - 2)} Q160 ${f1(hemY + 4)} ${side ? 191 : 195} ${f1(hemY - 2)}" fill="none" stroke="${c.trim}" stroke-width="2.6"/>`);
  }
  if (d.hem === 'peplum' && view !== 'back') {
    out.push(`<path d="M${side ? 128 : 124} ${f1(hemY - 8)} Q160 ${f1(hemY - 2)} ${side ? 192 : 196} ${f1(hemY - 8)} L${side ? 196 : 200} ${f1(hemY + 14)} Q186 ${f1(hemY + 22)} ${side ? 176 : 172} ${f1(hemY + 14)} Q160 ${f1(hemY + 24)} ${side ? 144 : 148} ${f1(hemY + 14)} Q${side ? 134 : 134} ${f1(hemY + 22)} ${side ? 124 : 120} ${f1(hemY + 14)} Z" fill="${c.primary}" stroke="${ink}" stroke-width="2" stroke-linejoin="round"/>`);
  }
  if (has('belt')) {
    out.push(`<path d="M${side ? 130 : 125} 268 Q160 274 ${side ? 191 : 195} 268 L${side ? 191 : 195} 277 Q160 283 ${side ? 130 : 125} 277 Z" fill="${c.shade}" stroke="${ink}" stroke-width="1.2"/>${view === 'back' ? '' : `<rect x="${side ? 172 : 154}" y="268" width="12" height="9" rx="2" fill="${GOLD}" stroke="${GOLD_DARK}" stroke-width="1"/>`}`);
  }
  if (has('chest_badge') && view !== 'back') {
    out.push(`<circle cx="${side ? 172 : 146}" cy="226" r="7" fill="${WHITE}" stroke="${GOLD}" stroke-width="2"/>${starMark(side ? 172 : 146, 226, 4, GOLD)}`);
  }
  if (has('raindrops') && view !== 'back') {
    out.push([146, 176, 160].map((x, i) => `<path d="M${side ? x - 6 : x} ${244 + i * 14} q-4 6 0 9 q4 -3 0 -9 Z" fill="${c.accent}" opacity=".9"/>`).join(''));
  }
  if (has('number23') || has('number10')) {
    const n = has('number23') ? '23' : '10';
    out.push(`<text x="160" y="254" text-anchor="middle" font-size="22" font-weight="700" fill="${view === 'back' ? c.trim : WHITE}" font-family="'Comic Sans MS','Microsoft YaHei',sans-serif" stroke="${c.shade}" stroke-width="0.6" paint-order="stroke" data-artwork-text="true">${n}</text>`);
  }
  if (has('joint_rings')) {
    out.push(`<path d="M${side ? 131 : 126} 266 Q160 271 ${side ? 190 : 194} 266" fill="none" stroke="${c.trim}" stroke-width="2" opacity=".9"/>`);
  }
  if (has('flower_badge') && view !== 'back') out.push(flowerMark(160, 246, 6, c.trim, GOLD));
  if (has('train_badge') && view !== 'back') out.push(`<rect x="149" y="240" width="22" height="13" rx="3" fill="${c.trim}" stroke="${c.shade}" stroke-width="1.2"/><circle cx="154" cy="253" r="2.4" fill="${c.shade}"/><circle cx="166" cy="253" r="2.4" fill="${c.shade}"/>`);
  if (has('tail') && view === 'back') out.push(`<path d="M150 300 Q146 322 160 326 Q172 322 170 304 Z" fill="${c.primary}" stroke="${ink}" stroke-width="1.8"/>${[152, 158, 164].map((x) => `<path d="M${x} 312 L${x + 2} 306 L${x + 4} 312 Z" fill="${c.accent}"/>`).join('')}`);
  return out.join('');
}

/** 分开制版，压线、纽扣和下摆都沿各自门襟走，织纹裁剪也使用同一对轮廓。 */
function openPanels(d: GarmentDesign, c: GarmentColors, side: boolean, y: number) {
  const ink = garmentInk(c);
  const left = side ? 181 : 148, right = side ? 188 : 172;
  const x0 = (side ? 129 : 124) - torsoFlare(d);
  const x1 = (side ? 194 : 196) + torsoFlare(d);
  const first = `M${side ? 145 : 138} 196 Q${side ? 162 : 142} 192 ${left - 3} 196 L${left} 217 V${y + 2}
    Q${side ? 151 : x0 + 1} ${y + 6} ${x0} ${y - 4} Q${side ? 133 : 128} 242 ${side ? 130 : 125} 212 Q${side ? 131 : 126} 199 ${side ? 145 : 138} 196Z`;
  const second = side
    ? `M187 205 Q193 208 193 220 Q193 244 ${x1} ${y - 6} Q${x1} ${y + 1} ${right} ${y + 1} V217Z`
    : `M175 196 Q179 192 182 196 Q194 199 195 212 Q192 242 ${x1} ${y - 4} Q${x1 + 1} ${y + 6} ${right} ${y + 2} V217Z`;
  const edge = `M${left - 6} 216 V${y - 1} M${right + (side ? 4 : 6)} 217 V${y - 1}`;
  const lapels = `M${left - 3} 195 L${left} 219 l-7 -8 -9 3 5 -13Z` + (side ? '' : `M${right + 3} 195 L${right} 219 l7 -8 9 3 -5 -13Z`);
  const hem = `M${x0 + 1} ${y - 8} Q${side ? 150 : 137} ${y - 4} ${left - 1} ${y - 6}
    M${right + 1} ${y - 6} Q${side ? 191 : 183} ${y - 5} ${x1 - 1} ${y - 8}`;
  const binding = `<path d="${hem}" stroke="${ink}" stroke-width="1.1" opacity=".65" fill="none"/>`;
  const gleam = `<path d="M${left - 7} 225 Q${left - 11} 240 ${left - 10} ${y - 12} L${x0 + 5} ${y - 14} Q${left - 10} ${y - 20} ${left - 7} 225Z" fill="${WHITE}" opacity=".17"/>`;
  const buttonX = side ? left - 3 : right + 3;
  const buttons = [226, 243, 260, 277, 294].filter(by => by < y - 4).map(by =>
    `<circle cx="${buttonX}" cy="${by}" r="1.9" fill="${c.accent}" stroke="${ink}" stroke-width="1"/>`).join('');
  const fold = d.neck === 'bow' ? bowMark(left - 5, 208, 17, c.accent, ink, c.trim) : bodyFill(lapels, c.primary, ink, 1.25);
  const shadow = `M${left} 210 l4 8 V${y + 2} h-5Z M${right} 210 l-3 8 V${y} h4Z`;
  return {
    contour: first + second,
    panels: contactShadow(shadow, ink, 0) + [first, second].map(path => bodyFill(path, c.primary, ink, 2, ' data-placket="panel"')).join(''),
    details: gleam + `<path d="${edge}" stroke="${ink}" opacity=".65" fill="none" stroke-width="1.1"/>` + binding + buttons + contactShadow(lapels, ink) + fold,
  };
}

/** 领下接触影按领型构造，开衫两片前襟的阴影由制版函数给出。 */
function neckShadow(d: GarmentDesign, c: GarmentColors, view: GarmentView): string {
  if (view === 'back') return '';
  const x = isSideView(view) ? 174 : 160;
  const deep = d.neck === 'sailor' || d.neck === 'lapel';
  const h = deep ? 23 : d.neck === 'round' || d.neck === 'crew' ? 7 : 15;
  return contactShadow(`M${x - 17} 198 q17 ${h * 2} 33 0 q-10 ${h + 4} -16 ${h + 4} q-9 0 -17 -${h + 4}Z`, garmentInk(c), 1);
}

/**
 * 躯干 + 衣身的全部静态装饰（不含袖子、裤管、裙摆）。
 * 用于上衣、外套、连体（睡衣 / 连体服 / 宇航员 / 探险 / 厨师 / 泳装 / 运动套装）和连衣裙上身。
 * 开衫由两片闭合衣片露出下面一层上衣；背心 / 围裙先把底色画成衬衫色再压外面那一层。
 */
export function torsoArt(
  d: GarmentDesign,
  c: GarmentColors,
  view: GarmentView,
  uid: string,
  opts: { hemY?: number } = {},
): string {
  const hemY = opts.hemY ?? d.hemY;
  const { x0, x1 } = torsoBounds(view);
  const puffy = d.pattern === 'quilt' ? 3 : 0;
  const ink = garmentInk(c);
  const side = isSideView(view);
  const front = d.closure === 'open_buttons' && view !== 'back' ? openPanels(d, c, side, hemY) : null;
  const ball = d.skirt === 'ball' && !d.fashion;
  const dPath = front?.contour ?? (ball
    ? `M${x0} 209 Q${x0} 193 160 194 Q${x1} 193 ${x1} 209 L${x1 - 5} ${hemY} Q160 ${hemY + 6} ${x0 + 5} ${hemY}Z`
    : torsoPath(view, hemY, puffy, torsoFlare(d)));
  const clip = clipIdOf(uid, d.geometryId, view);
  const head: string[] = [];
  const layers: string[] = [];
  const isVest = d.pattern === 'vest';
  const isApron = d.pattern === 'apron';

  // 衣摆落影在腰头、裙摆和内搭之上，衣身之下。
  layers.push(contactShadow(dPath, ink, 3.5));
  layers.push(front?.panels ?? bodyFill(dPath, isVest || isApron ? c.accent : c.primary, ink));

  // 2. 织纹 / 拼色（裁在轮廓里）
  const pat = torsoPattern(d, c, view, hemY);
  if (pat) layers.push(clipWrap(clip, dPath, pat));
  if (d.extras.includes('wrap_panel') && view !== 'back') {
    layers.push(clipWrap(clip + '_wrap', dPath, `<path d="M${x0 - 4} 190 Q${x1 - 24} 216 ${x1 + 3} ${hemY - 7} L${x1 + 3} 190 Z" fill="${c.accent}" stroke="${c.trim}" stroke-width="3"/>`));
  }

  if (isVest && view !== 'back') {
    // 探险背心：两片前襟，中间和领口露出衬衫；侧面盖住身体、只在前面留一条衬衫
    const height = f1(hemY - 205);
    const pockets = side
      ? `<rect x="150" y="248" width="26" height="20" rx="2.5" fill="${c.shade}" opacity=".55" stroke="${c.shade}" stroke-width="1.2"/>`
      : `<path d="M158 210 V${f1(hemY - 2)} M162 210 V${f1(hemY - 2)}" stroke="${WHITE}" stroke-width="1.2" fill="none"/><rect x="132" y="250" width="24" height="20" rx="2.5" fill="${c.shade}" opacity=".55" stroke="${c.shade}" stroke-width="1.2"/><rect x="166" y="250" width="24" height="20" rx="2.5" fill="${c.shade}" opacity=".55" stroke="${c.shade}" stroke-width="1.2"/>`;
    const panels = side
      ? `<rect x="${x0 - 2}" y="207" width="${f1(184 - x0)}" height="${height}" fill="${c.primary}"/>${pockets}`
      : `<rect x="${x0 - 2}" y="207" width="${f1(160 - x0)}" height="${height}" fill="${c.primary}"/><rect x="160" y="207" width="${f1(x1 - 158)}" height="${height}" fill="${c.primary}"/>${pockets}`;
    layers.push(clipWrap(clip, dPath, panels));
  }
  if (isApron && view !== 'back') {
    const apron = side
      ? `<rect x="150" y="214" width="40" height="${f1(hemY - 212)}" fill="${WHITE}"/><path d="M154 246 H188 M150 214 L146 200 M188 214 L184 200" stroke="${c.shade}" stroke-width="1.2" fill="none"/>`
      : `<path d="M140 214 L180 214 L184 ${f1(hemY + 2)} L136 ${f1(hemY + 2)} Z" fill="${WHITE}"/><path d="M142 246 H178 M141 214 L138 199 M179 214 L182 199" stroke="${c.shade}" stroke-width="1.2" fill="none"/>`;
    layers.push(clipWrap(clip, dPath, apron));
  }
  if (d.pattern === 'gradient' && !ball) {
    const gid = `gg_${clip}`;
    head.push(`<linearGradient id="${gid}" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${c.shade}"/><stop offset="50%" stop-color="${c.primary}"/><stop offset="100%" stop-color="${c.accent}"/></linearGradient>`);
    layers.push(clipWrap(clip, dPath, `<rect x="${x0 - 6}" y="190" width="${x1 - x0 + 12}" height="${f1(hemY - 188)}" fill="url(#${gid})"/>`));
  }

  // 沿裁片外缘压暗衣身，门襟保持透空。
  if (!ball && !front) {
    const fold = `M${x0 + 2} 216 Q${x0 + 5} ${hemY - 6} ${x1 - 2} ${hemY - 2} Q160 ${hemY + 4} ${x0 + 3} ${hemY - 1}Z`;
    const lift = `M${x0 + 8} ${hemY - 6} Q160 ${hemY} ${x1 - 6} ${hemY - 6} Q160 ${hemY + 5} ${x0 + 8} ${hemY - 6}Z`;
    layers.push(`<path d="${fold}" fill="${ink}" opacity=".10"/><path d="${lift}" fill="${WHITE}" opacity=".24"/>`);
  }
  if (raisedHood(d) && view !== 'back') {
    // 连体衣前片沿拉链向两侧铺开，比主面料略亮，保留贴袋边界。
    const inset = side
      ? 'M184 212 Q164 219 164 258 Q164 276 186 273 Q190 230 184 212Z'
      : 'M160 212 C141 212 137 245 138 260 Q139 278 160 277 Q181 278 182 260 C183 245 179 212 160 212Z';
    layers.push(`<path d="${inset}" fill="${c.accent}" opacity=".84"/>`);
  }
  if (ball) layers.push(ballBodice(c, view, hemY));
  else if (front) layers.push(front.details);
  else layers.push(neckShadow(d, c, view), closureArt(d, c, view, hemY), neckArt(d, c, view));
  layers.push(pocketArt(d, c, view));
  layers.push(printArt(d, c, view));
  layers.push(extraArt(d, c, view, hemY));
  if (d.fashion && d.slot !== 'dress') {
    const gap = Boolean(front);
    const trim = gap && !side ? fashionEdge(d.fashion.edge, x0, hemY-3, 20) + fashionEdge(d.fashion.edge, x1-20, hemY-3, 20)
      : fashionEdge(d.fashion.edge, x0+4, hemY-3, x1-x0-8);
    layers.push(front ? clipWrap(clip + '_trim', front.contour, trim) : trim);
    if (view === 'front') layers.push(fashionOrnament(d.fashion, d.fashion.ornament===2 && !gap ? 160 : 175, 234));
  }
  return head.join('') + layers.join('');
}

// ───────────────────── 背带 / 胸兜（背带裤、背带裙） ─────────────────────

/**
 * 内搭衬衫 + 背带 + 胸兜。正面是胸兜和两条背带，背面是交叉背带和后口袋，侧面是包住身体的侧片。
 * pocket：胸兜上的口袋（爱心 / 方袋 / 小火车徽章 / 花朵徽章）。
 */
export function strapsBibArt(
  inner: GarmentDesign,
  innerColors: GarmentColors,
  c: GarmentColors,
  view: GarmentView,
  uid: string,
  opts: { heart?: boolean; badge?: 'flower' | 'train' | 'none'; waistY?: number; innerHemY?: number } = {},
): string {
  const ink = garmentInk(c);
  const side = isSideView(view);
  const waistY = opts.waistY ?? 272;
  const chest = Math.min(224, waistY - 30);
  const bibBottom = waistY + 3;
  const out: string[] = [torsoArt({ ...inner, pattern: 'none', print: 'none', pocket: 'none', closure: 'none', hem: 'flat', extras: [] }, innerColors, view, uid, { hemY: opts.innerHemY ?? waistY + 8 })];
  const strap = (x1: number, y1: number, x2: number, y2: number): string => {
    const line = `M${f1(x1)} ${f1(y1)} L${f1(x2)} ${f1(y2)}`;
    return `<path d="${line}" stroke="${ink}" stroke-width="8.4" stroke-linecap="round"/><path d="${line}" stroke="${c.primary}" stroke-width="6" stroke-linecap="round"/>`;
  };
  const button = (x: number, y: number): string => `<rect x="${x - 5}" y="${y - 10}" width="10" height="5.4" rx="1.2" stroke="${GOLD_DARK}" stroke-width="1.15" fill="none"/><circle cx="${f1(x)}" cy="${f1(y)}" r="3.1" fill="${GOLD}" stroke="${GOLD_DARK}" stroke-width="1"/>`;
  const band = side
    ? `<path d="M130 ${f1(waistY)} L186 ${f1(waistY)} L188 ${f1(waistY + 13)} Q158 ${f1(waistY + 19)} 128 ${f1(waistY + 13)} Z" fill="${c.primary}" stroke="${ink}" stroke-width="2"/>`
    : `<path d="M126 ${f1(waistY)} Q160 ${f1(waistY + 4)} 194 ${f1(waistY)} L189 ${f1(waistY + 10)} Q160 ${f1(waistY + 15)} 131 ${f1(waistY + 10)} Z" fill="${c.primary}" stroke="${ink}" stroke-width="2"/>`;

  const crease = `<path d="M137 ${chest + 18} Q145 ${waistY - 2} 187 ${waistY - 3} L132 ${waistY - 2}Z" fill="${ink}" opacity=".13"/>`;
  const topstitch = `<path d="M141 ${chest + 7} Q160 ${chest + 5} 179 ${chest + 7} M136 ${waistY + 4} Q160 ${waistY + 8} 184 ${waistY + 4}" stroke="${WHITE}" opacity=".48" stroke-width="1.15" stroke-dasharray="2 2" fill="none"/>`;
  if (view === 'back') {
    out.push(band, strap(146, 198, 174, waistY + 2), strap(174, 198, 146, waistY + 2));
    out.push(`<rect x="146" y="${Math.min(234, waistY - 21)}" width="28" height="18" rx="4" fill="${c.shade}" opacity=".4" stroke="${c.shade}" stroke-width="1.2"/>`);
    return out.join('');
  }
  if (side) {
    out.push(
      `<path d="M134 ${chest} Q160 ${chest - 7} 186 ${chest} L189 ${bibBottom} Q158 ${bibBottom + 6} 131 ${bibBottom} Z" fill="${c.primary}" stroke="${ink}" stroke-width="2" stroke-linejoin="round"/>`,
      crease,
      strap(151, 198, 151, chest + 4),
      button(151, chest + 6),
      band,
      `<rect x="166" y="${Math.min(chest + 18, waistY - 15)}" width="16" height="14" rx="3" fill="${c.shade}" fill-opacity=".26" stroke="${ink}" stroke-width="1.1"/>`,
    );
    return out.join('');
  }
  const pocket = opts.heart
    ? `${heartMark(160, chest + 16, 7, c.shade, WHITE)}`
    : `<path d="M147 237H173V251Q160 261 147 251Z" fill="${c.shade}" fill-opacity=".16" stroke="${ink}" stroke-width="1.2"/>
      <path d="M150 240H170V249Q160 257 150 249Z" fill="none" stroke="${ink}" stroke-width="1" stroke-dasharray="2 1.6" opacity=".65"/>`;
  const badge = opts.badge === 'flower' ? flowerMark(160, 262, 5.5, c.trim, GOLD) : opts.badge === 'train' ? `<rect x="149" y="257" width="22" height="12" rx="3" fill="${c.trim}" stroke="${c.shade}" stroke-width="1.1"/><circle cx="154" cy="269" r="2.2" fill="${c.shade}"/><circle cx="166" cy="269" r="2.2" fill="${c.shade}"/>` : '';
  out.push(
    strap(146, 198, 146, chest + 2),
    strap(174, 198, 174, chest + 2),
    `<path d="M139 ${chest} Q160 ${chest - 2} 181 ${chest} Q182 ${waistY - 12} 193 ${bibBottom} H127 Q138 ${waistY - 12} 139 ${chest}Z" fill="${c.primary}" stroke="${ink}" stroke-width="2" stroke-linejoin="round"/>`,
    crease,
    band,
    topstitch,
    `<path d="M138 ${waistY + 1}v10M182 ${waistY + 1}v10" stroke="${ink}" stroke-width="4.8" stroke-linecap="round"/>
     <path d="M138 ${waistY + 1}v10M182 ${waistY + 1}v10" stroke="${c.primary}" stroke-width="2.8" stroke-linecap="round"/>`,
    button(146, chest + 4),
    button(174, chest + 4),
    pocket,
    badge,
  );
  return out.join('');
}

// ───────────────────── 斗篷 ─────────────────────

/** 星星斗篷：正面两个领扣，背面一颗大星星；不占手臂（袖子留给内搭上衣） */
export function capeArt(c: GarmentColors, view: GarmentView): string {
  const ink = garmentInk(c);
  const side = isSideView(view);
  if (view === 'back') {
    return `<path d="M128 197 L192 197 L222 304 Q160 318 98 304 Z" fill="${c.primary}" stroke="${ink}" stroke-width="2.2" stroke-linejoin="round"/><path d="M130 230 L190 230 M124 266 L196 266" stroke="${c.accent}" stroke-width="2" opacity=".75" fill="none"/>${starMark(160, 254, 15, c.trim, WHITE)}`;
  }
  const body = side
    ? `<path d="M134 197 L184 197 L206 300 Q158 314 112 300 Z" fill="${c.primary}" stroke="${ink}" stroke-width="2.2" stroke-linejoin="round"/><path d="M136 228 L180 228 M132 260 L178 260" stroke="${c.accent}" stroke-width="2" opacity=".75" fill="none"/>`
    : `<path d="M130 197 L190 197 L216 302 Q160 316 104 302 Z" fill="${c.primary}" stroke="${ink}" stroke-width="2.2" stroke-linejoin="round"/><path d="M128 232 L192 232 M122 268 L198 268" stroke="${c.accent}" stroke-width="2" opacity=".75" fill="none"/>`;
  return `${body}<path d="M146 203 L174 203" stroke="${GOLD}" stroke-width="2"/><circle cx="146" cy="203" r="3.4" fill="${GOLD}" stroke="${GOLD_DARK}" stroke-width="1"/><circle cx="174" cy="203" r="3.4" fill="${GOLD}" stroke="${GOLD_DARK}" stroke-width="1"/>`;
}

// ───────────────────── 裙摆 ─────────────────────

/** 裙摆顶端 y：连衣裙 236（接上衣身），半身裙 272（腰） */
const SKIRT_TOP_OF = { dress: 236, bottom: 272 } as const;

/** 裙长 → 站姿下摆 y */
export function skirtHemYOf(skirt: SkirtStyle, len: SkirtLength): number {
  if (skirt === 'ball' || skirt === 'train') return len === 'floor' ? 362 : 354;
  if (len === 'floor') return 360;
  if (len === 'long') return 352;
  if (len === 'knee') return 336;
  return skirt === 'circle' ? 338 : 334;
}

/** 裙型 → 顶部 / 下摆半宽（正 / 背面视角；侧面在路径里再收窄） */
export function skirtWidthsOf(skirt: SkirtStyle, len: SkirtLength): { top: number; hem: number } {
  switch (skirt) {
    case 'circle':
      return { top: 28, hem: 62 };
    case 'ball':
      return { top: 28, hem: 78 };
    case 'train':
      return { top: 28, hem: 80 };
    case 'petal':
      return { top: 28, hem: 50 };
    case 'pouf':
      return { top: 30, hem: 50 };
    case 'tulle':
      return { top: 28, hem: len === 'long' ? 66 : 54 };
    case 'tier':
    case 'ruffle':
      return { top: 30, hem: 54 };
    case 'kilt':
      return { top: 34, hem: 48 };
    case 'pleat':
      return { top: 34, hem: len === 'mini' ? 44 : 52 };
    case 'pinafore':
      return { top: 30, hem: 50 };
    default:
      return { top: 30, hem: len === 'mini' ? 50 : 66 };
  }
}

/** 一个视角里的裙摆几何：顶 / 下摆 y，顶 / 下摆半宽 */
export interface SkirtGeo {
  readonly topY: number;
  readonly hemY: number;
  readonly top: number;
  readonly hem: number;
  readonly belly: number;
}

function skirtGeo(skirt: SkirtStyle, len: SkirtLength, view: GarmentView, topY: number, seated: boolean, belly = 10): SkirtGeo {
  const w = skirtWidthsOf(skirt, len);
  const side = isSideView(view);
  return {
    topY,
    hemY: seated ? Math.min(skirtHemYOf(skirt, len), topY + 84) : skirtHemYOf(skirt, len),
    top: side ? w.top * 0.82 : w.top,
    hem: (side ? w.hem * 0.78 : w.hem) * (seated ? 1.14 : 1),
    belly: seated ? belly * 0.6 : belly,
  };
}

/** 梯形裙片：顶边平、两侧外扩、下沿一条弧 */
function skirtPath(g: SkirtGeo, cx = 160): string {
  return `M${f1(cx - g.top)} ${f1(g.topY)} L${f1(cx + g.top)} ${f1(g.topY)} L${f1(cx + g.hem)} ${f1(g.hemY)} Q${f1(cx)} ${f1(g.hemY + g.belly)} ${f1(cx - g.hem)} ${f1(g.hemY)} Z`;
}

/** 一层裙片，下沿是 waves 个朝下的圆弧（荷叶边） */
function rufflePath(g: SkirtGeo, waves: number, cx = 160): string {
  const step = (g.hem * 2) / waves;
  let bottom = '';
  for (let i = 0; i < waves; i += 1) {
    const x0 = cx + g.hem - i * step;
    bottom += ` A${f1(step / 2)} ${f1(Math.min(6, step * 0.3))} 0 0 1 ${f1(x0 - step)} ${f1(g.hemY)}`;
  }
  return `M${f1(cx - g.top)} ${f1(g.topY)} L${f1(cx + g.top)} ${f1(g.topY)} L${f1(cx + g.hem)} ${f1(g.hemY)}${bottom} Z`;
}

/** 一层裙片，下沿上下起伏（波浪层） */
function wavePath(g: SkirtGeo, waves: number, cx = 160): string {
  const step = (g.hem * 2) / waves;
  let bottom = '';
  for (let i = 0; i < waves; i += 1) {
    const x0 = cx + g.hem - i * step;
    const lift = i % 2 === 0 ? 7 : -3;
    bottom += ` Q${f1(x0 - step / 2)} ${f1(g.hemY + lift)} ${f1(x0 - step)} ${f1(g.hemY)}`;
  }
  return `M${f1(cx - g.top)} ${f1(g.topY)} L${f1(cx + g.top)} ${f1(g.topY)} L${f1(cx + g.hem)} ${f1(g.hemY)}${bottom} Z`;
}

/** 共用褶顶与褶底坐标，墨线与明暗色块随裙宽、坐姿和朝向一起收放。 */
function pleatLines(g: SkirtGeo, c: GarmentColors, side: boolean, plaid: boolean): string {
  const ink = garmentInk(c);
  const n = side ? 5 : 7;
  const atFold = (i: number, top = false): string => {
    const t = i * 2 / n - 1;
    const y = top ? g.topY : g.hemY + (1 - t * t) * g.belly / 2;
    return `${f1(160 + t * (top ? g.top : g.hem))} ${f1(y)}`;
  };
  let rim = `M${atFold(0, true)} L${atFold(n, true)} L${atFold(n)}`;
  let grooves = '', shadow = '', gleam = '', warp = '';
  for (let i = n - 1; i >= 0; i--) {
    rim += ` Q${atFold(i + .46)} ${atFold(i + .12)} l-1 -2 L${atFold(i)}`;
    if (i > 0) grooves += `M${atFold(i, true)}L${atFold(i)}`;
    shadow += `M${atFold(i, true)} L${atFold(i + .23, true)} L${atFold(i + .32)} L${atFold(i)}Z`;
    gleam += `M${atFold(i + .48, true)} L${atFold(i + .74, true)} L${atFold(i + .8)} L${atFold(i + .42)}Z`;
    if (plaid) warp += `M${atFold(i + .7, true)} L${atFold(i + .7)}`;
  }
  const weft = [.22,.49,.76,.95].map(t => {
    const w = g.top + (g.hem - g.top) * t, y = g.topY + (g.hemY - g.topY) * t;
    return `M${f1(161 - w)} ${f1(y)} Q160 ${f1(y + t * g.belly)} ${f1(159 + w)} ${f1(y)}`;
  }).join('');
  const grid = plaid ? `<path d="${warp}${weft}" stroke="${c.accent}" stroke-width="4.8" fill="none" opacity=".65"/>
    <path d="${warp}${weft}" stroke="${ink}" stroke-width="1" fill="none" opacity=".52"/>` : '';
  return bodyFill(rim + 'Z', c.primary, ink) + grid +
    `<path d="${shadow}" fill="${ink}" opacity=".24"/><path d="${gleam}" fill="${WHITE}" opacity=".21"/>
    <path d="${grooves}" stroke="${ink}" opacity=".52" fill="none" stroke-width="1.15"/>`;
}

/** 舞会礼裙的公主缝、领口和束腰，沿用裙身的配色与衣身下摆。 */
function ballBodice(c: GarmentColors, view: GarmentView, y: number): string {
  const side = isSideView(view);
  const x = side ? 174 : 160;
  const ink = garmentInk(c);
  const half = side ? 25 : 30;
  const neck = side ? 'M158 202 Q176 214 187 201' : 'M132 202 Q160 215 188 202';
  const belt = `M${160 - half} ${y - 6}Q160 ${y - 1} ${160 + half} ${y - 6} V${y + 3}Q160 ${y + 8} ${160 - half} ${y + 3}Z`;
  return `<path d="M${156 - half} 207 Q${170 - half} 220 ${173 - half} ${y - 5} L${161 - half} ${y - 5}Z
    M${164 + half} 207 Q${150 + half} 220 ${147 + half} ${y - 5} L${159 + half} ${y - 5}Z" fill="${ink}" opacity=".18"/>
    ${contactShadow(neck + ` q-${side ? 12 : 28} 22 -${side ? 29 : 56} 1Z`, ink, 1)}
    <path d="${neck}" fill="none" stroke="${ink}" stroke-width="5.2" stroke-linecap="round"/>
    <path d="${neck}" fill="none" stroke="${c.accent}" stroke-width="2.8" stroke-linecap="round"/>
    ${view === 'back' ? '' : heartMark(x, 214, 5, c.trim, ink)}
    ${contactShadow(belt, ink, 3)}${bodyFill(belt, mixGarmentHex(c.primary, WHITE, .23), ink, 1.25)}`;
}

/** 蓬裙的侧缝、折光和蕾丝均收在轮廓内，坐姿按可用高度缩短。 */
function ballSkirt(g: SkirtGeo, c: GarmentColors, paint: string, side: boolean, custom: boolean): string {
  const ink = garmentInk(c);
  const y = g.topY, h = g.hemY - y, w = g.hem;
  const shell = `M${f1(160 - g.top)} ${y} H${f1(160 + g.top)}
    Q${f1(160 + w - 7)} ${f1(y + .37*h)} ${f1(160 + w)} ${g.hemY}
    Q160 ${g.hemY + g.belly + 2} ${f1(160 - w)} ${g.hemY}
    Q${f1(160 - w + 7)} ${f1(y + .37*h)} ${f1(160 - g.top)} ${y}Z`;
  const folds = [-1, 1].map(sign => {
    const x = (k: number) => f1(160 + sign * k * w);
    return `M${x(.15)} ${y + 6} Q${x(.5)} ${f1(y + h * .53)} ${x(.69)} ${g.hemY + 2}
      Q${x(.54)} ${g.hemY + 4} ${x(.46)} ${g.hemY + 4} Q${x(.43)} ${f1(y + h * .5)} ${x(.15)} ${y + 6}Z`;
  }).join('');
  // 腰头细褶向下散开，衣摆保持大块柔和亮面。
  const gathers = [-1, 1].map(sign => {
    const x = (k: number) => f1(160 + sign * k * g.top);
    return `M${x(.69)} ${y + 4} L${x(.92)} ${y + 4} Q${x(1.21)} ${f1(y + .18*h)} ${x(1.34)} ${f1(y + .37*h)}Z
      M${x(.25)} ${y + 4} H${x(.39)} L${x(.55)} ${f1(y + .25*h)}Z`;
  }).join('');
  const base = bodyFill(shell, paint, ink) + `<path d="${folds}${gathers}" fill="${ink}" opacity=".17"/>`;
  if (custom) return base;
  const n = side ? 10 : 14;
  let lace = `M${f1(160 - w + 4)} ${g.hemY - 15}`;
  let lining = `M${f1(160 - w + 2)} ${g.hemY - 6}`;
  for (let i = 1; i <= n; i++) {
    const t = 2 * i / n - 1;
    const rise = f1((4 / n) * (1 / n - t) * 6);
    lace += ` q${f1((w - 4) / n)} 6 ${f1(2 * (w - 4) / n)} ${rise}`;
    lining += ` q${f1((w - 2) / n)} 8 ${f1(2 * (w - 2) / n)} ${rise}`;
  }
  const stars = (side ? [-.4, .18, -.09, .53] : [-.51, -.16, .26, .53, .08]).map((x, i) =>
    starMark(160 + x * w, y + h * [.65, .41, .58, .75, .79][i], i % 2 ? 3.8 : 5.2, c.trim, WHITE)).join('');
  return base + `<path d="${lining}" fill="none" stroke="${WHITE}" stroke-width="3.5" opacity=".85"/>
    <path d="${lace}" fill="none" stroke="${WHITE}" stroke-width="1.7" opacity=".95"/>` +
    waveHemLine({ ...g, hemY: g.hemY - 2 }, WHITE) + stars;
}

export interface SkirtArt {
  readonly defs: string;
  readonly skirt: string;
  readonly bodice: string;
}

/**
 * 裙摆（半裙或连衣裙）：带 rig-skirt 枢轴，随步态轻摆；坐姿换成摊在腿上的轮廓。
 * 返回 bodice（连衣裙上身；半身裙为空）供调用方放到躯干层。
 */
export function skirtArt(
  d: GarmentDesign,
  c: GarmentColors,
  view: GarmentView,
  uid: string,
  opts: { withBodice?: boolean; seated?: boolean } = {},
): SkirtArt {
  const withBodice = opts.withBodice ?? d.slot === 'dress';
  const seated = Boolean(opts.seated);
  const side = isSideView(view);
  const topY = SKIRT_TOP_OF[withBodice ? 'dress' : 'bottom'];
  const g = skirtGeo(d.skirt, d.skirtLen, view, topY, seated);
  const has = (e: GarmentExtra): boolean => d.extras.includes(e);
  const parts: string[] = [];
  let defs = '';
  const waistY = topY;
  const ink = garmentInk(c);
  const fill = (path: string, color: string, width = 2.2, extra = '') => bodyFill(path, color, ink, width, extra);

  switch (d.skirt) {
    case 'kilt':
    case 'pleat': {
      parts.push(pleatLines(g, c, side, d.skirt === 'kilt'));
      if (has('sport_lines')) parts.push(waveHemLine(g, c.accent), waveHemLine({ ...g, hemY: g.hemY + 4 }, c.accent));
      if (has('kilt_pin')) parts.push(`<circle cx="${side ? 177 : 185}" cy="${topY + 13}" r="3.4" fill="${c.trim}" stroke="${ink}" stroke-width="1.2"/>`);
      break;
    }
    case 'tier':
    case 'ruffle': {
      const cols = d.skirt === 'tier' ? [c.primary, c.accent, c.trim, c.shade] : [c.primary, c.accent, c.primary];
      const count = cols.length;
      const step = (g.hemY - topY) / count;
      // 从内到外画整片，波浪边的阴影始终落在下一层衣料上。
      for (let i = count - 1; i >= 0; i--) {
        const hem = g.top + ((g.hem - g.top) * (i + 1)) / count;
        const layer: SkirtGeo = { ...g, hemY: topY + step * (i + 1), hem };
        const path = d.skirt === 'tier' ? wavePath(layer, side ? 4 : 6) : rufflePath(layer, side ? 4 : 6);
        if (i < count - 1) parts.push(contactShadow(path, ink));
        parts.push(fill(path, cols[i]));
      }
      if (has('waist_ribbon')) {
        parts.push(bowMark(side ? 150 : 160, topY + 4, 18, c.shade, WHITE, c.trim));
      }
      break;
    }
    case 'ball': {
      const gid = `gown_${uid}_${view}`;
      if (!d.fashion) defs = `<linearGradient id="${gid}" x1="0" y1=".1" x2="1" y2=".3"><stop stop-color="${mixGarmentHex(c.primary, c.shade, .36)}"/><stop offset=".46" stop-color="${mixGarmentHex(c.primary, c.accent, .46)}"/><stop offset="1" stop-color="${c.primary}"/></linearGradient>`;
      parts.push(ballSkirt(g, c, d.fashion ? c.primary : `url(#${gid})`, side, Boolean(d.fashion)));
      break;
    }
    case 'train': {
      const gid = `comet_${uid}_${view}`;
      defs = `<linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${c.shade}"/><stop offset="55%" stop-color="${c.primary}"/><stop offset="100%" stop-color="${c.accent}"/></linearGradient>`;
      if (view === 'back') {
        const train = `M${f1(160 - g.top)} ${f1(topY)} L${f1(160 + g.top)} ${f1(topY)} L${f1(160 + g.hem + 10)} 340 Q${f1(160 + g.hem + 26)} 366 ${f1(160 + 34)} 366 Q160 374 ${f1(160 - 34)} 366 Q${f1(160 - g.hem - 26)} 366 ${f1(160 - g.hem - 10)} 340 Z`;
        parts.push(fill(train, `url(#${gid})`));
      } else if (side) {
        const trail = `M${f1(160 - g.top)} ${topY} H${f1(160 + g.top)}
          Q${f1(160 + g.hem)} ${g.hemY - 32} ${f1(160 + g.hem)} ${g.hemY}
          Q160 ${g.hemY + 10} ${f1(160 - g.hem - 16)} ${g.hemY + 12}
          Q${f1(160 - g.hem - 22)} ${g.hemY + 9} ${f1(160 - g.hem - 10)} ${g.hemY - 1}
          Q${f1(160 - g.top - 20)} ${g.hemY - 38} ${f1(160 - g.top)} ${topY}Z`;
        parts.push(fill(trail, `url(#${gid})`));
      } else {
        parts.push(fill(skirtPath(g), `url(#${gid})`));
      }
      parts.push(`<path d="M${side ? 150 : 146} ${f1(topY + 40)} Q${side ? 136 : 128} ${f1(topY + 62)} ${side ? 146 : 140} ${f1(topY + 86)} Q${side ? 152 : 150} ${f1(topY + 104)} ${side ? 168 : 172} ${f1(topY + 108)}" fill="none" stroke="${c.trim}" stroke-width="2.4" stroke-linecap="round" opacity=".9"/>${starMark(side ? 148 : 142, topY + 84, 5, c.trim, WHITE)}${starMark(side ? 170 : 176, topY + 112, 3.6, WHITE, c.trim)}`);
      break;
    }
    case 'petal': {
      parts.push(fill(skirtPath(g), c.primary));
      const h = g.hemY - topY;
      // 花瓣从腰头向外散开，末端始终收在裙子的下沿。
      const count = side ? 3 : 5;
      for (let i = 0; i < count; i++) {
        const t = (i + .5) * 2 / count - 1;
        const x = 160 + t * g.top, end = 160 + t * g.hem;
        const w = 1.4 * g.hem / count, bottom = g.hemY - Math.abs(t) * h * .17;
        const path = `M${f1(x - w * .6)} ${topY} H${f1(x + w * .6)}
          C${f1(x + w)} ${f1(topY + h * .32)} ${f1(end + w)} ${f1(bottom - .28 * h)} ${f1(end)} ${f1(bottom)}
          C${f1(end - w)} ${f1(bottom - .28 * h)} ${f1(x - w)} ${f1(topY + h * .32)} ${f1(x - w * .6)} ${topY}Z`;
        parts.push(contactShadow(path, ink), fill(path, i % 2 ? c.primary : c.accent, 1.6));
      }
      parts.push([146, 160, 174].map((x) => flowerMark(side ? x - 4 : x, topY + 3, 5, c.trim, c.shade)).join(''));
      break;
    }
    case 'pouf':
    case 'tulle': {
      const puff = d.skirt === 'pouf';
      const outer = { ...g, hem: g.hem + (puff ? 0 : 6), belly: puff ? 20 : g.belly };
      const top = topY + 8;
      const y = outer.hemY;
      const w = outer.hem;
      const path = `M${f1(160 - g.top)} ${topY}H${f1(160 + g.top)}
        C${f1(160 + w)} ${top + 24} ${f1(160 + w + 4)} ${y - 16} ${f1(160 + w)} ${y}
        Q160 ${y + outer.belly} ${f1(160 - w)} ${y}
        C${f1(156 - w)} ${y - 16} ${f1(160 - w)} ${top + 24} ${f1(160 - g.top)} ${topY}Z`;
      parts.push(fill(path, c.primary), fill(path, c.accent, 0, ' opacity=".34"'));
      const flounce = wavePath({ ...outer, hemY: y - 12, top: g.top - 2, hem: w - 4 }, side ? 5 : 7);
      parts.push(contactShadow(flounce, ink), fill(flounce, c.primary, 1.45));
      if (has('lace')) parts.push(laceHem(outer, view));
      break;
    }
    case 'pinafore': {
      parts.push(fill(skirtPath(g), c.primary));
      const seam = side ? `M152 ${f1(topY + 8)} L146 ${f1(g.hemY - 4)} M174 ${f1(topY + 8)} L178 ${f1(g.hemY - 4)}` : `M142 ${f1(topY + 8)} L134 ${f1(g.hemY - 4)} M178 ${f1(topY + 8)} L186 ${f1(g.hemY - 4)}`;
      parts.push(`<path d="${seam}" stroke="${c.accent}" stroke-width="1.2" stroke-dasharray="3 2.4" fill="none" opacity=".9"/>`);
      break;
    }
    case 'circle': {
      parts.push(fill(skirtPath(g), c.primary));
      parts.push(waveHemLine(g, c.accent));
      parts.push(side ? sunflowerMark(152, topY + 2, 7) : [146, 160, 174].map((x) => sunflowerMark(x, topY + 3, x === 160 ? 8 : 6)).join(''));
      break;
    }
    default: {
      parts.push(fill(skirtPath(g), c.primary));
      if (has('lace')) parts.push(laceHem(g, view));
      break;
    }
  }

  if (withBodice || d.skirt === 'pouf' || d.skirt === 'petal') {
    parts.push(contactShadow(`M${f1(160 - g.top)} ${topY} h${f1(g.top * 2)} l4 9 Q160 ${topY + 18} ${f1(156 - g.top)} ${topY + 9}Z`, ink));
  }
  if (has('ribbon')) {
    const y1 = topY + (g.hemY - topY) * 0.5;
    parts.push(`<path d="M${f1(160 - (g.top + g.hem) / 2)} ${f1(y1)} Q160 ${f1(y1 + 8)} ${f1(160 + (g.top + g.hem) / 2)} ${f1(y1)}" fill="none" stroke="${c.trim}" stroke-width="3"/>${bowMark(side ? 150 : 146, y1 + 2, 14, c.trim, WHITE, c.shade)}`);
  }
  if (has('constellation')) {
    const points = [[-.46,.42],[-.26,.62],[-.38,.75],[-.2,.81]].map(([x, t]) =>
      [160 + x * g.hem, topY + t * (g.hemY - topY)]);
    parts.push(`<path d="${points.map(([x,y], i) => `${i ? 'L' : 'M'}${f1(x)} ${f1(y)}`).join(' ')}" fill="none" stroke="${WHITE}" stroke-width="1" opacity=".7"/>${points.map(([x,y]) => starMark(x, y, 2.6, WHITE)).join('')}`);
  }
  if (has('sash')) {
    parts.push(`<path d="M${side ? 134 : 130} ${f1(topY - 3)} Q160 ${f1(topY + 3)} ${side ? 186 : 190} ${f1(topY - 3)} L${side ? 186 : 190} ${f1(topY + 8)} Q160 ${f1(topY + 14)} ${side ? 134 : 130} ${f1(topY + 8)} Z" fill="${c.accent}" stroke="${ink}" stroke-width="1.2"/>`);
  }
  if (has('bow_side')) parts.push(bowMark(side ? 152 : 142, topY + 4, 20, c.shade, WHITE, c.trim));
  if (has('waist_bow_back')) {
    if (view === 'back') {
      parts.push(`<path d="M152 ${f1(topY + 6)} L142 ${f1(topY + 34)} L156 ${f1(topY + 30)} Z M168 ${f1(topY + 6)} L178 ${f1(topY + 34)} L164 ${f1(topY + 30)} Z" fill="${c.trim}" stroke="${ink}" stroke-width="1.2" stroke-linejoin="round"/>${bowMark(160, topY + 6, 40, c.trim, WHITE, c.shade)}`);
    } else {
      parts.push(`<path d="M${side ? 134 : 130} ${f1(topY - 2)} Q160 ${f1(topY + 4)} ${side ? 186 : 190} ${f1(topY - 2)}" fill="none" stroke="${c.trim}" stroke-width="4" stroke-linecap="round"/>`);
    }
  }
  if (has('flower_belt')) parts.push((side ? [148, 160] : [140, 160, 180]).map((x) => flowerMark(x, topY + 2, 5.5, c.trim, c.shade)).join(''));

  // 半身裙的独立腰带
  if (!withBodice) {
    const band = `<rect x="${f1(160 - g.top - 2)}" y="${f1(topY - 6)}" width="${f1(g.top * 2 + 4)}" height="10" rx="4" fill="${c.shade}" stroke="${ink}" stroke-width="1.2"/>`;
    parts.push(band);
  }

  if (d.fashion) {
    const width = g.hem - (d.skirt === 'pouf' ? 9 : 5);
    parts.push(fashionEdge(d.fashion.edge, 160-width, g.hemY-4, width*2, d.skirt === 'pouf' ? 8 : 4));
    if (!withBodice && view === 'front') parts.push(fashionOrnament(d.fashion, d.fashion.ornament === 2 ? 160 : 146, topY + 14));
  }
  const skirt = `<g class="rig-skirt" data-pivot="160,${f1(waistY)}">${parts.join('')}</g>`;
  if (!withBodice) return { defs, skirt, bodice: '' };

  // 连衣裙上身：接在裙摆上方的衣身；背带裙是「内搭衬衫 + 背带胸兜」
  if (d.skirt === 'pinafore') {
    return {
      defs,
      skirt,
      bodice: strapsBibArt({ ...d, sleeve: 'short', neck: 'round', pattern: 'none' }, { ...c, primary: c.accent, accent: c.primary }, c, view, uid, { heart: has('heart_pocket'), waistY: topY + 2, innerHemY: topY + 10 }),
    };
  }
  // The dress overlaps its own skirt at the waist. Attach the trim above that seam but under any coat.
  const trim = d.fashion && view === 'front'
    ? fashionOrnament(d.fashion, 160, d.fashion.ornament === 2 ? topY - 10 : topY + 7)
    : '';
  return { defs, skirt, bodice: torsoArt(d, c, view, uid, { hemY: topY + 8 }) + trim };
}

/** 下沿一圈小圆珠（蕾丝边 / 云朵花边） */
function laceHem(g: SkirtGeo, view: GarmentView): string {
  const n: number = isSideView(view) ? 7 : 9;
  const r = 3.4;
  const dots: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const t = n === 1 ? 0.5 : i / (n - 1);
    const x = 160 - g.hem * 0.87 + g.hem * 1.74 * t;
    const y = g.hemY - 6 + g.belly * 0.39 * Math.sin(Math.PI * t);
    dots.push(`<circle cx="${f1(x)}" cy="${f1(y)}" r="${r}" fill="${WHITE}"/>`);
  }
  return dots.join('');
}

/** 离下摆一点距离的一条波浪线（运动裙的双线、圆摆裙的花边线） */
function waveHemLine(g: SkirtGeo, color: string): string {
  return `<path d="M${f1(160 - g.hem * 0.9)} ${f1(g.hemY - 8)} Q160 ${f1(g.hemY)} ${f1(160 + g.hem * 0.9)} ${f1(g.hemY - 8)}" fill="none" stroke="${color}" stroke-width="2" opacity=".85"/>`;
}

// ───────────────────── 戴在头上的部分（帽兜） ─────────────────────

/** 帽檐与内圈投影共用上沿。 */
function hoodBrow(view: GarmentView): string {
  return isSideView(view)
    ? 'M144 154 C141 116 159 88 184 91 Q208 94 210 138'
    : 'M102 154 C102 116 124 86 160 86 C196 86 218 116 218 154';
}

/** 帽兜的内沿同时作为刘海裁剪边界，侧脸由角色层负责镜像。 */
export function hoodOpening(view: GarmentView): string {
  return hoodBrow(view) + (isSideView(view)
    ? ' Q214 160 204 175 Q193 191 170 191 Q147 188 144 154 Z'
    : ' Q218 183 160 195 Q102 183 102 154 Z');
}

/** 耳根和背棘藏进帽身，后视图只露出耳背。 */
function hoodCrest(d: GarmentDesign, c: GarmentColors, view: GarmentView): string {
  const ink = garmentInk(c);
  if (d.neck === 'dino_hood') {
    // 沿帽顶弧线旋转，棘根只嵌入外檐，不穿过侧面的额头开口。
    return [118, 139, 160, 181, 202].map(x => {
      const y = 62 + (x - 160) ** 2 / 78;
      return bodyFill('M-11 7 Q0 -40 11 7Z', c.accent, ink, 1.6,
        ` transform="translate(${x} ${f1(y)}) rotate(${x - 160})"`);
    }).join('');
  }
  const ear = (x: number, tilt: number) => `<g transform="translate(${x} 81) rotate(${tilt})">
    ${bodyFill('M-11 2 C-21 -31 -15 -64 0 -64 C15 -64 19 -29 10 2 Z', c.primary, ink, 2)}
    ${view === 'back' ? '' : `<path d="M-6 0 C-12 -30 -9 -54 0 -54 C9 -54 10 -27 5 -1 Z" fill="${c.accent}" stroke="${ink}" stroke-width="1" opacity=".85"/>`}
  </g>`;
  return isSideView(view) ? ear(164, 6) + ear(132, -23) : ear(132, -24) + ear(188, 24);
}

/** 贴颊的帽口与刘海共用轮廓，帽身从下颌两侧收至领口。 */
export function headwearArt(d: GarmentDesign, c: GarmentColors, view: GarmentView): { front: string; back: string } {
  if (!raisedHood(d)) return { front: '', back: '' };
  const side = isSideView(view);
  const ink = garmentInk(c);
  const shell = side
    ? 'M94 146 C94 94 118 59 158 59 C201 60 221 97 221 142 Q221 186 175 203 C130 194 94 187 94 146Z'
    : 'M91 151 C93 104 109 59 160 59 C211 59 227 104 229 151 C231 185 189 187 160 205 C131 187 89 185 91 151Z';
  const shadow = hoodBrow(view) + (side
    ? ' Q202 101 184 99 C158 97 146 138 152 175 Q145 168 144 154Z'
    : ' C212 117 190 94 160 94 C130 94 108 117 102 154Z');
  const fold = side
    ? 'M96 146 Q101 179 159 189 L175 201 Q97 188 96 146Z'
    : 'M93 151 C99 177 128 183 160 202 C128 185 93 187 93 151Z M227 151 C221 177 192 183 160 202 C192 185 227 187 227 151Z';
  const lining = side
    ? 'M140 143 C140 115 155 85 185 87 Q146 89 140 143Z'
    : 'M99 148 C100 111 123 82 160 82 C197 82 220 111 221 148 C214 109 192 86 160 86 C128 86 106 109 99 148Z';
  const finish = `<path d="${fold}" fill="${ink}" opacity=".24"/>
    <path d="M101 120 C109 85 127 66 157 66" stroke="${WHITE}" stroke-width="3" stroke-linecap="round" fill="none" opacity=".43"/>`;
  const crest = hoodCrest(d, c, view);
  const cap = `<path d="${shell}${hoodOpening(view)}" fill-rule="evenodd" fill="${c.primary}" stroke="${ink}" stroke-width="2.2"/>
    <path d="${lining}" fill="${c.accent}" opacity=".9"/>
    <path d="${shadow}" fill="${ink}" opacity=".21"/>`;
  const seam = `<path d="M160 62 Q158 116 160 178 Q159 190 154 197 M160 178 Q161 190 166 197" fill="none" stroke="${ink}" stroke-width="1.1" opacity=".45"/>`;
  return { front: crest + cap + finish, back: crest + bodyFill(shell, c.primary, ink) + seam + finish };
}

// ───────────────────── 鞋 14 / 袜 6 的款式特征（手脚渲染器按这些出图） ─────────────────────

export type ShoeStyle =
  | 'canvas'
  | 'basketball'
  | 'star_high'
  | 'runner'
  | 'skate'
  | 'velcro'
  | 'mary_jane'
  | 'bow_flat'
  | 'sparkle_flat'
  | 'ankle_boot'
  | 'rainbow_boot'
  | 'sandal'
  | 'bear_slipper'
  | 'bunny_slipper';

export interface ShoeDesign {
  readonly geometryId: string;
  readonly slot: 'shoes';
  readonly garmentKind: 'shoes';
  /** 鞋帮高度（决定盖住小腿多少） */
  readonly en: string;
  readonly zh: string;
  readonly cut: ShoeCut;
  /** 鞋型（鞋带 / 魔术贴 / 扣带 / 厚底 …） */
  readonly style: ShoeStyle;
  readonly recommendedFor: readonly ('boy' | 'girl')[];
  readonly outfitTags: readonly OutfitTag[];
}

/** 5.10 鞋 14 */
const SHOE_ROWS: readonly Omit<ShoeDesign, 'en' | 'zh'>[] = [
  { geometryId: 'shoes_high_canvas', slot: 'shoes', garmentKind: 'shoes', cut: 'high', style: 'canvas', recommendedFor: ['boy', 'girl'], outfitTags: ['street', 'sport'] },
  { geometryId: 'shoes_high_basket', slot: 'shoes', garmentKind: 'shoes', cut: 'high', style: 'basketball', recommendedFor: ['boy', 'girl'], outfitTags: ['sport'] },
  { geometryId: 'shoes_high_star', slot: 'shoes', garmentKind: 'shoes', cut: 'high', style: 'star_high', recommendedFor: ['boy', 'girl'], outfitTags: ['street', 'party'] },
  { geometryId: 'shoes_low_runner', slot: 'shoes', garmentKind: 'shoes', cut: 'low', style: 'runner', recommendedFor: ['boy', 'girl'], outfitTags: ['sport'] },
  { geometryId: 'shoes_low_skate', slot: 'shoes', garmentKind: 'shoes', cut: 'low', style: 'skate', recommendedFor: ['boy', 'girl'], outfitTags: ['street'] },
  { geometryId: 'shoes_low_velcro', slot: 'shoes', garmentKind: 'shoes', cut: 'low', style: 'velcro', recommendedFor: ['boy', 'girl'], outfitTags: ['sport', 'everyday'] },
  { geometryId: 'shoes_mary_jane', slot: 'shoes', garmentKind: 'shoes', cut: 'low', style: 'mary_jane', recommendedFor: ['boy', 'girl'], outfitTags: ['school', 'party'] },
  { geometryId: 'shoes_bow_flat', slot: 'shoes', garmentKind: 'shoes', cut: 'low', style: 'bow_flat', recommendedFor: ['boy', 'girl'], outfitTags: ['party', 'princess'] },
  { geometryId: 'shoes_sparkle_flat', slot: 'shoes', garmentKind: 'shoes', cut: 'low', style: 'sparkle_flat', recommendedFor: ['boy', 'girl'], outfitTags: ['party', 'princess'] },
  { geometryId: 'shoes_ankle_boot', slot: 'shoes', garmentKind: 'shoes', cut: 'mid', style: 'ankle_boot', recommendedFor: ['boy', 'girl'], outfitTags: ['explorer', 'rainy'] },
  { geometryId: 'shoes_rainbow_boot', slot: 'shoes', garmentKind: 'shoes', cut: 'boot', style: 'rainbow_boot', recommendedFor: ['boy', 'girl'], outfitTags: ['rainy', 'rainbow'] },
  { geometryId: 'shoes_sport_sandal', slot: 'shoes', garmentKind: 'shoes', cut: 'open', style: 'sandal', recommendedFor: ['boy', 'girl'], outfitTags: ['sport', 'explorer'] },
  { geometryId: 'shoes_bear_slipper', slot: 'shoes', garmentKind: 'shoes', cut: 'open', style: 'bear_slipper', recommendedFor: ['boy', 'girl'], outfitTags: ['pajama'] },
  { geometryId: 'shoes_bunny_slipper', slot: 'shoes', garmentKind: 'shoes', cut: 'open', style: 'bunny_slipper', recommendedFor: ['boy', 'girl'], outfitTags: ['pajama'] },
];

/** 5.10 鞋 14（英文名 / 中文名见 NAMES） */
export const SHOE_DESIGNS: readonly ShoeDesign[] = SHOE_ROWS.map(named);

export type SockPattern = 'none' | 'confetti' | 'stripes' | 'ribbon' | 'star' | 'cloud';

export interface SockDesign {
  readonly geometryId: string;
  readonly slot: 'socks';
  readonly garmentKind: 'socks';
  readonly en: string;
  readonly zh: string;
  /** 袜筒高度（按腿段比例算袜筒长度） */
  readonly height: SockHeight;
  /** 袜筒 / 袜口上的图案 */
  readonly pattern: SockPattern;
  readonly recommendedFor: readonly ('boy' | 'girl')[];
  readonly outfitTags: readonly OutfitTag[];
}

/** 5.11 袜 6 个新增基础样式（不替换旧款） */
const SOCK_ROWS: readonly Omit<SockDesign, 'en' | 'zh'>[] = [
  { geometryId: 'socks_invisible', slot: 'socks', garmentKind: 'socks', height: 'no_show', pattern: 'none', recommendedFor: ['boy', 'girl'], outfitTags: ['sport', 'everyday'] },
  { geometryId: 'socks_ankle_confetti', slot: 'socks', garmentKind: 'socks', height: 'ankle', pattern: 'confetti', recommendedFor: ['boy', 'girl'], outfitTags: ['rainbow', 'everyday'] },
  { geometryId: 'socks_crew_stripes', slot: 'socks', garmentKind: 'socks', height: 'crew', pattern: 'stripes', recommendedFor: ['boy', 'girl'], outfitTags: ['sport', 'school'] },
  { geometryId: 'socks_knee_ribbon', slot: 'socks', garmentKind: 'socks', height: 'knee', pattern: 'ribbon', recommendedFor: ['boy', 'girl'], outfitTags: ['school', 'party'] },
  { geometryId: 'socks_over_knee_star', slot: 'socks', garmentKind: 'socks', height: 'over_knee', pattern: 'star', recommendedFor: ['boy', 'girl'], outfitTags: ['party', 'everyday'] },
  { geometryId: 'socks_tights_cloud', slot: 'socks', garmentKind: 'socks', height: 'tights', pattern: 'cloud', recommendedFor: ['boy', 'girl'], outfitTags: ['school', 'everyday'] },
];

/** 5.11 袜 6 个新增基础样式（不替换旧款；英文名 / 中文名见 NAMES） */
export const SOCK_DESIGNS: readonly SockDesign[] = SOCK_ROWS.map(named);

const SHOE_DESIGN_BY_ID: ReadonlyMap<string, ShoeDesign> = new Map(SHOE_DESIGNS.map((s) => [s.geometryId, s]));
const SOCK_DESIGN_BY_ID: ReadonlyMap<string, SockDesign> = new Map(SOCK_DESIGNS.map((s) => [s.geometryId, s]));

export function shoeDesignOf(geometryId: string | null | undefined): ShoeDesign | undefined {
  return geometryId ? SHOE_DESIGN_BY_ID.get(geometryId) : undefined;
}

export function sockDesignOf(geometryId: string | null | undefined): SockDesign | undefined {
  return geometryId ? SOCK_DESIGN_BY_ID.get(geometryId) : undefined;
}
