/**
 * 统一动态门 / 护栏门控制器与动态碰撞体同步（纯逻辑，零 DOM 依赖）。
 *
 * - 小屋院子斜移门（Home）与超市全部自动门 / 护栏门（Supermarket）共用同一套实现；
 * - 门扇的物理碰撞体积随 openness (0..1) 实时缩放 / 分裂：
 *   - openness <= 0.001：整扇封闭实心凸多边形（支持直门与斜门 slant）；
 *   - 0 < openness < 0.999：对称收缩的两片门扇碰撞体，中间露出与画面一致的真实通行开口；
 *   - openness >= 0.999：清空动态碰撞体；
 * - 写入 EntityGeometryRegistry 的动态障碍层（永不递增 geometryRevision、不进导航细格栅格化）；
 * - 统一防夹判定与关闭后重叠推出（evictOverlappingActor），保证玩家、NPC、宠物绝不会站在关着的门或护栏上。
 */
import type { Vec2 } from '../../home/roomNav';
import {
  createAutoDoorDef,
  createAutoDoorState,
  doorLineX,
  doorLocalFrame,
  doorPassable,
  isApproachingDoor,
  isInsideDoorway,
  nearDoor,
  stepAutoDoor,
  type AutoDoorDef,
  type AutoDoorState,
  type DoorActor,
} from './autoDoor';
import { canOccupy, circleVsShape, resolvePenetration, type ActorFootprint } from '../navigation/collision';
import type { ResolvedCollider } from '../navigation/entityGeometry';
import type { EntityGeometryRegistry } from '../entityRegistry';

export interface DynamicDoorConfig {
  readonly id: string;
  readonly mapId: string;
  /** 'x' = 沿 x 位置立起的竖向门洞（跨 y = spanMin..spanMax）；'y' = 沿 y 位置立起的横向门洞（跨 x = spanMin..spanMax） */
  readonly axis: 'x' | 'y';
  /** 门线中点在 axis 上的坐标 */
  readonly linePos: number;
  readonly spanMin: number;
  readonly spanMax: number;
  /** 门线斜率 dx/dy（axis='x' 时生效；省略 / 0 为直门） */
  readonly slant?: number;
  /** 门扇碰撞厚度（世界单位） */
  readonly thickness?: number;
  /** 'shared' = 许可角色可共同通行（如小屋院门）；'queued' = 单人排队通行（如超市门闸） */
  readonly mode?: 'shared' | 'queued';
  /** queued 模式下哪一方向享有离场优先权 */
  readonly leavingDirection?: -1 | 1;
  /** 哪些角色层会被关着的门挡住 */
  readonly blocks?: readonly string[];
  /** 自动门状态机覆盖参数 */
  readonly autoDoor?: Partial<AutoDoorDef>;
  /** 门扇结构：双开对移（默认）或单扇 */
  readonly leafStyle?: 'bi_parting' | 'single';
  /** queued 模式下接近等待距（世界单位） */
  readonly waitGap?: number;
}

export interface DynamicDoorActor {
  readonly id: string;
  readonly position: Vec2;
  readonly path: readonly Vec2[];
  readonly speed: number;
  readonly radius: number;
  readonly tail?: Vec2;
  /** 推车等前伸距离（世界单位）：只用于提前感应开门，不把停在门外的车头算作门内占用 */
  readonly forwardReach?: number;
  readonly allowed?: (doorId: string, direction: -1 | 1) => boolean;
}

/** 某类角色占门时使用的防夹定义；排队门按角色身位留出净空。 */
export function doorDefForActor(
  def: AutoDoorDef,
  mode: 'shared' | 'queued',
  actorRadius: number,
): AutoDoorDef {
  return {
    ...def,
    clearanceHalfWidth: mode === 'shared' ? def.clearanceHalfWidth : actorRadius + 8,
  };
}

const DEFAULT_WAIT_GAP = 32;
const DEFAULT_THICKNESS = 8;
const HYSTERESIS = 0.001;
const FRONT_LINE_GAP = 0.001;
const OPENNESS_SYNC_STEP = 0.02;

interface ManagedDoor {
  readonly config: DynamicDoorConfig;
  readonly frame: ReturnType<typeof doorLocalFrame>;
  readonly def: AutoDoorDef;
  readonly thickness: number;
  readonly blocks: readonly string[];
  readonly mode: 'shared' | 'queued';
  readonly waitGap: number;
  readonly leafStyle: 'bi_parting' | 'single';
  state: AutoDoorState;
  readonly queue: Map<string, number>;
  owner: string | null;
  ownerDirection: -1 | 1 | null;
  lastSyncedOpenness: number;
}

function obstacleKey(doorId: string): string {
  return `door:${doorId}`;
}

function crossingOnLine(def: AutoDoorDef, from: Vec2, to: Vec2): { at: number; direction: -1 | 1 } | null {
  const sf = from.x - doorLineX(def, from.y);
  const st = to.x - doorLineX(def, to.y);
  const ds = st - sf;
  if (Math.abs(ds) < 1e-9) return null;
  const t = -sf / ds;
  if (t < -HYSTERESIS || t > 1 + HYSTERESIS) return null;
  const at = from.y + (to.y - from.y) * t;
  return { at, direction: ds < 0 ? -1 : 1 };
}

function insideSpan(door: ManagedDoor, at: number, margin = 0): boolean {
  return at >= door.def.y1 + margin && at <= door.def.y2 - margin;
}

function tailStraddlesDoor(door: ManagedDoor, point: Vec2, tail: Vec2): boolean {
  const hit = crossingOnLine(door.def, point, tail);
  return hit !== null && insideSpan(door, hit.at);
}

function projectedReach(actor: DynamicDoorActor, advanceX: number, segmentLength: number): number {
  const reach = actor.forwardReach ?? 0;
  if (!(reach > 0) || segmentLength <= HYSTERESIS) return 0;
  return (reach * Math.abs(advanceX)) / segmentLength;
}

function canFitAperture(door: ManagedDoor, radius: number, at?: number): boolean {
  if (!doorPassable(door.state, door.def)) return false;
  if (door.mode === 'shared') return true;
  const center = (door.def.y1 + door.def.y2) / 2;
  const halfWidth = ((door.def.y2 - door.def.y1) * door.state.openness) / 2;
  return Math.abs((at ?? center) - center) + radius + 2 <= halfWidth;
}

function buildStripCollider(
  door: ManagedDoor,
  partId: string,
  spanStart: number,
  spanEnd: number,
): ResolvedCollider | null {
  if (spanEnd - spanStart < 0.5) return null;
  const halfT = door.thickness / 2;
  const x0 = doorLineX(door.def, spanStart);
  const x1 = doorLineX(door.def, spanEnd);
  const localPts: Vec2[] = [
    { x: x0 - halfT, y: spanStart },
    { x: x0 + halfT, y: spanStart },
    { x: x1 + halfT, y: spanEnd },
    { x: x1 - halfT, y: spanEnd },
  ];
  const worldPts = localPts.map((pt) => door.frame.toWorld(pt));
  // Ensure consistent CCW winding in world coords
  let area2 = 0;
  for (let i = 0; i < worldPts.length; i++) {
    const a = worldPts[i];
    const b = worldPts[(i + 1) % worldPts.length];
    area2 += a.x * b.y - b.x * a.y;
  }
  const ordered = area2 < 0 ? [...worldPts].reverse() : worldPts;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of ordered) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return {
    id: partId,
    instanceId: obstacleKey(door.config.id),
    defId: `dynamic_door:${door.config.id}`,
    mode: 'solid',
    group: 'door',
    blocks: door.blocks,
    shape: { kind: 'polygon', points: ordered },
    aabb: { minX, minY, maxX, maxY },
  };
}

/** 按当前开合度生成该门在世界空间中的动态门扇碰撞体 */
export function computeDoorLeafColliders(
  config: DynamicDoorConfig,
  openness: number,
  def?: AutoDoorDef,
): ResolvedCollider[] {
  const clamped = Math.max(0, Math.min(1, openness));
  if (clamped >= 0.999) return [];
  const managed: ManagedDoor = {
    config,
    frame: doorLocalFrame(config.axis),
    def:
      def ??
      createAutoDoorDef({
        ...config.autoDoor,
        id: config.id,
        x: config.linePos,
        y1: config.spanMin,
        y2: config.spanMax,
        slant: config.slant,
      }),
    thickness: config.thickness ?? DEFAULT_THICKNESS,
    blocks: config.blocks ?? ['player', 'npc', 'pet'],
    mode: config.mode ?? 'queued',
    waitGap: config.waitGap ?? DEFAULT_WAIT_GAP,
    leafStyle: config.leafStyle ?? 'bi_parting',
    state: { phase: clamped <= 0.001 ? 'closed' : 'opening', openness: clamped, holdLeftMs: 0 },
    queue: new Map(),
    owner: null,
    ownerDirection: null,
    lastSyncedOpenness: clamped,
  };
  if (clamped <= 0.001) {
    const full = buildStripCollider(managed, 'leaf_closed', config.spanMin, config.spanMax);
    return full ? [full] : [];
  }
  const span = config.spanMax - config.spanMin;
  if (managed.leafStyle === 'single') {
    const leafLen = span * (1 - clamped);
    const single = buildStripCollider(managed, 'leaf_start', config.spanMin, config.spanMin + leafLen);
    return single ? [single] : [];
  }
  const leafLen = (span / 2) * (1 - clamped);
  const startLeaf = buildStripCollider(managed, 'leaf_start', config.spanMin, config.spanMin + leafLen);
  const endLeaf = buildStripCollider(managed, 'leaf_end', config.spanMax - leafLen, config.spanMax);
  const out: ResolvedCollider[] = [];
  if (startLeaf) out.push(startLeaf);
  if (endLeaf) out.push(endLeaf);
  return out;
}

export class DynamicDoorController {
  private readonly doors: ManagedDoor[];
  private readonly doorById = new Map<string, ManagedDoor>();
  private readonly actors = new Map<string, DynamicDoorActor>();
  private registry: EntityGeometryRegistry | null;
  private time = 0;

  constructor(configs: readonly DynamicDoorConfig[], registry?: EntityGeometryRegistry | null) {
    this.registry = registry ?? null;
    this.doors = configs.map((config) => {
      const def = createAutoDoorDef({
        ...config.autoDoor,
        id: config.id,
        x: config.linePos,
        y1: config.spanMin,
        y2: config.spanMax,
        slant: config.slant,
      });
      const door: ManagedDoor = {
        config,
        frame: doorLocalFrame(config.axis),
        def,
        thickness: config.thickness ?? DEFAULT_THICKNESS,
        blocks: config.blocks ?? ['player', 'npc', 'pet'],
        mode: config.mode ?? 'queued',
        waitGap: config.waitGap ?? DEFAULT_WAIT_GAP,
        leafStyle: config.leafStyle ?? 'bi_parting',
        state: createAutoDoorState(),
        queue: new Map(),
        owner: null,
        ownerDirection: null,
        lastSyncedOpenness: -1,
      };
      this.doorById.set(config.id, door);
      return door;
    });
    this.syncAllColliders(true);
  }

  bindRegistry(registry: EntityGeometryRegistry | null): void {
    if (this.registry && this.registry !== registry) {
      this.dispose();
    }
    this.registry = registry;
    this.syncAllColliders(true);
  }

  dispose(): void {
    if (!this.registry) return;
    for (const door of this.doors) {
      this.registry.removeDynamicObstacle(obstacleKey(door.config.id));
      door.lastSyncedOpenness = -1;
    }
  }

  private syncDoorCollider(door: ManagedDoor, force = false): void {
    if (!this.registry) return;
    const o = door.state.openness;
    const atBound = (o <= 0.001 && door.lastSyncedOpenness > 0.001) || (o >= 0.999 && door.lastSyncedOpenness < 0.999);
    if (!force && !atBound && Math.abs(o - door.lastSyncedOpenness) < OPENNESS_SYNC_STEP) return;
    door.lastSyncedOpenness = o;
    const colliders = computeDoorLeafColliders(door.config, o, door.def);
    this.registry.upsertDynamicObstacle(obstacleKey(door.config.id), door.config.mapId, colliders);
  }

  private syncAllColliders(force = false): void {
    for (const door of this.doors) this.syncDoorCollider(door, force);
  }

  ids(): readonly string[] {
    return this.doors.map((d) => d.config.id);
  }

  defOf(id: string): AutoDoorDef | undefined {
    return this.doorById.get(id)?.def;
  }

  openness(id: string): number {
    return this.doorById.get(id)?.state.openness ?? 0;
  }

  snapshot(id: string): AutoDoorState | undefined {
    return this.doorById.get(id)?.state;
  }

  isPassable(id: string): boolean {
    const door = this.doorById.get(id);
    return door ? doorPassable(door.state, door.def) : false;
  }

  /** 仅测试 / 恢复场景：显式设定某门开合度并同步碰撞体 */
  setOpenness(id: string, openness: number): void {
    const door = this.doorById.get(id);
    if (!door) return;
    const clamped = Math.max(0, Math.min(1, openness));
    door.state = {
      phase: clamped <= 0 ? 'closed' : clamped >= 1 ? 'open' : 'opening',
      openness: clamped,
      holdLeftMs: clamped >= 1 ? door.def.holdMs : 0,
    };
    this.syncDoorCollider(door, true);
  }

  private desiredCrossing(door: ManagedDoor, position: Vec2, path: readonly Vec2[], margin: number) {
    let from = door.frame.toLocal(position);
    for (const node of path) {
      const to = door.frame.toLocal(node);
      const hit = crossingOnLine(door.def, from, to);
      if (hit && insideSpan(door, hit.at, margin)) return hit;
      from = to;
    }
    return null;
  }

  private actorMayPass(door: ManagedDoor, actor: DynamicDoorActor | undefined, id: string, direction: -1 | 1): boolean {
    if (!actor?.allowed) return true;
    if (actor.allowed(door.config.id, direction)) return true;
    // A moving occupant may retreat to the side from which its reservation originated.
    return door.owner === id && door.ownerDirection === -direction;
  }

  tick(dtMs: number, actors: readonly DynamicDoorActor[]): void {
    const elapsed = Math.min(100, Math.max(0, dtMs));
    this.time += elapsed;
    this.actors.clear();
    for (const actor of actors) this.actors.set(actor.id, actor);

    for (const door of this.doors) {
      const requests: Array<{ id: string; inside: boolean; leaving: boolean; at: number; direction: -1 | 1 }> = [];
      const sensors: DoorActor[] = [];
      const live = new Set<string>();

      for (const actor of actors) {
        const point = door.frame.toLocal(actor.position);
        const tail = actor.tail && door.frame.toLocal(actor.tail);
        const def = doorDefForActor(door.def, door.mode, actor.radius);
        const inside =
          isInsideDoorway(def, { ...point, heading: 0, speed: 0 }) ||
          Boolean(tail && (isInsideDoorway(def, { ...tail, heading: 0, speed: 0 }) || tailStraddlesDoor(door, point, tail)));

        const next = actor.path[0] && door.frame.toLocal(actor.path[0]);
        const lineAtPoint = doorLineX(door.def, point.y);
        const advanceX = next ? next.x - point.x : 0;
        const segmentLength = next ? Math.hypot(advanceX, next.y - point.y) : 0;
        const normalSpeed = segmentLength > HYSTERESIS ? (actor.speed * Math.abs(advanceX)) / segmentLength : 0;
        const move = this.desiredCrossing(door, actor.position, actor.path, door.mode === 'shared' ? 0 : actor.radius + 2);
        const direct =
          move &&
          Math.sign(advanceX) === move.direction &&
          (insideSpan(door, point.y, -actor.radius) || Boolean(next && crossingOnLine(door.def, point, next)))
            ? move
            : null;
        const reach = direct ? projectedReach(actor, advanceX, segmentLength) : 0;
        const signedDist = direct ? (lineAtPoint - point.x) * direct.direction : 0;
        const lineAtCross = direct ? doorLineX(door.def, direct.at) : lineAtPoint;
        const sensor: DoorActor | null = direct
          ? {
              x:
                signedDist > 0
                  ? lineAtCross - direct.direction * Math.max(signedDist - reach, FRONT_LINE_GAP)
                  : lineAtCross + direct.direction,
              y: direct.at,
              heading: direct.direction,
              speed: normalSpeed,
            }
          : null;
        // Only ask the business policy for actors in sensing range. Proximity
        // alone does not reserve a crossing, and parked carts never arm a gate.
        const near = !actor.forwardReach &&
          nearDoor(def, point, door.state.phase === 'open' || door.state.phase === 'opening');
        const directed = sensor && isApproachingDoor(def, sensor);
        const canEnter = (near || directed) &&
          (!actor.allowed || actor.allowed(door.config.id, direct?.direction ?? (point.x <= lineAtPoint ? 1 : -1)));
        const approaching = directed && canEnter;
        if ((near && canEnter) || (inside && door.state.openness > 0)) {
          sensors.push({ x: lineAtPoint, y: Math.max(def.y1, Math.min(def.y2, point.y)), heading: 0, speed: 0 });
        }
        const ownerStillInside = inside && actor.id === door.owner && door.ownerDirection;
        const direction = ownerStillInside || (approaching && direct ? direct.direction : null);
        if (!direction) continue;
        live.add(actor.id);
        const at = door.queue.get(actor.id) ?? this.time;
        door.queue.set(actor.id, at);
        const leaving = door.config.leavingDirection !== undefined && direction === door.config.leavingDirection;
        requests.push({ id: actor.id, inside, leaving, at, direction });
        if (approaching && sensor) sensors.push(sensor);
      }

      if (door.mode === 'queued') {
        for (const id of door.queue.keys()) if (!live.has(id)) door.queue.delete(id);
        requests.sort(
          (a, b) =>
            Number(b.inside) - Number(a.inside) ||
            Number(b.leaving) - Number(a.leaving) ||
            a.at - b.at ||
            (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
        );
        const occupiedByOwner = requests.some((request) => request.inside && request.id === door.owner);
        if (!occupiedByOwner) {
          door.owner = requests[0]?.id ?? null;
          door.ownerDirection = requests[0]?.direction ?? null;
        }
      } else {
        door.owner = null;
        door.ownerDirection = null;
      }

      for (let remaining = elapsed; remaining > 0; ) {
        const dt = Math.min(16, remaining);
        door.state = stepAutoDoor(door.state, door.def, sensors, dt);
        remaining -= dt;
      }
      this.syncDoorCollider(door);
    }
  }

  waits(actorId: string, position: Vec2, path: readonly Vec2[], radius: number): boolean {
    const actor = this.actors.get(actorId);
    return this.doors.some((door) => {
      const point = door.frame.toLocal(position);
      const next = path[0] && door.frame.toLocal(path[0]);
      const lineAtPoint = doorLineX(door.def, point.y);
      const advanceX = next ? next.x - point.x : 0;
      const segmentLength = next ? Math.hypot(advanceX, next.y - point.y) : 0;
      const waitGap = door.waitGap + (actor ? projectedReach(actor, advanceX, segmentLength) : 0);
      if (Math.abs(point.x - lineAtPoint) > waitGap) return false;
      if (!next || !insideSpan(door, point.y, -radius)) return false;
      const move = this.desiredCrossing(door, position, path, door.mode === 'shared' ? 0 : radius + 2);
      if (!move || Math.sign(next.x - point.x) !== move.direction) return false;
      if (door.mode === 'shared') {
        return !canFitAperture(door, radius, move.at) || !this.actorMayPass(door, actor, actorId, move.direction);
      }
      return door.owner !== actorId || !canFitAperture(door, radius, move.at) || !this.actorMayPass(door, actor, actorId, move.direction);
    });
  }

  blocks(actorId: string, from: Vec2, to: Vec2, radius: number): boolean {
    const actor = this.actors.get(actorId);
    return this.doors.some((door) => {
      const hit = crossingOnLine(door.def, door.frame.toLocal(from), door.frame.toLocal(to));
      if (!hit || !insideSpan(door, hit.at)) return false;
      if (door.mode === 'shared') {
        return !canFitAperture(door, radius, hit.at) || !this.actorMayPass(door, actor, actorId, hit.direction);
      }
      return door.owner !== actorId || !canFitAperture(door, radius, hit.at) || !this.actorMayPass(door, actor, actorId, hit.direction);
    });
  }

  /**
   * 关门重叠保护：如果某个角色（玩家 / 宠物 / NPC）当前脚点压在任何活跃的门扇碰撞体上，
   * 把它沿着门法向推出到最近的安全空地（优先保留原侧，再用 resolvePenetration 兜底）。
   * 没压在门上返回 null。
   */
  evictOverlappingActor(pos: Vec2, footprint: ActorFootprint): Vec2 | null {
    for (const door of this.doors) {
      if (door.state.openness >= 0.999) continue;
      if (!door.blocks.includes('*') && !door.blocks.includes(footprint.layer)) continue;
      const leaves = this.registry
        ? this.registry.getDynamicObstacle(obstacleKey(door.config.id))
        : computeDoorLeafColliders(door.config, door.state.openness, door.def);
      const overlapping = leaves.some((c) => circleVsShape(pos, footprint.radius, c.shape).depth > 0.01);
      if (!overlapping) continue;

      const local = door.frame.toLocal(pos);
      const lineX = doorLineX(door.def, local.y);
      const preferredSign = local.x < lineX ? -1 : 1;
      const pushDist = door.thickness / 2 + footprint.radius + 2.5;
      const allColliders = this.registry ? this.registry.queryMapColliders(door.config.mapId) : leaves;
      for (const sign of [preferredSign, -preferredSign] as const) {
        const candidate = door.frame.toWorld({ x: lineX + sign * pushDist, y: local.y });
        if (canOccupy(candidate, footprint, allColliders)) return candidate;
      }
      if (this.registry) {
        const escaped = resolvePenetration(pos, footprint, allColliders);
        if (escaped) return escaped;
      }
      return door.frame.toWorld({ x: lineX + preferredSign * pushDist, y: local.y });
    }
    return null;
  }
}
