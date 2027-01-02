import { HOME_TOILET } from '../../core/scene/home/homeLayout';
import { TOILET } from '../../core/interaction/toilet';
import { renderToiletSVG, renderToiletUse } from '../fixtures/toilet';
import { mirrorGlass } from '../mirrorGlass';
import { renderItemIconSVG } from '../inventory/items';
import {
  boxShadow,
  cabinetFeet,
  glassSheen,
  groundShadow,
  heartMotif,
  homePropTransform,
  HOME_STYLE,
  pastelKnob,
  petalBlossom,
  recessedCubby,
  sparkle4,
  topDeck,
} from './homeStyle';
/**
 * 房间场景渲染：5 层结构（背景与窗 / 墙面家具与地毯 / 动态 Y-Sorting 实体层 / 特效层 / 夜晚光晕层）。
 * - 秘密小屋采用 5 区域横向卷轴大宅（卫生间 / 卧室 / 客厅 / 玄关 / 厨房，总宽 32 列 = 1280px），旧档客厅 [0..9] 零迁移兼容；
 * - 墙面无重复分区文字、家具无静态贴字，所有可互动设施均带 data-word-en / data-word-zh 供悬停/点击弹出英文词卡并朗读；
 * - 统一支持：睡在任意一张床上并盖上被子、按椅子/马桶朝向就坐、洗手水流泡泡、浴缸泡泡澡、坐地上/躺地上、5 区独立墙地主题与全屋跨区布置网格。
 */
import type { Content } from '../../core/content';
import { orderByRecentlyWorn } from '../../core/actor/recentOutfit';
import type { FacingDir, FurnitureDef, ItemCategory, ItemDef, Look, PetKind, PlacedFurniture, RoomRecord, RoomTheme, RoomTime } from '../../core/types';
import {
  BEDROOM_WINDOW,
  CELL,
  COLS,
  DEFAULT_ZONE_FLOOR_PATTERNS,
  FLOOR_ROWS,
  GARDEN,
  HOME_MAX_COL,
  HOME_MIN_COL,
  HOME_VIEW_W,
  HOME_WORLD_MAX_X,
  HOME_WORLD_MIN_X,
  HOME_WORLD_W,
  LIVING_WINDOW,
  HOME_ZONES,
  ROOM_H,
  ROOM_W,
  WALL_ROWS,
  artTransform,
  petAnchor,
  sizeOf,
  sortForRender,
  type HomeZoneFloorPattern,
  type HomeZoneId,
} from '../../core/home/room';
import { functionOfFurniture, furnitureWordEn } from '../../core/home/homeObjects';
import { homeCalibratedArtOrigin, homeFurnitureTransform } from '../../core/scene/home/homeEntities';
import { bathFoamPopAt, type BathFoamView } from '../../core/scene/home/bathFoam';
import { seatedVisualSortY, sleepingVisualSortY } from '../../core/scene/contracts';
import { gardenWallCenterX } from '../../core/scene/home/homeLayout';
import { weatherKindOf } from '../../core/scene/weather/weatherWords';
import type { WeatherCondition } from '../../../../shared/weather/weather';
import { collectRoomAnchors, type SceneItemInstance } from '../../core/interaction/object';
import { itemsInContainer, resolveItemWorldPose, TOYBOX_MAX_CAPACITY, TOYBOX_OWNER } from '../../core/interaction/location';
import { renderServedFoodSVG, type ServedFood } from '../inventory/servedFood';
import {
  renderBedroomBedSVG,
  renderBedroomMirrorSVG,
  renderBedroomNightstandAndLampSVG,
  renderBedroomRugSVG,
  renderBedroomToyboxSVG,
  renderBedroomWardrobeSVG,
  renderDropTargetHighlightsSVG,
  renderSceneItemSVG,
} from '../interactiveObjects/bedroomObjects';
import { renderFurnitureSVG } from './furniture';
import { NO_GARDEN_SURFACE, renderGardenAutoDoor, renderGardenBackdrop, renderGardenDoorRearJamb, renderGardenDoorThreshold, renderGardenPartitionWalls, renderGardenProps, type GardenSurface } from './gardenScene';
import { compareSceneDepth, type SceneDepthOrder } from '../../ui/scene/rendering/sceneDepth';
import { renderPiggyBankSVG } from '../economy/currency';
import { renderPet4DirInner, renderPetSVG } from '../actor/pets';
import { actorArtTransform, HOME_INDOOR_PROFILE } from '../../core/scene/actor/indoorActorProfile';
import { renderCharacter4DirInner, renderCharacterSVG, type ActorGesture } from '../actor/character';
import { renderBagArtworkInner, type CharacterEquippedBagsView } from '../inventory/bagArt';
import type { BagInstance } from '../../core/inventory/inventory';
import { scopeIds, svgUid } from '../uid';
import { renderStarPhoneIconSVG } from '../../activities/phone/starPhone';

export type RoomCharacterAction = 'stand' | 'sleep' | 'sing' | 'dance' | 'wave' | 'jump' | 'sit_floor' | 'lie_floor';

export interface RoomEntityPose {
  x: number;
  y: number;
  facing?: 1 | -1;
  facingDir?: FacingDir;
  selected?: boolean;
}

export interface SleepBedTarget {
  id: string;
  centerX: number;
  bottomY: number;
  pillowY: number;
  width: number;
  quiltColor: string;
  quiltStroke: string;
}

export interface SeatTarget {
  id: string;
  x: number;
  y: number;
  facing: FacingDir;
  kind: 'chair' | 'toilet' | 'bathtub' | 'sink' | 'pool';
  sortY?: number;
  fx?: 'wash' | 'wash_face' | 'pee' | 'pupu' | 'flush' | 'bath' | 'swim';
}

export interface RoomRenderOptions {
  /** 50 号：自动门这一刻的开合度（0..1）；不给 = 关着 */
  gardenDoorOpen?: number;
  /** 50 号 §7：窗外看到的世界（真实时钟折算的时段 + 有效天气）。不传 = 预览用的房间自带时段与天气 */
  outdoor?: OutdoorView;
  /** 50 号 §7.2：院子地面的积雪 / 湿润 / 积水档位。不传 = 没有雪也没有水 */
  surface?: GardenSurface;
  mode?: 'play' | 'arrange';
  selectedId?: string | null;
  /** 正在拖动 / 预放置的家具位置（逻辑格坐标） */
  ghost?: { def: FurnitureDef; x: number; y: number; rotation: number; valid: boolean } | null;
  /** 43 号 H08：照片展示墙实例 id → 三个相框里的照片（缩略图快照 + 无障碍标签）；布置模式下不传，相框不可单独点 */
  photoFrames?: Record<string, { photo: string | null; label: string }[]>;
  /** 尚未发现的隐藏星星 */
  discoveries?: { id: string; x: number; y: number }[];
  pet?: {
    kind: PetKind;
    name?: string;
    accessory: string;
    color?: string;
    sleeping: boolean;
    happy: boolean;
    action?: string;
  };
  /** 60fps 实时模拟传入的宠物位置与朝向（为空时回退到存档 petSpot） */
  petPose?: RoomEntityPose;
  character?: Look;
  charAction?: RoomCharacterAction;
  /** 主角实时互动手势（抚摸、梳毛、搓澡、捂眼捉迷藏等） */
  charGesture?: ActorGesture;
  /** 主角真实随身包具与手持物槽位（左/右手 + 背部），M0b / Doc 40 统一渲染源 */
  equippedBags?: CharacterEquippedBagsView;
  carryingKitchenTray?: boolean;
  /** 玄关挂包架上 2 个物理挂钩实际挂着的包（索引 0 与 1；无固定占位图标与数字角标） */
  homeRackHooks?: readonly [BagInstance | null, BagInstance | null];
  /** 当前在玄关挂包架被选中的挂钩（0 或 1），展示粉色虚线选中框 */
  selectedRackHook?: 0 | 1 | null;
  /** 向后兼容旧调用方（仅在未传 homeRackHooks 时忽略，不再画假方块/角标） */
  homeRackBagCount?: number;
  /** 60fps 实时模拟传入的主角位置与朝向（为空时回退到默认站位） */
  charPose?: RoomEntityPose;
  /** 当前正在睡觉的具体那一张床（点哪张床就睡哪张床并盖上被子） */
  sleepBed?: SleepBedTarget | null;
  /** 当前正在使用的椅子 / 马桶 / 浴缸 / 洗手台 */
  seat?: SeatTarget | null;
  hideCharacter?: boolean;
  /** 是否开启实时模拟（开启后移除静态 CSS 漫步动画，交由 rAF 驱动） */
  liveSim?: boolean;
  /** 客厅星光手机是否在响铃（克莱尔镇长欢迎来电未接听） */
  phoneRinging?: boolean;
  /** 5 区域横向卷轴相机左边界（px，默认 -90 居中客厅） */
  camX?: number;
  /** 动态响应式视野宽度（默认 HOME_VIEW_W=580，活房间随舞台容器动态更新） */
  viewW?: number;
  /** 冰箱食材总数（厨房冰箱徽章显示） */
  pantryCount?: number;
  /** 玄关门是否处于开启过渡态 */
  doorOpen?: boolean;
  /** 主角是否正迈出门槛离场 */
  exitingDoor?: boolean;
  /** 只含本角色已放到餐桌容器的实物，保留各栈独立摆盘。 */
  tableFood?: readonly ServedFood[];
  /** 卫生间马桶实时冲水漩涡动效（站立与坐姿皆有效，Doc 38 M2 §5.1） */
  toiletFlushing?: boolean;
  towelWiping?: boolean;
  /** 卫生间浴缸实时放水开关与水位（0..1，Doc 38 M2 §5.1） */
  bathtubWaterOn?: boolean;
  bathtubWaterLevel?: number;
  /** 主角与宠物洗澡时飘在身边的泡泡覆层（Doc 38 M2 §5.5 / T17） */
  playerBathBubblesActive?: boolean;
  petBathBubblesActive?: boolean;
  /** 浴缸里的泡沫层（加泡泡 / 入浴产生，出浴后 5 秒逐渐消散）；不传时仅以「正在泡澡」判断 */
  bathtubFoam?: BathFoamView | null;
  /** 布置模式下当前高亮编辑的房间分区 */
  arrangeZone?: HomeZoneId;
  /** 卧室 V3 互动状态（衣柜开合、玩具箱开合、床被与枕头、穿衣镜转圈、拿起/拖拽高亮） */
  bedroomV3?: {
    wardrobeOpen: boolean;
    toyboxOpen: boolean;
    bedBlanketOn: boolean;
    bedPillowSide: 'left' | 'right';
    /** 按床实例独立查询被子与枕头状态（内置床 bedroom_bed 与已摆放床 furn:<id> 绝不互串） */
    bedState?: (bedId: string) => { blanketOn: boolean; pillowSide: 'left' | 'right' };
    mirrorTwirling?: boolean;
    pickedItemId?: string | null;
    draggingItem?: boolean;
    musicPlaying?: boolean;
    ownedItems?: readonly string[];
    /** 最近穿过的衣物（最新的在前）：衣柜优先挂出它们 */
    recentOutfitItems?: readonly string[];
    /** 正在飞行/转移中的小物品 ID，渲染期间隐藏静态节点防止双实例 */
    hiddenItemIds?: ReadonlySet<string>;
    /** 按容器实例独立查询是否打开（多玩具箱/斗柜互不串态） */
    isContainerOpen?: (owner: { kind: string; id: string }) => boolean;
  };
}

const strip = (svg: string) => svg.replace(/^<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '');

function starD(cx: number, cy: number, r: number): string {
  const s = r * 0.42;
  return `M${cx} ${cy - r} L${cx + s} ${cy - s} L${cx + r} ${cy} L${cx + s} ${cy + s} L${cx} ${cy + r} L${cx - s} ${cy + s} L${cx - r} ${cy} L${cx - s} ${cy - s} Z`;
}

function star(cx: number, cy: number, r: number, fill: string): string {
  return `<path d="${starD(cx, cy, r)}" fill="${fill}"/>`;
}

/**
 * 浴缸泡沫里的泡泡：[cx, cy, r, 填充, 描边]（浴缸局部坐标）。
 * 中间一段（人物脸的位置）泡泡顶不超过 -53，脸露在泡沫上面；两侧允许冒得高一些。数量与 bathFoamPopAt 的打散步长互质
 */
const BATH_FOAM_BUBBLES: ReadonlyArray<readonly [number, number, number, string, string]> = [
  [-30, -46, 7, '#FFFFFF', '#7DD3FC'],
  [-18, -47, 7.5, '#E0F2FE', '#7DD3FC'],
  [-4, -48, 7, '#FFFFFF', '#38BDF8'],
  [10, -47, 7.5, '#E0F2FE', '#7DD3FC'],
  [24, -46, 6.5, '#FFFFFF', '#7DD3FC'],
  [36, -41, 5.5, '#E0F2FE', '#38BDF8'],
  [-40, -41, 5, '#FFFFFF', '#38BDF8'],
  [-34, -55, 5.5, '#E0F2FE', '#38BDF8'],
  [33, -57, 5.5, '#FFFFFF', '#7DD3FC'],
  [-45, -52, 4, '#FFFFFF', '#F472B6'],
  [43, -50, 4.5, '#E0F2FE', '#A5F3FC'],
  [-27, -64, 4, '#FFFFFF', '#7DD3FC'],
  [27, -66, 4.5, '#FFFFFF', '#38BDF8'],
];

/**
 * 浴缸泡沫层：泡泡一直轻轻浮动；刚加入时整团从水面鼓起（is-fresh）；
 * 消散时整团 5 秒淡出，同时泡泡按 --pop-at 逐个爆开。
 * --fade-elapsed 用负的 animation-delay 接上已经过去的消散时间，中途重绘也不会从头闪一次。
 */
function renderBathFoam(view: BathFoamView): string {
  const count = BATH_FOAM_BUBBLES.length;
  const bubbles = BATH_FOAM_BUBBLES.map(([cx, cy, r, fill, stroke], i) => {
    const shine = `cx="${(cx - r * 0.32).toFixed(1)}" cy="${(cy - r * 0.34).toFixed(1)}" rx="${(r * 0.26).toFixed(1)}" ry="${(r * 0.14).toFixed(1)}"`;
    return `<g class="bath-foam-pop" style="--pop-at:${bathFoamPopAt(i, count)}ms;--bob-delay:${(-(i * 0.37)).toFixed(2)}s"><g class="bath-foam-bob"><circle class="bath-foam-bubble" cx="${cx}" cy="${cy}" r="${r}" fill="${fill}" stroke="${stroke}" stroke-width="1.4"/><ellipse ${shine} transform="rotate(-30 ${cx} ${cy})" fill="#FFFFFF" opacity=".92"/></g></g>`;
  }).join('');
  const fadeStyle = view.fading ? ` style="--fade-elapsed:-${Math.round(view.elapsedFadeMs)}ms"` : '';
  return `<g class="bath-foam${view.fresh ? ' is-fresh' : ''}${view.fading ? ' is-fading' : ''}" data-bath-foam="${view.fading ? 'fading' : 'on'}" data-bath-foam-level="${view.level.toFixed(2)}"${fadeStyle} pointer-events="none">
    <ellipse class="bath-foam-mound" cx="0" cy="-42" rx="37" ry="10" fill="#FFFFFF" stroke="#BAE6FD" stroke-width="1.6"/>
    <path d="M-33 -43 Q-27 -50 -20 -46 Q-14 -51 -7 -48 Q0 -53 7 -49 Q14 -51 21 -47 Q28 -50 34 -43" fill="none" stroke="#FFFFFF" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"/>
    ${bubbles}
  </g>`;
}

/** 泡澡人物身边往上飘的泡泡 */
const BATH_FLOAT_BUBBLES: ReadonlyArray<readonly [number, number, number, string, number]> = [
  [-20, -86, 5.5, '#38BDF8', 0],
  [18, -92, 6.5, '#7DD3FC', -1.3],
  [0, -100, 5, '#F472B6', -0.6],
  [-34, -76, 4, '#7DD3FC', -1.9],
];

export const ROOM_THEME_MOTIFS: Record<string, (c: string) => string> = {
  candyland: (c) => `<path d="M15 17L9 14V26L15 23M25 17L31 14V26L25 23" fill="#C084FC"/><ellipse cx="20" cy="20" rx="8" ry="5" fill="${c}"/><path d="M18 16L22 24" stroke="#FFF" stroke-width="1.6"/>`,
  ice_castle: (c) => [0, 60, 120].map((a) => `<path d="M12 20H28M15 20L12 17M15 20L12 23M25 20L28 17M25 20L28 23" transform="rotate(${a} 20 20)" stroke="${c}" stroke-width="1.6" stroke-linecap="round"/>`).join(''),
  rainbow_cloud: () => '<path d="M10 22a10 10 0 0 1 20 0" fill="none" stroke="#F9A8D4" stroke-width="2"/><path d="M13 22a7 7 0 0 1 14 0" fill="none" stroke="#FBBF24" stroke-width="2"/><path d="M16 22a4 4 0 0 1 8 0" fill="none" stroke="#60A5FA" stroke-width="2"/><ellipse cx="10" cy="24" rx="5" ry="2.6" fill="#FFF"/><ellipse cx="30" cy="24" rx="5" ry="2.6" fill="#FFF"/>',
  pet_forest: (c) => `<circle cx="13" cy="17" r="2.7" fill="${c}"/><circle cx="20" cy="13" r="2.7" fill="${c}"/><circle cx="27" cy="17" r="2.7" fill="${c}"/><path d="M14 24Q14 20 20 19Q26 20 26 24Q25 29 20 26Q15 29 14 24Z" fill="${c}"/>`,
  bath_mint: (c) => `<rect x="1" y="1" width="38" height="38" fill="none" stroke="${c}" stroke-width="1.4" opacity="0.6"/><circle cx="14" cy="14" r="3.5" fill="none" stroke="${c}" stroke-width="1.4"/><circle cx="26" cy="26" r="2.5" fill="none" stroke="${c}" stroke-width="1.4"/>`,
  bath_ocean: (c) => `<path d="M4 22 Q12 14 20 22 T36 22" fill="none" stroke="${c}" stroke-width="1.8" opacity="0.65"/><circle cx="20" cy="12" r="2.2" fill="${c}" opacity="0.55"/>`,
  bedroom_lavender: (c) => `<path d="M16 14 A6 6 0 1 0 24 22 A4.5 4.5 0 1 1 16 14 Z" fill="${c}" opacity="0.7"/>${star(28, 14, 2.8, '#FDE047')}`,
  bedroom_peach: (c) => `<ellipse cx="20" cy="22" rx="10" ry="6" fill="${c}" opacity="0.55"/><circle cx="14" cy="18" r="5" fill="${c}" opacity="0.55"/><circle cx="25" cy="18" r="4.5" fill="${c}" opacity="0.55"/>`,
  kitchen_cream: (c) => `<rect x="0" y="0" width="20" height="20" fill="${c}" opacity="0.28"/><rect x="20" y="20" width="20" height="20" fill="${c}" opacity="0.28"/>`,
  kitchen_sage: (c) => `<rect x="1" y="1" width="38" height="18" fill="none" stroke="${c}" stroke-width="1.4" opacity="0.6"/><rect x="1" y="21" width="38" height="18" fill="none" stroke="${c}" stroke-width="1.4" opacity="0.6"/>`,
};

function wallPattern(theme: RoomTheme, patternId: string): string {
  const c = theme.wallPattern;
  const motif =
    ROOM_THEME_MOTIFS[theme.id]?.(c) ??
    (theme.id === 'starry'
      ? star(20, 20, 5, c)
      : theme.id === 'garden'
        ? `${[0, 72, 144, 216, 288].map((deg) => `<circle cx="${20 + 4 * Math.cos((deg * Math.PI) / 180)}" cy="${20 + 4 * Math.sin((deg * Math.PI) / 180)}" r="3.2" fill="${c}"/>`).join('')}<circle cx="20" cy="20" r="2.2" fill="#FDE047"/>`
        : `<path d="M20 14 C24 14, 27 17, 26 22 C25 26, 20 28, 20 28 C20 28, 15 26, 14 22 C13 17, 16 14, 20 14 Z" fill="${c}"/><path d="M17 14 L20 11 L23 14 Z" fill="#6EE7B7"/><circle cx="18" cy="19" r="0.9" fill="#FFF7FA"/><circle cx="22" cy="22" r="0.9" fill="#FFF7FA"/>`);
  return `<pattern id="${patternId}" width="40" height="40" patternUnits="userSpaceOnUse"><rect width="40" height="40" fill="${theme.wall}"/>${motif}</pattern>`;
}

/** 读取某个分区的窗帘状态（兼容旧档全局 room.curtainsOpen） */
function zoneCurtainState(room: RoomRecord, zone: HomeZoneId): { open: boolean; ratio: number } {
  const z = room.zoneStates?.[zone];
  if (z) {
    const ratio = typeof z.curtainRatio === 'number' ? Math.max(0, Math.min(1, z.curtainRatio)) : z.curtainsOpen === false ? 0 : 1;
    const open = typeof z.curtainsOpen === 'boolean' ? z.curtainsOpen : ratio > 0.15;
    return { open, ratio };
  }
  const open = room.curtainsOpen !== false;
  return { open, ratio: open ? 1 : 0 };
}

/**
 * 50 号 §7：窗外看到的世界——真实时钟折算的时段 + 此刻的有效天气（魔法优先）。
 * 进着角色时由场景传入；不传 = 预览用的房间自带时段与天气（旧存档里的那三个值）。
 */
export interface OutdoorView {
  readonly time: RoomTime;
  readonly weather: WeatherCondition | null;
}

/** 可复用的带窗帘绘本窗（支持各房间独立窗帘开合度与昼夜天气） */
function renderWindowBox(
  room: RoomRecord,
  tag: string,
  rect: { x: number; y: number; w: number; h: number; id: string; zone: HomeZoneId; curtainColor?: string; wordZh: string; glassControl?: boolean },
  outdoor?: OutdoorView,
): string {
  const { x, y, w, h, id } = rect;
  const time = outdoor ? outdoor.time : room.ambience.time;
  // sunny / rainy / snowy 三个名字和旧存档的天气字段一样；阴、雨夹雪、雾、还不知道，只有传了窗外世界才会出现
  const kind: string = outdoor ? weatherKindOf(outdoor.weather) : room.ambience.weather;
  const intensity = outdoor?.weather?.intensity ?? 2;
  const night = time === 'night';
  const morning = time === 'morning';
  const evening = time === 'evening';
  const rain = kind === 'rainy' || kind === 'sleet';
  const snow = kind === 'snowy' || kind === 'sleet';
  const sunny = kind === 'sunny';
  const foggy = kind === 'foggy';
  // 阴天和「还不知道」都是灰白的云；不知道时不画太阳、不用晴天的亮色（不伪造晴天）
  const overcast = kind === 'cloudy' || kind === 'unknown';

  const skyTop = rain
    ? (night ? '#1E293B' : evening ? '#6B4C7A' : '#64748B')
    : snow
      ? (night ? '#1E293B' : evening ? '#9D7B9E' : '#CBD5E1')
      : foggy
        ? (night ? '#1E293B' : evening ? '#9D7B9E' : '#D5DDE6')
        : overcast
          ? (night ? '#1E293B' : evening ? '#6B4C7A' : '#8CA0B8')
          : night
            ? '#1E1B4B'
            : evening
              ? '#F97316'
              : morning
                ? '#BAE6FD'
                : '#E0F2FE';
  const skyBot = rain
    ? (night ? '#3B4470' : evening ? '#94A3B8' : '#94A3B8')
    : snow
      ? (night ? '#334155' : evening ? '#E2E8F0' : '#F1F5F9')
      : foggy
        ? (night ? '#334155' : evening ? '#E2E8F0' : '#EAEFF5')
        : overcast
          ? (night ? '#3B4470' : evening ? '#94A3B8' : '#C7D2E0')
          : night
            ? '#312E81'
            : evening
              ? '#F472B6'
              : morning
                ? '#FDE68A'
                : '#BAE6FD';

  // 窗帘拉上（开合度不到 15%）时窗外被挡住：雨、雪、雾这些动的、淡的一律不画
  const skyVisible = zoneCurtainState(room, rect.zone).ratio > 0.15;
  const clip = `clip-path="url(#winClip_${tag}_${id})"`;
  const opacity = intensity >= 3 ? '1' : intensity === 2 ? '0.85' : '0.6';
  let inside = '';
  if (night && sunny) {
    inside = `<circle cx="${x + w - 18}" cy="${y + 18}" r="8.5" fill="#FEF9C3"/>${[
      [0.18, 0.24],
      [0.4, 0.48],
      [0.64, 0.22],
      [0.78, 0.68],
      [0.28, 0.76],
    ]
      .map(([fx, fy]) => star(x + w * fx, y + h * fy, 2.5, '#FEF08A'))
      .join('')}`;
  } else if (rain) {
    inside = skyVisible
      ? `<g class="window-rain${snow ? ' window-sleet' : ''}" ${clip} data-window-weather="${kind}" opacity="${opacity}">` +
      Array.from({ length: snow ? 10 : 16 }, (_, i) => {
        const rx = x + 6 + ((i * 13) % Math.max(12, w - 10));
        const ry = y - 10 + ((i * 19) % h);
        return `<line class="rain-drop rain-d${i % 3}" x1="${rx}" y1="${ry}" x2="${rx - 3}" y2="${ry + 14}" stroke="#E0F2FE" stroke-width="1.8" stroke-linecap="round"/>`;
      }).join('') +
      (snow
        ? Array.from({ length: 6 }, (_, i) => {
            const sx = x + 10 + ((i * 23) % Math.max(12, w - 16));
            const sy = y - 8 + ((i * 29) % h);
            return `<circle class="snow-flake snow-f${i % 3}" cx="${sx}" cy="${sy}" r="2.1" fill="#FFFFFF" opacity="0.92"/>`;
          }).join('')
        : '') +
      '</g>'
      : '';
  } else if (snow) {
    inside = skyVisible
      ? `<g class="window-snow" ${clip} data-window-weather="${kind}" opacity="${opacity}">` +
      Array.from({ length: 16 }, (_, i) => {
        const sx = x + 6 + ((i * 17) % Math.max(12, w - 12));
        const sy = y - 8 + ((i * 21) % h);
        const r = i % 3 === 0 ? 2.6 : 1.9;
        return `<circle class="snow-flake snow-f${i % 3}" cx="${sx}" cy="${sy}" r="${r}" fill="#FFFFFF" opacity="0.92"/>`;
      }).join('') +
      '</g>'
      : '';
  } else if (foggy) {
    inside = skyVisible
      ? `<g class="window-fog" ${clip} data-window-weather="foggy">` +
        [0.3, 0.55, 0.78].map((fy, i) => `<ellipse class="fog-band fog-b${i}" cx="${x + w * (0.35 + i * 0.2)}" cy="${y + h * fy}" rx="${w * 0.5}" ry="${h * 0.13}" fill="#FFFFFF" opacity="${0.5 + i * 0.12}"/>`).join('') +
        '</g>'
      : '';
  } else if (overcast) {
    // 阴天（或还不知道）：白天、早晨、傍晚有一团灰白的云；夜里只有深色的天
    if (!night) {
      inside =
        `<g class="window-clouds" data-window-weather="${kind}">` +
        `<ellipse cx="${x + w * 0.38}" cy="${y + h * 0.36}" rx="${w * 0.3}" ry="${h * 0.15}" fill="${kind === 'unknown' ? '#E2E8F0' : '#F1F5F9'}" opacity="0.9"/>` +
        `<ellipse cx="${x + w * 0.62}" cy="${y + h * 0.44}" rx="${w * 0.24}" ry="${h * 0.13}" fill="${kind === 'unknown' ? '#CBD5E1' : '#E2E8F0'}" opacity="0.9"/>` +
        '</g>';
    }
  } else if (morning) {
    inside = `<circle cx="${x + 22}" cy="${y + h - 18}" r="10" fill="#FDBA74"/><circle cx="${x + 22}" cy="${y + h - 18}" r="7" fill="#FDE047"/><ellipse cx="${x + w - 24}" cy="${y + 20}" rx="12" ry="5.5" fill="#FFF7ED" opacity="0.9"/>`;
  } else if (evening) {
    inside = `<circle cx="${x + w - 20}" cy="${y + h - 16}" r="9.5" fill="#FB923C"/><circle cx="${x + w - 20}" cy="${y + h - 16}" r="6" fill="#FDE047"/><ellipse cx="${x + 24}" cy="${y + 20}" rx="12" ry="5.5" fill="#FBCFE8" opacity="0.8"/>`;
  } else {
    inside = `<circle cx="${x + 18}" cy="${y + 18}" r="8.5" fill="#FDE047"/><ellipse cx="${x + w - 24}" cy="${y + 26}" rx="13" ry="6" fill="#FFFFFF"/><ellipse cx="${x + w - 16}" cy="${y + 22}" rx="8" ry="4.8" fill="#FFFFFF"/>`;
  }

  const cState = zoneCurtainState(room, rect.zone);
  const curtainsOpen = cState.open;
  const curtainRatio = cState.ratio;
  const sunbeam =
    curtainsOpen && sunny && (time === 'day' || time === 'morning')
      ? `<defs><linearGradient id="sunbeam_${tag}_${id}" x1="0" y1="0" x2="0.2" y2="1">
           <stop offset="0%" stop-color="${morning ? '#FDE68A' : '#FFF7E0'}" stop-opacity="${(0.22 * Math.max(0.35, curtainRatio)).toFixed(2)}"/>
           <stop offset="100%" stop-color="${morning ? '#FDE68A' : '#FFF7E0'}" stop-opacity="0"/>
         </linearGradient></defs>
         <path d="M${x} ${y + h} L${x + w} ${y + h} L${x + w + 56} ${y + h + 114} Q${x + w / 2} ${y + h + 138} ${x + 12} ${y + h + 120} Z" fill="url(#sunbeam_${tag}_${id})" pointer-events="none"/>`
      : '';
  const curtainStyle = rect.curtainColor ? ` style="color:${rect.curtainColor}"` : '';
  // 根据 curtainRatio（1=全开, 0=全关）平滑计算左右窗帘遮挡宽度，支持点击开关与横向拖拽调节
  const panelW = Math.round(12 + (w / 2 - 12) * (1 - curtainRatio));
  // A window with a separate glass control leaves its middle free. Both panels share one press path.
  const curtainHit = rect.glassControl && curtainsOpen && curtainRatio >= 0.85
    ? `<path data-scene-hit="" fill="transparent" d="M${x - 14} ${y - 8}h28Q${x + 4} ${y + h / 2} ${x + 12} ${y + h + 8}H${x - 14}Z M${x + w + 14} ${y - 8}h-28Q${x + w - 4} ${y + h / 2} ${x + w - 12} ${y + h + 8}H${x + w + 14}Z"/>`
    : `<rect data-scene-hit="" x="${x - 14}" y="${y - 8}" width="${w + 28}" height="${h + 16}" fill="transparent"/>`;
  const curtainMarkup = curtainsOpen && curtainRatio >= 0.85
    ? `<g class="room-curtain is-open" data-curtains="${id}" data-open="true" data-curtain-zone="${rect.zone}" data-curtain-ratio="${curtainRatio.toFixed(2)}" data-word-en="Window" data-word-zh="${rect.wordZh}" tabindex="0" role="button" aria-label="Close the curtains 拉上窗帘"${curtainStyle}>
        ${curtainHit}
        <path d="M${x - 12} ${y - 6} L${x + 12} ${y - 6} Q${x + 2} ${y + h * 0.5} ${x + 10} ${y + h + 6} L${x - 12} ${y + h + 6} Z" fill="currentColor" stroke="#FFFFFF" stroke-width="2"/>
        <path d="M${x + w + 12} ${y - 6} L${x + w - 12} ${y - 6} Q${x + w - 2} ${y + h * 0.5} ${x + w - 10} ${y + h + 6} L${x + w + 12} ${y + h + 6} Z" fill="currentColor" stroke="#FFFFFF" stroke-width="2"/>
        <circle cx="${x + 7}" cy="${y + h * 0.55}" r="3.4" fill="#FDE047"/>
        <circle cx="${x + w - 7}" cy="${y + h * 0.55}" r="3.4" fill="#FDE047"/>
      </g>`
    : `<g class="room-curtain ${curtainsOpen ? 'is-partial' : 'is-closed'}" data-curtains="${id}" data-open="${curtainsOpen ? 'true' : 'false'}" data-curtain-zone="${rect.zone}" data-curtain-ratio="${curtainRatio.toFixed(2)}" data-word-en="Window" data-word-zh="${rect.wordZh}" tabindex="0" role="button" aria-label="${curtainsOpen ? 'Close the curtains 拉上窗帘' : 'Open the curtains 拉开窗帘'}"${curtainStyle}>
        ${curtainHit}
        <path d="M${x - 12} ${y - 6} L${x + panelW} ${y - 6} L${x + panelW} ${y + h + 6} L${x - 12} ${y + h + 6} Z" fill="currentColor" stroke="#FFFFFF" stroke-width="2"/>
        <path d="M${x + w - panelW} ${y - 6} L${x + w + 12} ${y - 6} L${x + w + 12} ${y + h + 6} L${x + w - panelW} ${y + h + 6} Z" fill="currentColor" stroke="#FFFFFF" stroke-width="2"/>
        <path d="M${x + 6} ${y - 3} V${y + h + 3} M${x + Math.max(8, panelW - 8)} ${y - 3} V${y + h + 3} M${x + w - Math.max(8, panelW - 8)} ${y - 3} V${y + h + 3} M${x + w - 6} ${y - 3} V${y + h + 3}" stroke="rgba(255,255,255,0.45)" stroke-width="2" stroke-linecap="round"/>
      </g>`;

  return `${sunbeam}<g class="room-window" data-window="${id}" data-window-zone="${rect.zone}">
      <defs>
        <linearGradient id="roomSky_${tag}_${id}" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="${outdoor ? `var(--ov-sky-top, ${skyTop})` : skyTop}"/>
          <stop offset="100%" stop-color="${outdoor ? `var(--ov-sky-horizon, ${skyBot})` : skyBot}"/>
        </linearGradient>
        <clipPath id="winClip_${tag}_${id}"><rect x="${x}" y="${y}" width="${w}" height="${h}"/></clipPath>
      </defs>
      <rect x="${x - 5}" y="${y - 5}" width="${w + 10}" height="${h + 10}" rx="8" fill="#FFFFFF" stroke="#FCD34D" stroke-width="2.4"/>
      <rect class="room-window-glass" data-window-glass="${rect.zone}" x="${x}" y="${y}" width="${w}" height="${h}" fill="url(#roomSky_${tag}_${id})"/>
      <g pointer-events="none">${inside}</g>
      <rect x="${x + w / 2 - 2}" y="${y}" width="4" height="${h}" fill="#FFFFFF" opacity="0.9" pointer-events="none"/>
      <rect x="${x}" y="${y + h / 2 - 2}" width="${w}" height="4" fill="#FFFFFF" opacity="0.9" pointer-events="none"/>
      <ellipse cx="${x + w / 2}" cy="${y + h + 3}" rx="${w / 2 + 8}" ry="5" fill="#FFFFFF" stroke="#F59E0B" stroke-width="1.6" pointer-events="none"/>
      ${curtainMarkup}
    </g>`;
}

/** 解析某分区当前应使用的地板纹理（尊重用户显式配置，缺省走五区默认材质） */
export function resolveZoneFloorPattern(room: RoomRecord, zone: HomeZoneId): HomeZoneFloorPattern {
  const configured = room.zoneStates?.[zone]?.floorPattern;
  if (configured === 'wood-staggered' || configured === 'tile-grid' || configured === 'legacy-lines') {
    return configured;
  }
  return DEFAULT_ZONE_FLOOR_PATTERNS[zone];
}

/**
 * 统一五区共享地板纹理渲染器（B02 修复 / §6.1）：
 * - 世界坐标固定纹理原点并按区域 clip，滑镜头/缩放/旋转绝不漂移错缝；
 * - wood-staggered：轻柔错缝木板（行高 24px，相邻行错开半板，板长 2 格 = 80px，无网格编辑器感）；
 * - tile-grid：柔和方砖网格（40×40 横竖缝对齐 + 微光高光）；
 * - legacy-lines：保留老版横线纹理供偏好切换。
 */
export function renderZoneFloor(
  zone: string,
  x: number,
  w: number,
  floorStart: number,
  floorFill: string,
  lineColor: string,
  pattern: HomeZoneFloorPattern,
  tag: string,
): { defs: string; markup: string } {
  const floorH = FLOOR_ROWS * CELL;
  const clipId = `floorclip_${tag}_${zone}`;
  const defs = `<clipPath id="${clipId}"><rect x="${x}" y="${floorStart}" width="${w}" height="${floorH}"/></clipPath>`;
  let texture = '';

  if (pattern === 'wood-staggered') {
    const plankH = 24;
    const plankW = CELL * 2; // 80px（2 格板长）
    const rows = Math.ceil(floorH / plankH);
    const hLines: string[] = [];
    const vLines: string[] = [];
    const startCol = Math.floor(x / plankW) - 1;
    const endCol = Math.ceil((x + w) / plankW) + 1;
    for (let r = 0; r < rows; r++) {
      const py = floorStart + r * plankH;
      if (r > 0) hLines.push(`M${x} ${py} H${x + w}`);
      const offset = (r % 2) * (plankW * 0.5);
      for (let c = startCol; c <= endCol; c++) {
        const vx = c * plankW + offset;
        if (vx > x && vx < x + w) {
          vLines.push(`M${vx} ${py} V${Math.min(floorStart + floorH, py + plankH)}`);
        }
      }
    }
    texture = `<path d="${hLines.join(' ')}" stroke="${lineColor}" stroke-opacity="0.46" stroke-width="1.5"/>
      <path d="${vLines.join(' ')}" stroke="${lineColor}" stroke-opacity="0.34" stroke-width="1.3"/>`;
  } else if (pattern === 'tile-grid') {
    const tile = CELL; // 40×40 正方形瓷砖
    const hLines: string[] = [];
    const vLines: string[] = [];
    const glints: string[] = [];
    for (let r = 1; r < FLOOR_ROWS; r++) {
      hLines.push(`M${x} ${floorStart + r * tile} H${x + w}`);
    }
    const startC = Math.ceil(x / tile);
    const endC = Math.floor((x + w) / tile);
    for (let c = startC; c <= endC; c++) {
      const vx = c * tile;
      if (vx > x && vx < x + w) {
        vLines.push(`M${vx} ${floorStart} V${floorStart + floorH}`);
      }
    }
    for (let r = 0; r < FLOOR_ROWS; r++) {
      for (let c = startC; c < endC; c++) {
        if ((r + c) % 2 === 0) {
          glints.push(`<rect x="${c * tile + 4}" y="${floorStart + r * tile + 4}" width="${tile - 8}" height="${tile - 8}" rx="4" fill="#FFFFFF" opacity="0.2"/>`);
        }
      }
    }
    texture = `${glints.join('')}
      <path d="${hLines.join(' ')} ${vLines.join(' ')}" stroke="${lineColor}" stroke-opacity="0.48" stroke-width="1.4"/>`;
  } else {
    const floorLines = Array.from({ length: FLOOR_ROWS - 1 }, (_, i) => `M${x} ${floorStart + (i + 1) * CELL} H${x + w}`).join(' ');
    texture = `<path d="${floorLines}" stroke="${lineColor}" stroke-opacity="0.58" stroke-width="2"/>`;
  }

  const markup = `<g class="zone-floor zone-floor-${pattern}" data-floor-zone="${zone}" data-floor-pattern="${pattern}" clip-path="url(#${clipId})">
    <rect x="${x}" y="${floorStart}" width="${w}" height="${floorH}" fill="${floorFill}"/>
    ${texture}
  </g>`;
  return { defs, markup };
}

/** 渲染单个分区的墙面与统一地板（已购主题保留其墙/地配色，纹理走五区统一渲染器） */
function renderZoneWallFloor(
  zone: HomeZoneId,
  x: number,
  w: number,
  floorStart: number,
  customTheme: RoomTheme | null,
  patternId: string,
  floorPattern: HomeZoneFloorPattern,
  tag: string,
  fallback: { wall: string; tileStroke?: string; floor: string; floorLine: string },
  opts?: { floorW?: number },
): { defs: string; markup: string } {
  const wallFill = customTheme ? `url(#${patternId})` : fallback.wall;
  const floorFill = customTheme ? customTheme.floor : fallback.floor;
  const lineColor = customTheme ? customTheme.floorLine : fallback.floorLine;
  const tileLines =
    !customTheme && fallback.tileStroke
      ? `<path d="M${x} 40 H${x + w} M${x} 80 H${x + w} ${Array.from({ length: Math.floor(w / 40) }, (_, i) => `M${x + (i + 1) * 40} 0 V${floorStart}`).join(' ')}" stroke="${fallback.tileStroke}" stroke-opacity="0.55" stroke-width="1.5"/>`
      : '';
  const floor = renderZoneFloor(zone, x, opts?.floorW ?? w, floorStart, floorFill, lineColor, floorPattern, tag);
  return {
    defs: floor.defs,
    markup: `<rect x="${x}" y="0" width="${w}" height="${floorStart}" fill="${wallFill}"/>
    ${tileLines}
    ${floor.markup}
    <rect x="${x}" y="${floorStart - 6}" width="${w}" height="6" fill="#FFFFFF" opacity="0.84"/>`,
  };
}

/** 绘制厨房错缝糖果地铁砖防溅墙、内置吊柜/搁架、满宽水槽橱柜与柔和抽油烟机（无贴纸感） */
function renderKitchenArchitecture(kitX: number, kitW: number, floorStart: number): string {
  const tileW = 24;
  const tileH = 14;
  const splashTop = 56;
  const splashH = floorStart - 6 - splashTop;
  const rows = Math.ceil(splashH / tileH);
  const tiles: string[] = [];
  for (let r = 0; r < rows; r++) {
    const ty = splashTop + r * tileH;
    const th = Math.min(tileH, splashTop + splashH - ty);
    const offset = (r % 2) * (tileW / 2);
    for (let x = kitX - offset; x < kitX + kitW; x += tileW) {
      const tx = Math.max(kitX, x);
      const tw = Math.min(kitX + kitW, x + tileW) - tx;
      if (tw <= 0 || th <= 0) continue;
      const alt = ((Math.round((x - kitX) / tileW) + r) % 2) === 0;
      tiles.push(`<rect x="${tx}" y="${ty}" width="${tw}" height="${th}" fill="${alt ? '#E4F7F0' : '#F3FBF8'}" stroke="${HOME_STYLE.white}" stroke-width="1.2"/>`);
      if (tw > 14 && th > 8) {
        tiles.push(`<line x1="${tx + 4}" y1="${ty + 3.5}" x2="${tx + Math.min(tw - 5, 11)}" y2="${ty + 3.5}" stroke="${HOME_STYLE.white}" stroke-width="1.2" stroke-linecap="round" opacity="0.72"/>`);
      }
    }
  }
  return `<g class="kitchen-architecture" pointer-events="none">
    <!-- 顶部薄荷奶油顶线 -->
    <rect x="${kitX}" y="0" width="${kitW}" height="7" fill="${HOME_STYLE.mint.fill}"/>
    <line x1="${kitX}" y1="7" x2="${kitX + kitW}" y2="7" stroke="${HOME_STYLE.mint.mid}" stroke-width="1.4"/>
    <!-- 错缝地铁砖防溅墙 + 奶油蜂蜜腰线 -->
    <rect x="${kitX}" y="${splashTop}" width="${kitW}" height="${splashH}" fill="${HOME_STYLE.mint.light}"/>
    ${tiles.join('')}
    <rect x="${kitX}" y="${splashTop - 4}" width="${kitW}" height="5" fill="${HOME_STYLE.cream}" stroke="#E5C89B" stroke-width="1.2"/>

    <!-- 内置上层薄荷玻璃吊柜（x=954..996，严格位于冰箱 948 与灶台 1048 之间） -->
    <g>
      <rect x="954" y="10" width="42" height="42" rx="5" fill="${HOME_STYLE.mint.fill}" stroke="${HOME_STYLE.mint.stroke}" stroke-width="1.8"/>
      <rect x="958.5" y="14.5" width="33" height="29" rx="3" fill="${HOME_STYLE.mint.soft}" stroke="${HOME_STYLE.mint.trim}" stroke-width="1.2"/>
      <!-- 柜内叠放的糖果小碗 -->
      <line x1="960" y1="30" x2="990" y2="30" stroke="${HOME_STYLE.mint.mid}" stroke-width="1.6"/>
      <path d="M965 29 Q971 33 977 29 Z" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.1"/>
      <path d="M966 25 Q971 29 976 25 Z" fill="${HOME_STYLE.gold.light}" stroke="${HOME_STYLE.gold.stroke}" stroke-width="1.1"/>
      <circle cx="983" cy="25" r="4.2" fill="${HOME_STYLE.sky.light}" stroke="${HOME_STYLE.sky.trim}" stroke-width="1.1"/>
      <path d="M967 42 Q975 45.5 983 42 Z" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.mint.stroke}" stroke-width="1.1"/>
      ${glassSheen(963, 18, 972, 34, 2, 0.72)}
      ${pastelKnob(990.5, 45.5, 2)}
    </g>

    <!-- 右侧两层暖蜜木开放置物架 + 厨具挂杆（柔化木边 + 搁板落影） -->
    <g>
      <rect x="1001" y="30" width="42" height="3.2" fill="${HOME_STYLE.wood.cast}"/>
      <rect x="1000" y="26" width="44" height="4.5" rx="2.2" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.3"/>
      <rect x="1001" y="49" width="42" height="3.2" fill="${HOME_STYLE.wood.cast}"/>
      <rect x="1000" y="45" width="44" height="4.5" rx="2.2" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.3"/>
      <!-- 上层：蜂蜜罐 + 薄荷茶罐 -->
      <rect x="1006" y="16" width="10" height="10" rx="3" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.2"/>
      <rect x="1005" y="14" width="12" height="3" rx="1.2" fill="${HOME_STYLE.wood.fill}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1"/>
      <rect x="1022" y="14.5" width="10" height="11.5" rx="2.5" fill="${HOME_STYLE.mint.mid}" stroke="${HOME_STYLE.mint.stroke}" stroke-width="1.2"/>
      <circle cx="1027" cy="20.5" r="2" fill="${HOME_STYLE.cream}"/>
      <!-- 下层：粉彩小茶壶 + 迷你香草盆 -->
      <ellipse cx="1011" cy="40" rx="6" ry="5" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.2"/>
      <path d="M1005 39 L1002 36.5 M1017 38 Q1020 38.5 1017 42" fill="none" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.2" stroke-linecap="round"/>
      <circle cx="1011" cy="34.2" r="1.4" fill="${HOME_STYLE.gold.fill}"/>
      <path d="M1032 39 V33 M1032 36 L1028 33 M1032 35 L1036 32" fill="none" stroke="${HOME_STYLE.leaf.deep}" stroke-width="1.3" stroke-linecap="round"/>
      <path d="M1027.5 39 H1036.5 L1035.2 45 H1028.8 Z" fill="${HOME_STYLE.wood.fill}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.1"/>
      <!-- 挂杆与三件和谐粉彩厨具 -->
      <line x1="998" y1="56.5" x2="1044" y2="56.5" stroke="${HOME_STYLE.wood.stroke}" stroke-width="2" stroke-linecap="round"/>
      <line x1="1006" y1="56.5" x2="1006" y2="66" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.6"/>
      <ellipse cx="1006" cy="69" rx="3.4" ry="4.6" fill="${HOME_STYLE.wood.fill}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.3"/>
      <line x1="1021" y1="56.5" x2="1021" y2="65" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.6"/>
      <rect x="1017" y="65" width="8" height="8" rx="2.5" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.3"/>
      <line x1="1036" y1="56.5" x2="1036" y2="65" stroke="${HOME_STYLE.sky.trim}" stroke-width="1.6"/>
      <circle cx="1036" cy="70" r="5" fill="${HOME_STYLE.sky.fill}" stroke="${HOME_STYLE.sky.trim}" stroke-width="1.3"/>
    </g>

    <!-- 满宽落地水槽橱柜（x=952..1046，3/4 台面落影 + 柔和木边） -->
    <g>
      <rect x="954" y="86" width="90" height="34" rx="4" fill="${HOME_STYLE.mint.fill}" stroke="${HOME_STYLE.mint.stroke}" stroke-width="1.8"/>
      <rect x="956" y="87" width="86" height="4" fill="${HOME_STYLE.mint.cast}"/>
      <rect x="959" y="92" width="38" height="23" rx="3.5" fill="${HOME_STYLE.mint.light}" stroke="${HOME_STYLE.mint.trim}" stroke-width="1.2"/>
      <rect x="1001" y="92" width="38" height="23" rx="3.5" fill="${HOME_STYLE.mint.light}" stroke="${HOME_STYLE.mint.trim}" stroke-width="1.2"/>
      ${pastelKnob(992, 103, 2.2)}${pastelKnob(1006, 103, 2.2)}
      <!-- 奶油白台面 -->
      <rect x="951" y="79" width="96" height="8.5" rx="3" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.6"/>
      <!-- 左侧砧板与水果碗 -->
      <rect x="958" y="75" width="20" height="4.5" rx="1.8" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.2"/>
      <circle cx="984" cy="71.5" r="5.2" fill="#FB8A8A" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.3"/>
      <path d="M984 66.5 Q985 61 990 62.5 Q988 66.5 984 66.5 Z" fill="${HOME_STYLE.leaf.mid}" stroke="${HOME_STYLE.leaf.deep}" stroke-width="1"/>
      <circle cx="993" cy="72.5" r="4.4" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.2"/>
      <path d="M976 74.5 Q988 81 999 74.5 Z" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.sky.trim}" stroke-width="1.3" stroke-linejoin="round"/>
      <!-- 右侧嵌入式陶瓷水槽与天蓝鹅颈龙头 -->
      <path d="M1023 78 V68 Q1023 61 1016.5 64.5" fill="none" stroke="${HOME_STYLE.sky.trim}" stroke-width="2.6" stroke-linecap="round"/>
      <circle cx="1015" cy="77.5" r="1.8" fill="${HOME_STYLE.sky.fill}" stroke="${HOME_STYLE.sky.trim}" stroke-width="1"/>
      <circle cx="1029" cy="77.5" r="1.8" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.trim}" stroke-width="1"/>
      <ellipse cx="1020" cy="80.5" rx="17" ry="4.4" fill="${HOME_STYLE.sky.light}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="1.5"/>
      <path d="M1008 80 Q1020 83 1032 80" fill="none" stroke="${HOME_STYLE.white}" stroke-width="1.4" stroke-linecap="round" opacity="0.8"/>
    </g>

    <!-- 灶台上方圆润薄荷抽油烟机（居于 x=1082） -->
    <g>
      <rect x="1070" y="0" width="24" height="24" fill="${HOME_STYLE.mint.light}" stroke="${HOME_STYLE.mint.stroke}" stroke-width="1.8"/>
      <path d="M1054 48 Q1056 26 1070 24 H1094 Q1108 26 1110 48 Z" fill="${HOME_STYLE.mint.fill}" stroke="${HOME_STYLE.mint.stroke}" stroke-width="2" stroke-linejoin="round"/>
      <rect x="1051" y="47" width="62" height="5.5" rx="2.6" fill="${HOME_STYLE.gold.mid}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.4"/>
      <circle cx="1064" cy="52.5" r="2.2" fill="${HOME_STYLE.gold.light}"/>
      <circle cx="1100" cy="52.5" r="2.2" fill="${HOME_STYLE.gold.light}"/>
      ${sparkle4(1082, 36.5, 4.2, HOME_STYLE.gold.fill)}
    </g>
  </g>`;
}

/** 5 区域连贯大宅扩展背景（卫生间 / 卧室 / 玄关 / 厨房 / 院子） */
function renderExtendedHomeBackdrop(
  content: Content,
  room: RoomRecord,
  floorStart: number,
  tag: string,
  livingTheme: RoomTheme,
  outdoor?: OutdoorView,
  surface: GardenSurface = NO_GARDEN_SURFACE,
  wardrobe?: RoomRenderOptions["bedroomV3"],
): { defs: string; markup: string } {
  const zt = room.zoneThemes ?? {};
  const themeFor = (zone: HomeZoneId): RoomTheme | null => {
    const id = zt[zone];
    return id ? (content.roomThemes.get(id) ?? null) : null;
  };
  const bathT = themeFor('bathroom');
  const bedT = themeFor('bedroom');
  const entryT = themeFor('entryway');
  const kitT = themeFor('kitchen');

  const bathZone = renderZoneWallFloor(
    'bathroom',
    -600,
    240,
    floorStart,
    bathT,
    `wallpat_${tag}_bath`,
    resolveZoneFloorPattern(room, 'bathroom'),
    tag,
    { wall: '#F0F9FF', floor: '#ECFDF5', floorLine: '#A7F3D0' },
  );
  const bedZone = renderZoneWallFloor(
    'bedroom',
    -360,
    360,
    floorStart,
    bedT,
    `wallpat_${tag}_bed`,
    resolveZoneFloorPattern(room, 'bedroom'),
    tag,
    { wall: '#F3E8FF', floor: '#FFF0E6', floorLine: '#ECC9BE' },
  );
  const zoneOf = (id: HomeZoneId) => HOME_ZONES.find((z) => z.id === id)!;
  const entryZ = zoneOf('entryway');
  const kitZ = zoneOf('kitchen');
  const entryX = entryZ.minCol * CELL;
  const entryW = (entryZ.maxCol - entryZ.minCol) * CELL;
  const kitX = kitZ.minCol * CELL;
  const kitWallRight = gardenWallCenterX(GARDEN.door.y1);
  const kitWallW = kitWallRight - kitX;
  const kitFloorBottomX = gardenWallCenterX(ROOM_H);
  const kitFloorW = kitFloorBottomX - kitX;
  const kitShellClip = `kitchenShell_${tag}`;
  const kitClipPoints = `${kitX},0 ${kitWallRight},0 ${kitWallRight},${GARDEN.door.y1} ${kitFloorBottomX},${ROOM_H} ${kitX},${ROOM_H}`;
  const entryZone = renderZoneWallFloor(
    'entryway',
    entryX,
    entryW,
    floorStart,
    entryT,
    `wallpat_${tag}_entry`,
    resolveZoneFloorPattern(room, 'entryway'),
    tag,
    { wall: '#FFF0F6', floor: '#FBE5D8', floorLine: '#E8C2B4' },
  );
  const kitZone = renderZoneWallFloor(
    'kitchen',
    kitX,
    kitWallW,
    floorStart,
    kitT,
    `wallpat_${tag}_kit`,
    resolveZoneFloorPattern(room, 'kitchen'),
    tag,
    { wall: '#FFFBEB', floor: '#FFF8E7', floorLine: '#F2D9B1' },
    { floorW: kitFloorW },
  );
  // 50 号：厨房右边接出来的连续院子（天空、草地、步道、泳池、花坛、围栏；蝴蝶与蜜蜂改由 PollinatorLayer 在 fx 层统一驱动）
  const garden = renderGardenBackdrop(tag, surface);

  const defs = [
    bathT ? wallPattern(bathT, `wallpat_${tag}_bath`) : '',
    bedT ? wallPattern(bedT, `wallpat_${tag}_bed`) : '',
    entryT ? wallPattern(entryT, `wallpat_${tag}_entry`) : '',
    kitT ? wallPattern(kitT, `wallpat_${tag}_kit`) : '',
    bathZone.defs,
    bedZone.defs,
    entryZone.defs,
    kitZone.defs,
    `<clipPath id="${kitShellClip}"><polygon points="${kitClipPoints}"/></clipPath>`,
    garden.defs,
  ].join('');

  const bedroomWindow = renderWindowBox(room, tag, {
    ...BEDROOM_WINDOW,
    id: 'bedroom',
    zone: 'bedroom',
    curtainColor: bedT?.curtain ?? livingTheme.curtain,
    wordZh: '卧室小窗',
  }, outdoor);

  const markup = `<g class="home-zones-backdrop">
    <!-- 超宽屏左右柔和延伸背景（不重复摆家具，消除大屏留白） -->
    <rect x="-900" y="0" width="300" height="${floorStart}" fill="${bathT ? bathT.wall : '#F0F9FF'}"/>
    <rect x="-900" y="${floorStart}" width="300" height="${FLOOR_ROWS * CELL}" fill="${bathT ? bathT.floor : '#ECFDF5'}"/>
    ${garden.markup}

    <!-- 最左侧：卫生间 Bathroom (-600..-360) -->
    ${bathZone.markup}
    ${!bathT ? `<g class="bath-wainscot" pointer-events="none">
      <rect x="-600" y="64" width="240" height="50" fill="#E0F5FA" opacity="0.68"/>
      <path d="M-600 81 H-360 M-600 98 H-360 ${Array.from({ length: 8 }, (_, i) => `M${-570 + i * 30} 64 V114`).join(' ')}" stroke="${HOME_STYLE.white}" stroke-width="1.3" opacity="0.82"/>
      <rect x="-600" y="60" width="240" height="4.5" fill="${HOME_STYLE.white}" stroke="${HOME_STYLE.sky.fill}" stroke-width="1"/>
    </g>` : ''}
    <!-- 卫生间柔和天蓝地垫（呼应卧室粉色地毯） -->
    <g pointer-events="none" transform="translate(-412 306)">
      <ellipse cx="0" cy="0" rx="39" ry="13" fill="${HOME_STYLE.sky.fill}" stroke="${HOME_STYLE.sky.trim}" stroke-width="1.8" opacity="0.92"/>
      <ellipse cx="0" cy="0" rx="30" ry="8.5" fill="none" stroke="${HOME_STYLE.white}" stroke-width="1.5" stroke-dasharray="4 3"/>
      ${sparkle4(0, 0, 3.2, HOME_STYLE.white)}
    </g>
    <!-- 卫生间与卧室分隔装饰柱 -->
    <g pointer-events="none">
      <rect x="-365" y="4" width="10" height="${floorStart - 4}" rx="2" fill="#FFF7FA" stroke="#F2C6DC" stroke-width="1.4"/>
      <rect x="-366" y="${floorStart - 7}" width="12" height="7" rx="1.5" fill="#FFE4F0" stroke="#F0B5D3" stroke-width="1.2"/>
    </g>

    <!-- 卧室 Bedroom (-360..0) -->
    ${bedZone.markup}
    ${bedroomWindow}
    <g pointer-events="none">
      <rect x="-5" y="4" width="10" height="${floorStart - 4}" rx="2" fill="#FFF7FA" stroke="#F2C6DC" stroke-width="1.4"/>
      <rect x="-6" y="${floorStart - 7}" width="12" height="7" rx="1.5" fill="#FFE4F0" stroke="#F0B5D3" stroke-width="1.2"/>
    </g>

    <!-- 玄关 Entryway (560..880，62 号 V3：门居中 x=720，鞋柜/手册靠左，挂包/雨伞靠右) -->
    ${entryZone.markup}
    ${!entryT ? `<g class="entryway-wainscot" pointer-events="none">
      <rect x="${entryX}" y="70" width="${entryW}" height="44" fill="#FFE4F0" opacity="0.65"/>
      <path d="${Array.from({ length: 10 }, (_, i) => `M${entryX + 16 + i * 32} 72 V112`).join(' ')}" stroke="#FFC2DF" stroke-width="1.2" opacity="0.7"/>
      <rect x="${entryX}" y="66" width="${entryW}" height="5" fill="#FFF7FA" stroke="#F2C6DC" stroke-width="1.1"/>
    </g>` : ''}
    <!-- 3/4 正交糖果绘本风鞋柜（左侧 x=608，柔蜜木边 + 顶垫落影 + 内凹鞋格） -->
    <g transform="${homePropTransform('entryway_shoe_cabinet')}" data-home-prop="entryway_shoe_cabinet" data-surface-anchor="entryway_shoe_cabinet:top" data-word-en="Shoe Cabinet" data-word-zh="鞋柜" role="button" aria-label="Shoe Cabinet 鞋柜" tabindex="0">
      ${boxShadow(-22, -4, 44, 6.5, 3.5)}
      ${cabinetFeet(-15.5, 9.5, -6, 6, 6, HOME_STYLE.wood.mid, HOME_STYLE.wood.stroke, 1.4)}
      <rect x="-21" y="-34" width="42" height="30" rx="6.5" fill="${HOME_STYLE.wood.fill}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="2"/>
      ${recessedCubby(-17, -30, 34, 11.5, { fill: HOME_STYLE.cream, stroke: HOME_STYLE.wood.stroke, castFill: HOME_STYLE.wood.cast, rx: 3, shadowH: 3, strokeWidth: 1.2 })}
      ${recessedCubby(-17, -16, 34, 11.5, { fill: HOME_STYLE.cream, stroke: HOME_STYLE.wood.stroke, castFill: HOME_STYLE.wood.cast, rx: 3, shadowH: 3, strokeWidth: 1.2 })}
      <!-- 顶部软粉坐垫（3/4 挑檐 + 落影） -->
      ${topDeck(-23, -41, 46, 8.5, { topFill: HOME_STYLE.pink.soft, lipFill: HOME_STYLE.pink.fill, stroke: HOME_STYLE.pink.stroke, castFill: HOME_STYLE.pink.cast, castH: 3.5, rx: 4, strokeWidth: 1.8, bodyInset: 3 })}
      ${sparkle4(0, -37, 2.3, HOME_STYLE.gold.fill)}
      ${orderByRecentlyWorn(content.itemsInCategory('shoes').filter((it) => !it.none && (wardrobe?.ownedItems ? wardrobe.ownedItems.includes(it.id) : it.price === 0)), wardrobe?.recentOutfitItems ?? [], '')
        .slice(0, 4).map((it, i) => `<g transform="translate(${i % 2 === 0 ? -13 : 2} ${Math.floor(i / 2) === 0 ? -30 : -16})">${renderItemIconSVG(it, 11)}</g>`).join('')}
    </g>
    <!-- 2D 正视糖果陶瓷雨伞架（右侧 x=848，保留 data-rack-umbrella 切换可见性） -->
    <g transform="${homePropTransform('entryway_umbrella_rack')}" data-home-prop="entryway_umbrella_rack" data-word-en="Umbrella Rack" data-word-zh="雨伞架" tabindex="0" role="button" aria-label="Umbrella Rack 雨伞架">
      ${groundShadow(0, -1, 13, 3)}
      <g data-rack-umbrella="true">
        <path d="M-2 -34 C-2 -47, 7 -47, 6 -36 V-12" fill="none" stroke="${HOME_STYLE.gold.deep}" stroke-width="2.6" stroke-linecap="round"/>
        <path d="M-9 -34 L0 -6 L9 -34 Q4.5 -30 0 -34 Q-4.5 -30 -9 -34 Z" fill="${HOME_STYLE.sky.mid}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="1.6" stroke-linejoin="round"/>
        <path d="M-3 -32 L0 -9 L3 -32" fill="${HOME_STYLE.sky.fill}" opacity="0.72"/>
        <!-- 可爱粉色蝴蝶结束带 -->
        <circle cx="0" cy="-21" r="2" fill="${HOME_STYLE.pink.trim}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.1"/>
        <path d="M0 -21 L-5 -24 Q-7 -21 -5 -18 Z M0 -21 L5 -24 Q7 -21 5 -18 Z" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.1" stroke-linejoin="round"/>
      </g>
      <path d="M-11 -21 H11 L8.5 -2 Q0 0 -8.5 -2 Z" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.8" stroke-linejoin="round"/>
      <rect x="-12.5" y="-24" width="25" height="5" rx="2.5" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.6"/>
      <line x1="-10" y1="-12" x2="10" y2="-12" stroke="${HOME_STYLE.gold.mid}" stroke-width="2.6"/>
      ${sparkle4(0, -12, 2.5, HOME_STYLE.gold.fill)}
    </g>
    <!-- 鞋柜上方粉红爱心挂牌 -->
    <g pointer-events="none" transform="translate(608 40)">
      <path d="M-11 14 L0 2 L11 14" fill="none" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.6" stroke-linecap="round"/>
      ${pastelKnob(0, 2, 2.1)}
      <rect x="-15" y="12" width="30" height="22" rx="6" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.8"/>
      <rect x="-11.5" y="15.5" width="23" height="15" rx="3.5" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.pink.mid}" stroke-width="1"/>
      ${heartMotif(0, 23, 5.4, HOME_STYLE.pink.mid, HOME_STYLE.pink.stroke)}
      ${sparkle4(-7.5, 19, 1.8, HOME_STYLE.gold.fill)}${sparkle4(7.5, 19, 1.8, HOME_STYLE.gold.fill)}
    </g>
    <g pointer-events="none">
      <rect x="${entryX - 5}" y="4" width="10" height="${floorStart - 4}" rx="2" fill="#FFF7FA" stroke="#F2C6DC" stroke-width="1.4"/>
      <rect x="${entryX - 6}" y="${floorStart - 7}" width="12" height="7" rx="1.5" fill="#FFE4F0" stroke="#F0B5D3" stroke-width="1.2"/>
    </g>

    <!-- 厨房后墙接到竖直墙柱，门槛以下的地板沿相邻斜边收口。 -->
    <g clip-path="url(#${kitShellClip})">
      ${kitZone.markup}
      ${renderKitchenArchitecture(kitX, kitWallW, floorStart)}
    </g>
    <g pointer-events="none">
      <rect x="${kitX - 5}" y="4" width="10" height="${floorStart - 4}" rx="2" fill="#FFF7FA" stroke="#F2C6DC" stroke-width="1.4"/>
      <rect x="${kitX - 6}" y="${floorStart - 7}" width="12" height="7" rx="1.5" fill="#FFE4F0" stroke="#F0B5D3" stroke-width="1.2"/>
    </g>
    ${renderGardenDoorThreshold()}
  </g>`;

  return { defs, markup };
}

/** 5 区域大宅自带可交互设施（无静态贴字，统一带 data-word-en / data-word-zh） */
function extendedHomeProps(
  content: Content,
  room: RoomRecord,
  pantryCount = 0,
  seat?: SeatTarget | null,
  opts?: RoomRenderOptions,
  tag = 'r',
): Array<{ sortY: number; markup: string }> {
  // 57 号 M3：餐桌 / 左右餐椅在画面上的脚点取自实体注册表的那一份世界坐标（homeEntities.HOME_CALIBRATED），不再手抄
  const chairL = homeCalibratedArtOrigin('home_chair_l')!;
  const chairR = homeCalibratedArtOrigin('home_chair_r')!;
  const dining = homeCalibratedArtOrigin('home_dining')!;
  const washingHands = seat?.kind === 'sink' && seat.fx === 'wash';
  const washingFace = seat?.kind === 'sink' && seat.fx === 'wash_face';
  const sinkWater = washingHands
    ? `<g class="sink-water-fx" data-sink-fx="wash_hands">
        <path d="M-2 -74 Q0 -62 -2 -52" fill="none" stroke="#38BDF8" stroke-width="4" stroke-linecap="round"/>
        <circle cx="-10" cy="-54" r="4" fill="#FFFFFF" stroke="#7DD3FC" stroke-width="1.2"/>
        <circle cx="8" cy="-58" r="5" fill="#E0F2FE" stroke="#38BDF8" stroke-width="1.2"/>
        <circle cx="2" cy="-64" r="3.2" fill="#FFFFFF" stroke="#BAE6FD" stroke-width="1"/>
      </g>`
    : washingFace
      ? `<g class="sink-water-fx sink-face-fx" data-sink-fx="wash_face">
          <path d="M-2 -74 Q0 -60 -2 -52" fill="none" stroke="#38BDF8" stroke-width="4.5" stroke-linecap="round"/>
          <path d="M-16 -78 Q-8 -88 0 -80 Q8 -88 16 -78" fill="none" stroke="#7DD3FC" stroke-width="2.2" stroke-linecap="round" opacity="0.9"/>
          <circle cx="-15" cy="-84" r="4.5" fill="#FFFFFF" stroke="#38BDF8" stroke-width="1.2"/>
          <circle cx="15" cy="-86" r="5" fill="#E0F2FE" stroke="#38BDF8" stroke-width="1.2"/>
          <circle cx="0" cy="-94" r="3.6" fill="#FFFFFF" stroke="#BAE6FD" stroke-width="1.1"/>
        </g>`
      : '';
  const isFlushing = Boolean(opts?.toiletFlushing || (seat?.kind === 'toilet' && seat.fx === 'flush'));

  return [
    // ───────── 卫生间：镜子台盆（洗手，默认居中） ─────────
    {
      sortY: 174,
      markup: `<g class="room-prop home-zone-prop" data-home-prop="bath_sink" data-word-en="Washbasin" data-word-zh="镜子台盆" data-sort-y="174" tabindex="0" role="button" aria-label="Washbasin 洗手台" transform="${homePropTransform('bath_sink')}">
        <path data-scene-hit="" d="M-24 -102a24 28 0 1 1 48 0q0 19 -16 26L23 -72L25 -57H27L24 -42V-7Q24 1 16 1H-16Q-24 1 -24 -7V-42L-27 -57L-25 -76H-10Q-24 -83 -24 -102Z" fill="transparent"/>
        <!-- 浴室椭圆形梳妆镜 -->
        <ellipse cx="0" cy="-102" rx="23" ry="27" fill="${HOME_STYLE.gold.mid}" stroke="${HOME_STYLE.gold.stroke}" stroke-width="2.2"/>
        <ellipse cx="0" cy="-102" rx="19.5" ry="23.5" fill="${HOME_STYLE.sky.light}" stroke="${HOME_STYLE.sky.mid}" stroke-width="1.4"/>${mirrorGlass(0, -102, 18.5, 22.5, 0)}
        <path d="M-9 -115 L6 -98 M-3 -119 L10 -105" stroke="#FFFFFF" stroke-width="2.4" stroke-linecap="round" opacity="0.78"/>
        <!-- 水龙头与皂液瓶 / 漱口杯 -->
        <path d="M0 -56 V-69 Q0 -75 -6 -73" fill="none" stroke="${HOME_STYLE.sky.trim}" stroke-width="3.2" stroke-linecap="round"/>
        <rect x="13" y="-68" width="10" height="13" rx="4" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.3"/>
        <path d="M18 -68 V-72 H21" fill="none" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.5" stroke-linecap="round"/>
        <path d="M-19 -62 L-23 -76 M-15 -62 L-13 -74" stroke="${HOME_STYLE.mint.aqua}" stroke-width="2" stroke-linecap="round"/>
        <path d="M-25 -68 H-11 L-13 -55 H-23 Z" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.3" stroke-linejoin="round"/>
        <!-- 陶瓷台盆与储物柜（贴地影 + 台盆落影） -->
        ${boxShadow(-24, -4, 48, 7, 4)}
        <rect x="-24" y="-42" width="48" height="42" rx="8" fill="${HOME_STYLE.mint.fill}" stroke="${HOME_STYLE.mint.aqua}" stroke-width="2"/>
        <rect x="-22" y="-41" width="44" height="5" fill="${HOME_STYLE.mint.cast}" pointer-events="none"/>
        <rect x="-20" y="-36" width="17.5" height="30" rx="3.5" fill="${HOME_STYLE.mint.light}" stroke="${HOME_STYLE.mint.trim}" stroke-width="1.2"/>
        <rect x="2.5" y="-36" width="17.5" height="30" rx="3.5" fill="${HOME_STYLE.mint.light}" stroke="${HOME_STYLE.mint.trim}" stroke-width="1.2"/>
        <path d="M-26 -56 H26 Q24 -38 0 -38 Q-24 -38 -26 -56 Z" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="2.1"/>
        ${pastelKnob(-6.5, -21, 2.3)}${pastelKnob(6.5, -21, 2.3)}
        ${sinkWater}
      </g>`,
    },
    // ───────── 卫生间：毛巾架（可取下毛巾擦脸，默认靠右） ─────────
    {
      sortY: 148,
      markup: `<g class="room-prop home-zone-prop" data-home-prop="bath_towel" data-towel-wiping="${opts?.towelWiping ? 'true' : 'false'}" data-word-en="Towel" data-word-zh="毛巾架" data-sort-y="148" tabindex="0" role="button" aria-label="Towel 毛巾架" transform="${homePropTransform('bath_towel')}">
        <g>
          <path d="M-32 -92 H32" stroke="${HOME_STYLE.wood.deep}" stroke-width="4" stroke-linecap="round"/>
          <path d="M-32 -92 H32" stroke="${HOME_STYLE.gold.mid}" stroke-width="2" stroke-linecap="round"/>
          ${
            opts?.towelWiping
              ? `<g opacity="0.35"><rect x="-26" y="-95" width="24" height="38" rx="5" fill="${HOME_STYLE.gold.light}" stroke="${HOME_STYLE.gold.stroke}" stroke-width="1.5" stroke-dasharray="3 3"/></g>`
              : `<rect x="-26" y="-95" width="24" height="38" rx="5" fill="${HOME_STYLE.gold.light}" stroke="${HOME_STYLE.gold.stroke}" stroke-width="1.7"/><path d="M-24 -64 H-4" stroke="${HOME_STYLE.white}" stroke-width="2.6" stroke-linecap="round"/>${sparkle4(-14, -77, 2.8, HOME_STYLE.pink.mid)}`
          }
          <rect x="3" y="-95" width="22" height="45" rx="5" fill="${HOME_STYLE.mint.fill}" stroke="${HOME_STYLE.mint.aqua}" stroke-width="1.7"/>
          <path d="M5 -57 H23" stroke="${HOME_STYLE.white}" stroke-width="2.6" stroke-linecap="round"/>
          ${heartMotif(14, -74, 2.8, HOME_STYLE.pink.mid)}
        </g>
      </g>`,
    },
    {
      sortY: HOME_TOILET.y,
      markup: `<g class="room-prop home-zone-prop" data-home-prop="bath_toilet" data-word-en="${TOILET.noun.en}" data-word-zh="${TOILET.noun.zh}" data-sort-y="${HOME_TOILET.y}" tabindex="0" role="button" aria-label="${TOILET.noun.en} ${TOILET.noun.zh}" transform="translate(${HOME_TOILET.x} ${HOME_TOILET.y})">
        ${renderToiletSVG(isFlushing)}
      </g>`,
    },
    // ───────── 卫生间：泡泡大浴缸（B07 单一实体拆前/后两层 + M2 实时放水与水位上升） ─────────
    {
      sortY: 278,
      markup: (() => {
        const waterOn = Boolean(opts?.bathtubWaterOn);
        const level = Math.max(0.15, Math.min(1, opts?.bathtubWaterLevel ?? 0.65));
        const waterRy = (6 + level * 7).toFixed(1);
        const waterY = (-36 - level * 6).toFixed(1);
        const stream = waterOn
          ? `<path class="bath-water-stream" d="M22 -60 Q20 -50 18 ${waterY}" fill="none" stroke="#38BDF8" stroke-width="4.2" stroke-linecap="round"/>
             <circle cx="18" cy="${waterY}" r="5" fill="#E0F2FE" opacity="0.88"/>`
          : '';
        return `<g class="room-prop home-zone-prop" data-home-prop="bath_tub" data-bathtub-layer="back" data-bathtub-water-on="${waterOn ? 'true' : 'false'}" data-bathtub-water-level="${level.toFixed(2)}" data-word-en="Bathtub" data-word-zh="大浴缸" data-sort-y="278" tabindex="0" role="button" aria-label="Bathtub 浴缸洗澡" transform="${homePropTransform('bath_tub')}">
          <!-- The transparent front shell shares this owner's single silhouette. The bevel leaves the floor beside the feet free. -->
          <path data-scene-hit="" d="M-43 -42Q-43 -47 -35 -49V-56Q-35 -60 -31 -60V-64H-25V-61H-28V-59Q-24 -59 -24 -55V-54Q-22 -57 -20 -57V-60H-14V-57L-17 -56Q-14 -56 -13 -53Q0 -57 13 -53L20 -52L30 -49V-58Q30 -63 23 -60Q20 -59 20 -63Q34 -70 34 -58V-49Q43 -47 43 -42C43 -21 38 -12 29 -8L33 -5V-1Q33 2 30 2H25Q22 2 22 -1V-5Q0 0 -22 -5V-1Q-22 2 -25 2H-30Q-33 2 -33 -1V-5L-29 -8C-38 -12 -43 -21 -43 -42Z" fill="transparent"/>
          <g pointer-events="none">
            <rect x="-34" y="-59" width="8.5" height="16" rx="3.2" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.3"/>
            <rect x="-23.5" y="-56" width="9" height="14" rx="3.2" fill="${HOME_STYLE.mint.mid}" stroke="${HOME_STYLE.mint.stroke}" stroke-width="1.3"/>
            <path d="M-29.5 -60 V-63 H-25.5 M-19 -56 V-59 H-15" fill="none" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.8" stroke-linecap="round"/>
          </g>
          <!-- 浴缸暖金水龙头与动态水面 -->
          <path d="M32 -42 V-58 Q32 -66 22 -62" fill="none" stroke="${HOME_STYLE.gold.deep}" stroke-width="4.2" stroke-linecap="round"/>
          <path d="M32 -42 V-58 Q32 -66 22 -62" fill="none" stroke="${HOME_STYLE.gold.mid}" stroke-width="2.2" stroke-linecap="round"/>
          <ellipse cx="0" cy="${waterY}" rx="42" ry="${waterRy}" fill="${HOME_STYLE.sky.fill}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="2.2"/>
          ${stream}
          <circle cx="-18" cy="-46" r="6" fill="#FFFFFF" opacity="0.88"/>
          <circle cx="14" cy="-45" r="5.5" fill="#FFFFFF" opacity="0.88"/>
        </g>`;
      })(),
    },
    {
      sortY: 284,
      markup: (() => {
        const bathing = seat?.kind === 'bathtub';
        const foam = opts?.bathtubFoam ?? (bathing ? { level: 1, fading: false, fresh: false, elapsedFadeMs: 0, remainingMs: 0 } : null);
        const duckX = bathing ? 21 : -6;
        const duckY = bathing ? -50 : -48;
        return `<g class="bathtub-front-shell" data-bathtub-layer="front" data-bathtub-shell="1" data-sort-y="284" pointer-events="none" transform="${homePropTransform('bath_tub')}">
          ${groundShadow(0, 1, 38, 4.5)}
          ${
            foam
              ? renderBathFoam(foam)
              : `<circle cx="-16" cy="-43" r="6.5" fill="#FFFFFF" opacity="0.92"/>
             <circle cx="14" cy="-42" r="5.5" fill="#FFFFFF" opacity="0.92"/>`
          }
          <path d="M-42 -42 C-42 -12, -30 -4, 0 -4 C30 -4, 42 -12, 42 -42 Z" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="2.4"/>
          <path d="M-34 -34 C-32 -18, -22 -11, -8 -10" fill="none" stroke="${HOME_STYLE.sky.light}" stroke-width="3" stroke-linecap="round"/>
          ${sparkle4(18, -20, 3.6, HOME_STYLE.sky.mid)}
          <rect x="-32" y="-5" width="9" height="6.5" rx="3" fill="${HOME_STYLE.gold.mid}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.3"/>
          <rect x="23" y="-5" width="9" height="6.5" rx="3" fill="${HOME_STYLE.gold.mid}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.3"/>
          <circle cx="${duckX}" cy="${duckY}" r="5.2" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.2"/>
          <circle cx="${duckX + 1.5}" cy="${duckY - 1.2}" r="0.9" fill="#4A2511"/>
          <path d="M${duckX + 4} ${duckY} L${duckX + 9} ${duckY + 1} L${duckX + 5} ${duckY + 3} Z" fill="#FB923C"/>
        </g>`;
      })(),
    },
    // ───────── 卧室 V3：床头柜+台灯 / 可开合衣柜 / 可盖被床 / 实时倒影镜 / 可开合玩具箱 ─────────
    ...(() => {
      const v3 = opts?.bedroomV3;
      const bedroomLightOn = Boolean(room.zoneStates?.bedroom?.lightOn);
      const ownedSet = new Set(v3?.ownedItems ?? []);
      const isOwned = (it: ItemDef) => Boolean(it.none || (v3?.ownedItems ? ownedSet.has(it.id) : it.price === 0));
      const worn = opts?.character?.outfit ?? {
        hairStyle: 'hair_long', hairColor: 'hairc_yellow', dress: 'dress_pink',
        top: 'top_none', bottom: 'bottom_none', outerwear: 'outerwear_none',
        shoes: 'shoes_pink',
        socks: 'socks_none', gloves: 'gloves_none',
        crown: 'crown_gold', bag: 'bag_none', wings: 'wings_none', wand: 'wand_none',
        lips: 'lips_natural', blush: 'blush_pink', eyeshadow: 'eyes_none',
      };
      // 衣柜优先挂出上一次穿过的：现在身上这件排第一，其后是最近穿过的，最后才轮到目录顺序
      const recentWorn = v3?.recentOutfitItems ?? [];
      const ownedIn = (category: ItemCategory): ItemDef[] => content.itemsInCategory(category).filter((it) => !it.none && isOwned(it));
      const byRecent = (items: ItemDef[], current: string): ItemDef[] => orderByRecentlyWorn(items, recentWorn, current);
      const ownedDresses = byRecent(ownedIn('dress'), worn.dress);
      const ownedAccessories = ownedIn('accessory');
      const ownedShelf = [
        byRecent(ownedIn('shoes').filter((it) => it.slot === 'shoes'), worn.shoes)[0],
        // 搁板第二格是头饰：先放最近戴过的王冠，一顶王冠都没有时才放别的配饰
        byRecent(ownedAccessories.filter((it) => it.slot === 'crown'), worn.crown)[0] ??
          byRecent(ownedAccessories.filter((it) => it.slot !== 'crown'), worn.bag)[0],
      ].filter((it): it is ItemDef => Boolean(it));
      const sleepingOnBedroomBed = opts?.charAction === 'sleep' && opts?.sleepBed?.id === 'bedroom_bed';
      const boxCount = itemsInContainer(room.sceneItems ?? [], TOYBOX_OWNER).length;
      return [
        {
          sortY: 168,
          markup: renderBedroomWardrobeSVG({
            open: Boolean(v3?.wardrobeOpen),
            ownedDresses,
            ownedShelf,
            worn,
          }),
        },
        {
          sortY: 272,
          markup: renderBedroomNightstandAndLampSVG(bedroomLightOn, tag),
        },
        {
          sortY: 284,
          markup: (() => {
            const st = v3?.bedState?.('bedroom_bed') ?? {
              blanketOn: v3?.bedBlanketOn ?? true,
              pillowSide: v3?.bedPillowSide ?? 'left',
            };
            return renderBedroomBedSVG({
              sleeping: sleepingOnBedroomBed,
              blanketOn: st.blanketOn,
              pillowSide: st.pillowSide,
            });
          })(),
        },
        {
          sortY: 168,
          markup: renderBedroomMirrorSVG({
            look: opts?.character,
            content,
            twirling: Boolean(v3?.mirrorTwirling),
            floorSit: opts?.charAction === 'sit_floor',
            playerPose: opts?.charPose,
            petPose: opts?.petPose,
            pet: opts?.pet,
            playerSleeping: Boolean(opts?.sleepBed),
            tag,
          }),
        },
        {
          sortY: 292,
          markup: renderBedroomToyboxSVG({
            open: Boolean(v3?.toyboxOpen),
            itemCount: boxCount,
            capacity: TOYBOX_MAX_CAPACITY,
          }),
        },
      ];
    })(),
    // ───────── 玄关：墙面底沿精准贴合墙地分界 y=120（B05 修复），支持推门开启态 ─────────
    {
      sortY: WALL_ROWS * CELL,
      markup: (() => {
        const doorY = WALL_ROWS * CELL; // 120
        const isOpen = Boolean(opts?.doorOpen);
        return `<g class="room-prop home-zone-prop home-front-door${isOpen ? ' is-open' : ''}" data-home-prop="front-door" data-door-open="${isOpen ? 'true' : 'false'}" data-word-en="Door" data-word-zh="家门" data-sort-y="${doorY}" tabindex="0" role="button" aria-label="Door 出门去小镇" transform="${homePropTransform('front-door')}">
          ${renderHomeFrontDoorInnerSVG(isOpen)}
        </g>`;
      })(),
    },
    // ───────── 玄关 Welcome 欢迎地垫（B14 修复：恢复地垫 artwork 中的 Welcome 字样，可点读） ─────────
    {
      sortY: WALL_ROWS * CELL + 1,
      markup: `<g class="room-prop home-zone-prop home-doormat" data-home-prop="entryway_mat" data-word-en="Doormat" data-word-zh="欢迎地垫" data-sort-y="${WALL_ROWS * CELL + 1}" tabindex="0" role="button" aria-label="Welcome Doormat 欢迎地垫" transform="${homePropTransform('entryway_mat')}">
        ${groundShadow(0, 3, 51, 19, 'rgba(190,65,120,0.12)')}
        <rect x="-50" y="-20" width="100" height="40" rx="14" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.pink.mid}" stroke-width="1.6"/>
        <rect x="-46" y="-16" width="92" height="32" rx="11" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.8"/>
        <rect x="-41" y="-11.5" width="82" height="23" rx="8" fill="none" stroke="${HOME_STYLE.pink.soft}" stroke-width="1.5" stroke-dasharray="4 3"/>
        ${sparkle4(-31, 0, 2.5, HOME_STYLE.gold.light)}${sparkle4(31, 0, 2.5, HOME_STYLE.gold.light)}
        <text x="0" y="4" text-anchor="middle" font-size="11.5" font-weight="900" fill="#FFFFFF" letter-spacing="0.4" data-artwork-text="true">Welcome</text>
      </g>`,
    },
    // ───────── 玄关挂包架（Doc 40 §4：木质横杆 + 2 个真实物理挂钩，直接画实际挂着的包，无固定图标/数字角标） ─────────
    {
      sortY: 168,
      markup: (() => {
        const hooks: readonly [BagInstance | null, BagInstance | null] = opts?.homeRackHooks ?? [null, null];
        return `<g class="room-prop home-zone-prop home-bag-rack" data-home-prop="entryway_bag_rack" data-word-en="Bag Rack" data-word-zh="玄关挂包架" data-sort-y="168" tabindex="0" role="button" aria-label="Bag Rack 玄关挂包架" transform="${homePropTransform('entryway_bag_rack')}">
          ${renderHomeBagRackInnerSVG(hooks, opts?.selectedRackHook ?? null)}
        </g>`;
      })(),
    },
    // ───────── 玄关实体书：小镇居民手册（Doc 38 M7b §16.3 book.town_guide，永远可达不可删） ─────────
    {
      sortY: 262,
      markup: `<g class="room-prop home-zone-prop home-town-guide" data-home-prop="town_guide_book" data-asset-id="book.town_guide" data-word-en="Town Guide Book" data-word-zh="小镇居民手册" data-sort-y="262" tabindex="0" role="button" aria-label="Town Guide Book 小镇居民手册" transform="${homePropTransform('town_guide_book')}">
        ${boxShadow(-19, -4, 38, 6.5, 3.5)}
        <!-- 暖蜜木阅读小几（3/4 宽桌面 + 台檐落影 + 柔蜜木边） -->
        <rect x="-15" y="-30" width="5" height="29" rx="2.2" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.4"/>
        <rect x="10" y="-30" width="5" height="29" rx="2.2" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.4"/>
        <rect x="-13" y="-12" width="26" height="4.2" rx="2" fill="${HOME_STYLE.wood.fill}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.2"/>
        ${topDeck(-22, -39, 44, 9.5, { topFill: HOME_STYLE.cream, lipFill: HOME_STYLE.wood.fill, stroke: HOME_STYLE.wood.stroke, castFill: HOME_STYLE.wood.cast, castH: 3.5, rx: 4, strokeWidth: 1.7, bodyInset: 6 })}
        <!-- 摊开的绘本风天蓝紫封面居民手册 -->
        <path d="M-16 -38 L-1 -42 L-1 -58 L-16 -54 Z" fill="${HOME_STYLE.sky.soft}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.6" stroke-linejoin="round"/>
        <path d="M16 -38 L1 -42 L1 -58 L16 -54 Z" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.lavender.stroke}" stroke-width="1.6" stroke-linejoin="round"/>
        <line x1="0" y1="-42" x2="0" y2="-58" stroke="${HOME_STYLE.gold.stroke}" stroke-width="2"/>
        <path d="M-12 -50 H-4 M-12 -46 H-5 M4 -50 H12 M4 -46 H11" stroke="${HOME_STYLE.sky.trim}" stroke-width="1.4" stroke-linecap="round"/>
        <path d="M1 -42 L4 -32 L7 -35 L4 -42 Z" fill="${HOME_STYLE.pink.trim}"/>
        ${sparkle4(0, -63, 4.8, HOME_STYLE.gold.fill)}
      </g>`,
    },
    // ───────── 厨房：冰箱（无静态贴字，食材数>0显示小徽章） ─────────
    {
      sortY: 174,
      markup: `<g class="room-prop home-zone-prop" data-home-prop="fridge" data-word-en="Fridge" data-word-zh="冰箱" data-sort-y="174" tabindex="0" role="button" aria-label="Fridge 智能冰箱" transform="${homePropTransform('fridge')}">
        ${renderHomeFridgeInnerSVG(pantryCount, opts?.bedroomV3?.isContainerOpen?.({ kind: 'builtin', id: 'fridge' }))}
      </g>`,
    },
    // ───────── 厨房：复古奶油薄荷魔法灶台（3/4 灶台深台面 + 落影 + 内凹烤箱窗） ─────────
    {
      sortY: 174,
      markup: `<g class="room-prop home-zone-prop" data-home-prop="stove" data-word-en="Stove" data-word-zh="魔法灶台" data-sort-y="174" tabindex="0" role="button" aria-label="Stove 魔法灶台" transform="${homePropTransform('stove')}">
        ${boxShadow(-33, -4, 66, 8, 4.5)}
        ${cabinetFeet(-25, 18, -5, 7, 5.5, HOME_STYLE.mint.mid, HOME_STYLE.mint.stroke, 1.4)}
        <rect x="-33" y="-68" width="66" height="64" rx="10" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.mint.stroke}" stroke-width="2.2"/>
        <!-- 3/4 俯视薄荷灶面 + 台沿落影 -->
        ${topDeck(-34, -77, 68, 17, { topFill: HOME_STYLE.mint.soft, lipFill: HOME_STYLE.mint.light, stroke: HOME_STYLE.mint.stroke, castFill: HOME_STYLE.mint.cast, castH: 4, rx: 6, strokeWidth: 2, bodyInset: 3 })}
        <ellipse cx="-10" cy="-68" rx="10.5" ry="4" fill="#FDBA74" stroke="#FB923C" stroke-width="1.2"/>
        <ellipse cx="14" cy="-68" rx="9" ry="3.6" fill="${HOME_STYLE.sky.fill}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="1.2"/>
        <!-- 粉色珐琅小炖锅 + 袅袅热气 -->
        <g>
          <path d="M-14 -92 Q-16 -96 -12 -99 M-6 -91 Q-4 -95 -8 -98" fill="none" stroke="${HOME_STYLE.pink.fill}" stroke-width="1.5" stroke-linecap="round" opacity="0.85"/>
          <path d="M-24 -81 H-21 M2 -81 H5" stroke="${HOME_STYLE.pink.stroke}" stroke-width="2.6" stroke-linecap="round"/>
          <rect x="-21" y="-85" width="24" height="17" rx="5.5" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.8"/>
          <path d="M-22 -84 Q-9 -92 4 -84 Z" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.6" stroke-linejoin="round"/>
          ${pastelKnob(-9, -89.5, 2)}
          <line x1="-17" y1="-79" x2="-17" y2="-73" stroke="${HOME_STYLE.white}" stroke-width="1.7" stroke-linecap="round" opacity="0.72"/>
        </g>
        <!-- 右侧奶油黄小水壶 -->
        <g>
          <path d="M9 -77 L5.5 -81" stroke="${HOME_STYLE.gold.deep}" stroke-width="2.2" stroke-linecap="round"/>
          <path d="M22 -80 Q27 -78 23 -72" fill="none" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.8" stroke-linecap="round"/>
          <ellipse cx="16" cy="-73" rx="7.5" ry="6.5" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.6"/>
          <path d="M12 -78.5 Q16 -82.5 20 -78.5" fill="none" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.6"/>
          <circle cx="16" cy="-81.2" r="1.5" fill="${HOME_STYLE.pink.mid}"/>
        </g>
        <!-- 三颗马卡龙旋钮 -->
        <circle cx="-15" cy="-50" r="3.4" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.3"/>
        <circle cx="-15" cy="-50" r="1.1" fill="${HOME_STYLE.white}"/>
        <circle cx="0" cy="-50" r="3.4" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.3"/>
        <circle cx="0" cy="-50" r="1.1" fill="${HOME_STYLE.white}"/>
        <circle cx="15" cy="-50" r="3.4" fill="${HOME_STYLE.mint.mid}" stroke="${HOME_STYLE.mint.stroke}" stroke-width="1.3"/>
        <circle cx="15" cy="-50" r="1.1" fill="${HOME_STYLE.white}"/>
        <!-- 暖光烤箱门与小派 -->
        <rect x="-25" y="-42" width="50" height="33" rx="7" fill="${HOME_STYLE.mint.light}" stroke="${HOME_STYLE.mint.stroke}" stroke-width="1.7"/>
        <rect x="-15" y="-39" width="30" height="3.8" rx="1.9" fill="${HOME_STYLE.gold.mid}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.2"/>
        ${recessedCubby(-19, -32, 38, 18, { fill: HOME_STYLE.gold.light, stroke: HOME_STYLE.gold.stroke, castFill: HOME_STYLE.gold.cast, rx: 5, shadowH: 4, strokeWidth: 1.5 })}
        <path d="M-9 -19 H9 L7 -14 H-7 Z" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1"/>
        <path d="M-8 -19 Q0 -26 8 -19 Z" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1"/>
        ${glassSheen(-13, -29, -5, -17, 2.2, 0.72)}
      </g>`,
    },
    // 左右餐椅共用同一份画稿和命中面，实例变换同时决定朝向和脚点（柔化木边 + 椅垫厚沿）
    ...[chairL, chairR].map(chair => ({
      sortY: chair.y,
      markup: `<g class="room-prop home-zone-prop" data-home-prop="${chair.owner}" data-home-instance="${chair.instanceId}" data-word-en="Chair" data-word-zh="高餐椅" data-sort-y="${chair.y}" tabindex="0" role="button" aria-label="Chair 餐椅" transform="translate(${chair.x} ${chair.y}) scale(${chair.scaleX} ${chair.scaleY})">
        <path data-scene-hit="" d="M-17 -58Q-17 -64 -12 -63Q-6 -63 -6 -58V-32H12Q17 -32 17 -27V-23L15 -21V0H8V-8H-8V0H-15V-21L-17 -23Z" fill="transparent"/>
        ${groundShadow(0, -1, 15.5, 3.2, HOME_STYLE.shadowDeep)}
        <rect x="-16" y="-62" width="8.5" height="36" rx="4.2" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.9"/>
        <rect x="-14" y="-26" width="5.5" height="26" rx="2.5" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.5"/>
        <rect x="8.5" y="-26" width="5.5" height="26" rx="2.5" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.5"/>
        <line x1="-11.5" y1="-10" x2="11.5" y2="-10" stroke="${HOME_STYLE.wood.stroke}" stroke-width="2.2" stroke-linecap="round"/>
        <rect x="-16" y="-31" width="32" height="9.5" rx="4.5" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.9"/>
        <line x1="-10" y1="-28" x2="10" y2="-28" stroke="${HOME_STYLE.white}" stroke-width="1.4" stroke-linecap="round" opacity="0.72"/>
      </g>`,
    })),
    {
      sortY: dining.y,
      markup: `<g class="room-prop home-zone-prop" data-home-prop="${dining.owner}" data-home-instance="${dining.instanceId}" data-surface-anchor="dining:top" data-word-en="Dining Table" data-word-zh="高餐桌" data-sort-y="${dining.y}" tabindex="0" role="button" aria-label="${diningTableLabel(opts?.tableFood ?? [])}" transform="translate(${dining.x} ${dining.y})">
        ${boxShadow(-44, -4, 88, 9, 5)}
        ${[-32, 32].map(x => `<g transform="translate(${x} 0)">
          <rect x="-4" y="-47" width="8" height="47" rx="3.6" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.8"/>
          <rect x="-4" y="-26" width="8" height="6" fill="${HOME_STYLE.wood.cast}" pointer-events="none"/>
          <path d="M-1.5 -20V-6" stroke="${HOME_STYLE.wood.light}" stroke-width="1.5" stroke-linecap="round"/>
        </g>`).join('')}
        <rect x="-29" y="-16" width="58" height="4.2" rx="2" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.3"/>
        <rect x="-61" y="-74" width="122" height="50" rx="20" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="2.1"/>
        <rect x="-61" y="-79" width="122" height="49" rx="20" fill="${HOME_STYLE.wood.light}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="2.1"/>
        <rect x="-54" y="-75" width="108" height="41" rx="16" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.pink.mid}" stroke-width="1.3" stroke-dasharray="3 2"/>
        <path d="M-42 -27H42" stroke="${HOME_STYLE.cream}" stroke-width="1.4" stroke-linecap="round"/>
        <g data-table-settings="" aria-hidden="true" pointer-events="none">${renderTableSettings(content, opts?.tableFood ?? [])}</g>
      </g>`,
    },
  ];
}

/** 家具的摆放变换：底边中心对齐占地底边中心；镜像用 scale(-1 1) */
export function furnitureTransform(def: FurnitureDef, p: Pick<PlacedFurniture, 'x' | 'y' | 'rotation'>): string {
  const t = homeFurnitureTransform(def, p);
  const localX = -def.artW / 2;
  const localY = def.h * CELL / 2 - def.artH;
  if (t.rotation) return `translate(${t.x} ${t.y}) rotate(${t.rotation}) translate(${localX} ${localY})`;
  return `translate(${t.x + localX * t.scaleX} ${t.y + localY})${t.scaleX < 0 ? ' scale(-1 1)' : ''}`;
}

const INTERACT_VERB: Record<string, string> = {
  sleep: '睡觉或起床',
  light: '开关灯',
  open: '打开或关上',
  sit: '坐下或起来',
  tea: '摆上或收起茶点',
  mirror: '自由换装',
  music: '听一听',
  bake: '做美食',
  bloom: '让鲜花开放或合上',
  bubbles: '搓出泡泡或放掉',
};
const TOGGLE_FLAG: Record<string, string> = { light: 'on', sleep: 'sleeping', open: 'open', sit: 'sitting', tea: 'tea', bloom: 'bloom', bubbles: 'bubbles' };

function furnitureSortY(def: FurnitureDef, p: PlacedFurniture): number {
  const { h } = sizeOf(def, p.rotation);
  return (p.y + WALL_ROWS + h) * CELL + p.z * 0.1;
}

function furnitureGroup(def: FurnitureDef, p: PlacedFurniture, theme: RoomTheme, selected: boolean, arrange: boolean, photoFrames?: { photo: string | null; label: string }[]): string {
  const body = strip(renderFurnitureSVG(def, { accent: theme.accent, state: p.state, photoFrames, rotation:p.rotation }));
  const focusable = def.id==='teddy'|| arrange || def.interactive.length > 0 || def.id === 'clock' || def.id === 'toybox' || def.id === 'photo_wall';
  const key = def.interactive[0];
  const pressed = !arrange && key && (p.state as Record<string, unknown>)[TOGGLE_FLAG[key]] === true;
  const wordEn = furnitureWordEn(def);
  const focusAttrs = focusable
    ? ` tabindex="0" role="button" aria-label="${arrange ? `选中${def.name}` : `${def.name}：按回车${INTERACT_VERB[key] ?? '看看'}`}"${
        selected || pressed ? ' aria-pressed="true"' : ''
      }`
    : '';
  const sortY = furnitureSortY(def, p);
  return `<g class="furn${def.interactive.length || def.id === 'teddy' || def.id === 'clock' || def.id === 'photo_wall' ? ' furn-interactive' : ''}${selected ? ' is-selected' : ''}${def.layer === 'rug' ? ' furn-flat' : ''}" data-id="${p.instanceId}" data-def="${def.id}" data-word-en="${wordEn}" data-word-zh="${def.name}" data-sort-y="${sortY.toFixed(1)}"${focusAttrs} transform="${furnitureTransform(def, p)}">${functionOfFurniture(def) === 'open_fridge' ? `<g data-fridge-art="">${body}</g>` : body}${
    selected ? `<rect x="2" y="2" width="${def.artW - 4}" height="${def.artH - 4}" rx="10" fill="none" stroke="#FDE047" stroke-width="3" stroke-dasharray="6 4"/>` : ''
  }</g>`;
}

/** 家门局部 SVG 内容（供首次渲染与门开关增量 patch 共用） */
export function renderHomeFrontDoorInnerSVG(isOpen: boolean): string {
  const panel = isOpen
    ? `<path d="M-26 -4 V-82 C-26 -98, 26 -98, 26 -82 V-4 Z" fill="${HOME_STYLE.sky.fill}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="1.8"/>
       <circle cx="9" cy="-68" r="8.5" fill="${HOME_STYLE.gold.fill}"/>
       <ellipse cx="-2" cy="-52" rx="11" ry="5" fill="${HOME_STYLE.white}" opacity="0.88"/>
       <path d="M-26 -24 Q0 -34 26 -20 V-4 H-26 Z" fill="${HOME_STYLE.leaf.fill}"/>
       <path d="M-26 -4 L-6 -12 V-88 L-26 -82 Z" fill="#FFF5EE" stroke="#E08963" stroke-width="1.9" stroke-linejoin="round"/>
       <rect x="-22" y="-36" width="12" height="19" rx="3" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.pink.mid}" stroke-width="1"/>
       ${pastelKnob(-11, -42, 3)}`
    : `<path d="M-26 -5 V-80 C-26 -96, 26 -96, 26 -80 V-5 Z" fill="#FFF5EE" stroke="#E08963" stroke-width="2"/>
       <!-- 四格拱形天蓝门窗与高光 -->
       <path d="M-15 -54 V-72 C-15 -84, 15 -84, 15 -72 V-54 Z" fill="${HOME_STYLE.sky.light}" stroke="${HOME_STYLE.sky.trim}" stroke-width="1.8"/>
       ${glassSheen(-9, -74, 4, -58, 2.2, 0.75)}
       <line x1="0" y1="-81" x2="0" y2="-54" stroke="${HOME_STYLE.white}" stroke-width="2"/>
       <line x1="-15" y1="-67" x2="15" y2="-67" stroke="${HOME_STYLE.white}" stroke-width="2"/>
       <!-- 下部内凹装饰板（呼应卧室大衣柜） -->
       <rect x="-17" y="-44" width="34" height="30" rx="5" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.pink.mid}" stroke-width="1.4"/>
       ${sparkle4(0, -29, 4.2, HOME_STYLE.gold.fill)}
       ${pastelKnob(16, -38, 4.2)}`;
  return `<path d="M-34 0 V-86 C-34 -108, 34 -108, 34 -86 V0 Z" fill="${HOME_STYLE.wood.light}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="2.4"/>
    <path d="M-29 0 V-82 C-29 -101, 29 -101, 29 -82 V0" fill="none" stroke="${HOME_STYLE.cream}" stroke-width="2"/>
    ${panel}
    <rect x="-38" y="-3" width="76" height="5.5" rx="2.7" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.deep}" stroke-width="1.4"/>`;
}

/** 厨房冰箱局部 SVG 内容（3/4 顶盖 + 落影 + 内凹冷藏腔，供首次渲染与食材数量增量 patch 共用） */
export function renderHomeFridgeInnerSVG(pantryCount: number, open = false): string {
  return `${boxShadow(-26, -4, 52, 7.5, 4)}
    ${cabinetFeet(-20, 13, -4, 7, 4.5, HOME_STYLE.mint.mid, HOME_STYLE.mint.stroke, 1.3)}
    <rect x="-26" y="-102" width="52" height="99" rx="11" fill="${HOME_STYLE.mint.fill}" stroke="${HOME_STYLE.mint.stroke}" stroke-width="2.2"/>
    ${topDeck(-27, -112, 54, 13, { topFill: HOME_STYLE.mint.soft, lipFill: HOME_STYLE.mint.light, stroke: HOME_STYLE.mint.stroke, castFill: HOME_STYLE.mint.cast, castH: 4, rx: 6.5, strokeWidth: 2, bodyInset: 3 })}
    ${open ? `<g data-fridge-open="true">
      ${recessedCubby(-21, -98, 42, 90, { fill: HOME_STYLE.mint.soft, stroke: HOME_STYLE.mint.aqua, castFill: HOME_STYLE.sky.cast, rx: 7, shadowH: 6, strokeWidth: 1.8 })}
      <path d="M-20 -74 H20 M-20 -46 H20 M-20 -21 H20" stroke="${HOME_STYLE.sky.mid}" stroke-width="2.6"/>
      <rect x="-17" y="-65" width="10" height="16" rx="2.5" fill="${HOME_STYLE.sky.light}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="1.2"/>
      <path d="M-15 -67 H-9" stroke="${HOME_STYLE.sky.trim}" stroke-width="3.2" stroke-linecap="round"/>
      <circle cx="6" cy="-55" r="5.5" fill="#FB8A8A" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.2"/>
      <path d="M6 -60 Q6 -66 12 -64 Q11 -60 6 -60 Z" fill="${HOME_STYLE.leaf.mid}"/>
      <path d="M-13 -36 Q-1 -43 11 -36 L8 -24 H-10 Z" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.3" stroke-linejoin="round"/>
      <path d="M-10 -91 H2 V-76 H-10 Z" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.1"/>
      <g data-fridge-door="open" stroke-linejoin="round">
        <path d="M-22 -95Q-22 -103 -27 -105L-39 -109Q-46 -111 -46 -100V-12Q-46 -2 -39 -2L-27 -4Q-22 -5 -22 -13Z" fill="${HOME_STYLE.mint.mid}" stroke="${HOME_STYLE.mint.stroke}" stroke-width="2.2"/>
        <path d="M-25 -94Q-25 -101 -29 -102L-38 -105Q-42 -106 -42 -99V-13Q-42 -6 -38 -7L-29 -8Q-25 -9 -25 -15Z" fill="${HOME_STYLE.mint.fill}"/>
        <path d="M-40 -78l13 4m-13 24l13 2m-13 23l13 -1" stroke="${HOME_STYLE.mint.soft}" stroke-width="3.6" stroke-linecap="round"/>
      </g>
    </g>` : `
    <rect x="-20" y="-97" width="40" height="36" rx="7.5" fill="${HOME_STYLE.mint.light}" stroke="${HOME_STYLE.mint.trim}" stroke-width="1.3"/>
    <rect x="-20" y="-54" width="40" height="45" rx="7.5" fill="${HOME_STYLE.mint.light}" stroke="${HOME_STYLE.mint.trim}" stroke-width="1.3"/>
    <line x1="-25" y1="-58" x2="25" y2="-58" stroke="${HOME_STYLE.mint.stroke}" stroke-width="1.8"/>
    <rect x="13.5" y="-87" width="5" height="18" rx="2.5" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.2"/>
    <rect x="13.5" y="-45" width="5" height="23" rx="2.5" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1.2"/>
    ${heartMotif(-10, -80, 4, HOME_STYLE.pink.mid, HOME_STYLE.pink.stroke)}
    ${sparkle4(-10, -68, 3.6, HOME_STYLE.gold.fill)}
    <rect x="-12" y="-44" width="12" height="10" rx="2" fill="${HOME_STYLE.gold.light}" stroke="${HOME_STYLE.gold.stroke}" stroke-width="1.1"/>
    <circle cx="-6" cy="-42.5" r="1.4" fill="${HOME_STYLE.pink.trim}"/>`}
    ${pantryCount > 0 ? `<circle cx="22" cy="-102" r="11" fill="#F43F5E" stroke="#FFFFFF" stroke-width="2"/><text x="22" y="-98" text-anchor="middle" font-size="10" font-weight="900" fill="#FFFFFF">${pantryCount}</text>` : ''}`;
}

/** 小屋主角 .char-anim 内部 SVG（供首次渲染与换装/背包/动作增量 patch 共用，保持根节点身份不变） */
function handItems(items?:readonly SceneItemInstance[]){
  let slots:Partial<Record<'left'|'right',string>>|undefined;
  for(const {location,instanceId} of items??[]) if(location.kind==='hand'&&location.actorId==='player')
    (slots??={})[location.slot]=instanceId;
  return slots;
}

export function renderHomePlayerAnimInnerSVG(
  content: Content,
  opts: {
    character: Look;
    sceneItems?:readonly SceneItemInstance[];
    action: RoomCharacterAction;
    sittingOnSofa: boolean;
    singleView?: boolean;
    charGesture?: ActorGesture;
    equippedBags?: CharacterEquippedBagsView;
    carryingKitchenTray?: boolean;
  },
): string {
  const poseMap: Record<
    RoomCharacterAction,
    { pose: 'stand' | 'wave' | 'twirl' | 'jump' | 'sit'; expression: 'smile' | 'happy' | 'wink' | 'sleepy' }
  > = {
    stand: { pose: 'stand', expression: 'smile' },
    sleep: { pose: 'stand', expression: 'sleepy' },
    sing: { pose: 'wave', expression: 'happy' },
    dance: { pose: 'twirl', expression: 'wink' },
    wave: { pose: 'wave', expression: 'happy' },
    jump: { pose: 'jump', expression: 'happy' },
    sit_floor: { pose: 'sit', expression: 'smile' },
    lie_floor: { pose: 'stand', expression: 'sleepy' },
  };
  const cfg = poseMap[opts.action];
  const hands = handItems(opts.sceneItems);
  const canSingIntoMic = opts.action === 'sing' && !hands?.right &&
    !opts.equippedBags?.rightHandBag && !opts.equippedBags?.rightHandheldId;
  const art: Parameters<typeof renderCharacterSVG>[2] = {
    prop: opts.carryingKitchenTray ? 'tray' : canSingIntoMic ? 'microphone' : undefined,
    pose: opts.sittingOnSofa ? 'sit' : cfg.pose,
    expression: opts.sittingOnSofa ? 'smile' : cfg.expression,
    floorSit: opts.action === 'sit_floor',
    handItems: hands,
    gesture: opts.charGesture,
    equippedBags: opts.equippedBags,
  };
  const body = opts.singleView ? strip(renderCharacterSVG(opts.character, content, art))
    : renderCharacter4DirInner(opts.character, content, art);
  let props = '';
  if (opts.action === 'sing') {
    const colors = ['#FF348B', '#FFB02E', '#FFE348', '#12D59C', '#36BDFF', '#AB66FF'];
    const facets = Array.from({ length: 5 }, (_, row) => {
      const width = [8, 12, 13, 12, 8][row];
      return Array.from({ length: 6 }, (_, col) =>
        `<rect x="${(col - 3) * width / 3}" y="${row * 5 - 12.5}" width="${width / 3}" height="5" fill="${colors[(row * 2 + col) % 6]}" stroke="#FFF" stroke-width=".35"/>`).join('');
    }).join('');
    props = `<g data-disco-ball="true" transform="translate(0 -141)" pointer-events="none">
      <path d="M0 -23V-12" stroke="#653582" stroke-width="2"/>
      <path d="M0 4L-54 91L-22 73ZM0 5L36 78L51 46Z" fill="#FFE865" opacity=".35"/>
      <circle r="14" fill="#6C3995" stroke="#8748C2"/>
      <g class="disco-facets">${facets}</g>
      ${star(-17, -6, 4, '#FDE047')}${star(18, 6, 5, '#F472B6')}${star(-6, -6, 4, '#FFF')}
    </g><text x="-32"  y="-88" font-size="14" font-weight="900" fill="#EC4899">♪</text><text x="22" y="-100" font-size="16" font-weight="900" fill="#8B5CF6">♫</text>`;
  } else if (opts.action === 'dance') {
    props = `${star(-34, -86, 5, '#FDE047')}${star(32, -96, 4.5, '#F472B6')}`;
  } else if (opts.action === 'wave') {
    props = `<text x="22" y="-94" font-size="13" fill="#FB7185">💖</text>`;
  } else if (opts.action === 'jump') {
    props = `${star(-28, -100, 5, '#FBBF24')}${star(28, -104, 4.5, '#38BDF8')}`;
  } else if (opts.action === 'sleep' || opts.action === 'lie_floor') {
    props = `<text x="24" y="-36" font-size="12" font-weight="900" fill="#6366F1">Zzz</text>`;
  }
  const bodyTransform =
    opts.action === 'lie_floor'
      ? 'translate(0 -14) rotate(-86) scale(0.32) translate(-160 -210)'
      : opts.action === 'sit_floor'
        ? 'scale(0.33) translate(-160 -337)'
        : actorArtTransform(HOME_INDOOR_PROFILE.human);
  return `<g data-actor-scale="${HOME_INDOOR_PROFILE.human.scale}" transform="${bodyTransform}">${body}</g>${props}`;
}

export function renderRoomSVG(content: Content, room: RoomRecord, opts: RoomRenderOptions = {}): string {
  const defs = content.furniture;
  const livingThemeId = room.zoneThemes?.living ?? room.themeId;
  const theme = content.roomThemes.get(livingThemeId) ?? content.roomThemes.get(room.themeId) ?? content.raw.items.roomThemes[0];
  const tag = svgUid();
  const night = room.ambience.time === 'night';
  const arrange = opts.mode === 'arrange';
  const sorted = sortForRender(defs, room.furniture).filter((p) => defs.has(p.furnitureId));
  const wallItems = sorted.filter((p) => defs.get(p.furnitureId)!.wall);
  const rugItems = sorted.filter((p) => !defs.get(p.furnitureId)!.wall && defs.get(p.furnitureId)!.layer === 'rug');
  const solidFloorItems = sorted.filter((p) => !defs.get(p.furnitureId)!.wall && defs.get(p.furnitureId)!.layer !== 'rug');

  const ySortedEntries: Array<SceneDepthOrder & { markup: string }> = [];
  let seq = 0;

  // The starter TV is two cells wide, the rear-facing sofa three. Centre their drawings
  // without snapping a player's arrangement or changing integer occupancy in the save.
  const starterSofa = !arrange && room.roomId.endsWith(':home') && solidFloorItems.find(p =>
    p.instanceId === 'welcome_sofa' && p.x === 1 && p.y === 4 && p.rotation === 3);
  for (const p of solidFloorItems) {
    const def = defs.get(p.furnitureId)!;
    // Doc 38 M2 §5.2：所有床具（统一走 functionOfFurniture === 'sleep_bed'）共享同一被子/枕头抽象，与卧室大床状态独立隔离
    const isLiveBed = Boolean(opts.liveSim && !arrange && functionOfFurniture(def) === 'sleep_bed');
    const alignTV = starterSofa && p.instanceId === 'starter_tv_console' && p.y === 0 &&
      (p.x === 1 || p.x === 2) && p.rotation === 0 &&
      !solidFloorItems.some(other => other !== p && other.y === 0 && other.x === 3);
    const renderPlaced = alignTV ? { ...p, x: starterSofa.x + (defs.get(starterSofa.furnitureId)!.w - def.w) / 2 }
      : isLiveBed ? { ...p, state: { ...p.state, liveBed: true } }
      : functionOfFurniture(def) === 'open_fridge' && opts.bedroomV3?.isContainerOpen
        ? { ...p, state: { ...p.state, open: opts.bedroomV3.isContainerOpen({ kind: 'furniture', id: p.instanceId }) } } : p;
    let markup = furnitureGroup(def, renderPlaced, theme, opts.selectedId === p.instanceId, arrange);
    if (isLiveBed) {
      const bedId = `furn:${p.instanceId}`;
      const isSleepingHere = opts.charAction === 'sleep' && opts.sleepBed?.id === bedId;
      const bedSt = opts.bedroomV3?.bedState?.(bedId) ?? { blanketOn: true, pillowSide: 'left' as const };
      // 枕头平时停在床的正中；点击后的左右轻晃由 .is-fluffing 动画完成，不再在两个偏移位置之间跳
      const overlay = !isSleepingHere
        ? `<g class="placed-bed-controls" data-surface-anchor="${bedId}:bed_top">
            <g class="placed-bed-pillow" data-bed-pillow="true" data-bed-id="${bedId}" data-pillow-side="${bedSt.pillowSide}" tabindex="0" role="button" aria-label="Fluff pillow 拍拍枕头">
              <ellipse cx="${def.artW * 0.5}" cy="50" rx="${Math.max(20, def.artW * 0.26)}" ry="9.5" fill="#FFFDF5" stroke="#C4B5FD" stroke-width="1.8"/>
            </g>
            ${
              bedSt.blanketOn
                ? `<g class="placed-bed-blanket is-up" data-bed-quilt="true" data-bed-id="${bedId}" data-blanket-on="true" tabindex="0" role="button" aria-label="Pull down blanket 掀开被子">
                    <path d="M8 64 Q16 58 24 64 Q32 58 40 64 Q48 58 56 64 Q64 58 72 64 L72 100 Q72 110 62 110 L18 110 Q8 110 8 100 Z" fill="#F9A8D4" stroke="#DB2777" stroke-width="1.8"/>
                    <circle cx="24" cy="82" r="2.4" fill="#FFFFFF" opacity="0.85"/><circle cx="44" cy="92" r="2.4" fill="#FFFFFF" opacity="0.85"/><circle cx="58" cy="78" r="2.4" fill="#FFFFFF" opacity="0.85"/><circle cx="34" cy="100" r="2" fill="#FFFFFF" opacity="0.7"/>
                  </g>`
                : `<g class="placed-bed-blanket is-folded" data-bed-quilt="true" data-bed-id="${bedId}" data-blanket-on="false" tabindex="0" role="button" aria-label="Pull up blanket 盖好被子">
                    <rect x="10" y="${Math.max(84, def.artH - 30)}" width="${Math.max(44, def.artW - 20)}" height="20" rx="7" fill="#F9A8D4" stroke="#DB2777" stroke-width="1.8"/>
                    <path d="M16 ${Math.max(91, def.artH - 23)} Q${def.artW * 0.5} ${Math.max(96, def.artH - 18)} ${def.artW - 16} ${Math.max(91, def.artH - 23)}" fill="none" stroke="#FFFFFF" stroke-width="2.2" stroke-linecap="round" opacity="0.82"/>
                  </g>`
            }
          </g>`
        : '';
      if (overlay) {
        markup = markup.replace(/<\/g>$/, `${overlay}</g>`);
      }
    }
    ySortedEntries.push({
      sortY: furnitureSortY(def, p),
      order: seq++,
      markup,
    });
  }

  // 宠物实体
  let petUnderMarkup = '';
  if (opts.pet) {
    const petDef = content.petDef(opts.pet.kind);
    const spot = room.petSpot;
    let x = ROOM_W * 0.5;
    let y = WALL_ROWS * CELL + FLOOR_ROWS * CELL * 0.72;
    let scale: number = HOME_INDOOR_PROFILE.pet.scale;
    let under = false;
    let wander = false;
    const facing = opts.petPose?.facing ?? 1;

    if (opts.liveSim && opts.petPose) {
      x = opts.petPose.x;
      y = opts.petPose.y;
      scale = HOME_INDOOR_PROFILE.pet.scale;
      under = false;
      wander = false;
    } else if (spot.kind === 'floor') {
      x = spot.x * ROOM_W;
      y = WALL_ROWS * CELL + spot.y * (FLOOR_ROWS * CELL - 14);
      scale = 0.52;
      wander = !opts.liveSim;
    } else if (room.furniture.some((p) => p.instanceId === spot.instanceId)) {
      const placed = room.furniture.find((p) => p.instanceId === spot.instanceId)!;
      const a = petAnchor(defs, placed);
      x = a.x;
      y = a.y;
      scale = 0.44;
      under = spot.relation === 'under';
    }

    if (petDef) {
      const petDir: FacingDir = opts.petPose?.facingDir ?? 'down';
      const petFlip = petDir === 'left' ? -1 : 1;
      const body = opts.liveSim
        ? renderPet4DirInner(opts.pet.kind, petDef, {
            action: opts.pet.action,
            accessory: opts.pet.accessory,
            color: opts.pet.color,
            sleeping: opts.pet.sleeping,
            hideZzz: true,
            hideActionFx: true,
            happy: opts.pet.happy,
          })
        : strip(
            renderPetSVG(opts.pet.kind, petDef, {
              action: opts.pet.action,
              accessory: opts.pet.accessory,
              color: opts.pet.color,
              sleeping: opts.pet.sleeping,
              happy: opts.pet.happy,
              size: 100,
            }),
          );
      const selectedRing = `<ellipse class="entity-select-ring" cx="0" cy="-2" rx="24" ry="8" fill="rgba(253,224,71,0.34)" stroke="#F472B6" stroke-width="2" stroke-dasharray="5 3"${opts.petPose?.selected ? '' : ' opacity="0"'}/>`;
      const hitArea = `<circle class="entity-hit pet-hit" cx="0" cy="-24" r="32" fill="transparent"/>`;
      const petName = opts.pet.name ?? petDef.name;
      const petBathBubbles = opts.petBathBubblesActive
        ? `<g class="pet-bath-bubbles-overlay" data-pet-bath-bubbles="true" pointer-events="none">
            <circle cx="-18" cy="-42" r="5.5" fill="rgba(255,255,255,0.82)" stroke="#38BDF8" stroke-width="1.3"/>
            <circle cx="0" cy="-50" r="6.5" fill="rgba(224,242,254,0.85)" stroke="#7DD3FC" stroke-width="1.3"/>
            <circle cx="19" cy="-40" r="5" fill="rgba(255,255,255,0.82)" stroke="#F472B6" stroke-width="1.2"/>
          </g>`
        : '';
      const petSwimClip = `<defs><clipPath id="petSwimClip_${tag}"><rect x="-34" y="-58" width="68" height="45"/></clipPath></defs>`;
      const petSwimRing = `<g class="pet-swim-ring" pointer-events="none"><ellipse cx="0" cy="-12" rx="16" ry="4.5" fill="none" stroke="rgba(255,255,255,0.45)" stroke-width="1.6"/><path d="M-16 -12 A16 4.5 0 0 0 16 -12" fill="none" stroke="rgba(255,255,255,0.92)" stroke-width="2" stroke-linecap="round"/></g>`;
      const petMarkup = `<g class="room-pet${wander ? ' pet-wander' : ''}${under ? ' pet-under' : ''}${opts.petPose?.selected ? ' is-dock-selected' : ''}" data-pet="1" data-entity="pet" data-facing="${petDir}" data-sort-y="${y.toFixed(1)}" tabindex="0" role="button" aria-label="照顾小伙伴${petName}" transform="translate(${x.toFixed(1)} ${y.toFixed(1)})">${petSwimClip}${hitArea}${selectedRing}<g class="pet-swim-wrap" data-swim-clip-id="petSwimClip_${tag}"><g class="pet-flip" transform="scale(${opts.liveSim ? petFlip : facing} 1)"><g class="pet-body-anim"><g transform="${actorArtTransform({ ...HOME_INDOOR_PROFILE.pet, scale })}">${body}</g></g></g></g>${petSwimRing}${petBathBubbles}<g class="pet-prop-slot" data-pet-props="1"></g></g>`;
      if (under) {
        petUnderMarkup = petMarkup;
      } else {
        ySortedEntries.push({ sortY: y, order: seq++, markup: petMarkup });
      }
    }
  }

  // 主角实体（统一支持：睡任意一张床并盖上被子 / 按朝向坐椅子与马桶 / 浴缸泡泡澡 / 洗手 / 坐地上 / 躺地上）
  if (opts.character && !opts.hideCharacter) {
    const sofa = solidFloorItems.find((p) => p.furnitureId === 'sofa' && p.state.sitting);
    const legacyBed = solidFloorItems.find((p) => p.furnitureId === 'bed' && p.state.sleeping);
    const action: RoomCharacterAction = opts.charAction ?? (opts.sleepBed || legacyBed ? 'sleep' : 'stand');
    const facing = opts.charPose?.facing ?? 1;
    const selectRing = `<ellipse class="entity-select-ring" cx="0" cy="-2" rx="22" ry="7.5" fill="rgba(253,224,71,0.32)" stroke="#A855F7" stroke-width="2" stroke-dasharray="5 3"${opts.charPose?.selected ? '' : ' opacity="0"'}/>`;
    const hitArea = `<rect class="entity-hit char-hit" x="-24" y="-98" width="48" height="102" rx="16" fill="transparent"/>`;

    // 计算当前正在睡的具体床（优先 opts.sleepBed，兼容旧档 legacyBed）
    const activeSleepBed: SleepBedTarget | null =
      opts.sleepBed ??
      (action === 'sleep' && legacyBed
        ? (() => {
            const def = defs.get('bed')!;
            const t = artTransform(def, legacyBed);
            return {
              id: `furn:${legacyBed.instanceId}`,
              centerX: t.x + def.artW * 0.5,
              bottomY: t.y + def.artH,
              pillowY: t.y + 46,
              width: 76,
              quiltColor: '#F472B6',
              quiltStroke: '#DB2777',
            };
          })()
        : null);

    if (action === 'sleep' && activeSleepBed) {
      const b = activeSleepBed;
      const halfW = b.width * 0.48;
      const bedSt = opts.bedroomV3?.bedState?.(b.id) ?? {
        blanketOn: opts.bedroomV3 ? opts.bedroomV3.bedBlanketOn : true,
        pillowSide: opts.bedroomV3?.bedPillowSide ?? 'left',
      };
      const blanketOn = bedSt.blanketOn;
      // 47 号 §4.2：上床睡觉时视觉上脱掉鞋子（不写存档），避免与被子图层冲突；袜子照常显示
      const body = strip(renderCharacterSVG(opts.character, content, { pose: 'stand', expression: 'sleepy', shadow: false, sleeping: true }));
      const zzz = `<g class="char-sleep-zzz"><text x="18" y="-36" font-size="13" font-weight="900" fill="#6366F1" opacity="0.92">Z</text><text x="29" y="-48" font-size="10" font-weight="900" fill="#818CF8" opacity="0.82">z</text></g>`;
      // 盖在角色下巴以下并完全包住双脚的蓬松被子图层（点击/拖动被子可盖上或掀开，按床 ID 独立隔离）
      const quiltOverlay = blanketOn
        ? `<g class="bed-quilt-overlay is-up" data-bed-quilt="true" data-bed-id="${b.id}" data-blanket-on="true" tabindex="0" role="button" aria-label="Pull down the blanket 掀开被子">
            <path d="M${-halfW} 8 Q${-halfW * 0.5} 1 0 8 Q${halfW * 0.5} 1 ${halfW} 8 L${halfW} 60 Q0 66 ${-halfW} 60 Z" fill="${b.quiltColor}" stroke="${b.quiltStroke}" stroke-width="2.2"/>
            <path d="M${-halfW + 3} 9 Q0 16 ${halfW - 3} 9" fill="none" stroke="#FFFFFF" stroke-width="3" stroke-linecap="round" opacity="0.78"/>
            ${star(-halfW * 0.42, 34, 4.5, '#FDE047')}
            <circle cx="${halfW * 0.35}" cy="32" r="3.2" fill="#FFFFFF" opacity="0.72"/>
            <circle cx="${halfW * 0.5}" cy="44" r="2.6" fill="#FFFFFF" opacity="0.6"/>
          </g>`
        : `<g class="bed-quilt-overlay is-folded" data-bed-quilt="true" data-bed-id="${b.id}" data-blanket-on="false" tabindex="0" role="button" aria-label="Pull up the blanket 盖好被子">
            <rect x="${-halfW}" y="42" width="${halfW * 2}" height="18" rx="7" fill="${b.quiltColor}" stroke="${b.quiltStroke}" stroke-width="2.2"/>
            <path d="M${-halfW + 4} 48 Q0 54 ${halfW - 4} 48" fill="none" stroke="#FFFFFF" stroke-width="2.4" stroke-linecap="round" opacity="0.8"/>
          </g>`;
      const sortY = sleepingVisualSortY(b.bottomY);
      ySortedEntries.push({
        sortY,
        order: seq++,
        markup: `<g class="room-character char-action-sleep is-tucked-in" data-character="1" data-entity="player" data-sleep-bed="${b.id}" data-sort-y="${sortY.toFixed(1)}" tabindex="0" role="button" aria-label="主角睡觉中，点一下起床" transform="translate(${b.centerX.toFixed(1)} ${b.pillowY.toFixed(1)})">${hitArea}<g class="char-flip"><g class="char-anim"><g transform="scale(0.30) translate(-160 -184)">${body}</g>${quiltOverlay}${zzz}</g></g></g>`,
      });
    } else if (opts.seat) {
      const seat = opts.seat;
      const charFlip = seat.facing === 'left' ? -1 : 1;
      // 泳池里和泡澡一样：泳装、只露上半身（下半身被池水前片盖住）
      const isBath = seat.kind === 'bathtub' || seat.kind === 'pool';
      const poseKind = seat.kind === 'sink' ? (seat.fx === 'wash_face' ? 'wave' : 'stand') : 'sit';
      // 入浴时启用 render-only 临时泳衣覆盖（B08），绝不改动存档装扮；且不再重复绘制浴缸外壳（B07）
      const body = isBath
        ? strip(
            renderCharacterSVG(opts.character, content, {
              pose: 'sit',
              expression: 'happy',
              bathMode: true,
              shadow: false,
            }),
          )
        : opts.liveSim
          ? renderCharacter4DirInner(opts.character, content, {
              pose: poseKind,
              expression: 'smile',
              equippedBags: opts.equippedBags,
            })
          : strip(
              renderCharacterSVG(opts.character, content, {
                pose: poseKind,
                expression: 'smile',
                equippedBags: opts.equippedBags,
              }),
            );
      let overlay = '';
      if (seat.kind === 'toilet' && (seat.fx === 'pee' || seat.fx === 'pupu')) {
        overlay = renderToiletUse(seat.fx);
      } else if (seat.kind === 'sink' && seat.fx === 'wash_face') {
        overlay = `<g class="sink-face-bubbles" data-sink-actor-fx="wash_face"><circle cx="-16" cy="-76" r="4.5" fill="#FFFFFF" stroke="#38BDF8" stroke-width="1.2"/><circle cx="16" cy="-82" r="5" fill="#E0F2FE" stroke="#38BDF8" stroke-width="1.2"/>${star(-20, -90, 4, '#7DD3FC')}${star(20, -92, 4, '#38BDF8')}</g>`;
      } else if (seat.kind === 'sink') {
        overlay = `<g class="sink-hand-bubbles" data-sink-actor-fx="wash_hands"><circle cx="-14" cy="-42" r="4.5" fill="#FFFFFF" stroke="#38BDF8" stroke-width="1.2"/><circle cx="14" cy="-48" r="5.5" fill="#E0F2FE" stroke="#38BDF8" stroke-width="1.2"/></g>`;
      } else if (isBath && opts.playerBathBubblesActive) {
        overlay = `<g class="player-bath-bubbles-overlay" data-player-bath-bubbles="true" pointer-events="none">${BATH_FLOAT_BUBBLES.map(
          ([cx, cy, r, stroke, delay]) =>
            `<circle class="bath-float-bubble" style="--float-delay:${delay}s" cx="${cx}" cy="${cy}" r="${r}" fill="rgba(255,255,255,0.88)" stroke="${stroke}" stroke-width="1.3"/>`,
        ).join('')}</g>`;
      }
      // 浴缸内人物夹在 back (278) 与 front (284) 之间，单浴缸无缝遮挡下半身
      const sortY = seatedVisualSortY(seat.kind, seat.y, seat.facing);
      // 泡澡时人物下半身被缸体挡住：点击热区只保留露在水面以上的部分，点浴缸底部 = 点浴缸（弹出 Get out 等动作）
      const seatedHitArea = isBath
        ? `<rect class="entity-hit char-hit" x="-24" y="-98" width="48" height="56" rx="16" fill="transparent"/>`
        : hitArea;
      const bodyOffset = isBath
        ? 'translate(-160 -326)'
        : seat.kind === 'chair'
          ? 'translate(-160 -358)'
          : 'translate(-160 -356)';
      const bathClipDefs = isBath
        ? `<defs><clipPath id="bathBodyClip_${tag}"><rect x="-56" y="-140" width="112" height="100"/></clipPath></defs>`
        : '';
      const bathClipAttr = isBath ? ` clip-path="url(#bathBodyClip_${tag})"` : '';
      ySortedEntries.push({
        sortY,
        order: seq++,
        markup: `<g class="room-character char-seated char-seat-${seat.kind}" data-character="1" data-entity="player" data-facing="${seat.facing}" data-seat-kind="${seat.kind}" data-pose="${poseKind}"${isBath ? ' data-bath-mode="true"' : ''} data-sort-y="${sortY.toFixed(1)}" tabindex="0" role="button" aria-label="主角互动中" transform="translate(${seat.x.toFixed(1)} ${seat.y.toFixed(1)})">${bathClipDefs}${seatedHitArea}<g${bathClipAttr}><g class="char-flip" transform="scale(${charFlip} 1)"><g class="char-anim"><g transform="scale(0.33) ${bodyOffset}">${body}</g></g></g></g>${overlay}</g>`,
      });
    } else if (sofa && action === 'stand' && !opts.charPose) {
      const def = defs.get('sofa')!;
      const t = artTransform(def, sofa);
      const body = strip(renderCharacterSVG(opts.character, content, { pose: 'sit', expression: 'smile' }));
      const sx = t.x + def.artW / 2;
      const sy = t.y + 34;
      const sortY = furnitureSortY(def, sofa) + 2;
      ySortedEntries.push({
        sortY,
        order: seq++,
        markup: `<g class="room-character char-action-sit" data-character="1" data-entity="player" data-sort-y="${sortY.toFixed(1)}" tabindex="0" role="button" aria-label="主角动作" transform="translate(${sx.toFixed(1)} ${sy.toFixed(1)})">${hitArea}<g class="char-flip"><g class="char-anim"><g transform="scale(0.33) translate(-160 -360)">${body}</g></g></g></g>`,
      });
    } else {
      const charDir: FacingDir = opts.charPose?.facingDir ?? 'down';
      const charFlip = charDir === 'left' ? -1 : 1;
      const anim = renderHomePlayerAnimInnerSVG(content, {
        character: opts.character, sceneItems: room.sceneItems, action,
        sittingOnSofa: Boolean(sofa && action === 'stand'), singleView: !opts.liveSim,
        charGesture: opts.charGesture, equippedBags: opts.equippedBags, carryingKitchenTray: opts.carryingKitchenTray,
      });
      const cx = opts.charPose ? opts.charPose.x : 185;
      const cy = opts.charPose ? opts.charPose.y : 296;
      const floorShadow =
        action === 'lie_floor'
          ? '<ellipse cx="0" cy="-2" rx="44" ry="9" fill="rgba(168,85,247,0.16)"/>'
          : action === 'sit_floor'
            ? '<ellipse cx="0" cy="0" rx="22" ry="6.5" fill="rgba(15,23,42,0.13)"/>'
            : '';
      ySortedEntries.push({
        sortY: cy,
        order: seq++,
        markup: `<g class="room-character char-action-${action}${opts.charPose?.selected ? ' is-dock-selected' : ''}${opts.exitingDoor ? ' char-exiting' : ''}" data-character="1" data-entity="player" data-facing="${charDir}" data-sort-y="${cy.toFixed(1)}" tabindex="0" role="button" aria-label="主角动作" transform="translate(${cx.toFixed(1)} ${cy.toFixed(1)})">${hitArea}${selectRing}${floorShadow}<g class="char-flip" transform="scale(${opts.liveSim ? charFlip : facing} 1)"><g class="char-anim">${anim}</g></g></g>`,
      });
    }
  }

  // 5 区域大宅：支持在游玩与布置两种模式下均展示全部 5 个房间（实现跨房间自由摆放！）
  const isPanoramicHome = Boolean(opts.liveSim && room.roomId.endsWith(':home'));
  if (opts.liveSim && room.roomId.endsWith(':home')) {
    const piggyBody = strip(renderPiggyBankSVG(46));
    ySortedEntries.push({
      sortY: 222,
      order: seq++,
      markup: `<g class="room-prop room-piggy-bank" data-piggy-bank="1" data-word-en="Piggy Bank" data-word-zh="存钱罐" data-sort-y="222" tabindex="0" role="button" aria-label="Piggy Bank 我的存钱罐" transform="${homePropTransform('piggy-bank')}"><ellipse data-scene-hit="" cx="0" cy="-14" rx="17" ry="15" fill="transparent"/><g transform="scale(0.36) translate(-60 -98)">${piggyBody}</g></g>`,
    });
    const phoneBody = strip(renderStarPhoneIconSVG(40, Boolean(opts.phoneRinging)));
    // 内层 .room-star-phone-inner 承载摇摆动画，外层 translate(346 218) 永不被 CSS transform 覆盖（修复图 7 天花板出现手机！）
    ySortedEntries.push({
      sortY: 221,
      order: seq++,
      markup: `<g class="room-prop room-star-phone${opts.phoneRinging ? ' is-ringing' : ''}" data-star-phone="1" data-word-en="Star Phone" data-word-zh="星光手机" data-sort-y="221" tabindex="0" role="button" aria-label="Star Phone 星光手机" transform="${homePropTransform('star-phone')}"><rect data-scene-hit="" x="-11" y="-26" width="22" height="27" rx="6" fill="transparent"/><ellipse cx="0" cy="0" rx="14" ry="4" fill="rgba(190,24,93,0.14)"/><g class="room-star-phone-inner"><g transform="scale(0.68) translate(-20 -36)">${phoneBody}</g></g></g>`,
    });
    if (isPanoramicHome) {
      for (const prop of extendedHomeProps(content, room, opts.pantryCount ?? 0, opts.seat, opts, tag)) {
        ySortedEntries.push({ sortY: prop.sortY, order: seq++, markup: prop.markup });
      }
      // 过门时人物位于远墙与近墙之间。门扇保留脚点排序，踏步留在地面。
      ySortedEntries.push({ ...renderGardenDoorRearJamb(), order: seq++ });
      for (const wall of [...renderGardenAutoDoor(opts.gardenDoorOpen ?? 0), ...renderGardenPartitionWalls()]) {
        ySortedEntries.push({ ...wall, order: seq++ });
      }
      // 50 号：院子的树、长椅、灯、宠物小屋、许愿池、垫子（按脚底高度参与前后排序；§7.2 树冠 / 屋顶 / 长椅 / 灯头上的雪）
      for (const prop of renderGardenProps(tag, opts.surface)) {
        ySortedEntries.push({ sortY: prop.sortY, order: seq++, markup: prop.markup });
      }
      // 卧室 V3 可交互小物品实例（统一单一位置来源）
      const sceneItems: readonly SceneItemInstance[] = room.sceneItems ?? [];
      if (sceneItems.length > 0) {
        const anchors = collectRoomAnchors(defs, room.furniture);
        const pPose = opts.charPose
          ? { x: opts.charPose.x, y: opts.charPose.y, facing: (opts.charPose.facing ?? 1) as 1 | -1 }
          : { x: 185, y: 296, facing: 1 as const };
        const petPos = opts.petPose ? { x: opts.petPose.x, y: opts.petPose.y } : { x: 256, y: 304 };
        const toyboxOpen = opts.bedroomV3?.isContainerOpen
          ? opts.bedroomV3.isContainerOpen
          : Boolean(opts.bedroomV3?.toyboxOpen);
        const hiddenItems = opts.bedroomV3?.hiddenItemIds;
        for (const item of sceneItems) {
          if (hiddenItems?.has(item.instanceId)) continue;
          const pose = resolveItemWorldPose(item, sceneItems, anchors, pPose, petPos, toyboxOpen);
          if (!pose.visible) continue;
          let sortY = pose.inHand ? pPose.y + 4 : pose.inContainer ? pose.y + 18 : pose.y + 2 + pose.stackIndex * 0.2;
          if (item.location.kind === 'anchor' || item.location.kind === 'container') {
            const loc = item.location;
            const hostAnchor = anchors.find(
              (a) =>
                a.owner.kind === loc.owner.kind &&
                a.owner.id === loc.owner.id &&
                (loc.kind === 'container' ? a.kind === 'container' : a.anchorId === loc.anchorId),
            );
            if (hostAnchor?.sortY !== undefined) {
              sortY = Math.max(sortY, hostAnchor.sortY + pose.stackIndex * 0.2);
            } else if (loc.owner.kind === 'furniture') {
              const host = sorted.find((f) => f.instanceId === loc.owner.id);
              const hd = host ? defs.get(host.furnitureId) : undefined;
              if (host && hd) {
                sortY = Math.max(sortY, (host.y + WALL_ROWS + sizeOf(hd, host.rotation).h) * CELL + 2 + pose.stackIndex * 0.2);
              }
            }
          }
          ySortedEntries.push({
            sortY,
            order: seq++,
            markup: renderSceneItemSVG(item, pose, {
              picked: opts.bedroomV3?.pickedItemId === item.instanceId,
              playing: Boolean(opts.bedroomV3?.musicPlaying),
              sortY,
            }),
          });
        }
      }
    }
  }

  // 实时互动弹跳球容器
  if (opts.liveSim) {
    ySortedEntries.push({
      sortY: 0,
      order: seq++,
      markup: `<g class="room-ball" data-entity="ball" data-sort-y="0" style="display:none"><ellipse cx="0" cy="2" rx="9" ry="3.5" fill="rgba(91,46,72,0.22)"/><circle class="room-ball-body" cx="0" cy="-8" r="9.5" fill="#F472B6" stroke="#FFFFFF" stroke-width="2"/><path d="M-5 -12 Q0 -5 5 -12" fill="none" stroke="#FEF08A" stroke-width="2" stroke-linecap="round"/><circle cx="-3" cy="-11" r="2.2" fill="#FFFFFF" opacity="0.75"/></g>`,
    });
  }

  ySortedEntries.sort(compareSceneDepth);

  // 傍晚 / 夜晚 / 局部拉窗帘：全屋昼夜基调 + 各房间独立窗帘采光（卧室拉帘绝不让客厅变暗！）+ 局部暖灯
  let nightMarkup = '';
  const evening = room.ambience.time === 'evening';
  const bedCurtain = zoneCurtainState(room, 'bedroom');
  const livingCurtain = zoneCurtainState(room, 'living');
  const bedCurtainDim = isPanoramicHome ? Math.max(0, 1 - bedCurtain.ratio) : 0;
  const livingCurtainDim = Math.max(0, 1 - livingCurtain.ratio);
  const bedroomLightOn = Boolean(room.zoneStates?.bedroom?.lightOn);
  const veilX = isPanoramicHome ? -780 : 0;
  const veilW = isPanoramicHome ? HOME_WORLD_W + 600 : ROOM_W;
  const hasAnyDim = night || evening || bedCurtainDim > 0.08 || livingCurtainDim > 0.08;
  if (hasAnyDim || bedroomLightOn) {
    const glows = [
      ...sorted
        .filter((p) => defs.get(p.furnitureId)!.interactive.includes('light') && p.state.on)
        .map((p) => {
          const def = defs.get(p.furnitureId)!;
          const t = artTransform(def, p);
          return `<ellipse cx="${t.x + def.artW / 2}" cy="${t.y + def.artH * 0.45}" rx="${Math.max(96, def.artW * 1.5)}" ry="${Math.max(84, def.artH * 1.2)}" fill="url(#lampGlow_${tag})"/>`;
        }),
      bedroomLightOn
        ? `<ellipse class="bedroom-lamp-veil-glow" cx="-334" cy="208" rx="126" ry="104" fill="url(#lampGlow_${tag})"/>`
        : '',
    ].join('');
    const baseVeil = night
      ? `<rect x="${veilX}" width="${veilW}" height="${ROOM_H}" fill="rgba(45,35,110,0.34)"/>`
      : evening
        ? `<rect x="${veilX}" width="${veilW}" height="${ROOM_H}" fill="rgba(251,146,60,0.14)"/>`
        : '';
    // 各房间独立窗帘遮罩（仅在非夜晚时按拉帘程度柔和调暗对应房间）
    const bedZoneVeil =
      isPanoramicHome && !night && bedCurtainDim > 0.08
        ? `<rect class="zone-curtain-veil" data-veil-zone="bedroom" x="-360" width="360" height="${ROOM_H}" fill="rgba(42,32,86,${(0.24 * bedCurtainDim).toFixed(3)})"/>`
        : '';
    const livingZoneVeil =
      !night && livingCurtainDim > 0.08
        ? `<rect class="zone-curtain-veil" data-veil-zone="living" x="0" width="${isPanoramicHome ? 14*CELL : ROOM_W}" height="${ROOM_H}" fill="rgba(42,32,86,${(0.22 * livingCurtainDim).toFixed(3)})"/>`
        : '';
    nightMarkup = `<g class="night-veil" pointer-events="none"><defs><radialGradient id="lampGlow_${tag}" cx="50%" cy="50%" r="50%"><stop offset="0%" stop-color="#FEF08A" stop-opacity="0.42"/><stop offset="60%" stop-color="#FEF08A" stop-opacity="0.2"/><stop offset="100%" stop-color="#FEF08A" stop-opacity="0"/></radialGradient></defs>${baseVeil}${bedZoneVeil}${livingZoneVeil}${glows}</g>`;
  }

  // 摆家具模式：半透明的落点预览
  let ghostMarkup = '';
  if (opts.ghost) {
    const g = opts.ghost;
    const { w, h } = sizeOf(g.def, g.rotation);
    const left = g.x * CELL;
    const top = (g.y + WALL_ROWS) * CELL;
    const body = strip(renderFurnitureSVG(g.def, { accent: theme.accent }));
    const fx = furnitureTransform(g.def, g);
    ghostMarkup = `<g class="room-ghost">
        <rect x="${left}" y="${top}" width="${w * CELL}" height="${h * CELL}" rx="8" fill="${g.valid ? 'rgba(52,211,153,0.5)' : 'rgba(251,113,133,0.55)'}" stroke="${g.valid ? '#059669' : '#BE123C'}" stroke-width="2.4" stroke-dasharray="6 4"/>
        <g transform="${fx}" opacity="0.72">${body}</g>
      </g>`;
  }

  // 布置网格（大宅支持全 5 房间跨区摆放！）
  const gridMinCol = isPanoramicHome ? HOME_MIN_COL : 0;
  const gridMaxCol = isPanoramicHome ? HOME_MAX_COL : COLS;
  const gridMinX = gridMinCol * CELL;
  const gridMaxX = gridMaxCol * CELL;
  const arrangeZoneHighlight =
    arrange && isPanoramicHome && opts.arrangeZone
      ? (() => {
          const z = HOME_ZONES.find((it) => it.id === opts.arrangeZone);
          if (!z) return '';
          return `<rect x="${z.minCol * CELL}" y="2" width="${(z.maxCol - z.minCol) * CELL}" height="${ROOM_H - 4}" fill="none" stroke="#EC4899" stroke-width="3" stroke-dasharray="8 6" opacity="0.55"/>`;
        })()
      : '';
  const grid = arrange
    ? `<g class="room-grid">${Array.from({ length: gridMaxCol - gridMinCol + 1 }, (_, i) => `<line x1="${(gridMinCol + i) * CELL}" y1="0" x2="${(gridMinCol + i) * CELL}" y2="${ROOM_H}"/>`).join('')}${Array.from({ length: WALL_ROWS + FLOOR_ROWS + 1 }, (_, i) => `<line x1="${gridMinX}" y1="${i * CELL}" x2="${gridMaxX}" y2="${i * CELL}"/>`).join('')}${arrangeZoneHighlight}</g>`
    : '';

  const floorStart = WALL_ROWS * CELL;
  const livingFloor = renderZoneFloor(
    'living',
    0,
    isPanoramicHome ? 14*CELL : ROOM_W,
    floorStart,
    theme.floor,
    theme.floorLine,
    resolveZoneFloorPattern(room, 'living'),
    tag,
  );

  const discoveries = (opts.discoveries ?? [])
    .map(
      (d) =>
        `<g class="discovery" data-find="${d.id}" transform="translate(${d.x} ${d.y})"><circle r="15" fill="transparent"/><path d="${starD(0, 0, 7)}" fill="#FDE047" stroke="#FFFFFF" stroke-width="1.4" opacity="0.85"/></g>`,
    )
    .join('');

  const ext = isPanoramicHome
    ? renderExtendedHomeBackdrop(content, room, floorStart, tag, theme, opts.outdoor, opts.surface, opts.bedroomV3)
    : { defs: '', markup: '' };

  const livingWindow = renderWindowBox(room, tag, {
    ...(isPanoramicHome ? LIVING_WINDOW : { x: 136, y: 18, w: 128, h: 84 }),
    id: '1',
    zone: 'living',
    glassControl: true,
    wordZh: '客厅大窗',
  }, opts.outdoor);

  const viewW = isPanoramicHome ? (opts.viewW ?? HOME_VIEW_W) : 400;
  const minCamX = viewW >= HOME_WORLD_W ? HOME_WORLD_MIN_X - (viewW - HOME_WORLD_W) * 0.5 : HOME_WORLD_MIN_X;
  const maxCamX = viewW >= HOME_WORLD_W ? minCamX : HOME_WORLD_MAX_X - viewW;
  const camX = Math.max(minCamX, Math.min(maxCamX, opts.camX ?? -90));
  const viewBox = isPanoramicHome ? `${camX.toFixed(1)} 0 ${viewW.toFixed(1).replace(/\.0$/, '')} ${ROOM_H}` : `0 0 400 ${ROOM_H}`;
  const dropHintsMarkup = isPanoramicHome && (opts.bedroomV3?.pickedItemId || opts.bedroomV3?.draggingItem)
    ? renderDropTargetHighlightsSVG(
        collectRoomAnchors(defs, room.furniture),
        true,
        opts.charPose ? { x: opts.charPose.x, y: opts.charPose.y } : undefined,
        opts.petPose ? { x: opts.petPose.x, y: opts.petPose.y } : undefined,
      )
    : '';

  // 窗外天气的种类也写在 class 上（is-sunny / is-rainy / is-snowy / is-cloudy / is-sleet / is-foggy / is-unknown）；预览的晴天保持原来的 class
  const weatherKind = opts.outdoor ? weatherKindOf(opts.outdoor.weather) : room.ambience.weather;
  const weatherClass = weatherKind === 'sunny' && !opts.outdoor ? '' : ` is-${weatherKind}`;
  return `<svg viewBox="${viewBox}" preserveAspectRatio="xMidYMid meet" class="room-svg room-${theme.id} is-${room.ambience.time}${weatherClass}${isPanoramicHome ? ' is-panoramic-home' : ''}" xmlns="http://www.w3.org/2000/svg" role="group" aria-label="房间" style="color:${theme.curtain}">
    <defs>${wallPattern(theme, `wallpat_${tag}`)}${livingFloor.defs}${ext.defs}</defs>
    <g class="layer-backdrop" data-layer="backdrop">
      ${ext.markup}
      <rect width="${isPanoramicHome ? 14*CELL : ROOM_W}" height="${floorStart}" fill="url(#wallpat_${tag})"/>
      ${livingFloor.markup}
      <rect y="${floorStart - 6}" width="${isPanoramicHome ? 14*CELL : ROOM_W}" height="6" fill="#FFFFFF" opacity="0.75"/>
      ${livingWindow}
    </g>
    <g class="layer-wall-furn" data-layer="wall-furn">
      ${isPanoramicHome ? renderBedroomRugSVG() : ''}
      ${wallItems.map((p) => furnitureGroup(defs.get(p.furnitureId)!, p, theme, opts.selectedId === p.instanceId, arrange, opts.photoFrames?.[p.instanceId])).join('')}
      ${rugItems.map((p) => furnitureGroup(defs.get(p.furnitureId)!, p, theme, opts.selectedId === p.instanceId, arrange)).join('')}
      ${petUnderMarkup}
    </g>
    <g class="layer-ground-fx" data-layer="ground-fx" pointer-events="none"></g>
    <g class="layer-y-sorted" data-layer="y-sorted">
      ${ySortedEntries.map((entry) => entry.markup).join('')}
    </g>
    <g class="layer-fx" data-layer="fx">
      ${dropHintsMarkup}
      ${discoveries}
      ${opts.liveSim ? '<line class="room-laser-beam" data-entity="laser-beam" style="display:none" x1="0" y1="0" x2="0" y2="0" stroke="rgba(244,63,94,0.55)" stroke-width="2.4" stroke-linecap="round" stroke-dasharray="1 6"/><g class="room-laser-dot" data-entity="laser" style="display:none"><circle cx="0" cy="0" r="11" fill="rgba(244,63,94,0.28)"/><circle cx="0" cy="0" r="5" fill="#F43F5E" stroke="#FFFFFF" stroke-width="1.5"/></g>' : ''}
    </g>
    <g class="layer-night" data-layer="night">
      ${nightMarkup}${grid}${ghostMarkup}
    </g>
  </svg>`;
}

/** 玄关 2 挂钩真实挂包架内部 SVG（Doc 40 §4：木质横杆 + 2 物理挂钩，直接画实际挂着的包，无假图标/数字角标） */
export function renderHomeBagRackInnerSVG(
  hooks: readonly [BagInstance | null, BagInstance | null],
  selectedHook: 0 | 1 | null = null,
): string {
  const hookXs: readonly [number, number] = [-13, 13];
  const hookMarkup = hookXs
    .map((hx, idx) => {
      const hookIdx = idx as 0 | 1;
      const bag = hooks[hookIdx] ?? null;
      const selected = selectedHook === hookIdx;
      const bagInner = bag ? scopeIds(renderBagArtworkInner(bag.defId, bag.skinId), svgUid()) : '';
      const bagAttrs = bag ? ` data-rack-bag-id="${bag.instanceId}" data-rack-bag-def="${bag.defId}"` : ' data-rack-empty="true"';
      const label = bag ? `Hook ${hookIdx + 1} ${bag.skinId ?? bag.defId}` : `Empty Hook ${hookIdx + 1} 空挂钩`;
      return `<g class="home-bag-rack-hook${bag ? ' has-bag' : ' is-empty'}${selected ? ' is-selected' : ''}" data-rack-hook="${hookIdx}"${bagAttrs} tabindex="0" role="button" aria-label="${label}">
        <rect x="${hx - 13}" y="-100" width="26" height="${bag ? 51 : 24}" rx="5" fill="transparent"/>
        <path d="M${hx} -94 V-82 C${hx} -78, ${hx + 4.5} -78, ${hx + 4.5} -82" fill="none" stroke="${HOME_STYLE.wood.deep}" stroke-width="2.3" stroke-linecap="round"/>
        ${
          bag
            ? `<g class="home-rack-bag-art" transform="translate(${hx + 1} -79.5) scale(0.68) translate(-24 -9.5)">${bagInner}</g>`
            : `<circle cx="${hx}" cy="-81" r="2.3" fill="${HOME_STYLE.gold.fill}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1"/>`
        }
        ${
          selected
            ? `<rect x="${hx - 13.5}" y="-81" width="27" height="30" rx="7" fill="none" stroke="#EC4899" stroke-width="1.8" stroke-dasharray="3.5 2.5"/>`
            : ''
        }
      </g>`;
    })
    .join('');

  return `
    <!-- 地面柔和糖果椭圆垫 -->
    <ellipse cx="0" cy="-12" rx="22" ry="6" fill="${HOME_STYLE.pink.light}" stroke="${HOME_STYLE.pink.mid}" stroke-width="1.3" opacity="0.78"/>
    <!-- 墙面奶油蜜木横杆挂架（柔蜜木边 + 墙面落影） -->
    <rect x="-24" y="-89" width="48" height="3.2" rx="1.6" fill="${HOME_STYLE.wood.cast}" pointer-events="none"/>
    <rect x="-26" y="-98" width="52" height="9" rx="4.5" fill="${HOME_STYLE.wood.fill}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.8"/>
    <line x1="-20" y1="-95.5" x2="20" y2="-95.5" stroke="${HOME_STYLE.cream}" stroke-width="1.4" stroke-linecap="round" opacity="0.82"/>
    <circle cx="-21.5" cy="-93.5" r="2.3" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1"/>
    <circle cx="21.5" cy="-93.5" r="2.3" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1"/>
    ${hookMarkup}
  `;
}

export function diningTableLabel(stacks: readonly ServedFood[]): string {
  const count = stacks.reduce((n, stack) => n + stack.quantity, 0);
  return count ? `Dining Table · ${count} serving${count === 1 ? '' : 's'} · 高餐桌，共 ${count} 份` : 'Dining Table 高餐桌';
}

/** 一份一盘。桌面最多 12 个容量单位，按实际份数排成 1–3 行，前排最后绘制。 */
export function renderTableSettings(content: Content, stacks: readonly ServedFood[]): string {
  const portions = stacks.flatMap(stack => Array.from({ length: stack.quantity }, () => stack));
  if (!portions.length) return `<g data-table-empty="">
    ${[-24, 24].map(x => `<g transform="translate(${x} -54)">
      <ellipse rx="16" ry="8" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.3"/>
      <ellipse rx="11" ry="5" fill="none" stroke="${HOME_STYLE.pink.fill}" stroke-width="1"/>
    </g>`).join('')}
    ${petalBlossom(0, -55, 5, HOME_STYLE.pink.mid, HOME_STYLE.pink.stroke, HOME_STYLE.gold.fill)}
  </g>`;
  const columns = Math.min(4, Math.ceil(Math.sqrt(portions.length * 1.45)), portions.length);
  const rows = Math.ceil(portions.length / columns);
  const step = Math.min(49, 106 / columns);
  const size = Math.min(step, 48 / rows);
  const plates = portions.map((stack, index) => {
    const col = index % columns;
    const row = Math.floor(index / columns);
    const count = Math.min(columns, portions.length - row * columns);
    const x = (col - (count - 1) / 2) * step;
    const y = -55 + (row - (rows - 1) / 2) * (48 / rows);
    const svg = renderServedFoodSVG(content, stack, size);
    if (!svg) return '';
    return `<g data-table-portion="${index}" transform="translate(${x - size / 2} ${y - size / 2})">${svg}</g>`;
  }).join('');
  return plates + `<g data-table-count="${portions.length}" transform="translate(0 -23)">
    <rect x="-12" y="-6.2" width="24" height="12.4" rx="6" fill="${HOME_STYLE.pink.soft}" stroke="${HOME_STYLE.pink.trim}" stroke-width="1.1"/>
    <text text-anchor="middle" y="3" font-size="8.4" font-weight="800" fill="#9D174D">×${portions.length}</text>
  </g>`;
}
