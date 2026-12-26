import { describe, expect, it } from 'vitest';
import {
  defaultBedroomItems,
  isContainerFull,
  itemInHand,
  itemsInContainer,
  relocateItemsOnFurnitureRemoved,
  resolveItemWorldPose,
  TOYBOX_MAX_CAPACITY,
  TOYBOX_OWNER,
  validateAndRepairSceneItems,
} from '../../../src/core/interaction/location';
import {
  applyItemDrop,
  canDropItem,
  canEquipWardrobeItem,
  countBlockGroup,
} from '../../../src/core/interaction/interactionRules';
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
} from '../../../src/core/interaction/interactionState';
import { BEDROOM_BUILT_IN_ANCHORS, type SceneItemInstance } from '../../../src/core/interaction/object';
import { collectAllBeds, findBedAtPoint, wakePointForBed } from '../../../src/activities/bedroom/bed';
import { isZoneCurtainsOpen, isZoneLightOn, weatherPhraseForWindow, zoneCurtainRatio } from '../../../src/activities/bedroom/lighting';
import { blockCountPhrase } from '../../../src/activities/bedroom/toys';
import { itemsForWardrobeTab } from '../../../src/ui/actor/wardrobeCatalogView';
import { freshSave, loadContent } from '../../helpers';

const content = loadContent();

describe('M2 物品位置唯一真相与损坏自修复（location）', () => {
  it('默认卧室物品列表包含 8 件合法物品且容器推导与 location 严格一致', () => {
    const items = defaultBedroomItems();
    expect(items).toHaveLength(8);
    // 默认 2 块积木（黄/粉）在玩具箱内，其余 6 件在卧室表面/地板
    expect(itemsInContainer(items, TOYBOX_OWNER)).toHaveLength(2);
    expect(itemInHand(items, 'player')).toBeUndefined();

    const teddy = items.find((it) => it.defId === 'teddy_bear')!;
    const pose = resolveItemWorldPose(
      teddy,
      items,
      BEDROOM_BUILT_IN_ANCHORS,
      { x: -120, y: 290, facing: 1 },
      { x: -168, y: 314 },
      false,
    );
    expect(pose.visible).toBe(true);
    expect(pose.x).toBeLessThan(0);
  });

  it('修复非法数据：去重、拒绝未知 defId、拒绝自循环/物品嵌套、截断超出玩具箱 6 件容量、修复悬空家具锚点', () => {
    const broken: SceneItemInstance[] = [
      { instanceId: 'i1', defId: 'teddy_bear', location: { kind: 'container', owner: { kind: 'item', id: 'i1' }, slotId: 'slot-0' } },
      { instanceId: 'i1', defId: 'teddy_bear', location: { kind: 'floor', zoneId: 'bedroom', x: -100, y: 300 } }, // 重复 id
      { instanceId: 'bad_def', defId: 'nonexistent', location: { kind: 'floor', zoneId: 'bedroom', x: -100, y: 300 } },
      { instanceId: 'dangling', defId: 'bouncy_ball', location: { kind: 'anchor', owner: { kind: 'furniture', id: 'gone_furn' }, anchorId: 'top' } },
      // 7 件物品强行塞进同一玩具箱（上限 6）
      ...Array.from({ length: 7 }, (_, i) => ({
        instanceId: `box_${i}`,
        defId: 'block_red',
        location: { kind: 'container' as const, owner: TOYBOX_OWNER, slotId: `slot-${i}` },
      })),
    ];

    const repaired = validateAndRepairSceneItems(broken, new Set());
    expect(repaired.some((it) => it.instanceId === 'bad_def')).toBe(false);
    expect(repaired.filter((it) => it.instanceId === 'i1')).toHaveLength(1);
    // 自循环被回退到合法地板
    expect(repaired.find((it) => it.instanceId === 'i1')?.location.kind).toBe('floor');
    // 悬空家具锚点被回退到合法地板
    expect(repaired.find((it) => it.instanceId === 'dangling')?.location.kind).toBe('floor');
    // 玩具箱严格不超过 6 件，第 7 件自动回退到地板
    const inBox = itemsInContainer(repaired, TOYBOX_OWNER);
    expect(inBox).toHaveLength(TOYBOX_MAX_CAPACITY);
    expect(repaired.find((it) => it.instanceId === 'box_6')?.location.kind).toBe('floor');
  });

  it('收起家具时，附着在该家具上的小物品自动安全回落到地板而不丢失', () => {
    const items: SceneItemInstance[] = [
      { instanceId: 'item_on_table', defId: 'music_box', location: { kind: 'anchor', owner: { kind: 'furniture', id: 'f_table_1' }, anchorId: 'top' } },
      { instanceId: 'item_on_floor', defId: 'bouncy_ball', location: { kind: 'floor', zoneId: 'bedroom', x: -150, y: 310 } },
    ];
    const next = relocateItemsOnFurnitureRemoved(items, 'f_table_1');
    expect(next.find((it) => it.instanceId === 'item_on_table')?.location.kind).toBe('floor');
    expect(next.find((it) => it.instanceId === 'item_on_floor')?.location).toEqual(items[1].location);
  });
});

describe('M2/M3 统一放回校验、容器上限、手部交换、积木数数与服饰归属（interactionRules）', () => {
  it('玩具箱达到 6 件上限后拒绝第 7 件放入并原样回滚不丢物', () => {
    let items = defaultBedroomItems();
    // 默认已有 2 块积木在箱内，再放入箱外的前 4 件即可填满至 6/6
    const outside = items.filter((it) => it.location.kind !== 'container');
    for (let i = 0; i < 4; i++) {
      const res = applyItemDrop(items, outside[i].instanceId, { kind: 'container', owner: TOYBOX_OWNER });
      expect(res.ok).toBe(true);
      items = res.items;
    }
    expect(isContainerFull(items, TOYBOX_OWNER)).toBe(true);
    const seventhId = outside[4].instanceId;
    const prevLoc = items.find((it) => it.instanceId === seventhId)!.location;
    const check = canDropItem(items, seventhId, { kind: 'container', owner: TOYBOX_OWNER });
    expect(check).toEqual({ ok: false, reason: 'container_full' });
    const rejected = applyItemDrop(items, seventhId, { kind: 'container', owner: TOYBOX_OWNER });
    expect(rejected.ok).toBe(false);
    expect(rejected.reason).toBe('container_full');
    expect(rejected.items.find((it) => it.instanceId === seventhId)?.location).toEqual(prevLoc);
  });

  it('手里已有物品时拿起第二件会自动把旧物品安全交换回原位置或地板', () => {
    const items = defaultBedroomItems();
    const first = applyItemDrop(items, 'bi_teddy_1', { kind: 'actor', actorId: 'player', slot: 'right' });
    expect(first.ok).toBe(true);
    expect(itemInHand(first.items, 'player')?.instanceId).toBe('bi_teddy_1');

    const second = applyItemDrop(first.items, 'bi_ball_1', { kind: 'actor', actorId: 'player', slot: 'right' });
    expect(second.ok).toBe(true);
    expect(second.swappedOutId).toBe('bi_teddy_1');
    expect(itemInHand(second.items, 'player')?.instanceId).toBe('bi_ball_1');
    expect(second.items.find((it) => it.instanceId === 'bi_teddy_1')?.location.kind).toBe('floor');
  });

  it('给宠物递蓝色皮球触发 petPlayed 且不吞没物品；积木同堆计数准确', () => {
    let items = defaultBedroomItems();
    const ballRes = applyItemDrop(items, 'bi_ball_1', { kind: 'actor', actorId: 'pet' }, { x: -152, y: 316 });
    expect(ballRes.ok).toBe(true);
    expect(ballRes.petPlayed).toBe(true);
    expect(ballRes.items.find((it) => it.instanceId === 'bi_ball_1')?.location.kind).toBe('floor');

    // 将 3 块积木放到卧室大床表面锚点（原有 1 只小熊 + 3 块积木 = 4 件，触发 3 块积木同堆计数）
    for (const id of ['bi_block_1', 'bi_block_2', 'bi_block_3']) {
      const r = applyItemDrop(items, id, {
        kind: 'surface',
        owner: { kind: 'builtin', id: 'bedroom_bed' },
        anchorId: 'bed_top',
      });
      expect(r.ok).toBe(true);
      items = r.items;
    }
    expect(countBlockGroup(items, 'bi_block_3')).toBe(3);
    expect(blockCountPhrase(1).en).toBe('One block!');
    expect(blockCountPhrase(3).en).toBe('Three blocks!');
    expect(blockCountPhrase(4).en).toBe('Four blocks!');
  });

  it('衣柜穿戴严格校验已拥有列表，未拥有服饰绝不允许穿戴', () => {
    const save = freshSave(content, 'c_wardrobe');
    const owned = save.inventory.ownedItems;
    const ownedDress = content.raw.items.items.find((it) => it.slot === 'dress' && owned.includes(it.id))!;
    const unownedDress = content.raw.items.items.find((it) => it.slot === 'dress' && !owned.includes(it.id))!;
    expect(canEquipWardrobeItem(ownedDress, owned)).toBe(true);
    expect(canEquipWardrobeItem(unownedDress, owned)).toBe(false);
    expect(canEquipWardrobeItem(undefined, owned)).toBe(false);
    const freeShoe = content.raw.items.items.find((it) => !it.none && it.price === 0 && it.grantPolicy === 'free_all' && (it.slot === 'shoes' || it.slot === 'socks'));
    expect(freeShoe, '目录里应存在 free_all 免费鞋袜条目用于回归验证').toBeDefined();
    const ownedWithoutFree = owned.filter((id) => id !== freeShoe!.id);
    // 公开免费款（isFreeToUse）与 wardrobeCatalogView / economy 统一：即使不在 ownedItems 里也可穿戴和展示
    expect(canEquipWardrobeItem(freeShoe, ownedWithoutFree)).toBe(true);
    const visibleShoes = itemsForWardrobeTab(content.raw.items.items, 'shoes', new Set(ownedWithoutFree));
    expect(visibleShoes.some((it) => it.id === freeShoe!.id)).toBe(true);
    // 非公开免费（starter_choice / npc_only / service_only，即便 price === 0）与未拥有付费款仍严格拒绝
    for (const grantPolicy of ['starter_choice', 'npc_only', 'service_only'] as const) {
      const restricted = { ...freeShoe!, id: `test_${grantPolicy}`, grantPolicy };
      expect(canEquipWardrobeItem(restricted, ownedWithoutFree), grantPolicy).toBe(false);
      expect(itemsForWardrobeTab([restricted], 'shoes', new Set(ownedWithoutFree)), grantPolicy).toEqual([]);
    }
    const paidShoe = content.raw.items.items.find((it) => !it.none && it.price > 0 && it.slot === 'shoes' && !owned.includes(it.id))!;
    expect(canEquipWardrobeItem(paidShoe, ownedWithoutFree)).toBe(false);
    expect(itemsForWardrobeTab([paidShoe], 'shoes', new Set(ownedWithoutFree))).toEqual([]);
  });
});

describe('M2/M3 手势令牌状态机、双床统一与分房间光影（interactionState / bed / lighting）', () => {
  it('beginInteraction 令牌单调递增，陈旧回调自动失效；cancelActiveGesture 与 resetTransientOverlays 安全复位', () => {
    let st = createInteractionState();
    const s1 = beginInteraction(st, 'approaching');
    st = s1.state;
    expect(isTokenCurrent(st, s1.token)).toBe(true);

    const s2 = beginInteraction(st, 'dragging');
    st = s2.state;
    expect(isTokenCurrent(st, s1.token)).toBe(false);
    expect(isTokenCurrent(st, s2.token)).toBe(true);

    st = toggleWardrobeOpen(st, true);
    st = toggleToyboxOpen(st, true);
    st = setPickedItem(st, 'bd_teddy');
    st = toggleBedBlanket(st, false);
    st = toggleBedPillowSide(st);
    expect(st.bedBlanketOn).toBe(false);
    expect(st.bedPillowSide).toBe('right');

    const cancelled = cancelActiveGesture(st);
    expect(isTokenCurrent(cancelled, s2.token)).toBe(false);
    expect(cancelled.activePointerId).toBeNull();

    const reset = resetTransientOverlays(cancelled);
    expect(reset.wardrobeOpen).toBe(false);
    expect(reset.toyboxOpen).toBe(false);
    expect(reset.pickedItemId).toBeNull();
  });

  it('collectAllBeds 统一识别内置卧室床与玩家摆放的床具，起床点各自独立不串床', () => {
    const bedDef = content.raw.items.furniture.find((f) => f.id === 'bed')!;
    const defs = new Map([[bedDef.id, bedDef]]);
    const placed = [{ instanceId: 'f_bed_1', furnitureId: 'bed', x: 6, y: 3, rotation: 0, z: 1, state: {}, placedAt: 1 }];
    const beds = collectAllBeds(defs, placed);
    expect(beds).toHaveLength(2);
    expect(beds.map((b) => b.sleepBed.id)).toEqual(['bedroom_bed', 'furn:f_bed_1']);

    const hitBuiltin = findBedAtPoint({ x: beds[0].sleepBed.centerX, y: beds[0].sleepBed.pillowY + 18 }, beds);
    const hitPlaced = findBedAtPoint({ x: beds[1].sleepBed.centerX, y: beds[1].sleepBed.pillowY + 18 }, beds);
    expect(hitBuiltin?.sleepBed.id).toBe('bedroom_bed');
    expect(hitPlaced?.sleepBed.id).toBe('furn:f_bed_1');

    const wakeBuiltin = wakePointForBed('bedroom_bed', beds);
    const wakePlaced = wakePointForBed('furn:f_bed_1', beds);
    expect(wakeBuiltin).not.toEqual(wakePlaced);
    expect(wakeBuiltin!.x).toBeLessThan(0);
    expect(wakePlaced!.x).toBeGreaterThan(0);
  });

  it('分房间窗帘与灯光读取相互独立，天气窗语覆盖晴/雨/雪', () => {
    const save = freshSave(content, 'c_light');
    const room = save.rooms.find((r) => r.roomId.endsWith(':home'))!;
    room.zoneStates = {
      bedroom: { curtainsOpen: false, curtainRatio: 0, lightOn: true },
      living: { curtainsOpen: true, curtainRatio: 1, lightOn: false },
    };
    expect(isZoneCurtainsOpen(room, 'bedroom')).toBe(false);
    expect(zoneCurtainRatio(room, 'bedroom')).toBe(0);
    expect(isZoneLightOn(room, 'bedroom')).toBe(true);
    expect(isZoneCurtainsOpen(room, 'living')).toBe(true);
    expect(zoneCurtainRatio(room, 'living')).toBe(1);
    expect(isZoneLightOn(room, 'living')).toBe(false);

    expect(weatherPhraseForWindow('sunny').en).toBe('It is sunny today!');
    expect(weatherPhraseForWindow('rainy').en).toBe('It is rainy! Listen to the rain.');
    expect(weatherPhraseForWindow('snowy').en).toBe('It is snowy! Look at the snow.');
  });
});
