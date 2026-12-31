/**
 * 57 号「实际路径」场景矩阵（60 号 §6「实际路径」行；57 号 §9 T14 / T15；TESTING.md §6.3.2 B.3 第 3 条「实际运动轨迹」）。
 *
 * 每条路线在 16 / 33 / 100 / 250 ms 四种帧长下各跑一遍（分片纯规则对照）：同一条路线的终点、路程必须和 16 ms 参考一致
 * （容差写在每条路线的 crossSlice 里，带理由）。路线全部走真实的五区大宅（真实注册表 + 实体细格 / 布局格）和星光银行
 * （公共地图），主体是玩家（PlayerWalker）和小伙伴（PetFollower）。
 *
 * 期望值只来自独立合同：
 * - 速度：spatialAnchors.ts 的 ACTOR_WALK_SPEED = 60、ACTOR_JOG_SPEED = 192（地面速度，公布常量），竖向 / 斜向的屏幕速度按
 *   biomechanics.ts 的 PERSPECTIVE_Y_SCALE = 0.78 和文档里的椭圆度量折算；小伙伴跟随速度 120 是 scenes/bank.ts 给 PetFollower 的值；
 *   速度同步只用框架自带的 D10：它按每帧真正在移动的时间（state.moveTimeMs）和按 parameters.perspectiveYScale 还原的地面路程量，
 *   到达那一帧只走了帧的一部分也按移动时间判；
 * - 障碍：独立 fixture 的世界矩形（HOME_OBSTACLES / BANK_OBSTACLES），不取注册表在运行期的输出——测试逐一核对它们和生产几何一致；
 * - 终点：路线的 target（到达就是站到它上面）；被挡的路线终点是障碍的接触壳（桌面 + 身位 + 0.01 推出量）。
 *
 * 帧长切片的固有差别（容差的理由）：到达那一帧只走了帧的一部分；小伙伴每 200 ms 重规划、就位判定在帧首，所以粗帧下停得离目标更远；
 * 滑移的终点取决于帧内重新瞄准的次数；路上摆家具时主角的位置按帧长不同，绕行的路程就不同。
 */
import type { ScenarioDef } from '../core/registry.js';
import { VISUAL_REVIEW_ASSERTION_ID, type CaseDef } from '../core/types.js';
import type { Obstacle } from '../probes/trajectory.js';
import type { SpeedContractSpec, WorldTraceRoute } from '../adapters/worldTrace.js';

export const DOC57_TRACES_SCENARIO_ID = 'doc57.traces';
export const DOC57_WORLD_TRACE_ADAPTER_ID = 'doc57.worldTrace';
/** 帧长切片（毫秒）：57 号 §4.1 / doc57Trace25d 的同一组 */
export const FRAME_SLICES = [16, 33, 100, 250] as const;

/** 公布常量的字面值（出处见各合同的 source）；测试用 contract pin 核对生产常量仍是这些数 */
export const CONTRACT = {
  /** game-client/src/core/scene/navigation/spatialAnchors.ts ACTOR_WALK_SPEED：步行地面速度 */
  walk: 60,
  /** game-client/src/core/scene/navigation/spatialAnchors.ts ACTOR_JOG_SPEED：人形小跑（不按透视折算） */
  jog: 192,
  /** game-client/src/scenes/bank/bank.ts：new PetFollower(…, { grid, distance: 34, speed: 120 }) */
  petFollow: 120,
  /** game-client/src/core/scene/movement/biomechanics.ts PERSPECTIVE_Y_SCALE：屏幕纵向 1 单位对应的地面缩减系数 */
  perspectiveYScale: 0.78,
} as const;

/** 地板可走范围（世界坐标，clampFloorPoint 的四条边；62 号 V3 六区大宅 -600..1960 × 120..360 留边距） */
export const HOME_BOUNDS = { minX: -580, maxX: 1940, minY: 144, maxY: 348 } as const;
/** 星光银行室内可行走范围 */
export const BANK_BOUNDS = { minX: 68.5, maxX: 1553.5, minY: 200.5, maxY: 353.5 } as const;

/**
 * 62 号 V3 六区大宅全部阻挡行走的实体（世界矩形；独立 fixture 只收矩形，圆 / 多边形 / 椭圆按它们的外接矩形写）：
 * 固定家具按实物底座外接范围记录；格位只保留摆放限制
 * + 校准过的餐桌 (1024,282) 和左右餐椅（拉开与餐桌间距后中心 (942,280) / (1106,280)，占地 32×18；全图共 34 块：原 30 块 + 上方 3 座新花坛 + 秋千）
 * + 57 号 Lane C 的真实落地形状（院子整体右移 +280u）：树干是脚点半径 9 的圆、泳池是池沿 1400..1640 × 150..245 的圆角八边形、
 *   许愿池是池盘椭圆（中心 (1695,310)、49×17）、长椅是座面占地 1280..1360 × 290..318（摆放占地仍是格位）、
 *   自动门下方隔墙与门叶同一条斜放直线（中心线 x=1244+0.2*(y-200)，66 号把门洞下移 20u 到 y 140..260）：下段隔墙厚 10u、y 260..360，
 *   真实 AABB 1251..1281 × 260..360；门洞上方 y 120..140 是垂直接厨房后墙的后墙（厚 10u，AABB 1227..1237 × 120..140）
 *   （独立 fixture 只收矩形，斜四边形按真实 AABB / 外接矩形记；旧 40 格位只留给摆放禁摆。探针若支持 polygon，应优先用斜墙真实四边形而非外接矩形）。
 * 独立 fixture：这里不调注册表；测试核对它和 buildHomeEntityRegistry 的碰撞体一一相等（按外接矩形）。
 */
export const HOME_OBSTACLES: readonly Obstacle[] = [
  { kind: 'rect', minX: -504, minY: 150, maxX: -456, maxY: 174 }, // bath_sink
  { kind: 'rect', minX: -530, minY: 256, maxX: -494, maxY: 280 }, // bath_toilet（67 号 TOILET 瓷底座精确矩形）
  { kind: 'rect', minX: -449, minY: 255.5, maxX: -375, maxY: 281.5 }, // bath_tub
  { kind: 'rect', minX: -352, minY: 143, maxX: -284, maxY: 168 }, // wardrobe
  { kind: 'rect', minX: -350, minY: 255, maxX: -318, maxY: 273 }, // bedroom_nightstand
  { kind: 'rect', minX: -271, minY: 208, maxX: -193, maxY: 284 }, // bedroom_bed
  { kind: 'rect', minX: -168, minY: 154, maxX: -136, maxY: 166 }, // mirror
  { kind: 'rect', minX: -184, minY: 271, maxX: -128, maxY: 292 }, // bedroom_toybox
  { kind: 'rect', minX: 592, minY: 245, maxX: 624, maxY: 262 }, // town_guide_book（62 号 V3 边台底脚）
  { kind: 'rect', minX: 897.5, minY: 150, maxX: 946.5, maxY: 174 }, // fridge
  { kind: 'rect', minX: 1051.5, minY: 148, maxX: 1112.5, maxY: 174 }, // stove
  { kind: 'rect', minX: 1227, minY: 120, maxX: 1237, maxY: 140 }, // garden_door_back_wall：门洞上方垂直接厨房后墙的后墙（66 号；厚 10u、y 120..140）
  { kind: 'rect', minX: 1251, minY: 260, maxX: 1281, maxY: 360 }, // garden_door_wall：沿斜门线的下段隔墙真实 AABB（厚 10u、y 260..360；66 号门洞下移 20u 到 y 140..260；旧格只留给摆放禁摆）
  { kind: 'rect', minX: 1400, minY: 150, maxX: 1640, maxY: 245 }, // garden_pool：石池沿的圆角八边形（外接矩形）
  { kind: 'rect', minX: 1760, minY: 120, maxX: 1802, maxY: 200 }, // garden_pet_house 西
  { kind: 'rect', minX: 1846, minY: 120, maxX: 1888, maxY: 200 }, // garden_pet_house 东
  { kind: 'rect', minX: 1480, minY: 290, maxX: 1560, maxY: 318 }, // garden_bench：仅座面与椅腿占地（现移至草坪中央两片花坛之间）
  { kind: 'rect', minX: 1281, minY: 129, maxX: 1299, maxY: 147 }, // garden_tree_shade_01：树干圆 r 9（外接矩形），脚点 (1290,138)
  { kind: 'rect', minX: 1345, minY: 123, maxX: 1363, maxY: 141 }, // garden_tree_blossom_01：脚点 (1354,132)
  { kind: 'rect', minX: 1671, minY: 134, maxX: 1689, maxY: 152 }, // garden_tree_shade_02：脚点 (1680,143)
  { kind: 'rect', minX: 1915, minY: 311, maxX: 1933, maxY: 329 }, // garden_tree_shade_03：脚点 (1924,320)
  { kind: 'rect', minX: 1921, minY: 137, maxX: 1939, maxY: 155 }, // garden_tree_blossom_02：脚点 (1930,146)
  { kind: 'rect', minX: 1280, minY: 320, maxX: 1345, maxY: 342 }, // garden_flower_01
  { kind: 'rect', minX: 1400, minY: 326, maxX: 1464, maxY: 346 }, // garden_flower_02
  { kind: 'rect', minX: 1612, minY: 326, maxX: 1676, maxY: 346 }, // garden_flower_03
  { kind: 'rect', minX: 1836, minY: 329, maxX: 1884, maxY: 347 }, // garden_flower_04
  { kind: 'rect', minX: 1424, minY: 122, maxX: 1502, maxY: 142 }, // garden_flower_05：院子上方新增花坛
  { kind: 'rect', minX: 1538, minY: 122, maxX: 1614, maxY: 142 }, // garden_flower_06：院子上方新增花坛
  { kind: 'rect', minX: 1714, minY: 122, maxX: 1756, maxY: 140 }, // garden_flower_07：院子上方新增花坛
  { kind: 'rect', minX: 1798, minY: 282, maxX: 1866, maxY: 294 }, // garden_swing：新增院子秋千底座
  { kind: 'rect', minX: 1646, minY: 293, maxX: 1744, maxY: 327 }, // garden_wish_fountain：池盘椭圆（中心 (1695,310)、49×17 的外接矩形）
  { kind: 'rect', minX: 988, minY: 258, maxX: 1060, maxY: 282 }, // home_dining：餐桌桌腿 72×24，脚点 (1024,282)
  { kind: 'rect', minX: 926, minY: 262, maxX: 958, maxY: 280 }, // home_chair_l：左餐椅椅腿 32×18（拉开餐桌间距后中心 x=942）
  { kind: 'rect', minX: 1090, minY: 262, maxX: 1122, maxY: 280 }, // home_chair_r：右餐椅椅腿（拉开餐桌间距后中心 x=1106）
];

/** 星光银行室内实体（bankSceneDef 的取号机、三张等候长椅、两个柜台）：独立 fixture，测试核对 */
export const BANK_OBSTACLES: readonly Obstacle[] = [
  { kind: 'rect', minX: 450, minY: 226, maxX: 506, maxY: 246 }, // bank:ticket_kiosk
  { kind: 'rect', minX: 646, minY: 236, maxX: 752, maxY: 248 }, // bank:bench_1
  { kind: 'rect', minX: 752, minY: 236, maxX: 858, maxY: 248 }, // bank:bench_2
  { kind: 'rect', minX: 858, minY: 236, maxX: 964, maxY: 248 }, // bank:bench_3
  { kind: 'rect', minX: 1018, minY: 232, maxX: 1172, maxY: 238 }, // bank:counter_1
  { kind: 'rect', minX: 1172, minY: 232, maxX: 1332, maxY: 238 }, // bank:counter_2
];

/** 路上摆的沙发（content 的 sofa 3×1，摆在布局格 (5,4)，落地 x 205..315、y 287..318）：replan-sofa 的独立障碍 */
export const SOFA_OBSTACLE: Obstacle = { kind: 'rect', minX: 205, minY: 287, maxX: 315, maxY: 318 };

/** 人形身位半径（actorFootprints.ts HUMANOID_RADIUS）：接触壳 = 障碍面向主角的那一面 + 它 + 0.01 的推出量 */
export const HUMANOID_RADIUS = 11;
/** 餐椅南沿的接触线（62 号 V3 右餐椅 home_chair_r 在开放列 col 27 内，南沿 280）：280 + 11 + 0.01 */
export const TABLE_CONTACT_Y = 291.01;

const P = 'game-client/src/core/';
/** 场景级依赖：57 号实际路径的全部生产路径（任务指定的清单 + 本 adapter 真正读的常量 / 步态 / 门） */
export const DOC57_TRACES_DEPENDENCIES: readonly string[] = [
  `${P}scene/movement/actorMovement.ts`,
  `${P}scene/navigation/actorRoutes.ts`,
  `${P}scene/navigation/collision.ts`,
  `${P}scene/navigation/entityNav.ts`,
  `${P}home/roomNav.ts`,
  `${P}scene/movement/movementIntent.ts`,
  `${P}actor/petAi.ts`,
  `${P}scene/home/homeEntities.ts`,
  `${P}scene/bank/bankSceneDef.ts`,
  `${P}scene/navigation/spatialAnchors.ts`,
  `${P}scene/movement/biomechanics.ts`,
  `${P}scene/movement/actorFootprints.ts`,
  `${P}scene/entityRegistry.ts`,
  `${P}scene/movement/actorMotion.ts`,
  `${P}scene/movement/gait.ts`,
  `${P}scene/movement/humanGait3d.ts`,
  `${P}scene/movement/petGaitFamilies.ts`,
  `${P}scene/interaction/autoDoor.ts`,
  `${P}home/room.ts`,
];

export interface Bounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
}

export interface WorldTraceRouteDef {
  readonly route: WorldTraceRouteSpec;
  /** 人话标题（报告 / 夹具用） */
  readonly title: string;
  readonly contract: SpeedContractSpec;
  /** 走完 + 停稳 + 几帧待机需要的采样时长（毫秒） */
  readonly durationMs: number;
  /**
   * Timeline.events（runner 的必看事件，不看顺序）和 D11 的有序骨架用同一份清单，所以清单必须四种帧长下顺序都一样：
   * 同一帧里探针先记 replan 再记 stall，粗帧下重规划和顶住发生在同一帧、顺序就和细帧不同——stall 这类事件只录进夹具，不进清单
   */
  readonly events: readonly string[];
  /** 两程以上 / 走走停停的路线：start 会出现多次 */
  readonly forbidDuplicates?: boolean;
  /** 自动断言（D12 另加） */
  readonly assertions: readonly string[];
  readonly bounds: Bounds;
  /** D03 的计划 / 实际容差：被挡的路线计划本身进不了障碍，容差 = 目标到接触壳的距离 */
  readonly maxDeviation?: number;
  readonly deviationNote?: string;
  /** 分片对照：和 16 ms 参考比（phase = 步态相位的绝对容差；路程相等的路线不填，按 1e-3） */
  readonly crossSlice: { readonly endpoint: number; readonly pathLengthRatio: number; readonly phase?: number; readonly note: string };
  /** 这条路线独有的障碍（路上摆的家具） */
  readonly extraObstacles?: readonly Obstacle[];
  /** case 级依赖 */
  readonly deps: readonly string[];
  /** 同一路线再加一列只采出发后 16 帧的「巡航」case：窗口里帧帧都是整帧、没有到达帧（完整路线的 D10 已按移动时间判到达帧，这一列留作只有整帧的对照） */
  readonly cruise?: boolean;
}

/** 路线说明：和 adapter 读 parameters.route 的那一份是同一个类型 */
export type WorldTraceRouteSpec = WorldTraceRoute;

const GROUND = 'ground' as const;
const UNIT = 'world-units/s' as const;
const SRC_WALK = `${P}scene/navigation/spatialAnchors.ts ACTOR_WALK_SPEED = 60 地面速度；屏幕速度按方向 × biomechanics.ts perspectiveSpeedScale（PERSPECTIVE_Y_SCALE = 0.78）`;
const SRC_JOG = `${P}scene/navigation/spatialAnchors.ts ACTOR_JOG_SPEED = 192（人形小跑不按透视折算，屏幕 = 地面）`;
const SRC_PET = `game-client/src/scenes/bank/bank.ts PetFollower({ speed: 120 })（小伙伴跟随的地面速度）`;

const walkContract = (): SpeedContractSpec => ({ value: CONTRACT.walk, unit: UNIT, source: SRC_WALK, basis: GROUND });
const EXACT = { endpoint: 1e-4, pathLengthRatio: 1e-6, note: '同一条路线：到达点、路程和帧长无关（57 §4.1 逐段时间预算）' } as const;
const HOME_DEPS: readonly string[] = [`${P}scene/home/homeEntities.ts`, `${P}scene/navigation/entityNav.ts`, `${P}home/room.ts`];
const BANK_DEPS: readonly string[] = [`${P}scene/bank/bankSceneDef.ts`];
const D03 = 'D03_TrajectoryCheck';
const D04 = 'D04_CollisionCheck';
const D05 = 'D05_GroundContactCheck';
const D10 = 'D10_SpeedSyncCheck';
const D11 = 'D11_StateTransitionCheck';
/** 撞餐桌的两条路线共用的 D03 容差：目标在桌子里面，计划（直走进桌子）和实际（停在接触壳）的最大差 = 目标到接触壳的距离 */
const tableDeviation = (targetY: number): { maxDeviation: number; deviationNote: string } => ({
  maxDeviation: Math.ceil(TABLE_CONTACT_Y - targetY) + 2,
  deviationNote: `目标在餐桌里（y=${targetY}），计划就是直走进去；实际停在接触壳 y=${TABLE_CONTACT_Y}。D03 在这里管的是不瞬移、不出界、撞上之前贴着计划走；停住以后计划 / 实际的差 = 目标到接触壳的距离，按几何给容差`,
});

/**
 * 路线矩阵。坐标是世界坐标（五区大宅：布局格 40 单位，地板第 0 行上沿 y=120；银行：室内 1620×360）。
 * 每条路线的 target 都在空地上（被挡的两条故意在餐桌里）；起点朝向 = 第一段方向。
 */
export const WORLD_TRACE_ROUTES: readonly WorldTraceRouteDef[] = [
  {
    route: { id: 'walk-east', scene: 'home', grid: 'entity', actor: 'player', start: { x: 40, y: 300 }, target: { x: 560, y: 300 }, facing: 'right', autoJog: false },
    title: '水平向东 520 单位（客厅，关掉自动小跑）',
    contract: walkContract(),
    durationMs: 9300,
    events: ['start', 'turn:down', 'arrive', 'stop'],
    assertions: [D03, D04, D05, D10, D11],
    bounds: HOME_BOUNDS,
    crossSlice: EXACT,
    deps: HOME_DEPS,
    // 520 单位 8.7 秒：250 ms 的帧也有 34 个整帧，够只有整帧的巡航 case
    cruise: true,
  },
  {
    route: { id: 'walk-west', scene: 'home', grid: 'entity', actor: 'player', start: { x: 300, y: 300 }, target: { x: 100, y: 300 }, facing: 'left' },
    title: '水平向西 200 单位',
    contract: walkContract(),
    durationMs: 4000,
    events: ['start', 'turn:down', 'arrive', 'stop'],
    assertions: [D03, D04, D05, D10, D11],
    bounds: HOME_BOUNDS,
    crossSlice: EXACT,
    deps: HOME_DEPS,
  },
  {
    route: { id: 'walk-north', scene: 'home', grid: 'entity', actor: 'player', start: { x: 100, y: 330 }, target: { x: 100, y: 170 }, facing: 'up' },
    title: '竖直向北 160 单位（屏幕速度 60 × 0.78）',
    contract: walkContract(),
    durationMs: 4100,
    events: ['start', 'turn:down', 'arrive', 'stop'],
    assertions: [D03, D04, D05, D10, D11],
    bounds: HOME_BOUNDS,
    crossSlice: EXACT,
    deps: HOME_DEPS,
  },
  {
    route: { id: 'walk-south', scene: 'home', grid: 'entity', actor: 'player', start: { x: 100, y: 170 }, target: { x: 100, y: 330 }, facing: 'down' },
    title: '竖直向南 160 单位',
    contract: walkContract(),
    durationMs: 4100,
    events: ['start', 'arrive', 'stop'],
    assertions: [D03, D04, D05, D10, D11],
    bounds: HOME_BOUNDS,
    crossSlice: EXACT,
    deps: HOME_DEPS,
  },
  {
    route: { id: 'walk-diagonal-ne', scene: 'home', grid: 'entity', actor: 'player', start: { x: 100, y: 330 }, target: { x: 250, y: 180 }, facing: 'right' },
    title: '斜向东北 45°（屏幕速度 60 × 0.8696）',
    contract: walkContract(),
    durationMs: 4700,
    events: ['start', 'turn:down', 'arrive', 'stop'],
    assertions: [D03, D04, D05, D10, D11],
    bounds: HOME_BOUNDS,
    crossSlice: EXACT,
    deps: HOME_DEPS,
  },
  {
    route: { id: 'corner-es', scene: 'home', grid: 'entity', actor: 'player', start: { x: 1460, y: 266 }, target: { x: 1586, y: 336 }, facing: 'right' },
    title: '90° 拐角 东→南：沿泳池与长椅间走廊到长椅东端拐弯向南（池沿 + 新位置长椅逼出来的真实拐角）',
    contract: walkContract(),
    durationMs: 4000,
    events: ['start', 'turn:down', 'arrive', 'stop'],
    assertions: [D03, D04, D05, D10, D11],
    bounds: HOME_BOUNDS,
    crossSlice: EXACT,
    deps: HOME_DEPS,
  },
  {
    route: { id: 'corner-nw', scene: 'home', grid: 'entity', actor: 'player', start: { x: 1586, y: 336 }, target: { x: 1460, y: 266 }, facing: 'up' },
    title: '90° 拐角 南→北折西（沿长椅东端反向拐弯）',
    contract: walkContract(),
    durationMs: 4000,
    events: ['start', 'turn:left', 'turn:down', 'arrive', 'stop'],
    assertions: [D03, D04, D05, D10, D11],
    bounds: HOME_BOUNDS,
    crossSlice: EXACT,
    deps: HOME_DEPS,
  },
  {
    route: { id: 'jog-east', scene: 'home', grid: 'entity', actor: 'player', start: { x: 60, y: 300 }, target: { x: 540, y: 300 }, facing: 'right', session: false },
    title: '小跑向东 480 单位（超 220 自动小跑；41 号的不接会话用法：全程 184、不减速）',
    contract: { value: CONTRACT.jog, unit: UNIT, source: SRC_JOG, basis: GROUND },
    durationMs: 3300,
    events: ['start', 'turn:down', 'arrive', 'stop'],
    assertions: [D03, D04, D05, D10, D11],
    bounds: HOME_BOUNDS,
    crossSlice: EXACT,
    deps: [...HOME_DEPS, `${P}scene/movement/movementIntent.ts`],
  },
  {
    route: { id: 'door', scene: 'home', grid: 'entity', actor: 'player', start: { x: 1228, y: 220 }, target: { x: 1320, y: 220 }, facing: 'right', door: true },
    title: '院子自动门：从门前 20 单位出发，门没开够在等待点等（tick(0)），开够后穿过门线到院子',
    contract: walkContract(),
    durationMs: 2800,
    events: ['walk_start', 'door_wait', 'door_open', 'start', 'door_pass', 'turn:down', 'arrive', 'stop'],
    assertions: [D03, D04, D05, D10, D11],
    bounds: HOME_BOUNDS,
    crossSlice: EXACT,
    deps: [...HOME_DEPS, `${P}scene/interaction/autoDoor.ts`],
  },
  {
    route: { id: 'obstacle-stop', scene: 'home', grid: 'layout', actor: 'player', start: { x: 1106, y: 340 }, target: { x: 1106, y: 265 }, facing: 'up' },
    title: '碰撞停止：布局格里「可走」、其实在右餐椅精确碰撞体里的目标——扫掠停在椅腿外侧，100 ms 去抖重规划，再 200 ms 挤不动如实报去不了',
    contract: walkContract(),
    durationMs: 2500,
    // 250 ms 的帧：重规划后下一帧就满 200 ms 放弃、路径已清空，探针记的是 stop 不是 stall——stall 不是四种帧长都能看到的，不进必看事件
    events: ['start', 'blocked', 'replan', 'unreachable'],
    assertions: [D03, D04, D05, D10, D11],
    bounds: { minX: 1103, maxX: 1109, minY: TABLE_CONTACT_Y - 0.1, maxY: 342 },
    ...tableDeviation(265),
    crossSlice: EXACT,
    deps: [...HOME_DEPS, `${P}scene/navigation/collision.ts`],
  },
  {
    route: { id: 'slide', scene: 'home', grid: 'layout', actor: 'player', start: { x: 1076, y: 344 }, target: { x: 1118, y: 265 }, facing: 'right' },
    title: '沿椅沿滑移：斜着走进右餐椅南沿，法向分量被吃掉、切向分量继续，贴着椅沿滑到目标正下方才挤不动',
    contract: walkContract(),
    durationMs: 2500,
    // 滑移一直慢到被放弃（200 ms 后如实报去不了）都没有完全停住，所以没有 stall
    events: ['start', 'blocked', 'slide', 'replan', 'unreachable'],
    // 滑移的速度是切向分量（随瞄准角度变），不是合同量：这一条不做速度同步
    assertions: [D03, D04, D05, D11],
    bounds: { minX: 1074, maxX: 1120, minY: TABLE_CONTACT_Y - 0.1, maxY: 346 },
    ...tableDeviation(265),
    crossSlice: {
      endpoint: 0.3,
      pathLengthRatio: 0.015,
      phase: 0.3,
      note: '滑移的终点取决于帧内重新瞄准的次数（stepActorMotion 一帧最多 4 次）：实测四种帧长终点相差 ≤ 0.25、路程 ≤ 1.2%、相位 ≤ 0.27',
    },
    deps: [...HOME_DEPS, `${P}scene/navigation/collision.ts`],
  },
  {
    route: {
      id: 'replan-sofa',
      scene: 'home',
      grid: 'entity',
      actor: 'player',
      start: { x: 140, y: 300 },
      target: { x: 340, y: 300 },
      facing: 'right',
      // 绕行后的剩余路程（≈245）超过 220 的自动小跑阈值，MoveSession 会按剩余路径的走跑迟滞切成小跑（180 ms 渐变）；
      // 这一条考的是重规划本身，关掉自动小跑让全程是步行（走跑切换要等带渐变的合同，归浏览器采集 lane）
      autoJog: false,
      // 落地轮廓允许从后侧 y260 通过。稍晚放下沙发，首段斜行离开 45° 转向临界点，四种帧长均须实际转身。
      furniture: { furnitureId: 'sofa', instanceId: 'doc57_sofa_on_path', x: 5, y: 4, rotation: 0, triggerX: 169 },
    },
    title: '主角走到 x≥169 时路上摆下沙发，下一帧重规划向上绕过沙发再回到原路，只到达一次',
    contract: walkContract(),
    durationMs: 6000,
    events: ['start', 'replan', 'turn:up', 'turn:right', 'turn:down', 'arrive', 'stop'],
    assertions: [D03, D04, D05, D10, D11],
    bounds: HOME_BOUNDS,
    crossSlice: {
      endpoint: 1e-4,
      pathLengthRatio: 0.03,
      phase: 3,
      note: '沙发在 x≥169 的第一帧出现，绕行时竖向路程按 1/0.78 还原，保留原路程、相位和终点容差。',
    },
    extraObstacles: [SOFA_OBSTACLE],
    deps: [...HOME_DEPS, `${P}scene/entityRegistry.ts`],
  },
  {
    route: {
      id: 'blocked-recover',
      scene: 'home',
      grid: 'layout',
      actor: 'player',
      start: { x: 1106, y: 340 },
      target: { x: 1106, y: 265 },
      facing: 'up',
      recover: { target: { x: 1106, y: 343 }, facing: 'down', idleFrames: 3 },
    },
    title: '被挡放弃后的恢复：撞右餐椅如实报去不了，站 3 帧后再派一程向南 50 单位，真实到达',
    contract: walkContract(),
    durationMs: 4500,
    events: ['start', 'blocked', 'replan', 'unreachable', 'start', 'arrive', 'stop'],
    forbidDuplicates: false,
    assertions: [D03, D04, D05, D10, D11],
    bounds: { minX: 1103, maxX: 1109, minY: TABLE_CONTACT_Y - 0.1, maxY: 345 },
    ...tableDeviation(265),
    crossSlice: EXACT,
    deps: [...HOME_DEPS, `${P}scene/navigation/collision.ts`],
  },
  {
    route: { id: 'bank-walk-east', scene: 'bank', grid: 'bank', actor: 'player', start: { x: 150, y: 300 }, target: { x: 350, y: 300 }, facing: 'right' },
    title: '公共地图：星光银行营业大厅向东 200 单位（真实门禁、柜台 / 长椅碰撞体）',
    contract: walkContract(),
    durationMs: 4000,
    events: ['start', 'turn:down', 'arrive', 'stop'],
    assertions: [D03, D04, D05, D10, D11],
    bounds: BANK_BOUNDS,
    crossSlice: EXACT,
    deps: BANK_DEPS,
  },
  {
    route: {
      id: 'bank-follow',
      scene: 'bank',
      grid: 'bank',
      actor: 'pet',
      start: { x: 150, y: 310 },
      target: { x: 466, y: 310 },
      facing: 'right',
      follow: { ownerStart: { x: 300, y: 300 }, ownerTarget: { x: 500, y: 300 }, ownerFacing: 'right', petStart: { x: 150, y: 310 }, petFacing: 'right', speed: CONTRACT.petFollow, distance: 34, settle: 12, petKind: 'cat' },
    },
    title: '小伙伴跟随：主人从 (300,300) 走到 (500,300)，小伙伴从 150 单位后追上来，停在主人斜后方就位',
    contract: { value: CONTRACT.petFollow, unit: UNIT, source: SRC_PET, basis: GROUND },
    durationMs: 6000,
    events: ['start', 'follow_settle'],
    // 小伙伴追主人时走走停停（每 200ms 重规划、到了当时的跟随点就等下一次）：start 会多次
    forbidDuplicates: false,
    assertions: [D03, D04, D10, D11],
    maxDeviation: 12,
    deviationNote: 'PetFollower 离目标 ≤ settle(12) 就停、不走到目标点，主人还在走时目标也在挪：计划（走到当时的跟随点）和实际的最大差就是就位半径',
    bounds: BANK_BOUNDS,
    crossSlice: {
      endpoint: 12,
      pathLengthRatio: 0.05,
      phase: 1.5,
      note: '小伙伴每 200 ms 重规划、就位（离目标 ≤ 12）在帧首判定：粗帧下多走不到一帧才判，终点相差不到就位半径（实测 ≤ 9）；路程相差 ≤ 5%、相位 ≤ 1.2',
    },
    deps: [...BANK_DEPS, `${P}actor/petAi.ts`],
  },
];

/** 巡航 case 只采出发后的 16 个整帧（最短的非循环采样数）：250 ms 的帧也没有到达帧 */
export const CRUISE_FRAMES = 16;

function caseParameters(def: WorldTraceRouteDef, slice: number, role: 'full' | 'cruise'): Record<string, unknown> {
  const sceneObstacles = def.route.scene === 'home' ? HOME_OBSTACLES : BANK_OBSTACLES;
  const isPet = def.route.actor === 'pet';
  return {
    route: def.route,
    frameSliceMs: slice,
    sliceRole: role,
    speedContract: def.contract,
    perspectiveYScale: CONTRACT.perspectiveYScale,
    obstacles: [...sceneObstacles, ...(def.extraObstacles ?? [])],
    bounds: def.bounds,
    // 一帧最多走合同速度 × 帧长（小跑 184 × 250 ms = 46）：再多就是瞬移
    maxStepDist: Math.ceil((def.contract.value * slice * 1.1) / 1000 + 0.5),
    ...(def.maxDeviation !== undefined ? { maxDeviation: def.maxDeviation, deviationNote: def.deviationNote } : {}),
    expectedEvents: role === 'cruise' ? ['start'] : def.events,
    ...(def.forbidDuplicates === false ? { forbidDuplicates: false } : {}),
    maxPenetration: 0.1,
    ...(isPet ? {} : { supportFootAnchorIds: ['foot_a', 'foot_b'], maxDrift: 1 }),
    maxSpeedErrorRatio: 0.15,
    stoppedMaxSpeed: 0,
    crossSlice: def.crossSlice,
  };
}

function makeCase(def: WorldTraceRouteDef, routeIndex: number, slice: number, sliceIndex: number, role: 'full' | 'cruise'): CaseDef {
  const r = def.route;
  const id = `doc57.trace.${r.id}.${slice}ms${role === 'cruise' ? '.cruise' : ''}`;
  const assertions =
    role === 'cruise'
      ? // 巡航：只有整帧的对照窗口，同一条 D10 规则
        [D10, D03, D04, D11, VISUAL_REVIEW_ASSERTION_ID]
      : [...def.assertions, VISUAL_REVIEW_ASSERTION_ID];
  return {
    id,
    subject: { kind: isPetKind(r) ? 'animal' : 'human', id: isPetKind(r) ? `pet:${r.follow!.petKind}` : 'player', geometryKey: isPetKind(r) ? 'pet-cat-v1' : 'humanoid-v1' },
    actionId: r.id.startsWith('jog-') ? 'jog' : isPetKind(r) ? 'follow' : 'walk',
    view: { id: `${r.scene}-world-1x`, zoom: 1, sceneId: r.scene },
    timeline: {
      kind: 'path',
      minFrames: 16,
      durationMs: role === 'cruise' ? slice * CRUISE_FRAMES : def.durationMs,
      events: role === 'cruise' ? ['start'] : [...def.events],
      sampleMode: 'continuous',
    },
    seed: 57_000 + routeIndex * 10 + sliceIndex,
    adapterId: DOC57_WORLD_TRACE_ADAPTER_ID,
    dependencies: [...def.deps],
    assertionIds: assertions,
    parameters: caseParameters(def, slice, role),
  };
}

function isPetKind(r: WorldTraceRoute): boolean {
  return r.actor === 'pet';
}

/** 全部 case：路线 × 帧长（完整路线）+ 标了 cruise 的路线 × 帧长（巡航） */
export function buildDoc57TraceCases(): CaseDef[] {
  const cases: CaseDef[] = [];
  WORLD_TRACE_ROUTES.forEach((def, routeIndex) => {
    FRAME_SLICES.forEach((slice, sliceIndex) => {
      cases.push(makeCase(def, routeIndex, slice, sliceIndex, 'full'));
      if (def.cruise) cases.push(makeCase(def, routeIndex, slice, sliceIndex, 'cruise'));
    });
  });
  return cases;
}

export const DOC57_TRACES_SCENARIO: ScenarioDef = {
  id: DOC57_TRACES_SCENARIO_ID,
  domain: 'movement',
  dependencies: DOC57_TRACES_DEPENDENCIES,
  cases: buildDoc57TraceCases(),
};
