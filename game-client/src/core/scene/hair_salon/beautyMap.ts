/**
 * 52 号 §5 / R05：星光美容院（mapId = hair_salon，1440×900）的纯世界定义（src/core/，零 DOM 依赖）。
 *
 * - 统一 6 号物理地图（与小屋、小镇、超市、银行、公交公司共用同一人物尺度 viewH=360 与 MapDef/SceneRuntime 契约）；
 * - 7 大功能区：接待区、洗头护发区、发型设计区、收银区（北排），染发区、化妆美容区、休息等候区（南排），
 *   中间 y=360..540（宽 180）为全畅通公共走廊，左入口 (96,450)、右出口 (1344,450) 与小镇成对门户相连；
 * - 补充 #4（必做）：休息等候区内置宠物专属等候垫（pet_waiting_mat），玩家入座服务椅或进入打工模式时，
 *   随行宠物自动走到等候垫安静休息，离店或结束时恢复跟随，绝不遮挡工具/顾客热区；
 * - 室内 exposure = 'indoor'：室外雨雪雾不侵入室内，窗景只读外部天气。
 */
import type { FacingDir } from '../../types';
import type { SceneDef, SceneZoneDef } from '../contracts';
import type { CameraWorldBounds } from '../contracts';
import type { NavRect2D, Vec2 } from '../../home/roomNav';
import { build2DNavGrid, isPixelWalkable, type NavGrid } from '../../home/roomNav';
import { planApproachPath } from '../navigation/spatialAnchors';
import type { EntityAuditInstance, EntityBuildManifest } from '../entityAudit';
import { registryFromManifest } from '../entityAudit';
import type { EntityGeometryRegistry } from '../entityRegistry';
import type { ColliderPart, GeometryDef, GeometryShape, LocalAnchor, LocalAnchorKind } from '../navigation/entityGeometry';
import { PLAYER_FOOTPRINT } from '../movement/actorFootprints';
import type { ActorFootprint } from '../navigation/collision';
import { buildEntityNavGrid, type EntityNavGrid } from '../navigation/entityNav';
import type { BeautyZone } from '../../../../../shared/actor/appearance';

export const BEAUTY_WORLD_W = 1440;
export const BEAUTY_WORLD_H = 900;
/** 镜头垂直视野：与小屋 / 超市 / 银行 / 公交公司同一人物尺度 */
export const BEAUTY_VIEW_H = 360;
export const BEAUTY_CELL = 10;
export const BEAUTY_WALL_TOP_Y = 40;

export const BEAUTY_FLOOR = { x: 40, y: 40, w: 1360, h: 820 } as const;

export const BEAUTY_CAMERA_BOUNDS: CameraWorldBounds = {
  worldMinX: 0,
  worldMaxX: BEAUTY_WORLD_W,
  worldMinY: 0,
  worldMaxY: BEAUTY_WORLD_H,
  cameraAxes: 'xy',
  viewH: BEAUTY_VIEW_H,
  defaultViewW: 518,
  minViewW: 360,
  maxViewW: 780,
  minViewH: BEAUTY_VIEW_H,
  maxViewH: BEAUTY_VIEW_H,
};

export type BeautyZoneId = 'reception' | 'wash' | 'style' | 'checkout' | 'color' | 'makeup' | 'waiting_exit';

export type BeautyPropId =
  | 'reception_desk'
  | 'waiting_chair_1'
  | 'waiting_chair_2'
  | 'seat_wash'
  | 'tool_shower'
  | 'tool_shampoo'
  | 'tool_conditioner'
  | 'tool_towel'
  | 'tool_dryer'
  | 'tool_wash_comb'
  | 'mirror_style'
  | 'seat_style'
  | 'tool_scissors'
  | 'tool_style_comb'
  | 'tool_curler'
  | 'tool_clip_rack'
  | 'mirror_color'
  | 'seat_color'
  | 'tool_dye_bowl'
  | 'tool_dye_brush'
  | 'mirror_makeup'
  | 'seat_makeup'
  | 'tool_lipstick'
  | 'tool_blush'
  | 'tool_eyeshadow'
  | 'tool_eye_color'
  | 'checkout_counter'
  | 'cash_tray'
  | 'waiting_bench'
  | 'pet_waiting_mat'
  | 'coat_rack'
  | 'entry_door'
  | 'exit_door';

export interface BeautyPropDef {
  readonly id: BeautyPropId;
  readonly zone: BeautyZoneId;
  readonly kind: 'desk' | 'seat' | 'mirror' | 'tool' | 'counter' | 'bench' | 'pet_mat' | 'rack' | 'door';
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly en: string;
  readonly zh: string;
  readonly icon: string;
  /** 顾客/玩家站位（脚点） */
  readonly customerStand?: Vec2;
  /** 员工操作站位（脚点） */
  readonly staffStand?: Vec2;
  /** 落座脚点（服务椅/长椅/宠物垫） */
  readonly sitPoint?: Vec2;
  /** 碰撞矩形；空数组表示可踩/台面小件不挡寻路 */
  readonly solid?: readonly NavRect2D[];
  /** 关联服务区域（工具与服务椅用） */
  readonly serviceZone?: BeautyZone;
}

export const BEAUTY_PROPS: readonly BeautyPropDef[] = [
  // ── 1. 接待区 (40,40–300,340) ──
  {
    id: 'reception_desk', zone: 'reception', kind: 'desk', x: 100, y: 100, w: 120, h: 60,
    en: 'Reception Desk', zh: '接待台', icon: '🛎️',
    customerStand: { x: 145, y: 315 }, staffStand: { x: 230, y: 315 },
    solid: [{ id: 'reception_desk', x: 100, y: 100, width: 120, height: 60 }],
  },
  {
    id: 'waiting_chair_1', zone: 'reception', kind: 'bench', x: 60, y: 240, w: 50, h: 40,
    en: 'Waiting Chair', zh: '等候椅', icon: '🪑',
    customerStand: { x: 85, y: 300 }, sitPoint: { x: 85, y: 268 },
    solid: [{ id: 'waiting_chair_1', x: 60, y: 240, width: 50, height: 22 }],
  },
  {
    id: 'waiting_chair_2', zone: 'reception', kind: 'bench', x: 175, y: 240, w: 50, h: 40,
    en: 'Waiting Chair', zh: '等候椅', icon: '🪑',
    customerStand: { x: 200, y: 300 }, sitPoint: { x: 200, y: 268 },
    solid: [{ id: 'waiting_chair_2', x: 175, y: 240, width: 50, height: 22 }],
  },

  // ── 2. 洗头护发区 (330,40–690,340) ──
  {
    id: 'seat_wash', zone: 'wash', kind: 'seat', serviceZone: 'wash', x: 390, y: 145, w: 80, h: 65,
    en: 'Hair Wash Chair', zh: '洗头椅', icon: '💧',
    customerStand: { x: 430, y: 245 }, staffStand: { x: 500, y: 250 }, sitPoint: { x: 430, y: 204 },
    solid: [{ id: 'seat_wash', x: 390, y: 145, width: 80, height: 42 }],
  },
  {
    id: 'tool_shower', zone: 'wash', kind: 'tool', serviceZone: 'wash', x: 365, y: 115, w: 48, h: 48,
    en: 'Shower Head', zh: '花洒', icon: '🚿', staffStand: { x: 500, y: 250 }, solid: [],
  },
  {
    id: 'tool_shampoo', zone: 'wash', kind: 'tool', serviceZone: 'wash', x: 486, y: 115, w: 48, h: 48,
    en: 'Shampoo', zh: '洗发水', icon: '🧴', staffStand: { x: 500, y: 250 },
    solid: [{ id: 'wash_shelf', x: 485, y: 110, width: 130, height: 52 }],
  },
  {
    id: 'tool_conditioner', zone: 'wash', kind: 'tool', serviceZone: 'wash', x: 526, y: 115, w: 48, h: 48,
    en: 'Conditioner', zh: '护发素', icon: '✨', staffStand: { x: 500, y: 250 }, solid: [],
  },
  {
    id: 'tool_towel', zone: 'wash', kind: 'tool', serviceZone: 'wash', x: 566, y: 115, w: 48, h: 48,
    en: 'Towel', zh: '毛巾', icon: '🧻', staffStand: { x: 500, y: 250 }, solid: [],
  },
  {
    id: 'tool_wash_comb', zone: 'wash', kind: 'tool', serviceZone: 'wash', x: 566, y: 206, w: 48, h: 48,
    en: 'Comb', zh: '梳子', icon: '💇', staffStand: { x: 500, y: 250 }, solid: [],
  },
  {
    id: 'tool_dryer', zone: 'wash', kind: 'tool', serviceZone: 'wash', x: 606, y: 206, w: 48, h: 48,
    en: 'Hair Dryer', zh: '吹风机', icon: '💨', staffStand: { x: 500, y: 250 },
    solid: [{ id: 'wash_cart', x: 566, y: 206, width: 88, height: 42 }],
  },

  // ── 3. 发型设计区 (720,40–1060,340) ──
  {
    id: 'mirror_style', zone: 'style', kind: 'mirror', serviceZone: 'style', x: 800, y: 65, w: 100, h: 66,
    en: 'Styling Mirror', zh: '造型镜', icon: '✨',
    customerStand: { x: 850, y: 260 }, staffStand: { x: 935, y: 260 },
    solid: [{ id: 'mirror_style', x: 800, y: 65, width: 100, height: 66 }],
  },
  {
    id: 'seat_style', zone: 'style', kind: 'seat', serviceZone: 'style', x: 814, y: 158, w: 72, h: 64,
    en: 'Styling Chair', zh: '理发椅', icon: '💇',
    customerStand: { x: 850, y: 260 }, staffStand: { x: 935, y: 260 }, sitPoint: { x: 850, y: 212 },
    solid: [{ id: 'seat_style', x: 814, y: 158, width: 72, height: 40 }],
  },
  {
    id: 'tool_scissors', zone: 'style', kind: 'tool', serviceZone: 'style', x: 916, y: 120, w: 48, h: 48,
    en: 'Scissors', zh: '剪刀', icon: '✂️', staffStand: { x: 935, y: 260 },
    solid: [{ id: 'style_cart', x: 916, y: 120, width: 110, height: 48 }],
  },
  {
    id: 'tool_style_comb', zone: 'style', kind: 'tool', serviceZone: 'style', x: 946, y: 120, w: 48, h: 48,
    en: 'Styling Comb', zh: '造型梳', icon: '💇', staffStand: { x: 935, y: 260 }, solid: [],
  },
  {
    id: 'tool_curler', zone: 'style', kind: 'tool', serviceZone: 'style', x: 976, y: 120, w: 48, h: 48,
    en: 'Hair Curler', zh: '卷发棒', icon: '🌀', staffStand: { x: 935, y: 260 }, solid: [],
  },
  {
    id: 'tool_clip_rack', zone: 'style', kind: 'tool', serviceZone: 'style', x: 960, y: 235, w: 54, h: 50,
    en: 'Hair Clip Rack', zh: '发饰架', icon: '🎀', staffStand: { x: 935, y: 260 },
    solid: [{ id: 'tool_clip_rack', x: 960, y: 235, width: 54, height: 40 }],
  },

  // ── 4. 收银区 (1090,40–1400,340) ──
  {
    id: 'checkout_counter', zone: 'checkout', kind: 'counter', x: 1140, y: 155, w: 190, h: 62,
    en: 'Checkout Counter', zh: '收银台', icon: '🧾',
    customerStand: { x: 1245, y: 275 }, staffStand: { x: 1160, y: 275 },
    solid: [{ id: 'checkout_counter', x: 1140, y: 155, width: 190, height: 62 }],
  },
  {
    id: 'cash_tray', zone: 'checkout', kind: 'tool', x: 1150, y: 166, w: 48, h: 48,
    en: 'Cash Tray', zh: '现金托盘', icon: '💰',
    customerStand: { x: 1245, y: 275 }, staffStand: { x: 1160, y: 275 }, solid: [],
  },

  // ── 5. 染发区 (40,570–390,860) ──
  {
    id: 'mirror_color', zone: 'color', kind: 'mirror', serviceZone: 'color', x: 140, y: 585, w: 100, h: 58,
    en: 'Hair Color Mirror', zh: '染发镜', icon: '✨',
    customerStand: { x: 190, y: 770 }, staffStand: { x: 275, y: 770 },
    solid: [{ id: 'mirror_color', x: 140, y: 585, width: 100, height: 58 }],
  },
  {
    id: 'seat_color', zone: 'color', kind: 'seat', serviceZone: 'color', x: 154, y: 668, w: 72, h: 64,
    en: 'Hair Color Chair', zh: '染发椅', icon: '🎨',
    customerStand: { x: 190, y: 770 }, staffStand: { x: 275, y: 770 }, sitPoint: { x: 190, y: 722 },
    solid: [{ id: 'seat_color', x: 154, y: 668, width: 72, height: 40 }],
  },
  {
    id: 'tool_dye_bowl', zone: 'color', kind: 'tool', serviceZone: 'color', x: 276, y: 626, w: 56, h: 48,
    en: 'Hair Dye Bowl', zh: '染发色卡与染碗', icon: '🌈', staffStand: { x: 275, y: 770 },
    solid: [{ id: 'color_cart', x: 276, y: 626, width: 72, height: 48 }],
  },
  {
    id: 'tool_dye_brush', zone: 'color', kind: 'tool', serviceZone: 'color', x: 296, y: 696, w: 48, h: 48,
    en: 'Dye Brush', zh: '染发刷', icon: '🖌️', staffStand: { x: 275, y: 770 }, solid: [],
  },

  // ── 6. 化妆美容区 (420,570–810,860) ──
  {
    id: 'mirror_makeup', zone: 'makeup', kind: 'mirror', serviceZone: 'makeup', x: 525, y: 585, w: 100, h: 58,
    en: 'Makeup Mirror', zh: '美妆镜', icon: '✨',
    customerStand: { x: 575, y: 770 }, staffStand: { x: 660, y: 770 },
    solid: [{ id: 'mirror_makeup', x: 525, y: 585, width: 100, height: 58 }],
  },
  {
    id: 'seat_makeup', zone: 'makeup', kind: 'seat', serviceZone: 'makeup', x: 539, y: 668, w: 72, h: 64,
    en: 'Makeup Chair', zh: '美容椅', icon: '💄',
    customerStand: { x: 575, y: 770 }, staffStand: { x: 660, y: 770 }, sitPoint: { x: 575, y: 722 },
    solid: [{ id: 'seat_makeup', x: 539, y: 668, width: 72, height: 40 }],
  },
  {
    id: 'tool_lipstick', zone: 'makeup', kind: 'tool', serviceZone: 'makeup', x: 676, y: 612, w: 48, h: 48,
    en: 'Lipstick', zh: '口红', icon: '💄', staffStand: { x: 660, y: 770 },
    solid: [{ id: 'makeup_bar', x: 676, y: 612, width: 120, height: 48 }],
  },
  {
    id: 'tool_blush', zone: 'makeup', kind: 'tool', serviceZone: 'makeup', x: 711, y: 612, w: 48, h: 48,
    en: 'Blush', zh: '腮红', icon: '🌸', staffStand: { x: 660, y: 770 }, solid: [],
  },
  {
    id: 'tool_eyeshadow', zone: 'makeup', kind: 'tool', serviceZone: 'makeup', x: 746, y: 612, w: 48, h: 48,
    en: 'Eyeshadow', zh: '眼影', icon: '🌟', staffStand: { x: 660, y: 770 }, solid: [],
  },
  {
    id: 'tool_eye_color', zone: 'makeup', kind: 'tool', serviceZone: 'makeup', x: 711, y: 716, w: 56, h: 48,
    en: 'Eye Color Card', zh: '虚拟瞳色色卡', icon: '👁️', staffStand: { x: 660, y: 770 },
    solid: [{ id: 'tool_eye_color', x: 711, y: 716, width: 56, height: 40 }],
  },

  // ── 7. 休息等候区与出入口 (840,570–1400,860) ──
  {
    id: 'waiting_bench', zone: 'waiting_exit', kind: 'bench', x: 920, y: 654, w: 160, h: 52,
    en: 'Waiting Bench', zh: '等候长椅', icon: '🛋️',
    customerStand: { x: 1000, y: 755 }, sitPoint: { x: 1000, y: 688 },
    solid: [{ id: 'waiting_bench', x: 920, y: 654, width: 160, height: 32 }],
  },
  {
    // 52 号补充 #4（必做）：宠物专属等候垫锚点（复用 49 号 surfaceAttachment，休息时不挡工具/顾客热区）
    id: 'pet_waiting_mat', zone: 'waiting_exit', kind: 'pet_mat', x: 1068, y: 724, w: 84, h: 56,
    en: 'Pet Waiting Mat', zh: '宠物等候垫', icon: '🐾',
    customerStand: { x: 1110, y: 752 }, sitPoint: { x: 1110, y: 752 }, solid: [],
  },
  {
    id: 'coat_rack', zone: 'waiting_exit', kind: 'rack', x: 1196, y: 650, w: 54, h: 64,
    en: 'Coat Rack', zh: '挂衣架', icon: '🧥',
    customerStand: { x: 1220, y: 755 },
    solid: [{ id: 'coat_rack', x: 1196, y: 650, width: 54, height: 50 }],
  },
  {
    id: 'entry_door', zone: 'waiting_exit', kind: 'door', x: 40, y: 404, w: 46, h: 92,
    en: 'Entrance', zh: '入口大门', icon: '🚪',
    customerStand: { x: 96, y: 450 }, solid: [],
  },
  {
    id: 'exit_door', zone: 'waiting_exit', kind: 'door', x: 1354, y: 404, w: 46, h: 92,
    en: 'Exit to Town', zh: '返回星语小镇', icon: '🚪',
    customerStand: { x: 1344, y: 450 }, solid: [],
  },
];

export const BEAUTY_PROP_MAP: ReadonlyMap<BeautyPropId, BeautyPropDef> = new Map(
  BEAUTY_PROPS.map((p) => [p.id, p]),
);

export const BEAUTY_PORTALS = {
  entry: {
    id: 'hair_salon_entry',
    townPortalId: 'town_to_hair_salon',
    approach: { x: 96, y: 450 },
    threshold: { x: 54, y: 450 },
    en: 'Starry Town',
    zh: '返回星语小镇',
  },
  exit: {
    id: 'hair_salon_exit',
    townPortalId: 'town_to_hair_salon',
    approach: { x: 1344, y: 450 },
    threshold: { x: 1386, y: 450 },
    en: 'Starry Town',
    zh: '返回星语小镇',
  },
} as const;

export const BEAUTY_ARRIVALS = {
  entry: { point: { x: 116, y: 450 }, facing: 'right' as FacingDir, zoneId: 'reception' as BeautyZoneId, petPoint: { x: 90, y: 486 } },
} as const;

const propStand = (id: BeautyPropId, which: 'customerStand' | 'staffStand' | 'sitPoint'): Vec2 => BEAUTY_PROP_MAP.get(id)![which] as Vec2;

/**
 * 美容院的关键站位。57 号 M3 去重：以前这里和 BEAUTY_PROPS 的 customerStand / staffStand / sitPoint 各写一遍同样的数，
 * 现在全部从 BEAUTY_PROPS（登记进实体注册表的来源）派生，这张表只是给按名字取点的调用方一个稳定的别名。
 * 不属于任何道具的三个点（进门落点、出门站位、店长岗位）仍是字面量。
 */
export const BEAUTY_ANCHORS = {
  entryIn: { x: BEAUTY_ARRIVALS.entry.point.x, y: BEAUTY_ARRIVALS.entry.point.y },
  exitOut: { x: BEAUTY_PORTALS.exit.approach.x, y: BEAUTY_PORTALS.exit.approach.y },
  annaPost: { x: 220, y: 185 },
  receptionCustomer: { x: propStand('reception_desk', 'customerStand').x, y: propStand('reception_desk', 'customerStand').y },
  receptionStaff: { x: propStand('reception_desk', 'staffStand').x, y: propStand('reception_desk', 'staffStand').y },
  washCustomer: { x: propStand('seat_wash', 'customerStand').x, y: propStand('seat_wash', 'customerStand').y },
  washSit: { x: propStand('seat_wash', 'sitPoint').x, y: propStand('seat_wash', 'sitPoint').y },
  washStaff: { x: propStand('seat_wash', 'staffStand').x, y: propStand('seat_wash', 'staffStand').y },
  styleCustomer: { x: propStand('seat_style', 'customerStand').x, y: propStand('seat_style', 'customerStand').y },
  styleSit: { x: propStand('seat_style', 'sitPoint').x, y: propStand('seat_style', 'sitPoint').y },
  styleStaff: { x: propStand('seat_style', 'staffStand').x, y: propStand('seat_style', 'staffStand').y },
  colorCustomer: { x: propStand('seat_color', 'customerStand').x, y: propStand('seat_color', 'customerStand').y },
  colorSit: { x: propStand('seat_color', 'sitPoint').x, y: propStand('seat_color', 'sitPoint').y },
  colorStaff: { x: propStand('seat_color', 'staffStand').x, y: propStand('seat_color', 'staffStand').y },
  makeupCustomer: { x: propStand('seat_makeup', 'customerStand').x, y: propStand('seat_makeup', 'customerStand').y },
  makeupSit: { x: propStand('seat_makeup', 'sitPoint').x, y: propStand('seat_makeup', 'sitPoint').y },
  makeupStaff: { x: propStand('seat_makeup', 'staffStand').x, y: propStand('seat_makeup', 'staffStand').y },
  checkoutCustomer: { x: propStand('checkout_counter', 'customerStand').x, y: propStand('checkout_counter', 'customerStand').y },
  checkoutStaff: { x: propStand('checkout_counter', 'staffStand').x, y: propStand('checkout_counter', 'staffStand').y },
  waitingCustomer: { x: propStand('waiting_bench', 'customerStand').x, y: propStand('waiting_bench', 'customerStand').y },
  /** 补充 #4：玩家在休息区长椅旁的站位（长椅东侧） */
  waitingPlayer: { x: 1100, y: 755 },
  /** 补充 #4：宠物专属等候垫落点（复用 49 号 surfaceAttachment） */
  petWaitingMat: { x: propStand('pet_waiting_mat', 'sitPoint').x, y: propStand('pet_waiting_mat', 'sitPoint').y },
} as const;

export interface BeautySeatSpec {
  readonly id: 'seat_wash' | 'seat_style' | 'seat_color' | 'seat_makeup';
  readonly zone: BeautyZone;
  readonly approachAnchorId: string;
  readonly approach: Vec2;
  readonly sit: Vec2;
  readonly staff: Vec2;
  readonly facing: FacingDir;
}

export const BEAUTY_SEATS: Readonly<Record<BeautyZone, BeautySeatSpec>> = {
  wash: {
    id: 'seat_wash',
    zone: 'wash',
    approachAnchorId: 'hs_seat_wash_approach',
    approach: BEAUTY_ANCHORS.washCustomer,
    sit: BEAUTY_ANCHORS.washSit,
    staff: BEAUTY_ANCHORS.washStaff,
    facing: 'down',
  },
  style: {
    id: 'seat_style',
    zone: 'style',
    approachAnchorId: 'hs_seat_style_approach',
    approach: BEAUTY_ANCHORS.styleCustomer,
    sit: BEAUTY_ANCHORS.styleSit,
    staff: BEAUTY_ANCHORS.styleStaff,
    facing: 'down',
  },
  color: {
    id: 'seat_color',
    zone: 'color',
    approachAnchorId: 'hs_seat_color_approach',
    approach: BEAUTY_ANCHORS.colorCustomer,
    sit: BEAUTY_ANCHORS.colorSit,
    staff: BEAUTY_ANCHORS.colorStaff,
    facing: 'down',
  },
  makeup: {
    id: 'seat_makeup',
    zone: 'makeup',
    approachAnchorId: 'hs_seat_makeup_approach',
    approach: BEAUTY_ANCHORS.makeupCustomer,
    sit: BEAUTY_ANCHORS.makeupSit,
    staff: BEAUTY_ANCHORS.makeupStaff,
    facing: 'down',
  },
};

export interface BeautyZoneSpec extends SceneZoneDef {
  readonly id: BeautyZoneId;
  readonly accent: string;
}

/** 7 个功能分区（四角邻接导航，点击只切镜头并朗读目标区英文名，绝不传送人物） */
export const BEAUTY_ZONES: readonly BeautyZoneSpec[] = [
  {
    id: 'reception', en: 'Reception', zh: '接待区', icon: '🛎️', accent: '#C084FC',
    minX: 40, maxX: 300, centerX: 170, minY: 40, maxY: 360, centerY: 200, focusAnchor: { x: 255, y: 185 },
    neighbors: { upRight: 'wash', downLeft: 'color', downRight: 'makeup' },
  },
  {
    id: 'wash', en: 'Hair Wash', zh: '洗头护发区', icon: '💧', accent: '#38BDF8',
    minX: 330, maxX: 690, centerX: 510, minY: 40, maxY: 360, centerY: 200, focusAnchor: { x: 510, y: 185 },
    neighbors: { upLeft: 'reception', upRight: 'style', downLeft: 'color', downRight: 'makeup' },
  },
  {
    id: 'style', en: 'Styling', zh: '发型设计区', icon: '✂️', accent: '#F472B6',
    minX: 720, maxX: 1060, centerX: 890, minY: 40, maxY: 360, centerY: 200, focusAnchor: { x: 890, y: 185 },
    neighbors: { upLeft: 'wash', upRight: 'checkout', downLeft: 'makeup', downRight: 'waiting_exit' },
  },
  {
    id: 'checkout', en: 'Checkout', zh: '收银区', icon: '🧾', accent: '#FBBF24',
    minX: 1090, maxX: 1400, centerX: 1245, minY: 40, maxY: 360, centerY: 200, focusAnchor: { x: 1185, y: 185 },
    neighbors: { upLeft: 'style', downLeft: 'makeup', downRight: 'waiting_exit' },
  },
  {
    id: 'color', en: 'Hair Color', zh: '染发区', icon: '🎨', accent: '#A855F7',
    minX: 40, maxX: 390, centerX: 215, minY: 540, maxY: 860, centerY: 700, focusAnchor: { x: 255, y: 710 },
    neighbors: { upLeft: 'reception', upRight: 'wash', downRight: 'makeup' },
  },
  {
    id: 'makeup', en: 'Makeup', zh: '化妆美容区', icon: '💄', accent: '#FB7185',
    minX: 420, maxX: 810, centerX: 615, minY: 540, maxY: 860, centerY: 700, focusAnchor: { x: 615, y: 710 },
    neighbors: { upLeft: 'wash', upRight: 'style', downLeft: 'color', downRight: 'waiting_exit' },
  },
  {
    id: 'waiting_exit', en: 'Waiting Area', zh: '休息等候区', icon: '🛋️', accent: '#34D399',
    minX: 840, maxX: 1400, centerX: 1120, minY: 540, maxY: 860, centerY: 700, focusAnchor: { x: 1155, y: 710 },
    neighbors: { upLeft: 'style', upRight: 'checkout', downLeft: 'makeup' },
  },
];

let coarseGridCache: NavGrid | null = null;

/** 室内布局粗格（10 单位）：只当地板外框和细格的 bounds；主角 / 宠物寻路用 buildBeautyEntityNav 按注册表派生的细格。进程内只建一次 */
export function buildBeautySalonNavGrid(): NavGrid {
  if (coarseGridCache) return coarseGridCache;
  const F = BEAUTY_FLOOR;
  const blocked: NavRect2D[] = [];
  for (const prop of BEAUTY_PROPS) {
    if (prop.solid && prop.solid.length > 0) blocked.push(...prop.solid);
  }
  const grid = build2DNavGrid({
    originX: 0,
    originY: 0,
    cols: BEAUTY_WORLD_W / BEAUTY_CELL,
    rows: BEAUTY_WORLD_H / BEAUTY_CELL,
    cellSize: BEAUTY_CELL,
    defaultWalkable: false,
    walkableRects: [{ id: 'floor', x: F.x, y: F.y, width: F.w, height: F.h }],
    blockedRects: blocked,
  });
  coarseGridCache = { ...grid, floorMinX: F.x + 8, floorMaxX: F.x + F.w - 8, floorMinY: F.y + 8, floorMaxY: F.y + F.h - 8 };
  return coarseGridCache;
}

// ───────────────────── 57 号 M3：美容院实体几何注册表 ─────────────────────

/** 美容院在实体几何注册表里的地图 id */
export const BEAUTY_MAP_ID = 'hair_salon';
const BEAUTY_BLOCKS: readonly string[] = ['player', 'npc', 'pet'];

/**
 * 57 号 M2-1：美容院主角 / 跟随宠物寻路用的导航细格——从实体注册表派生（33 件道具 + 5 件共享设施的精确占地，按身位膨胀），
 * 地板外框抄布局粗格（10 单位）。按注册表身份 + 几何版本缓存；场景在 onCommit 里版本变了才重建。
 */
export function buildBeautyEntityNav(registry: EntityGeometryRegistry, footprint: ActorFootprint = PLAYER_FOOTPRINT): EntityNavGrid {
  return buildEntityNavGrid({ registry, mapId: BEAUTY_MAP_ID, bounds: buildBeautySalonNavGrid(), footprint });
}

function beautyFacing(from: Vec2, to: Vec2): FacingDir | undefined {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return undefined;
  return Math.abs(dx) >= Math.abs(dy) ? (dx >= 0 ? 'right' : 'left') : dy >= 0 ? 'down' : 'up';
}

function rectLocalToWorld(r: NavRect2D, origin: Vec2): GeometryShape {
  return { kind: 'rect', cx: r.x + r.width / 2 - origin.x, cy: r.y + r.height / 2 - origin.y, w: r.width, h: r.height };
}

function anchorLocal(id: string, kind: LocalAnchorKind, world: Vec2, origin: Vec2, facing?: FacingDir): LocalAnchor {
  return { id, kind, point: { x: world.x - origin.x, y: world.y - origin.y }, ...(facing ? { facing } : {}) };
}

function beautyDef(defId: string, assetId: string, colliders: readonly ColliderPart[], anchors: readonly LocalAnchor[], nonSolidReason?: string): GeometryDef {
  return {
    defId,
    assetId,
    origin: 'ground-anchor',
    colliders,
    placement: colliders.filter((c) => c.mode === 'solid' && c.shape).map((c) => c.shape as GeometryShape),
    anchors,
    depthOffset: 0,
    ...(nonSolidReason ? { nonSolidReason } : {}),
  };
}

/** 实例原点：和 BEAUTY_SALON_SCENE_DEF.objects 的 transform 同一点（道具盒中心） */
function beautyOrigin(p: BeautyPropDef): Vec2 {
  return { x: p.x + p.w / 2, y: p.y + p.h / 2 };
}

/** BEAUTY_PROPS 里 solid 数组为空 / 缺省为什么不阻挡 */
function beautyNonSolidReason(p: BeautyPropDef, hostedBy: readonly string[]): string {
  if (hostedBy.length) return `counter-top-item: 台面小件，落在 ${hostedBy.join(' / ')} 上（碰撞由那件设施实例承担）`;
  if (p.kind === 'door') return 'door-opening: 门洞在墙带里，进出由成对门户（BEAUTY_PORTALS）处理，无几何阻挡';
  if (p.kind === 'pet_mat') return 'floor-mat: 宠物等候垫是地面软垫，可踩，不阻挡';
  return 'counter-top-item: 台面 / 墙面小件（BEAUTY_PROPS.solid = []），不挡寻路';
}

/**
 * 美容院的实体装配清单：BEAUTY_PROPS 全量 33 件道具都是实例（原点 = 道具盒中心，和 SceneDef.objects 同一点）。
 * solid 里 id 等于道具 id 的矩形是这个道具自己的占地（迁成局部形状）；id 不是道具 id 的 5 块
 * （wash_shelf / wash_cart / style_cart / color_cart / makeup_bar）是被道具「代管」的共享设施，各自成为独立的设施实例，
 * 代管的那件小件则变成 none。站位取自 BEAUTY_PROPS 的 customerStand / staffStand / sitPoint 和 BEAUTY_PORTALS 的门槛，
 * 这里不发明任何坐标。清单是静态数据的派生，进程内只算一次；每次挂载整批登记进 SceneRuntime.geometry（scenes/hairSalon.ts）。
 */
let manifestCache: EntityBuildManifest | null = null;

export function beautyEntityBuild(): EntityBuildManifest {
  if (!manifestCache) manifestCache = buildBeautyManifest();
  return manifestCache;
}

function buildBeautyManifest(): EntityBuildManifest {
  const defs: GeometryDef[] = [];
  const instances: EntityAuditInstance[] = [];

  for (const p of BEAUTY_PROPS) {
    const origin = beautyOrigin(p);
    const own: NavRect2D[] = [];
    const hosted: NavRect2D[] = [];
    for (const r of p.solid ?? []) (r.id === p.id ? own : hosted).push(r);
    const anchors: LocalAnchor[] = [];
    if (p.customerStand) anchors.push(anchorLocal('approach', 'approach', p.customerStand, origin, beautyFacing(p.customerStand, origin)));
    if (p.staffStand) anchors.push(anchorLocal('staff', 'approach', p.staffStand, origin, beautyFacing(p.staffStand, origin)));
    if (p.sitPoint) anchors.push(anchorLocal('seat', 'seat', p.sitPoint, origin, p.customerStand ? beautyFacing(p.sitPoint, p.customerStand) : undefined));
    const portal = p.id === 'entry_door' ? BEAUTY_PORTALS.entry : p.id === 'exit_door' ? BEAUTY_PORTALS.exit : null;
    if (portal) anchors.push(anchorLocal('portal', 'portal', portal.threshold, origin));
    const reason = own.length ? undefined : beautyNonSolidReason(p, hosted.map((r) => r.id ?? '?'));
    const colliders: ColliderPart[] = own.length
      ? own.map((r) => ({ id: r.id ?? 'body', mode: 'solid', shape: rectLocalToWorld(r, origin), group: p.kind, blocks: BEAUTY_BLOCKS }))
      : [{ id: 'body', mode: 'none', group: p.kind, blocks: [] }];
    const defId = `hair_salon_prop_${p.id}`;
    defs.push(beautyDef(defId, `hair_salon.${p.id}`, colliders, anchors, reason));
    instances.push({
      instanceId: `${BEAUTY_MAP_ID}:${p.id}`,
      defId,
      mapId: BEAUTY_MAP_ID,
      transform: { x: origin.x, y: origin.y, rotation: 0, scaleX: 1, scaleY: 1 },
      source: `BEAUTY_PROPS.${p.id}`,
      ...(reason ? { note: reason } : {}),
    });
    for (const r of hosted) {
      const center = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      const fixtureDefId = `hair_salon_fixture_${r.id}`;
      const shape: GeometryShape = { kind: 'rect', cx: 0, cy: 0, w: r.width, h: r.height };
      defs.push(beautyDef(fixtureDefId, `hair_salon.fixture.${r.id}`, [{ id: 'body', mode: 'solid', shape, group: 'fixture', blocks: BEAUTY_BLOCKS }], []));
      instances.push({
        instanceId: `${BEAUTY_MAP_ID}:${r.id}`,
        defId: fixtureDefId,
        mapId: BEAUTY_MAP_ID,
        transform: { x: center.x, y: center.y, rotation: 0, scaleX: 1, scaleY: 1 },
        source: `BEAUTY_PROPS.${p.id}.solid[${r.id}]（共享设施）`,
      });
    }
  }
  return { defs, instances };
}

/** 美容院的实体几何注册表：scenes/hairSalon.ts 的碰撞上下文用这一份 */
export function buildBeautyEntityRegistry(): EntityGeometryRegistry {
  return registryFromManifest(beautyEntityBuild());
}

export const BEAUTY_SALON_SCENE_DEF: SceneDef = {
  id: 'hair_salon',
  environment: {
    exposure: 'indoor',
    worldMinX: 0,
    worldMaxX: BEAUTY_WORLD_W,
    worldMinY: 0,
    worldMaxY: BEAUTY_WORLD_H,
    worldHeight: BEAUTY_WORLD_H,
    wallHeight: BEAUTY_WALL_TOP_Y,
    floorMinY: BEAUTY_FLOOR.y,
    floorMaxY: BEAUTY_FLOOR.y + BEAUTY_FLOOR.h,
    cellSize: BEAUTY_CELL,
    cameraAxes: 'xy',
  },
  zones: BEAUTY_ZONES,
  portals: [
    {
      id: BEAUTY_PORTALS.entry.id,
      sceneId: 'hair_salon',
      targetScene: 'town',
      targetPortalId: BEAUTY_PORTALS.entry.townPortalId,
      wallAnchor: { x: 40, y: 450 },
      approachAnchor: { ...BEAUTY_PORTALS.entry.approach },
      thresholdAnchor: { ...BEAUTY_PORTALS.entry.threshold },
      returnAnchor: { ...BEAUTY_ARRIVALS.entry.point },
      facing: 'right',
      en: BEAUTY_PORTALS.entry.en,
      zh: BEAUTY_PORTALS.entry.zh,
    },
    {
      id: BEAUTY_PORTALS.exit.id,
      sceneId: 'hair_salon',
      targetScene: 'town',
      targetPortalId: BEAUTY_PORTALS.exit.townPortalId,
      wallAnchor: { x: 1400, y: 450 },
      approachAnchor: { ...BEAUTY_PORTALS.exit.approach },
      thresholdAnchor: { ...BEAUTY_PORTALS.exit.threshold },
      returnAnchor: { ...BEAUTY_PORTALS.exit.approach },
      facing: 'left',
      en: BEAUTY_PORTALS.exit.en,
      zh: BEAUTY_PORTALS.exit.zh,
    },
  ],
  actors: [],
  objects: BEAUTY_PROPS.map((p) => ({
    instanceId: p.id,
    objectDefId: `hair_salon.${p.id}`,
    transform: { x: p.x + p.w / 2, y: p.y + p.h / 2 },
  })),
  eventRules: [],
  policyId: 'beauty_salon_indoor',
};

export interface BeautyLayoutAudit {
  readonly ok: boolean;
  readonly errors: readonly string[];
}

/** 美容院空间自检（单测与排错用）：全部站位、宠物等候垫、出入口均可走且彼此连通，走廊无障碍 */
export function auditBeautySalonLayout(): BeautyLayoutAudit {
  const errors: string[] = [];
  const grid = buildBeautySalonNavGrid();

  // 1) 中央通道 y=360..540 必须畅通无阻
  for (let x = 80; x <= 1360; x += 40) {
    if (!isPixelWalkable(grid, x, 450)) {
      errors.push(`[corridor-blocked] (${x},450) 不可走`);
    }
  }

  // 2) 全部锚点可走且从入口可达
  const check = (name: string, pt: Vec2): void => {
    if (!isPixelWalkable(grid, pt.x, pt.y)) {
      errors.push(`[anchor-unwalkable] ${name} (${pt.x},${pt.y})`);
      return;
    }
    const res = planApproachPath(grid, BEAUTY_ANCHORS.entryIn, [pt]);
    if (res.status === 'unreachable' || res.status === 'blocked') {
      errors.push(`[anchor-unreachable] ${name} (${pt.x},${pt.y}): ${res.status}`);
    }
  };

  for (const [k, pt] of Object.entries(BEAUTY_ANCHORS)) {
    // 座位坐点本身落在椅子轮廓内，站位(approach)必须在碰撞体外且可达
    if (k.endsWith('Sit')) continue;
    check(k, pt);
  }
  return { ok: errors.length === 0, errors };
}
