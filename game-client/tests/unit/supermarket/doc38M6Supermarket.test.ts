import { describe, expect, it } from 'vitest';
import { loadContent, freshSave } from '../../helpers';
import { Rng } from '../../../src/core/rng';
import { isPixelWalkable } from '../../../src/core/home/roomNav';
import {
  MARKET_ANCHORS,
  MARKET_CAMERA_BOUNDS,
  MARKET_DIRECTED_GATES,
  MARKET_MAP_ID,
  MARKET_PANORAMA_ZONES,
  MARKET_SKU_SLOT_MAP,
  MARKET_SKU_SLOTS,
  MARKET_SCENE_DEF,
  MARKET_SOLID_RECTS,
  MARKET_STATION_MAP,
  MARKET_STATIONS,
  MARKET_VIEW_H,
  MARKET_WALL_RECTS,
  MARKET_WORLD_H,
  MARKET_WORLD_W,
  buildMarketEntityNav,
  buildMarketNavGrid,
  marketEntityBuild,
} from '../../../src/core/scene/supermarket/marketCatalog';
import { MARKET_GATE_OPENINGS, marketAccessSegments } from '../../../src/core/scene/supermarket/marketLayout';
import { registryFromManifest } from '../../../src/core/scene/entityAudit';
import { planApproachPath } from '../../../src/core/scene/navigation/spatialAnchors';
import {
  RESTOCK_MAX_HAND_CARRY,
  RESTOCK_MAX_TROLLEY_CARRY,
  createRestockTask,
  verifyRestockConservation,
} from '../../../src/core/scene/supermarket/marketCommerce';
import { evaluateDirectedGate } from '../../../src/core/scene/mapRegistry';
import { renderMarketSceneSVG } from '../../../src/renderers/supermarket/marketScene';
import { humanActorInnerMarkup } from '../../../src/ui/scene/actor/worldActorNode';
import { ROOM_H } from '../../../src/core/home/room';

describe('超市墙体和站台的单一占地来源，门户锚点绑在门上', () => {
  it('绘本双排货柜与地面占地保持同源，前排柜底深 56u', () => {
    const owners = MARKET_STATIONS.flatMap(s => (s.solid ?? []).map(rect => [rect, s.id] as const));
    const solidStationCount = MARKET_STATIONS.filter(s => (s.solid?.length ?? 0) > 0).length;
    // 36 个设施中 6 个不阻挡（双门洞 / 入口闸 / 地面贴纸与标线 / 动态补货车），30 个带 solid 的设施共 32 块矩形（checkout_counter 三段）
    expect(solidStationCount).toBe(30);
    expect(owners).toHaveLength(32);
    expect(new Set(owners.map(([rect]) => rect.id)).size).toBe(32);
    expect(new Set(owners.map(([, stationId]) => stationId)).size).toBe(30);
    expect(MARKET_SOLID_RECTS).toEqual([...MARKET_WALL_RECTS, ...owners.map(([rect]) => rect)]);
    const rows = [
      ['stand_produce', 'shelf_grocery', 'stand_decor'],
      ['fridge_meat', 'freezer_seafood', 'fridge_dairy'],
    ] as const;
    for (const [index, ids] of rows.entries()) {
      for (const [col, id] of ids.entries()) {
        const fixture = MARKET_STATION_MAP.get(id)!;
        const centerX = id === 'stand_produce' ? 648 : 640 + col * 320;
        expect([fixture.x, fixture.y, fixture.w], id).toEqual([centerX, index === 0 ? 424 : 232, 248]);
        expect(fixture.solid?.[0]).toMatchObject({
          x: fixture.x - 124, y: index === 0 ? 368 : 164, width: 248, height: index === 0 ? 56 : 68,
        });
      }
    }
  });

  it('两扇门的站位 = 成对门户的 approachAnchor，门槛 = thresholdAnchor：注册表里 entrance_door / exit_door 各带这两个锚点', () => {
    const registry = registryFromManifest(marketEntityBuild());
    const anchors = (id: string) => Object.fromEntries(registry.getResolved(`${MARKET_MAP_ID}:${id}`)!.anchors.map((a) => [a.id, a]));
    const entry = MARKET_SCENE_DEF.portals.find((p) => p.id === 'entrance_door')!;
    const exit = MARKET_SCENE_DEF.portals.find((p) => p.id === 'exit_door')!;
    // 入口：站位就是进店落点 entranceSpawn (176,844)——mapRegistry 的 SUPERMARKET_ENTRY_ARRIVAL、NPC 的 m_entry_in 也是它；
    // 以前站台写的 (144,860) 是门美术正中（人站在门洞里），(176,860) 是 mapRegistry approach 的 +16 变体、(112,860) 是旧门槛，都不是站位
    expect(MARKET_STATION_MAP.get('entrance_door')).toMatchObject({ standX: 116, standY: 180 });
    expect(entry.approachAnchor).toEqual(MARKET_ANCHORS.entranceSpawn);
    expect(anchors('entrance_door').approach).toMatchObject({ kind: 'approach', point: { x: 116, y: 180 } });
    expect(anchors('entrance_door').portal).toMatchObject({ kind: 'portal', point: { x: entry.thresholdAnchor.x, y: entry.thresholdAnchor.y } });
    expect(anchors('exit_door').approach).toMatchObject({ kind: 'approach', point: { x: exit.approachAnchor.x, y: exit.approachAnchor.y } });
    expect(anchors('exit_door').portal).toMatchObject({ kind: 'portal', point: { x: exit.thresholdAnchor.x, y: exit.thresholdAnchor.y } });
    expect(MARKET_STATION_MAP.get('exit_door')).toMatchObject({ standX: exit.approachAnchor.x, standY: exit.approachAnchor.y });
  });

  it('寻路用按身位 11 膨胀、从注册表派生的细格（20 → 10）：每个站台站位都在膨胀细格上、从入口走得过去', () => {
    const registry = registryFromManifest(marketEntityBuild());
    const nav = buildMarketEntityNav(registry);
    expect(nav.cellSize).toBe(10);
    for (const { instanceId, anchor } of registry.queryMapAnchors(MARKET_MAP_ID, 'approach')) {
      expect(isPixelWalkable(nav.inflated, anchor.point.x, anchor.point.y), `${instanceId}#${anchor.id}`).toBe(true);
      const segments = marketAccessSegments(MARKET_ANCHORS.entranceSpawn, anchor.point);
      expect(segments.at(-1)?.to).toEqual(anchor.point);
      for (const { from, to } of segments) {
        const plan = planApproachPath(nav.inflated, from, [to]);
        expect(['path_found', 'already_in_range'], `${instanceId}#${anchor.id}: ${plan.status}`).toContain(plan.status);
      }
    }
    // 29 个在架商品的站位（standX / standY 夹在货架 ±84 内）也都在膨胀细格上
    for (const slot of MARKET_SKU_SLOTS) expect(isPixelWalkable(nav.inflated, slot.standX, slot.standY), slot.item.id).toBe(true);
  });

  it('66 T02: 常温货架四格步长 56（bread/rice/noodles/flour），局部中心 x=-84/-28/28/84', () => {
    const grocery = ['bread', 'rice', 'noodles', 'flour'].map((id) => MARKET_SKU_SLOT_MAP.get(id)!);
    expect(grocery.every(Boolean)).toBe(true);
    expect(grocery.map((s) => s.stationId)).toEqual(['shelf_grocery', 'shelf_grocery', 'shelf_grocery', 'shelf_grocery']);
    expect(grocery.map((s) => s.x)).toEqual([876, 932, 988, 1044]);
    expect(grocery.map((s) => s.y)).toEqual([380, 380, 380, 380]);
    expect(grocery.every((s) => s.w === 40 && s.h === 36)).toBe(true);
    expect(grocery[3]!.item).toMatchObject({ id: 'flour', zh: '面粉', price: 3, zone: 'grocery', storageTarget: 'pantry_cabinet' });
  });
});

describe('Doc 38 M6a/M6b/M6c: 2D Supermarket 2400x540, Directed Gates, 29 SKUs, 3-Tier Restock & Pet Wait', () => {
  const content = loadContent();

  it('M6a: 2D Supermarket uses XY 2400x540 world at exact Home vertical scale (360) with 29 distinct SKUs', () => {
    expect(MARKET_WORLD_W).toBe(2400);
    expect(MARKET_WORLD_H).toBe(540);
    expect(MARKET_VIEW_H).toBe(ROOM_H);
    expect(MARKET_CAMERA_BOUNDS.cameraAxes).toBe('xy');
    expect(MARKET_PANORAMA_ZONES).toHaveLength(4);
    expect(MARKET_SKU_SLOTS).toHaveLength(29);
    expect(MARKET_SKU_SLOTS.map((s) => s.item.id)).toHaveLength(29);
    expect(new Set(MARKET_SKU_SLOTS.map((s) => s.item.id)).size).toBe(29);
    expect(MARKET_SKU_SLOT_MAP.get('flour')?.stationId).toBe('shelf_grocery');
    expect(MARKET_STATION_MAP.has('no_purchase_sign')).toBe(true);
    expect(MARKET_STATION_MAP.has('warehouse_rack')).toBe(true);
    expect(MARKET_STATION_MAP.has('dining_table')).toBe(true);
    expect(MARKET_STATION_MAP.has('restroom_toilet_m1')).toBe(true);
    expect(MARKET_STATION_MAP.has('restroom_toilet_w1')).toBe(true);
    expect(MARKET_STATION_MAP.has('restroom_sink_men')).toBe(true);
    expect(MARKET_STATION_MAP.has('restroom_sink_women')).toBe(true);
    const nav = buildMarketNavGrid();
    expect(nav.cols).toBe(120);
    expect(buildMarketNavGrid()).toBe(nav);
    const menToiletSolid = MARKET_STATION_MAP.get('restroom_toilet_m1')!.solid![0]!;
    const menToiletSolidCenter: [number, number] = [menToiletSolid.x + menToiletSolid.width / 2, menToiletSolid.y + menToiletSolid.height / 2];
    for (const [x, y] of [[640, 396], [960, 200], [1660, 292], [1532, -60], menToiletSolidCenter, [1792, 322]]) {
      expect(isPixelWalkable(nav, x, y), `collider at ${x},${y}`).toBe(false);
    }
    for (const [x, y] of [[448, 284], [1792, 442], [1532, 116], [2296, 116], [640, 286], [640, 476]]) {
      expect(isPixelWalkable(nav, x, y), `opening or aisle at ${x},${y}`).toBe(true);
    }
  });

  it('M6a & Adopted #4: Directed gates enforce cart entry, no reverse, checkout exit permit, employee warehouse & pet waiting', () => {
    const entryGate = MARKET_DIRECTED_GATES.find((g) => g.id === 'gate_one_way_entry')!;
    const checkoutGate = MARKET_DIRECTED_GATES.find((g) => g.id === 'gate_checkout_exit')!;
    const warehouseGate = MARKET_DIRECTED_GATES.find((g) => g.id === 'gate_warehouse')!;
    const restroomMenGate = MARKET_DIRECTED_GATES.find((g) => g.id === 'gate_restroom_men')!;
    const restroomWomenGate = MARKET_DIRECTED_GATES.find((g) => g.id === 'gate_restroom_women')!;

    // 顾客无车不可进单向入口闸
    expect(
      evaluateDirectedGate(entryGate, MARKET_GATE_OPENINGS.gate_one_way_entry.before, MARKET_GATE_OPENINGS.gate_one_way_entry.after, { actorKind: 'player', role: 'customer', hasCart: false }).code,
    ).toBe('NEED_CART');
    // 有车可顺向进入
    expect(
      evaluateDirectedGate(entryGate, MARKET_GATE_OPENINGS.gate_one_way_entry.before, MARKET_GATE_OPENINGS.gate_one_way_entry.after, { actorKind: 'player', role: 'customer', hasCart: true }).allowed,
    ).toBe(true);
    // 禁止逆行退回入口
    expect(
      evaluateDirectedGate(entryGate, MARKET_GATE_OPENINGS.gate_one_way_entry.after, MARKET_GATE_OPENINGS.gate_one_way_entry.before, { actorKind: 'player', role: 'customer', hasCart: true }).code,
    ).toBe('NO_REVERSE');

    // 未结账不可出收银出口小门；付费或空车放行后允许通过
    expect(
      evaluateDirectedGate(checkoutGate, MARKET_GATE_OPENINGS.gate_checkout_exit.before, MARKET_GATE_OPENINGS.gate_checkout_exit.after, { actorKind: 'player', role: 'customer', hasValidExitPermit: false }).allowed,
    ).toBe(false);
    expect(
      evaluateDirectedGate(checkoutGate, MARKET_GATE_OPENINGS.gate_checkout_exit.before, MARKET_GATE_OPENINGS.gate_checkout_exit.after, { actorKind: 'player', role: 'customer', hasValidExitPermit: true }).allowed,
    ).toBe(true);

    // 仓库门仅允许员工通过，且禁止宠物进入（带门外等待锚点）
    expect(
      evaluateDirectedGate(warehouseGate, MARKET_GATE_OPENINGS.gate_warehouse.after, MARKET_GATE_OPENINGS.gate_warehouse.before, { actorKind: 'player', role: 'customer' }).code,
    ).toBe('STAFF_ONLY');
    expect(
      evaluateDirectedGate(warehouseGate, MARKET_GATE_OPENINGS.gate_warehouse.after, MARKET_GATE_OPENINGS.gate_warehouse.before, { actorKind: 'player', role: 'employee' }).allowed,
    ).toBe(true);
    const petWh = evaluateDirectedGate(warehouseGate, MARKET_GATE_OPENINGS.gate_warehouse.after, MARKET_GATE_OPENINGS.gate_warehouse.before, { actorKind: 'pet' });
    expect(petWh.code).toBe('PET_WAIT_OUTSIDE');
    expect(petWh.petWaitAnchor).toBeDefined();

    // 男女分卫双门：禁止宠物进入并给出各自门外等待点；性别匹配方可进入
    for (const [gate, opening, gender] of [
      [restroomMenGate, MARKET_GATE_OPENINGS.gate_restroom_men, 'men'],
      [restroomWomenGate, MARKET_GATE_OPENINGS.gate_restroom_women, 'women'],
    ] as const) {
      const petRr = evaluateDirectedGate(gate, opening.after, opening.before, { actorKind: 'pet' });
      expect(petRr.code).toBe('PET_WAIT_OUTSIDE');
      expect(petRr.petWaitAnchor).toEqual(opening.petWait);
      expect(evaluateDirectedGate(gate, opening.after, opening.before, { actorKind: 'player', playerGender: gender }).allowed).toBe(true);
      expect(evaluateDirectedGate(gate, opening.after, opening.before, { actorKind: 'player', playerGender: gender === 'men' ? 'women' : 'men' }).code).toBe('RESTROOM_GENDER');
    }
  });

  it('M6c (T50): Stock Clerk 3 adaptive difficulty tiers & strict stock conservation', () => {
    const rng = new Rng('restock-3-tier');
    const easy = createRestockTask(1, rng);
    const normal = createRestockTask(2, rng);
    const hard = createRestockTask(3, rng);

    expect(easy.lines.length).toBeGreaterThanOrEqual(1);
    expect(easy.lines.length).toBeLessThanOrEqual(2);
    expect(easy.lines.every((l) => l.neededQty >= 1 && l.neededQty <= 3)).toBe(true);

    expect(normal.lines.length).toBeGreaterThanOrEqual(2);
    expect(normal.lines.length).toBeLessThanOrEqual(3);
    expect(normal.lines.every((l) => l.neededQty >= 2 && l.neededQty <= 5 && l.targetShelf === l.currentShelf + l.neededQty)).toBe(true);

    expect(hard.lines.length).toBeGreaterThanOrEqual(3);
    expect(hard.lines.length).toBeLessThanOrEqual(4);
    expect(hard.lines.every((l) => l.neededQty >= 3 && l.neededQty <= 8)).toBe(true);
    expect(hard.suggestTrolley).toBe(true);
    expect(hard.maxHandCarry).toBe(RESTOCK_MAX_HAND_CARRY);
    expect(hard.maxTrolleyCarry).toBe(RESTOCK_MAX_TROLLEY_CARRY);

    // 严格守恒校验：仓库出库 4 → 在途 4 → 货架补 4，全程总量不变
    const totals = { apple: 25 };
    expect(verifyRestockConservation({ apple: 20 }, { apple: 0 }, { apple: 5 }, totals)).toBe(true);
    expect(verifyRestockConservation({ apple: 16 }, { apple: 4 }, { apple: 5 }, totals)).toBe(true);
    expect(verifyRestockConservation({ apple: 16 }, { apple: 0 }, { apple: 9 }, totals)).toBe(true);
    expect(verifyRestockConservation({ apple: 16 }, { apple: 1 }, { apple: 9 }, totals)).toBe(false);
  });

  it('M6a/M6b/M6c: 静态底图含全部设施与 29 SKU；人物由公共人物节点画出制服与「包放进车篮」提示牌', () => {
    const save = freshSave(content);
    const svg = renderMarketSceneSVG({
      camX: 0,
      camY: 0,
      viewW: 518,
      viewH: 360,
      shelfStocks: { apple: 5, bottled_water: 4 },
    });
    expect(svg).toContain('data-market-world="2400x540"');
    expect(svg).toContain('data-market-station="no_purchase_sign"');
    expect(svg).toContain('data-market-sku="bottled_water"');
    // 打烊后的室内夜色挂在静态底图里，亮度由场景按营业表写入
    expect(svg).toContain('tw-night-indoor');
    // 人物不在静态底图里：主角推车、制服、随身包放进车篮的提示牌都来自公共人物节点
    const art = humanActorInnerMarkup(content, {
      look: { appearance: save.profile.appearance, outfit: save.profile.outfit },
      uniform: 'supermarket_staff',
      prop: 'cart',
      badge: 'bag-in-cart',
    });
    expect(art).toContain('data-bag-in-cart="true"');
    expect(art).toContain('dir-view dir-down');
    expect(art).toContain('dir-view dir-side');
    expect(humanActorInnerMarkup(content, { look: { appearance: save.profile.appearance, outfit: save.profile.outfit }, seated: true })).toContain('data-pose="sit"');
  });
});
