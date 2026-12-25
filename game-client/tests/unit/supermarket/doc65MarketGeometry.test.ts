import { describe, expect, it } from 'vitest';
import {
  buildMarketEntityNav, buildMarketEntityRegistry, buildMarketNavGrid,
  MARKET_ANCHORS, MARKET_DIRECTED_GATES, MARKET_MAP_ID, MARKET_PANORAMA_ZONES, MARKET_SKU_SLOTS,
  MARKET_SOLID_RECTS, MARKET_STATIONS, MARKET_WALL_RECTS, marketZoneForPoint,
} from '../../../src/core/scene/supermarket/marketCatalog';
import { MARKET_CART_FORWARD_REACH, MARKET_CHECKOUT_PARTS, MARKET_CHECKOUT_WORKSPACE, MARKET_ENCLOSURES, MARKET_EXTENTS, MARKET_GATE_OPENINGS, MARKET_RESTROOMS, MARKET_NPC_STANDS, MARKET_SHELF_ROWS, MARKET_STATION_LAYOUT, marketRoomsAt } from '../../../src/core/scene/supermarket/marketLayout';
import { renderCheckoutLaneSVG } from '../../../src/renderers/fixtures/marketFixtures';
import { MARKET_CART_FORWARD_REACH as DOOR_CART_FORWARD_REACH } from '../../../src/core/scene/supermarket/marketDoors';
import { NPC_FOOTPRINT, PLAYER_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import { worldRoutePlanner } from '../../../src/core/scene/actor/npcRuntime';
import { isPixelWalkable, type Vec2 } from '../../../src/core/home/roomNav';
import { buildApproachCandidates, planApproachPath } from '../../../src/core/scene/navigation/spatialAnchors';
import { canOccupy, circleFootprint, isSegmentClear, sweepMove } from '../../../src/core/scene/navigation/collision';
import { checkGates, evaluateDirectedGate, gateCrossDirection, type GateCheckContext } from '../../../src/core/scene/mapRegistry';
import { MARKET_STAFF, MARKET_STAFF_IDS, RESIDENT_SCHEDULES, npcProfileFor, scheduleOf } from '../../../src/core/scene/actor/npcSchedules';

const registry = buildMarketEntityRegistry();
const colliders = registry.queryMapColliders(MARKET_MAP_ID);
const openings = Object.entries(MARKET_GATE_OPENINGS);
const lobby = MARKET_NPC_STANDS.m_entry_in;
const shopping = { x: 960, y: 286 };
const employee = { actorKind: 'player', role: 'employee', hasCart: true, hasValidExitPermit: true } as const;

describe('65 号超市占地、门洞与站位', () => {
  it('43 段墙、36 个设施、29 个货格和 34 个正式站位登记唯一', () => {
    expect(MARKET_WALL_RECTS).toHaveLength(43);
    expect(MARKET_STATIONS).toHaveLength(36);
    expect(MARKET_SKU_SLOTS).toHaveLength(29);
    expect(openings).toHaveLength(7);
    expect(Object.keys(MARKET_NPC_STANDS).filter(id => id !== 'm_queue_wait')).toHaveLength(34);
    expect(new Set(MARKET_SOLID_RECTS.map(r => r.id)).size).toBe(MARKET_SOLID_RECTS.length);
    expect(new Set(MARKET_SKU_SLOTS.map(s => s.item.id)).size).toBe(29);
    expect(MARKET_SKU_SLOTS.map(s => s.item.id)).toContain('flour');
    // 66 号 §2.1：常温货架保持 248 宽、行 y=-44、四格步长 56，顺序 bread/rice/noodles/flour，局部中心 -84/-28/28/84
    const groceryRow = MARKET_SHELF_ROWS.shelf_grocery;
    expect(groceryRow).toHaveLength(1);
    expect(groceryRow[0]).toMatchObject({ y: -44, step: 56, slots: ['bread', 'rice', 'noodles', 'flour'] });
    const groceryStation = MARKET_STATIONS.find(s => s.id === 'shelf_grocery')!;
    const grocerySlots = MARKET_SKU_SLOTS.filter(s => s.stationId === 'shelf_grocery');
    expect(grocerySlots.map(s => s.item.id)).toEqual(['bread', 'rice', 'noodles', 'flour']);
    expect(grocerySlots.map(s => s.x - groceryStation.x)).toEqual([-84, -28, 28, 84]);
    expect(MARKET_SKU_SLOTS.every(slot => Math.abs(slot.standX - slot.x) === 48)).toBe(true);
    expect(colliders.filter(c => c.mode === 'solid')).toHaveLength(MARKET_SOLID_RECTS.length);
    for (const [id, gate] of openings) {
      expect(MARKET_DIRECTED_GATES.find(g => g.id === id)).toMatchObject({
        axis: gate.axis, linePos: gate.linePos, spanMin: gate.spanMin, spanMax: gate.spanMax,
      });
    }
    expect(MARKET_PANORAMA_ZONES.map(zone => zone.id)).toEqual(['entrance', 'market', 'checkout', 'dining']);
    expect(MARKET_EXTENTS).toMatchObject({ width: 2400, height: 540, publicFloorY: 116 });
    expect(marketZoneForPoint(459, 286)).toBe('entrance');
    expect(marketZoneForPoint(460, 286)).toBe('market');
    expect(marketZoneForPoint(460, 476)).toBe('market');
    expect(marketZoneForPoint(1460, 476)).toBe('checkout');
    expect(marketZoneForPoint(2400, 540)).toBe('dining');
  });

  it.each([8, 11, 18])('半径 %i 的站位几何与门洞通过性', radius => {
    const footprint = circleFootprint(radius, 'player');
    const nav = buildMarketEntityNav(registry, footprint);
    const targets: Array<[string, Vec2]> = [
      ...MARKET_STATIONS.map(s => [s.id, { x: s.standX, y: s.standY }] as [string, Vec2]),
      ...MARKET_SKU_SLOTS.map(s => [s.item.id, { x: s.standX, y: s.standY }] as [string, Vec2]),
      ...Object.entries(MARKET_NPC_STANDS),
    ];
    for (const [id, at] of targets) {
      expect(canOccupy(at, footprint, colliders), id).toBe(true);
    }
    const coarse = buildMarketNavGrid();
    for (const [id, gate] of openings) {
      expect(isPixelWalkable(coarse, gate.before.x, gate.before.y), id + ' coarse before').toBe(true);
      expect(isPixelWalkable(coarse, gate.after.x, gate.after.y), id + ' coarse after').toBe(true);
      expect(isPixelWalkable(nav.inflated, gate.before.x, gate.before.y), id + ' fine before').toBe(true);
      expect(isPixelWalkable(nav.inflated, gate.after.x, gate.after.y), id + ' fine after').toBe(true);
      const delta = { x: gate.after.x - gate.before.x, y: gate.after.y - gate.before.y };
      const through = sweepMove(gate.before, delta, footprint, colliders);
      expect(through.blocked, id).toBe(false);
      expect(Math.hypot(through.pos.x - gate.after.x, through.pos.y - gate.after.y), id).toBeLessThan(0.01);
    }
  });

  it.each([8, 11, 18])('半径 %i 只沿通过授权的连通域计划', radius => {
    const nav = buildMarketEntityNav(registry, circleFootprint(radius, 'player'));
    const plan = (from: Vec2, to: Vec2, ctx: GateCheckContext) =>
      nav.planPath(from, to, { segmentAllowed: (a,b) => !checkGates(MARKET_DIRECTED_GATES, a, [b], { ...ctx, actorRadius: radius }) });
    const customer = { actorKind: 'player', role: 'customer' } as const;
    const success = (a: Vec2, b: Vec2, ctx: GateCheckContext) => ['path', 'reached'].includes(plan(a, b, ctx).status);
    const dining = MARKET_NPC_STANDS.m_dining_table;
    expect(success(lobby, shopping, customer)).toBe(false);
    expect(success(lobby, shopping, { ...customer, hasCart: true })).toBe(true);
    expect(success(shopping, lobby, { ...customer, hasCart: true })).toBe(false);
    expect(success(shopping, MARKET_NPC_STANDS.m_stock_work, { ...customer, hasCart: true })).toBe(false);
    expect(success(shopping, dining, { ...customer, hasCart: true })).toBe(false);
    expect(success(shopping, dining, { ...customer, hasCart: true, hasValidExitPermit: true })).toBe(true);
    expect(success(shopping, MARKET_NPC_STANDS.m_stock_work, employee)).toBe(true);
  });


  it.each([8, 11, 18])('半径 %i 穿门状态矩阵与门端净宽', radius => {
    const nav = buildMarketEntityNav(registry, circleFootprint(radius, 'player'));
    const points = {
      lobby, shopping,
      stock: MARKET_NPC_STANDS.m_stock_work,
      released: MARKET_GATE_OPENINGS.gate_checkout_exit.after,
      dining: MARKET_NPC_STANDS.m_dining_table,
      restroom: MARKET_GATE_OPENINGS.gate_restroom_women.before,
    };
    type Region = keyof typeof points;
    const matrix: { start: Region; open: string[]; reachable: Region[] }[] = [
      { start: 'lobby', open: [], reachable: ['lobby'] },
      { start: 'shopping', open: [], reachable: ['shopping'] },
      // 只开女卫门才能到女卫门内接驳点；子图不和卖场共用走道。
      { start: 'shopping', open: ['gate_checkout_exit', 'gate_restroom_women'], reachable: ['shopping', 'released', 'dining', 'restroom'] },
      { start: 'shopping', open: ['gate_checkout_exit', 'gate_restroom_men'], reachable: ['shopping', 'released', 'dining'] },
      { start: 'shopping', open: ['gate_warehouse', 'gate_staff_link', 'gate_restroom_women'], reachable: ['shopping', 'stock', 'released', 'dining', 'restroom'] },
      { start: 'released', open: [], reachable: ['released', 'dining'] },
      { start: 'stock', open: [], reachable: ['stock'] },
      { start: 'restroom', open: [], reachable: ['restroom'] },
      { start: 'lobby', open: ['gate_one_way_entry', 'gate_checkout_exit'], reachable: ['lobby', 'shopping', 'released', 'dining'] },
    ];
    const ctx = { ...employee, cartParked: true, actorRadius: radius };
    for (const { start, open, reachable } of matrix) {
      const isAllowed = (a: Vec2, b: Vec2) =>
        !MARKET_DIRECTED_GATES.some(g => !open.includes(g.id) && gateCrossDirection(g, a, b, radius))
        && !checkGates(MARKET_DIRECTED_GATES, a, [b], ctx);
      for (const [end, target] of Object.entries(points)) {
        const planned = nav.planPath(points[start], target, { segmentAllowed: isAllowed });
        const success = planned.status === 'path' || planned.status === 'reached';
        expect(success, `${start} → ${end} [${open.join(',')}]`).toBe(reachable.includes(end as Region));
        if (!success || !('dest' in planned)) continue;
        expect(Math.hypot(planned.dest.x - target.x, planned.dest.y - target.y), end).toBeLessThanOrEqual(6);
      }
    }
    for (const gate of MARKET_DIRECTED_GATES) {
      for (const direction of [gate.allowedDir || 1] as const) {
        const transverse = (x: number, n: number) => gate.axis === 'x' ? { x: n, y: x } : { x, y: n };
        const check = (coordinate: number, angled: boolean) => evaluateDirectedGate(gate,
          transverse(coordinate - (angled ? 5 : 0), gate.linePos - 32 * direction),
          transverse(coordinate + (angled ? 5 : 0), gate.linePos + 32 * direction), ctx);
        const margin = radius + 2;
        for (const [a, b] of [[gate.spanMin + margin - 1, gate.spanMin + margin + 1], [gate.spanMax - margin + 1, gate.spanMax - margin - 1]]) {
          expect(check(a, false).code, gate.id).toBe('GATE_CLEARANCE');
          expect(check(a, true).code, gate.id).toBe('GATE_CLEARANCE');
          expect(check(b, false).allowed, gate.id).toBe(true);
          expect(check(b, true).allowed, gate.id).toBe(true);
        }
      }
    }
  });

  it.each([8, 11, 18])('半径 %i 两个独立子图只能由成对门进入，各四个站点可达且不能穿隔断', radius => {
    const fp = circleFootprint(radius, 'player');
    const nav = buildMarketEntityNav(registry, fp);
    for (const map of Object.values(MARKET_RESTROOMS)) {
      const { room, gate, inside, partition } = map;
      expect(marketRoomsAt(gate.before)).toBeNull();
      expect(marketRoomsAt(inside)).toBe(room);
      expect(canOccupy(inside, fp, colliders)).toBe(true);
      expect(nav.planPath(inside, gate.before).status).not.toBe('path');
      const other = Object.values(MARKET_RESTROOMS).find(other => other.room !== room)!;
      expect(nav.planPath(inside, other.inside).status).not.toBe('path');
      const stations = MARKET_STATIONS.filter(st => marketRoomsAt(st) === room);
      expect(stations).toHaveLength(4);
      for (const st of stations) {
        const stand = { x: st.standX, y: st.standY };
        expect(nav.planPath(inside, stand).status, st.id).toBe('path');
        expect(nav.planPath(stand, inside).status, st.id).toBe('path');
      }
      const [first, second] = stations.filter(st => st.id.startsWith('restroom_toilet_'));
      const a = { x: first.standX, y: first.standY }, b = { x: second.standX, y: second.standY };
      expect(isSegmentClear(a, b, fp, colliders)).toBe(false);
      expect(canOccupy({ x: partition.x + partition.width / 2, y: partition.y + partition.height / 2 }, fp, colliders)).toBe(false);
      for (const wall of [...map.sides, ...map.stalls.flatMap(s => [s.back, ...s.jambs])]) {
        expect(canOccupy({ x: wall.x + wall.width / 2, y: wall.y + wall.height / 2 }, fp, colliders), wall.id).toBe(false);
      }
      for (const { stand, outside } of map.stalls) {
        expect(isSegmentClear(stand, outside, fp, colliders)).toBe(true);
      }
      const route = nav.planPath(a, b);
      expect(route.status).toBe('path');
      if (route.status !== 'path') throw new Error('Missing route between toilet stalls');
      // The only way between the bowls is out through one door, round the
      // middle partition in the common aisle, then in through the other.
      expect(Math.max(...route.path.map(p => p.y))).toBeGreaterThan(map.stalls[0].opening.linePos + radius);
    }
  });

  it('借车站位到苹果货位的实际接近路径可推车通行', () => {
    const cart = circleFootprint(18, 'player');
    const nav = buildMarketEntityNav(registry, cart);
    const from: Vec2 = MARKET_STATION_LAYOUT.cart_rack.stand;
    const apple = MARKET_SKU_SLOTS.find(s => s.item.id === 'apple')!;
    const target = { x: apple.standX, y: apple.standY };
    const ctx = { actorKind: 'player', role: 'customer', hasCart: true, actorRadius: 18 } as const;
    const grid = nav.gridFor(from, target);
    const plan = planApproachPath(grid, from, buildApproachCandidates(target, grid), {
      maxEndpointDrift: 34,
      gateCheck: (a, path) => checkGates(MARKET_DIRECTED_GATES, a, path, ctx),
      segmentAllowed: (a, b) => !checkGates(MARKET_DIRECTED_GATES, a, [b], ctx),
    });
    expect(plan.status).toBe('path_found');
    if (plan.status !== 'path_found') return;
    let last = from;
    for (const next of plan.path) {
      expect(isSegmentClear(last, next, cart, colliders), JSON.stringify({ last, next })).toBe(true);
      last = next;
    }
  });

  it('checkout posts keep legal foot clearance and actual staff routes reach the owner post', () => {
    const body = colliders.find(collider => collider.instanceId === 'supermarket:checkout_body' && collider.id === 'body')!;
    const westWing = colliders.find(collider => collider.instanceId === 'supermarket:checkout_body' && collider.id === 'checkout_west_wing')!;
    const eastWing = colliders.find(collider => collider.instanceId === 'supermarket:checkout_body' && collider.id === 'checkout_east_wing')!;
    const { leo, cashier, scanner, handoff, surface } = MARKET_CHECKOUT_WORKSPACE;
    expect(MARKET_NPC_STANDS.m_leo_work).toBe(leo);
    expect(MARKET_ANCHORS.cashierStand).toBe(cashier);
    expect(MARKET_ANCHORS.checkoutScanner).toBe(scanner);
    expect(MARKET_ANCHORS.checkoutHandoff).toBe(handoff);
    // Leo 和收银员共同站在凹形 U 槽内部（前柜台之后、左右侧翼之间）
    const leoClearance = body.aabb.minY - leo.y;
    expect(leoClearance).toBeGreaterThanOrEqual(NPC_FOOTPRINT.radius + 2);
    expect(leoClearance).toBeLessThan(30);
    expect(leo.x).toBeGreaterThan(westWing.aabb.maxX + NPC_FOOTPRINT.radius);
    expect(canOccupy(leo, NPC_FOOTPRINT, colliders)).toBe(true);
    const cashierClearance = body.aabb.minY - cashier.y;
    expect(cashierClearance).toBeGreaterThanOrEqual(PLAYER_FOOTPRINT.radius + 2);
    expect(cashierClearance).toBeLessThan(30);
    expect(cashier.x).toBeLessThan(eastWing.aabb.minX - PLAYER_FOOTPRINT.radius);
    expect(canOccupy(cashier, PLAYER_FOOTPRINT, colliders)).toBe(true);
    for (const contact of [scanner, handoff]) {
      expect(Math.hypot(cashier.x - contact.x, cashier.y - contact.y)).toBeLessThan(34);
    }
    expect(Math.hypot(leo.x - cashier.x, leo.y - cashier.y)).toBeGreaterThan(NPC_FOOTPRINT.radius + PLAYER_FOOTPRINT.radius);
    for (const contact of [scanner, handoff]) {
      expect(contact.y).toBeGreaterThan(surface.backY);
      expect(contact.y).toBeLessThan(surface.frontY);
    }
    const corridor = MARKET_NPC_STANDS.m_staff_corridor_e;
    for (const [from, to] of [[corridor, leo], [leo, corridor]] as const) {
      const route = worldRoutePlanner.plan(MARKET_MAP_ID, from, to, 'market_staff');
      expect(route?.pts.at(-1)).toEqual({ x: to.x, y: to.y });
      if (!route) continue;
      expect(route.pts.slice(1).every((p, i) => isSegmentClear(route.pts[i], p, NPC_FOOTPRINT, colliders))).toBe(true);
    }
  });

  it('扫码台世界锚点与 SVG 扫码台渲染同源（Y 统一取传送带 surfaceY，渲染用 scanner - at 还原局部坐标）', () => {
    const station = MARKET_STATION_LAYOUT.checkout_counter;
    const { conveyor } = MARKET_CHECKOUT_PARTS;
    const { scanner, cashier, surface } = MARKET_CHECKOUT_WORKSPACE;
    // 世界锚点 Y 只来自传送带面中心线 surfaceY，不再另按 at.y - 78 重算（避免锚点 242 与画出来的 239 相差 3）
    expect(scanner.y).toBe(conveyor.surfaceY);
    expect(MARKET_ANCHORS.checkoutScanner).toBe(scanner);
    // 渲染局部坐标 = 世界锚点 - 收银台原点，反推回世界坐标必须严格回到同一锚点，且落在传送带面中心线
    const localX = scanner.x - station.at.x;
    const localY = scanner.y - station.at.y;
    expect(station.at.x + localX).toBe(scanner.x);
    expect(station.at.y + localY).toBe(scanner.y);
    expect(localY).toBe(conveyor.surfaceY - station.at.y);
    const svg = renderCheckoutLaneSVG();
    const padTranslate = svg.match(/<g transform="translate\(([^)]+)\)" data-market-scan-pad="">/)?.[1];
    expect(padTranslate).toBe(`${localX} ${localY}`);
    // 仍满足既有台面范围与收银员触达契约
    expect(scanner.y).toBeGreaterThan(surface.backY);
    expect(scanner.y).toBeLessThan(surface.frontY);
    expect(Math.hypot(cashier.x - scanner.x, cashier.y - scanner.y)).toBeLessThan(34);
  });

  it('收银排队位为对向与跟车购物车留出净距且可站', () => {
    const { customer } = MARKET_CHECKOUT_WORKSPACE;
    const front = MARKET_NPC_STANDS.m_queue_1;
    const middle = MARKET_NPC_STANDS.m_queue_2;
    const rear = MARKET_NPC_STANDS.m_queue_3;
    const reach = MARKET_CART_FORWARD_REACH;
    expect(DOOR_CART_FORWARD_REACH).toBe(reach);
    expect(customer).toEqual({ x: 1660, y: 378 });
    expect(front).toEqual({ x: 1512, y: 378, facing: 'right' });
    expect(rear).toEqual({ x: 1424, y: 378, facing: 'right' });
    // 玩家朝左、队首朝右：两车前伸各 64u 后车头之间至少留 20u
    const opposingClearance = (customer.x - reach) - (front.x + reach);
    expect(opposingClearance).toBeGreaterThanOrEqual(20);
    // 同向跟车：后位车头不越过队首脚点，仍留净距
    const followingClearance = front.x - (rear.x + reach);
    expect(followingClearance).toBeGreaterThanOrEqual(20);
    // 兼容锚点留在两个队位之间，不占实际访客队位
    expect(middle.y).toBe(378);
    expect(middle.facing).toBe('right');
    expect(middle.x).toBeGreaterThan(rear.x);
    expect(middle.x).toBeLessThan(front.x);
    // 后排靠近展柜：展柜右沿净距至少 20u；NPC 与推车组合身位都可站
    const decor = colliders.find(c => c.instanceId === 'supermarket:decor_stand')!;
    expect(decor).toBeTruthy();
    expect(rear.x - decor.aabb.maxX).toBeGreaterThanOrEqual(20);
    const cartFootprint = circleFootprint(18, 'npc');
    for (const [id, at] of [['m_queue_1', front], ['m_queue_2', middle], ['m_queue_3', rear]] as const) {
      expect(canOccupy(at, NPC_FOOTPRINT, colliders), id).toBe(true);
      expect(canOccupy(at, cartFootprint, colliders), id).toBe(true);
    }
  });

  it('前景遮挡范围跟随真实限制区，餐区可达性不受员工门扩大', () => {
    expect(MARKET_DIRECTED_GATES.find(g => g.id === 'gate_warehouse')?.restrictedBounds).toBe(MARKET_ENCLOSURES.warehouse);
    expect(MARKET_DIRECTED_GATES.find(g => g.id === 'gate_staff_link')?.restrictedBounds).toBeNull();
    expect(MARKET_ENCLOSURES.warehouse.y1).toBe(MARKET_EXTENTS.publicFloorY);
    expect(MARKET_ENCLOSURES.restroom_men.y1).toBe(MARKET_EXTENTS.publicFloorY);
    for (const [room, gateId] of [
      ['warehouse', 'gate_warehouse'],
      ['restroom_men', 'gate_restroom_men'],
      ['restroom_women', 'gate_restroom_women'],
    ] as const) {
      const gate = MARKET_GATE_OPENINGS[gateId];
      expect(marketRoomsAt(room === 'warehouse' ? gate.before : MARKET_RESTROOMS[room].inside)).toBe(room);
      expect(marketRoomsAt(gate.after)).toBeNull();
    }
  });
});

describe('超市员工角色配置单一来源（66 号）', () => {
  const staffRoles = Object.entries(MARKET_STAFF);

  it('三位实名员工配置固定，ID 与岗位唯一且职员名单由配置派生', () => {
    expect(MARKET_STAFF).toEqual({
      manager: { id: 'leo', post: 'm_leo_work', tag: 'leo' },
      stock: { id: 'sam', post: 'm_stock_work', tag: 'stock_staff' },
      food: { id: 'mia', post: 'm_food_work', tag: 'food_staff' },
    });
    const ids = staffRoles.map(([, staff]) => staff.id);
    const posts = staffRoles.map(([, staff]) => staff.post);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(posts).size).toBe(posts.length);
    expect(MARKET_STAFF_IDS).toEqual(ids);
    expect(MARKET_STAFF_IDS).toEqual(Object.values(MARKET_STAFF).map(staff => staff.id));
    const residentIds = RESIDENT_SCHEDULES.map(schedule => schedule.npcId);
    for (const id of ids) {
      expect(residentIds.filter(residentId => residentId === id), id).toHaveLength(1);
    }
  });

  it('每位实名员工的岗位锚点存在，通行身份与 resident() 调度绑定到配置', () => {
    for (const [role, staff] of staffRoles) {
      expect(MARKET_NPC_STANDS[staff.post], `${role} 岗位锚点`).toBeDefined();
      const schedule = scheduleOf(staff.id);
      expect(schedule, `${role} 日程`).toBeDefined();
      if (!schedule) continue;
      expect(schedule.npcId).toBe(staff.id);
      expect(npcProfileFor(staff.id, 'supermarket')).toBe('market_staff');
      const scheduledStops = schedule.entries.flatMap(entry => entry.stops);
      expect(scheduledStops.some(site => site.at === staff.post), `${role} 日程岗位`).toBe(true);
      expect(schedule.idleCircuit?.mapId).toBe('supermarket');
      expect(schedule.idleCircuit?.stops.some(site => site.at === staff.post), `${role} 巡场岗位`).toBe(true);
    }
    expect(npcProfileFor('lin', 'supermarket')).toBe('npc_pedestrian');
  });
});
