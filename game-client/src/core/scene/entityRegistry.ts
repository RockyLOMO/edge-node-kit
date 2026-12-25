/**
 * 57 号 M1/M4：单一实体几何注册表与地图碰撞索引管理（纯逻辑，零 DOM 依赖）。
 *
 * - 每个实体实例只注册一次，渲染/碰撞/导航/锚点/遮挡共同消费解析结果；同一个实例 id 再登记直接报错（替换要显式用 updateInstance）；
 * - 换肤/换衣/试穿不递增 geometryRevision；
 * - 卸载地图或移除实例时同步清理索引，不留幽灵碰撞体；
 * - 静态 / 动态索引分离：实体碰撞体（registerInstance / updateInstance）在静态层，任何改动递增 geometryRevision；
 *   角色（upsertActor / moveActor）在动态层，每帧移动只重排自己那一项，不递增 revision，也不进导航细格的栅格化
 *   （queryMapColliders 默认只给静态层；要连角色一起拿的移动层显式传 includeDynamic）。
 */
import type { Vec2 } from '../home/roomNav';
import type { WorldBounds } from './contracts';
import {
  resolveEntityGeometry,
  validateGeometryDef,
  validateGeometryInstance,
  type GeometryDef,
  type GeometryInstance,
  type ResolvedAnchor,
  type ResolvedCollider,
  type ResolvedEntityGeometry,
} from './navigation/entityGeometry';
import { ACTOR_PRIORITY, actorColliderOf, collisionCounters, SpatialHashIndex, type ActorFootprint, type DynamicActor } from './navigation/collision';

/** 索引格子边长（世界单位）：小屋里最大的一件家具（双人床 80）正好占一格 */
const INDEX_CELL_SIZE = 80;

/** 登记一个角色：id 在注册表里唯一（也不要和实体实例 id 重名——让路放行按 id 找碰撞体） */
export interface ActorRegistration {
  readonly id: string;
  readonly mapId: string;
  readonly footprint: ActorFootprint;
  readonly pos: Vec2;
  /** 省略 = 按 footprint.layer 取默认优先级（vehicle > player > npc > pet） */
  readonly priority?: number;
}

export class EntityGeometryRegistry {
  private readonly defs = new Map<string, GeometryDef>();
  private readonly instances = new Map<string, GeometryInstance>();
  private readonly resolved = new Map<string, ResolvedEntityGeometry>();
  /** 静态层：实体碰撞体（按地图一张） */
  private readonly staticIndices = new Map<string, SpatialHashIndex>();
  /** 动态障碍层：自动门 / 护栏门等随开合度变化的实心碰撞体，永不递增 geometryRevision，不进入导航细格栅格化 */
  private readonly dynamicObstacleIndices = new Map<string, SpatialHashIndex>();
  private readonly dynamicObstacles = new Map<string, { mapId: string; colliders: readonly ResolvedCollider[] }>();
  /** 动态层：角色碰撞体（按地图一张），永不递增 geometryRevision */
  private readonly dynamicIndices = new Map<string, SpatialHashIndex>();
  private readonly actors = new Map<string, DynamicActor>();
  private readonly mapRevisions = new Map<string, number>();

  registerDefinition(def: GeometryDef): void {
    const errors = validateGeometryDef(def);
    if (errors.length > 0) {
      throw new Error(`Invalid GeometryDef: ${errors.join('; ')}`);
    }
    this.defs.set(def.defId, def);
  }

  resolveDefinition(defId: string): GeometryDef | undefined {
    return this.defs.get(defId);
  }

  private indexOf(indices: Map<string, SpatialHashIndex>, mapId: string): SpatialHashIndex {
    let idx = indices.get(mapId);
    if (!idx) {
      idx = new SpatialHashIndex(INDEX_CELL_SIZE);
      indices.set(mapId, idx);
    }
    return idx;
  }

  private bumpRevision(mapId: string): void {
    this.mapRevisions.set(mapId, (this.mapRevisions.get(mapId) ?? 0) + 1);
  }

  /** 这张地图的实体几何版本：只在静态层改动（登记 / 更新 / 移除 / 清空实体）时递增，角色移动不算 */
  geometryRevision(mapId: string): number {
    return this.mapRevisions.get(mapId) ?? 0;
  }

  /**
   * 登记一个实体实例。同一个实例 id 已经登记过直接抛错并指名 id——重复 id 以前只会悄悄替换，
   * 合并存档 / 两处装配同一件设施时就会留下一个谁也查不到的幽灵实例；要替换显式用 updateInstance。
   */
  registerInstance(instance: GeometryInstance): ResolvedEntityGeometry {
    if (this.instances.has(instance.instanceId)) {
      const prev = this.resolved.get(instance.instanceId);
      throw new Error(
        `Duplicate instance id "${instance.instanceId}": already registered on map "${prev?.mapId ?? '?'}"; use updateInstance() to replace it`,
      );
    }
    return this.putInstance(instance);
  }

  /** 显式替换（或登记）一个实例：先摘掉旧的碰撞体再放新的 */
  updateInstance(instance: GeometryInstance): ResolvedEntityGeometry {
    return this.putInstance(instance);
  }

  private putInstance(instance: GeometryInstance): ResolvedEntityGeometry {
    const errors = validateGeometryInstance(instance);
    if (errors.length > 0) {
      throw new Error(`Invalid GeometryInstance: ${errors.join('; ')}`);
    }
    const def = this.defs.get(instance.defId);
    if (!def) {
      throw new Error(`Unknown GeometryDef: ${instance.defId}`);
    }
    if (this.instances.has(instance.instanceId)) {
      this.removeInstance(instance.instanceId);
    }
    const res = resolveEntityGeometry(def, instance);
    this.instances.set(instance.instanceId, instance);
    this.resolved.set(instance.instanceId, res);
    const idx = this.indexOf(this.staticIndices, instance.mapId);
    for (const c of res.colliders) {
      idx.insert(c, `${c.instanceId}:${c.id}`);
    }
    this.bumpRevision(instance.mapId);
    return res;
  }

  removeInstance(instanceId: string): boolean {
    const prev = this.resolved.get(instanceId);
    if (!prev) return false;
    const idx = this.staticIndices.get(prev.mapId);
    if (idx) {
      for (const c of prev.colliders) {
        idx.remove(`${c.instanceId}:${c.id}`);
      }
    }
    this.instances.delete(instanceId);
    this.resolved.delete(instanceId);
    this.bumpRevision(prev.mapId);
    return true;
  }

  /** 清空一张地图：实体、动态障碍和角色都摘掉（场景卸载；和存档无关） */
  clearMap(mapId: string): void {
    const toRemove: string[] = [];
    for (const [id, res] of this.resolved) {
      if (res.mapId === mapId) toRemove.push(id);
    }
    for (const id of toRemove) {
      this.instances.delete(id);
      this.resolved.delete(id);
    }
    this.staticIndices.get(mapId)?.clear();
    for (const [id, obs] of this.dynamicObstacles) {
      if (obs.mapId === mapId) this.dynamicObstacles.delete(id);
    }
    this.dynamicObstacleIndices.get(mapId)?.clear();
    for (const [id, actor] of this.actors) {
      if (actor.mapId === mapId) this.actors.delete(id);
    }
    this.dynamicIndices.get(mapId)?.clear();
    this.bumpRevision(mapId);
  }

  getResolved(instanceId: string): ResolvedEntityGeometry | undefined {
    return this.resolved.get(instanceId);
  }

  /**
   * 这一幕地图上已注册的全部实例，按最近一次登记的先后（更新的实例排到最后）。
   * 场景卸载时逐个反注册、生命周期 / 审计 / 调试图层枚举实例都用它；不新建数组以外的任何状态。
   */
  listInstances(mapId: string): readonly GeometryInstance[] {
    const out: GeometryInstance[] = [];
    for (const instance of this.instances.values()) {
      if (instance.mapId === mapId) out.push(instance);
    }
    return out;
  }

  /**
   * 登记或替换一组动态障碍碰撞体（如自动门 / 护栏门的动态门扇）。
   * - 永不递增 geometryRevision（不会反复触发导航细格重建）；
   * - 传空数组等效于移除该动态障碍。
   */
  upsertDynamicObstacle(id: string, mapId: string, colliders: readonly ResolvedCollider[]): void {
    if (!id) throw new Error('upsertDynamicObstacle: id is required');
    if (!mapId) throw new Error(`upsertDynamicObstacle("${id}"): mapId is required`);
    this.removeDynamicObstacle(id);
    if (colliders.length === 0) return;
    this.dynamicObstacles.set(id, { mapId, colliders });
    const idx = this.indexOf(this.dynamicObstacleIndices, mapId);
    for (const c of colliders) {
      idx.insert(c, `${id}:${c.id}`);
    }
    collisionCounters.dynamicIndexUpdates += 1;
  }

  /** 移除一组动态障碍碰撞体，永不递增 geometryRevision */
  removeDynamicObstacle(id: string): boolean {
    const prev = this.dynamicObstacles.get(id);
    if (!prev) return false;
    const idx = this.dynamicObstacleIndices.get(prev.mapId);
    if (idx) {
      for (const c of prev.colliders) {
        idx.remove(`${id}:${c.id}`);
      }
    }
    this.dynamicObstacles.delete(id);
    return true;
  }

  /** 查询当前登记的某组动态障碍碰撞体（用于门关闭时的重叠推出 / 调试检查） */
  getDynamicObstacle(id: string): readonly ResolvedCollider[] {
    return this.dynamicObstacles.get(id)?.colliders ?? [];
  }

  /**
   * 这张地图的碰撞体。给 bounds 走空间哈希（只查局部，不随全图物体线性增长），不给就全量。
   * - 默认包含静态层 + 动态障碍层（门扇等实时阻挡，includeDynamicObstacles 默认 true）；
   * - 导航细格栅格化应显式传 includeDynamicObstacles: false（解锁门在拓扑上一直可走）；
   * - includeDynamic 时把动态层的角色碰撞体也并上——移动层扫掠用它。
   */
  queryMapColliders(
    mapId: string,
    bounds?: WorldBounds,
    opts: { readonly includeDynamic?: boolean; readonly includeDynamicObstacles?: boolean } = {},
  ): ResolvedCollider[] {
    const withObstacles = opts.includeDynamicObstacles !== false;
    if (bounds) {
      let out = this.staticIndices.get(mapId)?.queryAabb(bounds) ?? [];
      if (withObstacles) {
        const obs = this.dynamicObstacleIndices.get(mapId)?.queryAabb(bounds);
        if (obs && obs.length) out = out.concat(obs);
      }
      if (!opts.includeDynamic) return out;
      return out.concat(this.dynamicIndices.get(mapId)?.queryAabb(bounds) ?? []);
    }
    collisionCounters.broadPhaseQueries += 1;
    const out: ResolvedCollider[] = [];
    for (const res of this.resolved.values()) {
      if (res.mapId === mapId) out.push(...res.colliders);
    }
    if (withObstacles) {
      for (const obs of this.dynamicObstacles.values()) {
        if (obs.mapId === mapId) out.push(...obs.colliders);
      }
    }
    if (opts.includeDynamic) {
      const idx = this.dynamicIndices.get(mapId);
      if (idx) {
        for (const actor of this.actors.values()) {
          if (actor.mapId === mapId) out.push(actorColliderOf(actor));
        }
      }
    }
    collisionCounters.candidates += out.length;
    return out;
  }

  queryMapAnchors(mapId: string, kind?: ResolvedAnchor['kind']): Array<{ instanceId: string; anchor: ResolvedAnchor }> {
    const out: Array<{ instanceId: string; anchor: ResolvedAnchor }> = [];
    for (const res of this.resolved.values()) {
      if (res.mapId !== mapId) continue;
      for (const a of res.anchors) {
        if (!kind || a.kind === kind) out.push({ instanceId: res.instanceId, anchor: a });
      }
    }
    return out;
  }

  // ── 动态层：角色（玩家 / NPC / 宠物）─────────────────────────────────────────────

  /**
   * 登记或替换一个角色（按 id）。同一帧同一角色只登记一次；位置每帧用 moveActor 写回，不要每帧 upsert。
   * 不递增 geometryRevision。
   */
  upsertActor(input: ActorRegistration): DynamicActor {
    if (!input.id) throw new Error('upsertActor: id is required');
    if (!input.mapId) throw new Error(`upsertActor("${input.id}"): mapId is required`);
    const prev = this.actors.get(input.id);
    if (prev && prev.mapId !== input.mapId) {
      this.dynamicIndices.get(prev.mapId)?.remove(prev.id);
    }
    const actor: DynamicActor = {
      id: input.id,
      mapId: input.mapId,
      footprint: input.footprint,
      radius: input.footprint.radius,
      pos: { x: input.pos.x, y: input.pos.y },
      priority: input.priority ?? ACTOR_PRIORITY[input.footprint.layer],
      blockedMs: prev?.blockedMs ?? 0,
      inNarrowPassage: prev?.inNarrowPassage ?? false,
    };
    this.actors.set(actor.id, actor);
    this.reindexActor(actor);
    return actor;
  }

  private reindexActor(actor: DynamicActor): void {
    this.indexOf(this.dynamicIndices, actor.mapId).insert(actorColliderOf(actor), actor.id);
    collisionCounters.dynamicIndexUpdates += 1;
  }

  /** 写回角色这一帧的脚点（改的是同一个 pos 对象的 x / y，持有它的闭包看得到）；只重排动态层里的这一项 */
  moveActor(id: string, pos: Vec2): boolean {
    const actor = this.actors.get(id);
    if (!actor) return false;
    actor.pos.x = pos.x;
    actor.pos.y = pos.y;
    this.reindexActor(actor);
    return true;
  }

  removeActor(id: string): boolean {
    const actor = this.actors.get(id);
    if (!actor) return false;
    this.dynamicIndices.get(actor.mapId)?.remove(id);
    this.actors.delete(id);
    return true;
  }

  getActor(id: string): DynamicActor | undefined {
    return this.actors.get(id);
  }

  /** 这张地图上的全部角色（登记先后） */
  listActors(mapId: string): readonly DynamicActor[] {
    const out: DynamicActor[] = [];
    for (const actor of this.actors.values()) {
      if (actor.mapId === mapId) out.push(actor);
    }
    return out;
  }

  /** 这张地图上、bounds 里（不给 = 全部登记先后）除了 excludeId 以外的角色；给 bounds 时按空间哈希返回的先后 */
  queryMapActors(mapId: string, bounds?: WorldBounds, excludeId?: string): readonly DynamicActor[] {
    if (!bounds) {
      return this.listActors(mapId).filter((a) => a.id !== excludeId);
    }
    const out: DynamicActor[] = [];
    for (const c of this.dynamicIndices.get(mapId)?.queryAabb(bounds) ?? []) {
      if (c.instanceId === excludeId) continue;
      const actor = this.actors.get(c.instanceId);
      if (actor) out.push(actor);
    }
    return out;
  }
}
