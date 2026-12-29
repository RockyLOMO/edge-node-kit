import { photoPreview } from '../../ui/scene/save/photoPreview';
import type { BuiltInHomeObject } from '../../core/home/homeObjects';
import { buildToiletMenu } from '../../ui/scene/interaction/toiletMenu';
/**
 * 房间编辑器：
 * - 我的秘密小屋（home）：M1 全舞台横屏活房间
 *   · 60fps 宠物自主避障跑动 / 自主玩家具 / 跟随主角 + 顶部非遮挡宠物动作条（7 大原地实时演出 + 戳泡泡 + 原地戴饰品）
 *   · 主角点地走动 / 点家具走过去互动 / 按住拖拽牵手走 + 顶部主角动作条
 *   · 底部可收起家具抽屉（边看房间边拖放/试摆） + 右侧边缘悬浮环境与主题气泡
 *   · 玩具箱 / 挂钟 / 梳妆镜 / 相片墙自然收口全部小屋玩法入口
 * - 甜品店布置（bakery）：保持原有店铺布置体验（M3 统一收口）。
 */
import type { Game } from '../../game';
import type { Child } from '../../ui/dom';
import type { Action, AlbumRecord, FurnitureDef, ItemDef, PetActionId, PetSpot, PlacedFurniture, RoomId, RoomRecord, RoomTime, Slot } from '../../core/types';
import { CELL, COLS, FLOOR_ROWS, HOME_MAX_COL, HOME_MIN_COL, HOME_VIEW_W, HOME_WORLD_W, HOME_ZONES, ROOM_H, ROOM_W, WALL_ROWS, artTransform, canPlace, findFreeSpot, homeWindowFrame, neighborStandAnchors, normalizeRotation, sizeOf, windowApproachAnchors, windowBubbleAnchor, zoneBounds, type HomeZoneId, type RoomColBounds } from '../../core/home/room';
import { applyClothingSelection } from '../../../../shared/actor/clothing';
import { BUILT_IN_HOME_OBJECT_MAP, bedSleepSpec, builtInInspectionOf, chairSeatSpec, functionOfFurniture, gardenWordOf } from '../../core/home/homeObjects';
import { resolveChairSeatPose } from '../../core/scene/interaction/seatTypes';
import { photoFramesForRender, photoWallFramesOf } from '../../core/home/photoWall';
import {
  BEDROOM_GENTLE_WISHES,
  SCENE_ITEM_DEF_MAP,
  collectRoomAnchors,
  type AnchorSpec,
  type ObjectRef,
  type SceneItemDef,
  type SceneItemInstance,
} from '../../core/interaction/object';
import {
  InteractionLifecycle,
  type InteractionReserveSpec,
  type InteractionVoicePort,
  type InteractionVoiceRefs,
  type InteractionWalkRequest,
} from '../../core/interaction/lifecycle';
import { bindInteractionVoice } from '../../core/interaction/voiceBinding';
import { defaultBedroomItems, itemInHand, mapIdOfRoomId, resolveItemWorldPose, TOYBOX_OWNER, type ItemPlacementResolver } from '../../core/interaction/location';
import {
  applyItemDrop,
  canEquipWardrobeItem,
  findBestDropTarget,
  type DropTarget,
} from '../../core/interaction/interactionRules';
import {
  ItemLocationSync,
  planItemTransfer,
  validateEntityTransfer,
  type ItemWorldState,
} from '../../core/scene/interaction/containerTransfer';
import { HOME_FURNITURE_ACTION_MAP } from '../../core/scene/voice/speechGroups.mjs';
import { homeOwnerInstanceIds } from '../../core/scene/home/homeEntities';
import { createItemOutlines } from '../../ui/scene/interaction/itemOutlines';
import { ItemMotionController } from '../../ui/scene/interaction/itemMotionController';
import {
  beginInteraction,
  cancelActiveGesture,
  createInteractionState,
  isTokenCurrent,
  resetTransientOverlays,
  setPickedItem,
  toggleBedBlanket,
  toggleBedPillowSide,
  toggleToyboxOpen,
  toggleWardrobeOpen,
  type InteractionState,
} from '../../core/interaction/interactionState';
import {
  LandscapeViewportController,
  type LandscapeViewportChangeMeta,
  type LandscapeViewportState,
} from '../../ui/interaction/landscapeViewport';
import { HOME_CAMERA_BOUNDS, worldToStagePercent } from '../../ui/interaction/sceneCamera';
import { SceneZoneNavigation } from '../../ui/scene/navigation/sceneZoneNavigation';
import { OffscreenPlayerIndicator } from '../../ui/scene/navigation/offscreenIndicator';
import type { SceneZoneDef } from '../../core/scene/contracts';
import { DragGhostController } from '../../ui/interaction/dragController';
import { HomeDragPixiBridge } from './homeDragPixiBridge';
import { MirrorLayer } from '../../ui/scene/rendering/mirrorLayer';
import { SceneRuntime, topHudBottom } from '../../ui/scene/sceneRuntime';
import { IndoorPointer, indoorGroundTap } from '../../ui/scene/interaction/indoorControls';
import { speakGait } from '../../ui/scene/movement/movementFeedback';
import { moveSession } from '../../core/scene/movement/movementIntent';
import type { SceneEntityRef } from '../../core/scene/contracts';
import { makeId } from '../../core/rng';
import { renderItemIconSVG } from '../../renderers/inventory/items';
import { renderSceneItemArtwork } from '../../renderers/interactiveObjects/bedroomObjects';
import { collectAllBeds, findBedAtPoint, wakePointForBed, type BedTargetDescriptor } from '../bedroom/bed';
import { isZoneCurtainsOpen, isZoneLightOn, weatherPhraseForCondition, zoneCurtainRatio } from '../bedroom/lighting';
import { BedroomStoryCard, BedroomToyboxStrip, blockCountPhrase, buildToyboxPanelConfig } from '../bedroom/toys';
import { WARDROBE_TAB_BY_SLOT, type WardrobeTabId } from '../../ui/actor/wardrobeCatalogView';
import { buildWardrobePanelConfig } from '../bedroom/wardrobe';
import { roomOf } from '../../core/rules';
import { WELCOME_FURNITURE_FLAG, autoRoomTimeAt } from '../../core/save/default';
import { computeOutdoorVisualState } from '../../core/scene/weather/outdoorVisual';
import { applyOutdoorStyleVars } from '../../ui/scene/weather/outdoorEnvironmentView';
import { localMinuteOfDay } from '../../../../shared/clock/worldSchedule';
import { worldClock } from '../../core/scene/clock/worldClock';
import { worldEnvironment } from '../../core/scene/weather/worldEnvironment';
import { weatherFxPlan } from '../../core/scene/weather/weatherFx';
import { WeatherLayer } from '../../ui/scene/weather/weatherLayer';
import { weatherAmbientModeOf } from '../../ui/voice/audio';
import { weatherKindOf, weatherPhraseFor, type WeatherKind } from '../../core/scene/weather/weatherWords';
import { openWeatherFairy, type WeatherFairyLine } from './weatherFairy';
import { WEATHER_CITIES } from '../phone/starPhone';
import { wallClockSpeechId } from '../../core/voice/clock.mjs';
import { bilingual } from '../../ui/education/bilingual';
import { h, mount, on, svgNode, svgPoint } from '../../ui/dom';
import { burst, candyBtn, closeModal, hasOpenModal, motionOn, onModalChange, openModal, toast, type ModalHandle } from '../../ui/feedback';
import { artNode } from '../../ui/rendering/art';
import { coinIcon, hintBubble, sceneHint, tabBar } from '../../ui/kit';
import { recommendHome, resolveHomeApproachStands } from '../../core/home/homeStarterLayout';
import { SceneScope } from '../../ui/scope';
import { ActionDock, type ActionDockItem } from '../../ui/interaction/actionDock';
import { EntityInteractionPanel, type MenuProjection, type ObjectMenuConfig } from '../../ui/scene/interaction/objectActionMenu';
import { FOOTPRINT_SNOW_THRESHOLD, humanFootprintKindOf } from '../../core/scene/movement/footsteps';
import { SceneVoiceQueue } from '../../ui/scene/voice/voiceQueue';
import {
  buildBathtubMenu,
  buildPetHouseMenu,
  buildPoolMenu,
  buildSwingMenu,
  buildDiningMenu,
  buildFridgeMenu,
  buildPetMenu,
  buildPlayerMenu,
  buildSinkMenu,
  buildStoveMenu,
  buildWardrobeOrVanityMenu,
  type HomeMenuHost,
} from './homeMenus';
import { DialogueBar } from '../../ui/interaction/dialogueBar';
import { observeStageLayout, type StageLayoutHandle } from '../../ui/stageLayout';
import { showWorldBubble } from '../../ui/interaction/worldBubble';
import {
  furnitureTransform,
  renderHomeBagRackInnerSVG,
  renderHomeFridgeInnerSVG,
  renderHomeFrontDoorInnerSVG,
  renderHomePlayerAnimInnerSVG,
  renderRoomSVG,
  diningTableLabel,
  renderTableSettings,
  type RoomCharacterAction,
  type OutdoorView,
  type SeatTarget,
  type SleepBedTarget,
} from '../../renderers/home/roomScene';
import { buildActorAppearanceKey } from '../../ui/scene/rendering/svgCache';
import { registerHomePlayerRigMeta } from '../../ui/scene/actor/worldActorNode';
import type { ActorGesture } from '../../renderers/actor/character';
import { renderPetSVG } from '../../renderers/actor/pets';
import { renderFurnitureSVG } from '../../renderers/home/furniture';
import { KitchenHost } from './kitchenHost';
import { bindMealVisits, seatedMealGuest, tableFoodStacks } from './mealVisit';
import { chairIsCurrent, chooseChair } from '../../core/interaction/seats';
import { HOME_DINING_SEATS } from '../../core/scene/navigation/worldAnchors';
import { STREET_DIALOGUE } from '../../core/voice/streetDialogue.mjs';
import { POLLINATOR_LINES, pollinatorSpeechId } from '../../core/voice/pollinator.mjs';
import type { PollinatorSelection } from '../../ui/scene/ambient/pollinatorLayer';
import { resolveEffectiveNpcLook } from '../../core/actor/humanLooks';
import { HOME_INDOOR_PROFILE } from '../../core/scene/actor/indoorActorProfile';
import { SceneNpcLayer } from '../../ui/scene/actor/npcProjection';
import { registerVenueNpcCollision, unregisterVenueNpcCollision } from '../../ui/scene/actor/worldNpcs';
import { openMiniGamesHub } from '../education/miniGamesHub';
import { openPiggyBankModal } from '../economy/piggyBankModal';
import { isStarPhoneRinging, openStarPhone } from '../phone/starPhone';
import { openWardrobeModal } from './wardrobeModal';
import { openTownGuideBook } from '../town/townGuideBook';
import { GARDEN } from '../../core/home/room';
import { worldTimeView } from '../../core/scene/clock/worldClock';
import type { FacingDir } from '../../core/types';
import { PLAYER_SWIM_SPEED, POOL_ENTER_MS, RoomSimulation } from './roomSimulation';
import { GARDEN_POOL_FRONT_SORT_Y } from '../../renderers/home/gardenScene';
import { createSwingMotion } from '../../ui/motion/motionTimeline';
import { bindSlidingDoorLeaves } from '../../ui/scene/interaction/slidingDoorView';
import { HOME_FIRST_ARRIVAL, HOME_ENTRY_ARRIVAL, consumePortalArrival, preparePortalTransition } from '../../core/scene/mapRegistry';
import { bathFoamView, type BathFoamView } from '../../core/scene/home/bathFoam';
import { registerMapOverviewProvider } from '../../ui/scene/navigation/mapOverview';
import { phoneNotificationStore } from '../../ui/phone/phoneNotificationStore';
import {
  bagCapacityUnits,
  bagLabel,
  bagUsedUnits,
  equippedBagsViewOfSave,
  getEquippedBags,
  homeRackHookSlotsOfSave,
  physicalOfSave, umbrellaSlot, hasBothHandsFree, type UmbrellaAction,
  type BagInstance,
  type EquipmentSlot,
  type HandSlot,
} from '../../core/inventory/inventory';
import { economyGateway, shouldUseServerEconomy } from '../../storage/economyGateway';
import { renderBagIconSVG } from '../../renderers/inventory/bagArt';
import { HOME_WORLD_MAX_X, HOME_WORLD_MIN_X } from '../../core/home/room';

const FURNITURE_GROUPS = [
  { en: 'Living', zh: '生活', ids: 'table lamp floor_lamp tv_console sofa bookshelf wardrobe vanity mirror dresser rainbow_desk cloud_chair bunny_rack vanity_stool pink_fridge toy_phone moon_sofa' },
  { en: 'Bedroom', zh: '卧室', ids: 'bed nightlight cushion star_curtain' },
  { en: 'Pets', zh: '宠物', ids: 'petbed pet_tub paw_bowl pet_fountain yarn_basket cat_tree bunny_slide dog_cushion duck_nest dog_toy_basket pet_mirror toy_tunnel' },
  { en: 'Toys', zh: '玩具', ids: 'teddy toybox musicbox toy_kitchen star_tent' },
  { en: 'Bakery', zh: '甜品店', ids: 'counter btable menu displayshelf oven dessert_case rainbow_register cup_rack cookie_jar menu_board berry_table dessert_cart bouquet_rack teaset' },
] as const;

/** 与 voiceCatalog.test.ts 源码核对保持严格一致 */
const TIME_INFO: Record<RoomTime, { icon: string; enLabel: string; zh: string; en: string }> = {
  morning: { icon: '🌅', enLabel: 'Morning', zh: '早晨', en: 'Good morning! The sun is rising.' },
  day: { icon: '☀️', enLabel: 'Day', zh: '白天', en: 'It is daytime! Sunny and bright.' },
  evening: { icon: '🌇', enLabel: 'Evening', zh: '傍晚', en: 'Good evening! Sunset time.' },
  night: { icon: '🌙', enLabel: 'Night', zh: '夜晚', en: 'Good night! Time to rest.' },
};

const CHAR_INFO: Array<{ id: RoomCharacterAction; icon: string; enLabel: string; zh: string; en: string }> = [
  { id: 'stand', icon: '😊', enLabel: 'Stand', zh: '站立', en: 'I am ready to play!' },
  { id: 'sleep', icon: '💤', enLabel: 'Sleep', zh: '睡觉', en: 'Time for bed. Good night!' },
  { id: 'sing', icon: '🎤', enLabel: 'Sing', zh: '唱歌', en: "La la la! Let's sing a song!" },
  { id: 'dance', icon: '💃', enLabel: 'Dance', zh: '跳舞', en: "Let's dance together!" },
  { id: 'wave', icon: '👋', enLabel: 'Wave', zh: '招手', en: 'Hello! Nice to see you!' },
  { id: 'jump', icon: '⭐️', enLabel: 'Jump', zh: '跳跃', en: 'Jump, jump, hooray!' },
];

type Mode = 'play' | 'arrange' | 'decorate';

interface Placement {
  instanceId: string;
  x: number;
  y: number;
  rotation: number;
  z: number;
}

interface DragState extends Placement {
  def: FurnitureDef;
  grabX: number;
  grabY: number;
  moved: boolean;
  startX: number;
  startY: number;
  originX: number;
  originY: number;
}

interface HandHoldState {
  pointer: IndoorPointer;
  startedFromSleep: boolean;
}

interface ItemDragState {
  pointerId: number;
  instanceId: string;
  defId: string;
  startLogX: number;
  startLogY: number;
  dragging: boolean;
}

interface GarmentDragState {
  pointerId: number;
  item: ItemDef;
  startLogX: number;
  startLogY: number;
  dragging: boolean;
  fromPanel: boolean;
  cleanups: Array<() => void>;
}

interface CurtainDragState {
  pointerId: number;
  zone: HomeZoneId;
  startLogX: number;
  startRatio: number;
  currentRatio: number;
  moved: boolean;
}

interface QuiltDragState {
  pointerId: number;
  bedId: string;
  startLogY: number;
  moved: boolean;
}

const nextRotation = (def: FurnitureDef, rotation: number): number => (def.layer === 'rug' ? (rotation + 1) % 4 : def.id === 'sofa' ? (rotation === 0 ? 2 : rotation === 2 ? 3 : 0) : rotation === 2 ? 0 : 2);

const PET_LABELS: Record<PetActionId, readonly [string, string, string]> = {
  feed: ['Feed', 'Feed the pet.', '喂食'],
  pet: ['Pat', 'Pat the pet.', '摸摸'],
  play: ['Play', "Let's play together!", '一起玩'],
  brush: ['Brush', 'Brush its fur.', '梳毛'],
  wash: ['Bath', 'Give it a bath.', '洗澡'],
  sleep: ['Sleep', 'Time for bed.', '睡觉'],
};

const PET_WISH_LINES: Record<PetActionId, string> = {
  feed: 'You look hungry! Let me feed you.',
  pet: 'You want a gentle pat!',
  play: "Let's play ball together!",
  brush: "Let's brush your soft fur.",
  wash: 'Time for a warm bath!',
  sleep: 'You look sleepy. Time for bed.',
};

const PET_ICONS: Record<PetActionId, string> = {
  feed: '🍎',
  pet: '🤚',
  play: '🎾',
  brush: '💇',
  wash: '🛁',
  sleep: '💤',
};

const LOCK_HINT: Record<string, string> = {
  brush: '和小伙伴互动 5 次后解锁',
  wash: '发现它最喜欢的动作后解锁',
  sleep: '和小伙伴互动 2 次后解锁',
};

/** 边缘悬浮圆徽的糖果绘本矢量小图标（替代旧系统文字风格 emoji） */
function orbToySVG(): string {
  return `<svg viewBox="0 0 36 36" width="32" height="32" aria-hidden="true">
    <rect x="6" y="15" width="24" height="15" rx="5" fill="#F9A8D4" stroke="#DB2777" stroke-width="2"/>
    <rect x="4" y="11" width="28" height="6" rx="3" fill="#FDE047" stroke="#D97706" stroke-width="1.8"/>
    <path d="M18 11 V30" stroke="#FFF" stroke-width="2.4"/>
    <circle cx="14" cy="9" r="3" fill="#F472B6" stroke="#DB2777" stroke-width="1.5"/>
    <circle cx="22" cy="9" r="3" fill="#F472B6" stroke="#DB2777" stroke-width="1.5"/>
    <circle cx="18" cy="22" r="2.6" fill="#FEF08A"/>
  </svg>`;
}

/** 环境圆徽：外面下雨 / 雨夹雪、下雪时画云和雨丝雪花，阴天和不知道画一朵云，其余按时段画太阳或月亮 */
function orbEnvSVG(time: RoomTime, weather: WeatherKind): string {
  if (weather === 'rainy' || weather === 'sleet') {
    return `<svg viewBox="0 0 36 36" width="32" height="32" aria-hidden="true">
      <path d="M10 21a6 6 0 0 1 1-11.8 7 7 0 0 1 13.5 1.8A5 5 0 0 1 26 21Z" fill="#BAE6FD" stroke="#0284C7" stroke-width="2" stroke-linejoin="round"/>
      <path d="M13 24l-1.5 5M19 24l-1.5 5M25 24l-1.5 5" stroke="#38BDF8" stroke-width="2.2" stroke-linecap="round"/>
    </svg>`;
  }
  if (weather === 'snowy') {
    return `<svg viewBox="0 0 36 36" width="32" height="32" aria-hidden="true">
      <path d="M10 20a6 6 0 0 1 1-11.8 7 7 0 0 1 13.5 1.8A5 5 0 0 1 26 20Z" fill="#E0F2FE" stroke="#60A5FA" stroke-width="2" stroke-linejoin="round"/>
      <circle cx="12" cy="26" r="2.2" fill="#93C5FD"/><circle cx="18" cy="28" r="2.4" fill="#60A5FA"/><circle cx="24" cy="25" r="2.2" fill="#93C5FD"/>
    </svg>`;
  }
  if (weather === 'cloudy' || weather === 'foggy' || weather === 'unknown') {
    return `<svg viewBox="0 0 36 36" width="32" height="32" aria-hidden="true">
      <path d="M10 22a6 6 0 0 1 1-11.8 7 7 0 0 1 13.5 1.8A5 5 0 0 1 26 22Z" fill="${weather === 'unknown' ? '#E2E8F0' : '#CBD5E1'}" stroke="#94A3B8" stroke-width="2" stroke-linejoin="round"/>
    </svg>`;
  }
  if (time === 'night') {
    return `<svg viewBox="0 0 36 36" width="32" height="32" aria-hidden="true">
      <path d="M23 9a10 10 0 1 0 5 17 8.5 8.5 0 0 1-5-17Z" fill="#FDE047" stroke="#D97706" stroke-width="1.8" stroke-linejoin="round"/>
      <circle cx="25" cy="11" r="2" fill="#C084FC"/><circle cx="28" cy="17" r="1.6" fill="#F472B6"/>
    </svg>`;
  }
  const sunFill = time === 'evening' ? '#FB923C' : '#FDE047';
  const sunStroke = time === 'evening' ? '#EA580C' : '#D97706';
  return `<svg viewBox="0 0 36 36" width="32" height="32" aria-hidden="true">
    <circle cx="18" cy="18" r="7.5" fill="${sunFill}" stroke="${sunStroke}" stroke-width="2"/>
    <path d="M18 5v3M18 28v3M5 18h3M28 18h3M8.8 8.8l2.1 2.1M25.1 25.1l2.1 2.1M27.2 8.8l-2.1 2.1M10.9 25.1l-2.1 2.1" stroke="${sunStroke}" stroke-width="2.2" stroke-linecap="round"/>
  </svg>`;
}

function orbArrangeSVG(active: boolean): string {
  if (active) {
    return `<svg viewBox="0 0 36 36" width="30" height="30" aria-hidden="true">
      <path d="M9 19l6 6 12-13" fill="none" stroke="#FFFFFF" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>`;
  }
  return `<svg viewBox="0 0 36 36" width="32" height="32" aria-hidden="true">
    <rect x="8" y="11" width="20" height="10" rx="4" fill="#FBCFE8" stroke="#DB2777" stroke-width="2"/>
    <rect x="5" y="16" width="6" height="10" rx="3" fill="#F9A8D4" stroke="#DB2777" stroke-width="2"/>
    <rect x="25" y="16" width="6" height="10" rx="3" fill="#F9A8D4" stroke="#DB2777" stroke-width="2"/>
    <rect x="9" y="19" width="18" height="7" rx="3" fill="#F472B6" stroke="#DB2777" stroke-width="2"/>
    <path d="M10 26v3M26 26v3" stroke="#9D174D" stroke-width="2.4" stroke-linecap="round"/>
  </svg>`;
}

const HOME_OUTLINE_KEYS = ['data-scene-item', 'data-home-prop', 'data-home-part-of', 'data-id', 'data-piggy-bank',
  'data-star-phone', 'data-curtains', 'data-window-glass'];
const HOME_OUTLINE_ROOT = HOME_OUTLINE_KEYS.map(key => key === 'data-id' ? '.furn[data-id]' : `[${key}]`).join(',');
const HOME_OUTLINE_BUTTON = '[role="button"]';

/** When an interaction replaces the SVG, rebind to the same control inside its physical owner. */
function restoredOutlineTarget(svg: SVGSVGElement, previous: Element): Element | null {
  const root = previous.closest(HOME_OUTLINE_ROOT);
  const key = root && HOME_OUTLINE_KEYS.find(attr => root.hasAttribute(attr));
  if (!root || !key) return null;
  const replacement = svg.querySelector(`[${key}="${CSS.escape(root.getAttribute(key)!)}"]`);
  if (root === previous || !replacement) return replacement;
  const i = Array.from(root.querySelectorAll(HOME_OUTLINE_BUTTON)).indexOf(previous);
  return replacement.querySelectorAll(HOME_OUTLINE_BUTTON)[i] ?? null;
}

export class RoomEditor {
  mode: Mode = 'play';
  private selectedId: string | null = null;
  private carry: { instanceId?: string; def: FurnitureDef } | null = null;
  private carryRotation = 0;
  private shelf: 'mine' | 'all' | 'shop' = 'mine';
  private shelfGroup = '';
  private shelfPage = 0;
  private shelfPreview?: string;
  private lastStored?: string;
  private catalogue?: ModalHandle;
  private desktop = window.matchMedia('(min-width: 1100px)');
  private purchasing = false;
  private drag: DragState | null = null;
  private handHold: HandHoldState | null = null;
  private itemDrag: ItemDragState | null = null;
  private garmentDrag: GarmentDragState | null = null;
  private curtainDrag: CurtainDragState | null = null;
  private quiltDrag: QuiltDragState | null = null;
  private camPan: IndoorPointer | null = null;
  private zoneNav: SceneZoneNavigation | null = null;
  private offscreenPlayer: OffscreenPlayerIndicator | null = null;
  private mobileMoreOpen = false;
  private orientationTipEl: HTMLElement | null = null;
  private orientationTipShown = false;
  private viewport: LandscapeViewportController | null = null;
  private ghostDrag: DragGhostController | null = null;
  private homeDragPixi: HomeDragPixiBridge | null = null;
  private wardrobeCategory: WardrobeTabId = 'dress';
  private storyCard: BedroomStoryCard | null = null;
  private toyboxStrip: BedroomToyboxStrip | null = null;
  private interaction: InteractionState = createInteractionState();
  private twirlKey?: string;
  private completedGentleWishes = new Set<string>();
  private lastSpokenKey = '';
  private lastSpokenAt = 0;
  /** Doc 39 M2/M5：区分整图结构变化与单实体局部变化，普通换装/装备/挂包架/门开关/冰箱更新零全图重建 */
  private lastLiveStructuralKey = '';
  private lastLivePlayerKey = '';
  private lastLiveHomeRackKey = '';
  private lastLiveFridgeCount = -1;
  private lastTableKey = '';
  private lastFridgeOpen = false;
  private lastLiveDoorOpen: boolean | null = null;
  private lastLivePhoneRinging: boolean | null = null;
  private readonly mirrors = new MirrorLayer();
  /** 每次挂载房间 SVG 后重新绑定当前移门的稳定节点 */
  private updateGardenDoor?: ReturnType<typeof bindSlidingDoorLeaves>;
  /** 50 号 §4：泳池入水 / 上岸 / 游动的那一段过渡的编号（换了一段，旧的就不许再动主角） */
  private poolTween = 0;
  /** 上次画图时的天气种类（换了才重画窗户雨雪） */
  private lastWeatherKind: WeatherKind = 'unknown';
  /** 50 号 §7.2：上次画图时的院子地表雪 / 湿 / 积水档位 */
  private lastSurfaceKey = '0:0:0';
  /** 50 号 §9：院子户外的雨雪雾层（只覆盖院子 x ≥ 800） */
  private weatherLayer: WeatherLayer | null = null;
  /** 开着的天气仙女面板 */
  private fairyModal: ModalHandle | null = null;
  /** 天气变了的通知（卸载时退订） */
  private offWeather: (() => void) | null = null;
  /** 上一次看真实时钟是什么时候（户外时段每半分钟更新一次） */
  private lastOutdoorLightAt = Number.NaN;
  private selectedRackHook: 0 | 1 | null = null;
  private pendingRackHook: 0 | 1 | null = null;
  private bagDrag: {
    pointerId: number;
    bag: BagInstance;
    startLogX: number;
    startLogY: number;
    dragging: boolean;
    cleanups: Array<() => void>;
  } | null = null;
  private externalToyDrag: {
    pointerId: number;
    instanceId: string;
    defId: string;
    startLogX: number;
    startLogY: number;
    dragging: boolean;
    cleanups: Array<() => void>;
  } | null = null;
  private ghost: { x: number; y: number; rotation: number; valid: boolean } | null = null;
  private overlay: { svg: SVGSVGElement; rect: SVGRectElement; art: SVGGElement } | null = null;
  private undoStack: (Placement | PlacedFurniture[])[] = [];
  private root = h('div', { class: 'room-editor' });
  private canvas: SVGSVGElement | null = null;
  private canvasWrap: HTMLElement | null = null;
  private bubbleLayer: HTMLElement | null = null;
  private scope = new SceneScope();
  private drawOffs: Array<() => void> = [];
  /** 正按在房间画布上的指针（按下到抬起）；空集 = 没有 */
  private tapPointers = new Set<number>();
  /** 刚抬起、还在等浏览器派发 click */
  private tapAwaitingClick = false;
  /** 点按途中被推迟的重绘，等这一下点完再补 */
  private drawDeferred = false;
  private happyUntil = 0;
  private suppressClick = false;
  /** 49 号 §3：这一次画布 click 是不是「点了空地」（只有它不断开双击候选） */
  private groundTapTaken = false;
  private timeAutoMode = true;
  private charAction: RoomCharacterAction = 'stand';
  private hideCharOnBed = false;
  private themePage = 0;
  private layoutPage = 0;
  private kbFocus: string | 'canvas' | null = null;

  // ── M1 全舞台活房间专属状态（仅 home 使用） ──
  private runtime: SceneRuntime | null = null;
  private kitchenHost: KitchenHost | null = null;
  private homeNpcs: SceneNpcLayer | null = null;
  private mealVisits: ReturnType<typeof bindMealVisits> | null = null;
  /** 57 号 R5：小物品位置栈（几何 + 附着 + 领域事件，一个 runtime commit） */
  private itemSync: ItemLocationSync | null = null;
  /** 上一次落进位置栈的状态签名：存档没变就不重复重建 */
  private itemSyncSignature = '';
  /** 自己的提交在途：存档回写触发的 onStoreUpdate 不能抢先重建一次（否则同一条位置变化会发两次事件） */
  private itemCommitInFlight = false;
  private itemMotion: ItemMotionController | null = null;
  private itemOutlines: ReturnType<typeof createItemOutlines> | null = null;
  private voiceQueue: SceneVoiceQueue | null = null;
  private objectMenu: EntityInteractionPanel | null = null;
  private openMenuBuilder: (() => ObjectMenuConfig | null) | null = null;
  private sim: RoomSimulation | null = null;
  private dock: ActionDock | null = null;
  private dialogue: DialogueBar | null = null;
  private layoutHandle: StageLayoutHandle | null = null;
  private stageHost: HTMLElement | null = null;
  private drawerEl: HTMLElement | null = null;
  private envPopoverEl: HTMLElement | null = null;
  private floatLeftEl: HTMLElement | null = null;
  private floatRightEl: HTMLElement | null = null;
  private wishBannerEl: HTMLElement | null = null;
  private envOpen = false;
  private petSubMode: 'actions' | 'dress' | 'play' | 'give' | 'wish' = 'actions';
  private petGiveTargetIdx = 0;
  private petWishIdx = -1;
  private petWishRetried = false;
  private petWishShowWords = false;
  /** 43 号 H22：心愿答对后先把反馈说完，再读下一条心愿（这个定时器到点才切到下一条） */
  private petWishNextTimer: number | null = null;
  private petActionBusy = false;
  private activePetAction: string | undefined;
  private activeDockKind: 'pet' | 'toybox' | 'clock' | 'mirror' | 'photos' | null = null;
  private sleepBed: SleepBedTarget | null = null;
  private activeSeat: SeatTarget | null = null;
  private swingMotion: ReturnType<typeof createSwingMotion> | null = null;
  private hugging: string | null = null;
  private changingUmbrella = false;
  private charGesture: ActorGesture = 'none';
  private gestureTimer: number | null = null;
  private toiletFlushingUntil = 0;
  private towelWipingUntil = 0;
  private towelWipeTimer: number | null = null;
  private toyboxAutoCloseTimer: number | null = null;
  private flushTimer: number | null = null;
  private bathtubWaterOn = false;
  private bathtubWaterLevel = 0.65;
  private bathtubFillTimer: number | null = null;
  /** 浴缸泡沫：最近一次加泡泡的时间（0 = 没有泡沫）；开始消散的时间（0 = 尚未消散）；下一次变化的定时器 */
  private bathFoamAddedAt = 0;
  private bathFoamFadeAt = 0;
  private bathFoamTimer: number | null = null;
  private petBathBubblesUntil = 0;
  private petBubbleTimer: number | null = null;
  private petBathFallbackTimer: number | null = null;
  private arrangeZone: HomeZoneId = 'living';
  private arrangeTab: 'furniture' | 'themes' = 'furniture';
  /** 43 号 H14：家具抽屉看「我的」还是「全部家具」（全部里没买的只看不卖） */
  private arrangeScope: 'mine' | 'all' = 'mine';
  /** 43 号 H08：正在挑照片的那个相框（照片墙实例 id + 第几个相框）；没在挑时为空 */
  private photoFramePicker: { instanceId: string; frame: number } | null = null;
  private hoverX = NaN;
  private hoverY = NaN;
  private lastHoverWord = '';
  private lastHoverAt = 0;

  constructor(
    private game: Game,
    private roomId: RoomId,
    /** 场景额外挂进工具栏的内容（甜品店沿用；小屋已收口到场景物件） */
    private tools: () => Child[] = () => [],
  ) {}

  private get isLiveHome(): boolean {
    return this.roomId === 'home';
  }

  private homeBounds(): RoomColBounds | undefined {
    return this.isLiveHome ? { minCol: HOME_MIN_COL, maxCol: HOME_MAX_COL } : undefined;
  }

  get room(): RoomRecord {
    return roomOf(this.game.s, this.roomId);
  }

  get defs() {
    return this.game.content.furniture;
  }

  mount(parent: HTMLElement): void {
    parent.appendChild(this.root);
    this.scope.own(this.game.subscribe(action => this.onStoreUpdate(action)));

    // 整屋重绘会把房间 SVG 整个换掉。按下和抬起之间（或抬起之后、click 派发之前）换掉，
    // 浏览器就不再派发 click——孩子（或用例）这一下就白点了。所以点按途中不重绘，等这一下点完再补。
    // 只拦「按在房间画布上」的那一下：HUD、弹窗上的点按照常立即重绘。
    this.scope.listen(
      window,
      'pointerdown',
      (e) => {
        if ((e.target as Element | null)?.closest?.('svg.room-canvas')) {
          // 49 号 §3：多指的时候这一下不接，上一击也不再是双击的候选
          if (this.tapPointers.size) this.sim?.clearGroundTaps();
          this.tapPointers.add(e.pointerId);
        } else {
          // 按在画布外面（HUD、弹窗、菜单）：更不是「点了空地」
          this.sim?.clearGroundTaps();
        }
      },
      true,
    );
    const endTap = (e: Event) => {
      this.tapPointers.delete((e as PointerEvent).pointerId);
      // 系统手势抢走了指针：这一下不算点击
      if (e.type === 'pointercancel') this.sim?.clearGroundTaps();
      if (this.tapPointers.size) return;
      this.tapAwaitingClick = true;
      // 抬起了却迟迟没有 click（拖动、触摸被浏览器接管）：到点就放行
      this.scope.after(350, () => {
        if (!this.tapPointers.size) this.tapAwaitingClick = false;
        this.flushDeferredDraw();
      });
    };
    this.scope.listen(window, 'pointerup', endTap, true);
    this.scope.listen(window, 'pointercancel', endTap, true);
    this.scope.listen(
      window,
      'click',
      () => {
        if (!this.tapAwaitingClick || this.tapPointers.size) return;
        this.tapAwaitingClick = false;
        // click 的处理函数里要重绘就照常重绘；被推迟的那一次排在整个 click 派发完之后
        this.scope.after(0, () => this.flushDeferredDraw());
      },
      true,
    );
    const dropAll = () => {
      this.tapPointers.clear();
      this.tapAwaitingClick = false;
      this.flushDeferredDraw();
    };
    this.scope.listen(window, 'blur', dropAll);
    this.scope.listen(document, 'visibilitychange', () => {
      if (document.visibilityState === 'hidden') dropAll();
    });

    if (this.isLiveHome) {
      this.root.classList.add('is-live-home');
      // 50 号 §7.1：跟着统一现实时钟（校准过的服务器时间、小镇时区），不看未校准的本机设备钟点
      if (this.timeAutoMode && (worldClock.source === 'server' || worldClock.devClockActive)) {
        const autoTime = autoRoomTimeAt(worldClock.now());
        if (this.room.ambience.time !== autoTime) {
          void this.game.do({ type: 'setAmbience', room: 'home', time: autoTime });
        }
      }

      // 构建统一场景运行层（SceneRuntime）与活房间五层壳体
      this.runtime = new SceneRuntime({
        sceneId: 'home',
        sessionId: makeId('home-sess'),
        scope: this.scope,
        cameraBounds: HOME_CAMERA_BOUNDS,
        initialCamX: -90,
      });
      this.runtime.enter();
      this.scope.own(this.runtime.onTick((dtMs) => this.swingMotion?.tick(dtMs)));
      this.kitchenHost = new KitchenHost({
        game: this.game, scope: this.scope, runtime: this.runtime,
        dining: () => this.openDiningKitchenStage(),
      });
      this.itemOutlines = createItemOutlines(this.runtime);
      this.itemMotion = new ItemMotionController(this.scope, this.runtime.inFlight, this.runtime);
      this.voiceQueue = new SceneVoiceQueue(this.game, this.scope);
      this.objectMenu = new EntityInteractionPanel(this.scope);
      this.dock = new ActionDock(this.scope);
      this.dialogue = new DialogueBar(this.scope);
      const firstHome = this.game.consumeFirstHome();
      const homeArrival = consumePortalArrival(this.game.s.profile.characterId, 'home') ??
        (firstHome ? HOME_FIRST_ARRIVAL : HOME_ENTRY_ARRIVAL);
      const arrivalZone: HomeZoneId =
        HOME_ZONES.some((z) => z.id === homeArrival.zoneId) ? (homeArrival.zoneId as HomeZoneId) : 'entryway';

      this.sim = new RoomSimulation(
        this.scope,
        this.defs,
        this.room.furniture,
        this.game.s.pet.sleeping,
        {
          onBubble: (anchor, en, zh, icon, tag) => this.showBubbleAt(anchor.x, anchor.y, en, zh, icon, tag),
          onBubblePop: (anchor) => {
            this.game.audio.pop();
            this.showBubbleAt(anchor.x, anchor.y - 12, 'Pop!', '啪！', '🧼', 'pop');
          },
          onBallKick: () => {
            this.game.audio.pop();
          },
          onPetReactDone: (kind) => {
            if (this.activePetAction === kind) this.activePetAction = undefined;
            // 追光点提前结束（小伙伴已经扑到 4 次）：主角放下激光笔
            if (kind === 'chase' && this.charGesture === 'laser_point') this.endPlayerGesture();
            // 宠物跑回垫子并真正入睡后，切换为趴卧闭眼睡姿（跑步途中保持站姿奔跑）
            if (kind === 'sleep' && this.root.isConnected) this.draw();
          },
          onUnreachable: (anchor) => {
            this.game.audio.gentle();
            this.showBubbleAt(anchor.x, Math.max(66, anchor.y - 60), "I can't reach it.", '过不去那里哦，换个路试试吧～', '🚧', 'unreachable');
            this.speakThrottled("I can't reach it.");
          },
          onCamera: (x, y, w, h) => {
            this.weatherLayer?.setViewport(x, y, w, h, { x: GARDEN.minX, y: 0, w: HOME_WORLD_MAX_X - GARDEN.minX, h: ROOM_H });
          },
          onPollinatorSelect: (selection) => this.onPollinatorTap(selection),
          getPeople: () => this.homeNpcs?.views() ?? [],
          onFrame: () => {
            this.repositionObjectMenu();
            this.syncOffscreenPlayerIndicator();
            this.syncMirrorGait();
            this.syncAutoDoor();
            this.syncOutdoorLight();
            const curZ = this.sim?.currentZone();
            if (curZ) this.zoneNav?.setCurrentZone(curZ);
            if (this.sim?.playerZone() === 'kitchen') this.kitchenHost?.preload();
          },
        },
        true,
        {
          point: homeArrival.point,
          petPoint: homeArrival.petPoint,
          facing: homeArrival.facing,
          zoneId: arrivalZone,
        },
        this.runtime,
      );
      this.attachMealResidents(this.runtime, this.sim);
      // 49 号 §6：每一帧告诉仿真——主人占着哪些家具（小伙伴不抢，主人要用时它先下来）、哪些内置面现在能用
      this.sim.setPlayerUseProbe(() => this.surfaceProbe());

      // 57 号 R5：小物品位置栈挂在这张图的运行层上（几何 / 附着 / 领域事件同一个 commit）
      this.itemSync = new ItemLocationSync({
        geometry: this.runtime.geometry,
        ownerId: this.game.s.profile.characterId,
        attachments: this.sim.surfaceBoard,
      });
      this.loadItemLocations();

      this.stageHost = h('div', { class: 'room-stage live-stage' });
      this.canvasWrap = h('div', { class: 'room-canvas-wrap live-canvas-wrap' });
      // 50 号 §9：户外雨雪雾层盖在房间画布上面、气泡与 HUD 下面，裁切到院子范围
      this.weatherLayer = new WeatherLayer(this.canvasWrap, 50);
      // 76 号：院子雨雪统一进 PixiFxLayer GPU 对象池（DOM 天气层只保留轻雾呼吸与院子裁切跟随）
      this.weatherLayer.setAmbientSink((rates) => this.sim?.getRenderer()?.setAmbientWeather(rates));
      this.bubbleLayer = h('div', { class: 'room-bubble-layer', 'aria-hidden': 'false' });
      this.canvasWrap.append(this.bubbleLayer);
      this.stageHost.append(this.canvasWrap);

      this.wishBannerEl = h('div', { class: 'pet-wish-banner', hidden: true });
      this.drawerEl = h('section', { class: 'room-drawer', 'aria-label': '家具抽屉', hidden: true, dataset: { open: 'false' } });
      this.envPopoverEl = h('section', { class: 'home-env-popover', 'aria-label': '房间环境与主题', hidden: true, dataset: { open: 'false' } });
      this.floatLeftEl = h('div', { class: 'home-float-left', role: 'group', 'aria-label': '快捷互动' });
      this.floatRightEl = h('div', { class: 'home-float-right', role: 'group', 'aria-label': '房间工具' });
      const homeZoneDefs: SceneZoneDef[] = HOME_ZONES.map((z) => ({
        id: z.id,
        icon: z.icon,
        en: z.id === 'living' ? 'Living Room' : z.id === 'entryway' ? 'Entrance' : z.en,
        zh: z.zh,
        minX: z.minCol * CELL,
        maxX: z.maxCol * CELL,
        centerX: z.centerX,
      }));
      this.zoneNav = new SceneZoneNavigation({
        scope: this.scope,
        zones: homeZoneDefs,
        mode: 'linear',
        initialZoneId: arrivalZone,
        showQuickIndex: false,
        ariaLabel: '房间区域切换',
        onNavigate: (z) => {
          const zoneId = z.id as HomeZoneId;
          if (zoneId === 'kitchen') this.kitchenHost?.preload();
          this.game.audio.click();
          this.mobileMoreOpen = false;
          if (zoneId !== 'bedroom') {
            this.interaction = resetTransientOverlays(this.interaction);
            this.storyCard?.close();
            this.toyboxStrip?.sync(false, this.currentSceneItems(), null);
          }
          this.openMenuBuilder = null;
          this.objectMenu?.close(false);
          this.sim?.jumpToZone(zoneId);
          this.syncHomeHudTitle();
        },
        onCancelNavSpeech: () => this.voiceQueue?.clearPending(),
        onSpeakZone: (z) => this.voiceQueue?.speakNoun(z.en, z.zh),
      });
      this.offscreenPlayer = new OffscreenPlayerIndicator({
        scope: this.scope,
        onFindPlayer: () => {
          this.game.audio.click();
          this.sim?.focusPlayerSmooth();
          this.syncHomeHudTitle();
        },
      });
      this.objectMenu.onLayoutChange((layout) => {
        this.zoneNav?.setOccludedSides(layout ? layout.occludedSides : null);
      });
      // 50 号 §7：有效天气换了种类就重画（窗外的雨雪、圆徽上的图标）
      this.offWeather = worldEnvironment.subscribe(() => this.onWeatherChange());
      this.orientationTipEl = h('div', { class: 'home-orientation-tip', role: 'status', 'aria-live': 'polite', hidden: true });

      this.ghostDrag = new DragGhostController(this.scope);
      this.getHomeDragPixi().ghostAdapter();
      const overlayCbs = {
        onTakeOutItem: (instanceId: string) => this.takeItemOutOfToybox(instanceId),
        onStartItemDrag: (instanceId: string, e: PointerEvent) => this.beginExternalToyboxItemDrag(instanceId, e),
        onPutPickedInBox: () => {
          const picked = this.heldSceneItemId();
          if (picked) this.requestPlaceSceneItem(picked, { kind: 'container', owner: TOYBOX_OWNER });
        },
        onCloseToybox: () => {
          this.interaction = toggleToyboxOpen(this.interaction, false);
          this.draw();
        },
        onStoryPageChange: (page: number | null) => {
          this.interaction = { ...this.interaction, storyBookPage: page };
        },
        onSpeakLine: (en: string) => this.speakThrottled(en),
      };
      this.storyCard = new BedroomStoryCard(this.game, overlayCbs);
      this.toyboxStrip = new BedroomToyboxStrip(this.game, overlayCbs);

      mount(
        this.root,
        this.stageHost,
        this.dock.el,
        this.objectMenu.el,
        this.wishBannerEl,
        this.dialogue.el,
        this.storyCard.el,
        this.toyboxStrip.el,
        this.floatLeftEl,
        this.floatRightEl,
        this.zoneNav.el,
        this.offscreenPlayer.el,
        this.envPopoverEl,
        this.drawerEl,
        this.orientationTipEl,
        this.ghostDrag.el,
      );

      this.viewport = new LandscapeViewportController({
        scope: this.scope,
        onChange: (vp, meta) => this.onViewportChange(vp, meta),
      });
      const initVp = this.viewport.current;
      this.sim.setViewportMetrics(initVp.logicalW, initVp.logicalH);
      this.sim.setFootprintActors(humanFootprintKindOf(this.game.s.profile.outfit, this.game.content), this.game.s.pet.kind);
      this.sim.jumpToZone(arrivalZone, { instant: true });
      if (firstHome && homeArrival === HOME_FIRST_ARRIVAL) {
        const timer = window.setTimeout(() => {
          cancel();
          if (!this.sim || document.querySelector('.modal-backdrop') || this.game.s.pet.sleeping) return;
          this.sim.greetAtHome(() => this.game.audio.petCall(this.game.s.pet.kind));
        }, 850);
        const cancel = () => {
          window.clearTimeout(timer);
          window.removeEventListener('pointerdown', cancel, true);
          window.removeEventListener('xw:overlay-toggle', cancel);
        };
        window.addEventListener('pointerdown', cancel, true);
        window.addEventListener('xw:overlay-toggle', cancel);
        this.scope.own(cancel);
      }
      if (initVp.rotated) this.showOrientationTipOnce(initVp);

      // M1：注册小屋只读地图概览数据提供者（5 区域 + 玩家实时坐标 + 相机视窗，严禁传送/切镜头）
      this.scope.own(
        registerMapOverviewProvider(() => {
          const pose = this.sim?.getPlayerPose() ?? {
            x: HOME_ENTRY_ARRIVAL.point.x,
            y: HOME_ENTRY_ARRIVAL.point.y,
            facingDir: HOME_ENTRY_ARRIVAL.facing,
          };
          const cm = this.sim?.getCameraMetrics();
          const camX = this.sim?.getCamX() ?? 0;
          const zoneColors: Record<HomeZoneId, string> = {
            bathroom: '#e0f2fe',
            bedroom: '#fce7f3',
            living: '#fef3c7',
            entryway: '#ffedd5',
            kitchen: '#dcfce7',
            garden: '#bbf7d0',
          };
          return {
            mapId: 'home',
            titleEn: 'My Secret House',
            titleZh: '我的秘密小屋',
            worldBounds: {
              minX: HOME_WORLD_MIN_X,
              maxX: HOME_WORLD_MAX_X,
              minY: 0,
              maxY: ROOM_H,
            },
            playerPos: { x: pose.x, y: pose.y, facing: pose.facingDir },
            cameraRect: cm ? { x: camX, y: cm.viewY, w: cm.viewW, h: cm.viewH } : undefined,
            zones: HOME_ZONES.map((z) => ({
              id: z.id,
              icon: z.icon,
              en: z.id === 'living' ? 'Living Room' : z.id === 'entryway' ? 'Entrance' : z.en,
              zh: z.zh,
              x: z.minCol * CELL,
              y: 36,
              w: (z.maxCol - z.minCol) * CELL,
              h: ROOM_H - 56,
              color: zoneColors[z.id],
            })),
            landmarks: [
              ...Array.from(BUILT_IN_HOME_OBJECT_MAP.values(), obj => {
                const pool = obj.id === 'garden_pool' ? GARDEN.pool : null;
                const door = obj.fn === 'exit_door' || obj.id === 'garden_auto_door';
                const w = obj.id.includes('tree') ? 76 : 56;
                const h = obj.id.includes('tree') ? 88 : 40;
                return {
                  id: obj.id, icon: '', en: obj.wordEn, zh: obj.wordZh,
                  x: pool ? pool.minX : obj.x - w / 2, y: pool ? pool.minY : obj.y - h,
                  w: pool ? pool.maxX - pool.minX : w, h: pool ? pool.maxY - pool.minY : h,
                  kind: door ? 'door' as const : 'fixture' as const,
                };
              }),
              ...GARDEN.flowers.map(b => ({ id: b.id, x: b.minX, y: b.minY, w: b.maxX-b.minX, h: b.maxY-b.minY,
                en: 'Flowers', zh: '花坛', icon: '', kind: 'fixture' as const })),
              ...this.room.furniture.map(p => {
                const def = this.game.content.furniture.get(p.furnitureId)!;
                const { x, y } = artTransform(def, p);
                return { id: p.instanceId, icon: '', en: def.en, zh: def.zh, x, y, w: def.artW, h: def.artH,
                  kind: 'fixture' as const, furniture: def, accent: this.game.content.roomThemes.get(this.room.themeId)?.accent };
              }),
            ],
          };
        }),
      );

      this.scope.own(
        phoneNotificationStore.subscribe(() => {
          if (this.root.isConnected && !this.hasActivePlayGesture()) {
            this.draw();
          }
        }),
      );
      // M2：离场/销毁时统一停止浴缸循环水流声与各类计时器，绝不泄漏节点或卡住状态
      this.scope.own(() => {
        this.stopBathtubWater(false);
        this.clearM2Timers();
        this.activePetAction = undefined;
        this.charGesture = 'none';
        this.bathFoamAddedAt = 0;
        this.bathFoamFadeAt = 0;
      });

      this.scope.listen(window, 'blur', () => this.cancelAllGestures());
      this.scope.listen(document, 'visibilitychange', () => {
        if (document.visibilityState === 'hidden') this.cancelAllGestures();
      });

      this.layoutHandle = observeStageLayout(this.root, {
        scope: this.scope,
        obstacleSelectors: ['.action-dock.is-open', '.room-drawer.is-open', '.dialogue-bar.is-open'],
      });

      // 定时轻呼唤声（在房间玩且非睡觉、无弹窗时偶发）
      const schedulePetCall = () => {
        this.scope.after(26_000 + Math.random() * 28_000, () => {
          if (document.visibilityState === 'visible' && this.game.hasProfile && this.mode === 'play' && !hasOpenModal()) {
            const pet = this.game.s.pet;
            if (!pet.sleeping) this.game.audio.petCall(pet.kind);
          }
          schedulePetCall();
        });
      };
      schedulePetCall();
    }

    // 世界调时立即刷新窗景、院子和钟面。常规帧仍使用已有的节流。
    this.scope.own(worldClock.onClockChange(() => {
      this.updateClockHands();
      if (this.isLiveHome) this.syncOutdoorLight(true);
    }));

    // 挂钟走针与自动时段切换
    this.scope.every(1000, () => {
      this.updateClockHands();
      if (this.isLiveHome && this.timeAutoMode && this.game.hasProfile && (worldClock.source === 'server' || worldClock.devClockActive)) {
        const autoTime = autoRoomTimeAt(worldClock.now());
        if (this.room.ambience.time !== autoTime) {
          void this.game.do({ type: 'setAmbience', room: 'home', time: autoTime });
        }
      }
    });

    const onMedia = () => {
      this.catalogue?.close();
      this.draw();
    };
    this.scope.listen(this.desktop, 'change', onMedia);

    this.scope.sub(onModalChange, () => {
      if (!hasOpenModal()) this.scope.after(0, () => this.restoreFocus());
      this.sim?.setModePaused(this.mode === 'arrange' || hasOpenModal());
    });

    this.draw();
  }

  unmount(): void {
    this.cancelAllGestures();
    this.itemSync?.unload(this.homeMapId());
    this.itemSync = null;
    this.itemSyncSignature = '';
    if (this.petWishNextTimer !== null) {
      window.clearTimeout(this.petWishNextTimer);
      this.petWishNextTimer = null;
    }
    this.catalogue?.close();
    this.viewport?.dispose();
    this.viewport = null;
    this.ghostDrag = null;
    this.wardrobeCategory = 'dress';
    this.storyCard = null;
    this.toyboxStrip = null;
    this.sim?.dispose();
    this.sim = null;
    this.swingMotion?.dispose();
    this.swingMotion = null;
    this.itemMotion?.cancelAll();
    this.itemMotion = null;
    this.itemOutlines = null;
    this.objectMenu?.close(false);
    this.objectMenu = null;
    this.openMenuBuilder = null;
    this.voiceQueue?.clearPending();
    this.voiceQueue = null;
    this.runtime?.dispose();
    this.runtime = null;
    this.dock = null;
    this.dialogue = null;
    this.layoutHandle = null;
    this.drawOffs.forEach((off) => off());
    this.drawOffs = [];
    this.offWeather?.();
    this.offWeather = null;
    this.weatherLayer?.dispose();
    this.weatherLayer = null;
    if (this.fairyModal) closeModal(this.fairyModal);
    this.fairyModal = null;
    this.scope.dispose();
    this.kitchenHost = null;
    this.game.audio.stopSong();
    this.game.audio.setWeatherAmbient('off');
    if (!this.game.shouldPreserveVoiceOnTransition()) this.game.voice.stop();
    this.root.remove();
  }

  /** 点按途中被推迟的那次重绘：等这一下点完（不再有指针按着、click 也派发过了）再补 */
  private flushDeferredDraw(): void {
    if (!this.drawDeferred || this.tapPointers.size || this.tapAwaitingClick || this.drag || !this.root.isConnected) return;
    this.drawDeferred = false;
    this.draw();
  }

  private onStoreUpdate(action?: Action['type']): void {
    if (!this.game.hasProfile) return;
    if (action !== 'setSettings') {
      this.sim?.syncRoom(this.defs, this.room.furniture, this.game.s.pet.sleeping);
      this.resyncItemLocations();
    }
    this.draw();
  }

  private updateClockHands(): void {
    if (!this.canvas) return;
    const now = new Date();
    const hDeg = (((now.getHours() % 12) + now.getMinutes() / 60) * 30).toFixed(1);
    const mDeg = ((now.getMinutes() + now.getSeconds() / 60) * 6).toFixed(1);
    const sDeg = (now.getSeconds() * 6).toFixed(1);
    this.canvas.querySelectorAll<SVGElement>('[data-clock-hour]').forEach((el) => el.setAttribute('transform', `rotate(${hDeg} 22 27)`));
    this.canvas.querySelectorAll<SVGElement>('[data-clock-min]').forEach((el) => el.setAttribute('transform', `rotate(${mDeg} 22 27)`));
    this.canvas.querySelectorAll<SVGElement>('[data-clock-sec]').forEach((el) => el.setAttribute('transform', `rotate(${sDeg} 22 27)`));
  }

  private label(en: string, zh: string): HTMLElement {
    return bilingual(en, zh, this.game.s.settings.languageMode);
  }

  private showBubbleAt(x: number, y: number, en: string, zh: string, icon?: string, tag?: string, speakable = true, replayEn?: string): void {
    if (!this.bubbleLayer) return;
    const isPano = this.isLiveHome && this.mode === 'play';
    const { xPct, yPct } =
      isPano && this.sim
        ? worldToStagePercent(x, y, this.sim.getCamX(), this.sim.getCameraMetrics())
        : RoomSimulation.toPct({ x, y }, 0, ROOM_W);
    showWorldBubble(this.bubbleLayer, {
      xPct,
      yPct,
      en,
      zh,
      icon,
      tag,
      languageMode: this.game.s.settings.languageMode,
      scope: this.scope,
      onReplay: speakable ? () => this.game.speakAction(replayEn ?? en) : undefined,
    });
  }

  private speakThrottled(en: string): void {
    const clean = en.trim();
    if (!clean) return;
    const now = Date.now();
    if (clean === this.lastSpokenKey && now - this.lastSpokenAt < 550) return;
    this.lastSpokenKey = clean;
    this.lastSpokenAt = now;
    this.game.speakAction(clean);
  }

  /** 点选院子蜜蜂 / 蝴蝶：打断重播对应 Maisie 整句录音（不叠音），同步双语气泡且重听不换句 */
  private onPollinatorTap(selection: PollinatorSelection): void {
    if (!this.isLiveHome || this.mode !== 'play' || hasOpenModal()) return;
    const lines = POLLINATOR_LINES[selection.species];
    const line = this.voiceQueue?.rotator.nextVariant(`pollinator:${selection.species}`, lines) ?? lines[0];
    if (!line) return;
    this.voiceQueue?.clearPending();
    this.game.audio.click();
    this.game.speakActionSpeech(pollinatorSpeechId(line.id), { interrupt: true, replay: true });
    this.showBubbleAt(selection.x, selection.y - 20, line.en, line.zh, selection.species === 'bee' ? '🐝' : '🦋', 'pollinator', true, line.en);
  }

  private clientToLogical(clientX: number, clientY: number): { x: number; y: number } {
    if (this.viewport) return this.viewport.clientToLogical(clientX, clientY);
    return { x: clientX, y: clientY };
  }

  private getHomeDragPixi(): HomeDragPixiBridge {
    if (!this.homeDragPixi) {
      this.homeDragPixi = new HomeDragPixiBridge({
        getPixiWorld: () => this.sim?.getRenderer()?.getPixiWorld() ?? null,
        scope: this.scope,
        clientToLogical: (x, y) => this.clientToLogical(x, y),
      });
      this.ghostDrag?.setGpuAdapter(this.homeDragPixi.ghostAdapter());
    }
    return this.homeDragPixi;
  }

  private onViewportChange(vp: LandscapeViewportState, meta: LandscapeViewportChangeMeta): void {
    if (meta.orientationFlipped) {
      // 方向切换立即中止未完成拖动、释放捕获、回滚预览，绝不提交半次操作，也不重挂载房间
      this.cancelAllGestures();
      if (vp.rotated) this.showOrientationTipOnce(vp);
    }
    this.sim?.setViewportMetrics(vp.logicalW, vp.logicalH);
    this.renderZoneBar();
    this.repositionObjectMenu();
    this.syncHomeHudTitle();
    this.layoutHandle?.measure();
  }

  private showOrientationTipOnce(vp: LandscapeViewportState): void {
    if (this.orientationTipShown || !this.orientationTipEl) return;
    this.orientationTipShown = true;
    const isPhone = vp.logicalH <= 460;
    const en = isPhone ? 'Turn your phone sideways.' : 'Turn your device sideways.';
    const zh = isPhone ? '请横过手机游玩' : '请横屏游玩';
    mount(this.orientationTipEl, h('span', { 'aria-hidden': 'true' }, '📱'), this.label(en, zh));
    this.orientationTipEl.hidden = false;
    this.orientationTipEl.classList.remove('is-leaving');
    this.scope.after(2300, () => {
      this.orientationTipEl?.classList.add('is-leaving');
    });
    this.scope.after(2700, () => {
      if (this.orientationTipEl) this.orientationTipEl.hidden = true;
    });
  }

  private hasActivePlayGesture(): boolean {
    return Boolean(this.itemDrag || this.garmentDrag || this.bagDrag || this.externalToyDrag || this.curtainDrag || this.quiltDrag || this.handHold || this.camPan);
  }

  private cancelAllGestures(): void {
    if (this.garmentDrag) {
      this.garmentDrag.cleanups.forEach((fn) => fn());
      this.garmentDrag = null;
    }
    if (this.bagDrag) {
      this.bagDrag.cleanups.forEach((fn) => fn());
      this.bagDrag = null;
    }
    if (this.externalToyDrag) {
      this.externalToyDrag.cleanups.forEach((fn) => fn());
      this.externalToyDrag = null;
    }
    if (this.itemDrag) {
      try {
        this.canvas?.releasePointerCapture(this.itemDrag.pointerId);
      } catch {
        /* ignore */
      }
      this.itemDrag = null;
    }
    if (this.curtainDrag) {
      try {
        this.canvas?.releasePointerCapture(this.curtainDrag.pointerId);
      } catch {
        /* ignore */
      }
      this.curtainDrag = null;
    }
    if (this.quiltDrag) {
      this.quiltDrag = null;
    }
    if (this.handHold) {
      try {
        this.canvas?.releasePointerCapture(this.handHold.pointer.pointerId);
      } catch {
        /* ignore */
      }
      this.handHold = null;
      this.sim?.endHandHold();
    }
    if (this.camPan) {
      this.camPan = null;
    }
    if (this.drag) {
      this.drag = null;
      this.hideGhost();
    }
    this.ghostDrag?.clear();
    this.itemMotion?.cancelAll();
    this.voiceQueue?.clearPending();
    this.sim?.cancelPendingWalk();
    this.runtime?.actions.cancelActor('player', 'gesture_cancel');
    this.interaction = cancelActiveGesture(this.interaction);
    this.canvas?.classList.remove('is-dragging-item');
  }

  private syncHomeHudTitle(): void {
    if (!this.isLiveHome) return;
    const titleBtn = document.querySelector<HTMLButtonElement>('.top-hud.is-home-hud .hud-title-btn');
    if (!titleBtn) return;
    const zoneId = this.sim?.currentZone() ?? 'living';
    const zone = HOME_ZONES.find((z) => z.id === zoneId) ?? HOME_ZONES[2];
    const en = zone.id === 'entryway' ? 'Entryway' : zone.en;
    titleBtn.setAttribute('aria-label', `${en} ${zone.zh}`);
    titleBtn.dataset.activeZoneTitle = zone.id;
    mount(titleBtn, this.label(en, zone.zh));
  }

  private showFurnitureBubble(p: PlacedFurniture, def: FurnitureDef, en: string, zh: string, icon?: string): void {
    const t = artTransform(def, p);
    this.showBubbleAt(t.x + def.artW / 2, Math.max(46, t.y + 8), en, zh, icon, `furn-${p.instanceId}`);
  }

  // ───────────────────── 统一绘制 ─────────────────────

  private draw(): void {
    // 角色已经关掉、场景还没来得及卸载（回角色选择、会话被吊销、晚安模式）：没有东西可画。
    // 画下去会读到「没有角色」而抛错，把调用方（main.ts 的路由）打断——页面就停在一间没有角色的小屋里。
    if (!this.game.hasProfile) return;
    // 47 号 §6：主角的鞋袜状态变化时，脚印种类跟着变（鞋底印 / 袜印 / 裸足印）。
    // 必须放在上面的守卫之后：这里要读当前角色的造型，角色已经关掉时读不得。
    this.sim?.setFootprintActors(humanFootprintKindOf(this.game.s.profile.outfit, this.game.content), this.game.s.pet.kind);
    if (this.drag) return;
    if ((this.tapPointers.size || this.tapAwaitingClick) && this.canvas?.isConnected) {
      this.drawDeferred = true;
      return;
    }
    this.drawDeferred = false;
    if (this.isLiveHome) {
      this.drawLiveHome();
      return;
    }
    this.drawBakeryRoom();
  }

  private drawLiveHome(): void {
    const game = this.game;
    const content = game.content;
    const save = game.s;
    const room = this.room;

    const references = room.photoWall ? Object.values(room.photoWall).flat().filter(Boolean) : [];
    if (references.length && game.play?.albumState === 'notLoaded') void game.play.loadAlbum();
    const placedIds = new Set(room.furniture.map((p) => p.instanceId));
    if (this.selectedId && !placedIds.has(this.selectedId)) this.selectedId = null;
    if (this.mode !== 'arrange') {
      this.carry = null;
      this.selectedId = null;
    }
    if (this.carry && ((this.carry.instanceId !== undefined && placedIds.has(this.carry.instanceId)) || (!this.isLiveHome && !this.carry.def.rooms.includes(this.roomId)))) {
      this.carry = null;
    }
    this.overlay = null;

    const fridgeOpen = this.runtime?.entityState.isOpen({ sceneId: 'home', kind: 'builtin', id: 'fridge' }) ?? false;
    const pantryCount = Object.values(save.inventory.pantry ?? {}).reduce((sum, n) => sum + Math.max(0, n), 0);
    const tableFood = tableFoodStacks(game);
    const tableKey = JSON.stringify(tableFood.map(s => [s.stackId, s.itemKind, s.sku, s.quantity, s.dishLook?.look]));
    const petDef = content.petDef(save.pet.kind);
    const equippedBags = equippedBagsViewOfSave(save);
    const carryingKitchenTray = save.inventory.physical?.hands.twoHandTool?.kind === 'tray'
      && save.inventory.physical.hands.twoHandTool.mapId === 'home';
    const homeRackHooks = homeRackHookSlotsOfSave(save);
    const homeRackKey = `${homeRackHooks.map((b) => (b ? `${b.instanceId}:${b.defId}:${b.skinId ?? ''}` : 'empty')).join('|')}|sel:${this.selectedRackHook ?? 'none'}`;
    const doorOpen = Boolean(this.runtime?.entityState.get({ sceneId: 'home', kind: 'builtin', id: 'front-door' }).doorOpen);
    const exitingDoor = this.runtime?.pose.current.posture === 'exiting';
    const phoneRinging = phoneNotificationStore.isRinging() || isStarPhoneRinging(game);
    // 泡沫三态（没有 / 有 / 消散中）都要走整图重绘接上：开始消散要换成带 is-fading 的那一份，散尽要清掉
    const bathFoam = this.bathFoam();
    const bathFoamPhase = bathFoam ? (bathFoam.fading ? 'fading' : 'on') : 'none';
    const playerBathBubblesActive = bathFoamPhase !== 'none';
    const petBathBubblesActive = Date.now() < this.petBathBubblesUntil;
    const toiletFlushing = Date.now() < this.toiletFlushingUntil;
    const towelWiping = Date.now() < this.towelWipingUntil;
    const petHappy = Date.now() < this.happyUntil;
    const petVisuallySleeping = save.pet.sleeping && (!this.sim || this.sim.getPetMode() === 'sleep');
    const discoveries = content.raw.scenes.discoveries.filter(
      (d) => d.scene === 'home' && !save.progress.discovered.includes(d.id),
    );
    const bedStatesKey = [
      'bedroom_bed',
      ...room.furniture
        .filter((f) => {
          const def = this.defs.get(f.furnitureId);
          return Boolean(def && functionOfFurniture(def) === 'sleep_bed');
        })
        .map((f) => `furn:${f.instanceId}`),
    ]
      .map((id) => {
        const bs = this.getBedState(id);
        return `${id}:${bs.blanketOn ? 1 : 0}:${bs.pillowSide}`;
      })
      .join(',');

    // 区分“结构级变更（需重建整屋 SVG）”与“单实体/外观级变更（原位 patch 子树，保留背景/家具/角色节点身份）”
    const structuralKey = JSON.stringify({
      mode: this.mode,
      selectedId: this.selectedId,
      themeId: room.themeId,
      zoneThemes: room.zoneThemes ?? null,
      zoneStates: room.zoneStates ?? null,
      curtainsOpen: room.curtainsOpen ?? true,
      // 43 号 H08：相框里挂的照片变了，墙上的缩略图要跟着重建
      photoWall: room.photoWall ?? null,
      loadedFrames: references.length ? save.album.filter(photo => references.includes(photo.photoId)).map(photo => photo.photoId) : [],
      ambience: room.ambience,
      furniture: room.furniture,
      sceneItems: room.sceneItems ?? [],
      discoveries: discoveries.map((d) => d.id),
      sleepBed: this.sleepBed,
      seat: this.activeSeat,
      exitingDoor,
      // 50 号 §5：自动门这一刻的开合度（之后由 syncAutoDoor 原位更新玻璃门扇）
      gardenDoorOpen: this.sim?.doorOpenness ?? 0,
      // 50 号 §7：窗外看真实世界（真实时钟的时段 + 有效天气）；没有打开的角色时才用房间自己带的
      outdoor: this.outdoorView(),
      // 50 号 §7.2：院子地表雪 / 湿 / 积水档位跨档时重画院子
      surface: worldEnvironment.snapshot.levels,
      charAction: this.charAction,
      pet: {
        kind: save.pet.kind,
        accessory: save.pet.accessory,
        color: save.pet.color,
        sleeping: petVisuallySleeping,
        happy: petHappy,
        action: this.activePetAction ?? '',
      },
      toiletFlushing,
      towelWiping,
      bathtubWaterOn: this.bathtubWaterOn,
      bathtubWaterLevel: this.bathtubWaterLevel,
      playerBathBubblesActive,
      bathFoamPhase,
      // 衣柜挂出的是「现在穿的 + 最近穿过的」：换装后挂的顺序和 worn 高亮都要跟着重排
      closetKey: `${save.profile.outfit.dress}|${save.profile.outfit.shoes}|${save.profile.outfit.crown}|${save.profile.outfit.bag ?? ''}#${(save.inventory.recentOutfitItems ?? []).join(',')}`,
      petBathBubblesActive,
      arrangeZone: this.arrangeZone,
      wardrobeOpen: this.interaction.wardrobeOpen,
      toyboxOpen: this.interaction.toyboxOpen,
      pickedItemId: this.interaction.pickedItemId,
      draggingItem: Boolean(this.itemDrag?.dragging),
      musicPlaying: this.interaction.musicBoxPlaying,
      ownedWardrobeCount: save.inventory.ownedItems.length,
      movingItems: [...(this.itemMotion?.movingKeys() ?? [])].sort(),
      bedStatesKey,
    });

    const syncProps = (svg: SVGSVGElement) => {
      const hook=svg.querySelector<SVGGElement>('[data-rack-umbrella]');
      if (hook) hook.style.display=umbrellaSlot(physicalOfSave(save))?'none':'';
      for (const bear of svg.querySelectorAll<SVGGElement>('[data-def="teddy"]')) {
        bear.style.visibility=this.charGesture==='hug_teddy' && bear.dataset.id===this.hugging?'hidden':'';
      }
    };
    const playerKey = `${buildActorAppearanceKey({
      look: { appearance: save.profile.appearance, outfit: save.profile.outfit },
      gesture: this.charGesture,
      equippedBags,
    })}|${this.charAction}|${carryingKitchenTray}`;

    this.sim?.setAutoFollowCamera(Boolean(save.settings.autoFollowCamera));

    // 快速局部增量路径：结构未变且 SVG 已挂载，仅更新真正变化的主角/家门/冰箱/手机节点（零整图重建！）
    if (
      this.canvas &&
      this.canvas.isConnected &&
      structuralKey === this.lastLiveStructuralKey
    ) {
      if (playerKey !== this.lastLivePlayerKey && !this.sleepBed && !this.activeSeat) {
        syncProps(this.canvas);
        this.mirrors.invalidate();
        this.lastLivePlayerKey = playerKey;
        const animEl = this.canvas.querySelector<SVGGElement>('[data-entity="player"] .char-anim');
        if (animEl) {
          animEl.innerHTML = renderHomePlayerAnimInnerSVG(content, {
            character: { appearance: save.profile.appearance, outfit: save.profile.outfit },
            action: this.charAction,
            sceneItems:room.sceneItems,
            sittingOnSofa: Boolean(
              room.furniture.find((p) => p.furnitureId === 'sofa' && p.state.sitting) && this.charAction === 'stand',
            ),
            charGesture: this.charGesture,
            equippedBags,
            carryingKitchenTray,
          });
          const playerRootEl = this.canvas?.querySelector<SVGGElement>('[data-entity="player"]');
          if (playerRootEl) {
            registerHomePlayerRigMeta(playerRootEl, content, {
              look: { appearance: save.profile.appearance, outfit: save.profile.outfit },
              action: this.charAction, charGesture: this.charGesture, equippedBags, carryingKitchenTray,
            });
          }
          this.sim?.rebindEntitySubparts('player');
          this.runtime?.diagnostics.recordSubtreeRebuild();
        }
      }
      if (homeRackKey !== this.lastLiveHomeRackKey) {
        this.lastLiveHomeRackKey = homeRackKey;
        const rackEl = this.canvas.querySelector<SVGGElement>('[data-home-prop="entryway_bag_rack"]');
        if (rackEl) {
          rackEl.innerHTML = renderHomeBagRackInnerSVG(homeRackHooks, this.selectedRackHook);
          this.runtime?.diagnostics.recordSubtreeRebuild();
        }
      }
      if (this.lastTableKey !== tableKey) {
        this.lastTableKey = tableKey;
        const settings = this.canvas.querySelector<SVGGElement>('[data-table-settings]');
        if (settings) {
          settings.parentElement?.setAttribute('aria-label', diningTableLabel(tableFood));
          settings.innerHTML = renderTableSettings(content, tableFood);
          this.runtime?.diagnostics.recordSubtreeRebuild();
        }
      }
      if (pantryCount !== this.lastLiveFridgeCount || fridgeOpen !== this.lastFridgeOpen) {
        this.lastFridgeOpen = fridgeOpen;
        this.lastLiveFridgeCount = pantryCount;
        const fridgeEl = this.canvas.querySelector<SVGGElement>('[data-home-prop="fridge"]');
        if (fridgeEl) {
          fridgeEl.innerHTML = renderHomeFridgeInnerSVG(pantryCount, fridgeOpen);
          this.runtime?.diagnostics.recordSubtreeRebuild();
        }
      }
      if (doorOpen !== this.lastLiveDoorOpen) {
        this.lastLiveDoorOpen = doorOpen;
        const doorEl = this.canvas.querySelector<SVGGElement>('[data-home-prop="front-door"]');
        if (doorEl) {
          doorEl.classList.toggle('is-open', doorOpen);
          doorEl.dataset.doorOpen = doorOpen ? 'true' : 'false';
          doorEl.innerHTML = renderHomeFrontDoorInnerSVG(doorOpen);
          this.runtime?.diagnostics.recordSubtreeRebuild();
        }
      }
      if (phoneRinging !== this.lastLivePhoneRinging) {
        this.lastLivePhoneRinging = phoneRinging;
        const phoneEl = this.canvas.querySelector<SVGGElement>('[data-star-phone="1"]');
        if (phoneEl) {
          phoneEl.classList.toggle('is-ringing', phoneRinging);
          this.runtime?.diagnostics.recordSubtreeRebuild();
        }
      }
      this.syncMirrorGait();
      this.sim?.syncRoom(this.defs, room.furniture, save.pet.sleeping);
      this.sim?.setModePaused(this.mode === 'arrange' || hasOpenModal());
      this.renderFloatingOrbs();
      this.renderZoneBar();
      this.syncHomeHudTitle();
      this.renderEnvPopover();
      this.renderBottomDrawer();
      this.refreshActiveDock();
      this.layoutHandle?.measure();
      return;
    }

    const svg = svgNode(
      renderRoomSVG(content, room, {
        // 50 号 §7：窗外的天色和天气来自真实世界（没有打开的角色时才用房间自带的）
        outdoor: this.outdoorView(),
        // 50 号 §7.2：院子地表雪 / 湿 / 积水档位
        surface: worldEnvironment.snapshot.levels,
        mode: this.mode === 'arrange' ? 'arrange' : 'play',
        selectedId: this.selectedId,
        liveSim: true,
        // 43 号 H08：布置模式下相框不单独可点；游玩时每张挂了的照片给出缩略图和无障碍标签
        photoFrames: this.mode === 'arrange' ? undefined : photoFramesForRender(room, save.album, photo => photoPreview(game, photo)),
        discoveries,
        pet: petDef
          ? {
              kind: save.pet.kind,
              name: save.pet.name,
              accessory: save.pet.accessory,
              color: save.pet.color,
              sleeping: petVisuallySleeping,
              happy: petHappy,
              action: this.activePetAction,
            }
          : undefined,
        petPose: this.sim?.getPetPose(),
        character: { appearance: save.profile.appearance, outfit: save.profile.outfit },
        charAction: this.charAction,
        charGesture: this.charGesture,
        equippedBags,
        carryingKitchenTray,
        homeRackHooks,
        selectedRackHook: this.selectedRackHook,
        charPose: this.sim?.getPlayerPose(),
        sleepBed: this.sleepBed,
        seat: this.activeSeat,
        hideCharacter: false,
        phoneRinging,
        camX: this.sim?.getCamX() ?? -90,
        viewW: this.sim?.getCameraMetrics().viewW ?? HOME_VIEW_W,
        pantryCount,
        doorOpen,
        exitingDoor,
        tableFood,
        toiletFlushing,
        towelWiping,
        bathtubWaterOn: this.bathtubWaterOn,
        bathtubWaterLevel: this.bathtubWaterLevel,
        bathtubFoam: this.bathFoam(),
        playerBathBubblesActive,
        petBathBubblesActive,
        arrangeZone: this.arrangeZone,
        bedroomV3: {
          wardrobeOpen: this.interaction.wardrobeOpen,
          toyboxOpen: this.interaction.toyboxOpen,
          bedBlanketOn: this.getBedState('bedroom_bed').blanketOn,
          bedPillowSide: this.getBedState('bedroom_bed').pillowSide,
          bedState: (bedId) => this.getBedState(bedId),
              pickedItemId: this.interaction.pickedItemId,
          draggingItem: Boolean(this.itemDrag?.dragging),
          musicPlaying: this.interaction.musicBoxPlaying,
          ownedItems: save.inventory.ownedItems,
          recentOutfitItems: save.inventory.recentOutfitItems,
          hiddenItemIds: this.itemMotion?.movingKeys(),
          isContainerOpen: (owner) => {
            if (owner.kind === 'builtin' && owner.id === 'bedroom_toybox') {
              return this.runtime?.entityState.isOpen({ sceneId: 'home', kind: 'builtin', id: 'bedroom_toybox' }, this.interaction.toyboxOpen) ?? this.interaction.toyboxOpen;
            }
            return this.runtime?.entityState.isOpen({ sceneId: 'home', kind: owner.kind as 'furniture', id: owner.id }, false) ?? false;
          },
        },
      }),
      {
        class: `room-canvas live-room-canvas mode-${this.mode}`,
        tabindex: this.mode === 'arrange' ? '0' : '-1',
        'aria-label': '我的小屋',
      },
    );

    this.attachSvg(svg);
    this.canvas = svg;
    // 76 号：新 <svg> 立即写入当前室外色温变量，Pixi 渐变（--ov-*）首次光栅化即拿到正确时段色
    applyOutdoorStyleVars(svg, computeOutdoorVisualState(localMinuteOfDay(worldClock.now()), worldEnvironment.snapshot.effective), '');
    const initialPlayerEl = svg.querySelector<SVGGElement>('[data-entity="player"]');
    if (initialPlayerEl) {
      registerHomePlayerRigMeta(initialPlayerEl, content, {
        look: { appearance: save.profile.appearance, outfit: save.profile.outfit },
        action: this.charAction, charGesture: this.charGesture, equippedBags, carryingKitchenTray,
      });
    }
    const gardenDoor = svg.querySelector<SVGGElement>('[data-sliding-door="garden_auto_door"]');
    this.updateGardenDoor?.dispose();
    const nearPane = svg.querySelector<SVGGElement>('[data-home-part-of="garden_auto_door"]');
    this.updateGardenDoor = gardenDoor && nearPane
      ? bindSlidingDoorLeaves(gardenDoor, this.scope, { end: nearPane, renderer: this.sim?.npcRenderPorts.renderer })
      : undefined;
    syncProps(svg);
    this.lastLiveStructuralKey = structuralKey;
    this.lastLivePlayerKey = playerKey;
    this.lastLiveHomeRackKey = homeRackKey;
    this.lastLiveFridgeCount = pantryCount;
    this.lastTableKey = tableKey;
    this.lastFridgeOpen = fridgeOpen;
    this.lastLiveDoorOpen = doorOpen;
    this.lastLivePhoneRinging = phoneRinging;
    this.runtime?.diagnostics.recordFullRebuild();
    this.itemMotion?.attachFxLayer(svg.querySelector<SVGGElement>('[data-layer="fx"]'));

    // 同一位来客的节点随全屋结构重绘移到新的世界层，继续保留步态和交互。
    const sorted = svg.querySelector<SVGGElement>('[data-layer="y-sorted"]');
    const renderer = this.sim?.npcRenderPorts.renderer;
    if (sorted && renderer) {
      for (const resident of this.homeNpcs?.views() ?? []) {
        const node = renderer.getNode(resident.id);
        if (node) sorted.append(node);
      }
    }
    // 保留世界气泡层，仅替换房间 SVG
    if (this.canvasWrap && this.bubbleLayer) {
      const oldSvg = this.canvasWrap.querySelector(':scope > svg.room-canvas');
      if (oldSvg) oldSvg.replaceWith(svg);
      else this.canvasWrap.prepend(svg);
      // 清除旧 overlay（由 showGhost 按需重建）
      this.canvasWrap.querySelectorAll(':scope > svg.room-overlay').forEach((n) => n.remove());
    }

    this.sim?.syncRoom(this.defs, room.furniture, save.pet.sleeping);
    this.sim?.attachSvg(svg);
    const highlighted = this.itemOutlines?.activeOwner();
    if (highlighted && !highlighted.isConnected) {
      this.inspectObject(restoredOutlineTarget(svg, highlighted), true);
    }
    this.mirrors.mount(svg);
    this.syncMirrorGait();
    this.sim?.setModePaused(this.mode === 'arrange' || hasOpenModal());
    this.updateClockHands();

    // 同步场景主题氛围光晕
    this.root.dataset.time = room.ambience.time;
    // 50 号 §7：天气是真的（或魔法天气），不再读房间存档里的手动天气
    const weather = worldEnvironment.snapshot;
    this.root.dataset.weather = weatherKindOf(weather.effective);
    this.root.dataset.magicWeather = weather.magic ? 'true' : 'false';
    this.lastWeatherKind = this.root.dataset.weather as WeatherKind;
    this.lastSurfaceKey = `${weather.levels.snow}:${weather.levels.wet}:${weather.levels.puddle}`;
    this.syncWeatherFx();
    this.root.dataset.mode = this.mode;

    // 重绘边缘悬浮按钮、区域导航、衣柜/玩具箱轻浮层、环境气泡、底部家具抽屉、活跃顶部动作条
    this.renderFloatingOrbs();
    this.renderZoneBar();
    this.syncHomeHudTitle();
    this.toyboxStrip?.sync(false, this.currentSceneItems(), this.heldSceneItemId());
    this.renderEnvPopover();
    this.renderBottomDrawer();
    this.refreshActiveDock();

    if (this.carry) {
      const spot =
        findFreeSpot(this.defs, room.furniture, this.carry.def, this.carryRotation, zoneBounds(this.arrangeZone)) ??
        findFreeSpot(this.defs, room.furniture, this.carry.def, this.carryRotation, this.homeBounds());
      this.showGhost(this.carry.def, spot?.x ?? 0, spot?.y ?? 0, this.carryRotation);
    }

    this.layoutHandle?.measure();
    this.restoreFocus();
  }

  private syncMirrorGait(): void {
    if (this.isLiveHome && this.sim) this.mirrors.sync(this.game, this.sim.getPlayerPose(), this.sim.getPlayerGait(),
      this.sim.getPetPose(), this.twirlKey, !!this.sleepBed, this.charAction === 'sit_floor');
  }

  /**
   * 50 号 §7：窗外看到的世界——真实时钟的时段和有效天气（魔法优先）。
   * 进着角色时一定给（哪怕还不知道天气：窗外是灰白的阴天，不伪造晴天）；没有角色（预览）才用房间自己带的。
   */
  private outdoorView(): OutdoorView | undefined {
    if (!this.game.weather?.opened) return undefined;
    return { time: autoRoomTimeAt(worldClock.now()), weather: worldEnvironment.snapshot.effective };
  }

  /**
   * 50 号 §9：把当前有效天气、晨雾和积雪状态同步给户外粒子层与脚印层（不重画整张房间图）
   */
  private syncWeatherFx(): void {
    const snapshot = worldEnvironment.snapshot;
    this.sim?.setOutdoorSnow(snapshot.memory.snow >= FOOTPRINT_SNOW_THRESHOLD);
    const ph = snapshot.effective?.phenomenon;
    this.root.dataset.weatherPrecip = ph === 'rain' || ph === 'snow' || ph === 'sleet' ? '1' : '0';
    const plan = weatherFxPlan(snapshot.effective, {
      minuteOfDay: worldTimeView().minuteOfDay,
      wet: snapshot.memory.wet,
      reducedMotion: !motionOn(),
    });
    this.weatherLayer?.setPlan(plan);
    this.game.audio.setWeatherAmbient(weatherAmbientModeOf(plan));
  }

  /**
   * 天气环境变了（20 分钟一次的实况、魔法开始 / 结束、雪 / 湿 / 积水跨档）：
   * 粒子与雪地脚印立刻更新；有效天气换了种类或地表雪 / 湿 / 积水跨档时才重画整张图
   */
  private onWeatherChange(): void {
    if (!this.root.isConnected) return;
    const snapshot = worldEnvironment.snapshot;
    this.root.dataset.magicWeather = snapshot.magic ? 'true' : 'false';
    const ov = computeOutdoorVisualState(localMinuteOfDay(worldClock.now()), snapshot.effective);
    if (this.root.dataset.outdoorPhase !== ov.phase) this.root.dataset.outdoorPhase = ov.phase;
    this.lastOutdoorVisualKey = applyOutdoorStyleVars(this.root, ov, this.lastOutdoorVisualKey);
    // 同步写到场景 <svg> 根节点：Pixi 序列化器从 <svg> 计算样式解析 --ov-* 渐变变量（院子天空/草地/水面随昼夜真实变色）
    if (this.canvas) applyOutdoorStyleVars(this.canvas, ov, '');
    this.syncWeatherFx();
    const kind = weatherKindOf(snapshot.effective);
    if (this.root.dataset.weather !== kind) this.root.dataset.weather = kind;
    const sKey = `${snapshot.levels.snow}:${snapshot.levels.wet}:${snapshot.levels.puddle}`;
    if (kind === this.lastWeatherKind && sKey === this.lastSurfaceKey) return;
    this.lastWeatherKind = kind;
    this.lastSurfaceKey = sKey;
    this.draw();
    this.renderFloatingOrbs();
  }

  /** 50 号 §8：天气仙女的许愿池面板（走近许愿池以后弹出来） */
  private openWeatherFairyPanel(obj: { x: number; y: number; wordEn: string; wordZh: string }): void {
    // 仙女出场：许愿池上炸开一圈小星星
    const fountain = this.canvas?.querySelector(`[data-home-prop="garden_wish_fountain"]`);
    if (fountain) burst(fountain);
    this.game.audio.sparkle();
    const game = this.game;
    const fairy = () => this.label('Weather Fairy', '天气仙女');
    if (this.fairyModal) closeModal(this.fairyModal);
    this.fairyModal = openWeatherFairy({
      view: () => {
        const s = worldEnvironment.snapshot;
        return {
          online: game.weather.online,
          realKnown: s.realKnown,
          real: s.real?.condition ?? null,
          effective: s.effective,
          magic: s.magic,
          wishExpiresAt: s.wish?.expiresAt ?? null,
          wishCondition: s.wish?.condition ?? null,
          temperatureC: s.realKnown ? (s.real?.temperatureC ?? null) : null,
          city: game.weather.city() ?? s.real?.city ?? '',
          locationMode: game.weather.city() ? 'manual' : (s.real?.locationMode ?? 'auto'),
          usedToday: s.usedToday,
          perDay: s.perDay,
          now: worldClock.realNow(),
        };
      },
      cities: WEATHER_CITIES,
      setCity: (city) => game.weather.setCity(city),
      wish: (option, replace) => game.weather.wish(option, replace),
      endWish: () => game.weather.endWish(),
      watch: (fn) => worldEnvironment.subscribe(fn),
      say: (line: WeatherFairyLine) => (this.voiceQueue?.speakActionGroup(line) ?? null),
      replay: () => {
        this.voiceQueue?.replayLast();
      },
      speak: (text) => this.speakThrottled(text),
      label: (en, zh) => this.label(en, zh),
      confirm: ({ en, zh, okEn, okZh, onOk }) => {
        openModal({
          title: 'Weather Fairy 天气仙女',
          titleContent: fairy(),
          kind: 'notice',
          className: 'weather-fairy-confirm',
          content: h('p', { class: 'wf-confirm-text' }, this.label(en, zh)),
          actions: [
            { label: this.label('Not now', '先不要'), variant: 'cream' },
            { label: this.label(okEn, okZh), variant: 'pink', onClick: onOk },
          ],
        });
      },
      note: (en, zh) => this.showBubbleAt(obj.x, obj.y - 92, en, zh, '🧚', 'weather-fairy', false),
    });
  }

  private lastOutdoorVisualKey = '';

  /** 50/62 号：户外的真实五时段（41 号世界时钟 + 公共 outdoorVisual），增量写 CSS 变量不重绘整图 */
  private syncOutdoorLight(force = false): void {
    const now = performance.now();
    // NaN = 还没同步过：进屋第一帧就写（不能让院子头 30 秒没有时段）
    if (!force && now - this.lastOutdoorLightAt < 30_000) return;
    this.lastOutdoorLightAt = now;
    const minute = localMinuteOfDay(worldClock.now());
    const ov = computeOutdoorVisualState(minute, worldEnvironment.snapshot.effective);
    const outdoor = ov.phase === 'night' || ov.phase === 'late_night' ? 'night' : ov.phase === 'dusk' ? 'evening' : ov.phase === 'dawn' ? 'dawn' : 'day';
    if (this.root.dataset.outdoor !== outdoor) this.root.dataset.outdoor = outdoor;
    if (this.root.dataset.outdoorPhase !== ov.phase) this.root.dataset.outdoorPhase = ov.phase;
    this.lastOutdoorVisualKey = applyOutdoorStyleVars(this.root, ov, this.lastOutdoorVisualKey);
    // 同步写到场景 <svg> 根节点：Pixi 序列化器从 <svg> 计算样式解析 --ov-* 渐变变量（院子天空/草地/水面随昼夜真实变色）
    if (this.canvas) applyOutdoorStyleVars(this.canvas, ov, '');
    // 晨雾按分钟渐变：每半分钟顺手检查一次计划，键没变不会动 DOM
    this.syncWeatherFx();
  }

  private syncAutoDoor(): void {
    if (!this.isLiveHome || !this.canvas?.isConnected) return;
    const phase = this.sim?.doorPhase ?? 'closed';
    if (this.root.dataset.door !== phase) this.root.dataset.door = phase;
    this.updateGardenDoor?.(this.sim?.doorOpenness ?? 0);
  }

  /** 仅原位增量更新卧室穿衣镜倒影（玩家/宠物走近即映出、走远即消失，零整图重建且不打断拖拽手势） */
  private twirlAt(key: string, x: number, y: number, group = 'mirror'): void {
    this.twirlKey = key;
    this.charAction = 'dance';
    this.game.audio.sparkle();
    this.speakGroupAndBubble(x, y - 84, group, '✨', 'mirror');
    this.draw();
    this.scope.after(950, () => {
      if (!this.root.isConnected || this.twirlKey !== key) return;
      this.twirlKey = undefined;
      if (this.charAction === 'dance') this.charAction = 'stand';
      this.draw();
    });
  }

  // ───────────────────── M1 边缘悬浮按钮与浮层 ─────────────────────

  private renderFloatingOrbs(): void {
    if (!this.floatLeftEl || !this.floatRightEl) return;
    const game = this.game;
    const room = this.room;
    const pet = game.s.pet;
    const petDef = game.content.petDef(pet.kind);
    const hasToybox = room.furniture.some((p) => p.furnitureId === 'toybox');

    // 左下角：小伙伴快捷圆徽 + 玩具玩法快捷圆徽
    const petOrbArt = h('span', { class: 'orb-pet-art', 'aria-hidden': 'true' });
    if (petDef) {
      petOrbArt.innerHTML = renderPetSVG(pet.kind, petDef, {
        accessory: pet.accessory,
        color: pet.color,
        sleeping: pet.sleeping,
        size: 40,
      });
    }
    const petOrb = h(
      'button',
      {
        type: 'button',
        class: `stage-orb orb-pet${this.activeDockKind === 'pet' ? ' is-active' : ''}`,
        'aria-label': `照顾小伙伴${pet.name}`,
        'aria-pressed': this.activeDockKind === 'pet' ? 'true' : 'false',
        title: `${pet.name} · 照顾小伙伴`,
        onclick: () => {
          this.game.audio.click();
          if (this.activeDockKind === 'pet') this.closeAllDocks();
          else this.openPetMenu();
        },
      },
      petOrbArt,
      h('span', { class: 'stage-orb-tag' }, `❤️${pet.affinity}`),
    );

    const toyOrb = h(
      'button',
      {
        type: 'button',
        class: `stage-orb orb-toy${this.activeDockKind === 'toybox' ? ' is-active' : ''}`,
        'aria-label': hasToybox ? '打开玩具箱玩法' : '整理玩具与场景找物',
        'aria-pressed': this.activeDockKind === 'toybox' ? 'true' : 'false',
        title: 'Toy Box / 玩具玩法',
        onclick: () => {
          this.game.audio.click();
          if (this.activeDockKind === 'toybox') this.closeAllDocks();
          else this.openToyBoxDock();
        },
      },
      svgNode(orbToySVG(), { class: 'orb-svg-ico' }),
    );

    mount(this.floatLeftEl, petDef ? petOrb : null, toyOrb);

    // 右边缘：定位人物 + 环境气泡 + 摆家具抽屉开关
    const findPlayerOrb = h(
      'button',
      {
        type: 'button',
        class: 'stage-orb orb-locate',
        'data-find-player': 'true',
        'aria-label': '定位人物位置',
        title: 'Find Me / 定位人物位置',
        onclick: () => {
          this.game.audio.click();
          this.sim?.focusPlayerSmooth();
          this.renderZoneBar();
        },
      },
      h('span', { class: 'orb-emoji-ico', 'aria-hidden': 'true' }, '🎯'),
    );

    const envOrb = h(
      'button',
      {
        type: 'button',
        class: `stage-orb orb-env${this.envOpen ? ' is-active' : ''}`,
        'aria-label': '室内光线与天气',
        'aria-expanded': this.envOpen ? 'true' : 'false',
        'aria-pressed': this.envOpen ? 'true' : 'false',
        title: 'Indoor Light & Weather / 室内光线与天气',
        onclick: () => {
          this.game.audio.click();
          this.envOpen = !this.envOpen;
          if (this.envOpen) this.closeAllDocks();
          this.renderFloatingOrbs();
          this.renderEnvPopover();
        },
      },
      svgNode(orbEnvSVG(room.ambience.time, weatherKindOf(worldEnvironment.snapshot.effective)), { class: 'orb-svg-ico' }),
    );

    const arrangeOrb = h(
      'button',
      {
        type: 'button',
        class: `stage-orb orb-arrange${this.mode === 'arrange' ? ' is-active' : ''}`,
        'aria-label': this.mode === 'arrange' ? '完成摆家具' : '摆家具',
        'aria-pressed': this.mode === 'arrange' ? 'true' : 'false',
        title: 'Arrange Furniture / 布置房间',
        onclick: () => {
          this.game.audio.page();
          this.toggleArrangeDrawer(this.mode !== 'arrange');
        },
      },
      svgNode(orbArrangeSVG(this.mode === 'arrange'), { class: 'orb-svg-ico' }),
    );

    mount(this.floatRightEl, findPlayerOrb, envOrb, arrangeOrb);
  }

  private syncOffscreenPlayerIndicator(): void {
    if (!this.offscreenPlayer || !this.sim || !this.isLiveHome || this.mode !== 'play') {
      if (this.offscreenPlayer) this.offscreenPlayer.el.hidden = true;
      return;
    }
    const vp = this.viewport?.current;
    const stageW = vp?.logicalW || this.root.clientWidth || 720;
    const stageH = vp?.logicalH || this.root.clientHeight || 360;
    const p = this.sim.getPlayerPose();
    const { xPct, yPct } = worldToStagePercent(p.x, p.y - 46, this.sim.getCamX(), this.sim.getCameraMetrics());
    const hudBottom = topHudBottom();
    this.zoneNav?.setHudBottom(hudBottom);
    const status = this.sim.getPlayerWalkStatus();
    this.offscreenPlayer.update({
      playerLogicalX: (xPct / 100) * stageW,
      playerLogicalY: (yPct / 100) * stageH,
      stageW,
      stageH,
      isMoving: status.walking,
      safeInsets: vp?.safeInsets,
      hudBottom,
    });
  }

  private renderZoneBar(): void {
    if (!this.zoneNav) return;
    const hidden = this.mode === 'arrange';
    this.zoneNav.el.hidden = hidden;
    if (hidden) return;
    const activeZone = this.sim?.currentZone() ?? 'living';
    this.zoneNav.setCurrentZone(activeZone);
    this.zoneNav.setHudBottom(topHudBottom());
    this.syncOffscreenPlayerIndicator();
  }

  private toggleArrangeDrawer(open: boolean): void {
    this.mode = open ? 'arrange' : 'play';
    this.envOpen = false;
    this.mobileMoreOpen = false;
    this.cancelAllGestures();
    if (open) {
      this.closeAllDocks();
      this.interaction = resetTransientOverlays(this.interaction);
      this.storyCard?.close();
      this.sleepBed = null;
      this.activeSeat = null;
      this.arrangeZone = this.sim?.playerZone() ?? 'living';
      this.sim?.jumpToZone(this.arrangeZone);
      this.game.speakAction('Arrange');
    } else {
      this.carry = null;
      this.selectedId = null;
      this.hideGhost();
      this.game.speakAction('Play');
    }
    this.kbFocus = null;
    this.draw();
  }

  private renderEnvPopover(): void {
    const el = this.envPopoverEl;
    if (!el) return;
    el.hidden = !this.envOpen;
    el.dataset.open = this.envOpen ? 'true' : 'false';
    el.classList.toggle('is-open', this.envOpen);
    if (!this.envOpen) {
      mount(el);
      return;
    }

    const game = this.game;
    const room = this.room;

    const setTime = (t: RoomTime, auto = false) => {
      this.timeAutoMode = auto;
      game.audio.click();
      game.speakAction(TIME_INFO[t].en);
      this.showBubbleAt(200, 128, TIME_INFO[t].en, `${TIME_INFO[t].zh}啦！`, TIME_INFO[t].icon, 'env');
      if (room.ambience.time !== t) void game.do({ type: 'setAmbience', room: this.roomId, time: t });
      else this.draw();
    };

    // 50 号 §7：天气是真的（或魔法天气），这里不能手动选。想知道外面怎么样、想换天气，去院子找天气仙女
    const outside = worldEnvironment.snapshot;
    const outsidePhrase = weatherPhraseFor(outside.effective);
    const outsideSection = h(
      'div',
      { class: 'env-pop-section env-outside', 'data-env-weather': weatherKindOf(outside.effective), 'data-env-magic': outside.magic ? 'true' : 'false' },
      h('div', { class: 'env-sec-head' }, h('span', null, '🌤️ Outside 外面的天气')),
      h(
        'div',
        { class: 'env-outside-row' },
        h('span', { class: 'env-outside-icon', 'aria-hidden': 'true' }, outsidePhrase.icon),
        this.label(outsidePhrase.en, outsidePhrase.zh),
        candyBtn('🔊', 'purple', () => game.speakAction(outsidePhrase.en), { class: 'env-outside-say', 'aria-label': `Listen ${outsidePhrase.en}` }),
      ),
      h(
        'p',
        { class: 'env-outside-note' },
        this.label(outside.magic ? 'Magic Weather by the Weather Fairy' : 'Real weather. Ask the Weather Fairy in the garden to change it!', outside.magic ? '这是天气仙女变的魔法天气' : '这是真实天气。想换天气，去院子里找天气仙女吧！'),
      ),
    );

    const envBtn = (icon: string, en: string, zh: string, active: boolean, onClick: () => void, aria?: string) =>
      h(
        'button',
        {
          type: 'button',
          class: `env-chip${active ? ' is-active' : ''}`,
          'aria-pressed': active ? 'true' : 'false',
          'aria-label': aria ?? `${en} ${zh}`,
          onclick: onClick,
        },
        h('span', { class: 'env-chip-top' }, `${icon} ${en}`),
        h('span', { class: 'env-chip-sub' }, zh),
      );

    mount(
      el,
      h(
        'div',
        { class: 'env-pop-head' },
        h('strong', null, this.label('Indoor Light & Weather', '室内光线与天气')),
        h(
          'button',
          {
            type: 'button',
            class: 'icon-pill-btn env-close-btn',
            'aria-label': '关闭环境面板',
            onclick: () => {
              this.envOpen = false;
              this.renderFloatingOrbs();
              this.renderEnvPopover();
            },
          },
          '✕',
        ),
      ),
      h(
        'div',
        { class: 'env-pop-section' },
        h(
          'div',
          { class: 'env-sec-head' },
          h('span', null, '💡 Indoor Light 室内光线'),
          h(
            'button',
            {
              type: 'button',
              class: `mini-chip env-auto-btn${this.timeAutoMode ? ' active' : ''}`,
              'aria-pressed': this.timeAutoMode ? 'true' : 'false',
              'aria-label': '跟着窗外（真实时间）自动切换室内光线',
              onclick: () => setTime(autoRoomTimeAt(worldClock.now()), true),
            },
            'Auto 自动',
          ),
        ),
        h(
          'div',
          { class: 'env-grid cols-2' },
          (['morning', 'day', 'evening', 'night'] as const).map((t) =>
            envBtn(TIME_INFO[t].icon, TIME_INFO[t].enLabel, TIME_INFO[t].zh, room.ambience.time === t, () => setTime(t, false)),
          ),
        ),
      ),
      outsideSection,
      h(
        'div',
        { class: 'env-pop-section env-layout-row' },
        candyBtn('💾 保存摆法', 'purple', () => void this.saveLayout()),
        ...room.layouts.slice(0, 2).map((l) =>
          h(
            'span',
            { class: 'layout-chip' },
            h('button', { type: 'button', class: 'chip-btn', onclick: () => void game.do({ type: 'applyLayout', room: this.roomId, layoutId: l.id }) }, `▸ ${l.name}`),
            h('button', { type: 'button', class: 'chip-x', 'aria-label': `删除方案${l.name}`, onclick: () => void game.do({ type: 'deleteLayout', room: this.roomId, layoutId: l.id }) }, '✕'),
          ),
        ),
      ),
    );
  }

  // ───────────────────── M1 底部可收起家具抽屉（取代居中大弹窗） ─────────────────────

  private renderBottomDrawer(): void {
    const el = this.drawerEl;
    if (!el) return;
    const open = this.mode === 'arrange';
    el.hidden = !open;
    el.dataset.open = open ? 'true' : 'false';
    el.classList.toggle('is-open', open);
    if (!open) {
      mount(el);
      return;
    }

    const game = this.game;
    const room = this.room;
    const undoBtn = this.undoStack.length ? candyBtn('↩ 撤销', 'cream', () => this.undo()) : null;
    const doneBtn = candyBtn(this.label('Done', '完成布置'), 'pink', () => this.toggleArrangeDrawer(false));

    // 1) 拿着一件家具准备放下或试摆购买
    if (this.carry) {
      const c = this.carry;
      mount(
        el,
        h(
          'div',
          { class: 'drawer-context-bar' },
          h(
            'div',
            { class: 'drawer-context-info' },
            h('span', { class: 'drawer-mini-art' }, artNode(game.content, c.def.assetId, { size: 42 })),
            h(
              'div',
              null,
              h('strong', null, this.label(c.def.en, c.def.name)),
              h(
                'p',
                { class: 'tray-label' },
                c.instanceId
                  ? '点房间空位放下，或用按钮微调位置'
                  : `试摆预览 · ${c.def.price} 星星币（余额 ${game.s.inventory.coins}）`,
              ),
            ),
          ),
          h(
            'div',
            { class: 'drawer-context-actions' },
            candyBtn('⬅️', 'cream', () => this.nudgeCarry(-1, 0), { 'aria-label': '左移一格' }),
            candyBtn('➡️', 'cream', () => this.nudgeCarry(1, 0), { 'aria-label': '右移一格' }),
            candyBtn('⬆️', 'cream', () => this.nudgeCarry(0, -1), { 'aria-label': '上移一格' }),
            candyBtn('⬇️', 'cream', () => this.nudgeCarry(0, 1), { 'aria-label': '下移一格' }),
            candyBtn(c.def.layer === 'rug' ? '🔄 旋转' : '↔ 翻转', 'cream', () => this.rotateCarry()),
            c.instanceId
              ? candyBtn(this.label('Place', '放下'), 'mint', () => this.placeCarry())
              : candyBtn(this.label('Buy', '购买'), 'gold', () => void this.buyTrial(), {
                  disabled: this.purchasing || game.s.inventory.coins < c.def.price,
                }),
            candyBtn(this.label('Cancel', '取消'), 'cream', () => {
              this.carry = null;
              this.hideGhost();
              this.draw();
            }),
          ),
        ),
      );
      return;
    }

    // 2) 选中了房间里的一件已摆家具
    if (this.selectedId) {
      const p = room.furniture.find((x) => x.instanceId === this.selectedId);
      const def = p ? this.defs.get(p.furnitureId) : undefined;
      if (p && def) {
        mount(
          el,
          h(
            'div',
            { class: 'drawer-context-bar' },
            h(
              'div',
              { class: 'drawer-context-info' },
              h('span', { class: 'drawer-mini-art' }, artNode(game.content, def.assetId, { size: 42 })),
              h(
                'div',
                null,
                h('strong', null, this.label(def.en, def.name)),
                h('p', { class: 'tray-label' }, `选中了「${def.name}」：可直接拖动，或点击操作按钮`),
              ),
            ),
            h(
              'div',
              { class: 'drawer-context-actions' },
              candyBtn(def.layer === 'rug' ? '🔄 旋转' : '↔ 翻转', 'cream', () =>
                this.commitPlace({ instanceId: p.instanceId, x: p.x, y: p.y, rotation: nextRotation(def, p.rotation), z: p.z }),
              ),
              candyBtn('⬆️ 靠前', 'cream', () => this.commitPlace({ ...p, z: Math.min(5, p.z + 1) })),
              candyBtn('⬇️ 靠后', 'cream', () => this.commitPlace({ ...p, z: Math.max(-5, p.z - 1) })),
              candyBtn('📦 收纳', 'gold', () => this.storeFurniture(p.instanceId)),
              undoBtn,
              candyBtn('✕ 取消选中', 'cream', () => {
                this.selectedId = null;
                this.draw();
              }),
              doneBtn,
            ),
          ),
        );
        return;
      }
    }

    // 3) 跨房间自由布置抽屉：先选房间（默认当前人物所在房间），再切换「我的家具」或「房间墙地主题」（已去掉待购，购买统一移至星光超市展台）
    const used = new Map(game.s.rooms.flatMap((r) => r.furniture.map((item) => [item.instanceId, r.roomId] as const)));
    // A second painting or chair must remain selectable after storing either copy.
    const ownedMap = new Map<string, (typeof game.s.inventory.furniture)[number]>();
    for (const item of game.s.inventory.furniture) {
      const prior = ownedMap.get(item.furnitureId);
      if (!prior || (used.has(prior.instanceId) && !used.has(item.instanceId))) ownedMap.set(item.furnitureId, item);
    }
    const ownedDefs = [...ownedMap.keys()]
      .map((id) => this.defs.get(id))
      .filter((def): def is FurnitureDef => Boolean(def));
    const categoryOf = (id: string) => FURNITURE_GROUPS.find((g) => g.ids.split(' ').includes(id))?.en ?? 'Decor';

    const roomPicker = h(
      'div',
      { class: 'drawer-room-picker', role: 'group', 'aria-label': '选择布置房间' },
      ...HOME_ZONES.map((z) =>
        candyBtn(
          `${z.icon} ${z.zh}`,
          this.arrangeZone === z.id ? 'purple' : 'cream',
          () => {
            game.audio.click();
            this.arrangeZone = z.id;
            this.sim?.jumpToZone(z.id);
            this.draw();
          },
          { class: 'btn-sm drawer-pill', 'data-arrange-zone': z.id, 'aria-pressed': this.arrangeZone === z.id ? 'true' : 'false' },
        ),
      ),
    );

    const modeTabs = h(
      'div',
      { class: 'drawer-mode-tabs', role: 'tablist' },
      candyBtn(this.label('My Furniture', '我的家具'), this.arrangeTab === 'furniture' ? 'pink' : 'cream', () => {
        this.arrangeTab = 'furniture';
        this.shelfPage = 0;
        this.renderBottomDrawer();
      }, { class: 'btn-sm drawer-pill', 'data-arrange-tab': 'furniture' }),
      candyBtn(this.label('Wall & Floor', '墙面地面'), this.arrangeTab === 'themes' ? 'pink' : 'cream', () => {
        this.arrangeTab = 'themes';
        this.themePage = 0;
        this.renderBottomDrawer();
      }, { class: 'btn-sm drawer-pill', 'data-arrange-tab': 'themes' }),
      candyBtn(this.label('Recommended Layout', '推荐布局'), 'cream', () => this.previewRecommended(),
        { class: 'btn-sm drawer-pill', 'data-recommend-home': 'true' }),
      candyBtn(this.label('Buy More →', '去超市选购 →'), 'mint', () => {
        this.toggleArrangeDrawer(false);
        game.goScene('supermarket');
      }, { class: 'btn-sm drawer-pill' }),
      // 43 号 H14：「全部家具」只用来查看，没买的不能在这里买
      candyBtn(this.label('All Furniture', '全部家具'), this.arrangeScope === 'all' ? 'pink' : 'cream', () => {
        this.arrangeScope = this.arrangeScope === 'all' ? 'mine' : 'all';
        this.shelfPage = 0;
        this.renderBottomDrawer();
      }, { class: 'btn-sm drawer-pill', 'aria-pressed': this.arrangeScope === 'all' ? 'true' : 'false', 'data-arrange-scope': 'all' }),
    );

    if (this.arrangeTab === 'themes') {
      const ownedThemeIds = new Set(game.s.inventory.ownedThemes);
      const ownedThemes = game.content.raw.items.roomThemes.filter((t) => ownedThemeIds.has(t.id) || t.price === 0);
      const activeThemeId = room.zoneThemes?.[this.arrangeZone] ?? (this.arrangeZone === 'living' ? room.themeId : '');
      const PER_PAGE = 7;
      const pageCount = Math.max(1, Math.ceil(ownedThemes.length / PER_PAGE));
      this.themePage = Math.min(this.themePage, pageCount - 1);
      const visibleThemes = ownedThemes.slice(this.themePage * PER_PAGE, (this.themePage + 1) * PER_PAGE);
      const zoneInfo = HOME_ZONES.find((z) => z.id === this.arrangeZone);

      const topRow = h(
        'div',
        { class: 'drawer-toolbar' },
        h('div', { class: 'drawer-filters' }, roomPicker, modeTabs),
        h(
          'div',
          { class: 'drawer-end-tools' },
          pageCount > 1
            ? h(
                'div',
                { class: 'drawer-pager' },
                h('button', { type: 'button', class: 'icon-pill-btn drawer-page-btn', disabled: this.themePage <= 0, onclick: () => { this.themePage--; this.renderBottomDrawer(); } }, '‹'),
                h('span', { class: 'drawer-page-status' }, `${this.themePage + 1} / ${pageCount}`),
                h('button', { type: 'button', class: 'icon-pill-btn drawer-page-btn', disabled: this.themePage + 1 >= pageCount, onclick: () => { this.themePage++; this.renderBottomDrawer(); } }, '›'),
              )
            : null,
          doneBtn,
        ),
      );
      const cards = h(
        'div',
        { class: 'drawer-cards' },
        ...visibleThemes.map((t) =>
          h(
            'button',
            {
              type: 'button',
              class: `furn-tile drawer-furn-card${activeThemeId === t.id ? ' is-placed' : ''}`,
              'data-apply-zone-theme': t.id,
              onclick: () => {
                game.audio.sparkle();
                void game.do({ type: 'setZoneTheme', room: 'home', zone: this.arrangeZone, themeId: t.id });
                toast(`🎨 已将「${zoneInfo?.zh ?? '当前房间'}」换上「${t.name}」！`, 'success');
              },
            },
            h('span', { class: 'theme-swatch drawer-theme-swatch', style: { background: `linear-gradient(180deg, ${t.wall} 0%, ${t.wall} 55%, ${t.floor} 55%)` } }),
            h('span', { class: 'drawer-theme-label' }, t.name),
            h('span', { class: 'drawer-card-status' }, activeThemeId === t.id ? this.label('Using', '使用中') : this.label('Apply', '换上')),
          ),
        ),
      );
      mount(el, topRow, cards);
      return;
    }

    // 43 号 H14：「查看全部家具」把家里能摆的全部家具列出来（没买的标价格和购买去处，只看不卖、不能拖动）
    const allHomeDefs = [...game.content.furniture.values()].filter((def) => def.rooms.includes('home'));
    const scopeDefs = this.arrangeScope === 'all' ? allHomeDefs : ownedDefs;
    const groups = [{ en: 'All Types', zh: '全类' }, ...FURNITURE_GROUPS, { en: 'Decor', zh: '装饰' }].filter(
      (g, i) => i === 0 || scopeDefs.some((def) => categoryOf(def.id) === g.en),
    );
    const filtered = scopeDefs.filter((def) => !this.shelfGroup || categoryOf(def.id) === this.shelfGroup);
    const acquisition = new Map(game.s.inventory.furniture.map((item, idx) => [item.furnitureId, idx + 1]));
    const storedRank = (id: string) => {
      const inst = ownedMap.get(id);
      if (!inst || used.has(inst.instanceId)) return 0;
      return inst.instanceId === this.lastStored ? acquisition.size + 1 : acquisition.get(id) ?? 0;
    };
    filtered.sort((a, b) => storedRank(b.id) - storedRank(a.id));

    const PER_PAGE = 7;
    const pageCount = Math.max(1, Math.ceil(filtered.length / PER_PAGE));
    this.shelfPage = Math.min(this.shelfPage, pageCount - 1);
    const visible = filtered.slice(this.shelfPage * PER_PAGE, (this.shelfPage + 1) * PER_PAGE);

    const topRow = h(
      'div',
      { class: 'drawer-toolbar' },
      h(
        'div',
        { class: 'drawer-filters', role: 'group', 'aria-label': '房间与家具筛选' },
        roomPicker,
        modeTabs,
        ...groups.map(({ en, zh }, idx) =>
          candyBtn(this.label(en, zh), this.shelfGroup === (idx ? en : '') ? 'purple' : 'cream', () => {
            this.shelfGroup = idx ? en : '';
            this.shelfPage = 0;
            this.renderBottomDrawer();
          }, { class: 'btn-sm drawer-pill drawer-cat', 'aria-pressed': this.shelfGroup === (idx ? en : '') ? 'true' : 'false' }),
        ),
      ),
      h(
        'div',
        { class: 'drawer-end-tools' },
        this.welcomeFurniture(),
        undoBtn,
        pageCount > 1
          ? h(
              'div',
              { class: 'drawer-pager', 'aria-label': '家具分页' },
              h(
                'button',
                {
                  type: 'button',
                  class: 'icon-pill-btn drawer-page-btn',
                  disabled: this.shelfPage <= 0,
                  'aria-label': '上一页',
                  onclick: () => {
                    this.shelfPage--;
                    this.renderBottomDrawer();
                  },
                },
                '‹',
              ),
              h('span', { class: 'drawer-page-status', role: 'status' }, `${this.shelfPage + 1} / ${pageCount}`),
              h(
                'button',
                {
                  type: 'button',
                  class: 'icon-pill-btn drawer-page-btn',
                  disabled: this.shelfPage + 1 >= pageCount,
                  'aria-label': '下一页',
                  onclick: () => {
                    this.shelfPage++;
                    this.renderBottomDrawer();
                  },
                },
                '›',
              ),
            )
          : null,
        doneBtn,
      ),
    );

    const cards = visible.length
      ? h(
          'div',
          { class: 'drawer-cards' },
          ...visible.map((def) => {
            const item = ownedMap.get(def.id);
            const inRoom = item ? used.get(item.instanceId) : undefined;
            const here = inRoom === this.room.roomId;
            const status = !item
              ? this.label(`${def.price} coins`, `${def.price} 币 · 店里有售`)
              : inRoom
                ? here
                  ? this.label('Placed', '已摆')
                  : this.label('Other', '他房')
                : this.label('Ready', '可摆');

            return h(
              'button',
              {
                type: 'button',
                class: `furn-tile drawer-furn-card${here ? ' is-placed' : ''}${item ? '' : ' is-locked'}`,
                disabled: Boolean(item && inRoom && !here),
                'aria-label': !item
                  ? `${def.name}，还没有：${def.price} 星光币，去镇上的店里买`
                  : !inRoom
                    ? `拿起${def.name}`
                    : `${def.name}${here ? '，已摆放' : '，在另一间房'}`,
                onclick: (e: MouseEvent) => {
                  game.audio.click();
                  game.speakAction(def.en);
                  if (!item) {
                    // 43 号 H14：没买的家具只说明去哪儿买，不在家里卖、不生成物品
                    toast(`「${def.name}」要自己去镇上的店里买（${def.price} 星光币）哦～`, 'info');
                    return;
                  }
                  if (here) {
                    this.selectedId = item.instanceId;
                    this.kbFocus = item.instanceId;
                  } else {
                    this.selectedId = null;
                    this.kbFocus = e.detail === 0 ? 'canvas' : null;
                    this.carry = { instanceId: item.instanceId, def };
                    this.carryRotation = 0;
                  }
                  this.draw();
                },
              },
              h('span', { class: 'furn-tile-art' }, artNode(game.content, def.assetId)),
              this.label(def.en, def.name),
              h('span', { class: 'drawer-card-status' }, status),
            );
          }),
        )
      // 43 号 H14：空收纳不再只有一行提示，换成轻量菜单——「查看全部家具」/「获取家具（显示合法购买途径）」
      : this.arrangeScope === 'mine'
        ? h(
            'div',
            { class: 'drawer-empty-menu', 'data-furniture-empty': 'true' },
            h('p', { class: 'tray-label center' }, this.label('No furniture here yet.', '这里还没有家具哦～')),
            h(
              'div',
              { class: 'row wrap center' },
              candyBtn(this.label('View All Furniture', '查看全部家具'), 'purple', () => {
                this.arrangeScope = 'all';
                this.shelfPage = 0;
                this.renderBottomDrawer();
              }, { class: 'btn-sm', 'data-furniture-view-all': 'true' }),
              candyBtn(this.label('Get Furniture', '获取家具'), 'mint', () => this.openFurnitureSources(), { class: 'btn-sm', 'data-furniture-get': 'true' }),
            ),
          )
        : h('p', { class: 'tray-label center' }, this.label('No furniture of this kind yet.', '这一类还没有家具哦～'));

    mount(el, topRow, cards);
  }

  /**
   * 43 号 H14：获取家具的合法途径——只是指路（自己走过去到店里买）。
   * 不在家里远程购买、不扣钱、不生成物品；价格以店里的价签为准。
   */
  private openFurnitureSources(): void {
    const game = this.game;
    const label = (en: string, zh: string) => this.label(en, zh);
    this.toggleArrangeDrawer(false);
    openModal({
      title: 'Get Furniture 获取家具',
      titleContent: label('Get Furniture', '获取家具'),
      className: 'modal-notice',
      content: h(
        'div',
        { class: 'furniture-sources', 'data-furniture-sources': 'true' },
        h('p', { class: 'muted' }, label('Furniture is sold in the shops in town. Walk there to pick what you like — nothing is bought from home.', '家具要在小镇的店里买。自己走过去挑选，家里不能远程购买哦。')),
        h(
          'div',
          { class: 'row wrap' },
          candyBtn(label('Walk to Star Supermarket', '走去星光超市 · 家居展台'), 'mint', () => game.goScene('supermarket'), { 'data-furniture-go': 'supermarket' }),
          candyBtn(label('Walk to Home & Living', '走去家居生活馆'), 'gold', () => game.goScene('shop'), { 'data-furniture-go': 'shop' }),
        ),
      ),
      actions: [{ label: label('Later', '等会儿再去'), variant: 'cream' }],
    });
  }

  // ───────────────────── M1 顶部非遮挡动作条（宠物 / 主角 / 物件收口） ─────────────────────

  private closeAllDocks(): void {
    this.activeDockKind = null;
    this.petSubMode = 'actions';
    this.petWishIdx = -1;
    // 43 号 H22：心愿结束时取消「待读的下一条心愿」
    if (this.petWishNextTimer !== null) {
      window.clearTimeout(this.petWishNextTimer);
      this.petWishNextTimer = null;
    }
    this.petActionBusy = false;
    this.photoFramePicker = null;
    this.dock?.close(true);
    this.openMenuBuilder = null;
    this.objectMenu?.close(false);
    this.sim?.setPetDockOpen(false);
    this.sim?.setPlayerDockOpen(false);
    this.updateWishBanner();
    this.renderFloatingOrbs();
    this.layoutHandle?.measure();
  }

  private refreshActiveDock(): void {
    if (this.objectMenu?.isOpen && this.openMenuBuilder) {
      this.refreshOpenObjectMenu();
    }
    if (!this.activeDockKind) return;
    if (this.activeDockKind === 'pet') this.renderPetDock();
    else if (this.activeDockKind === 'toybox') this.openToyBoxDock();
    else if (this.activeDockKind === 'photos') {
      // 43 号 H08：正在挑照片的相框在存档变化后保持打开（相册增减时选项跟着变）
      const picker = this.photoFramePicker;
      const placed = picker ? this.room.furniture.find((x) => x.instanceId === picker.instanceId) : undefined;
      if (placed) this.openPhotoFramePicker(placed, picker!.frame);
      else this.openPhotoWallDock();
    }
  }

  /** 对外保持 openPetMenu() 方法名：在小屋中弹出贴近宠物的统一分页交互菜单，More 直达完整照顾条 */
  openPetMenu(): void {
    if (!this.isLiveHome) {
      this.openLegacyPetModal();
      return;
    }
    if (this.mode === 'arrange') {
      this.toggleArrangeDrawer(false);
    }
    this.envOpen = false;
    this.renderEnvPopover();
    this.dock?.close(false);
    this.activeDockKind = null;
    this.sim?.setPlayerDockOpen(false);
    this.sim?.setPetDockOpen(true);
    if (!this.game.s.pet.sleeping) {
      this.game.audio.petCall(this.game.s.pet.kind);
      this.sim?.triggerPetReact('greet');
    }
    this.openObjectMenu(() => {
      const pose = this.sim?.getPetPose() ?? { x: 200, y: 260 };
      return buildPetMenu(this.createMenuHost(), pose.x, pose.y);
    }, {
      onClose: () => {
        this.sim?.setPetDockOpen(false);
        this.renderFloatingOrbs();
      },
    });
    this.renderFloatingOrbs();
  }

  /** More 入口：展开完整宠物顶部条（支持 Fetch/Chase/Hide/Give 子游戏、饰品条与听心愿） */
  private openFullPetDock(subMode: 'actions' | 'play' | 'dress' | 'wish' = 'actions'): void {
    if (!this.dock) return;
    this.activeDockKind = 'pet';
    this.petSubMode = subMode === 'wish' ? 'actions' : subMode;
    this.sim?.setPlayerDockOpen(false);
    this.sim?.setPetDockOpen(true);
    if (subMode === 'wish') {
      this.petWishIdx = 0;
      this.petWishRetried = false;
      this.petWishShowWords = false;
    }
    this.renderPetDock();
    this.updateWishBanner();
    this.renderFloatingOrbs();
    this.layoutHandle?.measure();
  }

  private renderPetDock(): void {
    if (!this.dock) return;
    const game = this.game;
    const cur = game.s;
    const pet = cur.pet;
    const def = game.content.petDef(pet.kind);
    if (!def) return;

    const avatar = h('span', { class: 'dock-pet-art' });
    avatar.innerHTML = renderPetSVG(pet.kind, def, {
      accessory: pet.accessory,
      color: pet.color,
      sleeping: pet.sleeping,
      happy: Date.now() < this.happyUntil,
      size: 42,
    });

    const available = game.content.raw.scenes.petActions.filter((a) => pet.unlockedActions.includes(a.id));

    const playWishPrompt = () => {
      if (this.petWishIdx < 0 || !available.length) return;
      const line = PET_WISH_LINES[available[this.petWishIdx % available.length].id];
      if (!game.voice.canSpeakEnglish(game.content, line)) {
        this.petWishRetried = true;
        this.petWishShowWords = true;
      }
      game.speakEn(line);
    };

    const runPetAction = (id: PetActionId) => {
      if (this.petActionBusy) return;
      if (this.petWishIdx >= 0 && available.length) {
        const expected = available[this.petWishIdx % available.length].id;
        if (expected !== id) {
          this.petWishRetried = true;
          const pose = this.sim?.getPetPose() ?? { x: 200, y: 260 };
          this.showBubbleAt(pose.x, pose.y - 46, 'Listen again!', '再听听它的心愿哦～', '👂', 'pet-care');
          playWishPrompt();
          this.updateWishBanner();
          return;
        }
      }

      this.petActionBusy = true;
      const execPetAction = () => {
        void game
          .do({
            type: 'petAction',
            action: id,
            ...(this.petWishIdx >= 0
              ? { practice: this.petWishRetried || !cur.settings.voice ? ('hinted' as const) : ('independent' as const) }
              : {}),
          })
          .then((ok) => {
            this.petActionBusy = false;
            if (!ok || !this.root.isConnected) return;
            const nowSleeping = game.s.pet.sleeping;
            this.happyUntil = Date.now() + 2000;
            this.activePetAction = id === 'sleep' ? undefined : id;
            this.game.audio.pop();

            // 同步休眠态：若是叫醒（Wake Up），立刻清掉头顶 Zzz 并欢呼！
            this.sim?.syncRoom(this.defs, this.room.furniture, nowSleeping);
            const pose = this.sim?.getPetPose() ?? { x: 200, y: 260 };
            if (id === 'sleep' && !nowSleeping) {
              this.sim?.triggerPetReact('greet');
              this.showBubbleAt(pose.x, pose.y - 50, 'Wake up!', '睡醒啦，精力满满！', '☀️', 'pet-care');
            } else {
              this.sim?.triggerPetReact(id);
              const [, enLine, zhName] = PET_LABELS[id];
              this.showBubbleAt(pose.x, pose.y - 50, enLine, `${zhName}啦！`, PET_ICONS[id], 'pet-care');
            }
            // 43 号 H22：心愿答对后先把这一句反馈（气泡 + 语音）说完，再读下一条心愿；平时照旧只念这一句
            game.speakPrompt(id === 'sleep' && !nowSleeping ? 'Wake up!' : PET_LABELS[id][1]);

            if (this.petWishIdx >= 0 && available.length) {
              if (this.petWishNextTimer !== null) window.clearTimeout(this.petWishNextTimer);
              // 反馈说完之前不接新的照顾动作，免得两条语音叠在一起
              this.petActionBusy = true;
              const wishAtAnswer = this.petWishIdx;
              this.petWishNextTimer = window.setTimeout(() => {
                this.petWishNextTimer = null;
                this.petActionBusy = false;
                if (!this.root.isConnected || this.petWishIdx !== wishAtAnswer) return;
                this.petWishRetried = false;
                this.petWishIdx = (this.petWishIdx + 1) % available.length;
                this.petWishShowWords = false;
                playWishPrompt();
                this.updateWishBanner();
                this.renderPetDock();
              }, 1500);
            }
            this.updateWishBanner();
            this.renderPetDock();
          });
      };

      // 若宠物在其他房间/较远处：先加速跑回主角身边再执行互动动作（叫醒或入睡除外，直接原地响应/先跑回来）
      if (this.sim && !(id === 'sleep' && game.s.pet.sleeping)) {
        this.sim.summonPetToPlayerFast(execPetAction);
      } else {
        execPetAction();
      }
    };

    // 合并「Play 玩球」与「Games 陪玩」为单一「Play 一起玩」；睡觉中 Sleep 按钮自动切换为 Wake Up 叫醒
    const items: ActionDockItem[] = game.content.raw.scenes.petActions.map((a) => {
      const unlocked = pet.unlockedActions.includes(a.id);
      const isWakeToggle = a.id === 'sleep' && pet.sleeping;
      const [baseEn, , baseZh] = PET_LABELS[a.id];
      const enLabel = isWakeToggle ? 'Wake Up' : baseEn;
      const zhLabel = isWakeToggle ? '叫醒' : baseZh;
      return {
        id: a.id,
        icon: !unlocked ? '🔒' : isWakeToggle ? '☀️' : PET_ICONS[a.id],
        en: enLabel,
        zh: zhLabel,
        disabled: !unlocked,
        active:
          this.activePetAction === a.id ||
          isWakeToggle ||
          (a.id === 'play' && (this.petSubMode === 'play' || this.petSubMode === 'give')),
        ariaLabel: unlocked ? `${enLabel} ${zhLabel}` : `${zhLabel}（${LOCK_HINT[a.id] ?? '未解锁'}）`,
        onClick: () => {
          if (a.id === 'play' && this.petWishIdx < 0) {
            this.game.audio.click();
            this.petSubMode = this.petSubMode === 'play' || this.petSubMode === 'give' ? 'actions' : 'play';
            this.renderPetDock();
            return;
          }
          runPetAction(a.id);
        },
      };
    });

    // 原地切换饰品条（房间的宠物立刻戴上转圈展示）
    items.push({
      id: 'dress',
      icon: '🎀',
      en: 'Dress',
      zh: '戴饰品',
      variant: 'pink',
      onClick: () => {
        this.game.audio.click();
        this.petSubMode = 'dress';
        this.renderPetDock();
      },
    });

    // 听英语心愿小挑战
    items.push({
      id: 'wish',
      icon: '🌟',
      en: 'Wish',
      zh: '听心愿',
      active: this.petWishIdx >= 0,
      onClick: () => {
        this.game.audio.click();
        if (this.petWishIdx >= 0) {
          this.petWishIdx = -1;
          this.petWishShowWords = false;
        } else {
          this.petWishIdx = 0;
          this.petWishRetried = false;
          this.petWishShowWords = false;
          playWishPrompt();
        }
        this.updateWishBanner();
        this.renderPetDock();
      },
    });

    const GIVE_TOYS = [
      { id: 'teddy', asset: 'furn.teddy', en: 'teddy bear', zh: '小熊玩偶' },
      { id: 'bow', asset: 'item.petacc_bow', en: 'pink bow', zh: '蝴蝶结' },
      { id: 'flower', asset: 'furn.flower', en: 'flower', zh: '小花' },
    ] as const;

    const runLivingRoomPlay = (kind: 'fetch' | 'chase' | 'hide' | 'give') => {
      if (kind === 'give') {
        this.game.audio.click();
        this.petGiveTargetIdx = (this.petGiveTargetIdx + 1) % GIVE_TOYS.length;
        this.petSubMode = 'give';
        const want = GIVE_TOYS[this.petGiveTargetIdx];
        const pose = this.sim?.getPetPose() ?? { x: 200, y: 260 };
        this.showBubbleAt(pose.x, pose.y - 50, `Can I have the ${want.en}?`, `想要${want.zh}～`, '🧸', 'pet-play');
        this.game.speakPrompt(`Can I have the ${want.en}?`);
        this.renderPetDock();
        return;
      }
      this.game.audio.pop();
      const startPlay = () => {
        void game.do({ type: 'petAction', action: 'play' }).then((ok) => {
          if (!ok || !this.root.isConnected) return;
          this.happyUntil = Date.now() + 2400;
          const reactKind = kind === 'fetch' ? 'play' : kind;
          this.sim?.triggerPetReact(reactKind);
          const pose = this.sim?.getPetPose() ?? { x: 200, y: 260 };
          if (kind === 'fetch') {
            this.showBubbleAt(pose.x, pose.y - 50, "Let's play fetch!", '丢球接球啦！', '🎾', 'pet-play');
            game.speakPrompt("Let's play ball!");
          } else if (kind === 'chase') {
            this.playLaserChaseAsPlayer();
          } else {
            this.showBubbleAt(pose.x, pose.y - 50, 'Hide and seek!', '躲猫猫开始啦！', '🙈', 'pet-play');
            game.speakPrompt('Peek-a-boo!');
          }
        });
      };
      if (this.sim) this.sim.summonPetToPlayerFast(startPlay);
      else startPlay();
    };

    const subStrip =
      this.petSubMode === 'play'
        ? {
            backEn: 'Care',
            backZh: '返回',
            onBack: () => {
              this.game.audio.click();
              this.petSubMode = 'actions';
              this.renderPetDock();
            },
            content: h(
              'div',
              { class: 'dock-play-strip', 'data-pet-play-strip': 'true' },
              ...(
                [
                  ['fetch', '🎾', 'Fetch', '丢球接球'],
                  ['chase', '🔴', 'Chase', '追光点'],
                  ['hide', '🙈', 'Hide & Seek', '躲猫猫'],
                  ['give', '🧸', 'Give Toy', '递玩具'],
                ] as const
              ).map(([id, ico, en, zh]) =>
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'dock-play-pill',
                    'data-pet-play': id,
                    onclick: () => runLivingRoomPlay(id),
                  },
                  h('span', { class: 'dock-play-ico' }, ico),
                  this.label(en, zh),
                ),
              ),
            ),
          }
        : this.petSubMode === 'give'
          ? {
              backEn: 'Play',
              backZh: '返回',
              onBack: () => {
                this.game.audio.click();
                this.petSubMode = 'play';
                this.renderPetDock();
              },
              content: h(
                'div',
                { class: 'dock-play-strip', 'data-pet-give-strip': 'true' },
                h(
                  'span',
                  { class: 'dock-give-prompt' },
                  this.label(
                    `Want: ${GIVE_TOYS[this.petGiveTargetIdx].en}`,
                    `想要：${GIVE_TOYS[this.petGiveTargetIdx].zh}`,
                  ),
                ),
                ...GIVE_TOYS.map((toy, idx) =>
                  h(
                    'button',
                    {
                      type: 'button',
                      class: 'dock-play-pill',
                      'data-give-toy': toy.id,
                      onclick: () => {
                        const pose = this.sim?.getPetPose() ?? { x: 200, y: 260 };
                        if (idx === this.petGiveTargetIdx) {
                          this.game.audio.petCall(game.s.pet.kind);
                          void game.do({ type: 'petAction', action: 'play' });
                          this.sim?.triggerPetReact('give');
                          this.happyUntil = Date.now() + 2400;
                          this.showBubbleAt(pose.x, pose.y - 52, 'So happy!', '小伙伴好开心！', '💖', 'pet-play');
                          this.game.speakAction('Well done!');
                          this.petSubMode = 'play';
                          this.renderPetDock();
                        } else {
                          this.game.audio.click();
                          this.showBubbleAt(pose.x, pose.y - 52, `Look! Try the ${GIVE_TOYS[this.petGiveTargetIdx].en}.`, `它正盯着${GIVE_TOYS[this.petGiveTargetIdx].zh}呢，试试拿给它～`, '💭', 'pet-play');
                          this.game.speakAction('Try again.');
                        }
                      },
                    },
                    artNode(game.content, toy.asset, { size: 28 }),
                    this.label(toy.en, toy.zh),
                  ),
                ),
              ),
            }
          : this.petSubMode === 'dress'
            ? {
                backEn: 'Care',
                backZh: '返回',
                onBack: () => {
                  this.game.audio.click();
                  this.petSubMode = 'actions';
                  this.renderPetDock();
                },
                content: h(
                  'div',
                  { class: 'dock-acc-strip' },
                  ...game.content.itemsInCategory('pet').map((item) => {
                    const owned = item.none || cur.inventory.ownedItems.includes(item.id);
                    const selected = pet.accessory === item.id;
                    return h(
                      'button',
                      {
                        type: 'button',
                        class: `dock-acc-btn${selected ? ' is-active' : ''}`,
                        disabled: !owned,
                        'aria-pressed': selected ? 'true' : 'false',
                        'aria-label': owned ? `${item.en} ${item.zh}` : `${item.zh}（星光时尚馆有售）`,
                        title: owned ? `${item.en} · ${item.zh}` : `${item.zh}（星光时尚馆有售）`,
                        onclick: () => {
                          void game.do({ type: 'petAccessory', itemId: item.id }).then((ok) => {
                            if (!ok || !this.root.isConnected) return;
                            this.game.audio.sparkle();
                            const spoken = item.none ? 'No accessory' : item.en;
                            this.game.speakAction(spoken);
                            this.sim?.triggerPetReact('dress');
                            const pose = this.sim?.getPetPose() ?? { x: 200, y: 260 };
                            this.showBubbleAt(pose.x, pose.y - 50, spoken, item.zh, '🎀', 'pet-care');
                            this.renderPetDock();
                          });
                        },
                      },
                      artNode(game.content, item.assetId, { size: 34 }),
                    );
                  }),
                ),
              }
            : null;

    this.dock.open({
      id: 'pet',
      titleEn: pet.name,
      titleZh: def.name,
      avatar,
      meta: h('span', null, `❤️ ${pet.affinity}`),
      items,
      subStrip,
      languageMode: cur.settings.languageMode,
      onClose: () => {
        this.activeDockKind = null;
        this.petSubMode = 'actions';
        this.petWishIdx = -1;
        this.sim?.setPetDockOpen(false);
        this.updateWishBanner();
        this.renderFloatingOrbs();
        this.layoutHandle?.measure();
      },
    });
    this.updateWishBanner();
  }

  private updateWishBanner(): void {
    const el = this.wishBannerEl;
    if (!el) return;
    const active = this.petWishIdx >= 0;
    el.hidden = !active;
    if (!active) {
      mount(el);
      return;
    }
    const available = this.game.content.raw.scenes.petActions.filter((a) => this.game.s.pet.unlockedActions.includes(a.id));
    if (!available.length) {
      el.hidden = true;
      return;
    }
    const wishId = available[this.petWishIdx % available.length].id;
    const line = PET_WISH_LINES[wishId];
    mount(
      el,
      h('span', { class: 'wish-pill-label' }, '🌟 ', this.label("Pet's Wish", '听英语照顾它')),
      this.petWishShowWords || !this.game.s.settings.voice ? h('span', { class: 'wish-pill-en', lang: 'en' }, line) : null,
      candyBtn(this.label('Listen Again', '再听一次'), 'purple', () => this.game.speakEn(line), { class: 'btn-sm' }),
      candyBtn(this.label('Show Words', '看英文'), 'cream', () => {
        this.petWishShowWords = true;
        this.petWishRetried = true;
        this.updateWishBanner();
      }, { class: 'btn-sm' }),
      candyBtn(this.label('Free Care', '退出心愿'), 'cream', () => {
        this.petWishIdx = -1;
        this.updateWishBanner();
        this.renderPetDock();
      }, { class: 'btn-sm' }),
    );
  }

  // ───────────────────── 统一就近分页菜单投影与宿主执行器（Doc 36 §5 / §9 / §14） ─────────────────────

  private projectWorldToMenu(
    worldX: number,
    worldY: number,
    worldWidth?: number,
    worldHeight?: number,
  ): { proj: MenuProjection; inView: boolean } {
    const vp = this.viewport?.current;
    const stageW = vp?.logicalW || this.root.clientWidth || window.innerWidth || 960;
    const stageH = vp?.logicalH || this.root.clientHeight || window.innerHeight || 540;
    const isPano = this.isLiveHome && this.mode === 'play';
    const metrics = this.sim?.getCameraMetrics();
    const camX = this.sim?.getCamX() ?? 0;
    const { xPct, yPct } =
      isPano && this.sim && metrics
        ? worldToStagePercent(worldX, worldY, camX, metrics)
        : RoomSimulation.toPct({ x: worldX, y: worldY }, 0, ROOM_W);
    const inView = xPct >= -6 && xPct <= 106 && yPct >= -10 && yPct <= 110;
    const logicalX = (xPct / 100) * stageW;
    const logicalY = (yPct / 100) * stageH;
    const scaleX = isPano && metrics ? stageW / Math.max(1, metrics.viewW) : stageW / ROOM_W;
    const scaleY = isPano && metrics ? stageH / Math.max(1, metrics.viewH) : stageH / ROOM_H;
    const rectW = Math.max(44, (worldWidth ?? 64) * scaleX);
    const rectH = Math.max(48, (worldHeight ?? 76) * scaleY);
    const targetRect = {
      x: logicalX - rectW * 0.5,
      y: logicalY - rectH * 0.5,
      width: rectW,
      height: rectH,
    };
    let actorRect: { x: number; y: number; width: number; height: number } | undefined;
    if (isPano && this.sim && metrics) {
      const pp = this.sim.getPlayerPose();
      const pPct = worldToStagePercent(pp.x, pp.y - 46, camX, metrics);
      const pw = Math.max(40, 48 * scaleX);
      const ph = Math.max(60, 92 * scaleY);
      actorRect = {
        x: (pPct.xPct / 100) * stageW - pw * 0.5,
        y: (pPct.yPct / 100) * stageH - ph * 0.5,
        width: pw,
        height: ph,
      };
    }
    const hudBottom = topHudBottom();
    return {
      inView,
      proj: {
        logicalX,
        logicalY,
        stageW,
        stageH,
        compact: vp?.compact ?? stageH <= 480,
        rotationDeg: vp?.rotated ? 90 : 0,
        safeInsets: vp?.safeInsets,
        targetRect,
        actorRect,
        hudBottom,
      },
    };
  }

  /**
   * 47 号 §3.1：用户点击 / 键盘激活物件的统一入口。
   * 单一可直接执行的动作直接执行（不弹空菜单），否则展示原面板；执行后由调用方自己收尾选择环等界面状态。
   */
  private openObjectMenu(builder: () => ObjectMenuConfig | null, opts?: { onClose?: () => void }): void {
    if (!this.objectMenu) return;
    const cfg = builder();
    if (!cfg) return;
    this.openMenuBuilder = builder;
    const { proj } = this.projectWorldToMenu(cfg.worldX, cfg.worldY, cfg.worldWidth, cfg.worldHeight);
    const wrapped: ObjectMenuConfig = {
      ...cfg,
      onClose: () => {
        this.openMenuBuilder = null;
        cfg.onClose?.();
        opts?.onClose?.();
      },
    };
    const decision = this.objectMenu.activate(wrapped, proj);
    if (decision.outcome === 'direct' || decision.outcome === 'noop') {
      // 直接执行不经过面板关闭回调：菜单构建器与选择环在这里自己收尾（不会取消刚提交的事务）
      this.openMenuBuilder = null;
      this.sim?.setPetDockOpen(false);
      this.sim?.setPlayerDockOpen(false);
      this.renderFloatingOrbs();
    }
  }

  /** 物品卡被点选：只有一个可直接执行的普通动作时直接执行，否则就地展开物品级二级菜单 */
  private selectObjectMenuItem(): void {
    if (!this.objectMenu?.isOpen || !this.openMenuBuilder) return;
    const cfg = this.openMenuBuilder();
    if (!cfg) {
      this.objectMenu.close(true);
      return;
    }
    const { proj } = this.projectWorldToMenu(cfg.worldX, cfg.worldY, cfg.worldWidth, cfg.worldHeight);
    const decision = this.objectMenu.activateItemSelection(cfg, proj);
    if (decision.outcome === 'direct') this.openMenuBuilder = null;
  }

  private refreshOpenObjectMenu(): void {
    if (!this.objectMenu?.isOpen || !this.openMenuBuilder) return;
    const cfg = this.openMenuBuilder();
    if (!cfg) {
      this.objectMenu.close(true);
      return;
    }
    const { proj } = this.projectWorldToMenu(cfg.worldX, cfg.worldY, cfg.worldWidth, cfg.worldHeight);
    this.objectMenu.update(cfg, proj);
  }

  private repositionObjectMenu(): void {
    if (!this.objectMenu?.isOpen) return;
    let anchor = this.objectMenu.worldAnchor;
    const bounds = this.objectMenu.worldBounds;
    const targetId = this.objectMenu.targetId;
    if (targetId === 'actor:pet' && this.sim) {
      const p = this.sim.getPetPose();
      anchor = { x: p.x, y: p.y - 34 };
    } else if (targetId === 'actor:player' && this.sim) {
      const p = this.sim.getPlayerPose();
      anchor = { x: p.x, y: p.y - 52 };
    }
    if (!anchor) return;
    const { proj, inView } = this.projectWorldToMenu(anchor.x, anchor.y, bounds?.width, bounds?.height);
    if (!inView) {
      this.objectMenu.close(true);
      return;
    }
    this.objectMenu.reposition(proj);
  }

  /** 播放统一语音变体组，并让画面双语气泡与当前实际播出变体 100% 一致（重听不换句） */
  private speakGroupAndBubble(x: number, y: number, groupId: string, icon: string, tag: string): void {
    const out = this.voiceQueue?.speakActionGroup(groupId);
    if (out) {
      this.showBubbleAt(x, y, out.en, out.zh, icon, tag, true, out.en);
    }
  }

  /** 点主角自己 → 贴近主角弹出统一分页动作菜单（彻底移除旧顶部 player dock） */
  private openPlayerMenu(): void {
    this.envOpen = false;
    this.renderEnvPopover();
    this.dock?.close(false);
    this.activeDockKind = null;
    this.sim?.setPetDockOpen(false);
    this.sim?.setPlayerDockOpen(true);
    this.openObjectMenu(() => {
      const pos = this.sim?.getPlayerPose() ?? { x: 185, y: 260 };
      const menu=buildPlayerMenu(this.createMenuHost(), pos.x, pos.y);
      const phys=physicalOfSave(this.game.s);
      const slot=umbrellaSlot(phys);
      return slot ? {...menu,actions:[...this.umbrellaActions(false),...menu.actions]} : menu;
    }, {
      onClose: () => {
        this.sim?.setPlayerDockOpen(false);
        this.renderFloatingOrbs();
      },
    });
    this.renderFloatingOrbs();
  }

  private createMenuHost(): HomeMenuHost {
    return {
      game: this.game,
      voiceQueue: this.voiceQueue!,
      activeSeat: this.activeSeat,
      bathtubWaterOn: this.bathtubWaterOn,
      isSleepingOnBed: Boolean(this.sleepBed),
      charAction: this.charAction,
      activePetAction: this.activePetAction,
      petWishActive: this.petWishIdx >= 0,
      speakGroupAndBubble: (x, y, groupId, icon, tag) => this.speakGroupAndBubble(x, y, groupId, icon, tag),
      speakNounAndBubble: (x, y, en, zh) => {
        this.voiceQueue?.speakNoun(en, zh);
        this.showBubbleAt(x, y, en, zh, '🔊', 'word-click', true, en);
      },
      closeMenu: () => {
        this.openMenuBuilder = null;
        this.objectMenu?.close(true);
      },
      runSinkAction: (kind) => this.executeSinkAction(kind),
      runBathtubAction: (kind) => this.executeBathtubAction(kind),
      toggleFridgeDoor: (targetId, worldX, worldY) => {
        const ref: SceneEntityRef = targetId.startsWith('builtin:')
          ? { sceneId: 'home', kind: 'builtin', id: targetId.slice(8) }
          : { sceneId: 'home', kind: 'furniture', id: targetId.replace(/^furn:/, '') };
        const nextOpen = this.runtime ? this.runtime.entityState.toggleBool(ref, 'open') : true;
        this.game.audio.click();
        this.speakGroupAndBubble(worldX, worldY - 88, nextOpen ? 'open' : 'close', nextOpen ? '❄️' : '🚪', 'fridge');
        if (ref.kind === 'furniture') {
          const placed = this.room.furniture.find(p => p.instanceId === ref.id);
          const def = placed && this.game.content.furniture.get(placed.furnitureId);
          const node = this.canvas?.querySelector<SVGGElement>(`.furn[data-id="${CSS.escape(ref.id)}"] [data-fridge-art]`);
          if (placed && def && node) {
            node.innerHTML = renderFurnitureSVG(def, { rotation: placed.rotation, state: { ...placed.state, open: nextOpen } })
              .replace(/^<svg[^>]*>/, '').replace(/<\/svg>$/, '');
            this.runtime?.diagnostics.recordSubtreeRebuild();
          }
        } else this.draw();
        this.refreshOpenObjectMenu();
        return nextOpen;
      },
      openKitchenModal: (entry) => this.openKitchenFromHome(entry),
      toggleWardrobe: (targetId, worldX, worldY, openOnly) => {
        const ref: SceneEntityRef = { sceneId: 'home', kind: 'furniture', id: targetId.slice(5) };
        const nextOpen = openOnly || !this.runtime?.entityState.isOpen(ref);
        this.setWardrobeOpenState(nextOpen, worldX, worldY - 52, targetId);
        this.game.audio.sparkle();
        this.speakGroupAndBubble(worldX, worldY - 88, openOnly ? 'try_on' : nextOpen ? 'open' : 'close', '👗', 'wardrobe');
      },
      openFullWardrobe: () => openWardrobeModal(this.game, { initialTab: this.wardrobeCategory }),
      twirlAtMirror: (id, x, y) => this.twirlAt(id, x, y),
      petPanelTab: this.petSubMode === 'give' ? 'play' : this.petSubMode,
      setPetPanelTab: (tab) => {
        this.game.audio.click();
        this.petSubMode = tab;
        this.refreshOpenObjectMenu();
      },
      runPetPlayMode: (mode) => {
        const reactKind = mode === 'ball' ? 'play' : mode;
        const startPlay = () => {
          void this.game.do({ type: 'petAction', action: 'play' }).then((ok) => {
            if (!ok || !this.root.isConnected) return;
            this.happyUntil = Date.now() + 2400;
            this.sim?.triggerPetReact(reactKind);
            const p = this.sim?.getPlayerPose() ?? { x: 185, y: 260 };
            if (mode === 'ball') {
              this.triggerPlayerGesture('give_toy', 1400);
              this.speakGroupAndBubble(p.x, p.y - 84, 'pet_play', '🎾', 'pet-play');
            } else if (mode === 'chase') {
              this.playLaserChaseAsPlayer();
            } else if (mode === 'hide') {
              // M2 §5.4 / T16：躲猫猫真实双人演出——主角先捂眼倒数，宠物躲好后主角张开手寻找
              this.triggerPlayerGesture('cover_eyes', 1400, () => {
                if (!this.root.isConnected) return;
                this.triggerPlayerGesture('pat', 1200);
                const curP = this.sim?.getPlayerPose() ?? p;
                this.showBubbleAt(curP.x, curP.y - 84, 'Ready or not, here I come!', '数好啦，我来找你咯！', '👀', 'pet-play');
              });
              this.showBubbleAt(p.x, p.y - 84, 'Hide and seek!', '捂住眼睛倒数，躲猫猫开始啦！', '🙈', 'pet-play');
              this.game.speakPrompt('Peek-a-boo!');
            } else {
              this.triggerPlayerGesture('give_toy', 1800);
              this.speakGroupAndBubble(p.x, p.y - 84, 'pet_play', '🧸', 'pet-play');
            }
          });
        };
        if (this.sim) this.sim.summonPetToPlayerFast(startPlay);
        else startPlay();
      },
      equipPetAccessory: (itemId) => {
        this.game.audio.sparkle();
        void this.game.do({ type: 'petAccessory', itemId }).then((ok) => {
          if (!ok || !this.root.isConnected) return;
          const p = this.sim?.getPlayerPose() ?? { x: 185, y: 260 };
          const item = this.game.content.item(itemId);
          this.showBubbleAt(p.x, p.y - 84, item ? `Pretty ${item.en}!` : 'So cute!', item ? `戴上${item.zh}真可爱！` : '真可爱！', '🎀', 'pet-acc');
          this.draw();
        });
      },
      startPetWish: () => {
        this.petWishIdx = 0;
        this.petWishRetried = false;
        this.petWishShowWords = false;
        this.updateWishBanner();
        const available = this.game.content.raw.scenes.petActions.filter((a) =>
          this.game.s.pet.unlockedActions.includes(a.id),
        );
        if (available.length) {
          const line = PET_WISH_LINES[available[0].id];
          if (line) this.game.speakPrompt(line);
        }
      },
      runPlayerAction: (act) => this.executePlayerMenuAction(act),
      moveStyle: moveSession.style,
      toggleSkipStyle: () => this.toggleSkipStyle(),
      runPetQuickAction: (id) => this.executePetQuickAction(id),
      openFullPetDock: (subMode) => this.openFullPetDock(subMode),
      bathFoamActive: this.bathFoam() !== null,
      runPoolAction: (kind) => this.executePoolAction(kind),
      lookInPetHouse: () => this.lookInPetHouse(),
      runSwingAction: (kind) => this.executeSwingAction(kind),
    };
  }

  private executeSinkAction(kind: 'wash_hands' | 'wash_face'): void {
    const obj = BUILT_IN_HOME_OBJECT_MAP.get('bath_sink');
    if (!obj) return;
    const targetRef: SceneEntityRef = { sceneId: 'home', kind: 'builtin', id: obj.id };
    this.sleepBed = null;
    this.charAction = 'stand';
    const sx = obj.seatX ?? obj.x;
    const sy = obj.seatY ?? obj.y;
    const seatFx = kind === 'wash_face' ? 'wash_face' : 'wash';
    this.activeSeat = { id: obj.id, x: sx, y: sy, facing: 'up', kind: 'sink', fx: seatFx };
    this.runtime?.pose.enterSeat({
      targetRef,
      seatKind: 'sink',
      anchor: { x: sx, y: sy },
      exitAnchor: { x: obj.standX, y: obj.standY },
      facing: 'up',
      fx: seatFx,
    });
    this.sim?.setPlayerPose(sx, sy, 'up', { lock: true, exact: true });
    this.sim?.spawnBathBubbles(obj.x, kind === 'wash_face' ? obj.y - 60 : obj.y - 44, kind === 'wash_face' ? 7 : 5);
    this.game.audio.sparkle();
    this.speakGroupAndBubble(obj.x, obj.y - 96, kind, kind === 'wash_face' ? '💦' : '🧼', 'sink');
    this.draw();
    this.refreshOpenObjectMenu();
    this.scope.after(2400, () => {
      if (this.activeSeat?.id === obj.id && this.activeSeat.fx === seatFx && this.root.isConnected) {
        const exitPt = this.runtime?.pose.release() ?? { x: obj.standX, y: obj.standY };
        this.activeSeat = null;
        this.sim?.setPlayerPose(exitPt.x, exitPt.y, 'down', { lock: false });
        this.draw();
        this.refreshOpenObjectMenu();
      }
    });
  }

  private executeTowelWipeFace(): void {
    const obj = BUILT_IN_HOME_OBJECT_MAP.get('bath_towel');
    if (!obj) return;
    this.game.audio.sparkle();
    this.towelWipingUntil = Date.now() + 1800;
    if (this.towelWipeTimer !== null) window.clearTimeout(this.towelWipeTimer);
    this.towelWipeTimer = window.setTimeout(() => {
      this.towelWipeTimer = null;
      this.towelWipingUntil = 0;
      if (this.root.isConnected) this.draw();
    }, 1800);
    const p = this.sim?.getPlayerPose() ?? { x: obj.standX, y: obj.standY };
    this.sim?.spawnBathBubbles(p.x, p.y - 68, 5);
    this.game.speakAction('Wipe my face with a towel!');
    this.showBubbleAt(p.x, Math.max(70, p.y - 90), 'Wipe my face with a towel!', '拿毛巾擦擦脸，真清爽！', '🧴', 'towel-wipe', true, 'Wipe my face with a towel!');
    this.draw();
  }

  private toiletMenu(obj: BuiltInHomeObject): ObjectMenuConfig {
    const seated = this.activeSeat?.id === obj.id;
    const fx = this.activeSeat?.fx;
    return buildToiletMenu({
      targetId: `builtin:${obj.id}`, x: obj.x, y: obj.y, languageMode: this.game.s.settings.languageMode,
      audio: this.game.audio, seated, activity: fx === 'pee' || fx === 'pupu' ? fx : undefined,
      listen: () => this.createMenuHost().speakNounAndBubble(obj.x, obj.y - 82, obj.wordEn, obj.wordZh),
      speak: (group, icon) => this.speakGroupAndBubble(obj.x, obj.y - 154, group, icon, 'toilet'),
      sit: (use, done) => {
        const facing = obj.seatFacing ?? 'down';
        const x = obj.seatX ?? obj.x, y = obj.seatY ?? obj.y;
        this.sleepBed = null;
        this.charAction = 'stand';
        this.activeSeat = { id: obj.id, x, y, facing, kind: 'toilet', fx: use };
        this.runtime?.pose.enterSeat({
          targetRef: { sceneId: 'home', kind: 'builtin', id: obj.id },
          seatKind: 'toilet', anchor: { x, y }, exitAnchor: { x: obj.standX, y: obj.standY }, facing, fx: use,
        });
        this.sim?.setPlayerPose(x, y, facing, { lock: true, exact: true });
        done();
        this.draw();
        this.refreshOpenObjectMenu();
      },
      flush: duration => {
        this.toiletFlushingUntil = Date.now() + duration;
        if (this.activeSeat?.kind === 'toilet') this.activeSeat = { ...this.activeSeat, fx: 'flush' };
        if (this.flushTimer !== null) window.clearTimeout(this.flushTimer);
        this.flushTimer = window.setTimeout(() => {
          this.flushTimer = null;
          this.toiletFlushingUntil = 0;
          if (this.activeSeat?.kind === 'toilet' && this.activeSeat.fx === 'flush') this.activeSeat = { ...this.activeSeat, fx: undefined };
          if (this.root.isConnected) this.draw();
        }, duration);
        this.sim?.spawnBathBubbles(obj.x, obj.y - 94, 5);
        this.draw();
        this.refreshOpenObjectMenu();
      },
      stand: () => {
        const exit = this.runtime?.pose.release() ?? { x: obj.standX, y: obj.standY };
        this.activeSeat = null;
        this.sim?.setPlayerPose(exit.x, exit.y, 'down', { lock: false });
        this.objectMenu?.close(true);
        this.draw();
      },
    });
  }

  private executeBathtubAction(kind: 'toggle_bath' | 'add_bubbles' | 'toggle_water'): void {
    const obj = BUILT_IN_HOME_OBJECT_MAP.get('bath_tub');
    if (!obj) return;
    const targetRef: SceneEntityRef = { sceneId: 'home', kind: 'builtin', id: obj.id };
    if (kind === 'toggle_water') {
      if (this.bathtubWaterOn) {
        this.stopBathtubWater(true);
        this.speakGroupAndBubble(obj.x, obj.y - 92, 'bath_water_off', '🚿', 'bath');
      } else {
        this.startBathtubWater();
        this.speakGroupAndBubble(obj.x, obj.y - 92, 'bath_water_on', '🚰', 'bath');
      }
      this.draw();
      this.refreshOpenObjectMenu();
      return;
    }
    if (kind === 'add_bubbles') {
      // 泡沫回到满格并重新起泡，同时从缸里飘出一串可以戳破的彩虹泡泡
      this.addBathFoam();
      this.speakGroupAndBubble(obj.x, obj.y - 92, 'bubbles_on', '🧼', 'bath');
      this.draw();
      this.sim?.spawnBathBubbles(obj.x, obj.y - 36, 9);
      this.refreshOpenObjectMenu();
      return;
    }
    const alreadyIn = this.activeSeat?.id === obj.id;
    this.sleepBed = null;
    if (alreadyIn) {
      const exitPt = this.runtime?.pose.release() ?? { x: obj.standX, y: obj.standY };
      this.activeSeat = null;
      this.charAction = 'stand';
      this.sim?.setPlayerPose(exitPt.x, exitPt.y, 'down', { lock: false });
      this.speakGroupAndBubble(obj.x, obj.y - 84, 'bath_end', '✨', 'bath');
      // 出浴：泡沫留在缸里，5 秒内逐渐消散（Doc 38 M2 §5.5）
      this.fadeBathFoamNow();
      this.draw();
      this.sim?.spawnBathBubbles(obj.x, obj.y - 44, 5);
    } else {
      const sx = obj.seatX ?? obj.x;
      const sy = obj.seatY ?? obj.y;
      this.activeSeat = { id: obj.id, x: sx, y: sy, facing: 'down', kind: 'bathtub', fx: 'bath' };
      this.charAction = 'stand';
      this.runtime?.pose.enterSeat({
        targetRef,
        seatKind: 'bathtub',
        anchor: { x: sx, y: sy },
        exitAnchor: { x: obj.standX, y: obj.standY },
        facing: 'down',
        fx: 'bath',
      });
      this.sim?.setPlayerPose(sx, sy, 'down', { lock: true, exact: true });
      this.addBathFoam();
      this.speakGroupAndBubble(obj.x, obj.y - 92, 'bath', '🛁', 'bath');
      this.draw();
      this.sim?.spawnBathBubbles(obj.x, obj.y - 36, 8);
    }
    this.refreshOpenObjectMenu();
  }

  /**
   * 50 号 §4：泳池下水 / 上岸 / 泼水。
   * - 下水：换成泳装、只露上半身，0.6 秒从池边滑进水里；之后点水面可以游过去（60 u/s，只在水面范围内）；
   * - 上岸：0.6 秒滑回池边，落地后解除锁定；水里不落脚印。
   */
  private executePoolAction(kind: 'get_in' | 'get_out' | 'splash'): void {
    const obj = BUILT_IN_HOME_OBJECT_MAP.get('garden_pool');
    if (!obj) return;
    const targetRef: SceneEntityRef = { sceneId: 'home', kind: 'builtin', id: obj.id };
    const outside = { x: obj.standX, y: obj.standY };
    const inside = { x: obj.seatX ?? obj.x, y: GARDEN.pool.waterMaxY - 4 };
    this.sleepBed = null;
    // 入水 / 出水各分前后两半：前一半一种姿态滑到池沿，后一半换另一种姿态滑到位（中间重画一次换姿态）
    const half = POOL_ENTER_MS / 2;
    const edge = { x: inside.x, y: GARDEN_POOL_FRONT_SORT_Y - 2 };
    const enterWater = (): void => {
      this.activeSeat = { id: obj.id, x: edge.x, y: edge.y, facing: 'up', kind: 'pool', fx: 'swim' };
      this.charAction = 'stand';
      this.runtime?.pose.enterSeat({ targetRef, seatKind: 'pool', anchor: edge, exitAnchor: outside, facing: 'up', fx: 'swim' });
      this.sim?.slideLockedPlayerTo(edge, 'up');
      this.draw();
    };
    const leaveWater = (): void => {
      this.runtime?.pose.release();
      this.activeSeat = null;
      this.charAction = 'stand';
      this.sim?.slideLockedPlayerTo(edge, 'down');
      this.draw();
    };
    if (kind === 'get_in') {
      if (this.activeSeat?.id === obj.id) return;
      const start = this.sim?.getPlayerPose() ?? outside;
      if (this.sim) this.sim.playerInPool = true;
      this.speakGroupAndBubble(obj.x, obj.y - 92, 'pool', '🏊', 'pool');
      this.tweenPlayer({ x: start.x, y: start.y }, edge, 'up', half, () => {
        enterWater();
        this.tweenPlayer(edge, inside, 'up', half, () => this.sim?.spawnWaterSplash(inside.x, inside.y - 2, 6), true);
      });
    } else if (kind === 'get_out') {
      if (this.activeSeat?.id !== obj.id) return;
      const from = this.sim?.getPlayerPose() ?? inside;
      this.speakGroupAndBubble(obj.x, obj.y - 92, 'pool_end', '🌞', 'pool');
      this.tweenPlayer({ x: from.x, y: from.y }, edge, 'down', half, () => {
        leaveWater();
        this.tweenPlayer(edge, outside, 'down', half, () => {
          if (this.sim) {
            this.sim.playerInPool = false;
            // 57 号 §4-4：上岸的落点解析到最近且可达的合法脚点（泳池按真实池沿是障碍，离池沿不足一个身位的点会被挪到一个身位外）
            this.sim.setPlayerPose(outside.x, outside.y, 'down', { lock: false });
          }
          this.draw();
        });
      }, true);
    } else {
      const at = this.sim?.getPlayerPose() ?? inside;
      this.speakGroupAndBubble(obj.x, obj.y - 92, 'splash', '💧', 'pool');
      this.sim?.spawnWaterSplash(at.x, at.y - 2, 8);
    }
    this.refreshOpenObjectMenu();
  }

  /**
   * 把锁定的主角在 ms 毫秒里从 from 平滑挪到 to（泳池入水 / 上岸 / 游动用：不走寻路；换了一段，旧的就不许再动）。
   * swim：这一段是泳姿，座位的锚点跟着走（之后重画也画在游到的地方）。
   */
  private tweenPlayer(from: { x: number; y: number }, to: { x: number; y: number }, facing: FacingDir, ms: number, done: () => void, swim = false): void {
    const token = ++this.poolTween;
    const steps = Math.max(1, Math.round(ms / 40));
    const step = (i: number): void => {
      if (!this.root.isConnected || token !== this.poolTween) return;
      const p = Math.min(1, i / steps);
      const e = 1 - (1 - p) * (1 - p);
      const at = { x: from.x + (to.x - from.x) * e, y: from.y + (to.y - from.y) * e };
      this.sim?.slideLockedPlayerTo(at, facing);
      if (swim && this.activeSeat) {
        this.activeSeat = { ...this.activeSeat, x: at.x, y: at.y };
        this.runtime?.pose.moveAnchor(at);
      }
      if (i < steps) this.scope.after(40, () => step(i + 1));
      else done();
    };
    step(0);
  }

  /** 院子秋千：坐上来（GSAP 轻摆）/ 荡高一点 / 下来 */
  private ensureSwingMotion(): ReturnType<typeof createSwingMotion> {
    if (!this.swingMotion) {
      this.swingMotion = createSwingMotion(this.root, this.scope, (deg) => this.applySwingAngle(deg));
    }
    return this.swingMotion;
  }

  private applySwingAngle(deg: number): void {
    const s = GARDEN.swing;
    const pendulum = this.canvas?.querySelector<SVGGElement>('[data-swing-pendulum]');
    if (pendulum) {
      pendulum.setAttribute('transform', `translate(0 ${s.pivotY - s.y}) rotate(${deg.toFixed(2)})`);
    }
    if (this.activeSeat?.id === 'garden_swing') {
      const player = this.canvas?.querySelector<SVGGElement>('[data-entity="player"]');
      if (player) {
        const rad = (deg * Math.PI) / 180;
        const ropeLen = s.seatY - s.pivotY;
        const px = s.x - Math.sin(rad) * ropeLen;
        const py = s.pivotY + Math.cos(rad) * ropeLen;
        player.setAttribute('transform', `translate(${px.toFixed(1)} ${py.toFixed(1)}) rotate(${(deg * 0.45).toFixed(2)})`);
      }
    }
  }

  private executeSwingAction(kind: 'sit' | 'push' | 'get_off'): void {
    const obj = BUILT_IN_HOME_OBJECT_MAP.get('garden_swing');
    if (!obj) return;
    const targetRef: SceneEntityRef = { sceneId: 'home', kind: 'builtin', id: obj.id };
    if (kind === 'get_off') {
      this.swingMotion?.stop();
      const exitPt = this.runtime?.pose.release() ?? { x: obj.standX, y: obj.standY };
      this.activeSeat = null;
      this.charAction = 'stand';
      this.sim?.setPlayerPose(exitPt.x, exitPt.y, 'down', { lock: false });
      this.game.audio.pop();
      this.speakGroupAndBubble(obj.x, obj.y - 92, 'stand', '😊', 'swing');
      this.draw();
      this.refreshOpenObjectMenu();
      return;
    }
    if (kind === 'push') {
      if (this.activeSeat?.id !== obj.id) return;
      this.ensureSwingMotion().pushHigher();
      this.game.audio.sparkle();
      this.showBubbleAt(obj.x, Math.max(70, obj.y - 102), 'Higher! Whee!', '荡高一点！哇！', '🌬️', 'swing-push', true, 'Higher! Whee!');
      this.speakThrottled('Higher! Whee!');
      return;
    }
    if (this.activeSeat?.id === obj.id) return;
    this.sleepBed = null;
    const pose = resolveChairSeatPose({
      chairFacing: obj.seatFacing ?? 'down',
      seatX: obj.seatX ?? obj.x,
      seatY: obj.seatY ?? obj.y,
      chairSortY: obj.sortY,
      seatKind: 'chair',
    });
    this.activeSeat = { id: obj.id, x: pose.x, y: pose.y, facing: pose.facing, kind: 'chair', sortY: pose.sortY };
    this.charAction = 'stand';
    this.runtime?.pose.enterSeat({
      targetRef,
      seatKind: 'chair',
      anchor: { x: pose.x, y: pose.y },
      exitAnchor: { x: obj.standX, y: obj.standY },
      facing: pose.facing,
      sortY: pose.sortY,
    });
    this.sim?.setPlayerPose(pose.x, pose.y, pose.facing, { lock: true, exact: true });
    this.game.audio.pop();
    this.draw();
    this.ensureSwingMotion().start(11);
    this.speakGroupAndBubble(obj.x, Math.max(70, obj.y - 102), 'swing', '🌸', 'swing-sit');
    this.refreshOpenObjectMenu();
  }

  /** 50 号 §4：在宠物小屋门口看看里面（小伙伴在不在） */
  private lookInPetHouse(): void {
    const obj = BUILT_IN_HOME_OBJECT_MAP.get('garden_pet_house');
    if (!obj) return;
    const action = this.sim?.getPetAction();
    const inside = action?.surfaceId === 'builtin:garden_pet_house#inside';
    this.speakGroupAndBubble(obj.x, obj.y - 78, inside ? 'pet_house_in' : 'pet_house_empty', inside ? '🐾' : '🏡', 'garden');
  }

  private startBathtubWater(): void {
    if (this.bathtubWaterLevel >= 0.99) this.bathtubWaterLevel = 0.25;
    this.bathtubWaterOn = true;
    this.game.audio.startWaterLoop('bathtub');
    if (this.bathtubFillTimer !== null) window.clearInterval(this.bathtubFillTimer);
    this.bathtubFillTimer = window.setInterval(() => {
      if (!this.root.isConnected || !this.bathtubWaterOn) {
        this.stopBathtubWater(false);
        return;
      }
      this.bathtubWaterLevel = Math.min(1, this.bathtubWaterLevel + 0.08);
      if (this.bathtubWaterLevel >= 1) {
        this.stopBathtubWater(true);
        const obj = BUILT_IN_HOME_OBJECT_MAP.get('bath_tub');
        if (obj) {
          this.showBubbleAt(obj.x, obj.y - 92, 'The bath is ready!', '浴缸水放满啦，自动关水咯～', '🛁', 'bath');
        }
      }
      this.draw();
      this.refreshOpenObjectMenu();
    }, 360);
  }

  private stopBathtubWater(withClick: boolean): void {
    this.bathtubWaterOn = false;
    if (this.bathtubFillTimer !== null) {
      window.clearInterval(this.bathtubFillTimer);
      this.bathtubFillTimer = null;
    }
    this.game.audio.stopWaterLoop('bathtub');
    if (withClick) this.game.audio.click();
  }

  /** 当前浴缸泡沫的状态（没有泡沫或已经散尽时为 null） */
  private bathFoam(): BathFoamView | null {
    return bathFoamView({ addedAt: this.bathFoamAddedAt, fadeAt: this.bathFoamFadeAt }, Date.now());
  }

  /** 加泡泡：泡沫回到满格并重新起泡。泡澡期间一直保持；不在浴缸里时停留 5 秒后开始消散 */
  private addBathFoam(): void {
    this.bathFoamAddedAt = Date.now();
    this.bathFoamFadeAt = 0;
    this.game.audio.sparkle();
    this.armBathFoamTimer();
  }

  /** 出浴：留在缸里的泡沫在 5 秒内逐渐消散（没有泡沫或还在泡澡时不做任何事） */
  private fadeBathFoamNow(): void {
    if (!this.bathFoamAddedAt || this.activeSeat?.kind === 'bathtub') return;
    if (!this.bathFoamFadeAt) this.bathFoamFadeAt = Date.now();
    this.armBathFoamTimer();
  }

  /** 推进泡沫时间线：到点开始消散并重绘；消散结束后清空并重绘。泡澡中不计时 */
  private armBathFoamTimer(): void {
    if (this.bathFoamTimer !== null) window.clearTimeout(this.bathFoamTimer);
    this.bathFoamTimer = null;
    const foam = this.bathFoam();
    if (!foam || this.activeSeat?.kind === 'bathtub') return;
    this.bathFoamTimer = window.setTimeout(() => {
      this.bathFoamTimer = null;
      const now = this.bathFoam();
      if (!now) {
        // 定时器被系统推迟，泡沫在等待期间已经散尽：直接清空
        this.bathFoamAddedAt = 0;
        this.bathFoamFadeAt = 0;
      } else if (now.fading) {
        this.bathFoamAddedAt = 0;
        this.bathFoamFadeAt = 0;
      } else {
        this.bathFoamFadeAt = Date.now();
        this.armBathFoamTimer();
      }
      if (this.root.isConnected) this.draw();
    }, Math.max(16, foam.remainingMs));
  }

  private triggerPetBathBubbles(durationMs = 5000): void {
    this.petBathBubblesUntil = Date.now() + durationMs;
    if (this.petBubbleTimer !== null) window.clearTimeout(this.petBubbleTimer);
    this.petBubbleTimer = window.setTimeout(() => {
      this.petBubbleTimer = null;
      this.petBathBubblesUntil = 0;
      if (this.activePetAction === 'wash') {
        this.activePetAction = undefined;
      }
      if (this.root.isConnected) {
        this.draw();
        this.refreshOpenObjectMenu();
      }
    }, durationMs);
  }

  private triggerPlayerGesture(gesture: ActorGesture, durationMs = 1800, onEnd?: () => void): void {
    this.charGesture = gesture;
    if (this.gestureTimer !== null) window.clearTimeout(this.gestureTimer);
    // 手势都画在正面视图里：主角先转成正面对着镜头；小伙伴在左边时正面镜像，伸出的手指向它
    const petPose = this.sim?.getPetPose();
    if (petPose) this.sim?.facePlayerFront(petPose.x);
    this.draw();
    this.gestureTimer = window.setTimeout(() => {
      this.gestureTimer = null;
      this.charGesture = 'none';
      if (this.root.isConnected) this.draw();
      onEnd?.();
    }, durationMs);
  }

  /** 提前结束当前手势（追光点被小伙伴追完时主角放下激光笔） */
  private endPlayerGesture(): void {
    if (this.gestureTimer !== null) window.clearTimeout(this.gestureTimer);
    this.gestureTimer = null;
    this.charGesture = 'none';
    if (this.root.isConnected) this.draw();
  }

  /** 追光点的主角一侧：举着激光笔保持到追逐结束，笔尖到光点之间画一道光束（和小伙伴的追逐同一时长） */
  private playLaserChaseAsPlayer(): void {
    const p = this.sim?.getPlayerPose() ?? { x: 185, y: 260 };
    this.showBubbleAt(p.x, p.y - 84, 'Catch the light!', '快追小红点！点地板可以移动它哦', '🔴', 'pet-play');
    this.game.speakPrompt('Catch the light!');
    this.triggerPlayerGesture('laser_point', 5600);
  }

  private clearM2Timers(): void {
    if (this.flushTimer !== null) {
      window.clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.bathtubFillTimer !== null) {
      window.clearInterval(this.bathtubFillTimer);
      this.bathtubFillTimer = null;
    }
    if (this.bathFoamTimer !== null) {
      window.clearTimeout(this.bathFoamTimer);
      this.bathFoamTimer = null;
    }
    if (this.petBubbleTimer !== null) {
      window.clearTimeout(this.petBubbleTimer);
      this.petBubbleTimer = null;
    }
    if (this.petBathFallbackTimer !== null) {
      window.clearTimeout(this.petBathFallbackTimer);
      this.petBathFallbackTimer = null;
    }
    if (this.gestureTimer !== null) {
      window.clearTimeout(this.gestureTimer);
      this.gestureTimer = null;
    }
  }

  private executePlayerMenuAction(act: RoomCharacterAction | 'call_pet' | 'stand_up'): void {
    const pos = this.sim?.getPlayerPose() ?? { x: 185, y: 260 };
    if (act === 'stand_up') {
      this.game.audio.click();
      this.wakePlayerIfNeeded();
      this.speakGroupAndBubble(pos.x, pos.y - 84, 'stand', '😊', 'player');
      this.refreshOpenObjectMenu();
      return;
    }
    if (act === 'call_pet') {
      this.game.audio.petCall(this.game.s.pet.kind);
      this.sim?.setPetDockOpen(false);
      this.sim?.callPetToPlayer();
      this.speakGroupAndBubble(pos.x, pos.y - 84, 'call_pet', '🐾', 'player');
      return;
    }
    this.wakePlayerIfNeeded();
    this.charAction = this.charAction === act && (act === 'sit_floor' || act === 'lie_floor') ? 'stand' : act;
    if (this.charAction === 'sing') {
      const title = this.game.audio.playRandomNurserySong(() => {
        if (this.charAction === 'sing') {
          this.charAction = 'stand';
          this.draw();
        }
      });
      this.showBubbleAt(pos.x, pos.y - 84, title, '唱歌啦！', '🎵', 'player', false);
      this.voiceQueue?.speakActionGroup('sing');
    } else {
      this.game.audio.stopSong();
      if (this.charAction === 'dance') this.game.audio.sparkle();
      else this.game.audio.click();
      const groupId = this.charAction === 'stand' ? 'stand' : this.charAction;
      const ico = CHAR_INFO.find((c) => c.id === this.charAction)?.icon ?? (this.charAction === 'sit_floor' ? '🧘' : this.charAction === 'lie_floor' ? '🌙' : '😊');
      this.speakGroupAndBubble(pos.x, pos.y - 84, groupId, ico, 'player');
    }
    this.draw();
    this.refreshOpenObjectMenu();
  }

  /**
   * 49 号 §3.1：人物动作菜单里的 Skip——切换移动风格（会话级，换场景还在；换角色 / 重新登录回 normal）。
   * 它不是原地动作：站着不动时画面不变，下一次点地面才看得出是走还是蹦。
   */
  private toggleSkipStyle(): void {
    const on = moveSession.style !== 'skip';
    moveSession.style = on ? 'skip' : 'normal';
    this.game.audio.click();
    const pos = this.sim?.getPlayerPose() ?? { x: 185, y: 260 };
    const en = on ? 'Skip' : 'Walk';
    this.showBubbleAt(pos.x, pos.y - 84, en, on ? '蹦跳着走～' : '好好走路～', on ? '🐇' : '🚶', 'player', true, en);
    // 和点地面的步态英语共用一句、共用节流
    speakGait(on ? 'skip' : 'walk', false);
    this.refreshOpenObjectMenu();
  }

  private executePetQuickAction(id: PetActionId): void {
    if (this.petActionBusy) return;
    this.petActionBusy = true;
    const gestureMap: Partial<Record<PetActionId, ActorGesture>> = {
      feed: 'give_toy',
      pet: 'pat',
      brush: 'brush',
      wash: 'bath_scrub',
    };
    const exec = () => {
      void this.game.do({ type: 'petAction', action: id }).then((ok) => {
        this.petActionBusy = false;
        if (!ok || !this.root.isConnected) return;
        const nowSleeping = this.game.s.pet.sleeping;
        this.happyUntil = Date.now() + 2000;
        this.activePetAction = id === 'sleep' ? undefined : id;
        this.game.audio.pop();
        this.sim?.syncRoom(this.defs, this.room.furniture, nowSleeping);
        const pose = this.sim?.getPetPose() ?? { x: 200, y: 260 };
        // M2 §5.4 / T16：主角同步面向宠物并播放对应双人手势（抚摸/梳毛/搓澡/喂食）
        const gesture = gestureMap[id];
        if (gesture) {
          this.triggerPlayerGesture(gesture, id === 'wash' ? 2400 : 1800);
        }
        // M2 §5.5 / T17：宠物洗澡泡泡 5 秒后自动消散，且设置兜底定时保证 activePetAction 必归零
        if (id === 'wash') {
          this.triggerPetBathBubbles(5000);
          this.sim?.spawnBathBubbles(pose.x, pose.y - 26, 7);
          if (this.petBathFallbackTimer !== null) window.clearTimeout(this.petBathFallbackTimer);
          this.petBathFallbackTimer = window.setTimeout(() => {
            this.petBathFallbackTimer = null;
            if (this.activePetAction === 'wash') {
              this.activePetAction = undefined;
              if (this.root.isConnected) {
                this.draw();
                this.refreshOpenObjectMenu();
              }
            }
          }, 5050);
        } else if (this.activePetAction === id) {
          this.scope.after(2400, () => {
            if (this.activePetAction === id) {
              this.activePetAction = undefined;
              if (this.root.isConnected) this.refreshOpenObjectMenu();
            }
          });
        }
        const groupMap: Record<PetActionId, string> = {
          feed: 'pet_feed',
          pet: 'pet_pat',
          play: 'pet_play',
          brush: 'pet_brush',
          wash: 'pet_bath',
          sleep: nowSleeping ? 'pet_sleep' : 'pet_wake',
        };
        this.sim?.triggerPetReact(id === 'sleep' && !nowSleeping ? 'greet' : id);
        if (id === 'feed') {
          const snackMap: Record<string, { icon: string; en: string; zh: string }> = {
            cat: { icon: '🐟', en: 'Yummy fish treat!', zh: '给小猫吃小鱼干啦！' },
            dog: { icon: '🦴', en: 'Yummy bone treat!', zh: '给小狗吃香香骨头啦！' },
            rabbit: { icon: '🥕', en: 'Crunchy carrot!', zh: '给小兔吃脆脆胡萝卜啦！' },
            duck: { icon: '🌽', en: 'Sweet corn treat!', zh: '给小鸭吃甜甜玉米啦！' },
          };
          const snack = snackMap[this.game.s.pet.kind] ?? { icon: '🍓', en: 'Yummy treat!', zh: '吃点小零食～' };
          this.showBubbleAt(pose.x, pose.y - 50, snack.en, snack.zh, snack.icon, 'pet-care', true, snack.en);
          this.voiceQueue?.speakActionGroup('pet_feed');
        } else {
          this.speakGroupAndBubble(pose.x, pose.y - 50, groupMap[id], id === 'sleep' && !nowSleeping ? '☀️' : PET_ICONS[id], 'pet-care');
        }
        this.draw();
        this.refreshOpenObjectMenu();
      });
    };
    if (this.sim && !(id === 'sleep' && this.game.s.pet.sleeping)) {
      this.sim.summonPetToPlayerFast(exec);
    } else {
      exec();
    }
  }

  private openKitchenFromHome(entry: 'fridge' | 'stove' | 'dining'): void {
    void this.kitchenHost?.open(entry);
  }

  private attachMealResidents(runtime: SceneRuntime, sim: RoomSimulation): void {
    const mapId = 'home';
    const meals = this.mealVisits = bindMealVisits(this.game, this.scope, {
      hostPosition: () => sim.getPlayerPose(),
      hostChair: () => this.activeSeat?.id,
      registry: () => sim.entityGeometry,
      onMoment: (id, moment) => {
        const guest = this.homeNpcs?.viewOf(id);
        if (!guest || !runtime.isWorldPointOnScreen(guest.x, 0, guest.y)) return;
        const goodbye = STREET_DIALOGUE.farewell;
        const line = moment === 'eating'
          ? { id: 'ext-thank-you-yummy', en: 'Thank you! Yummy!', zh: '谢谢你！真好吃！' }
          : this.voiceQueue?.rotator.nextVariant('street:' + goodbye.id, goodbye.variants.map(p => p.first)) ?? goodbye.variants[0].first;
        this.showBubbleAt(guest.x, guest.y - 96, line.en, line.zh, moment === 'eating' ? '🥄' : '👋', 'meal-guest');
        this.voiceQueue?.speakWhenIdle(line, () => {});
      },
    });
    const layer = new SceneNpcLayer({
      renderer: sim.npcRenderPorts.renderer,
      diagnostics: runtime.diagnostics,
      mapId,
      content: this.game.content,
      actorProfile: HOME_INDOOR_PROFILE,
      playerPos: () => sim.getPlayerPose(),
      motionOn,
      seatTaken: meals.seatTaken,
      seatContact: meals.seatContact,
      attrsFor: meals.attrsFor,
      footsteps: {
        layer: () => sim.npcRenderPorts.footprints,
        visible: (x, y) => runtime.isWorldPointOnScreen(x, 64, y),
      },
      resolveResidentLook: (id, time) => resolveEffectiveNpcLook(this.game.content, id, this.game.hasProfile ? this.game.s : null, time),
      onTap: id => {
        if (seatedMealGuest(this.game)?.npcId === id) this.interactBuiltIn('dining');
      },
    });
    this.homeNpcs = layer;
    let layout = sim.layoutGrid;
    let entities = sim.entityGeometry;
    registerVenueNpcCollision(mapId, entities, layout);
    this.scope.own(() => {
      layer.dispose();
      unregisterVenueNpcCollision(mapId);
      this.homeNpcs = null;
      this.mealVisits = null;
    });
    this.scope.own(runtime.onTick(dtMs => {
      if (layout !== sim.layoutGrid || entities !== sim.entityGeometry) {
        layout = sim.layoutGrid;
        entities = sim.entityGeometry;
        registerVenueNpcCollision(mapId, entities, layout);
      }
      layer.sync(worldClock.now(), dtMs);
      meals.tick(dtMs);
    }));
  }

  private openDiningKitchenStage(): void {
    void import('./diningStage').then(({ openDiningStage }) => {
      if (!this.root.isConnected || !this.runtime) return;
      openDiningStage(this.game, this.scope, {
        sitAtTable: onSeated => this.sitAtDiningTable(onSeated),
        bringPet: onReady => { this.sim?.summonPetToPlayerFast(onReady); },
        onPetFed: () => {
          this.happyUntil = Date.now() + 2600;
          this.sim?.triggerPetReact('feed');
          this.draw();
        },
        onTick: tick => this.runtime?.onTick(tick) ?? (() => undefined),
      });
    });
  }

  private sitAtDiningTable(onSeated: () => void): boolean {
    const sim = this.sim;
    if (!sim || !this.runtime || !this.root.isConnected) return false;
    const chair = chooseChair(HOME_DINING_SEATS, sim.entityGeometry, sim.getPlayerPose(), 'sit', c =>
      !this.mealVisits?.reserved(c.owner)
      && (this.activeSeat?.id === c.owner || !!sim.findBestReachableAnchor([c.approach])));
    if (!chair) return false;
    const ref: SceneEntityRef = { sceneId: 'home', kind: 'builtin', id: chair.owner };
    const { approach: stand, seat } = chair;
    const { facing } = seat;
    if (this.activeSeat?.id === chair.owner) {
      onSeated();
      return true;
    }
    this.approachAndPerform(ref, stand, seat.x, 'sit_chair', () => {
      if (!this.chairAvailable(chair.owner)) return;
      const obj = BUILT_IN_HOME_OBJECT_MAP.get(chair.owner);
      const pose = resolveChairSeatPose({
        chairFacing: facing, seatX: seat.x, seatY: seat.y,
        chairSortY: obj?.sortY ?? seat.y, seatKind: 'chair',
      });
      this.activeSeat = { id: chair.owner, x: pose.x, y: pose.y, facing: pose.facing, kind: 'chair', sortY: pose.sortY };
      this.charAction = 'stand';
      this.runtime?.pose.enterSeat({
        targetRef: ref, seatKind: 'chair', anchor: { x: pose.x, y: pose.y }, exitAnchor: stand, facing: pose.facing, sortY: pose.sortY,
      });
      sim.setPlayerPose(pose.x, pose.y, pose.facing, { lock: true, exact: true });
      this.draw();
      onSeated();
    });
    return true;
  }

  /** Recheck after walking too. A guest may reserve the chair while the host is approaching. */
  private chairAvailable(owner: string): boolean {
    const seat = HOME_DINING_SEATS.find(c => c.owner === owner);
    if (!seat) return true;
    if (this.mealVisits?.reserved(owner)) {
      toast(bilingual('This chair is taken.', '这把椅子有客人坐了。', this.game.s.settings.languageMode), 'info');
      return false;
    }
    if (this.sim && !chairIsCurrent(this.sim.entityGeometry, seat)) {
      toast(bilingual('This seat has moved.', '这把椅子挪走了。', this.game.s.settings.languageMode), 'info');
      return false;
    }
    return true;
  }

  /** 点玩具箱或左下角玩具筐 → 打开横屏 2×2 益智小游戏角 */
  private openToyBoxDock(): void {
    this.envOpen = false;
    this.renderEnvPopover();
    this.closeAllDocks();
    openMiniGamesHub(this.game);
  }

  private photoEmptyAction(): ActionDockItem {
    const play = this.game.play;
    if (play?.albumState === 'notLoaded') void play.loadAlbum();
    if (play?.albumState !== 'ready') return {
      id: 'load-photo', icon: '🖼️', en: play?.albumState === 'failed' ? 'Retry' : 'Loading…',
      zh: play?.albumState === 'failed' ? '联网后重试' : '正在查看', onClick: () => { void play?.loadAlbum(); },
    };
    return { id: 'go-photo', icon: '📸', en: 'Take a Photo', zh: '去拍美照', variant: 'pink',
      onClick: () => toast(this.label('Take photos at Starry Fashion House.', '去星光时尚馆的摄影棚拍照吧。'), 'info') };
  }

  /** 点相片墙 → 顶部展示相册最新 3 张真实照片 */
  private openPhotoWallDock(): void {
    if (!this.dock) return;
    this.activeDockKind = 'photos';
    const photos = [...this.game.s.album].slice(-3).reverse();
    const items: ActionDockItem[] = photos.length
      ? photos.map((photo, i) => ({
          id: `photo-${photo.photoId}`,
          icon: '🖼️',
          en: `Photo ${i + 1}`,
          zh: photo.subjectName || `照片 ${i + 1}`,
          onClick: () => {
            const box = h('div', { class: 'photo-wall-zoom' });
            box.innerHTML = photoPreview(this.game, photo);
            openModal({
              title: photo.subjectName || '我的照片',
              content: box,
              actions: [{ label: this.label('Done', '好看！'), variant: 'pink' }],
            });
          },
        }))
      : [this.photoEmptyAction()];

    this.dock.open({
      id: 'photos',
      titleEn: 'Photo Wall',
      titleZh: '照片展示墙',
      avatar: h('span', { style: { fontSize: '24px' } }, '🖼️'),
      items,
      languageMode: this.game.s.settings.languageMode,
      onClose: () => {
        this.activeDockKind = null;
        this.layoutHandle?.measure();
      },
    });
    this.layoutHandle?.measure();
  }

  /**
   * 43 号 H08：点某一个相框 → 从相册里已有的游戏照片中挑一张挂上去，或把挂着的照片取下来。
   * 不拍照、不生成图片；照片只在相册里有一份，相框记的是引用。
   */
  private openPhotoFramePicker(p: PlacedFurniture, frame: number): void {
    if (!this.dock) return;
    const game = this.game;
    const def = this.defs.get(p.furnitureId);
    if (!def) return;
    const current = photoWallFramesOf(this.room, p.instanceId)[frame] ?? null;
    const photos = [...game.s.album].reverse();
    this.photoFramePicker = { instanceId: p.instanceId, frame };
    this.activeDockKind = 'photos';
    const hang = (photoId: string | null) => {
      void game.do({ type: 'setPhotoFrame', room: this.roomId, instanceId: p.instanceId, frame, photoId }).then((ok) => {
        if (!ok || !this.root.isConnected) return;
        game.audio.sparkle();
        this.photoFramePicker = null;
        this.closeAllDocks();
        const out = this.voiceQueue?.speakActionGroup('view_photo');
        this.showFurnitureBubble(p, def, out?.en ?? "Let's look at our photos.", out?.zh ?? '我们一起看看照片吧。', '🖼️');
        this.draw();
      });
    };
    const thumb = (photo: AlbumRecord) => {
      const span = h('span', { class: 'photo-frame-thumb', 'aria-hidden': 'true' });
      // 相册快照进存档前已经过 isSafeSvg 校验（没有脚本、事件和外链）
      span.innerHTML = photoPreview(game, photo);
      return span;
    };
    const strip = h(
      'div',
      { class: 'photo-frame-strip', 'data-photo-frame-picker': String(frame), role: 'group', 'aria-label': `相框 ${frame + 1} / Photo frame ${frame + 1}` },
      ...photos.map((photo) =>
        h(
          'button',
          {
            type: 'button',
            class: `photo-frame-option${photo.photoId === current ? ' is-active' : ''}`,
            'aria-pressed': photo.photoId === current ? 'true' : 'false',
            'aria-label': `挂上这张照片：${photo.subjectName || '我的照片'}`,
            onclick: () => hang(photo.photoId),
          },
          thumb(photo),
        ),
      ),
      game.play?.albumCursor ? h('button', { type: 'button', class: 'photo-frame-option',
        onclick: () => { void game.play?.loadAlbum(true); } }, this.label('More photos', '更多照片')) : null,
      current
        ? h(
            'button',
            { type: 'button', class: 'photo-frame-option is-take-down', 'aria-label': '取下相框里的照片', onclick: () => hang(null) },
            h('span', { class: 'photo-frame-thumb is-blank', 'aria-hidden': 'true' }, '＋'),
            this.label('Take Down', '取下'),
          )
        : null,
    );
    this.dock.open({
      id: 'photos',
      titleEn: `Photo Frame ${frame + 1}`,
      titleZh: `相框 ${frame + 1}`,
      avatar: h('span', { style: { fontSize: '24px' } }, '🖼️'),
      items: photos.length
        ? []
        : [this.photoEmptyAction()],
      subStrip: photos.length
        ? {
            backEn: 'Photo Wall',
            backZh: '返回照片墙',
            onBack: () => {
              this.photoFramePicker = null;
              this.openPhotoWallDock();
            },
            content: strip,
          }
        : null,
      languageMode: game.s.settings.languageMode,
      onClose: () => {
        this.photoFramePicker = null;
        this.activeDockKind = null;
        this.layoutHandle?.measure();
      },
    });
    this.layoutHandle?.measure();
  }

  // ───────────────────── 指针与键盘事件 ─────────────────────

  private attachSvg(svg: SVGSVGElement): void {
    this.drawOffs.forEach((off) => off());
    this.drawOffs = [
      on(svg, 'click', (e) => this.onClick(e)),
      on(svg, 'pointerdown', (e) => this.onDown(e, svg)),
      on(svg, 'pointermove', (e) => this.onMove(e, svg)),
      on(svg, 'pointerup', (e) => this.onUp(e)),
      (() => {
        const onWinUp = (e: PointerEvent) => {
          if (this.hasActivePlayGesture() || this.drag) this.onUp(e);
        };
        window.addEventListener('pointerup', onWinUp);
        return () => window.removeEventListener('pointerup', onWinUp);
      })(),
      on(svg, 'pointercancel', () => this.cancelDrag()),
      on(svg, 'touchmove', (e) => {
        if (this.drag || this.carry || this.handHold || this.itemDrag || this.garmentDrag || this.curtainDrag || this.quiltDrag || this.camPan) {
          e.preventDefault();
        }
      }, { passive: false }),
      on(svg, 'keydown', (e) => this.onKey(e)),
    ];
  }

  /** 鼠标悬停到任意带英文词条的家具/设施上时，弹出绘本英文词卡并轻声朗读（带冷却防刷屏） */
  private onHoverWord(e: PointerEvent): void {
    // Removing a menu or moving the camera fires pointerover even when the mouse never moved.
    if (e.pointerType !== 'mouse' || (e.clientX === this.hoverX && e.clientY === this.hoverY)) return;
    this.hoverX = e.clientX;
    this.hoverY = e.clientY;
    if (!this.isLiveHome || this.mode !== 'play' || e.buttons || this.hasActivePlayGesture() || this.objectMenu?.isOpen) return;
    const node = (e.target as Element).closest<SVGGElement>('[data-word-en]');
    const wordEn = node?.dataset.wordEn;
    if (wordEn === this.lastHoverWord) return;
    this.lastHoverWord = wordEn ?? '';
    if (!node || !wordEn || !this.canvas || this.game.voice.isSpeaking()) return;
    const now = Date.now();
    if (now - this.lastHoverAt < 450) return;
    this.lastHoverAt = now;
    const wordZh = node.dataset.wordZh ?? '';
    const box = node.getBoundingClientRect();
    const pt = svgPoint(this.canvas, box.left + box.width * 0.5, box.top + 10);
    // 悬停词卡不拦截指针事件，避免鼠标刚移上窗帘/挂钟时吞掉紧随其后的点击
    this.showBubbleAt(pt.x, Math.max(46, pt.y - 6), wordEn, wordZh, '🔊', 'word-hover', false);
    this.game.speakAction(wordEn);
  }

  private inspectObject(target: Element | null, rebind = false): void {
    const owner = target?.closest<SVGGraphicsElement>(HOME_OUTLINE_ROOT);
    if (!owner || !this.sim) { this.itemOutlines?.clear(); return; }
    const id = owner.dataset.sceneItem ?? owner.dataset.homeProp ?? owner.dataset.homePartOf ?? owner.dataset.id
      ?? (owner.dataset.curtains && `curtains-${owner.dataset.curtains}`)
      ?? (owner.dataset.windowGlass && `window-${owner.dataset.windowGlass}`)
      ?? (owner.hasAttribute('data-piggy-bank') ? 'piggy-bank' : 'star-phone');
    // A placement group may own several chairs. Point diagnostics must address the pressed instance only.
    const instance = owner.dataset.homeInstance ?? owner.dataset.sceneItem;
    const instances = instance ? [instance] : homeOwnerInstanceIds(this.sim.entityGeometry, id);
    // The pressed child owns its silhouette. The parent retains the physical footprint.
    const button = target?.closest<SVGGraphicsElement>(HOME_OUTLINE_BUTTON);
    this.itemOutlines?.show({ owner: button && owner.contains(button) ? button : owner, id, instances }, rebind);
  }

  private onDown(e: PointerEvent, svg: SVGSVGElement): void {
    this.kbFocus = null;
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    this.suppressClick = false;

    if (this.carry) {
      this.showCarryGhostAt(e, svg);
      return;
    }

    // 活房间 Play 模式：单活动指针互斥手势（菜单绝对优先拦截 > 可拖物品 > 牵手主角 > 背景镜头）
    if (this.isLiveHome && this.mode === 'play') {
      const target = e.target as Element;
      if (target.closest('[data-object-menu]')) return;
      // 忽略第二根手指，防止多指误触发
      if (this.hasActivePlayGesture()) return;
      this.inspectObject(target);
      const log = this.clientToLogical(e.clientX, e.clientY);

      // 1) 衣柜内服饰（点击直穿或拖拽到主角身上）
      const garmentEl = target.closest<SVGGElement>('[data-wardrobe-garment]');
      if (garmentEl?.dataset.wardrobeGarment) {
        const item = this.game.content.item(garmentEl.dataset.wardrobeGarment);
        if (item && canEquipWardrobeItem(item, this.game.s.inventory.ownedItems)) {
          this.garmentDrag = {
            pointerId: e.pointerId,
            item,
            startLogX: log.x,
            startLogY: log.y,
            dragging: false,
            fromPanel: false,
            cleanups: [],
          };
          return;
        }
      }

      // 2) 可拿取/拖放小物品（绝不触发镜头平移）
      const itemEl = target.closest<SVGGElement>('[data-scene-item]');
      if (itemEl?.dataset.sceneItem && itemEl.dataset.itemDef) {
        this.itemDrag = {
          pointerId: e.pointerId,
          instanceId: itemEl.dataset.sceneItem,
          defId: itemEl.dataset.itemDef,
          startLogX: log.x,
          startLogY: log.y,
          dragging: false,
        };
        return;
      }

      // 3) 床被子（点击或上下拖拽盖被/掀被，按具体床 ID 独立隔离）
      const quiltEl = target.closest<SVGGElement>('[data-bed-quilt]');
      if (quiltEl) {
        const bedId = quiltEl.dataset.bedId || this.sleepBed?.id || 'bedroom_bed';
        this.quiltDrag = { pointerId: e.pointerId, bedId, startLogY: log.y, moved: false };
        return;
      }

      // 4) 窗帘（点击开关或左右拖动调节开合度）
      const curtainEl = target.closest<SVGGElement>('[data-curtains]');
      if (curtainEl) {
        const zone = (curtainEl.dataset.curtainZone as HomeZoneId | undefined) ?? (curtainEl.dataset.curtains === 'bedroom' ? 'bedroom' : 'living');
        const ratio = zoneCurtainRatio(this.room, zone);
        this.curtainDrag = {
          pointerId: e.pointerId,
          zone,
          startLogX: log.x,
          startRatio: ratio,
          currentRatio: ratio,
          moved: false,
        };
        return;
      }

      // 5) 主角牵手/拖上床/拖离床（绝不触发镜头平移）
      const charEl = target.closest('[data-entity="player"]');
      if (charEl) {
        this.handHold = {
          pointer: new IndoorPointer(e, 'player', this.viewport?.current.rotationDeg ?? 0, false),
          startedFromSleep: Boolean(this.sleepBed || this.charAction === 'sleep'),
        };
        return;
      }

      // 6) 空白背景及非拖拽静态陈设上横向滑动平移镜头（短点仍正常点击设施，绝不吞掉点按；90° 逻辑横屏精准跟手）
      const interactive = target.closest(
        '[data-pet],[data-piggy-bank],[data-star-phone],[data-curtains],[data-bedroom-lamp],[data-bedroom-toybox],[data-bed-pillow],[data-wardrobe-close]',
      );
      if (!interactive) {
        this.camPan = new IndoorPointer(e, 'ground', this.viewport?.current.rotationDeg ?? 0, false);
        return;
      }
    }

    if (this.mode !== 'arrange') return;
    const g = (e.target as Element).closest<SVGGElement>('.furn');
    if (!g?.dataset.id) return;
    const p = this.room.furniture.find((x) => x.instanceId === g.dataset.id);
    const def = p ? this.defs.get(p.furnitureId) : undefined;
    if (!p || !def) return;
    const pt = svgPoint(svg, e.clientX, e.clientY);
    this.drag = {
      instanceId: p.instanceId,
      def,
      x: p.x,
      y: p.y,
      rotation: p.rotation,
      z: p.z,
      grabX: pt.x - p.x * CELL,
      grabY: pt.y - (p.y + WALL_ROWS) * CELL,
      moved: false,
      startX: e.clientX,
      startY: e.clientY,
      originX: p.x,
      originY: p.y,
    };
    try {
      svg.setPointerCapture(e.pointerId);
    } catch {
      /* 某些浏览器不支持 SVG 指针捕获 */
    }
  }

  private showCarryGhostAt(e: PointerEvent, svg: SVGSVGElement): void {
    if (!this.carry) return;
    const { w, h } = sizeOf(this.carry.def, this.carryRotation);
    const pt = svgPoint(svg, e.clientX, e.clientY);
    const x = Math.round((pt.x - (w * CELL) / 2) / CELL);
    const y = Math.round((pt.y - WALL_ROWS * CELL - (h * CELL) / 2) / CELL);
    const cell = this.clampCell(this.carry.def, this.carryRotation, x, y);
    this.showGhost(this.carry.def, cell.x, cell.y, this.carryRotation);
  }

  private onMove(e: PointerEvent, svg: SVGSVGElement): void {
    this.onHoverWord(e);
    if (this.carry) {
      this.showCarryGhostAt(e, svg);
      return;
    }

    const log = this.clientToLogical(e.clientX, e.clientY);
    const dragThreshold = e.pointerType === 'touch' ? 11 : 7;

    // 1) 拖拽衣柜内服饰（SVG 内启动）
    if (this.garmentDrag && !this.garmentDrag.fromPanel && e.pointerId === this.garmentDrag.pointerId) {
      if (!this.garmentDrag.dragging && Math.hypot(log.x - this.garmentDrag.startLogX, log.y - this.garmentDrag.startLogY) >= dragThreshold) {
        this.garmentDrag.dragging = true;
        try {
          svg.setPointerCapture(this.garmentDrag.pointerId);
        } catch {
          /* ignore */
        }
        const art = svgNode(renderItemIconSVG(this.garmentDrag.item, 44));
        this.ghostDrag?.start(art, log.x, log.y, this.garmentDrag.item.en);
      }
      if (this.garmentDrag.dragging) {
        this.ghostDrag?.move(log.x, log.y);
      }
      return;
    }

    // 2) 拖拽小物品（独立 DOM overlay 拖影，不重建整屋 SVG）
    if (this.itemDrag && e.pointerId === this.itemDrag.pointerId) {
      if (!this.itemDrag.dragging && Math.hypot(log.x - this.itemDrag.startLogX, log.y - this.itemDrag.startLogY) >= dragThreshold) {
        this.itemDrag.dragging = true;
        this.itemOutlines?.clear();
        try {
          svg.setPointerCapture(this.itemDrag.pointerId);
        } catch {
          /* ignore */
        }
        const def = SCENE_ITEM_DEF_MAP.get(this.itemDrag.defId);
        const ghostSvg = svgNode(
          `<svg viewBox="-22 -30 44 38" width="44" height="38" xmlns="http://www.w3.org/2000/svg">${renderSceneItemArtwork(this.itemDrag.defId)}</svg>`,
        );
        this.ghostDrag?.start(ghostSvg, log.x, log.y, def?.en);
        svg.classList.add('is-dragging-item');
      }
      if (this.itemDrag.dragging) {
        this.ghostDrag?.move(log.x, log.y);
      }
      return;
    }

    // 3) 上下拖动床被子
    if (this.quiltDrag && e.pointerId === this.quiltDrag.pointerId) {
      if (!this.quiltDrag.moved && Math.abs(log.y - this.quiltDrag.startLogY) >= dragThreshold + 4) {
        this.quiltDrag.moved = true;
        const pullUp = log.y < this.quiltDrag.startLogY;
        this.setBlanketState(pullUp, this.quiltDrag.bedId);
      }
      return;
    }

    // 4) 左右拖动窗帘调节开合度
    if (this.curtainDrag && e.pointerId === this.curtainDrag.pointerId) {
      const dx = log.x - this.curtainDrag.startLogX;
      if (!this.curtainDrag.moved && Math.abs(dx) >= dragThreshold + 3) {
        this.curtainDrag.moved = true;
        try {
          svg.setPointerCapture(this.curtainDrag.pointerId);
        } catch {
          /* ignore */
        }
      }
      if (this.curtainDrag.moved) {
        // 向右拉增大开合度、向左拉合上窗帘
        const nextRatio = Math.max(0, Math.min(1, this.curtainDrag.startRatio + dx / 90));
        this.curtainDrag.currentRatio = Math.round(nextRatio * 20) / 20;
      }
      return;
    }

    // 5) 牵手拖动主角（支持从床上拖起、拖到床上睡觉）
    if (this.handHold && e.pointerId === this.handHold.pointer.pointerId) {
      const { started } = this.handHold.pointer.move(e);
      if (started) {
        this.sim?.clearGroundTaps();
        try {
          svg.setPointerCapture(this.handHold.pointer.pointerId);
        } catch {
          /* ignore */
        }
        if (this.handHold.startedFromSleep) {
          this.wakePlayerFromCurrentBed(false);
        } else {
          this.hideCharOnBed = false;
          this.charAction = 'stand';
        }
        this.closeAllDocks();
        this.sim?.startHandHold(svgPoint(svg, e.clientX, e.clientY));
      }
      if (this.handHold.pointer.claim === 'hand_hold') {
        this.sim?.updateHandHold(svgPoint(svg, e.clientX, e.clientY));
      }
      if (this.handHold.pointer.claim === 'hand_hold' && this.getHomeDragPixi().isActive()) {
        const hp = svgPoint(svg, e.clientX, e.clientY);
        this.getHomeDragPixi().showHandHoldRing(hp.x, hp.y);
      }
      return;
    }

    // 6) 横向滑动 5 区域大宅镜头（严格使用逻辑 X 增量与动态可视世界宽）
    if (this.camPan && e.pointerId === this.camPan.pointerId) {
      const { delta, started } = this.camPan.move(e);
      if (started) {
        this.itemOutlines?.clear();
        this.sim?.clearGroundTaps();
      }
      if (this.camPan.claim === 'camera_pan') {
        const metrics = this.sim?.getCameraMetrics();
        const logicalW = this.viewport?.current.logicalW || svg.getBoundingClientRect().width || 1;
        const worldPerPx = metrics ? metrics.viewW / Math.max(1, logicalW) : HOME_VIEW_W / Math.max(1, logicalW);
        this.sim?.panCameraBy(-delta.x * worldPerPx);
      }
      return;
    }

    const d = this.drag;
    if (!d) return;
    if (!d.moved && Math.hypot(e.clientX - d.startX, e.clientY - d.startY) < 8) return;
    if (!d.moved) {
      d.moved = true;
      this.ensureOverlay();
    }
    const pt = svgPoint(svg, e.clientX, e.clientY);
    const cell = this.clampCell(d.def, d.rotation, Math.round((pt.x - d.grabX) / CELL), Math.round((pt.y - d.grabY) / CELL) - WALL_ROWS);
    d.x = cell.x;
    d.y = cell.y;
    this.showGhost(d.def, cell.x, cell.y, d.rotation);
  }

  private onUp(e: PointerEvent): void {
    if (this.carry) {
      this.placeCarry();
      return;
    }

    // 1) 释放衣柜内服饰拖拽
    if (this.garmentDrag && !this.garmentDrag.fromPanel && e.pointerId === this.garmentDrag.pointerId) {
      const gd = this.garmentDrag;
      this.garmentDrag = null;
      this.ghostDrag?.clear();
      if (gd.dragging) {
        this.suppressClick = true;
        this.scope.after(260, () => {
          this.suppressClick = false;
        });
        this.finishGarmentDrop(gd.item, e.clientX, e.clientY);
      }
      return;
    }

    // 2) 释放小物品拖拽 → 吸附到最近合法锚点 / 容器 / 人物 / 宠物 / 地板
    if (this.itemDrag && e.pointerId === this.itemDrag.pointerId) {
      const idDrag = this.itemDrag;
      this.itemDrag = null;
      this.ghostDrag?.clear();
      this.canvas?.classList.remove('is-dragging-item');
      if (idDrag.dragging && this.canvas) {
        this.suppressClick = true;
        this.scope.after(280, () => {
          this.suppressClick = false;
        });
        const pt = svgPoint(this.canvas, e.clientX, e.clientY);
        const anchors = collectRoomAnchors(this.defs, this.room.furniture);
        const pPose = this.sim?.getPlayerPose() ?? { x: 185, y: 296 };
        const petPose = this.sim?.getPetPose() ?? { x: 256, y: 304 };
        const target = findBestDropTarget(pt, anchors, pPose, petPose);
        this.requestPlaceSceneItem(idDrag.instanceId, target);
      }
      return;
    }

    // 3) 释放被子拖拽
    if (this.quiltDrag && e.pointerId === this.quiltDrag.pointerId) {
      const moved = this.quiltDrag.moved;
      this.quiltDrag = null;
      if (moved) {
        this.suppressClick = true;
        this.scope.after(240, () => {
          this.suppressClick = false;
        });
      }
      return;
    }

    // 4) 释放窗帘拖拽 → 先走近对应窗户的合法近邻站位再单次提交目标开合度（不隔墙远控，走不到不提交）
    if (this.curtainDrag && e.pointerId === this.curtainDrag.pointerId) {
      const cd = this.curtainDrag;
      this.curtainDrag = null;
      if (cd.moved) {
        this.suppressClick = true;
        this.scope.after(240, () => {
          this.suppressClick = false;
        });
        this.approachWindowAndPerform(
          cd.zone,
          { sceneId: 'home', kind: 'builtin', id: `curtains_${cd.zone}` },
          'set_curtains',
          () => this.commitZoneCurtain(cd.zone, cd.currentRatio > 0.15, cd.currentRatio),
        );
      }
      return;
    }

    // 5) 释放牵手拖动主角：落在床上自动躺下盖被，落在宠物旁自动温柔互动
    if (this.handHold && e.pointerId === this.handHold.pointer.pointerId) {
      const wasDrag = this.handHold.pointer.claim === 'hand_hold';
      this.handHold = null;
      this.homeDragPixi?.hideHandHoldRing();
      if (wasDrag) {
        this.sim?.endHandHold();
        this.suppressClick = true;
        this.scope.after(300, () => {
          this.suppressClick = false;
        });
        if (this.canvas) {
          const dropPt = svgPoint(this.canvas, e.clientX, e.clientY);
          const beds = collectAllBeds(this.defs, this.room.furniture);
          const hitBed = findBedAtPoint(dropPt, beds);
          if (hitBed) {
            this.enterBed(hitBed);
            return;
          }
          const petPose = this.sim?.getPetPose();
          if (petPose && Math.hypot(dropPt.x - petPose.x, dropPt.y - petPose.y) <= 52) {
            this.game.audio.petCall(this.game.s.pet.kind);
            this.sim?.triggerPetPlayBall(petPose);
            this.showBubbleAt(petPose.x, petPose.y - 48, 'Good friend!', '和小伙伴一起玩～', '💖', 'pet-play', true, 'Pat the pet.');
            this.speakThrottled('Pat the pet.');
          }
        }
      }
      return;
    }

    if (this.camPan && e.pointerId === this.camPan.pointerId) {
      const panned = this.camPan.claim === 'camera_pan';
      this.camPan = null;
      if (panned) {
        this.suppressClick = true;
        this.renderZoneBar();
        this.syncHomeHudTitle();
        this.scope.after(220, () => {
          this.suppressClick = false;
        });
      }
      return;
    }

    const d = this.drag;
    this.drag = null;
    if (!d) return;
    if (!d.moved) {
      this.selectedId = d.instanceId;
      this.draw();
      this.game.audio.click();
      return;
    }
    this.suppressClick = true;
    this.scope.after(400, () => {
      this.suppressClick = false;
    });
    this.hideGhost();
    const changed = d.x !== d.originX || d.y !== d.originY;
    // 57 号 §4-4：家具不能压在主角 / 小伙伴脚下（placementActors）；放不下走原来的「这里放不下」提示，不挪人
    if (canPlace(this.defs, this.room.furniture, d.def, d.x, d.y, d.rotation, d.instanceId, this.homeBounds(), this.sim?.placementActors()) && changed) {
      this.undoStack.push({ instanceId: d.instanceId, x: d.originX, y: d.originY, rotation: d.rotation, z: d.z });
      this.commitPlace({ instanceId: d.instanceId, x: d.x, y: d.y, rotation: d.rotation, z: d.z });
      const placedSize = sizeOf(d.def, d.rotation); this.getHomeDragPixi().playPlaceJuice(d.instanceId, (d.x + placedSize.w / 2) * CELL, (d.y + WALL_ROWS + placedSize.h) * CELL);
    } else {
      if (changed) {
        toast('这里放不下哦，再找个空位吧', 'gentle');
        this.game.audio.gentle();
      }
      this.draw();
    }
  }

  private cancelDrag(): void {
    this.itemOutlines?.clear();
    this.cancelAllGestures();
    this.draw();
  }

  /**
   * 房间画布上的 click。49 号 §3：只有「点了空地」那一条路不断开双击候选；点到家具、物件、人物，
   * 只是关掉浮层，或者拖完落下的那一下 click，都会清掉——不然紧接着点一下空地会被误认成双击。
   */
  private onClick(e: MouseEvent): void {
    this.groundTapTaken = false;
    try {
      this.handleCanvasClick(e);
    } finally {
      if (!this.groundTapTaken) this.sim?.clearGroundTaps();
    }
  }

  private handleCanvasClick(e: MouseEvent): void {
    if (this.suppressClick) {
      this.suppressClick = false;
      return;
    }
    const t = e.target as Element;
    if (this.mode !== 'arrange' && t.closest('[data-tv-screen]')) {
      this.voiceQueue?.inspect({ en: 'Television', zh: '电视', defId: 'tv_console', kind: 'tv_console' });
      return;
    }
    // 戳破彩虹洗澡泡泡（泡泡自身 pointerdown 已处理）
    if (t.closest('.bath-bubble')) return;
    // 76 号 GPU 洗澡泡泡：无 DOM 泡泡节点时纯数学戳破最近泡泡并溅水花，不触发点地走路
    if (this.canvas && this.sim?.tryPopBathBubbleAt(svgPoint(this.canvas, e.clientX, e.clientY))) return;
    // 蜜蜂 / 蝴蝶由 PollinatorLayer 自身处理点击朗读；兜底拦截不触发点地走路
    if (t.closest('[data-pollinator]')) return;

    const find = t.closest<SVGGElement>('[data-find]');
    if (find?.dataset.find) {
      this.game.audio.sparkle();
      burst(find);
      void this.game.emit({ type: 'find', discovery: find.dataset.find });
      return;
    }
    if (this.mode === 'arrange') return;

    // 0) 50 号 §4：主角在泳池里的时候，点水面 = 游过去；点池沿 = 弹泳池菜单（上岸 / 泼水）；点别处不动（先上岸）
    if (this.isLiveHome && this.activeSeat?.kind === 'pool' && this.sim && this.canvas) {
      const onPool = Boolean(t.closest('[data-home-prop="garden_pool"]'));
      if (!onPool) return;
      const pt = svgPoint(this.canvas, e.clientX, e.clientY);
      if (this.sim.isPoolWaterPoint(pt)) {
        const at = this.sim.getPlayerPose();
        const ms = Math.max(160, (Math.hypot(pt.x - at.x, pt.y - at.y) / PLAYER_SWIM_SPEED) * 1000);
        this.game.audio.click();
        this.tweenPlayer({ x: at.x, y: at.y }, { x: pt.x, y: pt.y }, 'up', ms, () => this.sim?.spawnWaterSplash(pt.x, pt.y - 2, 4), true);
        return;
      }
      if (!t.closest('.room-character')) return this.interactBuiltIn('garden_pool');
    }

    // 1) 点击衣柜内已挂服饰 → 走统一衣柜二级菜单（常规服饰打开选中项；绝不绕过装备规则）
    const garmentEl = this.isLiveHome ? t.closest<SVGGElement>('[data-wardrobe-garment]') : null;
    if (garmentEl?.dataset.wardrobeGarment) {
      const item = this.game.content.item(garmentEl.dataset.wardrobeGarment);
      if (item && canEquipWardrobeItem(item, this.game.s.inventory.ownedItems)) {
        const cat = WARDROBE_TAB_BY_SLOT[item.slot];
        if (!cat) return;
        this.voiceQueue?.inspect({ en: item.en, zh: item.zh, defId: item.id, kind: item.slot });
        this.wardrobeCategory = cat;
        const selKey =
          item.slot === 'bag'
            ? (() => {
                const bag = physicalOfSave(this.game.s).bags.find((b) => b.skinId === item.id);
                return bag ? `bag:${bag.instanceId}` : null;
              })()
            : item.id;
        this.openWardrobeUnifiedPanel('builtin:wardrobe', -318, 120, selKey);
      }
      return;
    }

    // 2) 点击已打开衣柜的门/拉手 → 关上衣柜门并清理预览
    if (this.isLiveHome && t.closest('[data-wardrobe-close]')) {
      this.game.audio.click();
      this.setWardrobeOpenState(false);
      this.showBubbleAt(-318, 92, 'Close the wardrobe.', '关上衣柜啦～', '🚪', 'wardrobe');
      this.speakThrottled('Close the wardrobe.');
      return;
    }

    // 3) 点击卧室床头灯 → 先走近床头柜旁的合法近邻站位再开关独立局部灯
    if (this.isLiveHome && t.closest('[data-bedroom-lamp]')) {
      this.voiceQueue?.inspect({ en: 'Lamp', zh: '台灯', defId: 'bedroom_nightstand', kind: 'light' });
      const lampObj = BUILT_IN_HOME_OBJECT_MAP.get('bedroom_nightstand');
      if (!lampObj) return;
      const { stand, alternates } = this.resolveApproachStands(neighborStandAnchors({ x: lampObj.standX, y: lampObj.standY }));
      this.approachAndPerform(
        { sceneId: 'home', kind: 'builtin', id: 'bedroom_nightstand' },
        stand,
        lampObj.x,
        'toggle_light',
        () => this.toggleBedroomLamp(),
        { alternates },
      );
      return;
    }

    // 4) 点击任意一张床的被子（无论正在睡觉还是空床，内置床与已摆放床独立隔离，绝不互串）
    const quiltTarget = this.isLiveHome ? t.closest<SVGGElement>('[data-bed-quilt]') : null;
    if (quiltTarget) {
      const bedId = quiltTarget.dataset.bedId || this.sleepBed?.id || 'bedroom_bed';
      const cur = this.getBedState(bedId);
      this.setBlanketState(!cur.blanketOn, bedId);
      return;
    }

    // 5) 点击任意一张床的枕头 → 仅调整那一张床的枕头方向
    const pillowTarget = this.isLiveHome ? t.closest<SVGGElement>('[data-bed-pillow]') : null;
    if (pillowTarget) {
      const bedId = pillowTarget.dataset.bedId || 'bedroom_bed';
      this.toggleBedPillowState(bedId);
      return;
    }

    // 6) 点击卧室可交互小物品（拿起/放入/打开故事书/开关八音盒）
    const itemEl = this.isLiveHome ? t.closest<SVGGElement>('[data-scene-item]') : null;
    if (itemEl?.dataset.sceneItem) {
      this.handleSceneItemTap(itemEl.dataset.sceneItem);
      return;
    }

    // 6b) 43 号 H08：点照片展示墙上的某一个相框 → 先走到墙跟前，再从相册里挑一张照片挂上去
    const frameEl = this.isLiveHome ? t.closest<SVGGElement>('[data-photo-frame]') : null;
    const frameWall = frameEl?.closest<SVGGElement>('.furn');
    const framePlaced = frameWall?.dataset.id ? this.room.furniture.find((x) => x.instanceId === frameWall.dataset.id) : undefined;
    if (frameEl && framePlaced) {
      const frameDef = this.defs.get(framePlaced.furnitureId);
      if (frameDef) this.voiceQueue?.inspect({ en: frameDef.en, zh: frameDef.name, defId: frameDef.id, kind: functionOfFurniture(frameDef) });
      const frame = Number(frameEl.dataset.photoFrame);
      this.envOpen = false;
      this.renderEnvPopover();
      // 57 号 R3：和家具 / 小物品走同一条生命周期（事务 + 取消 + 不可达结算），不再自己写一套回调
      this.approachFurnitureAndPerform(
        framePlaced,
        { sceneId: 'home', kind: 'furniture', id: framePlaced.instanceId },
        'photo_frame',
        () => this.openPhotoFramePicker(framePlaced, frame),
      );
      return;
    }

    // 7) 点击卧室玩具箱 → 先走近玩具箱；若手里拿着物品则放入箱内，否则开关箱盖
    if (this.isLiveHome && t.closest('[data-bedroom-toybox]')) {
      if (this.interaction.pickedItemId) {
        this.requestPlaceSceneItem(this.interaction.pickedItemId, { kind: 'container', owner: TOYBOX_OWNER });
        return;
      }
      const tbObj = BUILT_IN_HOME_OBJECT_MAP.get('bedroom_toybox');
      if (tbObj) this.voiceQueue?.inspect(builtInInspectionOf(tbObj));
      const { stand, alternates } = this.resolveApproachStands(
        neighborStandAnchors({ x: tbObj?.standX ?? -66, y: tbObj?.standY ?? 304 }),
      );
      this.approachAndPerform(
        { sceneId: 'home', kind: 'builtin', id: 'bedroom_toybox' },
        stand,
        tbObj?.x ?? -156,
        'toggle_toybox',
        () => {
          this.game.audio.pop();
          const nextOpen = !this.interaction.toyboxOpen;
          this.interaction = toggleToyboxOpen(this.interaction, nextOpen);
          this.runtime?.entityState.patch({ sceneId: 'home', kind: 'builtin', id: 'bedroom_toybox' }, { open: nextOpen });
          this.speakGroupAndBubble(-156, 214, nextOpen ? 'open' : 'close', '🎁', 'toybox');
          this.draw();
          if (nextOpen) {
            this.openToyboxUnifiedPanel(tbObj?.x ?? -156, (tbObj?.y ?? 292) - 24);
          } else if (this.objectMenu?.targetId === 'builtin:bedroom_toybox') {
            this.objectMenu.close(false);
          }
        },
        { alternates },
      );
      return;
    }

    // 8) 点击客厅/卧室窗帘 → 先走近对应窗户的合法近邻站位再开关（卧室拉帘绝不让客厅变暗！）
    const curtainEl = this.isLiveHome ? t.closest<SVGGElement>('[data-curtains]') : null;
    if (curtainEl) {
      this.voiceQueue?.inspect({ en: 'Curtains', zh: '窗帘', defId: 'star_curtain', kind: 'curtains' });
      const zone = (curtainEl.dataset.curtainZone as HomeZoneId | undefined) ?? (curtainEl.dataset.curtains === 'bedroom' ? 'bedroom' : 'living');
      this.approachWindowAndPerform(
        zone,
        { sceneId: 'home', kind: 'builtin', id: `curtains_${zone}` },
        'toggle_curtains',
        () => {
          const nextOpen = !isZoneCurtainsOpen(this.room, zone);
          this.commitZoneCurtain(zone, nextOpen, nextOpen ? 1 : 0);
        },
      );
      return;
    }

    // 9) 点击窗玻璃（窗帘打开时）→ 先走近窗边合法近邻站位再看天气读英语
    const glassEl = this.isLiveHome ? t.closest<SVGElement>('[data-window-glass]') : null;
    if (glassEl) {
      this.voiceQueue?.inspect({ en: 'Window', zh: '窗户', defId: 'window', kind: 'window' });
      const zone = (glassEl.dataset.windowZone as HomeZoneId | undefined) ?? (glassEl.dataset.windowGlass as HomeZoneId | undefined) ?? 'living';
      this.approachWindowAndPerform(
        zone,
        { sceneId: 'home', kind: 'builtin', id: `window_${zone}` },
        'check_weather',
        () => {
          // 50 号 §7：读的是此刻的有效天气（魔法优先），不是房间存档里的手动天气
          const info = weatherPhraseForCondition(worldEnvironment.snapshot.effective);
          const anchor = windowBubbleAnchor(zone);
          this.game.audio.click();
          this.showBubbleAt(anchor.x, anchor.y, info.en, info.zh, info.icon, 'window-weather');
          this.speakThrottled(info.en);
        },
      );
      return;
    }

    // 10) 点击拿起状态下的表面目标（内置床 / 已摆放床 / 床头柜）→ 走近外围合法锚点并放置提交
    const surfaceProp = this.isLiveHome && this.interaction.pickedItemId ? t.closest<SVGGElement>('[data-surface-anchor]') : null;
    if (surfaceProp?.dataset.surfaceAnchor && this.interaction.pickedItemId) {
      const raw = surfaceProp.dataset.surfaceAnchor;
      let owner: { kind: 'builtin' | 'furniture'; id: string };
      let anchorId = 'top';
      if (raw.startsWith('furn:')) {
        const rest = raw.slice(5);
        const parts = rest.split(':');
        owner = { kind: 'furniture', id: parts[0] };
        anchorId = parts[1] || 'bed_top';
      } else {
        const [ownerId, aId] = raw.split(':');
        owner = { kind: 'builtin', id: ownerId };
        anchorId = aId || 'top';
      }
      this.requestPlaceSceneItem(this.interaction.pickedItemId, {
        kind: 'surface',
        owner,
        anchorId,
      });
      return;
    }

    // 11) 统一物品功能属性入口：点击 5 区域大宅任意内置设施（先捕获玄关挂包架具体点击的挂钩索引 0/1）
    const rackHookEl = this.isLiveHome ? t.closest<SVGGElement>('[data-rack-hook]') : null;
    const zoneProp = this.isLiveHome ? t.closest<SVGGElement>('[data-home-prop],[data-home-part-of]') : null;
    const propId = zoneProp?.dataset.homeProp ?? zoneProp?.dataset.homePartOf;
    if (zoneProp && propId) {
      const obj = BUILT_IN_HOME_OBJECT_MAP.get(propId);
      if (obj) {
        if (propId === 'entryway_bag_rack') {
          this.pendingRackHook =
            rackHookEl?.dataset.rackHook === '1'
              ? 1
              : rackHookEl?.dataset.rackHook === '0'
                ? 0
                : null;
        }
        this.interactBuiltIn(obj.id);
        return;
      }
      // 花坛平铺在地面，点击即可观察。
      const gardenWord = this.isLiveHome ? gardenWordOf(propId) : null;
      if (gardenWord) {
        const line = this.voiceQueue?.inspect({ ...gardenWord, defId: propId, kind: 'garden_deco' });
        const box = zoneProp.getBoundingClientRect();
        if (this.canvas && line) {
          const point = svgPoint(this.canvas, box.left + box.width / 2, box.top);
          this.showBubbleAt(point.x, point.y, line.en, line.zh, '🌸', 'garden', false);
        }
        return;
      }
    }

    // 点击客厅星光存钱罐 → 先走近再打开拟真钱包与换零钱弹窗
    if (this.isLiveHome && t.closest('[data-piggy-bank]')) {
      this.voiceQueue?.inspect({ en: 'Piggy Bank', zh: '存钱罐', defId: 'piggy_bank', kind: 'piggy_bank' });
      this.approachAndPerform(
        { sceneId: 'home', kind: 'builtin', id: 'piggy-bank' },
        { x: 300, y: 246 },
        300,
        'count_money',
        () => {
          this.game.audio.coin();
          openPiggyBankModal(this.game);
        },
      );
      return;
    }

    // 点击客厅星光手机 → 先走近再打开镇长来电与联系人
    if (this.isLiveHome && t.closest('[data-star-phone]')) {
      this.voiceQueue?.inspect({ en: 'Star Phone', zh: '星光手机', defId: 'star_phone', kind: 'star_phone' });
      this.approachAndPerform(
        { sceneId: 'home', kind: 'builtin', id: 'star-phone' },
        { x: 346, y: 246 },
        346,
        'star_phone',
        () => {
          this.game.audio.sparkle();
          openStarPhone(this.game);
        },
      );
      return;
    }

    // 点击宠物 → 若手里拿着玩具则走近投球/送毛绒熊；否则打开宠物菜单
    if (t.closest('[data-pet]')) {
      if (this.isLiveHome && this.interaction.pickedItemId) {
        this.requestPlaceSceneItem(this.interaction.pickedItemId, { kind: 'actor', actorId: 'pet' });
        return;
      }
      this.openPetMenu();
      return;
    }

    // M1/M3 活房间：点击主角 → 若拿着小物品放手里；若正在睡觉则起床；否则打开主角就近菜单
    if (this.isLiveHome && t.closest('[data-entity="player"]')) {
      this.game.audio.click();
      if (this.interaction.pickedItemId) {
        this.requestPickSceneItem(this.interaction.pickedItemId);
        return;
      }
      if (this.sleepBed || this.charAction === 'sleep') {
        this.wakePlayerFromCurrentBed(true);
        return;
      }
      this.openPlayerMenu();
      return;
    }

    // 点击家具 → 若正拿着小物品且是合法表面/容器则放置；否则主角走过去再互动
    const g = t.closest<SVGGElement>('.furn');
    const p = g?.dataset.id ? this.room.furniture.find((x) => x.instanceId === g.dataset.id) : undefined;
    const def = p ? this.defs.get(p.furnitureId) : undefined;
    if (p && def && g) {
      if (this.isLiveHome && this.interaction.pickedItemId) {
        const anchors = collectRoomAnchors(this.defs, this.room.furniture);
        const match = anchors.find((a) => a.owner.kind === 'furniture' && a.owner.id === p.instanceId);
        if (match) {
          this.requestPlaceSceneItem(
            this.interaction.pickedItemId,
            match.kind === 'container'
              ? { kind: 'container', owner: match.owner, capacity: match.capacity }
              : { kind: 'surface', owner: match.owner, anchorId: match.anchorId, capacity: match.capacity },
          );
          return;
        }
      }
      if (this.isLiveHome && this.sim) {
        this.envOpen = false;
        this.renderEnvPopover();
        const line = this.voiceQueue?.inspect({ en: def.en, zh: def.name, defId: def.id, kind: functionOfFurniture(def) });
        if (line) this.showFurnitureBubble(p, def, line.en, line.zh, '🔊');
        const furnTargetId = `furn:${p.instanceId}`;
        if (this.activeSeat?.id === furnTargetId || this.sleepBed?.id === furnTargetId) {
          this.activate(p, def, g);
          return;
        }
        // 57 号 R3：家具互动也走统一生命周期（以前只有交互令牌，没有事务、没有取消语义、不可达不结算）
        this.approachFurnitureAndPerform(
          p,
          { sceneId: 'home', kind: 'furniture', id: p.instanceId },
          'interact_furniture',
          () => this.activate(p, def, g),
        );
      } else {
        this.activate(p, def, g);
      }
      return;
    }

    // 点击空白地板：若正拿着小物品则放下；若浮层打开则只关闭临时浮层不误触走动；否则主角平滑寻路走过去
    if (this.isLiveHome && this.canvas && this.sim) {
      const hadTransient = Boolean(
        this.envOpen ||
        this.mobileMoreOpen ||
        this.activeDockKind ||
        this.objectMenu?.isOpen ||
        this.storyCard?.currentPage !== null,
      );
      if (this.envOpen) {
        this.envOpen = false;
        this.renderFloatingOrbs();
        this.renderEnvPopover();
      }
      if (this.mobileMoreOpen) {
        this.mobileMoreOpen = false;
        this.renderZoneBar();
      }
      if (this.activeDockKind || this.objectMenu?.isOpen) {
        this.closeAllDocks();
      }
      if (this.storyCard?.currentPage !== null) {
        this.storyCard?.close();
      }
      const pt = svgPoint(this.canvas, e.clientX, e.clientY);
      if (this.interaction.pickedItemId && pt.y >= WALL_ROWS * CELL) {
        this.requestPlaceSceneItem(this.interaction.pickedItemId, { kind: 'floor', x: pt.x, y: pt.y });
        return;
      }
      if (hadTransient) return;
      if (pt.y >= WALL_ROWS * CELL) {
        if (this.interaction.wardrobeOpen && pt.x > -20) {
          this.setWardrobeOpenState(false);
        }
        this.wakePlayerIfNeeded();
        this.game.audio.click();
        const started = beginInteraction(this.interaction, 'approaching');
        this.interaction = started.state;
        // 49 号 §3：空地走同一个入口识别双击（第二击只升级为跑）；双击距离按视口逻辑像素量
        this.groundTapTaken = true;
        this.sim.groundTapTo(pt, indoorGroundTap(e, 'home', this.viewport?.current));
      }
    }
  }

  /**
   * 49 号 §6：主人对「表面」的占用和内置面的真实状态，由 RoomSimulation 每帧来问：
   * - owners：主人正在睡的床、坐着 / 洗着的座位（按表面拥有者算：内置设施 `builtin:<id>`，摆放家具是实例 id）；
   * - sleeping：主人睡在床上（狗会到床边趴着）；
   * - builtins：浴缸里有没有水（鸭子的水面）、客厅窗帘是不是拉开着（窗台才看得见外面）。
   */
  private surfaceProbe(): { owners: readonly string[]; sleeping: boolean; builtins: Record<string, boolean> } {
    if (!this.game.hasProfile) return { owners: [], sleeping: false, builtins: {} };
    const ownerOf = (id: string): string => {
      const bare = id.replace(/^furn:/, '').replace(/^builtin:/, '');
      return BUILT_IN_HOME_OBJECT_MAP.has(bare) ? `builtin:${bare}` : bare;
    };
    const owners: string[] = [];
    if (this.sleepBed) owners.push(ownerOf(this.sleepBed.id));
    if (this.activeSeat) owners.push(ownerOf(this.activeSeat.id));
    return {
      owners,
      sleeping: Boolean(this.sleepBed),
      builtins: {
        bath_tub: this.bathtubWaterLevel > 0.05,
        window: this.room.zoneStates?.living?.curtainsOpen ?? this.room.curtainsOpen ?? true,
      },
    };
  }

  private wakePlayerIfNeeded(preserveTargetId?: string): void {
    // 50 号：在泳池里「站起来」= 上岸（0.6 秒滑回池边，而不是瞬移出去）
    if (this.activeSeat?.kind === 'pool' && !(preserveTargetId && preserveTargetId === 'garden_pool')) {
      this.executePoolAction('get_out');
      return;
    }
    const occupiedId = this.sleepBed?.id ?? this.activeSeat?.id ?? this.runtime?.pose.current.targetRef?.id;
    if (preserveTargetId && occupiedId === preserveTargetId) return;
    const hadState = Boolean(
      this.sleepBed ||
      this.activeSeat ||
      this.charAction === 'sleep' ||
      this.charAction === 'sit_floor' ||
      this.charAction === 'lie_floor' ||
      this.hideCharOnBed ||
      this.runtime?.pose.isTransformLocked(),
    );
    if (!hadState) {
      // 没有坐卧 / 入浴状态，但可能正在跳舞、跳跃、唱歌、招手：点地板走开就取消，不改动位置和姿态占用
      if (this.stopPlayerEmote()) this.draw();
      return;
    }
    const poseExit = this.runtime?.pose.release() ?? null;
    const wakePos = wakePointForBed(this.sleepBed?.id, collectAllBeds(this.defs, this.room.furniture)) ?? poseExit;
    if (this.objectMenu?.targetId === 'builtin:bath_toilet' || this.objectMenu?.targetId === 'builtin:bath_tub' || this.objectMenu?.targetId === 'builtin:bath_sink') {
      this.objectMenu.close(true);
    }
    const wasInBath = this.activeSeat?.kind === 'bathtub';
    if (this.activeSeat?.id === 'garden_swing') this.swingMotion?.stop();
    this.sleepBed = null;
    this.activeSeat = null;
    this.stopPlayerEmote();
    this.hideCharOnBed = false;
    this.sim?.setPlayerPostureLocked(false);
    if (wakePos) {
      this.sim?.setPlayerPose(wakePos.x, wakePos.y, 'down', { lock: false });
    }
    // 从浴缸出来（Stand Up 或点别处走开）：泡沫留在缸里 5 秒逐渐消散
    if (wasInBath) this.fadeBathFoamNow();
    for (const bed of this.room.furniture) {
      if (bed.furnitureId === 'bed' && bed.state.sleeping) {
        void this.game.do({ type: 'setFurnitureState', room: this.roomId, instanceId: bed.instanceId, state: { ...bed.state, sleeping: false } });
      }
    }
    this.draw();
  }

  /** 停掉跳舞 / 跳跃 / 唱歌 / 招手 / 宠物交互手势：动作回到站立，唱歌同时停歌。返回是否真的有动作被取消 */
  private stopPlayerEmote(): boolean {
    const wasSinging = this.charAction === 'sing';
    const hadGesture = this.charGesture !== 'none';
    if (hadGesture) this.endPlayerGesture();
    const changed = this.charAction !== 'stand' || hadGesture;
    this.charAction = 'stand';
    if (wasSinging) this.game.audio.stopSong();
    return changed;
  }

  /**
   * 57 号 R3：一次接近的公共前置——关旧就近菜单、取消旧走位、解除旧坐卧、分配交互令牌。
   * 「选最近可达 anchor → 预约 → 到达 / 姿态 → commit → 反馈 → 取消释放」全部交给 core/interaction/lifecycle，
   * 场景只提供走位端口；这里返回的 legacy 令牌用来把「组件已卸载 / 已换目标」告诉生命周期。
   */
  private beginApproach(preserveOccupiedId?: string): number {
    this.openMenuBuilder = null;
    this.objectMenu?.close(false);
    this.sim?.cancelPendingWalk();
    this.wakePlayerIfNeeded(preserveOccupiedId);
    const started = beginInteraction(this.interaction, 'approaching');
    this.interaction = started.state;
    return started.token;
  }

  /** 57 号 R4：默认语音端口——激活读一次名词，到达并成功提交后读动作语句（取消 / 不可达一律不读） */
  private defaultInteractionVoice(): InteractionVoicePort {
    return {
      noun: (refs) => {
        if (refs.noun) this.voiceQueue?.speakNoun(refs.noun.en, refs.noun.zh ?? '');
      },
      action: (refs) => {
        if (refs.actionGroupId) this.voiceQueue?.speakActionGroup(refs.actionGroupId);
      },
    };
  }

  /**
   * 把几何候选站位锚点交给公共 resolveHomeApproachStands（实体注册表 + 一级膨胀细格）筛出合法近邻主站位与备选，
   * 再走统一 approachAndPerform（walkPlayerToPoint + InteractionLifecycle），不复制寻路、不硬编码角色位置。
   */
  private resolveApproachStands(
    anchors: readonly { x: number; y: number }[],
  ): { stand: { x: number; y: number }; alternates: { x: number; y: number }[] } {
    const fallback = anchors[0] ?? { x: 0, y: WALL_ROWS * CELL + CELL * 0.68 };
    const sim = this.sim;
    if (!sim || !anchors.length) return { stand: fallback, alternates: anchors.slice(1) };
    return resolveHomeApproachStands(sim.entityGeometry, sim.entityNavGrid, anchors, sim.getPlayerPose());
  }

  /** 窗户交互统一入口：窗框几何（room.ts 同源）→ 窗前合法近邻站位与备选 → 统一接近生命周期（走不到不切状态） */
  private approachWindowAndPerform(
    zone: HomeZoneId,
    target: SceneEntityRef,
    actionId: string,
    onArrived: (token: number) => void,
  ): void {
    const win = homeWindowFrame(zone);
    const { stand, alternates } = this.resolveApproachStands(windowApproachAnchors(zone));
    this.approachAndPerform(
      target,
      stand,
      win.x + win.w / 2,
      actionId,
      onArrived,
      { alternates },
    );
  }

  /**
   * 统一接近与动作事务管线（§4.1 & §18.5 / 57 号 R3）：
   * 1. 先解除旧坐卧/入浴绑定（若目标不同）；
   * 2. 分配事务 token 与交互令牌，取消旧未提交回调；
   * 3. 连续寻路接近（>220u 自动轻快小跑 + 目标脚下高亮圈），彻底无瞬移；
   * 4. 不可达 / 途中取消 / 被新意图抢占时绝不执行回调，事务如实 fail / cancel。
   */
  private approachAndPerform(
    target: SceneEntityRef,
    approachPt: { x: number; y: number },
    faceX: number,
    actionId: string,
    onArrived: (token: number) => void,
    opts?: {
      preserveOccupiedId?: string;
      reachTolerance?: number;
      alternates?: readonly { x: number; y: number }[];
      voice?: InteractionVoiceRefs;
      voicePort?: InteractionVoicePort;
      reserve?: InteractionReserveSpec;
    },
  ): void {
    const legacyToken = this.beginApproach(opts?.preserveOccupiedId);
    const runtime = this.runtime;
    if (!runtime) {
      // 没有场景运行时（纯单元环境）：保持原地执行
      if (this.root.isConnected && isTokenCurrent(this.interaction, legacyToken)) onArrived(legacyToken);
      return;
    }
    const sim = this.sim;
    const lifecycle = new InteractionLifecycle({
      actions: runtime.actions,
      occupancy: runtime.occupancy,
      voice: opts?.voicePort ?? this.defaultInteractionVoice(),
      walk: sim
        ? (req: InteractionWalkRequest) =>
            sim.walkPlayerToPoint(req.stand ?? approachPt, req.faceX ?? faceX, req.onArrive, {
              alternates: req.alternates,
              reachTolerance: req.reachTolerance,
              destRingAt: req.destRingAt,
              onCancel: req.onCancel,
              onUnreachable: req.onUnreachable ? (pt) => req.onUnreachable?.(pt) : undefined,
            })
        : null,
    });
    lifecycle.run({
      actorId: 'player',
      target,
      actionId,
      stand: approachPt,
      faceX,
      alternates: opts?.alternates,
      reachTolerance: opts?.reachTolerance,
      reserve: opts?.reserve,
      voice: opts?.voice,
      isCurrent: () => this.root.isConnected && isTokenCurrent(this.interaction, legacyToken),
      perform: (ctx) => onArrived(ctx.token),
      onSettled: (outcome) => {
        if (outcome.status === 'unreachable') this.interaction = cancelActiveGesture(this.interaction);
      },
    });
  }

  /**
   * 57 号 R3：走到一件已摆放家具旁再执行（接近点来自实体注册表锚点）。
   * 以前家具 / 相框各写一套 walkPlayerToFurniture 回调：没有事务、没有取消语义、不可达时也不结算。
   */
  private approachFurnitureAndPerform(
    placed: PlacedFurniture,
    target: SceneEntityRef,
    actionId: string,
    onArrived: (token: number) => void,
    opts?: { voice?: InteractionVoiceRefs; voicePort?: InteractionVoicePort; reserve?: InteractionReserveSpec },
  ): void {
    const legacyToken = this.beginApproach();
    const runtime = this.runtime;
    if (!runtime) {
      if (this.root.isConnected && isTokenCurrent(this.interaction, legacyToken)) onArrived(legacyToken);
      return;
    }
    const sim = this.sim;
    const lifecycle = new InteractionLifecycle({
      actions: runtime.actions,
      occupancy: runtime.occupancy,
      voice: opts?.voicePort ?? this.defaultInteractionVoice(),
      walk: sim
        ? (req: InteractionWalkRequest) =>
            sim.walkPlayerToFurniture(placed, req.onArrive, {
              onCancel: req.onCancel,
              onUnreachable: req.onUnreachable ? () => req.onUnreachable?.() : undefined,
            })
        : null,
    });
    lifecycle.run({
      actorId: 'player',
      target,
      actionId,
      reserve: opts?.reserve,
      voice: opts?.voice,
      isCurrent: () => this.root.isConnected && isTokenCurrent(this.interaction, legacyToken),
      perform: (ctx) => onArrived(ctx.token),
      onSettled: (outcome) => {
        if (outcome.status === 'unreachable') this.interaction = cancelActiveGesture(this.interaction);
      },
    });
  }

  /** 统一内置物品功能执行器：全部走连续接近状态机，彻底删除 >260 瞬移与提前弹窗 */
  private umbrellaActions(atRack:boolean): ObjectMenuConfig['actions'] {
    const phys=physicalOfSave(this.game.s);
    const slot=umbrellaSlot(phys);
    const action=(hand:HandSlot,op:UmbrellaAction,en:string,zh:string)=>({
      id:'umbrella_'+op+'_'+hand,icon:'☂️',en,zh,
      disabled:this.changingUmbrella || (op==='take' && Boolean(phys.hands[hand] || phys.hands.twoHandTool)),
      onClick:()=>void this.useUmbrella(hand,op)
    });
    if (!slot) return atRack ? [action('left_hand','take','Take with left hand','左手拿伞'),action('right_hand','take','Take with right hand','右手拿伞')] : [];
    const held=phys.hands[slot];
    if (held?.kind!=='umbrella') return [];
    return [held.open ? action(slot,'close','Close umbrella','收伞'):action(slot,'open','Open umbrella','撑伞'),
      ...(atRack?[action(slot,'return','Put it back','放回伞架')]:[])];
  }

  /**
   * 57 号 R3：拿伞 / 放回伞架必须真的站在伞架旁——以前离得远就**静默 return**（手工近距判断，
   * 点了没反应也没有任何反馈）。现在离得远先走统一生命周期走近，走不到 / 取消就如实结算，不提交。
   */
  private useUmbrella(slot:HandSlot,action:UmbrellaAction) {
    if (this.changingUmbrella || !this.root.isConnected) return;
    const rack=BUILT_IN_HOME_OBJECT_MAP.get('entryway_umbrella_rack')!;
    const pos=this.sim?.getPlayerPose();
    const needsRack=action==='take'||action==='return';
    const far=!pos || Math.hypot(pos.x-rack.standX,pos.y-rack.standY)>36;
    if (needsRack && far && this.sim) {
      this.approachAndPerform(
        { sceneId:'home', kind:'builtin', id:'entryway_umbrella_rack' },
        { x: rack.standX, y: rack.standY },
        rack.x,
        'umbrella_'+action,
        () => { void this.submitUmbrella(slot, action); },
      );
      return;
    }
    void this.submitUmbrella(slot, action);
  }

  private async submitUmbrella(slot:HandSlot,action:UmbrellaAction) {
    if (this.changingUmbrella || !this.root.isConnected) return;
    const pos=this.sim?.getPlayerPose();
    this.changingUmbrella=true;
    try {
      if (shouldUseServerEconomy(this.game)) {
        const res=await economyGateway.submit(this.game,{kind:'umbrella',action,slot});
        if (!res.ok) {toast(res.messageZh,'info');return;}
      } else if (!await this.game.do({type:'umbrella',action,slot})) return;
      if (!this.root.isConnected) return;
      this.draw();
      this.game.audio.pop();
      if(pos) this.speakGroupAndBubble(pos.x,pos.y-132,'umbrella_'+action,'☂️','umbrella');
    } finally {this.changingUmbrella=false;}
  }

  private interactBuiltIn(propId: string): void {
    const obj = BUILT_IN_HOME_OBJECT_MAP.get(propId);
    if (!obj) return;
    if (obj.fn === 'sit_chair' && this.activeSeat?.id !== obj.id && !this.chairAvailable(obj.id)) return;
    const line = this.voiceQueue?.inspect(builtInInspectionOf(obj));
    if (line) this.showBubbleAt(obj.x, Math.max(54, obj.y - 96), line.en, line.zh, '🔊', 'word-click', false);
    const targetRef: SceneEntityRef = { sceneId: 'home', kind: 'builtin', id: propId };

    // 已占用同一对象时（如起身/出浴/起床）无需重新寻路，直接原地执行离开姿态
    const alreadyOccupyingThis =
      (obj.fn === 'sleep_bed' && this.sleepBed?.id === obj.id) ||
      ((obj.fn === 'sit_chair' || obj.fn === 'use_toilet' || obj.fn === 'take_bath' || obj.fn === 'swim_pool') &&
        this.activeSeat?.id === obj.id);

    const performPhysical = (txToken: number) => {
      if (obj.fn==='shoe_cabinet') {
        this.openWardrobeUnifiedPanel('builtin:'+obj.id,obj.x,obj.y);
        return;
      }
      if (obj.fn==='umbrella_rack') {
        this.openObjectMenu(()=>({targetId:'builtin:'+obj.id,titleEn:obj.wordEn,titleZh:obj.wordZh,icon:'☂️',languageMode:this.game.s.settings.languageMode,worldX:obj.x,worldY:obj.y,actions:this.umbrellaActions(true)}));
        return;
      }
      if (['take_bath','swim_pool','sleep_bed'].includes(obj.fn) && umbrellaSlot(physicalOfSave(this.game.s))) {
        toast('请先把伞放回玄关伞架','info'); return;
      }
      if (propId === 'entryway_mat') {
        this.game.audio.sparkle();
        this.speakGroupAndBubble(obj.x, obj.y - 44, 'welcome_mat', '🏡', 'doormat');
        return;
      }

      if (obj.fn === 'bag_rack' || propId === 'entryway_bag_rack') {
        const hook = this.pendingRackHook;
        this.pendingRackHook = null;
        this.openEntrywayRackMenu(obj.x, obj.y, hook);
        return;
      }

      if (obj.fn === 'town_guide_book' || propId === 'town_guide_book') {
        this.game.audio.page();
        openTownGuideBook(this.game);
        return;
      }

      if (propId === 'bedroom_nightstand') {
        this.toggleBedroomLamp();
        return;
      }

      if (obj.fn === 'open_fridge') {
        const ref: SceneEntityRef = { sceneId: 'home', kind: 'builtin', id: obj.id };
        this.openObjectMenu(() => {
          const isOpen = this.runtime?.entityState.isOpen(ref) ?? false;
          return buildFridgeMenu(this.createMenuHost(), `builtin:${obj.id}`, obj.wordEn, obj.wordZh, obj.x, obj.y, isOpen);
        });
        return;
      }
      if (obj.fn === 'cook_stove') {
        this.openObjectMenu(() =>
          buildStoveMenu(this.createMenuHost(), `builtin:${obj.id}`, obj.wordEn, obj.wordZh, obj.x, obj.y),
        );
        return;
      }
      if (obj.fn === 'dining_table') {
        this.openObjectMenu(() => buildDiningMenu(this.createMenuHost(), obj.x, obj.y));
        return;
      }

      if (obj.fn === 'exit_door') {
        if (this.game.s.inventory.physical?.hands.twoHandTool?.kind === 'tray') {
          toast(bilingual('Put down the tray before leaving.', '出门前先把托盘放回厨房。', this.game.s.settings.languageMode), 'info');
          return;
        }
        // 抵达门前 → 开门 → 人物跨过门槛 → 短转场进入小镇（全程校验 token，途中取消绝不离场）
        this.runtime?.entityState.patch(targetRef, { doorOpen: true });
        this.runtime?.pose.enterExiting(targetRef, { x: obj.x, y: obj.standY - 26 }, 'up');
        this.sim?.setPlayerPose(obj.x, obj.standY - 26, 'up', { lock: true, exact: true });
        this.game.audio.click();
        this.speakGroupAndBubble(obj.x, 76, 'exit', '🚪', 'door');
        this.draw();
        this.scope.after(360, () => {
          if (!this.root.isConnected) return;
          if (this.runtime && !this.runtime.actions.isCurrent('player', txToken) && this.runtime.pose.current.posture !== 'exiting') return;
          preparePortalTransition(this.game.s.profile.characterId, 'home', 'home_front_door');
          this.game.goScene('town', { preserveVoice: true });
        });
        return;
      }

      if (propId === 'wardrobe') {
        const nextOpen = !this.interaction.wardrobeOpen;
        this.setWardrobeOpenState(nextOpen);
        const en = nextOpen ? 'Try on a dress!' : 'Close the wardrobe.';
        const zh = nextOpen ? '衣柜打开啦！点或拖衣服试试看～' : '关上衣柜啦～';
        this.showBubbleAt(obj.x + 26, 128, en, zh, '🔊', 'wardrobe');
        this.speakThrottled(nextOpen ? 'Open the wardrobe.' : 'Close the wardrobe.');
        return;
      }

      if (propId === 'mirror') {
        this.twirlAt('builtin:mirror', obj.x, obj.y);
        return;
      }

      if (obj.fn === 'sleep_bed') {
        const alreadyOnThisBed = this.sleepBed?.id === obj.id;
        if (alreadyOnThisBed) {
          this.wakePlayerFromCurrentBed(true);
        } else {
          const beds = collectAllBeds(this.defs, this.room.furniture);
          const desc = beds.find((b) => b.sleepBed.id === obj.id);
          if (desc) this.enterBed(desc);
        }
        return;
      }

      if (obj.fn === 'sit_chair') {
        const alreadySitting = this.activeSeat?.id === obj.id;
        if (!alreadySitting && !this.chairAvailable(obj.id)) return;
        this.sleepBed = null;
        if (alreadySitting) {
          const exitPt = this.runtime?.pose.release() ?? { x: obj.standX, y: obj.standY };
          this.activeSeat = null;
          this.charAction = 'stand';
          this.sim?.setPlayerPose(exitPt.x, exitPt.y, 'down', { lock: false });
          this.game.audio.pop();
          this.speakGroupAndBubble(obj.x, obj.y - 84, 'stand', '😊', 'chair');
        } else {
          const pose = resolveChairSeatPose({
            chairFacing: obj.seatFacing ?? 'down',
            seatX: obj.seatX ?? obj.x,
            seatY: obj.seatY ?? obj.y,
            chairSortY: obj.sortY,
            seatKind: 'chair',
          });
          this.activeSeat = { id: obj.id, x: pose.x, y: pose.y, facing: pose.facing, kind: 'chair', sortY: pose.sortY };
          this.charAction = 'stand';
          this.runtime?.pose.enterSeat({
            targetRef,
            seatKind: 'chair',
            anchor: { x: pose.x, y: pose.y },
            exitAnchor: { x: obj.standX, y: obj.standY },
            facing: pose.facing,
            sortY: pose.sortY,
          });
          this.sim?.setPlayerPose(pose.x, pose.y, pose.facing, { lock: true, exact: true });
          this.game.audio.pop();
          this.speakGroupAndBubble(obj.x, obj.y - 92, 'sit', '🪑', 'chair');
        }
        this.draw();
        return;
      }

      // ───────── 50 号：院子 ─────────
      if (obj.fn === 'auto_door') {
        this.speakGroupAndBubble(obj.x + 46, 150, 'auto_door', '🚪', 'garden');
        return;
      }
      if (obj.fn === 'swim_pool') {
        this.openObjectMenu(() => buildPoolMenu(this.createMenuHost(), obj.x, obj.y));
        return;
      }
      if (obj.fn === 'pet_house') {
        this.openObjectMenu(() => buildPetHouseMenu(this.createMenuHost(), obj.x, obj.y));
        return;
      }
      if (obj.fn === 'wish_fountain') {
        this.openWeatherFairyPanel(obj);
        return;
      }
      if (obj.fn === 'use_swing') {
        this.openObjectMenu(() => buildSwingMenu(this.createMenuHost(), obj.x, obj.y));
        return;
      }
      if (obj.fn === 'garden_deco') {
        this.game.audio.sparkle();
        return;
      }

      if (obj.fn === 'wash_hands') {
        this.openObjectMenu(() => buildSinkMenu(this.createMenuHost(), obj.x, obj.y));
        return;
      }

      if (obj.fn === 'wipe_face') {
        this.executeTowelWipeFace();
        return;
      }

      if (obj.fn === 'use_toilet') {
        this.openObjectMenu(() => this.toiletMenu(obj));
        return;
      }

      if (obj.fn === 'take_bath') {
        this.openObjectMenu(() => buildBathtubMenu(this.createMenuHost(), obj.x, obj.y));
      }
    };

    if (alreadyOccupyingThis) {
      // 57 号 R3：已经在位（起身 / 出浴 / 起床）也走同一条生命周期，只是没有走位端口——不再手写 begin / settle
      const runtime = this.runtime;
      if (!runtime) {
        performPhysical(0);
        return;
      }
      new InteractionLifecycle({
        actions: runtime.actions,
        occupancy: runtime.occupancy,
        voice: this.defaultInteractionVoice(),
        walk: null,
      }).run({
        actorId: 'player',
        target: targetRef,
        actionId: obj.fn,
        perform: (ctx) => {
          performPhysical(ctx.token);
        },
      });
      return;
    }

    this.approachAndPerform(
      targetRef,
      { x: obj.standX, y: obj.standY },
      obj.x,
      obj.fn,
      performPhysical,
      {
        preserveOccupiedId: obj.id,
      },
    );
  }

  /** 点一下（或按回车）家具：能开关的就开关，挂钟报时，玩具箱/梳妆镜/相片墙弹出对应轻量动作条 */
  private activate(p: PlacedFurniture, def: FurnitureDef, node: SVGGElement): void {
    if (def.id === 'clock') {
      const now = new Date();
      const hh = now.getHours();
      const mm = now.getMinutes();
      const h12 = hh % 12 || 12;
      const clockText = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
      burst(node);
      this.game.audio.click();
      this.game.speakActionSpeech(wallClockSpeechId(h12, mm));
      if (this.isLiveHome) {
        this.showFurnitureBubble(p, def, `It's ${clockText}!`, `现在是 ${clockText}`, '🕒');
        this.activeDockKind = 'clock';
        this.dock?.open({
          id: 'clock',
          titleEn: clockText,
          titleZh: '猫咪挂钟',
          avatar: h('span', { style: { fontSize: '26px' } }, '🕒'),
          items: [
            {
              id: 'clock-replay',
              icon: '🔊',
              en: 'Listen Again',
              zh: '再听报时',
              variant: 'purple',
              onClick: () => this.game.speakActionSpeech(wallClockSpeechId(h12, mm)),
            },
            {
              id: 'clock-tea',
              icon: '☕️',
              en: 'Tea Time',
              zh: '茶会时钟',
              variant: 'pink',
              onClick: () => {
                this.closeAllDocks();
                if (this.game.isUnlocked('garden')) this.game.goScene('garden');
                else toast('先去星光时尚馆和甜品魔法屋玩一圈，就能解锁魔法花园的茶会时钟啦！', 'info');
              },
            },
          ],
          languageMode: this.game.s.settings.languageMode,
          onClose: () => {
            this.activeDockKind = null;
            this.layoutHandle?.measure();
          },
        });
        this.layoutHandle?.measure();
      } else {
        toast(`🕒 ${clockText}`, 'gentle');
      }
      return;
    }

    if (this.isLiveHome && def.id === 'toybox') {
      this.interact(p, def);
      this.openToyBoxDock();
      return;
    }

    if (this.isLiveHome && def.id === 'photo_wall') {
      burst(node);
      this.game.audio.click();

      this.openPhotoWallDock();
      return;
    }

    const mappedSpec = (HOME_FURNITURE_ACTION_MAP as Record<string, { kind: string; actions: readonly string[] }>)[def.id];
    const hasMappedAction = Boolean(mappedSpec && mappedSpec.actions.some((a) => a !== 'inspect' && a !== 'place' && a !== 'pick'));
    if (def.id==='teddy' || def.interactive.length || hasMappedAction) {
      this.interact(p, def);
    } else {
      if (!this.isLiveHome) this.game.speakAction(def.en);
    }
  }

  private interact(p: PlacedFurniture, def: FurnitureDef): void {
    const game = this.game;
    const fn = functionOfFurniture(def);

    // 统一物品功能分发（B11 修复：购买与内置同类家具共享能力、就近分页菜单与独立实例状态）
    const fx = (p.x + def.w * 0.5) * CELL;
    const fy = (WALL_ROWS + p.y + def.h * 0.5) * CELL;
    if (this.isLiveHome && fn==='teddy') {
      this.openObjectMenu(()=>({targetId:'furn:'+p.instanceId,worldX:fx,worldY:fy,titleEn:def.en,titleZh:def.name,icon:'🧸',languageMode:game.s.settings.languageMode,
        actions:[{id:'hug',icon:'🤗',en:'Hug',zh:'抱抱',onClick:()=>{
          if (!this.room.furniture.some(f=>f.instanceId===p.instanceId && f.furnitureId==='teddy')) return;
          if (!hasBothHandsFree(physicalOfSave(game.s)) || this.interaction.pickedItemId) {toast('请先空出双手','info');return;}
          this.hugging=p.instanceId;
          this.triggerPlayerGesture('hug_teddy',1500);
          this.speakGroupAndBubble(fx,fy-92,'hug','🧸','hug');
        }}]}));
      return;
    }
    if (this.isLiveHome && fn === 'open_fridge') {
      const ref: SceneEntityRef = { sceneId: 'home', kind: 'furniture', id: p.instanceId };
      this.openObjectMenu(() => {
        const isOpen = this.runtime?.entityState.isOpen(ref) ?? false;
        return buildFridgeMenu(this.createMenuHost(), `furn:${p.instanceId}`, def.en, def.name, fx, fy, isOpen);
      });
      return;
    }
    if (this.isLiveHome && fn === 'cook_stove') {
      this.openObjectMenu(() => buildStoveMenu(this.createMenuHost(), `furn:${p.instanceId}`, def.en, def.name, fx, fy));
      return;
    }
    if (this.isLiveHome && (fn === 'wardrobe' || fn === 'vanity' || fn === 'dress_up')) {
      const ref: SceneEntityRef = { sceneId: 'home', kind: 'furniture', id: p.instanceId };
      this.openObjectMenu(() => {
        const isOpen = this.runtime?.entityState.isOpen(ref) ?? false;
        return buildWardrobeOrVanityMenu(this.createMenuHost(), `furn:${p.instanceId}`, def, fn === 'vanity', isOpen, fx, fy);
      });
      return;
    }
    if (this.isLiveHome && fn === 'mirror') {
      this.twirlAt(`furn:${p.instanceId}`, fx, fy, def.id === 'pet_mirror' ? 'mirror_pet' : 'mirror');
      return;
    }
    if (this.isLiveHome && fn === 'toybox') {
      const ref: SceneEntityRef = { sceneId: 'home', kind: 'furniture', id: p.instanceId };
      const nextOpen = this.runtime ? this.runtime.entityState.toggleBool(ref, 'open') : true;
      game.audio.pop();
      const out = this.voiceQueue?.speakActionGroup(nextOpen ? 'open' : 'close');
      this.showFurnitureBubble(
        p,
        def,
        out?.en ?? (nextOpen ? 'Let me open it.' : "Let's close it."),
        out?.zh ?? (nextOpen ? `打开${def.name}啦！` : `合上${def.name}啦！`),
        '🎁',
      );
      this.draw();
      return;
    }
    if (this.isLiveHome && fn === 'tent') {
      // 星星帐篷同时支持开关小夜灯与进帐篷坐下，走统一 EntityInteractionPanel
      const targetId = `furn:${p.instanceId}`;
      const isSeated = this.activeSeat?.id === targetId;
      this.openObjectMenu(() => {
        const curPlaced = this.room.furniture.find((item) => item.instanceId === p.instanceId) ?? p;
        const lightOn = Boolean(curPlaced.state.on);
        const seatedNow = this.activeSeat?.id === targetId;
        return {
          targetId,
          titleEn: def.en,
          titleZh: def.name,
          icon: '⛺',
          languageMode: game.s.settings.languageMode,
          worldX: fx,
          worldY: fy - 36,
          worldWidth: def.w * CELL,
          worldHeight: def.h * CELL,
          onListenNoun: () => {
            this.voiceQueue?.speakNoun(def.en, def.name);
            this.showFurnitureBubble(curPlaced, def, def.en, def.name, '⛺');
          },
          actions: [
            {
              id: lightOn ? 'light_off' : 'light_on',
              icon: lightOn ? '🌙' : '💡',
              en: lightOn ? 'Light Off' : 'Light On',
              zh: lightOn ? '关小灯' : '开小灯',
              variant: 'gold',
              active: lightOn,
              onClick: () => {
                const nextOn = !lightOn;
                game.audio.pop();
                void game
                  .do({ type: 'setFurnitureState', room: this.roomId, instanceId: p.instanceId, state: { on: nextOn } })
                  .then((ok) => {
                    if (!ok || !this.root.isConnected) return;
                    const out = this.voiceQueue?.speakActionGroup(nextOn ? 'light_on' : 'light_off');
                    this.showFurnitureBubble(curPlaced, def, out?.en ?? (nextOn ? 'Let me turn on the light.' : 'Let me turn off the light.'), out?.zh ?? (nextOn ? '开灯啦！' : '关灯啦！'), nextOn ? '💡' : '🌙');
                  });
              },
            },
            {
              id: seatedNow ? 'stand' : 'sit',
              icon: seatedNow ? '😊' : '🛋️',
              en: seatedNow ? 'Stand Up' : 'Sit Inside',
              zh: seatedNow ? '站起来' : '坐进帐篷',
              variant: 'pink',
              active: seatedNow,
              onClick: () => {
                if (seatedNow) {
                  const exitPt = this.runtime?.pose.release() ?? { x: fx, y: Math.min(344, fy + 28) };
                  this.activeSeat = null;
                  this.charAction = 'stand';
                  this.sim?.setPlayerPose(exitPt.x, exitPt.y, 'down', { lock: false });
                  const out = this.voiceQueue?.speakActionGroup('stand');
                  this.showFurnitureBubble(curPlaced, def, out?.en ?? 'I am standing up.', out?.zh ?? '站起来啦！', '😊');
                } else {
                  const spec = chairSeatSpec(def, curPlaced);
                  const chairSortY = (curPlaced.y + WALL_ROWS + sizeOf(def, curPlaced.rotation).h) * CELL + curPlaced.z * 0.1;
                  const pose = resolveChairSeatPose({
                    chairFacing: spec.facing, seatX: spec.x, seatY: spec.y, chairSortY, seatKind: 'chair',
                  });
                  const exitPt = { x: pose.x, y: Math.min(344, pose.y + 30) };
                  this.sleepBed = null;
                  this.activeSeat = { id: targetId, x: pose.x, y: pose.y, facing: pose.facing, kind: 'chair', sortY: pose.sortY };
                  this.charAction = 'stand';
                  this.runtime?.pose.enterSeat({
                    targetRef: { sceneId: 'home', kind: 'furniture', id: p.instanceId },
                    seatKind: 'chair',
                    anchor: { x: pose.x, y: pose.y },
                    exitAnchor: exitPt,
                    facing: pose.facing,
                    sortY: pose.sortY,
                  });
                  this.sim?.setPlayerPose(pose.x, pose.y, pose.facing, { lock: true, exact: true });
                  const out = this.voiceQueue?.speakActionGroup('sit');
                  this.showFurnitureBubble(curPlaced, def, out?.en ?? "I'd like to sit down.", out?.zh ?? `坐进${def.name}啦！`, '⛺');
                }
                game.audio.pop();
                this.draw();
              },
            },
          ],
        };
      });
      void isSeated;
      return;
    }
    if (this.isLiveHome && fn === 'curtains') {
      const nextOpen = !p.state.open;
      game.audio.pop();
      void game
        .do({ type: 'setFurnitureState', room: this.roomId, instanceId: p.instanceId, state: { open: nextOpen } })
        .then((ok) => {
          if (!ok || !this.root.isConnected) return;
          const out = this.voiceQueue?.speakActionGroup(nextOpen ? 'curtain_open' : 'curtain_close');
          this.showFurnitureBubble(p, def, out?.en ?? (nextOpen ? 'Open the curtains.' : 'Close the curtains.'), out?.zh ?? (nextOpen ? '拉开窗帘啦！' : '拉上窗帘啦！'), '🪟');
        });
      return;
    }
    if (this.isLiveHome && fn === 'bookshelf') {
      game.audio.page();
      const out = this.voiceQueue?.speakActionGroup('read_book');
      this.showFurnitureBubble(p, def, out?.en ?? "Let's read a book.", out?.zh ?? '来看本故事书吧！', '📖');
      return;
    }
    if (this.isLiveHome && fn === 'pet_fountain') {
      // 43 号 H09：饮水台——小伙伴自己走过来低头喝 3 秒，不再只是翻一个开关
      this.offerPetDrink(p, def);
      return;
    }
    if (this.isLiveHome && fn === 'pet_item') {
      const mapped = (HOME_FURNITURE_ACTION_MAP as Record<string, { kind: string; actions: readonly string[] }>)[def.id];
      const nextActive = !p.state.on;
      const actionGroup =
        def.id === 'petbed' || def.id === 'dog_cushion' || def.id === 'duck_nest'
          ? nextActive ? 'pet_sleep' : 'pet_wake'
          : mapped?.actions[0] ?? 'pet_play';
      game.audio.petCall(game.s.pet.kind);
      void game
        .do({ type: 'setFurnitureState', room: this.roomId, instanceId: p.instanceId, state: { on: nextActive } })
        .then((ok) => {
          if (!ok || !this.root.isConnected) return;
          const out = this.voiceQueue?.speakActionGroup(actionGroup);
          this.showFurnitureBubble(p, def, out?.en ?? "Let's play!", out?.zh ?? `陪小伙伴玩${def.name}！`, '🐾');
        });
      return;
    }
    if (this.isLiveHome && fn === 'sleep_bed') {
      const targetId = `furn:${p.instanceId}`;
      const alreadySleepingHere = this.sleepBed?.id === targetId;
      if (alreadySleepingHere) {
        this.wakePlayerFromCurrentBed(true);
      } else {
        const spec = bedSleepSpec(def, p, '#F472B6', '#DB2777');
        this.enterBed({
          sleepBed: spec,
          wakePoint: { x: spec.centerX, y: Math.min(344, spec.bottomY + 18) },
          labelEn: def.en || 'Bed',
          labelZh: def.name,
        });
      }
      void game.emit({ type: 'interact', key: alreadySleepingHere ? 'wake' : 'sleep' });
      return;
    }
    if (this.isLiveHome && fn === 'sit_chair') {
      const targetId = `furn:${p.instanceId}`;
      const alreadyHere = this.activeSeat?.id === targetId;
      this.sleepBed = null;
      if (alreadyHere) {
        const exitPt = this.runtime?.pose.release() ?? { x: this.sim?.getPlayerPose().x ?? 185, y: Math.min(344, (this.sim?.getPlayerPose().y ?? 292) + 24) };
        this.activeSeat = null;
        this.charAction = 'stand';
        this.sim?.setPlayerPose(exitPt.x, exitPt.y, 'down', { lock: false });
        const out = this.voiceQueue?.speakActionGroup('stand');
        this.showFurnitureBubble(p, def, out?.en ?? 'I am ready to play!', out?.zh ?? '站起来啦！', '😊');
      } else {
        const spec = chairSeatSpec(def, p);
        const chairSortY = (p.y + WALL_ROWS + sizeOf(def, p.rotation).h) * CELL + p.z * 0.1;
        const pose = resolveChairSeatPose({
          chairFacing: spec.facing, seatX: spec.x, seatY: spec.y, chairSortY, seatKind: 'chair',
        });
        const exitPt = this.sim?.getPlayerPose() ?? { x: pose.x, y: Math.min(344, pose.y + 30) };
        this.activeSeat = { id: targetId, x: pose.x, y: pose.y, facing: pose.facing, kind: 'chair', sortY: pose.sortY };
        this.charAction = 'stand';
        this.runtime?.pose.enterSeat({
          targetRef: { sceneId: 'home', kind: 'furniture', id: p.instanceId },
          seatKind: 'chair',
          anchor: { x: pose.x, y: pose.y },
          exitAnchor: exitPt,
          facing: pose.facing,
          sortY: pose.sortY,
        });
        this.sim?.setPlayerPose(pose.x, pose.y, pose.facing, { lock: true, exact: true });
        const out = this.voiceQueue?.speakActionGroup('sit');
        this.showFurnitureBubble(p, def, out?.en ?? 'Have a seat!', out?.zh ?? `坐上${def.name}啦！`, '🛋️');
      }
      game.audio.pop();
      this.draw();
      return;
    }

    // 全量老家具动作句绑定（Doc 37 §4：禁止名词冒充动作句，所有实际动作走统一语音变体组）
    const key = def.interactive[0] ?? (fn === 'tea' ? 'tea' : fn === 'flower_stand' ? 'bloom' : fn === 'pet_tub' ? 'bubbles' : fn === 'container' ? 'open' : '');
    if (key === 'mirror') {
      toast(this.label('Try makeup at Starry Fashion House.', '去星光时尚馆的美妆镜试妆吧。'), 'info');
      return;
    }
    if (key === 'music' || key === 'bake') {
      if (key === 'music') {
        const nextPlaying = !p.state.on;
        if (nextPlaying && this.isLiveHome) {
          game.audio.playRandomNurserySong();
        } else {
          game.audio.stopSong?.();
        }
        void game
          .do({ type: 'setFurnitureState', room: this.roomId, instanceId: p.instanceId, state: { on: nextPlaying } })
          .then((ok) => {
            if (!ok || !this.root.isConnected) return;
            const out = this.voiceQueue?.speakActionGroup(nextPlaying ? 'music_play' : 'music_stop');
            if (this.isLiveHome) {
              this.showFurnitureBubble(p, def, out?.en ?? (nextPlaying ? "Let's play some music." : "I'll stop the music."), out?.zh ?? (nextPlaying ? '八音盒响起来啦！' : '停下音乐啦！'), '🎵');
            }
          });
      } else {
        game.audio.sparkle();
        const out = this.voiceQueue?.speakActionGroup('cook');
        if (this.isLiveHome) {
          this.showFurnitureBubble(p, def, out?.en ?? "Let's cook something yummy!", out?.zh ?? '一起来做美食吧！', '🍳');
        }
      }
      this.draw();
      return;
    }

    const state = p.state;
    const next: Record<string, boolean> = {};
    let eventKey = '';
    let groupId = '';
    let fallbackEn = def.en;
    let zhBubble = def.name;
    let iconBubble = '✨';

    switch (key) {
      case 'sleep':
        next.sleeping = !state.sleeping;
        this.hideCharOnBed = next.sleeping;
        this.charAction = next.sleeping ? 'sleep' : 'stand';
        eventKey = next.sleeping ? 'sleep' : 'wake';
        groupId = next.sleeping ? 'sleep' : 'wake';
        fallbackEn = next.sleeping ? 'Time for bed.' : 'Wake up!';
        zhBubble = next.sleeping ? '晚安睡觉觉～' : '起床啦！';
        iconBubble = next.sleeping ? '💤' : '☀️';
        break;
      case 'light':
        next.on = !state.on;
        groupId = next.on ? 'light_on' : 'light_off';
        fallbackEn = next.on ? 'Turn on the light.' : 'Turn off the light.';
        zhBubble = next.on ? '开灯啦！' : '关灯啦！';
        iconBubble = next.on ? '💡' : '🌙';
        break;
      case 'open':
        next.open = !state.open;
        groupId = next.open ? 'open' : 'close';
        fallbackEn = (next.open ? 'Open the ' : 'Close the ') + def.en;
        zhBubble = next.open ? `打开${def.name}` : `关上${def.name}`;
        iconBubble = next.open ? '📂' : '📦';
        break;
      case 'sit':
        next.sitting = !state.sitting;
        groupId = next.sitting ? 'sit' : 'stand';
        fallbackEn = (next.sitting ? 'Sit on the ' : 'Stand up from the ') + def.en;
        zhBubble = next.sitting ? `坐上${def.name}` : '站起来啦！';
        iconBubble = '🛋️';
        break;
      case 'tea':
        next.tea = !state.tea;
        groupId = next.tea ? 'tea_set' : 'tea_clear';
        fallbackEn = next.tea ? "Let's set out the tea set." : "Let's put the tea set away.";
        zhBubble = next.tea ? '摆好下午茶啦！' : '收好茶具啦！';
        iconBubble = '☕️';
        break;
      case 'bloom':
        next.bloom = !state.bloom;
        groupId = next.bloom ? 'bloom' : 'fold';
        fallbackEn = next.bloom ? "Let's watch the flowers open." : "Let's close the flowers.";
        zhBubble = next.bloom ? '鲜花盛开啦！' : '花朵合上啦！';
        iconBubble = '🌸';
        break;
      case 'bubbles':
        next.bubbles = !state.bubbles;
        groupId = next.bubbles ? 'bubbles_on' : 'bubbles_off';
        fallbackEn = next.bubbles ? "Let's make some bubbles." : "Let's stop the bubbles.";
        zhBubble = next.bubbles ? '好多彩虹泡泡！' : '泡泡收好啦！';
        iconBubble = '🧼';
        if (next.bubbles && this.sim) {
          const t = artTransform(def, p);
          this.sim.spawnBathBubbles(t.x + def.artW / 2, t.y + 10, 6);
        }
        break;
    }
    game.audio.pop();
    void game
      .do({ type: 'setFurnitureState', room: this.roomId, instanceId: p.instanceId, state: next })
      .then((ok) => {
        if (!ok || !this.root.isConnected) return;
        const out = groupId && this.voiceQueue ? this.voiceQueue.speakActionGroup(groupId) : null;
        if (!out) game.speakAction(fallbackEn);
        if (this.isLiveHome) {
          this.showFurnitureBubble(p, def, out?.en ?? fallbackEn, out?.zh ?? zhBubble, iconBubble);
        }
        if (eventKey) void game.emit({ type: 'interact', key: eventKey });
      });
  }

  /**
   * 43 号 H09：宠物饮水台。
   * - 小伙伴从自己的位置沿可行走地面走到饮水台的接近点（findFurnitureApproach），面向它低头喝 3 秒（pet_drink）；
   * - 人来说一句（pet_drink 语音组：Here is some water for you. / It's time for a drink.），小伙伴只叫一声，不说话；
   * - 走不过去（被围住）时只提示「过不去」，不假装喝到；不发金币、不改存档。
   */
  private offerPetDrink(p: PlacedFurniture, def: FurnitureDef): void {
    const game = this.game;
    const sim = this.sim;
    if (!sim) return;
    this.closeAllDocks();
    if (game.s.pet.sleeping) {
      this.showFurnitureBubble(p, def, 'Time for bed.', '小伙伴睡得正香，等它醒了再喝水吧～', '💤');
      return;
    }
    game.audio.click();
    sim.walkPetToFurniture(
      p,
      () => {
        if (!this.root.isConnected) return;
        const out = this.voiceQueue?.speakActionGroup('pet_drink');
        this.showFurnitureBubble(p, def, out?.en ?? 'Here is some water for you.', out?.zh ?? '给你喝点清水吧。', '💧');
        // 小伙伴：叫一声 + 低头喝水 3 秒（没有文字气泡，动物不拟人说话）
        game.audio.petCall(game.s.pet.kind);
        sim.triggerPetReact('drink');
        this.happyUntil = Date.now() + 3200;
      },
      () => {
        if (!this.root.isConnected) return;
        const out = this.voiceQueue?.speakActionGroup('unreachable');
        toast(out?.zh ?? '那边被挡住了，小伙伴走不过去～', 'gentle');
        game.speakAction(out?.en ?? "I can't get to it.");
      },
    );
  }

  private storeFurniture(instanceId: string): void {
    void this.game.do({ type: 'storeFurniture', room: this.roomId, instanceId }).then((ok) => {
      if (!ok || !this.root.isConnected) return;
      this.lastStored = instanceId;
      this.game.speakAction('Put it away.');
    });
  }

  private commitPlace(p: Placement): void {
    const existing = this.room.furniture.some((item) => item.instanceId === p.instanceId);
    const id = this.game.s.inventory.furniture.find((item) => item.instanceId === p.instanceId)?.furnitureId;
    const furniture = id ? this.defs.get(id) : undefined;
    void this.game.do({ type: 'place', room: this.roomId, ...p }).then((ok) => {
      if (ok && furniture && this.root.isConnected) {
        this.game.speakAction((existing ? 'Move the ' : 'Place the ') + furniture.en);
      }
    });
  }

  private restoreFocus(): void {
    if (!this.kbFocus || !this.canvas) return;
    const active = document.activeElement;
    if (active !== document.body && active !== this.canvas && !this.canvas.contains(active)) return;
    const target =
      this.kbFocus === 'canvas'
        ? this.canvas
        : [...this.canvas.querySelectorAll<SVGGElement>('.furn')].find((g) => g.dataset.id === this.kbFocus) ?? this.canvas;
    target.focus({ preventScroll: true });
  }

  private undo(): void {
    const prev = this.undoStack.pop();
    if (Array.isArray(prev)) {
      void this.game.do({ type: 'undoRecommendedHome', previous: prev });
    } else if (prev) this.commitPlace(prev);
  }

  private nudgeCarry(dx: number, dy: number): void {
    if (!this.carry || !this.ghost) return;
    const cell = this.clampCell(this.carry.def, this.carryRotation, this.ghost.x + dx, this.ghost.y + dy);
    this.showGhost(this.carry.def, cell.x, cell.y, this.carryRotation);
  }

  private rotateCarry(): void {
    if (!this.carry || !this.ghost) return;
    this.carryRotation = nextRotation(this.carry.def, this.carryRotation);
    const cell = this.clampCell(this.carry.def, this.carryRotation, this.ghost.x, this.ghost.y);
    this.showGhost(this.carry.def, cell.x, cell.y, this.carryRotation);
  }

  private placeCarry(): void {
    if (!this.carry?.instanceId || !this.ghost) return;
    if (!this.ghost.valid) {
      toast(this.room.furniture.length >= 60 ? '房间摆满啦' : '这里放不下哦，换个地方吧', 'gentle');
      this.game.audio.gentle();
      return;
    }
    const { instanceId } = this.carry;
    const { x, y, rotation } = this.ghost;
    this.carry = null;
    this.hideGhost();
    this.commitPlace({ instanceId, x, y, rotation, z: 0 });
  }

  private onKey(e: KeyboardEvent): void {
    const targetEl = e.target as Element;
    if (this.isLiveHome && this.mode === 'play' && e.key === 'Escape') {
      if (this.interaction.pickedItemId || this.interaction.wardrobeOpen || this.interaction.toyboxOpen || this.storyCard?.currentPage !== null) {
        e.preventDefault();
        this.cancelAllGestures();
        this.interaction = resetTransientOverlays(this.interaction);
        this.interaction = toggleToyboxOpen(this.interaction, false);
        this.storyCard?.close();
        this.draw();
        return;
      }
    }
    if (this.isLiveHome && this.mode === 'play' && (e.key === 'Enter' || e.key === ' ')) {
      if (targetEl.closest('[data-pet]')) {
        e.preventDefault();
        this.openPetMenu();
        return;
      }
      if (targetEl.closest('[data-entity="player"]')) {
        e.preventDefault();
        if (this.sleepBed || this.charAction === 'sleep') this.wakePlayerFromCurrentBed(true);
        else this.openPlayerMenu();
        return;
      }
      const interactiveSvg = targetEl.closest<Element>(
        '[data-wardrobe-garment],[data-wardrobe-close],[data-bedroom-lamp],[data-bed-quilt],[data-bed-pillow],[data-scene-item],[data-bedroom-toybox],[data-curtains],[data-home-prop],[data-photo-frame]',
      );
      if (interactiveSvg) {
        e.preventDefault();
        interactiveSvg.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        return;
      }
    }

    const group = targetEl.closest<SVGGElement>('.furn');
    this.kbFocus = group?.dataset.id ?? 'canvas';
    const moves: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    if (this.carry) {
      if (moves[e.key]) {
        e.preventDefault();
        this.nudgeCarry(...moves[e.key]);
      } else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        this.placeCarry();
      } else if (e.key === 'Escape') {
        this.carry = null;
        this.hideGhost();
        this.draw();
      }
      return;
    }
    if (group?.dataset.id && (e.key === 'Enter' || e.key === ' ')) {
      const p = this.room.furniture.find((x) => x.instanceId === group.dataset.id);
      const def = p ? this.defs.get(p.furnitureId) : undefined;
      if (!p || !def) return;
      if (this.mode !== 'arrange') {
        e.preventDefault();
        if (this.isLiveHome) group.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        else this.activate(p, def, group);
        return;
      }
      if (this.selectedId !== p.instanceId) {
        e.preventDefault();
        this.selectedId = p.instanceId;
        this.draw();
        this.game.audio.click();
        return;
      }
    }
    if (this.mode !== 'arrange' || !this.selectedId) return;
    const selected = this.room.furniture.find((x) => x.instanceId === this.selectedId);
    const selectedDef = selected ? this.defs.get(selected.furnitureId) : undefined;
    if (!selected || !selectedDef) return;
    if (moves[e.key]) {
      e.preventDefault();
      this.commitPlace({ instanceId: selected.instanceId, x: selected.x + moves[e.key][0], y: selected.y + moves[e.key][1], rotation: selected.rotation, z: selected.z });
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      this.commitPlace({ instanceId: selected.instanceId, x: selected.x, y: selected.y, rotation: nextRotation(selectedDef, selected.rotation), z: selected.z });
    } else if (e.key === 'Backspace') {
      e.preventDefault();
      this.storeFurniture(selected.instanceId);
    }
  }

  private previewRecommended(): void {
    const { game } = this;
    if (this.activeSeat || this.sleepBed) return toast('先结束当前动作吧', 'gentle');
    const { placed, missing, stored } = recommendHome(game.content, game.s);
    const unchanged = placed.length === this.room.furniture.length && placed.every(p =>
      this.room.furniture.some(f => f.instanceId === p.instanceId && f.x === p.x && f.y === p.y && f.rotation === p.rotation && f.z === p.z));
    game.speakAction('Recommended Layout');
    const names = (ids: string[]) => ids.map(id => game.content.furniture.get(id)?.name).join('、') || '无';
    openModal({
      title: 'Recommended Layout · 推荐布局',
      content: h('div', null,
        svgNode(renderRoomSVG(game.content, { ...this.room, roomId: 'preview:home', furniture: placed },
          { mode: 'play', liveSim: true, viewW: HOME_WORLD_W, camX: HOME_WORLD_MIN_X }),
          { style: 'max-height:220px;width:100%;pointer-events:none' }),
        unchanged ? h('p', null, 'Already arranged · 已是推荐布局') : null,
        h('p', null, '将摆放 ' + names(placed.map(p => p.furnitureId))),
        h('p', null, '将收起 ' + names(stored.map(p => p.furnitureId))),
        h('p', null, '缺少（不会购买） ' + names(missing))),
      actions: [
        { label: 'Cancel · 取消', variant: 'cream' },
        ...unchanged ? [] : [{ label: 'Apply · 应用', variant: 'pink' as const, onClick: () => {
          const previous = this.room.furniture;
          void game.do({ type: 'recommendHome' }).then(ok => {
            if (!ok) return;
            this.undoStack.push(previous);
            this.renderBottomDrawer();
          });
        } }],
      ],
    });
  }

  private saveLayout(): void {
    const room = this.room;
    const input = h('input', { class: 'text-input', type: 'text', maxlength: 8, value: `方案${room.layouts.length + 1}`, 'aria-label': '方案名称' }) as HTMLInputElement;
    openModal({
      title: '保存房间方案',
      content: h('div', null, h('label', { class: 'field-label' }, '给这套摆法起个名字：'), input),
      actions: [
        {
          label: '💾 保存',
          variant: 'purple',
          onClick: () => void this.game.do({ type: 'saveLayout', room: this.roomId, name: input.value }),
        },
        { label: '取消', variant: 'cream' },
      ],
    });
    this.scope.after(40, () => input.focus());
  }

  // ───────────────────── 幽灵预览与试摆购买 ─────────────────────

  private ensureOverlay(): void {
    // 76 号单轨：GPU drag-preview 接管时不再创建任何 DOM overlay <svg>
    if (this.getHomeDragPixi().isActive()) return;
    const vb = this.canvas?.getAttribute('viewBox') ?? `0 0 400 ${ROOM_H}`;
    if (this.overlay) {
      this.overlay.svg.setAttribute('viewBox', vb);
      return;
    }
    const svg = svgNode(`<svg viewBox="${vb}" class="room-overlay" aria-hidden="true"></svg>`);
    const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect') as unknown as SVGRectElement;
    rect.setAttribute('rx', '8');
    rect.setAttribute('stroke-width', '3');
    rect.setAttribute('stroke-dasharray', '7 4');
    const art = document.createElementNS('http://www.w3.org/2000/svg', 'g') as unknown as SVGGElement;
    svg.append(rect, art);
    this.canvas?.parentElement?.appendChild(svg);
    this.sim?.getRenderer().attachOverlaySvg(svg);
    this.overlay = { svg, rect, art };
  }

  private showGhost(def: FurnitureDef, x: number, y: number, rotation: number): void {
    const rot = normalizeRotation(def, rotation);
    // 57 号 §4-4：压在主角 / 小伙伴脚下的位置画红（和放下时的拒绝同一条判断）
    const valid = canPlace(this.defs, this.room.furniture, def, x, y, rot, undefined, this.homeBounds(), this.sim?.placementActors());
    const { w, h } = sizeOf(def, rot);
    // 76 号单轨：家具幽灵进 Pixi GPU drag-preview 层（同旋转纹理缓存复用，0 DOM 修改、0 逐帧重栅格化），磁吸网格高亮由 GPU Graphics 承担
    if (this.getHomeDragPixi().isActive()) {
      this.ghost = { x, y, rotation: rot, valid };
      this.getHomeDragPixi().showFurnitureGhost(def, rot, x, y, w, h, valid, () =>
        renderFurnitureSVG(def, { rotation: rot, accent: this.game.content.roomThemes.get(this.room.themeId)?.accent }));
      return;
    }
    this.ensureOverlay();
    const o = this.overlay!;
    o.rect.setAttribute('x', String(x * CELL));
    o.rect.setAttribute('y', String((y + WALL_ROWS) * CELL));
    o.rect.setAttribute('width', String(w * CELL));
    o.rect.setAttribute('height', String(h * CELL));
    o.rect.setAttribute('fill', valid ? 'rgba(52,211,153,0.5)' : 'rgba(251,113,133,0.55)');
    o.rect.setAttribute('stroke', valid ? '#059669' : '#BE123C');
    o.art.setAttribute('transform', furnitureTransform(def, { x, y, rotation: rot }));
    o.art.setAttribute('opacity', '0.78');
    o.art.innerHTML = renderFurnitureSVG(def, { rotation:rot, accent: this.game.content.roomThemes.get(this.room.themeId)?.accent })
      .replace(/^<svg[^>]*>/, '')
      .replace(/<\/svg>\s*$/, '');
    this.ghost = { x, y, rotation: rot, valid };
  }

  private hideGhost(): void {
    this.homeDragPixi?.hideFurnitureGhost();
    this.overlay?.svg.remove();
    this.overlay = null;
    this.ghost = null;
  }

  private clampCell(def: FurnitureDef, rotation: number, x: number, y: number): { x: number; y: number } {
    const { w, h } = sizeOf(def, rotation);
    const minY = def.wall ? -WALL_ROWS : 0;
    const maxY = def.wall ? 0 : FLOOR_ROWS;
    const b = this.homeBounds();
    const minX = b?.minCol ?? 0;
    const maxX = b?.maxCol ?? COLS;
    return { x: Math.max(minX, Math.min(maxX - w, x)), y: Math.max(minY, Math.min(maxY - h, y)) };
  }

  private welcomeFurniture(): Child {
    return this.roomId === 'home' && !this.game.s.progress.storyFlags[WELCOME_FURNITURE_FLAG]
      ? candyBtn(this.label('Claim Welcome Pack', '领取新家礼包'), 'gold', () => void this.game.do({ type: 'claimWelcomeFurniture' }), { class: 'btn-sm' })
      : null;
  }

  private async buyTrial(): Promise<void> {
    const trial = this.carry;
    if (!trial || trial.instanceId || this.purchasing) return;
    const position = this.ghost;
    this.purchasing = true;
    try {
      const bought = await this.game.do({ type: 'buy', kind: 'furniture', id: trial.def.id });
      if (!bought || this.carry !== trial || !this.root.isConnected) return;
      const item = this.game.s.inventory.furniture.find((f) => f.furnitureId === trial.def.id);
      if (!item) return;
      this.carry = { ...trial, instanceId: item.instanceId };
      this.game.speakAction(trial.def.en);
      this.draw();
      if (position) this.showGhost(trial.def, position.x, position.y, position.rotation);
    } finally {
      this.purchasing = false;
    }
  }

  // ───────────────────── 甜品店布置模式（保持向后兼容，M3 统一横屏化） ─────────────────────

  private drawBakeryRoom(): void {
    const game = this.game;
    const content = game.content;
    const save = game.s;
    const room = this.room;
    const placedIds = new Set(room.furniture.map((p) => p.instanceId));
    if (this.selectedId && !placedIds.has(this.selectedId)) this.selectedId = null;
    if (this.mode !== 'arrange') {
      this.carry = null;
      this.selectedId = null;
    }
    if (this.carry && ((this.carry.instanceId !== undefined && placedIds.has(this.carry.instanceId)) || !this.carry.def.rooms.includes(this.roomId))) {
      this.carry = null;
    }
    this.overlay = null;

    const petDef = content.petDef(save.pet.kind);
    const svg = svgNode(
      renderRoomSVG(content, room, {
        // 50 号 §7：店里的窗也看同一片天（不下到屋里）
        outdoor: this.outdoorView(),
        mode: this.mode === 'arrange' ? 'arrange' : 'play',
        selectedId: this.selectedId,
        pet: petDef
          ? { kind: save.pet.kind, accessory: save.pet.accessory, color: save.pet.color, sleeping: save.pet.sleeping, happy: Date.now() < this.happyUntil }
          : undefined,
        character: { appearance: save.profile.appearance, outfit: save.profile.outfit },
        charAction: this.charAction,
        hideCharacter: this.hideCharOnBed,
      }),
      { class: `room-canvas mode-${this.mode}`, tabindex: this.mode === 'arrange' ? '0' : '-1', 'aria-label': '店铺' },
    );
    this.attachSvg(svg);
    this.canvas = svg;
    this.itemMotion?.attachFxLayer(svg.querySelector<SVGGElement>('[data-layer="fx"]'));
    mount(
      this.root,
      h('div', { class: 'room-bar' }, this.renderBakeryBar()),
      h('div', { class: 'room-stage' }, h('div', { class: 'room-canvas-wrap' }, svg)),
      h('div', { class: 'room-tray' }, this.renderBakeryTray()),
    );
    if (this.carry) {
      const spot =
        findFreeSpot(this.defs, room.furniture, this.carry.def, this.carryRotation, zoneBounds(this.arrangeZone)) ??
        findFreeSpot(this.defs, room.furniture, this.carry.def, this.carryRotation, this.homeBounds());
      this.showGhost(this.carry.def, spot?.x ?? 0, spot?.y ?? 0, this.carryRotation);
    }
    this.restoreFocus();
  }

  private renderBakeryBar(): Child[] {
    const game = this.game;
    const modes: Array<{ id: Mode; label: Child }> = [
      { id: 'play', label: this.label('Play', '互动') },
      { id: 'arrange', label: this.label('Arrange', '摆家具') },
      { id: 'decorate', label: this.label('Room', '房间') },
    ];
    const hint = this.mode === 'play' && !this.desktop.matches ? sceneHint(game, 'bakery') : '';
    const tools = this.tools();
    return [
      tabBar(
        modes,
        this.mode,
        (id) => {
          this.mode = id;
          this.carry = null;
          this.hideGhost();
          this.kbFocus = null;
          this.draw();
        },
        game,
      ),
      tools.length ? h('div', { class: 'room-activities', role: 'group', 'aria-label': '房间玩法' }, ...tools) : null,
      hint ? hintBubble(game, hint) : null,
    ];
  }

  private renderBakeryTray(): Child[] {
    const game = this.game;
    const room = this.room;
    if (this.mode === 'decorate') {
      const owned = new Set(game.s.inventory.ownedThemes);
      const themes = game.content.raw.items.roomThemes;
      const THEMES_PER_PAGE = 4;
      const themePages = Math.max(1, Math.ceil(themes.length / THEMES_PER_PAGE));
      this.themePage = Math.min(this.themePage, themePages - 1);
      const visibleThemes = themes.slice(this.themePage * THEMES_PER_PAGE, (this.themePage + 1) * THEMES_PER_PAGE);

      const LAYOUTS_PER_PAGE = 2;
      const layoutPages = Math.max(1, Math.ceil(room.layouts.length / LAYOUTS_PER_PAGE));
      this.layoutPage = Math.min(this.layoutPage, layoutPages - 1);
      const visibleLayouts = room.layouts.slice(this.layoutPage * LAYOUTS_PER_PAGE, (this.layoutPage + 1) * LAYOUTS_PER_PAGE);

      return [
        h(
          'div',
          { class: 'ctrl-group' },
          h(
            'div',
            { class: 'ctrl-head' },
            h('span', { class: 'ctrl-title' }, '🎨 房间主题'),
            themePages > 1
              ? h(
                  'div',
                  { class: 'pager-mini' },
                  h('button', { type: 'button', class: 'pager-btn', disabled: this.themePage <= 0, 'aria-label': '上一页主题', onclick: () => { this.themePage--; this.draw(); } }, '‹'),
                  h('span', { class: 'pager-info' }, `${this.themePage + 1}/${themePages}`),
                  h('button', { type: 'button', class: 'pager-btn', disabled: this.themePage >= themePages - 1, 'aria-label': '下一页主题', onclick: () => { this.themePage++; this.draw(); } }, '›'),
                )
              : null,
          ),
          h(
            'div',
            { class: 'room-themes-grid' },
            ...visibleThemes.map((t) =>
              h(
                'button',
                {
                  type: 'button',
                  class: `theme-option${room.themeId === t.id ? ' selected' : ''}`,
                  disabled: room.themeId === t.id,
                  'aria-label': `${t.name}${owned.has(t.id) ? '' : `（家居生活馆有售，${t.price} 星光币）`}`,
                  onclick: () => {
                    if (!owned.has(t.id)) {
                      toast(`「${t.name}」在家居生活馆有售（${t.price} 星光币）`, 'gentle');
                      return;
                    }
                    game.audio.click();
                    game.speakAction(`Welcome to ${t.id.replace('_', ' ')} room!`);
                    void game.do({ type: 'setRoomTheme', room: this.roomId, themeId: t.id });
                  },
                },
                h('span', { class: 'theme-swatch', style: { background: `linear-gradient(180deg, ${t.wall} 0%, ${t.wall} 55%, ${t.floor} 55%)` } }),
                h('span', { class: 'theme-name' }, t.name, owned.has(t.id) ? '' : ` 🔒${t.price}`),
              ),
            ),
          ),
        ),
        h(
          'div',
          { class: 'ctrl-group' },
          h('div', { class: 'ctrl-head' }, h('span', { class: 'ctrl-title' }, '📐 房间方案')),
          candyBtn('💾 保存现在的摆法', 'purple', () => void this.saveLayout()),
          visibleLayouts.length
            ? h(
                'div',
                { class: 'tray-row wrap' },
                ...visibleLayouts.map((l) =>
                  h(
                    'span',
                    { class: 'layout-chip' },
                    h('button', { type: 'button', class: 'chip-btn', onclick: () => void game.do({ type: 'applyLayout', room: this.roomId, layoutId: l.id }) }, `▸ ${l.name}`),
                    h('button', { type: 'button', class: 'chip-x', 'aria-label': `删除方案${l.name}`, onclick: () => void game.do({ type: 'deleteLayout', room: this.roomId, layoutId: l.id }) }, '✕'),
                  ),
                ),
              )
            : null,
        ),
      ];
    }

    if (this.mode === 'arrange') {
      const undo = this.undoStack.length ? candyBtn('↩ 撤销', 'cream', () => this.undo()) : null;
      if (this.carry) {
        return [
          h('p', { class: 'tray-label' }, `拿着「${this.carry.def.name}」：点一下房间放下，或者用按钮 / 方向键移动。`),
          h(
            'div',
            { class: 'tray-row wrap' },
            candyBtn('⬅️', 'cream', () => this.nudgeCarry(-1, 0), { 'aria-label': '左移一格' }),
            candyBtn('➡️', 'cream', () => this.nudgeCarry(1, 0), { 'aria-label': '右移一格' }),
            candyBtn('⬆️', 'cream', () => this.nudgeCarry(0, -1), { 'aria-label': '上移一格' }),
            candyBtn('⬇️', 'cream', () => this.nudgeCarry(0, 1), { 'aria-label': '下移一格' }),
            candyBtn(this.carry.def.layer === 'rug' ? '🔄 旋转' : '↔ 翻转', 'cream', () => this.rotateCarry()),
            this.carry.instanceId
              ? candyBtn(this.label('Place', '放下'), 'mint', () => this.placeCarry())
              : candyBtn(this.label('Buy', '购买'), 'gold', () => void this.buyTrial(), { disabled: this.purchasing || game.s.inventory.coins < this.carry.def.price }),
            candyBtn(this.label('Cancel', '取消'), 'cream', () => {
              this.carry = null;
              this.hideGhost();
              this.draw();
            }),
          ),
        ];
      }
      if (this.selectedId) {
        const p = room.furniture.find((x) => x.instanceId === this.selectedId);
        const def = p ? this.defs.get(p.furnitureId) : undefined;
        if (p && def) {
          return [
            h('p', { class: 'tray-label' }, `选中了「${def.name}」：可以直接拖动，或者用下面的按钮。`),
            h(
              'div',
              { class: 'tray-row wrap' },
              candyBtn(def.layer === 'rug' ? '🔄 旋转' : '↔ 翻转', 'cream', () =>
                this.commitPlace({ instanceId: p.instanceId, x: p.x, y: p.y, rotation: nextRotation(def, p.rotation), z: p.z }),
              ),
              candyBtn('⬆️ 放到前面', 'cream', () => this.commitPlace({ ...p, z: Math.min(5, p.z + 1) })),
              candyBtn('⬇️ 放到后面', 'cream', () => this.commitPlace({ ...p, z: Math.max(-5, p.z - 1) })),
              candyBtn('📦 收纳起来', 'gold', () => this.storeFurniture(p.instanceId)),
              candyBtn('✕ 取消选择', 'cream', () => {
                this.selectedId = null;
                this.draw();
              }),
              undo,
            ),
          ];
        }
      }
      return [
        this.desktop.matches
          ? candyBtn(this.label('Furniture', '打开家具目录'), 'pink', () => this.openCatalogue())
          : h('div', { class: 'inline-furniture' }, this.furnitureCatalogue()),
        h('div', { class: 'tray-row' }, undo),
      ];
    }

    return [
      h('p', { class: 'tray-label' }, '点点店里的家具试试看，或者切换到「摆家具」重新布置小店。'),
      h(
        'div',
        { class: 'tray-row wrap' },
        candyBtn(room.ambience.time === 'day' ? '🌙 天黑了' : '☀️ 天亮了', 'cream', () =>
          void game.do({ type: 'setAmbience', room: this.roomId, time: room.ambience.time === 'day' ? 'night' : 'day' }),
        ),
      ),
    ];
  }

  private openCatalogue(): void {
    if (this.catalogue) return;
    this.shelfPage = 0;
    this.shelfPreview = undefined;
    const content = h('div', { class: 'furniture-catalogue' });
    const refresh = () => mount(content, ...this.furnitureCatalogue(refresh));
    this.catalogue = openModal({
      title: '家具目录',
      titleContent: this.label('Furniture', '家具目录'),
      closeContent: this.label('Close', '关闭'),
      kind: 'catalog',
      className: 'modal-wide modal-furniture',
      content,
      onClose: () => {
        off();
        this.catalogue = undefined;
      },
    });
    const off = this.game.subscribe(refresh);
    refresh();
  }

  private furnitureCatalogue(refresh?: () => void): Child[] {
    const game = this.game;
    const offered = [...this.defs.values()].filter((def) => def.rooms.includes(this.roomId));
    const owned = new Map(game.s.inventory.furniture.map((item) => [item.furnitureId, item]));
    const used = new Map(game.s.rooms.flatMap((r) => r.furniture.map((item) => [item.instanceId, r.roomId] as const)));
    const categoryOf = (id: string) => FURNITURE_GROUPS.find((g) => g.ids.split(' ').includes(id))?.en ?? 'Decor';
    const filters = [
      { id: 'mine' as const, en: 'My Furniture', zh: '我的家具' },
      { id: 'all' as const, en: 'All', zh: '全部家具' },
      { id: 'shop' as const, en: 'Shop', zh: '待购买' },
    ];
    const filtered = offered.filter(
      (def) => (this.shelf === 'all' || (this.shelf === 'mine') === owned.has(def.id)) && (!this.shelfGroup || categoryOf(def.id) === this.shelfGroup),
    );
    const pageCount = Math.max(1, Math.ceil(filtered.length / 8));
    this.shelfPage = Math.min(this.shelfPage, pageCount - 1);
    const visible = refresh ? filtered.slice(this.shelfPage * 8, (this.shelfPage + 1) * 8) : filtered;
    const changeFilter = () => {
      this.shelfPage = 0;
      this.shelfPreview = undefined;
      if (refresh) refresh();
      else this.draw();
    };
    const groups = [{ en: 'All Types', zh: '全部分类' }, ...FURNITURE_GROUPS, { en: 'Decor', zh: '装饰' }].filter(
      (g, i) => i === 0 || offered.some((def) => categoryOf(def.id) === g.en),
    );
    const preview = visible.find((def) => def.id === this.shelfPreview && !owned.has(def.id));
    const takeTrial = (def: FurnitureDef, buy: boolean) => {
      this.catalogue?.close();
      this.selectedId = null;
      this.carry = { def };
      this.carryRotation = 0;
      this.kbFocus = 'canvas';
      this.draw();
      if (buy) void this.buyTrial();
    };
    const scope = h(
      'div',
      { class: 'tray-row wrap', role: 'group', 'aria-label': '家具范围' },
      ...filters.map(({ id, en, zh }) =>
        candyBtn(this.label(en, zh), this.shelf === id ? 'pink' : 'cream', () => {
          this.shelf = id;
          this.shelfGroup = '';
          changeFilter();
        }, { 'aria-pressed': this.shelf === id }),
      ),
    );
    const categories = h(
      'div',
      { class: refresh ? 'catalogue-categories' : 'tray-row wrap', role: 'group', 'aria-label': '家具分类' },
      ...groups.map(({ en, zh }, i) =>
        candyBtn(this.label(en, zh), 'cream', () => {
          this.shelfGroup = i ? en : '';
          changeFilter();
        }, { 'aria-pressed': this.shelfGroup === (i ? en : '') }),
      ),
    );
    const tiles = visible.length
      ? h(
          'div',
          { class: refresh ? 'catalogue-grid' : 'tray-row wrap tray-scroll' },
          ...visible.map((def) => {
            const item = owned.get(def.id);
            const inRoom = item ? used.get(item.instanceId) : undefined;
            const here = inRoom === this.room.roomId;
            const status = inRoom
              ? here
                ? this.label('Placed', '已摆放')
                : this.label('In another room', '在另一间房，先收纳')
              : item
                ? this.label('Ready', '收纳中')
                : refresh
                  ? h('span', { class: 'catalogue-price', 'aria-label': `${def.price} 星星币` }, coinIcon(15), def.price)
                  : this.label(def.price + ' coins', def.price + ' 星星币');
            return h(
              'button',
              {
                type: 'button',
                class: 'furn-tile',
                'aria-pressed': refresh && !item ? String(preview === def) : null,
                'aria-label': item && !inRoom ? '拿起' + def.name : def.name + (here ? '，已摆放' : inRoom ? '，在另一间房' : '，试摆'),
                disabled: Boolean(inRoom && !here),
                onclick: (e: MouseEvent) => {
                  game.speakAction(def.en);
                  if (refresh && !item) {
                    this.shelfPreview = def.id;
                    refresh();
                    const selected = this.catalogue?.body.querySelector<HTMLButtonElement>('.furn-tile[aria-pressed="true"]');
                    selected?.focus({ preventScroll: true });
                    return;
                  }
                  this.catalogue?.close();
                  if (item && here) {
                    this.selectedId = item.instanceId;
                    this.kbFocus = item.instanceId;
                  } else {
                    this.selectedId = null;
                    this.kbFocus = e.detail === 0 ? 'canvas' : null;
                    this.carry = { instanceId: item?.instanceId, def };
                    this.carryRotation = 0;
                  }
                  this.draw();
                },
              },
              h('span', { class: 'furn-tile-art' }, artNode(game.content, def.assetId)),
              this.label(def.en, def.name),
              status,
            );
          }),
        )
      : h('p', { class: 'tray-label' }, this.label('Choose All to see more furniture.', '切换到「全部家具」查看更多。'));
    const pages =
      refresh && pageCount > 1
        ? h(
            'div',
            { class: 'row wrap', 'aria-label': '家具分页' },
            candyBtn(this.label('Previous', '上一页'), 'cream', () => { this.shelfPage--; refresh(); }, { disabled: this.shelfPage === 0 }),
            h('span', { role: 'status' }, `${this.shelfPage + 1} / ${pageCount}`),
            candyBtn(this.label('Next', '下一页'), 'cream', () => { this.shelfPage++; refresh(); }, { disabled: this.shelfPage + 1 === pageCount }),
          )
        : null;
    if (!refresh) return [scope, categories, tiles];
    const previewPanel = h(
      'aside',
      { class: 'catalogue-preview', 'aria-label': '家具预览' },
      this.label('Preview', '预览'),
      preview
        ? [
            h('div', { class: 'catalogue-preview-art' }, artNode(game.content, preview.assetId)),
            this.label(preview.en, preview.name),
            candyBtn(this.label('Try', '试摆'), 'cream', () => takeTrial(preview, false)),
            candyBtn(this.label('Buy', '购买'), 'pink', () => takeTrial(preview, true), { disabled: game.s.inventory.coins < preview.price }),
          ]
        : null,
    );
    return [scope, categories, h('div', { class: 'catalogue-layout' }, h('div', { class: 'catalogue-list' }, tiles, pages), previewPanel)];
  }

  // ───────────────────── 卧室 V3 互动编排（M2–M4） ─────────────────────

  private currentSceneItems(): SceneItemInstance[] {
    return this.room.sceneItems?.length ? this.room.sceneItems : defaultBedroomItems();
  }

  private heldSceneItemId(): string | null {
    return this.interaction.pickedItemId ?? itemInHand(this.currentSceneItems(), 'player', 'right')?.instanceId ?? null;
  }

  private setWardrobeOpenState(open: boolean, worldX = -318, worldY = 120, targetId = 'builtin:wardrobe'): void {
    this.getHomeDragPixi().playWardrobeSwing();
    if (targetId === 'builtin:wardrobe') {
      this.interaction = toggleWardrobeOpen(this.interaction, open);
      this.runtime?.entityState.patch({ sceneId: 'home', kind: 'builtin', id: 'wardrobe' }, { open });
    } else if (targetId.startsWith('furn:')) {
      this.runtime?.entityState.patch({ sceneId: 'home', kind: 'furniture', id: targetId.slice(5) }, { open });
    }
    if (open) {
      this.dock?.close(false);
      this.activeDockKind = null;
      this.storyCard?.close();
      this.openWardrobeUnifiedPanel(targetId, worldX, worldY);
    } else if (this.objectMenu?.targetId === targetId) {
      this.objectMenu.close(false);
    }
    this.draw();
  }

  private openEntrywayRackMenu(worldX: number, worldY: number, clickedHook: 0 | 1 | null): void {
    const hooks = homeRackHookSlotsOfSave(this.game.s);
    const phys = physicalOfSave(this.game.s);
    const equippedBags = getEquippedBags(phys);
    const lang = this.game.s.settings.languageMode;
    const twoHandBusy = Boolean(phys.hands.twoHandTool);
    const leftBusy = Boolean(phys.hands.left_hand);
    const rightBusy = Boolean(phys.hands.right_hand);
    const backBusy = Boolean(phys.backBagId);

    // 若点到具体挂钩则选中该挂钩；若点到横杆空白处，优先选中空钩（若身上有包）或第 1 只挂着的包
    let focusHook: 0 | 1 | null = clickedHook;
    if (focusHook === null) {
      const emptyIdx: 0 | 1 | null = hooks[0] === null ? 0 : hooks[1] === null ? 1 : null;
      if (equippedBags.length > 0 && emptyIdx !== null) {
        focusHook = emptyIdx;
      } else if (hooks[0]) {
        focusHook = 0;
      } else if (hooks[1]) {
        focusHook = 1;
      } else {
        focusHook = 0;
      }
    }

    this.selectedRackHook = focusHook;
    this.draw();


    const freeHook: 0 | 1 | null = hooks[0] === null ? 0 : hooks[1] === null ? 1 : null;

    this.openObjectMenu(() => {
      const curHooks = homeRackHookSlotsOfSave(this.game.s);
      const curPhys = physicalOfSave(this.game.s);
      const curEquipped = getEquippedBags(curPhys);
      const curBag = focusHook !== null ? curHooks[focusHook] : null;
      const curFreeHook: 0 | 1 | null = curHooks[0] === null ? 0 : curHooks[1] === null ? 1 : null;

      if (curBag) {
        const lbl = bagLabel(curBag);
        const used = bagUsedUnits(curPhys, curBag.instanceId);
        const cap = bagCapacityUnits(curPhys, curBag.instanceId);
        const isBackpack = lbl.grip === 'back';
        const actions: ObjectMenuConfig['actions'] = isBackpack
          ? [
              {
                id: 'rack_wear_backpack',
                icon: '🎒',
                en: 'Wear Backpack',
                zh: '背上双肩包',
                variant: 'pink',
                kind: 'execute',
                disabled: Boolean(curPhys.backBagId),
                onClick: () => void this.equipPhysicalBag(curBag, 'back', ['home_rack']),
              },
            ]
          : [
              {
                id: 'rack_carry_left',
                icon: '🤚',
                en: 'Carry in Left Hand',
                zh: '左手带上',
                variant: 'pink',
                kind: 'execute',
                disabled: Boolean(curPhys.hands.twoHandTool || curPhys.hands.left_hand),
                onClick: () => void this.equipPhysicalBag(curBag, 'left_hand', ['home_rack']),
              },
              {
                id: 'rack_carry_right',
                icon: '🤚',
                en: 'Carry in Right Hand',
                zh: '右手带上',
                variant: 'mint',
                kind: 'execute',
                disabled: Boolean(curPhys.hands.twoHandTool || curPhys.hands.right_hand),
                onClick: () => void this.equipPhysicalBag(curBag, 'right_hand', ['home_rack']),
              },
            ];
        const banner =
          isBackpack && backBusy
            ? {
                tone: 'warn' as const,
                en: 'Take off your current backpack first.',
                zh: '背上已经背着双肩包啦，先挂到空钩或放回衣柜吧！',
              }
            : !isBackpack && (twoHandBusy || (leftBusy && rightBusy))
              ? {
                  tone: 'warn' as const,
                  en: 'Both hands are busy! Hang or put down an item first.',
                  zh: '两只手都拿着东西哦，先挂起来或放下一件吧！',
                }
              : curFreeHook === null && curEquipped.length > 0
                ? {
                    tone: 'info' as const,
                    en: 'Both entryway hooks are full (2/2). Take one down to hang another.',
                    zh: '玄关 2 个挂钩已满，取下一个后就可以挂上新包哦。',
                  }
                : null;
        return {
          targetId: `builtin:entryway_bag_rack:hook_${focusHook}`,
          titleEn: lbl.en,
          titleZh: `${lbl.zh} (${used}/${cap})`,
          icon: svgNode(renderBagIconSVG(curBag.defId, curBag.skinId, 28, cap > 0 ? used / cap : 0)),
          languageMode: lang,
          worldX: worldX + (focusHook === 0 ? -13 : 13),
          worldY: worldY - 64,
          worldWidth: 32,
          worldHeight: 44,
          banner,
          actions,
          onListenNoun: () => {
            this.voiceQueue?.speakNoun(lbl.en, lbl.zh);
            this.showBubbleAt(worldX, worldY - 102, lbl.en, lbl.zh, '🔊', 'word-click', true, lbl.en);
          },
          onClose: () => {
            if (this.selectedRackHook !== null) {
              this.selectedRackHook = null;
              this.draw();
            }
          },
        };
      }

      // 空挂钩：列出角色当前身上装备着的包（左手 / 右手 / 背部），点一下直接挂到此钩
      const hangActions: ObjectMenuConfig['actions'] = curEquipped.map((b) => {
        const lbl = bagLabel(b);
        const slot = b.location.kind === 'equipped' ? b.location.slot : 'left_hand';
        const slotEn = slot === 'back' ? 'Back' : slot === 'left_hand' ? 'Left' : 'Right';
        const slotZh = slot === 'back' ? '背部' : slot === 'left_hand' ? '左手' : '右手';
        return {
          id: `hang_${b.instanceId}`,
          icon: svgNode(renderBagIconSVG(b.defId, b.skinId, 26)),
          en: `Hang ${lbl.en}`,
          zh: `挂上${lbl.zh}（${slotZh}）`,
          badge: slotEn,
          variant: 'mint',
          kind: 'execute',
          disabled: curFreeHook === null,
          onClick: () => void this.hangBagOnEntrywayRack(b, (focusHook ?? curFreeHook ?? 0) as 0 | 1),
        };
      });

      const emptyBanner =
        freeHook === null
          ? {
              tone: 'warn' as const,
              en: 'Both hooks are full! Take a bag down or store extra bags in your Wardrobe.',
              zh: '玄关 2 个挂钩都挂满啦！请先取下一个或放回卧室衣柜。',
            }
          : curEquipped.length === 0
            ? {
                tone: 'info' as const,
                en: 'Empty hook — Wear or carry a bag to hang it here!',
                zh: '空挂钩 — 背上或拎着包包时，走到这里就可以挂起来哦！',
              }
            : null;

      return {
        targetId: `builtin:entryway_bag_rack:empty_${focusHook ?? 0}`,
        titleEn: 'Bag Rack',
        titleZh: '玄关挂包架',
        icon: '👜',
        languageMode: lang,
        worldX: worldX + (focusHook === 0 ? -13 : 13),
        worldY: worldY - 64,
        worldWidth: 36,
        worldHeight: 44,
        banner: emptyBanner,
        actions: hangActions,
        onListenNoun: () => {
          this.voiceQueue?.speakNoun('Bag Rack', '玄关挂包架');
          this.showBubbleAt(worldX, worldY - 102, 'Bag Rack', '玄关挂包架', '🔊', 'word-click', true, 'Bag Rack');
        },
        onClose: () => {
          if (this.selectedRackHook !== null) {
            this.selectedRackHook = null;
            this.draw();
          }
        },
      };
    });
  }

  private openWardrobeUnifiedPanel(
    targetId = 'builtin:wardrobe',
    worldX = -318,
    worldY = 120,
    initialSelectedKey: string | null = null,
  ): void {
    const shoesOnly = targetId === 'builtin:entryway_shoe_cabinet';
    const object = BUILT_IN_HOME_OBJECT_MAP.get(targetId.slice(8));
    const noun = object?.wordEn ?? 'Wardrobe';
    const chinese = object?.wordZh ?? '大衣柜';
    let selectedItemKey: string | null = initialSelectedKey;
    this.openObjectMenu(() =>
      buildWardrobePanelConfig({
        game: this.game,
        targetId,
        titleEn: shoesOnly ? 'Footwear' : 'Wardrobe',
        titleZh: shoesOnly ? '鞋袜' : '我的衣柜',
        activeCat: shoesOnly ? 'shoes' : this.wardrobeCategory,
        selectedItemKey,
        worldX,
        worldY,
        onSelectCat: (cat) => {
          this.wardrobeCategory = cat;
          selectedItemKey = null;
          this.game.audio.click();
          this.refreshOpenObjectMenu();
        },
        onSelectItem: (key) => {
          selectedItemKey = key;
          this.game.audio.click();
          this.selectObjectMenuItem();
        },
        onEquipStandardItem: (item) => {
          void this.equipWardrobeGarment(item);
        },
        onUnequipStandardSlot: (slot, fallbackId, item) => {
          void this.unequipWardrobeSlot(slot, fallbackId, item);
        },
        onEquipBag: (bag, slot) => {
          void this.equipPhysicalBag(bag, slot, ['home_storage']);
        },
        onUnequipBagToWardrobe: (bag) => {
          void this.storeBagInWardrobe(bag);
        },
        onSwapHand: (fromSlot) => {
          void this.swapEquippedHandItem(fromSlot);
        },
        onEquipHandheld: (item, slot) => {
          void this.equipPhysicalHandheld(item, slot);
        },
        onUnequipHandheld: (slot, item) => {
          void this.unequipPhysicalHandheld(slot, item);
        },
        onListenItem: (en, zh) => {
          this.voiceQueue?.speakNoun(en, zh);
          const p = this.sim?.getPlayerPose() ?? { x: -160, y: 240 };
          this.showBubbleAt(p.x, Math.max(66, p.y - 94), en, zh, '🔊', 'word-click', true, en);
        },
        onStartGarmentDrag: (item, e) => this.beginExternalGarmentDrag(item, e),
        onStartBagDrag: (bag, e) => this.beginExternalBagDrag(bag, e),
        onListenNoun: () => {
          this.createMenuHost().speakNounAndBubble(worldX, worldY - 68, noun, chinese);
        },
        onClose: () => {
          this.openMenuBuilder = null;
          if (!shoesOnly) this.setWardrobeOpenState(false, worldX, worldY, targetId);
        },
      }),
    );
  }

  private async unequipWardrobeSlot(slot: Slot, fallbackId: string, item: ItemDef): Promise<void> {
    try {
      const ok = await this.game.do({
        type: 'setOutfit',
        subject: 'self',
        outfit: applyClothingSelection(this.game.s.profile.outfit, slot, fallbackId),
      });
      if (!ok || !this.root.isConnected) return;
    } catch {
      return;
    }
    this.game.audio.click();
    const p = this.sim?.getPlayerPose() ?? { x: -160, y: 240 };
    const out = this.voiceQueue?.speakActionGroup('remove_wear');
    const en = out?.en ?? `I'll take this off.`;
    const zh = out?.zh ?? `脱下了${item.zh}。`;
    this.showBubbleAt(p.x, Math.max(70, p.y - 94), en, zh, '🧺', 'wardrobe-remove', true, en);
    this.draw();
  }

  private async equipPhysicalBag(
    bag: BagInstance,
    slot: EquipmentSlot,
    allowedSourceLocations?: readonly ('home_rack' | 'home_storage')[],
  ): Promise<void> {
    try {
      if (!await this.game.do({
        type: 'equipBag',
        bagId: bag.instanceId,
        slot,
        ...(allowedSourceLocations ? { allowedSourceLocations } : {}),
      })) return;
      if (!physicalOfSave(this.game.s).firstUseGuidesDone.includes('equip_bag')) {
        await this.game.do({ type: 'markFirstUseGuideDone', guideId: 'equip_bag' });
      }
    } catch (e) {
      this.game.audio.gentle();
      toast(e instanceof Error ? e.message : '无法装备这个包', 'info', 2200);
      return;
    }
    this.selectedRackHook = null;
    this.game.audio.sparkle();
    const lbl = bagLabel(bag);
    const p = this.sim?.getPlayerPose() ?? { x: -160, y: 240 };
    const out = this.voiceQueue?.speakActionGroup(slot === 'back' ? 'wear_backpack' : 'carry_bag');
    const en = out?.en ?? (slot === 'back' ? `I'm wearing my backpack.` : `I have my bag.`);
    const zh =
      slot === 'back'
        ? `背上了${lbl.zh}！`
        : slot === 'left_hand'
          ? `左手拎起了${lbl.zh}！`
          : `右手拎起了${lbl.zh}！`;
    this.showBubbleAt(p.x, Math.max(44, p.y - 132), en, zh, '👜', 'bag-equip', true, en);
    this.draw();
  }

  private async storeBagInWardrobe(bag: BagInstance): Promise<void> {
    const loc = { kind: 'home_storage' as const, containerId: 'wardrobe' as const };
    try {
      if (!await this.game.do({ type: 'moveBag', bagId: bag.instanceId, location: loc })) return;
    } catch (e) {
      this.game.audio.gentle();
      toast(e instanceof Error ? e.message : '无法放回衣柜', 'info', 2200);
      return;
    }
    this.game.audio.click();
    const lbl = bagLabel(bag);
    const p = this.sim?.getPlayerPose() ?? { x: -160, y: 240 };
    const out = this.voiceQueue?.speakActionGroup('remove_wear');
    const en = out?.en ?? `I'll put this away.`;
    const zh = `把${lbl.zh}放回衣柜啦！`;
    this.showBubbleAt(p.x, Math.max(44, p.y - 132), en, zh, '🧺', 'bag-store', true, en);
    this.draw();
  }

  private async hangBagOnEntrywayRack(bag: BagInstance, hookIndex: 0 | 1): Promise<void> {
    const loc = {
      kind: 'home_rack' as const,
      mapId: 'home' as const,
      rackId: 'home_bag_rack',
      hookIndex,
      hungAt: Date.now(),
    };
    try {
      if (!await this.game.do({ type: 'moveBag', bagId: bag.instanceId, location: loc })) return;
    } catch (e) {
      this.game.audio.gentle();
      toast(e instanceof Error ? e.message : '玄关挂钩已经挂满啦', 'info', 2400);
      return;
    }
    this.selectedRackHook = null;
    this.game.audio.pop();
    const lbl = bagLabel(bag);
    const p = this.sim?.getPlayerPose() ?? { x: 520, y: 204 };
    const out = this.voiceQueue?.speakActionGroup('hang_bag');
    const en = out?.en ?? `I'll hang my bag right here.`;
    const zh = `把${lbl.zh}挂到玄关挂架啦！`;
    this.showBubbleAt(p.x, Math.max(44, p.y - 132), en, zh, '👜', 'bag-hang', true, en);
    this.draw();
  }

  private async swapEquippedHandItem(fromSlot: HandSlot): Promise<void> {
    try {
      if (!await this.game.do({ type: 'swapHandItem', fromSlot })) return;
    } catch (e) {
      this.game.audio.gentle();
      toast(e instanceof Error ? e.message : '另一只手正忙着呢', 'info', 2200);
      return;
    }
    this.game.audio.pop();
    const toZh = fromSlot === 'left_hand' ? '右手' : '左手';
    const p = this.sim?.getPlayerPose() ?? { x: -160, y: 240 };
    const out = this.voiceQueue?.speakActionGroup(fromSlot === 'left_hand' ? 'swap_hand_right' : 'swap_hand_left');
    const en = out?.en ?? (fromSlot === 'left_hand' ? 'Carry in my right hand!' : 'Carry in my left hand!');
    const zh = `换到${toZh}拿着啦！`;
    this.showBubbleAt(p.x, Math.max(44, p.y - 132), en, zh, '🤚', 'hand-swap', true, en);
    this.draw();
  }

  private async equipPhysicalHandheld(item: ItemDef, slot: HandSlot): Promise<void> {
    try {
      if (!await this.game.do({ type: 'equipHandheld', itemId: item.id, slot })) return;
    } catch (e) {
      this.game.audio.gentle();
      toast(e instanceof Error ? e.message : '这只手正拿着东西哦', 'info', 2200);
      return;
    }
    this.game.audio.sparkle();
    const p = this.sim?.getPlayerPose() ?? { x: -160, y: 240 };
    const out = this.voiceQueue?.speakActionGroup('hold_handheld');
    const en = out?.en ?? 'Look what I have!';
    const zh = slot === 'left_hand' ? `左手拿起了${item.zh}！` : `右手拿起了${item.zh}！`;
    this.showBubbleAt(p.x, Math.max(44, p.y - 132), en, zh, '✨', 'handheld-equip', true, en);
    this.draw();
  }

  private async unequipPhysicalHandheld(slot: HandSlot, item: ItemDef): Promise<void> {
    try {
      if (!await this.game.do({ type: 'unequipHandheld', slot, itemId: item.id })) return;
    } catch (e) {
      this.game.audio.gentle();
      toast(e instanceof Error ? e.message : '无法放下这件手持物', 'info', 2200);
      return;
    }
    this.game.audio.click();
    const p = this.sim?.getPlayerPose() ?? { x: -160, y: 240 };
    const out = this.voiceQueue?.speakActionGroup('remove_wear');
    const en = out?.en ?? `I'll put this down.`;
    const zh = `放下了${item.zh}。`;
    this.showBubbleAt(p.x, Math.max(44, p.y - 132), en, zh, '🧺', 'handheld-remove', true, en);
    this.draw();
  }

  private beginExternalBagDrag(bag: BagInstance, e: PointerEvent): void {
    if (!this.isLiveHome || this.mode !== 'play') return;
    if (this.hasActivePlayGesture()) return;
    if (bag.location.kind !== 'home_storage') return;
    const log = this.clientToLogical(e.clientX, e.clientY);
    const threshold = e.pointerType === 'touch' ? 11 : 7;
    const lbl = bagLabel(bag);

    const onWinMove = (ev: PointerEvent) => {
      if (!this.bagDrag || ev.pointerId !== this.bagDrag.pointerId) return;
      const cur = this.clientToLogical(ev.clientX, ev.clientY);
      if (!this.bagDrag.dragging && Math.hypot(cur.x - this.bagDrag.startLogX, cur.y - this.bagDrag.startLogY) >= threshold) {
        this.bagDrag.dragging = true;
        const art = svgNode(renderBagIconSVG(bag.defId, bag.skinId, 44));
        this.ghostDrag?.start(art, cur.x, cur.y, lbl.en);
      }
      if (this.bagDrag.dragging) {
        this.ghostDrag?.move(cur.x, cur.y);
      }
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', onWinMove);
      window.removeEventListener('pointerup', onWinUp);
      window.removeEventListener('pointercancel', onWinCancel);
    };
    const onWinUp = (ev: PointerEvent) => {
      if (!this.bagDrag || ev.pointerId !== this.bagDrag.pointerId) return;
      const bd = this.bagDrag;
      this.bagDrag = null;
      cleanup();
      this.ghostDrag?.clear();
      if (bd.dragging && this.canvas) {
        this.suppressClick = true;
        this.scope.after(260, () => {
          this.suppressClick = false;
        });
        const pt = svgPoint(this.canvas, ev.clientX, ev.clientY);
        const pPose = this.sim?.getPlayerPose() ?? { x: -160, y: 240 };
        const overPlayer = Math.hypot(pt.x - pPose.x, pt.y - (pPose.y - 42)) <= 72;
        if (overPlayer) {
          const targetSlot: EquipmentSlot =
            lbl.grip === 'back' ? 'back' : pt.x >= pPose.x ? 'left_hand' : 'right_hand';
          this.objectMenu?.close(false);
          void this.equipPhysicalBag(bd.bag, targetSlot, ['home_storage']);
        } else {
          this.game.audio.gentle();
        }
      }
    };
    const onWinCancel = () => {
      if (!this.bagDrag) return;
      this.bagDrag = null;
      cleanup();
      this.ghostDrag?.clear();
    };

    window.addEventListener('pointermove', onWinMove, { passive: true });
    window.addEventListener('pointerup', onWinUp);
    window.addEventListener('pointercancel', onWinCancel);
    this.bagDrag = {
      pointerId: e.pointerId,
      bag,
      startLogX: log.x,
      startLogY: log.y,
      dragging: false,
      cleanups: [cleanup],
    };
  }

  private beginExternalToyboxItemDrag(instanceId: string, e: PointerEvent): void {
    if (!this.isLiveHome || this.mode !== 'play') return;
    if (this.hasActivePlayGesture()) return;
    const item = this.currentSceneItems().find((it) => it.instanceId === instanceId);
    const def = item ? SCENE_ITEM_DEF_MAP.get(item.defId) : undefined;
    if (!item || !def) return;
    const log = this.clientToLogical(e.clientX, e.clientY);
    const threshold = e.pointerType === 'touch' ? 11 : 7;

    const onWinMove = (ev: PointerEvent) => {
      if (!this.externalToyDrag || ev.pointerId !== this.externalToyDrag.pointerId) return;
      const cur = this.clientToLogical(ev.clientX, ev.clientY);
      if (!this.externalToyDrag.dragging && Math.hypot(cur.x - this.externalToyDrag.startLogX, cur.y - this.externalToyDrag.startLogY) >= threshold) {
        this.externalToyDrag.dragging = true;
        const art = svgNode(
          `<svg viewBox="-22 -30 44 38" width="44" height="38" xmlns="http://www.w3.org/2000/svg">${renderSceneItemArtwork(def.id)}</svg>`,
        );
        this.ghostDrag?.start(art, cur.x, cur.y, def.en);
      }
      if (this.externalToyDrag.dragging) {
        this.ghostDrag?.move(cur.x, cur.y);
      }
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', onWinMove);
      window.removeEventListener('pointerup', onWinUp);
      window.removeEventListener('pointercancel', onWinCancel);
    };
    const onWinUp = (ev: PointerEvent) => {
      if (!this.externalToyDrag || ev.pointerId !== this.externalToyDrag.pointerId) return;
      const drag = this.externalToyDrag;
      this.externalToyDrag = null;
      cleanup();
      this.ghostDrag?.clear();
      if (drag.dragging && this.canvas) {
        this.suppressClick = true;
        this.scope.after(260, () => {
          this.suppressClick = false;
        });
        const pt = svgPoint(this.canvas, ev.clientX, ev.clientY);
        const anchors = collectRoomAnchors(this.defs, this.room.furniture);
        const pPose = this.sim?.getPlayerPose() ?? { x: -160, y: 240 };
        const petPose = this.sim?.getPetPose() ?? { x: -168, y: 314 };
        const target = findBestDropTarget(pt, anchors, pPose, petPose);
        this.objectMenu?.close(false);
        this.requestPlaceSceneItem(drag.instanceId, target);
      }
    };
    const onWinCancel = () => {
      if (!this.externalToyDrag) return;
      this.externalToyDrag = null;
      cleanup();
      this.ghostDrag?.clear();
    };

    window.addEventListener('pointermove', onWinMove, { passive: true });
    window.addEventListener('pointerup', onWinUp);
    window.addEventListener('pointercancel', onWinCancel);
    this.externalToyDrag = {
      pointerId: e.pointerId,
      instanceId,
      defId: def.id,
      startLogX: log.x,
      startLogY: log.y,
      dragging: false,
      cleanups: [cleanup],
    };
  }

  private openToyboxUnifiedPanel(worldX = -156, worldY = 266): void {
    this.openObjectMenu(() =>
      buildToyboxPanelConfig({
        game: this.game,
        items: this.currentSceneItems(),
        pickedItemId: this.heldSceneItemId(),
        worldX,
        worldY,
        onListenNoun: () => {
          this.voiceQueue?.speakNoun('Toy Box', '玩具箱');
          this.showBubbleAt(worldX, worldY - 58, 'Toy Box', '玩具箱', '🎁', 'word-click', true, 'Toy Box');
        },
        onTakeOutItem: (instanceId) => this.takeItemOutOfToybox(instanceId),
        onStartItemDrag: (instanceId, e) => this.beginExternalToyboxItemDrag(instanceId, e),
        onPutPickedInBox: () => {
          const picked = this.heldSceneItemId();
          if (picked) this.requestPlaceSceneItem(picked, { kind: 'container', owner: TOYBOX_OWNER });
        },
        onToggleLid: () => {
          this.interaction = toggleToyboxOpen(this.interaction, false);
          this.draw();
        },
        onOpenGames: () => openMiniGamesHub(this.game),
      }),
    );
  }

  private async equipWardrobeGarment(item: ItemDef): Promise<void> {
    if (!canEquipWardrobeItem(item, this.game.s.inventory.ownedItems)) return;
    const slot = item.slot as Slot;
    if (this.game.s.profile.outfit[slot] === item.id) {
      const line = this.voiceQueue?.inspect({ en: item.en, zh: item.zh, defId: item.id, kind: item.slot });
      if (line) this.showBubbleAt(-148, 138, line.en, line.zh, '✨', 'wardrobe');
      return;
    }
    try {
      const ok = await this.game.do({
        type: 'setOutfit',
        subject: 'self',
        outfit: applyClothingSelection(this.game.s.profile.outfit, slot, item.id),
      });
      if (!ok || !this.root.isConnected) return;
    } catch {
      return;
    }
    this.game.audio.sparkle();
    this.onWardrobeItemEquipped(item);
  }

  private onWardrobeItemEquipped(item: ItemDef): void {
    const p = this.sim?.getPlayerPose() ?? { x: -160, y: 240 };
    const out = this.voiceQueue?.speakActionGroup('try_on');
    const en = out?.en ?? `I'd like to try this on.`;
    const zh = out?.zh ?? `换上${item.zh}真好看！`;
    this.showBubbleAt(p.x, Math.max(70, p.y - 94), en, zh, '✨', 'wardrobe-equip', true, en);
    this.draw();
  }

  private beginExternalGarmentDrag(item: ItemDef, e: PointerEvent): void {
    if (!this.isLiveHome || this.mode !== 'play') return;
    if (this.hasActivePlayGesture()) return;
    if (!canEquipWardrobeItem(item, this.game.s.inventory.ownedItems)) return;
    const log = this.clientToLogical(e.clientX, e.clientY);
    const threshold = e.pointerType === 'touch' ? 11 : 7;

    const onWinMove = (ev: PointerEvent) => {
      if (!this.garmentDrag || ev.pointerId !== this.garmentDrag.pointerId) return;
      const cur = this.clientToLogical(ev.clientX, ev.clientY);
      if (!this.garmentDrag.dragging && Math.hypot(cur.x - this.garmentDrag.startLogX, cur.y - this.garmentDrag.startLogY) >= threshold) {
        this.garmentDrag.dragging = true;
        const art = svgNode(renderItemIconSVG(item, 44));
        this.ghostDrag?.start(art, cur.x, cur.y, item.en);
      }
      if (this.garmentDrag.dragging) {
        this.ghostDrag?.move(cur.x, cur.y);
      }
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', onWinMove);
      window.removeEventListener('pointerup', onWinUp);
      window.removeEventListener('pointercancel', onWinCancel);
    };
    const onWinUp = (ev: PointerEvent) => {
      if (!this.garmentDrag || ev.pointerId !== this.garmentDrag.pointerId) return;
      const gd = this.garmentDrag;
      this.garmentDrag = null;
      cleanup();
      this.ghostDrag?.clear();
      if (gd.dragging) {
        this.suppressClick = true;
        this.scope.after(260, () => {
          this.suppressClick = false;
        });
        this.finishGarmentDrop(gd.item, ev.clientX, ev.clientY);
      }
    };
    const onWinCancel = () => {
      if (!this.garmentDrag) return;
      this.garmentDrag = null;
      cleanup();
      this.ghostDrag?.clear();
    };

    window.addEventListener('pointermove', onWinMove, { passive: true });
    window.addEventListener('pointerup', onWinUp);
    window.addEventListener('pointercancel', onWinCancel);
    this.garmentDrag = {
      pointerId: e.pointerId,
      item,
      startLogX: log.x,
      startLogY: log.y,
      dragging: false,
      fromPanel: true,
      cleanups: [cleanup],
    };
  }

  private finishGarmentDrop(item: ItemDef, clientX: number, clientY: number): void {
    if (!this.canvas || !canEquipWardrobeItem(item, this.game.s.inventory.ownedItems)) return;
    const pt = svgPoint(this.canvas, clientX, clientY);
    const pPose = this.sim?.getPlayerPose() ?? { x: -160, y: 240 };
    const overPlayer = Math.hypot(pt.x - pPose.x, pt.y - (pPose.y - 42)) <= 66;
    const overMirror = Math.hypot(pt.x - -152, pt.y - 120) <= 50;
    if (overPlayer || overMirror) {
      if (item.slot === 'wand') {
        const handSlot: HandSlot = pt.x >= pPose.x ? 'left_hand' : 'right_hand';
        this.objectMenu?.close(false);
        void this.equipPhysicalHandheld(item, handSlot);
      } else if (item.slot === 'bag') {
        const bag = physicalOfSave(this.game.s).bags.find((b) => b.skinId === item.id);
        if (bag) {
          const targetSlot: EquipmentSlot =
            bagLabel(bag).grip === 'back' ? 'back' : pt.x >= pPose.x ? 'left_hand' : 'right_hand';
          this.objectMenu?.close(false);
          void this.equipPhysicalBag(bag, targetSlot, ['home_storage']);
        }
      } else {
        this.objectMenu?.close(false);
        void this.equipWardrobeGarment(item);
      }
    } else {
      // 未落到人物身上：安静回滚预览，不提交 setOutfit
      this.game.audio.gentle();
    }
  }

  private enterBed(bed: BedTargetDescriptor): void {
    this.activeSeat = null;
    this.sleepBed = bed.sleepBed;
    this.charAction = 'sleep';
    this.hideCharOnBed = false;
    const bedRef = this.bedEntityRef(bed.sleepBed.id);
    this.runtime?.entityState.patch(bedRef, { blanketOn: true });
    if (bed.sleepBed.id === 'bedroom_bed') {
      this.interaction = toggleBedBlanket(this.interaction, true);
    }
    this.runtime?.pose.enterBed({
      targetRef: bedRef,
      anchor: { x: bed.sleepBed.centerX, y: bed.sleepBed.pillowY },
      exitAnchor: bed.wakePoint,
      bedBottomY: bed.sleepBed.bottomY,
    });
    this.sim?.setPlayerPose(bed.wakePoint.x, bed.wakePoint.y, 'down', { lock: true });
    this.game.audio.pop();
    this.showBubbleAt(bed.sleepBed.centerX, Math.max(66, bed.sleepBed.pillowY - 46), 'Time for bed.', '盖好被子暖暖睡一觉～', '🌙', 'bed');
    this.speakThrottled('Time for bed.');
    this.draw();
  }

  private wakePlayerFromCurrentBed(speak: boolean): void {
    const beds = collectAllBeds(this.defs, this.room.furniture);
    const wakePos = wakePointForBed(this.sleepBed?.id, beds) ?? this.runtime?.pose.release() ?? null;
    this.runtime?.pose.release();
    const bx = this.sleepBed?.centerX ?? wakePos?.x ?? -232;
    this.sleepBed = null;
    this.activeSeat = null;
    this.charAction = 'stand';
    this.hideCharOnBed = false;
    this.sim?.setPlayerPostureLocked(false);
    if (wakePos) {
      this.sim?.setPlayerPose(wakePos.x, wakePos.y, 'down', { lock: false });
    }
    for (const bed of this.room.furniture) {
      if (bed.furnitureId === 'bed' && bed.state.sleeping) {
        void this.game.do({ type: 'setFurnitureState', room: this.roomId, instanceId: bed.instanceId, state: { ...bed.state, sleeping: false } });
      }
    }
    this.game.audio.pop();
    if (speak) {
      this.showBubbleAt(bx, 162, 'Wake up!', '睡醒起床啦！', '☀️', 'bed');
      this.speakThrottled('Wake up!');
    }
    this.draw();
  }

  private bedEntityRef(bedId: string): SceneEntityRef {
    if (bedId.startsWith('furn:')) {
      return { sceneId: 'home', kind: 'furniture', id: bedId.slice(5) };
    }
    return { sceneId: 'home', kind: 'builtin', id: bedId };
  }

  private getBedState(bedId: string): { blanketOn: boolean; pillowSide: 'left' | 'right' } {
    const ref = this.bedEntityRef(bedId);
    const st = this.runtime?.entityState.get(ref);
    const defaultBlanket = bedId === 'bedroom_bed' ? this.interaction.bedBlanketOn : true;
    const defaultPillow = bedId === 'bedroom_bed' ? this.interaction.bedPillowSide : 'left';
    const blanketOn = typeof st?.blanketOn === 'boolean' ? st.blanketOn : defaultBlanket;
    const pillowSide = st?.pillowSide === 'right' || st?.pillowSide === 'left' ? st.pillowSide : defaultPillow;
    return { blanketOn, pillowSide };
  }

  private bedVisualX(bedId: string): number {
    if (bedId === 'bedroom_bed') return -232;
    if (this.sleepBed?.id === bedId) return this.sleepBed.centerX;
    const id = bedId.replace(/^furn:/, '');
    const placed = this.room.furniture.find((f) => f.instanceId === id);
    const def = placed ? this.defs.get(placed.furnitureId) : undefined;
    if (placed && def) return artTransform(def, placed).x + def.artW * 0.5;
    return -232;
  }

  private setBlanketState(on: boolean, bedId = 'bedroom_bed'): void {
    const ref = this.bedEntityRef(bedId);
    this.runtime?.entityState.patch(ref, { blanketOn: on });
    if (bedId === 'bedroom_bed') {
      this.interaction = toggleBedBlanket(this.interaction, on);
    }
    this.game.audio.pop();
    const bx = this.bedVisualX(bedId);
    const en = on ? 'Pull up the blanket.' : 'Take off the blanket.';
    const zh = on ? '盖好小被子啦～' : '掀开小被子透透气～';
    this.showBubbleAt(bx, 168, en, zh, '🌙', 'blanket');
    this.speakThrottled(en);
    this.draw();
  }

  private toggleBedPillowState(bedId = 'bedroom_bed'): void {
    const cur = this.getBedState(bedId);
    const nextSide: 'left' | 'right' = cur.pillowSide === 'left' ? 'right' : 'left';
    const ref = this.bedEntityRef(bedId);
    this.runtime?.entityState.patch(ref, { pillowSide: nextSide });
    if (bedId === 'bedroom_bed') {
      this.interaction = toggleBedPillowSide(this.interaction);
    }
    this.game.audio.pop();
    this.draw();
    // 拍枕头：枕头原地左右轻晃（保持在床中间，幅度很小），气泡挪到床头板上方，不盖住枕头
    const pillowEl = this.canvas?.querySelector<SVGElement>(`[data-bed-pillow="true"][data-bed-id="${CSS.escape(bedId)}"]`) ?? null;
    pillowEl?.classList.add('is-fluffing');
    this.scope.after(820, () => pillowEl?.classList.remove('is-fluffing'));
    let anchor = { x: this.bedVisualX(bedId), y: 168 };
    if (pillowEl && bedId !== 'bedroom_bed' && this.canvas) {
      const box = pillowEl.getBoundingClientRect();
      const top = svgPoint(this.canvas, box.left + box.width / 2, box.top);
      anchor = { x: top.x, y: top.y - 34 };
    }
    this.showBubbleAt(anchor.x, anchor.y, 'Fluff the pillow!', '拍拍软软的枕头～', '☁️', 'pillow');
  }

  private itemWorldAnchor(item: SceneItemInstance): { approach: { x: number; y: number }; visual: { x: number; y: number } } {
    const items = this.currentSceneItems();
    const anchors = collectRoomAnchors(this.defs, this.room.furniture);
    const pPose = this.sim?.getPlayerPose() ?? { x: 185, y: 292, facing: 1 as const };
    const petPose = this.sim?.getPetPose() ?? { x: 256, y: 304 };
    const pose = resolveItemWorldPose(item, items, anchors, pPose, petPose, true);
    if (item.location.kind === 'container') {
      if (item.location.owner.kind === 'builtin' && item.location.owner.id === 'bedroom_toybox') {
        const tb = BUILT_IN_HOME_OBJECT_MAP.get('bedroom_toybox');
        return { approach: { x: tb?.standX ?? -66, y: tb?.standY ?? 304 }, visual: { x: pose.x, y: pose.y } };
      }
      return { approach: { x: pose.x, y: Math.min(342, pose.y + 34) }, visual: { x: pose.x, y: pose.y } };
    }
    if (item.location.kind === 'anchor') {
      if (item.location.owner.kind === 'builtin') {
        const built = BUILT_IN_HOME_OBJECT_MAP.get(item.location.owner.id);
        if (built) return { approach: { x: built.standX, y: built.standY }, visual: { x: pose.x, y: pose.y } };
      }
      return { approach: { x: pose.x, y: Math.min(342, pose.y + 42) }, visual: { x: pose.x, y: pose.y } };
    }
    return { approach: { x: pose.x, y: Math.min(342, pose.y + 10) }, visual: { x: pose.x, y: pose.y } };
  }

  private targetWorldAnchor(target: DropTarget): { approach: { x: number; y: number }; visual: { x: number; y: number } } {
    const anchors = collectRoomAnchors(this.defs, this.room.furniture);
    if (target.kind === 'floor') {
      return { approach: { x: target.x, y: target.y }, visual: { x: target.x, y: target.y } };
    }
    if (target.kind === 'actor') {
      if (target.actorId === 'pet') {
        const pet = this.sim?.getPetPose() ?? { x: 256, y: 304 };
        return { approach: { x: pet.x - 38, y: pet.y }, visual: { x: pet.x + 14, y: pet.y - 6 } };
      }
      const p = this.sim?.getPlayerPose() ?? { x: 185, y: 292 };
      return { approach: { x: p.x, y: p.y }, visual: { x: p.x + 18, y: p.y - 34 } };
    }
    const found = anchors.find(
      (a) =>
        a.owner.kind === target.owner.kind &&
        a.owner.id === target.owner.id &&
        (target.kind === 'container' ? a.kind === 'container' : a.anchorId === target.anchorId),
    );
    if (target.owner.kind === 'builtin') {
      const built = BUILT_IN_HOME_OBJECT_MAP.get(target.owner.id);
      if (built) {
        const visual = { x: found?.x ?? built.x, y: found?.y ?? built.y - 16 };
        // 多边外围可达接近点：覆盖大床、餐桌、床头柜、玄关鞋柜与院子长椅，避免放小物品时提示过不去
        if (built.fn === 'sleep_bed' || built.id === 'bedroom_bed') {
          const candidates = [
            { x: built.standX, y: built.standY },
            { x: built.x - 54, y: Math.min(342, built.y - 10) },
            { x: built.x + 54, y: Math.min(342, built.y - 10) },
            { x: built.x, y: Math.min(342, built.y + 20) },
            { x: built.x - 44, y: Math.min(342, built.y + 18) },
            { x: built.x + 44, y: Math.min(342, built.y + 18) },
          ];
          const best = this.sim?.findBestReachableAnchor(candidates, 44);
          return { approach: best ?? { x: built.standX, y: built.standY }, visual };
        }
        if (built.id === 'dining') {
          const candidates = [
            { x: built.standX, y: built.standY },
            { x: built.x, y: Math.min(344, built.y + 26) },
            { x: built.x, y: Math.max(WALL_ROWS * CELL + 18, built.y - 54) },
            { x: built.x - 76, y: Math.min(344, built.y + 12) },
            { x: built.x + 76, y: Math.min(344, built.y + 12) },
          ];
          const best = this.sim?.findBestReachableAnchor(candidates, 44);
          return { approach: best ?? { x: built.standX, y: built.standY }, visual };
        }
        if (built.id === 'garden_bench') {
          const candidates = [
            { x: built.standX, y: built.standY },
            { x: built.x, y: Math.min(344, GARDEN.bench.sortY + 20) },
            { x: GARDEN.bench.minX - 22, y: GARDEN.bench.sortY + 8 },
            { x: GARDEN.bench.maxX + 22, y: GARDEN.bench.sortY + 8 },
          ];
          const best = this.sim?.findBestReachableAnchor(candidates, 44);
          return { approach: best ?? { x: built.standX, y: built.standY }, visual };
        }
        if (built.id === 'entryway_shoe_cabinet' || built.id === 'bedroom_nightstand') {
          const candidates = [
            { x: built.standX, y: built.standY },
            { x: built.x, y: Math.min(344, built.y + 24) },
            { x: built.x - 36, y: Math.min(344, built.y + 18) },
            { x: built.x + 36, y: Math.min(344, built.y + 18) },
          ];
          const best = this.sim?.findBestReachableAnchor(candidates, 44);
          return { approach: best ?? { x: built.standX, y: built.standY }, visual };
        }
        return {
          approach: { x: built.standX, y: built.standY },
          visual,
        };
      }
    }
    if (target.owner.kind === 'furniture') {
      const placed = this.room.furniture.find((f) => f.instanceId === target.owner.id);
      const def = placed ? this.defs.get(placed.furnitureId) : undefined;
      if (placed && def) {
        const t = artTransform(def, placed);
        const cx = found?.x ?? t.x + def.artW * 0.5;
        const cy = found?.y ?? t.y + def.artH * 0.52;
        const bottomY = (placed.y + WALL_ROWS + sizeOf(def, placed.rotation).h) * CELL;
        const leftX = placed.x * CELL - 18;
        const rightX = (placed.x + sizeOf(def, placed.rotation).w) * CELL + 18;
        const candidates = [
          { x: cx, y: Math.min(344, bottomY + 18) },
          { x: leftX, y: Math.min(344, bottomY - 12) },
          { x: rightX, y: Math.min(344, bottomY - 12) },
          { x: leftX, y: Math.min(344, cy + 16) },
          { x: rightX, y: Math.min(344, cy + 16) },
          { x: cx, y: Math.max(WALL_ROWS * CELL + 18, (placed.y + WALL_ROWS) * CELL - 14) },
        ];
        const best = this.sim?.findBestReachableAnchor(candidates, 46);
        return { approach: best ?? { x: cx, y: Math.min(344, bottomY + 18) }, visual: { x: cx, y: cy } };
      }
    }
    const vx = found?.x ?? -232;
    const vy = found?.y ?? 260;
    return { approach: { x: vx, y: Math.min(342, vy + 36) }, visual: { x: vx, y: vy } };
  }

  private handleSceneItemTap(instanceId: string): void {
    const items = this.currentSceneItems();
    const item = items.find((it) => it.instanceId === instanceId);
    if (!item) return;
    const def = SCENE_ITEM_DEF_MAP.get(item.defId);
    if (!def) return;

    const inspection = this.voiceQueue?.inspect({ en: def.en, zh: def.zh, defId: def.id, kind: def.kind, lines: def.tapLines });
    if (inspection) {
      const { visual } = this.itemWorldAnchor(item);
      this.showBubbleAt(visual.x, Math.max(54, visual.y - 48), inspection.en, inspection.zh, '🔊', 'word-click', false);
    }
    // 故事书：先走近故事书再打开轻浮绘本故事卡
    if (def.kind === 'book' && this.interaction.pickedItemId !== instanceId) {
      const loc = this.itemWorldAnchor(item);
      this.approachAndPerform(
        { sceneId: 'home', kind: 'item', id: instanceId },
        loc.approach,
        loc.visual.x,
        'read_book',
        () => {
          this.game.audio.page();
          const latest = this.currentSceneItems().find((it) => it.instanceId === instanceId);
          const page = typeof latest?.state?.page === 'number' ? latest.state.page : 0;
          this.storyCard?.open(page);
          this.interaction = { ...this.interaction, storyBookPage: page };
          this.showBubbleAt(loc.visual.x, Math.max(66, loc.visual.y - 54), def.en, def.zh, '📖', 'book');
        },
        { reachTolerance: 36 },
      );
      return;
    }

    // 八音盒：先走近八音盒再切换播放/停止既有儿歌
    if (def.kind === 'music' && this.interaction.pickedItemId !== instanceId) {
      const loc = this.itemWorldAnchor(item);
      this.approachAndPerform(
        { sceneId: 'home', kind: 'item', id: instanceId },
        loc.approach,
        loc.visual.x,
        'toggle_music',
        () => {
          const nextPlay = !this.interaction.musicBoxPlaying;
          this.interaction = { ...this.interaction, musicBoxPlaying: nextPlay };
          this.runtime?.entityState.patch({ sceneId: 'home', kind: 'item', id: instanceId }, { playing: nextPlay });
          if (nextPlay) {
            const title = this.game.audio.playRandomNurserySong(() => {
              this.interaction = { ...this.interaction, musicBoxPlaying: false };
              if (this.root.isConnected) this.draw();
            });
            this.showBubbleAt(loc.visual.x, Math.max(66, loc.visual.y - 54), title, '八音盒唱起温柔的儿歌啦！', '🎵', 'music', true, 'Play the music box.');
            this.speakThrottled('Play the music box.');
          } else {
            this.game.audio.stopSong();
            this.game.audio.click();
            this.showBubbleAt(loc.visual.x, Math.max(66, loc.visual.y - 54), 'Music Box', '八音盒休息啦～', '🎵', 'music');
          }
          void this.game.do({ type: 'updateSceneItemState', room: 'home', instanceId, state: { playing: nextPlay } });
          this.draw();
        },
        { reachTolerance: 36 },
      );
      return;
    }

    // 若已拿起同一件物品 → 触发亲切玩耍动作或放下提示
    if (this.interaction.pickedItemId === instanceId) {
      this.game.audio.pop();
      const p = this.sim?.getPlayerPose() ?? { x: -120, y: 290 };
      this.showBubbleAt(p.x, Math.max(72, p.y - 84), def.useLineEn, `玩${def.zh}真开心！`, '✨', 'item-use');
      this.speakThrottled(def.useLineEn);
      this.interaction = setPickedItem(this.interaction, null);
      this.draw();
      return;
    }

    // 43 号 H19 + 57 号 R4：点积木读「我们来数一数积木」——以前是**点一下就先读**（走不到 / 途中取消也误报）。
    // 现在名词在激活时读一次，动作句绑定在 definition 上、到达并成功提交之后才读。
    const voice = def.kind === 'block' ? this.blockCountVoice(item, def) : undefined;

    // 完整动作链拾取（走近 → 必要时开箱 → 伸手动画 → 提交 hand）
    this.requestPickSceneItem(instanceId, undefined, voice);
  }

  /** 积木的语音绑定：名词来自小物品 definition，动作句是场景显式声明的 count_blocks 组 */
  private blockCountVoice(
    item: SceneItemInstance,
    def: SceneItemDef,
  ): { refs: InteractionVoiceRefs; port: InteractionVoicePort } {
    const refs = bindInteractionVoice({
      defId: def.id,
      actionId: 'count_blocks',
      declaredActions: ['count_blocks'],
    });
    const loc = this.itemWorldAnchor(item);
    return {
      refs,
      port: {
        action: (r) => {
          const out = r.actionGroupId ? this.voiceQueue?.speakActionGroup(r.actionGroupId) : null;
          if (out) this.showBubbleAt(loc.visual.x, Math.max(66, loc.visual.y - 54), out.en, out.zh, '🔷', 'block-count');
        },
      },
    };
  }

  private takeItemOutOfToybox(instanceId: string): void {
    this.requestPickSceneItem(instanceId);
  }

  /** B10 完整拾取动作链：走近来源 → 若在关闭容器则先开箱 → 伸手拿取动画 → 提交 container/floor -> hand */
  private requestPickSceneItem(
    instanceId: string,
    onPicked?: () => void,
    voice?: { refs: InteractionVoiceRefs; port: InteractionVoicePort },
  ): void {
    const items = this.currentSceneItems();
    const item = items.find((it) => it.instanceId === instanceId);
    const def = item ? SCENE_ITEM_DEF_MAP.get(item.defId) : undefined;
    if (!item || !def) return;

    // 已经在玩家手里了
    if (item.location.kind === 'hand' && item.location.actorId === 'player') {
      this.interaction = setPickedItem(this.interaction, instanceId);
      this.draw();
      onPicked?.();
      return;
    }

    const src = this.itemWorldAnchor(item);
    this.approachAndPerform(
      { sceneId: 'home', kind: 'item', id: instanceId },
      src.approach,
      src.visual.x,
      'pick_item',
      (txToken) => {
        const latestItems = this.currentSceneItems();
        const latest = latestItems.find((it) => it.instanceId === instanceId);
        if (!latest) return false;
        // 若在未打开的容器里，先开盖
        if (latest.location.kind === 'container') {
          const ownerRef: SceneEntityRef = { sceneId: 'home', kind: latest.location.owner.kind, id: latest.location.owner.id };
          this.runtime?.entityState.patch(ownerRef, { open: true });
          if (latest.location.owner.id === 'bedroom_toybox') {
            this.interaction = toggleToyboxOpen(this.interaction, true);
          }
        }
        // 手满时不发未等待的旁路请求：在 commitPick 里严格先落旧物、再拿新物，避免并发抢占 right hand
        const pPose = this.sim?.getPlayerPose() ?? { x: src.approach.x, y: src.approach.y, facing: 1 as const };
        const commitPick = async (): Promise<boolean> => {
          const currentItems = this.currentSceneItems();
          const curHeld = itemInHand(currentItems, 'player', 'right');
          if (curHeld && curHeld.instanceId !== instanceId) {
            const pose = this.sim?.getPlayerPose() ?? pPose;
            const dropped = await this.commitSceneItemDrop(curHeld.instanceId, { kind: 'floor', x: pose.x - 16, y: pose.y + 4 }, false);
            if (!dropped || !this.root.isConnected) return false;
          }
          const ok = await this.commitSceneItemDrop(instanceId, { kind: 'actor', actorId: 'player', slot: 'right' }, true);
          if (ok && this.root.isConnected) onPicked?.();
          return ok;
        };
        const handPt = { x: pPose.x + 18 * pPose.facing, y: pPose.y - 34 };
        if (this.itemMotion) {
          const artwork = renderSceneItemArtwork(def.id, false);
          const motion = this.itemMotion;
          // 57 号 R4：伸手动画结束后才真正提交——生命周期等这个 Promise，动作语句在提交成功之后才读
          return new Promise<boolean>((resolve) => {
            motion.play({
              itemKey: instanceId,
              token: txToken,
              artworkSvg: artwork,
              from: src.visual,
              to: handPt,
              durationMs: 220,
              arcHeight: 14,
              onComplete: () => {
                if (!this.root.isConnected) {
                  resolve(false);
                  return;
                }
                void commitPick().then(resolve);
              },
            });
            this.draw();
          });
        }
        return commitPick();
      },
      { reachTolerance: 36, voice: voice?.refs, voicePort: voice?.port },
    );
  }

  /** B10 完整搬运/放置/投球动作链：预检容量 → 若未手持先去取 → 走近目标 → 再次校验 → 转移/抛物线动画 → 单次提交 */
  private requestPlaceSceneItem(instanceId: string, target: DropTarget): void {
    const items = this.currentSceneItems();
    const item = items.find((it) => it.instanceId === instanceId);
    const def = item ? SCENE_ITEM_DEF_MAP.get(item.defId) : undefined;
    if (!item || !def) return;

    // 预检目标容量（不丢手持物品）
    const preCheck = validateEntityTransfer(items, { kind: 'entity', instanceId, target }, this.runtime?.inFlight.lockedKeys());
    if (!preCheck.ok) {
      this.game.audio.gentle();
      const dst = this.targetWorldAnchor(target);
      this.showBubbleAt(dst.visual.x, Math.max(70, dst.visual.y - 44), preCheck.messageEn ?? 'Try another spot!', preCheck.messageZh ?? '这里放不下哦～', '🎁', 'drop-reject');
      this.speakThrottled(preCheck.reason === 'full' ? 'The toy box is full!' : 'Try another spot!');
      return;
    }

    // 远处拖拽未手持物品 → 两步动作链：先走去拿起（提交 #1），再搬运去目标（提交 #2）
    if (item.location.kind !== 'hand') {
      this.requestPickSceneItem(instanceId, () => {
        if (!this.root.isConnected) return;
        this.requestPlaceSceneItem(instanceId, target);
      });
      return;
    }

    // 投球给宠物：专用抛物线飞行轨迹 + 宠物追球（全场只有 1 个球，绝不双球！）
    if (target.kind === 'actor' && target.actorId === 'pet' && def.kind === 'ball') {
      this.requestThrowBallToPet(instanceId);
      return;
    }

    const dst = this.targetWorldAnchor(target);
    this.approachAndPerform(
      { sceneId: 'home', kind: 'item', id: instanceId },
      dst.approach,
      dst.visual.x,
      'place_item',
      (txToken) => {
        // 抵达后重新校验容量（避免途中箱子已满）
        const latestItems = this.currentSceneItems();
        const recheck = validateEntityTransfer(latestItems, { kind: 'entity', instanceId, target });
        if (!recheck.ok) {
          this.game.audio.gentle();
          this.showBubbleAt(dst.visual.x, Math.max(70, dst.visual.y - 44), recheck.messageEn ?? 'The box is full.', recheck.messageZh ?? '这里装满啦～', '🎁', 'drop-reject');
          return;
        }
        if (target.kind === 'container') {
          this.runtime?.entityState.patch({ sceneId: 'home', kind: target.owner.kind, id: target.owner.id }, { open: true });
          if (target.owner.id === 'bedroom_toybox') this.interaction = toggleToyboxOpen(this.interaction, true);
        }
        const pPose = this.sim?.getPlayerPose() ?? { x: dst.approach.x, y: dst.approach.y, facing: 1 as const };
        const handPt = { x: pPose.x + 18 * pPose.facing, y: pPose.y - 34 };
        if (this.itemMotion) {
          this.itemMotion.play({
            itemKey: instanceId,
            token: txToken,
            artworkSvg: renderSceneItemArtwork(def.id, false),
            from: handPt,
            to: dst.visual,
            durationMs: 240,
            arcHeight: 16,
            onComplete: () => {
              if (!this.root.isConnected) return;
              this.commitSceneItemDrop(instanceId, target, false);
            },
          });
          this.draw();
        } else {
          this.commitSceneItemDrop(instanceId, target, false);
        }
      },
      { reachTolerance: 42 },
    );
  }

  /** §8.2 完整投球给宠物：走至合理投掷距离 → 手部抛物线飞至可达落点 → 落地提交 → 宠物奔向落点接球 */
  private requestThrowBallToPet(instanceId: string): void {
    const petPose = this.sim?.getPetPose() ?? { x: 256, y: 304 };
    const pPose = this.sim?.getPlayerPose() ?? { x: 185, y: 292 };
    const dist = Math.hypot(petPose.x - pPose.x, petPose.y - pPose.y);
    // 若距离宠物超过 180 世界单位，先走近到投掷射程内再挥手投球
    const throwFrom =
      dist > 180
        ? {
            x: petPose.x + ((pPose.x - petPose.x) / Math.max(1, dist)) * 130,
            y: Math.min(338, Math.max(170, petPose.y + ((pPose.y - petPose.y) / Math.max(1, dist)) * 60)),
          }
        : { x: pPose.x, y: pPose.y };

    this.approachAndPerform(
      { sceneId: 'home', kind: 'actor', id: 'pet' },
      throwFrom,
      petPose.x,
      'throw_ball',
      (txToken) => {
        const curPlayer = this.sim?.getPlayerPose() ?? { x: throwFrom.x, y: throwFrom.y, facing: 1 as const };
        const curPet = this.sim?.getPetPose() ?? petPose;
        const handPt = { x: curPlayer.x + 18 * curPlayer.facing, y: curPlayer.y - 34 };
        // 计算宠物附近的真实可达落点（不随宠物瞬移）
        const landingPt = {
          x: Math.max(-448, Math.min(768, curPet.x + (curPet.x >= curPlayer.x ? 22 : -22))),
          y: Math.max(150, Math.min(342, curPet.y + 6)),
        };

        this.game.audio.pop();
        this.showBubbleAt(curPlayer.x, Math.max(66, curPlayer.y - 84), 'Fetch!', '丢球啦，快去接！', '🎾', 'throw-ball');
        this.speakThrottled("Let's play ball!");

        const finishThrow = (landing: { x: number; y: number }): void => {
          if (!this.root.isConnected) return;
          // 球落地才提交权威 location（只保留 1 个球，不生成第二个 .room-ball）
          const latest = this.currentSceneItems();
          const res = applyItemDrop(latest, instanceId, { kind: 'floor', x: landing.x, y: landing.y });
          if (res.ok) {
            this.interaction = setPickedItem(this.interaction, null);
            void this.game.do({ type: 'setSceneItems', room: 'home', items: res.items });
          }
          // 宠物连续跑向落点接球，真正接到时播 Good catch!
          this.sim?.chaseThrownBall(landing, () => {
            if (!this.root.isConnected) return;
            this.game.audio.petCall(this.game.s.pet.kind);
            this.showBubbleAt(landing.x, Math.max(66, landing.y - 46), 'Good catch!', '小伙伴接住皮球啦！', '🐾', 'pet-catch');
          });
        };

        // 57 号 T04：球的路线对着实体注册表的碰撞体扫掠（planThrownBall）——碰到桌腿 / 家具就在接触点弹开一次，落点不压实体
        const flight = this.sim ? this.sim.planThrownBall(handPt, landingPt) : { points: [handPt, landingPt], hitInstanceIds: [] };
        if (this.itemMotion && flight.points.length > 2) {
          // 弹了一下：先画到接触点的那一段，落地再画折出去的短弧（高度按剩余路程缩）
          const [start, hit, rest] = flight.points as [{ x: number; y: number }, { x: number; y: number }, { x: number; y: number }];
          const restLen = Math.hypot(rest.x - hit.x, rest.y - hit.y);
          const firstLen = Math.hypot(hit.x - start.x, hit.y - start.y);
          this.itemMotion.play({
            itemKey: instanceId,
            token: txToken,
            artworkSvg: renderSceneItemArtwork('bouncy_ball', false),
            from: start,
            to: hit,
            durationMs: Math.max(120, Math.round((420 * firstLen) / Math.max(1, firstLen + restLen))),
            arcHeight: 46,
            onComplete: () => {
              if (!this.root.isConnected) return;
              this.itemMotion?.play({
                itemKey: instanceId,
                token: txToken,
                artworkSvg: renderSceneItemArtwork('bouncy_ball', false),
                from: hit,
                to: rest,
                durationMs: Math.max(120, Math.round((420 * restLen) / Math.max(1, firstLen + restLen))),
                arcHeight: 18,
                onComplete: () => finishThrow(rest),
              });
              this.draw();
            },
          });
          this.draw();
        } else if (this.itemMotion) {
          this.itemMotion.play({
            itemKey: instanceId,
            token: txToken,
            artworkSvg: renderSceneItemArtwork('bouncy_ball', false),
            from: handPt,
            to: landingPt,
            durationMs: 420,
            arcHeight: 46,
            onComplete: () => finishThrow(landingPt),
          });
          this.draw();
        } else {
          finishThrow(landingPt);
        }
      },
      { reachTolerance: 48 },
    );
  }

  /** 57 号 R5：此刻小屋的小物品世界状态（权威 sceneItems + 权威手槽 + 背包） */
  private itemWorldState(): ItemWorldState {
    const phys = physicalOfSave(this.game.s);
    return { items: this.currentSceneItems(), hands: phys.hands, bags: phys.bags };
  }

  private homeMapId(): string {
    // 只读构造时定下的房间号，不经过 this.room（它要读 game.s）：
    // 晚安模式「我去休息啦」、回角色选择、退出登录都是先 closeProfile() 再卸场景，
    // 这时存档已经是空的，离图 unload 再去读 this.room 会抛 NO_PROFILE、把整次跳转打断在旧场景上
    return mapIdOfRoomId(this.roomId);
  }

  /** 位置栈解析器：锚点取当前房间真实锚点（家具增删后整套换掉），手的位置取此刻脚点 */
  private itemPlacement(): { readonly anchors: readonly AnchorSpec[]; readonly resolver: ItemPlacementResolver } {
    const anchors = collectRoomAnchors(this.defs, this.room.furniture);
    const player = this.sim?.getPlayerPose();
    const pet = this.sim?.getPetPose();
    const at = (p: { x: number; y: number } | undefined) => (p ? { x: p.x, y: p.y } : undefined);
    return {
      anchors,
      resolver: {
        mapId: this.homeMapId(),
        anchorAt: (owner: ObjectRef, anchorId: string, kind: 'surface' | 'container') => {
          const hit = anchors.find((a) => a.owner.kind === owner.kind && a.owner.id === owner.id && a.anchorId === anchorId && a.kind === kind);
          return hit ? { x: hit.x, y: hit.y } : undefined;
        },
        holderAt: (actorId: 'player' | 'pet') => at(actorId === 'pet' ? pet : player),
      },
    };
  }

  private itemStateSignature(state: ItemWorldState): string {
    return `${JSON.stringify(state.items)}|${JSON.stringify(state.hands)}`;
  }

  /** 进图：一次登记全部小物品（第一次出现不是位置变化，不发事件） */
  private loadItemLocations(): void {
    const sync = this.itemSync;
    if (!sync) return;
    const state = this.itemWorldState();
    const { resolver, anchors } = this.itemPlacement();
    this.itemSyncSignature = this.itemStateSignature(state);
    sync.load(this.homeMapId(), state, { resolver, anchors, reason: 'repair', revision: this.game.s.profile.revision });
  }

  /**
   * 存档变化之后（云端合并 / 回退 / 读档 / 别的动作）：按最终合法快照一次增量重建。
   * 状态没变就不碰几何；自己的提交已经落过地，这里只会补上外部改动并发 ItemLocationChanged。
   */
  private resyncItemLocations(): void {
    const sync = this.itemSync;
    if (!sync || this.itemCommitInFlight) return;
    const state = this.itemWorldState();
    const signature = this.itemStateSignature(state);
    if (signature === this.itemSyncSignature) return;
    this.itemSyncSignature = signature;
    const { resolver, anchors } = this.itemPlacement();
    sync.resync(
      this.homeMapId(),
      { items: sync.currentItems, hands: state.hands, bags: state.bags },
      state,
      { resolver, anchors, reason: 'repair', revision: this.game.s.profile.revision },
    );
  }

  private async commitSceneItemDrop(instanceId: string, target: DropTarget, keepPickedHighlight = false): Promise<boolean> {
    const items = this.currentSceneItems();
    const item = items.find((it) => it.instanceId === instanceId);
    const def = item ? SCENE_ITEM_DEF_MAP.get(item.defId) : undefined;
    if (!item || !def) return Promise.resolve(false);

    const petPose = this.sim?.getPetPose() ?? { x: -168, y: 314 };
    const playerPose = this.sim?.getPlayerPose() ?? { x: -120, y: 292 };
    const fallbackFloor = target.kind === 'actor' && target.actorId === 'pet'
      ? { x: petPose.x + 18, y: petPose.y + 4 }
      : { x: playerPose.x + 16, y: playerPose.y + 4 };

    const reject = (msgEn: string, msgZh: string): boolean => {
      this.game.audio.gentle();
      this.showBubbleAt(-156, 206, msgEn, msgZh, '🎁', 'drop-reject');
      this.draw();
      return false;
    };

    // 57 号 R5：走位置栈（规划 → 写存档 → 几何 + 附着 + 事件，一个 runtime commit）。
    // 没有统一运行层的旧场景退回原来的直接提交，行为不变。
    const sync = this.itemSync;
    let petPlayed = false;
    let blockGroupCount: number | undefined;
    let containerCount: number | undefined;
    if (sync) {
      const latest = this.itemWorldState();
      const { resolver, anchors } = this.itemPlacement();
      const planned = planItemTransfer(latest, instanceId, target, {
        fallbackFloor,
        inFlightIds: this.runtime?.inFlight.lockedKeys(),
      });
      if (!planned.ok || !planned.data) {
        const full = !planned.ok && planned.reason === 'full';
        return reject(
          full ? 'The toy box is full!' : (planned.ok ? 'Try another spot!' : (planned.messageEn ?? 'Try another spot!')),
          full ? '玩具箱装满啦，先拿出一个吧～' : (planned.ok ? '这里放不下，换个地方试试吧～' : (planned.messageZh ?? '这里放不下，换个地方试试吧～')),
        );
      }
      this.itemCommitInFlight = true;
      let committed;
      try {
        committed = await sync.commit({
          mapId: this.homeMapId(),
          resolver,
          anchors,
          latest,
          plan: planned.data,
          persist: (next) =>
            this.game
              .do({ type: 'setSceneItems', room: 'home', items: [...next.items], hands: next.hands })
              .then((ok) => (ok ? { ok: true as const } : { ok: false as const, reason: 'invalid' as const, messageEn: 'Could not save that.', messageZh: '这次没放成，再试一次吧～' })),
          revision: this.game.s.profile.revision,
          reason: 'transfer',
        });
      } finally {
        this.itemCommitInFlight = false;
      }
      if (!committed.ok) {
        return reject(committed.messageEn ?? 'Try again!', committed.messageZh ?? '这次没放成，再试一次吧～');
      }
      petPlayed = planned.data.petPlayed === true;
      blockGroupCount = planned.data.blockGroupCount;
      containerCount = planned.data.containerCount;
      // 位置栈已经落地：把签名对齐到存档，onStoreUpdate 不会再重复重建一次
      this.itemSyncSignature = this.itemStateSignature(this.itemWorldState());
    } else {
      const res = applyItemDrop(items, instanceId, target, fallbackFloor);
      if (!res.ok) {
        const full = res.reason === 'container_full';
        return reject(full ? 'The toy box is full!' : 'Try another spot!', full ? '玩具箱装满啦，先拿出一个吧～' : '这里放不下，换个地方试试吧～');
      }
      petPlayed = res.petPlayed === true;
      blockGroupCount = res.blockGroupCount;
      containerCount = res.containerCount;
      if (!(await this.game.do({ type: 'setSceneItems', room: 'home', items: res.items }))) return false;
    }

    this.game.audio.pop();
    this.interaction = setPickedItem(this.interaction, keepPickedHighlight ? instanceId : null);
    if (target.kind === 'container') {
      this.runtime?.entityState.patch({ sceneId: 'home', kind: target.owner.kind, id: target.owner.id }, { open: true });
      if (target.owner.id === 'bedroom_toybox') {
        this.interaction = toggleToyboxOpen(this.interaction, true);
        if (this.toyboxAutoCloseTimer !== null) window.clearTimeout(this.toyboxAutoCloseTimer);
        this.toyboxAutoCloseTimer = window.setTimeout(() => {
          this.toyboxAutoCloseTimer = null;
          if (!this.root.isConnected || !this.interaction.toyboxOpen) return;
          this.interaction = toggleToyboxOpen(this.interaction, false);
          this.runtime?.entityState.patch({ sceneId: 'home', kind: 'builtin', id: 'bedroom_toybox' }, { open: false });
          this.draw();
        }, 900);
      }
    }

    // 温和语音与气泡反馈（按物品类型区分球/毛绒熊，不刷屏、不重复领币）
    if (petPlayed) {
      this.game.audio.petCall(this.game.s.pet.kind);
      if (def.kind === 'plush') {
        this.sim?.triggerPetReact('give');
        this.showBubbleAt(petPose.x, Math.max(72, petPose.y - 46), 'Hug the teddy bear!', '小伙伴抱住了毛绒熊！', '🧸', 'pet-toy');
        this.speakThrottled('Hug the teddy bear!');
      } else {
        this.sim?.triggerPetReact('play');
        this.showBubbleAt(petPose.x, Math.max(72, petPose.y - 46), "Let's play ball!", '小伙伴开心地玩起来啦！', '🐾', 'pet-toy');
        this.speakThrottled("Let's play ball!");
      }
    } else if (blockGroupCount && target.kind !== 'actor') {
      const cnt = blockCountPhrase(blockGroupCount);
      const bx = target.kind === 'floor' ? target.x : target.kind === 'container' ? -156 : -232;
      const by = target.kind === 'floor' ? Math.max(82, target.y - 46) : 206;
      this.showBubbleAt(bx, by, cnt.en, cnt.zh, '🔷', 'block-count');
      this.speakThrottled(cnt.en);
    } else if (target.kind === 'actor') {
      this.showBubbleAt(playerPose.x, Math.max(72, playerPose.y - 84), def.pickLineEn, `拿起了${def.zh}，点床、桌面、玩具箱或地板放下～`, '✨', 'item-pick');
      this.speakThrottled(def.pickLineEn);
    } else if (target.kind === 'container') {
      const dst = this.targetWorldAnchor(target);
      this.showBubbleAt(dst.visual.x, Math.max(70, dst.visual.y - 60), 'Put it in the box!', `放进收纳箱啦（${containerCount ?? 1}/6）`, '🎁', 'toybox-in');
      this.speakThrottled('Put it in the box!');
    } else {
      const dst = this.targetWorldAnchor(target);
      this.showBubbleAt(dst.visual.x, Math.max(70, dst.visual.y - 42), def.en, `把${def.zh}放好啦！`, '✨', 'item-place');
      this.speakThrottled(def.en);
    }

    // 可选温和生活心愿检查（满足时柔和鼓励一次，不强迫、不阻断）
    const settledItems = this.currentSceneItems();
    for (const wish of BEDROOM_GENTLE_WISHES) {
      if (!this.completedGentleWishes.has(wish.id) && wish.check(settledItems)) {
        this.completedGentleWishes.add(wish.id);
        this.game.audio.sparkle();
        break;
      }
    }

    return true;
  }

  private commitZoneCurtain(zone: HomeZoneId, open: boolean, ratio: number): void {
    this.game.audio.click();
    this.getHomeDragPixi().playCurtainElastic(zone);
    const en = open ? 'Open the curtains.' : 'Close the curtains.';
    const zh = open ? '拉开窗帘啦！阳光照进来～' : '拉上窗帘啦，好温馨～';
    const anchor = windowBubbleAnchor(zone);
    this.showBubbleAt(anchor.x, anchor.y, en, zh, '🌟', `curtains-${zone}`);
    this.speakThrottled(en);
    void this.game.do({ type: 'setZoneState', room: 'home', zone, patch: { curtainsOpen: open, curtainRatio: ratio } });
  }

  private toggleBedroomLamp(): void {
    const lampObj = BUILT_IN_HOME_OBJECT_MAP.get('bedroom_nightstand');
    if (!lampObj) return;
    const nextOn = !isZoneLightOn(this.room, 'bedroom');
    this.game.audio.pop();
    const en = nextOn ? 'Turn on the light.' : 'Turn off the light.';
    const zh = nextOn ? '床头暖灯打开啦！' : '床头灯关掉啦～';
    this.showBubbleAt(lampObj.x, lampObj.y - 120, en, zh, nextOn ? '💡' : '🌙', 'bedroom-lamp');
    this.speakThrottled(en);
    void this.game.do({ type: 'setZoneState', room: 'home', zone: 'bedroom', patch: { lightOn: nextOn } });
  }

  /** 仅甜品店模式保留的轻弹窗回退（小屋已全面升级为顶部非遮挡宠物动作条） */
  private openLegacyPetModal(): void {
    const pet = this.game.s.pet;
    const def = this.game.content.petDef(pet.kind);
    if (!def) return;
    const spot: PetSpot = this.room.petSpot;
    void spot;
    openModal({
      title: '我的小伙伴',
      titleContent: this.label('My Little Friend', '我的小伙伴'),
      content: h('p', null, `${pet.name}正在小屋里等你一起玩呢～`),
      actions: [
        { label: this.label('Go Home', '回小屋照顾它'), variant: 'pink', onClick: () => this.game.goScene('home') },
        { label: this.label('Done', '好的'), variant: 'cream' },
      ],
    });
  }
}
