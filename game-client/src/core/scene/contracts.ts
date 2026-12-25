/**
 * 统一场景运行层（Scene Runtime）核心数据契约（纯逻辑，零 DOM / 存储 / 网络依赖）。
 *
 * 小屋（#/home）与星光超市（#/supermarket）共用此套契约：
 * - SceneDef 描述场景配置（环境、区域、传送门、角色出生点、物品、事件规则、策略 ID）；
 * - SceneEntityRef 统一标识场景内所有实体（内置设施、家具、小物品、角色、货架、商品）；
 * - ActionIntent / TypedActionResult / SceneEvent 统一驱动点击、拖拽、AI 与事件流。
 */
import type { FacingDir } from '../types';
import type { Vec2 } from '../home/roomNav';

export type SceneEntityKind = 'builtin' | 'furniture' | 'item' | 'actor' | 'station' | 'product';

export interface SceneEntityRef {
  readonly sceneId?: string;
  readonly kind: SceneEntityKind;
  readonly id: string;
}

export type PlacementSurface = 'wall' | 'floor' | 'rug' | 'surface' | 'container' | 'hand';

export type ActorKind = 'player' | 'pet' | 'npc';

/** 单一事实来源的角色姿态/占用状态，防止 simulation tick 覆盖坐卧/洗澡绑定 */
export type ActorPosture =
  | 'free'
  | 'approaching'
  | 'acting'
  | 'seated'
  | 'lying'
  | 'bathing'
  | 'exiting';

/**
 * 47 号 §4.1.2：姿态锁定期间主角的视觉排序高度。
 * 房间渲染（画在哪里）与仿真（回答「主角此刻在哪」）共用这一份公式，DOM 只负责展示，不再被反读。
 */
export function seatedVisualSortY(seatKind: 'chair' | 'toilet' | 'bathtub' | 'sink' | 'pool', seatY: number, facing?: FacingDir): number {
  // 浴缸内人物夹在缸体 back (278) 与 front (284) 之间；泳池里的人排在池水前片（garden-pool-front）后面；
  // 朝上的背向沙发人物排在靠背之后（头肩露在上方、靠背遮挡下身），其余椅子/沙发排在家具下沿之前
  if (seatKind === 'chair') return facing === 'up' ? seatY - 2 : seatY + 10;
  return seatKind === 'bathtub' ? 280 : seatKind === 'pool' ? seatY : seatY + 4;
}

export function sleepingVisualSortY(bedBottomY: number): number {
  return bedBottomY + 3;
}

export type RoutePolicy =
  | { readonly kind: 'manual' }
  | { readonly kind: 'stationary'; readonly anchorId: string }
  | { readonly kind: 'fixed'; readonly waypoints: readonly string[]; readonly loop: boolean }
  | { readonly kind: 'wander'; readonly zoneIds: readonly string[]; readonly dwellMs: readonly [number, number] }
  | { readonly kind: 'follow'; readonly actorId: string; readonly distance: number }
  | { readonly kind: 'queue'; readonly queueId: string };

export interface SceneTransform {
  readonly x: number;
  readonly y: number;
  readonly facing?: FacingDir;
  readonly rotation?: number;
  readonly scaleX?: number;
  readonly scaleY?: number;
}

export type CameraAxes = 'x' | 'y' | 'xy' | 'fixed';

/**
 * 场景镜头的世界范围与视口约束（纯数据）：由 core 各场景定义提供、ui/interaction/sceneCamera 做镜头计算。
 * 定义在 core 里，core 的场景定义不再为了这个类型反向依赖 ui/（59 U59-06 教育编排零 DOM 依赖的 import 可达检查）。
 */
export interface CameraWorldBounds {
  readonly worldMinX: number;
  readonly worldMaxX: number;
  readonly worldMinY?: number;
  readonly worldMaxY?: number;
  readonly cameraAxes?: CameraAxes;
  readonly viewH?: number;
  readonly defaultViewW?: number;
  readonly minViewW?: number;
  readonly maxViewW?: number;
  readonly minViewH?: number;
  readonly maxViewH?: number;
}

export interface WorldBounds {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

export interface CameraPose {
  readonly x: number;
  readonly y: number;
  readonly viewW: number;
  readonly viewH: number;
}

export type ZoneDirection = 'left' | 'right' | 'upLeft' | 'upRight' | 'downLeft' | 'downRight';

export type ZoneNeighbors = Partial<Record<ZoneDirection, string>>;

export interface SceneZoneDef {
  readonly id: string;
  readonly en: string;
  readonly zh: string;
  readonly icon: string;
  readonly assetId?: string;
  readonly speechId?: string;
  readonly minX: number;
  readonly maxX: number;
  readonly centerX: number;
  readonly minY?: number;
  readonly maxY?: number;
  readonly centerY?: number;
  readonly focusAnchor?: Vec2;
  readonly neighbors?: ZoneNeighbors;
  readonly floorPattern?: FloorPatternId;
}

export type FloorPatternId = 'wood-staggered' | 'tile-grid' | 'legacy-lines';

export interface PortalDef {
  readonly id: string;
  readonly sceneId?: string;
  readonly targetScene: string;
  readonly targetPortalId?: string;
  readonly wallAnchor: Vec2;
  readonly approachAnchor: Vec2;
  readonly thresholdAnchor: Vec2;
  readonly returnAnchor?: Vec2;
  readonly facing?: FacingDir;
  readonly en: string;
  readonly zh: string;
}

export interface ActorDef {
  readonly id: string;
  readonly kind: ActorKind;
  readonly appearanceRef: string;
  readonly locomotion: {
    readonly walkSpeed: number;
    readonly jogSpeed: number;
    readonly radius: number;
    readonly facing: 'four';
  };
  readonly actionIds: readonly string[];
  readonly nounSpeechId?: string;
  readonly dialogueGroups: readonly string[];
  readonly soundGroups: readonly string[];
}

export interface ActorSpawnDef {
  readonly instanceId: string;
  readonly actorDefId: string;
  readonly spawnAnchorId: string;
  readonly route: RoutePolicy;
  readonly role?: string;
}

export interface ObjectSpawnDef {
  readonly instanceId: string;
  readonly objectDefId: string;
  readonly transform: SceneTransform;
  readonly stateRef?: string;
}

/**
 * 50 号 §9：这张地图看不看得到天——天气层、地面材质、动物避雨都读这一份数据，不按场景名写死。
 * indoor = 真实室内（超市、银行、公交公司），不下雨雪；outdoor = 整张都在户外（小镇）；mixed = 有一部分在户外（小屋的院子）。
 */
export type SceneExposure = 'indoor' | 'outdoor' | 'mixed';

export interface SceneExposureDef {
  readonly exposure: SceneExposure;
  /** mixed 地图里在户外的范围（世界坐标矩形，含边界）；indoor / outdoor 必须为空 */
  readonly outdoorRects?: readonly WorldBounds[];
}

export interface EnvironmentDef extends SceneExposureDef {
  readonly worldMinX: number;
  readonly worldMaxX: number;
  readonly worldMinY?: number;
  readonly worldMaxY?: number;
  readonly worldHeight: number;
  readonly wallHeight: number;
  readonly floorMinY: number;
  readonly floorMaxY: number;
  readonly cellSize: number;
  readonly cameraAxes?: CameraAxes;
}

export interface SceneEventRule {
  readonly id: string;
  readonly on: SceneEventType;
  readonly cooldownMs?: number;
  readonly targetId?: string;
  readonly actorId?: string;
}

export interface SceneDef {
  readonly id: string;
  readonly environment: EnvironmentDef;
  readonly zones: readonly SceneZoneDef[];
  readonly portals: readonly PortalDef[];
  readonly actors: readonly ActorSpawnDef[];
  readonly objects: readonly ObjectSpawnDef[];
  readonly eventRules: readonly SceneEventRule[];
  readonly policyId: string;
}

export interface ActionIntent {
  readonly actorId: string;
  readonly actionId: string;
  readonly target: SceneEntityRef;
  readonly params?: Readonly<Record<string, unknown>>;
}

export type ActionFailureReason =
  | 'unreachable'
  | 'invalid'
  | 'busy'
  | 'cancelled'
  | 'insufficient'
  | 'conflict'
  | 'already_committed'
  | 'full'
  | 'locked';

export type TypedActionResult<T = void> =
  | { readonly ok: true; readonly data?: T }
  | {
      readonly ok: false;
      readonly reason: ActionFailureReason;
      readonly messageEn?: string;
      readonly messageZh?: string;
    };

export type SceneEventType =
  | 'actor.arrived'
  | 'action.started'
  | 'action.completed'
  | 'action.cancelled'
  | 'action.failed'
  | 'item.picked'
  | 'item.placed'
  | 'item.transferred'
  | 'actor.greeted'
  | 'portal.entered'
  | 'cart.changed'
  | 'checkout.requested'
  | 'checkout.committed'
  | 'npc.order.requested'
  | 'npc.order.fulfilled'
  | 'scene.entered'
  | 'scene.exited';

export interface SceneEvent {
  readonly sceneId: string;
  readonly sessionId: string;
  readonly token: number;
  readonly type: SceneEventType;
  readonly actorId?: string;
  readonly target?: SceneEntityRef;
  readonly detail?: Readonly<Record<string, unknown>>;
}

export type SceneEventListener = (ev: SceneEvent) => void;

export function entityRefKey(ref: Pick<SceneEntityRef, 'kind' | 'id' | 'sceneId'>): string {
  return ref.sceneId ? `${ref.sceneId}:${ref.kind}:${ref.id}` : `${ref.kind}:${ref.id}`;
}

export function sameEntityRef(
  a: Pick<SceneEntityRef, 'kind' | 'id' | 'sceneId'> | null | undefined,
  b: Pick<SceneEntityRef, 'kind' | 'id' | 'sceneId'> | null | undefined,
): boolean {
  if (!a || !b) return false;
  return a.kind === b.kind && a.id === b.id && (a.sceneId ?? '') === (b.sceneId ?? '');
}
