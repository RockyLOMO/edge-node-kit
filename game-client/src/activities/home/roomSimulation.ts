import { petActionOfAll } from '../../core/scene/actor/petSpecies';
/**
 * 60fps 房间实时模拟驱动器（原生 SVG + requestAnimationFrame，零第三方引擎）。
 *
 * 职责：
 * - 托管宠物自主 AI（漫步、玩家具、跟随主角、7 大原地实时演出、满屋追弹跳球）；
 * - 托管主角自由走动（点地走、点家具走过去再互动、按住主角拖拽牵手走）；
 * - 每帧仅改 `<g>` 的 transform 与局部动画 class，零 innerHTML 重建；
 * - 动态维护 `<g data-layer="y-sorted">` 深度排序（按脚底 y 坐标自然遮挡）；
 * - 在 `<g data-layer="fx">` 中生成脚印涟漪、小尘土、以及可戳破的彩虹洗澡泡泡。
 */
import type { FacingDir, FurnitureDef, PetKind, PlacedFurniture } from '../../core/types';
import { CELL, GARDEN, HOME_MIN_COL, HOME_TOTAL_COLS, HOME_WORLD_MAX_X, HOME_WORLD_MIN_X, HOME_ZONES, ROOM_H, ROOM_W, WALL_ROWS, isPoolWaterPoint, zoneForX, type HomeZoneId } from '../../core/home/room';
import type { PlacementActor } from '../../core/home/room';
import {
  DEFAULT_CAMERA_METRICS,
  clampCameraX,
  computeCameraMetrics,
  focusPointCameraX,
  indoorFollowTarget,
  INDOOR_CAMERA_HOLD_MS,
  zoneCameraX,
  zoneForCamera,
  type CameraMetrics,
} from '../../ui/interaction/sceneCamera';
import {
  clampFloorPoint,
  findNearestWalkableCell,
  findPath,
  isPixelWalkable,
  cellToPixel,
  pixelToCell,
  type NavGrid,
  type Vec2,
} from '../../core/home/roomNav';
import {
  commandPetFollow,
  commandPetReact,
  createPetAiState,
  dropPetFromGoneSurface,
  facingDirFromDelta,
  carryPetWithSurface,
  petLeaveSurface,
  PET_ACTOR,
  petIsRunning,
  petNestSleepPoint,
  setPetDockFocus,
  stepPetAi,
  stepPetFastRun,
  type PetAiMode,
  type PetAiState,
  type PetCollisionContext,
  type PetEnvironment,
  type PetReactKind,
} from '../../core/actor/petAi';
import { isOutdoorTime, isWeatherHarsh, isWeatherWelcoming, worldEnvironment } from '../../core/scene/weather/worldEnvironment';
import { weatherKindOf } from '../../core/scene/weather/weatherWords';
import { gardenFlowerTargets } from '../../core/scene/home/homeLayout';
import { PollinatorLayer, type PollinatorSelection } from '../../ui/scene/ambient/pollinatorLayer';
import { worldClock } from '../../core/scene/clock/worldClock';
import { motionOn } from '../../ui/feedback';
import { FootprintLayer, type ActorGaitState } from '../../ui/scene/movement/footprintLayer';
import { groundTap } from '../../ui/scene/interaction/groundTap';
import { speakGait } from '../../ui/scene/movement/movementFeedback';
import { createDestRing, spawnTapRipple } from '../../ui/scene/interaction/tapFeedback';
import { ORIENTATION_PAUSE_EVENT } from '../../ui/platform/orientationGuard';
import type { SceneScope, ManagedRaf } from '../../ui/scope';
import type { SceneRuntime } from '../../ui/scene/sceneRuntime';
import { SceneRenderer } from '../../ui/scene/rendering/sceneRenderer';
import { actorPoseSnapshot } from '../../ui/scene/actor/npcProjection';
import { laserTipOffset } from '../../renderers/actor/character';
import { PlayerWalker, type MotionCollisionContext, type StallGridSwitch, type WalkDispatchStatus, type WalkRequest } from '../../core/scene/movement/actorMovement';
import { GroundTapRecognizer, moveSession, type GroundTap } from '../../core/scene/movement/movementIntent';

import {
  ACTOR_WALK_SPEED,
  DEFAULT_APPROACH_TOLERANCE,
  OBJECT_APPROACH_JOG_THRESHOLD,
  OccupancyManager,
  buildApproachCandidates,
  planApproachPath,
} from '../../core/scene/navigation/spatialAnchors';
import { SurfaceBoard, buildHomeSurfaces, nearestWalkable, type SurfaceContext } from '../../core/scene/actor/surfaceAttachment';
import { PET_SPECIES_GAIT } from '../../core/scene/actor/petSpecies';
import { createAutoDoorDef, doorLineX, doorPassable, type AutoDoorDef, type AutoDoorState } from '../../core/scene/interaction/autoDoor';
import { DynamicDoorController, type DynamicDoorActor } from '../../core/scene/interaction/dynamicDoors';
import { indoorStallFallback, stepIndoorHandHold } from '../../core/scene/movement/indoorMotion';
import { canOccupy, resolvePenetration, type ActorFootprint } from '../../core/scene/navigation/collision';
import type { ResolvedCollider } from '../../core/scene/navigation/entityGeometry';
import type { EntityGeometryRegistry } from '../../core/scene/entityRegistry';
import { PET_FOOTPRINT, PLAYER_FOOTPRINT } from '../../core/scene/movement/actorFootprints';
import {
  HOME_DOOR_LEAF_ID,
  HOME_DOOR_OPEN_STATE_KEY,
  HOME_MAP_ID,
  buildHomeEntityRegistry,
  homeEntityLayoutKey,
  homeNavSignature,
  homeOwnerInstanceIds,
  planBallFlight,
  resolveReachableFootpoint,
  type BallFlightPlan,
  type FootpointDiagnosis,
} from '../../core/scene/home/homeEntities';
import { buildHomeNavGrid, homeFurnitureApproach, homeSameRegion } from '../../core/home/homeStarterLayout';
import { buildEntityNavGrid, nearestStandablePoint, type EntityNavGrid } from '../../core/scene/navigation/entityNav';
import { footprintLandingRule, type FootprintKind, type FootprintSurface } from '../../core/scene/movement/footsteps';

/** 泳池里主角的游动速度（世界单位 / 秒） */
export const PLAYER_SWIM_SPEED = 60;
/** 泳池里入水 / 出水过渡的时长 */
export const POOL_ENTER_MS = 600;

/** 57 号 §7：网址是否带 ?collisionDebug=1（只在开发构建会被问到；生产构建里调用它的分支是死代码） */
function collisionDebugWanted(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.location !== 'undefined' &&
    new URLSearchParams(window.location.search).get('collisionDebug') === '1'
  );
}

const PET_SPECIES: readonly PetKind[] = ['cat', 'dog', 'rabbit', 'duck'];
/** 小伙伴被叫到主人身边 / 走到家具跟前那一段的地面速度（比追主人的上限 184 略慢） */
const PET_FAST_RUN_SPEED = 178;
/** 跑回主人身边：规划时的 reachTolerance，也是被挡时「这么近就算到了」的半径 */
const PET_SUMMON_REACH = 30;
/** 被叫到主人身边：候选落点离主人最多这么远（主人身侧 42 再留一点），再远的环绕备选点不算「到主人身边」 */
const PET_SUMMON_MAX_STAND_OFF = 48;
/** 57-B：主角 / 小伙伴在注册表动态角色层里的 id（setCollisionContext 的 actorId） */
const PLAYER_ACTOR_ID = 'player';
const PET_ACTOR_ID = 'pet:home';
/** 走到家具跟前（饮水台等）：规划时不留余量，被挡在离接近点这么近就算到了 */
const PET_FURNITURE_REACH = 12;
/** 57 号 §4.4 补：顶死了换一级细格时，终点在一级的安全边距里，最多挪这么远去找一级可走的合法脚点 */
const isPetSpecies = (kind: FootprintKind): kind is PetKind => (PET_SPECIES as readonly string[]).includes(kind);
import { HOME_ENTRY_ARRIVAL } from '../../core/scene/mapRegistry';

const SVG_NS = 'http://www.w3.org/2000/svg';

export type { WalkDispatchStatus } from '../../core/scene/movement/actorMovement';

export interface RoomSimCallbacks {
  onBubble: (anchor: Vec2, en: string, zh: string, icon?: string, tag?: string) => void;
  onBubblePop: (anchor: Vec2) => void;
  onBallKick: (anchor: Vec2) => void;
  onPetReactDone?: (kind: PetReactKind) => void;
  onUnreachable?: (anchor: Vec2) => void;
  onCamera?: (x: number, y: number, w: number, h: number) => void;
  onFrame?: () => void;
  /** 点选院子里的蜜蜂 / 蝴蝶（由外层接语音与气泡；模拟层不直接依赖 Game） */
  onPollinatorSelect?: (selection: PollinatorSelection) => void;
  /** 院子里除主角外的在场人物（如做客 NPC 人物）位置，用于人靠近惊飞传粉昆虫 */
  getPeople?: () => readonly Vec2[];
}

interface FloatingBubble {
  el: SVGGElement;
  x: number;
  y: number;
  vx: number;
  vy: number;
  phase: number;
  lifeMs: number;
  maxLifeMs: number;
}

export class RoomSimulation {
  /**
   * 40 单位布局格（摆放 / 表面 / 宠物 / 测试读它）。57 号 M3-home：它从实体注册表派生（homeStarterLayout.buildHomeNavGrid），
   * 注册表又从布局表建——只有一个方向，餐桌 / 餐椅附近不再是「格挡一套、扫掠另一套」。
   */
  private nav!: NavGrid;
  /**
   * 57 号：小屋里所有实体（内置设施、已摆放家具含地毯 / 墙面家具、门叶），主角的精确碰撞都对着它。
   * 带 SceneRuntime 时就是 runtime.geometry.registry（小物品位置同步等别的 lane 登记在同一张图上），布局签名变了才重建。
   */
  private entities!: EntityGeometryRegistry;
  /** 57 号：由实体几何派生的导航细格，只给主角寻路和接近用；this.nav 仍是 40 单位布局格（摆放 / 表面 / 宠物 / 测试） */
  private entityNav!: EntityNavGrid;
  /** 57 号 §4.4：同一张注册表按小伙伴身位（半径 8）栅格化的细格——它被家具挡住时在这上面重规划（注册表重建时跟着换） */
  private petEntityNav!: EntityNavGrid;
  /** 当前注册表里 'home' 的全部碰撞体：按几何版本缓存，门叶开合 / 家具挪动后自动重取；牵手拖拽和合法脚点判断直接用 */
  private homeCollidersCache: readonly ResolvedCollider[] = [];
  private homeCollidersRevision = Number.NaN;
  /** 上一次建注册表时的布局签名：没变就什么都不重建 */
  private entityLayoutKey = '';
  /** 注册表的几何版本和导航签名：onCommit 里靠它们判断「细格要不要重建」（只有门叶开合时不重建） */
  private navRevision = Number.NaN;
  private navSignature = '';
  /** 主角 / 小伙伴的地面 footprint：共用型号（actorFootprints.ts：人形 11、小伙伴 8），和 57 号之前小屋实测的数一样 */
  private readonly playerFootprint: ActorFootprint = PLAYER_FOOTPRINT;
  private readonly petFootprint: ActorFootprint = PET_FOOTPRINT;
  /** 57 号 M2（C04）：小伙伴走路的实体碰撞上下文（stepPetAi 用；注册表重建时跟着换） */
  private petCollision!: PetCollisionContext;
  /** 57 号 §4.4：落点合法化的诊断（初始站位 / 换场景 / 读档 / 家具挪到脚下时挪过人就记一条；调试图层和测试读） */
  private readonly footpointDiagnostics: FootpointDiagnosis[] = [];
  /** 主角当前这一程走路用的那一层细格（一级 / 二级）；布局没变的 syncRoom 把同一层还给 walker，免得它白白重规划 */
  private walkNav: NavGrid | null = null;
  /** 57 号 §7：碰撞调试图层（只在开发构建挂；运行时模块是动态 import 进来的，这里只按用到的两个方法写类型） */
  private debugLayer: { sync(): void; dispose(): void } | null = null;
  private pollinators: PollinatorLayer | null = null;
  private defs: Map<string, FurnitureDef>;
  private placed: readonly PlacedFurniture[];
  private pet: PetAiState;
  private petSleeping = false;
  private petDocked = false;

  /**
   * 主角运动：公共 PlayerWalker（位置、朝向、路径、自动小跑、步态相位、到达与取消）。
   * 小屋是全部物理地图的移动标杆，这里把小屋已验证的规则交给了公共层，自己和别的场景一起使用它。
   */
  private readonly player: PlayerWalker;
  /** 正面（down）视图是否保持镜像：手势都画在正面，小伙伴在左边时镜像一下，伸出的手才指向它 */
  private playerFrontFacing: 1 | -1 = 1;
  private playerPoseLocked = false;
  /** 47 号 §6：公共脚印层（ground-fx 子层）与主角 / 宠物当前的脚印种类 */
  private footprints: FootprintLayer | null = null;
  private unsubRuntimeCommit: (() => void) | null = null;
  private laserTip=laserTipOffset();
  private leadHand:'left'|'right'='left';
  private playerFootKind: FootprintKind = 'human_shoe';
  private petFootKind: FootprintKind = 'cat';
  /** 49↔50 联动：院子地表积雪 S ≥ 15 时，院子里的脚印自动切为浅冷灰蓝雪地压痕色 */
  private outdoorSnow = false;
  private lastCamX = Number.NaN;
  private lastCamY = Number.NaN;
  private lastCamW = Number.NaN;
  private lastCamH = Number.NaN;
  private playerDocked = false;
  private playerHandHold = false;
  private playerHandTarget: Vec2 | null = null;
  private destRingPos: Vec2 | null = null;
  private destRingEl: SVGGElement | null = null;
  /** 49 号 §3：点地面的双击识别（拖家具、多指、pointercancel、分区导航、点到家具时由 roomEditor clearGroundTaps） */
  private readonly groundTaps = new GroundTapRecognizer();
  private activeDustNodes = new Set<SVGGElement>();

  private fxLayer: SVGGElement | null = null;
  private petEl: SVGGElement | null = null;
  private petFlipEl: SVGGElement | null = null;
  private petAnimEl: SVGGElement | null = null;
  private petPropEl: SVGGElement | null = null;
  private charEl: SVGGElement | null = null;
  private charFlipEl: SVGGElement | null = null;
  private charAnimEl: SVGGElement | null = null;
  private heldItems:SVGGElement[]=[];
  private handTargets:Partial<Record<FacingDir,{item:SVGGElement;socket:SVGGElement}[]>>={};
  private heldFacing?:FacingDir;
  private bindHandTargets(){
    this.handTargets={};
    this.heldFacing=undefined;
    if(!this.heldItems.length||!this.charEl)return;
    for(const dir of ['left','right','down','up'] as const){
      const cls=dir==='left'||dir==='right'?'side-'+dir:dir;
      const sockets=this.charEl.querySelectorAll<SVGGElement>('.dir-'+cls+' [data-slot-item]');
      for(const socket of sockets){
        const item=this.heldItems.find(el=>encodeURIComponent(el.dataset.sceneItem!)===socket.dataset.slotItem);
        if(item){
          item.setAttribute('transform','translate(0 0)');
          (this.handTargets[dir]??=[]).push({item,socket});
        }
      }
    }
    this.attachHeldItems(this.player.motion.facingDir);
  }
  private attachHeldItems(dir:FacingDir){
    if(this.heldFacing===dir)return;
    this.heldFacing=dir;
    for(const {socket,item} of this.handTargets[dir]??[])socket.append(item);
  }
  private ballEl: SVGGElement | null = null;
  private laserEl: SVGGElement | null = null;
  private laserBeamEl: SVGLineElement | null = null;
  private svgEl: SVGSVGElement | null = null;
  private readonly extendedHome: boolean;
  private camMetrics: CameraMetrics = DEFAULT_CAMERA_METRICS;
  private preferredZone: HomeZoneId | null = 'living';
  private camX = -90;
  private camTargetX = -90;
  private camManualUntil = 0;
  private autoFollowCamera = false;
  /** 跨房间互动宠物加速跑回主角身边的待执行队列 */
  /**
   * 房间自己推进的一段小伙伴路程（加速跑回主人身边、走到家具跟前）。
   * 57 号 M2：reach 和规划这一段时的 reachTolerance 是同一个数——被挡在离终点这么近的地方就算到了；
   * onUnreachable 是「被家具挡住、重规划也绕不过去」时收场用的——不瞬移、不假装到了。
   */
  private petFastRun: { path: Vec2[]; onArrive: () => void; onUnreachable?: () => void; reach: number } | null = null;
  /** 49 号 §6：小屋里能附着的表面和它们的占用（和 SceneRuntime 的座位 / 床位是同一份 OccupancyManager） */
  private readonly surfaces: SurfaceBoard;
  /** 这一刻的表面条件：主人在用哪些家具、哪些面有水 */
  private surfaceCtx: SurfaceContext = {};
  /** 内置设施这一刻能不能上（浴缸有水、窗户没被挡） */
  private surfaceBuiltins: Record<string, boolean> = {};
  /** 房间编辑器来答「主人现在占着哪些家具、哪些内置面能用」的探针；没接 = 主人什么都没占 */
  private playerUseProbe: (() => { owners: readonly string[]; sleeping: boolean; builtins?: Record<string, boolean> }) | null = null;
  /** 主人占着的家具清单的上一次取值（按内容比较，变了才动占用簿） */
  private playerUseKey = '';
  private playerAsleep = false;
  /** 单调时钟（按帧累加）：宠物专属动作的冷却按它算 */
  private petClock = 0;
  /** 50 号 §5 / 统一动态门控制器：厨房 ↔ 院子的自动门（只有带院子的大宅才有） */
  private readonly door: AutoDoorDef = createAutoDoorDef({ id: 'garden_auto_door', ...GARDEN.door });
  private readonly doors: DynamicDoorController = new DynamicDoorController([
    {
      id: 'garden_auto_door',
      mapId: HOME_MAP_ID,
      axis: 'x',
      linePos: GARDEN.door.x,
      spanMin: GARDEN.door.y1,
      spanMax: GARDEN.door.y2,
      slant: GARDEN.door.slant,
      thickness: 2,
      mode: 'shared',
      blocks: ['player', 'npc', 'pet'],
      autoDoor: GARDEN.door,
      leafStyle: 'bi_parting',
      waitGap: 24,
    },
  ]);
  private get doorState(): AutoDoorState {
    return this.doors.snapshot('garden_auto_door') ?? { phase: 'closed', openness: 0, holdLeftMs: 0 };
  }
  /** 主角此刻正停在门前等门开（不前进、不扣体力、脚步不动） */
  private playerWaitingForDoor = false;
  /** 上一帧门还在动（这一帧刚关严时再让画面层跟一次） */
  private doorWasActive = false;
  /** 没有人走动时多久看一次户外时段 */
  private idleProbeIn = 0;
  /** 50 号 §6.1：天气连续适宜是从什么时候开始的（真实时钟毫秒）；null = 现在不适宜 */
  private weatherGoodSince: number | null = null;
  /** 回屋的落点（屋里离自动门最近的合法地面），按导航缓存 */
  private petHome: { nav: NavGrid; point: Vec2 | null } | null = null;
  /** 主角此刻是不是在泳池里（画面层据此换成下水的画法） */
  playerInPool = false;


  private bubbles: FloatingBubble[] = [];
  private lastPropKey = '';
  private readonly runtime?: SceneRuntime;
  private readonly renderer: SceneRenderer;
  private unsubRuntimeTick: (() => void) | null = null;
  private unsubRenderer: (() => void) | null = null;
  private raf: ManagedRaf | null = null;
  private externalPaused = false;
  private modePaused = false;
  private disposed = false;

  constructor(
    private readonly scope: SceneScope,
    defs: Map<string, FurnitureDef>,
    placed: readonly PlacedFurniture[],
    sleeping: boolean,
    private readonly cb: RoomSimCallbacks,
    extendedHome = false,
    initialArrival?: {
      point: Vec2;
      petPoint: Vec2;
      facing?: FacingDir;
      zoneId?: HomeZoneId;
    },
    runtime?: SceneRuntime,
  ) {
    this.runtime = runtime;
    this.surfaces = new SurfaceBoard(runtime?.occupancy ?? new OccupancyManager());
    this.renderer = new SceneRenderer({ diagnostics: runtime?.diagnostics });
    this.defs = defs;
    this.placed = placed;
    this.petSleeping = sleeping;
    this.extendedHome = extendedHome;
    // 57 号：实体注册表（runtime.geometry.registry）+ 由它派生的 40 格和导航细格（全部实体都在注册表里，餐桌 / 餐椅是校准过的精确定义）
    this.rebuildEntityGeometry();

    const arrival = extendedHome
      ? initialArrival ?? {
          point: HOME_ENTRY_ARRIVAL.point,
          petPoint: HOME_ENTRY_ARRIVAL.petPoint,
          facing: HOME_ENTRY_ARRIVAL.facing,
          zoneId: 'entryway' as HomeZoneId,
        }
      : { point: { x: 185, y: 292 }, petPoint: { x: 256, y: 304 }, facing: 'down' as FacingDir, zoneId: 'living' as HomeZoneId };

    // 57 号：初始站位是合法脚点——到达点 / 旧档里的位置压着家具时回到最近的、和原来同一片可走区域的合法点，不带着重叠开始走
    const startPlayer = this.settleFootpoint(arrival.point, this.playerFootprint, 'initial', 'player');
    const startPet = this.settleFootpoint(arrival.petPoint, this.petFootprint, 'initial', 'pet');
    this.player = new PlayerWalker(startPlayer, {
      grid: this.entityNav.inflated,
      session: moveSession,
      hooks: {
        onUnreachable: (pt) => this.cb.onUnreachable?.(pt),
        onWalkStart: (dest, ringAt) => {
          this.spawnTapRipple(dest);
          this.showDestRing(ringAt);
        },
        // 49 号 §3：双击升级为跑，目的地圈再荡开第二道波纹
        onRunStart: (dest) => this.spawnTapRipple(dest, true),
        onWalkEnd: () => this.clearDestRing(),
      },
    });
    if (arrival.facing) this.player.setFacingDir(arrival.facing);
    this.walkNav = this.entityNav.inflated;
    // 57 号 §4.4 补：这一程走二级细格（贴着家具边的路）重规划之后仍然挤不动时，换一级再规划一次（见 stallGridFallback）
    this.player.setStallGridSource((candidates) => this.stallGridFallback(candidates));
    // 57 号：主角的每一步都对着实体注册表做精确扫掠（大宅和旧客厅都一样）；actorId 让主角进注册表的动态角色层（57-B：角色之间的软避让）
    this.player.setCollisionContext(this.playerCollision);
    // 57 号：小伙伴的起点也按这张地图的地板范围夹——以前按旧客厅夹，五区大宅里玄关的起点会被拉回客厅右沿 (x ≤ 376)
    this.pet = createPetAiState(startPet, sleeping, startPlayer, this.nav);
    this.syncPetCollisionActor();
    this.rebuildSurfaces();
    if (extendedHome) {
      const startZone: HomeZoneId = arrival.zoneId ?? zoneForX(startPlayer.x);
      this.preferredZone = startZone;
      if (this.runtime) {
        this.camMetrics = this.runtime.camera.metrics;
        const zCamX = zoneCameraX(startZone, this.camMetrics);
        this.runtime.setCameraTarget(zCamX, true);
        this.camX = this.runtime.camera.x;
        this.camTargetX = this.runtime.camera.targetX;
      } else {
        const zCamX = zoneCameraX(startZone, this.camMetrics);
        this.camX = zCamX;
        this.camTargetX = zCamX;
      }
    }

    if (this.runtime) {
      this.unsubRenderer = this.runtime.attachRenderer(this.renderer);
      this.unsubRuntimeTick = this.runtime.onTick((dtMs) => this.tick(dtMs));
      this.unsubRuntimeCommit = this.runtime.onCommit(() => {
        // 57 号 R1：这一帧提交后实体几何版本动了（门叶开合 / 别的 lane 经 runtime.geometry 改了小屋上的实体）：细格按需重建
        this.onGeometryCommit();
        this.footprints?.commit(performance.now());
      });
    }

    this.scope.listen(window, ORIENTATION_PAUSE_EVENT, (ev: Event) => {
      const detail = (ev as CustomEvent<{ paused?: boolean }>).detail;
      this.externalPaused = Boolean(detail?.paused);
      this.syncPauseState();
    });
  }

  private nearestSafe(pt: Vec2): Vec2 {
    const clamped = clampFloorPoint(pt, this.nav);
    if (isPixelWalkable(this.nav, clamped.x, clamped.y)) return clamped;
    const cell = findNearestWalkableCell(this.nav, pixelToCell(clamped.x, clamped.y, this.nav));
    return cell ? cellToPixel(cell.c, cell.r, this.nav) : clamped;
  }

  /**
   * 57 号：按当前布局建实体注册表、40 单位布局格和主角 / 小伙伴的导航细格。
   * 布局签名没变就直接返回 false——整块重画也会走 syncRoom，没挪家具时不重建、geometryRevision 不变、细格缓存照用。
   * 带 SceneRuntime 时注册表就是 runtime.geometry.registry：登记完 adoptMap，让生命周期（updateEntity / dispose）接管这些实例；
   * 门叶默认按「开」登记，细格建好以后才把门此刻真实的开合推给它——导航格从不把门叶栅格化进去。
   */
  private rebuildEntityGeometry(): boolean {
    const key = homeEntityLayoutKey(this.defs, this.placed, this.extendedHome);
    if (key === this.entityLayoutKey) return false;
    this.entityLayoutKey = key;
    const geometry = this.runtime?.geometry;
    this.entities = buildHomeEntityRegistry({ defs: this.defs, placed: this.placed, extendedHome: this.extendedHome, registry: geometry?.registry });
    if (this.extendedHome) this.doors.bindRegistry(this.entities);
    else this.doors.bindRegistry(null);
    geometry?.adoptMap(HOME_MAP_ID);
    this.rebuildNavFromRegistry();
    return true;
  }

  /** 按当前注册表重算 40 格、两张细格、小伙伴的碰撞上下文，再把门叶的真实状态推回去（注册表变了才调用） */
  private rebuildNavFromRegistry(): void {
    const bounds = this.extendedHome ? { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS } : undefined;
    this.nav = buildHomeNavGrid(this.entities, bounds);
    this.homeCollidersCache = this.entities.queryMapColliders(HOME_MAP_ID, undefined, { includeDynamicObstacles: false });
    this.homeCollidersRevision = this.geometryRevision;
    // 门是条件边：细格永远按「门开着」栅格化（门叶关着时先按开写、建完再写回真实状态），门洞在导航里一直可走
    const leafClosed = this.doorLeafOpen() === false;
    if (leafClosed) this.writeDoorLeaf(true);
    this.petEntityNav = buildEntityNavGrid({ registry: this.entities, mapId: HOME_MAP_ID, bounds: this.nav, footprint: this.petFootprint });
    this.petCollision = {
      registry: this.entities,
      mapId: HOME_MAP_ID,
      footprint: this.petFootprint,
      // 57-B：小伙伴在动态角色层里的 id（给了才接入角色之间的软避让；宠物侧的推进由移动 lane 接）
      actorId: PET_ACTOR_ID,
      // 57 号 §4-6：要去附着的表面 / 回的窝所在的家具，走近它时不算挡路
      ownerInstanceIds: (owner) => homeOwnerInstanceIds(this.entities, owner),
      // 57 号 §4-4：40 单位的布局格不知道精确定义的占地（餐桌左边那一列在它眼里是通的），被挡住就在细格上重新寻路
      replan: (from, to) => {
        const res = this.petEntityNav.planPath(from, to);
        return res.status === 'unreachable' ? null : res.path;
      },
    };
    this.entityNav = buildEntityNavGrid({
      registry: this.entities,
      mapId: HOME_MAP_ID,
      bounds: this.nav,
      footprint: this.playerFootprint,
    });
    this.navSignature = homeNavSignature(this.entities, HOME_MAP_ID);
    this.syncDoorLeaf();
  }

  /** 注册表此刻的几何版本（就是注册表自己的那一个；没有实体 = NaN） */
  private get geometryRevision(): number {
    return this.entities.geometryRevision(HOME_MAP_ID);
  }

  /** 门叶此刻在注册表里的状态：true = 开够能过（collider 停用）；没有门叶（旧客厅）= undefined */
  private doorLeafOpen(): boolean | undefined {
    const leaf = this.entities.listInstances(HOME_MAP_ID).find((i) => i.instanceId === HOME_DOOR_LEAF_ID);
    return leaf ? Boolean(leaf.state?.[HOME_DOOR_OPEN_STATE_KEY]) : undefined;
  }

  /** 把门叶的碰撞状态写进注册表：带运行时走 geometry.updateEntity——帧内暂存、提交阶段和这一帧画面写下的开合度一起落地 */
  private writeDoorLeaf(open: boolean): void {
    const current = this.entities.listInstances(HOME_MAP_ID).find((i) => i.instanceId === HOME_DOOR_LEAF_ID);
    if (!current) return;
    const state = { [HOME_DOOR_OPEN_STATE_KEY]: open };
    const geometry = this.runtime?.geometry;
    if (geometry?.hasEntity(HOME_DOOR_LEAF_ID)) geometry.updateEntity(HOME_DOOR_LEAF_ID, { state });
    else this.entities.updateInstance({ ...current, state: { ...current.state, ...state } });
  }

  /**
   * 57 号 R1：帧提交阶段实体几何版本动了。只有门叶开合（导航签名没变）就只记下版本；
   * 别的 lane 经 runtime.geometry 改了小屋上的实体（签名变了）才按注册表重算 40 格和细格，并把主角剩下的路交回 walker 复核。
   */
  private onGeometryCommit(): void {
    const revision = this.geometryRevision;
    if (revision === this.navRevision) return;
    const signature = homeNavSignature(this.entities, HOME_MAP_ID);
    if (signature === this.navSignature) {
      this.navRevision = revision;
      return;
    }
    const wasExact = this.walkNav !== null && this.walkNav === this.entityNav.exact;
    this.navRevision = revision;
    this.rebuildNavFromRegistry();
    this.player.setCollisionContext(this.playerCollision);
    this.walkNav = wasExact ? this.entityNav.exact : this.entityNav.inflated;
    this.player.setGrid(this.walkNav);
  }

  /** 主角的碰撞上下文：对着当前注册表做精确扫掠，并以 'player' 进动态角色层（57-B） */
  private get playerCollision(): MotionCollisionContext {
    return { registry: this.entities, mapId: HOME_MAP_ID, footprint: this.playerFootprint, actorId: PLAYER_ACTOR_ID };
  }

  private syncPetCollisionActor(): void {
    if (this.petOffGround() || (this.pet.mode === 'sleep' && this.pet.targetFurnInstanceId)) {
      this.doors.dispose();
    this.entities.removeActor(PET_ACTOR_ID);
      return;
    }
    const actor = this.entities.getActor(PET_ACTOR_ID);
    if (!actor) {
      this.entities.upsertActor({ id: PET_ACTOR_ID, mapId: HOME_MAP_ID, footprint: this.petFootprint, pos: this.pet });
    } else if (actor.pos.x !== this.pet.x || actor.pos.y !== this.pet.y) {
      this.entities.moveActor(PET_ACTOR_ID, this.pet);
    }
  }

  /**
   * 门叶的碰撞状态和门的开合同步：开够（doorPassable）= state.open 为真，门叶 collider 停用；否则挡人。
   * 只在「开够 / 没开够」变化时写注册表；带运行时时帧内暂存、提交阶段落地（动画和碰撞同一个 commit）。
   */
  private syncDoorLeaf(): void {
    if (!this.extendedHome) return;
    const open = doorPassable(this.doorState, this.door);
    if (this.doorLeafOpen() === open) return;
    this.writeDoorLeaf(open);
  }

  /** 小屋的实体几何注册表（57 号：渲染 / 调试 / 别的模块只读用；实例随家具布局变化） */
  get entityGeometry(): EntityGeometryRegistry {
    return this.entities;
  }

  /** 主角寻路用的实体导航细格（一级膨胀 / 二级精确；40 单位布局格仍是 RoomSimulation 内部那张） */
  get entityNavGrid(): EntityNavGrid {
    return this.entityNav;
  }

  /** 40 单位布局格（由注册表派生；摆放 / 表面 / 宠物 / 测试读它） */
  get layoutGrid(): NavGrid {
    return this.nav;
  }

  /** SceneNpcLayer shares the live room renderer and the current ground effect layer. */
  get npcRenderPorts(): Readonly<{ renderer: SceneRenderer; footprints: FootprintLayer | null }> {
    return { renderer: this.renderer, footprints: this.footprints };
  }

  /** 49 号 §6：小屋能附着的表面和它们的占用（给小物品位置同步当附着簿用；和 SceneRuntime 的座位 / 床位是同一份 OccupancyManager） */
  get surfaceBoard(): SurfaceBoard {
    return this.surfaces;
  }

  /** 注册表里 'home' 此刻的全部碰撞体；按几何版本缓存（门叶开合 / 家具挪动后自动重取） */
  private get homeColliders(): readonly ResolvedCollider[] {
    const revision = this.geometryRevision;
    if (revision !== this.homeCollidersRevision) {
      this.homeCollidersCache = this.entities.queryMapColliders(HOME_MAP_ID, undefined, { includeDynamicObstacles: false });
      this.homeCollidersRevision = revision;
    }
    return this.homeCollidersCache;
  }

  /** 落点合法化的诊断（57 号 §4.4：挪过人就记一条） */
  getFootpointDiagnostics(): readonly FootpointDiagnosis[] {
    return this.footpointDiagnostics;
  }

  /**
   * 57 号 §4.4 / M2-4：一个角色在当前布局里的合法脚点——可达优先。
   * 已经合法（地板里、不压实体）原样保留；不合法时在周围找最近的、和原来同一片可走区域（细格同一连通分量、同一个区）的合法点，
   * 找不到才退到最近的合法点、再退到已校验的出生点，每一种都记诊断。
   */
  private settleFootpoint(pt: Vec2, footprint: ActorFootprint, reason: FootpointDiagnosis['reason'], actorId: 'player' | 'pet'): Vec2 {
    const zone = zoneForX(pt.x);
    const sameRegion = homeSameRegion(this.entityNav, pt);
    const result = resolveReachableFootpoint({
      registry: this.entities,
      mapId: HOME_MAP_ID,
      pt,
      footprint,
      actorId,
      reason,
      clamp: (p) => clampFloorPoint(p, this.nav),
      sameRegion: (cand) => zoneForX(cand.x) === zone && sameRegion(cand),
      spawn: this.extendedHome ? HOME_ENTRY_ARRIVAL.point : { x: 185, y: 292 },
    });
    if (result.moved > 0) {
      this.footpointDiagnostics.push(result);
      if (this.footpointDiagnostics.length > 32) this.footpointDiagnostics.shift();
    }
    return result.to;
  }

  /** 主角起步前站到合法脚点上（刚起身、被家具挪到脚下时不带着重叠开始走） */
  private settlePlayerFoot(): void {
    const pm = this.player.motion;
    const legal = this.settleFootpoint({ x: pm.x, y: pm.y }, this.playerFootprint, 'furniture_moved', 'player');
    if (legal.x !== pm.x || legal.y !== pm.y) {
      pm.x = legal.x;
      pm.y = legal.y;
    }
  }

  /**
   * 57 号：走路目标的合法化。目标在实体的安全边距里或实体里时，改成离它最近、而且从主角当前位置过去基本不用绕的
   * 合法脚点（nearestStandablePoint）——点桌子边时人停在玩家这一侧的桌腿外，不会被挪到桌子另一侧。
   * 目标在实体深处（点了双人床中间，一个身位之外再 35 单位里都没有合法点）不挪，交给 PlayerWalker 的环绕候选点和
   * 「过不去」提示，和以前一样。
   */
  private legalGoal(pt: Vec2): { point: Vec2; nudged: boolean } {
    const clamped = clampFloorPoint(pt, this.nav);
    if (canOccupy(clamped, this.playerFootprint, this.homeColliders)) return { point: clamped, nudged: false };
    const stand = nearestStandablePoint(clamped, this.player.pos, this.playerFootprint, this.homeColliders, this.entityNav);
    if (!stand) return { point: clamped, nudged: false };
    const legal = clampFloorPoint(stand, this.nav);
    return canOccupy(legal, this.playerFootprint, this.homeColliders) ? { point: legal, nudged: true } : { point: clamped, nudged: false };
  }

  /**
   * 57 号：给主角分派一程 walking（寻路 + 接近都走这里）：
   * 1. 起点先回到合法脚点，不让扫掠从重叠开始；
   * 2. 目标按 legalGoal 挪到玩家这一侧的合法脚点；挪过的目标按「固定站位」走（不再套 ±18 / ±24 的环绕备选点，
   *    否则离主角更近的备选点会赢，人就停得离点的那一下很远）；
   * 3. 按起点 / 终点选导航细格的层级（buildEntityNavGrid.gridFor：落进一级安全边距或一级寻不到路就退到二级精确栅格），
   *    再交给 PlayerWalker 寻路；
   * 4. 路径中间点若离实体不足一个身位（二级细格的格心可以贴着实体），挪到精确合法的位置——
   *    否则扫掠到不了那个点，主角会顶在实体边上（PlayerWalker 重规划后如实报「过不去」）。
   * dispatch 的第二个参数告诉调用方这一程是不是「固定站位」。
   */
  private dispatchPlayerWalk(
    dispatch: (goal: Vec2, alternates: readonly Vec2[] | undefined, exact: boolean) => WalkDispatchStatus,
    target: Vec2,
    alternates?: readonly Vec2[],
  ): WalkDispatchStatus {
    this.settlePlayerFoot();
    const goal = this.legalGoal(target);
    const legalAlternates = alternates?.map((pt) => this.legalGoal(pt).point);
    const grid = this.entityNav.gridFor(this.player.pos, goal.point);
    this.walkNav = grid;
    this.player.setGrid(grid);
    const status = dispatch(goal.point, legalAlternates, goal.nudged);
    if (status === 'walking') this.legalizePlayerPath();
    return status;
  }

  /**
   * 57 号 §4.4 补：主角这一程走的是二级细格，重规划之后仍然挤不动（拐进两件家具相接的死角，比如卧室衣柜和床头——
   * 两件内置设施的碰撞体在 (−280, 200) 一个角相接；同一层上重规划只会得到同一条路）时，PlayerWalker 来问换哪一层：
   * 给一级（整段离家具一个身位的路，本来就能绕过床走到衣柜跟前），它在一级上按候选站位再规划一次。
   * 只在走二级时才有得换；这一程之后主角留在一级上（下一次分派照常按起点 / 终点重新选层）。
   */
  private stallGridFallback(candidates: readonly Vec2[]): StallGridSwitch | null {
    const nav = this.entityNav;
    if (this.walkNav !== nav.exact) return null;
    this.walkNav = nav.inflated;
    return indoorStallFallback(nav, candidates, point => canOccupy(point, this.playerFootprint, this.homeColliders));
  }

  /** 终点不动：差一点点够不着时由到达容差和「贴着终点停下」收尾；只把中间点挪到精确合法的位置 */
  private legalizePlayerPath(): void {
    const path = this.player.motion.path;
    const colliders = this.homeColliders;
    for (let i = 0; i < path.length - 1; i++) {
      const wp = path[i];
      if (canOccupy(wp, this.playerFootprint, colliders)) continue;
      const fixed = resolvePenetration(wp, this.playerFootprint, colliders, this.playerFootprint.radius + 8, 2);
      if (!fixed) continue;
      const clamped = clampFloorPoint(fixed, this.nav);
      if (canOccupy(clamped, this.playerFootprint, colliders)) path[i] = clamped;
    }
  }

  /** 房间家具或宠物休眠状态变化时同步导航网格（保留宠物和主角的当前位置；醒来时立刻清空头顶 Zzz）。 */
  syncRoom(defs: Map<string, FurnitureDef>, placed: readonly PlacedFurniture[], sleeping: boolean): void {
    const wasSleeping = this.petSleeping;
    this.defs = defs;
    this.placed = placed;
    this.petSleeping = sleeping;
    // 57 号：布局真变了才重建实体注册表（40 格跟着从注册表派生）和导航细格；主角换到细格上走路，精确碰撞对着新注册表。
    // 布局没变时把这一程正在用的那一层细格原样还给 walker（PlayerWalker.setGrid 会复核剩余路径，换一层会白白触发重规划）；
    // 变了就换到新细格的同层（目标在安全边距里的那一程只有二级寻得到路），剩下的路让 walker 按新网格复核 / 重规划
    const prevNav = this.entityNav;
    const layoutChanged = this.rebuildEntityGeometry();
    if (!layoutChanged && this.walkNav) {
      this.player.setGrid(this.walkNav);
    } else {
      const wasExact = this.walkNav !== null && this.walkNav === prevNav.exact;
      this.walkNav = wasExact ? this.entityNav.exact : this.entityNav.inflated;
      this.player.setGrid(this.walkNav);
    }
    this.player.setCollisionContext(this.playerCollision);

    this.rebuildSurfaces();
    // 57 号 §4.4：家具挪到脚下（或读档 / 云端合并后压着重叠）时回到最近的、可达的合法脚点，不带着重叠继续走；挪过人就记诊断
    const safePlayer = this.settleFootpoint(this.player.pos, this.playerFootprint, layoutChanged ? 'furniture_moved' : 'save_load', 'player');
    this.player.motion.x = safePlayer.x;
    this.player.motion.y = safePlayer.y;
    const safePet = this.settleFootpoint({ x: this.pet.x, y: this.pet.y }, this.petFootprint, layoutChanged ? 'furniture_moved' : 'save_load', 'pet');
    if (wasSleeping && !sleeping) {
      this.pet = { ...this.pet, x: safePet.x, y: safePet.y, mode: 'idle', reactKind: null, path: [], targetFurnInstanceId: null, targetFurnDefId: null };
      this.lastPropKey = '';
      this.syncPetProps();
    } else if (!wasSleeping && sleeping) {
      // 49 号 §6：正趴在床 / 桌上时被叫去睡觉：先安全下来，落地后再睡（不瞬移）
      this.pet = this.petOffGround()
        ? petLeaveSurface(this.pet, this.nav, { kind: 'sleep' }).state
        : { ...this.pet, x: safePet.x, y: safePet.y, mode: 'sleep', reactKind: null, path: [] };
      this.lastPropKey = '';
      this.syncPetProps();
    } else if (sleeping && this.pet.mode === 'sleep' && this.pet.targetFurnInstanceId) {
      const nest = placed.find((p) => p.instanceId === this.pet.targetFurnInstanceId);
      const keepPos = nest ? petNestSleepPoint(defs, nest) : safePet;
      this.pet = { ...this.pet, x: keepPos.x, y: keepPos.y };
    } else if (!this.petOffGround()) {
      // 在面上 / 正在上下的时候位置是表面上的点（落在家具格子里，本来就不「可走」），不能被拉回最近的可走点
      this.pet = { ...this.pet, x: safePet.x, y: safePet.y };
    }
  }

  // ───────────────── 49 号 §6：表面附着 ─────────────────

  /** 宠物正在上 / 待在 / 下来自一个表面（地面的位置不是可走点，脚印、位置修正都要让开） */
  private petOffGround(): boolean {
    const a = this.pet.action;
    return this.pet.mode === 'autonomy' && Boolean(a && a.surfaceId && a.phase !== 'approach');
  }

  /**
   * 按当前的家具重算能附着的表面。家具只是挪了位置（面还在）：趴在上面的跟着走；
   * 家具被删除 / 水放掉 / 窗帘拉上（面没了）：趴在上面的当场落回它上来时记下的出口，不悬空
   */
  private rebuildSurfaces(): void {
    const defs = this.extendedHome ? buildHomeSurfaces({ nav: this.nav, defs: this.defs, placed: this.placed, builtins: this.surfaceBuiltins }) : [];
    this.surfaces.rebuild(defs);
    const id = this.pet.action?.surfaceId;
    if (!id) return;
    const surface = this.surfaces.get(id);
    this.pet = surface ? carryPetWithSurface(this.pet, surface) : dropPetFromGoneSurface(this.pet, this.nav);
  }

  /** 内置设施这一刻能不能上（浴缸有水了 / 水放掉了、窗帘拉上了）：重算表面，正在上面的照上面那条规则落地 */
  setSurfaceBuiltin(id: string, on: boolean): void {
    if (this.surfaceBuiltins[id] === on) return;
    this.surfaceBuiltins[id] = on;
    if (id === 'bath_tub') {
      // 浴缸是这个屋里唯一会真的有水 / 没水的面：水放了鸭子才进得去（院子的泳池常常有水，另算）
      this.surfaceCtx = { ...this.surfaceCtx, waterOn: on ? ['builtin:bath_tub'] : [] };
    }
    this.rebuildSurfaces();
  }

  /** 房间编辑器接进来：每一帧问一次「主人此刻占着哪些家具（坐 / 睡 / 洗澡）、是不是睡着了、哪些内置面能用」 */
  setPlayerUseProbe(probe: () => { owners: readonly string[]; sleeping: boolean; builtins?: Record<string, boolean> }): void {
    this.playerUseProbe = probe;
  }

  /**
   * 主人优先：主人开始用一张床 / 一个浴缸 / 一个座位时，上面要是还趴着小伙伴，它现在就下来（平滑落到出口），
   * 主人这边照常进行，不会因为「宠物占着」被拒绝；主人占着的面小伙伴也不会再去选。
   */
  private syncPlayerUse(): void {
    const use = this.playerUseProbe?.() ?? { owners: [], sleeping: false };
    for (const [id, on] of Object.entries(use.builtins ?? {})) this.setSurfaceBuiltin(id, on);
    this.playerAsleep = use.sleeping;
    const key = use.owners.join('|');
    if (key !== this.playerUseKey) {
      this.playerUseKey = key;
      for (const owner of use.owners) {
        if (this.surfaces.othersOn(owner, 'player').includes(PET_ACTOR)) this.pet = petLeaveSurface(this.pet, this.nav).state;
      }
      this.surfaces.releaseActor('player');
      this.surfaceCtx = { ...this.surfaceCtx, playerUsing: [...use.owners] };
    }
    if (!use.owners.length) return;
    // 主人自己的占用同样记在占用簿里（上面还有小伙伴在下来的时候先记不上，它一落地下一帧就补上）
    const mine = this.surfaces.heldBy('player');
    for (const d of this.surfaces.all()) {
      if (!use.owners.includes(d.owner) || mine.includes(d)) continue;
      if (this.surfaces.reserve(d.id, 'player', 1, 3)) this.surfaces.occupy(d.id, 'player', 1, 3);
    }
  }

  /** 小伙伴此刻在做的自主动作（给用例和提示用）：没有就返回 null */
  getPetAction(): { id: string; phase: string; anim: string; surfaceId: string | null; lift: number } | null {
    const a = this.pet.mode === 'autonomy' ? this.pet.action : null;
    return a ? { id: a.id, phase: a.phase, anim: a.anim, surfaceId: a.surfaceId, lift: this.pet.lift ?? 0 } : null;
  }

  /** 50 号 §4：泳池水面里的一点。人物下了水只能在水面范围内活动（脚下那块，比整片水面略小） */
  isPoolWaterPoint(pt: Vec2): boolean {
    return this.extendedHome && isPoolWaterPoint(pt);
  }

  /**
   * 50 号 §4：把姿态锁着的主角挪到 pt（泳池里游动、入水 / 上岸的过渡），还没锁的话先锁上。
   * 锁定期间每帧不写 transform（见 applyEntityTransforms），所以锁着的这个人挪位置只能由这里写：姿态内部不变，只挪站位。
   */
  slideLockedPlayerTo(pt: Vec2, facing: FacingDir = 'up'): void {
    this.setPlayerPose(pt.x, pt.y, facing, { lock: true, exact: true });
    this.charEl?.setAttribute('transform', `translate(${pt.x.toFixed(1)} ${pt.y.toFixed(1)})`);
  }

  // ───────────────── 50 号 §5：自动门 ─────────────────

  /** 自动门这一刻的开合度（0 关 .. 1 全开） */
  get doorOpenness(): number {
    return this.doorState.openness;
  }

  get doorPhase(): AutoDoorState['phase'] {
    return this.doorState.phase;
  }

  /** 主角这一刻是不是正停在门前等门开 */
  get playerAtDoor(): boolean {
    return this.playerWaitingForDoor;
  }

  /** 门要为谁开：门洞里站着的、朝门走过来的主角（含牵手拖拽）和小伙伴（按真实站位和剩下的路线） */
  private doorActors(): DynamicDoorActor[] {
    const pm = this.player.motion;
    const playerPath = this.playerHandHold && this.playerHandTarget ? [this.playerHandTarget] : pm.path;
    const playerSpeed = this.playerInPool || this.playerPoseLocked ? 0 : this.player.skipping ? ACTOR_WALK_SPEED : this.player.jogging ? 184 : ACTOR_WALK_SPEED;
    const species = this.pet.species ?? 'cat';
    const petSpeed = petIsRunning(this.pet, Math.hypot(this.player.pos.x - this.pet.x, this.player.pos.y - this.pet.y)) ? PET_SPECIES_GAIT[species].run : PET_SPECIES_GAIT[species].walk;
    const petPath = this.petFastRun?.path ?? this.pet.path;
    return [
      { id: PLAYER_ACTOR_ID, position: { x: pm.x, y: pm.y }, path: this.playerInPool || this.playerPoseLocked ? [] : playerPath, speed: playerSpeed, radius: this.playerFootprint.radius },
      { id: PET_ACTOR_ID, position: { x: this.pet.x, y: this.pet.y }, path: this.petOffGround() ? [] : petPath, speed: petSpeed, radius: this.petFootprint.radius },
    ];
  }

  /**
   * 50 号 §6.1：这一刻的户外环境（给宠物状态机）——户外时段 07:00–18:00（真实时钟）、有效天气适宜（不下雨雪、不是浓雾、
   * 不比 0℃ 更冷；温度按手机上的真实温度）、回屋的落点。不是带院子的大宅就不给（状态机和 49 号一样）。
   */
  private petEnvironment(): PetEnvironment | undefined {
    if (!this.extendedHome) return undefined;
    const now = worldClock.now();
    const snapshot = worldEnvironment.snapshot;
    // 太冷不看魔法降雪时的模拟温度：那是给积雪算的，手机上显示的是真实温度
    const temperatureC = snapshot.realKnown ? (snapshot.real?.temperatureC ?? null) : snapshot.effectiveTemperatureC;
    const welcoming = isWeatherWelcoming(snapshot.effective, temperatureC);
    const day = isOutdoorTime(now);
    if (welcoming) {
      if (this.weatherGoodSince === null) this.weatherGoodSince = now;
    } else this.weatherGoodSince = null;
    if (this.petHome?.nav !== this.nav) {
      const door = GARDEN.door;
      const y = (door.y1 + door.y2) / 2;
      let point: Vec2 | null = null;
      for (const dx of [44, 64, 92]) {
        point = nearestWalkable({ x: doorLineX(door, y) - dx, y }, this.nav);
        if (point) break;
      }
      this.petHome = { nav: this.nav, point };
    }
    return {
      outdoorOk: welcoming && day,
      goodForMs: welcoming && this.weatherGoodSince !== null ? Math.max(0, now - this.weatherGoodSince) : 0,
      mustComeIn: isWeatherHarsh(snapshot.effective, temperatureC),
      night: !day,
      homePoint: this.petHome.point,
      outdoors: { minX: GARDEN.minX, maxX: HOME_WORLD_MAX_X },
    };
  }

  /** 推一帧自动门：只有大宅（带院子）才有门；画面层每帧来读开合度。门叶的动态碰撞体在同一帧立刻同步到注册表 */
  private stepDoor(dtMs: number): void {
    if (!this.extendedHome) return;
    const wasPassable = doorPassable(this.doorState, this.door);
    this.doors.tick(dtMs, this.doorActors());
    // 开合度跨过「能过」的那一档同步元数据实体状态（兼容 50 号审计与既有单测）
    if (doorPassable(this.doorState, this.door) !== wasPassable) this.syncDoorLeaf();
  }

  /** 主角剩下的路要穿门、门还没开到能过、而且已经走到门前：这一帧原地等门 */
  private shouldHoldPlayerAtDoor(): boolean {
    if (!this.extendedHome) return false;
    const m = this.player.motion;
    const path = this.playerHandHold && this.playerHandTarget ? [this.playerHandTarget] : m.path;
    return this.doors.waits(PLAYER_ACTOR_ID, { x: m.x, y: m.y }, path, this.playerFootprint.radius);
  }

  /** 小伙伴剩下的路要穿门、门还没开够：原地等门，不硬撞门叶 */
  private shouldHoldPetAtDoor(): boolean {
    if (!this.extendedHome || this.petOffGround()) return false;
    const petPath = this.petFastRun?.path ?? this.pet.path;
    return this.doors.waits(PET_ACTOR_ID, this.pet, petPath, this.petFootprint.radius);
  }

  /** 关闭后如果主角或小伙伴脚点恰好压在门扇碰撞体上，安全推出到最近合法侧 */
  private evictActorsFromClosedDoor(): void {
    if (!this.extendedHome) return;
    if (!this.playerPoseLocked && !this.playerInPool) {
      const pm = this.player.motion;
      const safe = this.doors.evictOverlappingActor(pm, this.playerFootprint);
      if (safe) {
        pm.x = safe.x;
        pm.y = safe.y;
        this.entities.moveActor(PLAYER_ACTOR_ID, safe);
      }
    }
    if (!this.petOffGround()) {
      const safePet = this.doors.evictOverlappingActor(this.pet, this.petFootprint);
      if (safePet) {
        this.pet = { ...this.pet, x: safePet.x, y: safePet.y };
        this.entities.moveActor(PET_ACTOR_ID, safePet);
      }
    }
  }

  setAutoFollowCamera(enabled: boolean): void {
    this.autoFollowCamera = enabled;
  }

  /** 锁定/解锁主角姿态（坐姿/躺姿/入浴/离场期间禁止每帧 tick 覆盖 transform、facing、sortY） */
  setPlayerPostureLocked(locked: boolean): void {
    this.playerPoseLocked = locked;
    this.player.setLocked(locked);
    if (locked) this.clearDestRing();
  }

  isPlayerPostureLocked(): boolean {
    return this.playerPoseLocked;
  }

  /**
   * 直接同步主角站位与朝向（仅用于初始化、合法入座/起身/上床锚点，严禁作为远距离寻路兜底）。
   * 57 号 §4-4：不带 exact 的落点（起身 / 出浴 / 上岸）解析到最近且可达的合法脚点——不会带着和家具的重叠解锁。
   */
  setPlayerPose(x: number, y: number, facingDir?: FacingDir, opts?: { lock?: boolean; exact?: boolean }): void {
    const safe = opts?.exact ? { x, y } : this.settleFootpoint({ x, y }, this.playerFootprint, 'pose', 'player');
    this.player.setPose(safe.x, safe.y, facingDir);
    if (opts?.lock !== undefined) {
      this.playerPoseLocked = opts.lock;
      this.player.setLocked(opts.lock);
    }
    this.applyEntityTransforms();
  }

  /** 从多个外围候选接近点中选出对主角真实可达且最近的点（用于床具/大件放物，防误判不可达） */
  findBestReachableAnchor(candidates: readonly Vec2[], reachTolerance = 42): Vec2 | null {
    const safeCandidates: Vec2[] = [];
    for (const c of candidates) {
      const clamped = clampFloorPoint(c, this.nav);
      if (isPixelWalkable(this.nav, clamped.x, clamped.y)) {
        safeCandidates.push(clamped);
      } else {
        const cell = findNearestWalkableCell(this.nav, pixelToCell(clamped.x, clamped.y, this.nav));
        if (cell) safeCandidates.push(cellToPixel(cell.c, cell.r, this.nav));
      }
    }
    if (safeCandidates.length === 0) return null;
    const plan = planApproachPath(this.nav, this.player.pos, safeCandidates, {
      reachTolerance,
      maxEndpointDrift: 32,
    });
    if (plan.status !== 'path_found' && plan.status !== 'already_in_range') return null;
    return plan.dest;
  }

  /** 将宠物直接定位到指定合法点位（用于场景入场或门外等待位） */
  setPetPose(x: number, y: number, facingDir?: FacingDir): void {
    const safe = this.nearestSafe({ x, y });
    this.pet = {
      ...this.pet,
      x: safe.x,
      y: safe.y,
      path: [],
      sidestep: undefined,
      facingDir: facingDir ?? this.pet.facingDir,
      facing: facingDir === 'left' ? -1 : facingDir === 'right' ? 1 : this.pet.facing,
    };
    this.applyEntityTransforms();
  }

  getPlayerWalkStatus(): { walking: boolean; jogging: boolean; hasDestRing: boolean; pending: boolean } {
    return {
      walking: this.player.walking,
      jogging: this.player.jogging,
      hasDestRing: this.destRingPos !== null,
      pending: this.player.hasPending,
    };
  }

  /** 绑定最新渲染出的房间 SVG 节点并接入统一 SceneRenderer 与 SceneRuntime 单主循环 */
  attachSvg(svg: SVGSVGElement): void {
    this.svgEl = svg;
    this.fxLayer = svg.querySelector<SVGGElement>('[data-layer="fx"]');
    // 脚印层随 SVG 重挂载重建（旧印不会复活）
    this.footprints?.clear();
    const ground = svg.querySelector<SVGGElement>('[data-layer="ground-fx"]');
    this.footprints = new FootprintLayer(ground);
    this.petEl = svg.querySelector<SVGGElement>('[data-entity="pet"]');
    this.petFlipEl = this.petEl?.querySelector<SVGGElement>('.pet-flip') ?? null;
    this.petAnimEl = this.petEl?.querySelector<SVGGElement>('.pet-body-anim') ?? null;
    this.petPropEl = this.petEl?.querySelector<SVGGElement>('[data-pet-props]') ?? null;
    this.charEl = svg.querySelector<SVGGElement>('[data-entity="player"]');
    this.charFlipEl = this.charEl?.querySelector<SVGGElement>('.char-flip') ?? null;
    this.charAnimEl = this.charEl?.querySelector<SVGGElement>('.char-anim') ?? null;
    this.laserTip=laserTipOffset(this.charEl?.querySelector('.rig-arm')?.getAttribute('data-body')==='boy'?'boy':'girl');
    this.heldItems=Array.from(svg.querySelectorAll<SVGGElement>('[data-scene-item].is-in-hand'));
    this.bindHandTargets();
    this.ballEl = svg.querySelector<SVGGElement>('[data-entity="ball"]');
    this.laserEl = svg.querySelector<SVGGElement>('[data-entity="laser"]');
    this.laserBeamEl = svg.querySelector<SVGLineElement>('[data-entity="laser-beam"]');

    // 重建特效节点引用；还活着的洗澡泡泡挪到新 SVG 的特效层里接着飘（整块重绘不再把它们抹掉，点击戳破的监听仍在）
    if (this.fxLayer) {
      for (const bubble of this.bubbles) this.fxLayer.appendChild(bubble.el);
    } else {
      for (const bubble of this.bubbles) bubble.el.remove();
      this.bubbles = [];
    }
    this.activeDustNodes.clear();
    this.destRingEl = null;
    this.lastPropKey = '';
    // 登记稳定实体到公共 SceneRenderer（57 号 R2：主角 / 小伙伴经 actorPoseSnapshot 提交，脚点 / 排序 / 朝向 / 比例 / 包围盒一处算好）
    this.renderer.attachSvg(svg);
    // Adopt in place after the whole scene is mounted. Moving panes, actors and carried items retain their own updates.
    if (!svg.closest?.('.mode-arrange')) {
      const staticRoots = svg.querySelectorAll<SVGGraphicsElement>(
        '[data-home-prop]:not(.garden-auto-door),[data-bathtub-shell],.furn[data-id],[data-piggy-bank],[data-star-phone]',
      );
      for (const el of staticRoots) {
        const key = el.dataset.homeProp ?? el.dataset.id ?? (el.hasAttribute('data-bathtub-shell') ? 'bath-shell'
          : el.hasAttribute('data-piggy-bank') ? 'piggy-bank' : 'star-phone');
        this.renderer.adoptStatic(`home:static:${key}`, el, { padding: 24 });
      }
    }
    if (this.petEl) {
      this.renderer.addActor(actorPoseSnapshot({ id: 'pet', kind: 'pet', x: this.pet.x, y: this.pet.y, facing: 'down', walking: false, idleFacing: 'down' }), {
        assetId: 'pet.active',
        subparts: { root: this.petEl, flipEl: this.petFlipEl, animEl: this.petAnimEl },
        neverCull: true,
      });
    }
    if (this.charEl) {
      const locked = this.lockedPlayerPoseOf();
      this.renderer.addActor(actorPoseSnapshot({ id: 'player', x: locked.x, y: locked.y, facing: locked.facing, walking: false, poseLocked: locked.poseLocked, sortY: locked.sortY }), {
        assetId: 'actor.player',
        subparts: { root: this.charEl, flipEl: this.charFlipEl, animEl: this.charAnimEl },
        neverCull: true,
      });
    }
    if (this.ballEl) {
      this.renderer.add(
        {
          id: 'ball',
          assetId: 'pet.ball',
          layer: 'y-sorted',
          x: this.pet.ball?.x ?? 0,
          y: this.pet.ball?.y ?? 0,
          sortY: this.pet.ball?.y ?? 0,
          visible: Boolean(this.pet.ball?.active),
          neverCull: true,
        },
        { root: this.ballEl },
      );
    }
    if (this.laserEl) {
      this.renderer.add(
        {
          id: 'laser',
          assetId: 'pet.laser',
          layer: 'fx',
          x: this.pet.laser?.x ?? 0,
          y: this.pet.laser?.y ?? 0,
          sortY: this.pet.laser?.y ?? 0,
          visible: Boolean(this.pet.laser?.active && this.pet.reactKind === 'chase'),
          neverCull: true,
        },
        { root: this.laserEl },
      );
    }

    this.applyCameraViewBox();
    this.applyEntityTransforms();
    this.renderer.flush();
    this.syncDestRingDom();
    this.syncPetProps();

    // 仅在无外部 SceneRuntime（如独立单元测试）时才启动本地兜底 RAF，杜绝双世界循环
    if (!this.runtime && !this.raf && !this.disposed) {
      this.raf = this.scope.raf((dtMs) => {
        this.tick(dtMs);
        this.renderer.flush();
      });
    }
    this.syncPauseState();
    this.mountPollinators();
    this.mountCollisionDebug();
  }

  private mountPollinators(): void {
    if (!this.extendedHome || !this.svgEl) return;
    const fx = this.renderer.getLayer('fx');
    if (!fx) return;
    if (!this.pollinators) {
      this.pollinators = new PollinatorLayer({
        parent: fx,
        flowers: gardenFlowerTargets(),
        butterflies: 2,
        bees: 2,
        maxHopDistance: 460,
        seed: 20261227,
        onSelect: (selection) => {
          this.clearGroundTaps();
          this.cb.onPollinatorSelect?.(selection);
        },
      });
    } else {
      this.pollinators.reattach(fx);
    }
  }

  /**
   * 57 号 §7：开发构建且网址带 ?collisionDebug=1 时，把碰撞调试图层挂到房间 SVG 上（碰撞体、锚点、导航细格、
   * 主角 footprint、待走路经、真实 trace、几何 revision）。模块走动态 import，import.meta.env.DEV 写在调用处，
   * 生产构建里这一段是死代码，连接块都不会生成；图层自己只在几何版本 / 角色位置变化时写属性，不读布局。
   */
  private mountCollisionDebug(): void {
    const svg = this.svgEl;
    // import.meta.env.DEV 必须直接写在这一行：生产构建把它替换成 false，下面整段（含动态 import）成为死代码、连接块都不生成；
    // 挪进别的函数里打包器不会跨函数折叠，调试模块就会被单独打出一个 chunk
    if (!import.meta.env.DEV || !svg || !collisionDebugWanted()) return;
    const sim = this;
    void import('../../ui/scene/navigation/collisionDebug').then((m) => {
      if (this.disposed || this.svgEl !== svg) return;
      this.debugLayer?.dispose();
      const runtime = this.runtime;
      this.debugLayer = m.createCollisionDebugLayer(svg, {
        registry: this.entities,
        mapId: HOME_MAP_ID,
        footprint: this.playerFootprint,
        // 细格和注册表在挪了家具后会被整体换掉：每次读都取当前这一份，图层自己比对版本决定要不要重画
        get nav() {
          return sim.entityNav;
        },
        actorPos: () => ({ x: sim.player.motion.x, y: sim.player.motion.y }),
        path: () => sim.player.motion.path,
        trace: () => sim.player.motion.trace ?? [],
        // 57 号 H-08：Pause / Step 暂停真实场景模拟（runtime 时钟 + 运动更新），不是只冻结调试层观察
        ...(runtime
          ? {
              simulation: {
                pause: () => runtime.pauseSimulation(),
                resume: () => runtime.resumeSimulation(),
                step: () => runtime.requestSimulationStep(),
                isPaused: () => runtime.isSimulationPaused(),
              },
            }
          : {}),
      });
      this.debugLayer.sync();
    });
  }

  getRenderer(): SceneRenderer {
    return this.renderer;
  }

  /** 刷新已挂载的局部节点引用（供局部 patch 人物/宠物子树后重绑子部件，不触发全图重建） */
  rebindEntitySubparts(entityId: 'player' | 'pet'): void {
    if (!this.svgEl) return;
    if (entityId === 'player') {
      this.charEl = this.svgEl.querySelector<SVGGElement>('[data-entity="player"]');
      this.charFlipEl = this.charEl?.querySelector<SVGGElement>('.char-flip') ?? null;
      this.charAnimEl = this.charEl?.querySelector<SVGGElement>('.char-anim') ?? null;
      if (this.charEl) {
        this.bindHandTargets();
        const locked = this.lockedPlayerPoseOf();
        this.renderer.addActor(actorPoseSnapshot({ id: 'player', x: locked.x, y: locked.y, facing: locked.facing, walking: false, poseLocked: locked.poseLocked, sortY: locked.sortY }), {
          assetId: 'actor.player',
          subparts: { root: this.charEl, flipEl: this.charFlipEl, animEl: this.charAnimEl },
          neverCull: true,
        });
        this.renderer.flush();
      }
    } else {
      this.petEl = this.svgEl.querySelector<SVGGElement>('[data-entity="pet"]');
      this.petFlipEl = this.petEl?.querySelector<SVGGElement>('.pet-flip') ?? null;
      this.petAnimEl = this.petEl?.querySelector<SVGGElement>('.pet-body-anim') ?? null;
      this.petPropEl = this.petEl?.querySelector<SVGGElement>('[data-pet-props]') ?? null;
      if (this.petEl) {
        this.renderer.addActor(actorPoseSnapshot({ id: 'pet', kind: 'pet', x: this.pet.x, y: this.pet.y, facing: 'down', walking: false, idleFacing: 'down' }), {
          assetId: 'pet.active',
          subparts: { root: this.petEl, flipEl: this.petFlipEl, animEl: this.petAnimEl },
          neverCull: true,
        });
        this.lastPropKey = '';
        this.syncPetProps();
        this.renderer.flush();
      }
    }
  }

  setModePaused(paused: boolean): void {
    this.modePaused = paused;
    if (paused) {
      this.player.cancel('user');
      this.clearDustNodes();
      this.playerHandHold = false;
      this.playerHandTarget = null;
    }
    this.syncPauseState();
  }

  private syncPauseState(): void {
    if (!this.raf) return;
    if (this.externalPaused) this.raf.pause();
    else this.raf.resume();
  }

  /**
   * 47 号 §4.1.2：主角此刻的真实姿态锚点。
   * 锁定期间（坐 / 躺 / 洗澡 / 离场）位置、朝向、视觉排序高度都来自姿态控制器里由业务写入的绑定状态
   * （ActorPoseController 的 anchor / facing / visualSortY，与房间渲染用的是同一份公式），
   * 这里只把它投影出来；DOM 只负责展示，不再被反读。
   */
  private lockedPlayerPoseOf(): {
    x: number;
    y: number;
    sortY: number;
    facing: FacingDir;
    poseLocked: boolean;
  } {
    const posture = this.runtime?.pose.current;
    const bound = posture?.anchor && posture.posture !== 'free' && posture.posture !== 'approaching' && posture.posture !== 'acting' ? posture : null;
    if (!this.playerPoseLocked && !bound) {
      return {
        x: this.player.pos.x,
        y: this.player.pos.y,
        sortY: this.player.pos.y,
        facing: this.player.facingDir,
        poseLocked: false,
      };
    }
    if (bound?.anchor) {
      return {
        x: bound.anchor.x,
        y: bound.anchor.y,
        sortY: bound.visualSortY ?? bound.anchor.y,
        facing: bound.facing,
        poseLocked: true,
      };
    }
    // 只锁了步态、没有绑定锚点（例如旧沙发起身）：站位与朝向就是业务用 setPlayerPose 写进来的值
    return { x: this.player.pos.x, y: this.player.pos.y, sortY: this.player.pos.y, facing: this.player.facingDir, poseLocked: true };
  }

  getPetMode(): PetAiMode {
    return this.pet.mode;
  }

  /** 49 号 M5：主角这一刻的步态快照（和脚印、肢体同一个相位）；镜子里的倒影也用它 */
  getPlayerGait(): ActorGaitState | null {
    return this.footprints?.gaitOf('player') ?? null;
  }

  getPetPose(): { x: number; y: number; facing: 1 | -1; facingDir: FacingDir; selected: boolean } {
    // 菜单、气泡跟着画面上的位置走：趴在床 / 桌上时是抬起来以后的
    return { x: this.pet.x, y: this.pet.y - (this.pet.lift ?? 0), facing: this.pet.facing, facingDir: this.pet.facingDir, selected: this.petDocked };
  }

  getPlayerPose(): { x: number; y: number; facing: 1 | -1; facingDir: FacingDir; selected: boolean } {
    const pm = this.player.motion;
    return { x: pm.x, y: pm.y, facing: pm.facing, facingDir: pm.facingDir, selected: this.playerDocked };
  }

  /**
   * 57 号 §4-4：此刻站在地板上的角色（主角 + 没趴在表面上的小伙伴）和它们的身位，给摆放校验（canPlace 的 actors）用：
   * 家具不能压在谁脚下；趴在床 / 桌上的小伙伴不算（家具挪了它跟着走，49 号 §6）。
   */
  placementActors(): PlacementActor[] {
    const actors: PlacementActor[] = [{ x: this.player.pos.x, y: this.player.pos.y, radius: this.playerFootprint.radius }];
    // 趴在床 / 桌上、或窝在垫子里的小伙伴跟着家具走（49 号 §6），不算站在地上
    const onFurniture = this.petOffGround() || (this.pet.mode === 'sleep' && Boolean(this.pet.targetFurnInstanceId));
    if (!onFurniture) actors.push({ x: this.pet.x, y: this.pet.y, radius: this.petFootprint.radius });
    return actors;
  }

  /**
   * 57 号 T04：扔出去的球从 from 飞向 to 的真实路线——对着实体注册表的碰撞体扫掠，碰到桌腿 / 家具就在接触点弹开一次，
   * 最终落点不压实体、在地板范围里（planBallFlight）。画面层按 points 一段一段画抛物线。
   */
  planThrownBall(from: Vec2, to: Vec2): BallFlightPlan {
    return planBallFlight(this.entities, HOME_MAP_ID, from, to, (pt) => clampFloorPoint(pt, this.nav));
  }

  /**
   * 主角转到正面对着镜头做手势（手势都画在正面视图里，朝左朝右的侧面视图看不到手势）。
   * towardX 是小伙伴的位置：小伙伴在左边时整张正面镜像，伸出的那只手指向它。走动时自动恢复。
   */
  facePlayerFront(towardX?: number): void {
    this.player.setFacingDir('down');
    if (towardX !== undefined && towardX < this.player.pos.x) {
      this.player.motion.facing = -1;
      this.playerFrontFacing = -1;
    } else {
      this.player.motion.facing = 1;
      this.playerFrontFacing = 1;
    }
    this.applyEntityTransforms();
  }

  getPetState(): PetAiState {
    return this.pet;
  }

  getCamX(): number {
    return this.runtime ? this.runtime.camera.x : this.camX;
  }

  getCameraMetrics(): CameraMetrics {
    return this.runtime ? this.runtime.camera.metrics : this.camMetrics;
  }

  /** 根据逻辑舞台容器尺寸更新动态镜头视野宽度（保持世界中心平滑、不跳帧） */
  setViewportMetrics(stageW: number, stageH: number): void {
    if (this.runtime) {
      this.camMetrics = this.runtime.setViewport(stageW, stageH);
      this.camX = this.runtime.camera.x;
      this.camTargetX = this.runtime.camera.targetX;
    } else {
      const prevCenter = this.camX + this.camMetrics.viewW * 0.5;
      const prevTargetCenter = this.camTargetX + this.camMetrics.viewW * 0.5;
      this.camMetrics = computeCameraMetrics(stageW, stageH);
      this.camX = clampCameraX(prevCenter - this.camMetrics.viewW * 0.5, this.camMetrics);
      this.camTargetX = clampCameraX(prevTargetCenter - this.camMetrics.viewW * 0.5, this.camMetrics);
    }
    this.applyCameraViewBox();
  }

  cancelPendingWalk(): void {
    this.player.cancel('user');
    this.clearDestRing();
    this.charEl?.classList.remove('is-walking', 'is-jogging');
  }

  currentZone(): HomeZoneId {
    const targetX = this.runtime ? this.runtime.camera.targetX : this.camTargetX;
    return zoneForCamera(targetX, this.getCameraMetrics(), this.preferredZone);
  }

  playerZone(): HomeZoneId {
    return zoneForX(this.player.pos.x);
  }

  private clampCamX(x: number): number {
    return clampCameraX(x, this.getCameraMetrics());
  }

  panCameraBy(deltaWorldX: number): void {
    if (!this.extendedHome) return;
    this.preferredZone = null;
    if (this.runtime) {
      this.camX = this.runtime.panCameraBy(deltaWorldX, 0);
      this.camTargetX = this.camX;
    } else {
      this.camX = this.clampCamX(this.camX + deltaWorldX);
      this.camTargetX = this.camX;
    }
    this.camManualUntil = performance.now() + INDOOR_CAMERA_HOLD_MS.pan;
    this.applyCameraViewBox();
  }

  /** 平滑切到目标房间（零瞬间跳帧/闪回，默认不拉扯主角，或可选带主角走过去） */
  jumpToZone(zoneId: HomeZoneId, opts: { walkPlayer?: boolean; instant?: boolean } = {}): void {
    if (!this.extendedHome) return;
    const z = HOME_ZONES.find((item) => item.id === zoneId);
    if (!z) return;
    // 镜头去了别的房间：之前点过的那一下不能再算双击
    this.groundTaps.clear();
    this.preferredZone = zoneId;
    const targetX = zoneCameraX(zoneId, this.getCameraMetrics());
    this.camTargetX = targetX;
    if (this.runtime) {
      this.runtime.setCameraTarget(targetX, Boolean(opts.instant));
      this.camX = this.runtime.camera.x;
    } else if (opts.instant) {
      this.camX = targetX;
    }
    if (opts.instant) {
      this.applyCameraViewBox();
    }
    this.camManualUntil = performance.now() + INDOOR_CAMERA_HOLD_MS.focus;
    if (opts.walkPlayer) {
      this.walkPlayerTo({ x: z.centerX, y: 292 });
    }
  }

  /** 点击「定位人物」按钮：平滑把镜头滑回主角当前所在房间 */
  focusPlayerSmooth(): void {
    if (!this.extendedHome) return;
    this.preferredZone = this.playerZone();
    const targetX = focusPointCameraX(this.player.pos.x, this.getCameraMetrics());
    this.camTargetX = targetX;
    this.runtime?.setCameraTarget(targetX, false);
    this.camManualUntil = performance.now() + INDOOR_CAMERA_HOLD_MS.focus;
    this.spawnSparkles(this.player.pos.x, this.player.pos.y - 46, 5);
  }

  /** 将镜头对准指定世界 X 坐标（用于宠物/物品菜单打开时确保目标在视野内） */
  focusWorldX(x: number, instant = false): void {
    if (!this.extendedHome) return;
    this.preferredZone = zoneForX(x);
    const targetX = focusPointCameraX(x, this.getCameraMetrics());
    this.camTargetX = targetX;
    if (this.runtime) {
      this.runtime.setCameraTarget(targetX, instant);
      this.camX = this.runtime.camera.x;
    } else if (instant) {
      this.camX = targetX;
    }
    if (instant) {
      this.applyCameraViewBox();
    }
    this.camManualUntil = performance.now() + INDOOR_CAMERA_HOLD_MS.focus;
  }

  /** 宠物跑向真实场景球落点并接住玩耍（绝不生成第二个重复 .room-ball，绝不瞬移） */
  chaseThrownBall(landingPt: Vec2, onCatch?: () => void): boolean {
    const dest = this.nearestSafe(landingPt);
    const plan = planApproachPath(this.nav, { x: this.pet.x, y: this.pet.y }, buildApproachCandidates(dest, this.nav), {
      reachTolerance: 22,
      maxEndpointDrift: 26,
    });
    if (plan.status !== 'path_found' && plan.status !== 'already_in_range') {
      return false;
    }
    if (plan.status === 'already_in_range') {
      this.spawnSparkles(dest.x, dest.y - 14, 5);
      this.spawnHearts(this.pet.x, this.pet.y - 34, 3);
      onCatch?.();
      return true;
    }
    // 关闭宠物自带虚拟球，确保全场只存在玩家扔出的那 1 个真实 sceneItem 球
    this.pet = { ...this.pet, mode: 'follow_player', reactKind: null, ball: null, path: plan.path, sidestep: undefined };
    this.petFastRun = {
      path: plan.path,
      reach: 22,
      onArrive: () => {
        this.spawnSparkles(dest.x, dest.y - 14, 5);
        this.spawnHearts(this.pet.x, this.pet.y - 34, 3);
        onCatch?.();
      },
    };
    return true;
  }

  /** 宠物接球/陪玩实时互动反馈 */
  triggerPetPlayBall(ballPt?: Vec2): void {
    const dest = clampFloorPoint(ballPt ?? { x: this.pet.x + 28, y: this.pet.y }, this.nav);
    this.pet = commandPetReact(this.pet, 'play', { nav: this.nav, defs: this.defs, placed: this.placed }, Math.random);
    this.spawnSparkles(dest.x, dest.y - 16, 5);
    this.spawnHearts(this.pet.x, this.pet.y - 34, 2);
  }

  /** 宠物独立走到床边小垫打盹陪睡 */
  walkPetToBedside(target: Vec2): void {
    const safe = this.nearestSafe(target);
    const path = findPath(this.nav, { x: this.pet.x, y: this.pet.y }, safe);
    this.pet = {
      ...this.pet,
      mode: 'follow_player',
      path,
      timerMs: 3600,
    };
  }

  private applyCameraViewBox(): void {
    if (!this.extendedHome || !this.svgEl || !this.svgEl.classList.contains('is-panoramic-home')) return;
    const m = this.getCameraMetrics();
    const cx = this.getCamX();
    this.renderer.setCameraRect({ x: cx, y: m.viewY, width: m.viewW, height: m.viewH }, true);
    if (cx !== this.lastCamX || m.viewY !== this.lastCamY || m.viewW !== this.lastCamW || m.viewH !== this.lastCamH) {
      this.lastCamX = cx;
      this.lastCamY = m.viewY;
      this.lastCamW = m.viewW;
      this.lastCamH = m.viewH;
      this.cb.onCamera?.(cx, m.viewY, m.viewW, m.viewH);
    }
  }

  setPetDockOpen(open: boolean): void {
    this.petDocked = open;
    this.pet = setPetDockFocus(this.pet, open);
    this.updateSelectionRings();
  }

  setPlayerDockOpen(open: boolean): void {
    this.playerDocked = open;
    this.updateSelectionRings();
  }

  private updateSelectionRings(): void {
    this.petEl?.classList.toggle('is-dock-selected', this.petDocked);
    const petRing = this.petEl?.querySelector<SVGElement>('.entity-select-ring');
    if (petRing) petRing.setAttribute('opacity', this.petDocked ? '1' : '0');

    this.charEl?.classList.toggle('is-dock-selected', this.playerDocked);
    const charRing = this.charEl?.querySelector<SVGElement>('.entity-select-ring');
    if (charRing) charRing.setAttribute('opacity', this.playerDocked ? '1' : '0');
  }

  // ───────────────────── 外部互动指令 ─────────────────────

  /** 若正在追光点模式，点地板可以直接移动光点引导宠物 */
  steerLaserTo(target: Vec2): boolean {
    if (this.pet.mode !== 'react' || this.pet.reactKind !== 'chase' || !this.pet.laser?.active) return false;
    const dest = clampFloorPoint(target, this.nav);
    this.pet = {
      ...this.pet,
      laser: { ...this.pet.laser, x: dest.x, y: dest.y },
      path: findPath(this.nav, { x: this.pet.x, y: this.pet.y }, dest),
      timerMs: Math.max(this.pet.timerMs, 2600),
    };
    this.spawnTapRipple(dest);
    return true;
  }

  /** 主角点地走动（Tap-to-Walk）：绝不瞬移，远距 >220u 自动轻快小跑（规则在公共 PlayerWalker 里） */
  walkPlayerTo(target: Vec2, req?: Pick<WalkRequest, 'forceRun'>): boolean {
    if (this.steerLaserTo(target)) return true;
    this.playerPoseLocked = false;
    this.player.setLocked(false);
    const walking = this.dispatchPlayerWalk((goal) => this.player.moveTo(goal, req), target) === 'walking';
    this.applyEntityTransforms();
    return walking;
  }

  /**
   * 49 号 §3：玩家点地面（小屋的 click 入口调用）。单击照常走；双击把这一程升级为跑（第一击还在走就只换意图，
   * 已经走完就按剩余路径重新分派），并读这一程的步态英语。
   */
  groundTapTo(target: Vec2, tap: GroundTap): 'single' | 'double' {
    // 牵着走 / 拿激光逗它玩时的那一下不是「点了空地」
    if (this.steerLaserTo(target)) {
      this.groundTaps.clear();
      return 'single';
    }
    return groundTap(this.player, this.groundTaps, tap, (req) => (this.walkPlayerTo(target, req) ? 'walking' : 'unreachable'), speakGait);
  }

  /** 拖家具 / 拖镜头、多指、pointercancel、分区导航、点到家具或人物：之前点过的那一下不能再算双击 */
  clearGroundTaps(): void {
    this.groundTaps.clear();
  }

  /** 主角走到指定家具旁，抵达后校验距离再触发互动回调（绝不无路强行触发）；接近点从家具在注册表里的锚点来（57 号） */
  walkPlayerToFurniture(
    placedItem: PlacedFurniture,
    onArrive: () => void,
    opts?: { onCancel?: () => void; onUnreachable?: () => void },
  ): WalkDispatchStatus {
    this.playerPoseLocked = false;
    const approach = homeFurnitureApproach(this.entities, this.nav, this.defs, placedItem, this.player.pos);
    if (!approach) {
      opts?.onUnreachable?.();
      this.cb.onUnreachable?.(this.player.pos);
      return 'unreachable';
    }
    return this.walkPlayerToPoint(approach.point, approach.faceX, onArrive, {
      reachTolerance: DEFAULT_APPROACH_TOLERANCE,
      destRingAt: approach.point,
      onCancel: opts?.onCancel,
      onUnreachable: opts?.onUnreachable,
    });
  }

  /** 按住主角拖拽牵手走 */
  startHandHold(target: Vec2): void {
    this.playerHandHold = true;
    this.leadHand=target.x>=this.player.pos.x?'left':'right';
    this.playerPoseLocked = false;
    this.player.cancel('user');
    this.clearDestRing();
    this.player.setLocked(false);
    this.playerHandTarget = clampFloorPoint(target, this.nav);
    this.charEl?.classList.add('is-hand-hold');
  }

  updateHandHold(target: Vec2): void {
    if (!this.playerHandHold) return;
    this.playerHandTarget = clampFloorPoint(target, this.nav);
  }

  endHandHold(): void {
    this.playerHandHold = false;
    this.playerHandTarget = null;
    this.charEl?.classList.remove('is-hand-hold', 'is-walking', 'is-jogging');
  }

  /**
   * 主角走到指定坐标点，抵达并校验接触距离后触发互动回调（公共 PlayerWalker）：
   * - 彻底删除无路径直接传送；
   * - 支持备选接近点、>220u 欢快小跑、目标脚下高亮圈；
   * - 不可达时返回 'unreachable' 且绝不执行 onArrive。
   */
  walkPlayerToPoint(
    target: Vec2,
    faceX: number,
    onArrive: () => void,
    opts?: {
      alternates?: readonly Vec2[];
      reachTolerance?: number;
      destRingAt?: Vec2;
      onCancel?: () => void;
      onUnreachable?: (pt: Vec2) => void;
    },
  ): WalkDispatchStatus {
    this.playerPoseLocked = false;
    this.player.setLocked(false);
    // 57 号：目标先合法化（压着实体的点挪到玩家这一侧最近的合法脚点），再按起点 / 终点选导航细格层级去寻路。
    // 挪过的目标按固定站位走（walkToSpot）；原样可达的目标照旧用环绕备选点（walkToPoint，房间一直的接近规则）
    const status = this.dispatchPlayerWalk(
      (goal, alternates, exact) =>
        exact
          ? this.player.walkToSpot(goal, {
              faceX,
              arrivalFacing: 'look_at',
              // 和 walkToPoint 同一套：目的地圈画在原来的接近点上、超过点物品的小跑阈值就跑过去
              ringAt: opts?.destRingAt,
              jogThreshold: OBJECT_APPROACH_JOG_THRESHOLD,
              onArrive,
              onCancel: opts?.onCancel,
              onUnreachable: opts?.onUnreachable,
            })
          : this.player.walkToPoint(goal, faceX, onArrive, {
              reachTolerance: opts?.reachTolerance,
              alternates,
              ringAt: opts?.destRingAt,
              onCancel: opts?.onCancel,
              onUnreachable: opts?.onUnreachable,
            }),
      target,
      opts?.alternates,
    );
    this.applyEntityTransforms();
    return status;
  }

  /** 跨房间互动：若宠物离主角较远，先连续加速跑回主角身边再执行互动动作（无路不瞬移） */
  summonPetToPlayerFast(onArrive: () => void, onUnreachable?: () => void): boolean {
    const dist = Math.hypot(this.pet.x - this.player.pos.x, this.pet.y - this.player.pos.y);
    if (dist <= 96) {
      this.petFastRun = null;
      onArrive();
      return true;
    }
    const side = this.pet.x < this.player.pos.x ? -42 : 42;
    // 57 号：候选落点都得真的在主人身边（离主人不超过 SUMMON_MAX_STAND_OFF）：环绕备选点里离主人太远的不要，
    // 否则餐桌 / 餐椅挡住近路时「按路径最短」会挑到主人 60 多开外的那一个
    const candidates = buildApproachCandidates(
      { x: this.player.pos.x + side, y: Math.min(ROOM_H - 16, this.player.pos.y + 4) },
      this.nav,
      [
        { x: this.player.pos.x - side, y: Math.min(ROOM_H - 16, this.player.pos.y + 4) },
        { x: this.player.pos.x, y: Math.min(ROOM_H - 16, this.player.pos.y + 22) },
      ],
    ).filter((pt) => Math.hypot(pt.x - this.player.pos.x, pt.y - this.player.pos.y) <= PET_SUMMON_MAX_STAND_OFF);
    const plan = planApproachPath(this.nav, { x: this.pet.x, y: this.pet.y }, candidates, {
      reachTolerance: PET_SUMMON_REACH,
      maxEndpointDrift: 32,
    });
    if (plan.status !== 'path_found' && plan.status !== 'already_in_range') {
      this.petFastRun = null;
      onUnreachable?.();
      return false;
    }
    if (plan.status === 'already_in_range') {
      this.petFastRun = null;
      onArrive();
      return true;
    }
    this.pet = { ...this.pet, mode: 'follow_player', reactKind: null, path: plan.path, sidestep: undefined };
    this.petFastRun = { path: plan.path, onArrive, onUnreachable, reach: PET_SUMMON_REACH };
    this.spawnHearts(this.pet.x, this.pet.y - 34, 2);
    return true;
  }

  /** 呼唤宠物跟到主角身边 */
  greetAtHome(onArrival: () => void): void {
    if (this.petSleeping || this.pet.mode !== 'idle') return;
    this.summonPetToPlayerFast(() => {
      this.pet.firstHomeVisit = true;
      onArrival();
    });
  }

  callPetToPlayer(): void {
    this.petFastRun = null;
    this.pet = commandPetFollow(this.pet, this.player.pos, this.nav);
    this.spawnHearts(this.pet.x, this.pet.y - 34, 3);
  }

  /**
   * 43 号 H09：让小伙伴自己走到某件家具跟前（饮水台），站到从家具正面算出的接近点并面向它。
   * 走不到（被围住、没有路）时不瞬移、不假装成功，直接告诉调用方。
   */
  walkPetToFurniture(placed: PlacedFurniture, onArrive: () => void, onUnreachable?: () => void): boolean {
    const from = { x: this.pet.x, y: this.pet.y };
    const approach = homeFurnitureApproach(this.entities, this.nav, this.defs, placed, from);
    const arrive = () => {
      // 面向家具（正前方站着喝水时保持正面，左 / 右就镜像过去）
      const dx = (approach?.faceX ?? this.pet.x) - this.pet.x;
      const facingDir: FacingDir = dx > 14 ? 'right' : dx < -14 ? 'left' : 'down';
      this.pet = { ...this.pet, mode: 'idle', path: [], facingDir, facing: facingDir === 'left' ? -1 : 1 };
      this.applyEntityTransforms();
      onArrive();
    };
    if (!approach) {
      onUnreachable?.();
      return false;
    }
    const path = findPath(this.nav, from, approach.point);
    if (Math.hypot(approach.point.x - from.x, approach.point.y - from.y) <= 26) {
      this.petFastRun = null;
      arrive();
      return true;
    }
    if (!path.length) {
      onUnreachable?.();
      return false;
    }
    this.pet = { ...this.pet, mode: 'follow_player', reactKind: null, path, sidestep: undefined };
    this.petFastRun = { path, onArrive: arrive, onUnreachable, reach: PET_FURNITURE_REACH };
    return true;
  }

  /**
   * 追光点的横向范围：镜头当前看得到的那段地板，再收窄到主角身边约 210px。
   * 镜头只由用户控制、不会自动跟宠物，所以光点只在画面里活动，整段追逐才看得见。
   */
  private chaseBounds(): { minX: number; maxX: number } {
    const viewMin = this.camX + 28;
    const viewMax = this.camX + this.camMetrics.viewW - 28;
    const minX = Math.max(viewMin, this.player.pos.x - 210);
    const maxX = Math.min(viewMax, this.player.pos.x + 210);
    return minX <= maxX ? { minX, maxX } : { minX: viewMin, maxX: viewMax };
  }

  /** 触发宠物 7 大房间原地实时演出 */
  triggerPetReact(kind: PetReactKind): void {
    this.pet = commandPetReact(
      this.pet,
      kind,
      { nav: this.nav, defs: this.defs, placed: this.placed, playerPos: this.player.pos, chaseBounds: this.chaseBounds() },
      Math.random,
    );
    this.syncPetProps();

    if (kind === 'feed') {
      this.spawnHearts(this.pet.x, this.pet.y - 34, 4);
    } else if (kind === 'pet' || kind === 'greet') {
      this.spawnHearts(this.pet.x, this.pet.y - 38, 5);
    } else if (kind === 'brush' || kind === 'dress') {
      this.spawnSparkles(this.pet.x, this.pet.y - 28, 6);
    } else if (kind === 'wash') {
      this.spawnBathBubbles(this.pet.x, this.pet.y - 26, 7);
    } else if (kind === 'give') {
      this.spawnHearts(this.pet.x, this.pet.y - 38, 5);
      this.spawnSparkles(this.pet.x, this.pet.y - 24, 5);
    } else if (kind === 'chase' || kind === 'hide') {
      this.spawnSparkles(this.pet.x, this.pet.y - 26, 4);
    }
    this.applyEntityTransforms();
  }

  /** 把房间 SVG 坐标换算成百分比（支持 4 区域横向相机偏移） */
  static toPct(pt: Vec2, camX = 0, viewW = ROOM_W): { xPct: number; yPct: number } {
    return {
      xPct: Math.max(8, Math.min(92, ((pt.x - camX) / viewW) * 100)),
      yPct: (pt.y / ROOM_H) * 100,
    };
  }

  // ───────────────────── 60fps 主循环 ─────────────────────

  /** 主角 / 宠物当前的脚印种类（鞋袜状态变化时由房间编辑器同步） */
  setFootprintActors(player: FootprintKind, pet: FootprintKind): void {
    this.playerFootKind = player;
    this.petFootKind = pet;
  }

  /** 49↔50 联动：院子地表是否有积雪（S ≥ 15），用于切换院子脚印颜色 */
  setOutdoorSnow(snow: boolean): void {
    this.outdoorSnow = snow;
  }

  private tick(dtMs: number): void {
    let movedAny = false;
    let playerMoved = false;
    const allowMotion = motionOn();
    if (this.modePaused) {
      if (this.extendedHome) {
        if (this.runtime) {
          this.camX = this.runtime.camera.x;
          this.camTargetX = this.runtime.camera.targetX;
          this.applyCameraViewBox();
        } else {
          const diff = this.camTargetX - this.camX;
          if (Math.abs(diff) > 0.35) {
            this.camX += diff * Math.min(1, dtMs * 0.011);
            this.applyCameraViewBox();
          } else if (Math.abs(diff) > 0.01) {
            this.camX = this.camTargetX;
            this.applyCameraViewBox();
          }
        }
      }
      return;
    }

    this.syncPetCollisionActor();
    // 0) 统一动态门先推进：门扇动态碰撞体与等待态在同一帧对主角与宠物即时生效
    this.stepDoor(dtMs);
    this.evictActorsFromClosedDoor();
    // 1) 主角移动：牵手拖拽优先，其次点击寻路
    if (this.playerHandHold && this.playerHandTarget) {
      const pm = this.player.motion;
      const dx = this.playerHandTarget.x - pm.x;
      const dy = this.playerHandTarget.y - pm.y;
      const dist = Math.hypot(dx, dy);
      const holdAtDoor = this.shouldHoldPlayerAtDoor();
      this.playerWaitingForDoor = holdAtDoor;
      const moved = stepIndoorHandHold(pm, this.playerHandTarget, holdAtDoor ? 0 : dtMs, this.nav, this.playerCollision);
      if (moved > 0.01) {
        this.playerFrontFacing = 1;
        movedAny = true;
        playerMoved = true;
      }
      this.charEl?.classList.toggle('is-walking', dist > 6 && !holdAtDoor);
      this.charEl?.classList.toggle('is-waiting-door', holdAtDoor);
    } else if (!this.playerPoseLocked) {
      // 点地 / 走近物件：公共移动核心（速度、小跑、步态、到达回调都在 PlayerWalker 里）
      const walked = this.player.motion.distanceWalked;
      this.player.motion.distanceWalked = 0;
      // 50 号 §5：门还没开够就停在门前的等待点，等它开了再走（不前进、不扣体力、脚步不动）
      const holdAtDoor = this.shouldHoldPlayerAtDoor();
      this.playerWaitingForDoor = holdAtDoor;
      // 等门 = 这一帧不给主角时间（PlayerWalker.tick(0)：不前进、不扣体力、不算到达）
      this.player.tick(holdAtDoor ? 0 : dtMs);
      if (walked > 0.1) {
        // 一走动就不再保持手势留下的正面镜像
        this.playerFrontFacing = 1;
        movedAny = true;
        playerMoved = true;
      }
      this.charEl?.classList.toggle('is-walking', this.player.walking && !holdAtDoor);
      this.charEl?.classList.toggle('is-jogging', this.player.walking && !holdAtDoor && this.player.jogging);
      this.charEl?.classList.toggle('is-skipping', this.player.walking && !holdAtDoor && this.player.skipping);
      this.charEl?.classList.toggle('is-waiting-door', holdAtDoor);
    } else {
      this.playerWaitingForDoor = false;
      this.charEl?.classList.remove('is-waiting-door');
      this.charEl?.classList.remove('is-walking', 'is-jogging', 'is-skipping');
    }

    // 2) 宠物 AI 状态机步进（若处于跨房间加速召唤中，以 175 px/s 加速跑回主角身边再触发互动）
    const prevPetX = this.pet.x;
    const prevPetY = this.pet.y;
    const prevReact = this.pet.reactKind;
    const prevMode = this.pet.mode;
    this.petClock += dtMs;
    const petHoldAtDoor = this.shouldHoldPetAtDoor();
    const petDtMs = petHoldAtDoor ? 0 : dtMs;
    this.syncPlayerUse();
    if (isPetSpecies(this.petFootKind) && this.pet.species !== this.petFootKind) this.pet = { ...this.pet, species: this.petFootKind };
    if (this.petFastRun) {
      // 57 号 M2（C04）：这一段也走和小伙伴自主行走同一个入口——对实体几何做扫掠，不穿家具 / 桌腿；被挡太久在细格上重规划
      const fastStep = stepPetFastRun(this.pet, this.petFastRun.path, PET_FAST_RUN_SPEED, petDtMs, this.nav, this.petCollision, this.petFastRun.reach);
      this.petFastRun.path = fastStep.path;
      const dx = fastStep.pos.x - prevPetX;
      const dy = fastStep.pos.y - prevPetY;
      const next: PetAiState = {
        ...this.pet,
        x: fastStep.pos.x,
        y: fastStep.pos.y,
        facing: fastStep.facing,
        facingDir: Math.hypot(dx, dy) > 0.1 ? facingDirFromDelta(dx, dy, this.pet.facingDir) : this.pet.facingDir,
        hopPhase: this.pet.hopPhase + (petHoldAtDoor ? 0 : dtMs * 0.022),
        path: fastStep.path,
      };
      // 被挡计时记回状态（没在被挡就清掉），下一帧接着计时
      if (fastStep.note.stuckMs !== undefined) {
        next.stuckMs = fastStep.note.stuckMs;
        next.stuckBest = fastStep.note.stuckBest;
        if (fastStep.note.replannedAt !== undefined) next.replannedAt = fastStep.note.replannedAt;
      } else {
        delete next.stuckMs;
        delete next.stuckBest;
        delete next.replannedAt;
      }
      this.pet = next;
      movedAny = true;
      if (fastStep.giveUp || fastStep.arrived) {
        const done = fastStep.giveUp ? this.petFastRun.onUnreachable : this.petFastRun.onArrive;
        this.petFastRun = null;
        const settled: PetAiState = { ...next, mode: 'idle', path: [], facingDir: 'down' };
        // 这一段走完了（或放弃了）：被挡计时不带进空闲里
        delete settled.stuckMs;
        delete settled.stuckBest;
        delete settled.replannedAt;
        this.pet = settled;
        // 连着被挡满放弃窗口、重规划也绕不过去：这一段到不了。不瞬移、不假装到了，按「走不到」告诉调用方
        done?.();
      }
    } else {
      const res = stepPetAi(
        this.pet,
        {
          nav: this.nav,
          defs: this.defs,
          placed: this.placed,
          playerPos: this.player.pos,
          sleeping: this.petSleeping,
          chaseBounds: this.chaseBounds(),
          // 49 号 §6–7：物种、可附着的表面、主人状态、冷却用的时钟
          species: this.pet.species,
          surfaces: this.surfaces,
          surfaceCtx: this.surfaceCtx,
          playerStill: !this.player.walking && !this.playerHandHold && !this.playerPoseLocked,
          playerSleeping: this.playerAsleep,
          nowMs: this.petClock,
          // 50 号 §6.1：户外环境（天气、时段、回屋的点）
          environment: this.petEnvironment(),
          // 57 号 M2（C04）：小伙伴走路对着同一张实体注册表做精确扫掠（不穿家具 / 桌腿，被挡太久按「到不了」处理）
          collision: this.petCollision,
        },
        petDtMs,
        Math.random,
      );
      this.pet = res.state;
      // 手上没有表面动作了，占用簿里就不该还留着它的预约 / 占用
      if (this.pet.mode !== 'autonomy' && this.surfaces.heldBy(PET_ACTOR).length) this.surfaces.releaseActor(PET_ACTOR);
      if (Math.abs(this.pet.x - prevPetX) > 0.05 || Math.abs(this.pet.y - prevPetY) > 0.05 || this.pet.ball?.active) {
        movedAny = true;
      }

      for (const ev of res.events) {
        if (ev.type === 'visit_arrive') {
          this.spawnSparkles(ev.x, ev.y - 26, 4);
          this.cb.onBubble({ x: ev.x, y: ev.y - 46 }, ev.en, ev.zh, ev.icon, 'pet-ai');
        } else if (ev.type === 'ball_kick') {
          this.spawnSparkles(ev.x, ev.y - 10, 4);
          this.cb.onBallKick({ x: ev.x, y: ev.y });
        } else if (ev.type === 'laser_catch') {
          // 小伙伴扑到光点：光点处荡开一圈涟漪 + 星光，再跳去下一个点
          this.spawnTapRipple({ x: ev.x, y: ev.y });
          this.spawnSparkles(ev.x, ev.y - 8, 5);
          this.spawnHearts(this.pet.x, this.pet.y - 34, 2);
        } else if (ev.type === 'hide_peek') {
          this.spawnSparkles(ev.x, ev.y - 24, 4);
          this.cb.onBubble({ x: ev.x, y: ev.y - 46 }, 'Peek-a-boo!', '躲猫猫！找到我啦～', '🙈', 'pet-play');
        } else if (ev.type === 'follow_arrive') {
          this.spawnHearts(this.pet.x, this.pet.y - 34, 2);
        } else if (ev.type === 'react_done') {
          this.cb.onPetReactDone?.(ev.kind);
        } else if (ev.type === 'surface_phase') {
          // 49 号 §6：进水 / 出水是水花，跳上床、桌是几点小星，落地是一小团尘
          if (ev.kind === 'water') this.spawnWaterSplash(ev.x, ev.y - 8, ev.phase === 'ground' ? 5 : 7);
          else if (ev.phase === 'ground') this.spawnDust(ev.x, ev.y);
          else this.spawnSparkles(ev.x, ev.y - 12, 3);
        }
      }
    }

    this.syncPetCollisionActor();
    if (prevReact !== this.pet.reactKind || prevMode !== this.pet.mode) {
      this.syncPetProps();
    }

    // 1b) 47 号 §6：真实落脚采样（主角 / 宠物）。只有连续位移才产印：姿态锁、坐卧 / 洗浴对齐、回窝后的睡姿对齐都不算；
    //     同一落脚事件派生原来的脚步扬尘，不再另算走路距离。屏外不生成、不补。
    if (this.footprints) {
      const fpNow = performance.now();
      const camX = this.getCamX();
      const viewW = this.getCameraMetrics().viewW;
      const surfaceAt = (x: number, y: number): FootprintSurface => {
        const zone = zoneForX(x);
        if (zone === 'garden') return this.extendedHome && isPoolWaterPoint({ x, y }) ? 'water' : 'grass';
        return zone === 'bathroom' || zone === 'kitchen' ? 'indoor_tile' : 'home_wood';
      };
      const onScreen = (x: number): boolean => x >= camX - 64 && x <= camX + viewW + 64;
      const dust = allowMotion ? (x: number, y: number): void => this.spawnDust(x, y) : undefined;
      const splash = allowMotion ? (x: number, y: number): void => this.spawnWaterSplash(x, y - 4, 4) : undefined;
      // 57 号 C11：落脚点压进实体（桌腿 / 家具 / 关着的门叶）、落在泳池水面上、出了地板的印不画——只压不合法的那一枚，并记进 footprintSuppression
      const landing = footprintLandingRule({
        colliders: () => this.homeColliders,
        water: (pt) => this.extendedHome && isPoolWaterPoint(pt),
        floor: { minX: HOME_WORLD_MIN_X, minY: WALL_ROWS * CELL, maxX: HOME_WORLD_MAX_X, maxY: ROOM_H },
      });
      const pm = this.player.motion;
      this.footprints.track(
        // 49 号 §5.1：步态决定步距（走 24 / 跑 34），沿这一帧真实经过的路径点落印；牵手拖走按走；49↔50 联动：院子 S ≥ 15 切雪印色
        {
          key: 'player',
          kind: this.playerFootKind,
          dragHand: this.playerHandHold ? this.leadHand : undefined,
          x: pm.x,
          y: pm.y,
          moving: playerMoved,
          attached: this.playerPoseLocked,
          surface: surfaceAt(pm.x, pm.y),
          visible: onScreen(pm.x),
          gait: this.player.gait,
          trace: this.player.motion.trace,
          snow: this.outdoorSnow && zoneForX(pm.x) === 'garden',
        },
        fpNow,
        { onFootfall: dust, onSplash: splash },
        landing,
      );
      // 49 号 §6：在上 / 下 / 待在表面的那段位移不是在地面走，不落印；鸭子泳池浮水不产生地面印但发出水面接触水花
      const duckInPool = this.pet.species === 'duck' && this.extendedHome && isPoolWaterPoint(this.pet);
      const petAttached = this.petOffGround();
      const petMoved = (Math.abs(this.pet.x - prevPetX) > 0.05 || Math.abs(this.pet.y - prevPetY) > 0.05) && this.pet.mode !== 'sleep' && !petAttached;
      const petActionNow = this.pet.mode === 'autonomy' ? this.pet.action : null;
      const petActionAnim =
        petActionNow && petActionNow.phase !== 'walk' && petActionNow.phase !== 'approach'
          ? petActionNow.anim
          : this.pet.species === 'dog' && this.pet.mode === 'react' && this.pet.reactKind === 'play' && this.pet.ball?.active
            ? 'run'
            : this.pet.mode === 'idle' && this.pet.resting
              ? 'rest'
              : petActionOfAll(this.pet.companion?.action ?? '')?.anim;
      this.footprints.track(
        {
          key: 'pet',
          kind: this.petFootKind,
          gait: petIsRunning(this.pet, Math.hypot(pm.x - this.pet.x, pm.y - this.pet.y)) ? 'run' : 'walk',
          swimming: duckInPool,
          attached: petAttached && !duckInPool,
          actionAnim: petActionAnim,
          x: this.pet.x,
          y: this.pet.y,
          moving: petMoved,
          surface: duckInPool ? 'water' : surfaceAt(this.pet.x, this.pet.y),
          visible: onScreen(this.pet.x),
          trace: petMoved ? this.pet.trace : undefined,
          snow: this.outdoorSnow && zoneForX(this.pet.x) === 'garden',
        },
        fpNow,
        { onFootfall: dust, onSplash: splash },
        landing,
      );
    }

    // 3) 洗澡泡泡漂浮物理 & 院子花间蝴蝶 / 蜜蜂（借用场景主时钟，晴天/多云白天出没）
    if (this.bubbles.length > 0) {
      this.stepBathBubbles(dtMs);
    }
    this.stepPoolGpuEffects(dtMs);
    if (this.extendedHome && this.pollinators) {
      const fx = this.renderer.getLayer('fx');
      if (fx) this.pollinators.reattach(fx);
      const env = worldEnvironment.snapshot;
      const weather = weatherKindOf(env.effective);
      const active =
        isOutdoorTime(worldClock.now()) &&
        (weather === 'sunny' || weather === 'cloudy' || weather === 'unknown') &&
        !isWeatherHarsh(env.effective, env.effectiveTemperatureC);
      const people: Vec2[] = [{ x: this.player.pos.x, y: this.player.pos.y }];
      const extraPeople = active ? this.cb.getPeople?.() : undefined;
      if (extraPeople?.length) {
        for (const p of extraPeople) people.push({ x: p.x, y: p.y });
      }
      this.pollinators.tick(dtMs, { active, motion: allowMotion, people });
    }

    // 4) 更新公共 SceneRenderer 脏状态、同步相机（仅用户显式开启 autoFollowCamera 且未手动浏览时跟随）
    this.applyEntityTransforms();
    if (this.extendedHome) {
      const shouldTrackPlayer =
        !this.modePaused &&
        this.autoFollowCamera &&
        performance.now() > this.camManualUntil;
      if (shouldTrackPlayer) {
        const target = indoorFollowTarget(this.player.pos, this.getCameraMetrics()).x;
        this.camTargetX = target;
        this.runtime?.setCameraTarget(target, false);
      }
      if (this.runtime) {
        this.camX = this.runtime.camera.x;
        this.camTargetX = this.runtime.camera.targetX;
        this.applyCameraViewBox();
      } else {
        const diff = this.camTargetX - this.camX;
        if (Math.abs(diff) > 0.35) {
          this.camX += diff * Math.min(1, dtMs * 0.011);
          this.applyCameraViewBox();
        } else if (Math.abs(diff) > 0.01) {
          this.camX = this.camTargetX;
          this.applyCameraViewBox();
        }
      }
    }
    // 门自己还在动（开、保持、关）的那几帧没有人走动，画面也要跟着门走；都停下以后每秒看一次户外时段
    const doorActive = this.extendedHome && this.doorState.phase !== 'closed';
    this.idleProbeIn -= dtMs;
    const idleProbe = this.extendedHome && this.idleProbeIn <= 0;
    if (idleProbe) this.idleProbeIn = 1000;
    if (movedAny || doorActive || this.doorWasActive || idleProbe) {
      this.doorWasActive = doorActive;
      this.cb.onFrame?.();
    }
    // 57 号 §7：调试图层只在开发构建挂了才有；每帧只做版本 / 位置比较和必要的属性写入
    this.debugLayer?.sync();
  }

  private applyEntityTransforms(): void {
    const allowMotion = motionOn();
    // 宠物位置 + 小碎步弹跳（交由公共 SceneRenderer 增量写入与 Y-Sort）
    if (this.petEl) {
      const action = this.pet.mode === 'autonomy' ? this.pet.action : null;
      const isMoving = Boolean(this.pet.sidestep) ||
        this.pet.path.length > 0 &&
        (this.pet.mode === 'wander' ||
          this.pet.mode === 'follow_player' ||
          (this.pet.mode === 'visit_furn' && !this.pet.visitArrived) ||
          (this.pet.mode === 'react' && (this.pet.reactKind === 'play' || this.pet.reactKind === 'chase' || this.pet.reactKind === 'hide' || this.pet.reactKind === 'sleep')) ||
          (action?.phase === 'walk' || action?.phase === 'approach'));
      // 49 号 §7：地速按物种；上 / 下 / 待在面上的那段不叠小碎步的弹跳（抬升由附着阶段自己给）
      // 画面上的动作名：待在面上 / 原地做动作 / 狗追球（dog_fetch）/ 歇着的时候给渲染层挑局部动画，走路的路上不给
      const petAnim =
        action && action.phase !== 'walk' && action.phase !== 'approach'
          ? action.anim
          : this.pet.species === 'dog' && this.pet.mode === 'react' && this.pet.reactKind === 'play' && this.pet.ball?.active
            ? 'run'
            : this.pet.mode === 'idle' && this.pet.resting
              ? 'rest'
              : petActionOfAll(this.pet.companion?.action ?? '')?.anim ?? '';
      if (this.petEl.dataset.anim !== petAnim) this.petEl.dataset.anim = petAnim;
      // 物种写在根节点上：局部动画（耳朵 / 尾巴 / 脚的节奏）和脚印一样跟着物种走
      if (this.petEl.dataset.petSpecies !== this.pet.species) this.petEl.dataset.petSpecies = this.pet.species;
      // 走还是跑（追上走远的主人、追球）：脚步的节奏跟着换
      const gait = isMoving && petIsRunning(this.pet, Math.hypot(this.player.pos.x - this.pet.x, this.player.pos.y - this.pet.y)) ? 'run' : 'walk';
      if (this.petEl.dataset.petGait !== gait) this.petEl.dataset.petGait = gait;
      const duckInPool = this.pet.species === 'duck' && this.extendedHome && isPoolWaterPoint(this.pet);
      if (this.petEl.dataset.swimming !== String(duckInPool)) {
        this.petEl.dataset.swimming = String(duckInPool);
      }
      this.petEl.classList.toggle('is-swimming', duckInPool);
      const swimWrap = this.petEl.querySelector<SVGGElement>('.pet-swim-wrap');
      const clipId = swimWrap?.dataset.swimClipId;
      if (swimWrap && clipId) {
        if (duckInPool) swimWrap.setAttribute('clip-path', `url(#${clipId})`);
        else swimWrap.removeAttribute('clip-path');
      }
      const nextReact = this.pet.reactKind ?? '';
      if (this.petEl.dataset.react !== nextReact) {
        this.petEl.dataset.react = nextReact;
      }
      // 43 号 H10 / H09：睡着时换成卧姿（CSS 按 data-mode 切换）；喝水时保持朝着饮水台的方向
      const drinking = this.pet.reactKind === 'drink';
      const nextMode = drinking ? 'drink' : this.pet.mode === 'sleep' ? 'sleep' : 'awake';
      if (this.petEl.dataset.mode !== nextMode) this.petEl.dataset.mode = nextMode;
      const sleepOnNest = this.pet.mode === 'sleep' && Boolean(this.pet.targetFurnInstanceId);
      // 57 号 R2：和小伙伴有关的脚点 / 排序 / 朝向 / 翻转 / 步态从这里一处算成姿态快照交给渲染器（别的场景也是同一个函数）
      this.renderer.updateActor(
        actorPoseSnapshot({
          id: 'pet',
          kind: 'pet',
          x: this.pet.x,
          y: this.pet.y,
          // 49 号 §6：在床 / 桌 / 猫爬架上时画面抬到表面上，并排在家具上面
          liftY: this.pet.lift ?? 0,
          sortY: this.pet.sortY ?? (sleepOnNest ? this.pet.y + 12 : this.pet.y),
          facing: this.pet.facingDir,
          walking: isMoving,
          // 空闲时回到正面；喝水时保持朝着饮水台的方向
          idleFacing: drinking ? this.pet.facingDir : 'down',
          gait: this.footprints?.gaitOf('pet') ?? null,
        }),
      );
    }

    // 主角位置 + 走动轻快起伏（坐姿 / 卧床 / 入浴 / 离场占用锁定期间绝不覆盖 transform / facing / sortY）
    const isDomPostureLocked =
      this.playerPoseLocked ||
      Boolean(
        this.charEl &&
          (this.charEl.classList.contains('char-action-sleep') ||
            this.charEl.classList.contains('char-seated') ||
            this.charEl.classList.contains('char-exiting')),
      );
    if (this.charEl) {
      if (isDomPostureLocked) {
        const locked = this.lockedPlayerPoseOf();
        // 锁定期间位置 / 朝向 / 排序高度都来自姿态控制器里的绑定状态；渲染器对锁定的快照只更新锁定位，不覆盖站位
        this.renderer.updateActor(actorPoseSnapshot({ id: 'player', x: locked.x, y: locked.y, facing: locked.facing, walking: false, poseLocked: true, sortY: locked.sortY }));
      } else {
        const pm = this.player.motion;
        const walking = this.player.walking || (this.playerHandHold && this.charEl.classList.contains('is-walking'));
        // 57 号 R2：脚点就是 motion 的位置、sortY 就是它；正面视图做过「面向小伙伴」手势后可以保持镜像，一走动就恢复
        this.renderer.updateActor(
          actorPoseSnapshot({
            id: 'player',
            x: pm.x,
            y: pm.y,
            facing: pm.facingDir,
            walking,
            jogging: walking ? this.player.jogging : undefined,
            skipping: walking ? this.player.skipping : undefined,
            downFlip: this.playerFrontFacing,
            gait: this.footprints?.gaitOf('player') ?? null,
          }),
        );
        if (this.heldItems.length) this.attachHeldItems(this.footprints?.gaitOf('player')?.facing ?? pm.facingDir);
      }
    }

    // 弹跳球
    if (this.ballEl) {
      const b = this.pet.ball;
      if (b?.active) {
        const bounceY = allowMotion ? -Math.abs(Math.sin(performance.now() * 0.014)) * 9 : 0;
        this.renderer.update('ball', {
          x: b.x,
          y: b.y + bounceY,
          sortY: b.y,
          visible: true,
        });
        const body = this.ballEl.querySelector<SVGCircleElement>('.room-ball-body');
        if (body && body.getAttribute('fill') !== b.color) body.setAttribute('fill', b.color);
      } else {
        this.renderer.update('ball', { visible: false });
      }
    }

    // 追光点（激光小红点）+ 从主角激光笔笔尖到光点的光束
    if (this.laserEl) {
      const l = this.pet.laser;
      if (l?.active && this.pet.reactKind === 'chase') {
        const pulse = allowMotion ? 1 + Math.sin(performance.now() * 0.018) * 0.22 : 1;
        this.renderer.update('laser', {
          x: l.x,
          y: l.y,
          sortY: l.y,
          scaleX: pulse,
          scaleY: pulse,
          visible: true,
        });
        if (this.laserBeamEl) {
          this.laserBeamEl.style.display = '';
          this.laserBeamEl.setAttribute('x1', (this.player.pos.x + this.laserTip.x * this.player.facing).toFixed(1));
          this.laserBeamEl.setAttribute('y1', (this.player.pos.y + this.laserTip.y).toFixed(1));
          this.laserBeamEl.setAttribute('x2', l.x.toFixed(1));
          this.laserBeamEl.setAttribute('y2', l.y.toFixed(1));
        }
      } else {
        this.renderer.update('laser', { visible: false });
        if (this.laserBeamEl) this.laserBeamEl.style.display = 'none';
      }
    }
  }

  // ───────────────────── 宠物原地演出道具（仅状态切换时写入一次） ─────────────────────

  private syncPetProps(): void {
    const slot = this.petPropEl;
    if (!slot) return;
    const key = this.pet.mode === 'sleep' ? 'sleep' : (this.pet.reactKind ?? 'none');
    if (key === this.lastPropKey) return;
    this.lastPropKey = key;

    if (key === 'feed') {
      // 落下物种匹配的零食碗（鸭子玉米、兔子胡萝卜、猫咪小鱼、狗狗骨头）；与 pets.ts hideActionFx 配合绝不出现双碗
      const food =
        this.pet.species === 'duck'
          ? `<g transform="rotate(-14 0 -5)"><ellipse cx="0" cy="-5.5" rx="6.2" ry="3.2" fill="#FDE047" stroke="#CA8A04" stroke-width="1"/><path d="M-3 -7.8V-3.2M0 -8.2V-2.8M3 -7.8V-3.2M-4.6 -5.5H4.6" stroke="#EAB308" stroke-width="0.9"/><path d="M-6.2 -5.5Q-8.2 -2 -4.8 -1.8M-5.2 -7.4Q-7.8 -8.2 -4.6 -8.4" stroke="#22C55E" stroke-width="1.4" stroke-linecap="round" fill="none"/></g>`
          : this.pet.species === 'rabbit'
            ? `<g><path d="M-5 -4 L0 -12 L5 -4 Z" fill="#FB923C" stroke="#C2410C" stroke-width="1"/><path d="M-2 -12 L1 -15 M0 -12 L0 -16 M2 -12 L4 -14" stroke="#22C55E" stroke-width="1.5" stroke-linecap="round"/></g>`
            : this.pet.species === 'cat'
              ? `<g><ellipse cx="0" cy="-5.5" rx="5.8" ry="2.9" fill="#FDBA74" stroke="#C2410C" stroke-width="1"/><path d="M5.5 -5.5 L9.5 -8.5 L9.5 -2.5 Z" fill="#FDBA74" stroke="#C2410C" stroke-width="1" stroke-linejoin="round"/><circle cx="-3.2" cy="-6" r="0.8" fill="#7C2D12"/></g>`
              : `<g><line x1="-5.2" y1="-5.5" x2="5.2" y2="-5.5" stroke="#FFFFFF" stroke-width="3.6" stroke-linecap="round"/><circle cx="-5.8" cy="-7" r="2.2" fill="#FFFFFF" stroke="#D6D3D1" stroke-width="0.8"/><circle cx="-5.8" cy="-4" r="2.2" fill="#FFFFFF" stroke="#D6D3D1" stroke-width="0.8"/><circle cx="5.8" cy="-7" r="2.2" fill="#FFFFFF" stroke="#D6D3D1" stroke-width="0.8"/><circle cx="5.8" cy="-4" r="2.2" fill="#FFFFFF" stroke="#D6D3D1" stroke-width="0.8"/></g>`;
      slot.innerHTML = `<g class="pet-prop-bowl" data-pet-food="${this.pet.species}" transform="translate(${this.pet.facing * 24} -2)">
        <ellipse cx="0" cy="3" rx="13" ry="4" fill="rgba(91,46,72,0.16)"/>
        <path d="M-12 -3 Q-11 5 0 5 Q11 5 12 -3 Z" fill="#F472B6" stroke="#FFFFFF" stroke-width="1.6"/>
        <ellipse cx="0" cy="-3" rx="12" ry="3.6" fill="#FBCFE8" stroke="#EC4899" stroke-width="1.2"/>
        ${food}
      </g>`;
    } else if (key === 'pet') {
      // 发光抚摸小手 + 浮动爱心
      slot.innerHTML = `<g class="pet-prop-hand" transform="translate(0 -52)">
        <circle cx="0" cy="0" r="12" fill="rgba(253,224,71,0.38)"/>
        <text x="0" y="5" text-anchor="middle" font-size="16">🖐️</text>
      </g>`;
    } else if (key === 'brush') {
      // 闪亮小梳子滑过
      slot.innerHTML = `<g class="pet-prop-brush" transform="translate(18 -36)">
        <rect x="-4" y="-10" width="9" height="18" rx="4.5" fill="#C084FC" stroke="#FFFFFF" stroke-width="1.5"/>
        <line x1="-8" y1="-6" x2="-4" y2="-6" stroke="#F472B6" stroke-width="2" stroke-linecap="round"/>
        <line x1="-8" y1="-1" x2="-4" y2="-1" stroke="#F472B6" stroke-width="2" stroke-linecap="round"/>
        <line x1="-8" y1="4" x2="-4" y2="4" stroke="#F472B6" stroke-width="2" stroke-linecap="round"/>
      </g>`;
    } else if (key === 'wash') {
      // 彩虹泡泡浴包裹
      slot.innerHTML = `<g class="pet-prop-suds">
        <circle cx="-18" cy="-16" r="7" fill="rgba(255,255,255,0.85)" stroke="#93C5FD" stroke-width="1.3"/>
        <circle cx="17" cy="-20" r="8" fill="rgba(255,255,255,0.85)" stroke="#F9A8D4" stroke-width="1.3"/>
        <circle cx="-6" cy="-42" r="6" fill="rgba(255,255,255,0.9)" stroke="#C4B5FD" stroke-width="1.3"/>
        <circle cx="10" cy="-40" r="5" fill="rgba(255,255,255,0.88)" stroke="#6EE7B7" stroke-width="1.3"/>
      </g>`;
    } else if (key === 'sleep') {
      slot.innerHTML = `<g class="pet-prop-zzz" transform="translate(14 -44)">
        <text x="0" y="0" font-size="11" font-weight="900" fill="#6366F1">Z</text>
        <text x="9" y="-10" font-size="9" font-weight="900" fill="#818CF8">z</text>
      </g>`;
    } else if (key === 'drink') {
      // 43 号 H09：喝水时只有水珠和小水盆，没有文字（小伙伴不拟人说话）
      slot.innerHTML = `<g class="pet-prop-sip" transform="translate(0 -8)">
        <ellipse cx="0" cy="6" rx="15" ry="5" fill="#BAE6FD" stroke="#38BDF8" stroke-width="1.4"/>
        <ellipse cx="0" cy="5" rx="10" ry="2.6" fill="#E0F2FE"/>
        <path d="M-13 -6Q-16 -1 -13 1Q-10 -1 -13 -6Z" fill="#38BDF8"/>
        <path d="M13 -10Q10 -5 13 -3Q16 -5 13 -10Z" fill="#38BDF8"/>
      </g>`;
    } else if (key === 'dress') {
      slot.innerHTML = `<g class="pet-prop-sparkle">
        <text x="-24" y="-36" font-size="13">✨</text>
        <text x="16" y="-42" font-size="13">🌟</text>
      </g>`;
    } else {
      slot.innerHTML = '';
    }
  }

  // ───────────────────── SVG 轻量特效与可戳破彩虹泡泡 ─────────────────────

  private showDestRing(pt: Vec2): void {
    this.destRingPos = { x: pt.x, y: pt.y };
    this.syncDestRingDom();
  }

  private clearDestRing(): void {
    this.destRingPos = null;
    if (this.destRingEl) {
      this.destRingEl.remove();
      this.destRingEl = null;
    }
  }

  private syncDestRingDom(): void {
    const fx = this.renderer.getLayer('ground-fx');
    if (!fx) return;
    if (!this.destRingPos) {
      if (this.destRingEl) {
        this.destRingEl.remove();
        this.destRingEl = null;
      }
      return;
    }
    if (!this.destRingEl || this.destRingEl.parentNode !== fx) {
      this.destRingEl = createDestRing(this.renderer);
    }
    this.destRingEl.setAttribute(
      'transform',
      `translate(${this.destRingPos.x.toFixed(1)} ${this.destRingPos.y.toFixed(1)})`,
    );
  }

  private clearDustNodes(): void {
    for (const node of this.activeDustNodes) node.remove();
    this.activeDustNodes.clear();
  }

  private spawnTapRipple(pt: Vec2, run = false): void {
    spawnTapRipple(this.renderer, pt, (ms, fn) => void this.scope.after(ms, fn), run);
  }

  /**
   * 保留柔和脚步轻尘效果（B01 修复）：
   * - 外层 <g transform="translate(x y)"> 锚定脚底世界坐标，内层圆以局部 (0,0) 做短距缩放淡出；
   * - 绝不围绕 SVG 全局原点 (0,0) 缩放，绝不产生全屏雪花白点；
   * - 控制节点上限（<=18）、小半径（1.3-2.2）、短生命周期（280ms），停步/销毁自动清零。
   */
  private spawnDust(x: number, y: number): void {
    const fx = this.fxLayer;
    if (!fx || !motionOn() || this.activeDustNodes.size >= 18) return;
    const count = this.player.jogging ? 2 : 1;
    for (let i = 0; i < count; i++) {
      const px = x + (Math.random() - 0.5) * 9;
      const py = y - 1 + (Math.random() - 0.5) * 3;
      const r = 1.3 + Math.random() * 0.9;
      const anchor = document.createElementNS(SVG_NS, 'g');
      anchor.setAttribute('class', 'room-paw-dust-anchor');
      anchor.setAttribute('data-fx-dust', '1');
      anchor.setAttribute('data-world-x', px.toFixed(1));
      anchor.setAttribute('data-world-y', py.toFixed(1));
      anchor.setAttribute('transform', `translate(${px.toFixed(1)} ${py.toFixed(1)})`);
      const dot = document.createElementNS(SVG_NS, 'circle');
      dot.setAttribute('class', 'room-paw-dust');
      dot.setAttribute('cx', '0');
      dot.setAttribute('cy', '0');
      dot.setAttribute('r', r.toFixed(1));
      anchor.appendChild(dot);
      fx.appendChild(anchor);
      this.activeDustNodes.add(anchor);
      this.scope.after(290, () => {
        this.activeDustNodes.delete(anchor);
        anchor.remove();
      });
    }
  }

  private spawnHearts(x: number, y: number, count: number): void {
    const fx = this.fxLayer;
    if (!fx || !motionOn()) return;
    const glyphs = ['💖', '💕', '✨'];
    for (let i = 0; i < count; i++) {
      const px = x + (Math.random() - 0.5) * 34;
      const py = y + (Math.random() - 0.5) * 14;
      const anchor = document.createElementNS(SVG_NS, 'g');
      anchor.setAttribute('transform', `translate(${px.toFixed(1)} ${py.toFixed(1)})`);
      const txt = document.createElementNS(SVG_NS, 'text');
      txt.setAttribute('class', 'room-fx-float');
      txt.setAttribute('x', '0');
      txt.setAttribute('y', '0');
      txt.setAttribute('font-size', '13');
      txt.textContent = glyphs[i % glyphs.length];
      anchor.appendChild(txt);
      fx.appendChild(anchor);
      this.scope.after(1100, () => anchor.remove());
    }
  }

  private spawnSparkles(x: number, y: number, count: number): void {
    const fx = this.fxLayer;
    if (!fx || !motionOn()) return;
    const glyphs = ['✨', '⭐️', '🌸'];
    for (let i = 0; i < count; i++) {
      const px = x + (Math.random() - 0.5) * 44;
      const py = y + (Math.random() - 0.5) * 24;
      const anchor = document.createElementNS(SVG_NS, 'g');
      anchor.setAttribute('transform', `translate(${px.toFixed(1)} ${py.toFixed(1)})`);
      const txt = document.createElementNS(SVG_NS, 'text');
      txt.setAttribute('class', 'room-fx-float');
      txt.setAttribute('x', '0');
      txt.setAttribute('y', '0');
      txt.setAttribute('font-size', '13');
      txt.textContent = glyphs[i % glyphs.length];
      anchor.appendChild(txt);
      fx.appendChild(anchor);
      this.scope.after(1050, () => anchor.remove());
    }
  }

  /** 当前激活的 Pixi 单轨世界渲染器（无 Pixi / 纯 Node 单测返回 null，自动走原 DOM 特效路径） */
  private pixiFxWorld(): import('../../ui/scene/rendering/pixiWorldRenderer').PixiWorldRenderer | null {
    const pw = this.renderer.getPixiWorld?.() ?? null;
    return pw && pw.stats().active ? pw : null;
  }

  /** 纯数学戳破距 pt 最近的 GPU 洗澡泡泡并溅水花（返回 true 表示命中并消费本次点击） */
  tryPopBathBubbleAt(pt: { x: number; y: number }): boolean {
    const pw = this.pixiFxWorld();
    if (!pw) return false;
    const hit = pw.worldFx.popBathBubbleNear(pt.x, pt.y, 26);
    if (!hit) return false;
    pw.worldFx.emitSplash(hit.x, hit.y, { count: 9, color: 0x9be7ff });
    for (let i = 0; i < 3; i += 1) pw.worldFx.emitSparkle(hit.x + (i - 1) * 9, hit.y - 4);
    this.cb.onBubblePop({ x: hit.x, y: hit.y });
    return true;
  }

  /** 院子泳池轻波纹与鸭子游水尾迹（GPU 对象池粒子，由场景主时钟 dt 节流驱动，无独立计时器） */
  private poolFxAccMs = 0;
  private duckWakeAccMs = 0;
  private swimFxAccMs = 0;
  private stepPoolGpuEffects(dtMs: number): void {
    const pw = this.pixiFxWorld();
    if (!pw || !this.extendedHome) return;
    // 鸭子游泳尾迹
    const duckInPool = this.pet.species === 'duck' && this.isPoolWaterPoint({ x: this.pet.x, y: this.pet.y });
    if (duckInPool) {
      this.duckWakeAccMs += dtMs;
      if (this.duckWakeAccMs >= 340) {
        this.duckWakeAccMs = 0;
        pw.worldFx.emitRipple(this.pet.x, this.pet.y + 6, { scale: 0.62, color: 0xcdf3ff });
      }
    } else this.duckWakeAccMs = 260;
    // 主角游泳涟漪
    if (this.playerInPool) {
      this.swimFxAccMs += dtMs;
      if (this.swimFxAccMs >= 420) {
        this.swimFxAccMs = 0;
        const pose = this.getPlayerPose();
        pw.worldFx.emitRipple(pose.x, pose.y + 4, { scale: 1.0, color: 0xdcf7ff });
      }
    } else this.swimFxAccMs = 0;
    // 泳池水面轻柔常态光波纹（低频一颗，保持水面“活”而不过载）
    this.poolFxAccMs += dtMs;
    if (this.poolFxAccMs >= 980) {
      this.poolFxAccMs = 0;
      const w = GARDEN.pool;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const rx = w.waterMinX + 22 + Math.random() * Math.max(1, w.waterMaxX - w.waterMinX - 44);
        const ry = w.waterMinY + 30 + Math.random() * Math.max(1, w.waterMaxY - w.waterMinY - 34);
        if (isPoolWaterPoint({ x: rx, y: ry })) {
          pw.worldFx.emitRipple(rx, ry, { scale: 0.85, color: 0xe4fbff });
          break;
        }
      }
    }
  }

  /** 泳池水花与波纹圈（淡蓝白水滴 + 扩散水环，避免在泳池里生成紫色/粉色澡盆大泡泡） */
  spawnWaterSplash(cx: number, cy: number, count = 5): void {
    const pwSplash = this.pixiFxWorld();
    if (pwSplash) {
      pwSplash.worldFx.emitRipple(cx, cy, { scale: 1.1, color: 0xd8f6ff });
      pwSplash.worldFx.emitSplash(cx, cy, { count: Math.min(12, count + 3), color: 0x8fe3ff });
      return;
    }
    const fx = this.fxLayer;
    if (!fx) return;
    const minX = this.extendedHome ? HOME_WORLD_MIN_X + 20 : 24;
    const maxX = this.extendedHome ? HOME_WORLD_MAX_X - 20 : ROOM_W - 24;
    const sx = Math.max(minX, Math.min(maxX, cx));
    const sy = Math.max(130, Math.min(ROOM_H - 24, cy));
    const ring = document.createElementNS(SVG_NS, 'ellipse');
    ring.setAttribute('class', 'water-splash-ring');
    ring.setAttribute('cx', sx.toFixed(1));
    ring.setAttribute('cy', sy.toFixed(1));
    ring.setAttribute('rx', '8');
    ring.setAttribute('ry', '3.5');
    ring.setAttribute('fill', 'none');
    ring.setAttribute('stroke', 'rgba(255,255,255,0.88)');
    ring.setAttribute('stroke-width', '1.8');
    fx.appendChild(ring);
    this.scope.after(680, () => ring.remove());
    for (let i = 0; i < count; i++) {
      const ang = -Math.PI * (0.18 + (0.64 * i) / Math.max(1, count - 1));
      const dist = 10 + (i % 3) * 5;
      const drop = document.createElementNS(SVG_NS, 'circle');
      drop.setAttribute('class', 'water-splash-drop');
      drop.setAttribute('cx', (sx + Math.cos(ang) * dist).toFixed(1));
      drop.setAttribute('cy', (sy + Math.sin(ang) * dist * 0.7).toFixed(1));
      drop.setAttribute('r', (1.8 + (i % 2) * 1.1).toFixed(1));
      drop.setAttribute('fill', i % 2 === 0 ? '#FFFFFF' : '#BAE6FD');
      drop.setAttribute('stroke', '#38BDF8');
      drop.setAttribute('stroke-width', '0.8');
      fx.appendChild(drop);
      this.scope.after(520, () => drop.remove());
    }
  }

  /** 洗澡时飘起的彩虹泡泡：点击可直接戳破并发出 Pop 反馈 */
  spawnBathBubbles(cx: number, cy: number, count = 7): void {
    const pwB = this.pixiFxWorld();
    if (pwB) {
      const minBX = this.extendedHome ? HOME_WORLD_MIN_X + 36 : 30;
      const maxBX = this.extendedHome ? HOME_WORLD_MAX_X - 36 : ROOM_W - 30;
      pwB.worldFx.emitBathBubbles(Math.max(minBX, Math.min(maxBX, cx)), Math.max(120, Math.min(ROOM_H - 34, cy)), count);
      return;
    }
    const fx = this.fxLayer;
    if (!fx) return;
    const strokes = ['#F472B6', '#38BDF8', '#A855F7', '#34D399', '#FBBF24'];
    for (let i = 0; i < count; i++) {
      const g = document.createElementNS(SVG_NS, 'g');
      g.setAttribute('class', 'bath-bubble');
      g.setAttribute('role', 'button');
      g.setAttribute('aria-label', '戳破泡泡 Pop');
      const r = 10 + (i % 3) * 2.5;
      const stroke = strokes[i % strokes.length];
      // 加大透明触控热区，iPad 小手指轻松戳破
      g.innerHTML = `<circle r="${r + 8}" fill="transparent"/>
        <circle r="${r}" fill="rgba(255,255,255,0.58)" stroke="${stroke}" stroke-width="1.8"/>
        <ellipse cx="${(-r * 0.32).toFixed(1)}" cy="${(-r * 0.32).toFixed(1)}" rx="${(r * 0.28).toFixed(1)}" ry="${(r * 0.16).toFixed(1)}" transform="rotate(-30)" fill="#FFFFFF" opacity="0.9"/>`;

      const minBX = this.extendedHome ? HOME_WORLD_MIN_X + 24 : 30;
      const maxBX = this.extendedHome ? HOME_WORLD_MAX_X - 24 : ROOM_W - 30;
      const bubble: FloatingBubble = {
        el: g,
        x: Math.max(minBX, Math.min(maxBX, cx + (Math.random() - 0.5) * 86)),
        y: Math.max(120, Math.min(ROOM_H - 34, cy - 10 + (Math.random() - 0.5) * 32)),
        vx: (Math.random() - 0.5) * 22,
        // 往上飘得快一些：很快掠过人物的脸、飘到头顶上方再淡出，不长时间挡着脸
        vy: -(34 + Math.random() * 22),
        phase: Math.random() * Math.PI * 2,
        lifeMs: 0,
        maxLifeMs: 3600 + Math.random() * 1100,
      };
      g.setAttribute('transform', `translate(${bubble.x.toFixed(1)} ${bubble.y.toFixed(1)})`);

      const pop = (e: Event) => {
        e.stopPropagation();
        const idx = this.bubbles.indexOf(bubble);
        if (idx >= 0) this.bubbles.splice(idx, 1);
        g.remove();
        this.spawnSparkles(bubble.x, bubble.y, 3);
        this.cb.onBubblePop({ x: bubble.x, y: bubble.y });
      };
      g.addEventListener('pointerdown', pop);
      fx.appendChild(g);
      this.bubbles.push(bubble);
    }
  }

  private stepBathBubbles(dtMs: number): void {
    const dtSec = dtMs / 1000;
    const minBX = this.extendedHome ? HOME_WORLD_MIN_X + 20 : 24;
    const maxBX = this.extendedHome ? HOME_WORLD_MAX_X - 20 : ROOM_W - 24;
    for (let i = this.bubbles.length - 1; i >= 0; i--) {
      const b = this.bubbles[i];
      b.lifeMs += dtMs;
      b.phase += dtSec * 3.2;
      b.x = Math.max(minBX, Math.min(maxBX, b.x + (b.vx + Math.sin(b.phase) * 14) * dtSec));
      b.y += b.vy * dtSec;
      if (b.lifeMs >= b.maxLifeMs || b.y < 36) {
        b.el.remove();
        this.bubbles.splice(i, 1);
        continue;
      }
      const fade = b.lifeMs > b.maxLifeMs - 600 ? Math.max(0, (b.maxLifeMs - b.lifeMs) / 600) : 1;
      b.el.setAttribute('transform', `translate(${b.x.toFixed(1)} ${b.y.toFixed(1)})`);
      b.el.setAttribute('opacity', fade.toFixed(2));
    }
  }

  dispose(): void {
    this.disposed = true;
    this.debugLayer?.dispose();
    this.debugLayer = null;
    this.pollinators?.dispose();
    this.pollinators = null;
    this.unsubRuntimeTick?.();
    this.unsubRuntimeTick = null;
    this.unsubRuntimeCommit?.();
    this.unsubRuntimeCommit = null;
    this.footprints?.clear();
    this.footprints = null;
    this.unsubRenderer?.();
    this.unsubRenderer = null;
    this.renderer.dispose();
    this.raf?.stop();
    this.raf = null;
    this.player.cancel('user');
    this.player.setCollisionContext(undefined);
    this.doors.dispose();
    this.entities.removeActor(PET_ACTOR_ID);
    this.clearDustNodes();
    for (const b of this.bubbles) b.el.remove();
    this.bubbles = [];
  }
}
