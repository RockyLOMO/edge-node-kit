/**
 * 按实体实例（SceneEntityRef）隔离的运行态状态表（纯逻辑，零 DOM 依赖）。
 *
 * 解决 V3 遗留问题（§18.1 / §18.3）：
 * - 不再使用全局单一 wardrobeOpen / toyboxOpen / bedBlanketOn / musicBoxPlaying；
 * - 两座衣柜、两张床、两个玩具箱、多个超市冷柜各自拥有独立开关、被子、页码和特效状态；
 * - 渲染重建不丢失实体状态；场景退出时按 sceneId 清理瞬态字段，不污染持久化存档。
 */
import { entityRefKey, type SceneEntityRef } from '../contracts';
import {
  validateGeometryInstance,
  type EntityPhysicalLocation,
  type EntityTransform,
  type GeometryDef,
  type GeometryInstance,
} from '../navigation/entityGeometry';
import { EntityGeometryRegistry } from '../entityRegistry';

export type EntityStateValue = boolean | number | string;
export type EntityStateRecord = Readonly<Record<string, EntityStateValue>>;

export interface EntityRuntimeState {
  open?: boolean;
  lightOn?: boolean;
  blanketOn?: boolean;
  pillowSide?: 'left' | 'right';
  playing?: boolean;
  page?: number;
  fx?: string;
  doorOpen?: boolean;
  custom?: Record<string, EntityStateValue>;
}

export class EntityStateStore {
  private readonly states = new Map<string, EntityRuntimeState>();

  get(ref: SceneEntityRef): Readonly<EntityRuntimeState> {
    return this.states.get(entityRefKey(ref)) ?? {};
  }

  patch(ref: SceneEntityRef, delta: Partial<EntityRuntimeState>): Readonly<EntityRuntimeState> {
    const key = entityRefKey(ref);
    const prev = this.states.get(key) ?? {};
    const next: EntityRuntimeState = {
      ...prev,
      ...delta,
      custom:
        delta.custom !== undefined
          ? { ...(prev.custom ?? {}), ...delta.custom }
          : prev.custom,
    };
    this.states.set(key, next);
    return next;
  }

  toggleBool(
    ref: SceneEntityRef,
    field: 'open' | 'lightOn' | 'blanketOn' | 'playing' | 'doorOpen',
    defaultVal = false,
  ): boolean {
    const cur = this.get(ref)[field];
    const next = !(cur ?? defaultVal);
    this.patch(ref, { [field]: next });
    return next;
  }

  isOpen(ref: SceneEntityRef, defaultOpen = false): boolean {
    return this.get(ref).open ?? defaultOpen;
  }

  isBlanketOn(ref: SceneEntityRef, defaultOn = true): boolean {
    return this.get(ref).blanketOn ?? defaultOn;
  }

  pillowSide(ref: SceneEntityRef): 'left' | 'right' {
    return this.get(ref).pillowSide ?? 'left';
  }

  isPlaying(ref: SceneEntityRef): boolean {
    return this.get(ref).playing ?? false;
  }

  delete(ref: SceneEntityRef): void {
    this.states.delete(entityRefKey(ref));
  }

  clearScene(sceneId: string): void {
    const prefix = `${sceneId}:`;
    for (const key of [...this.states.keys()]) {
      if (key.startsWith(prefix)) this.states.delete(key);
    }
  }

  clearAll(): void {
    this.states.clear();
  }

  keys(): string[] {
    return [...this.states.keys()];
  }
}

// ───────────────────── 57 号 R1：实体几何生命周期（SceneRuntime.geometry） ─────────────────────

/** updateEntity 的增量：只改传了的字段（transform 按字段合并、state 按键合并；mapId 变了就是跨地图搬运） */
export interface EntityUpdatePatch {
  readonly mapId?: string;
  readonly transform?: Partial<EntityTransform>;
  readonly state?: Readonly<Record<string, unknown>>;
  readonly location?: EntityPhysicalLocation;
}

/** 帧内暂存的一条操作：同一 instanceId 只留最后一条（见 stage） */
type PendingOp =
  | { readonly kind: 'upsert'; readonly instance: GeometryInstance }
  | { readonly kind: 'remove'; readonly instanceId: string; readonly mapId: string };

export interface SceneGeometryOptions {
  /** 复用一张已经登记过定义的注册表；默认新建 */
  readonly registry?: EntityGeometryRegistry;
  /**
   * 此刻是否在帧内（SceneRuntime 的 tick 阶段）。true = 先暂存到 commit；false = 立即提交，
   * 挂载时整批登记、指针事件里搬家具之后同步读 queryMapColliders / 建导航网格看到的就是登记后的结果。
   */
  readonly inFrame?: () => boolean;
}

/**
 * SceneRuntime 持有的实体几何生命周期（57 号 R1）：暂存 → 按提交顺序落地 → 卸载清空。纯逻辑，零 DOM 依赖。
 *
 * - 一个运行时只有一张 EntityGeometryRegistry（渲染 / 碰撞 / 导航 / 锚点 / 调试层都读它），这里不另存任何几何；
 *   committed 只是「上次落地的实例」索引，为了 updateEntity 能按字段合并、commit 能分清登记和更新；
 * - 帧内的登记 / 更新 / 反注册先暂存：同一帧里所有角色扫掠、寻路读到的都是「上一次提交」的同一份世界，
 *   不会前半帧和后半帧不一样；commit 阶段按首次触达的顺序一次落地，同一实例只落一笔——
 *   登记后又更新 = 一条登记；登记又撤销 = 没发生；撤销后又登记 = 一次更新，中间没有哪一帧看到碰撞体消失；
 * - 几何版本（geometryRevision）只在落地时才变，且就是注册表自己的那一个：导航缓存按它失效，
 *   在 onCommit 回调里读到的已经是这一帧提交后的值；换装、换朝向、步态都不经过这里，版本不动；
 *   更新后的实例和已落地的一模一样（位置 / 旋转 / 缩放 / 状态 / 地图）也不算物理变化，不写注册表；
 * - dispose 把经手的每张地图从注册表里清干净（碰撞体、锚点、索引一个不留），之后任何登记都被拒绝。
 */
export class SceneGeometry {
  readonly registry: EntityGeometryRegistry;
  private readonly inFrame: () => boolean;
  private readonly committed = new Map<string, GeometryInstance>();
  private readonly pending = new Map<string, PendingOp>();
  /** 经手过的地图：dispose 时逐张清空 */
  private readonly maps = new Set<string>();
  private batchDepth = 0;
  private disposed = false;

  constructor(opts: SceneGeometryOptions = {}) {
    this.registry = opts.registry ?? new EntityGeometryRegistry();
    this.inFrame = opts.inFrame ?? (() => false);
  }

  /** 实体定义只读、跨地图共用，直接进注册表；运行时销毁后不再接受 */
  registerDefinition(def: GeometryDef): void {
    if (!this.disposed) this.registry.registerDefinition(def);
  }

  /** 登记一个实例（已经登记过的按更新处理）；返回是否被接受（运行时已销毁 = false） */
  registerEntity(instance: GeometryInstance): boolean {
    if (this.disposed) return false;
    this.validate(instance);
    this.stage({ kind: 'upsert', instance });
    return true;
  }

  /** 整批登记：一批只提交一次（帧外调用后 revision 只因这一批变化一次，中间没有任何读者看到半批） */
  registerEntities(instances: readonly GeometryInstance[]): number {
    return this.batch(() => {
      let accepted = 0;
      for (const instance of instances) if (this.registerEntity(instance)) accepted += 1;
      return accepted;
    });
  }

  /** 按字段更新一个经本类登记的实例；未知实例返回 false（不猜它的变换） */
  updateEntity(id: string, patch: EntityUpdatePatch): boolean {
    if (this.disposed) return false;
    const staged = this.pending.get(id);
    const current = staged?.kind === 'upsert' ? staged.instance : this.committed.get(id);
    if (!current) return false;
    const next: GeometryInstance = {
      instanceId: id,
      defId: current.defId,
      mapId: patch.mapId ?? current.mapId,
      transform: patch.transform ? { ...current.transform, ...patch.transform } : current.transform,
      state: patch.state ? { ...(current.state ?? {}), ...patch.state } : current.state,
      location: patch.location ?? current.location,
    };
    this.validate(next);
    this.stage({ kind: 'upsert', instance: next });
    return true;
  }

  /** 反注册一个经本类登记的实例（帧内先暂存，这一帧里它仍然挡着）；未知实例返回 false */
  unregisterEntity(id: string): boolean {
    if (this.disposed) return false;
    const staged = this.pending.get(id);
    const current = staged?.kind === 'upsert' ? staged.instance : this.committed.get(id);
    const mapId = staged?.kind === 'remove' ? staged.mapId : current?.mapId;
    if (!mapId) return false;
    this.stage({ kind: 'remove', instanceId: id, mapId });
    return true;
  }

  /** 清掉一张地图上的全部实例（换布局、场景卸载）：和重新登记放进同一个 batch 就是一次提交 */
  clearEntities(mapId: string): number {
    if (this.disposed) return 0;
    const ids = new Set<string>();
    for (const [id, instance] of this.committed) if (instance.mapId === mapId) ids.add(id);
    for (const [id, op] of this.pending) {
      if ((op.kind === 'upsert' ? op.instance.mapId : op.mapId) === mapId) ids.add(id);
    }
    return this.batch(() => {
      let removed = 0;
      for (const id of ids) if (this.unregisterEntity(id)) removed += 1;
      return removed;
    });
  }

  /**
   * 把直接写进注册表的某张地图的实例纳入生命周期（挂载时用 buildXxxEntityRegistry 整体装配、或复用已有注册表时用）：
   * 此后才能 update / unregister 它们，dispose 也会清掉它们。再次调用按注册表现状重建这张地图的索引。
   */
  adoptMap(mapId: string): number {
    if (this.disposed) return 0;
    for (const [id, instance] of [...this.committed]) {
      if (instance.mapId === mapId) this.committed.delete(id);
    }
    this.maps.add(mapId);
    const instances = this.registry.listInstances(mapId);
    for (const instance of instances) this.committed.set(instance.instanceId, instance);
    return instances.length;
  }

  /** 实例是否在生命周期里且没有被待提交的反注册（帧内暂存的登记也算在） */
  hasEntity(id: string): boolean {
    const staged = this.pending.get(id);
    if (staged) return staged.kind === 'upsert';
    return this.committed.has(id);
  }

  /** 上次落地的实例（没有 = undefined）；帧内暂存的更新要等 commit 之后才在这里出现 */
  entityOf(id: string): GeometryInstance | undefined {
    return this.committed.get(id);
  }

  entitiesOf(mapId: string): readonly GeometryInstance[] {
    return this.registry.listInstances(mapId);
  }

  /** 这张地图的几何版本：就是注册表自己的那一个，只在落地时变化 */
  geometryRevision(mapId: string): number {
    return this.registry.geometryRevision(mapId);
  }

  /** 帧内暂存、还没落地的操作数（诊断和测试用；平时为 0） */
  get pendingCount(): number {
    return this.pending.size;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  /**
   * 把回调里的全部操作当成一次提交：帧内本来就暂存到 commit，帧外在回调返回时立即落地；
   * 回调抛错则整批作废，不留半成品（事务提交顺序，57 号 §3.1）。
   */
  batch<T>(fn: () => T): T {
    if (this.disposed) return fn();
    this.batchDepth += 1;
    const outermost = this.batchDepth === 1;
    const before = outermost ? new Map(this.pending) : null;
    try {
      const result = fn();
      if (outermost && !this.inFrame()) this.commit();
      return result;
    } catch (err) {
      if (before) {
        this.pending.clear();
        for (const [id, op] of before) this.pending.set(id, op);
      }
      throw err;
    } finally {
      this.batchDepth -= 1;
    }
  }

  /**
   * 落地全部暂存操作（SceneRuntime 在提交阶段最开始调用；帧外登记时自动调用）。
   * 返回真正写进注册表的操作数；没有暂存直接返回 0，空闲帧零开销。
   */
  commit(): number {
    if (this.disposed || this.pending.size === 0) return 0;
    const ops = [...this.pending.values()];
    this.pending.clear();
    let applied = 0;
    for (const op of ops) {
      if (op.kind === 'upsert') {
        const { instance } = op;
        if (this.committed.has(instance.instanceId)) this.registry.updateInstance(instance);
        else this.registry.registerInstance(instance);
        this.committed.set(instance.instanceId, instance);
        this.maps.add(instance.mapId);
        applied += 1;
      } else if (this.committed.delete(op.instanceId)) {
        // 只暂存过、从没落地的实例被撤销（登记又撤销）：注册表里本来就没有它，什么都不做
        this.registry.removeInstance(op.instanceId);
        applied += 1;
      }
    }
    return applied;
  }

  /** 卸载：清掉暂存，把经手的每张地图从注册表里整个清空；之后不再接受任何登记 */
  dispose(): void {
    if (this.disposed) return;
    this.pending.clear();
    for (const mapId of this.maps) this.registry.clearMap(mapId);
    this.committed.clear();
    this.maps.clear();
    this.disposed = true;
  }

  private validate(instance: GeometryInstance): void {
    // 和注册表同一套校验、同样的报错：在调用方自己的调用栈里抛，而不是在帧循环的提交阶段
    const errors = validateGeometryInstance(instance);
    if (errors.length > 0) throw new Error(`Invalid GeometryInstance: ${errors.join('; ')}`);
    if (!this.registry.resolveDefinition(instance.defId)) throw new Error(`Unknown GeometryDef: ${instance.defId}`);
  }

  private stage(op: PendingOp): void {
    const id = op.kind === 'upsert' ? op.instance.instanceId : op.instanceId;
    if (op.kind === 'upsert' && !this.pending.has(id)) {
      // 和已落地的实例一模一样（位置 / 旋转 / 缩放 / 状态 / 位置类型 / 地图都没变）：不是物理变化，不碰注册表、版本不动
      // （57 号 §3.4：几何版本只在实际物理变化时递增）。这一帧里已经暂存过它的操作时以最后一次意图为准，不跳过。
      const committed = this.committed.get(id);
      if (committed && sameInstance(committed, op.instance)) return;
    }
    // Map 对已有键重新赋值不改变插入顺序：commit 顺序 = 这一帧里首次触达的顺序
    this.pending.set(id, op);
    if (this.batchDepth === 0 && !this.inFrame()) this.commit();
  }
}

/** 两个实例在物理上是否一模一样（变换逐项、状态按键、位置类型、地图、定义） */
function sameInstance(a: GeometryInstance, b: GeometryInstance): boolean {
  if (a === b) return true;
  if (a.defId !== b.defId || a.mapId !== b.mapId || a.location !== b.location) return false;
  const ta = a.transform;
  const tb = b.transform;
  if (ta.x !== tb.x || ta.y !== tb.y || ta.rotation !== tb.rotation || ta.scaleX !== tb.scaleX || ta.scaleY !== tb.scaleY) return false;
  const sa = a.state;
  const sb = b.state;
  if (sa === sb) return true;
  if (!sa || !sb) return false;
  const ka = Object.keys(sa);
  const kb = Object.keys(sb);
  if (ka.length !== kb.length) return false;
  for (const key of ka) {
    if (sa[key] !== sb[key]) return false;
  }
  return true;
}
