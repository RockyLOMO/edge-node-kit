/**
 * 场景里的居民投影层（SceneNpcLayer）：把 WorldNpcService 里「此刻在这张地图上的人」同步成
 * SceneRenderer 的稳定实体节点，并提供统一的点击、走近、问候、让路逻辑。
 *
 * 小镇、超市、银行各建一层，场景不再各自维护居民实例：
 * - 每帧只提交位置 / 朝向 / 姿态 / 不透明度，外观只在换装、持物、坐姿、招手时重画；
 * - 居民从别的地图过来时在到达锚点淡入，离开时在门口淡出，不会凭空出现 / 消失；
 * - 人与人之间不做硬碰撞：迎面走近时短暂停让（≤1.5 秒）再错身，绝不把别人堵死；
 * - 点正在走动的居民且在招手距离内，对方立刻停下、转身、招手等玩家（8 秒超时）；
 * - 显示位置就是运行服务给出的实际位置：落座、座位被占改站 fallback、门口让位都在服务里用真实锚点完成，
 *   这里不再加任何只影响显示的偏移（43 号 R08）。
 *
 * 57 号 R2：这一层还是角色姿态快照（actorPoseSnapshot）的家——玩家 / 居民 / 宠物 / 动物共用的纯函数，
 * 把真实脚点、sortY、朝向、翻转、画面比例、包围盒和这一帧真实走过的 trace 算成一份 ActorPoseSnapshot，
 * 交给 SceneRenderer.addActor / updateActor；六个场景不再各自手拼同一套投影。居民投影自己先用上它。
 */
import type { Content } from '../../../core/content';
import type { FacingDir } from '../../../core/types';
import type { NavGrid, Vec2 } from '../../../core/home/roomNav';
import type { MotionCollisionContext } from '../../../core/scene/movement/actorMovement';
import { canOccupy, sweepQueryBounds } from '../../../core/scene/navigation/collision';
import { entityStandPoints, planApproachPath } from '../../../core/scene/navigation/spatialAnchors';
import type { NpcActivityId } from '../../../core/scene/actor/npcSchedules';
import { seatedVisualSortY } from '../../../core/scene/contracts';
import type { SeatedKind } from '../../../core/scene/interaction/seatTypes';
import type { NpcPlacement, NpcTimeline } from '../../../core/scene/actor/npcRuntime';
import type { OutdoorPresentation } from '../../../core/scene/actor/outdoorPresentation';
import { humanPresetLook, residentLook, type HumanPresetLook } from '../../../core/actor/humanLooks';
import type { ActorGaitState, FootprintLayer } from '../movement/footprintLayer';
import type { SceneRenderStatsCollector } from '../rendering/renderDiagnostics';
import type { ActorPoseSnapshot, SceneRenderer, WorldBoundingBox } from '../rendering/sceneRenderer';
import {
  actorScaleOf,
  actorSubparts,
  actorWorldBounds,
  updateHumanArt,
  createHumanActorNode,
  humanActorArtKey,
  outdoorActorArt,
  type ActorArtKind,
  type HumanActorArt,
  type WorldActorNode,
} from './worldActorNode';
import { localDaySeconds, worldClock } from '../../../core/scene/clock/worldClock';
import { isParticipantId, parseVisitorId, RESIDENT_IDS, worldNpcs } from './worldNpcs';
import { expandClerkCargoSkus, marketNpcContactGesture } from '../../../core/scene/supermarket/marketNpcWork';

// ───────────────────── 57 号 R2：角色姿态快照（纯函数，玩家 / 居民 / 宠物 / 动物共用） ─────────────────────

/** 没走路的那一帧共用的空 trace（引用同一个数组，不每帧新建） */
const NO_TRACE: readonly Vec2[] = [];

/** 居民节点的裁剪包围盒（相对脚点）：沿用居民层一直用的保守值，比美术画布略大，头顶饰物出入屏时不闪 */
const NPC_ACTOR_BOUNDS: WorldBoundingBox = { offsetX: -40, offsetY: -120, width: 80, height: 126 };

export interface ActorPoseInput {
  readonly id: string;
  /** human = 320×400 画布 × 0.265；pet = 100×100 画布 × 0.54（决定默认比例和包围盒）；默认 human */
  readonly kind?: ActorArtKind;
  /** 真实脚点（世界坐标；人物 / 宠物 motion.x / motion.y） */
  readonly x: number;
  readonly y: number;
  /** 此刻朝向（walking 时用它） */
  readonly facing: FacingDir;
  readonly walking: boolean;
  readonly jogging?: boolean;
  readonly skipping?: boolean;
  /** 姿态锁（坐 / 卧 / 浴 / 离场）：锁住时保留传入朝向（座位朝向，如背向沙发朝上、餐椅朝左右）、不做步态，渲染器不覆盖位置和朝向 */
  readonly poseLocked?: boolean;
  /** 不在走时的朝向（宠物 / 动物停下回到正面）；省略 = 停下也保持 facing */
  readonly idleFacing?: FacingDir;
  /** 正面朝下时保持的镜像（小屋做过「面向小伙伴」手势后正面可以保持翻转） */
  readonly downFlip?: 1 | -1;
  /** 排序脚点覆盖（坐到椅子上 +4 之类）；默认 = 真实脚点 y */
  readonly sortY?: number;
  /** 画面抬高量（宠物趴在床 / 桌面上）：画面 y = 脚点 y − liftY，排序仍按 sortY */
  readonly liftY?: number;
  readonly gait?: ActorGaitState | null;
  /** 这一帧真实经过的路径点（motion.trace）；省略 = 空数组 */
  readonly trace?: readonly Vec2[];
  /** 覆盖默认画面比例 */
  readonly scale?: number;
  /** 覆盖默认包围盒 */
  readonly bounds?: WorldBoundingBox;
}

/**
 * 唯一的角色姿态快照构建：六个场景的主角 / 跟随宠物 / 公园动物、居民层、公交公司职员都从这里出。
 * 规则（和之前六个场景手拼的结果逐项一致）：
 * - 脚点就是 motion 的位置，sortY 默认等于脚点 y；
 * - 朝左才左右翻转；姿态锁时保留传入朝向（由场景显式给出座位朝向）、步态为 null；
 * - 不在走时朝 idleFacing（宠物停下回正面），走动时朝 facing；
 * - 包围盒 = 美术画布 × 画面比例（worldActorNode 的唯一一份尺寸），不是碰撞占地。
 */
export function actorPoseSnapshot(input: ActorPoseInput): ActorPoseSnapshot {
  const locked = input.poseLocked === true;
  const facing: FacingDir = locked || input.walking ? input.facing : (input.idleFacing ?? input.facing);
  const flipX: 1 | -1 = facing === 'left' ? -1 : facing === 'down' && input.downFlip !== undefined ? input.downFlip : 1;
  const scale = input.scale ?? actorScaleOf(input.kind ?? 'human');
  return {
    id: input.id,
    x: input.x,
    y: input.y - (input.liftY ?? 0),
    sortY: input.sortY ?? input.y,
    facing,
    flipX,
    walking: input.walking,
    poseLocked: locked,
    gait: locked ? null : (input.gait ?? null),
    trace: input.trace ?? NO_TRACE,
    scale,
    bounds: input.bounds ?? actorWorldBounds(input.kind ?? 'human', scale),
    ...(input.jogging !== undefined ? { jogging: input.jogging } : {}),
    ...(input.skipping !== undefined ? { skipping: input.skipping } : {}),
  };
}

/** 点移动中的居民时，多远以内对方会停下来招手（世界单位） */
export const HAIL_RANGE = 320;
/** 招手等待：玩家取消或走开时居民多久后恢复日程（毫秒） */
export const HAIL_WAIT_MS = 8000;
/** 迎面让路的触发距离与最长停让 */
const YIELD_DISTANCE = 28;
const YIELD_MAX_MS = 1500;

/**
 * 迎面停让闸门：同一个人（玩家或别的居民）最多只让 1.5 秒，让够就错身走过去。
 * 玩家站着不动时居民不会一直等下去，后面的人也不会被堵成一串。
 */
export class YieldGate {
  forget(id: string): void { this.held.delete(id); }
  clear(): void { this.held.clear(); }
  private readonly held = new Map<string, { blocker: string; untilMs: number }>();

  /** blocker = 正挡在行进方向前方的人（null = 前面没人）；返回此刻该不该停下让一下 */
  shouldYield(id: string, blocker: string | null, nowMs: number): boolean {
    const held = this.held.get(id);
    if (!blocker) {
      this.held.delete(id);
      return false;
    }
    // 同一个人已经让够时间：直接错身
    if (held && held.blocker === blocker && held.untilMs <= nowMs) return false;
    // 第一次遇到，或者换了挡路的人：重新计时
    this.held.set(id, { blocker, untilMs: nowMs + YIELD_MAX_MS });
    return true;
  }
}

/** 走到居民身边时站的位置离对方多远 */
export const GREET_DISTANCE = 46;
export const GREET_REACH = GREET_DISTANCE + 18;

export const ACTIVITY_LABEL: Readonly<Record<NpcActivityId | 'walk' | 'offstage', { en: string; zh: string }>> = {
  greet: { en: 'Saying hello', zh: '在打招呼' },
  observe: { en: 'Looking around', zh: '正在观看' },
  sit: { en: 'Resting on a bench', zh: '长椅休息' },
  rest: { en: 'Taking a break', zh: '休息中' },
  work: { en: 'At work', zh: '在上班' },
  garden_care: { en: 'Caring for flowers', zh: '在护理花草' },
  clean: { en: 'Tidying up', zh: '在整理' },
  patrol: { en: 'On patrol', zh: '在巡查' },
  browse: { en: 'Shopping', zh: '在选购' },
  queue: { en: 'Waiting in line', zh: '在排队' },
  serve: { en: 'At the counter', zh: '在办业务' },
  stock: { en: 'Restocking shelves', zh: '在补货' },
  food_service: { en: 'At the dining corner', zh: '在餐饮区服务' },
  wait: { en: 'Waiting at the door', zh: '在门口等候' },
  leave: { en: 'On the way', zh: '在路上' },
  walk: { en: 'On the way', zh: '在路上' },
  offstage: { en: 'Resting', zh: '休息中' },
};

export interface NpcView {
  readonly id: string;
  readonly kind: 'resident' | 'visitor';
  /** 渲染预设：npc:<居民 ID> 或匿名预设 */
  readonly presetId: string;
  readonly nameEn: string;
  readonly nameZh: string;
  readonly titleEn: string;
  readonly titleZh: string;
  readonly x: number;
  readonly y: number;
  readonly facing: FacingDir;
  readonly activity: NpcActivityId | 'walk';
  readonly walking: boolean;
  readonly seated: boolean;
  readonly placement: NpcPlacement;
  /** 时间线（尚未编译好时为 null） */
  readonly timeline: NpcTimeline | null;
}

interface Tracked {
  node: WorldActorNode;
  view: NpcView;
  artKey: string;
  /** 上次写进节点的场景专属属性（attrsFor）：借调 / 工单状态变了要同步增删，不只认建节点那一刻 */
  attrs: Readonly<Record<string, string>>;
}

interface NpcSeatContact {
  readonly kind: SeatedKind;
  readonly facing: FacingDir;
  /** Deliberate seated action, separate from optional street greetings. */
  readonly gesture?: HumanActorArt['gesture'];
}

interface SeatAccess {
  readonly collision: MotionCollisionContext;
  readonly grid: () => NavGrid;
  readonly instanceOf: (seat: NonNullable<NpcPlacement['seat']>) => string | undefined;
}

/** The same walk-up for a conversation or a handoff. A seated person's neighbour is not a stand. */
export function residentApproachPoint(
  view: Pick<NpcView, 'x' | 'y' | 'placement'>, from: Vec2, access?: SeatAccess,
): Vec2 | null {
  const seat = view.placement.seat;
  if (!seat) return { x: view.x + (from.x < view.x ? -1 : 1) * GREET_DISTANCE, y: view.y + 6 };
  if (!access || access.collision.mapId !== view.placement.mapId) return null;
  const instanceId = access.instanceOf(seat);
  if (!instanceId) return null;
  const grid = access.grid();
  const { registry, mapId, footprint, actorId, ignoreInstanceIds, segmentAllowed } = access.collision;
  const ignore = new Set(ignoreInstanceIds);
  if (actorId) ignore.add(actorId);
  const stands = entityStandPoints(registry, mapId, { grid, instanceIds: [instanceId], kinds: ['approach'] })
    .filter(p => Math.hypot(p.x - view.x, p.y - view.y) <= GREET_REACH
      && canOccupy(p, footprint, registry.queryMapColliders(mapId,
        sweepQueryBounds(p, { x: 0, y: 0 }, footprint), { includeDynamic: true }), ignore));
  const route = planApproachPath(grid, from, stands, { maxEndpointDrift: 0, reachTolerance: 6, segmentAllowed });
  return route.status === 'path_found' || route.status === 'already_in_range' ? stands[route.anchorIndex] : null;
}

export interface SceneNpcLayerOptions {
  readonly actorProfile?: import('../../../core/scene/actor/indoorActorProfile').IndoorActorProfile;
  readonly renderer: SceneRenderer;
  readonly mapId: string;
  readonly content: Content;
  readonly diagnostics?: SceneRenderStatsCollector;
  /** 玩家当前位置（招手朝向、让路判断用） */
  readonly playerPos: () => Vec2;
  readonly playerRoute?: () => readonly Vec2[];
  /** Restrict visibility and hit testing by world position while keeping the NPC simulation active. */
  readonly visibleInScene?: (point: Vec2) => boolean;
  readonly motionOn?: () => boolean;
  /** 49 号 §5：居民的步态快照（场景按同一个 key 给脚印采样时传进来，居民和主角用同一套人类步态） */
  readonly footsteps?: {
    layer: () => FootprintLayer | null;
    visible: (x: number, y: number) => boolean;
    distant?: (x: number, y: number) => boolean;
    surface?: (x: number, y: number) => Parameters<FootprintLayer['track']>[0]['surface'];
    snow?: () => boolean;
  };
  /** 52 号 R02：实名居民的实时有效外观解析器（接入当前角色存档美容覆盖与午夜妆容过期） */
  readonly resolveResidentLook?: (npcId: string, nowMs: number) => HumanPresetLook | null;
  /** Brief non-blocking social gestures never override work, a carried item, sitting or a real hail. */
  readonly gestureFor?: (id: string) => HumanActorArt['gesture'];
  /** A stationary task may face the work surface or the audience. Movement and social actions take priority. */
  readonly idleFacingFor?: (id: string) => FacingDir | undefined;
  readonly handItemsFor?: (id: string) => HumanActorArt['handItems'];
  readonly outdoorFor?: (id:string, placement:NpcPlacement) => OutdoorPresentation | undefined;
  /** 写在实体根节点上的场景专属属性（银行 / 超市沿用历史 data-* 钩子） */
  readonly attrsFor?: (npcId: string, kind: 'resident' | 'visitor') => Readonly<Record<string, string>>;
  /** 座位是不是被别人（通常是坐着的玩家）占了：占了的人改站到 fallback 点 */
  readonly seatTaken?: (benchId: string, seat: 1 | 2, npcId: string) => boolean;
  /** A physical seat locks the pose to the furniture even during a conversation. */
  readonly seatContact?: (seat: NonNullable<NpcPlacement['seat']>, id: string) => NpcSeatContact | undefined;
  readonly seatAccess?: SeatAccess;
  readonly onTap: (npcId: string) => void;
}

export class SceneNpcLayer {
  private readonly tracked = new Map<string, Tracked>();
  private readonly opts: SceneNpcLayerOptions;
  private readonly yieldGate = new YieldGate();
  /** 上一次让运行服务推进的时刻（57 号 R2：同一帧只推进一次） */
  private lastServiceFrameMs: number | null = null;
  private disposed = false;

  constructor(opts: SceneNpcLayerOptions) {
    this.opts = opts;
  }

  get size(): number {
    return this.tracked.size;
  }

  viewOf(id: string): NpcView | undefined {
    return this.tracked.get(id)?.view;
  }

  /** 当前地图上在场的全部居民 / 访客（脚印采样等公共效果按这个列表逐个处理） */
  views(): NpcView[] {
    return [...this.tracked.values()].map((t) => t.view);
  }

  /** 离某世界点最近的居民（热区以外的容差拾取，给拖动 / 面板定位用） */
  nearest(x: number, y: number, maxDist = 64): NpcView | undefined {
    let best: NpcView | undefined;
    let bestD = maxDist;
    for (const { view } of this.tracked.values()) {
      const d = Math.hypot(view.x - x, view.y - 32 - y);
      if (d < bestD) {
        bestD = d;
        best = view;
      }
    }
    return best;
  }

  /** 每帧同步：进出地图的居民增删节点，在场的居民只提交变化 */
  sync(nowMs: number, dtMs: number): void {
    if (this.disposed) return;
    const { mapId } = this.opts;
    // 座位被玩家占了、门口被玩家站着：都由运行服务用真实锚点处理，投影层只负责告诉它玩家在哪
    worldNpcs.setSeatTakenProvider(this.opts.seatTaken ?? (() => false));
    // 57 号 R2：同一渲染帧只推进一次运行服务（含同帧 onTick + onCommit 重复 sync）；
    // 68 号固定世界时间时 nowMs 不变，改按浏览器帧时间戳推进，居民不停步；非浏览器环境回退到 nowMs。
    const timelineTime = typeof document !== 'undefined' ? document.timeline?.currentTime : undefined;
    const frameKey = typeof timelineTime === 'number' ? timelineTime : nowMs;
    if (frameKey !== this.lastServiceFrameMs) {
      this.lastServiceFrameMs = frameKey;
      worldNpcs.tick(nowMs, dtMs, { mapId, player: this.opts.playerPos(), playerRoute: this.opts.playerRoute?.() });
    }
    const { renderer } = this.opts;
    const present = new Set<string>();
    const ids = new Set<string>(RESIDENT_IDS);
    for (const id of worldNpcs.visitorsNow(mapId, nowMs)) ids.add(id);
    for (const handle of worldNpcs.activeParticipants(mapId, nowMs)) ids.add(handle.npcId);
    const sampleTime = performance.now();
    for (const id of ids) {
      const placement = worldNpcs.placement(id, nowMs);
      if (!placement || placement.mapId !== mapId || placement.kind === 'offstage') continue;
      present.add(id);
      this.syncOne(id, placement, nowMs, sampleTime);
    }
    for (const id of this.tracked.keys()) {
      if (!present.has(id)) {
        renderer.remove(id, true);
        this.tracked.delete(id);
        this.yieldGate.forget(id);
        this.opts.footsteps?.layer()?.forget(`npc:${id}`);
      }
    }
  }

  private syncOne(id: string, placement: NpcPlacement, nowMs: number, sampleTime: number): void {
    const { renderer, content, mapId } = this.opts;
    const kind: 'resident' | 'visitor' = id.startsWith('visitor:') || isParticipantId(id) ? 'visitor' : 'resident';
    // 位置：就是运行服务给出的实际位置（落座、fallback、门口让位都已在服务里用真实锚点完成）
    const x = placement.x;
    const y = placement.y;
    const visible = this.opts.visibleInScene?.(placement) ?? true;
    // 被叫住或聊天时面向玩家
    const pause = worldNpcs.pauseReason(id);
    const contact = placement.kind === 'act' && placement.seat ? this.opts.seatContact?.(placement.seat, id) : undefined;
    let facing = contact?.facing ?? placement.facing;
    if (!contact && (pause === 'talk' || pause === 'hail')) {
      const p = this.opts.playerPos();
      facing = Math.abs(p.x - x) >= Math.abs(p.y - y) * 0.85 ? (p.x >= x ? 'right' : 'left') : p.y >= y ? 'down' : 'up';
    }
    if (placement.kind === 'act' && !pause && !placement.seat) facing = this.opts.idleFacingFor?.(id) ?? facing;
    const walking = placement.kind === 'walk' && !pause;
    // 49 号 §5：走路不再整身起伏，步态按与脚印相同的相位局部更新腿脚和手臂；
    // 57 号 R2：和主角 / 宠物同一个姿态快照（真实脚点、sortY = 脚点、朝向、翻转、步态），不再手拼投影对象
    const step = this.opts.footsteps;
    const layer = step?.layer();
    const key = `npc:${id}`;
    if (layer && step) layer.track({
      key, kind: 'human_shoe', x, y, moving: walking && !placement.seat, attached: !!placement.seat,
      surface: step.surface?.(x, y) ?? 'indoor_tile', visible: visible && step.visible(x, y), gait: 'walk',
      snow: step.snow?.(), distant: step.distant?.(x, y),
    }, sampleTime);
    // During the sit leg the real feet travel from the stand to the seat. Locking the
    // first frame would leave the drawing at the stand while the resident finishes sitting.
    const seated = contact && placement.leg.kind === 'act';
    const previous = seated ? renderer.getSnapshot(id) : null;
    const pose = actorPoseSnapshot({
      id,
      x,
      y,
      facing,
      walking,
      poseLocked: !!seated && (!previous?.poseLocked ||
        (previous.x === x && previous.y === y && previous.facing === facing)),
      sortY: contact ? seatedVisualSortY(contact.kind, y, facing) : y,
      // 49 号 §5：居民的步态快照（场景按同一个 key 给脚印采样时传进来，居民和主角用同一套人类步态）
      gait: contact ? null : layer?.gaitOf(key) ?? null,
      scale: this.opts.actorProfile?.human.scale,
      bounds: this.opts.actorProfile ? actorWorldBounds('human', undefined, this.opts.actorProfile) : NPC_ACTOR_BOUNDS,
    });
    let tracked = this.tracked.get(id);
    if (!tracked) {
      const meta = this.describe(id, kind);
      if (!meta) return;
      const art = this.artOf(id, kind, placement, nowMs, contact);
      const extraAttrs = this.opts.attrsFor?.(id, kind) ?? {};
      const node = createHumanActorNode(content, art, {
        content,
        cls: `room-character world-npc${kind === 'visitor' ? ' is-visitor' : ''}`,
        hit: { x: -36, y: -104, width: 72, height: 120 },
        attrs: {
          'data-npc': id,
          'data-npc-id': id,
          'data-npc-kind': kind,
          'data-npc-preset': meta.presetId,
          'data-map-id': mapId,
          role: 'button',
          tabindex: '0',
          'aria-label': `${meta.nameEn} ${meta.nameZh}`,
          ...extraAttrs,
        },
        assetKey: `npc.${id}`,
        profile: this.opts.actorProfile,
      });
      node.root.addEventListener('click', (e: Event) => {
        e.stopPropagation();
        this.opts.onTap(id);
      });
      node.root.addEventListener('keydown', (e: Event) => {
        if ((e as KeyboardEvent).key === 'Enter' || (e as KeyboardEvent).key === ' ') {
          e.preventDefault();
          this.opts.onTap(id);
        }
      });
      tracked = { node, artKey: humanActorArtKey(art, this.opts.actorProfile), view: this.viewOfPlacement(id, kind, placement, meta), attrs: { ...extraAttrs } };
      this.tracked.set(id, tracked);
      renderer.addActor(pose, { assetId: `npc.${id}`, subparts: actorSubparts(node), visible });
    }
    // 场景专属属性随状态变化（例如超市里「是不是工单顾客」由租约决定）：节点建好以后也要增删同步，
    // 否则顾客先按日程进过场、再被新一单借走时节点上一直缺 data-market-work-customer
    if (this.opts.attrsFor) {
      const next = this.opts.attrsFor(id, kind);
      let attrsChanged = false;
      for (const key of Object.keys(tracked.attrs)) {
        if (!(key in next)) {
          tracked.node.root.removeAttribute(key);
          attrsChanged = true;
        }
      }
      for (const [key, value] of Object.entries(next)) {
        if (tracked.attrs[key] !== value) {
          tracked.node.root.setAttribute(key, value);
          attrsChanged = true;
        }
      }
      if (attrsChanged) tracked.attrs = { ...next };
    }
    const phase = worldNpcs.marketContactOf(id)?.phase ?? '';
    const currentPhase = tracked.node.root.getAttribute('data-market-contact-phase') ?? '';
    if (phase !== currentPhase) {
      if (phase) tracked.node.root.setAttribute('data-market-contact-phase', phase);
      else tracked.node.root.removeAttribute('data-market-contact-phase');
    }
    // 外观：在班穿制服；落座换坐姿；被叫住时正面招手
    const art = this.artOf(id, kind, placement, nowMs, contact);
    const artKey = humanActorArtKey(art, this.opts.actorProfile);
    if (artKey !== tracked.artKey) {
      tracked.artKey = artKey;
      updateHumanArt(renderer, id, content, art, artKey);
    }
    tracked.node.root.classList.toggle('is-seated', Boolean(placement.seat));
    tracked.node.root.classList.toggle('is-waving', pause === 'hail');

    tracked.view = this.viewOfPlacement(id, kind, placement, tracked.view, facing);
    const activity = placement.activity ?? placement.kind;
    if (tracked.node.root.dataset.activity !== activity) tracked.node.root.dataset.activity = activity;
    renderer.updateActor(pose, visible);
    if (placement.kind === 'fade') tracked.node.root.style.opacity = placement.alpha.toFixed(2);
    else if (tracked.node.root.style.opacity) tracked.node.root.style.opacity = '';

    // 迎面让路：只对正在走、且没被更高优先级原因叫住的人生效
    if (walking && this.yieldGate.shouldYield(id, this.blockerInFront(id, x, y, facing), sampleTime)) {
      worldNpcs.pause(id, 'yield', nowMs + YIELD_MAX_MS, nowMs);
    }
  }


  private describe(id: string, kind: 'resident' | 'visitor'): { nameEn: string; nameZh: string; titleEn: string; titleZh: string; presetId: string } | null {
    if (kind === 'resident') {
      const look = residentLook(this.opts.content, id);
      if (!look) return null;
      const def = this.opts.content.npcs.get(id);
      return { nameEn: def?.en ?? look.nameEn, nameZh: def?.name ?? look.nameZh, titleEn: def?.titleEn ?? '', titleZh: def?.titleZh ?? '', presetId: `npc:${id}` };
    }
    if (isParticipantId(id)) {
      const handle = worldNpcs.activeParticipants(undefined, worldClock.now()).find((h) => h.npcId === id);
      if (!handle) return null;
      const presetId = handle.appearancePresetId ?? '';
      const preset = presetId ? humanPresetLook(this.opts.content, presetId) : null;
      return { nameEn: preset?.nameEn ?? 'Visitor', nameZh: preset?.nameZh ?? '来客', titleEn: 'Visitor', titleZh: '来客', presetId };
    }
    const parsed = parseVisitorId(id);
    const template = parsed ? worldNpcs.visitorTemplateOf(parsed.mapId) : undefined;
    const presetId = template && parsed ? template.presets[Math.floor(parsed.minute / template.interval) % template.presets.length] : '';
    const preset = presetId ? humanPresetLook(this.opts.content, presetId) : null;
    if (!preset) return null;
    return {
      nameEn: preset.nameEn || 'Visitor',
      nameZh: preset.nameZh || '游客',
      titleEn: 'Visitor', titleZh: '游客', presetId,
    };
  }

  /** 此刻的造型：匿名来客用预设；实名居民优先走 resolveResidentLook 消费美容院覆盖，在班加制服 */
  private artOf(id: string, kind: 'resident' | 'visitor', placement: NpcPlacement, nowMs: number, seat?: NpcSeatContact): HumanActorArt {
    const meta = this.describe(id, kind);
    const timeline = worldNpcs.timelineOf(id);
    const look =
      kind === 'resident' && this.opts.resolveResidentLook
        ? this.opts.resolveResidentLook(id, nowMs)
        : meta
          ? humanPresetLook(this.opts.content, meta.presetId)
          : null;
    const seconds = localDaySeconds(nowMs).seconds;
    const duty = timeline?.schedule.duty;
    const onDuty = Boolean(duty && timeline && duty.mapId === this.opts.mapId && seconds >= duty.from * 60 && seconds < duty.to * 60);
    const pause = worldNpcs.pauseReason(id);
    const contact = worldNpcs.marketContactOf(id);
    // 购物车与补货车分别投影当前角色的实际持有状态，持车时双手用于推车。
    const pushingInCart = worldNpcs.marketStaffCartPushingIn(id);
    const prop = worldNpcs.marketTrolleyHeldBy(id) ? 'trolley'
      : (worldNpcs.marketVisitorHasCart(id) && !pushingInCart) ? 'cart'
        : undefined;
    const cargo = worldNpcs.marketClerkCargoOf(id);
    const cargoSkus = expandClerkCargoSkus(cargo, 6);
    const carryingCargo = cargoSkus.length > 0;
    const workGesture = id === 'leo' ? 'scan' as const : undefined;
    const baseGesture = marketNpcContactGesture(contact, carryingCargo, Boolean(prop), this.opts.motionOn?.() !== false, workGesture);
    const handItems = !onDuty && !prop && !carryingCargo && !placement.seat && !baseGesture && pause !== 'hail'
      ? this.opts.handItemsFor?.(id) : undefined;
    const greeting = !onDuty && !pause && !prop && !carryingCargo && !handItems && !(placement.kind === 'act' && placement.seat)
      ? this.opts.gestureFor?.(id) : undefined;
    const seatedAction = !pause && !prop && !carryingCargo && this.opts.motionOn?.() !== false ? seat?.gesture : undefined;
    const gesture = pause === 'hail' && !prop ? 'wave' as const : (baseGesture as HumanActorArt['gesture'] | undefined) ?? seatedAction ?? greeting;
    const art: HumanActorArt = {
      look: look?.look ?? null,
      bodyProfile: look?.bodyProfile,
      uniform: onDuty ? look?.uniform : undefined,
      prop,
      ...(carryingCargo ? { cargoSkus } : {}),
      ...(handItems ? { handItems } : {}),
      seated: placement.kind === 'act' && Boolean(placement.seat),
      seatedFacing: seat?.facing,
      seatContact: !!seat,
      ...(gesture ? { gesture, directionalGesture: gesture !== 'wave' } : {}),
    };
    return onDuty ? art : outdoorActorArt(art,this.opts.outdoorFor?.(id,placement));
  }

  private viewOfPlacement(id: string, kind: 'resident' | 'visitor', placement: NpcPlacement, prev: NpcView | { nameEn: string; nameZh: string; titleEn: string; titleZh: string; presetId: string }, facing = placement.facing): NpcView {
    return {
      id,
      kind,
      presetId: prev.presetId,
      nameEn: prev.nameEn,
      nameZh: prev.nameZh,
      titleEn: prev.titleEn,
      titleZh: prev.titleZh,
      x: placement.x,
      y: placement.y,
      facing,
      activity: placement.kind === 'walk' || placement.kind === 'fade' ? 'walk' : placement.activity ?? 'walk',
      walking: placement.kind === 'walk',
      seated: placement.kind === 'act' && Boolean(placement.seat),
      placement,
      timeline: worldNpcs.timelineOf(id),
    };
  }

  /** 迎面有人（玩家或别的居民）且对方在行进方向的前方扇区里：返回挡路者的标识 */
  private blockerInFront(id: string, x: number, y: number, facing: FacingDir): string | null {
    const fx = facing === 'left' ? -1 : facing === 'right' ? 1 : 0;
    const fy = facing === 'up' ? -1 : facing === 'down' ? 1 : 0;
    const near = (ox: number, oy: number): boolean => {
      const dx = ox - x;
      const dy = oy - y;
      const d = Math.hypot(dx, dy);
      return d < YIELD_DISTANCE && d > 0.5 && (dx * fx + dy * fy) / d > 0.35;
    };
    const p = this.opts.playerPos();
    if (near(p.x, p.y)) return 'player';
    for (const [other, t] of this.tracked) {
      if (other !== id && t.view.walking && near(t.view.x, t.view.y)) return other;
    }
    return null;
  }

  /**
   * 统一的「走近再互动」：
   * 1. 对方在走且在招手距离内 → 立刻停下、转身招手（8 秒后自动恢复）；
   * 2. 玩家走到对方身旁的合法站位；到不了就温柔提示，不执行后续；
   * 3. 到达后叫住对方（聊天优先级），场景的 onArrive 决定说什么 / 打开什么；
   *    玩家中途取消或走开，对方在招手超时后恢复日程。
   */
  approach(
    npcId: string,
    hooks: {
      walkTo: (target: Vec2, onArrive: () => void, onCancel: () => void) => 'already_in_range' | 'walking' | 'blocked' | 'unreachable';
      onArrive: (view: NpcView) => void;
      onUnreachable?: (view: NpcView) => void;
    },
  ): void {
    const view = this.viewOf(npcId);
    if (!view) return;
    if (view.walking) {
      const p = this.opts.playerPos();
      if (Math.hypot(view.x - p.x, view.y - p.y) <= HAIL_RANGE) worldNpcs.pause(npcId, 'hail', worldClock.now() + HAIL_WAIT_MS);
    }
    const target = residentApproachPoint(view, this.opts.playerPos(), this.opts.seatAccess);
    if (!target) {
      worldNpcs.resume(npcId, 'hail');
      hooks.onUnreachable?.(view);
      return;
    }
    const status = hooks.walkTo(
      target,
      () => {
        const live = this.viewOf(npcId);
        if (!live) return;
        worldNpcs.pause(npcId, 'talk', worldClock.now() + 7000);
        hooks.onArrive(live);
      },
      () => worldNpcs.resume(npcId, 'hail'),
    );
    if (status === 'unreachable' || status === 'blocked') {
      worldNpcs.resume(npcId, 'hail');
      hooks.onUnreachable?.(view);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const id of this.tracked.keys()) this.opts.renderer.remove(id, true);
    this.tracked.clear();
    this.yieldGate.clear();
  }
}
