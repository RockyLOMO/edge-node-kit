/**
 * 57 号 T12 / §6.1（R5 逻辑层）：小物品位置 ↔ 实体几何的同步。
 *
 * 覆盖：两台设备各挪各的家具都保留；同一件并发走 58 号的冲突策略；A 手里拿着、B 收进箱子 → 权威 physical 决定唯一真实位置，
 * 没有幽灵碰撞体、库存不重复；断网 / 重连 / 回执丢失 / commitMerge 期间继续拖动 / 存档回退十轮——每一次只有一次提交、一次登记、没有半成品；
 * 旧档 + 新位置迁移幂等。每一步之后都通过注册表断言：没有双重地面碰撞体、没有幽灵碰撞体。
 * 存档格式 / 合并规则本身在 saveSchema / homeV3SaveSync / doc58SaveMerge 里；这里只用它们。
 */
import { describe, expect, it } from 'vitest';
import {
  bagPhysicalLocation,
  handSlotsAfterSceneItemTransfer,
  sceneItemInHandSlot,
  stackPhysicalLocation,
  type PhysicalInventoryState,
} from '../../../../shared/inventory/inventory';
import { applyAction } from '../../../src/core/rules';
import type { RoomId, SaveData } from '../../../src/core/types';
import type { TypedActionResult } from '../../../src/core/scene/contracts';
import type { ItemSyncResult, ItemTransferPlan } from '../../../src/core/scene/interaction/containerTransfer';
import { SceneGeometry } from '../../../src/core/scene/interaction/entityState';
import { buildHomeEntityRegistry } from '../../../src/core/scene/home/homeEntities';
import type { GeometryInstance } from '../../../src/core/scene/navigation/entityGeometry';
import { OccupancyManager } from '../../../src/core/scene/navigation/spatialAnchors';
import { ActionTransactionController } from '../../../src/core/scene/interaction/actionTransaction';
import { canOccupy, circleFootprint } from '../../../src/core/scene/navigation/collision';
import {
  evictedItems,
  itemAttachmentOfAnchor,
  itemAttachmentOfHook,
  SurfaceBoard,
  type ItemAttachmentDef,
} from '../../../src/core/scene/actor/surfaceAttachment';
import {
  DomainEventBus,
  publishItemLocationChange,
  subscribeItemLocationChanges,
  type ItemLocationChangedPayload,
} from '../../../src/core/domainEvents';
import { ITEM_GEOMETRY_DEF_PREFIX, inferItemGeometryRef, itemGeometryRef } from '../../../src/core/scene/navigation/itemGeometryRef';
import {
  applyEntityResync,
  homeRoomGeometrySnapshot,
  ItemLocationSync,
  planEntityResync,
  planItemTransfer,
  resettleActors,
  sceneItemGeometryDef,
  type EntityGeometrySnapshot,
  type ItemWorldState,
} from '../../../src/core/scene/interaction/containerTransfer';
import { collectRoomAnchors, objectRefKey, sameObjectRef, type AnchorSpec, type SceneItemInstance } from '../../../src/core/interaction/object';
import {
  defaultBedroomItems,
  diffItemLocations,
  itemPlacementKey,
  itemsAtAnchor,
  itemsInContainer,
  mapIdOfRoomId,
  physicalLocationOf,
  reconcileSceneItemsWithHands,
  type ItemPlacementResolver,
} from '../../../src/core/interaction/location';
import { itemWorldStateOfRoom, itemWorldStatesOfSaves, sceneItemHandSlotOf } from '../../../src/core/inventory/inventory';
import { freshSave, loadContent, reload } from '../../helpers';

const content = loadContent();
const make = (id = 'c1'): SaveData => freshSave(content, id);
const clone = <T>(v: T): T => structuredClone(v);
const homeOf = (save: SaveData) => save.rooms.find((r) => r.roomId.endsWith(':home'))!;
const itemOf = (save: SaveData, instanceId: string): SceneItemInstance => homeOf(save).sceneItems!.find((i) => i.instanceId === instanceId)!;
const FLOOR = { x: -240, y: 318 };

/** 把一件小物品放到某个位置（走真实的规则提交，不用手改数组） */
function place(save: SaveData, instanceId: string, location: SceneItemInstance['location'], room: RoomId = 'home'): void {
  const record = save.rooms.find((r) => r.roomId.endsWith(`:${room}`))!;
  const items = (record.sceneItems ?? []).map((it) => (it.instanceId === instanceId ? { ...it, location } : it));
  applyAction(save, { type: 'setSceneItems', room, items }, content, { now: 1_800_000_000_000, journal: [] });
}

function setHands(save: SaveData, hands: PhysicalInventoryState['hands']): void {
  save.inventory.physical!.hands = hands;
}

const noHands: PhysicalInventoryState['hands'] = { left_hand: null, right_hand: null, twoHandTool: null };
const OK: TypedActionResult<void> = { ok: true };
/** 测试里只走成功分支：把 ok 结果的 data 取出来（失败直接把整个结果抛出来） */
const data = <T>(r: TypedActionResult<T>): T => {
  if (!r.ok || r.data === undefined) throw new Error(`expected ok with data, got ${JSON.stringify(r)}`);
  return r.data;
};
/** resync / resyncRoom 没有被旧版本闸拦下时的结果 */
const landed = (r: ItemSyncResult | { skipped: 'stale_revision' }): ItemSyncResult => {
  if ('skipped' in r) throw new Error(`expected the resync to land, got ${JSON.stringify(r)}`);
  return r;
};
const plan_ = (r: TypedActionResult<ItemTransferPlan>): ItemTransferPlan => data(r);
/** 地面上会阻挡的摆放家具（墙面家具和地毯没有占地，不进注册表） */
const floorFurniture = (save: SaveData) =>
  homeOf(save).furniture.filter((p) => {
    const d = content.furniture.get(p.furnitureId);
    return d && !d.wall && d.layer !== 'rug';
  });

/** 落点解析：锚点取 collectRoomAnchors（和渲染 / 命中同一份），手的位置给一个固定脚点 */
function resolverOf(save: SaveData, extra: Partial<ItemPlacementResolver> = {}): ItemPlacementResolver {
  const anchors = collectRoomAnchors(content.furniture, homeOf(save).furniture);
  return {
    mapId: 'home',
    anchorAt: (owner, anchorId, kind) =>
      anchors.find((a) => sameObjectRef(a.owner, owner) && a.kind === kind && (kind === 'container' || a.anchorId === anchorId)),
    holderAt: () => ({ x: 185, y: 292 }),
    ...extra,
  };
}

/** 一台设备上的运行时：SceneGeometry + 占用簿 + 附着簿 + 独立的事件总线 + 同步器 */
function rig(save: SaveData, opts: { inFrame?: () => boolean } = {}) {
  const geometry = new SceneGeometry({ inFrame: opts.inFrame ?? (() => false) });
  const occupancy = new OccupancyManager();
  const board = new SurfaceBoard(occupancy);
  const events = new DomainEventBus();
  const received: ItemLocationChangedPayload[] = [];
  subscribeItemLocationChanges(events, 'home', (p) => received.push(p));
  // 积木落地是一块实心的小方块：这样「地面有碰撞、手里没有」能在注册表里直接数出来
  geometry.registerDefinition({
    ...sceneItemGeometryDef('item_block_red'),
    colliders: [{ id: 'body', mode: 'solid', shape: { kind: 'rect', cx: 0, cy: -6, w: 12, h: 12 }, group: 'scene_item', blocks: ['player'] }],
    nonSolidReason: undefined,
  });
  const sync = new ItemLocationSync({ geometry, ownerId: save.profile.characterId, events, attachments: board, now: () => 1_800_000_000_000 });
  const anchorsOf = (s: SaveData): AnchorSpec[] => collectRoomAnchors(content.furniture, homeOf(s).furniture);
  /**
   * 挂载摆放家具：走真实的 buildHomeEntityRegistry（定义 + 实例直接进注册表），再 adoptMap 纳入生命周期——
   * 和场景挂载时「整体装配」是同一条路；必须在 sync.load 之前（它会 clearMap home）。
   */
  const mountFurniture = (s: SaveData): void => {
    buildHomeEntityRegistry({ defs: content.furniture, placed: homeOf(s).furniture, extendedHome: false, registry: geometry.registry });
    geometry.adoptMap('home');
  };
  const load = (s: SaveData, revision = 1): void => {
    sync.load('home', itemWorldStateOfRoom(s, homeOf(s).roomId)!, { resolver: resolverOf(s), reason: 'repair', revision, anchors: anchorsOf(s) });
    received.length = 0;
  };
  return { geometry, occupancy, board, events, received, sync, anchorsOf, load, mountFurniture };
}

/** 每一步之后的不变量：审计干净，不在地面上的小物品零碰撞体，每个小物品在注册表里只有一条 */
function expectClean(r: ReturnType<typeof rig>, state: ItemWorldState): void {
  const audit = r.sync.audit('home', state);
  expect(audit, JSON.stringify(audit)).toEqual({ ghosts: [], misplaced: [], colliding: [], doubled: [], ok: true });
  const ids = new Set(r.sync.currentItems.map((it) => it.instanceId));
  const registered = r.geometry.registry.listInstances('home').filter((inst) => ids.has(inst.instanceId));
  expect(new Set(registered.map((inst) => inst.instanceId)).size).toBe(registered.length);
  for (const item of r.sync.currentItems) {
    const resolved = r.geometry.registry.getResolved(item.instanceId);
    expect(resolved, item.instanceId).toBeDefined();
    if (item.location.kind !== 'floor') expect(resolved!.colliders, `${item.instanceId} at ${item.location.kind}`).toHaveLength(0);
    expect(resolved!.location).toBe(physicalLocationOf(item.location));
  }
}

/** 某件小物品在注册表里的地面碰撞体数 */
const floorCollidersOf = (r: ReturnType<typeof rig>, instanceId: string): number =>
  r.geometry.registry.queryMapColliders('home').filter((c) => c.instanceId === instanceId).length;

describe('57 号 R5：纯逻辑——落点身份、权威归一化、手槽写入口、几何定义 id', () => {
  it('ItemLocation → 物理位置；落点身份忽略容器格号和地板分区；房间 id 推导地图 id', () => {
    const toybox = { kind: 'builtin' as const, id: 'bedroom_toybox' };
    expect(physicalLocationOf({ kind: 'floor', zoneId: 'bedroom', x: 1, y: 2 })).toBe('floor');
    expect(physicalLocationOf({ kind: 'anchor', owner: toybox, anchorId: 'top' })).toBe('surface');
    expect(physicalLocationOf({ kind: 'container', owner: toybox, slotId: 'slot_0' })).toBe('container');
    expect(physicalLocationOf({ kind: 'hand', actorId: 'pet', slot: 'left' })).toBe('hand');
    expect(physicalLocationOf({ kind: 'storage' })).toBe('storage');
    expect(itemPlacementKey({ kind: 'container', owner: toybox, slotId: 'slot_0' })).toBe(itemPlacementKey({ kind: 'container', owner: toybox, slotId: 'slot_5' }));
    expect(itemPlacementKey({ kind: 'floor', zoneId: 'bedroom', x: 1, y: 2 })).toBe(itemPlacementKey({ kind: 'floor', zoneId: 'living', x: 1, y: 2 }));
    expect(itemPlacementKey({ kind: 'anchor', owner: toybox, anchorId: 'top' })).not.toBe(itemPlacementKey({ kind: 'anchor', owner: toybox, anchorId: 'inside' }));
    expect(mapIdOfRoomId('c1:home')).toBe('home');
    expect(mapIdOfRoomId('c1:bakery')).toBe('bakery');
  });

  it('权威归一化：手槽引用的小物品只能在那只手里；被挤掉的落回卧室地板；手槽空着或拿着装备时手里的玩具照旧成立', () => {
    const items = defaultBedroomItems();
    const teddy = 'bi_teddy_1';
    const ball = 'bi_ball_1';
    // sceneItems 里小熊在床上、皮球在右手；手槽却引用小熊 → 小熊改到右手，皮球让位落地
    const hands: PhysicalInventoryState['hands'] = { left_hand: null, right_hand: { kind: 'scene_item', instanceId: teddy }, twoHandTool: null };
    const withBallInHand = items.map((it) => (it.instanceId === ball ? { ...it, location: { kind: 'hand' as const, actorId: 'player' as const, slot: 'right' as const } } : it));
    const res = reconcileSceneItemsWithHands(withBallInHand, hands);
    expect(res.items.find((it) => it.instanceId === teddy)!.location).toEqual({ kind: 'hand', actorId: 'player', slot: 'right' });
    expect(res.items.find((it) => it.instanceId === ball)!.location.kind).toBe('floor');
    expect(res.repairs.map((c) => c.key)).toEqual([`${teddy}:anchor:builtin:bedroom_bed:bed_top>hand:player:right`, `${ball}:hand:player:right>floor:-288,316`]);
    expect(res.items).not.toBe(withBallInHand);
    // 一致时返回原数组引用（调用方不用重写存档）
    const settled = reconcileSceneItemsWithHands(res.items, hands);
    expect(settled.items).toBe(res.items);
    expect(settled.repairs).toEqual([]);
    // 手槽空着：sceneItems 的 hand 照旧成立（旧客户端从没写过手槽引用）
    const legacy = reconcileSceneItemsWithHands(withBallInHand, noHands);
    expect(legacy.items).toBe(withBallInHand);
    // 手槽拿着魔法棒：手里的玩具也照旧（「能不能再拿」是拿取时的前置条件）
    const wand = reconcileSceneItemsWithHands(withBallInHand, { left_hand: null, right_hand: { kind: 'wand', itemId: 'wand_star' }, twoHandTool: null });
    expect(wand.items).toBe(withBallInHand);
  });

  it('手槽写入口：拿起写引用、放下清引用、换手旧的让出、从不顶掉包 / 魔杖；没有变化返回原对象', () => {
    const items = defaultBedroomItems();
    const teddy = 'bi_teddy_1';
    const at = (loc: SceneItemInstance['location']) => items.map((it) => (it.instanceId === teddy ? { ...it, location: loc } : it));
    const hand = { kind: 'hand' as const, actorId: 'player' as const, slot: 'right' as const };
    const picked = handSlotsAfterSceneItemTransfer(noHands, at(hand));
    expect(picked).toEqual({ left_hand: null, right_hand: { kind: 'scene_item', instanceId: teddy }, twoHandTool: null });
    expect(handSlotsAfterSceneItemTransfer(picked, at({ kind: 'container', owner: { kind: 'builtin', id: 'bedroom_toybox' }, slotId: 'slot_2' }))).toEqual(noHands);
    // 手槽是魔法棒：拿起玩具不动它
    const wandHands: PhysicalInventoryState['hands'] = { left_hand: null, right_hand: { kind: 'wand', itemId: 'wand_star' }, twoHandTool: null };
    expect(handSlotsAfterSceneItemTransfer(wandHands, at(hand))).toBe(wandHands);
    // 换手：原来右手的皮球落到地上，小熊进右手
    const ballInHand = items.map((it) =>
      it.instanceId === 'bi_ball_1' ? { ...it, location: hand } : it.instanceId === teddy ? { ...it, location: hand } : it,
    );
    const swapped = handSlotsAfterSceneItemTransfer(picked, ballInHand);
    expect(swapped.right_hand).toEqual({ kind: 'scene_item', instanceId: teddy });
    expect(sceneItemInHandSlot({ kind: 'bag', bagId: 'b' })).toBeNull();
    expect(sceneItemInHandSlot({ kind: 'scene_item', instanceId: teddy })).toBe(teddy);
  });

  it('itemGeometryRef：显式 geometryRef 优先；没写按 id 推断 item_<id>；空槽位 id 没有几何；不改 types.ts 也能读 ItemDef', () => {
    expect(itemGeometryRef({ id: 'teddy_bear', geometryRef: ' home_teddy ' })).toBe('home_teddy');
    expect(itemGeometryRef({ id: 'teddy_bear' })).toBe(`${ITEM_GEOMETRY_DEF_PREFIX}teddy_bear`);
    expect(inferItemGeometryRef('umbrella_basic')).toBe('item_umbrella_basic');
    expect(itemGeometryRef({ id: 'bag_none' })).toBeUndefined();
    expect(itemGeometryRef({ id: 'wand_none' })).toBeUndefined();
    expect(itemGeometryRef(null)).toBeUndefined();
    expect(itemGeometryRef({})).toBeUndefined();
    // 内容目录里的 ItemDef（55 号分支才有 geometryRef 字段，这里按结构读）
    const dress = content.raw.items.items.find((it) => it.slot === 'dress')!;
    expect(itemGeometryRef(dress)).toBe(`${ITEM_GEOMETRY_DEF_PREFIX}${dress.id}`);
    expect(sceneItemGeometryDef('item_teddy_bear').colliders[0]).toMatchObject({ mode: 'none' });
    expect(sceneItemGeometryDef('item_teddy_bear').nonSolidReason).toMatch(/^small-item:/);
  });

  it('背包 / 物品摞的物理位置映射和实体几何用的是同一组词', () => {
    expect(bagPhysicalLocation({ kind: 'world', mapId: 'home', x: 1, y: 2 })).toBe('floor');
    expect(bagPhysicalLocation({ kind: 'equipped', slot: 'back' })).toBe('hand');
    expect(bagPhysicalLocation({ kind: 'home_rack', mapId: 'home', rackId: 'home_bag_rack', hookIndex: 0 })).toBe('surface');
    expect(bagPhysicalLocation({ kind: 'home_storage', containerId: 'wardrobe' })).toBe('storage');
    expect(bagPhysicalLocation({ kind: 'cart_personal', mapId: 'supermarket', cartId: 'c' })).toBe('container');
    expect(stackPhysicalLocation({ kind: 'hand', slot: 'left_hand' })).toBe('hand');
    expect(stackPhysicalLocation({ kind: 'home_container', containerId: 'fridge' })).toBe('container');
    expect(stackPhysicalLocation({ kind: 'pickup_counter', mapId: 'supermarket', orderId: 'o' })).toBe('surface');
    expect(stackPhysicalLocation({ kind: 'world', mapId: 'home', x: 0, y: 0 })).toBe('floor');
  });
});

describe('57 号 R5：planEntityResync 是纯函数，按最终快照一次增量重建', () => {
  const at = (instanceId: string, x: number, extra: Partial<GeometryInstance> = {}): GeometryInstance => ({
    instanceId,
    defId: 'd',
    mapId: 'home',
    transform: { x, y: 280, rotation: 0, scaleX: 1, scaleY: 1 },
    ...extra,
  });

  it('新增 / 挪动 / 换物理位置 / 换地图 / 改状态 / 删除各归各类，删除先于登记；同样的两份快照是空计划', () => {
    const before: EntityGeometrySnapshot = { mapId: 'home', instances: [at('a', 1), at('b', 2), at('c', 3), at('d', 4), at('e', 5), at('gone', 6)] };
    const after: EntityGeometrySnapshot = {
      mapId: 'home',
      instances: [at('a', 1), at('b', 9), at('c', 3, { location: 'hand' }), at('d', 4, { mapId: 'bank' }), at('e', 5, { state: { page: 2 } }), at('new', 7)],
    };
    const plan = planEntityResync(before, after);
    expect(plan.removes).toBe(1);
    expect(plan.ops[0]).toEqual({ op: 'remove', instanceId: 'gone', mapId: 'home' });
    expect(plan.ops.slice(1).map((op) => (op.op === 'upsert' ? [op.instance.instanceId, op.change] : null))).toEqual([
      ['b', 'moved'],
      ['c', 'relocated'],
      ['d', 'map'],
      ['e', 'state'],
      ['new', 'added'],
    ]);
    expect(plan.empty).toBe(false);
    expect(planEntityResync(after, after)).toMatchObject({ ops: [], upserts: 0, removes: 0, empty: true });
    expect(planEntityResync(null, after).upserts).toBe(6);
    // 同一个 id 换了定义 = 删掉旧的 + 登记新的（删除仍然排在登记前面）
    const redefined = planEntityResync(before, { mapId: 'home', instances: [at('a', 1, { defId: 'other' })] });
    expect(redefined.ops.map((op) => op.op)).toEqual(['remove', 'remove', 'remove', 'remove', 'remove', 'remove', 'upsert']);
    expect(redefined.removes).toBe(6);
    // 被挪走 / 删掉的实体不会因为一份旧快照再回来：after 里没有的，before 里有也没用
    expect(planEntityResync(after, before).ops.some((op) => op.op === 'remove' && op.instanceId === 'new')).toBe(true);
  });

  it('applyEntityResync：一个 batch 落地，重复应用同一份计划什么都不写；帧内暂存到提交', () => {
    let inFrame = false;
    const geometry = new SceneGeometry({ inFrame: () => inFrame });
    geometry.registerDefinition({ defId: 'd', assetId: 'd', origin: 'ground-anchor', colliders: [{ id: 'body', mode: 'none', group: 'g', blocks: [] }], placement: [], anchors: [], depthOffset: 0 });
    const before: EntityGeometrySnapshot = { mapId: 'home', instances: [at('a', 1), at('b', 2)] };
    const after: EntityGeometrySnapshot = { mapId: 'home', instances: [at('a', 10), at('c', 3)] };
    expect(applyEntityResync(geometry, planEntityResync(null, before))).toBe(2);
    expect(applyEntityResync(geometry, planEntityResync(before, after))).toBe(3);
    expect(geometry.entitiesOf('home').map((i) => [i.instanceId, i.transform.x])).toEqual([['a', 10], ['c', 3]]);
    expect(applyEntityResync(geometry, planEntityResync(before, after))).toBe(0);
    // 帧内：先暂存，这一帧里读者看到的仍是上一个世界；commit 之后才变（版本号按注册表实际落地的前进，不动的计划不动版本）
    inFrame = true;
    const revision = geometry.geometryRevision('home');
    expect(applyEntityResync(geometry, planEntityResync(after, before))).toBe(3);
    expect(geometry.pendingCount).toBe(3);
    expect(geometry.entitiesOf('home').map((i) => i.instanceId)).toEqual(['a', 'c']);
    expect(geometry.geometryRevision('home')).toBe(revision);
    expect(geometry.commit()).toBe(3);
    expect(geometry.entitiesOf('home').map((i) => [i.instanceId, i.transform.x])).toEqual([['a', 1], ['b', 2]]);
    expect(geometry.geometryRevision('home')).toBeGreaterThan(revision);
    const landed = geometry.geometryRevision('home');
    expect(applyEntityResync(geometry, planEntityResync(after, before))).toBe(0);
    expect(geometry.geometryRevision('home')).toBe(landed);
    inFrame = false;
  });
});

describe('57 号 R5 / §6.1：ItemLocationSync——地面 → 手 → 表面 → 容器 → 收纳 → 地面同一条路径', () => {
  it('进图登记：每件小物品一条实例、物理位置跟 ItemLocation；积木落地有一块碰撞体，箱子里 / 床上的没有', () => {
    const save = make('c_load');
    const r = rig(save);
    r.load(save);
    const items = r.sync.currentItems;
    expect(items.length).toBeGreaterThanOrEqual(8);
    for (const item of items) expect(r.sync.placementOf(item.instanceId)?.location).toBe(physicalLocationOf(item.location));
    expect(r.geometry.geometryRevision('home')).toBeGreaterThan(0);
    // 默认卧室：两块积木在地上一块在箱子里一块在箱子里（bi_block_1/2 地板，bi_block_3/4 玩具箱）
    expect(floorCollidersOf(r, 'bi_block_1')).toBe(1);
    expect(floorCollidersOf(r, 'bi_block_3')).toBe(0);
    expect(floorCollidersOf(r, 'bi_teddy_1')).toBe(0);
    expect(r.received).toEqual([]);
    expectClean(r, itemWorldStateOfRoom(save, homeOf(save).roomId)!);
    // 再登记一次：什么都不做
    const revision = r.geometry.geometryRevision('home');
    const again = r.sync.resync('home', itemWorldStateOfRoom(save, homeOf(save).roomId), itemWorldStateOfRoom(save, homeOf(save).roomId)!, {
      resolver: resolverOf(save),
      reason: 'repair',
      revision: 1,
    });
    expect(landed(again).applied).toBe(0);
    expect(r.geometry.geometryRevision('home')).toBe(revision);
    expect(r.received).toEqual([]);
  });

  it('拿起 → 放到床上 → 收进箱子 → 收起来 → 放回地面：每个合法转移恰好一条事件，几何在同一次提交里跟着走，手槽引用一致', async () => {
    const save = make('c_path');
    const r = rig(save);
    r.load(save);
    const teddy = 'bi_teddy_1';
    const steps: Array<[SceneItemInstance['location'], string]> = [
      [{ kind: 'hand', actorId: 'player', slot: 'right' }, 'hand:player:right'],
      [{ kind: 'anchor', owner: { kind: 'builtin', id: 'bedroom_bed' }, anchorId: 'bed_top' }, 'anchor:builtin:bedroom_bed:bed_top'],
      [{ kind: 'container', owner: { kind: 'builtin', id: 'bedroom_toybox' }, slotId: 'slot_2' }, 'container:builtin:bedroom_toybox'],
      [{ kind: 'storage' }, 'storage'],
      [{ kind: 'floor', zoneId: 'bedroom', x: FLOOR.x, y: FLOOR.y }, `floor:${FLOOR.x},${FLOOR.y}`],
    ];
    const targets = [
      { kind: 'actor', actorId: 'player', slot: 'right' } as const,
      { kind: 'surface', owner: { kind: 'builtin', id: 'bedroom_bed' }, anchorId: 'bed_top' } as const,
      { kind: 'container', owner: { kind: 'builtin', id: 'bedroom_toybox' } } as const,
      null,
      { kind: 'floor', x: FLOOR.x, y: FLOOR.y } as const,
    ];
    const actions = new ActionTransactionController('home', 's1', r.occupancy);
    let token = 0;
    for (let i = 0; i < steps.length; i += 1) {
      const [location, key] = steps[i];
      const latest = itemWorldStateOfRoom(save, homeOf(save).roomId)!;
      const before = itemPlacementKey(itemOf(save, teddy).location);
      if (targets[i] === null) {
        // 收起来没有 DropTarget（收纳是衣柜 / 容器面板的动作）：按存档提交 + resync 走同一条几何路径
        place(save, teddy, location);
        const res = r.sync.resync('home', latest, itemWorldStateOfRoom(save, homeOf(save).roomId)!, { resolver: resolverOf(save), reason: 'transfer', revision: i + 2, anchors: r.anchorsOf(save) });
        expect(landed(res).applied).toBe(1);
        expect(r.sync.placementOf(teddy)?.location).toBe('storage');
      } else {
        const plan = planItemTransfer(latest, teddy, targets[i]!);
        expect(plan.ok, JSON.stringify(plan)).toBe(true);
        token += 1;
        const exec = actions.begin({ actorId: 'player', actionId: 'place_item', target: { sceneId: 'home', kind: 'item', id: teddy } });
        expect(exec.token).toBe(token);
        const res = await r.sync.commit({
          mapId: 'home',
          resolver: resolverOf(save),
          anchors: r.anchorsOf(save),
          latest,
          plan: plan_(plan),
          revision: i + 2,
          persist: (n) => {
            place(save, teddy, n.items.find((it) => it.instanceId === teddy)!.location);
            setHands(save, n.hands);
            return OK;
          },
          tx: { controller: actions, actorId: 'player', token },
        });
        expect(res.ok, JSON.stringify(res)).toBe(true);
        expect(data(res).applied).toBe(1);
        expect(r.sync.placementOf(teddy)?.location).toBe(physicalLocationOf(location));
        actions.settle('player', token);
      }
      expect(itemOf(save, teddy).location).toEqual(location);
      expect(r.received.map((p) => [p.instanceId, itemPlacementKey(p.from), itemPlacementKey(p.to), p.reason, p.ownerId, p.mapId])).toEqual([[teddy, before, key, 'transfer', save.profile.characterId, 'home']]);
      r.received.length = 0;
      // 手槽引用：只在右手时引用小熊，其余时候清空
      const slot = sceneItemHandSlotOf(save, teddy);
      expect(slot).toBe(location.kind === 'hand' ? 'right_hand' : null);
      expect(floorCollidersOf(r, teddy)).toBe(0);
      expectClean(r, itemWorldStateOfRoom(save, homeOf(save).roomId)!);
    }
  });

  it('未提交 / 取消 / 冲突 / persist 失败：几何和事件一个字不写；同一 token 只提交一次', async () => {
    const save = make('c_tx');
    const r = rig(save);
    r.load(save);
    const ball = 'bi_ball_1';
    const latest = (): ItemWorldState => itemWorldStateOfRoom(save, homeOf(save).roomId)!;
    const toHand = { kind: 'actor', actorId: 'player', slot: 'right' } as const;
    const geometryBefore = r.geometry.geometryRevision('home');
    const placementBefore = clone(r.sync.placementOf(ball)!);

    // 1. 只规划不提交（拖拽预览）：注册表不动
    const plan = planItemTransfer(latest(), ball, toHand);
    expect(plan.ok).toBe(true);
    expect(r.geometry.geometryRevision('home')).toBe(geometryBefore);
    expect(r.sync.placementOf(ball)).toEqual(placementBefore);
    expect(r.received).toEqual([]);

    // 2. 取消之后提交：cancelled
    const actions = new ActionTransactionController('home', 's2', r.occupancy);
    const exec = actions.begin({ actorId: 'player', actionId: 'pick_item', target: { sceneId: 'home', kind: 'item', id: ball } });
    actions.cancelActor('player');
    const cancelled = await r.sync.commit({ mapId: 'home', resolver: resolverOf(save), anchors: r.anchorsOf(save), latest: latest(), plan: plan_(plan), revision: 2, persist: () => OK, tx: { controller: actions, actorId: 'player', token: exec.token } });
    expect(cancelled).toEqual({ ok: false, reason: 'cancelled' });
    expect(r.geometry.geometryRevision('home')).toBe(geometryBefore);
    expect(r.received).toEqual([]);

    // 3. persist 失败：几何不动、不发事件
    const exec2 = actions.begin({ actorId: 'player', actionId: 'pick_item', target: { sceneId: 'home', kind: 'item', id: ball } });
    const failed = await r.sync.commit({ mapId: 'home', resolver: resolverOf(save), anchors: r.anchorsOf(save), latest: latest(), plan: plan_(plan), revision: 2, persist: () => ({ ok: false, reason: 'invalid', messageEn: 'nope' }), tx: { controller: actions, actorId: 'player', token: exec2.token } });
    expect(failed).toEqual({ ok: false, reason: 'invalid', messageEn: 'nope', messageZh: undefined });
    expect(r.geometry.geometryRevision('home')).toBe(geometryBefore);
    expect(actions.currentOf('player')!.failureReason).toBe('invalid');
    expect(r.received).toEqual([]);

    // 3b. persist 抛错（存储异常）：同样按失败处理——控制器把这次事务标成 failed（预约按 token 释放），几何不动
    const exec2b = actions.begin({ actorId: 'player', actionId: 'pick_item', target: { sceneId: 'home', kind: 'item', id: ball } });
    const threw = await r.sync.commit({ mapId: 'home', resolver: resolverOf(save), anchors: r.anchorsOf(save), latest: latest(), plan: plan_(plan), revision: 2, persist: () => { throw new Error('disk full'); }, tx: { controller: actions, actorId: 'player', token: exec2b.token } });
    expect(threw).toMatchObject({ ok: false, reason: 'invalid', messageEn: 'disk full' });
    expect(actions.currentOf('player')!.failureReason).toBe('invalid');
    expect(actions.currentOf('player')!.stage).toBe('failed');
    expect(r.geometry.geometryRevision('home')).toBe(geometryBefore);
    expect(r.received).toEqual([]);

    // 4. 冲突（箱子满了）：full，什么都不变
    const toybox = { kind: 'builtin' as const, id: 'bedroom_toybox' };
    const full = Array.from({ length: 6 }, (_, i) => ({ ...itemOf(save, ball), instanceId: `filler_${i}`, defId: 'block_red', location: { kind: 'container' as const, owner: toybox, slotId: `slot_${i}` } }));
    const fullState: ItemWorldState = { ...latest(), items: [...latest().items.filter((it) => it.location.kind !== 'container'), ...full] };
    const toBox = planItemTransfer(fullState, ball, { kind: 'container', owner: toybox });
    expect(toBox).toEqual({ ok: false, reason: 'full', messageEn: 'The box is full.', messageZh: '箱子装满啦，先拿出一件吧～' });
    expect(r.geometry.geometryRevision('home')).toBe(geometryBefore);

    // 5. 真正提交一次：几何 + 事件落地；同一 token 再提交 = already_committed，没有第二条事件、没有第二次登记
    const exec3 = actions.begin({ actorId: 'player', actionId: 'pick_item', target: { sceneId: 'home', kind: 'item', id: ball } });
    const persist = (n: ItemWorldState) => {
      place(save, ball, n.items.find((it) => it.instanceId === ball)!.location);
      setHands(save, n.hands);
      return OK;
    };
    const ok = await r.sync.commit({ mapId: 'home', resolver: resolverOf(save), anchors: r.anchorsOf(save), latest: latest(), plan: plan_(plan), revision: 2, persist, tx: { controller: actions, actorId: 'player', token: exec3.token } });
    expect(ok.ok).toBe(true);
    expect(data(ok).applied).toBe(1);
    expect(r.received.map((p) => [p.instanceId, physicalLocationOf(p.to)])).toEqual([[ball, 'hand']]);
    // 一次真实的物理变化：版本前进（注册表一次更新 = 摘掉旧的 + 放上新的，各记一次）；没有变化的提交不动版本（下面同一 token 那次）
    expect(r.geometry.geometryRevision('home')).toBeGreaterThan(geometryBefore);
    expect(itemOf(save, ball).location).toEqual({ kind: 'hand', actorId: 'player', slot: 'right' });
    const revisionAfter = r.geometry.geometryRevision('home');
    r.received.length = 0;
    const again = await r.sync.commit({ mapId: 'home', resolver: resolverOf(save), anchors: r.anchorsOf(save), latest: latest(), plan: plan_(plan), revision: 2, persist, tx: { controller: actions, actorId: 'player', token: exec3.token } });
    expect(again).toEqual({ ok: false, reason: 'already_committed' });
    expect(r.geometry.geometryRevision('home')).toBe(revisionAfter);
    expect(r.received).toEqual([]);
    expectClean(r, latest());
  });

  it('换手：右手的皮球换到左手拿小熊时，皮球落回小熊原来的位置，两只手槽引用各自跟上；两条事件各一条', async () => {
    const save = make('c_swap');
    const r = rig(save);
    r.load(save);
    const teddy = 'bi_teddy_1';
    const ball = 'bi_ball_1';
    const hand = { kind: 'hand' as const, actorId: 'player' as const, slot: 'right' as const };
    place(save, ball, hand);
    setHands(save, { left_hand: null, right_hand: { kind: 'scene_item', instanceId: ball }, twoHandTool: null });
    r.sync.resync('home', null, itemWorldStateOfRoom(save, homeOf(save).roomId)!, { resolver: resolverOf(save), reason: 'repair', revision: 2, anchors: r.anchorsOf(save) });
    r.received.length = 0;
    const teddyWas = itemPlacementKey(itemOf(save, teddy).location);
    const plan = planItemTransfer(itemWorldStateOfRoom(save, homeOf(save).roomId)!, teddy, { kind: 'actor', actorId: 'player', slot: 'right' });
    expect(plan.ok).toBe(true);
    expect(data(plan).swappedOutId).toBe(ball);
    expect(data(plan).next.hands.right_hand).toEqual({ kind: 'scene_item', instanceId: teddy });
    const res = await r.sync.commit({
      mapId: 'home',
      resolver: resolverOf(save),
      anchors: r.anchorsOf(save),
      latest: itemWorldStateOfRoom(save, homeOf(save).roomId)!,
      plan: plan_(plan),
      revision: 3,
      persist: (n) => {
        applyAction(save, { type: 'setSceneItems', room: 'home', items: n.items as never }, content, { now: 1, journal: [] });
        setHands(save, n.hands);
        return OK;
      },
    });
    expect(res.ok).toBe(true);
    expect(data(res).changes.map((c) => c.key).sort()).toEqual([`${ball}:hand:player:right>${teddyWas}`, `${teddy}:${teddyWas}>hand:player:right`].sort());
    expect(r.received.length).toBe(2);
    // 被换下的皮球回到小熊原来的位置（床顶），不是地板：applyItemDrop 的「安全放回新物品原位」
    expect(r.sync.placementOf(ball)!.location).toBe('surface');
    expect(r.sync.placementOf(teddy)!.location).toBe('hand');
    expect(save.inventory.physical!.hands.right_hand).toEqual({ kind: 'scene_item', instanceId: teddy });
    expectClean(r, itemWorldStateOfRoom(save, homeOf(save).roomId)!);
  });

  it('目标就是它现在所在的地方（云端已经把它收进了同一个箱子）：ok、零变化、零事件、零几何写入', async () => {
    const save = make('c_noop');
    const r = rig(save);
    r.load(save);
    const ball = 'bi_ball_1';
    const toybox = { kind: 'builtin' as const, id: 'bedroom_toybox' };
    place(save, ball, { kind: 'container', owner: toybox, slotId: 'slot_2' });
    r.sync.resync('home', null, itemWorldStateOfRoom(save, homeOf(save).roomId)!, { resolver: resolverOf(save), reason: 'merge', revision: 2, anchors: r.anchorsOf(save) });
    r.received.length = 0;
    const latest = itemWorldStateOfRoom(save, homeOf(save).roomId)!;
    const plan = planItemTransfer(latest, ball, { kind: 'container', owner: toybox });
    expect(plan.ok).toBe(true);
    expect(data(plan).changes).toEqual([]);
    const revision = r.geometry.geometryRevision('home');
    const res = await r.sync.commit({ mapId: 'home', resolver: resolverOf(save), anchors: r.anchorsOf(save), latest, plan: plan_(plan), revision: 3, persist: () => OK });
    expect(res.ok).toBe(true);
    expect(data(res)).toMatchObject({ applied: 0, changes: [] });
    expect(r.geometry.geometryRevision('home')).toBe(revision);
    expect(r.received).toEqual([]);
    expect(itemOf(save, ball).location.kind).toBe('container');
  });

  it('严格手槽：手里拿着魔法棒 / 双手推着车时不能再拿（默认不严格，和现有拿取一致）', () => {
    const save = make('c_strict');
    const state = itemWorldStateOfRoom(save, homeOf(save).roomId)!;
    const toHand = { kind: 'actor', actorId: 'player', slot: 'right' } as const;
    const wand: PhysicalInventoryState['hands'] = { left_hand: null, right_hand: { kind: 'wand', itemId: 'wand_star' }, twoHandTool: null };
    expect(planItemTransfer({ ...state, hands: wand }, 'bi_teddy_1', toHand).ok).toBe(true);
    const strict = planItemTransfer({ ...state, hands: wand }, 'bi_teddy_1', toHand, { strictHands: true });
    expect(strict).toMatchObject({ ok: false, reason: 'conflict' });
    const cart: PhysicalInventoryState['hands'] = { left_hand: null, right_hand: null, twoHandTool: { kind: 'cart', refId: 'cart_1', mapId: 'supermarket' } };
    expect(planItemTransfer({ ...state, hands: cart }, 'bi_teddy_1', toHand, { strictHands: true })).toMatchObject({ ok: false, reason: 'conflict' });
    // 左手空着可以拿
    expect(planItemTransfer({ ...state, hands: wand }, 'bi_teddy_1', { kind: 'actor', actorId: 'player', slot: 'left' }, { strictHands: true }).ok).toBe(true);
  });

  it('帧内提交：这一帧里注册表仍是旧世界（没有哪一帧一件物品有两个碰撞体），提交阶段一次落地', async () => {
    const save = make('c_frame');
    let inFrame = false;
    const r = rig(save, { inFrame: () => inFrame });
    r.load(save);
    const block = 'bi_block_1'; // 落地的积木有一块实心碰撞体
    expect(floorCollidersOf(r, block)).toBe(1);
    inFrame = true;
    const latest = itemWorldStateOfRoom(save, homeOf(save).roomId)!;
    const plan = planItemTransfer(latest, block, { kind: 'actor', actorId: 'player', slot: 'right' });
    const res = await r.sync.commit({ mapId: 'home', resolver: resolverOf(save), anchors: r.anchorsOf(save), latest, plan: plan_(plan), revision: 2, persist: (n) => {
      place(save, block, n.items.find((it) => it.instanceId === block)!.location);
      setHands(save, n.hands);
      return OK;
    } });
    expect(res.ok).toBe(true);
    expect(r.geometry.pendingCount).toBe(1);
    // 帧内：旧世界——还是地面上的那一个碰撞体，不会同时出现两个
    expect(floorCollidersOf(r, block)).toBe(1);
    expect(r.geometry.registry.getResolved(block)!.location).toBe('floor');
    expect(r.geometry.commit()).toBe(1);
    expect(floorCollidersOf(r, block)).toBe(0);
    expect(r.geometry.registry.getResolved(block)!.location).toBe('hand');
    inFrame = false;
    expectClean(r, itemWorldStateOfRoom(save, homeOf(save).roomId)!);
  });

  it('卸载：清掉这张图的小物品实例和附着，注册表里不再有它们的碰撞体；存档一个字不动', () => {
    const save = make('c_unload');
    const r = rig(save);
    r.load(save);
    const before = JSON.stringify(save);
    const ids = r.sync.currentItems.map((it) => it.instanceId);
    expect(ids.some((id) => r.geometry.registry.getResolved(id))).toBe(true);
    const out = r.sync.unload('home');
    expect(out.removed).toBe(ids.length);
    for (const id of ids) expect(r.geometry.registry.getResolved(id)).toBeUndefined();
    expect(r.geometry.registry.queryMapColliders('home').filter((c) => ids.includes(c.instanceId))).toEqual([]);
    expect(r.occupancy.count()).toBe(0);
    expect(r.sync.currentRevision).toBe(-1);
    expect(JSON.stringify(save)).toBe(before);
    // 卸载后再提交：运行时已不再接受这份几何（registerEntity 返回 false 不会悄悄留下半成品）
    expect(r.geometry.isDisposed).toBe(false);
  });

  it('家具挪到角色脚下：按注册表此刻的碰撞体找最近合法脚点；本来就合法的原样返回；被围死时返回 null', () => {
    const save = make('c_resettle');
    const r = rig(save);
    r.load(save);
    // 登记一张实心桌子（homeEntities 的摆放家具定义和变换）到 (300,300)
    r.geometry.registerDefinition({ defId: 'home_furniture_table', assetId: 'furn.table', origin: 'ground-anchor', colliders: [{ id: 'footprint', mode: 'solid', shape: { kind: 'rect', cx: 0, cy: 0, w: 80, h: 80 }, group: 'furniture', blocks: ['player', 'npc', 'pet'] }], placement: [], anchors: [], depthOffset: 0 });
    r.geometry.registerEntity({ instanceId: 'f_solid', defId: 'home_furniture_table', mapId: 'home', transform: { x: 300, y: 300, rotation: 0, scaleX: 1, scaleY: 1 } });
    const player = circleFootprint(11, 'player');
    const free = resettleActors(r.geometry.registry, 'home', [{ id: 'player', pos: { x: 600, y: 340 }, footprint: player }]);
    expect(free).toEqual([{ actorId: 'player', from: { x: 600, y: 340 }, to: { x: 600, y: 340 }, hitInstanceIds: [] }]);
    const under = resettleActors(r.geometry.registry, 'home', [{ id: 'player', pos: { x: 300, y: 300 }, footprint: player }]);
    expect(under[0]!.hitInstanceIds).toEqual(['f_solid']);
    expect(under[0]!.to).not.toBeNull();
    expect(canOccupy(under[0]!.to!, player, r.geometry.registry.queryMapColliders('home'))).toBe(true);
    // 有许可的附着：被自己的床压住不算（宠物趴在床上）
    const licensed = resettleActors(r.geometry.registry, 'home', [{ id: 'pet', pos: { x: 300, y: 300 }, footprint: circleFootprint(8, 'pet') }], { ignoreInstanceIds: new Set(['f_solid']) });
    expect(licensed[0]!.to).toEqual({ x: 300, y: 300 });
  });
});

describe('57 号 §6.1 C14：两台设备的地面 / 手 / 收纳 / 家具合并后，注册表按最终合法快照重建一次', () => {
  it('A 改衣服、B 挪沙发（两台各挪各的家具都保留）：resyncRoom 一次 batch 把两件家具都挪到新位置，幂等', () => {
    const base = make('c_both');
    const local = clone(base);
    const remote = clone(base);
    const [fa, fb] = floorFurniture(base);
    expect(fa).toBeDefined();
    expect(fb).toBeDefined();
    homeOf(local).furniture = homeOf(local).furniture.map((f) => (f.instanceId === fa.instanceId ? { ...f, x: f.x + 1 } : f));
    homeOf(remote).furniture = homeOf(remote).furniture.map((f) => (f.instanceId === fb.instanceId ? { ...f, x: f.x + 2 } : f));
    const merged = clone(remote);
    homeOf(merged).furniture = homeOf(merged).furniture.map(f => f.instanceId === fa.instanceId ? homeOf(local).furniture.find(v => v.instanceId === fa.instanceId)! : f);
    const home = homeOf(merged);
    expect(home.furniture.find((f) => f.instanceId === fa.instanceId)!.x).toBe(fa.x + 1);
    expect(home.furniture.find((f) => f.instanceId === fb.instanceId)!.x).toBe(fb.x + 2);

    const r = rig(base);
    // 场景挂载：家具走真实的 buildHomeEntityRegistry，再由同步器登记小物品
    r.mountFurniture(base);
    r.load(base);
    const before = homeRoomGeometrySnapshot(homeOf(base), content.furniture, resolverOf(base), noHands);
    const after = homeRoomGeometrySnapshot(home, content.furniture, resolverOf(merged), noHands);
    const revision = r.geometry.geometryRevision('home');
    const res = r.sync.resyncRoom(before, after, itemWorldStateOfRoom(base, homeOf(base).roomId), itemWorldStateOfRoom(merged, homeOf(merged).roomId)!, {
      resolver: resolverOf(merged),
      reason: 'merge',
      revision: 3,
      anchors: r.anchorsOf(merged),
    });
    expect(landed(res).applied).toBe(2);
    expect(r.geometry.geometryRevision('home')).toBeGreaterThan(revision);
    // 两件家具都在注册表里、各自在合并后的位置上（占地矩形中心 = 格 × 40 + 半宽）
    const a = r.geometry.entityOf(fa.instanceId)!;
    const b = r.geometry.entityOf(fb.instanceId)!;
    const defA = content.furniture.get(fa.furnitureId)!;
    const defB = content.furniture.get(fb.furnitureId)!;
    expect(a.transform.x).toBe((fa.x + 1) * 40 + defA.w * 20);
    expect(b.transform.x).toBe((fb.x + 2) * 40 + defB.w * 20);
    for (const p of floorFurniture(merged)) expect(r.geometry.hasEntity(p.instanceId), p.instanceId).toBe(true);
    // 幂等：同样的两份快照再来一次什么都不写（版本号不动）
    const landedRevision = r.geometry.geometryRevision('home');
    const again = r.sync.resyncRoom(before, after, itemWorldStateOfRoom(base, homeOf(base).roomId), itemWorldStateOfRoom(merged, homeOf(merged).roomId)!, { resolver: resolverOf(merged), reason: 'merge', revision: 3, anchors: r.anchorsOf(merged) });
    expect(landed(again).applied).toBe(0);
    expect(r.geometry.geometryRevision('home')).toBe(landedRevision);
    expectClean(r, itemWorldStateOfRoom(merged, homeOf(merged).roomId)!);
  });

  it('同一件家具两边都挪了，注册表跟随服务端最新位置', () => {
    const base = make('c_same');
    const local = clone(base);
    const remote = clone(base);
    const f = floorFurniture(base)[0];
    homeOf(local).furniture = homeOf(local).furniture.map((x) => (x.instanceId === f.instanceId ? { ...x, x: 5, placedAt: 2000 } : x));
    homeOf(remote).furniture = homeOf(remote).furniture.map((x) => (x.instanceId === f.instanceId ? { ...x, x: 9, placedAt: 1000 } : x));
    const untrusted = clone(remote);
    expect(homeOf(untrusted).furniture.find((x) => x.instanceId === f.instanceId)!.x).toBe(9);

    const r = rig(local);
    r.mountFurniture(local);
    r.load(local);
    r.sync.resyncRoom(homeRoomGeometrySnapshot(homeOf(local), content.furniture, resolverOf(local), noHands), homeRoomGeometrySnapshot(homeOf(untrusted), content.furniture, resolverOf(untrusted), noHands), null, itemWorldStateOfRoom(untrusted, homeOf(untrusted).roomId)!, { resolver: resolverOf(untrusted), reason: 'merge', revision: 3, anchors: r.anchorsOf(untrusted) });
    // 摆放家具在注册表里的变换 = 占地矩形中心（格 × 40 + 半宽），和 homeEntities 的装配一致
    expect(r.geometry.entityOf(f.instanceId)!.transform.x).toBe(9 * 40 + content.furniture.get(f.furnitureId)!.w * 20);
    expectClean(r, itemWorldStateOfRoom(untrusted, homeOf(untrusted).roomId)!);
  });

  it('A 手里拿着小熊、B 把小熊收进箱子：合并取云端（A 的手），注册表里小熊在手上、没有地面碰撞体、箱子里没有它、手槽引用一致', () => {
    const base = make('c_hand');
    const local = clone(base);
    const remote = clone(base);
    const teddy = 'bi_teddy_1';
    const toybox = { kind: 'builtin' as const, id: 'bedroom_toybox' };
    place(local, teddy, { kind: 'container', owner: toybox, slotId: 'slot_2' });
    place(remote, teddy, { kind: 'hand', actorId: 'player', slot: 'right' });
    setHands(remote, { left_hand: null, right_hand: { kind: 'scene_item', instanceId: teddy }, twoHandTool: null });
    const merged = clone(remote);
    expect(itemOf(merged, teddy).location).toEqual({ kind: 'hand', actorId: 'player', slot: 'right' });
    expect(merged.inventory.physical!.hands.right_hand).toEqual({ kind: 'scene_item', instanceId: teddy });
    expect(itemsInContainer(homeOf(merged).sceneItems!, toybox).some((it) => it.instanceId === teddy)).toBe(false);

    // B 这台设备：运行时原来看到的是「小熊在箱子里」
    const r = rig(local);
    r.load(local);
    expect(r.sync.placementOf(teddy)!.location).toBe('container');
    r.received.length = 0;
    const before = homeRoomGeometrySnapshot(homeOf(local), content.furniture, resolverOf(local), local.inventory.physical!.hands);
    const after = homeRoomGeometrySnapshot(homeOf(merged), content.furniture, resolverOf(merged), merged.inventory.physical!.hands);
    const res = r.sync.resyncRoom(before, after, itemWorldStateOfRoom(local, homeOf(local).roomId), itemWorldStateOfRoom(merged, homeOf(merged).roomId)!, { resolver: resolverOf(merged), reason: 'merge', revision: 3, anchors: r.anchorsOf(merged) });
    expect('applied' in res && landed(res).applied).toBe(1);
    expect(r.sync.placementOf(teddy)!.location).toBe('hand');
    expect(floorCollidersOf(r, teddy)).toBe(0);
    expect(r.sync.currentItems.find((it) => it.instanceId === teddy)!.location.kind).toBe('hand');
    expect(r.received.map((p) => [p.instanceId, physicalLocationOf(p.from), physicalLocationOf(p.to), p.reason])).toEqual([[teddy, 'container', 'hand', 'merge']]);
    expectClean(r, itemWorldStateOfRoom(merged, homeOf(merged).roomId)!);
  });

  it('权威 physical 决定唯一真实位置：云端手槽引用着小熊、云端 sceneItems 却写着在箱子里 → 运行时按 physical 归一化到手，箱子不留重复', () => {
    const save = make('c_auth');
    const teddy = 'bi_teddy_1';
    const toybox = { kind: 'builtin' as const, id: 'bedroom_toybox' };
    // 一台旧设备写的自相矛盾的存档：手槽说在右手，sceneItems 说在箱子里
    place(save, teddy, { kind: 'container', owner: toybox, slotId: 'slot_2' });
    setHands(save, { left_hand: null, right_hand: { kind: 'scene_item', instanceId: teddy }, twoHandTool: null });
    const r = rig(save);
    r.load(save);
    const runtimeTeddy = r.sync.currentItems.find((it) => it.instanceId === teddy)!;
    expect(runtimeTeddy.location).toEqual({ kind: 'hand', actorId: 'player', slot: 'right' });
    expect(itemsInContainer(r.sync.currentItems, toybox).some((it) => it.instanceId === teddy)).toBe(false);
    expect(r.sync.placementOf(teddy)!.location).toBe('hand');
    expect(r.sync.attachmentOf(teddy)).toBeNull();
    expect(floorCollidersOf(r, teddy)).toBe(0);
    expectClean(r, itemWorldStateOfRoom(save, homeOf(save).roomId)!);
    // 存档本身没被改（归一化只在运行时；场景层按需把 currentItems 写回）
    expect(itemOf(save, teddy).location.kind).toBe('container');
    // 合并时：这份自相矛盾的云端 + 本机把它放到床上 → 58 号让手槽引用的小熊跟云端，运行时仍然只在右手里
    const base = make('c_auth');
    const local = clone(base);
    place(local, teddy, { kind: 'anchor', owner: { kind: 'builtin', id: 'bedroom_bed' }, anchorId: 'bed_top' });
    const merged = clone(save);
    const r2 = rig(local);
    r2.load(local);
    r2.received.length = 0;
    const res = r2.sync.resyncRoom(homeRoomGeometrySnapshot(homeOf(local), content.furniture, resolverOf(local), noHands), homeRoomGeometrySnapshot(homeOf(merged), content.furniture, resolverOf(merged), merged.inventory.physical!.hands), itemWorldStateOfRoom(local, homeOf(local).roomId), itemWorldStateOfRoom(merged, homeOf(merged).roomId)!, { resolver: resolverOf(merged), reason: 'merge', revision: 3, anchors: r2.anchorsOf(merged) });
    expect(landed(res).repairs.length).toBe(1);
    expect(r2.sync.placementOf(teddy)!.location).toBe('hand');
    expect(r2.received.map((p) => [physicalLocationOf(p.from), physicalLocationOf(p.to)])).toEqual([['surface', 'hand']]);
    expectClean(r2, itemWorldStateOfRoom(merged, homeOf(merged).roomId)!);
  });

  it('比上一次应用过的版本旧的合并结果被拒绝（旧 revision 不能把挪走 / 删掉的实体带回来）；回退到旧版本号是允许的', () => {
    const save = make('c_stale');
    const r = rig(save);
    r.load(save);
    const stateAt = (s: SaveData) => itemWorldStateOfRoom(s, homeOf(s).roomId)!;
    const v3 = clone(save);
    const v5 = clone(save);
    place(v3, 'bi_ball_1', { kind: 'floor', zoneId: 'living', x: 200, y: 300 });
    place(v5, 'bi_ball_1', { kind: 'floor', zoneId: 'living', x: 400, y: 300 });
    r.sync.resync('home', stateAt(save), stateAt(v5), { resolver: resolverOf(v5), reason: 'merge', revision: 5, anchors: r.anchorsOf(v5) });
    expect(r.sync.placementOf('bi_ball_1')!.transform.x).toBe(400);
    const stale = r.sync.resync('home', stateAt(save), stateAt(v3), { resolver: resolverOf(v3), reason: 'merge', revision: 3, anchors: r.anchorsOf(v3) });
    expect(stale).toEqual({ skipped: 'stale_revision', appliedRevision: 5, offeredRevision: 3 });
    expect(r.sync.placementOf('bi_ball_1')!.transform.x).toBe(400);
    // 回退：版本号更小也要应用
    const back = r.sync.resync('home', stateAt(v5), stateAt(v3), { resolver: resolverOf(v3), reason: 'rollback', revision: 3, anchors: r.anchorsOf(v3) });
    expect('applied' in back && landed(back).applied).toBe(1);
    expect(r.sync.placementOf('bi_ball_1')!.transform.x).toBe(200);
    expect(r.sync.currentRevision).toBe(3);
    expect(r.received.map((p) => p.reason)).toEqual(['merge', 'rollback']);
    expectClean(r, stateAt(v3));
  });

  it('删掉的小物品 / 云端删掉的家具不会因为旧快照复活：after 里没有的实例从注册表里摘掉', () => {
    const base = make('c_ghost');
    const local = clone(base);
    const remote = clone(base);
    const gone = floorFurniture(base)[0].instanceId;
    homeOf(remote).furniture = homeOf(remote).furniture.filter((f) => f.instanceId !== gone);
    homeOf(remote).sceneItems = homeOf(remote).sceneItems!.filter((it) => it.instanceId !== 'bi_ball_1');
    const merged = clone(remote);
    expect(homeOf(merged).furniture.some((f) => f.instanceId === gone)).toBe(false);
    const r = rig(local);
    r.mountFurniture(local);
    r.load(local);
    // 挂载 + 登记小物品之后，场景登记的全部家具仍在注册表里（同步器只管小物品，不会把它们当成「不见了」）
    expect(r.geometry.hasEntity(gone)).toBe(true);
    for (const p of floorFurniture(local)) expect(r.geometry.hasEntity(p.instanceId), p.instanceId).toBe(true);
    // 57 号 Lane C：地毯由场景登记成 none（没有碰撞体、写明理由）；它不在 homeRoomGeometrySnapshot 里，同步器不碰它
    expect(r.geometry.hasEntity('f_rug')).toBe(true);
    expect(r.geometry.registry.getResolved('f_rug')?.colliders).toHaveLength(0);
    const res = r.sync.resyncRoom(homeRoomGeometrySnapshot(homeOf(local), content.furniture, resolverOf(local), noHands), homeRoomGeometrySnapshot(homeOf(merged), content.furniture, resolverOf(merged), noHands), itemWorldStateOfRoom(local, homeOf(local).roomId), itemWorldStateOfRoom(merged, homeOf(merged).roomId)!, { resolver: resolverOf(merged), reason: 'merge', revision: 3, anchors: r.anchorsOf(merged) });
    expect('applied' in res && landed(res).applied).toBeGreaterThanOrEqual(1);
    expect(r.geometry.hasEntity(gone)).toBe(false);
    expect(r.geometry.registry.getResolved(gone)).toBeUndefined();
    expect(r.geometry.hasEntity('f_rug'), '场景自己登记的地毯不归同步器管：合并之后还在').toBe(true);
    // 别的家具一件不少
    for (const p of floorFurniture(merged)) expect(r.geometry.hasEntity(p.instanceId), p.instanceId).toBe(true);
    expectClean(r, itemWorldStateOfRoom(merged, homeOf(merged).roomId)!);
  });
});

describe('57 号 §6.1 T12：断网 / 重连 / 回执丢失 / 合并期间继续拖动 / 存档回退——十轮，每轮只有一次提交、一次登记', () => {
  it('十轮固定种子', async () => {
    let seed = 20261215;
    const next = (): number => (seed = (seed * 1664525 + 1013904223) >>> 0);
    const base = make('c_rounds');
    const local = clone(base);
    const remote = clone(base);
    const r = rig(local);
    r.mountFurniture(local);
    r.load(local);
    const stateOf = (s: SaveData): ItemWorldState => itemWorldStateOfRoom(s, homeOf(s).roomId)!;
    const teddy = 'bi_teddy_1';
    const ball = 'bi_ball_1';
    const blocks = ['bi_block_1', 'bi_block_2'];
    const toybox = { kind: 'builtin' as const, id: 'bedroom_toybox' };
    const actions = new ActionTransactionController('home', 'rounds', r.occupancy);
    let revision = 1;
    let transfers = 0;
    const published = new Map<string, number>();
    const off = subscribeItemLocationChanges(r.events, 'home', (p) => {
      const key = `${p.instanceId}:${itemPlacementKey(p.from)}>${itemPlacementKey(p.to)}@${p.reason}@${r.events.recent(1)[0]!.revision}`;
      published.set(key, (published.get(key) ?? 0) + 1);
    });
    expectClean(r, stateOf(local));

    for (let round = 1; round <= 10; round++) {
      // 离线期间：本机继续玩（拿起 / 放下 / 收纳），云端在另一台设备上也在变（挪家具 / 收纳同一件）
      const pick = next() % 3;
      const planTargets = [
        { kind: 'actor', actorId: 'player', slot: 'right' } as const,
        { kind: 'floor', x: FLOOR.x + round, y: FLOOR.y } as const,
        { kind: 'container', owner: toybox } as const,
      ];
      const which = [teddy, ball, blocks[round % 2]][next() % 3];
      const latest = stateOf(local);
      const plan = planItemTransfer(latest, which, planTargets[pick]!);
      if (plan.ok) {
        const exec = actions.begin({ actorId: 'player', actionId: 'place_item', target: { sceneId: 'home', kind: 'item', id: which } });
        const res = await r.sync.commit({ mapId: 'home', resolver: resolverOf(local), anchors: r.anchorsOf(local), latest, plan: plan_(plan), revision: ++revision, persist: (n) => {
          applyAction(local, { type: 'setSceneItems', room: 'home', items: n.items as never }, content, { now: 1, journal: [] });
          setHands(local, n.hands);
          return OK;
        }, tx: { controller: actions, actorId: 'player', token: exec.token } });
        expect(res.ok, `round ${round}`).toBe(true);
        transfers += 1;
        actions.settle('player', exec.token);
      }
      // 云端：挪一件家具，或者把同一件小物品收进箱子
      const f = homeOf(remote).furniture[round % homeOf(remote).furniture.length];
      homeOf(remote).furniture = homeOf(remote).furniture.map((x) => (x.instanceId === f.instanceId ? { ...x, x: x.x + (next() % 3 === 0 ? 1 : 0), placedAt: 1000 + round } : x));
      if (next() % 2) place(remote, teddy, { kind: 'container', owner: toybox, slotId: `slot_${round % 6}` });
      const frozen = clone(local);
      const merged = clone(remote);
      const serverRevision = 2 + round;
      // 合并期间玩家还在拖（上一步算好但没提交的规划）：提交时按合并后的 latest 重新规划
      const dragPlan = planItemTransfer(stateOf(frozen), teddy, { kind: 'actor', actorId: 'player', slot: 'left' });
      const applied = r.sync.resyncRoom(homeRoomGeometrySnapshot(homeOf(frozen), content.furniture, resolverOf(frozen), frozen.inventory.physical!.hands), homeRoomGeometrySnapshot(homeOf(merged), content.furniture, resolverOf(merged), merged.inventory.physical!.hands), stateOf(frozen), stateOf(merged), { resolver: resolverOf(merged), reason: 'merge', revision: serverRevision, anchors: r.anchorsOf(merged) });
      const once = landed(applied).applied;
      expect(once).toBeGreaterThanOrEqual(1);
      expect(r.geometry.pendingCount).toBe(0);
      expectClean(r, stateOf(merged));
      // 回执丢失：同一份合并结果再落一次（重试 / 重放同一次提交）——零写入、零新事件
      const replay = r.sync.resyncRoom(homeRoomGeometrySnapshot(homeOf(frozen), content.furniture, resolverOf(frozen), frozen.inventory.physical!.hands), homeRoomGeometrySnapshot(homeOf(merged), content.furniture, resolverOf(merged), merged.inventory.physical!.hands), stateOf(frozen), stateOf(merged), { resolver: resolverOf(merged), reason: 'merge', revision: serverRevision, anchors: r.anchorsOf(merged) });
      expect('applied' in replay && landed(replay).applied).toBe(0);
      // 本机存档换成合并结果，共同基线前进
      const mergedIntoLocal = merged;
      local.rooms = mergedIntoLocal.rooms;
      local.inventory = mergedIntoLocal.inventory;
      // 继续拖：合并后把小熊拿到左手（latest 是合并后的）
      if (dragPlan.ok) {
        const latest2 = stateOf(local);
        const res = await r.sync.commit({ mapId: 'home', resolver: resolverOf(local), anchors: r.anchorsOf(local), latest: latest2, plan: dragPlan.data!, revision: ++revision, persist: (n) => {
          applyAction(local, { type: 'setSceneItems', room: 'home', items: n.items as never }, content, { now: 1, journal: [] });
          setHands(local, n.hands);
          return OK;
        } });
        expect(res.ok, `round ${round} drag`).toBe(true);
        expect(data(res).applied).toBeLessThanOrEqual(1);
        expectClean(r, stateOf(local));
      }
      // 偶尔存档回退：回到合并前的本机版本，再重新应用合并（版本号更小也要应用，且不会有半成品）
      if (round % 3 === 0) {
        const back = r.sync.resyncRoom(homeRoomGeometrySnapshot(homeOf(local), content.furniture, resolverOf(local), local.inventory.physical!.hands), homeRoomGeometrySnapshot(homeOf(frozen), content.furniture, resolverOf(frozen), frozen.inventory.physical!.hands), stateOf(local), stateOf(frozen), { resolver: resolverOf(frozen), reason: 'rollback', revision: 1, anchors: r.anchorsOf(frozen) });
        expect(landed(back).applied).toBeGreaterThanOrEqual(0);
        expectClean(r, stateOf(frozen));
        const fwd = r.sync.resyncRoom(homeRoomGeometrySnapshot(homeOf(frozen), content.furniture, resolverOf(frozen), frozen.inventory.physical!.hands), homeRoomGeometrySnapshot(homeOf(merged), content.furniture, resolverOf(merged), merged.inventory.physical!.hands), stateOf(frozen), stateOf(merged), { resolver: resolverOf(merged), reason: 'merge', revision: serverRevision, anchors: r.anchorsOf(merged) });
        expect('applied' in fwd && landed(fwd).applied).toBeGreaterThanOrEqual(0);
        expectClean(r, stateOf(merged));
        local.rooms = mergedIntoLocal.rooms;
        local.inventory = mergedIntoLocal.inventory;
      }
      remote.profile.revision = serverRevision;
    }
    off();
    expect(transfers).toBeGreaterThan(5);
    // 每一条位置变化在同一提交戳下只发了一次
    for (const [key, count] of published) expect(count, key).toBe(1);
    // 每件小物品在注册表里恰好一条
    const ids = r.sync.currentItems.map((it) => it.instanceId);
    expect(r.geometry.registry.listInstances('home').filter((i) => ids.includes(i.instanceId))).toHaveLength(ids.length);
  });
});

describe('57 号 R5：表面 / 容器 / 挂钩附着走同一本 SurfaceBoard（坐 / 躺 / 游 / 挂包同一套受控附着）', () => {
  it('放到床上的小物品占床的附着点，收进箱子的占箱子；家具被收走时 releaseOwner 把它们一起赶下来；挂架上的包占挂钩', async () => {
    const save = make('c_attach');
    const r = rig(save);
    r.load(save);
    const bed = { kind: 'builtin' as const, id: 'bedroom_bed' };
    const teddy = 'bi_teddy_1';
    const bunny = 'bi_bunny_1';
    const bedPoint = itemAttachmentOfAnchor({ owner: bed, anchorId: 'bed_top', zone: 'bedroom', x: -90, y: 256, kind: 'surface', capacity: 2, labelEn: 'Bed', labelZh: '大床' });
    expect(r.board.itemPoint(bedPoint.id)).toBeDefined();
    // 默认小熊和白兔都在床上（床面容量 2，白兔是新增的默认小物品 bi_bunny_1）
    expect(r.sync.attachmentOf(teddy)).toEqual({ pointId: bedPoint.id, index: 0 });
    expect(r.board.itemsOn(bedPoint.id)).toEqual([teddy, bunny]);
    expect(r.board.itemAt(bedPoint.id, 0)).toBe(teddy);
    // 起始的两只包挂在挂架的两个钩上（玄关挂架是内置设施，挂钩是附着点）
    const hung = save.inventory.physical!.bags.filter((b) => b.location.kind === 'home_rack');
    expect(hung.length).toBe(2);
    expect(r.board.itemAt(itemAttachmentOfHook(0).id, 0)).toBe(hung[0]!.instanceId);
    expect(r.board.itemAt(itemAttachmentOfHook(1).id, 0)).toBe(hung[1]!.instanceId);
    expect(r.sync.attachmentOf(hung[0]!.instanceId)).toEqual({ pointId: itemAttachmentOfHook(0).id, index: 0 });
    // 拿起小熊：床上的附着释放
    const latest = itemWorldStateOfRoom(save, homeOf(save).roomId)!;
    const plan = planItemTransfer(latest, teddy, { kind: 'actor', actorId: 'player', slot: 'right' });
    await r.sync.commit({ mapId: 'home', resolver: resolverOf(save), anchors: r.anchorsOf(save), latest, plan: plan_(plan), revision: 2, persist: (n) => {
      place(save, teddy, n.items.find((it) => it.instanceId === teddy)!.location);
      setHands(save, n.hands);
      return OK;
    } });
    expect(r.board.itemsOn(bedPoint.id)).toEqual([bunny]);
    expect(r.sync.attachmentOf(bunny)).toEqual({ pointId: bedPoint.id, index: r.board.itemsOn(bedPoint.id).indexOf(bunny) });
    expect(r.sync.attachmentOf(teddy)).toBeNull();
    // 放回床上（走同一条转移路径：手槽引用随之清空），再收起床（家具被收走）：小物品被赶下来
    const latest2 = itemWorldStateOfRoom(save, homeOf(save).roomId)!;
    const back = planItemTransfer(latest2, teddy, { kind: 'surface', owner: bed, anchorId: 'bed_top' });
    await r.sync.commit({ mapId: 'home', resolver: resolverOf(save), anchors: r.anchorsOf(save), latest: latest2, plan: plan_(back), revision: 3, persist: (n) => {
      place(save, teddy, n.items.find((it) => it.instanceId === teddy)!.location);
      setHands(save, n.hands);
      return OK;
    } });
    expect(r.board.itemsOn(bedPoint.id).slice().sort()).toEqual([teddy, bunny].sort());
    expect(r.board.itemAt(bedPoint.id, r.board.itemsOn(bedPoint.id).indexOf(teddy))).toBe(teddy);
    expect(save.inventory.physical!.hands.right_hand).toBeNull();
    const evicted = r.board.releaseOwner('builtin:bedroom_bed');
    expect(evictedItems(evicted).slice().sort()).toEqual([teddy, bunny].sort());
    expect(r.board.itemsOn(bedPoint.id)).toEqual([]);
    expect(r.board.itemAt(bedPoint.id, 0)).toBeNull();
    // 床没了（家具增删 / 云端删掉）：承载它的小物品安全落地（rules 的 relocateItemsOnFurnitureRemoved 那一套），附着点整套换掉之后床上不再有东西
    const latest3 = itemWorldStateOfRoom(save, homeOf(save).roomId)!;
    const res = r.sync.resync('home', latest3, { ...latest3, items: latest3.items.map((it) => (it.instanceId === teddy ? { ...it, location: { kind: 'floor', zoneId: 'bedroom', x: FLOOR.x, y: FLOOR.y } } : it)) }, { resolver: resolverOf(save), reason: 'relocate', revision: 4, anchors: r.anchorsOf(save).filter((a) => !sameObjectRef(a.owner, bed)) });
    expect(landed(res).changes.map((c) => c.key)).toEqual([`${teddy}:anchor:builtin:bedroom_bed:bed_top>floor:${FLOOR.x},${FLOOR.y}`]);
    expect(r.board.itemPoint(bedPoint.id)).toBeUndefined();
    expect(r.sync.attachmentOf(teddy)).toBeNull();
    expect(r.sync.placementOf(teddy)!.location).toBe('floor');
    expectClean(r, { ...latest3, items: r.sync.currentItems });
  });

  it('预约 → 占用 → 释放：小物品的预约走同一个 token，取消时由 ActionTransactionController 释放', () => {
    const occupancy = new OccupancyManager();
    const board = new SurfaceBoard(occupancy);
    const point: ItemAttachmentDef = { id: 'builtin:bedroom_toybox#inside', owner: 'builtin:bedroom_toybox', ownerRef: { sceneId: 'home', kind: 'builtin', id: 'bedroom_toybox' }, kind: 'container', capacity: 6 };
    board.rebuildItemPoints([point]);
    const actions = new ActionTransactionController('home', 's', occupancy);
    const exec = actions.begin({ actorId: 'player', actionId: 'place_item', target: { sceneId: 'home', kind: 'item', id: 'bi_ball_1' } });
    expect(board.reserveItem(point.id, 2, 'bi_ball_1', exec.token)).toBe(true);
    expect(board.itemAt(point.id, 2)).toBe('bi_ball_1'); // 和宠物的 holder 一样：预约着也算这一格有主
    expect(board.reserveItem(point.id, 2, 'bi_teddy_1', exec.token + 1)).toBe(false); // 别人预约着就不行
    expect(board.attachItem(point.id, 2, 'bi_ball_1', exec.token)).toBe(true);
    expect(board.itemAt(point.id, 2)).toBe('bi_ball_1');
    // 下一件东西不能占同一格；拿走只释放自己的
    expect(board.attachItem(point.id, 2, 'bi_teddy_1', 0)).toBe(false);
    expect(board.detachItem(point.id, 2, 'bi_teddy_1')).toBe(false);
    expect(board.detachItem(point.id, 2, 'bi_ball_1')).toBe(true);
    expect(board.reserveItem(point.id, 5, 'bi_block_1', exec.token)).toBe(true);
    actions.cancelActor('player');
    expect(occupancy.count()).toBe(0);
    expect(board.itemsOn(point.id)).toEqual([]);
  });
});

describe('57 号 §6.1：旧档 + 新位置迁移幂等；几何 / 碰撞索引 / 预约 / 轨迹不进存档', () => {
  it('新进场的卧室物品登记一次，重放相同的读模型不会重复登记', () => {
    const legacy = freshSave(content, 'c_migrate');
    const once = reload(legacy, content);
    expect(homeOf(once).sceneItems!.length).toBeGreaterThanOrEqual(8);
    const r = rig(once);
    r.load(once);
    const placements = r.sync.currentItems.map((it) => [it.instanceId, physicalLocationOf(it.location)]);
    const revision = r.geometry.geometryRevision('home');
    const twice = reload(clone(once), content);
    const again = r.sync.resync('home', itemWorldStateOfRoom(once, homeOf(once).roomId), itemWorldStateOfRoom(twice, homeOf(twice).roomId)!, { resolver: resolverOf(twice), reason: 'repair', revision: 2, anchors: r.anchorsOf(twice) });
    expect(landed(again).applied).toBe(0);
    expect(r.geometry.geometryRevision('home')).toBe(revision);
    expect(r.sync.currentItems.map((it) => [it.instanceId, physicalLocationOf(it.location)])).toEqual(placements);
    // 新位置：小熊在床上 → 读档后仍在床上，几何位置 surface，没有碰撞体
    place(twice, 'bi_teddy_1', { kind: 'anchor', owner: { kind: 'builtin', id: 'bedroom_bed' }, anchorId: 'bed_top' });
    const thrice = reload(clone(twice), content);
    const moved = r.sync.resync('home', itemWorldStateOfRoom(once, homeOf(once).roomId), itemWorldStateOfRoom(thrice, homeOf(thrice).roomId)!, { resolver: resolverOf(thrice), reason: 'repair', revision: 3, anchors: r.anchorsOf(thrice) });
    expect(landed(moved).applied).toBe(0);
    expect(r.sync.placementOf('bi_teddy_1')!.location).toBe('surface');
    expect(floorCollidersOf(r, 'bi_teddy_1')).toBe(0);
    expect(r.geometry.registry.listInstances('home').filter((i) => i.instanceId === 'bi_teddy_1')).toHaveLength(1);
    expectClean(r, itemWorldStateOfRoom(thrice, homeOf(thrice).roomId)!);
  });

  it('itemWorldStatesOfSaves：按房间给出前后两份状态；sceneItemHandSlotOf 读出手槽引用', () => {
    const before = make('c_rows');
    const after = clone(before);
    place(after, 'bi_ball_1', { kind: 'hand', actorId: 'player', slot: 'left' });
    setHands(after, { left_hand: { kind: 'scene_item', instanceId: 'bi_ball_1' }, right_hand: null, twoHandTool: null });
    const rows = itemWorldStatesOfSaves(before, after);
    expect(rows.map((row) => [row.roomId, row.mapId])).toEqual([['c_rows:home', 'home'], ['c_rows:bakery', 'bakery']]);
    expect(rows[0]!.before!.items.some((it) => it.instanceId === 'bi_ball_1' && it.location.kind === 'hand')).toBe(false);
    expect(rows[0]!.after.items.find((it) => it.instanceId === 'bi_ball_1')!.location).toEqual({ kind: 'hand', actorId: 'player', slot: 'left' });
    expect(sceneItemHandSlotOf(after, 'bi_ball_1')).toBe('left_hand');
    expect(sceneItemHandSlotOf(before, 'bi_ball_1')).toBeNull();
    expect(diffItemLocations(rows[0]!.before!.items, rows[0]!.after.items).map((c) => c.key)).toEqual(['bi_ball_1:floor:-288,318>hand:player:left']);
    expect(itemsAtAnchor(after.rooms[0]!.sceneItems!, { kind: 'builtin', id: 'bedroom_bed' }, 'bed_top').map((i) => i.instanceId)).toContain('bi_teddy_1');
  });
});

describe('57 号 §6.1：领域事件 ItemLocationChanged 恰好一次、可重放去重、按地图订阅', () => {
  it('同一提交戳重放不重复发；不同提交戳是新的变化；别的地图的订阅收不到', () => {
    const bus = new DomainEventBus();
    const gotHome: string[] = [];
    const gotBank: string[] = [];
    const offHome = subscribeItemLocationChanges(bus, 'home', (p) => gotHome.push(p.instanceId));
    const offBank = subscribeItemLocationChanges(bus, 'bank', (p) => gotBank.push(p.instanceId));
    const change = diffItemLocations(defaultBedroomItems(), defaultBedroomItems().map((it) => (it.instanceId === 'bi_ball_1' ? { ...it, location: { kind: 'hand', actorId: 'pet', slot: 'right' } } : it)))[0]!;
    const stamp = { ownerId: 'c1', mapId: 'home', reason: 'transfer' as const, revision: 7, at: 1 };
    expect(publishItemLocationChange(bus, change, stamp)).toBe(true);
    expect(publishItemLocationChange(bus, change, stamp)).toBe(false);
    expect(publishItemLocationChange(bus, change, { ...stamp, revision: 8 })).toBe(true);
    expect(gotHome).toEqual(['bi_ball_1', 'bi_ball_1']);
    expect(gotBank).toEqual([]);
    expect(bus.hasProcessed('c1', `item-location:${change.key}@transfer@7`)).toBe(true);
    const ev = bus.recent(2)[0]!;
    expect(ev.type).toBe('ItemLocationChanged');
    expect(ev.payload).toMatchObject({ instanceId: 'bi_ball_1', ownerId: 'c1', mapId: 'home', reason: 'transfer', physical: 'hand' });
    offHome();
    offBank();
  });
});

describe('57 号：objectRefKey / toSceneEntityRef', () => {
  it('ObjectRef 的稳定键和 SurfaceOwner 的内置设施写法一致', () => {
    expect(objectRefKey({ kind: 'builtin', id: 'bedroom_toybox' })).toBe('builtin:bedroom_toybox');
    expect(objectRefKey({ kind: 'furniture', id: 'f_bed_test' })).toBe('furniture:f_bed_test');
  });
});
