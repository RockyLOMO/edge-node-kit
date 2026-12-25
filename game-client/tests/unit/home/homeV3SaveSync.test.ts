import { describe, expect, it } from 'vitest';
import { validateSaveBundle } from '../../../../shared/save/save-schema';
import { applyAction } from '../../../src/core/rules';
import {
  TOYBOX_OWNER,
  diffItemLocations,
  itemsInContainer,
  physicalLocationOf,
  reconcileSceneItemsWithHands,
  type ItemPlacementResolver,
} from '../../../src/core/interaction/location';
import type { AnchorSpec, ItemLocation } from '../../../src/core/interaction/object';
import { collectRoomAnchors, sameObjectRef } from '../../../src/core/interaction/object';
import type { RoomRecord, SaveData } from '../../../src/core/types';
import { validationFixture } from '../helpers/validation';
import { SceneGeometry } from '../../../src/core/scene/interaction/entityState';
import { OccupancyManager } from '../../../src/core/scene/navigation/spatialAnchors';
import { SurfaceBoard } from '../../../src/core/scene/actor/surfaceAttachment';
import { DomainEventBus } from '../../../src/core/domainEvents';
import { ItemLocationSync, planItemTransfer } from '../../../src/core/scene/interaction/containerTransfer';
import { itemWorldStateOfRoom, sceneItemHandSlotOf } from '../../../src/core/inventory/inventory';
import { findFreeSpot, HOME_MAX_COL, HOME_MIN_COL } from '../../../src/core/home/room';
import { reload, freshSave, loadContent } from '../../helpers';
import type { TypedActionResult } from '../../../src/core/scene/contracts';
import type { ItemSyncResult } from '../../../src/core/scene/interaction/containerTransfer';

const data = <T>(r: TypedActionResult<T>): T => {
  if (!r.ok || r.data === undefined) throw new Error(`expected ok with data, got ${JSON.stringify(r)}`);
  return r.data;
};
const landed = (r: ItemSyncResult | { skipped: 'stale_revision' }): ItemSyncResult => {
  if ('skipped' in r) throw new Error(`expected the resync to land, got ${JSON.stringify(r)}`);
  return r;
};

const content = loadContent();

function homeRoom(save: SaveData): RoomRecord {
  const r = save.rooms.find((room) => room.roomId.endsWith(':home'));
  if (!r) throw new Error('home room missing');
  return r;
}

function makeCtx(): Parameters<typeof applyAction>[3] {
  return { now: 1700000000000, journal: [] };
}

describe('M4 存档 Schema 扩展、旧档兼容与规则提交（homeV3SaveSync）', () => {
  it('带 zoneStates 与 sceneItems 的存档导出包通过共享 validateSaveBundle 校验', async () => {
    const save = freshSave(content, 'c_v3_ok');
    const ctx = makeCtx();
    applyAction(
      save,
      {
        type: 'setZoneState',
        room: 'home',
        zone: 'bedroom',
        patch: { curtainsOpen: false, curtainRatio: 0.2, lightOn: true },
      },
      content,
      ctx,
    );
    const nextItems = (homeRoom(save).sceneItems ?? []).map((it) =>
      it.instanceId === 'bi_teddy_1'
        ? { ...it, location: { kind: 'container' as const, owner: TOYBOX_OWNER, slotId: 'slot_2' } }
        : it,
    );
    applyAction(save, { type: 'setSceneItems', room: 'home', items: nextItems }, content, ctx);
    applyAction(
      save,
      {
        type: 'updateSceneItemState',
        room: 'home',
        instanceId: 'bi_book_1',
        state: { page: 2 },
      },
      content,
      ctx,
    );

    const bundle = JSON.parse(JSON.stringify(validationFixture(save)));
    const check = validateSaveBundle(bundle);
    expect(check.ok).toBe(true);
  });

  it('非法 zoneStates / sceneItems（未知字段、越界 ratio、超上限物品）会被 validateSaveBundle 拒绝', async () => {
    const save = freshSave(content, 'c_v3_bad');
    const base = validationFixture(save);

    const badZone = JSON.parse(JSON.stringify(base));
    badZone.profiles[0].rooms[0].zoneStates = { bedroom: { curtainsOpen: true, curtainRatio: 1.5 } };
    expect(validateSaveBundle(badZone).ok).toBe(false);

    const badZoneKey = JSON.parse(JSON.stringify(base));
    badZoneKey.profiles[0].rooms[0].zoneStates = { garage: { curtainsOpen: true } };
    expect(validateSaveBundle(badZoneKey).ok).toBe(false);

    const badItem = JSON.parse(JSON.stringify(base));
    badItem.profiles[0].rooms[0].sceneItems = [
      { instanceId: 'x', defId: 'teddy_bear', location: { kind: 'teleport' } },
    ];
    expect(validateSaveBundle(badItem).ok).toBe(false);

    const tooManyItems = JSON.parse(JSON.stringify(base));
    tooManyItems.profiles[0].rooms[0].sceneItems = Array.from({ length: 49 }, (_, i) => ({
      instanceId: `i_${i}`,
      defId: 'teddy_bear',
      location: { kind: 'floor', zoneId: 'bedroom', x: -100, y: 300 },
    }));
    expect(validateSaveBundle(tooManyItems).ok).toBe(false);
  });

  it('规则核心：卧室拉窗帘不影响客厅；收起家具时锚定在其上的 sceneItems 自动安全回落地板', () => {
    const save = freshSave(content, 'c_rules');
    const ctx = makeCtx();
    // 卧室关闭窗帘
    applyAction(
      save,
      {
        type: 'setZoneState',
        room: 'home',
        zone: 'bedroom',
        patch: { curtainsOpen: false, curtainRatio: 0 },
      },
      content,
      ctx,
    );
    expect(homeRoom(save).zoneStates?.bedroom?.curtainsOpen).toBe(false);
    expect(homeRoom(save).zoneStates?.living?.curtainsOpen).toBe(true);

    // 先摆一张床具，把小熊放到它上面，再收起该床具
    save.inventory.furniture.push({ instanceId: 'f_bed_test', furnitureId: 'bed' });
    const bedSpot = findFreeSpot(content.furniture, homeRoom(save).furniture, content.furniture.get('bed')!, 0, { minCol: HOME_MIN_COL, maxCol: HOME_MAX_COL })!;
    applyAction(
      save,
      {
        type: 'place',
        room: 'home',
        instanceId: 'f_bed_test',
        x: bedSpot.x,
        y: bedSpot.y,
        rotation: 0,
        z: 2,
      },
      content,
      ctx,
    );
    const bedInst = homeRoom(save).furniture.find((f) => f.instanceId === 'f_bed_test')!;
    expect(bedInst).toBeTruthy();

    const itemsOnBed = (homeRoom(save).sceneItems ?? []).map((it) =>
      it.instanceId === 'bi_teddy_1'
        ? { ...it, location: { kind: 'anchor' as const, owner: { kind: 'furniture' as const, id: bedInst.instanceId }, anchorId: 'top' } }
        : it,
    );
    applyAction(save, { type: 'setSceneItems', room: 'home', items: itemsOnBed }, content, ctx);
    applyAction(save, { type: 'storeFurniture', room: 'home', instanceId: bedInst.instanceId }, content, ctx);

    const teddy = homeRoom(save).sceneItems?.find((it) => it.instanceId === 'bi_teddy_1');
    expect(teddy?.location.kind).toBe('floor');
    expect(itemsInContainer(homeRoom(save).sceneItems ?? [], TOYBOX_OWNER)).toHaveLength(2);
  });
});

describe('57 号 R5 / §6.1：规则提交的位置变化和实体几何同步是同一份真相（homeV3SaveSync）', () => {
  function syncFor(save: SaveData) {
    const geometry = new SceneGeometry();
    const occupancy = new OccupancyManager();
    const board = new SurfaceBoard(occupancy);
    const events = new DomainEventBus();
    const reasons: string[] = [];
    const sync = new ItemLocationSync({ geometry, ownerId: save.profile.characterId, events, attachments: board, now: () => 1 });
    events.subscribeScene('home', (ev) => {
      if (ev.type === 'ItemLocationChanged') reasons.push(`${ev.payload.instanceId}:${physicalLocationOf(ev.payload.from as ItemLocation)}>${physicalLocationOf(ev.payload.to as ItemLocation)}:${ev.payload.reason}`);
    });
    const anchors = (s: SaveData): AnchorSpec[] => collectRoomAnchors(content.furniture, homeRoom(s).furniture);
    const resolver = (s: SaveData): ItemPlacementResolver => ({
      mapId: 'home',
      anchorAt: (owner, anchorId, kind) => anchors(s).find((a) => sameObjectRef(a.owner, owner) && a.kind === kind && (kind === 'container' || a.anchorId === anchorId)),
    });
    return { geometry, occupancy, board, sync, reasons, anchors, resolver };
  }

  it('收起家具时锚定在其上的 sceneItems 回落地板（规则提交）：diff 报出 surface → floor，几何同步跟着落地、事件 reason = relocate、审计干净', () => {
    const save = freshSave(content, 'c_rules_geo');
    const ctx = makeCtx();
    save.inventory.furniture.push({ instanceId: 'f_bed_test', furnitureId: 'bed' });
    const bedSpot = findFreeSpot(content.furniture, homeRoom(save).furniture, content.furniture.get('bed')!, 0, { minCol: HOME_MIN_COL, maxCol: HOME_MAX_COL })!;
    applyAction(save, { type: 'place', room: 'home', instanceId: 'f_bed_test', x: bedSpot.x, y: bedSpot.y, rotation: 0, z: 2 }, content, ctx);
    const itemsOnBed = (homeRoom(save).sceneItems ?? []).map((it) =>
      it.instanceId === 'bi_teddy_1' ? { ...it, location: { kind: 'anchor' as const, owner: { kind: 'furniture' as const, id: 'f_bed_test' }, anchorId: 'top' } } : it,
    );
    applyAction(save, { type: 'setSceneItems', room: 'home', items: itemsOnBed }, content, ctx);
    const r = syncFor(save);
    r.sync.load('home', itemWorldStateOfRoom(save, homeRoom(save).roomId)!, { resolver: r.resolver(save), reason: 'repair', revision: 1, anchors: r.anchors(save) });
    expect(r.sync.placementOf('bi_teddy_1')!.location).toBe('surface');
    r.reasons.length = 0;

    const before = itemWorldStateOfRoom(save, homeRoom(save).roomId)!;
    applyAction(save, { type: 'storeFurniture', room: 'home', instanceId: 'f_bed_test' }, content, ctx);
    const after = itemWorldStateOfRoom(save, homeRoom(save).roomId)!;
    const changes = diffItemLocations(before.items, after.items);
    expect(changes.map((c) => [c.instanceId, physicalLocationOf(c.from), physicalLocationOf(c.to)])).toEqual([['bi_teddy_1', 'surface', 'floor']]);
    // 几何按同一份变化落地（规则已经提交，这里 reason = relocate）
    const res = r.sync.resync('home', before, after, { resolver: r.resolver(save), reason: 'relocate', revision: 2, anchors: r.anchors(save) });
    expect(landed(res).applied).toBe(1);
    expect(r.sync.placementOf('bi_teddy_1')!.location).toBe('floor');
    expect(r.sync.placementOf('bi_teddy_1')!.location).toBe(physicalLocationOf(after.items.find((it) => it.instanceId === 'bi_teddy_1')!.location));
    expect(r.reasons).toEqual([`bi_teddy_1:surface>floor:relocate`]);
    // 床没了，它上面的附着点也没了：小物品不再挂在任何点上
    expect(r.sync.attachmentOf('bi_teddy_1')).toBeNull();
    expect(r.sync.audit('home', after)).toMatchObject({ ok: true, ghosts: [], misplaced: [], colliding: [], doubled: [] });
  });

  it('拿起到左手：setSceneItems 和手槽引用一起提交，存档读回后仍是 fixed point（归一化无修复、手槽引用还在）', () => {
    // 和仓库读出来的一样：先过读档归一化（physical 在这一步补上）
    const save = freshSave(content, 'c_pick');
    const state = itemWorldStateOfRoom(save, homeRoom(save).roomId)!;
    const plan = planItemTransfer(state, 'bi_ball_1', { kind: 'actor', actorId: 'player', slot: 'left' });
    const next = data(plan).next;
    expect(next.hands.left_hand).toEqual({ kind: 'scene_item', instanceId: 'bi_ball_1' });
    applyAction(save, { type: 'setSceneItems', room: 'home', items: [...next.items] }, content, makeCtx());
    save.inventory.physical!.hands = next.hands;
    const back = reload(save, content);
    const reloaded = itemWorldStateOfRoom(back, homeRoom(back).roomId)!;
    expect(reloaded.hands.left_hand).toEqual({ kind: 'scene_item', instanceId: 'bi_ball_1' });
    expect(reconcileSceneItemsWithHands(reloaded.items, reloaded.hands)).toMatchObject({ repairs: [] });
    expect(sceneItemHandSlotOf(back, 'bi_ball_1')).toBe('left_hand');
    expect(diffItemLocations(state.items, reloaded.items).map((c) => c.key)).toEqual(['bi_ball_1:floor:-288,318>hand:player:left']);
  });

  it('同步器跑过之后（几何 / 附着 / 占用都有记录），导出的存档包里没有这些运行时字段，且仍通过共享校验', async () => {
    const save = freshSave(content, 'c_export');
    const r = syncFor(save);
    r.sync.load('home', itemWorldStateOfRoom(save, homeRoom(save).roomId)!, { resolver: r.resolver(save), reason: 'repair', revision: 1, anchors: r.anchors(save) });
    expect(r.occupancy.count()).toBeGreaterThan(0);
    expect(r.geometry.entitiesOf('home').length).toBeGreaterThan(0);
    const json = JSON.stringify(validationFixture(save));
    for (const bad of ['colliders', 'geometryRevision', '"transform"', 'scaleX', 'reservation', '"trace"', 'occupancy', 'aabb']) expect(json, bad).not.toContain(bad);
    const bundle = JSON.parse(json);
    expect(validateSaveBundle(bundle).ok).toBe(true);
  });
});
